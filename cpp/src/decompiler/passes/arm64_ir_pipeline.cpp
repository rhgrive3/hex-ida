#include "semantics/resident_ir.hpp"
#include "decompiler/passes/arm64_ir_pipeline.hpp"

#include <stddef.h>
#include <stdint.h>

#include "decompiler/ir/arm64_decode.hpp"
#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "decompiler/user_context_apply.hpp"
#include "engine_runtime.hpp"
#include "hex_core/hex_core.hpp"

namespace hex::decompiler::passes {

namespace {

static hex::Arena* g_ir_scratch_arena = nullptr;

static constexpr uint32_t kMaxWords = hex::decompiler::ir::kMaxSsaWords;
static constexpr uint32_t kMaxNormNameLen = 128u;

static inline bool is_ascii_digit(char c) {
  return c >= '0' && c <= '9';
}

static inline bool is_ident_char(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
         (c >= '0' && c <= '9') || c == '_';
}

static inline bool is_swift_abi_symbol_name(const char* name, uint32_t len) {
  if (!name || len < 2u) return false;
  if (name[0] == '$' && (name[1] == 's' || name[1] == 'S' || name[1] == 'e')) return true;
  if (len >= 3u && name[0] == '_' && name[1] == '$' && (name[2] == 's' || name[2] == 'S' || name[2] == 'e')) return true;
  if (len >= 3u && name[0] == '_' && name[1] == 'T' && name[2] == '0') return true;
  if (len >= 4u && name[0] == '_' && name[1] == '_' && name[2] == 'T' && name[3] == '0') return true;
  if (len >= 7u && name[0] == '_' && name[1] == '_' && name[2] == 's' &&
      name[3] == 'w' && name[4] == 'i' && name[5] == 'f' && name[6] == 't') return true;
  return false;
}

static bool format_default_sub_name(uint64_t base_addr, char* out, uint32_t cap, uint32_t* out_len) {
  static constexpr char kHex[] = "0123456789abcdef";
  char digits[16];
  uint32_t n = 0u;
  uint64_t v = base_addr;
  do {
    digits[n++] = kHex[v & 0xFu];
    v >>= 4u;
  } while (v != 0ULL && n < 16u);
  const uint32_t total = 4u + n;
  if (total + 1u > cap) return false;
  out[0] = 's';
  out[1] = 'u';
  out[2] = 'b';
  out[3] = '_';
  for (uint32_t i = 0u; i < n; ++i) {
    out[4u + i] = digits[n - 1u - i];
  }
  out[total] = '\0';
  *out_len = total;
  return true;
}

static bool normalize_func_name(const char* raw, uint32_t raw_len, uint64_t base_addr,
                                char* out, uint32_t cap, uint32_t* out_len) {
  if (!raw || raw_len == 0u) {
    return format_default_sub_name(base_addr, out, cap, out_len);
  }
  // Allow ObjC method names like "-[Foo bar:]" by sanitizing into a valid C identifier
  // (raw name is still forwarded to ir_objc_swift for ObjC lowering).
  uint32_t start = 0u;
  while (start < raw_len && raw[start] == '_') ++start;
  const uint32_t rem = raw_len - start;
  if (rem == 0u || rem > kMaxNormNameLen || rem + 1u > cap) return false;
  for (uint32_t i = 0u; i < rem; ++i) {
    out[i] = is_ident_char(raw[start + i]) ? raw[start + i] : '_';
  }
  out[rem] = '\0';
  if (is_ascii_digit(out[0])) return false;
  *out_len = rem;
  return true;
}

static HexStatus try_emit_arm64_ir_pipeline_impl(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t emit_flags,
    const hex::decompiler::UserDecompileContext* session_uctx,
    const hex::til::TilView* session_til,
    const hex::decompiler::AbiProfile* session_abi,
    hex::decompiler::WorkBudget* session_budget,
    hex::Arena& emit_arena,
    hex::Arena* scratch_arena,
    const char** out_text,
    uint32_t* out_text_len,
    const HexLineMapEntry** out_linemap,
    uint32_t* out_linemap_count,
    bool* out_user_ctx_applied,
    uint32_t* out_loss_flags) {
  if (!words || word_count == 0u || word_count > kMaxWords || !out_text || !out_text_len) {
    return HEX_ERR_UNSUPPORTED;
  }
  if (static_cast<uint64_t>(word_count) * 4ULL > UINT64_MAX - base_addr) {
    return HEX_ERR_UNSUPPORTED;
  }
  // Phase 6: HEX_EMIT_FLAG_JS_PARITY is a no-op on ARM64.
  if ((emit_flags & HEX_EMIT_FLAG_DISABLE_IR_PIPELINE) != 0u) {
    return HEX_ERR_UNSUPPORTED;
  }

  char norm_name[kMaxNormNameLen + 1u];
  uint32_t norm_name_len = 0u;
  if (!normalize_func_name(func_name_utf8, func_name_len, base_addr,
                           norm_name, sizeof(norm_name), &norm_name_len)) {
    return HEX_ERR_UNSUPPORTED;
  }

  // Unified ARM64 IR v2 Pipeline:
  //   build_and_optimize_arm64_ssa -> materialize_ssa_call_sites ->
  //   propagate_ssa_types -> run_ir_c_backend (with types / call_abi / TypeEnv / user_context / til).
  // Applies UserDecompileContext natively inside ir_naming / ir_objc_swift (no post-hoc text pass).
  const bool is_swift =
      ((emit_flags & HEX_EMIT_FLAG_SWIFT_ABI) != 0u) ||
      (session_abi && session_abi->swift_abi) ||
      is_swift_abi_symbol_name(func_name_utf8, func_name_len);
  hex::abi::Arm64AbiVariant abi_variant = hex::decompiler::abi_variant_of(session_abi);
  if (is_swift) {
    abi_variant = hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64;
  }

  const hex::decompiler::UserDecompileContext* uctx_ptr = session_uctx;
  if (!uctx_ptr) {
    const auto& active_uctx = hex::decompiler::active_user_decompile_context();
    if (hex::decompiler::user_context_is_active(active_uctx)) {
      uctx_ptr = &active_uctx;
    }
  }

  hex::decompiler::ir::IrV2Inputs v2_in{};
  v2_in.words = words;
  v2_in.word_count = word_count;
  v2_in.base_addr = base_addr;
  v2_in.name = norm_name;
  v2_in.name_len = norm_name_len;
  v2_in.raw_name = (func_name_utf8 && func_name_len > 0u) ? func_name_utf8 : norm_name;
  v2_in.raw_name_len = (func_name_utf8 && func_name_len > 0u) ? func_name_len : norm_name_len;
  v2_in.abi_variant = abi_variant;
  v2_in.swift_abi = is_swift;
  v2_in.user_ctx = uctx_ptr;
  v2_in.til = session_til;
  v2_in.budget = session_budget;

  const size_t emit_mark = emit_arena.used();
  hex::decompiler::ir::IrV2Result v2_res{};
  HexStatus v2_st = HEX_ERR_UNSUPPORTED;

  if (scratch_arena && scratch_arena != &emit_arena) {
    hex::ArenaScope scratch_scope(*scratch_arena);
    v2_st = hex::decompiler::ir::decompile_arm64_ir_v2(
        emit_arena, *scratch_arena, v2_in, &v2_res);
  } else {
    // Disjoint sub-arena fallback when caller did not supply a separate scratch arena:
    // decompile_arm64_ir_v2 uses ArenaScope on scratch_arena while persisting results in out_arena.
    const size_t avail = (emit_arena.capacity() > emit_arena.used()) ? (emit_arena.capacity() - emit_arena.used()) : 0u;
    const size_t scratch_bytes = (avail / 2u) & ~static_cast<size_t>(15u);
    uint8_t* sub_buf = (scratch_bytes >= 1024u)
                           ? static_cast<uint8_t*>(emit_arena.alloc_bytes(scratch_bytes, 16u))
                           : nullptr;
    if (!sub_buf) {
      emit_arena.restore(emit_mark);
      return HEX_ERR_OOM;
    }
    hex::Arena sub_scratch;
    sub_scratch.init_fixed(sub_buf, scratch_bytes);
    hex::ArenaScope scratch_scope(sub_scratch);
    v2_st = hex::decompiler::ir::decompile_arm64_ir_v2(
        emit_arena, sub_scratch, v2_in, &v2_res);
  }

  if (v2_st != HEX_OK || !v2_res.text || v2_res.text_len == 0u) {
    emit_arena.restore(emit_mark);
    if (v2_st == HEX_ERR_OOM || v2_st == HEX_ERR_RESOURCE_LIMIT) {
      return v2_st;
    }
    return HEX_ERR_UNSUPPORTED;
  }

  *out_text = v2_res.text;
  *out_text_len = v2_res.text_len;
  if (out_linemap) *out_linemap = v2_res.linemap;
  if (out_linemap_count) *out_linemap_count = v2_res.linemap_count;
  if (out_user_ctx_applied) *out_user_ctx_applied = v2_res.user_ctx_applied;
  if (out_loss_flags) {
    uint32_t lf = HEX_DECOMP_LOSS_NONE;
    if (v2_res.partial_call_count > 0u || v2_res.guessed_call_count > 0u) {
      lf |= HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS;
    }
    *out_loss_flags = lf;
  }
  return HEX_OK;
}

}  // namespace

void set_ir_pipeline_scratch_arena(hex::Arena* scratch) {
  g_ir_scratch_arena = scratch;
}

HexStatus try_emit_arm64_ir_pipeline_session(
    hex::decompiler::DecompSession& session,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len) {
  session.reset_result();
  if (!session.emit) return HEX_ERR_INVALID_ARG;
  const char* txt = nullptr;
  uint32_t txt_len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  bool uctx_applied = false;
  uint32_t loss_flags = HEX_DECOMP_LOSS_NONE;
  const HexStatus st = try_emit_arm64_ir_pipeline_impl(
      words, word_count, base_addr, func_name_utf8, func_name_len,
      session.emit_flags, session.uctx, session.til, session.abi, &session.budget,
      *session.emit, session.scratch,
      &txt, &txt_len, &lm, &lm_cnt, &uctx_applied, &loss_flags);
  if (st == HEX_OK && txt && txt_len > 0u) {
    session.result.text = txt;
    session.result.text_len = txt_len;
    session.result.linemap = lm;
    session.result.linemap_count = lm_cnt;
    session.result.loss_flags = loss_flags;
    session.result.last_tier = HEX_DECOMP_TIER_PASS_IR_PIPELINE;
    session.result.user_ctx_applied = uctx_applied;
  }
  return st;
}

HexStatus try_emit_arm64_ir_pipeline(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t emit_flags,
    hex::Arena& emit_arena,
    const char** out_text,
    uint32_t* out_text_len,
    const HexLineMapEntry** out_linemap,
    uint32_t* out_linemap_count) {
  return try_emit_arm64_ir_pipeline_impl(
      words, word_count, base_addr, func_name_utf8, func_name_len,
      emit_flags, nullptr, nullptr, nullptr, nullptr,
      emit_arena, g_ir_scratch_arena,
      out_text, out_text_len, out_linemap, out_linemap_count, nullptr, nullptr);
}

}  // namespace hex::decompiler::passes
