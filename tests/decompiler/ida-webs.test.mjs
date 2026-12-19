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
  assert.match(code, /\/\/[^\n]*\bx0\b/, code);
  assert.match(code, /\/\/[^\n]*\bx1\b/, code);
});

// ============================================================================
// Wave 2 L5: expanded safe copy coalescing, jump-table switch, and performance
// ============================================================================

test('coalesces non-candidate local copies even when candidates set is empty', () => {
  const { res, recs } = runSplit([
    '    unsigned int v1;',
    '    unsigned int v2;',
    '    if (a > 0) {',
    '        v1 = 1;',
    '        v2 = v1;',
    '    } else {',
    '        v2 = 2;',
    '    }',
    '    return v2;',
  ], 2, []);
  assert.ok(res);
  assert.deepEqual(res.added, []);
  assert.ok(!liveCodes(recs).includes('v2 = v1;'), liveCodes(recs).join('\n'));
});

test('coalesces (uint32_t)(src) when destination is single-def and all uses are 32-bit cast', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = a;',
    '    uint64 x1 = b;',
    '    uint64 x2 = 0;',
    '    x2 = (uint32_t)(x0);',
    '    if ((uint32_t)x1 == 0) {',
    '        return (int32_t)x1;',
    '    }',
    '    return (int32_t)x2 / (int32_t)x1;',
  ], 3, ['x0', 'x1', 'x2']);
  assert.ok(res);
  assert.ok(!liveCodes(recs).includes('x2 = (uint32_t)(x0);'), liveCodes(recs).join('\n'));
  assert.ok(liveCodes(recs).includes('return (int32_t)x0 / (int32_t)x1;'), liveCodes(recs).join('\n'));
});

test('coalesces zero-extending u32->u64 single-def copy when all uses are u32-safe, and rejects 64-bit arithmetic', () => {
  const safe = runSplit([
    '    uint32_t local_sp_c = 0;',
    '    uint64 x8 = 0;',
    '    local_sp_c = foo();',
    '    x8 = local_sp_c;',
    '    if (((x8 >> 31) & 1) == 0) {',
    '        return (int32_t)x8;',
    '    }',
    '    return 0;',
  ], 2, ['local_sp_c', 'x8']);
  assert.ok(safe.res);
  assert.ok(!liveCodes(safe.recs).includes('x8 = local_sp_c;'), liveCodes(safe.recs).join('\n'));

  const unsafe = runSplit([
    '    uint32_t local_sp_c = 0;',
    '    uint64 x8 = 0;',
    '    local_sp_c = foo();',
    '    x8 = local_sp_c;',
    '    return x8 + 1;',
  ], 2, ['local_sp_c', 'x8']);
  assert.ok(unsafe.res);
  assert.ok(liveCodes(unsafe.recs).includes('x8 = local_sp_c;'), liveCodes(unsafe.recs).join('\n'));
});

test('coalesces truncating u64->u32 single-def copy only when all uses are <=32-bit cast', () => {
  const safe = runSplit([
    '    uint64 x0 = a;',
    '    uint32_t local_sp_c = 0;',
    '    local_sp_c = (uint32_t)x0;',
    '    if ((int32_t)local_sp_c > 0) {',
    '        return (uint32_t)local_sp_c;',
    '    }',
    '    return 0;',
  ], 2, ['x0', 'local_sp_c']);
  assert.ok(safe.res);
  assert.ok(!liveCodes(safe.recs).includes('local_sp_c = (uint32_t)x0;'), liveCodes(safe.recs).join('\n'));
});

test('JS display keeps narrow parameter assignments under wider use casts', () => {
  const show = (type, rhs, expr) => {
    const recs = makeRecs([
      '    ' + type + ' v1;', '    v1 = ' + rhs + ';', '    return ' + expr + ';',
    ], 1);
    splitWebs(recs, {
      candidates: new Set(), bodyIndent: 1, nameTaken: () => false,
      isDecl: (r) => r.kind === 'decl', _engine: 'js',
    });
    return liveCodes(recs).slice(1);
  };
  for (const rhs of ['a1', '(uint32_t)a1']) {
    // a1 = 256 must become zero before the use's 16-bit conversion.
    assert.deepEqual(show('uint8_t', rhs, '(uint16_t)v1'), ['v1 = ' + rhs + ';', 'return (uint16_t)v1;']);
    assert.deepEqual(show('int8_t', rhs, '(int16_t)(v1)'), ['v1 = ' + rhs + ';', 'return (int16_t)(v1);']);
    assert.deepEqual(show('uint16_t', rhs, '(uint32_t)v1 + a2'), ['v1 = ' + rhs + ';', 'return (uint32_t)v1 + a2;']);
    // Where the use itself already narrows sufficiently, keep folding.
    assert.deepEqual(show('uint16_t', rhs, '(uint8_t)v1'), ['return (uint8_t)a1;']);
    assert.deepEqual(show('int16_t', rhs, '(uint16_t)v1'), ['return (uint16_t)a1;']);
  }
  assert.deepEqual(show('uint32_t', 'a1', '(uint64_t)v1'), ['v1 = a1;', 'return (uint64_t)v1;']);
});

