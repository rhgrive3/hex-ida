#!/usr/bin/env python3
"""Solver proof of the signed and unsigned magic-division endpoint criteria.

The solver proves the affine residual lemma and the word-size product-sign
and shifted-add normalization under the native matcher guards. The native
harness compiles the actual repository endpoint helpers (not duplicates).
The proof does not apply to shape matching in the textual parser or other passes.
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "cpp/src/decompiler/ir/ir_expr_simplify.cpp"

def prove(name, smt):
    p = subprocess.run(["z3", "-in"], input=smt, text=True,
                       capture_output=True, timeout=30, check=True)
    if p.stdout.strip() != "unsat":
        raise RuntimeError(f"{name}: expected unsat, got {p.stdout} {p.stderr}")
    print(f"{name}: UNSAT")

# For any full quotient block, qE lies between the two end values
# A,B (in either order), and rM is between zero and R=(D-1)*M.
# Each corner must satisfy 0 <= residual < P. The violation is UNSAT.
prove("full quotient rectangle", """
(set-logic QF_LIA)
(declare-const A Int)
(declare-const B Int)
(declare-const R Int)
(declare-const P Int)
(declare-const u Int)
(declare-const v Int)
(assert (> P 0))
(assert (>= R 0))
(assert (and (<= 0 A) (< A P) (<= 0 B) (< B P)))
(assert (and (<= 0 (+ A R)) (< (+ A R) P)))
(assert (and (<= 0 (+ B R)) (< (+ B R) P)))
(assert (or (and (<= A u) (<= u B)) (and (<= B u) (<= u A))))
(assert (and (<= 0 v) (<= v R)))
(assert (or (< (+ u v) 0) (>= (+ u v) P)))
(check-sat)
""")

prove("partial quotient block", """
(set-logic QF_LIA)
(declare-const A Int)
(declare-const R Int)
(declare-const P Int)
(declare-const v Int)
(assert (> P 0))
(assert (and (<= 0 A) (< A P)))
(assert (and (<= 0 R) (<= 0 (+ A R)) (< (+ A R) P)))
(assert (and (<= 0 v) (<= v R)))
(assert (or (< (+ A v) 0) (>= (+ A v) P)))
(check-sat)
""")

# The same affine rectangle lemma with strict lower and closed upper
# endpoints (signed-negative magnitudes).
prove("signed negative rectangle", """
(set-logic QF_LIA)
(declare-const A Int)
(declare-const B Int)
(declare-const R Int)
(declare-const P Int)
(declare-const u Int)
(declare-const v Int)
(assert (> P 0))
(assert (>= R 0))
(assert (and (< 0 A) (<= A P) (< 0 B) (<= B P)))
(assert (and (< 0 (+ A R)) (<= (+ A R) P)))
(assert (and (< 0 (+ B R)) (<= (+ B R) P)))
(assert (or (and (<= A u) (<= u B)) (and (<= B u) (<= u A))))
(assert (and (<= 0 v) (<= v R)))
(assert (or (<= (+ u v) 0) (> (+ u v) P)))
(check-sat)
""")

# HEX-SDIV32-PRODUCT-SIGN: exact shape admitted by the native matcher.
# SMULL(sext32(x),M) retains the entire product for 1 <= M <= INT_MAX,
# hence its sign is exactly the sign of the 32-bit dividend.
prove("s32 positive widened product range and sign", """
(set-logic QF_NIA)
(declare-const x Int)
(declare-const m Int)
(declare-const p Int)
(assert (and (<= (- 2147483648) x) (<= x 2147483647)))
(assert (and (<= 1 m) (<= m 2147483647)))
(assert (= p (* x m)))
(assert (or (< p (- 9223372036854775808)) (> p 9223372036854775807)
            (distinct (< p 0) (< x 0))))
