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

function withMockEngineExports(wrap) {
  resetHexEngineForTest();
  const Native = WebAssembly.Instance;
  try {
    WebAssembly.Instance = function(module, imports) {
      return { exports: wrap(new Native(module, imports).exports) };
    };
    const ex = getHexEngineExports();
    assert.ok(ex);
    return ex;
  } finally {
    WebAssembly.Instance = Native;
  }
}

it('REG-WASM-BRIDGE-RETIREMENT: a failed decode retires the same exports only after a WASM trap', async () => {
  const { wasmDecodeArm64Word } = await import('../js/core/hex-engine-bridge.js');
  const { isRetiredEngine, resetScratchSafe } = await import('../js/core/wasm-scratch.js');
  for (const trap of [true, false]) {
    let resets = 0;
    const ex = withMockEngineExports(native => ({
      ...native,
      hex_engine_scratch_reset() { ++resets; native.hex_engine_scratch_reset(); },
      hex_arm64_decode_word() {
        throw trap ? new WebAssembly.RuntimeError('mock decode failure') : new TypeError('mock host failure');
      },
    }));
    assert.equal(wasmDecodeArm64Word(0xd65f03c0), null);
    assert.equal(isRetiredEngine(ex), trap, 'cleanup must see the same retired exports');
    assert.equal(resetScratchSafe(ex, 'test'), !trap);
    assert.equal(resets, trap ? 0 : 1);
    assert.equal(getHexEngineExports() === ex, !trap);
  }
});

it('REG-WASM-DECOMPILE-CLEANUP: never re-enter trapped exports or mask the primary failure', async () => {
  const { wasmDecompileArm64Function, wasmDecompileX86_64Function } = await import('../js/core/hex-engine-bridge.js');
  const { isRetiredEngine } = await import('../js/core/wasm-scratch.js');
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const userOverlayOpts = { beginner: true };
  for (const [isArm64, domain, run, entry, output] of [
    [true, 'decompile',
      () => wasmDecompileArm64Function({
        words: new Uint32Array([0xd61f0000]), baseAddr: 0x1000n, userOverlayOpts,
        fileBytes: new Uint8Array(16),
        sections: [{ name: '.rodata', address: 0x2000n, size: 16, fileOffset: 0, readOnly: true }],
      }),
      'hex_engine_decompile_arm64', 'hex_engine_decompile_get_text_ptr'],
    [false, 'x86_64_decompile',
      () => wasmDecompileX86_64Function({ bytes: new Uint8Array([0xc3]), userOverlayOpts }),
      'hex_engine_decompile_x86_64', 'hex_x86_64_decomp_get_text_ptr'],
  ]) {
    for (const phase of ['call', 'setup', 'js', 'js-and-cleanup', 'cleanup', 'status', ...(isArm64 ? ['rodata'] : [])]) {
      const name = domain + ' ' + phase;
      const causes = ['wasm_exception', 'js_exception', 'user_ctx_reset', 'clear_rodata_slice', 'wasm_status_3'];
      const before = causes.map(cause => getFallbackCount(domain + ':' + cause));
      let resets = 0, sawBody = 0, sawSet = 0, sawClear = 0, reads = 0;
      const ex = withMockEngineExports(native => ({
        ...native,
        hex_engine_user_ctx_reset() {
          if (++resets === 2 && ['cleanup', 'js-and-cleanup'].includes(phase)) {
            throw new WebAssembly.RuntimeError('mock reset failure');
          }
        },
        hex_engine_user_ctx_set_flags() {
          if (phase === 'setup') throw new WebAssembly.RuntimeError('mock context setup failure');
          return 0;
        },
        hex_engine_decompile_set_rodata_slice() { ++sawSet; },
        hex_engine_decompile_clear_rodata_slice() {
          ++sawClear;
          if (phase === 'rodata') throw new WebAssembly.RuntimeError('mock rodata reset failure');
        },
        [entry]() {
          ++sawBody;
          if (phase === 'call') throw new WebAssembly.RuntimeError('mock decompile failure');
          if (phase === 'js' || phase === 'js-and-cleanup') throw new TypeError('mock host copy failure');
          return phase === 'status' ? 3 : 0;
        },
        [output]() { ++reads; return 0; },
      }));
      const cleanupTrap = phase === 'cleanup' || phase === 'js-and-cleanup';
      const callTrap = phase === 'call' || phase === 'setup';
      assert.equal(run(), null, name);
      assert.equal(sawBody, Number(phase !== 'setup'), name);
      assert.equal(sawSet, Number(isArm64), name);
      assert.equal(resets, callTrap ? 1 : 2, name);
      assert.equal(sawClear, Number(isArm64 && !callTrap && !cleanupTrap), name);
      assert.equal(reads, 0, name);
      const retired = callTrap || cleanupTrap || phase === 'rodata';
      assert.equal(isRetiredEngine(ex), retired, name);
      assert.equal(getHexEngineExports() === ex, !retired, name);
      assert.deepEqual(causes.map((cause, i) => getFallbackCount(domain + ':' + cause) - before[i]), [
        Number(callTrap), Number(phase === 'js' || phase === 'js-and-cleanup'),
        Number(cleanupTrap), Number(phase === 'rodata'), Number(phase === 'status'),
      ], name);
    }
  }
});

const scannerCases = [
  ['abi_scanner', '../js/analysis/wasm-abi-scanner.js', 'inferArm64Abi', 'hex_infer_arm64_abi_v2'],
  ['behavior_classifier', '../js/analysis/wasm-behavior-classifier.js', 'classifyArm64Behavior', 'hex_classify_arm64_behavior'],
  ['const_table_scanner', '../js/analysis/wasm-const-table-scanner.js', 'scanConstTables', 'hex_scan_const_tables'],
  ['jumptable_scanner', '../js/analysis/wasm-jumptable-scanner.js', 'scanArm64JumpTables', 'hex_scan_arm64_jumptables'],
  ['objc_ptr_scanner', '../js/analysis/wasm-objc-swift-scanner.js', 'scanObjcPtrList', 'hex_scan_objc_ptr_list'],
  ['swift5_rel32_scanner', '../js/analysis/wasm-objc-swift-scanner.js', 'scanSwift5Rel32List', 'hex_scan_swift5_rel32_list'],
  ['swift5_fieldmd_scanner', '../js/analysis/wasm-objc-swift-scanner.js', 'scanSwift5FieldMd', 'hex_scan_swift5_fieldmd'],
  ['rmw_scanner', '../js/analysis/wasm-rmw-scanner.js', 'scanArm64RmwFields', 'hex_scan_arm64_rmw_fields'],
  ['vtable_scanner', '../js/analysis/wasm-vtable-scanner.js', 'scanVtables', 'hex_scan_vtables'],
  ['x86_64_rmw_scanner', '../js/analysis/wasm-x86-64-rmw-scanner.js', 'scanX86_64RmwFields', 'hex_scan_x86_64_rmw_fields'],
  ['x86_64_behavior_classifier', '../js/analysis/wasm-x86-64-rmw-scanner.js', 'classifyX86_64Behavior', 'hex_classify_x86_64_behavior'],
];

