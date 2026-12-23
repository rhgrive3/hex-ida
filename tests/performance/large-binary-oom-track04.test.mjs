import test from 'node:test';
import assert from 'node:assert/strict';

import { RangeReader } from '../../js/bytesource/range-reader.js';
import { getFallbackCounts, resetAllTelemetry } from '../../js/core/wasm-telemetry.js';
import * as appAdapter from '../../js/analysis/query/app-adapter.js';
import * as engineWorker from '../../js/platform/engine-worker.js';
const { imageDecompilerOptionsForApp, releaseFileBytesCache } = appAdapter;
const {
  createWorkerMessageDispatcher,
  getStoredBinary,
  getBinaryStoreStats,
  clearBinaryStore,
  MAX_BINARY_STORE_BYTES,
} = engineWorker;
import { buildWasmAnalysisInputs } from '../../js/analysis/wasm-input-builder.js';
import {
  createRebuildPlan,
  materializeRebuildPlan,
  validateRebuildOutput,
} from '../../js/rebuild/index.js';
import {
  createRebuildTransaction,
  materializeRebuildTransaction,
  validateRebuildTransaction,
} from '../../js/rebuild/transaction-v2.js';
import { stableDigestBytes } from '../../js/core/identity/index.js';

const MIB = 1024 * 1024;
const HUGE_SIZE = 128 * MIB + 64 * 1024; // >128 MiB virtual/sparse size

function makeSparseBlob(size, onFullRead = null) {
  return {
    size,
    type: 'application/octet-stream',
    arrayBuffer() {
      if (typeof onFullRead === 'function') onFullRead();
      throw new Error(`Unexpected full arrayBuffer() read on ${size}-byte sparse Blob`);
    },
    slice(start = 0, end = size) {
      const s = Math.max(0, Math.min(size, start));
      const e = Math.max(s, Math.min(size, end));
      const len = e - s;
      return {
        size: len,
        async arrayBuffer() {
          const buf = new Uint8Array(len);
          for (let i = 0; i < Math.min(len, 16); i++) {
            buf[i] = (s + i) & 0xff;
          }
          return buf.buffer;
        },
      };
    },
  };
}

function makeSparseRangeReader(size, { onRead } = {}) {
  let bytesRead = 0;
  let readCalls = 0;
  const reader = new RangeReader({
    size,
    readRaw: async (offset, length) => {
      readCalls++;
      bytesRead += length;
      if (onRead) onRead(offset, length);
      const out = new Uint8Array(length);
      for (let i = 0; i < length; i++) {
        out[i] = (offset + i) & 0xff;
      }
      return out;
    },
  }, { pageSize: 64 * 1024, maxCachedBytes: 4 * 1024 * 1024 });
  return {
    reader,
    getBytesRead: () => bytesRead,
    getReadCalls: () => readCalls,
  };
}

async function invokeWorker(dispatcher, method, args = {}, { id = 1, budgetUnits = 1000 } = {}) {
  const replies = [];
  const res = await dispatcher.handleMessage({ type: 'call', id, method, args, budgetUnits });
  void res;
  return replies;
}

function makeWorkerHarness() {
  const replies = [];
  const dispatcher = createWorkerMessageDispatcher((msg) => replies.push(msg));
  return {
    dispatcher,
    async call(method, args = {}, id = 1) {
      replies.length = 0;
      await dispatcher.handleMessage({ type: 'call', id, method, args, budgetUnits: 1000 });
      return replies[replies.length - 1];
    },
  };
}

test('Track4 app-adapter: oversized Blob skips full arrayBuffer() read and records fallback', async () => {
  resetAllTelemetry();
  let fullReadCalled = false;
  const fakeFile = makeSparseBlob(HUGE_SIZE, () => { fullReadCalled = true; });
  const app = { backend: { file: fakeFile }, store: { get: () => null } };

  const opts = await imageDecompilerOptionsForApp(app, null);
  assert.equal(fullReadCalled, false, 'must not call file.arrayBuffer() for >64 MiB file');
  assert.equal(opts.fileBytes ?? null, null, 'must not populate fileBytes for oversized file');
  const counts = getFallbackCounts();
  assert.ok(
    (counts['app_adapter:file_bytes_cache_size_limit'] || 0) >= 1,
    `expected app_adapter:file_bytes_cache_size_limit fallback, got ${JSON.stringify(counts)}`,
  );
});

