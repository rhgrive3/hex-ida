#include "semantics/resident_ir.hpp"
#include "decompiler/passes/arm64_ir_pipeline.hpp"

#include <stddef.h>
#include <stdint.h>

#include "decompiler/ir/arm64_decode.hpp"
#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "decompiler/user_context_apply.hpp"
#include "hex_core/hex_core.hpp"

namespace hex::decompiler::passes {

namespace {

static hex::Arena* g_ir_scratch_arena = nullptr;

static constexpr uint32_t kMaxWords = hex::decompiler::ir::kMaxSsaWords;
static constexpr uint32_t kMaxTextBytes = 256u * 1024u;
static constexpr uint32_t kMaxLineMap = 2048u;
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
    hex::Arena& emit_arena,
    hex::Arena* scratch_arena,
    const char** out_text,
    uint32_t* out_text_len,
    const HexLineMapEntry** out_linemap,
    uint32_t* out_linemap_count) {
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

  hex::Arena& scratch = scratch_arena ? *scratch_arena : emit_arena;
  hex::ArenaScope scratch_scope(scratch);

  char norm_name[kMaxNormNameLen + 1u];
  uint32_t norm_name_len = 0u;
  if (!normalize_func_name(func_name_utf8, func_name_len, base_addr,
                           norm_name, sizeof(norm_name), &norm_name_len)) {
    return HEX_ERR_UNSUPPORTED;
  }

  // Unified ARM64 IR Pipeline:
  //   arm64_decode -> ir_ssa (up to 8192 words, irreducible CFG OK) -> ir_c_backend
  // Applies UserDecompileContext natively inside ir_naming / ir_objc_swift (no post-hoc text pass).
  const bool is_swift =
      ((emit_flags & HEX_EMIT_FLAG_SWIFT_ABI) != 0u) ||
      is_swift_abi_symbol_name(func_name_utf8, func_name_len);
  hex::decompiler::ir::SsaBuildOptions ssa_opts{};
  ssa_opts.is_swift_abi = is_swift;
  ssa_opts.run_optimize = true;

  hex::decompiler::ir::SsaFunction ssa_fn{};
  const HexStatus ssa_st = hex::decompiler::ir::build_and_optimize_arm64_ssa(
      scratch, words, word_count, base_addr, &ssa_opts, &ssa_fn);
  if (ssa_st != HEX_OK || ssa_fn.num_blocks == 0u) {
    return HEX_ERR_UNSUPPORTED;
  }

  const auto& active_uctx = hex::decompiler::active_user_decompile_context();
  const hex::decompiler::UserDecompileContext* uctx_ptr =
      hex::decompiler::user_context_is_active(active_uctx) ? &active_uctx : nullptr;

  hex::decompiler::ir::IrCBackendInput bin{};
  bin.insts = ssa_fn.insts;
  bin.io_inst_count = &ssa_fn.num_insts;
  bin.inst_cap = ssa_fn.inst_cap;
  bin.phi_args = ssa_fn.phi_args;
  bin.phi_arg_count = ssa_fn.num_phi_args;
  bin.block_terms = ssa_fn.terms;
  bin.block_count = ssa_fn.num_blocks;
  bin.entry_block = 0u;
  bin.block_addrs = ssa_fn.blk_addr;
  bin.user_ctx = uctx_ptr;

  hex::decompiler::ir::IrCBackendConfig bcfg{};
  bcfg.naming.is_swift_abi = is_swift;
  bcfg.naming.default_func_name = norm_name;
  bcfg.naming.default_func_name_len = norm_name_len;
  bcfg.naming.func_addr = base_addr;
  bcfg.objc_swift.func_name = (func_name_utf8 && func_name_len > 0u) ? func_name_utf8 : norm_name;
  bcfg.objc_swift.func_name_len = (func_name_utf8 && func_name_len > 0u) ? func_name_len : norm_name_len;
  if (!ssa_fn.has_ret_val) {
    bcfg.ret_type = hex::decompiler::ir::CType::void_t();
  } else if (ssa_fn.ret_width == 32u) {
    bcfg.ret_type = hex::decompiler::ir::CType::u(32u);
  } else {
    bcfg.ret_type = hex::decompiler::ir::CType::i(64u);
  }
  bcfg.printer.indent_spaces = 4u;
  bcfg.printer.max_text_bytes = kMaxTextBytes;
  bcfg.printer.max_linemap_entries = kMaxLineMap;

  const hex::decompiler::ir::IrCBackendResult bres =
      hex::decompiler::ir::run_ir_c_backend(scratch, bin, bcfg);
  if (!bres.ok || !bres.printed.ok || !bres.printed.text || bres.printed.text_len == 0u) {
    return HEX_ERR_UNSUPPORTED;
  }

  const size_t emit_mark = emit_arena.used();
  char* out_buf = emit_arena.alloc<char>(bres.printed.text_len + 1u);
  HexLineMapEntry* out_lm = nullptr;
  if (bres.printed.linemap_count > 0u && bres.printed.linemap) {
    out_lm = emit_arena.alloc<HexLineMapEntry>(bres.printed.linemap_count);
  }
  if (!out_buf || (bres.printed.linemap_count > 0u && bres.printed.linemap && !out_lm)) {
    emit_arena.restore(emit_mark);
    return HEX_ERR_OOM;
  }
  hex::mem_copy(out_buf, bres.printed.text, bres.printed.text_len);
  out_buf[bres.printed.text_len] = '\0';
  if (out_lm && bres.printed.linemap_count > 0u) {
    hex::mem_copy(out_lm, bres.printed.linemap,
                  static_cast<size_t>(bres.printed.linemap_count) * sizeof(HexLineMapEntry));
  }
  *out_text = out_buf;
  *out_text_len = bres.printed.text_len;
  if (out_linemap) *out_linemap = out_lm;
  if (out_linemap_count) *out_linemap_count = bres.printed.linemap_count;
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
  const HexStatus st = try_emit_arm64_ir_pipeline_impl(
      words, word_count, base_addr, func_name_utf8, func_name_len,
      session.emit_flags, *session.emit, session.scratch,
      &txt, &txt_len, &lm, &lm_cnt);
  if (st == HEX_OK && txt && txt_len > 0u) {
    session.result.text = txt;
    session.result.text_len = txt_len;
    session.result.linemap = lm;
    session.result.linemap_count = lm_cnt;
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
      emit_flags, emit_arena, g_ir_scratch_arena,
      out_text, out_text_len, out_linemap, out_linemap_count);
}

}  // namespace hex::decompiler::passes
