import test from 'node:test';
import assert from 'node:assert/strict';
import { annotateNames } from '../js/decompiler/ida-names.js';
import { tidyExpressions } from '../js/decompiler/ida-expr.js';
import { polishLayout } from '../js/decompiler/ida-layout.js';
import { liftReexecutableText } from '../js/decompiler/ida-style.js';
import { structuralReadabilityMetrics } from '../tools/validation/public-benchmark/metrics.mjs';

const rec = (code, extra = {}) => ({
  src: null,
  indent: 1,
  code,
  lits: [],
  cmt: '',
  blank: false,
  kind: null,
  ...extra,
});

test('annotateNames renames declared sp and raw register locals without colliding with v0..v31 or member accesses', () => {
  const input = [
    rec('uint64 sp = (uintptr_t)(__hex_stack_frame + 4096);', { kind: 'decl' }),
    rec('uint64 x8 = 0;', { kind: 'decl' }),
    rec('uint128 q0 = 0;', { kind: 'decl' }),
    rec('uint64 v1 = 0;', { kind: 'decl', cmt: '// x19' }),
    rec('sp -= 32;'),
    rec('x8 = *(uint64 *)((uintptr_t)sp + 8) + obj->sp + s.x8;'),
    rec('q0 = (uint128)x8 + v1;'),
    rec('return (uint64)q0;'),
  ];
  const out = annotateNames(input);
  assert.ok(out, 'expected register local renaming');
  const code = out.map((r) => r.code).join('\n');
  assert.match(code, /\buint64 stack_ptr = /);
  assert.match(code, /\bstack_ptr -= 32;/);
  assert.match(code, /\bobj->sp\b/, 'member access ->sp must not be renamed');
  assert.match(code, /\bs\.x8\b/, 'member access .x8 must not be renamed');
  assert.match(code, /\buint64 local_1 = 0;/);
  assert.match(code, /\buint128 local_2 = 0;/);
  assert.match(code, /\buint64 v1 = 0;/, 'existing v1 local must be preserved');
  assert.doesNotMatch(code, /\b(?:sp|x8|q0)\s*[-+]?=/, 'no raw register local assignments remain');
});

test('tidyExpressions in reexecutable mode removes redundant casts while preserving ABI, standard C types, and pointer-to-integer conversion', () => {
  const sigRec = rec('uint64 sample(uint64 a1, uint64 a2)', { indent: 0, kind: 'sig' });
  const decl1 = rec('uint64 v1 = 0;', { kind: 'decl', cmt: '// x8' });
  const decl2 = rec('uint64 v2 = 0;', { kind: 'decl', cmt: '// x9' });
  const recs = [
    decl1,
    decl2,
    rec('v1 = (uint32_t)*(uint32_t *)((uintptr_t)a1 + 8);'),
    rec('v2 = (uint64)(uintptr_t)malloc((size_t)a2);'),
    rec('*(uint32_t *)((uintptr_t)a1 + 12) = (uint32_t)0ULL;'),
    rec('printf((const char *)(uintptr_t)(uintptr_t)&global_1000, (int)v1);'),
    rec('v1 = (uint32_t)(v1 - 0u);'),
    rec('return (uint32_t)v1 + v2;'),
  ];
  const changed = tidyExpressions({
    recs,
    declRecs: [decl1, decl2],
    params: new Map([['a1', 'uint64'], ['a2', 'uint64']]),
    ret: 'uint64',
    sigRec,
    reexecutable: true,
  });
  assert.ok(changed > 0);
  // Signature must remain unchanged in reexecutable mode
  assert.equal(sigRec.code, 'uint64 sample(uint64 a1, uint64 a2)');
  const text = recs.map((r) => r.code).join('\n');
  // Standard C narrowing (no __int64 / _DWORD)
  assert.match(decl1.code, /^(?:unsigned )?int v1 = 0;$/);
  assert.doesNotMatch(text, /__int64|_DWORD|_QWORD/);
  // Redundant casts removed
  assert.match(text, /v1 = \*\(uint32_t \*\)\(\(uintptr_t\)a1 \+ 8\);/);
  assert.match(text, /\*\(uint32_t \*\)\(\(uintptr_t\)a1 \+ 12\) = 0(?:ULL)?;/);
  assert.match(text, /printf\(\(const char \*\)&global_1000, v1\);/);
  // ida-expr's same-width cast rule keeps the inner uintptr_t conversion.
  assert.match(text, /uint64 v2 = 0;/);
  assert.match(text, /v2 = \(uintptr_t\)malloc\(\(size_t\)a2\);/);
  assert.match(text, /return \(uint32_t\)v1 \+ v2;/);
});

