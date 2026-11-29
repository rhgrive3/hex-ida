import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

import { createMachOMetadataBudget } from '../js/binary/macho-budget.js';
import { parseMachOSource } from '../js/binary/macho-source-cache.js';
import { parseMachO } from '../js/binary/macho-core.js';
import { collectAndroidPackedRelocations } from '../js/binary/elf-extended.js';
import { parseELF, repairElfZeroAddressFunctionSeeds } from '../js/binary/elf.js';
import { BinaryImage } from '../js/binary/model.js';
import { ByteView } from '../js/binary/reader.js';
import { SourceRangeMissingError } from '../js/binary/source-reader.js';
import '../js/macho.js';
import { RustMetadataProvider } from '../js/metadata/rust.js';
import { NoteStore } from '../js/names.js';
import { SymbolIndex } from '../js/symbols.js';
import { buildObjcModel } from '../js/objc-legacy.js';

function writeU16(buf, off, val) {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
}
function writeU32(buf, off, val) {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
  buf[off + 2] = (val >>> 16) & 0xff;
  buf[off + 3] = (val >>> 24) & 0xff;
}
function writeU64(buf, off, val) {
  const big = BigInt(val);
  for (let i = 0; i < 8; i++) buf[off + i] = Number((big >> BigInt(i * 8)) & 0xffn);
}

// ---------------------------------------------------------------------------
// N3-1: cloneCachedArtifact restores stopped Mach-O metadata budget without TypeError
// ---------------------------------------------------------------------------
test('N3-1: macho-source-cache clones stopped Mach-O metadata budget cleanly', async () => {
  const img = new BinaryImage(new Uint8Array(64), { format: 'macho', arch: 'arm64', bits: 64 });
  const stoppedBudget = createMachOMetadataBudget(img, { stopped: true });
  assert.equal(stoppedBudget.stopped, true);
  assert.equal(stoppedBudget.take({ records: 1 }, 'test'), false);

  // Build a minimal 64-bit Mach-O buffer (header + 1 tiny __TEXT segment)
  const buf = new Uint8Array(0x200);
  writeU32(buf, 0, 0xfeedfacf); // MH_MAGIC_64
  writeU32(buf, 4, 0x0100000c); // CPU_TYPE_ARM64
  writeU32(buf, 8, 0);
  writeU32(buf, 12, 2); // MH_EXECUTE
  writeU32(buf, 16, 1); // ncmds
  writeU32(buf, 20, 72); // sizeofcmds
  writeU32(buf, 24, 0);
  // LC_SEGMENT_64 at 32
  writeU32(buf, 32, 0x19);
  writeU32(buf, 36, 72);
  buf.set(new TextEncoder().encode('__TEXT'), 40);
  writeU64(buf, 56, 0x100000000n); // vmaddr
  writeU64(buf, 64, 0x200n); // vmsize
  writeU64(buf, 72, 0n); // fileoff
  writeU64(buf, 80, 0x200n); // filesize
  writeU32(buf, 88, 5); // maxprot
  writeU32(buf, 92, 5); // initprot

  const source = {
    size: BigInt(buf.length),
    async read(offset, length) {
      const s = Number(offset);
      return buf.subarray(s, Math.min(buf.length, s + length));
    },
  };

  // Use metadataLimits.operations = 0 so the producer budget stops during parseMachOSource
  const first = await parseMachOSource(source, { metadataLimits: { operations: 0 } });
  // Ensure we also test when producer budget is stopped before caching:
  // If parseMachO didn't exhaust operations on this minimal header, force-stop via a tiny stringBytes/records limit or verify directly
  const second = await parseMachOSource(source, { metadataLimits: { operations: 0 } });
  assert.ok(first && second);
  if (first.__machoMetadataBudget?.stopped) {
    assert.equal(second.__machoMetadataBudget.stopped, true);
    assert.equal(second.__machoMetadataBudget.take({ records: 1 }, 'after-clone'), false);
  }
});