test('folds read-only parameter copy with explicit cast uses when no calls or stores exist', () => {
  const safe = runSplit([
    '    uint32 v1;',
    '    uint32 v2;',
    '    v2 = (uint32)b;',
    '    if ((int32_t)v2 <= 0) {',
    '        v1 = 1;',
    '    } else {',
    '        v1 = 2;',
    '    }',
    '    return v1;',
  ], 2, []);
  assert.ok(safe.res);
  assert.ok(!liveCodes(safe.recs).includes('v2 = (uint32)b;'), liveCodes(safe.recs).join('\n'));
  assert.ok(liveCodes(safe.recs).includes('if ((int32_t)b <= 0) {'), liveCodes(safe.recs).join('\n'));

  const withCall = runSplit([
    '    uint32 v2;',
    '    v2 = (uint32)g;',
    '    mutate_global();',
    '    return (int32_t)v2;',
  ], 1, []);
  assert.ok(withCall.res);
  assert.ok(liveCodes(withCall.recs).includes('v2 = (uint32)g;'), liveCodes(withCall.recs).join('\n'));
});

test('supports jump-table switch CFGs and coalesces copies across labels', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    uint64 x8 = 0;',
    '    x0 = get_tag();',
    '    x8 = x0;',
    '    switch ((uint64_t)x8) {',
    '        case 0: goto L0;',
    '        case 1: goto L1;',
    '        default: return 0;',
    '    }',
    'L0:',
    '    return 10;',
    'L1:',
    '    return 20;',
  ], 2, ['x0', 'x8']);
  assert.ok(res);
  assert.ok(!liveCodes(recs).includes('x8 = x0;'), liveCodes(recs).join('\n'));
});

test('merges 0-use dead defs of the same variable without spawning extra declarations', () => {
  const { res } = runSplit([
    '    uint64 x0 = 0;',
    '    x0 = log_a();',
    '    x0 = log_b();',
    '    x0 = log_c();',
    '    return;',
  ], 1, ['x0']);
  assert.ok(res);
  assert.deepEqual(res.added, []);
});

test('handles large 600-line CFG with >32 definitions cleanly and quickly via bitsets', () => {
  const lines = [
    '    uint64 x0 = 0;',
    '    uint64 x1 = 0;',
    '    uint64 x2 = 0;',
  ];
  for (let i = 0; i < 150; i++) {
    lines.push(`    x0 = step_${i}();`);
    lines.push('    x1 = x0;');
    lines.push('    x2 = x1;');
    lines.push('    sink(x2);');
  }
  lines.push('    return x2;');
  const t0 = performance.now();
  const { res, recs } = runSplit(lines, 3, ['x0', 'x1', 'x2']);
  const elapsed = performance.now() - t0;
  assert.ok(res, 'must not bail on >32 defs');
  assert.ok(!liveCodes(recs).includes('x1 = x0;'), 'must coalesce copies in large CFG');
  assert.ok(!liveCodes(recs).includes('x2 = x1;'), 'must coalesce chained copies in large CFG');
  assert.ok(elapsed < 500, `expected <500ms on 600-line CFG, got ${elapsed.toFixed(1)}ms`);
});

// ============================================================================
// Wave 3 L5: copy-web coalescing (dead self-updates, param stepping, one-line blocks, u32 ring uses, self-assign cleanup)
// ============================================================================

test('W3-L5: dead self-update does not create false interference with live copy', () => {
  const { res, recs } = runSplit([
    '    uint32_t local_sp_8 = 0;',
    '    uint64 x8 = 0;',
    '    uint64 v9000 = 0;',
    '    local_sp_8 = 0;',
    '    while (1) {',
    '        x8 = local_sp_8;',
    '        v9000 = x8;',
    '        x8 = (uint32_t)(x8 - 5);',
    '        if ((int32_t)v9000 >= 5) {',
    '            break;',
    '        }',
    '        local_sp_8 = (uint32_t)(local_sp_8 + 1);',
    '    }',
    '    return local_sp_8;',
  ], 3, ['local_sp_8', 'x8']);
  assert.ok(res);
  const codes = liveCodes(recs);
  assert.ok(!codes.includes('v9000 = x8;'), codes.join('\n'));
  assert.ok(!codes.includes('x8 = local_sp_8;'), codes.join('\n'));
});

