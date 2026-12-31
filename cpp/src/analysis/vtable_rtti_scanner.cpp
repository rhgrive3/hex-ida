#include <stddef.h>
#include <stdint.h>
#include "hex_abi.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

inline uint32_t read_u32_le(const uint8_t* p) {
  uint32_t v = 0u;
  __builtin_memcpy(&v, p, sizeof(v));
  return v;
}

inline uint64_t read_u64_le(const uint8_t* p) {
  uint64_t v = 0ULL;
  __builtin_memcpy(&v, p, sizeof(v));
  return v;
}

inline void write_u32_le(uint8_t* p, uint32_t v) {
  __builtin_memcpy(p, &v, sizeof(v));
}

inline uint64_t read_ptr_raw(const uint8_t* p, uint32_t ptr_size) {
  return ptr_size == 8u ? read_u64_le(p) : static_cast<uint64_t>(read_u32_le(p));
}

inline uint64_t normalize_ptr(uint64_t raw, bool strip_pac) {
  return strip_pac ? (raw & 0x0000FFFFFFFFFFFFULL) : raw;
}

inline bool is_valid_code_ptr(uint64_t va, uint64_t text_lo, uint64_t text_hi) {
  return va >= text_lo && va < text_hi && ((va & 3ULL) == 0ULL);
}

inline void write_vtable_record(
    uint8_t* out_ptr,
    uint32_t index,
    uint32_t vtable_off,
    uint32_t entry_count,
    int32_t offset_to_top,
    uint32_t out_flags,
    uint64_t rtti_ptr,
    uint64_t first_fn_va) {
  uint8_t* rec = out_ptr + index * 32u;
  write_u32_le(rec + 0u, vtable_off);
  write_u32_le(rec + 4u, entry_count);
  write_u32_le(rec + 8u, static_cast<uint32_t>(offset_to_top));
  write_u32_le(rec + 12u, out_flags);
  write_u32_le(rec + 16u, static_cast<uint32_t>(rtti_ptr & 0xFFFFFFFFULL));
  write_u32_le(rec + 20u, static_cast<uint32_t>(rtti_ptr >> 32));
  write_u32_le(rec + 24u, static_cast<uint32_t>(first_fn_va & 0xFFFFFFFFULL));
  write_u32_le(rec + 28u, static_cast<uint32_t>(first_fn_va >> 32));
}

// DYLD_CHAINED_PTR_64_OFFSET: bit 63 is bind; bits [35:0] are 36-bit target offset.
inline bool decode_chained_offset_64(uint64_t raw, uint64_t image_base, uint64_t& out_va) {
  if ((raw >> 63) != 0ULL) return false;
  if (((raw >> 44) & 0x7FULL) != 0ULL) return false;
  if (((raw >> 36) & 0xFFULL) != 0ULL) return false;
  const uint64_t target = raw & 0xFFFFFFFFFULL;
  if (target == 0ULL) return false;
  if (target > UINT64_MAX - image_base) return false;
  out_va = image_base + target;
  return true;
}

// DYLD_CHAINED_PTR_ARM64E / ARM64E_USERLAND* / ARM64E_KERNEL:
//   bit 63 = auth (1 = authenticated with PAC diversity in [47:32] and 32-bit target in [31:0])
//   bit 62 = bind (1 = external bind; 0 = rebase)
inline bool decode_chained_arm64e(
    uint64_t raw,
    uint64_t image_base,
    uint64_t& out_va,
    bool& out_is_auth) {
  const bool auth = ((raw >> 63) & 1ULL) != 0ULL;
  const bool bind = ((raw >> 62) & 1ULL) != 0ULL;
  if (bind) return false;
  if (auth) {
    // Strip PAC diversity bits [47:32] and upper auth metadata [63:48]; target is 32-bit offset.
    const uint64_t target32 = raw & 0xFFFFFFFFULL;
    if (target32 == 0ULL || target32 > UINT64_MAX - image_base) return false;
    out_va = image_base + target32;
    out_is_auth = true;
    return true;
  }
  // Unauthenticated ARM64E rebase: high8 in [50:43], 43-bit target in [42:0].
  if (((raw >> 43) & 0xFFULL) != 0ULL) return false;
  const uint64_t target43 = raw & 0x7FFFFFFFFFFULL;
  if (target43 == 0ULL) return false;
  if (target43 < image_base) {
    if (target43 > UINT64_MAX - image_base) return false;
    out_va = image_base + target43;
  } else {
    out_va = target43;
  }
  out_is_auth = false;
  return true;
}

