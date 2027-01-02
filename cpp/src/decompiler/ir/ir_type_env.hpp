#ifndef HEX_DECOMPILER_IR_TYPE_ENV_HPP
#define HEX_DECOMPILER_IR_TYPE_ENV_HPP

#include <stddef.h>
#include <stdint.h>

#include "../../../include/hex_type_system.hpp"
#include "../../analysis/til_engine.hpp"
#include "../user_context.hpp"

#ifdef __cplusplus

namespace hex {
namespace decompiler {
namespace ir {

// ============================================================================
// §4 Phase 4 — Constraint-Based IR Type Lattice & Precedence Environment
// ============================================================================

// Type lattice kinds (G9: UNKNOWN represents absence of evidence; never fabricated).
enum class TypeKind : uint8_t {
  UNKNOWN = 0u,
  INT_N = 1u,
  UINT_N = 2u,
  PTR = 3u,
  STRUCT_OFFSET = 4u,
  FLOAT = 5u,
  DOUBLE = 6u,
  VEC = 7u,
  FUNC = 8u,
};

// Strict precedence order:
//   user_context (5) > DWARF (4) > TIL (3) > ABI (2) > inferred (1) > none (0)
enum class TypeSource : uint8_t {
  NONE = 0u,
  INFERRED = 1u,
  ABI = 2u,
  TIL = 3u,
  DWARF = 4u,
  USER_CONTEXT = 5u,
};

// Freestanding, zero-heap IR type value.
// Strictly preserves user_context identifier/type capacity limits (HEX_USER_CTX_TYPE_CAP = 96).
struct IrType {
  TypeKind kind;
  uint8_t ptr_depth;
  uint8_t is_const;
  uint8_t reserved;
  uint16_t bit_width;
  TilTypeId til_tid;
  int32_t struct_offset;
  uint16_t name_len;
  char name[HEX_USER_CTX_TYPE_CAP];

  static IrType unknown();
  static IrType int_n(uint16_t bits);
  static IrType uint_n(uint16_t bits);
  static IrType ptr(
      uint8_t depth = 1u,
      const char* type_name = nullptr,
      uint32_t type_name_len = 0u,
      TilTypeId tid = TIL_TYPE_UNKNOWN,
      uint8_t is_const_flag = 0u);
  static IrType struct_offset_type(
      const char* struct_name,
      uint32_t struct_name_len,
      int32_t offset,
      uint16_t field_bits = 0u,
      TilTypeId tid = TIL_TYPE_UNKNOWN,
      uint8_t ptr_depth = 1u);
  static IrType float32(uint16_t bits = 32u);
  static IrType float64();
  static IrType vec(uint16_t bits = 128u);
  static IrType func(const char* func_name = nullptr, uint32_t func_name_len = 0u);

  bool is_unknown() const { return kind == TypeKind::UNKNOWN; }
  bool equals(const IrType& other) const;
  bool compatible_with(const IrType& other) const;
};

// Parse a C type string (e.g. from user_context or DWARF) into an IrType.
// Returns IrType::unknown() when empty or unrecognized (G9).
IrType parse_c_type(const char* type_str, uint32_t len);
// Target ABI-aware scalar long double recognition; 0 keeps generic behavior.
IrType parse_c_type(const char* type_str, uint32_t len, uint16_t long_double_bits);
IrType parse_c_type(const char* type_cstr);

// #10090: a field can identify an address without describing the access.
// LDR X0,[X0,#16] at int32_t hp must still read eight bytes. Both the
// layout and the parsed type must agree when supplied. See
// test_ir_decompile_e2e_native.cpp and wasm-first-migration.test.mjs.
inline bool user_field_matches_access(const IrType& type, uint32_t size, uint32_t bytes, bool fp) {
  // PR #10186 review 5057967502: a four-byte struct Child cannot be
  // read as W0, nor does an eight-byte vector establish a double. Keep
  // unknown, aggregate and SIMD fields as address hints only.
  if (!bytes || (size && bytes != size) || type.bit_width != bytes * 8u) return false;
  if (fp) return type.kind == TypeKind::FLOAT || type.kind == TypeKind::DOUBLE;
  return type.kind == TypeKind::INT_N || type.kind == TypeKind::UINT_N || type.kind == TypeKind::PTR;
}

// Convert a canonical 32-bit HexTypeId (with optional TilView lookup) into IrType.
IrType from_hex_type_id(HexTypeId id, const hex::til::TilView& til);

// Only direct, precisely sized scalar members of a known TIL struct pointer.
IrType resolve_til_struct_field(const hex::til::TilView& til, const IrType& base,
                                uint32_t offset, hex::til::TilField* out = nullptr);

// Convert a 4-bit HexArgClass code from HexFuncSig into IrType.
IrType from_abi_arg_class(uint8_t arg_class);

// ============================================================================
// Conflict Diagnostic Record
// ============================================================================

struct TypeConflict {
  uint32_t var_id;
  uint16_t symbol_len;
  TypeSource winner_source;
  TypeSource loser_source;
  char symbol[HEX_USER_CTX_IDENT_CAP];
  IrType winner_type;
  IrType loser_type;
};

// ============================================================================
// Hints & Bindings Storage (bounded, zero heap)
// ============================================================================

static constexpr uint32_t kTypeEnvMaxDwarfHints = 128u;
static constexpr uint32_t kTypeEnvMaxAbiHints = 64u;
static constexpr uint32_t kTypeEnvMaxBindings = 256u;
static constexpr uint32_t kTypeEnvMaxConflicts = 128u;
static constexpr uint32_t kTypeEnvNoVarId = 0xFFFFFFFFu;

struct DwarfTypeHint {
  uint16_t var_len;
  uint16_t reserved;
  int32_t stack_offset;
  char var_name[HEX_USER_CTX_IDENT_CAP];
  IrType type;
};

struct AbiTypeHint {
  uint16_t var_len;
  uint8_t reg_index;
  uint8_t is_return;
  char var_name[HEX_USER_CTX_IDENT_CAP];
  IrType type;
};

struct TypeBinding {
  uint32_t var_id;
  uint16_t var_len;
  TypeSource source;
  uint8_t reserved;
  char var_name[HEX_USER_CTX_IDENT_CAP];
  IrType type;
};

// ============================================================================
// TypeEnv: Unified Constraint-Based Type Environment
// ============================================================================

struct SsaLayoutAnalysis;

struct TypeEnv {
  hex::til::TilView til_view;
  const UserDecompileContext* user_ctx;

