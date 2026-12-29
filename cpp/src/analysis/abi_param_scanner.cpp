#include <stddef.h>
#include <stdint.h>

#include "hex_abi.hpp"
#include "arm64_insn_bits.hpp"
#include "targets/arm64_decode.hpp"

namespace {

inline void write_u32_le(uint8_t* p, uint32_t off, uint32_t v) {
  p[off] = static_cast<uint8_t>(v & 0xFFu);
  p[off + 1u] = static_cast<uint8_t>((v >> 8) & 0xFFu);
  p[off + 2u] = static_cast<uint8_t>((v >> 16) & 0xFFu);
  p[off + 3u] = static_cast<uint8_t>((v >> 24) & 0xFFu);
}

inline uint8_t popcount_u32(uint32_t v) {
  uint8_t c = 0u;
  while (v != 0u) {
    v &= (v - 1u);
    ++c;
  }
  return c;
}

inline bool decode_ldp_stp_stack_disp(uint32_t w, bool& is_load, bool& is_fp,
                                      uint8_t& rn, uint8_t& rt, uint8_t& rt2,
                                      int32_t& disp, uint8_t& pair_bytes,
                                      uint8_t* out_mode = nullptr) {
  if ((w & 0x3A000000u) != 0x28000000u) return false;
  // B2-008: STGP [sp,#-32]! uses a 16-byte scale, unlike STP W.
  // Share the decoder with field verification (arm64_scan_contracts).
  HexArm64MemAccess mem{};
  if (!hex_arm64_memory_access(w, &mem)) return false;
  if (out_mode) *out_mode = static_cast<uint8_t>((w >> 23) & 3u);
  is_load = mem.load;
  is_fp = mem.vector;
  rn = mem.base;
  rt = mem.reg;
  rt2 = mem.reg2;
  pair_bytes = mem.size;
  disp = static_cast<int32_t>(mem.disp);
  return true;
}

}  // namespace

