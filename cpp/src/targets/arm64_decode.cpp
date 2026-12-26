#include "arm64_decode.hpp"
#include "../../include/arm64_insn_bits.hpp"

namespace {

constexpr uint8_t kKindCapTable[27] = {
    HEX_ARM64_CAP_FALLBACK,  // OTHER
    HEX_ARM64_CAP_DECOMP,    // NOP
    HEX_ARM64_CAP_FALLBACK,  // ADRP
    HEX_ARM64_CAP_DECOMP,    // MOVIMM
    HEX_ARM64_CAP_DECOMP,    // MOVREG
    HEX_ARM64_CAP_DECOMP,    // ARITH
    HEX_ARM64_CAP_DECOMP,    // MUL
    HEX_ARM64_CAP_FALLBACK,  // DIV
    HEX_ARM64_CAP_DECOMP,    // LOGIC
    HEX_ARM64_CAP_DECOMP,    // SHIFT
    HEX_ARM64_CAP_FALLBACK,  // FARITH
    HEX_ARM64_CAP_FALLBACK,  // FMUL
    HEX_ARM64_CAP_FALLBACK,  // FCONV
    HEX_ARM64_CAP_FALLBACK,  // SIMD
    HEX_ARM64_CAP_FALLBACK,  // LOAD
    HEX_ARM64_CAP_FALLBACK,  // STORE
    HEX_ARM64_CAP_DECOMP,    // CMP
    HEX_ARM64_CAP_DECOMP,    // CONDBR
    HEX_ARM64_CAP_DECOMP,    // BRANCH
    HEX_ARM64_CAP_FALLBACK,  // CALL
    HEX_ARM64_CAP_FALLBACK,  // INDCALL
    HEX_ARM64_CAP_DECOMP,    // RET
    HEX_ARM64_CAP_FALLBACK,  // CSEL
    HEX_ARM64_CAP_FALLBACK,  // ATOMIC
    HEX_ARM64_CAP_FALLBACK,  // SYS
    HEX_ARM64_CAP_FALLBACK,  // TRAP
    HEX_ARM64_CAP_FALLBACK,  // LITERAL
};

// Bit-exact, UB-free helpers on uint32_t / uint64_t.
constexpr uint32_t masked(uint32_t w, uint32_t mask) { return w & mask; }
constexpr uint8_t reg_rd(uint32_t w) { return static_cast<uint8_t>(w & 0x1fU); }
constexpr uint8_t reg_rn(uint32_t w) { return static_cast<uint8_t>((w >> 5) & 0x1fU); }
constexpr uint8_t reg_rm(uint32_t w) { return static_cast<uint8_t>((w >> 16) & 0x1fU); }

constexpr int64_t sign_extend(uint32_t value, uint32_t bits) {
  const uint64_t mask = (1ULL << bits) - 1ULL;
  const uint64_t sign = 1ULL << (bits - 1U);
  const uint64_t v = static_cast<uint64_t>(value) & mask;
  return static_cast<int64_t>((v ^ sign) - sign);
}

constexpr uint64_t add_signed_u64(uint64_t base, int64_t delta) {
  return base + static_cast<uint64_t>(delta);
}

constexpr bool is_prefetch_immediate(uint32_t w) {
  return masked(w, 0xffc00000U) == 0xf9800000U;
}

constexpr bool is_prefetch_literal(uint32_t w) {
  return masked(w, 0x3b000000U) == 0x18000000U &&
         ((w >> 30) & 3U) == 3U &&
         ((w >> 26) & 1U) == 0U;
}

constexpr bool is_call_imm(uint32_t w) { return masked(w, 0xfc000000U) == 0x94000000U; }
constexpr bool is_branch_imm(uint32_t w) { return masked(w, 0xfc000000U) == 0x14000000U; }

using hex::arm64::is_ret;
using hex::arm64::is_ret_sppc_imm;

constexpr bool is_br(uint32_t w) {
  return masked(w, 0xfffffc1fU) == 0xd61f0000U ||
         masked(w, 0xfffff81fU) == 0xd61f081fU ||
         masked(w, 0xfffff800U) == 0xd71f0800U;
}

constexpr bool is_indirect_call(uint32_t w) {
  if (masked(w, 0xfffffc1fU) == 0xd63f0000U) return true;  // blr
  if (masked(w, 0xfffff81fU) == 0xd63f081fU) return true;  // blraaz / blrabz
  if (masked(w, 0xfffff800U) == 0xd73f0800U) return true;  // blraa / blrab
  return false;
}

constexpr uint32_t transfer_scale(uint32_t w) {
  const uint32_t size = (w >> 30) & 3U;
  const bool vector = ((w >> 26) & 1U) == 1U;
  const bool opc_high = ((w >> 23) & 1U) == 1U;
  return (vector && opc_high) ? (size + 4U) : size;
}

constexpr bool single_transfer_size_opc_valid(uint32_t w) {
  const uint32_t size = (w >> 30) & 3U;
  const bool vector = ((w >> 26) & 1U) == 1U;
  const uint32_t opc = (w >> 22) & 3U;
  if (!vector) {
    if (opc == 3U && size >= 2U) return false;
    return true;
  }
  return transfer_scale(w) <= 4U;
}

constexpr bool is_single_transfer_prefetch_bits(uint32_t w) {
  return ((w >> 26) & 1U) == 0U &&
         ((w >> 30) & 3U) == 3U &&
         ((w >> 22) & 3U) == 2U;
}

constexpr bool transfer_is_load(uint32_t w) {
  if (is_prefetch_immediate(w)) return false;
  if (((w >> 26) & 1U) == 1U) return ((w >> 22) & 1U) == 1U;
  return ((w >> 22) & 3U) != 0U;
}

constexpr bool is_add_sub_imm(uint32_t w) { return masked(w, 0x1f800000U) == 0x11000000U; }
constexpr bool is_add_sub_shifted(uint32_t w) {
  if (masked(w, 0x1f200000U) != 0x0b000000U) return false;
  if (((w >> 22) & 3U) == 3U) return false;  // shift==11 (ROR) is UNALLOCATED
  if (((w >> 31) & 1U) == 0U && ((w >> 15) & 1U) != 0U) return false;  // 32-bit imm6 >= 32
  return true;
}
constexpr bool is_add_sub_extended(uint32_t w) {
  if (masked(w, 0x1fe00000U) != 0x0b200000U) return false;  // opt (bits 23:22) must be 00
  if (((w >> 10) & 7U) > 4U) return false;  // imm3 > 4 is UNALLOCATED
  return true;
}
using hex::arm64::is_logic_imm;
constexpr bool is_logic_shifted(uint32_t w) {
  if (masked(w, 0x1f000000U) != 0x0a000000U) return false;
  if (((w >> 31) & 1U) == 0U && ((w >> 15) & 1U) != 0U) return false;  // 32-bit imm6 >= 32
  return true;
}
constexpr bool is_move_wide(uint32_t w) {
  if (masked(w, 0x1f800000U) != 0x12800000U) return false;
  const uint32_t opc = (w >> 29) & 3U;
  if (opc == 1U) return false;
  const bool is64 = ((w >> 31) & 1U) != 0U;
  const uint32_t hw = (w >> 21) & 3U;
  return is64 || hw < 2U;
}
using hex::arm64::is_bitfield;
constexpr bool is_dp3(uint32_t w) {
  if (masked(w, 0x7f000000U) != 0x1b000000U) return false;  // op54 (bits 30:29) must be 00
  const bool sf = ((w >> 31) & 1U) != 0U;
  const uint32_t op31 = (w >> 21) & 7U;
  if (!sf && op31 != 0U) return false;  // 32-bit only allocates op31==0 (MADD/MSUB)
  return true;
}
constexpr bool is_dp2(uint32_t w) { return masked(w, 0x7fe00000U) == 0x1ac00000U; }
using hex::arm64::is_cond_select;
constexpr bool is_cond_compare(uint32_t w) { return masked(w, 0x3fe00410U) == 0x3a400000U; }

// PR #10194 DEC-R11-001. 0x1ea00800 has no scalar precision, and
// 0x1e3fc000 has a reserved opcode. See test_arm64_decode_native.cpp.
constexpr uint32_t fp_type(uint32_t w) { return (w >> 22) & 3U; }
constexpr bool is_fp_cond_select(uint32_t w) { return masked(w, 0xff200c00U) == 0x1e200c00U && fp_type(w) != 2; }
constexpr bool is_fp_dp2(uint32_t w) { return masked(w, 0xff200c00U) == 0x1e200800U && fp_type(w) != 2; }
constexpr bool is_fp_dp3(uint32_t w) { return masked(w, 0xff000000U) == 0x1f000000U && fp_type(w) != 2; }
constexpr bool is_fp_dp1(uint32_t w) {
  if (masked(w, 0xff207c00U) != 0x1e204000U || fp_type(w) == 2) return false;
  const unsigned op = (w >> 15) & 63U;
  if (op == 6) return fp_type(w) == 1; // BFCVT
  if (op >= 4 && op <= 7) return op - 4 != fp_type(w); // FCVT
  return op != 13 && (op < 16 || (op <= 19 && fp_type(w) != 3));
}
constexpr bool is_fp_compare(uint32_t w) {
  return masked(w, 0xff20fc07U) == 0x1e202000U && fp_type(w) != 2 &&
         (!(w & 8U) || reg_rm(w) == 0);
}
constexpr bool is_fp_to_int(uint32_t w) {
  if (masked(w, 0x7f20fc00U) != 0x1e200000U) return false;
  const unsigned op = (w >> 16) & 31U;
  const unsigned sf = w >> 31;
  if (fp_type(w) == 2) return sf && (op == 14 || op == 15); // FMOV D[1]
  if (op == 30) return !sf && fp_type(w) == 1; // FJCVTZS
  if (op == 6 || op == 7) return fp_type(w) == 3 || sf == fp_type(w);
  return op < 6 || (op & 7U) < 2;
}
constexpr bool is_fp_imm(uint32_t w) { return masked(w, 0xff201fe0U) == 0x1e201000U && fp_type(w) != 2; }
constexpr bool is_fp_fixed_convert(uint32_t w) {
  if (masked(w, 0x7f200000U) != 0x1e000000U || fp_type(w) == 2) return false;
  const unsigned op = (w >> 16) & 30U;
  return (op == 2 || op == 24) && ((w >> 31) || ((w >> 10) & 63U) >= 32);
}
constexpr bool is_simd_scalar_int_float_convert(uint32_t w) {
  return masked(w, 0xdf3ffc00U) == 0x5e21d800U;
}
// ARM64-R1D1-002: 0x5ac02420 is reserved, not a shift. Share the
// opcode and opcode2 checks with GP analysis (test_arm64_decode_native).
using hex::arm64::is_one_source_bit_op;
using hex::arm64::is_cssc_unary;
using hex::arm64::is_cssc_reg;
using hex::arm64::is_cssc_imm;

constexpr bool is_multiply(uint32_t w) {
  if (!is_dp3(w)) return false;
  const uint32_t op31 = (w >> 21) & 7U;
  const uint32_t o0 = (w >> 15) & 1U;
  if (op31 == 0U || op31 == 1U || op31 == 5U) return true;
  if (op31 == 2U || op31 == 6U) return o0 == 0U;
  return false;
}

constexpr bool is_divide(uint32_t w) {
  if (!is_dp2(w)) return false;
  const uint32_t opcode = (w >> 10) & 0x3fU;
  return opcode == 2U || opcode == 3U;
}

constexpr bool is_shift_op(uint32_t w) {
  if (is_bitfield(w)) return true;
  if (!is_dp2(w)) return false;
  const uint32_t opcode = (w >> 10) & 0x3fU;
  return opcode >= 8U && opcode <= 11U;
}

constexpr bool is_fp_mul_div(uint32_t w) {
  if (!is_fp_dp2(w)) return is_fp_dp3(w);
  const uint32_t opcode = (w >> 12) & 0xfU;
  return opcode == 0U || opcode == 1U || opcode == 8U;
}

constexpr bool is_fp_add_sub(uint32_t w) {
  if (!is_fp_dp2(w)) return false;
  const uint32_t opcode = (w >> 12) & 0xfU;
  return opcode >= 2U && opcode <= 7U;  // DEC-D2-005 includes FMAXNM/FMINNM
}

constexpr bool is_simd(uint32_t w) {
  if (masked(w, 0x9f000000U) == 0x0e000000U) return true;  // AdvSIMD vector / AES
  if (masked(w, 0x9f000000U) == 0x0f000000U) return true;  // AdvSIMD vector imm
  if (masked(w, 0xde000000U) == 0x5e000000U) return true;  // AdvSIMD scalar / SHA1 / SHA256
  if (masked(w, 0xff000000U) == 0xce000000U) return true;  // Crypto SHA512 / SHA3 / SM3 / SM4
  return false;
}

// ARM64-R1D3-005: HVC/SMC are exception calls, like SVC. HLT
// stops execution like BRK (0xd4400020, test_arm64_decode_native).
constexpr bool is_hlt(uint32_t w) { return masked(w, 0xffe0001fU) == 0xd4400000U; }
constexpr bool is_exception_call(uint32_t w) {
  return masked(w, 0xffe0001cU) == 0xd4000000U && (w & 3U);
}

// ARM64-R1D3-006: decode only the fixed SVE contiguous LD1W/ST1W
// and SME ZERO/FMOPA (S/D) classes. 0xa540a020 is a predicated
// load, with a runtime VL, not a fixed-size load (test_arm64_decode_native).
constexpr bool is_ld1w(uint32_t w) { return masked(w, 0xfff0e000U) == 0xa540a000U; }
constexpr bool is_st1w(uint32_t w) { return masked(w, 0xfff0e000U) == 0xe540e000U; }
constexpr bool is_zero_za(uint32_t w) { return masked(w, 0xffffff00U) == 0xc0080000U; }
constexpr bool is_fmopa(uint32_t w) {
  return masked(w, 0xffe0001cU) == 0x80800000U || masked(w, 0xffe00018U) == 0x80c00000U;
}

constexpr bool is_system(uint32_t w) { return masked(w, 0xffc00000U) == 0xd5000000U; }

constexpr bool is_adc_sbc(uint32_t w) { return masked(w, 0x1fe0fc00U) == 0x1a000000U; }

constexpr bool is_extr(uint32_t w) {
  if (masked(w, 0x7fa00000U) != 0x13800000U) return false;
  const uint32_t sf = (w >> 31) & 1U;
  const uint32_t n_bit = (w >> 22) & 1U;
  if (sf != n_bit) return false;
  return sf != 0U || ((w >> 10) & 0x3fU) < 32U;
}

using hex::arm64::is_ldapur_stlur_insn;
using hex::arm64::is_ldraa_ldrab_insn;
using hex::arm64::is_neon_struct_ldst;
using hex::arm64::NeonStructInfo;
using hex::arm64::decode_neon_struct;

// PR #10194 DEC-004 (test_arm64_decode_native.cpp). 0xc8c00000 is
// unallocated. Check the fixed fields before reporting *any* memory effect.
constexpr bool valid_exclusive_or_cas(uint32_t w) {
  const bool ordered = (w & (1U << 23)) != 0;
  const bool load = (w & (1U << 22)) != 0;
  const bool pair = (w & (1U << 21)) != 0;
  const bool rt2_fixed = ((w >> 10) & 31U) == 31U;
  const bool rs_fixed = reg_rm(w) == 31U;
  if (ordered) return rt2_fixed && (pair || rs_fixed); // CAS or LD(A)R/ST(L)R
  if (pair && (w >> 30) < 2U) {
    return rt2_fixed && ((reg_rm(w) | reg_rd(w)) & 1U) == 0U; // CASP starts at even registers
  }
  return (pair || rt2_fixed) && (!load || rs_fixed);
}

constexpr uint8_t classify_memory_kind(uint32_t w) {
  if (hex::arm64::is_ldapr_insn(w) || is_ldapur_stlur_insn(w)) return HEX_ARM64_KIND_ATOMIC;
  if (is_ldraa_ldrab_insn(w)) return HEX_ARM64_KIND_LOAD;
  if (is_neon_struct_ldst(w)) {
    const NeonStructInfo ni = decode_neon_struct(w);
    if (!ni.valid) return HEX_ARM64_KIND_OTHER;
    return ni.is_load ? HEX_ARM64_KIND_LOAD : HEX_ARM64_KIND_STORE;
  }
  const uint32_t atomic_class = masked(w, 0x3f000000U);
  if (atomic_class == 0x08000000U)
    return valid_exclusive_or_cas(w) ? HEX_ARM64_KIND_ATOMIC : HEX_ARM64_KIND_OTHER;
  if (atomic_class == 0x38000000U && ((w >> 21) & 1U) == 1U && ((w >> 10) & 3U) == 0U) {
    if (((w >> 12) & 0xfU) < 9U) return HEX_ARM64_KIND_ATOMIC;
  }
  if (masked(w, 0x3a000000U) == 0x28000000U) {
    const uint32_t opc = (w >> 30) & 3U;
    const bool vector = ((w >> 26) & 1U) == 1U;
    const uint32_t index = (w >> 23) & 3U;
    if (opc == 3U || (index == 0U && !vector && opc == 1U)) return HEX_ARM64_KIND_OTHER;
    return ((w >> 22) & 1U) == 1U ? HEX_ARM64_KIND_LOAD : HEX_ARM64_KIND_STORE;
  }
  if (masked(w, 0x3b000000U) == 0x39000000U) {
    if (!single_transfer_size_opc_valid(w) || is_prefetch_immediate(w)) {
      return HEX_ARM64_KIND_OTHER;
    }
    return transfer_is_load(w) ? HEX_ARM64_KIND_LOAD : HEX_ARM64_KIND_STORE;
  }
  if (masked(w, 0x3b200000U) == 0x38000000U) {
    if (!single_transfer_size_opc_valid(w) ||
        is_single_transfer_prefetch_bits(w) ||
        (((w >> 26) & 1U) == 1U && ((w >> 10) & 3U) == 2U)) {
      return HEX_ARM64_KIND_OTHER;
    }
    return transfer_is_load(w) ? HEX_ARM64_KIND_LOAD : HEX_ARM64_KIND_STORE;
  }
  if (masked(w, 0x3b200c00U) == 0x38200800U) {
    if (((w >> 14) & 1U) == 0U ||
        !single_transfer_size_opc_valid(w) ||
        is_single_transfer_prefetch_bits(w)) {
      return HEX_ARM64_KIND_OTHER;
    }
    return transfer_is_load(w) ? HEX_ARM64_KIND_LOAD : HEX_ARM64_KIND_STORE;
  }
  return HEX_ARM64_KIND_OTHER;
}

constexpr uint8_t make_ordering(bool acq, bool rel) {
  if (acq) return rel ? HEX_ARM64_ORDER_ACQ_REL : HEX_ARM64_ORDER_ACQUIRE;
  return rel ? HEX_ARM64_ORDER_RELEASE : HEX_ARM64_ORDER_RELAXED;
}

// ── Compact freestanding text formatter ──────────────────────────────────────

struct StrBuf {
  char* dst;
  size_t cap;
  size_t len;

