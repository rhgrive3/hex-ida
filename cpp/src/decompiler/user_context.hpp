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

// #10090: bits 8..12 carry the ARM64 C++ receiver X register number.
// Zero retains the default x0. The class is required for this to take effect.
static const uint32_t HEX_USER_CTX_FLAG_ARM64_RECEIVER = 1u << 2;
// #10212: bridge-verified v16@0:8, independent of GP forwarding in bits 16..18.
static const uint32_t HEX_USER_CTX_FLAG_OBJC_VOID_RECEIVER = 1u << 19;
static const uint32_t HEX_USER_CTX_RECEIVER_SHIFT = 8u;

// Capacity limits (bounded fixed storage, zero heap allocation).
// Match the printer's supported declaration count for imported call names.
static const uint32_t HEX_USER_CTX_MAX_NAMES = 256u;
static const uint32_t HEX_USER_CTX_MAX_VAR_RENAMES = 64u;
static const uint32_t HEX_USER_CTX_MAX_VAR_TYPES = 64u;
static const uint32_t HEX_USER_CTX_MAX_STRUCT_FIELDS = 128u;
static const uint32_t HEX_USER_CTX_MAX_VAR_STRUCTS = 32u;
static const uint32_t HEX_USER_CTX_MAX_COMMENTS = 64u;
static const uint32_t HEX_USER_CTX_MAX_CALL_PROTOS = 64u;
static const uint32_t HEX_USER_CTX_MAX_CALL_PROTO_ARGS = 8u;

// Maximum NUL-terminated fixed buffer capacities (max string length = cap - 1).
static const uint32_t HEX_USER_CTX_IDENT_CAP = 64u;
static const uint32_t HEX_USER_CTX_SYMBOL_CAP = 128u;
// Call-target symbols may contain long mangled names. Keep unrelated function,
// class and field buffers at their existing capacity.
static const uint32_t HEX_USER_CTX_CALL_SYMBOL_CAP = 512u;
static const uint32_t HEX_USER_CTX_TYPE_CAP = 96u;
static const uint32_t HEX_USER_CTX_COMMENT_CAP = 192u;

// Display-only evidence, packed in batches of (little-endian VA, NUL-terminated text).
// Selector slots precede CFString addresses so the two cannot be confused.
static const uint32_t HEX_MAX_OBJC_SLOTS = 32u;
HEX_WASM_EXPORT("hex_engine_user_ctx_set_objc_slots")
HexStatus hex_engine_user_ctx_set_objc_slots(const uint8_t* records, uint32_t bytes, uint32_t selectors);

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

// Infer a scalar call binding from a bounded prefix of a direct callee.
// A successful summary is a hint, never an explicit user declaration.
HEX_WASM_EXPORT("hex_engine_user_ctx_infer_arm64_leaf")
HexStatus hex_engine_user_ctx_infer_arm64_leaf(
    uint64_t addr, const uint32_t* words, uint32_t word_count);

HEX_WASM_EXPORT("hex_engine_user_ctx_add_call_proto")
HexStatus hex_engine_user_ctx_add_call_proto(
    uint64_t addr,
    uint32_t arg_count,
    uint32_t ret_kind,
    uint32_t proto_flags,
    const uint8_t* arg_kinds,
    uint32_t arg_kinds_len);

#ifdef __cplusplus
}  // extern "C"

