import test from 'node:test';
import assert from 'node:assert/strict';
import { splitWebs } from '../../js/decompiler/ida-webs.js';
import { idaStyleText } from '../../js/decompiler/ida-style.js';

function makeRecs(lines, declCount) {
  return lines.map((line, idx) => {
    const m = /^(\s*)(.*)$/.exec(line);
    const indent = Math.floor(m[1].length / 4);
    return {
      indent,
      code: m[2].trim(),
      kind: idx < declCount ? 'decl' : 'stmt',
      blank: false,
      removed: false,
      cmt: '',
    };
  });
}

function runSplit(lines, declCount, candidates) {
  const recs = makeRecs(lines, declCount);
  const taken = new Set(candidates);
  const res = splitWebs(recs, {
    candidates: new Set(candidates),
    bodyIndent: 1,
    nameTaken: (n) => taken.has(n),
    isDecl: (r) => r.kind === 'decl',
  });
  return { res, recs };
}

const liveCodes = (recs) => recs.filter((r) => !r.removed).map((r) => r.code);

// ============================================================================
// Positive cases: safe rewrites that MUST happen
// ============================================================================

test('splits reused register in program order and marks webs in noEntry', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    x0 = foo();',
    '    use1(x0);',
    '    x0 = bar();',
    '    use2(x0);',
    '    x0 = baz();',
    '    return x0;',
  ], 1, ['x0']);
  assert.ok(res);
  // Returned in reverse order so splice(at + 1, 0, rec) yields x0, x0_2, x0_3
  assert.deepEqual(res.added, [
    { base: 'x0', name: 'x0_3' },
    { base: 'x0', name: 'x0_2' },
  ]);
  assert.ok(res.noEntry.has('x0'));
  assert.ok(res.noEntry.has('x0_2'));
  assert.ok(res.noEntry.has('x0_3'));
  assert.deepEqual(liveCodes(recs), [
    'uint64 x0 = 0;',
    'x0 = foo();',
    'use1(x0);',
    'x0_2 = bar();',
    'use2(x0_2);',
    'x0_3 = baz();',
    'return x0_3;',
  ]);
});

test('does not create phantom split when E:v is never read and only one web exists', () => {
  const { res, recs } = runSplit([
    '    uint64 x8 = 0;',
    '    x8 = 42;',
    '    return x8;',
  ], 1, ['x8']);
  assert.ok(res);
  assert.deepEqual(res.added, []);
  assert.ok(res.noEntry.has('x8'));
  assert.deepEqual(liveCodes(recs), [
    'uint64 x8 = 0;',
    'x8 = 42;',
    'return x8;',
  ]);
});

test('keeps non-entry self-update chain in a single web (no over-splitting)', () => {
  const { res, recs } = runSplit([
    '    uint128 q0 = 0;',
    '    uint128 q1 = 0;',
    '    q1 = init_q();',
    '    q0 = init_q0();',
    '    q0 = vmulq_u32(q0, q1);',
    '    q0 = vmul_u32(q0, (q0 >> 64) | (q0 << 64));',
    '    return q0;',
  ], 2, ['q0', 'q1']);
  assert.ok(res);
  assert.deepEqual(res.added, []);
  assert.deepEqual(liveCodes(recs), [
    'uint128 q0 = 0;',
    'uint128 q1 = 0;',
    'q1 = init_q();',
    'q0 = init_q0();',
    'q0 = vmulq_u32(q0, q1);',
    'q0 = vmul_u32(q0, (q0 >> 64) | (q0 << 64));',
    'return q0;',
  ]);
});

test('coalesces non-interfering plain register copy and removes dead copy statement', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    uint64 x19 = 0;',
    '    x0 = malloc(16);',
    '    x19 = x0;',
    '    x0 = malloc(16);',
    '    use(x19, x0);',
  ], 2, ['x0', 'x19']);
  assert.ok(res);
  assert.deepEqual(res.added, [{ base: 'x0', name: 'x0_2' }]);
  assert.deepEqual(liveCodes(recs), [
    'uint64 x0 = 0;',
    'uint64 x19 = 0;',
    'x0 = malloc(16);',
    'x0_2 = malloc(16);',
    'use(x0, x0_2);',
  ]);
});

test('coalesces provably value-preserving (uint32_t) copy when source is already u32', () => {
  const { res, recs } = runSplit([
    '    uint64 x8 = 0;',
    '    uint64 x9 = 0;',
    '    x8 = (uint32_t)(a + 1);',
    '    x9 = (uint32_t)(x8);',
    '    return x9;',
  ], 2, ['x8', 'x9']);
  assert.ok(res);
  assert.deepEqual(res.added, []);
  assert.deepEqual(liveCodes(recs), [
    'uint64 x8 = 0;',
    'uint64 x9 = 0;',
    'x8 = (uint32_t)(a + 1);',
    'return x8;',
  ]);
});