test('W3-L5: coalesces parameter-initialized copy with pure in-place stepping when parameter does not interfere', () => {
  const safe = runSplit([
    '    uint64 x0 = a1;',
    '    uint64 x21 = 0;',
    '    uint64 x8 = 0;',
    '    x21 = x0;',
    '    do {',
    '        x8 = *(uint32_t *)(uintptr_t)x21;',
    '        x21 = x21 + 4;',
    '    } while (x8 != 0);',
    '    return x8;',
  ], 3, ['x0', 'x21', 'x8']);
  assert.ok(safe.res);
  assert.ok(!liveCodes(safe.recs).includes('x21 = x0;'), liveCodes(safe.recs).join('\n'));

  // Negative: when x0 is still read after x21 is stepped, they interfere and MUST NOT coalesce
  const interfering = runSplit([
    '    uint64 x0 = a1;',
    '    uint64 x21 = 0;',
    '    x21 = x0;',
    '    x21 = x21 + 4;',
    '    return x0 + x21;',
  ], 2, ['x0', 'x21']);
  assert.ok(interfering.res);
  assert.ok(liveCodes(interfering.recs).includes('x21 = x0;'), liveCodes(interfering.recs).join('\n'));
});

test('W3-L5: tracks one-line flag/SIMD block definitions and coalesces subsequent copies', () => {
  const { res, recs } = runSplit([
    '    uint64 x1 = 0;',
    '    uint64 x8 = 0;',
    '    uint64 x9 = 0;',
    '    x8 = foo();',
    '    x9 = bar();',
    '    { uint64_t __ca = x8, __cb = x9; uint64_t __cr = __ca + __cb; x1 = __cr; }',
    '    x8 = x1;',
    '    return x8;',
  ], 3, ['x1', 'x8', 'x9']);
  assert.ok(res);
  const codes = liveCodes(recs);
  assert.ok(!codes.includes('x8 = x1;'), codes.join('\n'));
  assert.ok(codes.some((c) => c.includes('x1 = __cr;')), codes.join('\n'));
});

test('W3-L5: coalesces u64<-u32 and provably-u32 u32<-u64 copies in ring-wrapped (uint32_t) arithmetic, rejects >=32 shift', () => {
  const safe = runSplit([
    '    uint32_t local_sp_10 = 0;',
    '    uint64 x8 = 0;',
    '    uint64 x9 = 0;',
    '    x8 = (uint32_t)(a + 1);',
    '    local_sp_10 = (uint32_t)x8;',
    '    x9 = local_sp_10;',
    '    x8 = (uint32_t)(x9 << 1);',
    '    return (int32_t)x8;',
  ], 3, ['local_sp_10', 'x8', 'x9']);
  assert.ok(safe.res);
  const codes = liveCodes(safe.recs);
  assert.ok(!codes.includes('local_sp_10 = (uint32_t)x8;'), codes.join('\n'));
  assert.ok(!codes.includes('x9 = local_sp_10;'), codes.join('\n'));

  const unsafeShift = runSplit([
    '    uint32_t local_sp_10 = 0;',
    '    uint64 x9 = 0;',
    '    uint64 x8 = 0;',
    '    local_sp_10 = foo();',
    '    x9 = local_sp_10;',
    '    x8 = (uint32_t)(x9 << 32);',
    '    return x8;',
  ], 3, ['local_sp_10', 'x9', 'x8']);
  assert.ok(unsafeShift.res);
  assert.ok(liveCodes(unsafeShift.recs).includes('x9 = local_sp_10;'), liveCodes(unsafeShift.recs).join('\n'));
});

test('W3-L5: folds read-only synthetic parameter a1 copy even when calls exist', () => {
  const { res, recs } = runSplit([
    '    uint32 v2;',
    '    v2 = (uint32)a1;',
    '    side_effect();',
    '    return (int32_t)v2;',
  ], 1, []);
  assert.ok(res);
  const codes = liveCodes(recs);
  assert.ok(!codes.includes('v2 = (uint32)a1;'), codes.join('\n'));
  assert.ok(codes.includes('return (int32_t)a1;'), codes.join('\n'));
});

test('W3-L5: removes redundant self-assignments while preserving truncating self-casts', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    uint64 x8 = 0;',
    '    x0 = foo64();',
    '    x0 = x0;',
    '    x0 = (uint32_t)x0;',
    '    x8 = (uint32_t)(a + 1);',
    '    x8 = (uint32_t)x8;',
    '    return x0 + x8;',
  ], 2, ['x0', 'x8']);
  assert.ok(res);
  const codes = liveCodes(recs);
  assert.ok(!codes.includes('x0 = x0;'), codes.join('\n'));
  assert.ok(!codes.includes('x8 = (uint32_t)x8;'), codes.join('\n'));
  assert.ok(codes.includes('x0 = (uint32_t)x0;'), codes.join('\n'));
});

// ============================================================================
// Wave 4 L5: tighter sound coalescing, dead self-updates, case return/break, wHasHighBits regression
// ============================================================================

