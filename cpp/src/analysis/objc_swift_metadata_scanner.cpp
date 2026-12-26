#include <stddef.h>
#include <stdint.h>
#include "hex_abi.hpp"
#include "arm64_insn_bits.hpp"

namespace {

constexpr uint32_t kMaxSwiftThunkBatch = 1024u;
constexpr uint32_t kMaxSwiftVtableBatch = 2048u;
constexpr uint32_t kMaxStubRanges = 1024u;

inline uint16_t read_u16_le(const uint8_t* p) {
  return static_cast<uint16_t>(p[0])
      | static_cast<uint16_t>(static_cast<uint16_t>(p[1]) << 8);
}

inline uint32_t read_u32_le(const uint8_t* p) {
  return static_cast<uint32_t>(p[0])
      | (static_cast<uint32_t>(p[1]) << 8)
      | (static_cast<uint32_t>(p[2]) << 16)
      | (static_cast<uint32_t>(p[3]) << 24);
}

inline uint64_t read_u64_le(const uint8_t* p) {
  const uint64_t lo = static_cast<uint64_t>(read_u32_le(p));
  const uint64_t hi = static_cast<uint64_t>(read_u32_le(p + 4));
  return lo | (hi << 32);
}

inline void write_u16_le(uint8_t* p, uint16_t v) {
  p[0] = static_cast<uint8_t>(v & 0xFFu);
  p[1] = static_cast<uint8_t>((v >> 8) & 0xFFu);
}

inline void write_u32_le(uint8_t* p, uint32_t v) {
  p[0] = static_cast<uint8_t>(v & 0xFFu);
  p[1] = static_cast<uint8_t>((v >> 8) & 0xFFu);
  p[2] = static_cast<uint8_t>((v >> 16) & 0xFFu);
  p[3] = static_cast<uint8_t>((v >> 24) & 0xFFu);
}

inline bool resolve_rel32_va(uint64_t sec_va, uint32_t off, int32_t disp, uint64_t& out_va) {
  if (disp == 0) return false;
  const uint64_t uoff = static_cast<uint64_t>(off);
  if (uoff > UINT64_MAX - sec_va) return false;
  const uint64_t slot_va = sec_va + uoff;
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

inline bool resolve_arm64_b26(uint64_t pc, uint32_t w, bool is_arm64_32, uint64_t& out_target) {
  const uint32_t imm26 = w & 0x03FFFFFFu;
  uint64_t target = 0ULL;
  if ((imm26 & 0x02000000u) != 0u) {
    // Negative 26-bit displacement via subtraction (zero signed-shift UB)
    const uint64_t mag_insns = static_cast<uint64_t>((1u << 26) - imm26);
    const uint64_t mag_bytes = mag_insns << 2;
    if (mag_bytes > pc) return false;
    target = pc - mag_bytes;
  } else {
    const uint64_t pos_bytes = static_cast<uint64_t>(imm26) << 2;
    if (pos_bytes > UINT64_MAX - pc) return false;
    target = pc + pos_bytes;
  }
  if (is_arm64_32 && target > 0xFFFFFFFFULL) return false;
  out_target = target;
  return true;
}

inline bool is_arm64_ret_insn(uint32_t w) {
  return w == 0xD65F03C0u ||  // ret (x30)
         w == 0xD65F0BFFu ||  // retaa
         w == 0xD65F0FFFu ||  // retab
         (w & 0xFFFFFC1Fu) == 0xD65F0000u;
}

inline bool is_arm64_cond_or_indirect_branch(uint32_t w) {
  // B.cond
  if ((w & 0xFF000010u) == 0x54000000u) return true;
  // CBZ / CBNZ
  if ((w & 0x7E000000u) == 0x34000000u) return true;
  // TBZ / TBNZ
  if ((w & 0x7E000000u) == 0x36000000u) return true;
  // BR / BLR
  if ((w & 0xFFFFFC1Fu) == 0xD61F0000u || (w & 0xFFFFFC1Fu) == 0xD63F0000u) return true;
  // BRAA / BRAB / BLRAA / BLRAB / BRAAZ / BRABZ / BLRAAZ / BLRABZ
  if ((w & 0xFEFFF800u) == 0xD61F0800u || (w & 0xFEFFF800u) == 0xD63F0800u) return true;
  return false;
}

// B3-005 (test_swift_register_tracking): BL; MOV X0,#0; RET returns
// zero, not the callee result. Only accept an actual frame epilogue.
inline bool witness_epilogue(uint32_t w) {
  if (w == 0xd503201fu || w == 0xd50323bfu || w == 0xd50323ffu) return true; // NOP, AUTI*SP
  if ((w & 0xff8003ffu) == 0x910003ffu || (w & 0xff8003ffu) == 0xd10003bfu ||
      w == 0x910003bfu) return true; // restore SP
  const auto mem = hex::arm64::decode_imm_mem(w);
  if (mem.valid) {
    return !mem.is_store && mem.rn == 31u && (mem.is_float ? mem.rt >= 8u : mem.rt >= 19u);
  }
  if ((w & 0x3a4003e0u) != 0x284003e0u) return false;
  const uint32_t first = (w & 0x04000000u) ? 8u : 19u;
  return (w & 31u) >= first && ((w >> 10) & 31u) >= first;
}

// Detect LDR/LDP/LDUR/ADD|SUB (imm) using self reg (x0 or x19) as base (inline deinit indicator)
inline bool is_self_read_or_offset_insn(uint32_t w) {
  const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
  if (rn != 0u && rn != 19u) return false;
  // LDR (unsigned imm): bit 22..23 != 0 (exclude 128-bit SIMD STR Qt: 0x3D800000)
  if ((w & 0x3B000000u) == 0x39000000u && (((w >> 22) & 3u) != 0u) &&
      (w & 0xFFC00000u) != 0x3D800000u) return true;
  // LDUR (unscaled imm): bit 22..23 != 0 (exclude 128-bit SIMD STUR Qt: 0x3C800000)
  if ((w & 0x3B200C00u) == 0x38000000u && (((w >> 22) & 3u) != 0u) &&
      (w & 0xFFE00C00u) != 0x3C800000u) return true;
  // LDP (load pair): bit 22 == 1
  if ((w & 0x3A400000u) == 0x28400000u) return true;
  // ADD / SUB (immediate): 0x11000000 / 0x51000000 (32/64-bit)
  if ((w & 0x1F800000u) == 0x11000000u) return true;
  return false;
}

// Detect STR/STP/STUR/STLR using allocated object reg (x0 or x20) as base (inline init indicator)
inline bool is_alloc_store_insn(uint32_t w) {
  const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
  if (rn != 0u && rn != 20u) return false;
  // STR (unsigned imm): bit 22..23 == 0, plus 128-bit SIMD STR Qt (0x3D800000)
  if ((w & 0x3B000000u) == 0x39000000u &&
      ((((w >> 22) & 3u) == 0u) || (w & 0xFFC00000u) == 0x3D800000u)) return true;
  // STUR (unscaled imm): bit 22..23 == 0, plus 128-bit SIMD STUR Qt (0x3C800000)
  if ((w & 0x3B200C00u) == 0x38000000u &&
      ((((w >> 22) & 3u) == 0u) || (w & 0xFFE00C00u) == 0x3C800000u)) return true;
  // STP (store pair): bit 22 == 0
  if ((w & 0x3A400000u) == 0x28000000u) return true;
  // STLR / STLRB / STLRH (store-release): (w & 0x3FFFFC00) == 0x089FFC00
  if ((w & 0x3FFFFC00u) == 0x089FFC00u) return true;
  return false;
}

inline bool va_in_stub_ranges(
    uint64_t va,
    const uint8_t* stub_ranges_ptr,
    uint32_t stub_range_count) {
  if (stub_ranges_ptr == nullptr || stub_range_count == 0u) return false;
  for (uint32_t i = 0u; i < stub_range_count; ++i) {
    const uint8_t* r = stub_ranges_ptr + i * 16u;
    const uint64_t lo = read_u64_le(r + 0u);
    const uint64_t hi = read_u64_le(r + 8u);
    if (va >= lo && va < hi) return true;
  }
  return false;
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_scan_objc_ptr_list")
uint32_t hex_scan_objc_ptr_list(
    const uint8_t* data_ptr,
    uint32_t data_len,
    uint32_t image_base_lo,
    uint32_t image_base_hi,
    uint32_t in_flags,
    uint8_t* out_ptr,
    uint32_t max_out) {
  if (data_ptr == nullptr || out_ptr == nullptr || max_out == 0u || data_len < 8u) {
    return 0u;
  }

  const uint64_t image_base =
      static_cast<uint64_t>(image_base_lo) | (static_cast<uint64_t>(image_base_hi) << 32);
  const bool strip_pac = (in_flags & 1u) != 0u;
  const bool allow_chained_offset = (in_flags & 2u) != 0u;
  const bool allow_chained_vmaddr = (in_flags & 4u) != 0u;
  const bool allow_chained_arm64e = (in_flags & 8u) != 0u;
  const bool any_chained = (in_flags & 6u) != 0u;

  const uint32_t slots = data_len >> 3;
  uint32_t count = 0u;

  for (uint32_t i = 0u; i < slots && count < max_out; ++i) {
    const uint32_t off = i << 3;
    const uint64_t raw = read_u64_le(data_ptr + off);
    if (raw == 0ULL) {
      continue;
    }

    uint64_t va = 0ULL;
    uint32_t out_flags = 0u;

    if (allow_chained_arm64e) {
      // DYLD_CHAINED_PTR_ARM64E / ARM64E_USERLAND* / ARM64E_KERNEL:
      // bit 63 = auth, bit 62 = bind (NOT bit 63).
      const bool auth = ((raw >> 63) & 1ULL) != 0ULL;
      const bool bind = ((raw >> 62) & 1ULL) != 0ULL;
      if (bind) {
        continue;
      }
      if (auth) {
        // Authenticated rebase: 32-bit target offset in [31:0]; strip PAC diversity [47:32].
        const uint64_t target32 = raw & 0xFFFFFFFFULL;
        if (image_base == 0ULL || target32 == 0ULL || target32 > UINT64_MAX - image_base) {
          continue;
        }
        va = image_base + target32;
        out_flags = 3u;  // bit 0 = PAC stripped, bit 1 = chained offset
      } else {
        // Unauthenticated ARM64E rebase: high8 in [50:43], 43-bit target in [42:0].
        const bool high8_zero = ((raw >> 43) & 0xFFULL) == 0ULL;
        const uint64_t target43 = raw & 0x7FFFFFFFFFFULL;
        if (allow_chained_offset && image_base > 0ULL &&
            high8_zero && target43 != 0ULL &&
            target43 < image_base && target43 <= UINT64_MAX - image_base) {
          va = image_base + target43;
          out_flags = 2u;
        } else if (allow_chained_vmaddr &&
                   high8_zero && target43 != 0ULL &&
                   target43 >= image_base) {
          va = target43;
          out_flags = 4u;
        } else if (strip_pac) {
          va = raw & 0x0000FFFFFFFFFFFFULL;
          out_flags = (va != raw) ? 1u : 0u;
        } else {
          va = raw;
          out_flags = 0u;
        }
      }
    } else {
      if (any_chained && ((raw >> 63) == 1ULL)) {
        continue;
      }

      const bool chained_hi_zero =
          (((raw >> 44) & 0x7FULL) == 0ULL) && (((raw >> 36) & 0xFFULL) == 0ULL);
      const uint64_t target = raw & 0xFFFFFFFFFULL;

      if (allow_chained_offset && image_base > 0ULL &&
          chained_hi_zero && target != 0ULL &&
          target < image_base && target <= UINT64_MAX - image_base) {
        va = image_base + target;
        out_flags = 2u;
      } else if (allow_chained_vmaddr &&
                 chained_hi_zero && target != 0ULL &&
                 target >= image_base) {
        va = target;
        out_flags = 4u;
      } else if (strip_pac) {
        va = raw & 0x0000FFFFFFFFFFFFULL;
        out_flags = (va != raw) ? 1u : 0u;
      } else {
        va = raw;
        out_flags = 0u;
      }
    }

    if (va != 0ULL && (va & 3ULL) == 0ULL) {
      uint8_t* rec = out_ptr + count * 16u;
      write_u32_le(rec + 0u, off);
      write_u32_le(rec + 4u, out_flags);
      write_u32_le(rec + 8u, static_cast<uint32_t>(va & 0xFFFFFFFFULL));
      write_u32_le(rec + 12u, static_cast<uint32_t>(va >> 32));
      count += 1u;
    }
  }

  return count;
}

HEX_WASM_EXPORT("hex_scan_swift5_rel32_list")
uint32_t hex_scan_swift5_rel32_list(
    const uint8_t* data_ptr,
    uint32_t data_len,
    uint32_t sec_va_lo,
    uint32_t sec_va_hi,
    uint32_t in_flags,
    uint8_t* out_ptr,
    uint32_t max_out) {
  if (data_ptr == nullptr || out_ptr == nullptr || max_out == 0u || data_len < 4u) {
    return 0u;
  }

  const uint64_t sec_va =
      static_cast<uint64_t>(sec_va_lo) | (static_cast<uint64_t>(sec_va_hi) << 32);
  const bool allow_indirect = (in_flags & 1u) != 0u;

  const uint32_t slots = data_len >> 2;
  uint32_t count = 0u;

  for (uint32_t i = 0u; i < slots && count < max_out; ++i) {
    const uint32_t off = i << 2;
    const int32_t disp = static_cast<int32_t>(read_u32_le(data_ptr + off));
    const bool is_indirect = allow_indirect && ((disp & 1) != 0);
    const int32_t eff_disp = allow_indirect ? (disp & ~1) : disp;

    if (eff_disp == 0) {
      continue;
    }

    uint64_t target_va = 0ULL;
    if (!resolve_rel32_va(sec_va, off, eff_disp, target_va)) {
      continue;
    }

    uint8_t* rec = out_ptr + count * 16u;
    write_u32_le(rec + 0u, off);
    write_u32_le(rec + 4u, is_indirect ? 1u : 0u);
    write_u32_le(rec + 8u, static_cast<uint32_t>(target_va & 0xFFFFFFFFULL));
    write_u32_le(rec + 12u, static_cast<uint32_t>(target_va >> 32));
    count += 1u;
  }

  return count;
}

HEX_WASM_EXPORT("hex_scan_swift5_fieldmd")
uint32_t hex_scan_swift5_fieldmd(
    const uint8_t* data_ptr,
    uint32_t data_len,
    uint32_t sec_va_lo,
    uint32_t sec_va_hi,
    uint8_t* out_ptr,
    uint32_t max_out,
    uint32_t* out_consumed_ptr) {
  if (out_consumed_ptr != nullptr) {
    *out_consumed_ptr = 0u;
  }
  if (data_ptr == nullptr || out_ptr == nullptr || max_out == 0u || data_len < 16u) {
    return 0u;
  }

  // REG-SWIFT-HEADER (wasm-objc-swift-scanner.test.mjs): a 1 MiB descriptor
  // exceeds scratch. Probe one header plus a u64 available payload length.
  // Echo the tag so old engines cannot silently treat it as malformed data.
  constexpr uint32_t kHeaderProbe = 0x80000000u;
  const bool probe = max_out == (kHeaderProbe | 1u);
  if (probe) {
    if (data_len != 24u) return 0u;
    max_out = 1u;
  }

  const uint64_t sec_va =
      static_cast<uint64_t>(sec_va_lo) | (static_cast<uint64_t>(sec_va_hi) << 32);

  uint32_t off = 0u;
  uint32_t count = 0u;

  while (count < max_out && (data_len - off) >= 16u) {
    const int32_t mangled_type_name = static_cast<int32_t>(read_u32_le(data_ptr + off + 0u));
    const int32_t superclass = static_cast<int32_t>(read_u32_le(data_ptr + off + 4u));
    const uint16_t kind = read_u16_le(data_ptr + off + 8u);
    const uint16_t record_size = read_u16_le(data_ptr + off + 10u);
    const uint32_t num_fields = read_u32_le(data_ptr + off + 12u);

    if (kind > 10u) {
      break;
    }

    const bool valid_nonzero_rec =
        (record_size >= 12u) && (record_size <= 256u) && ((record_size & 3u) == 0u);
    if (num_fields > 0u) {
      if (!valid_nonzero_rec) {
        break;
      }
    } else {
      if (record_size != 0u && !valid_nonzero_rec) {
        break;
      }
    }

    const uint64_t fields_bytes =
        static_cast<uint64_t>(num_fields) * static_cast<uint64_t>(record_size);
    const uint64_t remaining = probe ? read_u64_le(data_ptr + 16u) : data_len - off - 16u;
    if (fields_bytes > remaining) {
      break;
    }

    uint32_t flags = 0u;
    uint64_t mangled_va = 0ULL;
    if (mangled_type_name != 0) {
      if (resolve_rel32_va(sec_va, off, mangled_type_name, mangled_va)) {
        flags |= 1u;
      }
    }
    if (superclass != 0) {
      flags |= 2u;
    }

    uint8_t* rec = out_ptr + count * 24u;
    // A probe always starts at zero. Its offset slot extends consumed to 64 bits.
    write_u32_le(rec + 0u, probe ? static_cast<uint32_t>((fields_bytes + 16u) >> 32) : off);
    write_u32_le(rec + 4u, num_fields);
    write_u16_le(rec + 8u, kind);
    write_u16_le(rec + 10u, record_size);
    write_u32_le(rec + 12u, flags);
    write_u32_le(rec + 16u, static_cast<uint32_t>(mangled_va & 0xFFFFFFFFULL));
    write_u32_le(rec + 20u, static_cast<uint32_t>(mangled_va >> 32));

    count += 1u;
    off += 16u + static_cast<uint32_t>(fields_bytes);
  }

  if (out_consumed_ptr != nullptr) {
    *out_consumed_ptr = off;
  }
  return probe ? (kHeaderProbe | count) : count;
}

HEX_WASM_EXPORT("hex_swift_unwrap_arm64_thunk_batch")
uint32_t hex_swift_unwrap_arm64_thunk_batch(
    const uint8_t* code_buf,
    uint32_t code_buf_len,
    const uint8_t* reqs_ptr,
    uint32_t req_count,
    const uint8_t* stub_ranges_ptr,
    uint32_t stub_range_count,
    uint32_t arch_flags,
    uint8_t* out_ptr,
    uint32_t max_out) {
  if (code_buf == nullptr || reqs_ptr == nullptr || out_ptr == nullptr ||
      req_count == 0u || max_out == 0u) {
    return 0u;
  }
  uint32_t n = req_count < max_out ? req_count : max_out;
  if (n > kMaxSwiftThunkBatch) n = kMaxSwiftThunkBatch;

  const bool is_arm64_32 = (arch_flags & 1u) != 0u;
  const bool allow_unverified_stub = (arch_flags & 2u) != 0u;
  const uint32_t clamped_stub_count = stub_range_count < kMaxStubRanges ? stub_range_count : kMaxStubRanges;
  const bool has_stubs = (stub_ranges_ptr != nullptr && clamped_stub_count > 0u);

  for (uint32_t idx = 0u; idx < n; ++idx) {
    const uint8_t* req = reqs_ptr + idx * 24u;
    uint8_t* out = out_ptr + idx * 16u;
    write_u32_le(out + 0u, 0u);
    write_u32_le(out + 4u, 0u);
    write_u32_le(out + 8u, 0u);
    write_u32_le(out + 12u, 0u);

    const uint64_t thunk_va = read_u64_le(req + 0u);
    const uint32_t code_off = read_u32_le(req + 8u);
    const uint32_t code_len = read_u32_le(req + 12u);
    const uint32_t mode = read_u32_le(req + 16u);

    if (mode > 2u || code_off > code_buf_len || code_len > code_buf_len - code_off || code_len < 4u) {
      write_u32_le(out + 4u, 1u);  // invalid args/bounds
      continue;
    }

    const uint8_t* bytes = code_buf + code_off;
    const uint32_t max_insns = (mode == 2u) ? 16u : 12u;
    uint32_t n_insns = code_len >> 2;
    if (n_insns > max_insns) n_insns = max_insns;

    if (mode == 0u) {
      // Mode 0: Protocol witness 1-hop thunk (single B, or single BL followed by RET*)
      uint64_t target_va = 0ULL;
      uint32_t call_count = 0u;
      bool terminated = false;
      bool rejected = false;

      for (uint32_t i = 0u; i < n_insns; ++i) {
        const uint32_t w = read_u32_le(bytes + (i << 2));
        if (is_arm64_cond_or_indirect_branch(w)) {
          rejected = true;
          break;
        }
        const uint64_t off_bytes = static_cast<uint64_t>(i) << 2;
        if (off_bytes > UINT64_MAX - thunk_va) {
          rejected = true;
          break;
        }
        const uint64_t pc = thunk_va + off_bytes;
        if ((w & 0xFC000000u) == 0x14000000u) {
          // B
          uint64_t t = 0ULL;
          if (call_count != 0u || !resolve_arm64_b26(pc, w, is_arm64_32, t)) {
            rejected = true;
            break;
          }
          target_va = t;
          call_count = 1u;
          terminated = true;
          break;
        }
        if ((w & 0xFC000000u) == 0x94000000u) {
          // BL
          uint64_t t = 0ULL;
          if (call_count != 0u || !resolve_arm64_b26(pc, w, is_arm64_32, t)) {
            rejected = true;
            break;
          }
          target_va = t;
          call_count = 1u;
          continue;
        }
        if (is_arm64_ret_insn(w)) {
          terminated = (call_count == 1u);
          break;
        }
        if (call_count && !witness_epilogue(w)) {
          rejected = true;
          break;
        }
      }

      if (!rejected && terminated && call_count == 1u &&
          target_va != thunk_va &&
          !(has_stubs && va_in_stub_ranges(target_va, stub_ranges_ptr, clamped_stub_count))) {
        write_u32_le(out + 0u, 1u);
        write_u32_le(out + 4u, 0u);
        write_u32_le(out + 8u, static_cast<uint32_t>(target_va & 0xFFFFFFFFULL));
        write_u32_le(out + 12u, static_cast<uint32_t>(target_va >> 32));
      } else {
        write_u32_le(out + 4u, 2u);  // rejected
      }
      continue;
    }

    // Mode 1 (__deallocating_deinit -> deinit) & Mode 2 (__allocating_init -> init)
    if (!has_stubs && !allow_unverified_stub) {
      write_u32_le(out + 4u, 3u);  // fail-closed: missing stub ranges
      continue;
    }

    uint64_t call_targets[2] = {0ULL, 0ULL};
    uint32_t call_count = 0u;
    bool terminated = false;
    bool rejected = false;

    for (uint32_t i = 0u; i < n_insns; ++i) {
      const uint32_t w = read_u32_le(bytes + (i << 2));
      if (is_arm64_cond_or_indirect_branch(w)) {
        rejected = true;
        break;
      }

      const bool is_b = ((w & 0xFC000000u) == 0x14000000u);
      const bool is_bl = ((w & 0xFC000000u) == 0x94000000u);

      if (!is_b && !is_bl) {
        if (mode == 1u && call_count == 0u && is_self_read_or_offset_insn(w)) {
          rejected = true;
          break;
        }
        if (mode == 2u && call_count == 1u && is_alloc_store_insn(w)) {
          rejected = true;
          break;
        }
        if (is_arm64_ret_insn(w)) {
          terminated = (call_count == 2u);
          break;
        }
        continue;
      }

      const uint64_t off_bytes = static_cast<uint64_t>(i) << 2;
      if (off_bytes > UINT64_MAX - thunk_va) {
        rejected = true;
        break;
      }
      uint64_t t = 0ULL;
      if (!resolve_arm64_b26(thunk_va + off_bytes, w, is_arm64_32, t)) {
        rejected = true;
        break;
      }
      if (call_count >= 2u) {
        rejected = true;
        break;
      }
      if (is_b) {
        if (call_count != 1u) {
          rejected = true;
          break;
        }
        call_targets[1] = t;
        call_count = 2u;
        terminated = true;
        break;
      }
      // BL
      call_targets[call_count++] = t;
    }

    if (rejected || !terminated || call_count != 2u) {
      write_u32_le(out + 4u, 4u);
      continue;
    }

    const uint64_t t1 = call_targets[0];
    const uint64_t t2 = call_targets[1];
    if (t1 == t2 || t1 == thunk_va || t2 == thunk_va) {
      write_u32_le(out + 4u, 5u);
      continue;
    }

    if (mode == 1u) {
      // target1 = deinit (non-stub), target2 = swift_deallocClassInstance (stub)
      if (has_stubs) {
        const bool t1_stub = va_in_stub_ranges(t1, stub_ranges_ptr, clamped_stub_count);
        const bool t2_stub = va_in_stub_ranges(t2, stub_ranges_ptr, clamped_stub_count);
        if (t1_stub || !t2_stub) {
          write_u32_le(out + 4u, 6u);
          continue;
        }
      }
      write_u32_le(out + 0u, 1u);
      write_u32_le(out + 4u, 0u);
      write_u32_le(out + 8u, static_cast<uint32_t>(t1 & 0xFFFFFFFFULL));
      write_u32_le(out + 12u, static_cast<uint32_t>(t1 >> 32));
    } else {
      // mode == 2: target1 = swift_allocObject (stub), target2 = init (non-stub)
      if (has_stubs) {
        const bool t1_stub = va_in_stub_ranges(t1, stub_ranges_ptr, clamped_stub_count);
        const bool t2_stub = va_in_stub_ranges(t2, stub_ranges_ptr, clamped_stub_count);
        if (!t1_stub || t2_stub) {
          write_u32_le(out + 4u, 6u);
          continue;
        }
      }
      write_u32_le(out + 0u, 1u);
      write_u32_le(out + 4u, 0u);
      write_u32_le(out + 8u, static_cast<uint32_t>(t2 & 0xFFFFFFFFULL));
      write_u32_le(out + 12u, static_cast<uint32_t>(t2 >> 32));
    }
  }

  return n;
}

HEX_WASM_EXPORT("hex_swift_resolve_vtable_labels_batch")
uint32_t hex_swift_resolve_vtable_labels_batch(
    const uint8_t* methods_ptr,
    uint32_t method_count,
    uint8_t* out_ptr,
    uint32_t max_out) {
  if (methods_ptr == nullptr || out_ptr == nullptr || method_count == 0u || max_out == 0u) {
    return 0u;
  }
  uint32_t n = method_count < max_out ? method_count : max_out;
  if (n > kMaxSwiftVtableBatch) n = kMaxSwiftVtableBatch;

  uint16_t init_count = 0u;
  for (uint32_t i = 0u; i < n; ++i) {
    const uint8_t* in_rec = methods_ptr + i * 8u;
    const uint32_t flags = read_u32_le(in_rec + 0u);
    const uint16_t kind = static_cast<uint16_t>(flags & 0x0Fu);
    const bool is_instance = (flags & 0x10u) != 0u;
    const bool is_dynamic = (flags & 0x20u) != 0u;
    const bool is_async = (flags & 0x40u) != 0u;

    uint16_t init_ord = 0xFFFFu;
    if (kind == 1u) {
      init_ord = init_count;
      if (init_count < 0xFFFEu) init_count += 1u;
    }

    uint16_t out_flags = 0u;
    if (is_instance) out_flags |= 1u;
    if (is_dynamic) out_flags |= 2u;
    if (is_async) out_flags |= 4u;

    uint8_t* out_rec = out_ptr + i * 8u;
    write_u16_le(out_rec + 0u, kind);
    write_u16_le(out_rec + 2u, 0xFFFFu);  // field_idx: always 0xFFFF (fail-closed, no field count guessing)
    write_u16_le(out_rec + 4u, init_ord);
    write_u16_le(out_rec + 6u, out_flags);
  }

  return n;
}


struct HexSwiftAccessorReq {
  uint64_t accessor_va;
  uint32_t code_off;
  uint32_t code_len;
  uint64_t descriptor_va;
};

struct HexSwiftAccessorRes {
  uint64_t static_metadata_va;
  uint64_t generic_instantiator_va;
  uint32_t kind_flags;
  uint32_t reserved;
};

static_assert(sizeof(HexSwiftAccessorReq) == 24u, "HexSwiftAccessorReq must be 24 bytes");
static_assert(sizeof(HexSwiftAccessorRes) == 24u, "HexSwiftAccessorRes must be 24 bytes");

HEX_WASM_EXPORT("hex_swift_inspect_metadata_accessor_batch")
uint32_t hex_swift_inspect_metadata_accessor_batch(
    const uint8_t* code_buf,
    uint32_t code_buf_len,
    const HexSwiftAccessorReq* reqs,
    uint32_t req_count,
    HexSwiftAccessorRes* out_res,
    uint32_t out_cap_count) {
  if (code_buf == nullptr || reqs == nullptr || out_res == nullptr || out_cap_count == 0u) {
    return 0xFFFFFFFFu;
  }
  if (req_count == 0u) {
    return 0u;
  }
  uint32_t n = req_count < out_cap_count ? req_count : out_cap_count;
  if (n > kMaxSwiftThunkBatch) {
    n = kMaxSwiftThunkBatch;
  }

  for (uint32_t idx = 0u; idx < n; ++idx) {
    const HexSwiftAccessorReq& req = reqs[idx];
    HexSwiftAccessorRes& res = out_res[idx];
    res.static_metadata_va = 0ULL;
    res.generic_instantiator_va = 0ULL;
    res.kind_flags = 0u;
    res.reserved = 0u;

    if (req.code_off > code_buf_len || req.code_len > code_buf_len - req.code_off || req.code_len < 4u) {
      continue;
    }

    const uint8_t* bytes = code_buf + req.code_off;
    uint32_t n_insns = req.code_len >> 2;
    if (n_insns > 16u) n_insns = 16u;

    // B3-001: ADRP; ADD #0x100; ADD #0x20 forms page+0x120.
    // Keep one current address per register. A bare page is insufficient
    // evidence for a metadata pointer (test_swift_register_tracking).
    enum class Address { Unknown, Page, Complete };
    Address state[32]{};
    uint64_t reg_va[32]{};
    uint64_t class_arg = 0;
    bool saw_bl = false;

    for (uint32_t i = 0u; i < n_insns; ++i) {
      const uint32_t w = read_u32_le(bytes + (i << 2));
      const uint64_t off_bytes = static_cast<uint64_t>(i) << 2;
      if (off_bytes > UINT64_MAX - req.accessor_va) {
        break;
      }
      const uint64_t pc = req.accessor_va + off_bytes;

      const uint32_t rd = w & 31u;
      if ((w & 0x9F000000u) == 0x90000000u && rd != 31u) {
        const uint32_t imm21 = (((w >> 5) & 0x7FFFFu) << 2) | ((w >> 29) & 3u);
        const uint64_t pc_page = pc & ~0xFFFULL;
        const bool neg = (imm21 & 0x100000u) != 0u;
        const uint64_t mag = uint64_t(neg ? (1u << 21) - imm21 : imm21) << 12;
        state[rd] = Address::Unknown;
        if (rd == 0) class_arg = 0;
        if (neg ? mag <= pc_page : mag <= UINT64_MAX - pc_page) {
          reg_va[rd] = neg ? pc_page - mag : pc_page + mag;
          state[rd] = Address::Page;
        }
        continue;
      }

      uint8_t dst, src;
      uint32_t imm;
      if ((w >> 31) && hex::arm64::is_add_imm(w, dst, src, imm) && dst != 31u) {
        if (dst == 0) class_arg = 0;
        if (state[src] != Address::Unknown && imm <= UINT64_MAX - reg_va[src]) {
          reg_va[dst] = reg_va[src] + imm;
          state[dst] = Address::Complete;
        } else {
          state[dst] = Address::Unknown;
        }
        continue;
      }

      // Class Ma accessors pass the static address in X0 to their
      // initializer. Keep that evidence separately from call-clobbered X0.
      if ((w & 0xFC000000u) == 0x94000000u) {
        class_arg = state[0] == Address::Complete ? reg_va[0] : 0;
        for (unsigned r = 0; r <= 18; ++r) state[r] = Address::Unknown;
        state[30] = Address::Unknown;
        saw_bl = true;
        continue;
      }

      // B <target> (tail call to generic metadata instantiator)
      if ((w & 0xFC000000u) == 0x14000000u) {
        uint64_t target = 0ULL;
        if (!saw_bl && resolve_arm64_b26(pc, w, false, target)) {
          const bool desc_match =
              (state[4] == Address::Complete && reg_va[4] == req.descriptor_va) ||
              (state[1] == Address::Complete && reg_va[1] == req.descriptor_va);
          if (desc_match && req.descriptor_va != 0ULL && target != req.accessor_va) {
            res.generic_instantiator_va = target;
            res.kind_flags |= 2u;
          }
        }
        break;
      }

      // RET / RETAA / RETAB
      if (is_arm64_ret_insn(w)) {
        const uint64_t metadata = state[0] == Address::Complete ? reg_va[0] : class_arg;
        if (metadata) {
          res.static_metadata_va = metadata;
          res.kind_flags |= 1u;
          if (saw_bl) {
            res.kind_flags |= 4u;
          }
        }
        break;
      }
      if (is_arm64_cond_or_indirect_branch(w)) break;
      uint32_t writes = hex::arm64::decode_reg_usage(w).gp_write;
      if ((w & 0x3f000000u) == 0x18000000u && (w >> 30) != 3u) writes |= 1u << rd;
      if (writes & 1u) class_arg = 0;
      while (writes) {
        state[__builtin_ctz(writes)] = Address::Unknown;
        writes &= writes - 1;
      }
    }
  }

  return n;
}

}  // extern "C"
