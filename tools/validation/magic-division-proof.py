#!/usr/bin/env python3
"""Solver proof of the signed and unsigned magic-division endpoint criteria.

The solver proves the affine residual lemma and the word-size product-sign
and shifted-add normalization under the native matcher guards. Native
harnesses compile the actual endpoint helpers and production matchers.
The proof does not apply to shape matching in the textual parser or other passes.
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "cpp/src/decompiler/ir/ir_expr_simplify.cpp"

def prove(name, smt, expected="unsat"):
    p = subprocess.run(["z3", "-in"], input=smt, text=True,
                       capture_output=True, timeout=30, check=True)
    if p.stdout.strip() != expected:
        raise RuntimeError(f"{name}: expected {expected}, got {p.stdout} {p.stderr}")
    print(f"{name}: {expected.upper()}")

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
def prove_signed_endpoint_formula(name, n, m, shift, d):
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

for name, n, m, shift, d in [
    ("s32 /3", 32, 0x55555556, 32, 3),
    ("s32 /10", 32, 0x66666667, 34, 10),
    ("s32 add /7", 32, 0x92492493, 34, 7),
    ("s64 /3", 64, 0x5555555555555556, 64, 3),
]:
    prove_signed_endpoint_formula(name, n, m, shift, d)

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

# PR #10194 IR-001. Replay the production C++ helper on arbitrary 64-bit
# source words. Compare its result against the high half of the mathematical
# double-width product. test_width_sensitive_folds enumerates the actual
# simplifier's complete width field and both signedness tags.
mulh_driver = r"""
#include <cstdint>
#include <iostream>
#include <string>
struct Symbol {
  std::string term;
  Symbol(std::string s) : term(s) {}
  Symbol(uint64_t n) : term("(_ bv" + std::to_string(n) + " 64)") {}
  Symbol op(const char *name, Symbol rhs) const {
    return Symbol("(" + std::string(name) + " " + term + " " + rhs.term + ")");
  }
  Symbol operator&(Symbol rhs) const { return op("bvand", rhs); }
  Symbol operator^(Symbol rhs) const { return op("bvxor", rhs); }
  Symbol operator-(Symbol rhs) const { return op("bvsub", rhs); }
  Symbol operator*(Symbol rhs) const {
    std::cout << term << '\n' << rhs.term << '\n';
    return Symbol("p");
  }
  Symbol operator>>(unsigned n) const {
    if (n >= 64) std::abort();
    return op("bvlshr", n);
  }
};
""" + section("template<class Word>\nstatic inline Word narrow_mulh(", "// Pure 64x64") + r"""
int main() {
  for (unsigned w : {8u, 16u, 32u})
    for (bool s : {false, true})
      std::cout << narrow_mulh(Symbol("a"), Symbol("b"), w, s).term << '\n';
}
"""
with tempfile.TemporaryDirectory() as tmp:
    exe = Path(tmp) / "mulh"
    subprocess.run([os.environ.get("CXX", "c++"), "-std=c++20", "-x", "c++", "-", "-o", exe],
                   input=mulh_driver, text=True, check=True, timeout=30)
    terms = subprocess.check_output([exe], text=True, timeout=10).splitlines()
    # Split at multiplication so the solver never has to rediscover
    # equality of two differently expressed 64-bit multipliers.
    groups = zip(*[iter(terms)] * 3, strict=True)
    for (w, ext), (lhs, rhs, term) in zip(((w, ext) for w in (8, 16, 32) for ext in ("zero", "sign")),
                                         groups, strict=True):
        prove(f"IR-001 {ext}-extended {w}-bit operands", f"""
(set-logic QF_BV)
(declare-const a (_ BitVec 64))
(declare-const b (_ BitVec 64))
(define-fun wide ((v (_ BitVec 64))) (_ BitVec 64)
  ((_ {ext}_extend {64-w}) ((_ extract {w-1} 0) v)))
