import test from 'node:test';
import assert from 'node:assert/strict';
import { structureStateMachine, structureLoops } from '../../js/decompiler/ida-structure.js';

function recsFrom(lines) {
  return lines.map((line) => {
    if (!line.trim()) {
      return { src: null, indent: 0, code: '', lits: [], cmt: '', kind: 'blank', blank: true, removed: false };
    }
    const lead = line.match(/^ */)[0].length;
    return {
      src: null,
      indent: Math.floor(lead / 4),
      code: line.trim(),
      lits: [],
      cmt: '',
      kind: 'stmt',
      blank: false,
      removed: false,
    };
  });
}

function formatRecs(recs) {
  return recs.map((r) => (r.blank ? '' : '    '.repeat(r.indent) + r.code)).join('\n');
}

/* ── structureLoops: rewrite cases ─────────────────────────────────────── */

test('structureLoops converts init + while + step into a for loop', () => {
  const input = recsFrom([
    '    i = 0;',
    '    while (i < n) {',
    '        sum += a[i];',
    '        ++i;',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected rewrite');
  assert.equal(formatRecs(out), [
    '    for (i = 0; i < n; ++i) {',
    '        sum += a[i];',
    '    }',
  ].join('\n'));
});

test('structureLoops hoists init across commuting pure scalar init into for loop', () => {
  const input = recsFrom([
    '    i = 0;',
    '    sum = 0;',
    '    while (i < n) {',
    '        sum += a[i];',
    '        ++i;',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected rewrite');
  assert.equal(formatRecs(out), [
    '    sum = 0;',
    '    for (i = 0; i < n; ++i) {',
    '        sum += a[i];',
    '    }',
  ].join('\n'));
});

test('structureLoops converts while (1) with head break + step into for loop', () => {
  const input = recsFrom([
    '    i = 0;',
    '    while (1) {',
    '        if (i >= n) {',
    '            break;',
    '        }',
    '        work(i);',
    '        ++i;',
    '        continue;',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected rewrite');
  assert.equal(formatRecs(out), [
    '    for (i = 0; i < n; ++i) {',
    '        work(i);',
    '    }',
  ].join('\n'));
});

test('structureLoops converts while (1) with head break and no step into while (!c)', () => {
  const input = recsFrom([
    '    while (1) {',
    '        if (done != 0) {',
    '            break;',
    '        }',
    '        poll();',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected rewrite');
  assert.equal(formatRecs(out), [
    '    while (done == 0) {',
    '        poll();',
    '    }',
  ].join('\n'));
});

test('structureLoops converts while (1) with tail break and no continue into do-while', () => {
  const input = recsFrom([
    '    while (1) {',
    '        x = step(x);',
    '        if (x == 0) {',
    '            break;',
    '        }',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected rewrite');
  assert.equal(formatRecs(out), [
    '    do {',
    '        x = step(x);',
    '    } while (x != 0);',
  ].join('\n'));
});

test('structureLoops allows outer while-to-for when continue only belongs to an inner loop', () => {
  const input = recsFrom([
    '    i = 0;',
    '    while (i < n) {',
    '        while (j < m) {',
    '            if (skip) {',
    '                continue;',
    '            }',
    '            use(j);',
    '        }',
    '        ++i;',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected outer while to become for');
  assert.match(formatRecs(out), /^    for \(i = 0; i < n; \+\+i\) \{/m);
});

test('structureLoops flattens else after early return and else-if chains', () => {
  const input = recsFrom([
    '    if (n < 1) {',
    '        return 0;',
    '    } else if (n == 1) {',
    '        return 1;',
    '    } else {',
    '        res = compute(n);',
    '        return res;',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected early-return else flattening');
  assert.equal(formatRecs(out), [
    '    if (n < 1) {',
    '        return 0;',
    '    }',
    '    if (n == 1) {',
    '        return 1;',
    '    }',
    '    res = compute(n);',
    '    return res;',
  ].join('\n'));
});

test('structureLoops structures consecutive if-goto-label into if (!c1 && !c2) and drops unused label', () => {
  const input = recsFrom([
    '    if (a == 0) {',
    '        goto LABEL_1;',
    '    }',
    '    if (b < 0) {',
    '        goto LABEL_1;',
    '    }',
    '    do_work(a, b);',
    'LABEL_1:',
    '    return 0;',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected if-goto structuring');
  const txt = formatRecs(out);
  assert.equal(txt, [
    '    if (a != 0 && b >= 0) {',
    '        do_work(a, b);',
    '    }',
    '    return 0;',
  ].join('\n'));
  assert.doesNotMatch(txt, /goto|LABEL_1/);
});

test('structureLoops removes unreferenced labels while keeping backward-referenced labels', () => {
  const input = recsFrom([
    'UNUSED_1:',
    'USED_1:',
    '    x = next(x);',
    '    if (x > 0) {',
    '        goto USED_1;',
    '    }',
    '    return x;',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected unused label removal');
  const txt = formatRecs(out);
  assert.doesNotMatch(txt, /UNUSED_1/);
  assert.match(txt, /do\s*\{[\s\S]*x = next\(x\);[\s\S]*\}\s*while\s*\(\s*x > 0\s*\);/);
});

test('structureLoops cascades if-goto elimination into for-loop recovery', () => {
  const input = recsFrom([
    '    i = 0;',
    '    while (i < n) {',
    '        if (skip == 1) {',
    '            goto L_STEP;',
    '        }',
    '        work(i);',
    'L_STEP:',
    '        ++i;',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out);
  assert.equal(formatRecs(out), [
    '    for (i = 0; i < n; ++i) {',
    '        if (skip != 1) {',
    '            work(i);',
    '        }',
    '    }',
  ].join('\n'));
});

/* ── structureLoops: MUST-NOT-REWRITE safety cases ─────────────────────── */

test('MUST NOT rewrite while+step to for when body has loop-level continue (would run step on continue)', () => {
  const input = recsFrom([
    '    i = 0;',
    '    while (i < n) {',
    '        if (skip(i)) {',
    '            continue;',
    '        }',
    '        work(i);',
    '        ++i;',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.equal(out, null);
});

test('MUST NOT rewrite while (1) tail-break to do-while when body has loop-level continue (would test break cond on continue)', () => {
  const input = recsFrom([
    '    while (1) {',
    '        if (retry()) {',
    '            continue;',
    '        }',
    '        work();',
    '        if (done) {',
    '            break;',
    '        }',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.equal(out, null);
});

test('MUST NOT invert floating-point relational comparison (NaN safety: !(a < b) != (a >= b))', () => {
  const input = recsFrom([
    '    double a;',
    '    double b;',
    '    while (1) {',
    '        if (a < b) {',
    '            break;',
    '        }',
    '        a = next_val(a);',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected while (1) -> while (!(a < b))');
  const txt = formatRecs(out);
  assert.match(txt, /while \(!\(a < b\)\) \{/);
  assert.doesNotMatch(txt, /a >= b/);
});

test('MUST NOT invert floating-point literal or FP register comparison in if-goto', () => {
  const input = recsFrom([
    '    if (d0 <= 1.0) {',
    '        goto L_END;',
    '    }',
    '    work(d0);',
    'L_END:',
    '    return 0;',
  ]);
  const out = structureLoops(input);
  assert.ok(out);
  const txt = formatRecs(out);
  assert.match(txt, /if \(!\(d0 <= 1\.0\)\) \{/);
  assert.doesNotMatch(txt, /d0 > 1\.0/);
});

test('floating-point == / != CAN safely invert (IEEE-754 NaN preserves == <-> !=)', () => {
  const input = recsFrom([
    '    double x;',
    '    while (1) {',
    '        if (x == 0.0) {',
    '            break;',
    '        }',
    '        x = shrink(x);',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out);
  assert.match(formatRecs(out), /while \(x != 0\.0\) \{/);
});

test('MUST NOT invert if-goto when middle block contains another label', () => {
  const input = recsFrom([
    '    if (a == 0) {',
    '        goto L_OUT;',
    '    }',
    '    work1();',
    'L_MID:',
    '    work2();',
    'L_OUT:',
    '    if (b) {',
    '        goto L_MID;',
    '    }',
    '    return 0;',
  ]);
  const out = structureLoops(input);
  assert.equal(out, null);
});

test('MUST NOT invert if-goto when middle block declares a variable used later', () => {
  const input = recsFrom([
    '    if (a == 0) {',
    '        goto L_OUT;',
    '    }',
    '    int tmp = compute();',
    '    use(tmp);',
    'L_OUT:',
    '    return 0;',
  ]);
  const out = structureLoops(input);
  assert.equal(out, null);
});

test('MUST NOT flatten else when then branch does not terminate with jump', () => {
  const input = recsFrom([
    '    if (a < 0) {',
    '        foo(1);',
    '    } else {',
    '        bar(2);',
    '    }',
    '    return x;',
  ]);
  const out = structureLoops(input);
  assert.equal(out, null);
});

test('MUST NOT flatten else when if is directly under a brace-less parent header', () => {
  const input = recsFrom([
    '    if (outer)',
    '        if (inner) {',
    '            return 1;',
    '        } else {',
    '            x = 2;',
    '        }',
  ]);
  const out = structureLoops(input);
  assert.equal(out, null);
});

test('MUST NOT hoist step into for loop when a live label immediately precedes step', () => {
  const input = recsFrom([
    '    i = 0;',
    '    while (i < n) {',
    '        if (a) {',
    '            if (b) {',
    '                goto L_STEP;',
    '            }',
    '            work1(i);',
    '        }',
    '        work2(i);',
    'L_STEP:',
    '        ++i;',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.equal(out, null);
});

/* ── structureStateMachine: enhanced coverage & bail cases ─────────────── */

test('structureStateMachine handles generic __state with split decl/init and stacked cases', () => {
  const body = recsFrom([
    '    unsigned int __state;',
    '    __state = 0;',
    '    while (__state != 0xFFFFFFFFu) {',
    '        switch (__state) {',
    '        case 0:',
    '            if (x < 0) {',
    '                __state = 1;',
    '                break;',
    '            }',
    '            __state = 2;',
    '            break;',
    '        case 1:',
    '        case 2:',
    '            y = x + 1;',
    '            __state = 0xFFFFFFFFu;',
    '            break;',
    '        default:',
    '            break;',
    '        }',
    '    }',
    '    return y;',
  ]);
  const out = structureStateMachine(body, 1, { isVoid: false });
  assert.ok(out, 'expected state machine to structure');
  const txt = formatRecs(out);
  assert.doesNotMatch(txt, /__state|switch|goto|LABEL_/);
  assert.match(txt, /y = x \+ 1;/);
  assert.match(txt, /return y;/);
});

test('structureStateMachine folds if-goto-label into structured if/else without leftover goto', () => {
  const body = recsFrom([
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            if (a != 0) {',
    '                __hex_state = 1u;',
    '                break;',
    '            }',
    '            __hex_state = 2u;',
    '            break;',
    '        case 1u:',
    '            res = 10;',
    '            __hex_state = 3u;',
    '            break;',
    '        case 2u:',
    '            res = 20;',
    '            __hex_state = 3u;',
    '            break;',
    '        case 3u:',
    '            return res;',
    '        default:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        }',
    '    }',
  ]);
  const out = structureStateMachine(body, 1, { isVoid: false });
  assert.ok(out);
  const txt = formatRecs(out);
  assert.doesNotMatch(txt, /goto|LABEL_|__hex_state/);
  assert.match(txt, /res = a != 0 \? 10 : 20;/);
});

test('structureStateMachine preserves NaN safety when negating float comparisons', () => {
  const body = recsFrom([
    '    double f;',
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            if (f < 1.0) {',
    '                __hex_state = 0xFFFFFFFFu;',
    '                break;',
    '            }',
    '            f = f - 1.0;',
    '            __hex_state = 0u;',
    '            break;',
    '        default:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        }',
    '    }',
    '    return f;',
  ]);
  const out = structureStateMachine(body, 1, { isVoid: false });
  assert.ok(out);
  const txt = formatRecs(out);
  assert.match(txt, /while \(!\(f < 1\.0\)\) \{/);
  assert.doesNotMatch(txt, /f >= 1\.0/);
});

test('structureStateMachine bails and returns null on unknown/unsafe shape (case fallthrough)', () => {
  const body = recsFrom([
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            x = 1;',
    '        case 1u:',
    '            x = 2;',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        default:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        }',
    '    }',
  ]);
  const out = structureStateMachine(body, 1, { isVoid: true });
  assert.equal(out, null);
});

/* ── W2-L4: expanded control-flow compression & large-CFG performance ──── */

test('structureLoops folds SSA phi-copy tail while loop into for with clean ++v step', () => {
  const input = recsFrom([
    '    uint32 v1;',
    '    uint32 v2;',
    '    uint32 v3;',
    '    uint32 v4;',
    '    uint32 v5;',
    '    v3 = (uint32)n;',
    '    v1 = 0;',
    '    v2 = 0;',
    '    while ((int32_t)v2 < (int32_t)v3) {',
    '        v4 = (uint32)(v1 + v2);',
    '        v5 = (uint32)(v2 + 1);',
    '        v1 = v4;',
    '        v2 = v5;',
    '    }',
    '    return v1;',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected phi-copy while to become for');
  const txt = formatRecs(out);
  assert.match(txt, /for \(v2 = 0; \(int32_t\)v2 < \(int32_t\)v3; \+\+v2\) \{/);
  assert.doesNotMatch(txt, /v5 =/);
});

test('MUST NOT fold SSA phi-copy tail when temp variable is used after the loop', () => {
  const input = recsFrom([
    '    uint32 v2;',
    '    uint32 v5;',
    '    v2 = 0;',
    '    while (v2 < n) {',
    '        work(v2);',
    '        v5 = v2 + 1;',
    '        v2 = v5;',
    '    }',
    '    return v5;',
  ]);
  const out = structureLoops(input);
  assert.equal(out, null);
});

test('structureLoops folds short pure if-return-else-return into return ternary', () => {
  const input = recsFrom([
    '    if (a < b) {',
    '        return a;',
    '    } else {',
    '        return b;',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected ternary return fold');
  assert.equal(formatRecs(out), '    return a < b ? a : b;');
});

test('structureLoops folds short pure if-return followed by return into return ternary', () => {
  const input = recsFrom([
    '    if (x == 0) {',
    '        return 1;',
    '    }',
    '    return x;',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected ternary return fold');
  assert.equal(formatRecs(out), '    return x == 0 ? 1 : x;');
});

test('MUST NOT fold if-return-else-return into ternary when branches contain function calls', () => {
  const input = recsFrom([
    '    if (a < b) {',
    '        return foo(a);',
    '    } else {',
    '        return bar(b);',
    '    }',
  ]);
  const out = structureLoops(input, { skipFlattenElse: true });
  assert.equal(out, null);
});

test('structureLoops removes empty else block and inverts empty then block (NaN-safe)', () => {
  const input = recsFrom([
    '    double f;',
    '    if (a == 0) {',
    '        work(a);',
    '    } else {',
    '    }',
    '    if (f < 1.0) {',
    '    } else {',
    '        work(f);',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected empty branch cleanup');
  const txt = formatRecs(out);
  assert.doesNotMatch(txt, /\belse\b/);
  assert.match(txt, /if \(!\(f < 1\.0\)\) \{/);
  assert.doesNotMatch(txt, /f >= 1\.0/);
});

test('structureLoops inlines goto to single-statement return label and drops unused label', () => {
  const input = recsFrom([
    '    if (a > 0) {',
    '        v1 = a << 1;',
    '        goto LABEL_1;',
    '    }',
    '    v1 = 0;',
    'LABEL_1:',
    '    return v1;',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected return-label goto inlining');
  const txt = formatRecs(out);
  assert.doesNotMatch(txt, /goto|LABEL_1/);
  assert.match(txt, /return v1;/);
});

test('structureStateMachine handles 500-case large state machine cleanly and fast', () => {
  const lines = [
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
  ];
  for (let i = 0; i < 500; i++) {
    lines.push(`        case ${i}u:`);
    lines.push(`            v1 = v1 + ${i};`);
    if (i === 499) {
      lines.push('            __hex_state = 0xFFFFFFFFu;');
      lines.push('            break;');
    } else if (i % 4 === 0) {
      lines.push(`            if (v1 == ${i}) {`);
      lines.push(`                __hex_state = ${Math.min(499, i + 2)}u;`);
      lines.push('                break;');
      lines.push('            }');
      lines.push(`            __hex_state = ${i + 1}u;`);
      lines.push('            break;');
    } else {
      lines.push(`            __hex_state = ${i + 1}u;`);
      lines.push('            break;');
    }
  }
  lines.push('        default:');
  lines.push('            __hex_state = 0xFFFFFFFFu;');
  lines.push('            break;');
  lines.push('        }');
  lines.push('    }');
  lines.push('    return v1;');
  const recs = recsFrom(lines);
  const t0 = performance.now();
  const out = structureStateMachine(recs, 1, { isVoid: false });
  const elapsed = performance.now() - t0;
  assert.ok(out, 'expected large state machine to structure');
  const txt = formatRecs(out);
  assert.doesNotMatch(txt, /__hex_state|switch/);
  assert.ok(elapsed < 500, `expected fast structuring (<500ms), got ${elapsed.toFixed(1)}ms`);
});

/* ── W3-L4: final control-flow, label, loop & ternary compression ─────── */

test('W3-L4: structureLoops folds short pure if/else same-var assignment into ternary', () => {
  const input = recsFrom([
    '    if (a < 0) {',
    '        x = 1;',
    '    } else {',
    '        x = 2;',
    '    }',
    '    return x;',
  ]);
  const out = structureLoops(input);
  assert.ok(out, 'expected assign ternary fold');
  assert.equal(formatRecs(out), [
    '    x = a < 0 ? 1 : 2;',
    '    return x;',
  ].join('\n'));
});

test('W3-L4: MUST NOT fold if/else assignment into ternary when RHS has side effect or exceeds 64 chars', () => {
  const withCall = recsFrom([
    '    if (a < 0) {',
    '        x = foo(a);',
    '    } else {',
    '        x = 2;',
    '    }',
  ]);
  assert.equal(structureLoops(withCall), null);

  const tooLong = recsFrom([
    '    if (very_long_condition_variable_name < another_long_bound_name) {',
    '        result_var = first_value_expression;',
    '    } else {',
    '        result_var = second_value_expression;',
    '    }',
  ]);
  assert.equal(structureLoops(tooLong), null);
});

test('W3-L4: converts proven do-while (constant bound and guarded) to for loop', () => {
  const constBound = arg => recsFrom([
    '    v1 = 0;',
    '    do {',
    `        work(${arg});`,
    '        ++v1;',
    '    } while (v1 != 10);',
  ]);
  // #10201: an untyped counter may be volatile. Even testing zero adds a read.
  assert.equal(structureLoops(constBound('v1')), null);
  assert.equal(structureLoops(constBound('+v1')), null);
  const sig = { params: new Map([['v1', 'int32_t']]) };
  // #10201: work(v1) can declare v1 even when the outer counter is typed.
  assert.equal(structureLoops(constBound('v1'), { sig }), null);
  const out1 = structureLoops(constBound('+v1'), { sig });
  assert.ok(out1, 'expected constant-bound do-while -> for');
  assert.equal(formatRecs(out1), [
    '    for (v1 = 0; v1 != 10; ++v1) {',
    '        work(+v1);',
    '    }',
  ].join('\n'));

  const guarded = recsFrom([
    '    if (n <= 0) {',
    '        return 0;',
    '    }',
    '    i = 0;',
    '    do {',
    '        sum += a[i];',
    '        ++i;',
    '    } while (i < n);',
  ]);
  // #10201: an unknown n could be NaN. Then n <= 0 is false and the
  // original runs once, while the added pre-test 0 < n would skip the body.
  assert.equal(structureLoops(guarded, { _engine: 'wasm' }), null);
  assert.equal(structureLoops(guarded, { sig: { params: new Map([['i', 'int32_t']]) } }), null);
  const out2 = structureLoops(guarded, { sig: { params: new Map([['n', 'int32_t'], ['i', 'int32_t']]) } });
  assert.ok(out2, 'expected guarded do-while -> for');
  assert.match(formatRecs(out2), /for \(i = 0; i < n; \+\+i\) \{/);
});

test('#10201 public structureLoops preserves the first iteration across case labels', () => {
  const input = recsFrom([
    '    switch (x) {',
    '        case 0:',
    '            work(7);',
    '            uint8_t i;',
    '        case 1:',
    '            i = 256;',
    '            do {',
    '                work(i);',
    '                ++i;',
    '            } while (i != 0);',
    '            break;',
    '    }',
    '    return 0;',
  ]);
  const sig = { params: new Map([['i', 'uint32_t'], ['x', 'int']]) };
  for (const opts of [{}, { _engine: 'wasm' }, { _engine: 'js' }]) {
    assert.equal(structureLoops(input, opts), null);
    const out = structureLoops(input, { ...opts, sig });
    assert.equal(formatRecs(out ?? input), formatRecs(input));
    assert.match(formatRecs(out ?? input), /case 1:\s+i = 256;\s+do \{/);
  }
});

test('#10201 public loop proof declines C11 brace digraphs outside the do body', () => {
  const input = recsFrom([
    '    if (x) <%',
    '        uint32_t i;',
    '    %>',
    '    i = 256;',
    '    do {',
    '        work(+i);',
    '        ++i;',
    '    } while (i != 0);',
  ]);
  const sig = { params: new Map([['i', 'volatile uint8_t'], ['x', 'int']]) };
  assert.equal(structureLoops(input, { _engine: 'wasm', sig }), null);
  assert.equal(structureLoops(input, { sig }), null);
});

test('#10201 moving a do step must preserve the counter binding and body-local operands', () => {
  const loop = (decl, step) => recsFrom([
    '    uint8_t i;',
    '    i = 1;',
    '    do {',
    '        ' + decl,
    '        work(+i);',
    '        ' + step,
    '    } while (i != 0);',
    '    return i;',
  ]);
  for (const opts of [{}, { _engine: 'wasm' }]) {
    assert.equal(structureLoops(loop('uint8_t i = 2;', '--i;'), opts), null);
    assert.equal(structureLoops(loop('int delta = 1;', 'i -= delta;'), opts), null);
  }
});

test('#10201 a call-shaped declarator can bind the counter inside a do loop', () => {
  for (const decl of ['counter_t (i);', 'counter_t(i);', 'counter_t ((i));']) {
    const input = recsFrom([
      '    int32_t i;',
      '    int32_t *p;',
      '    i = 2;',
      '    do {',
      '        p = &i;',
      '        ' + decl,
      '        i = 7;',
      '        work(p, i);',
      '        --i;',
      '    } while (i != 0);',
      '    return i;',
    ]);
    assert.equal(structureLoops(input), null);
    assert.equal(structureLoops(input, { _engine: 'wasm' }), null);
  }
});

test('#10201 a signed counter plus 1U must keep unsigned arithmetic at INT32_MAX', () => {
  const input = recsFrom([
    '    int32_t i;',
    '    i = 2147483647;',
    '    do {',
    '        work(+i);',
    '        i = i + 1U;',
    '    } while (i > 0);',
    '    return i;',
  ]);
  for (const opts of [{}, { _engine: 'wasm' }]) {
    const text = formatRecs(structureLoops(input, opts) ?? input);
    assert.match(text, /i = i \+ 1U/);
    assert.doesNotMatch(text, /\+\+i/);
  }
});

test('W3-L4: MUST NOT convert unproven do-while or do-while with loop-level continue to for', () => {
  const unproven = recsFrom([
    '    i = 0;',
    '    do {',
    '        sum += a[i];',
    '        ++i;',
    '    } while (i < n);',
  ]);
  assert.equal(structureLoops(unproven), null);

  const withCont = recsFrom([
    '    i = 0;',
    '    do {',
    '        if (skip(i)) {',
    '            continue;',
    '        }',
    '        work(+i);',
    '        ++i;',
    '    } while (i < 10);',
  ]);
  assert.equal(structureLoops(withCont), null);
  assert.equal(structureLoops(withCont, { sig: { params: new Map([['i', 'int32_t']]) } }), null);
});

test('W3-L4: converts while (1) with tail/head if-return (no break/continue) into do-while/while + return', () => {
  const tailRet = recsFrom([
    '    while (1) {',
    '        work(x);',
    '        --x;',
    '        if (x == 0) {',
    '            return y;',
    '        }',
    '    }',
  ]);
  const out1 = structureLoops(tailRet);
  assert.ok(out1, 'expected tail-return while(1) -> do-while');
  assert.equal(formatRecs(out1), [
    '    do {',
    '        work(x);',
    '        --x;',
    '    } while (x != 0);',
    '    return y;',
  ].join('\n'));

  const withBreak = recsFrom([
    '    while (1) {',
    '        if (stop) {',
    '            break;',
    '        }',
    '        work(x);',
    '        if (x == 0) {',
    '            return y;',
    '        }',
    '    }',
  ]);
  const out2 = structureLoops(withBreak);
  assert.ok(out2);
  // Head `if (stop) break;` becomes `while (!stop)`, tail `if (x == 0) return y;` stays inside loop
  assert.match(formatRecs(out2), /while \(!\(stop\)\) \{/);
  assert.match(formatRecs(out2), /if \(x == 0\) \{/);
});

test('W3-L4: folds empty-then else-if (NaN-safe) and strips trailing void return', () => {
  const input = recsFrom([
    '    double f;',
    '    if (f < 1.0) {',
    '    } else if (a != 0) {',
    '        work(a);',
    '    }',
    '    return;',
  ]);
  const out = structureLoops(input, { isVoid: true });
  assert.ok(out);
  const txt = formatRecs(out);
  assert.match(txt, /if \(!\(f < 1\.0\) && a != 0\) \{/);
  assert.doesNotMatch(txt, /f >= 1\.0/);
  assert.doesNotMatch(txt, /return;/);
});

test('W3-L4: inlines epilogue-return goto and case-goto return labels', () => {
  const epilogue = recsFrom([
    '    if (a > 0) {',
    '        x0 = a << 1;',
    '        goto LABEL_1;',
    '    }',
    '    x0 = 0;',
    'LABEL_1:',
    '    x19 = local_sp_10;',
    '    x29 = local_sp_0;',
    '    x30 = local_sp_8;',
    '    return (int32_t)x0;',
  ]);
  const out1 = structureLoops(epilogue);
  assert.ok(out1);
  const txt1 = formatRecs(out1);
  assert.doesNotMatch(txt1, /goto|LABEL_1/);

  const switchCase = recsFrom([
    '    switch (x) {',
    '    case 0: goto loc_1;',
    '    default: goto loc_2;',
    '    }',
    'loc_1:',
    '    x0 = 1;',
    '    return (int32_t)x0;',
    'loc_2:',
    '    return -1;',
  ]);
  const out2 = structureLoops(switchCase);
  assert.ok(out2);
  const txt2 = formatRecs(out2);
  assert.doesNotMatch(txt2, /goto|loc_1|loc_2/);
  assert.match(txt2, /case 0: return \(int32_t\)\(1\);/);
  assert.match(txt2, /default: return -1;/);
});

test('W3-L4: structureStateMachine merges same-target if-goto and moves single-ref blocks', () => {
  const body = recsFrom([
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            if (a == 0) {',
    '                __hex_state = 2u;',
    '                break;',
    '            }',
    '            b = b | 8;',
    '            __hex_state = 2u;',
    '            break;',
    '        case 2u:',
    '            return b;',
    '        default:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        }',
    '    }',
  ]);
  const out = structureStateMachine(body, 1, { isVoid: false });
  assert.ok(out);
  const txt = formatRecs(out);
  assert.doesNotMatch(txt, /goto|LABEL_|__hex_state/);
  assert.match(txt, /if \(a != 0\)/);
  assert.match(txt, /b = b \| 8;/);
});

/* ── W4-L4: boolean comparison folding, nested-if merge, common-tail, mid-head return & safety ── */

test('W4-L4: folds pure comparison if/else 1/0 assignment and return into direct boolean expression', () => {
  const assign10 = recsFrom([
    '    if (x > 0) {',
    '        flag = 1;',
    '    } else {',
    '        flag = 0;',
    '    }',
  ]);
  const out1 = structureLoops(assign10);
  assert.ok(out1);
  assert.equal(formatRecs(out1), '    flag = x > 0;');

  const assign01 = recsFrom([
    '    if (x <= 0) {',
    '        flag = 0;',
    '    } else {',
    '        flag = 1;',
    '    }',
  ]);
  const out2 = structureLoops(assign01);
  assert.ok(out2);
  assert.equal(formatRecs(out2), '    flag = x > 0;');

  const ret10 = recsFrom([
    '    if (a == b) {',
    '        return 1;',
    '    }',
    '    return 0;',
  ]);
  const out3 = structureLoops(ret10);
  assert.ok(out3);
  assert.equal(formatRecs(out3), '    return a == b;');

  const existingTernary = recsFrom([
    '    return ((((uint32)event) != 1 ? 0 : 1));',
  ]);
  const out4 = structureLoops(existingTernary);
  assert.ok(out4);
  assert.equal(formatRecs(out4), '    return ((uint32)event) == 1;');
});

test('W4-L4: MUST NOT fold float NaN-sensitive relational comparison or non-comparison 1/0 return', () => {
  const floatRel = recsFrom([
    '    double f;',
    '    if (f < 1.0) {',
    '        return 0;',
    '    }',
    '    return 1;',
  ]);
  const out1 = structureLoops(floatRel);
  assert.ok(out1);
  // Must stay ternary (not inverted to `return f >= 1.0;` which differs on NaN)
  assert.equal(formatRecs(out1), [
    '    double f;',
    '    return f < 1.0 ? 0 : 1;',
  ].join('\n'));

  const nonCmp = recsFrom([
    '    if (x) {',
    '        return 1;',
    '    }',
    '    return 0;',
  ]);
  const out2 = structureLoops(nonCmp);
  assert.ok(out2);
  assert.equal(formatRecs(out2), '    return x ? 1 : 0;');
});

test('W4-L4: merges safe nested if (a) { if (b) { body; } } into if (a && b) { body; }', () => {
  const input = recsFrom([
    '    if (a != 0) {',
    '        if (b < 10) {',
    '            work(a, b);',
    '        }',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out);
  assert.equal(formatRecs(out), [
    '    if (a != 0 && b < 10) {',
    '        work(a, b);',
    '    }',
  ].join('\n'));
});

test('W4-L4: MUST NOT merge nested if when inner condition has side effects or either if has else', () => {
  const sideEffect = recsFrom([
    '    if (a != 0) {',
    '        if (check(b) != 0) {',
    '            work(a, b);',
    '        }',
    '    }',
  ]);
  assert.equal(structureLoops(sideEffect), null);

  const innerElse = recsFrom([
    '    if (a != 0) {',
    '        if (b < 10) {',
    '            work(a);',
    '        } else {',
    '            other(a);',
    '        }',
    '    }',
  ]);
  assert.equal(structureLoops(innerElse), null);

  const outerElse = recsFrom([
    '    if (a != 0) {',
    '        if (b < 10) {',
    '            work(a);',
    '        }',
    '    } else {',
    '        fallback();',
    '    }',
  ]);
  assert.equal(structureLoops(outerElse), null);
});

test('W4-L4: factors common non-jump tail out of if/else and cascades into ternary', () => {
  const input = recsFrom([
    '    if (x > 0) {',
    '        x8 = local_sp_8;',
    '        local_sp_4 = (uint32_t)x8;',
    '    } else {',
    '        x8 = 1;',
    '        local_sp_4 = (uint32_t)x8;',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out);
  assert.equal(formatRecs(out), [
    '    x8 = x > 0 ? local_sp_8 : 1;',
    '    local_sp_4 = (uint32_t)x8;',
  ].join('\n'));
});

test('W4-L4: hoists mid-head flag-guarded return in while (1) when no loop-level break exists', () => {
  const input = recsFrom([
    '    while (1) {',
    '        x8 = local_sp_4;',
    '        { uint32_t __ca = x8; __hex_nzcv = (__ca == 0u) ? 4u : 0u; }',
    '        if ((__hex_nzcv & 4u) != 0u) {',
    '            x0 = local_sp_8;',
    '            return (int32_t)x0;',
    '        }',
    '        work(x8);',
    '    }',
  ]);
  const out = structureLoops(input);
  assert.ok(out);
  const txt = formatRecs(out);
  assert.match(txt, /break;/);
  assert.match(txt, /\n    x0 = local_sp_8;\n    return \(int32_t\)x0;$/);
});

test('W4-L4: MUST NOT hoist block containing break or continue outside enclosing loop', () => {
  const withBreak = recsFrom([
    '    while (1) {',
    '        x8 = local_sp_4;',
    '        { uint32_t __ca = x8; __hex_nzcv = (__ca == 0u) ? 4u : 0u; }',
    '        if ((__hex_nzcv & 4u) != 0u) {',
    '            x0 = local_sp_8;',
    '            return (int32_t)x0;',
    '        }',
    '        if (stop) {',
    '            break;',
    '        }',
    '        work(x8);',
    '    }',
  ]);
  assert.equal(structureLoops(withBreak), null);

  const labelWithBreak = recsFrom([
    '    while (1) {',
    '        if (a) {',
    '            goto L_DONE;',
    '        }',
    '        work();',
    '        continue;',
    'L_DONE:',
    '        if (b) {',
    '            break;',
    '        }',
    '        return 1;',
    '    }',
  ]);
  const out = structureLoops(labelWithBreak);
  // `break;` and `continue;` must stay inside the enclosing `while (1)` loop, never hoisted out
  const txt = formatRecs(out ?? labelWithBreak);
  assert.match(txt, /while \(1\)/);
  assert.match(txt, /\n        if \(b\) \{\n            break;\n        \}\n        return 1;\n    \}$/);

  const nestedContInHead = recsFrom([
    '    while (1) {',
    '        if (a) {',
    '            if (b) {',
    '                continue;',
    '            }',
    '            return 1;',
    '        }',
    '        work();',
    '    }',
  ]);
  assert.equal(structureLoops(nestedContInHead), null);
});

test('W4-L4: converts compound-guarded and phi-copy do-while to for loop, and moves single-ref return label', () => {
  const guardedDo = recsFrom([
    '    if (p == 0 || n <= 0) {',
    '        return 0;',
    '    }',
    '    i = 0;',
    '    do {',
    '        sum += p[i];',
    '        t = i + 1;',
    '        i = t;',
    '    } while (i < n);',
  ]);
  // #10201: the callback's n > 0 is false for NaN even though n <= 0
  // fell through. Keep that input, and exercise the equivalent live guard
  // with integer evidence on the proof-capable path.
  const custom = {
    negate: (c) => (c === 'p == 0 || n <= 0' ? 'p != 0 && n > 0' : `!(${c})`),
  };
  assert.equal(structureLoops(guardedDo, custom), null);
  const typed = recsFrom([
    '    if (p != 0 && n > 0) {',
    '        i = 0;',
    '        do {',
    '            sum += p[i];',
    '            t = i + 1;',
    '            i = t;',
    '        } while (i < n);',
    '    }',
  ]);
  // #10201: removing the copy also requires a nonvolatile temporary
  // that cannot truncate the increment (e.g. uint8_t t at i = 255).
  const params = new Map([['i', 'int32_t'], ['n', 'int32_t']]);
  assert.equal(structureLoops(typed, { sig: { params } }), null);
  params.set('t', 'uint8_t');
  assert.equal(structureLoops(typed, { sig: { params } }), null);
  params.set('t', 'int32_t');
  const out1 = structureLoops(typed, { sig: { params } });
  assert.ok(out1);
  assert.match(formatRecs(out1), /for \(i = 0; i < n; \+\+i\) \{/);

  const singleRef = recsFrom([
    '    if (a > 0) {',
    '        goto L_RET;',
    '    }',
    '    return 0;',
    'L_RET:',
    '    x0 = a + 1;',
    '    return x0;',
  ]);
  const out2 = structureLoops(singleRef);
  assert.ok(out2);
  const txt2 = formatRecs(out2);
  assert.doesNotMatch(txt2, /goto|L_RET/);
  assert.match(txt2, /x0 = a \+ 1;/);
});

test('W5-L4: folds O0 ARM64 load/flag-compare while(1) head break and preserves live reg', () => {
  const headBreak = recsFrom([
    '    while (1) {',
    '        x8 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '        x9 = *(uint32_t *)((uintptr_t)(sp) + 24);',
    '        { uint32_t __ca = (uint32_t)x8, __cb = (uint32_t)x9; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) << 2) | ((__ca >= __cb) << 1); }',
    '        if ((((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))) {',
    '            break;',
    '        }',
    '        x8 = 0;',
    '        x9 = 0;',
    '        { uint32_t __ca = 1u, __cb = 1u; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) << 2) | ((__ca >= __cb) << 1); }',
    '        work();',
    '    }',
    '    return 0;',
  ]);
  const out = structureLoops(headBreak);
  assert.ok(out, 'expected O0 head break to fold into while condition');
  const txt = formatRecs(out);
  assert.doesNotMatch(txt, /while \(1\)/);
  assert.match(txt, /while \(\(int32_t\)\(\*\(uint32_t \*\)\(\(uintptr_t\)\(sp\) \+ 16\)\) < \(int32_t\)\(\*\(uint32_t \*\)\(\(uintptr_t\)\(sp\) \+ 24\)\)\) \{/ );

  // Negative: loaded register x8 is still live inside the loop body -> must not drop x8 load
  const liveReg = recsFrom([
    '    while (1) {',
    '        x8 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '        { uint32_t __ca = (uint32_t)x8, __cb = 10u; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) << 2) | ((__ca >= __cb) << 1); }',
    '        if ((((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))) {',
    '            break;',
    '        }',
    '        use(x8);',
    '    }',
    '    return 0;',
  ]);
  assert.equal(structureLoops(liveReg), null);
});

test('W5-L4: folds O0 ARM64 load/flag-compare while(1) head return and guards break/continue', () => {
  const headRet = recsFrom([
    '    while (1) {',
    '        x8 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '        { uint32_t __ca = (uint32_t)x8, __cb = 10u; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) << 2) | ((__ca >= __cb) << 1); }',
    '        if ((((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))) {',
    '            x0 = *(uint32_t *)((uintptr_t)(sp) + 20);',
    '            sp = sp + 32;',
    '            return x0;',
    '        }',
    '        x8 = 0;',
    '        { uint32_t __ca = 1u, __cb = 1u; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) << 2) | ((__ca >= __cb) << 1); }',
    '        work();',
    '    }',
  ]);
  const out = structureLoops(headRet);
  assert.ok(out, 'expected O0 head return to hoist outside while');
  const txt = formatRecs(out);
  assert.doesNotMatch(txt, /while \(1\)/);
  assert.match(txt, /while \(\(int32_t\)\(\*\(uint32_t \*\)\(\(uintptr_t\)\(sp\) \+ 16\)\) < \(int32_t\)10u\) \{/ );
  assert.match(txt, /\}\n    x0 = \*\(uint32_t \*\)\(\(uintptr_t\)\(sp\) \+ 20\);\n    sp = sp \+ 32;\n    return x0;$/);

  // Negative: loop body contains a break -> must never hoist head return past loop
  const withBreak = recsFrom([
    '    while (1) {',
    '        x8 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '        { uint32_t __ca = (uint32_t)x8, __cb = 10u; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) << 2) | ((__ca >= __cb) << 1); }',
    '        if ((((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))) {',
    '            return 0;',
    '        }',
    '        if (flag) {',
    '            break;',
    '        }',
    '        work();',
    '    }',
  ]);
  assert.equal(structureLoops(withBreak), null);
});

test('W5-L4: folds O0 3-line load-modify-store step into for loop only when safe', () => {
  const cleanO0For = recsFrom([
    '    *(uint32_t *)((uintptr_t)(sp) + 8) = 0;',
    '    while ((int32_t)(*(uint32_t *)((uintptr_t)(sp) + 8)) < n) {',
    '        work();',
    '        x8 = *(uint32_t *)((uintptr_t)(sp) + 8);',
    '        x8 = (uint32_t)(x8 + 1);',
    '        *(uint32_t *)((uintptr_t)(sp) + 8) = x8;',
    '    }',
  ]);
  const out = structureLoops(cleanO0For);
  assert.ok(out, 'expected O0 3-line step to fold into for loop');
  assert.match(formatRecs(out), /for \(\*\(uint32_t \*\)\(\(uintptr_t\)\(sp\) \+ 8\) = 0; \(int32_t\)\(\*\(uint32_t \*\)\(\(uintptr_t\)\(sp\) \+ 8\)\) < n; \+\+\*\(uint32_t \*\)\(\(uintptr_t\)\(sp\) \+ 8\)\) \{/ );

  // Negative: body has continue skipping step -> must NOT fold into for loop
  const withContinue = recsFrom([
    '    *(uint32_t *)((uintptr_t)(sp) + 8) = 0;',
    '    while ((int32_t)(*(uint32_t *)((uintptr_t)(sp) + 8)) < n) {',
    '        if (skip) {',
    '            continue;',
    '        }',
    '        x8 = *(uint32_t *)((uintptr_t)(sp) + 8);',
    '        x8 = (uint32_t)(x8 + 1);',
    '        *(uint32_t *)((uintptr_t)(sp) + 8) = x8;',
    '    }',
  ]);
  assert.equal(structureLoops(withContinue), null);

  // Negative: body still uses raw scratch regs (x9) -> defer so downstream scanDead/DCE can run on while
  const withRawRegs = recsFrom([
    '    *(uint32_t *)((uintptr_t)(sp) + 8) = 0;',
    '    while ((int32_t)(*(uint32_t *)((uintptr_t)(sp) + 8)) < n) {',
    '        x9 = *(uint32_t *)((uintptr_t)(sp) + 12);',
    '        use(x9);',
    '        x8 = *(uint32_t *)((uintptr_t)(sp) + 8);',
    '        x8 = (uint32_t)(x8 + 1);',
    '        *(uint32_t *)((uintptr_t)(sp) + 8) = x8;',
    '    }',
  ]);
  assert.equal(structureLoops(withRawRegs), null);
});

test('W5-L4: folds __hex_nzcv ternary and 2-line single-use temp assignment arms', () => {
  const twoLineArm = recsFrom([
    '    if ((((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))) {',
    '        x8 = 1;',
    '        res = x8;',
    '    } else {',
    '        x9 = 2;',
    '        res = x9;',
    '    }',
    '    return res;',
  ]);
  const out = structureLoops(twoLineArm);
  assert.ok(out, 'expected 2-line temp assignment arms to fold into ternary');
  assert.match(formatRecs(out), /res = \(\(__hex_nzcv >> 3u\) & 1u\) == \(__hex_nzcv & 1u\) \? 1 : 2;/);

  // Negative: temp x8 is read after the if/else -> must NOT drop x8 assignment
  const liveTemp = recsFrom([
    '    if (a > 0) {',
    '        x8 = 1;',
    '        v = x8;',
    '    } else {',
    '        x9 = 2;',
    '        v = x9;',
    '    }',
    '    return x8;',
  ]);
  assert.equal(structureLoops(liveTemp), null);
});

test('W5-L4: canonicalizes closed nested if/else chains while preserving open if/else-if and NaN safety', () => {
  const closedNested = recsFrom([
    '    if (a > 0) {',
    '        if (b > 0) {',
    '            f1();',
    '        } else {',
    '            f2();',
    '        }',
    '    } else {',
    '        f3();',
    '    }',
  ]);
  const out = structureLoops(closedNested);
  assert.ok(out, 'expected closed nested if/else to canonicalize');
  const txt = formatRecs(out);
  assert.match(txt, /if \(a <= 0\) \{/ );
  assert.match(txt, /\} else if \(b > 0\) \{/ );

  // Negative (W2-L8-2): open inner if/else-if without trailing else must keep outer braces
  const openNested = recsFrom([
    '    if (a1 != 0) {',
    '        if (a2 != 0) {',
    '            act_one();',
    '        } else if (a3 != 0) {',
    '            act_two();',
    '        }',
    '    } else {',
    '        act_three();',
    '    }',
  ]);
  assert.equal(structureLoops(openNested), null);

  // Negative (NaN safety): float relational condition must NOT be inverted
  const floatNested = recsFrom([
    '    if (d0 < 1.0) {',
    '        if (b > 0) {',
    '            f1();',
    '        } else {',
    '            f2();',
    '        }',
    '    } else {',
    '        f3();',
    '    }',
  ]);
  const outFloat = structureLoops(floatNested);
  if (outFloat) {
    assert.doesNotMatch(formatRecs(outFloat), /d0 >= 1\.0/);
  }
});

test('W5-L4: merges consecutive identical if-jump guards and O0 load/flag nested if', () => {
  const consecJump = recsFrom([
    '    if (a == 0) {',
    '        return -1;',
    '    }',
    '    if (b == 0) {',
    '        return -1;',
    '    }',
    '    work();',
    '    return 0;',
  ]);
  const out1 = structureLoops(consecJump);
  assert.ok(out1, 'expected consecutive identical if-return to merge');
  assert.match(formatRecs(out1), /if \(a == 0 \|\| b == 0\) \{/ );

  const o0NestedIf = recsFrom([
    '    if (a > 0) {',
    '        x8 = *(uint32_t *)((uintptr_t)(sp) + 8);',
    '        { uint32_t __ca = (uint32_t)x8, __cb = 5u; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) << 2) | ((__ca >= __cb) << 1); }',
    '        if ((((__hex_nzcv & 4u) == 0u) && (((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u)))) {',
    '            work();',
    '        }',
    '    }',
  ]);
  const out2 = structureLoops(o0NestedIf);
  assert.ok(out2, 'expected O0 load/flag nested if to merge with &&');
  assert.match(formatRecs(out2), /if \(a > 0 && \(int32_t\)\(\*\(uint32_t \*\)\(\(uintptr_t\)\(sp\) \+ 8\)\) > \(int32_t\)5u\) \{/ );
});

test('W5-L4: structureStateMachine merges consecutive identical if-goto and emits direct else-if', () => {
  const sm = recsFrom([
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            if (a == 0) {',
    '                __hex_state = 2u;',
    '                break;',
    '            }',
    '            __hex_state = 1u;',
    '            break;',
    '        case 1u:',
    '            if (b == 0) {',
    '                __hex_state = 2u;',
    '                break;',
    '            }',
    '            work();',
    '            return 1;',
    '        case 2u:',
    '            return 0;',
    '        default:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        }',
    '    }',
  ]);
  const out = structureStateMachine(sm, 1, { isVoid: false });
  assert.ok(out, 'expected state machine to structure');
  const txt = formatRecs(out);
  assert.doesNotMatch(txt, /switch \(__hex_state\)/);
  assert.doesNotMatch(txt, /\} else \{\n\s+if \(/);
});

test('W6-L4: collapses O0 3-4 line local_sp return epilogue and preserves addr-taken slots', () => {
  const o0Ret = recsFrom([
    '    uint32_t local_sp_1c = 0;',
    '    uint64 x0 = 0;',
    '    uint64 x8 = 0;',
    '    if (a == 0) {',
    '        x8 = 10;',
    '        local_sp_1c = (uint32_t)x8;',
    '        x0 = local_sp_1c;',
    '        return (int32_t)x0;',
    '    }',
    '    x8 = 20;',
    '    local_sp_1c = (uint32_t)x8;',
    '    x0 = local_sp_1c;',
    '    return (int32_t)x0;',
  ]);
  const out = structureLoops(o0Ret);
  assert.ok(out, 'expected O0 return epilogue to collapse and fold into ternary');
  const txt = formatRecs(out);
  assert.match(txt, /return a == 0 \? \(int32_t\)10 : \(int32_t\)20;/);

  // Negative: address-taken local_sp slot must not be elided
  const addrTaken = recsFrom([
    '    uint32_t local_sp_1c = 0;',
    '    uint64 x0 = 0;',
    '    take(&local_sp_1c);',
    '    local_sp_1c = (uint32_t)a;',
    '    x0 = local_sp_1c;',
    '    return (int32_t)x0;',
  ]);
  assert.equal(structureLoops(addrTaken), null);
});

test('W6-L4: pushes trailing return into closed if/else-if chain and folds 1-level nested ternary', () => {
  const chain = recsFrom([
    '    int v1 = 0;',
    '    if (a == 0) {',
    '        v1 = 10;',
    '    } else if (a == 1) {',
    '        v1 = 20;',
    '    } else {',
    '        v1 = 30;',
    '    }',
    '    return v1;',
  ]);
  const out = structureLoops(chain);
  assert.ok(out, 'expected closed if/else-if + return v1 to push return and fold');
  const txt = formatRecs(out);
  assert.doesNotMatch(txt, /v1 = 10;/);
  assert.match(txt, /return a == 0 \? 10 : \(a == 1 \? 20 : 30\);/);
});

test('W6-L4: inverts multi-stmt jump-terminated if followed by short exit (NaN-safe)', () => {
  const earlyExit = recsFrom([
    '    if (a > 0) {',
    '        work(a);',
    '        if (b > 0) {',
    '            return 1;',
    '        }',
    '        return 2;',
    '    }',
    '    return 0;',
  ]);
  const out = structureLoops(earlyExit);
  assert.ok(out, 'expected early-exit inversion');
  const txt = formatRecs(out);
  assert.match(txt, /if \(a <= 0\) \{\n        return 0;\n    \}/);

  // Negative: NaN-sensitive float relational comparison must NOT invert to >=
  const floatEarly = recsFrom([
    '    double d = a;',
    '    if (d < 1.0) {',
    '        work();',
    '        work2();',
    '        return 1;',
    '    }',
    '    return 0;',
  ]);
  const outF = structureLoops(floatEarly);
  if (outF) {
    assert.doesNotMatch(formatRecs(outF), /d >= 1\.0/);
  }
});

test('W6-L4: folds v = A; if (c) { v = B; } into ternary/&& and guards self-reference', () => {
  const shortCircuit = recsFrom([
    '    int v1 = 0;',
    '    v1 = 0;',
    '    if (a < b) {',
    '        v1 = c > 0;',
    '    }',
    '    return v1;',
  ]);
  const out = structureLoops(shortCircuit);
  assert.ok(out, 'expected v = 0; if (a < b) v = c > 0; to fold');
  assert.match(formatRecs(out), /v1 = a < b && c > 0;/);

  // Negative: condition references v1 -> must NOT fold
  const selfRef = recsFrom([
    '    int v1 = 0;',
    '    v1 = a;',
    '    if (v1 > 0) {',
    '        v1 = 10;',
    '    }',
    '    return v1;',
  ]);
  assert.equal(structureLoops(selfRef), null);
});

test('W7-L4: folds O0 local_sp while(1) with self-loop dead __hex_nzcv into for loop and guards raw-reg init', () => {
  // Positive: O0 local_sp_10 loop whose body has raw regs and no inner __hex_nzcv write
  const o0Loop = recsFrom([
    '    uint32_t __hex_nzcv = 0;',
    '    uint32_t local_sp_10 = 0;',
    '    uint32_t local_sp_14 = 0;',
    '    uint64 x8 = 0;',
    '    uint64 x9 = 0;',
    '    local_sp_10 = (uint32_t)0ULL;',
    '    while (1) {',
    '        x8 = local_sp_10;',
    '        x9 = local_sp_14;',
    '        { uint32_t __ca = (uint32_t)x8, __cb = (uint32_t)x9; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) ? 4u : 0u) | ((__ca >= __cb) ? 2u : 0u) | ((((__ca ^ __cb) & (__ca ^ __cr)) >> 31) & 1u); x8 = __cr; }',
    '        if ((((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))) {',
    '            break;',
    '        }',
    '        x8 = local_sp_10;',
    '        work(x8);',
    '        x8 = local_sp_10;',
    '        x8 = (uint32_t)(x8 + 1);',
    '        local_sp_10 = (uint32_t)x8;',
    '    }',
    '    return 0;',
  ]);
  const out = structureLoops(o0Loop);
  assert.ok(out, 'expected O0 local_sp while(1) to fold into for loop');
  const txt = formatRecs(out);
  assert.match(txt, /for \(local_sp_10 = \(uint32_t\)0ULL; \(int32_t\)local_sp_10 < \(int32_t\)local_sp_14; \+\+local_sp_10\) \{/);
  assert.doesNotMatch(txt, /while \(1\)/);

  // Guard: non-constant scratch-reg init `local_sp_10 = (uint32_t)x0;` must NOT be hoisted into `for` header
  const regInit = recsFrom([
    '    uint32_t local_sp_10 = 0;',
    '    uint64 x0 = a1;',
    '    uint64 x8 = 0;',
    '    local_sp_10 = (uint32_t)x0;',
    '    while ((int32_t)local_sp_10 < 10) {',
    '        x8 = local_sp_10;',
    '        work(x8);',
    '        x8 = local_sp_10;',
    '        x8 = (uint32_t)(x8 + 1);',
    '        local_sp_10 = (uint32_t)x8;',
    '    }',
    '    return 0;',
  ]);
  const outReg = structureLoops(regInit);
  assert.ok(outReg, 'expected step to still fold into for (; cond; ++local_sp_10)');
  const txtReg = formatRecs(outReg);
  assert.match(txtReg, /local_sp_10 = \(uint32_t\)x0;\n    for \(; \(int32_t\)local_sp_10 < 10; \+\+local_sp_10\)/);
});

test('W7-L4: merges consecutive O0 2-line return guards and preserves live loaded register', () => {
  // Positive: two consecutive O0 2-line return guards with dead x0
  const guards = recsFrom([
    '    uint32_t local_sp_f = 0;',
    '    uint64 x0 = 0;',
    '    x0 = local_sp_f;',
    '    if ((uint32_t)x0 <= 64) {',
    '        x0 = local_sp_f;',
    '        return (int32_t)x0;',
    '    }',
    '    x0 = local_sp_f;',
    '    if ((uint32_t)x0 > 90) {',
    '        x0 = local_sp_f;',
    '        return (int32_t)x0;',
    '    }',
    '    x0 = local_sp_f;',
    '    return (int32_t)x0;',
  ]);
  const out = structureLoops(guards);
  assert.ok(out, 'expected consecutive O0 2-line return guards to merge');
  const txt = formatRecs(out);
  assert.match(txt, /if \(\(uint32_t\)local_sp_f <= 64 \|\| \(uint32_t\)local_sp_f > 90\) \{/);

  // Negative: x0 is live after second `if` -> must NOT drop `x0 = local_sp_f;`
  const liveReg = recsFrom([
    '    uint32_t local_sp_f = 0;',
    '    uint64 x0 = 0;',
    '    x0 = local_sp_f;',
    '    if ((uint32_t)x0 <= 64) {',
    '        x0 = 1;',
    '        return (int32_t)x0;',
    '    }',
    '    x0 = local_sp_f;',
    '    if ((uint32_t)x0 > 90) {',
    '        x0 = 1;',
    '        return (int32_t)x0;',
    '    }',
    '    return (int32_t)x0;',
  ]);
  const outLive = structureLoops(liveReg);
  if (outLive) {
    assert.doesNotMatch(formatRecs(outLive), /local_sp_f <= 64 \|\|/);
  }
});

// #9993: use ordinary source text so the per-line literal masks are real.
async function withCaseTextJS(check) {
  const had = Object.hasOwn(globalThis, 'HEX_ENGINE');
  const saved = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    const { idaStyleText, idaStyleLines } = await import('../../js/decompiler/ida-style.js');
    const show = (rows) => idaStyleText(['int f(int name)', '{', ...rows, '}'].join('\n')).code;
    check(show, idaStyleLines);
  } finally {
    if (had) globalThis.HEX_ENGINE = saved;
    else delete globalThis.HEX_ENGINE;
  }
}

test('JS text: an early exit must not move a branch note to the opposite condition', () => withCaseTextJS((show) => {
  const rows = (head, close) => ['    if (name != 9) {' + head, '        label("東//口");',
    '        return 10;', '    }' + close, '    return 9;'];
  for (const [head, close] of [[' // 九以外', ''], ['', ' // 九以外ここまで'], [' // 九以外', ' // 終了']]) {
    const text = show(rows(head, close));
    assert.ok(text.includes('if ( name != 9 )' + head), text);
    assert.ok(text.includes('}' + close + '\n    return 9;'), text);
    assert.ok(text.includes('label("東//口");'), text);
  }
  assert.match(show(rows('', '')), /if \( name == 9 \)\s+return 9;/);
}));

test('JS text: distinct quoted case and default must not collapse', () => withCaseTextJS((show) => {
  for (const [a, b] of [
    ['"東京"', '"大阪"'], ['"東京 大阪"', '"東京　大阪"'],
    ['"同じ", "赤"', '"同じ", "青"'], ['__hexlit0__', '"東京"'],
  ]) {
    const first = 'case 0: return label(' + a + ');';
    const last = 'default: return label(' + b + ');';
    const text = show(['    switch (name) {', '        ' + first, '        ' + last, '    }']);
    assert.ok(text.includes(first) && text.includes(last), text);
  }
}));

test('JS text: only stack case labels for genuinely equal quoted bodies', () => withCaseTextJS((show) => {
  const rows = ['東京', '大阪', '東京', '京都', '東京', '福岡'].map((city, i) =>
    '        case ' + i + ': return label("' + city + '");');
  const text = show(['    switch (name) {', ...rows, '        default: return label("福岡");', '    }']);
  assert.match(text, /case 0:\s+case 2:\s+case 4:\s+return label\("東京"\);/);
  assert.ok(text.includes(rows[1]) && text.includes(rows[3]), text);
  assert.doesNotMatch(text, /case 5:/);
  assert.match(text, /default: return label\("福岡"\);/);
}));

test('JS text: a comparison chain keeps each quoted return and its source row', () => withCaseTextJS((_, lines) => {
  const cities = ['東京', '大阪', '京都'];
  const body = cities.flatMap((city, i) => ['    if (name == ' + i + ')', '        return label("' + city + '");']);
  const source = ['int f(int name)', '{', ...body, '    return label("福岡");', '}'].map((raw, row) => ({
    row, text: raw.trim(), indent: raw.match(/^ */)[0].length / 4,
    kind: row === 0 ? 'sig' : raw.trim().startsWith('return') ? 'stmt' : 'ctrl',
  }));
  const out = lines(source);
  assert.equal(out.applied, true);
  for (const [i, city] of cities.entries()) {
    const item = out.lines.find((r) => r.text === 'case ' + i + ': return label("' + city + '");');
    assert.equal(item?.row, i * 2 + 3);
  }
}));

test('JS text: quoted range guards must match each other and the default', () => withCaseTextJS((show) => {
  const chain = [0, 1, 2].flatMap((i) => ['    if (name == ' + i + ')', '        return ' + i + ';']);
  for (const [low, high] of [['春', '夏'], ['秋', '冬'], ['春', '春'], ['冬', '冬']]) {
    const text = show([
      '    if (name < 0)', '        return label("' + low + '");',
      '    if (name > 2)', '        return label("' + high + '");',
      ...chain, '    return label("冬");',
    ]);
    assert.ok(text.includes('default: return label("冬");'), text);
    for (const day of [low, high]) assert.ok(text.includes('return label("' + day + '");'), text);
    if (low === '冬' && high === '冬') assert.doesNotMatch(text, /if \(/);
  }
}));

test('JS case notes: preserve notes on either the test or its statement without merging two notes', () => withCaseTextJS((show) => {
  const notes = ['東 京', '大　阪', '京\u2028都', '神\u2029戸'];
  const make = (onIf, onReturn) => [0, 1, 2].flatMap((i) => [
    '    if (name == ' + i + ')' + (onIf ? ' // ' + notes[i] : ''),
    '        return label("色' + i + '");' + (onReturn ? ' // 印' + i : ''),
  ]).concat('    return label("他"); // ' + notes[3]);
  for (const onIf of [true, false]) {
    const text = show(make(onIf, !onIf));
    for (const i of [0, 1, 2]) {
      assert.ok(text.includes('case ' + i + ': return label("色' + i + '"); // ' + (onIf ? notes[i] : '印' + i)), text);
    }
    assert.ok(text.includes('default: return label("他"); // ' + notes[3]), text);
  }
  const dual = show(make(true, true));
  for (const i of [0, 1, 2]) assert.ok(dual.includes('// ' + notes[i]) && dual.includes('// 印' + i), dual);
}));

test('JS case notes: keep a noted range guard and a distinct note on the same default value', () => withCaseTextJS((show) => {
  const rows = [0, 1, 2].flatMap((i) => ['    if (name == ' + i + ')', '        return ' + i + ';']);
  for (const onIf of [true, false]) {
    const note = ' // 範囲外';
    const text = show(['    if (name < 0)' + (onIf ? note : ''), '        return 9;' + (onIf ? '' : note), ...rows, '    return 9;']);
    assert.ok(text.includes(note) && text.includes('default: return 9;'), text);
  }
  const text = show(['    switch (name) {', '        case 0: return 1; // 東',
    '        case 1: return 1; // 西', '        case 2: return 1;', '        default: return 1; // 西', '    }']);
  assert.ok(text.includes('case 0: return 1; // 東') && text.includes('default: return 1; // 西'), text);
  assert.doesNotMatch(text, /case [12]:/);
}));

test('JS case notes: a wrapped guard note does not move to its opposite branch', () => withCaseTextJS(() => {
  const rows = recsFrom(['    if (name != 9) {', '        if (name == 0)', '            return 1;',
    '        if (name == 1)', '            return 2;', '        return 3;', '    }']);
  rows[0].cmt = '// 9以外';
  rows[2].cmt = '// 南';
  rows[5].cmt = '// 北';
  rows[6].cmt = '// 終了';
  const guarded = structureLoops(rows) ?? rows;
  assert.equal(guarded.find((r) => r.cmt === '// 9以外')?.code, 'if (name != 9) {');
  rows[0].cmt = '';
  const result = structureLoops(rows);
  assert.ok(result);
  assert.deepEqual(result.filter((r) => r.cmt).map((r) => [r.code, r.cmt]),
    [['case 0: return 1;', '// 南'], ['default: return 3;', '// 北'], ['}', '// 終了']]);
}));
