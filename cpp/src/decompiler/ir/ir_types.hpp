#ifndef HEX_DECOMPILER_IR_TYPES_HPP
#define HEX_DECOMPILER_IR_TYPES_HPP

#include <stddef.h>
#include <stdint.h>

#include "../../../include/hex_abi.hpp"
#include "../../../include/hex_core/hex_core.hpp"
#include "../../abi/arm64_abi_classifier.hpp"
#include "../../semantics/resident_ir.hpp"
#include "ir_type_env.hpp"

#ifdef __cplusplus

namespace hex {
namespace decompiler {
namespace ir {

// ============================================================================
// §4 Phase 4b (S6) — Constraint-Based IR Type Propagation Engine
// ============================================================================
//
// Replaces legacy integer-bitmask-only inference (`infer_ssa_types`) with a
// freestanding, deterministic, fixed-point constraint solver operating over
// the `IrType` / `TypeEnv` lattice:
//   UNKNOWN, INT_N, UINT_N, PTR, STRUCT_OFFSET, FLOAT, DOUBLE, VEC, FUNC
//
// Strict precedence order (from TypeEnv):
//   USER_CONTEXT (5) > DWARF (4) > TIL (3) > ABI (2) > INFERRED (1) > NONE (0)
//
// G1: Freestanding C++20, zero heap allocation, zero libm / external imports.
// G9: Values with no type evidence remain TypeKind::UNKNOWN (never fabricated).

// Extended IrInst::flags metadata bits for LOAD/STORE instructions (bits 8..15).
// Bits 0..4 remain owned by resident_ir.hpp (HEX_IR_SUBOP_MASK / HEX_IR_FLAG_WIDTH32).
static constexpr uint16_t kIrTypeFlagMemWidthShift = 8u;
static constexpr uint16_t kIrTypeFlagMemWidthMask  = 0x0700u;
static constexpr uint16_t kIrTypeFlagMemWidth8     = 1u << kIrTypeFlagMemWidthShift;
static constexpr uint16_t kIrTypeFlagMemWidth16    = 2u << kIrTypeFlagMemWidthShift;
static constexpr uint16_t kIrTypeFlagMemWidth32    = 3u << kIrTypeFlagMemWidthShift;
static constexpr uint16_t kIrTypeFlagMemWidth64    = 4u << kIrTypeFlagMemWidthShift;
static constexpr uint16_t kIrTypeFlagMemWidth128   = 5u << kIrTypeFlagMemWidthShift;
static constexpr uint16_t kIrTypeFlagMemSigned     = 0x0800u;
static constexpr uint16_t kIrTypeFlagMemFloat      = 0x1000u;
static constexpr uint16_t kIrTypeFlagMemVec        = 0x2000u;

inline constexpr uint16_t make_mem_type_flags(
    uint16_t bit_width,
    bool is_signed = false,
    bool is_float = false,
    bool is_vec = false) {
  uint16_t wcode = 0u;
  if (bit_width == 8u) {
    wcode = kIrTypeFlagMemWidth8;
  } else if (bit_width == 16u) {
    wcode = kIrTypeFlagMemWidth16;
  } else if (bit_width == 32u) {
    wcode = kIrTypeFlagMemWidth32;
  } else if (bit_width == 64u) {
    wcode = kIrTypeFlagMemWidth64;
  } else if (bit_width == 128u) {
    wcode = kIrTypeFlagMemWidth128;
  }
  uint16_t f = wcode;
  if (is_signed) f = static_cast<uint16_t>(f | kIrTypeFlagMemSigned);
  if (is_float)  f = static_cast<uint16_t>(f | kIrTypeFlagMemFloat);
  if (is_vec)    f = static_cast<uint16_t>(f | kIrTypeFlagMemVec);
  return f;
}

// Default deterministic solver budgets.
static constexpr uint32_t kDefaultTypePropWorkBudget = 16384u;
static constexpr uint32_t kDefaultTypePropMaxIters   = 64u;

// Optional binding between an SSA value ID and its source-level variable name.
// Used to seed user_context / DWARF / ABI hints and label TypeConflict diagnostics.
struct IrValueName {
  uint32_t ssa_value_id;
  const char* name;
  uint32_t name_len;  // 0 => compute NUL-terminated length
};

static constexpr uint32_t kIrCallMaxPieces = 4u;  // matches hex::abi::kMaxClassifierPieces

// Matches hex::decomp::ir::CallReturnKind (0 = VOID, 1 = GPR1, 2 = GPR2,
// 3 = FP_SCALAR, 4 = HFA_HVA, 5 = SRET_X8, 6 = SWIFT_MULTI, 7 = UNKNOWN).
enum class IrCallRetKind : uint8_t {
  VOID = 0,
  GPR1 = 1,
  GPR2 = 2,
  FP_SCALAR = 3,
  HFA_HVA = 4,
  SRET_X8 = 5,
  SWIFT_MULTI = 6,
  UNKNOWN = 7,
};

// Optional call-site metadata for HEX_IR_OP_CALL instructions.
// Allows TIL prototype lookup and >3-argument seeding without modifying IrInst.
// New ABI-classified fields are 0-initialized by default for backwards compatibility.
struct IrCallSiteMeta {
  uint32_t inst_id;
  const char* callee_name;
  uint32_t callee_name_len;  // 0 => compute NUL-terminated length
  uint32_t arg_count;        // 0 => fallback to ABI-classified GP regs (unless has_abi_args != 0)
  uint32_t arg_ssa_ids[HEX_TIL1_MAX_ARITY];
  uint8_t has_abi_args = 0u;      // 1 => arg_count/arg_ssa_ids/arg_piece_ssa_ids came from ABI classifier
  uint8_t has_abi_ret = 0u;       // 1 => ret_kind/ret_value_count/ret_value_ids/sret_value_id are populated
  uint8_t ret_kind = 0u;          // IrCallRetKind
  uint8_t ret_value_count = 0u;   // <= kIrCallMaxPieces
  uint8_t arg_piece_counts[HEX_TIL1_MAX_ARITY]{};
  uint32_t ret_value_ids[kIrCallMaxPieces]{};
  uint32_t sret_value_id = 0xFFFFFFFFu;
  uint32_t arg_piece_ssa_ids[HEX_TIL1_MAX_ARITY][kIrCallMaxPieces]{};
};

// Optional solver configuration and external metadata bindings.
struct TypePropConfig {
  uint32_t work_budget;     // 0 => kDefaultTypePropWorkBudget
  uint32_t max_iterations;  // 0 => kDefaultTypePropMaxIters
  const IrValueName* value_names;
  uint32_t value_name_count;
  const IrCallSiteMeta* call_sites;
  uint32_t call_site_count;
  // Used by the live SSA solver only when a TIL call has no classified site
  // arguments or return. Callers without a target retain the AAPCS64 default.
  hex::abi::Arm64AbiVariant abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
};

// Deterministic telemetry returned by `propagate_ir_types`.
struct TypePropStats {
  uint32_t value_count;
  uint32_t iterations;
  uint32_t work_steps;
  uint32_t seeds_applied;
  uint32_t til_calls_resolved;
  uint32_t til_calls_unmounted;
  uint32_t struct_offsets_inferred;
  uint32_t typed_value_count;
  uint32_t unknown_value_count;
  uint32_t conflict_count;
  uint8_t converged;
  uint8_t budget_exhausted;
  uint16_t reserved;
};

// Persistent per-SSA-value type map allocated on caller's `result_arena`.
struct IrTypeMap {
  static constexpr uint32_t kChunkShift = 6u;
  static constexpr uint32_t kChunkSize = 1u << kChunkShift;

