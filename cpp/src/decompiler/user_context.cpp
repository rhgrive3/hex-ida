#include "user_context.hpp"

namespace hex {
namespace decompiler {

namespace {

// Zero-initialized static BSS storage (no dynamic constructor, freestanding safe).
UserDecompileContext g_user_ctx;

static const uint32_t kArenaInitialCap = 8u;

inline uint32_t cstr_len(const char* s) {
  if (s == nullptr) return 0u;
  uint32_t n = 0u;
  while (s[n] != '\0') {
    ++n;
  }
  return n;
}

inline bool has_disallowed_control_char(const char* src, uint32_t len) {
  for (uint32_t i = 0u; i < len; ++i) {
    const char c = src[i];
    if (c == '\0' || c == '\n' || c == '\r') return true;
  }
  return false;
}

inline bool has_comment_or_stmt_hazard(const char* src, uint32_t len, bool reject_semi_and_braces) {
  for (uint32_t i = 0u; i < len; ++i) {
    const char c = src[i];
    if (reject_semi_and_braces && (c == ';' || c == '{' || c == '}')) return true;
    if (i + 1u < len) {
      if ((c == '/' && (src[i + 1u] == '*' || src[i + 1u] == '/')) ||
          (c == '*' && src[i + 1u] == '/')) {
        return true;
      }
    }
  }
  return false;
}

inline bool is_ident_start_ch(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '$';
}

inline bool is_ident_cont_ch(char c) {
  return is_ident_start_ch(c) || (c >= '0' && c <= '9');
}

inline bool is_valid_ident_slice(const char* src, uint32_t len) {
  if (len == 0u || !is_ident_start_ch(src[0])) return false;
  for (uint32_t i = 1u; i < len; ++i) {
    if (!is_ident_cont_ch(src[i])) return false;
  }
  return true;
}

inline bool is_valid_cxx_symbol_slice(const char* src, uint32_t len) {
  if (len == 0u) return false;
  if (has_comment_or_stmt_hazard(src, len, true)) return false;
  const char c0 = src[0];
  if (!is_ident_start_ch(c0) && c0 != '~') return false;
  uint32_t angle_depth = 0u;
  for (uint32_t i = 1u; i < len; ++i) {
    const char c = src[i];
    if (c == '<') {
      ++angle_depth;
      continue;
    }
    if (c == '>') {
      if (angle_depth == 0u) return false;
      --angle_depth;
      continue;
    }
    if (!is_ident_cont_ch(c) && c != ':' && c != '~') {
      return false;
    }
  }
  return angle_depth == 0u;
}

inline bool is_valid_objc_method_slice(const char* src, uint32_t len) {
  // Strictly match `[-+][ClassName(Cat)? selector:with:]` with no arbitrary C tokens.
  if (len < 6u || (src[0] != '-' && src[0] != '+') || src[1] != '[' || src[len - 1u] != ']') {
    return false;
  }
  uint32_t i = 2u;
  const uint32_t end = len - 1u;
  if (i >= end || !is_ident_start_ch(src[i])) return false;
  while (i < end && (is_ident_cont_ch(src[i]) || src[i] == '.')) ++i;
  if (i < end && src[i] == '(') {
    ++i;
    if (i >= end || !is_ident_start_ch(src[i])) return false;
    while (i < end && is_ident_cont_ch(src[i])) ++i;
    if (i >= end || src[i] != ')') return false;
    ++i;
  }
  if (i >= end || src[i] != ' ') return false;
  while (i < end && src[i] == ' ') ++i;
  if (i >= end || !is_ident_start_ch(src[i])) return false;
  while (i < end) {
    if (!is_ident_cont_ch(src[i]) && src[i] != ':') return false;
    ++i;
  }
  return true;
}

inline bool is_valid_symbol_slice(const char* src, uint32_t len) {
  if (len == 0u) return false;
  if (has_comment_or_stmt_hazard(src, len, true)) return false;
  if (src[0] == '-' || src[0] == '+') return is_valid_objc_method_slice(src, len);
  return is_valid_cxx_symbol_slice(src, len);
}

inline bool is_valid_type_slice(const char* src, uint32_t len) {
  if (len == 0u) return false;
  if (has_comment_or_stmt_hazard(src, len, true)) return false;
  if (!is_ident_start_ch(src[0])) return false;
  uint32_t angle_depth = 0u;
  for (uint32_t i = 0u; i < len; ++i) {
    const char c = src[i];
    if (c == '<') {
      ++angle_depth;
      continue;
    }
    if (c == '>') {
      if (angle_depth == 0u) return false;
      --angle_depth;
      continue;
    }
    if (c == ',') {
      if (angle_depth == 0u) return false;
      continue;
    }
    if (!is_ident_cont_ch(c) && c != ' ' && c != '\t' && c != '*' && c != '&' && c != ':') {
      return false;
    }
  }
  return angle_depth == 0u;
}

inline HexStatus validate_slice(
    const char* src, uint32_t len, uint32_t dst_cap, bool allow_empty) {
  if (len == 0u) {
    return allow_empty ? HEX_OK : HEX_ERR_INVALID_ARG;
  }
  if (src == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }
  if (dst_cap == 0u || len >= dst_cap) {
    return HEX_ERR_RESOURCE_LIMIT;
  }
  if (has_disallowed_control_char(src, len)) {
    return HEX_ERR_INVALID_ARG;
  }
  return HEX_OK;
}

inline void copy_slice(char* dst, uint16_t* out_len, const char* src, uint32_t len) {
  for (uint32_t i = 0u; i < len; ++i) {
    dst[i] = src[i];
  }
  dst[len] = '\0';
  *out_len = static_cast<uint16_t>(len);
}

inline bool slice_equals(
    const char* a, uint32_t a_len, const char* b, uint32_t b_len) {
  if (a_len != b_len) return false;
  if (a_len == 0u) return true;
  if (a == nullptr || b == nullptr) return false;
  for (uint32_t i = 0u; i < a_len; ++i) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

template <typename T>
inline HexStatus ensure_table_capacity(
    hex::Arena* arena,
    T*& ptr,
    uint32_t count,
    uint32_t& cap,
    T* static_buf,
    uint32_t static_cap) {
  if (arena == nullptr) {
    if (ptr == nullptr) {
      ptr = static_buf;
      cap = static_cap;
    }
    if (count >= cap) {
      return HEX_ERR_RESOURCE_LIMIT;
    }
    return HEX_OK;
  }

  static constexpr uint32_t kMaxArenaTableCap = 4096u;
  if (count >= kMaxArenaTableCap) {
    return HEX_ERR_RESOURCE_LIMIT;
  }
  if (count < cap && ptr != nullptr) {
    return HEX_OK;
  }

  uint32_t new_cap = kArenaInitialCap;
  if (cap != 0u) {
    if (cap > (UINT32_MAX / 2u)) {
      return HEX_ERR_OOM;
    }
    new_cap = cap * 2u;
  }
  if (new_cap <= count) {
    if (count == UINT32_MAX) {
      return HEX_ERR_OOM;
    }
    new_cap = count + 1u;
  }
  if (new_cap > kMaxArenaTableCap) {
    new_cap = kMaxArenaTableCap;
  }

  T* new_ptr = arena->alloc<T>(static_cast<size_t>(new_cap));
  if (new_ptr == nullptr) {
    return HEX_ERR_OOM;
  }
  for (uint32_t i = 0u; i < count; ++i) {
    new_ptr[i] = ptr[i];
  }
  ptr = new_ptr;
  cap = new_cap;
  return HEX_OK;
}

}  // namespace

void UserDecompileContext::reset() {
  func_name_len = 0u;
  ret_type_len = 0u;
  func_name[0] = '\0';
  ret_type[0] = '\0';

  flags = HEX_USER_CTX_FLAG_NONE;
  objc_c_syntax = false;
  beginner_mode = false;
  cxx_this_class_len = 0u;
  cxx_this_class[0] = '\0';

  name_count = 0u;
  var_rename_count = 0u;
  var_type_count = 0u;
  struct_field_count = 0u;
  var_struct_count = 0u;
  comment_count = 0u;
  call_proto_count = 0u;

  if (arena_ == nullptr) {
    names = static_names_;
    name_cap = HEX_USER_CTX_MAX_NAMES;
    var_renames = static_var_renames_;
    var_rename_cap = HEX_USER_CTX_MAX_VAR_RENAMES;
    var_types = static_var_types_;
    var_type_cap = HEX_USER_CTX_MAX_VAR_TYPES;
    struct_fields = static_struct_fields_;
    struct_field_cap = HEX_USER_CTX_MAX_STRUCT_FIELDS;
    var_structs = static_var_structs_;
    var_struct_cap = HEX_USER_CTX_MAX_VAR_STRUCTS;
    comments = static_comments_;
    comment_cap = HEX_USER_CTX_MAX_COMMENTS;
    call_protos = static_call_protos_;
    call_proto_cap = HEX_USER_CTX_MAX_CALL_PROTOS;
  }
}

void UserDecompileContext::init_with_arena(hex::Arena* arena) {
  arena_ = arena;
  names = nullptr;
  name_cap = 0u;
  var_renames = nullptr;
  var_rename_cap = 0u;
  var_types = nullptr;
  var_type_cap = 0u;
  struct_fields = nullptr;
  struct_field_cap = 0u;
  var_structs = nullptr;
  var_struct_cap = 0u;
  comments = nullptr;
  comment_cap = 0u;
  call_protos = nullptr;
  call_proto_cap = 0u;
  reset();
}

HexStatus UserDecompileContext::set_flags(
    uint32_t new_flags,
    const char* this_class,
    uint32_t this_class_len) {
  const HexStatus st =
      validate_slice(this_class, this_class_len, HEX_USER_CTX_SYMBOL_CAP, true);
  if (st != HEX_OK) return st;
  if (this_class_len > 0u && !is_valid_cxx_symbol_slice(this_class, this_class_len)) {
    return HEX_ERR_INVALID_ARG;
  }

  flags = new_flags;
  objc_c_syntax = (new_flags & HEX_USER_CTX_FLAG_OBJC_C_SYNTAX) != 0u;
  beginner_mode = (new_flags & HEX_USER_CTX_FLAG_BEGINNER_MODE) != 0u;
  copy_slice(cxx_this_class, &cxx_this_class_len, this_class, this_class_len);
  return HEX_OK;
}

HexStatus UserDecompileContext::set_func(
    const char* fn_name,
    uint32_t fn_name_len,
    const char* fn_ret_type,
    uint32_t fn_ret_type_len) {
  const HexStatus st_name =
      validate_slice(fn_name, fn_name_len, HEX_USER_CTX_SYMBOL_CAP, true);
  if (st_name != HEX_OK) return st_name;
  if (fn_name_len > 0u && !is_valid_symbol_slice(fn_name, fn_name_len)) {
    return HEX_ERR_INVALID_ARG;
  }

  const HexStatus st_ret =
      validate_slice(fn_ret_type, fn_ret_type_len, HEX_USER_CTX_TYPE_CAP, true);
  if (st_ret != HEX_OK) return st_ret;
  if (fn_ret_type_len > 0u && !is_valid_type_slice(fn_ret_type, fn_ret_type_len)) {
    return HEX_ERR_INVALID_ARG;
  }

  copy_slice(func_name, &func_name_len, fn_name, fn_name_len);
  copy_slice(ret_type, &ret_type_len, fn_ret_type, fn_ret_type_len);
  return HEX_OK;
}

HexStatus UserDecompileContext::add_name(
    uint64_t addr, const char* name, uint32_t name_len) {
  const HexStatus st =
      validate_slice(name, name_len, HEX_USER_CTX_CALL_SYMBOL_CAP, false);
  if (st != HEX_OK) return st;
  if (!is_valid_symbol_slice(name, name_len)) return HEX_ERR_INVALID_ARG;

  for (uint32_t i = 0u; i < name_count; ++i) {
    if (names[i].addr == addr) {
      copy_slice(names[i].name, &names[i].name_len, name, name_len);
      return HEX_OK;
    }
  }

  const HexStatus cap_st = ensure_table_capacity(
      arena_, names, name_count, name_cap, static_names_, HEX_USER_CTX_MAX_NAMES);
  if (cap_st != HEX_OK) {
    return cap_st;
  }

  CallNameEntry& dst = names[name_count++];
  dst.addr = addr;
  copy_slice(dst.name, &dst.name_len, name, name_len);
  return HEX_OK;
}

HexStatus UserDecompileContext::add_var_rename(
    const char* orig_name,
    uint32_t orig_len,
    const char* new_name,
    uint32_t new_len) {
  const HexStatus st_orig =
      validate_slice(orig_name, orig_len, HEX_USER_CTX_IDENT_CAP, false);
  if (st_orig != HEX_OK) return st_orig;

  const HexStatus st_new =
      validate_slice(new_name, new_len, HEX_USER_CTX_IDENT_CAP, false);
  if (st_new != HEX_OK) return st_new;
  if (!is_valid_ident_slice(orig_name, orig_len) || !is_valid_ident_slice(new_name, new_len)) {
    return HEX_ERR_INVALID_ARG;
  }

  for (uint32_t i = 0u; i < var_rename_count; ++i) {
    if (slice_equals(
            var_renames[i].orig_name, var_renames[i].orig_len, orig_name, orig_len)) {
      copy_slice(var_renames[i].new_name, &var_renames[i].new_len, new_name, new_len);
      return HEX_OK;
    }
  }

  const HexStatus cap_st = ensure_table_capacity(
      arena_,
      var_renames,
      var_rename_count,
      var_rename_cap,
      static_var_renames_,
      HEX_USER_CTX_MAX_VAR_RENAMES);
  if (cap_st != HEX_OK) {
    return cap_st;
  }

  VarRenameEntry& dst = var_renames[var_rename_count++];
  copy_slice(dst.orig_name, &dst.orig_len, orig_name, orig_len);
  copy_slice(dst.new_name, &dst.new_len, new_name, new_len);
  return HEX_OK;
}

HexStatus UserDecompileContext::add_var_type(
    const char* var_name,
    uint32_t var_len,
    const char* type_str,
    uint32_t type_len) {
  const HexStatus st_var =
      validate_slice(var_name, var_len, HEX_USER_CTX_IDENT_CAP, false);
  if (st_var != HEX_OK) return st_var;

  const HexStatus st_type =
      validate_slice(type_str, type_len, HEX_USER_CTX_TYPE_CAP, false);
  if (st_type != HEX_OK) return st_type;
  if (!is_valid_ident_slice(var_name, var_len) || !is_valid_type_slice(type_str, type_len)) {
    return HEX_ERR_INVALID_ARG;
  }

  for (uint32_t i = 0u; i < var_type_count; ++i) {
    if (slice_equals(
            var_types[i].var_name, var_types[i].var_len, var_name, var_len)) {
      copy_slice(var_types[i].type_str, &var_types[i].type_len, type_str, type_len);
      return HEX_OK;
    }
  }

  const HexStatus cap_st = ensure_table_capacity(
      arena_,
      var_types,
      var_type_count,
      var_type_cap,
      static_var_types_,
      HEX_USER_CTX_MAX_VAR_TYPES);
  if (cap_st != HEX_OK) {
    return cap_st;
  }

  VarTypeEntry& dst = var_types[var_type_count++];
  copy_slice(dst.var_name, &dst.var_len, var_name, var_len);
  copy_slice(dst.type_str, &dst.type_len, type_str, type_len);
  return HEX_OK;
}

HexStatus UserDecompileContext::add_struct_field(
    const char* struct_name,
    uint32_t struct_len,
    uint32_t offset,
    const char* field_name,
    uint32_t field_len,
    const char* field_type,
    uint32_t field_type_len,
    uint32_t size_bytes) {
  const HexStatus st_struct =
      validate_slice(struct_name, struct_len, HEX_USER_CTX_SYMBOL_CAP, false);
  if (st_struct != HEX_OK) return st_struct;

  const HexStatus st_field =
      validate_slice(field_name, field_len, HEX_USER_CTX_IDENT_CAP, false);
  if (st_field != HEX_OK) return st_field;

  const HexStatus st_type =
      validate_slice(field_type, field_type_len, HEX_USER_CTX_TYPE_CAP, true);
  if (st_type != HEX_OK) return st_type;
  if (!is_valid_symbol_slice(struct_name, struct_len) ||
      !is_valid_ident_slice(field_name, field_len) ||
      (field_type_len > 0u && !is_valid_type_slice(field_type, field_type_len))) {
    return HEX_ERR_INVALID_ARG;
  }

  for (uint32_t i = 0u; i < struct_field_count; ++i) {
    if (struct_fields[i].offset == offset &&
        slice_equals(
            struct_fields[i].struct_name,
            struct_fields[i].struct_len,
            struct_name,
            struct_len)) {
      struct_fields[i].size_bytes = size_bytes;
      copy_slice(
          struct_fields[i].field_name,
          &struct_fields[i].field_len,
          field_name,
          field_len);
      copy_slice(
          struct_fields[i].field_type,
          &struct_fields[i].type_len,
          field_type,
          field_type_len);
      return HEX_OK;
    }
  }

  const HexStatus cap_st = ensure_table_capacity(
      arena_,
      struct_fields,
      struct_field_count,
      struct_field_cap,
      static_struct_fields_,
      HEX_USER_CTX_MAX_STRUCT_FIELDS);
  if (cap_st != HEX_OK) {
    return cap_st;
  }

  StructFieldEntry& dst = struct_fields[struct_field_count++];
  dst.offset = offset;
  dst.size_bytes = size_bytes;
  copy_slice(dst.struct_name, &dst.struct_len, struct_name, struct_len);
  copy_slice(dst.field_name, &dst.field_len, field_name, field_len);
  copy_slice(dst.field_type, &dst.type_len, field_type, field_type_len);
  return HEX_OK;
}

HexStatus UserDecompileContext::bind_var_struct(
    const char* var_name,
    uint32_t var_len,
    const char* struct_name,
    uint32_t struct_len) {
  const HexStatus st_var =
      validate_slice(var_name, var_len, HEX_USER_CTX_IDENT_CAP, false);
  if (st_var != HEX_OK) return st_var;

  const HexStatus st_struct =
      validate_slice(struct_name, struct_len, HEX_USER_CTX_SYMBOL_CAP, false);
  if (st_struct != HEX_OK) return st_struct;
  if (!is_valid_ident_slice(var_name, var_len) || !is_valid_symbol_slice(struct_name, struct_len)) {
    return HEX_ERR_INVALID_ARG;
  }

  for (uint32_t i = 0u; i < var_struct_count; ++i) {
    if (slice_equals(
            var_structs[i].var_name, var_structs[i].var_len, var_name, var_len)) {
      copy_slice(
          var_structs[i].struct_name,
          &var_structs[i].struct_len,
          struct_name,
          struct_len);
      return HEX_OK;
    }
  }

  const HexStatus cap_st = ensure_table_capacity(
      arena_,
      var_structs,
      var_struct_count,
      var_struct_cap,
      static_var_structs_,
      HEX_USER_CTX_MAX_VAR_STRUCTS);
  if (cap_st != HEX_OK) {
    return cap_st;
  }

  VarStructBinding& dst = var_structs[var_struct_count++];
  copy_slice(dst.var_name, &dst.var_len, var_name, var_len);
  copy_slice(dst.struct_name, &dst.struct_len, struct_name, struct_len);
  return HEX_OK;
}

HexStatus UserDecompileContext::add_comment(
    uint64_t addr, const char* comment, uint32_t comment_len) {
  const HexStatus st =
      validate_slice(comment, comment_len, HEX_USER_CTX_COMMENT_CAP, false);
  if (st != HEX_OK) return st;

  for (uint32_t i = 0u; i < comment_count; ++i) {
    if (comments[i].addr == addr) {
      copy_slice(
          comments[i].comment, &comments[i].comment_len, comment, comment_len);
      return HEX_OK;
    }
  }

  const HexStatus cap_st = ensure_table_capacity(
      arena_,
      comments,
      comment_count,
      comment_cap,
      static_comments_,
      HEX_USER_CTX_MAX_COMMENTS);
  if (cap_st != HEX_OK) {
    return cap_st;
  }

  CommentEntry& dst = comments[comment_count++];
  dst.addr = addr;
  copy_slice(dst.comment, &dst.comment_len, comment, comment_len);
  return HEX_OK;
}

HexStatus UserDecompileContext::add_call_proto(
    uint64_t addr,
    uint32_t arg_count,
    uint32_t ret_kind,
    uint32_t proto_flags,
    const uint8_t* arg_kinds,
    uint32_t arg_kinds_len,
    bool leaf_evidence) {
  // B8-003 (test_user_context_native): a ninth kind cannot fit.
  // Reject it before replacing a valid entry with a truncated prototype.
  if (arg_count > HEX_USER_CTX_MAX_CALL_PROTO_ARGS || arg_kinds_len > HEX_USER_CTX_MAX_CALL_PROTO_ARGS) {
    return HEX_ERR_INVALID_ARG;
  }
  if (arg_kinds_len > 0u && arg_kinds == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }

  CallProtoEntry entry{};
  entry.addr = addr;
  entry.arg_count = static_cast<uint8_t>(arg_count);
  entry.ret_kind = static_cast<uint8_t>(ret_kind & 0xFFu);
  entry.proto_flags = static_cast<uint8_t>(proto_flags & 0xFFu);
  entry.leaf_evidence = leaf_evidence;
  for (uint32_t i = 0u; i < HEX_USER_CTX_MAX_CALL_PROTO_ARGS; ++i) {
    entry.arg_kinds[i] = (i < arg_kinds_len && arg_kinds != nullptr) ? arg_kinds[i] : 0u;
  }

  for (uint32_t i = 0u; i < call_proto_count; ++i) {
    if (call_protos[i].addr == addr) {
      call_protos[i] = entry;
      return HEX_OK;
    }
  }

  const HexStatus cap_st = ensure_table_capacity(
      arena_,
      call_protos,
      call_proto_count,
      call_proto_cap,
      static_call_protos_,
      HEX_USER_CTX_MAX_CALL_PROTOS);
  if (cap_st != HEX_OK) {
    return cap_st;
  }

  call_protos[call_proto_count++] = entry;
  return HEX_OK;
}

const char* UserDecompileContext::lookup_name(uint64_t addr) const {
  if (names == nullptr) return nullptr;
  for (uint32_t i = 0u; i < name_count; ++i) {
    if (names[i].addr == addr) {
      return names[i].name;
    }
  }
  return nullptr;
}

// #10090: an explicit x1 rename/type belongs to the a2 receiver. Prefer
// an exact slot override; retry at most once (xN is never a canonical
// receiver name). See wasm-first-migration.test.mjs, explicit overrides.
static const char* receiver_register(const UserDecompileContext& ctx, const char* name, uint32_t len) {
  if (!ctx.is_arm64_receiver(name, len)) return nullptr;
  static constexpr char gp[8][3] = {"x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7"};
  return len == 2u ? gp[name[1] - '1'] : "x20";
}

const char* UserDecompileContext::lookup_var_rename(const char* orig_name) const {
  if (orig_name == nullptr) return nullptr;
  return lookup_var_rename(orig_name, cstr_len(orig_name));
}

const char* UserDecompileContext::lookup_var_rename(
    const char* orig_name, uint32_t orig_len) const {
  if (orig_name == nullptr || orig_len == 0u || var_renames == nullptr) return nullptr;
  for (uint32_t i = 0u; i < var_rename_count; ++i) {
    if (slice_equals(
            var_renames[i].orig_name, var_renames[i].orig_len, orig_name, orig_len)) {
      return var_renames[i].new_name;
    }
  }
  const char* reg = receiver_register(*this, orig_name, orig_len);
  return reg ? lookup_var_rename(reg) : nullptr;
}

const char* UserDecompileContext::lookup_var_type(const char* var_name) const {
  if (var_name == nullptr) return nullptr;
  return lookup_var_type(var_name, cstr_len(var_name));
}

const char* UserDecompileContext::lookup_var_type(
    const char* var_name, uint32_t var_len) const {
  if (var_name == nullptr || var_len == 0u || var_types == nullptr) return nullptr;
  for (uint32_t i = 0u; i < var_type_count; ++i) {
    if (slice_equals(
            var_types[i].var_name, var_types[i].var_len, var_name, var_len)) {
      return var_types[i].type_str;
    }
  }
  const char* reg = receiver_register(*this, var_name, var_len);
  return reg ? lookup_var_type(reg) : nullptr;
}

// #10090: ldr w0,[x1,#16] must bind Foo to a2 only, even when a1
// is absent. Match the canonical entry name, never a renamed local.
// See tests/decompiler/wasm-first-migration.test.mjs, rounds 1-5.
bool UserDecompileContext::is_arm64_receiver(const char* name, uint32_t len) const {
  if (!name || !has_cxx_this_class() || !(flags & HEX_USER_CTX_FLAG_ARM64_RECEIVER)) return false;
  const uint32_t reg = (flags >> HEX_USER_CTX_RECEIVER_SHIFT) & 31u;
  if (reg == 20u) return slice_equals(name, len, "swift_self", 10u);
  return reg < 8u && len == 2u && name[0] == 'a' && name[1] == '1' + reg;
}

const char* UserDecompileContext::lookup_var_struct(const char* var_name) const {
  if (var_name == nullptr) return nullptr;
  return lookup_var_struct(var_name, cstr_len(var_name));
}

const char* UserDecompileContext::lookup_var_struct(
    const char* var_name, uint32_t var_len) const {
  if (var_name == nullptr || var_len == 0u) return nullptr;
  for (uint32_t i = 0u; var_structs && i < var_struct_count; ++i) {
    if (slice_equals(
            var_structs[i].var_name, var_structs[i].var_len, var_name, var_len)) {
      return var_structs[i].struct_name;
    }
  }
  // Explicit NoteStore bindings and types win over the class hint.
  if (const char* reg = receiver_register(*this, var_name, var_len)) {
    if (const char* bound = lookup_var_struct(reg)) return bound;
    if (!lookup_var_type(var_name, var_len)) return cxx_this_class;
  }
  return nullptr;
}

const StructFieldEntry* UserDecompileContext::lookup_struct_field(
    const char* var_name, uint32_t offset) const {
  if (var_name == nullptr) return nullptr;
  return lookup_struct_field(var_name, cstr_len(var_name), offset);
}

const StructFieldEntry* UserDecompileContext::lookup_struct_field(
    const char* var_name, uint32_t var_len, uint32_t offset) const {
  const char* bound = lookup_var_struct(var_name, var_len);
  return bound ? lookup_struct_field_by_struct(bound, offset) : nullptr;
}

const StructFieldEntry* UserDecompileContext::lookup_struct_field_by_struct(
    const char* struct_name, uint32_t offset) const {
  if (struct_name == nullptr) return nullptr;
  return lookup_struct_field_by_struct(
      struct_name, cstr_len(struct_name), offset);
}

const StructFieldEntry* UserDecompileContext::lookup_struct_field_by_struct(
    const char* struct_name, uint32_t struct_len, uint32_t offset) const {
  if (struct_name == nullptr || struct_len == 0u || struct_fields == nullptr) return nullptr;
  for (uint32_t i = 0u; i < struct_field_count; ++i) {
    if (struct_fields[i].offset == offset &&
        slice_equals(
            struct_fields[i].struct_name,
            struct_fields[i].struct_len,
            struct_name,
            struct_len)) {
      return &struct_fields[i];
    }
  }
  return nullptr;
}

const char* UserDecompileContext::lookup_comment(uint64_t addr) const {
  if (comments == nullptr) return nullptr;
  for (uint32_t i = 0u; i < comment_count; ++i) {
    if (comments[i].addr == addr) {
      return comments[i].comment;
    }
  }
  return nullptr;
}

const CallProtoEntry* UserDecompileContext::lookup_call_proto(uint64_t addr) const {
  if (call_protos == nullptr) return nullptr;
  for (uint32_t i = 0u; i < call_proto_count; ++i) {
    if (call_protos[i].addr == addr) {
      return &call_protos[i];
    }
  }
  return nullptr;
}

UserDecompileContext& get_user_decompile_context() {
  return g_user_ctx;
}

const UserDecompileContext& active_user_decompile_context() {
  return g_user_ctx;
}

const char* lookup_name(uint64_t addr) {
  return g_user_ctx.lookup_name(addr);
}

const char* lookup_var_rename(const char* orig_name) {
  return g_user_ctx.lookup_var_rename(orig_name);
}

const char* lookup_var_rename(const char* orig_name, uint32_t orig_len) {
  return g_user_ctx.lookup_var_rename(orig_name, orig_len);
}

const char* lookup_var_type(const char* var_name) {
  return g_user_ctx.lookup_var_type(var_name);
}

const char* lookup_var_type(const char* var_name, uint32_t var_len) {
  return g_user_ctx.lookup_var_type(var_name, var_len);
}

const char* lookup_var_struct(const char* var_name) {
  return g_user_ctx.lookup_var_struct(var_name);
}

const char* lookup_var_struct(const char* var_name, uint32_t var_len) {
  return g_user_ctx.lookup_var_struct(var_name, var_len);
}

const StructFieldEntry* lookup_struct_field(const char* var_name, uint32_t offset) {
  return g_user_ctx.lookup_struct_field(var_name, offset);
}

const StructFieldEntry* lookup_struct_field(
    const char* var_name, uint32_t var_len, uint32_t offset) {
  return g_user_ctx.lookup_struct_field(var_name, var_len, offset);
}

const StructFieldEntry* lookup_struct_field_by_struct(
    const char* struct_name, uint32_t offset) {
  return g_user_ctx.lookup_struct_field_by_struct(struct_name, offset);
}

const StructFieldEntry* lookup_struct_field_by_struct(
    const char* struct_name, uint32_t struct_len, uint32_t offset) {
  return g_user_ctx.lookup_struct_field_by_struct(struct_name, struct_len, offset);
}

const char* lookup_comment(uint64_t addr) {
  return g_user_ctx.lookup_comment(addr);
}

const CallProtoEntry* lookup_call_proto(uint64_t addr) {
  return g_user_ctx.lookup_call_proto(addr);
}

}  // namespace decompiler
}  // namespace hex

extern "C" {

HEX_WASM_EXPORT("hex_engine_user_ctx_reset")
void hex_engine_user_ctx_reset(void) {
  hex::decompiler::get_user_decompile_context().reset();
}

HEX_WASM_EXPORT("hex_engine_user_ctx_set_flags")
HexStatus hex_engine_user_ctx_set_flags(
    uint32_t flags,
    const char* cxx_this_class,
    uint32_t cxx_this_class_len) {
  return hex::decompiler::get_user_decompile_context().set_flags(
      flags, cxx_this_class, cxx_this_class_len);
}

HEX_WASM_EXPORT("hex_engine_user_ctx_set_func")
HexStatus hex_engine_user_ctx_set_func(
    const char* func_name,
    uint32_t func_name_len,
    const char* ret_type,
    uint32_t ret_type_len) {
  return hex::decompiler::get_user_decompile_context().set_func(
      func_name, func_name_len, ret_type, ret_type_len);
}

HEX_WASM_EXPORT("hex_engine_user_ctx_add_name")
HexStatus hex_engine_user_ctx_add_name(
    uint64_t addr,
    const char* name,
    uint32_t name_len) {
  return hex::decompiler::get_user_decompile_context().add_name(
      addr, name, name_len);
}

HEX_WASM_EXPORT("hex_engine_user_ctx_add_var_rename")
HexStatus hex_engine_user_ctx_add_var_rename(
    const char* orig_name,
    uint32_t orig_name_len,
    const char* new_name,
    uint32_t new_name_len) {
  return hex::decompiler::get_user_decompile_context().add_var_rename(
      orig_name, orig_name_len, new_name, new_name_len);
}

HEX_WASM_EXPORT("hex_engine_user_ctx_add_var_type")
HexStatus hex_engine_user_ctx_add_var_type(
    const char* var_name,
    uint32_t var_name_len,
    const char* type_str,
    uint32_t type_str_len) {
  return hex::decompiler::get_user_decompile_context().add_var_type(
      var_name, var_name_len, type_str, type_str_len);
}

HEX_WASM_EXPORT("hex_engine_user_ctx_add_struct_field")
HexStatus hex_engine_user_ctx_add_struct_field(
    const char* struct_name,
    uint32_t struct_name_len,
    uint32_t offset,
    const char* field_name,
    uint32_t field_name_len,
    const char* field_type,
    uint32_t field_type_len,
    uint32_t size_bytes) {
  return hex::decompiler::get_user_decompile_context().add_struct_field(
      struct_name,
      struct_name_len,
      offset,
      field_name,
      field_name_len,
      field_type,
      field_type_len,
      size_bytes);
}

HEX_WASM_EXPORT("hex_engine_user_ctx_bind_var_struct")
HexStatus hex_engine_user_ctx_bind_var_struct(
    const char* var_name,
    uint32_t var_name_len,
    const char* struct_name,
    uint32_t struct_name_len) {
  return hex::decompiler::get_user_decompile_context().bind_var_struct(
      var_name, var_name_len, struct_name, struct_name_len);
}

HEX_WASM_EXPORT("hex_engine_user_ctx_add_comment")
HexStatus hex_engine_user_ctx_add_comment(
    uint64_t addr,
    const char* comment,
    uint32_t comment_len) {
  return hex::decompiler::get_user_decompile_context().add_comment(
      addr, comment, comment_len);
}

HEX_WASM_EXPORT("hex_engine_user_ctx_add_call_proto")
HexStatus hex_engine_user_ctx_add_call_proto(
    uint64_t addr,
    uint32_t arg_count,
    uint32_t ret_kind,
    uint32_t proto_flags,
    const uint8_t* arg_kinds,
    uint32_t arg_kinds_len) {
  return hex::decompiler::get_user_decompile_context().add_call_proto(
      addr, arg_count, ret_kind, proto_flags, arg_kinds, arg_kinds_len);
}

}  // extern "C"
