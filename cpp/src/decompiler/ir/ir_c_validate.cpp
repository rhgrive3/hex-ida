#include "decompiler/ir/ir_c_validate.hpp"

namespace hex::decompiler::ir {

namespace {

static constexpr uint32_t kMaxValidateDepth = 128u;

static bool stmt_is_empty_block(const CStmt* s) {
  if (!s) return true;
  if (s->kind == CSTMT_BLOCK) {
    return s->stmt_count == 0u;
  }
  return false;
}

static void walk_stmt(const CStmt* s, bool is_void_fn, uint32_t depth, IrCValidateResult* out) {
  if (!s || out->incomplete_ast) return;
  // B6-004 (test_validator_fail_closed_and_void_return): a 130-block
  // chain may hide return 42 in a void function. Never certify a prefix.
  if (depth >= kMaxValidateDepth) {
    out->incomplete_ast = true;
    return;
  }

  if (s->kind == CSTMT_RETURN && is_void_fn && s->expr != nullptr) {
    ++out->void_return_value_count;
  }
  if ((s->kind == CSTMT_WHILE || s->kind == CSTMT_DO_WHILE || s->kind == CSTMT_FOR) &&
      stmt_is_empty_block(s->body)) {
    ++out->empty_loop_body_count;
    // B6-004: CBZ X0, .; RET has a real empty body. A missing statement
    // is different from an explicit empty block (same regression above).
    if (!s->body) out->incomplete_ast = true;
  }

  walk_stmt(s->body, is_void_fn, depth + 1u, out);
  walk_stmt(s->else_body, is_void_fn, depth + 1u, out);
  if (s->stmts) {
    for (uint32_t i = 0u; i < s->stmt_count; ++i) {
      walk_stmt(s->stmts[i], is_void_fn, depth + 1u, out);
    }
  }
  if (s->cases) {
    for (uint32_t i = 0u; i < s->case_count; ++i) {
      walk_stmt(s->cases[i].body, is_void_fn, depth + 1u, out);
    }
  }
}

}  // namespace

IrCValidateResult validate_ir_v2_c_output(const IrCBackendResult& backend,
                                            IrV2OutputIntent intent) {
  IrCValidateResult res{};
  res.unhandled_op_count = backend.unhandled_op_count;
  res.annotated_op_count = backend.annotated_op_count;
  res.undeclared_ref_count = backend.undeclared_ref_count;
  res.unknown_arg_count = backend.unknown_arg_count;
  res.annotated_arg_count = backend.annotated_arg_count;
  res.ambiguous_return = backend.ambiguous_return;
  res.unassigned_phi_count = backend.unassigned_phi_count;
  res.truncated_count = backend.printed.truncated ? 1u : 0u;

  const bool is_void_fn = (backend.func_ast.ret_type.kind == CTYPE_VOID &&
                           backend.func_ast.ret_type.ptr_depth == 0u);
  walk_stmt(backend.func_ast.body, is_void_fn, 0u, &res);

  // PR #10016: a Display call with an annotated V0 hole before V1
  // must still fail a second, strict validation of the very same AST.
  // Unannotated defects remain fatal for either intent. See
  // test_ir_indirect_call_native and test_outgoing_stack_at_equal_or_distinct_sp_join.
  // REG-DISPLAY-ANNOTATED-OP (corpus 1858, DMB ISHLD): an operation printed in
  // place as a named unresolved helper is a visible loss, not a wrong value.
  // Any other unhandled operation still rejects both intents. See
  // test_display_unmodeled_effects_native.
  const bool display = intent == IrV2OutputIntent::Display;
  res.unresolved_jump_table = backend.func_ast.arm64_jumpout_helper;
  res.unresolved_post_call_gp = backend.func_ast.arm64_post_call_gp_helper;
  res.unresolved_post_call_fp = backend.func_ast.arm64_post_call_s_helper || backend.func_ast.arm64_post_call_d_helper ||
                                backend.func_ast.arm64_post_call_q_helper;
  res.ok = ((display || (!res.ambiguous_return && !res.unresolved_jump_table &&
                          !res.unresolved_post_call_gp && !res.unresolved_post_call_fp)) &&
            res.unhandled_op_count == (display ? res.annotated_op_count : 0u) &&
            res.undeclared_ref_count == 0u &&
            res.unknown_arg_count == (display ? res.annotated_arg_count : 0u) &&
            !res.incomplete_ast &&
            res.void_return_value_count == 0u &&
            res.unassigned_phi_count == 0u &&
            res.truncated_count == 0u);
  return res;
}

}  // namespace hex::decompiler::ir