(check-sat)
""")

# For every admitted post-shift add into a W register: take the W result
# of ASR64(p,32+s), then correct with LSR64(p,63). This is exactly the
# high signed word shifted by s plus its sign bit, the endpoint helper's
# model. When the total shift is exactly 32 the LSR64 spelling is also
# bit-identical in that W use; the matcher rejects LSR64 for larger shifts.
prove("s32 ASR64 plus product-sign projection", """
(set-logic QF_BV)
(declare-const p (_ BitVec 64))
(declare-const s (_ BitVec 32))
(define-fun hi () (_ BitVec 32) ((_ extract 63 32) p))
(define-fun sign () (_ BitVec 32) ((_ extract 31 0) (bvlshr p (_ bv63 64))))
(assert (bvult s (_ bv32 32)))
(assert (distinct (bvadd ((_ extract 31 0) (bvashr p
                           (bvadd (_ bv32 64) ((_ zero_extend 32) s)))) sign)
                  (bvadd (bvashr hi s) (bvlshr hi (_ bv31 32)))))
(check-sat)
""")
prove("s32 LSR64 at shift exactly 32", """
(set-logic QF_BV)
(declare-const p (_ BitVec 64))
(assert (distinct ((_ extract 31 0) (bvlshr p (_ bv32 64)))
                  ((_ extract 31 0) (bvashr p (_ bv32 64)))))
(check-sat)
""")
# Clang's %3 variant requires the quotient width and both multiplication
# addends to refer to the same exact W value. The established quotient
# proof implies q=trunc(x/3); x-q*3 is C x%3 and the positive divisor
# makes it defined even for INT_MIN. Modular subtraction preserves bits.
prove("s32 remainder shifted-add factor", """
(set-logic QF_BV)
(declare-const q (_ BitVec 32))
(declare-const x (_ BitVec 32))
(assert (distinct (bvsub x (bvadd q (bvshl q (_ bv1 32))))
                  (bvsub x (bvmul q (_ bv3 32)))))
(check-sat)
""")

# For negative y>0, floor(-y*M/P)+1 = -floor(y/D)
# iff q*P < y*M <= (q+1)*P.
for name, n, m, shift, d in [
    ("s32 /3", 32, 0x55555556, 32, 3),
    ("s32 /10", 32, 0x66666667, 34, 10),
    ("s32 add /7", 32, 0x92492493, 34, 7),
    ("s64 /3", 64, 0x5555555555555556, 64, 3),
]:
    p = 1 << shift
    for negative in (False, True):
        lo, hi = (1, 1 << (n-1)) if negative else (0, (1 << (n-1))-1)
        op1, op2 = ("<=", ">") if negative else ("<", ">=")
        prove(f"{name} {'negative' if negative else 'positive'}", f"""
(set-logic QF_LIA)
(declare-const x Int)
(declare-const q Int)
(declare-const r Int)
(assert (and (<= {lo} x) (<= x {hi})))
(assert (= x (+ (* q {d}) r)))
(assert (and (<= 0 r) (< r {d})))
(assert (or ({op1} (* x {m}) (* q {p})) ({op2} (* x {m}) (* (+ q 1) {p}))))
(check-sat)
""")

# Textual JS and C++ recognizers use a sufficient (not necessary)
# bound e*N < P for unsigned, e*N <= P for signed negatives.
# The residual times D equals r*P + x*e; r*P <= D*P-P.
# The positive and negative residual intervals are machine-checked.
for name, error_bound, invalid in [
    ("textual positive error bound", "(and (<= 0 e) (< e P))",
     "(or (< (+ r e) 0) (>= (+ r e) DP))"),
    ("textual negative error bound", "(and (< 0 e) (<= e P))",
     "(or (<= (+ r e) 0) (> (+ r e) DP))"),
]:
    prove(name, f"""
