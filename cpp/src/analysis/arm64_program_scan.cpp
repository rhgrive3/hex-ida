#include "hex_abi.hpp"
#include "arm64_insn_bits.hpp"
#include "targets/arm64_decode.hpp"
#include "arm64_value_scan.hpp"

#include <stddef.h>
#include <stdint.h>

namespace {

// Maximum supported words per ProgramScan session in the static BSS bitset:
// 16,777,216 words = 64 MiB of ARM64 code, using 2 MiB of zero-initialized BSS
// (0 bytes in hex_engine.wasm file size; far smaller than JS Set<BigInt>).
constexpr uint32_t MAX_BRANCH_BITSET_WORDS = 524288u;  // 524288 * 32 = 16,777,216 bits
constexpr uint32_t MAX_SCAN_WORDS = MAX_BRANCH_BITSET_WORDS * 32u;

constexpr uint32_t kMaxEntryKills = 131072u;
constexpr uint32_t kPairWindow = 0xffffffffu;

uint32_t g_branch_bits[MAX_BRANCH_BITSET_WORDS];
uint32_t g_entry_kill_idx[kMaxEntryKills];
uint32_t g_entry_kill_mask[kMaxEntryKills];

constexpr uint32_t kHistoryWords = 8; // CMP, load and up to six preceding instructions
struct ProgramScanState {
  uint64_t range_start;
  uint64_t range_end;
  uint32_t total_words;
  uint32_t cur_index;
  uint32_t flags;  // bit0: canonical_kinds, bit1: tag_memwrite_refs, bit2: parallel worker projection
  uint32_t valid_mask;
  uint32_t fallback_mask;
  uint32_t materialized_mask; // Only meaningful for a live primary or fallback.
  uint32_t derived_mask;      // First-visit ADD results among live fallbacks.
  uint32_t history[kHistoryWords]; // newest first, from before this chunk
  uint64_t page_of[32];
  uint32_t page_at[32];
  uint64_t fallback_of[32];
  uint64_t fallback_header[32]; // Header PC for each live non-derived fallback.
  uint32_t fallback_at[32];
  uint32_t entry_kill_count;
  uint32_t entry_kill_cursor;
  uint8_t active;
};

ProgramScanState g_scan = {};

// Bitmask of HexArm64Kind values that can have effects when active_page_mask == 0
// (excluding PC-relative ADRP/ADR which is tested directly via word bits).
constexpr uint32_t kZeroMaskInterestingKinds =
    (1u << HEX_ARM64_KIND_CONDBR) |
    (1u << HEX_ARM64_KIND_BRANCH) |
    (1u << HEX_ARM64_KIND_CALL) |
    (1u << HEX_ARM64_KIND_LITERAL);

// Bitmask of HexArm64Kind values that write low register (bits 4..0),
// matching WRITES_LOW_REG in js/worker-legacy.js minus FARITH/FMUL/SIMD (skipped).
constexpr uint32_t kKillLowRegKinds =
    (1u << HEX_ARM64_KIND_OTHER) |
    (1u << HEX_ARM64_KIND_ADRP) |
    (1u << HEX_ARM64_KIND_MOVIMM) |
    (1u << HEX_ARM64_KIND_MOVREG) |
    (1u << HEX_ARM64_KIND_ARITH) |
    (1u << HEX_ARM64_KIND_MUL) |
    (1u << HEX_ARM64_KIND_DIV) |
    (1u << HEX_ARM64_KIND_LOGIC) |
    (1u << HEX_ARM64_KIND_SHIFT) |
    (1u << HEX_ARM64_KIND_FCONV) |
    (1u << HEX_ARM64_KIND_LOAD) |
    (1u << HEX_ARM64_KIND_CSEL) |
    (1u << HEX_ARM64_KIND_ATOMIC) |
    (1u << HEX_ARM64_KIND_LITERAL);

// Caller-saved registers X0-X18 (bits 0..18) and X30 (LR, bit 30).
constexpr uint32_t kCallClobberedMask = ((1u << 19) - 1u) | (1u << 30);

inline bool is_prefetch_literal(uint32_t w) {
  return (w & 0xff000000u) == 0xd8000000u;
}

// REG-LOOP-FIRST-VISIT (test_auto_scan_edges_native): MOV X10,V0.D[1]
// (0x4e183c0a) overwrites X10 before an ADD at YWP 0x100e71aa8.
// UMOV/SMOV have a GP destination even under the SIMD classification.
// Discard provenance conservatively for reserved lane sizes too. Rd=31 is ZR.
inline bool lane_writes_gp(uint32_t w) {
  return (w & 0xbfe0ec00u) == 0x0e002c00u && (w & 31u) != 31u;
}

// REG-LOOP-FIRST-VISIT (test_auto_scan_edges_native): YWP 0x100167084
// LDRB W11,[X10],#1; CBNZ W11,loop can fall through on the first byte.
// Accept only a direct test of a fresh scalar GP load (unsigned immediate
// or post-indexed, without destination/writeback overlap).
inline bool scalar_gp_load(uint32_t w) {
  return (w & 0x3fc00000u) == 0x39400000u ||
      ((w & 0x3fe00c00u) == 0x38400400u && ((w >> 5) & 31u) != (w & 31u));
}

inline bool branches_on_load(uint32_t branch, uint32_t prev) {
  return (branch & 0x7e000000u) == 0x34000000u && (branch & 31u) != 31u &&
      (branch & 31u) == (prev & 31u) && scalar_gp_load(prev);
}

inline uint32_t prior_word(const uint32_t* words, uint32_t i, uint32_t back) {
  return back <= i ? words[i - back] : g_scan.history[back - i - 1];
}

// #10205 (test_auto_scan_edges_native): MOV W11,#256; LDRB W12,[X9];
// CMP W11,W12; B.NE cannot reach the fallthrough. For a narrow zero-
// extending load, check the high bits that must be zero for equality.
// Scan only the local move-wide chain, newest first: MOVK covers one
// halfword, MOVZ/MOVN cover every remaining bit of the compared W value.
inline bool equality_excluded(uint32_t load, uint32_t other, const uint32_t* words, uint32_t i) {
  const uint32_t size = load >> 30;
  if (size >= 2 || ((load & (1u << 24)) == 0 && ((load >> 5) & 31u) == other)) return false;
  uint32_t required_zero = size == 0 ? 0xffffff00u : 0xffff0000u;
  for (uint32_t back = 3; back <= kHistoryWords && required_zero; ++back) {
    const uint32_t w = prior_word(words, i, back);
    if (w == 0xd503201fu) continue; // NOP
    if ((w & 0x1f80001fu) != (0x12800000u | other)) break;
    const uint32_t op = (w >> 29) & 3u, shift = ((w >> 21) & 3u) * 16u;
    if (op == 1 || (shift >= 32 && !(w >> 31))) break;
    const uint32_t bits = shift < 32 ? ((w >> 5) & 0xffffu) << shift : 0u;
    if ((op == 0 ? ~bits : bits) & required_zero) return true;
    if (op != 3) break;
    if (shift < 32) required_zero &= ~(0xffffu << shift);
  }
  return false;
}

// #10205 (test_auto_scan_edges_native): MOV W11,#3; TBNZ W11,#0,skip
// bypasses the ADD. Only retain first-visit arithmetic for a direct test
// of a fresh input: CBZ/CBNZ on a load or BL result (YWP 0x10016679c),
// or LDRB; CMP W11,W12; B.NE (0x100167078). CMP W12,W12 fixes Z.
inline bool tests_fresh_input(uint32_t branch, uint32_t prev, const uint32_t* words, uint32_t i) {
  if ((branch & 0x7e000000u) == 0x34000000u) {
    const bool tests_return = (branch & 31u) == 0u && (prev & 0xfc000000u) == 0x94000000u;
    return tests_return || branches_on_load(branch, prev);
  }
  if ((branch & 0xff00001eu) != 0x54000000u || (prev & 0xffe0fc1fu) != 0x6b00001fu) return false;
  const uint32_t earlier = prior_word(words, i, 2);
  const uint32_t rn = (prev >> 5) & 31u, rm = (prev >> 16) & 31u, rt = earlier & 31u;
  if (rn == rm || rn == 31u || rm == 31u || (rn != rt && rm != rt) || !scalar_gp_load(earlier)) return false;
  return !(branch & 1u) || !equality_excluded(earlier, rn == rt ? rm : rn, words, i);
}

inline bool is_fp_cond_select(uint32_t w) {
  return (w & 0x5f200c00u) == 0x1e200c00u;
}

// Returns true when an instruction classified under kKillLowRegKinds writes
// an FP/SIMD destination register (sN/dN/hN/vN) rather than a GPR (wN/xN).
inline bool writes_fp_dest_reg(uint32_t w, uint8_t kind) {
  if (kind == HEX_ARM64_KIND_CSEL) {
    return is_fp_cond_select(w);
  }
  if (kind == HEX_ARM64_KIND_MOVIMM) {
    // FMOV (immediate): writes sN/dN/hN.
    return (w & 0x5f201c00u) == 0x1e201000u;
  }
  if (kind == HEX_ARM64_KIND_FCONV) {
    // FP 1-source (FMOV dN, dM; FCVT; FRINT*; etc.) and scalar SIMD FCVT write FP/SIMD.
    if ((w & 0x5f207c00u) == 0x1e204000u || (w & 0xdf3ffc00u) == 0x5e21d800u) {
      return true;
    }
    // FP <-> fixed-point (bit21 == 0): opcode 2 (SCVTF) & 3 (UCVTF) write FP; 0/1 write GPR.
    if ((w & 0x5f200000u) == 0x1e000000u) {
      const uint32_t opcode = (w >> 16) & 7u;
      return opcode == 2u || opcode == 3u;
    }
    // FP <-> integer (bit21 == 1): opcode 2 (SCVTF), 3 (UCVTF), 7 (FMOV dN, xN) write FP;
    // opcode 0, 1, 4, 5 (FCVT*S/U) and 6 (FMOV xN, dN / FJCVTZS) write GPR.
    if ((w & 0x5f20fc00u) == 0x1e200000u) {
      const uint32_t opcode = (w >> 16) & 7u;
      return opcode == 2u || opcode == 3u || opcode == 7u;
    }
  }
  return false;
}

inline uint32_t transfer_scale_inline(uint32_t w) {
  const uint32_t size = (w >> 30) & 3u;
  const bool vector = ((w >> 26) & 1u) != 0u;
  const bool opc_high = ((w >> 23) & 1u) != 0u;
  return (vector && opc_high) ? (size + 4u) : size;
}

inline bool single_transfer_size_opc_valid_inline(uint32_t w) {
  const uint32_t size = (w >> 30) & 3u;
  const bool vector = ((w >> 26) & 1u) != 0u;
  const uint32_t opc = (w >> 22) & 3u;
  if (!vector) {
    if (opc == 3u && size >= 2u) return false;
    return true;
  }
  return transfer_scale_inline(w) <= 4u;
}

inline bool is_single_transfer_prefetch_bits_inline(uint32_t w) {
  return ((w >> 26) & 1u) == 0u &&
         ((w >> 30) & 3u) == 3u &&
         ((w >> 22) & 3u) == 2u;
}

inline bool transfer_is_load_inline(uint32_t w) {
  if ((w & 0xffc00000u) == 0xf9800000u) return false;
  if (((w >> 26) & 1u) != 0u) return ((w >> 22) & 1u) != 0u;
  return ((w >> 22) & 3u) != 0u;
}

inline uint8_t classify_memory_kind_inline(uint32_t w) {
  const uint32_t atomic_class = w & 0x3f000000u;
  if (atomic_class == 0x08000000u) return HEX_ARM64_KIND_ATOMIC;
  if (atomic_class == 0x38000000u && ((w >> 21) & 1u) == 1u && ((w >> 10) & 3u) == 0u) {
    if (((w >> 12) & 0xfu) < 9u) return HEX_ARM64_KIND_ATOMIC;
  }
  if ((w & 0x3a000000u) == 0x28000000u) {
    const uint32_t opc = (w >> 30) & 3u;
    const bool is_fp = ((w >> 26) & 1u) != 0u;
    const uint32_t mode = (w >> 23) & 3u;
    if (opc == 3u || (!is_fp && opc == 1u && mode == 0u)) return HEX_ARM64_KIND_OTHER;
    return ((w >> 22) & 1u) != 0u ? HEX_ARM64_KIND_LOAD : HEX_ARM64_KIND_STORE;
  }
  if ((w & 0x3b000000u) == 0x39000000u) {
    if (!single_transfer_size_opc_valid_inline(w) || (w & 0xffc00000u) == 0xf9800000u) {
      return HEX_ARM64_KIND_OTHER;
    }
    return transfer_is_load_inline(w) ? HEX_ARM64_KIND_LOAD : HEX_ARM64_KIND_STORE;
  }
  if ((w & 0x3b200000u) == 0x38000000u) {
    if (!single_transfer_size_opc_valid_inline(w) ||
        is_single_transfer_prefetch_bits_inline(w) ||
        (((w >> 26) & 1u) != 0u && ((w >> 10) & 3u) == 2u)) {
      return HEX_ARM64_KIND_OTHER;
    }
    return transfer_is_load_inline(w) ? HEX_ARM64_KIND_LOAD : HEX_ARM64_KIND_STORE;
  }
  if ((w & 0x3b200c00u) == 0x38200800u) {
    if (((w >> 14) & 1u) == 0u ||
        !single_transfer_size_opc_valid_inline(w) ||
        is_single_transfer_prefetch_bits_inline(w)) {
      return HEX_ARM64_KIND_OTHER;
    }
    return transfer_is_load_inline(w) ? HEX_ARM64_KIND_LOAD : HEX_ARM64_KIND_STORE;
  }
  return HEX_ARM64_KIND_OTHER;
}

inline bool is_simd_inline(uint32_t w) {
  return (w & 0x9f000000u) == 0x0e000000u ||
         (w & 0x9f000000u) == 0x0f000000u ||
         (w & 0xbf000000u) == 0x0c000000u ||
         (w & 0xbf000000u) == 0x0d000000u;
}

// Inline 1:1 mirror of hex_arm64_classify_word + canonical_program_kind folded
// directly into the 16-way (w >> 25) & 0xf dispatch (eliminates 7M cross-TU calls
// and per-instruction canonical mask checks).
// Returns fast_kind and writes the emitted kind (canonical or fast) to *out_kind.
template <bool UseCanonical>
inline uint8_t classify_word_inline(uint32_t w, uint8_t* out_kind) {
  if (__builtin_expect(w == 0u, 0)) {
    *out_kind = UseCanonical ? HEX_ARM64_KIND_TRAP : HEX_ARM64_KIND_OTHER;
    return HEX_ARM64_KIND_OTHER;
  }
  uint8_t fk = HEX_ARM64_KIND_OTHER;
  switch ((w >> 25) & 0xfu) {
    case 0:
      fk = (w & 0xffff0000u) == 0x00000000u ? HEX_ARM64_KIND_TRAP : HEX_ARM64_KIND_OTHER;
      *out_kind = fk;
      return fk;
    case 2:
      if constexpr (UseCanonical) {
        *out_kind = ((w & 0xff3fe000u) == 0x04000000u) ? HEX_ARM64_KIND_ARITH : HEX_ARM64_KIND_OTHER;
      } else {
        *out_kind = HEX_ARM64_KIND_OTHER;
      }
      return HEX_ARM64_KIND_OTHER;
    case 4:
      fk = classify_memory_kind_inline(w);
      *out_kind = fk;
      return fk;
    case 5:
      if ((w & 0x1f200000u) == 0x0b000000u || (w & 0x1f200000u) == 0x0b200000u) {
        fk = (((w >> 29) & 1u) == 1u && (w & 31u) == 31u) ? HEX_ARM64_KIND_CMP : HEX_ARM64_KIND_ARITH;
      } else if ((w & 0x1f000000u) == 0x0a000000u) {
        const uint32_t opc = (w >> 29) & 3u;
        if (opc == 3u && (w & 31u) == 31u) {
          fk = HEX_ARM64_KIND_CMP;
        } else if (opc == 1u && ((w >> 5) & 31u) == 31u && ((w >> 21) & 1u) == 0u &&
                   ((w >> 22) & 3u) == 0u && ((w >> 10) & 0x3fu) == 0u) {
          fk = HEX_ARM64_KIND_MOVREG;
        } else {
          fk = HEX_ARM64_KIND_LOGIC;
        }
      }
      if constexpr (UseCanonical) {
        *out_kind = ((w & 0x7f20001fu) == 0x6a20001fu) ? HEX_ARM64_KIND_LOGIC : fk;
      } else {
        *out_kind = fk;
      }
      return fk;
    case 6: {
      const uint8_t mk = classify_memory_kind_inline(w);
      fk = (mk != HEX_ARM64_KIND_OTHER) ? mk : (is_simd_inline(w) ? HEX_ARM64_KIND_SIMD : HEX_ARM64_KIND_OTHER);
      *out_kind = fk;
      return fk;
    }
    case 7:
      fk = is_simd_inline(w) ? HEX_ARM64_KIND_SIMD : HEX_ARM64_KIND_OTHER;
      *out_kind = fk;
      return fk;
    case 8:
      if ((w & 0x1f000000u) == 0x10000000u) {
        fk = HEX_ARM64_KIND_ADRP;
      } else if ((w & 0x1f800000u) == 0x11000000u) {
        const uint32_t s_bit = (w >> 29) & 1u;
        if (s_bit == 1u && (w & 31u) == 31u) {
          fk = HEX_ARM64_KIND_CMP;
        } else if (((w >> 10) & 0xfffu) == 0u && s_bit == 0u &&
                   (((w >> 5) & 31u) == 31u || (w & 31u) == 31u)) {
          fk = HEX_ARM64_KIND_MOVREG;
        } else {
          fk = HEX_ARM64_KIND_ARITH;
        }
      }
      *out_kind = fk;
      return fk;
    case 9:
      if ((w & 0x1f800000u) == 0x12000000u) {
        const uint32_t opc = (w >> 29) & 3u;
        if (opc == 3u && (w & 31u) == 31u) {
          fk = HEX_ARM64_KIND_CMP;
        } else if (opc == 1u && ((w >> 5) & 31u) == 31u) {
          fk = HEX_ARM64_KIND_MOVIMM;
        } else {
          fk = HEX_ARM64_KIND_LOGIC;
        }
      } else if ((w & 0x1f800000u) == 0x12800000u) {
        const uint32_t opc = (w >> 29) & 3u;
        const bool is64 = ((w >> 31) & 1u) != 0u;
        const uint32_t hw = (w >> 21) & 3u;
        if (opc != 1u && (is64 || hw < 2u)) fk = HEX_ARM64_KIND_MOVIMM;
      } else if ((w & 0x1f800000u) == 0x13000000u) {
        fk = HEX_ARM64_KIND_SHIFT;
      }
      if constexpr (UseCanonical) {
        *out_kind = ((w & 0x7f800000u) == 0x13800000u) ? HEX_ARM64_KIND_SHIFT : fk;
      } else {
        *out_kind = fk;
      }
      return fk;
    case 10:
      if ((w & 0xfc000000u) == 0x94000000u) {
        fk = HEX_ARM64_KIND_CALL;
      } else if ((w & 0xfc000000u) == 0x14000000u) {
        fk = HEX_ARM64_KIND_BRANCH;
      } else if ((w & 0xff000010u) == 0x54000000u || (w & 0x7e000000u) == 0x34000000u) {
        fk = HEX_ARM64_KIND_CONDBR;
      } else if ((w & 0xfffff01fu) == 0xd503201fu) {
        // REG-PAC-SCAN: PACIASP is SYS, unlike an ordinary HINT.
        fk = hex_arm64_is_pac_word(w) ? HEX_ARM64_KIND_SYS : HEX_ARM64_KIND_NOP;
      } else if (hex::arm64::is_ret_sppc_imm(w)) {
        fk = HEX_ARM64_KIND_RET;
      } else if ((w & 0xffe0001fu) == 0xd4200000u) {
        fk = HEX_ARM64_KIND_TRAP;
      } else if ((w & 0xffc00000u) == 0xd5000000u) {
        fk = HEX_ARM64_KIND_SYS;
      }
      *out_kind = fk;
      return fk;
    case 11:
      if ((w & 0xfc000000u) == 0x94000000u) {
        fk = HEX_ARM64_KIND_CALL;
      } else if ((w & 0xfc000000u) == 0x14000000u) {
        fk = HEX_ARM64_KIND_BRANCH;
      } else if ((w & 0x7e000000u) == 0x36000000u) {
        fk = HEX_ARM64_KIND_CONDBR;
      } else if ((w & 0xfffffc1fu) == 0xd65f0000u || (w & 0xfffffbe0u) == 0xd65f0be0u) {
        fk = HEX_ARM64_KIND_RET;
      } else if ((w & 0xfffffc1fu) == 0xd63f0000u ||
                 (w & 0xfffff81fu) == 0xd63f081fu ||
                 (w & 0xfffff800u) == 0xd73f0800u) {
        fk = HEX_ARM64_KIND_INDCALL;
      } else if ((w & 0xfffffc1fu) == 0xd61f0000u ||
                 (w & 0xfffff81fu) == 0xd61f081fu ||
                 (w & 0xfffff800u) == 0xd71f0800u) {
        fk = HEX_ARM64_KIND_BRANCH;
      }
      *out_kind = fk;
      return fk;
    case 12:
    case 14:
      if ((w & 0x3b000000u) == 0x18000000u) {
        fk = is_prefetch_literal(w) ? HEX_ARM64_KIND_OTHER : HEX_ARM64_KIND_LITERAL;
      } else if (hex::arm64::is_ldraa_ldrab_insn(w)) {
        fk = HEX_ARM64_KIND_LOAD;
      } else {
        fk = classify_memory_kind_inline(w);
      }
      if constexpr (UseCanonical) {
        *out_kind = (fk == HEX_ARM64_KIND_LITERAL) ? HEX_ARM64_KIND_LOAD : fk;
      } else {
        *out_kind = fk;
      }
      return fk;
    case 13:
      if (hex_arm64_is_pac_word(w)) {
        fk = HEX_ARM64_KIND_SYS;
      } else if ((w & 0x1fe00000u) == 0x1a400000u) {
        fk = HEX_ARM64_KIND_CMP;
      } else if ((w & 0x1f000000u) == 0x1b000000u && (((w >> 21) & 7u) != 4u)) {
        fk = HEX_ARM64_KIND_MUL;
      } else if ((w & 0x5fe00000u) == 0x1ac00000u) {
        const uint32_t op = (w >> 10) & 0x3fu;
        if (op == 2u || op == 3u) fk = HEX_ARM64_KIND_DIV;
        else if (op >= 8u && op <= 11u) fk = HEX_ARM64_KIND_SHIFT;
      } else if ((w & 0x1fe00000u) == 0x1a800000u) {
        fk = HEX_ARM64_KIND_CSEL;
      } else if ((w & 0x5fe00000u) == 0x5ac00000u) {
        fk = HEX_ARM64_KIND_SHIFT;
      }
      *out_kind = fk;
      return fk;
    case 15:
      if ((w & 0x5f203c00u) == 0x1e202000u) {
        fk = HEX_ARM64_KIND_CMP;
      } else if (((w & 0x5f200c00u) == 0x1e200800u &&
                  ((((w >> 12) & 0xfu) == 0u) || (((w >> 12) & 0xfu) == 1u) || (((w >> 12) & 0xfu) == 8u))) ||
                 (w & 0x5f200000u) == 0x1f000000u) {
        fk = HEX_ARM64_KIND_FMUL;
      } else if ((w & 0x5f200c00u) == 0x1e200800u &&
                 (((w >> 12) & 0xfu) >= 2u && ((w >> 12) & 0xfu) <= 5u)) {
        fk = HEX_ARM64_KIND_FARITH;
      } else if ((w & 0x5f20fc00u) == 0x1e200000u ||
                 (w & 0x5f200000u) == 0x1e000000u ||
                 (w & 0xdf3ffc00u) == 0x5e21d800u) {
        fk = HEX_ARM64_KIND_FCONV;
      } else if ((w & 0x5f207c00u) == 0x1e204000u) {
        const uint32_t op = (w >> 15) & 0x3fu;
        fk = (op == 1u || op == 2u || op == 3u) ? HEX_ARM64_KIND_FARITH : HEX_ARM64_KIND_FCONV;
      } else if ((w & 0x5f201c00u) == 0x1e201000u) {
        fk = HEX_ARM64_KIND_MOVIMM;
      } else if ((w & 0x5f200c00u) == 0x1e200c00u) {
        fk = HEX_ARM64_KIND_CSEL;
      }
      if constexpr (UseCanonical) {
        *out_kind = ((w & 0x5f200000u) == 0x1e000000u) ? HEX_ARM64_KIND_FCONV : fk;
      } else {
        *out_kind = fk;
      }
      return fk;
    default:
      *out_kind = HEX_ARM64_KIND_OTHER;
      return HEX_ARM64_KIND_OTHER;
  }
}

inline bool decode_cond_branch_target_inline(uint32_t w, uint64_t pc, uint64_t* out_target) {
  if ((w & 0xff000010u) == 0x54000000u || (w & 0x7e000000u) == 0x34000000u) {
    const int64_t delta =
        static_cast<int64_t>(static_cast<int32_t>(((w >> 5) & 0x7ffffu) << 13) >> 13) * 4LL;
    *out_target = pc + static_cast<uint64_t>(delta);
    return true;
  }
  if ((w & 0x7e000000u) == 0x36000000u) {
    const int64_t delta =
        static_cast<int64_t>(static_cast<int32_t>(((w >> 5) & 0x3fffu) << 18) >> 18) * 4LL;
    *out_target = pc + static_cast<uint64_t>(delta);
    return true;
  }
  return false;
}

template <bool UseCanonical>
void scan_chunk_impl(
    const uint32_t* __restrict words_ptr,
    uint32_t word_count,
    uint8_t* __restrict out_kinds,
    uint64_t* __restrict out_call_from,
    uint64_t* __restrict out_call_to,
    uint32_t max_calls,
    uint64_t* __restrict out_ref_from,
    uint64_t* __restrict out_ref_to,
    uint8_t* __restrict out_ref_kind,
    uint32_t max_refs,
    uint32_t* __restrict out_counts,
    bool tag_memwrite) {
  const uint64_t range_start = g_scan.range_start;
  const uint64_t range_end = g_scan.range_end;
  const uint32_t total_words = g_scan.total_words;
  uint64_t* const page_of = g_scan.page_of;
  uint32_t* const page_at = g_scan.page_at;
  uint64_t* const fallback_of = g_scan.fallback_of;
  uint32_t* const fallback_at = g_scan.fallback_at;

  uint32_t active_page_mask = g_scan.valid_mask;
  uint32_t active_fallback_mask = g_scan.fallback_mask;
  uint32_t materialized_mask = g_scan.materialized_mask;
  uint32_t derived_mask = g_scan.derived_mask;
  uint32_t ek_cursor = g_scan.entry_kill_cursor;
  const uint32_t ek_count = g_scan.entry_kill_count;
  const bool parallel = (g_scan.flags & 4u) != 0;
  const bool full_decode = (g_scan.flags & 8u) != 0;
  uint32_t n_calls = 0u;
  uint32_t n_refs = 0u;
  uint32_t idx = g_scan.cur_index;
  uint64_t pc = range_start + static_cast<uint64_t>(idx) * 4ULL;

  auto emit_ref = [&](uint64_t from, uint64_t to, uint8_t rk) {
    if (n_refs < max_refs) {
      out_ref_from[n_refs] = from;
      out_ref_to[n_refs] = to;
      out_ref_kind[n_refs] = rk;
      n_refs += 1u;
    }
  };

  auto mark_forward = [&](uint64_t target, uint64_t cur_pc) {
    if (target > cur_pc + 4ULL && target >= range_start && target < range_end) {
      const uint64_t delta = target - range_start;
      if ((delta & 3ULL) == 0ULL) {
        const uint32_t tidx = static_cast<uint32_t>(delta >> 2);
        if (tidx < total_words) {
          g_branch_bits[tidx >> 5] |= (1u << (tidx & 31u));
        }
      }
    }
  };

  // #10197 (test_auto_scan_edges_native): after three increments by 16,
  // the exit load cannot refer to the first increment. Expire arithmetic
  // at the back-edge or a nested loop, preserving older memory-only bases.
  auto end_first_visit = [&](uint32_t affected, bool allow_memory) {
    materialized_mask &= ~(active_fallback_mask & (affected | derived_mask));
    if (!allow_memory) active_fallback_mask &= ~derived_mask;
  };

  for (uint32_t i = 0u; i < word_count; ++i, ++idx, pc += 4ULL) {
    while (ek_cursor < ek_count && g_entry_kill_idx[ek_cursor] < idx) {
      ++ek_cursor;
    }
    // provenance.enter(pc): full boundary clears both primary and entry-fallback
    // provenance; selective entryKills move loop-carried bases to entryFallback.
    const bool has_ek = (ek_cursor < ek_count && g_entry_kill_idx[ek_cursor] == idx);
    if ((active_page_mask | active_fallback_mask) != 0u && idx < total_words &&
        ((g_branch_bits[idx >> 5] >> (idx & 31u)) & 1u) != 0u) {
      active_page_mask = 0u;
      active_fallback_mask = 0u;
      if (has_ek) ++ek_cursor;
    } else if (has_ek) {
      const uint32_t kills = g_entry_kill_mask[ek_cursor++];
      end_first_visit(kills, false);
      uint32_t km = kills & active_page_mask;
      while (km != 0u) {
        const uint32_t r = static_cast<uint32_t>(__builtin_ctz(km));
        km &= (km - 1u);
        // #10205 (test_auto_scan_edges_native): MOV X11,#3; ADRP; ADD;
        // loop: LDRB; ADD #16; SUBS; B.NE; LDRB must not reuse +16 on
        // exit. Only a bare adjacent base keeps the #6225 exception.
        if (idx > 0u && page_at[r] == idx - 1u && !(materialized_mask & (1u << r))) continue;
        g_scan.fallback_header[r] = pc;
        fallback_of[r] = page_of[r];
        fallback_at[r] = page_at[r];
        active_fallback_mask |= (1u << r);
        active_page_mask &= ~(1u << r);
      }
    }

    const uint32_t w = words_ptr[i];
    uint8_t emitted_kind;
    // REG-SCAN-BATCH (scan-parallel-equivalence): preserve both the fast
    // register effects and canonical index tags, e.g. SVC #0 is SYS.
    uint8_t kind;
    if (parallel) {
      // REG-STAGE1-ST1: use the same classifier as the loop prepass.
      kind = full_decode ? hex_arm64_classify_word(w) : hex::value_scan::scan_kind(w);
      emitted_kind = kind;
      if ((w & 0x7f20001fU) == 0x6a20001fU) emitted_kind = HEX_ARM64_KIND_LOGIC;
      else if ((w & 0x7f800000U) == 0x13800000U) emitted_kind = HEX_ARM64_KIND_SHIFT;
      else if ((w & 0x5f200000U) == 0x1e000000U) emitted_kind = HEX_ARM64_KIND_FCONV;
      else if ((w & 0xff3fe000U) == 0x04000000U) emitted_kind = HEX_ARM64_KIND_ARITH;
      else if (kind == HEX_ARM64_KIND_LITERAL) emitted_kind = HEX_ARM64_KIND_LOAD;
    } else {
      kind = classify_word_inline<UseCanonical>(w, &emitted_kind);
    }
    out_kinds[i] = emitted_kind;

    // pcRelTarget (ADRP / ADR)
    if (kind == HEX_ARM64_KIND_ADRP) {
      const uint32_t rd = w & 31u;
      // ADR/ADRP discard writes to XZR; encoding 31 is not SP here.
      if (rd == 31u) continue;
      const uint32_t rd_bit = 1u << rd;
      derived_mask &= ~rd_bit;
      const uint32_t raw_imm = (((w >> 5) & 0x7ffffu) << 2) | ((w >> 29) & 3u);
      const int64_t imm = static_cast<int64_t>(static_cast<int32_t>(raw_imm << 11) >> 11);
      if ((w & 0x80000000u) != 0u) {
        materialized_mask &= ~rd_bit;
        page_of[rd] = (pc & ~0xfffULL) + (static_cast<uint64_t>(imm) << 12);
        page_at[rd] = idx;
        active_page_mask |= rd_bit;
        active_fallback_mask &= ~rd_bit;
      } else {
        // #10205 (test_auto_scan_edges_native): ADR X10,data directly
        // materializes the pointer, so its adjacent loop increment expires.
        materialized_mask |= rd_bit;
        const uint64_t val = pc + static_cast<uint64_t>(imm);
        page_of[rd] = val;
        page_at[rd] = idx;
        active_page_mask |= rd_bit;
        active_fallback_mask &= ~rd_bit;
        emit_ref(pc, val, 0u);
      }
      continue;
    }

    // Fast path when no register holds a tracked ADRP/ADR page or entryFallback:
    // skip kill, pairedOffset, and memoryAccess checks for all ordinary instructions.
    if ((active_page_mask | active_fallback_mask) == 0u) {
      if (((kZeroMaskInterestingKinds >> kind) & 1u) == 0u) {
        continue;
      }

      if (kind == HEX_ARM64_KIND_CALL) {
        if ((w & 0x7c000000u) == 0x14000000u) {
          const int64_t delta =
              static_cast<int64_t>(static_cast<int32_t>((w & 0x03ffffffu) << 6) >> 6) * 4LL;
          const uint64_t target = pc + static_cast<uint64_t>(delta);
          if (n_calls < max_calls) {
            out_call_from[n_calls] = pc;
            out_call_to[n_calls] = target;
            n_calls += 1u;
          }
          mark_forward(target, pc);
        }
      } else if (kind == HEX_ARM64_KIND_CONDBR) {
        uint64_t target = 0ULL;
        if (decode_cond_branch_target_inline(w, pc, &target)) {
          mark_forward(target, pc);
        }
      } else if (kind == HEX_ARM64_KIND_BRANCH) {
        if ((w & 0x7c000000u) == 0x14000000u) {
          const int64_t delta =
              static_cast<int64_t>(static_cast<int32_t>((w & 0x03ffffffu) << 6) >> 6) * 4LL;
          mark_forward(pc + static_cast<uint64_t>(delta), pc);
        }
      } else {
        // HEX_ARM64_KIND_LITERAL
        if ((w & 0x3b000000u) == 0x18000000u) {
          const int64_t delta =
              static_cast<int64_t>(static_cast<int32_t>(((w >> 5) & 0x7ffffu) << 13) >> 13) * 4LL;
          emit_ref(pc, pc + static_cast<uint64_t>(delta), 1u);
        }
      }
      continue;
    }

    // Active provenance path (active_page_mask != 0u)
    if (kind == HEX_ARM64_KIND_CALL || kind == HEX_ARM64_KIND_INDCALL) {
      if (kind == HEX_ARM64_KIND_CALL && (w & 0x7c000000u) == 0x14000000u) {
        const int64_t delta =
            static_cast<int64_t>(static_cast<int32_t>((w & 0x03ffffffu) << 6) >> 6) * 4LL;
        const uint64_t target = pc + static_cast<uint64_t>(delta);
        if (n_calls < max_calls) {
          out_call_from[n_calls] = pc;
          out_call_to[n_calls] = target;
          n_calls += 1u;
        }
        mark_forward(target, pc);
      }
      active_page_mask &= ~kCallClobberedMask;
      active_fallback_mask &= ~kCallClobberedMask;
      continue;
    }

    if (kind == HEX_ARM64_KIND_CONDBR) {
      uint64_t target = 0ULL;
      if (decode_cond_branch_target_inline(w, pc, &target)) {
        mark_forward(target, pc);
        if (active_fallback_mask) {
          const uint32_t prev = prior_word(words_ptr, i, 1);
          if (target <= pc) {
            // #10205 (test_auto_scan_edges_native): YWP 0x100c56fa8
            // increments X11 after an inner loop over X12. The outer input
            // survives a nested back-edge only if that header did not kill
            // it and the register is still unchanged (not a derived ADD).
            uint32_t pending = active_fallback_mask & materialized_mask & ~derived_mask;
            uint32_t finished = 0;
            while (pending) {
              const uint32_t r = static_cast<uint32_t>(__builtin_ctz(pending));
              pending &= pending - 1u;
              if (target <= g_scan.fallback_header[r]) finished |= 1u << r;
            }
            end_first_visit(finished, branches_on_load(w, prev));
          } else {
            if (!tests_fresh_input(w, prev, words_ptr, i)) end_first_visit(active_fallback_mask, false);
          }
        }
      }
      continue;
    }

    if (kind == HEX_ARM64_KIND_BRANCH) {
      if ((w & 0x7c000000u) == 0x14000000u) {
        const int64_t delta =
            static_cast<int64_t>(static_cast<int32_t>((w & 0x03ffffffu) << 6) >> 6) * 4LL;
        mark_forward(pc + static_cast<uint64_t>(delta), pc);
      }
      active_page_mask = 0u;
      active_fallback_mask = 0u;
      continue;
    }

    if (kind == HEX_ARM64_KIND_RET || kind == HEX_ARM64_KIND_TRAP) {
      active_page_mask = 0u;
      active_fallback_mask = 0u;
      continue;
    }

    // pairedOffset: ADD (immediate, 64-bit) with optional LSL #12
    if ((w & 0xff800000u) == 0x91000000u) {
      const uint32_t rn = (w >> 5) & 31u;
      const uint32_t rd = w & 31u;
      const bool primary = (active_page_mask & (1u << rn)) != 0u &&
          idx >= page_at[rn] && idx - page_at[rn] <= kPairWindow;
      // REG-LOOP-FIRST-VISIT (#10197, test_auto_scan_edges_native):
      // ADRP+ADD X10; loop: ADD X10,X10,#16; LDRB [X10] observes the
      // increment on the first visit. Keep the original fallback lifetime
      // (#6225), never promote the result or extend a bare page (#1900).
      const bool fallback = rn != 31u && rd != 31u &&
          (active_fallback_mask & materialized_mask & (1u << rn)) != 0u &&
          idx >= fallback_at[rn] && idx - fallback_at[rn] <= kPairWindow;
      if (primary || fallback) {
        const uint32_t rd_bit = 1u << rd;
        const uint64_t imm =
            static_cast<uint64_t>((w >> 10) & 0xfffu) << (((w >> 22) & 1u) ? 12u : 0u);
        const uint64_t full = (primary ? page_of[rn] : fallback_of[rn]) + imm;
        emit_ref(pc, full, 0u);
        materialized_mask |= rd_bit;
        if (primary) {
          derived_mask &= ~rd_bit;
          page_of[rd] = full;
          page_at[rd] = idx;
          active_page_mask |= rd_bit;
          active_fallback_mask &= ~rd_bit;
        } else {
          derived_mask |= rd_bit;
          fallback_of[rd] = full;
          fallback_at[rd] = fallback_at[rn];
          active_fallback_mask |= rd_bit;
          active_page_mask &= ~rd_bit;
        }
        continue;
      }
    } else if ((w & 0x3b000000u) == 0x39000000u && single_transfer_size_opc_valid_inline(w)) {
      // pairedOffset: LDR/STR (immediate, unsigned offset)
      const uint32_t rn = (w >> 5) & 31u;
      const bool prefetch = (w & 0xffc00000u) == 0xf9800000u;
      const bool has_primary = ((active_page_mask >> rn) & 1u) != 0u &&
          idx >= page_at[rn] && (idx - page_at[rn]) <= kPairWindow;
      // #10205 (test_auto_scan_edges_native): PRFM [X10] immediately
      // after the incoming ADD still observes that pointer, never one
      // advanced by a loop-carried ADD.
      const bool has_fb = !has_primary && (active_fallback_mask & (1u << rn)) &&
          idx >= fallback_at[rn] && (idx - fallback_at[rn]) <= kPairWindow &&
          (!prefetch || (idx - fallback_at[rn] == 1u &&
                         (materialized_mask & ~derived_mask & (1u << rn))));
      if (has_primary || has_fb) {
        const uint32_t size = (w >> 30) & 3u;
        const bool vec = ((w >> 26) & 1u) != 0u;
        const bool opc_hi = ((w >> 23) & 1u) != 0u;
        const uint32_t scale = (vec && opc_hi) ? (size + 4u) : size;
        const bool is_load = !prefetch && (vec ? (((w >> 22) & 1u) != 0u) : (((w >> 22) & 3u) != 0u));
        const bool is_store = !is_load && !prefetch;
        const uint64_t imm = static_cast<uint64_t>((w >> 10) & 0xfffu) << scale;
        const uint64_t base_val = has_primary ? page_of[rn] : fallback_of[rn];
        const uint64_t full = base_val + imm;
        const uint8_t rk = is_load ? 1u : (is_store ? 2u : 0u);
        emit_ref(pc, full, rk);
        if (is_load && !vec) {
          const uint32_t rt_bit = 1u << (w & 31u);
          active_page_mask &= ~rt_bit;
          active_fallback_mask &= ~rt_bit;
        }
        continue;
      }
    }

    // LITERAL
    if (kind == HEX_ARM64_KIND_LITERAL) {
      if ((w & 0x3b000000u) == 0x18000000u) {
        const int64_t delta =
            static_cast<int64_t>(static_cast<int32_t>(((w >> 5) & 0x7ffffu) << 13) >> 13) * 4LL;
        emit_ref(pc, pc + static_cast<uint64_t>(delta), 1u);
      }
      // REG-FP-GP (scan-parallel-equivalence): LDR D0,literal leaves X0 intact.
      if (!is_prefetch_literal(w) && ((w >> 26) & 1u) == 0u) {
        const uint32_t rb = 1u << (w & 0x1fu);
        active_page_mask &= ~rb;
        active_fallback_mask &= ~rb;
      }
      continue;
    }

    // memoryAccess (only possible when bits match memory families; fast guard)
    if (kind == HEX_ARM64_KIND_LOAD || kind == HEX_ARM64_KIND_STORE ||
        kind == HEX_ARM64_KIND_ATOMIC ||
        (w & 0xffc00000u) == 0xf9800000u ||
        (w & 0xffe00c00u) == 0xf8800000u ||
        (w & 0xffe00c00u) == 0xf8a00800u) {
      HexArm64MemAccess mem;
      if (hex_arm64_memory_access(w, &mem)) {
        const bool ref_worthy = (mem.pair != 0u) || (mem.rmw != 0u);
        if (ref_worthy && !mem.indexed && mem.has_disp && mem.base < 32u) {
          const bool has_primary = ((active_page_mask >> mem.base) & 1u) != 0u &&
              idx >= page_at[mem.base] && (idx - page_at[mem.base]) <= kPairWindow;
          const bool has_fb = !has_primary &&
              ((active_fallback_mask >> mem.base) & 1u) != 0u &&
              idx >= fallback_at[mem.base] && (idx - fallback_at[mem.base]) <= kPairWindow;
          if (has_primary || has_fb) {
            const uint64_t known_base = has_primary ? page_of[mem.base] : fallback_of[mem.base];
            const uint64_t full = (mem.mode == HEX_ARM64_MEM_MODE_POST)
                ? known_base
                : (known_base + static_cast<uint64_t>(mem.disp));
            uint8_t rk = mem.rmw ? 3u : (mem.load ? 1u : (mem.store ? 2u : 0u));
            if (tag_memwrite) rk |= 0x80u;
            emit_ref(pc, full, rk);
          }
        }
        if (mem.load && !mem.vector && !mem.prefetch) {
          if (mem.reg < 32u) {
            const uint32_t rb = 1u << mem.reg;
            active_page_mask &= ~rb;
            active_fallback_mask &= ~rb;
          }
          if (mem.pair && mem.has_reg2 && mem.reg2 < 32u) {
            const uint32_t rb2 = 1u << mem.reg2;
            active_page_mask &= ~rb2;
            active_fallback_mask &= ~rb2;
          }
        }
        if (mem.has_status_reg && mem.status_reg < 32u) {
          const uint32_t srb = 1u << mem.status_reg;
          active_page_mask &= ~srb;
          active_fallback_mask &= ~srb;
        }
        if (mem.mode == HEX_ARM64_MEM_MODE_PRE || mem.mode == HEX_ARM64_MEM_MODE_POST) {
          if (mem.base < 32u) {
            const uint32_t bb = 1u << mem.base;
            active_page_mask &= ~bb;
            active_fallback_mask &= ~bb;
          }
        }
        continue;
      }
    }

    // REG-PAC-SCAN (test_auto_scan_edges_native.cpp): PACIA1716
    // invalidates a saved X17 base in both the scan and the loop prepass.
    if (kind == HEX_ARM64_KIND_SYS) {
      const uint32_t reg = hex::arm64::pauth_destination(w);
      if (reg < 31) {
        active_page_mask &= ~(1u << reg);
        active_fallback_mask &= ~(1u << reg);
      }
      continue;
    }
    if (((kKillLowRegKinds >> kind) & 1u) != 0u || lane_writes_gp(w)) {
      if (!writes_fp_dest_reg(w, kind) && !is_prefetch_literal(w)) {
        const uint32_t rb = 1u << (w & 0x1fu);
        active_page_mask &= ~rb;
        active_fallback_mask &= ~rb;
      }
    }
  }

  g_scan.valid_mask = active_page_mask;
  g_scan.fallback_mask = active_fallback_mask;
  g_scan.materialized_mask = materialized_mask;
  g_scan.derived_mask = derived_mask;
  // Save only the chunk tail. Descending order preserves older words
  // when a short chunk (including a single word) shifts the history.
  for (uint32_t back = kHistoryWords; back; --back)
    g_scan.history[back - 1] = prior_word(words_ptr, word_count, back);
  g_scan.entry_kill_cursor = ek_cursor;
  g_scan.cur_index = idx;
  out_counts[0] = n_calls;
  out_counts[1] = n_refs;
}

}  // namespace

