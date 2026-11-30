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

// ============================================================================
// 7. Wave 5: Constant-init & adjacent short-init grouping (<= 80 chars),
//    uninit <= 80 char wrapping, cast-safe goto folding, and strictly
//    line-reducing non-leading first pure assignment folding
// ============================================================================

test('groups same-type simple constant-initialized decls (including non-zero constants & pointers) up to 4 per line / <= 80 chars', () => {
  const input = [
    rec(0, 'int f(int *a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'unsigned int v1 = 0;', { cmt: '// [sp+0x1C]' }),
    rec(1, 'unsigned int v2 = 0;', { cmt: '// w9' }),
    rec(1, 'unsigned int v3 = 10;', { cmt: '// w8' }),
    rec(1, 'unsigned int v4 = 5;', { cmt: '// w8' }),
    rec(1, 'unsigned int v5 = 99;', { cmt: '// w10' }),
    rec(1, 'unsigned int v6 = 0xFFFFFFFF;', { cmt: '// UINT32_MAX' }),
    rec(1, '_DWORD *p1 = 0;', { cmt: '// [sp+0x10]' }),
    rec(1, '_DWORD *p2 = NULL;', { cmt: '// x1' }),
    blankRec(),
    rec(1, 'return (p1 == a1) + (p2 == a1) + v1 + v2 + v3 + v4 + v5 + v6;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int *a1)',
    '{',
    '    _DWORD *p1 = 0, *p2 = NULL; // [sp+0x10], x1',
    '    unsigned int v1 = 0, v2 = 0, v3 = 10, v4 = 5; // [sp+0x1C], w9, w8',
    '    unsigned int v5 = 99; // w10',
    '    unsigned int v6 = 0xFFFFFFFF; // UINT32_MAX',
    '',
    '    return (p1 == a1) + (p2 == a1) + v1 + v2 + v3 + v4 + v5 + v6;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 }), null, 'second pass must be idempotent');
});

test('wraps grouped uninitialized declarations cleanly at <= 80 chars up to 6 per line', () => {
  const input = [
    rec(0, 'unsigned __int64 f(void)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'unsigned __int64 counter_alpha_one;'),
    rec(1, 'unsigned __int64 counter_beta_two;'),
    rec(1, 'unsigned __int64 counter_gamma_three;'),
    rec(1, 'unsigned __int64 counter_delta_four;'),
    blankRec(),
    rec(1, 'counter_alpha_one = 1;'),
    rec(1, 'counter_beta_two = 2;'),
    rec(1, 'counter_gamma_three = 3;'),
    rec(1, 'counter_delta_four = 4;'),
    rec(1, 'return counter_alpha_one + counter_beta_two + counter_gamma_three + counter_delta_four;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { elideBraces: false, maxVarsPerLine: 6 });
  assert.ok(out);
  const lines = render(out).split('\n');
  const declLines = lines.slice(2, 4);
  assert.deepEqual(declLines, [
    '    unsigned __int64 counter_alpha_one, counter_beta_two, counter_gamma_three;',
    '    unsigned __int64 counter_delta_four;',
  ]);
  for (const l of declLines) {
    assert.ok(l.trim().length <= 80, `expected <= 80 chars, got ${l.trim().length}: ${l.trim()}`);
  }
  assert.equal(polishLayout(out, { elideBraces: false, maxVarsPerLine: 6 }), null, 'second pass must be idempotent');
});

test('groups adjacent non-dependent short initialized scalar/pointer decls while keeping dependent initializers separate', () => {
  const input = [
    rec(0, 'int f(int *a, int *b, int *c, int x)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, '_DWORD *v4 = (_DWORD *)a;', { cmt: '// x0' }),
    rec(1, '_DWORD *v5 = (_DWORD *)b;', { cmt: '// x1' }),
    rec(1, '_DWORD *v6 = (_DWORD *)c;', { cmt: '// x2' }),
    rec(1, 'int d1 = x + 1;', { cmt: '// w3' }),
    rec(1, 'int d2 = d1 * 2;', { cmt: '// w4' }),
    blankRec(),
    rec(1, 'return *v4 + *v5 + *v6 + d2;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int *a, int *b, int *c, int x)',
    '{',
    '    _DWORD *v4 = (_DWORD *)a, *v5 = (_DWORD *)b, *v6 = (_DWORD *)c; // x0, x1, x2',
    '    int d1 = x + 1; // w3',
    '    int d2 = d1 * 2; // w4',
    '',
    '    return *v4 + *v5 + *v6 + d2;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 }), null, 'second pass must be idempotent');
});

test('in goto/label functions, folds pointer-cast and already-initialized local assignments while still rejecting dereferences', () => {
  const input = [
    rec(0, 'int f(int *dst, int n)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, '_DWORD *v3;', { cmt: '// [sp+0x18]' }),
    rec(1, 'int v1;', { cmt: '// [sp+0xC]' }),
    rec(1, 'unsigned int v23 = n;', { cmt: '// w2' }),
    blankRec(),
    rec(1, 'v3 = (_DWORD *)dst;'),
    rec(1, 'v1 = v23;'),
    rec(1, 'if ( v1 <= 0 )'),
    rec(2, 'goto done;'),
    rec(1, 'done:'),
    rec(1, 'return *v3 + v1;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int *dst, int n)',
    '{',
    '    _DWORD *v3 = (_DWORD *)dst; // [sp+0x18]',
    '    unsigned int v23 = n; // w2',
    '    int v1 = v23; // [sp+0xC]',
    '',
    '    if ( v1 <= 0 )',
    '        goto done;',
    '    done:',
    '    return *v3 + v1;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 }), null, 'second pass must be idempotent');

  // Dereference with cast (`*(_DWORD *)dst`) must STILL NOT fold in a goto function
  const derefCast = [
    rec(0, 'int g(int *dst)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;'),
    blankRec(),
    rec(1, 'v1 = *(_DWORD *)dst;'),
    rec(1, 'if ( v1 <= 0 )'),
    rec(2, 'goto done;'),
    rec(1, 'done:'),
    rec(1, 'return v1;'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(derefCast, { foldDeclInit: true }), null, 'cast-deref must not fold in goto function');
});

test('folds non-leading first top-level pure assignment only when it strictly reduces line count and preserves safety', () => {
  // 1. Solo uninitialized scalar -> folding strictly saves 1 line
  const soloInput = [
    rec(0, 'int f(int target)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;', { cmt: '// [sp+0x8]' }),
    rec(1, 'unsigned int stack_buf[8] = {0};', { cmt: '// [sp+0x10]' }),
    blankRec(),
    rec(1, 'stack_buf[6] = target;'),
    rec(1, 'v1 = 0;'),
    rec(1, 'return v1 + (int)stack_buf[6];'),
    rec(0, '}'),
  ];
  const soloOut = polishLayout(soloInput, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 });
  assert.ok(soloOut);
  assert.equal(render(soloOut), [
    'int f(int target)',
    '{',
    '    int v1 = 0; // [sp+0x8]',
    '    unsigned int stack_buf[8] = {0}; // [sp+0x10]',
    '',
    '    stack_buf[6] = target;',
    '    return v1 + (int)stack_buf[6];',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(soloOut, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 }), null, 'second pass must be idempotent');

  // 2. Grouped uninitialized scalars that can share one line with the folded init strictly save 1 line
  const shareWinInput = [
    rec(0, 'int f(int target)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1, v2;'),
    rec(1, 'unsigned int stack_buf[4] = {0};'),
    blankRec(),
    rec(1, 'stack_buf[0] = target;'),
    rec(1, 'v1 = 0;'),
    rec(1, 'v2 = stack_buf[0];'),
    rec(1, 'return v1 + v2;'),
    rec(0, '}'),
  ];
  const shareOut = polishLayout(shareWinInput, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 });
  assert.ok(shareOut);
  assert.equal(render(shareOut), [
    'int f(int target)',
    '{',
    '    int v2, v1 = 0;',
    '    unsigned int stack_buf[4] = {0};',
    '',
    '    stack_buf[0] = target;',
    '    v2 = stack_buf[0];',
    '    return v1 + v2;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(shareOut, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 }), null, 'second pass must be idempotent');

  // 2b. When the folded init has a semantic comment and cannot share the uninit line, net delta is 0 -> must NOT fold
  const noWinInput = [
    rec(0, 'int f(int target)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1, v2;'),
    rec(1, 'unsigned int stack_buf[4] = {0};'),
    blankRec(),
    rec(1, 'stack_buf[0] = target;'),
    rec(1, 'v1 = 0;', { cmt: '// semantic tag' }),
    rec(1, 'v2 = stack_buf[0];'),
    rec(1, 'return v1 + v2;'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(noWinInput, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 }), null, 'must not fold when net line count does not strictly decrease');

  // 3. Safety: must NOT fold across modification of RHS dependency or across control flow
  const modifiedDep = [
    rec(0, 'int f(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;'),
    blankRec(),
    rec(1, 'a1 = a1 + 1;'),
    rec(1, 'v1 = a1;'),
    rec(1, 'return v1;'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(modifiedDep, { elideBraces: true, alignComments: false }), null, 'must not fold when RHS param was modified earlier');

  const afterBranch = [
    rec(0, 'int f(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;'),
    blankRec(),
    rec(1, 'if ( a1 < 0 )'),
    rec(2, 'return -1;'),
    rec(1, 'v1 = 0;'),
    rec(1, 'return v1 + a1;'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(afterBranch, { elideBraces: true, alignComments: false }), null, 'must not fold past control flow');
});

test('omits blank line after { when all declarations are removed and keeps zero double blank lines', () => {
  const input = [
    rec(0, 'int f(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int dead1;'),
    rec(1, 'int dead2 = 0;'),
    blankRec(),
    blankRec(),
    rec(1, 'return a1 + 1;'),
    rec(0, '}'),
  ];
  const out = polishLayout(input, { elideBraces: true });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int a1)',
    '{',
    '    return a1 + 1;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true }), null, 'second pass must be idempotent');
});

// ============================================================================
// 8. Wave 6: Logical && addrTaken fix, empty {} control block collapse,
//    cross-kind same-type decl merging, and pure stack-array address batch fold
// ============================================================================

test('logical && does not falsely mark a local variable as address-taken when folding leading assignments', () => {
  const input = [
    rec(0, 'int process_char(unsigned int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'unsigned __int8 v1;', { cmt: '// [sp+0xE]' }),
    blankRec(),
    rec(1, 'v1 = a1;'),
    rec(1, 'return v1 >= 65 && v1 <= 90 ? (unsigned __int8)(v1 + 32) : v1;'),
    rec(0, '}'),
  ];
  const out = polishLayout(input, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 });
  assert.ok(out);
  assert.equal(render(out), [
    'int process_char(unsigned int a1)',
    '{',
    '    unsigned __int8 v1 = a1; // [sp+0xE]',
    '',
    '    return v1 >= 65 && v1 <= 90 ? (unsigned __int8)(v1 + 32) : v1;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 }), null, 'second pass must be idempotent');
});

test('collapses empty control blocks { } into ; while preserving else-if chains', () => {
  const input = [
    rec(0, 'int f(int a, int b, char *s)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1;'),
    blankRec(),
    rec(1, 'for ( v1 = 0; s[v1] != 0; ++v1 )'),
    rec(1, '{'),
    rec(1, '}'),
    rec(1, 'if ( a <= 0 )'),
    rec(2, 'a = 0;'),
    rec(1, 'else if ( b <= 0 )'),
    rec(1, '{'),
    rec(1, '}'),
    rec(1, 'else'),
    rec(2, 'a += b;'),
    rec(1, 'return a + v1;'),
    rec(0, '}'),
  ];
  const out = polishLayout(input, { elideBraces: true, alignComments: false });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int a, int b, char *s)',
    '{',
    '    int v1;',
    '',
    '    for ( v1 = 0; s[v1] != 0; ++v1 );',
    '    if ( a <= 0 )',
    '        a = 0;',
    '    else if ( b <= 0 );',
    '    else',
    '        a += b;',
    '    return a + v1;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false }), null, 'second pass must be idempotent');
});

test('merges same-type uninit, const-init, and pure-param/short-init decls cleanly while repeating * on pointers', () => {
  const input = [
    rec(0, 'int f(int *dst, int x)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1 = 0;', { cmt: '// [sp+0x8]' }),
    rec(1, 'unsigned int v3 = x;', { cmt: '// w0' }),
    rec(1, 'int v2 = v3;', { cmt: '// [sp+0xC]' }),
    rec(1, '_DWORD *p1;', { cmt: '// x0' }),
    rec(1, '_DWORD *p2 = (_DWORD *)dst;', { cmt: '// [sp+0x10]' }),
    blankRec(),
    rec(1, 'if ( x > 0 )'),
    rec(2, 'p1 = p2;'),
    rec(1, 'else'),
    rec(2, 'p1 = p2 + 1;'),
    rec(1, 'return v1 + v2 + *p1;'),
    rec(0, '}'),
  ];
  const out = polishLayout(input, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int *dst, int x)',
    '{',
    '    _DWORD *p1, *p2 = (_DWORD *)dst; // x0, [sp+0x10]',
    '    unsigned int v3 = x; // w0',
    '    int v1 = 0, v2 = v3; // [sp+0x8], [sp+0xC]',
    '',
    '    if ( x > 0 )',
    '        p1 = p2;',
    '    else',
    '        p1 = p2 + 1;',
    '    return v1 + v2 + *p1;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 }), null, 'second pass must be idempotent');
});

test('batch-folds pure stack-array address assignments in Phase B without hoisting dereferences', () => {
  const input = [
    rec(0, 'unsigned __int64 f(int a1)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'unsigned __int64 v1, v2, v3;', { cmt: '// x0' }),
    rec(1, 'unsigned int stack_buf[32] = {0};', { cmt: '// [sp+0x10]' }),
    blankRec(),
    rec(1, 'stack_buf[0] = a1;'),
    rec(1, 'v1 = stack_buf + 8;'),
    rec(1, 'v2 = stack_buf + 16;'),
    rec(1, 'v3 = stack_buf[0];'),
    rec(1, 'return v1 + v2 + v3;'),
    rec(0, '}'),
  ];
  const out = polishLayout(input, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 });
  assert.ok(out);
  assert.equal(render(out), [
    'unsigned __int64 f(int a1)',
    '{',
    '    unsigned int stack_buf[32] = {0}; // [sp+0x10]',
    '    unsigned __int64 v3, v1 = stack_buf + 8, v2 = stack_buf + 16; // x0',
    '',
    '    stack_buf[0] = a1;',
    '    v3 = stack_buf[0];',
    '    return v1 + v2 + v3;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 }), null, 'second pass must be idempotent');
});

test('normalizes spaced double-pointer decls, strips redundant void*/NULL ptr init casts, and sorts pure-param decls cleanly', () => {
  const input = [
    rec(0, 'int f(void *arr, const void *ro, int *raw)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'unsigned int v2 = 0;', { cmt: '// w1' }),
    rec(1, 'unsigned __int8 stack_buf[32] = {0};', { cmt: '// [sp+0x0]' }),
    rec(1, '_DWORD *v1 = (_DWORD *)arr;', { cmt: '// x0' }),
    rec(1, '_DWORD *v3 = (_DWORD *)0;'),
    rec(1, '_DWORD *v4 = (_DWORD *)raw;'),
    rec(1, 'char *v5 = (char *)ro;'),
    rec(1, 'const char *v6 = (const char *)ro;'),
    blankRec(),
    rec(1, 'void * *v7;', { cmt: '// x26' }),
    rec(1, 'v7 = (void **)stack_buf;'),
    rec(1, 'return *v1 + *v4 + *v5 + *v6 + (v3 != 0) + (v7 != 0) + v2;'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 });
  assert.ok(out);
  const text = render(out);
  // Spaced `void * *v7;` normalized to `void **v7;` and hoisted into pointer section
  assert.match(text, /    void \*\*v7 = \(void \*\*\)stack_buf; \/\/ x26/);
  // Redundant `(T *)` stripped for void*, const void* -> const char*, and 0
  assert.match(text, /_DWORD \*v1 = arr, \*v3 = 0, \*v4 = \(_DWORD \*\)raw; \/\/ x0/);
  assert.match(text, /const char \*v6 = ro;/);
  // Non-redundant cast (const void* -> non-const char*) preserved
  assert.match(text, /char \*v5 = \(char \*\)ro;/);
  // Pure-param pointer decl sorted before stack_buf
  assert.ok(text.indexOf('_DWORD *v1 = arr') < text.indexOf('unsigned __int8 stack_buf[32] = {0};'));
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 }), null, 'second pass must be idempotent');
});

test('drops redundant else { ... } after terminating if while preserving else blocks with local decls or braceless outer parents', () => {
  const input = [
    rec(0, 'int f(int n)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'int v1 = 0;'),
    blankRec(),
    rec(1, 'if ( n <= 0 )'),
    rec(2, 'return -1;'),
    rec(1, 'else'),
    rec(1, '{'),
    rec(2, 'v1 = n + 1;'),
    rec(2, 'return v1;'),
    rec(1, '}'),
    rec(0, '}'),
  ];

  const out = polishLayout(input, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 });
  assert.ok(out);
  assert.equal(render(out), [
    'int f(int n)',
    '{',
    '    int v1 = 0;',
    '',
    '    if ( n <= 0 )',
    '        return -1;',
    '    v1 = n + 1;',
    '    return v1;',
    '}',
  ].join('\n'));
  assert.equal(polishLayout(out, { elideBraces: true, alignComments: false, maxVarsPerLine: 6 }), null, 'second pass must be idempotent');

  // Must NOT drop else { ... } when it contains a top-level local declaration
  const withDecl = [
    rec(0, 'int g(int n)', { kind: 'sig' }),
    rec(0, '{'),
    rec(1, 'if ( n <= 0 )'),
    rec(2, 'return -1;'),
    rec(1, 'else'),
    rec(1, '{'),
    rec(2, 'int x = n;'),
    rec(2, 'return x;'),
    rec(1, '}'),
    rec(0, '}'),
  ];
  assert.equal(polishLayout(withDecl, { elideBraces: true, alignComments: false }), null);
});