test('Track4 app-adapter: small Blob caches and releaseFileBytesCache clears it', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  let reads = 0;
  const smallFile = {
    size: bytes.byteLength,
    arrayBuffer: async () => {
      reads++;
      return bytes.buffer.slice(0);
    },
  };
  const app = { backend: { file: smallFile }, store: { get: () => null } };

  const first = await imageDecompilerOptionsForApp(app, null);
  assert.deepEqual(first.fileBytes, bytes);
  assert.equal(reads, 1);

  const second = await imageDecompilerOptionsForApp(app, null);
  assert.deepEqual(second.fileBytes, bytes);
  assert.equal(reads, 1, 'second call should hit cache');

  assert.equal(typeof releaseFileBytesCache, 'function', 'releaseFileBytesCache must be exported');
  releaseFileBytesCache(smallFile);

  const third = await imageDecompilerOptionsForApp(app, null);
  assert.deepEqual(third.fileBytes, bytes);
  assert.equal(reads, 2, 'after release, file should be re-read');
  releaseFileBytesCache();
});

test('Track4 app-adapter: abort signal cancels before full-file read', async () => {
  let fullReadCalled = false;
  const smallBlob = {
    size: 16,
    arrayBuffer: async () => {
      fullReadCalled = true;
      return new Uint8Array(16).buffer;
    },
  };
  const ac = new AbortController();
  ac.abort(new Error('cancelled-by-test'));
  const app = { backend: { file: smallBlob }, store: { get: () => null } };

  await assert.rejects(
    () => imageDecompilerOptionsForApp(app, null, { signal: ac.signal }),
    (err) => err?.name === 'AbortError' || /cancelled-by-test/.test(String(err?.message || err)),
  );
  assert.equal(fullReadCalled, false, 'aborted signal must prevent arrayBuffer() read');
});

test('Track4 engine-worker: rejects oversized Blob before arrayBuffer() and enforces LRU byte cap', async () => {
  resetAllTelemetry();
  clearBinaryStore();
  const harness = makeWorkerHarness();

  // 1) Oversized Blob rejected before full read
  let fullReadCalled = false;
  const hugeBlob = new Blob([]);
  Object.defineProperty(hugeBlob, 'size', { value: HUGE_SIZE });
  hugeBlob.arrayBuffer = async () => {
    fullReadCalled = true;
    throw new Error('Must not read huge Blob');
  };
  const rHuge = await harness.call('binary.load', { binaryId: 'huge', bytes: hugeBlob }, 1);
  assert.equal(rHuge.ok, false, 'binary.load must reject oversized Blob');
  assert.equal(fullReadCalled, false, 'must not call Blob.arrayBuffer() for oversized Blob');
  const counts = getFallbackCounts();
  assert.ok(
    (counts['engine_worker:binary_store_size_limit'] || 0) >= 1,
    `expected engine_worker:binary_store_size_limit fallback, got ${JSON.stringify(counts)}`,
  );

  // 2) LRU eviction keeps total bytes <= MAX_BINARY_STORE_BYTES
  assert.ok(Number.isSafeInteger(MAX_BINARY_STORE_BYTES) && MAX_BINARY_STORE_BYTES > 0);
  const chunkSize = Math.floor(MAX_BINARY_STORE_BYTES * 0.45);
  const a = new Uint8Array(chunkSize);
  const b = new Uint8Array(chunkSize);
  const c = new Uint8Array(chunkSize);

  const r1 = await harness.call('binary.load', { binaryId: 'a', bytes: a }, 2);
  const r2 = await harness.call('binary.load', { binaryId: 'b', bytes: b }, 3);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  // Touch 'a' so 'b' becomes LRU
  assert.equal(getStoredBinary('a')?.byteLength, chunkSize);

  const r3 = await harness.call('binary.load', { binaryId: 'c', bytes: c }, 4);
  assert.equal(r3.ok, true);
  assert.equal(getStoredBinary('b'), null, 'LRU entry b should be evicted');
  assert.ok(getStoredBinary('a') != null, 'recently used entry a should remain');
  assert.ok(getStoredBinary('c') != null, 'new entry c should remain');
  const stats = getBinaryStoreStats();
  assert.ok(stats.bytes <= MAX_BINARY_STORE_BYTES, `stored bytes ${stats.bytes} exceeded cap ${MAX_BINARY_STORE_BYTES}`);

  // 3) Explicit binary.clear releases everything
  const rClear = await harness.call('binary.clear', {}, 5);
  assert.equal(rClear.ok, true);
  assert.equal(getBinaryStoreStats().bytes, 0);
  assert.equal(getBinaryStoreStats().count, 0);
});

