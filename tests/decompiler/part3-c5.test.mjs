// #10201: Run node scripts/build-wasm.mjs before local tests. The bundled WASM may lag this source revision.
import assert from 'node:assert/strict';
import test from 'node:test';
import { tidyExpressionsWasm } from '../../js/decompiler/ida-expr-wasm-bridge.js';
import { idaStyleCoreWasm } from '../../js/decompiler/ida-style-wasm-bridge.js';
import {
  HEX_CV_FLAG_APPLE_FOLD_ARC, HEX_CV_FLAG_APPLE_NO_SUMMARY, HEX_CV_FLAG_COLLAPSE_DUP_ASM,
  HEX_CV_FLAG_REFINE_APPLE_SWIFT, runCleanViewWasm,
} from '../../js/decompiler/clean-view-wasm-bridge.js';

function style(lines, options) {
  const out = idaStyleCoreWasm(lines, { _engine: 'wasm', ...options });
  assert.ok(Array.isArray(out), 'expected native IDA style output');
  return out.join('\n');
}

function expression(expr, reexecutable, tidyExpressions = false) {
  const code = style(['int f(uint64_t a)', '{', `    return ${expr};`, '}'],
    { reexecutable, tidyExpressions });
  const ret = /return (.+);/.exec(code);
  assert.ok(ret, code);
  return ret[1];
}

test('C5-001 comparison results are the left operands of bitwise operators', () => {
  for (const mode of [false, true]) {
    for (const cmp of ['==', '!=', '<=', '>=']) {
      for (const op of ['&', '|', '^']) {
        const expr = `a ${cmp} 1 ${op} 2`;
        assert.equal(expression(expr, mode), expr);
        assert.equal(expression(expr, mode, true), `(a ${cmp} 1) ${op} 2`);
      }
    }
    assert.equal(expression('a == (1 | 2)', mode), 'a == 3');
    assert.equal(expression('1 ^ 2', mode), '3');
  }
});

test('C5-002 removing ARC calls preserves the grouping of their argument', () => {
  const flags = HEX_CV_FLAG_REFINE_APPLE_SWIFT | HEX_CV_FLAG_APPLE_FOLD_ARC | HEX_CV_FLAG_APPLE_NO_SUMMARY;
  for (const [input, expected] of [
    ['objc_retain(a | b) != 0', '(a | b) != 0'],
    ['objc_retain(a & b) == 0', '(a & b) == 0'],
    ['x == objc_retain(a | b)', 'x == (a | b)'],
    ['objc_retain((Node *)x)->field', '((Node *)x)->field'],
    ['objc_retain((id)x)[1]', '((id)x)[1]'],
    ['objc_retain((int)x)->field', '((int)x)->field'],
    ['objc_retain((a | b)) != 0', '(a | b) != 0'],
    ['objc_retain(a) == b', 'a == b'],
  ]) {
    const out = runCleanViewWasm([`return ${input};`], flags, null, { _engine: 'wasm' });
    assert.deepEqual(out.lines, [`return ${expected};`]);
    assert.equal(out.stats.arcOpsFolded, 1);
  }
});

test('C5-003 only rewrite a sign test when the mask and zero are the comparison operands', () => {
  for (const mask of ['((uint32_t)a & 0x80000000)', '(a & 0x8000000000000000ULL)']) {
    for (const mode of [false, true]) {
      for (const expr of [`a == ${mask} != 0`, `2 * ${mask} != 0`, `${mask} == 0 + 1`]) {
        const out = expression(expr, mode);
        assert.match(out, /& 0x80000000/, expr);
        if (mode) assert.equal(out, expr);
      }
      assert.match(expression(`2 * (${mask} != 0)`, mode, true), /^2 \* \(.*a < 0\)$/);
      assert.match(expression(`${mask} != 0ULL`, mode), /a < 0$/);
      assert.match(expression(`${mask} == 0`, mode), /a >= 0$/);
    }
  }
});

