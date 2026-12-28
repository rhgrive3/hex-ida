import test from 'node:test';
import assert from 'node:assert/strict';

import { dropStackProtector, promoteStackSlots } from '../../js/decompiler/ida-frame.js';
import { idaStyleLines, idaStyleText } from '../../js/decompiler/ida-style.js';

const PRELUDE = `#include <stddef.h>
typedef __UINT64_TYPE__ uint64;
typedef __UINT64_TYPE__ uint64_t;
typedef __UINT32_TYPE__ uint32_t;
typedef __INT32_TYPE__ int32_t;
typedef __UINT16_TYPE__ uint16_t;
typedef __UINT8_TYPE__ uint8_t;
typedef __UINTPTR_TYPE__ uintptr_t;
`;

const ida = (src) => idaStyleText(PRELUDE + src).code;
const noComments = (s) => s.replace(/\/\/[^\n]*/g, "");

function makeRecs(lines) {
  return lines.map((line) => {
    const trimmed = line.trim();
    const indent = Math.floor(/^ */.exec(line)[0].length / 4);
    const kind = /^(?:uint|int|float|double)\w*\s+\w+/.test(trimmed) ? 'decl' : 'stmt';
    return { code: trimmed, indent, kind, blank: !trimmed, removed: false, lits: [], cmt: '' };
  });
}

// ============================================================================
// Positive tests: safe rewrites that preserve semantics
// ============================================================================

test('promotes isolated stack slots to locals and drops the emulated frame', () => {
  const out = ida(`int add_slots(uint64 a1, uint64 a2)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = a1;
    uint64 x1 = a2;
    uint64 x8 = 0;
    sp = sp - 32;
    *(uint32_t *)((uintptr_t)(sp) + 12) = (uint32_t)x0;
    *(uint32_t *)((uintptr_t)(sp) + 8) = (uint32_t)x1;
    x8 = *(uint32_t *)((uintptr_t)(sp) + 12);
    x0 = (uint32_t)(x8 + *(uint32_t *)((uintptr_t)(sp) + 8));
    sp = sp + 32;
    return (int32_t)x0;
}`);
  assert.doesNotMatch(noComments(out), /__hex_stack_frame|\bsp\b|stack_buf/);
  assert.match(out, /return/);
});

test('dropStackProtector removes forward check with trailing return and hex canary offset', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 0x90;',
    '    x2 = *(uint64 *)(uintptr_t)global_13FE8;',
    '    *(uint64 *)((uintptr_t)(sp) + 0x88) = x2;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = (uint32_t)x0;',
    '    x3 = *(uint64 *)((uintptr_t)(sp) + 0x88);',
    '    x2 = *(uint64 *)(uintptr_t)global_13FE8;',
    '    x3 = x3 - x2;',
    '    if (x3 != 0) {',
    '        x0 = __stack_chk_fail();',
    '        return 0;',
    '    }',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '    sp = sp + 0x90;',
    '    return (int32_t)x0;',
  ]);
  const res = dropStackProtector(body);
  assert.ok(res, 'should drop stack protector');
  const joined = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /__stack_chk_fail|0x88/);
  assert.match(joined, /\*\(uint32_t \*\)\(\(uintptr_t\)\(sp\) \+ 16\)/);
});

test('dropStackProtector unwraps inverted if (v == 0) { epilogue } __stack_chk_fail()', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    x2 = *(uint64 *)(uintptr_t)global_13FE8;',
    '    *(uint64 *)((uintptr_t)(sp) + 40) = x2;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = (uint32_t)x0;',
    '    x3 = *(uint64 *)((uintptr_t)(sp) + 40);',
    '    x3 = x3 - x2;',
    '    if (x3 == 0) {',
    '        x0 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '        sp = sp + 48;',
    '        return (int32_t)x0;',
    '    }',
    '    __stack_chk_fail();',
  ]);
  const res = dropStackProtector(body);
  assert.ok(res, 'should unwrap inverted stack protector');
  const joined = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /__stack_chk_fail|if \(x3 == 0\)|\+ 40/);
  const ret = res.find((r) => r.code === 'return (int32_t)x0;');
  assert.equal(ret.indent, 1, 'unwrapped epilogue must be dedented back to body indent');
});

test('promotes constant-frame functions containing labels and goto', () => {
  const out = ida(`int goto_frame(uint64 a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = a1;
    uint64 x8 = 0;
    sp = sp - 32;
    *(uint32_t *)((uintptr_t)(sp) + 16) = (uint32_t)x0;
    if ((int32_t)x0 == 0) goto L_DONE;
    x8 = *(uint32_t *)((uintptr_t)(sp) + 16);
    *(uint32_t *)((uintptr_t)(sp) + 16) = (uint32_t)(x8 + 1);
L_DONE:
    x0 = *(uint32_t *)((uintptr_t)(sp) + 16);
    sp = sp + 32;
    return (int32_t)x0;
}`);
  assert.doesNotMatch(noComments(out), /__hex_stack_frame|\bsp\b/);
});

test('promotes constant-frame __hex_state switch when case 0u is never re-entered', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint32_t __hex_state = 0u;',
    '    while (1) {',
    '        switch (__hex_state) {',
    '        case 0u: /* entry */',
    '            sp = sp - 48;',
    '            *(uint64 *)((uintptr_t)(sp) + 16) = x0;',
    '            __hex_state = 1u;',
    '            break;',
    '        case 1u: /* exit */',
    '            x0 = *(uint64 *)((uintptr_t)(sp) + 16);',
    '            sp = sp + 48;',
    '            return x0;',
    '        }',
    '    }',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res, 'should promote state-machine constant frame');
  const joined = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /__hex_stack_frame|\bsp\b/);
  assert.match(joined, /local_frame_10/);
});