test('Track4 wasm-input-builder: accepts RangeReader for >100MB sparse binary with bounded memory and reads', async () => {
  const { reader, getBytesRead, getReadCalls } = makeSparseRangeReader(HUGE_SIZE);
  const memBefore = process.memoryUsage();
  const app = {
    backend: { file: reader },
    store: {
      get: (k) => k === 'regions' ? [
        { segment: '__TEXT', section: '__text', exec: true, fileOffset: 0x1000, size: 0x2000, vmAddr: 0x100001000n },
        { segment: '__DATA_CONST', section: '__const', exec: false, fileOffset: 0x100000, size: 0x4000, vmAddr: 0x100100000n },
      ] : null,
    },
    currentSlice: () => ({ offset: 0, size: HUGE_SIZE }),
  };

  const result = await buildWasmAnalysisInputs(app, { reader });
  const memAfter = process.memoryUsage();
  const heapDeltaMiB = (memAfter.heapUsed - memBefore.heapUsed) / MIB;

  assert.ok(result.image, 'should build packed image from >100MB RangeReader');
  assert.ok(result.codeBytes && result.codeBytes.byteLength === 0x2000, 'should read only needed __text range');
  assert.ok(result.dataSections && result.dataSections.length === 1, 'should extract __const section');
  assert.ok(getBytesRead() < 1 * MIB, `expected <1 MiB read from 128 MiB binary, got ${getBytesRead()}`);
  assert.ok(getReadCalls() <= 4, `expected bounded RangeReader calls, got ${getReadCalls()}`);
  assert.ok(heapDeltaMiB < 32, `expected heap delta <32 MiB, got ${heapDeltaMiB.toFixed(2)} MiB`);

  reader.clear();
});

test('Track4 rebuild/index.js: rejects oversized Blob before read, honors pre-abort, supports RangeReader', async () => {
  resetAllTelemetry();
  let fullReadCalled = false;
  const hugeBlob = makeSparseBlob(HUGE_SIZE, () => { fullReadCalled = true; });
  const dummyHash = `bytes:${stableDigestBytes(new Uint8Array([0, 1, 2, 3]))}`;
  const plan = createRebuildPlan({
    binaryId: 'bin-huge',
    sourceHash: dummyHash,
    operations: [{ offset: 0, before: [0], after: [1] }],
  });

  // 1) Pre-abort must NOT read source
  const ac = new AbortController();
  ac.abort('stop');
  const cancelled = await materializeRebuildPlan(plan, hugeBlob, { signal: ac.signal });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(fullReadCalled, false, 'pre-abort must happen before sourceBytes()');

  // 2) Oversized Blob rejected before full read
  const rejected = await materializeRebuildPlan(plan, hugeBlob);
  assert.equal(rejected.status, 'rejected');
  assert.equal(fullReadCalled, false, 'must not call arrayBuffer() on oversized Blob');
  const counts = getFallbackCounts();
  assert.ok(
    (counts['rebuild:source_size_limit'] || 0) >= 1,
    `expected rebuild:source_size_limit fallback, got ${JSON.stringify(counts)}`,
  );

  // 3) Legitimate RangeReader rebuild preserves exact bytes
  const small = new Uint8Array([0x10, 0x20, 0x30, 0x40]);
  const smallPlan = createRebuildPlan({
    binaryId: 'bin-small',
    sourceHash: `bytes:${stableDigestBytes(small)}`,
    operations: [{ offset: 1, before: [0x20], after: [0x99] }],
  });
  const rr = RangeReader.fromBytes(small);
  const mat = await materializeRebuildPlan(smallPlan, rr);
  assert.equal(mat.status, 'materialized');
  assert.deepEqual(Array.from(mat.bytes), [0x10, 0x99, 0x30, 0x40]);

  const val = await validateRebuildOutput(smallPlan, mat, { original: hugeBlob });
  assert.equal(val.status, 'invalid');
  assert.equal(fullReadCalled, false, 'validateRebuildOutput must not call arrayBuffer() on oversized original');
});

