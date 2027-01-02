// PR #9993 B4/5/7/8. Execute the real generator rather than the train's
// possibly older wrapper. Only the telemetry import is rebased for data:.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { renderHexEngineLoader } from '../scripts/build-wasm.mjs';
import { recordFallback } from '../js/core/wasm-telemetry.js';

// wasm-as: (module (memory (export "memory") 1)
//   (func (export "hex_engine_version") (result i32) (i32.const 65536))
//   (func (export "hex_engine_init") (result i32) (i32.const 0)))
const good = 'AGFzbQEAAAABBQFgAAF/AwMCAAAFAwEAAQcxAwZtZW1vcnkCABJoZXhfZW5naW5lX3ZlcnNpb24AAA9oZXhfZW5naW5lX2luaXQAAQoNAgYAQYCABAsEAEEACw==';
// Same memory/version, legacy (func (export "hex_runtime_init") (nop)).
const legacy = 'AGFzbQEAAAABCAJgAAF/YAAAAwMCAAEFAwEAAQcyAwZtZW1vcnkCABJoZXhfZW5naW5lX3ZlcnNpb24AABBoZXhfcnVudGltZV9pbml0AAEKDAIGAEGAgAQLAwABCw==';
const telemetry = new URL('../js/core/wasm-telemetry.js', import.meta.url).href;
const loader = renderHexEngineLoader(good).replace("'./wasm-telemetry.js'", JSON.stringify(telemetry));
const engine = await import('data:text/javascript;base64,' + Buffer.from(loader).toString('base64'));
const moduleOf = b64 => new WebAssembly.Module(Buffer.from(b64, 'base64'));
const injected = '__HEX_ENGINE_WASM_MODULE__';
const bytesKey = '__HEX_ENGINE_WASM_BYTES__';
const saved = [injected, bytesKey, 'location', 'fetch'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
const wasm = { _engine: 'wasm' };

test('REG-WASM-PROFILE: the loader publishes the fixture’s one-page initial memory', () => {
  assert.equal(engine.HEX_ENGINE_INITIAL_MEMORY_BYTES, 65536);
});

afterEach(() => {
  engine.resetHexEngineForTest();
  for (const [key, desc] of saved) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete globalThis[key];
  }
});