test('folds adjacent base offset chain (sp + 88; x0 = x0 - 48) into frame array', () => {
  const out = ida(`extern uint64 consume(uint64);
int offset_chain(uint64 a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = a1;
    uint64 x8 = 0;
    sp = sp - 80;
    *(uint32_t *)((uintptr_t)(sp) + 24) = (uint32_t)x0;
    x0 = sp + 88;
    x0 = x0 - 48;
    x8 = consume(x0);
    x0 = (uint32_t)(x8 + *(uint32_t *)((uintptr_t)(sp) + 24));
    sp = sp + 80;
    return (int32_t)x0;
}`);
  assert.doesNotMatch(noComments(out), /__hex_stack_frame|\bsp\b/);
  assert.match(out, /stack_buf/);
});

test('resolves non-escaping local offset alias in a single basic block without creating stack_buf', () => {
  const out = ida(`int local_alias(uint64 a1, uint64 a2)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = a1;
    uint64 x1 = a2;
    uint64 x2 = 0;
    sp = sp - 48;
    x2 = sp + 16;
    *(uint32_t *)(uintptr_t)x2 = (uint32_t)x0;
    *(uint32_t *)((uintptr_t)(x2) + 4) = (uint32_t)x1;
    x2 = 0;
    x0 = (uint32_t)(*(uint32_t *)((uintptr_t)(sp) + 16) + *(uint32_t *)((uintptr_t)(sp) + 20));
    sp = sp + 48;
    return (int32_t)x0;
}`);
  assert.doesNotMatch(noComments(out), /__hex_stack_frame|\bsp\b|stack_buf/);
});

test('handles negative pointer dereference alongside escaped buffer by keeping non-spill slots in stack_buf', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 64;',
    '    *(uint64 *)(uintptr_t)sp = x29;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = (uint32_t)x0;',
    '    *(uint32_t *)((uintptr_t)(sp) + 32) = (uint32_t)x1;',
    '    x0 = sp + 32;',
    '    x1 = helper(x0);',
    '    x2 = *(uint32_t *)((uintptr_t)(x1) - 4);',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '    x29 = *(uint64 *)(uintptr_t)sp;',
    '    sp = sp + 64;',
    '    return (int32_t)(x0 + x2);',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res, 'should promote spills and keep non-spills in stack_buf');
  const joined = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /__hex_stack_frame|\bsp\b/);
  // Because x1 is dereferenced at -4, slot sp+16 MUST NOT be separated from stack_buf
  assert.match(joined, /uint32_t stack_buf\[12\] = \{0\};/);
  assert.doesNotMatch(joined, /local_frame_10/, 'slot below escape must stay in stack_buf when negative deref exists');
  assert.match(joined, /local_frame_0/, 'callee-saved x29 spill may still be promoted');
});

// ============================================================================
// Negative tests: must NOT rewrite when semantics could change
// ============================================================================

test('does NOT separate slots at or above an escaped buffer address', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    *(uint32_t *)((uintptr_t)(sp) + 8) = (uint32_t)x0;',
    '    *(uint32_t *)((uintptr_t)(sp) + 24) = (uint32_t)x1;',
    '    x0 = sp + 16;',
    '    fill(x0);',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 24);',
    '    x1 = *(uint32_t *)((uintptr_t)(sp) + 8);',
    '    sp = sp + 48;',
    '    return (int32_t)(x0 + x1);',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /local_frame_8/, 'slot strictly below escape is safe to promote');
  assert.doesNotMatch(joined, /local_frame_18/, 'slot above escaped sp+16 must stay inside stack_buf');
  assert.match(joined, /uint32_t stack_buf\[8\] = \{0\};/);
  assert.match(joined, /stack_buf\[2\]/);
});

test('does NOT promote partially overlapping stack accesses to separate locals', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 32;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = (uint32_t)x0;',
    '    x1 = *(uint16_t *)((uintptr_t)(sp) + 18);',
    '    sp = sp + 32;',
    '    return (int32_t)x1;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /local_frame_10|local_frame_12/, 'overlapping slots must remain contiguous memory');
  assert.match(joined, /uint8_t stack_buf\[4\] = \{0\};/);
});

test('does NOT promote mixed int/float accesses at the same offset', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 32;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = (uint32_t)x0;',
    '    s0 = *(float *)((uintptr_t)(sp) + 16);',
    '    sp = sp + 32;',
    '    return s0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /local_frame_10/, 'bit-punning int/float slot must stay in stack_buf');
  assert.match(joined, /uint8_t stack_buf\[4\] = \{0\};/);
});

test('bails when an escaped frame pointer is stepped downwards', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = (uint32_t)x0;',
    '    x1 = sp + 32;',
    '    x2 = x1 - 16;',
    '    x0 = *(uint32_t *)(uintptr_t)x2;',
    '    sp = sp + 48;',
    '    return (int32_t)x0;',
  ]);
  assert.equal(promoteStackSlots(body, 1), null, 'downward arithmetic on frame pointer must bail');
});

test('bails on dynamic stack allocation (alloca / VLA)', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 32;',
    '    sp = sp - x0;',
    '    *(uint32_t *)(uintptr_t)sp = 1;',
    '    return 0;',
  ]);
  assert.equal(promoteStackSlots(body, 1), null, 'dynamic sp subtraction must bail');
});

test('bails on __hex_state switch when case 0u can be re-entered', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint32_t __hex_state = 0u;',
    '    while (1) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            sp = sp - 32;',
    '            *(uint32_t *)((uintptr_t)(sp) + 16) = (uint32_t)x0;',
    '            __hex_state = 1u;',
    '            break;',
    '        case 1u:',
    '            if (x1 != 0) { __hex_state = 0u; break; }',
    '            x0 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '            sp = sp + 32;',
    '            return (int32_t)x0;',
    '        }',
    '    }',
  ]);
  assert.equal(promoteStackSlots(body, 1), null, 're-entrant case 0u changes frame depth and must bail');
});

