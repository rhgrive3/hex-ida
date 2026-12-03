#pragma once

#include <stdint.h>

#include "decompiler/ir/ir_c_backend.hpp"

namespace hex::decompiler::ir {

// Freestanding post-lowering C AST validator (WO-1 §5.1-2 / §9).
// Walks the generated CFuncAst and IrCBackendResult once (zero heap, bounded
// depth) and reports semantic/structural defects so IR v2 fails closed rather
// than emitting broken C.
struct IrCValidateResult {
  bool ok = true;
  uint32_t unhandled_op_count = 0u;
  uint32_t undeclared_ref_count = 0u;
  uint32_t unknown_arg_count = 0u;
  uint32_t void_return_value_count = 0u;
  uint32_t unassigned_phi_count = 0u;
  uint32_t truncated_count = 0u;
  uint32_t empty_loop_body_count = 0u;
};

IrCValidateResult validate_ir_v2_c_output(const IrCBackendResult& backend);

}  // namespace hex::decompiler::ir
