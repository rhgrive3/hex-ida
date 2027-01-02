#pragma once

#include <stddef.h>
#include <stdint.h>

#include <hex_core/hex_core.hpp>

#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/ir_c_validate.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "decompiler/ir/ir_ssa_call_abi.hpp"
#include "decompiler/ir/ir_ssa_types.hpp"
#include "decompiler/ir/ir_type_env.hpp"
#include "decompiler/decomp_session.hpp"
#include "decompiler/user_context.hpp"
#include "hex_abi.hpp"

namespace hex::decompiler::ir {

enum IrV2Stage : uint8_t {
  IRV2_OK = 0,
  IRV2_DECODE = 1,
  IRV2_CFG = 2,
  IRV2_SSA = 3,
  IRV2_CALL_ABI = 4,
  IRV2_TYPES = 5,
  IRV2_STRUCTURE = 6,
  IRV2_PRINT = 7,
  IRV2_BUDGET = 8,
  IRV2_OOM = 9,
  IRV2_VALIDATE = 10,  // printed C failed the fail-closed validator (ir_c_backend.hpp)
};

struct IrV2Inputs {
  const uint32_t* words = nullptr;
  uint32_t word_count = 0u;
  uint64_t base_addr = 0ULL;
  const char* name = nullptr;
  uint32_t name_len = 0u;
  hex::abi::Arm64AbiVariant abi_variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;
  bool swift_abi = false;
  bool emit_stdint_header = false;
  bool emit_unk_extern_decls = false;  // see CPrinterOptions::emit_unk_extern_decls
  const SsaCallProtoLookup* protos = nullptr;
  const char* (*callee_name)(void* user, uint64_t target, uint32_t* out_len) = nullptr;
  void* callee_name_user = nullptr;
  const TilSymbolTable* til_syms = nullptr;
  const hex::decompiler::UserDecompileContext* user_ctx = nullptr;
  TypeEnv* type_env = nullptr;
  hex::decompiler::WorkBudget* budget = nullptr;
  const char* raw_name = nullptr;
  uint32_t raw_name_len = 0u;
  const hex::til::TilView* til = nullptr;
  bool (*read_mem)(void* user, uint64_t addr, uint32_t size, uint8_t* out) = nullptr;
  void* read_mem_user = nullptr;
  // Optional read-only callee instruction regions (Arm64CodeRegion[]) for
  // resolving outlined epilogues/trampolines and pure register-shuffle tail thunks.
  const void* callee_code_regions = nullptr;
  uint32_t callee_code_count = 0u;
  IrV2OutputIntent output_intent = IrV2OutputIntent::Display;
  bool display_objc_void_method = false;
  bool sole_renderer = false;
  bool fold_global_addresses = false;  // see IrCBackendConfig::fold_global_addresses
  hex::Span<const uint8_t> display_elf{};
  const ErrorTransfer* error_transfer = nullptr;
  // Proven register/stack uses of direct callees, or null when unavailable.
  const Arm64CalleeReads* callee_reads = nullptr;
  uint32_t callee_reads_count = 0u;
  // Request the unsigned W carrier for inferred-only signed 32-bit GP
  // results, independently of Display/Recompile validation. Verified
  // prototypes and explicit declarations still take precedence.
  bool raw_gp_return_carrier = false;
  const CalleeCode* callee_code = nullptr;  // Same image and lifetime as callee_reads.
};

struct IrV2Result {
  HexStatus status = HEX_OK;
  IrV2Stage failed_stage = IRV2_OK;
  const char* text = nullptr;
  uint32_t text_len = 0u;
  const HexLineMapEntry* linemap = nullptr;
  uint32_t linemap_count = 0u;
  uint32_t partial_call_count = 0u;
  uint32_t guessed_call_count = 0u;
  uint64_t uncertain_call_pc = UINT64_MAX;
  uint32_t unknown_type_count = 0u;
  uint32_t goto_count = 0u;
  uint32_t cast_count = 0u;
  uint32_t line_count = 0u;
  bool user_ctx_applied = false;
  uint32_t loss_flags = HEX_DECOMP_LOSS_NONE;
  IrCValidateResult validate{};
};

HexStatus decompile_arm64_ir_v2(hex::Arena& out_arena,
                                hex::Arena& scratch_arena,
                                const IrV2Inputs& in,
                                IrV2Result* out);

}  // namespace hex::decompiler::ir
