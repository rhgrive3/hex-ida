#ifndef HEX_DECOMPILER_IR_IR_CALL_ABI_HPP
#define HEX_DECOMPILER_IR_IR_CALL_ABI_HPP

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "hex_abi.hpp"
#include "abi/arm64_abi_classifier.hpp"
#include "semantics/resident_ir.hpp"

namespace hex {
namespace decomp {
namespace ir {

// Canonical state register IDs used in HEX_IR_OP_STATE_READ / STATE_WRITE:
//   GP x0..x30 => 0..30, SP => 31
//   FP/SIMD v0..v31 => 32..63
static constexpr uint32_t kIrRegSp = 31u;
static constexpr uint32_t kIrRegFpBase = 32u;

inline uint32_t encode_ir_reg_id(hex::abi::RegRef r) {
  if (r.bank == hex::abi::RegBank::GP) return static_cast<uint32_t>(r.index);
  if (r.bank == hex::abi::RegBank::FP) return kIrRegFpBase + static_cast<uint32_t>(r.index);
  return HEX_IR_NONE;
}

enum class CallReturnKind : uint8_t {
  VOID = 0,
  GPR1 = 1,
  GPR2 = 2,
  FP_SCALAR = 3,
  HFA_HVA = 4,
  SRET_X8 = 5,
  SWIFT_MULTI = 6,
  UNKNOWN = 7,
};

enum class CallArgBindingKind : uint8_t {
  REG = 0,
  REG_PAIR = 1,
  REG_MULTI = 2,
  STACK = 3,
  INDIRECT_REG = 4,
  INDIRECT_STACK = 5,
  SWIFT_DEDICATED = 6,
  UNKNOWN = 7,
};

// Source-level scalar pointee evidence; the ABI pointer class alone is not a C type.
enum class ScalarPointeeKind : uint8_t { NONE = 0, I32, F32, F64 };

struct IrCallArgBinding {
  int32_t param_index;
  CallArgBindingKind kind;
  hex::abi::RegRef regs[hex::abi::kMaxClassifierPieces];
  uint8_t reg_count;
  uint32_t stack_offset;
  uint32_t bits;
  uint32_t bytes;
  bool is_variadic_anonymous;
  bool is_compact_darwin_slot;
  hex::abi::CallerExtension extension;
  hex::abi::SwiftParamRole swift_role;
  uint32_t ir_value_id;
  bool is_hfa = false;
  bool is_hva = false;
  bool is_aggregate = false;
  bool is_fp = false;
  bool is_signed = false;
  uint8_t elem_count = 0u;
  uint32_t elem_bits = 0u;
  hex::abi::AbiClass abi_class = hex::abi::AbiClass::NONE;
  ScalarPointeeKind scalar_pointee = ScalarPointeeKind::NONE;
};

struct IrCallReturnBinding {
  CallReturnKind kind;
  hex::abi::RegRef regs[hex::abi::kMaxClassifierPieces];
  uint8_t reg_count;
  uint8_t sret_reg;        // 8 (x8) when SRET_X8, hex::abi::kNoReg otherwise
  bool swift_throws;
  uint8_t swift_error_reg; // 21 (x21) when swift_throws, hex::abi::kNoReg otherwise
  uint32_t bits;
  uint32_t bytes;
  uint32_t ir_value_ids[hex::abi::kMaxClassifierPieces];
  bool is_hfa = false;
  bool is_hva = false;
  bool is_aggregate = false;
  bool is_fp = false;
  bool is_signed = false;
  uint8_t elem_count = 0u;
  uint32_t elem_bits = 0u;
  bool partial = false;
};

struct IrCallSiteMaterialization {
  hex::abi::Arm64AbiVariant variant;
  uint64_t call_target;
  IrCallArgBinding args[hex::abi::kMaxClassifierArgs];
  uint32_t arg_count;
  IrCallReturnBinding ret;
  uint32_t gp_arg_mask;
  uint32_t fp_arg_mask;
  uint32_t gp_ret_mask;
  uint32_t fp_ret_mask;
  uint32_t stack_arg_bytes;
  bool uses_x8_sret;
  bool partial;
  uint32_t call_inst_id;
};

// Materializes argument registers/stack offsets and return-value registers
// (GPR1, GPR2, FP_SCALAR, HFA_HVA v0..v3, sret x8, Swift multi x0..x3)
// from arm64_abi_classifier outputs.
void materialize_call_abi(
    hex::abi::Arm64AbiVariant variant,
    uint64_t call_target,
    const hex::abi::CallPrototype& proto,
    IrCallSiteMaterialization& out);

// Emits materialized call arguments, HEX_IR_OP_CALL, and return register
// writes into a Resident IR block.
HexStatus emit_call_abi_to_ir(
    hex::ir::IrStore& store,
    HexIrHandle ir_handle,
    uint32_t block_id,
    uint32_t next_var_id_start,
    IrCallSiteMaterialization& mat,
    uint32_t* out_next_var_id = nullptr);

}  // namespace ir
}  // namespace decomp
}  // namespace hex

#endif  // HEX_DECOMPILER_IR_IR_CALL_ABI_HPP
