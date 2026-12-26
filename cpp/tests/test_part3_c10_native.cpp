#include <cassert>
#include <cstdio>
#include <cstring>
#include <initializer_list>

#include "decompiler/ir/ir_naming.hpp"
#include "decompiler/user_context_apply.hpp"

namespace {
using namespace hex::decompiler;
using namespace hex::decompiler::ir;

// C10-001. Reserve exact user and TIL labels even when a keyword comes first.
void test_keyword_collision() {
  UserDecompileContext ctx{};
  ctx.reset();
  assert(ctx.add_name(10, "int", 3) == HEX_OK);
  assert(ctx.add_name(20, "int_1", 5) == HEX_OK);
  const TilAddrSymbol labels[] = {{30, "int_2", 5}, {40, "int", 3}};
  TilSymbolTable til{};
  til.addr_syms = labels;
  til.addr_sym_count = 2;
  IrInst insts[4]{};
  IrCallSymbolEntry calls[4]{};
  IrNameTable table{};
  table.calls = calls;
  table.call_cap = 4;
  IrNamingConfig config{};
  config.default_func_name = "int";
  config.default_func_name_len = 3;
  for (int order : {1, -1}) {
    for (int i = 0; i < 4; ++i) {
      insts[i].op = i == 2 ? OP_ADDR_GLOBAL : OP_CALL;
      insts[i].imm = (order > 0 ? i + 1 : 4 - i) * 10;
    }
    assign_ir_names(insts, 4, &ctx, &til, &config, &table);
    assert(std::strcmp(table.func_name, "int_3") == 0);
    assert(table.call_count == 4);
    for (const auto& call : calls) {
      const char* expected = call.target_addr == 20 ? "int_1" : call.target_addr == 30 ? "int_2" : "int_3";
      assert(std::strcmp(call.name, expected) == 0);
      assert(call.exact_identifier == (call.target_addr == 20 || call.target_addr == 30));
    }
  }

  // With a separate declaration and a local using the next suffix, the
  // two keyword calls must still resolve identically.
  IrVarNameEntry vars[4]{};
  table.vars = vars;
  table.var_cap = 4;
  assert(ctx.add_var_rename("v1", 2, "int_3", 5) == HEX_OK);
  assign_ir_names(insts, 4, &ctx, &til, nullptr, &table);
  assert(table.var_count && std::strcmp(vars[0].final_name, "int_3") == 0);
  assert(table.call_count == 4);
  assert(std::strcmp(calls[0].name, "int_4") == 0);
  assert(std::strcmp(calls[3].name, "int_4") == 0);
}

// C10-002. An invalid update through the public export must not mutate the table.
void test_proto_limit() {
  hex_engine_user_ctx_reset();
  const auto& ctx = active_user_decompile_context();
  constexpr uint32_t cap = HEX_USER_CTX_MAX_CALL_PROTO_ARGS;
  const uint8_t kinds[cap + 1] = {1, 2, 3, 4, 5, 6, 7, 8};
  assert(hex_engine_user_ctx_add_call_proto(10, cap, 1, 0, kinds, cap) == HEX_OK);
  assert(hex_engine_user_ctx_add_call_proto(10, 1, 2, 0, kinds, cap + 1) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_user_ctx_add_call_proto(20, 1, 2, 0, kinds, UINT32_MAX) == HEX_ERR_INVALID_ARG);
  const auto* entry = ctx.lookup_call_proto(10);
  assert(entry && entry->arg_count == cap && entry->ret_kind == 1);
  assert(std::memcmp(entry->arg_kinds, kinds, cap) == 0);
  assert(!ctx.lookup_call_proto(20));
  assert(hex_engine_user_ctx_add_call_proto(20, cap, 2, 0, nullptr, 0) == HEX_OK);
  assert(ctx.lookup_call_proto(20)->arg_kinds[0] == 0);
}

// C10-003. Only facts that hold on every path may authorize field rewrites.
void test_bindings() {
  UserDecompileContext ctx{};
  ctx.reset();
  assert(ctx.add_struct_field("Foo", 3, 0, "foo", 3, "uint32_t", 8, 4) == HEX_OK);
  assert(ctx.add_struct_field("Bar", 3, 0, "bar", 3, "uint32_t", 8, 4) == HEX_OK);
  assert(ctx.bind_var_struct("a1", 2, "Foo", 3) == HEX_OK);
  assert(ctx.bind_var_struct("a2", 2, "Bar", 3) == HEX_OK);
  assert(ctx.add_struct_field("Foo", 3, 8, "next", 4, "Bar *", 5, 8) == HEX_OK);
  assert(ctx.add_var_rename("v1", 2, "named", 5) == HEX_OK);
  const char text[] =
      "void f(uint64_t a1, uint64_t a2) {\n"
      "  v = a1;\n"
      "  keep = a1;\n"
      "  before = *(uint32_t *)(v);\n"
      "  if (cond) {\n"
      "    v = a2;\n"
      "    inside = *(uint32_t *)(v);\n"
      "  }\n"
      "  join = *(uint32_t *)(v);\n"
      "  stable = *(uint32_t *)(keep);\n"
      "  v = a1;\n"
      "  v = 42;\n"
      "  integer = *(uint32_t *)(v);\n"
      "  v = a2;\n"
      "  again = *(uint32_t *)(v);\n"
      "  if (cond) v = (uintptr_t)a1;\n"
      "  one = *(uint32_t *)(v);\n"
      "  v = a1;\n"
      "  if (cond)\n"
      "    v = unknown();\n"
      "  call = *(uint32_t *)(v);\n"
      "  v = a1;\n"
      "  v = /* no type */ 42;\n"
      "  comment = *(uint32_t *)(v);\n"
      "  v = keep;\n"
      "  v = *(uint64_t *)((uint8_t *)v + 8);\n"
      "  nextval = *(uint32_t *)(v);\n"
      "  if (cond) {\n"
      "    v = a1;\n"
      "    debug(\"}\"); /* } */\n"
      "    nested = *(uint32_t *)(v);\n"
      "  } else {\n"
      "    other = *(uint32_t *)(v);\n"
      "  }\n"
      "  v = a1;\n"
      "  if (cond) { v = a2; }\n"
      "  inline_join = *(uint32_t *)(v);\n"
      "  v = a1;\n"
      "  uint64_t v1 = a1;\n"
      "  named = 42;\n"
      "  alias = *(uint32_t *)(named);\n"
      "  shifted = (uintptr_t)v + 8;\n"
      "  v = shifted;\n"
      "  baselost = *(uint32_t *)((uintptr_t)v - 8);\n"
      "  v = a1;\n"
      "  switch (n) {\n"
      "    case 0:\n"
      "      v = a2;\n"
      "      break;\n"
      "    default:\n"
      "      fallback = *(uint32_t *)(v);\n"
      "  }\n"
      "}\n";
  char out[2048]{};
  uint32_t len = 0;
  assert(apply_user_context_to_text(ctx, text, sizeof(text) - 1, nullptr, 0, out, sizeof(out), &len) == HEX_OK);
  assert(std::strstr(out, "before = v->foo;"));
  assert(std::strstr(out, "inside = v->bar;"));
  assert(std::strstr(out, "join = *(uint32_t *)(v);"));
  assert(std::strstr(out, "stable = keep->foo;"));
  assert(std::strstr(out, "integer = *(uint32_t *)(v);"));
  assert(std::strstr(out, "again = v->bar;"));
  assert(std::strstr(out, "one = *(uint32_t *)(v);"));
  assert(std::strstr(out, "call = *(uint32_t *)(v);"));
  assert(std::strstr(out, "comment = *(uint32_t *)(v);"));
  assert(std::strstr(out, "v = v->next;"));
  assert(std::strstr(out, "nextval = v->bar;"));
  assert(std::strstr(out, "nested = v->foo;"));
  assert(!std::strstr(out, "other = v->foo;"));
  assert(std::strstr(out, "inline_join = *(uint32_t *)(v);"));
  assert(std::strstr(out, "alias = *(uint32_t *)(named);"));
  assert(std::strstr(out, "baselost = *(uint32_t *)((uintptr_t)v - 8);"));
  assert(!std::strstr(out, "fallback = v->bar;"));
}
}  // namespace

int main() {
  test_keyword_collision();
  test_proto_limit();
  test_bindings();
  std::puts("part3 C10 passed");
}