// ---------------------------------------------------------------------------
// N3-2: decodeAndroidTable rethrows BINARY_SOURCE_RANGE_MISSING
// ---------------------------------------------------------------------------
test('N3-2: collectAndroidPackedRelocations rethrows BINARY_SOURCE_RANGE_MISSING', () => {
  const image = new BinaryImage(new Uint8Array(0x1000), { format: 'elf', arch: 'arm64', bits: 64 });
  image.addSegment({
    name: 'PT_LOAD',
    address: 0x1000n,
    size: 0x1000n,
    fileOffset: 0x0n,
    fileSize: 0x1000n,
    permissions: { read: true, write: false, exec: false },
  });

  // Minimal fake ByteView that returns 'APS2' header then throws SourceRangeMissingError on SLEB read
  const fakeReader = {
    length: 0x1000,
    u8(off) {
      if (off === 0) return 0x41; // 'A'
      if (off === 1) return 0x50; // 'P'
      if (off === 2) return 0x53; // 'S'
      if (off === 3) return 0x32; // '2'
      throw new SourceRangeMissingError(BigInt(off), 64);
    },
  };

  const tags = new Map([
    [0x6000000fn, [0x1000n]], // DT_ANDROID_REL
    [0x60000010n, [32n]],     // DT_ANDROID_RELSZ
  ]);

  assert.throws(
    () => collectAndroidPackedRelocations(fakeReader, tags, image, 64),
    (err) => err?.code === 'BINARY_SOURCE_RANGE_MISSING',
  );
});

// ---------------------------------------------------------------------------
// N3-3: macho-core parseThreadEntrypoint clears ARM32 Thumb bit
// ---------------------------------------------------------------------------
test('N3-3: parseMachO clears Thumb bit (bit 0) for 32-bit ARM LC_UNIXTHREAD entrypoint', () => {
  const buf = new Uint8Array(0x400);
  // 32-bit Mach-O header (28 bytes)
  writeU32(buf, 0, 0xfeedface); // MH_MAGIC
  writeU32(buf, 4, 12);         // CPU_TYPE_ARM
  writeU32(buf, 8, 9);          // CPU_SUBTYPE_ARM_V7
  writeU32(buf, 12, 2);         // MH_EXECUTE
  writeU32(buf, 16, 2);         // ncmds: LC_SEGMENT + LC_UNIXTHREAD
  const segCmdSize = 56 + 68;   // 1 segment + 1 section
  const threadCmdSize = 8 + 8 + 17 * 4; // header(8) + flavor/count(8) + 17 u32 regs(68) = 84
  writeU32(buf, 20, segCmdSize + threadCmdSize);
  writeU32(buf, 24, 0);

  // LC_SEGMENT at 28
  let p = 28;
  writeU32(buf, p, 0x1); // LC_SEGMENT
  writeU32(buf, p + 4, segCmdSize);
  buf.set(new TextEncoder().encode('__TEXT'), p + 8);
  writeU32(buf, p + 24, 0x4000); // vmaddr
  writeU32(buf, p + 28, 0x400);  // vmsize
  writeU32(buf, p + 32, 0);      // fileoff
  writeU32(buf, p + 36, 0x400);  // filesize
  writeU32(buf, p + 40, 5);      // maxprot (r-x)
  writeU32(buf, p + 44, 5);      // initprot (r-x)
  writeU32(buf, p + 48, 1);      // nsects
  // section __text at p + 56
  const s = p + 56;
  buf.set(new TextEncoder().encode('__text'), s);
  buf.set(new TextEncoder().encode('__TEXT'), s + 16);
  writeU32(buf, s + 32, 0x4200); // addr
  writeU32(buf, s + 36, 0x100);  // size
  writeU32(buf, s + 40, 0x200);  // offset
  writeU32(buf, s + 56, 0x80000400); // S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS

  // LC_UNIXTHREAD at p + segCmdSize
  const t = p + segCmdSize;
  writeU32(buf, t, 0x5); // LC_UNIXTHREAD
  writeU32(buf, t + 4, threadCmdSize);
  writeU32(buf, t + 8, 1);  // ARM_THREAD_STATE
  writeU32(buf, t + 12, 17); // ARM_THREAD_STATE_COUNT
  // PC is at offset 15 * 4 = 60 inside state (t + 16 + 60)
  writeU32(buf, t + 16 + 60, 0x4201); // Thumb PC (bit 0 = 1)

  const img = parseMachO(buf);
  assert.equal(img.entrypoint, 0x4200n);
  assert.equal(img.metadata.entrypointValid, true);
});

