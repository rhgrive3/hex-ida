import test from 'node:test';
import assert from 'node:assert/strict';
import { open, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  RangeReader,
  RangeReaderError,
  DEFAULT_PAGE_SIZE,
  DEFAULT_MAX_CACHED_BYTES,
  IPAD_MAX_CACHED_BYTES,
  normalizeSafeOffset,
} from '../../js/bytesource/range-reader.js';
import { WorkBudget } from '../../js/platform/work-budget.js';
import { resetAllTelemetry, getFallbackCount } from '../../js/core/wasm-telemetry.js';

function makePatternBytes(len) {
  const u8 = new Uint8Array(len);
  for (let i = 0; i < len; i++) u8[i] = (i * 31 + 17) & 0xff;
  return u8;
}

test('RangeReader.fromBytes provides zero-copy view, read, scalars, and c-strings', async () => {
  const buf = makePatternBytes(1024);
  // Write known u32le at 16, u64le at 24, c-string at 64
  const dv = new DataView(buf.buffer);
  dv.setUint32(16, 0xdeadbeef, true);
  dv.setBigUint64(24, 0x1122334455667788n, true);
  const strBytes = new TextEncoder().encode('hello_objc_selector\0trailing');
  buf.set(strBytes, 64);

  const reader = RangeReader.fromBytes(buf);
  assert.equal(reader.size, 1024);

  const slice = await reader.read(16, 4);
  assert.equal(slice.buffer, buf.buffer, 'fromBytes must not copy underlying buffer');
  assert.equal(await reader.readU32LE(16), 0xdeadbeef);
  assert.equal(await reader.readU64LE(24), 0x1122334455667788n);
  assert.equal(await reader.readCString(64, 128), 'hello_objc_selector');
  assert.equal(await reader.readCString(64, 5), 'hello');

  const syncView = reader.view(16, 4);
  assert.ok(syncView instanceof Uint8Array);
  assert.equal(syncView.byteLength, 4);
  assert.equal(reader.view(2000, 4), null);
});

test('RangeReader.fromBlob reads via Blob.slice with LRU eviction and sync view()', async () => {
  const raw = makePatternBytes(256 * 1024); // 256 KiB
  const blob = new Blob([raw]);
  const reader = RangeReader.fromBlob(blob, {
    pageSize: 16 * 1024,
    maxPageSize: 64 * 1024,
    maxCachedBytes: 32 * 1024, // holds at most 2 pages
    maxConcurrency: 2,
  });
  assert.equal(reader.size, raw.byteLength);
  assert.equal(reader.view(0, 16), null, 'uncached range must return null synchronously');

  const first = await reader.read(100, 64);
  assert.deepEqual(first, raw.subarray(100, 164));
  // Now page 0 is cached, so view() succeeds
  const v0 = reader.view(100, 64);
  assert.deepEqual(v0, raw.subarray(100, 164));

  // Cross-page read spanning page 0 and page 1
  const cross = await reader.read(16 * 1024 - 8, 16);
  assert.deepEqual(cross, raw.subarray(16 * 1024 - 8, 16 * 1024 + 8));

  // Reading pages 2 and 3 must evict pages 0 and 1 (maxCachedBytes = 32 KiB)
  await reader.read(2 * 16 * 1024, 16);
  await reader.read(3 * 16 * 1024, 16);
  const st = reader.stats();
  assert.ok(st.cachedBytes <= 32 * 1024, `cachedBytes (${st.cachedBytes}) must stay <= 32 KiB`);
  assert.ok(st.evictions >= 2, `expected >=2 evictions, got ${st.evictions}`);
  assert.equal(reader.view(0, 16), null, 'evicted page 0 must return null from view()');
  assert.ok(reader.view(3 * 16 * 1024, 16) !== null, 'most recent page 3 must remain resident');
});