test('bails when a goto/label function has a label before prologue sp adjustment', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    'L_TOP:',
    '    sp = sp - 32;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = (uint32_t)x0;',
    '    if (x0 != 0) goto L_TOP;',
    '    sp = sp + 32;',
    '    return 0;',
  ]);
  assert.equal(promoteStackSlots(body, 1), null, 'label before prologue sp -= C must bail');
});

test('does NOT fold a local offset alias when the alias escapes to a function call', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    x2 = sp + 16;',
    '    *(uint32_t *)(uintptr_t)x2 = (uint32_t)x0;',
    '    mutate(x2);',
    '    x2 = 0;',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '    sp = sp + 48;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /stack_buf/, 'escaped alias must keep slot in stack_buf');
  assert.doesNotMatch(joined, /local_frame_10/, 'aliased slot must not be promoted to a disconnected local');
});

test('dropStackProtector leaves non-canary checks and live tested registers intact', () => {
  const nonCanary = makeRecs([
    '    if (x3 == 0) {',
    '        return 1;',
    '    }',
    '    abort();',
  ]);
  assert.equal(dropStackProtector(nonCanary), null, 'non-__stack_chk_fail must not be touched');

  const liveReg = makeRecs([
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    x3 = *(uint64 *)((uintptr_t)(sp) + 24);',
    '    if (x3 != 0) {',
    '        __stack_chk_fail();',
    '    }',
    '    return (int32_t)x3;',
  ]);
  const res = dropStackProtector(liveReg);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /__stack_chk_fail/);
  assert.match(joined, /x3 = \*\(uint64 \*\)\(\(uintptr_t\)\(sp\) \+ 24\);/, 'load must remain when x3 is still read later');
});

// ============================================================================
// Wave 2: Partial stack slot promotion (bounded escapes) & typed stack_buf
// ============================================================================

test('partially promotes independent scalar slots above a bounded pthread_join escape', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 64;',
    '    *(uint32_t *)((uintptr_t)(sp) + 48) = (uint32_t)x0;',
    '    x1 = sp + 16;',
    '    x0 = pthread_join(x2, x1);',
    '    x8 = *(uint64 *)((uintptr_t)(sp) + 16);',
    '    x9 = *(uint32_t *)((uintptr_t)(sp) + 48);',
    '    sp = sp + 64;',
    '    return (int32_t)(x8 + x9);',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /local_frame_30/, 'scalar above bounded 8-byte pthread_join slot must be promoted');
  assert.doesNotMatch(joined, /local_frame_10/, 'escaped pthread_join slot must be a BYREF variable, not a non-escaped local_frame');
  assert.match(joined, /uint64 local_var_10 = 0;/, 'remaining single-width 8-byte slot becomes BYREF typed scalar local_var_10');
  assert.match(joined, /x1 = \(uintptr_t\)\(&local_var_10\);/, 'escaped pthread_join slot passes &local_var_10');
  assert.match(joined, /x8 = local_var_10;/, 'direct read from BYREF scalar local_var_10');
  assert.doesNotMatch(joined, /stack_buf/, 'no monolithic stack_buf needed when all slots are typed locals');
});

test('partially promotes scalars around bounded pipe(fds) and constant-size memcpy with dead return', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 64;',
    '    *(uint32_t *)((uintptr_t)(sp) + 40) = (uint32_t)x0;',
    '    x0 = sp + 16;',
    '    x0 = pipe(x0);',
    '    x8 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '    x9 = *(uint32_t *)((uintptr_t)(sp) + 20);',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 40);',
    '    sp = sp + 64;',
    '    return (int32_t)(x0 + x8 + x9);',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /local_frame_28/, 'scalar above 8-byte pipe(fds) must be promoted');
  assert.match(joined, /uint32_t stack_buf_1\[2\] = \{0\};/, 'pipe fds[2] becomes disjoint typed uint32_t stack_buf_1[2]');
  assert.match(joined, /x0 = \(uintptr_t\)\(stack_buf_1\);/);
  assert.match(joined, /stack_buf_1\[0\]/);
  assert.match(joined, /stack_buf_1\[1\]/);
});

test('does NOT treat pthread_create arg 3 (thread payload) as bounded', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 64;',
    '    *(uint32_t *)((uintptr_t)(sp) + 40) = (uint32_t)x0;',
    '    x3 = sp + 16;',
    '    x0 = pthread_create(x1, 0, x2, x3);',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 40);',
    '    sp = sp + 64;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /local_frame_28/, 'slot above unbounded pthread_create payload must NOT be promoted');
});

test('promotes single-width aligned stack_buf to typed array and rewrites scaled dynamic indexing', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    *(uint32_t *)((uintptr_t)(sp) + 44) = (uint32_t)x0;',
    '    x9 = sp + 4;',
    '    *(uint32_t *)((uintptr_t)(x9) + (x10 << 2)) = (uint32_t)x8;',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 24);',
    '    sp = sp + 48;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t stack_buf\[11\] = \{0\};/);
  assert.match(joined, /stack_buf\[x10\] = \(uint32_t\)x8;/);
  assert.match(joined, /stack_buf\[5\]/);
  assert.match(joined, /stack_buf\[10\]/);
});

test('promotes aligned-size memset buffer with uniform 32-bit reads into typed stack_buf_1[4]', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    x0 = sp + 16;',
    '    memset(x0, 0, 16);',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '    sp = sp + 48;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t stack_buf_1\[4\] = \{0\};/, 'aligned 16-byte memset with uint32_t reads promotes to uint32_t stack_buf_1[4]');
  assert.match(joined, /x0 = \(uintptr_t\)\(stack_buf_1\);/);
  assert.match(joined, /memset\(x0, 0, 16\);/);
  assert.match(joined, /x0 = stack_buf_1\[0\];/);
});

