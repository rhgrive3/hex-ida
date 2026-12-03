import test from 'node:test';
import assert from 'node:assert/strict';
import { idaStyleLines, idaStyleText, liftReexecutableText, IDA_STAGE_ORDER } from '../../js/decompiler/ida-style.js';

function style(code, options = {}) {
  return idaStyleText(code, options).code;
}

/* ── §3 Stage Pipeline Hooks & Bail Contract ─────────────────────────── */

test('IDA_STAGE_ORDER defines the §3 five-stage order', () => {
  assert.deepEqual(IDA_STAGE_ORDER, ['structure', 'types', 'variables', 'names', 'layout']);
});

test('§3 stage hooks run in order (L4 -> L3 -> L7 -> L8) and bail cleanly on null/throw', () => {
  const src = `int f(uint64 a1)
{
    uint64 x0 = a1;
    return (int32_t)(x0 + 1);
}`;
  const order = [];
  const baseline = style(src);
  const withNullHooks = style(src, {
    stages: {
      structureLoops: () => { order.push('L4:structureLoops'); return null; },
      rewritePointers: () => { order.push('L3:rewritePointers'); return undefined; },
      annotateNames: () => { order.push('L7:annotateNames'); return null; },
      polishLayout: () => { order.push('L8:polishLayout'); throw new Error('simulated failure'); },
    },
  });
  assert.deepEqual(order, [
    'L4:structureLoops',
    'L3:rewritePointers',
    'L7:annotateNames',
    'L8:polishLayout',
  ]);
  assert.equal(withNullHooks, baseline, 'null/undefined/throwing hooks must bail without altering output');
});

test('§3 stage hooks can transform records when returning a new record array', () => {
  const src = `int f(uint64 a1)
{
    return (int32_t)a1;
}`;
  const out = style(src, {
    polishLayout: ({ recs }) => recs.map((r) => (r.code.startsWith('return ') ? { ...r, cmt: '// polished' } : r)),
  });
  assert.match(out, /return a1; \/\/ polished/);
});

/* ── Rewrite Examples (書き換える例) ─────────────────────────────────── */

test('DCE removes self-assignments, pure NOPs, ARM64 NOP hints, and unreachable statements', () => {
  const out = style(`int f(uint64 a1)
{
    uint32_t v1 = (uint32_t)a1;
    v1 = v1;
    (void)0;
    (void)0; /* nop */
    (void)0; /* arm64 insn 0xD503201F */
    (void)(v1 + 5);
    return v1;
    v1 = 99;
    return 0;
}`);
  assert.doesNotMatch(out, /v1 = v1/);
  assert.doesNotMatch(out, /\(void\)/);
  assert.doesNotMatch(out, /99/);
  assert.match(out, /return a1;|return v1;/);
});

test('straight-line dead stores are eliminated even when labels/gotos exist elsewhere', () => {
  const out = style(`int f(uint64 a1)
{
    uint64 x0 = 0;
    if (a1 == 0) goto loc_done;
    x0 = (uint64)puts("hello");
    x0 = 42;
    return (int32_t)x0;
loc_done:
    return 0;
}`);
  assert.match(out, /puts\("hello"\);/);
  assert.doesNotMatch(out, /=\s*(?:\(unsigned __int64\)\s*)?puts\("hello"\)/);
  assert.match(out, /return 42;/);
});

test('single-use temp inlining handles compound assign, memory store, do-while cond, and call-into-call', () => {
  const out = style(`void f(uint64 a1, uint64 a2)
{
    uint32_t x8 = 0;
    uint32_t x9 = 0;
    uint32_t x10 = 0;
    x8 = (uint32_t)a1 + 3;
    x9 += x8;
    x10 = (uint32_t)sub_1000(5);
    printf("%d\\n", x10);
    do {
        x9 = x9 + 1;
        x8 = x9 + 2;
    } while (x8 < 20);
}`);
  assert.match(out, /\+=\s*a1 \+ 3|\+=\s*\(unsigned int\)a1 \+ 3/);
  assert.match(out, /printf\("%d\\n",\s*(?:\(unsigned int\))?sub_1000\(5\)\);/);
  assert.match(out, /while\s*\(\s*v\d+ \+ 2 < 20\s*\);/);
});

