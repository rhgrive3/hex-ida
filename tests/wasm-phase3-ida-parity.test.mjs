import test from 'node:test';
import assert from 'node:assert/strict';

import {
  idaStyleLines,
  idaStyleText,
  liftReexecutableText,
  magicDivisor,
  matchMagicDivision,
} from '../js/decompiler/ida-style.js';
import {
  HEX_IDA_EXPR_IS_TYPE_NAME,
  HEX_IDA_EXPR_IS_FUNC_PTR_TYPE,
  HEX_IDA_EXPR_HAS_INDIRECT_CALL,
  HEX_IDA_EXPR_IS_PURE,
  HEX_IDA_EXPR_IS_ATOM,
  HEX_IDA_EXPR_IS_POSTFIX,
  HEX_IDA_EXPR_IS_UNARY,
  HEX_IDA_EXPR_IS_PTR_NARROW_GUARD,
  classifyExprWasm,
  countIdentWasm,
  writesAnywhereWasm,
  replaceIdentsWasm,
  dropRedundantParensWasm,
  simplifyNegationsWasm,
} from '../js/decompiler/ida-passes-wasm-bridge.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import { getWasmCallCount, getFallbackCount, resetAllTelemetry } from '../js/core/hex-engine-bridge.js';

// #10175: a chained style call records ida_style_full and makes no
// individual bridge calls. Check both paths explicitly, including the
// micro-pass counters required by the original tests (see Phase 15).
function runStyleBoth(fn) {
  const legacy = runBoth(() => fn({ stages: { annotateNames: ({ recs }) => recs } }));
  const native = runBoth(() => fn({}));
  assert.ok(getWasmCallCount('ida_style_full') >= 1);
  assert.equal(getFallbackCount('ida_style_full'), 0);
  assert.deepEqual(native.wasmRes, native.jsRes);
  assert.deepEqual(native.jsRes, legacy.jsRes);
  return legacy;
}

function runBoth(fn) {
  const prev = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    const jsRes = fn();
    resetAllTelemetry();
    globalThis.HEX_ENGINE = 'wasm';
    const wasmRes = fn();
    const calls = getWasmCallCount('ida_passes');
    return { jsRes, wasmRes, calls };
  } finally {
    if (prev === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = prev;
  }
}

test('Phase 3 exports are present on hex_engine.wasm', () => {
  const ex = getHexEngineExports();
  assert.ok(ex, 'hex_engine.wasm must initialize');
  for (const name of [
    'hex_ida_magic_divisor',
    'hex_ida_match_magic_division',
    'hex_ida_classify_expr',
    'hex_ida_count_ident',
    'hex_ida_writes_anywhere',
    'hex_ida_subst_ident',
    'hex_ida_drop_redundant_parens',
    'hex_ida_simplify_negations',
  ]) {
    assert.equal(typeof ex[name], 'function', `missing WASM export ${name}`);
  }
});

test('Phase 3 parity: magicDivisor & matchMagicDivision (signed, unsigned, two-shift, inexact rejection)', () => {
  const divCases = [
    [0x66666667n, 34n, 'signed'],
    [0x55555556n, 32n, 'signed'],
    [0xCCCCCCCDn, 35n, 'unsigned'],
    [0x66666666n, 34n, 'signed'],
    [0xAAAAAAABn, 33n, 'unsigned'],
    [1n, 32n, 'signed'],
    [0x66666667n, 31n, 'signed'],
  ];
  for (const [M, S, kind] of divCases) {
    const { jsRes, wasmRes, calls } = runBoth(() => magicDivisor(M, S, kind));
    assert.equal(wasmRes, jsRes, `magicDivisor(${M}, ${S}, ${kind})`);
    assert.ok(calls >= 1);
  }

  const exprCases = [
    '(((int64_t)(int32_t)x * 0x66666667LL) >> 34) + (((int64_t)(int32_t)x * 0x66666667LL) >> 63)',
    '(((int64_t)(int32_t)x * 0x55555556LL) >> 32) - ((int32_t)x >> 31)',
    '((uint64_t)(uint32_t)n * 0xCCCCCCCDULL) >> 35',
    '((int)((unsigned __int64)((int64_t)(int32_t)x * 0x66666667LL) >> 32) >> 2) + (((int64_t)(int32_t)x * 0x66666667LL) >> 63)',
    '((uint64_t)(int32_t)n * 0xCCCCCCCDULL) >> 35',
    'x + y',
  ];
  for (const expr of exprCases) {
    const { jsRes, wasmRes, calls } = runBoth(() => matchMagicDivision(expr));
    assert.equal(wasmRes, jsRes, `matchMagicDivision(${expr})`);
    assert.ok(calls >= 1);
  }
});

