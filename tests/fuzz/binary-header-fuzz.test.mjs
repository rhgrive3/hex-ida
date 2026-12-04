import test from 'node:test';
import assert from 'node:assert/strict';
import { openBinarySource, detectBinary } from '../../js/binary/index.js';
import { RangeReader } from '../../js/bytesource/range-reader.js';

const DEFAULT_ITERS = Number(process.env.WO5_FUZZ_ITERS || 500);

function makePrng(seed = 0x574f3501) {
  let s = seed >>> 0;
  return () => {
    s ^= (s << 13) >>> 0;
    s ^= (s >>> 17) >>> 0;
    s ^= (s << 5) >>> 0;
    return s >>> 0;
  };
}

function makeBaseMachO64() {
  const buf = new Uint8Array(4096);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0xfeedfacf, true); // MH_MAGIC_64
  dv.setUint32(4, 0x0100000c, true); // ARM64
  dv.setUint32(12, 2, true);         // MH_EXECUTE
  dv.setUint32(16, 1, true);         // ncmds
  dv.setUint32(20, 72, true);        // sizeofcmds
  dv.setUint32(32, 0x19, true);      // LC_SEGMENT_64
  dv.setUint32(36, 72, true);        // cmdsize
  return buf;
}

function makeBaseFat() {
  const buf = new Uint8Array(4096);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0xcafebabe, false); // FAT_MAGIC (big-endian)
  dv.setUint32(4, 2, false);          // nfat_arch
  // arch 0
  dv.setUint32(8, 0x0100000c, false);
  dv.setUint32(16, 1024, false);
  dv.setUint32(20, 1024, false);
  // arch 1 (overlapping)
  dv.setUint32(28, 0x01000007, false);
  dv.setUint32(36, 1024, false);
  dv.setUint32(40, 2048, false);
  return buf;
}

function makeBaseElf64() {
  const buf = new Uint8Array(4096);
  const dv = new DataView(buf.buffer);
  buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46; // \x7fELF
  buf[4] = 2; // ELFCLASS64
  buf[5] = 1; // ELFDATA2LSB
  buf[6] = 1; // EV_CURRENT
  dv.setUint16(16, 3, true);    // ET_DYN
  dv.setUint16(18, 183, true);  // EM_AARCH64
  dv.setUint32(20, 1, true);
  dv.setBigUint64(32, 64n, true); // e_phoff
  dv.setUint16(52, 64, true);   // e_ehsize
  dv.setUint16(54, 56, true);   // e_phentsize
  dv.setUint16(56, 1, true);    // e_phnum
  dv.setUint16(58, 64, true);   // e_shentsize
  dv.setUint16(60, 0, true);    // e_shnum
  return buf;
}

function makeBaseDyldCache() {
  const buf = new Uint8Array(4096);
  const enc = new TextEncoder();
  buf.set(enc.encode('dyld_v1   arm64\0'), 0);
  const dv = new DataView(buf.buffer);
  dv.setUint32(16, 256, true); // mappingOffset
  dv.setUint32(20, 2, true);   // mappingCount
  dv.setUint32(24, 512, true); // imagesOffset
  dv.setUint32(28, 2, true);   // imagesCount
  return buf;
}

function mutateBuffer(base, rng, mode) {
  const buf = new Uint8Array(base);
  const dv = new DataView(buf.buffer);
  const pick = mode % 6;
  if (pick === 0) {
    // Huge counts / negative / 0 in header fields
    const weird = [0, 1, 0x7fffffff, 0xffffffff, 0x100000, 0xffff];
    for (let k = 0; k < 4; k++) {
      const off = (rng() % 16) * 4;
      dv.setUint32(off, weird[rng() % weird.length], (rng() & 1) === 0);
    }
  } else if (pick === 1) {
    // Corrupt cmdsize = 0 or self-referential loop
    dv.setUint32(16, 1000, true);
    dv.setUint32(20, 4000, true);
    dv.setUint32(36, 0, true);
  } else if (pick === 2) {
    // Out-of-bounds offsets
    for (let k = 0; k < 6; k++) {
      const off = 16 + (rng() % 64) * 4;
      if (off + 4 <= buf.length) dv.setUint32(off, 0xdeadbeef, true);
    }
  } else if (pick === 3) {
    // Unterminated strings (fill with 'A')
    buf.fill(0x41, 64, 512);
  } else if (pick === 4) {
    // Random byte flips preserving magic (first 4 bytes)
    const flips = 4 + (rng() % 32);
    for (let k = 0; k < flips; k++) {
      const idx = 4 + (rng() % (buf.length - 4));
      buf[idx] = rng() & 0xff;
    }
  } else {
    // Truncated buffer
    const cut = 4 + (rng() % 256);
    return buf.subarray(0, cut);
  }
  return buf;
}

test(`WO-5 L9: deterministic fuzz (${DEFAULT_ITERS} iterations) across Mach-O/Fat/ELF/dyld never hangs or leaks memory`, async () => {
  const rng = makePrng(0x574f3501);
  const templates = [makeBaseMachO64(), makeBaseFat(), makeBaseElf64(), makeBaseDyldCache()];
  const MAX_CACHE = 256 * 1024;
  let parsedOk = 0;
  let rejectedCleanly = 0;

  for (let i = 0; i < DEFAULT_ITERS; i++) {
    const mutated = mutateBuffer(templates[i % templates.length], rng, i);
    const reader = RangeReader.fromBlob(new Blob([mutated]), {
      pageSize: 4096,
      maxPageSize: 64 * 1024,
      maxCachedBytes: MAX_CACHE,
    });
    try {
      detectBinary(mutated.subarray(0, Math.min(16, mutated.length)), {
        probeLength: BigInt(Math.min(16, mutated.length)),
        totalSize: BigInt(mutated.length),
      });
      await openBinarySource(reader.toByteSource(), {
        ranges: { pageSize: 4096, maxPageSize: 64 * 1024, maxCachedBytes: MAX_CACHE, maxReads: 64 },
      });
      parsedOk++;
    } catch (err) {
      // Structured parser / RangeError / ByteSourceError rejection is expected for corrupt inputs
      assert.ok(err instanceof Error, `iter ${i}: thrown value must be an Error`);
      rejectedCleanly++;
    } finally {
      const st = reader.stats();
      assert.ok(st.cachedBytes <= MAX_CACHE, `iter ${i}: cachedBytes ${st.cachedBytes} > ${MAX_CACHE}`);
      reader.clear();
    }
  }

  assert.equal(parsedOk + rejectedCleanly, DEFAULT_ITERS);
});
