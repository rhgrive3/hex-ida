#include <cassert>
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

#include "decompiler/ida_style_common.hpp"
#include "decompiler/ida_pointers_common.hpp"
#include "decompiler/ida_structure_common.hpp"
#include "hex_ida_expr.hpp"
#include "hex_ida_frame.hpp"
#include "hex_type_system.hpp"
using namespace hex_decomp;
static std::string str(Str x) { return std::string(x.p, x.n); }
// PR #10198: write-only cleanup may drop pure expressions or extract a
// verified bare call. An exhausted delimiter stack permits neither.
static void test_message_send_depth() {
  using namespace hex_style;
  for (unsigned depth : {255u, 256u}) {
    const auto nested = std::string(depth, '(') + "x" + std::string(depth, ')');
    for (const auto& send : {"[recv sel: " + nested + "]", "[" + nested + " sel]"}) {
      const Str expr = str_c(send.c_str());
      assert(!c_is_pure_expr(expr));
      assert(c_bare_call(expr).n == (depth == 255u ? expr.n : 0u));
    }
    const auto array = "array[" + nested + "]";
    assert(c_is_pure_expr(str_c(array.c_str())));
  }
  assert(c_is_pure_expr(str_c("[recv sel: (x}]")));
}

static std::string tidy(std::vector<std::string> lines,
                        const HexExprTidyKv* global = nullptr,
                        size_t declaration_count = 1,
                        size_t target = 0) {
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
    if (e.target_idx == target)
      return std::string(result + e.new_code_off, e.new_code_len);
  }
  return lines[target];
}
// PR #10201. sizeof observes the operand's type without reading its value.
static void test_sizeof_dependencies() {
  const char* decl = "uint64_t x = 1;";
  for (auto use : {"return sizeof(x + 1);", "return sizeof(x);", "return sizeof(1 + (x << 1));"}) {
    assert(tidy({decl, use}) == decl);
    assert(tidy({decl, use}, nullptr, 1, 1) == use);
  }
  assert(tidy({decl, "uint64_t n = sizeof(x + 1);", "return n;"}, nullptr, 2) == decl);
  for (auto use : {"return sizeof(int);", "return sizeof(struct x);", R"(return sizeof("x");)"})
    assert(tidy({decl, use}) == "uint32_t x = 1;");
}

// PR #10201. Folding cannot drop or merge reads of a volatile object,
// or infer its next value from an initializer, assignment or loop bound.
static void test_volatile_reads() {
  for (auto use : {"return y & 0;", "return 0 & (y + 1);", "return y && 0 ? 1 : 2;"})
    assert(tidy({"volatile int y = x;", use}, nullptr, 1, 1) == use);
  assert(tidy({"int y = x;", "return y & 0;"}, nullptr, 1, 1) == "return 0;");
  const auto div = tidy({"volatile int y = x;", "return (int32_t)(((uint32_t)y >> 31) + y) >> 1;"},
                        nullptr, 1, 1);
  assert(div.find('y') != div.rfind('y'));
  const char* shift = "return y >> 1;";
  assert(tidy({"volatile uint64_t y = 0;", shift}, nullptr, 1, 1) == shift);
  assert(tidy({"volatile uint64_t y;", "y = 0;", shift}, nullptr, 1, 2) == shift);
  assert(tidy({"uint64_t y = 0;", shift}, nullptr, 1, 1) == "return 0ULL;");
  const char* body = "z = (uint32_t)y == 0;";
  assert(tidy({"volatile uint64_t y;", "for (y = 0; y < 5; ++y) {", body, "}"},
              nullptr, 1, 2) == body);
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
       {"return *(int32_t *)p < 0;", "return ((int32_t *)p)[1] >> 2;",
        "if (*(int32_t *)p < 0)", "if (((int *)p)[i] < 0)"})
    assert(rewrite(code) == code);
  // B7-001: plain char has target-dependent signedness.
  ps.push(a, {str_c("ch"), str_c("char"), false, false});
  for (auto code : {"if (*(signed char *)ch < 0)", "if (((int8_t *)ch)[i] < 0)"})
    assert(rewrite(code) == code);
  assert(rewrite("return *(char *)ch;") == "return *ch;");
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
// B7-002: reject duplicate cases after integer promotions, not just
// matching digit strings. Exercise the same control pass as WASM.
static void test_switch_case_values() {
  auto convert = [](const char* first, const char* second) {
    using namespace hex_style;
    VolatileArena a;
    StyleCtx ctx(a, HEX_STYLE_OPT_REEXECUTABLE, 100000u, 0u, 1u, 1);
    AVec<StyleRec> body;
    for (auto code : {first, "return 1;", second, "return 2;",
                      "} else if (x == 2) {", "return 3;", "}"}) {
      StyleRec r{};
      r.code = str_c(code);
      r.indent = code[0] == 'r' ? 2 : 1;
      assert(body.push(a, r));
    }
    run_post_names_ctrl(ctx, {}, {}, body, {});
    assert(!ctx.check_oom() && body.len);
    std::string out;
    for (uint32_t i = 0; i < body.len; ++i) out += str(body[i].code) + "\n";
    return out;
  };
  for (auto second : {"} else if (x == 0xFFFFFFFFu) {",
                      "} else if (x == 0xFFFFFFFFFFFFFFFFULL) {",
                      "} else if (x == -1LL) {"}) {
    auto code = convert("if (x == -1) {", second);
    assert(code.find("switch") == std::string::npos);
    assert(code.find("return 1;") != std::string::npos && code.find("return 2;") != std::string::npos);
  }
  assert(convert("if (x == 010) {", "} else if (x == 8) {").find("switch") == std::string::npos);
  assert(convert("if (x == 0x1) {", "} else if (x == 1u) {").find("switch") == std::string::npos);
  auto valid = convert("if (x == -1) {", "} else if (x == 0x7FFFFFFFu) {");
  assert(valid.find("case -1:") != std::string::npos && valid.find("case 0x7FFFFFFF:") != std::string::npos);
}