test('dereference store *(T *)x0 = val does not block splitting or coalescing x0', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    uint64 x19 = 0;',
    '    x0 = malloc(16);',
    '    x19 = x0;',
    '    *(uint32_t *)(uintptr_t)x0 = 0;',
    '    x0 = malloc(16);',
    '    *(uint32_t *)(uintptr_t)x0 = 10;',
    '    return x0 + x19;',
  ], 2, ['x0', 'x19']);
  assert.ok(res);
  assert.deepEqual(res.added, [{ base: 'x0', name: 'x0_2' }]);
  assert.deepEqual(liveCodes(recs), [
    'uint64 x0 = 0;',
    'uint64 x19 = 0;',
    'x0 = malloc(16);',
    '*(uint32_t *)(uintptr_t)x0 = 0;',
    'x0_2 = malloc(16);',
    '*(uint32_t *)(uintptr_t)x0_2 = 10;',
    'return x0_2 + x0;',
  ]);
});

test('logical && does not falsely mark RHS variable as address-taken', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    x0 = foo();',
    '    if (flag && x0) {',
    '        use1(x0);',
    '    }',
    '    x0 = bar();',
    '    return x0;',
  ], 1, ['x0']);
  assert.ok(res);
  assert.deepEqual(res.added, [{ base: 'x0', name: 'x0_2' }]);
  assert.deepEqual(liveCodes(recs), [
    'uint64 x0 = 0;',
    'x0 = foo();',
    'if (flag && x0) {',
    'use1(x0);',
    '}',
    'x0_2 = bar();',
    'return x0_2;',
  ]);
});

test('supports label/goto CFGs including indent-0 labels', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    uint64 x19 = 0;',
    '    x0 = malloc(16);',
    '    if (x0 == 0) {',
    '        goto LABEL_1;',
    '    }',
    '    x19 = x0;',
    '    use(x19);',
    'LABEL_1:',
    '    x0 = 0;',
    '    return x0;',
  ], 2, ['x0', 'x19']);
  assert.ok(res);
  assert.deepEqual(res.added, [{ base: 'x0', name: 'x0_2' }]);
  assert.deepEqual(liveCodes(recs), [
    'uint64 x0 = 0;',
    'uint64 x19 = 0;',
    'x0 = malloc(16);',
    'if (x0 == 0) {',
    'goto LABEL_1;',
    '}',
    'use(x0);',
    'LABEL_1:',
    'x0_2 = 0;',
    'return x0_2;',
  ]);
});

test('preserves stack-slot annotation on split local_sp_* variables', () => {
  const { res, recs } = runSplit([
    '    uint64 local_sp_10 = 0;',
    '    local_sp_10 = foo();',
    '    use1(local_sp_10);',
    '    local_sp_10 = bar();',
    '    return local_sp_10;',
  ], 1, ['local_sp_10']);
  assert.ok(res);
  assert.deepEqual(res.added, [{ base: 'local_sp_10', name: 'local_sp_10_2' }]);
  assert.equal(recs[0].cmt, '// [sp+0x10]');
});

test('contracts non-candidate temp copy without adding declarations for it', () => {
  const { res, recs } = runSplit([
    '    uint64 x8 = 0;',
    '    uint64 tmp_0;',
    '    x8 = foo();',
    '    tmp_0 = x8;',
    '    if (tmp_0 < 2) {',
    '        return 0;',
    '    }',
    '    return tmp_0 + 1;',
  ], 2, ['x8']);
  assert.ok(res);
  assert.deepEqual(res.added, []);
  assert.deepEqual(liveCodes(recs), [
    'uint64 x8 = 0;',
    'uint64 tmp_0;',
    'x8 = foo();',
    'if (x8 < 2) {',
    'return 0;',
    '}',
    'return x8 + 1;',
  ]);
});

// ============================================================================
// Negative cases: MUST NOT rewrite or MUST bail
// ============================================================================

test('never splits or coalesces a variable whose address is taken in the body', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    x0 = 1;',
    '    take_ptr(&x0);',
    '    x0 = 2;',
    '    return x0;',
  ], 1, ['x0']);
  assert.equal(res, null);
  assert.deepEqual(liveCodes(recs), [
    'uint64 x0 = 0;',
    'x0 = 1;',
    'take_ptr(&x0);',
    'x0 = 2;',
    'return x0;',
  ]);
});

test('never splits a variable whose address is taken on the RHS of its own assignment', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    x0 = take_ptr(&x0);',
    '    use1(x0);',
    '    x0 = 2;',
    '    return x0;',
  ], 1, ['x0']);
  assert.equal(res, null);
  assert.deepEqual(liveCodes(recs), [
    'uint64 x0 = 0;',
    'x0 = take_ptr(&x0);',
    'use1(x0);',
    'x0 = 2;',
    'return x0;',
  ]);
});

