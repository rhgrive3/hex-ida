// PR #9993 B186–188. Batch status/ownership only: synthetic empty jobs
// and an injected worker that marks a fixed number of rows as processed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyFieldAccessBatch } from '../js/analysis/wasm-suite.js';
import { verifyFieldAccessesBatch } from '../js/pinpoint/verify-adapter.js';
import { HEX_ENGINE_WASM_BASE64, getHexEngineExports, getHexEngineStatus, resetHexEngineForTest } from '../js/core/hex-engine-wasm.js';

const empty = n => Array.from({ length: n }, () => ({}));
const oversized = () => ({ bytes: new Uint8Array(1280 * 1024) });

function fixture(outcome) {
  const buffer = new ArrayBuffer(4096);
  let next = 8;
  const calls = [], sent = [];
  const wasmExports = {
    memory: { buffer },
    hex_engine_scratch_reset() { next = 8; },
    hex_engine_scratch_alloc(n) {
      if (outcome === 'oom') return 0;
      const pos = next;
      next += n;
      return pos;
    },
    hex_verify_field_access_batch(_data, _size, request, count, _a, _b, _c, _d, result) {
      calls.push(count);
      if (outcome instanceof Error) throw outcome;
      const bytes = new Uint8Array(buffer);
      const done = Math.min(count, outcome);
      for (let i = 0; i < count; i++) {
        sent.push(bytes[request + i * 40 + 30]);
        bytes[result + i * 32] = i < done ? 1 : 0;
      }
      return done;
    },
  };
  const options = { wasmExports, engine: 'wasm' };
  return { calls, sent, options, run: jobs => verifyFieldAccessBatch(jobs, null, null, options) };
}

test('186 all failed jobs report their actual allocation or worker failure', () => {
  for (const [worker, jobs, reason] of [
    [3, [oversized()], 'scratch-budget-exceeded'],
    ['oom', empty(3), 'scratch-oom'],
    [new Error('worker failed'), empty(2), 'wasm-exception'],
    [0, empty(3), 'wasm-unavailable'],
  ]) {
    const batch = fixture(worker).run(jobs);
    assert.deepEqual([batch.ok, batch.engine, batch.reason], [false, 'none', reason]);
    assert.deepEqual(batch.results.map(r => r.engine), jobs.map(() => 'none'));
    assert.ok(batch.results.every(r => !r.verified && r.reason === 'wasm-unavailable'));
  }
});

test('186 a discarded oversized row never hides the following usable row or the failure reason', () => {
  const { run, calls } = fixture(1);
  const batch = run([oversized(), {}]);
  assert.deepEqual([batch.ok, batch.engine, batch.reason], [true, 'wasm', 'scratch-budget-exceeded']);
  assert.deepEqual(calls, [1]);
  assert.deepEqual(batch.results.map(r => r.verified), [false, true]);
});

test('187 non-finite optional numeric metadata is absent, distinct from a valid zero', () => {
  const { run, sent } = fixture(5);
  run([{}, { selfReg: 0 }, { selfReg: 2 }, { selfReg: NaN }, { selfReg: Infinity }]);
  assert.deepEqual(sent, [255, 0, 2, 255, 255]);
});

test('187 a runtime trap retires the cached engine; allocation refusal does not', t => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, '__HEX_ENGINE_WASM_MODULE__');
  t.after(() => {
    resetHexEngineForTest();
    if (saved) Object.defineProperty(globalThis, '__HEX_ENGINE_WASM_MODULE__', saved);
    else delete globalThis.__HEX_ENGINE_WASM_MODULE__;
  });
  // Exercise real cache ownership with the versioned module, not an empty ABI.
  resetHexEngineForTest();
  globalThis.__HEX_ENGINE_WASM_MODULE__ = new WebAssembly.Module(Buffer.from(HEX_ENGINE_WASM_BASE64, 'base64'));
  assert.equal(getHexEngineExports({ _engine: 'wasm' }).hex_engine_version(), 0x00010000);
  fixture('oom').run([{}]);
  assert.equal(getHexEngineStatus().ready, true);
  // Exercise a trap on the cached memory itself. An independently
  // injected verifier owns different memory and must leave this one live.
  const shared = getHexEngineExports({ _engine: 'wasm' });
  const wasmExports = { ...shared, hex_verify_field_access_batch() { throw new WebAssembly.RuntimeError('trap'); } };
  const batch = verifyFieldAccessBatch([{}], null, null, { wasmExports, engine: 'wasm' });
  assert.equal(batch.detail, 'wasm-exception');
  assert.equal(getHexEngineStatus().ready, false);
});