(assert (or (distinct {lhs} (wide a)) (distinct {rhs} (wide b))))
(check-sat)
""")
        # A modular 64-bit product has exactly the same low 2w bits
        # as a modular 2w-bit product of the low 2w bits of the inputs.
        prove(f"IR-001 {ext}-extended {w}-bit high product", f"""
(set-logic QF_BV)
(declare-const x (_ BitVec 64))
(declare-const y (_ BitVec 64))
(define-fun p () (_ BitVec 64) (bvmul x y))
(define-fun lo ((v (_ BitVec 64))) (_ BitVec {2*w}) ((_ extract {2*w-1} 0) v))
(define-fun expected () (_ BitVec 64)
  ((_ zero_extend {64-w}) ((_ extract {2*w-1} {w}) (bvmul (lo x) (lo y)))))
(assert (distinct {term} expected))
(check-sat)
""")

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

# Exercise the actual production acceptance functions, not just arithmetic
# helpers extracted above. The C++ driver sends the IR nodes it matched and
# the returned certificate to Python. The Python checker reconstructs the
# proof preconditions from those nodes (including resolved SSA identities);
# it never uses a constructor's intended divisor/shape as a proof assumption.
matcher_driver = r"""
#include <cstdint>
#include <cstdio>
#include <string>

#include HEX_PROOF_MATCHER_SOURCE

using namespace hex::decompiler::ir;

// Instantiate the same certificate predicates as production with
// SMT-valued operands rather than with uint64_t fields.
struct Smt {
  std::string term;
  Smt(const char* symbol) : term(symbol) {}
  Smt(uint64_t value) : term(std::to_string(value)) {}
  Smt(std::string expr) : term(expr) {}
};

static Smt apply(const char* name, const Smt& a, const Smt& b) {
  return Smt("(" + std::string(name) + " " + a.term + " " + b.term + ")");
}
static Smt operator==(const Smt& a, const Smt& b) { return apply("=", a, b); }
static Smt operator>=(const Smt& a, const Smt& b) { return apply(">=", a, b); }
static Smt operator<=(const Smt& a, const Smt& b) { return apply("<=", a, b); }
static Smt operator<(const Smt& a, const Smt& b) { return apply("<", a, b); }
static Smt operator&&(const Smt& a, const Smt& b) { return apply("and", a, b); }
static Smt operator||(const Smt& a, const Smt& b) { return apply("or", a, b); }

void emit_predicates() {
  const SignedProductCertificate<Smt> div{
      "result_w", "sign_lsr", "sign_w", "sign_n", "product", "shift_product",
      "shift_w", "shift_asr", "shift_lsr", "shift_n", "mul_w", "magic",
      "has_sext", "sext_w", "sext_from_w", "input_w",
  };
  const ShiftAddRemainderCertificate<Smt> mod{
      "result_w", "sum_w", "quotient_w", "quotient", "shift", "sum",
      "factor_shl", "factor_w", "shift_q", "factor_n",
  };
  std::printf("{\"division\":\"%s\",\"remainder\":\"%s\"}\n",
              accepts_signed_product(div).term.c_str(),
              accepts_shift_add_remainder(mod).term.c_str());
}

struct Graph {
  IrInst nodes[32]{};
  uint32_t size = 0;

  uint32_t add(IrOp op, uint8_t width, uint32_t a = kNoVal,
               uint32_t b = kNoVal, uint64_t imm = 0) {
    IrInst& n = nodes[size];
    n.op = op;
    n.width = width;
    n.reg_class = REG_CLASS_GP;
    n.src0 = a;
    n.src1 = b;
    n.src2 = kNoVal;
    n.imm = imm;
    return size++;
  }
  uint32_t lit(uint64_t x, uint8_t width = 64) {
    return add(OP_CONST, width, kNoVal, kNoVal, x);
  }
};

const char* op_name(IrOp op) {
  switch (op) {
    case OP_PARAM: return "param";
    case OP_CONST: return "const";
    case OP_COPY: return "copy";
    case OP_SEXT: return "sext";
    case OP_ZEXT: return "zext";
    case OP_MUL: return "mul";
    case OP_ADD: return "add";
    case OP_SUB: return "sub";
    case OP_ASR: return "asr";
    case OP_LSR: return "lsr";
    case OP_SHL: return "shl";
    case OP_SDIV: return "sdiv";
    default: return "unknown";
  }
}