test('never splits a variable whose address is taken in a declaration initializer', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    uint64 *p = &x0;',
    '    x0 = 1;',
    '    use(p);',
    '    x0 = 2;',
    '    return x0;',
  ], 2, ['x0']);
  assert.equal(res, null);
  assert.deepEqual(liveCodes(recs), [
    'uint64 x0 = 0;',
    'uint64 *p = &x0;',
    'x0 = 1;',
    'use(p);',
    'x0 = 2;',
    'return x0;',
  ]);
});

test('never coalesces copy when source is modified before destination is read in a loop', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = a1;',
    '    uint64 x8 = 0;',
    '    do {',
    '        x8 = x0;',
    '        x0 = x0 - 1;',
    '        use(x0);',
    '    } while (x8 > 2);',
    '    return x0;',
  ], 2, ['x0', 'x8']);
  assert.ok(res);
  // x8 = x0 MUST survive because x0 changes before `while (x8 > 2)` reads x8
  assert.ok(liveCodes(recs).includes('x8 = x0;'), liveCodes(recs).join('\n'));
});

test('never coalesces loop-carried conditional copy whose source is overwritten every iteration', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    uint64 x8 = 0;',
    '    do {',
    '        x0 = next_val();',
    '        if (save) {',
    '            x8 = x0;',
    '        }',
    '        use(x8);',
    '    } while (cond);',
  ], 2, ['x0', 'x8']);
  assert.ok(res);
  assert.ok(liveCodes(recs).includes('x8 = x0;'), liveCodes(recs).join('\n'));
});

test('never coalesces copies with mismatched declared types', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    uint32_t w8 = 0;',
    '    x0 = foo64();',
    '    w8 = x0;',
    '    return w8;',
  ], 2, ['x0', 'w8']);
  assert.ok(res);
  assert.ok(liveCodes(recs).includes('w8 = x0;'));
});

test('never coalesces (uint32_t)(src) when source can hold >32-bit value', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    uint64 x8 = 0;',
    '    x0 = foo64();',
    '    x8 = (uint32_t)(x0);',
    '    return x8;',
  ], 2, ['x0', 'x8']);
  assert.ok(res);
  assert.ok(liveCodes(recs).includes('x8 = (uint32_t)(x0);'));
});

test('never coalesces a written web into an entry-live parameter web', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = a1;',
    '    uint64 x1 = 0;',
    '    x1 = x0;',
    '    x1 = *(uint64 *)(x1 + 8);',
    '    return x1;',
  ], 2, ['x0', 'x1']);
  assert.ok(res);
  assert.ok(liveCodes(recs).includes('x1 = x0;'));
});

test('splits a general call result away from an entry-live parameter web', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = a1;',
    '    x0 = open_it(x0);',
    '    return x0;',
  ], 1, ['x0']);
  assert.ok(res);
  assert.deepEqual(res.added, [{ base: 'x0', name: 'x0_2' }]);
  assert.deepEqual(liveCodes(recs), [
    'uint64 x0 = a1;',
    'x0_2 = open_it(x0);',
    'return x0_2;',
  ]);
});

test('bails cleanly on switch, for, unknown goto target, and duplicate labels', () => {
  const cases = [
    ['    uint64 x0 = 0;', '    switch (x0) {', '    }'],
    ['    uint64 x0 = 0;', '    for (x0 = 0; x0 < 10; ++x0) {', '    }'],
    ['    uint64 x0 = 0;', '    goto MISSING;'],
    ['    uint64 x0 = 0;', 'L1:', '    x0 = 1;', 'L1:', '    x0 = 2;'],
  ];
  for (const lines of cases) {
    const before = lines.map((l) => l.trim());
    const { res, recs } = runSplit(lines, 1, ['x0']);
    assert.equal(res, null);
    assert.deepEqual(liveCodes(recs), before);
  }
});

test('end-to-end idaStyleText preserves register comments and pointer parameter typing', () => {
  const src = `typedef unsigned long long uint64;
typedef unsigned int uint32_t;
void call_field(uint64 a1)
{
    uint64 x0 = a1;
    uint64 x1 = 0;
    x1 = x0;
    x0 = *(uint32_t *)(uintptr_t)x0;
    x1 = *(uint64 *)((uintptr_t)x1 + 8);
    ((void (*)(uint64, uint64))x1)(x0, x1);
}`;
  const { code } = idaStyleText(src, { hideCompilePrelude: true });
  assert.match(code, /void call_field\(_DWORD \*a1\)/, code);
  assert.match(code, /\/\/ x0/, code);
  assert.match(code, /\/\/ x1/, code);
});
