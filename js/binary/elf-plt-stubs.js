// @ts-check
import { mappedELFFileSpanForVa } from './elf-mapping.js';
import { markELFMetadataPartial } from './elf-budget.js';

// REG-ELF-PLT-STUBS (tests/loader-elf-plt-stubs.test.mjs).
// Name the PLT stubs the AAELF64 PLT0 proof (elf-dynamic-original.js) does not
// cover: BTI/PAC and big-endian AArch64, x86-64, i386, Arm and RISC-V.
// Concrete failure: Android `-mbranch-protection=standard` starts PLT0 with
// `bti c`, so every import call in the library stayed `sub_...`.
//
// A stub is published only when its own instructions load the exact GOT slot
// of a symbol-bearing JUMP_SLOT/GLOB_DAT relocation. Section names merely
// bound the scan; they never name anything.
//
// This is loader metadata: a few KiB of .plt read once while the image opens,
// before any engine session exists, so it stays beside the relocation tables
// in JS instead of crossing into WASM (0.2 ms for 1,000 stubs).
const EM_386 = 3, EM_ARM = 40, EM_X86_64 = 62, EM_AARCH64 = 183, EM_RISCV = 243;
const SLOT_RELOCATIONS = new Map([
  [EM_386, new Set([6, 7])],            // GLOB_DAT, JMP_SLOT
  [EM_X86_64, new Set([6, 7])],         // GLOB_DAT, JUMP_SLOT
  [EM_ARM, new Set([21, 22])],          // GLOB_DAT, JUMP_SLOT
  [EM_AARCH64, new Set([1025, 1026])],  // GLOB_DAT, JUMP_SLOT
  [EM_RISCV, new Set([2, 5])],          // 64 (GOT entry), JUMP_SLOT
]);
const PLT_SECTION = /^\.i?plt(?:\.(?:sec|got|bnd))?$/;
const MAX_STUB_BYTES = 8 * 1024 * 1024;
const SECTIONLESS_SCAN_LIMIT = 1 << 20;