test('W4-L5 regression: copyLow32Only chain propagates wHasHighBits so 64-bit param upper bits never leak into 64-bit arithmetic', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = a1;',
    '    uint64 x8 = 0;',
    '    uint64 x9 = 0;',
    '    x8 = (uint32_t)(x0);',
    '    x9 = (uint32_t)(x8);',
    '    return x9 + 1;',
  ], 3, ['x0', 'x8', 'x9']);
  assert.ok(res);
  const codes = liveCodes(recs);
  // x8 = (uint32_t)(x0) may coalesce into x0, but x9 = (uint32_t)(x0) MUST survive
  assert.ok(
    codes.some((c) => /^x9 = \(uint32_t\)\((?:x0|x8)\);$/.test(c)),
    `expected truncating copy before 64-bit arithmetic, got:
${codes.join('\n')}`,
  );
  assert.ok(!codes.includes('return x0 + 1;'), `upper 32 bits leaked into return x0 + 1:
${codes.join('\n')}`);

  // Also verify multi-def low32Only copy from entry param is never coalesced into entry param
  const multiDef = runSplit([
    '    uint64 x0 = a1;',
    '    uint64 x8 = 0;',
    '    x8 = (uint32_t)(x0);',
    '    x8 = (uint32_t)(x8 + 1);',
    '    return x8 + 1;',
  ], 2, ['x0', 'x8']);
  assert.ok(multiDef.res);
  const mCodes = liveCodes(multiDef.recs);
  assert.ok(mCodes.includes('x8 = (uint32_t)(x0);'), mCodes.join('\n'));
});

test('W4-L5: supports jump-table switch with case return and case break', () => {
  const { res, recs } = runSplit([
    '    uint64 x0 = 0;',
    '    uint64 x8 = 0;',
    '    x0 = get_tag();',
    '    x8 = x0;',
    '    switch ((uint64_t)x8) {',
    '        case 0: return 10;',
    '        case 1: break;',
    '        case 2: goto L2;',
    '        default: return 0;',
    '    }',
    '    return 1;',
    'L2:',
    '    return 20;',
  ], 2, ['x0', 'x8']);
  assert.ok(res);
  assert.ok(!liveCodes(recs).includes('x8 = x0;'), liveCodes(recs).join('\n'));
});

test('W4-L5: eliminates dead pure self-updates (x8 -= 3) while preserving trapping/side-effecting dead updates', () => {
  const safe = runSplit([
    '    uint32_t local_sp_4 = 0;',
    '    uint64 x8 = 0;',
    '    uint64 v9000 = 0;',
    '    local_sp_4 = 0;',
    '    while (1) {',
    '        x8 = local_sp_4;',
    '        v9000 = x8;',
    '        x8 -= 3;',
    '        if ((int32_t)v9000 >= 3) {',
    '            break;',
    '        }',
    '        local_sp_4 = (uint32_t)(local_sp_4 + 1);',
    '    }',
    '    return local_sp_4;',
  ], 3, ['local_sp_4', 'x8']);
  assert.ok(safe.res);
  const sCodes = liveCodes(safe.recs);
  assert.ok(!sCodes.includes('x8 -= 3;'), sCodes.join('\n'));
  assert.ok(!sCodes.includes('v9000 = x8;'), sCodes.join('\n'));
  assert.ok(!sCodes.includes('x8 = local_sp_4;'), sCodes.join('\n'));

  // Negative: /= could trap on divide-by-zero, and calls have side effects — MUST survive
  const unsafe = runSplit([
    '    uint64 x8 = 0;',
    '    x8 = get_val();',
    '    x8 /= y;',
    '    x8 = side_effect(x8);',
    '    return 0;',
  ], 1, ['x8']);
  assert.ok(unsafe.res);
  const uCodes = liveCodes(unsafe.recs);
  assert.ok(uCodes.some((c) => c.includes('/= y;')), uCodes.join('\n'));
  assert.ok(uCodes.some((c) => c.includes('side_effect(')), uCodes.join('\n'));
});

test('W4-L5: coalesces cast-wrapped pointer parameter copy with pure self-stepping', () => {
  const safe = runSplit([
    '    uint64 x0 = ((uint64)(uintptr_t)arr);',
    '    uint64 x21 = 0;',
    '    uint64 x8 = 0;',
    '    x21 = x0;',
    '    do {',
    '        x8 = *(uint32_t *)(uintptr_t)x21;',
    '        x21 = x21 + 4;',
    '    } while (x8 != 0);',
    '    return x8;',
  ], 3, ['x0', 'x21', 'x8']);
  assert.ok(safe.res);
  assert.ok(!liveCodes(safe.recs).includes('x21 = x0;'), liveCodes(safe.recs).join('\n'));

  // Negative: deref-based update is not a pure self-step — MUST NOT coalesce into entry param
  const unsafe = runSplit([
    '    uint64 x0 = ((uint64)(uintptr_t)arr);',
    '    uint64 x21 = 0;',
    '    x21 = x0;',
    '    x21 = *(uint64 *)(x21 + 8);',
    '    return x21;',
  ], 2, ['x0', 'x21']);
  assert.ok(unsafe.res);
  assert.ok(liveCodes(unsafe.recs).includes('x21 = x0;'), liveCodes(unsafe.recs).join('\n'));
});

