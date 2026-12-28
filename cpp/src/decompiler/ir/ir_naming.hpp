#pragma once

#include <stddef.h>
#include <stdint.h>

#include "decompiler/ir/ir_core.hpp"
#include "decompiler/ir/ir_type_env.hpp"
#include "decompiler/user_context.hpp"

namespace hex::decompiler::ir {

static constexpr uint32_t kIrNameCap = HEX_USER_CTX_IDENT_CAP;    // 64
static constexpr uint32_t kIrSymbolCap = HEX_USER_CTX_SYMBOL_CAP; // 128
static constexpr uint32_t kIrCallSymbolCap = HEX_USER_CTX_CALL_SYMBOL_CAP;

// -----------------------------------------------------------------------------
// TIL Symbol & Parameter/Local Metadata Input Tables (Freestanding, Zero-Heap)
// -----------------------------------------------------------------------------

struct TilAddrSymbol {
  uint64_t addr = 0ULL;
  const char* name = nullptr;
  uint32_t name_len = 0u;
};

struct TilParamName {
  uint32_t param_ordinal = 0u;  // 1-based ordinal matching IDA a1..aN
  const char* name = nullptr;
  uint32_t name_len = 0u;
};

struct TilLocalName {
  uint32_t slot = kNoVal;       // virtual slot (e.g., kSlotStackBase + k)
  const char* name = nullptr;
  uint32_t name_len = 0u;
};

struct TilSymbolTable {
  const TilAddrSymbol* addr_syms = nullptr;
  uint32_t addr_sym_count = 0u;
  const TilParamName* param_names = nullptr;
  uint32_t param_name_count = 0u;
  const TilLocalName* local_names = nullptr;
  uint32_t local_name_count = 0u;
};

// -----------------------------------------------------------------------------
// IR Naming Output Records
// -----------------------------------------------------------------------------

enum IrVarKind : uint8_t {
  IR_VAR_NONE = 0,
  IR_VAR_PARAM = 1,          // a1..aN
  IR_VAR_LOCAL = 2,          // v1..vN
  IR_VAR_SWIFT_SPECIAL = 3,  // swift_self / swift_error / swift_async
};

struct IrVarNameEntry {
  uint32_t inst_idx = kNoVal;
  uint32_t slot = kNoVal;
  IrVarKind kind = IR_VAR_NONE;
  uint8_t renamed_by_user = 0u;
  uint8_t named_by_til = 0u;
  uint8_t collision_resolved = 0u;
  uint16_t base_name_len = 0u;
  uint16_t final_name_len = 0u;
  char base_name[kIrNameCap];
  char final_name[kIrNameCap];
};

struct IrCallSymbolEntry {
  uint32_t inst_idx = kNoVal;
  uint64_t target_addr = 0ULL;
  uint8_t from_user_ctx = 0u;
  uint8_t from_til = 0u;
  uint16_t name_len = 0u;
  char name[kIrCallSymbolCap];
  bool exact_identifier = false;
};

struct IrNamingConfig {
  bool is_swift_abi = false;
  bool display_receiver = false;
  bool objc_method = false;
  const char* default_func_name = nullptr;
  uint32_t default_func_name_len = 0u;
  uint64_t func_addr = 0ULL;
};

struct IrNameTable {
  IrVarNameEntry* vars = nullptr;
  uint32_t var_cap = 0u;
  uint32_t var_count = 0u;

  IrCallSymbolEntry* calls = nullptr;
  uint32_t call_cap = 0u;
  uint32_t call_count = 0u;

  uint16_t func_name_len = 0u;
  uint8_t func_renamed_by_user = 0u;
  uint8_t func_named_by_til = 0u;
  char func_name[kIrSymbolCap];

  uint32_t param_count = 0u;
  uint32_t local_count = 0u;
  uint32_t user_rename_count = 0u;
  uint32_t til_name_count = 0u;
  uint32_t collision_count = 0u;

  const IrVarNameEntry* find_var_by_inst(uint32_t inst_idx) const;
  const IrCallSymbolEntry* find_call_by_inst(uint32_t inst_idx) const;
};

// Returns true if `name[0..len)` is a C/C++ reserved keyword or standard fixed-width type name.
bool is_reserved_c_cpp_keyword(const char* name, uint32_t len);

// Sanitizes raw text into a valid C identifier (writes NUL-terminated string, returns length).
uint32_t sanitize_identifier(const char* src, uint32_t src_len, char* dst, uint32_t dst_cap);

// Finalize names for a verified void IMP with only X0 live. Returns the
// synthesized selector name length, or zero to retain the physical signature.
uint32_t resolve_void_imp_names(IrNameTable& table, IrVarNameEntry& receiver,
    const hex::decompiler::UserDecompileContext& ctx, char (&selector)[kIrNameCap]);

// Assigns IDA-style a1..aN / v1..vN names directly on IR nodes, applies UserDecompileContext
// variable renames & TIL symbol names without post-hoc text substitution, and deterministically
// resolves reserved keywords and scope collisions with `_1`, `_2`, ... suffixes.
// Updates `insts[i].var_idx` to point to the entry index in `out_table->vars` (-1 if unnamed).
void assign_ir_names(
    IrInst* insts,
    uint32_t inst_count,
    const hex::decompiler::UserDecompileContext* user_ctx,
    const TilSymbolTable* til_syms,
    const IrNamingConfig* config,
    IrNameTable* out_table);

struct CType;
// Call after user field lookup. The result borrows the mounted TIL name.
const char* resolve_ir_til_field_name(const hex::til::TilView& til, const IrType& base,
                                      const CType& emitted_base, uint32_t offset,
                                      const CType& element, uint64_t stride);

// Resolves a user-defined struct field name for an IR base pointer at `offset`, checking both
// the base IDA name (e.g. `a1`) and the renamed final name (e.g. `ctx`).
const char* resolve_ir_struct_field_name(
    const hex::decompiler::UserDecompileContext* user_ctx,
    const IrNameTable* table,
    uint32_t base_inst_idx,
    uint32_t offset,
    const StructFieldEntry** field = nullptr);

}  // namespace hex::decompiler::ir
