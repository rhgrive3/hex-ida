import assert from 'node:assert/strict';
import test from 'node:test';

import { Backend } from '../../js/backend.js';
import { prefetchELFRanges } from '../../js/binary/elf-prefetch.js';
import { asByteSource } from '../../js/binary/source.js';
import { parseELFSource } from '../../js/binary/source-loaders.js';
import { SparseByteBuffer } from '../../js/binary/source-reader.js';

function buildLargeMetadataArm64Elf({ symCount = 4000, strtabPad = 256 * 1024 } = {}) {
  const ehdrSize = 64;
  const phdrSize = 56;
  const shdrSize = 64;
  const symEntSize = 24;

  const shstrtabBytes = Buffer.from('\0.text\0.symtab\0.strtab\0.shstrtab\0', 'utf8');
  const textSize = Math.max(0x1000, symCount * 4);
  const symtabSize = (symCount + 1) * symEntSize;

  const enc = new TextEncoder();
  const names = [];
  let nameBytesTotal = 1;
  for (let i = 1; i <= symCount; i++) {
    const n = `bounded_arm64_func_${i}`;
    const b = enc.encode(n);
    names.push(b);
    nameBytesTotal += b.length + 1;
  }
  const strtabSize = nameBytesTotal + strtabPad;

  const textOff = 0x1000;
  const symtabOff = textOff + ((textSize + 0xfff) & ~0xfff);
  const strtabOff = symtabOff + ((symtabSize + 0xfff) & ~0xfff);
  const shstrtabOff = strtabOff + ((strtabSize + 0xfff) & ~0xfff);
  const shdrOff = shstrtabOff + ((shstrtabBytes.length + 0xf) & ~0xf);
  const totalSize = shdrOff + 5 * shdrSize;

  const buf = new Uint8Array(totalSize);
  const view = new DataView(buf.buffer);

  buf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  view.setUint16(16, 3, true); // ET_DYN
  view.setUint16(18, 183, true); // EM_AARCH64
  view.setUint32(20, 1, true);
  view.setBigUint64(24, 0x1000n, true);
  view.setBigUint64(32, BigInt(ehdrSize), true);
  view.setBigUint64(40, BigInt(shdrOff), true);
  view.setUint16(52, ehdrSize, true);
  view.setUint16(54, phdrSize, true);
  view.setUint16(56, 1, true);
  view.setUint16(58, shdrSize, true);
  view.setUint16(60, 5, true);
  view.setUint16(62, 4, true);

  // PT_LOAD
  view.setUint32(ehdrSize + 0, 1, true);
  view.setUint32(ehdrSize + 4, 5, true); // PF_R | PF_X
  view.setBigUint64(ehdrSize + 8, BigInt(textOff), true);
  view.setBigUint64(ehdrSize + 16, 0x1000n, true);
  view.setBigUint64(ehdrSize + 24, 0x1000n, true);
  view.setBigUint64(ehdrSize + 32, BigInt(textSize), true);
  view.setBigUint64(ehdrSize + 40, BigInt(textSize), true);
  view.setBigUint64(ehdrSize + 48, 0x1000n, true);

  for (let off = 0; off < textSize; off += 4) {
    view.setUint32(textOff + off, 0xd65f03c0, true);
  }

  let strCursor = 1;
  for (let i = 1; i <= symCount; i++) {
    const b = names[i - 1];
    buf.set(b, strtabOff + strCursor);
    buf[strtabOff + strCursor + b.length] = 0;
    const p = symtabOff + i * symEntSize;
    view.setUint32(p + 0, strCursor, true);
    buf[p + 4] = (1 << 4) | 2;
    view.setUint16(p + 6, 1, true);
    view.setBigUint64(p + 8, 0x1000n + BigInt((i - 1) * 4), true);
    view.setBigUint64(p + 16, 4n, true);
    strCursor += b.length + 1;
  }

  buf.set(shstrtabBytes, shstrtabOff);

  const writeShdr = (idx, nameOff, type, flags, addr, offset, size, link, info, addralign, entsize) => {
    const p = shdrOff + idx * shdrSize;
    view.setUint32(p + 0, nameOff, true);
    view.setUint32(p + 4, type, true);
    view.setBigUint64(p + 8, flags, true);
    view.setBigUint64(p + 16, addr, true);
    view.setBigUint64(p + 24, offset, true);
    view.setBigUint64(p + 32, size, true);
    view.setUint32(p + 40, link, true);
    view.setUint32(p + 44, info, true);
    view.setBigUint64(p + 48, addralign, true);
    view.setBigUint64(p + 56, entsize, true);
  };

  writeShdr(0, 0, 0, 0n, 0n, 0n, 0n, 0, 0, 0n, 0n);
  writeShdr(1, 1, 1, 6n, 0x1000n, BigInt(textOff), BigInt(textSize), 0, 0, 16n, 0n);
  writeShdr(2, 7, 2, 0n, 0n, BigInt(symtabOff), BigInt(symtabSize), 3, 1, 8n, BigInt(symEntSize));
  writeShdr(3, 15, 3, 0n, 0n, BigInt(strtabOff), BigInt(strtabSize), 0, 0, 1n, 0n);
  writeShdr(4, 23, 3, 0n, 0n, BigInt(shstrtabOff), BigInt(shstrtabBytes.length), 0, 0, 1n, 0n);

  return buf;
}

