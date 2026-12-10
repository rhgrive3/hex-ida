#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "../include/hex_abi.hpp"
#include "../src/decompiler/decomp_session.hpp"
#include "../src/decompiler/ir/ir_type_env.hpp"
#include "../src/decompiler/user_context.hpp"

namespace {

using hex::Arena;
using hex::decompiler::DecompSession;
using hex::decompiler::StructFieldEntry;
using hex::decompiler::UserDecompileContext;
using hex::decompiler::ir::IrType;
using hex::decompiler::ir::TypeEnv;
using hex::decompiler::ir::TypeKind;
using hex::decompiler::ir::TypeSource;

uint32_t slen(const char* s) {
  return static_cast<uint32_t>(strlen(s));
}

void test_arena_exceeds_static_capacities_and_applies(void) {
  static uint8_t arena_buf[2u * 1024u * 1024u];
  Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  UserDecompileContext ctx{};
  ctx.init_with_arena(&arena);
  assert(ctx.uses_arena());
  assert(ctx.arena() == &arena);

  assert(ctx.set_func("SessionFunc", 11u, "int64_t", 7u) == HEX_OK);
  assert(ctx.set_flags(HEX_USER_CTX_FLAG_BEGINNER_MODE, "SessionOwner", 12u) == HEX_OK);

  char kbuf[64];
  char vbuf[64];

  // 1. Names: exceed the static capacity by 36 entries in arena mode.
  const uint32_t kNumNames = HEX_USER_CTX_MAX_NAMES + 36u;
  for (uint32_t i = 0u; i < kNumNames; ++i) {
    snprintf(vbuf, sizeof(vbuf), "session_fn_%u", i);
    assert(ctx.add_name(0x10000ull + i * 4ull, vbuf, slen(vbuf)) == HEX_OK);
  }
  assert(ctx.name_count == kNumNames);
  assert(strcmp(ctx.lookup_name(0x10000ull), "session_fn_0") == 0);
  snprintf(vbuf, sizeof(vbuf), "session_fn_%u", kNumNames - 1u);
  assert(strcmp(ctx.lookup_name(0x10000ull + (kNumNames - 1u) * 4ull), vbuf) == 0);
  // Upsert beyond the static capacity.
  assert(ctx.add_name(0x10000ull + (kNumNames - 1u) * 4ull, "session_fn_last", 15u) == HEX_OK);
  assert(ctx.name_count == kNumNames);
  assert(strcmp(ctx.lookup_name(0x10000ull + (kNumNames - 1u) * 4ull), "session_fn_last") == 0);

  // 2. Var renames: exceed HEX_USER_CTX_MAX_VAR_RENAMES (64) -> 100 entries.
  const uint32_t kNumRenames = HEX_USER_CTX_MAX_VAR_RENAMES + 36u;
  for (uint32_t i = 0u; i < kNumRenames; ++i) {
    snprintf(kbuf, sizeof(kbuf), "v%u", i);
    snprintf(vbuf, sizeof(vbuf), "renamed_%u", i);
    assert(ctx.add_var_rename(kbuf, slen(kbuf), vbuf, slen(vbuf)) == HEX_OK);
  }
  assert(ctx.var_rename_count == kNumRenames);
  assert(strcmp(ctx.lookup_var_rename("v0"), "renamed_0") == 0);
  assert(strcmp(ctx.lookup_var_rename("v99"), "renamed_99") == 0);

  // 3. Var types: exceed HEX_USER_CTX_MAX_VAR_TYPES (64) -> 100 entries.
  const uint32_t kNumTypes = HEX_USER_CTX_MAX_VAR_TYPES + 36u;
  for (uint32_t i = 0u; i < kNumTypes; ++i) {
    snprintf(kbuf, sizeof(kbuf), "arg_%u", i);
    assert(ctx.add_var_type(kbuf, slen(kbuf), "uint64_t", 8u) == HEX_OK);
  }
  assert(ctx.var_type_count == kNumTypes);
  assert(strcmp(ctx.lookup_var_type("arg_99"), "uint64_t") == 0);

  // 4. Struct fields: exceed HEX_USER_CTX_MAX_STRUCT_FIELDS (128) -> 160 entries.
  const uint32_t kNumFields = HEX_USER_CTX_MAX_STRUCT_FIELDS + 32u;
  for (uint32_t i = 0u; i < kNumFields; ++i) {
    snprintf(vbuf, sizeof(vbuf), "fld_%u", i);
    assert(ctx.add_struct_field(
               "HugeStruct", 10u, i * 4u, vbuf, slen(vbuf), "int32_t", 7u, 4u) == HEX_OK);
  }
  assert(ctx.struct_field_count == kNumFields);

  // 5. Var-to-struct bindings: exceed HEX_USER_CTX_MAX_VAR_STRUCTS (32) -> 50 entries.
  const uint32_t kNumVarStructs = HEX_USER_CTX_MAX_VAR_STRUCTS + 18u;
  for (uint32_t i = 0u; i < kNumVarStructs; ++i) {
    snprintf(kbuf, sizeof(kbuf), "ptr_%u", i);
    assert(ctx.bind_var_struct(kbuf, slen(kbuf), "HugeStruct", 10u) == HEX_OK);
  }
  assert(ctx.var_struct_count == kNumVarStructs);
  const StructFieldEntry* last_fld =
      ctx.lookup_struct_field("ptr_49", (kNumFields - 1u) * 4u);
  assert(last_fld != nullptr);
  assert(strcmp(last_fld->field_name, "fld_159") == 0);

  // 6. Comments: exceed HEX_USER_CTX_MAX_COMMENTS (64) -> 100 entries.
  const uint32_t kNumComments = HEX_USER_CTX_MAX_COMMENTS + 36u;
  for (uint32_t i = 0u; i < kNumComments; ++i) {
    snprintf(vbuf, sizeof(vbuf), "note_%u", i);
    assert(ctx.add_comment(0x20000ull + i * 4ull, vbuf, slen(vbuf)) == HEX_OK);
  }
  assert(ctx.comment_count == kNumComments);
  assert(strcmp(ctx.lookup_comment(0x20000ull + (kNumComments - 1u) * 4ull), "note_99") == 0);

  // Verify DecompSession + TypeEnv can reference & apply entries beyond static limits.
  DecompSession session{};
  session.emit = &arena;
  session.uctx = &ctx;

  TypeEnv env{};
  env.reset();
  env.attach_user_context(session.uctx);

  TypeSource src = TypeSource::NONE;
  IrType resolved = env.resolve("arg_99", 6u, &src);
  assert(src == TypeSource::USER_CONTEXT);
  assert(resolved.kind == TypeKind::UINT_N);
  assert(resolved.bit_width == 64u);

  TypeSource fld_src = TypeSource::NONE;
  IrType field_ty = env.resolve_struct_field(
      "ptr_49", 6u, static_cast<int32_t>((kNumFields - 1u) * 4u), &fld_src);
  assert(fld_src == TypeSource::USER_CONTEXT);
  assert(field_ty.kind == TypeKind::INT_N);
  assert(field_ty.bit_width == 32u);

  // Verify identifier/string length caps are still enforced in arena mode.
  char huge_ident[HEX_USER_CTX_IDENT_CAP + 2u];
  memset(huge_ident, 'x', sizeof(huge_ident));
  assert(ctx.add_var_rename(huge_ident, HEX_USER_CTX_IDENT_CAP, "ok", 2u) ==
         HEX_ERR_RESOURCE_LIMIT);

  char huge_sym[HEX_USER_CTX_CALL_SYMBOL_CAP + 2u];
  memset(huge_sym, 'S', sizeof(huge_sym));
  assert(ctx.add_name(0x99999ull, huge_sym, HEX_USER_CTX_CALL_SYMBOL_CAP) ==
         HEX_ERR_RESOURCE_LIMIT);

  char huge_comment[HEX_USER_CTX_COMMENT_CAP + 2u];
  memset(huge_comment, 'c', sizeof(huge_comment));
  assert(ctx.add_comment(0x99999ull, huge_comment, HEX_USER_CTX_COMMENT_CAP) ==
         HEX_ERR_RESOURCE_LIMIT);
}

void test_arena_oom_returns_explicit_error_and_preserves_state(void) {
  // 1. Tiny arena that cannot even hold initial 8 CallNameEntry allocations.
  uint8_t tiny_buf[64];
  Arena tiny_arena;
  tiny_arena.init_fixed(tiny_buf, sizeof(tiny_buf));

  UserDecompileContext tiny_ctx{};
  tiny_ctx.init_with_arena(&tiny_arena);
  assert(tiny_ctx.add_name(0x1000ull, "foo", 3u) == HEX_ERR_OOM);
  assert(tiny_ctx.name_count == 0u);
  assert(tiny_ctx.lookup_name(0x1000ull) == nullptr);

  // 2. Arena large enough for initial 8 entries, but not enough to grow to 16.
  // Size the arena by the actual record layout so a capacity change does not
  // invalidate the intended boundary: 8 records fit, a new 16-record table cannot.
  alignas(hex::decompiler::CallNameEntry) uint8_t small_buf[8u * sizeof(hex::decompiler::CallNameEntry) + 32u];
  Arena small_arena;
  small_arena.init_fixed(small_buf, sizeof(small_buf));

  UserDecompileContext ctx{};
  ctx.init_with_arena(&small_arena);
  char vbuf[32];
  for (uint32_t i = 0u; i < 8u; ++i) {
    snprintf(vbuf, sizeof(vbuf), "fn_%u", i);
    assert(ctx.add_name(0x1000ull + i * 4ull, vbuf, slen(vbuf)) == HEX_OK);
  }
  assert(ctx.name_count == 8u);

  // 9th distinct entry triggers growth and must fail with HEX_ERR_OOM.
  assert(ctx.add_name(0x2000ull, "fn_overflow", 11u) == HEX_ERR_OOM);
  assert(ctx.name_count == 8u);
  assert(ctx.lookup_name(0x2000ull) == nullptr);

  // Existing entries remain intact and upsert still succeeds without allocating.
  assert(strcmp(ctx.lookup_name(0x1000ull), "fn_0") == 0);
  assert(ctx.add_name(0x1000ull, "fn_0_upserted", 13u) == HEX_OK);
  assert(strcmp(ctx.lookup_name(0x1000ull), "fn_0_upserted") == 0);
}

void test_reset_and_fallback_to_static(void) {
  static uint8_t arena_buf[64u * 1024u];
  Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  UserDecompileContext ctx{};
  ctx.init_with_arena(&arena);
  assert(ctx.add_name(0x1000ull, "a_fn", 4u) == HEX_OK);
  assert(ctx.name_count == 1u);

  // reset() keeps arena mode and clears counts.
  ctx.reset();
  assert(ctx.uses_arena());
  assert(ctx.name_count == 0u);
  assert(ctx.lookup_name(0x1000ull) == nullptr);

  // Switching back to static mode via init_with_arena(nullptr) restores static limits.
  ctx.init_with_arena(nullptr);
  assert(!ctx.uses_arena());
  char vbuf[32];
  for (uint32_t i = 0u; i < HEX_USER_CTX_MAX_NAMES; ++i) {
    snprintf(vbuf, sizeof(vbuf), "st_%u", i);
    assert(ctx.add_name(0x3000ull + i * 4ull, vbuf, slen(vbuf)) == HEX_OK);
  }
  assert(ctx.add_name(0x9000ull, "over", 4u) == HEX_ERR_RESOURCE_LIMIT);
}

}  // namespace

int main(void) {
  test_arena_exceeds_static_capacities_and_applies();
  test_arena_oom_returns_explicit_error_and_preserves_state();
  test_reset_and_fallback_to_static();
  printf("test_user_context_session_native: PASS\n");
  return 0;
}