extern "C" {

static constexpr uint32_t HEX_ABI_SCAN_V2_MAGIC = 0x32494241u;  // "ABI2" LE
static constexpr uint32_t HEX_ABI_SCAN_V2_VERSION = 2u;

typedef enum HexAbiScanCompleteness {
  HEX_ABI_SCAN_COMPLETE = 0,
  HEX_ABI_SCAN_PARTIAL = 1,
  HEX_ABI_SCAN_TRUNCATED = 2,
} HexAbiScanCompleteness;

typedef enum HexAbiScanRetClass {
  HEX_ABI_RET_VOID = 0,
  HEX_ABI_RET_GPR1 = 1,
  HEX_ABI_RET_GPR2 = 2,
  HEX_ABI_RET_FP_SCALAR = 3,
  HEX_ABI_RET_HFA_HVA = 4,
  HEX_ABI_RET_SRET_X8 = 5,
  HEX_ABI_RET_SWIFT_MULTI = 6,
} HexAbiScanRetClass;

typedef struct HexArm64AbiScanV2 {
  uint32_t magic;
  uint32_t version;
  uint32_t size;
  uint32_t gp_arg_mask;
  uint32_t fp_arg_mask;
  uint32_t gp_ptr_mask;
  uint32_t fp_ret_mask;
  uint32_t gp_ret_mask;
  uint32_t stack_frame_bytes;
  uint32_t stack_arg_bytes;
  uint32_t insn_scanned;
  uint32_t total_insns;
  uint8_t ret_kind;
  uint8_t ret_class;
  uint8_t flags;
  uint8_t gp_arg_count;
  uint8_t fp_arg_count;
  uint8_t variadic_evidence;
  uint8_t completeness;
  uint8_t reserved;
} HexArm64AbiScanV2;

static_assert(sizeof(HexArm64AbiScanV2) == 56u, "HexArm64AbiScanV2 must be 56 bytes");
static_assert(offsetof(HexArm64AbiScanV2, magic) == 0u, "magic offset");
static_assert(offsetof(HexArm64AbiScanV2, version) == 4u, "version offset");
static_assert(offsetof(HexArm64AbiScanV2, size) == 8u, "size offset");
static_assert(offsetof(HexArm64AbiScanV2, fp_ret_mask) == 24u, "fp_ret_mask offset");
static_assert(offsetof(HexArm64AbiScanV2, stack_arg_bytes) == 36u, "stack_arg_bytes offset");
static_assert(offsetof(HexArm64AbiScanV2, ret_class) == 49u, "ret_class offset");
static_assert(offsetof(HexArm64AbiScanV2, variadic_evidence) == 53u, "variadic_evidence offset");
static_assert(offsetof(HexArm64AbiScanV2, completeness) == 54u, "completeness offset");

HEX_WASM_EXPORT("hex_infer_arm64_abi")
uint32_t hex_infer_arm64_abi(const uint8_t* code_ptr, uint32_t code_len, uint8_t* out_ptr) {
  if (code_ptr == nullptr || out_ptr == nullptr || code_len < 4u) {
    return 0u;
  }

  constexpr uint32_t kMaxPassAInsns = 128u;
  constexpr uint32_t kMaxFuncInsns = 4096u;
  constexpr uint32_t kMaxRetLookback = 8u;

  uint32_t total_insns = code_len >> 2;
  if (total_insns > kMaxFuncInsns) {
    total_insns = kMaxFuncInsns;
  }

  // Pass A: entry basic block argument & prologue inference (up to 128 instructions)
  const uint32_t pass_a_limit = total_insns < kMaxPassAInsns ? total_insns : kMaxPassAInsns;
  uint32_t gp_arg_mask = 0u;
  uint32_t fp_arg_mask = 0u;
  uint32_t gp_ptr_mask = 0u;
  uint32_t written_gp = 0u;
  uint32_t written_fp = 0u;
  uint32_t stack_frame_bytes = 0u;
  uint8_t has_frame = 0u;
  uint8_t has_x8_sret = 0u;

  for (uint32_t i = 0u; i < pass_a_limit; ++i) {
    const uint32_t w = hex::arm64::read_u32_le(code_ptr, i * 4u);
    if (hex::arm64::is_stp_fp_lr(w)) {
      has_frame = 1u;
    }
    uint32_t sub_bytes = 0u;
    if (hex::arm64::is_sub_sp_imm(w, sub_bytes)) {
      stack_frame_bytes += sub_bytes;
    } else {
      const hex::arm64::MemOp mem_pre = hex::arm64::decode_imm_mem(w);
      if (mem_pre.valid && mem_pre.is_store && mem_pre.rn == 31u && mem_pre.idx_mode == 3u && mem_pre.disp < 0) {
        stack_frame_bytes += static_cast<uint32_t>(-mem_pre.disp);
      } else {
        bool p_load = false, p_fp = false;
        uint8_t p_rn = 0u, p_rt = 0u, p_rt2 = 0u, p_bytes = 0u, p_mode = 0u;
        int32_t p_disp = 0;
        if (decode_ldp_stp_stack_disp(w, p_load, p_fp, p_rn, p_rt, p_rt2, p_disp, p_bytes, &p_mode) &&
            !p_load && p_rn == 31u && p_mode == 3u && p_disp < 0) {
          stack_frame_bytes += static_cast<uint32_t>(-p_disp);
        }
      }
    }

    const hex::arm64::RegUsage ru = hex::arm64::decode_reg_usage(w);
    const uint32_t live_gp_read = ru.gp_read & ~written_gp;
    const uint32_t live_fp_read = ru.fp_read & ~written_fp;
    const uint32_t live_gp_base = ru.gp_base_read & ~written_gp;

    gp_arg_mask |= live_gp_read & 0xFFu;
    fp_arg_mask |= live_fp_read & 0xFFu;
    gp_ptr_mask |= live_gp_base & 0xFFu;
    if ((live_gp_base & (1u << 8)) != 0u) {
      has_x8_sret = 1u;
    }

    written_gp |= ru.gp_write;
    written_fp |= ru.fp_write;

    if (ru.is_call || ru.is_ret || ru.is_branch) {
      break;
    }
  }

  // Pass B: return type inference across all ret sites (up to 4096 instructions)
  uint8_t ret_kind = 0u;
  for (uint32_t i = 0u; i < total_insns; ++i) {
    const uint32_t w = hex::arm64::read_u32_le(code_ptr, i * 4u);
    if (!hex::arm64::is_ret(w)) {
      continue;
    }
    uint8_t path_ret_kind = 0u;
    for (uint32_t step = 0u; step < kMaxRetLookback && i > step; ++step) {
      const uint32_t j = i - 1u - step;
      const uint32_t pw = hex::arm64::read_u32_le(code_ptr, j * 4u);
      const hex::arm64::RegUsage pru = hex::arm64::decode_reg_usage(pw);
      if (pru.is_call || pru.is_ret || pru.is_branch) {
        break;
      }
      if (pru.ret_write_kind != 0u) {
        path_ret_kind = pru.ret_write_kind;
        break;
      }
    }
    // Priority: 4=f64 > 3=f32 > 2=i64 > 1=i32 > 0=void
    if (path_ret_kind > ret_kind) {
      ret_kind = path_ret_kind;
    }
  }

  const uint8_t has_this = ((gp_ptr_mask & 1u) != 0u) ? 1u : 0u;
  const uint8_t flags = static_cast<uint8_t>(
      (has_frame ? 1u : 0u) |
      (has_this ? 2u : 0u) |
      (has_x8_sret ? 4u : 0u));
  const uint8_t gp_arg_count = popcount_u32(gp_arg_mask);
  const uint8_t fp_arg_count = popcount_u32(fp_arg_mask);

  write_u32_le(out_ptr, 0u, gp_arg_mask);
  write_u32_le(out_ptr, 4u, fp_arg_mask);
  write_u32_le(out_ptr, 8u, gp_ptr_mask);
  out_ptr[12] = ret_kind;
  out_ptr[13] = flags;
  out_ptr[14] = gp_arg_count;
  out_ptr[15] = fp_arg_count;
  write_u32_le(out_ptr, 16u, stack_frame_bytes);
  write_u32_le(out_ptr, 20u, total_insns);

  return 1u;
}

HEX_WASM_EXPORT("hex_infer_arm64_abi_v2")
uint32_t hex_infer_arm64_abi_v2(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint8_t* out_ptr,
    uint32_t out_cap) {
  if (code_ptr == nullptr || out_ptr == nullptr || code_len < 4u ||
      out_cap < sizeof(HexArm64AbiScanV2)) {
    return 0u;
  }

  constexpr uint32_t kMaxPassAInsns = 128u;
  constexpr uint32_t kMaxFuncInsns = 4096u;
  constexpr uint32_t kMaxRetBlockLookback = 32u;

  const uint32_t raw_total_insns = code_len >> 2;
  const bool truncated = (raw_total_insns > kMaxFuncInsns);
  const uint32_t insn_scanned = truncated ? kMaxFuncInsns : raw_total_insns;

  // Pass A: entry basic block argument, prologue, stack-arg, and variadic evidence scan.
  const uint32_t pass_a_limit = insn_scanned < kMaxPassAInsns ? insn_scanned : kMaxPassAInsns;
  uint32_t gp_arg_mask = 0u;
  uint32_t fp_arg_mask = 0u;
  uint32_t gp_ptr_mask = 0u;
  uint32_t written_gp = 0u;
  uint32_t written_fp = 0u;
  uint32_t stack_frame_bytes = 0u;
  uint32_t stack_arg_bytes = 0u;
  // PR9993-B9-7b: live SP position, in bytes below the entry SP (negative once
  // the frame is released). stack_frame_bytes stays the reported allocation
  // total; stack-argument offsets are taken against sp_depth. With
  // `sub sp,sp,#16; ldr x9,[sp],#16; ldr x10,[sp]` the second load reads
  // entry-SP+0, so stack_arg_bytes must be 8; measuring it against the frame
  // total (16) gave 0. Regression: cpp/tests/test_pr9993_c2_contracts_native.cpp
  // abi_scan_post_index().
  int64_t sp_depth = 0;
  // B2-006 (arm64_scan_contracts): FP+16 in a 32-byte frame is local.
  // Only a known FP definition relates its accesses to the entry SP.
  int64_t fp_depth = 0;
  bool fp_known = false;
  uint32_t gp_saved_to_stack = 0u;
  uint32_t fp_saved_to_stack = 0u;
  uint8_t has_frame = 0u;
  uint8_t has_x8_sret = 0u;
  uint8_t has_swift_self = 0u;
  uint8_t has_swift_error = 0u;
  uint8_t has_swift_async = 0u;
  uint8_t variadic_evidence = 0u;

  auto record_stack_arg_load = [&](uint8_t base_reg, int32_t disp, uint32_t width) {
    if (base_reg == 31u || (base_reg == 29u && fp_known)) {
      const int64_t rel = static_cast<int64_t>(disp) - (base_reg == 31u ? sp_depth : fp_depth);
      if (rel >= 0 && rel <= 0xFFFFFFFFll - width) {
        const uint32_t end_off = static_cast<uint32_t>(rel) + width;
        if (end_off > stack_arg_bytes) stack_arg_bytes = end_off;
      }
    }
  };

  for (uint32_t i = 0u; i < pass_a_limit; ++i) {
    const uint32_t w = hex::arm64::read_u32_le(code_ptr, i * 4u);
    if (hex::arm64::is_stp_fp_lr(w)) {
      has_frame = 1u;
    }
    uint32_t sub_bytes = 0u;
    if (hex::arm64::is_sub_sp_imm(w, sub_bytes)) {
      stack_frame_bytes += sub_bytes;
      sp_depth += sub_bytes;
    } else if ((w & 0xFF8003FFu) == 0x910003FFu) {
      // PR9993-B9-7b: `add sp, sp, #imm` releases frame bytes.
      const uint32_t imm12 = (w >> 10) & 0xFFFu;
      sp_depth -= ((w >> 22) & 1u) ? static_cast<int64_t>(imm12) << 12 : static_cast<int64_t>(imm12);
    }

    // Detect taking address of caller stack area (Darwin va_start / stack-arg pointer).
    {
      uint8_t rd = 0u, rn = 0u;
      uint32_t imm = 0u;
      if ((w >> 31) && hex::arm64::is_add_imm(w, rd, rn, imm) && rd < 31u) {
        if (rd != 29u && ((rn == 31u && sp_depth > 0 && imm >= sp_depth) ||
                         (rn == 29u && fp_known && imm >= fp_depth))) {
          variadic_evidence |= 0x01u;
        }
      }
    }

    // Detect stack argument loads, pre-index frame allocation, and register save area stores.
    bool is_stack_spill_store = false;
    const hex::arm64::MemOp mem = hex::arm64::decode_imm_mem(w);
    if (mem.valid) {
      if (mem.is_store && mem.rn == 31u && mem.idx_mode == 3u && mem.disp < 0) {
        stack_frame_bytes += static_cast<uint32_t>(-mem.disp);
      }
      if (!mem.is_store) {
        // PR9993-B9-7: a post-index load reads [Rn] and only then adds the
        // immediate to Rn. `ldr x9, [sp], #16` (0xf84107e9) reads 8 bytes at
        // sp+0, so stack_arg_bytes must be 8. Recording the writeback
        // immediate as the access offset gave 24. Regression:
        // cpp/tests/test_pr9993_c2_contracts_native.cpp abi_scan_post_index().
        record_stack_arg_load(mem.rn, mem.is_post_index ? 0 : mem.disp, mem.width);
      }
      // PR9993-B9-7b: pre/post-index writeback to SP moves the live SP after the access.
      if (mem.rn == 31u && mem.writeback) sp_depth -= mem.disp;
      if (mem.is_store) {
        if (mem.rn == 31u || (mem.rn == 29u && has_frame != 0u)) {
          is_stack_spill_store = true;
          if (!mem.is_float && mem.rt < 8u && (written_gp & (1u << mem.rt)) == 0u) {
            gp_saved_to_stack |= (1u << mem.rt);
          } else if (mem.is_float && mem.rt < 8u && (written_fp & (1u << mem.rt)) == 0u) {
            fp_saved_to_stack |= (1u << mem.rt);
          }
        }
      }
    } else {
      bool ldp_load = false, ldp_fp = false;
      uint8_t rn = 0u, rt = 0u, rt2 = 0u, pair_bytes = 0u, ldp_mode = 0u;
      int32_t disp = 0;
      if (decode_ldp_stp_stack_disp(w, ldp_load, ldp_fp, rn, rt, rt2, disp, pair_bytes, &ldp_mode)) {
        if (ldp_load) {
          // PR9993-B9-7: LDP post-index (mode 1) also reads at [Rn].
          // `ldp x9, x10, [sp], #16` (0xa8c12be9) -> 16 bytes, not 32.
          record_stack_arg_load(rn, ldp_mode == 1u ? 0 : disp, pair_bytes);
        }
        // PR9993-B9-7b: LDP/STP pre/post-index writeback to SP moves the live SP.
        if (rn == 31u && (ldp_mode == 1u || ldp_mode == 3u)) sp_depth -= disp;
        if (!ldp_load) {
          if (rn == 31u && ldp_mode == 3u && disp < 0) {
            stack_frame_bytes += static_cast<uint32_t>(-disp);
          }
          if (rn == 31u || (rn == 29u && has_frame != 0u)) {
            is_stack_spill_store = true;
            if (!ldp_fp) {
              if (rt < 8u && (written_gp & (1u << rt)) == 0u) gp_saved_to_stack |= (1u << rt);
              if (rt2 < 8u && (written_gp & (1u << rt2)) == 0u) gp_saved_to_stack |= (1u << rt2);
            } else {
              if (rt < 8u && (written_fp & (1u << rt)) == 0u) fp_saved_to_stack |= (1u << rt);
              if (rt2 < 8u && (written_fp & (1u << rt2)) == 0u) fp_saved_to_stack |= (1u << rt2);
            }
          }
        }
      }
    }

    const hex::arm64::RegUsage ru = hex::arm64::decode_reg_usage(w);
    const uint32_t live_gp_read = ru.gp_read & ~written_gp;
    const uint32_t live_fp_read = ru.fp_read & ~written_fp;
    const uint32_t live_gp_base = ru.gp_base_read & ~written_gp;

    gp_arg_mask |= live_gp_read & 0xFFu;
    fp_arg_mask |= live_fp_read & 0xFFu;
    gp_ptr_mask |= live_gp_base & 0xFFu;
    if ((live_gp_base & (1u << 8)) != 0u) {
      has_x8_sret = 1u;
    }
    if (!is_stack_spill_store) {
      if ((live_gp_read & (1u << 20)) != 0u) has_swift_self = 1u;
      if ((live_gp_read & (1u << 21)) != 0u) has_swift_error = 1u;
      if ((live_gp_read & (1u << 22)) != 0u) has_swift_async = 1u;
    }

    if ((w & 0xff8003ffu) == 0x910003fdu) { // ADD X29,SP,#imm (including MOV)
      fp_known = true;
      fp_depth = sp_depth - int64_t(((w >> 10) & 4095u) << ((w & (1u << 22)) ? 12 : 0));
    } else if (ru.gp_write & (1u << 29)) {
      fp_known = false;
    }
    written_gp |= ru.gp_write;
    written_fp |= ru.fp_write;

    if (ru.is_call || ru.is_ret || ru.is_branch) {
      break;
    }
  }

  auto has_contiguous_4 = [](uint32_t mask) -> bool {
    return (mask & (mask >> 1u) & (mask >> 2u) & (mask >> 3u)) != 0u;
  };
  if (popcount_u32(gp_saved_to_stack) >= 4u &&
      (has_contiguous_4(gp_saved_to_stack) || (variadic_evidence & 0x01u) != 0u)) {
    variadic_evidence |= 0x02u;
  }
  if (popcount_u32(fp_saved_to_stack) >= 4u &&
      (has_contiguous_4(fp_saved_to_stack) || (variadic_evidence & 0x01u) != 0u)) {
    variadic_evidence |= 0x04u;
  }

  // Pass B: reverse scan inside each ret basic block for gp_ret_mask (x0..x3),
  // fp_ret_mask (v0..v3), and ret_kind.
  uint8_t ret_kind = 0u;
  uint32_t gp_ret_mask = 0u;
  uint32_t fp_ret_mask = 0u;
  uint32_t ret_site_count = 0u;
  bool swift_tuple = false;

  for (uint32_t i = 0u; i < insn_scanned; ++i) {
    const uint32_t w = hex::arm64::read_u32_le(code_ptr, i * 4u);
    if (!hex::arm64::is_ret(w)) {
      continue;
    }
    ++ret_site_count;
    uint8_t path_ret_kind = 0u;
    uint32_t path_gp_ret = 0u;
    uint32_t path_fp_ret = 0u;

    for (uint32_t step = 0u; step < kMaxRetBlockLookback && i > step; ++step) {
      const uint32_t j = i - 1u - step;
      const uint32_t pw = hex::arm64::read_u32_le(code_ptr, j * 4u);
      const hex::arm64::RegUsage pru = hex::arm64::decode_reg_usage(pw);
      if (pru.is_call || pru.is_ret || pru.is_branch) {
        break;
      }
      path_gp_ret |= (pru.gp_write & 0x0Fu);
      path_fp_ret |= (pru.fp_write & 0x0Fu);
      if (path_ret_kind == 0u && pru.ret_write_kind != 0u) {
        path_ret_kind = pru.ret_write_kind;
      }
    }

    // B2-006 (arm64_scan_contracts): X2 may be scratch. A Swift tuple
    // needs contiguous X0..X2 writes in the same return block.
    swift_tuple |= (path_gp_ret & 7u) == 7u;
    gp_ret_mask |= path_gp_ret;
    fp_ret_mask |= path_fp_ret;
    if (path_ret_kind > ret_kind) {
      ret_kind = path_ret_kind;
    }
  }

  uint8_t ret_class = static_cast<uint8_t>(HEX_ABI_RET_VOID);
  if (has_x8_sret != 0u) {
    ret_class = static_cast<uint8_t>(HEX_ABI_RET_SRET_X8);
  } else if (popcount_u32(fp_ret_mask & 0x0Fu) >= 2u) {
    ret_class = static_cast<uint8_t>(HEX_ABI_RET_HFA_HVA);
  } else if ((fp_ret_mask & 0x01u) != 0u &&
             (ret_kind == 3u || ret_kind == 4u || (gp_ret_mask & 0x01u) == 0u)) {
    ret_class = static_cast<uint8_t>(HEX_ABI_RET_FP_SCALAR);
  } else if (swift_tuple) {
    ret_class = static_cast<uint8_t>(HEX_ABI_RET_SWIFT_MULTI);
  } else if ((gp_ret_mask & 0x03u) == 0x03u) {
    ret_class = static_cast<uint8_t>(HEX_ABI_RET_GPR2);
  } else if ((gp_ret_mask & 0x01u) != 0u) {
    ret_class = static_cast<uint8_t>(HEX_ABI_RET_GPR1);
  }

  const uint8_t has_this = ((gp_ptr_mask & 1u) != 0u) ? 1u : 0u;
  const uint8_t flags = static_cast<uint8_t>(
      (has_frame ? 1u : 0u) |
      (has_this ? 2u : 0u) |
      (has_x8_sret ? 4u : 0u) |
      (has_swift_self ? 8u : 0u) |
      (has_swift_error ? 16u : 0u) |
      (has_swift_async ? 32u : 0u));

  const uint8_t completeness = truncated
                                   ? static_cast<uint8_t>(HEX_ABI_SCAN_TRUNCATED)
                                   : (ret_site_count == 0u
                                          ? static_cast<uint8_t>(HEX_ABI_SCAN_PARTIAL)
                                          : static_cast<uint8_t>(HEX_ABI_SCAN_COMPLETE));

  HexArm64AbiScanV2 res{};
  res.magic = HEX_ABI_SCAN_V2_MAGIC;
  res.version = HEX_ABI_SCAN_V2_VERSION;
  res.size = static_cast<uint32_t>(sizeof(HexArm64AbiScanV2));
  res.gp_arg_mask = gp_arg_mask;
  res.fp_arg_mask = fp_arg_mask;
  res.gp_ptr_mask = gp_ptr_mask;
  res.fp_ret_mask = fp_ret_mask;
  res.gp_ret_mask = gp_ret_mask;
  res.stack_frame_bytes = stack_frame_bytes;
  res.stack_arg_bytes = stack_arg_bytes;
  res.insn_scanned = insn_scanned;
  res.total_insns = raw_total_insns;
  res.ret_kind = ret_kind;
  res.ret_class = ret_class;
  res.flags = flags;
  res.gp_arg_count = popcount_u32(gp_arg_mask);
  res.fp_arg_count = popcount_u32(fp_arg_mask);
  res.variadic_evidence = variadic_evidence;
  res.completeness = completeness;
  res.reserved = 0u;

  __builtin_memcpy(out_ptr, &res, sizeof(res));
  return 1u;
}

}  // extern "C"