test('C5-004 reexecutable output retains the dispatcher with structure enabled', () => {
  const lines = [
    'int f(int a)', '{', '    uint32_t __hex_state = 0;',
    '    while (1) {', '        switch (__hex_state) {',
    '        case 0:', '            __hex_state = 1;', '            break;',
    '        case 1:', '            return a;', '        }', '    }', '}',
  ];
  const strict = style(lines, { reexecutable: true, structure: true });
  assert.match(strict, /switch\s*\(\s*__hex_state\s*\)/);
  assert.match(strict, /case 0:[\s\S]*__hex_state = 1;[\s\S]*case 1:/);
  const display = style(lines, { reexecutable: false, structure: true });
  assert.doesNotMatch(display, /__hex_state|switch/);
  assert.match(display, /return a;/);
});

test('C5-005 preserve size_t for variadic and unprototyped arguments', () => {
  for (const mode of [false, true]) {
    for (const tidy of [false, true]) {
      for (const expr of ['printf("%zu", (size_t)40)', 'unknown((size_t)40)']) {
        assert.equal(expression(expr, mode, tidy), expr);
      }
    }
    assert.equal(expression('printf("%zu", (size_t)a)', mode, true), 'printf("%zu", (size_t)a)');
    assert.match(expression('printf("%zu", (size_t)40ULL)', mode, true), /^printf\("%zu", \(size_t\)40(?:ULL)?\)$/);
  }
  assert.equal(expression('malloc((size_t)40)', false, true), 'malloc(40)');
});

test('C5-006 duplicate asm annotation stays before the original line ending', () => {
  const line = '    __asm("semantic-v2 function unknown: unresolved-indirect-control-flow");';
  for (const eol of ['', '\n', '\r\n']) {
    const out = runCleanViewWasm([line + eol, line + eol, 'next();' + eol],
      HEX_CV_FLAG_COLLAPSE_DUP_ASM, null, { _engine: 'wasm' });
    assert.deepEqual(out.lines, [line + ' /* ×2 */' + eol, 'next();' + eol]);
    assert.equal(out.stats.duplicateAsmCollapsed, 1);
  }
});

test('C6-CAND-001 expression tidy retains conversions between incompatible pointer types', () => {
  for (const reexecutable of [false, true]) {
    const render = type => style([`_DWORD *f(${type} *p)`, '{', '    return (_DWORD *)p;', '}'],
      { reexecutable, tidyExpressions: true });
    assert.match(render('int'), /return \(_DWORD \*\)p;/);
    assert.match(render('short'), /return \(_DWORD \*\)p;/);
    assert.match(render('_DWORD'), /return p;/);
    assert.match(render('void'), /return p;/);
  }
});

test('C6-CAND-001 expression tidy preserves discarded volatile reads', () => {
  for (const reexecutable of [false, true]) {
    const render = type => style(['int64_t f(int x)', '{', `    ${type} y = x;`,
      '    (void)y;', '    return x;', '}'], { reexecutable, tidyExpressions: true });
    assert.match(render('volatile int'), /\(void\)\s*y;/);
    assert.doesNotMatch(render('int'), /\(void\)\s*y;/);
  }
});

test('REG-10201: pointer initializers retain the signed-to-unsigned cast only when needed', () => {
  for (const reexecutable of [false, true]) {
    for (const type of ['int', '_DWORD']) {
      const decl = { kind: 'decl', code: '_DWORD *dp = (_DWORD *)arr;', indent: 1 };
      const recs = [decl, { kind: 'stmt', code: 'return (int)dp[0];', indent: 1 }];
      const changed = tidyExpressionsWasm({
        recs, declRecs: [decl], params: new Map([['arr', type + ' *']]), ret: 'int',
        sigRec: { kind: 'sig', code: `int f(${type} *arr)`, indent: 0 }, reexecutable,
      });
      assert.notEqual(changed, null);
      assert.equal(decl.code, type === 'int' ? '_DWORD *dp = (_DWORD *)arr;' : '_DWORD *dp = arr;');
    }
  }
});
