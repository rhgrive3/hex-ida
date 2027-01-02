// #10201: Run node scripts/build-wasm.mjs before local tests. The bundled WASM may lag this source revision.
import test from 'node:test';
import assert from 'node:assert/strict';
import { callAbi, objcStubAbi } from './fixtures/call-abi.mjs';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import {
  HEX_OK,
  HEX_SEC_CLASS_ZEROFILL,
  HEX_SEC_CLASS_RODATA,
  HEX_SEC_CLASS_WRITABLE_DATA,
  HEX_SEC_CLASS_STRING_DATA,
  postprocessWasmGeneralC,
  scanArm64EntryArgRegs,
  inferCallerDefinedArgRegs,
  parseFormatSpecifiers,
  replaceVoidTailReturn,
  lookupCallAbiWasm,
  classifySectionWasm,
  WASM_GENERAL_LIBC_SPECS,
  STANDARD_C_VOID_RETURN_FUNCS,
  STANDARD_C_POSIX_DECLARED,
  wasmCreateArm64ProgramScanSession,
  getFallbackCount,
  getWasmCallCount,
  resetAllTelemetry,
} from '../js/core/hex-engine-bridge.js';

function withEngineMode(mode, fn) {
  const prev = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = mode;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = prev;
  }
}

function wordsToBytes(words) {
  const buf = new Uint8Array(words.length * 4);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < words.length; i += 1) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
  return buf;
}

test('Phase 1 WASM exports exist on hex_engine.wasm', () => {
  const ex = getHexEngineExports();
  assert.ok(ex, 'hex_engine.wasm must load');
  for (const name of [
    'hex_scan_arm64_entry_arg_regs',
    'hex_infer_caller_arg_regs',
    'hex_parse_format_specifiers',
    'hex_rewrite_void_tail_returns',
    'hex_lookup_call_abi',
    'hex_classify_section',
  ]) {
    assert.equal(typeof ex[name], 'function', `Missing WASM export: ${name}`);
  }
});

test('hex_scan_arm64_entry_arg_regs: entry reads across normal, 64-insn boundary, tail-thunk, and adversarial cases', () => {
  const NOP = 0xd503201f;
  const RET = 0xd65f03c0;
  const ADD_X0_X0_1 = 0x91000400; // add x0, x0, #1
  const ADD_X0_X3_1 = 0x91000460; // add x0, x3, #1
  const MOVZ_X0_0 = 0xd2800000;   // mov x0, #0
  const ADD_X0_X0_X1 = 0x8b010000; // add x0, x0, x1
  const FADD_D0_D0_D2 = 0x1e622800; // fadd d0, d0, d2
  const MOVI_V0_0 = 0x4f000400;   // movi v0.16b, #0 (clobbers d0)
  const EOR_V1_V1_V1 = 0x6e211c21; // eor v1.16b, v1.16b, v1.16b (clobbers d1)
  const B_0 = 0x14000000;         // b +0
  const BL_0 = 0x94000000;        // bl +0
  const BR_X16 = 0xd61f0200;      // br x16

  const entry = (intCount, fpCount = 0, isTailThunk = false) => ({ intCount, fpCount, isTailThunk });
  const cases = [
    { name: 'empty', bytes: new Uint8Array(0), expected: null },
    { name: 'short-3B', bytes: new Uint8Array([1, 2, 3]), expected: null },
    { name: 'zero-sentinel', bytes: wordsToBytes([0, ADD_X0_X0_1]), expected: null },
    { name: 'ffff-sentinel', bytes: wordsToBytes([0xffffffff, ADD_X0_X0_1]), expected: null },
    { name: 'simple-x0', bytes: wordsToBytes([ADD_X0_X0_1, RET]), expected: entry(1) },
    { name: 'clobber-x0-read-x1', bytes: wordsToBytes([MOVZ_X0_0, ADD_X0_X0_X1, RET]), expected: entry(2) },
    { name: 'fp-d0-d2', bytes: wordsToBytes([FADD_D0_D0_D2, RET]), expected: entry(0, 3) },
    { name: 'movi-self-eor-clobber-fp', bytes: wordsToBytes([MOVI_V0_0, EOR_V1_V1_V1, FADD_D0_D0_D2, RET]), expected: entry(0, 3) },
    { name: 'stub-br-before-read', bytes: wordsToBytes([BR_X16]), expected: null },
    { name: 'tail-thunk-after-read', bytes: wordsToBytes([ADD_X0_X0_1, B_0]), expected: entry(1, 0, true) },
    { name: 'bl-no-rw', bytes: wordsToBytes([BL_0]), expected: null },
    { name: 'bl-after-write-x0', bytes: wordsToBytes([MOVZ_X0_0, BL_0]), expected: entry(0) },
    { name: '64-insn-inside', bytes: wordsToBytes([...Array(63).fill(NOP), ADD_X0_X3_1]), expected: entry(4) },
    { name: '65-insn-outside', bytes: wordsToBytes([...Array(64).fill(NOP), ADD_X0_X3_1]), expected: entry(0) },
    { name: 'unaligned-tail-7B', bytes: new Uint8Array([...wordsToBytes([ADD_X0_X0_1]), 0xaa, 0xbb, 0xcc]), expected: entry(1) },
  ];

  resetAllTelemetry();
  for (const tc of cases) {
    const before = getWasmCallCount('analysis');
    assert.equal(withEngineMode('js', () => scanArm64EntryArgRegs(tc.bytes)), null, tc.name);
    const wasmRes = withEngineMode('wasm', () => scanArm64EntryArgRegs(tc.bytes));
    assert.deepEqual(wasmRes, tc.expected, tc.name);
    assert.equal(getWasmCallCount('analysis'), before + Number(tc.bytes.length >= 4), tc.name);
  }
  assert.ok(getWasmCallCount('analysis') > 0, 'WASM path should be exercised');
});

test('hex_infer_caller_arg_regs: caller writes across barriers, x0/d0 return preservation, inline prefix, and 16-line cap', () => {
  const cases = [
    {
      name: 'basic-x0-x2-d1',
      expected: { intCount: 3, fpCount: 2, found: true },
      lines: ['  x0 = a1;', '  x2 = 5;', '  d1 = 1.0;', '  sub_1000(/* arguments unknown */);'],
      idx: 3,
      marker: 'sub_1000(/* arguments unknown */);',
    },
    {
      name: 'prior-call-preserves-x0-blocks-x3',
      expected: { intCount: 2, fpCount: 0, found: true },
      lines: ['  x3 = 99;', '  x0 = foo(x3);', '  x1 = 2;', '  sub_2000(/* arguments unknown */);'],
      idx: 3,
      marker: 'sub_2000(/* arguments unknown */);',
    },
    {
      name: 'prior-call-preserves-d0',
      expected: { intCount: 0, fpCount: 1, found: true },
      lines: ['  d0 = sin(d0);', '  sub_3000(/* arguments unknown */);'],
      idx: 1,
      marker: 'sub_3000(/* arguments unknown */);',
    },
    {
      name: 'hex-builtin-is-not-call-barrier',
      expected: { intCount: 3, fpCount: 1, found: true },
      lines: ['  x2 = 7;', '  d0 = __hex_u64_to_f64(x0);', '  sub_4000(/* arguments unknown */);'],
      idx: 2,
      marker: 'sub_4000(/* arguments unknown */);',
    },
    {
      name: 'indirect-call-barrier',
      expected: { intCount: 1, fpCount: 0, found: true },
      lines: ['  x4 = 1;', '  x0 = ((uint64 (*)(uint64))(uintptr_t)x8)(x0);', '  sub_5000(/* arguments unknown */);'],
      idx: 2,
      marker: 'sub_5000(/* arguments unknown */);',
    },
    {
      name: 'inline-prefix-after-brace',
      expected: { intCount: 2, fpCount: 0, found: true },
      lines: ['  if (cond) { x0 = 1; x1 = 2; sub_6000(/* arguments unknown */); }'],
      idx: 0,
      marker: 'sub_6000(/* arguments unknown */);',
    },
    {
      name: 'label-barrier',
      expected: { intCount: 1, fpCount: 0, found: true },
      lines: ['  x5 = 1;', 'loc_100:', '  x0 = 2;', '  sub_7000(/* arguments unknown */);'],
      idx: 3,
      marker: 'sub_7000(/* arguments unknown */);',
    },
    {
      name: '16-line-cap',
      expected: { intCount: 0, fpCount: 0, found: false },
      lines: ['  x6 = 1;', ...Array(16).fill('  // filler'), '  sub_8000(/* arguments unknown */);'],
      idx: 17,
      marker: 'sub_8000(/* arguments unknown */);',
    },
  ];

  for (const tc of cases) {
    const before = getWasmCallCount('analysis');
    assert.equal(withEngineMode('js', () => inferCallerDefinedArgRegs(tc.lines, tc.idx, tc.marker)), null, tc.name);
    const wasmRes = withEngineMode('wasm', () => inferCallerDefinedArgRegs(tc.lines, tc.idx, tc.marker));
    assert.deepEqual(wasmRes, tc.expected, tc.name);
    assert.equal(getWasmCallCount('analysis'), before + 1, tc.name);
  }
});