extern "C" {

// Initializes a stateful single-pass ARM64 ProgramScan session.
// flags: bit0 = canonicalProgramKind, bit1 = tag memWrite refs with 0x80 in ref_kind.
HEX_WASM_EXPORT("hex_arm64_program_scan_init")
HexStatus hex_arm64_program_scan_init(
    uint32_t range_start_lo,
    uint32_t range_start_hi,
    uint32_t total_words,
    uint32_t flags) {
  if (total_words > MAX_SCAN_WORDS) {
    g_scan.active = 0u;
    return HEX_ERR_RESOURCE_LIMIT;
  }
  const uint64_t range_start =
      static_cast<uint64_t>(range_start_lo) | (static_cast<uint64_t>(range_start_hi) << 32);
  const uint64_t byte_len = static_cast<uint64_t>(total_words) * 4ULL;
  if (byte_len > UINT64_MAX - range_start) {
    g_scan.active = 0u;
    return HEX_ERR_INVALID_ARG;
  }
  g_scan.range_start = range_start;
  g_scan.range_end = range_start + byte_len;
  g_scan.total_words = total_words;
  g_scan.cur_index = 0u;
  g_scan.flags = flags;
  g_scan.valid_mask = 0u;
  g_scan.fallback_mask = 0u;
  g_scan.materialized_mask = 0u;
  g_scan.derived_mask = 0u;
  for (uint32_t& word : g_scan.history) word = 0u;
  g_scan.entry_kill_count = 0u;
  g_scan.entry_kill_cursor = 0u;
  g_scan.active = 1u;

  const uint32_t bitset_words = (total_words + 31u) >> 5;
  if (bitset_words > 0u) {
    __builtin_memset(g_branch_bits, 0, static_cast<size_t>(bitset_words) * sizeof(uint32_t));
  }
  return HEX_OK;
}

// Seeds function start VAs into the boundary bitset before chunk scanning.
// Can be called multiple times for large functionStart lists.
HEX_WASM_EXPORT("hex_arm64_program_scan_add_func_starts")
HexStatus hex_arm64_program_scan_add_func_starts(
    const uint64_t* starts_ptr,
    uint32_t count) {
  if (!g_scan.active) return HEX_ERR_INVALID_ARG;
  if (count == 0u) return HEX_OK;
  if (!starts_ptr) return HEX_ERR_INVALID_ARG;

  const uint64_t rs = g_scan.range_start;
  const uint64_t re = g_scan.range_end;
  const uint32_t tw = g_scan.total_words;
  for (uint32_t i = 0u; i < count; ++i) {
    const uint64_t s = starts_ptr[i];
    if (s <= rs || s >= re) continue;
    // Map start to the first word index where pc >= s (ceil((s - rs) / 4))
    const uint64_t idx64 = ((s - rs) + 3ULL) >> 2;
    if (idx64 < static_cast<uint64_t>(tw)) {
      const uint32_t idx = static_cast<uint32_t>(idx64);
      g_branch_bits[idx >> 5] |= (1u << (idx & 31u));
    }
  }
  return HEX_OK;
}

// Seeds sorted ascending (word_idx, kill_mask) entry-kill pairs before chunk scanning.
// Duplicate adjacent word_idx entries are OR-merged. Exceeding kMaxEntryKills returns
// HEX_ERR_RESOURCE_LIMIT so the caller falls back cleanly to JS.
HEX_WASM_EXPORT("hex_arm64_program_scan_add_entry_kills")
HexStatus hex_arm64_program_scan_add_entry_kills(
    const uint32_t* word_indices,
    const uint32_t* kill_masks,
    uint32_t count) {
  if (!g_scan.active) return HEX_ERR_INVALID_ARG;
  if (count == 0u) return HEX_OK;
  if (!word_indices || !kill_masks) return HEX_ERR_INVALID_ARG;

  const uint32_t tw = g_scan.total_words;
  uint32_t out_n = g_scan.entry_kill_count;
  for (uint32_t i = 0u; i < count; ++i) {
    const uint32_t widx = word_indices[i];
    const uint32_t mask = kill_masks[i];
    if (widx >= tw || mask == 0u) continue;
    if (out_n > 0u) {
      const uint32_t prev = g_entry_kill_idx[out_n - 1u];
      if (widx < prev) return HEX_ERR_INVALID_ARG;
      if (widx == prev) {
        g_entry_kill_mask[out_n - 1u] |= mask;
        continue;
      }
    }
    if (out_n >= kMaxEntryKills) return HEX_ERR_RESOURCE_LIMIT;
    g_entry_kill_idx[out_n] = widx;
    g_entry_kill_mask[out_n] = mask;
    ++out_n;
  }
  g_scan.entry_kill_count = out_n;
  return HEX_OK;
}

// Processes a chunk of `word_count` 32-bit ARM64 instruction words in a single pass.
// Writes:
//   out_kinds[0..word_count)
//   out_call_from[0..out_counts[0]), out_call_to[0..out_counts[0])
//   out_ref_from[0..out_counts[1]), out_ref_to[0..out_counts[1]), out_ref_kind[0..out_counts[1])
//   out_counts[0] = n_calls, out_counts[1] = n_refs
HEX_WASM_EXPORT("hex_arm64_program_scan_chunk")
HexStatus hex_arm64_program_scan_chunk(
    const uint32_t* words_ptr,
    uint32_t word_count,
    uint8_t* out_kinds,
    uint64_t* out_call_from,
    uint64_t* out_call_to,
    uint32_t max_calls,
    uint64_t* out_ref_from,
    uint64_t* out_ref_to,
    uint8_t* out_ref_kind,
    uint32_t max_refs,
    uint32_t* out_counts) {
  if (!g_scan.active || !out_counts) return HEX_ERR_INVALID_ARG;
  if (word_count == 0u) {
    out_counts[0] = 0u;
    out_counts[1] = 0u;
    return HEX_OK;
  }
  if (!words_ptr || !out_kinds || !out_call_from || !out_call_to ||
      !out_ref_from || !out_ref_to || !out_ref_kind) {
    return HEX_ERR_INVALID_ARG;
  }

  const bool use_canonical = (g_scan.flags & 1u) != 0u;
  const bool tag_memwrite = (g_scan.flags & 2u) != 0u;
  if (use_canonical) {
    scan_chunk_impl<true>(
        words_ptr, word_count, out_kinds, out_call_from, out_call_to, max_calls,
        out_ref_from, out_ref_to, out_ref_kind, max_refs, out_counts, tag_memwrite);
  } else {
    scan_chunk_impl<false>(
        words_ptr, word_count, out_kinds, out_call_from, out_call_to, max_calls,
        out_ref_from, out_ref_to, out_ref_kind, max_refs, out_counts, tag_memwrite);
  }
  return HEX_OK;
}

}  // extern "C"
#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