test('187 the first incomplete worker report is visible even when a prefix is usable', () => {
  for (const count of [0, 1, 2]) {
    const result = fixture(count).run(empty(3));
    assert.equal(result.detail, 'partial-processed');
    assert.deepEqual(result.results.map(r => r.engine), [0, 1, 2].map(i => i < count ? 'wasm' : 'none'));
  }
});

test('188 failed batches include an explicit diagnostic rather than a silent success', () => {
  for (const [worker, detail] of [['oom', 'scratch-oom'], [new Error('worker failed'), 'wasm-exception']]) {
    const batch = fixture(worker).run(empty(3));
    assert.deepEqual([batch.ok, batch.engine, batch.detail], [false, 'none', detail]);
    assert.equal(batch.results.length, 3);
  }
});

test('188 a partially returned batch labels the unprocessed suffix and keeps row order', () => {
  const batch = fixture(1).run(empty(3));
  // Batch 8 called this partial-batch, batch 7 used partial-processed.
  assert.ok(['partial-batch', 'partial-processed'].includes(batch.detail));
  assert.deepEqual(batch.results.map(r => [r.verified, r.reason]), [
    [true, null], [false, 'wasm-unavailable'], [false, 'wasm-unavailable'],
  ]);
});

test('consumer: usable, empty, mixed and failed batches retain every original row and diagnostic', async () => {
  for (const [count, processed] of [[0, 0], [3, 3], [3, 1], [3, 0]]) {
    const { run, options, calls } = fixture(processed);
    const batch = run(empty(count));
    const usable = !count || processed > 0;
    assert.deepEqual([batch.ok, batch.engine], [usable, usable ? 'wasm' : 'none']);
    assert.equal(batch.detail, processed === count ? null : 'partial-processed');
    assert.equal(batch.reason, usable ? null : 'wasm-unavailable');
    assert.deepEqual(calls, count ? [count] : []);
    const candidates = Array.from({ length: count }, (_, i) => ({ offset: i, mode: 'getter', bytes: new Uint8Array() }));
    const consumer = await verifyFieldAccessesBatch(candidates, options);
    assert.equal(consumer.failClosed, !usable);
    assert.deepEqual([consumer.verifiedCount, consumer.unverifiedCount], [processed, count - processed]);
    assert.equal(consumer.results.length, count);
    assert.equal(consumer.byCandidate.length, count);
    for (let i = 0; i < count; i++) {
      assert.equal(consumer.byCandidate[i].candidate, candidates[i]);
      assert.equal(consumer.byCandidate[i].getter, consumer.results[i]);
      assert.equal(consumer.byCandidate[i].verified, i < processed);
      assert.equal(consumer.results[i].verified, i < processed);
    }
  }
});

test('#10194 ERR-R10-001: a trapped engine receives neither cleanup nor subsequent chunks', () => {
  const { options, calls, run } = fixture(new WebAssembly.RuntimeError('trap'));
  const ex = options.wasmExports;
  ex.memory.buffer = new ArrayBuffer(2 * 1024 * 1024);
  let resets = 0;
  const reset = ex.hex_engine_scratch_reset;
  ex.hex_engine_scratch_reset = () => { resets++; reset(); };
  const task = { bytes:new Uint8Array(700 * 1024) };
  const result = run([task, task, task]);
  assert.deepEqual(calls, [1]);
  assert.equal(resets, 1);
  assert.equal(result.reason, 'wasm-exception');
  assert.deepEqual(result.results.map(r => r.engine), ['none', 'none', 'none']);
});

test('REG-WASM-TRAP-STACK-CLEANUP: stack exhaustion inside the field verifier retires the engine', () => {
  // V8 and JavaScriptCore report it as a RangeError. It used to be taken for
  // an ordinary JS error: scratch was reset on the corrupt instance and the
  // next chunks were sent to it as well.
  const { options, calls, run } = fixture(new RangeError('Maximum call stack size exceeded'));
  const ex = options.wasmExports;
  ex.memory.buffer = new ArrayBuffer(2 * 1024 * 1024);
  let resets = 0;
  const reset = ex.hex_engine_scratch_reset;
  ex.hex_engine_scratch_reset = () => { resets++; reset(); };
  const task = { bytes:new Uint8Array(700 * 1024) };
  const result = run([task, task, task]);
  assert.deepEqual(calls, [1]);
  assert.equal(resets, 1);
  assert.deepEqual(result.results.map(r => r.engine), ['none', 'none', 'none']);
});