test('hex_infer_caller_arg_regs: #10201 quoted delimiters do not hide a prior call', () => {
  for (const [lines, intCount, fpCount] of [
    [['x7=7;', 'while ((void (*)(int))x8 != 0) /* spin */;', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while ((void ( * )(int))x8 != 0) /* spin */;', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while ((void (/* note */ *)(int))x8 != 0) /* spin */;', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while ((void (* const)(int))x8 != 0) /* spin */;', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while ((void (* const volatile)(int))(x8) != 0);', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while (( /* note */ * const_ready )());', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while (((int ( * const )(int))x8)(1));', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while (((void (*)(int))x8)(0));', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'bar(")"); x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'x0=({', 'int a=1; a; }', ');', 'foo();'], 8, 0],
    [['x7=7;', 'bar(";"); d0=1; x2=2;', 'foo();'], 3, 1],
    [['/* notes', ...Array(13).fill(''), 'x7=7;', '// example */', 'x0=1;', 'foo();'], 1, 0],
    [['// notes', ...Array(13).fill(''), 'x7=7;', '// example */', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', '(void)sizeof(x8) /* note */;', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while (ready == 0) /* spin */;', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while (ready());', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while ((ready)());', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while ((ready_t)(x8));', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'x0=(Status)(x8);', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while (sizeof(int[ready()]));', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while (sizeof(int[2][ready()]));', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while (sizeof(int[2][sizeof(ready())]));', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while (sizeof(int[sizeof(*(int (*)[ready()])p)]));', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while (sizeof(int[sizeof((int (*)[ready()])p)]));', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while (sizeof(values[ready()]));', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while (callbacks[i]());', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'callbacks[i] /* note', ' */ (x8);', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while ((ready_t)(/* empty */));', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while ((id->ready)(x8));', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while (((ready)) /* call */ (x8));', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while ((flag ? a : b)(x8));', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while ((ops->ready)(x8));', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while (sizeof((ready)()) + sizeof(callbacks[i]()));', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while ((unsigned /* cast */ long)(x8));', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while ((uintptr_t)(callbacks[i]));', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while ((struct item * const)(x8));', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'while ((*ready)()) /* spin */;', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'while (sizeof(ready())) /* spin */;', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', 'bar /* note */ (")");', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'bar /* note', ' */ (")");', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7; (*fp) /**/ /* note */ (";"); x0=1; foo();'], 1, 0],
    [['x7=7; x0=(int) /* note */ (x8); foo();'], 8, 0],
    [['x7=7; while_ready /* note */ (")"); x0=1; foo();'], 1, 0],
    [['/* notes', ...Array(13).fill(''), 'x7=7;', '" */ bar();', 'x0=1;', 'foo();'], 1, 0],
    [['/* notes', ...Array(13).fill(''), 'x7=7;', '*/', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', ...Array(13).fill(''), 'x2="*/";', '// */', 'foo();'], 8, 0],
    [['x7=7;', 'bar(")") /* note */;', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'bar(";" /* note', ' */);', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'bar(")") /* note', ' */; x0=1; foo();'], 1, 0],
    [['x7=7;', '/* note', 'bar(")");', '*/', 'x0=1;', 'foo();'], 8, 0],
    [['x7=7;', '/* note', '" */ bar();', 'x0=1;', 'foo();'], 1, 0],
    [['x7=7;', '/* note', 'x6=1; " */ bar(";"); x0=1; foo();'], 1, 0],
    [['x7=7;', 'bar(); /* note', 'd7=1;', '*/ x0=1;', 'foo();'], 1, 0],
    [['x7=7;', 'x0="/*";', '// /*', 'bar();', 'x0=1;', 'foo();'], 1, 0],
    [['x7 = 7;', '(', '  (void (*)(int))(uintptr_t)x8)(0);', 'x0 = 1;', 'foo();'], 1, 0],
    [['x7=7;', '(', '(void (*)(int))(uintptr_t)x8)(0); x0=1; foo();'], 1, 0],
    [['x7=7;', 'x0=(', 'int /* (* */)(x8);', 'foo();'], 8, 0],
    [['x7=7;', 'x0=(', '__typeof__(sizeof("(*")))(x8);', 'foo();'], 8, 0],
    [['x7 = 7;', 'consume(', '    x7); bar();', 'x0 = 1;', 'foo();'], 1, 0],
    [['x7=7; bar(")"); x0=1; foo();'], 1, 0],
    [['x7=7;', 'bar(";");', 'x0=1;', 'foo();'], 1, 0],
    [[String.raw`x7=7; d0=bar("\")", '\'', '('); foo();`], 0, 1],
    [['d7=7;', "x0=(*fp)(';', /* ) */ ')');", 'foo();'], 1, 0],
    [['x7=7;', 'bar(nested("("));', 'foo();'], 0, 0],
    [['x7=7; bar("__hex_"); foo();'], 0, 0],
    [['x7=7; (*dispatch[lookup(")")])(0); foo();'], 0, 0],
    // Keep the exclusions for helpers, non-calls and malformed argument lists.
    [['x3=7; __hex_helper(")"); foo();'], 4, 0],
    [['x3=7;', '// bar();', 'foo();'], 4, 0],
    [['x3=7;', 'bar(a;b);', 'foo();'], 4, 0],
    [['x3=7; x0="bar();"; foo();'], 4, 0],
    [["x3=7; x0=(int)(')'); foo();"], 4, 0],
  ]) {
    const before = getWasmCallCount('analysis');
    const result = withEngineMode('wasm', () => inferCallerDefinedArgRegs(lines, lines.length - 1, 'foo()'));
    assert.equal(getWasmCallCount('analysis'), before + 1);
    assert.deepEqual(result, { intCount, fpCount, found: intCount + fpCount > 0 }, lines.join('\n'));
  }
});

test('hex_infer_caller_arg_regs: #10201 bit 17 requires contiguous x2+ and d0+ writes', () => {
  const ex = getHexEngineExports();
  for (const [prefix, ints, fps, contiguous, receiver = false] of [
    ['', 0, 0, true],
    ['x1=1;', 2, 0, true],
    ['x3=3;', 4, 0, false],
    ['x0=a1; x2=7; sizeof(({ consume(); 3; }));', 3, 0, true, true],
    ['x0=a1; x2=({ ({ 3; }); 4; });', 3, 0, true, true],
    ['x0=a1; x2=({ ({ consume(); 3; }); 4; });', 3, 0, true],
    ['x2=2; x3=3; d0=0; d1=1;', 4, 2, true],
    ['x0=0; x1=1; x3=3;', 4, 0, false, true],
    ['x0=0; bar(); x2=2;', 3, 0, true],
    ['x0=bar(); x2=2;', 3, 0, true, true],
    ['x2=2; x2=3; x4=4;', 5, 0, false],
    ['x2=2; d1=1;', 3, 2, false],
    ['d0=0; d2=2;', 0, 3, false],
    ['x2=2; bar(")"); x3=3;', 4, 0, false],
    ['x2=2;\nloc_next:\nx3=3;', 4, 0, false],
    ['d0=0; if (cond) { d1=1;', 0, 2, false],
    ['d0=bar(";"); d1=1;', 0, 2, true],
    ['x2==2; /* x2=2; */ x3=3;', 4, 0, false],
    ['x2=2;\n' + '\n'.repeat(16) + 'x3=3;', 4, 0, false],
  ]) {
    const bytes = new TextEncoder().encode(prefix + 'foo();');
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(bytes.length);
    assert.ok(ptr);
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    const packed = ex.hex_infer_caller_arg_regs(ptr, bytes.length, bytes.length - 6) >>> 0;
    const expected = (1 << 19) | ints | (fps << 8) | (ints || fps ? 1 << 16 : 0) | (contiguous ? 1 << 17 : 0) | (receiver ? 1 << 18 : 0);
    assert.equal(packed, expected, prefix + 'foo();');
  }
});

test('#10201 count-only WASM has unknown selector evidence, current sparse writes disprove it', async () => {
  const { registerHooks } = await import('node:module');
  const loader = new URL('../js/core/hex-engine-wasm.js', import.meta.url);
  const source = `
    import * as engine from '${loader.href}';
    export * from '${loader.href}';
    export function getHexEngineExports() {
      const ex = engine.getHexEngineExports();
      return { ...ex, hex_infer_caller_arg_regs: (...args) => ex.hex_infer_caller_arg_regs(...args) & 0x1ffff };
    }`;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('hex-engine-bridge.js?count-only') && specifier === './hex-engine-wasm.js') {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
      }
      return next(specifier, context);
    },
  });
  try {
    const legacy = await import('../js/core/hex-engine-bridge.js?count-only');
    withEngineMode('auto', () => {
      const lines = ['x3 = 3;', 'foo();'];
      const counts = { intCount: 4, fpCount: 0, found: true };
      assert.deepEqual(legacy.inferCallerDefinedArgRegs(lines, 1), counts);
      assert.deepEqual(legacy.inferCallerDefinedArgRegs(lines, 1, 'foo()', true),
        { ...counts, receiverWritten: null, contiguous: null });
      assert.deepEqual(inferCallerDefinedArgRegs(lines, 1, 'foo()', true),
        { ...counts, receiverWritten: false, contiguous: false });
      const render = setup => legacy.postprocessWasmGeneralC([
        'uint64 f(uint64 a1)', '{', setup, 'x0 = sub_10100(/* arguments unknown */);', 'return x0;', '}',
      ].join('\n'), { symbolFor: () => 'imp___stubs___objc_msgSend$title' });
      assert.match(render('x0 = a1;').text, /_title\(x0\)/);
      assert.equal(render('x3 = 3;').hasUnprovenCallArgs, true);
    });
  } finally {
    hook.deregister();
  }
});