  void init(char* buf, size_t capacity) {
    dst = buf;
    cap = capacity;
    len = 0;
    if (cap > 0) dst[0] = '\0';
  }

  void push(char c) {
    if (len + 1 < cap) {
      dst[len++] = c;
      dst[len] = '\0';
    }
  }

  void append(const char* s) {
    if (!s) return;
    while (*s != '\0') push(*s++);
  }

  void append_u64_dec(uint64_t v) {
    char tmp[24];
    size_t n = 0;
    if (v == 0) {
      push('0');
      return;
    }
    while (v > 0 && n < sizeof(tmp)) {
      tmp[n++] = static_cast<char>('0' + (v % 10ULL));
      v /= 10ULL;
    }
    while (n > 0) push(tmp[--n]);
  }

  void append_u64_hex(uint64_t v) {
    static constexpr char kHex[] = "0123456789abcdef";
    char tmp[16];
    size_t n = 0;
    if (v == 0) {
      push('0');
      return;
    }
    while (v > 0 && n < sizeof(tmp)) {
      tmp[n++] = kHex[v & 0xfULL];
      v >>= 4;
    }
    while (n > 0) push(tmp[--n]);
  }

  void append_imm_hex(uint64_t v) {
    append("#0x");
    append_u64_hex(v);
  }

  void append_signed_imm_hex(int64_t v) {
    if (v < 0) {
      append("#-0x");
      const uint64_t mag = 0ULL - static_cast<uint64_t>(v);
      append_u64_hex(mag);
    } else {
      append("#0x");
      append_u64_hex(static_cast<uint64_t>(v));
    }
  }

  void append_gp_reg(uint8_t r, bool is64, bool sp_for_31) {
    if (r == 31U) {
      if (sp_for_31) {
        append(is64 ? "sp" : "wsp");
      } else {
        append(is64 ? "xzr" : "wzr");
      }
      return;
    }
    push(is64 ? 'x' : 'w');
    append_u64_dec(r);
  }

  void append_fp_reg(uint8_t r, uint8_t size_bytes) {
    char p = 'd';
    if (size_bytes == 1) p = 'b';
    else if (size_bytes == 2) p = 'h';
    else if (size_bytes == 4) p = 's';
    else if (size_bytes == 8) p = 'd';
    else if (size_bytes == 16) p = 'q';
    push(p);
    append_u64_dec(r);
  }

