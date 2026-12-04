import test from 'node:test';
import assert from 'node:assert/strict';
import { open, stat, rm } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { openBinarySource } from '../../js/binary/index.js';
import { describeBinaryImage } from '../../js/platform/describe.js';
import { RangeReader, IPAD_MAX_CACHED_BYTES } from '../../js/bytesource/range-reader.js';
import { ensureSynthetic170MbMachO } from '../../tools/perf/large-binary-memory.mjs';

test('WO-5 B1/B2: 170 MiB Mach-O opens in <10s with RSS <= fileSize + 256 MiB via RangeReader', async () => {
  const synthPath = `/tmp/hex-w5-test-170mb-${process.pid}.macho`;
  await ensureSynthetic170MbMachO(synthPath);
  const info = await stat(synthPath);
  assert.equal(info.size, 170 * 1024 * 1024);

  const fh = await open(synthPath, 'r');
  const reader = RangeReader.fromFileHandle(fh, info.size, {
    pageSize: 64 * 1024,
    maxPageSize: 2 * 1024 * 1024,
    maxCachedBytes: IPAD_MAX_CACHED_BYTES, // 32 MiB iPad budget
  });
  try {
    const t0 = performance.now();
    const img = await openBinarySource(reader.toByteSource(), {
      ranges: { pageSize: 64 * 1024, maxPageSize: 2 * 1024 * 1024, maxCachedBytes: IPAD_MAX_CACHED_BYTES, maxReads: 4096 },
    });
    const desc = describeBinaryImage(img, { name: 'synthetic-170MiB' });
    const elapsedMs = performance.now() - t0;
    const rssMiB = process.memoryUsage().rss / (1024 * 1024);
    const st = reader.stats();

    assert.ok(desc.slices.length >= 1, 'must describe Mach-O slice');
    assert.ok(elapsedMs < 10_000, `B2: first screen ${elapsedMs.toFixed(1)}ms must be < 10000ms`);
    assert.ok(rssMiB <= 170 + 256, `B1: RSS ${rssMiB.toFixed(1)} MiB must be <= 426 MiB`);
    assert.ok(st.cachedBytes <= IPAD_MAX_CACHED_BYTES, `iPad cache ${st.cachedBytes} must be <= 32 MiB`);
    assert.ok(st.bytesRead < 2 * 1024 * 1024, `must only read headers/commands, read ${st.bytesRead} bytes`);
  } finally {
    await reader.close();
    await fh.close();
    await rm(synthPath, { force: true });
  }
});

test('WO-5 B6: Safari/iPad Blob.slice bounded concurrency (maxConcurrency=4) and 32 MiB cap', async () => {
  const SIZE = 4 * 1024 * 1024;
  let active = 0;
  let peakActive = 0;
  const fakeBlob = {
    size: SIZE,
    slice(start, end) {
      const len = Math.max(0, Math.min(end, SIZE) - start);
      return {
        async arrayBuffer() {
          active++;
          peakActive = Math.max(peakActive, active);
          await new Promise((r) => setTimeout(r, 2));
          active--;
          return new ArrayBuffer(len);
        },
      };
    },
  };
  const reader = RangeReader.fromBlob(fakeBlob, {
    pageSize: 64 * 1024,
    maxCachedBytes: 512 * 1024,
    maxConcurrency: 4,
  });
  const reads = [];
  for (let i = 0; i < 16; i++) {
    reads.push(reader.read(i * 128 * 1024, 1024));
  }
  await Promise.all(reads);
  assert.ok(peakActive <= 4, `Safari Blob.slice concurrency peaked at ${peakActive} > 4`);
  assert.ok(reader.stats().cachedBytes <= 512 * 1024, 'LRU cap must hold under concurrent reads');
});
