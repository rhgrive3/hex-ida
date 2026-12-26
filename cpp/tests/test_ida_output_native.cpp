#include <cassert>
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

#include "decompiler/ida_style_common.hpp"
#include "decompiler/ida_pointers_common.hpp"
#include "decompiler/ida_structure_common.hpp"
#include "hex_ida_expr.hpp"
#include "hex_type_system.hpp"
using namespace hex_decomp;
static std::string str(Str x) { return std::string(x.p, x.n); }
static std::string tidy(std::vector<std::string> lines,
                        const HexExprTidyKv* global = nullptr,
                        size_t declaration_count = 1) {
  std::vector<HexExprTidyRec> recs(lines.size());
  std::string text = "int f()";
  for (size_t i = 0; i < lines.size(); i++) {
    auto& r = recs[i];
    r.code_off = text.size();
    r.code_len = lines[i].size();
    if (i < declaration_count) r.flags = HEX_EXPR_REC_IS_DECL;
    text += lines[i];
  }
  HexExprTidyEdit edits[20]{};
  char result[4096];
  uint32_t n = 0;
  HexExprTidyArgs a{};
  a.text_buf = text.data();
  a.text_buf_len = text.size();
  a.sig_len = 7;
  a.ret_len = 3;
  a.recs = recs.data();
  a.rec_count = recs.size();
  a.out_edits = edits;
  a.out_edits_cap = 20;
  a.out_code_buf = result;
  a.out_code_cap = sizeof(result);
  a.out_edit_count = &n;
  a.globals = global;
  a.global_count = global != nullptr;
  a.opt_flags = HEX_EXPR_OPT_REEXECUTABLE;
  int rc = hex_expr_tidy_function(&a);
  if (global) {
    assert(rc == -static_cast<int32_t>(HEX_ERR_INVALID_ARG) && n == 0);
    return {};
  }
  assert(rc >= 0);
  for (uint32_t i = 0; i < n; i++) {
    const auto& e = edits[i];
    if (e.target_idx == 0)
      return std::string(result + e.new_code_off, e.new_code_len);
  }
  return lines.front();
}
static void ptrs() {
  using namespace hex_pointers;
  VolatileArena a;
  AVec<ExistingPtr> ps;
  for (auto name : {"p", "q"})
    ps.push(a, {str_c(name), str_c("uint32_t"), false, false});
  auto rewrite = [&](const char* code) {
    return str(rewrite_existing_ptr_derefs_in_line(a, str_c(code), ps, {}));
  };
  for (auto code :
       {"return *(int32_t *)p < 0;", "return ((int32_t *)p)[1] >> 2;"})
    assert(rewrite(code) == code);
  assert(rewrite("return *(uint32_t *)(q + 4);") == "return q[4];");
  assert(rewrite("return *(uint32_t *)((uint8_t *)q + 4);") == "return q[1];");
  assert(
      rewrite("return *(uint32_t *)((uint8_t *)p - (uint8_t *)p + q + 4);") ==
      "return q[(uint8_t *)p - (uint8_t *)p + 4];");
  HexPtrRewriteArgs args{};
  args.flags = HEX_PTR_OPT_REEXECUTABLE;
  Str codes[] = {
      str_c("uint8_t buf[16];"), str_c("x = *(uint32_t *)buf;"),
      str_c("foo((uintptr_t)buf + 8, (unsigned __int64)buf + 8, buf + 8);")};
  uint32_t body[] = {0, 1, 2};
  uint8_t decl[] = {1, 0, 0}, changed[3]{};
  GlobalCtx ctx{};
  ctx.args = &args;
  ctx.a = &a;
  ctx.codes = codes;
  ctx.changed = changed;
  ctx.body_indices = body;
  ctx.body_count = 3;
  ctx.is_decl_rec = decl;
  run_uniform_byte_array_promotion(ctx);
  assert(codes[0].eq_c("uint32_t buf[4];"));
  assert(codes[2].eq_c(
      "foo((uintptr_t)buf + 8, (unsigned __int64)buf + 8, buf + 2);"));
}
static void conds() {
  using namespace hex_struct;
  StructCtx ctx;
  auto run = [&](auto pass,
                 std::initializer_list<std::pair<int, const char*>> lines) {
    AVec<WorkRec> rs, out;
    for (auto [i, s] : lines) {
      WorkRec w;
      w.code = str_c(s);
      w.indent = i;
      rs.push(ctx.arena, w);
    }
    bool ok = pass(ctx, rs, out);
    assert(ok && out.len);
    return str(out[0].code);
  };
  assert(run(pass_merge_nested_if, {{0, "if (x = y) {"},
                                    {1, "if (z) {"},
                                    {2, "return 1;"},
                                    {1, "}"},
                                    {0, "}"}}) == "if ((x = y) && z) {");
  assert(run(pass_merge_consecutive_if_jump, {{0, "if (a ? b : c) {"},
                                              {1, "return 1;"},
                                              {0, "}"},
                                              {0, "if (z) {"},
                                              {1, "return 1;"},
                                              {0, "}"}}) ==
         "if ((a ? b : c) || z) {");
  assert(run(pass_clean_empty_branches, {{0, "if (x) {"},
                                         {0, "} else if (y, z) {"},
                                         {1, "return 1;"},
                                         {0, "}"}}) == "if (!(x) && (y, z)) {");
  assert(ctx.negate(str_c("!(a, b)")).eq_c("(a, b)"));
  std::string guard = "bound";
  auto prove = [&] {
    return guard_proves_do_cond(ctx, str_c(guard.c_str()), {}, {}, {},
                                str_c("bound"))
        .kind;
  };
  assert(prove() == GuardProofKind::DirectTrue);
  for (int i = 0; i < 150; i++) guard = "a && (" + guard + ")";
  assert(prove() == GuardProofKind::None);
}
static void sm(bool nested) {
  std::string text;
  std::vector<HexStructInRec> recs;
  auto line = [&](uint8_t i, const char* c) {
    auto s = str_c(c);
    recs.push_back({static_cast<uint32_t>(text.size()), s.n, 0, 0, i, 0});
    text += c;
  };
  line(0, "int __state = 0;");
  line(0, "while (1) {");
  line(1, "switch (__state) {");
  line(1, "case 0:");
  if (nested) {
    line(2, "if (x = y) {");
    line(3, "if (z) { __state = 1; break; }");
    line(2, "}");
  } else {
    line(2, "if (a ? b : c) { __state = 1; break; }");
    line(2, "if (z) { __state = 1; break; }");
  }
  line(2, "f();");
  line(2, "return 0;");
  line(1, "case 1:");
  line(2, "return 1;");
  line(1, "}");
  line(0, "}");
  HexStructFuncArgs args{};
  args.text_buf = text.data();
  args.text_len = text.size();
  args.in_recs = recs.data();
  args.in_rec_count = recs.size();
  char buf[4096];
  HexStructOutRec out[32];
  args.out_code_buf = buf;
  args.out_code_cap = sizeof(buf);
  args.out_recs = out;
  args.out_rec_cap = 32;
  int rc = hex_struct_state_machine(&args);
  assert(rc > 0);
  std::string emitted(buf, args.out_code_len);
  assert(emitted.find(nested ? "(x = y) && z" : "(a ? b : c)") !=
         std::string::npos);
}
int main() {
  using hex_style::is_stack_buf_store_only;
  assert(!is_stack_buf_store_only(str_c("*(T *)&local_ptr->field = 99;")));
  assert(!is_stack_buf_store_only(str_c("*(T *)&my_global = 99;")));
  assert(!is_stack_buf_store_only(str_c("my_global_struct.field = 99;")));
  assert(!is_stack_buf_store_only(str_c("stack_buf[0]->field = 99;")));
  assert(is_stack_buf_store_only(str_c("stack_buf[10] = 99;")));
  assert(is_stack_buf_store_only(str_c("local_sp_1a = 99;")));
  assert(hex_type_arena_init() == HEX_OK);
  ptrs();
  conds();
  sm(true);
  sm(false);
  for (auto count : {"32", "63", "n"}) {
    const std::string shift = std::string("v <<= ") + count + ";";
    const char* decl = "uint64_t v = 123;";
    assert(tidy({decl, "v = 15;", shift, "return (uint32_t)v;"}) == decl);
    assert(tidy({decl, shift, "return (uint32_t)v;"}) == decl);
  }
  assert(tidy({"uint64_t v = 123;", "v <<= 31;", "return (uint32_t)v;"}) ==
         "uint32_t v = 123;");
  for (auto use : {"foo(a);", "p = a;"})
    assert(tidy({"unsigned int a[3];", use, "return (int)a[0];"}) ==
           "unsigned int a[3];");
  // OUT-R7-002: unlike p = a, a declaration initializer has no parent node.
  assert(tidy({"unsigned int a[3];", "unsigned int *p = a;", "return (int)a[0];"},
              nullptr, 2) == "unsigned int a[3];");
  assert(tidy({"unsigned int a[3];", "return (int)a[0];"}) == "int a[3];");
  for (auto kv :
       {HexExprTidyKv{65535, 4, 0, 3}, HexExprTidyKv{1, UINT32_MAX, 0, 3},
        HexExprTidyKv{1, 2, 1, UINT32_MAX}})
    tidy({"uint64_t v = 123;", "v = 15;", "return (uint32_t)v;"}, &kv);
}
