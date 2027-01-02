#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "../src/decompiler/user_context_apply.hpp"
#include "../src/decompiler/user_context.hpp"

namespace {

using hex::decompiler::StructFieldEntry;
using hex::decompiler::UserDecompileContext;
using hex::decompiler::active_user_decompile_context;
using hex::decompiler::lookup_comment;
using hex::decompiler::lookup_name;
using hex::decompiler::lookup_struct_field;
using hex::decompiler::lookup_struct_field_by_struct;
using hex::decompiler::lookup_var_rename;
using hex::decompiler::lookup_var_struct;
using hex::decompiler::lookup_var_type;

uint32_t slen(const char* s) {
  return static_cast<uint32_t>(strlen(s));
}

void test_func_and_flags(void) {
  hex_engine_user_ctx_reset();
  const UserDecompileContext& ctx = active_user_decompile_context();

  assert(!ctx.has_func_name());
  assert(!ctx.has_ret_type());
  assert(!ctx.has_cxx_this_class());
  assert(!ctx.objc_c_syntax);
  assert(!ctx.beginner_mode);
  assert(ctx.flags == HEX_USER_CTX_FLAG_NONE);

  // Set function name and return type.
  const char* fn = "Player::TakeDamage";
  const char* rt = "int32_t";
  assert(hex_engine_user_ctx_set_func(fn, slen(fn), rt, slen(rt)) == HEX_OK);
  assert(ctx.has_func_name());
  assert(ctx.has_ret_type());
  assert(strcmp(ctx.func_name, fn) == 0);
  assert(strcmp(ctx.ret_type, rt) == 0);

  // Set flags and C++ `this` class.
  const char* cls = "Player";
  const uint32_t flags =
      HEX_USER_CTX_FLAG_OBJC_C_SYNTAX | HEX_USER_CTX_FLAG_BEGINNER_MODE;
  assert(hex_engine_user_ctx_set_flags(flags, cls, slen(cls)) == HEX_OK);
  assert(ctx.objc_c_syntax);
  assert(ctx.beginner_mode);
  assert(ctx.has_cxx_this_class());
  assert(strcmp(ctx.cxx_this_class, cls) == 0);

  // Clear `cxx_this_class` and toggle one flag off.
  assert(
      hex_engine_user_ctx_set_flags(HEX_USER_CTX_FLAG_BEGINNER_MODE, nullptr, 0u) ==
      HEX_OK);
  assert(!ctx.objc_c_syntax);
  assert(ctx.beginner_mode);
  assert(!ctx.has_cxx_this_class());
  assert(ctx.cxx_this_class[0] == '\0');

  // Invalid args fail-closed without clobbering existing state.
  assert(
      hex_engine_user_ctx_set_flags(HEX_USER_CTX_FLAG_OBJC_C_SYNTAX, nullptr, 4u) ==
      HEX_ERR_INVALID_ARG);
  assert(!ctx.objc_c_syntax);
  assert(ctx.beginner_mode);

  assert(hex_engine_user_ctx_set_func(nullptr, 3u, rt, slen(rt)) ==
         HEX_ERR_INVALID_ARG);
  assert(strcmp(ctx.func_name, fn) == 0);

  // Oversized strings fail-closed with HEX_ERR_RESOURCE_LIMIT.
  char huge_sym[HEX_USER_CTX_SYMBOL_CAP + 4u];
  memset(huge_sym, 'A', sizeof(huge_sym));
  assert(
      hex_engine_user_ctx_set_func(huge_sym, HEX_USER_CTX_SYMBOL_CAP, rt, slen(rt)) ==
      HEX_ERR_RESOURCE_LIMIT);
  assert(strcmp(ctx.func_name, fn) == 0);

  assert(
      hex_engine_user_ctx_set_flags(flags, huge_sym, HEX_USER_CTX_SYMBOL_CAP) ==
      HEX_ERR_RESOURCE_LIMIT);
  assert(!ctx.objc_c_syntax);

  // Embedded NUL is rejected.
  const char bad_nul[5] = {'a', 'b', '\0', 'c', 'd'};
  assert(hex_engine_user_ctx_set_func(bad_nul, 5u, rt, slen(rt)) ==
         HEX_ERR_INVALID_ARG);
}

void test_normal_lookups_and_upserts(void) {
  hex_engine_user_ctx_reset();

  // Call-target symbol renames.
  assert(hex_engine_user_ctx_add_name(0x10004000ull, "malloc", 6u) == HEX_OK);
  assert(hex_engine_user_ctx_add_name(0x10004020ull, "free", 4u) == HEX_OK);
  assert(strcmp(lookup_name(0x10004000ull), "malloc") == 0);
  assert(strcmp(lookup_name(0x10004020ull), "free") == 0);
  assert(lookup_name(0x10004040ull) == nullptr);

  // Upsert existing address.
  assert(hex_engine_user_ctx_add_name(0x10004000ull, "custom_alloc", 12u) == HEX_OK);
  assert(strcmp(lookup_name(0x10004000ull), "custom_alloc") == 0);
  assert(active_user_decompile_context().name_count == 2u);

  // Local/register variable renames.
  assert(hex_engine_user_ctx_add_var_rename("x0", 2u, "player", 6u) == HEX_OK);
  assert(hex_engine_user_ctx_add_var_rename("v1", 2u, "damage", 6u) == HEX_OK);
  assert(strcmp(lookup_var_rename("x0"), "player") == 0);
  assert(strcmp(lookup_var_rename("v1", 2u), "damage") == 0);
  assert(lookup_var_rename("x1") == nullptr);

  // Upsert existing var rename.
  assert(hex_engine_user_ctx_add_var_rename("x0", 2u, "self", 4u) == HEX_OK);
  assert(strcmp(lookup_var_rename("x0"), "self") == 0);
  assert(active_user_decompile_context().var_rename_count == 2u);

  // Variable/parameter type overrides.
  assert(hex_engine_user_ctx_add_var_type("a1", 2u, "Player*", 7u) == HEX_OK);
  assert(hex_engine_user_ctx_add_var_type("a2", 2u, "int32_t", 7u) == HEX_OK);
  assert(strcmp(lookup_var_type("a1"), "Player*") == 0);
  assert(strcmp(lookup_var_type("a2", 2u), "int32_t") == 0);
  assert(lookup_var_type("a3") == nullptr);

  // Struct fields and var-to-struct bindings.
  assert(hex_engine_user_ctx_add_struct_field(
             "Player", 6u, 0x00u, "id", 2u, "uint64_t", 8u, 8u) == HEX_OK);
  assert(hex_engine_user_ctx_add_struct_field(
             "Player", 6u, 0x10u, "health", 6u, "int32_t", 7u, 4u) == HEX_OK);
  assert(hex_engine_user_ctx_bind_var_struct("a1", 2u, "Player", 6u) == HEX_OK);

  assert(strcmp(lookup_var_struct("a1"), "Player") == 0);
  assert(lookup_var_struct("a2") == nullptr);

  const StructFieldEntry* f_hp = lookup_struct_field("a1", 0x10u);
  assert(f_hp != nullptr);
  assert(strcmp(f_hp->struct_name, "Player") == 0);
  assert(strcmp(f_hp->field_name, "health") == 0);
  assert(strcmp(f_hp->field_type, "int32_t") == 0);
  assert(f_hp->offset == 0x10u);
  assert(f_hp->size_bytes == 4u);

  // Unbound var or missing offset returns nullptr.
  assert(lookup_struct_field("a1", 0x14u) == nullptr);
  assert(lookup_struct_field("a2", 0x10u) == nullptr);

  // Direct lookup by struct name.
  const StructFieldEntry* f_id = lookup_struct_field_by_struct("Player", 0x00u);
  assert(f_id != nullptr);
  assert(strcmp(f_id->field_name, "id") == 0);
  assert(f_id->size_bytes == 8u);

  // Upsert struct field at same (struct_name, offset).
  assert(hex_engine_user_ctx_add_struct_field(
             "Player", 6u, 0x10u, "hp", 2u, "float", 5u, 4u) == HEX_OK);
  assert(active_user_decompile_context().struct_field_count == 2u);
  f_hp = lookup_struct_field("a1", 0x10u);
  assert(f_hp != nullptr);
  assert(strcmp(f_hp->field_name, "hp") == 0);
  assert(strcmp(f_hp->field_type, "float") == 0);

  // Address-keyed comments.
  const char* cmt = "clamp health to zero";
  assert(hex_engine_user_ctx_add_comment(0x10001014ull, cmt, slen(cmt)) == HEX_OK);
  assert(strcmp(lookup_comment(0x10001014ull), cmt) == 0);
  assert(lookup_comment(0x10001018ull) == nullptr);

  // Upsert comment.
  const char* cmt2 = "floor at 0";
  assert(hex_engine_user_ctx_add_comment(0x10001014ull, cmt2, slen(cmt2)) == HEX_OK);
  assert(strcmp(lookup_comment(0x10001014ull), cmt2) == 0);
  assert(active_user_decompile_context().comment_count == 1u);
}

void test_capacity_boundaries_fail_closed(void) {
  hex_engine_user_ctx_reset();
  const UserDecompileContext& ctx = active_user_decompile_context();
  char kbuf[64];
  char vbuf[64];

  // Call-target names: fill the bounded table, then reject overflow.
  // A full-length name must survive registration without truncation.
  char long_sym[HEX_USER_CTX_CALL_SYMBOL_CAP];
  memset(long_sym, 'A', sizeof(long_sym));
  long_sym[sizeof(long_sym) - 1u] = '\0';
  assert(hex_engine_user_ctx_add_name(0x8000ull, long_sym, sizeof(long_sym) - 1u) == HEX_OK);
  assert(strcmp(lookup_name(0x8000ull), long_sym) == 0);
  assert(hex_engine_user_ctx_add_name(0x8004ull, long_sym, sizeof(long_sym)) == HEX_ERR_RESOURCE_LIMIT);
  assert(lookup_name(0x8004ull) == nullptr);
  hex_engine_user_ctx_reset();
  // Fill the bounded table; the next entry fails closed, upsert still works.
  for (uint32_t i = 0u; i < HEX_USER_CTX_MAX_NAMES; ++i) {
    snprintf(vbuf, sizeof(vbuf), "fn_%u", i);
    assert(hex_engine_user_ctx_add_name(0x1000ull + i * 4ull, vbuf, slen(vbuf)) ==
           HEX_OK);
  }
  assert(ctx.name_count == HEX_USER_CTX_MAX_NAMES);
  assert(hex_engine_user_ctx_add_name(0x9999ull, "overflow_fn", 11u) ==
         HEX_ERR_RESOURCE_LIMIT);
  assert(ctx.name_count == HEX_USER_CTX_MAX_NAMES);
  assert(lookup_name(0x9999ull) == nullptr);
  assert(hex_engine_user_ctx_add_name(0x1000ull, "fn_0_updated", 12u) == HEX_OK);
  assert(strcmp(lookup_name(0x1000ull), "fn_0_updated") == 0);

  // 2. Variable renames: fill 64, 65th fails closed.
  for (uint32_t i = 0u; i < HEX_USER_CTX_MAX_VAR_RENAMES; ++i) {
    snprintf(kbuf, sizeof(kbuf), "v%u", i);
    snprintf(vbuf, sizeof(vbuf), "local_%u", i);
    assert(hex_engine_user_ctx_add_var_rename(kbuf, slen(kbuf), vbuf, slen(vbuf)) ==
           HEX_OK);
  }
  assert(ctx.var_rename_count == HEX_USER_CTX_MAX_VAR_RENAMES);
  assert(hex_engine_user_ctx_add_var_rename("v_over", 6u, "nope", 4u) ==
         HEX_ERR_RESOURCE_LIMIT);
  assert(ctx.var_rename_count == HEX_USER_CTX_MAX_VAR_RENAMES);
  assert(lookup_var_rename("v_over") == nullptr);

  // 3. Variable types: fill 64, 65th fails closed.
  for (uint32_t i = 0u; i < HEX_USER_CTX_MAX_VAR_TYPES; ++i) {
    snprintf(kbuf, sizeof(kbuf), "t%u", i);
    snprintf(vbuf, sizeof(vbuf), "uint32_t");
    assert(hex_engine_user_ctx_add_var_type(kbuf, slen(kbuf), vbuf, slen(vbuf)) ==
           HEX_OK);
  }
  assert(ctx.var_type_count == HEX_USER_CTX_MAX_VAR_TYPES);
  assert(hex_engine_user_ctx_add_var_type("t_over", 6u, "int", 3u) ==
         HEX_ERR_RESOURCE_LIMIT);
  assert(ctx.var_type_count == HEX_USER_CTX_MAX_VAR_TYPES);
  assert(lookup_var_type("t_over") == nullptr);

  // 4. Struct fields: fill 128, 129th fails closed.
  for (uint32_t i = 0u; i < HEX_USER_CTX_MAX_STRUCT_FIELDS; ++i) {
    snprintf(vbuf, sizeof(vbuf), "f_%u", i);
    assert(hex_engine_user_ctx_add_struct_field(
               "BigStruct", 9u, i * 4u, vbuf, slen(vbuf), "uint32_t", 8u, 4u) ==
           HEX_OK);
  }
  assert(ctx.struct_field_count == HEX_USER_CTX_MAX_STRUCT_FIELDS);
  assert(hex_engine_user_ctx_add_struct_field(
             "BigStruct", 9u, 0x4000u, "f_over", 6u, "uint32_t", 8u, 4u) ==
         HEX_ERR_RESOURCE_LIMIT);
  assert(ctx.struct_field_count == HEX_USER_CTX_MAX_STRUCT_FIELDS);
  assert(lookup_struct_field_by_struct("BigStruct", 0x4000u) == nullptr);

  // 5. Var-to-struct bindings: fill 32, 33rd fails closed.
  for (uint32_t i = 0u; i < HEX_USER_CTX_MAX_VAR_STRUCTS; ++i) {
    snprintf(kbuf, sizeof(kbuf), "p%u", i);
    assert(hex_engine_user_ctx_bind_var_struct(
               kbuf, slen(kbuf), "BigStruct", 9u) == HEX_OK);
  }
  assert(ctx.var_struct_count == HEX_USER_CTX_MAX_VAR_STRUCTS);
  assert(hex_engine_user_ctx_bind_var_struct("p_over", 6u, "BigStruct", 9u) ==
         HEX_ERR_RESOURCE_LIMIT);
  assert(ctx.var_struct_count == HEX_USER_CTX_MAX_VAR_STRUCTS);
  assert(lookup_var_struct("p_over") == nullptr);

  // Verify boundary field lookup through bound var.
  const StructFieldEntry* last_f =
      lookup_struct_field("p31", (HEX_USER_CTX_MAX_STRUCT_FIELDS - 1u) * 4u);
  assert(last_f != nullptr);
  assert(strcmp(last_f->field_name, "f_127") == 0);

  // 6. Comments: fill 64, 65th fails closed.
  for (uint32_t i = 0u; i < HEX_USER_CTX_MAX_COMMENTS; ++i) {
    snprintf(vbuf, sizeof(vbuf), "comment_%u", i);
    assert(hex_engine_user_ctx_add_comment(0x2000ull + i * 4ull, vbuf, slen(vbuf)) ==
           HEX_OK);
  }
  assert(ctx.comment_count == HEX_USER_CTX_MAX_COMMENTS);
  assert(hex_engine_user_ctx_add_comment(0x8888ull, "overflow", 8u) ==
         HEX_ERR_RESOURCE_LIMIT);
  assert(ctx.comment_count == HEX_USER_CTX_MAX_COMMENTS);
  assert(lookup_comment(0x8888ull) == nullptr);
}

void test_reset_clears_all_state(void) {
  // Assumes state is populated from previous test; also set func & flags.
  assert(hex_engine_user_ctx_set_func("my_fn", 5u, "void", 4u) == HEX_OK);
  assert(hex_engine_user_ctx_set_flags(
             HEX_USER_CTX_FLAG_OBJC_C_SYNTAX | HEX_USER_CTX_FLAG_BEGINNER_MODE,
             "MyClass",
             7u) == HEX_OK);

  hex_engine_user_ctx_reset();
  const UserDecompileContext& ctx = active_user_decompile_context();

  assert(!ctx.has_func_name());
  assert(!ctx.has_ret_type());
  assert(!ctx.has_cxx_this_class());
  assert(ctx.func_name[0] == '\0');
  assert(ctx.ret_type[0] == '\0');
  assert(ctx.cxx_this_class[0] == '\0');
  assert(ctx.flags == HEX_USER_CTX_FLAG_NONE);
  assert(!ctx.objc_c_syntax);
  assert(!ctx.beginner_mode);

  assert(ctx.name_count == 0u);
  assert(ctx.var_rename_count == 0u);
  assert(ctx.var_type_count == 0u);
  assert(ctx.struct_field_count == 0u);
  assert(ctx.var_struct_count == 0u);
  assert(ctx.comment_count == 0u);

  assert(lookup_name(0x1000ull) == nullptr);
  assert(lookup_var_rename("v0") == nullptr);
  assert(lookup_var_type("t0") == nullptr);
  assert(lookup_var_struct("p0") == nullptr);
  assert(lookup_struct_field("p0", 0u) == nullptr);
  assert(lookup_struct_field_by_struct("BigStruct", 0u) == nullptr);
  assert(lookup_comment(0x2000ull) == nullptr);

  // Re-adding after reset works cleanly.
  assert(hex_engine_user_ctx_add_name(0x1000ull, "fresh_fn", 8u) == HEX_OK);
  assert(strcmp(lookup_name(0x1000ull), "fresh_fn") == 0);
}

void test_invalid_inputs_and_edge_lengths(void) {
  hex_engine_user_ctx_reset();

  // Null / empty key rejections.
  assert(hex_engine_user_ctx_add_name(0x1000ull, nullptr, 4u) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_user_ctx_add_name(0x1000ull, "", 0u) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_user_ctx_add_var_rename("", 0u, "b", 1u) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_user_ctx_add_var_rename("a", 1u, "", 0u) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_user_ctx_add_var_type("", 0u, "int", 3u) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_user_ctx_add_var_type("a", 1u, "", 0u) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_user_ctx_add_struct_field("", 0u, 0u, "f", 1u, "int", 3u, 4u) ==
         HEX_ERR_INVALID_ARG);
  assert(hex_engine_user_ctx_add_struct_field("S", 1u, 0u, "", 0u, "int", 3u, 4u) ==
         HEX_ERR_INVALID_ARG);
  assert(hex_engine_user_ctx_add_struct_field("S", 1u, 0u, "f", 1u, nullptr, 3u, 4u) ==
         HEX_ERR_INVALID_ARG);
  assert(hex_engine_user_ctx_bind_var_struct("", 0u, "S", 1u) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_user_ctx_bind_var_struct("a", 1u, "", 0u) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_user_ctx_add_comment(0x1000ull, "", 0u) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_user_ctx_add_comment(0x1000ull, nullptr, 2u) ==
         HEX_ERR_INVALID_ARG);

  // Exact max-length (cap - 1) succeeds, cap fails closed.
  char exact_ident[HEX_USER_CTX_IDENT_CAP];
  memset(exact_ident, 'x', HEX_USER_CTX_IDENT_CAP - 1u);
  exact_ident[HEX_USER_CTX_IDENT_CAP - 1u] = '\0';
  assert(hex_engine_user_ctx_add_var_rename(
             exact_ident, HEX_USER_CTX_IDENT_CAP - 1u, "ok", 2u) == HEX_OK);
  assert(strcmp(lookup_var_rename(exact_ident), "ok") == 0);
  assert(hex_engine_user_ctx_add_var_rename(
             exact_ident, HEX_USER_CTX_IDENT_CAP, "ok", 2u) ==
         HEX_ERR_RESOURCE_LIMIT);

  char exact_comment[HEX_USER_CTX_COMMENT_CAP];
  memset(exact_comment, 'c', HEX_USER_CTX_COMMENT_CAP - 1u);
  exact_comment[HEX_USER_CTX_COMMENT_CAP - 1u] = '\0';
  assert(hex_engine_user_ctx_add_comment(
             0x5000ull, exact_comment, HEX_USER_CTX_COMMENT_CAP - 1u) == HEX_OK);
  assert(strcmp(lookup_comment(0x5000ull), exact_comment) == 0);
  assert(hex_engine_user_ctx_add_comment(
             0x5004ull, exact_comment, HEX_USER_CTX_COMMENT_CAP) ==
         HEX_ERR_RESOURCE_LIMIT);
  assert(lookup_comment(0x5004ull) == nullptr);

  // Null / empty lookups return nullptr safely.
  assert(lookup_var_rename(nullptr) == nullptr);
  assert(lookup_var_rename("") == nullptr);
  assert(lookup_var_type(nullptr) == nullptr);
  assert(lookup_var_struct(nullptr) == nullptr);
  assert(lookup_struct_field(nullptr, 0u) == nullptr);
  assert(lookup_struct_field_by_struct(nullptr, 0u) == nullptr);
}

// REG-AUTO-TYPE-BIND: use the actual wasm wire, including duplicate source
// spellings of the same slot, declarations with zero fields and shared rdx.
void test_integer_formal_batch() {
  // UCT1 row kind 4 carries declaration types, never an SSA variable override.
  uint32_t packet[] = {0u, 4u, 0u, 0u, 0u, 160u, 4u, 0u, 0u, 1u, 16u};
  auto submit = [&] {
    return hex_engine_user_ctx_bind_var_struct(nullptr, 0x31544355u,
        reinterpret_cast<const char*>(packet), sizeof(packet));
  };
  auto& ctx = active_user_decompile_context();
  hex_engine_user_ctx_reset();
  assert(submit() == HEX_OK);
  assert(ctx.integer_formal_count == 2u && ctx.integer_formal_kind[0] == 160u &&
      ctx.integer_formal_kind[1] == 16u && !ctx.lookup_var_type("a1"));
  hex_engine_user_ctx_reset();
  packet[9] = 0u; // duplicate slot; no partial authority may survive.
  assert(submit() == HEX_ERR_INVALID_ARG && ctx.integer_formal_count == 0u);
  packet[9] = 1u;
  packet[10] = 15u; // malformed width
  assert(submit() == HEX_ERR_INVALID_ARG && ctx.integer_formal_count == 0u);
  packet[10] = 64u;
  assert(submit() == HEX_OK);
  hex_engine_user_ctx_reset();
  assert(ctx.integer_formal_count == 0u);
}

void test_type_batch() {
  char packet[16384]{};
  uint32_t used = 0;
  auto word = [&](uint32_t value) {
    for (unsigned i = 0; i < 4; ++i) packet[used++] = char(value >> (8 * i));
  };
  auto row = [&](uint32_t kind, const char* name, const char* type = "") {
    word(kind); word(slen(name)); word(slen(type)); word(16); word(4);
    memcpy(packet + used, name, slen(name)); used += slen(name);
    memcpy(packet + used, type, slen(type)); used += slen(type);
  };
  auto submit = [&] {
    return hex_engine_user_ctx_bind_var_struct(nullptr, 0x31544355u, packet, used);
  };
  hex_engine_user_ctx_reset();
  word(0);
  row(1, "a2", "const volatile struct First **");
  row(1, "a3", "Second *");
  row(1, "a2", "Second *");
  row(1, "x1", "Opaque *");
  row(1, "swift_self", "restrict union Second *");
  row(1, "swift_error", "constable *");
  row(1, "swift_async", "Missing *");
  row(1, "constructor", "Second *");
  row(2, "class First *");
  row(3, "field", "int32_t");
  row(2, "struct Second");
  row(2, "const\xC2\xA0Opaque");
  row(2, "constable");
  assert(submit() == HEX_OK);
  assert(strcmp(lookup_var_type("a2"), "Second *") == 0);
  assert(strcmp(lookup_var_struct("a2"), "Second") == 0);
  assert(strcmp(lookup_var_struct("x1"), "Opaque") == 0);
  assert(strcmp(lookup_var_struct("rdx"), "First") == 0);
  assert(strcmp(lookup_struct_field("rsi", 16)->field_name, "field") == 0);
  assert(strcmp(lookup_var_struct("x20"), "Second") == 0);
  assert(strcmp(lookup_var_struct("x21"), "constable") == 0);
  assert(!lookup_var_struct("x22"));
  assert(strcmp(lookup_var_type("swift_async"), "Missing *") == 0);
  assert(strcmp(lookup_var_struct("constructor"), "Second") == 0);

  hex_engine_user_ctx_reset();
  --used;
  assert(submit() == HEX_ERR_INVALID_ARG);
  assert(!lookup_var_type("a2"));
  assert(!lookup_struct_field_by_struct("First", 16));
  used = 0;
  word(2);
  row(1, "a1", "First *");
  row(1, "rdi", "Second *");
  row(2, "First");
  row(2, "Second");
  assert(hex_engine_user_ctx_set_flags(0, "Hint", 4) == HEX_OK);
  assert(submit() == HEX_OK);
  assert(strcmp(lookup_var_struct("rdi"), "Second") == 0);
  assert(strcmp(lookup_var_struct("rcx"), "First") == 0);
  assert(strcmp(lookup_var_struct("this"), "Hint") == 0);

  hex_engine_user_ctx_reset();
  used = 0;
  word(0);
  for (unsigned i = 0; i < HEX_USER_CTX_MAX_VAR_STRUCTS + 1; ++i) {
    char key[16];
    snprintf(key, sizeof(key), "slot%u", i);
    row(1, key, "First");
  }
  row(2, "First");
  assert(submit() == HEX_ERR_RESOURCE_LIMIT);
  assert(!lookup_var_struct("slot0"));
  assert(!lookup_var_type("slot0"));
}

// PR #10198: names following an overridden declaration are still code,
// except in literals and comments (including a comment spanning lines).
void test_local_decl_tail() {
  hex_engine_user_ctx_reset();
  assert(hex_engine_user_ctx_add_var_rename("v", 1u, "value", 5u) == HEX_OK);
  assert(hex_engine_user_ctx_add_var_type("v", 1u, "int32_t", 7u) == HEX_OK);
  auto check = [](const char* src, const char* expected) {
    char dst[1024]{};
    uint32_t n = 0u;
    assert(hex::decompiler::apply_user_context_to_text(active_user_decompile_context(),
        src, slen(src), nullptr, 0u, dst, sizeof(dst), &n) == HEX_OK);
    assert(strcmp(dst, expected) == 0);
  };
  check("  uint64_t v = 0; return v;",
        "  int32_t value = 0; return value;");
  check("  uint64_t v = 0, w = v; /* v\n  v */ return v; // v",
        "  int32_t value = 0; uint64_t w = value; /* v\n  v */ return value; // v");
  assert(hex_engine_user_ctx_add_var_type("v", 1u, "FILE *", 6u) == HEX_OK);
  check("void f(void) {\n  uint64_t v = (uint64_t)foo(); use(\"v\", 'v', v);\n}",
        "void f(void) {\n  FILE *value = (FILE *)((uint64_t)foo()); use(\"v\", 'v', value);\n}");
}

}  // namespace