test('folds local frame alias across nested if block when dead afterwards', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 32;',
    '    *(uint32_t *)((uintptr_t)(sp) + 8) = (uint32_t)x0;',
    '    x19 = sp + 8;',
    '    x8 = *(uint32_t *)(uintptr_t)x19;',
    '    if (x8 != 0) {',
    '        *(uint32_t *)(uintptr_t)x19 = (uint32_t)x1;',
    '    }',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 8);',
    '    sp = sp + 32;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /stack_buf|__hex_stack_frame|\bsp\b/);
  assert.match(joined, /local_frame_8/);
});

// ---------------------------------------------------------------------------
// Wave 3: Direct negative-sp frames, goto/tail canary checks, register-sized
// bounded calls, and dominant-width aligned typed-array promotion
// ---------------------------------------------------------------------------

test('promotes direct negative-offset sp frame without sp adjustment (including u64 wraparound)', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[65536] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + 4096);',
    '    *(uint64_t *)(uintptr_t)(sp - 32) = local_x29;',
    '    *(uint64_t *)(uintptr_t)(sp - 24) = local_x30;',
    '    *(uint64_t *)(uintptr_t)(sp + 18446744073709551608) = x0;',
    '    x1 = *(uint64_t *)(uintptr_t)((sp + 0xFFFFFFFFFFFFFFE0) + 24);',
    '    return x1;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /__hex_stack_frame|\bsp\b|stack_buf/);
  assert.match(joined, /local_frame_(?:m8|18)/);
});

test('promotes constant-frame function with inline tail-call return after sp += C', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    *(uint32_t *)((uintptr_t)(sp) + 12) = (uint32_t)x0;',
    '    if (x0 == 0) {',
    '        sp = sp + 48;',
    '        perror("err"); return 0;',
    '    }',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 12);',
    '    sp = sp + 48;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /__hex_stack_frame|\bsp\b|stack_buf/);
  assert.match(joined, /local_frame_C/);
});

test('dropStackProtector removes goto-based and if/else tail-fallthrough __stack_chk_fail checks', () => {
  const gotoBody = makeRecs([
    '    *(uint64 *)((uintptr_t)(sp) + 40) = x1;',
    '    x3 = *(uint64 *)((uintptr_t)(sp) + 40);',
    '    x3 = x3 - x2;',
    '    if (x3 != 0)',
    '        goto LABEL_1;',
    '    return 0;',
    'LABEL_1:',
    '    x0 = __stack_chk_fail();',
    '    goto LABEL_2;',
  ]);
  const res1 = dropStackProtector(gotoBody);
  assert.ok(res1);
  const j1 = res1.map((r) => r.code).join('\n');
  assert.doesNotMatch(j1, /__stack_chk_fail|LABEL_1/);

  const tailBody = makeRecs([
    '    *(uint64 *)((uintptr_t)(sp) + 40) = x1;',
    '    if (x0 == 0) {',
    '        x3 = *(uint64 *)((uintptr_t)(sp) + 40);',
    '        x3 = x3 - x2;',
    '        if (x3 == 0) {',
    '            return 1;',
    '        }',
    '    } else {',
    '        x3 = *(uint64 *)((uintptr_t)(sp) + 40);',
    '        x3 = x3 - x2;',
    '        if (x3 == 0)',
    '            return 2;',
    '    }',
    '    __stack_chk_fail();',
  ]);
  const res2 = dropStackProtector(tailBody);
  assert.ok(res2);
  const j2 = res2.map((r) => r.code).join('\n');
  assert.doesNotMatch(j2, /__stack_chk_fail/);
  assert.match(j2, /return 1;/);
  assert.match(j2, /return 2;/);
});

test('resolves constant size from preceding register assignment in bounded calls', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = 1;',
    '    *(uint32_t *)((uintptr_t)(sp) + 32) = (uint32_t)x0;',
    '    x3 = sp + 16;',
    '    x4 = 4;',
    '    x0 = setsockopt(x0, 1, 2, x3, x4);',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 32);',
    '    sp = sp + 48;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /local_frame_20/, 'scalar above register-sized bounded setsockopt should promote');
  assert.match(joined, /uint32_t local_var_10 = 0;/, '4-byte setsockopt optval becomes BYREF typed scalar local_var_10');
  assert.match(joined, /local_var_10 = 1;/);
  assert.match(joined, /x3 = \(uintptr_t\)\(&local_var_10\);/);
  assert.doesNotMatch(joined, /stack_buf/);
});

test('promotes aligned {4,8}-byte multi-width stack_buf to dominant typed array while keeping 8-byte accesses intact', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    *(uint32_t *)((uintptr_t)(sp) + 8) = (uint32_t)x0;',
    '    *(uint32_t *)((uintptr_t)(sp) + 12) = (uint32_t)x1;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = 0;',
    '    *(uint64 *)((uintptr_t)(sp) + 24) = x2;',
    '    x0 = sp + 8;',
    '    worker(x0);',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '    x1 = *(uint64 *)((uintptr_t)(sp) + 24);',
    '    sp = sp + 48;',
    '    return x0 + x1;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t stack_buf\[10\] = \{0\};/);
  assert.match(joined, /stack_buf\[0\]/);
  assert.match(joined, /stack_buf\[2\]/);
  assert.match(joined, /\*\(uint64 \*\)\(stack_buf \+ 4\)/);
});

test('does NOT mark stack_buf byte-oriented when holding reg is merely overwritten by printf return value', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 32;',
    '    *(uint32_t *)((uintptr_t)(sp) + 8) = (uint32_t)x0;',
    '    *(uint32_t *)((uintptr_t)(sp) + 12) = (uint32_t)x1;',
    '    x0 = sp + 8;',
    '    consume_ints(x0);',
    '    x0 = printf("done\\n");',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 12);',
    '    sp = sp + 32;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t stack_buf\[6\] = \{0\};/);
  assert.match(joined, /stack_buf\[1\]/);
});