test('tidyExpressions strips widening switch cast in Allman-indented switch blocks', () => {
  const decl = rec('unsigned int v1 = 0;', { kind: 'decl' });
  const recs = [
    decl,
    rec('switch ( (uint64_t)v1 )', { indent: 1 }),
    rec('{', { indent: 1 }),
    rec('case 0:', { indent: 1 }),
    rec('return 1;', { indent: 2 }),
    rec('case 1:', { indent: 1 }),
    rec('return 2;', { indent: 2 }),
    rec('}', { indent: 1 }),
  ];
  const changed = tidyExpressions({
    recs,
    declRecs: [decl],
    params: new Map(),
    ret: 'int',
    sigRec: null,
    reexecutable: true,
  });
  assert.ok(changed > 0);
  assert.equal(recs[1].code, 'switch (v1)');
  assert.deepEqual(recs.slice(2).map(r => r.code), ['{', 'case 0:', 'return 1;', 'case 1:', 'return 2;', '}']);
});

test('polishLayout groups uint128 decls and never elides braces around multi-statement lines', () => {
  const input = [
    rec('int f(uint64 a1)', { indent: 0, kind: 'sig' }),
    rec('{', { indent: 0 }),
    rec('uint128 v1 = 0;', { kind: 'decl', cmt: '// q0' }),
    rec('uint128 v2 = 0;', { kind: 'decl', cmt: '// q1' }),
    rec('uint64 unused_tmp = 0;', { kind: 'decl' }),
    rec('if ( a1 )', { indent: 1 }),
    rec('{', { indent: 1 }),
    rec('v1 = 1; return 42;', { indent: 2 }),
    rec('}', { indent: 1 }),
    rec('return (int)(v1 + v2);', { indent: 1 }),
    rec('}', { indent: 0 }),
  ];
  const opts = { alignComments: false, elideBraces: true, maxVarsPerLine: 6, reexecutable: true };
  const single = polishLayout(input.map(r => ({ ...r, code: r.code.replace('v1 = 1; return 42;', 'v1 = 1;') })), opts);
  assert.match(single.map(r => r.code).join('\n'), /if \( a1 \)\nv1 = 1;\nreturn /);
  const out = polishLayout(input, opts);
  assert.ok(out);
  const text = out.map((r) => `${'    '.repeat(r.indent)}${r.code}`).join('\n');
  assert.match(text, /uint128 v1 = 0, v2 = 0;/, 'uint128 zero-init decls should group');
  assert.doesNotMatch(text, /unused_tmp/, 'unused local decl should be dropped');
  assert.match(text, /if \( a1 \)\n    \{\n        v1 = 1; return 42;\n    \}/, 'braces around multi-statement line must be preserved');
});

test('liftReexecutableText reduces register leaks, redundant casts, and line bloat on realistic stack-frame function', () => {
  const src = `typedef __UINT64_TYPE__ uint64;
typedef __UINT32_TYPE__ uint32_t;
typedef __UINT8_TYPE__ uint8_t;
typedef __UINTPTR_TYPE__ uintptr_t;
int demo(uint64 a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = a1;
    uint64 x1 = 0;
    uint64 x2 = 0;
    uint64 x3 = 0;
    uint64 x4 = 0;
    sp = sp - 32;
    *(uint32_t *)((uintptr_t)sp + 8) = (uint32_t)0ULL;
    *(uint32_t *)((uintptr_t)sp + 12) = (uint32_t)5;
    x1 = (uint32_t)*(uint32_t *)((uintptr_t)sp + 12);
    if (x0 != 0)
    {
        x1 = (uint32_t)(x1 + 1);
    }
    sp = sp + 32;
    return (uint32_t)x1;
}`;
  const before = structuralReadabilityMetrics(src);
  const { code, applied } = liftReexecutableText(src);
  assert.equal(applied, true);
  const after = structuralReadabilityMetrics(code);
  assert.doesNotMatch(code, /\bsp\b/, 'sp local should be renamed to stack_ptr');
  assert.doesNotMatch(code, /\(uint32_t\)0ULL/, 'redundant literal cast should be removed');
  assert.ok(after.registerLeakLines < before.registerLeakLines, `expected fewer register leak lines (${after.registerLeakLines} < ${before.registerLeakLines})`);
  assert.ok(after.castCount < before.castCount, `expected fewer casts (${after.castCount} < ${before.castCount})`);
  assert.ok(after.bodyLines < before.bodyLines, `expected fewer body lines (${after.bodyLines} < ${before.bodyLines})`);
});
