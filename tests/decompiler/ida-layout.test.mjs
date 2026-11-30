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
