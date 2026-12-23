import test from 'node:test';
import assert from 'node:assert/strict';
import { stableDigest, stableDigestBytes, withLightweightIdentity } from '../js/core/identity/index.js';
import { getWasmCallCount, getFallbackCount, wasmFeedIdentityJson } from '../js/core/hex-engine-bridge.js';
import { handlePinpointWorkerMessage } from '../js/analysis/pinpoint-worker.js';
import * as oracle from './helpers/core-identity-baseline-oracle.mjs';

function mode(engine, run) {
  const old = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = engine;
    return run();
  } finally {
    if (old === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = old;
  }
}
const digest = value => withLightweightIdentity(() => stableDigest(value));

test('REG-IDENTITY-STREAM: exact UTF-16, escaping, decimal bytes and ordering across batches', () => {
  const text = Array.from({ length: 65536 }, (_, i) => String.fromCharCode(i)).join('');
  const input = [new Uint8Array(40000).map((_, i) => i), new Date(0), 1.3e-7, -0, undefined, , NaN,
    new Map([['😄', 3n]]), new Set([4, 3]), {'10':'x', '2':'y', a:Infinity, z:null},
    text.slice(0, 1234), text.slice(0xd000, 0xf000), '\ud800🐝\udfff', text,
    ...[32765, 32766, 32767].map(n => 'a'.repeat(n) + '🐝')];
  const expected = oracle.stableDigest(input);
  const calls = getWasmCallCount('identity_stream');
  assert.equal(mode('js', () => digest(input)), expected);
  assert.equal(getWasmCallCount('identity_stream'), calls);
  assert.equal(mode('auto', () => digest(input)), expected);
  assert.ok(getWasmCallCount('identity_stream') > calls + 1);
  const state = new Uint32Array([1, 2, 3, 4]);
  assert.equal(wasmFeedIdentityJson(new Uint16Array([44, 384, 100]), 3, state), null);
  assert.deepEqual([...state], [1, 2, 3, 4]);
});

test('REG-IDENTITY-STREAM: reentrant getters, then fallback after a full batch without replay', () => {
  const big = 'a'.repeat(22000);
  const expected = oracle.stableDigest([big, big, 'nested', big]);
  let reads = 0;
  const input = [big, big, 'nested', big];
  const calls = getWasmCallCount('identity_stream');
  const disabled = getFallbackCount('identity_stream:wasm_disabled');
  Object.defineProperty(input, '2', { get() {
    assert.equal(++reads, 1);
    assert.ok(getWasmCallCount('identity_stream') > calls);
    assert.equal(stableDigest({ n: 7 }), oracle.stableDigest({ n: 7 }));
    globalThis.HEX_ENGINE = 'js';
    return 'nested';
  } });
  assert.equal(mode('auto', () => digest(input)), expected);
  assert.equal(getFallbackCount('identity_stream:wasm_disabled'), disabled + 1);
  assert.equal(reads, 1);
  const cycle = {}; cycle.x = cycle;
  assert.throws(() => digest(cycle), /identity-cyclic-value/);
});

test('byte identities respect subarray and absolute mask boundaries', () => {
  const bytes = Uint8Array.from({length: 8000}, (_, i) => i).subarray(12);
  const before = getWasmCallCount('identity_bytes');
  for (const args of [[0, 0], [5, 777, -1, 9], [200, 800, 256, 700], [2, 12, 400, 800]]) {
    const expected = mode('js', () => stableDigestBytes(bytes, ...args));
    assert.equal(mode('auto', () => stableDigestBytes(bytes, ...args)), expected);
  }
  assert.equal(getWasmCallCount('identity_bytes') - before, 4);
  assert.throws(() => stableDigestBytes([256]), /identity-byte-invalid/);
});

test('default Pinpoint worker uses the compiled identity engine on real IR', async () => {
  const calls = getWasmCallCount('identity_stream');
  const response = await handlePinpointWorkerMessage({id:1, addr:4096n, rows:[
    {mn:'ldr', ops:'w8, [x0, #4]', word:0xb9400408},
    {mn:'add', ops:'w8, w8, #1', word:0x11000508},
    {mn:'str', ops:'w8, [x0, #4]', word:0xb9000408},
    {mn:'ret', ops:'', word:0xd65f03c0},
  ]});
  assert.equal(response.ok, true);
  assert.ok(getWasmCallCount('identity_stream') > calls);
});

test('REG-IDENTITY-LARGE: cross-batch masks, exact multiples and the last byte use WASM', () => {
  const block = 1024 * 1024;
  const data = new Uint8Array(block * 2 + 25).subarray(7);
  for (let i = 0; i < data.length; i++) data[i] = i;
  const before = getWasmCallCount('identity_bytes');
  for (const args of [[8, block + 9, block + 7, block + 9], [2, block * 2 + 2, -1, 12],
    [0, data.length, block - 1, 2 * block + 1], [13, data.length, 40, 32]]) {
    const expected = mode('js', () => stableDigestBytes(data, ...args));
    assert.equal(mode('auto', () => stableDigestBytes(data, ...args)), expected);
  }
  assert.equal(getWasmCallCount('identity_bytes') - before, 4);
});

test('REG-PINPOINT-MISSING-WORD: text-only rows survive beside real encodings and UDF #0', async () => {
  const rows = [
    {mn:'ldr', ops:'w8, [x0, #0x20]'},
    {mn:'add', ops:'w8, w8, #5', word:0x11001508},
    {mn:'str', ops:'w8, [x0, #0x20]', bytes:null},
    {mn:'cmp', ops:'w8, #50'},
    {mn:'ret', ops:'', bytes:new Uint8Array([0xc0, 3, 0x5f, 0xd6])},
  ];
  const { result } = await handlePinpointWorkerMessage({id:1, addr:4096n, rows});
  assert.deepEqual(result.model.instructions.map(i => i.word), [null, 0x11001508, null, null, 0xd65f03c0]);
  assert.ok(result.model._precomputedUpdates.length);
  assert.ok(result.model._precomputedConstants.some(c => c.value === 50n));
  const actual = await handlePinpointWorkerMessage({id:2, addr:4096n, rows:[{mn:'udf', ops:'#0', word:0}]});
  assert.equal(actual.result.model.instructions[0].word, 0);
});