// Parallel Stage 1. All offsets are byte offsets in the region. The caller
// owns the live state and loop headers across batches and Worker yields.
namespace {
// REG-STAGE1-BATCH: reject a stale or out-of-range descriptor before
// reading the caller's state. Counts are bounded before multiplication.
template<class T>
bool stage1_slice(const T* p, uint32_t count) {
  const uintptr_t addr = reinterpret_cast<uintptr_t>(p);
  if (!p || addr % alignof(T)) return false;
#if defined(HEX_UNIFIED_WASM)
  const auto* arena = hex::runtime::shared_scratch_arena();
  const auto base = reinterpret_cast<uintptr_t>(arena->base());
  const size_t bytes = sizeof(T) * count;
  return addr >= base && bytes <= arena->used() && addr - base <= arena->used() - bytes;
#elif defined(__wasm__)
  return uint64_t(addr) + sizeof(T) * count <= uint64_t(__builtin_wasm_memory_size(0)) * 65536u;
#else
  (void)count;
  return true;
#endif
}

struct LoopValues {
  uint64_t reg[32];
  uint32_t valid, carry;
};
struct LoopHeader {
  LoopValues values;
  uint32_t offset, accumulated;
};
struct LoopState {
  LoopValues values;
  uint32_t written[32]; // byte offset + 1, zero means no write
  uint32_t active, reserved;
};
static_assert(sizeof(LoopHeader) == 68 * sizeof(uint32_t));
static_assert(sizeof(LoopState) == 100 * sizeof(uint32_t));

void step_loop(LoopState& state, uint32_t word, uint8_t kind, uint64_t pc, uint32_t offset, bool full_decode) {
  LoopValues& v = state.values;
  auto forget = [&](uint32_t r) {
    v.valid &= ~(1u << r);
    state.written[r] = offset + 1u;
  };
  if (kind == HEX_ARM64_KIND_CALL || kind == HEX_ARM64_KIND_INDCALL) {
    for (unsigned r = 0; r <= 18; ++r) forget(r);
    forget(30);
    return;
  }
  HexArm64PcRel rel;
  if (kind == HEX_ARM64_KIND_ADRP && hex_arm64_pc_rel_target(word, pc, &rel)) {
    if (rel.reg == 31u) return;
    const uint32_t bit = 1u << rel.reg;
    v.reg[rel.reg] = rel.value;
    v.valid |= bit;
    v.carry &= ~bit;
    state.written[rel.reg] = offset + 1u;
    return;
  }
  HexArm64PairedOffset pair;
  if (hex_arm64_paired_offset(word, &pair)) {
    // REG-PRFM-PRFOP: PRFM's low bits are a hint, never a GPR destination.
    if (pair.load && pair.gp_dest) forget(pair.rd);
    else if (!pair.load && !pair.store && !pair.prefetch) {
      const uint32_t src = 1u << pair.rn, dst = 1u << pair.rd;
      if (v.valid & src) {
        // REG-STAGE1-CARRY (scan-parallel-equivalence): ADRP wraps to 64
        // bits whereas subsequent ADDs use unbounded BigInt. Less than
        // 2^30 words times <2^24 per ADD can cross 2^64 at most once.
        const uint64_t sum = v.reg[pair.rn] + pair.imm;
        const bool high = (v.carry & src) || sum < v.reg[pair.rn];
        v.reg[pair.rd] = sum;
        v.valid |= dst;
        v.carry = high ? v.carry | dst : v.carry & ~dst;
      } else {
        v.valid &= ~dst;
      }
      // ARM64-R2-D6-001: ADD X1,X1,#1 changes an unknown loop entry
      // value too. Only +0 preserves it (test_auto_scan_edges_native).
      if (src != dst || pair.imm) state.written[pair.rd] = offset + 1u;
    }
    return;
  }
  if (kind == HEX_ARM64_KIND_LITERAL) {
    if (!(word & (1u << 26))) forget(word & 31u);
    return;
  }
  HexArm64MemAccess mem;
  // REG-STAGE1-ST1 (#10157): in full decode, LD1/ST1 etc. transfer
  // SIMD registers. Their Rt is not a write to the corresponding GPR.
  if ((full_decode || !hex::value_scan::structure_transfer(word)) && hex_arm64_memory_access(word, &mem)) {
    if (mem.load && !mem.vector && !mem.prefetch) {
      forget(mem.reg);
      if (mem.pair && mem.has_reg2) forget(mem.reg2);
    }
    if (mem.has_status_reg) forget(mem.status_reg);
    // REG-LOOP-KILL-VECTOR-BASE: `str q1,[x0],#16` in a loop moves X0. The
    // vector register is Rt; the base is a GPR and must be killed (cpp/tests/
    // test_auto_scan_edges_native.cpp).
    if (mem.mode == HEX_ARM64_MEM_MODE_PRE || mem.mode == HEX_ARM64_MEM_MODE_POST) {
      forget(mem.base);
    }
    return;
  }
  if (kind == HEX_ARM64_KIND_SYS) {
    const uint32_t reg = hex::arm64::pauth_destination(word);
    if (reg < 31) forget(reg);
    return;
  }
  if (lane_writes_gp(word) || (((kKillLowRegKinds >> kind) & 1u) &&
                             !writes_fp_dest_reg(word, kind))) forget(word & 31u);
}

// REG-STAGE1-LIVE (tests/wasm-parallel-stage1.test.mjs). Only one of
// 4096 headers escapes the page. Expand ranges, (target,last source)
// and (source,target) pairs in private scratch. Never import local saves.
bool loop_marks(const uint32_t* page, uint32_t size, uint32_t lo, uint32_t count,
                uint32_t slots, uint32_t edges, LoopHeader* headers, uint32_t* marks) {
  if (size<2 || page[0]>count || page[1]>slots || page[1]>edges ||
      slots-page[1]>count || size!=2+2*(page[0]+slots+edges)) return false;
  const uint32_t hi=lo+4*count, ranges=page[0], imported=page[1];
  const auto* spans=page+2;
  const auto* targets=spans+2*ranges;
  const auto* checks=targets+2*slots;
  __builtin_memset(marks,0,count*4);
  for (uint32_t i=0;i<ranges;++i) {
    const uint32_t start=spans[2*i], end=spans[2*i+1];
    if (start>=hi || end<=lo || start>=end || ((start-lo)&3) ||
        (i && spans[2*i-1]>start)) return false;
    if (start>=lo) marks[(start-lo)/4]|=0x80000000u;
    if (end<=hi) {
      if ((end-lo)&3) return false;
      marks[(end-lo)/4-1]|=0x40000000u;
    }
  }
  for (uint32_t i=0;i<slots;++i) {
    const uint32_t target=targets[2*i], last=targets[2*i+1];
    if (target>=hi || ((target-lo)&3) || last<target || last<lo ||
        (i && targets[2*i-2]>=target) || (i<imported)!=(target<lo)) return false;
    if (target<lo) {
      if (headers[i].offset!=target) return false;
    } else marks[(target-lo)/4]|=i+1;
  }
  for (uint32_t i=0;i<edges;++i) {
    const uint32_t source=checks[2*i], target=checks[2*i+1];
    if (source<lo || source>=hi || target>source || ((source-lo)&3) ||
        ((target-lo)&3) || (i && checks[2*i-2]>=source)) return false;
    uint32_t slot=0;
    if (target>=lo) {
      const auto id=marks[(target-lo)/4]&0x7fffu;
      if (!id || id>slots) return false;
      slot=id-1;
    } else {
      uint32_t end=imported;
      while (slot<end) {
        const uint32_t mid=(slot+end)/2;
        if (targets[2*mid]<target) slot=mid+1;
        else end=mid;
      }
      if (slot==imported || targets[2*slot]!=target) return false;
    }
    if (targets[2*slot+1]<source) return false;
    marks[(source-lo)/4]|=(slot+1)<<15;
  }
  return true;
}
} // namespace

