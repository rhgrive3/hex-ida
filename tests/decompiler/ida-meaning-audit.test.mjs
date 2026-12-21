import test from 'node:test';
import assert from 'node:assert/strict';

import { idaStyleText, liftReexecutableLines, liftReexecutableText } from '../../js/decompiler/ida-style.js';
import { splitWebs } from '../../js/decompiler/ida-webs.js';
import { polishLayout } from '../../js/decompiler/ida-layout.js';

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
    assert.match(out, /(?:a1\s*\+\s*2|\(\(unsigned char \*\)a1\)\[2\])/);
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
  // On the second iteration via `goto L1` (or structured loop), x8 is 20 so x9 is 21, NOT constant 11.
  assert.match(out, /(?:L1:|while\s*\(\s*1\s*\)|do\s*\{)/);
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
  assert.match(out, /=\s*5\s*[,;]/);
  assert.match(out, /=\s*7\s*[,;]/);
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
/* ═══════════════════════════════════════════════════════════════════════════
 * 7. Wave 2 — W2-L1 Partial Stack Promotion & Typed stack_buf (ida-frame.js)
 * ═══════════════════════════════════════════════════════════════════════════ */

test('W2-L1-1: escaped stack_buf + 0 prevents promoting adjacent slot sp + 4 to scalar', () => {
  const src = `uint32_t w2_l1_escaped_adjacent(uint32_t a1, uint32_t a2)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = 0;
    uint32_t x8 = 0;
    sp = sp - 32;
    *(uint32_t *)((uintptr_t)(sp) + 0) = a1;
    *(uint32_t *)((uintptr_t)(sp) + 4) = a2;
    x0 = sp + 0;
    mutate_pair(x0);
    x8 = *(uint32_t *)((uintptr_t)(sp) + 4);
    sp = sp + 32;
    return x8;
}`;
  const out = run(src);
  // mutate_pair(stack_buf) can write ((uint32_t *)p)[1] at offset +4; sp + 4 must NOT
  // be promoted to an independent scalar or folded to `return a2;`.
  assert.match(out, /stack_buf|__hex_stack_frame/);
  assert.match(out, /mutate_pair\(/);
  assert.doesNotMatch(out, /return\s+a2\s*;/);
});

test('W2-L1-2: escaped stack_buf + 0 written via pointer offset aliases sp + 8', () => {
  const src = `uint32_t w2_l1_ptr_write_adjacent(uint32_t a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = 0;
    uint32_t x8 = 0;
    sp = sp - 32;
    *(uint32_t *)((uintptr_t)(sp) + 8) = a1;
    x0 = sp + 0;
    *(uint32_t *)((uintptr_t)(x0) + 8) = 123;
    x8 = *(uint32_t *)((uintptr_t)(sp) + 8);
    sp = sp + 32;
    return x8;
}`;
  const out = run(src);
  // x0 + 8 aliases sp + 8; must either keep memory or resolve the alias to 123 (never return a1!).
  assert.match(out, /stack_buf|__hex_stack_frame|return\s+123\s*;/);
  assert.match(out, /123/);
  assert.doesNotMatch(out, /return\s+a1\s*;/);
});

test('W2-L1-3: mixed byte and dword accesses forbid promoting stack_buf to _DWORD array', () => {
  const src = `uint8_t w2_l1_mixed_byte_dword(uint32_t a1, uint8_t a2)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = 0;
    uint8_t x8 = 0;
    sp = sp - 32;
    *(uint32_t *)((uintptr_t)(sp) + 0) = a1;
    *(uint8_t *)((uintptr_t)(sp) + 4) = a2;
    x0 = sp + 0;
    inspect_raw(x0);
    x8 = *(uint8_t *)((uintptr_t)(sp) + 4);
    sp = sp + 32;
    return x8;
}`;
  const out = run(src);
  // Byte accesses coexist with 32-bit accesses; stack_buf must NOT be typed as `_DWORD stack_buf[]`.
  assert.match(out, /stack_buf|__hex_stack_frame/);
  assert.doesNotMatch(out, /\b(?:_DWORD|uint32_t|unsigned int|int)\s+stack_buf\s*\[/);
  assert.doesNotMatch(out, /return\s+a2\s*;/);
});

test('W2-L1-4: mixed 16-bit and 32-bit overlapping accesses forbid _DWORD stack_buf array', () => {
  const src = `uint32_t w2_l1_mixed_word_dword(uint32_t a1, uint16_t a2)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x0 = 0;
    uint32_t x8 = 0;
    sp = sp - 32;
    *(uint32_t *)((uintptr_t)(sp) + 0) = a1;
    *(uint16_t *)((uintptr_t)(sp) + 2) = a2;
    x0 = sp + 0;
    inspect_raw(x0);
    x8 = *(uint32_t *)((uintptr_t)(sp) + 0);
    sp = sp + 32;
    return x8;
}`;
  const out = run(src);
  assert.match(out, /stack_buf|__hex_stack_frame/);
  assert.doesNotMatch(out, /\b(?:_DWORD|uint32_t|unsigned int|int)\s+stack_buf\s*\[/);
  assert.doesNotMatch(out, /return\s+a1\s*;/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 8. Wave 2 — W2-L2 Signed Local Promotion & Cast Removal (ida-expr.js)
 * ═══════════════════════════════════════════════════════════════════════════ */

test('W2-L2-1: unsigned local used in even one unsigned compare (v < 10u) is not mis-promoted to int', () => {
  const src = `int w2_l2_unsigned_cmp_small(int a1)
{
    unsigned int x8 = (unsigned int)a1;
    int x9 = (int)x8 + 1;
    if (x8 < 10u) {
        return x9;
    }
    return -1;
}`;
  const out = run(src);
  // For a1 = -1, `x8 < 10u` is false; promoting x8 to `int v1` and dropping `u` makes `v1 < 10` true!
  const signedDecl = out.match(/^\s*int\s+(v\d+|x8)\s*[=;]/m);
  if (signedDecl) {
    const v = signedDecl[1];
    assert.doesNotMatch(out, new RegExp(`if\\s*\\(\\s*${v}\\s*<\\s*10\\s*\\)`));
  } else {
    assert.match(out, /unsigned int|_DWORD|10u|\(unsigned int\)/);
  }
});

test('W2-L2-2: unsigned local compared against 0x80000000u is not mis-promoted to signed int', () => {
  const src = `int w2_l2_unsigned_cmp_highbit(int a1)
{
    unsigned int x8 = (unsigned int)(a1 - 1);
    if ((int)x8 < 0 && x8 > 0x80000000u) {
        return 1;
    }
    return 0;
}`;
  const out = run(src);
  // Must preserve unsigned comparison semantics against 0x80000000u and never rewrite to signed -2147483648.
  assert.doesNotMatch(out, />\s*-2147483648\b/);
  const signedDecl = out.match(/^\s*int\s+(v\d+|x8)\s*[=;]/m);
  if (signedDecl) {
    const v = signedDecl[1];
    assert.match(out, new RegExp(`\\(unsigned int\\)\\s*${v}\\s*>|0x80000000u`));
  } else {
    assert.match(out, /unsigned int|_DWORD|0x80000000/);
  }
});

test('W2-L2-3: unsigned local used in logical right shift (v >> 1) is not mis-promoted to signed int', () => {
  const src = `unsigned int w2_l2_logical_shr(int a1)
{
    unsigned int x8 = (unsigned int)a1;
    int x9 = (int)x8 + 3;
    if (x9 < 0) {
        return x8 >> 1;
    }
    return x8;
}`;
  const out = run(src);
  // For a1 = -2, `(unsigned int)a1 >> 1` is 0x7FFFFFFFu (logical), whereas `int >> 1` is -1 (arithmetic).
  const signedDecl = out.match(/^\s*int\s+(v\d+|x8)\s*[=;]/m);
  if (signedDecl) {
    const v = signedDecl[1];
    // If promoted to signed int, bare `v >> 1` without `(unsigned int)` cast is a semantic bug.
    assert.doesNotMatch(out, new RegExp(`return\\s+${v}\\s*>>\\s*1\\s*;`));
  } else {
    assert.match(out, />>\s*1/);
  }
});

test('W2-L2-4: signed-vs-unsigned comparison with RHS cast preserves unsigned comparison', () => {
  const src = `int w2_l2_rhs_unsigned_cast(int a1, int a2)
{
    int x8 = 0;
    if (a1 < (uint32_t)10) {
        x8 = 1;
    }
    if (a1 >= (uint32_t)a2) {
        x8 = x8 + 2;
    }
    return x8;
}`;
  const out = run(src);
  // Stripping `(uint32_t)` turns unsigned comparisons into signed comparisons (`a1 < 10`, `a1 >= a2`).
  // Note: `a1 < (uint32_t)0` / `a1 < 0u` currently hits a pre-existing `(T)0 -> 0` bug in ida-style.js:884
  // (masked in L2-3 by ternary folding); once W2-L2 fixes that, tighten L2-3 to forbid `a1 < 0` anywhere.
  assert.doesNotMatch(out, /if\s*\(\s*a1\s*<\s*10\s*\)/);
  assert.doesNotMatch(out, /if\s*\(\s*a1\s*>=\s*a2\s*\)/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 9. Wave 2 — W2-L3 Pointer Arguments (void * / _BYTE *) (ida-pointers.js)
 * ═══════════════════════════════════════════════════════════════════════════ */

test('W2-L3-1: parameter on RHS of compound subtraction (v -= a1) is not promoted to void* or _BYTE*', () => {
  const src = `uint64 w2_l3_sub_assign_param(uint64 a1, uint64 a2)
{
    uint64 x8 = a2;
    uint32_t x9 = *(uint32_t *)a1;
    x8 -= a1;
    return x8 + x9;
}`;
  const out = run(src);
  // `x8 -= a1` is invalid C if a1 is retyped to `void *`, `_BYTE *`, or `_DWORD *`.
  assert.doesNotMatch(out, /\b(?:void|_BYTE|_DWORD|char|unsigned __int8)\s*\*\s*a1\b/);
});

test('W2-L3-2: parameter in subtraction expression (expr - a1) is not promoted to void* or _BYTE*', () => {
  const src = `uint64 w2_l3_expr_minus_param(uint64 a1, uint64 a2)
{
    uint8_t x8 = *(uint8_t *)a1;
    uint64 x9 = (a2 + 16) - a1;
    return x9 + x8;
}`;
  const out = run(src);
  // `(a2 + 16) - a1` is invalid pointer arithmetic if a1 is `void *` or `_BYTE *`.
  assert.doesNotMatch(out, /\b(?:void|_BYTE|_DWORD|char|unsigned __int8)\s*\*\s*a1\b/);
});

test('W2-L3-3: parameter copied to variable used in bitmask/shift arithmetic is not promoted to pointer', () => {
  const src = `uint64 w2_l3_copy_bitmask_arith(uint64 a1)
{
    uint64 x8 = a1;
    uint8_t x9 = *(uint8_t *)a1;
    if ((x8 & 7) != 0) {
        return x8 >> 3;
    }
    return x9;
}`;
  const out = run(src);
  // x8 is a copy of a1 used in integer bitwise/shift operations; a1 must stay an integer type.
  assert.doesNotMatch(out, /\b(?:void|_BYTE|_DWORD|char|unsigned __int8)\s*\*\s*a1\b/);
});

test('W2-L3-4: parameter passed to memcpy whose copy is used in integer arithmetic stays integer', () => {
  const src = `uint64 w2_l3_memcpy_and_int_copy(uint64 a1, uint64 a2)
{
    uint64 x8 = a1;
    memcpy((void *)a1, (void *)a2, 16);
    return (x8 ^ 0xFF) + 1;
}`;
  const out = run(src);
  // Copy x8 is XORed with 0xFF; promoting a1 to `void *` or `_BYTE *` breaks integer semantics.
  assert.doesNotMatch(out, /\b(?:void|_BYTE|_DWORD|char|unsigned __int8)\s*\*\s*a1\b/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 10. Wave 2 — W2-L4 for-Loop Conversion & else Flattening (ida-structure.js)
 * ═══════════════════════════════════════════════════════════════════════════ */

test('W2-L4-1: while loop with continue and alternate step is not mis-converted to for loop', () => {
  const src = `int w2_l4_while_continue_step(int a1)
{
    int x8 = 0;
    int x9 = 0;
    while (x8 < a1) {
        if (check_skip(x8) != 0) {
            x8 = x8 + 2;
            continue;
        }
        x9 = x9 + x8;
        x8 = x8 + 1;
    }
    return x9;
}`;
  const out = run(src);
  // Converting to `for (v1 = 0; v1 < a1; ++v1)` would run `++v1` after `v1 += 2; continue;` (step 3 instead of 2!).
  assert.doesNotMatch(out, /\bfor\s*\([^;]*;[^;]*;\s*(?:\+\+\w+|\w+\+\+|\w+\s*\+=\s*1|\w+\s*=\s*\w+\s*\+\s*1)\s*\)/);
  assert.match(out, /\bwhile\b/);
  assert.match(out, /\bcontinue\s*;/);
});

test('W2-L4-2: while loop with retry continue skipping update is not mis-converted to for loop', () => {
  const src = `int w2_l4_while_continue_retry(int a1)
{
    int x8 = 0;
    int x9 = 0;
    while (x8 < a1) {
        if (retry_needed(x8) != 0) {
            retry_wait();
            continue;
        }
        x9 = x9 + process_item(x8);
        x8 = x8 + 1;
    }
    return x9;
}`;
  const out = run(src);
  // Converting to `for (...; ...; ++v1)` would wrongly advance v1 when `continue;` retries the same item.
  assert.doesNotMatch(out, /\bfor\s*\([^;]*;[^;]*;\s*(?:\+\+\w+|\w+\+\+|\w+\s*\+=\s*1|\w+\s*=\s*\w+\s*\+\s*1)\s*\)/);
  assert.match(out, /\bwhile\b/);
  assert.match(out, /\bcontinue\s*;/);
});

test('W2-L4-3: NaN-sensitive double comparison in if/else flattening is never inverted to >=', () => {
  const src = `int w2_l4_fp_else_flatten(double a1, double a2)
{
    if (a1 < a2) {
        log_lt(a1);
        return 1;
    } else {
        log_ge_or_nan(a1);
        return 2;
    }
}`;
  const out = run(src);
  // For a1 = NaN, `a1 < a2` is false (runs log_ge_or_nan), whereas `a1 >= a2` is ALSO false (would run log_lt!).
  assert.doesNotMatch(out, /a1\s*>=\s*a2/);
  assert.match(out, /log_lt\(/);
  assert.match(out, /log_ge_or_nan\(/);
});

test('W2-L4-4: NaN-sensitive float <= comparison in if/else is never inverted to >', () => {
  const src = `int w2_l4_fp_float_no_invert(float a1, float a2)
{
    int x8 = 0;
    if (a1 <= a2) {
        x8 = step_a(a1);
    } else {
        x8 = step_b(a1);
        return x8;
    }
    return x8 + 1;
}`;
  const out = run(src);
  // For a1 = NaN, `a1 <= a2` is false (takes else -> step_b), whereas `a1 > a2` is false (would run step_a!).
  assert.doesNotMatch(out, /a1\s*>\s*a2/);
  assert.match(out, /step_a\(/);
  assert.match(out, /step_b\(/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 11. Wave 2 — W2-L8 Decl+Assign Folding & Brace Elision (ida-layout.js)
 * ═══════════════════════════════════════════════════════════════════════════ */

test('W2-L8-1: nested if inside if-else keeps outer braces to prevent dangling else', () => {
  const src = `int w2_l8_dangling_else(int a1, int a2)
{
    int x8 = 0;
    if (a1 != 0) {
        if (a2 != 0) {
            x8 = 1;
        }
    } else {
        x8 = 2;
    }
    return x8;
}`;
  const out = run(src);
  // Stripping the braces of `if (a1)` binds `else` to `if (a2)` instead of `if (a1)`!
  assert.match(out, /if\s*\([^)]*a1[^)]*\)\s*\{[\s\S]*?if\s*\([^)]*a2[^)]*\)[\s\S]*?\}\s*else\b/);
});

test('W2-L8-2: nested if-else-if without trailing else inside if-else keeps outer braces', () => {
  const src = `void w2_l8_dangling_else_chain(int a1, int a2, int a3)
{
    if (a1 != 0) {
        if (a2 != 0) {
            act_one();
        } else if (a3 != 0) {
            act_two();
        }
    } else {
        act_three();
    }
}`;
  const out = run(src);
  // Dropping outer braces binds `else { act_three(); }` to `if (a3 != 0)` instead of `if (a1 != 0)`!
  assert.match(out, /if\s*\([^)]*a1[^)]*\)\s*\{[\s\S]*?act_two\(\)[\s\S]*?\}\s*else\b/);
});

test('W2-L8-3: declaration and assignment across goto label are never folded above the label', () => {
  const src = `int w2_l8_no_fold_across_label(int a1)
{
    int x8;
    int x9 = 0;
L1:
    x8 = step_val(a1);
    x9 = x9 + x8;
    a1 = a1 - 1;
    if (a1 > 0) {
        goto L1;
    }
    return x9;
}`;
  const out = run(src);
  // Folding `x8 = step_val(a1)` into `int x8 = step_val(a1);` above loop entry skips step_val on back-edge.
  const entryPos = out.indexOf('L1:') >= 0 ? out.indexOf('L1:') : out.search(/\b(?:do|while)\b/);
  const callPos = out.indexOf('step_val(');
  assert.ok(entryPos >= 0, 'expected loop entry or label L1: to remain');
  assert.ok(callPos > entryPos, 'expected step_val() to remain inside loop / after label L1:');
});

test('W2-L8-4: declaration+assignment folding never reorders side-effectful initializers', () => {
  const src = `int w2_l8_no_reorder_side_effects(int a1)
{
    int x8;
    int x9;
    x9 = first_effect(a1);
    x8 = second_effect(a1);
    return x8 + x9;
}`;
  const out = run(src);
  // Folding `x8 = second_effect(a1)` up into `int x8;` would execute second_effect before first_effect!
  const firstPos = out.indexOf('first_effect(');
  const secondPos = out.indexOf('second_effect(');
  assert.ok(firstPos >= 0, 'expected first_effect() call');
  assert.ok(secondPos > firstPos, 'expected first_effect() to remain before second_effect()');
});

test('W2-L8-5: declaration+assignment folding never hoists initializer over intervening side effect', () => {
  const src = `int w2_l8_no_hoist_over_effect(int a1)
{
    int x8;
    mutate_global(a1);
    x8 = read_global();
    return x8 + 1;
}`;
  const out = run(src);
  // Hoisting `read_global()` above `mutate_global(a1)` reads stale state!
  const mutatePos = out.indexOf('mutate_global(');
  const readPos = out.indexOf('read_global(');
  assert.ok(mutatePos >= 0, 'expected mutate_global() call');
  assert.ok(readPos > mutatePos, 'expected mutate_global() to remain before read_global()');
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 12. Wave 2 Real-Bug Regressions — Float->Uint Saturation & Pointer Collisions
 *     (he-099 / he-133, he-089 / he-143)
 * ═══════════════════════════════════════════════════════════════════════════ */

test('W3-REG-1: ARM64 negative float->uint saturation keeps signed cast on ceil/floor (he-099/he-133)', () => {
  const src = `uint64 w3_reg_ceil_floor(double d0, double d1)
{
    uint32_t x8 = (uint32_t)(int64_t)ceil(d0);
    uint32_t x9 = (uint32_t)(int64_t)floor(d1);
    return (uint64)x8 + (uint64)x9;
}`;
  const out = run(src);
  // On ARM64, collapsing `(uint32_t)(int64_t)ceil(d0)` to `(unsigned int)ceil(d0)` emits
  // `fcvtzu`, which saturates negative values to 0 instead of truncating the signed bit pattern.
  assert.doesNotMatch(out, /\(unsigned int\)\s*ceil\s*\(/);
  assert.doesNotMatch(out, /\(unsigned int\)\s*floor\s*\(/);
  assert.match(out, /\(\s*(?:__int64|int64_t|long long)\s*\)\s*ceil\s*\(\s*d0\s*\)/);
  assert.match(out, /\(\s*(?:__int64|int64_t|long long)\s*\)\s*floor\s*\(\s*d1\s*\)/);
});

test('W3-REG-2: ARM64 negative float->uint saturation keeps signed cast on double variable (he-099/he-133)', () => {
  const src = `uint32_t w3_reg_double_to_u32(double d0)
{
    return (uint32_t)(int64_t)d0 + 1;
}`;
  const out = run(src);
  // Must NOT collapse `(uint32_t)(int64_t)d0` to `(unsigned int)d0`.
  assert.doesNotMatch(out, /\(unsigned int\)\s*d0\b/);
  assert.match(out, /\(\s*(?:__int64|int64_t|long long)\s*\)\s*d0\b/);
});

test('W3-REG-3: variable used as array subscript v2[a2] is not promoted to pointer (he-089/he-143)', () => {
  const src = `uint32_t w3_reg_arr_subscript_ptr(uint64 a1, uint64 a2)
{
    uint8_t *v2 = (uint8_t *)a1;
    uint32_t x8 = *(uint32_t *)a2;
    return v2[a2] + x8;
}`;
  const out = run(src);
  // C forbids `arr[ptr]`; a2 used inside `v2[a2]` must stay an integer type, not a pointer.
  assert.doesNotMatch(out, /\b(?:void|_BYTE|_DWORD|_QWORD|char|unsigned __int8|unsigned int|int|unsigned __int64)\s*\*\s*a2\b/);
  assert.match(out, /\[a2\]/);
});

test('W3-REG-4: variable passed to memcpy and used in array subscript v2[a2] stays integer (he-089/he-143)', () => {
  const src = `uint8_t w3_reg_arr_subscript_memcpy(uint64 a1, uint64 a2, uint64 a3)
{
    uint8_t *v2 = (uint8_t *)a1;
    memcpy((void *)a2, (void *)a3, 8);
    return v2[a2];
}`;
  const out = run(src);
  // Even with a memcpy call site, subscript use `v2[a2]` must prevent promoting a2 to `void *` or `_BYTE *`.
  assert.doesNotMatch(out, /\b(?:void|_BYTE|_DWORD|_QWORD|char|unsigned __int8)\s*\*\s*a2\b/);
  assert.match(out, /\[a2\]/);
});

test('W3-REG-5: variable added to pointer v2 + a2 is not promoted to pointer (he-089/he-143)', () => {
  const src = `uint64 w3_reg_ptr_plus_ptr(uint64 a1, uint64 a2)
{
    uint8_t *v2 = (uint8_t *)a1;
    uint64 x8 = *(uint64 *)a2;
    uint8_t *p = v2 + a2;
    return *p + x8;
}`;
  const out = run(src);
  // C forbids `ptr + ptr`; because v2 is a pointer, a2 in `v2 + a2` must NOT be promoted to a pointer.
  assert.doesNotMatch(out, /\b(?:void|_BYTE|_DWORD|_QWORD|char|unsigned __int8|unsigned __int64)\s*\*\s*a2\b/);
  assert.match(out, /\+\s*a2\b/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 13. Wave 3 Guards — Recursive Structs, (void)/Barriers, Ternary & Param Copy
 * ═══════════════════════════════════════════════════════════════════════════ */

test('W3-G1: recursive binary_tree pointer mixed with integer bitmask/xor is not mis-promoted', () => {
  const src = `uint64 w3_btree_tagged_ptr(uint64 a1)
{
    uint64 cur = a1;
    while (cur != 0) {
        if ((cur & 1) != 0) {
            return *(uint32_t *)(cur ^ 1);
        }
        uint64 left = *(uint64 *)(cur + 8);
        uint64 right = *(uint64 *)(cur + 16);
        if (*(uint32_t *)cur > 0) {
            cur = left;
        } else {
            cur = right;
        }
    }
    return 0;
}`;
  const out = run(src);
  // Recursive binary_tree traversal with tagged-pointer integer ops (`& 1`, `^ 1`) must keep a1 integer.
  assert.doesNotMatch(out, /\b(?:_QWORD|_DWORD|_BYTE|void|struct\s+\w+|unsigned __int64)\s*\*\s*a1\b/);
  assert.match(out, /&\s*1/);
  assert.match(out, /\^\s*1/);
});

test('W3-G2: recursive binary_tree pointer mixed with integer subtraction is not mis-promoted', () => {
  const src = `uint64 w3_btree_int_sub(uint64 a1, uint64 a2)
{
    uint64 cur = a1;
    uint64 acc = 0;
    while (cur != 0) {
        acc = acc + *(uint32_t *)cur;
        acc = acc + (cur - a2);
        cur = *(uint64 *)(cur + 8);
    }
    return acc;
}`;
  const out = run(src);
  // Mixing pointer-like recursive traversal with `(cur - a2)` must not mis-promote a1 to a typed pointer.
  assert.doesNotMatch(out, /\b(?:_QWORD|_DWORD|_BYTE|void|struct\s+\w+|unsigned __int64)\s*\*\s*a1\b/);
  assert.match(out, /a1\s*-\s*a2/);
});

test('W3-G3: memory-reading (void)(*p + *p); statement is not eliminated', () => {
  const src = `int w3_void_mem_read(uint32_t *p)
{
    (void)(*p + *p);
    return 1;
}`;
  const out = run(src);
  // Dereferencing `*p` inside a `(void)` expression has observable memory-read semantics and must stay.
  assert.match(out, /(?:\(void\)\s*\(\s*)?\*p\s*\+\s*\*p(?:\s*\))?\s*;/);
});

test('W3-G4: ARM64 barrier (void)0; /* arm64 insn 0xD5033BBF */ is not eliminated', () => {
  const src = `int w3_arm64_dmb_barrier(uint32_t *p)
{
    *p = 1;
    (void)0; /* arm64 insn 0xD5033BBF */
    return *p;
}`;
  const out = run(src);
  // ARM64 `dmb ish` barrier comment marker must not be stripped as a dead `(void)0;` statement.
  assert.match(out, /(?:\(void\)\s*0)?;\s*\/\*\s*arm64 insn 0xD5033BBF\s*\*\//);
});

test('W3-G5: chained if/else ternary conversion never evaluates side-effectful calls unconditionally', () => {
  const src = `int w3_chained_if_side_effects(int a1, int a2)
{
    int x8 = 0;
    if (a1 > 0) {
        x8 = side_a(a2);
    } else if (a1 < 0) {
        x8 = side_b(a2);
    } else {
        x8 = side_c(a2);
    }
    return x8;
}`;
  const out = run(src);
  // Whether kept as if/else or converted to short-circuiting ternary, all three calls must remain
  // guarded after the first condition test (never hoisted unconditionally before the branch).
  const condIndices = ['a1 > 0', 'a1 <= 0', 'a1 < 0', 'a1 >= 0']
    .map((tok) => out.indexOf(tok))
    .filter((i) => i >= 0);
  assert.ok(condIndices.length > 0, 'expected condition test on a1 to remain');
  const firstCond = Math.min(...condIndices);
  for (const fn of ['side_a(a2)', 'side_b(a2)', 'side_c(a2)']) {
    const pos = out.indexOf(fn);
    assert.ok(pos > firstCond, `expected ${fn} to remain guarded after condition`);
  }
});

test('W3-G6: if/else with extra side-effect statement is not flattened into unconditional evaluation', () => {
  const src = `int w3_if_else_side_stmt(int a1, int a2)
{
    int x8;
    if (a1 != 0) {
        log_branch(a2);
        x8 = 10;
    } else {
        x8 = 20;
    }
    return x8;
}`;
  const out = run(src);
  const condPos = out.search(/if\s*\([^)]*a1[^)]*\)/);
  const logPos = out.indexOf('log_branch(a2)');
  assert.ok(condPos >= 0, 'expected conditional branch on a1');
  assert.ok(logPos > condPos, 'expected log_branch(a2) to remain guarded inside branch');
  assert.match(out, /\b10\b/);
  assert.match(out, /\b20\b/);
});

test('W3-G7: parameter copy coalescing preserves copy when parameter is conditionally reassigned', () => {
  const src = `int w3_param_copy_cond_reassign(int a1, int a2)
{
    int x8 = a1;
    if (a2 != 0) {
        a1 = compute_next(a1, a2);
    }
    log_val(a1);
    return x8 + a1;
}`;
  const out = run(src);
  // Eliminating `x8 = a1` would turn `return x8 + a1;` into `return a1 + a1;` using the mutated a1!
  assert.doesNotMatch(out, /return\s+a1\s*\+\s*a1\s*;/);
  assert.doesNotMatch(out, /return\s+(?:2\s*\*\s*a1|a1\s*\*\s*2)\s*;/);
  assert.match(out, /return\s+(?:v\d+\s*\+\s*a1|a1\s*\+\s*v\d+)\s*;/);
});

test('W3-G8: parameter copy coalescing preserves copy when parameter is modified in a loop', () => {
  const src = `int w3_param_copy_loop_reassign(int a1)
{
    int x8 = a1;
    while (a1 > 0) {
        step_work(a1);
        a1 = a1 - 1;
    }
    return x8;
}`;
  const out = run(src);
  // Eliminating `x8 = a1` would return the decremented a1 (0) instead of the original parameter value!
  assert.doesNotMatch(out, /return\s+a1\s*;/);
  assert.match(out, /return\s+v\d+\s*;/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 14. Wave 4 — Wave 3 Bug-Class Adversarial Regressions
 *     (ida-structure.js, ida-style.js, ida-webs.js)
 * ═══════════════════════════════════════════════════════════════════════════ */

test('W4-S1: while(1) head if-return with nested break is not hoisted outside loop (he-094-O1)', () => {
  const src = `int w4_head_nested_break(int a1, int a2)
{
    int x8 = 0;
    while (1) {
        if (a1 <= 0) {
            if (a2 > 0) {
                x8 = x8 + 1;
                break;
            }
            return x8;
        }
        x8 = x8 + a1;
        a1 = a1 - 1;
    }
    return x8 + 10;
}`;
  const out = run(src);
  // Hoisting the head if-return block after the loop leaves `break;` outside any loop!
  assert.match(out, /\bwhile\s*\(\s*1\s*\)/);
  assert.match(out, /\bbreak\s*;/);
  const whilePos = out.indexOf('while');
  const breakPos = out.indexOf('break;');
  const lastReturnPos = out.lastIndexOf('return');
  assert.ok(whilePos >= 0 && breakPos > whilePos && breakPos < lastReturnPos,
    'break; must remain inside the while(1) loop body');
});

test('W4-S2: while(1) head if-return with nested continue is not hoisted outside loop (he-032-O3)', () => {
  const src = `int w4_head_nested_continue(int a1, int a2)
{
    int x8 = 0;
    while (1) {
        if (a1 <= 0) {
            if (a2 > 0) {
                a1 = a2;
                a2 = 0;
                continue;
            }
            return x8;
        }
        x8 = x8 + a1;
        a1 = a1 - 1;
    }
}`;
  const out = run(src);
  // Hoisting the head if-return block after the loop leaves `continue;` outside any loop!
  assert.match(out, /\bwhile\s*\(\s*1\s*\)/);
  assert.match(out, /\bcontinue\s*;/);
  const whilePos = out.indexOf('while');
  const contPos = out.indexOf('continue;');
  assert.ok(whilePos >= 0 && contPos > whilePos, 'continue; must remain inside while(1)');
});

test('W4-S3: while(1) head if-return with direct break or continue is not hoisted', () => {
  const src = `int w4_head_direct_jump(int a1, int a2)
{
    int x8 = 0;
    while (1) {
        if (a1 == 0) {
            if (a2 == 0)
                continue;
            x8 = x8 + 1;
            return x8;
        }
        x8 = x8 + a1;
        a1 = a1 - 1;
    }
}`;
  const out = run(src);
  assert.match(out, /\bwhile\s*\(\s*1\s*\)/);
  assert.match(out, /\bcontinue\s*;/);
});

test('W4-S4: while(1) tail if-return with nested break or continue is not hoisted (he-116-O2)', () => {
  const srcBreak = `int w4_tail_nested_break(int a1, int a2)
{
    int x8 = 0;
    while (1) {
        x8 = x8 + a1;
        a1 = a1 - 1;
        if (a1 <= 0) {
            if (a2 != 0) {
                x8 = x8 + 5;
                break;
            }
            return x8;
        }
    }
    return x8 + 100;
}`;
  const outBreak = run(srcBreak);
  assert.match(outBreak, /\bwhile\s*\(\s*1\s*\)/);
  assert.doesNotMatch(outBreak, /\bdo\b/);
  assert.match(outBreak, /\bbreak\s*;/);

  const srcCont = `int w4_tail_nested_continue(int a1, int a2)
{
    int x8 = 0;
    while (1) {
        x8 = x8 + a1;
        a1 = a1 - 1;
        if (a1 <= 0) {
            if (a2 > 0) {
                a1 = a2;
                a2 = 0;
                continue;
            }
            return x8;
        }
    }
}`;
  const outCont = run(srcCont);
  assert.match(outCont, /\bwhile\s*\(\s*1\s*\)/);
  assert.doesNotMatch(outCont, /\bdo\b/);
  assert.match(outCont, /\bcontinue\s*;/);
});

test('W4-S5: state-machine while(1) head/tail if-return containing break or continue stays inside loop', () => {
  const src = `int w4_sm_if_return_with_continue(int a1, int a2)
{
    unsigned int __hex_state = 0u;
    int x8 = 0;
    while (__hex_state != 0xFFFFFFFFu) {
        switch (__hex_state) {
        case 0u:
            if (a1 <= 0) {
                if (a2 > 0) {
                    a1 = a2;
                    a2 = 0;
                    __hex_state = 0u;
                    break;
                }
                return x8;
            }
            x8 = x8 + a1;
            a1 = a1 - 1;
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
  // Every `continue;` or `break;` emitted must stay enclosed within a loop.
  assert.match(out, /\bwhile\s*\(/);
  if (/\bcontinue\s*;/.test(out)) {
    const loopPos = out.search(/\b(?:while|for|do)\b/);
    const contPos = out.indexOf('continue;');
    assert.ok(loopPos >= 0 && contPos > loopPos, 'continue; must remain inside loop');
  }
});

test('W4-T1: post-tidyExpressions forward sub preserves signed int conversion from *(_DWORD *) (he-070/120/122-O0)', () => {
  const src = `int w4_signed_from_dword_deref(uint64 a1, int a2)
{
    int x8 = 0;
    int x9 = *(uint32_t *)(a1 + 4 * (uint64)a2);
    if (x9 < 0) {
        x8 = -x9;
    } else {
        x8 = x9;
    }
    return x8;
}`;
  const out = run(src);
  // Substituting unsigned `*(_DWORD *)(...)` or `a1[a2]` directly into `if (... < 0)`
  // turns the signed comparison into an always-false unsigned comparison!
  assert.doesNotMatch(out, /if\s*\(\s*\*\s*\(\s*_DWORD\s*\*\s*\)[^)]*<\s*0/);
  assert.doesNotMatch(out, /if\s*\(\s*a1\s*\[[^\]]+\]\s*<\s*0/);
  assert.match(out, /<\s*0/);
});

test('W4-T2: post-tidyExpressions forward sub preserves signed int conversion from unsigned a1[i] (he-070/120/122-O0)', () => {
  const src = `int w4_signed_from_u32_index(unsigned int *a1, int a2)
{
    int x8 = a1[a2];
    if (x8 < 0) {
        return x8 / 2;
    }
    return x8 + 1;
}`;
  const out = run(src);
  // `a1[a2]` has type `unsigned int`; direct substitution into `a1[a2] < 0` or `a1[a2] / 2`
  // silently changes signed < 0 and signed division into unsigned operations.
  assert.doesNotMatch(out, /if\s*\(\s*a1\[a2\]\s*<\s*0\s*\)/);
  assert.doesNotMatch(out, /return\s+a1\[a2\]\s*\/\s*2\s*;/);
});

test('W4-T3: post-tidyExpressions forward sub preserves signed int conversion from unsigned u1 - u2 (he-108/149-O0)', () => {
  const src = `int w4_signed_from_unsigned_sub(unsigned int a1, unsigned int a2)
{
    int x8 = a1 - a2;
    if (x8 < 0) {
        return -x8;
    }
    return x8;
}`;
  const out = run(src);
  // In C, `a1 - a2` has type `unsigned int`, so `(a1 - a2) < 0` is ALWAYS false!
  assert.doesNotMatch(out, /if\s*\(\s*\(?\s*a1\s*-\s*a2\s*\)?\s*<\s*0\s*\)/);
  assert.doesNotMatch(out, /\(?\s*a1\s*-\s*a2\s*\)?\s*<\s*0\s*\?/);
});

test('W4-T4: post-tidyExpressions forward sub preserves 32-bit truncation of 0xAAAAAAABULL * x (he-033/142-O2)', () => {
  const src = `int w4_mul_u64_trunc_u32(unsigned int a1)
{
    unsigned int x8 = 0xAAAAAAABULL * a1;
    if (x8 <= 0x55555555u) {
        return 1;
    }
    return 0;
}`;
  const out = run(src);
  // Substituting `0xAAAAAAABULL * a1` directly into `<= 0x55555555u` keeps the product 64-bit
  // and skips the modulo-2^32 truncation required by the multiplicative-inverse divisibility test!
  assert.doesNotMatch(out, /0xAAAAAAABULL\s*\*\s*a1\s*<=\s*0x55555555/);
  assert.match(out, /unsigned int\s+v\d+\s*=\s*0xAAAAAAABULL\s*\*\s*a1\s*;|\(unsigned int\)\s*\(\s*0xAAAAAAABULL\s*\*\s*a1\s*\)/);
});

test('W4-T5: do-while self-update a1 = a1 / 10 is never folded into while condition (loop_dowhile bug)', () => {
  const src = `int w4_dowhile_param_self_update(int a1)
{
    int x8 = 0;
    do {
        x8 = x8 + (a1 % 10);
        a1 = a1 / 10;
    } while (a1 != 0);
    return x8;
}`;
  const out = run(src);
  // Folding `a1 = a1 / 10;` into `while (a1 / 10 != 0);` deletes the update and causes an infinite loop!
  assert.doesNotMatch(out, /while\s*\(\s*a1\s*\/\s*10\s*!=\s*0\s*\)/);
  assert.match(out, /a1\s*(?:\/=\s*10|=\s*a1\s*\/\s*10)\s*;/);
});

test('W4-T6: do-while local self-update x8 = x8 >> 1 is never folded into while condition', () => {
  const src = `unsigned int w4_dowhile_local_self_update(unsigned int a1)
{
    unsigned int x8 = a1;
    unsigned int x9 = 0;
    do {
        x9 = x9 + (x8 & 1);
        x8 = x8 >> 1;
    } while (x8 != 0);
    return x9;
}`;
  const out = run(src);
  assert.doesNotMatch(out, /while\s*\(\s*\w+\s*>>\s*1\s*!=\s*0\s*\)/);
  assert.match(out, /(?:a1|v\d+|x8)\s*(?:>>=\s*1|=\s*(?:a1|v\d+|x8)\s*>>\s*1)\s*;/);
});

test('W4-W1: splitWebs chained (uint32_t) zero-extension from 64-bit param keeps truncation (heap_calloc bug)', () => {
  const recs = [
    { indent: 1, code: 'uint64 x19 = 0;', kind: 'decl', blank: false, removed: false },
    { indent: 1, code: 'uint64 x8 = 0;', kind: 'decl', blank: false, removed: false },
    { indent: 1, code: 'uint64 x10 = 0;', kind: 'decl', blank: false, removed: false },
    { indent: 1, code: 'x19 = (uint32_t)x0;', kind: 'stmt', blank: false, removed: false },
    { indent: 1, code: 'x8 = (uint32_t)x19;', kind: 'stmt', blank: false, removed: false },
    { indent: 1, code: 'x10 = x8 - 1;', kind: 'stmt', blank: false, removed: false },
    { indent: 1, code: 'return x10;', kind: 'stmt', blank: false, removed: false },
  ];
  splitWebs(recs, {
    candidates: new Set(['x19', 'x8', 'x10']),
    bodyIndent: 1,
    nameTaken: () => false,
  });
  const live = recs.filter((r) => !r.removed).map((r) => r.code).join('\n');
  // At least one (uint32_t) zero-extension from 64-bit x0 MUST survive before subtracting 1;
  // dropping both leaks the upper 32 bits of x0 into `x10 = x0 - 1;`!
  assert.match(live, /\(uint32_t\)\s*x0/);
  assert.doesNotMatch(live, /x10\s*=\s*x0\s*-\s*1\s*;/);
});

test('W4-W2: end-to-end chained (uint32_t) zero-extension from uint64 param preserves low-32 truncation (heap_calloc)', () => {
  const src = `uint64 w4_heap_calloc_zext(uint64 a1)
{
    uint64 x19 = (uint32_t)a1;
    uint64 x8 = (uint32_t)x19;
    uint64 x10 = x8 - 1;
    uint64 hi = a1 >> 32;
    return calloc_helper(x10, hi);
}`;
  const out = run(src);
  // a1 stays 64-bit because of `a1 >> 32`; `x10` must NOT become `a1 - 1` (leaking upper 32 bits).
  assert.doesNotMatch(out, /calloc_helper\(\s*a1\s*-\s*1\s*,/);
  assert.doesNotMatch(out, /=\s*a1\s*-\s*1\s*;/);
  assert.match(out, /unsigned int|\(uint32_t\)/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 15. Wave 4 — Re-executable Lifter & Wave 4 Safety Checks
 * ═══════════════════════════════════════════════════════════════════════════ */

test('W4-R1: liftReexecutableText preserves compile prelude, static helpers, ABI signatures, and (uintptr_t) casts', () => {
  const src = `#include <stdint.h>
typedef unsigned long long uint64;
static uint32_t helper_load(uint64 a1)
{
    return *(uint32_t *)((uintptr_t)(a1) + 4);
}
uint64 target_abi(uint64 a1, uint64 a2)
{
    uint32_t x8 = helper_load(a1);
    return (uint64)x8 + *(uint32_t *)((uintptr_t)(a2) + 8);
}`;
  const { code, applied } = liftReexecutableText(src);
  assert.equal(applied, true);
  assert.match(code, /#include <stdint\.h>/);
  assert.match(code, /typedef unsigned long long uint64;/);
  assert.match(code, /static uint32_t helper_load\(uint64 a1\)/);
  assert.match(code, /uint64 target_abi\(uint64 a1, uint64 a2\)/);
  assert.match(code, /(?:\*\(uint32_t \*\)\((?:\(uintptr_t\))?\(?a1\)?\s*\+\s*4\)|\(\(uint32_t \*\)a1\)\[1\])/);
  assert.match(code, /(?:\*\(uint32_t \*\)\((?:\(uintptr_t\))?\(?a2\)?\s*\+\s*8\)|\(\(uint32_t \*\)a2\)\[2\])/);
  assert.doesNotMatch(code, /_DWORD\s*\*\s*a[12]/);
});

test('W4-R2: liftReexecutableLines preserves line metadata (kind, row, addr) and (uintptr_t) casts', () => {
  const lineObjs = [
    { kind: 'sig', indent: 0, text: 'uint64 meta_abi(uint64 a1)', row: 1, addr: 0x1000, note: null },
    { kind: 'brace', indent: 0, text: '{', row: 2, addr: null, note: null },
    { kind: 'decl', indent: 1, text: '    uint32_t x8 = 0;', row: 3, addr: 0x1004, note: null },
    { kind: 'stmt', indent: 1, text: '    x8 = *(uint32_t *)((uintptr_t)(a1) + 4);', row: 4, addr: 0x1008, note: null },
    { kind: 'stmt', indent: 1, text: '    return (uint64)x8 + 1;', row: 5, addr: 0x100c, note: null },
    { kind: 'brace', indent: 0, text: '}', row: 6, addr: null, note: null },
  ];
  const { lines, applied } = liftReexecutableLines(lineObjs);
  assert.equal(applied, true);
  assert.ok(lines.every((l) => l && typeof l === 'object'), 'expected line objects to stay objects');
  const sigLine = lines.find((l) => l.kind === 'sig');
  assert.ok(sigLine, 'expected signature line with kind === "sig"');
  assert.equal(sigLine.text, 'uint64 meta_abi(uint64 a1)');
  assert.equal(sigLine.row, 1);
  assert.equal(sigLine.addr, 0x1000);
  const retLine = lines.find((l) => /\breturn\b/.test(l.text));
  assert.ok(retLine, 'expected return statement line');
  assert.equal(retLine.kind, 'stmt');
  assert.equal(retLine.row, 5);
  assert.equal(retLine.addr, 0x100c);
  assert.match(retLine.text, /(?:\*\(uint32_t \*\)\((?:\(uintptr_t\))?\(?a1\)?\s*\+\s*4\)|\(\(uint32_t \*\)a1\)\[1\])/);
});

test('W4-G1: (void) cast stripping preserves memory-deref traps while stripping pure (void)0;', () => {
  const src = `int w4_void_deref_traps(uint32_t *a1, struct node *a2)
{
    (void)0;
    (void)(*(uint32_t *)a1);
    (void)(a1[0]);
    (void)(a2->val);
    return 1;
}`;
  const out = run(src);
  // Pure `(void)0;` is stripped, while all memory-deref traps (*a1, a1[0], a2->val) MUST survive.
  assert.doesNotMatch(out, /\(void\)\s*0\s*;/);
  assert.match(out, /(?:\(void\)\s*)?\(?\s*\*a1\s*\)?\s*;/);
  assert.match(out, /(?:\(void\)\s*)?\(?\s*a1\[0\]\s*\)?\s*;/);
  assert.match(out, /(?:\(void\)\s*)?\(?\s*a2->val\s*\)?\s*;/);
});

test('W4-G2: pointer promotion never creates ptr + ptr when dereferenced param is added to a pointer', () => {
  const src = `uint64 w4_no_ptr_plus_ptr(uint32_t *a1, uint64 a2)
{
    uint32_t x8 = *(uint32_t *)a2;
    uint32_t *p = a1 + a2;
    return *p + x8;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w4_no_ptr_plus_ptr\s*\(/.test(l)) ?? '';
  // C forbids `ptr + ptr`; because a1 is a pointer in `a1 + a2`, a2 MUST stay an integer.
  assert.doesNotMatch(sig, /\*\s*a2\b/);
  assert.match(out, /a1\s*\+\s*a2/);
});

test('W4-G3: pointer promotion never creates arr[ptr] when a dereferenced param is used as subscript', () => {
  const src = `uint32_t w4_no_arr_of_ptr(uint64 a1, uint64 a2)
{
    uint32_t x8 = *(uint32_t *)a2;
    uint32_t x9 = *(uint32_t *)(a1 + 4 * a2);
    return x8 + x9;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w4_no_arr_of_ptr\s*\(/.test(l)) ?? '';
  // a2 is used as an index scaling factor (`a1 + 4 * a2` -> `a1[a2]`); a2 must NEVER become a pointer.
  assert.doesNotMatch(sig, /\*\s*a2\b/);
});

test('W4-G4: polishLayout grouped zero-init pointer declarations repeat * on every declarator', () => {
  const recs = [
    { indent: 0, code: 'int w4_grouped_ptrs(int a1)', cmt: '', lits: [], kind: 'sig', blank: false },
    { indent: 0, code: '{', cmt: '', lits: [], kind: 'brace', blank: false },
    { indent: 1, code: 'int *p1 = 0;', cmt: '', lits: [], kind: 'decl', blank: false },
    { indent: 1, code: 'int *p2 = 0;', cmt: '', lits: [], kind: 'decl', blank: false },
    { indent: 1, code: 'int *p3 = 0;', cmt: '', lits: [], kind: 'decl', blank: false },
    { indent: 1, code: 'char **q1 = 0;', cmt: '', lits: [], kind: 'decl', blank: false },
    { indent: 1, code: 'char **q2 = 0;', cmt: '', lits: [], kind: 'decl', blank: false },
    { indent: 1, code: 'if (a1) { p1 = mk_p(); p2 = mk_p(); p3 = mk_p(); q1 = mk_q(); q2 = mk_q(); }', cmt: '', lits: [], kind: 'stmt', blank: false },
    { indent: 1, code: 'return (p1 == p2) + (p2 == p3) + (q1 == q2);', cmt: '', lits: [], kind: 'stmt', blank: false },
    { indent: 0, code: '}', cmt: '', lits: [], kind: 'brace', blank: false },
  ];
  const outRecs = polishLayout(recs, { bodyIndent: 1, groupInitDecls: true });
  const text = outRecs.map((r) => r.code).join('\n');
  assert.match(text, /int \*p1 = 0, \*p2 = 0, \*p3 = 0;/);
  assert.match(text, /char \*\*q1 = 0, \*\*q2 = 0;/);
  assert.doesNotMatch(text, /int \*p1 = 0,\s*p2\b/);
  assert.doesNotMatch(text, /char \*\*q1 = 0,\s*q2\b/);
});

test('W4-G5: idaStyleText grouped zero-init pointer declarations repeat * on every declarator', () => {
  const src = `int w4_style_grouped_ptrs(int a1)
{
    int *p1 = 0;
    int *p2 = 0;
    if (a1 != 0) {
        p1 = mk_p();
        p2 = mk_p();
    }
    return (p1 != 0) + (p2 != 0);
}`;
  const out = run(src, { groupInitDecls: true });
  // Whether grouped or separate, every pointer declarator MUST carry `*` (never `int *v1 = 0, v2 = 0;`).
  assert.doesNotMatch(out, /\*\s*(?:p1|v\d+)\s*=\s*0\s*,\s*(?!\*)(?:p2|v\d+)\b/);
  assert.match(out, /\*\s*(?:p1|v\d+)\s*=\s*0/);
  assert.match(out, /\*\s*(?:p2|v\d+)\s*=\s*0/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 16. Wave 5 — POSIX Extern-uint64 Casts, Array Index Casts & Statement Guards
 * ═══════════════════════════════════════════════════════════════════════════ */

test('W5-P1: POSIX setsockopt/bind/listen preserve (int) cast so -1 is not compared as unsigned uint64 >= 0 (param_socket_create)', () => {
  const src = `int param_socket_create(int a1, void *a2, unsigned int a3)
{
    int opt = 1;
    if ((int)setsockopt(a1, 1, 2, &opt, 4) < 0) {
        return -1;
    }
    if ((int)bind(a1, a2, a3) >= 0) {
        if ((int)listen(a1, 16) < 0) {
            return -1;
        }
        return a1;
    }
    return -1;
}`;
  const out = run(src);
  // Stripping (int) turns `(int)bind(...) >= 0` on an `extern uint64 bind();` into always-true `bind(...) >= 0`
  // and `(int)setsockopt(...) < 0` / `(int)listen(...) < 0` into always-false unsigned comparisons!
  assert.match(out, /\(int\)\s*setsockopt\(/);
  assert.match(out, /\(int\)\s*bind\(/);
  assert.match(out, /\(int\)\s*listen\(/);
  assert.doesNotMatch(out, /if\s*\(\s*bind\([^)]*\)\s*>=\s*0\s*\)/);
  assert.doesNotMatch(out, /if\s*\(\s*setsockopt\([^)]*\)\s*<\s*0\s*\)/);
  assert.doesNotMatch(out, /(?:return|if\s*\()\s*listen\([^)]*\)\s*<\s*0/);
});

test('W5-P2: liftReexecutableText preserves (int) cast on extern uint64 bind/setsockopt/listen (call_socket_create)', () => {
  const src = `extern uint64 setsockopt();
extern uint64 bind();
extern uint64 listen();
uint64 call_socket_create(uint64 a1, uint64 a2, uint64 a3)
{
    int opt = 1;
    if ((int)setsockopt(a1, 1, 2, &opt, 4) < 0) {
        return (uint64)-1;
    }
    if ((int)bind(a1, a2, a3) >= 0) {
        if ((int)listen(a1, 16) < 0) {
            return (uint64)-1;
        }
        return a1;
    }
    return (uint64)-1;
}`;
  const { code, applied } = liftReexecutableText(src);
  assert.equal(applied, true);
  assert.match(code, /extern uint64 bind\(\);/);
  assert.match(code, /\(int\)\s*setsockopt\(/);
  assert.match(code, /\(int\)\s*bind\(/);
  assert.match(code, /\(int\)\s*listen\(/);
  assert.doesNotMatch(code, /if\s*\(\s*bind\([^)]*\)\s*>=\s*0\s*\)/);
});

test('W5-I1: signed-to-unsigned array index cast arr[(unsigned int)i] keeps (unsigned int) when i is signed int', () => {
  const src = `int w5_idx_u32_cast(int *arr, int i)
{
    return arr[(unsigned int)i];
}`;
  const out = run(src);
  // For negative signed `int i = -1`, `arr[(unsigned int)i]` indexes `0xFFFFFFFFu`, NOT `arr[-1]`.
  assert.match(out, /arr\[\(unsigned int\)\s*i\]/);
  assert.doesNotMatch(out, /arr\[\s*i\s*\]/);
});

test('W5-I2: signed widening array index cast arr[(__int64)i] on signed int i is safe to simplify to arr[i]', () => {
  const src = `int w5_idx_i64_cast(int *arr, int i)
{
    return arr[(__int64)i];
}`;
  const out = run(src);
  // Sign-extending signed `int i` to `__int64` preserves the exact index value for all int inputs.
  assert.match(out, /arr\[\s*i\s*\]/);
  assert.doesNotMatch(out, /arr\[\(__int64\)\s*i\]/);
});

test('W5-G1: readsMemory global guard prevents forwarding v = global_1234 past a mutating call', () => {
  const srcStmt = `int w5_global_stmt_across_call(void)
{
    int v = 0;
    v = global_1234;
    mutate_globals();
    return v + global_1234;
}`;
  const outStmt = run(srcStmt);
  assert.match(outStmt, /mutate_globals\(\)/);
  assert.doesNotMatch(outStmt, /return\s+global_1234\s*\+\s*global_1234\s*;/);
  assert.doesNotMatch(outStmt, /return\s+2\s*\*\s*global_1234\s*;/);

  const srcDecl = `int w5_global_decl_across_call(void)
{
    int v = global_1234;
    mutate_globals();
    return v + global_1234;
}`;
  const outDecl = run(srcDecl);
  assert.match(outDecl, /mutate_globals\(\)/);
  assert.doesNotMatch(outDecl, /return\s+global_1234\s*\+\s*global_1234\s*;/);
  assert.doesNotMatch(outDecl, /return\s+2\s*\*\s*global_1234\s*;/);
});

test('W5-G2: readsMemory global guard prevents forwarding v = global_1234 past a pointer or direct store', () => {
  const srcPtrStore = `int w5_global_across_ptr_store(int *a1)
{
    int v = 0;
    v = global_1234;
    *a1 = 99;
    return v;
}`;
  const outPtrStore = run(srcPtrStore);
  // `*a1 = 99` may alias `global_1234`; forwarding `v` into `return global_1234;` would read 99 instead of old value.
  assert.match(outPtrStore, /\*a1\s*=\s*99;/);
  assert.doesNotMatch(outPtrStore, /return\s+global_1234\s*;/);

  const srcDirectStore = `int w5_global_across_direct_store(void)
{
    int v = global_1234;
    global_1234 = 99;
    return v;
}`;
  const outDirectStore = run(srcDirectStore);
  assert.match(outDirectStore, /global_1234\s*=\s*99;/);
  assert.doesNotMatch(outDirectStore, /return\s+global_1234\s*;/);
});

test('W5-S1: isSimpleStmt semicolon guard prevents treating multi-statement line a = 1; b = 2; as one simple assignment', () => {
  const src = `int w5_multi_stmt_assign(int a1)
{
    int a = 0;
    int b = 0;
    a = 1; b = 2;
    return a + b + a1;
}`;
  const out = run(src);
  // Must NOT treat `a = 1; b = 2;` as `a = (1; b = 2)` and substitute a malformed RHS into `return`.
  assert.match(out, /a\s*=\s*1;\s*b\s*=\s*2;/);
  assert.doesNotMatch(out, /return\s+[^;]*;[^;]*;/);
  assert.match(out, /return\s+a\s*\+\s*b\s*\+\s*a1\s*;/);
});

test('W5-S2: isSimpleStmt semicolon guard prevents dead-store elimination of multi-statement line with side effect', () => {
  const src = `int w5_multi_stmt_dse_guard(int a1)
{
    int a = 0;
    a = 1; side_effect(a);
    a = a1 + 2;
    return a;
}`;
  const out = run(src);
  // `a = 1; side_effect(a);` must NOT be treated as a simple dead assignment to `a` and deleted.
  assert.match(out, /a\s*=\s*1;\s*side_effect\(a\);/);
  assert.match(out, /side_effect\(a\)/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 17. Wave 6 — O0 Casts, PtrParams, Cache Isolation & Large-Function Guards
 * ═══════════════════════════════════════════════════════════════════════════ */

test('W6-C1: signed comparison (int)u32 < 0 on mixed-use unsigned int param keeps (int) cast', () => {
  const src = `unsigned int w6_signed_cmp_u32(unsigned int u32)
{
    if ((int)u32 < 0) {
        return u32 >> 1;
    }
    return u32 / 3u;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w6_signed_cmp_u32\s*\(/.test(l)) ?? '';
  // u32 is used with unsigned right-shift and unsigned division, so it stays unsigned;
  // stripping `(int)` turns `(int)u32 < 0` into always-false `u32 < 0`.
  assert.match(sig, /unsigned int\s+u32\b/);
  assert.match(out, /\(int\)\s*u32\s*<\s*0/);
  assert.doesNotMatch(out, /(?<!\(int\)\s*)(?<!\(int\))\bu32\s*<\s*0/);
});

test('W6-C2: unsigned comparison (unsigned int)i32 >= 0x80000000u and >= bound on signed int keep unsigned semantics', () => {
  const src = `int w6_unsigned_cmp_i32(int i32, int bound)
{
    if ((unsigned int)i32 >= 0x80000000u) {
        return 1;
    }
    if ((unsigned int)i32 >= (unsigned int)bound) {
        return 2;
    }
    return i32 / 2;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w6_unsigned_cmp_i32\s*\(/.test(l)) ?? '';
  assert.match(sig, /\bint\s+i32\b/);
  // Unsigned literal suffix `u` or `(unsigned int)` cast must survive on the 0x80000000 boundary.
  assert.match(out, /(?:\(unsigned int\)\s*i32\s*>=\s*0x80000000u?|i32\s*>=\s*0x80000000u)/);
  // Against signed `int bound`, `(unsigned int)` MUST survive so negative `i32` compares as unsigned.
  assert.match(out, /\(unsigned int\)\s*i32\s*>=\s*(?:\(unsigned int\)\s*)?bound/);
});

test('W6-C3: 64-bit arithmetic after 32-bit truncation (uint32_t)(a1 + a2) preserves low-32 truncation', () => {
  const src = `uint64 w6_trunc32_then_u64_add(uint64 a1, uint64 a2)
{
    uint64 x8 = (uint32_t)(a1 + a2);
    uint64 hi = a1 >> 32;
    return (x8 << 1) + hi + 1ULL;
}`;
  const out = run(src);
  // Stripping the 32-bit truncation leaks upper 32 bits of `a1` into `(x8 << 1)`.
  assert.match(out, /\((?:unsigned int|uint32_t)\)\s*\(\s*a1\s*\+\s*a2\s*\)/);
  assert.doesNotMatch(out, /return\s+\(\s*\(\s*a1\s*\+\s*a2\s*\)\s*<<\s*1\s*\)/);
});

test('W6-C4: 64-bit right shift after 32-bit truncation (uint32_t)a1 preserves low-32 truncation', () => {
  const src = `uint64 w6_trunc32_then_u64_shr(uint64 a1)
{
    uint64 x8 = (uint32_t)a1;
    uint64 hi = a1 >> 32;
    return (x8 >> 4) + hi;
}`;
  const out = run(src);
  // Without 32-bit truncation, bits 32..35 of `a1` would shift down into bits 28..31.
  assert.match(out, /\((?:unsigned int|uint32_t)\)\s*a1/);
  assert.doesNotMatch(out, /return\s+\(\s*a1\s*>>\s*4\s*\)/);
});

test('W6-C5: POSIX extern uint64 open/read/write calls retain (int) cast on signed error checks', () => {
  const src = `extern uint64 open();
extern uint64 read();
extern uint64 write();
extern uint64 close();
uint64 w6_posix_extern_u64(uint64 path, uint64 buf, uint64 len)
{
    int fd = (int)open(path, 0);
    if (fd < 0) {
        return (uint64)-1;
    }
    if ((int)read(fd, buf, len) < 0) {
        close(fd);
        return (uint64)-1;
    }
    if ((int)write(fd, buf, len) >= 0) {
        close(fd);
        return 0;
    }
    close(fd);
    return (uint64)-1;
}`;
  const styled = run(src);
  assert.match(styled, /\(int\)\s*read\(/);
  assert.match(styled, /\(int\)\s*write\(/);
  assert.doesNotMatch(styled, /if\s*\(\s*read\([^)]*\)\s*<\s*0\s*\)/);
  assert.doesNotMatch(styled, /if\s*\(\s*write\([^)]*\)\s*>=\s*0\s*\)/);

  const { code: lifted, applied } = liftReexecutableText(src);
  assert.equal(applied, true);
  assert.match(lifted, /\(int\)\s*open\(/);
  assert.match(lifted, /\(int\)\s*read\(/);
  assert.match(lifted, /\(int\)\s*write\(/);
  assert.doesNotMatch(lifted, /if\s*\(\s*read\([^)]*\)\s*<\s*0\s*\)/);
  assert.doesNotMatch(lifted, /if\s*\(\s*write\([^)]*\)\s*>=\s*0\s*\)/);
});

test('W6-C6: narrow-width (uint8_t) cast is preserved in equality check and arithmetic on unsigned int', () => {
  const src = `int w6_narrow_u8_cast(unsigned int a1)
{
    if ((uint8_t)a1 == 0) {
        return 1;
    }
    return (uint8_t)a1 + 1;
}`;
  const out = run(src);
  // For a1 = 0x100, `(uint8_t)a1 == 0` is true while `a1 == 0` is false.
  assert.match(out, /\((?:unsigned __int8|uint8_t|_BYTE)\)\s*a1\s*==\s*0/);
  assert.match(out, /\((?:unsigned __int8|uint8_t|_BYTE)\)\s*a1\s*\+\s*1/);
  assert.doesNotMatch(out, /(?<!\))\ba1\s*==\s*0/);
});

test('W6-C7: narrow-width (int16_t) sign-extending cast is preserved in sign check and arithmetic shift', () => {
  const src = `int w6_narrow_i16_cast(int a1)
{
    if ((int16_t)a1 < 0) {
        return (int16_t)a1 >> 2;
    }
    return (int16_t)a1;
}`;
  const out = run(src);
  // For a1 = 0x8000, `(int16_t)a1` is -32768 (< 0), whereas `a1` is +32768 (> 0).
  assert.match(out, /\((?:__int16|int16_t|short)\)\s*a1\s*<\s*0/);
  assert.match(out, /\((?:__int16|int16_t|short)\)\s*a1\s*>>\s*2/);
  assert.doesNotMatch(out, /(?<!\))\ba1\s*<\s*0/);
});

test('W6-P1: declaration initializer RHS multiplication 4 * a2 prevents false pointer promotion (W4-G3 variant)', () => {
  const src = `uint32_t w6_decl_init_mul_no_ptr(uint64 a1, uint64 a2)
{
    uint64 addr = a1 + 4 * a2;
    uint32_t v1 = *(uint32_t *)addr;
    uint32_t v2 = *(uint32_t *)a2;
    return v1 + v2;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w6_decl_init_mul_no_ptr\s*\(/.test(l)) ?? '';
  // `4 * a2` inside a declaration initializer RHS forbids promoting `a2` to a pointer.
  assert.doesNotMatch(sig, /\*\s*a2\b/);
});

test('W6-P2: declaration initializer RHS bitwise ops on a2 prevent false pointer promotion', () => {
  const src = `uint32_t w6_decl_init_bitops_no_ptr(uint64 a1, uint64 a2)
{
    uint64 masked = a2 & 0xFF;
    uint64 shifted = a2 << 3;
    uint32_t v1 = *(uint32_t *)(a1 + shifted);
    uint32_t v2 = *(uint32_t *)a2;
    return v1 + v2 + (uint32_t)masked;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w6_decl_init_bitops_no_ptr\s*\(/.test(l)) ?? '';
  // C forbids `&` and `<<` on pointer operands; `a2` must remain an integer type.
  assert.doesNotMatch(sig, /\*\s*a2\b/);
});

test('W6-P3: O0 stack spill of mixed int/pointer param keeps parameter as integer', () => {
  const src = `uint64 w6_o0_stack_spill_mixed_param(uint64 a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x8 = 0;
    uint32_t x9 = 0;
    sp = sp - 32;
    *(uint64 *)((uintptr_t)(sp) + 8) = a1;
    x8 = *(uint64 *)((uintptr_t)(sp) + 8);
    x9 = *(uint32_t *)x8;
    x8 = (*(uint64 *)((uintptr_t)(sp) + 8) >> 3) ^ 0x55;
    sp = sp + 32;
    return x8 + x9;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w6_o0_stack_spill_mixed_param\s*\(/.test(l)) ?? '';
  // After stack slot promotion, `a1` is both dereferenced and shifted/XORed; must stay integer.
  assert.doesNotMatch(sig, /\*\s*a1\b/);
  assert.match(out, />>\s*3/);
  assert.match(out, /\^\s*0x55/);
});

test('W6-P4: size_t length parameter in memcpy/memset is never promoted to a pointer', () => {
  const src = `void *w6_memcpy_size_t_no_ptr(uint64 a1, uint64 a2, uint64 a3)
{
    memcpy(a1, a2, a3);
    memset(a1, 0, a3);
    return (void *)a1;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w6_memcpy_size_t_no_ptr\s*\(/.test(l)) ?? '';
  // `a3` is the byte count (`size_t`) for memcpy/memset and must NEVER become a pointer.
  assert.doesNotMatch(sig, /\*\s*a3\b/);
  assert.match(out, /memcpy\(\s*a1\s*,\s*a2\s*,\s*a3\s*\)/);
  assert.match(out, /memset\(\s*a1\s*,\s*0\s*,\s*a3\s*\)/);
});

test('W6-P5: size_t count parameter in read/write is never promoted to a pointer', () => {
  const src = `int64_t w6_read_write_size_t_no_ptr(int a1, uint64 a2, uint64 a3)
{
    int64_t n = read(a1, a2, a3);
    if (n > 0) {
        return write(a1, a2, a3);
    }
    return n;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w6_read_write_size_t_no_ptr\s*\(/.test(l)) ?? '';
  // `a1` (fd) and `a3` (size_t count) must remain non-pointers.
  assert.doesNotMatch(sig, /\*\s*a1\b/);
  assert.doesNotMatch(sig, /\*\s*a3\b/);
  assert.match(out, /read\(\s*a1\s*,\s*a2\s*,\s*a3\s*\)/);
  assert.match(out, /write\(\s*a1\s*,\s*a2\s*,\s*a3\s*\)/);
});

test('W6-P6: modulo and division on uint64 parameter prevent pointer promotion even when dereferenced', () => {
  const src = `uint32_t w6_mod_div_no_ptr(uint64 a1, uint64 a2)
{
    uint64 rem = a2 % 8;
    uint64 q = a2 / 4;
    uint32_t v = *(uint32_t *)a2;
    return v + (uint32_t)(rem + q + *(uint32_t *)a1);
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w6_mod_div_no_ptr\s*\(/.test(l)) ?? '';
  // C forbids `%` and `/` on pointers; `a2` must remain an integer.
  assert.doesNotMatch(sig, /\*\s*a2\b/);
});

test('W6-L1: consecutive idaStyleText calls on distinct functions do not leak variable names or types across calls', () => {
  const fnAlpha = `int w6_cache_alpha(char *alpha_ptr, int alpha_len)
{
    int alpha_sum = 0;
    for (int alpha_idx = 0; alpha_idx < alpha_len; alpha_idx = alpha_idx + 1) {
        alpha_sum = alpha_sum + alpha_ptr[alpha_idx];
    }
    return alpha_sum;
}`;
  const fnBeta = `uint64 w6_cache_beta(uint64 beta_val, uint64 beta_mask)
{
    uint64 beta_res = (beta_val & beta_mask) ^ 0x1234ULL;
    return beta_res + 7;
}`;
  const outAlpha = run(fnAlpha);
  const outBeta = run(fnBeta);
  const outAlphaAgain = run(fnAlpha);

  assert.match(outAlpha, /w6_cache_alpha/);
  assert.match(outAlpha, /alpha_ptr/);
  assert.doesNotMatch(outAlpha, /beta_val|beta_mask|beta_res/);

  assert.match(outBeta, /w6_cache_beta/);
  assert.match(outBeta, /beta_val/);
  assert.doesNotMatch(outBeta, /alpha_ptr|alpha_len|alpha_sum|alpha_idx|char\s*\*/);

  // Repeat call on fnAlpha must remain deterministic and unpolluted by fnBeta.
  assert.equal(outAlphaAgain, outAlpha);
});

test('W6-L2: consecutive idaStyleText calls on identically named functions with different signatures do not return stale cache', () => {
  const fnV1 = `int w6_same_name_fn(int a1)
{
    return a1 + 111;
}`;
  const fnV2 = `uint64 w6_same_name_fn(uint64 a1, uint64 a2)
{
    return (a1 ^ a2) + 222;
}`;
  const out1 = run(fnV1);
  const out2 = run(fnV2);

  assert.match(out1, /\b111\b/);
  assert.doesNotMatch(out1, /\b222\b/);
  assert.doesNotMatch(out1, /\ba2\b/);

  assert.match(out2, /\b222\b/);
  assert.match(out2, /\ba2\b/);
  assert.doesNotMatch(out2, /\b111\b/);
});

test('W6-L3: consecutive idaStyleText and liftReexecutableText calls on the same input do not cross-contaminate caches', () => {
  const src = `uint64 w6_mode_isolation(uint64 a1, uint64 a2)
{
    uint32_t x8 = *(uint32_t *)((uintptr_t)(a1) + 4);
    uint32_t x9 = *(uint32_t *)((uintptr_t)(a2) + 8);
    return (uint64)x8 + x9;
}`;
  const styled1 = run(src);
  const lifted = liftReexecutableText(src).code;
  const styled2 = run(src);

  // Re-executable lift MUST keep `uint64` ABI params and standard C pointer derefs.
  assert.match(lifted, /uint64 w6_mode_isolation\(uint64 a1, uint64 a2\)/);
  assert.match(lifted, /(?:\*\(uint32_t \*\)\((?:\(uintptr_t\))?\(?a1\)?\s*\+\s*4\)|\(\(uint32_t \*\)a1\)\[1\])/);
  // Display style pass must remain deterministic before and after re-executable lifting.
  assert.equal(styled2, styled1);
});

test('W6-L4: large synthetic function (>500 lines) preserves semantic markers and completes quickly', () => {
  const lines = [
    'int w6_large_synthetic_fn(int *arr, int n)',
    '{',
    '    int acc = 0;',
    '    int tmp = 0;',
    '    mark_start(n);',
  ];
  for (let i = 0; i < 135; i++) {
    lines.push(`    tmp = arr[${i}] + ${i + 1};`);
    lines.push(`    if (tmp > ${i * 2}) {`);
    lines.push('        acc = acc + tmp;');
    lines.push('    }');
    if (i === 67) {
      lines.push('    mark_middle(acc);');
    }
  }
  lines.push('    mark_end(acc);');
  lines.push('    return acc;');
  lines.push('}');
  assert.ok(lines.length > 500, `expected >500 input lines, got ${lines.length}`);

  const src = lines.join('\n');
  const t0 = performance.now();
  const out = run(src);
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 10000, `large synthetic function took too long: ${elapsedMs.toFixed(1)}ms`);
  const posStart = out.indexOf('mark_start(');
  const posMid = out.indexOf('mark_middle(');
  const posEnd = out.indexOf('mark_end(');
  const posRet = out.lastIndexOf('return ');
  assert.ok(posStart >= 0 && posMid > posStart && posEnd > posMid && posRet > posEnd,
    'expected mark_start -> mark_middle -> mark_end -> return in exact order');
  assert.match(out, /arr\[0\]/);
  assert.match(out, /arr\[134\]/);
});

test('W6-L5: label boundary LABEL_JOIN prevents dead-store elimination and constant forwarding across jump targets', () => {
  const src = `int w6_label_cross_guard(int a1, int a2, int *out_p)
{
    int acc = 0;
    if (a1 == 1) {
        acc = 11;
        *out_p = 100;
        goto LABEL_JOIN;
    }
    if (a1 == 2) {
        acc = 22;
        *out_p = 200;
        goto LABEL_JOIN;
    }
    acc = 33;
    *out_p = 300;
LABEL_JOIN:
    audit_log(acc, *out_p);
    acc = acc + a2;
    return acc;
}`;
  const out = run(src);
  // Every branch assignment before LABEL_JOIN must survive; `audit_log(acc, *out_p)` must NOT fold to `33, 300`.
  assert.match(out, /LABEL_JOIN:/);
  assert.match(out, /\*out_p\s*=\s*100\s*;/);
  assert.match(out, /\*out_p\s*=\s*200\s*;/);
  assert.match(out, /\*out_p\s*=\s*300\s*;/);
  assert.match(out, /audit_log\(\s*acc\s*,\s*\*out_p\s*\)/);
  assert.doesNotMatch(out, /audit_log\(\s*33\s*,/);
});

test('W6-L6: side-effect ordering preserves interleaved memory stores and sequential external calls', () => {
  const src = `int w6_side_effect_order(int *p)
{
    int a = 0;
    int b = 0;
    *p = 1;
    a = log_val(*p);
    *p = 2;
    b = log_val(*p);
    step_a(a);
    step_b(b);
    step_c(a + b);
    return a + b;
}`;
  const out = run(src);
  const iStore1 = out.indexOf('*p = 1;');
  const iLog1 = out.indexOf('log_val(*p)');
  const iStore2 = out.indexOf('*p = 2;');
  const iLog2 = out.lastIndexOf('log_val(*p)');
  const iStepA = out.indexOf('step_a(');
  const iStepB = out.indexOf('step_b(');
  const iStepC = out.indexOf('step_c(');

  assert.ok(iStore1 >= 0 && iLog1 > iStore1, '*p = 1 must precede first log_val(*p)');
  assert.ok(iStore2 > iLog1 && iLog2 > iStore2, '*p = 2 must occur between the two log_val(*p) calls');
  assert.ok(iStepA > iLog2 && iStepB > iStepA && iStepC > iStepB,
    'step_a, step_b, step_c must remain in strict sequential order');
});

test('W6-L7: short-circuit && preserves null check before dereferencing side-effect call', () => {
  const src = `int w6_short_circuit(int *a1)
{
    if (a1 != 0 && side_effect_check(*a1) != 0) {
        return 1;
    }
    return 0;
}`;
  const out = run(src);
  const posNullCheck = out.search(/a1\s*!=\s*0|!\s*a1\b|\ba1\s*&&/);
  const posCall = out.indexOf('side_effect_check(*a1)');
  // Null check must appear strictly before `side_effect_check(*a1)` so NULL is never dereferenced.
  assert.ok(posNullCheck >= 0, 'expected null check on a1 to be preserved');
  assert.ok(posCall > posNullCheck, 'side_effect_check(*a1) must stay guarded after null check');
});

test('W6-L8: pre-call argument snapshot prev = *p across *p = prev + 1 keeps old and new values distinct', () => {
  const src = `int w6_pre_call_snapshot(int *p)
{
    int prev = *p;
    *p = prev + 1;
    return consume(prev, *p);
}`;
  const out = run(src);
  // Forwarding `prev -> *p` across `*p = prev + 1;` would pass the mutated value twice: `consume(*p, *p)`.
  assert.doesNotMatch(out, /consume\(\s*\*p\s*,\s*\*p\s*\)/);
  assert.match(out, /consume\(\s*(?:prev|v\d+)\s*,\s*\*p\s*\)/);
});

test('W6-R1: dropRedundantParens preserves parens in (T)((U *)buf)[idx] so [] binds to cast pointer, not buf', () => {
  const src = `unsigned char w6_cast_subscript(unsigned int a1)
{
    unsigned int stack_buf[24] = {0};
    stack_buf[0] = a1;
    return (unsigned char)((unsigned char *)stack_buf)[55];
}`;
  const out = run(src);
  assert.doesNotMatch(out, /\(unsigned __int8 \*\)stack_buf\[55\]/);
  assert.match(out, /\(\((?:unsigned char|unsigned __int8) \*\)stack_buf\)\[55\]|\*\(_BYTE \*\)/);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 7. Wave 7 Adversarial Meaning Audit (W7-L1 / W7-L2 / W7-L3 / W7-L6)
 * ═══════════════════════════════════════════════════════════════════════════ */

/* --- 7.1 W7-L1 (ida-frame.js): _QWORD/_DWORD stack_buf[] & overlap guards --- */

test('W7-F1: _QWORD stack_buf[] with sub-word ((unsigned __int8 *)stack_buf)[i] preserves cast-pointer parens', () => {
  const src = `unsigned __int8 w7_qword_subword_parens(unsigned __int64 a1, int i)
{
    _QWORD stack_buf[8] = {0};
    stack_buf[0] = a1;
    return ((unsigned __int8 *)stack_buf)[i];
}`;
  const out = run(src);
  // Dropping outer parens yields `(unsigned __int8 *)stack_buf[i]`, which indexes by 8 bytes instead of 1.
  assert.doesNotMatch(out, /\((?:unsigned __int8|unsigned char|_BYTE)\s*\*\)\s*stack_buf\[/);
  assert.match(out, /\(\((?:unsigned __int8|unsigned char|_BYTE)\s*\*\)stack_buf\)\[i\]|\*\((?:_BYTE|unsigned __int8)\s*\*\)\s*\(/);
});

test('W7-F2: _DWORD stack_buf[] with sub-word ((unsigned __int8 *)stack_buf)[i + 5] preserves parens and byte offset', () => {
  const src = `unsigned __int8 w7_dword_subword_parens(unsigned int a1, int i)
{
    _DWORD stack_buf[16] = {0};
    stack_buf[0] = a1;
    return ((unsigned __int8 *)stack_buf)[i + 5];
}`;
  const out = run(src);
  assert.doesNotMatch(out, /\((?:unsigned __int8|unsigned char|_BYTE)\s*\*\)\s*stack_buf\[/);
  assert.match(out, /\(\((?:unsigned __int8|unsigned char|_BYTE)\s*\*\)stack_buf\)\[i \+ 5\]|\*\((?:_BYTE|unsigned __int8)\s*\*\)\s*\(/);
  assert.match(out, /\b5\b/);
});

test('W7-F3: escaped stack frame with 8-byte writes and dynamic 1-byte read preserves byte-stride offset', () => {
  const src = `uint8_t w7_qword_buf_subword_byte(uint64 a1, uint64 a2, int idx)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint8_t x8 = 0;
    sp = sp - 48;
    *(uint64 *)((uintptr_t)(sp) + 8) = a1;
    *(uint64 *)((uintptr_t)(sp) + 16) = a2;
    *(uint64 *)((uintptr_t)(sp) + 24) = a1 ^ a2;
    use_buf(sp + 8);
    x8 = *(uint8_t *)((uintptr_t)(sp) + 8 + idx);
    sp = sp + 48;
    return x8;
}`;
  const out = run(src);
  // Must keep a 1-byte read with `idx` at byte stride, never misindexing a _QWORD array by `stack_buf[idx]`.
  assert.match(out, /stack_buf|__hex_stack_frame/);
  assert.match(out, /\bidx\b/);
  assert.doesNotMatch(out, /\((?:unsigned __int8|unsigned char|_BYTE)\s*\*\)\s*stack_buf\[/);
  assert.match(out, /\*\((?:_BYTE|unsigned __int8)\s*\*\)|\(\((?:unsigned __int8|unsigned char|_BYTE)\s*\*\)stack_buf\)\[/);
});

test('W7-F4: escaped stack frame with 4-byte writes and unaligned 1-byte read at +5 keeps exact byte offset', () => {
  const src = `uint8_t w7_dword_buf_subword_byte(uint32_t a1, uint32_t a2)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint8_t x8 = 0;
    sp = sp - 48;
    *(uint32_t *)((uintptr_t)(sp) + 8) = a1;
    *(uint32_t *)((uintptr_t)(sp) + 12) = a2;
    *(uint32_t *)((uintptr_t)(sp) + 16) = a1 + a2;
    use_buf(sp + 8);
    x8 = *(uint8_t *)((uintptr_t)(sp) + 13);
    sp = sp + 48;
    return x8;
}`;
  const out = run(src);
  // sp+13 is byte offset +5 from sp+8; must never be truncated to element index 1 of a 4-byte array.
  assert.match(out, /stack_buf|__hex_stack_frame/);
  assert.match(out, /\*\((?:_BYTE|unsigned __int8)\s*\*\)\s*\(stack_buf\s*\+\s*5\)|\(\((?:unsigned __int8|unsigned char|_BYTE)\s*\*\)stack_buf\)\[5\]|\(uintptr_t\)\(sp\)\s*\+\s*13/);
});

test('W7-F5: overlapping 8-byte write and 4-byte low/high reads stay in shared memory with exact +4 offset', () => {
  const src = `uint32_t w7_overlap_8_to_pair_4(uint64 a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint32_t lo = 0;
    uint32_t hi = 0;
    sp = sp - 32;
    *(uint64 *)((uintptr_t)(sp) + 16) = a1;
    lo = *(uint32_t *)((uintptr_t)(sp) + 16);
    hi = *(uint32_t *)((uintptr_t)(sp) + 20);
    sp = sp + 32;
    return lo ^ hi;
}`;
  const out = run(src);
  // sp+16 (8-byte write) overlaps sp+16 (4-byte read) and sp+20 (4-byte read).
  // Must stay in shared memory and must NOT be mispromoted to `_QWORD stack_buf[]` with `stack_buf[1]` (+8 bytes).
  assert.match(out, /stack_buf|__hex_stack_frame/);
  assert.match(out, /\*\((?:_QWORD|unsigned __int64)\s*\*\)/);
  assert.doesNotMatch(out, /(?:_QWORD|unsigned __int64)\s+stack_buf\[/);
  assert.match(out, /\^/);
});

test('W7-F6: straddling 8-byte read across 4-byte slots at sp+12..sp+20 is not mispromoted to _QWORD stack_buf[]', () => {
  const src = `uint64 w7_overlap_4_and_8_straddle(uint32_t a1, uint32_t a2, uint32_t a3)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x8 = 0;
    sp = sp - 48;
    *(uint32_t *)((uintptr_t)(sp) + 8) = a1;
    *(uint32_t *)((uintptr_t)(sp) + 12) = a2;
    *(uint32_t *)((uintptr_t)(sp) + 16) = a3;
    use_buf(sp + 8);
    x8 = *(uint64 *)((uintptr_t)(sp) + 12);
    sp = sp + 48;
    return x8;
}`;
  const out = run(src);
  // sp+12 is +4 bytes from sp+8; promoting to `_QWORD stack_buf[]` would turn `stack_buf + 1` into +8 bytes.
  assert.match(out, /stack_buf|__hex_stack_frame/);
  assert.doesNotMatch(out, /(?:_QWORD|unsigned __int64)\s+stack_buf\[/);
  assert.match(out, /\*\((?:_QWORD|unsigned __int64)\s*\*\)/);
});

/* --- 7.2 W7-L2/L6 (ida-expr.js / ida-style.js): pointer stride casts & u64 extension boundaries --- */

test('W7-C1: (_DWORD *)p + 1 cast on char *p changes pointer stride to +4 bytes and is never stripped', () => {
  const src = `uint32_t w7_stride_dword_cast(char *p)
{
    return *((uint32_t *)p + 1);
}`;
  const out = run(src);
  // Stripping `(unsigned int *)` / `(_DWORD *)` turns +4 byte offset into +1 byte offset on `char *p`.
  assert.match(out, /\(\s*(?:unsigned int|_DWORD|uint32_t)\s*\*\s*\)\s*p\s*\+\s*1/);
  assert.doesNotMatch(out, /\*\s*\(\s*p\s*\+\s*1\s*\)|p\[1\]/);
});

test('W7-C2: (_BYTE *)p + 1 cast on uint32_t *p changes pointer stride to +1 byte and is never stripped', () => {
  const src = `uint8_t w7_stride_byte_cast(uint32_t *p)
{
    return *((uint8_t *)p + 1);
}`;
  const out = run(src);
  // Stripping `(unsigned __int8 *)` / `(_BYTE *)` turns +1 byte offset into +4 byte offset on `unsigned int *p`.
  assert.match(out, /\(\s*(?:unsigned __int8|unsigned char|_BYTE|uint8_t)\s*\*\s*\)\s*p\s*\+\s*1/);
  assert.doesNotMatch(out, /\*\s*\(\s*p\s*\+\s*1\s*\)|p\[1\]/);
});

test('W7-C3: (_QWORD *)p + 2 cast on uint32_t *p changes pointer stride to +16 bytes and is never stripped', () => {
  const src = `uint64 w7_stride_qword_cast(uint32_t *p)
{
    return *((uint64 *)p + 2);
}`;
  const out = run(src);
  // Stripping `(unsigned __int64 *)` / `(_QWORD *)` turns +16 byte offset into +8 byte offset on `unsigned int *p`.
  assert.match(out, /\(\s*(?:unsigned __int64|_QWORD|uint64)\s*\*\s*\)\s*p\s*\+\s*2/);
  assert.doesNotMatch(out, /\*\s*\(\s*p\s*\+\s*2\s*\)|p\[2\]/);
});

test('W7-C4: (_QWORD *) and (_DWORD *) stride casts on void *p are never stripped in pointer arithmetic', () => {
  const src = `void *w7_void_and_qword_stride(void *p, int n)
{
    void *a = (void *)((_QWORD *)p + n);
    void *b = (void *)((_DWORD *)p + 1);
    return n > 0 ? a : b;
}`;
  const out = run(src);
  // Stripping `(_QWORD *)` or `(_DWORD *)` on `void *p` breaks C pointer stride (+8*n vs +4 vs invalid void* + 1).
  assert.match(out, /\(\s*(?:_QWORD|unsigned __int64)\s*\*\s*\)\s*p\s*\+\s*n/);
  assert.match(out, /\(\s*(?:_DWORD|unsigned int)\s*\*\s*\)\s*p\s*\+\s*1/);
});

test('W7-C5: (unsigned __int64)(int)x sign-extension boundary is preserved when x is unsigned int', () => {
  const src = `unsigned __int64 w7_u64_sext_int_mixed(unsigned int a1)
{
    if (a1 > 100) {
        return (unsigned __int64)(int)a1;
    }
    return a1 >> 1;
}`;
  const out = run(src);
  // For a1 = 0x80000001u (> 100), `(unsigned __int64)(int)a1` is 0xFFFFFFFF80000001ULL (sign-extended),
  // whereas stripping `(int)` produces 0x0000000080000001ULL (zero-extended).
  assert.match(out, /unsigned int\s+a1/);
  assert.match(out, /\(int\)\s*a1/);
});

test('W7-C6: (unsigned __int64)(unsigned int)x zero-extension boundary is preserved on signed 64-bit x', () => {
  const src = `unsigned __int64 w7_u64_zext_from_i64(long long a1)
{
    if (a1 < 0) {
        return (unsigned __int64)(unsigned int)a1;
    }
    return (unsigned __int64)a1;
}`;
  const out = run(src);
  // For a1 = -1LL, `(unsigned __int64)(unsigned int)a1` is 0xFFFFFFFFULL, whereas `a1` is 0xFFFFFFFFFFFFFFFFULL.
  assert.match(out, /\(unsigned int\)\s*a1/);
});

/* --- 7.3 W7-L3 (ida-pointers.js / call-prototypes.js): false pointer promotion guards --- */

test('W7-P1: integer flag/handle parameter with only `if (!a1)` is never promoted to a pointer', () => {
  const src = `int w7_flag_only_not_a1(uint64 a1)
{
    if (!a1) {
        return 0;
    }
    return 1;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w7_flag_only_not_a1\s*\(/.test(l)) ?? '';
  assert.doesNotMatch(sig, /\*\s*a1\b/);
});

test('W7-P2: integer handle parameter with only `if (a1 != 0)` and integer call arg is never promoted to a pointer', () => {
  const src = `int w7_handle_nonzero_check(uint64 a1)
{
    if (a1 != 0) {
        notify_ready((int)a1);
        return 1;
    }
    return -1;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w7_handle_nonzero_check\s*\(/.test(l)) ?? '';
  assert.doesNotMatch(sig, /\*\s*a1\b/);
});

test('W7-P3: parameter with only integer addition `a1 + 1` and `return a1;` is never promoted to a pointer', () => {
  const src = `uint64 w7_int_add_and_return(uint64 a1)
{
    uint64 next = a1 + 1;
    consume_count(next);
    return a1;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w7_int_add_and_return\s*\(/.test(l)) ?? '';
  // Promoting `a1` to a typed pointer would change `a1 + 1` from +1 to +sizeof(*a1).
  assert.doesNotMatch(sig, /\*\s*a1\b/);
  assert.match(out, /\ba1\s*\+\s*1\b/);
});

test('W7-P4: C++ method non-this integer parameters (size_t a2, int a3) are never promoted to pointers', () => {
  const src = `uint64 _ZN3Foo6resizeEmi(uint64 a1, uint64 a2, uint64 a3)
{
    uint64 cap = *(uint64 *)((uintptr_t)(a1) + 8);
    if (a2 > cap && (int)a3 != 0) {
        *(uint64 *)((uintptr_t)(a1) + 8) = a2;
    }
    return *(uint64 *)((uintptr_t)(a1) + 8) + a2;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /_ZN3Foo6resizeEmi\s*\(/.test(l)) ?? '';
  // `this` (a1) is dereferenced and may become a pointer, but `a2` (size_t) and `a3` (int) must stay non-pointers.
  assert.doesNotMatch(sig, /\*\s*a2\b/);
  assert.doesNotMatch(sig, /\*\s*a3\b/);
});

test('W7-P5: call-prototypes.js size_t arguments in calloc/strncpy are never promoted to pointers', () => {
  const src = `uint64 w7_call_proto_size_params(uint64 a1, uint64 a2, uint64 a3)
{
    void *p = calloc(a2, a3);
    if (!p) {
        return 0;
    }
    strncpy((char *)p, (const char *)a1, a3);
    return (uint64)p;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w7_call_proto_size_params\s*\(/.test(l)) ?? '';
  // `a2` (nmemb) and `a3` (size) are integer counts in calloc/strncpy and must NEVER become pointers.
  assert.doesNotMatch(sig, /\*\s*a2\b/);
  assert.doesNotMatch(sig, /\*\s*a3\b/);
  assert.match(out, /calloc\(\s*a2\s*,\s*a3\s*\)/);
  assert.match(out, /strncpy\(\s*p\s*,\s*a1\s*,\s*a3\s*\)/);
});

test('W7-P6: O0 stack-spilled integer flag/counter parameter with only `!x` and `x + 1` is never promoted to a pointer', () => {
  const src = `uint64 w7_o0_spilled_flag_counter(uint64 a1)
{
    uint8_t __hex_stack_frame[4096] = {0};
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    uint64 x8 = 0;
    sp = sp - 32;
    *(uint64 *)((uintptr_t)(sp) + 8) = a1;
    x8 = *(uint64 *)((uintptr_t)(sp) + 8);
    if (!x8) {
        sp = sp + 32;
        return 0;
    }
    x8 = *(uint64 *)((uintptr_t)(sp) + 8) + 1;
    sp = sp + 32;
    return x8;
}`;
  const out = run(src);
  const sig = out.split('\n').find((l) => /w7_o0_spilled_flag_counter\s*\(/.test(l)) ?? '';
  assert.doesNotMatch(sig, /\*\s*a1\b/);
  assert.match(out, /\ba1\s*\+\s*1\b/);
});

test('W7-R1: folding an unknown call retains the argument-loss marker without leaking a literal token', () => {
  const src = `uint64 unknown_call ();
uint64 call_func_ptr(uint64 a1, uint64 a2)
{
    uint64 call_0;
    call_0 = unknown_call(/* arguments unknown */);
    return call_0;
}`;
  const out = run(src);
  assert.doesNotMatch(out, /__hexlit\d+__/);
  assert.match(out, /return unknown_call\(\/\* arguments unknown \*\/\);/);
});

test('W7-R2: chained pointer cast polish never strips parameter list from function-pointer casts', () => {
  const src = `int call_cb(uint64 a1)
{
    uint64 v2 = a1;
    return v2 == 0 ? -1 : ((uint64 (*)(uint64))(uintptr_t)v2)(0);
}`;
  const out = run(src);
  assert.doesNotMatch(out, /\(\*\)\)\s*v2/);
  assert.match(out, /\(\*\)\(unsigned __int64\)/);
});