test('RangeReader.fromFileHandle reads accurately from disk and respects close()', async () => {
  const tmpFile = path.join(os.tmpdir(), `hex-rr-test-${process.pid}-${Date.now()}.bin`);
  const raw = makePatternBytes(96 * 1024);
  await writeFile(tmpFile, raw);
  const fh = await open(tmpFile, 'r');
  try {
    const reader = RangeReader.fromFileHandle(fh, raw.byteLength, { pageSize: 8 * 1024, maxCachedBytes: 32 * 1024 });
    const mid = await reader.read(40960, 1024);
    assert.deepEqual(mid, raw.subarray(40960, 41984));
    const tail = await reader.read(raw.byteLength - 128, 128);
    assert.deepEqual(tail, raw.subarray(raw.byteLength - 128));
    assert.ok(reader.stats().bytesRead <= 24 * 1024, 'must only read touched pages, not whole file');
  } finally {
    await fh.close();
    await rm(tmpFile, { force: true });
  }
});

test('RangeReader enforces bounds, safe-integer limit, AbortSignal, and WorkBudget', async () => {
  resetAllTelemetry();
  const reader = RangeReader.fromBlob(new Blob([makePatternBytes(4096)]), {
    pageSize: 1024,
    maxCachedBytes: 4096,
  });

  // Out-of-range throws RangeReaderError with reason='out-of-range'
  await assert.rejects(
    () => reader.read(4090, 16),
    (err) => err instanceof RangeReaderError && err instanceof RangeError && err.reason === 'out-of-range'
  );

  // tryRead returns structured { ok: false, reason }
  const res = await reader.tryRead(5000, 4);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'out-of-range');

  // Size > 2^53 - 1 rejected with reason='size-exceeds-safe-integer' and fallback telemetry
  assert.throws(
    () => new RangeReader({ size: BigInt(Number.MAX_SAFE_INTEGER) + 1n, readRaw: async () => new Uint8Array(0) }),
    (err) => err instanceof RangeReaderError && err.reason === 'size-exceeds-safe-integer'
  );
  assert.ok(getFallbackCount('range_reader:size-limit') >= 1);

  // AbortSignal cancellation
  const ac = new AbortController();
  ac.abort(new Error('cancelled'));
  await assert.rejects(
    () => reader.read(0, 16, { signal: ac.signal }),
    (err) => err instanceof RangeReaderError && err.reason === 'aborted'
  );

  // WorkBudget exhaustion
  let remaining = 1;
  const fakeBudget = {
    get exhausted() { return remaining < 0; },
    spend(n = 1) { remaining -= n; return remaining >= 0; },
  };
  await reader.read(0, 16, { budget: fakeBudget }); // spends 1 -> remaining 0 (ok)
  await assert.rejects(
    () => reader.read(1024, 16, { budget: fakeBudget }), // spends 1 -> remaining -1 (exhausted)
    (err) => err instanceof RangeReaderError && err.reason === 'budget-exhausted'
  );
  assert.ok(getFallbackCount('range_reader:budget-exhausted') >= 1);
});

test('RangeReader.toByteSource shares cache with ByteSource consumers', async () => {
  const raw = makePatternBytes(64 * 1024);
  const reader = RangeReader.fromBlob(new Blob([raw]), { pageSize: 16 * 1024, maxCachedBytes: 64 * 1024 });
  const bs = reader.toByteSource();
  assert.equal(bs.size, BigInt(raw.byteLength));
  const a = await bs.read(0n, 32);
  assert.deepEqual(a, raw.subarray(0, 32));
  assert.ok(reader.view(0, 32) !== null, 'ByteSource read must populate shared RangeReader cache');
  assert.equal(DEFAULT_PAGE_SIZE, 64 * 1024);
  assert.equal(DEFAULT_MAX_CACHED_BYTES, 64 * 1024 * 1024);
  assert.equal(IPAD_MAX_CACHED_BYTES, 32 * 1024 * 1024);
});

test('RangeReader: normalizeSafeOffset returns size-exceeds-safe-integer for number > MAX_SAFE_INTEGER', () => {
  assert.throws(
    () => normalizeSafeOffset(Number.MAX_SAFE_INTEGER + 2, 'offset'),
    (err) => err instanceof RangeReaderError && err.reason === 'size-exceeds-safe-integer'
  );
});