inline bool is_chained_bind(uint64_t raw, bool is_arm64e) {
  return is_arm64e ? (((raw >> 62) & 1ULL) != 0ULL) : ((raw >> 63) != 0ULL);
}

inline bool resolve_relative32_va(uint64_t data_va, uint32_t off, int32_t disp, uint64_t& out_va) {
  if (disp == 0) return false;
  const uint64_t uoff = static_cast<uint64_t>(off);
  if (uoff > UINT64_MAX - data_va) return false;
  const uint64_t slot_va = data_va + uoff;
  if (disp < 0) {
    const uint64_t mag = static_cast<uint64_t>(-static_cast<int64_t>(disp));
    if (mag > slot_va) return false;
    out_va = slot_va - mag;
  } else {
    const uint64_t pos = static_cast<uint64_t>(disp);
    if (pos > UINT64_MAX - slot_va) return false;
    out_va = slot_va + pos;
  }
  return true;
}

inline bool check_abs_rtti_header(
    const uint8_t* data_ptr,
    uint32_t vtable_off,
    uint32_t ptr_size,
    bool strip_pac,
    uint64_t text_lo,
    uint64_t text_hi,
    int32_t& out_offset_to_top,
    uint64_t& out_rtti_ptr) {
  if (vtable_off < 2u * ptr_size) return false;
  const int64_t off_top = (ptr_size == 8u)
      ? static_cast<int64_t>(read_u64_le(data_ptr + (vtable_off - 16u)))
      : static_cast<int64_t>(static_cast<int32_t>(read_u32_le(data_ptr + (vtable_off - 8u))));
  const uint64_t rtti_raw = read_ptr_raw(data_ptr + (vtable_off - ptr_size), ptr_size);
  const uint64_t rtti_ptr = normalize_ptr(rtti_raw, strip_pac);

  const bool top_ok = (off_top >= -0x100000LL) && (off_top <= 0LL);
  const bool rtti_ok = (rtti_ptr != 0ULL) &&
                       ((rtti_ptr % static_cast<uint64_t>(ptr_size)) == 0ULL) &&
                       !(rtti_ptr >= text_lo && rtti_ptr < text_hi);
  if (top_ok && rtti_ok) {
    out_offset_to_top = static_cast<int32_t>(off_top);
    out_rtti_ptr = rtti_ptr;
    return true;
  }
  return false;
}

inline bool check_chained_rtti_header(
    const uint8_t* data_ptr,
    uint32_t vtable_off,
    uint64_t image_base,
    bool is_arm64e_chained,
    uint64_t text_lo,
    uint64_t text_hi,
    int32_t& out_offset_to_top,
    uint64_t& out_rtti_ptr) {
  if (vtable_off < 16u) return false;
  const int64_t off_top = static_cast<int64_t>(read_u64_le(data_ptr + (vtable_off - 16u)));
  const uint64_t rtti_raw = read_u64_le(data_ptr + (vtable_off - 8u));
  uint64_t rtti_ptr = 0ULL;
  bool dummy_auth = false;
  const bool decoded = is_arm64e_chained
      ? decode_chained_arm64e(rtti_raw, image_base, rtti_ptr, dummy_auth)
      : decode_chained_offset_64(rtti_raw, image_base, rtti_ptr);
  const bool top_ok = (off_top >= -0x100000LL) && (off_top <= 0LL);
  const bool rtti_ok = decoded &&
                       ((rtti_ptr & 7ULL) == 0ULL) &&
                       !(rtti_ptr >= text_lo && rtti_ptr < text_hi);
  if (top_ok && rtti_ok) {
    out_offset_to_top = static_cast<int32_t>(off_top);
    out_rtti_ptr = rtti_ptr;
    return true;
  }
  return false;
}