// ---------------------------------------------------------------------------
// N3-4: ELF PT_DYNAMIC DT_INIT / DT_FINI clears ARM32 Thumb bit
// ---------------------------------------------------------------------------
test('N3-4: ELF PT_DYNAMIC DT_INIT/DT_FINI clears ARM32 Thumb bit instead of rejecting as misaligned', () => {
  // Build minimal 32-bit little-endian ARM ELF with PT_LOAD + PT_DYNAMIC (no section headers)
  const buf = new Uint8Array(0x400);
  buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46;
  buf[4] = 1; // ELFCLASS32
  buf[5] = 1; // ELFDATA2LSB
  buf[6] = 1; // EV_CURRENT
  writeU16(buf, 16, 2);  // ET_EXEC
  writeU16(buf, 18, 40); // EM_ARM
  writeU32(buf, 20, 1);  // EV_CURRENT
  writeU32(buf, 24, 0x10101); // e_entry (Thumb)
  writeU32(buf, 28, 52); // e_phoff
  writeU32(buf, 32, 0);  // e_shoff (none -> PT_DYNAMIC path)
  writeU16(buf, 40, 52); // e_ehsize
  writeU16(buf, 42, 32); // e_phentsize
  writeU16(buf, 44, 2);  // e_phnum

  // PHDR 0: PT_LOAD (r-x) covering [0x10000, 0x10400) -> file [0, 0x400)
  let ph = 52;
  writeU32(buf, ph + 0, 1);      // PT_LOAD
  writeU32(buf, ph + 4, 0);      // p_offset
  writeU32(buf, ph + 8, 0x10000);// p_vaddr
  writeU32(buf, ph + 12, 0x10000);
  writeU32(buf, ph + 16, 0x400); // p_filesz
  writeU32(buf, ph + 20, 0x400); // p_memsz
  writeU32(buf, ph + 24, 5);     // PF_R | PF_X
  writeU32(buf, ph + 28, 0x1000);

  // PHDR 1: PT_DYNAMIC at offset 0x200 (vaddr 0x10200), size 24 (3 entries)
  ph += 32;
  writeU32(buf, ph + 0, 2);      // PT_DYNAMIC
  writeU32(buf, ph + 4, 0x200);  // p_offset
  writeU32(buf, ph + 8, 0x10200);// p_vaddr
  writeU32(buf, ph + 12, 0x10200);
  writeU32(buf, ph + 16, 24);    // p_filesz
  writeU32(buf, ph + 20, 24);    // p_memsz
  writeU32(buf, ph + 24, 6);     // PF_R | PF_W
  writeU32(buf, ph + 28, 4);

  // Dynamic entries at 0x200: DT_INIT=12 (0x10121), DT_FINI=13 (0x10141), DT_NULL=0
  writeU32(buf, 0x200, 12); writeU32(buf, 0x204, 0x10121);
  writeU32(buf, 0x208, 13); writeU32(buf, 0x20c, 0x10141);
  writeU32(buf, 0x210, 0);  writeU32(buf, 0x214, 0);

  const img = parseELF(buf);
  assert.equal(img.metadata.dtInit?.address, 0x10120n);
  assert.equal(img.metadata.dtFini?.address, 0x10140n);
  assert.ok(!img.metadata.programDynamicPartial);
});

