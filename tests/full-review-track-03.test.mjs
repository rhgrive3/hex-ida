import test from 'node:test';
import assert from 'node:assert/strict';

import { ByteView } from '../js/binary/reader.js';
import { BinaryImage } from '../js/binary/model.js';
import { MemoryByteSource } from '../js/binary/source.js';
import { parseChainedBindingSites } from '../js/binary/macho-dyld.js';
import { parseMachOSource } from '../js/binary/macho-source-cache.js';
import { fingerprintFunction } from '../js/binary/fingerprint.js';
import {
  swiftNativePointerBytes,
  readSwiftMangledName,
  parseSwiftWitnessTable,
  buildSwiftMetadataModel,
} from '../js/swift.js';
import { parseSwiftCaptureSection } from '../js/swift-context.js';
import { sanitizePointer, pagedReader } from '../js/objc-legacy.js';
import { ObjcMetadataProvider } from '../js/metadata/objc.js';
import { parseMetadataFileInWorker } from '../js/il2cpp-runtime.js';
import { parsePclntabHeader, parseGoFunctions } from '../js/metadata/go.js';
import '../js/words.js';
import '../js/objc-stub-recovery.js';
import '../js/macho.js';

const { HexObjCStubRecovery, MachO } = globalThis;

// ---------------------------------------------------------------------------
// T3-H1: macho-dyld.js DYLD_CHAINED_PTR_START_MULTI page_start[0]-relative index
// ---------------------------------------------------------------------------
test('T3-H1: parseChainedBindingSites resolves DYLD_CHAINED_PTR_START_MULTI relative to page_start[0]', () => {
  // Build a minimal image with 1 segment (__DATA, 2 pages of 0x1000 bytes) and
  // a chained-fixups payload whose page 0 uses DYLD_CHAINED_PTR_START_MULTI.
  // pageCount = 2 -> valid overflow indices start at 2 (page_start[0] base).
  const pageSize = 0x1000;
  const segFileOff = 0x1000;
  const segSize = 0x2000;
  const fixupOff = 0x3000;
  const buf = new Uint8Array(0x4000);
  const dv = new DataView(buf.buffer);

  // Two bind pointers on page 0 at offsets 0x00 and 0x20 (format 6: DYLD_CHAINED_PTR_64_OFFSET)
  // bind = bit 63 = 1, next = 0, ordinal = 0 / 1
  dv.setBigUint64(segFileOff + 0x00, (1n << 63n) | 0n, true);
  dv.setBigUint64(segFileOff + 0x20, (1n << 63n) | 1n, true);

  // Fixups header (28 bytes) at fixupOff
  const startsOffset = 32;
  dv.setUint32(fixupOff + 0, 0, true); // version
  dv.setUint32(fixupOff + 4, startsOffset, true);

  // starts_in_image at fixupOff + 32: seg_count = 1, seg_info_offset[0] = 8
  const startsBase = fixupOff + startsOffset;
  dv.setUint32(startsBase + 0, 1, true);
  dv.setUint32(startsBase + 4, 8, true);

  // dyld_chained_starts_in_segment at startsBase + 8:
  // header(22) + page_start[2](4) + chain_starts[2](4) = 30 bytes
  const s = startsBase + 8;
  dv.setUint32(s + 0, 30, true);         // size
  dv.setUint16(s + 4, pageSize, true);   // page_size
  dv.setUint16(s + 6, 6, true);          // pointer_format (DYLD_CHAINED_PTR_64_OFFSET)
  dv.setBigUint64(s + 8, 0x1000n, true); // segment_offset = seg.address - imageBase
  dv.setUint32(s + 16, 0, true);         // max_valid_pointer
  dv.setUint16(s + 20, 2, true);         // page_count = 2
  // page_start[0] = MULTI | 2 (index 2 relative to page_start[0] -> first chain_starts entry)
  dv.setUint16(s + 22, 0x8000 | 2, true);
  // page_start[1] = NONE
  dv.setUint16(s + 24, 0xffff, true);
  // chain_starts at pool[2], pool[3]: 0x0000 (more), 0x8000 | 0x0020 (last)
  dv.setUint16(s + 26, 0x0000, true);
  dv.setUint16(s + 28, 0x8000 | 0x0020, true);

  const image = new BinaryImage(buf, {
    format: 'macho', arch: 'arm64', bits: 64, endian: 'little', imageBase: 0x100000000n,
  });
  image.addSegment({
    name: '__DATA', address: 0x100001000n, size: BigInt(segSize),
    fileOffset: BigInt(segFileOff), fileSize: BigInt(segSize),
    perms: { read: true, write: true, execute: false }, source: 'LC_SEGMENT_64',
  });
  image.finalize();

  const imports = [
    { name: '_sym0', sites: [] },
    { name: '_sym1', sites: [] },
  ];
  const r = new ByteView(buf, { littleEndian: true });
  const status = parseChainedBindingSites(r, { offset: fixupOff, size: 128 }, image, imports, image.segments);

  assert.equal(status.bindingSitesComplete, true, `unexpected reasons: ${status.bindingSiteReasons}`);
  assert.equal(status.bindingSites, 2);
  assert.equal(imports[0].sites[0].address, 0x100001000n);
  assert.equal(imports[1].sites[0].address, 0x100001020n);

  // Reject self-referencing MULTI index (oi = 0 < pageCount)
  dv.setUint16(s + 22, 0x8000 | 0, true);
  const imageBad = new BinaryImage(buf, {
    format: 'macho', arch: 'arm64', bits: 64, endian: 'little', imageBase: 0x100000000n,
  });
  imageBad.addSegment({
    name: '__DATA', address: 0x100001000n, size: BigInt(segSize),
    fileOffset: BigInt(segFileOff), fileSize: BigInt(segSize),
    perms: { read: true, write: true, execute: false }, source: 'LC_SEGMENT_64',
  });
  imageBad.finalize();
  const statusBad = parseChainedBindingSites(r, { offset: fixupOff, size: 128 }, imageBad, [
    { name: '_sym0', sites: [] },
    { name: '_sym1', sites: [] },
  ], imageBad.segments);
  assert.equal(statusBad.bindingSitesComplete, false);
  assert.equal(statusBad.bindingSites, 0);
});

