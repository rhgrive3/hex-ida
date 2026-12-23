# Mis-decompilations found by the independent verifier

> Historical measurements below predate the adversarial corrections to the generator, execution harness, replay and SMT validation. They are not measurements of the current revision. The fixed verifier must be rerun on the complete corpus before these figures can be treated as current.

Decompiler: `wasm/hex_engine.wasm` at `69d8e43` (sha256 recorded in each
fixture). Corpus: 672 generated functions (224 sources × -O0/-O1/-O2,
`python3 -m iv corpus --per-category 16`). Every finding below is

* confirmed by differential execution (QEMU, original replayed on Unicorn),
* confirmed independently by the SMT checker (`nonequivalent-confirmed`:
  Z3 model replayed concretely on QEMU),
* minimised (`python3 -m iv reduce`) and frozen as a regression fixture in
  `regressions/` (replay: `python3 -m iv regress --live`).

No product code was changed. Overlap with parallel work is noted per item
(#10016 call-ABI/FP-return/NEON rejections, #10014 callee declarations, CFG
structuring work).

## Silent defects (decompiler reported no loss: `loss = 0`)

### S1. NEON vector functions are emitted as an empty `void` function
`f_simd_{1,2,3,5,6,7,10,11,12,13,14,15}` at every optimisation level (36 of
48 SIMD subjects). Fixtures: `f_simd_1_O2`, `f_simd_2_O1`, `f_simd_6_O1`,
`f_simd_13_O1`.

```c
uint32x4_t f_simd_13(uint32x4_t a) { return vorrq_u32(vshlq_n_u32(a, 28), vshrq_n_u32(a, 4)); }
```
decompiles (status 0, tier 13, loss 0) to
```c
void f_simd_13(uint64_t a1) { return; }
```
Minimal input: `v0 = 0x1` → original returns `v0 = 0x10000000`, the output
leaves `v0` unchanged (`0x1`).
Cause candidates: the vector return channel (`v0` as `uint32x4_t`) is not
recognised, so every value feeding only `v0` is dead and removed; the
parameter is inferred as one GP register. Because the result is
syntactically valid and carries no loss flag, G-RECOMPILE counts it as a
success. Relevant to #10016 (NEON lowering): accepting more NEON functions
must not route them into this silent path.

Status: fixed in source (REG-IV-S1-VEC128-RETURN, `test_vec128_return_inference`).
Still open: a function that only returns a zero vector (`movi v0.2d,#0; ret`)
stays `void`, because the zero does not say whether the result is a scalar or a
vector.

### S2. 64-bit loop-carried values narrowed to 32 bits (rotating PHI)
`f_loop_phi_{2,14}` at -O1/-O2. Fixture: `f_loop_phi_2_O1`.
```c
uint64_t f(uint64_t a, uint64_t b, uint32_t n) {
  uint64_t x = a, y = b, z = (uint64_t)n;
  for (uint32_t i = 0; i < (n & 31u); ++i) { uint64_t t0 = x; z = t0; }
  return (uint64_t)((uint64_t)z);
}
```
Minimal input `a = 0x100000000, b = 0, n = 1`: expected `0x100000000`,
decompiled returns `0`. The output declares `uint32_t a1, a2, a3` and
`uint32_t` PHI temporaries: the width of the PHI web is taken from the
32-bit loop counter that shares the web. Overlaps CFG/PHI work only in the
loop shape; the defect is type inference of the PHI web.

Status: `f_loop_phi_2` is fixed in source (REG-IV-S2-PHI-WIDTH,
`test_rotating_phi_keeps_64_bit_params`). Still open: the reduced fixture
`f_loop_phi_2_O1` only returns the PHI. RET does not show the result width, and
Case A of `test_phi_join_and_bidirectional_propagation` fixes the 32-bit typing
for that shape. Changing it needs a reviewed contract change.

### S3. Pointer return dropped (`T *` → `void`)
`f_memory_alias_{3,4,5}` at -O1. Fixture: `f_memory_alias_5_O1`.
```c
uint8_t *f(uint8_t *p, uint8_t v, uint32_t n) { for (uint32_t i = 0; i < (n & 7u); ++i) *p++ = v++; return p; }
```
Input `p = arena, v = 0, n = 1`: expected `x0 = p + 1`, output is `void`
(x0 still `p`). The returned value is a loop-exit PHI of the incremented
pointer (`v2 = v9`) that is computed and then discarded (`return;`).
Cause candidate: return-value inference ignores a PHI-merged pointer that
is also used as a store address.