for (const [domain, path, scanName, exportName] of scannerCases) {
  it(`REG-SCANNER-SCRATCH-LIFECYCLE: ${domain} retires before cleanup and keeps ordinary failure separate`, async () => {
    const scan = (await import(path))[scanName];
    const { getFallbackCount, resetAllTelemetry } = await import('../js/core/wasm-telemetry.js');
    const data = new Uint8Array(16);
    for (const phase of ['call-trap', 'host-and-cleanup', 'entry-trap']) {
      resetHexEngineForTest();
      resetAllTelemetry();
      const events = [];
      let next = 64;
      let resets = 0;
      let v1Calls = 0;
      const ex = {
        memory: new WebAssembly.Memory({ initial: 16 }),
        hex_engine_scratch_alloc(n) {
          const p = next;
          next += Math.ceil(n / 8) * 8;
          return p;
        },
        hex_engine_scratch_reset() {
          resets++;
          events.push('reset');
          next = 64;
          if (phase === 'entry-trap' || (phase === 'host-and-cleanup' && resets === 2)) {
            throw new WebAssembly.RuntimeError('mocked reset failure');
          }
          // If cleanup runs after the primary trap, simulate a second exception.
          if (phase === 'call-trap' && resets > 1) throw new TypeError('unexpected post-trap reset');
        },
        [exportName]() {
          events.push('call');
          if (phase === 'call-trap') throw new WebAssembly.RuntimeError('mocked engine failure');
          throw new TypeError('mocked JS copy failure');
        },
        hex_infer_arm64_abi() {
          v1Calls++;
          return 0;
        },
      };
      const opt = { engine: 'wasm', wasmExports: ex, maxOut: 32, textHi: 0x100000n };
      assert.equal(scan(data, opt).engine, 'js', phase);
      assert.deepEqual(events, phase === 'entry-trap' ? ['reset']
        : phase === 'call-trap' ? ['reset', 'call'] : ['reset', 'call', 'reset'], phase);
      assert.equal(v1Calls, 0, 'never retry ABI v1 using the retired v2 exports');
      const primary = domain === 'abi_scanner' ? 'v2_wasm_exception' : 'wasm_exception';
      assert.equal(getFallbackCount(`${domain}:${primary}`), 1, phase);
      assert.equal(getFallbackCount(`${domain}:scratch_reset`), Number(phase === 'host-and-cleanup'));
      const eventCount = events.length;
      assert.throws(() => scan(data, { ...opt, autoWasm: true }), { code: 'AUTO_WASM_REQUIRED' });
      assert.equal(events.length, eventCount, 'an injected retired engine cannot be used again');
    }
  });
}

it('REG-EMU-SCRATCH-BOUNDS: auditable no-copy admission and aligned length boundary', async () => {
  const { runMiniArm64EmuWasm, EMU_STATE_V1_SIZE } = await import('../js/targets/architecture/arm64/mini-arm64-emu.js');
  const { getFallbackCount, resetAllTelemetry } = await import('../js/core/wasm-telemetry.js');
  resetAllTelemetry();
  const backing = new WebAssembly.Memory({ initial: 1 });
  let memoryReads = 0;
  let runs = 0;
  let capacity = 9;
  const ex = {
    get memory() { memoryReads++; return backing; },
    hex_deobf_scratch_ptr: () => 64,
    hex_deobf_scratch_size: () => EMU_STATE_V1_SIZE + 16 + capacity,
    hex_arm64_emu_init: () => 0,
    hex_arm64_emu_run(statePtr) {
      runs++;
      new DataView(backing.buffer).setUint32(statePtr + 0x114, 1, true);
    },
  };
  // This is only an array-like length fixture, not a large allocation.
  assert.equal(runMiniArm64EmuWasm({ length: 0x7ffffff9 }, { wasmExports: ex }), null);
  assert.equal(runMiniArm64EmuWasm(new Uint8Array(9), { wasmExports: ex }), null, 'alignment consumes the final seven bytes');
  assert.equal(memoryReads, 0, 'oversize input rejected before looking up memory or copying');
  assert.equal(getFallbackCount('EMU_SCRATCH_OOM'), 2);
  capacity = 8;
  assert.ok(runMiniArm64EmuWasm(new Uint8Array(8), { wasmExports: ex }));
  assert.equal(runs, 1, 'an exact aligned fit must still run');
});

it('REG-EMU-SCRATCH-BOUNDS: wasm32 signed pointer round-trips at 2 GiB', async () => {
  const { runMiniArm64EmuWasm, EMU_STATE_V1_SIZE } = await import('../js/targets/architecture/arm64/mini-arm64-emu.js');
  // Only touch one page above 2 GiB; the remaining linear memory is virtually reserved.
  const memory = new WebAssembly.Memory({ initial: 32769, maximum: 32769 });
  const base = 0x80000000;
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const ex = {
    memory,
    hex_deobf_scratch_ptr: () => base | 0,
    hex_deobf_scratch_size: () => EMU_STATE_V1_SIZE + 24,
    hex_arm64_emu_init(statePtr) {
      assert.equal(statePtr, base);
      return 0;
    },
    hex_arm64_emu_run(statePtr, codePtr) {
      assert.equal(statePtr, base);
      assert.equal(codePtr, base + EMU_STATE_V1_SIZE);
      assert.deepEqual(new Uint8Array(memory.buffer, codePtr, 4), bytes);
      const dv = new DataView(memory.buffer);
      dv.setBigUint64(statePtr, 19n, true);
      dv.setUint32(statePtr + 0x114, 1, true);
    },
  };
  assert.equal(runMiniArm64EmuWasm(bytes, { wasmExports: ex })?.x0, 19n);
});