// ---------------------------------------------------------------------------
// T3-H2: swift.js x86_64h pointer ABI
// ---------------------------------------------------------------------------
test('T3-H2: swiftNativePointerBytes and Swift parsers accept x86_64h as 8-byte pointer ABI', async () => {
  assert.equal(swiftNativePointerBytes('x86_64h'), 8);

  const mangled = new Uint8Array([0x53, 0x53, 0x00]); // "SS\0"
  const readMangled = async () => mangled;
  const nameRes = await readSwiftMangledName(readMangled, 0x1000n, { architecture: 'x86_64h' });
  assert.equal(nameRes.complete, true);
  assert.equal(nameRes.text, 'SS');

  const wtBytes = new Uint8Array(8);
  new DataView(wtBytes.buffer).setBigUint64(0, 0x100004000n, true);
  const entries = await parseSwiftWitnessTable(async () => wtBytes, 0x2000n, 1, 10, {
    architecture: 'x86_64h',
    allowRawPointers: true,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].target, 0x100004000n);
});

// ---------------------------------------------------------------------------
// T3-H3: objc-legacy.js sanitizePointer target===0n and high8+baseBig order
// ---------------------------------------------------------------------------
test('T3-H3: sanitizePointer rejects zero target for format 2/6 and composes high8 after base+target', () => {
  const base = 0x100000000n;
  // Format 6: target === 0n (only next=1 in bits 51..62) -> null
  assert.equal(sanitizePointer(1n << 51n, base, 6), null);
  // Format 2: target === 0n (only next=1) -> null
  assert.equal(sanitizePointer(1n << 51n, base, 2), null);

  // Format 6 with high8 = 0x80 and target = 0x1234
  const raw6 = 0x1234n | (0x80n << 36n);
  assert.equal(sanitizePointer(raw6, base, 6), (base + 0x1234n) | (0x80n << 56n));

  // Format 6 overflow when base + target > 56-bit with non-zero high8 -> null
  const hugeBase = 0x0100000000000000n;
  assert.equal(sanitizePointer(raw6, hugeBase, 6), null);

  // Format 7 (ARM64E offset) with high8 = 0x42 and target = 0x2000
  const raw7 = 0x2000n | (0x42n << 43n);
  assert.equal(sanitizePointer(raw7, base, 7), (base + 0x2000n) | (0x42n << 56n));
  assert.equal(sanitizePointer(raw7, hugeBase, 7), null);

  // Format 7 auth rebase overflow > u64 -> null
  const raw7Auth = (1n << 63n) | 0x100n;
  assert.equal(sanitizePointer(raw7Auth, 0xffffffffffffff80n, 7), null);
});