const u32 = (b, p) => (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
const i32 = (b, p) => u32(b, p) | 0;

// adrp x16; ldr x17,[x16,#lo]; add x16,x16,#lo; [autia1716|nop]; br x17|braa
function decodeAArch64(b, p, va) {
  const start = p;
  if (p + 4 <= b.length && u32(b, p) === 0xd503245f) p += 4; // bti c
  if (p + 16 > b.length) return null;
  const adrp = u32(b, p), ldr = u32(b, p + 4), add = u32(b, p + 8);
  if (((adrp & 0x9f00001f) >>> 0) !== 0x90000010) return null;
  if (((ldr & 0xffc003ff) >>> 0) !== 0xf9400211) return null;
  if (((add & 0xffc003ff) >>> 0) !== 0x91000210) return null;
  let q = p + 12;
  if (u32(b, q) === 0xd503219f || u32(b, q) === 0xd503201f) q += 4; // autia1716 / nop
  if (q + 4 > b.length || (u32(b, q) !== 0xd61f0220 && u32(b, q) !== 0xd71f0a30)) return null; // br x17 / braa x17,x16
  let page = (((adrp >>> 5) & 0x7ffff) << 2) | ((adrp >>> 29) & 3);
  if (page & 0x100000) page -= 0x200000;
  const base = ((va + BigInt(p - start)) & ~0xfffn) + (BigInt(page) << 12n);
  const slot = base + BigInt(((ldr >>> 10) & 0xfff) * 8);
  if (slot !== base + BigInt((add >>> 10) & 0xfff)) return null;
  // lld reserves 24 bytes per entry once BTI or PAC is on and fills with NOP.
  let end = q + 4;
  while (end - start < 24 && end + 4 <= b.length && u32(b, end) === 0xd503201f) end += 4;
  return { slot, size:end - start };
}

// The 32 bytes ahead of the first AArch64 stub must be a whole lazy resolver:
// [bti c]; stp x16,x30,[sp,#-16]!; adrp; ldr; add; br x17; nop... A PLT0 that
// fails this is refused by the AAELF64 proof too, so its stubs stay unnamed
// (tests/binary/aarch64-plt-thunk-symbols.test.mjs, corruptNop).
function hasAArch64Resolver(b, p, va, gotBase) {
  let q = p - 32;
  if (q < 0) return false;
  if (u32(b, q) === 0xd503245f) q += 4;
  if (u32(b, q) !== 0xa9bf7bf0) return false;
  const tail = decodeAArch64(b, q + 4, va - BigInt(p - q - 4));
  if (!tail || (gotBase != null && tail.slot !== gotBase + 16n)) return false;
  for (q += 20; q < p; q += 4) if (u32(b, q) !== 0xd503201f) return false;
  return true;
}

// [endbr64] [bnd] jmp *slot(%rip), then lazy push/padding up to 16 (or 8) bytes.
function decodeX8664(b, p, va) {
  const start = p;
  if (p + 4 <= b.length && u32(b, p) === 0xfa1e0ff3) p += 4;
  if (b[p] === 0xf2) p++;
  if (p + 6 > b.length || b[p] !== 0xff || b[p + 1] !== 0x25) return null;
  const slot = va + BigInt(p - start + 6) + BigInt(i32(b, p + 2));
  return { slot, size:x86StubSize(b, start, p + 6) };
}

// jmp *abs32 (non-PIC) or jmp *disp32(%ebx) with %ebx = DT_PLTGOT.
function decodeI386(b, p, va, gotBase) {
  const start = p;
  if (p + 4 <= b.length && u32(b, p) === 0xfb1e0ff3) p += 4;
  if (p + 6 > b.length || b[p] !== 0xff) return null;
  let slot;
  if (b[p + 1] === 0x25) slot = BigInt(u32(b, p + 2));
  else if (b[p + 1] === 0xa3 && gotBase != null) slot = BigInt.asUintN(32, gotBase + BigInt(i32(b, p + 2)));
  else return null;
  return { slot, size:x86StubSize(b, start, p + 6) };
}

function x86StubSize(b, start, end) {
  // .plt.got packs `jmp; xchg %ax,%ax` into 8 bytes; every other form is 16.
  return end - start === 6 && b[end] === 0x66 && b[end + 1] === 0x90 ? 8 : 16;
}

// add ip,pc,#hi ; [add ip,ip,#mid]... ; ldr pc,[ip,#lo]!
function decodeArm(b, p, va) {
  if (p + 8 > b.length) return null;
  const first = u32(b, p);
  if (((first & 0xfffff000) >>> 0) !== 0xe28fc000) {
    // Long form: ldr ip,[pc,#4]; add ip,ip,pc; ldr pc,[ip]; .word slot-(.+12)
    if (first !== 0xe59fc004 || p + 16 > b.length || u32(b, p + 4) !== 0xe08cc00f || u32(b, p + 8) !== 0xe59cf000) return null;
    return { slot:BigInt.asUintN(32, va + 12n + BigInt(u32(b, p + 12))), size:16 };
  }
  const rotated = (word) => {
    const rot = ((word >>> 8) & 15) * 2, value = word & 0xff;
    return rot ? ((value >>> rot) | (value << (32 - rot))) >>> 0 : value;
  };
  let slot = va + 8n + BigInt(rotated(first));
  let q = p + 4;
  while (q + 4 <= b.length && q - p <= 8 && ((u32(b, q) & 0xfffff000) >>> 0) === 0xe28cc000) {
    slot += BigInt(rotated(u32(b, q)));
    q += 4;
  }
  if (q + 4 > b.length || ((u32(b, q) & 0xfffff000) >>> 0) !== 0xe5bcf000) return null;
  slot = BigInt.asUintN(32, slot + BigInt(u32(b, q) & 0xfff));
  q += 4;
  const padded = q + 4 <= b.length && u32(b, q) === 0xd4d4d4d4; // lld trap fill
  return { slot, size:q + (padded ? 4 : 0) - p };
}

// auipc t3,%hi ; l[wd] t3,%lo(t3) ; jalr t1,t3 ; nop
function decodeRiscv(b, p, va, gotBase, bits) {
  if (p + 16 > b.length) return null;
  const auipc = u32(b, p), load = u32(b, p + 4);
  if ((auipc & 0xfff) !== 0xe17 || ((load & 0xfffff) >>> 0) !== (bits === 64 ? 0xe3e03 : 0xe2e03)) return null;
  if (u32(b, p + 8) !== 0x000e0367 || u32(b, p + 12) !== 0x00000013) return null;
  const slot = va + BigInt((auipc & 0xfffff000) | 0) + BigInt((load | 0) >> 20);
  return { slot:BigInt.asUintN(bits, slot), size:16 };
}

const DECODERS = new Map([
  [EM_386, { decode:decodeI386, step:16, alt:8 }],
  [EM_X86_64, { decode:decodeX8664, step:16, alt:8 }],
  [EM_ARM, { decode:decodeArm, step:4 }],
  [EM_AARCH64, { decode:decodeAArch64, step:4 }],
  [EM_RISCV, { decode:decodeRiscv, step:4 }],
]);

function relocationSlots(image, types) {
  const slots = new Map();
  for (const relocation of image.relocations || []) {
    if (!types.has(Number(relocation?.type)) || typeof relocation.address !== 'bigint') continue;
    if (typeof relocation.symbol !== 'string' || !relocation.symbol) continue;
    const previous = slots.get(relocation.address);
    // Two symbols bound to one slot is a contradiction, not a choice.
    if (previous !== undefined && previous?.symbol !== relocation.symbol) slots.set(relocation.address, null);
    else if (previous === undefined) slots.set(relocation.address, relocation);
  }
  return slots;
}

function stubRanges(image) {
  const sections = (image.sections || []).filter((s) => s?.source === 'section-header'
    && s.perms?.execute === true && PLT_SECTION.test(s.name || '') && s.fileSize > 0n);
  if (sections.length) return sections.map((s) => ({ address:s.address, size:s.fileSize, bounded:true }));
  if ((image.sections || []).some((s) => s?.source === 'section-header' && s.perms?.execute === true)) return [];
  const segments = (image.segments || []).filter((s) => s?.source === 'PT_LOAD' && s.perms?.execute === true && s.fileSize > 0n);
  const total = segments.reduce((sum, s) => sum + s.fileSize, 0n);
  // Without section headers, reading all of a large .text for optional names
  // would exhaust the source-backed metadata budget; fail closed instead.
  return total <= BigInt(SECTIONLESS_SCAN_LIMIT)
    ? segments.map((s) => ({ address:s.address, size:s.fileSize, bounded:false })) : [];
}

export function attachELFPltStubs(image) {
  const machine = Number(image?.metadata?.machine);
  const decoder = DECODERS.get(machine), types = SLOT_RELOCATIONS.get(machine);
  if (!decoder || !types || ![2, 3].includes(image.metadata.type) || !image.bytes) return image;
  if (image.symbols.some((s) => s?.source === 'elf-plt-structure')) return image; // AAELF64 proof already covered them
  const slots = relocationSlots(image, types);
  if (!slots.size) return image;
  const gotBase = typeof image.metadata.pltGot === 'bigint' ? image.metadata.pltGot : null;
  const named = new Set();
  for (const symbol of image.symbols) {
    // `$a`/`$x` mapping symbols and section symbols sit on every PLT entry of a
    // non-stripped Arm image; they describe bytes and are not a name.
    if (symbol?.defined && symbol.address != null && symbol.name && !symbol.name.startsWith('$') && symbol.kind !== 'section') named.add(symbol.address);
  }
  const imports = new Map();
  for (const entry of image.imports || []) if (entry?.name && !imports.has(entry.name)) imports.set(entry.name, entry);

  for (const range of stubRanges(image)) {
    if (range.size > BigInt(MAX_STUB_BYTES)) {
      markELFMetadataPartial(image, 'plt-stubs:size-limit', `ELF PLT at 0x${range.address.toString(16)} is larger than ${MAX_STUB_BYTES} bytes; its stubs stay unnamed`);
      continue;
    }
    const span = mappedELFFileSpanForVa(image, range.address, range.size);
    if (!span) continue;
    const bytes = image.bytes.subarray(span.start, span.start + Number(range.size));
    let resolverProven = machine !== EM_AARCH64;
    for (let p = 0; p + 4 <= bytes.length;) {
      const address = range.address + BigInt(p);
      const stub = decoder.decode(bytes, p, address, gotBase, image.bits);
      const relocation = stub ? slots.get(stub.slot) : null;
      if (!relocation) {
        // x86 code is unaligned bytes: only 8/16-byte entry boundaries count.
        p += decoder.alt ? decoder.alt - (p % decoder.alt) : decoder.step;
        continue;
      }
      if (!resolverProven && !(resolverProven = hasAArch64Resolver(bytes, p, address, gotBase))) break;
      if (!range.bounded && decoder.alt && !(bytes[p + 6] === 0x68 || bytes[p + 6] === 0x66)) { p += decoder.alt; continue; }
      p += stub.size;
      if (named.has(address)) continue;
      named.add(address);
      const imported = imports.get(relocation.symbol);
      image.symbols.push({
        name:relocation.symbol,
        address,
        size:BigInt(stub.size),
        kind:'stub',
        stub:true,
        binding:imported?.weak ? 'weak' : 'global',
        defined:true,
        sectionIndex:null,
        source:'elf-plt-structure',
        symbolIndex:relocation.symbolIndex ?? null,
        gotAddress:stub.slot,
        version:imported?.version ?? null,
        versionLibrary:imported?.versionLibrary ?? null,
        addressDomain:'virtual',
      });
    }
  }
  return image;
}