extern "C" {

// Count-returning scan ABI (int32_t): non-negative is the exact number
// of complete output records, including zero for a successful empty scan.
// -1 rejects the entire batch (bad span, arguments, or capacity). The caller
// must discard any partial output. Operations without a count use HexStatus.
HEX_WASM_EXPORT("hex_arm64_scan_branches")
int32_t hex_arm64_scan_branches(const uint32_t* words, uint32_t count, uint64_t base,
    uint32_t offset, uint32_t start, uint32_t end, uint32_t size, uint32_t* edges, uint32_t capacity) {
  if (count > 65536u || capacity > count || start > offset || offset > end ||
      end > size || count > (end - offset) / 4u || base > UINT64_MAX - size ||
      !stage1_slice(words, count) || !stage1_slice(edges, capacity * 2u)) return -1;
  uint32_t n = 0;
  for (uint32_t i = 0; i < count; ++i, offset += 4) {
    const uint32_t w = words[i];
    const uint64_t pc = base + offset;
    uint64_t target;
    if (!decode_cond_branch_target_inline(w, pc, &target) && !hex_arm64_branch_imm26(w, pc, &target)) continue;
    // Only non-call backward edges can create a loop. Forward edges are
    // needed here only when their target belongs to another Worker.
    if ((target >= base + start && target <= pc && (w & 0xfc000000u) != 0x94000000u) ||
        (target > pc + 4u && target >= base + end && target < base + size)) {
      if (n >= capacity) return -1;
      edges[2 * n] = offset;
      edges[2 * n + 1] = static_cast<uint32_t>(target - base);
      ++n;
    }
  }
  return static_cast<int32_t>(n);
}

HEX_WASM_EXPORT("hex_arm64_scan_loop_kills")
int32_t hex_arm64_scan_loop_kills(const uint32_t* words, uint32_t count, uint64_t base,
    uint32_t offset, const uint32_t* marks, LoopState* state, LoopHeader* headers,
    uint32_t slots, uint32_t* masks, uint32_t capacity, uint32_t full_decode) {
  // REG-STAGE1-OWNERS (tests/wasm-parallel-stage1.test.mjs). A header
  // may have backedges in several pages. In automatic scans carry the
  // union with the snapshot, preserving per-edge masks in legacy modes.
  const bool accumulate = (full_decode & 0x100u) != 0;
  const bool sparse = (full_decode & 0x200u) != 0;
  const uint32_t mark_words = sparse ? full_decode >> 10 : count;
  full_decode &= sparse ? 0xffu : ~0x100u;
  if (full_decode > 1u || count > 8192u || slots > 16384u || capacity > count ||
      count > (UINT32_MAX - offset) / 4u || base > UINT64_MAX - offset - count * 4u ||
      !stage1_slice(words, count) || !stage1_slice(marks, mark_words) || !stage1_slice(state, 1) ||
      !stage1_slice(headers, slots) || !stage1_slice(masks, capacity+(sparse ? count+1 : 0))) return -1;
  const uint32_t* targets=nullptr;
  if (sparse) {
    auto* expanded=masks+capacity+1;
    if (mark_words<2 || marks[0]>count || 2+2*marks[0]>mark_words) return -1;
    targets=marks+2+2*marks[0];
    if (!loop_marks(marks,mark_words,offset,count,slots,capacity,headers,expanded)) return -1;
    marks=expanded;
  }
  uint32_t n = 0;
  for (uint32_t i = 0; i < count; ++i, offset += 4) {
    const uint32_t mark = marks[i];
    if (mark & 0x80000000u) {
      *state = {};
      state->active = 1;
    }
    if (!state->active) {
      if (sparse && mark) return -1;
      continue;
    }
    const uint32_t save = mark & 0x7fffu, check = (mark >> 15) & 0x7fffu;
    if (save > slots || check > slots) return -1;
    if (save) headers[save - 1] = {state->values, offset, 0};
    const uint8_t kind = full_decode ? hex_arm64_classify_word(words[i]) : hex::value_scan::scan_kind(words[i]);
    step_loop(*state, words[i], kind, base + offset, offset, full_decode != 0);

    // #2117: an unconditional backward B consumes its state before reset.
    if (check) {
      if (n >= capacity) return -1;
      const LoopHeader& before = headers[check - 1];
      const LoopValues& now = state->values;
      const uint32_t comparable = before.values.valid & now.valid & ~(before.values.carry ^ now.carry);
      uint32_t mask = 0;
      for (unsigned r = 0; r < 32; ++r) {
        if (state->written[r] <= before.offset) continue;
        if (!(comparable & (1u << r)) || before.values.reg[r] != now.reg[r]) mask |= 1u << r;
      }
      if (accumulate) {
        headers[check - 1].accumulated |= mask;
        mask = headers[check - 1].accumulated;
      }
      masks[n++] = mask;
    }
    if (mark & 0x40000000u) state->active = 0;
    else if (kind == HEX_ARM64_KIND_RET || kind == HEX_ARM64_KIND_TRAP || kind == HEX_ARM64_KIND_BRANCH) {
      *state = {};
      state->active = 1;
    }
  }
  if (sparse) {
    // Preserve the accumulated mask even on pages without a new save.
    uint32_t live=0;
    for (uint32_t i=0;i<slots;++i) {
      if (headers[i].offset!=targets[2*i]) return -1;
      if (targets[2*i+1]>=offset) {
        if (live!=i) headers[live]=headers[i];
        ++live;
      }
    }
    masks[capacity]=live;
  }
  return static_cast<int32_t>(n);
}

}  // extern "C"