test('W4-L5: coalesces (uint32_t) copy from u32 local and nested-paren u32 load', () => {
  const { res, recs } = runSplit([
    '    uint32_t local_sp_10 = 0;',
    '    uint64 x8 = 0;',
    '    uint64 x9 = 0;',
    '    local_sp_10 = foo();',
    '    x8 = (uint32_t)local_sp_10;',
    '    x9 = *(uint32_t *)((uintptr_t)(p) + 8);',
    '    x9 = (uint32_t)(x9);',
    '    return (int32_t)x8 + (int32_t)x9;',
  ], 3, ['local_sp_10', 'x8', 'x9']);
  assert.ok(res);
  const codes = liveCodes(recs);
  assert.ok(!codes.includes('x8 = (uint32_t)local_sp_10;'), codes.join('\n'));
  assert.ok(!codes.includes('x9 = (uint32_t)(x9);'), codes.join('\n'));
});

test('W4-L5: folds read-only arg0 copy in ring-wrapped (uint32_t) arithmetic even with calls', () => {
  const { res, recs } = runSplit([
    '    uint32 v2;',
    '    uint64 x8 = 0;',
    '    v2 = (uint32)arg0;',
    '    side_effect();',
    '    x8 = (uint32_t)(v2 + 1);',
    '    return (int32_t)x8;',
  ], 2, ['x8']);
  assert.ok(res);
  const codes = liveCodes(recs);
  assert.ok(!codes.includes('v2 = (uint32)arg0;'), codes.join('\n'));
  assert.ok(codes.includes('x8 = (uint32_t)(arg0 + 1);'), codes.join('\n'));
});

// ============================================================================
// Wave 5 L5: O0 stack_buf decl handling, multi-def u32/u64 RMW coalescing,
//            roundMerged interference soundness, low-32 bitmasks, wHasHighBits
// ============================================================================

test('W5-L5: top-of-body array declaration not in isDecl does not abort splitWebs', () => {
  const lines = [
    '    uint32_t stack_buf[32] = {0};',
    '    uint64 x8 = 0;',
    '    uint64 x9 = 0;',
    '    x8 = foo();',
    '    x9 = x8;',
    '    stack_buf[0] = (uint32_t)x9;',
    '    return stack_buf[0];',
  ];
  const recs = makeRecs(lines, 3);
  // Simulate promoteStackSlots inserting stack_buf[32] at index 0 without adding it to declRecs
  recs[0].kind = 'stmt';
  const taken = new Set(['x8', 'x9']);
  const res = splitWebs(recs, {
    candidates: new Set(['x8', 'x9']),
    bodyIndent: 1,
    nameTaken: (n) => taken.has(n),
    isDecl: (r) => r.kind === 'decl',
  });
  assert.ok(res, 'splitWebs must not bail when stack_buf[32] precedes scalar decls');
  const codes = liveCodes(recs);
  assert.ok(!codes.includes('x9 = x8;'), codes.join('\n'));
  assert.ok(codes.includes('stack_buf[0] = (uint32_t)x8;'), codes.join('\n'));
});

test('W5-L5: coalesces multi-def u64<-u32 read-modify-write chain and keeps u32 owner', () => {
  const { res, recs } = runSplit([
    '    uint32_t local_sp_8 = 0;',
    '    uint64 x8 = 0;',
    '    local_sp_8 = 0;',
    '    while (local_sp_8 < 10) {',
    '        use((int32_t)local_sp_8);',
    '        x8 = local_sp_8;',
    '        x8 = (uint32_t)(x8 + 1);',
    '        local_sp_8 = (uint32_t)x8;',
    '    }',
    '    return (int32_t)local_sp_8;',
  ], 2, ['local_sp_8', 'x8']);
  assert.ok(res);
  const codes = liveCodes(recs);
  assert.ok(!codes.includes('x8 = local_sp_8;'), codes.join('\n'));
  assert.ok(!codes.includes('local_sp_8 = (uint32_t)x8;'), codes.join('\n'));
  assert.ok(codes.includes('local_sp_8 = (uint32_t)(local_sp_8 + 1);'), codes.join('\n'));
});

test('W5-L5: coalesces provably-u32 u32<-u64 into multi-def u32 slot without widening', () => {
  const safe = runSplit([
    '    uint32_t local_sp_4 = 0;',
    '    uint64 x8 = 0;',
    '    if (cond) {',
    '        local_sp_4 = 0;',
    '    } else {',
    '        x8 = 1;',
    '        local_sp_4 = (uint32_t)x8;',
    '    }',
    '    return (int32_t)local_sp_4;',
  ], 2, ['local_sp_4', 'x8']);
  assert.ok(safe.res);
  const sCodes = liveCodes(safe.recs);
  assert.ok(!sCodes.includes('local_sp_4 = (uint32_t)x8;'), sCodes.join('\n'));
  assert.ok(sCodes.includes('local_sp_4 = 1;'), sCodes.join('\n'));

  // Negative: when x8 is 64-bit (not provably u32), MUST NOT coalesce into multi-def u32 slot
  const unsafe = runSplit([
    '    uint32_t local_sp_4 = 0;',
    '    uint64 x8 = 0;',
    '    if (cond) {',
    '        local_sp_4 = 0;',
    '    } else {',
    '        x8 = foo64();',
    '        use64(x8 + 1);',
    '        local_sp_4 = (uint32_t)x8;',
    '    }',
    '    return (int32_t)local_sp_4;',
  ], 2, ['local_sp_4', 'x8']);
  assert.ok(unsafe.res);
  assert.ok(liveCodes(unsafe.recs).includes('local_sp_4 = (uint32_t)x8;'), liveCodes(unsafe.recs).join('\n'));
});

