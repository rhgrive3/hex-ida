#include "hex_abi.hpp"

#include <stddef.h>
#include <stdint.h>

namespace {

inline uint32_t read_u32_le(const uint8_t* p) {
  uint32_t v = 0u;
  __builtin_memcpy(&v, p, sizeof(v));
  return v;
}

inline int32_t binary_search_u64(const uint64_t* sorted, uint32_t count, uint64_t target) {
  uint32_t lo = 0u;
  uint32_t hi = count;
  while (lo < hi) {
    const uint32_t mid = lo + ((hi - lo) >> 1);
    const uint64_t v = sorted[mid];
    if (v < target) {
      lo = mid + 1u;
    } else if (v > target) {
      hi = mid;
    } else {
      return static_cast<int32_t>(mid);
    }
  }
  return -1;
}

}  // namespace

extern "C" {

// Scans ARM64 function byte ranges in [code_ptr, code_ptr + code_len) for direct
// ADRP+ADD and ADR references to sorted_vt_vas[0..vt_count).
//
// fn_ranges_ptr: array of fn_count pairs of uint32_t { start_off, end_off } relative to code_ptr.
// sorted_vt_vas: strictly ascending array of vt_count uint64_t vtable VAs.
// out_pairs: array of max_out pairs of uint32_t { fn_idx, vt_idx }.
// Returns number of pairs written, or 0xFFFFFFFFu on output buffer overflow.
uint32_t hex_scan_arm64_vtable_refs_state(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint32_t text_va_lo,
    uint32_t text_va_hi,
    const uint32_t* fn_ranges_ptr,
    uint32_t fn_count,
    const uint64_t* sorted_vt_vas,
    uint32_t vt_count,
    uint32_t* out_pairs,
    uint32_t max_out, uint64_t* state) {
  if (!code_ptr || code_len < 4u || code_len > 0x7FFFFFFFu || !fn_ranges_ptr || fn_count == 0u ||
      !sorted_vt_vas || vt_count == 0u || !out_pairs || max_out == 0u) {
    return 0u;
  }

  const uint64_t text_va =
      static_cast<uint64_t>(text_va_lo) | (static_cast<uint64_t>(text_va_hi) << 32);
  const uint64_t min_vt = sorted_vt_vas[0];
  const uint64_t max_vt = sorted_vt_vas[vt_count - 1u];

  // 16,384-bit (2 KiB) 4 KiB-page Bloom filter on stack (L1-resident, 0 heap).
  constexpr uint32_t BLOOM_WORDS = 256u;
  constexpr uint32_t BLOOM_MASK = (BLOOM_WORDS * 64u) - 1u;
  uint64_t bloom[BLOOM_WORDS];
  __builtin_memset(bloom, 0, sizeof(bloom));
  for (uint32_t i = 0u; i < vt_count; ++i) {
    const uint64_t page = sorted_vt_vas[i] >> 12;
    const uint32_t h = static_cast<uint32_t>((page ^ (page >> 14)) & BLOOM_MASK);
    bloom[h >> 6] |= (1ULL << (h & 63u));
  }

  auto lookup_vt = [&](uint64_t target) -> int32_t {
    if (target < min_vt || target > max_vt) return -1;
    const uint64_t page = target >> 12;
    const uint32_t h = static_cast<uint32_t>((page ^ (page >> 14)) & BLOOM_MASK);
    if (((bloom[h >> 6] >> (h & 63u)) & 1ULL) == 0ULL) return -1;
    return binary_search_u64(sorted_vt_vas, vt_count, target);
  };

  uint64_t adrp_page[32] = {};
  if (state) __builtin_memcpy(adrp_page, state, sizeof(adrp_page));
  uint32_t out_count = 0u;

  for (uint32_t r = 0u; r < fn_count; ++r) {
    const uint32_t f_start = fn_ranges_ptr[r * 2u];
    uint32_t f_end = fn_ranges_ptr[r * 2u + 1u];
    if (f_end > code_len) f_end = code_len;
    if (f_start >= f_end || (f_end - f_start) < 4u) continue;

    const uint32_t limit = f_end - 4u;
    uint32_t active_mask = state && !r ? static_cast<uint32_t>(state[32]) : 0u;
    int32_t last_vt_idx = -1;
    uint32_t o = f_start;

    while (o <= limit) {
      // Fast path when active_mask == 0: skip every non-ADRP/ADR instruction
      // with a single mask+compare `(insn & 0x1f000000u) != 0x10000000u`.
      if (active_mask == 0u) {
        for (;;) {
          const uint32_t insn = read_u32_le(code_ptr + o);
          if ((insn & 0x1f000000u) == 0x10000000u) {
            const uint32_t rd = insn & 31u;
            if (rd < 31u) {
              const uint64_t pc_va = text_va + static_cast<uint64_t>(o);
              const uint32_t raw_imm = (((insn >> 5) & 0x7ffffu) << 2) | ((insn >> 29) & 3u);
              const int64_t imm = static_cast<int64_t>(static_cast<int32_t>(raw_imm << 11) >> 11);
              if ((insn & 0x80000000u) != 0u) {
                // ADRP Xd, #imm
                adrp_page[rd] = (pc_va & ~0xFFFULL) + (static_cast<uint64_t>(imm) << 12);
                active_mask = 1u << rd;
                o += 4u;
                break;
              } else {
                // ADR Xd, #imm (active_mask stays 0)
                const uint64_t target = pc_va + static_cast<uint64_t>(imm);
                const int32_t vt_idx = lookup_vt(target);
                if (vt_idx >= 0 && vt_idx != last_vt_idx) {
                  if (out_count >= max_out) return 0xFFFFFFFFu;
                  out_pairs[out_count * 2u] = r;
                  out_pairs[out_count * 2u + 1u] = static_cast<uint32_t>(vt_idx);
                  out_count += 1u;
                  last_vt_idx = vt_idx;
                }
              }
            }
          }
          o += 4u;
          if (o > limit) break;
        }
        continue;
      }

      const uint32_t insn = read_u32_le(code_ptr + o);

      // ADRP / ADR: bits [28..24] == 10000
      if ((insn & 0x1f000000u) == 0x10000000u) {
        const uint32_t rd = insn & 31u;
        if (rd < 31u) {
          const uint64_t pc_va = text_va + static_cast<uint64_t>(o);
          const uint32_t raw_imm = (((insn >> 5) & 0x7ffffu) << 2) | ((insn >> 29) & 3u);
          const int64_t imm = static_cast<int64_t>(static_cast<int32_t>(raw_imm << 11) >> 11);
          if ((insn & 0x80000000u) != 0u) {
            // ADRP
            adrp_page[rd] = (pc_va & ~0xFFFULL) + (static_cast<uint64_t>(imm) << 12);
            active_mask |= (1u << rd);
          } else {
            // ADR
            const uint64_t target = pc_va + static_cast<uint64_t>(imm);
            const int32_t vt_idx = lookup_vt(target);
            if (vt_idx >= 0 && vt_idx != last_vt_idx) {
              if (out_count >= max_out) return 0xFFFFFFFFu;
              out_pairs[out_count * 2u] = r;
              out_pairs[out_count * 2u + 1u] = static_cast<uint32_t>(vt_idx);
              out_count += 1u;
              last_vt_idx = vt_idx;
            }
            active_mask &= ~(1u << rd);
          }
        }
        o += 4u;
        continue;
      }

      // ADD Xd, Xn, #imm12{, LSL #12}
      if ((insn & 0xff800000u) == 0x91000000u) {
        const uint32_t rd = insn & 31u;
        const uint32_t rn = (insn >> 5) & 31u;
        if (rn < 31u && ((active_mask >> rn) & 1u) != 0u) {
          const uint32_t sh = (insn >> 22) & 1u;
          const uint32_t imm12 = ((insn >> 10) & 0xfffu) << (sh ? 12u : 0u);
          const uint64_t target = adrp_page[rn] + static_cast<uint64_t>(imm12);
          const int32_t vt_idx = lookup_vt(target);
          if (vt_idx >= 0 && vt_idx != last_vt_idx) {
            if (out_count >= max_out) return 0xFFFFFFFFu;
            out_pairs[out_count * 2u] = r;
            out_pairs[out_count * 2u + 1u] = static_cast<uint32_t>(vt_idx);
            out_count += 1u;
            last_vt_idx = vt_idx;
          }
        }
        if (rd < 31u) active_mask &= ~(1u << rd);
        o += 4u;
        continue;
      }

      // Invalidate caller-saved registers (X0-X18) on BL / B / BLR / BR
      const uint32_t op6 = insn & 0xfc000000u;
      const uint32_t br_mask = insn & 0xfffffc1fu;
      if (op6 == 0x94000000u || op6 == 0x14000000u || br_mask == 0xd63f0000u || br_mask == 0xd61f0000u) {
        active_mask &= ~0x7FFFFu;
        o += 4u;
        continue;
      }

      // Clear both destinations for LDP (load pair)
      if ((insn & 0x3e400000u) == 0x28400000u) {
        const uint32_t rt = insn & 31u;
        const uint32_t rt2 = (insn >> 10) & 31u;
        if (rt < 31u) active_mask &= ~(1u << rt);
        if (rt2 < 31u) active_mask &= ~(1u << rt2);
        o += 4u;
        continue;
      }

      // Clear rd for common GPR writes (exact match with JS fallback)
      if ((insn & 0x1f000000u) == 0x18000000u ||
          (insn & 0x3f000000u) == 0x39000000u ||
          (insn & 0x3f400000u) == 0x38400000u ||
          (insn & 0x7f000000u) == 0x52000000u ||
          (insn & 0x7f000000u) == 0x2a000000u ||
          (insn & 0x1f800000u) == 0x11000000u ||
          (insn & 0x1f000000u) == 0x0b000000u ||
          (insn & 0x1fe00000u) == 0x1a800000u) {
        const uint32_t rd = insn & 31u;
        if (rd < 31u) active_mask &= ~(1u << rd);
      }
      o += 4u;
    }
    if (state) {
      __builtin_memcpy(state, adrp_page, sizeof(adrp_page));
      state[32] = active_mask;
    }
  }

  return out_count;
}

HEX_WASM_EXPORT("hex_scan_arm64_vtable_refs")
uint32_t hex_scan_arm64_vtable_refs(
    const uint8_t* code_ptr, uint32_t code_len, uint32_t text_va_lo, uint32_t text_va_hi,
    const uint32_t* fn_ranges_ptr, uint32_t fn_count, const uint64_t* sorted_vt_vas, uint32_t vt_count,
    uint32_t* out_pairs, uint32_t max_out) {
  return hex_scan_arm64_vtable_refs_state(code_ptr,code_len,text_va_lo,text_va_hi,
      fn_ranges_ptr,fn_count,sorted_vt_vas,vt_count,out_pairs,max_out,nullptr);
}

}  // extern "C"
