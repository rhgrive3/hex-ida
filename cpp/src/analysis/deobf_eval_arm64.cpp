#include "hex_deobf.hpp"

extern "C" void hex_arm64_emu_mark_gpr_init(const HexArm64EmuState* state, uint32_t reg_mask);

namespace {

inline uint32_t read_u32_le(const uint8_t* p) {
  return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
}

inline uint64_t read_le_bytes(const uint8_t* p, uint32_t width) {
  uint64_t v = 0ULL;
  for (uint32_t i = 0u; i < width; ++i) {
    v |= static_cast<uint64_t>(p[i]) << (i * 8u);
  }
  return v;
}

inline int64_t sign_extend(uint64_t val, uint32_t bits) {
  const uint32_t shift = 64u - bits;
  return static_cast<int64_t>(val << shift) >> shift;
}

inline uint64_t splitmix64_next(uint64_t& state) {
  state += 0x9E3779B97F4A7C15ULL;
  uint64_t z = state;
  z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
  z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
  return z ^ (z >> 31);
}

bool decode_bitmask_imm(bool is64, uint32_t N, uint32_t immr, uint32_t imms, uint64_t& out) {
  if (!is64 && N != 0u) return false;
  uint32_t len = 0u;
  const uint32_t combined = (N << 6) | (~imms & 0x3Fu);
  for (int32_t bit = 6; bit >= 1; --bit) {
    if (((combined >> bit) & 1u) != 0u) {
      len = static_cast<uint32_t>(bit);
      break;
    }
  }
  if (len < 1u) return false;
  const uint32_t esize = 1u << len;
  const uint32_t levels = esize - 1u;
  const uint32_t S = imms & levels;
  const uint32_t R = immr & levels;
  if (S == levels) return false;

  const uint64_t welem = (1ULL << (S + 1u)) - 1ULL;
  uint64_t rotated = welem;
  if (R != 0u) {
    const uint64_t mask = (esize == 64u) ? ~0ULL : ((1ULL << esize) - 1ULL);
    rotated = ((welem >> R) | (welem << (esize - R))) & mask;
  }
  uint64_t replicated = 0ULL;
  for (uint32_t pos = 0u; pos < 64u; pos += esize) {
    replicated |= (rotated << pos);
  }
  out = is64 ? replicated : (replicated & 0xFFFFFFFFULL);
  return true;
}

bool decode_cond_branch_target(uint32_t insn, uint64_t branch_va, uint64_t& out_target) {
  if ((insn & 0xFF000010u) == 0x54000000u) {
    const int64_t delta = static_cast<int64_t>(static_cast<uint64_t>(sign_extend((insn >> 5) & 0x7FFFFu, 19u)) << 2);
    out_target = static_cast<uint64_t>(static_cast<int64_t>(branch_va) + delta);
    return true;
  }
  if ((insn & 0x7E000000u) == 0x34000000u) {
    const int64_t delta = static_cast<int64_t>(static_cast<uint64_t>(sign_extend((insn >> 5) & 0x7FFFFu, 19u)) << 2);
    out_target = static_cast<uint64_t>(static_cast<int64_t>(branch_va) + delta);
    return true;
  }
  if ((insn & 0x7E000000u) == 0x36000000u) {
    const int64_t delta = static_cast<int64_t>(static_cast<uint64_t>(sign_extend((insn >> 5) & 0x3FFFu, 14u)) << 2);
    out_target = static_cast<uint64_t>(static_cast<int64_t>(branch_va) + delta);
    return true;
  }
  return false;
}

bool is_indirect_branch(uint32_t insn, uint32_t& out_rn) {
  if ((insn & 0xFFFFFC1Fu) == 0xD61F0000u || (insn & 0xFFFFFC1Fu) == 0xD63F0000u) {
    out_rn = (insn >> 5) & 31u;
    return true;
  }
  return false;
}

inline void mark_reg(uint32_t& mask, uint32_t r) {
  if (r < 31u) mask |= (1u << r);
}

inline void clear_reg(uint32_t& mask, uint32_t r) {
  if (r < 31u) mask &= ~(1u << r);
}

inline bool is_src_init(uint32_t mask, uint32_t r) {
  // r == 31 is XZR (always 0) or SP (initialized at entry).
  return (r == 31u) || (((mask >> r) & 1u) != 0u);
}

inline void set_reg_init(uint32_t& mask, uint32_t r, bool init) {
  if (init) mark_reg(mask, r);
  else clear_reg(mask, r);
}

// Propagate GPR initialization mask through source operands so derived values from
// uninitialized registers (e.g. `add x2, x1, #0x1000` with uninit x1) stay uninitialized.
void propagate_written_regs(uint32_t insn, uint32_t& written_mask) {
  // BL / BLR write x30
  if ((insn & 0xFC000000u) == 0x94000000u || (insn & 0xFFFFFC1Fu) == 0xD63F0000u) {
    mark_reg(written_mask, 30u);
    return;
  }
  // ADR / ADRP, LDR literal: no source GPR
  if ((insn & 0x1F000000u) == 0x10000000u ||
      ((insn & 0x3F000000u) == 0x18000000u && (insn >> 30) != 3u)) { // exclude PRFM
    mark_reg(written_mask, insn & 31u);
    return;
  }
  // MOVN / MOVZ / MOVK
  if ((insn & 0x1F800000u) == 0x12800000u) {
    const uint32_t opc = (insn >> 29) & 3u;
    const uint32_t rd = insn & 31u;
    if (opc == 3u) {  // MOVK reads Rd
      set_reg_init(written_mask, rd, is_src_init(written_mask, rd));
    } else {
      mark_reg(written_mask, rd);
    }
    return;
  }
  // ADD/SUB immediate, Logical immediate, SBFM/BFM/UBFM, Data Processing 1-src (RBIT/REV/CLZ)
  if ((insn & 0x1F800000u) == 0x11000000u ||
      (insn & 0x1F800000u) == 0x12000000u ||
      (insn & 0x1F800000u) == 0x13000000u ||
      (insn & 0x7FFF0000u) == 0x5AC00000u) {
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    const bool rn_ok = is_src_init(written_mask, rn);
    if ((insn & 0x1F800000u) == 0x13000000u) {
      const uint32_t opc = (insn >> 29) & 3u;
      if (opc == 3u) {  // Unallocated bitfield encoding: fail closed.
        set_reg_init(written_mask, rd, false);
        return;
      }
      // BFM (opc == 1) preserves unmodified bits of Rd, so Rd must also be initialized.
      set_reg_init(written_mask, rd, opc == 1u ? (rn_ok && is_src_init(written_mask, rd)) : rn_ok);
      return;
    }
    set_reg_init(written_mask, rd, rn_ok);
    return;
  }
  // ADD/SUB shifted reg, Logical shifted reg, CSEL, Data Processing 2-src (UDIV/SDIV/LSLV..), EXTR
  if ((insn & 0x1F200000u) == 0x0B000000u ||
      (insn & 0x1F000000u) == 0x0A000000u ||
      (insn & 0x3FE00800u) == 0x1A800000u ||
      (insn & 0x7FE00000u) == 0x1AC00000u ||
      (insn & 0x7FA00000u) == 0x13800000u) {
    const uint32_t rm = (insn >> 16) & 31u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    set_reg_init(written_mask, rd, is_src_init(written_mask, rn) && is_src_init(written_mask, rm));
    return;
  }
  // MADD / MSUB (3-source)
  if ((insn & 0x7FE00000u) == 0x1B000000u) {
    const uint32_t rm = (insn >> 16) & 31u;
    const uint32_t ra = (insn >> 10) & 31u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    set_reg_init(written_mask, rd,
                 is_src_init(written_mask, rn) && is_src_init(written_mask, rm) &&
                     is_src_init(written_mask, ra));
    return;
  }
  // SMADDL / SMSUBL / UMADDL / UMSUBL (op31=1 or 5, sf=1)
  // PR #10040 review (Devin BUG_0001): mirror mini_arm64_emu widening/high mul
  // and LSE write propagation so indirect-branch resolution tracks their outputs.
  if ((insn & 0xFF600000u) == 0x9B200000u) {
    const uint32_t rm = (insn >> 16) & 31u;
    const uint32_t ra = (insn >> 10) & 31u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    set_reg_init(written_mask, rd,
                 is_src_init(written_mask, rn) && is_src_init(written_mask, rm) &&
                     is_src_init(written_mask, ra));
    return;
  }
  // SMULH / UMULH (op31=2 or 6, sf=1, o0=0; Ra bits [14:10] are ignored by ARMv8-A).
  // PR #10040 review (HeyDeer 3fa407cc): match mini_arm64_emu's Ra-ignoring mask.
  if ((insn & 0xFF608000u) == 0x9B400000u) {
    const uint32_t rm = (insn >> 16) & 31u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rd = insn & 31u;
    set_reg_init(written_mask, rd,
                 is_src_init(written_mask, rn) && is_src_init(written_mask, rm));
    return;
  }
  // LDP / STP
  if ((insn & 0x3E000000u) == 0x28000000u) {
    const uint32_t mode = (insn >> 23) & 3u;
    const uint32_t rn = (insn >> 5) & 31u;
    const bool base_ok = is_src_init(written_mask, rn);
    if (((insn >> 22) & 1u) != 0u) {  // LDP
      set_reg_init(written_mask, insn & 31u, base_ok);
      set_reg_init(written_mask, (insn >> 10) & 31u, base_ok);
    }
    if (mode == 1u || mode == 3u) {  // writeback Rn
      set_reg_init(written_mask, rn, base_ok);
    }
    return;
  }
  // LDR/STR unsigned offset / unscaled immediate (LDUR/STUR)
  if ((insn & 0x3F000000u) == 0x39000000u ||
      (insn & 0x3F200C00u) == 0x38000000u) {
    const uint32_t size = (insn >> 30) & 3u;
    const uint32_t opc = (insn >> 22) & 3u;
    const uint32_t rn = (insn >> 5) & 31u;
    if (opc == 1u || (opc == 2u && size < 3u) || (opc == 3u && size < 2u)) {
      set_reg_init(written_mask, insn & 31u, is_src_init(written_mask, rn));
    }
    return;
  }
  // LDR/STR register offset
  if ((insn & 0x3F200C00u) == 0x38200800u) {
    const uint32_t size = (insn >> 30) & 3u;
    const uint32_t opc = (insn >> 22) & 3u;
    const uint32_t rm = (insn >> 16) & 31u;
    const uint32_t rn = (insn >> 5) & 31u;
    if (opc == 1u || (opc == 2u && size < 3u) || (opc == 3u && size < 2u)) {
      set_reg_init(written_mask, insn & 31u,
                   is_src_init(written_mask, rn) && is_src_init(written_mask, rm));
    }
    return;
  }
  // LDR/STR pre/post-index
  if ((insn & 0x3F200400u) == 0x38000400u) {
    const uint32_t size = (insn >> 30) & 3u;
    const uint32_t opc = (insn >> 22) & 3u;
    const uint32_t rn = (insn >> 5) & 31u;
    const bool base_ok = is_src_init(written_mask, rn);
    if (opc == 1u || (opc == 2u && size < 3u) || (opc == 3u && size < 2u)) {
      set_reg_init(written_mask, insn & 31u, base_ok);
    }
    set_reg_init(written_mask, rn, base_ok);
    return;
  }
  // ARMv8.1-A LSE Atomic Memory Operations: LDADD/LDCLR/LDEOR/LDSET/SWP (any A/R)
  if ((insn & 0x3F200C00u) == 0x38200000u) {
    const uint32_t rs = (insn >> 16) & 31u;
    const bool o3 = ((insn >> 15) & 1u) != 0u;
    const uint32_t opc = (insn >> 12) & 7u;
    const uint32_t rn = (insn >> 5) & 31u;
    const uint32_t rt = insn & 31u;
    const bool is_swp = o3 && (opc == 0u);
    const bool is_arith_bit = !o3 && (opc <= 3u);
    if (is_swp || is_arith_bit) {
      set_reg_init(written_mask, rt,
                   is_src_init(written_mask, rn) && is_src_init(written_mask, rs));
    }
    return;
  }
}

// ============================================================================
// Adversarial Immediate Extraction for Opaque Branch Refutation
// ============================================================================

struct SeedBag {
  static constexpr uint32_t kMaxSeeds = 32u;
  uint64_t vals[kMaxSeeds] = {};
  uint32_t count = 0u;