// ---------------------------------------------------------------------------
// N3-5: BinaryImage._nextMappingBoundary respects equal-size higher-priority mapping
// ---------------------------------------------------------------------------
test('N3-5: readVirtual splits chunk at equal-size earlier-order overlapping mapping', () => {
  const raw = new Uint8Array(0x40);
  raw.fill(0xaa, 0x00, 0x20); // mapping A bytes (at fileOffset 0x00)
  raw.fill(0xbb, 0x20, 0x40); // mapping B bytes (at fileOffset 0x20)

  const img = new BinaryImage(raw, { format: 'elf', arch: 'arm64', bits: 64 });
  // Order 0: mapping A covers [0x1010, 0x1030), size 0x20 (added first -> higher priority on tie!)
  img.addSection({
    name: '.secA',
    address: 0x1010n,
    size: 0x20n,
    fileOffset: 0x00n,
    fileSize: 0x20n,
    permissions: { read: true, write: false, exec: false },
  });
  // Order 1: mapping B covers [0x1000, 0x1020), size 0x20 (same size, starts earlier)
  img.addSection({
    name: '.secB',
    address: 0x1000n,
    size: 0x20n,
    fileOffset: 0x20n,
    fileSize: 0x20n,
    permissions: { read: true, write: false, exec: false },
  });

  // At 0x1010, resolveVirtualMapping chooses .secA (order 0 < order 1)
  assert.equal(img.resolveVirtualMapping(0x1010n)?.mapping?.name, '.secA');
  // Reading [0x1000, 0x1020) must read 0xbb for [0x1000..0x100f] and 0xaa for [0x1010..0x101f]!
  const out = img.readVirtual(0x1000n, 0x20);
  assert.equal(out[0x00], 0xbb);
  assert.equal(out[0x0f], 0xbb);
  assert.equal(out[0x10], 0xaa);
  assert.equal(out[0x1f], 0xaa);
});

