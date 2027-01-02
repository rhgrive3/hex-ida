#pragma once

#include <stdint.h>

#include "decompiler/ir/c_ast.hpp"
#include "decompiler/ir/ir_core.hpp"
#include "decompiler/ir/ir_naming.hpp"

namespace hex::decompiler::ir {

// Interactive display only (HEX_EMIT_FLAG_FOLD_GLOBALS). Prints the address of
// a global as one name instead of an ADRP page plus an offset:
//   *(uint64_t*)((uint8_t*)unk_1025D0000 + 0x8E8) -> *(uint64_t*)unk_1025D08E8
//   (uint64_t)unk_1025D0000 + 2280 + x           -> (uint64_t)unk_1025D08E8 + x
// The access type does not change. Only byte arithmetic with a non-negative
// constant is folded; every other use of the page keeps its expression.
// Shared expression nodes keep their value, so all their parents stay valid.
void fold_global_addresses(hex::Arena& arena, CFuncAst* func, const IrInst* insts, uint32_t inst_count,
                           const IrNameTable* names);

// Cross-check all page uses before binding the live writable object.
void resolve_linked_storage(hex::Arena& arena, CFuncAst* func, const IrInst* insts, uint32_t inst_count,
                            const IrNameTable* names, hex::Span<const uint8_t> image);

// Interactive display only. After temporary folding, project verified
// literals onto complete pointer operands and leave memory loads intact.
void display_elf_strings(hex::Arena& arena, CFuncAst* func, const IrInst* insts, uint32_t inst_count,
                         const IrNameTable* names, hex::Span<const uint8_t> display_elf);

}  // namespace hex::decompiler::ir