  void add(uint64_t v) {
    for (uint32_t i = 0u; i < count; ++i) {
      if (vals[i] == v) return;
    }
    if (count < kMaxSeeds) {
      vals[count++] = v;
    }
  }
};

void extract_adversarial_seeds(
    const uint8_t* code_ptr, uint32_t code_len,
    uint64_t code_va, uint64_t entry_va, uint64_t branch_va,
    SeedBag& bag) {
  if (entry_va < code_va || (entry_va - code_va) >= code_len) return;
  const uint32_t start_off = static_cast<uint32_t>(entry_va - code_va);
  uint32_t end_off = code_len;
  if (branch_va >= code_va && (branch_va - code_va) + 4u <= code_len && branch_va >= entry_va) {
    end_off = static_cast<uint32_t>(branch_va - code_va) + 4u;
  }
  if (end_off - start_off > 1024u) {
    end_off = start_off + 1024u;
  }

  uint64_t mov_accum[31] = {};
  uint32_t mov_valid = 0u;

  for (uint32_t off = start_off; off + 4u <= end_off; off += 4u) {
    const uint32_t insn = read_u32_le(code_ptr + off);
    // ADD / ADDS / SUB / SUBS immediate
    if ((insn & 0x1F800000u) == 0x11000000u) {
      const uint32_t sh = (insn >> 22) & 1u;
      const uint64_t imm = static_cast<uint64_t>((insn >> 10) & 0xFFFu) << (sh ? 12u : 0u);
      bag.add(imm);
      if (imm > 0ULL) bag.add(imm - 1ULL);
      bag.add(imm + 1ULL);
      continue;
    }
    // MOVZ / MOVN / MOVK
    if ((insn & 0x1F800000u) == 0x12800000u) {
      const bool is64 = ((insn >> 31) & 1u) != 0u;
      const uint32_t opc = (insn >> 29) & 3u;
      const uint32_t hw = (insn >> 21) & 3u;
      if (!is64 && hw >= 2u) continue;
      const uint64_t imm16 = (insn >> 5) & 0xFFFFu;
      const uint32_t shift = hw * 16u;
      const uint32_t rd = insn & 31u;
      if (rd < 31u) {
        if (opc == 2u) {
          mov_accum[rd] = imm16 << shift;
          mov_valid |= (1u << rd);
          bag.add(mov_accum[rd]);
        } else if (opc == 0u) {
          mov_accum[rd] = is64 ? ~(imm16 << shift) : ((~(imm16 << shift)) & 0xFFFFFFFFULL);
          mov_valid |= (1u << rd);
          bag.add(mov_accum[rd]);
        } else if (opc == 3u && (((mov_valid >> rd) & 1u) != 0u)) {
          mov_accum[rd] = (mov_accum[rd] & ~(0xFFFFULL << shift)) | (imm16 << shift);
          if (!is64) mov_accum[rd] &= 0xFFFFFFFFULL;
          bag.add(mov_accum[rd]);
        }
      }
      continue;
    }
    // Logical immediate
    if ((insn & 0x1F800000u) == 0x12000000u) {
      const bool is64 = ((insn >> 31) & 1u) != 0u;
      uint64_t imm = 0ULL;
      if (decode_bitmask_imm(is64, (insn >> 22) & 1u, (insn >> 16) & 63u, (insn >> 10) & 63u, imm)) {
        bag.add(imm);
        bag.add(~imm);
      }
      continue;
    }
    // TBZ / TBNZ
    if ((insn & 0x7E000000u) == 0x36000000u) {
      const uint32_t bit_pos = (((insn >> 31) & 1u) << 5) | ((insn >> 19) & 31u);
      bag.add(1ULL << bit_pos);
      bag.add(~(1ULL << bit_pos));
      continue;
    }
    // LDR literal
    if ((insn & 0x3F000000u) == 0x18000000u) {
      const uint32_t opc = (insn >> 30) & 3u;
      const int64_t delta = static_cast<int64_t>(static_cast<uint64_t>(sign_extend((insn >> 5) & 0x7FFFFu, 19u)) << 2);
      const uint64_t cur_va = code_va + off;
      const uint64_t addr = cur_va + static_cast<uint64_t>(delta);
      const uint32_t width = (opc == 1u) ? 8u : 4u;
      if (addr >= code_va && (addr - code_va) <= static_cast<uint64_t>(code_len) &&
          (static_cast<uint64_t>(code_len) - (addr - code_va)) >= width) {
        const uint64_t v = read_le_bytes(code_ptr + static_cast<uint32_t>(addr - code_va), width);
        bag.add(v);
      }
      continue;
    }
  }
}

// ============================================================================
// Sound Abstract Proof Gate (Known-Bits + Affine-Parity Domain)
// ============================================================================

struct AbsVal {
  uint64_t zero = 0ULL;    // bits proven 0 for all inputs
  uint64_t one = 0ULL;     // bits proven 1 for all inputs
  int8_t base_reg = -1;    // 0..7 if val == input[base_reg] + offset (mod 2^64)
  uint64_t offset = 0ULL;

