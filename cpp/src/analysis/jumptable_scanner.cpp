#include "hex_abi.hpp"
#include "arm64_insn_bits.hpp"

namespace {

constexpr uint32_t kRecordBytes = 24u;
constexpr uint32_t kMaxLookbackInsns = 24u;
constexpr uint32_t kMaxCmpLookbackInsns = 4u;
constexpr uint32_t kNoCmpOff = 0xFFFFFFFFu;
constexpr uint8_t kUnknownReg = 0xFFu;

constexpr uint8_t kFlagHasBounds = 1u;
constexpr uint8_t kFlagRelativeAdd = 2u;
constexpr uint8_t kFlagHasTableVa = 4u;

inline void write_u32_le(uint8_t* out, uint32_t off, uint32_t val) {
  out[off] = static_cast<uint8_t>(val & 0xFFu);
  out[off + 1u] = static_cast<uint8_t>((val >> 8) & 0xFFu);
  out[off + 2u] = static_cast<uint8_t>((val >> 16) & 0xFFu);
  out[off + 3u] = static_cast<uint8_t>((val >> 24) & 0xFFu);
}

inline uint8_t extract_add_shift(uint32_t w) {
  // ADD shifted register: bits[23:22] == 00 (LSL), imm6 in bits[15:10]
  if ((w & 0x1F200000u) == 0x0B000000u && ((w >> 22) & 3u) == 0u) {
    return static_cast<uint8_t>((w >> 10) & 0x3Fu);
  }
  // ADD extended register: imm3 in bits[12:10]
  if ((w & 0x1FE00000u) == 0x0B200000u) {
    return static_cast<uint8_t>((w >> 10) & 0x7u);
  }
  return 0u;
}

inline bool sets_nzcv_flags(uint32_t w) {
  // ADDS/SUBS imm (CMP/CMN imm)
  if ((w & 0x3F800000u) == 0x31000000u) return true;
  // ADDS/SUBS shifted/extended reg (CMP/CMN reg)
  if ((w & 0x3F000000u) == 0x2B000000u) return true;
  // ANDS imm/reg (TST)
  if ((w & 0x7F800000u) == 0x72000000u || (w & 0x7F000000u) == 0x6A000000u) return true;
  // ADCS/SBCS
  if ((w & 0x3FE0FC00u) == 0x3A000000u) return true;
  // CCMP/CCMN
  if ((w & 0x3FE00000u) == 0x3A400000u) return true;
  // FCMP/FCMPE
  if ((w & 0xFF20FC07u) == 0x1E202000u) return true;
  return false;
}

inline bool is_index_copy_or_extend(uint32_t w, uint8_t target_reg, uint8_t& out_src_reg) {
  // MOV reg alias: ORR Xd/Wd, XZR/WZR, Xm/Wm (shift=0, imm6=0)
  if ((w & 0x7FE0FFE0u) == 0x2A0003E0u && static_cast<uint8_t>(w & 31u) == target_reg) {
    out_src_reg = static_cast<uint8_t>((w >> 16) & 31u);
    return out_src_reg < 31u;
  }
  // UBFM / SBFM (UXTB/UXTH/UXTW/SXTB/SXTH/SXTW/LSL/LSR/ASR imm)
  if ((w & 0x1F800000u) == 0x13000000u && static_cast<uint8_t>(w & 31u) == target_reg) {
    out_src_reg = static_cast<uint8_t>((w >> 5) & 31u);
    return out_src_reg < 31u;
  }
  return false;
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_scan_arm64_jumptables")
uint32_t hex_scan_arm64_jumptables(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint32_t text_va_lo,
    uint32_t text_va_hi,
    uint8_t* out_ptr,
    uint32_t max_out) {
  if (!code_ptr || !out_ptr || code_len < 4u || max_out == 0u) {
    return 0u;
  }

  const uint64_t text_va = static_cast<uint64_t>(text_va_lo) |
                           (static_cast<uint64_t>(text_va_hi) << 32);
  const uint32_t limit = code_len & ~3u;
  uint32_t count = 0u;

  for (uint32_t off = 0u; off < limit && count < max_out; off += 4u) {
    const uint32_t w = hex::arm64::read_u32_le(code_ptr, off);
    uint8_t target = 0u;
    if (!hex::arm64::is_br_reg(w, target) || target == 30u) {
      continue;
    }

    const uint8_t cur_reg = target;
    bool cur_clobbered = false;
    bool has_rel_add = false;
    uint8_t add_rn = kUnknownReg;
    uint8_t add_rm = kUnknownReg;
    uint8_t add_shift = 0u;

    bool has_base_pending_add = false;
    uint32_t base_pending_add_imm = 0u;
    uint8_t base_adrp_reg = kUnknownReg;
    bool has_base_va = false;
    uint64_t base_va = 0ULL;

    bool has_load = false;
    uint8_t table_reg = kUnknownReg;
    uint8_t index_reg = kUnknownReg;
    bool index_clobbered = false;
    uint8_t elem_width = 0u;

    bool has_pending_add = false;
    uint32_t pending_add_imm = 0u;
    uint8_t table_adrp_reg = kUnknownReg;
    bool has_table_va = false;
    uint64_t table_va = 0ULL;

    bool has_bounds = false;
    uint32_t cmp_off = kNoCmpOff;
    uint32_t entry_count = 0u;

    uint8_t flags = 0u;

    for (uint32_t step = 1u; step <= kMaxLookbackInsns; ++step) {
      const uint32_t delta_bytes = step * 4u;
      if (off < delta_bytes) break;
      const uint32_t insn_off = off - delta_bytes;
      const uint32_t iw = hex::arm64::read_u32_le(code_ptr, insn_off);
      if (hex::arm64::is_call_or_ret(iw)) break;

      // 1. Relative jump-table target add: add Xcur, Xrn, Xrm [, lsl/ext #shift]
      if (!has_load && !has_rel_add && !cur_clobbered) {
        bool is_sub = false;
        bool is_float = false;
        bool has_rm = false;
        uint8_t rd = 0u;
        uint8_t rn = 0u;
        uint8_t rm = 0u;
        if (hex::arm64::is_arith_add_sub(iw, is_sub, is_float, rd, rn, rm, has_rm)) {
          if (!is_sub && !is_float && has_rm && rd == cur_reg) {
            has_rel_add = true;
            add_rn = rn;
            add_rm = rm;
            add_shift = extract_add_shift(iw);
            flags |= kFlagRelativeAdd;
            continue;
          }
        }
      }

      // 2. Indexed table load: ldr/ldrsw/ldrh/ldrb Rt, [Rn, Rm, ...]
      if (!has_load && !cur_clobbered) {
        uint8_t rt = 0u;
        uint8_t rn = 0u;
        uint8_t rm = 0u;
        uint8_t width = 0u;
        if (hex::arm64::is_reg_offset_load(iw, rt, rn, rm, width)) {
          const bool rt_match = (!has_rel_add && rt == cur_reg) ||
                                (has_rel_add && ((add_rn != kUnknownReg && rt == add_rn) ||
                                                 (add_rm != kUnknownReg && rt == add_rm)));
          if (rt_match) {
            has_load = true;
            table_reg = rn;
            index_reg = rm;
            elem_width = width;
            table_adrp_reg = table_reg;
            if (has_rel_add) {
              if (rt == add_rn) add_rn = kUnknownReg;
              if (rt == add_rm) add_rm = kUnknownReg;
            }
            continue;
          }
        }
      }

      // 2b. Table base VA resolution first (handles shared-base PIC jump tables where
      //     table_reg == add_rn/add_rm without letting base_va steal the adrp/adr).
      if (has_load && !has_table_va && table_adrp_reg != kUnknownReg) {
        if (!has_pending_add) {
          uint8_t rd = 0u;
          uint8_t rn = 0u;
          uint32_t imm = 0u;
          if (hex::arm64::is_add_imm(iw, rd, rn, imm) && rd == table_reg) {
            has_pending_add = true;
            pending_add_imm = imm;
            table_adrp_reg = rn;
            continue;
          }
        }

        uint8_t rd2 = 0u;
        int64_t page_delta = 0;
        if (hex::arm64::is_adrp(iw, rd2, page_delta) && rd2 == table_adrp_reg) {
          const uint64_t pc = text_va + static_cast<uint64_t>(insn_off);
          const uint64_t add_off = has_pending_add ? static_cast<uint64_t>(pending_add_imm) : 0ULL;
          table_va = (pc & ~0xFFFULL) + static_cast<uint64_t>(page_delta) + add_off;
          has_table_va = true;
          flags |= kFlagHasTableVa;
          if (has_rel_add && !has_base_va && (table_reg == add_rn || table_reg == add_rm)) {
            base_va = table_va;
            has_base_va = true;
            if (table_reg == add_rn) add_rn = kUnknownReg;
            if (table_reg == add_rm) add_rm = kUnknownReg;
          }
          continue;
        }

        int64_t adr_delta = 0;
        if (hex::arm64::is_adr(iw, rd2, adr_delta) && rd2 == table_adrp_reg) {
          const uint64_t pc = text_va + static_cast<uint64_t>(insn_off);
          const uint64_t add_off = has_pending_add ? static_cast<uint64_t>(pending_add_imm) : 0ULL;
          table_va = pc + static_cast<uint64_t>(adr_delta) + add_off;
          has_table_va = true;
          flags |= kFlagHasTableVa;
          if (has_rel_add && !has_base_va && (table_reg == add_rn || table_reg == add_rm)) {
            base_va = table_va;
            has_base_va = true;
            if (table_reg == add_rn) add_rn = kUnknownReg;
            if (table_reg == add_rm) add_rm = kUnknownReg;
          }
          continue;
        }
      }

      // 3. Relative base VA resolution for add_rn / add_rm (computed jump table or distinct PIC base)
      if (has_rel_add && !has_base_va) {
        const uint8_t cand_base_reg = (base_adrp_reg != kUnknownReg) ? base_adrp_reg : kUnknownReg;
        uint8_t rd_b = 0u;
        uint8_t rn_b = 0u;
        uint32_t imm_b = 0u;
        if (!has_base_pending_add && hex::arm64::is_add_imm(iw, rd_b, rn_b, imm_b)) {
          const bool match_add = (!has_load && ((add_rn != kUnknownReg && rd_b == add_rn) ||
                                                (add_rm != kUnknownReg && rd_b == add_rm)));
          if (match_add) {
            has_base_pending_add = true;
            base_pending_add_imm = imm_b;
            base_adrp_reg = rn_b;
            if (rd_b == add_rn) add_rn = kUnknownReg;
            if (rd_b == add_rm) add_rm = kUnknownReg;
            continue;
          }
        }

        int64_t delta_b = 0;
        if (hex::arm64::is_adrp(iw, rd_b, delta_b)) {
          const bool match_b = (cand_base_reg != kUnknownReg && rd_b == cand_base_reg) ||
                               (!has_base_pending_add &&
                                ((add_rn != kUnknownReg && rd_b == add_rn) ||
                                 (add_rm != kUnknownReg && rd_b == add_rm)));
          if (match_b) {
            const uint64_t pc = text_va + static_cast<uint64_t>(insn_off);
            const uint64_t add_off = has_base_pending_add ? static_cast<uint64_t>(base_pending_add_imm) : 0ULL;
            base_va = (pc & ~0xFFFULL) + static_cast<uint64_t>(delta_b) + add_off;
            has_base_va = true;
            if (rd_b == add_rn) add_rn = kUnknownReg;
            if (rd_b == add_rm) add_rm = kUnknownReg;
            base_adrp_reg = kUnknownReg;
            continue;
          }
        }

        if (hex::arm64::is_adr(iw, rd_b, delta_b)) {
          const bool match_b = (cand_base_reg != kUnknownReg && rd_b == cand_base_reg) ||
                               (!has_base_pending_add &&
                                ((add_rn != kUnknownReg && rd_b == add_rn) ||
                                 (add_rm != kUnknownReg && rd_b == add_rm)));
          if (match_b) {
            const uint64_t pc = text_va + static_cast<uint64_t>(insn_off);
            const uint64_t add_off = has_base_pending_add ? static_cast<uint64_t>(base_pending_add_imm) : 0ULL;
            base_va = pc + static_cast<uint64_t>(delta_b) + add_off;
            has_base_va = true;
            if (rd_b == add_rn) add_rn = kUnknownReg;
            if (rd_b == add_rm) add_rm = kUnknownReg;
            base_adrp_reg = kUnknownReg;
            continue;
          }
        }
      }

      // 4. Bounds check: cmp X/Windex, #imm followed within 1..4 insns by b.hi / b.hs
      if (!has_bounds && !index_clobbered) {
        bool is_hi = false;
        if (hex::arm64::is_b_hi_hs(iw, is_hi)) {
          const uint8_t expected_idx =
              (index_reg != kUnknownReg) ? index_reg
              : (has_rel_add && has_base_va) ? ((add_rm != kUnknownReg) ? add_rm : add_rn)
                                             : kUnknownReg;
          for (uint32_t k = 1u; k <= kMaxCmpLookbackInsns; ++k) {
            const uint32_t cmp_delta = k * 4u;
            if (insn_off < cmp_delta) break;
            const uint32_t cmp_insn_off = insn_off - cmp_delta;
            const uint32_t cw = hex::arm64::read_u32_le(code_ptr, cmp_insn_off);
            if (hex::arm64::is_call_or_ret(cw)) break;
            uint8_t cmp_rn = 0u;
            uint32_t imm = 0u;
            if (hex::arm64::is_cmp_imm(cw, cmp_rn, imm)) {
              if (expected_idx == kUnknownReg || cmp_rn == expected_idx) {
                const uint32_t ec = is_hi ? (imm + 1u) : imm;
                if (ec >= 2u && ec <= 4097u) {
                  has_bounds = true;
                  cmp_off = cmp_insn_off;
                  entry_count = ec;
                  if (index_reg == kUnknownReg) {
                    index_reg = cmp_rn;
                  }
                  flags |= kFlagHasBounds;
                }
              }
              break;
            }
            if (sets_nzcv_flags(cw)) break;
          }
          continue;
        }
      }

      // 5. Clobber tracking for active lookback registers
      const hex::arm64::RegUsage ru = hex::arm64::decode_reg_usage(iw);
      const uint32_t gw = ru.gp_write;
      if (gw != 0u) {
        if (!has_load && !has_rel_add && cur_reg < 31u && ((gw >> cur_reg) & 1u) != 0u) {
          cur_clobbered = true;
          break;
        }
        if (has_rel_add && !has_load) {
          if (add_rn < 31u && ((gw >> add_rn) & 1u) != 0u) {
            uint8_t src_r = 0u;
            if (is_index_copy_or_extend(iw, add_rn, src_r)) {
              add_rn = src_r;
            } else {
              add_rn = kUnknownReg;
            }
          }
          if (add_rm < 31u && ((gw >> add_rm) & 1u) != 0u) {
            uint8_t src_r = 0u;
            if (is_index_copy_or_extend(iw, add_rm, src_r)) {
              add_rm = src_r;
            } else {
              add_rm = kUnknownReg;
            }
          }
          if (base_adrp_reg < 31u && ((gw >> base_adrp_reg) & 1u) != 0u) {
            base_adrp_reg = kUnknownReg;
          }
        }
        if (has_load && !has_table_va && table_adrp_reg < 31u &&
            ((gw >> table_adrp_reg) & 1u) != 0u) {
          table_adrp_reg = kUnknownReg;
        }
        if (has_load && !has_bounds && index_reg < 31u &&
            ((gw >> index_reg) & 1u) != 0u) {
          uint8_t src_r = 0u;
          if (is_index_copy_or_extend(iw, index_reg, src_r)) {
            index_reg = src_r;
          } else {
            index_clobbered = true;
          }
        }
      }
    }

    // Fallback for computed jump tables (adr/adrp base + shifted add + br without memory load)
    if (!has_load && has_rel_add && has_base_va) {
      table_va = base_va;
      has_table_va = true;
      flags |= kFlagHasTableVa;
      if (elem_width == 0u && add_shift > 0u && add_shift <= 4u) {
        elem_width = static_cast<uint8_t>(1u << add_shift);
      }
      if (index_reg == kUnknownReg) {
        if (add_rm != kUnknownReg) index_reg = add_rm;
        else if (add_rn != kUnknownReg) index_reg = add_rn;
      }
    }

    // 6. Require table/load evidence (never emit false positives when ONLY has_bounds is true)
    if (!has_load && !has_table_va) {
      continue;
    }

    const uint32_t rec_off = count * kRecordBytes;
    write_u32_le(out_ptr, rec_off + 0u, off);
    write_u32_le(out_ptr, rec_off + 4u, has_bounds ? cmp_off : kNoCmpOff);
    write_u32_le(out_ptr, rec_off + 8u, has_bounds ? entry_count : 0u);
    write_u32_le(out_ptr, rec_off + 12u, has_table_va ? static_cast<uint32_t>(table_va & 0xFFFFFFFFULL) : 0u);
    write_u32_le(out_ptr, rec_off + 16u, has_table_va ? static_cast<uint32_t>(table_va >> 32) : 0u);
    out_ptr[rec_off + 20u] = elem_width;
    out_ptr[rec_off + 21u] = index_reg;
    out_ptr[rec_off + 22u] = target;
    out_ptr[rec_off + 23u] = flags;
    count++;
  }

  return count;
}

}  // extern "C"