test('Phase 3 Guard 1 parity: isFuncPtrType, hasIndirectCall, isPureExpr preserve indirect calls', () => {
  const allMask =
    HEX_IDA_EXPR_IS_TYPE_NAME |
    HEX_IDA_EXPR_IS_FUNC_PTR_TYPE |
    HEX_IDA_EXPR_HAS_INDIRECT_CALL |
    HEX_IDA_EXPR_IS_PURE |
    HEX_IDA_EXPR_IS_ATOM |
    HEX_IDA_EXPR_IS_POSTFIX |
    HEX_IDA_EXPR_IS_UNARY;

  const fnPtr = classifyExprWasm('uint64 (*)(uint64, int)', allMask);
  assert.ok((fnPtr & HEX_IDA_EXPR_IS_FUNC_PTR_TYPE) !== 0);

  const indCall = classifyExprWasm('((uint64 (*)(uint64))x8)(a1)', allMask);
  assert.ok((indCall & HEX_IDA_EXPR_HAS_INDIRECT_CALL) !== 0);
  assert.equal(indCall & HEX_IDA_EXPR_IS_PURE, 0);

  const vtblCall = classifyExprWasm('vtbl[2](self, a1)', allMask);
  assert.ok((vtblCall & HEX_IDA_EXPR_HAS_INDIRECT_CALL) !== 0);
  assert.equal(vtblCall & HEX_IDA_EXPR_IS_PURE, 0);

  const pureCast = classifyExprWasm('(uint64)(a1 + 1)', allMask);
  assert.equal(pureCast & HEX_IDA_EXPR_HAS_INDIRECT_CALL, 0);
  assert.ok((pureCast & HEX_IDA_EXPR_IS_PURE) !== 0);

  // End-to-end idaStyleText must NOT elide dead indirect calls
  const fnCode = [
    'uint64 sub_1000(uint64 a1, uint64 a2) {',
    '  uint64 x0 = 0;',
    '  x0 = ((uint64 (*)(uint64))a2)(a1);',
    '  return 1;',
    '}',
  ].join('\n');
  const { jsRes, wasmRes, calls } = runStyleBoth(options => idaStyleText(fnCode, options));
  assert.deepEqual(wasmRes, jsRes);
  assert.ok(wasmRes.code.includes('(a1);'), 'indirect call must be preserved');
  assert.ok(calls >= 1);
});

test('Phase 3 Guard 2 parity: tryNarrow vacuous-truth guard preserves unused 64-bit parameters', () => {
  const lines = [
    'uint64 sub_1010C9474(uint64 a1, uint64 a2, uint64 a3)',
    '{',
    '  uint64 x0 = 0;',
    '  x0 = (uint32_t)a1 + (uint32_t)a3;',
    '  return x0;',
    '}',
  ];
  const { jsRes, wasmRes, calls } = runStyleBoth(options => idaStyleLines(lines, options));
  assert.deepEqual(wasmRes, jsRes);
  const sig = wasmRes.lines.map((l) => (typeof l === 'string' ? l : l.text)).join('\n');
  assert.ok(!/unsigned int a2\b|uint32_t a2\b/.test(sig), 'unused 64-bit param a2 must not narrow');
  assert.ok(calls >= 1);
});

