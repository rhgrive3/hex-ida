import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { polishLayout } from '../js/decompiler/ida-layout.js';
import { resetAllTelemetry, getWasmCallCount, getFallbackCounts } from '../js/core/wasm-telemetry.js';

function makeRecs(lines) {
  return lines.map((line) => {
    if (typeof line === 'string') {
      const m = /^(\s*)(.*)$/.exec(line);
      const indent = Math.floor(m[1].length / 4);
      const rest = m[2];
      const ci = rest.indexOf('//');
      const code = ci >= 0 ? rest.slice(0, ci).trimEnd() : rest;
      const cmt = ci >= 0 ? rest.slice(ci) : '';
      const blank = code.trim() === '' && cmt.trim() === '';
      return { src: null, indent, code, lits: [], cmt, kind: blank ? 'blank' : null, blank };
    }
    return {
      src: null,
      indent: 0,
      code: '',
      lits: [],
      cmt: '',
      kind: null,
      blank: false,
      ...line,
    };
  });
}

function assertParity(name, recs, options = {}) {
  const snap = JSON.stringify(recs);
  const jsRes = polishLayout(recs, { ...options, _engine: 'js' });
  assert.equal(JSON.stringify(recs), snap, `${name}: JS mutated input`);

  resetAllTelemetry();
  const wasmRes = polishLayout(recs, { ...options, _engine: 'wasm' });
  assert.equal(JSON.stringify(recs), snap, `${name}: WASM mutated input`);

  const fbs = getFallbackCounts();
  const layoutFbs = Object.entries(fbs).filter(([k]) => k.startsWith('ida_layout_full'));
  assert.equal(layoutFbs.length, 0, `${name}: unexpected WASM fallback: ${JSON.stringify(layoutFbs)}`);
  if (Array.isArray(recs) && recs.length >= 3 && recs.every((r) => r && typeof r === 'object')) {
    assert.ok(getWasmCallCount('ida_layout_full') >= 1, `${name}: expected ida_layout_full telemetry call`);
  }

  assert.deepEqual(wasmRes, jsRes, `${name}: WASM output diverged from JS`);

  // Idempotency check
  if (wasmRes !== null) {
    const secondJs = polishLayout(jsRes, { ...options, _engine: 'js' });
    const secondWasm = polishLayout(wasmRes, { ...options, _engine: 'wasm' });
    assert.deepEqual(secondWasm, secondJs, `${name}: idempotency pass diverged`);
  }
  return wasmRes;
}

test('Phase 14 WASM module exports hex_layout_polish with 0 external imports', () => {
  const bytes = fs.readFileSync(new URL('../wasm/hex_engine.wasm', import.meta.url));
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0);
  const names = WebAssembly.Module.exports(mod).map((e) => e.name);
  assert.ok(names.includes('hex_layout_polish'));
});

test('Phase 14 parity: unused decl removal, multi-declarator stars, guards, and empty decl blank removal', () => {
  const recs = makeRecs([
    { code: 'int f(int a)', kind: 'sig' },
    '{',
    '    int dead1;',
    '    int __hex_nzcv = 0;',
    '    int *dead_p, live_v;',
    '    int *keep_p, dead2;',
    '    int side = helper(a);',
    '    char buf[64];',
    '    static int keep_static;',
    '    volatile int keep_vol;',
    '    live_v = a + 1;',
    '    *keep_p = live_v;',
    '    return live_v;',
    '}',
  ]);
  const out = assertParity('unused-decls', recs);
  assert.ok(out !== null);

  // All decls removed -> no blank line after '{'
  const allDead = makeRecs([
    { code: 'int g(int x)', kind: 'sig' },
    '{',
    '    int u1;',
    '    int u2 = 0;',
    '',
    '    return x;',
    '}',
  ]);
  assertParity('all-decls-removed', allDead);
});

test('Phase 14 parity: declaration grouping, wrapping, register/stack/semantic comments, and alignment with UTF-16 lits', () => {
  const recs = makeRecs([
    { code: 'int f(int a)', kind: 'sig' },
    '{',
    '    int v1; // w8',
    '    int v2; // w9',
    '    int v3; // w10',
    '    int v4; // w11',
    '    int v5; // w12',
    '    int s1; // [sp+0x10]',
    '    int s2; // [sp+0x14]',
    '    int c1; // custom tag',
    '    int c2; // custom tag',
    '    int *p1;',
    '    int *p2;',
    '    int **pp1;',
    { indent: 1, code: 'const char *msg = __hexlit0__;', lits: ['"こんにちは世界🌍"'], cmt: '// x0' },
    '    return v1 + v2 + v3 + v4 + v5 + s1 + s2 + c1 + c2 + *p1 + *p2 + **pp1 + msg[0];',
    '}',
  ]);
  assertParity('grouping-align-default', recs, { alignComments: true, maxVarsPerLine: 4 });
  assertParity('grouping-max6-noalign', recs, { alignComments: false, maxVarsPerLine: 6 });
  assertParity('grouping-max1', recs, { alignComments: true, maxVarsPerLine: 1 });
});