inline bool check_rel32_rtti_header(
    const uint8_t* data_ptr,
    uint32_t vtable_off,
    uint64_t data_va,
    uint64_t text_lo,
    uint64_t text_hi,
    int32_t& out_offset_to_top,
    uint64_t& out_rtti_ptr) {
  if (vtable_off < 8u) return false;
  const int32_t off_top = static_cast<int32_t>(read_u32_le(data_ptr + (vtable_off - 8u)));
  const int32_t rtti_disp = static_cast<int32_t>(read_u32_le(data_ptr + (vtable_off - 4u)));
  uint64_t rtti_ptr = 0ULL;
  const bool top_ok = (off_top >= -0x100000) && (off_top <= 0);
  const bool rtti_ok = resolve_relative32_va(data_va, vtable_off - 4u, rtti_disp, rtti_ptr) &&
                       (rtti_ptr != 0ULL) &&
                       ((rtti_ptr & 3ULL) == 0ULL) &&
                       !(rtti_ptr >= text_lo && rtti_ptr < text_hi);
  if (top_ok && rtti_ok) {
    out_offset_to_top = off_top;
    out_rtti_ptr = rtti_ptr;
    return true;
  }
  return false;
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_scan_vtables")
uint32_t hex_scan_vtables(
    const uint8_t* data_ptr,
    uint32_t data_len,
    uint32_t text_lo_lo,
    uint32_t text_lo_hi,
    uint32_t text_hi_lo,
    uint32_t text_hi_hi,
    uint32_t ptr_size,
    uint32_t in_flags,
    uint8_t* out_ptr,
    uint32_t max_out) {
  const uint64_t text_lo =
      static_cast<uint64_t>(text_lo_lo) | (static_cast<uint64_t>(text_lo_hi) << 32);
  const uint64_t text_hi =
      static_cast<uint64_t>(text_hi_lo) | (static_cast<uint64_t>(text_hi_hi) << 32);

  if (data_ptr == nullptr || out_ptr == nullptr || max_out == 0u ||
      (ptr_size != 4u && ptr_size != 8u) || data_len < ptr_size * 2u ||
      text_hi <= text_lo) {
    return 0u;
  }

  const bool strip_pac = ((in_flags & 1u) != 0u) && (ptr_size == 8u);
  const uint32_t last_start = data_len - ptr_size * 2u;
  const uint32_t last_slot = data_len - ptr_size;

  uint32_t off = 0u;
  uint32_t count = 0u;

  while (off <= last_start && count < max_out) {
    const uint64_t raw0 = read_ptr_raw(data_ptr + off, ptr_size);
    const uint64_t va0 = normalize_ptr(raw0, strip_pac);
    if (!is_valid_code_ptr(va0, text_lo, text_hi)) {
      off += ptr_size;
      continue;
    }

    int32_t out_offset_to_top = 0;
    uint64_t out_rtti_ptr = 0ULL;
    const bool has_rtti = check_abs_rtti_header(
        data_ptr, off, ptr_size, strip_pac, text_lo, text_hi, out_offset_to_top, out_rtti_ptr);

    uint32_t entry_count = 1u;
    bool pac_stripped = strip_pac && ((raw0 >> 48) != 0ULL);
    uint32_t run_end = off + ptr_size;

    while (run_end <= last_slot) {
      const uint64_t raw_i = read_ptr_raw(data_ptr + run_end, ptr_size);
      const uint64_t va_i = normalize_ptr(raw_i, strip_pac);
      if (is_valid_code_ptr(va_i, text_lo, text_hi)) {
        if (strip_pac && ((raw_i >> 48) != 0ULL)) {
          pac_stripped = true;
        }
        entry_count += 1u;
        run_end += ptr_size;
        continue;
      }
      // Allow an interior null/pure-virtual sentinel slot inside an RTTI-confirmed vtable
      // when immediately followed by a valid code pointer (never absorb trailing zeros).
      if (has_rtti && raw_i == 0ULL && run_end + ptr_size <= last_slot) {
        const uint64_t raw_next = read_ptr_raw(data_ptr + run_end + ptr_size, ptr_size);
        const uint64_t va_next = normalize_ptr(raw_next, strip_pac);
        if (is_valid_code_ptr(va_next, text_lo, text_hi)) {
          entry_count += 1u;
          run_end += ptr_size;
          continue;
        }
      }
      break;
    }

    if (entry_count >= 3u || (entry_count == 2u && has_rtti)) {
      const uint32_t out_flags = (has_rtti ? 1u : 0u) | (pac_stripped ? 2u : 0u);
      write_vtable_record(out_ptr, count, off, entry_count, out_offset_to_top, out_flags, out_rtti_ptr, va0);
      count += 1u;
    }

    off = run_end;
  }

  return count;
}

HEX_WASM_EXPORT("hex_scan_vtables_ext")
uint32_t hex_scan_vtables_ext(
    const uint8_t* data_ptr,
    uint32_t data_len,
    uint32_t text_lo_lo,
    uint32_t text_lo_hi,
    uint32_t text_hi_lo,
    uint32_t text_hi_hi,
    uint32_t image_base_lo,
    uint32_t image_base_hi,
    uint32_t data_va_lo,
    uint32_t data_va_hi,
    uint32_t ptr_size,
    uint32_t in_flags,
    uint8_t* out_ptr,
    uint32_t max_out) {
  const uint64_t text_lo =
      static_cast<uint64_t>(text_lo_lo) | (static_cast<uint64_t>(text_lo_hi) << 32);
  const uint64_t text_hi =
      static_cast<uint64_t>(text_hi_lo) | (static_cast<uint64_t>(text_hi_hi) << 32);
  const uint64_t image_base =
      static_cast<uint64_t>(image_base_lo) | (static_cast<uint64_t>(image_base_hi) << 32);
  const uint64_t data_va =
      static_cast<uint64_t>(data_va_lo) | (static_cast<uint64_t>(data_va_hi) << 32);

  if (data_ptr == nullptr || out_ptr == nullptr || max_out == 0u ||
      (ptr_size != 4u && ptr_size != 8u) || text_hi <= text_lo) {
    return 0u;
  }

  const uint32_t min_len = ((in_flags & 4u) != 0u && data_va > 0ULL) ? 8u : (ptr_size * 2u);
  if (data_len < min_len) {
    return 0u;
  }

  const bool strip_pac = ((in_flags & 1u) != 0u) && (ptr_size == 8u);
  const bool is_arm64e_chained = (in_flags & 8u) != 0u;
  uint32_t count = 0u;

  // Pass 1: absolute pointers (identical to hex_scan_vtables)
  if (data_len >= ptr_size * 2u && count < max_out) {
    const uint32_t last_start = data_len - ptr_size * 2u;
    const uint32_t last_slot = data_len - ptr_size;
    uint32_t off = 0u;

    while (off <= last_start && count < max_out) {
      const uint64_t raw0 = read_ptr_raw(data_ptr + off, ptr_size);
      const uint64_t va0 = normalize_ptr(raw0, strip_pac);
      if (!is_valid_code_ptr(va0, text_lo, text_hi)) {
        off += ptr_size;
        continue;
      }

      int32_t out_offset_to_top = 0;
      uint64_t out_rtti_ptr = 0ULL;
      const bool has_rtti = check_abs_rtti_header(
          data_ptr, off, ptr_size, strip_pac, text_lo, text_hi, out_offset_to_top, out_rtti_ptr);

      uint32_t entry_count = 1u;
      bool pac_stripped = strip_pac && ((raw0 >> 48) != 0ULL);
      uint32_t run_end = off + ptr_size;

      while (run_end <= last_slot) {
        const uint64_t raw_i = read_ptr_raw(data_ptr + run_end, ptr_size);
        const uint64_t va_i = normalize_ptr(raw_i, strip_pac);
        if (is_valid_code_ptr(va_i, text_lo, text_hi)) {
          if (strip_pac && ((raw_i >> 48) != 0ULL)) {
            pac_stripped = true;
          }
          entry_count += 1u;
          run_end += ptr_size;
          continue;
        }
        if (has_rtti && raw_i == 0ULL && run_end + ptr_size <= last_slot) {
          const uint64_t raw_next = read_ptr_raw(data_ptr + run_end + ptr_size, ptr_size);
          const uint64_t va_next = normalize_ptr(raw_next, strip_pac);
          if (is_valid_code_ptr(va_next, text_lo, text_hi)) {
            entry_count += 1u;
            run_end += ptr_size;
            continue;
          }
        }
        break;
      }

      if (entry_count >= 3u || (entry_count == 2u && has_rtti)) {
        const uint32_t out_flags = (has_rtti ? 1u : 0u) | (pac_stripped ? 2u : 0u);
        write_vtable_record(out_ptr, count, off, entry_count, out_offset_to_top, out_flags, out_rtti_ptr, va0);
        count += 1u;
      }

      off = run_end;
    }
  }

  // Pass 2: DYLD_CHAINED_PTR_64_OFFSET (in_flags & 2) or DYLD_CHAINED_PTR_ARM64E* (in_flags & 8)
  if (((in_flags & 2u) != 0u || is_arm64e_chained) &&
      ptr_size == 8u && image_base > 0ULL && data_len >= 16u && count < max_out) {
    const uint32_t last_start = data_len - 16u;
    const uint32_t last_slot = data_len - 8u;
    uint32_t off = 0u;

    auto decode_chained_slot = [&](uint64_t raw, uint64_t& out_va, bool& out_is_auth) -> bool {
      out_is_auth = false;
      const bool ok = is_arm64e_chained
          ? decode_chained_arm64e(raw, image_base, out_va, out_is_auth)
          : decode_chained_offset_64(raw, image_base, out_va);
      if (!ok || !is_valid_code_ptr(out_va, text_lo, text_hi)) return false;
      if (is_valid_code_ptr(normalize_ptr(raw, strip_pac), text_lo, text_hi)) return false;
      return true;
    };

    while (off <= last_start && count < max_out) {
      const uint64_t raw0 = read_u64_le(data_ptr + off);
      uint64_t va0 = 0ULL;
      bool auth0 = false;
      if (!decode_chained_slot(raw0, va0, auth0)) {
        off += 8u;
        continue;
      }

      int32_t out_offset_to_top = 0;
      uint64_t out_rtti_ptr = 0ULL;
      const bool has_rtti = check_chained_rtti_header(
          data_ptr, off, image_base, is_arm64e_chained, text_lo, text_hi, out_offset_to_top, out_rtti_ptr);

      uint32_t entry_count = 1u;
      bool pac_stripped = auth0;
      uint32_t run_end = off + 8u;

      while (run_end <= last_slot) {
        const uint64_t raw_i = read_u64_le(data_ptr + run_end);
        uint64_t va_i = 0ULL;
        bool auth_i = false;
        if (decode_chained_slot(raw_i, va_i, auth_i)) {
          if (auth_i) pac_stripped = true;
          entry_count += 1u;
          run_end += 8u;
          continue;
        }
        // Allow __cxa_pure_virtual imported bind slots (or single null slot with RTTI)
        // when followed by a valid chained code pointer.
        if (is_chained_bind(raw_i, is_arm64e_chained)) {
          uint32_t probe = run_end + 8u;
          uint32_t skipped = 1u;
          bool bridged = false;
          while (probe <= last_slot && skipped <= 8u) {
            const uint64_t rp = read_u64_le(data_ptr + probe);
            uint64_t vp = 0ULL;
            bool ap = false;
            if (decode_chained_slot(rp, vp, ap)) {
              bridged = true;
              break;
            }
            if (!is_chained_bind(rp, is_arm64e_chained)) break;
            probe += 8u;
            skipped += 1u;
          }
          if (bridged) {
            entry_count += skipped;
            run_end = probe;
            continue;
          }
        } else if (has_rtti && raw_i == 0ULL && run_end + 8u <= last_slot) {
          const uint64_t raw_next = read_u64_le(data_ptr + run_end + 8u);
          uint64_t va_next = 0ULL;
          bool auth_next = false;
          if (decode_chained_slot(raw_next, va_next, auth_next)) {
            entry_count += 1u;
            run_end += 8u;
            continue;
          }
        }
        break;
      }

      if (entry_count >= 3u || (entry_count == 2u && has_rtti)) {
        const uint32_t out_flags = (has_rtti ? 1u : 0u) | (pac_stripped ? 2u : 0u) | 4u;
        write_vtable_record(out_ptr, count, off, entry_count, out_offset_to_top, out_flags, out_rtti_ptr, va0);
        count += 1u;
      }

      off = run_end;
    }
  }

  // Pass 3: 32-bit relative vtables (out_flags |= 8u)
  if ((in_flags & 4u) != 0u && data_va > 0ULL && data_len >= 8u && count < max_out) {
    const uint32_t last_start = data_len - 8u;
    const uint32_t last_slot = data_len - 4u;
    uint32_t off = 0u;

    while (off <= last_start && count < max_out) {
      const int32_t disp0 = static_cast<int32_t>(read_u32_le(data_ptr + off));
      uint64_t va0 = 0ULL;
      if (!resolve_relative32_va(data_va, off, disp0, va0) ||
          !is_valid_code_ptr(va0, text_lo, text_hi)) {
        off += 4u;
        continue;
      }

      int32_t out_offset_to_top = 0;
      uint64_t out_rtti_ptr = 0ULL;
      const bool has_rtti = check_rel32_rtti_header(
          data_ptr, off, data_va, text_lo, text_hi, out_offset_to_top, out_rtti_ptr);

      uint32_t entry_count = 1u;
      uint32_t run_end = off + 4u;

      while (run_end <= last_slot) {
        const int32_t disp_i = static_cast<int32_t>(read_u32_le(data_ptr + run_end));
        uint64_t va_i = 0ULL;
        if (resolve_relative32_va(data_va, run_end, disp_i, va_i) &&
            is_valid_code_ptr(va_i, text_lo, text_hi)) {
          entry_count += 1u;
          run_end += 4u;
          continue;
        }
        if (has_rtti && disp_i == 0 && run_end + 4u <= last_slot) {
          const int32_t disp_next = static_cast<int32_t>(read_u32_le(data_ptr + run_end + 4u));
          uint64_t va_next = 0ULL;
          if (resolve_relative32_va(data_va, run_end + 4u, disp_next, va_next) &&
              is_valid_code_ptr(va_next, text_lo, text_hi)) {
            entry_count += 1u;
            run_end += 4u;
            continue;
          }
        }
        break;
      }

      if (entry_count >= 3u || (entry_count == 2u && has_rtti)) {
        const uint32_t out_flags = (has_rtti ? 1u : 0u) | 8u;
        write_vtable_record(out_ptr, count, off, entry_count, out_offset_to_top, out_flags, out_rtti_ptr, va0);
        count += 1u;
      }

      off = run_end;
    }
  }

  return count;
}

}  // extern "C"

