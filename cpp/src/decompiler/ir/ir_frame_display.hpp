#pragma once

#include <stdint.h>

#include "decompiler/ir/c_ast.hpp"

namespace hex::decompiler::ir {

// The struct variable that name_frame_objects declares.
inline const hex::StringView kFrameObject("frame", 5u);

// Display C only. Gives the bytes of `uint8_t stack_frame[frame_size]` names:
//   *(uint64_t*)((uint64_t)(stack_frame + 64) - 56) -> frame.local_38
// `local_38` is the slot at entry SP - 0x38. The object stays one contiguous
// struct whose members sit at the original offsets, so an escaped member
// address still reaches every byte that the original address reaches.
// Three or more entry-register saves become one __hex_save_entry_registers
// call that names each register in slot order; no save is dropped.
//
// Uses that are not a constant offset keep an explicit address expression.
// Leaves the AST unchanged when it cannot place every use.
// `arena` holds the AST; `scratch` is restored before the call returns.
void name_frame_objects(hex::Arena& arena, hex::Arena& scratch, CFuncAst* func, uint64_t frame_size);

}  // namespace hex::decompiler::ir
