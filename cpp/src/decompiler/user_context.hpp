#ifndef HEX_DECOMPILER_USER_CONTEXT_HPP
#define HEX_DECOMPILER_USER_CONTEXT_HPP

#include <stddef.h>
#include <stdint.h>

#include "../../include/hex_abi.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// Option flag bits for hex_engine_user_ctx_set_flags().
static const uint32_t HEX_USER_CTX_FLAG_NONE = 0u;
static const uint32_t HEX_USER_CTX_FLAG_OBJC_C_SYNTAX = 1u << 0;
static const uint32_t HEX_USER_CTX_FLAG_BEGINNER_MODE = 1u << 1;

// Capacity limits (bounded fixed storage, zero heap allocation).
static const uint32_t HEX_USER_CTX_MAX_NAMES = 64u;
static const uint32_t HEX_USER_CTX_MAX_VAR_RENAMES = 64u;
static const uint32_t HEX_USER_CTX_MAX_VAR_TYPES = 64u;
static const uint32_t HEX_USER_CTX_MAX_STRUCT_FIELDS = 128u;
static const uint32_t HEX_USER_CTX_MAX_VAR_STRUCTS = 32u;
static const uint32_t HEX_USER_CTX_MAX_COMMENTS = 64u;

// Maximum NUL-terminated fixed buffer capacities (max string length = cap - 1).
static const uint32_t HEX_USER_CTX_IDENT_CAP = 64u;
static const uint32_t HEX_USER_CTX_SYMBOL_CAP = 128u;
static const uint32_t HEX_USER_CTX_TYPE_CAP = 96u;
static const uint32_t HEX_USER_CTX_COMMENT_CAP = 192u;

HEX_WASM_EXPORT("hex_engine_user_ctx_reset")
void hex_engine_user_ctx_reset(void);

HEX_WASM_EXPORT("hex_engine_user_ctx_set_flags")
HexStatus hex_engine_user_ctx_set_flags(
    uint32_t flags,
    const char* cxx_this_class,
    uint32_t cxx_this_class_len);

HEX_WASM_EXPORT("hex_engine_user_ctx_set_func")
HexStatus hex_engine_user_ctx_set_func(
    const char* func_name,
    uint32_t func_name_len,
    const char* ret_type,
    uint32_t ret_type_len);

HEX_WASM_EXPORT("hex_engine_user_ctx_add_name")
HexStatus hex_engine_user_ctx_add_name(
    uint64_t addr,
    const char* name,
    uint32_t name_len);

HEX_WASM_EXPORT("hex_engine_user_ctx_add_var_rename")
HexStatus hex_engine_user_ctx_add_var_rename(
    const char* orig_name,
    uint32_t orig_name_len,
    const char* new_name,
    uint32_t new_name_len);

HEX_WASM_EXPORT("hex_engine_user_ctx_add_var_type")
HexStatus hex_engine_user_ctx_add_var_type(
    const char* var_name,
    uint32_t var_name_len,
    const char* type_str,
    uint32_t type_str_len);

HEX_WASM_EXPORT("hex_engine_user_ctx_add_struct_field")
HexStatus hex_engine_user_ctx_add_struct_field(
    const char* struct_name,
    uint32_t struct_name_len,
    uint32_t offset,
    const char* field_name,
    uint32_t field_name_len,
    const char* field_type,
    uint32_t field_type_len,
    uint32_t size_bytes);

HEX_WASM_EXPORT("hex_engine_user_ctx_bind_var_struct")
HexStatus hex_engine_user_ctx_bind_var_struct(
    const char* var_name,
    uint32_t var_name_len,
    const char* struct_name,
    uint32_t struct_name_len);

HEX_WASM_EXPORT("hex_engine_user_ctx_add_comment")
HexStatus hex_engine_user_ctx_add_comment(
    uint64_t addr,
    const char* comment,
    uint32_t comment_len);

#ifdef __cplusplus
}  // extern "C"

namespace hex {
namespace decompiler {

struct CallNameEntry {
  uint64_t addr;
  uint16_t name_len;
  char name[HEX_USER_CTX_SYMBOL_CAP];
};

struct VarRenameEntry {
  uint16_t orig_len;
  uint16_t new_len;
  char orig_name[HEX_USER_CTX_IDENT_CAP];
  char new_name[HEX_USER_CTX_IDENT_CAP];
};

struct VarTypeEntry {
  uint16_t var_len;
  uint16_t type_len;
  char var_name[HEX_USER_CTX_IDENT_CAP];
  char type_str[HEX_USER_CTX_TYPE_CAP];
};

struct StructFieldEntry {
  uint32_t offset;
  uint32_t size_bytes;
  uint16_t struct_len;
  uint16_t field_len;
  uint16_t type_len;
  char struct_name[HEX_USER_CTX_SYMBOL_CAP];
  char field_name[HEX_USER_CTX_IDENT_CAP];
  char field_type[HEX_USER_CTX_TYPE_CAP];
};

struct VarStructBinding {
  uint16_t var_len;
  uint16_t struct_len;
  char var_name[HEX_USER_CTX_IDENT_CAP];
  char struct_name[HEX_USER_CTX_SYMBOL_CAP];
};

struct CommentEntry {
  uint64_t addr;
  uint16_t comment_len;
  char comment[HEX_USER_CTX_COMMENT_CAP];
};

// Freestanding, zero-heap, trivially zero-initializable per-decompile user context.
struct UserDecompileContext {
  // Function-level overrides.
  uint16_t func_name_len;
  uint16_t ret_type_len;
  char func_name[HEX_USER_CTX_SYMBOL_CAP];
  char ret_type[HEX_USER_CTX_TYPE_CAP];