test('#10201 automatic caller inference fails closed above the WASM input limit', () => {
  const lines = ['x0 = a1;', ' '.repeat(16384) + 'foo();'];
  assert.throws(() => withEngineMode('auto', () => inferCallerDefinedArgRegs(lines, 1, 'foo()')),
    { code: 'AUTO_WASM_REQUIRED', operation: 'hex_infer_caller_arg_regs' });
  for (const mode of ['js', 'wasm']) {
    assert.equal(withEngineMode(mode, () => inferCallerDefinedArgRegs(lines, 1, 'foo()')), null);
  }
  const boundary = ['x0 = a1;', ' '.repeat(16384 - 'x0 = a1;\nfoo();'.length) + 'foo();'];
  assert.deepEqual(withEngineMode('auto', () => inferCallerDefinedArgRegs(boundary, 1, 'foo()')),
    { intCount: 1, fpCount: 0, found: true });
});

test('hex_parse_format_specifiers: printf/scanf registers, flags, widths, scansets, caps, malformed, ObjC %@ and positional', () => {
  const none = { args: [], regs: [], needUintptr: false };
  const cases = [
    ['hello world', 'printf', 0, none],
    ['%% %d %ld %lld %zu %u %x %c %s %p %f %g %n', 'printf', 0, {
      args: ['(int)x1', 'x2', 'x3', 'x4', '(int)x5', '(int)x6', '(int)x7', 'd0', 'd1'],
      regs: ['x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7', 'd0', 'd1'], needUintptr: false,
    }],
    ['%*.*s %10.4f', 'printf', 1, {
      args: ['(int)x2', '(int)x3', '(const char *)(uintptr_t)x4', 'd0'],
      regs: ['x2', 'x3', 'x4', 'd0'], needUintptr: true,
    }],
    ['%d %d %d %d %d %d %d %d %d %d', 'printf', 2, {
      args: ['(int)x3', '(int)x4', '(int)x5', '(int)x6', '(int)x7'],
      regs: ['x3', 'x4', 'x5', 'x6', 'x7'], needUintptr: false,
    }],
    ['%f %f %f %f %f %f %f %f %f', 'printf', 0, {
      args: ['d0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'],
      regs: ['d0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'], needUintptr: false,
    }],
    ['%d %*d %[a-z] %[^]] %[]a] %lf', 'scanf', 1, {
      args: ['(void *)(uintptr_t)x2', '(void *)(uintptr_t)x3', '(void *)(uintptr_t)x4',
        '(void *)(uintptr_t)x5', '(void *)(uintptr_t)x6'],
      regs: ['x2', 'x3', 'x4', 'x5', 'x6'], needUintptr: true,
    }],
    ['%p %n', 'printf', 0, { args: ['x1', '(int *)(uintptr_t)x2'], regs: ['x1', 'x2'], needUintptr: true }],
    ['%2$d %1$f', 'printf', 0, { args: ['d0', '(int)x1'], regs: ['d0', 'x1'], needUintptr: false }],
    ["%'d %Id %qd", 'scanf', 0, {
      args: ['(void *)(uintptr_t)x1', '(void *)(uintptr_t)x2', '(void *)(uintptr_t)x3'],
      regs: ['x1', 'x2', 'x3'], needUintptr: true,
    }],
    // PR10308-SCANF-BINARY: C23 scanf("%b", &n) reads an unsigned
    // integer into one pointer destination (101 -> 5). Suppression
    // consumes no destination; widths and positions preserve the GP bank.
    ['%b %u', 'scanf', 0, {
      args: ['(void *)(uintptr_t)x1', '(void *)(uintptr_t)x2'],
      regs: ['x1', 'x2'], needUintptr: true,
    }],
    ['%*b %6llb', 'scanf', 0, {
      args: ['(void *)(uintptr_t)x1'],
      regs: ['x1'], needUintptr: true,
    }],
    ['%2$b %1$u', 'scanf', 0, {
      args: ['(void *)(uintptr_t)x1', '(void *)(uintptr_t)x2'],
      regs: ['x1', 'x2'], needUintptr: true,
    }],
    ['%1$lc %1$u', 'printf', 0, { args: ['(int)x1'], regs: ['x1'], needUintptr: false }],
    ['error: %m %d', 'printf', 0, { args: ['(int)x1'], regs: ['x1'], needUintptr: false }],
    ['%*m %f', 'printf', 0, { args: ['(int)x1', 'd0'], regs: ['x1', 'd0'], needUintptr: false }],
    ['%d %*.*', 'printf', 0, { args: ['(int)x1'], regs: ['x1'], needUintptr: false }],
    ['%1$d %1$d', 'printf', 0, { args: ['(int)x1'], regs: ['x1'], needUintptr: false }],
    ...['%1$p %1$s', '%1$s %1$p', '%1$p %1$s %1$p'].map(fmt =>
      [fmt, 'printf', 0, { args: ['(const char *)(uintptr_t)x1'], regs: ['x1'], needUintptr:true }]),
    ['truncated %', 'printf', 0, none],
    ['truncated %12', 'printf', 0, none],
    ['truncated %l', 'printf', 0, none],
    ['unterminated %[abc', 'scanf', 0, none],
    ['', 'printf', 0, none],
    ['é'.repeat(2047) + '%d', 'printf', 0, { args: ['(int)x1'], regs: ['x1'], needUintptr: false }],
  ];

  for (const [fmt, kind, regIdx, expected] of cases) {
    const before = getWasmCallCount('analysis');
    const result = withEngineMode('wasm', () => parseFormatSpecifiers(fmt, kind, regIdx));
    assert.deepEqual(result, expected, JSON.stringify(fmt));
    assert.equal(getWasmCallCount('analysis'), before + 1);
  }

  // Also test WASM-native extended features: ObjC %@ and positional %2$d %1$f
  const ex = getHexEngineExports();
  const enc = new TextEncoder();
  {
    const bytes = enc.encode('obj=%@ val=%d');
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(bytes.length);
    const outPtr = ex.hex_engine_scratch_alloc(16);
    const totPtr = ex.hex_engine_scratch_alloc(4);
    const stPtr = ex.hex_engine_scratch_alloc(4);
    new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
    const n = ex.hex_parse_format_specifiers(inPtr, bytes.length, 2 /* ALLOW_OBJC_AT */, outPtr, 16, totPtr, stPtr);
    assert.equal(n, 2);
    const kinds = Array.from(new Uint8Array(ex.memory.buffer, outPtr, n));
    assert.deepEqual(kinds, [7 /* OBJC_ID */, 1 /* INT32 */]);
  }
  {
    const bytes = enc.encode('%2$d %1$f');
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(bytes.length);
    const outPtr = ex.hex_engine_scratch_alloc(16);
    const totPtr = ex.hex_engine_scratch_alloc(4);
    const stPtr = ex.hex_engine_scratch_alloc(4);
    new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
    const n = ex.hex_parse_format_specifiers(inPtr, bytes.length, 0, outPtr, 16, totPtr, stPtr);
    assert.equal(n, 2);
    const kinds = Array.from(new Uint8Array(ex.memory.buffer, outPtr, n));
    assert.deepEqual(kinds, [3 /* FP64 */, 1 /* INT32 */]);
  }
  // Assert the raw argument packet too; a malformed format must not
  // pass merely because the bridge happened to project the same registers.
  for (const [fmt, count, status] of [
    ['%b %u', 2, 0], ['%*b %6llb', 1, 0], ['%*b', 0, 0],
    ['%2$b %1$u', 2, 8 /* HAS_POSITIONAL */], ['%mb', 0, 2 /* MALFORMED */],
    ['%Q', 0, 2 /* MALFORMED */],
  ]) {
    const bytes = enc.encode(fmt);
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_engine_scratch_alloc(bytes.length);
    const outPtr = ex.hex_engine_scratch_alloc(16);
    const totPtr = ex.hex_engine_scratch_alloc(4);
    const stPtr = ex.hex_engine_scratch_alloc(4);
    new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
    const n = ex.hex_parse_format_specifiers(inPtr, bytes.length, 1 /* SCANF */, outPtr, 16, totPtr, stPtr);
    const view = new DataView(ex.memory.buffer);
    assert.equal(n, count, fmt);
    assert.equal(view.getUint32(totPtr, true), count, fmt);
    assert.equal(view.getUint32(stPtr, true), status, fmt);
    assert.deepEqual(Array.from(new Uint8Array(ex.memory.buffer, outPtr, n)), Array(count).fill(5 /* PTR_VOID */), fmt);
  }
});