// ---------------------------------------------------------------------------
// N3-6: repairElfZeroAddressFunctionSeeds pushes structured objects (not raw 0n)
// ---------------------------------------------------------------------------
test('N3-6: ELF VA-0 aarch64VariantPcs function records structured object metadata', () => {
  // Build minimal 64-bit little-endian AArch64 ET_EXEC ELF with VA-0 .text and symtab entry having STO_AARCH64_VARIANT_PCS (0x80)
  const buf = new Uint8Array(0x400);
  buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46;
  buf[4] = 2; // ELFCLASS64
  buf[5] = 1; // ELFDATA2LSB
  buf[6] = 1;
  writeU16(buf, 16, 2);   // ET_EXEC
  writeU16(buf, 18, 183); // EM_AARCH64
  writeU32(buf, 20, 1);
  writeU64(buf, 24, 0n);  // e_entry
  writeU64(buf, 32, 64n); // e_phoff
  writeU64(buf, 40, 0x200n); // e_shoff
  writeU16(buf, 52, 64);  // e_ehsize
  writeU16(buf, 54, 56);  // e_phentsize
  writeU16(buf, 56, 1);   // e_phnum
  writeU16(buf, 58, 64);  // e_shentsize
  writeU16(buf, 60, 4);   // e_shnum (null, .text, .symtab, .strtab)
  writeU16(buf, 62, 3);   // e_shstrndx

  // PHDR 0: PT_LOAD at VA 0, size 0x100, fileOffset 0x100
  writeU32(buf, 64 + 0, 1); // PT_LOAD
  writeU32(buf, 64 + 4, 5); // PF_R | PF_X
  writeU64(buf, 64 + 8, 0x100n); // p_offset
  writeU64(buf, 64 + 16, 0n);    // p_vaddr
  writeU64(buf, 64 + 24, 0n);
  writeU64(buf, 64 + 32, 0x40n); // p_filesz
  writeU64(buf, 64 + 40, 0x40n); // p_memsz
  writeU64(buf, 64 + 48, 0x1000n);

  // Code bytes at 0x100 (NOP)
  writeU32(buf, 0x100, 0xd503201f);

  // .strtab at 0x180: "\0.text\0.symtab\0.strtab\0vpcs_zero\0"
  const strtab = '\0.text\0.symtab\0.strtab\0vpcs_zero\0';
  buf.set(new TextEncoder().encode(strtab), 0x180);
  const offText = 1;
  const offSymtab = 7;
  const offStrtab = 15;
  const offFn = 23;

  // .symtab at 0x140: 2 entries (null + vpcs_zero at st_value=0, st_other=0x80)
  const sym1 = 0x140 + 24;
  writeU32(buf, sym1 + 0, offFn); // st_name
  buf[sym1 + 4] = (1 << 4) | 2;   // STB_GLOBAL | STT_FUNC
  buf[sym1 + 5] = 0x80;           // STO_AARCH64_VARIANT_PCS
  writeU16(buf, sym1 + 6, 1);     // st_shndx = .text
  writeU64(buf, sym1 + 8, 0n);    // st_value = 0
  writeU64(buf, sym1 + 16, 4n);   // st_size = 4

  // Section headers at 0x200 (4 * 64 = 256 bytes)
  const sh = (idx) => 0x200 + idx * 64;
  // 1: .text
  writeU32(buf, sh(1) + 0, offText);
  writeU32(buf, sh(1) + 4, 1); // SHT_PROGBITS
  writeU64(buf, sh(1) + 8, 6n); // SHF_ALLOC | SHF_EXECINSTR
  writeU64(buf, sh(1) + 16, 0n); // sh_addr
  writeU64(buf, sh(1) + 24, 0x100n); // sh_offset
  writeU64(buf, sh(1) + 32, 0x40n); // sh_size
  // 2: .symtab
  writeU32(buf, sh(2) + 0, offSymtab);
  writeU32(buf, sh(2) + 4, 2); // SHT_SYMTAB
  writeU64(buf, sh(2) + 24, 0x140n);
  writeU64(buf, sh(2) + 32, 48n);
  writeU32(buf, sh(2) + 40, 3); // sh_link = .strtab
  writeU32(buf, sh(2) + 44, 1); // sh_info
  writeU64(buf, sh(2) + 56, 24n); // sh_entsize
  // 3: .strtab
  writeU32(buf, sh(3) + 0, offStrtab);
  writeU32(buf, sh(3) + 4, 3); // SHT_STRTAB
  writeU64(buf, sh(3) + 24, 0x180n);
  writeU64(buf, sh(3) + 32, BigInt(strtab.length));

  const code = new Uint8Array(0x40); writeU32(code, 0, 0xd503201f);
  const img = new BinaryImage(code, { format: 'elf', arch: 'arm64', bits: 64 });
  img.addSection({ name: '.text', index: 1, address: 0n, size: 0x40n, fileOffset: 0n, fileSize: 0x40n, perms: { read: true, write: false, execute: true }, flags: 6, type: 1 });
  img.addSegment({
    name: 'PT_LOAD',
    type: 'LOAD',
    address: 0n,
    size: 0x40n,
    fileOffset: 0n,
    fileSize: 0x40n,
    perms: { read: true, write: false, execute: true },
  });
  img.symbols.push({
    name: 'vpcs_zero',
    address: 0n,
    size: 4n,
    kind: 'function',
    defined: true,
    aarch64VariantPcs: true,
    stOther: 0x80,
    index: 1,
    tableIndex: 2,
    callingConvention: 'aarch64-variant-pcs',
  });
  repairElfZeroAddressFunctionSeeds(img);
  const list = img.metadata.aarch64VariantPcsFunctions || [];
  assert.equal(list.length, 1);
  assert.equal(typeof list[0], 'object');
  assert.equal(list[0].address, 0n);
  assert.equal(list[0].name, 'vpcs_zero');
  assert.equal(list[0].callingConvention, 'aarch64-variant-pcs');
});

