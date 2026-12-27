#include "arm64_softfloat.hpp"

#include <limits.h>

namespace hex::arm64_sf {
namespace {

inline void raise_flag(uint32_t* fpsr, uint32_t mask) {
  if (fpsr != nullptr) *fpsr |= mask;
}

inline uint32_t get_rmode(uint32_t fpcr) {
  return (fpcr >> kFpcrRModeShift) & 3u;
}

inline bool is_dn(uint32_t fpcr) {
  return (fpcr & kFpcrDn) != 0u;
}

inline uint32_t clz64(uint64_t v) {
  if (v == 0ULL) return 64u;
  uint32_t n = 0u;
  if ((v & 0xFFFFFFFF00000000ULL) == 0ULL) { n += 32u; v <<= 32u; }
  if ((v & 0xFFFF000000000000ULL) == 0ULL) { n += 16u; v <<= 16u; }
  if ((v & 0xFF00000000000000ULL) == 0ULL) { n += 8u;  v <<= 8u;  }
  if ((v & 0xF000000000000000ULL) == 0ULL) { n += 4u;  v <<= 4u;  }
  if ((v & 0xC000000000000000ULL) == 0ULL) { n += 2u;  v <<= 2u;  }
  if ((v & 0x8000000000000000ULL) == 0ULL) { n += 1u; }
  return n;
}

inline uint64_t shr64_sticky(uint64_t v, uint32_t shift) {
  if (shift == 0u) return v;
  if (shift >= 64u) return (v != 0ULL) ? 1ULL : 0ULL;
  const uint64_t mask = (1ULL << shift) - 1ULL;
  return (v >> shift) | ((v & mask) != 0ULL ? 1ULL : 0ULL);
}

// Pure 128-bit unsigned integer (no __uint128_t div/mod imports on wasm32).
struct U128 {
  uint64_t hi;
  uint64_t lo;
};

inline bool u128_is_zero(U128 a) {
  return a.hi == 0ULL && a.lo == 0ULL;
}

inline int u128_cmp(U128 a, U128 b) {
  if (a.hi != b.hi) return (a.hi < b.hi) ? -1 : 1;
  if (a.lo != b.lo) return (a.lo < b.lo) ? -1 : 1;
  return 0;
}

inline U128 u128_add(U128 a, U128 b) {
  const uint64_t lo = a.lo + b.lo;
  const uint64_t carry = (lo < a.lo) ? 1ULL : 0ULL;
  return {a.hi + b.hi + carry, lo};
}

inline U128 u128_sub(U128 a, U128 b) {
  const uint64_t borrow = (a.lo < b.lo) ? 1ULL : 0ULL;
  return {a.hi - b.hi - borrow, a.lo - b.lo};
}

inline U128 u128_shl(U128 a, uint32_t shift) {
  if (shift == 0u) return a;
  if (shift >= 128u) return {0ULL, 0ULL};
  if (shift >= 64u) return {a.lo << (shift - 64u), 0ULL};
  return {(a.hi << shift) | (a.lo >> (64u - shift)), a.lo << shift};
}

inline U128 u128_shr_sticky(U128 a, uint32_t shift) {
  if (shift == 0u) return a;
  if (shift >= 128u) return {0ULL, u128_is_zero(a) ? 0ULL : 1ULL};
  if (shift >= 64u) {
    const uint32_t s = shift - 64u;
    const uint64_t dropped = (s == 0u) ? 0ULL : (a.hi & ((1ULL << s) - 1ULL));
    const uint64_t sticky = (a.lo != 0ULL || dropped != 0ULL) ? 1ULL : 0ULL;
    return {0ULL, (a.hi >> s) | sticky};
  }
  const uint64_t mask = (1ULL << shift) - 1ULL;
  const uint64_t sticky = ((a.lo & mask) != 0ULL) ? 1ULL : 0ULL;
  const uint64_t lo = (a.lo >> shift) | (a.hi << (64u - shift)) | sticky;
  const uint64_t hi = a.hi >> shift;
  return {hi, lo};
}

inline uint32_t u128_clz(U128 a) {
  if (a.hi != 0ULL) return clz64(a.hi);
  return 64u + clz64(a.lo);
}

inline U128 mul64x64(uint64_t a, uint64_t b) {
  const uint64_t a0 = a & 0xFFFFFFFFULL;
  const uint64_t a1 = a >> 32u;
  const uint64_t b0 = b & 0xFFFFFFFFULL;
  const uint64_t b1 = b >> 32u;

  const uint64_t p00 = a0 * b0;
  const uint64_t p01 = a0 * b1;
  const uint64_t p10 = a1 * b0;
  const uint64_t p11 = a1 * b1;

  const uint64_t mid = (p00 >> 32u) + (p01 & 0xFFFFFFFFULL) + (p10 & 0xFFFFFFFFULL);
  const uint64_t lo = (p00 & 0xFFFFFFFFULL) | (mid << 32u);
  const uint64_t hi = p11 + (p01 >> 32u) + (p10 >> 32u) + (mid >> 32u);
  return {hi, lo};
}

// Exact integer square root of a 128-bit unsigned value n < 2^128.
// Returns floor(sqrt(n)) and sets has_rem = (n != q*q).
inline uint64_t isqrt_u128(U128 n, bool& has_rem) {
  U128 rem = {0ULL, 0ULL};
  uint64_t root = 0ULL;
  for (int32_t i = 63; i >= 0; --i) {
    // Shift top 2 bits of n into rem.
    const uint32_t bit_pos = static_cast<uint32_t>(i) * 2u;
    uint64_t pair = 0ULL;
    if (bit_pos >= 64u) {
      pair = (n.hi >> (bit_pos - 64u)) & 3ULL;
    } else {
      pair = (n.lo >> bit_pos) & 3ULL;
    }
    rem = u128_shl(rem, 2u);
    rem.lo |= pair;

    // Candidate = (root << 2) | 1
    const U128 cand = u128_add(u128_shl({0ULL, root}, 2u), {0ULL, 1ULL});
    root <<= 1u;
    if (u128_cmp(rem, cand) >= 0) {
      rem = u128_sub(rem, cand);
      root |= 1ULL;
    }
  }
  has_rem = !u128_is_zero(rem);
  return root;
}

// Format traits for binary16, binary32, binary64.
struct F16 {
  using Bits = uint16_t;
  static constexpr uint32_t kTotalBits  = 16u;
  static constexpr uint32_t kFracBits   = 10u;
  static constexpr int32_t  kBias       = 15;
  static constexpr uint32_t kMaxExp     = 31u;
  static constexpr uint64_t kFracMask   = (1ULL << kFracBits) - 1ULL;
  static constexpr uint64_t kImplicit   = 1ULL << kFracBits;
  static constexpr uint64_t kQNanBit    = 1ULL << (kFracBits - 1u);
  static constexpr Bits     kDefaultNan = kDefaultNan16;
  static constexpr uint32_t kFzMask     = kFpcrFz16;
};

struct F32 {
  using Bits = uint32_t;
  static constexpr uint32_t kTotalBits  = 32u;
  static constexpr uint32_t kFracBits   = 23u;
  static constexpr int32_t  kBias       = 127;
  static constexpr uint32_t kMaxExp     = 255u;
  static constexpr uint64_t kFracMask   = (1ULL << kFracBits) - 1ULL;
  static constexpr uint64_t kImplicit   = 1ULL << kFracBits;
  static constexpr uint64_t kQNanBit    = 1ULL << (kFracBits - 1u);
  static constexpr Bits     kDefaultNan = kDefaultNan32;
  static constexpr uint32_t kFzMask     = kFpcrFz;
};

struct F64 {
  using Bits = uint64_t;
  static constexpr uint32_t kTotalBits  = 64u;
  static constexpr uint32_t kFracBits   = 52u;
  static constexpr int32_t  kBias       = 1023;
  static constexpr uint32_t kMaxExp     = 2047u;
  static constexpr uint64_t kFracMask   = (1ULL << kFracBits) - 1ULL;
  static constexpr uint64_t kImplicit   = 1ULL << kFracBits;
  static constexpr uint64_t kQNanBit    = 1ULL << (kFracBits - 1u);
  static constexpr Bits     kDefaultNan = kDefaultNan64;
  static constexpr uint32_t kFzMask     = kFpcrFz;
};

template <typename Fmt>
inline bool fp_sign(typename Fmt::Bits v) {
  return ((static_cast<uint64_t>(v) >> (Fmt::kTotalBits - 1u)) & 1ULL) != 0ULL;
}

template <typename Fmt>
inline uint32_t fp_exp(typename Fmt::Bits v) {
  return static_cast<uint32_t>((static_cast<uint64_t>(v) >> Fmt::kFracBits) & Fmt::kMaxExp);
}

template <typename Fmt>
inline uint64_t fp_frac(typename Fmt::Bits v) {
  return static_cast<uint64_t>(v) & Fmt::kFracMask;
}

template <typename Fmt>
inline typename Fmt::Bits fp_pack(bool sign, uint32_t exp, uint64_t frac) {
  const uint64_t s = sign ? (1ULL << (Fmt::kTotalBits - 1u)) : 0ULL;
  const uint64_t e = static_cast<uint64_t>(exp & Fmt::kMaxExp) << Fmt::kFracBits;
  const uint64_t f = frac & Fmt::kFracMask;
  return static_cast<typename Fmt::Bits>(s | e | f);
}

template <typename Fmt>
inline bool fp_is_nan(typename Fmt::Bits v) {
  return fp_exp<Fmt>(v) == Fmt::kMaxExp && fp_frac<Fmt>(v) != 0ULL;
}

template <typename Fmt>
inline bool fp_is_snan(typename Fmt::Bits v) {
  return fp_is_nan<Fmt>(v) && ((fp_frac<Fmt>(v) & Fmt::kQNanBit) == 0ULL);
}

template <typename Fmt>
inline bool fp_is_qnan(typename Fmt::Bits v) {
  return fp_is_nan<Fmt>(v) && ((fp_frac<Fmt>(v) & Fmt::kQNanBit) != 0ULL);
}

template <typename Fmt>
inline bool fp_is_inf(typename Fmt::Bits v) {
  return fp_exp<Fmt>(v) == Fmt::kMaxExp && fp_frac<Fmt>(v) == 0ULL;
}

template <typename Fmt>
inline bool fp_is_zero(typename Fmt::Bits v) {
  return fp_exp<Fmt>(v) == 0u && fp_frac<Fmt>(v) == 0ULL;
}

template <typename Fmt>
inline bool fp_is_subnormal(typename Fmt::Bits v) {
  return fp_exp<Fmt>(v) == 0u && fp_frac<Fmt>(v) != 0ULL;
}

template <typename Fmt>
inline bool fp_fz(uint32_t fpcr) {
  return (fpcr & Fmt::kFzMask) != 0u;
}

// SF-003: FADD H with FZ16, inputs 1 and 1, yields zero without IDC.
// SF-004: FPUnpack runs before NaN propagation, so sNaN + FZ subnormal
// raises IOC and IDC (test_arm64_fp_environment_native.cpp).
template <typename Fmt>
inline typename Fmt::Bits flush_input(typename Fmt::Bits v, uint32_t fpcr, uint32_t* fpsr) {
  if (fp_fz<Fmt>(fpcr) && fp_is_subnormal<Fmt>(v)) {
    if constexpr (Fmt::kTotalBits != 16) raise_flag(fpsr, kFpsrIdc);
    return fp_pack<Fmt>(fp_sign<Fmt>(v), 0u, 0ULL);
  }
  return v;
}

// ARM NaN propagation for 1 operand.
template <typename Fmt>
inline typename Fmt::Bits process_nan1(typename Fmt::Bits a, uint32_t fpcr, uint32_t* fpsr) {
  if (fp_is_snan<Fmt>(a)) {
    raise_flag(fpsr, kFpsrIoc);
  }
  if (is_dn(fpcr)) return Fmt::kDefaultNan;
  return static_cast<typename Fmt::Bits>(static_cast<uint64_t>(a) | Fmt::kQNanBit);
}

// ARM NaN propagation for 2 operands (first SNaN, else first QNaN).
template <typename Fmt>
inline bool process_nan2(typename Fmt::Bits a, typename Fmt::Bits b,
                         uint32_t fpcr, uint32_t* fpsr,
                         typename Fmt::Bits& out) {
  if (fp_is_snan<Fmt>(a)) {
    out = process_nan1<Fmt>(a, fpcr, fpsr);
    return true;
  }
  if (fp_is_snan<Fmt>(b)) {
    out = process_nan1<Fmt>(b, fpcr, fpsr);
    return true;
  }
  if (fp_is_qnan<Fmt>(a)) {
    out = is_dn(fpcr) ? Fmt::kDefaultNan : a;
    return true;
  }
  if (fp_is_qnan<Fmt>(b)) {
    out = is_dn(fpcr) ? Fmt::kDefaultNan : b;
    return true;
  }
  return false;
}

// Unpack finite non-zero value into normalized (exp, sig) with bit kFracBits == 1.
template <typename Fmt>
inline void unpack_finite_nonzero(typename Fmt::Bits v, int32_t& out_exp, uint64_t& out_sig) {
  const uint32_t e = fp_exp<Fmt>(v);
  uint64_t f = fp_frac<Fmt>(v);
  if (e != 0u) {
    out_exp = static_cast<int32_t>(e);
    out_sig = Fmt::kImplicit | f;
  } else {
    // Subnormal: normalize so implicit bit lands at kFracBits.
    int32_t exp = 1;
    while ((f & Fmt::kImplicit) == 0ULL) {
      f <<= 1u;
      --exp;
    }
    out_exp = exp;
    out_sig = f;
  }
}

// Round and pack a non-zero significand with 3 extra bits (Guard, Round, Sticky).
// Normal implicit bit position is kFracBits + 3.
template <typename Fmt>
inline typename Fmt::Bits round_and_pack(bool sign, int32_t exp, uint64_t sig_grs,
                                         uint32_t fpcr, uint32_t* fpsr) {
  if (sig_grs == 0ULL) {
    return fp_pack<Fmt>(sign, 0u, 0ULL);
  }

  const uint64_t norm_lo = 1ULL << (Fmt::kFracBits + 3u);
  const uint64_t norm_hi = norm_lo << 1u;
  while (sig_grs >= norm_hi) {
    sig_grs = (sig_grs >> 1u) | (sig_grs & 1ULL);
    ++exp;
  }
  while (sig_grs < norm_lo) {
    sig_grs <<= 1u;
    --exp;
  }

  const uint32_t rmode = get_rmode(fpcr);

  auto should_inc = [rmode, sign](uint64_t q, uint64_t rem) -> bool {
    switch (rmode) {
      case kRModeRN:
        return (rem > 4ULL) || (rem == 4ULL && ((q & 1ULL) != 0ULL));
      case kRModeRP:
        return !sign && (rem != 0ULL);
      case kRModeRM:
        return sign && (rem != 0ULL);
      case kRModeRZ:
      default:
        return false;
    }
  };

  if (exp <= 0) {
    if (fp_fz<Fmt>(fpcr)) {
      raise_flag(fpsr, kFpsrUfc);
      return fp_pack<Fmt>(sign, 0u, 0ULL);
    }
    const uint32_t shift = static_cast<uint32_t>(1 - exp);
    sig_grs = shr64_sticky(sig_grs, shift);
    const uint64_t rem = sig_grs & 7ULL;
    uint64_t q = sig_grs >> 3u;
    if (rem != 0ULL) {
      raise_flag(fpsr, kFpsrUfc | kFpsrIxc);
    }
    if (should_inc(q, rem)) {
      ++q;
    }
    if (q >= Fmt::kImplicit) {
      return fp_pack<Fmt>(sign, 1u, q & Fmt::kFracMask);
    }
    return fp_pack<Fmt>(sign, 0u, q & Fmt::kFracMask);
  }

  const uint64_t rem = sig_grs & 7ULL;
  uint64_t q = sig_grs >> 3u;
  if (should_inc(q, rem)) {
    ++q;
  }
  if (q >= (Fmt::kImplicit << 1u)) {
    q >>= 1u;
    ++exp;
  }

  if (exp >= static_cast<int32_t>(Fmt::kMaxExp)) {
    raise_flag(fpsr, kFpsrOfc | kFpsrIxc);
    const bool to_inf = (rmode == kRModeRN) ||
                        (rmode == kRModeRP && !sign) ||
                        (rmode == kRModeRM && sign);
    if (to_inf) {
      return fp_pack<Fmt>(sign, Fmt::kMaxExp, 0ULL);
    }
    return fp_pack<Fmt>(sign, Fmt::kMaxExp - 1u, Fmt::kFracMask);
  }

  if (rem != 0ULL) {
    raise_flag(fpsr, kFpsrIxc);
  }
  return fp_pack<Fmt>(sign, static_cast<uint32_t>(exp), q & Fmt::kFracMask);
}

// ============================================================================
// Generic IEEE-754 operations templated over Fmt (F16 / F32 / F64)
// ============================================================================

template <typename Fmt>
typename Fmt::Bits fp_add_impl(typename Fmt::Bits a, typename Fmt::Bits b,
                               bool negate_b, uint32_t fpcr, uint32_t* fpsr) {
  a = flush_input<Fmt>(a, fpcr, fpsr);
  b = flush_input<Fmt>(b, fpcr, fpsr);

  typename Fmt::Bits nan_out = 0;
  if (process_nan2<Fmt>(a, b, fpcr, fpsr, nan_out)) {
    return nan_out;
  }

  const bool sa = fp_sign<Fmt>(a);
  const bool sb = negate_b ? !fp_sign<Fmt>(b) : fp_sign<Fmt>(b);
  const bool inf_a = fp_is_inf<Fmt>(a);
  const bool inf_b = fp_is_inf<Fmt>(b);

  if (inf_a || inf_b) {
    if (inf_a && inf_b && (sa != sb)) {
      raise_flag(fpsr, kFpsrIoc);
      return Fmt::kDefaultNan;
    }
    return fp_pack<Fmt>(inf_a ? sa : sb, Fmt::kMaxExp, 0ULL);
  }

  const bool za = fp_is_zero<Fmt>(a);
  const bool zb = fp_is_zero<Fmt>(b);
  if (za && zb) {
    if (sa == sb) return fp_pack<Fmt>(sa, 0u, 0ULL);
    return fp_pack<Fmt>(get_rmode(fpcr) == kRModeRM, 0u, 0ULL);
  }
  if (za) return fp_pack<Fmt>(sb, fp_exp<Fmt>(b), fp_frac<Fmt>(b));
  if (zb) return a;

  int32_t ea = 0;
  int32_t eb = 0;
  uint64_t ma = 0ULL;
  uint64_t mb = 0ULL;
  unpack_finite_nonzero<Fmt>(a, ea, ma);
  unpack_finite_nonzero<Fmt>(b, eb, mb);

  uint64_t sig_a = ma << 3u;
  uint64_t sig_b = mb << 3u;
  int32_t exp = ea;
  if (ea > eb) {
    sig_b = shr64_sticky(sig_b, static_cast<uint32_t>(ea - eb));
    exp = ea;
  } else if (eb > ea) {
    sig_a = shr64_sticky(sig_a, static_cast<uint32_t>(eb - ea));
    exp = eb;
  }

  if (sa == sb) {
    return round_and_pack<Fmt>(sa, exp, sig_a + sig_b, fpcr, fpsr);
  }

  if (sig_a == sig_b) {
    return fp_pack<Fmt>(get_rmode(fpcr) == kRModeRM, 0u, 0ULL);
  }
  if (sig_a > sig_b) {
    return round_and_pack<Fmt>(sa, exp, sig_a - sig_b, fpcr, fpsr);
  }
  return round_and_pack<Fmt>(sb, exp, sig_b - sig_a, fpcr, fpsr);
}

template <typename Fmt>
typename Fmt::Bits fp_mul_impl(typename Fmt::Bits a, typename Fmt::Bits b,
                               uint32_t fpcr, uint32_t* fpsr) {
  a = flush_input<Fmt>(a, fpcr, fpsr);
  b = flush_input<Fmt>(b, fpcr, fpsr);

  typename Fmt::Bits nan_out = 0;
  if (process_nan2<Fmt>(a, b, fpcr, fpsr, nan_out)) {
    return nan_out;
  }

  const bool res_sign = fp_sign<Fmt>(a) ^ fp_sign<Fmt>(b);
  const bool inf_a = fp_is_inf<Fmt>(a);
  const bool inf_b = fp_is_inf<Fmt>(b);
  const bool za = fp_is_zero<Fmt>(a);
  const bool zb = fp_is_zero<Fmt>(b);

  if ((inf_a && zb) || (inf_b && za)) {
    raise_flag(fpsr, kFpsrIoc);
    return Fmt::kDefaultNan;
  }
  if (inf_a || inf_b) {
    return fp_pack<Fmt>(res_sign, Fmt::kMaxExp, 0ULL);
  }
  if (za || zb) {
    return fp_pack<Fmt>(res_sign, 0u, 0ULL);
  }

  int32_t ea = 0;
  int32_t eb = 0;
  uint64_t ma = 0ULL;
  uint64_t mb = 0ULL;
  unpack_finite_nonzero<Fmt>(a, ea, ma);
  unpack_finite_nonzero<Fmt>(b, eb, mb);

  const U128 prod = mul64x64(ma, mb);
  // prod has implicit bit at 2*kFracBits (or 2*kFracBits + 1).
  // Shift right by (kFracBits - 3) with sticky so implicit bit is at kFracBits + 3 (or +4).
  const U128 shifted = u128_shr_sticky(prod, Fmt::kFracBits - 3u);
  const int32_t exp = ea + eb - Fmt::kBias;
  return round_and_pack<Fmt>(res_sign, exp, shifted.lo, fpcr, fpsr);
}

template <typename Fmt>
typename Fmt::Bits fp_div_impl(typename Fmt::Bits a, typename Fmt::Bits b,
                               uint32_t fpcr, uint32_t* fpsr) {
  a = flush_input<Fmt>(a, fpcr, fpsr);
  b = flush_input<Fmt>(b, fpcr, fpsr);

  typename Fmt::Bits nan_out = 0;
  if (process_nan2<Fmt>(a, b, fpcr, fpsr, nan_out)) {
    return nan_out;
  }

  const bool res_sign = fp_sign<Fmt>(a) ^ fp_sign<Fmt>(b);
  const bool inf_a = fp_is_inf<Fmt>(a);
  const bool inf_b = fp_is_inf<Fmt>(b);
  const bool za = fp_is_zero<Fmt>(a);
  const bool zb = fp_is_zero<Fmt>(b);

  if ((inf_a && inf_b) || (za && zb)) {
    raise_flag(fpsr, kFpsrIoc);
    return Fmt::kDefaultNan;
  }
  if (inf_a) {
    return fp_pack<Fmt>(res_sign, Fmt::kMaxExp, 0ULL);
  }
  if (zb) {
    raise_flag(fpsr, kFpsrDzc);
    return fp_pack<Fmt>(res_sign, Fmt::kMaxExp, 0ULL);
  }
  if (za || inf_b) {
    return fp_pack<Fmt>(res_sign, 0u, 0ULL);
  }

  int32_t ea = 0;
  int32_t eb = 0;
  uint64_t ma = 0ULL;
  uint64_t mb = 0ULL;
  unpack_finite_nonzero<Fmt>(a, ea, ma);
  unpack_finite_nonzero<Fmt>(b, eb, mb);

  int32_t exp = ea - eb + Fmt::kBias;
  if (ma < mb) {
    ma <<= 1u;
    --exp;
  }

  // Produce (kFracBits + 3) quotient bits (implicit 1, kFracBits frac, Guard, Round)
  // plus 1 sticky bit from non-zero remainder.
  const uint32_t qbits = Fmt::kFracBits + 3u;
  uint64_t q = 0ULL;
  uint64_t rem = ma;
  for (uint32_t i = 0u; i < qbits; ++i) {
    q <<= 1u;
    if (rem >= mb) {
      rem -= mb;
      q |= 1ULL;
    }
    rem <<= 1u;
  }
  const uint64_t sig_grs = (q << 1u) | (rem != 0ULL ? 1ULL : 0ULL);
  return round_and_pack<Fmt>(res_sign, exp, sig_grs, fpcr, fpsr);
}

// Fused Multiply-Add: computes a * b + c with a single rounding.
// ARMv8 FPMulAdd(addend=c, op1=a, op2=b).
template <typename Fmt>
typename Fmt::Bits fp_madd_impl(typename Fmt::Bits a, typename Fmt::Bits b,
                                typename Fmt::Bits c,
                                uint32_t fpcr, uint32_t* fpsr) {
  a = flush_input<Fmt>(a, fpcr, fpsr);
  b = flush_input<Fmt>(b, fpcr, fpsr);
  c = flush_input<Fmt>(c, fpcr, fpsr);

  // ARMv8 FPProcessNaNs3(addend=c, op1=a, op2=b) + 0*Inf+QNaN IOC rule.
  const bool snan_c = fp_is_snan<Fmt>(c);
  const bool snan_a = fp_is_snan<Fmt>(a);
  const bool snan_b = fp_is_snan<Fmt>(b);
  if (snan_c) return process_nan1<Fmt>(c, fpcr, fpsr);
  if (snan_a) return process_nan1<Fmt>(a, fpcr, fpsr);
  if (snan_b) return process_nan1<Fmt>(b, fpcr, fpsr);

  const bool qnan_c = fp_is_qnan<Fmt>(c);
  const bool qnan_a = fp_is_qnan<Fmt>(a);
  const bool qnan_b = fp_is_qnan<Fmt>(b);
  if (qnan_c || qnan_a || qnan_b) {
    // ARM ARM FPMulAdd (FPCR.AH=0): when c is QNaN and a*b is 0*Inf or Inf*0,
    // raise IOC and return DefaultNaN (matching mini-arm64-emu.js).
    if (qnan_c && !qnan_a && !qnan_b) {
      if ((fp_is_inf<Fmt>(a) && fp_is_zero<Fmt>(b)) ||
          (fp_is_zero<Fmt>(a) && fp_is_inf<Fmt>(b))) {
        raise_flag(fpsr, kFpsrIoc);
        return Fmt::kDefaultNan;
      }
    }
    if (is_dn(fpcr)) return Fmt::kDefaultNan;
    if (qnan_c) return c;
    if (qnan_a) return a;
    return b;
  }

  const bool sp = fp_sign<Fmt>(a) ^ fp_sign<Fmt>(b);
  const bool sc = fp_sign<Fmt>(c);
  const bool inf_a = fp_is_inf<Fmt>(a);
  const bool inf_b = fp_is_inf<Fmt>(b);
  const bool inf_c = fp_is_inf<Fmt>(c);
  const bool za = fp_is_zero<Fmt>(a);
  const bool zb = fp_is_zero<Fmt>(b);
  const bool zc = fp_is_zero<Fmt>(c);

  if ((inf_a && zb) || (inf_b && za)) {
    raise_flag(fpsr, kFpsrIoc);
    return Fmt::kDefaultNan;
  }
  const bool inf_p = inf_a || inf_b;
  if (inf_p || inf_c) {
    if (inf_p && inf_c && (sp != sc)) {
      raise_flag(fpsr, kFpsrIoc);
      return Fmt::kDefaultNan;
    }
    return fp_pack<Fmt>(inf_p ? sp : sc, Fmt::kMaxExp, 0ULL);
  }

  const bool zp = za || zb;
  if (zp && zc) {
    if (sp == sc) return fp_pack<Fmt>(sp, 0u, 0ULL);
    return fp_pack<Fmt>(get_rmode(fpcr) == kRModeRM, 0u, 0ULL);
  }
  if (zp) return c;
  // SF-002: a and b are finite and nonzero here. Adding zero preserves
  // the exact product, including its sign if it rounds to zero (e.g.
  // h: 0x8400 * 0x0400 + 0 -> -0, test_arm64_fp_environment_native.cpp).
  if (zc) return fp_mul_impl<Fmt>(a, b, fpcr, fpsr);

  int32_t ea = 0, eb = 0, ec = 0;
  uint64_t ma = 0ULL, mb = 0ULL, mc = 0ULL;
  unpack_finite_nonzero<Fmt>(a, ea, ma);
  unpack_finite_nonzero<Fmt>(b, eb, mb);
  unpack_finite_nonzero<Fmt>(c, ec, mc);

  // Exact product in U128: bit 2*kFracBits is 1.0. Shift left by 2 for guard/round.
  U128 prod = u128_shl(mul64x64(ma, mb), 2u);
  int32_t ep = ea + eb - Fmt::kBias;

  // Align c at bit 2*kFracBits + 2 as well.
  U128 addend = u128_shl({0ULL, mc}, Fmt::kFracBits + 2u);
  int32_t exp = ep;

  if (ep > ec) {
    addend = u128_shr_sticky(addend, static_cast<uint32_t>(ep - ec));
    exp = ep;
  } else if (ec > ep) {
    prod = u128_shr_sticky(prod, static_cast<uint32_t>(ec - ep));
    exp = ec;
  }

  bool res_sign = sp;
  U128 mag = {0ULL, 0ULL};
  if (sp == sc) {
    mag = u128_add(prod, addend);
    res_sign = sp;
  } else {
    const int cmp = u128_cmp(prod, addend);
    if (cmp == 0) {
      return fp_pack<Fmt>(get_rmode(fpcr) == kRModeRM, 0u, 0ULL);
    }
    if (cmp > 0) {
      mag = u128_sub(prod, addend);
      res_sign = sp;
    } else {
      mag = u128_sub(addend, prod);
      res_sign = sc;
    }
  }

  // Normalize mag so its MSB lands at bit (kFracBits + 3) in uint64_t sig_grs.
  // Currently bit (2*kFracBits + 2) represents 1.0 at exponent `exp`.
  const uint32_t msb = 127u - u128_clz(mag);
  const int32_t base_bit = static_cast<int32_t>(2u * Fmt::kFracBits + 2u);
  exp += static_cast<int32_t>(msb) - base_bit;

  const uint32_t target_bit = Fmt::kFracBits + 3u;
  uint64_t sig_grs = 0ULL;
  if (msb > target_bit) {
    const U128 s = u128_shr_sticky(mag, msb - target_bit);
    sig_grs = s.lo;
  } else {
    const U128 s = u128_shl(mag, target_bit - msb);
    sig_grs = s.lo;
  }
  return round_and_pack<Fmt>(res_sign, exp, sig_grs, fpcr, fpsr);
}

template <typename Fmt>
typename Fmt::Bits fp_sqrt_impl(typename Fmt::Bits a, uint32_t fpcr, uint32_t* fpsr) {
  if (fp_is_nan<Fmt>(a)) {
    return process_nan1<Fmt>(a, fpcr, fpsr);
  }
  a = flush_input<Fmt>(a, fpcr, fpsr);
  if (fp_is_zero<Fmt>(a)) {
    return a;  // Preserve sign of zero: sqrt(-0.0) == -0.0.
  }
  if (fp_sign<Fmt>(a)) {
    raise_flag(fpsr, kFpsrIoc);
    return Fmt::kDefaultNan;
  }
  if (fp_is_inf<Fmt>(a)) {
    return a;
  }

  int32_t ea = 0;
  uint64_t ma = 0ULL;
  unpack_finite_nonzero<Fmt>(a, ea, ma);

  int32_t ue = ea - Fmt::kBias;
  if ((ue & 1) != 0) {
    ma <<= 1u;
    --ue;
  }
  const int32_t re = (ue / 2) + Fmt::kBias;

  // Compute exact integer sqrt of ma * 2^(kFracBits + 4).
  // Result q has implicit 1 at bit (kFracBits + 2), plus 2 guard/round bits.
  const U128 radicand = u128_shl({0ULL, ma}, Fmt::kFracBits + 4u);
  bool has_rem = false;
  const uint64_t q = isqrt_u128(radicand, has_rem);
  const uint64_t sig_grs = (q << 1u) | (has_rem ? 1ULL : 0ULL);
  return round_and_pack<Fmt>(false, re, sig_grs, fpcr, fpsr);
}

// Compare two non-NaN values (after FZ flushing). Returns -1 (a<b), 0 (a==b), +1 (a>b).
// When distinguish_neg_zero is true, -0.0 < +0.0.
template <typename Fmt>
int fp_cmp_ordered(typename Fmt::Bits a, typename Fmt::Bits b, bool distinguish_neg_zero) {
  const bool za = fp_is_zero<Fmt>(a);
  const bool zb = fp_is_zero<Fmt>(b);
  if (za && zb) {
    if (!distinguish_neg_zero) return 0;
    const bool sa = fp_sign<Fmt>(a);
    const bool sb = fp_sign<Fmt>(b);
    if (sa == sb) return 0;
    return sa ? -1 : 1;
  }
  const bool sa = fp_sign<Fmt>(a);
  const bool sb = fp_sign<Fmt>(b);
  if (sa != sb) return sa ? -1 : 1;
  const uint64_t ua = static_cast<uint64_t>(a);
  const uint64_t ub = static_cast<uint64_t>(b);
  if (ua == ub) return 0;
  const bool abs_lt = ua < ub;
  return (sa ? !abs_lt : abs_lt) ? -1 : 1;
}

template <typename Fmt>
typename Fmt::Bits fp_minmax_impl(typename Fmt::Bits a, typename Fmt::Bits b,
                                  bool is_max, bool is_num,
                                  uint32_t fpcr, uint32_t* fpsr) {
  a = flush_input<Fmt>(a, fpcr, fpsr);
  b = flush_input<Fmt>(b, fpcr, fpsr);

  if (is_num) {
    // FMINNM / FMAXNM: SNaN still raises IOC and propagates; single QNaN returns the number.
    if (fp_is_snan<Fmt>(a)) return process_nan1<Fmt>(a, fpcr, fpsr);
    if (fp_is_snan<Fmt>(b)) return process_nan1<Fmt>(b, fpcr, fpsr);
    const bool qa = fp_is_qnan<Fmt>(a);
    const bool qb = fp_is_qnan<Fmt>(b);
    if (qa && qb) return is_dn(fpcr) ? Fmt::kDefaultNan : a;
    if (qa) return b;
    if (qb) return a;
  } else {
    typename Fmt::Bits nan_out = 0;
    if (process_nan2<Fmt>(a, b, fpcr, fpsr, nan_out)) {
      return nan_out;
    }
  }

  const int cmp = fp_cmp_ordered<Fmt>(a, b, true);
  if (is_max) return (cmp >= 0) ? a : b;
  return (cmp <= 0) ? a : b;
}

template <typename Fmt>
uint32_t fp_cmp_impl(typename Fmt::Bits a, typename Fmt::Bits b,
                     uint32_t fpcr, uint32_t* fpsr, bool signal_qnan) {
  a = flush_input<Fmt>(a, fpcr, fpsr);
  b = flush_input<Fmt>(b, fpcr, fpsr);

  const bool nan_a = fp_is_nan<Fmt>(a);
  const bool nan_b = fp_is_nan<Fmt>(b);
  if (nan_a || nan_b) {
    if (signal_qnan || fp_is_snan<Fmt>(a) || fp_is_snan<Fmt>(b)) {
      raise_flag(fpsr, kFpsrIoc);
    }
    return kNzcvC | kNzcvV;  // Unordered: N=0, Z=0, C=1, V=1 (0x30000000)
  }
  const int cmp = fp_cmp_ordered<Fmt>(a, b, false);
  if (cmp == 0) return kNzcvZ | kNzcvC;  // Equal: 0x60000000
  if (cmp < 0)  return kNzcvN;           // Less than: 0x80000000
  return kNzcvC;                         // Greater than: 0x20000000
}

// Format conversion SrcFmt -> DstFmt.
template <typename SrcFmt, typename DstFmt>
typename DstFmt::Bits fp_convert_impl(typename SrcFmt::Bits a, uint32_t fpcr, uint32_t* fpsr) {
  // SF-001/005: FCVT between formats ignores FZ16 in both directions.
  // Half 0x0001 is exactly 2^-24; 2^-25 rounds to half zero with UFC|IXC.
  // Ordinary half arithmetic still flushes (test_arm64_fp_environment_native.cpp).
  fpcr &= ~kFpcrFz16;
  if (fp_is_nan<SrcFmt>(a)) {
    if (fp_is_snan<SrcFmt>(a)) {
      raise_flag(fpsr, kFpsrIoc);
    }
    if (is_dn(fpcr)) return DstFmt::kDefaultNan;
    const bool sign = fp_sign<SrcFmt>(a);
    const uint64_t src_frac = fp_frac<SrcFmt>(a);
    uint64_t dst_frac = 0ULL;
    if constexpr (DstFmt::kFracBits >= SrcFmt::kFracBits) {
      dst_frac = src_frac << (DstFmt::kFracBits - SrcFmt::kFracBits);
    } else {
      dst_frac = src_frac >> (SrcFmt::kFracBits - DstFmt::kFracBits);
    }
    dst_frac |= DstFmt::kQNanBit;
    return fp_pack<DstFmt>(sign, DstFmt::kMaxExp, dst_frac);
  }

  a = flush_input<SrcFmt>(a, fpcr, fpsr);
  const bool sign = fp_sign<SrcFmt>(a);
  if (fp_is_inf<SrcFmt>(a)) {
    return fp_pack<DstFmt>(sign, DstFmt::kMaxExp, 0ULL);
  }
  if (fp_is_zero<SrcFmt>(a)) {
    return fp_pack<DstFmt>(sign, 0u, 0ULL);
  }

  int32_t ea = 0;
  uint64_t ma = 0ULL;
  unpack_finite_nonzero<SrcFmt>(a, ea, ma);

  const int32_t dst_exp = ea - SrcFmt::kBias + DstFmt::kBias;
  uint64_t sig_grs = 0ULL;
  if constexpr (DstFmt::kFracBits + 3u >= SrcFmt::kFracBits) {
    sig_grs = ma << ((DstFmt::kFracBits + 3u) - SrcFmt::kFracBits);
  } else {
    sig_grs = shr64_sticky(ma, SrcFmt::kFracBits - (DstFmt::kFracBits + 3u));
  }
  return round_and_pack<DstFmt>(sign, dst_exp, sig_grs, fpcr, fpsr);
}

// Integer -> Float conversion (SCVTF / UCVTF).
template <typename DstFmt>
typename DstFmt::Bits int_to_fp_impl(uint64_t mag, bool sign, uint32_t fpcr, uint32_t* fpsr) {
  if (mag == 0ULL) {
    return fp_pack<DstFmt>(false, 0u, 0ULL);
  }
  const uint32_t msb = 63u - clz64(mag);
  const int32_t exp = static_cast<int32_t>(msb) + DstFmt::kBias;
  const uint32_t target_bit = DstFmt::kFracBits + 3u;
  uint64_t sig_grs = 0ULL;
  if (msb > target_bit) {
    sig_grs = shr64_sticky(mag, msb - target_bit);
  } else {
    sig_grs = mag << (target_bit - msb);
  }
  return round_and_pack<DstFmt>(sign, exp, sig_grs, fpcr, fpsr);
}

// Float -> Signed Integer (FCVTZS, round toward zero, saturating).
template <typename SrcFmt, typename DstInt, uint32_t DstBits>
DstInt fp_to_sint_impl(typename SrcFmt::Bits a, uint32_t fpcr, uint32_t* fpsr) {
  const DstInt kMaxVal = (DstBits == 32u) ? static_cast<DstInt>(INT32_MAX) : static_cast<DstInt>(INT64_MAX);
  const DstInt kMinVal = (DstBits == 32u) ? static_cast<DstInt>(INT32_MIN) : static_cast<DstInt>(INT64_MIN);
  const uint64_t kMaxMagPos = (DstBits == 32u) ? 0x7FFFFFFFULL : 0x7FFFFFFFFFFFFFFFULL;
  const uint64_t kMaxMagNeg = (DstBits == 32u) ? 0x80000000ULL : 0x8000000000000000ULL;

  if (fp_is_nan<SrcFmt>(a)) {
    raise_flag(fpsr, kFpsrIoc);
    return 0;
  }
  a = flush_input<SrcFmt>(a, fpcr, fpsr);
  const bool sign = fp_sign<SrcFmt>(a);
  if (fp_is_zero<SrcFmt>(a)) return 0;
  if (fp_is_inf<SrcFmt>(a)) {
    raise_flag(fpsr, kFpsrIoc);
    return sign ? kMinVal : kMaxVal;
  }

  int32_t ea = 0;
  uint64_t ma = 0ULL;
  unpack_finite_nonzero<SrcFmt>(a, ea, ma);
  const int32_t ue = ea - SrcFmt::kBias;

  if (ue < 0) {
    raise_flag(fpsr, kFpsrIxc);
    return 0;
  }
  if (ue >= static_cast<int32_t>(DstBits)) {
    raise_flag(fpsr, kFpsrIoc);
    return sign ? kMinVal : kMaxVal;
  }

  uint64_t mag = 0ULL;
  bool inexact = false;
  if (ue >= static_cast<int32_t>(SrcFmt::kFracBits)) {
    const uint32_t lsh = static_cast<uint32_t>(ue - static_cast<int32_t>(SrcFmt::kFracBits));
    mag = ma << lsh;
  } else {
    const uint32_t rsh = static_cast<uint32_t>(static_cast<int32_t>(SrcFmt::kFracBits) - ue);
    const uint64_t mask = (1ULL << rsh) - 1ULL;
    inexact = (ma & mask) != 0ULL;
    mag = ma >> rsh;
  }

  if (sign) {
    if (mag > kMaxMagNeg) {
      raise_flag(fpsr, kFpsrIoc);
      return kMinVal;
    }
    if (inexact) raise_flag(fpsr, kFpsrIxc);
    if (mag == kMaxMagNeg) return kMinVal;
    return static_cast<DstInt>(~mag + 1ULL);
  }
  if (mag > kMaxMagPos) {
    raise_flag(fpsr, kFpsrIoc);
    return kMaxVal;
  }
  if (inexact) raise_flag(fpsr, kFpsrIxc);
  return static_cast<DstInt>(mag);
}

// Float -> Unsigned Integer (FCVTZU, round toward zero, saturating).
template <typename SrcFmt, typename DstUInt, uint32_t DstBits>
DstUInt fp_to_uint_impl(typename SrcFmt::Bits a, uint32_t fpcr, uint32_t* fpsr) {
  const DstUInt kMaxVal = (DstBits == 32u) ? static_cast<DstUInt>(0xFFFFFFFFu) : static_cast<DstUInt>(~0ULL);

  if (fp_is_nan<SrcFmt>(a)) {
    raise_flag(fpsr, kFpsrIoc);
    return 0u;
  }
  a = flush_input<SrcFmt>(a, fpcr, fpsr);
  const bool sign = fp_sign<SrcFmt>(a);
  if (fp_is_zero<SrcFmt>(a)) return 0u;
  if (fp_is_inf<SrcFmt>(a)) {
    raise_flag(fpsr, kFpsrIoc);
    return sign ? 0u : kMaxVal;
  }

  int32_t ea = 0;
  uint64_t ma = 0ULL;
  unpack_finite_nonzero<SrcFmt>(a, ea, ma);
  const int32_t ue = ea - SrcFmt::kBias;

  if (ue < 0) {
    // Values in (-1, 0) truncate to 0 with IXC (not IOC) in IEEE-754 / ARMv8.
    raise_flag(fpsr, kFpsrIxc);
    return 0u;
  }
  if (sign) {
    raise_flag(fpsr, kFpsrIoc);
    return 0u;
  }
  if (ue >= static_cast<int32_t>(DstBits)) {
    raise_flag(fpsr, kFpsrIoc);
    return kMaxVal;
  }

  uint64_t mag = 0ULL;
  bool inexact = false;
  if (ue >= static_cast<int32_t>(SrcFmt::kFracBits)) {
    const uint32_t lsh = static_cast<uint32_t>(ue - static_cast<int32_t>(SrcFmt::kFracBits));
    mag = ma << lsh;
  } else {
    const uint32_t rsh = static_cast<uint32_t>(static_cast<int32_t>(SrcFmt::kFracBits) - ue);
    const uint64_t mask = (1ULL << rsh) - 1ULL;
    inexact = (ma & mask) != 0ULL;
    mag = ma >> rsh;
  }
  if (inexact) raise_flag(fpsr, kFpsrIxc);
  return static_cast<DstUInt>(mag);
}

}  // namespace

// ============================================================================
// Public API implementations
// ============================================================================

uint16_t fadd16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_add_impl<F16>(a, b, false, fpcr, fpsr); }
uint16_t fsub16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_add_impl<F16>(a, b, true, fpcr, fpsr); }
uint16_t fmul16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_mul_impl<F16>(a, b, fpcr, fpsr); }
uint16_t fdiv16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_div_impl<F16>(a, b, fpcr, fpsr); }
uint16_t fmadd16(uint16_t a, uint16_t b, uint16_t c, uint32_t fpcr, uint32_t* fpsr) { return fp_madd_impl<F16>(a, b, c, fpcr, fpsr); }
uint16_t fsqrt16(uint16_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_sqrt_impl<F16>(a, fpcr, fpsr); }
uint16_t fabs16(uint16_t a) { return static_cast<uint16_t>(a & 0x7FFFu); }
uint16_t fneg16(uint16_t a) { return static_cast<uint16_t>(a ^ 0x8000u); }
uint16_t fmin16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_minmax_impl<F16>(a, b, false, false, fpcr, fpsr); }
uint16_t fmax16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_minmax_impl<F16>(a, b, true, false, fpcr, fpsr); }
uint16_t fminnm16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_minmax_impl<F16>(a, b, false, true, fpcr, fpsr); }
uint16_t fmaxnm16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_minmax_impl<F16>(a, b, true, true, fpcr, fpsr); }
uint32_t fcmp16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr, bool signal_qnan) { return fp_cmp_impl<F16>(a, b, fpcr, fpsr, signal_qnan); }