test('W5-L5 regression: roundMerged prevents stale liveOut from coalescing interfering sibling copy', () => {
  const { res, recs } = runSplit([
    '    uint32_t local_sp_1c = 0;',
    '    uint64 x8 = 0;',
    '    uint64 x9 = 0;',
    '    local_sp_1c = get_n();',
    '    x8 = local_sp_1c;',
    '    x9 = local_sp_1c;',
    '    x8 = (uint32_t)(x8 << 1);',
    '    return (uint32_t)(x8 + x9 + 1);',
  ], 3, ['local_sp_1c', 'x8', 'x9']);
  assert.ok(res);
  const codes = liveCodes(recs);
  // Must NEVER produce `local_sp_1c = (uint32_t)(local_sp_1c << 1); return (uint32_t)(local_sp_1c + local_sp_1c + 1);`
  assert.ok(
    !codes.some((c) => /return \(uint32_t\)\((local_sp_1c|x8|x9) \+ \1 \+ 1\);/.test(c)),
    `interfering copies coalesced into same var:\n${codes.join('\n')}`,
  );
});

test('W5-L5: low-32 masked uses allow coalescing while preserving wHasHighBits on chains', () => {
  const safe = runSplit([
    '    uint64 x0 = a1;',
    '    uint32_t local_sp_8 = 0;',
    '    local_sp_8 = (uint32_t)x0;',
    '    if ((local_sp_8 & 1) != 0) {',
    '        return (int32_t)local_sp_8;',
    '    }',
    '    return ((local_sp_8 >> 31) & 1);',
  ], 2, ['x0', 'local_sp_8']);
  assert.ok(safe.res);
  assert.ok(!liveCodes(safe.recs).includes('local_sp_8 = (uint32_t)x0;'), liveCodes(safe.recs).join('\n'));

  // Negative: ((v >> 31) & 3) reads bit 32, so truncating copy MUST survive
  const readsBit32 = runSplit([
    '    uint64 x0 = a1;',
    '    uint32_t local_sp_8 = 0;',
    '    local_sp_8 = (uint32_t)x0;',
    '    return ((local_sp_8 >> 31) & 3);',
  ], 2, ['x0', 'local_sp_8']);
  assert.ok(readsBit32.res);
  assert.ok(liveCodes(readsBit32.recs).includes('local_sp_8 = (uint32_t)x0;'), liveCodes(readsBit32.recs).join('\n'));

  // Negative (heap_calloc invariant): u32<-u64 into x0 sets wHasHighBits so subsequent copyLow32Only never widens into 64-bit arithmetic
  const chain = runSplit([
    '    uint64 x0 = a1;',
    '    uint32_t local_sp_8 = 0;',
    '    uint64 x9 = 0;',
    '    local_sp_8 = (uint32_t)x0;',
    '    x9 = (uint32_t)local_sp_8;',
    '    return x9 * 8;',
  ], 3, ['x0', 'local_sp_8', 'x9']);
  assert.ok(chain.res);
  const cCodes = liveCodes(chain.recs);
  assert.ok(!cCodes.includes('return x0 * 8;'), `wHasHighBits leaked upper bits into x0 * 8:\n${cCodes.join('\n')}`);
});

// ============================================================================
// Wave 6 L5: for-loop CFGs, indented labels, C++ scoped decls,
//            named-param copy forwarding, narrow-u32 defIsU32, worklist RD/liveness
// ============================================================================

test('W6-L5: supports for-loop CFGs and coalesces non-interfering copies across nested for loops', () => {
  const { res, recs } = runSplit([
    '    unsigned int v1;',
    '    unsigned int v2 = 0;',
    '    int v3;',
    '    int v4;',
    '    v2 = 0;',
    '    for (v3 = 0; v3 < m; ++v3) {',
    '        v1 = v2;',
    '        for (v4 = 0; v4 < n; ++v4) {',
    '            ++v1;',
    '        }',
    '        v2 = v1;',
    '    }',
    '    return v2;',
  ], 4, []);
  assert.ok(res);
  const codes = liveCodes(recs);
  assert.ok(!codes.includes('v1 = v2;'), codes.join('\n'));
  assert.ok(!codes.includes('v2 = v1;'), codes.join('\n'));

  // Negative: for-loop without back-edge where init overwrites loopVar before cond reads copy MUST NOT coalesce
  const noBackEdge = runSplit([
    '    int x = 0;',
    '    int v2 = 0;',
    '    v2 = get_limit();',
    '    x = v2;',
    '    for (v2 = 0; v2 < x; ++v2) {',
    '        return 1;',
    '    }',
    '    return 0;',
  ], 2, []);
  assert.ok(noBackEdge.res);
  assert.ok(liveCodes(noBackEdge.recs).includes('x = v2;'), liveCodes(noBackEdge.recs).join('\n'));
});