// ---------------------------------------------------------------------------
// Wave 4: Aligned void* mem-init typed stack_buf, self-overwriting scaled
// dynamic indexing, nested-block kill liveness, nested offset chains & dead
// address phis, and safe post-incremented loop pointer derefs
// ---------------------------------------------------------------------------

test('promotes aligned stack_buf to typed array when initialized via aligned-size memcpy/memset', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    x0 = sp + 16;',
    '    x1 = (uintptr_t)(&global_src);',
    '    x2 = 16;',
    '    x0 = (uint64)(uintptr_t)memcpy((void *)(uintptr_t)x0, (const void *)(uintptr_t)x1, (size_t)x2);',
    '    x8 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '    x9 = *(uint32_t *)((uintptr_t)(sp) + 20);',
    '    *(uint32_t *)((uintptr_t)(sp) + 24) = (uint32_t)(x8 + x9);',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 24);',
    '    sp = sp + 48;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t stack_buf_1\[4\] = \{0\};/);
  assert.match(joined, /x0 = \(uintptr_t\)\(stack_buf_1\);/);
  assert.match(joined, /stack_buf_1\[0\]/);
  assert.match(joined, /stack_buf_1\[1\]/);
  assert.match(joined, /stack_buf_1\[2\] = \(uint32_t\)\(x8 \+ x9\);/);
});

test('does NOT type-promote stack_buf when memcpy size is unaligned', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    x0 = sp + 16;',
    '    x1 = (uintptr_t)(&global_src);',
    '    x2 = 13;',
    '    x0 = (uint64)(uintptr_t)memcpy((void *)(uintptr_t)x0, (const void *)(uintptr_t)x1, (size_t)x2);',
    '    x8 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '    x9 = *(uint32_t *)((uintptr_t)(sp) + 20);',
    '    sp = sp + 48;',
    '    return (int32_t)(x8 + x9);',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /struct \{ uint32_t f0; uint32_t f4; uint8_t _pad_end\[5\]; \} local_s_10 = \{0\};/, 'unaligned 13-byte memcpy becomes exact 13-byte BYREF struct with trailing padding');
  assert.match(joined, /x0 = \(uintptr_t\)\(&local_s_10\);/);
  assert.match(joined, /x8 = local_s_10\.f0;/);
  assert.match(joined, /x9 = local_s_10\.f4;/);
  assert.doesNotMatch(joined, /uint32_t stack_buf/, 'must not widen unaligned 13-byte region into a 16-byte uint32_t array');
});

test('rewrites self-overwriting scaled dynamic load alias into typed array indexing', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = (uint32_t)x0;',
    '    *(uint32_t *)((uintptr_t)(sp) + 20) = (uint32_t)x1;',
    '    x8 = sp + 16;',
    '    x8 = *(uint32_t *)((uintptr_t)(x8) + (x9 * 4));',
    '    sp = sp + 48;',
    '    return (int32_t)x8;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t stack_buf\[8\] = \{0\};/);
  assert.match(joined, /x8 = stack_buf\[x9\];/);
  assert.doesNotMatch(joined, /x8 = \(uintptr_t\)\(stack_buf\);/);
});

test('promotes scalar slots around bounded waitpid when pointer reg is overwritten inside nested if', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    *(uint32_t *)((uintptr_t)(sp) + 20) = (uint32_t)x0;',
    '    x1 = sp + 12;',
    '    x0 = waitpid(x0, x1, 0);',
    '    if ((uint32_t)x0 != 0) {',
    '        x1 = 7;',
    '        x0 = printf("%d", x1);',
    '        return (int32_t)x0;',
    '    }',
    '    x1 = 9;',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 20);',
    '    sp = sp + 48;',
    '    return (int32_t)(x0 + x1);',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /local_frame_14/, 'independent scalar above bounded waitpid should promote');
  assert.match(joined, /uint32_t local_var_C = 0;/);
  assert.match(joined, /x1 = \(uintptr_t\)\(&local_var_C\);/);
});

test('normalizes 3-level nested sp offset chains and drops dead phi address assignments', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    *(uint64_t *)(uintptr_t)(sp - 24) = x0;',
    '    x1 = *(uint64_t *)(uintptr_t)(((sp - 64) + 48) - 8);',
    '    phi_304 = sp - 64;',
    '    return x1;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /stack_buf|\bsp\b|phi_304/);
  assert.match(joined, /local_frame_(?:m18|8)/);
});

test('does NOT treat nested call inside __printf_chk or post-incremented loop pointer as blocking typed stack_buf', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = (uint32_t)x0;',
    '    *(uint32_t *)((uintptr_t)(sp) + 20) = (uint32_t)x1;',
    '    x3 = sp + 16;',
    '    x0 = __printf_chk(1, "%d", helper(x3, 2));',
    '    x0 = 1;',
    '    do {',
    '        x1 = x3 + ((uint64_t)x0 << 2);',
    '        x0 = x0 + 1;',
    '        x2 = *(uint32_t *)((uintptr_t)(x1) - 4);',
    '    } while (x0 != 3);',
    '    sp = sp + 48;',
    '    return (int32_t)x2;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t stack_buf\[8\] = \{0\};/);
  assert.match(joined, /stack_buf\[0\]/);
  assert.match(joined, /stack_buf\[1\]/);
});

// ---------------------------------------------------------------------------
// Wave 5: Register-copy bounded calls, arg-index-aware byte-oriented calls,
// indirect-only typed stack_buf, two-step/strided dynamic indexing,
// disjoint bounded sub-region splitting, and pre-shifted post-inc loop ptrs
// ---------------------------------------------------------------------------