  // Option flags and C++ `this` class override.
  uint32_t flags;
  bool objc_c_syntax;
  bool beginner_mode;
  uint16_t cxx_this_class_len;
  char cxx_this_class[HEX_USER_CTX_SYMBOL_CAP];

  // Bounded override tables.
  uint32_t name_count;
  CallNameEntry names[HEX_USER_CTX_MAX_NAMES];

  uint32_t var_rename_count;
  VarRenameEntry var_renames[HEX_USER_CTX_MAX_VAR_RENAMES];

  uint32_t var_type_count;
  VarTypeEntry var_types[HEX_USER_CTX_MAX_VAR_TYPES];

  uint32_t struct_field_count;
  StructFieldEntry struct_fields[HEX_USER_CTX_MAX_STRUCT_FIELDS];

  uint32_t var_struct_count;
  VarStructBinding var_structs[HEX_USER_CTX_MAX_VAR_STRUCTS];

  uint32_t comment_count;
  CommentEntry comments[HEX_USER_CTX_MAX_COMMENTS];

  void reset();

  HexStatus set_flags(
      uint32_t new_flags,
      const char* this_class,
      uint32_t this_class_len);

  HexStatus set_func(
      const char* fn_name,
      uint32_t fn_name_len,
      const char* fn_ret_type,
      uint32_t fn_ret_type_len);

  HexStatus add_name(uint64_t addr, const char* name, uint32_t name_len);

  HexStatus add_var_rename(
      const char* orig_name,
      uint32_t orig_len,
      const char* new_name,
      uint32_t new_len);

  HexStatus add_var_type(
      const char* var_name,
      uint32_t var_len,
      const char* type_str,
      uint32_t type_len);

  HexStatus add_struct_field(
      const char* struct_name,
      uint32_t struct_len,
      uint32_t offset,
      const char* field_name,
      uint32_t field_len,
      const char* field_type,
      uint32_t field_type_len,
      uint32_t size_bytes);

  HexStatus bind_var_struct(
      const char* var_name,
      uint32_t var_len,
      const char* struct_name,
      uint32_t struct_len);

  HexStatus add_comment(uint64_t addr, const char* comment, uint32_t comment_len);

  // Accessors for function-level overrides and option flags.
  bool has_func_name() const { return func_name_len > 0u; }
  bool has_ret_type() const { return ret_type_len > 0u; }
  bool has_cxx_this_class() const { return cxx_this_class_len > 0u; }

  // Lookup helpers (return nullptr if not found).
  const char* lookup_name(uint64_t addr) const;
  const char* lookup_var_rename(const char* orig_name) const;
  const char* lookup_var_rename(const char* orig_name, uint32_t orig_len) const;
  const char* lookup_var_type(const char* var_name) const;
  const char* lookup_var_type(const char* var_name, uint32_t var_len) const;
  const char* lookup_var_struct(const char* var_name) const;
  const char* lookup_var_struct(const char* var_name, uint32_t var_len) const;
  const StructFieldEntry* lookup_struct_field(const char* var_name, uint32_t offset) const;
  const StructFieldEntry* lookup_struct_field(
      const char* var_name, uint32_t var_len, uint32_t offset) const;
  const StructFieldEntry* lookup_struct_field_by_struct(
      const char* struct_name, uint32_t offset) const;
  const StructFieldEntry* lookup_struct_field_by_struct(
      const char* struct_name, uint32_t struct_len, uint32_t offset) const;
  const char* lookup_comment(uint64_t addr) const;
};

// Global active per-decompile context singleton.
UserDecompileContext& get_user_decompile_context();
const UserDecompileContext& active_user_decompile_context();

// Convenience C++ lookup helpers targeting the active global context.
const char* lookup_name(uint64_t addr);
const char* lookup_var_rename(const char* orig_name);
const char* lookup_var_rename(const char* orig_name, uint32_t orig_len);
const char* lookup_var_type(const char* var_name);
const char* lookup_var_type(const char* var_name, uint32_t var_len);
const char* lookup_var_struct(const char* var_name);
const char* lookup_var_struct(const char* var_name, uint32_t var_len);
const StructFieldEntry* lookup_struct_field(const char* var_name, uint32_t offset);
const StructFieldEntry* lookup_struct_field(
    const char* var_name, uint32_t var_len, uint32_t offset);
const StructFieldEntry* lookup_struct_field_by_struct(
    const char* struct_name, uint32_t offset);
const StructFieldEntry* lookup_struct_field_by_struct(
    const char* struct_name, uint32_t struct_len, uint32_t offset);
const char* lookup_comment(uint64_t addr);

}  // namespace decompiler
}  // namespace hex

#endif  // __cplusplus

#endif  // HEX_DECOMPILER_USER_CONTEXT_HPP
