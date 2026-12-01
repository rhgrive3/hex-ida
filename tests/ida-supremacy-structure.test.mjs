import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { structureStateMachine, structureLoops } from '../js/decompiler/ida-structure.js';
import { idaStyleText } from '../js/decompiler/ida-style.js';

function toRecs(lines) {
  return lines.map((line) => {
    const m = /^(\s*)(.*)$/.exec(line);
    const indent = Math.floor(m[1].length / 4);
    const code = m[2].trim();
    return {
      src: null,
      indent,
      code,
      lits: [],
      cmt: '',
      kind: 'stmt',
      blank: code === '',
      removed: false,
    };
  });
}

function renderRecs(recs) {
  return recs.map((r) => (r.blank ? '' : '    '.repeat(r.indent) + r.code)).join('\n');
}

function findExecTempBase() {
  for (const cand of [os.tmpdir(), process.cwd()]) {
    const probe = path.join(cand, `.hex_test_probe_${process.pid}_${Date.now()}`);
    try {
      fs.writeFileSync(probe, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      const res = spawnSync(probe, [], { timeout: 2000 });
      if (res.status === 0) return cand;
    } catch {
      // try next
    } finally {
      try { fs.unlinkSync(probe); } catch {}
    }
  }
  return null;
}

test('structureStateMachine handles Allman braces, braceless while, and combined state declaration', () => {
  const input = [
    '    unsigned int v2 = 0, __hex_state = 0u;',
    '    while ( __hex_state != 0xFFFFFFFFu )',
    '        switch ( __hex_state )',
    '        {',
    '        case 0u:',
    '            if ( x < 1 )',
    '                return 0;',
    '            v2 = x;',
    '            __hex_state = 1u; break;',
    '        case 1u:',
    '            v2 -= 1;',
    '            if ( v2 == 0 )',
    '                return 42;',
    '            __hex_state = 1u; break;',
    '        default:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        }',
    '    return v2;',
  ];
  const out = structureStateMachine(toRecs(input), 1, { isVoid: false });
  assert.ok(out, 'structureStateMachine should succeed on Allman/braceless while + combined decl');
  const text = renderRecs(out);
  assert.doesNotMatch(text, /__hex_state/, 'state variable must be eliminated');
  assert.match(text, /unsigned int v2 = 0;/, 'sibling declarator v2 must be preserved');
  assert.match(text, /while|do/, 'loop must be structured');
});

test('structureStateMachine handles braceless one-line if-return, prefix-xfer if, ternary xfer, and shared break', () => {
  const input = [
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            if (a < 0) return -1;',
    '            if (a == 0) { r = 10; __hex_state = 2u; break; }',
    '            __hex_state = (a > 5) ? 1u : 2u; break;',
    '        case 1u:',
    '            if (b != 0) {',
    '                r = 20;',
    '                __hex_state = 2u;',
    '            } else {',
    '                r = 30;',
    '                __hex_state = 0xFFFFFFFFu;',
    '            }',
    '            break;',
    '        case 2u:',
    '            return r;',
    '            break;',
    '        default:',
    '        }',
    '    }',
    '    return r;',
  ];
  const out = structureStateMachine(toRecs(input), 1, { isVoid: false });
  assert.ok(out, 'structureStateMachine should handle braceless if, prefix xfer, ternary xfer, shared break, empty default');
  const text = renderRecs(out);
  assert.doesNotMatch(text, /__hex_state/);
  assert.match(text, /r = 10;/);
  assert.match(text, /r = 20;/);
  assert.match(text, /r = 30;/);
});

test('structureStateMachine does not bail on non-void gotoForm when end block is not last in RPO', () => {
  // Irreducible 2-entry loop with an empty exit block in a non-void function
  const input = [
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            if (a == 0) { __hex_state = 1u; break; }',
    '            __hex_state = 2u; break;',
    '        case 1u:',
    '            x += 1;',
    '            if (x > 10) { __hex_state = 0xFFFFFFFFu; break; }',
    '            __hex_state = 2u; break;',
    '        case 2u:',
    '            x += 2;',
    '            if (x > 20) return x;',
    '            __hex_state = 1u; break;',
    '        default:',
    '            __hex_state = 0xFFFFFFFFu; break;',
    '        }',
    '    }',
  ];
  const out = structureStateMachine(toRecs(input), 1, { isVoid: false });
  assert.ok(out, 'irreducible non-void state machine should fall back to gotoForm without bailing');
  const text = renderRecs(out);
  assert.doesNotMatch(text, /__hex_state/);
  assert.doesNotMatch(text, /\breturn\s*;/, 'must not synthesize bare `return;` in non-void function');
});

test('structureLoops prunes bitmask-unreachable switch cases and rewrites switch-exit goto to break', () => {
  const cases = [];
  for (let i = 0; i < 64; i++) {
    const target = i === 0 ? 'loc_A4' : (i <= 7 ? `loc_${i}` : 'loc_A4');
    cases.push(`            case ${i}: goto ${target};`);
  }
  const input = [
    '    if (n >= 1) {',
    '        v4 = n & 7;',
    '        switch (v4) {',
    ...cases,
    '            default: return 0;',
    '        }',
    'loc_A4:',
    '        do {',
    '            sum += 1;',
    'loc_7:',
    '            sum += 2;',
    'loc_6:',
    '            sum += 3;',
    'loc_5:',
    '            sum += 4;',
    'loc_4:',
    '            sum += 5;',
    'loc_3:',
    '            sum += 6;',
    'loc_2:',
    '            sum += 7;',
    'loc_1:',
    '            sum += 8;',
    '            n -= 8;',
    '        } while (n > 0);',
    '    }',
    '    return sum;',
  ];
  const out = structureLoops(toRecs(input), { isVoid: false });
  assert.ok(out, 'structureLoops should simplify bitmask-guarded switch');
  const text = renderRecs(out);
  const gotos = (text.match(/\bgoto\b/g) || []).length;
  assert.equal(gotos, 0, `expected 0 gotos after Duff's device switch-do folding, got ${gotos}`);
  assert.match(text, /case 0:/, 'case 0 entry into folded do-while loop is preserved');
  assert.doesNotMatch(text, /case 8:/, 'bitmask-unreachable cases >= 8 must be pruned');
  assert.doesNotMatch(text, /loc_A4:/, 'unused post-switch label must be removed');
});

test('structureLoops drops cases matching default and stacks duplicate goto cases when unmasked', () => {
  const input = [
    '    switch (v2) {',
    '        case 0: goto loc_0;',
    '        case 1: goto loc_def;',
    '        case 2: goto loc_def;',
    '        case 3: goto loc_def;',
    '        case 10: goto loc_10;',
    '        case 11: goto loc_def;',
    '        case 20: goto loc_20;',
    '        default: goto loc_def;',
    '    }',
    'loc_0:',
    '    return 0;',
    'loc_10:',
    '    return 1;',
    'loc_20:',
    '    return 2;',
    'loc_def:',
    '    return -1;',
  ];
  const out = structureLoops(toRecs(input), { isVoid: false });
  assert.ok(out, 'structureLoops should eliminate all gotos in return-only switch');
  const text = renderRecs(out);
  assert.equal((text.match(/\bgoto\b/g) || []).length, 0, 'all return-only switch gotos should be eliminated');
  assert.doesNotMatch(text, /case 1:/, 'cases identical to default should be dropped');
  assert.match(text, /case 0:\s*return 0;/);
  assert.match(text, /case 10:\s*return 1;/);
  assert.match(text, /case 20:\s*return 2;/);
  assert.match(text, /default:\s*return -1;/);
});

test('structureLoops stacks duplicate non-default goto cases without pruning when unmasked', () => {
  const input = [
    '    switch (x) {',
    '        case 0: goto loc_work;',
    '        case 1: goto loc_other;',
    '        case 2: goto loc_work;',
    '        case 3: goto loc_work;',
    '        default: return -1;',
    '    }',
    'loc_other:',
    '    side_effect(1);',
    '    return 1;',
    'loc_work:',
    '    side_effect(2);',
    '    return 2;',
  ];
  const out = structureLoops(toRecs(input), { isVoid: false });
  assert.ok(out);
  const text = renderRecs(out);
  assert.match(text, /case 0:\n\s*case 2:\n\s*case 3:/, 'duplicate goto cases should stack together');
  assert.equal((text.match(/\bgoto\b/g) || []).length, 0, 'stacked single-ref return block should inline cleanly with 0 gotos');
});

test('structureLoops inlines multi-statement and pass-through-label return targets into switch cases', () => {
  const input = [
    '    switch (op) {',
    '        case 0: goto loc_add;',
    '        case 1: goto loc_mul_pre;',
    '        case 2: goto loc_branch;',
    '        default: return -1;',
    '    }',
    'loc_add:',
    '    return a + b;',
    'loc_mul_pre:',
    '    t = a;',
    'loc_mul:',
    '    return t * b;',
    'loc_branch:',
    '    t = a - 2;',
    '    if (t != 0)',
    '        return 99;',
    '    return 2;',
  ];
  const out = structureLoops(toRecs(input), { isVoid: false });
  assert.ok(out);
  const text = renderRecs(out);
  assert.equal((text.match(/\bgoto\b/g) || []).length, 0, 'all switch case return-block gotos should be eliminated');
  assert.match(text, /return a \+ b;/);
  assert.match(text, /return t \* b;/);
  assert.match(text, /return 99;/);
});

test('structured state machine and simplified switch compile and match original C semantics', { timeout: 60000 }, (t) => {
  const probe = spawnSync('clang', ['--version'], { encoding: 'utf8' });
  if (probe.status !== 0) return t.skip('host clang unavailable');
  const execBase = findExecTempBase();
  if (!execBase) return t.skip('no executable temp directory available');

  const rawC = `
int eval_sm(int a, int b)
{
    int r = 0;
    unsigned int v2 = 0, __hex_state = 0u;
    while ( __hex_state != 0xFFFFFFFFu )
        switch ( __hex_state )
        {
        case 0u:
            if ( a < 0 ) return -1;
            if ( a == 0 ) { r = 10; __hex_state = 2u; break; }
            v2 = (unsigned int)a;
            __hex_state = (a > 5) ? 1u : 2u; break;
        case 1u:
            if ( b != 0 )
            {
                r = (int)v2 + 20;
                __hex_state = 2u;
            }
            else
            {
                r = (int)v2 + 30;
                __hex_state = 0xFFFFFFFFu;
            }
            break;
        case 2u:
            return r + (int)v2;
        default:
            __hex_state = 0xFFFFFFFFu;
            break;
        }
    return r;
}
`;
  const styledC = idaStyleText(rawC, { hideCompilePrelude: false, hideHelpers: false }).code;
  assert.doesNotMatch(styledC, /__hex_state/, 'idaStyleText must eliminate __hex_state');

  const dir = fs.mkdtempSync(path.join(execBase, '.hex_struct_test_'));
  try {
    const driver = `#include <stdio.h>
int eval_sm(int a, int b);
int main(void) {
  int vals[] = {-5, -1, 0, 1, 5, 6, 10, 42};
  for (int i = 0; i < 8; i++)
    for (int j = 0; j < 2; j++)
      printf("%d\\n", eval_sm(vals[i], j));
  return 0;
}
`;
    fs.writeFileSync(path.join(dir, 'driver.c'), driver);
    fs.writeFileSync(path.join(dir, 'raw.c'), rawC);
    fs.writeFileSync(path.join(dir, 'styled.c'), styledC);
    const outputs = [];
    for (const v of ['raw', 'styled']) {
      const exe = path.join(dir, v);
      const cc = spawnSync('clang', ['-O0', '-w', '-o', exe, path.join(dir, 'driver.c'), path.join(dir, `${v}.c`)], { encoding: 'utf8' });
      assert.equal(cc.status, 0, `${v} must compile: ${cc.stderr}`);
      const run = spawnSync(exe, [], { encoding: 'utf8', timeout: 10000 });
      assert.equal(run.status, 0, `${v} must run`);
      outputs.push(run.stdout);
    }
    assert.equal(outputs[1], outputs[0], 'structured output must match raw state machine on all inputs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('structureStateMachine handles inline single-line for/block statements and noreturn calls without bailing', () => {
  const input = [
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            for (int __k = 0; __k < 4; ++__k) { dst[__k] = src[__k]; }',
    '            { uint32_t __t = a + 1; a = __t; }',
    '            if (a == 0) { __hex_state = 1u; break; }',
    '            __hex_state = 2u; break;',
    '        case 1u:',
    '            __stack_chk_fail();',
    '        case 2u: return a;',
    '        default:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        }',
    '    }',
    '    return 0;',
  ];
  const out = structureStateMachine(toRecs(input), 1, { isVoid: false });
  assert.ok(out, 'structureStateMachine must not bail on inline single-line for loops or noreturn cases');
  const text = renderRecs(out);
  assert.doesNotMatch(text, /__hex_state/);
  assert.match(text, /for \(int __k = 0; __k < 4; \+\+__k\)/);
  assert.match(text, /__stack_chk_fail\(\);/);
  assert.equal((text.match(/\bgoto\b/g) || []).length, 0);
});

test('structureLoops drops dead goto after noreturn call and unlocks if/else fold', () => {
  const input = [
    '    if (ptr != 0) {',
    '        res = 42;',
    '        goto LABEL_1;',
    '    }',
    'LABEL_2:',
    '    res = -1;',
    'LABEL_1:',
    '    if (canary != 0) {',
    '        __stack_chk_fail();',
    '        goto LABEL_2;',
    '    }',
    '    return res;',
  ];
  const out = structureLoops(toRecs(input), { isVoid: false });
  assert.ok(out);
  const text = renderRecs(out);
  assert.equal((text.match(/\bgoto\b/g) || []).length, 0, 'dead goto after noreturn and unlocked forward goto must both be eliminated');
  assert.doesNotMatch(text, /LABEL_2:/);
  assert.match(text, /__stack_chk_fail\(\);/);
});

test('structureLoops converts loop-exit goto to break and while-header goto to continue safely', () => {
  const input = [
    'L_head:',
    '    while (i < n) {',
    '        if (arr[i] < 0) {',
    '            goto L_after;',
    '        }',
    '        if (arr[i] == 0) {',
    '            i += 1;',
    '            goto L_head;',
    '        }',
    '        sum += arr[i];',
    '        i += 1;',
    '    }',
    'L_after:',
    '    return sum;',
  ];
  const out = structureLoops(toRecs(input), { isVoid: false });
  assert.ok(out);
  const text = renderRecs(out);
  assert.equal((text.match(/\bgoto\b/g) || []).length, 0, 'loop exit and while-header gotos should become break/continue');
  assert.match(text, /\bbreak;/);
  assert.match(text, /\bcontinue;/);
  assert.doesNotMatch(text, /L_head:|L_after:/);
});

test('structureLoops does not misconvert do-while top label goto into continue or switch goto into loop break', () => {
  const input = [
    'L_top:',
    '    do {',
    '        switch (x) {',
    '            case 1: goto L_out;',
    '            default: break;',
    '        }',
    '        if (flag) {',
    '            goto L_top;',
    '        }',
    '        x -= 1;',
    '    } while (x > 0);',
    'L_out:',
    '    finalize_value(x);',
    '    return x;',
  ];
  const out = structureLoops(toRecs(input), { isVoid: false });
  const text = out ? renderRecs(out) : input.join('\n');
  assert.match(text, /goto L_top;/, 'do-while top label goto must NOT become continue (which tests condition)');
  assert.match(text, /case 1:\s*goto L_out;/, 'goto inside nested switch must NOT become break (which would only break switch)');
});

test('structureLoops eliminates stacked fallthrough gotos, cross-brace if-goto, and short stack-slot return blocks', () => {
  const input = [
    '    if (a > 0) {',
    '        if (b == 0) {',
    '            r = 1;',
    '            goto L_done;',
    '        }',
    '        r = 2;',
    '        goto L_done;',
    '    }',
    'L_extra:',
    'L_done:',
    '    if (r < 0) {',
    '        goto L_ret;',
    '    }',
    '    return r;',
    'L_ret:',
    '    x0 = *(uint32_t *)((uintptr_t)sp + 0x1C);',
    '    sp += 0x20;',
    '    return x0;',
  ];
  const out = structureLoops(toRecs(input), { isVoid: false });
  assert.ok(out);
  const text = renderRecs(out);
  assert.equal((text.match(/\bgoto\b/g) || []).length, 0, 'all gotos should be eliminated');
  assert.match(text, /sp \+= 0x20;/);
});

test('structureLoops prunes unsigned CMP+B.HI range-guarded switch cases and moves single-ref block with inline flag expr', () => {
  const input = [
    '    { uint32_t __ca = (uint32_t)v2, __cb = (uint32_t)3; uint32_t __cr = __ca - __cb; __hex_nzcv = (__ca >= __cb ? 2u : 0u) | (__cr == 0u ? 4u : 0u); }',
    '    if (!((__hex_nzcv & 2u) != 0u && (__hex_nzcv & 4u) == 0u)) {',
    '        v3 = (uint32_t)v2;',
    '        switch ((uint64_t)v3) {',
    '            case 0: return 10;',
    '            case 1: goto loc_1;',
    '            case 2: return 20;',
    '            case 3: return 30;',
    '            case 4: goto loc_1;',
    '            case 5: return 99;',
    '            default: return 0;',
    '        }',
    '    }',
    '    return -1;',
    'loc_1:',
    '    { uint32_t __ca = (uint32_t)v1, __cb = (uint32_t)2; __hex_nzcv = (__ca == __cb ? 4u : 0u); }',
    '    return (__hex_nzcv & 4u) != 0u ? 2 : 1;',
  ];
  const out = structureLoops(toRecs(input), { isVoid: false });
  assert.ok(out);
  const text = renderRecs(out);
  assert.equal((text.match(/\bgoto\b/g) || []).length, 0, 'unreachable case 4 pruned and loc_1 moved into case 1');
  assert.doesNotMatch(text, /case 4:|case 5:/, 'cases above unsigned range bound 3 must be pruned');
  assert.match(text, /case 1:/);
});

test('structureLoops passLoopGotoToBreakContinue handles Allman inner switch/while without ReferenceError or mis-rewrite', () => {
  const input = [
    'L_head:',
    '    while (v1 > 0) {',
    '        switch (v2)',
    '        {',
    '        case 1:',
    '            goto L_exit;',
    '        case 2:',
    '            goto L_head;',
    '        default:',
    '            break;',
    '        }',
    '        while (v3 > 0)',
    '        {',
    '            if (v4) goto L_exit;',
    '            if (v5) goto L_head;',
    '            v3--;',
    '        }',
    '        if (v6) goto L_exit;',
    '        v1--;',
    '    }',
    'L_exit:',
    '    return v1;',
  ];
  const out = structureLoops(toRecs(input), { isVoid: false });
  assert.ok(out);
  const text = renderRecs(out);
  // goto L_exit inside Allman switch and Allman inner while must NOT become break;
  assert.match(text, /case 1:[\s\S]*?goto L_exit;/, 'goto L_exit inside Allman switch must stay goto');
  assert.match(text, /if \(v4\) goto L_exit;/, 'goto L_exit inside Allman inner while must stay goto');
  assert.match(text, /if \(v5\) goto L_head;/, 'goto L_head inside Allman inner while must stay goto');
  // goto L_head inside Allman switch can safely become continue; and outer goto L_exit becomes break;
  assert.match(text, /case 2:[\s\S]*?continue;/, 'goto L_head inside Allman switch becomes continue');
  assert.match(text, /if \(v6\) break;/, 'outer loop goto L_exit becomes break');
});