test('Phase 14 parity: sortDecls, pointer normalization, and redundant init cast stripping', () => {
  const recs = makeRecs([
    { code: 'int f(void *a1, const void *a2, int *a3)', kind: 'sig' },
    '{',
    '    char b1;',
    '    int i1;',
    '    __int64 q1;',
    '    double d1;',
    '    float f1;',
    '    char arr[32] = {0};',
    '    void * *pp;',
    '    int *p1 = (int *)a1;',
    '    const char *p2 = (const char *)a2;',
    '    char *p3 = (char *)a2;',
    '    int *p4 = (int *)0;',
    '    int *p5 = (int *)a3;',
    '    int dep = i1 + 1;',
    '    return b1 + i1 + q1 + d1 + f1 + arr[0] + (pp != 0) + *p1 + *p2 + *p3 + (p4 != 0) + *p5 + dep;',
    '}',
  ]);
  assertParity('sort-and-cast-strip', recs, { elideBraces: true, foldDeclInit: true, sortDecls: true });
});

test('Phase 14 parity: foldDeclInit Phase A (with lits & multi-decl split), goto/label, and Phase B net reduction', () => {
  // Phase A with string literal and pre-grouped multi-declarator
  const phaseA = makeRecs([
    { code: 'int f(int a1)', kind: 'sig' },
    '{',
    '    int v1, v2; // w8, w9',
    '    const char *s;',
    '',
    '    v1 = a1 + 1; // important',
    { indent: 1, code: 's = __hexlit0__;', lits: ['"hello"'] },
    '    v2 = v1 * 2;',
    '    return v1 + v2 + s[0];',
    '}',
  ]);
  assertParity('fold-phase-a', phaseA, { elideBraces: true, foldDeclInit: true });

  // goto / label function: pure const/param/cast/init-local allowed, deref rejected
  const gotoFn = makeRecs([
    { code: 'int g(int a1, int *a2)', kind: 'sig' },
    '{',
    '    int v1;',
    '    int v2;',
    '    int v3;',
    '    v1 = 42;',
    '    v2 = (int)a1;',
    '    v3 = *a2;',
    '    if (a1 > 0)',
    '        goto L_end;',
    '    v1 = v1 + 1;',
    'L_end:',
    '    return v1 + v2 + v3;',
    '}',
  ]);
  assertParity('fold-goto-label', gotoFn, { elideBraces: true, foldDeclInit: true });

  // Phase B: non-leading pure assignments, stack-array batch fold, logical && non-addr-taken
  const phaseB = makeRecs([
    { code: 'int h(int a1, int a2)', kind: 'sig' },
    '{',
    '    char stack_buf[64];',
    '    char *p1;',
    '    char *p2;',
    '    int k1;',
    '    int k2;',
    '    int k3;',
    '',
    '    side_effect(a1);',
    '    p1 = stack_buf + 8;',
    '    p2 = stack_buf + 16;',
    '    k1 = 0;',
    '    k2 = 1;',
    '    k3 = 2;',
    '    if (a1 && k1)',
    '        return k2 + k3 + p1[0] + p2[0];',
    '    return 0;',
    '}',
  ]);
  assertParity('fold-phase-b', phaseB, { elideBraces: true, foldDeclInit: true, maxVarsPerLine: 6 });
});

test('Phase 14 parity: Pass 6 brace elision, empty else, else-if fold, redundant else after terminator, and guards', () => {
  const recs = makeRecs([
    { code: 'int ctrl(int a, int b, int c)', kind: 'sig' },
    '{',
    '    if (a == 1)',
    '    {',
    '        return 10;',
    '    }',
    '    else',
    '    {',
    '        if (b == 2)',
    '        {',
    '            if (c == 3)',
    '            {',
    '                foo();',
    '            }',
    '            else',
    '            {',
    '            }',
    '        }',
    '        else',
    '        {',
    '            bar();',
    '        }',
    '    }',
    '    if (a == 2)',
    '    {',
    '        if (b == 3)',
    '            baz();',
    '    }',
    '    else',
    '    {',
    '        qux();',
    '    }',
    '    if (c == 0)',
    '    {',
    '    }',
    '    do',
    '    {',
    '        step();',
    '    }',
    '    while (a > 0);',
    '    while (b > 0)',
    '        ;',
    '    ;',
    'L_done:',
    '    ;',
    '}',
  ]);
  assertParity('ctrl-polish-all', recs, { elideBraces: true });
});

