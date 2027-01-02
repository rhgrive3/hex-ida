#pragma once

#include <stddef.h>
#include <stdint.h>

#include <hex_core/hex_core.hpp>

#include "decompiler/ir/ir_ssa_call_abi.hpp"
#include "decompiler/ir/ir_types.hpp"
#include "decompiler/ir/c_ast.hpp"
#include "decompiler/ir/c_printer.hpp"
#include "decompiler/ir/ir_core.hpp"
#include "decompiler/ir/ir_expr_simplify.hpp"
#include "decompiler/ir/ir_naming.hpp"
#include "decompiler/ir/ir_objc_swift.hpp"
#include "decompiler/ir/ir_structurer.hpp"
#include "decompiler/user_context.hpp"

namespace hex::decompiler::ir {

// Shared by return recovery and C lowering. A coarse ABI prototype alone
// does not establish the signedness of a library return value.
const CFuncSig* library_signature(const SsaCallSite& site, hex::StringView name,
                                  uint32_t argc, const CType& result);
bool matches_library_pointer_return(const UserDecompileContext* ctx, const CType& result);

inline bool user_declares_void_return(const hex::decompiler::UserDecompileContext* ctx) {
  if (!ctx || !ctx->has_ret_type()) return false;
  const char* type = ctx->ret_type;
  uint32_t len = ctx->ret_type_len;
  while (len != 0u && (type[len - 1u] == ' ' || type[len - 1u] == '\t')) --len;
  return hex::StringView(type, len) == hex::StringView("void", 4u);
}

// End-to-end input bundle for the Phase 5 freestanding C backend pipeline:
//   ir_expr_simplify -> ir_naming -> ir_objc_swift -> c_ast -> ir_structurer -> c_printer
// All temporary tables, AST nodes, formatted C text, and linemap entries are allocated
// from a single caller-provided hex::Arena (zero heap allocations, zero external imports).
struct IrCBackendInput {
  IrInst* insts = nullptr;
  uint32_t* io_inst_count = nullptr;
  uint32_t inst_cap = 0u;

  const PhiArg* phi_args = nullptr;
  uint32_t phi_arg_count = 0u;

  const uint32_t* call_args = nullptr;
  uint32_t call_arg_count = 0u;

  BlockTerm* block_terms = nullptr;
  const FpReturnCandidates* fp_returns = nullptr;
  uint32_t ret_gp_x1 = kNoVal;
  uint8_t hfa_count = 0u;
  uint32_t block_count = 0u;
  uint32_t entry_block = 0u;

  // Optional per-block entry PCs (size >= block_count). When null, inferred from
  // the first live instruction in each block or from block_terms[b].pc.
  const uint64_t* block_addrs = nullptr;

  // Optional address range of the function's own code [code_begin, code_end).
  // An indirect branch to an address built from this range is an unrecovered
  // jump table. When code_end is 0, the block address range is used.
  uint64_t code_begin = 0ULL;
  uint64_t code_end = 0ULL;

  // Optional per-block switch metadata for TERM_SWITCH blocks.
  const StructurerSwitchTarget* const* switch_targets = nullptr;
  const uint32_t* switch_target_counts = nullptr;
  const int32_t* switch_defaults = nullptr;

  // Optional semantic metadata tables.
  const hex::decompiler::UserDecompileContext* user_ctx = nullptr;
  const TilSymbolTable* til_syms = nullptr;
  const ObjcSelectorTable* sel_table = nullptr;

  const IrTypeMap* types = nullptr;              // W2b: value id -> IrType (value ids = inst ids)
  const SsaCallAbiTable* call_abi = nullptr;     // W2a: per-call argument / return bindings
  const SsaCallRegSnapshot* call_snaps = nullptr;  // ObjC physical-register bindings
  uint32_t recursive_saved_gp_mask = 0u;  // Live, non-spill entry registers at self-calls.
  uint32_t call_snap_count = 0u;
  hex::til::TilView til_view = hex::til::TilView::empty();
};

struct IrCBackendConfig {
  ExprSimplifyConfig simplify{};
  IrNamingConfig naming{};
  ObjcSwiftConfig objc_swift{};
  StructurerOptions structurer{};
  CPrinterOptions printer{};

  // Fallback return type when UserDecompileContext does not specify one.
  CType ret_type = CType::i(64u);

