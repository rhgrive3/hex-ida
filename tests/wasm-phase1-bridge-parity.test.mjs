// #10201: Run node scripts/build-wasm.mjs before local tests. The bundled WASM may lag this source revision.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import {
  HEX_OK,
  HEX_SEC_CLASS_ZEROFILL,
  HEX_SEC_CLASS_RODATA,
  HEX_SEC_CLASS_WRITABLE_DATA,
  HEX_SEC_CLASS_STRING_DATA,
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

test('hex_scan_arm64_entry_arg_regs: 1:1 JS vs WASM parity across normal, 64-insn boundary, tail-thunk, and adversarial cases', () => {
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

  const cases = [
    { name: 'empty', bytes: new Uint8Array(0) },
    { name: 'short-3B', bytes: new Uint8Array([1, 2, 3]) },
    { name: 'zero-sentinel', bytes: wordsToBytes([0, ADD_X0_X0_1]) },
    { name: 'ffff-sentinel', bytes: wordsToBytes([0xffffffff, ADD_X0_X0_1]) },
    { name: 'simple-x0', bytes: wordsToBytes([ADD_X0_X0_1, RET]) },
    { name: 'clobber-x0-read-x1', bytes: wordsToBytes([MOVZ_X0_0, ADD_X0_X0_X1, RET]) },
    { name: 'fp-d0-d2', bytes: wordsToBytes([FADD_D0_D0_D2, RET]) },
    { name: 'movi-self-eor-clobber-fp', bytes: wordsToBytes([MOVI_V0_0, EOR_V1_V1_V1, FADD_D0_D0_D2, RET]) },
    { name: 'stub-br-before-read', bytes: wordsToBytes([BR_X16]) },
    { name: 'tail-thunk-after-read', bytes: wordsToBytes([ADD_X0_X0_1, B_0]) },
    { name: 'bl-no-rw', bytes: wordsToBytes([BL_0]) },
    { name: 'bl-after-write-x0', bytes: wordsToBytes([MOVZ_X0_0, BL_0]) },
    { name: '64-insn-inside', bytes: wordsToBytes([...Array(63).fill(NOP), ADD_X0_X3_1]) },
    { name: '65-insn-outside', bytes: wordsToBytes([...Array(64).fill(NOP), ADD_X0_X3_1]) },
    { name: 'unaligned-tail-7B', bytes: new Uint8Array([...wordsToBytes([ADD_X0_X0_1]), 0xaa, 0xbb, 0xcc]) },
  ];

  resetAllTelemetry();
  for (const tc of cases) {
    const jsRes = withEngineMode('js', () => scanArm64EntryArgRegs(tc.bytes));
    const wasmRes = withEngineMode('wasm', () => scanArm64EntryArgRegs(tc.bytes));
    assert.deepEqual(wasmRes, jsRes, `Parity mismatch on ${tc.name}`);
  }
  assert.ok(getWasmCallCount('analysis') > 0, 'WASM path should be exercised');
});