test('Phase 14 parity: bail conditions, removed records, and large 600-line function O(N)', () => {
  // Bail cases
  assertParity('bail-preproc', makeRecs(['int f(void)', '{', '#ifdef FOO', '    return 1;', '#endif', '}']));
  assertParity('bail-asm', makeRecs(['int f(void)', '{', '    __asm__("nop");', '    return 0;', '}']));
  assertParity('bail-unbalanced', makeRecs(['int f(void)', '{', '    if (a) {', '    return 0;', '}']));

  // Removed records present (recordsEqual compares against raw input length)
  const withRemoved = makeRecs([
    { code: 'int f(int a)', kind: 'sig' },
    '{',
    { indent: 1, code: 'int gone;', removed: true },
    '    return a;',
    '}',
  ]);
  assertParity('with-removed-rec', withRemoved);

  // Large 60-decl + 600-line function
  const bigLines = [{ code: 'int big(int a)', kind: 'sig' }, '{'];
  for (let i = 0; i < 60; i++) {
    bigLines.push(`    int v${i};`);
  }
  bigLines.push('');
  for (let i = 0; i < 540; i++) {
    bigLines.push(`    v${i % 30} = a + ${i};`);
  }
  bigLines.push('    return v0;');
  bigLines.push('}');
  assertParity('large-600-lines', makeRecs(bigLines), { elideBraces: true, maxVarsPerLine: 6 });
});

test('Phase 14 Round 1 regressions: KNOWN_TYPES (PVOID/LPVOID), nested brace init, sig with {}, empty-lits __hexlit alignment', () => {
  // PVOID / LPVOID known types + nested brace init + sig containing {}
  const recs = makeRecs([
    { code: 'void foo(PVOID a1, LPVOID a2, int x = {})', kind: 'sig' },
    '{',
    '    PVOID *p1;',
    '    LPVOID *p2;',
    '    int mat[2][2] = {{1, 2}, {3, 4}};',
    '    int unused_v;',
    '    *p1 = a1;',
    '    *p2 = a2;',
    '    use(mat[0][0]);',
    '}',
  ]);
  assertParity('round1-pvoid-nested-brace-sig', recs, { elideBraces: true, sortDecls: true });

  // Empty lits with __hexlit0__ in code (must strip placeholder to 0 width in alignDeclComments)
  const emptyLitAlign = makeRecs([
    { code: 'int f(void)', kind: 'sig' },
    '{',
    { indent: 1, code: 'const char *s = __hexlit0__;', lits: [], cmt: '// x0' },
    { indent: 1, code: 'int v1;', lits: [], cmt: '// x1' },
    '    return v1 + s[0];',
    '}',
  ]);
  assertParity('round1-empty-lits-hexlit-align', emptyLitAlign, { alignComments: true });
});

test('Phase 14 Round 1 regressions: Phase B comment-only line stop & mergeCredit estLen > 80 non-fallthrough', () => {
  // Comment-only non-blank line in Phase B stops straight-line prefix scan
  const cmtOnly = makeRecs([
    { code: 'int f(int a1)', kind: 'sig' },
    '{',
    '    int k1;',
    '    int k2;',
    '    side_effect(a1);',
    { indent: 1, code: '', cmt: '// section comment', blank: false },
    '    k1 = 1;',
    '    k2 = 2;',
    '    return k1 + k2;',
    '}',
  ]);
  assertParity('round1-phaseb-comment-only-stop', cmtOnly, { elideBraces: true, foldDeclInit: true });

  // mergeCredit: remOnLast > 0 && remOnLast + 1 <= maxVarsPerLine, estLen > 80, existingConst > 0
  // Must NOT fall through to else-if and grant mergeCredit = -1
  const mcRecs = makeRecs([
    { code: 'unsigned __int64 g(unsigned __int64 a1)', kind: 'sig' },
    '{',
    '    unsigned __int64 c0 = 0;',
    '    unsigned __int64 u1;',
    '    unsigned __int64 u2;',
    '    unsigned __int64 u3;',
    '    unsigned __int64 very_long_variable_name_exceeding_budget;',
    '    side_effect(a1);',
    '    very_long_variable_name_exceeding_budget = 123456789012345678ULL;',
    '    return c0 + u1 + u2 + u3 + very_long_variable_name_exceeding_budget;',
    '}',
  ]);
  assertParity('round1-merge-credit-estlen-guard', mcRecs, { elideBraces: true, foldDeclInit: true, maxVarsPerLine: 4 });
});

