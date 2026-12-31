// @ts-check
/**
 * C++ vtables read from what the loader knows, not from the shape of the bytes.
 *
 * REG-LOADER-VTABLES (tests/loader-cxx-vtables.test.mjs): the byte scanner
 * accepts only runs of two or more word-aligned code pointers. It missed every
 * class of RISC-V and Thumb libraries (code pointers are even or carry the
 * Thumb bit) and, everywhere, classes with one virtual function. Here a table
 * is a word that points to a typeinfo object, after an offset-to-top and before
 * the first function: [offset-to-top, &typeinfo, function...]. The typeinfo
 * object itself is proved by the loader: its first word is bound to the C++
 * runtime, or, where the runtime is linked in, relocated with the name after it.
 *
 * This is the manual-mode twin of hex_loader_vtables (vtable_rtti_scanner.cpp).
 * Automatic analysis calls the engine through loader-vtables-wasm.js.
 */
import { relocatedPointerAt, relocatedSlotRange } from '../../binary/relocated-slots.js';

const MAX_TOP_OFFSET = 0x100000n;
const MAX_EMPTY_SLOTS = 8;
const PAC_MASK_48 = 0x0000ffffffffffffn;
const TARGET_36 = 0xfffffffffn;

/**
 * @param {Uint8Array} bytes section bytes, relocations already written
 * @param {bigint} va
 * @param {{textLo:bigint, textHi:bigint, width:number, imageBase:bigint, maxOut:number, relocatedSlots?:any, cxxRuntimeSlots?:any}} options
 */
export function loaderVtables(bytes, va, options) {
  const { textLo, textHi, width, imageBase, maxOut, relocatedSlots:slots, cxxRuntimeSlots:runtime } = options;
  const out = [];
  if (slots && !slots.littleEndian || bytes.length < 3 * width) return out;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const wordAt = (at) => (width === 8 ? view.getBigUint64(at, true) : BigInt(view.getUint32(at, true)));
  const signedAt = (at) => (width === 8 ? view.getBigInt64(at, true) : BigInt(view.getInt32(at, true)));
  const step = BigInt(width);
  const typeinfos = new Set(runtime?.typeinfos ?? []);
  const imported = new Set([...(slots?.imported ?? []), ...(runtime?.bodyless ?? [])]);
  // Chained fixups keep the link to the next word in the high bits. A target is
  // an address (DYLD_CHAINED_PTR_64) or an offset from the image base (_OFFSET).
  const decode = [(raw) => (width === 8 ? raw & PAC_MASK_48 : raw),
    (raw) => ((raw >> 63n) !== 0n || ((raw >> 36n) & 0x7fffn) !== 0n ? 0n : imageBase + (raw & TARGET_36))];
  const isCode = (value) => value >= textLo && value < textHi;

  /** @param {number} at offset of the typeinfo pointer */
  const read = (at, typeinfo, encoding) => {
    const top = signedAt(at - width);
    if (top > 0n || top < -MAX_TOP_OFFSET) return;
    let count = 0, firstFnVa = 0n;
    // GCC leaves the destructor slots of an abstract class zero: [0, 0, pure].
    for (let slot = at + width, empty = 0; slot + width <= bytes.length && empty <= MAX_EMPTY_SLOTS; slot += width) {
      const address = va + BigInt(slot);
      if (typeinfos.has(address)) break;
      const raw = wordAt(slot), target = decode[encoding](raw);
      if (isCode(target)) { if (firstFnVa === 0n) firstFnVa = target; }
      else if (!imported.has(address)) {
        if (raw !== 0n) break;
        empty += 1;
        continue;
      }
      count = (slot - at) / width;
      empty = 0;
    }
    if (count) out.push({
      vtableOff:at + width, entryCount:count, exactEntryCount:true, offsetToTop:Number(top), hasRtti:true, pacStripped:false,
      rttiVa:typeinfo, firstFnVa, flags:encoding ? 5 : 1, encoding:encoding ? 'chained_offset' : 'absolute',
    });
  };

  // Without imports the C++ runtime is linked in: [relocated word, relocated name].
  if (slots && !typeinfos.size) {
    const { addresses } = slots;
    const [first, last] = relocatedSlotRange(slots, va, va + BigInt(bytes.length - width));
    for (let i = first; i < last && out.length < maxOut; i += 1) {
      const at = Number(addresses[i] - va);
      if (at < width || at % width !== 0) continue;
      const typeinfo = wordAt(at);
      if (typeinfo === 0n || typeinfo % step !== 0n || isCode(typeinfo)) continue;
      if (!relocatedPointerAt(slots, typeinfo + step) || !relocatedPointerAt(slots, typeinfo)) continue;
      if (relocatedPointerAt(slots, addresses[i] - step) === null) read(at, typeinfo, 0);
    }
    return out;
  }
  if (!typeinfos.size || va % step !== 0n) return out;
  const lowHalves = new Set();
  for (const address of typeinfos) {
    lowHalves.add(Number(address & 0xffffffffn));
    if (width === 8) lowHalves.add(Number((address - imageBase) & 0xffffffffn));
  }
  for (let at = width; at + 2 * width <= bytes.length && out.length < maxOut; at += width) {
    const low = view.getUint32(at, true);
    if (low === 0 || !lowHalves.has(low)) continue;
    const raw = wordAt(at);
    // REG-LOADER-VTABLES-REL: a REL relative word needs no correction, so it
    // has no slot. The columns only rule tables out here.
    if (slots && relocatedPointerAt(slots, va + BigInt(at) - step) !== null) continue;
    if (typeinfos.has(decode[0](raw))) read(at, decode[0](raw), 0);
    else if (width === 8 && !slots && typeinfos.has(decode[1](raw))) read(at, decode[1](raw), 1);
  }
  return out;
}

/** Prefer loader tables over scanned runs that overlap them. */
export function mergeLoaderVtables(scanned, known, width) {
  if (!known.length) return scanned;
  const out = [];
  let i = 0;
  const end = (table) => table.vtableOff + table.entryCount * (table.encoding === 'relative32' ? 4 : width);
  for (const table of scanned) {
    while (i < known.length && end(known[i]) <= table.vtableOff) out.push(known[i++]);
    if (i < known.length && known[i].vtableOff < end(table)) continue;
    out.push(table);
  }
  while (i < known.length) out.push(known[i++]);
  return out;
}