(set-logic QF_LIA)
(declare-const P Int)
(declare-const DP Int)
(declare-const r Int)
(declare-const e Int)
(assert (> P 0))
(assert (>= DP P))
(assert (and (<= 0 r) (<= r (- DP P))))
(assert {error_bound})
(assert {invalid})
(check-sat)
""")

# For add-fixup, t=floor(x*M/2^32). Introduce remainder of the
# high multiplication and prove the nested average+shift identity
# using arbitrary t,x and the division quotient/remainder.
prove("add-fixup average (odd and even)", """
(set-logic QF_LIA)
(declare-const x Int)
(declare-const t Int)
(declare-const h Int)
(declare-const r Int)
(declare-const a Int)
(declare-const s Int)
(assert (and (<= 0 t) (<= t x)))
(assert (= (- x t) (+ (* 2 h) r)))
(assert (and (<= 0 r) (< r 2)))
(assert (= (+ x t) (+ (* 2 a) s)))
(assert (and (<= 0 s) (< s 2)))
(assert (not (= (+ t h) a)))
(check-sat)
""")

# Exact known-good and bad constants; use q/r instead of expensive
# bit-blasting a 64-bit division. x=q*D+r and product quotient k.
for name, n, m, shift, d, good in [
    ("u32 /10", 32, 0xCCCCCCCD, 35, 10, True),
    ("u64 /3", 64, 0xAAAAAAAAAAAAAAAB, 65, 3, True),
    ("u32 add /7", 32, (1 << 32) + 0x24924925, 35, 7, True),
]:
    assert good
    p = 1 << shift
    prove(name, f"""