test('promotes scalar slots around bounded call when pointer is copied to another reg (x0 = sp + C; x3 = x0)', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    *(uint32_t *)((uintptr_t)(sp) + 20) = (uint32_t)x0;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = 1;',
    '    x0 = sp + 16;',
    '    x4 = 4;',
    '    x3 = x0;',
    '    x2 = 2;',
    '    x1 = 1;',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 20);',
    '    x0 = setsockopt(x0, x1, x2, x3, x4);',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 20);',
    '    sp = sp + 48;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /local_frame_14/, 'independent scalar above register-copied setsockopt must promote');
  assert.match(joined, /uint32_t local_var_10 = 0;/, 'register-copied 4-byte setsockopt optval becomes BYREF scalar local_var_10');
  assert.match(joined, /local_var_10 = 1;/);
  assert.match(joined, /x0 = \(uintptr_t\)\(&local_var_10\);/);
  assert.doesNotMatch(joined, /stack_buf/);
});

test('does NOT mark stack_buf byte-oriented for sscanf output args (>= 2) or __printf_chk value args (>= 2)', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 32;',
    '    x2 = sp + 12;',
    '    x3 = sp + 8;',
    '    x0 = sscanf(x0, x1, x2, x3);',
    '    x8 = *(uint32_t *)((uintptr_t)(sp) + 12);',
    '    x9 = *(uint32_t *)((uintptr_t)(sp) + 8);',
    '    x0 = (uint32_t)(x8 + x9);',
    '    sp = sp + 32;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t local_var_8 = 0;/, 'sscanf output arg at sp+8 splits into BYREF uint32_t scalar');
  assert.match(joined, /uint32_t stack_buf\[5\] = \{0\};/, 'sscanf output arg at sp+12 stays typed uint32_t array');
  assert.match(joined, /x2 = \(uintptr_t\)\(stack_buf\);/);
  assert.match(joined, /x3 = \(uintptr_t\)\(&local_var_8\);/);
  assert.match(joined, /x8 = stack_buf\[0\];/);
  assert.match(joined, /x9 = local_var_8;/);
  assert.doesNotMatch(joined, /uint8_t stack_buf/, 'sscanf output args must not force byte-oriented uint8_t stack_buf');
});

test('promotes indirect-only single-width aligned stack_buf to uint64 array and rewrites dynamic indexing', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 64;',
    '    x2 = sp + 32;',
    '    *(uint64 *)(uintptr_t)x2 = x0;',
    '    *(uint64 *)((uintptr_t)(x2) + 8) = x1;',
    '    x4 = *(uint64 *)((uintptr_t)(sp + 32) + (x3 << 3));',
    '    sp = sp + 64;',
    '    return x4;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint64 stack_buf\[4\] = \{0\};/);
  assert.match(joined, /x4 = stack_buf\[x3\];/);
});

test('rewrites two-step pre-shifted dynamic index and strided multiple-of-W dynamic index on typed stack_buf', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 96;',
    '    *(uint32_t *)((uintptr_t)(sp) + 48) = (uint32_t)x2;',
    '    x0 = x0 << 2;',
    '    x1 = sp + 48;',
    '    *(uint32_t *)((uintptr_t)(x1) + x0) = (uint32_t)x2;',
    '    x0 = *(uint32_t *)((uintptr_t)((sp + 48)) + (x3 * 12));',
    '    x1 = *(uint32_t *)((uintptr_t)((sp + 48)) + (x3 * 6));',
    '    sp = sp + 96;',
    '    return (int32_t)(x0 + x1);',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t stack_buf\[12\] = \{0\};/);
  assert.match(joined, /stack_buf\[x0\] = \(uint32_t\)x2;/);
  assert.match(joined, /x0 = stack_buf\[x3 \* 3\];/);
  assert.match(joined, /\*\(uint32_t \*\)\(\(uintptr_t\)\(\(\(uintptr_t\)\(stack_buf\)\)\) \+ \(x3 \* 6\)\)/, 'unaligned stride * 6 must NOT rewrite');
});

test('splits disjoint bounded pipe(fds) into typed stack_buf_1 alongside byte-oriented read buffer', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 80;',
    '    x0 = sp + 32;',
    '    x0 = pipe(x0);',
    '    x1 = sp + 40;',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 32);',
    '    x2 = 31;',
    '    x0 = read(x0, x1, x2);',
    '    *(uint8_t *)((uintptr_t)(x1) + x0) = 0;',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 36);',
    '    sp = sp + 80;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t stack_buf_1\[2\] = \{0\};/);
  assert.match(joined, /uint8_t stack_buf\[40\] = \{0\};/);
  assert.match(joined, /stack_buf_1\[0\]/);
  assert.match(joined, /stack_buf_1\[1\]/);
});

test('recognizes pre-shifted loop pointer and base+C >= negOff as safe post-inc derefs', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 64;',
    '    *(uint64 *)((uintptr_t)(sp) + 16) = 0ULL;',
    '    *(uint64 *)((uintptr_t)(sp) + 24) = 0ULL;',
    '    x6 = sp + 16;',
    '    x1 = 1;',
    '    do {',
    '        x0 = x1 << 2;',
    '        x2 = x6 + x0;',
    '        x1 = x1 + 1;',
    '        x3 = *(uint32_t *)((uintptr_t)(x2) - 4);',
    '    } while (x1 != 5);',
    '    sp = sp + 64;',
    '    return (int32_t)x3;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint64 stack_buf\[6\] = \{0\};/);
  assert.match(joined, /stack_buf\[0\] = 0ULL;/);
});

// ---------------------------------------------------------------------------
// Wave 6: Padded/unaligned typed stack_buf fallback & nested-kill local alias
// ---------------------------------------------------------------------------

