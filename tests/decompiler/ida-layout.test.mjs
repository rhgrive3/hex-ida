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
