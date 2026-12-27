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

  // PR #10201. A compound literal in the condition is not the if body.
  const char literals[] =
      "void f(uint64_t a2) {\n"
      "  uint64_t shifted = unknown();\n"
      "  if (check((int[]){0})) shifted = (uintptr_t)a2 + 8;\n"
      "  result = *(uint32_t *)((uintptr_t)shifted - 8);\n"
      "  if (check((int[]){1, 2})) { shifted = (uintptr_t)a2 + 8;\n"
      "    inner = *(uint32_t *)((uintptr_t)shifted - 8); }\n"
      "  after = *(uint32_t *)((uintptr_t)shifted - 8);\n"
      "}\n";
  assert(apply_user_context_to_text(ctx, literals, sizeof(literals) - 1, nullptr, 0, out, sizeof(out), &len) == HEX_OK);
  assert(std::strstr(out, "result = *(uint32_t *)((uintptr_t)shifted - 8);"));
  assert(std::strstr(out, "inner = a2->bar;"));
  assert(std::strstr(out, "after = *(uint32_t *)((uintptr_t)shifted - 8);"));

  // PR #10201 r5063521969. The statement after a label runs on entry
  // to this arm. Its binding cannot survive another entry or the join.
  const char labels[] =
      "void f(uint64_t a1, uint64_t a2) {\n"
      "  v = a1; switch (n) {\n"
      "    case 0: v = a2; first = *(uint32_t *)(v); break;\n"
      "    case 1: case 2: second = *(uint32_t *)(v); break;\n"
      "    case 1 ? 3 : 4: v = a2; choice = *(uint32_t *)(v); break;\n"
      "    default: /* : */ v = a1; last = *(uint32_t *)(v);\n"
      "  }\n"
      "  joined = *(uint32_t *)(v);\n"
      "  v = a1; L1 : lost = *(uint32_t *)(v);\n"
      "  L2: v = a2; after = *(uint32_t *)(v);\n"
      "}\n";
  assert(apply_user_context_to_text(ctx, labels, sizeof(labels) - 1, nullptr, 0, out, sizeof(out), &len) == HEX_OK);
  assert(std::strstr(out, "first = v->bar;"));
  assert(std::strstr(out, "second = *(uint32_t *)(v);"));
  assert(std::strstr(out, "choice = v->bar;"));
  assert(std::strstr(out, "last = v->foo;"));
  assert(std::strstr(out, "joined = *(uint32_t *)(v);"));
  assert(std::strstr(out, "lost = *(uint32_t *)(v);"));
  assert(std::strstr(out, "after = v->bar;"));

  // PR #10201. Direct dispatch can bypass a write in the enclosing
  // switch arm, but cannot bypass the initialization before the switch.
  const char nested[] =
      "void f(uint64_t a1, uint64_t a2) {\n"
      "  keep = a2; switch (n) {\n"
      "    case 0: v = a1; shifted = (uintptr_t)v + 8;\n"
      "    switch (m) { case 0: inner = *(uint32_t *)(v); }\n"
      "    if (cond) { case 1: use(*(uint32_t *)(v));\n"
      "      bypass = *(uint32_t *)((uintptr_t)shifted - 8);\n"
      "      safe = *(uint32_t *)(keep); }\n"
      "    v = a2; { default: fallback = *(uint32_t *)(v); }\n"
      "  }\n"
      "}\n";
  assert(apply_user_context_to_text(ctx, nested, sizeof(nested) - 1, nullptr, 0, out, sizeof(out), &len) == HEX_OK);
  assert(std::strstr(out, "inner = v->foo;"));
  assert(std::strstr(out, "use(*(uint32_t *)(v));"));
  assert(std::strstr(out, "bypass = *(uint32_t *)((uintptr_t)shifted - 8);"));
  assert(std::strstr(out, "safe = keep->bar;"));
  assert(std::strstr(out, "fallback = *(uint32_t *)(v);"));

  // PR #10201. The second iteration still loads from shifted - 8,
  // even though v has advanced. Dispatch to case 1 skips v = a1.
  const char loops[] =
      "void f(uint64_t a1, uint64_t a2) {\n"
      "  keep = a2; switch (n) { case 0: v = a1; shifted = (uintptr_t)v + 8;\n"
      "    while (cond) { use(*(uint32_t *)((uintptr_t)shifted - 8));\n"
      "      unaffected = *(uint32_t *)(keep); v += 8; } }\n"
      "  v = get_v(); switch (n) { case 0: v = a1; do case 1: read(*(uint32_t *)(v)); while (0); }\n"
      "  v = a1; for (; cond; v++) { outer = *(uint32_t *)(v);\n"
      "    fresh = a2; inside = *(uint32_t *)(fresh); }\n"
      "  v = a1; do { prior = *(uint32_t *)(v); v = a2; } while (cond);\n"
      "  v = a1; while (cond) { simple = *(uint32_t *)(v); }\n"
      "}\n";
  assert(apply_user_context_to_text(ctx, loops, sizeof(loops) - 1, nullptr, 0, out, sizeof(out), &len) == HEX_OK);
  assert(std::strstr(out, "use(*(uint32_t *)((uintptr_t)shifted - 8));"));
  assert(std::strstr(out, "unaffected = keep->bar;"));
  assert(std::strstr(out, "read(*(uint32_t *)(v));"));
  assert(std::strstr(out, "outer = *(uint32_t *)(v);"));
  assert(std::strstr(out, "inside = fresh->bar;"));
  assert(std::strstr(out, "prior = *(uint32_t *)(v);"));
  assert(std::strstr(out, "simple = v->foo;"));

  // PR #10201. A physical line boundary does not end a postfix operand.
  const char split[] =
      "void f(uint64_t a1) {\n"
      "  switch (n) { case 0: v = a1; shifted = (uintptr_t)v + 8;\n"
      "    sink(*(uint32_t *)(v) /* comment\n"
      "    */++); after = *(uint32_t *)(v);\n"
      "    stale = *(uint32_t *)((uintptr_t)shifted - 8); }\n"
      "  v = a1; sink(*(uint32_t *)(v) // split\r\n"
      "    --); changed = *(uint32_t *)(v);\n"
      "  v = a1; sink(*(uint32_t *)(v) /* ordinary\n"
      "    */); kept = *(uint32_t *)(v);\n"
      "  switch (n) { case 0: v = a1; if (a1 &&\n"
      "    a2) case 1: bypass = *(uint32_t *)(v); }\n"
      "  switch (n) { case 0: v = a1; switch (m) case 1: v = a2;\n"
      "    join = *(uint32_t *)(v); }\n"
      "  switch (n) { case 0: v = a1; switch (m) case 1: check(*(uint32_t *)(v)); }\n"
      "}\n";
  assert(apply_user_context_to_text(ctx, split, sizeof(split) - 1, nullptr, 0, out, sizeof(out), &len) == HEX_OK);
  assert(std::strstr(out, "sink(*(uint32_t *)(v) /* comment\n    */++); after = *(uint32_t *)(v);"));
  assert(std::strstr(out, "stale = *(uint32_t *)((uintptr_t)shifted - 8);"));
  assert(std::strstr(out, "sink(*(uint32_t *)(v) // split\r\n    --); changed = *(uint32_t *)(v);"));
  assert(std::strstr(out, "sink(v->foo /* ordinary\n    */); kept = v->foo;"));
  assert(std::strstr(out, "bypass = *(uint32_t *)(v);"));
  assert(std::strstr(out, "join = *(uint32_t *)(v);"));
  assert(std::strstr(out, "check(v->foo);"));

  // PR #10201. A shifted address captures the value of v. In C++17
  // the RHS of a store runs first, and call arguments can run in either order.
  const char ordered[] =
      "void f(uint64_t a1, uint64_t a2) {\n"
      "  switch (n) {\n"
      "    case 0: v = a1; shifted = (uintptr_t)v + 8; ++ /* bump\n"
      "      */ v; split_read(*(uint32_t *)((uintptr_t)shifted - 8)); break;\n"
      "    case 1: v = a1; shifted = (uintptr_t)v + 8; result = v = a2;\n"
      "      chain_read(*(uint32_t *)((uintptr_t)shifted - 8)); break;\n"
      "    case 2: v = a1; shifted = (uintptr_t)v + 8;\n"
      "      *(uint32_t *)((uintptr_t)shifted - 8) = (v += 8, 55); break;\n"
      "    case 3: v = a1; shifted = (uintptr_t)v + 8;\n"
      "      sink(*(uint32_t *)((uintptr_t)shifted - 8), ++v); break;\n"
      "    case 4: v = a1; shifted = (uintptr_t)v + 8;\n"
      "      (*(uint32_t *)((uintptr_t)shifted - 8)) /* store */\n"
      "        += (v = a2, 1); break;\n"
      "    default: v = a1; shifted = (uintptr_t)v + 8;\n"
      "      read(*(uint32_t *)((uintptr_t)shifted - 8));\n"
      "  }\n"
      "}\n";
  assert(apply_user_context_to_text(ctx, ordered, sizeof(ordered) - 1, nullptr, 0, out, sizeof(out), &len) == HEX_OK);
  assert(std::strstr(out, "split_read(*(uint32_t *)((uintptr_t)shifted - 8));"));
  assert(std::strstr(out, "chain_read(*(uint32_t *)((uintptr_t)shifted - 8));"));
  assert(std::strstr(out, "*(uint32_t *)((uintptr_t)shifted - 8) = (v += 8, 55);"));
  assert(std::strstr(out, "sink(*(uint32_t *)((uintptr_t)shifted - 8), ++v);"));
  assert(std::strstr(out, "(*(uint32_t *)((uintptr_t)shifted - 8)) /* store */"));
  assert(std::strstr(out, " read(v->foo);"));

  // PR #10201. A conditional lvalue or an escaped address can modify
  // the base without a write operator next to its name.
  for (const char* effect : {"*(&v) += 1", "(choose ? v : other) += 1",
                             "(choose ? other : v) = a2", "++(choose ? v : other)",
                             "bump(&v)", "bump(& /* escape\n */ (v))"}) {
    char input[512];
    int size = std::snprintf(input, sizeof(input),
        "void f(uint64_t a1, uint64_t a2) {\n"
        "  switch (n) { case 0: v = a1; shifted = (uintptr_t)v + 8;\n"
        "    %s; direct = *(uint32_t *)(v);\n"
        "    return *(uint32_t *)((uintptr_t)shifted - 8); }\n"
        "}\n", effect);
    assert(size > 0 && size < static_cast<int>(sizeof(input)));
    assert(apply_user_context_to_text(ctx, input, size, nullptr, 0, out, sizeof(out), &len) == HEX_OK);
    assert(std::strstr(out, "direct = *(uint32_t *)(v);"));
    assert(std::strstr(out, "return *(uint32_t *)((uintptr_t)shifted - 8);"));
  }
  const char escaped[] =
      "void f(uint64_t a1) {\n"
      "  v = a1; shifted = (uintptr_t)v + 8;\n"
      "  x = *(uint32_t *)((uintptr_t)shifted - 8) + 1;\n"
      "  sink(*(uint32_t *)((uintptr_t)shifted - 8), n);\n"
      "  *(uint32_t *)((uintptr_t)shifted - 8) = 55;\n"
      "  bits = mask & (1 | (uintptr_t)v); v = a1; bits_field = *(uint32_t *)(v);\n"
      "  bits = (a | b) & (1 | v); v = a1; grouped = *(uint32_t *)(v);\n"
      "  q = &(choose ? z : other); z = a1; tmp = (uintptr_t)z + 8; bump(q);\n"
      "  escaped_arm = *(uint32_t *)((uintptr_t)tmp - 8);\n"
      "  r = (void *)&u; u = a1; saved_u = (uintptr_t)u + 8; bump(r);\n"
      "  cast_escape = *(uint32_t *)((uintptr_t)saved_u - 8);\n"
      "  p = (void /* cast ) */ * /* ( */)&j; j = a1; saved_j = (uintptr_t)j + 8; bump(p);\n"
      "  comment_escape = *(uint32_t *)((uintptr_t)saved_j - 8);\n"
      "  p = (void\n  *)&m; m = a1; saved_m = (uintptr_t)m + 8; bump(p);\n"
      "  multiline_escape = *(uint32_t *)((uintptr_t)saved_m - 8);\n"
      "  p = &v; v = a1; shifted = (uintptr_t)v + 8; bump(p);\n"
      "  stale = *(uint32_t *)((uintptr_t)shifted - 8);\n"
      "  switch (n) { case 0: w = a1; saved = (uintptr_t)w + 8;\n"
      "    return (bump(&w), *(uint32_t *)((uintptr_t)saved - 8)); }\n"
      "}\n";
  assert(apply_user_context_to_text(ctx, escaped, sizeof(escaped) - 1, nullptr, 0, out, sizeof(out), &len) == HEX_OK);
  assert(std::strstr(out, "x = v->foo + 1;"));
  assert(std::strstr(out, "sink(v->foo, n);"));
  assert(std::strstr(out, "v->foo = 55;"));
  assert(std::strstr(out, "stale = *(uint32_t *)((uintptr_t)shifted - 8);"));
  assert(std::strstr(out, "bits_field = v->foo;"));
  assert(std::strstr(out, "grouped = v->foo;"));
  assert(std::strstr(out, "comment_escape = *(uint32_t *)((uintptr_t)saved_j - 8);"));
  assert(std::strstr(out, "multiline_escape = *(uint32_t *)((uintptr_t)saved_m - 8);"));
  assert(std::strstr(out, "cast_escape = *(uint32_t *)((uintptr_t)saved_u - 8);"));
  assert(std::strstr(out, "escaped_arm = *(uint32_t *)((uintptr_t)tmp - 8);"));
  assert(std::strstr(out, "return (bump(&w), *(uint32_t *)((uintptr_t)saved - 8));"));

  // PR #10201 r5063521971. A write invalidates both the inferred type
  // and expressions that would print a field using the old base.
  for (const char* write : {"v += 8", "v-=8", "v *= 2", "v /= 2", "v %= 2",
                            "v &= 7", "v |= 1", "v ^= 1", "v <<= 1", "v >>= 1",
                            "++v", "--v", "v++", "v--", "if (cond) (v)++",
                            "x = ++v", "if (v--) use()", "(v) += 8", "v /* old */ += 8",
                            "++\n v", "-- // bump\r\n (v)", "sink(++(/* bump\n */ v))",
                            "result = v = a1", "result = table[v = a1, 0]", "v /* write */ = 0",
                            "v\n = 0", "v =\n 0", "v = 0, read(*(uint32_t *)(v))",
                            "++ /* bump */ v", "-- /* bump */ (v)", "++ (/* bump */ v)",
                            "sink((uint64_t)(v += 8))", "sink(w * (v += 8))",
                            "sink(w * ((v) <<= 1))", "sink((uint64_t)((v) = a1))",
                            "if (a1 &&\n a2) v += 8", "sink(*(uint32_t *)(\n v)++)",
                            "sink((v)++)", "sink(*(uint32_t *)(v)++)", "sink(*(uint32_t *)v /* bump */ --)",
                            "sink(*(uint32_t *)((v)) /* bump */ ++)"}) {
    char input[512];
    int size = std::snprintf(input, sizeof(input),
        "void f(uint64_t a1) {\n"
        "  v = a1; keep = a1; shifted = (uintptr_t)v + 8;\n"
        "  early = *(uint32_t *)((uintptr_t)shifted - 8);\n"
        "  %s; x = *(uint32_t *)(v);\n"
        "  late = *(uint32_t *)((uintptr_t)shifted - 8);\n"
        "  stable = *(uint32_t *)(keep);\n"
        "}\n", write);
    assert(size > 0 && size < static_cast<int>(sizeof(input)));
    assert(apply_user_context_to_text(ctx, input, size, nullptr, 0, out, sizeof(out), &len) == HEX_OK);
    // PR #10201. Rewriting *(uint32_t *)(v)++ as v->foo++ would
    // increment the field instead of the address used by the load.
    assert(std::strstr(out, write));
    assert(std::strstr(out, "early = v->foo;"));
    assert(std::strstr(out, "x = *(uint32_t *)(v);"));
    assert(std::strstr(out, "late = *(uint32_t *)((uintptr_t)shifted - 8);"));
    assert(std::strstr(out, "stable = keep->foo;"));
  }
  const char controls[] =
      "void f(uint64_t a1) {\n"
      "  uint64_t v1 = a1; named++; alias = *(uint32_t *)(v1);\n"
      "  v = a1; debug(\"v++\"); /* --v; */ obj.v++; p->v += 8;\n"
      "  *v += 1; ++v->field; v[0]--; if (v >= 0) use(v == 0);\n"
      "  if (v) ++other;\n"
      "  shifted = (uintptr_t)v + 8; *(uint8_t *)v += 1;\n"
      "  * /* pointee */ v -= 1; *(uint8_t *)(v) |= 1;\n"
      "  sink((uint64_t)(v + 8)); sink(w * (v == 8));\n"
      "  sink(*(uint8_t *)(v) += 1); *(v) += 8;\n"
      "  obj./* member */v++; p->/* member */v += 8;\n"
      "  ref(v)++; ref(v) += 8;\n"
      "  (*(uint32_t *)(v))++;\n"
      "  saved = *(uint32_t *)((uintptr_t)shifted - 8);\n"
      "  kept = *(uint32_t *)(v);\n"
      "  v += *(uint32_t *)(v); lost = *(uint32_t *)(v);\n"
      "  v = a1; v++ && use(*(uint32_t *)(v));\n"
      "}\n";
  assert(apply_user_context_to_text(ctx, controls, sizeof(controls) - 1, nullptr, 0, out, sizeof(out), &len) == HEX_OK);
  assert(std::strstr(out, "alias = *(uint32_t *)(named);"));
  assert(std::strstr(out, "kept = v->foo;"));
  assert(std::strstr(out, "(v->foo)++;"));
  assert(std::strstr(out, "saved = v->foo;"));
  assert(std::strstr(out, "v += v->foo; lost = *(uint32_t *)(v);"));
  assert(std::strstr(out, "v++ && use(*(uint32_t *)(v));"));

  // PR #10201. Message operands execute even when the bracket syntax
  // is lowered recursively. Qualified C++ names denote other objects.
  ctx.objc_c_syntax = true;
  const char expressions[] =
      "void f(uint64_t a1, uint64_t a2) {\n"
      "  v = a1; shifted = (uintptr_t)v + 8;\n"
      "  ::v += 8; Scope::v++; Scope::v = a2;\n"
      "  [obj read:v]; [obj test:(v == a2)];\n"
      "  local = *(uint32_t *)(v); saved = *(uint32_t *)((uintptr_t)shifted - 8);\n"
      "  [obj update:v++];\n"
      "  changed = *(uint32_t *)(v); stale = *(uint32_t *)((uintptr_t)shifted - 8);\n"
      "  v = a1; [obj update:[other add:(v += 8)]]; compound = *(uint32_t *)(v);\n"
      "  v = a1; [obj update:(v = a2)]; assigned = *(uint32_t *)(v);\n"
      "}\n";
  assert(apply_user_context_to_text(ctx, expressions, sizeof(expressions) - 1, nullptr, 0, out, sizeof(out), &len) == HEX_OK);
  assert(std::strstr(out, "objc_msgSend(obj, \"read:\", v);"));
  assert(std::strstr(out, "local = v->foo; saved = v->foo;"));
  assert(std::strstr(out, "objc_msgSend(obj, \"update:\", v++);"));
  assert(std::strstr(out, "changed = *(uint32_t *)(v); stale = *(uint32_t *)((uintptr_t)shifted - 8);"));
  assert(std::strstr(out, "compound = *(uint32_t *)(v);"));
  assert(std::strstr(out, "assigned = *(uint32_t *)(v);"));
}
}  // namespace

int main() {
  test_keyword_collision();
  test_proto_limit();
  test_bindings();
  std::puts("part3 C10 passed");
}