test('pads unaligned region base to promote dominant 32-bit stack_buf while preserving byte-offset access and escape', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 64;',
    '    *(uint8_t *)((uintptr_t)(sp) + 31) = 65;',
    '    *(uint32_t *)((uintptr_t)(sp) + 32) = 5;',
    '    *(uint32_t *)((uintptr_t)(sp) + 36) = 10;',
    '    *(uint32_t *)((uintptr_t)(sp) + 40) = 15;',
    '    *(uint32_t *)((uintptr_t)(sp) + 44) = 20;',
    '    x0 = sp + 31;',
    '    x1 = inspect(x0);',
    '    x2 = *(uint32_t *)((uintptr_t)(sp) + 32);',
    '    sp = sp + 64;',
    '    return (int32_t)(x1 + x2);',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t stack_buf\[9\] = \{0\};/);
  assert.match(joined, /\(\(uint8_t \*\)stack_buf\)\[3\] = 65;/);
  assert.match(joined, /stack_buf\[1\] = 5;/);
  assert.match(joined, /x0 = \(uintptr_t\)\(\(uint8_t \*\)stack_buf \+ 3\);/);
});

test('promotes aligned frame with isolated non-overlapping unaligned dword access', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 64;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = 1;',
    '    *(uint32_t *)((uintptr_t)(sp) + 20) = 2;',
    '    *(uint32_t *)((uintptr_t)(sp) + 24) = 3;',
    '    *(uint32_t *)((uintptr_t)(sp) + 28) = 4;',
    '    *(uint32_t *)((uintptr_t)(sp) + 43) = 99;',
    '    x0 = sp + 16;',
    '    consume(x0);',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 20);',
    '    sp = sp + 64;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t stack_buf\[12\] = \{0\};/);
  assert.match(joined, /stack_buf\[0\] = 1;/);
  assert.match(joined, /\*\(uint32_t \*\)\(\(uint8_t \*\)stack_buf \+ 27\) = 99;/);
});

test('does NOT type-promote stack_buf when an unaligned access overlaps an aligned w-byte access', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = 1;',
    '    *(uint32_t *)((uintptr_t)(sp) + 20) = 2;',
    '    *(uint32_t *)((uintptr_t)(sp) + 24) = 3;',
    '    *(uint16_t *)((uintptr_t)(sp) + 18) = 9;',
    '    x0 = sp + 16;',
    '    consume(x0);',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '    sp = sp + 48;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint8_t stack_buf\[32\] = \{0\};/);
});

test('resolves local frame alias when cleanly overwritten inside a following nested loop and dead afterwards', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    x0 = sp + 16;',
    '    *(uint32_t *)(uintptr_t)x0 = 10;',
    '    *(uint32_t *)((uintptr_t)(x0) + 4) = 20;',
    '    while (x1 != 0) {',
    '        x0 = helper(x1);',
    '        x1 = x1 - 1;',
    '    }',
    '    x0 = *(uint32_t *)((uintptr_t)(sp) + 16);',
    '    sp = sp + 48;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /stack_buf|\bsp\b/);
  assert.match(joined, /local_frame_10 = 10;/);
  assert.match(joined, /local_frame_14 = 20;/);
});

// ---------------------------------------------------------------------------
// Wave 7 (W7-L1): Unified 4/8-byte scoring, setsockopt subRegion, neg-deref
// typed contiguous stack_buf, and const-reg strided dynamic indexing
// ---------------------------------------------------------------------------

test('unified scoring picks uint64 stack_buf when 64-bit accesses dominate even with a 4-mod-8 dword slot', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 64;',
    '    *(uint64 *)((uintptr_t)(sp) + 16) = x0;',
    '    *(uint64 *)((uintptr_t)(sp) + 24) = x1;',
    '    *(uint64 *)((uintptr_t)(sp) + 32) = x2;',
    '    *(uint64 *)((uintptr_t)(sp) + 40) = x3;',
    '    *(uint64 *)((uintptr_t)(sp) + 48) = x4;',
    '    *(uint32_t *)((uintptr_t)(sp) + 60) = 7;',
    '    x0 = sp + 16;',
    '    consume(x0);',
    '    x0 = *(uint64 *)((uintptr_t)(sp) + 16);',
    '    sp = sp + 64;',
    '    return x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint64 stack_buf\[6\] = \{0\};/);
  assert.match(joined, /stack_buf\[0\] = x0;/);
  assert.match(joined, /\(\(uint32_t \*\)stack_buf\)\[11\] = 7;/);
});

test('splits bounded setsockopt int option into typed stack_buf_1 alongside byte-oriented bind buffer', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 48;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = 1;',
    '    x0 = sp + 16;',
    '    x4 = 4;',
    '    x3 = x0;',
    '    x0 = setsockopt(x5, 1, 2, x3, x4);',
    '    x0 = sp + 24;',
    '    x2 = 16;',
    '    x1 = 0;',
    '    x0 = (uint64)(uintptr_t)memset((void *)(uintptr_t)x0, (int)x1, (size_t)x2);',
    '    *(uint16_t *)((uintptr_t)(sp) + 24) = 2;',
    '    x0 = bind(x5, sp + 24, 16);',
    '    sp = sp + 48;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t local_var_10 = 0;/, 'bounded setsockopt int option splits into BYREF scalar local_var_10');
  assert.match(joined, /local_var_10 = 1;/);
  assert.match(joined, /x0 = \(uintptr_t\)\(&local_var_10\);/);
  assert.match(joined, /_Alignas\(16\) uint8_t stack_buf_2\[16\] = \{0\};/, 'bind sockaddr buffer remains aligned byte-oriented stack_buf_2[16]');
  assert.match(joined, /bind\(x5, stack_buf_2, 16\);/);
});