test('RangeReader: ConcurrencyLimiter enforces strict concurrency cap under handoff and removes queued abort listeners', async () => {
  let inflight = 0;
  let peakInflight = 0;
  const gates = [];
  const reader = new RangeReader({
    size: 8 * 1024,
    readRaw: async (offset, length) => {
      inflight++;
      if (inflight > peakInflight) peakInflight = inflight;
      await new Promise((resolve) => { gates.push(resolve); });
      inflight--;
      return new Uint8Array(length).fill((offset / 1024) & 0xff);
    },
  }, { pageSize: 1024, maxCachedBytes: 8 * 1024, maxConcurrency: 2 });

  let added = 0;
  let removed = 0;
  const makeTrackedSignal = () => {
    const ac = new AbortController();
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRem = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = (...args) => { added++; return origAdd(...args); };
    ac.signal.removeEventListener = (...args) => { removed++; return origRem(...args); };
    return ac;
  };

  const acs = Array.from({ length: 6 }, makeTrackedSignal);
  const reads = acs.map((ac, idx) => reader.read(idx * 1024, 16, { signal: ac.signal }));
  // Drain gates one-by-one while racing a fresh read on handoff
  for (let round = 0; round < 20 && gates.length > 0; round++) {
    const wake = gates.shift();
    wake();
    await new Promise((r) => setImmediate(r));
  }
  const results = await Promise.all(reads);
  assert.equal(results.length, 6);
  assert.ok(peakInflight <= 2, `peak concurrency ${peakInflight} must never exceed maxConcurrency=2`);
  // One listener per signal is shared by its reads (REG-ABORT-LISTENER-CHURN),
  // and leaves the signal on the turn after the last of them.
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(added > 0);
  assert.equal(removed, added, `all ${added} abort listeners must be cleaned up (removed=${removed})`);
});

test('RangeReader: _getPage isolates shared inflight abort until all waiters cancel', async () => {
  let downstreamAborted = false;
  let releaseRead;
  const reader = new RangeReader({
    size: 4096,
    readRaw: async (offset, length, signal) => {
      signal?.addEventListener('abort', () => { downstreamAborted = true; }, { once: true });
      await new Promise((resolve, reject) => {
        releaseRead = resolve;
        signal?.addEventListener('abort', () => reject(new RangeReaderError('aborted', 'aborted')), { once: true });
      });
      return new Uint8Array(length).fill(0x5a);
    },
  }, { pageSize: 1024, maxCachedBytes: 4096 });

  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = reader.read(0, 16, { signal: ac1.signal });
  const p2 = reader.read(16, 16, { signal: ac2.signal });

  // Abort caller 1 only -> caller 1 rejects, downstream stays alive, caller 2 succeeds
  ac1.abort(new Error('caller-1-cancelled'));
  await assert.rejects(p1, (err) => err instanceof RangeReaderError && err.reason === 'aborted');
  assert.equal(downstreamAborted, false, 'downstream read must NOT abort while caller 2 is waiting');

  releaseRead();
  const b2 = await p2;
  assert.equal(b2.byteLength, 16);
  assert.equal(b2[0], 0x5a);

  // Now test all waiters aborting -> downstream MUST abort
  let downstreamAbortedAll = false;
  const reader2 = new RangeReader({
    size: 4096,
    readRaw: async (_offset, _length, signal) => {
      await new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          downstreamAbortedAll = true;
          reject(new RangeReaderError('aborted', 'aborted'));
        }, { once: true });
      });
    },
  }, { pageSize: 1024, maxCachedBytes: 4096 });
  const acA = new AbortController();
  const acB = new AbortController();
  const qA = reader2.read(0, 16, { signal: acA.signal });
  const qB = reader2.read(16, 16, { signal: acB.signal });
  acA.abort();
  await assert.rejects(qA, (err) => err instanceof RangeReaderError && err.reason === 'aborted');
  assert.equal(downstreamAbortedAll, false);
  acB.abort();
  await assert.rejects(qB, (err) => err instanceof RangeReaderError && err.reason === 'aborted');
  assert.equal(downstreamAbortedAll, true, 'downstream read must abort once all waiters abort');
});

test('RangeReader.toByteSource exposes memoryStats() and preserves AbortError on abort', async () => {
  const raw = makePatternBytes(32 * 1024);
  const reader = RangeReader.fromBlob(new Blob([raw]), { pageSize: 8 * 1024, maxCachedBytes: 32 * 1024 });
  const bs = reader.toByteSource();
  await bs.read(0n, 16);
  const ms = bs.memoryStats();
  assert.equal(ms.bytesCached, reader.stats().cachedBytes);
  assert.equal(ms.cachedBytes, 8 * 1024);
  assert.ok(ms.bytesCached > 0);

  const ac = new AbortController();
  const reason = new DOMException('custom-abort', 'AbortError');
  ac.abort(reason);
  await assert.rejects(
    () => bs.read(0n, 16, { signal: ac.signal }),
    (err) => err === reason && err.name === 'AbortError'
  );
});

