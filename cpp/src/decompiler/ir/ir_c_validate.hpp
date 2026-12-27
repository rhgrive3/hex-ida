#pragma once

#include <stdint.h>

#include "decompiler/ir/ir_c_backend.hpp"

namespace hex::decompiler::ir {

enum class IrV2OutputIntent : uint8_t { Display, Recompile };

// Freestanding post-lowering C AST validator (WO-1 §5.1-2 / §9).
// Walks the generated CFuncAst and IrCBackendResult once (zero heap, bounded
// depth) and reports semantic/structural defects so IR v2 fails closed rather
// than emitting broken C.
struct IrCValidateResult {
  bool ok = true;  // valid for the requested intent
  bool ambiguous_return = false;
  bool unresolved_jump_table = false;
  bool unresolved_post_call_gp = false;
  bool unresolved_post_call_fp = false;
  uint32_t annotated_arg_count = 0u;
  uint32_t unhandled_op_count = 0u;
  uint32_t annotated_op_count = 0u;  // subset of unhandled_op_count, see IrCBackendResult
  uint32_t undeclared_ref_count = 0u;
  uint32_t unknown_arg_count = 0u;
  uint32_t void_return_value_count = 0u;
  uint32_t unassigned_phi_count = 0u;
  uint32_t truncated_count = 0u;
  bool incomplete_ast = false;
  uint32_t empty_loop_body_count = 0u;  // Includes valid, explicit spin loops.
};

IrCValidateResult validate_ir_v2_c_output(const IrCBackendResult& backend,
    IrV2OutputIntent intent = IrV2OutputIntent::Recompile);

}  // namespace hex::decompiler::ir