Status: no longer silent (REG-IV-S3-X0-WRITEBACK-RETURN,
`test_x0_writeback_return_inference`). Cause: pre/post-index base writeback of
X0 was not counted as a write of X0. clang -O1/-O2 emits the same words for this
source with and without `return p`, so the return type is not recoverable.
Display now sets a loss flag and Recompile rejects the function unless the user
declares the return type. This also rejects real `void` fill/copy loops that
advance X0. A writeback that no later instruction reads (`str w1,[x0],#4; ret`)
is returned as a pointer.

### S4. FP constant emitted as its integer bit pattern
`f_fp_10` at every level. Fixture: `f_fp_10_O1`.
```c
float f(float a, float b) { return (a * b + 2147483648.0f) / (b - a); }
```
→ `return fmaf(fa1, fa2, 0x4F0000004F000000) / (fa2 - fa1);`
The literal-pool value (`2147483648.0f` = `0x4F000000`, duplicated to 64
bits) is printed as an integer literal, which C converts *by value* to
`5.69e18f`. Input `a = 0, b = 0x10000000 (2.5e-29f)`: expected
`0x7e800000`, actual `+inf`.

### S5. Narrow `~x` compared without truncation to 8 bits
`f_int_expr_9` at -O2. Fixture: `f_int_expr_9_O2`.
The source compares `(uint8_t)(a1 << s) >= (uint8_t)~(uint8_t)a1`; the
output compares `(a2 << v2 & 255) >= (uint32_t)~a2` (no `& 255` on `~a2`), so
the comparison selects the wrong operand. Input `a1 = 0x80, others
0`: expected `1`, actual `0x80`.

Status: fixed in source (REG-NARROW-NOT, `check_narrow_not_extension`). The C
backend gave `~x` the narrow type inferred from its extension reader, so the
printer removed the extension cast as an identity. This affected every
UXTB/UXTH/UXTW/SXTB/SXTH/SXTW reader of an MVN result, not only comparisons.

### S6. Integer→FP conversion lost at -O0 (load re-typed as float)
`f_fp_12` at -O0. Fixture: `f_fp_12_O0`.
```c
uint64_t f(double a, uint32_t n) { return (uint64_t)(double)(n & 0xffffu); }
```
→ `v5 = *(float*)(stack - 12);` (the spilled `uint32_t`) followed by a
bit-reinterpretation of `v5`. The `UCVTF` is modelled as a bit move.
Input `n = 1`: expected `1`, actual `0x36a0000000000000`.

## Defects the decompiler flags as lossy (`loss != 0`) but still emits

### L1. Float argument passed as `unsigned __int128` in GP registers
`f_calls_abi_{0,9}` at -O1/-O2 (`loss = 2`, UNKNOWN_CALL_ARGS). Fixture
`f_calls_abi_0_O1`. The callee `ext_m(double, int64_t, float, uint8_t)`
receives `s1` from a GP register pair; the original passes `f` in `v1`.
Input `f = 0x1` (denormal): callee sees `v1 = 0` instead of `0x1`. Also the
`int32_t` return is lost (`void`). Overlaps #10016 (call-ABI).

### L2. FP return of a call treated as integer, later FP code dropped
`f_calls_abi_{7,12}` at -O1/-O2 (`loss = 2`). Fixture `f_calls_abi_7_O1`.
`double r = ext_d(x * 2.0, k); return 0.5;` becomes
`v4 = sub_10800000(fa1 + fa1); return v4;` with an `int64_t` return: the
constant `0.5` result is replaced by the callee's GP return. Overlaps #10016
(FP-return).

### L3. Sign-extending `(uint64_t)int32` argument passed as a 32-bit value
`f_calls_abi_{3,4,6,15}` at -O0 (`loss = 2`). Fixture `f_calls_abi_3_O0`.
`ext_u(b, (uint64_t)a)` with `a = INT32_MIN` passes `x1 =
0xffffffff80000000`; the output passes the `int32_t` stack slot through an
unprototyped call, so `x1 = 0x80000000`. Found first by the SMT checker:
the call is only reached when the *callee results* steer the path, which
fixed stub results never did (see "verifier improvements" in the PR).
Overlaps #10014 (callee declarations) only partially: a declaration with
the inferred `int32_t` parameter would keep the bug.

## Not counted as defects

* `abi-ambiguous` (6): the original returns an argument register unchanged
  (`ret` only); machine code cannot distinguish this from `void`.
* `fp-contraction-dependent`: a mismatch that disappears when the
  recompiled C may contract `a*b+c` (C's FP_CONTRACT); reported separately.
* `decompile-refused` (21): switch jump tables and some -O0 call sequences
  are refused (fail-closed, status ≠ 0).