  // Exact integer formatting of ARM64 VFPExpandImm(imm8) for all 256 encodings.
  // Value = (-1)^sign * (16 + frac4) * 2^(e - 4) = (-1)^sign * ((16 + frac4) << (e + 3)) / 128,
  // where e in [-3, 4], so 10^7 / 128 = 78125 gives exact 7-decimal-place expansion.
  void append_fmov_imm8(uint32_t imm8) {
    if (((imm8 >> 7) & 1U) != 0U) push('-');
    const uint32_t b6 = (imm8 >> 6) & 1U;
    const uint32_t b54 = (imm8 >> 4) & 3U;
    const uint32_t frac4 = imm8 & 0xfU;
    const uint32_t shift = (b6 == 0U) ? (4U + b54) : b54;  // e + 3 in [0, 7]
    const uint64_t num = static_cast<uint64_t>(16U + frac4) << shift;
    append_u64_dec(num >> 7);
    push('.');
    uint64_t frac = (num & 127ULL) * 78125ULL;
    char digits[7];
    for (int i = 6; i >= 0; --i) {
      digits[i] = static_cast<char>('0' + (frac % 10ULL));
      frac /= 10ULL;
    }
    int last = 6;
    while (last > 0 && digits[last] == '0') --last;
    for (int i = 0; i <= last; ++i) push(digits[i]);
  }
};

constexpr const char* kCondNames[16] = {
    "eq", "ne", "hs", "lo", "mi", "pl", "vs", "vc",
    "hi", "ls", "ge", "lt", "gt", "le", "al", "nv",
};

constexpr const char* kShiftNames[4] = {"lsl", "lsr", "asr", "ror"};
constexpr const char* kExtNames[8] = {
    "uxtb", "uxth", "uxtw", "uxtx", "sxtb", "sxth", "sxtw", "sxtx",
};

void format_mem_bracket(StrBuf& ops, uint8_t base, uint8_t mode, bool has_disp, int64_t disp) {
  ops.push('[');
  ops.append_gp_reg(base, true, true);
  if (mode == HEX_ARM64_MEM_MODE_POST) {
    ops.push(']');
    if (has_disp) {
      ops.append(", ");
      ops.append_signed_imm_hex(disp);
    }
  } else if (mode == HEX_ARM64_MEM_MODE_PRE) {
    if (has_disp) {
      ops.append(", ");
      ops.append_signed_imm_hex(disp);
    }
    ops.append("]!");
  } else {
    if (has_disp && disp != 0) {
      ops.append(", ");
      ops.append_signed_imm_hex(disp);
    }
    ops.push(']');
  }
}

// ARM64-R2D3-002: 0xd5034fdf writes DAIFSet, not a register.
// Keep op0=0 immediate, op0=1 SYS and op0>=2 register transfers
// distinct. Unknown system registers use architectural generic spelling.
// See test_arm64_decode_native.
void format_system(uint32_t w, StrBuf& mn, StrBuf& ops) {
  const bool read = (w >> 21) & 1U;
  const unsigned op0 = (w >> 19) & 3U, op1 = (w >> 16) & 7U;
  const unsigned cn = (w >> 12) & 15U, cm = (w >> 8) & 15U, op2 = (w >> 5) & 7U;
  if (!op0) {
    if (read || cn != 4 || reg_rd(w) != 31) return;
    unsigned imm;
    const char* name = hex::arm64::pstate_field(w, imm);
    if (!name) return;
    mn.append("msr");
    ops.append(name);
    ops.append(", ");
    ops.append_imm_hex(imm);
    return;
  }
  mn.append(op0 == 1 ? (read ? "sysl" : "sys") : (read ? "mrs" : "msr"));
  if (read) {
    ops.append_gp_reg(reg_rd(w), true, false);
    ops.append(", ");
  }
  if (op0 == 1) {
    ops.push('#'); ops.append_u64_dec(op1);
    ops.append(", c"); ops.append_u64_dec(cn);
    ops.append(", c"); ops.append_u64_dec(cm);
    ops.append(", #"); ops.append_u64_dec(op2);
  } else {
    switch (w & 0x1fffe0U) {
      case 0x1bd040: ops.append("tpidr_el0"); break;
      case 0x1b4200: ops.append("nzcv"); break;
      case 0x1b4220: ops.append("daif"); break;
      case 0x1b4400: ops.append("fpcr"); break;
      case 0x1b4420: ops.append("fpsr"); break;
      default:
        ops.push('s'); ops.append_u64_dec(op0);
        ops.push('_'); ops.append_u64_dec(op1);
        ops.append("_c"); ops.append_u64_dec(cn);
        ops.append("_c"); ops.append_u64_dec(cm);
        ops.push('_'); ops.append_u64_dec(op2);
    }
  }
  if (!read && (op0 != 1 || reg_rd(w) != 31U)) {
    ops.append(", ");
    ops.append_gp_reg(reg_rd(w), true, false);
  }
}

void format_instruction_text(const HexArm64Decoded& d, char mn_out[16], char ops_out[64]) {
  const uint32_t w = d.word;
  StrBuf mn;
  StrBuf ops;
  mn.init(mn_out, 16);
  ops.init(ops_out, 64);

  if (w == 0xd503201fU) { mn.append("nop"); return; }
  if (w == 0xd50320ffU) { mn.append("xpaclri"); return; }
  if (w == 0xd50324ffU) { mn.append("pacm"); return; }
  if (masked(w, 0xffffff1fU) == 0xd503231fU) {
    static constexpr const char* kPacHint3[8] = {
        "paciaz", "paciasp", "pacibz", "pacibsp",
        "autiaz", "autiasp", "autibz", "autibsp",
    };
    mn.append(kPacHint3[(w >> 5) & 7U]);
    return;
  }
  if (masked(w, 0xffffff3fU) == 0xd503211fU) {
    static constexpr const char* kPacHint1[4] = {
        "pacia1716", "pacib1716", "autia1716", "autib1716",
    };
    mn.append(kPacHint1[(w >> 6) & 3U]);
    return;
  }
  if (masked(w, 0xffffff3fU) == 0xd503241fU) {
    mn.append("bti");
    const uint32_t targets = (w >> 6) & 3U;
    if (targets == 1U) ops.append("c");
    else if (targets == 2U) ops.append("j");
    else if (targets == 3U) ops.append("jc");
    return;
  }
  if (masked(w, 0xfffff01fU) == 0xd503201fU) {
    mn.append("hint");
    ops.append_imm_hex((w >> 5) & 0x7fU);
    return;
  }
  if (masked(w, 0xffe0001fU) == 0xd4200000U) {
    mn.append("brk");
    ops.append_imm_hex((w >> 5) & 0xffffU);
    return;
  }
  if (is_exception_call(w) || is_hlt(w)) {
    static constexpr const char* names[] = {"hlt", "svc", "hvc", "smc"};
    mn.append(names[w & 3U]);
    ops.append_imm_hex((w >> 5) & 0xffffU);
    return;
  }
  if (masked(w, 0xffff0000U) == 0x00000000U) {
    mn.append("udf");
    ops.append_imm_hex(w & 0xffffU);
    return;
  }

  // Branches / Calls / Returns
  if (is_branch_imm(w) || is_call_imm(w)) {
    mn.append(is_call_imm(w) ? "bl" : "b");
    ops.append_imm_hex(d.target);
    return;
  }
  if (masked(w, 0xff000010U) == 0x54000000U) {
    mn.append("b.");
    mn.append(kCondNames[w & 0xfU]);
    ops.append_imm_hex(d.target);
    return;
  }
  if (masked(w, 0x7e000000U) == 0x34000000U) {
    const bool sf = ((w >> 31) & 1U) != 0U;
    const bool nz = ((w >> 24) & 1U) != 0U;
    mn.append(nz ? "cbnz" : "cbz");
    ops.append_gp_reg(reg_rd(w), sf, false);
    ops.append(", ");
    ops.append_imm_hex(d.target);
    return;
  }
  if (masked(w, 0x7e000000U) == 0x36000000U) {
    const uint32_t b5 = (w >> 31) & 1U;
    const uint32_t b40 = (w >> 19) & 0x1fU;
    const uint32_t bit = (b5 << 5) | b40;
    const bool nz = ((w >> 24) & 1U) != 0U;
    mn.append(nz ? "tbnz" : "tbz");
    ops.append_gp_reg(reg_rd(w), b5 != 0U, false);
    ops.append(", #");
    ops.append_u64_dec(bit);
    ops.append(", ");
    ops.append_imm_hex(d.target);
    return;
  }
  if (masked(w, 0xfffffc1fU) == 0xd65f0000U) {
    mn.append("ret");
    const uint8_t rn = reg_rn(w);
    if (rn != 30U) ops.append_gp_reg(rn, true, false);
    return;
  }
  if (masked(w, 0xfffffbffU) == 0xd65f0bffU) {
    mn.append(((w >> 10) & 1U) ? "retab" : "retaa");
    return;
  }
  if (w == 0xd69f03e0U) { mn.append("eret"); return; }
  if (masked(w, 0xfffffbffU) == 0xd69f0bffU) {
    mn.append(((w >> 10) & 1U) ? "eretab" : "eretaa");
    return;
  }
  if (masked(w, 0xfffffbe0U) == 0xd65f0be0U) {
    // ARM64-R2D3-001: llvm-mc-18 accepts RETAASPPC X16 for
    // 0xd65f0bf0. Preserve the register operand (test_arm64_decode_native).
    mn.append(((w >> 10) & 1U) ? "retabsppc" : "retaasppc");
    ops.append_gp_reg(reg_rd(w), true, false);
    return;
  }
  if (is_ret_sppc_imm(w)) {
    mn.append(((w >> 21) & 1U) ? "retabsppc" : "retaasppc");
    ops.append_imm_hex(d.target);
    return;
  }
  if (masked(w, 0xfffffc1fU) == 0xd61f0000U) {
    mn.append("br");
    ops.append_gp_reg(reg_rn(w), true, false);
    return;
  }
  if (masked(w, 0xfffff81fU) == 0xd61f081fU) {
    mn.append(((w >> 10) & 1U) ? "brabz" : "braaz");
    ops.append_gp_reg(reg_rn(w), true, false);
    return;
  }
  if (masked(w, 0xfffff800U) == 0xd71f0800U) {
    mn.append(((w >> 10) & 1U) ? "brab" : "braa");
    ops.append_gp_reg(reg_rn(w), true, false);
    ops.append(", ");
    ops.append_gp_reg(reg_rd(w), true, true);
    return;
  }
  if (masked(w, 0xfffffc1fU) == 0xd63f0000U) {
    mn.append("blr");
    ops.append_gp_reg(reg_rn(w), true, false);
    return;
  }
  if (masked(w, 0xfffff81fU) == 0xd63f081fU) {
    mn.append(((w >> 10) & 1U) ? "blrabz" : "blraaz");
    ops.append_gp_reg(reg_rn(w), true, false);
    return;
  }
  if (masked(w, 0xfffff800U) == 0xd73f0800U) {
    mn.append(((w >> 10) & 1U) ? "blrab" : "blraa");
    ops.append_gp_reg(reg_rn(w), true, false);
    ops.append(", ");
    ops.append_gp_reg(reg_rd(w), true, true);
    return;
  }
  if (masked(w, 0xffffe000U) == 0xdac10000U) {
    static constexpr const char* kPac1Src[8] = {
        "pacia", "pacib", "pacda", "pacdb",
        "autia", "autib", "autda", "autdb",
    };
    mn.append(kPac1Src[(w >> 10) & 7U]);
    ops.append_gp_reg(reg_rd(w), true, false);
    ops.append(", ");
    ops.append_gp_reg(reg_rn(w), true, true);
    return;
  }
  if (masked(w, 0xffffe3e0U) == 0xdac123e0U) {
    static constexpr const char* kPac1SrcZ[8] = {
        "paciza", "pacizb", "pacdza", "pacdzb",
        "autiza", "autizb", "autdza", "autdzb",
    };
    mn.append(kPac1SrcZ[(w >> 10) & 7U]);
    ops.append_gp_reg(reg_rd(w), true, false);
    return;
  }
  if (masked(w, 0xfffffbe0U) == 0xdac143e0U) {
    mn.append(((w >> 10) & 1U) ? "xpacd" : "xpaci");
    ops.append_gp_reg(reg_rd(w), true, false);
    return;
  }
  if (masked(w, 0xfffffbffU) == 0xdac1a3feU) {
    mn.append(((w >> 10) & 1U) ? "pacibsppc" : "paciasppc");
    return;
  }
  if (masked(w, 0xffe0fc00U) == 0x9ac03000U) {
    mn.append("pacga");
    ops.append_gp_reg(reg_rd(w), true, false);
    ops.append(", ");
    ops.append_gp_reg(reg_rn(w), true, false);
    ops.append(", ");
    ops.append_gp_reg(reg_rm(w), true, true);
    return;
  }
  if (masked(w, 0xff200400U) == 0xf8200400U) {
    mn.append(((w >> 23) & 1U) ? "ldrab" : "ldraa");
    ops.append_gp_reg(reg_rd(w), true, false);
    ops.append(", [");
    ops.append_gp_reg(reg_rn(w), true, true);
    const uint32_t s = (w >> 22) & 1U;
    const uint32_t imm9 = (w >> 12) & 0x1ffU;
    const int64_t disp = sign_extend((s << 9U) | imm9, 10U) * 8;
    const bool wb = ((w >> 11) & 1U) != 0U;
    if (disp != 0) {
      ops.append(", ");
      ops.append_signed_imm_hex(disp);
    }
    ops.push(']');
    if (wb) ops.push('!');
    return;
  }

  // ADR / ADRP
  if (d.has_pc_rel) {
    mn.append(d.pc_rel.page ? "adrp" : "adr");
    ops.append_gp_reg(d.pc_rel.reg, true, false);
    ops.append(", ");
    ops.append_imm_hex(d.pc_rel.value);
    return;
  }

  // Move wide (MOVZ / MOVN / MOVK)
  if (is_move_wide(w)) {
    const uint32_t opc = (w >> 29) & 3U;
    const bool sf = ((w >> 31) & 1U) != 0U;
    const uint32_t hw = (w >> 21) & 3U;
    const uint32_t imm16 = (w >> 5) & 0xffffU;
    if (opc == 0U || opc == 2U || opc == 3U) {
      mn.append(opc == 0U ? "movn" : (opc == 2U ? "movz" : "movk"));
      ops.append_gp_reg(reg_rd(w), sf, false);
      ops.append(", ");
      ops.append_imm_hex(imm16);
      if (hw != 0U) {
        ops.append(", lsl #");
        ops.append_u64_dec(static_cast<uint64_t>(hw) * 16ULL);
      }
      return;
    }
  }

  // ADD/SUB immediate (and CMP/CMN/MOV alias)
  if (is_add_sub_imm(w)) {
    const bool sf = ((w >> 31) & 1U) != 0U;
    const bool is_sub = ((w >> 30) & 1U) != 0U;
    const bool s_bit = ((w >> 29) & 1U) != 0U;
    const uint32_t shift = (w >> 22) & 1U;
    const uint32_t imm12 = (w >> 10) & 0xfffU;
    const uint8_t rn = reg_rn(w);
    const uint8_t rd = reg_rd(w);
    if (s_bit && rd == 31U) {
      mn.append(is_sub ? "cmp" : "cmn");
      ops.append_gp_reg(rn, sf, true);
      ops.append(", ");
      ops.append_imm_hex(imm12);
      if (shift != 0U) ops.append(", lsl #12");
      return;
    }
    if (!is_sub && !s_bit && imm12 == 0U && shift == 0U && (rd == 31U || rn == 31U)) {
      mn.append("mov");
      ops.append_gp_reg(rd, sf, true);
      ops.append(", ");
      ops.append_gp_reg(rn, sf, true);
      return;
    }
    mn.append(is_sub ? (s_bit ? "subs" : "sub") : (s_bit ? "adds" : "add"));
    ops.append_gp_reg(rd, sf, !s_bit);
    ops.append(", ");
    ops.append_gp_reg(rn, sf, true);
    ops.append(", ");
    ops.append_imm_hex(imm12);
    if (shift != 0U) ops.append(", lsl #12");
    return;
  }

  // ADD/SUB shifted register
  if (is_add_sub_shifted(w)) {
    const bool sf = ((w >> 31) & 1U) != 0U;
    const bool is_sub = ((w >> 30) & 1U) != 0U;
    const bool s_bit = ((w >> 29) & 1U) != 0U;
    const uint32_t sh = (w >> 22) & 3U;
    const uint32_t imm6 = (w >> 10) & 0x3fU;
    const uint8_t rd = reg_rd(w);
    const uint8_t rn = reg_rn(w);
    const uint8_t rm = reg_rm(w);
    if (s_bit && rd == 31U) {
      mn.append(is_sub ? "cmp" : "cmn");
      ops.append_gp_reg(rn, sf, false);
      ops.append(", ");
      ops.append_gp_reg(rm, sf, false);
    } else {
      mn.append(is_sub ? (s_bit ? "subs" : "sub") : (s_bit ? "adds" : "add"));
      ops.append_gp_reg(rd, sf, false);
      ops.append(", ");
      ops.append_gp_reg(rn, sf, false);
      ops.append(", ");
      ops.append_gp_reg(rm, sf, false);
    }
    if (imm6 != 0U) {
      ops.append(", ");
      ops.append(kShiftNames[sh]);
      ops.append(" #");
      ops.append_u64_dec(imm6);
    }
    return;
  }

  // ADD/SUB extended register
  if (is_add_sub_extended(w)) {
    const bool sf = ((w >> 31) & 1U) != 0U;
    const bool is_sub = ((w >> 30) & 1U) != 0U;
    const bool s_bit = ((w >> 29) & 1U) != 0U;
    const uint32_t opt = (w >> 13) & 7U;
    const uint32_t imm3 = (w >> 10) & 7U;
    const uint8_t rd = reg_rd(w);
    const uint8_t rn = reg_rn(w);
    const uint8_t rm = reg_rm(w);
    if (s_bit && rd == 31U) {
      mn.append(is_sub ? "cmp" : "cmn");
      ops.append_gp_reg(rn, sf, true);
    } else {
      mn.append(is_sub ? (s_bit ? "subs" : "sub") : (s_bit ? "adds" : "add"));
      ops.append_gp_reg(rd, sf, !s_bit);
      ops.append(", ");
      ops.append_gp_reg(rn, sf, true);
    }
    ops.append(", ");
    ops.append_gp_reg(rm, (opt & 3U) == 3U && sf, false);
    ops.append(", ");
    ops.append(kExtNames[opt]);
    if (imm3 != 0U) {
      ops.append(" #");
      ops.append_u64_dec(imm3);
    }
    return;
  }

  // Logical shifted register (including MOV alias)
  if (is_logic_shifted(w)) {
    const bool sf = ((w >> 31) & 1U) != 0U;
    const uint32_t opc = (w >> 29) & 3U;
    const uint32_t sh = (w >> 22) & 3U;
    const bool n_bit = ((w >> 21) & 1U) != 0U;
    const uint32_t imm6 = (w >> 10) & 0x3fU;
    const uint8_t rd = reg_rd(w);
    const uint8_t rn = reg_rn(w);
    const uint8_t rm = reg_rm(w);
    if (opc == 1U && !n_bit && rn == 31U && sh == 0U && imm6 == 0U) {
      mn.append("mov");
      ops.append_gp_reg(rd, sf, false);
      ops.append(", ");
      ops.append_gp_reg(rm, sf, false);
      return;
    }
    static constexpr const char* kLogicMn[4][2] = {
        {"and", "bic"}, {"orr", "orn"}, {"eor", "eon"}, {"ands", "bics"},
    };
    if (opc == 3U && !n_bit && rd == 31U) {
      mn.append("tst");
      ops.append_gp_reg(rn, sf, false);
      ops.append(", ");
      ops.append_gp_reg(rm, sf, false);
    } else {
      mn.append(kLogicMn[opc][n_bit ? 1 : 0]);
      ops.append_gp_reg(rd, sf, false);
      ops.append(", ");
      ops.append_gp_reg(rn, sf, false);
      ops.append(", ");
      ops.append_gp_reg(rm, sf, false);
    }
    if (imm6 != 0U) {
      ops.append(", ");
      ops.append(kShiftNames[sh]);
      ops.append(" #");
      ops.append_u64_dec(imm6);
    }
    return;
  }

  // Multiply / MADD / MSUB
  if (is_dp3(w) && ((w >> 21) & 7U) == 0U) {
    const bool sf = ((w >> 31) & 1U) != 0U;
    const bool o0 = ((w >> 15) & 1U) != 0U;
    const uint8_t ra = static_cast<uint8_t>((w >> 10) & 0x1fU);
    if (!o0 && ra == 31U) {
      mn.append("mul");
      ops.append_gp_reg(reg_rd(w), sf, false);
      ops.append(", ");
      ops.append_gp_reg(reg_rn(w), sf, false);
      ops.append(", ");
      ops.append_gp_reg(reg_rm(w), sf, false);
      return;
    }
    mn.append(o0 ? "msub" : "madd");
    ops.append_gp_reg(reg_rd(w), sf, false);
    ops.append(", ");
    ops.append_gp_reg(reg_rn(w), sf, false);
    ops.append(", ");
    ops.append_gp_reg(reg_rm(w), sf, false);
    ops.append(", ");
    ops.append_gp_reg(ra, sf, false);
    return;
  }

  if (d.kind == HEX_ARM64_KIND_LITERAL) {
    const unsigned opc = w >> 30;
    mn.append(!d.memory.vector && opc == 2 ? "ldrsw" : "ldr");
    if (d.memory.vector) ops.append_fp_reg(reg_rd(w), d.memory.size);
    else ops.append_gp_reg(reg_rd(w), opc != 0, false);
    ops.append(", ");
    ops.append_imm_hex(d.target);
    return;
  }

  if (d.has_memory && d.memory.atomic) {
    const HexArm64MemAccess& m = d.memory;
    const bool wide = m.element_size == 8U || m.sign_extend_to == 8U;
    auto operand = [&](uint8_t reg) {
      ops.append_gp_reg(reg, wide, false);
      ops.append(", ");
    };
    auto suffix = [&](bool acquire, bool release) {
      if (acquire) mn.push('a');
      if (release) mn.push('l');
    };
    // ARM64-MEM-006/007: 0xf8a1705f retains the encoded 'a' in
    // LDUMINA even though Rt=ZR drops the acquire semantics. Only
    // A=0 RMW forms have a store alias (test_arm64_decode_native).
    if (m.atomic_op >= HEX_ARM64_ATOMIC_LDADD && m.atomic_op <= HEX_ARM64_ATOMIC_SWP) {
      const bool a = (w & 0x00800000U) != 0;
      const bool alias = !a && m.result_reg == 31U && m.atomic_op != HEX_ARM64_ATOMIC_SWP;
      const char* name = hex_arm64_atomic_op_name(m.atomic_op);
      if (alias) mn.append("st");
      mn.append(alias ? name + 2 : name);
      suffix(a, m.release);
      operand(m.source_reg);
      if (!alias) operand(m.result_reg);
    } else if (m.rmw) {
      mn.append(hex_arm64_atomic_op_name(m.atomic_op));
      suffix(m.acquire, m.release);
      operand(m.compare_reg);
      if (m.pair) operand(m.compare_reg2);
      operand(m.value_reg);
      if (m.pair) operand(m.value_reg2);
    } else {
      // ARM64-R3D3-001 / HEX-AUDIT-R2-B-01: LDAPR post-index
      // transfers through the old base and renders the update after ']'.
      if (hex::arm64::is_ldapr_insn(w)) mn.append("ldapr");
      else if (is_ldapur_stlur_insn(w)) {
        mn.append(!m.load ? "stlur" : m.signed_ext ? "ldapurs" : "ldapur");
        if (m.signed_ext && m.size == 4U) mn.push('w');
      } else if (m.atomic_op == HEX_ARM64_ATOMIC_LDLAR || m.atomic_op == HEX_ARM64_ATOMIC_STLLR) {
        mn.append(hex_arm64_atomic_op_name(m.atomic_op));
      } else if (m.atomic_op == HEX_ARM64_ATOMIC_ACQ_LOAD || m.atomic_op == HEX_ARM64_ATOMIC_REL_STORE) {
        mn.append(m.load ? "ldar" : "stlr");
      } else {
        mn.append(m.load ? (m.acquire ? "ldax" : "ldx") : (m.release ? "stlx" : "stx"));
        mn.push(m.pair ? 'p' : 'r');
        if (m.has_status_reg) {
          ops.append_gp_reg(m.status_reg, false, false);
          ops.append(", ");
        }
      }
      operand(m.reg);
      if (m.pair) operand(m.reg2);
    }
    if (m.element_size == 1U) mn.push('b');
    if (m.element_size == 2U) mn.push('h');
    format_mem_bracket(ops, m.base, m.mode, m.has_disp != 0U, m.disp);
    return;
  }

  // Memory load/store (pair & scalar/SIMD immediate)
  if (d.has_memory && !d.memory.atomic) {
    const HexArm64MemAccess& m = d.memory;
    if (is_ldraa_ldrab_insn(w)) {
      const bool key_b = ((w >> 23) & 1U) != 0U;
      mn.append(key_b ? "ldrab" : "ldraa");
      ops.append_gp_reg(m.reg, true, false);
      ops.append(", ");
      format_mem_bracket(ops, m.base, m.mode, m.has_disp != 0U, m.disp);
      return;
    }
    if (is_neon_struct_ldst(w)) {
      const NeonStructInfo ni = decode_neon_struct(w);
      if (ni.valid) {
        mn.append(ni.is_load ? "ld" : "st");
        mn.push(static_cast<char>('0' + ni.struct_n));
        if (ni.is_replicate) mn.push('r');
        const char elem_ch = ni.elem_size == 1U ? 'b'
                           : ni.elem_size == 2U ? 'h'
                           : ni.elem_size == 4U ? 's' : 'd';
        const uint8_t lanes = static_cast<uint8_t>((ni.is_q ? 16U : 8U) / ni.elem_size);
        ops.push('{');
        for (uint8_t i = 0U; i < ni.num_regs; ++i) {
          if (i > 0U) ops.append(", ");
          ops.push('v');
          ops.append_u64_dec((m.reg + i) & 31U);
          ops.push('.');
          if (!ni.is_single || ni.is_replicate) ops.append_u64_dec(lanes);
          ops.push(elem_ch);
        }
        ops.push('}');
        if (ni.is_single && !ni.is_replicate) {
          ops.push('[');
          ops.append_u64_dec(ni.lane_index);
          ops.push(']');
        }
        ops.append(", [");
        ops.append_gp_reg(m.base, true, true);
        ops.push(']');
        if (ni.is_post) {
          ops.append(", ");
          if (reg_rm(w) == 31U) {
            ops.append_imm_hex(ni.total_bytes);
          } else {
            ops.append_gp_reg(reg_rm(w), true, false);
          }
        }
        return;
      }
    }
    if (m.pair) {
      const bool non_temporal = ((w >> 23) & 3U) == 0U;
      if (m.tag) {
        mn.append("stgp");
      } else if (m.signed_ext) {
        mn.append("ldpsw");
      } else if (non_temporal) {
        mn.append(m.load ? "ldnp" : "stnp");
      } else {
        mn.append(m.load ? "ldp" : "stp");
      }
      if (m.vector) {
        ops.append_fp_reg(m.reg, m.element_size);
        ops.append(", ");
        ops.append_fp_reg(m.reg2, m.element_size);
      } else {
        const bool is64 = m.element_size == 8U || m.signed_ext != 0U;
        ops.append_gp_reg(m.reg, is64, false);
        ops.append(", ");
        ops.append_gp_reg(m.reg2, is64, false);
      }
      ops.append(", ");
      format_mem_bracket(ops, m.base, m.mode, m.has_disp != 0U, m.disp);
      return;
    }
    if (!m.prefetch && !m.indexed) {
      const bool is_unscaled_group = masked(w, 0x3b200000U) == 0x38000000U && m.mode == HEX_ARM64_MEM_MODE_OFFSET;
      const bool unprivileged = is_unscaled_group && ((w >> 10) & 3U) == 2U;
      const bool unscaled = is_unscaled_group && !unprivileged;
      const uint32_t opc = (w >> 22) & 3U;
      if (m.vector) {
        mn.append(unscaled ? (m.load ? "ldur" : "stur") : (m.load ? "ldr" : "str"));
        ops.append_fp_reg(m.reg, m.size);
      } else {
        const bool is_signed_load = m.load && (opc == 2U || opc == 3U);
        if (m.size == 1U) {
          mn.append(unprivileged ? (m.load ? (is_signed_load ? "ldtrsb" : "ldtrb") : "sttrb")
                    : unscaled   ? (m.load ? (is_signed_load ? "ldursb" : "ldurb") : "sturb")
                                 : (m.load ? (is_signed_load ? "ldrsb" : "ldrb") : "strb"));
        } else if (m.size == 2U) {
          mn.append(unprivileged ? (m.load ? (is_signed_load ? "ldtrsh" : "ldtrh") : "sttrh")
                    : unscaled   ? (m.load ? (is_signed_load ? "ldursh" : "ldurh") : "sturh")
                                 : (m.load ? (is_signed_load ? "ldrsh" : "ldrh") : "strh"));
        } else if (m.size == 4U && is_signed_load) {
          mn.append(unprivileged ? "ldtrsw" : (unscaled ? "ldursw" : "ldrsw"));
        } else {
          mn.append(unprivileged ? (m.load ? "ldtr" : "sttr")
                    : unscaled   ? (m.load ? "ldur" : "stur")
                                 : (m.load ? "ldr" : "str"));
        }
        const bool reg64 = (m.size == 8U) || (is_signed_load && opc == 2U);
        ops.append_gp_reg(m.reg, reg64, false);
      }
      ops.append(", ");
      format_mem_bracket(ops, m.base, m.mode, m.has_disp != 0U, m.disp);
      return;
    }
    if (!m.prefetch && m.indexed && masked(w, 0x3b200c00U) == 0x38200800U) {
      const uint32_t opc = (w >> 22) & 3U;
      if (m.vector) {
        mn.append(m.load ? "ldr" : "str");
        ops.append_fp_reg(m.reg, m.size);
      } else {
        const bool is_signed_load = m.load && (opc == 2U || opc == 3U);
        if (m.size == 1U) mn.append(m.load ? (is_signed_load ? "ldrsb" : "ldrb") : "strb");
        else if (m.size == 2U) mn.append(m.load ? (is_signed_load ? "ldrsh" : "ldrh") : "strh");
        else if (m.size == 4U && is_signed_load) mn.append("ldrsw");
        else mn.append(m.load ? "ldr" : "str");
        const bool reg64 = (m.size == 8U) || (is_signed_load && opc == 2U);
        ops.append_gp_reg(m.reg, reg64, false);
      }
      const uint32_t opt = m.option;
      const bool s_bit = ((w >> 12) & 1U) != 0U;
      const bool rm64 = (opt & 1U) != 0U;
      ops.append(", [");
      ops.append_gp_reg(m.base, true, true);
      ops.append(", ");
      ops.append_gp_reg(m.reg2, rm64, false);
      if (opt != 3U || s_bit) {
        ops.append(", ");
        ops.append(opt == 3U ? "lsl" : kExtNames[opt]);
        if (s_bit) {
          ops.append(" #");
          ops.append_u64_dec(static_cast<uint64_t>(m.disp));
        }
      }
      ops.push(']');
      return;
    }
  }

  // FMOV (scalar, immediate): 000 11110 ftype(2) 1 imm8(8) 100 00000 Rd(5)
  if (masked(w, 0xff201fe0U) == 0x1e201000U) {
    const uint32_t ftype = (w >> 22) & 3U;
    if (ftype == 0U || ftype == 1U || ftype == 3U) {
      const uint32_t imm8 = (w >> 13) & 0xffU;
      const uint8_t size_bytes = (ftype == 0U) ? 4U : ((ftype == 1U) ? 8U : 2U);
      mn.append("fmov");
      ops.append_fp_reg(reg_rd(w), size_bytes);
      ops.append(", #");
      ops.append_fmov_imm8(imm8);
      return;
    }
  }

  if (is_system(w)) {
    format_system(w, mn, ops);
    return;
  }
  if (is_cssc_unary(w) || is_cssc_reg(w) || is_cssc_imm(w)) {
    static constexpr const char* unary[] = {"ctz", "cnt", "abs"};
    static constexpr const char* minmax[] = {"smax", "umax", "smin", "umin"};
    const unsigned op = (w >> (is_cssc_imm(w) ? 18 : 10)) & 3U;
    mn.append(is_cssc_unary(w) ? unary[((w >> 10) & 63U) - 6] : minmax[op]);
    ops.append_gp_reg(reg_rd(w), w >> 31, false);
    ops.append(", ");
    ops.append_gp_reg(reg_rn(w), w >> 31, false);
    if (!is_cssc_unary(w)) ops.append(", ");
    if (is_cssc_reg(w)) ops.append_gp_reg(reg_rm(w), w >> 31, false);
    if (is_cssc_imm(w)) {
      const unsigned imm = (w >> 10) & 255U;
      ops.append_signed_imm_hex((op & 1U) ? imm : sign_extend(imm, 8));
    }
    return;
  }
  if (is_ld1w(w) || is_st1w(w)) {
    mn.append(is_ld1w(w) ? "ld1w" : "st1w");
    ops.append("{z"); ops.append_u64_dec(reg_rd(w));
    ops.append(".s}, p"); ops.append_u64_dec((w >> 10) & 7U);
    ops.append(is_ld1w(w) ? "/z, [" : ", [");
    ops.append_gp_reg(reg_rn(w), true, true);
    const int64_t offset = sign_extend((w >> 16) & 15U, 4);
    if (offset) {
      ops.append(", "); ops.append_signed_imm_hex(offset); ops.append(", mul vl");
    }
    ops.push(']');
    return;
  }
  if (masked(w, 0xff3ffc10U) == 0x2518e000U) {
    const unsigned pat = (w >> 5) & 31U;
    if (pat > 13 && pat < 29) return;
    mn.append("ptrue");
    ops.push('p'); ops.append_u64_dec(w & 15U);
    ops.push('.'); ops.push("bhsd"[(w >> 22) & 3U]);
    if (pat == 0) ops.append(", pow2");
    else if (pat == 29) ops.append(", mul4");
    else if (pat == 30) ops.append(", mul3");
    else if (pat != 31) {
      ops.append(", vl"); ops.append_u64_dec(pat <= 8 ? pat : 16U << (pat - 9));
    }
    return;
  }
  if (is_zero_za(w)) {
    mn.append("zero");
    if ((w & 255U) == 255U) { ops.append("{za}"); return; }
    ops.push('{');
    for (unsigned i = 0; i < 8; ++i) {
      if (!(w & (1U << i))) continue;
      if (w & ((1U << i) - 1U)) ops.append(", ");
      ops.append("za"); ops.append_u64_dec(i); ops.append(".d");
    }
    ops.push('}');
    return;
  }
  if (is_fmopa(w)) {
    const char* suffix = (w & 0x00400000U) ? ".d" : ".s";
    mn.append("fmopa");
    ops.append("za"); ops.append_u64_dec(w & 7U); ops.append(suffix);
    ops.append(", p"); ops.append_u64_dec((w >> 10) & 7U);
    ops.append("/m, p"); ops.append_u64_dec((w >> 13) & 7U);
    ops.append("/m, z"); ops.append_u64_dec(reg_rn(w)); ops.append(suffix);
    ops.append(", z"); ops.append_u64_dec(reg_rm(w)); ops.append(suffix);
    return;
  }

  // Unformatted valid instruction: leave mn/ops empty rather than misreporting as "udf".
}

}  // namespace

