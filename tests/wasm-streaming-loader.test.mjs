import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  preloadHexEngineWasm,
  getHexEngineExports,
  getHexEngineWasmModule,
  getHexEngineStatus,
  resetHexEngineForTest,
} from '../js/core/hex-engine-wasm.js';

const wasmBytes = fs.readFileSync(new URL('../wasm/hex_engine.wasm', import.meta.url));
const buildWasmSrc = fs.readFileSync(new URL('../scripts/build-wasm.mjs', import.meta.url), 'utf8');
const indexHtml = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');

test('streaming preload is opt-in and does not duplicate the embedded startup load', () => {
  assert.match(buildWasmSrc, /export async function preloadHexEngineWasm\(/);
  assert.doesNotMatch(indexHtml, /<link\b[^>]*\bpreload\b[^>]*hex_engine\.wasm/i);
  const app = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(app, /void initHexEngineWasmAsync\(\);/);
});

test('preloadHexEngineWasm gracefully falls back to embedded base64 in Node / offline and shares singleton', async () => {
  resetHexEngineForTest();
  const ex = await preloadHexEngineWasm('./wasm/hex_engine.wasm');
  assert.ok(ex && ex.memory instanceof WebAssembly.Memory && typeof ex.hex_engine_scratch_alloc === 'function');
  assert.equal(getHexEngineExports(), ex, 'sync getHexEngineExports must return the cached singleton');
  assert.ok(getHexEngineWasmModule() instanceof WebAssembly.Module);
  const st = getHexEngineStatus();
  assert.equal(st.ready, true);
  assert.equal(st.failed, false);
});

test('preloadHexEngineWasm uses WebAssembly.instantiateStreaming in browser HTTP environment', async () => {
  resetHexEngineForTest();
  const origFetch = globalThis.fetch;
  const origLocation = globalThis.location;
  const origStream = WebAssembly.instantiateStreaming;

  let fetchCalls = 0;
  let streamCalls = 0;
  try {
    Object.defineProperty(globalThis, 'location', {
      value: { protocol: 'https:' },
      configurable: true,
      writable: true,
    });
    globalThis.fetch = async (url) => {
      fetchCalls++;
      assert.equal(url, './wasm/hex_engine.wasm');
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength),
      };
    };
    WebAssembly.instantiateStreaming = async (respPromise, imports) => {
      streamCalls++;
      const resp = await respPromise;
      const buf = await resp.arrayBuffer();
      return WebAssembly.instantiate(buf, imports);
    };

    const [ex1, ex2] = await Promise.all([
      preloadHexEngineWasm('./wasm/hex_engine.wasm'),
      preloadHexEngineWasm('./wasm/hex_engine.wasm'),
    ]);
    assert.ok(ex1 && ex1 === ex2, 'concurrent preload calls must share one promise/instance');
    assert.equal(fetchCalls, 1);
    assert.equal(streamCalls, 1);
    assert.equal(getHexEngineExports(), ex1);
    assert.equal(getHexEngineStatus().source, 'streaming-fetch');
  } finally {
    globalThis.fetch = origFetch;
    if (origLocation === undefined) delete globalThis.location;
    else Object.defineProperty(globalThis, 'location', { value: origLocation, configurable: true, writable: true });
    WebAssembly.instantiateStreaming = origStream;
    resetHexEngineForTest();
  }
});

test('preloadHexEngineWasm falls back cleanly to embedded base64 when streaming fetch fails (404 / offline)', async () => {
  resetHexEngineForTest();
  const origFetch = globalThis.fetch;
  const origLocation = globalThis.location;
  try {
    Object.defineProperty(globalThis, 'location', {
      value: { protocol: 'https:' },
      configurable: true,
      writable: true,
    });
    globalThis.fetch = async () => ({ ok: false, status: 404 });

    const ex = await preloadHexEngineWasm('./wasm/hex_engine.wasm');
    assert.ok(ex && ex.memory instanceof WebAssembly.Memory && typeof ex.hex_engine_scratch_alloc === 'function');
    assert.equal(getHexEngineExports(), ex);
    const st = getHexEngineStatus();
    assert.equal(st.ready, true);
    assert.equal(st.failed, false);
  } finally {
    globalThis.fetch = origFetch;
    if (origLocation === undefined) delete globalThis.location;
    else Object.defineProperty(globalThis, 'location', { value: origLocation, configurable: true, writable: true });
    resetHexEngineForTest();
  }
});

test('preloadHexEngineWasm respects _engine=js opt-out', async () => {
  resetHexEngineForTest();
  const ex = await preloadHexEngineWasm('./wasm/hex_engine.wasm', { _engine: 'js' });
  assert.equal(ex, null);
  assert.equal(getHexEngineStatus().ready, false);
});
