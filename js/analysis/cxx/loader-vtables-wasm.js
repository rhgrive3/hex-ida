// @ts-check
/**
 * REG-LOADER-VTABLES-WASM (tests/loader-cxx-vtables-wasm.test.mjs): the engine
 * decides which words are vtables and which scanned runs they replace. This
 * file only copies pages of the section and of the loader's columns.
 */
import { runAutoBatch, requireAutoBatch } from '../../core/wasm-auto-batch.js';
import { relocatedPointerAt, relocatedSlotRange } from '../../binary/relocated-slots.js';

const HEADER_BYTES = 64, RECORD_BYTES = 32;
const CHUNK_BYTES = 1 << 20, MAX_CHUNK_BYTES = 1 << 22, CHUNK_TABLES = 4096;
const MERGE_ROWS = 65536;
const LOADER = 0x80000000, NO_RESUME = 0xffffffff;
const EMPTY = new BigUint64Array();
const align8 = (n) => (n + 7) & ~7;

const run = (autoWasm, size, call) => (autoWasm ? requireAutoBatch : runAutoBatch)('loader_vtables', 'hex_loader_vtables', size, call);

/** The part of an address-ordered column inside [from, to]. */
function within(column, from, to) {
  if (!column?.length) return EMPTY;
  const [first, last] = relocatedSlotRange({ addresses:column }, from, to);
  return column.subarray(first, last);
}

/** Two ordered columns as one, without repeats. */
function union(a, b) {
  if (!a.length && !b.length) return EMPTY;
  const all = new BigUint64Array(a.length + b.length);
  all.set(a); all.set(b, a.length); all.sort();
  let n = 1;
  for (let i = 1; i < all.length; i += 1) if (all[i] !== all[n - 1]) all[n++] = all[i];
  return all.subarray(0, n);
}

/**
 * The engine's answer to loaderVtables(), or null when manual mode has no engine.
 * @returns {{tables:any[], truncated:boolean}|null}
 */
export function loaderVtablesWasm(bytes, va, options, autoWasm) {
  const { textLo, textHi, width, imageBase, maxOut, relocatedSlots:slots, cxxRuntimeSlots:runtime } = options;
  const tables = [];
  const typeinfos = runtime?.typeinfos ?? EMPTY;
  const linkedIn = !!slots && !typeinfos.length;
  if (slots && !slots.littleEndian || !linkedIn && (!typeinfos.length || va % BigInt(width) !== 0n)) return { tables, truncated:false };
  let truncated = false;
  for (let start = 0, wanted = CHUNK_BYTES; start + 3 * width <= bytes.length && tables.length < maxOut;) {
    const length = Math.min(wanted, bytes.length - start), end = start + length;
    // A table longer than the largest page is cut there and reported.
    const last = end === bytes.length || wanted === MAX_CHUNK_BYTES;
    const base = va + BigInt(start), top = base + BigInt(length - width);
    const places = within(slots?.addresses, base, top);
    const imported = union(within(slots?.imported, base, top), within(runtime?.bodyless, base, top));
    const cap = Math.min(CHUNK_TABLES, maxOut - tables.length);
    const facts = HEADER_BYTES + 8 * (places.length + typeinfos.length + imported.length);
    const data = facts + align8(places.length), out = data + align8(length), size = out + RECORD_BYTES * cap;
    const page = run(autoWasm, size, (scan, buffer, ptr) => {
      const head = new Uint32Array(buffer, ptr, 16), wide = new BigUint64Array(buffer, ptr, facts / 8);
      head.set([length, width, Number(linkedIn) | (last ? 2 : 0) | (slots ? 4 : 0), cap]);
      wide.set([base, textLo, textHi, imageBase], 2);
      wide.set(places, 8);
      wide.set(typeinfos, 8 + places.length);
      wide.set(imported, 8 + places.length + typeinfos.length);
      if (linkedIn && places.length) lookUpNames(new Uint8Array(buffer, ptr + facts, places.length), places, bytes, va, slots, width);
      new Uint8Array(buffer, ptr + data, length).set(bytes.subarray(start, end));
      if (scan(ptr, size, 0, places.length, typeinfos.length, imported.length) !== 0) return null;
      const count = head[12], resume = head[13];
      if (count > cap || resume !== NO_RESUME && resume >= length) return null;
      return { resume, rows:new Uint32Array(buffer, ptr + out, 8 * count).slice() };
    });
    if (!page) return null;
    for (let i = 0; i < page.rows.length; i += 8) tables.push(record(page.rows, i, start));
    if (page.resume === NO_RESUME) {
      if (end === bytes.length) break;
      if (last && page.rows.length && tables[tables.length - 1].vtableOff + tables[tables.length - 1].entryCount * width === end) truncated = true;
      start = end - width;
      wanted = CHUNK_BYTES;
    } else if (page.resume === 0 && !page.rows.length) wanted *= 2;
    else { start += page.resume; wanted = CHUNK_BYTES; }
  }
  return { tables, truncated:truncated || tables.length >= maxOut };
}

function record(rows, i, start) {
  const wide = (lo) => (BigInt(rows[i + lo + 1]) << 32n) | BigInt(rows[i + lo]);
  const flags = rows[i + 3];
  return {
    vtableOff:start + rows[i], entryCount:rows[i + 1], exactEntryCount:true, offsetToTop:rows[i + 2] | 0, hasRtti:true, pacStripped:false,
    rttiVa:wide(4), firstFnVa:wide(6), flags, encoding:flags & 4 ? 'chained_offset' : 'absolute',
  };
}

/** With the C++ runtime linked in, a typeinfo object is [relocated word, relocated name]. */
function lookUpNames(facts, places, bytes, va, slots, width) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), step = BigInt(width);
  for (let i = 0; i < places.length; i += 1) {
    const at = Number(places[i] - va);
    const word = width === 8 ? view.getBigUint64(at, true) : BigInt(view.getUint32(at, true));
    facts[i] = Number(!!relocatedPointerAt(slots, word + step) && !!relocatedPointerAt(slots, word));
  }
}

/** The engine's answer to mergeLoaderVtables(), or null when manual mode has no engine. */
export function mergeLoaderVtablesWasm(scanned, known, width, autoWasm) {
  if (!known.length) return scanned;
  const merged = [];
  for (let i = 0, j = 0; i < scanned.length || j < known.length;) {
    const n = Math.min(MERGE_ROWS, scanned.length - i), m = Math.min(MERGE_ROWS, known.length - j);
    const rows = 16 + 2 * (n + m), size = align8(4 * (rows + n + m));
    const page = run(autoWasm, size, (merge, buffer, ptr) => {
      const words = new Uint32Array(buffer, ptr, size / 4);
      for (let k = 0; k < n + m; k += 1) {
        const table = k < n ? scanned[i + k] : known[j + k - n];
        words[16 + 2 * k] = table.vtableOff;
        words[17 + 2 * k] = table.entryCount * (table.encoding === 'relative32' ? 4 : width);
      }
      const more = Number(i + n < scanned.length) | (j + m < known.length ? 2 : 0);
      if (merge(ptr, size, 1, n, m, more) !== 0) return null;
      const [a, b, count] = words;
      if (!(a + b) || a > n || b > m || count > a + b) return null;
      return { a, b, order:words.slice(rows, rows + count) };
    });
    if (!page) return null;
    for (const id of page.order) merged.push(id >= LOADER ? known[j + id - LOADER] : scanned[i + id]);
    i += page.a; j += page.b;
  }
  return merged;
}