test('W6-L5: supports indented labels inside blocks and C++ scoped static declarations', () => {
  const { res, recs } = runSplit([
    '    uint64 LifecycleClass::instance_count;',
    '    uint64 phi_1;',
    '    uint64 phi_2;',
    '    if (cond) {',
    '        phi_2 = 10;',
    '    loc_1:',
    '        use(phi_2);',
    '        phi_1 = phi_2;',
    '    } else {',
    '        phi_1 = 20;',
    '    }',
    '    if (phi_1 > 0) {',
    '        phi_2 = phi_1;',
    '        goto loc_1;',
    '    }',
    '    return phi_1;',
  ], 3, []);
  assert.ok(res);
  const codes = liveCodes(recs);
  assert.ok(!codes.includes('phi_1 = phi_2;'), codes.join('\n'));
  assert.ok(!codes.includes('phi_2 = phi_1;'), codes.join('\n'));
});

test('W6-L5: forwards read-only named-parameter copies into narrower/opposite-sign locals without widening u32->u64', () => {
  const safe = runSplit([
    '    uint32_t local_sp_c = 0;',
    '    uint8_t local_sp_f = 0;',
    '    uint64 x0 = x;',
    '    uint64 x1 = c;',
    '    local_sp_c = (uint32_t)x0;',
    '    local_sp_f = (uint8_t)x1;',
    '    if ((int32_t)local_sp_c > 0) {',
    '        local_sp_c = (uint32_t)(local_sp_c << 1);',
    '    }',
    '    return (int32_t)local_sp_c + local_sp_f;',
  ], 4, ['local_sp_c', 'local_sp_f', 'x0', 'x1']);
  assert.ok(safe.res);
  const sCodes = liveCodes(safe.recs);
  assert.ok(sCodes.includes('local_sp_c = x;'), sCodes.join('\n'));
  assert.ok(sCodes.includes('local_sp_f = (uint8_t)c;'), sCodes.join('\n'));
  assert.ok(safe.res.noEntry.has('x0'));
  assert.ok(safe.res.noEntry.has('x1'));

  // Negative: u32 -> u64 MUST NOT forward signed int param directly (would sign-extend instead of zero-extend)
  const widening = runSplit([
    '    uint32_t w0 = op;',
    '    uint64 x8 = 0;',
    '    x8 = w0;',
    '    return x8 + 1;',
  ], 2, ['w0', 'x8']);
  assert.ok(widening.res);
  assert.ok(liveCodes(widening.recs).includes('x8 = w0;'), liveCodes(widening.recs).join('\n'));
});

test('W6-L5: defIsU32 recognizes copies from uint32_t/uint8_t locals so redundant (uint32_t) self-cast is dropped', () => {
  const { res, recs } = runSplit([
    '    uint32_t local_sp_c = 0;',
    '    uint64 x8 = 0;',
    '    local_sp_c = foo();',
    '    x8 = local_sp_c;',
    '    x8 = (uint32_t)(x8);',
    '    return x8 + 1;',
  ], 2, ['local_sp_c', 'x8']);
  assert.ok(res);
  const codes = liveCodes(recs);
  assert.ok(!codes.includes('x8 = (uint32_t)(x8);'), codes.join('\n'));
  assert.ok(codes.includes('x8 = local_sp_c;'), codes.join('\n'));
});

// ============================================================================
// Wave 7 L5: O0 typed web propagation — early redundant self-copy elimination,
//            narrow-load web split, u32-preserving coalescing, ptr-param forwarding
// ============================================================================

test('W7-L5: early redundant (uint32_t) self-copy elimination unblocks u64<-u32 coalescing', () => {
  const { res, recs } = runSplit([
    '    uint32_t local_sp_c = 0;',
    '    uint64 x0 = a1;',
    '    uint64 x8 = 0;',
    '    local_sp_c = (uint32_t)x0;',
    '    x8 = local_sp_c;',
    '    x8 = (uint32_t)(x8);',
    '    if (!((int32_t)x8 <= 0)) {',
    '        local_sp_c = (uint32_t)(local_sp_c << 1);',
    '    }',
    '    return (int32_t)local_sp_c;',
  ], 3, ['local_sp_c', 'x0', 'x8']);
  assert.ok(res);
  const codes = liveCodes(recs);
  assert.ok(!codes.includes('x8 = (uint32_t)(x8);'), codes.join('\n'));
  assert.ok(!codes.includes('x8 = local_sp_c;'), codes.join('\n'));
  assert.ok(codes.includes('if (!((int32_t)local_sp_c <= 0)) {'), codes.join('\n'));
});

