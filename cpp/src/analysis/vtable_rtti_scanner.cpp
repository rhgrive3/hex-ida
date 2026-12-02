#include <stddef.h>
#include <stdint.h>
#include "hex_abi.hpp"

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