namespace hex {
namespace decompiler {

struct CallNameEntry {
  uint64_t addr;
  uint16_t name_len;
  char name[HEX_USER_CTX_CALL_SYMBOL_CAP];
  // Internal evidence from a chained Mach-O selector stub only.
  bool supplies_x1, nullary_selector;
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

struct CallProtoEntry {
  uint64_t addr;
  uint8_t arg_count;
  uint8_t ret_kind;
  uint8_t proto_flags;
  bool leaf_evidence;  // Set only by analysis of the target body, never by external flags.
  uint8_t arg_kinds[HEX_USER_CTX_MAX_CALL_PROTO_ARGS];
  uint8_t leaf_gp_writes;  // Bits 1..7, meaningful only with leaf_evidence.
  uint8_t leaf_gp_defined;  // Subset of leaf_gp_writes defined on all paths.
  bool word_accessor;  // Private machine-code evidence. Cleared on prototype replacement.
  bool proven_leaf;    // Display-only pure leaf proof (no SP/X8/calls/V0..V7 mismatch). Cleared on replacement.
  bool verified_printf;  // Private Mach-O literal proof, never set by user flags.
};

// Freestanding, zero-heap, trivially zero-initializable per-decompile user context.
// Defaults to bounded static storage when `arena_ == nullptr`; when initialized with
// `init_with_arena(&arena)`, override tables grow dynamically inside that `hex::Arena`.
struct UserDecompileContext {
  struct ObjcDisplaySlot { uint64_t address; uint32_t len; char name[128]; };
  ObjcDisplaySlot objc_slots[HEX_MAX_OBJC_SLOTS];
  uint32_t selref_count;
  uint32_t objc_slot_count;
  // Scoped per-emission list of verified __DATA_CONST.__got ___chkstk_darwin BLR PCs.
  const uint64_t* chkstk_blr_pcs;
  uint32_t chkstk_blr_count;
  // Scoped per-emission verified Mach-O S_THREAD_LOCAL_VARIABLES (__DATA,__thread_vars) range.
  uint64_t tlv_vars_va = 0ULL;
  uint64_t tlv_vars_size = 0ULL;
  uint64_t macho_image_base = 0ULL;
  bool disable_outlined_reg_shuffle = false;
  // Scoped per-emission table of verified direct _objc_msgSend / _objc_msgSendSuper2
  // callsite prototypes keyed by exact BL/B instruction PC.
  struct ObjcCallSiteProto {
    uint64_t pc;
    uint8_t arg_count;
    uint8_t ret_kind;
    uint8_t proto_flags;
    bool is_verified_nslog;
    uint8_t arg_kinds[HEX_USER_CTX_MAX_CALL_PROTO_ARGS];
  };
  const ObjcCallSiteProto* objc_callsite_protos;
  uint32_t objc_callsite_proto_count;
  const ObjcCallSiteProto* lookup_objc_callsite_proto(uint64_t pc) const {
    if (!objc_callsite_protos || !pc) return nullptr;
    for (uint32_t i = 0u; i < objc_callsite_proto_count; ++i) {
      if (objc_callsite_protos[i].pc == pc) return &objc_callsite_protos[i];
    }
    return nullptr;
  }
  // Scoped per-emission list of verified transitive Mach-O import stub summaries
  // (hex::decompiler::ir::Arm64KnownCallee[]) called inside mapped callee_code regions.
  const void* extra_known_callees;
  uint32_t extra_known_callee_count;
  // Scoped per-emission read-only data slices (hex::decompiler::ir::Arm64RodataRegion[])
  // for bounded jump-table recovery inside mapped callee_code regions.
  const void* callee_rodata;
  uint32_t callee_rodata_count;
  bool is_chkstk_blr(uint64_t pc) const {
    if (!chkstk_blr_pcs || !pc) return false;
    for (uint32_t i = 0u; i < chkstk_blr_count; ++i) {
      if (chkstk_blr_pcs[i] == pc) return true;
    }
    return false;
  }
  bool is_tlv_descriptor_va(uint64_t va) const {
    return tlv_vars_size != 0ULL && va >= tlv_vars_va &&
           va - tlv_vars_va < tlv_vars_size && ((va - tlv_vars_va) % 24ULL) == 0ULL;
  }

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

  // Optional session-owned arena for dynamic table storage.
  hex::Arena* arena_;

  // Override tables (pointing into `arena_` when set, or `static_*_` fallback).
  uint32_t name_count;
  uint32_t name_cap;
  CallNameEntry* names;

  uint32_t var_rename_count;
  uint32_t var_rename_cap;
  VarRenameEntry* var_renames;

  uint32_t var_type_count;
  uint32_t var_type_cap;
  VarTypeEntry* var_types;

  uint32_t struct_field_count;
  uint32_t struct_field_cap;
  StructFieldEntry* struct_fields;

  uint32_t var_struct_count;
  uint32_t var_struct_cap;
  VarStructBinding* var_structs;

  uint32_t comment_count;
  uint32_t comment_cap;
  CommentEntry* comments;

  uint32_t call_proto_count;
  uint32_t call_proto_cap;
  CallProtoEntry* call_protos;

  // Bounded static fallback buffers used when `arena_ == nullptr`.
  CallNameEntry static_names_[HEX_USER_CTX_MAX_NAMES];
  VarRenameEntry static_var_renames_[HEX_USER_CTX_MAX_VAR_RENAMES];
  VarTypeEntry static_var_types_[HEX_USER_CTX_MAX_VAR_TYPES];
  StructFieldEntry static_struct_fields_[HEX_USER_CTX_MAX_STRUCT_FIELDS];
  VarStructBinding static_var_structs_[HEX_USER_CTX_MAX_VAR_STRUCTS];
  CommentEntry static_comments_[HEX_USER_CTX_MAX_COMMENTS];
  CallProtoEntry static_call_protos_[HEX_USER_CTX_MAX_CALL_PROTOS];

  // Verified source declaration, independent of inferred SSA value types.
  uint8_t integer_formal_count;
  uint8_t integer_formal_kind[8];   // width in bits, OR 0x80 for signed

  void reset();
  void init_with_arena(hex::Arena* arena);
  bool uses_arena() const { return arena_ != nullptr; }
  hex::Arena* arena() const { return arena_; }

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
  HexStatus add_call_proto(
      uint64_t addr,
      uint32_t arg_count,
      uint32_t ret_kind,
      uint32_t proto_flags,
      const uint8_t* arg_kinds,
      uint32_t arg_kinds_len,
      bool leaf_evidence = false,
      uint8_t leaf_gp_writes = 0u,
      uint8_t leaf_gp_defined = 0u);

  // Accessors for function-level overrides and option flags.
  bool has_func_name() const { return func_name_len > 0u; }
  bool has_ret_type() const { return ret_type_len > 0u; }
  bool is_arm64_receiver(const char* name, uint32_t len) const;
  bool has_cxx_this_class() const { return cxx_this_class_len > 0u; }

  // Lookup helpers (return nullptr if not found).
  const CallNameEntry* lookup_name_entry(uint64_t addr) const;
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
  const CallProtoEntry* lookup_call_proto(uint64_t addr) const;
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
const CallProtoEntry* lookup_call_proto(uint64_t addr);

}  // namespace decompiler
}  // namespace hex

#endif  // __cplusplus

#endif  // HEX_DECOMPILER_USER_CONTEXT_HPP