uint32_t fadd32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_add_impl<F32>(a, b, false, fpcr, fpsr); }
uint32_t fsub32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_add_impl<F32>(a, b, true, fpcr, fpsr); }
uint32_t fmul32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_mul_impl<F32>(a, b, fpcr, fpsr); }
uint32_t fdiv32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_div_impl<F32>(a, b, fpcr, fpsr); }
uint32_t fmadd32(uint32_t a, uint32_t b, uint32_t c, uint32_t fpcr, uint32_t* fpsr) { return fp_madd_impl<F32>(a, b, c, fpcr, fpsr); }
uint32_t fsqrt32(uint32_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_sqrt_impl<F32>(a, fpcr, fpsr); }
uint32_t fabs32(uint32_t a) { return a & 0x7FFFFFFFu; }
uint32_t fneg32(uint32_t a) { return a ^ 0x80000000u; }
uint32_t fmin32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_minmax_impl<F32>(a, b, false, false, fpcr, fpsr); }
uint32_t fmax32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_minmax_impl<F32>(a, b, true, false, fpcr, fpsr); }
uint32_t fminnm32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_minmax_impl<F32>(a, b, false, true, fpcr, fpsr); }
uint32_t fmaxnm32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_minmax_impl<F32>(a, b, true, true, fpcr, fpsr); }
uint32_t fcmp32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr, bool signal_qnan) { return fp_cmp_impl<F32>(a, b, fpcr, fpsr, signal_qnan); }