// ---------------------------------------------------------------------------
// T3-H4: metadata/objc.js preserves null imageBase for 4 GiB fallback estimation
// ---------------------------------------------------------------------------
test('T3-H4: ObjcMetadataProvider leaves omitted imageBase null so 4 GiB base estimation works', async () => {
  // Layout at base 0x100000000n using pointerFormat=6 (DYLD_CHAINED_PTR_64_OFFSET)
  const base = 0x100000000n;
  const mem = new Map();
  const writeBytes = (addr, bytes) => {
    for (let i = 0; i < bytes.length; i++) mem.set(addr + BigInt(i), bytes[i]);
  };
  const writeU64 = (addr, val) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, val, true);
    writeBytes(addr, b);
  };
  const writeU32 = (addr, val) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, val >>> 0, true);
    writeBytes(addr, b);
  };
  const writeCString = (addr, text) => {
    const enc = new TextEncoder().encode(text + '\0');
    writeBytes(addr, enc);
  };

  const classListAddr = base + 0x4000n;
  const classAddr = base + 0x5000n;
  const roAddr = base + 0x6000n;
  const nameAddr = base + 0x7000n;

  // __objc_classlist[0] = offset 0x5000n (format 6)
  writeU64(classListAddr, 0x5000n);
  // class_t at 0x5000: isa=0, super=0, data=offset 0x6000n
  writeU64(classAddr + 0n, 0n);
  writeU64(classAddr + 8n, 0n);
  writeU64(classAddr + 32n, 0x6000n);
  // class_ro_t at 0x6000: instanceSize=16, name=offset 0x7000n, methods/ivars/props=0
  writeU32(roAddr + 8n, 16);
  writeU64(roAddr + 24n, 0x7000n);
  writeU64(roAddr + 32n, 0n);
  writeU64(roAddr + 48n, 0n);
  writeU64(roAddr + 64n, 0n);
  writeCString(nameAddr, 'DemoClass');

  const readAt = async (addr, len) => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = mem.get(BigInt(addr) + BigInt(i)) ?? 0;
    return out;
  };

  const provider = new ObjcMetadataProvider({
    readAt,
    sections: [{ name: '__objc_classlist', vmAddr: classListAddr, size: 8n }],
    architecture: 'arm64',
    options: { pointerFormat: 6 }, // imageBase intentionally omitted
  });
  const result = await provider.probe();
  assert.equal(result.counts.types, 1);
  assert.equal(provider.types().records[0].name, 'DemoClass');
});

// ---------------------------------------------------------------------------
// T3-M1: binary/model.js readVirtualAsync AbortSignal propagation
// ---------------------------------------------------------------------------
test('T3-M1: BinaryImage.readVirtualAsync respects AbortSignal and propagates it to source', async () => {
  let receivedSignal = null;
  let reads = 0;
  const backing = new Uint8Array(64).fill(0xab);
  const baseSource = new MemoryByteSource(backing);
  const wrappedSource = {
    size: baseSource.size,
    maxReadLength: baseSource.maxReadLength,
    async readExactly(offset, length, options = {}) {
      reads++;
      receivedSignal = options?.signal ?? null;
      return baseSource.readExactly(offset, length, options);
    },
  };
  const image = new BinaryImage(null, {
    source: wrappedSource, format: 'elf', arch: 'arm64', bits: 64, endian: 'little', fileSize: 64n,
  });
  image.addSegment({
    name: 'LOAD0', address: 0x1000n, size: 64n, fileOffset: 0n, fileSize: 64n,
    perms: { read: true, write: false, execute: true }, source: 'PT_LOAD',
  });
  image.finalize();

  // Pre-aborted signal rejects before hitting source
  const ac1 = new AbortController();
  ac1.abort();
  await assert.rejects(image.readVirtualAsync(0x1000n, 16, { signal: ac1.signal }), (err) => err?.name === 'AbortError');
  assert.equal(reads, 0);

  // Live signal is forwarded to source.readExactly
  const ac2 = new AbortController();
  const data = await image.readVirtualAsync(0x1000n, 16, { signal: ac2.signal });
  assert.equal(data.length, 16);
  assert.equal(receivedSignal, ac2.signal);
});