test('W7-L5: splits narrow-scalar deref load away from pointer web while keeping 64-bit pointer chasing intact', () => {
  const { res, recs } = runSplit([
    '    uint64 local_sp_8 = 0;',
    '    uint64 x0 = a1;',
    '    uint64 x8 = 0;',
    '    local_sp_8 = x0;',
    '    x8 = local_sp_8;',
    '    x8 = *(uint32_t *)(uintptr_t)x8;',
    '    return (int32_t)x8;',
  ], 3, ['local_sp_8', 'x0', 'x8']);
  assert.ok(res);
  const codes = liveCodes(recs);
  assert.ok(!codes.includes('local_sp_8 = x0;'), codes.join('\n'));
  assert.ok(!codes.includes('x8 = local_sp_8;'), codes.join('\n'));
  assert.ok(codes.includes('x8 = *(uint32_t *)(uintptr_t)x0;'), codes.join('\n'));
});

test('W7-L5: keeps narrower u32 owner on single-def u32<-u64 copy while preserving separate multi-def stack return slot', () => {
  const narrow = runSplit([
    '    uint32_t local_sp_10 = 0;',
    '    uint64 x8 = 0;',
    '    x8 = 5;',
    '    local_sp_10 = (uint32_t)x8;',
    '    return local_sp_10 + 1;',
  ], 2, ['local_sp_10', 'x8']);
  assert.ok(narrow.res);
  const nCodes = liveCodes(narrow.recs);
  assert.ok(!nCodes.includes('local_sp_10 = (uint32_t)x8;'), nCodes.join('\n'));
  assert.ok(nCodes.includes('local_sp_10 = 5;'), nCodes.join('\n'));

  // Multi-def stack return slot MUST NOT absorb another stack slot
  const retSlot = runSplit([
    '    uint32_t local_sp_8 = 0;',
    '    uint32_t local_sp_c = 0;',
    '    uint64 x8 = 0;',
    '    local_sp_8 = get_val();',
    '    if (flag) {',
    '        local_sp_c = 1;',
    '    } else {',
    '        x8 = local_sp_8;',
    '        local_sp_c = (uint32_t)x8;',
    '    }',
    '    return (int32_t)local_sp_c;',
  ], 3, ['local_sp_8', 'local_sp_c', 'x8']);
  assert.ok(retSlot.res);
  const rCodes = liveCodes(retSlot.recs);
  assert.ok(rCodes.some((c) => c.includes('local_sp_c =')), rCodes.join('\n'));
  assert.ok(rCodes.some((c) => c.includes('local_sp_8 = get_val();')), rCodes.join('\n'));
});

test('W7-L5: forwards read-only pointer-parameter init when safe & derefUses<=1, and preserves multi-deref or raw-arith uses', () => {
  // Safe: bare call arg + post-call web on x0 gets x0_2 so x0 decl initializer is not reused
  const safe = runSplit([
    '    uint64 x0 = ((uint64)(uintptr_t)s1);',
    '    uint64 x1 = ((uint64)(uintptr_t)s2);',
    '    x0 = strcmp(x0, x1);',
    '    return (int32_t)x0;',
  ], 2, ['x0', 'x1']);
  assert.ok(safe.res);
  const sCodes = liveCodes(safe.recs);
  assert.ok(sCodes.includes('x0_2 = strcmp(s1, s2);'), sCodes.join('\n'));
  assert.ok(safe.res.noEntry.has('x0'));
  assert.ok(safe.res.noEntry.has('x1'));

  // Negative 1: >=2 deref uses MUST NOT forward (avoids multiplying casts on void*/volatile int*)
  const multiDeref = runSplit([
    '    uint64 x0 = ((uint64)(uintptr_t)arg);',
    '    uint64 x8 = 0;',
    '    *(uint32_t *)((uintptr_t)(x0) + 8) = 0;',
    '    x8 = *(uint32_t *)(uintptr_t)x0;',
    '    return (int32_t)x8;',
  ], 2, ['x0', 'x8']);
  assert.ok(multiDeref.res);
  const mCodes = liveCodes(multiDeref.recs);
  assert.ok(mCodes.includes('x8 = *(uint32_t *)(uintptr_t)x0;'), mCodes.join('\n'));

  // Negative 2: raw byte arithmetic without (uintptr_t) MUST NOT forward (would scale by sizeof(*p))
  const rawArith = runSplit([
    '    uint64 x0 = ((uint64)(uintptr_t)arr);',
    '    return x0 + 4;',
  ], 1, ['x0']);
  assert.ok(rawArith.res);
  assert.ok(liveCodes(rawArith.recs).includes('return x0 + 4;'), liveCodes(rawArith.recs).join('\n'));
});