uint64_t fadd64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_add_impl<F64>(a, b, false, fpcr, fpsr); }
uint64_t fsub64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_add_impl<F64>(a, b, true, fpcr, fpsr); }
uint64_t fmul64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_mul_impl<F64>(a, b, fpcr, fpsr); }
uint64_t fdiv64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_div_impl<F64>(a, b, fpcr, fpsr); }
uint64_t fmadd64(uint64_t a, uint64_t b, uint64_t c, uint32_t fpcr, uint32_t* fpsr) { return fp_madd_impl<F64>(a, b, c, fpcr, fpsr); }
uint64_t fsqrt64(uint64_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_sqrt_impl<F64>(a, fpcr, fpsr); }
uint64_t fabs64(uint64_t a) { return a & 0x7FFFFFFFFFFFFFFFULL; }
uint64_t fneg64(uint64_t a) { return a ^ 0x8000000000000000ULL; }
uint64_t fmin64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_minmax_impl<F64>(a, b, false, false, fpcr, fpsr); }
uint64_t fmax64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_minmax_impl<F64>(a, b, true, false, fpcr, fpsr); }
uint64_t fminnm64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_minmax_impl<F64>(a, b, false, true, fpcr, fpsr); }
uint64_t fmaxnm64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr) { return fp_minmax_impl<F64>(a, b, true, true, fpcr, fpsr); }
uint32_t fcmp64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr, bool signal_qnan) { return fp_cmp_impl<F64>(a, b, fpcr, fpsr, signal_qnan); }