// ---------------------------------------------------------------------------
// T3-M2: objc-legacy.js pagedReader iterative direct() and maxPages === 0
// ---------------------------------------------------------------------------
test('T3-M2: pagedReader direct() handles many short reads iteratively and maxPages=0 skips caching', async () => {
  // 1-byte-at-a-time reader for 300 bytes (> 1 page or direct path)
  const payload = Uint8Array.from({ length: 300 }, (_, i) => i & 0xff);
  const shortRead = async (addr, _len) => {
    const off = Number(addr);
    if (off < 0 || off >= payload.length) return null;
    return payload.subarray(off, off + 1);
  };
  const getShort = pagedReader(shortRead, 64, 4);
  const combined = await getShort(0n, 300);
  assert.ok(combined);
  assert.deepEqual(combined, payload);

  // Exceeding MAX_DIRECT_CHUNKS (1024) fails closed with null instead of stack overflow
  const hugeShortRead = async () => new Uint8Array([0x11]);
  const getHuge = pagedReader(hugeShortRead, 64, 4);
  assert.equal(await getHuge(0n, 2000), null);

  // maxPages === 0 must not retain cached pages
  let pageReads = 0;
  const zeroCacheRead = async (_addr, len) => {
    pageReads++;
    return new Uint8Array(len).fill(0x5a);
  };
  const getZero = pagedReader(zeroCacheRead, 64, 0);
  await getZero(0n, 8);
  await getZero(0n, 8);
  assert.equal(pageReads, 2);
});