test('RangeReader: immediate retry after last waiter abort does not join doomed I/O', async () => {
  const gates = [];
  const reader = new RangeReader({
    size: 32,
    readRaw: async (_offset, length) => {
      await new Promise(resolve => gates.push(resolve));
      return new Uint8Array(length).fill(0x37);
    },
  }, { pageSize: 16, maxCachedBytes: 16, maxConcurrency: 2 });
  const ac = new AbortController();
  const first = reader.read(0, 1, { signal: ac.signal });
  ac.abort();
  await assert.rejects(first, { reason: 'aborted' });
  const retry = reader.read(0, 1);
  assert.equal(gates.length, 2);
  gates[0]();
  gates[1]();
  assert.deepEqual(await retry, Uint8Array.of(0x37));
  assert.equal(reader.stats().cachedBytes, 16);
});

test('RangeReader: overlapping multi-page reads share each physical page', async () => {
  const calls = new Map();
  const bytes = makePatternBytes(128);
  const reader = new RangeReader({
    size: bytes.length,
    readRaw: async (offset, length) => {
      calls.set(offset, (calls.get(offset) || 0) + 1);
      await new Promise(resolve => setImmediate(resolve));
      return bytes.slice(offset, offset + length);
    },
  }, { pageSize: 16, maxPageSize: 128, maxCachedBytes: 128, maxConcurrency: 4 });
  const [a, b] = await Promise.all([reader.read(0, 96), reader.read(16, 96)]);
  assert.deepEqual(a, bytes.subarray(0, 96));
  assert.deepEqual(b, bytes.subarray(16, 112));
  assert.equal(calls.size, 7);
  assert.deepEqual([...calls.values()], Array(7).fill(1));
  assert.equal(reader.stats().bytesRead, 112);
});

test('RangeReader: clear invalidates pending reads even when backend ignores abort', async () => {
  const gates = [];
  const reader = new RangeReader({
    size: 32,
    readRaw: async (_offset, length) => {
      const value = gates.length + 1;
      await new Promise(resolve => gates.push(resolve));
      return new Uint8Array(length).fill(value);
    },
  }, { pageSize: 16, maxCachedBytes: 16, maxConcurrency: 2 });
  const old = reader.read(0, 1);
  const rejected = assert.rejects(old, { reason: 'aborted' });
  reader.clear();
  const next = reader.read(0, 1);
  gates[1]();
  assert.deepEqual(await next, Uint8Array.of(2));
  gates[0]();
  await rejected;
  assert.deepEqual(reader.view(0, 1), Uint8Array.of(2));
  assert.equal(reader.stats().cachedBytes, 16);
});

test('RangeReader: short raw pages are rejected rather than cached or stitched', async () => {
  const reader = new RangeReader({ size: 64, readRaw: async (_off, len) => new Uint8Array(len - 1) },
    { pageSize: 16, maxCachedBytes: 32 });
  await assert.rejects(reader.read(0, 1), { reason: 'truncated-read' });
  await assert.rejects(reader.read(12, 20), { reason: 'truncated-read' });
  assert.equal(reader.stats().cachedBytes, 0);
  assert.equal(reader.view(0, 1), null);
});

test('RangeReader: exact work-budget boundary and high safe-integer offsets', async () => {
  const size = Number.MAX_SAFE_INTEGER;
  const offsets = [];
  const reader = new RangeReader({
    size,
    readRaw: async (offset, length) => {
      offsets.push(offset);
      return new Uint8Array(length).fill(0xfe);
    },
  }, { pageSize: 16, maxCachedBytes: 32 });
  const budget = {
    used: 0,
    get exhausted() { return this.used >= 1; },
    spend(n) { this.used += n; return this.used <= 1; },
  };
  const tail = await reader.read(BigInt(size) - 8n, 8, { budget });
  assert.deepEqual(tail, new Uint8Array(8).fill(0xfe));
  assert.deepEqual(offsets, [Math.floor((size - 8) / 16) * 16]);
  assert.equal(budget.used, 1);
  await assert.rejects(reader.read(BigInt(size) - 32n, 1, { budget }), { reason: 'budget-exhausted' });
});