uint32_t fcvt_f16_to_f32(uint16_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_convert_impl<F16, F32>(a, fpcr, fpsr); }
uint64_t fcvt_f16_to_f64(uint16_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_convert_impl<F16, F64>(a, fpcr, fpsr); }
uint16_t fcvt_f32_to_f16(uint32_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_convert_impl<F32, F16>(a, fpcr, fpsr); }
uint64_t fcvt_f32_to_f64(uint32_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_convert_impl<F32, F64>(a, fpcr, fpsr); }
uint16_t fcvt_f64_to_f16(uint64_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_convert_impl<F64, F16>(a, fpcr, fpsr); }
uint32_t fcvt_f64_to_f32(uint64_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_convert_impl<F64, F32>(a, fpcr, fpsr); }

uint16_t scvtf_i32_to_f16(int32_t v, uint32_t fpcr, uint32_t* fpsr) {
  const bool neg = v < 0;
  const uint64_t mag = neg ? (~static_cast<uint64_t>(static_cast<uint32_t>(v)) + 1ULL) & 0xFFFFFFFFULL : static_cast<uint64_t>(static_cast<uint32_t>(v));
  return int_to_fp_impl<F16>(mag, neg, fpcr, fpsr);
}
uint16_t ucvtf_u32_to_f16(uint32_t v, uint32_t fpcr, uint32_t* fpsr) { return int_to_fp_impl<F16>(v, false, fpcr, fpsr); }
uint16_t scvtf_i64_to_f16(int64_t v, uint32_t fpcr, uint32_t* fpsr) {
  const bool neg = v < 0;
  const uint64_t mag = neg ? (~static_cast<uint64_t>(v) + 1ULL) : static_cast<uint64_t>(v);
  return int_to_fp_impl<F16>(mag, neg, fpcr, fpsr);
}
uint16_t ucvtf_u64_to_f16(uint64_t v, uint32_t fpcr, uint32_t* fpsr) { return int_to_fp_impl<F16>(v, false, fpcr, fpsr); }

