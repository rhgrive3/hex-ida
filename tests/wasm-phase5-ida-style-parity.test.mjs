import test from 'node:test';
import assert from 'node:assert/strict';

import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import { getWasmCallCount, getFallbackCount, resetAllTelemetry } from '../js/core/hex-engine-bridge.js';
import {
  HEX_IDA_EXPR_READS_MEMORY,
  HEX_IDA_INT_SIGNED,
  classifyExprWasm,
  intInfoWasm,
  sameTypeWasm,
  parseAssignWasm,
  bareCallWasm,
  maskWasm,
  unmaskWasm,
  foldConstTernariesWasm,
  simplifyStatementWasm,
} from '../js/decompiler/ida-passes-wasm-bridge.js';
import { idaStyleLines, idaStyleText, liftReexecutableText } from '../js/decompiler/ida-style.js';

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

function runBoth(fn) {
  resetAllTelemetry();
  const jsRes = withEngineMode('js', fn);
  resetAllTelemetry();
  const wasmRes = withEngineMode('wasm', fn);
  return {
    jsRes,
    wasmRes,
    calls: getWasmCallCount('ida_passes'),
    fallbacks: getFallbackCount('ida_passes'),
  };
}

test('Phase 5 WASM exports are present on hex_engine.wasm', () => {
  const ex = getHexEngineExports();
  assert.ok(ex, 'hex_engine.wasm exports must load');
  for (const name of [
    'hex_ida_int_info',
    'hex_ida_same_type',
    'hex_ida_parse_assign',
    'hex_ida_bare_call',
    'hex_ida_mask',
    'hex_ida_unmask',
    'hex_ida_fold_const_ternaries',
    'hex_ida_simplify_statement',
  ]) {
    assert.equal(typeof ex[name], 'function', `missing export ${name}`);
  }
});

test('Phase 5 parity: intInfo, sameType, readsMemory, parseAssign, bareCall', () => {
  assert.equal(intInfoWasm('uint32_t'), 32);
  assert.equal(intInfoWasm('int32_t'), 32 | HEX_IDA_INT_SIGNED);
  assert.equal(intInfoWasm('unsigned   long\tlong'), 64);
  assert.equal(intInfoWasm('unsigned __int128'), 128);
  assert.equal(intInfoWasm('double'), 0);

  assert.equal(sameTypeWasm('uint64_t', 'unsigned __int64'), true);
  assert.equal(sameTypeWasm('char**', 'char * *'), true);
  assert.equal(sameTypeWasm('int *', 'int32_t *'), false);
  assert.equal(sameTypeWasm('int32_t', 'int'), true);

  assert.equal((classifyExprWasm('*(uint32_t *)p', HEX_IDA_EXPR_READS_MEMORY) & HEX_IDA_EXPR_READS_MEMORY) !== 0, true);
  assert.equal((classifyExprWasm('a[i]', HEX_IDA_EXPR_READS_MEMORY) & HEX_IDA_EXPR_READS_MEMORY) !== 0, true);
  assert.equal((classifyExprWasm('p->x', HEX_IDA_EXPR_READS_MEMORY) & HEX_IDA_EXPR_READS_MEMORY) !== 0, true);
  assert.equal((classifyExprWasm('global_1000 + 1', HEX_IDA_EXPR_READS_MEMORY) & HEX_IDA_EXPR_READS_MEMORY) !== 0, true);
  assert.equal((classifyExprWasm('&global_1000', HEX_IDA_EXPR_READS_MEMORY) & HEX_IDA_EXPR_READS_MEMORY) !== 0, false);
  assert.equal((classifyExprWasm('a + b * 2', HEX_IDA_EXPR_READS_MEMORY) & HEX_IDA_EXPR_READS_MEMORY) !== 0, false);

  assert.deepEqual(parseAssignWasm('x0 = a + 1;'), { lhs: 'x0', rhs: 'a + 1' });
  assert.equal(parseAssignWasm('x0 == a;'), null);
  assert.equal(parseAssignWasm('x0 = 1; y0 = 2;'), null);

  assert.equal(bareCallWasm('(uint32_t)foo(a, b)'), 'foo(a, b)');
  assert.equal(bareCallWasm('((uint64 (*)(uint64))x8)(a1)'), '((uint64 (*)(uint64))x8)(a1)');
  assert.equal(bareCallWasm('sizeof(x)'), null);
  assert.equal(bareCallWasm('a + foo(b)'), null);
});