// ---------------------------------------------------------------------------
// T3-M3: objc-stub-recovery.js resident release, short-read alignment, cross-page slotOf
// ---------------------------------------------------------------------------
test('T3-M3: HexObjCStubRecovery releases resident budget, keeps 4B alignment on short reads, and reads cross-page selref', async () => {
  // Construct 2 ARM64 stubs in __objc_stubs at 0x100000000n (16 bytes each):
  //   ADRP x1, page(selref)
  //   LDR  x1, [x1, #pageoff(selref)]
  //   NOP
  //   RET
  // Place selref right across a 64 KiB page boundary inside __objc_selrefs (at rel 0xfffc)!
  const stubsVm = 0x100000000n;
  const selrefsVm = 0x100010000n; // size 0x10010 so offset 0xfffc crosses 0x10000 page boundary
  const methnameVm = 0x100030000n;

  const selrefAddr = selrefsVm + 0xfffcn; // page 0x100010000 + 0xfffc -> crosses into 0x100020000!
  const selStrAddr = methnameVm + 0x10n;

  const encodeAdrp = (rd, pc, target) => {
    const imm = Number(((target & ~0xfffn) - (pc & ~0xfffn)) >> 12n);
    const immlo = imm & 3;
    const immhi = (imm >> 2) & 0x7ffff;
    return (0x90000000 | (immlo << 29) | (immhi << 5) | (rd & 31)) >>> 0;
  };
  const encodeLdrX = (rt, rn, byteOffset) => {
    const imm12 = (byteOffset >> 3) & 0xfff;
    return (0xf9400000 | (imm12 << 10) | ((rn & 31) << 5) | (rt & 31)) >>> 0;
  };

  // Note: 0xfffc is not 8-byte aligned, so LDR unsigned offset (imm12*8) can't hit 0xfffc directly;
  // use selref at 0xfff8? Wait: 0xfff8 + 8 = 0x10000 (still in page 0).
  // Instead, shift selrefsVm to 0x100010004n so selrefAddr = 0x100020000n (8-byte aligned!)
  // has rel = 0xfffc inside selrefs region (crosses the 64 KiB page boundary of pageFor!).
  const selrefsVmAligned = 0x100010004n;
  const crossPageSelrefAddr = 0x100020000n; // rel = 0xfffc (4B in page 0, 4B in page 1)

  const stubBytes = new Uint8Array(32);
  const sdv = new DataView(stubBytes.buffer);
  for (let s = 0; s < 2; s++) {
    const off = s * 16;
    const pc = stubsVm + BigInt(off);
    sdv.setUint32(off + 0, encodeAdrp(1, pc, crossPageSelrefAddr), true);
    sdv.setUint32(off + 4, encodeLdrX(1, 1, Number(crossPageSelrefAddr & 0xfffn)), true);
    sdv.setUint32(off + 8, 0xd503201f, true); // NOP
    sdv.setUint32(off + 12, 0xd65f03c0, true); // RET
  }

  const selrefsBytes = new Uint8Array(0x10010);
  new DataView(selrefsBytes.buffer).setBigUint64(0xfffc, selStrAddr, true);

  const methnameBytes = new Uint8Array(64);
  methnameBytes.set(new TextEncoder().encode('helloWorld:\0'), 0x10);

  const STUBS_FOFF = 0x1000n;
  const SELREFS_FOFF = 0x2000n;
  const METHNAME_FOFF = 0x20000n;

  let resident = 0;
  const budget = {
    truncated: false,
    truncationReason: null,
    expired: () => false,
    takeRegion: () => true,
    takeRead: () => true,
    takeResident: (n) => { resident += n; return true; },
    releaseResident: (n) => { resident -= n; },
    takeOperation: () => true,
    takeString: () => true,
    takeName: () => true,
    markTruncated: (r) => { budget.truncated = true; budget.truncationReason = r; },
  };

  // Force a non-multiple-of-4 short read (18 bytes) on the first stubs read
  let firstStubRead = true;
  const readRange = async (fileOff, len) => {
    const f = BigInt(fileOff);
    if (f >= STUBS_FOFF && f < STUBS_FOFF + 32n) {
      const start = Number(f - STUBS_FOFF);
      const take = firstStubRead ? Math.min(18, len, 32 - start) : Math.min(len, 32 - start);
      firstStubRead = false;
      return stubBytes.subarray(start, start + take);
    }
    if (f >= SELREFS_FOFF && f < SELREFS_FOFF + BigInt(selrefsBytes.length)) {
      const start = Number(f - SELREFS_FOFF);
      return selrefsBytes.subarray(start, Math.min(selrefsBytes.length, start + len));
    }
    if (f >= METHNAME_FOFF && f < METHNAME_FOFF + BigInt(methnameBytes.length)) {
      const start = Number(f - METHNAME_FOFF);
      return methnameBytes.subarray(start, Math.min(methnameBytes.length, start + len));
    }
    return new Uint8Array(0);
  };

  const res = await HexObjCStubRecovery.recover({
    slice: {
      offset: 0n,
      size: 0x30000n,
      info: { textVM: stubsVm },
      regions: [
        { section: '__objc_stubs', fileOffset: STUBS_FOFF, vmAddr: stubsVm, size: 32n },
        { section: '__objc_selrefs', fileOffset: SELREFS_FOFF, vmAddr: selrefsVmAligned, size: BigInt(selrefsBytes.length) },
        { section: '__objc_methname', fileOffset: METHNAME_FOFF, vmAddr: methnameVm, size: BigInt(methnameBytes.length), cstrings: true },
      ],
    },
    known: [],
    readRange,
    cancelled: () => false,
    requestId: 1,
    fileSize: 0x30000n,
    Words: globalThis.Words,
    budget,
    sanitizePointer: (v) => v,
  });

  assert.equal(res.length, 2, 'both stubs must be recovered despite non-4B-aligned short read and cross-page selref');
  assert.equal(res[0].addr, stubsVm);
  assert.equal(res[0].name, '_objc_msgSend$helloWorld:');
  assert.equal(res[1].addr, stubsVm + 16n);
  assert.equal(res[1].name, '_objc_msgSend$helloWorld:');
  assert.equal(resident, 0, 'all cached pages must be released in finally');
});

// ---------------------------------------------------------------------------
// T3-M4: il2cpp-runtime.js forwards maxInputBytes to worker
// ---------------------------------------------------------------------------
test('T3-M4: parseMetadataFileInWorker forwards maxInputBytes option to worker', async () => {
  const posted = [];
  const makeWorker = () => ({
    postMessage(msg) {
      posted.push(msg);
      queueMicrotask(() => this.onmessage?.({ data: { id: msg.id, ok: true, result: { ok: true } } }));
    },
    terminate() {},
  });

  await parseMetadataFileInWorker({ size: 128 }, { maxInputBytes: 2048, workerFactory: makeWorker });
  assert.equal(posted[0].maxInputBytes, 2048);

  await parseMetadataFileInWorker({ size: 128 }, { budget: { maxInputBytes: 4096 }, workerFactory: makeWorker });
  assert.equal(posted[1].maxInputBytes, 4096);

  await parseMetadataFileInWorker({ size: 128 }, { maxInputBytes: -5, workerFactory: makeWorker });
  assert.equal('maxInputBytes' in posted[2], false);
});

