#ifndef HEX_ARM64_INSN_BITS_HPP
#define HEX_ARM64_INSN_BITS_HPP

#include <stdint.h>
#include <stddef.h>

namespace hex::arm64 {

enum class InsnClass : uint8_t {
  OTHER = 0,
  ARITH = 1,
  MULDIV = 2,
  BITWISE = 3,
  FP_SIMD = 4,
  LOAD = 5,
  STORE = 6,
  COND_BR = 7,
  UNCOND_BR = 8,
  CALL_DIR = 9,
  CALL_IND = 10,
  CRYPTO_SYS = 11,
};

struct MemOp {
  bool valid;
  bool is_store;
  bool is_float;
  uint8_t width;
  uint8_t rt;
  uint8_t rn;
  int32_t disp;
  uint8_t idx_mode = 0; // 0=offset, 1=post-index, 3=pre-index
  bool writeback = false;
  bool is_post_index = false;
};

struct RegUsage {
  uint32_t gp_read;
  uint32_t gp_write;
  uint32_t fp_read;
  uint32_t fp_write;
  uint32_t gp_base_read;
  uint8_t ret_write_kind; // 0=none, 1=i32, 2=i64, 3=f32, 4=f64
  bool is_call;
  bool is_ret;
  bool is_branch;
};

struct RmwHit {
  uint32_t load_off;
  uint32_t store_off;
  int32_t disp;
  uint8_t base_reg;
  uint8_t op_kind; // 1=sub, 2=add
  // bit0=clamped, bit1=float, bit4=the field only moves by one.
  // REG-NAME-UNIT-STEP (tests/semantic-namer.test.mjs): bainary-test
  // 0x1009640ec is `ldr w9,[x8,#8]; subs w9,w9,#1; str w9,[x8,#8]; b.eq`,
  // the release of a shared object, and was named as saving a value.
  uint8_t flags;
  uint8_t width;
  uint32_t arith_off;
};

static_assert(sizeof(RmwHit) == 20, "RmwHit must match 20-byte WASM ABI layout");

struct RmwSummary {
  uint32_t total;
  uint32_t clamped_sub;
  uint32_t unclamped_sub;
  uint32_t add_rmw;
};

inline uint32_t read_u32_le(const uint8_t* p, uint32_t off) {
  uint32_t v = 0u;
  __builtin_memcpy(&v, p + off, sizeof(v));
  return v;
}

// HEX-AUDIT-R2-B-01: Arm LDAPR post-index is 32/64-bit only; e.g. llvm-mc
// 0xd9c009e3 loads x3 and writes back +8 to x15. The no-offset encodings use a
// different major group. Covered by test_arm64_decode_native.cpp.
inline constexpr bool is_ldapr_post_index(uint32_t w) {
  return (w & 0xBFFFFC00u) == 0x99C00800u;
}

// ARM64-MEM-007: only for LSE RMW/SWP. Rt=ZR drops acquire, even
// for SWPA. See test_arm64_ir_decode_native and test_arm64_decode_native.
inline constexpr bool lse_rmw_acquires(uint32_t w) {
  return (w & 0x00800000u) && (w & 31u) != 31u;
}

inline constexpr bool is_ldapr_insn(uint32_t w) {
  return (w & 0x3FFFFC00u) == 0x38BFC000u || is_ldapr_post_index(w);
}

// PR #10194 DEC-002. 0x5ac00000, 0x1ac04000 and 0x38bfc000 all
// overwrite W0. Keep RMW and usage scans aligned (test_arm64_decode_native.cpp).
inline constexpr bool is_one_source_bit_op(uint32_t w) {
  if ((w & 0x7fff0000u) != 0x5ac00000u) return false;
  const unsigned op = (w >> 10) & 63u;
  return op <= 5u && (op != 3u || (w >> 31) != 0u);
}

inline constexpr bool is_crc32(uint32_t w) {
  return (w & 0x7fe0e000u) == 0x1ac04000u &&
         (((w >> 10) & 3u) == 3u) == ((w >> 31) != 0u);
}

// C2-003/009/011 (test_arm64_decode_native.cpp): LDR X0,#16 writes X0,
// but opc=3 denotes PRFM (V=0) or an unallocated SIMD encoding.
inline constexpr bool is_ldr_literal(uint32_t w) {
  return (w & 0x3B000000u) == 0x18000000u && (w >> 30) != 3u;
}

// C2-011: LDADD X1,X0,[X2] returns memory in X0. Match the LSE RMW/SWP
// group of arm64_decode.cpp, excluding e.g. LDAPR (opcode 12).
inline constexpr bool is_lse_rmw(uint32_t w) {
  return (w & 0x3F200C00u) == 0x38200000u && ((w >> 12) & 15u) <= 8u;
}

inline constexpr bool is_cond_compare(uint32_t w) {
  return (w & 0x3FE00410u) == 0x3A400000u;
}

// PR #10194 DEC-R10-002. DecodeBitMasks requires a size bit and at
// least one lower zero in imms (0x9200fc00 is reserved). test_arm64_decode_native.cpp
inline constexpr bool is_logic_imm(uint32_t w) {
  if ((w & 0x1f800000U) != 0x12000000U) return false;
  const uint32_t n = (w >> 22) & 1U;
  if (n && !(w >> 31)) return false;
  const uint32_t bits = (n << 6) | (~(w >> 10) & 63U);
  return (bits & (bits - 1U)) != 0;
}
// PR #10194 DEC-R10-001. 0x13200000 shifts outside a W register.
// Require allocated opc, N == sf and in-range immediates (test_arm64_decode_native.cpp).
inline constexpr bool is_bitfield(uint32_t w) {
  if ((w & 0x1f800000U) != 0x13000000U || ((w >> 29) & 3U) == 3U) return false;
  const uint32_t sf = w >> 31;
  return sf == ((w >> 22) & 1U) && (sf || !(w & 0x00208000U));
}
inline constexpr bool is_bfm(uint32_t w) {
  return is_bitfield(w) && ((w >> 29) & 3u) == 1u;
}
// REG-EXTR: 0x13808001 has imm6[5] set in the W form. It must
// not invalidate X1 in RMW or ADRP scans (test_arm64_decode_native).
inline constexpr bool is_extr(uint32_t w) {
  if ((w & 0x7fa00000U) != 0x13800000U) return false;
  const uint32_t sf = (w >> 31) & 1U;
  const uint32_t n_bit = (w >> 22) & 1U;
  if (sf != n_bit) return false;
  return sf != 0U || ((w >> 10) & 0x3fU) < 32U;
}

// PR #10194 DEC-R11-002. 0x1a800800 and 0x3a400010 set fixed-zero
// fields and must remain OTHER (test_arm64_decode_native.cpp).
inline constexpr bool is_cond_select(uint32_t w) { return (w & 0x3fe00800U) == 0x1a800000U; }

// ARM64-R3D1-003: FEAT_CSSC CNT/CTZ/ABS and signed/unsigned min/max
// have distinct immediate, two-register and three-register forms.
// Test 0xdac01820 (CTZ) and adjacent opcodes in test_arm64_decode_native.
inline constexpr bool is_cssc_unary(uint32_t w) {
  const unsigned op = (w >> 10) & 63u;
  return (w & 0x7fff0000u) == 0x5ac00000u && op >= 6u && op <= 8u;
}
inline constexpr bool is_cssc_reg(uint32_t w) { return (w & 0x7fe0f000u) == 0x1ac06000u; }
inline constexpr bool is_cssc_imm(uint32_t w) { return (w & 0x7ff00000u) == 0x11c00000u; }

inline bool is_hw_crypto(uint32_t w) {
  if ((w & 0xFF3E0C00u) == 0x4E280800u) {
    const uint32_t op = (w >> 12) & 0x1Fu;
    if (op >= 4u && op <= 7u) return true; // AESE/AESD/AESMC/AESIMC
  }
  if ((w & 0xFF208C00u) == 0x5E000000u) return true; // SHA1/SHA256 3-reg
  if ((w & 0xFF3E0C00u) == 0x5E280800u) return true; // SHA1/SHA256 2-reg
  if ((w & 0xFF000000u) == 0xCE000000u) return true; // SHA512/SHA3/SM3/SM4
  if ((w & 0x7FE0E000u) == 0x1AC04000u) return true; // CRC32
  return false;
}

// PR #10194 DEC-001. Share the target decoder's return set so scans stop at
// e.g. 0xd69f0bff (ERETAA). Regression in test_arm64_decode_native.cpp.
// RETAASPPC / RETABSPPC <label> (FEAT_PAuth_LR): 0101 0101 00 M imm16 11111, target = PC - imm16*4.
// Guard PR9993-B8-98 (ledger row 98, docs/audit/repro-pr-9993-c2-arm64.mjs,
// cpp/tests/test_pr9993_c2_contracts_native.cpp): all 16 imm16 bits are free. The previous mask
// 0xffdfe01f also required imm16[15:8] == 0, so e.g. 0x5500201f (retaasppc #-1024, llvm-mc-18) and
// 0x553fffff (retabsppc #-262140) decoded as OTHER, not RET/end/PAC.
constexpr bool is_ret_sppc_imm(uint32_t w) { return (w & 0xffc0001fU) == 0x5500001fU; }

constexpr bool is_ret(uint32_t w) {
  return w == 0xd69f03e0U ||                 // ERET (ARM64-R1D3-003)
         (w & 0xfffffc1fU) == 0xd65f0000U ||  // ret [Xn]
         (w & 0xfffffbffU) == 0xd65f0bffU ||  // retaa / retab
         is_ret_sppc_imm(w) ||                     // retaasppc / retabsppc
         (w & 0xfffffbe0U) == 0xd65f0be0U ||  // retaasppcr / retabsppcr
         (w & 0xfffffbffU) == 0xd69f0bffU;    // eretaa / eretab
}

// REG-PAC-REGS (test_auto_scan_edges_native.cpp): PACIA X0,X1 reads
// both GPRs and replaces X0. PACIA1716 implicitly replaces X17. Return
// 32 for non-data operations, keeping 31 (discard) distinct.
inline uint32_t pauth_destination(uint32_t w) {
  if ((w & 0xffffff3fu) == 0xd503211fu) return 17;
  if ((w & 0xffffff1fu) == 0xd503231fu || w == 0xd50320ffu) return 30;
  if ((w & 0xffffe000u) == 0xdac10000u || (w & 0xffffe3e0u) == 0xdac123e0u ||
      (w & 0xfffffbe0u) == 0xdac143e0u || (w & 0xfffffbffu) == 0xdac1a3feu ||
      (w & 0xffe0fc00u) == 0x9ac03000u) return w & 31;
  return 32;
}

inline bool is_pauth_br(uint32_t w) {
  return (w & 0xFFFFF81Fu) == 0xD61F081Fu ||  // BRAAZ / BRABZ (Z=0, Rm=31)
         (w & 0xFFFFF800u) == 0xD71F0800u;    // BRAA / BRAB (Z=1)
}

inline bool is_br_reg(uint32_t w, uint8_t& rn) {
  if ((w & 0xFFFFFC1Fu) == 0xD61F0000u || is_pauth_br(w)) {
    rn = static_cast<uint8_t>((w >> 5) & 31u);
    return true;
  }
  return false;
}

inline bool is_pauth_blr(uint32_t w) {
  return (w & 0xFFFFF81Fu) == 0xD63F081Fu ||  // BLRAAZ / BLRABZ (Z=0, Rm=31)
         (w & 0xFFFFF800u) == 0xD73F0800u;    // BLRAA / BLRAB (Z=1, op2=0x1F)
}

inline bool is_call_or_ret(uint32_t w) {
  if ((w & 0xFC000000u) == 0x94000000u) return true; // BL
  if ((w & 0xFFFFFC1Fu) == 0xD63F0000u) return true; // BLR
  if (is_pauth_blr(w)) return true;                  // BLRAAZ/BLRABZ/BLRAA/BLRAB
  return is_ret(w);
}

inline bool is_uncond_branch(uint32_t w) {
  if ((w & 0xFC000000u) == 0x14000000u) return true; // B
  uint8_t rn = 0;
  return is_br_reg(w, rn);
}

inline bool is_cond_branch(uint32_t w) {
  if ((w & 0xFF000010u) == 0x54000000u) return true; // B.cond
  if ((w & 0x7E000000u) == 0x34000000u) return true; // CBZ/CBNZ
  if ((w & 0x7E000000u) == 0x36000000u) return true; // TBZ/TBNZ
  return false;
}

inline constexpr bool is_neon_struct_ldst(uint32_t w) {
  return (w & 0xBFBF0000u) == 0x0C000000u ||  // LD1..4 / ST1..4 multiple (no post-index)
         (w & 0xBFA00000u) == 0x0C800000u ||  // LD1..4 / ST1..4 multiple (post-index)
         (w & 0xBF9F0000u) == 0x0D000000u ||  // LD1..4 / ST1..4 single (no post-index)
         (w & 0xBF800000u) == 0x0D800000u;    // LD1..4 / ST1..4 single (post-index)
}

struct NeonStructInfo {
  bool valid;
  bool is_load;
  bool is_single;
  bool is_replicate;
  bool is_post;
  bool is_q;
  uint8_t struct_n;   // 1..4 for ld1..ld4 / st1..st4 / ld1r..ld4r
  uint8_t num_regs;   // 1..4 registers in list
  uint8_t elem_size;  // 1, 2, 4, or 8 bytes
  uint8_t lane_index; // lane index for single-lane forms
  uint8_t total_bytes;
};

constexpr NeonStructInfo decode_neon_struct(uint32_t w) {
  NeonStructInfo info{};
  if (!is_neon_struct_ldst(w)) return info;
  info.is_q = ((w >> 30) & 1U) != 0U;
  info.is_single = ((w >> 24) & 1U) != 0U;
  info.is_post = ((w >> 23) & 1U) != 0U;
  info.is_load = ((w >> 22) & 1U) != 0U;
  if (!info.is_single) {
    const uint32_t opcode = (w >> 12) & 0xfU;
    const uint32_t size = (w >> 10) & 3U;
    switch (opcode) {
      case 0U: info.struct_n = 4U; info.num_regs = 4U; break;
      case 2U: info.struct_n = 1U; info.num_regs = 4U; break;
      case 4U: info.struct_n = 3U; info.num_regs = 3U; break;
      case 6U: info.struct_n = 1U; info.num_regs = 3U; break;
      case 7U: info.struct_n = 1U; info.num_regs = 1U; break;
      case 8U: info.struct_n = 2U; info.num_regs = 2U; break;
      case 10U: info.struct_n = 1U; info.num_regs = 2U; break;
      default: return info;
    }
    if (!info.is_q && size == 3U && info.struct_n != 1U) return info;
    info.elem_size = static_cast<uint8_t>(1U << size);
    info.total_bytes = static_cast<uint8_t>(info.num_regs * (info.is_q ? 16U : 8U));
    info.valid = true;
    return info;
  }
  const uint32_t r_bit = (w >> 21) & 1U;
  const uint32_t opcode = (w >> 13) & 7U;
  const uint32_t s_bit = (w >> 12) & 1U;
  const uint32_t size = (w >> 10) & 3U;
  const uint8_t selem = static_cast<uint8_t>((((opcode & 1U) << 1) | r_bit) + 1U);
  info.struct_n = selem;
  info.num_regs = selem;
  const uint32_t scale = opcode >> 1;
  if (scale == 3U) {
    if (!info.is_load || s_bit != 0U) return info;
    info.is_replicate = true;
    info.elem_size = static_cast<uint8_t>(1U << size);
    info.total_bytes = static_cast<uint8_t>(selem * info.elem_size);
    info.valid = true;
    return info;
  }
  if (scale == 0U) {
    info.elem_size = 1U;
    info.lane_index = static_cast<uint8_t>(((info.is_q ? 1U : 0U) << 3) | (s_bit << 2) | size);
  } else if (scale == 1U) {
    if ((size & 1U) != 0U) return info;
    info.elem_size = 2U;
    info.lane_index = static_cast<uint8_t>(((info.is_q ? 1U : 0U) << 2) | (s_bit << 1) | (size >> 1));
  } else {
    if ((size & 2U) != 0U) return info;
    if ((size & 1U) == 0U) {
      info.elem_size = 4U;
      info.lane_index = static_cast<uint8_t>(((info.is_q ? 1U : 0U) << 1) | s_bit);
    } else {
      if (s_bit != 0U) return info;
      info.elem_size = 8U;
      info.lane_index = info.is_q ? 1U : 0U;
    }
  }
  info.total_bytes = static_cast<uint8_t>(selem * info.elem_size);
  info.valid = true;
  return info;
}

// ARM64-R2D3-002: DAIFSet accepts all CRm bits, ALLINT and PM
// share one selector and reserve CRm >= 4 (test_arm64_ir_decode_native).
inline const char* pstate_field(uint32_t w, unsigned& imm) {
  if ((w & 0xfff8f01fu) != 0xd500401fu) return nullptr;
  const unsigned op1 = (w >> 16) & 7u, op2 = (w >> 5) & 7u, cm = (w >> 8) & 15u;
  const char* name = nullptr;
  imm = cm;
  switch (op1 * 8 + op2) {
    case 3: name = "uao"; break;
    case 4: name = "pan"; break;
    case 5: name = "spsel"; break;
    case 8:
      if (cm < 4) name = cm < 2 ? "allint" : "pm";
      imm &= 1;
      break;
    case 25: name = "ssbs"; break;
    case 26: name = "dit"; break;
    case 27:
      if (cm >= 2 && cm < 8) name = cm < 4 ? "svcrsm" : cm < 6 ? "svcrza" : "svcrsmza";
      imm &= 1;
      break;
    case 28: name = "tco"; break;
    case 30: name = "daifset"; break;
    case 31: name = "daifclr"; break;
  }
  return name;
}

inline bool is_ldapur_stlur_insn(uint32_t w) {
  if ((w & 0x3F200C00u) != 0x19000000u) return false;
  const uint32_t size = (w >> 30) & 3u;
  const uint32_t opc = (w >> 22) & 3u;
  return !(opc == 2u && size == 3u) && !(opc == 3u && size >= 2u);
}

inline bool is_ldraa_ldrab_insn(uint32_t w) {
  return (w & 0xFF200400u) == 0xF8200400u;
}

inline MemOp decode_imm_mem(uint32_t w) {
  MemOp op{false, false, false, 0, 0, 0, 0};
  const bool is_unsigned_off = (w & 0x3B000000u) == 0x39000000u;
  const uint32_t idx_mode = (w >> 10) & 3u;
  const bool is_imm9_off = (w & 0x3B200000u) == 0x38000000u &&
                           (idx_mode == 0u || idx_mode == 1u || idx_mode == 3u);
  if (!is_unsigned_off && !is_imm9_off) return op;

  const uint32_t size = (w >> 30) & 3u;
  const uint32_t v = (w >> 26) & 1u;
  const uint32_t opc = (w >> 22) & 3u;

  uint8_t width = 0;
  bool is_store = false;
  if (v == 0u) {
    if (opc == 0u) {
      is_store = true;
      width = static_cast<uint8_t>(1u << size);
    } else if (opc == 1u) {
      is_store = false;
      width = static_cast<uint8_t>(1u << size);
    } else if (opc == 2u) {
      if (size == 3u) return op; // PRFM
      is_store = false;
      width = static_cast<uint8_t>(1u << size);
    } else {
      if (size >= 2u) return op;
      is_store = false;
      width = static_cast<uint8_t>(1u << size);
    }
  } else {
    const uint32_t scale = size | ((opc & 2u) ? 4u : 0u);
    if (scale > 4u) return op;
    is_store = (opc & 1u) == 0u;
    width = static_cast<uint8_t>(1u << scale);
  }

  int32_t disp = 0;
  if (is_unsigned_off) {
    const uint32_t imm12 = (w >> 10) & 0xFFFu;
    disp = static_cast<int32_t>(imm12 * static_cast<uint32_t>(width));
  } else {
    int32_t imm9 = static_cast<int32_t>((w >> 12) & 0x1FFu);
    if (imm9 & 0x100) imm9 |= ~0x1FF;
    disp = imm9;
  }

  op.valid = true;
  op.is_store = is_store;
  op.is_float = (v != 0u);
  op.width = width;
  op.rt = static_cast<uint8_t>(w & 31u);
  op.rn = static_cast<uint8_t>((w >> 5) & 31u);
  op.disp = disp;
  op.idx_mode = is_unsigned_off ? 0u : static_cast<uint8_t>(idx_mode);
  op.writeback = !is_unsigned_off && (idx_mode == 1u || idx_mode == 3u);
  op.is_post_index = !is_unsigned_off && (idx_mode == 1u);
  return op;
}

inline bool is_reg_offset_load(uint32_t w, uint8_t& rt, uint8_t& rn, uint8_t& rm, uint8_t& width) {
  if ((w & 0x3B200C00u) != 0x38200800u) return false;
  if (((w >> 14) & 1u) == 0u) return false;
  if ((w & 0x04000000u) != 0u) return false; // integer only
  const uint32_t size = (w >> 30) & 3u;
  const uint32_t opc = (w >> 22) & 3u;
  if (opc == 0u) return false; // store
  if (opc == 2u && size == 3u) return false; // PRFM
  if (opc == 3u && size >= 2u) return false;
  rt = static_cast<uint8_t>(w & 31u);
  rn = static_cast<uint8_t>((w >> 5) & 31u);
  rm = static_cast<uint8_t>((w >> 16) & 31u);
  width = static_cast<uint8_t>(1u << size);
  return true;
}

inline bool is_arith_add_sub(uint32_t w, bool& is_sub, bool& is_float,
                             uint8_t& rd, uint8_t& rn, uint8_t& rm, bool& has_rm) {
  // Integer ADD/ADDS/SUB/SUBS immediate
  if ((w & 0x1F800000u) == 0x11000000u) {
    const uint8_t d = static_cast<uint8_t>(w & 31u);
    if (d == 31u) return false; // exclude CMP/CMN and SP adjust
    is_sub = ((w >> 30) & 1u) != 0u;
    is_float = false;
    rd = d;
    rn = static_cast<uint8_t>((w >> 5) & 31u);
    rm = 31u;
    has_rm = false;
    return true;
  }
  // Integer ADD/ADDS/SUB/SUBS shifted register
  if ((w & 0x1F200000u) == 0x0B000000u && ((w >> 22) & 3u) != 3u) {
    const uint8_t d = static_cast<uint8_t>(w & 31u);
    if (d == 31u) return false; // exclude CMP/CMN
    is_sub = ((w >> 30) & 1u) != 0u;
    is_float = false;
    rd = d;
    rn = static_cast<uint8_t>((w >> 5) & 31u);
    rm = static_cast<uint8_t>((w >> 16) & 31u);
    has_rm = true;
    return true;
  }
  // Integer ADD/ADDS/SUB/SUBS extended register
  if ((w & 0x1FE00000u) == 0x0B200000u) {
    const uint8_t d = static_cast<uint8_t>(w & 31u);
    if (d == 31u) return false;
    is_sub = ((w >> 30) & 1u) != 0u;
    is_float = false;
    rd = d;
    rn = static_cast<uint8_t>((w >> 5) & 31u);
    rm = static_cast<uint8_t>((w >> 16) & 31u);
    has_rm = true;
    return true;
  }
  // Scalar FP FADD / FSUB (S or D): rd == 31 is valid (S31/D31)
  if ((w & 0xFF20EC00u) == 0x1E202800u) {
    const uint32_t ftype = (w >> 22) & 3u;
    const uint32_t opcode = (w >> 12) & 0xFu;
    if (ftype <= 1u && (opcode == 2u || opcode == 3u)) {
      is_sub = (opcode == 3u);
      is_float = true;
      rd = static_cast<uint8_t>(w & 31u);
      rn = static_cast<uint8_t>((w >> 5) & 31u);
      rm = static_cast<uint8_t>((w >> 16) & 31u);
      has_rm = true;
      return true;
    }
  }
  return false;
}

inline bool is_clamp_or_cond(uint32_t w) {
  if (is_cond_select(w)) return true; // CSEL/CSINC/CSINV/CSNEG
  if ((w & 0xFF200C00u) == 0x1E200C00u) return true; // FCSEL
  if ((w & 0xFF20CC00u) == 0x1E204800u) {
    const uint32_t op = (w >> 12) & 0xFu;
    if (op >= 4u && op <= 7u) return true; // FMAX/FMIN/FMAXNM/FMINNM
  }
  if ((w & 0x3F80001Fu) == 0x3100001Fu) return true; // CMP/CMN imm
  if ((w & 0x3F20001Fu) == 0x2B00001Fu) return true; // CMP/CMN reg
  if ((w & 0xFF20FC07u) == 0x1E202000u) return true; // FCMP/FCMPE
  return is_cond_branch(w);
}

inline bool is_cmp_imm(uint32_t w, uint8_t& rn, uint32_t& imm) {
  if ((w & 0x7F80001Fu) != 0x7100001Fu) return false; // SUBS WZR/XZR, Rn, #imm
  rn = static_cast<uint8_t>((w >> 5) & 31u);
  const uint32_t imm12 = (w >> 10) & 0xFFFu;
  const uint32_t sh = (w >> 22) & 1u;
  imm = sh ? (imm12 << 12) : imm12;
  return true;
}

inline bool is_b_hi_hs(uint32_t w, bool& is_hi) {
  if ((w & 0xFF000010u) != 0x54000000u) return false;
  const uint32_t cond = w & 0xFu;
  if (cond == 8u) {
    is_hi = true;
    return true;
  }
  if (cond == 2u) {
    is_hi = false;
    return true;
  }
  return false;
}

inline bool is_adrp(uint32_t w, uint8_t& rd, int64_t& page_delta) {
  if ((w & 0x9F000000u) != 0x90000000u) return false;
  const uint32_t immhi = (w >> 5) & 0x7FFFFu;
  const uint32_t immlo = (w >> 29) & 3u;
  int64_t imm = static_cast<int64_t>((immhi << 2) | immlo);
  if (imm & (1LL << 20)) imm |= ~((1LL << 21) - 1LL);
  rd = static_cast<uint8_t>(w & 31u);
  page_delta = imm << 12;
  return true;
}

inline bool is_adr(uint32_t w, uint8_t& rd, int64_t& delta) {
  if ((w & 0x9F000000u) != 0x10000000u) return false;
  const uint32_t immhi = (w >> 5) & 0x7FFFFu;
  const uint32_t immlo = (w >> 29) & 3u;
  int64_t imm = static_cast<int64_t>((immhi << 2) | immlo);
  if (imm & (1LL << 20)) imm |= ~((1LL << 21) - 1LL);
  rd = static_cast<uint8_t>(w & 31u);
  delta = imm;
  return true;
}

inline bool is_add_imm(uint32_t w, uint8_t& rd, uint8_t& rn, uint32_t& imm) {
  if ((w & 0x7F800000u) != 0x11000000u) return false;
  rd = static_cast<uint8_t>(w & 31u);
  rn = static_cast<uint8_t>((w >> 5) & 31u);
  const uint32_t imm12 = (w >> 10) & 0xFFFu;
  const uint32_t sh = (w >> 22) & 1u;
  imm = sh ? (imm12 << 12) : imm12;
  return true;
}

inline bool is_stp_fp_lr(uint32_t w) {
  return (w & 0xFFC07FFFu) == 0xA9807BFDu ||
         (w & 0xFFC07FFFu) == 0xA9007BFDu;
}

inline bool is_sub_sp_imm(uint32_t w, uint32_t& bytes) {
  if ((w & 0xFF8003FFu) != 0xD10003FFu) return false;
  const uint32_t imm12 = (w >> 10) & 0xFFFu;
  const uint32_t sh = (w >> 22) & 1u;
  bytes = sh ? (imm12 << 12) : imm12;
  return true;
}

inline InsnClass classify_insn(uint32_t w) {
  // 1. Hardware crypto & system calls
  if (is_hw_crypto(w) || pauth_destination(w) < 32 || w == 0xd50324ffu) return InsnClass::CRYPTO_SYS;
  if ((w & 0xFFE0001Fu) == 0xD4000001u) return InsnClass::CRYPTO_SYS; // SVC

  // 2. Calls & Branches
  if ((w & 0xFC000000u) == 0x94000000u) return InsnClass::CALL_DIR;
  if ((w & 0xFFFFFC1Fu) == 0xD63F0000u || is_pauth_blr(w)) return InsnClass::CALL_IND;
  if (is_cond_branch(w)) return InsnClass::COND_BR;
  if (is_uncond_branch(w) || is_ret(w)) return InsnClass::UNCOND_BR;

  // 3. Load / Store (both integer and FP checked BEFORE FP_SIMD)
  if (is_ldr_literal(w)) return InsnClass::LOAD;
  if (is_lse_rmw(w)) {
    // STADD etc. are the non-acquiring Rt=ZR aliases (not SWP).
    const bool store_alias = (w & 0x0080801Fu) == 31u;
    return store_alias ? InsnClass::STORE : InsnClass::LOAD;
  }
  const MemOp mem = decode_imm_mem(w);
  if (mem.valid) return mem.is_store ? InsnClass::STORE : InsnClass::LOAD;
  {
    uint8_t rt = 0, rn = 0, rm = 0, width = 0;
    if (is_reg_offset_load(w, rt, rn, rm, width)) return InsnClass::LOAD;
  }
  // Register-offset store (int or FP) / pre-post-index single load-store / LDP-STP
  if ((w & 0x3B200C00u) == 0x38200800u) {
    if (((w >> 14) & 1u) == 0u) return InsnClass::OTHER;
    const uint32_t size = (w >> 30) & 3u;
    const uint32_t v = (w >> 26) & 1u;
    const uint32_t opc = (w >> 22) & 3u;
    if (v == 0u) {
      if ((opc == 2u && size == 3u) || (opc == 3u && size >= 2u)) {
        return InsnClass::OTHER;
      }
      return (opc == 0u) ? InsnClass::STORE : InsnClass::LOAD;
    }
    const uint32_t scale = size | ((opc & 2u) ? 4u : 0u);
    if (scale > 4u) return InsnClass::OTHER;
    return ((opc & 1u) == 0u) ? InsnClass::STORE : InsnClass::LOAD;
  }
  if ((w & 0x3B200400u) == 0x38000400u) {
    const uint32_t size = (w >> 30) & 3u;
    const uint32_t v = (w >> 26) & 1u;
    const uint32_t opc = (w >> 22) & 3u;
    if (v == 0u) {
      if ((opc == 2u && size == 3u) || (opc == 3u && size >= 2u)) {
        return InsnClass::OTHER;
      }
      return (opc == 0u) ? InsnClass::STORE : InsnClass::LOAD;
    }
    const uint32_t scale = size | ((opc & 2u) ? 4u : 0u);
    if (scale > 4u) return InsnClass::OTHER;
    return ((opc & 1u) == 0u) ? InsnClass::STORE : InsnClass::LOAD;
  }
  if (is_ldapr_insn(w) || is_ldraa_ldrab_insn(w)) return InsnClass::LOAD;
  if (is_ldapur_stlur_insn(w)) {
    return (((w >> 22) & 3u) == 0u) ? InsnClass::STORE : InsnClass::LOAD;
  }
  if (is_neon_struct_ldst(w)) {
    // PR #10194 DEC-003. 0x0c001000 has no register list and no store.
    // Use the same decoder as the memory API (test_arm64_decode_native.cpp).
    const auto info = decode_neon_struct(w);
    if (!info.valid) return InsnClass::OTHER;
    return info.is_load ? InsnClass::LOAD : InsnClass::STORE;
  }
  if ((w & 0x3A000000u) == 0x28000000u) {
    const uint32_t opc = (w >> 30) & 3u;
    const bool is_fp = ((w >> 26) & 1u) != 0u;
    const uint32_t mode = (w >> 23) & 3u;
    if (opc == 3u || (!is_fp && opc == 1u && mode == 0u)) return InsnClass::OTHER;
    return ((w >> 22) & 1u) ? InsnClass::LOAD : InsnClass::STORE; // LDP / STP
  }

  // 4. FP / SIMD data processing
  if ((w & 0x1E000000u) == 0x1E000000u ||
      (w & 0x0F000000u) == 0x0E000000u ||
      (w & 0x5E000000u) == 0x4E000000u) {
    return InsnClass::FP_SIMD;
  }

  // 5. Multiply / Divide
  if ((w & 0x1F000000u) == 0x1B000000u ||
      (w & 0x7FE0F800u) == 0x1AC00800u) {
    return InsnClass::MULDIV;
  }

  // 6. Integer Arithmetic (including ADC/ADCS/SBC/SBCS)
  if ((w & 0x1F800000u) == 0x11000000u ||
      (w & 0x1F000000u) == 0x0B000000u ||
      (w & 0x1FE0FC00u) == 0x1A000000u) {
    return InsnClass::ARITH;
  }

  // 7. Bitwise (excluding MOV alias ORR with Rn == 31)
  if (is_one_source_bit_op(w)) return InsnClass::BITWISE;
  if ((w & 0x1F000000u) == 0x0A000000u) {
    const uint32_t opc = (w >> 29) & 3u;
    const uint32_t N = (w >> 21) & 1u;
    const uint32_t rn = (w >> 5) & 31u;
    if (opc == 1u && N == 0u && rn == 31u) return InsnClass::OTHER; // MOV reg alias
    return InsnClass::BITWISE;
  }
  if ((w & 0x1F800000u) == 0x12000000u) {
    const uint32_t opc = (w >> 29) & 3u;
    const uint32_t rn = (w >> 5) & 31u;
    if (opc == 1u && rn == 31u) return InsnClass::OTHER; // MOV imm alias
    return InsnClass::BITWISE;
  }
  if ((w & 0x1F800000u) == 0x13000000u ||
      (w & 0x7FE0F000u) == 0x1AC02000u ||
      is_extr(w)) {
    return InsnClass::BITWISE;
  }

  return InsnClass::OTHER;
}

inline constexpr bool is_fp_to_int(uint32_t w) {
  const unsigned type = (w >> 22) & 3u;
  if ((w & 0x7f20fc00U) != 0x1e200000U) return false;
  const unsigned op = (w >> 16) & 31U;
  const unsigned sf = w >> 31;
  if (type == 2) return sf && (op == 14 || op == 15); // FMOV D[1]
  if (op == 30) return !sf && type == 1; // FJCVTZS
  if (op == 6 || op == 7) return type == 3 || sf == type;
  return op < 6 || (op & 7U) < 2;
}
inline constexpr bool is_fp_fixed_convert(uint32_t w) {
  const unsigned type = (w >> 22) & 3u;
  if ((w & 0x7f200000U) != 0x1e000000U || type == 2) return false;
  const unsigned op = (w >> 16) & 30U;
  return (op == 2 || op == 24) && ((w >> 31) || ((w >> 10) & 63U) >= 32);
}
// PR #10194 DEC-004 (test_arm64_decode_native.cpp). 0xc8c00000 is
// unallocated. Check the fixed fields before reporting *any* memory effect.
inline constexpr bool valid_exclusive_or_cas(uint32_t w) {
  const bool ordered = (w & (1U << 23)) != 0;
  const bool load = (w & (1U << 22)) != 0;
  const bool pair = (w & (1U << 21)) != 0;
  const bool rt2_fixed = ((w >> 10) & 31U) == 31U;
  const bool rs_fixed = ((w >> 16) & 31U) == 31U;
  if (ordered) return rt2_fixed && (pair || rs_fixed); // CAS or LD(A)R/ST(L)R
  if (pair && (w >> 30) < 2U) {
    return rt2_fixed && ((((w >> 16) & 31U) | (w & 31U)) & 1U) == 0U; // CASP starts at even registers
  }
  return (pair || rt2_fixed) && (!load || rs_fixed);
}

inline RegUsage decode_reg_usage(uint32_t w) {
  RegUsage u{0, 0, 0, 0, 0, 0, false, false, false};

  auto add_gp_r = [&](uint8_t r) { if (r < 31u) u.gp_read |= (1u << r); };
  auto add_gp_w = [&](uint8_t r, bool is64) {
    if (r < 31u) {
      u.gp_write |= (1u << r);
      if (r == 0u) u.ret_write_kind = is64 ? 2u : 1u;
    }
  };
  auto add_fp_r = [&](uint8_t r) { if (r < 32u) u.fp_read |= (1u << r); };
  auto add_fp_w = [&](uint8_t r, bool is64) {
    if (r < 32u) {
      u.fp_write |= (1u << r);
      if (r == 0u) u.ret_write_kind = is64 ? 4u : 3u;
    }
  };

  const uint32_t pac = pauth_destination(w);
  if (pac < 32) {
    add_gp_w(pac, true);
    if ((w & 0xffe0fc00u) == 0x9ac03000u) { // PACGA uses Xn and Xm, not old Xd
      add_gp_r((w >> 5) & 31);
      add_gp_r((w >> 16) & 31);
    } else {
      add_gp_r(pac);
      if ((w & 0xffffff3fu) == 0xd503211fu) add_gp_r(16);
      if ((w & 0xffffe000u) == 0xdac10000u) add_gp_r((w >> 5) & 31);
    }
    return u;
  }
  if (is_ret(w)) {
    u.is_ret = true;
    // REG-PAC-LINK (test_auto_scan_edges_native.cpp): RETAASPPCR X16
    // reads LR and X16. RETAA and immediate forms read only LR.
    if ((w & 0xfffffbe0u) == 0xd65f0be0u) {
      add_gp_r(30);
      add_gp_r(w & 31u);
    } else if (is_ret_sppc_imm(w)) add_gp_r(30);
    return u;
  }
  if ((w & 0xFC000000u) == 0x94000000u) { // BL
    u.is_call = true;
    return u;
  }
  if ((w & 0xFFFFFC1Fu) == 0xD63F0000u || is_pauth_blr(w)) { // BLR / BLRAA*
    u.is_call = true;
    add_gp_r(static_cast<uint8_t>((w >> 5) & 31u));
    // REG-PAC-LINK: BLRAA X9,X10 writes LR even with a zero modifier.
    if (is_pauth_blr(w)) add_gp_w(30, true);
    if (is_pauth_blr(w) && (w & 0x01000000u) != 0u) {
      add_gp_r(static_cast<uint8_t>(w & 31u));
    }
    return u;
  }
  if ((w & 0xFC000000u) == 0x14000000u) { // B
    u.is_branch = true;
    return u;
  }
  if ((w & 0xFFFFFC1Fu) == 0xD61F0000u || is_pauth_br(w)) { // BR / BRAA*
    u.is_branch = true;
    add_gp_r(static_cast<uint8_t>((w >> 5) & 31u));
    if (is_pauth_br(w) && (w & 0x01000000u) != 0u) {
      add_gp_r(static_cast<uint8_t>(w & 31u));
    }
    return u;
  }
  if ((w & 0xFF000010u) == 0x54000000u) { // B.cond
    u.is_branch = true;
    return u;
  }
  if ((w & 0x7E000000u) == 0x34000000u || (w & 0x7E000000u) == 0x36000000u) { // CBZ/CBNZ/TBZ/TBNZ
    u.is_branch = true;
    add_gp_r(static_cast<uint8_t>(w & 31u));
    return u;
  }

  // Immediate Load / Store (unsigned offset, unscaled, pre-index, post-index)
  const MemOp mem = decode_imm_mem(w);
  if (mem.valid) {
    if (mem.rn < 31u) {
      u.gp_read |= (1u << mem.rn);
      u.gp_base_read |= (1u << mem.rn);
      const bool is_unsigned_off = (w & 0x3B000000u) == 0x39000000u;
      const uint32_t idx_mode = (w >> 10) & 3u;
      if (!is_unsigned_off && (idx_mode == 1u || idx_mode == 3u)) {
        u.gp_write |= (1u << mem.rn); // pre/post-index writeback
      }
    }
    if (mem.is_store) {
      if (mem.is_float) add_fp_r(mem.rt);
      else add_gp_r(mem.rt);
    } else {
      const bool is_signed64 = !mem.is_float && (((w >> 22) & 3u) == 2u);
      if (mem.is_float) add_fp_w(mem.rt, mem.width >= 8u);
      else add_gp_w(mem.rt, mem.width >= 8u || is_signed64);
    }
    return u;
  }

  // B10-010: LDXR X19,[X1] and FMOV X19,D0 invalidate ADRP X19.
  // Match the target decoder's fixed fields. See test_arm64_decode_native
  // and test_hexsig_engine_native for stores, reverse moves and reserved forms.
  if ((w & 0x3f000000u) == 0x08000000u) {
    if (!valid_exclusive_or_cas(w)) return u;
    const bool ordered = (w & 0x00800000u) != 0;
    const bool pair = (w & 0x00200000u) != 0;
    const unsigned size = w >> 30;
    const uint8_t rs = (w >> 16) & 31u, rt = w & 31u, rt2 = (w >> 10) & 31u;
    add_gp_r((w >> 5) & 31u);
    u.gp_base_read = u.gp_read;
    if (pair && (ordered || size < 2)) { // CAS / CASP update compare registers
      const bool is64 = ordered ? size == 3 : size == 1;
      add_gp_r(rs);
      add_gp_r(rt);
      add_gp_w(rs, is64);
      if (!ordered) {
        add_gp_r(rs + 1);
        add_gp_r(rt + 1);
        add_gp_w(rs + 1, is64);
      }
    } else if (w & 0x00400000u) {
      add_gp_w(rt, size == 3);
      if (pair) add_gp_w(rt2, size == 3);
    } else {
      add_gp_r(rt);
      if (pair) add_gp_r(rt2);
      if (!ordered) add_gp_w(rs, false); // STXR/STXP status
    }
    return u;
  }
  if (is_lse_rmw(w)) {
    add_gp_r((w >> 5) & 31u);
    u.gp_base_read = u.gp_read;
    add_gp_r((w >> 16) & 31u);
    add_gp_w(w & 31u, (w >> 30) == 3u); // LSE RMW / SWP
    return u;
  }
  if (is_fp_to_int(w) || is_fp_fixed_convert(w)) {
    const unsigned op = (w >> 16) & 31u;
    const unsigned type = (w >> 22) & 3u;
    const uint8_t rn = (w >> 5) & 31u, rd = w & 31u;
    if (op == 2 || op == 3 || op == 7 || op == 15) {
      add_gp_r(rn);
      if (op == 15) add_fp_r(rd); // FMOV Vd.D[1], Xn preserves D[0]
      add_fp_w(rd, type == 1 || type == 2);
    } else {
      add_fp_r(rn);
      add_gp_w(rd, (w >> 31) != 0);
    }
    return u;
  }

  // ARM64-R3D1-002: MRS X0,TPIDR_EL0 defines X0, MSR reads it.
  // SYS/SYSL also use Rt. PSTATE immediates have no GP operand.
  // See test_arm64_decode_native.
  if ((w & 0xffc00000u) == 0xd5000000u && (w & 0x00180000u)) {
    if (w & 0x00200000u) add_gp_w(w & 31u, true);
    else add_gp_r(w & 31u);
    return u;
  }

  // DEC-D2-007: LDR Q2,literal writes V2, never X2. Exclude PRFM
  // and reserved V=1,opc=3 (test_arm64_decode_native).
  if (is_ldr_literal(w)) {
    if (w & 0x04000000u) add_fp_w(w & 31u, (w >> 30) != 0u);
    else add_gp_w(w & 31u, (w >> 30) != 0u);
    return u;
  }

  // DEC-D2-006: STR Q0,[X2,X3,LSL #4] consumes V0 and both GP
  // inputs. Reuse the validity checks in classify_insn for both banks.
  if ((w & 0x3b200c00u) == 0x38200800u) {
    const auto kind = classify_insn(w);
    if (kind != InsnClass::LOAD && kind != InsnClass::STORE) return u;
    const uint8_t rt = w & 31u;
    add_gp_r((w >> 5) & 31u);
    u.gp_base_read = u.gp_read;
    add_gp_r((w >> 16) & 31u);
    const bool vector = (w & 0x04000000u) != 0;
    if (kind == InsnClass::STORE) {
      if (vector) add_fp_r(rt);
      else add_gp_r(rt);
    } else if (vector) {
      add_fp_w(rt, (w >> 30) == 3u || (w & 0x00800000u));
    } else {
      add_gp_w(rt, (w >> 30) == 3u || ((w >> 22) & 3u) == 2u);
    }
    return u;
  }

  // LDAPR / LDAPUR / STLUR / LDRAA / LDRAB
  if (is_ldapr_insn(w)) {
    const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
    const uint8_t rt = static_cast<uint8_t>(w & 31u);
    const bool post = is_ldapr_post_index(w);
    if (rn < 31u) {
      u.gp_read |= (1u << rn);
      u.gp_base_read |= (1u << rn);
      if (post) add_gp_w(rn, true);
    }
    add_gp_w(rt, ((w >> 30) & 3u) == 3u);
    // HEX-AUDIT-R2-B-01: 0x99c00800 has Rt==Rn==0. Arm constrains
    // overlapping writeback; invalidate X0, but do not infer a return width.
    if (post && rn == 0u && rt == 0u) u.ret_write_kind = 0u;
    return u;
  }
  if (is_ldapur_stlur_insn(w)) {
    const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
    const uint8_t rt = static_cast<uint8_t>(w & 31u);
    const uint32_t size = (w >> 30) & 3u;
    const uint32_t opc = (w >> 22) & 3u;
    if (rn < 31u) { u.gp_read |= (1u << rn); u.gp_base_read |= (1u << rn); }
    if (opc == 0u) add_gp_r(rt);
    else add_gp_w(rt, size == 3u || opc == 2u);
    return u;
  }
  if (is_ldraa_ldrab_insn(w)) {
    const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
    const uint8_t rt = static_cast<uint8_t>(w & 31u);
    if (rn < 31u) {
      u.gp_read |= (1u << rn);
      u.gp_base_read |= (1u << rn);
      // REG-AUTH-WB: LDRAA X1,[X0,#8]! updates X0 as a 64-bit base.
      // Rt == Rn constrains writeback (test_scan_register_effects).
      if (w & 0x800u) add_gp_w(rn, true);
    }
    add_gp_w(rt, true);
    if ((w & 0x800u) && rn == 0u && rt == 0u) u.ret_write_kind = 0u;
    return u;
  }

  // NEON structure LD1..4 / ST1..4
  if (is_neon_struct_ldst(w)) {
    const auto info = decode_neon_struct(w);
    if (!info.valid) return u;
    const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
    const uint8_t rt = static_cast<uint8_t>(w & 31u);
    const bool is_load = ((w >> 22) & 1u) != 0u;
    const bool is_post = ((w >> 23) & 1u) != 0u;
    if (rn < 31u) {
      u.gp_read |= (1u << rn);
      u.gp_base_read |= (1u << rn);
      if (is_post) u.gp_write |= (1u << rn);
    }
    if (is_post) {
      const uint8_t rm = static_cast<uint8_t>((w >> 16) & 31u);
      add_gp_r(rm);
    }
    // PR #10194 DEC-005. 0x4cc64bff writes V31,V0,V1. Lane loads
    // preserve the other lanes (test_arm64_decode_native.cpp).
    for (unsigned i = 0; i < info.num_regs; ++i) {
      const uint8_t reg = (rt + i) & 31u;
      if (is_load) add_fp_w(reg, true);
      if (!is_load || (info.is_single && !info.is_replicate)) add_fp_r(reg);
    }
    return u;
  }

  // LDP / STP
  if ((w & 0x3A000000u) == 0x28000000u) {
    const uint8_t rt = static_cast<uint8_t>(w & 31u);
    const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
    const uint8_t rt2 = static_cast<uint8_t>((w >> 10) & 31u);
    const bool is_load = ((w >> 22) & 1u) != 0u;
    const bool is_fp = ((w >> 26) & 1u) != 0u;
    const uint32_t opc = (w >> 30) & 3u;
    const uint32_t mode = (w >> 23) & 3u;
    if (opc == 3u || (!is_fp && opc == 1u && mode == 0u)) return u;
    const bool is64 = (opc != 0u);
    if (rn < 31u) {
      u.gp_read |= (1u << rn);
      u.gp_base_read |= (1u << rn);
    }
    if (mode == 1u || mode == 3u) {
      add_gp_w(rn, true);
    }
    if (is_load) {
      if (is_fp) { add_fp_w(rt, is64); add_fp_w(rt2, is64); }
      else { add_gp_w(rt, is64); add_gp_w(rt2, is64); }
    } else {
      if (is_fp) { add_fp_r(rt); add_fp_r(rt2); }
      else { add_gp_r(rt); add_gp_r(rt2); }
    }
    return u;
  }

  // MOVZ / MOVN / MOVK
  if ((w & 0x1F800000u) == 0x12800000u) {
    const bool is64 = ((w >> 31) & 1u) != 0u;
    const uint32_t opc = (w >> 29) & 3u;
    const uint32_t hw = (w >> 21) & 3u;
    if (opc == 1u || (!is64 && hw >= 2u)) return u;
    const uint8_t rd = static_cast<uint8_t>(w & 31u);
    if (opc == 3u) add_gp_r(rd); // MOVK reads rd
    add_gp_w(rd, is64);
    return u;
  }

  // ADRP / ADR
  if ((w & 0x1F000000u) == 0x10000000u) {
    add_gp_w(static_cast<uint8_t>(w & 31u), true);
    return u;
  }

  // Integer ADD/SUB imm (including CMP/CMN imm)
  if ((w & 0x1F800000u) == 0x11000000u) {
    const bool is64 = ((w >> 31) & 1u) != 0u;
    const uint8_t rd = static_cast<uint8_t>(w & 31u);
    const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
    add_gp_r(rn);
    add_gp_w(rd, is64);
    return u;
  }

  // Integer ADD/SUB reg (including CMP/CMN reg)
  if ((w & 0x1F000000u) == 0x0B000000u) {
    const bool is64 = ((w >> 31) & 1u) != 0u;
    add_gp_r(static_cast<uint8_t>((w >> 5) & 31u));
    add_gp_r(static_cast<uint8_t>((w >> 16) & 31u));
    add_gp_w(static_cast<uint8_t>(w & 31u), is64);
    return u;
  }

  // Logical reg (ORR/AND/EOR/BIC including MOV reg)
  if ((w & 0x1F000000u) == 0x0A000000u) {
    const bool is64 = ((w >> 31) & 1u) != 0u;
    add_gp_r(static_cast<uint8_t>((w >> 5) & 31u));
    add_gp_r(static_cast<uint8_t>((w >> 16) & 31u));
    add_gp_w(static_cast<uint8_t>(w & 31u), is64);
    return u;
  }

  // C2-001 (test_arm64_decode_native.cpp): CCMP X1,#3,#0,eq uses only X1.
  // Bit 11 selects imm5 instead of Rm, and NZCV is never Rd.
  if (is_cond_compare(w)) {
    add_gp_r((w >> 5) & 31u);
    if ((w & 0x800u) == 0u) add_gp_r((w >> 16) & 31u);
    return u;
  }

  // Logical imm / Bitfield
  if (is_logic_imm(w) || is_bitfield(w)) {
    if (is_bfm(w)) add_gp_r(w & 31u); // BFM preserves Rd
    const bool is64 = ((w >> 31) & 1u) != 0u;
    add_gp_r(static_cast<uint8_t>((w >> 5) & 31u));
    add_gp_w(static_cast<uint8_t>(w & 31u), is64);
    return u;
  }

  // ADC / ADCS / SBC / SBCS
  if ((w & 0x1FE0FC00u) == 0x1A000000u) {
    const bool is64 = ((w >> 31) & 1u) != 0u;
    add_gp_r(static_cast<uint8_t>((w >> 5) & 31u));
    add_gp_r(static_cast<uint8_t>((w >> 16) & 31u));
    add_gp_w(static_cast<uint8_t>(w & 31u), is64);
    return u;
  }

  // EXTR (Extract register / ROR immediate)
  if (is_extr(w)) {
    const bool is64 = ((w >> 31) & 1u) != 0u;
    add_gp_r(static_cast<uint8_t>((w >> 5) & 31u));
    add_gp_r(static_cast<uint8_t>((w >> 16) & 31u));
    add_gp_w(static_cast<uint8_t>(w & 31u), is64);
    return u;
  }

  if (is_one_source_bit_op(w) || is_cssc_unary(w) || is_cssc_imm(w) || is_crc32(w)) {
    add_gp_r((w >> 5) & 31u);
    if (is_crc32(w)) add_gp_r((w >> 16) & 31u);
    add_gp_w(w & 31u, !is_crc32(w) && (w >> 31) != 0);
    return u;
  }

  // Multiply / Divide / CSEL / LSLV..RORV
  if ((w & 0x1F000000u) == 0x1B000000u ||
      (w & 0x7FE0F800u) == 0x1AC00800u ||
      (w & 0x7fe0f000u) == 0x1ac02000u || is_cssc_reg(w) || is_cond_select(w)) {
    const bool is64 = ((w >> 31) & 1u) != 0u;
    add_gp_r(static_cast<uint8_t>((w >> 5) & 31u));
    add_gp_r(static_cast<uint8_t>((w >> 16) & 31u));
    if ((w & 0x1F000000u) == 0x1B000000u) {
      // MADD/MSUB/SMADDL/SMSUBL/UMADDL/UMSUBL read Ra (bits[14:10])
      const uint32_t op31 = (w >> 21) & 7u;
      if (op31 == 0u || op31 == 1u || op31 == 5u) {
        add_gp_r(static_cast<uint8_t>((w >> 10) & 31u));
      }
    }
    add_gp_w(static_cast<uint8_t>(w & 31u), is64);
    return u;
  }

  // DEC-D2-002/006: FNMADD H0,H1,H2,H3 also consumes Ra. FCSEL
  // consumes both candidates. Type 3 is half, only type 2 is reserved.
  // See test_arm64_decode_native.
  const bool madd = (w & 0xff000000u) == 0x1f000000u;
  if (madd || (w & 0xff200c00u) == 0x1e200c00u ||
      ((w & 0xff200c00u) == 0x1e200800u && ((w >> 12) & 15u) <= 8u)) {
    const uint32_t ftype = (w >> 22) & 3u;
    if (ftype != 2u) {
      add_fp_r(static_cast<uint8_t>((w >> 5) & 31u));
      add_fp_r(static_cast<uint8_t>((w >> 16) & 31u));
      if (madd) add_fp_r((w >> 10) & 31u);
      add_fp_w(static_cast<uint8_t>(w & 31u), ftype == 1u);
      return u;
    }
  }

  // Scalar FP 1-source (FMOV/FABS/FNEG/FSQRT/FCVT)
  if ((w & 0xFF207C00u) == 0x1E204000u) {
    const uint32_t ftype = (w >> 22) & 3u;
    const uint32_t opcode = (w >> 15) & 0x3Fu;
    if (opcode >= 4u && opcode <= 7u) {
      // FCVT: bits[16:15] encode destination precision (0=S/32-bit, 1=D/64-bit, 3=H/16-bit)
      const uint32_t dst_opc = opcode & 3u;
      if (ftype != dst_opc && ftype != 2u && dst_opc != 2u) {
        add_fp_r(static_cast<uint8_t>((w >> 5) & 31u));
        add_fp_w(static_cast<uint8_t>(w & 31u), dst_opc == 1u);
        return u;
      }
    } else if (ftype != 2u && opcode != 13u && (opcode < 16u || (opcode <= 19u && ftype != 3u))) {
      add_fp_r(static_cast<uint8_t>((w >> 5) & 31u));
      add_fp_w(static_cast<uint8_t>(w & 31u), ftype == 1u);
      return u;
    }
  }

  // Scalar FCMP
  if ((w & 0xFF20FC07u) == 0x1E202000u) {
    const uint32_t ftype = (w >> 22) & 3u;
    if (ftype != 2u) {
      add_fp_r(static_cast<uint8_t>((w >> 5) & 31u));
      if (((w >> 3) & 1u) == 0u) add_fp_r(static_cast<uint8_t>((w >> 16) & 31u));
      return u;
    }
  }

  // Scalar FP imm (FMOV S/D, #imm)
  if ((w & 0xFF201FE0u) == 0x1E201000u) {
    const uint32_t ftype = (w >> 22) & 3u;
    if (ftype != 2u) {
      add_fp_w(static_cast<uint8_t>(w & 31u), ftype == 1u);
      return u;
    }
  }

  return u;
}

// ARM64-R2D1-001/R1D1-001/R3D1-001: ADC, variable shifts and
// e.g. LDRAA X0,[X1,#8]! must invalidate pending RMW bases just like
// the usage scan. Keep one authoritative mask (test_arm64_decode_native).
inline uint32_t gp_write_reg_mask(uint32_t w) {
  return decode_reg_usage(w).gp_write;
}

// Shared RMW+Clamp core used by both Track 1 (scanner) and Track 8 (behavior classifier).
// Guarantees 1:1 parity between C++/WASM and JS fallback.
inline uint32_t scan_arm64_rmw_core(const uint8_t* code_ptr, uint32_t code_len,
                                    RmwHit* out_hits, uint32_t max_out,
                                    RmwSummary* summary) {
  if (summary) {
    summary->total = 0;
    summary->clamped_sub = 0;
    summary->unclamped_sub = 0;
    summary->add_rmw = 0;
  }
  if (!code_ptr || code_len < 4u) return 0u;
  if (out_hits && max_out == 0u) return 0u;

  struct PendingLoad {
    bool is_float;
    uint8_t val_reg;
    uint8_t base_reg;
    uint8_t width;
    uint8_t op_kind; // 0=none, 1=sub, 2=add
    bool clamped;
    int32_t disp;
    uint32_t load_off;
    uint32_t arith_off;
    bool unit_step = false;
  };

  constexpr uint32_t MAX_PENDING = 16u;
  constexpr uint32_t MAX_WINDOW_BYTES = 64u; // 16 instructions
  PendingLoad pending[MAX_PENDING];

  uint16_t active_mask = 0u;
  uint16_t modified_mask = 0u;
  uint32_t active_base_mask = 0u;

  const uint32_t limit = code_len & ~3u;
  uint32_t written = 0u;
  uint32_t total = 0u;

  auto rebuild_base_mask = [&]() {
    uint32_t bm = 0u;
    uint16_t m = active_mask;
    while (m) {
      const uint32_t i = static_cast<uint32_t>(__builtin_ctz(m));
      m &= static_cast<uint16_t>(m - 1u);
      bm |= (1u << pending[i].base_reg);
    }
    active_base_mask = bm;
  };

  auto invalidate_base_reg = [&](uint8_t reg) {
    if (reg >= 31u) return;
    const uint32_t rbit = 1u << reg;
    if ((active_base_mask & rbit) == 0u) return;
    uint16_t m = active_mask;
    while (m) {
      const uint32_t i = static_cast<uint32_t>(__builtin_ctz(m));
      m &= static_cast<uint16_t>(m - 1u);
      if (pending[i].base_reg == reg) {
        const uint16_t bit = static_cast<uint16_t>(1u << i);
        active_mask &= static_cast<uint16_t>(~bit);
        modified_mask &= static_cast<uint16_t>(~bit);
      }
    }
    active_base_mask &= ~rbit;
  };

  for (uint32_t off = 0u; off < limit; off += 4u) {
    const uint32_t w = read_u32_le(code_ptr, off);

    if (active_mask == 0u) {
      // Fast path when no pending loads: only a non-post-index immediate load can start a sequence
      const MemOp mem = decode_imm_mem(w);
      if (mem.valid && !mem.is_store && !mem.is_post_index && mem.rn != 31u && mem.rn != 29u &&
          (mem.is_float || mem.rt != 31u)) {
        const int32_t eff_disp = mem.writeback ? 0 : mem.disp;
        pending[0] = PendingLoad{
          mem.is_float, mem.rt, mem.rn, mem.width, 0u, false, eff_disp, off, 0u
        };
        active_mask = 1u;
        modified_mask = 0u;
        active_base_mask = (1u << mem.rn);
      }
      continue;
    }

    // Expire loads older than 16 instructions
    {
      uint16_t m = active_mask;
      bool expired = false;
      while (m) {
        const uint32_t i = static_cast<uint32_t>(__builtin_ctz(m));
        m &= static_cast<uint16_t>(m - 1u);
        if ((off - pending[i].load_off) > MAX_WINDOW_BYTES) {
          const uint16_t bit = static_cast<uint16_t>(1u << i);
          active_mask &= static_cast<uint16_t>(~bit);
          modified_mask &= static_cast<uint16_t>(~bit);
          expired = true;
        }
      }
      if (expired) {
        if (active_mask == 0u) {
          active_base_mask = 0u;
          const MemOp mem = decode_imm_mem(w);
          if (mem.valid && !mem.is_store && !mem.is_post_index && mem.rn != 31u && mem.rn != 29u &&
              (mem.is_float || mem.rt != 31u)) {
            const int32_t eff_disp = mem.writeback ? 0 : mem.disp;
            pending[0] = PendingLoad{
              mem.is_float, mem.rt, mem.rn, mem.width, 0u, false, eff_disp, off, 0u
            };
            active_mask = 1u;
            modified_mask = 0u;
            active_base_mask = (1u << mem.rn);
          }
          continue;
        }
        rebuild_base_mask();
      }
    }

    // Control-flow barriers clear all pending loads
    if (is_call_or_ret(w) || is_uncond_branch(w)) {
      active_mask = 0u;
      modified_mask = 0u;
      active_base_mask = 0u;
      continue;
    }

    // Mark clamp/cond only on pending loads referenced by the clamp (or conditional branches)
    if (is_clamp_or_cond(w)) {
      const bool cond_br = is_cond_branch(w);
      const RegUsage clamp_u = cond_br ? RegUsage{} : decode_reg_usage(w);
      uint16_t m = active_mask;
      while (m) {
        const uint32_t i = static_cast<uint32_t>(__builtin_ctz(m));
        m &= static_cast<uint16_t>(m - 1u);
        if (cond_br) {
          pending[i].clamped = true;
        } else {
          const uint32_t vbit = pending[i].val_reg < 32u ? (1u << pending[i].val_reg) : 0u;
          const uint32_t ref_mask = pending[i].is_float
              ? (clamp_u.fp_read | clamp_u.fp_write)
              : (clamp_u.gp_read | clamp_u.gp_write);
          if ((ref_mask & vbit) != 0u) pending[i].clamped = true;
        }
      }
    }

    // 1. Check immediate memory load/store
    const MemOp mem = decode_imm_mem(w);
    if (mem.valid) {
      if (!mem.is_store) {
        // If integer load overwrites a pending load's base_reg, invalidate it
        if (!mem.is_float && mem.rt < 31u) {
          invalidate_base_reg(mem.rt);
        }
        // Pre/post-index writeback mutates Rn, invalidating any prior pending loads using Rn
        if (mem.writeback && mem.rn < 31u) {
          invalidate_base_reg(mem.rn);
        }
        // Exclude post-index loads (Rn moved past loaded address), SP (31), FP (29), and XZR/WZR (31)
        if (!mem.is_post_index && mem.rn != 31u && mem.rn != 29u && (mem.is_float || mem.rt != 31u)) {
          int32_t slot = -1;
          uint16_t m = active_mask;
          while (m) {
            const uint32_t i = static_cast<uint32_t>(__builtin_ctz(m));
            m &= static_cast<uint16_t>(m - 1u);
            if (pending[i].is_float == mem.is_float && pending[i].val_reg == mem.rt) {
              slot = static_cast<int32_t>(i);
              break;
            }
          }
          if (slot < 0) {
            if (active_mask != 0xFFFFu) {
              slot = static_cast<int32_t>(__builtin_ctz(static_cast<uint32_t>(~active_mask) & 0xFFFFu));
            } else {
              uint32_t oldest_off = 0xFFFFFFFFu;
              int32_t oldest_idx = 0;
              for (uint32_t i = 0u; i < MAX_PENDING; ++i) {
                if (pending[i].load_off < oldest_off) {
                  oldest_off = pending[i].load_off;
                  oldest_idx = static_cast<int32_t>(i);
                }
              }
              slot = oldest_idx;
            }
          }
          const uint16_t sbit = static_cast<uint16_t>(1u << slot);
          const bool was_active = (active_mask & sbit) != 0u;
          const int32_t eff_disp = mem.writeback ? 0 : mem.disp;
          pending[slot] = PendingLoad{
            mem.is_float, mem.rt, mem.rn, mem.width, 0u, false, eff_disp, off, 0u
          };
          active_mask |= sbit;
          modified_mask &= static_cast<uint16_t>(~sbit);
          if (was_active) {
            rebuild_base_mask();
          } else {
            active_base_mask |= (1u << mem.rn);
          }
        }
      } else {
        if (modified_mask != 0u) {
        // Store from mem.rt to [mem.rn + access_disp] (post-index accesses offset 0 before incrementing Rn)
        const int32_t store_disp = mem.is_post_index ? 0 : mem.disp;
        uint16_t m = modified_mask;
        while (m) {
          const uint32_t i = static_cast<uint32_t>(__builtin_ctz(m));
          m &= static_cast<uint16_t>(m - 1u);
          if (pending[i].is_float != mem.is_float) continue;
          if (pending[i].base_reg != mem.rn || pending[i].disp != store_disp) continue;
          if (pending[i].val_reg != mem.rt) continue;

          bool clamped = pending[i].clamped;
          if (!clamped) {
            // Lookahead up to 3 instructions (12 bytes) after store for post-store branch/cmp
            for (uint32_t la = off + 4u; la < limit && la <= off + 12u; la += 4u) {
              const uint32_t lw = read_u32_le(code_ptr, la);
              if (is_call_or_ret(lw) || is_uncond_branch(lw)) break;
              if (is_clamp_or_cond(lw)) {
                // #10244: CMP W9 cannot clamp a W8 update. Mirror the
                // pre-store reference test (wasm-auto-verify.test.mjs).
                if (!is_cond_branch(lw)) {
                  const RegUsage u = decode_reg_usage(lw);
                  const uint32_t refs = mem.is_float ? (u.fp_read | u.fp_write) : (u.gp_read | u.gp_write);
                  if (mem.rt >= 32u || !(refs & (1u << mem.rt))) continue;
                }
                clamped = true;
                break;
              }
            }
          }

          total++;
          if (summary) {
            summary->total++;
            if (pending[i].op_kind == 1u) {
              if (clamped) summary->clamped_sub++;
              else summary->unclamped_sub++;
            } else {
              summary->add_rmw++;
            }
          }
          if (out_hits && written < max_out) {
            out_hits[written++] = RmwHit{
              pending[i].load_off,
              off,
              pending[i].disp,
              pending[i].base_reg,
              pending[i].op_kind,
              static_cast<uint8_t>((clamped ? 1u : 0u) | (pending[i].is_float ? 2u : 0u) |
                                   (pending[i].unit_step ? 16u : 0u)),
              pending[i].width,
              pending[i].arith_off,
            };
          }
          const uint16_t bit = static_cast<uint16_t>(1u << i);
          active_mask &= static_cast<uint16_t>(~bit);
          modified_mask &= static_cast<uint16_t>(~bit);
          if (active_mask == 0u) active_base_mask = 0u;
          else rebuild_base_mask();
          break;
        }
        }
        if (mem.writeback && mem.rn < 31u) {
          invalidate_base_reg(mem.rn);
        }
      }
      continue;
    }

    // 2. Check ADD/SUB arithmetic
    bool is_sub = false, is_float = false, has_rm = false;
    uint8_t rd = 0, rn = 0, rm = 0;
    if (is_arith_add_sub(w, is_sub, is_float, rd, rn, rm, has_rm)) {
      if (!is_float && rd < 31u) {
        invalidate_base_reg(rd);
      }
      uint16_t m = active_mask;
      while (m) {
        const uint32_t i = static_cast<uint32_t>(__builtin_ctz(m));
        m &= static_cast<uint16_t>(m - 1u);
        if (pending[i].is_float != is_float) continue;
        const bool match_rn = (rn == pending[i].val_reg);
        const bool match_rm = has_rm && (rm == pending[i].val_reg);
        if ((is_sub && match_rn) || (!is_sub && (match_rn || match_rm))) {
          pending[i].val_reg = rd;
          // ADD/SUB(S) immediate, unshifted #1, as the only arithmetic.
          pending[i].unit_step = pending[i].op_kind == 0u && (w & 0x1FFFFC00u) == 0x11000400u;
          pending[i].op_kind = is_sub ? 1u : 2u;
          pending[i].arith_off = off;
          modified_mask |= static_cast<uint16_t>(1u << i);
        }
      }
      continue;
    }

    // 3. Check CSEL / FCSEL / FMAX / FMIN register propagation
    if (is_cond_select(w)) { // CSEL/CSINC/CSINV/CSNEG
      const uint8_t crd = static_cast<uint8_t>(w & 31u);
      const uint8_t crn = static_cast<uint8_t>((w >> 5) & 31u);
      const uint8_t crm = static_cast<uint8_t>((w >> 16) & 31u);
      if (crd < 31u) {
        invalidate_base_reg(crd);
        uint16_t m = active_mask;
        while (m) {
          const uint32_t i = static_cast<uint32_t>(__builtin_ctz(m));
          m &= static_cast<uint16_t>(m - 1u);
          if (!pending[i].is_float &&
              (pending[i].val_reg == crn || pending[i].val_reg == crm)) {
            pending[i].unit_step = false; // a selected bound, not a bare count
            pending[i].val_reg = crd;
            pending[i].clamped = true;
          }
        }
      }
      continue;
    }
    if ((w & 0xFF200C00u) == 0x1E200C00u ||
        ((w & 0xFF20CC00u) == 0x1E204800u && (((w >> 12) & 0xFu) >= 4u && ((w >> 12) & 0xFu) <= 7u))) {
      const uint8_t crd = static_cast<uint8_t>(w & 31u);
      const uint8_t crn = static_cast<uint8_t>((w >> 5) & 31u);
      const uint8_t crm = static_cast<uint8_t>((w >> 16) & 31u);
      uint16_t m = active_mask;
      while (m) {
        const uint32_t i = static_cast<uint32_t>(__builtin_ctz(m));
        m &= static_cast<uint16_t>(m - 1u);
        if (pending[i].is_float &&
            (pending[i].val_reg == crn || pending[i].val_reg == crm)) {
          pending[i].val_reg = crd;
          pending[i].clamped = true;
        }
      }
      continue;
    }

    // 4. General register overwrite invalidation for base_reg
    const uint32_t gpw = gp_write_reg_mask(w);
    if ((gpw & active_base_mask) != 0u) {
      uint16_t m = active_mask;
      while (m) {
        const uint32_t i = static_cast<uint32_t>(__builtin_ctz(m));
        m &= static_cast<uint16_t>(m - 1u);
        if (pending[i].base_reg < 31u && ((gpw >> pending[i].base_reg) & 1u) != 0u) {
          const uint16_t bit = static_cast<uint16_t>(1u << i);
          active_mask &= static_cast<uint16_t>(~bit);
          modified_mask &= static_cast<uint16_t>(~bit);
        }
      }
      if (active_mask == 0u) active_base_mask = 0u;
      else active_base_mask &= ~gpw;
    }
  }

  return out_hits ? written : total;
}
} // namespace hex::arm64

#endif // HEX_ARM64_INSN_BITS_HPP