test('Phase 5 parity: mask & unmask round-trip with escaped quotes, block & line comments', () => {
  const line = '  printf("hi \\"there\\" /* not cmt */", \'a\') /* blk */; // trailing cmt  ';
  const m = maskWasm(line);
  assert.ok(m);
  assert.equal(m.code, 'printf(__hexlit0__, __hexlit1__) __hexlit2__;');
  assert.deepEqual(m.lits, ['"hi \\"there\\" /* not cmt */"', "'a'", '/* blk */']);
  assert.equal(m.cmt, '// trailing cmt');
  assert.equal(unmaskWasm(m.code, m.lits), 'printf("hi \\"there\\" /* not cmt */", \'a\') /* blk */;');

  // Plain line fast path
  const plain = maskWasm('  x0 = a + b;  ');
  assert.deepEqual(plain, { code: 'x0 = a + b;', lits: [], cmt: '' });
});

test('Phase 5 parity: foldConstTernaries (32-bit/64-bit cast truncation, nested, >64-bit hex)', () => {
  assert.equal(foldConstTernariesWasm('x = (10 != 0 ? a : b);'), 'x = (a);');
  assert.equal(foldConstTernariesWasm('x = ((uint32_t)0x100000000ULL != 0 ? a : b);'), 'x = (b);');
  assert.equal(foldConstTernariesWasm('x = ((uint64_t)0x100000000ULL != 0 ? a : b);'), 'x = (a);');
  assert.equal(foldConstTernariesWasm('x = (0 == 0 ? (1 != 0 ? c : d) : e);'), 'x = ((c));');
});

test('Phase 5 parity: simplifyStatement (redundant cast, ++V, V op= E, commutative, signed 32-bit return)', () => {
  const ctx = {
    types: new Map([
      ['v1', 'int32_t'],
      ['v2', 'uint64_t'],
      ['p', 'void *'],
    ]),
    ret: 'int32_t',
    reexecutable: false,
  };
  assert.equal(simplifyStatementWasm('v1 = (int)(v1 + 1);', ctx), '++v1;');
  assert.equal(simplifyStatementWasm('v1 = v1 - 1;', ctx), '--v1;');
  assert.equal(simplifyStatementWasm('v1 = 4 + v1;', ctx), 'v1 += 4;');
  assert.equal(simplifyStatementWasm('v2 = (uintptr_t)p;', ctx), 'v2 = (uintptr_t)p;');
  assert.equal(simplifyStatementWasm('return (int)(0xFFFFFFFFU);', ctx), 'return -1;');
  assert.equal(simplifyStatementWasm('case 1: return (int32_t)(v1);', ctx), 'case 1: return v1;');
  // Regression (Lane 4): non-integer ctx.ret still unwraps outer parens in `return (ptr);`
  assert.equal(simplifyStatementWasm('return (p);', { types: ctx.types, ret: 'void *', reexecutable: false }), 'return p;');
});

test('Phase 5 parity: end-to-end idaStyleText, idaStyleLines & liftReexecutableText match JS 1:1', () => {
  const sample = [
    'typedef unsigned long long uint64;',
    'typedef unsigned int uint32_t;',
    'int32_t sub_5000(uint64 a1, uint64 a2) {',
    '  uint64 x8 = 0;',
    '  int32_t x9 = 0;',
    '  printf("hello \\"world\\"", a1); // greet',
    '  x8 = (10 != 0 ? a1 : a2);',
    '  x9 = (int32_t)(x9 + 1);',
    '  if (x8 == 0) {',
    '    return (int32_t)(0xFFFFFFFFU);',
    '  }',
    '  return (int32_t)(x9);',
    '}',
  ].join('\n');

  const r1 = runBoth(() => idaStyleText(sample));
  assert.deepEqual(r1.wasmRes, r1.jsRes);
  assert.ok(r1.calls >= 1);
  assert.equal(r1.fallbacks, 0);

  const r2 = runBoth(() => idaStyleLines(sample.split('\n')));
  assert.deepEqual(r2.wasmRes, r2.jsRes);
  assert.ok(r2.calls >= 1);
  assert.equal(r2.fallbacks, 0);

  const r3 = runBoth(() => liftReexecutableText(sample));
  assert.deepEqual(r3.wasmRes, r3.jsRes);
  assert.ok(r3.calls >= 1);
  assert.equal(r3.fallbacks, 0);
});