void emit(const char* name, const Graph& g, uint32_t root) {
  MagicDivMatch m{};
  bool accepted = match_magic_div_mod(g.nodes, g.size, root, &m);
  std::printf("{\"name\":\"%s\",\"root\":%u,\"accepted\":%d,"
              "\"match\":[%u,%u,%u,%u,%u,%llu],\"quotient\":%u,\"nodes\":[",
              name, root, accepted ? 1 : 0, unsigned(m.matched), unsigned(m.is_signed),
              unsigned(m.is_modulo), unsigned(m.width), m.dividend,
              static_cast<unsigned long long>(m.divisor), m.quotient_inst);
  for (uint32_t i = 0; i < g.size; ++i) {
    const auto& n = g.nodes[i];
    std::printf("%s[\"%s\",%u,%u,%u,%llu,%u]", i ? "," : "", op_name(n.op),
                unsigned(n.width), n.src0, n.src1,
                static_cast<unsigned long long>(n.imm), unsigned(n.subop));
  }
  std::puts("]}");
}

enum class NearMiss {
  None, OtherProduct, OtherQ, OtherDividend, LogicalHigh, SignWidth, ASRSign,
  SignCount, ProductWidth, WrongExtend, WrongExtendSize, RootWidth, InvalidMagic,
  ShiftCount, ShiftWidth, AddWidth, Factor,
};

void division(const char* name, unsigned which, NearMiss miss = NearMiss::None,
              bool swap = false, bool copy = false, uint8_t input_width = 32,
              bool remainder = false) {
  Graph g;
  const auto x = g.add(OP_PARAM, input_width);
  const auto y = g.add(OP_PARAM, 32);
  const auto ext = g.add(miss == NearMiss::WrongExtend ? OP_ZEXT : OP_SEXT,
                        64, x, kNoVal, miss == NearMiss::WrongExtendSize ? 16 : 32);
  const auto m = g.lit(miss == NearMiss::InvalidMagic ? 0x80000000u :
                       which == 3 ? 0x55555556u : 0x66666667u);
  const auto p = g.add(OP_MUL, miss == NearMiss::ProductWidth ? 32 : 64,
                       swap ? m : ext, swap ? ext : m);
  auto sign_input = p;
  if (miss == NearMiss::OtherProduct) {
    // A same-shaped but different product can have a different sign.
    const auto other_ext = g.add(OP_SEXT, 64, y, kNoVal, 32);
    sign_input = g.add(OP_MUL, 64, other_ext, m);
  }
  if (copy) sign_input = g.add(OP_COPY, 64, sign_input);
  const uint8_t sign_width = miss == NearMiss::SignWidth ? 32 : 64;
  const auto sign_k = g.lit(miss == NearMiss::SignCount ? 62 : sign_width - 1);
  const auto sign = g.add(miss == NearMiss::ASRSign ? OP_ASR : OP_LSR,
                          sign_width, sign_input, sign_k);
  const auto shift_k = g.lit(miss == NearMiss::ShiftCount ? 31 :
                            which == 3 ? 32 : which == 5 ? 33 : 34);
  const auto shifted = g.add(which == 3 || miss == NearMiss::LogicalHigh ? OP_LSR : OP_ASR,
                             64, p, shift_k);
  const auto q = g.add(OP_ADD, miss == NearMiss::RootWidth ? 64 : 32,
                       swap ? sign : shifted, swap ? shifted : sign);
  if (!remainder) {
    emit(name, g, q);
    return;
  }
  const auto shl_input = miss == NearMiss::OtherQ ? y : copy ? g.add(OP_COPY, 64, q) : q;
  const auto factor_k = g.lit(miss == NearMiss::Factor ? 2 : 1, 32);
  const auto q2 = g.add(OP_SHL, miss == NearMiss::ShiftWidth ? 64 : 32, shl_input, factor_k);
  const auto q3 = g.add(OP_ADD, miss == NearMiss::AddWidth ? 64 : 32,
                        swap ? q2 : q, swap ? q : q2);
  emit(name, g, g.add(OP_SUB, 32, miss == NearMiss::OtherDividend ? y : x, q3));
}