test('REG-CALL-REWRITE: disabled and over-budget operations cannot supply guessed arguments or a void return', () => {
  const parse = 'hex_parse_format_specifiers';
  const rewrite = 'hex_rewrite_void_tail_returns';
  const tail = src => replaceVoidTailReturn(src, 'foo()', 'bar()', 'return;');
  const before = getWasmCallCount('analysis');
  const unavailable = (mode, operation, run) => {
    assert.throws(() => withEngineMode(mode, run), { code: 'AUTO_WASM_REQUIRED', domain: 'analysis', operation });
  };
  unavailable('js', parse, () => parseFormatSpecifiers('%d', 'printf', 0));
  unavailable('js', rewrite, () => tail('return foo();'));
  unavailable('auto', parse, () => parseFormatSpecifiers('é'.repeat(2048) + '%d', 'printf', 0));
  unavailable('auto', rewrite, () => tail(' '.repeat(524288) + 'return foo();'));
  assert.equal(withEngineMode('js', () => tail('return other();')), 'return other();');
  assert.equal(getWasmCallCount('analysis'), before);
  for (const fmt of ['%1$d %1$f', '%1$p %1$d', '%1$n %1$s', '%1$ls %1$p', '%1$p %1$ls', '%1$s %1$p %1$ls']) {
    unavailable('auto', parse, () => parseFormatSpecifiers(fmt, 'printf', 0));
  }
  for (const fmt of ['%65$d', '%3$d', '%1$d %s', '%Q', '%mb', '%3$b', '%1$b %u']) {
    unavailable('auto', parse, () => parseFormatSpecifiers(fmt, 'scanf', 0));
  }
});

test('REG-CALL-REWRITE: conditional returns stay conditional in void callers of integer and FP functions', () => {
  const code = 'void f(void)\n{\n  if (x8) return sub_1000(/* arguments unknown */);\n  x1 = 2;\n}';
  for (const [name, call] of [['sqrt', 'sqrt(d0)'], ['puts', '(uint64)(int64_t)puts((const char *)(uintptr_t)x0)']]) {
    const before = getWasmCallCount('analysis');
    const out = withEngineMode('auto', () => postprocessWasmGeneralC(code, { symbolFor: () => name }));
    assert.equal(out.text.slice(out.text.indexOf('  if (x8)')).trimEnd(),
      '  if (x8) {\n    ' + call + ';\n    return;\n  }\n  x1 = 2;\n}');
    assert.equal(getWasmCallCount('analysis'), before + 1);
  }
});