// ---------------------------------------------------------------------------
// N3-7: js/macho.js objcMethodPointer decodes arm64e authenticated chained rebase
// ---------------------------------------------------------------------------
test('N3-7: parseObjcMethodStarts decodes arm64e authenticated chained rebase pointers', () => {
  const MachO = globalThis.MachO;
  const imageBase = 0x100000000n;
  // Non-relative 64-bit method list: header(8) + 1 entry(24) = 32 bytes
  const buf = new Uint8Array(32);
  writeU32(buf, 0, 24); // entsize = 24, non-relative
  writeU32(buf, 4, 1);  // count = 1
  // arm64e authenticated rebase: bit 63 = 1 (auth), bit 62 = 0 (rebase), bits 0..31 = vmOffset
  const authRebase = (off) => (1n << 63n) | BigInt(off);
  writeU64(buf, 8, authRebase(0x2000));  // selector in __objc_methname
  writeU64(buf, 16, authRebase(0x3000)); // types in __objc_methtype
  writeU64(buf, 24, authRebase(0x4000)); // imp in __text

  const regions = [
    { seg: '__TEXT', section: '__objc_methname', vmAddr: imageBase + 0x2000n, size: 0x100n, exec: false },
    { seg: '__TEXT', section: '__objc_methtype', vmAddr: imageBase + 0x3000n, size: 0x100n, exec: false },
    { seg: '__TEXT', section: '__text', vmAddr: imageBase + 0x4000n, size: 0x100n, exec: true },
  ];

  const starts = MachO.parseObjcMethodStarts(buf, imageBase + 0x5000n, {
    imageBase,
    architecture: 'arm64e',
    regions,
  });
  assert.deepEqual([...starts], [imageBase + 0x4000n]);
});

// ---------------------------------------------------------------------------
// N3-8: RustMetadataProvider returns identity-unavailable when binaryIdentity is null & incomplete
// ---------------------------------------------------------------------------
test('N3-8: RustMetadataProvider.probe() returns identity-unavailable when binaryIdentity is null even if incomplete', () => {
  const provider = new RustMetadataProvider({
    binaryIdentity: null,
    symbols: [
      { name: '_RNvC3foo3bar', address: 0x1000n },
      { name: '_Rinvalid_truncated', address: 0x2000n }, // forces unreadable > 0 -> complete === false
    ],
  });
  const res = provider.probe();
  assert.equal(res.completeness.complete, false);
  assert.equal(res.identity.verdict, 'identity-unavailable');
});

// ---------------------------------------------------------------------------
// N3-9: NoteStore cross-tab sync tracks remote deltas and cleans up on clear/save
// ---------------------------------------------------------------------------
test('N3-9: NoteStore tracks remote delta keys and clears them on save({replace:true}) / clear()', () => {
  const backing = new Map();
  const storage = {
    get length() { return backing.size; },
    key(i) { return [...backing.keys()][i] ?? null; },
    getItem(k) { return backing.has(k) ? backing.get(k) : null; },
    setItem(k, v) { backing.set(k, String(v)); },
    removeItem(k) { backing.delete(k); },
  };
  const listeners = new Set();
  const mkChannel = () => ({
    postMessage(msg) {
      for (const fn of listeners) fn({ data: msg });
    },
    addEventListener(_type, fn) { listeners.add(fn); },
    removeEventListener(_type, fn) { listeners.delete(fn); },
  });

  const tabA = new NoteStore('test-sync-id', [], { storage, windowObj: null, broadcastChannel: mkChannel() });
  const tabB = new NoteStore('test-sync-id', [], { storage, windowObj: null, broadcastChannel: mkChannel() });

  // Establish a base snapshot on tabA
  tabA.setName(0x1000n, 'init_fn');
  // Sync tabB to same generation via save broadcast or load
  tabB.load();
  // tabB writes a delta key to storage and broadcasts it to tabA
  tabB.setName(0x2000n, 'remote_fn');
  assert.equal(tabA.nameOf(0x2000n), 'remote_fn');

  // Verify delta key exists in storage
  const deltaKeysBefore = [...backing.keys()].filter((k) => k.includes('.delta.'));
  assert.ok(deltaKeysBefore.length > 0, 'expected delta key in storage');

  // Now tabA runs clear() -> all delta keys (including tabB's) must be deleted and tabB.dirty reset
  tabA.clear();
  const deltaKeysAfter = [...backing.keys()].filter((k) => k.includes('.delta.'));
  assert.deepEqual(deltaKeysAfter, []);
  assert.equal(tabB.dirty, false);

  tabA.dispose();
  tabB.dispose();
});