(set-logic QF_LIA)
(declare-const x Int)
(declare-const q Int)
(declare-const r Int)
(assert (and (<= 0 x) (<= x {(1 << n)-1})))
(assert (= x (+ (* q {d}) r)))
(assert (and (<= 0 r) (< r {d})))
(assert (or (< (* x {m}) (* q {p})) (>= (* x {m}) (* (+ q 1) {p}))))
(check-sat)
""")

source = SOURCE.read_text()
def section(begin, end):
    a = source.index(begin)
    return source[a:source.index(end, a)]
hi = section("static inline uint64_t mul64_hi_u(", "// Exact 128-bit by 64-bit unsigned division")
helpers = section("template<class Eval>\nstatic bool verify_unsigned_division_endpoints", "// Unwrap OP_ZEXT")
harness = r"""
#include <cstdint>
#include <cassert>
""" + hi + helpers + r"""
int main() {
  assert(!verify_udiv32_direct(1083612994ULL, 46, 64939));
  assert((4294935581ULL*1083612994ULL >> 46) == 66138);
  assert(4294935581ULL/64939 == 66137);
  assert(verify_udiv32_direct(0xCCCCCCCDULL, 35, 10));
  assert(verify_udiv64_umulh(0xAAAAAAAAAAAAAAABULL, 1, 3));
  assert(verify_udiv32_add_fixup(0x24924925ULL, 2, 7));
  assert(!verify_udiv32_direct(1ULL << 33, 33, 2));
  assert(!verify_udiv32_add_fixup(1ULL << 33, 0, 2));
  assert(verify_sdiv32(0x55555556LL, 0, false, 3));
  assert(verify_sdiv32(0x66666667LL, 2, false, 10));
  assert(verify_sdiv32(static_cast<int32_t>(0x92492493u), 2, true, 7));
  assert(verify_sdiv64_smulh(0x5555555555555556LL, 0, false, 3));
  assert(verify_sdiv64_smulh(0x6666666666666667LL, 1, false, 5));
  assert(!verify_sdiv32(1, 1, true, 2));
  assert(!verify_sdiv64_smulh(-1, 0, false, 3));
  // Exhaust the actual generic endpoint helper on reduced widths,
  // including negative/zero/positive residual slopes and partial blocks.
  for (uint64_t max_x : {15ULL, 31ULL, 63ULL}) {
    for (uint64_t d=2; d<=max_x; ++d)
      for (uint64_t m=0; m<=2*max_x; ++m)
        for (uint32_t sh=0; sh<=12; ++sh) {
          auto eval=[=](uint64_t x){return x*m >> sh;};
          bool exact=true;
          for(uint64_t x=0; x<=max_x; ++x)
            if(eval(x)!=x/d){exact=false;break;}
          assert(verify_unsigned_division_endpoints(max_x,d,eval)==exact);
          const uint64_t p=1ULL<<sh;
          auto neg=[=](uint64_t y){return (y*m+p-1)/p-1;};
          bool neg_exact=true;
          for(uint64_t y=1; y<=max_x; ++y)
            if(neg(y)!=y/d){neg_exact=false;break;}
          assert(verify_negative_division_endpoints(max_x,d,neg)==neg_exact);
        }
  }
}
"""
# Explicit include avoids relying on transitive standard headers.
harness = "#include <initializer_list>\n" + harness
with tempfile.TemporaryDirectory() as tmp:
    cpp = Path(tmp) / "proof.cpp"
    exe = Path(tmp) / "proof"
    cpp.write_text(harness)
    subprocess.run([os.environ.get("CXX", "c++"), "-std=c++20", "-O2",
                    "-Wall", "-Wextra", "-Werror", str(cpp), "-o", str(exe)],
                   check=True, timeout=60)
    subprocess.run([str(exe)], check=True, timeout=30)
    # PR #10027: prove the test kills the logical-postshift mutation.
    needle = "const int64_t shifted = hi >> post_shift;"
    assert harness.count(needle) == 1
    cpp.write_text(harness.replace(needle, "const int64_t shifted = static_cast<int64_t>(static_cast<uint64_t>(hi) >> post_shift);"))
    subprocess.run([os.environ.get("CXX", "c++"), "-std=c++20", "-O2",
                    "-Wall", "-Wextra", "-Werror", str(cpp), "-o", str(exe)],
                   check=True, timeout=60)
    mutant = subprocess.run([str(exe)], capture_output=True, text=True, timeout=30)
    if mutant.returncode == 0 or "verify_sdiv64_smulh(0x6666666666666667LL, 1, false, 5)" not in mutant.stderr:
        raise RuntimeError(f"logical-postshift mutation not killed by /5 assertion: {mutant.returncode} {mutant.stderr}")
    print("Logical-postshift mutation: correctly FAIL")
print("Actual signed and unsigned helpers: PASS")

# Check the actual textual native implementation as well as the IR helpers.
textual = (ROOT / "cpp/src/decompiler/ida_passes_wasm.cpp").read_text()
a = textual.index("struct U128 {", textual.index("Magic Division Recovery"))
b = textual.index("static bool parse_u64_lit(", a)
text_harness = "#include <cstdint>\n#include <cassert>\n" + textual[a:b] + r"""
int main() {
  assert(magic_divisor_impl(1083612994ULL,46,false)==0);
  assert(magic_divisor_impl(0xCCCCCCCDULL,35,false)==10);
  assert(magic_divisor_impl(3074457345618258603ULL,63,false)==0);
  assert(magic_divisor_impl(0xAAAAAAABULL,33,false)==3);
  assert(magic_divisor_impl(0x55555556ULL,32,true)==3);
  assert(magic_divisor_impl(3074457345618258603ULL,63,true)==0);
  assert(magic_divisor_impl(0x155555556ULL,34,true)==0);
}
"""
with tempfile.TemporaryDirectory() as tmp:
    cpp = Path(tmp) / "textual.cpp"
    exe = Path(tmp) / "textual"
    cpp.write_text(text_harness)
    subprocess.run([os.environ.get("CXX", "c++"), "-std=c++20", "-O2",
                    "-Wall", "-Wextra", "-Werror", str(cpp), "-o", str(exe)],
                   check=True, timeout=60)
    subprocess.run([str(exe)], check=True, timeout=30)
print("Actual textual C++ guards: PASS")
