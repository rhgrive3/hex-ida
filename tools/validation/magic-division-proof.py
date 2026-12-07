#!/usr/bin/env python3
"""Solver proof of the unsigned magic-division endpoint criterion.

The solver proves the affine residual lemma over mathematical integers.
The native harness compiles the actual repository helper (not a duplicate).
It does not prove IR matcher provenance, signed rewrites or other passes.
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
hi = section("static inline uint64_t mul64_hi_u(", "// Pure 64x64 -> high 64 bits signed multiply.")
helpers = section("template<class Eval>\nstatic bool verify_unsigned_division_endpoints", "static bool verify_sdiv32(")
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
print("Actual unsigned helpers: PASS")