test('REG-CALL-REWRITE: missing exports abort legacy emitter printf and free rewrites before generic substitution', async () => {
  const { registerHooks } = await import('node:module');
  const loader = new URL('../js/core/hex-engine-wasm.js', import.meta.url);
  const source = `
    import * as engine from '${loader.href}';
    export * from '${loader.href}';
    export function getHexEngineExports() {
      return { ...engine.getHexEngineExports(), hex_parse_format_specifiers: undefined,
        hex_rewrite_void_tail_returns: undefined, hex_lookup_call_abi: undefined };
    }`;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('hex-engine-bridge.js?missing-call-rewrites') && specifier === './hex-engine-wasm.js') {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
      }
      return next(specifier, context);
    },
  });
  try {
    const bridge = await import('../js/core/hex-engine-bridge.js?missing-call-rewrites');
    const code = ['uint64 f(void)', '{', '  x0 = "%d";', '  return sub_1000(/* arguments unknown */);', '}'].join('\n');
    const stub = '_objc_msgSend$foo:';
    const render = autoWasm => bridge.postprocessWasmGeneralC(code, { autoWasm, symbolFor: () => stub });
    const unresolved = withEngineMode('wasm', () => render(false));
    assert.equal(unresolved.hasUnprovenCallArgs, true);
    assert.match(unresolved.text, /arguments unknown/);
    for (const mode of ['js', 'wasm', 'auto']) {
      assert.throws(() => withEngineMode(mode, () => render(mode !== 'auto')),
        { code: 'AUTO_WASM_REQUIRED', domain: 'analysis', operation: 'hex_lookup_call_abi' });
    }
    const { postprocessWasmGeneralC } = await import('../js/core/hex-engine-bridge.js');
    for (const [name, operation, expected] of [
      ['printf', 'hex_parse_format_specifiers', 'return (uint64)(int64_t)printf((const char *)(uintptr_t)x0, (int)x1);'],
      ['free', 'hex_rewrite_void_tail_returns', 'free((void *)(uintptr_t)x0);\n  return 0;'],
    ]) {
      const options = { autoWasm: true, symbolFor: () => name };
      const output = withEngineMode('auto', () => postprocessWasmGeneralC(code, options));
      assert.ok(output.text.includes(expected), output.text);
      assert.throws(() => withEngineMode('auto', () => bridge.postprocessWasmGeneralC(code, options)),
        { code: 'AUTO_WASM_REQUIRED', domain: 'analysis', operation });
    }
  } finally {
    hook.deregister();
  }
});

test('hex_rewrite_void_tail_returns: exact output for trailing-semicolon & braceless if/else/multi-line cases', () => {
  const cases = [
    {
      name: 'standalone-return',
      src: '  return sub_1000(/* arguments unknown */);\n',
      expected: '  free((void *)(uintptr_t)x0);\n  return 0;\n',
      oldCall: 'sub_1000(/* arguments unknown */)',
      newCall: 'free((void *)(uintptr_t)x0)',
      tailRet: 'return 0;',
    },
    {
      name: 'braceless-if',
      src: '  if (x8 == 0) return sub_1000(/* arguments unknown */);\n  x0 = 1;\n',
      expected: '  if (x8 == 0) {\n    __ZdlPv(x0);\n    return 0;\n  }\n  x0 = 1;\n',
      oldCall: 'sub_1000(/* arguments unknown */)',
      newCall: '__ZdlPv(x0)',
      tailRet: 'return 0;',
    },
    {
      name: 'braceless-else',
      src: '  else return sub_1000(/* arguments unknown */);\n',
      expected: '  else {\n    objc_release(x0);\n    return;\n  }\n',
      oldCall: 'sub_1000(/* arguments unknown */)',
      newCall: 'objc_release(x0)',
      tailRet: 'return;',
    },
    {
      name: 'case-label',
      src: '  case 1: return sub_1000(/* arguments unknown */);\n',
      expected: '  case 1: {\n    abort();\n    return 0;\n  }\n',
      oldCall: 'sub_1000(/* arguments unknown */)',
      newCall: 'abort()',
      tailRet: 'return 0;',
    },
    {
      name: 'trailing-semicolon-oldCall-bugfix',
      src: '  if (cond) return sub_1000(/* arguments unknown */);\n',
      expected: '  if (cond) {\n    free((void *)(uintptr_t)x0);\n    return 0;\n  }\n',
      oldCall: 'sub_1000(/* arguments unknown */);',
      newCall: 'free((void *)(uintptr_t)x0)',
      tailRet: 'return 0;',
    },
    {
      name: 'ident-boundary-guard',
      src: '  my_return sub_1000(/* arguments unknown */);\n',
      expected: '  my_return sub_1000(/* arguments unknown */);\n',
      oldCall: 'sub_1000(/* arguments unknown */)',
      newCall: 'free(x0)',
      tailRet: 'return 0;',
    },
  ];

  for (const tc of cases) {
    const before = getWasmCallCount('analysis');
    const wasmRes = withEngineMode('wasm', () => replaceVoidTailReturn(tc.src, tc.oldCall, tc.newCall, tc.tailRet));
    assert.equal(wasmRes, tc.expected, tc.name);
    assert.equal(getWasmCallCount('analysis'), before + 1);
  }

  // Verify comment/string safety in WASM lexical scanner
  const commentSrc = '  // return sub_1000(/* arguments unknown */);\n  const char *s = "return sub_1000(/* arguments unknown */);";\n  return sub_1000(/* arguments unknown */);\n';
  const out = withEngineMode('wasm', () => replaceVoidTailReturn(commentSrc, 'sub_1000(/* arguments unknown */)', 'free(x0)', 'return;'));
  assert.ok(out.includes('// return sub_1000(/* arguments unknown */);'), 'must not rewrite inside line comment');
  assert.ok(out.includes('"return sub_1000(/* arguments unknown */);"'), 'must not rewrite inside string literal');
  assert.ok(out.includes('\n  free(x0);\n  return;\n'), 'must rewrite actual return statement onto separate lines');
});

test('hex_lookup_call_abi: zero-omission verification across ALL 221 WASM_GENERAL_LIBC_SPECS + 33 void funcs + _objc_msgSend$ stubs', () => {
  for (const [name, spec] of Object.entries(WASM_GENERAL_LIBC_SPECS)) {
    const res = withEngineMode('wasm', () => lookupCallAbiWasm(name));
    assert.ok(res, `Missing libc spec in WASM table: ${name}`);
    assert.equal(res.isInLibcSpecs, true, `${name} should have isInLibcSpecs`);
    const expectedRet = spec.ret === 'void' ? 1 : (spec.ret === 'd0' ? 3 : 2);
    assert.equal(res.retKind, expectedRet, `retKind mismatch for ${name}`);
    if (spec.varargs) {
      assert.equal(res.isVariadic, true, `${name} should be variadic`);
      assert.equal(res.formatArgIdx, spec.varargs.fmtRegIndex, `fmtRegIndex mismatch for ${name}`);
    }
  }

  for (const name of STANDARD_C_VOID_RETURN_FUNCS) {
    const res = withEngineMode('wasm', () => lookupCallAbiWasm(name));
    assert.ok(res, `Missing void func in WASM table: ${name}`);
    assert.equal(res.isVoidReturn, true, `${name} should be flagged isVoidReturn`);
  }

  // Normalization & alias checks
  assert.equal(withEngineMode('wasm', () => lookupCallAbiWasm('_free'))?.isVoidReturn, true);
  assert.equal(withEngineMode('wasm', () => lookupCallAbiWasm('malloc@GLIBC_2.17'))?.retKind, 2);
  assert.equal(withEngineMode('wasm', () => lookupCallAbiWasm('__isoc99_scanf'))?.formatArgIdx, 0);
  assert.equal(withEngineMode('wasm', () => lookupCallAbiWasm('__isoc23_strtol'))?.retKind, 2);
  assert.equal(withEngineMode('wasm', () => lookupCallAbiWasm('imp___stubs___free'))?.isVoidReturn, true);

  // _objc_msgSend$ stub detection must NOT collide with plain objc_msgSend
  for (const stub of ['_objc_msgSend$initWithFrame:', 'objc_msgSend$count', '_objc_msgSendSuper2$dealloc', 'imp___stubs___objc_msgSend$foo']) {
    const res = withEngineMode('wasm', () => lookupCallAbiWasm(stub));
    assert.ok(res?.isObjcMsgSendStub, `${stub} must be classified as ObjC msgSend stub`);
    assert.equal(res.isInLibcSpecs, false, `${stub} must not collide with libc spec`);
  }
  const plainMsgSend = withEngineMode('wasm', () => lookupCallAbiWasm('_objc_msgSend'));
  assert.equal(plainMsgSend?.isObjcMsgSendStub, false);
  assert.equal(plainMsgSend?.isInLibcSpecs, true);
  assert.equal(withEngineMode('wasm', () => lookupCallAbiWasm('sub_1000')), null);
});