  // When false (default), lowered ObjC message sends render as `[recv sel:arg]`.
  // When true, they render as C calls `objc_msgSend(recv, "sel:", arg)`.
  bool objc_c_syntax = false;

  // #10016. Only Display can publish explicitly marked ABI gaps in
  // pseudo-C. Direct backend callers use the strict contract by default.
  bool display_abi_gaps = false;
  // See HEX_EMIT_FLAG_SOLE_RENDERER. Ignored without display_abi_gaps.
  bool sole_renderer = false;
  // Interactive display: print page + offset as one address
  // (ir_global_display.hpp). Ignored without display_abi_gaps.
  bool fold_global_addresses = false;
  bool display_objc_void_method = false;  // Verified v16@0:8 for this IMP.
  hex::Span<const uint8_t> display_elf{};
  const CFuncSig* forwarded_signature = nullptr;  // Direct, register-preserving wrapper.
  // SSA store IDs whose lvalue must match the recovered return pointee.
  hex::Span<const uint32_t> returned_pointer_stores{};
  bool forwards_library_gp = false;  // Every RET directly forwards a verified GP library result.
};

struct IrCBackendResult {
  bool ok = false;
  bool arena_oom = false;
  bool unsupported_gp_return = false;

  CPrintResult printed{};
  CFuncAst func_ast{};
  StructurerResult structurer{};
  ExprSimplifyStats simplify_stats{};
  SwiftAbiSummary swift_abi{};

  uint32_t var_count = 0u;
  uint32_t call_count = 0u;
  uint32_t lowered_objc_swift_count = 0u;
  uint32_t partial_call_count = 0u;
  uint32_t guessed_call_count = 0u;
  uint64_t uncertain_call_pc = UINT64_MAX;
  uint32_t typed_value_count = 0u;

  // Fail-closed validation (WO-1 §5.1-2). Any non-zero value in the first four
  // means the printed C is not a faithful rendering of the IR: an op without C
  // lowering, a reference to a variable without a declaration, an unknown call
  // argument, or a PHI that could not be turned into assignments.
  // validate_ir_v2_c_output() (ir_c_validate.hpp) rejects such output.
  uint32_t unhandled_op_count = 0u;
  // A subset of unhandled_op_count, nonzero only with display_abi_gaps: the
  // operation is printed in place as a named unresolved helper (exclusives,
  // barriers, PAC, SVC, system registers, undecoded words).
  uint32_t annotated_op_count = 0u;
  uint32_t undeclared_ref_count = 0u;
  uint32_t unknown_arg_count = 0u;
  uint32_t unassigned_phi_count = 0u;
  // A subset of unknown_arg_count. The counters track separate diagnostic
  // events, not unique argument registers: an explicit slot placeholder and
  // a call-wide ABI-gap note may both be emitted for one call. Display
  // annotations must not erase evidence for the strict validator.
  uint32_t annotated_arg_count = 0u;
  bool ambiguous_return = false;
  uint32_t void_ret_value_drops = 0u;  // informational: dropped x0 of a void function
  uint32_t phi_copy_count = 0u;
  uint32_t phi_split_edges = 0u;
  uint32_t phi_temp_count = 0u;
  bool validate_failed() const {
    return ambiguous_return || func_ast.arm64_jumpout_helper || func_ast.arm64_post_call_gp_helper ||
           func_ast.arm64_post_call_s_helper || func_ast.arm64_post_call_d_helper ||
           func_ast.arm64_post_call_q_helper ||
           unhandled_op_count != 0u || undeclared_ref_count != 0u ||
           unknown_arg_count != 0u || unassigned_phi_count != 0u;
  }
  size_t arena_bytes_used = 0u;
};

// Runs the complete Phase 5 C backend pipeline separating persistent C output
// (`out_arena`: printed text + linemap) from temporary lowering/AST buffers
// (`scratch_arena`), avoiding heap allocations and keeping `out_arena` compact.
IrCBackendResult run_ir_c_backend(hex::Arena& out_arena,
                                  hex::Arena& scratch_arena,
                                  const IrCBackendInput& input,
                                  const IrCBackendConfig& config = {});

// Convenience single-arena overload (delegates with out_arena == scratch_arena).
inline IrCBackendResult run_ir_c_backend(hex::Arena& arena,
                                         const IrCBackendInput& input,
                                         const IrCBackendConfig& config = {}) {
  return run_ir_c_backend(arena, arena, input, config);
}

}  // namespace hex::decompiler::ir