test('compound assignments handle commutative ops and same-type cast-wrapped updates', () => {
  const out = style(`int f(uint64 a1, uint64 a2)
{
    uint32_t x8 = (uint32_t)a1;
    uint32_t x9 = (uint32_t)a2;
    do {
        x8 = x9 * x8;
        x9 = (uint32_t)(x9 - 1);
    } while (x9 != 0);
    return (int32_t)x8;
}`);
  assert.match(out, /\*=/);
  assert.match(out, /--[av]\d+;/);
});

test('drops redundant else after return and folds short pure if-return-return to ternary', () => {
  const out = style(`int f(int a1, int a2)
{
    if (a1 < 0) {
        return -1;
    } else {
        if (a2 > 10) {
            return 1;
        }
        return 0;
    }
}`);
  assert.doesNotMatch(out, /\belse\b/);
  assert.match(out, /return (?:a1 < 0 \? -1 : )?a2 > 10(?: \? 1 : 0)?;/);
});

test('handles K&R-style function signatures, NEON dup loops, identity arithmetic, and (size_t) literals', () => {
  const out = idaStyleText(`/* hex: fixed-width integer types */
int32 add_kr(uint64 a1, uint64 a2) {
    uint64 x0 = (uint64)malloc((size_t)40);
    uint128 q0 = 0;
    { uint32_t __el = (uint32_t)a1; uint128 __vr = 0; for (int __k = 0; __k < 4; ++__k) __vr |= (uint128)__el << (__k * 32); q0 = __vr; }
    use_vec(q0);
    free((void *)x0);
    return (int32_t)(a1 + 0 + (a2 << 0));
}`, { neonDup: true }).code;
  assert.doesNotMatch(out, /hex: fixed-width/);
  assert.match(out, /malloc\(40\)/);
  assert.match(out, /vdupq_n_u32\(/);
  assert.doesNotMatch(out, /\+ 0\b|<< 0\b/);
});

/* ── Do-Not-Rewrite Examples (書き換えてはいけない例) ─────────────────── */

test('never removes unknown unlifted arm64 insn comments, memory reads, or side-effecting (void) calls', () => {
  const out = style(`void f(uint64 a1)
{
    (void)0; /* arm64 insn 0xD5033BBF */
    (void)(*(uint32_t *)a1);
    (void)side_effect();
}`);
  assert.match(out, /arm64 insn 0xD5033BBF/, 'memory barrier / unknown insn NOP comment must be preserved');
  assert.match(out, /\*a1|\*\(_DWORD \*\)a1/, 'memory read inside (void) must be preserved');
  assert.match(out, /side_effect\(\)/, 'side-effecting call inside (void) must be preserved');
});

test('never deletes labeled code after a return as unreachable', () => {
  const out = idaStyleText(`int f(int a1)
{
    if (a1 == 0) goto loc_target;
    return 1;
loc_target:
    return 2;
}`, { structure: false }).code;
  assert.match(out, /loc_target:/);
  assert.match(out, /return 2;/);
});

test('never inlines a temp across a write to its dependency or a memory write', () => {
  const out1 = style(`int f(int a1)
{
    int x8 = a1 + 1;
    a1 = 99;
    return x8 + a1;
}`);
  assert.match(out1, /v\d+ = a1 \+ 1;|a1 = 99;/);
  assert.doesNotMatch(out1, /return \(?a1 \+ 1\)? \+ a1;/, 'must not inline x8 past a1 = 99');

  const out2 = style(`int f(uint64 a1, uint64 a2)
{
    uint32_t x8 = *(uint32_t *)a1;
    *(uint32_t *)a2 = 0;
    return (int32_t)x8;
}`);
  assert.match(out2, /\*a1|\*\(_DWORD \*\)a1/);
  assert.match(out2, /=\s*0;/);
  // x8 must be loaded BEFORE *a2 = 0 (since a1 and a2 may alias)
  assert.ok(out2.indexOf('*a1') < out2.indexOf('= 0;') || out2.indexOf('a1') < out2.indexOf('= 0;'));
  assert.doesNotMatch(out2, /return \*a1;/, 'must not sink memory load past potential aliasing store');
});

test('never turns non-commutative subtraction or 64-bit narrowing cast into compound assign', () => {
  const out = style(`uint64 f(uint64 a1, uint64 a2)
{
    uint64 x8 = a1;
    x8 = a2 - x8;
    x8 = (uint32_t)(x8 - 1);
    return x8;
}`);
  assert.doesNotMatch(out, /-= a2;/, 'x8 = a2 - x8 is NOT x8 -= a2');
  assert.doesNotMatch(out, /--[av]\d+;/, '64-bit x8 = (uint32_t)(x8 - 1) zeros upper 32 bits and is NOT --x8');
});

test('never inlines I/O calls like printf into another function call argument list', () => {
  const out = style(`void f(void)
{
    uint64 x0 = (uint64)printf("step 1\\n");
    sub_2000(x0, 2);
}`);
  assert.doesNotMatch(out, /sub_2000\([^)]*printf/, 'must not nest printf inside sub_2000 arguments');
});

test('never folds if-return-return into ternary when second return contains a call', () => {
  const out = style(`int f(int a1)
{
    if (a1 == 0)
        return 0;
    return helper(a1);
}`);
  assert.doesNotMatch(out, /\?.*helper/, 'impure call return should stay an explicit if guard');
});

test('idaStyleLines is deterministic across repeated runs', () => {
  const lines = [
    'int f(uint64 a1) {',
    '    uint32_t x8 = (uint32_t)a1;',
    '    x8 = x8;',
    '    (void)0;',
    '    return (int32_t)(x8 + 0);',
    '}',
  ];
  const r1 = idaStyleLines(lines);
  const r2 = idaStyleLines(lines);
  assert.deepEqual(r1, r2);
  assert.equal(r1.applied, true);
});

test('C++ demangled signatures (templates, operators, thunks, wrapped this) do not bail out', () => {
  const cppTemplate = style(`void template_swap<int>(uint64 a, uint64 b)
{
    uint32_t local_sp_c = 0;
    uint64 x8 = 0, x9 = 0;
    x8 = *(uint32_t *)(uintptr_t)a;
    local_sp_c = (uint32_t)x8;
    x8 = *(uint32_t *)(uintptr_t)b;
    *(uint32_t *)(uintptr_t)a = (uint32_t)x8;
    x8 = local_sp_c;
    *(uint32_t *)(uintptr_t)b = (uint32_t)x8;
    return;
}`);
  assert.doesNotMatch(cppTemplate, /\(uintptr_t\)/, 'template_swap<int> must not bail out');

  const cppMethod = style(`uint64 std::unique_ptr<int, test_cpp_smart_ptr()::__2>::operator*(uint64 ((uint64)(uintptr_t)this))
{
    uint64 x0 = ((uint64)(uintptr_t)this);
    x0 = *(uint64 *)(uintptr_t)x0;
    return x0;
}`);
  assert.doesNotMatch(cppMethod, /\(uintptr_t\)/, 'C++ template operator* with wrapped this must not bail out');
  assert.match(cppMethod, /operator\*\(/);

  const cppThunk = style(`void virtual thunk to DiamondDerived::func(uint64 a1)
{
    uint64 x8 = a1;
    uint64 x9 = *(uint64 *)(uintptr_t)x8;
    x9 = *(uint64 *)((uintptr_t)(x9) - 24);
    sub_3FF8(x8 + x9);
    return;
}`);
  assert.doesNotMatch(cppThunk, /\(uintptr_t\)/, 'virtual thunk signature must not bail out');
});

test('per-producer __hex_nzcv folding handles goto functions, adds carry, and CCMP blocks', () => {
  const ccmp = style(`int f(uint64 a1, uint64 a2, uint64 a3)
{
    uint32_t __hex_nzcv = 0;
    if (a2 != 0) {
        { uint64_t __ca = (uint64_t)a3, __cb = 0; uint64_t __cr = __ca - __cb; __hex_nzcv = ((uint32_t)((__cr >> 63) & 1u) << 3) | (__cr == 0 ? 4u : 0) | (__ca >= __cb ? 2u : 0) | (uint32_t)((((__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u); }
    } else {
        __hex_nzcv = 4u;
    }
    if (((__hex_nzcv & 4u) != 0u) || a1 == 0) {
        return -1;
    }
    return 0;
}`);
  assert.doesNotMatch(ccmp, /__hex_nzcv/, 'CCMP block should fold completely');

  const addsCarry = style(`int f(uint32_t a1)
{
    uint32_t __hex_nzcv = 0;
    { uint32_t __ca = (uint32_t)a1, __cb = (uint32_t)1000; uint32_t __cr = __ca + __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | (__cr == 0 ? 4u : 0) | (__cr < __ca ? 2u : 0) | (((~(__ca ^ __cb) & (__ca ^ __cr)) >> 31) & 1u); }
    if (((__hex_nzcv & 2u) == 0u)) {
        goto loc_fail;
    }
    return 1;
loc_fail:
    return -1;
}`);
  assert.doesNotMatch(addsCarry, /__hex_nzcv/, 'adds carry flag check in goto function should fold');
});

test('straight-line copy and constant propagation fold into switch/if headers safely', () => {
  const out = style(`int f(int a1)
{
    int x8 = 0;
    int x9 = 0;
    x9 = 42;
    if (a1 == x9) {
        return 1;
    }
    x8 = a1;
    switch (x8) {
    case 1:
        return 2;
    default:
        return 0;
    }
}`);
  assert.match(out, /if\s*\(\s*a1 == 42\s*\)/);
  assert.match(out, /switch\s*\(\s*a1\s*\)/);
});

test('W3-L6: store LHS/RHS inlining, consecutive const folding, if-else return folding, and safety guards', () => {
  // 1. Store LHS index inlining and deref store RHS inlining
  const storeInline = style(`void f(uint64 a1, uint64 a2, int a3)
{
    uint64 x8 = 0;
    uint32_t w9 = 0;
    x8 = a2;
    *(uint32_t *)(uintptr_t)(a1 + x8 * 4) = a3;
    w9 = *(uint32_t *)(uintptr_t)a1;
    *(uint32_t *)(uintptr_t)(a1 + 8) = w9;
    return;
}`);
  assert.doesNotMatch(storeInline, /v1\s*=\s*a2;/, 'single-use store index temp should inline');

  // 2. Exhaustive if/else return folding -> ternary
  const ifElseRet = style(`int f(int a1)
{
    int x8 = 0;
    if (a1 > 0) {
        x8 = 10;
    } else {
        x8 = 20;
    }
    return x8;
}`);
  assert.match(ifElseRet, /return\s+a1\s*>\s*0\s*\?\s*10\s*:\s*20;/, 'if-else assigning return var should fold to ternary');

  // 3. Safety: never drop (void)(*arg0 + *arg0) or ARM64 dmb barrier (0xD5033BBF)
  const safety = style(`int f(uint64 arg0)
{
    (void)(*(uint32_t *)(uintptr_t)arg0 + *(uint32_t *)(uintptr_t)arg0);
    (void)0; /* arm64 insn 0xD5033BBF */
    return 0;
}`);
  assert.match(safety, /\*arg0 \+ \*arg0;/, 'memory-reading statement must be preserved without (void) cast');
  assert.doesNotMatch(safety, /\(void\)/, 'redundant (void) cast should be stripped in IDA view');
  assert.match(safety, /0xD5033BBF/, 'ARM64 dmb barrier must never be removed');

  // 4. Safety: never hoist unary *p load across a memory write
  const aliasGuard = style(`int f(uint64 a1, uint64 a2)
{
    uint32_t x8 = *(uint32_t *)(uintptr_t)a1;
    *(uint32_t *)(uintptr_t)a2 = 99;
    return x8;
}`);
  const lines = aliasGuard.split('\n').map((l) => l.trim());
  const loadIdx = lines.findIndex((l) => /=\s*\*/.test(l));
  const storeIdx = lines.findIndex((l) => /=\s*99;/.test(l));
  assert.ok(loadIdx >= 0 && storeIdx > loadIdx, 'memory load must stay before potentially aliasing store');
});

test('W4-L6: strips redundant (void) casts in IDA view while preserving side effects, barriers, and reexecutable mode', () => {
  const src = `int f(uint64 arg0)
{
    (void)side_effect(1);
    (void)(*(uint32_t *)(uintptr_t)arg0 + *(uint32_t *)(uintptr_t)arg0);
    (void)0; /* arm64 insn 0xD5033BBF */
    return 0;
}`;
  const ida = style(src);
  assert.doesNotMatch(ida, /\(void\)/, 'IDA view should strip standalone (void) casts');
  assert.match(ida, /side_effect\(1\);/, 'call statement must be preserved');
  assert.match(ida, /\*arg0 \+ \*arg0;/, 'memory dereference must be preserved');
  assert.match(ida, /; \/\* arm64 insn 0xD5033BBF \*\//, 'unknown arm64 insn comment must stay valid C');

  const reexec = liftReexecutableText(src).code;
  assert.match(reexec, /\(void\)/, 'reexecutable mode must preserve (void) casts');
});

test('W4-L6: folds nested if-else returns, multi-arg call returns, case return casts, and addr+offset deref casts', () => {
  const nestedRet = style(`int f(int x)
{
    unsigned int v1;
    if (x != 0) {
        if (x != 1) {
            v1 = 30;
        } else {
            v1 = 20;
        }
    } else {
        v1 = 10;
    }
    return v1;
}`);
  assert.doesNotMatch(nestedRet, /v1 =/, 'nested if-else return assignments should fold into returns');
  assert.match(nestedRet, /return 30;|\? 30 : 20/);

  const callRet = style(`int tail_rec(int n, int acc)
{
    unsigned int v1;
    if (n <= 1) {
        v1 = acc;
    } else {
        v1 = tail_rec((unsigned int)n - 1, n * acc);
    }
    return v1;
}`);
  assert.match(callRet, /return tail_rec\(/, 'multi-arg call with nested cast should fold into return');

  const caseRet = style(`int sw(unsigned int x, unsigned int y)
{
    switch (x) {
    case 0: return (int)y;
    default: return 0;
    }
}`);
  assert.match(caseRet, /case 0:\s*return y;/, 'redundant (int) cast in case return should be stripped');

  const addrDeref = style(`unsigned int lut(unsigned int idx)
{
    unsigned int stack_buf[8] = {0};
    stack_buf[4] = *(unsigned int *)((unsigned __int64)&global_2B04 + 16);
    return *(unsigned int *)((unsigned __int64)stack_buf + idx * 4);
}`);
  assert.match(addrDeref, /\(\((?:unsigned int|_DWORD) \*\)&global_2B04\)\[4\]/, 'global addr+offset cast should fold to indexed pointer');
  assert.match(addrDeref, /stack_buf\[idx\]/, 'same-type array addr+offset should fold to direct subscript');
  assert.doesNotMatch(addrDeref, /\(unsigned __int64\)/, 'redundant (unsigned __int64) address cast should be gone');
});

test('W4-L6: O0 entry-prefix dead inits, copy propagation with labels, and ternary type-safe inlining', () => {
  const o0Goto = style(`int f(int a1, int a2)
{
    int local_sp_8 = 0;
    int x8 = a1;
    local_sp_8 = x8;
    if (local_sp_8 == 0) goto loc_end;
    return local_sp_8 + a2;
loc_end:
    return 0;
}`);
  assert.doesNotMatch(o0Goto, /= 0;/, 'dead = 0 init in entry prefix should be dropped even with goto/label');
  assert.doesNotMatch(o0Goto, /v\d+ = a1;/, 'entry-prefix copy of unmodified param should fold');

  // Same-type ternary inlines safely; mismatched signedness must NOT relax postSubTypeSafe
  const ternarySafe = style(`int f(int a1, int a2)
{
    int x8 = 0;
    x8 = a1 > 0 ? a2 : 1;
    return x8 + 5;
}`);
  assert.doesNotMatch(ternarySafe, /v1 =/, 'same-type ternary temp should inline');

  const ternaryUnsafe = style(`int f(int a1, unsigned int a2)
{
    int x8 = a1 > 0 ? a2 : 1u;
    if (x8 < 0) return -1;
    return x8;
}`);
  // x8 is signed int while ternary is unsigned int: must preserve signed interpretation of x8 < 0
  assert.doesNotMatch(ternaryUnsafe, /if \(\s*\(?a1 > 0 \? a2 : 1u\)? < 0\s*\)/, 'must not inline unsigned ternary into signed comparison');
});

test('W5-L6: pointer deref/subscript type inference, 2D addr-deref cast folding, and cast/signedness guards', () => {
  // Pointer subscript `v = arr[i]; if (v == 0)` folds when types match
  const ptrSub = style(`int check_elem(int *arr, int i)
{
    int v1;
    v1 = arr[i];
    if (v1 == 0) {
        return -1;
    }
    return 1;
}`);
  assert.match(ptrSub, /arr\[i\] == 0/, 'same-type pointer subscript temp should fold into condition');
  assert.doesNotMatch(ptrSub, /v1 =/, 'folded temp assignment should be removed');

  // 2D/multi-term byte-offset deref casts fold to clean subscript without redundant casts
  const addr2d = style(`unsigned int mat(int r, int c)
{
    unsigned int stack_buf[16] = {0};
    return *(unsigned int *)((unsigned __int64)stack_buf + 16ULL * r + c * 4);
}`);
  assert.match(addr2d, /stack_buf\[(?:4(?:ULL)? \* r|r \* 4(?:ULL)?) \+ c\]/, '2D byte-offset deref should fold to clean array subscript');
  assert.doesNotMatch(addr2d, /\(unsigned __int64\)/, 'redundant (unsigned __int64) cast should be eliminated');

  // Pointer parameter with matching element type folds directly to p[idx] without extra ((T *)p) cast
  const ptrIdx = style(`unsigned int load_u32(unsigned int *p, unsigned int idx)
{
    return *(unsigned int *)((unsigned __int64)p + idx * 4);
}`);
  assert.match(ptrIdx, /return p\[idx\];/, 'same-type pointer deref should fold directly to p[idx]');
  assert.doesNotMatch(ptrIdx, /\(unsigned int \*\)/, 'must not emit redundant pointer cast when base is already unsigned int *');

  // Safety guard: leading (int) cast in `(int)x + 1LL` must NOT be mis-inferred as 32-bit int
  const truncGuard = style(`int wrap_check(unsigned __int64 x)
{
    int v1 = (int)x + 1LL;
    if (v1 < 0) {
        return -1;
    }
    return v1;
}`);
  assert.doesNotMatch(truncGuard, /if \(\s*\(?\(int\)x \+ 1LL\)? < 0\s*\)/, '64-bit arithmetic narrowed into 32-bit int must not be unsafely substituted into signed < 0');
});

test('W5-L6: O0 param-copy folding, dead v = 0 init elimination, return-type matching, and reexecutable safety', () => {
  // O0 uncommented vN = a1 read-only param copy folds cleanly when types match
  const paramCopy = style(`unsigned int dispatch(unsigned int a1)
{
    unsigned int v2;
    v2 = a1;
    if (v2 == 1) return 10;
    if (v2 == 2) return 20;
    return v2 == 3 ? 30 : 0;
}`);
  assert.doesNotMatch(paramCopy, /v2 = a1;/, 'uncommented read-only vN = a1 copy should fold');
  assert.match(paramCopy, /if \(\s*a1 == 1\s*\)/);

  // Dead `= 0` init after an early-exit guard in a goto/label function is dropped
  const earlyExitInit = style(`int f(int n)
{
    int v1 = 0;
    if (n <= 0) {
        return -1;
    }
    v1 = n & 7;
    if (v1 == 1) goto loc_done;
    return v1 + 1;
loc_done:
    return v1;
}`);
  assert.doesNotMatch(earlyExitInit, /int v1 = 0;/, 'dead = 0 init overwritten after early-exit guard should be dropped');

  // Straight-line dead `v = 0;` overwritten before any read is eliminated
  const deadZeroStmt = style(`int g(int x)
{
    int v1;
    v1 = 0;
    v1 = x + 2;
    return v1 * 3;
}`);
  assert.doesNotMatch(deadZeroStmt, /v1 = 0;/, 'dead v1 = 0 store overwritten before any read should be removed');

  // Reexecutable mode preserves (void) call casts, valid C11 pointer casts on 64-bit ints, and (uintptr_t) on <64-bit ints
  const reexecSrc = `uint64_t h(uint64_t x0, int narrow) {
  uint32_t *p = (uint32_t *)(uintptr_t)x0;
  void *q = (void *)(uintptr_t)narrow;
  (void)foo(p, q);
  return x0;
}`;
  const reexec = liftReexecutableText(reexecSrc).code;
  assert.match(reexec, /\(void\)foo\(/, 'liftReexecutableText must preserve (void) call casts');
  assert.match(reexec, /\(uint32_t \*\)(?:\(uintptr_t\))?x0\b/, 'liftReexecutableText keeps valid C11 pointer cast on uint64_t x0');
  assert.match(reexec, /\(void \*\)\(uintptr_t\)narrow\b/, 'liftReexecutableText must preserve (uintptr_t) on <64-bit int');
});

test('W6-L6: O0 register-spill chain, equality-only copy, store RHS cast strip, and signedness/reexecutable guards', () => {
  // O0 width-preserving register-spill chain (`unsigned int v2 = x; int v1 = v2;`) folds and merges into `x`
  const spillChain = style(`int single_if_w6(int x)
{
    uint32_t local_sp_c = 0;
    uint64 x0 = x;
    local_sp_c = (uint32_t)x0;
    x0 = local_sp_c;
    if (!((int32_t)x0 <= 0)) {
        x0 = local_sp_c;
        x0 = (uint32_t)(x0 << 1);
        local_sp_c = (uint32_t)x0;
    }
    x0 = local_sp_c;
    return (int32_t)x0;
}`);
  assert.doesNotMatch(spillChain, /unsigned int v\d+ = x;/, 'O0 intermediate unsigned int register spill should collapse');
  assert.match(spillChain, /if \(\s*x > 0\s*\)/, 'collapsed O0 parameter copy should merge into parameter x');

  // Same-width equality-only copy (`unsigned int v2 = x;` only used in `==`/`!=` with small non-negative literals) folds
  const eqOnly = style(`int eq_chain(int x)
{
    unsigned int v2 = x;
    if (v2 == 0) return 10;
    if (v2 != 1) return v2 != 2 ? -1 : 30;
    return 20;
}`);
  assert.doesNotMatch(eqOnly, /unsigned int v2 = x;/, 'equality-only same-width copy should fold into x');
  assert.match(eqOnly, /if \(\s*x == 0\s*\)/);

  // Negative guard: unsigned relational comparison must NOT fold into signed int param
  const relGuard = style(`int rel_guard(int x)
{
    unsigned int v2 = x;
    if (v2 < 10u) return 1;
    return 0;
}`);
  assert.match(relGuard, /v2 < 10|unsigned int/, 'unsigned relational compare must preserve unsignedness');

  // Redundant same-type store RHS cast (`stack_buf[9] = (unsigned int)v2;` -> `stack_buf[9] = v2;`)
  const storeCast = style(`void store_cast(int a1)
{
    unsigned int buf[16];
    int v2 = a1 + 1;
    buf[9] = (unsigned int)v2;
    sink(buf);
}`);
  assert.doesNotMatch(storeCast, /buf\[9\] = \(unsigned int\)/, 'redundant same-type store RHS cast should be stripped');
});

test('W7-L6: O0 cast reductions (balanced addr-deref, byte-ptr deref, ptr/u64 assign, chained cast, void*/pthread* args, C++ extern prelude) and safety guards', () => {
  // 1. Balanced-paren addr-deref cast: *(_DWORD *)((unsigned __int64)stack_buf + (v1 << 2)) -> stack_buf[v1]
  const addrDeref = style(`int addr_shift(int idx)
{
    unsigned int stack_buf[16] = {0};
    sink(stack_buf);
    return *(_DWORD *)((unsigned __int64)stack_buf + (idx << 2));
}`);
  assert.match(addrDeref, /stack_buf\[idx\]/, 'balanced-paren shift offset should fold to stack_buf[idx]');
  assert.doesNotMatch(addrDeref, /\(unsigned __int64\)/, 'redundant (unsigned __int64) in addr-deref should be removed');

  // 2. Byte-pointer deref with aligned constant offset: *(const unsigned __int64 *)((const unsigned __int8 *)node + 8)
  const bytePtr = style(`unsigned __int64 next_ptr(void *node)
{
    return *(const unsigned __int64 *)((const unsigned __int8 *)node + 8);
}`);
  assert.match(bytePtr, /\(\(const unsigned __int64 \*\)node\)\[1\]/, 'aligned byte-pointer offset should become typed subscript');
  assert.doesNotMatch(bytePtr, /\(const unsigned __int8 \*\)/, 'inner byte-pointer cast should be eliminated');

  // 3. Redundant pointer / u64 casts on declaration, assignment, chained cast, and (void *)/(pthread_*) args
  const ptrCasts = style(`void *ptr_clean(void *arr, int *dst, unsigned __int64 sz)
{
    _DWORD *v1 = (_DWORD *)arr;
    unsigned __int64 v2 = (unsigned __int64)dst;
    unsigned __int64 v3 = (unsigned __int64)malloc(16);
    unsigned int stack_buf[8] = {0};
    pthread_mutex_lock((pthread_mutex_t *)&global_15208);
    helper((void *)(stack_buf + 2), v1, v2, v3);
    return (void *)(unsigned __int64)sz;
}`);
  assert.doesNotMatch(ptrCasts, /=\s*\(_DWORD \*\)arr/, 'redundant (_DWORD *) on void* init should be stripped');
  assert.doesNotMatch(ptrCasts, /=\s*\(unsigned __int64\)dst/, 'redundant (unsigned __int64) on ptr init should be stripped');
  assert.doesNotMatch(ptrCasts, /=\s*\(unsigned __int64\)malloc/, 'redundant (unsigned __int64) on malloc should be stripped');
  assert.doesNotMatch(ptrCasts, /\(pthread_mutex_t \*\)/, 'redundant (pthread_mutex_t *) on &global should be stripped');
  assert.doesNotMatch(ptrCasts, /\(void \*\)\(stack_buf/, 'redundant (void *) on pointer call arg should be stripped');
  assert.doesNotMatch(ptrCasts, /\(void \*\)\(unsigned __int64\)/, 'chained (void *)(unsigned __int64) should collapse to (void *)');

  // 4. C++ demangled extern prototypes are hidden in compile prelude (no leaked (int*) casts)
  const cppExt = style(`extern uint64 std::forward<test_cpp_smart_ptr()::'lambda'(int*) const&>(uint64);
int f(int x)
{
    return x + 1;
}`);
  assert.doesNotMatch(cppExt, /^extern\b/m, 'C++ demangled extern prototype should be hidden in IDA view');

  // 5. Reexecutable safety guard: preserves extern prelude, C11 pointer cast on uint64_t, and (uintptr_t) on float/double
  const reexecSrc = `extern uint64 std::forward<foo::'lambda'(int*)>(uint64);
void *keep_reexec(void *arr, uint64_t sz, double d) {
    uint32_t *p = (uint32_t *)arr;
    void *q = (void *)(uintptr_t)d;
    helper((void *)p, q);
    return (void *)(uintptr_t)sz;
}`;
  const reexec = liftReexecutableText(reexecSrc).code;
  assert.match(reexec, /^extern\b/m, 'liftReexecutableText must preserve extern prelude');
  assert.match(reexec, /\(void \*\)\(uintptr_t\)d\b/, 'liftReexecutableText must preserve (uintptr_t) on double');
  assert.match(reexec, /return\s+\(void \*\)(?:\(uintptr_t\))?sz;/, 'liftReexecutableText keeps valid C11 (void *) cast on uint64_t sz');
});
