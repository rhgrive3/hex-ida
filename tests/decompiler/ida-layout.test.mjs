import test from 'node:test';
import assert from 'node:assert/strict';

import { polishLayout } from '../../js/decompiler/ida-layout.js';

const rec = (indent, code, extra = {}) => ({
  src: null,
  indent,
  code,
  lits: [],
  cmt: '',
  kind: null,
  blank: code === '' && !extra.cmt,
  ...extra,
});

const blankRec = (indent = 1) => rec(indent, '', { kind: 'blank', blank: true });

const render = (recs) => recs.map((r) => {
  if (r.blank) return '';
  const unmasked = Array.isArray(r.lits) && r.lits.length
    ? r.code.replace(/__hexlit(\d+)__/g, (_, i) => r.lits[Number(i)] ?? '')
    : r.code;
  const text = unmasked + (r.cmt ? (unmasked ? ' ' : '') + r.cmt : '');
  return '    '.repeat(Math.max(0, r.indent)) + text;
}).join('\n');

// ============================================================================
// 1. Rewrite cases (書き換える例)
// ============================================================================

test('removes unused uninitialized and pure-literal declarations while keeping used ones', () => {
  const input = [
    rec(0, 'int f(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'unsigned int __hex_nzcv = 0;'),
    rec(1, 'int dead_scalar;'),
    rec(1, 'char *dead_ptr;'),
    rec(1, 'int v1;'),
    blankRec(),
    rec(1, 'v1 = a1 + 1;'),
    rec(1, 'return v1;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input);
  assert.ok(out, 'expected layout changes');
  assert.equal(render(out), [
    'int f(int a1)',
    '{',
    '    int v1;',
    '',
    '    v1 = a1 + 1;',
    '    return v1;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out), null, 'second pass must be idempotent');
});

test('removes unused declarator inside a multi-declarator line without corrupting pointer stars', () => {
  const input = [
    rec(0, 'int f(int *p)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int *dead, live;'),
    rec(1, 'int *keep_ptr, dead2;'),
    blankRec(),
    rec(1, 'keep_ptr = p;'),
    rec(1, 'live = *keep_ptr;'),
    rec(1, 'return live;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input);
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int *p)',
    '{',
    '    int live;',
    '    int *keep_ptr;',
    '',
    '    keep_ptr = p;',
    '    live = *keep_ptr;',
    '    return live;',
    '}',
  ].join('\n'));
});

test('groups same-type scalar declarations up to 4 per line and preserves L5 variable names', () => {
  const input = [
    rec(0, 'int sum(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;'),
    rec(1, 'char tag;'),
    rec(1, 'int v2;'),
    rec(1, 'int v3;'),
    rec(1, 'int v4;'),
    rec(1, 'int v5_1;'),
    rec(1, 'int v5_2;'),
    blankRec(),
    rec(1, 'tag = 1;'),
    rec(1, 'v1 = a1;'),
    rec(1, 'v2 = v1 + 1;'),
    rec(1, 'v3 = v2 + 1;'),
    rec(1, 'v4 = v3 + 1;'),
    rec(1, 'v5_1 = v4 + tag;'),
    rec(1, 'v5_2 = v5_1 + 2;'),
    rec(1, 'return v5_2;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input);
  assert.ok(out);
  assert.equal(render(out), [
    'int sum(int a1)',
    '{',
    '    int v1, v2, v3, v4;',
    '    int v5_1, v5_2;',
    '    char tag;',
    '',
    '    tag = 1;',
    '    v1 = a1;',
    '    v2 = v1 + 1;',
    '    v3 = v2 + 1;',
    '    v4 = v3 + 1;',
    '    v5_1 = v4 + tag;',
    '    v5_2 = v5_1 + 2;',
    '    return v5_2;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out), null);
});

test('groups homogeneous pointer declarations with * attached to every variable', () => {
  const input = [
    rec(0, 'int f(int *a1, int *a2, char **a3, char **a4)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int *p;'),
    rec(1, 'int *q;'),
    rec(1, 'char **s1;'),
    rec(1, 'char **s2;'),
    blankRec(),
    rec(1, 'p = a1;'),
    rec(1, 'q = a2;'),
    rec(1, 's1 = a3;'),
    rec(1, 's2 = a4;'),
    rec(1, 'return *p + *q + (**s1) + (**s2);'),
    rec(0, '}'),
  ];

  const out = polishLayout(input);
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int *a1, int *a2, char **a3, char **a4)',
    '{',
    '    int *p, *q;',
    '    char **s1, **s2;',
    '',
    '    p = a1;',
    '    q = a2;',
    '    s1 = a3;',
    '    s2 = a4;',
    '    return *p + *q + (**s1) + (**s2);',
    '}',
  ].join('\n'));
});

test('groups declarations sharing an identical comment and aligns trailing comments vertically', () => {
  const input = [
    rec(0, 'unsigned __int64 f(void)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;', { cmt: '// w0' }),
    rec(1, 'unsigned __int64 v2;', { cmt: '// x1' }),
    rec(1, 'unsigned __int64 v3;', { cmt: '// x1' }),
    rec(1, 'unsigned __int64 v4;', { cmt: '// [sp+0x10]' }),
    blankRec(),
    rec(1, 'v1 = 1;'),
    rec(1, 'v2 = 2;'),
    rec(1, 'v3 = 3;'),
    rec(1, 'v4 = v1 + v2 + v3;'),
    rec(1, 'return v4;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input);
  assert.ok(out);
  const lines = render(out).split('\n');
  const declLines = lines.slice(2, 5);
  assert.deepEqual(declLines, [
    '    int v1;                   // w0',
    '    unsigned __int64 v2, v3;  // x1',
    '    unsigned __int64 v4;      // [sp+0x10]',
  ]);
  const cols = declLines.map((l) => l.indexOf('//'));
  assert.equal(new Set(cols).size, 1, 'all declaration comments must start at the same column');
  assert.equal(polishLayout(out), null);
});

test('hoists uninitialized top-level declarations and inserts exactly one blank line before body', () => {
  const input = [
    rec(0, 'int f(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;'),
    rec(1, 'v1 = a1;'),
    rec(1, 'int v2;'),
    rec(1, 'v2 = v1 + 1;'),
    rec(1, 'return v2;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input);
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int a1)',
    '{',
    '    int v1, v2;',
    '',
    '    v1 = a1;',
    '    v2 = v1 + 1;',
    '    return v2;',
    '}',
  ].join('\n'));
});

test('normalizes blank lines (collapses multiples, strips after { and before }) and removes redundant ;', () => {
  const input = [
    rec(0, 'int f(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    blankRec(),
    rec(1, ';'),
    rec(1, 'if ( a1 > 0 )'),
    rec(1, '{'),
    blankRec(2),
    rec(2, 'a1 += 1;'),
    rec(2, ';'),
    blankRec(2),
    blankRec(2),
    rec(2, 'a1 *= 2;'),
    blankRec(2),
    rec(1, '}'),
    blankRec(),
    blankRec(),
    rec(1, 'return a1;'),
    blankRec(),
    rec(0, '}'),
  ];

  const out = polishLayout(input);
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int a1)',
    '{',
    '    if ( a1 > 0 )',
    '    {',
    '        a1 += 1;',
    '',
    '        a1 *= 2;',
    '    }',
    '',
    '    return a1;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out), null);
});

test('does not mutate input records array or objects', () => {
  const input = [
    rec(0, 'int f(void)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int unused;'),
    rec(1, 'return 1;'),
    rec(0, '}'),
  ];
  const snapshot = JSON.stringify(input);
  const out = polishLayout(input);
  assert.ok(out);
  assert.equal(JSON.stringify(input), snapshot);
});

// ============================================================================
// 2. Must-NOT-rewrite / Bail cases (書き換えてはいけない例)
// ============================================================================

test('never deletes unused initialized declarations with side effects or non-literal expressions', () => {
  const input = [
    rec(0, 'int f(int *p, int a)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int side = helper(a);'),
    rec(1, 'int deref = *p;'),
    rec(1, 'int expr = a + 1;'),
    blankRec(),
    rec(1, 'return a;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input);
  assert.equal(out, null, 'side-effecting and non-literal initialized decls must remain untouched');
});

test('never deletes unused array declarations or merges them with scalars', () => {
  const input = [
    rec(0, 'int f(void)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'unsigned __int8 __hex_stack_frame[4096] = {0};'),
    rec(1, 'char buf[64];'),
    rec(1, 'char c;'),
    blankRec(),
    rec(1, 'c = 1;'),
    rec(1, 'return c;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input);
  assert.equal(out, null, 'array declarations must not be deleted or merged with scalars');
});

test('never corrupts mixed pointer/non-pointer declaration int *a, b; or merges it with int *c;', () => {
  const input = [
    rec(0, 'int f(int *p)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int *a, b;'),
    rec(1, 'int *c;'),
    blankRec(),
    rec(1, 'a = p;'),
    rec(1, 'b = *a;'),
    rec(1, 'c = p + 1;'),
    rec(1, 'return b + *c;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input);
  assert.equal(out, null, 'mixed-star `int *a, b;` must not be merged or corrupted');
});

test('never merges post-star const pointer or deletes static/volatile/extern declarations', () => {
  const input = [
    rec(0, 'int f(int *p)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'static int counter = 0;'),
    rec(1, 'volatile int guard;'),
    rec(1, 'int * const cp = p;'),
    rec(1, 'int *q;'),
    blankRec(),
    rec(1, 'q = cp;'),
    rec(1, 'return *q;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input);
  assert.equal(out, null, 'static/volatile/const-ptr declarations must be left untouched');
});

test('never hoists a mid-body initialized declaration past earlier executable statements', () => {
  const input = [
    rec(0, 'int f(int a)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'a = a + 1;'),
    rec(1, 'int x = a * 2;'),
    rec(1, 'return x;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input);
  assert.equal(out, null, 'mid-body initialized declaration must stay in place to preserve order');
});

test('never deletes empty ; that serves as a braceless loop/if body or label before }', () => {
  const input = [
    rec(0, 'void wait_all(int *p)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'while ( *p )'),
    rec(2, ';'),
    rec(1, 'for ( ; *p; ++p )'),
    rec(2, ';'),
    rec(1, 'if ( !p )'),
    rec(2, ';'),
    rec(1, 'while ( p[1] );'),
    rec(1, 'loc_done:'),
    rec(2, ';'),
    rec(0, '}'),
  ];

  const out = polishLayout(input);
  assert.equal(out, null, 'meaningful empty statements in loops/if/labels must never be deleted');
});

test('bails (returns null) on unknown, malformed, preprocessor, or inline-asm inputs', () => {
  assert.equal(polishLayout(null), null);
  assert.equal(polishLayout([]), null);
  assert.equal(polishLayout([rec(0, 'int f(void)'), rec(0, '{')]), null);

  // Unbalanced braces
  assert.equal(polishLayout([
    rec(0, 'int f(void)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'if (1) {'),
    rec(1, 'int unused;'),
    rec(0, '}'),
  ]), null);

  // Preprocessor directive inside function body
  assert.equal(polishLayout([
    rec(0, 'int f(void)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int unused;'),
    rec(1, '#ifdef DEBUG'),
    rec(1, 'unused = 1;'),
    rec(1, '#endif'),
    rec(1, 'return 0;'),
    rec(0, '}'),
  ]), null);

  // Inline assembly inside function body
  assert.equal(polishLayout([
    rec(0, 'int f(void)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int x;'),
    rec(1, '__asm__("nop");'),
    rec(1, 'return 0;'),
    rec(0, '}'),
  ]), null);
});

// ============================================================================
// 3. Wave 2: Leading declaration-init folding (宣言＋先頭代入折りたたみ)
// ============================================================================

test('folds contiguous leading single-variable assignments into declarations in execution order', () => {
  const input = [
    rec(0, 'int f(int a1, int *a2)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v2;', { cmt: '// w1' }),
    rec(1, 'int v1;', { cmt: '// w0' }),
    rec(1, 'int *p;'),
    rec(1, 'int v3;'),
    blankRec(),
    rec(1, 'v1 = a1 + 1;'),
    rec(1, 'v2 = v1 * 2;'),
    rec(1, 'p = a2;'),
    rec(1, 'if ( v2 > 0 )'),
    rec(1, '{'),
    rec(2, 'v3 = *p;'),
    rec(2, 'return v3 + v2;'),
    rec(1, '}'),
    rec(1, 'return 0;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { foldDeclInit: true, alignComments: false });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int a1, int *a2)',
    '{',
    '    int v3;',
    '    int v1 = a1 + 1; // w0',
    '    int v2 = v1 * 2; // w1',
    '    int *p = a2;',
    '',
    '    if ( v2 > 0 )',
    '    {',
    '        v3 = *p;',
    '        return v3 + v2;',
    '    }',
    '    return 0;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { foldDeclInit: true, alignComments: false }), null, 'second pass must be idempotent');
});

test('preserves masked string literals when folding leading assignment into declaration', () => {
  const input = [
    rec(0, 'const char *f(void)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'const char *s;'),
    blankRec(),
    rec(1, 's = __hexlit0__;', { lits: ['"hello"'] }),
    rec(1, 'return s;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { foldDeclInit: true });
  assert.ok(out);
  assert.equal(render(out), [
    'const char *f(void)',
    '{',
    '    const char *s = "hello";',
    '',
    '    return s;',
    '}',
  ].join('\n'));
});

test('never folds self-dependent, uninit-dependent, address-taken, call, comma, or post-side-effect assignments', () => {
  // Self-dependent & uninit-dependent
  const selfDep = [
    rec(0, 'int f(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;'),
    rec(1, 'int v2;'),
    blankRec(),
    rec(1, 'v1 = v2 + 1;'),
    rec(1, 'v2 = a1;'),
    rec(1, 'return v1 + v2;'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(selfDep, { foldDeclInit: true, maxVarsPerLine: 1 }), null);

  // Address-taken (&v1)
  const addrTaken = [
    rec(0, 'int f(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;'),
    blankRec(),
    rec(1, 'v1 = a1;'),
    rec(1, 'helper(&v1);'),
    rec(1, 'return v1;'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(addrTaken, { foldDeclInit: true }), null);

  // Assignment after side-effecting store must not be hoisted past store
  const afterStore = [
    rec(0, 'int f(int *p)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;'),
    blankRec(),
    rec(1, '*p = 42;'),
    rec(1, 'v1 = *p;'),
    rec(1, 'return v1;'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(afterStore, { foldDeclInit: true }), null);

  // Top-level comma expression (`int v1 = a, b;` would declare `b`!)
  const commaExpr = [
    rec(0, 'int f(int a, int b)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;'),
    blankRec(),
    rec(1, 'v1 = a, b;'),
    rec(1, 'return v1;'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(commaExpr, { foldDeclInit: true }), null);

  // Function call in RHS stays in executable body
  const callRhs = [
    rec(0, 'int f(int a)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;'),
    blankRec(),
    rec(1, 'v1 = compute(a);'),
    rec(1, 'return v1;'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(callRhs, { foldDeclInit: true }), null);
});

test('in functions with goto/labels, folds only pure const/param assignments before labels and never across labels', () => {
  const withGotoPure = [
    rec(0, 'int f(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;'),
    rec(1, 'int v2;'),
    blankRec(),
    rec(1, 'v1 = a1;'),
    rec(1, 'LABEL_1:'),
    rec(1, 'v2 = 1;'),
    rec(1, 'if ( v1 > 0 )'),
    rec(2, 'goto LABEL_1;'),
    rec(1, 'return v2;'),
    rec(0, '}'),
  ];
  const out = polishLayout(withGotoPure, { foldDeclInit: true });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int a1)',
    '{',
    '    int v2;',
    '    int v1 = a1;',
    '',
    '    LABEL_1:',
    '    v2 = 1;',
    '    if ( v1 > 0 )',
    '        goto LABEL_1;',
    '    return v2;',
    '}',
  ].join('\n'));

  // Deref expression in goto function must NOT fold
  const withGotoDeref = [
    rec(0, 'int f(int *p)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;'),
    blankRec(),
    rec(1, 'v1 = *p;'),
    rec(1, 'if ( v1 > 0 )'),
    rec(2, 'goto done;'),
    rec(1, 'done:'),
    rec(1, 'return v1;'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(withGotoDeref, { foldDeclInit: true }), null);
});

// ============================================================================
// 4. Wave 2: Single-statement brace elision & dangling-else safety
// ============================================================================

test('elides single-statement braces including safe nested control statements without dangling else', () => {
  const input = [
    rec(0, 'int f(int a, int b)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'if ( a > 0 )'),
    rec(1, '{'),
    rec(2, 'if ( b > 0 )'),
    rec(2, '{'),
    rec(3, 'return a + b;'),
    rec(2, '}'),
    rec(1, '}'),
    rec(1, 'if ( a < 0 )'),
    rec(1, '{'),
    rec(2, 'a = -a;'),
    rec(1, '}'),
    rec(1, 'else'),
    rec(1, '{'),
    rec(2, 'while ( b > 0 )'),
    rec(2, '{'),
    rec(3, 'b -= 1;'),
    rec(2, '}'),
    rec(1, '}'),
    rec(1, 'return a;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { elideBraces: true });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int a, int b)',
    '{',
    '    if ( a > 0 )',
    '        if ( b > 0 )',
    '            return a + b;',
    '    if ( a < 0 )',
    '        a = -a;',
    '    else',
    '        while ( b > 0 )',
    '            b -= 1;',
    '    return a;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true }), null, 'second pass must be idempotent');
});

test('never elides braces that prevent dangling-else, wrap a local declaration, label, or do-while', () => {
  // Dangling-else hazard: `if (a) { if (b) return 1; } else return 2;`
  const dangling = [
    rec(0, 'int f(int a, int b)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'if ( a )'),
    rec(1, '{'),
    rec(2, 'if ( b )'),
    rec(3, 'return 1;'),
    rec(1, '}'),
    rec(1, 'else'),
    rec(2, 'return 2;'),
    rec(1, 'return 0;'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(dangling, { elideBraces: true }), null, 'must keep braces to prevent dangling else');

  // Local declaration inside `if` block must keep braces
  const declInIf = [
    rec(0, 'int f(int a)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'if ( a )'),
    rec(1, '{'),
    rec(2, 'int x = a + 1;'),
    rec(1, '}'),
    rec(1, 'return a;'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(declInIf, { elideBraces: true }), null, 'must keep braces around declaration');

  // `do { stmt; } while (cond);` must keep braces
  const doWhile = [
    rec(0, 'int f(int a)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'do'),
    rec(1, '{'),
    rec(2, 'a -= 1;'),
    rec(1, '}'),
    rec(1, 'while ( a > 0 );'),
    rec(1, 'return a;'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(doWhile, { elideBraces: true }), null, 'must keep braces on do-while');
});

test('removes unused declarations in O(N) time on large functions with many locals', () => {
  const input = [
    rec(0, 'int big(int a1)', { kind: 'sig' }),
    rec(0, '{'),
  ];
  for (let i = 1; i <= 60; i++) {
    input.push(rec(1, `int v${i};`, { kind: 'decl' }));
  }
  input.push(blankRec());
  input.push(rec(1, 'v1 = a1;'));
  for (let i = 0; i < 600; i++) {
    input.push(rec(1, `v1 = v1 + ${i};`));
  }
  input.push(rec(1, 'return v1;'));
  input.push(rec(0, '}'));

  const out = polishLayout(input, { elideBraces: true });
  assert.ok(out);
  const text = render(out);
  assert.match(text, /int v1 = a1;/);
  assert.doesNotMatch(text, /\bv2\b/);
  assert.doesNotMatch(text, /\bv60\b/);
  assert.equal(polishLayout(out, { elideBraces: true }), null);
});

// ============================================================================
// 5. Wave 3: Reg/stack comment grouping, type-category ordering, pre-grouped
//    init folding, closed if-else brace elision, empty else & else-if folding
// ============================================================================

test('groups same-type uninitialized decls across distinct register comments while separating stack and semantic comments', () => {
  const input = [
    rec(0, 'int f(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'unsigned int v2;', { cmt: '// w8' }),
    rec(1, 'unsigned int v3;', { cmt: '// x8' }),
    rec(1, 'unsigned int v4;', { cmt: '// [sp+0x10]' }),
    rec(1, 'unsigned int v5;', { cmt: '// w10' }),
    rec(1, 'unsigned int v6;', { cmt: '// [sp+0x14]' }),
    rec(1, 'unsigned int v7;', { cmt: '// custom tag' }),
    blankRec(),
    rec(1, 'return v2 + v3 + v4 + v5 + v6 + v7 + a1;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int a1)',
    '{',
    '    unsigned int v2, v3, v5; // w8, x8, w10',
    '    unsigned int v4, v6; // [sp+0x10], [sp+0x14]',
    '    unsigned int v7; // custom tag',
    '',
    '    return v2 + v3 + v4 + v5 + v6 + v7 + a1;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 }), null, 'second pass must be idempotent');
});

test('orders non-dependent declarations as pointers -> scalars by width -> arrays/buffers while preserving dependent initialized order', () => {
  const input = [
    rec(0, 'double f(int *a1, double a2)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'float f1;'),
    rec(1, 'char c1;'),
    rec(1, 'int v1;'),
    rec(1, 'unsigned __int64 q1;'),
    rec(1, 'int *p1;'),
    rec(1, 'char buf[16];'),
    rec(1, 'double d1;'),
    rec(1, 'int v2 = *a1;'),
    rec(1, 'double d2 = a2 + v2;'),
    blankRec(),
    rec(1, 'p1 = a1;'),
    rec(1, 'v1 = *p1;'),
    rec(1, 'q1 = v1;'),
    rec(1, 'c1 = (char)q1;'),
    rec(1, 'f1 = (float)c1;'),
    rec(1, 'd1 = d2 + f1 + buf[0];'),
    rec(1, 'return d1;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { sortDecls: true, foldDeclInit: false });
  assert.ok(out);
  assert.equal(render(out), [
    'double f(int *a1, double a2)',
    '{',
    '    int *p1;',
    '    unsigned __int64 q1;',
    '    int v1;',
    '    char c1;',
    '    double d1;',
    '    float f1;',
    '    char buf[16];',
    '    int v2 = *a1;',
    '    double d2 = a2 + v2;',
    '',
    '    p1 = a1;',
    '    v1 = *p1;',
    '    q1 = v1;',
    '    c1 = (char)q1;',
    '    f1 = (float)c1;',
    '    d1 = d2 + f1 + buf[0];',
    '    return d1;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { sortDecls: true, foldDeclInit: false }), null, 'second pass must be idempotent');
});

test('folds leading assignments out of pre-grouped multi-declarator lines and preserves semantic value comments', () => {
  const input = [
    rec(0, 'unsigned int f(unsigned int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'unsigned int v1, v2;', { cmt: '// w8, w9' }),
    rec(1, 'unsigned int v3;', { cmt: '// w0' }),
    blankRec(),
    rec(1, 'v1 = a1 + 1;'),
    rec(1, 'v3 = 0xFFFFFFFF;', { cmt: '// UINT32_MAX' }),
    rec(1, 'if ( v1 > 0 )'),
    rec(2, 'v2 = v3;'),
    rec(1, 'return v1 + v2 + v3;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { foldDeclInit: true, alignComments: false });
  assert.ok(out);
  assert.equal(render(out), [
    'unsigned int f(unsigned int a1)',
    '{',
    '    unsigned int v2; // w8, w9',
    '    unsigned int v1 = a1 + 1;',
    '    unsigned int v3 = 0xFFFFFFFF; // UINT32_MAX',
    '',
    '    if ( v1 > 0 )',
    '        v2 = v3;',
    '    return v1 + v2 + v3;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { foldDeclInit: true, alignComments: false }), null, 'second pass must be idempotent');
});

test('elides braces around closed nested if-else before outer else, drops empty else {}, and folds else + if into else if', () => {
  const input = [
    rec(0, 'int f(int x)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'if ( x != 0 )'),
    rec(1, '{'),
    rec(2, 'if ( x != 1 )'),
    rec(3, 'return 2;'),
    rec(2, 'else'),
    rec(3, 'return 1;'),
    rec(1, '}'),
    rec(1, 'else'),
    rec(1, '{'),
    rec(2, 'if ( x < 0 )'),
    rec(2, '{'),
    rec(3, 'return -1;'),
    rec(2, '}'),
    rec(2, 'else'),
    rec(2, '{'),
    rec(2, '}'),
    rec(1, '}'),
    rec(1, 'return 0;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { elideBraces: true });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int x)',
    '{',
    '    if ( x != 0 )',
    '        if ( x != 1 )',
    '            return 2;',
    '        else',
    '            return 1;',
    '    else if ( x < 0 )',
    '        return -1;',
    '    return 0;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true }), null, 'second pass must be idempotent');
});

test('still keeps braces when nested if-else ends with an open if before outer else', () => {
  const input = [
    rec(0, 'int f(int a, int b, int c)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'if ( a )'),
    rec(1, '{'),
    rec(2, 'if ( b )'),
    rec(3, 'return 1;'),
    rec(2, 'else'),
    rec(3, 'if ( c )'),
    rec(4, 'return 2;'),
    rec(1, '}'),
    rec(1, 'else'),
    rec(2, 'return 3;'),
    rec(1, 'return 0;'),
    rec(0, '}'),
  ];

  // Outer braces MUST stay because `else if (c)` is an open `if`
  const out = polishLayout(input, { elideBraces: true });
  // Even if inner `else` + `if (c)` folds to `else if (c)`, outer `{` and `}` must remain!
  const text = render(out ?? input);
  assert.match(text, /if \( a \)\n    \{/);
  assert.match(text, /\n    \}\n    else/);
});

// ============================================================================
// 6. Wave 4: Zero-initialized scalar/pointer grouping, <= 72 char wrapping,
//    pointer * repetition, width-ordered visual sorting, and init-order safety
// ============================================================================

test('groups same-type zero-initialized scalar declarations up to 4 per line / <= 72 chars with merged comments', () => {
  const input = [
    rec(0, 'double f(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'unsigned __int64 v1 = 0;', { cmt: '// [sp+0x18]' }),
    rec(1, 'unsigned int v2 = 0;', { cmt: '// [sp+0x10]' }),
    rec(1, 'unsigned __int64 v3 = 0;', { cmt: '// [sp+0x20]' }),
    rec(1, 'unsigned int v4 = 0;', { cmt: '// [sp+0x14]' }),
    rec(1, 'unsigned int v5 = 0;', { cmt: '// [sp+0x1C]' }),
    rec(1, 'unsigned int v6 = 0;', { cmt: '// [sp+0x24]' }),
    rec(1, 'unsigned int v7 = 0;', { cmt: '// [sp+0x28]' }),
    rec(1, 'double d1 = 0.0;', { cmt: '// d0' }),
    rec(1, 'double d2 = 0.0;', { cmt: '// d1' }),
    blankRec(),
    rec(1, 'return v1 + v2 + v3 + v4 + v5 + v6 + v7 + d1 + d2 + a1;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 });
  assert.ok(out);
  assert.equal(render(out), [
    'double f(int a1)',
    '{',
    '    unsigned __int64 v1 = 0, v3 = 0; // [sp+0x18], [sp+0x20]',
    '    unsigned int v2 = 0, v4 = 0, v5 = 0, v6 = 0; // [sp+0x10], [sp+0x14], [sp+0x1C], [sp+0x24]',
    '    unsigned int v7 = 0; // [sp+0x28]',
    '    double d1 = 0.0, d2 = 0.0; // d0, d1',
    '',
    '    return v1 + v2 + v3 + v4 + v5 + v6 + v7 + d1 + d2 + a1;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 }), null, 'second pass must be idempotent');
});

test('wraps grouped zero-initialized declarations when exceeding 72 characters', () => {
  const input = [
    rec(0, 'unsigned __int64 f(void)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'unsigned __int64 accumulator_alpha = 0;'),
    rec(1, 'unsigned __int64 accumulator_beta = 0;'),
    rec(1, 'unsigned __int64 accumulator_gamma = 0;'),
    blankRec(),
    rec(1, 'return accumulator_alpha + accumulator_beta + accumulator_gamma;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { elideBraces: true, alignComments: false });
  assert.ok(out);
  const lines = render(out).split('\n');
  const declLines = lines.slice(2, 4);
  assert.deepEqual(declLines, [
    '    unsigned __int64 accumulator_alpha = 0, accumulator_beta = 0;',
    '    unsigned __int64 accumulator_gamma = 0;',
  ]);
  for (const l of declLines) {
    assert.ok(l.trim().length <= 72, `expected <= 72 chars, got ${l.trim().length}: ${l.trim()}`);
  }
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false }), null, 'second pass must be idempotent');
});

test('repeats * on every declarator when grouping zero-initialized pointers and never mixes pointer depths', () => {
  const input = [
    rec(0, 'int f(int *a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, '_DWORD *v1 = 0;', { cmt: '// [sp+0x10]' }),
    rec(1, '_DWORD *v2 = 0;', { cmt: '// [sp+0x18]' }),
    rec(1, '_DWORD **pp1 = NULL;'),
    rec(1, '_DWORD **pp2 = NULL;'),
    rec(1, '_DWORD scalar1 = 0;'),
    rec(1, '_DWORD scalar2 = 0;'),
    blankRec(),
    rec(1, 'return (v1 == a1) + (v2 == a1) + (pp1 == pp2) + scalar1 + scalar2;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { elideBraces: true, alignComments: false });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int *a1)',
    '{',
    '    _DWORD *v1 = 0, *v2 = 0; // [sp+0x10], [sp+0x18]',
    '    _DWORD **pp1 = NULL, **pp2 = NULL;',
    '    _DWORD scalar1 = 0, scalar2 = 0;',
    '',
    '    return (v1 == a1) + (v2 == a1) + (pp1 == pp2) + scalar1 + scalar2;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false }), null, 'second pass must be idempotent');
});

test('never reorders declarations whose initializer depends on another local variable while grouping pure zero-inits', () => {
  const input = [
    rec(0, 'int f(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1 = 0;'),
    rec(1, 'int dep1 = a1 + v1;'),
    rec(1, 'int dep2 = dep1 * 2;'),
    rec(1, 'int v2 = 0;'),
    rec(1, 'int dep3 = dep2 + v2;'),
    rec(1, 'unsigned __int64 stack_buf[4] = {0};'),
    blankRec(),
    rec(1, 'return dep3 + (int)stack_buf[0];'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { elideBraces: true, alignComments: false });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int a1)',
    '{',
    '    int v1 = 0, v2 = 0;',
    '    unsigned __int64 stack_buf[4] = {0};',
    '    int dep1 = a1 + v1;',
    '    int dep2 = dep1 * 2;',
    '    int dep3 = dep2 + v2;',
    '',
    '    return dep3 + (int)stack_buf[0];',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false }), null, 'second pass must be idempotent');
});