test('Track4 rebuild/transaction-v2.js: rejects oversized Blob before read without explicit maxOutputBytes', async () => {
  resetAllTelemetry();
  let fullReadCalled = false;
  const hugeBlob = makeSparseBlob(HUGE_SIZE, () => { fullReadCalled = true; });
  const tx = createRebuildTransaction({
    binaryId: 'tx-huge',
    format: 'elf',
    architecture: 'arm64',
    loaderVersion: 'v1',
    sourceHash: `bytes:${stableDigestBytes(new Uint8Array([0, 1, 2, 3]))}`,
    operations: [{ id: 'op1', offset: 0, before: [0], after: [1], provenance: { source: 'test' } }],
  });

  // Without explicit maxOutputBytes, default bound must reject huge Blob BEFORE arrayBuffer()
  const rejected = await materializeRebuildTransaction(tx, hugeBlob);
  assert.equal(rejected.status, 'rejected');
  assert.equal(fullReadCalled, false, 'must not call arrayBuffer() on oversized Blob');
  const counts = getFallbackCounts();
  assert.ok(
    (counts['rebuild_v2:source_size_limit'] || 0) >= 1,
    `expected rebuild_v2:source_size_limit fallback, got ${JSON.stringify(counts)}`,
  );

  // Legitimate RangeReader rebuild preserves exact bytes
  const small = new Uint8Array([0xAA, 0xBB, 0xCC, 0xDD]);
  const smallTx = createRebuildTransaction({
    binaryId: 'tx-small',
    format: 'elf',
    architecture: 'arm64',
    loaderVersion: 'v1',
    sourceHash: `bytes:${stableDigestBytes(small)}`,
    operations: [{ id: 'op1', offset: 2, before: [0xCC], after: [0xEE], provenance: { source: 'test' } }],
  });
  const rr = RangeReader.fromBytes(small);
  const mat = await materializeRebuildTransaction(smallTx, rr);
  assert.equal(mat.status, 'materialized');
  assert.deepEqual(Array.from(mat.bytes), [0xAA, 0xBB, 0xEE, 0xDD]);
});

test('Track4 R1 #5: inflight read cannot repopulate FILE_BYTES_CACHE after releaseFileBytesCache(file)', async () => {
  releaseFileBytesCache();
  let resolveBuf;
  let reads = 0;
  const file = {
    size: 8,
    arrayBuffer: () => {
      reads++;
      if (reads === 1) {
        return new Promise((resolve) => { resolveBuf = resolve; });
      }
      return Promise.resolve(new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]).buffer);
    },
  };
  const app = { backend: { file }, store: { get: () => null } };

  const pending = imageDecompilerOptionsForApp(app, null);
  await Promise.resolve();
  // Release while the first read is still inflight
  releaseFileBytesCache(file);
  resolveBuf(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer);
  const first = await pending;
  assert.deepEqual(Array.from(first.fileBytes), [1, 2, 3, 4, 5, 6, 7, 8]);

  // Next call must NOT hit a stale repopulated cache entry
  const second = await imageDecompilerOptionsForApp(app, null);
  assert.equal(reads, 2, 'stale inflight read must not repopulate cache after releaseFileBytesCache(file)');
  assert.deepEqual(Array.from(second.fileBytes), [9, 9, 9, 9, 9, 9, 9, 9]);
  releaseFileBytesCache();
});

test('Track4 R1 #2: validateRebuildTransaction rejects invalid maxOutputBytes before reading source', async () => {
  let readCalled = false;
  const small = new Uint8Array([0xAA, 0xBB, 0xCC, 0xDD]);
  const tx = createRebuildTransaction({
    binaryId: 'tx-invalid-budget',
    format: 'elf',
    architecture: 'arm64',
    loaderVersion: 'v1',
    sourceHash: `bytes:${stableDigestBytes(small)}`,
    operations: [{ id: 'op1', offset: 2, before: [0xCC], after: [0xEE], provenance: { source: 'test' } }],
  });
  const mat = await materializeRebuildTransaction(tx, small);
  assert.equal(mat.status, 'materialized');

  const blob = makeSparseBlob(HUGE_SIZE, () => { readCalled = true; });
  const res = await validateRebuildTransaction(tx, mat, { original: blob, maxOutputBytes: Number.NaN });
  assert.equal(res.status, 'invalid');
  assert.equal(res.reason, 'rebuild-v2-max-output-budget-invalid');
  assert.equal(readCalled, false, 'invalid maxOutputBytes must reject before reading source');
});