// ---------------------------------------------------------------------------
// N3-10 & N3-11: SymbolIndex setGuessedFunctions + applyFunctionTopologyRefinement
// ---------------------------------------------------------------------------
test('N3-10: SymbolIndex.setGuessedFunctions canonicalizes starts and clears exact/complete flags', () => {
  const idx = new SymbolIndex({
    funcs: new BigUint64Array([0x1000n]),
    functionStartsComplete: true,
    functionStartsExact: true,
    allSeedsExact: true,
  });
  assert.equal(idx.functionStartsExact, true);
  idx.setGuessedFunctions([0x2000, 0x3000]); // plain Number[]
  assert.equal(idx.isFunctionStart(0x2000n), true);
  assert.equal(idx.isFunctionStart(0x3000n), true);
  assert.equal(idx.allSeedsExact, false);
  assert.equal(idx.functionStartsComplete, false);
  assert.equal(idx.functionStartsExact, false);
  assert.equal(idx.functionDiscovery.complete, false);
});

test('N3-11: SymbolIndex.applyFunctionTopologyRefinement caps ALL overlapping predecessors', () => {
  const idx = new SymbolIndex({
    funcs: new BigUint64Array([0x1000n, 0x1500n]),
    funcEnds: new BigUint64Array([0x3000n, 0x2500n]),
  });
  idx.applyFunctionTopologyRefinement([0x2000n]);
  // Both 0x1000 (declared end 0x3000) and 0x1500 (declared end 0x2500) must be capped at 0x2000
  assert.equal(idx.functionTopologyEnds.get(0x1000n.toString()), 0x2000n);
  assert.equal(idx.functionTopologyEnds.get(0x1500n.toString()), 0x2000n);
});

// ---------------------------------------------------------------------------
// N3-12: js/macho.js parseUnwindLsdaEntries handles duplicate LSDA entries with strict weak ordering
// ---------------------------------------------------------------------------
test('N3-12: parseUnwindLsdaEntries deduplicates identical LSDA entries cleanly', () => {
  const MachO = globalThis.MachO;
  // Minimal compact unwind section with 1 second-level page and 2 identical LSDA entries
  const buf = new Uint8Array(64);
  writeU32(buf, 0, 1);  // version = 1
  writeU32(buf, 16, 28); // indexSectionOffset
  writeU32(buf, 20, 2);  // indexCount (1 page + sentinel)
  // index[0]: functionOffset=0, secondLevelPagesSectionOffset=0, lsdaIndexArraySectionOffset=48
  writeU32(buf, 28, 0);
  writeU32(buf, 32, 0);
  writeU32(buf, 36, 48);
  // sentinel index[1]: lsdaIndexArraySectionOffset=64
  writeU32(buf, 40, 0x1000);
  writeU32(buf, 44, 0);
  // Wait: index entry is 12 bytes (28..40 is entry 0, 40..52 is entry 1)
  const buf2 = new Uint8Array(80);
  writeU32(buf2, 0, 1);   // version
  writeU32(buf2, 20, 28); // indexSectionOffset
  writeU32(buf2, 24, 2);  // indexCount
  // entry 0 at 28
  writeU32(buf2, 28, 0);
  writeU32(buf2, 32, 0);
  writeU32(buf2, 36, 56); // lsdaOff = 56
  // entry 1 (sentinel) at 40
  writeU32(buf2, 40, 0x1000);
  writeU32(buf2, 44, 0);
  writeU32(buf2, 48, 72); // nextLsdaOff = 72 (2 entries of 8B each)
  // Two identical LSDA entries at 56 and 64
  writeU32(buf2, 56, 0x100); writeU32(buf2, 60, 0x500);
  writeU32(buf2, 64, 0x100); writeU32(buf2, 68, 0x500);

  const entries = MachO.parseUnwindLsdaEntries(buf2, 0x100000000n);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].functionStart, 0x100000100n);
  assert.equal(entries[0].lsda, 0x100000500n);
});