// B7-003: use the public promotion API. x5 establishes a typed stack
// region. Additional parentheses route x0 through the general matcher.
static void test_frame_offset_grouping() {
  auto promote = [](const char* offset) {
    std::string text;
    std::vector<HexFrameInRec> recs;
    auto line = [&](const std::string& code, bool decl = false) {
      HexFrameInRec r{};
      r.code_off = text.size();
      r.code_len = code.size();
      r.indent = 1;
      r.flags = decl ? HEX_FRAME_IN_IS_DECL : 0;
      recs.push_back(r);
      text += code;
    };
    line("uint8_t __hex_stack_frame[4096] = {0};", true);
    line("uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));", true);
    line("sp = sp - 32;");
    line("*(uint32_t *)(uintptr_t)sp = 10;");
    line("*(uint32_t *)((uintptr_t)(sp) + 4) = 20;");
    line("x5 = *(uint32_t *)((uintptr_t)(sp) + (a << 2));");
    line(std::string("x0 = *(uint32_t *)(((sp)) + ") + offset + ");");
    line("sp = sp + 32;");
    line("return (int32_t)x0;");
    HexFrameRecEdit edits[16]{};
    HexFrameNewDecl decls[8]{};
    char buf[4096];
    uint32_t n = 0, count = 0, len = 0, at = 0, left = 0;
    HexFramePromoteArgs args{};
    args.text_buf = text.data();
    args.text_buf_len = text.size();
    args.recs = recs.data();
    args.rec_count = recs.size();
    args.body_indent = 1;
    args.out_edits = edits;
    args.out_edits_cap = 16;
    args.out_decls = decls;
    args.out_decls_cap = 8;
    args.out_str_buf = buf;
    args.out_str_cap = sizeof(buf);
    args.out_edit_count = &n;
    args.out_decl_count = &count;
    args.out_str_len = &len;
    args.out_sp_at = &at;
    args.out_sp_left = &left;
    args.opt_flags = HEX_FRAME_OPT_REEXECUTABLE;
    assert(hex_frame_promote(&args) > 0 && count && !left);
    std::string out;
    for (uint32_t i = 0; i < n; ++i) {
      if (edits[i].edit_flags & HEX_FRAME_EF_CODE)
        out += std::string(buf + edits[i].str_off, edits[i].str_len) + "\n";
    }
    assert(out.find("x5 = stack_buf[a];") != std::string::npos);
    return out;
  };
  for (auto offset : {"(8 * a - b)", "(a | b << 2)", "(a - b * 4)", "(8 * a / b)",
                      "a << 2", "(8 * a - b) + 4", "((a | b) << 2)"}) {
    const auto code = promote(offset);
    assert(code.find("x0 = *(uint32_t *)") != std::string::npos);
    assert(code.find(offset) != std::string::npos);
  }
  assert(promote("(8 * a)").find("x0 = stack_buf[a * 2];") != std::string::npos);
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
// The comparison pretty-printer may rewrite true integers, not the
// mantissa prefix of a C99 hexadecimal floating literal.
static void test_comparison_hex_float_radix() {
  using namespace hex_style;
  VolatileArena arena;
  StyleCtx ctx(arena, 0u, 10000u, 0u, 32u, 1);
  const SimplifyEnv env{nullptr, str_c("int"), true, nullptr};
  for (const auto* literal : {"0x1.25p+2f", "0X1.8P-2F", "0x1p+2", "0X1P-2",
                              "3.125f", "1.25e+2", "0x1.p+2", "0xabc.defp+13",
                              "0x.4p-2f", "0x2.0p0L"}) {
    const std::string clause = std::string("if (a1 < ") + literal + ") return 1;";
    const auto got = str(simplify_expr(ctx, str_c(clause.c_str()), env));
    assert(got.find(literal) != std::string::npos);
  }
  const auto integer = str(simplify_expr(ctx, str_c("if (a1 < 0x22) return 1;"), env));
  assert(integer.find("a1 < 34") != std::string::npos);
  HexExprToken tokens[8]{};
  for (const auto* literal : {"0x1.p+2", "0xabc.defp+13", "0x.4p-2f", "0X1P-2"}) {
    const Str x = str_c(literal);
    assert(hex_expr_tokenize(x.p, x.n, tokens, 8u) == 1);
    assert(tokens[0].kind == HEX_EXPR_TOK_FNUM && tokens[0].len == x.n);
  }
  const Str malformed = str_c("0x1.2p+");
  assert(hex_expr_tokenize(malformed.p, malformed.n, tokens, 8u) == HEX_EXPR_ERR_PARSE);
  assert(!ctx.oom);
}
// An unordered FP comparison cannot be inverted even when the qualifier
// appears on the pointer, or between the base-type words.
static void test_qualified_fp_predicates() {
  using namespace hex_style;
  VolatileArena arena;
  StyleCtx ctx(arena, 0u, 10000u, 0u, 32u, 1);
  const Str expr = str_c("return !(a1[1] > a1[0]);");
  for (auto type : {"volatile float *", "float * const", "long double *",
                    "const volatile double * restrict", "long const double *",
                    "double const * volatile", "float * __restrict__"}) {
    StrMap types{};
    assert(types.set(arena, str_c("a1"), str_c(type)));
    const SimplifyEnv env{&types, str_c("int"), false, nullptr};
    assert(str(simplify_expr(ctx, expr, env)).find("a1[1] > a1[0]") != std::string::npos);
  }
  for (auto other : {"int *", "floatish *", "struct float_like *",
                     "unsigned long", "long float"}) {
    assert(!is_fp_operand_type(str_c(other)));
  }
  for (auto fp_type : {"float[4]", "double[]", "float (*)[4]", "double (*)(int)", "float (*[2])(int)"}) {
    assert(is_fp_operand_type(str_c(fp_type)));
  }
  for (auto decl : {"double (*row)[4];", "float (*fp)(void);", "float (*fns[2])(int);"}) {
    std::vector<std::string> seen;
    assert(visit_fp_declarators(str_c(decl), [&](Str x) { seen.push_back(str(x)); return true; }));
    assert(seen.size() == 1u);
  }
  for (auto decl : {"double const * volatile a1, *const a2;",
                    "volatile long double *a1, *restrict a2;"}) {
    std::vector<std::string> seen;
    assert(visit_fp_declarators(str_c(decl), [&](Str x) { seen.push_back(str(x)); return true; }));
    assert((seen == std::vector<std::string>{"a1", "a2"}));
  }
  assert(!ctx.check_oom());
}

int main() {
  test_qualified_fp_predicates();
  test_message_send_depth();
  using hex_style::is_stack_buf_store_only;
  assert(!is_stack_buf_store_only(str_c("*(T *)&local_ptr->field = 99;")));
  assert(!is_stack_buf_store_only(str_c("*(T *)&my_global = 99;")));
  assert(!is_stack_buf_store_only(str_c("my_global_struct.field = 99;")));
  assert(!is_stack_buf_store_only(str_c("stack_buf[0]->field = 99;")));
  assert(is_stack_buf_store_only(str_c("stack_buf[10] = 99;")));
  assert(is_stack_buf_store_only(str_c("local_sp_1a = 99;")));
  assert(hex_type_arena_init() == HEX_OK);
  test_comparison_hex_float_radix();
  test_sizeof_dependencies();
  test_volatile_reads();
  ptrs();
  test_switch_case_values();
  test_frame_offset_grouping();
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