test('Track4 R1 #3: wasm-input-builder aborts immediately inside packedImage loop without partial image', async () => {
  const ac = new AbortController();
  let reads = 0;
  const { reader } = makeSparseRangeReader(HUGE_SIZE, {
    onRead: () => {
      reads++;
      if (reads === 1) ac.abort('mid-pack-abort');
    },
  });
  const app = {
    backend: { file: reader },
    store: {
      get: (k) => k === 'regions' ? [
        { segment: '__DATA_CONST', section: '__const', exec: false, fileOffset: 0x100000, size: 0x4000, vmAddr: 0x100100000n },
        { segment: '__DATA', section: '__data', exec: false, fileOffset: 0x200000, size: 0x4000, vmAddr: 0x100200000n },
      ] : null,
    },
    currentSlice: () => ({ offset: 0, size: HUGE_SIZE }),
  };

  const result = await buildWasmAnalysisInputs(app, { reader, signal: ac.signal });
  assert.equal(result.image, null, 'aborted packedImage build must not publish partial image');
  assert.equal(reads, 1, 'must stop reading subsequent sections after abort');
  reader.clear();
});

test('Track4 R1 #4: validateRebuildOutput returns cancelled on aborted signal and source-size-limit-exceeded on huge original', async () => {
  const small = new Uint8Array([0x10, 0x20, 0x30, 0x40]);
  const smallPlan = createRebuildPlan({
    binaryId: 'bin-val-cancel',
    sourceHash: `bytes:${stableDigestBytes(small)}`,
    operations: [{ offset: 1, before: [0x20], after: [0x99] }],
  });
  const mat = await materializeRebuildPlan(smallPlan, small);
  assert.equal(mat.status, 'materialized');

  const ac = new AbortController();
  ac.abort('stop-validation');
  const cancelled = await validateRebuildOutput(smallPlan, mat, { original: small, signal: ac.signal });
  assert.equal(cancelled.status, 'cancelled');

  let readCalled = false;
  const hugeBlob = makeSparseBlob(HUGE_SIZE, () => { readCalled = true; });
  const oversized = await validateRebuildOutput(smallPlan, mat, { original: hugeBlob });
  assert.equal(oversized.status, 'invalid');
  assert.equal(readCalled, false);
  const unchanged = oversized.validators.find((v) => v.validator === 'unchanged-regions');
  assert.equal(unchanged?.reason, 'source-size-limit-exceeded');
});

test('Track4 R1 #6: RangeReader short read fails closed with SOURCE_TRUNCATED in rebuild/index.js and transaction-v2.js', async () => {
  const shortReader = Object.create(RangeReader.prototype);
  Object.defineProperty(shortReader, 'size', { value: 8 });
  Object.defineProperty(shortReader, 'maxPageSize', { value: 64 * 1024 });
  shortReader.read = async () => new Uint8Array([0x01, 0x02, 0x03, 0x04]);

  const plan = createRebuildPlan({
    binaryId: 'bin-short-read',
    sourceHash: `bytes:${stableDigestBytes(new Uint8Array(8))}`,
    operations: [{ offset: 0, before: [0], after: [1] }],
  });
  await assert.rejects(
    () => materializeRebuildPlan(plan, shortReader),
    (err) => err?.code === 'SOURCE_TRUNCATED',
  );

  const tx = createRebuildTransaction({
    binaryId: 'bin-short-read-v2',
    format: 'elf',
    architecture: 'arm64',
    loaderVersion: 'v1',
    sourceHash: `bytes:${stableDigestBytes(new Uint8Array(8))}`,
    operations: [{ id: 'op1', offset: 0, before: [0], after: [1], provenance: { source: 'test' } }],
  });
  const txRes = await materializeRebuildTransaction(tx, shortReader);
  assert.equal(txRes.status, 'rejected');
  assert.match(String(txRes.detail || txRes.reason || ''), /source-truncated/i);
});