  static AbsVal constant(uint64_t v, bool is64 = true) {
    const uint64_t m = is64 ? ~0ULL : 0xFFFFFFFFULL;
    const uint64_t mv = v & m;
    AbsVal a;
    a.one = mv;
    a.zero = (~mv);
    a.base_reg = -1;
    a.offset = 0ULL;
    return a;
  }

  static AbsVal unknown() {
    return AbsVal{};
  }

  bool is_const(bool is64) const {
    const uint64_t m = is64 ? ~0ULL : 0xFFFFFFFFULL;
    return ((zero | one) & m) == m;
  }

  uint64_t const_val(bool is64) const {
    return is64 ? one : (one & 0xFFFFFFFFULL);
  }
};

AbsVal abs_mask_width(const AbsVal& v, bool is64) {
  if (is64) return v;
  AbsVal out;
  out.zero = (v.zero & 0xFFFFFFFFULL) | 0xFFFFFFFF00000000ULL;
  out.one = v.one & 0xFFFFFFFFULL;
  out.base_reg = -1;
  out.offset = 0ULL;
  return out;
}

AbsVal abs_shift(const AbsVal& in, uint32_t shift_type, uint32_t amt, bool is64) {
  const uint32_t bits = is64 ? 64u : 32u;
  const uint64_t m = is64 ? ~0ULL : 0xFFFFFFFFULL;
  AbsVal v = abs_mask_width(in, is64);
  if (amt == 0u) return v;
  if (amt >= bits) {
    if (shift_type == 2u) {
      const uint32_t sb = bits - 1u;
      if (((v.zero >> sb) & 1ULL) != 0ULL) return AbsVal::constant(0ULL, is64);
      if (((v.one >> sb) & 1ULL) != 0ULL) return AbsVal::constant(m, is64);
      return abs_mask_width(AbsVal::unknown(), is64);
    }
    return AbsVal::constant(0ULL, is64);
  }
  AbsVal out;
  if (shift_type == 0u) {  // LSL
    const uint64_t low_zeros = (1ULL << amt) - 1ULL;
    out.zero = ((v.zero << amt) | low_zeros) & m;
    out.one = (v.one << amt) & m;
  } else if (shift_type == 1u) {  // LSR
    const uint64_t hi_zeros = m & ~((1ULL << (bits - amt)) - 1ULL);
    out.zero = ((v.zero >> amt) | hi_zeros) & m;
    out.one = (v.one >> amt) & m;
  } else if (shift_type == 2u) {  // ASR
    const uint32_t sb = bits - 1u;
    const uint64_t hi_mask = m & ~((1ULL << (bits - amt)) - 1ULL);
    out.zero = (v.zero >> amt) & m;
    out.one = (v.one >> amt) & m;
    if (((v.zero >> sb) & 1ULL) != 0ULL) out.zero |= hi_mask;
    if (((v.one >> sb) & 1ULL) != 0ULL) out.one |= hi_mask;
  } else {  // ROR
    out.zero = ((v.zero >> amt) | (v.zero << (bits - amt))) & m;
    out.one = ((v.one >> amt) | (v.one << (bits - amt))) & m;
  }
  return abs_mask_width(out, is64);
}

uint32_t cond_required_flags(uint32_t cond) {
  switch (cond >> 1) {
    case 0u: return HEX_ARM64_FLAG_Z;
    case 1u: return HEX_ARM64_FLAG_C;
    case 2u: return HEX_ARM64_FLAG_N;
    case 3u: return HEX_ARM64_FLAG_V;
    case 4u: return HEX_ARM64_FLAG_C | HEX_ARM64_FLAG_Z;
    case 5u: return HEX_ARM64_FLAG_N | HEX_ARM64_FLAG_V;
    case 6u: return HEX_ARM64_FLAG_Z | HEX_ARM64_FLAG_N | HEX_ARM64_FLAG_V;
    case 7u: return 0u;  // AL / NV
    default: return 0xF0000000u;
  }
}

bool prove_opaque_branch(
    const uint8_t* code_ptr, uint32_t code_len,
    uint64_t code_va, uint64_t entry_va, uint64_t branch_va,
    uint32_t step_limit) {
  AbsVal regs[31];
  for (uint32_t i = 0u; i < 8u; ++i) {
    regs[i] = AbsVal::unknown();
    regs[i].base_reg = static_cast<int8_t>(i);
    regs[i].offset = 0ULL;
  }
  for (uint32_t i = 8u; i < 30u; ++i) {
    regs[i] = AbsVal::unknown();
  }
  regs[30] = AbsVal::constant(HEX_ARM64_EMU_SENTINEL_LR, true);

  uint32_t flags_known = 0u;  // bitmask of HEX_ARM64_FLAG_{N,Z,C,V}
  uint64_t pc = entry_va;

  auto get_reg = [&](uint32_t r, bool is64) -> AbsVal {
    if (r == 31u) return AbsVal::constant(0ULL, is64);
    return abs_mask_width(regs[r], is64);
  };
  auto set_reg = [&](uint32_t r, const AbsVal& v, bool is64) {
    if (r < 31u) regs[r] = abs_mask_width(v, is64);
  };

  for (uint32_t step = 0u; step <= step_limit; ++step) {
    if ((pc & 3ULL) != 0ULL || pc < code_va || code_len < 4u ||
        (pc - code_va) > static_cast<uint64_t>(code_len - 4u)) {
      return false;
    }
    const uint32_t insn = read_u32_le(code_ptr + static_cast<uint32_t>(pc - code_va));

    if (pc == branch_va) {
      // B.cond
      if ((insn & 0xFF000010u) == 0x54000000u) {
        const uint32_t req = cond_required_flags(insn & 0xFu);
        return (flags_known & req) == req;
      }
      // CBZ / CBNZ
      if ((insn & 0x7E000000u) == 0x34000000u) {
        const bool is64 = ((insn >> 31) & 1u) != 0u;
        const uint64_t m = is64 ? ~0ULL : 0xFFFFFFFFULL;
        const AbsVal v = get_reg(insn & 31u, is64);
        return ((v.zero & m) == m) || ((v.one & m) != 0ULL);
      }
      // TBZ / TBNZ
      if ((insn & 0x7E000000u) == 0x36000000u) {
        const uint32_t bit_pos = (((insn >> 31) & 1u) << 5) | ((insn >> 19) & 31u);
        const AbsVal v = get_reg(insn & 31u, true);
        return (((v.zero | v.one) >> bit_pos) & 1ULL) != 0ULL;
      }
      return false;
    }

    if (step == step_limit) return false;
    uint64_t next_pc = pc + 4ULL;

    // NOP / HINT
    if ((insn & 0xFFFFF01Fu) == 0xD503201Fu) {
      pc = next_pc;
      continue;
    }
    // Unconditional B
    if ((insn & 0xFC000000u) == 0x14000000u) {
      const int64_t delta = static_cast<int64_t>(static_cast<uint64_t>(sign_extend(insn & 0x03FFFFFFu, 26u)) << 2);
      pc = pc + static_cast<uint64_t>(delta);
      continue;
    }
    // ADR / ADRP
    if ((insn & 0x1F000000u) == 0x10000000u) {
      const bool is_adrp = ((insn >> 31) & 1u) != 0u;
      const int64_t imm21 = sign_extend((((insn >> 5) & 0x7FFFFu) << 2) | ((insn >> 29) & 3u), 21u);
      const uint64_t res = is_adrp ? ((pc & ~0xFFFULL) + (static_cast<uint64_t>(imm21) << 12))
                                   : (pc + static_cast<uint64_t>(imm21));
      set_reg(insn & 31u, AbsVal::constant(res, true), true);
      pc = next_pc;
      continue;
    }
    // MOVN / MOVZ / MOVK
    if ((insn & 0x1F800000u) == 0x12800000u) {
      const bool is64 = ((insn >> 31) & 1u) != 0u;
      const uint32_t opc = (insn >> 29) & 3u;
      const uint32_t hw = (insn >> 21) & 3u;
      if (!is64 && hw >= 2u) return false;
      const uint64_t imm16 = (insn >> 5) & 0xFFFFu;
      const uint32_t shift = hw * 16u;
      const uint32_t rd = insn & 31u;
      if (opc == 0u) {
        set_reg(rd, AbsVal::constant(~(imm16 << shift), is64), is64);
      } else if (opc == 2u) {
        set_reg(rd, AbsVal::constant(imm16 << shift, is64), is64);
      } else if (opc == 3u) {
        AbsVal cur = get_reg(rd, is64);
        const uint64_t slice = 0xFFFFULL << shift;
        cur.one = (cur.one & ~slice) | (imm16 << shift);
        cur.zero = (cur.zero & ~slice) | ((~imm16 & 0xFFFFULL) << shift);
        cur.base_reg = -1;
        set_reg(rd, cur, is64);
      } else {
        return false;
      }
      pc = next_pc;
      continue;
    }
    // ADD / ADDS / SUB / SUBS immediate
    if ((insn & 0x1F800000u) == 0x11000000u) {
      const bool is64 = ((insn >> 31) & 1u) != 0u;
      const bool is_sub = ((insn >> 30) & 1u) != 0u;
      const bool set_flags = ((insn >> 29) & 1u) != 0u;
      const uint32_t sh = (insn >> 22) & 1u;
      const uint64_t imm = static_cast<uint64_t>((insn >> 10) & 0xFFFu) << (sh ? 12u : 0u);
      const uint32_t rn = (insn >> 5) & 31u;
      const uint32_t rd = insn & 31u;
      const uint64_t m = is64 ? ~0ULL : 0xFFFFFFFFULL;
      const AbsVal a = (rn == 31u) ? AbsVal::unknown() : get_reg(rn, is64);
      AbsVal res = AbsVal::unknown();
      if (a.is_const(is64)) {
        const uint64_t av = a.const_val(is64);
        res = AbsVal::constant(is_sub ? (av - imm) : (av + imm), is64);
        if (set_flags) flags_known = HEX_ARM64_FLAG_N | HEX_ARM64_FLAG_Z | HEX_ARM64_FLAG_C | HEX_ARM64_FLAG_V;
      } else {
        if (is64 && a.base_reg >= 0) {
          res.base_reg = a.base_reg;
          res.offset = is_sub ? (a.offset - imm) : (a.offset + imm);
        }
        if (set_flags) {
          flags_known = 0u;
          if (is_sub && (((a.one & (~imm) & m) != 0ULL) || ((a.zero & imm & m) != 0ULL))) {
            flags_known = HEX_ARM64_FLAG_Z;  // Proven a != imm => Z=0
          }
        }
      }
      if (!(rd == 31u && !set_flags)) {
        set_reg(rd, res, is64);
      }
      pc = next_pc;
      continue;
    }
    // ADD / ADDS / SUB / SUBS shifted register
    if ((insn & 0x1F200000u) == 0x0B000000u) {
      const bool is64 = ((insn >> 31) & 1u) != 0u;
      const bool is_sub = ((insn >> 30) & 1u) != 0u;
      const bool set_flags = ((insn >> 29) & 1u) != 0u;
      const uint32_t shift_type = (insn >> 22) & 3u;
      const uint32_t imm6 = (insn >> 10) & 63u;
      if (shift_type == 3u || (!is64 && imm6 >= 32u)) return false;
      const uint32_t rm = (insn >> 16) & 31u;
      const uint32_t rn = (insn >> 5) & 31u;
      const uint32_t rd = insn & 31u;
      const uint64_t m = is64 ? ~0ULL : 0xFFFFFFFFULL;
      const AbsVal a = get_reg(rn, is64);
      const AbsVal b = abs_shift(get_reg(rm, is64), shift_type, imm6, is64);
      AbsVal res = AbsVal::unknown();
      if (a.is_const(is64) && b.is_const(is64)) {
        const uint64_t av = a.const_val(is64);
        const uint64_t bv = b.const_val(is64);
        res = AbsVal::constant(is_sub ? (av - bv) : (av + bv), is64);
        if (set_flags) flags_known = HEX_ARM64_FLAG_N | HEX_ARM64_FLAG_Z | HEX_ARM64_FLAG_C | HEX_ARM64_FLAG_V;
      } else if (is_sub && imm6 == 0u && a.base_reg >= 0 && a.base_reg == b.base_reg && is64) {
        const uint64_t diff = a.offset - b.offset;
        res = AbsVal::constant(diff, true);
        if (set_flags) {
          if (diff == 0ULL) {
            flags_known = HEX_ARM64_FLAG_N | HEX_ARM64_FLAG_Z | HEX_ARM64_FLAG_C | HEX_ARM64_FLAG_V;
          } else {
            flags_known = HEX_ARM64_FLAG_Z;  // Proven diff != 0 => Z=0
          }
        }
      } else if (is_sub && imm6 == 0u && rn == rm) {
        res = AbsVal::constant(0ULL, is64);
        if (set_flags) flags_known = HEX_ARM64_FLAG_N | HEX_ARM64_FLAG_Z | HEX_ARM64_FLAG_C | HEX_ARM64_FLAG_V;
      } else if (set_flags) {
        flags_known = 0u;
        if (is_sub && (((a.one & b.zero & m) != 0ULL) || ((a.zero & b.one & m) != 0ULL))) {
          flags_known = HEX_ARM64_FLAG_Z;
        }
      }
      set_reg(rd, res, is64);
      pc = next_pc;
      continue;
    }
    // Logical shifted register
    if ((insn & 0x1F000000u) == 0x0A000000u) {
      const bool is64 = ((insn >> 31) & 1u) != 0u;
      const uint32_t opc = (insn >> 29) & 3u;
      const uint32_t shift_type = (insn >> 22) & 3u;
      const bool invert = ((insn >> 21) & 1u) != 0u;
      const uint32_t imm6 = (insn >> 10) & 63u;
      if (!is64 && imm6 >= 32u) return false;
      const uint32_t rm = (insn >> 16) & 31u;
      const uint32_t rn = (insn >> 5) & 31u;
      const uint32_t rd = insn & 31u;
      const uint64_t m = is64 ? ~0ULL : 0xFFFFFFFFULL;
      const AbsVal a = get_reg(rn, is64);
      AbsVal b = abs_shift(get_reg(rm, is64), shift_type, imm6, is64);
      if (invert) {
        const uint64_t z = b.zero;
        b.zero = b.one;
        b.one = z;
        b = abs_mask_width(b, is64);
      }
      AbsVal res;
      if (opc == 0u || opc == 3u) {  // AND / ANDS
        res.zero = (a.zero | b.zero) & m;
        res.one = (a.one & b.one) & m;
      } else if (opc == 1u) {  // ORR
        res.one = (a.one | b.one) & m;
        res.zero = (a.zero & b.zero) & m;
      } else {  // EOR
        if (!invert && imm6 == 0u && rn == rm) {
          res = AbsVal::constant(0ULL, is64);
        } else {
          res.zero = ((a.zero & b.zero) | (a.one & b.one)) & m;
          res.one = ((a.zero & b.one) | (a.one & b.zero)) & m;
        }
      }
      res = abs_mask_width(res, is64);
      if (opc == 3u) {
        flags_known = HEX_ARM64_FLAG_C | HEX_ARM64_FLAG_V;
        const uint32_t sb = is64 ? 63u : 31u;
        if ((((res.zero | res.one) >> sb) & 1ULL) != 0ULL) flags_known |= HEX_ARM64_FLAG_N;
        if (((res.zero & m) == m) || ((res.one & m) != 0ULL)) flags_known |= HEX_ARM64_FLAG_Z;
      }
      set_reg(rd, res, is64);
      pc = next_pc;
      continue;
    }
    // Logical immediate
    if ((insn & 0x1F800000u) == 0x12000000u) {
      const bool is64 = ((insn >> 31) & 1u) != 0u;
      const uint32_t opc = (insn >> 29) & 3u;
      uint64_t imm = 0ULL;
      if (!decode_bitmask_imm(is64, (insn >> 22) & 1u, (insn >> 16) & 63u, (insn >> 10) & 63u, imm)) {
        return false;
      }
      const uint32_t rn = (insn >> 5) & 31u;
      const uint32_t rd = insn & 31u;
      const uint64_t m = is64 ? ~0ULL : 0xFFFFFFFFULL;
      const AbsVal a = get_reg(rn, is64);
      const AbsVal b = AbsVal::constant(imm, is64);
      AbsVal res;
      if (opc == 0u || opc == 3u) {
        res.zero = (a.zero | b.zero) & m;
        res.one = (a.one & b.one) & m;
      } else if (opc == 1u) {
        res.one = (a.one | b.one) & m;
        res.zero = (a.zero & b.zero) & m;
      } else {
        res.zero = ((a.zero & b.zero) | (a.one & b.one)) & m;
        res.one = ((a.zero & b.one) | (a.one & b.zero)) & m;
      }
      res = abs_mask_width(res, is64);
      if (opc == 3u) {
        flags_known = HEX_ARM64_FLAG_C | HEX_ARM64_FLAG_V;
        const uint32_t sb = is64 ? 63u : 31u;
        if ((((res.zero | res.one) >> sb) & 1ULL) != 0ULL) flags_known |= HEX_ARM64_FLAG_N;
        if (((res.zero & m) == m) || ((res.one & m) != 0ULL)) flags_known |= HEX_ARM64_FLAG_Z;
      }
      if (!(rd == 31u && opc != 3u)) {
        set_reg(rd, res, is64);
      }
      pc = next_pc;
      continue;
    }
    // MADD / MSUB (including MUL = MADD with Ra=31)
    if ((insn & 0x7FE00000u) == 0x1B000000u) {
      const bool is64 = ((insn >> 31) & 1u) != 0u;
      const bool is_sub = ((insn >> 15) & 1u) != 0u;
      const uint32_t rm = (insn >> 16) & 31u;
      const uint32_t ra = (insn >> 10) & 31u;
      const uint32_t rn = (insn >> 5) & 31u;
      const uint32_t rd = insn & 31u;
      const AbsVal a = get_reg(rn, is64);
      const AbsVal b = get_reg(rm, is64);
      const AbsVal acc = get_reg(ra, is64);
      AbsVal res = AbsVal::unknown();
      if (a.is_const(is64) && b.is_const(is64) && acc.is_const(is64)) {
        const uint64_t av = a.const_val(is64);
        const uint64_t bv = b.const_val(is64);
        const uint64_t cv = acc.const_val(is64);
        res = AbsVal::constant(is_sub ? (cv - av * bv) : (cv + av * bv), is64);
      } else if (!is_sub && ra == 31u) {
        // Product parity: consecutive/opposite-parity integers x*(x+odd) are always even!
        if (a.base_reg >= 0 && a.base_reg == b.base_reg && (((a.offset ^ b.offset) & 1ULL) == 1ULL)) {
          res.zero |= 1ULL;
        }
        if (((a.zero | b.zero) & 1ULL) != 0ULL) {
          res.zero |= 1ULL;
        } else if (((a.one & b.one) & 1ULL) != 0ULL) {
          res.one |= 1ULL;
        }
      }
      set_reg(rd, res, is64);
      pc = next_pc;
      continue;
    }
    // LDR Literal
    if ((insn & 0x3F000000u) == 0x18000000u) {
      const uint32_t opc = (insn >> 30) & 3u;
      const int64_t delta = static_cast<int64_t>(static_cast<uint64_t>(sign_extend((insn >> 5) & 0x7FFFFu, 19u)) << 2);
      const uint64_t addr = pc + static_cast<uint64_t>(delta);
      const uint32_t rt = insn & 31u;
      const uint32_t width = (opc == 1u) ? 8u : 4u;
      if (opc <= 2u && addr >= code_va && (addr - code_va) <= static_cast<uint64_t>(code_len) &&
          (static_cast<uint64_t>(code_len) - (addr - code_va)) >= width) {
        uint64_t v = read_le_bytes(code_ptr + static_cast<uint32_t>(addr - code_va), width);
        if (opc == 2u) v = static_cast<uint64_t>(sign_extend(v, 32u));
        set_reg(rt, AbsVal::constant(v, opc != 0u), opc != 0u);
        pc = next_pc;
        continue;
      }
      return false;
    }

    // Any other instruction (branches, memory ops, etc.): conservatively abort proof.
    return false;
  }

  return false;
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_deobf_eval_opaque_branch")
HexStatus hex_deobf_eval_opaque_branch(
    const uint8_t* code_ptr, uint32_t code_len,
    uint64_t code_va, uint64_t entry_va, uint64_t branch_va,
    uint32_t step_limit, HexOpaqueBranchResult* out_result) {
  if (code_ptr == nullptr || out_result == nullptr || code_len < 4u || step_limit == 0u) {
    return HEX_ERR_INVALID_ARG;
  }

  out_result->outcome = HEX_OPAQUE_UNKNOWN;
  out_result->samples_tested = 0u;
  out_result->taken_count = 0u;
  out_result->fault_code = HEX_ARM64_FAULT_NONE;
  out_result->branch_va = branch_va;
  out_result->taken_target = 0ULL;
  out_result->fallthrough_va = branch_va + 4ULL;
  out_result->resolved_target = 0ULL;

  if ((branch_va & 3ULL) != 0ULL || branch_va < code_va || code_len < 4u ||
      (branch_va - code_va) > static_cast<uint64_t>(code_len - 4u)) {
    out_result->fault_code = HEX_ARM64_FAULT_PC_OOB;
    return HEX_ERR_INVALID_ARG;
  }

  const uint32_t branch_insn =
      read_u32_le(code_ptr + static_cast<uint32_t>(branch_va - code_va));
  uint64_t taken_target = 0ULL;
  if (!decode_cond_branch_target(branch_insn, branch_va, taken_target)) {
    out_result->fault_code = HEX_ARM64_FAULT_UNSUPPORTED_INSN;
    return HEX_ERR_UNSUPPORTED;
  }
  out_result->taken_target = taken_target;

  // Deterministic input sample suite across ALL 8 argument registers x0..x7:
  // 8 boundary-value permutations + 8 SplitMix64 vectors + adversarial immediate seeds.
  static constexpr uint32_t kBaseSamples = 16u;
  static constexpr uint64_t kSeedValues[8] = {
      0ULL,
      1ULL,
      2ULL,
      5ULL,
      7ULL,
      42ULL,
      0x7FFFFFFFULL,
      0xFFFFFFFFFFFFFFFFULL,
  };

  SeedBag adv_seeds;
  extract_adversarial_seeds(code_ptr, code_len, code_va, entry_va, branch_va, adv_seeds);
  const uint32_t total_samples = kBaseSamples + adv_seeds.count;

  uint64_t rng = 0x517CC1B727220A95ULL;
  uint32_t reached = 0u;
  uint32_t taken = 0u;
  uint32_t last_fault = HEX_ARM64_FAULT_NONE;

  HexArm64EmuState emu{};
  struct EmuReleaseGuard {
    const HexArm64EmuState* s;
    ~EmuReleaseGuard() { (void)hex_arm64_emu_release(s); }
  } emu_guard{&emu};
  for (uint32_t s = 0u; s < total_samples; ++s) {
    const HexStatus init_st = hex_arm64_emu_init(&emu, entry_va, code_va, code_len, step_limit);
    if (init_st != HEX_OK) {
      return init_st;
    }
    if (s < 8u) {
      for (uint32_t r = 0u; r < 8u; ++r) {
        emu.x[r] = kSeedValues[(s + r) & 7u];
      }
    } else if (s < kBaseSamples) {
      for (uint32_t r = 0u; r < 8u; ++r) {
        emu.x[r] = splitmix64_next(rng);
      }
    } else {
      const uint64_t adv = adv_seeds.vals[s - kBaseSamples];
      for (uint32_t r = 0u; r < 8u; ++r) {
        emu.x[r] = adv;
      }
    }
    hex_arm64_emu_mark_gpr_init(&emu, 0xFFu);

    bool hit_branch = false;
    while (emu.halted == 0u) {
      if (emu.pc == branch_va) {
        hit_branch = true;
        break;
      }
      const HexStatus st = hex_arm64_emu_step(&emu, code_ptr, code_len);
      if (st != HEX_OK) {
        last_fault = emu.fault_code;
        break;
      }
    }

    if (!hit_branch) {
      if (last_fault == HEX_ARM64_FAULT_NONE) {
        last_fault = emu.fault_code;
      }
      continue;
    }

    const HexStatus bst = hex_arm64_emu_step(&emu, code_ptr, code_len);
    if (bst != HEX_OK) {
      last_fault = emu.fault_code;
      continue;
    }

    ++reached;
    if (emu.pc == taken_target && taken_target != branch_va + 4ULL) {
      ++taken;
    } else if (emu.pc != branch_va + 4ULL) {
      ++taken;
    }
  }

  out_result->samples_tested = reached;
  out_result->taken_count = taken;
  out_result->fault_code = last_fault;

  if (reached == total_samples && (taken == total_samples || taken == 0u)) {
    // Soundness gate: concrete sampling alone cannot prove an opaque predicate
    // on unconstrained inputs; require static tautology/known-bits proof too.
    if (prove_opaque_branch(code_ptr, code_len, code_va, entry_va, branch_va, step_limit)) {
      if (taken == total_samples) {
        out_result->outcome = HEX_OPAQUE_ALWAYS_TAKEN;
        out_result->resolved_target = taken_target;
      } else {
        out_result->outcome = HEX_OPAQUE_NEVER_TAKEN;
        out_result->resolved_target = branch_va + 4ULL;
      }
    } else {
      out_result->outcome = HEX_OPAQUE_UNKNOWN;
      out_result->resolved_target = 0ULL;
    }
  }

  return HEX_OK;
}

HEX_WASM_EXPORT("hex_deobf_resolve_indirect_target")
HexStatus hex_deobf_resolve_indirect_target(
    const uint8_t* code_ptr, uint32_t code_len,
    uint64_t code_va, uint64_t entry_va, uint64_t init_x0,
    uint32_t step_limit, HexIndirectTargetResult* out_result) {
  if (code_ptr == nullptr || out_result == nullptr || code_len < 4u || step_limit == 0u) {
    return HEX_ERR_INVALID_ARG;
  }

  out_result->resolved = 0u;
  out_result->fault_code = HEX_ARM64_FAULT_NONE;
  out_result->steps_used = 0u;
  out_result->reg_index = 0u;
  out_result->branch_va = 0ULL;
  out_result->target_va = 0ULL;

  HexArm64EmuState emu{};
  struct EmuReleaseGuard {
    const HexArm64EmuState* s;
    ~EmuReleaseGuard() { (void)hex_arm64_emu_release(s); }
  } emu_guard{&emu};
  const HexStatus init_st = hex_arm64_emu_init(&emu, entry_va, code_va, code_len, step_limit);
  if (init_st != HEX_OK) {
    return init_st;
  }
  emu.x[0] = init_x0;
  hex_arm64_emu_mark_gpr_init(&emu, 1u << 0);

  // Track initialized/written GPRs: x0 is explicitly initialized via init_x0.
  uint32_t written_regs = (1u << 0);

  while (emu.halted == 0u) {
    if (emu.pc == HEX_ARM64_EMU_SENTINEL_LR) {
      out_result->fault_code = HEX_ARM64_FAULT_HALTED_RET;
      out_result->steps_used = emu.step_count;
      return HEX_OK;
    }
    // Enforce step_limit BEFORE decoding/executing the next instruction.
    if (emu.step_count >= step_limit) {
      out_result->fault_code = HEX_ARM64_FAULT_STEP_LIMIT;
      out_result->steps_used = emu.step_count;
      return HEX_OK;
    }
    if ((emu.pc & 3ULL) != 0ULL || emu.pc < code_va || code_len < 4u ||
        (emu.pc - code_va) > static_cast<uint64_t>(code_len - 4u)) {
      out_result->fault_code = HEX_ARM64_FAULT_PC_OOB;
      out_result->steps_used = emu.step_count;
      return HEX_OK;
    }

    const uint32_t insn = read_u32_le(code_ptr + static_cast<uint32_t>(emu.pc - code_va));
    uint32_t rn = 0u;
    if (is_indirect_branch(insn, rn)) {
      // Fail-close on XZR (rn==31), uninitialized target register, or null target (0ULL).
      const bool reg_init = (rn < 31u) && (((written_regs >> rn) & 1u) != 0u);
      const uint64_t target = reg_init ? emu.x[rn] : 0ULL;
      out_result->reg_index = rn;
      out_result->branch_va = emu.pc;
      out_result->steps_used = emu.step_count + 1u;
      if (!reg_init || target == 0ULL) {
        out_result->resolved = 0u;
        out_result->fault_code = HEX_ARM64_FAULT_NONE;
        out_result->target_va = 0ULL;
        return HEX_OK;
      }
      out_result->resolved = 1u;
      out_result->fault_code = HEX_ARM64_FAULT_NONE;
      out_result->target_va = target;
      return HEX_OK;
    }

    const HexStatus st = hex_arm64_emu_step(&emu, code_ptr, code_len);
    if (st != HEX_OK) {
      out_result->fault_code = emu.fault_code;
      out_result->steps_used = emu.step_count;
      return HEX_OK;
    }
    propagate_written_regs(insn, written_regs);
  }

  out_result->fault_code = emu.fault_code;
  out_result->steps_used = emu.step_count;
  return HEX_OK;
}

}  // extern "C"