it('REG-SCANNER-SCRATCH-LIFECYCLE: Swift never publishes rows or success telemetry after a reset failure', async () => {
  const bridge = await import('../js/core/bridge-swift.js');
  const { getFallbackCount, getWasmCallCount, resetAllTelemetry } = await import('../js/core/wasm-telemetry.js');
  const native = WebAssembly.Instance;
  const code = new Uint8Array(4);
  for (const [exportName, scan] of [
    ['hex_swift_unwrap_arm64_thunk_batch', () => bridge.swiftUnwrapArm64ThunkBatch(code, [
      {thunkVa: 0x1000n, codeLen: 4, codeOff: 0, mode: 0},
    ])],
    ['hex_swift_resolve_vtable_labels_batch', () => bridge.swiftResolveVtableLabelsBatch([{flags: 0}])],
    ['hex_swift_inspect_metadata_accessor_batch', () => bridge.swiftInspectMetadataAccessorBatch(code, [
      {accessorVa: 0x1000n, codeLen: 4, codeOff: 0},
    ])],
  ]) {
    for (const phase of ['cleanup-host', 'cleanup-trap', 'call-trap']) {
      resetHexEngineForTest();
      resetAllTelemetry();
      let resets = 0;
      let calls = 0;
      try {
        WebAssembly.Instance = function(module, imports) {
          const { exports } = new native(module, imports);
          return { exports: { ...exports,
            hex_engine_scratch_reset() {
              resets++;
              if (resets === 2 && phase === 'cleanup-host') throw new TypeError('mocked reset wrapper error');
              if (resets === 2 && phase === 'cleanup-trap') throw new WebAssembly.RuntimeError('mocked reset trap');
              exports.hex_engine_scratch_reset();
            },
            [exportName]() {
              calls++;
              if (phase === 'call-trap') throw new WebAssembly.RuntimeError('mocked call trap');
              return 0;
            },
          } };
        };
        assert.ok(getHexEngineExports());
      } finally {
        WebAssembly.Instance = native;
      }
      assert.equal(await scan(), null, exportName + ' ' + phase);
      assert.equal(calls, 1);
      assert.equal(resets, phase === 'call-trap' ? 1 : 2);
      assert.equal(getWasmCallCount('swift_metadata'), 0);
      assert.equal(getFallbackCount('swift_metadata:wasm_exception'), Number(phase === 'call-trap'));
      assert.equal(getFallbackCount('swift_metadata:scratch_reset'), Number(phase !== 'call-trap'));
      assert.equal(getHexEngineStatus().ready, phase === 'cleanup-host');
    }
  }
});

it('REG-SCANNER-SCRATCH-LIFECYCLE: scoped scanner bindings must not call raw scratch reset', async () => {
  const sources = new Set([...scannerCases.map(([, path]) => path), '../js/core/bridge-swift.js']);
  for (const path of sources) {
    const source = await readFile(new URL(path, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\bhex_engine_scratch_reset\s*(?:\?\.\s*)?\(/, path);
  }
});

it('REG-EMU-SCRATCH-BOUNDS: never release a trapped emulator and do not publish after a release failure', async () => {
  const { runMiniArm64EmuWasm, EMU_STATE_V1_SIZE } = await import('../js/targets/architecture/arm64/mini-arm64-emu.js');
  const { getFallbackCount, getWasmCallCount, resetAllTelemetry } = await import('../js/core/wasm-telemetry.js');
  for (const phase of ['run', 'release']) {
    resetAllTelemetry();
    let releases = 0;
    const memory = new WebAssembly.Memory({ initial: 1 });
    const ex = {
      memory,
      hex_deobf_scratch_ptr: () => 64,
      hex_deobf_scratch_size: () => EMU_STATE_V1_SIZE + 24,
      hex_arm64_emu_init: () => 0,
      hex_arm64_emu_run(statePtr) {
        if (phase === 'run') throw new WebAssembly.RuntimeError('mocked emulator failure');
        new DataView(memory.buffer).setUint32(statePtr + 0x114, 1, true);
      },
      hex_arm64_emu_release() {
        releases++;
        throw new WebAssembly.RuntimeError('mocked emulator release failure');
      },
    };
    assert.equal(runMiniArm64EmuWasm(new Uint8Array(4), { wasmExports: ex }), null);
    assert.equal(releases, Number(phase === 'release'));
    assert.equal(getFallbackCount('EMU_WASM_EXCEPTION'), Number(phase === 'run'));
    assert.equal(getFallbackCount('EMU_WASM_RELEASE'), Number(phase === 'release'));
    assert.equal(getWasmCallCount('mini_arm64_emu'), 0);
  }
});

it('REG-IDA-DISPLAY: a trapped native display plan cannot trigger scratch cleanup on retired exports',async()=>{
  const {wasmDecompileArm64Function}=await import('../js/core/hex-engine-bridge.js');
  const Native=WebAssembly.Instance;
  let trapped=false, afterTrap=0;
  resetHexEngineForTest();
  try {
    WebAssembly.Instance=function(module,imports) {
      const ex=new Native(module,imports).exports;
      return {exports:{...ex,
        hex_ida_cleanup(...args) {
          if (args[4]!==24) return ex.hex_ida_cleanup(...args);
          trapped=true;
          throw new WebAssembly.RuntimeError('display trap');
        },
        hex_engine_scratch_reset() {
          if (trapped) ++afterTrap;
          ex.hex_engine_scratch_reset();
        },
      }};
    };
    assert.ok(getHexEngineExports());
  } finally { WebAssembly.Instance=Native; }
  const result=wasmDecompileArm64Function({words:Uint32Array.of(0x11000400,0xd65f03c0),
    baseAddr:0x1000n,funcName:'increment'});
  assert.equal(trapped,true);
  assert.equal(result,null);
  assert.equal(afterTrap,0);
  assert.equal(getHexEngineStatus().ready,false);
});

it('REG-IDA-DISPLAY-COMPAT: a previous engine keeps manual mappings but cannot serve automatic requests',async()=>{
  const {wasmDecompileArm64Function}=await import('../js/core/hex-engine-bridge.js');
  const args={words:Uint32Array.of(0xb8615800,0xb861d802,0x0b020000,0xd65f03c0),
    baseAddr:0x100000n,funcName:'mixed_ext_idx'};
  const current=wasmDecompileArm64Function(args);
  assert.ok(current?.sourceMap?.length);
  const Native=WebAssembly.Instance;
  let probes=0;
  resetHexEngineForTest();
  try {
    WebAssembly.Instance=function(module,imports) {
      const ex=new Native(module,imports).exports;
      return {exports:{...ex,hex_ida_cleanup(...a) {
        if (a[4]!==24) return ex.hex_ida_cleanup(...a);
        if (a[1]===20 && a[3]===0) ++probes;
        return -1;
      }}};
    };
    assert.ok(getHexEngineExports());
  } finally { WebAssembly.Instance=Native; }
  assert.deepEqual(wasmDecompileArm64Function(args),current);
  assert.equal(probes,1);
  assert.equal(wasmDecompileArm64Function({...args,autoWasm:true}),null);
  assert.equal(probes,1);
});

it('REG-WASM-INIT: bridge preserves a loader exception until the next successful initialization', async () => {
  const { getFallbackCount } = await import('../js/core/wasm-telemetry.js');
  const before = getFallbackCount('hex_engine_init:bridge_failed');
  let detail;
  const options = {
    get _engine() { throw new TypeError('configuration unavailable'); },
    onDegraded(event) { detail = event; },
  };
  assert.equal(await bridgeInitAsync(options), null);
  assert.equal(getFallbackCount('hex_engine_init:bridge_failed'), before + 1);
  assert.equal(bridgeGetStatus().failed, true);
  assert.equal(bridgeGetLastError().message, 'configuration unavailable');
  assert.deepEqual(detail.error, bridgeGetLastError());
  assert.ok(await bridgeInitAsync({ _engine: 'wasm' }));
  assert.equal(bridgeGetLastError(), null);
});

it('REG-WASM-RETIRED: a trap after async resolution cannot publish stale exports', async () => {
  const { recordBridgeFailure } = await import('../js/core/wasm-scratch.js');
  const ex = getHexEngineExports();
  const pending = bridgeInitAsync();
  recordBridgeFailure(ex, 'test:async', new WebAssembly.RuntimeError('during await'));
  assert.equal(await pending, null);
  const replacement = await bridgeInitAsync();
  assert.ok(replacement);
  assert.notEqual(replacement, ex);
});

it('REG-WASM-OWNER: production bridge retains a thrown bulk memory probe', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  try {
    assert.ok(await bridgeInitAsync());
    resetHexEngineForTest();
    t.mock.method(WebAssembly, 'validate', () => { throw new Error('probe denied'); });
    let detail;
    assert.equal(await bridgeInitAsync({ _engine: 'wasm', onDegraded(d) { detail = d; } }), null);
    assert.equal(bridgeGetStatus().failed, true);
    assert.equal(bridgeGetStatus().bulkMemorySupported, false);
    assert.equal(bridgeGetLastError().message, 'probe denied');
    assert.equal(detail.error.message, 'probe denied');
    assert.equal(bridge.getFallbackCount('hex_engine_init:bulk_memory_unsupported'), 1);
  } finally {
    bridge.resetHexEngineForTest();
  }
});

it('REG-WASM-OWNER: reading ready status preserves a more recent configuration failure', async () => {
  assert.ok(await bridgeInitAsync());
  assert.equal(await bridgeInitAsync({ get _engine() { throw new Error('bad configuration'); } }), null);
  assert.equal(bridgeGetLastError().message, 'bad configuration');
  const status = bridgeGetStatus();
  assert.equal(status.ready, true);
  assert.equal(bridgeGetLastError().message, 'bad configuration');
  assert.equal(status.error.message, 'bad configuration');
  assert.ok(await bridgeInitAsync());
  assert.equal(bridgeGetLastError(), null);
});

it('REG-WASM-PROBE: concurrent production startup shares one validation', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  const validate = t.mock.method(WebAssembly, 'validate');
  const [a, b] = await Promise.all([bridgeInitAsync(), bridgeInitAsync()]);
  assert.ok(a && a === b);
  assert.equal(bridgeGetStatus().bulkMemorySupported, true);
  assert.equal(validate.mock.callCount(), 1);
});

