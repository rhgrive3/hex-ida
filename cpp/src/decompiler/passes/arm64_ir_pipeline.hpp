#pragma once

#include <stdint.h>
#include "hex_abi.hpp"
#include "hex_core/arena.hpp"
#include "decompiler/c_emitter.hpp"
#include "decompiler/decomp_session.hpp"

namespace hex::decompiler::passes {

HexStatus infer_arm64_leaf_proto(hex::Arena& scratch, UserDecompileContext& ctx, uint64_t addr,
                                 const uint32_t* words, uint32_t word_count);

void set_ir_pipeline_scratch_arena(hex::Arena* scratch);

// Resolve an exact known C/POSIX library call prototype by symbol name
// (stripping standard loader/import prefixes such as _, imp., plt., sym.imp., __imp_).
// Returns false for unknown symbols (never fabricates prototypes for sub_*).
bool resolve_known_library_call_proto(
    const char* sym_name,
    hex::abi::CallPrototype* out,
    hex::abi::TypeDesc* arg_buf,
    uint32_t max_args,
    bool verified_import = false);

// Share the fixed-ABI contract between callee mapping and session emission.
bool summarize_explicit_arm64_callee(const UserDecompileContext& ctx, const CallProtoEntry& pe,
                                     ir::Arm64KnownCallee& out);

// Session-contextualized ARM64 IR pipeline entrypoint (Phase 1).
// Uses session.emit, session.scratch (falls back to session.emit if null), and
// session.emit_flags; writes outputs into session.result.
HexStatus try_emit_arm64_ir_pipeline_session(
    hex::decompiler::DecompSession& session,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len);

// True ARM64 -> SSA-IR -> IR Optimizer -> CFG Structurizer -> C Emitter pipeline.
// Strictly fail-closed (returns HEX_ERR_UNSUPPORTED on any unsupported instruction,
// escaping stack pointer, general memory store, or irreducible CFG) so
// arm64_general_emit handles fallback safely.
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

}  // namespace hex::decompiler::passes
