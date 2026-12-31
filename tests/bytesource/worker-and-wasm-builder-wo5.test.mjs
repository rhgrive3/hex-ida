import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { RangeReader, DEFAULT_PAGE_SIZE, DEFAULT_MAX_CACHED_BYTES, IPAD_MAX_CACHED_BYTES } from '../../js/bytesource/range-reader.js';
import { buildWasmAnalysisInputs, MAX_CODE_BYTES } from '../../js/analysis/wasm-input-builder.js';
import { resetAllTelemetry, getFallbackCount } from '../../js/core/wasm-telemetry.js';

test('WO-5 L7: worker.js uses RangeReader, 1 MiB SHA-256 streaming threshold, and dwarf_prefetch:size-limit', async () => {
  const workerSrc = await readFile(new URL('../../js/platform/worker.js', import.meta.url), 'utf8');
  assert.match(workerSrc, /RangeReader\.fromByteSource/, 'worker.js createSource must use RangeReader');
  assert.match(workerSrc, /const SUBTLE_SHA256_MAX_BYTES = 1 \* 1024 \* 1024;/, 'SHA-256 streaming threshold must be <= 1 MiB');
  assert.match(workerSrc, /recordFallback\('dwarf_prefetch:size-limit'\)/, 'DWARF 64 MiB limit must emit reason code');
  assert.equal(DEFAULT_PAGE_SIZE, 64 * 1024);
  assert.equal(DEFAULT_MAX_CACHED_BYTES, 64 * 1024 * 1024);
  assert.equal(IPAD_MAX_CACHED_BYTES, 32 * 1024 * 1024);
});

test('WO-5 L3/L6: js/app.js removes 64 MiB ObjC cap and whole-file arrayBuffer() calls', async () => {
  const appSrc = await readFile(new URL('../../js/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(appSrc, /fileBytes\s*=\s*new Uint8Array\(await file\.arrayBuffer\(\)\)/, 'app.js must not read whole file for ObjC');
  assert.doesNotMatch(appSrc, /objc_method_recovery:skipped_file_too_large/, '64 MiB ObjC skip gate must be removed');
  assert.match(appSrc, /resolveStrippedObjcMethodsFromReader/, 'app.js must use RangeReader-based ObjC resolver');
});

test('WO-5 L8: buildWasmAnalysisInputs emits wasm_input_builder:size-limit when code exceeds MAX_CODE_BYTES', async () => {
  resetAllTelemetry();
  const fakeCodeSize = MAX_CODE_BYTES + 4096;
  const fakeFile = {
    size: fakeCodeSize + 0x4000,
    slice(start, end) {
      const len = Math.max(0, Math.min(end, this.size) - start);
      return {
        async arrayBuffer() { return new ArrayBuffer(len); },
      };
    },
  };
  const fakeApp = {
    backend: { file: fakeFile },
    store: {
      get(k) {
        if (k === 'regions') {
          return [{
            id: 'r0',
            segment: '__TEXT',
            section: '__text',
            vmAddr: 0x100004000n,
            size: BigInt(fakeCodeSize),
            fileOffset: 0x4000,
            exec: true,
          }];
        }
        if (k === 'architecture') return 'arm64';
        return null;
      },
    },
    currentSlice() { return { info: { textVM: 0x100000000n }, fileOffset: 0, fileSize: fakeFile.size }; },
  };
  const out = await buildWasmAnalysisInputs(fakeApp);
  assert.equal(out.codeBytes?.byteLength, MAX_CODE_BYTES);
  assert.ok(getFallbackCount('wasm_input_builder:size-limit') >= 1, 'must record wasm_input_builder:size-limit');
});

// REG-READAHEAD-SHORT-BLOCK: bainary-test 0x101bc0000 ends after
// 145648 bytes. 0x101bf0000 is a separate, readable 26937-byte prefix.
const pageSize = 65536;
const base = 0x101bc0000n;
const at = base + 3n * BigInt(pageSize);
const readPage = (backend, addr = at) => backend.readAt(addr, pageSize, false, { readAhead:true });
const clipped = (length, value = 0) => ({
  found:true, region:'data', fileOffset:123n, bytes:new Uint8Array(length).fill(value),
  requestedBytes:pageSize, complete:false, truncated:true, truncationReason:'range-end',
  transferredOwnedBytes:true,
});

async function shortBlockBackend(t) {
  const { Backend } = await import('../../js/backend.js');
  const backend = new Backend();
  t.after(() => backend.dispose());
  const requests = [];
  backend.call = (op, { addr, len }) => {
    assert.equal(op, 'readAt');
    if (addr === base && len === 4 * pageSize) return Promise.resolve(clipped(145648));
    assert.equal(len, pageSize);
    const pending = Promise.withResolvers();
    const rpc = { ...pending, addr, cancels:0 };
    requests.push(rpc);
    pending.promise.cancel = () => { rpc.cancels++; };
    return pending.promise;
  };
  return { backend, requests };
}
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('REG-READAHEAD-SHORT-BLOCK shares the exact page, preserves EOF metadata and isolates transfers', async t => {
  const { backend, requests } = await shortBlockBackend(t);
  const a = readPage(backend), b = readPage(backend);
  await nextTurn();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].addr, at);
  const late = readPage(backend);
  await nextTurn();
  assert.equal(requests.length, 1);
  requests[0].resolve(clipped(26937, 11));
  const first = await a;
  assert.deepEqual(first, clipped(26937, 11));
  structuredClone(first, { transfer:[first.bytes.buffer] });
  assert.deepEqual(await b, clipped(26937, 11));
  assert.deepEqual(await late, clipped(26937, 11));
  const cached = await readPage(backend);
  assert.deepEqual(cached, clipped(26937, 11));
  structuredClone(cached, { transfer:[cached.bytes.buffer] });
  assert.deepEqual(await readPage(backend), clipped(26937, 11));
  assert.equal(requests.length, 1);
  assert.equal((await readPage(backend, base + 2n * BigInt(pageSize))).bytes.length, 145648 - 2 * pageSize);
});