it('REG-WASM-PROBE: direct loader failure remains visible after validate is restored and recovers explicitly', async t => {
  const loader = await import('../js/core/hex-engine-wasm.js');
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  t.after(bridge.resetHexEngineForTest);
  const validate = t.mock.method(WebAssembly, 'validate', () => { throw new Error('direct probe denied'); });
  assert.equal(loader.isWasmBulkMemorySupported(), false);
  validate.mock.restore();
  let detail;
  assert.equal(await bridgeInitAsync({ onDegraded(d) { detail = d; } }), null);
  const status = bridgeGetStatus();
  assert.equal(status.failed, true);
  assert.equal(status.bulkMemorySupported, false);
  assert.match(status.error.message, /probe|bulk memory/i);
  assert.deepEqual(detail.error, status.error);
  assert.equal(bridge.getFallbackCount('hex_engine_init:bulk_memory_unsupported'), 1);
  bridge.recoverHexEngineAfterTrap();
  assert.ok(await bridgeInitAsync());
  assert.equal(bridgeGetLastError(), null);
});

it('REG-WASM-PROBE: explicit recovery clears a bridge-first failed validation', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  t.after(bridge.resetHexEngineForTest);
  const validate = t.mock.method(WebAssembly, 'validate', () => { throw new Error('bridge denied'); });
  assert.equal(await bridgeInitAsync(), null);
  assert.equal(bridgeGetLastError().message, 'bridge denied');
  validate.mock.restore();
  bridge.recoverHexEngineAfterTrap();
  assert.ok(await bridgeInitAsync());
  assert.equal(bridgeGetStatus().error, null);
});

function productionHttpLocation(t, bridge) {
  const location = Object.getOwnPropertyDescriptor(globalThis, 'location');
  t.after(() => {
    bridge.resetHexEngineForTest();
    if (location) Object.defineProperty(globalThis, 'location', location);
    else delete globalThis.location;
  });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'https:' } });
}

for (const embeddedFailure of [false, true]) {
  it('REG-WASM-STAGES: production stream rejection with embedded ' + (embeddedFailure ? 'failure' : 'success'), async t => {
    const bridge = await import('../js/core/hex-engine-bridge.js');
    bridge.resetHexEngineForTest();
    productionHttpLocation(t, bridge);
    t.mock.method(globalThis, 'fetch', async () => ({ ok: true }));
    const stream = t.mock.method(WebAssembly, 'instantiateStreaming', async () => { throw new Error('stream rejected'); });
    if (embeddedFailure) t.mock.method(WebAssembly, 'compile', async () => { throw new WebAssembly.CompileError('embedded rejected'); });
    let detail;
    const opts = { onDegraded(d) { detail = d; } };
    const [a,b] = await Promise.all([bridge.preloadHexEngineWasm('engine.wasm', opts), bridgeInitAsync(opts)]);
    assert.ok(a === b);
    assert.equal(stream.mock.callCount(), 1);
    assert.equal(bridge.getFallbackCount('hex_engine_init:stream_failed'), 1);
    assert.equal(bridge.getFallbackCount('hex_engine_init:loader_failed'), Number(embeddedFailure));
    if (embeddedFailure) {
      assert.equal(a, null);
      assert.equal(bridgeGetStatus().error.message, 'embedded rejected');
      assert.equal(bridgeGetLastError().streamError.message, 'stream rejected');
      assert.deepEqual(detail.error, bridgeGetLastError());
    } else {
      assert.ok(a && a === getHexEngineExports());
      assert.equal(bridgeGetLastError(), null);
    }
  });
}

it('REG-WASM-STAGES: production sync compile rejection counted once across cached reads', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  t.after(bridge.resetHexEngineForTest);
  t.mock.method(WebAssembly, 'Module', function() { throw new WebAssembly.CompileError('sync rejected'); });
  for (let i=0; i<2; i++) assert.equal(bridge.wasmCreateArm64ProgramScanSession({ totalWords: 1 }), null);
  assert.equal(bridgeGetStatus().error.message, 'sync rejected');
  assert.equal(bridge.getFallbackCount('hex_engine_init:loader_failed'), 1);
});