test('SparseByteBuffer enforces finite maxCachedBytes via bounded LRU chunk eviction', () => {
  const sparse = new SparseByteBuffer(1024n, { maxCachedBytes: 200 });
  sparse.add(0n, new Uint8Array(80).fill(1));
  sparse.add(100n, new Uint8Array(80).fill(2));
  // Touch chunk [0, 80) so [100, 180) is least recently used.
  assert.equal(sparse.subarray(0n, 10n)[0], 1);
  // Adding [300, 380) pushes total to 240 > 200, evicting LRU [100, 180).
  sparse.add(300n, new Uint8Array(80).fill(3));

  assert.ok(sparse.cachedByteCount() <= 200, `expected cachedByteCount <= 200, got ${sparse.cachedByteCount()}`);
  assert.equal(sparse.subarray(0n, 10n)[0], 1, 'recently accessed chunk must survive eviction');
  assert.equal(sparse.subarray(300n, 310n)[0], 3, 'newly inserted chunk must survive eviction');
  assert.throws(
    () => sparse.subarray(100n, 110n),
    (err) => err?.code === 'BINARY_SOURCE_RANGE_MISSING',
    'least-recently-used chunk must be evicted',
  );
});

test('prefetchELFRanges does not double-count metaBytesRead or throw byte budget exceeded near limit', async () => {
  const bytes = buildLargeMetadataArm64Elf({ symCount: 3000, strtabPad: 128 * 1024 });
  const source = asByteSource(bytes);
  const prefix = bytes.subarray(0, 16);
  const tightBudget = 128 * 1024; // smaller than total metadata (~300 KiB), larger than headers

  const ranges = await prefetchELFRanges(source, prefix, { maxCachedBytes: tightBudget, pageSize: 32 * 1024 });
  assert.ok(ranges.length > 0, 'expected non-empty prefetched ranges');

  const checkBuf = new SparseByteBuffer(source.size);
  for (const item of ranges) {
    checkBuf.add(item.offset, item.bytes);
  }
  assert.ok(
    checkBuf.cachedByteCount() <= tightBudget,
    `expected unique prefetched bytes <= ${tightBudget}, got ${checkBuf.cachedByteCount()}`,
  );
});

test('parseELFSource gracefully degrades optional metadata within finite maxCachedBytes', async () => {
  const bytes = buildLargeMetadataArm64Elf({ symCount: 4000, strtabPad: 256 * 1024 });
  // Total metadata (.symtab + .strtab) is ~450 KiB; cap cache at 64 KiB (strictly finite).
  const maxCachedBytes = 64 * 1024;
  const image = await parseELFSource(bytes, {}, null, {
    pageSize: 16 * 1024,
    maxPageSize: 16 * 1024,
    maxCachedBytes,
  });

  assert.equal(image.format, 'elf');
  assert.equal(image.arch, 'arm64');
  assert.equal(image.bits, 64);
  assert.ok(image.segments.length >= 1, 'PT_LOAD segments must be preserved');
  assert.ok(image.sections.length >= 5, 'ELF sections must be preserved');
  assert.equal(image.metadata.elfMetadata.complete, false, 'elfMetadata must be marked incomplete when cache budget degrades optional passes');
  assert.ok(
    image.metadata.sourceReads.cachedBytes <= maxCachedBytes,
    `cachedBytes (${image.metadata.sourceReads.cachedBytes}) must stay <= maxCachedBytes (${maxCachedBytes})`,
  );
});

test('Backend.open preserves platform worker error for ELF instead of falling back to Mach-O legacy worker', async () => {
  const elfBytes = buildLargeMetadataArm64Elf({ symCount: 4, strtabPad: 64 });
  const fakeFile = new Blob([elfBytes]);

  let legacyOpenCalled = false;
  const backend = new Backend();
  backend.platformWorker = {
    postMessage(msg) {
      if (msg.t === 'open') {
        queueMicrotask(() => {
          this.onmessage?.({
            data: { t: 'err', id: msg.id, epoch: msg.epoch, error: 'ELF metadata cache limit exceeded' },
          });
        });
      }
    },
    terminate() {},
  };
  backend.legacyWorker = {
    postMessage(msg) {
      if (msg.t === 'open') {
        legacyOpenCalled = true;
        queueMicrotask(() => {
          this.onmessage?.({
            data: { t: 'ok', id: msg.id, epoch: msg.epoch, result: { slices: [], raw: { exec: true } } },
          });
        });
      }
    },
    terminate() {},
  };

  await assert.rejects(
    backend.open(fakeFile),
    /ELF metadata cache limit exceeded/,
    'ELF open failure must preserve the real platform error',
  );
  assert.equal(legacyOpenCalled, false, 'ELF failure must never fall back to Mach-O-only legacy worker');
});