// ---------------------------------------------------------------------------
// T3-M5: metadata/go.js rejects negative _func.nameOff pointing before funcnametab
// ---------------------------------------------------------------------------
test('T3-M5: parseGoFunctions rejects negative _func.nameOff escaping before funcnametabOff', () => {
  // Minimal Go 1.20+ (0xfffffff1) pclntab (64-bit, header = 8 + 8*8 = 72 bytes)
  const buf = new Uint8Array(256);
  const dv = new DataView(buf.buffer);
  // Put a decoy printable NUL-terminated string before funcnametabOff at offset 80
  buf.set(new TextEncoder().encode('decoy.header.name\0'), 80);

  const funcnametabOff = 128;
  const pclnOff = 160;
  // Header
  dv.setUint32(0, 0xfffffff1, true); // Go 1.20+ magic
  buf[4] = 0; buf[5] = 0;
  buf[6] = 1; // minLC
  buf[7] = 8; // ptrSize
  dv.setBigUint64(8, 1n, true);                       // nfunc = 1
  dv.setBigUint64(16, 0n, true);                      // nfiles = 0
  dv.setBigUint64(24, 0x401000n, true);               // textStart
  dv.setBigUint64(32, BigInt(funcnametabOff), true);  // funcnametabOff
  dv.setBigUint64(40, BigInt(funcnametabOff), true);  // cutabOff
  dv.setBigUint64(48, BigInt(funcnametabOff), true);  // filetabOff
  dv.setBigUint64(56, BigInt(funcnametabOff), true);  // pctabOff
  dv.setBigUint64(64, BigInt(pclnOff), true);         // pclnOff

  // ftab[0] at pclnOff: entryOff=0, funcOff=16 (relative to pclnOff -> 176)
  dv.setUint32(pclnOff + 0, 0, true);
  dv.setUint32(pclnOff + 4, 16, true);
  // _func at pclnOff + 16 = 176: entryOff=0, nameOff = -48 (128 - 48 = 80 -> decoy!)
  dv.setUint32(pclnOff + 16, 0, true);
  dv.setInt32(pclnOff + 20, 80 - funcnametabOff, true);
  dv.setInt32(pclnOff + 24, 0, true);

  const header = parsePclntabHeader(buf);
  assert.equal(header.valid, true);
  const parsed = parseGoFunctions(buf, header);
  assert.equal(parsed.functions.length, 0, 'negative nameOff must not read before funcnametabOff');
  assert.equal(parsed.completeness.invalidEntries, 1);
  assert.equal(parsed.completeness.complete, false);
});

// ---------------------------------------------------------------------------
// T3-M6: macho.js strips Thumb bit 0 for armv7/armv7s/armv7k LC_UNIXTHREAD
// ---------------------------------------------------------------------------
test('T3-M6: MachO.parseSlice strips Thumb bit on LC_UNIXTHREAD for armv7/armv7s/armv7k', () => {
  for (const subtype of [9, 11, 12]) { // armv7, armv7s, armv7k
    const buf = new ArrayBuffer(0x2000);
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    // 32-bit Mach-O header (28 bytes)
    dv.setUint32(0, 0xfeedface, true); // MH_MAGIC
    dv.setInt32(4, 12, true);          // CPU_TYPE_ARM
    dv.setInt32(8, subtype, true);     // armv7 / armv7s / armv7k
    dv.setUint32(12, 2, true);         // MH_EXECUTE
    dv.setUint32(16, 2, true);         // ncmds = 2
    const segSize = 56;
    const threadSize = 8 + 8 + 17 * 4; // 84 bytes (ARM_THREAD_STATE flavor=1, count=17)
    dv.setUint32(20, segSize + threadSize, true); // sizeofcmds

    // LC_SEGMENT (0x1) at offset 28: __TEXT vmaddr=0x4000, vmsize=0x1000, fileoff=0x1000, filesize=0x1000, initprot=5 (RX)
    let p = 28;
    dv.setUint32(p + 0, 0x1, true);
    dv.setUint32(p + 4, segSize, true);
    u8.set(new TextEncoder().encode('__TEXT'), p + 8);
    dv.setUint32(p + 24, 0x4000, true); // vmaddr
    dv.setUint32(p + 28, 0x1000, true); // vmsize
    dv.setUint32(p + 32, 0x1000, true); // fileoff
    dv.setUint32(p + 36, 0x1000, true); // filesize
    dv.setInt32(p + 40, 7, true);       // maxprot
    dv.setInt32(p + 44, 5, true);       // initprot (R|X)
    dv.setUint32(p + 48, 0, true);      // nsects

    // LC_UNIXTHREAD (0x5) at offset 28 + 56 = 84
    p += segSize;
    dv.setUint32(p + 0, 0x5, true);
    dv.setUint32(p + 4, threadSize, true);
    dv.setUint32(p + 8, 1, true);       // ARM_THREAD_STATE flavor
    dv.setUint32(p + 12, 17, true);     // count
    dv.setUint32(p + 16 + 60, 0x4101, true); // PC = 0x4101 (Thumb bit set!)

    const info = MachO.parseSlice(buf, 0n, BigInt(buf.byteLength));
    assert.equal(info.entry, 0x4100n, `subtype ${subtype} must clear Thumb bit 0`);
    assert.equal(info.entrySource, 'LC_THREAD');
  }
});