int main(void) {
  test_local_decl_tail();
  // B8-001: multi-declarations must share the pointer initializer guard.
  hex_engine_user_ctx_reset();
  assert(hex_engine_user_ctx_add_var_type("a", 1u, "FILE *", 6u) == HEX_OK);
  const char* src = "void f(void) {\n  uint64_t a = (uint64_t)foo(), b = 1;\n}\n";
  char dst[1024]{};
  uint32_t n = 0u;
  assert(hex::decompiler::apply_user_context_to_text(active_user_decompile_context(),
      src, slen(src), nullptr, 0u, dst, sizeof(dst), &n) == HEX_OK);
  assert(strstr(dst, "FILE *a = (FILE *)((uint64_t)foo());"));
  assert(strstr(dst, "uint64_t b = 1;"));
  src = "void f(void) {\n  uint64_t b = first(), a = (uint64_t)next(b), c = 0;\n}\n";
  assert(hex::decompiler::apply_user_context_to_text(active_user_decompile_context(),
      src, slen(src), nullptr, 0u, dst, sizeof(dst), &n) == HEX_OK);
  assert(strstr(dst, "uint64_t b = first(); FILE *a = (FILE *)((uint64_t)next(b)); uint64_t c = 0;"));
  // B8-003: reject oversized kind vectors without overwriting the old prototype.
  uint8_t kinds[HEX_USER_CTX_MAX_CALL_PROTO_ARGS + 1u] = {1u};
  assert(hex_engine_user_ctx_add_call_proto(16u, 1u, 1u, 0u, kinds, 1u) == HEX_OK);
  assert(hex_engine_user_ctx_add_call_proto(16u, 1u, 2u, 0u, kinds, sizeof(kinds)) == HEX_ERR_INVALID_ARG);
  assert(active_user_decompile_context().lookup_call_proto(16u)->ret_kind == 1u);
  test_func_and_flags();
  test_normal_lookups_and_upserts();
  test_capacity_boundaries_fail_closed();
  test_reset_clears_all_state();
  test_invalid_inputs_and_edge_lengths();
  test_type_batch();
  test_integer_formal_batch();
  printf("test_user_context_native: PASS\n");
  return 0;
}