uint32_t scvtf_i32_to_f32(int32_t v, uint32_t fpcr, uint32_t* fpsr) {
  const bool neg = v < 0;
  const uint64_t mag = neg ? (~static_cast<uint64_t>(static_cast<uint32_t>(v)) + 1ULL) & 0xFFFFFFFFULL : static_cast<uint64_t>(static_cast<uint32_t>(v));
  return int_to_fp_impl<F32>(mag, neg, fpcr, fpsr);
}
uint32_t ucvtf_u32_to_f32(uint32_t v, uint32_t fpcr, uint32_t* fpsr) { return int_to_fp_impl<F32>(v, false, fpcr, fpsr); }
uint32_t scvtf_i64_to_f32(int64_t v, uint32_t fpcr, uint32_t* fpsr) {
  const bool neg = v < 0;
  const uint64_t mag = neg ? (~static_cast<uint64_t>(v) + 1ULL) : static_cast<uint64_t>(v);
  return int_to_fp_impl<F32>(mag, neg, fpcr, fpsr);
}
uint32_t ucvtf_u64_to_f32(uint64_t v, uint32_t fpcr, uint32_t* fpsr) { return int_to_fp_impl<F32>(v, false, fpcr, fpsr); }

uint64_t scvtf_i32_to_f64(int32_t v, uint32_t fpcr, uint32_t* fpsr) {
  const bool neg = v < 0;
  const uint64_t mag = neg ? (~static_cast<uint64_t>(static_cast<uint32_t>(v)) + 1ULL) & 0xFFFFFFFFULL : static_cast<uint64_t>(static_cast<uint32_t>(v));
  return int_to_fp_impl<F64>(mag, neg, fpcr, fpsr);
}
uint64_t ucvtf_u32_to_f64(uint32_t v, uint32_t fpcr, uint32_t* fpsr) { return int_to_fp_impl<F64>(v, false, fpcr, fpsr); }
uint64_t scvtf_i64_to_f64(int64_t v, uint32_t fpcr, uint32_t* fpsr) {
  const bool neg = v < 0;
  const uint64_t mag = neg ? (~static_cast<uint64_t>(v) + 1ULL) : static_cast<uint64_t>(v);
  return int_to_fp_impl<F64>(mag, neg, fpcr, fpsr);
}
uint64_t ucvtf_u64_to_f64(uint64_t v, uint32_t fpcr, uint32_t* fpsr) { return int_to_fp_impl<F64>(v, false, fpcr, fpsr); }

