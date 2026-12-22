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

it('REG-WASM-CLEANUP: distinguish JS exceptions, call traps and reset traps on a real bridge', async () => {
  const { classifyExprWasm } = await import('../js/decompiler/ida-passes-wasm-bridge.js');
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const Native = WebAssembly.Instance;
  for (const phase of ['js', 'call', 'cleanup', 'entry']) {
    resetHexEngineForTest();
    let resets = 0;
    let ex;
    const before = getFallbackCount('ida_passes:scratch_reset');
    try {
      WebAssembly.Instance = function(module, imports) {
        const instance = new Native(module, imports);
        return { exports: { ...instance.exports,
          hex_engine_scratch_reset() {
            resets++;
            if ((phase === 'cleanup' && resets === 2) || phase === 'entry') {
              throw new WebAssembly.RuntimeError('reset trap');
            }
            instance.exports.hex_engine_scratch_reset();
          },
          hex_ida_classify_expr() {
            if (phase === 'js') throw new TypeError('local copy');
            if (phase === 'call') throw new WebAssembly.RuntimeError('call trap');
            return 1;
          },
        } };
      };
      ex = getHexEngineExports();
      assert.ok(ex);
    } finally {
      WebAssembly.Instance = Native;
    }
    const result = classifyExprWasm('x', 1, { _engine:'wasm' });
    if (phase !== 'cleanup') assert.equal(result, null);
    else assert.notEqual(result, null);
    assert.equal(getFallbackCount('ida_passes:scratch_reset') - before, Number(phase === 'cleanup'));
    assert.equal(resets, phase === 'call' || phase === 'entry' ? 1 : 2, 'never re-enter a trapped instance');
    assert.equal(getHexEngineStatus().ready, phase === 'js', phase);
    assert.equal(getHexEngineExports().memory === ex.memory, phase === 'js', phase);
  }
});

it('REG-WASM-CLEANUP: a trap during a scan callback stops the next subchunk', async () => {
  const { wasmCreateArm64ProgramScanSession } = await import('../js/core/hex-engine-bridge.js');
  const { recordBridgeFailure } = await import('../js/core/wasm-scratch.js');
  resetHexEngineForTest();
  const words = new Uint32Array(32769).fill(0xd503201f);
  const options = { rangeStart:0x1000n, totalWords:words.length };
  const session = wasmCreateArm64ProgramScanSession(options);
  assert.ok(session);
  const ex = getHexEngineExports();
  let calls = 0;
  assert.throws(() => session.scanChunk(words, words.length, () => {
    calls++;
    recordBridgeFailure(ex, 'test:trap', new WebAssembly.RuntimeError('call trap'));
  }), /session_disposed/);
  assert.equal(calls, 1);
  const replacement = wasmCreateArm64ProgramScanSession(options);
  assert.ok(replacement);
  replacement.dispose();
  resetHexEngineForTest();
});

it('PR #10134: scan setup batches release scratch on early exits but never after a trap', async () => {
  const { wasmCreateArm64ProgramScanSession } = await import('../js/core/hex-engine-bridge.js');
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const Native = WebAssembly.Instance;
  for (const [name, options] of [
    ['hex_arm64_program_scan_add_func_starts', { functionStarts:[0x1000n] }],
    ['hex_arm64_program_scan_add_entry_kills', { entryKills:new Map([[0x1000n, [0]]]) }],
  ]) {
    for (const phase of ['trap', 'status', 'js', 'reset']) {
      resetHexEngineForTest();
      let resets = 0;
      try {
        WebAssembly.Instance = function(module, imports) {
          const { exports:ex } = new Native(module, imports);
          return { exports:{ ...ex,
            hex_engine_scratch_reset() {
              resets++;
              if (phase === 'reset' && resets === 2) throw new WebAssembly.RuntimeError('cleanup');
              ex.hex_engine_scratch_reset();
            },
            [name]() {
              if (phase === 'trap') throw new WebAssembly.RuntimeError('batch');
              if (phase === 'js') throw new TypeError('copy');
              return phase === 'status' ? 1 : 0;
            },
          } };
        };
        assert.ok(getHexEngineExports());
      } finally {
        WebAssembly.Instance = Native;
      }
      const before = getFallbackCount('program_scan:wasm_exception');
      const session = wasmCreateArm64ProgramScanSession({ rangeStart:0x1000n, totalWords:1, ...options });
      assert.equal(session, null);
      const trapped = phase === 'trap' || phase === 'reset';
      assert.equal(getFallbackCount('program_scan:wasm_exception') - before, Number(trapped));
      assert.equal(resets, phase === 'trap' ? 1 : 2, name + ' ' + phase);
      assert.equal(getHexEngineStatus().ready, !trapped);
    }
  }
  resetHexEngineForTest();
});