test('RangeReader: prefetch does not use the allocating read path', async () => {
  const reader = new RangeReader({ size: 1024, readRaw: async (_off, len) => new Uint8Array(len) },
    { pageSize: 16, maxCachedBytes: 32, maxConcurrency: 2 });
  reader.read = async () => { throw new Error('prefetch must not allocate a stitched result'); };
  await reader.prefetch([{ offset: 0, length: 1024 }]);
  assert.equal(reader.stats().bytesRead, 1024);
  assert.equal(reader.stats().cachedBytes, 32);
  assert.deepEqual(reader.view(1008, 16), new Uint8Array(16));
});

test('RangeReader: cache does not retain oversized backing buffers', async () => {
  const backing = makePatternBytes(1024);
  const reader = new RangeReader({ size: backing.length, readRaw: async (off, len) => backing.subarray(off, off + len) },
    { pageSize: 16, maxCachedBytes: 32 });
  const page = await reader.read(0, 16);
  assert.deepEqual(page, backing.subarray(0, 16));
  assert.equal(page.buffer.byteLength, 16);
  assert.equal(reader.stats().cachedBytes, 16);
});
test('RangeReader: direct prefetch still honors cancellation and budget', async () => {
  const reader = RangeReader.fromBytes(new Uint8Array(64));
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(reader.prefetch([{ offset: 0, length: 1 }], { signal: ac.signal }), { reason: 'aborted' });
  await assert.rejects(reader.prefetch([{ offset: 0, length: 1 }], { budget: { spend: () => false } }), { reason: 'budget-exhausted' });
});

test('RangeReader: actual WorkBudget parent/child admits last unit and charges physical pages once', async () => {
  const parent = new WorkBudget({ units: 2 });
  const a = parent.child(1), b = parent.child(2);
  const reader = new RangeReader({ size: 48, readRaw: async (off, len) => new Uint8Array(len).fill(off) },
    { pageSize: 16, maxCachedBytes: 48 });
  assert.equal((await reader.read(0, 1, { budget: a }))[0], 0);
  assert.equal(a.used, 1);
  assert.equal(parent.used, 1);
  assert.equal((await reader.read(16, 1, { budget: b }))[0], 16);
  assert.equal(parent.used, 2);
  assert.equal(parent.exhausted, true);
  await assert.rejects(reader.read(32, 1, { budget: b }), { reason: 'budget-exhausted' });
});

test('RangeReader: budget-only abort rejects warm cache and prefetch, even without explicit signal', async () => {
  const reader = new RangeReader({ size: 16, readRaw: async (_off, len) => new Uint8Array(len) },
    { pageSize: 16, maxCachedBytes: 16 });
  await reader.read(0, 1);
  const ac = new AbortController();
  const budget = new WorkBudget({ units: 1, signal: ac.signal });
  ac.abort();
  await assert.rejects(reader.read(0, 1, { budget }), { reason: 'aborted' });
  await assert.rejects(reader.prefetch([{ offset: 0, length: 1 }], { budget }), { reason: 'aborted' });
  assert.equal(budget.used, 0);
});

test('RangeReader: budget-only abort detaches one inflight waiter while another survives', async () => {
  let release, calls = 0;
  const reader = new RangeReader({ size: 16, async readRaw(_off, len) {
    calls++;
    await new Promise(resolve => { release = resolve; });
    return new Uint8Array(len).fill(5);
  } }, { pageSize: 16, maxCachedBytes: 16 });
  const ac = new AbortController(), explicit = new AbortController();
  const budget = new WorkBudget({ units: 1, signal: ac.signal });
  const first = reader.read(0, 1, { budget, signal: explicit.signal });
  const secondBudget = new WorkBudget({ units: 1 });
  const second = reader.read(1, 1, { budget: secondBudget });
  ac.abort();
  await assert.rejects(first, { reason: 'aborted' });
  release();
  assert.equal((await second)[0], 5);
  assert.equal(calls, 1);
  assert.equal(budget.used, 1);
  assert.equal(secondBudget.used, 0);
});
