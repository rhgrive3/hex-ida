#include "decompiler/ir/ir_expr_simplify.hpp"

#include "hex_deobf.hpp"
#include "decompiler/ir/arm64_decode.hpp"

namespace hex::decompiler::ir {

namespace {

static inline uint64_t mask_width(uint64_t v, uint8_t width) {
  if (width == 8u) return v & 0xFFULL;
  if (width == 16u) return v & 0xFFFFULL;
  if (width == 32u) return v & 0xFFFFFFFFULL;
  return v;
}

// REG-DEMANDED-GP. See test_demanded_gp_bits in test_ir_expr_naming_native.cpp
// and prove_demanded_bits in tools/validation/cast-expr-simplify-proof.py.
// Each bit of a masked GP word is independent. Instantiate these transfers on
// symbolic words in the proof, including the actual predicate for bypassing a use.
template<class Word>
struct MaskedWord {
  IrOp op;
  Word mask;

  struct Known { Word zero, one; };

  Known forward(Known input) const {
    if (op == OP_AND) return {input.zero | ~mask, input.one & mask};
    if (op == OP_OR) return {input.zero & ~mask, input.one | mask};
    return {(input.zero & ~mask) | (input.one & mask),
            (input.one & ~mask) | (input.zero & mask)};
  }

  Word demanded() const {
    if (op == OP_AND) return mask;
    if (op == OP_OR) return ~mask;
    return ~Word(0);
  }