it('PR #10139: a value scan never re-enters trapped exports, including during teardown', async () => {
  const { wasmScanArm64Values } = await import('../js/core/hex-engine-bridge.js');
  const Native = WebAssembly.Instance;
  for (const state of [null, new Uint32Array(384)]) {
    const name = state ? 'hex_arm64_value_shapes' : 'hex_arm64_field_accesses';
    for (const phase of ['entry', 'scan', 'cleanup', 'js']) {
      resetHexEngineForTest();
      let resets = 0;
      let ex;
      try {
        WebAssembly.Instance = function(module, imports) {
          const { exports:original } = new Native(module, imports);
          return { exports:{ ...original,
            hex_engine_scratch_reset() {
              ++resets;
              if (phase === 'entry' || (phase === 'cleanup' && resets === 2)) throw new WebAssembly.RuntimeError('reset');
              original.hex_engine_scratch_reset();
            },
            [name]() {
              if (phase === 'scan') throw new WebAssembly.RuntimeError('scan');
              if (phase === 'js') throw new TypeError('conversion');
              return 0;
            },
          } };
        };
        ex = getHexEngineExports();
      } finally {
        WebAssembly.Instance = Native;
      }
      const events = wasmScanArm64Values(new Uint32Array([0xd503201f]), state);
      if (phase === 'cleanup') assert.deepEqual(events, new Int32Array(0));
      else assert.equal(events, null);
      assert.equal(resets, phase === 'entry' || phase === 'scan' ? 1 : 2);
      assert.equal(getHexEngineExports().memory === ex.memory, phase === 'js');
    }
  }
  resetHexEngineForTest();
});

it('PR #10139: Swift and HexSig never reset or reuse a trapped engine', async () => {
  const { swiftResolveVtableLabelsBatch } = await import('../js/core/bridge-swift.js');
  const { hexsigStripArm64LandingPads } = await import('../js/core/bridge-hexsig.js');
  const Native = WebAssembly.Instance;
  for (const [name, run] of [
    ['hex_swift_resolve_vtable_labels_batch', () => swiftResolveVtableLabelsBatch(Array(2049).fill({}))],
    ['hex_hexsig_strip_arm64_landing_pads', () => hexsigStripArm64LandingPads(new Uint8Array(8))],
  ]) {
    for (const phase of ['call', 'cleanup', 'js']) {
      resetHexEngineForTest();
      let resets = 0, calls = 0, ex;
      try {
        WebAssembly.Instance = function(module, imports) {
          const native = new Native(module, imports).exports;
          return { exports: { ...native,
            hex_engine_scratch_reset() {
              if (++resets === 2 && phase === 'cleanup') throw new WebAssembly.RuntimeError('cleanup');
              native.hex_engine_scratch_reset();
            },
            [name]() {
              calls++;
              if (phase === 'js') throw new TypeError('local copy');
              if (phase === 'call') throw new WebAssembly.RuntimeError('body');
              return 0;
            },
          } };
        };
        ex = getHexEngineExports();
        assert.ok(ex);
      } finally {
        WebAssembly.Instance = Native;
      }
      await run();
      assert.equal(calls, 1, name + ' ' + phase);
      assert.equal(resets, phase === 'call' ? 1 : 2, name + ' ' + phase);
      assert.equal(getHexEngineExports().memory === ex.memory, phase === 'js', name + ' ' + phase);
    }
  }
  resetHexEngineForTest();
});