test('hex_classify_section: exact Mach-O and ELF class masks in every engine mode', async () => {
  // Class bits from hex_bridge_phase1.hpp: zerofill 1, read-only 2, writable 4, string 8.
  const sections = [
    { sec: { name: '__DATA,__common', fileOffset: 0, fileSize: 0, flags: 1 }, elf: false, mask: 5 },
    { sec: { name: '__DATA,__bss', zerofill: true }, elf: false, mask: 5 },
    { sec: { name: '.bss', type: 8, flags: 0x3n }, elf: true, mask: 5 },
    { sec: { name: '__TEXT,__cstring', readOnly: true }, elf: false, mask: 10 },
    { sec: { name: '.rodata.str1.1', type: 1, flags: 0x2n }, elf: true, mask: 10 },
    { sec: { name: '__DATA,__data', writable: true, fileSize: 1024 }, elf: false, mask: 12 },
  ];
  for (const { sec, elf, mask } of sections) {
    for (const mode of ['js', 'wasm', 'auto']) {
      const before = getWasmCallCount('analysis');
      const cls = withEngineMode(mode, () => classifySectionWasm(sec, elf));
      assert.equal(cls, mask, sec.name);
      assert.equal(cls & HEX_SEC_CLASS_ZEROFILL, mask & 1);
      assert.equal(cls & HEX_SEC_CLASS_RODATA, mask & 2);
      assert.equal(cls & HEX_SEC_CLASS_WRITABLE_DATA, mask & 4);
      assert.equal(cls & HEX_SEC_CLASS_STRING_DATA, mask & 8);
      assert.equal(getWasmCallCount('analysis'), before + 1, mode);
    }
  }

  // REG-SECTION-WASM: a missing classifier must stop reads from .bss.
  const { registerHooks } = await import('node:module');
  const loader = new URL('../js/core/hex-engine-wasm.js', import.meta.url);
  const source = `
    import * as engine from '${loader.href}';
    export * from '${loader.href}';
    export function getHexEngineExports(opts) {
      return { ...engine.getHexEngineExports(opts), hex_classify_section: undefined };
    }`;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('hex-engine-bridge.js?no-classifier') && specifier === './hex-engine-wasm.js') {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
      }
      return next(specifier, context);
    },
  });
  try {
    const bridge = await import('../js/core/hex-engine-bridge.js?no-classifier');
    const before = getWasmCallCount('analysis');
    const required = { code: 'AUTO_WASM_REQUIRED', domain: 'analysis', operation: 'hex_classify_section' };
    for (const mode of ['auto', 'wasm', 'js']) {
      assert.throws(() => withEngineMode(mode, () => bridge.classifySectionWasm({ name: '.bss' })), required);
    }
    assert.equal(getWasmCallCount('analysis'), before);
    const code = 'uint64 f(void)\n{\n  return sub_10100(/* arguments unknown */);\n}';
    assert.throws(() => withEngineMode('auto', () => bridge.postprocessWasmGeneralC(code, {
      autoWasm: true, symbolFor: () => 'worker_fn', fileBytes: wordsToBytes([0xd65f03c0]),
      sections: [{ name: '.bss', address: 0x10100, size: 4, fileOffset: 0 }],
    })), required);
  } finally {
    hook.deregister();
  }
});

test('Phase 1 cross-review regression guards: multi-line braceless if/else, overflow cap, NUL, == guard, call ABI descriptors, and fileSize=0 PROGBITS', () => {
  // 1. Multi-line braceless if/else with comment intervening
  const mlSrc = '  if (x0 == 0)\n    // comment\n    return sub_1000(/* arguments unknown */);\n  x1 = 2;\n';
  const mlWasm = withEngineMode('wasm', () => replaceVoidTailReturn(mlSrc, 'sub_1000(/* arguments unknown */)', 'free(x0)', 'return 0;'));
  assert.equal(mlWasm, '  if (x0 == 0)\n    // comment\n    {\n      free(x0);\n      return 0;\n    }\n  x1 = 2;\n');
  assert.ok(mlWasm.includes('{\n      free(x0);\n      return 0;\n    }'));

  // 2. } else and } else if (...) braceless wrap in WASM
  const elseIfSrc = '  if (a) { bar(); } else if (b) return sub_1000(/* arguments unknown */);\n';
  const elseIfWasm = withEngineMode('wasm', () => replaceVoidTailReturn(elseIfSrc, 'sub_1000(/* arguments unknown */)', 'free(x0)', 'return;'));
  assert.ok(elseIfWasm.includes('else if (b) {\n    free(x0);\n    return;\n  }'));

  // 3. Embedded NUL & >64 format specifiers in one WASM call
  const nulFmt = '%d\0%s';
  assert.deepEqual(
    withEngineMode('wasm', () => parseFormatSpecifiers(nulFmt, 'printf', 0)),
    { args: ['(int)x1'], regs: ['x1'], needUintptr: false },
  );
  const longFmt = '%d '.repeat(65) + '%f';
  const beforeFormat = getWasmCallCount('analysis');
  const longWasm = withEngineMode('wasm', () => parseFormatSpecifiers(longFmt, 'printf', 0));
  assert.deepEqual(longWasm, {
    args: ['(int)x1', '(int)x2', '(int)x3', '(int)x4', '(int)x5', '(int)x6', '(int)x7', 'd0'],
    regs: ['x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7', 'd0'], needUintptr: false,
  });
  assert.equal(getWasmCallCount('analysis'), beforeFormat + 1);
  assert.ok(longWasm.regs.includes('d0'), 'late %f after 65 %d must still populate d0');

  // 4. inferCallerDefinedArgRegs: == comparison is not assignment, and inline stmt >512B works
  const cmpLines = ['  x3 == 0;', '  x0 = 1;', '  sub_1000(/* arguments unknown */);'];
  assert.deepEqual(
    withEngineMode('wasm', () => inferCallerDefinedArgRegs(cmpLines, 2, 'sub_1000(/* arguments unknown */);')),
    { intCount: 1, fpCount: 0, found: true },
  );
  assert.deepEqual(
    withEngineMode('auto', () => inferCallerDefinedArgRegs(cmpLines, 2, 'sub_1000(/* arguments unknown */);')),
    { intCount: 1, fpCount: 0, found: true },
  );
  const longInline = ['  x2 = ' + '1+'.repeat(300) + '0; x0 = 1; sub_1000(/* arguments unknown */);'];
  assert.deepEqual(
    withEngineMode('wasm', () => inferCallerDefinedArgRegs(longInline, 0, 'sub_1000(/* arguments unknown */);')),
    { intCount: 3, fpCount: 0, found: true },
  );

  // 5. Non-variadic, _Exit, @GLIBC, import stubs, and POSIX-only names.
  for (const [sym, expected] of [
    ['malloc', callAbi.get('malloc')], ['pow', callAbi.get('pow')], ['ldexp', callAbi.get('ldexp')],
    ['_Exit', callAbi.get('_Exit')], ['read@GLIBC_2.2.5', callAbi.get('read')],
    ['imp___stubs__malloc', callAbi.get('malloc')], ['imp___stubs___objc_msgSend$foo', objcStubAbi],
    ['imp___stubs____isoc99_scanf', callAbi.get('scanf')], ['  free  ', callAbi.get('free')],
  ]) {
    assert.deepEqual(withEngineMode('wasm', () => lookupCallAbiWasm(sym)), expected, sym);
    assert.equal(withEngineMode('js', () => lookupCallAbiWasm(sym)), null, sym);
  }

  // 6. classifySectionWasm: fileSize=0 on ELF SHT_PROGBITS / readOnly / inline bytes must NOT become ZEROFILL
  const progbitsEmpty = { name: '.rodata', type: 1, flags: 0x2n, fileSize: 0, size: 16 };
  assert.equal(withEngineMode('wasm', () => classifySectionWasm(progbitsEmpty, true)) & HEX_SEC_CLASS_ZEROFILL, 0);
  const elfWriteFlags = { name: '.data', type: 1, flags: 1, size: 64 };
  assert.equal(withEngineMode('wasm', () => classifySectionWasm(elfWriteFlags, true)) & HEX_SEC_CLASS_ZEROFILL, 0);
});