test('rewrites const-register strided dynamic indexing on typed stack_buf', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp = sp - 128;',
    '    *(uint32_t *)((uintptr_t)(sp) + 16) = 0;',
    '    x9 = *(int32_t *)((uintptr_t)(sp) + 16);',
    '    x10 = 40;',
    '    x10 = x9 * x10;',
    '    x9 = sp + 20;',
    '    *(uint32_t *)((uintptr_t)(x9) + x10) = (uint32_t)x8;',
    '    x0 = sp + 20;',
    '    x0 = consume(x0);',
    '    sp = sp + 128;',
    '    return (int32_t)x0;',
  ]);
  const res = promoteStackSlots(body, 1);
  assert.ok(res);
  const joined = res.map((r) => r.code).join('\n');
  assert.match(joined, /uint32_t stack_buf\[27\] = \{0\};/);
  assert.match(joined, /stack_buf\[x9 \* 10\] = \(uint32_t\)x8;/);
});

test('REG-IDA-GROUPED-SP promotes isolated, in-bounds grouped SP dereferences in the JS fallback', () => {
  for (const addr of ['(sp)', '(uintptr_t)(sp)', '((uintptr_t)(sp))', '((uintptr_t)(sp + 0xC))']) {
    const slot = '*(uint32_t *)' + addr;
    const src = `uint64 f(uint64 a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x8;
    sp = sp - 32;
    ${slot} = a1;
    x8 = ${slot};
    sp = sp + 32;
    return x8;
}`;
    // The executable path keeps the typed assignment. Display propagation
    // is safe here only for a full-width slot.
    const out = idaStyleText(PRELUDE + src, { _engine: 'js', reexecutable: true }).code;
    assert.match(out, /uint32_t \w+ = a1;/, out);
    const display = idaStyleText(PRELUDE + src.replaceAll('uint32_t', 'uint64'), { _engine: 'js' }).code;
    assert.doesNotMatch(display, /__hex_stack_frame|stack_ptr/, display);
    assert.match(display, /return a1;/, display);
    assert.doesNotMatch(out, /__hex_stack_frame|stack_ptr/, out);
    assert.match(out, /return .*a1|= .*a1[\s\S]*return/, out);
  }
});

test('REG-IDA-GROUPED-SP preserves widths and offsets alongside a standard slot', () => {
  const body = makeRecs([
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    sp -= 32;',
    '    *(uint32_t *)(sp) = a1;',
    '    *(uint64 *)((uintptr_t)(sp) + 16) = a2;',
    '    x8 = *(uint32_t *)(uintptr_t)(sp);',
    '    x9 = *(uint64 *)((uintptr_t)(sp + 16));',
    '    sp += 32;',
    '    return x8 + x9;',
  ]);
  assert.equal(promoteStackSlots(body, 1, { _engine: 'js' }), null);
  const promoted = promoteStackSlots(body, 1, { _engine: 'js', reexecutable: true });
  assert.deepEqual(promoted.filter(r => r.kind === 'decl').map(r => [r.frameSlot, r.code]), [
    [0, 'uint32_t local_frame_0 = 0;'], [16, 'uint64 local_frame_10 = 0;'],
  ]);
  assert.deepEqual(promoted.filter(r => r.kind !== 'decl').map(r => r.code), [
    'local_frame_0 = a1;', 'local_frame_10 = a2;', 'x8 = local_frame_0;', 'x9 = local_frame_10;', 'return x8 + x9;',
  ]);
});

test('REG-IDA-GROUPED-SP leaves ambiguous or out-of-bounds grouped SP accesses alone', () => {
  for (const use of [
    'x8 = *(uint32_t *)((uintptr_t)(sp + i));',
    'x8 = *(uint32_t *)((uintptr_t)(sp - 4));',
    'x8 = *(uint32_t *)((uintptr_t)(sp + 30));',
    'x8 = *(uint32_t *)((uintptr_t)(sp + 0x10000000000000000));',
    'take(&*(uint32_t *)(sp));', 'take(sp);', 'p = sp;', 'x8 = *(uint16_t *)((uintptr_t)(sp + 2));',
  ]) {
    const body = makeRecs([
      '    uint8_t __hex_stack_frame[4096] = {0};',
      '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
      '    sp = sp - 32;', '    *(uint32_t *)(sp) = a1;', '    ' + use,
      '    sp = sp + 32;', '    return x8;',
    ]);
    const before = body.map((r) => r.code);
    assert.equal(promoteStackSlots(body, 1, { _engine: 'js' }), null, use);
    assert.deepEqual(body.map((r) => r.code), before, use);
  }
});

test('REG-IDA-DEAD-FRAME drops only a genuinely unused synthetic buffer', () => {
  const decl = '    unsigned __int8 __hex_stack_frame[4096] = {0};';
  for (const _engine of ['js', 'wasm']) {
    const body = makeRecs([decl, '    return a1;']);
    assert.deepEqual(promoteStackSlots(body, 1, { _engine }), [body[1]]);
    for (const use of ['take(__hex_stack_frame);', 'return sizeof(__hex_stack_frame);', 'return __hex_stack_frame[i];']) {
      assert.equal(promoteStackSlots(makeRecs([decl, '    ' + use]), 1, { _engine }), null);
    }
  }
});

for (const [type, displayType] of [
  ['uint8_t', '_BYTE'], ['int8_t', '__int8'], ['uint16_t', '_WORD'],
  ['int16_t', '__int16'], ['uint32_t', '_DWORD'], ['int32_t', 'int'],
]) {
  test(`#10216 idaStyleLines retains the ${type} store and reload conversion`, () => {
    for (const value of ['a1', '256', '-1', '0x100000000']) {
      const src = `uint64 f(uint64 a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x8;
    sp -= 32;
    *(${type} *)(sp) = ${value};
    x8 = *(${type} *)(sp);
    sp += 32;
    return x8;
}`;
      const { lines } = idaStyleLines(src.split('\n'), { _engine: 'js' });
      const code = lines.join('\n');
      const slot = `*(${displayType} *)stack_ptr`;
      assert.ok(code.includes(`${slot} = ${value};`), code);
      assert.ok(code.includes(`return ${slot};`), code);
    }
  });
}