// ---------------------------------------------------------------------------
// T3-L1: macho-source-cache.js attaches rejection handler to avoid unhandledRejection
// ---------------------------------------------------------------------------
test('T3-L1: parseMachOSource does not emit unhandledRejection when sole waiter aborts immediately', async () => {
  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const source = {
      size: 64n,
      maxReadLength: 64,
      async read(_offset, _length, { signal } = {}) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      },
    };
    const ac = new AbortController();
    const p = parseMachOSource(source, { sliceIndex: 0, signal: ac.signal });
    ac.abort();
    await assert.rejects(p, (err) => err?.name === 'AbortError');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled, null);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// ---------------------------------------------------------------------------
// T3-L2: swift.js / swift-context.js AbortSignal cancellation contract
// ---------------------------------------------------------------------------
test('T3-L2: buildSwiftMetadataModel returns null on custom-reason abort during capture scan and swift-context normalizes undefined reason', async () => {
  // 1. buildSwiftMetadataModel returns null when aborted with custom string reason during __swift5_capture
  const ac = new AbortController();
  const read = async (addr, len) => {
    if (BigInt(addr) === 0x5000n) {
      ac.abort('custom-cancel-string');
    }
    return new Uint8Array(len);
  };
  const model = await buildSwiftMetadataModel(
    read,
    [{ name: '__swift5_capture', addr: 0x5000n, size: 12n }],
    { reader: read, signal: ac.signal },
  );
  assert.equal(model, null);

  // 2. parseSwiftCaptureSection throws normalized AbortError when signal.reason is undefined
  const fakeAbortedSignal = { aborted: true, reason: undefined };
  await assert.rejects(
    parseSwiftCaptureSection(async () => new Uint8Array(12), { addr: 0x5000n, size: 12n }, {
      signal: fakeAbortedSignal,
      readMangledName: readSwiftMangledName,
    }),
    (err) => err instanceof Error && err.name === 'AbortError',
  );
});

// ---------------------------------------------------------------------------
// T3-L3: fingerprint.js fingerprintFunction AbortSignal propagation
// ---------------------------------------------------------------------------
test('T3-L3: fingerprintFunction honors and forwards AbortSignal to readVirtualAsync', async () => {
  let receivedSignal = null;
  let calls = 0;
  const image = {
    bytes: null,
    async readVirtualAsync(_addr, len, options = {}) {
      calls++;
      receivedSignal = options?.signal ?? null;
      return new Uint8Array(len).fill(0x22);
    },
  };
  const fn = { address: 0x1000n, size: 16n };

  const ac1 = new AbortController();
  ac1.abort();
  await assert.rejects(fingerprintFunction(image, fn, { signal: ac1.signal }), (err) => err?.name === 'AbortError');
  assert.equal(calls, 0);

  const ac2 = new AbortController();
  const res = await fingerprintFunction(image, fn, { signal: ac2.signal });
  assert.equal(res.bytes, 16);
  assert.equal(receivedSignal, ac2.signal);
});