it('REG-WASM-ATTEMPT: later compile rejection supersedes an earlier option failure', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  t.after(bridge.resetHexEngineForTest);
  assert.equal(await bridgeInitAsync({ get _engine() { throw new Error('bad option'); } }), null);
  t.mock.method(WebAssembly, 'compile', async () => { throw new Error('later compile rejection'); });
  let detail;
  assert.equal(await bridgeInitAsync({ onDegraded(d) { detail = d; } }), null);
  assert.equal(bridgeGetLastError().message, 'later compile rejection');
  assert.deepEqual(bridgeGetStatus().error, bridgeGetLastError());
  assert.deepEqual(detail.error, bridgeGetLastError());
});

it('REG-WASM-ATTEMPT: old pending success cannot clear a newer option failure', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  t.after(bridge.resetHexEngineForTest);
  const compile = WebAssembly.compile;
  const { promise, resolve } = Promise.withResolvers();
  t.mock.method(WebAssembly, 'compile', async bytes => { await promise; return compile(bytes); });
  const pending = bridgeInitAsync();
  assert.equal(await bridgeInitAsync({ get _engine() { throw new Error('newer option failure'); } }), null);
  resolve();
  assert.ok(await pending);
  assert.equal(bridgeGetStatus().ready, true);
  assert.equal(bridgeGetLastError().message, 'newer option failure');
  assert.ok(await bridgeInitAsync());
  assert.equal(bridgeGetLastError(), null);
});

it('REG-WASM-STAGES: a successful production stream publishes once and restores worker injection', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  productionHttpLocation(t, bridge);
  const bytes = Buffer.from(HEX_ENGINE_WASM_BASE64, 'base64');
  const injected = new WebAssembly.Module(bytes);
  globalThis.__HEX_ENGINE_WASM_MODULE__ = injected;
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    new Response(bytes, { headers: { 'Content-Type': 'application/wasm' } }));
  const [a, b] = await Promise.all([bridge.preloadHexEngineWasm(), bridgeInitAsync()]);
  assert.ok(a && a === b && a === getHexEngineExports());
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(bridgeGetStatus().source, 'streaming-fetch');
  assert.ok(getHexEngineWasmModule() !== injected);
  assert.ok(globalThis.__HEX_ENGINE_WASM_MODULE__ === injected);
  assert.equal(bridge.getFallbackCount('hex_engine_init:stream_failed'), 0);
});

it('REG-WASM-STAGES: a synchronous winner survives a rejected pending stream', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  productionHttpLocation(t, bridge);
  const gate = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => gate.promise);
  const loading = bridge.preloadHexEngineWasm();
  const sync = getHexEngineExports();
  gate.reject(new Error('late stream'));
  assert.ok(sync && await loading === sync);
  assert.equal(bridge.getFallbackCount('hex_engine_init:stream_failed'), 0);
  assert.equal(bridgeGetLastError(), null);
});

it('REG-WASM-PROBE-CACHE: two concurrent rejected starts preserve one validation exception', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  t.after(bridge.resetHexEngineForTest);
  const validate = t.mock.method(WebAssembly, 'validate', () => { throw new Error('validation blocked'); });
  assert.deepEqual(await Promise.all([bridgeInitAsync(), bridgeInitAsync()]), [null, null]);
  assert.equal(WebAssembly.validate, validate, 'the host method is restored before startup returns');
  assert.equal(bridgeGetLastError().message, 'validation blocked');
  assert.equal(bridgeGetStatus().failed, true);
  assert.equal(validate.mock.callCount(), 1);
  assert.equal(bridge.getFallbackCount('hex_engine_init:bulk_memory_unsupported'), 1);
});

it('REG-WASM-PROBE-CACHE: another init cannot silently retry a failed probe', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  t.after(bridge.resetHexEngineForTest);
  const validate = t.mock.method(WebAssembly, 'validate', () => { throw new Error('blocked until recovery'); });
  assert.equal(await bridgeInitAsync(), null);
  validate.mock.restore();
  assert.ok(await bridgeInitAsync() === null);
  assert.equal(bridgeGetLastError().message, 'blocked until recovery');
  assert.equal(bridge.getFallbackCount('hex_engine_init:bulk_memory_unsupported'), 1);
});

it('REG-WASM-PROBE-CACHE: explicit recovery before bridge observation resets a direct probe', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const loader = await import('../js/core/hex-engine-wasm.js');
  bridge.resetHexEngineForTest();
  t.after(bridge.resetHexEngineForTest);
  const validate = t.mock.method(WebAssembly, 'validate', () => { throw new Error('direct denied'); });
  assert.equal(loader.isWasmBulkMemorySupported(), false);
  validate.mock.restore();
  bridge.recoverHexEngineAfterTrap();
  assert.ok(await bridgeInitAsync());
  assert.equal(bridgeGetLastError(), null);
});

it('REG-WASM-CACHED-ERROR: a cached scan lookup keeps both stream and embedded causes', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  productionHttpLocation(t, bridge);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true }));
  t.mock.method(WebAssembly, 'instantiateStreaming', async () => { throw new Error('stream denied'); });
  globalThis.__HEX_ENGINE_WASM_BYTES__ = Uint8Array.of(0);
  assert.equal(await bridge.preloadHexEngineWasm(), null);
  const error = bridgeGetLastError();
  assert.equal(error.streamError.message, 'stream denied');
  assert.equal(error.name, 'CompileError');
  assert.equal(bridge.wasmCreateArm64ProgramScanSession({ totalWords: 1 }), null);
  assert.deepEqual(bridgeGetLastError(), error);
  assert.deepEqual(bridgeGetStatus().error, error);
  assert.equal(bridge.getFallbackCount('hex_engine_init:loader_failed'), 1);
});

it('REG-WASM-CACHED-ERROR: a direct compile failure counts once on the first bridge observation', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  t.after(bridge.resetHexEngineForTest);
  globalThis.__HEX_ENGINE_WASM_BYTES__ = Uint8Array.of(0);
  assert.equal(getHexEngineExports(), null);
  for (let i = 0; i < 2; ++i) {
    assert.equal(bridge.wasmCreateArm64ProgramScanSession({ totalWords: 1 }), null);
    assert.equal(bridgeGetStatus().error.name, 'CompileError');
    assert.equal(bridge.getFallbackCount('hex_engine_init:loader_failed'), 1);
  }
});

const productionResponse = () => new Response(Buffer.from(HEX_ENGINE_WASM_BASE64, 'base64'),
  { headers: { 'Content-Type': 'application/wasm' } });

it('REG-WASM-STREAM-GENERATION: a valid pending stream replaces a synchronous compile failure', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  productionHttpLocation(t, bridge);
  const gate = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => gate.promise);
  globalThis.__HEX_ENGINE_WASM_BYTES__ = Uint8Array.of(0);
  const loading = bridge.preloadHexEngineWasm();
  assert.equal(bridge.wasmCreateArm64ProgramScanSession({ totalWords: 1 }), null);
  assert.equal(bridgeGetStatus().error.name, 'CompileError');
  gate.resolve(productionResponse());
  const ex = await loading;
  assert.ok(ex && ex === getHexEngineExports());
  assert.equal(bridgeGetStatus().source, 'streaming-fetch');
  assert.equal(bridgeGetLastError(), null);
  assert.equal(bridge.getFallbackCount('hex_engine_init:stream_failed'), 0);
});