extern "C" {

uint8_t hex_arm64_kind_capability(uint8_t kind) {
  return kind < 27U ? kKindCapTable[kind] : static_cast<uint8_t>(HEX_ARM64_CAP_FALLBACK);
}

int32_t hex_arm64_is_pac_word(uint32_t w) {
  // ARMv8.3-A FEAT_PAuth (arm64e) Pointer Authentication instructions:
  // 1. Data-processing (1-source):
  //    PACIA/PACIB/PACDA/PACDB/AUTIA/AUTIB/AUTDA/AUTDB (Z=0, op3=0..7)
  if (masked(w, 0xffffe000U) == 0xdac10000U) return 1;
  //    PACIZA/PACIZB/PACDZA/PACDZB/AUTIZA/AUTIZB/AUTDZA/AUTDZB (Z=1, op3=0..7, Rn=31)
  if (masked(w, 0xffffe3e0U) == 0xdac123e0U) return 1;
  //    XPACI Xd / XPACD Xd
  if (masked(w, 0xfffffbe0U) == 0xdac143e0U) return 1;
  //    PACIASPPC / PACIBSPPC (FEAT_PAuth_LR)
  if (masked(w, 0xfffffbffU) == 0xdac1a3feU) return 1;
  // 2. Data-processing (2-source): PACGA Xd, Xn, Xm
  if (masked(w, 0xffe0fc00U) == 0x9ac03000U) return 1;
  // 3. HINT-space PAC/AUT/XPACLRI:
  //    PACIAZ/PACIASP/PACIBZ/PACIBSP/AUTIAZ/AUTIASP/AUTIBZ/AUTIBSP (CRm=3, op2=0..7)
  if (masked(w, 0xffffff1fU) == 0xd503231fU) return 1;
  //    PACIA1716/PACIB1716/AUTIA1716/AUTIB1716 (CRm=1, op2=0,2,4,6)
  if (masked(w, 0xffffff3fU) == 0xd503211fU) return 1;
  //    XPACLRI (CRm=0, op2=7) & PACM (FEAT_PAuth_LR)
  if (w == 0xd50320ffU || w == 0xd50324ffU) return 1;
  // 4. Authenticated branches & returns:
  //    RETAA / RETAB / RETAASPPCR / RETABSPPCR
  if (masked(w, 0xfffffbe0U) == 0xd65f0be0U) return 1;
  //    RETAASPPC / RETABSPPC (FEAT_PAuth_LR)
  if (is_ret_sppc_imm(w)) return 1;
  //    ERETAA / ERETAB
  if (masked(w, 0xfffffbffU) == 0xd69f0bffU) return 1;
  //    BRAAZ Xn / BRABZ Xn
  if (masked(w, 0xfffff81fU) == 0xd61f081fU) return 1;
  //    BLRAAZ Xn / BLRABZ Xn
  if (masked(w, 0xfffff81fU) == 0xd63f081fU) return 1;
  //    BRAA Xn, Xm / BRAB Xn, Xm
  if (masked(w, 0xfffff800U) == 0xd71f0800U) return 1;
  //    BLRAA Xn, Xm / BLRAB Xn, Xm
  if (masked(w, 0xfffff800U) == 0xd73f0800U) return 1;
  // 5. Authenticated loads: LDRAA / LDRAB
  if (masked(w, 0xff200400U) == 0xf8200400U) return 1;
  return 0;
}

int32_t hex_arm64_is_decompiler_supported(uint32_t w) {
  // arm64e PAC instructions are strictly fail-closed (never admitted to WASM decompiler)
  if (hex_arm64_is_pac_word(w) != 0) return 0;

  const uint8_t kind = hex_arm64_classify_word(w);

  // Frame prologue `stp x29, x30, [sp, #-N]!` and epilogue `ldp x29, x30, [sp], #N`
  if (kind == HEX_ARM64_KIND_STORE) {
    if (masked(w, 0xffc00000U) == 0xa9800000U &&
        reg_rd(w) == 29U && reg_rn(w) == 31U && ((w >> 10) & 0x1fU) == 30U &&
        sign_extend((w >> 15) & 0x7fU, 7U) < 0) {
      return 1;
    }
    return 0;
  }
  if (kind == HEX_ARM64_KIND_LOAD) {
    if (masked(w, 0xffc00000U) == 0xa8c00000U &&
        reg_rd(w) == 29U && reg_rn(w) == 31U && ((w >> 10) & 0x1fU) == 30U &&
        sign_extend((w >> 15) & 0x7fU, 7U) > 0) {
      return 1;
    }
    return 0;
  }

  if (hex_arm64_kind_capability(kind) != HEX_ARM64_CAP_DECOMP) return 0;

  if (kind == HEX_ARM64_KIND_NOP) {
    return w == 0xd503201fU ? 1 : 0;
  }
  if (kind == HEX_ARM64_KIND_RET) {
    // Only canonical `ret` (ret x30 == 0xd65f03c0); exclude `ret xN` (N!=30) and PAC RETAA/RETAB.
    return w == 0xd65f03c0U ? 1 : 0;
  }
  if (kind == HEX_ARM64_KIND_ARITH) {
    if (is_add_sub_imm(w)) {
      // Non-flag-setting ADD/SUB (immediate), shift <= 1 (LSL #0 or LSL #12)
      const uint32_t s_bit = (w >> 29) & 1U;
      const uint32_t shift = (w >> 22) & 3U;
      if (s_bit != 0U || shift > 1U) return 0;
      const uint8_t rd = reg_rd(w);
      const uint8_t rn = reg_rn(w);
      if (rd < 31U && rn < 31U) return 1;
      // Allow 64-bit SP frame prologue/epilogue: `sub sp, sp, #imm` / `add sp, sp, #imm`
      const uint32_t sf = (w >> 31) & 1U;
      return (sf == 1U && rd == 31U && rn == 31U) ? 1 : 0;
    }
    if (is_add_sub_shifted(w)) {
      // Unshifted ADD/SUB (shifted register): shift == 0 and imm6 == 0, non-SP GPRs
      if (((w >> 22) & 3U) != 0U || ((w >> 10) & 0x3fU) != 0U) return 0;
      return (reg_rd(w) < 31U && reg_rn(w) < 31U && reg_rm(w) < 31U) ? 1 : 0;
    }
    return 0;
  }
  if (kind == HEX_ARM64_KIND_MUL) {
    // Strict 2-operand MUL (MADD with op54==0, op31==0, o0==0, Ra==xzr/wzr (31)); exclude MSUB/MNEG/SMULL/UMULL
    if (!is_dp3(w)) return 0;
    const uint32_t op31 = (w >> 21) & 7U;
    const uint32_t o0 = (w >> 15) & 1U;
    const uint32_t ra = (w >> 10) & 0x1fU;
    return (op31 == 0U && o0 == 0U && ra == 31U &&
            reg_rd(w) < 31U && reg_rn(w) < 31U && reg_rm(w) < 31U)
               ? 1
               : 0;
  }
  if (kind == HEX_ARM64_KIND_MOVREG) {
    // Only ORR register move (group 5), excluding XZR/WZR and SP moves
    const uint32_t group = (w >> 25) & 0xfU;
    return (group == 5U && reg_rd(w) < 31U && reg_rm(w) < 31U) ? 1 : 0;
  }
  if (kind == HEX_ARM64_KIND_MOVIMM) {
    // Strict move-wide MOVZ (opc==2) only; exclude MOVN (opc==0), MOVK (opc==3), ORR (imm), FMOV (imm)
    const uint32_t op_group = (w >> 23) & 0x3fU;
    const uint32_t opc = (w >> 29) & 3U;
    return (op_group == 0x25U && opc == 2U && reg_rd(w) < 31U) ? 1 : 0;
  }
  if (kind == HEX_ARM64_KIND_LOGIC) {
    // Strict AND (opc==0) / EOR (opc==2) shifted register with N==0, shift==0, imm6==0; exclude ORR non-alias
    if (!is_logic_shifted(w)) return 0;
    const uint32_t opc = (w >> 29) & 3U;
    const uint32_t n_bit = (w >> 21) & 1U;
    const uint32_t shift = (w >> 22) & 3U;
    const uint32_t imm6 = (w >> 10) & 0x3fU;
    if ((opc != 0U && opc != 2U) || n_bit != 0U || shift != 0U || imm6 != 0U) return 0;
    return (reg_rd(w) < 31U && reg_rn(w) < 31U && reg_rm(w) < 31U) ? 1 : 0;
  }
  if (kind == HEX_ARM64_KIND_SHIFT) {
    // Variable shifts LSLV (op2=0x08), LSRV (op2=0x09), ASRV (op2=0x0a)
    if (!is_dp2(w) || ((w >> 30) & 1U) != 0U) return 0;
    const uint32_t op2 = (w >> 10) & 0x3fU;
    if (op2 < 0x08U || op2 > 0x0aU) return 0;
    return (reg_rd(w) < 31U && reg_rn(w) < 31U && reg_rm(w) < 31U) ? 1 : 0;
  }
  if (kind == HEX_ARM64_KIND_CMP) {
    // Integer CMP only: SUBS xzr/wzr, rn, #imm (shift<=1) or SUBS xzr/wzr, rn, rm (shift==0); exclude FCMP/CMN/TST
    if (is_add_sub_imm(w)) {
      const uint32_t op_s = (w >> 29) & 3U;  // op=1 (SUB), S=1 => 3
      const uint32_t shift = (w >> 22) & 3U;
      return (op_s == 3U && reg_rd(w) == 31U && shift <= 1U && reg_rn(w) < 31U) ? 1 : 0;
    }
    if (is_add_sub_shifted(w)) {
      const uint32_t op_s = (w >> 29) & 3U;
      const uint32_t shift = (w >> 22) & 3U;
      const uint32_t imm6 = (w >> 10) & 0x3fU;
      return (op_s == 3U && reg_rd(w) == 31U && shift == 0U && imm6 == 0U &&
              reg_rn(w) < 31U && reg_rm(w) < 31U)
                 ? 1
                 : 0;
    }
    return 0;
  }
  if (kind == HEX_ARM64_KIND_BRANCH) {
    // Intra-function unconditional B imm26 only; exclude indirect BR
    return is_branch_imm(w) ? 1 : 0;
  }
  if (kind == HEX_ARM64_KIND_CONDBR) {
    // B.cond (cond != 15) and CBZ/CBNZ; exclude TBZ/TBNZ
    if (masked(w, 0xff000010U) == 0x54000000U) {
      return (w & 0xfU) != 15U ? 1 : 0;
    }
    if (masked(w, 0x7e000000U) == 0x34000000U) {
      return reg_rd(w) < 31U ? 1 : 0;
    }
    return 0;
  }
  return 0;
}

const char* hex_arm64_kind_name(uint8_t kind) {
  static constexpr const char* kKindNames[27] = {
      "OTHER", "NOP", "ADRP", "MOVIMM", "MOVREG", "ARITH", "MUL", "DIV", "LOGIC",
      "SHIFT", "FARITH", "FMUL", "FCONV", "SIMD", "LOAD", "STORE", "CMP", "CONDBR",
      "BRANCH", "CALL", "INDCALL", "RET", "CSEL", "ATOMIC", "SYS", "TRAP", "LITERAL",
  };
  return kind < 27U ? kKindNames[kind] : "OTHER";
}

const char* hex_arm64_atomic_op_name(uint8_t atomic_op) {
  static constexpr const char* kAtomicOpNames[] = {
      "",
      "cas",
      "casp",
      "exclusive-load",
      "exclusive-store",
      "exclusive-load-pair",
      "exclusive-store-pair",
      "acquire-load",
      "release-store",
      "ldadd",
      "ldclr",
      "ldeor",
      "ldset",
      "ldsmax",
      "ldsmin",
      "ldumax",
      "ldumin",
      "swp", "ldlar", "stllr",
  };
  return atomic_op <= HEX_ARM64_ATOMIC_STLLR ? kAtomicOpNames[atomic_op] : "";
}

const char* hex_arm64_ordering_name(uint8_t ordering) {
  static constexpr const char* kOrderNames[] = {
      "relaxed", "acquire", "release", "acq_rel", "limited-acquire", "limited-release",
  };
  return ordering <= HEX_ARM64_ORDER_LIMITED_RELEASE ? kOrderNames[ordering] : "relaxed";
}

const char* hex_arm64_mem_mode_name(uint8_t mode) {
  static constexpr const char* kModeNames[4] = {
      "", "offset", "post", "pre",
  };
  return mode < 4U ? kModeNames[mode] : "";
}

int32_t hex_arm64_branch_imm26(uint32_t w, uint64_t pc, uint64_t* out_target) {
  if (!out_target) return 0;
  if (masked(w, 0x7c000000U) != 0x14000000U) return 0;
  const int64_t delta = sign_extend(w & 0x03ffffffU, 26) * 4LL;
  *out_target = add_signed_u64(pc, delta);
  return 1;
}

int32_t hex_arm64_cond_branch_target(uint32_t w, uint64_t pc, uint64_t* out_target) {
  if (!out_target) return 0;
  if (masked(w, 0xff000010U) == 0x54000000U || masked(w, 0x7e000000U) == 0x34000000U) {
    const int64_t delta = sign_extend((w >> 5) & 0x7ffffU, 19) * 4LL;
    *out_target = add_signed_u64(pc, delta);
    return 1;
  }
  if (masked(w, 0x7e000000U) == 0x36000000U) {
    const int64_t delta = sign_extend((w >> 5) & 0x3fffU, 14) * 4LL;
    *out_target = add_signed_u64(pc, delta);
    return 1;
  }
  return 0;
}

int32_t hex_arm64_literal_target(uint32_t w, uint64_t pc, uint64_t* out_target) {
  if (!out_target) return 0;
  if (masked(w, 0x3b000000U) != 0x18000000U) return 0;
  if (masked(w, 0xff000000U) == 0xdc000000U) return 0;  // UNALLOCATED opc=3, V=1
  const int64_t delta = sign_extend((w >> 5) & 0x7ffffU, 19) * 4LL;
  *out_target = add_signed_u64(pc, delta);
  return 1;
}

int32_t hex_arm64_word_target(uint32_t w, uint64_t pc, uint64_t* out_target) {
  // PR #10194 DEC-R10-003. 0x5500201f at 0x10000 references 0xfc00
  // as its authentication label (not a branch). See test_arm64_decode_native.cpp.
  if (out_target && is_ret_sppc_imm(w)) {
    *out_target = pc - (((w >> 5) & 0xffffU) << 2);
    return 1;
  }
  if (hex_arm64_branch_imm26(w, pc, out_target)) return 1;
  if (hex_arm64_cond_branch_target(w, pc, out_target)) return 1;
  return hex_arm64_literal_target(w, pc, out_target);
}

int32_t hex_arm64_pc_rel_target(uint32_t w, uint64_t pc, HexArm64PcRel* out) {
  if (!out) return 0;
  hex::mem_set(out, 0, sizeof(*out));
  if (masked(w, 0x1f000000U) != 0x10000000U) return 0;
  const uint32_t raw_imm = (((w >> 5) & 0x7ffffU) << 2) | ((w >> 29) & 3U);
  const int64_t imm = sign_extend(raw_imm, 21);
  out->valid = 1U;
  out->reg = reg_rd(w);
  if ((w & 0x80000000U) != 0U) {
    out->page = 1U;
    out->value = (pc & ~0xfffULL) + (static_cast<uint64_t>(imm) << 12);
  } else {
    out->page = 0U;
    out->value = add_signed_u64(pc, imm);
  }
  return 1;
}

int32_t hex_arm64_paired_offset(uint32_t w, HexArm64PairedOffset* out) {
  if (!out) return 0;
  hex::mem_set(out, 0, sizeof(*out));
  // ADD (immediate, 64-bit) with optional LSL #12 (#3936)
  if (((w >> 23) & 0x1ffU) == 0x122U) {
    const uint32_t shift = (w >> 22) & 1U;
    out->valid = 1U;
    out->rn = reg_rn(w);
    out->rd = reg_rd(w);
    out->imm = static_cast<uint64_t>((w >> 10) & 0xfffU) << (shift ? 12U : 0U);
    out->load = 0U;
    out->store = 0U;
    out->prefetch = 0U;
    out->gp_dest = 0U;
    return 1;
  }
  // LDR/STR (immediate, unsigned offset)
  if (masked(w, 0x3b000000U) == 0x39000000U) {
    if (!single_transfer_size_opc_valid(w)) return 0;
    const uint32_t scale = transfer_scale(w);
    const bool is_load = transfer_is_load(w);
    const bool prefetch = is_prefetch_immediate(w);
    out->valid = 1U;
    out->rn = reg_rn(w);
    out->rd = reg_rd(w);
    out->imm = static_cast<uint64_t>((w >> 10) & 0xfffU) << scale;
    out->load = is_load ? 1U : 0U;
    out->store = (!is_load && !prefetch) ? 1U : 0U;
    out->prefetch = prefetch ? 1U : 0U;
    out->gp_dest = (!prefetch && (((w >> 26) & 1U) == 0U)) ? 1U : 0U;
    return 1;
  }
  return 0;
}

int32_t hex_arm64_memory_access(uint32_t w, HexArm64MemAccess* out) {
  if (!out) return 0;
  hex::mem_set(out, 0, sizeof(*out));
  const uint32_t atomic_class = masked(w, 0x3f000000U);

  // DEC-D2-007: S/D/Q literal loads have a signed PC displacement
  // and no GP base. 0xdc000000 is reserved (test_arm64_decode_native).
  if (masked(w, 0x3f000000U) == 0x1c000000U && (w >> 30) < 3U) {
    out->valid = out->load = out->vector = out->has_disp = 1U;
    out->base = 0xffU;
    out->reg = reg_rd(w);
    out->size = out->element_size = static_cast<uint8_t>(4U << (w >> 30));
    out->disp = sign_extend((w >> 5) & 0x7ffffU, 19) * 4LL;
    return 1;
  }

  // LDAPR (FEAT_LRCPC, or FEAT_LRCPC3 for post-index).
  if (hex::arm64::is_ldapr_insn(w)) {
    const bool post = hex::arm64::is_ldapr_post_index(w);
    const uint8_t size = static_cast<uint8_t>(1U << ((w >> 30) & 3U));
    const bool acquire = !post || reg_rd(w) != 31U;
    out->valid = 1U;
    out->load = 1U;
    out->atomic = 1U;
    out->acquire = acquire;
    out->gp_dest = 1U;
    out->ordering = acquire ? HEX_ARM64_ORDER_ACQUIRE : HEX_ARM64_ORDER_RELAXED;
    out->atomic_op = acquire ? HEX_ARM64_ATOMIC_ACQ_LOAD : HEX_ARM64_ATOMIC_NONE;
    out->size = size;
    out->element_size = size;
    out->base = reg_rn(w);
    out->reg = reg_rd(w);
    out->has_disp = 1U;
    out->disp = post ? size : 0;
    out->mode = post ? HEX_ARM64_MEM_MODE_POST : HEX_ARM64_MEM_MODE_OFFSET;
    return 1;
  }

  // LDAPUR / STLUR (FEAT_LRCPC2)
  if (is_ldapur_stlur_insn(w)) {
    const uint32_t size_code = (w >> 30) & 3U;
    const uint32_t opc = (w >> 22) & 3U;
    const bool is_load = (opc != 0U);
    const uint8_t size = static_cast<uint8_t>(1U << size_code);
    out->valid = 1U;
    out->load = is_load ? 1U : 0U;
    out->store = is_load ? 0U : 1U;
    out->atomic = 1U;
    out->acquire = is_load ? 1U : 0U;
    out->release = is_load ? 0U : 1U;
    out->gp_dest = 1U;
    out->ordering = is_load ? HEX_ARM64_ORDER_ACQUIRE : HEX_ARM64_ORDER_RELEASE;
    out->atomic_op = is_load ? HEX_ARM64_ATOMIC_ACQ_LOAD : HEX_ARM64_ATOMIC_REL_STORE;
    out->size = size;
    out->element_size = size;
    if (is_load && (opc == 2U || opc == 3U)) {
      out->signed_ext = 1U;
      out->sign_extend_to = (opc == 2U) ? 8U : 4U;
    }
    out->base = reg_rn(w);
    out->reg = reg_rd(w);
    out->has_disp = 1U;
    out->disp = sign_extend((w >> 12) & 0x1ffU, 9);
    out->mode = HEX_ARM64_MEM_MODE_OFFSET;
    return 1;
  }

  // LDRAA / LDRAB (FEAT_PAuth authenticated load)
  if (is_ldraa_ldrab_insn(w)) {
    const uint32_t simm10 = (((w >> 22) & 1U) << 9) | ((w >> 12) & 0x1ffU);
    out->valid = 1U;
    out->load = 1U;
    out->gp_dest = 1U;
    out->size = 8U;
    out->element_size = 8U;
    out->base = reg_rn(w);
    out->reg = reg_rd(w);
    out->has_disp = 1U;
    out->disp = sign_extend(simm10, 10) * 8LL;
    out->mode = ((w >> 11) & 1U) ? HEX_ARM64_MEM_MODE_PRE : HEX_ARM64_MEM_MODE_OFFSET;
    return 1;
  }

  // NEON structure LD1..4 / ST1..4 / LD1R..4R
  if (is_neon_struct_ldst(w)) {
    const NeonStructInfo ni = decode_neon_struct(w);
    if (!ni.valid) return 0;
    out->valid = 1U;
    out->load = ni.is_load ? 1U : 0U;
    out->store = ni.is_load ? 0U : 1U;
    out->vector = 1U;
    out->element_size = ni.elem_size;
    out->size = ni.total_bytes;
    out->base = reg_rn(w);
    out->reg = reg_rd(w);
    out->mode = ni.is_post ? HEX_ARM64_MEM_MODE_POST : HEX_ARM64_MEM_MODE_OFFSET;
    if (ni.is_post) {
      if (reg_rm(w) == 31U) {
        out->has_disp = 1U;
        out->disp = static_cast<int64_t>(ni.total_bytes);
      } else {
        out->indexed = 1U;
        out->has_reg2 = 1U;
        out->reg2 = reg_rm(w);
      }
    }
    return 1;
  }

  // Exclusive / acquire-release / CAS / CASP
  if (atomic_class == 0x08000000U) {
    if (!valid_exclusive_or_cas(w)) return 0;
    const uint32_t size_code = (w >> 30) & 3U;
    const bool bit23 = ((w >> 23) & 1U) == 1U;
    const bool acquire_bit = ((w >> 22) & 1U) == 1U;
    const bool pair_bit = ((w >> 21) & 1U) == 1U;
    const uint8_t rs = static_cast<uint8_t>((w >> 16) & 0x1fU);
    const bool release_bit = ((w >> 15) & 1U) == 1U;
    const uint8_t encoded_rt2 = static_cast<uint8_t>((w >> 10) & 0x1fU);
    const uint8_t rt = reg_rd(w);
    const uint8_t base = reg_rn(w);

    const bool cas_pair = !bit23 && pair_bit && encoded_rt2 == 31U && size_code <= 1U;
    const bool cas_single = bit23 && pair_bit && encoded_rt2 == 31U;
    if (cas_single || cas_pair) {
      const uint8_t elem_size = cas_pair ? (size_code == 0U ? 4U : 8U)
                                         : static_cast<uint8_t>(1U << size_code);
      out->valid = 1U;
      out->load = 1U;
      out->store = 1U;
      out->rmw = 1U;
      out->atomic = 1U;
      out->atomic_op = cas_pair ? HEX_ARM64_ATOMIC_CASP : HEX_ARM64_ATOMIC_CAS;
      out->element_size = elem_size;
      out->size = cas_pair ? static_cast<uint8_t>(elem_size * 2U) : elem_size;
      out->pair = cas_pair ? 1U : 0U;
      out->base = base;
      out->reg = rs;
      out->compare_reg = rs;
      out->value_reg = rt;
      out->result_reg = rs;
      out->has_disp = 1U;
      out->disp = 0;
      out->ordering = make_ordering(acquire_bit, release_bit);
      out->acquire = acquire_bit ? 1U : 0U;
      out->release = release_bit ? 1U : 0U;
      if (cas_pair) {
        out->has_reg2 = 1U;
        out->reg2 = static_cast<uint8_t>((rs + 1U) & 31U);
        out->compare_reg2 = out->reg2;
        out->result_reg2 = out->reg2;
        out->value_reg2 = static_cast<uint8_t>((rt + 1U) & 31U);
      }
      return 1;
    }

    const bool load = acquire_bit;
    const bool exclusive = !bit23;
    const bool pair = exclusive && pair_bit;
    const uint8_t elem_size = static_cast<uint8_t>(1U << size_code);
    out->valid = 1U;
    out->load = load ? 1U : 0U;
    out->store = load ? 0U : 1U;
    out->element_size = elem_size;
    out->size = pair ? static_cast<uint8_t>(elem_size * 2U) : elem_size;
    out->pair = pair ? 1U : 0U;
    out->base = base;
    out->reg = rt;
    out->has_disp = 1U;
    out->disp = 0;
    out->atomic = 1U;
    if (exclusive) {
      if (pair) {
        out->atomic_op = load ? HEX_ARM64_ATOMIC_EXCL_LOAD_PAIR : HEX_ARM64_ATOMIC_EXCL_STORE_PAIR;
      } else {
        out->atomic_op = load ? HEX_ARM64_ATOMIC_EXCL_LOAD : HEX_ARM64_ATOMIC_EXCL_STORE;
      }
      out->ordering = make_ordering(load && release_bit, !load && release_bit);
      out->acquire = (load && release_bit) ? 1U : 0U;
      out->release = (!load && release_bit) ? 1U : 0U;
    } else {
      // ARM64-MEM-001: 0xc8df7c20 (LDLAR) orders only within the
      // limited ordering region. Bit 15 distinguishes LDAR/STLR.
      // Regression and controls in test_arm64_decode_native.
      if (!release_bit) {
        out->atomic_op = load ? HEX_ARM64_ATOMIC_LDLAR : HEX_ARM64_ATOMIC_STLLR;
        out->ordering = load ? HEX_ARM64_ORDER_LIMITED_ACQUIRE : HEX_ARM64_ORDER_LIMITED_RELEASE;
        return 1;
      }
      out->atomic_op = load ? HEX_ARM64_ATOMIC_ACQ_LOAD : HEX_ARM64_ATOMIC_REL_STORE;
      out->ordering = load ? HEX_ARM64_ORDER_ACQUIRE : HEX_ARM64_ORDER_RELEASE;
      out->acquire = load ? 1U : 0U;
      out->release = load ? 0U : 1U;
    }
    if (pair) {
      out->has_reg2 = 1U;
      out->reg2 = encoded_rt2;
    }
    if (exclusive && !load) {
      out->has_status_reg = 1U;
      out->status_reg = rs;
    }
    return 1;
  }

  // LSE atomic memory operations
  if (atomic_class == 0x38000000U && ((w >> 21) & 1U) == 1U && ((w >> 10) & 3U) == 0U) {
    const uint32_t op_code = (w >> 12) & 0xfU;
    if (op_code < 9U) {
      const uint8_t size = static_cast<uint8_t>(1U << ((w >> 30) & 3U));
      // ARM64-MEM-007: LDUMINA X1,XZR,[X2] loses acquire but keeps
      // any release. CAS uses Rs instead (test_arm64_decode_native).
      const bool acquire = hex::arm64::lse_rmw_acquires(w);
      const bool release = ((w >> 22) & 1U) == 1U;
      const uint8_t source_reg = static_cast<uint8_t>((w >> 16) & 0x1fU);
      const uint8_t result_reg = reg_rd(w);
      out->valid = 1U;
      out->load = 1U;
      out->store = 1U;
      out->rmw = 1U;
      out->atomic = 1U;
      out->atomic_op = static_cast<uint8_t>(HEX_ARM64_ATOMIC_LDADD + op_code);
      out->size = size;
      out->element_size = size;
      out->base = reg_rn(w);
      out->reg = result_reg;
      out->source_reg = source_reg;
      out->value_reg = source_reg;
      out->result_reg = result_reg;
      out->has_disp = 1U;
      out->disp = 0;
      out->ordering = make_ordering(acquire, release);
      out->acquire = acquire ? 1U : 0U;
      out->release = release ? 1U : 0U;
      return 1;
    }
  }

  // Pair (ldp / stp / ldnp / stnp / ldpsw / stgp)
  if (masked(w, 0x3a000000U) == 0x28000000U) {
    const bool load = ((w >> 22) & 1U) == 1U;
    const uint32_t opc = (w >> 30) & 3U;
    const bool vector = ((w >> 26) & 1U) == 1U;
    const uint32_t index = (w >> 23) & 3U;
    const uint8_t mode = index == 1U ? HEX_ARM64_MEM_MODE_POST
                       : index == 3U ? HEX_ARM64_MEM_MODE_PRE
                                     : HEX_ARM64_MEM_MODE_OFFSET;
    if (opc == 3U || (index == 0U && !vector && opc == 1U)) return 0;
    const int64_t imm7 = sign_extend((w >> 15) & 0x7fU, 7);
    if (opc == 1U && !vector && !load) {
      // FEAT_MTE STGP (#3975)
      out->valid = 1U;
      out->load = 0U;
      out->store = 1U;
      out->size = 16U;
      out->element_size = 8U;
      out->pair = 1U;
      out->vector = 0U;
      out->signed_ext = 0U;
      out->sign_extend_to = 0U;
      out->tag = 1U;
      out->base = reg_rn(w);
      out->reg = reg_rd(w);
      out->has_reg2 = 1U;
      out->reg2 = static_cast<uint8_t>((w >> 10) & 0x1fU);
      out->has_disp = 1U;
      out->disp = imm7 * 16LL;
      out->mode = mode;
      return 1;
    }
    const bool signed_word_pair = !vector && load && opc == 1U;
    const uint8_t elem_size = vector ? static_cast<uint8_t>(4U << opc) : (opc == 2U ? 8U : 4U);
    out->valid = 1U;
    out->load = load ? 1U : 0U;
    out->store = load ? 0U : 1U;
    out->size = static_cast<uint8_t>(elem_size * 2U);
    out->element_size = elem_size;
    out->pair = 1U;
    out->vector = vector ? 1U : 0U;
    out->signed_ext = signed_word_pair ? 1U : 0U;
    out->sign_extend_to = signed_word_pair ? 8U : 0U;
    out->base = reg_rn(w);
    out->reg = reg_rd(w);
    out->has_reg2 = 1U;
    out->reg2 = static_cast<uint8_t>((w >> 10) & 0x1fU);
    out->has_disp = 1U;
    out->disp = imm7 * static_cast<int64_t>(elem_size);
    out->mode = mode;
    return 1;
  }

  // Unsigned immediate
  if (masked(w, 0x3b000000U) == 0x39000000U) {
    if (!single_transfer_size_opc_valid(w)) return 0;
    const uint32_t scale = transfer_scale(w);
    const uint32_t opc = (w >> 22) & 3U;
    const bool prefetch = is_prefetch_immediate(w);
    const bool load = !prefetch && transfer_is_load(w);
    const bool vector = ((w >> 26) & 1U) == 1U;
    out->valid = 1U;
    out->load = load ? 1U : 0U;
    out->store = (!load && !prefetch) ? 1U : 0U;
    out->size = static_cast<uint8_t>(1U << scale);
    out->element_size = out->size;
    out->vector = vector ? 1U : 0U;
    out->prefetch = prefetch ? 1U : 0U;
    out->gp_dest = (!prefetch && !vector) ? 1U : 0U;
    if (!vector && load && (opc == 2U || opc == 3U)) {
      out->signed_ext = 1U;
      out->sign_extend_to = (opc == 2U) ? 8U : 4U;
    }
    out->base = reg_rn(w);
    out->reg = reg_rd(w);
    out->has_disp = 1U;
    out->disp = static_cast<int64_t>(static_cast<uint64_t>((w >> 10) & 0xfffU) << scale);
    out->mode = HEX_ARM64_MEM_MODE_OFFSET;
    return 1;
  }

  // Pre / post / unscaled immediate
  if (masked(w, 0x3b200000U) == 0x38000000U) {
    if (!single_transfer_size_opc_valid(w)) return 0;
    const uint32_t kind = (w >> 10) & 3U;
    const uint32_t opc = (w >> 22) & 3U;
    const bool prefetch = is_single_transfer_prefetch_bits(w);
    if (prefetch && kind != 0U) return 0;
    const bool vector = ((w >> 26) & 1U) == 1U;
    if (vector && kind == 2U) return 0;
    const bool load = !prefetch && transfer_is_load(w);
    const int64_t imm9 = sign_extend((w >> 12) & 0x1ffU, 9);
    out->valid = 1U;
    out->load = load ? 1U : 0U;
    out->store = (!load && !prefetch) ? 1U : 0U;
    out->size = static_cast<uint8_t>(1U << transfer_scale(w));
    out->element_size = out->size;
    out->vector = vector ? 1U : 0U;
    out->prefetch = prefetch ? 1U : 0U;
    out->gp_dest = (!prefetch && !vector) ? 1U : 0U;
    if (!vector && load && (opc == 2U || opc == 3U)) {
      out->signed_ext = 1U;
      out->sign_extend_to = (opc == 2U) ? 8U : 4U;
    }
    out->base = reg_rn(w);
    out->reg = reg_rd(w);
    out->has_disp = 1U;
    out->disp = imm9;
    out->mode = kind == 1U ? HEX_ARM64_MEM_MODE_POST
              : kind == 3U ? HEX_ARM64_MEM_MODE_PRE
                           : HEX_ARM64_MEM_MODE_OFFSET;
    return 1;
  }

  // Register-indexed
  if (masked(w, 0x3b200c00U) == 0x38200800U) {
    if (((w >> 14) & 1U) == 0U || !single_transfer_size_opc_valid(w)) return 0;
    const uint32_t scale = transfer_scale(w);
    const uint32_t opc = (w >> 22) & 3U;
    const bool prefetch = is_single_transfer_prefetch_bits(w);
    const bool load = !prefetch && transfer_is_load(w);
    const bool vector = ((w >> 26) & 1U) == 1U;
    const bool s_bit = ((w >> 12) & 1U) != 0U;
    out->valid = 1U;
    out->load = load ? 1U : 0U;
    out->store = (!load && !prefetch) ? 1U : 0U;
    out->size = static_cast<uint8_t>(1U << scale);
    out->element_size = out->size;
    out->vector = vector ? 1U : 0U;
    out->prefetch = prefetch ? 1U : 0U;
    out->gp_dest = (!prefetch && !vector) ? 1U : 0U;
    if (!vector && load && (opc == 2U || opc == 3U)) {
      out->signed_ext = 1U;
      out->sign_extend_to = (opc == 2U) ? 8U : 4U;
    }
    out->base = reg_rn(w);
    out->reg = reg_rd(w);
    out->has_reg2 = 1U;
    out->reg2 = reg_rm(w);
    out->has_disp = 0U;
    out->disp = s_bit ? static_cast<int64_t>(scale) : 0;
    // ARM64-MEM-004: UXTW and SXTW differ for 0xffffffff. Retain the
    // option in ABI padding (test_arm64_decode_native).
    out->option = static_cast<uint8_t>((w >> 13) & 7U);
    out->indexed = 1U;
    return 1;
  }

  return 0;
}

int32_t hex_arm64_compare_immediate(uint32_t w, int64_t* out_imm) {
  if (!out_imm) return 0;
  if (!is_add_sub_imm(w) || ((w >> 29) & 1U) != 1U || reg_rd(w) != 31U) return 0;
  const uint32_t shift = ((w >> 22) & 1U) ? 12U : 0U;
  const int64_t imm = static_cast<int64_t>(static_cast<uint64_t>((w >> 10) & 0xfffU) << shift);
  const bool is_sub = ((w >> 30) & 1U) == 1U;
  *out_imm = is_sub ? imm : (imm == 0 ? 0 : -imm);
  return 1;
}

uint8_t hex_arm64_classify_word(uint32_t w) {
  switch ((w >> 25) & 0xfU) {
    case 0:
      if (is_zero_za(w) || is_fmopa(w)) return HEX_ARM64_KIND_SIMD;
      return masked(w, 0xffff0000U) == 0x00000000U ? HEX_ARM64_KIND_TRAP : HEX_ARM64_KIND_OTHER;
    case 2:
      if (is_ld1w(w)) return HEX_ARM64_KIND_LOAD;
      if (is_st1w(w)) return HEX_ARM64_KIND_STORE;
      return HEX_ARM64_KIND_SIMD;
    case 4:
      return classify_memory_kind(w);
    case 5:
      if (is_add_sub_shifted(w) || is_add_sub_extended(w)) {
        if (((w >> 29) & 1U) == 1U && reg_rd(w) == 31U) return HEX_ARM64_KIND_CMP;
        return HEX_ARM64_KIND_ARITH;
      }
      if (is_logic_shifted(w)) {
        const uint32_t opc = (w >> 29) & 3U;
        if (opc == 3U && reg_rd(w) == 31U) return HEX_ARM64_KIND_CMP;
        if (opc == 1U && reg_rn(w) == 31U && ((w >> 21) & 1U) == 0U &&
            ((w >> 22) & 3U) == 0U && ((w >> 10) & 0x3fU) == 0U) {
          return HEX_ARM64_KIND_MOVREG;
        }
        return HEX_ARM64_KIND_LOGIC;
      }
      return HEX_ARM64_KIND_OTHER;
    case 6: {
      const uint8_t mem_kind = classify_memory_kind(w);
      if (mem_kind != HEX_ARM64_KIND_OTHER) return mem_kind;
      return is_simd(w) ? HEX_ARM64_KIND_SIMD : HEX_ARM64_KIND_OTHER;
    }
    case 7:
      return is_simd(w) ? HEX_ARM64_KIND_SIMD : HEX_ARM64_KIND_OTHER;
    case 8:
      if (is_cssc_imm(w)) return HEX_ARM64_KIND_ARITH;
      if (masked(w, 0x1f000000U) == 0x10000000U) return HEX_ARM64_KIND_ADRP;
      if (is_add_sub_imm(w)) {
        const uint32_t op = (w >> 30) & 1U;
        const uint32_t s_bit = (w >> 29) & 1U;
        const uint32_t sh = (w >> 22) & 3U;
        if (s_bit == 1U && reg_rd(w) == 31U) return HEX_ARM64_KIND_CMP;
        if (op == 0U && s_bit == 0U && sh == 0U &&
            ((w >> 10) & 0xfffU) == 0U &&
            (reg_rn(w) == 31U || reg_rd(w) == 31U)) {
          return HEX_ARM64_KIND_MOVREG;
        }
        return HEX_ARM64_KIND_ARITH;
      }
      return HEX_ARM64_KIND_OTHER;
    case 9:
      if (is_logic_imm(w)) {
        const uint32_t opc = (w >> 29) & 3U;
        if (opc == 3U && reg_rd(w) == 31U) return HEX_ARM64_KIND_CMP;
        if (opc == 1U && reg_rn(w) == 31U) return HEX_ARM64_KIND_MOVIMM;
        return HEX_ARM64_KIND_LOGIC;
      }
      if (is_move_wide(w)) return HEX_ARM64_KIND_MOVIMM;
      if (is_bitfield(w) || is_extr(w)) return HEX_ARM64_KIND_SHIFT;
      return HEX_ARM64_KIND_OTHER;
    case 10:
      // ARM64-R1D3-004: PACIASP (0xd503233f) is a PAC operation even
      // in the HINT space. Keep ordinary hints (test_arm64_decode_native).
      if (masked(w, 0xfffff01fU) == 0xd503201fU)
        return hex_arm64_is_pac_word(w) ? HEX_ARM64_KIND_SYS : HEX_ARM64_KIND_NOP;
      if (is_hlt(w)) return HEX_ARM64_KIND_TRAP;
      if (masked(w, 0xffe0001fU) == 0xd4200000U) return HEX_ARM64_KIND_TRAP;
      if (is_ret(w)) return HEX_ARM64_KIND_RET;
      if (is_call_imm(w)) return HEX_ARM64_KIND_CALL;
      if (is_branch_imm(w)) return HEX_ARM64_KIND_BRANCH;
      if (masked(w, 0xff000010U) == 0x54000000U || masked(w, 0x7e000000U) == 0x34000000U) {
        return HEX_ARM64_KIND_CONDBR;
      }
      if (is_exception_call(w) || is_system(w)) return HEX_ARM64_KIND_SYS;
      return HEX_ARM64_KIND_OTHER;
    case 11:
      if (is_call_imm(w)) return HEX_ARM64_KIND_CALL;
      if (is_indirect_call(w)) return HEX_ARM64_KIND_INDCALL;
      if (is_ret(w)) return HEX_ARM64_KIND_RET;
      if (is_branch_imm(w) || is_br(w)) return HEX_ARM64_KIND_BRANCH;
      if (masked(w, 0x7e000000U) == 0x36000000U) return HEX_ARM64_KIND_CONDBR;
      return HEX_ARM64_KIND_OTHER;
    case 12:
    case 14:
      if (masked(w, 0x3b000000U) == 0x18000000U) {
        if (masked(w, 0xff000000U) == 0xdc000000U) return HEX_ARM64_KIND_OTHER;
        return is_prefetch_literal(w) ? HEX_ARM64_KIND_OTHER : HEX_ARM64_KIND_LITERAL;
      }
      return classify_memory_kind(w);
    case 13:
      if (hex_arm64_is_pac_word(w) != 0) return HEX_ARM64_KIND_SYS;
      if (is_adc_sbc(w)) return HEX_ARM64_KIND_ARITH;
      if (is_cond_compare(w)) return HEX_ARM64_KIND_CMP;
      if (is_multiply(w)) return HEX_ARM64_KIND_MUL;
      if (is_divide(w)) return HEX_ARM64_KIND_DIV;
      if (is_cond_select(w)) return HEX_ARM64_KIND_CSEL;
      if (is_cssc_reg(w) || is_cssc_unary(w)) return HEX_ARM64_KIND_ARITH;
      if (is_shift_op(w) || is_one_source_bit_op(w)) return HEX_ARM64_KIND_SHIFT;
      return HEX_ARM64_KIND_OTHER;
    case 15:
      if (is_fp_compare(w)) return HEX_ARM64_KIND_CMP;
      if (is_fp_mul_div(w)) return HEX_ARM64_KIND_FMUL;
      if (is_fp_add_sub(w)) return HEX_ARM64_KIND_FARITH;
      if (is_fp_to_int(w) || is_fp_fixed_convert(w) || is_simd_scalar_int_float_convert(w)) {
        return HEX_ARM64_KIND_FCONV;
      }
      if (is_fp_dp1(w)) {
        const uint32_t op = (w >> 15) & 0x3fU;
        if (op == 1U || op == 2U || op == 3U) return HEX_ARM64_KIND_FARITH;
        return HEX_ARM64_KIND_FCONV;
      }
      if (is_fp_imm(w)) return HEX_ARM64_KIND_MOVIMM;
      if (is_fp_cond_select(w)) return HEX_ARM64_KIND_CSEL;
      if (is_simd(w)) return HEX_ARM64_KIND_SIMD;
      return HEX_ARM64_KIND_OTHER;
    default:
      return HEX_ARM64_KIND_OTHER;
  }
}

uint8_t hex_arm64_is_stp_to_sp(uint32_t w) {
  return (((w >> 30) & 3U) == 2U &&
          ((w >> 27) & 7U) == 5U &&
          ((w >> 26) & 1U) == 0U &&
          ((w >> 25) & 1U) == 0U &&
          ((w >> 23) & 3U) != 0U &&
          ((w >> 22) & 1U) == 0U &&
          reg_rn(w) == 31U)
             ? 1U
             : 0U;
}

uint8_t hex_arm64_is_sub_sp(uint32_t w) {
  return (((w >> 23) & 0x1ffU) == 0x1a2U && reg_rn(w) == 31U && reg_rd(w) == 31U) ? 1U : 0U;
}

uint8_t hex_arm64_looks_like_prologue(uint32_t w) {
  return (hex_arm64_is_stp_to_sp(w) != 0U ||
          hex_arm64_is_sub_sp(w) != 0U ||
          masked(w, 0xffffff3fU) == 0xd503241fU ||
          w == 0xd503233fU ||
          w == 0xd503237fU)
             ? 1U
             : 0U;
}

uint8_t hex_arm64_looks_like_end(uint32_t w) {
  return (is_ret(w) ||
          is_branch_imm(w) ||
          is_br(w) ||
          is_hlt(w) ||
          masked(w, 0xffe0001fU) == 0xd4200000U)
             ? 1U
             : 0U;
}

HexStatus hex_arm64_decode_word(uint32_t w, uint64_t pc, HexArm64Decoded* out) {
  if (!out) return HEX_ERR_INVALID_ARG;
  hex::mem_set(out, 0, sizeof(*out));
  const uint8_t kind = hex_arm64_classify_word(w);
  out->word = w;
  out->pc = pc;
  out->kind = kind;
  out->cap = hex_arm64_is_decompiler_supported(w) ? HEX_ARM64_CAP_DECOMP : HEX_ARM64_CAP_FALLBACK;
  out->rd = reg_rd(w);
  out->rn = reg_rn(w);
  out->rm = reg_rm(w);
  if (masked(w, 0xffdff800U) == 0xd71f0800U) {
    out->rm = reg_rd(w);
    out->rd = 0U;
  }
  out->is_stp_to_sp = hex_arm64_is_stp_to_sp(w);
  out->is_sub_sp = hex_arm64_is_sub_sp(w);
  out->is_prologue = hex_arm64_looks_like_prologue(w);
  out->is_end = hex_arm64_looks_like_end(w);

  if (hex_arm64_word_target(w, pc, &out->target)) out->has_target = 1U;

  if (kind == HEX_ARM64_KIND_ADRP) {
    if (hex_arm64_pc_rel_target(w, pc, &out->pc_rel)) out->has_pc_rel = 1U;
  }

  if (hex_arm64_memory_access(w, &out->memory)) out->has_memory = 1U;

  if (kind == HEX_ARM64_KIND_CMP) {
    if (hex_arm64_compare_immediate(w, &out->compare_with)) out->has_compare_with = 1U;
  }

  if (hex_arm64_paired_offset(w, &out->paired_offset)) {
    out->has_paired_offset = 1U;
  }

  format_instruction_text(*out, out->mn, out->ops);
  return HEX_OK;
}

HexStatus hex_arm64_decode_batch(
    const uint32_t* words,
    uint32_t count,
    uint64_t base_pc,
    HexArm64Decoded* out) {
  if (count == 0U) return HEX_OK;
  if (!words || !out) return HEX_ERR_INVALID_ARG;
  for (uint32_t i = 0U; i < count; ++i) {
    const uint64_t pc = base_pc + (static_cast<uint64_t>(i) * 4ULL);
    const HexStatus st = hex_arm64_decode_word(words[i], pc, &out[i]);
    if (st != HEX_OK) return st;
  }
  return HEX_OK;
}

HexStatus hex_arm64_decode_batch_pcs(
    const uint32_t* words,
    const uint64_t* pcs,
    uint32_t count,
    HexArm64Decoded* out) {
  if (count == 0U) return HEX_OK;
  if (!words || !pcs || !out) return HEX_ERR_INVALID_ARG;
  for (uint32_t i = 0U; i < count; ++i) {
    const HexStatus st = hex_arm64_decode_word(words[i], pcs[i], &out[i]);
    if (st != HEX_OK) return st;
  }
  return HEX_OK;
}

HexStatus hex_arm64_classify_batch(
    const uint32_t* words,
    uint32_t count,
    uint8_t* out_kinds) {
  if (count == 0U) return HEX_OK;
  if (!words || !out_kinds) return HEX_ERR_INVALID_ARG;
  for (uint32_t i = 0U; i < count; ++i) {
    out_kinds[i] = hex_arm64_classify_word(words[i]);
  }
  return HEX_OK;
}

}  // extern "C"
