import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  HEX_ENGINE_WASM_BASE64,
  getHexEngineExports,
  initHexEngineWasmAsync,
  getHexEngineWasmModule,
  getHexEngineLastError,
  getHexEngineStatus,
  resetHexEngineForTest,
} from '../js/core/hex-engine-wasm.js';
import {
  initHexEngineWasmAsync as bridgeInitAsync,
  getHexEngineLastError as bridgeGetLastError,
  getHexEngineStatus as bridgeGetStatus,
} from '../js/core/hex-engine-bridge.js';

afterEach(() => {
  delete globalThis.__HEX_ENGINE_WASM_BYTES__;
  delete globalThis.__HEX_ENGINE_WASM_MODULE__;
  resetHexEngineForTest();
});

describe('hex-engine-wasm async init, error caching, and injection', () => {
  it('initializes asynchronously and matches synchronous exports', async () => {
    resetHexEngineForTest();
    assert.equal(getHexEngineStatus().ready, false);

    const [a, b] = await Promise.all([
      initHexEngineWasmAsync(),
      bridgeInitAsync(),
    ]);
    assert.ok(a, 'async init must return exports');
    assert.strictEqual(a, b, 'concurrent async init calls must share single-flight promise');
    assert.strictEqual(getHexEngineExports(), a, 'sync getter must reuse async-compiled exports');
    assert.ok(getHexEngineWasmModule() instanceof WebAssembly.Module, 'compiled module must be cached');

    const status = bridgeGetStatus();
    assert.equal(status.ready, true);
    assert.equal(status.failed, false);
    assert.equal(status.error, null);
    assert.equal(bridgeGetLastError(), null);
  });

  it('caches sync compilation failure instead of retrying on every call', () => {
    resetHexEngineForTest();
    const OriginalModule = WebAssembly.Module;
    let calls = 0;
    WebAssembly.Module = function FailingModule() {
      calls += 1;
      throw new RangeError('simulated sync compile failure');
    };
    try {
      assert.equal(getHexEngineExports(), null);
      assert.equal(getHexEngineExports(), null);
      assert.equal(getHexEngineExports(), null);
      assert.equal(calls, 1, 'sync compile must not retry after initial failure');

      const err = getHexEngineLastError();
      assert.equal(err?.name, 'RangeError');
      assert.match(err?.message || '', /simulated sync compile failure/);
      assert.equal(getHexEngineStatus().failed, true);
    } finally {
      WebAssembly.Module = OriginalModule;
    }
  });

  it('supports injected __HEX_ENGINE_WASM_BYTES__ and __HEX_ENGINE_WASM_MODULE__', async () => {
    resetHexEngineForTest();
    const raw = Buffer.from(HEX_ENGINE_WASM_BASE64, 'base64');
    const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    globalThis.__HEX_ENGINE_WASM_BYTES__ = ab;

    const ex = getHexEngineExports();
    assert.ok(ex, 'must instantiate from injected ArrayBuffer');
    assert.equal(getHexEngineStatus().source, 'injected-bytes');

    const mod = getHexEngineWasmModule();
    assert.ok(mod instanceof WebAssembly.Module);

    resetHexEngineForTest();
    delete globalThis.__HEX_ENGINE_WASM_BYTES__;
    globalThis.__HEX_ENGINE_WASM_MODULE__ = mod;

    const ex2 = await initHexEngineWasmAsync();
    assert.ok(ex2, 'must instantiate from injected WebAssembly.Module');
    assert.equal(getHexEngineStatus().source, 'injected-module');
  });

  it('protected-workers.js bootstraps hexEngineWasm into module workers and restores globals on cleanup', async () => {
    const source = await readFile(new URL('../js/userscript/protected-workers.js', import.meta.url), 'utf8');
    assert.match(source, /HEX_ENGINE_WASM_BOOTSTRAP\s*=\s*'__hex_engine_wasm__'/);
    assert.match(source, /PROTECTED_WORKER_ASSETS\.hexEngineWasm/);
    assert.match(source, /globalThis\.__HEX_ENGINE_WASM_BYTES__\s*=\s*hexEngineWasmBytes/);
    assert.match(source, /bootstrapHexEngine\(worker,\s*hexEngineWasmBytes,\s*path\)/);
    assert.match(source, /restoreHexEngineBytes\(\)/);
  });
});