test('REG-READAHEAD-SHORT-BLOCK detaches one waiter, retires the last and rejects stale replies', async t => {
  const { backend, requests } = await shortBlockBackend(t);
  const a = readPage(backend), b = readPage(backend);
  await nextTurn();
  assert.equal(requests.length, 1);
  const rejected = assert.rejects(a, { name:'AbortError' });
  a.cancel();
  await rejected;
  assert.equal(requests[0].cancels, 0);
  requests[0].resolve(clipped(4, 17));
  assert.deepEqual(await b, clipped(4, 17));
  backend.resetCache();
  const c = readPage(backend), d = readPage(backend);
  await nextTurn();
  const cancelled = [c, d].map(p => assert.rejects(p, { name:'AbortError' }));
  c.cancel();
  d.cancel();
  const fresh = readPage(backend);
  await Promise.all(cancelled);
  await nextTurn();
  assert.equal(requests[1].cancels, 1);
  requests[1].resolve(clipped(3, 91));
  requests[2].resolve(clipped(3, 92));
  assert.deepEqual(await fresh, clipped(3, 92));
  assert.deepEqual(await readPage(backend), clipped(3, 92));
  backend.resetCache();
  const old = readPage(backend);
  await nextTurn();
  backend.advanceEpoch();
  requests[3].resolve(clipped(3, 93));
  await assert.rejects(old, { stale:true });
  const current = readPage(backend);
  await nextTurn();
  requests[4].resolve(clipped(3, 94));
  assert.deepEqual(await current, clipped(3, 94));
});

test('REG-READAHEAD-SHORT-BLOCK retries misses and bounds retained exact pages', async t => {
  const { backend, requests } = await shortBlockBackend(t);
  backend.call = async (op, { addr, len }) => {
    if (len > pageSize) return { found:false };
    requests.push(addr);
    return requests.length === 1 ? { found:false } : clipped(1, 77);
  };
  assert.deepEqual(await readPage(backend), { found:false });
  for (let i = 0; i <= 64; i++) {
    assert.deepEqual(await readPage(backend, at + BigInt(i * 4 * pageSize)), clipped(1, 77));
  }
  assert.equal(backend._readAtAhead.entries.size, 64);
  await readPage(backend);
  assert.equal(requests.length, 67);
});

test('REG-READAHEAD-SHORT-BLOCK charges entire backing buffers, promotes siblings and skips oversized entries', async t => {
  const { backend } = await shortBlockBackend(t);
  const block = 4 * pageSize;
  let calls = 0;
  backend.call = async () => {
    calls++;
    return { found:true, fileOffset:0n, bytes:new Uint8Array(block) };
  };
  const address = i => base + BigInt(i * block);
  for (let i = 0; i < 16; i++) await readPage(backend, address(i));
  await readPage(backend, address(0) + BigInt(pageSize));
  await readPage(backend, address(16));
  await readPage(backend, address(0));
  assert.equal(calls, 17);
  assert.equal(backend._readAtAhead.bytes, 64 * pageSize);
  await readPage(backend, address(1));
  assert.equal(calls, 18);
  const oversized = new Uint8Array(64 * pageSize + 1);
  backend.call = async () => ({ found:true, bytes:oversized.subarray(0, 4) });
  assert.equal((await readPage(backend, address(17))).bytes.length, 4);
  assert.equal(backend._readAtAhead.bytes, 64 * pageSize);
  assert.equal(backend._readAtAhead.entries.has(address(17).toString()), false);
});

test('REG-READAHEAD-SHORT-BLOCK never projects a sibling from a detached buffer', async t => {
  const { backend } = await shortBlockBackend(t);
  let calls = 0;
  backend.call = async () => ({ found:true, bytes:new Uint8Array(4 * pageSize).fill(++calls) });
  const first = await readPage(backend, base);
  structuredClone(first, { transfer:[first.bytes.buffer] });
  const sibling = await readPage(backend);
  assert.equal(sibling.bytes.length, pageSize);
  assert.equal(sibling.bytes[0], 2);
  assert.equal(calls, 2);
});
