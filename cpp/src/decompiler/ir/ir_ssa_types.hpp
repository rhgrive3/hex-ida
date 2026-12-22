#ifndef HEX_DECOMPILER_IR_SSA_TYPES_HPP
#define HEX_DECOMPILER_IR_SSA_TYPES_HPP

#include <stddef.h>
#include <stdint.h>

#include "../../../include/hex_abi.hpp"
#include "../../../include/hex_core/hex_core.hpp"
#include "ir_ssa.hpp"
#include "ir_type_env.hpp"
#include "ir_types.hpp"

#ifdef __cplusplus

namespace hex {
namespace decompiler {
namespace ir {

// ============================================================================
// W2b — Constraint-Based Type Propagation over the SSA IR (SsaFunction)
// ============================================================================
//
// Same lattice (`IrType`), join (`join_ir_types`), precedence
// (USER_CONTEXT > DWARF > TIL > ABI > INFERRED), conflict recording
// (TypeEnv::conflicts) and budget semantics as `propagate_ir_types`
// (Resident IR), applied to `SsaFunction`.
//
// Value ids are SSA instruction ids: `out_map->value_count == fn.num_insts`,
// and `out_map->type_of(i)` is the type of the value defined by `fn.insts[i]`.
// Dead instructions (`dead != 0`) generate no constraints.
//
// TypePropConfig (shared with the Resident solver):
//   - value_names[].ssa_value_id = SSA inst id (e.g. an entry OP_PARAM).
//     Unnamed GP entry params x0..x7 are implicitly named "a1".."a8" so the
//     function's own prototype (TypeEnv ABI hints / add_abi_func_sig) and
//     user_context variable types seed them. FP/SIMD v0..v7 use "fa1".."fa8"
//     independently for named TypeEnv hints.
//   - call_sites[].inst_id = SSA inst id of OP_CALL / OP_ICALL / OP_TAILCALL;
//     arg_ssa_ids[] = SSA inst ids of the argument values.
//
// Constraint sources:
//   - OP_MEM_LOAD / OP_MEM_STORE / OP_LOAD: base is a pointer; value type from
//     mem_bytes + mem_flags (SIGNED / FP_SIMD) unless a user_context struct
//     field or a multi-level pointer type supplies it.
//   - OP_ADD / OP_SUB with a pointer and a constant: STRUCT_OFFSET.
//   - OP_ADDR_GLOBAL: pointer (no TIL global-type API exists; pointer only).
//   - OP_CALL / OP_TAILCALL / OP_ICALL: TIL prototype by callee name.
//   - OP_ICALL / indirect OP_TAILCALL target: function.
//   - OP_FP_*: float / double by width; FCVTZS/FCVTZU -> int; SCVTF/UCVTF -> float.
//   - OP_SEXT / OP_ZEXT / OP_ASR / OP_LSR / OP_UDIV / OP_SDIV / OP_NEG: signedness.
//   - OP_PHI / OP_COPY / OP_SELECT / OP_FP_SELECT / OP_NOT / OP_FLAG_SUB /
//     OP_FLAG_ADD: join of operands.
//   - OP_ATOMIC_*: address operand is a pointer.
//   - TERM_RET value: user_context return type / ABI return hint (non-FP only:
//     TERM_RET carries x0).
//   - OP_CALL_CLOBBER (FULL and KEEP_LO64): no type; never inherits the
//     pre-call value or the call's return type.
//   - OP_CONST and every other / unknown op: no type (G9).
//
// Returns HEX_ERR_RESOURCE_LIMIT with a deterministic partial map when
// work_budget or max_iterations is exhausted; HEX_ERR_OOM on arena exhaustion;
// HEX_ERR_INVALID_ARG when out_map is null.
HexStatus propagate_ssa_types(
    const SsaFunction& fn,
    TypeEnv& env,
    hex::Arena& result_arena,
    hex::Arena& scratch_arena,
    IrTypeMap* out_map,
    const TypePropConfig* config = nullptr,
    TypePropStats* out_stats = nullptr);

}  // namespace ir
}  // namespace decompiler
}  // namespace hex

#endif  // __cplusplus

#endif  // HEX_DECOMPILER_IR_SSA_TYPES_HPP