test('hex_infer_caller_arg_regs: 1:1 JS vs WASM parity across barriers, x0/d0 return preservation, inline prefix, and 16-line cap', () => {
  const cases = [
    {
      name: 'basic-x0-x2-d1',
      lines: ['  x0 = a1;', '  x2 = 5;', '  d1 = 1.0;', '  sub_1000(/* arguments unknown */);'],
      idx: 3,
      marker: 'sub_1000(/* arguments unknown */);',
    },
    {
      name: 'prior-call-preserves-x0-blocks-x3',
      lines: ['  x3 = 99;', '  x0 = foo(x3);', '  x1 = 2;', '  sub_2000(/* arguments unknown */);'],
      idx: 3,
      marker: 'sub_2000(/* arguments unknown */);',
    },
    {
      name: 'prior-call-preserves-d0',
      lines: ['  d0 = sin(d0);', '  sub_3000(/* arguments unknown */);'],
      idx: 1,
      marker: 'sub_3000(/* arguments unknown */);',
    },
    {
      name: 'hex-builtin-is-not-call-barrier',
      lines: ['  x2 = 7;', '  d0 = __hex_u64_to_f64(x0);', '  sub_4000(/* arguments unknown */);'],
      idx: 2,
      marker: 'sub_4000(/* arguments unknown */);',
    },
    {
      name: 'indirect-call-barrier',
      lines: ['  x4 = 1;', '  x0 = ((uint64 (*)(uint64))(uintptr_t)x8)(x0);', '  sub_5000(/* arguments unknown */);'],
      idx: 2,
      marker: 'sub_5000(/* arguments unknown */);',
    },
    {
      name: 'inline-prefix-after-brace',
      lines: ['  if (cond) { x0 = 1; x1 = 2; sub_6000(/* arguments unknown */); }'],
      idx: 0,
      marker: 'sub_6000(/* arguments unknown */);',
    },
    {
      name: 'label-barrier',
      lines: ['  x5 = 1;', 'loc_100:', '  x0 = 2;', '  sub_7000(/* arguments unknown */);'],
      idx: 3,
      marker: 'sub_7000(/* arguments unknown */);',
    },
    {
      name: '16-line-cap',
      lines: ['  x6 = 1;', ...Array(16).fill('  // filler'), '  sub_8000(/* arguments unknown */);'],
      idx: 17,
      marker: 'sub_8000(/* arguments unknown */);',
    },
  ];

  for (const tc of cases) {
    const jsRes = withEngineMode('js', () => inferCallerDefinedArgRegs(tc.lines, tc.idx, tc.marker));
    const wasmRes = withEngineMode('wasm', () => inferCallerDefinedArgRegs(tc.lines, tc.idx, tc.marker));
    assert.deepEqual(wasmRes, jsRes, `Parity mismatch on ${tc.name}`);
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
  assert.equal(withEngineMode('js', () => inferCallerDefinedArgRegs(lines, 1, 'foo()')).intCount, 1);
});

test('hex_parse_format_specifiers: 1:1 JS vs WASM parity for printf/scanf/flags/width/scansets/caps/malformed + ObjC %@ & positional', () => {
  const parityCases = [
    ['hello world', 'printf', 0],
    ['%% %d %ld %lld %zu %u %x %c %s %p %f %g %n', 'printf', 0],
    ['%*.*s %10.4f', 'printf', 1],
    ['%d %d %d %d %d %d %d %d %d %d', 'printf', 2],
    ['%f %f %f %f %f %f %f %f %f', 'printf', 0],
    ['%d %*d %[a-z] %[^]] %[]a] %lf', 'scanf', 1],
    ['truncated %', 'printf', 0],
    ['truncated %12', 'printf', 0],
    ['truncated %l', 'printf', 0],
    ['unterminated %[abc', 'scanf', 0],
    ['', 'printf', 0],
  ];

  for (const [fmt, kind, regIdx] of parityCases) {
    const jsRes = withEngineMode('js', () => parseFormatSpecifiers(fmt, kind, regIdx));
    const wasmRes = withEngineMode('wasm', () => parseFormatSpecifiers(fmt, kind, regIdx));
    assert.deepEqual(wasmRes, jsRes, `Parity mismatch on fmt=${JSON.stringify(fmt)} kind=${kind}`);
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
});

test('hex_rewrite_void_tail_returns: 1:1 parity + fixes trailing-semicolon & braceless if/else/multi-line cases', () => {
  const cases = [
    {
      name: 'standalone-return',
      src: '  return sub_1000(/* arguments unknown */);\n',
      oldCall: 'sub_1000(/* arguments unknown */)',
      newCall: 'free((void *)(uintptr_t)x0)',
      tailRet: 'return 0;',
    },
    {
      name: 'braceless-if',
      src: '  if (x8 == 0) return sub_1000(/* arguments unknown */);\n  x0 = 1;\n',
      oldCall: 'sub_1000(/* arguments unknown */)',
      newCall: '__ZdlPv(x0)',
      tailRet: 'return 0;',
    },
    {
      name: 'braceless-else',
      src: '  else return sub_1000(/* arguments unknown */);\n',
      oldCall: 'sub_1000(/* arguments unknown */)',
      newCall: 'objc_release(x0)',
      tailRet: 'return;',
    },
    {
      name: 'case-label',
      src: '  case 1: return sub_1000(/* arguments unknown */);\n',
      oldCall: 'sub_1000(/* arguments unknown */)',
      newCall: 'abort()',
      tailRet: 'return 0;',
    },
    {
      name: 'trailing-semicolon-oldCall-bugfix',
      src: '  if (cond) return sub_1000(/* arguments unknown */);\n',
      oldCall: 'sub_1000(/* arguments unknown */);',
      newCall: 'free((void *)(uintptr_t)x0)',
      tailRet: 'return 0;',
    },
    {
      name: 'ident-boundary-guard',
      src: '  my_return sub_1000(/* arguments unknown */);\n',
      oldCall: 'sub_1000(/* arguments unknown */)',
      newCall: 'free(x0)',
      tailRet: 'return 0;',
    },
  ];

  for (const tc of cases) {
    const jsRes = withEngineMode('js', () => replaceVoidTailReturn(tc.src, tc.oldCall, tc.newCall, tc.tailRet));
    const wasmRes = withEngineMode('wasm', () => replaceVoidTailReturn(tc.src, tc.oldCall, tc.newCall, tc.tailRet));
    assert.equal(wasmRes, jsRes, `Parity mismatch on ${tc.name}`);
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

test('hex_classify_section: 1:1 JS vs WASM parity for Mach-O zerofill, ELF SHT_NOBITS, rodata, and writable data', () => {
  const sections = [
    { sec: { name: '__DATA,__common', fileOffset: 0, fileSize: 0, flags: 1 }, elf: false, expectZero: true },
    { sec: { name: '__DATA,__bss', zerofill: true }, elf: false, expectZero: true },
    { sec: { name: '.bss', type: 8, flags: 0x3n }, elf: true, expectZero: true },
    { sec: { name: '__TEXT,__cstring', readOnly: true }, elf: false, expectZero: false, expectRo: true, expectStr: true },
    { sec: { name: '.rodata.str1.1', type: 1, flags: 0x2n }, elf: true, expectZero: false, expectRo: true, expectStr: true },
    { sec: { name: '__DATA,__data', writable: true, fileSize: 1024 }, elf: false, expectZero: false, expectW: true },
  ];
  for (const tc of sections) {
    const jsCls = withEngineMode('js', () => classifySectionWasm(tc.sec, tc.elf));
    const wasmCls = withEngineMode('wasm', () => classifySectionWasm(tc.sec, tc.elf));
    assert.equal(wasmCls, jsCls, `Parity mismatch on section ${tc.sec.name}`);
    assert.equal((wasmCls & HEX_SEC_CLASS_ZEROFILL) !== 0, Boolean(tc.expectZero));
    if (tc.expectRo) assert.ok((wasmCls & HEX_SEC_CLASS_RODATA) !== 0);
    if (tc.expectW) assert.ok((wasmCls & HEX_SEC_CLASS_WRITABLE_DATA) !== 0);
    if (tc.expectStr) assert.ok((wasmCls & HEX_SEC_CLASS_STRING_DATA) !== 0);
  }
});

test('Phase 1 cross-review regression guards: multi-line braceless if/else, overflow cap, NUL, == guard, JS/WASM lookupCallAbiWasm parity, and fileSize=0 PROGBITS', () => {
  // 1. Multi-line braceless if/else with comment intervening (JS vs WASM parity)
  const mlSrc = '  if (x0 == 0)\n    // comment\n    return sub_1000(/* arguments unknown */);\n  x1 = 2;\n';
  const mlJs = withEngineMode('js', () => replaceVoidTailReturn(mlSrc, 'sub_1000(/* arguments unknown */)', 'free(x0)', 'return 0;'));
  const mlWasm = withEngineMode('wasm', () => replaceVoidTailReturn(mlSrc, 'sub_1000(/* arguments unknown */)', 'free(x0)', 'return 0;'));
  assert.equal(mlWasm, mlJs);
  assert.ok(mlWasm.includes('{\n      free(x0);\n      return 0;\n    }'));

  // 2. } else and } else if (...) braceless wrap in WASM
  const elseIfSrc = '  if (a) { bar(); } else if (b) return sub_1000(/* arguments unknown */);\n';
  const elseIfWasm = withEngineMode('wasm', () => replaceVoidTailReturn(elseIfSrc, 'sub_1000(/* arguments unknown */)', 'free(x0)', 'return;'));
  assert.ok(elseIfWasm.includes('else if (b) {\n    free(x0);\n    return;\n  }'));

  // 3. Embedded NUL & >64 format specifiers overflow cap parity
  const nulFmt = '%d\0%s';
  assert.deepEqual(
    withEngineMode('wasm', () => parseFormatSpecifiers(nulFmt, 'printf', 0)),
    withEngineMode('js', () => parseFormatSpecifiers(nulFmt, 'printf', 0)),
  );
  const longFmt = '%d '.repeat(65) + '%f';
  const longWasm = withEngineMode('wasm', () => parseFormatSpecifiers(longFmt, 'printf', 0));
  const longJs = withEngineMode('js', () => parseFormatSpecifiers(longFmt, 'printf', 0));
  assert.deepEqual(longWasm, longJs);
  assert.ok(longWasm.regs.includes('d0'), 'late %f after 65 %d must still populate d0');

  // 4. inferCallerDefinedArgRegs: == comparison is not assignment, and inline stmt >512B works
  const cmpLines = ['  x3 == 0;', '  x0 = 1;', '  sub_1000(/* arguments unknown */);'];
  assert.deepEqual(
    withEngineMode('wasm', () => inferCallerDefinedArgRegs(cmpLines, 2, 'sub_1000(/* arguments unknown */);')),
    { intCount: 1, fpCount: 0, found: true },
  );
  assert.deepEqual(
    withEngineMode('js', () => inferCallerDefinedArgRegs(cmpLines, 2, 'sub_1000(/* arguments unknown */);')),
    { intCount: 1, fpCount: 0, found: true },
  );
  const longInline = ['  x2 = ' + '1+'.repeat(300) + '0; x0 = 1; sub_1000(/* arguments unknown */);'];
  assert.deepEqual(
    withEngineMode('wasm', () => inferCallerDefinedArgRegs(longInline, 0, 'sub_1000(/* arguments unknown */);')),
    { intCount: 3, fpCount: 0, found: true },
  );

  // 5. lookupCallAbiWasm JS vs WASM 1:1 parity on non-variadic, _Exit, @GLIBC, imp___stubs__, and POSIX-only
  for (const sym of ['malloc', 'pow', 'ldexp', '_Exit', 'read@GLIBC_2.2.5', 'imp___stubs__malloc', 'imp___stubs___objc_msgSend$foo', 'imp___stubs____isoc99_scanf', '  free  ']) {
    const jsRes = withEngineMode('js', () => lookupCallAbiWasm(sym));
    const wasmRes = withEngineMode('wasm', () => lookupCallAbiWasm(sym));
    assert.deepEqual(wasmRes, jsRes, `lookupCallAbiWasm JS/WASM parity mismatch for ${JSON.stringify(sym)}`);
  }

  // 6. classifySectionWasm: fileSize=0 on ELF SHT_PROGBITS / readOnly / inline bytes must NOT become ZEROFILL
  const progbitsEmpty = { name: '.rodata', type: 1, flags: 0x2n, fileSize: 0, size: 16 };
  assert.equal(withEngineMode('wasm', () => classifySectionWasm(progbitsEmpty, true)) & HEX_SEC_CLASS_ZEROFILL, 0);
  const elfWriteFlags = { name: '.data', type: 1, flags: 1, size: 64 };
  assert.equal(withEngineMode('wasm', () => classifySectionWasm(elfWriteFlags, true)) & HEX_SEC_CLASS_ZEROFILL, 0);
});

test('call ABI: fallback agrees with the compiled table for every declared name and decoration', () => {
  const names = new Set([
    ...Object.keys(WASM_GENERAL_LIBC_SPECS), ...STANDARD_C_VOID_RETURN_FUNCS, ...STANDARD_C_POSIX_DECLARED,
  ]);
  assert.ok(names.size >= 509, 'exercise the complete baseline catalog, including POSIX-only entries');
  const inputs = new Set();
  for (const name of names) {
    inputs.add(name);
    inputs.add(`_${name}`);
    inputs.add(`imp___stubs__${name}`);
    inputs.add(`${name}@LIB_1.0`);
  }
  for (const alias of ['__isoc99_scanf', '__isoc99_sscanf', '__isoc99_fscanf', '__isoc23_scanf',
    '__isoc23_sscanf', '__isoc23_fscanf', '__isoc23_strtol', '__isoc23_strtoul',
    '__isoc23_strtoll', '__isoc23_strtoull', 'objc_msgSend$count', '_objc_msgSendSuper2$init']) {
    inputs.add(alias);
    inputs.add(`imp___stubs__${alias}`);
  }
  resetAllTelemetry();
  for (const name of inputs) {
    const native = withEngineMode('wasm', () => lookupCallAbiWasm(name));
    assert.ok(native, `expected a compiled descriptor for ${name}`);
    assert.deepEqual(withEngineMode('js', () => lookupCallAbiWasm(name)), native, name);
  }
  for (const mode of ['js', 'wasm']) {
    assert.equal(withEngineMode(mode, () => lookupCallAbiWasm('customCaption')), null);
  }
  assert.equal(getWasmCallCount('analysis'), inputs.size + 1, 'no fallback-to-fallback comparisons');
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
  const expectedCaller = withEngineMode('js', readCaller);
  const expectedEntry = withEngineMode('js', readEntry);
  const noCopy = () => { throw new Error('local copy unavailable'); };
  Object.defineProperty(lines, 'slice', { value: noCopy });
  Object.defineProperty(bytes, 'subarray', { value: noCopy });
  resetAllTelemetry();
  assert.deepEqual(withEngineMode('wasm', readCaller), expectedCaller);
  assert.deepEqual(withEngineMode('wasm', readEntry), expectedEntry);
  assert.equal(getFallbackCount('analysis:js_exception'), 2);
  assert.equal(getFallbackCount('analysis:wasm_exception'), 0);
  assert.equal(getHexEngineExports(), ex);
});
