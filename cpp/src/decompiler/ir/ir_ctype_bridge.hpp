#pragma once

#include "decompiler/ir/c_ast.hpp"
#include "decompiler/ir/ir_type_env.hpp"

namespace hex::decompiler::ir {

// IrType (W2 type lattice) -> CType (C AST). Strings are cloned into `builder`'s arena.
// UNKNOWN -> CType::unknown(). Never invents a struct name or a signedness.
CType ctype_from_ir_type(CAstBuilder& builder, const IrType& t);

}  // namespace hex::decompiler::ir