function response(fetch) {
  Object.defineProperty(globalThis, 'location', { value: { protocol: 'https:' }, configurable: true });
  globalThis.fetch = fetch;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function assertIdle(expectedBytes = engine.HEX_ENGINE_INITIAL_MEMORY_BYTES) {
  assert.ok(engine.getHexEngineWasmModule() === null);
  // #10308, #10312: package bytes and verified recovery modules
  // retain layout evidence. Opaque injections do not.
  assert.equal(engine.getHexEngineInitialMemoryBytes(), expectedBytes);
  assert.deepEqual(engine.getHexEngineStatus(), {
    ready: false, failed: false, source: null, error: null, bulkMemorySupported: true,
  });
}

function invalid(key) {
  const bytes = Buffer.from(good, 'base64');
  if (key === 'status') bytes[bytes.length - 2] = 7; // i32.const 7
  else if (key === 'version') bytes[bytes.length - 9] = 0x81; // i32.const 65537
  else bytes[bytes.indexOf(key)] = 95; // same-length renamed export
  return new WebAssembly.Module(bytes);
}

for (const [kind, reason] of [
  ['memory', /memory/i],
  ['hex_engine_version', /hex_engine_version/],
  ['version', /version mismatch/i],
  ['hex_engine_init', /hex_engine_init/],
  ['status', /status 7/],
]) {
  test('refuses ' + kind + ' without publication; corrected module succeeds on retry', async () => {
    globalThis[injected] = invalid(kind);
    assert.equal(engine.getHexEngineExports(wasm), null);
    assert.equal(engine.getHexEngineStatus().source, null);
    assert.ok(engine.getHexEngineWasmModule() === null);
    assert.equal(engine.getHexEngineStatus().failed, true);
    assert.match(engine.getHexEngineLastError().message, reason);
    assert.equal(await engine.initHexEngineWasmAsync(wasm), null);
    assert.ok(engine.getHexEngineWasmModule() === null);
    globalThis[injected] = moduleOf(good);
    const ex = await engine.initHexEngineWasmAsync(wasm);
    assert.equal(ex.hex_engine_version(), 65536);
    assert.equal(engine.getHexEngineExports(wasm), ex);
    assert.ok(engine.getHexEngineWasmModule() === globalThis[injected]);
    assert.deepEqual(engine.getHexEngineStatus(), {
      ready: true, failed: false, source: 'injected-module', error: null, bulkMemorySupported: true,
    });
  });
}

test('legacy void init remains supported; every trap clears status and memory ownership', () => {
  globalThis[bytesKey] = Buffer.from(legacy, 'base64');
  const first = engine.getHexEngineExports(wasm);
  assert.equal(typeof first.hex_runtime_init, 'function');
  assert.equal(engine.getHexEngineStatus().source, 'injected-bytes');
  recordFallback('test:exception', new WebAssembly.RuntimeError('trap'));
  assertIdle();
  assert.notEqual(engine.getHexEngineExports(wasm).memory, first.memory);
  engine.recoverHexEngineAfterTrap();
  globalThis[injected] = invalid('status');
  assert.equal(engine.getHexEngineExports(wasm), null);
  assert.ok(engine.getHexEngineLastError());
  engine.recoverHexEngineAfterTrap();
  assertIdle(null);
});

test('#10312 initial memory belongs to the successful module, not its grown memory or previous instance', () => {
  const bytes = Buffer.from(good, 'base64');
  // Change only the tiny test module's initial memory from 1 to 2 pages.
  const memorySection = bytes.indexOf(Buffer.from([5, 3, 1, 0, 1]));
  assert.notEqual(memorySection, -1);
  bytes[memorySection + 4] = 2;
  globalThis[bytesKey] = bytes;
  assert.equal(engine.getHexEngineInitialMemoryBytes(), null);
  const first = engine.getHexEngineExports(wasm);
  assert.equal(engine.getHexEngineInitialMemoryBytes(), 2 * 65536);
  first.memory.grow(1);
  assert.equal(engine.getHexEngineInitialMemoryBytes(), 2 * 65536);
  engine.resetHexEngineForTest();
  assert.equal(engine.getHexEngineInitialMemoryBytes(), null);
  globalThis[bytesKey] = Buffer.from(good, 'base64');
  assert.ok(engine.getHexEngineExports(wasm));
  assert.equal(engine.getHexEngineInitialMemoryBytes(), 65536);
  engine.resetHexEngineForTest();
  delete globalThis[bytesKey];
  globalThis[injected] = moduleOf(good);
  assert.ok(engine.getHexEngineExports(wasm));
  assert.equal(engine.getHexEngineInitialMemoryBytes(), null);
});

test('404 fallback stays single-flight through instantiate, including a late async caller', async t => {
  const gate = deferred(), entered = deferred();
  let fetches = 0, instances = 0;
  response(async () => { fetches++; return { ok: false, status: 404 }; });
  const original = WebAssembly.instantiate;
  t.mock.method(WebAssembly, 'instantiate', async (...args) => {
    instances++;
    entered.resolve();
    await gate.promise;
    return original(...args);
  });
  const first = engine.preloadHexEngineWasm('./engine.wasm', wasm);
  assert.equal(await Promise.race([entered.promise.then(() => true), first.then(() => false)]), true);
  const late = engine.initHexEngineWasmAsync(wasm);
  const again = engine.preloadHexEngineWasm('./engine.wasm', wasm);
  gate.resolve();
  const results = await Promise.all([first, late, again]);
  assert.equal(fetches, 1);
  assert.equal(instances, 1);
  assert.ok(results[0]?.memory instanceof WebAssembly.Memory);
  assert.ok(results.every(ex => ex === results[0]));
  assert.equal(engine.getHexEngineStatus().source, 'inline-base64');
});

test('compile is not publication: no source or module until initialization succeeds', async t => {
  const gate = deferred(), entered = deferred();
  const original = WebAssembly.instantiate;
  t.mock.method(WebAssembly, 'instantiate', async (...args) => {
    entered.resolve();
    await gate.promise;
    return original(...args);
  });
  const pending = engine.initHexEngineWasmAsync(wasm);
  assert.equal(await Promise.race([entered.promise.then(() => true), pending.then(() => false)]), true);
  assertIdle();
  gate.resolve();
  assert.ok((await pending).memory instanceof WebAssembly.Memory);
  assert.equal(engine.getHexEngineStatus().source, 'inline-base64');
});

test('a late compile rejection cannot poison a synchronous success or replace its source', async t => {
  const gate = deferred();
  t.mock.method(WebAssembly, 'compile', () => gate.promise);
  const pending = engine.initHexEngineWasmAsync(wasm);
  globalThis[injected] = moduleOf(good);
  const sync = engine.getHexEngineExports(wasm);
  gate.reject(new Error('late failure'));
  assert.ok(sync?.memory instanceof WebAssembly.Memory);
  assert.equal(await pending, sync);
  assert.ok(engine.getHexEngineWasmModule() === globalThis[injected]);
  assert.equal(engine.getHexEngineStatus().source, 'injected-module');
  assert.equal(engine.getHexEngineStatus().failed, false);
  assert.equal(engine.getHexEngineLastError(), null);
});

test('stale fetch cannot instantiate or replace a later generation', async t => {
  const gate = deferred();
  response(() => gate.promise);
  const stream = t.mock.method(WebAssembly, 'instantiateStreaming', async () => {
    throw new Error('stale stream should not run');
  });
  const stale = engine.preloadHexEngineWasm('./engine.wasm', wasm);
  engine.recoverHexEngineAfterTrap();
  const fresh = await engine.initHexEngineWasmAsync(wasm);
  gate.resolve({ ok: true });
  assert.equal(await stale, null);
  assert.equal(stream.mock.callCount(), 0);
  assert.equal(engine.getHexEngineExports(wasm), fresh);
  assert.equal(engine.getHexEngineStatus().source, 'inline-base64');
});

test('incompatible streaming result falls back to embedded bytes within the same flight', async t => {
  response(async () => ({ ok: true }));
  const module = invalid('status');
  const stream = t.mock.method(WebAssembly, 'instantiateStreaming', async () => ({
    module, instance: new WebAssembly.Instance(module, {}),
  }));
  const [ex, joined] = await Promise.all([
    engine.preloadHexEngineWasm('./engine.wasm', wasm), engine.initHexEngineWasmAsync(wasm),
  ]);
  assert.equal(stream.mock.callCount(), 1);
  assert.ok(ex?.memory instanceof WebAssembly.Memory);
  assert.equal(joined, ex);
  assert.ok(engine.getHexEngineWasmModule() !== module);
  assert.equal(engine.getHexEngineStatus().source, 'inline-base64');
  assert.equal(engine.getHexEngineStatus().error, null);
});

test('a late streaming failure joins a synchronous winner without a second instantiate', async t => {
  const gate = deferred(), entered = deferred();
  response(async () => ({ ok: true }));
  t.mock.method(WebAssembly, 'instantiateStreaming', () => {
    entered.resolve();
    return gate.promise;
  });
  const instantiate = t.mock.method(WebAssembly, 'instantiate');
  const pending = engine.preloadHexEngineWasm('./engine.wasm', wasm);
  assert.equal(await Promise.race([entered.promise.then(() => true), pending.then(() => false)]), true);
  const sync = engine.getHexEngineExports(wasm);
  gate.reject(new Error('late stream failure'));
  assert.ok(sync?.memory instanceof WebAssembly.Memory);
  assert.equal(await pending, sync);
  assert.equal(instantiate.mock.callCount(), 0);
  assert.equal(engine.getHexEngineStatus().source, 'inline-base64');
  assert.equal(engine.getHexEngineStatus().failed, false);
});

test('a failed sync attempt cannot mask a later valid result from the pending compilation', async t => {
  const gate = deferred();
  t.mock.method(WebAssembly, 'compile', () => gate.promise);
  const pending = engine.initHexEngineWasmAsync(wasm);
  globalThis[injected] = invalid('version');
  assert.equal(engine.getHexEngineExports(wasm), null);
  assert.equal(engine.getHexEngineStatus().failed, true);
  const mod = moduleOf(good);
  gate.resolve(mod);
  const ex = await pending;
  assert.ok(ex.memory instanceof WebAssembly.Memory);
  assert.ok(engine.getHexEngineWasmModule() === mod);
  assert.equal(engine.getHexEngineExports(wasm), ex);
  assert.equal(engine.getHexEngineStatus().source, 'inline-base64');
  assert.equal(engine.getHexEngineStatus().failed, false);
  assert.equal(engine.getHexEngineLastError(), null);
});

test('REG-WASM-INIT: sync and async ABI failures count once per attempt and retain the error', async () => {
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const before = getFallbackCount('hex_engine_init:loader_failed');
  globalThis[injected] = invalid('status');
  assert.equal(engine.getHexEngineExports(wasm), null);
  assert.equal(engine.getHexEngineExports(wasm), null);
  assert.equal(await engine.initHexEngineWasmAsync(wasm), null);
  assert.match(engine.getHexEngineLastError().message, /status 7/);
  assert.equal(getFallbackCount('hex_engine_init:loader_failed'), before + 2);
});

test('REG-WASM-INIT: probe exceptions are observable and opt-out never probes', t => {
  const { mock } = t.mock.method(WebAssembly, 'validate', () => { throw new Error('probe denied'); });
  assert.equal(engine.getHexEngineExports({ _engine: 'js' }), null);
  assert.equal(mock.callCount(), 0);
  assert.equal(engine.getHexEngineExports(wasm), null);
  assert.equal(engine.getHexEngineStatus().failed, true);
  assert.match(engine.getHexEngineLastError().message, /probe denied/);
  assert.equal(mock.callCount(), 1);
});

test('REG-WASM-INIT: stream rejection is counted even when embedded fallback succeeds', async () => {
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const before = getFallbackCount('hex_engine_init:stream_failed');
  response(async () => ({ ok: false, status: 404 }));
  assert.ok(await engine.preloadHexEngineWasm('./engine.wasm', wasm));
  assert.equal(getFallbackCount('hex_engine_init:stream_failed'), before + 1);
  assert.equal(engine.getHexEngineLastError(), null);
});

test('REG-WASM-INIT: failed stream and embedded init retain both causes until retry', async () => {
  response(async () => ({ ok: false, status: 503 }));
  globalThis[injected] = invalid('status');
  assert.equal(await engine.preloadHexEngineWasm('./engine.wasm', wasm), null);
  const error = engine.getHexEngineLastError();
  assert.match(error.message, /status 7/);
  assert.equal(error.streamError?.message, 'HTTP 503');
  globalThis[injected] = moduleOf(good);
  assert.ok(await engine.initHexEngineWasmAsync(wasm));
  assert.equal(engine.getHexEngineLastError(), null);
});