test('Track4 R1 #7: shrinking rebuild transaction succeeds when maxOutputBytes equals shrunk final size', async () => {
  const original = new Uint8Array([0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80]);
  const tx = createRebuildTransaction({
    binaryId: 'bin-shrink-budget',
    format: 'elf',
    architecture: 'arm64',
    loaderVersion: 'v1',
    sourceHash: `bytes:${stableDigestBytes(original)}`,
    operations: [{ id: 'op1', offset: 2, before: [0x30, 0x40, 0x50], after: [], provenance: { source: 'test' } }],
  });
  assert.equal(tx.sizeDelta, -3);
  const finalSize = original.length + tx.sizeDelta; // 5 bytes < original 8 bytes

  const mat = await materializeRebuildTransaction(tx, original, { maxOutputBytes: finalSize });
  assert.equal(mat.status, 'materialized', `expected materialized, got ${JSON.stringify(mat)}`);
  assert.equal(mat.bytes.byteLength, finalSize);

  const val = await validateRebuildTransaction(tx, mat, {
    original,
    maxOutputBytes: finalSize,
    loaderReparse: () => ({ ok: true }),
    independentOracle: () => ({ ok: true }),
  });
  assert.notEqual(val.reason, 'rebuild-v2-source-size-limit-exceeded');
});

test('Track4 R2: huge negative sizeDelta cannot bypass DEFAULT_MAX_REBUILD_V2_SOURCE_BYTES cap', async () => {
  const defaultCap = 128 * 1024 * 1024;
  const overCapSize = defaultCap + 1024;
  let fullReadCalled = false;
  const hugeBlob = makeSparseBlob(overCapSize, () => { fullReadCalled = true; });
  const small = new Uint8Array([0x10, 0x20, 0x30, 0x40]);

  const tx = createRebuildTransaction({
    binaryId: 'bin-huge-neg-delta',
    format: 'elf',
    architecture: 'arm64',
    loaderVersion: 'v1',
    sourceHash: `bytes:${stableDigestBytes(small)}`,
    operations: [{ id: 'op1', offset: 0, before: [0x10], after: [], provenance: { source: 'test' } }],
  });
  // Valid shrinking tx with maxOutputBytes > DEFAULT_MAX_REBUILD_V2_SOURCE_BYTES:
  // without clamping, maxSourceBytes would be overCapSize + 1 and hugeBlob would be read.
  const mat = await materializeRebuildTransaction(tx, hugeBlob, { maxOutputBytes: overCapSize });
  assert.equal(mat.status, 'rejected');
  assert.equal(fullReadCalled, false, 'must not read oversized Blob even with negative sizeDelta and large maxOutputBytes');
  assert.equal(mat.reason, 'rebuild-v2-source-size-limit-exceeded');
  assert.equal(mat.maxBytes, defaultCap, 'maxSourceBytes must be clamped to DEFAULT_MAX_REBUILD_V2_SOURCE_BYTES');

  // Non-finite sizeDelta must fail closed before reading source
  const nanTx = { ...tx, sizeDelta: Number.NaN };
  const nanRes = await materializeRebuildTransaction(nanTx, hugeBlob, { maxOutputBytes: 1024 });
  assert.equal(nanRes.status, 'rejected');
  assert.equal(fullReadCalled, false);

  // Explicit small maxOutputBytes with valid small shrinking tx still works cleanly
  const validShrink = await materializeRebuildTransaction(tx, small, { maxOutputBytes: small.length - 1 });
  assert.equal(validShrink.status, 'materialized');
  assert.equal(validShrink.bytes.byteLength, small.length - 1);

  // validateRebuildTransaction also rejects oversized original even with maxOutputBytes > defaultCap
  const valRes = await validateRebuildTransaction(tx, validShrink, {
    original: hugeBlob,
    maxOutputBytes: overCapSize,
  });
  assert.equal(valRes.status, 'invalid');
  assert.equal(valRes.reason, 'rebuild-v2-source-size-limit-exceeded');
  assert.equal(valRes.maxBytes, defaultCap);
  assert.equal(fullReadCalled, false);
});
