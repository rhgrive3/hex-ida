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