int main(int argc, const char**) {
  if (argc > 1) {
    emit_predicates();
    return 0;
  }
  division("div10", 10);
  division("div5_swapped_64param_alias", 5, NearMiss::None, true, true, 64);
  division("div3_logical32", 3);
  division("rem3", 3, NearMiss::None, false, false, 32, true);
  division("rem3_swapped_alias", 3, NearMiss::None, true, true, 32, true);
  division("wrong_product", 10, NearMiss::OtherProduct);
  division("logical_high_shift", 10, NearMiss::LogicalHigh);
  division("sign_width", 10, NearMiss::SignWidth);
  division("arithmetic_sign", 10, NearMiss::ASRSign);
  division("sign_count", 10, NearMiss::SignCount);
  division("product_width", 10, NearMiss::ProductWidth);
  division("wrong_extension", 10, NearMiss::WrongExtend);
  division("wrong_extension_size", 10, NearMiss::WrongExtendSize);
  division("result_width", 10, NearMiss::RootWidth);
  division("invalid_magic", 10, NearMiss::InvalidMagic);
  division("shift_count", 10, NearMiss::ShiftCount);
  division("wrong_quotient", 3, NearMiss::OtherQ, false, false, 32, true);
  division("wrong_dividend", 3, NearMiss::OtherDividend, false, false, 32, true);
  division("wide_shift_factor", 3, NearMiss::ShiftWidth, false, false, 32, true);
  division("wide_add_factor", 3, NearMiss::AddWidth, false, false, 32, true);
  division("wrong_factor", 3, NearMiss::Factor, false, false, 32, true);
  Graph g;
  auto x = g.add(OP_PARAM, 32);
  auto q = g.add(OP_SDIV, 32, x, g.lit(3, 32));
  auto q2 = g.add(OP_SHL, 32, q, g.lit(1, 32));
  auto q3 = g.add(OP_ADD, 32, q2, q);
  emit("rem3_direct_sdiv", g, g.add(OP_SUB, 32, x, q3));
}
"""

contract = {
    "div10": (False, 10), "div5_swapped_64param_alias": (False, 5),
    "div3_logical32": (False, 3), "rem3": (True, 3),
    "rem3_swapped_alias": (True, 3), "rem3_direct_sdiv": (True, 3),
    **dict.fromkeys(("wrong_product", "logical_high_shift", "sign_width",
                     "arithmetic_sign", "sign_count", "product_width",
                     "wrong_extension", "wrong_extension_size", "result_width",
                     "invalid_magic", "shift_count", "wrong_quotient", "wrong_dividend",
                     "wide_shift_factor", "wide_add_factor", "wrong_factor")),
}


class InvalidMatcherCertificate(ValueError):
    pass


def check_matcher_certificate(case):
    name = case["name"]
    match, signed, modulo, width, x, divisor = case["match"]
    nodes = case["nodes"]

    def require(condition, reason):
        if not condition:
            raise InvalidMatcherCertificate(f"{name}: {reason}")

    def node(i):
        require(0 <= i < len(nodes), "invalid SSA reference")
        return nodes[i]

    def resolve(i):
        # Accept value-preserving widening/identity copies. A narrowing
        # copy cannot certify the original SSA value for this rule.
        while node(i)[0] == "copy":
            op, w, a, b, imm, subop = node(i)
            require(a < i and node(a)[1] <= w, "lossy/cyclic copy")
            i = a
        return i

    def literal(i, value=None):
        op, w, a, b, imm, subop = node(resolve(i))
        require(op == "const" and w in (32, 64) and imm < (1 << w), "invalid literal")
        require(value is None or imm == value, "wrong literal")
        return imm

    def division(root):
        op, w, a, b, imm, subop = node(resolve(root))
        require(w == 32, "quotient does not write W")
        if op == "sdiv":
            require(modulo and resolve(a) == x and literal(b) == divisor, "different SDIV dividend/divisor")
            return None
        require(op == "add", "quotient root is not ADD")
        a, b = resolve(a), resolve(b)
        # Identify the sign arm by the actual shift operand being 63.
        if node(a)[0] == "lsr" and literal(node(a)[3]) == 63:
            a, b = b, a
        sh_op, sh_width, sh_prod, sh_count, _, _ = node(a)
        sg_op, sg_width, sg_prod, sg_count, _, _ = node(b)
        require(sg_op == "lsr" and sg_width == 64 and literal(sg_count) == 63,
                "invalid product-sign extraction")
        shift = literal(sh_count)
        require(sh_width == 64 and (sh_op == "asr" or (sh_op == "lsr" and shift == 32))
                and 32 <= shift <= 63, "invalid quotient shift")
        prod = resolve(sh_prod)
        require(prod == resolve(sg_prod), "different product SSA")
        p_op, p_width, p_a, p_b, _, p_sub = node(prod)
        require(p_op == "mul" and p_width == 64 and p_sub == 0, "invalid widened multiply")
        p_a, p_b = resolve(p_a), resolve(p_b)
        if node(p_a)[0] == "const":
            p_a, p_b = p_b, p_a
        ext, ext_width, val, _, from_width, _ = node(p_a)
        magic = literal(p_b)
        require(ext == "sext" and ext_width == 64 and from_width == 32 and resolve(val) == x
                and 0 < magic <= 0x7fffffff, "invalid signed multiplicand/multiplier")
        return magic, shift, divisor

    require((match, signed, width) == (1, 1, 32) and 2 <= divisor <= 0x7fffffff,
            "not a defined signed W division")
    require(node(x)[1] in (32, 64), "invalid dividend width")
    root = case["root"]
    if modulo:
        op, w, a, b, imm, subop = node(resolve(root))
        require(op == "sub" and w == 32 and resolve(a) == x and divisor == 3,
                "remainder is not W dividend minus q*3")
        add_op, add_w, qa, qb, _, _ = node(resolve(b))
        require(add_op == "add" and add_w == 32, "remainder factor is not W ADD")
        qa, qb = resolve(qa), resolve(qb)
        if node(qa)[0] == "shl":
            qa, qb = qb, qa
        require(case["quotient"] == qa, "different recovered quotient SSA")
        sh_op, sh_w, source_q, k, _, _ = node(qb)
        require(sh_op == "shl" and sh_w == 32 and literal(k) == 1,
                "remainder factor is not W LSL by 1")
        require(resolve(source_q) == qa, "different shifted quotient SSA")
        root = qa
    return division(root)


def run_actual_matchers(work, exe, driver, matcher_code):
    # Compile and link the entire production TU. The linker garbage-collects
    # unused passes so the witness needs no unrelated backend or WASM build.
    matcher = work / "matcher.cpp"
    matcher.write_text(matcher_code)
    subprocess.run([os.environ.get("CXX", "c++"), "-std=c++20", "-O1",
                    "-ffunction-sections", "-fdata-sections", "-Wl,--gc-sections",
                    f"-I{ROOT / 'cpp/src'}", f"-I{ROOT / 'cpp/include'}",
                    f'-DHEX_PROOF_MATCHER_SOURCE="{matcher}"',
                    str(driver), "-o", str(exe)], check=True, timeout=60)
    completed = subprocess.run([str(exe)], check=True, text=True, capture_output=True, timeout=10)
    cases = [json.loads(line) for line in completed.stdout.splitlines()]
    if len(cases) != len(contract) or set(case["name"] for case in cases) != contract.keys():
        raise RuntimeError("Missing/duplicate matcher witness")
    symbolic = subprocess.run([str(exe), "--symbolic"], check=True, text=True,
                              capture_output=True, timeout=10)
    predicates = json.loads(symbolic.stdout)
    if set(predicates) != {"division", "remainder"}:
        raise RuntimeError("Missing/unknown production certificate predicate")
    return cases, predicates


# Preconditions of the earlier mathematical lemmas. Express these as
# obligations, not solver assumptions: across all symbolic fields, the actual
# shared C++ predicate must imply them. Non-Boolean values and competing
# operation flags are impossible at C++ extraction sites; proving over the
# larger unconstrained integer domain is conservative.
obligations = {
    "division": (
        "result_w sign_lsr sign_w sign_n product shift_product shift_w shift_asr "
        "shift_lsr shift_n mul_w magic has_sext sext_w sext_from_w input_w",
        """(and (= result_w 32)
                (= sign_lsr 1) (= sign_w 64) (= sign_n 63) (= product shift_product)
                (= shift_w 64) (<= 32 shift_n 63)
                (or (= shift_asr 1) (and (= shift_lsr 1) (= shift_n 32)))
                (= mul_w 64) (< 0 magic 2147483648)
                (= has_sext 1) (= sext_w 64) (= sext_from_w 32)
                (or (= input_w 32) (= input_w 64)))""",
    ),
    "remainder": (
        "result_w sum_w quotient_w quotient shift sum factor_shl factor_w shift_q factor_n",
        """(and (= result_w 32) (= sum_w 32) (= quotient_w 32)
                (< quotient shift sum) (= factor_w 32) (= factor_shl 1)
                (= shift_q quotient) (= factor_n 1))""",
    ),
}


def check_shared_predicate(kind, predicate, expected="unsat"):
    fields, obligation = obligations[kind]
    declarations = "\n".join(f"(declare-const {field} Int)" for field in fields.split())
    prove(f"shared production {kind} certificate violation", f"""
