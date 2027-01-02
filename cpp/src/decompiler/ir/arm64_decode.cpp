#include "decompiler/ir/arm64_decode.hpp"

#include "arm64_insn_bits.hpp"

#include <stddef.h>
#include <stdint.h>

namespace hex::decompiler::ir {

namespace {

static inline void zero_dec_insn(DecInsn* d) {
  uint8_t* p = reinterpret_cast<uint8_t*>(d);
  for (size_t i = 0; i < sizeof(*d); ++i) {
    p[i] = 0u;
  }
}

static inline int64_t sign_extend(uint32_t val, uint32_t bits) {
  const uint64_t mask = (1ULL << bits) - 1ULL;
  const uint64_t sign = 1ULL << (bits - 1u);
  const uint64_t v = static_cast<uint64_t>(val) & mask;
  return static_cast<int64_t>((v ^ sign) - sign);
}

static inline bool ftype_to_subview(uint32_t ftype, VecSubview* out_sub, uint8_t* out_bits) {
  switch (ftype) {
    case 0u:
      *out_sub = VEC_SUB_S;
      *out_bits = 32u;
      return true;
    case 1u:
      *out_sub = VEC_SUB_D;
      *out_bits = 64u;
      return true;
    case 3u:
      *out_sub = VEC_SUB_H;
      *out_bits = 16u;
      return true;
    default:
      return false;
  }
}

static inline bool int_vec_arrangement(uint32_t Q, uint32_t size, VecArrangement* out_arr) {
  switch (size) {
    case 0u:
      *out_arr = Q ? ARR_16B : ARR_8B;
      return true;
    case 1u:
      *out_arr = Q ? ARR_8H : ARR_4H;
      return true;
    case 2u:
      *out_arr = Q ? ARR_4S : ARR_2S;
      return true;
    case 3u:
      if (Q == 0u) return false;
      *out_arr = ARR_2D;
      return true;
    default:
      return false;
  }
}

// Expand ARM64 8-bit FP immediate (a:b:c:d:e:f:g:h) into IEEE-754 bit pattern.
static inline uint64_t expand_fp_imm8(uint32_t imm8, VecSubview sub) {
  const uint64_t sign = static_cast<uint64_t>((imm8 >> 7u) & 1u);
  const uint64_t b = static_cast<uint64_t>((imm8 >> 6u) & 1u);
  const uint64_t nb = b ^ 1ULL;
  const uint64_t cdefgh = static_cast<uint64_t>(imm8 & 0x3Fu);
  if (sub == VEC_SUB_S) {
    const uint64_t exp = (nb << 7u) | (b ? 0x7Cu : 0x00u) | ((cdefgh >> 4u) & 3ULL);
    const uint64_t frac = (cdefgh & 0xFULL) << 19u;
    return (sign << 31u) | (exp << 23u) | frac;
  }
  if (sub == VEC_SUB_D) {
    const uint64_t exp = (nb << 10u) | (b ? 0x3FCULL : 0x000ULL) | ((cdefgh >> 4u) & 3ULL);
    const uint64_t frac = (cdefgh & 0xFULL) << 48u;
    return (sign << 63u) | (exp << 52u) | frac;
  }
  if (sub == VEC_SUB_H) {
    const uint64_t exp = (nb << 4u) | (b ? 0x0Cu : 0x00u) | ((cdefgh >> 4u) & 3ULL);
    const uint64_t frac = (cdefgh & 0xFULL) << 6u;
    return (sign << 15u) | (exp << 10u) | frac;
  }
  return 0ULL;
}

static inline uint64_t expand_movi_64_imm8(uint32_t imm8) {
  uint64_t res = 0ULL;
  for (uint32_t i = 0u; i < 8u; ++i) {
    if ((imm8 & (1u << i)) != 0u) {
      res |= (0xFFULL << (i * 8u));
    }
  }
  return res;
}

static inline bool resolve_target_idx(uint64_t target, uint64_t base_addr, uint64_t code_end, uint32_t* out_idx) {
  if (target >= base_addr && target < code_end && ((target - base_addr) & 3ULL) == 0ULL) {
    *out_idx = static_cast<uint32_t>((target - base_addr) / 4ULL);
    return true;
  }
  *out_idx = kInvalidTargetIdx;
  return false;
}

}  // namespace

bool decode_arm64_bitmask_imm(uint32_t sf, uint32_t N, uint32_t immr, uint32_t imms, uint64_t* out) {
  if (!out) return false;
  if (sf == 0u && N != 0u) return false;
  const uint32_t comb = (N << 6u) | ((~imms) & 0x3Fu);
  if (comb == 0u) return false;
  uint32_t len = 0u;
  for (uint32_t b = 6u; b >= 1u; --b) {
    if ((comb & (1u << b)) != 0u) {
      len = b;
      break;
    }
  }
  if (len < 1u) return false;
  const uint32_t levels = (1u << len) - 1u;
  if ((imms & levels) == levels) return false;
  const uint32_t S = imms & levels;
  const uint32_t R = immr & levels;
  const uint32_t esize = 1u << len;
  uint64_t welem = (esize == 64u) ? (~0ULL >> (63u - S)) : ((1ULL << (S + 1u)) - 1ULL);
  if (R != 0u) {
    const uint64_t emask = (esize == 64u) ? ~0ULL : ((1ULL << esize) - 1ULL);
    welem = ((welem >> R) | (welem << (esize - R))) & emask;
  }
  uint64_t res = welem;
  for (uint32_t sh = esize; sh < 64u; sh <<= 1u) {
    res |= (res << sh);
  }
  if (sf == 0u) res &= 0xFFFFFFFFULL;
  *out = res;
  return true;
}

bool decode_arm64_word(uint32_t w, uint64_t pc, uint64_t base_addr, uint32_t word_count, DecInsn* d) {
  if (!d) return false;
  zero_dec_insn(d);
  d->kind = DEC_INVALID;
  d->target_idx = kInvalidTargetIdx;
  d->pc = pc;

  const uint64_t code_bytes = static_cast<uint64_t>(word_count) * 4ULL;
  if (code_bytes > UINT64_MAX - base_addr) return false;
  const uint64_t code_end = base_addr + code_bytes;

  // ---------------------------------------------------------------------------
  // System / PAC / Trap / NOP
  // ---------------------------------------------------------------------------

  // UDF #imm16
  if ((w & 0xFFFF0000u) == 0x00000000u) {
    d->kind = DEC_TRAP;
    d->subop = TRAP_UDF;
    d->imm_u = static_cast<uint64_t>(w & 0xFFFFu);
    return true;
  }

  // Canonical NOP and ARMv8.5-A BTI landing pads (BTI / BTI c / BTI j / BTI jc)
  if (w == 0xD503201Fu || (w & 0xFFFFFF3Fu) == 0xD503241Fu) {
    d->kind = DEC_NOP;
    return true;
  }

  // CLREX #imm (all four CRm bits are the architecturally ignored hint).
  if ((w & 0xFFFFF0FFu) == 0xD503305Fu) {
    d->kind = DEC_CLREX;
    d->imm_u = static_cast<uint64_t>((w >> 8u) & 15u);
    return true;
  }

  // SVC #imm16
  if ((w & 0xFFE0001Fu) == 0xD4000001u) {
    d->kind = DEC_SVC;
    d->imm_u = static_cast<uint64_t>((w >> 5u) & 0xFFFFu);
    return true;
  }

  // PAC hint encodings
  if (w == 0xD503233Fu) {
    d->kind = DEC_PAC;
    d->width = 64u;
    d->imm_u = w;
    d->subop = PAC_PACIASP;
    return true;
  }
  if (w == 0xD50323BFu) {
    d->kind = DEC_PAC;
    d->width = 64u;
    d->imm_u = w;
    d->subop = PAC_AUTIASP;
    return true;
  }
  if (w == 0xD503237Fu) {
    d->kind = DEC_PAC;
    d->width = 64u;
    d->imm_u = w;
    d->subop = PAC_PACIBSP;
    return true;
  }
  if (w == 0xD50323FFu) {
    d->kind = DEC_PAC;
    d->width = 64u;
    d->imm_u = w;
    d->subop = PAC_AUTIBSP;
    return true;
  }
  if (w == 0xD50320FFu) {
    d->kind = DEC_PAC;
    d->width = 64u;
    d->imm_u = w;
    d->subop = PAC_XPACLRI;
    return true;
  }

  // Zero-modifier LR and x17/x16 HINT encodings. On targets supporting
  // pointer authentication these are not plain HINT/NOP. Preserve the word
  // and the explicit register roles, not a guessed address calculation.
  if (w == 0xD503231Fu || w == 0xD503235Fu || w == 0xD503239Fu || w == 0xD50323DFu ||
      w == 0xD503211Fu || w == 0xD503215Fu || w == 0xD503219Fu || w == 0xD50321DFu) {
    const bool uses_ip = (w & 0x200u) == 0u;
    d->kind = DEC_PAC;
    d->width = 64u;
    d->imm_u = w;
    d->rd = uses_ip ? 17u : 30u;
    d->rn = uses_ip ? 16u : 31u;
    d->subop = uses_ip ? PAC_DATA : PAC_DATA_Z;
    return true;
  }

  // RETAA / RETAB
  if (w == 0xD65F0BFFu || w == 0xD65F0FFFu) {
    d->kind = DEC_PAC;
    d->width = 64u;
    d->imm_u = w;
    d->subop = (w == 0xD65F0BFFu) ? PAC_RETAA : PAC_RETAB;
    return true;
  }

  // BRAA / BRAB / BLRAA / BLRAB (with modifier Rm in bits [4:0])
  if ((w & 0xFFDFF800u) == 0xD71F0800u) {
    const bool is_link = ((w >> 21u) & 1u) != 0u;
    const bool is_key_b = ((w >> 10u) & 1u) != 0u;
    d->kind = DEC_PAC;
    d->width = 64u;
    d->imm_u = w;
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>(w & 31u);
    if (is_link) {
      d->subop = is_key_b ? PAC_BLRAB : PAC_BLRAA;
    } else {
      d->subop = is_key_b ? PAC_BRAB : PAC_BRAA;
      d->flags |= DEC_FLAG_TAILCALL;
    }
    return true;
  }

  // BRAAZ / BRABZ / BLRAAZ / BLRABZ (modifier = 0)
  if ((w & 0xFFDFF81Fu) == 0xD61F081Fu) {
    const bool is_link = ((w >> 21u) & 1u) != 0u;
    const bool is_key_b = ((w >> 10u) & 1u) != 0u;
    d->kind = DEC_PAC;
    d->width = 64u;
    d->imm_u = w;
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->subop = is_link ? (is_key_b ? PAC_BLRABZ : PAC_BLRAAZ)
                       : (is_key_b ? PAC_BRABZ : PAC_BRAAZ);
    if (!is_link) d->flags |= DEC_FLAG_TAILCALL;
    return true;
  }

  // XPACI / XPACD
  if ((w & 0xFFFFFBE0u) == 0xDAC143E0u) {
    const bool is_data = ((w >> 10u) & 1u) != 0u;
    d->kind = DEC_PAC;
    d->width = 64u;
    d->imm_u = w;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->subop = is_data ? PAC_XPACD : PAC_XPACI;
    return true;
  }

  // Two-operand PAC/AUT and their fixed zero-modifier variants.
  if ((w & 0xFFFFE000u) == 0xDAC10000u || (w & 0xFFFFE3E0u) == 0xDAC123E0u) {
    d->kind = DEC_PAC;
    d->width = 64u;
    d->imm_u = w;
    d->subop = (w & 0x2000u) != 0u ? PAC_DATA_Z : PAC_DATA;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    return true;
  }

  if ((w & 0xFFE0FC00u) == 0x9AC03000u) {
    d->kind = DEC_PAC;
    d->width = 64u;
    d->imm_u = w;
    d->subop = PAC_GA;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    return true;
  }

  // BRK #imm16
  if ((w & 0xFFE0001Fu) == 0xD4200000u) {
    d->kind = DEC_TRAP;
    d->subop = TRAP_BRK;
    d->imm_u = static_cast<uint64_t>((w >> 5u) & 0xFFFFu);
    return true;
  }

  // DSB / DMB / ISB. Restrict to the ordinary architectural barrier
  // options; the overlapping SSBB/PSSBB encodings are distinct operations.
  const uint32_t barrier_kind = w & 0xFFFFF0FFu;
  if (barrier_kind == 0xD503309Fu || barrier_kind == 0xD50330BFu ||
      barrier_kind == 0xD50330DFu) {
    const uint8_t option = static_cast<uint8_t>((w >> 8u) & 15u);
    if (barrier_kind == 0xD50330DFu ? option != 15u : (option & 3u) == 0u) return false;
    d->kind = DEC_BARRIER;
    d->subop = barrier_kind == 0xD503309Fu ? 0u : barrier_kind == 0xD50330BFu ? 1u : 2u;
    d->aux = option;
    d->imm_u = w;
    return true;
  }

  // ARM64-R2D3-002: SYS/SYSL have op0=1. MSR immediate writes
  // PSTATE and has no register source (test_arm64_ir_decode_native).
  if ((w & 0xffd80000u) == 0xd5080000u) {
    d->kind = (w & 0x00200000u) ? DEC_SYSL : DEC_SYS;
    d->width = 64u;
    d->rd = w & 31u;
    d->imm_u = (w >> 5) & 0xffffu;
    return true;
  }
  unsigned pstate_imm;
  if (hex::arm64::pstate_field(w, pstate_imm)) {
    d->kind = DEC_MSR_IMM;
    d->subop = static_cast<uint8_t>(((w >> 13) & 56u) | ((w >> 5) & 7u));
    d->imm_u = (w >> 8) & 15u;
    return true;
  }

  // MRS Xt, <sysreg> / MSR <sysreg>, Xt
  if ((w & 0xFFD00000u) == 0xD5100000u) {
    const bool is_mrs = ((w >> 21u) & 1u) != 0u;
    d->kind = is_mrs ? DEC_MRS : DEC_MSR;
    d->width = 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->imm_u = static_cast<uint64_t>((w >> 5u) & 0xFFFFu);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Branches, Calls & Returns
  // ---------------------------------------------------------------------------

  // RET {Xn} (default X30)
  if ((w & 0xFFFFFC1Fu) == 0xD65F0000u) {
    d->kind = DEC_RET;
    d->width = 64u;
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    return true;
  }

  // BR Xn
  if ((w & 0xFFFFFC1Fu) == 0xD61F0000u) {
    d->kind = DEC_BR;
    d->width = 64u;
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->flags |= DEC_FLAG_TAILCALL;
    return true;
  }

  // BLR Xn
  if ((w & 0xFFFFFC1Fu) == 0xD63F0000u) {
    d->kind = DEC_BLR;
    d->width = 64u;
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    return true;
  }

  // B #imm26 (internal branch or external tailcall candidate)
  if ((w & 0xFC000000u) == 0x14000000u) {
    const int64_t delta = sign_extend(w & 0x03FFFFFFu, 26u) * 4LL;
    const uint64_t target = pc + static_cast<uint64_t>(delta);
    d->width = 64u;
    d->imm_s = delta;
    d->target_addr = target;
    if (resolve_target_idx(target, base_addr, code_end, &d->target_idx)) {
      d->kind = DEC_B;
    } else {
      d->kind = DEC_B_TAIL;
      d->flags |= DEC_FLAG_TAILCALL;
    }
    return true;
  }

  // BL #imm26
  if ((w & 0xFC000000u) == 0x94000000u) {
    const int64_t delta = sign_extend(w & 0x03FFFFFFu, 26u) * 4LL;
    const uint64_t target = pc + static_cast<uint64_t>(delta);
    d->kind = DEC_BL;
    d->width = 64u;
    d->imm_s = delta;
    d->target_addr = target;
    resolve_target_idx(target, base_addr, code_end, &d->target_idx);
    return true;
  }

  // B.cc #imm19
  if ((w & 0xFF000010u) == 0x54000000u) {
    const int64_t delta = sign_extend((w >> 5u) & 0x7FFFFu, 19u) * 4LL;
    const uint64_t target = pc + static_cast<uint64_t>(delta);
    d->kind = DEC_B_COND;
    d->subop = static_cast<uint8_t>(w & 0xFu);
    d->imm_s = delta;
    d->target_addr = target;
    resolve_target_idx(target, base_addr, code_end, &d->target_idx);
    return true;
  }

  // CBZ / CBNZ
  if ((w & 0x7E000000u) == 0x34000000u) {
    const int64_t delta = sign_extend((w >> 5u) & 0x7FFFFu, 19u) * 4LL;
    const uint64_t target = pc + static_cast<uint64_t>(delta);
    d->kind = ((w >> 24u) & 1u) ? DEC_CBNZ : DEC_CBZ;
    d->width = ((w >> 31u) & 1u) ? 64u : 32u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->imm_s = delta;
    d->target_addr = target;
    resolve_target_idx(target, base_addr, code_end, &d->target_idx);
    return true;
  }

  // TBZ / TBNZ
  if ((w & 0x7E000000u) == 0x36000000u) {
    const int64_t delta = sign_extend((w >> 5u) & 0x3FFFu, 14u) * 4LL;
    const uint64_t target = pc + static_cast<uint64_t>(delta);
    const uint32_t b5 = (w >> 31u) & 1u;
    const uint32_t b40 = (w >> 19u) & 0x1Fu;
    d->kind = ((w >> 24u) & 1u) ? DEC_TBNZ : DEC_TBZ;
    d->width = b5 ? 64u : 32u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->aux = static_cast<uint8_t>((b5 << 5u) | b40);
    d->imm_s = delta;
    d->target_addr = target;
    resolve_target_idx(target, base_addr, code_end, &d->target_idx);
    return true;
  }

  // ---------------------------------------------------------------------------
  // PC-Relative Addressing & Literal Loads
  // ---------------------------------------------------------------------------

  // ADR / ADRP
  if ((w & 0x1F000000u) == 0x10000000u) {
    const bool is_adrp = ((w >> 31u) & 1u) != 0u;
    const uint32_t immlo = (w >> 29u) & 3u;
    const uint32_t immhi = (w >> 5u) & 0x7FFFFu;
    const uint32_t imm21 = (immhi << 2u) | immlo;
    const int64_t raw = sign_extend(imm21, 21u);
    const int64_t delta = is_adrp ? (raw * 4096LL) : raw;
    const uint64_t base = is_adrp ? (pc & ~0xFFFULL) : pc;
    d->kind = is_adrp ? DEC_ADRP : DEC_ADR;
    d->width = 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->imm_s = delta;
    d->target_addr = base + static_cast<uint64_t>(delta);
    return true;
  }

  // LDR (literal): GP W/X/SW and FP/SIMD S/D/Q
  if ((w & 0x3B000000u) == 0x18000000u) {
    const uint32_t opc = (w >> 30u) & 3u;
    const uint32_t V = (w >> 26u) & 1u;
    if (opc == 3u) {
      if (V == 0u) {
        // PRFM (literal) is a cache prefetch hint; semantically a no-op.
        d->kind = DEC_NOP;
        return true;
      }
      return false;  // unallocated (V=1)
    }
    const int64_t delta = sign_extend((w >> 5u) & 0x7FFFFu, 19u) * 4LL;
    d->kind = DEC_LDR_LIT;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->mem_kind = MEM_LITERAL;
    d->addr_mode = ADDR_LITERAL;
    d->imm_s = delta;
    d->target_addr = pc + static_cast<uint64_t>(delta);
    if (V == 0u) {
      if (opc == 0u) {
        d->width = 32u;
        d->aux = 4u;
      } else if (opc == 1u) {
        d->width = 64u;
        d->aux = 8u;
      } else {
        // LDRSW (literal)
        d->width = 64u;
        d->aux = 4u;
        d->aux2 = 1u;
        d->flags |= DEC_FLAG_SIGNED;
      }
    } else {
      d->flags |= DEC_FLAG_FP_SIMD;
      if (opc == 0u) {
        d->width = 32u;
        d->aux = 4u;
        d->vec_subview = VEC_SUB_S;
      } else if (opc == 1u) {
        d->width = 64u;
        d->aux = 8u;
        d->vec_subview = VEC_SUB_D;
      } else {
        d->width = 128u;
        d->aux = 16u;
        d->vec_subview = VEC_SUB_Q;
      }
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Integer Data Processing
  // ---------------------------------------------------------------------------

  // ADD / ADDS / SUB / SUBS (immediate)
  if ((w & 0x1F800000u) == 0x11000000u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t op = (w >> 30u) & 1u;
    const uint32_t S = (w >> 29u) & 1u;
    const uint32_t sh = (w >> 22u) & 1u;
    const uint64_t imm = static_cast<uint64_t>((w >> 10u) & 0xFFFu) << (sh ? 12u : 0u);
    const uint8_t rn = static_cast<uint8_t>((w >> 5u) & 31u);
    const uint8_t rd = static_cast<uint8_t>(w & 31u);
    d->width = sf ? 64u : 32u;
    d->rd = rd;
    d->rn = rn;
    d->imm_u = imm;
    d->flags = static_cast<uint8_t>(S ? DEC_FLAG_SETS_FLAGS : 0u);

    if (S == 0u) {
      if (rn == 31u || rd == 31u) {
        d->flags |= DEC_FLAG_USES_SP;
        if (sf && rd == 31u && rn == 31u) {
          d->kind = DEC_SP_ADD_IMM;
          d->imm_s = op ? -static_cast<int64_t>(imm) : static_cast<int64_t>(imm);
          return true;
        }
        if (sf && rd == 29u && rn == 31u && op == 0u) {
          d->kind = DEC_FP_FROM_SP;
          d->imm_s = static_cast<int64_t>(imm);
          return true;
        }
        if (sf && rd == 31u && rn == 29u && op == 0u) {
          d->kind = DEC_SP_FROM_FP;
          d->imm_s = static_cast<int64_t>(imm);
          return true;
        }
      }
    } else {
      if (rn == 31u) d->flags |= DEC_FLAG_USES_SP;
    }

    d->kind = op ? DEC_SUB_IMM : DEC_ADD_IMM;
    return true;
  }

  // ADD / ADDS / SUB / SUBS (shifted register)
  if ((w & 0x1F200000u) == 0x0B000000u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t op = (w >> 30u) & 1u;
    const uint32_t S = (w >> 29u) & 1u;
    const uint32_t shift = (w >> 22u) & 3u;
    const uint32_t imm6 = (w >> 10u) & 0x3Fu;
    if (shift == 3u) return false;
    if (!sf && imm6 >= 32u) return false;
    d->kind = op ? DEC_SUB_REG : DEC_ADD_REG;
    d->width = sf ? 64u : 32u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->subop = static_cast<uint8_t>(shift);
    d->aux = static_cast<uint8_t>(imm6);
    d->flags = static_cast<uint8_t>(S ? DEC_FLAG_SETS_FLAGS : 0u);
    return true;
  }

  // ADD / ADDS / SUB / SUBS (extended register)
  if ((w & 0x1F200000u) == 0x0B200000u) {
    const uint32_t opt = (w >> 22u) & 3u;
    const uint32_t imm3 = (w >> 10u) & 7u;
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t S = (w >> 29u) & 1u;
    if (opt != 0u || imm3 > 4u) return false;
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t op = (w >> 30u) & 1u;
    const uint32_t option = (w >> 13u) & 7u;
    d->kind = op ? DEC_SUB_EXT : DEC_ADD_EXT;
    d->width = sf ? 64u : 32u;
    d->rd = static_cast<uint8_t>(rd);
    d->rn = static_cast<uint8_t>(rn);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->subop = static_cast<uint8_t>(option);
    d->aux = static_cast<uint8_t>(imm3);
    d->flags = static_cast<uint8_t>((S ? DEC_FLAG_SETS_FLAGS : 0u) |
                                    ((rn == 31u || (!S && rd == 31u)) ? DEC_FLAG_USES_SP : 0u));
    return true;
  }

  // Data-processing (3 source): MADD/MSUB, SMADDL/SMSUBL, UMADDL/UMSUBL, SMULH/UMULH
  if ((w & 0x7F000000u) == 0x1B000000u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t op31 = (w >> 21u) & 7u;
    const uint32_t o0 = (w >> 15u) & 1u;
    const uint32_t ra = (w >> 10u) & 31u;
    // Multiply-high has no accumulator: only model the canonical Ra = 31 encoding.
    DecKind kind = DEC_INVALID;
    if (op31 == 0u) {
      kind = o0 ? DEC_MSUB : DEC_MADD;
    } else if (sf && op31 == 1u) {
      kind = o0 ? DEC_SMSUBL : DEC_SMADDL;
    } else if (sf && op31 == 2u && o0 == 0u && ra == 31u) {
      kind = DEC_SMULH;
    } else if (sf && op31 == 5u) {
      kind = o0 ? DEC_UMSUBL : DEC_UMADDL;
    } else if (sf && op31 == 6u && o0 == 0u && ra == 31u) {
      kind = DEC_UMULH;
    } else {
      return false;
    }
    d->kind = kind;
    d->width = sf ? 64u : 32u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->ra = static_cast<uint8_t>(ra);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    return true;
  }

  // ADC / ADCS / SBC / SBCS (including NGC / NGCS).
  if ((w & 0x1FE0FC00u) == 0x1A000000u) {
    d->kind = DEC_ADD_CARRY;
    d->width = ((w >> 31u) & 1u) != 0u ? 64u : 32u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->subop = static_cast<uint8_t>((w >> 30u) & 1u);
    d->flags = ((w >> 29u) & 1u) != 0u ? DEC_FLAG_SETS_FLAGS : DEC_FLAG_NONE;
    return true;
  }

  // Conditional compare: CCMP / CCMN (register & immediate)
  if ((w & 0x1FE00410u) == 0x1A400000u && ((w >> 29u) & 1u) == 1u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t op = (w >> 30u) & 1u;  // 0=CCMN, 1=CCMP
    const uint32_t is_imm = (w >> 11u) & 1u;
    d->kind = is_imm ? DEC_CCMP_IMM : DEC_CCMP_REG;
    d->width = sf ? 64u : 32u;
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->subop = static_cast<uint8_t>((w >> 12u) & 15u);  // cond
    d->aux = static_cast<uint8_t>(w & 15u);             // nzcv
    d->imm_u = is_imm ? static_cast<uint64_t>((w >> 16u) & 31u) : 0ULL;
    d->flags = static_cast<uint8_t>(DEC_FLAG_SETS_FLAGS | (op == 0u ? DEC_FLAG_INVERT_RM : 0u));
    return true;
  }

  // UDIV / SDIV
  if ((w & 0x7FE0F800u) == 0x1AC00800u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t o1 = (w >> 10u) & 1u;
    d->kind = o1 ? DEC_SDIV : DEC_UDIV;
    d->width = sf ? 64u : 32u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    return true;
  }

  // Variable shifts: LSLV / LSRV / ASRV / RORV
  if ((w & 0x7FE0F000u) == 0x1AC02000u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t op2 = (w >> 10u) & 3u;
    d->kind = DEC_SHIFTV;
    d->width = sf ? 64u : 32u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->subop = static_cast<uint8_t>(op2);
    return true;
  }

  // 1-source bit ops: RBIT / REV16 / REV32 / REV / CLZ / CLS
  if ((w & 0x7FFF0000u) == 0x5AC00000u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t opcode = (w >> 10u) & 0x3Fu;
    DecBitOp bop = BITOP_RBIT;
    switch (opcode) {
      case 0u: bop = BITOP_RBIT; break;
      case 1u: bop = BITOP_REV16; break;
      case 2u: bop = sf ? BITOP_REV32 : BITOP_REV; break;
      case 3u:
        if (!sf) return false;
        bop = BITOP_REV;
        break;
      case 4u: bop = BITOP_CLZ; break;
      case 5u: bop = BITOP_CLS; break;
      default: return false;
    }
    d->kind = DEC_BITOP;
    d->width = sf ? 64u : 32u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->subop = static_cast<uint8_t>(bop);
    return true;
  }

  // Logical (bitmask immediate): AND / ORR / EOR / ANDS (TST)
  if ((w & 0x1F800000u) == 0x12000000u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t opc = (w >> 29u) & 3u;
    const uint32_t N = (w >> 22u) & 1u;
    const uint32_t immr = (w >> 16u) & 0x3Fu;
    const uint32_t imms = (w >> 10u) & 0x3Fu;
    const uint8_t rd = static_cast<uint8_t>(w & 31u);
    uint64_t imm = 0ULL;
    if (!decode_arm64_bitmask_imm(sf, N, immr, imms, &imm)) return false;
    d->kind = DEC_LOGIC_IMM;
    d->width = sf ? 64u : 32u;
    d->rd = rd;
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->subop = static_cast<uint8_t>(opc);
    d->flags = static_cast<uint8_t>((opc == 3u ? DEC_FLAG_SETS_FLAGS : 0u) |
                                    ((opc != 3u && rd == 31u) ? DEC_FLAG_USES_SP : 0u));
    d->imm_u = imm;
    return true;
  }

  // Logical (shifted register): AND / BIC / ORR / ORN / EOR / EON / ANDS / BICS
  if ((w & 0x1F000000u) == 0x0A000000u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t opc = (w >> 29u) & 3u;
    const uint32_t shift = (w >> 22u) & 3u;
    const uint32_t N = (w >> 21u) & 1u;
    const uint32_t imm6 = (w >> 10u) & 0x3Fu;
    if (!sf && imm6 >= 32u) return false;
    d->kind = DEC_LOGIC_REG;
    d->width = sf ? 64u : 32u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->subop = static_cast<uint8_t>((opc << 2u) | shift);
    d->aux = static_cast<uint8_t>(imm6);
    d->flags = static_cast<uint8_t>((opc == 3u ? DEC_FLAG_SETS_FLAGS : 0u) |
                                    (N ? DEC_FLAG_INVERT_RM : 0u));
    return true;
  }

  // Bitfield: SBFM (opc=0) / BFM (opc=1) / UBFM (opc=2)
  if ((w & 0x1F800000u) == 0x13000000u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t opc = (w >> 29u) & 3u;
    const uint32_t N = (w >> 22u) & 1u;
    const uint32_t immr = (w >> 16u) & 0x3Fu;
    const uint32_t imms = (w >> 10u) & 0x3Fu;
    if (opc == 3u) return false;
    if (N != sf) return false;
    const uint32_t width = sf ? 64u : 32u;
    if (immr >= width || imms >= width) return false;
    d->kind = (opc == 0u) ? DEC_SBFM : (opc == 1u ? DEC_BFM : DEC_UBFM);
    d->width = static_cast<uint8_t>(width);
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->aux = static_cast<uint8_t>(immr);
    d->aux2 = static_cast<uint8_t>(imms);
    return true;
  }

  // EXTR (includes ROR immediate)
  if ((w & 0x7FA00000u) == 0x13800000u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t N = (w >> 22u) & 1u;
    const uint32_t imms = (w >> 10u) & 0x3Fu;
    if (N != sf) return false;
    const uint32_t width = sf ? 64u : 32u;
    if (imms >= width) return false;
    d->kind = DEC_EXTR;
    d->width = static_cast<uint8_t>(width);
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->aux = static_cast<uint8_t>(imms);
    return true;
  }

  // MOVN / MOVZ / MOVK
  if ((w & 0x1F800000u) == 0x12800000u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t opc = (w >> 29u) & 3u;
    const uint32_t hw = (w >> 21u) & 3u;
    if (opc == 1u) return false;
    if (!sf && hw >= 2u) return false;
    d->kind = (opc == 0u) ? DEC_MOVN : (opc == 2u ? DEC_MOVZ : DEC_MOVK);
    d->width = sf ? 64u : 32u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->aux = static_cast<uint8_t>(hw);
    d->imm_u = static_cast<uint64_t>((w >> 5u) & 0xFFFFu);
    return true;
  }

  // Conditional select: CSEL / CSINC / CSINV / CSNEG
  if ((w & 0x1FE00800u) == 0x1A800000u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t op = (w >> 30u) & 1u;
    const uint32_t S = (w >> 29u) & 1u;
    if (S != 0u) return false;
    const uint32_t o2 = (w >> 10u) & 1u;
    d->kind = DEC_COND_SEL;
    d->width = sf ? 64u : 32u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->subop = static_cast<uint8_t>((op << 1u) | o2);
    d->aux = static_cast<uint8_t>((w >> 12u) & 0xFu);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Atomics (Exclusive, Load-Acquire/Store-Release, LSE CAS / LDADD* / SWP*)
  // ---------------------------------------------------------------------------

  // ARM64-MEM-003 / ARM64-R3D3-001: LDAPR (0xf8bfc020) overlaps
  // the LSE major opcode but is an RCpc load, not a read-modify-write.
  // Retain addressing, sign and ordering (test_arm64_ir_decode_native).
  if (hex::arm64::is_ldapr_insn(w) || hex::arm64::is_ldapur_stlur_insn(w)) {
    const bool unscaled = hex::arm64::is_ldapur_stlur_insn(w);
    const bool post = hex::arm64::is_ldapr_post_index(w);
    const unsigned opc = unscaled ? (w >> 22) & 3u : 1u;
    const uint8_t rt = w & 31u;
    const uint8_t rn = (w >> 5) & 31u;
    if (post && rt == rn && rn != 31u) return false; // constrained writeback overlap
    d->kind = opc ? DEC_RCPC_LOAD : DEC_RCPC_STORE;
    d->rd = rt;
    d->rn = rn;
    d->width = (w >> 30) == 3u || opc == 2u ? 64u : 32u;
    d->mem_kind = MEM_ATOMIC;
    d->aux = 1u << (w >> 30);
    d->flags = !opc ? DEC_FLAG_RELEASE : (post && rt == 31u ? DEC_FLAG_NONE : DEC_FLAG_ACQUIRE);
    if (opc >= 2u) d->flags |= DEC_FLAG_SIGNED;
    d->addr_mode = post ? ADDR_POST_INDEX : (unscaled ? ADDR_UNSCALED : ADDR_UNSIGNED_OFFSET);
    d->imm_s = unscaled ? sign_extend((w >> 12) & 511u, 9) : (post ? d->aux : 0u);
    return true;
  }
  // PR #9993 B6: LDRAA/LDRAB, e.g. 0xf8200420, must remain
  // undecoded here until authentication has an IR consumer. The target
  // decoder supplies disassembly (test_pr9993_lane_c1_ir_native).
  if (hex::arm64::is_ldraa_ldrab_insn(w)) return false;

  // ARM64-MEM-002/003: size < 2 with pair set encodes CASP only
  // with fixed Rt2=31 and two even starts. 0x087f0440 is unallocated.
  // See test_arm64_ir_decode_native.
  if ((w & 0xbfa07c00u) == 0x08207c00u) {
    if (w & 0x00010001u) return false;
    d->kind = DEC_CASP;
    d->mem_kind = MEM_ATOMIC;
    d->aux = (w >> 30) ? 8u : 4u;
    d->width = d->aux * 8u;
    d->rd = w & 31u;
    d->rn = (w >> 5) & 31u;
    d->ra = (w >> 16) & 31u;
    if (w & 0x00400000u) d->flags |= DEC_FLAG_ACQUIRE;
    if (w & 0x00008000u) d->flags |= DEC_FLAG_RELEASE;
    return true;
  }

  // LSE CAS / CASA / CASL / CASAL (byte/half/32/64)
  if ((w & 0x3FA07C00u) == 0x08A07C00u) {
    const uint32_t size = (w >> 30u) & 3u;
    const bool acq = ((w >> 22u) & 1u) != 0u;
    const bool rel = ((w >> 15u) & 1u) != 0u;
    d->kind = DEC_ATOMIC_CAS;
    d->subop = ATOMIC_CAS;
    d->mem_kind = MEM_ATOMIC;
    d->aux = static_cast<uint8_t>(1u << size);
    d->width = (size == 3u) ? 64u : 32u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->ra = static_cast<uint8_t>((w >> 16u) & 31u);
    d->flags = static_cast<uint8_t>((acq ? DEC_FLAG_ACQUIRE : 0u) | (rel ? DEC_FLAG_RELEASE : 0u));
    return true;
  }

  // Load/Store Exclusive & Load-Acquire/Store-Release: LDXR/STXR/LDAXR/STLXR/LDXP/STXP/LDAR/STLR
  if ((w & 0x3F000000u) == 0x08000000u) {
    const uint32_t size = (w >> 30u) & 3u;
    const uint32_t o2 = (w >> 23u) & 1u;
    const uint32_t L = (w >> 22u) & 1u;
    const uint32_t o1 = (w >> 21u) & 1u;
    const uint32_t rs = (w >> 16u) & 31u;
    const uint32_t o0 = (w >> 15u) & 1u;
    const uint32_t rt2 = (w >> 10u) & 31u;
    const uint8_t rn = static_cast<uint8_t>((w >> 5u) & 31u);
    const uint8_t rt = static_cast<uint8_t>(w & 31u);

    if (o2 == 0u && o1 == 0u) {
      // Single exclusive: LDXR/LDAXR or STXR/STLXR
      if (rt2 != 31u) return false;
      if (L != 0u && rs != 31u) return false;
      d->kind = L ? DEC_ATOMIC_LDXR : DEC_ATOMIC_STXR;
      d->subop = static_cast<uint8_t>(L ? (o0 ? ATOMIC_LDAXR : ATOMIC_LDXR)
                                        : (o0 ? ATOMIC_STLXR : ATOMIC_STXR));
      d->mem_kind = MEM_ATOMIC;
      d->aux = static_cast<uint8_t>(1u << size);
      d->width = (size == 3u) ? 64u : 32u;
      d->rd = rt;
      d->rn = rn;
      d->ra = L ? 0u : static_cast<uint8_t>(rs);
      d->flags = static_cast<uint8_t>(o0 ? (L ? DEC_FLAG_ACQUIRE : DEC_FLAG_RELEASE) : 0u);
      return true;
    }
    if (o2 == 0u && o1 == 1u) {
      // Pair exclusive: LDXP/LDAXP or STXP/STLXP (32/64 only)
      if (size < 2u) return false;
      if (L != 0u && rs != 31u) return false;
      d->kind = L ? DEC_ATOMIC_LDXR : DEC_ATOMIC_STXR;
      d->subop = static_cast<uint8_t>(L ? (o0 ? ATOMIC_LDAXP : ATOMIC_LDXP)
                                        : (o0 ? ATOMIC_STLXP : ATOMIC_STXP));
      d->mem_kind = MEM_ATOMIC;
      d->aux = static_cast<uint8_t>(1u << size);
      d->width = (size == 3u) ? 64u : 32u;
      d->rd = rt;
      d->rn = rn;
      d->rm = static_cast<uint8_t>(rt2);
      d->ra = L ? 0u : static_cast<uint8_t>(rs);
      d->flags = static_cast<uint8_t>(o0 ? (L ? DEC_FLAG_ACQUIRE : DEC_FLAG_RELEASE) : 0u);
      return true;
    }
    if (o2 == 1u && o1 == 0u && o0 == 1u && rs == 31u && rt2 == 31u) {
      // Ordered non-exclusive: LDAR / STLR
      d->kind = L ? DEC_ATOMIC_LDXR : DEC_ATOMIC_STXR;
      d->subop = static_cast<uint8_t>(L ? ATOMIC_LDAR : ATOMIC_STLR);
      d->mem_kind = MEM_ATOMIC;
      d->aux = static_cast<uint8_t>(1u << size);
      d->width = (size == 3u) ? 64u : 32u;
      d->rd = rt;
      d->rn = rn;
      d->flags = static_cast<uint8_t>(L ? DEC_FLAG_ACQUIRE : DEC_FLAG_RELEASE);
      return true;
    }
    return false;
  }

  // LSE Atomic RMW (LDADD*, LDCLR*, LDEOR*, LDSET*, LDSMAX*, LDSMIN*, LDUMAX*, LDUMIN*) & SWP*
  if ((w & 0x3F200C00u) == 0x38200000u) {
    const uint32_t size = (w >> 30u) & 3u;
    const bool acq = hex::arm64::lse_rmw_acquires(w); // ARM64-MEM-007
    const bool rel = ((w >> 22u) & 1u) != 0u;
    const uint32_t o3 = (w >> 15u) & 1u;
    const uint32_t opc = (w >> 12u) & 7u;
    if (o3 == 1u && opc != 0u) return false;
    d->kind = (o3 == 1u) ? DEC_ATOMIC_SWP : DEC_ATOMIC_RMW;
    d->subop = static_cast<uint8_t>((o3 == 1u) ? ATOMIC_SWP : (ATOMIC_LDADD + opc));
    d->mem_kind = MEM_ATOMIC;
    d->aux = static_cast<uint8_t>(1u << size);
    d->width = (size == 3u) ? 64u : 32u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->ra = static_cast<uint8_t>((w >> 16u) & 31u);
    d->flags = static_cast<uint8_t>((acq ? DEC_FLAG_ACQUIRE : 0u) | (rel ? DEC_FLAG_RELEASE : 0u));
    return true;
  }

  // ---------------------------------------------------------------------------
  // Load/Store Pair (GP 32/64/SW & FP/SIMD S/D/Q, stack & non-stack)
  // ---------------------------------------------------------------------------

  if ((w & 0x3A000000u) == 0x28000000u) {
    const uint32_t opc = (w >> 30u) & 3u;
    const uint32_t V = (w >> 26u) & 1u;
    const uint32_t mode = (w >> 23u) & 3u;  // 0=non-temporal, 1=post, 2=signed, 3=pre
    const bool is_load = ((w >> 22u) & 1u) != 0u;
    if (opc == 3u) return false;

    uint8_t bytes = 0u;
    uint8_t width = 0u;
    bool is_signed = false;
    VecSubview sub = VEC_SUB_NONE;

    if (V == 0u) {
      if (opc == 0u) {
        bytes = 4u;
        width = 32u;
      } else if (opc == 1u) {
        // ARM64-MEM-003: 0x69000440 stores two X registers and a tag.
        // No non-temporal STGP or LDPSW (test_arm64_ir_decode_native).
        if (mode == 0u) return false;
        bytes = is_load ? 4u : 8u;
        width = 64u;
        is_signed = is_load;
      } else {
        bytes = 8u;
        width = 64u;
      }
    } else {
      if (opc == 0u) {
        bytes = 4u;
        width = 32u;
        sub = VEC_SUB_S;
      } else if (opc == 1u) {
        bytes = 8u;
        width = 64u;
        sub = VEC_SUB_D;
      } else {
        bytes = 16u;
        width = 128u;
        sub = VEC_SUB_Q;
      }
    }

    const uint8_t rn = static_cast<uint8_t>((w >> 5u) & 31u);
    const int64_t imm7 = sign_extend((w >> 15u) & 0x7Fu, 7u);
    const bool tagged = !is_load && V == 0u && opc == 1u;
    d->kind = tagged ? DEC_STGP : (is_load ? DEC_LDP : DEC_STP);
    d->width = width;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = rn;
    d->rm = static_cast<uint8_t>((w >> 10u) & 31u);
    d->subop = static_cast<uint8_t>(mode == 3u ? 1u : (mode == 1u ? 2u : 0u));
    d->aux = bytes;
    d->aux2 = static_cast<uint8_t>(is_signed ? 1u : 0u);
    d->flags = static_cast<uint8_t>((V ? DEC_FLAG_FP_SIMD : 0u) |
                                    (is_signed ? DEC_FLAG_SIGNED : 0u));
    d->mem_kind = (rn == 31u || rn == 29u) ? MEM_STACK_PAIR : MEM_PAIR;
    d->addr_mode = (mode == 0u) ? ADDR_NON_TEMPORAL
                 : (mode == 1u) ? ADDR_POST_INDEX
                 : (mode == 2u) ? ADDR_SIGNED_OFFSET
                                : ADDR_PRE_INDEX;
    d->vec_subview = sub;
    d->imm_s = imm7 * static_cast<int64_t>(tagged ? 16u : bytes);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Scalar Load/Store (GP byte/half/32/64 signed/unsigned & FP/SIMD b/h/s/d/q)
  // ---------------------------------------------------------------------------

  const bool is_uoff = (w & 0x3B000000u) == 0x39000000u;
  const bool is_imm9 = (w & 0x3B200000u) == 0x38000000u;
  const bool is_regoff = (w & 0x3B200C00u) == 0x38200800u;
  if (is_uoff || is_imm9 || is_regoff) {
    const uint32_t size = (w >> 30u) & 3u;
    const uint32_t V = (w >> 26u) & 1u;
    const uint32_t opc = (w >> 22u) & 3u;

    uint8_t bytes = 0u;
    uint8_t width = 0u;
    bool is_load = false;
    bool is_signed = false;
    bool is_prefetch = false;
    VecSubview sub = VEC_SUB_NONE;

    if (V == 0u) {
      bytes = static_cast<uint8_t>(1u << size);
      if (opc == 0u) {
        is_load = false;
        width = static_cast<uint8_t>(bytes * 8u);
      } else if (opc == 1u) {
        is_load = true;
        width = (size == 3u) ? 64u : 32u;
      } else if (opc == 2u) {
        if (size == 3u) {
          // PRFM/PRFUM: validate addressing mode before accepting as DEC_NOP.
          is_prefetch = true;
        }
        is_load = true;
        is_signed = true;
        width = 64u;
      } else {
        if (size >= 2u) return false;  // unallocated
        is_load = true;
        is_signed = true;
        width = 32u;
      }
    } else {
      if (opc == 0u || opc == 1u) {
        is_load = (opc == 1u);
        bytes = static_cast<uint8_t>(1u << size);
        width = static_cast<uint8_t>(bytes * 8u);
        sub = (size == 0u) ? VEC_SUB_B
            : (size == 1u) ? VEC_SUB_H
            : (size == 2u) ? VEC_SUB_S
                           : VEC_SUB_D;
      } else if (size == 0u) {
        // 128-bit Q load/store (opc=2 store, opc=3 load)
        is_load = (opc == 3u);
        bytes = 16u;
        width = 128u;
        sub = VEC_SUB_Q;
      } else {
        return false;
      }
    }

    int64_t disp = 0;
    DecAddrMode amode = ADDR_NONE;
    uint8_t rm = 0u;
    uint8_t ext_opt = 0u;
    uint8_t scale_shift = 0u;

    if (is_uoff) {
      amode = ADDR_UNSIGNED_OFFSET;
      disp = static_cast<int64_t>(((w >> 10u) & 0xFFFu) * static_cast<uint32_t>(bytes));
    } else if (is_imm9) {
      const uint32_t mode2 = (w >> 10u) & 3u;
      if (is_prefetch && mode2 != 0u) return false;  // Only unscaled PRFUM (mode2==0) is allocated
      if (mode2 == 2u && V != 0u) return false;  // LDTR/STTR not valid for FP/SIMD
      amode = (mode2 == 0u) ? ADDR_UNSCALED
            : (mode2 == 1u) ? ADDR_POST_INDEX
            : (mode2 == 2u) ? ADDR_UNPRIVILEGED
                            : ADDR_PRE_INDEX;
      disp = sign_extend((w >> 12u) & 0x1FFu, 9u);
    } else {
      const uint32_t option = (w >> 13u) & 7u;
      if (option != 2u && option != 3u && option != 6u && option != 7u) return false;
      amode = ADDR_REG_OFFSET;
      rm = static_cast<uint8_t>((w >> 16u) & 31u);
      ext_opt = static_cast<uint8_t>(option);
      const uint32_t S = (w >> 12u) & 1u;
      if (S != 0u) {
        scale_shift = (bytes == 16u) ? 4u : static_cast<uint8_t>(size);
      }
    }

    if (is_prefetch) {
      d->kind = DEC_NOP;
      return true;
    }
    const uint8_t rt = static_cast<uint8_t>(w & 31u);
    const uint8_t rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->kind = is_load ? DEC_MEM_LOAD : DEC_MEM_STORE;
    d->width = width;
    d->rd = rt;
    d->rn = rn;
    d->rm = rm;
    d->subop = is_regoff ? scale_shift : 0u;
    d->aux = bytes;
    d->aux2 = is_regoff ? ext_opt : static_cast<uint8_t>(is_signed ? 1u : 0u);
    d->flags = static_cast<uint8_t>((V ? DEC_FLAG_FP_SIMD : 0u) |
                                    (is_signed ? DEC_FLAG_SIGNED : 0u));
    d->mem_kind = (rn == 31u || rn == 29u) ? MEM_STACK : MEM_NON_STACK;
    d->addr_mode = amode;
    d->vec_subview = sub;
    d->imm_s = disp;
    return true;
  }

  // ---------------------------------------------------------------------------
  // Floating-Point Scalar
  // ---------------------------------------------------------------------------

  // FP 3-source: FMADD / FMSUB / FNMADD / FNMSUB
  if ((w & 0xFF000000u) == 0x1F000000u) {
    VecSubview sub = VEC_SUB_NONE;
    uint8_t bits = 0u;
    if (!ftype_to_subview((w >> 22u) & 3u, &sub, &bits)) return false;
    const uint32_t o1 = (w >> 21u) & 1u;
    const uint32_t o0 = (w >> 15u) & 1u;
    d->kind = DEC_FP_MADD;
    d->width = bits;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->ra = static_cast<uint8_t>((w >> 10u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->subop = static_cast<uint8_t>((o1 << 1u) | o0);
    d->vec_subview = sub;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // FP 2-source: FMUL / FDIV / FADD / FSUB / FMAX / FMIN / FMAXNM / FMINNM / FNMUL
  if ((w & 0xFF200C00u) == 0x1E200800u) {
    VecSubview sub = VEC_SUB_NONE;
    uint8_t bits = 0u;
    if (!ftype_to_subview((w >> 22u) & 3u, &sub, &bits)) return false;
    const uint32_t opcode = (w >> 12u) & 0xFu;
    if (opcode > 8u) return false;
    d->kind = DEC_FP_BINOP;
    d->width = bits;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    // 0..3: FMUL..FSUB; 4..8 map to FP_MAX(5)..FP_NMUL(9)
    d->subop = static_cast<uint8_t>(opcode <= 3u ? opcode : opcode + 1u);
    d->vec_subview = sub;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // FP Conditional Select: FCSEL
  if ((w & 0xFF200C00u) == 0x1E200C00u) {
    VecSubview sub = VEC_SUB_NONE;
    uint8_t bits = 0u;
    if (!ftype_to_subview((w >> 22u) & 3u, &sub, &bits)) return false;
    d->kind = DEC_FP_CSEL;
    d->width = bits;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->subop = static_cast<uint8_t>((w >> 12u) & 0xFu);  // cond
    d->vec_subview = sub;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // FP 1-source: FMOV (reg), FABS, FNEG, FSQRT, FCVT
  if ((w & 0xFF207C00u) == 0x1E204000u) {
    VecSubview src_sub = VEC_SUB_NONE;
    uint8_t src_bits = 0u;
    const uint32_t ftype = (w >> 22u) & 3u;
    if (!ftype_to_subview(ftype, &src_sub, &src_bits)) return false;
    const uint32_t opcode = (w >> 15u) & 0x3Fu;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->flags |= DEC_FLAG_FP_SIMD;
    if (opcode == 0u) {
      d->kind = DEC_FP_MOV;
      d->subop = FP_MOV_REG;
      d->width = src_bits;
      d->vec_subview = src_sub;
      return true;
    }
    if (opcode == 1u || opcode == 2u || opcode == 3u) {
      d->kind = DEC_FP_UNOP;
      d->subop = static_cast<uint8_t>(opcode - 1u);  // 0=FABS, 1=FNEG, 2=FSQRT
      d->width = src_bits;
      d->vec_subview = src_sub;
      return true;
    }
    // FRINTN/P/M/Z/A (opcodes 8..12), FRINTX/I (14, 15); opcode 13 is FRINT32/64 space.
    // Half precision keeps its own decoding rules and is not accepted here.
    if (opcode >= 8u && opcode <= 15u && opcode != 13u && ftype != 3u) {
      static constexpr uint8_t kRintSubop[8] = {FP_RINTN, FP_RINTP, FP_RINTM, FP_RINTZ,
                                                FP_RINTA, 0u,       FP_RINTX, FP_RINTI};
      d->kind = DEC_FP_UNOP;
      d->subop = kRintSubop[opcode - 8u];
      d->width = src_bits;
      d->vec_subview = src_sub;
      return true;
    }
    if (opcode == 4u || opcode == 5u || opcode == 7u) {
      const uint32_t dst_ftype = opcode - 4u;  // 0=S, 1=D, 3=H
      if (dst_ftype == ftype) return false;
      VecSubview dst_sub = VEC_SUB_NONE;
      uint8_t dst_bits = 0u;
      if (!ftype_to_subview(dst_ftype, &dst_sub, &dst_bits)) return false;
      d->kind = DEC_FP_CVT;
      d->width = dst_bits;
      d->aux = src_bits;
      d->aux2 = static_cast<uint8_t>(src_sub);
      d->vec_subview = dst_sub;
      return true;
    }
    return false;
  }

  // FP Immediate: FMOV (imm)
  if ((w & 0xFF201FE0u) == 0x1E201000u) {
    VecSubview sub = VEC_SUB_NONE;
    uint8_t bits = 0u;
    if (!ftype_to_subview((w >> 22u) & 3u, &sub, &bits)) return false;
    const uint32_t imm8 = (w >> 13u) & 0xFFu;
    d->kind = DEC_FP_MOV;
    d->subop = FP_MOV_IMM;
    d->width = bits;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->aux = static_cast<uint8_t>(imm8);
    d->imm_u = expand_fp_imm8(imm8, sub);
    d->vec_subview = sub;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // FP Compare: FCMP / FCMPE (reg or #0.0)
  if ((w & 0xFF20FC07u) == 0x1E202000u) {
    VecSubview sub = VEC_SUB_NONE;
    uint8_t bits = 0u;
    if (!ftype_to_subview((w >> 22u) & 3u, &sub, &bits)) return false;
    const uint32_t rm = (w >> 16u) & 31u;
    const uint32_t opc = (w >> 3u) & 3u;  // bit0=imm0, bit1=signaling(E)
    if ((opc & 1u) != 0u && rm != 0u) return false;
    d->kind = DEC_FP_CMP;
    d->width = bits;
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>(rm);
    d->subop = static_cast<uint8_t>(opc);
    d->vec_subview = sub;
    d->flags |= static_cast<uint8_t>(DEC_FLAG_SETS_FLAGS | DEC_FLAG_FP_SIMD);
    return true;
  }

  // FMOV Xd,Vn.D[1] / FMOV Vd.D[1],Xn are upper-lane copy operations.
  if ((w & 0xFFFFFC00u) == 0x9EAE0000u || (w & 0xFFFFFC00u) == 0x9EAF0000u) {
    d->kind = ((w >> 16u) & 1u) ? DEC_SIMD_INS_GP : DEC_SIMD_UMOV;
    d->width = 64u;
    d->aux = 64u;
    d->aux2 = 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // FP Conditional Compare: FCCMP / FCCMPE
  if ((w & 0xFF200C00u) == 0x1E200400u) {
    VecSubview sub = VEC_SUB_NONE;
    uint8_t bits = 0u;
    if (!ftype_to_subview((w >> 22u) & 3u, &sub, &bits)) return false;
    d->kind = DEC_FP_CCMP;
    d->width = bits;
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->subop = static_cast<uint8_t>((w >> 12u) & 0xFu);  // cond
    d->aux = static_cast<uint8_t>(w & 0xFu);             // nzcv
    d->aux2 = static_cast<uint8_t>((w >> 4u) & 1u);      // signaling(E)
    d->vec_subview = sub;
    d->flags |= static_cast<uint8_t>(DEC_FLAG_SETS_FLAGS | DEC_FLAG_FP_SIMD);
    return true;
  }

  // FP <-> Integer conversion & FMOV (GP <-> FP)
  if ((w & 0x7F20FC00u) == 0x1E200000u) {
    const uint32_t sf = (w >> 31u) & 1u;
    const uint32_t ftype = (w >> 22u) & 3u;
    const uint32_t rmode = (w >> 19u) & 3u;
    const uint32_t opcode = (w >> 16u) & 7u;
    VecSubview sub = VEC_SUB_NONE;
    uint8_t fp_bits = 0u;
    if (!ftype_to_subview(ftype, &sub, &fp_bits)) return false;
    const uint8_t gp_bits = sf ? 64u : 32u;

    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->vec_subview = sub;
    d->flags |= DEC_FLAG_FP_SIMD;

    if (rmode == 0u && (opcode == 2u || opcode == 3u)) {
      // SCVTF / UCVTF (GP -> FP)
      d->kind = DEC_FP_CVT_INT;
      d->subop = (opcode == 2u) ? FP_SCVTF : FP_UCVTF;
      d->width = fp_bits;
      d->aux = gp_bits;
      if (opcode == 2u) d->flags |= DEC_FLAG_SIGNED;
      return true;
    }
    if ((opcode == 0u || opcode == 1u) ||
        (rmode == 0u && (opcode == 4u || opcode == 5u))) {
      // FCVT{N,P,M,Z,A}{S,U} (FP -> GP)
      const bool is_signed = (opcode == 0u || opcode == 4u);
      d->kind = DEC_FP_CVT_INT;
      d->subop = is_signed ? FP_FCVTZS : FP_FCVTZU;
      d->width = gp_bits;
      d->aux = fp_bits;
      d->aux2 = static_cast<uint8_t>((rmode << 3u) | opcode);
      if (is_signed) d->flags |= DEC_FLAG_SIGNED;
      return true;
    }
    if (rmode == 0u && (opcode == 6u || opcode == 7u)) {
      // FMOV (GP <-> FP): width must match for S(32) and D(64); H(16) allows W or X
      if (ftype == 0u && sf != 0u) return false;
      if (ftype == 1u && sf != 1u) return false;
      d->kind = DEC_FP_MOV;
      d->subop = (opcode == 6u) ? FP_MOV_TO_GP : FP_MOV_FROM_GP;
      d->width = (opcode == 6u) ? gp_bits : fp_bits;
      d->aux = (opcode == 6u) ? fp_bits : gp_bits;
      return true;
    }
    return false;
  }

  // SCVTF / UCVTF (scalar, fixed-point), S or D destination.
  // Do not confuse this encoding with FP->fixed or half precision.
  if ((w & 0x7F3E0000u) == 0x1E020000u) {
    const bool wide = (w >> 31u) != 0u;
    const uint32_t ftype = (w >> 22u) & 3u;
    const uint32_t scale = (w >> 10u) & 63u;
    if (ftype > 1u || (!wide && scale < 32u)) return false;
    const bool is_signed = ((w >> 16u) & 1u) == 0u;
    d->kind = DEC_FP_CVT_INT;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->width = ftype == 0u ? 32u : 64u;
    d->aux = wide ? 64u : 32u;
    d->vec_subview = ftype == 0u ? VEC_SUB_S : VEC_SUB_D;
    d->subop = is_signed ? FP_SCVTF : FP_UCVTF;
    d->imm_u = 64u - scale;  // fractional bits, nonzero only for fixed-point
    d->flags |= DEC_FLAG_FP_SIMD;
    if (is_signed) d->flags |= DEC_FLAG_SIGNED;
    return true;
  }

  // FCVTZS / FCVTZU (scalar, fixed-point), S or D source.
  if ((w & 0x7F3E0000u) == 0x1E180000u) {
    const bool wide = (w >> 31u) != 0u;
    const uint32_t ftype = (w >> 22u) & 3u;
    const uint32_t scale = (w >> 10u) & 63u;
    if (ftype > 1u || (!wide && scale < 32u)) return false;
    const bool is_signed = ((w >> 16u) & 1u) == 0u;
    d->kind = DEC_FP_CVT_INT;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->width = wide ? 64u : 32u;
    d->aux = ftype == 0u ? 32u : 64u;
    d->vec_subview = ftype == 0u ? VEC_SUB_S : VEC_SUB_D;
    d->subop = is_signed ? FP_FCVTZS : FP_FCVTZU;
    d->aux2 = static_cast<uint8_t>((3u << 3u) | (is_signed ? 0u : 1u));
    d->imm_u = 64u - scale;
    d->flags |= DEC_FLAG_FP_SIMD;
    if (is_signed) d->flags |= DEC_FLAG_SIGNED;
    return true;
  }

  // AdvSIMD scalar three same: FABD Sd, Sn, Sm / Dd, Dn, Dm
  if ((w & 0xFFA0FC00u) == 0x7EA0D400u) {
    const uint32_t sz = (w >> 22u) & 1u;
    const uint8_t bits = sz ? 64u : 32u;
    d->kind = DEC_FP_BINOP;
    d->subop = FP_FABD;
    d->width = bits;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->vec_subview = sz ? VEC_SUB_D : VEC_SUB_S;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // AdvSIMD scalar two-register misc: SCVTF / UCVTF (vector-reg to vector-reg)
  if ((w & 0xDFBFFC00u) == 0x5E21D800u) {
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t sz = (w >> 22u) & 1u;
    const uint8_t bits = sz ? 64u : 32u;
    d->kind = DEC_FP_CVT_INT;
    d->subop = U ? FP_UCVTF_VEC : FP_SCVTF_VEC;
    d->width = bits;
    d->aux = bits;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->vec_subview = sz ? VEC_SUB_D : VEC_SUB_S;
    d->flags |= DEC_FLAG_FP_SIMD;
    if (U == 0u) d->flags |= DEC_FLAG_SIGNED;
    return true;
  }

  // AdvSIMD scalar two-register misc: FCVTZS / FCVTZU (vector-reg to vector-reg)
  if ((w & 0xDFBFFC00u) == 0x5EA1B800u) {
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t sz = (w >> 22u) & 1u;
    const uint8_t bits = sz ? 64u : 32u;
    d->kind = DEC_FP_CVT_INT;
    d->subop = U ? FP_FCVTZU_VEC : FP_FCVTZS_VEC;
    d->width = bits;
    d->aux = bits;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->vec_subview = sz ? VEC_SUB_D : VEC_SUB_S;
    d->flags |= DEC_FLAG_FP_SIMD;
    if (U == 0u) d->flags |= DEC_FLAG_SIGNED;
    return true;
  }

  // ---------------------------------------------------------------------------
  // SIMD Basic (Typed Vector with Arrangement)
  // ---------------------------------------------------------------------------

  // SIMD Integer ADD / SUB (vector)
  if ((w & 0x9F20FC00u) == 0x0E208400u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t size = (w >> 22u) & 3u;
    VecArrangement arr = ARR_NONE;
    if (!int_vec_arrangement(Q, size, &arr)) return false;
    d->kind = DEC_SIMD_BINOP;
    d->subop = U ? SIMD_SUB : SIMD_ADD;
    d->width = Q ? 128u : 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
    d->vec_arrangement = arr;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // SIMD Bitwise AND / ORR / EOR (vector, 8B / 16B); BSL/BIT/BIF/BIC/ORN fall through to DEC_NEON_OPAQUE.
  if ((w & 0x9F20FC00u) == 0x0E201C00u &&
      ((((w >> 29u) & 1u) == 0u && (((w >> 22u) & 3u) == 0u || ((w >> 22u) & 3u) == 2u)) ||
       (((w >> 29u) & 1u) == 1u && ((w >> 22u) & 3u) == 0u))) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t size = (w >> 22u) & 3u;
    DecSimdBinOp sop = SIMD_AND;
    if (U == 0u && size == 0u) {
      sop = SIMD_AND;
    } else if (U == 0u && size == 2u) {
      sop = SIMD_ORR;
    } else {
      sop = SIMD_EOR;
    }
    d->kind = DEC_SIMD_BINOP;
    d->subop = sop;
    d->width = Q ? 128u : 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
    d->vec_arrangement = Q ? ARR_16B : ARR_8B;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // SIMD Bitwise BIC / ORN / BSL / BIT / BIF (vector, 8B / 16B)
  if ((w & 0xBFE0FC00u) == 0x0E601C00u ||  // BIC
      (w & 0xBFE0FC00u) == 0x0EE01C00u ||  // ORN
      (w & 0xBFE0FC00u) == 0x2E601C00u ||  // BSL
      (w & 0xBFE0FC00u) == 0x2EA01C00u ||  // BIT
      (w & 0xBFE0FC00u) == 0x2EE01C00u) {  // BIF
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t size = (w >> 22u) & 3u;
    DecSimdBinOp sop = SIMD_BIC;
    if (U == 0u) {
      sop = (size == 1u) ? SIMD_BIC : SIMD_ORN;
    } else {
      sop = (size == 1u) ? SIMD_BSL : (size == 2u ? SIMD_BIT : SIMD_BIF);
    }
    d->kind = DEC_SIMD_BINOP;
    d->subop = sop;
    d->width = Q ? 128u : 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->ra = static_cast<uint8_t>(w & 31u);
    d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
    d->vec_arrangement = Q ? ARR_16B : ARR_8B;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // SIMD Integer USHL / CMEQ / CMHI / CMHS / CMGT / CMGE (three same)
  if ((w & 0xBF20FC00u) == 0x2E204400u ||  // USHL
      (w & 0xBF20FC00u) == 0x2E208C00u ||  // CMEQ (reg)
      (w & 0xBF20FC00u) == 0x2E203400u ||  // CMHI
      (w & 0xBF20FC00u) == 0x2E203C00u ||  // CMHS
      (w & 0xBF20FC00u) == 0x0E203400u ||  // CMGT (reg)
      (w & 0xBF20FC00u) == 0x0E203C00u) {  // CMGE (reg)
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t size = (w >> 22u) & 3u;
    const uint32_t opcode = (w >> 11u) & 0x1Fu;
    VecArrangement arr = ARR_NONE;
    if (!int_vec_arrangement(Q, size, &arr)) return false;
    DecSimdBinOp sop = SIMD_CMEQ;
    if (opcode == 8u) sop = SIMD_USHL;
    else if (opcode == 17u) sop = SIMD_CMEQ;
    else if (opcode == 6u) sop = U ? SIMD_CMHI : SIMD_CMGT;
    else sop = U ? SIMD_CMHS : SIMD_CMGE;
    d->kind = DEC_SIMD_BINOP;
    d->subop = sop;
    d->width = Q ? 128u : 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
    d->vec_arrangement = arr;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // SIMD Permute (UZP1/UZP2/ZIP1/ZIP2/TRN1/TRN2)
  if ((w & 0xBF208C00u) == 0x0E000800u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t size = (w >> 22u) & 3u;
    const uint32_t op2 = (w >> 12u) & 7u;
    VecArrangement arr = ARR_NONE;
    if (!int_vec_arrangement(Q, size, &arr)) return false;
    DecSimdBinOp sop = SIMD_UZP1;
    switch (op2) {
      case 1u: sop = SIMD_UZP1; break;
      case 2u: sop = SIMD_TRN1; break;
      case 3u: sop = SIMD_ZIP1; break;
      case 5u: sop = SIMD_UZP2; break;
      case 6u: sop = SIMD_TRN2; break;
      case 7u: sop = SIMD_ZIP2; break;
      default: return false;
    }
    d->kind = DEC_SIMD_BINOP;
    d->subop = sop;
    d->width = Q ? 128u : 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
    d->vec_arrangement = arr;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // SIMD EXT
  if ((w & 0xBFE08400u) == 0x2E000000u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t imm4 = (w >> 11u) & 0xFu;
    if (Q == 0u && (imm4 & 8u) != 0u) return false;
    d->kind = DEC_SIMD_BINOP;
    d->subop = SIMD_EXT;
    d->width = Q ? 128u : 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->aux = static_cast<uint8_t>(imm4);
    d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
    d->vec_arrangement = Q ? ARR_16B : ARR_8B;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // SIMD FP 3-same vector ops (FADD/FSUB/FABD/FMUL/FDIV/FMAX*/FMIN*/FCM*/FAC*/FMLA/FMLS)
  if ((w & 0x9F200400u) == 0x0E200400u && ((w >> 10u) & 1u) == 1u && ((w >> 21u) & 1u) == 1u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t b23 = (w >> 23u) & 1u;
    const uint32_t sz = (w >> 22u) & 1u;
    const uint32_t op = (w >> 11u) & 0x1Fu;
    DecSimdBinOp sop = SIMD_ADD;
    bool matched_fp = true;
    if (U == 0u && b23 == 0u && op == 0x1Au) sop = SIMD_FADD;
    else if (U == 0u && b23 == 1u && op == 0x1Au) sop = SIMD_FSUB;
    else if (U == 1u && b23 == 1u && op == 0x1Au) sop = SIMD_FABD;
    else if (U == 1u && b23 == 0u && op == 0x1Bu) sop = SIMD_FMUL;
    else if (U == 1u && b23 == 0u && op == 0x1Fu) sop = SIMD_FDIV;
    else if (U == 0u && b23 == 0u && op == 0x1Eu) sop = SIMD_FMAX;
    else if (U == 0u && b23 == 1u && op == 0x1Eu) sop = SIMD_FMIN;
    else if (U == 0u && b23 == 0u && op == 0x18u) sop = SIMD_FMAXNM;
    else if (U == 0u && b23 == 1u && op == 0x18u) sop = SIMD_FMINNM;
    else if (U == 0u && b23 == 0u && op == 0x1Cu) sop = SIMD_FCMEQ;
    else if (U == 1u && b23 == 0u && op == 0x1Cu) sop = SIMD_FCMGE;
    else if (U == 1u && b23 == 1u && op == 0x1Cu) sop = SIMD_FCMGT;
    else if (U == 1u && b23 == 0u && op == 0x1Du) sop = SIMD_FACGE;
    else if (U == 1u && b23 == 1u && op == 0x1Du) sop = SIMD_FACGT;
    else if (U == 0u && b23 == 0u && op == 0x19u) sop = SIMD_FMLA;
    else if (U == 0u && b23 == 1u && op == 0x19u) sop = SIMD_FMLS;
    else matched_fp = false;

    if (matched_fp) {
      if (Q == 0u && sz == 1u) return false;
      d->kind = DEC_SIMD_BINOP;
      d->subop = sop;
      d->width = Q ? 128u : 64u;
      d->rd = static_cast<uint8_t>(w & 31u);
      d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
      d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
      d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
      d->vec_arrangement = sz ? ARR_2D : (Q ? ARR_4S : ARR_2S);
      d->flags |= DEC_FLAG_FP_SIMD;
      return true;
    }
  }

  // SIMD FP vector by element: FMUL / FMLA / FMLS (U=0, bit23=1)
  if ((w & 0xBF80F400u) == 0x0F801000u ||
      (w & 0xBF80F400u) == 0x0F805000u ||
      (w & 0xBF80F400u) == 0x0F809000u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t sz = (w >> 22u) & 1u;
    const uint32_t L = (w >> 21u) & 1u;
    const uint32_t H = (w >> 11u) & 1u;
    if (sz == 1u && (Q == 0u || L != 0u)) return false;
    const uint32_t opcode = (w >> 12u) & 0xFu;
    DecSimdFpElemOp eop = SIMD_ELEM_FMUL;
    if (opcode == 1u) eop = SIMD_ELEM_FMLA;
    else if (opcode == 5u) eop = SIMD_ELEM_FMLS;
    d->kind = DEC_SIMD_FP_ELEM;
    d->subop = eop;
    d->width = Q ? 128u : 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((((w >> 20u) & 1u) << 4u) | ((w >> 16u) & 0xFu));
    d->aux = static_cast<uint8_t>(sz ? H : ((H << 1u) | L));
    d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
    d->vec_arrangement = sz ? ARR_2D : (Q ? ARR_4S : ARR_2S);
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // SIMD FP 2-reg misc (FNEG, FABS, FSQRT, SCVTF, UCVTF, FCVTZS, FCVTZU, FCVTN*, FCVTL*, FCM* #0.0)
  if ((w & 0x9F3E0C00u) == 0x0E200800u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t b23 = (w >> 23u) & 1u;
    const uint32_t sz = (w >> 22u) & 1u;
    const uint32_t op = (w >> 12u) & 0x1Fu;
    DecSimdFpUnOp uop = SIMD_FP_FNEG;
    bool matched_unop = true;
    bool is_narrow = false;
    bool is_widen = false;
    if (U == 1u && b23 == 1u && op == 0x0Fu) uop = SIMD_FP_FNEG;
    else if (U == 0u && b23 == 1u && op == 0x0Fu) uop = SIMD_FP_FABS;
    else if (U == 1u && b23 == 1u && op == 0x1Fu) uop = SIMD_FP_FSQRT;
    else if (U == 0u && b23 == 0u && op == 0x1Du) uop = SIMD_FP_SCVTF;
    else if (U == 1u && b23 == 0u && op == 0x1Du) uop = SIMD_FP_UCVTF;
    else if (U == 0u && b23 == 1u && op == 0x1Bu) uop = SIMD_FP_FCVTZS;
    else if (U == 1u && b23 == 1u && op == 0x1Bu) uop = SIMD_FP_FCVTZU;
    else if (U == 0u && b23 == 0u && op == 0x16u) { uop = Q ? SIMD_FP_FCVTN2 : SIMD_FP_FCVTN; is_narrow = true; }
    else if (U == 0u && b23 == 0u && op == 0x17u) { uop = Q ? SIMD_FP_FCVTL2 : SIMD_FP_FCVTL; is_widen = true; }
    else if (U == 0u && b23 == 1u && op == 0x0Du) uop = SIMD_FP_FCMEQ0;
    else if (U == 0u && b23 == 1u && op == 0x0Cu) uop = SIMD_FP_FCMGT0;
    else if (U == 1u && b23 == 1u && op == 0x0Cu) uop = SIMD_FP_FCMGE0;
    else if (U == 1u && b23 == 1u && op == 0x0Du) uop = SIMD_FP_FCMLE0;
    else if (U == 0u && b23 == 1u && op == 0x0Eu) uop = SIMD_FP_FCMLT0;
    else if (!U && op == 0x18u) uop = b23 ? SIMD_FP_FRINTP : SIMD_FP_FRINTN;
    else if (!U && op == 0x19u) uop = b23 ? SIMD_FP_FRINTZ : SIMD_FP_FRINTM;
    else if (U && !b23 && op == 0x18u) uop = SIMD_FP_FRINTA;
    // REG-NEON-FRINT (test_vector_rounding): 2e219800 (X) can set
    // FPSR.IXC for 0.5, while 2ea19800 (I) rounds using FPCR without
    // raising inexact. Neither effect is represented by a pure vector op.
    else if (U && op == 0x19u) return false;
    else matched_unop = false;

    if (matched_unop) {
      if ((is_narrow || is_widen)) {
        if (sz != 1u) return false;  // only f64 <-> f32 (2D <-> 2S/4S) here
        d->width = is_widen ? 128u : (Q ? 128u : 64u);
        d->vec_subview = (d->width == 128u) ? VEC_SUB_Q : VEC_SUB_D;
        d->vec_arrangement = is_widen ? ARR_2D : (Q ? ARR_4S : ARR_2S);
      } else {
        if (Q == 0u && sz == 1u) return false;
        d->width = Q ? 128u : 64u;
        d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
        d->vec_arrangement = sz ? ARR_2D : (Q ? ARR_4S : ARR_2S);
      }
      d->kind = DEC_SIMD_FP_UNOP;
      d->subop = uop;
      d->rd = static_cast<uint8_t>(w & 31u);
      d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
      d->flags |= DEC_FLAG_FP_SIMD;
      return true;
    }
  }

  // SIMD DUP (general register or vector element)
  if ((w & 0xBFE0FC00u) == 0x0E000C00u || (w & 0xBFE0FC00u) == 0x0E000400u) {
    const bool is_gen = ((w >> 11u) & 1u) != 0u;
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t imm5 = (w >> 16u) & 0x1Fu;
    uint32_t size = 0u;
    uint32_t lane = 0u;
    if ((imm5 & 1u) != 0u) {
      size = 0u;
      lane = imm5 >> 1u;
    } else if ((imm5 & 2u) != 0u) {
      size = 1u;
      lane = imm5 >> 2u;
    } else if ((imm5 & 4u) != 0u) {
      size = 2u;
      lane = imm5 >> 3u;
    } else if ((imm5 & 8u) != 0u) {
      size = 3u;
      lane = imm5 >> 4u;
    } else {
      return false;
    }
    if (is_gen && lane != 0u) return false;  // DUP (general) requires upper bits of imm5 == 0
    VecArrangement arr = ARR_NONE;
    if (!int_vec_arrangement(Q, size, &arr)) return false;
    d->kind = DEC_SIMD_DUP;
    d->subop = is_gen ? SIMD_DUP_GEN : SIMD_DUP_ELEM;
    d->width = Q ? 128u : 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->aux = static_cast<uint8_t>(lane);
    d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
    d->vec_arrangement = arr;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // SIMD MOVI (modified immediate)
  if ((w & 0x9FF80C00u) == 0x0F000400u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t op = (w >> 29u) & 1u;
    const uint32_t cmode = (w >> 12u) & 0xFu;
    const uint32_t imm8 = (((w >> 16u) & 7u) << 5u) | ((w >> 5u) & 0x1Fu);

    VecArrangement arr = ARR_NONE;
    uint64_t val = 0ULL;
    if (op == 0u && (cmode & 0x9u) == 0x0u) {
      // 32-bit shifted immediate (cmode = 0, 2, 4, 6)
      const uint32_t sh = (cmode >> 1u) * 8u;
      arr = Q ? ARR_4S : ARR_2S;
      val = static_cast<uint64_t>(imm8) << sh;
    } else if (op == 0u && (cmode == 8u || cmode == 10u)) {
      // 16-bit shifted immediate
      const uint32_t sh = (cmode == 10u) ? 8u : 0u;
      arr = Q ? ARR_8H : ARR_4H;
      val = static_cast<uint64_t>(imm8) << sh;
    } else if (op == 0u && (cmode == 12u || cmode == 13u)) {
      // 32-bit shifting ones (MSL #8 or #16)
      arr = Q ? ARR_4S : ARR_2S;
      val = (cmode == 12u) ? ((static_cast<uint64_t>(imm8) << 8u) | 0xFFULL)
                           : ((static_cast<uint64_t>(imm8) << 16u) | 0xFFFFULL);
    } else if (op == 0u && cmode == 14u) {
      // 8-bit immediate
      arr = Q ? ARR_16B : ARR_8B;
      val = static_cast<uint64_t>(imm8);
    } else if (op == 1u && cmode == 14u) {
      // 64-bit replicated-byte immediate
      arr = Q ? ARR_2D : ARR_1D;
      val = expand_movi_64_imm8(imm8);
    } else if (op == 1u && (cmode & 0x9u) == 0x0u) {
      // MVNI 32-bit shifted
      const uint32_t sh = (cmode >> 1u) * 8u;
      arr = Q ? ARR_4S : ARR_2S;
      val = static_cast<uint64_t>(imm8) << sh;
      d->aux2 = 1u;
    } else if (op == 1u && (cmode == 8u || cmode == 10u)) {
      // MVNI 16-bit shifted
      const uint32_t sh = (cmode == 10u) ? 8u : 0u;
      arr = Q ? ARR_8H : ARR_4H;
      val = static_cast<uint64_t>(imm8) << sh;
      d->aux2 = 1u;
    } else if (op == 1u && (cmode == 12u || cmode == 13u)) {
      // MVNI 32-bit MSL
      arr = Q ? ARR_4S : ARR_2S;
      val = (cmode == 12u) ? ((static_cast<uint64_t>(imm8) << 8u) | 0xFFULL)
                           : ((static_cast<uint64_t>(imm8) << 16u) | 0xFFFFULL);
      d->aux2 = 1u;
    } else if ((cmode & 0x9u) == 0x1u) {
      // ORR (op=0) / BIC (op=1) 32-bit shifted immediate
      const uint32_t sh = (cmode >> 1u) * 8u;
      arr = Q ? ARR_4S : ARR_2S;
      val = static_cast<uint64_t>(imm8) << sh;
      d->aux2 = op ? 3u : 2u;
    } else if (cmode == 9u || cmode == 11u) {
      // ORR (op=0) / BIC (op=1) 16-bit shifted immediate
      const uint32_t sh = (cmode == 11u) ? 8u : 0u;
      arr = Q ? ARR_8H : ARR_4H;
      val = static_cast<uint64_t>(imm8) << sh;
      d->aux2 = op ? 3u : 2u;
    } else if (op == 0u && cmode == 15u) {
      // FMOV Vd.2S/4S, #imm8 (VFPExpandImm 32-bit)
      arr = Q ? ARR_4S : ARR_2S;
      const uint32_t b7 = (imm8 >> 7u) & 1u;
      const uint32_t b6 = (imm8 >> 6u) & 1u;
      const uint32_t exp = ((b6 ^ 1u) << 7u) | ((b6 ? 0x1Fu : 0u) << 2u) | ((imm8 >> 4u) & 3u);
      const uint32_t frac = (imm8 & 0xFu) << 19u;
      val = static_cast<uint64_t>((b7 << 31u) | (exp << 23u) | frac);
    } else if (op == 1u && cmode == 15u && Q == 1u) {
      // FMOV Vd.2D, #imm8 (VFPExpandImm 64-bit)
      arr = ARR_2D;
      const uint64_t b7 = (imm8 >> 7u) & 1u;
      const uint64_t b6 = (imm8 >> 6u) & 1u;
      const uint64_t exp = ((b6 ^ 1u) << 10u) | ((b6 ? 0xFFULL : 0ULL) << 2u) | ((imm8 >> 4u) & 3u);
      const uint64_t frac = static_cast<uint64_t>(imm8 & 0xFu) << 48u;
      val = (b7 << 63u) | (exp << 52u) | frac;
    } else {
      return false;
    }

    d->kind = DEC_SIMD_MOVI;
    d->subop = static_cast<uint8_t>(cmode);
    d->width = Q ? 128u : 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->aux = static_cast<uint8_t>(imm8);
    d->imm_u = val;
    d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
    d->vec_arrangement = arr;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // SIMD DUP (scalar). INS / UMOV decode below as DEC_SIMD_INS_* / DEC_SIMD_UMOV.
  if ((w & 0xFFE0FC00u) == 0x5E000400u) {  // DUP (scalar)
    const uint32_t imm5 = (w >> 16u) & 0x1Fu;
    const uint32_t size_bits = imm5 & 0xFu;
    if (!size_bits) return false;
    uint8_t size = 0u;
    if (imm5 & 1u) size = 0u;
    else if (imm5 & 2u) size = 1u;
    else if (imm5 & 4u) size = 2u;
    else if (imm5 & 8u) size = 3u;
    else return false;
    const uint8_t esize = static_cast<uint8_t>(8u << size);
    const uint8_t dst_lane = static_cast<uint8_t>(imm5 >> (size + 1u));
    d->kind = DEC_SIMD_LANE;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->aux2 = esize;
    d->flags |= DEC_FLAG_FP_SIMD;
    d->subop = SIMD_LANE_DUP_SCALAR;
    d->width = 64u;
    d->aux = dst_lane;
    return true;
  }

  // Validate the lane size and preserve both lane offsets. INS element's
  // low imm4 bits are ignored by the architecture, not reserved.
  const bool ins_element = (w & 0xFFE08400u) == 0x6E000400u;
  const bool ins_gp = (w & 0xFFE0FC00u) == 0x4E001C00u;
  const bool umov = (w & 0xBFE0FC00u) == 0x0E003C00u;
  if (ins_element || ins_gp || umov) {
    const uint32_t size_bits = (w >> 16u) & 0xFu;
    if (!size_bits) return false;
    // UMOV's Q bit selects X for a D element, W for B/H/S.
    if (umov && (((w >> 30u) & 1u) != (size_bits == 8u))) return false;
    const uint32_t imm5 = (w >> 16u) & 31u;
    const uint8_t size = (imm5 & 1u) ? 0u : (imm5 & 2u) ? 1u : (imm5 & 4u) ? 2u : 3u;
    const uint8_t element = uint8_t{8u} << size;
    d->kind = umov ? DEC_SIMD_UMOV : ins_gp ? DEC_SIMD_INS_GP : DEC_SIMD_INS_ELEM;
    d->width = element == 64u ? 64u : 32u;
    d->aux = element;
    d->aux2 = static_cast<uint8_t>((imm5 >> (size + 1u)) * element);
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    if (ins_element) d->imm_u = (((w >> 11u) & 15u) >> size) * element;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // SIMD Two-Reg Misc & Across-Lanes (MVN/CNT/NEG/ABS/REV*/CM*0/XTN/UADDLV/ADDV)
  if ((w & 0xBFFFFC00u) == 0x2E205800u ||  // MVN / NOT
      (w & 0xBFFFFC00u) == 0x0E205800u ||  // CNT
      (w & 0xBF3FFC00u) == 0x2E20B800u ||  // NEG
      (w & 0xBF3FFC00u) == 0x0E20B800u ||  // ABS
      (w & 0xBF3FFC00u) == 0x0E200800u ||  // REV64
      (w & 0xBF3FFC00u) == 0x2E200800u ||  // REV32
      (w & 0xBFFFFC00u) == 0x0E201800u ||  // REV16
      (w & 0xBF3FFC00u) == 0x0E209800u ||  // CMEQ #0
      (w & 0xBF3FFC00u) == 0x0E20A800u ||  // CMLT #0
      (w & 0xBF3FFC00u) == 0x0E208800u ||  // CMGT #0
      (w & 0xBF3FFC00u) == 0x2E208800u ||  // CMGE #0
      (w & 0xBF3FFC00u) == 0x0E212800u ||  // XTN / XTN2
      (w & 0xBF3FFC00u) == 0x2E303800u ||  // UADDLV
      (w & 0xBF3FFC00u) == 0x0E31B800u) {  // ADDV
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t size = (w >> 22u) & 3u;
    VecArrangement arr = ARR_NONE;
    const bool is_xtn = (w & 0xBF3FFC00u) == 0x0E212800u;
    const bool is_uaddlv = (w & 0xBF3FFC00u) == 0x2E303800u;
    const bool is_addv = (w & 0xBF3FFC00u) == 0x0E31B800u;
    if (is_xtn) {
      if (size >= 3u) return false;
      if (!int_vec_arrangement(Q, size, &arr)) return false;
    } else if (is_uaddlv || is_addv) {
      if (size >= 3u || (Q == 0u && size == 2u)) return false;
      if (!int_vec_arrangement(Q, size, &arr)) return false;
    } else {
      if (!int_vec_arrangement(Q, size, &arr)) return false;
    }
    DecSimdUnOp uop = SIMD_UN_MVN;
    if ((w & 0xBFFFFC00u) == 0x2E205800u) uop = SIMD_UN_MVN;
    else if ((w & 0xBFFFFC00u) == 0x0E205800u) uop = SIMD_UN_CNT;
    else if ((w & 0xBF3FFC00u) == 0x2E20B800u) uop = SIMD_UN_NEG;
    else if ((w & 0xBF3FFC00u) == 0x0E20B800u) uop = SIMD_UN_ABS;
    else if ((w & 0xBF3FFC00u) == 0x0E200800u) { if (size >= 3u) return false; uop = SIMD_UN_REV64; }
    else if ((w & 0xBF3FFC00u) == 0x2E200800u) { if (size >= 2u) return false; uop = SIMD_UN_REV32; }
    else if ((w & 0xBFFFFC00u) == 0x0E201800u) uop = SIMD_UN_REV16;
    else if ((w & 0xBF3FFC00u) == 0x0E209800u) uop = SIMD_UN_CMEQ_ZERO;
    else if ((w & 0xBF3FFC00u) == 0x0E20A800u) uop = SIMD_UN_CMLT_ZERO;
    else if ((w & 0xBF3FFC00u) == 0x0E208800u) uop = SIMD_UN_CMGT_ZERO;
    else if ((w & 0xBF3FFC00u) == 0x2E208800u) uop = SIMD_UN_CMGE_ZERO;
    else if (is_xtn) uop = SIMD_UN_XTN;
    else if (is_uaddlv) uop = SIMD_UN_UADDLV;
    else uop = SIMD_UN_ADDV;
    d->kind = DEC_SIMD_UNOP;
    d->subop = uop;
    d->width = (is_uaddlv || is_addv) ? 64u : (Q ? 128u : 64u);
    d->aux = static_cast<uint8_t>(Q);
    d->aux2 = static_cast<uint8_t>(8u << size);
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->vec_subview = (d->width == 128u) ? VEC_SUB_Q : VEC_SUB_D;
    d->vec_arrangement = arr;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // SIMD Shift by immediate (SHL / USHR / SSHR) & Widening (UXTL/SXTL/USHLL/SSHLL)
  if ((w & 0xBF80FC00u) == 0x0F005400u ||  // SHL
      (w & 0xBF80FC00u) == 0x2F000400u ||  // USHR
      (w & 0xBF80FC00u) == 0x0F000400u ||  // SSHR
      (w & 0x9F80FC00u) == 0x0F00A400u) {  // UXTL / SXTL / USHLL / SSHLL
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t immh = (w >> 19u) & 0xFu;
    const uint32_t immb = (w >> 16u) & 7u;
    if (immh == 0u) return false;
    const bool is_widen = (w & 0x9F80FC00u) == 0x0F00A400u;
    uint32_t size = 0u;
    if (immh >= 8u) size = 3u;
    else if (immh >= 4u) size = 2u;
    else if (immh >= 2u) size = 1u;
    else size = 0u;
    if (is_widen && size == 3u) return false;
    if (!is_widen && Q == 0u && size == 3u) return false;
    const uint8_t esize = static_cast<uint8_t>(8u << size);
    const uint32_t imm7 = (immh << 3u) | immb;
    const bool is_shl = (w & 0xBF80FC00u) == 0x0F005400u;
    uint8_t shift = 0u;
    DecSimdUnOp uop = SIMD_UN_SHL_IMM;
    if (is_shl || is_widen) {
      shift = static_cast<uint8_t>(imm7 - esize);
      uop = is_shl ? SIMD_UN_SHL_IMM : (U ? SIMD_UN_UXTL : SIMD_UN_SXTL);
    } else {
      shift = static_cast<uint8_t>((2u * esize) - imm7);
      uop = U ? SIMD_UN_USHR_IMM : SIMD_UN_SSHR_IMM;
    }
    VecArrangement arr = ARR_NONE;
    if (!int_vec_arrangement(is_widen ? 1u : Q, is_widen ? (size + 1u) : size, &arr)) return false;
    d->kind = DEC_SIMD_UNOP;
    d->subop = uop;
    d->width = is_widen ? 128u : (Q ? 128u : 64u);
    d->aux = shift;
    d->aux2 = is_widen ? static_cast<uint8_t>((Q << 7u) | esize) : esize;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->vec_subview = (d->width == 128u) ? VEC_SUB_Q : VEC_SUB_D;
    d->vec_arrangement = arr;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // SIMD TBL / TBX (1..4 register table lookup, len = 0..3)
  if ((w & 0xBFE08C00u) == 0x0E000000u) {
    const uint32_t Q = (w >> 30u) & 1u;
    d->kind = DEC_SIMD_TBL;
    d->subop = static_cast<uint8_t>((w >> 12u) & 1u);  // 0=TBL, 1=TBX
    d->width = Q ? 128u : 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->aux = static_cast<uint8_t>((w >> 13u) & 3u);
    d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
    d->vec_arrangement = Q ? ARR_16B : ARR_8B;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  if ((w & 0xBFE0FC00u) == 0x0E002C00u) {  // SMOV (signed element to GP)
    const uint32_t imm5 = (w >> 16u) & 31u;
    const uint8_t wbits = ((w >> 30u) & 1u) ? 64u : 32u;
    const uint8_t size = (imm5 & 1u) ? 0u : (imm5 & 2u) ? 1u : (imm5 & 4u) ? 2u : 3u;
    if (size == 3u) return false;
    const uint8_t element = uint8_t{8u} << size;
    if (element >= wbits) return false;
    d->kind = DEC_SIMD_SMOV;
    d->width = wbits;
    d->aux = element;
    d->aux2 = static_cast<uint8_t>((imm5 >> (size + 1u)) * element);
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // AdvSIMD load/store multiple structures (LD1..LD4 / ST1..ST4)
  if ((w & 0xBF200000u) == 0x0C000000u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t post = (w >> 23u) & 1u;
    const uint32_t L = (w >> 22u) & 1u;
    const uint32_t rm = (w >> 16u) & 0x1Fu;
    const uint32_t opcode = (w >> 12u) & 0xFu;
    const uint32_t size = (w >> 10u) & 3u;
    if (post == 0u && rm != 0u) return false;
    uint32_t k = 0u;
    bool is_ld1_st1 = false;
    switch (opcode) {
      case 0x7u: k = 1u; is_ld1_st1 = true; break;
      case 0xAu: k = 2u; is_ld1_st1 = true; break;
      case 0x6u: k = 3u; is_ld1_st1 = true; break;
      case 0x2u: k = 4u; is_ld1_st1 = true; break;
      case 0x8u: k = 2u; is_ld1_st1 = false; break;
      case 0x4u: k = 3u; is_ld1_st1 = false; break;
      case 0x0u: k = 4u; is_ld1_st1 = false; break;
      default: k = 0u; break;
    }
    if (k != 0u && (is_ld1_st1 || !(Q == 0u && size == 3u))) {
      d->kind = DEC_SIMD_STRUCT_LDST;
      d->subop = SIMD_STRUCT_MULTI;
      d->width = Q ? 128u : 64u;
      d->rd = static_cast<uint8_t>(w & 31u);
      d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
      d->rm = static_cast<uint8_t>(rm);
      d->addr_mode = post ? ADDR_POST_INDEX : ADDR_NONE;
      d->aux = static_cast<uint8_t>((L ? 0x80u : 0u) | (is_ld1_st1 ? 0x40u : 0u) | (k << 2u) | size);
      d->imm_u = post ? (static_cast<uint64_t>(k) * (Q ? 16ULL : 8ULL)) : 0ULL;
      d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
      d->flags |= DEC_FLAG_FP_SIMD;
      return true;
    }
  }

  // AdvSIMD load/store single structure & LD1R
  if ((w & 0xBF000000u) == 0x0D000000u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t post = (w >> 23u) & 1u;
    const uint32_t L = (w >> 22u) & 1u;
    const uint32_t R = (w >> 21u) & 1u;
    const uint32_t rm = (w >> 16u) & 0x1Fu;
    const uint32_t opcode = (w >> 13u) & 7u;
    const uint32_t S = (w >> 12u) & 1u;
    const uint32_t size = (w >> 10u) & 3u;
    if (post == 0u && rm != 0u) return false;
    // LD1R (L=1, R=0, opcode=6, S=0)
    if (L == 1u && R == 0u && opcode == 6u && S == 0u) {
      d->kind = DEC_SIMD_STRUCT_LDST;
      d->subop = SIMD_STRUCT_LD1R;
      d->width = Q ? 128u : 64u;
      d->rd = static_cast<uint8_t>(w & 31u);
      d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
      d->rm = static_cast<uint8_t>(rm);
      d->addr_mode = post ? ADDR_POST_INDEX : ADDR_NONE;
      d->aux = static_cast<uint8_t>(0x80u | (1u << 2u) | size);
      d->imm_u = post ? (1ULL << size) : 0ULL;
      d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
      d->flags |= DEC_FLAG_FP_SIMD;
      return true;
    }
    // Single-lane LD1/ST1 (R=0, opcode in {0,2,4})
    if (R == 0u && (opcode == 0u || opcode == 2u || opcode == 4u)) {
      uint32_t esize_log2 = 0u;
      uint32_t lane = 0u;
      bool valid = true;
      if (opcode == 0u) {
        esize_log2 = 0u;
        lane = (Q << 3u) | (S << 2u) | size;
      } else if (opcode == 2u && (size & 1u) == 0u) {
        esize_log2 = 1u;
        lane = (Q << 2u) | (S << 1u) | (size >> 1u);
      } else if (opcode == 4u && size == 0u) {
        esize_log2 = 2u;
        lane = (Q << 1u) | S;
      } else if (opcode == 4u && size == 1u && S == 0u) {
        esize_log2 = 3u;
        lane = Q;
      } else {
        valid = false;
      }
      if (valid) {
        d->kind = DEC_SIMD_STRUCT_LDST;
        d->subop = SIMD_STRUCT_SINGLE;
        d->width = 128u;
        d->rd = static_cast<uint8_t>(w & 31u);
        d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
        d->rm = static_cast<uint8_t>(rm);
        d->addr_mode = post ? ADDR_POST_INDEX : ADDR_NONE;
        d->aux = static_cast<uint8_t>((L ? 0x80u : 0u) | (1u << 2u) | esize_log2);
        d->aux2 = static_cast<uint8_t>(lane);
        d->imm_u = post ? (1ULL << esize_log2) : 0ULL;
        d->vec_subview = VEC_SUB_Q;
        d->flags |= DEC_FLAG_FP_SIMD;
        return true;
      }
    }
  }

  // Clusters 2D/2E/2F: NEON integer widening, multiply, saturating, reduction, and shift ops
  // 1) Three Same (MUL, MLA, MLS, SQDMULH, SHADD/UHADD/SRHADD/URHADD, SQADD/UQADD/SQSUB/UQSUB, SMAX/UMAX/SMIN/UMIN, CMTST, ADDP)
  if ((w & 0x9F200400u) == 0x0E200400u && ((w >> 10u) & 1u) == 1u && ((w >> 21u) & 1u) == 1u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t size = (w >> 22u) & 3u;
    const uint32_t op = (w >> 11u) & 0x1Fu;
    uint8_t top = 0u;
    bool ok = true;
    if (U == 0u && op == 0x13u && size < 3u) top = TAIL_MUL;
    else if (U == 0u && op == 0x12u && size < 3u) top = TAIL_MLA;
    else if (U == 1u && op == 0x12u && size < 3u) top = TAIL_MLS;
    else if (U == 0u && op == 0x16u && (size == 1u || size == 2u)) top = TAIL_SQDMULH;
    else if (op == 0x00u && size < 3u) top = U ? TAIL_UHADD : TAIL_SHADD;
    else if (op == 0x02u && size < 3u) top = U ? TAIL_URHADD : TAIL_SRHADD;
    else if (op == 0x01u && !(Q == 0u && size == 3u)) top = U ? TAIL_UQADD : TAIL_SQADD;
    else if (op == 0x05u && !(Q == 0u && size == 3u)) top = U ? TAIL_UQSUB : TAIL_SQSUB;
    else if (op == 0x0Cu && size < 3u) top = U ? TAIL_UMAX : TAIL_SMAX;
    else if (op == 0x0Du && size < 3u) top = U ? TAIL_UMIN : TAIL_SMIN;
    else if (U == 0u && op == 0x11u && !(Q == 0u && size == 3u)) top = TAIL_CMTST;
    else if (U == 0u && op == 0x17u && !(Q == 0u && size == 3u)) top = TAIL_ADDP;
    else ok = false;

    if (ok) {
      d->kind = DEC_SIMD_TAIL;
      d->subop = top;
      d->width = Q ? 128u : 64u;
      d->rd = static_cast<uint8_t>(w & 31u);
      d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
      d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
      d->aux = static_cast<uint8_t>(size | (Q << 2u));
      d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
      d->flags |= DEC_FLAG_FP_SIMD;
      return true;
    }
  }

  // 2) Three Different (UMULL/2, SMULL/2, UADDL/2, UMLAL/2, ADDHN/2, PMULL/2)
  if ((w & 0x9F200C00u) == 0x0E200000u && ((w >> 21u) & 1u) == 1u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t size = (w >> 22u) & 3u;
    const uint32_t op = (w >> 12u) & 0xFu;
    uint8_t top = 0u;
    bool ok = true;
    if (op == 1u || op == 3u) {
      // REG-NEON-ADDW (test_widen_add_sub): 2e211242 writes eight H
      // lanes even with Q clear. size=3 would require 128-bit lanes.
      VecArrangement arr = ARR_NONE;
      if (!int_vec_arrangement(1u, size + 1u, &arr)) return false;
      d->kind = DEC_SIMD_BINOP;
      d->subop = op == 1u ? (U ? SIMD_UADDW : SIMD_SADDW) : (U ? SIMD_USUBW : SIMD_SSUBW);
      d->width = 128u;
      d->rd = static_cast<uint8_t>(w & 31u);
      d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
      d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
      d->aux = static_cast<uint8_t>(Q);
      d->aux2 = static_cast<uint8_t>(8u << size);
      d->vec_arrangement = arr;
      d->vec_subview = VEC_SUB_Q;
      d->flags |= DEC_FLAG_FP_SIMD;
      return true;
    }
    if (op == 0xCu && size < 3u) top = U ? TAIL_UMULL : TAIL_SMULL;
    else if (U == 1u && op == 0x0u && size < 3u) top = TAIL_UADDL;
    else if (U == 1u && op == 0x8u && size < 3u) top = TAIL_UMLAL;
    else if (U == 0u && op == 0x4u && size < 3u) top = TAIL_ADDHN;
    else if (U == 0u && op == 0xEu && (size == 0u || size == 3u)) top = TAIL_PMULL;
    else ok = false;

    if (ok) {
      const bool is_narrow = (top == TAIL_ADDHN);
      d->kind = DEC_SIMD_TAIL;
      d->subop = top;
      d->width = is_narrow ? (Q ? 128u : 64u) : 128u;
      d->rd = static_cast<uint8_t>(w & 31u);
      d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
      d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
      d->aux = static_cast<uint8_t>(size | (Q << 2u));
      d->vec_subview = (d->width == 128u) ? VEC_SUB_Q : VEC_SUB_D;
      d->flags |= DEC_FLAG_FP_SIMD;
      return true;
    }
  }

  // 3) Across Lanes (SMAXV, UMAXV, SMINV, UMINV)
  if ((w & 0x9F3E0C00u) == 0x0E300800u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t size = (w >> 22u) & 3u;
    const uint32_t op = (w >> 12u) & 0x1Fu;
    uint8_t top = 0u;
    bool ok = (size < 3u) && !(Q == 0u && size == 2u);
    if (ok && op == 0x0Au) top = U ? TAIL_UMAXV : TAIL_SMAXV;
    else if (ok && op == 0x1Au) top = U ? TAIL_UMINV : TAIL_SMINV;
    else ok = false;

    if (ok) {
      d->kind = DEC_SIMD_TAIL;
      d->subop = top;
      d->width = 64u;  // scalar in low bits of Vd (zero-extended)
      d->rd = static_cast<uint8_t>(w & 31u);
      d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
      d->aux = static_cast<uint8_t>(size | (Q << 2u));
      d->vec_subview = VEC_SUB_D;
      d->flags |= DEC_FLAG_FP_SIMD;
      return true;
    }
  }

  // 4) Shift by Immediate (SHRN/2, SQSHRUN/2, SSHLL/2, USHLL/2, SSRA, USRA, SRI)
  if ((w & 0x9F800400u) == 0x0F000400u && ((w >> 19u) & 0xFu) != 0u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t immh = (w >> 19u) & 0xFu;
    const uint32_t immb = (w >> 16u) & 7u;
    const uint32_t op = (w >> 11u) & 0x1Fu;
    const uint32_t imm7 = (immh << 3u) | immb;
    uint32_t esize_log2 = 0u;
    if (immh >= 8u) esize_log2 = 3u;
    else if (immh >= 4u) esize_log2 = 2u;
    else if (immh >= 2u) esize_log2 = 1u;
    else esize_log2 = 0u;
    const uint32_t esize = 8u << esize_log2;

    uint8_t top = 0u;
    uint32_t sh = 0u;
    bool ok = true;
    bool is_widen = false;
    bool is_narrow = false;
    if (op == 0x10u && immh < 8u) {
      top = U ? TAIL_SQSHRUN : TAIL_SHRN;
      sh = (2u * esize) - imm7;
      is_narrow = true;
    } else if (op == 0x14u && immh < 8u) {
      top = U ? TAIL_USHLL : TAIL_SSHLL;
      sh = imm7 - esize;
      is_widen = true;
    } else if (op == 0x02u && !(Q == 0u && immh >= 8u)) {
      top = U ? TAIL_USRA : TAIL_SSRA;
      sh = (2u * esize) - imm7;
    } else if (U == 1u && op == 0x08u && !(Q == 0u && immh >= 8u)) {
      top = TAIL_SRI;
      sh = (2u * esize) - imm7;
    } else {
      ok = false;
    }

    if (ok) {
      d->kind = DEC_SIMD_TAIL;
      d->subop = top;
      d->width = is_widen ? 128u : (is_narrow ? (Q ? 128u : 64u) : (Q ? 128u : 64u));
      d->rd = static_cast<uint8_t>(w & 31u);
      d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
      d->aux = static_cast<uint8_t>(esize_log2 | (Q << 2u));
      d->aux2 = static_cast<uint8_t>(sh);
      d->vec_subview = (d->width == 128u) ? VEC_SUB_Q : VEC_SUB_D;
      d->flags |= DEC_FLAG_FP_SIMD;
      return true;
    }
  }

  // Scalar FP by-element (FMUL / FMLA / FMLS Sd/Dd, Sn/Dn, Vm.S/D[idx])
  if ((w & 0xFF000400u) == 0x5F000000u) {
    const uint32_t size = (w >> 22u) & 3u;
    const uint32_t L = (w >> 21u) & 1u;
    const uint32_t M = (w >> 20u) & 1u;
    const uint32_t rm = (w >> 16u) & 0xFu;
    const uint32_t opcode = (w >> 12u) & 0xFu;
    const uint32_t H = (w >> 11u) & 1u;
    if ((size == 2u || (size == 3u && L == 0u)) &&
        (opcode == 0x9u || opcode == 0x1u || opcode == 0x5u)) {
      d->kind = DEC_SIMD_FP_ELEM;
      d->subop = (opcode == 0x9u) ? SIMD_ELEM_FMUL
               : (opcode == 0x1u) ? SIMD_ELEM_FMLA : SIMD_ELEM_FMLS;
      d->width = (size == 3u) ? 64u : 32u;
      d->rd = static_cast<uint8_t>(w & 31u);
      d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
      d->rm = static_cast<uint8_t>((M << 4u) | rm);
      d->aux = static_cast<uint8_t>((size == 3u) ? H : ((H << 1u) | L));
      d->aux2 = static_cast<uint8_t>((size == 3u) ? 1u : 0u);
      d->vec_subview = (size == 3u) ? VEC_SUB_D : VEC_SUB_S;
      d->vec_arrangement = ARR_NONE;
      d->flags |= DEC_FLAG_FP_SIMD;
      return true;
    }
  }

  // Scalar 64-bit shift by immediate (SHL / SSHR / USHR Dd, Dn, #shift)
  if ((w & 0xDF80FC00u) == 0x5F005400u || (w & 0xDF80FC00u) == 0x5F000400u) {
    const uint32_t U = (w >> 29u) & 1u;
    const uint32_t immh = (w >> 19u) & 0xFu;
    const uint32_t immb = (w >> 16u) & 7u;
    const uint32_t op = (w >> 11u) & 0x1Fu;
    if (immh >= 8u && ((U == 0u && op == 0x0Au) || op == 0x00u)) {
      const uint32_t imm7 = (immh << 3u) | immb;
      d->kind = DEC_SIMD_UNOP;
      d->subop = (op == 0x0Au) ? SIMD_UN_SHL_IMM : (U ? SIMD_UN_USHR_IMM : SIMD_UN_SSHR_IMM);
      d->width = 64u;
      d->aux = static_cast<uint8_t>((op == 0x0Au) ? (imm7 - 64u) : (128u - imm7));
      d->aux2 = 64u;
      d->rd = static_cast<uint8_t>(w & 31u);
      d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
      d->vec_subview = VEC_SUB_D;
      d->vec_arrangement = ARR_NONE;
      d->flags |= DEC_FLAG_FP_SIMD;
      return true;
    }
  }

  // Scalar ADDP Dd, Vn.2D (0x5EF1B800)
  if ((w & 0xFFFFFC00u) == 0x5EF1B800u) {
    d->kind = DEC_SIMD_TAIL;
    d->subop = TAIL_ADDP_SCALAR;
    d->width = 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->aux = 3u | (1u << 2u);
    d->vec_subview = VEC_SUB_D;
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  // Vector SQDMULH Vd.T, Vn.T, Vm.T[idx] (0x0F00C000, size=1 or 2)
  if ((w & 0xBF00F400u) == 0x0F00C000u) {
    const uint32_t Q = (w >> 30u) & 1u;
    const uint32_t size = (w >> 22u) & 3u;
    const uint32_t L = (w >> 21u) & 1u;
    const uint32_t M = (w >> 20u) & 1u;
    const uint32_t rm = (w >> 16u) & 0xFu;
    const uint32_t H = (w >> 11u) & 1u;
    if (size == 1u || size == 2u) {
      d->kind = DEC_SIMD_TAIL;
      d->subop = TAIL_SQDMULH_ELEM;
      d->width = Q ? 128u : 64u;
      d->rd = static_cast<uint8_t>(w & 31u);
      d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
      d->rm = static_cast<uint8_t>((size == 1u) ? rm : ((M << 4u) | rm));
      d->aux = static_cast<uint8_t>(size | (Q << 2u));
      d->aux2 = static_cast<uint8_t>((size == 1u) ? ((H << 2u) | (L << 1u) | M) : ((H << 1u) | L));
      d->vec_subview = Q ? VEC_SUB_Q : VEC_SUB_D;
      d->flags |= DEC_FLAG_FP_SIMD;
      return true;
    }
  }

  // Additional real-binary AdvSIMD / NEON instructions (UMOV/INS, EXT, USHLL/SLI,
  // CMHI, LD1/LD2/ST1/ST2) preserved as DEC_NEON_OPAQUE (fail-closed in SSA).
  if ((w & 0x9FE08400u) == 0x0E000400u ||  // AdvSIMD copy (UMOV/INS)
      (w & 0xBFE08400u) == 0x2E000000u ||  // AdvSIMD extract (EXT)
      (w & 0x9F800400u) == 0x0F000400u ||  // AdvSIMD shift by immediate (USHLL/SLI/SRI/...)
      (w & 0x9F200400u) == 0x0E200400u ||  // AdvSIMD three same (CMHI/BIT/BIF/BSL/...)
      (w & 0xBF000000u) == 0x0C000000u ||  // AdvSIMD load/store multiple structures
      (w & 0xBF000000u) == 0x0D000000u) {  // AdvSIMD load/store single structure
    const uint32_t Q = (w >> 30u) & 1u;
    d->kind = DEC_NEON_OPAQUE;
    d->subop = 0u;
    if ((w & 0xBF000000u) == 0x0C000000u && ((w >> 23u) & 1u) == 0u &&
        ((w >> 12u) & 0xFu) == 0x7u) {
      // Single-register non-post-index ST1 (L=0 -> subop=1) / LD1 (L=1 -> subop=2).
      d->subop = ((w >> 22u) & 1u) ? 2u : 1u;
    }
    d->width = Q ? 128u : 64u;
    d->rd = static_cast<uint8_t>(w & 31u);
    d->rn = static_cast<uint8_t>((w >> 5u) & 31u);
    d->rm = static_cast<uint8_t>((w >> 16u) & 31u);
    d->imm_u = static_cast<uint64_t>(w);
    d->flags |= DEC_FLAG_FP_SIMD;
    return true;
  }

  return false;
}

}  // namespace hex::decompiler::ir