for (const phase of ['fetch', 'instantiateStreaming']) {
  it('REG-WASM-STREAM-GENERATION: recovery during ' + phase + ' cancels publication and fallback', async t => {
    const bridge = await import('../js/core/hex-engine-bridge.js');
    bridge.resetHexEngineForTest();
    productionHttpLocation(t, bridge);
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    const stream = WebAssembly.instantiateStreaming;
    t.mock.method(globalThis, 'fetch', async () => {
      if (phase === 'fetch') { entered.resolve(); await gate.promise; }
      return productionResponse();
    });
    const instantiate = t.mock.method(WebAssembly, 'instantiateStreaming', async (...args) => {
      if (phase === 'instantiateStreaming') { entered.resolve(); await gate.promise; }
      return stream(...args);
    });
    const compile = t.mock.method(WebAssembly, 'compile');
    const pending = bridge.preloadHexEngineWasm();
    await entered.promise;
    bridge.recoverHexEngineAfterTrap();
    gate.resolve();
    assert.ok(await pending === null);
    assert.equal(instantiate.mock.callCount(), Number(phase === 'instantiateStreaming'));
    assert.equal(compile.mock.callCount(), 0);
    assert.equal(getHexEngineWasmModule(), null);
    assert.equal(bridgeGetStatus().ready, false);
    assert.equal(bridge.getFallbackCount('hex_engine_init:stream_failed'), 0);
  });
}

it('REG-WASM-STREAM-GENERATION: the trap budget blocks preload until explicit recovery', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const loader = await import('../js/core/hex-engine-wasm.js');
  bridge.resetHexEngineForTest();
  productionHttpLocation(t, bridge);
  const fetch = t.mock.method(globalThis, 'fetch', async () => productionResponse());
  for (let i = 0; i < 8; ++i) {
    assert.ok(getHexEngineExports());
    loader.invalidateHexEngineInstanceOnTrap();
  }
  assert.equal(bridgeGetLastError().name, 'WasmTrapRecoveryExhausted');
  assert.ok(await bridge.preloadHexEngineWasm() === null);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(bridge.getFallbackCount('hex_engine_init:stream_failed'), 0);
  bridge.recoverHexEngineAfterTrap();
  assert.ok(await bridgeInitAsync());
});

it('REG-WASM-STREAM-GENERATION: cancellation cannot report the next generation’s error', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  bridge.resetHexEngineForTest();
  productionHttpLocation(t, bridge);
  const gate = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => gate.promise);
  let staleNotifications = 0;
  const pending = bridge.preloadHexEngineWasm('stale.wasm', { onDegraded() { ++staleNotifications; } });
  bridge.recoverHexEngineAfterTrap();
  globalThis.__HEX_ENGINE_WASM_BYTES__ = Uint8Array.of(0);
  assert.equal(bridge.wasmCreateArm64ProgramScanSession({ totalWords: 1 }), null);
  const error = bridgeGetLastError();
  assert.equal(error.name, 'CompileError');
  gate.reject(new Error('cancelled fetch'));
  assert.ok(await pending === null);
  assert.equal(staleNotifications, 0);
  assert.deepEqual(bridgeGetLastError(), error);
  assert.equal(bridge.getFallbackCount('hex_engine_init:stream_failed'), 0);
});

async function recoveryFixture(t) {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const loader = await import('../js/core/hex-engine-wasm.js');
  const { legacyWasmLoader } = await import('../js/core/wasm-scratch.js');
  bridge.resetHexEngineForTest();
  t.after(bridge.resetHexEngineForTest);
  return { bridge, loader, legacyWasmLoader, recover: (legacyWasmLoader ? bridge : loader).recoverHexEngineAfterTrap };
}

it('REG-WASM-PROBE-DESCRIPTOR: a validation rejection changing writable preserves the original method and error', async t => {
  const { bridge } = await recoveryFixture(t);
  const descriptor = Object.getOwnPropertyDescriptor(WebAssembly, 'validate');
  t.after(() => Object.defineProperty(WebAssembly, 'validate', descriptor));
  function denied() {
    Object.defineProperty(WebAssembly, 'validate', { writable: false });
    throw new Error('original validation failure');
  }
  Object.defineProperty(WebAssembly, 'validate', { ...descriptor, value: denied });
  assert.equal(await bridgeInitAsync(), null);
  assert.equal(bridgeGetLastError().message, 'original validation failure');
  assert.deepEqual(Object.getOwnPropertyDescriptor(WebAssembly, 'validate'),
    { ...descriptor, value: denied, writable: false });
  assert.equal(bridge.getFallbackCount('hex_engine_init:bulk_memory_unsupported'), 1);
});

it('REG-WASM-PROBE-DESCRIPTOR: a throwing validate accessor cannot break explicit recovery', async t => {
  const { bridge } = await recoveryFixture(t);
  const descriptor = Object.getOwnPropertyDescriptor(WebAssembly, 'validate');
  try {
    Object.defineProperty(WebAssembly, 'validate', {
      configurable: true, get() { throw new Error('getter denied'); },
    });
    assert.doesNotThrow(() => bridge.recoverHexEngineAfterTrap());
  } finally {
    Object.defineProperty(WebAssembly, 'validate', descriptor);
  }
  assert.ok(await bridgeInitAsync());
});

for (const path of ['bridge', 'loader']) {
  it('REG-WASM-PROBE-REENTRY: ' + path + ' recovery inside validate discards an obsolete rejection', async t => {
    const { bridge, recover } = await recoveryFixture(t);
    let calls = 0;
    const validate = t.mock.method(WebAssembly, 'validate', () => {
      if (++calls === 1) (path === 'bridge' ? bridge.recoverHexEngineAfterTrap : recover)();
      throw new Error('obsolete denial');
    });
    assert.ok(await bridgeInitAsync() === null);
    validate.mock.restore();
    assert.equal(calls, 1);
    assert.equal(bridgeGetLastError(), null);
    assert.equal(bridge.getFallbackCount('hex_engine_init:bulk_memory_unsupported'), 0);
    assert.ok(await bridgeInitAsync());
  });
}

it('REG-WASM-PROBE-REENTRY: reading status inside validate cannot run a second probe', async t => {
  await recoveryFixture(t);
  let calls = 0, nested;
  t.mock.method(WebAssembly, 'validate', () => {
    if (++calls === 1) {
      nested = bridgeGetStatus();
      throw new Error('outer denied');
    }
    return true;
  });
  assert.ok(await bridgeInitAsync() === null);
  assert.equal(calls, 1);
  assert.equal(nested.bulkMemorySupported, false);
  assert.equal(bridgeGetStatus().bulkMemorySupported, false);
  assert.equal(bridgeGetLastError().message, 'outer denied');
});

