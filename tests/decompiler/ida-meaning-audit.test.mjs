import test from 'node:test';
import assert from 'node:assert/strict';

import { idaStyleText } from '../../js/decompiler/ida-style.js';
import { splitWebs } from '../../js/decompiler/ida-webs.js';

const run = (text, options = {}) => idaStyleText(text, options).code;

/* ═══════════════════════════════════════════════════════════════════════════
 * 1. L1 — Frame / Stack Slot Promotion (ida-frame.js)
 * ═══════════════════════════════════════════════════════════════════════════ */

test('L1-1: escaping stack array address keeps aliased slots in memory', () => {
  const src = `uint32_t escape_arr(uint64 a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = 0;
    uint32_t x8 = 0;
    sp = sp - 32;
    *(uint32_t *)((uintptr_t)(sp) + 16) = (uint32_t)a1;
    x0 = sp + 16;
    mutate_buf(x0);
    x8 = *(uint32_t *)((uintptr_t)(sp) + 16);
    sp = sp + 32;
    return x8;
}`;
  const out = run(src);
  // The escaped slot must remain backed by memory (stack_buf or __hex_stack_frame),
  // never promoted to a scalar and never folded to `return a1;` across mutate_buf().
  assert.match(out, /stack_buf|__hex_stack_frame/);
  assert.match(out, /mutate_buf\(/);
  assert.doesNotMatch(out, /return\s+a1\s*;/);
});

test('L1-2: partial overlapping stack accesses (32-bit write + 8-bit read at +1) stay in memory', () => {
  const src = `uint8_t overlap_32_8(uint32_t a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint8_t x8 = 0;
    sp = sp - 32;
    *(uint32_t *)((uintptr_t)(sp) + 8) = a1;
    x8 = *(uint8_t *)((uintptr_t)(sp) + 9);
    sp = sp + 32;
    return x8;
}`;
  const out = run(src);
  // Overlapping offsets 8..11 and 9..9 must share backing memory, not become separate scalars.
  assert.match(out, /stack_buf|__hex_stack_frame/);
  assert.match(out, /\*\s*\(\s*(?:_BYTE|unsigned __int8|uint8_t)\s*\*\s*\)/);
});

test('L1-3: same-offset mixed-width accesses (32-bit write + 64-bit read) stay in memory', () => {
  const src = `uint64 overlap_32_64(uint32_t a1, uint32_t a2)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x8 = 0;
    sp = sp - 32;
    *(uint32_t *)((uintptr_t)(sp) + 8) = a1;
    *(uint32_t *)((uintptr_t)(sp) + 12) = a2;
    x8 = *(uint64 *)((uintptr_t)(sp) + 8);
    sp = sp + 32;
    return x8;
}`;
  const out = run(src);
  assert.match(out, /stack_buf|__hex_stack_frame/);
  assert.match(out, /\*\s*\(\s*(?:_QWORD|unsigned __int64|uint64)\s*\*\s*\)/);
});

test('L1-4: int/float bit-reinterpretation at same stack slot stays in memory', () => {
  const src = `float bitcast_slot(uint32_t a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    float s0 = 0;
    sp = sp - 32;
    *(uint32_t *)((uintptr_t)(sp) + 8) = a1;
    s0 = *(float *)((uintptr_t)(sp) + 8);
    sp = sp + 32;
    return s0;
}`;
  const out = run(src);
  // Must not promote to a scalar and cast `(float)a1` (numeric conversion != bit-cast).
  assert.match(out, /stack_buf|__hex_stack_frame/);
  assert.doesNotMatch(out, /return\s+\(float\)\s*a1\s*;/);
});

test('L1-5: dynamic offset access via sp prevents promoting aliased stack slots', () => {
  const src = `uint32_t dyn_sp_offset(uint64 a1, uint64 a2)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint32_t x8 = 0;
    sp = sp - 32;
    *(uint32_t *)((uintptr_t)(sp) + 8) = (uint32_t)a1;
    *(uint32_t *)((uintptr_t)(sp) + a2) = 77;
    x8 = *(uint32_t *)((uintptr_t)(sp) + 8);
    sp = sp + 32;
    return x8;
}`;
  const out = run(src);
  // Dynamic store at sp + a2 can alias sp + 8 when a2 == 8; must stay in memory.
  assert.match(out, /stack_buf|__hex_stack_frame/);
  assert.doesNotMatch(out, /return\s+a1\s*;/);
});

test('L1-6: escaped stack pointer indexed downwards bails out of slot promotion', () => {
  const src = `uint32_t escape_below(uint32_t a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = 0;
    uint32_t x8 = 0;
    sp = sp - 32;
    *(uint32_t *)((uintptr_t)(sp) + 8) = a1;
    x0 = sp + 16;
    *(uint32_t *)((uintptr_t)(x0) - 8) = 99;
    x8 = *(uint32_t *)((uintptr_t)(sp) + 8);
    sp = sp + 32;
    return x8;
}`;
  const out = run(src);
  // x0 - 8 aliases sp + 8; sp + 8 must NOT be promoted to a scalar.
  assert.match(out, /__hex_stack_frame|stack_buf/);
  assert.doesNotMatch(out, /return\s+a1\s*;/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 2. L2 — Expressions, Casts & Arithmetic (ida-expr.js, ida-style.js)
 * ═══════════════════════════════════════════════════════════════════════════ */

test('L2-1: signed vs unsigned comparison on same variable preserves both signednesses', () => {
  const src = `int mixed_sign_cmp(unsigned int a1)
{
    if (a1 > 100 && (int)a1 < 0) {
        return 1;
    }
    return 0;
}`;
  const out = run(src);
  // If a1 stays `unsigned int`, `(int)a1 < 0` must keep `(int)`;
  // if a1 is retyped to `int`, `(unsigned int)a1 > 100` must keep `(unsigned int)`.
  if (/unsigned int\s+a1/.test(out)) {
    assert.match(out, /\(int\)\s*a1\s*<\s*0/);
  } else {
    assert.match(out, /\(unsigned int\)\s*a1\s*>\s*100/);
  }
});

test('L2-2: unsigned comparison on signed value keeps (unsigned int) cast', () => {
  const src = `int in_range(int a1)
{
    if ((unsigned int)a1 < 10) {
        return 1;
    }
    return 0;
}`;
  const out = run(src);
  // For a1 = -1, `(unsigned int)a1 < 10` is false, whereas `a1 < 10` is true.
  assert.match(out, /\(unsigned int\)\s*a1\s*<\s*10/);
});

test('L2-3: unsigned zero cast in signed-vs-unsigned comparison must not become signed < 0', () => {
  const src = `int cmp_u0(int a1)
{
    if (a1 < (uint32_t)0) {
        return 1;
    }
    return 0;
}`;
  const out = run(src);
  // In C, `a1 < (uint32_t)0` converts `a1` to uint32_t (always false, even for a1 = -1).
  // Stripping `(uint32_t)` produces `a1 < 0`, which is true for a1 = -1!
  assert.doesNotMatch(out, /if\s*\(\s*a1\s*<\s*0\s*\)/);
});

test('L2-4: signed division and modulo preserve signedness and never turn % 4 into & 3', () => {
  const src = `int sdiv_smod(uint64 a1, uint64 a2)
{
    int x8 = (int32_t)a1 / (int32_t)a2;
    int x9 = (int32_t)a1 % 4;
    return x8 + x9;
}`;
  const out = run(src);
  assert.match(out, /\/\s*(?:\(int\)\s*)?a2/);
  assert.match(out, /%\s*4/);
  assert.doesNotMatch(out, /&\s*3/);
});

test('L2-5: 32-bit wraparound truncation into 64-bit return is preserved', () => {
  const src = `uint64 wrap32_ret(uint64 a1, uint64 a2)
{
    uint64 x8 = (uint32_t)(a1 + a2);
    return x8;
}`;
  const out = run(src);
  // For a1 = 0xFFFFFFFF, a2 = 1, result must be 0, not 0x100000000ULL.
  assert.match(out, /unsigned int/);
});

test('L2-6: unsigned wraparound addition of signed ints keeps unsigned casts', () => {
  const src = `unsigned int wrap_add(int a1, int a2)
{
    return (unsigned int)a1 + (unsigned int)a2;
}`;
  const out = run(src);
  // Dropping `(unsigned int)` turns defined unsigned wraparound into signed overflow UB.
  assert.match(out, /\(unsigned int\)/);
});

test('L2-7: 64-bit multiplication literal 8ULL * int_var must not narrow to 32-bit 8 * int_var', () => {
  const src = `uint64 mul64_scale(int a1)
{
    return 8ULL * a1;
}`;
  const out = run(src);
  // For a1 = 0x20000000, `8ULL * a1` is 0x100000000ULL, while `8 * a1` overflows 32-bit int!
  assert.doesNotMatch(out, /return\s+8\s*\*\s*a1\s*;/);
});

test('L2-8: 128-bit multiplication and right shift by 64 keeps 128-bit width', () => {
  const src = `uint64 umulh(uint64 a1, uint64 a2)
{
    return (uint64)(((uint128)a1 * (uint128)a2) >> 64);
}`;
  const out = run(src);
  assert.match(out, /__int128/);
  assert.match(out, />>\s*64/);
});

test('L2-9: sign-extension and zero-extension casts are preserved distinctly', () => {
  const src = `int64_t sext_vs_zext(uint64 a1, uint64 a2)
{
    int64_t x8 = (int64_t)(int32_t)a1;
    uint64 x9 = (uint64)(uint32_t)a2;
    return x8 + (int64_t)x9;
}`;
  const out = run(src);
  // a1 must be sign-extended from 32 bits; a2 must be zero-extended from 32 bits.
  assert.match(out, /\(int\)\s*a1|\bint\s+a1\b/);
  assert.match(out, /\(unsigned int\)\s*a2|\bunsigned int\s+a2\b/);
});

test('L2-10: short-circuit evaluation preserves side-effect order and null-guard safety', () => {
  const src = `int short_circuit(uint64 a1)
{
    int x8 = side_effect();
    if (a1 != 0 && x8 != 0) {
        return *(uint32_t *)(uintptr_t)a1;
    }
    return 0;
}`;
  const out = run(src);
  // side_effect() ran unconditionally before `if`; must NOT be sunk into RHS of `&&`.
  assert.doesNotMatch(out, /&&\s*side_effect\(/);
  assert.match(out, /side_effect\(\)/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 3. L3 — Pointers (ida-style.js retypePointers, ida-expr.js)
 * ═══════════════════════════════════════════════════════════════════════════ */

test('L3-1: unaligned offset *(int *)(p + 2) preserves exact byte offset +2', () => {
  const src = `uint32_t unaligned_read(uint64 a1)
{
    uint32_t x8 = *(uint32_t *)(a1 + 2);
    return x8;
}`;
  const out = run(src);
  // Must NOT become `a1[2]` or `*(_DWORD *)(a1 + 2)` when `a1` is `_DWORD *`.
  assert.doesNotMatch(out, /\ba1\[2\]/);
  if (/_DWORD\s*\*\s*a1/.test(out)) {
    assert.match(out, /\(char \*\)\s*a1\s*\+\s*2/);
  } else {
    assert.match(out, /a1\s*\+\s*2/);
  }
});

test('L3-2: mixed-size accesses *(_DWORD *)p and *(_BYTE *)(p + 1) keep 1-byte offset', () => {
  const src = `uint32_t mixed_ptr(uint64 a1)
{
    uint32_t x8 = *(uint32_t *)a1;
    uint8_t x9 = *(uint8_t *)(a1 + 1);
    return x8 + x9;
}`;
  const out = run(src);
  // Must NOT turn `*(uint8_t *)(a1 + 1)` into `a1[1]` (which would be +4 bytes).
  assert.doesNotMatch(out, /\ba1\[1\]/);
  assert.match(out, /_BYTE \*|unsigned __int8 \*/);
});

test('L3-3: parameter mixed with integer bitmask/arithmetic is not retyped to pointer', () => {
  const src = `uint64 tagged_ptr(uint64 a1)
{
    if ((a1 & 3) != 0) {
        return 0;
    }
    return *(uint32_t *)a1;
}`;
  const out = run(src);
  assert.match(out, /unsigned __int64\s+a1/);
  assert.doesNotMatch(out, /_DWORD\s*\*\s*a1/);
});

test('L3-4: non-multiple pointer step (a1 += 2 with _DWORD deref) does not retype to _DWORD *', () => {
  const src = `uint32_t step_misaligned(uint64 a1, int a2)
{
    uint32_t x8 = 0;
    while (a2 > 0) {
        x8 = x8 + *(uint32_t *)a1;
        a1 = a1 + 2;
        a2 = a2 - 1;
    }
    return x8;
}`;
  const out = run(src);
  // Retyping a1 to `_DWORD *` with `a1 += 2` would step 8 bytes instead of 2!
  assert.doesNotMatch(out, /_DWORD\s*\*\s*a1/);
});

test('L3-5: aligned pointer step (a1 += 8 with _DWORD deref) scales step to element count (2)', () => {
  const src = `uint32_t step_aligned(uint64 a1, int a2)
{
    uint32_t x8 = 0;
    while (a2 > 0) {
        x8 = x8 + *(uint32_t *)a1;
        a1 = a1 + 8;
        a2 = a2 - 1;
    }
    return x8;
}`;
  const out = run(src);
  if (/_DWORD\s*\*\s*a1/.test(out)) {
    // 8 bytes / sizeof(_DWORD) == 2 elements; `a1 += 8` would be a 4x scaling bug!
    assert.match(out, /a1\s*\+=\s*2;/);
    assert.doesNotMatch(out, /a1\s*\+=\s*8;/);
  } else {
    assert.match(out, /a1\s*\+=\s*8;/);
  }
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 4. L4 — Control Structure (ida-structure.js, ida-style.js)
 * ═══════════════════════════════════════════════════════════════════════════ */

test('L4-1: while(1) with loop-level continue before tail break is not turned into do-while', () => {
  const src = `int loop_continue(int a1)
{
    int x8 = 0;
    while (1) {
        x8 = x8 + 1;
        if (a1 > 5) {
            a1 = a1 - 2;
            continue;
        }
        if (a1 == 0) {
            break;
        }
        a1 = a1 - 1;
        if (x8 > 100) {
            break;
        }
    }
    return x8;
}`;
  const out = run(src);
  // Converting to `do { ... } while (x8 <= 100);` would cause `continue;` to test `x8 <= 100`
  // instead of jumping directly back to the top of `while (1)`.
  assert.match(out, /while\s*\(\s*1\s*\)/);
  assert.doesNotMatch(out, /\bdo\b/);
});

test('L4-2: state-machine loop with continue before tail break is not turned into do-while', () => {
  const src = `int sm_continue(int a1)
{
    unsigned int __hex_state = 0u;
    int x8 = 0;
    while (__hex_state != 0xFFFFFFFFu) {
        switch (__hex_state) {
        case 0u:
            x8 = x8 + 1;
            if (a1 > 5) {
                a1 = a1 - 2;
                __hex_state = 0u;
                break;
            }
            if (x8 > 100) {
                __hex_state = 0xFFFFFFFFu;
                break;
            }
            __hex_state = 0u;
            break;
        default:
            __hex_state = 0xFFFFFFFFu;
            break;
        }
    }
    return x8;
}`;
  const out = run(src);
  assert.match(out, /while\s*\(\s*1\s*\)/);
  assert.doesNotMatch(out, /\bdo\b/);
});

test('L4-3: NaN-sensitive float parameter comparison in while(1) is never inverted to >=', () => {
  const src = `int fp_param_loop(double a1, double a2)
{
    while (1) {
        if (a1 < a2) {
            break;
        }
        a1 = step_fp(a1);
    }
    return 0;
}`;
  const out = run(src);
  // For a1 = NaN, `a1 < a2` is false (loop continues), whereas `a1 >= a2` is false (exits!).
  assert.doesNotMatch(out, /a1\s*>=\s*a2/);
});

test('L4-4: NaN-sensitive float local comparison in state machine is never inverted to >=', () => {
  const src = `int fp_local_sm(double a1)
{
    unsigned int __hex_state = 0u;
    double val = a1;
    double limit = 1.0;
    while (__hex_state != 0xFFFFFFFFu) {
        switch (__hex_state) {
        case 0u:
            if (val < limit) {
                __hex_state = 0xFFFFFFFFu;
                break;
            }
            val = step_fp(val);
            __hex_state = 0u;
            break;
        default:
            __hex_state = 0xFFFFFFFFu;
            break;
        }
    }
    return 0;
}`;
  const out = run(src);
  // Negating `!(val < limit)` into `val >= limit` breaks IEEE-754 NaN semantics!
  assert.doesNotMatch(out, /val\s*>=\s*limit|v\d+\s*>=\s*v\d+/);
});

test('L4-5: store before conditional break is preserved when live after loop', () => {
  const src = `int store_across_break(int a1)
{
    int x8 = 0;
    while (a1 > 0) {
        x8 = 42;
        if (a1 == 1) {
            break;
        }
        x8 = 99;
        a1 = a1 - 1;
    }
    return x8;
}`;
  const out = run(src);
  // When a1 == 1, the loop breaks immediately with x8 == 42; `x8 = 42` is NOT dead.
  assert.match(out, /42/);
  assert.match(out, /99/);
});

test('L4-6: constants and stores are not moved or propagated across goto labels', () => {
  const src = `int across_label(int a1)
{
    int x8 = 10;
    int x9 = 0;
L1:
    x9 = x8 + 1;
    if (a1 != 0) {
        x8 = 20;
        a1 = 0;
        goto L1;
    }
    return x9;
}`;
  const out = run(src);
  // On the second iteration via `goto L1`, x8 is 20 so x9 is 21, NOT constant 11.
  assert.match(out, /L1:/);
  assert.match(out, /10/);
  assert.match(out, /20/);
  assert.doesNotMatch(out, /return\s+11\s*;/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 5. L5 — Variable Splitting & Copy Propagation (ida-webs.js, ida-style.js)
 * ═══════════════════════════════════════════════════════════════════════════ */

test('L5-1: variable whose address is taken (&v) is not split or constant-folded', () => {
  const src = `int addr_taken_web(void)
{
    int x8 = 1;
    mutate_int(&x8);
    int x9 = x8;
    x8 = 2;
    mutate_int(&x8);
    return x9 + x8;
}`;
  const out = run(src);
  // &x8 prevents splitting x8 into two locals and prevents replacing x8 with 1 or 2.
  assert.match(out, /mutate_int\(&v1\)/);
  assert.doesNotMatch(out, /mutate_int\(&v2\)/);
  assert.doesNotMatch(out, /return\s+3\s*;/);
});

test('L5-2: address-taken variable on RHS of self-assignment (x8 = f(&x8)) is not split', () => {
  const recs = [
    { indent: 1, code: 'int x8 = 0;', kind: 'decl', blank: false, removed: false },
    { indent: 1, code: 'x8 = 1;', kind: 'stmt', blank: false, removed: false },
    { indent: 1, code: 'x8 = mutate_and_return(&x8);', kind: 'stmt', blank: false, removed: false },
    { indent: 1, code: 'return x8;', kind: 'stmt', blank: false, removed: false },
  ];
  const res = splitWebs(recs, {
    candidates: new Set(['x8']),
    bodyIndent: 1,
    nameTaken: () => false,
  });
  // Because `&x8` is taken on line 2, x8 MUST NOT be split into separate variables!
  assert.equal(res?.added?.length ?? 0, 0);
});

test('L5-3: live range crossing a loop back-edge stays a single variable', () => {
  const src = `int loop_live_range(int a1, int a2)
{
    int x8 = a1;
    while (a2 > 0) {
        int x9 = x8 + a2;
        x8 = x9;
        a2 = a2 - 1;
    }
    return x8;
}`;
  const out = run(src);
  // x8 carries values across iterations; must not split pre-loop def from in-loop def.
  assert.match(out, /(?:while|for)\s*\(/);
  assert.doesNotMatch(out, /v1_2|x8_2/);
});

test('L5-4: copy propagation does not replace a copy after the source is reassigned', () => {
  const src = `int no_copy_prop_after_reassign(int a1, int a2)
{
    int x8 = compute(a1);
    int x9 = x8;
    if (a2 != 0) {
        x8 = compute(a2);
    }
    return x9 + x8;
}`;
  const out = run(src);
  // x9 holds the old value of x8; replacing x9 with x8 would return `x8 + x8` (wrong when a2 != 0).
  assert.doesNotMatch(out, /return\s+(v\d+)\s*\+\s*\1\s*;/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 6. L7/L8 — Names, Stringification & Layout (ida-style.js)
 * ═══════════════════════════════════════════════════════════════════════════ */

test('L7/8-1: malloc/calloc/memcpy size arguments are never stringified', () => {
  const src = `void *alloc_sizes(void *a1, void *a2)
{
    void *p = malloc(0x320);
    void *q = calloc(0x320, 0x400);
    memcpy(a1, a2, 0x320);
    return p ? p : q;
}`;
  const out = run(src, {
    stringAt: (lit) => (lit === '0x320' || lit === '0x400' ? 'NOT_A_STRING' : null),
  });
  assert.match(out, /malloc\(0x320\)/);
  assert.match(out, /calloc\(0x320, 0x400\)/);
  assert.match(out, /memcpy\(a1, a2, 0x320\)/);
  assert.doesNotMatch(out, /NOT_A_STRING/);
});

test('L7/8-2: pointer declaration star binding (int *a, b;) does not make b a pointer', () => {
  const src1 = `int ptr_decl_tight(int *a1)
{
    int *a = a1, b = 5;
    return *a + b;
}`;
  const out1 = run(src1);
  assert.doesNotMatch(out1, /int\s*\*\s*b\b/);

  const src2 = `int ptr_decl_spaced(int *a1)
{
    int * a = a1, b = 5;
    return *a + b;
}`;
  const out2 = run(src2);
  // In C, `int * a = a1, b = 5;` declares `a` as `int *` and `b` as `int` (NOT `int *b`)!
  assert.doesNotMatch(out2, /int\s*\*\s*b\b/);
});

test('L7/8-3: unused local with side-effectful initializer is never deleted', () => {
  const src = `int init_side_effect(void)
{
    int x8 = side_effect();
    return 0;
}`;
  const out = run(src);
  assert.match(out, /side_effect\(\)/);
});

test('L7/8-4: declaration initializer is preserved when a path can skip reassignment', () => {
  const src = `int maybe_unassigned(int a1, int a2)
{
    int x8 = 5;
    int x9 = 7;
    if (a1 != 0) {
        x8 = 10;
    }
    while (a2 > 0) {
        x9 = a2;
        a2 = a2 - 1;
    }
    return x8 + x9;
}`;
  const out = run(src);
  // Neither x8 = 5 nor x9 = 7 is definitely overwritten on all paths.
  assert.match(out, /=\s*5;/);
  assert.match(out, /=\s*7;/);
});

test('L7/8-5: empty-body while (cond); preserves empty statement and does not absorb next line', () => {
  const src = `int spin_wait(int a1)
{
    while (poll_ready(a1) != 0);
    return 1;
}`;
  const out = run(src);
  // Must NOT drop `;` so that `return 1;` becomes the body of `while ( poll_ready(a1) != 0 )`!
  assert.match(out, /while\s*\(\s*poll_ready\(a1\)\s*!=\s*0\s*\)\s*(?:\{\s*;\s*\}|;\s*\n|\n\s*;\s*\n|\n\s*\{\s*\n\s*;\s*\n\s*\})/);
  assert.match(out, /return\s+1;/);
});