  uint32_t value_count;
  IrType* types;
  TypeSource* sources;
  uint32_t* compact_ids = nullptr;
  IrType** type_chunks = nullptr;
  uint32_t unique_count = 0u;
  uint32_t chunk_cap = 0u;
  // X0-X7 whose only pointer evidence is scaled memory addressing.
  // This establishes storage type but cannot justify a C array subscript.
  uint8_t indexed_gp_mask = 0u;

  void reset() {
    value_count = 0u;
    types = nullptr;
    sources = nullptr;
    compact_ids = nullptr;
    type_chunks = nullptr;
    unique_count = 0u;
    chunk_cap = 0u;
    indexed_gp_mask = 0u;
  }

  IrType type_of(uint32_t ssa_value_id) const {
    if (compact_ids != nullptr && ssa_value_id < value_count) {
      const uint32_t tid = compact_ids[ssa_value_id];
      if (tid < unique_count && type_chunks != nullptr) {
        return type_chunks[tid >> kChunkShift][tid & (kChunkSize - 1u)];
      }
      return IrType::unknown();
    }
    if (types == nullptr || ssa_value_id >= value_count) {
      return IrType::unknown();
    }
    return types[ssa_value_id];
  }

  TypeSource source_of(uint32_t ssa_value_id) const {
    if (sources == nullptr || ssa_value_id >= value_count) {
      return TypeSource::NONE;
    }
    return sources[ssa_value_id];
  }

  bool is_known(uint32_t ssa_value_id) const {
    return !type_of(ssa_value_id).is_unknown();
  }
};

// Lattice join for two IrTypes (used in PHI merging and constraint refinement).
// - UNKNOWN joins with T to produce T.
// - Compatible types join to the more specific type (named/sized/tid-bearing).
// - Incompatible types set `*out_conflict = true` and deterministically return `a`.
IrType join_ir_types(
    const IrType& a,
    const IrType& b,
    bool* out_conflict = nullptr);

// Fixed-point constraint-based IR type propagation solver.
//
// Allocates `out_map->types` and `out_map->sources` on `result_arena`, and all
// temporary solver tables on `scratch_arena` (reclaimed O(1) via ArenaScope).
//
// Priority conflicts are recorded deterministically into `env.conflicts`.
// Values without type evidence remain `TypeKind::UNKNOWN` (G9).
//
// Returns:
// - HEX_OK: converged to fixed point within work_budget and max_iterations.
// - HEX_ERR_RESOURCE_LIMIT: work_budget or max_iterations exhausted before convergence
//   (partial deterministic results remain valid in `out_map` and `env`).
// - HEX_ERR_INVALID_ARG: null `out_map`.
// - HEX_ERR_OOM: `result_arena` or `scratch_arena` exhausted.
HexStatus propagate_ir_types(
    const hex::ir::IrFunction& fn,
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

#endif  // HEX_DECOMPILER_IR_TYPES_HPP