// REG-LOADER-VTABLES-WASM (tests/loader-cxx-vtables-wasm.test.mjs): vtables
// proved by the loader's own columns. js/analysis/cxx/loader-vtables.js is the
// manual-mode twin and explains the rule: [offset-to-top, &typeinfo, function...].
namespace {

constexpr uint32_t kLoaderHeaderWords = 16u;
constexpr uint32_t kNoResume = 0xFFFFFFFFu;

bool valid_loader_packet(const void* block, uint32_t bytes) {
  const uintptr_t addr = reinterpret_cast<uintptr_t>(block);
  if (addr == 0u || (addr & 7u) != 0u || (bytes & 7u) != 0u ||
      bytes < kLoaderHeaderWords * 4u || bytes > 8u * 1024u * 1024u) return false;
#if defined(HEX_UNIFIED_WASM)
  const auto* arena = hex::runtime::shared_scratch_arena();
  const uintptr_t base = reinterpret_cast<uintptr_t>(arena->base());
  return addr >= base && bytes <= arena->used() && addr - base <= arena->used() - bytes;
#elif defined(__wasm__)
  return static_cast<uint64_t>(addr) + bytes <= static_cast<uint64_t>(__builtin_wasm_memory_size(0)) * 65536u;
#else
  return true;
#endif
}

struct AddressSet {
  const uint64_t* rows;
  uint32_t count;
  bool ascending() const {
    for (uint32_t i = 1u; i < count; ++i) if (rows[i] <= rows[i - 1u]) return false;
    return true;
  }
  bool has(uint64_t value) const {
    if (count == 0u || value < rows[0] || value > rows[count - 1u]) return false;
    uint32_t lo = 0u, hi = count;
    while (lo < hi) {
      const uint32_t mid = lo + (hi - lo) / 2u;
      if (rows[mid] < value) lo = mid + 1u; else hi = mid;
    }
    return lo < count && rows[lo] == value;
  }
};

struct LoaderScan {
  const uint8_t* data;
  uint32_t len, width;
  uint64_t va, text_lo, text_hi, image_base;
  AddressSet typeinfos, imported;
  bool last;
  uint8_t* out;
  uint32_t cap, count = 0u, resume = kNoResume;