  uint32_t dwarf_hint_count;
  DwarfTypeHint dwarf_hints[kTypeEnvMaxDwarfHints];

  uint32_t abi_hint_count;
  AbiTypeHint abi_hints[kTypeEnvMaxAbiHints];

  uint32_t binding_count;
  TypeBinding bindings[kTypeEnvMaxBindings];

  uint32_t conflict_count;
  TypeConflict conflicts[kTypeEnvMaxConflicts];

  // Optional, caller-owned evidence for this function and its direct callees.
  SsaLayoutAnalysis* layouts = nullptr;

  void reset();

  void attach_til(const hex::til::TilView& view);
  void attach_active_til();
  void attach_user_context(const UserDecompileContext* ctx);

  bool has_til() const { return !til_view.is_empty(); }

  // Register DWARF type hints (precedence: DWARF).
  bool add_dwarf_hint(
      const char* var_name,
      uint32_t var_len,
      const IrType& type,
      int32_t stack_offset = 0);
  bool add_dwarf_hint_cstr(
      const char* var_name,
      const char* type_cstr,
      int32_t stack_offset = 0);

  // Register ABI parameter / return hints (precedence: ABI).
  bool add_abi_hint(
      const char* var_name,
      uint32_t var_len,
      const IrType& type,
      uint8_t reg_index = 0xFFu,
      bool is_return = false);
  bool add_abi_func_sig(const HexFuncSig& sig);

  // Add a typed constraint from any source (user_context > DWARF > TIL > ABI > inferred).
  // On conflict with an existing incompatible type, the higher-precedence source wins
  // and a TypeConflict diagnostic is recorded deterministically.
  bool add_constraint(
      const char* var_name,
      uint32_t var_len,
      const IrType& type,
      TypeSource source,
      uint32_t var_id = kTypeEnvNoVarId);

  bool add_constraint(
      const char* var_cstr,
      const IrType& type,
      TypeSource source,
      uint32_t var_id = kTypeEnvNoVarId);

  // Resolve the final type for a variable by merging user_context, DWARF, TIL,
  // ABI, and recorded constraints in strict precedence order.
  // Returns IrType::unknown() (TypeSource::NONE) if there is no evidence (G9).
  IrType resolve(
      const char* var_name,
      uint32_t var_len,
      TypeSource* out_source = nullptr);

  IrType resolve(
      const char* var_cstr,
      TypeSource* out_source = nullptr);

  // Resolve a struct field access `(var_name + byte_offset)`.
  // Consults user_context struct bindings/fields first, then constraints/hints.
  IrType resolve_struct_field(
      const char* var_name,
      uint32_t var_len,
      int32_t byte_offset,
      TypeSource* out_source = nullptr);

  // Lookup a callee symbol in the attached TilView.
  // Degrades safely to false / IrType::unknown() when TIL is unmounted.
  bool resolve_call_symbol(
      const char* sym_name,
      uint32_t sym_len,
      HexTilSigRecord64* out_sig,
      IrType* out_ret_type = nullptr) const;

  uint32_t get_conflict_count() const { return conflict_count; }
  const TypeConflict* get_conflicts() const { return conflicts; }
};

// ============================================================================
// Deterministic Reserved-Keyword & Collision `_1` Suffix Name Resolver
// ============================================================================

static constexpr uint32_t kNameTableMaxEntries = 512u;

struct NameEntry {
  uint16_t len;
  char name[HEX_USER_CTX_IDENT_CAP];
};

struct NameTable {
  uint32_t count;
  NameEntry entries[kNameTableMaxEntries];

  void reset();
  bool contains(const char* name, uint32_t len) const;
  bool contains(const char* name_cstr) const;
  bool insert(const char* name, uint32_t len);
  bool insert(const char* name_cstr);
};

// Returns true iff `name` is a C / C++ reserved keyword.
bool is_c_reserved_keyword(const char* name, uint32_t len);
bool is_c_reserved_keyword(const char* name_cstr);

// Deterministically resolves identifier collisions against C/C++ reserved keywords
// and `existing` names using `_1`, `_2`, ... suffixes.
// Writes NUL-terminated result to `out_buf` (bounded by `out_cap`, clamped to
// HEX_USER_CTX_IDENT_CAP) and returns the written length (excluding NUL).
uint32_t resolve_unique_name(
    const char* base_name,
    uint32_t base_len,
    const NameTable& existing,
    char* out_buf,
    uint32_t out_cap);

uint32_t resolve_unique_name(
    const char* base_cstr,
    const NameTable& existing,
    char* out_buf,
    uint32_t out_cap);

}  // namespace ir
}  // namespace decompiler
}  // namespace hex

#endif  // __cplusplus

#endif  // HEX_DECOMPILER_IR_TYPE_ENV_HPP