test('Phase 14 parity: option boundaries, engine switch, non-ASCII code/cmt, opaque/mixed decls, and deep/dangling-else guards', () => {
  // Option boundaries: maxVarsPerLine 0 / -1 / 100, bodyIndent 0 / 5, non-integer indent
  const optRecs = makeRecs([
    { code: 'int f(int a)', kind: 'sig' },
    '{',
    { indent: 1, code: 'int v1;', cmt: '// 日本語コメント🎯' },
    { indent: 1, code: 'int v2;', cmt: '// 日本語コメント🎯' },
    { indent: 1, code: 'const char *s = __hexlit99__;', lits: undefined, cmt: '// x0' },
    { indent: 1, code: '', cmt: '', blank: false },
    { indent: 1, code: 'void (*cb)(int);', kind: 'decl' },
    { indent: 1, code: 'int * const cp = 0;', kind: 'decl' },
    { indent: 1, code: 'int *a_ptr, b_val;', kind: 'stmt' },
    '    return v1 + v2 + s[0] + (cb != 0) + (cp != 0) + *a_ptr + b_val;',
    '}',
  ]);
  assertParity('opt-max0', optRecs, { maxVarsPerLine: 0, elideBraces: true });
  assertParity('opt-max-neg1', optRecs, { maxVarsPerLine: -1, sortDecls: true });
  assertParity('opt-max100', optRecs, { maxVarsPerLine: 100, alignComments: true });
  assertParity('opt-bodyIndent0', optRecs, { bodyIndent: 0 });
  assertParity('opt-bodyIndent5', optRecs, { bodyIndent: 5 });

  // Engine switch: _engine: 'js' records wasm_disabled fallback and does not increment ida_layout_full
  resetAllTelemetry();
  const jsOnly = polishLayout(optRecs, { _engine: 'js', elideBraces: true });
  assert.equal(getWasmCallCount('ida_layout_full'), 0);
  assert.ok(jsOnly !== undefined);

  // Control-flow safety guards: dangling-else (open inner if-else-if), else with local decl, braceless parent, case:;
  const ctrlGuards = makeRecs([
    { code: 'int guards(int a, int b, int c)', kind: 'sig' },
    '{',
    '    if (a)',
    '    {',
    '        if (b)',
    '            foo();',
    '        else if (c)',
    '            bar();',
    '    }',
    '    else',
    '    {',
    '        baz();',
    '    }',
    '    if (a == 1)',
    '        return 1;',
    '    else',
    '    {',
    '        int local_x = b + 1;',
    '        return local_x;',
    '    }',
    '    if (b)',
    '        if (c)',
    '            return 2;',
    '        else',
    '        {',
    '            step();',
    '            return 3;',
    '        }',
    '    switch (a)',
    '    {',
    '    case 1:',
    '        ;',
    '    }',
    '    if (a)',
    '        ;',
    '    else',
    '        ;',
    '}',
  ]);
  assertParity('ctrl-safety-guards', ctrlGuards, { elideBraces: true });

  // Deep 65-level nested if blocks
  const deep = [{ code: 'void deep_fn(int x)', kind: 'sig' }, '{'];
  for (let d = 0; d < 65; d++) {
    deep.push({ indent: d + 1, code: `if (x == ${d})` });
    deep.push({ indent: d + 1, code: '{' });
  }
  deep.push({ indent: 66, code: 'leaf();' });
  for (let d = 64; d >= 0; d--) {
    deep.push({ indent: d + 1, code: '}' });
  }
  deep.push('}');
  assertParity('deep-65-nesting', makeRecs(deep), { elideBraces: true });
});