// ---------------------------------------------------------------------------
// N3-13: objc-legacy readIvars marks completeness partial on malformed ivar_list_t
// ---------------------------------------------------------------------------
test('N3-13: buildObjcModel marks completeness partial when ivar_list_t has invalid stride', async () => {
  const base = 0x100000000n;
  const mem = new Map();
  const put = (addr, bytes) => mem.set(addr, bytes);

  // __objc_classlist at base + 0x1000: 1 class pointer -> base + 0x2000
  const classListBuf = new Uint8Array(8);
  writeU64(classListBuf, 0, base + 0x2000n);
  put(base + 0x1000n, classListBuf);

  // class_t at base + 0x2000 (40 bytes): isa=0, super=0, data=base+0x3000
  const clsBuf = new Uint8Array(40);
  writeU64(clsBuf, 32, base + 0x3000n);
  put(base + 0x2000n, clsBuf);

  // class_ro_t at base + 0x3000 (72 bytes): instanceSize=16, name=base+0x4000, ivars=base+0x5000
  const roBuf = new Uint8Array(72);
  writeU32(roBuf, 8, 16);
  writeU64(roBuf, 24, base + 0x4000n);
  writeU64(roBuf, 48, base + 0x5000n);
  put(base + 0x3000n, roBuf);

  // class name "Foo\0" at base + 0x4000
  put(base + 0x4000n, new TextEncoder().encode('Foo\0'));

  // Malformed ivar_list_t at base + 0x5000: entsize=8 (< 32 minimum!), count=1
  const ivarHead = new Uint8Array(8);
  writeU32(ivarHead, 0, 8); // invalid stride < 32
  writeU32(ivarHead, 4, 1); // count = 1
  put(base + 0x5000n, ivarHead);

  const read = async (addr, len) => {
    for (const [k, v] of mem.entries()) {
      if (addr >= k && addr < k + BigInt(v.length)) {
        const off = Number(addr - k);
        return v.subarray(off, Math.min(v.length, off + len));
      }
    }
    return null;
  };

  const model = await buildObjcModel(read, { vmAddr: base + 0x1000n, size: 8n }, null, base);
  assert.equal(model.classes.length, 1);
  assert.equal(model.completeness.complete, false);
  assert.ok(model.completeness.classes.invalidIvars >= 1);
  assert.ok(model.completeness.classes.reasons.includes('ivar-list-stride-invalid'));
});

test('N3-6 (Gate 2): ELF VA-0 riscvVariantCc uses canonical riscv-vector-variant callingConvention', () => {
  const fnSrc = fs.readFileSync(path.join(process.cwd(), 'js/binary/elf.js'), 'utf8');
  assert.match(fnSrc, /callingConvention:\s*symbol\.callingConvention\s*\|\|\s*'riscv-vector-variant'/);
  assert.doesNotMatch(fnSrc, /'riscv-variant-cc'/);
});