(set-logic QF_LIA)
{declarations}
(assert {predicate})
(assert (not {obligation}))
(check-sat)
""", expected)


def verify_matcher_witnesses(cases):
    formulas = set()
    for case in cases:
        name = case["name"]
        expected = contract[name]
        if case["accepted"]:
            formula = check_matcher_certificate(case)
            if formula:
                formulas.add(formula)
        actual = (bool(case["match"][2]), case["match"][5]) if case["accepted"] else None
        if actual != expected:
            raise InvalidMatcherCertificate(f"{name}: expected {expected}, saw {actual}")
    return formulas


with tempfile.TemporaryDirectory() as tmp:
    work = Path(tmp)
    driver = work / "driver.cpp"
    driver.write_text(matcher_driver)
    exe = work / "matcher"
    cases, predicates = run_actual_matchers(work, exe, driver, source)
    for kind, predicate in predicates.items():
        check_shared_predicate(kind, predicate)
    formulas = verify_matcher_witnesses(cases)
    if not formulas:
        raise RuntimeError("No positive matcher certificates")
    for magic, shift, divisor in sorted(formulas):
        prove_signed_endpoint_formula(
            f"production matcher s32 /{divisor} ({magic:#x}, shift {shift})", 32, magic, shift, divisor
        )
    print(f"Production matcher certificates: PASS ({len(cases)} cases, {len(formulas)} SMT tuples)")
    for kind, needle, error in [
        ("division", "f.product == f.shifted_product &&", "wrong_product: different product SSA"),
        ("remainder", "f.shift_source == f.quotient &&", "wrong_quotient: different shifted quotient SSA"),
    ]:
        if source.count(needle) != 1:
            raise RuntimeError(f"Production guard not found exactly once: {needle}")
        mutant, mutant_predicates = run_actual_matchers(work, exe, driver, source.replace(needle, ""))
        check_shared_predicate(kind, mutant_predicates[kind], "sat")
        try:
            verify_matcher_witnesses(mutant)
        except InvalidMatcherCertificate as rejected:
            if str(rejected) != error:
                raise RuntimeError(f"Mutation failed for the wrong reason: {rejected}") from rejected
        else:
            raise RuntimeError(f"Production matcher mutation survived: {needle}")
        print(f"Production matcher mutation: correctly FAIL ({error})")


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