  // (x | 0xff00) & 255 needs only x & 255. With 0xff80 instead, bit
  // 7 changes the result for x=0 unless we know it was already set.
  auto redundant(Known input, Word demand) const {
    Word changed = mask;
    if (op == OP_AND) changed = ~mask & ~input.zero;
    if (op == OP_OR) changed = mask & ~input.one;
    return (changed & demand) == Word(0);
  }
};

struct MaskedUse {
  MaskedWord<uint64_t> word;
  uint32_t input;
};

static bool read_masked_use(const IrInst* insts, uint32_t id, uint8_t width, MaskedUse& use) {
  const IrInst& v = insts[id];
  // REG-DEMANDED-GP: (W(x) | 0xff00) & 0xffffffff000000ff must still
  // clear bit 32 of x. Never cross a width change or interpret a sign
  // extension as an AND (sxtb(0x80) & 0xffff must give 0xff80).
  if (v.dead || v.width != width || v.reg_class != REG_CLASS_GP ||
      v.subop || v.src0 >= id || v.src2 != kNoVal || v.mem_token != kNoVal) return false;
  if (v.op == OP_ZEXT) {
    if (v.src1 != kNoVal || (v.imm != 8 && v.imm != 16 && v.imm != 32)) return false;
    use = {{OP_AND, (1ULL << v.imm) - 1}, v.src0};
    return true;
  }
  if ((v.op != OP_AND && v.op != OP_OR && v.op != OP_XOR) || v.src1 >= id) return false;
  const bool left_const = insts[v.src0].op == OP_CONST;
  const IrInst& c = insts[left_const ? v.src0 : v.src1];
  if (c.dead || c.op != OP_CONST || c.reg_class != REG_CLASS_GP || c.width != width) return false;
  use = {{v.op, c.imm}, left_const ? v.src1 : v.src0};
  return true;
}

// Analyze the original SSA chain without changing its producers. A second
// reader (e.g. TST #0xff00) may observe every bit the first one ignores.
static uint32_t masked_input_plan(const IrInst* insts, uint32_t id) {
  const IrInst& root = insts[id];
  if (root.op != OP_AND && root.op != OP_OR && root.op != OP_ZEXT) return kNoVal;
  const uint8_t width = root.width;
  if (width != 32 && width != 64) return kNoVal;
  MaskedUse outer, inner;
  if (!read_masked_use(insts, id, width, outer) ||
      !read_masked_use(insts, outer.input, width, inner)) return kNoVal;

  // Keep cost bounded per use and require a pure chain down to a GP input.
  // The architectural parameter can be X even when the user reads W.
  MaskedUse chain[8];
  uint32_t count = 0;
  uint32_t next = inner.input;
  while (insts[next].op != OP_PARAM) {
    if (count == 8 || !read_masked_use(insts, next, width, chain[count])) return kNoVal;
    next = chain[count++].input;
  }
  const IrInst& param = insts[next];
  if (param.dead || param.reg_class != REG_CLASS_GP ||
      (param.width != width && param.width != 64)) return kNoVal;
  MaskedWord<uint64_t>::Known known{};
  while (count) known = chain[--count].word.forward(known);
  const uint64_t demand = mask_width(outer.word.demanded(), width);
  return inner.word.redundant(known, demand) ? inner.input : kNoVal;
}

static inline int64_t sext_width(uint64_t v, uint8_t width) {
  if (width == 32u) {
    return static_cast<int64_t>(static_cast<int32_t>(static_cast<uint32_t>(v)));
  }
  if (width == 16u) {
    return static_cast<int64_t>(static_cast<int16_t>(static_cast<uint16_t>(v)));
  }
  if (width == 8u) {
    return static_cast<int64_t>(static_cast<int8_t>(static_cast<uint8_t>(v)));
  }
  return static_cast<int64_t>(v);
}

// PR #10194 IR-001. UMULH32(0xffffffff,3) is 2, not the high
// half of a 128-bit product. Use unsigned modular arithmetic throughout.
// Templated so magic-division-proof.py executes this rule on symbolic
// operands. Width and tag coverage in test_ir_expr_naming_native.cpp.
template<class Word>
static inline Word narrow_mulh(Word a, Word b, unsigned width, bool signed_product) {
  const uint64_t mask = (1ULL << width) - 1u;
  const uint64_t sign = signed_product ? 1ULL << (width - 1u) : 0u;
  const Word x = ((a & mask) ^ sign) - sign;
  const Word y = ((b & mask) ^ sign) - sign;
  return ((x * y) >> width) & mask;
}

// Pure 64x64 -> high 64 bits unsigned multiply (zero compiler-rt / __uint128_t calls).
static inline uint64_t mul64_hi_u(uint64_t a, uint64_t b) {
  const uint64_t a_lo = a & 0xFFFFFFFFULL;
  const uint64_t a_hi = a >> 32u;
  const uint64_t b_lo = b & 0xFFFFFFFFULL;
  const uint64_t b_hi = b >> 32u;

  const uint64_t p0 = a_lo * b_lo;
  const uint64_t p1 = a_lo * b_hi;
  const uint64_t p2 = a_hi * b_lo;
  const uint64_t p3 = a_hi * b_hi;

  const uint64_t mid = (p0 >> 32u) + (p1 & 0xFFFFFFFFULL) + (p2 & 0xFFFFFFFFULL);
  return p3 + (p1 >> 32u) + (p2 >> 32u) + (mid >> 32u);
}

// Pure 64x64 -> high 64 bits signed multiply.
static inline int64_t mul64_hi_s(int64_t a, int64_t b) {
  const uint64_t ua = static_cast<uint64_t>(a);
  const uint64_t ub = static_cast<uint64_t>(b);
  uint64_t hi = mul64_hi_u(ua, ub);
  if (a < 0) hi -= ub;
  if (b < 0) hi -= ua;
  return static_cast<int64_t>(hi);
}

// Exact 128-bit by 64-bit unsigned division (hi < d required; returns quotient).
// Pure 64-bit shift-and-subtract (0 libgcc / compiler-rt imports).
static inline uint64_t div128_by_64_floor(uint64_t hi, uint64_t lo, uint64_t d, uint64_t* out_rem) {
  if (d == 0ULL || hi >= d) {
    if (out_rem) *out_rem = 0ULL;
    return 0ULL;
  }
  uint64_t q = 0ULL;
  uint64_t r = hi;
  for (uint32_t i = 0u; i < 64u; ++i) {
    const uint64_t carry = (r >> 63u);
    r = (r << 1u) | (lo >> 63u);
    lo <<= 1u;
    q <<= 1u;
    if (carry != 0ULL || r >= d) {
      r -= d;
      q |= 1ULL;
    }
  }
  if (out_rem) *out_rem = r;
  return q;
}

// Compute ceil(2^shift / d) for 1 <= shift <= 127, d > 0. Returns 0 if overflow (> UINT64_MAX).
static inline uint64_t ceil_pow2_div(uint32_t shift, uint64_t d) {
  if (d == 0ULL || shift == 0u || shift > 127u) return 0ULL;
  uint64_t hi = 0ULL;
  uint64_t lo = 0ULL;
  if (shift < 64u) {
    lo = 1ULL << shift;
  } else {
    hi = 1ULL << (shift - 64u);
  }
  // Subtract 1 from (hi, lo) to compute floor((2^shift - 1) / d) + 1.
  if (lo == 0ULL) {
    hi -= 1ULL;
    lo = 0xFFFFFFFFFFFFFFFFULL;
  } else {
    lo -= 1ULL;
  }
  if (hi >= d) return 0ULL;  // Quotient would exceed 64 bits.
  uint64_t rem = 0ULL;
  const uint64_t q = div128_by_64_floor(hi, lo, d, &rem);
  if (q == 0xFFFFFFFFFFFFFFFFULL) return 0ULL;
  return q + 1ULL;
}

// Follow OP_COPY chains safely with a bounded step count to prevent cycles.
static inline uint32_t resolve_copy(const IrInst* insts, uint32_t inst_count, uint32_t id) {
  for (uint32_t step = 0u; step < 16u; ++step) {
    if (id == kNoVal || id >= inst_count) return kNoVal;
    const IrInst& ins = insts[id];
    if (ins.op == OP_COPY && ins.src0 != kNoVal && ins.src0 < inst_count && ins.src0 != id) {
      // HEX-AUD-010: A narrowing copy still discards high bits. See aud010_dblnot
      // in cpp/tests/test_ir_c_semantics_native.cpp (expected 6, not 0x1234567800000006).
      const uint8_t cur_w = ins.width ? ins.width : 64u;
      const uint8_t src_w = insts[ins.src0].width ? insts[ins.src0].width : 64u;
      if (cur_w < src_w) break;
      id = ins.src0;
      continue;
    }
    break;
  }
  return id;
}

// HEX-AUD-010: Preserve the low-width result when folding a GP expression to a
// wider operand (AArch64 W writes clear bits 32..63). See aud010_mba in
// cpp/tests/test_ir_c_semantics_native.cpp (wide operand 0x1234567800000005, result 6).
static inline void rewrite_to_identity(const IrInst* insts, uint32_t inst_count, IrInst& ins, uint32_t src_id) {
  const uint8_t src_w = src_id < inst_count && insts[src_id].width ? insts[src_id].width : 64u;
  const bool narrows = ins.width != 0u && ins.width < src_w && src_id < inst_count;
  ins.op = narrows ? OP_ZEXT : OP_COPY;
  ins.subop = 0u;
  ins.src0 = src_id;
  ins.src1 = kNoVal;
  ins.src2 = kNoVal;
  ins.imm = narrows ? ins.width : 0u;
}

static inline bool get_const(const IrInst* insts, uint32_t inst_count, uint32_t id, uint64_t* out) {
  id = resolve_copy(insts, inst_count, id);
  if (id == kNoVal || id >= inst_count) return false;
  if (insts[id].op != OP_CONST) return false;
  *out = insts[id].imm;
  return true;
}

static inline bool is_const_val(const IrInst* insts, uint32_t inst_count, uint32_t id, uint64_t expected, uint8_t width) {
  uint64_t c = 0ULL;
  if (!get_const(insts, inst_count, id, &c)) return false;
  return mask_width(c, width) == mask_width(expected, width);
}

static inline uint32_t append_inst(IrInst* insts, uint32_t* io_count, uint32_t cap, const IrInst& tpl) {
  if (!insts || !io_count || *io_count >= cap) return kNoVal;
  const uint32_t idx = *io_count;
  insts[idx] = tpl;
  *io_count = idx + 1u;
  return idx;
}

static inline IrInst make_blank_inst(IrOp op, uint8_t width, uint32_t block, uint64_t pc) {
  IrInst ins;
  __builtin_memset(&ins, 0, sizeof(ins));
  ins.op = op;
  ins.width = width;
  ins.subop = 0u;
  ins.dead = 0u;
  ins.block = block;
  ins.slot = kNoVal;
  ins.src0 = kNoVal;
  ins.src1 = kNoVal;
  ins.src2 = kNoVal;
  ins.mem_token = kNoVal;
  ins.imm = 0ULL;
  ins.pc = pc;
  ins.phi_off = 0u;
  ins.phi_cnt = 0u;
  ins.use_count = 0u;
  ins.inlined = 0u;
  ins.is_signed_hint = 0u;
  ins.reg_class = REG_CLASS_GP;
  ins.vec_subview = VEC_SUB_NONE;
  ins.vec_arrangement = ARR_NONE;
  ins.mem_bytes = 0u;
  ins.mem_flags = IR_MEM_NONE;
  ins.reserved = 0u;
  ins.var_idx = -1;
  return ins;
}

// -----------------------------------------------------------------------------
// Magic Division Verification Helpers
// -----------------------------------------------------------------------------

// Issue #10026: sampled checks accepted M=1083612994, shift=46,
// C=64939 although x=4294935581 produces 66138 instead of 66137.
// For an unwrapped multiply/shift, write x=q*C+r. Its numerator
// minus q*P (P=2^shift) is q*(M*C-P)+r*M. On the rectangular
// domain of complete quotient blocks this affine residual reaches
// its extrema at the four corners. The last partial block has two
// more endpoints. Checking these is exact, regardless of the sign
// of M*C-P; see tools/validation/magic-division-proof.py.
// The caller must establish that eval(x) is floor(x*M/P) with no
// truncation/overflow before the final shift.
template<class Eval>
static bool verify_unsigned_division_endpoints(uint64_t max_x, uint64_t C, Eval eval) {
  if (C < 2ULL || C > max_x) return false;
  const uint64_t last = (max_x / C) * C;
  // The last complete block ends at last-1. last is nonzero and
  // no addition/multiplication below exceeds max_x.
  const uint64_t points[] = {0ULL, C - 1ULL, last - C, last - 1ULL, last, max_x};
  for (uint64_t x : points) {
    if (eval(x) != x / C) return false;
  }
  return true;
}

static bool verify_udiv32_direct(uint64_t magic, uint32_t shift, uint64_t C) {
  if (C < 2ULL || C > 0xFFFFFFFFULL || shift < 32u || shift > 63u) return false;
  // #10026: a widened u32 multiply must not wrap its 64-bit product.
  // Otherwise the affine endpoint proof is invalid (e.g. magic=2^33,
  // x=2^31 wraps the product to zero). 2^32+1 is the exact safe bound.
  if (magic > 0x100000001ULL) return false;
  return verify_unsigned_division_endpoints(0xFFFFFFFFULL, C,
      [=](uint64_t x) { return (x * magic) >> shift; });
}

static bool verify_udiv32_add_fixup(uint64_t magic, uint32_t post_shift, uint64_t C) {
  if (C < 2ULL || C > 0xFFFFFFFFULL || post_shift > 31u || magic > 0xFFFFFFFFULL) return false;
  // #10026: t<=x for a u32 high product. Thus x-t and the average
  // cannot wrap. floor((x+t)/2) >> s equals
  // floor(x*(2^32+magic)/2^(33+s)), including odd x+t.
  // Without the width guard, t>x is possible (magic=2^33, x=1 gives t=2).
  return verify_unsigned_division_endpoints(0xFFFFFFFFULL, C,
      [=](uint64_t x) {
        const uint32_t t = static_cast<uint32_t>((x * magic) >> 32u);
        return static_cast<uint64_t>((t + ((static_cast<uint32_t>(x) - t) >> 1u)) >> post_shift);
      });
}

static bool verify_udiv64_umulh(uint64_t magic, uint32_t post_shift, uint64_t C) {
  if (C < 2ULL || post_shift > 63u) return false;
  // #10026: UMULH retains the upper half of the full 128-bit product,
  // so the same endpoint proof applies without overflowing uint64_t.
  return verify_unsigned_division_endpoints(0xFFFFFFFFFFFFFFFFULL, C,
      [=](uint64_t x) { return mul64_hi_u(x, magic) >> post_shift; });
}

// #10026: for a negative dividend -y, the signed sign correction
// gives magnitude ceil(y*M_eff/P)-1 (y>0). Its residual must satisfy
// 0 < q*(M_eff*C-P)+r*M_eff <= P, not the unsigned [0,P) interval.
// The first block excludes y=0; the intermediate full blocks and
// final partial block are checked at their corners as before.
template<class Eval>
static bool verify_negative_division_endpoints(uint64_t max_y, uint64_t C, Eval eval) {
  if (C < 2ULL || C > max_y) return false;
  const uint64_t last = (max_y / C) * C;
  const uint64_t points[] = {1ULL, C - 1ULL, last, max_y};
  for (uint64_t y : points) {
    if (eval(y) != y / C) return false;
  }
  if (last > C) {
    const uint64_t full[] = {C, C + C - 1ULL, last - C, last - 1ULL};
    for (uint64_t y : full) {
      if (eval(y) != y / C) return false;
    }
  }
  return true;
}

static bool verify_sdiv32(int64_t magic_s, uint32_t post_shift, bool add_x_fixup, uint64_t C) {
  if (C < 2ULL || C > 0x7FFFFFFFULL || post_shift > 31u) return false;
  // #10026: admit only the sign-extended 32-bit multiplier and its
  // matching correction. A positive multiplier with add-x can wrap
  // at INT_MIN (e.g. M=1, hi=-1); a negative one without add-x has
  // the wrong sign for positive x. The effective multiplier is
  // strictly between zero and 2^32, so corrected hi fits int32_t.
  if (magic_s < -0x80000000LL || magic_s > 0x7FFFFFFFLL ||
      (add_x_fixup ? magic_s >= 0 : magic_s <= 0)) return false;
  auto eval_one = [=](int32_t x) -> int32_t {
    const int64_t prod = static_cast<int64_t>(x) * magic_s;
    int32_t hi = static_cast<int32_t>(static_cast<uint64_t>(prod) >> 32u);
    if (add_x_fixup) {
      hi = static_cast<int32_t>(static_cast<uint32_t>(hi) + static_cast<uint32_t>(x));
    }
    const int32_t shifted = hi >> post_shift;
    const uint32_t sign_bit = static_cast<uint32_t>(x) >> 31u;
    return static_cast<int32_t>(static_cast<uint32_t>(shifted) + sign_bit);
  };
  return verify_unsigned_division_endpoints(0x7FFFFFFFULL, C,
      [&](uint64_t x) { return static_cast<uint64_t>(eval_one(static_cast<int32_t>(x))); }) &&
    verify_negative_division_endpoints(0x80000000ULL, C,
      [&](uint64_t y) {
        const int32_t x = static_cast<int32_t>(0u - static_cast<uint32_t>(y));
        return static_cast<uint64_t>(0u - static_cast<uint32_t>(eval_one(x)));
      });
}

static bool verify_sdiv64_smulh(int64_t magic_s, uint32_t post_shift, bool add_x_fixup, uint64_t C) {
  if (C < 2ULL || C > 0x7FFFFFFFFFFFFFFFULL || post_shift > 63u) return false;
  // #10026: preserve the signed high-product domain. Positive magic
  // plus add-x can wrap at INT64_MIN; negative magic without add-x
  // has the wrong sign. The effective multiplier is in (0,2^64).
  if (add_x_fixup ? magic_s >= 0 : magic_s <= 0) return false;
  auto eval_one = [=](int64_t x) -> int64_t {
    int64_t hi = mul64_hi_s(x, magic_s);
    if (add_x_fixup) {
      hi = static_cast<int64_t>(static_cast<uint64_t>(hi) + static_cast<uint64_t>(x));
    }
    const int64_t shifted = hi >> post_shift;
    const uint64_t sign_bit = static_cast<uint64_t>(x) >> 63u;
    return static_cast<int64_t>(static_cast<uint64_t>(shifted) + sign_bit);
  };
  return verify_unsigned_division_endpoints(0x7FFFFFFFFFFFFFFFULL, C,
      [&](uint64_t x) { return static_cast<uint64_t>(eval_one(static_cast<int64_t>(x))); }) &&
    verify_negative_division_endpoints(0x8000000000000000ULL, C,
      [&](uint64_t y) {
        const int64_t x = static_cast<int64_t>(0ULL - y);
        return 0ULL - static_cast<uint64_t>(eval_one(x));
      });
}

// Unwrap OP_ZEXT / OP_SEXT around a 32-bit value if present.
static inline uint32_t unwrap_ext(
    const IrInst* insts, uint32_t inst_count, uint32_t id, bool* was_sext, bool* was_zext) {
  id = resolve_copy(insts, inst_count, id);
  if (id == kNoVal || id >= inst_count) return kNoVal;
  if (insts[id].op == OP_SEXT && insts[id].src0 != kNoVal) {
    if (was_sext) *was_sext = true;
    return resolve_copy(insts, inst_count, insts[id].src0);
  }
  if (insts[id].op == OP_ZEXT && insts[id].src0 != kNoVal) {
    if (was_zext) *was_zext = true;
    return resolve_copy(insts, inst_count, insts[id].src0);
  }
  return id;
}

// Match OP_MUL(x, M) or OP_MUL(M, x) where M is a constant.
static bool match_mul_const(
    const IrInst* insts, uint32_t inst_count, uint32_t id,
    uint8_t required_subop, uint32_t* out_var, uint64_t* out_magic, uint8_t* out_width) {
  id = resolve_copy(insts, inst_count, id);
  if (id == kNoVal || id >= inst_count) return false;
  const IrInst& ins = insts[id];
  if (ins.op != OP_MUL || ins.subop != required_subop) return false;
  uint64_t c = 0ULL;
  if (get_const(insts, inst_count, ins.src1, &c)) {
    *out_var = resolve_copy(insts, inst_count, ins.src0);
    *out_magic = c;
    if (out_width) *out_width = ins.width;
    return (*out_var != kNoVal);
  }
  if (get_const(insts, inst_count, ins.src0, &c)) {
    *out_var = resolve_copy(insts, inst_count, ins.src1);
    *out_magic = c;
    if (out_width) *out_width = ins.width;
    return (*out_var != kNoVal);
  }
  return false;
}

// These two certificate predicates are shared by the actual acceptance
// path and the symbolic width/identity proof. Integral-valued fields encode
// observed IR widths, op predicates and resolved SSA ids; only the proof tool
// instantiates them with symbolic values.
template<class V>
struct ShiftAddRemainderCertificate {
  V result_width, sum_width, quotient_width, quotient, shift_inst, sum_inst,
      is_shl, shift_width, shift_source, shift_count;
};
template<class V>
static auto accepts_shift_add_remainder(const ShiftAddRemainderCertificate<V>& f) {
  return f.result_width == 32u && f.sum_width == 32u && f.quotient_width == 32u &&
         f.quotient < f.shift_inst && f.shift_inst < f.sum_inst &&
         f.is_shl == 1u && f.shift_width == 32u &&
         f.shift_source == f.quotient && f.shift_count == 1u;
}

template<class V>
struct SignedProductCertificate {
  V result_width, is_lsr_sign, sign_width, sign_count, product, shifted_product,
      shift_width, is_asr, is_lsr, shift_count, product_width, magic,
      is_sext, sext_width, sext_source_width, dividend_width;
};
template<class V>
static auto accepts_signed_product(const SignedProductCertificate<V>& f) {
  return f.result_width == 32u && f.is_lsr_sign == 1u && f.sign_width == 64u &&
         f.sign_count == 63u && f.product == f.shifted_product &&
         f.shift_width == 64u && f.shift_count >= 32u && f.shift_count <= 63u &&
         (f.is_asr == 1u || (f.is_lsr == 1u && f.shift_count == 32u)) &&
         f.product_width == 64u && f.magic >= 1u && f.magic <= 0x7FFFFFFFu &&
         f.is_sext == 1u && f.sext_width == 64u && f.sext_source_width == 32u &&
         (f.dividend_width == 32u || f.dividend_width == 64u);
}

// HEX-SDIV32-PRODUCT-SIGN: Clang signed n % 3 lowers q*3 to
// ADD32(q, LSL32(q, 1)). Only same-width operands and the same SSA q
// prove q + (q << 1) == 3*q modulo 2^32. See the native
// regression and matcher proof in tools/validation/magic-division-proof.py.
static bool match_remainder_product(
    const IrInst* insts, uint32_t inst_count, uint32_t product,
    uint8_t width, uint32_t* quotient, uint64_t* factor) {
  uint8_t mul_width = 0u;
  if (match_mul_const(insts, inst_count, product, kMulSubopNormal,
                      quotient, factor, &mul_width)) {
    return mul_width == width;
  }
  if (width != 32u || product >= inst_count || insts[product].op != OP_ADD ||
      insts[product].width != 32u) return false;
  const IrInst& add = insts[product];
  auto match_order = [&](uint32_t q, uint32_t shift) {
    q = resolve_copy(insts, inst_count, q);
    shift = resolve_copy(insts, inst_count, shift);
    if (q >= shift || shift >= product || insts[q].width != 32u) return false;
    const IrInst& sh = insts[shift];
    uint64_t k = 0ULL;
    if (!get_const(insts, inst_count, sh.src1, &k)) return false;
    const ShiftAddRemainderCertificate<uint64_t> cert{
        width, add.width, insts[q].width, q, shift, product, sh.op == OP_SHL,
        sh.width, resolve_copy(insts, inst_count, sh.src0), k,
    };
    if (!accepts_shift_add_remainder(cert)) return false;
    *quotient = q;
    *factor = 3ULL;
    return true;
  };
  return match_order(add.src0, add.src1) || match_order(add.src1, add.src0);
}

// Match sign extraction: OP_LSR(v, 31/63) or OP_ASR(v, 31/63).
static bool match_sign_shift(
    const IrInst* insts, uint32_t inst_count, uint32_t id,
    uint32_t* out_var, bool* out_is_asr, uint8_t* out_width) {
  id = resolve_copy(insts, inst_count, id);
  if (id == kNoVal || id >= inst_count) return false;
  const IrInst& ins = insts[id];
  if ((ins.op != OP_LSR && ins.op != OP_ASR) ||
      (ins.width != 32u && ins.width != 64u)) return false;
  uint64_t sh = 0ULL;
  if (!get_const(insts, inst_count, ins.src1, &sh)) return false;
  const uint64_t expected_sh = (ins.width == 32u) ? 31ULL : 63ULL;
  if (sh != expected_sh) return false;
  *out_var = resolve_copy(insts, inst_count, ins.src0);
  *out_is_asr = (ins.op == OP_ASR);
  if (out_width) *out_width = ins.width;
  return (*out_var != kNoVal);
}

// HEX-SDIV32-PRODUCT-SIGN: Clang signed n / 10 uses ADD32(ASR64(p,34),
// LSR64(p,63)), where p is a signed widened product. If p=sext32(n)*M
// with 0<M<=INT_MAX, signbit64(p) equals signbit32(n) and the existing
// exact endpoint verifier applies. The shift by exactly 32 may be
// logical: only its low 32 bits survive ADD32. For larger shifts the
// high bits of that word must retain the sign. Require the correction
// to read the very same product and reject truncated/wider add results.
// See tools/validation/magic-division-proof.py and the native regression.
static bool match_sdiv32_product_sign(
    const IrInst* insts, uint32_t inst_count, uint8_t result_width,
    uint32_t shifted, uint32_t correction, MagicDivMatch* out) {
  correction = resolve_copy(insts, inst_count, correction);
  shifted = resolve_copy(insts, inst_count, shifted);
  if (correction >= inst_count || shifted >= inst_count) return false;
  const IrInst& sg = insts[correction];
  const IrInst& sh = insts[shifted];
  // Reject ordinary ADD operands before walking the product graph.
  if (sg.op != OP_LSR || sg.width != 64u || sh.width != 64u ||
      (sh.op != OP_ASR && sh.op != OP_LSR)) return false;
  uint64_t sign_count = 0ULL;
  uint64_t shift = 0ULL;
  if (!get_const(insts, inst_count, sg.src1, &sign_count) ||
      !get_const(insts, inst_count, sh.src1, &shift) || sign_count != 63u ||
      shift < 32u || shift > 63u) {
    return false;
  }
  const uint32_t product = resolve_copy(insts, inst_count, sg.src0);
  uint32_t ext = kNoVal;
  uint64_t magic = 0ULL;
  uint8_t mul_width = 0u;
  if (!match_mul_const(insts, inst_count, product, kMulSubopNormal, &ext, &magic, &mul_width) ||
      ext >= inst_count) {
    return false;
  }
  const IrInst& e = insts[ext];
  const uint32_t x = resolve_copy(insts, inst_count, e.src0);
  if (x >= inst_count) return false;
  const SignedProductCertificate<uint64_t> cert{
      result_width, sg.op == OP_LSR, sg.width, sign_count, product,
      resolve_copy(insts, inst_count, sh.src0), sh.width, sh.op == OP_ASR, sh.op == OP_LSR,
      shift, mul_width, magic, e.op == OP_SEXT, e.width, e.imm, insts[x].width,
  };
  if (!accepts_signed_product(cert)) return false;
  const uint64_t divisor = ceil_pow2_div(static_cast<uint32_t>(shift), magic);
  if (!verify_sdiv32(static_cast<int64_t>(magic), static_cast<uint32_t>(shift - 32ULL),
                    false, divisor)) {
    return false;
  }
  out->matched = 1u;
  out->is_signed = 1u;
  out->width = 32u;
  out->dividend = x;
  out->divisor = divisor;
  return true;
}

// Match shifted high-half of 32x32->64 multiply:
//   OP_LSR(OP_MUL(x, M), total_shift)
//   or OP_LSR(OP_LSR(OP_MUL(x, M), 32), s)
//   or OP_ASR(OP_MUL(x, M), total_shift)
static bool match_mul_shift_chain(
    const IrInst* insts, uint32_t inst_count, uint32_t id,
    uint32_t* out_var, uint64_t* out_magic, uint32_t* out_total_shift,
    bool* out_is_asr, uint8_t* out_mul_subop) {
  id = resolve_copy(insts, inst_count, id);
  if (id == kNoVal || id >= inst_count) return false;
  const IrInst& ins = insts[id];

  // Direct UMULH / SMULH without post-shift (post_shift == 0)
  if (ins.op == OP_MUL && (ins.subop == kMulSubopUmulh || ins.subop == kMulSubopSmulh)) {
    uint32_t v = kNoVal;
    uint64_t m = 0ULL;
    if (match_mul_const(insts, inst_count, id, ins.subop, &v, &m, nullptr)) {
      *out_var = v;
      *out_magic = m;
      *out_total_shift = 0u;
      *out_is_asr = (ins.subop == kMulSubopSmulh);
      *out_mul_subop = ins.subop;
      return true;
    }
    return false;
  }

  if (ins.op != OP_LSR && ins.op != OP_ASR) return false;
  uint64_t sh1 = 0ULL;
  if (!get_const(insts, inst_count, ins.src1, &sh1) || sh1 > 63ULL) return false;

  const uint32_t inner = resolve_copy(insts, inst_count, ins.src0);
  if (inner == kNoVal || inner >= inst_count) return false;

  // Case 1: inner is OP_MUL (normal 64-bit widened or UMULH/SMULH)
  if (insts[inner].op == OP_MUL) {
    uint32_t v = kNoVal;
    uint64_t m = 0ULL;
    if (match_mul_const(insts, inst_count, inner, insts[inner].subop, &v, &m, nullptr)) {
      *out_var = v;
      *out_magic = m;
      *out_total_shift = static_cast<uint32_t>(sh1);
      *out_is_asr = (ins.op == OP_ASR);
      *out_mul_subop = insts[inner].subop;
      return true;
    }
  }

  // Case 2: two consecutive shifts: OP_LSR/ASR(OP_LSR/ASR(OP_MUL(x, M), 32), s)
  if (insts[inner].op == OP_LSR || insts[inner].op == OP_ASR) {
    uint64_t sh2 = 0ULL;
    if (get_const(insts, inst_count, insts[inner].src1, &sh2) && sh2 == 32ULL) {
      const uint32_t mul_id = resolve_copy(insts, inst_count, insts[inner].src0);
      uint32_t v = kNoVal;
      uint64_t m = 0ULL;
      if (match_mul_const(insts, inst_count, mul_id, kMulSubopNormal, &v, &m, nullptr)) {
        *out_var = v;
        *out_magic = m;
        *out_total_shift = static_cast<uint32_t>(sh1 + sh2);
        *out_is_asr = (ins.op == OP_ASR || insts[inner].op == OP_ASR);
        *out_mul_subop = kMulSubopNormal;
        return true;
      }
    }
  }

  return false;
}

static bool has_widened_64bit_mul_chain(const IrInst* insts, uint32_t inst_count,
                                        uint32_t root,
                                        bool allow_32bit_outer_second_shift) {
  const uint32_t r = resolve_copy(insts, inst_count, root);
  if (r == kNoVal || r >= inst_count) return false;
  const IrInst& outer = insts[r];
  if (outer.op != OP_LSR && outer.op != OP_ASR) return false;
  const uint32_t inner = resolve_copy(insts, inst_count, outer.src0);
  if (inner == kNoVal || inner >= inst_count) return false;
  if (insts[inner].op == OP_MUL) {
    return outer.width == 64u && insts[inner].width == 64u;
  }
  if (insts[inner].op == OP_LSR || insts[inner].op == OP_ASR) {
    const uint32_t mul_id = resolve_copy(insts, inst_count, insts[inner].src0);
    if (mul_id == kNoVal || mul_id >= inst_count || insts[mul_id].op != OP_MUL) {
      return false;
    }
    const bool outer_ok =
        outer.width == 64u || (allow_32bit_outer_second_shift && outer.width == 32u);
    uint64_t second = 0ULL;
    return outer_ok && insts[inner].width == 64u && insts[mul_id].width == 64u &&
           get_const(insts, inst_count, outer.src1, &second) && second < outer.width;
  }
  return false;
}

// -----------------------------------------------------------------------------
// MBA Sub-DAG Extraction & Materialization
// -----------------------------------------------------------------------------

static constexpr uint32_t kMbaMaxNodes = 64u;
static constexpr uint32_t kMbaMaxVars = 3u;

struct MbaExtractCtx {
  const IrInst* insts;
  uint32_t inst_count;
  uint8_t width;
  HexMbaNode nodes[kMbaMaxNodes];
  uint32_t node_count;
  uint32_t ir_to_mba_ir[kMbaMaxNodes];
  uint32_t ir_to_mba_idx[kMbaMaxNodes];
  uint32_t map_count;
  uint32_t var_ir[kMbaMaxVars];
  uint32_t var_count;
  uint32_t op_nodes_extracted;
  bool failed;
};

static uint32_t mba_find_mapped(const MbaExtractCtx& c, uint32_t ir_id) {
  for (uint32_t i = 0u; i < c.map_count; ++i) {
    if (c.ir_to_mba_ir[i] == ir_id) return c.ir_to_mba_idx[i];
  }
  return kNoVal;
}

static uint32_t mba_add_node(MbaExtractCtx& c, const HexMbaNode& n, uint32_t ir_id) {
  if (c.node_count >= kMbaMaxNodes) {
    c.failed = true;
    return kNoVal;
  }
  const uint32_t idx = c.node_count++;
  c.nodes[idx] = n;
  if (ir_id != kNoVal && c.map_count < kMbaMaxNodes) {
    c.ir_to_mba_ir[c.map_count] = ir_id;
    c.ir_to_mba_idx[c.map_count] = idx;
    c.map_count++;
  }
  return idx;
}

static uint32_t mba_get_or_add_var(MbaExtractCtx& c, uint32_t ir_id) {
  for (uint32_t i = 0u; i < c.var_count; ++i) {
    if (c.var_ir[i] == ir_id) {
      HexMbaNode n{};
      n.op = HEX_MBA_VAR;
      n.lhs = i;
      n.rhs = 0u;
      n.flags = (c.width == 32u) ? HEX_MBA_FLAG_WIDTH32 : HEX_MBA_FLAG_WIDTH64;
      n.imm = 0LL;
      return mba_add_node(c, n, ir_id);
    }
  }
  if (c.var_count >= kMbaMaxVars) {
    c.failed = true;
    return kNoVal;
  }
  const uint32_t vid = c.var_count++;
  c.var_ir[vid] = ir_id;
  HexMbaNode n{};
  n.op = HEX_MBA_VAR;
  n.lhs = vid;
  n.rhs = 0u;
  n.flags = (c.width == 32u) ? HEX_MBA_FLAG_WIDTH32 : HEX_MBA_FLAG_WIDTH64;
  n.imm = 0LL;
  return mba_add_node(c, n, ir_id);
}

static uint32_t mba_extract_rec(MbaExtractCtx& c, uint32_t ir_id, uint32_t depth) {
  if (c.failed) return kNoVal;
  ir_id = resolve_copy(c.insts, c.inst_count, ir_id);
  if (ir_id == kNoVal || ir_id >= c.inst_count) {
    c.failed = true;
    return kNoVal;
  }
  const uint32_t existing = mba_find_mapped(c, ir_id);
  if (existing != kNoVal) return existing;

  const IrInst& ins = c.insts[ir_id];
  const uint32_t flags = (c.width == 32u) ? HEX_MBA_FLAG_WIDTH32 : HEX_MBA_FLAG_WIDTH64;

  if (ins.op == OP_CONST) {
    HexMbaNode n{};
    n.op = HEX_MBA_CONST;
    n.lhs = 0u;
    n.rhs = 0u;
    n.flags = flags;
    n.imm = static_cast<int64_t>(mask_width(ins.imm, c.width));
    return mba_add_node(c, n, ir_id);
  }

  // Stop recursion at depth limit, width mismatch, or non-MBA ops -> treat as leaf variable.
  if (depth >= 8u || ins.width != c.width) {
    return mba_get_or_add_var(c, ir_id);
  }

  switch (ins.op) {
    case OP_ADD:
    case OP_SUB:
    case OP_AND:
    case OP_OR:
    case OP_XOR: {
      const uint32_t l = mba_extract_rec(c, ins.src0, depth + 1u);
      const uint32_t r = mba_extract_rec(c, ins.src1, depth + 1u);
      if (c.failed) return kNoVal;
      HexMbaNode n{};
      switch (ins.op) {
        case OP_ADD: n.op = HEX_MBA_ADD; break;
        case OP_SUB: n.op = HEX_MBA_SUB; break;
        case OP_AND: n.op = HEX_MBA_AND; break;
        case OP_OR:  n.op = HEX_MBA_OR;  break;
        case OP_XOR: n.op = HEX_MBA_XOR; break;
        default: break;
      }
      n.lhs = l;
      n.rhs = r;
      n.flags = flags;
      n.imm = 0LL;
      c.op_nodes_extracted++;
      return mba_add_node(c, n, ir_id);
    }
    case OP_NEG:
    case OP_NOT: {
      const uint32_t l = mba_extract_rec(c, ins.src0, depth + 1u);
      if (c.failed) return kNoVal;
      HexMbaNode n{};
      n.op = (ins.op == OP_NEG) ? HEX_MBA_NEG : HEX_MBA_NOT;
      n.lhs = l;
      n.rhs = 0u;
      n.flags = flags;
      n.imm = 0LL;
      c.op_nodes_extracted++;
      return mba_add_node(c, n, ir_id);
    }
    case OP_MUL: {
      if (ins.subop != kMulSubopNormal) return mba_get_or_add_var(c, ir_id);
      uint64_t k = 0ULL;
      uint32_t v = kNoVal;
      if (get_const(c.insts, c.inst_count, ins.src1, &k)) {
        v = ins.src0;
      } else if (get_const(c.insts, c.inst_count, ins.src0, &k)) {
        v = ins.src1;
      } else {
        return mba_get_or_add_var(c, ir_id);
      }
      const uint32_t l = mba_extract_rec(c, v, depth + 1u);
      if (c.failed) return kNoVal;
      HexMbaNode n{};
      n.op = HEX_MBA_MUL_CONST;
      n.lhs = l;
      n.rhs = 0u;
      n.flags = flags;
      n.imm = static_cast<int64_t>(mask_width(k, c.width));
      c.op_nodes_extracted++;
      return mba_add_node(c, n, ir_id);
    }
    case OP_SHL: {
      // Treat x << k (small constant shift) as x * (1 << k) for MBA (e.g. 2*(x&y) encoded as (x&y)<<1).
      uint64_t sh = 0ULL;
      if (get_const(c.insts, c.inst_count, ins.src1, &sh) && sh > 0ULL && sh < c.width) {
        const uint32_t l = mba_extract_rec(c, ins.src0, depth + 1u);
        if (c.failed) return kNoVal;
        HexMbaNode n{};
        n.op = HEX_MBA_MUL_CONST;
        n.lhs = l;
        n.rhs = 0u;
        n.flags = flags;
        n.imm = static_cast<int64_t>(1ULL << sh);
        c.op_nodes_extracted++;
        return mba_add_node(c, n, ir_id);
      }
      return mba_get_or_add_var(c, ir_id);
    }
    default:
      return mba_get_or_add_var(c, ir_id);
  }
}

static uint32_t mba_materialize_rec(
    const HexMbaNode* nodes, uint32_t node_count, uint32_t idx,
    const uint32_t var_ir[kMbaMaxVars], uint32_t var_count,
    uint8_t width, uint32_t block, uint64_t pc,
    IrInst* insts, uint32_t* io_count, uint32_t inst_cap,
    uint32_t memo[kMbaMaxNodes], bool& oom) {
  if (oom || idx >= node_count) {
    oom = true;
    return kNoVal;
  }
  if (memo[idx] != kNoVal) return memo[idx];

  const HexMbaNode& n = nodes[idx];
  uint32_t res = kNoVal;
  switch (n.op) {
    case HEX_MBA_VAR: {
      if (n.lhs >= var_count) {
        oom = true;
        return kNoVal;
      }
      res = var_ir[n.lhs];
      break;
    }
    case HEX_MBA_CONST: {
      IrInst ci = make_blank_inst(OP_CONST, width, block, pc);
      ci.imm = mask_width(static_cast<uint64_t>(n.imm), width);
      res = append_inst(insts, io_count, inst_cap, ci);
      break;
    }
    case HEX_MBA_NEG:
    case HEX_MBA_NOT: {
      const uint32_t l = mba_materialize_rec(
          nodes, node_count, n.lhs, var_ir, var_count, width, block, pc, insts, io_count, inst_cap, memo, oom);
      if (oom) return kNoVal;
      IrInst ui = make_blank_inst(n.op == HEX_MBA_NEG ? OP_NEG : OP_NOT, width, block, pc);
      ui.src0 = l;
      res = append_inst(insts, io_count, inst_cap, ui);
      break;
    }
    case HEX_MBA_MUL_CONST: {
      const uint32_t l = mba_materialize_rec(
          nodes, node_count, n.lhs, var_ir, var_count, width, block, pc, insts, io_count, inst_cap, memo, oom);
      if (oom) return kNoVal;
      IrInst ci = make_blank_inst(OP_CONST, width, block, pc);
      ci.imm = mask_width(static_cast<uint64_t>(n.imm), width);
      const uint32_t c_id = append_inst(insts, io_count, inst_cap, ci);
      if (c_id == kNoVal) {
        oom = true;
        return kNoVal;
      }
      IrInst mi = make_blank_inst(OP_MUL, width, block, pc);
      mi.src0 = l;
      mi.src1 = c_id;
      res = append_inst(insts, io_count, inst_cap, mi);
      break;
    }
    case HEX_MBA_ADD:
    case HEX_MBA_SUB:
    case HEX_MBA_AND:
    case HEX_MBA_OR:
    case HEX_MBA_XOR: {
      const uint32_t l = mba_materialize_rec(
          nodes, node_count, n.lhs, var_ir, var_count, width, block, pc, insts, io_count, inst_cap, memo, oom);
      const uint32_t r = mba_materialize_rec(
          nodes, node_count, n.rhs, var_ir, var_count, width, block, pc, insts, io_count, inst_cap, memo, oom);
      if (oom) return kNoVal;
      IrOp iop = OP_ADD;
      if (n.op == HEX_MBA_SUB) iop = OP_SUB;
      else if (n.op == HEX_MBA_AND) iop = OP_AND;
      else if (n.op == HEX_MBA_OR) iop = OP_OR;
      else if (n.op == HEX_MBA_XOR) iop = OP_XOR;
      IrInst bi = make_blank_inst(iop, width, block, pc);
      bi.src0 = l;
      bi.src1 = r;
      res = append_inst(insts, io_count, inst_cap, bi);
      break;
    }
    default:
      oom = true;
      return kNoVal;
  }

  if (res == kNoVal) {
    oom = true;
    return kNoVal;
  }
  memo[idx] = res;
  return res;
}

// -----------------------------------------------------------------------------
// Pointer Arithmetic Helpers
// -----------------------------------------------------------------------------

static bool extract_scaled_term(
    const IrInst* insts, uint32_t inst_count, uint32_t term_id,
    uint32_t* out_idx, uint64_t* out_scale, bool* out_idx_signed, bool* out_idx_unwrapped) {
  term_id = resolve_copy(insts, inst_count, term_id);
  if (term_id == kNoVal || term_id >= inst_count) return false;
  const IrInst& t = insts[term_id];

  // HEX-AUD-011: Scaled index arithmetic must be 64-bit; a 32-bit OP_SHL/OP_MUL
  // wraps modulo 2^32 before address addition (e.g. aud011_scale32(arr, 0x40000001ULL)
  // expected arr[1]==22u, but lifting as 64-bit arr[0x40000001] caused OOB read).
  // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 2 aud011_scale32).
  if (t.op == OP_SHL && t.width == 64u) {
    uint64_t sh = 0ULL;
    if (get_const(insts, inst_count, t.src1, &sh) && sh >= 1ULL && sh <= 12ULL) {
      bool was_sext = false;
      bool was_zext = false;
      const uint32_t idx = unwrap_ext(insts, inst_count, t.src0, &was_sext, &was_zext);
      if (idx != kNoVal) {
        *out_idx = idx;
        *out_scale = 1ULL << sh;
        *out_idx_signed = was_sext;
        *out_idx_unwrapped = was_sext || was_zext;
        return true;
      }
    }
  } else if (t.op == OP_MUL && t.subop == kMulSubopNormal && t.width == 64u) {
    uint64_t scale = 0ULL;
    uint32_t raw_idx = kNoVal;
    if (get_const(insts, inst_count, t.src1, &scale) && scale >= 2ULL && scale <= 65536ULL) {
      raw_idx = t.src0;
    } else if (get_const(insts, inst_count, t.src0, &scale) && scale >= 2ULL && scale <= 65536ULL) {
      raw_idx = t.src1;
    }
    if (raw_idx != kNoVal) {
      bool was_sext = false;
      bool was_zext = false;
      const uint32_t idx = unwrap_ext(insts, inst_count, raw_idx, &was_sext, &was_zext);
      if (idx != kNoVal) {
        *out_idx = idx;
        *out_scale = scale;
        *out_idx_signed = was_sext;
        *out_idx_unwrapped = was_sext || was_zext;
        return true;
      }
    }
  }
  return false;
}

}  // namespace

// =============================================================================
// Public API Implementations
// =============================================================================

const char* cmp_op_token(CmpOp op) {
  switch (op) {
    case CMP_EQ:  return "==";
    case CMP_NE:  return "!=";
    case CMP_ULT:
    case CMP_SLT: return "<";
    case CMP_ULE:
    case CMP_SLE: return "<=";
    case CMP_UGT:
    case CMP_SGT: return ">";
    case CMP_UGE:
    case CMP_SGE: return ">=";
    default:      return nullptr;
  }
}

CmpOp invert_cmp_op(CmpOp op) {
  switch (op) {
    case CMP_EQ:           return CMP_NE;
    case CMP_NE:           return CMP_EQ;
    case CMP_ULT:          return CMP_UGE;
    case CMP_UGE:          return CMP_ULT;
    case CMP_ULE:          return CMP_UGT;
    case CMP_UGT:          return CMP_ULE;
    case CMP_SLT:          return CMP_SGE;
    case CMP_SGE:          return CMP_SLT;
    case CMP_SLE:          return CMP_SGT;
    case CMP_SGT:          return CMP_SLE;
    case CMP_TST_EQ_ZERO:  return CMP_TST_NE_ZERO;
    case CMP_TST_NE_ZERO:  return CMP_TST_EQ_ZERO;
    case CMP_TST_LT_ZERO:  return CMP_TST_GE_ZERO;
    case CMP_TST_GE_ZERO:  return CMP_TST_LT_ZERO;
    case CMP_TST_GT_ZERO:  return CMP_TST_LE_ZERO;
    case CMP_TST_LE_ZERO:  return CMP_TST_GT_ZERO;
    case CMP_ADD_EQ_ZERO:  return CMP_ADD_NE_ZERO;
    case CMP_ADD_NE_ZERO:  return CMP_ADD_EQ_ZERO;
    case CMP_ADD_CARRY:    return CMP_ADD_NOCARRY;
    case CMP_ADD_NOCARRY:  return CMP_ADD_CARRY;
    case CMP_ADD_LT_ZERO:  return CMP_ADD_GE_ZERO;
    case CMP_ADD_GE_ZERO:  return CMP_ADD_LT_ZERO;
    case CMP_SUB_LT_ZERO:  return CMP_SUB_GE_ZERO;
    case CMP_SUB_GE_ZERO:  return CMP_SUB_LT_ZERO;
    case CMP_ALWAYS_TRUE:  return CMP_ALWAYS_FALSE;
    case CMP_ALWAYS_FALSE: return CMP_ALWAYS_TRUE;
    default:               return CMP_NONE;
  }
}

bool fold_nzcv_comparison(
    const IrInst* insts,
    uint32_t inst_count,
    uint32_t flag_inst,
    uint8_t cond,
    FoldedCmp* out) {
  if (!insts || !out || flag_inst == kNoVal || flag_inst >= inst_count) return false;
  *out = FoldedCmp{};
  const uint8_t c = cond & 0xFu;
  out->orig_cond = c;
  out->flag_inst = flag_inst;

  if (c == 0xEu || c == 0xFu) {
    out->op = CMP_ALWAYS_TRUE;
    out->is_const = 1u;
    out->const_val = 1u;
    out->width = insts[flag_inst].width;
    return true;
  }

  const IrInst& fl = insts[flag_inst];
  // Floating comparisons are a four-way predicate (unordered is not less,
  // equal or greater). Keep their actual NZCV value for the backend; none of
  // the integer subtraction comparisons below preserve all NZCV conditions.
  if (fl.op != OP_FLAG_SUB && fl.op != OP_FLAG_ADD && fl.op != OP_FLAG_TST) {
    return false;
  }

  const uint8_t w = (fl.width == 32u) ? 32u : 64u;
  const uint32_t lhs = resolve_copy(insts, inst_count, fl.src0);
  const bool fp_zero = (fl.op == OP_FP_CMP && fl.src1 == kNoVal);
  const uint32_t rhs = fp_zero ? kNoVal : resolve_copy(insts, inst_count, fl.src1);
  if (lhs == kNoVal || (!fp_zero && rhs == kNoVal)) return false;

  out->width = w;
  out->lhs = lhs;
  out->rhs = rhs;
  if (fp_zero) out->rhs_is_zero = 1u;

  // Constant evaluation when both operands are known constants (integer flags).
  uint64_t ca = 0ULL;
  uint64_t cb = 0ULL;
  const bool both_const = get_const(insts, inst_count, lhs, &ca) && get_const(insts, inst_count, rhs, &cb);

  if (fl.op == OP_FLAG_SUB) {
    if (both_const) {
      const uint64_t ua = mask_width(ca, w);
      const uint64_t ub = mask_width(cb, w);
      const int64_t sa = sext_width(ua, w);
      const int64_t sb = sext_width(ub, w);
      const uint64_t diff = mask_width(ua - ub, w);
      const bool neg = (w == 32u) ? ((diff & 0x80000000ULL) != 0ULL) : ((diff & (1ULL << 63u)) != 0ULL);
      bool res = false;
      bool valid = true;
      switch (c) {
        case 0x0u: res = (ua == ub); break;
        case 0x1u: res = (ua != ub); break;
        case 0x2u: res = (ua >= ub); break;
        case 0x3u: res = (ua < ub); break;
        case 0x4u: res = neg; break;
        case 0x5u: res = !neg; break;
        case 0x8u: res = (ua > ub); break;
        case 0x9u: res = (ua <= ub); break;
        case 0xAu: res = (sa >= sb); break;
        case 0xBu: res = (sa < sb); break;
        case 0xCu: res = (sa > sb); break;
        case 0xDu: res = (sa <= sb); break;
        default: valid = false; break;
      }
      if (valid) {
        out->op = res ? CMP_ALWAYS_TRUE : CMP_ALWAYS_FALSE;
        out->is_const = 1u;
        out->const_val = res ? 1u : 0u;
        out->is_signed = (c == 0xAu || c == 0xBu || c == 0xCu || c == 0xDu) ? 1u : 0u;
        return true;
      }
    }

    switch (c) {
      case 0x0u: out->op = CMP_EQ;  out->is_signed = 0u; return true;
      case 0x1u: out->op = CMP_NE;  out->is_signed = 0u; return true;
      case 0x2u: out->op = CMP_UGE; out->is_signed = 0u; return true;
      case 0x3u: out->op = CMP_ULT; out->is_signed = 0u; return true;
      case 0x4u: out->op = CMP_SUB_LT_ZERO; out->is_signed = 1u; return true;
      case 0x5u: out->op = CMP_SUB_GE_ZERO; out->is_signed = 1u; return true;
      case 0x8u: out->op = CMP_UGT; out->is_signed = 0u; return true;
      case 0x9u: out->op = CMP_ULE; out->is_signed = 0u; return true;
      case 0xAu: out->op = CMP_SGE; out->is_signed = 1u; return true;
      case 0xBu: out->op = CMP_SLT; out->is_signed = 1u; return true;
      case 0xCu: out->op = CMP_SGT; out->is_signed = 1u; return true;
      case 0xDu: out->op = CMP_SLE; out->is_signed = 1u; return true;
      default: return false;
    }
  }

  if (fl.op == OP_FLAG_ADD) {
    const bool rhs_zero = is_const_val(insts, inst_count, rhs, 0ULL, w);
    if (both_const) {
      const uint64_t ua = mask_width(ca, w);
      const uint64_t ub = mask_width(cb, w);
      const uint64_t sum = mask_width(ua + ub, w);
      const int64_t sa = sext_width(ua, w);
      const bool neg = (w == 32u) ? ((sum & 0x80000000ULL) != 0ULL) : ((sum & (1ULL << 63u)) != 0ULL);
      const bool carry = (sum < ua);
      bool res = false;
      bool valid = true;
      switch (c) {
        case 0x0u: res = (sum == 0ULL); break;
        case 0x1u: res = (sum != 0ULL); break;
        case 0x2u: res = carry; break;
        case 0x3u: res = !carry; break;
        case 0x4u: res = neg; break;
        case 0x5u: res = !neg; break;
        case 0xAu: if (rhs_zero) res = (sa >= 0); else valid = false; break;
        case 0xBu: if (rhs_zero) res = (sa < 0);  else valid = false; break;
        case 0xCu: if (rhs_zero) res = (sa > 0);  else valid = false; break;
        case 0xDu: if (rhs_zero) res = (sa <= 0); else valid = false; break;
        default: valid = false; break;
      }
      if (valid) {
        out->op = res ? CMP_ALWAYS_TRUE : CMP_ALWAYS_FALSE;
        out->is_const = 1u;
        out->const_val = res ? 1u : 0u;
        return true;
      }
    }

    if (rhs_zero && (c == 0xAu || c == 0xBu || c == 0xCu || c == 0xDu)) {
      out->is_signed = 1u;
      out->rhs_is_zero = 1u;
      if (c == 0xAu) out->op = CMP_SGE;
      else if (c == 0xBu) out->op = CMP_SLT;
      else if (c == 0xCu) out->op = CMP_SGT;
      else out->op = CMP_SLE;
      return true;
    }
    switch (c) {
      case 0x0u: out->op = CMP_ADD_EQ_ZERO; out->is_signed = 0u; return true;
      case 0x1u: out->op = CMP_ADD_NE_ZERO; out->is_signed = 0u; return true;
      case 0x2u: out->op = CMP_ADD_CARRY;   out->is_signed = 0u; return true;
      case 0x3u: out->op = CMP_ADD_NOCARRY; out->is_signed = 0u; return true;
      case 0x4u: out->op = CMP_ADD_LT_ZERO; out->is_signed = 1u; return true;
      case 0x5u: out->op = CMP_ADD_GE_ZERO; out->is_signed = 1u; return true;
      default: return false;
    }
  }

  // OP_FLAG_TST: (a & b) flags
  if (both_const) {
    const uint64_t v = mask_width(ca & cb, w);
    const int64_t sv = sext_width(v, w);
    bool res = false;
    bool valid = true;
    switch (c) {
      case 0x0u: res = (v == 0ULL); break;
      case 0x1u: res = (v != 0ULL); break;
      case 0x4u: case 0xBu: res = (sv < 0); break;
      case 0x5u: case 0xAu: res = (sv >= 0); break;
      case 0xCu: res = (sv > 0); break;
      case 0xDu: res = (sv <= 0); break;
      default: valid = false; break;
    }
    if (valid) {
      out->op = res ? CMP_ALWAYS_TRUE : CMP_ALWAYS_FALSE;
      out->is_const = 1u;
      out->const_val = res ? 1u : 0u;
      return true;
    }
  }

  // Sign-bit test: TST(x, 0x80000000 / 1<<63) with EQ/NE -> x >= 0 / x < 0.
  uint64_t mask_imm = 0ULL;
  if ((c == 0x0u || c == 0x1u) && get_const(insts, inst_count, rhs, &mask_imm)) {
    const uint64_t sign_mask = (w == 32u) ? 0x80000000ULL : (1ULL << 63u);
    if (mask_width(mask_imm, w) == sign_mask) {
      out->op = (c == 0x0u) ? CMP_SGE : CMP_SLT;
      out->rhs = kNoVal;
      out->is_signed = 1u;
      out->rhs_is_zero = 1u;
      return true;
    }
  }

  switch (c) {
    case 0x0u: out->op = CMP_TST_EQ_ZERO; out->is_signed = 0u; return true;
    case 0x1u: out->op = CMP_TST_NE_ZERO; out->is_signed = 0u; return true;
    case 0x4u: case 0xBu: out->op = CMP_TST_LT_ZERO; out->is_signed = 1u; return true;
    case 0x5u: case 0xAu: out->op = CMP_TST_GE_ZERO; out->is_signed = 1u; return true;
    case 0xCu: out->op = CMP_TST_GT_ZERO; out->is_signed = 1u; return true;
    case 0xDu: out->op = CMP_TST_LE_ZERO; out->is_signed = 1u; return true;
    default: return false;
  }
}

bool analyze_pointer_expr(
    const IrInst* insts,
    uint32_t inst_count,
    uint32_t addr_val,
    uint8_t access_bytes,
    PtrAccessInfo* out) {
  if (!insts || !out) return false;
  *out = PtrAccessInfo{};
  out->elem_bytes = access_bytes;

  uint32_t cur = resolve_copy(insts, inst_count, addr_val);
  if (cur == kNoVal || cur >= inst_count) return false;

  int64_t total_const_off = 0LL;
  bool has_const_off = false;
  uint32_t found_idx = kNoVal;
  uint64_t found_scale = 0ULL;
  bool found_idx_signed = false;
  bool found_idx_unwrapped = false;

  // Iteratively peel OP_ADD / OP_SUB layers (up to 8 deep to stay bounded & cycle-safe).
  for (uint32_t depth = 0u; depth < 8u; ++depth) {
    if (cur == kNoVal || cur >= inst_count) break;
    const IrInst& ins = insts[cur];
    if (ins.op != OP_ADD && ins.op != OP_SUB) break;
    // REG-IR-W-ADDRESS (test_pointer_and_array_recognition). Even
    // with a full-width scaled index, ADD Wd wraps the sum at 32 bits
    // and clears the high word. Preserve that arithmetic as the base.
    if (ins.width != 64u) break;

    uint64_t c1 = 0ULL;
    uint64_t c0 = 0ULL;
    const bool s1_const = get_const(insts, inst_count, ins.src1, &c1);
    const bool s0_const = (ins.op == OP_ADD) && get_const(insts, inst_count, ins.src0, &c0);

    if (s1_const) {
      const int64_t delta = static_cast<int64_t>(c1);
      total_const_off = (ins.op == OP_ADD)
                            ? static_cast<int64_t>(static_cast<uint64_t>(total_const_off) + static_cast<uint64_t>(delta))
                            : static_cast<int64_t>(static_cast<uint64_t>(total_const_off) - static_cast<uint64_t>(delta));
      has_const_off = true;
      cur = resolve_copy(insts, inst_count, ins.src0);
      continue;
    }
    if (s0_const) {
      const int64_t delta = static_cast<int64_t>(c0);
      total_const_off = static_cast<int64_t>(static_cast<uint64_t>(total_const_off) + static_cast<uint64_t>(delta));
      has_const_off = true;
      cur = resolve_copy(insts, inst_count, ins.src1);
      continue;
    }

    // Check scaled index term on either operand of OP_ADD (only once).
    if (ins.op == OP_ADD && found_idx == kNoVal) {
      uint32_t idx = kNoVal;
      uint64_t scale = 0ULL;
      bool idx_signed = false;
      bool idx_unwrapped = false;
      if (extract_scaled_term(insts, inst_count, ins.src1, &idx, &scale, &idx_signed, &idx_unwrapped)) {
        found_idx = idx;
        found_scale = scale;
        found_idx_signed = idx_signed;
        found_idx_unwrapped = idx_unwrapped;
        cur = resolve_copy(insts, inst_count, ins.src0);
        continue;
      }
      if (extract_scaled_term(insts, inst_count, ins.src0, &idx, &scale, &idx_signed, &idx_unwrapped)) {
        found_idx = idx;
        found_scale = scale;
        found_idx_signed = idx_signed;
        found_idx_unwrapped = idx_unwrapped;
        cur = resolve_copy(insts, inst_count, ins.src1);
        continue;
      }
      // Byte-array indexing (scale == 1) when access_bytes == 1 and one side is clearly an index
      // (e.g., wrapped in OP_SEXT/OP_ZEXT).
      if (access_bytes == 1u) {
        bool s_sext = false;
        bool s_zext = false;
        const uint32_t u1 = unwrap_ext(insts, inst_count, ins.src1, &s_sext, &s_zext);
        if ((s_sext || s_zext) && u1 != kNoVal) {
          found_idx = u1;
          found_scale = 1ULL;
          found_idx_signed = s_sext;
          found_idx_unwrapped = true;
          cur = resolve_copy(insts, inst_count, ins.src0);
          continue;
        }
        const uint32_t u0 = unwrap_ext(insts, inst_count, ins.src0, &s_sext, &s_zext);
        if ((s_sext || s_zext) && u0 != kNoVal) {
          found_idx = u0;
          found_scale = 1ULL;
          found_idx_signed = s_sext;
          found_idx_unwrapped = true;
          cur = resolve_copy(insts, inst_count, ins.src1);
          continue;
        }
      }
    }
    break;
  }

  out->base_val = cur;
  out->index_val = found_idx;
  out->scale = found_scale;
  out->index_signed = found_idx_signed ? 1u : 0u;
  out->index_unwrapped = found_idx_unwrapped ? 1u : 0u;
  out->field_offset = total_const_off;

  if (found_idx != kNoVal && has_const_off && total_const_off != 0LL) {
    out->kind = PTR_EXPR_ARRAY_STRUCT_FIELD;
  } else if (found_idx != kNoVal) {
    out->kind = PTR_EXPR_ARRAY_INDEX;
  } else if (has_const_off && total_const_off != 0LL) {
    out->kind = PTR_EXPR_STRUCT_FIELD;
  } else {
    out->kind = PTR_EXPR_DIRECT;
  }
  return true;
}

bool match_magic_div_mod(
    const IrInst* insts,
    uint32_t inst_count,
    uint32_t inst_idx,
    MagicDivMatch* out) {
  if (!insts || !out || inst_idx == kNoVal || inst_idx >= inst_count) return false;
  *out = MagicDivMatch{};

  inst_idx = resolve_copy(insts, inst_count, inst_idx);
  if (inst_idx == kNoVal || inst_idx >= inst_count) return false;
  const IrInst& ins = insts[inst_idx];

  // ---------------------------------------------------------------------------
  // Case A: Modulo `x - q * C` where q is OP_UDIV / OP_SDIV or a magic division.
  // ---------------------------------------------------------------------------
  if (ins.op == OP_SUB) {
    const uint32_t x = resolve_copy(insts, inst_count, ins.src0);
    const uint32_t prod_id = resolve_copy(insts, inst_count, ins.src1);
    uint32_t q_id = kNoVal;
    uint64_t C = 0ULL;
    // A W quotient is zero-extended before an X multiply. That is not a
    // same-width remainder, even when the dividend SSA ID is shared.
    if (x != kNoVal &&
        match_remainder_product(insts, inst_count, prod_id, ins.width, &q_id, &C) &&
        C >= 2ULL) {
      q_id = resolve_copy(insts, inst_count, q_id);
      if (q_id != kNoVal && q_id < inst_count) {
        const IrInst& q_ins = insts[q_id];
        if ((q_ins.op == OP_UDIV || q_ins.op == OP_SDIV) &&
            q_ins.width == ins.width &&
            resolve_copy(insts, inst_count, q_ins.src0) == x &&
            is_const_val(insts, inst_count, q_ins.src1, C, ins.width)) {
          const bool is_s = (q_ins.op == OP_SDIV);
          const uint64_t masked_c = mask_width(C, ins.width);
          if (masked_c < 2ULL) {
            return false;
          }
          const uint64_t norm_div = is_s ? static_cast<uint64_t>(sext_width(C, ins.width))
                                         : masked_c;
          // HEX-AUD-014: Preserve sign-extension for negative 32-bit signed divisors
          // (failing input: sdiv w1,w0,#-3; msub w0,w1,#-3,w0 emitted divisor 4294967293u
          // instead of -3) and reject C == -1 (INT_MIN % -1 is UB in C).
          // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 3 aud014_mod_neg3).
          if (is_s && static_cast<int64_t>(norm_div) == -1LL) {
            return false;
          }
          out->matched = 1u;
          out->is_signed = is_s ? 1u : 0u;
          out->is_modulo = 1u;
          out->width = ins.width;
          out->dividend = x;
          out->divisor = norm_div;
          out->quotient_inst = q_id;
          return true;
        }
        MagicDivMatch sub{};
        if (match_magic_div_mod(insts, inst_count, q_id, &sub) &&
            sub.matched && !sub.is_modulo && sub.dividend == x &&
            sub.width == ins.width &&
            mask_width(sub.divisor, ins.width) == mask_width(C, ins.width)) {
          out->matched = 1u;
          out->is_signed = sub.is_signed;
          out->is_modulo = 1u;
          out->width = sub.width;
          out->dividend = x;
          out->divisor = sub.divisor;
          out->quotient_inst = q_id;
          return true;
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Case B: Signed division with sign-bit adjustment:
  //   OP_ADD(shifted_mul, OP_LSR(x, 31/63))
  //   OP_SUB(shifted_mul, OP_ASR(x, 31/63))
  //   (also commutative OP_ADD)
  // ---------------------------------------------------------------------------
  if (ins.op == OP_ADD && ins.width == 32u &&
      (match_sdiv32_product_sign(insts, inst_count, ins.width, ins.src0, ins.src1, out) ||
       match_sdiv32_product_sign(insts, inst_count, ins.width, ins.src1, ins.src0, out))) {
    return true;
  }
  if (ins.op == OP_ADD || ins.op == OP_SUB) {
    uint32_t main_term = kNoVal;
    uint32_t sign_var = kNoVal;
    bool sign_is_asr = false;
    uint8_t sign_w = 0u;

    if (match_sign_shift(insts, inst_count, ins.src1, &sign_var, &sign_is_asr, &sign_w)) {
      if ((ins.op == OP_ADD && !sign_is_asr) || (ins.op == OP_SUB && sign_is_asr)) {
        main_term = resolve_copy(insts, inst_count, ins.src0);
      }
    } else if (ins.op == OP_ADD &&
               match_sign_shift(insts, inst_count, ins.src0, &sign_var, &sign_is_asr, &sign_w) &&
               !sign_is_asr) {
      main_term = resolve_copy(insts, inst_count, ins.src1);
    }

    if (main_term != kNoVal && main_term < inst_count && sign_var != kNoVal) {
      // Check if main_term is OP_ASR(hi_plus_x, post_shift) or direct OP_ASR(OP_MUL(x, M), 32+s)
      // or SMULH >> s.
      uint32_t raw_var = kNoVal;
      uint64_t magic = 0ULL;
      uint32_t total_shift = 0u;
      bool is_asr = false;
      uint8_t mul_subop = kMulSubopNormal;
      bool add_x_fixup = false;

      // Subcase B1: add-x fixup before final ASR: OP_ASR(OP_ADD(hi_mul, x), post_shift)
      //             or directly OP_ADD(hi_mul, x) with post_shift == 0
      uint32_t add_candidate = main_term;
      uint32_t add_high = kNoVal;
      uint32_t add_other = kNoVal;
      uint32_t extra_post_shift = 0u;
      if (insts[main_term].op == OP_ASR) {
        uint64_t ps = 0ULL;
        if (get_const(insts, inst_count, insts[main_term].src1, &ps) && ps <= 63ULL) {
          const uint32_t inner_add = resolve_copy(insts, inst_count, insts[main_term].src0);
          if (inner_add != kNoVal && inner_add < inst_count && insts[inner_add].op == OP_ADD) {
            add_candidate = inner_add;
            extra_post_shift = static_cast<uint32_t>(ps);
          }
        }
      }

      if (add_candidate != kNoVal && add_candidate < inst_count && insts[add_candidate].op == OP_ADD) {
        const uint32_t a0 = resolve_copy(insts, inst_count, insts[add_candidate].src0);
        const uint32_t a1 = resolve_copy(insts, inst_count, insts[add_candidate].src1);
        uint32_t hi_node = kNoVal;
        uint32_t other_node = kNoVal;
        if (a1 == sign_var) {
          hi_node = a0;
          other_node = a1;
        } else if (a0 == sign_var) {
          hi_node = a1;
          other_node = a0;
        }
        if (hi_node != kNoVal &&
            match_mul_shift_chain(insts, inst_count, hi_node, &raw_var, &magic, &total_shift, &is_asr, &mul_subop)) {
          add_x_fixup = true;
          add_high = hi_node;
          add_other = other_node;
          total_shift += extra_post_shift;
        }
      }

      if (!add_x_fixup) {
        if (!match_mul_shift_chain(insts, inst_count, main_term, &raw_var, &magic, &total_shift, &is_asr, &mul_subop)) {
          raw_var = kNoVal;
        }
      }

      if (raw_var != kNoVal) {
        bool was_sext = false;
        bool was_zext = false;
        const uint32_t base_x = unwrap_ext(insts, inst_count, raw_var, &was_sext, &was_zext);
        // Allow sign_var to be either base_x or main_term's operand (x >> 31 or t >> 31).
        // Never strip OP_ZEXT for signed magic division (OP_SDIV).
        const bool var_matches = !was_zext && (base_x == sign_var || raw_var == sign_var || main_term == sign_var);
        if (var_matches) {
          if (sign_w == 32u && ins.width == 32u &&
              mul_subop == kMulSubopNormal && total_shift >= 32u && total_shift <= 63u &&
              raw_var < inst_count && insts[raw_var].op == OP_SEXT &&
              insts[raw_var].width == 64u && insts[raw_var].imm == 32u) {
            // Require sign propagation for the width actually observed by the
            // result. A total shift of 32 is bit-identical in the low word.
            bool signed_shift = false;
            if (add_x_fixup) {
              // The add-x proof adds the high word of the product to x
              // modulo 2^32, then shifts that signed low word. Moving part
              // of the shift across the addition or shifting an X-width
              // sum would give a different result.
              const IrInst& hi = insts[add_high];
              const IrInst& add = insts[add_candidate];
              const uint32_t mul_id = resolve_copy(insts, inst_count, hi.src0);
              const bool word_asr = extra_post_shift == 0u ||
                                    insts[main_term].width == 32u;
              signed_shift = word_asr &&
                  (add.width == 32u || add.width == 64u) &&
                  (hi.op == OP_ASR || hi.op == OP_LSR) && hi.width == 64u &&
                  total_shift == 32u + extra_post_shift &&
                  mul_id < inst_count && insts[mul_id].op == OP_MUL &&
                  insts[mul_id].width == 64u;
            } else {
              const IrInst& outer = insts[main_term];
              const uint32_t inner_id = resolve_copy(insts, inst_count, outer.src0);
              if (inner_id < inst_count) {
                const IrInst& inner = insts[inner_id];
                if (inner.op == OP_MUL) {
                  signed_shift = outer.width == 64u && inner.width == 64u &&
                                 (total_shift == 32u || outer.op == OP_ASR);
                } else if (inner.op == OP_ASR || inner.op == OP_LSR) {
                  const uint32_t mul_id = resolve_copy(insts, inst_count, inner.src0);
                  if (mul_id < inst_count && insts[mul_id].op == OP_MUL &&
                      insts[mul_id].width == 64u && inner.width == 64u) {
                    signed_shift =
                        (outer.width == 32u && (total_shift == 32u || outer.op == OP_ASR)) ||
                        (outer.width == 64u && (total_shift == 32u || inner.op == OP_ASR));
                  }
                }
              }
            }
            const uint32_t post_shift = total_shift - 32u;
            const int64_t magic_s = sext_width(magic, 32u);
            const uint64_t magic_eff =
                add_x_fixup ? (static_cast<uint64_t>(static_cast<uint32_t>(magic)))
                            : static_cast<uint64_t>(magic_s > 0 ? magic_s : 0LL);
            const uint64_t C = ceil_pow2_div(total_shift, magic_eff);
            // The input has been sign-extended for a 64-bit product. The
            // verifier models that product only for a sign-extended magic.
            if (signed_shift && magic == static_cast<uint64_t>(magic_s) &&
                C >= 2ULL && verify_sdiv32(magic_s, post_shift, add_x_fixup, C)) {
              out->matched = 1u;
              out->is_signed = 1u;
              out->is_modulo = 0u;
              out->width = 32u;
              out->dividend = base_x;
              out->divisor = C;
              return true;
            }
          } else if (sign_w == 64u && ins.width == 64u &&
                     raw_var < inst_count && insts[raw_var].width == 64u &&
                     mul_subop == kMulSubopSmulh && total_shift <= 63u) {
            const uint32_t raw_id = resolve_copy(insts, inst_count, raw_var);
            // #10027: the sign correction must observe the same 64-bit operand.
            // The sign of the arithmetic pre-correction quotient also agrees
            // with that operand for the positive effective multiplier proved below.
            const bool sext_operand_ok = add_x_fixup
                ? (sign_var == raw_id && add_other == raw_id)
                : (sign_var == raw_id || sign_var == main_term);
            bool valid_smulh_shift = false;
            if (sext_operand_ok) {
              if (add_x_fixup) {
                // The add-x proof requires adding SMULH(x, M) directly to x (zero
                // pre-add shift) and then applying an arithmetic right shift.
                valid_smulh_shift =
                    total_shift == extra_post_shift &&
                    add_high < inst_count &&
                    insts[add_high].op == OP_MUL &&
                    insts[add_high].subop == kMulSubopSmulh &&
                    insts[add_high].width == 64u &&
                    insts[add_candidate].width == 64u &&
                    (extra_post_shift == 0u ||
                     (insts[main_term].op == OP_ASR && insts[main_term].width == 64u));
              } else if (total_shift == 0u) {
                valid_smulh_shift =
                    insts[main_term].op == OP_MUL &&
                    insts[main_term].subop == kMulSubopSmulh &&
                    insts[main_term].width == 64u;
              } else {
                const uint32_t smulh_id = resolve_copy(insts, inst_count, insts[main_term].src0);
                valid_smulh_shift =
                    insts[main_term].width == 64u &&
                    is_asr && insts[main_term].op == OP_ASR &&
                    smulh_id != kNoVal && smulh_id < inst_count &&
                    insts[smulh_id].op == OP_MUL &&
                    insts[smulh_id].subop == kMulSubopSmulh &&
                    insts[smulh_id].width == 64u;
              }
            }
            const int64_t magic_s = static_cast<int64_t>(magic);
            uint64_t C = 0ULL;
            if (valid_smulh_shift && !add_x_fixup && magic_s > 0) {
              C = ceil_pow2_div(64u + total_shift, static_cast<uint64_t>(magic_s));
            } else if (valid_smulh_shift && add_x_fixup && magic_s < 0) {
              // Effective unsigned magic = 2^64 + magic_s = (uint64_t)magic_s.
              C = ceil_pow2_div(64u + total_shift, static_cast<uint64_t>(magic_s));
            }
            if (valid_smulh_shift && C >= 2ULL &&
                verify_sdiv64_smulh(magic_s, total_shift, add_x_fixup, C)) {
              out->matched = 1u;
              out->is_signed = 1u;
              out->is_modulo = 0u;
              out->width = 64u;
              out->dividend = raw_var;
              out->divisor = C;
              return true;
            }
          }
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Case C: Unsigned add-fixup pattern:
  //   OP_LSR(OP_ADD(t, OP_LSR(OP_SUB(x, t), 1)), post_shift)
  //   (or direct OP_ADD(t, OP_LSR(OP_SUB(x, t), 1)) when post_shift == 0)
  // ---------------------------------------------------------------------------
  {
    uint32_t add_id = inst_idx;
    uint32_t post_shift = 0u;
    if (ins.op == OP_LSR) {
      uint64_t ps = 0ULL;
      if (get_const(insts, inst_count, ins.src1, &ps) && ps <= 31ULL) {
        add_id = resolve_copy(insts, inst_count, ins.src0);
        post_shift = static_cast<uint32_t>(ps);
      }
    }
    if (add_id != kNoVal && add_id < inst_count && insts[add_id].op == OP_ADD) {
      const uint32_t a0 = resolve_copy(insts, inst_count, insts[add_id].src0);
      const uint32_t a1 = resolve_copy(insts, inst_count, insts[add_id].src1);
      auto try_order = [&](uint32_t t_node, uint32_t half_node) -> bool {
        if (t_node == kNoVal || half_node == kNoVal || half_node >= inst_count) return false;
        const IrInst& half = insts[half_node];
        if (half.op != OP_LSR || !is_const_val(insts, inst_count, half.src1, 1ULL, half.width)) {
          return false;
        }
        const uint32_t diff_id = resolve_copy(insts, inst_count, half.src0);
        if (diff_id == kNoVal || diff_id >= inst_count || insts[diff_id].op != OP_SUB) return false;
        const uint32_t x_node = resolve_copy(insts, inst_count, insts[diff_id].src0);
        const uint32_t sub_t = resolve_copy(insts, inst_count, insts[diff_id].src1);
        if (sub_t != t_node) return false;

        uint32_t raw_var = kNoVal;
        uint64_t magic = 0ULL;
        uint32_t sh = 0u;
        bool is_asr = false;
        uint8_t mul_subop = kMulSubopNormal;
        if (!match_mul_shift_chain(insts, inst_count, t_node, &raw_var, &magic, &sh, &is_asr, &mul_subop)) {
          return false;
        }
        if (ins.width != 32u || insts[add_id].width != 32u ||
            half.width != 32u || insts[diff_id].width != 32u ||
            !has_widened_64bit_mul_chain(insts, inst_count, t_node, false)) {
          return false;
        }
        bool was_sext = false;
        bool was_zext = false;
        const uint32_t base_x = unwrap_ext(insts, inst_count, raw_var, &was_sext, &was_zext);
        const uint32_t r_id = resolve_copy(insts, inst_count, raw_var);
        const bool zext_from_u32 = r_id != kNoVal && r_id < inst_count &&
            insts[r_id].op == OP_ZEXT && insts[r_id].imm >= 1ULL && insts[r_id].imm <= 32ULL;
        const bool narrow_zext = zext_from_u32 && insts[r_id].imm < 32ULL;
        if (narrow_zext ? (r_id != x_node) : (base_x != x_node && r_id != x_node && raw_var != x_node)) {
          return false;
        }
        const bool proven_u32 = !was_sext &&
            (zext_from_u32 ||
             (was_zext && base_x != kNoVal && base_x < inst_count && insts[base_x].width <= 32u) ||
             (r_id != kNoVal && r_id < inst_count && insts[r_id].width <= 32u));
        if (proven_u32 && mul_subop == kMulSubopNormal && sh == 32u && !is_asr &&
            magic <= 0xFFFFFFFFULL) {
          const uint64_t magic_eff = (1ULL << 32u) + magic;
          const uint64_t C = ceil_pow2_div(33u + post_shift, magic_eff);
          if (C >= 2ULL && verify_udiv32_add_fixup(magic, post_shift, C)) {
            out->matched = 1u;
            out->is_signed = 0u;
            out->is_modulo = 0u;
            out->width = 32u;
            out->dividend = (zext_from_u32 && insts[r_id].imm < 32ULL) ? raw_var : base_x;
            out->divisor = C;
            return true;
          }
        }
        return false;
      };
      if (try_order(a0, a1) || try_order(a1, a0)) return true;
    }
  }

  // ---------------------------------------------------------------------------
  // Case D: Direct unsigned magic division:
  //   - 32-bit widened: OP_LSR(OP_MUL(x, M), 32 + s)
  //   - 64-bit UMULH:   OP_LSR(UMULH(x, M), s) or UMULH(x, M)
  // ---------------------------------------------------------------------------
  {
    uint32_t raw_var = kNoVal;
    uint64_t magic = 0ULL;
    uint32_t total_shift = 0u;
    bool is_asr = false;
    uint8_t mul_subop = kMulSubopNormal;
    if (match_mul_shift_chain(insts, inst_count, inst_idx, &raw_var, &magic, &total_shift, &is_asr, &mul_subop)) {
      bool was_sext = false;
      bool was_zext = false;
      const uint32_t base_x = unwrap_ext(insts, inst_count, raw_var, &was_sext, &was_zext);
      if (mul_subop == kMulSubopNormal && !is_asr && total_shift >= 32u && total_shift <= 63u &&
          has_widened_64bit_mul_chain(insts, inst_count, inst_idx, true)) {
        const uint32_t r_id = resolve_copy(insts, inst_count, raw_var);
        // A ZEXT records its source width in imm (e.g. UMULL/UMADDL zero-extend
        // the low 32 bits of a 64-bit register), which bounds the dividend.
        const bool zext_from_u32 = r_id != kNoVal && r_id < inst_count &&
            insts[r_id].op == OP_ZEXT && insts[r_id].imm >= 1ULL && insts[r_id].imm <= 32ULL;
        const bool proven_u32 = !was_sext &&
            (zext_from_u32 ||
             (was_zext && base_x != kNoVal && base_x < inst_count && insts[base_x].width <= 32u) ||
             (r_id != kNoVal && r_id < inst_count && insts[r_id].width <= 32u));
        if (proven_u32) {
          const uint64_t C = ceil_pow2_div(total_shift, magic);
          if (C >= 2ULL && verify_udiv32_direct(magic, total_shift, C)) {
            out->matched = 1u;
            out->is_signed = 0u;
            out->is_modulo = 0u;
            out->width = 32u;
            // A narrow ZEXT may mask bits of a wider source. Keep that
            // operand instead of recovering an unmasked u32 dividend.
            out->dividend = zext_from_u32 && insts[r_id].imm < 32ULL ? raw_var : base_x;
            out->divisor = C;
            return true;
          }
        }
      } else if (mul_subop == kMulSubopUmulh && !is_asr && total_shift <= 63u &&
                 raw_var < inst_count && insts[raw_var].width == 64u) {
        bool valid_umulh_shift = false;
        if (total_shift == 0u) {
          valid_umulh_shift =
              ins.op == OP_MUL &&
              ins.subop == kMulSubopUmulh &&
              ins.width == 64u;
        } else {
          const uint32_t umulh_id = resolve_copy(insts, inst_count, ins.src0);
          valid_umulh_shift =
              ins.op == OP_LSR &&
              ins.width == 64u &&
              umulh_id != kNoVal && umulh_id < inst_count &&
              insts[umulh_id].op == OP_MUL &&
              insts[umulh_id].subop == kMulSubopUmulh &&
              insts[umulh_id].width == 64u;
        }
        const uint64_t C = valid_umulh_shift ? ceil_pow2_div(64u + total_shift, magic) : 0ULL;
        if (valid_umulh_shift && C >= 2ULL && verify_udiv64_umulh(magic, total_shift, C)) {
          out->matched = 1u;
          out->is_signed = 0u;
          out->is_modulo = 0u;
          out->width = 64u;
          // Preserve ZEXT/SEXT when it changes the 64-bit value (e.g. (x & 0xff)/C
          // or (uint64_t)(int64_t)(int32_t)x / C).
          const uint32_t r_id = resolve_copy(insts, inst_count, raw_var);
          bool keep_raw = was_sext;
          if (!keep_raw && was_zext && r_id != kNoVal && r_id < inst_count &&
              insts[r_id].op == OP_ZEXT) {
            const uint8_t base_w =
                (base_x != kNoVal && base_x < inst_count && insts[base_x].width != 0u)
                    ? insts[base_x].width
                    : 64u;
            const uint64_t ext_w = insts[r_id].imm ? insts[r_id].imm : static_cast<uint64_t>(base_w);
            if (ext_w < 64ULL && base_w > ext_w) {
              keep_raw = true;
            }
          }
          out->dividend = keep_raw ? raw_var : base_x;
          out->divisor = C;
          return true;
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Case E: Signed power-of-2 division:
  //   OP_ASR(OP_ADD(x, OP_LSR(OP_ASR(x, w-1), w - k)), k)
  //   or OP_ASR(OP_SELECT(x < 0 ? x + (2^k - 1) : x), k)
  // ---------------------------------------------------------------------------
  // HEX-AUD-015: Require exact width matching across OP_ASR, OP_ADD, OP_LSR,
  // OP_SELECT, and FoldedCmp in Case E signed power-of-2 division matching.
  // Failing inputs: aud015_add32(-4LL) expected 0x3FFFFFFFULL (got -1LL);
  // aud015_cmp32(0x1FFFFFFFFLL) expected 0x80000000ULL (got 0x7FFFFFFFULL).
  // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 2 aud015_add32/cmp32).
  if (ins.op == OP_ASR && (ins.width == 32u || ins.width == 64u)) {
    uint64_t k = 0ULL;
    const uint8_t w = ins.width;
    if (get_const(insts, inst_count, ins.src1, &k) && k >= 1ULL && k < static_cast<uint64_t>(w - 1u)) {
      const uint32_t s0 = resolve_copy(insts, inst_count, ins.src0);
      if (s0 != kNoVal && s0 < inst_count && insts[s0].op == OP_ADD && insts[s0].width == w) {
        const uint32_t a0 = resolve_copy(insts, inst_count, insts[s0].src0);
        const uint32_t a1 = resolve_copy(insts, inst_count, insts[s0].src1);
        auto check_bias = [&](uint32_t x_cand, uint32_t bias_cand) -> bool {
          if (bias_cand == kNoVal || bias_cand >= inst_count) return false;
          const IrInst& b = insts[bias_cand];
          if (b.op != OP_LSR || b.width != w) return false;
          uint64_t rsh = 0ULL;
          if (!get_const(insts, inst_count, b.src1, &rsh) || rsh != (static_cast<uint64_t>(w) - k)) {
            return false;
          }
          uint32_t sv = kNoVal;
          bool is_asr_s = false;
          uint8_t sw = 0u;
          if (match_sign_shift(insts, inst_count, b.src0, &sv, &is_asr_s, &sw) &&
              is_asr_s && sw == w && sv == x_cand) {
            out->matched = 1u;
            out->is_signed = 1u;
            out->is_modulo = 0u;
            out->width = w;
            out->dividend = x_cand;
            out->divisor = 1ULL << k;
            return true;
          }
          return false;
        };
        if (check_bias(a0, a1) || check_bias(a1, a0)) return true;
      }
      if (s0 != kNoVal && s0 < inst_count && insts[s0].op == OP_SELECT && insts[s0].width == w) {
        const IrInst& sel = insts[s0];
        FoldedCmp fc{};
        if (fold_nzcv_comparison(insts, inst_count, sel.src0, sel.subop, &fc) &&
            fc.op == CMP_SLT && fc.width == w &&
            (fc.rhs_is_zero || is_const_val(insts, inst_count, fc.rhs, 0ULL, w))) {
          const uint32_t x_cand = fc.lhs;
          const uint32_t t_val = resolve_copy(insts, inst_count, sel.src1);
          const uint32_t f_val = resolve_copy(insts, inst_count, sel.src2);
          if (f_val == x_cand && t_val != kNoVal && t_val < inst_count &&
              insts[t_val].op == OP_ADD && insts[t_val].width == w) {
            const uint64_t bias = (1ULL << k) - 1ULL;
            const uint32_t ta0 = resolve_copy(insts, inst_count, insts[t_val].src0);
            const uint32_t ta1 = resolve_copy(insts, inst_count, insts[t_val].src1);
            if ((ta0 == x_cand && is_const_val(insts, inst_count, ta1, bias, w)) ||
                (ta1 == x_cand && is_const_val(insts, inst_count, ta0, bias, w))) {
              out->matched = 1u;
              out->is_signed = 1u;
              out->is_modulo = 0u;
              out->width = w;
              out->dividend = x_cand;
              out->divisor = 1ULL << k;
              return true;
            }
          }
        }
      }
    }
  }

  return false;
}

static bool try_simplify_ir_mba_indexed(
    IrInst* insts,
    uint32_t* io_inst_count,
    uint32_t inst_cap,
    uint32_t root_idx,
    uint32_t* out_new_root,
    const IrBlockIdRange* block_ids, const uint32_t* first, uint32_t entry_end) {
  if (!insts || !io_inst_count || root_idx >= *io_inst_count) return false;
  const IrInst& root = insts[root_idx];
  if (root.dead) return false;
  if (root.width != 32u && root.width != 64u) return false;
  if (root.op != OP_ADD && root.op != OP_SUB && root.op != OP_AND &&
      root.op != OP_OR && root.op != OP_XOR && root.op != OP_NEG && root.op != OP_NOT) {
    return false;
  }

  MbaExtractCtx ctx{};
  ctx.insts = insts;
  ctx.inst_count = *io_inst_count;
  ctx.width = root.width;

  const uint32_t mba_root = mba_extract_rec(ctx, root_idx, 0u);
  // Only invoke the 3-layer MBA prover on non-trivial sub-DAGs (>= 2 op nodes).
  if (ctx.failed || mba_root == kNoVal || ctx.op_nodes_extracted < 2u || ctx.var_count == 0u) {
    return false;
  }

  HexMbaNode out_nodes[kMbaMaxNodes];
  uint32_t out_root = 0u;
  HexMbaProofResult proof{};
  const HexStatus st = hex_mba_simplify(
      ctx.nodes, ctx.node_count, mba_root, out_nodes, kMbaMaxNodes, &out_root, &proof);
  if (st != HEX_OK || proof.committed != 1u || proof.out_node_count == 0u) {
    return false;
  }

  // Materialize the simplified AST into the IR array (rollback on capacity overflow).
  const uint32_t saved_count = *io_inst_count;
  uint32_t memo[kMbaMaxNodes];
  for (uint32_t i = 0u; i < kMbaMaxNodes; ++i) memo[i] = kNoVal;
  bool oom = false;
  const uint32_t new_id = mba_materialize_rec(
      out_nodes, proof.out_node_count, out_root,
      ctx.var_ir, ctx.var_count,
      root.width, root.block, root.pc,
      insts, io_inst_count, inst_cap, memo, oom);
  if (oom || new_id == kNoVal) {
    *io_inst_count = saved_count;
    return false;
  }

  // Rewrite root_idx in place without leaving newly materialized defs after root_idx
  // (preserves SSA topological order def_idx < use_idx and blk_ir_ids membership).
  if (new_id >= saved_count && new_id < *io_inst_count) {
    const uint32_t extra = new_id - saved_count;
    uint32_t remap[kMbaMaxNodes];
    uint32_t keep_end = saved_count;
    const IrInst replacement = insts[new_id];
    if (extra > 0u) {
      if (extra > kMbaMaxNodes) {
        *io_inst_count = saved_count;
        return false;
      }
      IrInst staged[kMbaMaxNodes];
      for (uint32_t j = 0u; j < extra; ++j) {
        staged[j] = insts[saved_count + j];
      }
      auto remap_earlier = [&](uint32_t ref, uint32_t limit) -> uint32_t {
        if (ref >= saved_count && ref < saved_count + limit) return remap[ref - saved_count];
        return ref;
      };
      // REG-LARGE-FUNCTION-LINEAR (test_ir_large_function_native): only ids of
      // the root's block (and of block 0 for constants) can match below.
      const uint32_t own_first = block_ids ? block_ids[root.block].first : (first ? first[root.block] : 0u);
      const uint32_t entry_first = block_ids ? block_ids[0].first : (first ? first[0] : 0u);
      if (block_ids) entry_end = block_ids[0].end < root_idx ? block_ids[0].end : root_idx;
      uint32_t next_dead_scan = own_first;
      auto next_dead_slot = [&](uint32_t min_after) -> uint32_t {
        if (next_dead_scan < min_after) next_dead_scan = min_after;
        while (next_dead_scan < root_idx) {
          const uint32_t s = next_dead_scan++;
          if (insts[s].dead && insts[s].block == root.block) return s;
        }
        return kNoVal;
      };
      for (uint32_t j = 0u; j < extra; ++j) {
        if (staged[j].op == OP_CONST) {
          auto first_const = [&](uint32_t from, uint32_t to) -> uint32_t {
            for (uint32_t s = from; s < to; ++s) {
              if (!insts[s].dead && insts[s].op == OP_CONST &&
                  insts[s].width == staged[j].width && insts[s].imm == staged[j].imm &&
                  (insts[s].block == root.block || insts[s].block == 0u)) return s;
            }
            return kNoVal;
          };
          // Search in ascending id order. Only the entry block can
          // supply a constant before the first id in the current block.
          uint32_t reused = first_const(entry_first, entry_end < own_first ? entry_end : own_first);
          if (reused == kNoVal) reused = first_const(own_first, root_idx);
          if (reused != kNoVal) {
            remap[j] = reused;
          } else {
            const uint32_t dead_s = next_dead_slot(0u);
            if (dead_s == kNoVal) {
              *io_inst_count = saved_count;
              return false;
            }
            remap[j] = dead_s;
          }
        } else {
          uint32_t min_after = 0u;
          const uint32_t ops[3] = {
              remap_earlier(staged[j].src0, j),
              remap_earlier(staged[j].src1, j),
              remap_earlier(staged[j].src2, j),
          };
          for (uint32_t k = 0u; k < 3u; ++k) {
            if (ops[k] < root_idx && insts[ops[k]].block == root.block && ops[k] + 1u > min_after) {
              min_after = ops[k] + 1u;
            }
          }
          const uint32_t dead_s = next_dead_slot(min_after);
          if (dead_s == kNoVal) {
            *io_inst_count = saved_count;
            return false;
          }
          remap[j] = dead_s;
        }
      }
      auto remap_ref = [&](uint32_t ref) -> uint32_t {
        if (ref >= saved_count && ref < new_id) return remap[ref - saved_count];
        return ref;
      };
      for (uint32_t j = 0u; j < extra; ++j) {
        const uint32_t dst_slot = remap[j];
        if (dst_slot < root_idx && !insts[dst_slot].dead) {
          continue;  // Reused existing live OP_CONST.
        }
        IrInst moved = staged[j];
        moved.src0 = remap_ref(moved.src0);
        moved.src1 = remap_ref(moved.src1);
        moved.src2 = remap_ref(moved.src2);
        moved.dead = 0u;
        insts[dst_slot] = moved;
      }
    }
    auto remap_ref = [&](uint32_t ref) -> uint32_t {
      if (extra > 0u && ref >= saved_count && ref < new_id) return remap[ref - saved_count];
      return ref;
    };
    insts[root_idx].op = replacement.op;
    insts[root_idx].subop = replacement.subop;
    insts[root_idx].src0 = remap_ref(replacement.src0);
    insts[root_idx].src1 = remap_ref(replacement.src1);
    insts[root_idx].src2 = remap_ref(replacement.src2);
    insts[root_idx].imm = replacement.imm;
    *io_inst_count = keep_end;
    if (out_new_root) *out_new_root = root_idx;
  } else {
    *io_inst_count = saved_count;
    rewrite_to_identity(insts, saved_count, insts[root_idx], new_id);
    if (out_new_root) *out_new_root = (insts[root_idx].op == OP_ZEXT) ? root_idx : new_id;
  }
  return true;
}

bool try_simplify_ir_mba(
    IrInst* insts, uint32_t* io_inst_count, uint32_t inst_cap,
    uint32_t root_idx, uint32_t* out_new_root, const IrBlockIdRange* block_ids) {
  return try_simplify_ir_mba_indexed(insts, io_inst_count, inst_cap, root_idx, out_new_root,
      block_ids, nullptr, 0u);
}

void simplify_ir_expressions(
    IrInst* insts,
    uint32_t* io_inst_count,
    uint32_t inst_cap,
    BlockTerm* block_terms,
    uint32_t block_count,
    const ExprSimplifyConfig* config,
    ExprSimplifyOutputs* outputs,
    ExprSimplifyStats* out_stats) {
  ExprSimplifyStats stats{};
  if (!insts || !io_inst_count) {
    if (out_stats) *out_stats = stats;
    return;
  }

  const ExprSimplifyConfig cfg = config ? *config : ExprSimplifyConfig{};
  const uint32_t max_iters = (cfg.max_iterations == 0u) ? 1u : (cfg.max_iterations > 16u ? 16u : cfg.max_iterations);

  // Per-pass O(1) constant cache & lazy 2-bit use-count table (zero heap alloc).
  constexpr uint32_t kConstCacheCap = 512u;
  constexpr uint32_t kConstCacheMask = kConstCacheCap - 1u;
  struct ConstCacheEntry {
    uint64_t imm;
    uint32_t idx;
    uint32_t block;
    uint8_t width;
    uint8_t valid;
  };
  ConstCacheEntry const_cache[kConstCacheCap];

  constexpr uint32_t kMaxUseTrackInsts = 32768u;
  uint32_t use_bits[kMaxUseTrackInsts / 16u];

  auto const_hash = [](uint32_t block, uint8_t width, uint64_t imm) -> uint32_t {
    uint64_t h = imm ^ (static_cast<uint64_t>(block) * 0x9E3779B97F4A7C15ULL) ^
                 (static_cast<uint64_t>(width) * 0xBF58476D1CE4E5B9ULL);
    h ^= (h >> 30u);
    h *= 0xBF58476D1CE4E5B9ULL;
    h ^= (h >> 27u);
    return static_cast<uint32_t>(h) & kConstCacheMask;
  };

  auto cache_put_const = [&](uint32_t idx) {
    const IrInst& ci = insts[idx];
    if (ci.dead || ci.op != OP_CONST) return;
    const uint32_t slot = const_hash(ci.block, ci.width, ci.imm);
    for (uint32_t probe = 0u; probe < 8u; ++probe) {
      ConstCacheEntry& e = const_cache[(slot + probe) & kConstCacheMask];
      if (!e.valid || (e.block == ci.block && e.width == ci.width && e.imm == ci.imm)) {
        e.imm = ci.imm;
        e.idx = idx;
        e.block = ci.block;
        e.width = ci.width;
        e.valid = 1u;
        return;
      }
    }
    ConstCacheEntry& e = const_cache[slot];
    e.imm = ci.imm;
    e.idx = idx;
    e.block = ci.block;
    e.width = ci.width;
    e.valid = 1u;
  };

  auto cache_find_const = [&](uint32_t blk, uint8_t width, uint64_t imm, uint32_t before_idx) -> uint32_t {
    auto probe_block = [&](uint32_t b) -> uint32_t {
      const uint32_t slot = const_hash(b, width, imm);
      for (uint32_t probe = 0u; probe < 8u; ++probe) {
        const ConstCacheEntry& e = const_cache[(slot + probe) & kConstCacheMask];
        if (!e.valid) return kNoVal;
        if (e.block == b && e.width == width && e.imm == imm && e.idx < before_idx) {
          const IrInst& ci = insts[e.idx];
          if (!ci.dead && ci.op == OP_CONST && ci.block == b && ci.width == width && ci.imm == imm) {
            return e.idx;
          }
        }
      }
      return kNoVal;
    };
    const uint32_t hit = probe_block(blk);
    if (hit != kNoVal) return hit;
    if (blk != 0u) return probe_block(0u);
    return kNoVal;
  };

  // REG-MBA-BLOCK-SCRATCH (test_ir_expr_naming_native): 32769 instructions
  // and three blocks used 24 bytes of arena despite the unused buffer.
  // Smaller functions repeatedly searched the entire instruction prefix.
  // Store first ids at the far end of the use-count buffer. Above the
  // use-count limit the whole buffer is free. Keep the arena fallback
  // only for large functions that previously allocated their ranges.
  constexpr uint32_t kUseWords = kMaxUseTrackInsts / 16u;
  uint32_t* arena_first = nullptr;
  if (cfg.enable_mba && *io_inst_count > kMaxUseTrackInsts && block_count > kUseWords &&
      outputs && outputs->sparse_arena) {
    arena_first = outputs->sparse_arena->alloc<uint32_t>(block_count);
  }

  // 1. Fixed-point algebraic, constant-folding, MBA, and magic-division passes.
  for (uint32_t iter = 0u; iter < max_iters; ++iter) {
    bool changed = false;
    const uint32_t n = *io_inst_count;
    for (uint32_t k = 0u; k < kConstCacheCap; ++k) const_cache[k].valid = 0u;
    const uint32_t use_words = n <= kMaxUseTrackInsts ? (n + 15u) / 16u : 0u;
    uint32_t* first = arena_first;
    // Use counts are lazy. A table that overlaps them is valid until
    // their first initialization, then the rest of this pass uses a scan.
    const bool overlaps = block_count > kUseWords - use_words;
    if (cfg.enable_mba && block_count > 1u && block_count <= kUseWords)
      first = use_bits + (kUseWords - block_count);
    if (first) {
      for (uint32_t b = 0u; b < block_count; ++b) first[b] = kNoVal;
    }
    uint32_t entry_end = 0u;

    // Monotonic dead-slot cursor for the active block (amortized O(N) total).
    uint32_t cur_dead_blk = kNoVal;
    uint32_t cur_dead_scan = 0u;
    uint32_t cur_dead_hint = kNoVal;

    // Lazy 2-bit use-count state (computed at most once per pass if needed).
    bool use_bits_ready = false;
    bool has_phi = false;
    // A disabled use table has no initialized words. A later copy
    // rewrite may still call inc_use after seeing use_bits_ready.
    auto inc_use = [&](uint32_t id) {
      if (n > kMaxUseTrackInsts || id >= n) return;
      const uint32_t word = id >> 4u;
      const uint32_t shift = (id & 15u) << 1u;
      const uint32_t cur = (use_bits[word] >> shift) & 3u;
      if (cur < 3u) {
        use_bits[word] = (use_bits[word] & ~(3u << shift)) | ((cur + 1u) << shift);
      }
    };
    auto get_use = [&](uint32_t id) -> uint32_t {
      if (n > kMaxUseTrackInsts || id >= n) return 3u;
      return (use_bits[id >> 4u] >> ((id & 15u) << 1u)) & 3u;
    };
    auto ensure_use_bits = [&]() {
      if (use_bits_ready) return;
      use_bits_ready = true;
      if (n > kMaxUseTrackInsts) {
        has_phi = true;
        return;
      }
      if (overlaps) first = nullptr;
      for (uint32_t w_i = 0u; w_i < use_words; ++w_i) use_bits[w_i] = 0u;
      for (uint32_t k = 0u; k < n; ++k) {
        const IrInst& u = insts[k];
        if (u.dead) continue;
        if (u.op == OP_PHI) has_phi = true;
        inc_use(u.src0);
        inc_use(u.src1);
        inc_use(u.src2);
      }
      if (block_terms && block_count > 0u) {
        for (uint32_t b = 0u; b < block_count; ++b) {
          inc_use(block_terms[b].val);
        }
      }
    };

    for (uint32_t i = 0u; i < n; ++i) {
      IrInst& ins = insts[i];
      // Rewrites preserve the block of every slot. Include dead slots,
      // and invalidate the bounds if the caller supplied a bad block id.
      if (first) {
        if (ins.block >= block_count) {
          first = nullptr;
        } else {
          if (first[ins.block] == kNoVal) first[ins.block] = i;
          if (ins.block == 0u) entry_end = i + 1u;
        }
      }
      if (ins.dead) {
        if (cur_dead_blk != ins.block) {
          cur_dead_blk = ins.block;
          cur_dead_scan = i;
          cur_dead_hint = i;
        } else if (cur_dead_hint == kNoVal) {
          cur_dead_hint = i;
        }
        continue;
      }
      if (ins.op == OP_CONST) {
        cache_put_const(i);
      }

      // Resolve copy chains in operands directly.
      if (ins.src0 != kNoVal && ins.src0 < *io_inst_count && insts[ins.src0].op == OP_COPY) {
        const uint32_t r = resolve_copy(insts, *io_inst_count, ins.src0);
        if (r != kNoVal && r != ins.src0) {
          ins.src0 = r;
          if (use_bits_ready) inc_use(r);
          changed = true;
        }
      }
      if (ins.src1 != kNoVal && ins.src1 < *io_inst_count && insts[ins.src1].op == OP_COPY) {
        const uint32_t r = resolve_copy(insts, *io_inst_count, ins.src1);
        if (r != kNoVal && r != ins.src1) {
          ins.src1 = r;
          if (use_bits_ready) inc_use(r);
          changed = true;
        }
      }
      if (ins.src2 != kNoVal && ins.src2 < *io_inst_count && insts[ins.src2].op == OP_COPY) {
        const uint32_t r = resolve_copy(insts, *io_inst_count, ins.src2);
        if (r != kNoVal && r != ins.src2) {
          ins.src2 = r;
          if (use_bits_ready) inc_use(r);
          changed = true;
        }
      }

      if (cfg.enable_algebraic) {
        const uint8_t w = (ins.width == 32u || ins.width == 16u || ins.width == 8u) ? ins.width : 64u;
        uint64_t c0 = 0ULL;
        uint64_t c1 = 0ULL;
        const bool k0 = (ins.src0 != kNoVal) && get_const(insts, *io_inst_count, ins.src0, &c0);
        const bool k1 = (ins.src1 != kNoVal) && get_const(insts, *io_inst_count, ins.src1, &c1);

        // Binary constant folding
        if (k0 && k1 &&
            (ins.op == OP_ADD || ins.op == OP_SUB || ins.op == OP_MUL ||
             ins.op == OP_AND || ins.op == OP_OR || ins.op == OP_XOR ||
             ins.op == OP_SHL || ins.op == OP_LSR || ins.op == OP_ASR)) {
          const uint64_t a = mask_width(c0, w);
          const uint64_t b = mask_width(c1, w);
          const uint32_t sh = static_cast<uint32_t>(b & static_cast<uint64_t>(w - 1u));
          uint64_t res = 0ULL;
          bool folded = true;
          switch (ins.op) {
            case OP_ADD: res = mask_width(a + b, w); break;
            case OP_SUB: res = mask_width(a - b, w); break;
            case OP_MUL:
              if (ins.subop == kMulSubopNormal) res = mask_width(a * b, w);
              else if (w != ins.width) folded = false;
              else if (w < 64u && (ins.subop == kMulSubopUmulh || ins.subop == kMulSubopSmulh))
                res = narrow_mulh(a, b, w, ins.subop == kMulSubopSmulh);
              else if (ins.subop == kMulSubopUmulh) res = mul64_hi_u(a, b);
              else if (ins.subop == kMulSubopSmulh) res = static_cast<uint64_t>(mul64_hi_s(static_cast<int64_t>(a), static_cast<int64_t>(b)));
              else folded = false;
              break;
            case OP_AND: res = mask_width(a & b, w); break;
            case OP_OR:  res = mask_width(a | b, w); break;
            case OP_XOR: res = mask_width(a ^ b, w); break;
            case OP_SHL: res = mask_width(a << sh, w); break;
            case OP_LSR: res = mask_width(a >> sh, w); break;
            case OP_ASR: res = mask_width(static_cast<uint64_t>(sext_width(a, w) >> sh), w); break;
            default: folded = false; break;
          }
          if (folded) {
            ins.op = OP_CONST;
            ins.subop = 0u;
            ins.src0 = kNoVal;
            ins.src1 = kNoVal;
            ins.imm = res;
            cache_put_const(i);
            stats.const_folds++;
            changed = true;
            continue;
          }
        }

        // Unary constant folding & double-negation/not cancellation
        if (ins.op == OP_NEG || ins.op == OP_NOT) {
          if (k0) {
            ins.imm = (ins.op == OP_NEG) ? mask_width(0ULL - c0, w) : mask_width(~c0, w);
            ins.op = OP_CONST;
            ins.src0 = kNoVal;
            stats.const_folds++;
            changed = true;
            continue;
          }
          if (ins.src0 != kNoVal && ins.src0 < *io_inst_count && insts[ins.src0].op == ins.op &&
              insts[ins.src0].width == w && insts[ins.src0].src0 != kNoVal) {
            rewrite_to_identity(insts, *io_inst_count, ins, insts[ins.src0].src0);
            stats.algebraic_folds++;
            changed = true;
            continue;
          }
        }

        if (const uint32_t input = masked_input_plan(insts, i); input != kNoVal) {
          if (k0) ins.src1 = input;
          else ins.src0 = input;
          if (use_bits_ready) inc_use(input);
          stats.algebraic_folds++;
          changed = true;
          continue;
        }

        // Standard algebraic identities (preserve narrow zero-extension if source is wider than w)
        const uint32_t s0 = ins.src0;
        const uint32_t s1 = ins.src1;
        auto fold_to_operand = [&](uint32_t keep) {
          rewrite_to_identity(insts, *io_inst_count, ins, keep);
          stats.algebraic_folds++;
          changed = true;
        };
        if (ins.op == OP_ADD) {
          if (k1 && mask_width(c1, w) == 0ULL) { fold_to_operand(s0); continue; }
          if (k0 && mask_width(c0, w) == 0ULL) { fold_to_operand(s1); continue; }
        } else if (ins.op == OP_SUB) {
          if (k1 && mask_width(c1, w) == 0ULL) { fold_to_operand(s0); continue; }
          if (s0 == s1 && s0 != kNoVal) {
            ins.op = OP_CONST; ins.src0 = kNoVal; ins.src1 = kNoVal; ins.imm = 0ULL;
            stats.algebraic_folds++; changed = true; continue;
          }
        } else if (ins.op == OP_MUL && ins.subop == kMulSubopNormal) {
          if ((k1 && mask_width(c1, w) == 0ULL) || (k0 && mask_width(c0, w) == 0ULL)) {
            ins.op = OP_CONST; ins.src0 = kNoVal; ins.src1 = kNoVal; ins.imm = 0ULL;
            stats.algebraic_folds++; changed = true; continue;
          }
          if (k1 && mask_width(c1, w) == 1ULL) { fold_to_operand(s0); continue; }
          if (k0 && mask_width(c0, w) == 1ULL) { fold_to_operand(s1); continue; }
        } else if (ins.op == OP_XOR) {
          if (k1 && mask_width(c1, w) == 0ULL) { fold_to_operand(s0); continue; }
          if (k0 && mask_width(c0, w) == 0ULL) { fold_to_operand(s1); continue; }
          if (s0 == s1 && s0 != kNoVal) {
            ins.op = OP_CONST; ins.src0 = kNoVal; ins.src1 = kNoVal; ins.imm = 0ULL;
            stats.algebraic_folds++; changed = true; continue;
          }
        } else if (ins.op == OP_AND) {
          if ((k1 && mask_width(c1, w) == 0ULL) || (k0 && mask_width(c0, w) == 0ULL)) {
            ins.op = OP_CONST; ins.src0 = kNoVal; ins.src1 = kNoVal; ins.imm = 0ULL;
            stats.algebraic_folds++; changed = true; continue;
          }
          if (s0 == s1 && s0 != kNoVal) { fold_to_operand(s0); continue; }
        } else if (ins.op == OP_OR) {
          if (k1 && mask_width(c1, w) == 0ULL) { fold_to_operand(s0); continue; }
          if (k0 && mask_width(c0, w) == 0ULL) { fold_to_operand(s1); continue; }
          if (s0 == s1 && s0 != kNoVal) { fold_to_operand(s0); continue; }
        } else if (ins.op == OP_ASR && k1 && (w == 32u || w == 64u) && ins.reg_class == REG_CLASS_GP) {
          // Z3-proved sign-extension idiom (tools/validation/cast-expr-simplify-proof.py):
          // ASR(SHL(x, w - sb), w - sb) == OP_SEXT(x, sb) for w in {32, 64},
          // sb in {8, 16} (or sb == 32 when w == 64), matching ARM64 SBFIZ/LSL+ASR pairs.
          const uint32_t sh = static_cast<uint32_t>(mask_width(c1, w) & (w == 32u ? 31u : 63u));
          const uint32_t sb = (sh > 0u && sh < w) ? (w - sh) : 0u;
          const bool valid_sb = (sb == 8u || sb == 16u || (w == 64u && sb == 32u));
          if (valid_sb && s0 != kNoVal && s0 < *io_inst_count) {
            const uint32_t shl_id = resolve_copy(insts, *io_inst_count, s0);
            if (shl_id != kNoVal && shl_id < *io_inst_count &&
                insts[shl_id].op == OP_SHL && insts[shl_id].width == w &&
                insts[shl_id].reg_class == REG_CLASS_GP &&
                insts[shl_id].src0 != kNoVal) {
              uint64_t shl_c = 0ULL;
              if (get_const(insts, *io_inst_count, insts[shl_id].src1, &shl_c)) {
                const uint32_t shl_amt =
                    static_cast<uint32_t>(mask_width(shl_c, w) & (w == 32u ? 31u : 63u));
                if (shl_amt == sh) {
                  ins.op = OP_SEXT;
                  ins.subop = 0u;
                  ins.src0 = insts[shl_id].src0;
                  ins.src1 = kNoVal;
                  ins.imm = static_cast<uint64_t>(sb);
                  stats.algebraic_folds++;
                  changed = true;
                  continue;
                }
              }
            }
          }
        }
      }

      // Magic-constant division recovery (rewrite quotient in-place to OP_UDIV/OP_SDIV).
      if (cfg.enable_magic_div) {
        MagicDivMatch md;
        __builtin_memset(&md, 0, sizeof(md));
        md.dividend = kNoVal;
        md.quotient_inst = kNoVal;
        if (match_magic_div_mod(insts, *io_inst_count, i, &md) && md.matched && !md.is_modulo) {
          // Place divisor constant strictly at an index < i to preserve SSA
          // topological order (def_idx < use_idx) and blk_ir_ids membership in O(1) amortized.
          uint32_t c_id = cache_find_const(ins.block, md.width, md.divisor, i);
          if (c_id != kNoVal) {
            if (use_bits_ready && c_id < kMaxUseTrackInsts) {
              // Mark reused constant as multi-use so subsequent magic-divs cannot overwrite it.
              inc_use(c_id);
              inc_use(c_id);
            }
          } else {
            // 1) Reuse a dead slot < i in the same block (amortized O(1) cursor).
            if (cur_dead_blk == ins.block && cur_dead_hint < i &&
                insts[cur_dead_hint].dead && insts[cur_dead_hint].block == ins.block) {
              c_id = cur_dead_hint;
              cur_dead_hint = kNoVal;
              if (cur_dead_scan <= c_id) cur_dead_scan = c_id + 1u;
            } else if (cur_dead_blk == ins.block) {
              while (cur_dead_scan < i) {
                const uint32_t s = cur_dead_scan++;
                if (insts[s].dead && insts[s].block == ins.block) {
                  c_id = s;
                  break;
                }
              }
            }
            // 2) If no dead slot exists, safely reuse a single-use operand of `ins`
            //    (e.g. the now-dead OP_MUL or shift OP_CONST strictly < i in ins.block)
            //    when no OP_PHI can hold hidden external references.
            if (c_id == kNoVal) {
              ensure_use_bits();
              if (!has_phi) {
                const uint32_t cands[2] = {ins.src0, ins.src1};
                for (uint32_t ci_idx = 0u; ci_idx < 2u; ++ci_idx) {
                  const uint32_t cand = cands[ci_idx];
                  if (cand != kNoVal && cand < i && cand != md.dividend &&
                      !insts[cand].dead && insts[cand].block == ins.block &&
                      get_use(cand) == 1u) {
                    c_id = cand;
                    break;
                  }
                }
              }
            }
            if (c_id != kNoVal) {
              IrInst c_ins = make_blank_inst(OP_CONST, md.width, ins.block, ins.pc);
              c_ins.imm = md.divisor;
              insts[c_id] = c_ins;
              cache_put_const(c_id);
              if (use_bits_ready && c_id < kMaxUseTrackInsts) {
                // Mark as multi-use so subsequent magic-divs do not overwrite this shared constant.
                inc_use(c_id);
                inc_use(c_id);
              }
            }
          }
          if (c_id != kNoVal) {
            ins.op = md.is_signed ? OP_SDIV : OP_UDIV;
            ins.width = md.width;
            ins.subop = 0u;
            ins.src0 = md.dividend;
            ins.src1 = c_id;
            ins.src2 = kNoVal;
            ins.is_signed_hint = md.is_signed;
            if (outputs && outputs->magic_divs && i < outputs->magic_div_cap) {
              outputs->magic_divs[i] = md;
            } else if (outputs && outputs->magic_divs_sparse && outputs->sparse_arena) {
              if (!outputs->magic_divs_sparse->set(*outputs->sparse_arena, i, md, &outputs->sparse_oom)) {}
            }
            stats.magic_div_recoveries++;
            changed = true;
            continue;
          }
        }
      }

      // MBA algebraic simplification via mba_simplifier.cpp
      if (cfg.enable_mba) {
        uint32_t new_root = kNoVal;
        if (try_simplify_ir_mba_indexed(insts, io_inst_count, inst_cap, i, &new_root,
                                        nullptr, first, entry_end)) {
          // MBA rewrite may reuse existing OP_CONST slots or dead slots; refresh use_bits if needed.
          use_bits_ready = false;
          stats.mba_simplifications++;
          changed = true;
          continue;
        }
      }
    }

    if (!changed) break;
  }

  // 2. Final pass: record modulo matches, NZCV comparisons, and pointer accesses.
  const uint32_t total = *io_inst_count;
  for (uint32_t i = 0u; i < total; ++i) {
    IrInst& ins = insts[i];
    if (ins.dead) continue;

    if (cfg.enable_magic_div && ins.op == OP_SUB) {
      MagicDivMatch md{};
      if (match_magic_div_mod(insts, total, i, &md) && md.matched && md.is_modulo) {
        if (outputs && outputs->magic_divs && i < outputs->magic_div_cap) {
          outputs->magic_divs[i] = md;
        } else if (outputs && outputs->magic_divs_sparse && outputs->sparse_arena) {
          if (!outputs->magic_divs_sparse->set(*outputs->sparse_arena, i, md, &outputs->sparse_oom)) {}
        }
        stats.magic_mod_recoveries++;
      }
    }

    if (cfg.enable_nzcv_fold && (ins.op == OP_SELECT || ins.op == OP_FP_SELECT)) {
      FoldedCmp fc{};
      if (fold_nzcv_comparison(insts, total, ins.src0, ins.subop, &fc)) {
        if (outputs && outputs->select_cmps && i < outputs->select_cmp_cap) {
          outputs->select_cmps[i] = fc;
        } else if (outputs && outputs->select_cmps_sparse && outputs->sparse_arena) {
          if (!outputs->select_cmps_sparse->set(*outputs->sparse_arena, i, fc, &outputs->sparse_oom)) {}
        }
        if (fc.is_const) {
          // HEX-AUD-010: Constant-folded select -> identity of taken arm,
          // preserving 32-bit GP zero-extension (aud010_csel_al).
          const uint32_t arm = fc.const_val ? ins.src1 : ins.src2;
          // PR #10194 IR-003. FCSEL S0,S1,S2,AL on 64-bit inputs must
          // read the S lane through the FP move path. OP_ZEXT converts
          // the number to an integer (test_ir_expr_naming_native.cpp).
          if (ins.op == OP_FP_SELECT) {
            ins.op = OP_FP_MOV;
            ins.subop = FP_MOV_REG;
            ins.src0 = arm;
            ins.src1 = ins.src2 = kNoVal;
          } else {
            rewrite_to_identity(insts, total, ins, arm);
          }
        }
        stats.nzcv_folds++;
      }
    }

    if (cfg.enable_ptr_analysis &&
        (ins.op == OP_MEM_LOAD || ins.op == OP_MEM_STORE || ins.op == OP_LOAD)) {
      PtrAccessInfo pai;
      __builtin_memset(&pai, 0, sizeof(pai));
      pai.base_val = kNoVal;
      pai.index_val = kNoVal;
      if (analyze_pointer_expr(insts, total, ins.src0, ins.mem_bytes, &pai)) {
        if (outputs && outputs->ptr_accesses && i < outputs->ptr_access_cap) {
          outputs->ptr_accesses[i] = pai;
        } else if (outputs && outputs->ptr_accesses_sparse && outputs->sparse_arena) {
          if (!outputs->ptr_accesses_sparse->set(*outputs->sparse_arena, i, pai, &outputs->sparse_oom)) {}
        }
        if (pai.kind == PTR_EXPR_ARRAY_INDEX || pai.kind == PTR_EXPR_ARRAY_STRUCT_FIELD) {
          stats.ptr_array_matches++;
        } else if (pai.kind == PTR_EXPR_STRUCT_FIELD) {
          stats.ptr_field_matches++;
        }
      }
    }
  }

  if (cfg.enable_nzcv_fold && block_terms && block_count > 0u) {
    for (uint32_t b = 0u; b < block_count; ++b) {
      BlockTerm& tm = block_terms[b];
      if (tm.op != TERM_COND_FLAG) continue;
      FoldedCmp fc{};
      if (fold_nzcv_comparison(insts, total, tm.val, tm.cond, &fc)) {
        if (outputs && outputs->block_cmps && b < outputs->block_cmp_cap) {
          outputs->block_cmps[b] = fc;
        }
        if (fc.is_const) {
          if (outputs && outputs->pruned_conditional_targets &&
              b < outputs->pruned_conditional_cap) {
            const int32_t dropped = fc.const_val ? tm.succ_false : tm.succ_true;
            const int32_t kept = fc.const_val ? tm.succ_true : tm.succ_false;
            if (dropped != kept && dropped >= 0 &&
                static_cast<uint32_t>(dropped) < block_count) {
              outputs->pruned_conditional_targets[b] = dropped;
            }
          }
          tm.op = TERM_BR;
          tm.succ_true = fc.const_val ? tm.succ_true : tm.succ_false;
          tm.succ_false = -1;
        }
        stats.nzcv_folds++;
      }
    }
  }

  if (out_stats) *out_stats = stats;
}

}  // namespace hex::decompiler::ir