test('empty then and constant-false leaf: preserve side effects, labels and dangling else', () => {
  const wrap = (body) => makeRecs([{ code: 'int f(int a)', kind: 'sig' }, '{', ...body, '    return a;', '}']);
  const cases = [
    ['    if (a == 0);', '    else', '        use(a);'],
    ['    if (next());', '    else', '        use(a);'],
    ['    if ( 1 == 0 )', '        dead();'],
  ];
  for (const [i, body] of cases.entries()) {
    const rows = wrap(body);
    const out = assertParity('empty then ' + i, rows, { elideBraces: true }) ?? rows;
    const text = out.map(r => r.code).join('\n');
    if (i === 0) assert.match(text, /if \(a != 0\)\nuse\(a\);/);
    if (i === 1) assert.match(text, /if \(!\(next\(\)\)\)\nuse\(a\);/);
    if (i === 2) assert.doesNotMatch(text, /dead|if/);
  }
  for (const body of [
    ['    if (a)', '        if (next());', '        else', '            use(a);', '    else', '        other();'],
    ['    if (1 == 0)', '        entry: dead();'],
    ['    if (a)', '        if (next());', '        else', '            use(a);', '    // boundary', '    else', '        other();'],
  ]) {
    const rows = wrap(body);
    const out = assertParity('guarded empty arm', rows, { elideBraces: true }) ?? rows;
    assert.ok(out.some(r => /if \(next\(\)\);|entry: dead/.test(r.code)));
  }
});

test('REG-IMPOSSIBLE-BLOCK: leave compound scopes intact when a literal-false if has not been analyzed structurally', () => {
  const rec = (code, indent) => ({ code, indent, cmt:'', kind:'stmt' });
  const open = [rec('int f(int a1)', 0), rec('{', 0)], close = [rec('return a1;', 1), rec('}', 0)];
  // null: nothing to change
  const polish = (all) => polishLayout(all, { elideBraces:true }) ?? all;
  const show = (rows) => polish([...open, ...rows, ...close])
    .filter((r) => !r.blank && r.code).map((r) => '  '.repeat(r.indent) + r.code);
  const dead = [rec('if ( 1 == 0 )', 1), rec('{', 1), rec('g(1);', 2), rec('if ( a1 )', 2), rec('{', 2), rec('g(2);', 3), rec('g(3);', 3), rec('}', 2), rec('}', 1)];
  const live = [rec('else', 1), rec('{', 1), rec('g(4);', 2), rec('while ( a1 )', 2), rec('{', 2), rec('--a1;', 3), rec('g(5);', 3), rec('}', 2), rec('}', 1)];
  const before = rec('g(0);', 1);
  const noElse = show([before, ...dead]);
  assert.ok(noElse.some(line => line.includes('1 == 0')));
  assert.deepEqual(noElse.filter(line => /g\(\d+\);/.test(line)).map(line => line.trim()),
    ['g(0);', 'g(1);', 'g(2);', 'g(3);']);
  const withElse = show([before, ...dead, ...live]);
  assert.ok(withElse.some(line => line.includes('1 == 0')));
  assert.ok(withElse.some(line => /^\s*else\b/.test(line)));
  assert.ok(withElse.some(line => line.includes('while ( a1 )')));
  assert.deepEqual(withElse.filter(line => /g\(\d+\);/.test(line)).map(line => line.trim()),
    ['g(0);', 'g(1);', 'g(2);', 'g(3);', 'g(4);', 'g(5);']);
  // Kept as they are: a jump target inside, a directive, an outer brace-less
  // head that would lose its body, and an else whose declaration needs a scope.
  const label = dead.slice(); label.splice(2, 0, rec('LABEL_3:', 1));
  const directive = dead.slice(); directive.splice(2, 0, rec('#pragma keep', 0));
  const scoped = live.slice(); scoped.splice(2, 0, rec('int v9;', 2));
  for (const rows of [[before, ...label], [before, ...directive], [rec('if ( a1 )', 1), ...dead.map((r) => ({ ...r, indent:r.indent + 1 }))], [before, ...dead, ...scoped]]) {
    assert.ok(show(rows).some((line) => line.includes('1 == 0')), show(rows).join('\n'));
  }
});

test('false-block layout preserves annotation records on every boundary', () => {
  const rec = (code, indent, cmt = '') => ({ code, indent, cmt, kind:'stmt' });
  const annotated = '// keep this annotation';
  const rows = [rec('int f(int a1)',0),rec('{',0),rec('if (1 == 0)',1),rec('{',1),rec('a();',2),rec('b();',2),rec('}',1),
    rec('else',1),rec('{',1),rec('c();',2),rec('d();',2),rec('}',1),rec('return a1;',1),rec('}',0)];
  for (const index of [3, 6, 7, 8, 11, 'gap']) {
    const input = rows.map(row => ({ ...row }));
    if (index === 'gap') input.splice(7, 0, rec('',1,annotated)); else input[index].cmt = annotated;
    const output = assertParity('false arm annotation ' + index, input, { elideBraces:true }) ?? input;
    assert.equal(output.filter(row => row.cmt === annotated).length, 1, String(index));
  }
});