test('call ABI: independent descriptors for every declared name and decoration', () => {
  const names = new Set([
    ...Object.keys(WASM_GENERAL_LIBC_SPECS), ...STANDARD_C_VOID_RETURN_FUNCS, ...STANDARD_C_POSIX_DECLARED,
  ]);
  assert.ok(names.size >= 509, 'exercise the complete baseline catalog, including POSIX-only entries');
  assert.deepEqual(new Set(callAbi.keys()), names);
  const inputs = new Map();
  for (const [name, expected] of callAbi) {
    for (const input of [name, `_${name}`, `imp___stubs__${name}`, `${name}@LIB_1.0`]) {
      inputs.set(input, expected);
    }
  }
  for (const [alias, expected] of [
    ['__isoc99_scanf', callAbi.get('scanf')], ['__isoc99_sscanf', callAbi.get('sscanf')],
    ['__isoc99_fscanf', callAbi.get('fscanf')], ['__isoc23_scanf', callAbi.get('scanf')],
    ['__isoc23_sscanf', callAbi.get('sscanf')], ['__isoc23_fscanf', callAbi.get('fscanf')],
    ['__isoc23_strtol', callAbi.get('strtol')], ['__isoc23_strtoul', callAbi.get('strtoul')],
    ['__isoc23_strtoll', callAbi.get('strtoll')], ['__isoc23_strtoull', callAbi.get('strtoull')],
    ['objc_msgSend$count', objcStubAbi], ['_objc_msgSendSuper2$init', objcStubAbi],
  ]) {
    inputs.set(alias, expected);
    inputs.set(`imp___stubs__${alias}`, expected);
  }
  assert.equal(inputs.size, 2127);
  resetAllTelemetry();
  for (const [name, expected] of inputs) {
    const native = withEngineMode('wasm', () => lookupCallAbiWasm(name));
    assert.ok(native, `expected a compiled descriptor for ${name}`);
    assert.deepEqual(native, expected, name);
    assert.equal(withEngineMode('js', () => lookupCallAbiWasm(name)), null, name);
  }
  for (const mode of ['js', 'wasm']) {
    assert.equal(withEngineMode(mode, () => lookupCallAbiWasm('customCaption')), null);
  }
  assert.equal(getWasmCallCount('analysis'), inputs.size + 1, 'no fallback-to-fallback comparisons');
});

test('REG-CALL-ABI-UNAVAILABLE: the UTF-8 limit cannot trigger a second resolver', () => {
  const boundary = 'malloc@x' + 'é'.repeat(252);
  const before = getWasmCallCount('analysis');
  assert.deepEqual(withEngineMode('auto', () => lookupCallAbiWasm(boundary)), callAbi.get('malloc'));
  assert.equal(withEngineMode('auto', () => lookupCallAbiWasm('customCaption')), null);
  assert.equal(withEngineMode('wasm', () => lookupCallAbiWasm(boundary + 'x')), null);
  assert.throws(() => withEngineMode('auto', () => lookupCallAbiWasm(boundary + 'x')),
    { code: 'AUTO_WASM_REQUIRED', operation: 'hex_lookup_call_abi' });
  assert.equal(getWasmCallCount('analysis'), before + 2);

  // A direct branch at 0x10100 forwards to the named import at 0x10200.
  const code = 'uint64 f(void)\n{\n  x0 = 1;\n  return sub_10100(/* arguments unknown */);\n}';
  const render = (name, autoWasm) => postprocessWasmGeneralC(code, {
    autoWasm, symbolFor: addr => addr === 0x10200n ? name : null,
    readBytes: addr => addr === 0x10100n ? wordsToBytes([0x14000040]) : null,
  });
  assert.equal(withEngineMode('wasm', () => render(boundary, true)).hasUnprovenCallArgs, false);
  const unresolved = withEngineMode('wasm', () => render(boundary + 'x', false));
  assert.equal(unresolved.hasUnprovenCallArgs, true);
  assert.match(unresolved.text, /arguments unknown/);
  assert.throws(() => withEngineMode('wasm', () => render(boundary + 'x', true)),
    { code: 'AUTO_WASM_REQUIRED', operation: 'hex_lookup_call_abi' });
});

test('program scan: implicit and explicit counts retain independent results across scratch reuse', () => {
  const source = new Uint32Array(32774).fill(0xd503201f); // NOP
  source[2] = 0xd65f03c0; // RET
  const words = source.subarray(2, 32773);
  const ex = getHexEngineExports();
  function scan(count) {
    const session = wasmCreateArm64ProgramScanSession({ rangeStart: 0x1000n, totalWords: words.length });
    assert.ok(session);
    const parts = [];
    try {
      session.scanChunk(words, count, (kinds) => {
        assert.notEqual(kinds.buffer, ex.memory.buffer, 'callbacks own their result, not shared scratch');
        parts.push(kinds);
      });
    } finally {
      session.dispose();
    }
    assert.deepEqual(parts.map(part => part.length), [32768, 3]);
    assert.notEqual(parts[0][0], parts[1][0], 'the first result still starts with RET');
    return parts;
  }
  assert.deepEqual(scan(undefined), scan(words.length));
});

test('program scan: cancelling a callback does not dispose the session or leave it busy', () => {
  const session = wasmCreateArm64ProgramScanSession({ rangeStart: 0x1000n, totalWords: 2 });
  assert.ok(session);
  try {
    const cancelled = new Error('stop this page');
    assert.throws(() => session.scanChunk(Uint32Array.of(0xd503201f), 1, () => { throw cancelled; }),
      err => err === cancelled);
    let delivered = 0;
    session.scanChunk(Uint32Array.of(0xd65f03c0), 1, kinds => { delivered += kinds.length; });
    assert.equal(delivered, 1);
  } finally {
    session.dispose();
  }
});

