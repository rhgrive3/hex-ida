#include "hex_abi.hpp"
#include "targets/arm64_decode.hpp"

#include <stddef.h>
#include <stdint.h>

namespace {

// Maximum supported words per ProgramScan session in the static BSS bitset:
// 16,777,216 words = 64 MiB of ARM64 code, using 2 MiB of zero-initialized BSS
// (0 bytes in hex_engine.wasm file size; far smaller than JS Set<BigInt>).
constexpr uint32_t MAX_BRANCH_BITSET_WORDS = 524288u;  // 524288 * 32 = 16,777,216 bits
constexpr uint32_t MAX_SCAN_WORDS = MAX_BRANCH_BITSET_WORDS * 32u;

uint32_t g_branch_bits[MAX_BRANCH_BITSET_WORDS];

struct ProgramScanState {
  uint64_t range_start;
  uint64_t range_end;
  uint32_t total_words;
  uint32_t cur_index;
  uint32_t flags;  // bit0: canonical_kinds, bit1: tag_memwrite_refs
  uint32_t valid_mask;
  uint64_t page_of[32];
  uint8_t active;
};

ProgramScanState g_scan = {};

// Matches WRITES_LOW_REG in js/worker-legacy.js
constexpr uint8_t kWritesLowReg[27] = {
    1,  // 0: OTHER
    0,  // 1: NOP
    1,  // 2: ADRP
    1,  // 3: MOVIMM
    1,  // 4: MOVREG
    1,  // 5: ARITH
    1,  // 6: MUL
    1,  // 7: DIV
    1,  // 8: LOGIC
    1,  // 9: SHIFT
    1,  // 10: FARITH (skipped before WRITES_LOW_REG check)
    1,  // 11: FMUL (skipped before WRITES_LOW_REG check)
    1,  // 12: FCONV
    1,  // 13: SIMD (skipped before WRITES_LOW_REG check)
    1,  // 14: LOAD
    0,  // 15: STORE
    0,  // 16: CMP
    0,  // 17: CONDBR
    0,  // 18: BRANCH
    0,  // 19: CALL
    0,  // 20: INDCALL
    0,  // 21: RET
    1,  // 22: CSEL
    1,  // 23: ATOMIC
    0,  // 24: SYS
    0,  // 25: TRAP
    1,  // 26: LITERAL
};

inline bool is_prefetch_literal(uint32_t w) {
  return (w & 0x3b000000u) == 0x18000000u &&
         ((w >> 30) & 3u) == 3u &&
         ((w >> 26) & 1u) == 0u;
}

inline bool is_fp_cond_select(uint32_t w) {
  return (w & 0x5f200c00u) == 0x1e200c00u;
}

inline uint8_t canonical_program_kind(uint32_t w, uint8_t fast_kind) {
  if (w == 0u) return HEX_ARM64_KIND_TRAP;
  if ((w & 0x7f20001fu) == 0x6a20001fu) return HEX_ARM64_KIND_LOGIC;
  if ((w & 0x7f800000u) == 0x13800000u) return HEX_ARM64_KIND_SHIFT;
  if ((w & 0x5f200000u) == 0x1e000000u) return HEX_ARM64_KIND_FCONV;
  if ((w & 0xff3fe000u) == 0x04000000u) return HEX_ARM64_KIND_ARITH;
  return fast_kind == HEX_ARM64_KIND_LITERAL ? HEX_ARM64_KIND_LOAD : fast_kind;
}

inline void mark_forward_entry(uint64_t target, uint64_t pc) {
  if (target <= pc + 4ULL) return;
  if (target < g_scan.range_start || target >= g_scan.range_end) return;
  const uint64_t delta = target - g_scan.range_start;
  if ((delta & 3ULL) != 0ULL) return;
  const uint32_t idx = static_cast<uint32_t>(delta >> 2);
  if (idx < g_scan.total_words) {
    g_branch_bits[idx >> 5] |= (1u << (idx & 31u));
  }
}

inline void kill_call_clobbered() {
  // Clears X0-X18 (bits 0..18) and X30 (LR, bit 30)
  g_scan.valid_mask &= ~((1u << 19) - 1u);
  g_scan.valid_mask &= ~(1u << 30);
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
  uint32_t n_calls = 0u;
  uint32_t n_refs = 0u;
  uint32_t idx = g_scan.cur_index;
  uint64_t pc = g_scan.range_start + static_cast<uint64_t>(idx) * 4ULL;

  auto emit_ref = [&](uint64_t from, uint64_t to, uint8_t rk) {
    if (n_refs < max_refs) {
      out_ref_from[n_refs] = from;
      out_ref_to[n_refs] = to;
      out_ref_kind[n_refs] = rk;
      n_refs += 1u;
    }
  };

  for (uint32_t i = 0u; i < word_count; ++i, ++idx, pc += 4ULL) {
    // provenance.enter(pc)
    if (idx < g_scan.total_words) {
      const uint32_t bword = g_branch_bits[idx >> 5];
      const uint32_t bbit = 1u << (idx & 31u);
      if ((bword & bbit) != 0u) {
        g_branch_bits[idx >> 5] = bword & ~bbit;
        g_scan.valid_mask = 0u;
      }
    }

    const uint32_t w = words_ptr[i];
    const uint8_t kind = hex_arm64_classify_word(w);
    out_kinds[i] = use_canonical ? canonical_program_kind(w, kind) : kind;

    if (kind == HEX_ARM64_KIND_CALL || kind == HEX_ARM64_KIND_INDCALL) {
      if (kind == HEX_ARM64_KIND_CALL) {
        uint64_t target = 0ULL;
        if (hex_arm64_branch_imm26(w, pc, &target)) {
          if (n_calls < max_calls) {
            out_call_from[n_calls] = pc;
            out_call_to[n_calls] = target;
            n_calls += 1u;
          }
          mark_forward_entry(target, pc);
        }
      }
      kill_call_clobbered();
      continue;
    }

    if (kind == HEX_ARM64_KIND_CONDBR) {
      uint64_t target = 0ULL;
      if (hex_arm64_cond_branch_target(w, pc, &target)) {
        mark_forward_entry(target, pc);
      }
      continue;
    }

    if (kind == HEX_ARM64_KIND_BRANCH) {
      uint64_t target = 0ULL;
      if (hex_arm64_branch_imm26(w, pc, &target)) {
        mark_forward_entry(target, pc);
      }
      g_scan.valid_mask = 0u;
      continue;
    }

    if (kind == HEX_ARM64_KIND_RET || kind == HEX_ARM64_KIND_TRAP) {
      g_scan.valid_mask = 0u;
      continue;
    }

    // pcRelTarget (ADRP / ADR)
    if ((w & 0x1f000000u) == 0x10000000u) {
      HexArm64PcRel rel;
      if (hex_arm64_pc_rel_target(w, pc, &rel)) {
        if (rel.reg < 32u) {
          g_scan.page_of[rel.reg] = rel.value;
          g_scan.valid_mask |= (1u << rel.reg);
        }
        if (!rel.page) {
          emit_ref(pc, rel.value, 0u);
        }
        continue;
      }
    }

    // pairedOffset (ADD imm 64-bit / LDR-STR unsigned offset)
    if (g_scan.valid_mask != 0u &&
        ((((w >> 23) & 0x1ffu) == 0x122u) || ((w & 0x3b000000u) == 0x39000000u))) {
      HexArm64PairedOffset pair;
      if (hex_arm64_paired_offset(w, &pair)) {
        if (pair.rn < 32u && ((g_scan.valid_mask >> pair.rn) & 1u) != 0u) {
          const uint64_t full = g_scan.page_of[pair.rn] + pair.imm;
          const uint8_t rk = pair.load ? 1u : (pair.store ? 2u : 0u);
          emit_ref(pc, full, rk);
          if (!pair.load && !pair.store) {
            if (pair.rd < 32u) {
              g_scan.page_of[pair.rd] = full;
              g_scan.valid_mask |= (1u << pair.rd);
            }
          } else if (pair.load && pair.gp_dest != 0u) {
            if (pair.rd < 32u) g_scan.valid_mask &= ~(1u << pair.rd);
          }
          continue;
        }
      }
    }

    // LITERAL
    if (kind == HEX_ARM64_KIND_LITERAL) {
      uint64_t target = 0ULL;
      if (hex_arm64_literal_target(w, pc, &target)) {
        emit_ref(pc, target, 1u);
      }
      if (!is_prefetch_literal(w)) {
        g_scan.valid_mask &= ~(1u << (w & 0x1fu));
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
        if (g_scan.valid_mask != 0u) {
          const bool ref_worthy = (mem.pair != 0u) || (mem.rmw != 0u);
          if (ref_worthy && !mem.indexed && mem.has_disp &&
              mem.base < 32u && ((g_scan.valid_mask >> mem.base) & 1u) != 0u) {
            const uint64_t known_base = g_scan.page_of[mem.base];
            const uint64_t full = (mem.mode == HEX_ARM64_MEM_MODE_POST)
                ? known_base
                : (known_base + static_cast<uint64_t>(mem.disp));
            uint8_t rk = mem.rmw ? 3u : (mem.load ? 1u : (mem.store ? 2u : 0u));
            if (tag_memwrite) rk |= 0x80u;
            emit_ref(pc, full, rk);
          }
          if (mem.load && !mem.vector && !mem.prefetch) {
            if (mem.reg < 32u) g_scan.valid_mask &= ~(1u << mem.reg);
            if (mem.pair && mem.has_reg2 && mem.reg2 < 32u) {
              g_scan.valid_mask &= ~(1u << mem.reg2);
            }
          }
          if (mem.has_status_reg && mem.status_reg < 32u) {
            g_scan.valid_mask &= ~(1u << mem.status_reg);
          }
          if (mem.mode == HEX_ARM64_MEM_MODE_PRE || mem.mode == HEX_ARM64_MEM_MODE_POST) {
            if (mem.base < 32u) g_scan.valid_mask &= ~(1u << mem.base);
          }
        }
        continue;
      }
    }

    if (g_scan.valid_mask == 0u) continue;

    if (kind == HEX_ARM64_KIND_FARITH || kind == HEX_ARM64_KIND_FMUL ||
        kind == HEX_ARM64_KIND_SIMD ||
        (kind == HEX_ARM64_KIND_CSEL && is_fp_cond_select(w))) {
      continue;
    }

    if (kind < 27u && kWritesLowReg[kind] != 0u && !is_prefetch_literal(w)) {
      g_scan.valid_mask &= ~(1u << (w & 0x1fu));
    }
  }

  g_scan.cur_index = idx;
  out_counts[0] = n_calls;
  out_counts[1] = n_refs;
  return HEX_OK;
}

}  // extern "C"