  bool code(uint64_t v) const { return v >= text_lo && v < text_hi; }
  uint64_t word(uint32_t at) const { return read_ptr_raw(data + at, width); }
  // Chained fixups keep the link to the next word in the high bits. A target
  // is an address (DYLD_CHAINED_PTR_64) or an offset from the image base.
  uint64_t decode(uint64_t raw, bool offset) const {
    if (!offset) return width == 8u ? raw & 0x0000FFFFFFFFFFFFULL : raw;
    return (raw >> 63) != 0ULL || ((raw >> 36) & 0x7FFFULL) != 0ULL ? 0ULL
      : image_base + (raw & 0xFFFFFFFFFULL);
  }

  /** `at` holds the typeinfo pointer. False: the packet ends inside the table. */
  bool read(uint32_t at, uint64_t typeinfo, bool offset) {
    const int64_t top = width == 8u ? static_cast<int64_t>(read_u64_le(data + at - width))
      : static_cast<int32_t>(read_u32_le(data + at - width));
    if (top > 0 || top < -0x100000) return true;
    uint32_t entries = 0u, empty = 0u, slot = at + width;
    uint64_t first = 0ULL;
    for (; empty <= 8u; slot += width) {
      if (slot > len - width) {
        if (!last) { resume = at - width; return false; }
        break;
      }
      const uint64_t address = va + slot;
      if (typeinfos.has(address)) break;
      const uint64_t raw = word(slot), target = decode(raw, offset);
      if (code(target)) {
        if (first == 0ULL) first = target;
      } else if (!imported.has(address)) {
        if (raw != 0ULL) break;
        ++empty;
        continue;
      }
      entries = (slot - at) / width;
      empty = 0u;
    }
    if (entries == 0u) return true;
    if (count == cap) { resume = at - width; return false; }
    write_vtable_record(out, count++, at + width, entries, static_cast<int32_t>(top),
                        offset ? 5u : 1u, typeinfo, first);
    return true;
  }
};

/** Header: [len, width, flags, cap, va, textLo, textHi, imageBase (u64), count, resume]. */
bool scan_loader_tables(uint32_t* p, uint32_t bytes, uint32_t slot_count,
                        uint32_t typeinfo_count, uint32_t imported_count) {
  const uint32_t len = p[0], width = p[1], flags = p[2], cap = p[3];
  if ((width != 4u && width != 8u) || flags > 7u || len < width) return false;
  const uint64_t columns = static_cast<uint64_t>(slot_count) + typeinfo_count + imported_count;
  const uint64_t facts = kLoaderHeaderWords * 4u + 8ULL * columns;
  const uint64_t data = facts + ((static_cast<uint64_t>(slot_count) + 7u) & ~7ULL);
  const uint64_t out = data + ((static_cast<uint64_t>(len) + 7u) & ~7ULL);
  if (out + 32ULL * cap != bytes) return false;
  auto* base = reinterpret_cast<uint8_t*>(p);
  const auto* wide = reinterpret_cast<const uint64_t*>(p);
  const AddressSet slots{wide + 8, slot_count};
  LoaderScan scan{base + data, len, width, wide[2], wide[3], wide[4], wide[5],
    {slots.rows + slot_count, typeinfo_count}, {slots.rows + slot_count + typeinfo_count, imported_count},
    (flags & 2u) != 0u, base + out, cap};
  if (!slots.ascending() || !scan.typeinfos.ascending() || !scan.imported.ascending()) return false;

  if ((flags & 1u) != 0u) {
    // The C++ runtime is linked in. Only relocated words can point to a
    // typeinfo, and the host looked up whether that is [relocated, relocated name].
    for (uint32_t i = 0u; i < slot_count; ++i) {
      const uint64_t place = slots.rows[i] - scan.va;
      if (slots.rows[i] < scan.va || place > len - width) return false;
      const uint32_t at = static_cast<uint32_t>(place);
      if (at < width || at % width != 0u) continue;
      const uint64_t typeinfo = scan.word(at);
      if (typeinfo == 0ULL || typeinfo % width != 0ULL || scan.code(typeinfo)) continue;
      if (base[facts + i] == 0u) continue;
      if (slots.has(slots.rows[i] - width)) continue;
      if (!scan.read(at, typeinfo, false)) break;
    }
  } else {
    for (uint32_t at = width; at <= len - width; at += width) {
      const uint64_t raw = scan.word(at);
      if (raw == 0ULL) continue;
      // REG-LOADER-VTABLES-REL: a REL relative word needs no correction, so it
      // has no slot. The column only rules tables out here.
      const uint64_t direct = scan.decode(raw, false);
      bool more = true;
      if (scan.typeinfos.has(direct)) {
        if (!slots.has(scan.va + at - width)) more = scan.read(at, direct, false);
      } else if (width == 8u && (flags & 4u) == 0u) {
        const uint64_t chained = scan.decode(raw, true);
        if (scan.typeinfos.has(chained)) more = scan.read(at, chained, true);
      }
      if (!more) break;
    }
  }
  p[12] = scan.count;
  p[13] = scan.resume;
  return true;
}

/**
 * Prefer loader tables over scanned runs that overlap them. Rows are
 * [offset, bytes]; the answer lists row indexes, bit 31 marks a loader table.
 */
bool merge_loader_tables(uint32_t* p, uint32_t bytes, uint32_t scanned, uint32_t known, uint32_t flags) {
  const uint64_t rows = static_cast<uint64_t>(scanned) + known;
  if (flags > 3u || kLoaderHeaderWords * 4ULL + 8ULL * rows + ((4ULL * rows + 7u) & ~7ULL) != bytes) return false;
  const bool more_scanned = (flags & 1u) != 0u, more_known = (flags & 2u) != 0u;
  const uint32_t *a = p + kLoaderHeaderWords, *b = a + 2u * scanned;
  uint32_t* out = p + kLoaderHeaderWords + 2u * rows;
  uint32_t i = 0u, j = 0u, n = 0u;
  for (; i < scanned; ++i) {
    while (j < known && static_cast<uint64_t>(b[2u * j]) + b[2u * j + 1u] <= a[2u * i]) out[n++] = j++ | 0x80000000u;
    if (j == known && more_known) break;
    if (j < known && b[2u * j] < static_cast<uint64_t>(a[2u * i]) + a[2u * i + 1u]) continue;
    out[n++] = i;
  }
  if (i == scanned && !more_scanned) while (j < known) out[n++] = j++ | 0x80000000u;
  p[0] = i;
  p[1] = j;
  p[2] = n;
  return true;
}

}  // namespace

extern "C" HEX_WASM_EXPORT("hex_loader_vtables")
HexStatus hex_loader_vtables(uint32_t* p, uint32_t bytes, uint32_t op, uint32_t a, uint32_t b, uint32_t c) {
  if (!valid_loader_packet(p, bytes)) return HEX_ERR_INVALID_ARG;
  const bool ok = op == 0u ? scan_loader_tables(p, bytes, a, b, c)
    : op == 1u && merge_loader_tables(p, bytes, a, b, c);
  return ok ? HEX_OK : HEX_ERR_INVALID_ARG;
}