test('analysis: local copy errors use JS telemetry and leave the current engine available', () => {
  const lines = ['x0 = 1;', 'show();'];
  const bytes = wordsToBytes([0xd503201f, 0xd65f03c0]);
  const ex = getHexEngineExports();
  const readCaller = () => inferCallerDefinedArgRegs(lines, 1, 'show()');
  const readEntry = () => scanArm64EntryArgRegs(bytes);
  assert.deepEqual(withEngineMode('wasm', readCaller), { intCount: 1, fpCount: 0, found: true });
  assert.deepEqual(withEngineMode('wasm', readEntry), { intCount: 0, fpCount: 0, isTailThunk: false });
  const noCopy = () => { throw new Error('local copy unavailable'); };
  Object.defineProperty(lines, 'slice', { value: noCopy });
  Object.defineProperty(bytes, 'subarray', { value: noCopy });
  resetAllTelemetry();
  assert.equal(withEngineMode('wasm', readCaller), null);
  assert.equal(withEngineMode('wasm', readEntry), null);
  assert.equal(getFallbackCount('analysis:js_exception'), 2);
  assert.throws(() => withEngineMode('auto', readCaller),
    { code: 'AUTO_WASM_REQUIRED', operation: 'hex_infer_caller_arg_regs' });
  assert.throws(() => withEngineMode('auto', readEntry),
    { code: 'AUTO_WASM_REQUIRED', operation: 'hex_scan_arm64_entry_arg_regs' });
  assert.equal(getFallbackCount('analysis:js_exception'), 4);
  assert.equal(getWasmCallCount('analysis'), 0);
  assert.equal(getFallbackCount('analysis:wasm_exception'), 0);
  assert.equal(getHexEngineExports(), ex);
});

test('REG-ARG-SCAN-UNAVAILABLE: a failed site cannot certify a shared call or drop variadic arguments', () => {
  const call = 'sub_10100(/* arguments unknown */);';
  for (const symbol of ['worker_fn', 'imp___stubs___objc_msgSend$title', 'printf']) {
    for (const mode of ['js', 'wasm']) {
      const source = ['uint64 sub_10100 (__HEX_ANY_ARGS);', 'uint64 f(uint64 a1)', '{',
        'x0 = a1;', 'x1 = 2;', ' '.repeat(16384) + call, ...Array(17).fill(''),
        'x0 = a1;', call, 'return x0;', '}'].join('\n');
      const out = withEngineMode(mode, () => postprocessWasmGeneralC(source, { symbolFor: () => symbol }));
      assert.equal(out.hasUnprovenCallArgs, true, mode + ' ' + symbol);
      assert.ok(out.text.includes(call), mode + ' ' + symbol);
      assert.ok(out.text.includes('uint64 sub_10100 (__HEX_ANY_ARGS);'));
      if (symbol !== 'printf') assert.equal(out.text.split(call).length, 3);
    }
  }
});

test('REG-ARG-SCAN-UNAVAILABLE: disabled entry scans neither populate nor reuse the binary cache', () => {
  const source = 'uint64 f(void)\n{\n  return sub_10100(/* arguments unknown */);\n}';
  const options = { fileBytes: new Uint8Array(4), readBytes: () => wordsToBytes([0x91000440, 0xd65f03c0]) };
  const render = mode => withEngineMode(mode, () => postprocessWasmGeneralC(source, options));
  assert.match(render('js').text, /arguments unknown/);
  assert.match(render('auto').text, /sub_10100\(x0, x1, x2\)/);
  assert.match(render('js').text, /arguments unknown/);
});

test('REG-ARG-SCAN-UNAVAILABLE: a name alone cannot prove an empty argument list', () => {
  const source = 'uint64 f(void)\n{\n  return sub_10100(/* arguments unknown */);\n}';
  const options = { symbolFor: () => 'worker_fn' };
  const out = withEngineMode('wasm', () => postprocessWasmGeneralC(source, options));
  assert.match(out.text, /arguments unknown/);
  assert.equal(out.hasUnprovenCallArgs, true);
  const known = withEngineMode('wasm', () => postprocessWasmGeneralC(source,
    { ...options, readBytes: () => wordsToBytes([0xd65f03c0]) }));
  assert.match(known.text, /return worker_fn\(\);/);
  assert.equal(known.hasUnprovenCallArgs, false);
});

test('REG-ARG-SCAN-UNAVAILABLE: missing exports fail automatic requests at the required scan', async () => {
  const { registerHooks } = await import('node:module');
  const loader = new URL('../js/core/hex-engine-wasm.js', import.meta.url);
  const source = `
    import * as engine from '${loader.href}';
    export * from '${loader.href}';
    export function getHexEngineExports() {
      return { ...engine.getHexEngineExports(), hex_infer_caller_arg_regs: undefined,
        hex_scan_arm64_entry_arg_regs: undefined };
    }`;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('hex-engine-bridge.js?no-register-scans') && specifier === './hex-engine-wasm.js') {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
      }
      return next(specifier, context);
    },
  });
  try {
    const bridge = await import('../js/core/hex-engine-bridge.js?no-register-scans');
    const code = 'uint64 f(void)\n{\n  x0 = 1;\n  return sub_10100(/* arguments unknown */);\n}';
    for (const [operation, readBytes] of [
      ['hex_infer_caller_arg_regs', () => null],
      ['hex_scan_arm64_entry_arg_regs', () => wordsToBytes([0x91000440, 0xd65f03c0])],
    ]) {
      const render = (autoWasm, name = 'worker_fn') =>
        bridge.postprocessWasmGeneralC(code, { readBytes, autoWasm, symbolFor: () => name });
      const unknown = withEngineMode('wasm', () => render(false));
      assert.equal(unknown.hasUnprovenCallArgs, true);
      assert.match(unknown.text, /arguments unknown/);
      for (const mode of ['js', 'wasm', 'auto']) {
        // A named call in disabled mode now stops earlier at the ABI lookup.
        // Also exercise each missing scan without a symbol in that mode.
        if (mode === 'js') {
          assert.throws(() => withEngineMode(mode, () => render(true, null)),
            { code: 'AUTO_WASM_REQUIRED', operation });
        }
        assert.throws(() => withEngineMode(mode, () => render(mode !== 'auto')),
          { code: 'AUTO_WASM_REQUIRED', operation: mode === 'js' ? 'hex_lookup_call_abi' : operation });
      }
    }
    // A failed read must not suppress the entry export check on a retry.
    const options = { fileBytes: new Uint8Array(4), readBytes: () => null };
    const retry = () => bridge.postprocessWasmGeneralC(code, options);
    assert.equal(withEngineMode('wasm', retry).hasUnprovenCallArgs, true);
    options.readBytes = () => wordsToBytes([0x91000440, 0xd65f03c0]);
    assert.throws(() => withEngineMode('auto', retry),
      { code: 'AUTO_WASM_REQUIRED', operation: 'hex_scan_arm64_entry_arg_regs' });
  } finally {
    hook.deregister();
  }
});

test('REG-ARG-SCAN-UNAVAILABLE: cancellation during a copy is terminal', () => {
  const cancelled = new DOMException('stop', 'AbortError');
  const stop = () => { throw cancelled; };
  const bytes = wordsToBytes([0xd65f03c0]);
  const lines = ['x0 = 1;', 'foo();'];
  Object.defineProperty(bytes, 'subarray', { value: stop });
  Object.defineProperty(lines, 'slice', { value: stop });
  for (const mode of ['wasm', 'auto']) {
    assert.throws(() => withEngineMode(mode, () => scanArm64EntryArgRegs(bytes)), e => e === cancelled);
    assert.throws(() => withEngineMode(mode, () => inferCallerDefinedArgRegs(lines, 1)), e => e === cancelled);
  }
});

test('#10308 a disabled BSS lookup refuses required requests while manual and invalid requests remain empty', async () => {
  const {wasmElfLocalBssSizes} = await import('../js/core/hex-engine-bridge.js');
  const valid = new Uint8Array(64);
  for (const mode of [{autoWasm:true},{engineOnly:true}]) {
    assert.throws(() => wasmElfLocalBssSizes(valid,[4n],{_engine:'js',...mode}),
      {code:'AUTO_WASM_REQUIRED', operation:'hex_engine_elf_local_bss_sizes'});
    assert.equal(wasmElfLocalBssSizes(valid,[],{_engine:'js',...mode}),null);
  }
  assert.equal(wasmElfLocalBssSizes(valid,[4n],{_engine:'js'}),null);
});
