#pragma once

#include <stdint.h>
#include "hex_abi.hpp"
#include "hex_core/arena.hpp"
#include "decompiler/c_emitter.hpp"

namespace hex::decompiler::passes {

void set_ir_pipeline_scratch_arena(hex::Arena* scratch);

// True ARM64 -> SSA-IR -> IR Optimizer -> CFG Structurizer -> C Emitter pipeline.
// Strictly fail-closed (returns HEX_ERR_UNSUPPORTED on any unsupported instruction,
// escaping stack pointer, general memory store, or irreducible CFG) so
// arm64_general_emit handles fallback safely.
// Returns true when emit_flags selects the readable IDA-class view.
inline bool is_arm64_ir_readable_view(uint32_t emit_flags = 0u) {
  return (emit_flags & HEX_DECOMP_FLAG_READABLE) != 0u;
}

// IR pipeline emitter. Pass emit_flags = 0u for recompilable C11 view,
// or include HEX_DECOMP_FLAG_READABLE for readable IDA-class view.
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
    uint32_t* out_linemap_count);

// Convenience entry point with default emit_flags = 0u (recompilable) and optional readable_view override.
inline HexStatus try_emit_arm64_ir_pipeline_with_view(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    hex::Arena& emit_arena,
    const char** out_text,
    uint32_t* out_text_len,
    const HexLineMapEntry** out_linemap,
    uint32_t* out_linemap_count,
    uint32_t emit_flags = 0u,
    bool readable_view = false) {
  const uint32_t flags = emit_flags | (readable_view ? HEX_DECOMP_FLAG_READABLE : 0u);
  return try_emit_arm64_ir_pipeline(
      words, word_count, base_addr, func_name_utf8, func_name_len, flags,
      emit_arena, out_text, out_text_len, out_linemap, out_linemap_count);
}

}  // namespace hex::decompiler::passes