it('REG-WASM-STREAM-JOIN: an unrelated failed compile cannot consume the validated stream', async t => {
  const { bridge, loader } = await recoveryFixture(t);
  productionHttpLocation(t, bridge);
  const gate = Promise.withResolvers(), compileGate = Promise.withResolvers();
  const module = new WebAssembly.Module(Buffer.from(HEX_ENGINE_WASM_BASE64, 'base64'));
  t.mock.method(globalThis, 'fetch', () => gate.promise);
  const compile = t.mock.method(WebAssembly, 'compile', () => compileGate.promise);
  t.mock.method(WebAssembly, 'instantiateStreaming', async () => ({ module, instance: new WebAssembly.Instance(module) }));
  globalThis.__HEX_ENGINE_WASM_BYTES__ = Uint8Array.of(0);
  const pending = bridge.preloadHexEngineWasm();
  const other = loader.initHexEngineWasmAsync();
  gate.resolve({ ok: true });
  await new Promise(resolve => setImmediate(resolve));
  if (compile.mock.callCount()) compileGate.reject(new WebAssembly.CompileError('malformed fallback'));
  const [ex] = await Promise.all([pending, other]);
  assert.ok(ex && ex === getHexEngineExports());
  assert.equal(getHexEngineWasmModule(), module);
  assert.equal(bridgeGetStatus().source, 'streaming-fetch');
  assert.equal(bridge.getFallbackCount('hex_engine_init:stream_failed'), 0);
  assert.ok(compile.mock.callCount() <= 1);
});

it('REG-WASM-STREAM-JOIN: HexSig and Swift share a pending preload without compiling embedded input', async t => {
  const { bridge } = await recoveryFixture(t);
  productionHttpLocation(t, bridge);
  const gate = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => gate.promise);
  const response = productionResponse();
  const compile = t.mock.method(WebAssembly, 'compile');
  globalThis.__HEX_ENGINE_WASM_BYTES__ = Uint8Array.of(0);
  const pending = bridge.preloadHexEngineWasm();
  const signature = bridge.ensureHexSigWasmReady();
  const swift = bridge.ensureSwiftWasmReady();
  gate.resolve(response);
  assert.ok(await pending);
  assert.deepEqual(await Promise.all([signature, swift]), [true, true]);
  assert.equal(compile.mock.callCount(), 0);
});

it('REG-WASM-RECOVERY-EVENT: direct loader recovery prevents stale callbacks after a newer failure', async t => {
  const { bridge, recover } = await recoveryFixture(t);
  productionHttpLocation(t, bridge);
  const gate = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => gate.promise);
  let notifications = 0;
  const pending = bridge.preloadHexEngineWasm('old.wasm', { onDegraded() { ++notifications; } });
  recover();
  globalThis.__HEX_ENGINE_WASM_BYTES__ = Uint8Array.of(0);
  assert.equal(await bridgeInitAsync(), null);
  gate.reject(new Error('obsolete fetch'));
  assert.ok(await pending === null);
  assert.equal(notifications, 0);
  assert.equal(bridgeGetLastError().name, 'CompileError');
});

it('REG-WASM-RECOVERY-EVENT: recovery in onDegraded preserves the next document notification', async t => {
  const { bridge } = await recoveryFixture(t);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'document', descriptor);
    else delete globalThis.document;
  });
  const events = [];
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    dispatchEvent(event) { events.push(event.detail.error.message); },
  } });
  const bad = message => ({ get _engine() { throw new Error(message); } });
  const first = bad('obsolete');
  first.onDegraded = () => bridge.recoverHexEngineAfterTrap();
  assert.equal(await bridgeInitAsync(first), null);
  assert.deepEqual(events, []);
  assert.equal(await bridgeInitAsync(bad('current')), null);
  assert.deepEqual(events, ['current']);
});

it('REG-WASM-STREAM-BUDGET: exhausting retries while fetch waits cancels streaming and fallback', async t => {
  const { bridge, loader } = await recoveryFixture(t);
  productionHttpLocation(t, bridge);
  const gate = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => gate.promise);
  const instantiate = t.mock.method(WebAssembly, 'instantiateStreaming');
  const pending = bridge.preloadHexEngineWasm();
  for (let i = 0; i < 8; ++i) {
    assert.ok(getHexEngineExports());
    loader.invalidateHexEngineInstanceOnTrap();
  }
  assert.equal(bridgeGetLastError().name, 'WasmTrapRecoveryExhausted');
  gate.resolve(productionResponse());
  assert.ok(await pending === null);
  assert.equal(instantiate.mock.callCount(), 0);
  assert.equal(bridge.getFallbackCount('hex_engine_init:stream_failed'), 0);
  assert.equal(bridgeGetLastError().name, 'WasmTrapRecoveryExhausted');
});

it('REG-WASM-DIRECT-PROBE: bridge status during direct validation does not reenter the validator', async t => {
  const { loader } = await recoveryFixture(t);
  let nested, calls = 0;
  t.mock.method(WebAssembly, 'validate', () => {
    if (++calls === 1) nested = bridgeGetStatus();
    return true;
  });
  assert.ok(await loader.initHexEngineWasmAsync());
  assert.equal(calls, 1);
  assert.equal(nested.ready, false);
  assert.equal(nested.bulkMemorySupported, false);
  assert.equal(bridgeGetStatus().bulkMemorySupported, true);
});

for (const next of ['bridge', 'loader']) {
  it('REG-WASM-DIRECT-PROBE: recovery during direct validation allows the next ' + next + ' init', async t => {
    const { bridge, loader } = await recoveryFixture(t);
    const validate = t.mock.method(WebAssembly, 'validate', () => {
      bridge.recoverHexEngineAfterTrap();
      throw new Error('obsolete direct validation');
    });
    assert.equal(await loader.initHexEngineWasmAsync(), null);
    validate.mock.restore();
    assert.equal(validate.mock.callCount(), 1);
    assert.ok(await (next === 'bridge' ? bridge : loader).initHexEngineWasmAsync());
    assert.equal(bridgeGetLastError(), null);
  });
}

it('REG-WASM-DIRECT-FIRST: concurrent preloads fetch once after a malformed direct compile', async t => {
  const { bridge, loader } = await recoveryFixture(t);
  productionHttpLocation(t, bridge);
  globalThis.__HEX_ENGINE_WASM_BYTES__ = Uint8Array.of(0);
  const fetch = t.mock.method(globalThis, 'fetch', async () => productionResponse());
  const direct = loader.initHexEngineWasmAsync();
  const first = bridge.preloadHexEngineWasm('good.wasm');
  const second = bridge.preloadHexEngineWasm('good.wasm');
  assert.equal(await direct, null);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(fetch.mock.callCount(), 1);
  assert.ok(a && a === b && a === getHexEngineExports());
  assert.equal(bridgeGetStatus().source, 'streaming-fetch');
  assert.equal(bridgeGetLastError(), null);
});