test('Phase 3 Guard 3 parity: 64-bit pointer local narrowing guard preserves &global_, (uintptr_t), (void *), (_QWORD *)', () => {
  for (const rhs of [
    '(uintptr_t)&global_102032106',
    '&global_102032106',
    '(uintptr_t)a1',
    '(_QWORD *)a1',
    '(uint64 *)a1',
    '(void *)a1',
  ]) {
    const flags = classifyExprWasm(rhs, HEX_IDA_EXPR_IS_PTR_NARROW_GUARD);
    assert.ok((flags & HEX_IDA_EXPR_IS_PTR_NARROW_GUARD) !== 0, `guard must trigger on ${rhs}`);
  }
  assert.equal(classifyExprWasm('(uint32_t)a1', HEX_IDA_EXPR_IS_PTR_NARROW_GUARD) & HEX_IDA_EXPR_IS_PTR_NARROW_GUARD, 0);

  const code = [
    'uint32_t sub_2000(uint64 a1) {',
    '  uint64 v7 = 0;',
    '  v7 = (uintptr_t)&global_102032106;',
    '  return (uint32_t)v7;',
    '}',
  ].join('\n');
  const { jsRes, wasmRes, calls } = runStyleBoth(options => idaStyleText(code, options));
  assert.deepEqual(wasmRes, jsRes);
  assert.ok(!/uint32_t v7\b|unsigned int v7\b/.test(wasmRes.code), '64-bit pointer local v7 must not narrow');
  assert.ok(calls >= 1);
});

test('Phase 3 parity: direct WASM kernels (countIdent, writesAnywhere, replaceIdents, dropRedundantParens, simplifyNegations)', () => {
  assert.equal(countIdentWasm('x0 = x0 + x0_1 + 0x0;', 'x0'), 2);
  assert.equal(writesAnywhereWasm('if (a && x0 == 1) p->x0 = 2;', 'x0'), false);
  assert.equal(writesAnywhereWasm('x0 += 1;', 'x0'), true);
  assert.equal(writesAnywhereWasm('foo(&x0);', 'x0'), true);
  assert.equal(replaceIdentsWasm('x0 = p->x0 + s.x0 + x0;', new Map([['x0', 'v1']])), 'v1 = p->x0 + s.x0 + v1;');
  const largeMap = new Map([['d0', 'v1'], ...Array.from({ length: 16 }, (_, i) => [`x${i}`, `v${i}`])]);
  assert.equal(replaceIdentsWasm('return 0xd0;', largeMap), 'return 0xd0;');
  assert.equal(dropRedundantParensWasm('if (((a) + (b)) == (1)) return (x);'), 'if ((a + b) == 1) return x;');
  // Regression (Lane 2): negative literal must NOT be treated as atom (prevents `x-(-1)` -> `x--1`)
  assert.equal(dropRedundantParensWasm('x-(-1)'), 'x-(-1)');
  assert.equal(dropRedundantParensWasm('(int)(-1)'), '(int)(-1)');
  // Regression (Lane 7): `&x && y` and `a&&&x` parity with JS `writesAnywhere`
  assert.equal(writesAnywhereWasm('if (&x && y)', 'x'), true);
  assert.equal(writesAnywhereWasm('if (a & x && y)', 'x'), true);
  assert.equal(writesAnywhereWasm('if (a&&&x)', 'x'), true);
  assert.equal(simplifyNegationsWasm('if (!(a >= b)) return 0;', false), 'if (a < b) return 0;');
  assert.equal(simplifyNegationsWasm('if (!(a >= 1.5)) return 0;', false), 'if (!(a >= 1.5)) return 0;');
});

test('Phase 3 parity: idaStyleText & liftReexecutableText end-to-end match JS 1:1', () => {
  const sample = [
    'typedef unsigned long long uint64;',
    'typedef unsigned int uint32_t;',
    'uint64 sub_3000(uint64 a1, uint64 a2) {',
    '  uint64 x8 = 0;',
    '  uint64 x9 = 0;',
    '  x8 = (a1);',
    '  x9 = (((int64_t)(int32_t)x8 * 0x66666667LL) >> 34) + (((int64_t)(int32_t)x8 * 0x66666667LL) >> 63);',
    '  if (!(x9 >= 10)) {',
    '    return (x9 + 1);',
    '  }',
    '  return (x9);',
    '}',
  ].join('\n');

  const r1 = runStyleBoth(options => idaStyleText(sample, options));
  assert.deepEqual(r1.wasmRes, r1.jsRes);
  assert.ok(r1.calls >= 1);

  const r2 = runStyleBoth(options => liftReexecutableText(sample, options));
  assert.deepEqual(r2.wasmRes, r2.jsRes);
  assert.ok(r2.calls >= 1);
});
