/**
 * Re-initialisation after a WASM trap (REG-WASM-TRAP-RECOVERY and the related
 * regression IDs named in each test). The loader is rendered from the real
 * generator (scripts/build-wasm.mjs), because js/core/hex-engine-wasm.js is
 * published separately by the generated train.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { renderHexEngineLoader } from '../scripts/build-wasm.mjs';
import * as telemetry from '../js/core/wasm-telemetry.js';
import {
  resetHexEngineForTest, wasmCreateArm64ProgramScanSession,
} from '../js/core/hex-engine-bridge.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import { demangleSymbol, demangleSymbolJsFallback } from '../js/analysis/types/core/symbol-demangler.js';
import { runMiniArm64EmuWasm } from '../js/targets/architecture/arm64/mini-arm64-emu.js';
import { mountHexSigPackToWasm } from '../js/analysis/signature/hexsig-hub-loader.js';
import { encodeHsig1Pack } from '../js/analysis/signature/hex-sig-pack.js';

const { recordFallback, recordWasmCall, getFallbackCount } = telemetry;
const wasm = { _engine: 'wasm' };

// (module (memory (export "memory") 1)
//   (func (export "hex_engine_version") (result i32) (i32.const 65536))
//   (func (export "hex_engine_init") (result i32) (i32.const 0))
//   (func (export "boom") unreachable)
//   (func $deep (export "deep") (result i32) (i32.add (i32.const 1) (call $deep))))
const text = (s) => [s.length, ...Buffer.from(s)];
const section = (id, body) => [id, body.length, ...body];
const body = (...code) => [code.length + 2, 0, ...code, 0x0b];
const TRAPPING_ENGINE = Buffer.from([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  ...section(1, [2, 0x60, 0, 1, 0x7f, 0x60, 0, 0]),
  ...section(3, [4, 0, 0, 1, 0]),
  ...section(5, [1, 0, 1]),
  ...section(7, [5, ...text('memory'), 2, 0, ...text('hex_engine_version'), 0, 0,
    ...text('hex_engine_init'), 0, 1, ...text('boom'), 0, 2, ...text('deep'), 0, 3]),
  ...section(10, [4, ...body(0x41, 0x80, 0x80, 0x04), ...body(0x41, 0),
    ...body(0x00), ...body(0x41, 1, 0x10, 3, 0x6a)]),
]).toString('base64');

const telemetryUrl = new URL('../js/core/wasm-telemetry.js', import.meta.url).href;
const loader = renderHexEngineLoader(TRAPPING_ENGINE).replace("'./wasm-telemetry.js'", JSON.stringify(telemetryUrl));
const engine = await import('data:text/javascript;base64,' + Buffer.from(loader).toString('base64'));

function trap(name = 'boom', reason = 'test:wasm_exception') {
  const ex = engine.getHexEngineExports(wasm);
  try {
    ex[name]();
  } catch (err) {
    recordFallback(reason, err);
    return err;
  }
  throw new Error('expected a trap');
}

afterEach(() => {
  engine.resetHexEngineForTest();
  resetHexEngineForTest();
});

test('a trap yields a fresh zeroed instance of the same compiled module', async (t) => {
  const first = engine.getHexEngineExports(wasm);
  const module = engine.getHexEngineWasmModule();
  new Uint8Array(first.memory.buffer)[64] = 0xaa;
  const compile = t.mock.method(WebAssembly, 'compile');
  trap();
  assert.equal(engine.getHexEngineStatus().ready, false);
  assert.equal(engine.getHexEngineWasmModule(), null);

  const second = engine.getHexEngineExports(wasm);
  assert.notEqual(second, first);
  assert.equal(new Uint8Array(second.memory.buffer)[64], 0, 'resident data of the trapped instance must be gone');
  assert.equal(engine.getHexEngineWasmModule(), module, 'the compiled module must be reused, not rebuilt');
  assert.equal(engine.getHexEngineStatus().source, 'inline-base64');

  trap();
  assert.notEqual(await engine.initHexEngineWasmAsync(wasm), null);
  assert.equal(engine.getHexEngineWasmModule(), module);
  assert.equal(compile.mock.callCount(), 0);
  assert.equal(getFallbackCount('test:wasm_exception'), 2);
});

test('a deterministic trap stops after a bounded number of recoveries and says so', async () => {
  let traps = 0;
  while (engine.getHexEngineExports(wasm) && traps < 100) {
    trap();
    traps += 1;
  }
  assert.equal(traps, 8);
  assert.equal(getFallbackCount('hex_engine:trap_recovery_exhausted'), 1);
  assert.equal(engine.getHexEngineStatus().failed, true);
  assert.equal(engine.getHexEngineLastError().name, 'WasmTrapRecoveryExhausted');
  assert.equal(await engine.initHexEngineWasmAsync(wasm), null, 'async init must not restart the loop');
  assert.equal(await engine.preloadHexEngineWasm('./engine.wasm', wasm), null);
  recordFallback('test:wasm_exception');
  assert.equal(engine.getHexEngineStatus().failed, true, 'a late duplicate report must not revive the engine');

  engine.recoverHexEngineAfterTrap();
  assert.notEqual(engine.getHexEngineExports(wasm), null, 'an explicit retry must work');
  assert.equal(engine.getHexEngineStatus().failed, false);
});

test('traps separated by successful calls never use up the budget', () => {
  for (let i = 0; i < 40; i += 1) {
    trap();
    assert.notEqual(engine.getHexEngineExports(wasm), null);
    recordWasmCall('test');
  }
  assert.equal(engine.getHexEngineStatus().failed, false);
});

test('REG-WASM-TRAP-STACK-OVERFLOW: stack exhaustion inside WASM drops the instance', () => {
  const first = engine.getHexEngineExports(wasm);
  const err = trap('deep');
  assert.equal(err instanceof WebAssembly.RuntimeError, false, 'V8 reports a RangeError');
  assert.notEqual(engine.getHexEngineExports(wasm), first);
});

test('ordinary JS errors and returned statuses keep a healthy instance', () => {
  const first = engine.getHexEngineExports(wasm);
  recordFallback('test:wasm_exception', new TypeError('bad input'));
  recordFallback('test:wasm_exception', new RangeError('Invalid typed array length: -1'));
  recordFallback('cfg:wasm_error', { isWasmTrap: false });
  assert.equal(engine.getHexEngineExports(wasm), first);
});

test('a failed demangle retires the WASM instance without publishing partial output', () => {
  const normalName = '_Z3fooi';
  const first = getHexEngineExports(wasm);
  const getCalls = getFallbackCount('symbol_demangle:wasm_exception');
  const injected = {
    ...first,
    hex_demangle_symbol() {
      // The mock models a failed allocation unwinding the WASM stack. It is
      // invoked with an ordinary compiler symbol, not parser error input.
      const view = new DataView(first.memory.buffer);
      view.setUint8(first.hex_demangle_out_buf_ptr(), 120);
      view.setUint32(first.hex_demangle_out_len_ptr(), 1, true);
      throw new WebAssembly.RuntimeError('synthetic reservation failure');
    },
  };
  const text = demangleSymbolJsFallback(normalName);
  assert.equal(text, 'foo(int)');
  assert.equal(demangleSymbol(normalName, { ...wasm, _wasmExports: injected }), text);
  assert.equal(getFallbackCount('symbol_demangle:wasm_exception'), getCalls + 1);
  const fresh = getHexEngineExports(wasm);
  assert.ok(fresh);
  assert.notEqual(fresh, first);
  assert.equal(demangleSymbol(normalName, wasm), text);
});

test('REG-WASM-TRAP-UPPERCASE-REASON: a trap in the emulator drops the instance', () => {
  const before = getHexEngineExports(wasm);
  const trapping = {
    ...before,
    hex_arm64_emu_run() { throw new WebAssembly.RuntimeError('unreachable'); },
  };
  const ret = new Uint8Array([0xc0, 0x03, 0x5f, 0xd6]);
  assert.equal(runMiniArm64EmuWasm(ret, { wasmExports: trapping }), null);
  assert.equal(getFallbackCount('EMU_WASM_EXCEPTION'), 1);
  assert.notEqual(getHexEngineExports(wasm), before);

  const healthy = getHexEngineExports(wasm);
  recordFallback('MBA_WASM_EXCEPTION');
  assert.notEqual(getHexEngineExports(wasm), healthy, 'a report without an error object counts as a trap');
});

test('REG-WASM-TRAP-RESIDENT-STATE: a scan session does not outlive its instance', () => {
  const session = wasmCreateArm64ProgramScanSession({ rangeStart: 0x1000n, totalWords: 8 });
  assert.ok(session);
  recordFallback('other_module:wasm_exception', new WebAssembly.RuntimeError('unreachable'));
  let rows = 0;
  assert.throws(() => session.scanChunk(new Uint32Array(8), 8, () => { rows += 1; }), /session_disposed/);
  assert.equal(rows, 0);
  const next = wasmCreateArm64ProgramScanSession({ rangeStart: 0x1000n, totalWords: 8 });
  assert.ok(next, 'a new session must open on the fresh instance');
  next.scanChunk(new Uint32Array(8), 8, () => { rows += 1; });
  assert.equal(rows, 1);
  next.dispose();
});

test('REG-HEXSIG-STALE-MOUNT: a mounted pack is mounted again on the fresh instance', () => {
  const pattern = new Uint8Array(32);
  for (let i = 0; i < 32; i += 4) pattern.set([0x1f, 0x20, 0x03, 0xd5], i);
  const pack = encodeHsig1Pack({ entries: [{
    symbolName: 'sig_probe', pattern, mask: new Uint8Array(32).fill(0xff), length: 32, prologueLen: 32, archId: 1,
  }] });
  const mounted = mountHexSigPackToWasm(pack);
  assert.ok(mounted);
  const expected = mounted.matchFn(pattern, 1);
  const old = getHexEngineExports(wasm);
  recordFallback('other_module:wasm_exception', new WebAssembly.RuntimeError('unreachable'));
  new Uint8Array(old.memory.buffer).fill(0xff);
  assert.deepEqual(mounted.matchFn(pattern, 1), expected);
  assert.equal(expected.engine, 'wasm');
  assert.equal(expected.symbolName, 'sig_probe');
  assert.notEqual(getHexEngineExports(wasm), old);
});

test('REG-WASM-PRIVATE: a trapped owner query retires only its resident instance', async t => {
  const { withOwnerTable } = await import('../js/core/wasm-auto-batch.js');
  const { isRetiredEngine } = await import('../js/core/wasm-scratch.js');
  const shared = getHexEngineExports(wasm);
  const table = { rows: new Uint32Array(10), data: new Uint32Array(6) };
  const Native = WebAssembly.Instance;
  const residents = [];
  t.mock.method(WebAssembly, 'Instance', function (module) {
    const instance = new Native(module);
    residents.push(instance.exports);
    return instance;
  });
  const query = callback => withOwnerTable(table, 16, 39, callback);
  assert.throws(() => query(() => { throw new WebAssembly.RuntimeError('owner'); }), { code: 'AUTO_WASM_REQUIRED' });
  assert.equal(getFallbackCount('auto_structure.39:invalid_query'), 1);
  assert.equal(getHexEngineExports(wasm), shared);
  assert.equal(isRetiredEngine(residents[0]), true);
  assert.equal(query(() => 7), 7);
  assert.equal(residents.length, 2);
  recordFallback('test:wasm_exception');
  assert.notEqual(getHexEngineExports(wasm), shared);
  assert.equal(query(() => 8), 8);
  assert.equal(residents.length, 3, 'only the shared instance was replaced');
});

const scanOptions = { rangeStart: 0x1000n, totalWords: 1, isolateIfBusy: true };
const scanOne = session => session.scanChunk(Uint32Array.of(0xd503201f), 1, () => {});

for (const phase of ['constructor', 'init', 'chunk', 'cleanup']) {
  test('REG-WASM-PRIVATE: foreground ' + phase + ' trap preserves parked scan', async t => {
    const { isRetiredEngine } = await import('../js/core/wasm-scratch.js');
    const shared = getHexEngineExports(wasm);
    const parked = wasmCreateArm64ProgramScanSession(scanOptions);
    const Native = WebAssembly.Instance;
    let isolated, resets = 0;
    function fail() { throw new WebAssembly.RuntimeError(phase); }
    t.mock.method(WebAssembly, 'Instance', function (module) {
      if (phase === 'constructor') fail();
      const ex = new Native(module).exports;
      isolated = { ...ex,
        hex_engine_init: phase === 'init' ? fail : ex.hex_engine_init,
        hex_arm64_program_scan_chunk: phase === 'chunk' ? fail : ex.hex_arm64_program_scan_chunk,
        hex_engine_scratch_reset() {
          if (++resets === 2 && phase === 'cleanup') fail();
          ex.hex_engine_scratch_reset();
        },
      };
      return { exports: isolated };
    });
    const foreground = wasmCreateArm64ProgramScanSession(scanOptions);
    if (phase === 'constructor' || phase === 'init') assert.equal(foreground, null);
    else {
      assert.throws(() => scanOne(foreground), error => {
        // scan-core.js reports the rethrown error on its manual retry.
        recordFallback('program_scan:parallel_retry', error);
        return /chunk|scratch_reset/.test(error.message);
      });
      assert.throws(() => scanOne(foreground), /session_disposed/);
      assert.equal(getFallbackCount('program_scan:parallel_retry'), 1);
      assert.equal(resets, phase === 'chunk' ? 1 : 2);
    }
    if (isolated) assert.equal(isRetiredEngine(isolated), true);
    assert.equal(getHexEngineExports(wasm), shared);
    scanOne(parked);
    parked.dispose();
  });
}

test('REG-WASM-PRIVATE: a shared trap leaves the foreground session live', () => {
  const parked = wasmCreateArm64ProgramScanSession(scanOptions);
  const foreground = wasmCreateArm64ProgramScanSession(scanOptions);
  recordFallback('test:wasm_exception');
  assert.throws(() => scanOne(parked), /session_disposed/);
  scanOne(foreground);
  foreground.dispose();
});

test('REG-WASM-RETIRED: invalidation blocks stale cleanup, brokers, leases and late traps', async () => {
  const { getPageBroker, tryEnsureWasmMemoryCapacity } = await import('../js/core/wasm-page-broker.js');
  const { isRetiredEngine, resetScratchSafe, recordBridgeFailure } = await import('../js/core/wasm-scratch.js');
  const ex = engine.getHexEngineExports(wasm);
  const memory = ex.memory;
  const broker = getPageBroker(memory, { heapBase: 128 });
  const lease = broker.acquire(16);
  trap();
  assert.equal(isRetiredEngine(ex), true);
  assert.equal(resetScratchSafe(ex, 'held'), false);
  const fresh = engine.getHexEngineExports(wasm);
  recordBridgeFailure(ex, 'held:late', new WebAssembly.RuntimeError('late'));
  assert.equal(engine.getHexEngineExports(wasm), fresh);
  for (const access of [() => broker.buffer, () => broker.generation, () => broker.acquire(4),
    () => broker.ensureCapacity(1), () => getPageBroker(memory), lease.buffer, lease.u8, lease.u32, lease.dataView]) {
    assert.throws(access, { code: 'WASM_ENGINE_RETIRED' });
  }
  assert.equal(tryEnsureWasmMemoryCapacity(memory, 1), false);
  lease.release();
  assert.equal(broker.activeLeaseCount, 0);
  assert.equal(getPageBroker(fresh.memory).byteLength, 65536);
});

test('REG-WASM-RETIRED: worker scans and symbol registration reject stale exports before lookup', async () => {
  const { scanWorkerStrings, scanWorkerNumbers } = await import('../js/core/worker-scans-wasm.js');
  const { registerDecompileTarget } = await import('../js/core/hex-engine-bridge.js');
  const { recordBridgeFailure } = await import('../js/core/wasm-scratch.js');
  let reads = 0;
  const ex = {
    get hex_worker_strings() { ++reads; },
    get hex_number_search() { ++reads; },
    get hex_engine_user_ctx_add_name() { ++reads; return () => 0; },
  };
  recordBridgeFailure(ex, 'test:worker', new WebAssembly.RuntimeError('stale'));
  const options = { read: async () => new Uint8Array(4), cancelled: () => false, cap: 1 };
  assert.equal(await scanWorkerStrings(() => ex, { ...options, min: 2, total: 4n, blockSize: 4 }), null);
  await assert.rejects(scanWorkerNumbers(() => ex, { ...options, number: { narrow: 1, wide: 1n },
    region: { size: 4, vmAddr: 0n }, autoWasm: true }), { code: 'AUTO_WASM_REQUIRED' });
  assert.equal(registerDecompileTarget(ex, 0n, { ptr: 8, len: 1 }, () => false), false);
  assert.equal(reads, 0);
});

test('REG-WASM-PRIVATE: a standalone scanner trap cannot invalidate a different memory', async () => {
  const { withScannerScratch, isRetiredEngine } = await import('../js/core/wasm-scratch.js');
  const shared = engine.getHexEngineExports(wasm);
  const isolated = new WebAssembly.Instance(engine.getHexEngineWasmModule()).exports;
  assert.throws(() => withScannerScratch(isolated, 'test_scanner', () => isolated.boom()), WebAssembly.RuntimeError);
  assert.equal(isRetiredEngine(isolated), true);
  assert.equal(engine.getHexEngineExports(wasm), shared);
  const alias = { ...shared };
  assert.throws(() => withScannerScratch(alias, 'test_scanner', () => alias.boom()), WebAssembly.RuntimeError);
  assert.equal(isRetiredEngine(shared), true);
  assert.notEqual(engine.getHexEngineExports(wasm), shared);
});

test('REG-WASM-RETIRED: direct loader invalidation releases the shared scan slot', async () => {
  const { invalidateHexEngineInstanceOnTrap } = await import('../js/core/hex-engine-wasm.js');
  const held = wasmCreateArm64ProgramScanSession({ totalWords: 1 });
  assert.ok(held);
  invalidateHexEngineInstanceOnTrap();
  const replacement = wasmCreateArm64ProgramScanSession({ totalWords: 1 });
  assert.ok(replacement);
  assert.throws(() => scanOne(held), /session_disposed/);
  held.dispose();
  scanOne(replacement);
  replacement.dispose();
});

test('REG-WASM-RETIRED: a toJSON callback cannot resume on stale identity scratch', async () => {
  const { wasmStableStringify } = await import('../js/core/hex-engine-bridge.js');
  const { recordBridgeFailure } = await import('../js/core/wasm-scratch.js');
  const ex = getHexEngineExports(wasm);
  const value = { toJSON() {
    recordBridgeFailure(ex, 'test:identity', new WebAssembly.RuntimeError('nested identity'));
    return { a: 1 };
  } };
  assert.equal(wasmStableStringify(value), null);
  assert.equal(wasmStableStringify({ a: 1 }), '{"a":1}');
});

test('REG-WASM-RETIRED: a worker filter trap stops the UTF-16 pass and teardown', async () => {
  const { scanWorkerStrings } = await import('../js/core/worker-scans-wasm.js');
  const { recordBridgeFailure } = await import('../js/core/wasm-scratch.js');
  const native = getHexEngineExports(wasm);
  let trapped = false, reentry = 0;
  const ex = { ...native,
    hex_worker_strings(...args) {
      if (trapped) ++reentry;
      return native.hex_worker_strings(...args);
    },
    hex_engine_scratch_reset() {
      if (trapped) ++reentry;
      native.hex_engine_scratch_reset();
    },
  };
  const result = await scanWorkerStrings(() => ex, {
    vmAddr: 0n, total: 8n, blockSize: 8, min: 4, cap: 5, cancelled: () => false,
    read: async () => new TextEncoder().encode('ABCDEFG\0'),
    filter: { start: 0n, end: 8n, exclude() {
      trapped = true;
      recordBridgeFailure(ex, 'test:filter', new WebAssembly.RuntimeError('nested filter'));
      return false;
    } },
  });
  assert.equal(trapped, true);
  assert.equal(result, null);
  assert.equal(reentry, 0);
});

test('REG-WASM-OWNER: direct invalidation fences held scans and leases before reinitialization', async () => {
  const { invalidateHexEngineInstanceOnTrap, getHexEngineWasmModule } = await import('../js/core/hex-engine-wasm.js');
  const { getPageBroker } = await import('../js/core/wasm-page-broker.js');
  const { isRetiredEngine } = await import('../js/core/wasm-scratch.js');
  const ex = getHexEngineExports(wasm);
  const session = wasmCreateArm64ProgramScanSession(scanOptions);
  const broker = getPageBroker(ex.memory);
  const lease = broker.acquire(8);
  lease.u8().fill(7);
  assert.ok(session);
  invalidateHexEngineInstanceOnTrap();
  assert.throws(() => scanOne(session), /session_disposed/);
  assert.throws(lease.u8, { code: 'WASM_ENGINE_RETIRED' });
  assert.equal(isRetiredEngine(ex), true);
  assert.equal(broker.tryEnsureCapacity(1).ok, false);
  assert.equal(getHexEngineWasmModule(), null, 'checking a stale lease cannot instantiate a replacement');
  lease.release();
  session.dispose();
});

test('REG-WASM-OWNER: a separate scanner cannot evict the production singleton', async () => {
  const { recordBridgeFailure, isRetiredEngine } = await import('../js/core/wasm-scratch.js');
  const shared = getHexEngineExports(wasm);
  const session = wasmCreateArm64ProgramScanSession(scanOptions);
  const other = { memory: new WebAssembly.Memory({ initial: 1 }) };
  recordBridgeFailure(other, 'test:scanner', new WebAssembly.RuntimeError('scanner'));
  assert.equal(isRetiredEngine(other), true);
  assert.ok(getHexEngineExports(wasm) === shared);
  scanOne(session);
  session.dispose();
});

test('REG-WASM-OWNER: raw duplicate trap is counted twice but claimed once', async () => {
  const { recordBridgeFailure } = await import('../js/core/wasm-scratch.js');
  const first = getHexEngineExports(wasm);
  const trap = new WebAssembly.RuntimeError('repeated trap');
  recordFallback('test:raw', trap);
  const second = getHexEngineExports(wasm);
  assert.ok(first !== second);
  recordFallback('test:raw', trap);
  assert.equal(getFallbackCount('test:raw'), 2);
  assert.ok(getHexEngineExports(wasm) === second);
  recordBridgeFailure(second, 'test:outer', trap);
  assert.ok(getHexEngineExports(wasm) === second);
});

test('REG-WASM-OWNER: outer catch cannot charge a private failure to shared memory', async () => {
  const { recordBridgeFailure, isRetiredEngine } = await import('../js/core/wasm-scratch.js');
  const { withOwnerTable } = await import('../js/core/wasm-auto-batch.js');
  const shared = getHexEngineExports(wasm);
  const table = { rows: new Uint32Array(10), data: new Uint32Array(6) };
  const trap = new WebAssembly.RuntimeError('private trap');
  assert.throws(() => withOwnerTable(table, 16, 39, () => { throw trap; }), { code: 'AUTO_WASM_REQUIRED' });
  recordBridgeFailure(shared, 'test:outer', trap);
  assert.equal(getFallbackCount('auto_structure.39:invalid_query'), 1);
  assert.equal(getFallbackCount('test:outer'), 1);
  assert.equal(isRetiredEngine(shared), false);
  assert.ok(getHexEngineExports(wasm) === shared);
});

test('REG-WASM-OWNER: aliases cannot reset retired scratch', async () => {
  const { resetScratchSafe, isRetiredEngine } = await import('../js/core/wasm-scratch.js');
  let calls = 0;
  const alias = { ...getHexEngineExports(wasm), hex_engine_scratch_reset() { calls++; } };
  telemetry.getWasmCallTotal();
  assert.equal(isRetiredEngine(alias), false, 'reading counters alone never retires a live engine');
  recordFallback('test:alias', new WebAssembly.RuntimeError('retire shared'));
  assert.equal(isRetiredEngine(alias), true);
  assert.equal(resetScratchSafe(alias, 'test'), false);
  assert.equal(calls, 0);
});

test('REG-WASM-OWNER: input accessors run before borrowing program scan scratch', t => {
  const Native = WebAssembly.Instance;
  let nativeCalls = 0, resets = 0;
  t.mock.method(WebAssembly, 'Instance', function(module, imports) {
    const ex = new Native(module, imports).exports;
    return { exports: { ...ex,
      hex_arm64_program_scan_chunk(...args) { ++nativeCalls; return ex.hex_arm64_program_scan_chunk(...args); },
      hex_engine_scratch_reset() { ++resets; ex.hex_engine_scratch_reset(); },
    } };
  });
  for (const key of ['buffer', 'byteOffset']) {
    const session = wasmCreateArm64ProgramScanSession(scanOptions);
    const words = Uint32Array.of(0xd503201f);
    const value = words[key];
    const before = resets;
    Object.defineProperty(words, key, { get() {
      recordFallback('test:accessor', new WebAssembly.RuntimeError('nested trap'));
      return value;
    } });
    assert.throws(() => session.scanChunk(words, 1, () => assert.fail('stale output')), /session_disposed/);
    assert.equal(nativeCalls, 0);
    assert.equal(resets, before);
    session.dispose();
  }
});

test('REG-WASM-OWNER: input buffer is read once, never from inside a borrowed scan', () => {
  const session = wasmCreateArm64ProgramScanSession(scanOptions);
  const words = Uint32Array.of(0xd503201f);
  const buffer = words.buffer;
  let reads = 0, rows = 0;
  Object.defineProperty(words, 'buffer', { get() {
    if (++reads === 2) recordFallback('test:second', new WebAssembly.RuntimeError('second read'));
    return buffer;
  } });
  session.scanChunk(words, 1, () => ++rows);
  assert.equal(reads, 1);
  assert.equal(rows, 1);
  session.dispose();
});

test('REG-WASM-OWNER: verified-import callback retires exports before prototype registration', async () => {
  const { registerDecompileTarget } = await import('../js/core/hex-engine-bridge.js');
  const { recordBridgeFailure } = await import('../js/core/wasm-scratch.js');
  let names = 0, checks = 0, protos = 0;
  const ex = {
    hex_engine_user_ctx_add_name() { ++names; return 0; },
    hex_engine_user_ctx_add_call_proto() { ++protos; return 0; },
  };
  assert.equal(registerDecompileTarget(ex, 0n, { ptr: 8, len: 1 }, () => {
    ++checks;
    recordBridgeFailure(ex, 'test:registration', new WebAssembly.RuntimeError('nested'));
    return true;
  }), false);
  assert.deepEqual([names, checks, protos], [1, 1, 0]);
});

test('REG-WASM-STRING-INPUT: worker accessors retire the engine before scratch or memory access', async () => {
  const { scanWorkerStrings } = await import('../js/core/worker-scans-wasm.js');
  const { recordBridgeFailure } = await import('../js/core/wasm-scratch.js');
  for (const key of ['reserve', 'start', 'end', 'exclude', 'buffer', 'byteOffset', 'length']) {
    const native = getHexEngineExports(wasm);
    const reads = [];
    let trapped = false;
    const ex = { ...native,
      get memory() { if (trapped) reads.push('memory'); return native.memory; },
      hex_worker_strings(...args) { if (trapped) reads.push('worker'); return native.hex_worker_strings(...args); },
      hex_engine_scratch_reset() { if (trapped) reads.push('reset'); native.hex_engine_scratch_reset(); },
      hex_engine_scratch_alloc(n) { if (trapped) reads.push('alloc'); return native.hex_engine_scratch_alloc(n); },
    };
    const bytes = new TextEncoder().encode('ABCDEFG\0');
    const filter = { start: 0n, end: 8n, reserve: 0, exclude: () => false };
    const target = key in filter ? filter : bytes;
    const value = target[key];
    Object.defineProperty(target, key, { get() {
      if (!trapped) recordBridgeFailure(ex, 'test:worker_input', new WebAssembly.RuntimeError(key));
      trapped = true;
      return value;
    } });
    const result = await scanWorkerStrings(() => ex, {
      vmAddr: 0n, total: 8n, blockSize: 8, min: 4, cap: 5, cancelled: () => false,
      read: async () => bytes, filter, progress() {}, yieldTask() {},
    });
    assert.equal(trapped, true, key);
    assert.deepEqual(reads, [], key);
    assert.equal(result, null, key);
  }
});

test('REG-WASM-SETUP: entryKills and map size getters leave no scratch or native calls after retirement', t => {
  const Native = WebAssembly.Instance;
  let retired = false;
  const calls = [];
  t.mock.method(WebAssembly, 'Instance', function(module, imports) {
    const ex = new Native(module, imports).exports;
    return { exports: { ...ex,
      hex_engine_scratch_reset() { if (retired) calls.push('reset'); ex.hex_engine_scratch_reset(); },
      hex_engine_scratch_alloc(n) { if (retired) calls.push('alloc'); return ex.hex_engine_scratch_alloc(n); },
      hex_arm64_program_scan_init(...args) {
        if (retired) calls.push('init');
        return ex.hex_arm64_program_scan_init(...args);
      },
      hex_arm64_program_scan_add_func_starts(...args) {
        if (retired) calls.push('starts');
        return ex.hex_arm64_program_scan_add_func_starts(...args);
      },
      get hex_arm64_program_scan_add_entry_kills() {
        if (retired) calls.push('lookup');
        return (...args) => {
          if (retired) calls.push('entry_kills');
          return ex.hex_arm64_program_scan_add_entry_kills(...args);
        };
      },
    } };
  });
  for (const key of ['rangeStart', 'functionStarts', '0', 'entryKills', 'entries', 'size']) {
    retired = false;
    const map = new Map([[scanOptions.rangeStart, [1]]]);
    const starts = [scanOptions.rangeStart];
    const opts = { ...scanOptions, entryKills: map, functionStarts: starts };
    const target = key === '0' ? starts : key in map ? map : opts;
    const value = target[key];
    Object.defineProperty(target, key, { get() {
      recordFallback('test:setup', new WebAssembly.RuntimeError(key));
      retired = true;
      return value;
    } });
    assert.equal(wasmCreateArm64ProgramScanSession(opts), null);
    assert.equal(retired, true);
    assert.deepEqual(calls, [], key);
  }
});

test('REG-WASM-STARTS-SNAPSHOT: retired scratch stays unchanged and later address getters never run', () => {
  const ex = getHexEngineExports(wasm);
  ex.hex_engine_scratch_reset();
  const ptr = ex.hex_engine_scratch_alloc(16);
  assert.ok(ptr);
  const scratch = new BigUint64Array(ex.memory.buffer, ptr, 2);
  scratch.set([41n, 42n]);
  ex.hex_engine_scratch_reset();
  let second = 0;
  const functionStarts = {
    length: 2,
    get 0() {
      recordFallback('test:starts', new WebAssembly.RuntimeError('retire while reading starts'));
      return 4n;
    },
    get 1() { ++second; return 8n; },
  };
  assert.equal(wasmCreateArm64ProgramScanSession({ ...scanOptions, functionStarts }), null);
  assert.deepEqual([...scratch], [41n, 42n]);
  assert.equal(second, 0);
});
