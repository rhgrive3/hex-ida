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

// Evidence for a returned allocation carried through one or more PHIs.
// IDs are local to fn. The caller must verify the prototypes of every
// origin and every stored value before projecting a pointer type.
struct SsaReturnedStorage {
  static constexpr uint32_t capacity = 16u;
  uint32_t origins[capacity];
  uint32_t stores[capacity];
  bool resize[capacity];
  uint32_t origin_count;
  uint32_t element_count;
};

bool collect_returned_storage(const SsaFunction& fn, const IrTypeMap& types,
                              const uint32_t* words, SsaReturnedStorage& out);

// SSA ids are local to the originating function. On the latch edge add
// step modulo 2^bits, then apply the recorded extension at the use. This
// describes a recurrence, even when the loop body executes zero times.
struct SsaLoopIndex {
  enum class Extension : uint8_t { None, Uxtw, Sxtw };
  uint32_t header = kNoVal;
  uint32_t phi = kNoVal;
  uint32_t initial = kNoVal;
  int32_t step = 0;  // Zero means no proven recurrence.
  uint8_t bits = 0;
  Extension extension = Extension::None;
};

// Storage observations, not declarations. A fixed offset has stride 0.
// Even adjacent identical observations do not establish array length,
// object size or the absence of aliases. Distinct uses remain separate.
struct SsaLayoutAccess {
  uint64_t function;
  uint64_t pc;
  uint64_t call_pc;
  int32_t offset;
  uint8_t gp;
  uint8_t bytes;
  uint8_t stride;  // Byte scale per index unit, independent of access width.
  bool write;
  bool self_link;
  SsaLoopIndex index{};

  // Nominal change per backedge. W wrap or a sign transition can make
  // successive addresses discontinuous. Never use this for bounds.
  int64_t nominal_step_bytes() const {
    return static_cast<int64_t>(index.step) * stride;
  }
};

struct SsaDataLayout {
  static constexpr uint32_t capacity = 32u;
  uint64_t function;
  hex::abi::Arm64AbiVariant abi;
  bool complete;
  uint32_t count;
  SsaLayoutAccess accesses[capacity];

  void append(const SsaLayoutAccess& access) {
    if (count < capacity) accesses[count++] = access;
    else complete = false;
  }
};

// Pass via IrV2Inputs::type_env->layouts. Inputs must be immutable
// summaries of distinct, verified function entries in the same image.
// Only local observations are imported. No cross-session state is kept.
struct SsaLayoutAnalysis {
  const SsaDataLayout* callees = nullptr;
  uint32_t callee_count = 0u;
  SsaDataLayout result{};
  // Solved X0..X7 types for a single verified mapped leaf, if available.
  const IrType* direct_gp_types = nullptr;
};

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