for (const count of [1, 8]) {
  it('REG-WASM-KEEP-MODULE: recovery reuses a streamed module after ' + count + ' traps', async t => {
    const { bridge, loader } = await recoveryFixture(t);
    productionHttpLocation(t, bridge);
    globalThis.__HEX_ENGINE_WASM_BYTES__ = Uint8Array.of(0);
    t.mock.method(globalThis, 'fetch', async () => productionResponse());
    const original = await bridge.preloadHexEngineWasm();
    assert.ok(original);
    const module = getHexEngineWasmModule();
    for (let i = 0; i < count; ++i) {
      assert.ok(getHexEngineExports());
      loader.invalidateHexEngineInstanceOnTrap();
    }
    if (count === 8) assert.equal(bridgeGetLastError().name, 'WasmTrapRecoveryExhausted');
    bridge.recoverHexEngineAfterTrap();
    const fresh = await bridgeInitAsync();
    assert.ok(fresh && fresh !== original);
    assert.ok(getHexEngineWasmModule() === module);
    assert.equal(bridgeGetStatus().source, 'streaming-fetch');
    assert.equal(bridgeGetLastError(), null);
  });
}

it('REG-WASM-RECOVERY-STATUS: direct recovery inside onDegraded clears the obsolete bridge diagnostic', async t => {
  const { recover } = await recoveryFixture(t);
  let called = 0;
  assert.equal(await bridgeInitAsync({
    get _engine() { throw new Error('obsolete config'); },
    onDegraded() { ++called; recover(); },
  }), null);
  assert.equal(called, 1);
  assert.equal(bridgeGetLastError(), null);
  assert.equal(bridgeGetStatus().failed, false);
  assert.equal(bridgeGetStatus().error, null);
});

it('REG-WASM-DIRECT-FIRST: a bridge compile rejection also lets pending preload use its URL', async t => {
  const { bridge } = await recoveryFixture(t);
  productionHttpLocation(t, bridge);
  globalThis.__HEX_ENGINE_WASM_BYTES__ = Uint8Array.of(0);
  const fetch = t.mock.method(globalThis, 'fetch', async () => productionResponse());
  const direct = bridgeInitAsync();
  const preload = bridge.preloadHexEngineWasm('good.wasm');
  assert.equal(await direct, null);
  assert.ok(await preload);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(bridgeGetStatus().source, 'streaming-fetch');
  assert.equal(bridgeGetLastError(), null);
});

for (const first of ['loader', 'bridge']) {
  it('REG-WASM-QUEUED-READY: Swift and HexSig await the valid stream queued behind a failed ' + first + ' compile', async t => {
    const { bridge, loader } = await recoveryFixture(t);
    productionHttpLocation(t, bridge);
    globalThis.__HEX_ENGINE_WASM_BYTES__ = Uint8Array.of(0);
    const response = Promise.withResolvers();
    const fetch = t.mock.method(globalThis, 'fetch', () => response.promise);
    const direct = (first === 'loader' ? loader : bridge).initHexEngineWasmAsync();
    const a = bridge.preloadHexEngineWasm('good.wasm');
    const b = bridge.preloadHexEngineWasm('good.wasm');
    let ready;
    const helpers = Promise.all([bridge.ensureHexSigWasmReady(), bridge.ensureSwiftWasmReady()])
      .then(states => { ready = states; });
    assert.equal(await direct, null);
    await new Promise(resolve => setImmediate(resolve));
    const premature = ready;
    response.resolve(productionResponse());
    const [one, two] = await Promise.all([a, b, helpers]);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(premature, undefined);
    assert.deepEqual(ready, [true, true]);
    assert.ok(one && one === two && one === getHexEngineExports());
    assert.equal(bridgeGetStatus().source, 'streaming-fetch');
    assert.equal(bridgeGetStatus().failed, false);
    assert.equal(bridgeGetStatus().error, null);
    assert.equal(bridgeGetLastError(), null);
  });
}

for (const opts of [undefined, { _engine: 'auto' }]) {
  it('REG-WASM-IMMEDIATE-RETRY: same-turn recovery with ' + (opts ? 'explicit auto' : 'default mode'), async t => {
    const { bridge, loader, legacyWasmLoader } = await recoveryFixture(t);
    const validate = WebAssembly.validate;
    const mode = Object.getOwnPropertyDescriptor(globalThis, '__HEX_ENGINE_MODE__');
    let calls = 0, first;
    try {
      WebAssembly.validate = () => {
        ++calls;
        bridge.recoverHexEngineAfterTrap();
        throw new Error('obsolete direct validation');
      };
      first = loader.initHexEngineWasmAsync(opts);
    } finally {
      WebAssembly.validate = validate;
    }
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, '__HEX_ENGINE_MODE__'), mode);
    // The checked-in loader needs the bridge to clear its private failed
    // probe. Exercise the generated loader directly before the bridge joins.
    const [start, join] = legacyWasmLoader ? [bridge, loader] : [loader, bridge];
    const retry = start.initHexEngineWasmAsync(opts);
    const concurrent = join.initHexEngineWasmAsync(opts);
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, '__HEX_ENGINE_MODE__'), mode);
    const [obsolete, fresh, joined] = await Promise.all([first, retry, concurrent]);
    assert.equal(calls, 1);
    assert.equal(obsolete, null);
    assert.ok(fresh && fresh === joined);
    assert.ok(fresh === await loader.initHexEngineWasmAsync(opts));
    assert.equal(bridgeGetLastError(), null);
  });
}

it('REG-WASM-MODE-SCOPE: JS openBinary during recovery leaves the engine mode absent', async t => {
  const { openBinary } = await import('../js/binary/index.js');
  const elf = await readFile(new URL('./phase5/corpus/fixtures/vertical-sysv-amd64.elf', import.meta.url));
  const { bridge, loader } = await recoveryFixture(t);
  const key = '__HEX_ENGINE_MODE__';
  const saved = Object.getOwnPropertyDescriptor(globalThis, key);
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, key, saved);
    else delete globalThis[key];
  });
  delete globalThis[key];
  const original = await bridgeInitAsync();
  assert.ok(original);
  loader.invalidateHexEngineInstanceOnTrap();
  bridge.recoverHexEngineAfterTrap();
  const pending = Object.getOwnPropertyDescriptor(globalThis, key);
  const image = openBinary(elf, { _engine: 'js' });
  assert.equal(image.format, 'elf');
  assert.equal(Object.hasOwn(globalThis, key), false);
  assert.equal(pending, undefined);
  const fresh = await bridgeInitAsync({ _engine: 'auto' });
  assert.ok(fresh && fresh !== original);
  assert.equal(Object.hasOwn(globalThis, key), false);
});