test('REG-WASM-FIELD-OWNER: delayed field-verifier reports cannot retire the replacement', async t => {
  const { isRetiredEngine } = await import('../js/core/wasm-scratch.js');
  const { invalidateHexEngineInstanceOnTrap } = await import('../js/core/hex-engine-wasm.js');
  const { recordFallback, getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  resetHexEngineForTest();
  t.after(resetHexEngineForTest);
  const first = getHexEngineExports({ _engine: 'wasm' });
  const trap = new WebAssembly.RuntimeError('field verifier');
  let replacement;
  const wasmExports = { ...first, hex_verify_field_access_batch() {
    invalidateHexEngineInstanceOnTrap();
    replacement = getHexEngineExports({ _engine: 'wasm' });
    throw trap;
  } };
  const batch = verifyFieldAccessBatch([{}], null, null, { wasmExports, engine: 'wasm' });
  assert.equal(batch.detail, 'wasm-exception');
  assert.ok(replacement && replacement !== first);
  recordFallback('test:delayed_field', trap);
  assert.equal(getFallbackCount('test:delayed_field'), 1);
  assert.equal(isRetiredEngine(replacement), false);
  assert.ok(getHexEngineExports({ _engine: 'wasm' }) === replacement);
  recordFallback('test:independent_trap', new WebAssembly.RuntimeError('new trap'));
  assert.equal(isRetiredEngine(replacement), true, 'a distinct failure on the replacement still retires it');
});

test('REG-WASM-FIELD-OWNER: an injected verifier only retires its own memory', async t => {
  const { isRetiredEngine } = await import('../js/core/wasm-scratch.js');
  resetHexEngineForTest();
  t.after(resetHexEngineForTest);
  const shared = getHexEngineExports({ _engine: 'wasm' });
  const { options, run, calls } = fixture(new WebAssembly.RuntimeError('independent'));
  assert.equal(run([{}]).detail, 'wasm-exception');
  assert.equal(isRetiredEngine(options.wasmExports), true);
  assert.equal(run([{}]).engine, 'none');
  assert.deepEqual(calls, [1]);
  assert.ok(getHexEngineExports({ _engine: 'wasm' }) === shared);
});

test('REG-WASM-FIELD-OWNER: a scratch teardown trap blocks the next field chunk', () => {
  const { options, calls, run } = fixture(1);
  const ex = options.wasmExports;
  ex.memory.buffer = new ArrayBuffer(2 * 1024 * 1024);
  let resets = 0;
  ex.hex_engine_scratch_reset = () => {
    if (++resets === 2) throw new WebAssembly.RuntimeError('teardown');
  };
  const task = { bytes: new Uint8Array(700 * 1024) };
  const batch = run([task, task]);
  assert.deepEqual(calls, [1]);
  assert.equal(resets, 2);
  assert.deepEqual(batch.results.map(r => r.engine), ['wasm', 'none']);
});

test('REG-WASM-VERIFIER-ABI: a trapping ABI probe retires its memory before a second batch', async t => {
  const { isRetiredEngine } = await import('../js/core/wasm-scratch.js');
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  resetHexEngineForTest();
  t.after(resetHexEngineForTest);
  const shared = getHexEngineExports({ _engine: 'wasm' });
  const before = getFallbackCount('field_access_verifier:init_error');
  let calls = 0;
  const wasmExports = { ...shared, hex_field_verifier_abi_version() {
    ++calls;
    throw new WebAssembly.RuntimeError('ABI query trap');
  } };
  const run = () => verifyFieldAccessBatch([{}], null, null, { wasmExports, engine: 'wasm' });
  const first = run();
  assert.equal(first.detail, 'init-error');
  assert.equal(first.engine, 'none');
  assert.equal(calls, 1);
  const second = run();
  assert.equal(second.engine, 'none');
  assert.equal(second.detail, 'exports-missing');
  assert.equal(calls, 1);
  assert.equal(getFallbackCount('field_access_verifier:init_error'), before + 1);
  assert.equal(isRetiredEngine(wasmExports), true);
  assert.equal(isRetiredEngine(shared), true);
  assert.equal(getHexEngineStatus().ready, false);
  const replacement = getHexEngineExports({ _engine: 'wasm' });
  assert.ok(replacement && replacement !== shared);
});

test('REG-WASM-VERIFIER-MEMORY: a fresh getter wrapper over retired memory never probes or runs', async t => {
  const { invalidateHexEngineInstanceOnTrap } = await import('../js/core/hex-engine-wasm.js');
  resetHexEngineForTest();
  t.after(resetHexEngineForTest);
  const shared = getHexEngineExports({ _engine: 'wasm' });
  const memory = shared.memory;
  invalidateHexEngineInstanceOnTrap();
  const { options, calls, run } = fixture(1);
  let getters = 0, probes = 0;
  Object.defineProperty(options.wasmExports, 'memory', { get() { ++getters; return memory; } });
  options.wasmExports.hex_field_verifier_abi_version = () => { ++probes; return 1; };
  const batch = run([{}]);
  assert.equal(batch.detail, 'exports-missing');
  assert.equal(batch.engine, 'none');
  assert.equal(getters, 1);
  assert.equal(probes, 0);
  assert.deepEqual(calls, []);
});

test('REG-WASM-VERIFIER-MEMORY: a live getter is resolved once across ABI, batch and output reads', () => {
  const { options, run, calls } = fixture(1);
  const memory = options.wasmExports.memory;
  let getters = 0;
  Object.defineProperty(options.wasmExports, 'memory', { get() {
    if (++getters > 1) throw new Error('memory read twice');
    return memory;
  } });
  assert.equal(run([{}]).engine, 'wasm');
  assert.deepEqual(calls, [1]);
  assert.equal(getters, 1);
});

test('REG-WASM-VERIFIER-MEMORY: a throwing memory getter cannot be re-read during trap handling', () => {
  const { options, run, calls } = fixture(1);
  let getters = 0;
  Object.defineProperty(options.wasmExports, 'memory', { get() {
    ++getters;
    throw new WebAssembly.RuntimeError('unavailable memory');
  } });
  assert.equal(run([{}]).engine, 'none');
  assert.deepEqual(calls, []);
  assert.equal(getters, 1);
});

test('REG-WASM-VERIFIER-MEMORY: an ABI trap retires the single resolved getter value', async () => {
  const { isRetiredEngine } = await import('../js/core/wasm-scratch.js');
  const { options, run, calls } = fixture(1);
  const memory = options.wasmExports.memory;
  let getters = 0;
  Object.defineProperty(options.wasmExports, 'memory', { get() {
    if (++getters > 1) throw new Error('stale getter');
    return memory;
  } });
  options.wasmExports.hex_field_verifier_abi_version = () => { throw new WebAssembly.RuntimeError('ABI trap'); };
  assert.equal(run([{}]).detail, 'init-error');
  assert.ok(isRetiredEngine({ memory }));
  assert.equal(run([{}]).detail, 'exports-missing');
  assert.equal(getters, 1);
  assert.deepEqual(calls, []);
});

test('REG-WASM-VERIFIER-MEMORY: retirement during allocation blocks batch, writes and cleanup', async () => {
  const { retireEngine } = await import('../js/core/wasm-scratch.js');
  const { options, run, calls } = fixture(1);
  const ex = options.wasmExports;
  const memory = ex.memory;
  Object.defineProperty(ex, 'memory', { get() { return memory; } });
  const alloc = ex.hex_engine_scratch_alloc;
  let resets = 0, allocations = 0;
  ex.hex_engine_scratch_reset = () => { ++resets; };
  ex.hex_engine_scratch_alloc = n => {
    ++allocations;
    retireEngine({ memory });
    return alloc(n);
  };
  assert.equal(run([{ bytes: Uint8Array.of(0xaa) }]).engine, 'none');
  assert.equal(allocations, 1);
  assert.equal(new Uint8Array(memory.buffer)[8], 0);
  assert.deepEqual(calls, []);
  assert.equal(resets, 1);
});

test('REG-WASM-ABI-LOOKUP: a getter retiring verifier memory cannot hand out a callable ABI probe', async t => {
  const { invalidateHexEngineInstanceOnTrap } = await import('../js/core/hex-engine-wasm.js');
  resetHexEngineForTest();
  t.after(resetHexEngineForTest);
  const memory = getHexEngineExports({ _engine: 'wasm' }).memory;
  let reads = 0, lookups = 0, calls = 0, allocations = 0, resets = 0;
  const wasmExports = {
    get memory() { ++reads; return memory; },
    get hex_field_verifier_abi_version() {
      ++lookups;
      invalidateHexEngineInstanceOnTrap();
      return () => { ++calls; return 1; };
    },
    hex_engine_scratch_alloc() { ++allocations; return 8; },
    hex_engine_scratch_reset() { ++resets; },
    hex_verify_field_access_batch() { ++calls; return 1; },
  };
  const result = verifyFieldAccessBatch([{ bytes: new Uint8Array(4) }], null, null,
    { autoWasm: true, _engine: 'wasm', wasmExports });
  assert.equal(calls, 0);
  assert.deepEqual([reads, lookups, allocations, resets], [1, 1, 0, 0]);
  assert.equal(result.detail, 'exports-missing');
});