int32_t  fcvtzs_f16_to_i32(uint16_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_to_sint_impl<F16, int32_t, 32u>(a, fpcr, fpsr); }
uint32_t fcvtzu_f16_to_u32(uint16_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_to_uint_impl<F16, uint32_t, 32u>(a, fpcr, fpsr); }
int64_t  fcvtzs_f16_to_i64(uint16_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_to_sint_impl<F16, int64_t, 64u>(a, fpcr, fpsr); }
uint64_t fcvtzu_f16_to_u64(uint16_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_to_uint_impl<F16, uint64_t, 64u>(a, fpcr, fpsr); }

int32_t  fcvtzs_f32_to_i32(uint32_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_to_sint_impl<F32, int32_t, 32u>(a, fpcr, fpsr); }
uint32_t fcvtzu_f32_to_u32(uint32_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_to_uint_impl<F32, uint32_t, 32u>(a, fpcr, fpsr); }
int64_t  fcvtzs_f32_to_i64(uint32_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_to_sint_impl<F32, int64_t, 64u>(a, fpcr, fpsr); }
uint64_t fcvtzu_f32_to_u64(uint32_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_to_uint_impl<F32, uint64_t, 64u>(a, fpcr, fpsr); }

int32_t  fcvtzs_f64_to_i32(uint64_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_to_sint_impl<F64, int32_t, 32u>(a, fpcr, fpsr); }
uint32_t fcvtzu_f64_to_u32(uint64_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_to_uint_impl<F64, uint32_t, 32u>(a, fpcr, fpsr); }
int64_t  fcvtzs_f64_to_i64(uint64_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_to_sint_impl<F64, int64_t, 64u>(a, fpcr, fpsr); }
uint64_t fcvtzu_f64_to_u64(uint64_t a, uint32_t fpcr, uint32_t* fpsr) { return fp_to_uint_impl<F64, uint64_t, 64u>(a, fpcr, fpsr); }

}  // namespace hex::arm64_sf
