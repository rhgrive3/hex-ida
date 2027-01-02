/**
 * x86_64 WASM Coverage & JS-Parity Audit Test Suite.
 *
 * Verifies real x86_64 machine code routed through `decompile()` -> WASM:
 *   1. SysV AMD64 arithmetic + branch + loop (`rdi`/`rsi` -> `a1`/`a2`)
 *   2. Microsoft x64 / Win64 (`rcx`/`rdx` -> `a1`/`a2`) via `abiId`, `abi`, and `platform`
 *   3. Function with call + stack frame (SysV AMD64 and Win64)
 *   4. `funcName` sanitization and `notes` gating
 *   5. `HEX_EMIT_FLAG_JS_PARITY` parity and determinism across repeated calls
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { decompile } from '../../js/decompile.js';
import {
  HEX_EMIT_FLAG_JS_PARITY,
  isWasmEngineAvailable,
  wasmDecompileX86_64Function,
} from '../../js/core/hex-engine-bridge.js';
import { getHexEngineExports } from '../../js/core/hex-engine-wasm.js';
import {
  getFallbackCount,
  getWasmCallCount,
  resetAllTelemetry,
} from '../../js/core/wasm-telemetry.js';

function makeX86Model(chunks, baseAddr = 0x401000n, extra = {}) {
  let pc = baseAddr;
  const instructions = chunks.map((bytes) => {
    const rawBytes = new Uint8Array(bytes);
    const ins = {
      address: pc,
      rawBytes,
      arch: 'x86_64',
      // Minimal compatibility fields so JS fallback tests do not throw on undefined arrays.
      writes: [],
      reads: [],
      mnemonic: 'nop',
      operands: '',
    };
    pc += BigInt(rawBytes.length);
    return ins;
  });
  return { arch: 'x86_64', instructions, ...extra };
}

function concatChunks(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function hasNonEmptySourceMap(result) {
  if (Array.isArray(result?.sourceMap) && result.sourceMap.length > 0) return true;
  if (Array.isArray(result?.lines)) {
    return result.lines.some((line) => (
      (Array.isArray(line?.source?.addresses) && line.source.addresses.length > 0)
      || line?.addr != null
      || line?.address != null
    ));
  }
  return false;
}

function runDirectWasmX86_64(bytes, baseAddr, abiId, emitFlags) {
  const ex = getHexEngineExports();
  assert.ok(ex && typeof ex.hex_engine_decompile_x86_64 === 'function', 'unified WASM must export hex_engine_decompile_x86_64');
  ex.hex_engine_scratch_reset();
  const ptr = ex.hex_engine_scratch_alloc(bytes.length);
  assert.ok(ptr > 0, 'scratch allocation must succeed');
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  const status = ex.hex_engine_decompile_x86_64(ptr, bytes.length, BigInt(baseAddr), 0, 0, abiId >>> 0, emitFlags >>> 0);
  assert.equal(status, 0, `hex_engine_decompile_x86_64 expected HEX_OK (0), got ${status}`);
  const textPtr = ex.hex_x86_64_decomp_get_text_ptr();
  const textLen = ex.hex_x86_64_decomp_get_text_len();
  assert.ok(textPtr > 0 && textLen > 0, 'WASM output buffer must be non-empty');
  return new TextDecoder().decode(new Uint8Array(ex.memory.buffer, textPtr, textLen));
}

// ---------------------------------------------------------------------------
// 1. SysV AMD64 arithmetic + branch + loop (rdi/rsi -> a1/a2)
// ---------------------------------------------------------------------------
test('x86_64 WASM via decompile(): SysV AMD64 arithmetic + branch maps rdi/rsi to a1/a2', () => {
  assert.equal(isWasmEngineAvailable(), true, 'unified WASM engine must be available');
  resetAllTelemetry();

  // SysV AMD64:
  //   0x401000: cmp rdi, rsi          (48 39 f7)
  //   0x401003: jle +5                (7e 05) -> 0x40100a
  //   0x401005: lea rax, [rdi + rsi]  (48 8d 04 37)
  //   0x401009: ret                   (c3)
  //   0x40100a: mov rax, rsi          (48 89 f0)
  //   0x40100d: sub rax, rdi          (48 29 f8)
  //   0x401010: ret                   (c3)
  const model = makeX86Model([
    [0x48, 0x39, 0xf7],
    [0x7e, 0x05],
    [0x48, 0x8d, 0x04, 0x37],
    [0xc3],
    [0x48, 0x89, 0xf0],
    [0x48, 0x29, 0xf8],
    [0xc3],
  ], 0x401000n);

  const res = decompile(model, { name: 'sysv_branch_arith', abi: 'sysv-amd64' });
  assert.equal(res.wasmAccelerated, true, 'SysV arithmetic+branch must run via WASM');
  assert.ok(res.pseudocode.includes('sysv_branch_arith(uint64 a1, uint64 a2)'), `expected a1/a2 signature, got:\n${res.pseudocode}`);
  assert.match(res.pseudocode, /if\s*\((?:\(int64\)\s*)?a1\s*<=\s*(?:\(int64\)\s*)?a2\)/, 'expected structured if (a1 <= a2) branch');
  assert.match(res.pseudocode, /a1\s*\+\s*a2/, 'expected arithmetic a1 + a2');
  assert.match(res.pseudocode, /-\s*a1/, 'expected subtraction of a1');
  assert.ok(Array.isArray(res.lines) && res.lines.length > 0, 'lines must be populated');
  assert.ok(hasNonEmptySourceMap(res), 'sourceMap must be populated');
  assert.equal(getWasmCallCount('x86_64_decompile'), 1);
  assert.equal(getWasmCallCount('decompile_result_wasm'), 1);
});

test('x86_64 WASM via decompile(): SysV AMD64 loop with rdi/rsi maps to a1/a2 and emits structured loop', () => {
  resetAllTelemetry();

  // SysV AMD64 loop:
  //   0x401100: xor eax, eax          (31 c0)
  //   0x401102: test rsi, rsi         (48 85 f6)
  //   0x401105: jle +12               (7e 0c) -> 0x401113
  //   0x401107: add rax, rdi          (48 01 f8)
  //   0x40110a: sub rsi, 1            (48 83 ee 01)
  //   0x40110e: test rsi, rsi         (48 85 f6)
  //   0x401111: jg -12                (7f f4) -> 0x401107
  //   0x401113: ret                   (c3)
  const model = makeX86Model([
    [0x31, 0xc0],
    [0x48, 0x85, 0xf6],
    [0x7e, 0x0c],
    [0x48, 0x01, 0xf8],
    [0x48, 0x83, 0xee, 0x01],
    [0x48, 0x85, 0xf6],
    [0x7f, 0xf4],
    [0xc3],
  ], 0x401100n);

  const res = decompile(model, { name: 'sysv_loop_sum', abiId: 0 });
  assert.equal(res.wasmAccelerated, true, 'SysV loop must run via WASM');
  assert.ok(res.pseudocode.includes('sysv_loop_sum(uint64 a1, uint64 a2)'), `expected a1/a2 signature, got:\n${res.pseudocode}`);
  assert.match(res.pseudocode, /\bwhile\s*\(/, 'expected structured while loop');
  assert.match(res.pseudocode, /\ba1\b/, 'loop body must reference a1 (rdi)');
  assert.match(res.pseudocode, /\ba2\b/, 'loop guard/step must reference a2 (rsi)');
  assert.ok(hasNonEmptySourceMap(res), 'loop output must carry sourceMap');
  assert.equal(getWasmCallCount('x86_64_decompile'), 1);
});

// ---------------------------------------------------------------------------
// 2. Microsoft x64 / Win64 (rcx/rdx -> a1/a2) via abiId, abi, and platform
// ---------------------------------------------------------------------------
test('x86_64 WASM via decompile(): Microsoft x64 Win64 maps rcx/rdx to a1/a2 across abiId, abi, and platform hints', () => {
  // Win64 arithmetic + branch:
  //   cmp rcx, rdx         (48 39 d1)
  //   jle +5               (7e 05)
  //   lea rax, [rcx + rdx] (48 8d 04 11)
  //   ret                  (c3)
  //   mov rax, rdx         (48 89 d0)
  //   sub rax, rcx         (48 29 c8)
  //   ret                  (c3)
  const win64Chunks = [
    [0x48, 0x39, 0xd1],
    [0x7e, 0x05],
    [0x48, 0x8d, 0x04, 0x11],
    [0xc3],
    [0x48, 0x89, 0xd0],
    [0x48, 0x29, 0xc8],
    [0xc3],
  ];

  const win64Cases = [
    ['opts.abiId=1', { name: 'win64_by_id', abiId: 1 }, {}],
    ['opts.abi=microsoft-x64', { name: 'win64_by_ms', abi: 'microsoft-x64' }, {}],
    ['opts.abi=win64', { name: 'win64_by_win64', abi: 'win64' }, {}],
    ['opts.platform=windows', { name: 'win64_by_plat', platform: 'windows' }, {}],
    ['model.platform=pe', { name: 'win64_by_pe' }, { platform: 'pe' }],
    ['model.profile.platform=windows', { name: 'win64_by_prof' }, { profile: { platform: 'windows' } }],
    ['abiId=1 overrides abi=sysv-amd64', { name: 'win64_id_wins', abiId: 1, abi: 'sysv-amd64' }, {}],
  ];

  for (const [label, opts, modelExtra] of win64Cases) {
    const model = makeX86Model(win64Chunks, 0x140001000n, modelExtra);
    const res = decompile(model, opts);
    assert.equal(res.wasmAccelerated, true, `${label}: must run via WASM`);
    assert.ok(
      res.pseudocode.includes(`${opts.name}(uint64 a1, uint64 a2)`),
      `${label}: expected 2-arg Win64 signature (rcx->a1, rdx->a2), got:\n${res.pseudocode}`,
    );
    assert.match(res.pseudocode, /if\s*\((?:\(int64\)\s*)?a1\s*<=\s*(?:\(int64\)\s*)?a2\)/, `${label}: expected Win64 branch condition on a1/a2`);
    assert.ok(hasNonEmptySourceMap(res), `${label}: must carry sourceMap`);
  }

  // Contrast: same rcx/rdx bytes under SysV AMD64 map to a4 (rcx) and a3 (rdx).
  const sysvContrast = decompile(
    makeX86Model(win64Chunks, 0x140001000n),
    { name: 'sysv_contrast', abiId: 0, platform: 'windows' },
  );
  assert.equal(sysvContrast.wasmAccelerated, true);
  assert.ok(
    sysvContrast.pseudocode.includes('sysv_contrast(uint64 a1, uint64 a2, uint64 a3, uint64 a4)'),
    `abiId=0 must override platform=windows and map rcx/rdx to a4/a3, got:\n${sysvContrast.pseudocode}`,
  );
  assert.match(sysvContrast.pseudocode, /if\s*\((?:\(int64\)\s*)?a4\s*<=\s*(?:\(int64\)\s*)?a3\)/);
});

// ---------------------------------------------------------------------------
// 3. Function with call + stack frame (SysV AMD64 and Win64)
// ---------------------------------------------------------------------------
test('x86_64 WASM via decompile(): function with call + stack frame decompiles cleanly for SysV and Win64', () => {
  resetAllTelemetry();

  // SysV AMD64 function with stack frame + direct call:
  //   0x402000: push rbp                 (55)
  //   0x402001: mov rbp, rsp             (48 89 e5)
  //   0x402004: sub rsp, 0x10            (48 83 ec 10)
  //   0x402008: mov [rbp - 8], rdi       (48 89 7d f8)
  //   0x40200c: mov rdi, rsi             (48 89 f7)
  //   0x40200f: call 0x403000            (e8 ec 0f 00 00)
  //   0x402014: add rax, [rbp - 8]       (48 03 45 f8)
  //   0x402018: leave                    (c9)
  //   0x402019: ret                      (c3)
  const sysvCallModel = makeX86Model([
    [0x55],
    [0x48, 0x89, 0xe5],
    [0x48, 0x83, 0xec, 0x10],
    [0x48, 0x89, 0x7d, 0xf8],
    [0x48, 0x89, 0xf7],
    [0xe8, 0xec, 0x0f, 0x00, 0x00],
    [0x48, 0x03, 0x45, 0xf8],
    [0xc9],
    [0xc3],
  ], 0x402000n);

  const sysvRes = decompile(sysvCallModel, { name: 'sysv_call_frame', abi: 'sysv-amd64' });
  assert.equal(sysvRes.wasmAccelerated, true, 'SysV call+frame must run via WASM');
  assert.ok(sysvRes.pseudocode.includes('sub_403000('), `expected direct call to sub_403000, got:\n${sysvRes.pseudocode}`);
  assert.ok(sysvRes.pseudocode.includes('__hex_stack'), 'stack frame must materialize __hex_stack');
  assert.ok(sysvRes.pseudocode.includes('uint64 rdi = a1;'), 'SysV must bind rdi = a1');
  assert.ok(sysvRes.pseudocode.includes('uint64 rsi = a2;'), 'SysV must bind rsi = a2');
  assert.ok(sysvRes.pseudocode.includes('return rax;'), 'must return rax');
  assert.ok(hasNonEmptySourceMap(sysvRes), 'SysV call+frame must carry sourceMap');

  // Win64 function with stack frame + shadow space + direct call:
  //   0x140002000: push rbp              (55)
  //   0x140002001: mov rbp, rsp          (48 89 e5)
  //   0x140002004: sub rsp, 0x20         (48 83 ec 20)
  //   0x140002008: mov [rbp - 8], rcx    (48 89 4d f8)
  //   0x14000200c: mov rcx, rdx          (48 89 d1)
  //   0x14000200f: call 0x140003000      (e8 ec 0f 00 00)
  //   0x140002014: add rax, [rbp - 8]    (48 03 45 f8)
  //   0x140002018: leave                 (c9)
  //   0x140002019: ret                   (c3)
  const win64CallModel = makeX86Model([
    [0x55],
    [0x48, 0x89, 0xe5],
    [0x48, 0x83, 0xec, 0x20],
    [0x48, 0x89, 0x4d, 0xf8],
    [0x48, 0x89, 0xd1],
    [0xe8, 0xec, 0x0f, 0x00, 0x00],
    [0x48, 0x03, 0x45, 0xf8],
    [0xc9],
    [0xc3],
  ], 0x140002000n);

  const win64Res = decompile(win64CallModel, { name: 'win64_call_frame', platform: 'windows' });
  assert.equal(win64Res.wasmAccelerated, true, 'Win64 call+frame must run via WASM');
  assert.ok(win64Res.pseudocode.includes('sub_140003000('), `expected direct call to sub_140003000, got:\n${win64Res.pseudocode}`);
  assert.ok(win64Res.pseudocode.includes('uint64 rcx = a1;'), 'Win64 must bind rcx = a1');
  assert.ok(win64Res.pseudocode.includes('uint64 rdx = a2;'), 'Win64 must bind rdx = a2');
  assert.ok(win64Res.pseudocode.includes('sub_140003000(rcx, rdx, r8, r9)'), 'Win64 call must pass rcx/rdx/r8/r9');
  assert.ok(hasNonEmptySourceMap(win64Res), 'Win64 call+frame must carry sourceMap');
  assert.equal(getWasmCallCount('x86_64_decompile'), 2);
});

// ---------------------------------------------------------------------------
// 4. funcName sanitization and notes gating
// ---------------------------------------------------------------------------
test('x86_64 WASM via decompile(): funcName sanitization and user notes gating', () => {
  const addModel = makeX86Model([
    [0x89, 0xf8], // mov eax, edi
    [0x01, 0xf0], // add eax, esi
    [0xc3],       // ret
  ], 0x404000n);

  // Empty name -> default sub_0x404000
  const emptyName = decompile(addModel, { name: '' });
  assert.equal(emptyName.wasmAccelerated, true);
  assert.ok(emptyName.pseudocode.includes('sub_0x404000('));

  // Leading underscore stripped; C11 keyword & x86 register names prefixed with fn_
  const underName = decompile(addModel, { name: '_helper_fn' });
  assert.equal(underName.wasmAccelerated, true);
  assert.ok(underName.pseudocode.includes('helper_fn('));

  const kwName = decompile(addModel, { name: 'int' });
  assert.equal(kwName.wasmAccelerated, true);
  assert.ok(kwName.pseudocode.includes('fn_int('));

  const regName = decompile(addModel, { name: 'rax' });
  assert.equal(regName.wasmAccelerated, true);
  assert.ok(regName.pseudocode.includes('fn_rax('));

  // Empty notes store stays WASM-accelerated
  const emptyNotes = {
    names: new Map(),
    comments: new Map(),
    vars: new Map(),
    types: new Map(),
    structs: [],
  };
  const withEmptyNotes = decompile(addModel, { name: 'empty_notes_fn', notes: emptyNotes });
  assert.equal(withEmptyNotes.wasmAccelerated, true, 'empty notes store must not disable WASM');

  // Active notes store intentionally falls back to JS and records decompile:active_user_notes
  resetAllTelemetry();
  const activeNotes = {
    names: new Map([[0x404000n, 'renamed_by_user']]),
    comments: new Map(),
    vars: new Map(),
    types: new Map(),
    structs: [],
    nameOf: (a) => (a === 0x404000n ? 'renamed_by_user' : null),
    typeOf: () => null,
    varName: () => null,
    commentAt: () => null,
  };
  const withActiveNotes = decompile(addModel, { name: 'active_notes_fn', notes: activeNotes });
  assert.equal(withActiveNotes.wasmAccelerated, true, 'active user notes must stay on WASM-first path');
  assert.match(withActiveNotes.pseudocode, /\brenamed_by_user\b/);
  assert.equal(getFallbackCount('decompile:active_user_notes'), 0);
});

// ---------------------------------------------------------------------------
// 5. Parity, HEX_EMIT_FLAG_JS_PARITY, and determinism checks
// ---------------------------------------------------------------------------
test('x86_64 WASM parity & determinism: repeated decompile() calls are byte-identical and match direct bridge', () => {
  const cases = [
    {
      label: 'SysV arithmetic+branch',
      baseAddr: 0x401000n,
      chunks: [
        [0x48, 0x39, 0xf7],
        [0x7e, 0x05],
        [0x48, 0x8d, 0x04, 0x37],
        [0xc3],
        [0x48, 0x89, 0xf0],
        [0x48, 0x29, 0xf8],
        [0xc3],
      ],
      opts: { name: 'det_sysv_branch', abiId: 0 },
      abiId: 0,
    },
    {
      label: 'Win64 arithmetic',
      baseAddr: 0x140001000n,
      chunks: [
        [0x89, 0xc8],
        [0x01, 0xd0],
        [0xc3],
      ],
      opts: { name: 'det_win64_add', abi: 'microsoft-x64' },
      abiId: 1,
    },
    {
      label: 'Call + stack frame (general path)',
      baseAddr: 0x402000n,
      chunks: [
        [0x55],
        [0x48, 0x89, 0xe5],
        [0x48, 0x83, 0xec, 0x10],
        [0x48, 0x89, 0x7d, 0xf8],
        [0x48, 0x89, 0xf7],
        [0xe8, 0xec, 0x0f, 0x00, 0x00],
        [0x48, 0x03, 0x45, 0xf8],
        [0xc9],
        [0xc3],
      ],
      opts: { name: 'det_call_frame', abiId: 0 },
      abiId: 0,
    },
  ];

  resetAllTelemetry();
  for (const tc of cases) {
    const model = makeX86Model(tc.chunks, tc.baseAddr);
    const first = decompile(model, tc.opts);
    const second = decompile(model, tc.opts);
    const third = decompile(model, tc.opts);

    assert.equal(first.wasmAccelerated, true, `${tc.label}: run 1 must be wasmAccelerated`);
    assert.equal(second.wasmAccelerated, true, `${tc.label}: run 2 must be wasmAccelerated`);
    assert.equal(third.wasmAccelerated, true, `${tc.label}: run 3 must be wasmAccelerated`);

    assert.equal(second.pseudocode, first.pseudocode, `${tc.label}: run 2 must be byte-identical to run 1`);
    assert.equal(third.pseudocode, first.pseudocode, `${tc.label}: run 3 must be byte-identical to run 1`);
    assert.deepEqual(second.lines, first.lines, `${tc.label}: lines must be deterministic`);
    assert.deepEqual(second.sourceMap, first.sourceMap, `${tc.label}: sourceMap must be deterministic`);

    // Parity with direct wasmDecompileX86_64Function bridge call.
    const direct = wasmDecompileX86_64Function({
      bytes: concatChunks(tc.chunks),
      baseAddr: tc.baseAddr,
      funcName: tc.opts.name,
      abiId: tc.abiId,
      insns: model.instructions,
    });
    assert.ok(direct, `${tc.label}: direct bridge call must succeed`);
    assert.equal(first.pseudocode, direct.pseudocode, `${tc.label}: decompile() must match direct bridge pseudocode`);
  }

  // Verify HEX_EMIT_FLAG_JS_PARITY behavior on strict vs general WASM emitter paths.
  const strictBytes = new Uint8Array([0x89, 0xf8, 0x01, 0xf0, 0xc3]);
  const strictNoParity = runDirectWasmX86_64(strictBytes, 0x405000n, 0, 0);
  const strictWithParity = runDirectWasmX86_64(strictBytes, 0x405000n, 0, HEX_EMIT_FLAG_JS_PARITY);
  assert.notEqual(
    strictNoParity,
    strictWithParity,
    'strict x86_64 path should reflect HEX_EMIT_FLAG_JS_PARITY (typedef prelude + Allman braces + 4-space indent)',
  );
  assert.ok(strictWithParity.includes('/* hex: fixed-width integer types'), 'strict JS-parity output must include typedef prelude');
  assert.ok(!strictNoParity.includes('/* hex: fixed-width integer types'), 'strict non-parity output omits JS-parity prelude');

  const generalBytes = concatChunks(cases[2].chunks);
  const generalNoParity = runDirectWasmX86_64(generalBytes, 0x402000n, 0, 0);
  const generalWithParity = runDirectWasmX86_64(generalBytes, 0x402000n, 0, HEX_EMIT_FLAG_JS_PARITY);
  assert.equal(
    generalNoParity,
    generalWithParity,
    'general x86_64 path currently ignores emit_flags and produces identical output for 0 and HEX_EMIT_FLAG_JS_PARITY',
  );
});

// REG-X86-DISPLAY: the interactive query needs the native byte emitter.
// A legacy fixed-width model would start on the wrong instruction at 0x112e.
test('interactive x86_64 query sends the exact variable-width function to WASM', async () => {
  const { AnalysisQueryAPI, createAppAnalysisQueryAdapter } = await import('../../js/analysis/query/index.js');
  const start = 0x1129n;
  const region = { id:'text', vmAddr:0x1000n, size:0x1000n, exec:true };
  // GCC -O0 -fno-plt, int add(int a, int b) { return a + b; }
  const { instructions } = makeX86Model([
    [0xf3, 0x0f, 0x1e, 0xfa], [0x55], [0x48, 0x89, 0xe5], [0x89, 0x7d, 0xfc],
    [0x89, 0x75, 0xf8], [0x8b, 0x55, 0xfc], [0x8b, 0x45, 0xf8], [0x01, 0xd0], [0x5d], [0xc3],
  ], start);
  const fn = { start, end:0x1141n };
  const metadata = { bits:64, platform:'sysv', type:3 };
  const state = { architecture:'x86_64', regions:[region], sliceIndex:0, canDisassemble:true };
  let read = { supported:true, found:true, readComplete:true, instructions };
  let decodes = 0;
  const app = {
    store:{ get:key => state[key] },
    symbols:{ functionAt:() => fn, nameAt:() => 'add' },
    backend:{
      gen:1, binaryId:'bin-x86-display', formatId:'elf',
      platformInfo:{ productDescriptor:{ formatMetadata:metadata } },
      async disassembleAt(address, options) {
        assert.equal(address, start);
        assert.equal(options.architecture, 'x86_64');
        assert.equal(options.length, 24);
        decodes++;
        return read;
      },
    },
  };
  const api = new AnalysisQueryAPI(createAppAnalysisQueryAdapter(app));
  const snapshot = await api.snapshot();
  const show = (signal) => api.decompile(snapshot, start, { globalDataDisplay:true, signal });
  const shown = await show();
  assert.equal(shown.value?.wasmAccelerated, true, JSON.stringify(shown.status));
  assert.equal(shown.completeness, 'partial');
  assert.equal(shown.status.reason, 'x86-display-experimental');
  assert.match(shown.value.pseudocode, /uint64 add\(uint64 a1, uint64 a2\)/);
  assert.match(shown.value.pseudocode, /return \(uint64\)\(uint32\)\(a2 \+ a1\);/);
  assert.ok(shown.value.lines.some(line => line.addr === start));
  assert.equal(decodes, 1);
  // Display never becomes a semantic IR or export producer.
  assert.equal((await api.decompile(snapshot, start)).completeness, 'unsupported');
  for (const bad of [
    { readComplete:false }, { instructions:instructions.slice(1) },
    { instructions:instructions.slice(0, -1) }, { instructions:instructions.filter((_, i) => i !== 3) },
  ]) {
    read = { supported:true, found:true, readComplete:true, instructions, ...bad };
    const declined = await show();
    assert.equal(declined.completeness, 'unsupported');
    assert.equal(declined.value, null);
  }
  read = { supported:true, found:true, readComplete:true, instructions };
  await assert.rejects(api.decompile(snapshot, start, { globalDataDisplay:true, autoWasm:true, _engine:'js' }),
    { code:'AUTO_WASM_REQUIRED' });
  const prior = decodes;
  await assert.rejects(show(AbortSignal.abort()), { name:'AbortError' });
  metadata.bits = 32;
  assert.equal((await show()).completeness, 'unsupported');
  metadata.bits = 64;
  metadata.type = 1;
  assert.equal((await show()).completeness, 'unsupported');
  metadata.type = 3;
  fn.end = start + 32769n;
  assert.equal((await show()).completeness, 'unsupported');
  assert.equal(decodes, prior);
});

test('REG-X86-UD2: engine worker and direct display both offer Assembly for rejected bytes', async () => {
  const { AnalysisQueryAPI, createAppAnalysisQueryAdapter } = await import('../../js/analysis/query/index.js');
  const { setMainThreadWasmGuard, isMainThreadWasmGuardEnabled, disposeSharedEngineClient } =
    await import('../../js/platform/engine-worker-client.js');
  const start = 0x401000n;
  const { instructions } = makeX86Model([[0x0f, 0x0b]], start); // ud2
  const state = { architecture:'x86_64', regions:[{ id:'text', vmAddr:start, size:2n, exec:true }] };
  const api = new AnalysisQueryAPI(createAppAnalysisQueryAdapter({
    store:{ get:key => state[key] },
    symbols:{ functionAt:() => ({ start, end:start + 2n }) },
    backend:{
      gen:1, binaryId:'bin-x86-ud2', formatId:'elf',
      platformInfo:{ productDescriptor:{ formatMetadata:{ bits:64, platform:'sysv', type:3 } } },
      disassembleAt:async () => ({ supported:true, found:true, readComplete:true, instructions }),
    },
  }));
  const snapshot = await api.snapshot();
  const previous = isMainThreadWasmGuardEnabled();
  try {
    for (const worker of [false, true]) {
      setMainThreadWasmGuard(worker);
      const result = await api.decompile(snapshot, start, { globalDataDisplay:true });
      assert.equal(result.completeness, 'unsupported');
      assert.equal(result.status.reason, 'x86-display-decode');
      assert.equal(result.value, null);
      await assert.rejects(api.decompile(snapshot, start, { globalDataDisplay:true, autoWasm:true }),
        { code:'AUTO_WASM_REQUIRED' });
    }
  } finally {
    setMainThreadWasmGuard(previous);
    await disposeSharedEngineClient();
  }
});
