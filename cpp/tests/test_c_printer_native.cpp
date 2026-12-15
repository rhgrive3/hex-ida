#include <cassert>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cstdlib>
#include <fstream>
#include <initializer_list>
#include <string>
#include <sys/wait.h>
#include <unistd.h>
#include <vector>

#include "../src/decompiler/ir/c_ast.hpp"
#include "../src/decompiler/ir/c_printer.hpp"

using namespace hex::decompiler::ir;

static bool contains(const char* haystack, const char* needle) {
  return haystack != nullptr && needle != nullptr && std::strstr(haystack, needle) != nullptr;
}

static uint32_t find_line_no(const char* text, const char* needle) {
  const char* hit = std::strstr(text, needle);
  if (!hit) return 0u;
  uint32_t line = 1u;
  for (const char* p = text; p < hit; ++p) {
    if (*p == '\n') ++line;
  }
  return line;
}

static bool linemap_has(const HexLineMapEntry* lm, uint32_t cnt, uint32_t line_no, uint64_t addr, uint32_t blk) {
  for (uint32_t i = 0u; i < cnt; ++i) {
    if (lm[i].line_no == line_no && lm[i].addr == addr && lm[i].block_id == blk) return true;
  }
  return false;
}

static bool check_c_syntax_cc(const char* cc, const char* code, const char* std_flag,
                              const char* extra_flags = "") {
  char cmd[512];
  std::snprintf(cmd, sizeof(cmd), "command -v %s >/dev/null 2>&1", cc);
  if (std::system(cmd) != 0) {
    std::fprintf(stderr, "C syntax check failed: required compiler %s unavailable\n", cc);
    return false;
  }
  std::snprintf(cmd, sizeof(cmd),
                "%s -fsyntax-only -x c %s -Werror=int-conversion -Werror=pointer-to-int-cast "
                "-Werror=implicit-function-declaration %s -",
                cc, std_flag, extra_flags ? extra_flags : "");
  std::FILE* pipe = popen(cmd, "w");
  if (!pipe) return false;
  const size_t n = std::strlen(code);
  const size_t written = std::fwrite(code, 1u, n, pipe);
  const int rc = pclose(pipe);
  return written == n && rc == 0;
}

static bool check_c_syntax_gnu11(const char* code, const char* extra_flags = "") {
  return check_c_syntax_cc("clang", code, "-std=gnu11", extra_flags) &&
         check_c_syntax_cc("gcc", code, "-std=gnu11", extra_flags);
}

static bool check_c_syntax_all_modes(const char* code) {
  return check_c_syntax_cc("clang", code, "-std=c11") &&
         check_c_syntax_cc("gcc", code, "-std=c11") &&
         check_c_syntax_cc("clang", code, "-std=c11", "-D_XOPEN_SOURCE -D_XOPEN_SOURCE_EXTENDED=1") &&
         check_c_syntax_cc("gcc", code, "-std=c11", "-D_XOPEN_SOURCE -D_XOPEN_SOURCE_EXTENDED=1") &&
         check_c_syntax_cc("clang", code, "-std=c11", "-D_XOPEN_SOURCE=500") &&
         check_c_syntax_cc("gcc", code, "-std=c11", "-D_XOPEN_SOURCE=500") &&
         check_c_syntax_cc("clang", code, "-std=c11", "-D_XOPEN_SOURCE=700") &&
         check_c_syntax_cc("gcc", code, "-std=c11", "-D_XOPEN_SOURCE=700") &&
         check_c_syntax_cc("clang", code, "-std=c11", "-D_DEFAULT_SOURCE") &&
         check_c_syntax_cc("gcc", code, "-std=c11", "-D_DEFAULT_SOURCE") &&
         check_c_syntax_cc("clang", code, "-std=gnu11") &&
         check_c_syntax_cc("gcc", code, "-std=gnu11") &&
         check_c_syntax_cc("clang", code, "-std=gnu11", "-D_GNU_SOURCE") &&
         check_c_syntax_cc("gcc", code, "-std=gnu11", "-D_GNU_SOURCE");
}

static void init_arena(uint8_t* storage, size_t cap, hex::Arena& arena) {
  std::memset(storage, 0, cap);
  arena.init_fixed(storage, cap);
}

static void test_minimal_parens_and_casts() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  CExpr* va = b.make_var("a", CType::i(32u));
  CExpr* vb = b.make_var("b", CType::i(32u));
  CExpr* vc = b.make_var("c", CType::i(32u));
  CExpr* vp = b.make_var("p", CType::ptr_to(CType::i(32u)));

  // 1. a + b * c (no parens needed)
  {
    CExpr* e = b.make_binary(CBIN_ADD, va, b.make_binary(CBIN_MUL, vb, vc));
    CPrintResult pr = print_c_expr(arena, e);
    assert(pr.ok && std::strcmp(pr.text, "a + b * c") == 0);
  }
  // 2. (a + b) * c (parens required on lhs)
  {
    CExpr* e = b.make_binary(CBIN_MUL, b.make_binary(CBIN_ADD, va, vb), vc);
    CPrintResult pr = print_c_expr(arena, e);
    assert(pr.ok && std::strcmp(pr.text, "(a + b) * c") == 0);
  }
  // 3. a - b - c vs a - (b - c)
  {
    CExpr* left_assoc = b.make_binary(CBIN_SUB, b.make_binary(CBIN_SUB, va, vb), vc);
    CPrintResult pr1 = print_c_expr(arena, left_assoc);
    assert(pr1.ok && std::strcmp(pr1.text, "a - b - c") == 0);

    CExpr* right_grp = b.make_binary(CBIN_SUB, va, b.make_binary(CBIN_SUB, vb, vc));
    CPrintResult pr2 = print_c_expr(arena, right_grp);
    assert(pr2.ok && std::strcmp(pr2.text, "a - (b - c)") == 0);
  }
  // 4. (a | b) & c (bitwise OR lower precedence than bitwise AND)
  {
    CExpr* e = b.make_binary(CBIN_BIT_AND, b.make_binary(CBIN_BIT_OR, va, vb), vc);
    CPrintResult pr = print_c_expr(arena, e);
    assert(pr.ok && std::strcmp(pr.text, "(a | b) & c") == 0);
  }
  // 5. *p + 1 vs *(p + 1)
  {
    CExpr* one = b.make_const_int(1ULL);
    CExpr* e1 = b.make_binary(CBIN_ADD, b.make_deref(vp), one);
    CPrintResult pr1 = print_c_expr(arena, e1);
    assert(pr1.ok && std::strcmp(pr1.text, "*p + 1") == 0);

    CExpr* e2 = b.make_deref(b.make_binary(CBIN_ADD, vp, one));
    CPrintResult pr2 = print_c_expr(arena, e2);
    assert(pr2.ok && std::strcmp(pr2.text, "*(p + 1)") == 0);
  }
  // 6. Field, index, addr_of, call, ternary
  {
    CExpr* idx = b.make_index(vp, b.make_binary(CBIN_ADD, va, b.make_const_int(1ULL)));
    assert(std::strcmp(print_c_expr(arena, idx).text, "p[a + 1]") == 0);

    CExpr* fld = b.make_field(vp, "next", true);
    assert(std::strcmp(print_c_expr(arena, fld).text, "p->next") == 0);

    CExpr* dfld = b.make_field(b.make_deref(vp), "val", true);
    assert(std::strcmp(print_c_expr(arena, dfld).text, "(*p)->val") == 0);

    CExpr* addr = b.make_addr_of(va);
    assert(std::strcmp(print_c_expr(arena, addr).text, "&a") == 0);

    CExpr* args[2] = {va, b.make_const_str("hi\n")};
    CExpr* call = b.make_call("log_msg", args, 2u, CType::void_t());
    assert(std::strcmp(print_c_expr(arena, call).text, "log_msg(a, \"hi\\n\")") == 0);

    CExpr* tern = b.make_ternary(b.make_compare(CCMP_GT, va, vb), va, vb);
    assert(std::strcmp(print_c_expr(arena, tern).text, "a > b ? a : b") == 0);
  }
  // 7. Minimal casts: redundant cast elided, type-changing cast preserved
  {
    CExpr* redundant = b.make_cast(CType::i(32u), va);
    CPrintResult pr1 = print_c_expr(arena, redundant);
    assert(pr1.ok && std::strcmp(pr1.text, "a") == 0);

    CExpr* necessary = b.make_cast(CType::u(64u), va);
    CPrintResult pr2 = print_c_expr(arena, necessary);
    assert(pr2.ok && std::strcmp(pr2.text, "(uint64_t)a") == 0);

    CExpr* dup_cast = b.make_cast(CType::u(64u), b.make_cast(CType::u(64u), va));
    CPrintResult pr3 = print_c_expr(arena, dup_cast);
    assert(pr3.ok && std::strcmp(pr3.text, "(uint64_t)a") == 0);
  }
  // 8. Constants: hex, negative INT64_MIN, float 1.5
  {
    CExpr* hx = b.make_const_int(0xDEADBEEFULL, CType::u(32u), false, true);
    assert(std::strcmp(print_c_expr(arena, hx).text, "0xDEADBEEF") == 0);

    CExpr* f15 = b.make_const_float_bits(0x3FF8000000000000ULL, false);  // 1.5
    assert(std::strcmp(print_c_expr(arena, f15).text, "1.5") == 0);
  }
}

static void test_decl_aggregation_indent_and_linemap() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  CDecl params[2] = {
      b.make_decl("arr", CType::ptr_to(CType::i(32u)), nullptr, {}, 0x10000ULL, 0u, true),
      b.make_decl("n", CType::i(32u), nullptr, {}, 0x10000ULL, 0u, true),
  };
  CDecl locals[2] = {
      b.make_decl("sum", CType::i(32u), b.make_const_int(0ULL), "accumulator", 0x10004ULL, 0u),
      b.make_decl("i", CType::i(32u), nullptr, {}, 0x10008ULL, 0u),
  };

  CExpr* varr = b.make_var("arr", CType::ptr_to(CType::i(32u)), 0x10020ULL, 2u);
  CExpr* vn = b.make_var("n", CType::i(32u), 0x10010ULL, 1u);
  CExpr* vsum = b.make_var("sum", CType::i(32u), 0x10020ULL, 2u);
  CExpr* vi = b.make_var("i", CType::i(32u), 0x10010ULL, 1u);

  CStmt* init_s = b.make_assign(vi, b.make_const_int(0ULL), CASSIGN_EQ, 0x1000CULL, 0u);
  CExpr* cond_e = b.make_compare(CCMP_LT, vi, vn, 0x10010ULL, 1u);
  CExpr* step_e = b.make_unary(CUN_PRE_INC, vi, CType::i(32u), 0x10028ULL, 2u);
  CStmt* body_add = b.make_assign(vsum, b.make_index(varr, vi, CType::i(32u), 0x10020ULL, 2u),
                                  CASSIGN_ADD, 0x10020ULL, 2u);
  CStmt* loop_body = b.make_block(&body_add, 1u, 0x10020ULL, 2u);
  CStmt* for_s = b.make_for(init_s, cond_e, step_e, loop_body, 0x10010ULL, 1u);
  CStmt* ret_s = b.make_return(vsum, 0x10030ULL, 3u);
  CStmt* top_stmts[2] = {for_s, ret_s};

  CFuncAst fn{};
  fn.name = "sum_array";
  fn.ret_type = CType::i(32u);
  fn.params = params;
  fn.param_count = 2u;
  fn.locals = locals;
  fn.local_count = 2u;
  fn.body = b.make_block(top_stmts, 2u, 0x10000ULL, 0u);
  fn.entry_addr = 0x10000ULL;
  fn.entry_block = 0u;

  CPrintResult pr = print_c_function(arena, fn);
  assert(pr.ok && !pr.truncated);
  assert(pr.text_len == std::strlen(pr.text));

  // Verify 2-space indent & aggregated declarations at top.
  const char* expected_prefix =
      "int32_t sum_array(int32_t* arr, int32_t n)\n"
      "{\n"
      "  int32_t sum = 0; // accumulator\n"
      "  int32_t i;\n"
      "\n"
      "  for (i = 0; i < n; ++i) {\n"
      "    sum += arr[i];\n"
      "  }\n"
      "  return sum;\n"
      "}\n";
  assert(std::strcmp(pr.text, expected_prefix) == 0);

  // Verify direct HexLineMapEntry[] accuracy (1-based line numbers match exact emitted lines).
  const uint32_t ln_hdr = find_line_no(pr.text, "int32_t sum_array");
  const uint32_t ln_sum = find_line_no(pr.text, "int32_t sum = 0;");
  const uint32_t ln_i = find_line_no(pr.text, "int32_t i;");
  const uint32_t ln_for = find_line_no(pr.text, "for (i = 0;");
  const uint32_t ln_add = find_line_no(pr.text, "sum += arr[i];");
  const uint32_t ln_ret = find_line_no(pr.text, "return sum;");

  assert(ln_hdr == 1u);
  assert(ln_sum == 3u);
  assert(ln_i == 4u);
  assert(ln_for == 6u);
  assert(ln_add == 7u);
  assert(ln_ret == 9u);

  assert(linemap_has(pr.linemap, pr.linemap_count, ln_hdr, 0x10000ULL, 0u));
  assert(linemap_has(pr.linemap, pr.linemap_count, ln_sum, 0x10004ULL, 0u));
  assert(linemap_has(pr.linemap, pr.linemap_count, ln_i, 0x10008ULL, 0u));
  assert(linemap_has(pr.linemap, pr.linemap_count, ln_for, 0x10010ULL, 1u));
  assert(linemap_has(pr.linemap, pr.linemap_count, ln_add, 0x10020ULL, 2u));
  assert(linemap_has(pr.linemap, pr.linemap_count, ln_ret, 0x10030ULL, 3u));
}

static void test_two_run_byte_determinism() {
  static uint8_t buf1[256 * 1024];
  static uint8_t buf2[256 * 1024];

  auto run_once = [](uint8_t* storage, size_t cap) -> CPrintResult {
    hex::Arena arena;
    init_arena(storage, cap, arena);
    CAstBuilder b(&arena);

    CDecl params[1] = {b.make_decl("x", CType::i(32u), nullptr, {}, 0x20000ULL, 0u, true)};
    CDecl locals[1] = {b.make_decl("y", CType::i(32u), nullptr, "tmp", 0x20004ULL, 0u)};
    CExpr* vx = b.make_var("x", CType::i(32u), 0x20008ULL, 0u);
    CExpr* vy = b.make_var("y", CType::i(32u), 0x20008ULL, 0u);

    CStmt* s1 = b.make_assign(vy, b.make_binary(CBIN_MUL, b.make_binary(CBIN_ADD, vx, b.make_const_int(3ULL)),
                                                b.make_const_int(2ULL)),
                              CASSIGN_EQ, 0x20008ULL, 0u);
    CStmt* s2 = b.make_comment("done", 0x2000CULL, 0u);
    CStmt* s3 = b.make_return(b.make_cast(CType::i(32u), vy), 0x20010ULL, 0u);
    CStmt* all[3] = {s1, s2, s3};

    CFuncAst fn{};
    fn.name = "det_fn";
    fn.ret_type = CType::i(32u);
    fn.params = params;
    fn.param_count = 1u;
    fn.locals = locals;
    fn.local_count = 1u;
    fn.body = b.make_block(all, 3u, 0x20000ULL, 0u);
    fn.entry_addr = 0x20000ULL;

    CPrintResult pr = print_c_function(arena, fn);
    assert(pr.ok);
    return pr;
  };

  CPrintResult r1 = run_once(buf1, sizeof(buf1));
  CPrintResult r2 = run_once(buf2, sizeof(buf2));
  assert(r1.text_len == r2.text_len);
  assert(std::memcmp(r1.text, r2.text, r1.text_len) == 0);
  assert(r1.linemap_count == r2.linemap_count);
  assert(r1.linemap_count > 0u);
  assert(std::memcmp(r1.linemap, r2.linemap, r1.linemap_count * sizeof(HexLineMapEntry)) == 0);
}

static void test_unk_extern_decls_sorted_by_address() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  CDecl params[1] = {b.make_decl("unk_2000", CType::ptr_to(CType::void_t()), nullptr, {}, 0x30000ULL, 0u, true)};
  CDecl locals[1] = {b.make_decl("p", CType::ptr_to(CType::void_t()),
                                 b.make_var("unk_10000", CType::ptr_to(CType::void_t())), {}, 0x30004ULL, 0u)};
  CExpr* vp = b.make_var("p", CType::ptr_to(CType::void_t()));
  CExpr* vparam = b.make_var("unk_2000", CType::ptr_to(CType::void_t()));
  // Address order (0xFF00 < 0x10000) differs from text order ("unk_10000" < "unk_FF00").
  CExpr* vff = b.make_var("unk_FF00", CType::ptr_to(CType::void_t()));
  CExpr* vff_again = b.make_var("unk_FF00", CType::ptr_to(CType::void_t()));
  CExpr* vg = b.make_var("g_40", CType::ptr_to(CType::void_t()));
  CExpr* vnohex = b.make_var("unk_zz", CType::ptr_to(CType::void_t()));
  CExpr* args[5] = {vff, vparam, vg, vnohex, vff_again};
  CStmt* s1 = b.make_expr_stmt(b.make_call("use", args, 5u, CType::void_t()), 0x30008ULL, 0u);
  CStmt* s2 = b.make_return(vp, 0x3000CULL, 0u);
  CStmt* all[2] = {s1, s2};

  CFuncAst fn{};
  fn.name = "uses_globals";
  fn.ret_type = CType::ptr_to(CType::void_t());
  fn.params = params;
  fn.param_count = 1u;
  fn.locals = locals;
  fn.local_count = 1u;
  fn.body = b.make_block(all, 2u, 0x30000ULL, 0u);
  fn.entry_addr = 0x30000ULL;

  CPrinterOptions opts;
  opts.emit_stdint_header = true;
  opts.emit_unk_extern_decls = true;
  CPrintResult pr = print_c_function(arena, fn, opts);
  assert(pr.ok && !pr.truncated);
  const char* expected_head =
      "#include <stdint.h>\n"
      "extern unsigned char unk_FF00[];\n"
      "extern unsigned char unk_10000[];\n"
      "extern void use();\n"
      "void* uses_globals(void* unk_2000)\n";
  assert(std::strncmp(pr.text, expected_head, std::strlen(expected_head)) == 0);
  assert(!contains(pr.text, "extern unsigned char unk_2000"));
  assert(!contains(pr.text, "extern unsigned char g_40"));
  assert(!contains(pr.text, "extern unsigned char unk_zz"));
  // The linemap counts the extern lines: the header maps to line 5.
  const uint32_t ln_hdr = find_line_no(pr.text, "void* uses_globals");
  assert(ln_hdr == 5u);
  assert(linemap_has(pr.linemap, pr.linemap_count, ln_hdr, 0x30000ULL, 0u));

  // Disabled by default: no global extern lines. Callees are still declared.
  CPrinterOptions plain;
  CPrintResult pr2 = print_c_function(arena, fn, plain);
  assert(pr2.ok && !contains(pr2.text, "extern unsigned char"));
  assert(contains(pr2.text, "extern void use();\n"));
}

static void test_truncation_and_exact_fit_boundaries() {
  static uint8_t ast_buf[256 * 1024];
  static uint8_t print_buf[256 * 1024];
  hex::Arena ast_arena;
  init_arena(ast_buf, sizeof(ast_buf), ast_arena);
  CAstBuilder b(&ast_arena);

  CDecl params[1] = {b.make_decl("x", CType::i(32u), nullptr, {}, 0x40000ULL, 0u, true)};
  CDecl locals[1] = {b.make_decl("res", CType::i(32u), nullptr, "accumulator boundary check", 0x40002ULL, 0u)};
  CExpr* vx = b.make_var("x", CType::i(32u), 0x40004ULL, 0u);
  CExpr* vres = b.make_var("res", CType::i(32u), 0x40004ULL, 0u);
  CExpr* sum = b.make_binary(CBIN_ADD, vx, b.make_const_int(123456789ULL), CType::i(32u), 0x40004ULL, 0u);
  CStmt* assign_s = b.make_assign(vres, sum, CASSIGN_EQ, 0x40004ULL, 0u);
  CStmt* ret_s = b.make_return(vres, 0x40008ULL, 0u);
  CStmt* stmts[2] = {assign_s, ret_s};
  CFuncAst fn{};
  fn.name = "boundary_fn_long_name";
  fn.ret_type = CType::i(32u);
  fn.params = params;
  fn.param_count = 1u;
  fn.locals = locals;
  fn.local_count = 1u;
  fn.body = b.make_block(stmts, 2u, 0x40000ULL, 0u);
  fn.entry_addr = 0x40000ULL;

  hex::Arena full_arena;
  init_arena(print_buf, sizeof(print_buf), full_arena);
  CPrintResult full = print_c_function(full_arena, fn);
  assert(full.ok && !full.truncated);
  assert(full.text_len > 64u);

  const uint32_t limits[] = {0u, 1u, 15u, 16u, 17u, 64u};
  for (uint32_t lim : limits) {
    hex::Arena pa;
    init_arena(print_buf, sizeof(print_buf), pa);
    CPrinterOptions opts{};
    opts.max_text_bytes = lim;
    CPrintResult pr = print_c_function(pa, fn, opts);
    assert(pr.ok);
    assert(pr.truncated);
    assert(pr.text != nullptr);
    assert(pr.text_len == lim);
    assert(std::strlen(pr.text) == lim);
    assert(pr.text[lim] == '\0');
    assert(std::memcmp(pr.text, full.text, lim) == 0);
  }

  // Empty output with max_text_bytes == 0 should succeed without truncation.
  {
    hex::Arena pa;
    init_arena(print_buf, sizeof(print_buf), pa);
    CPrinterOptions opts{};
    opts.max_text_bytes = 0u;
    CPrintResult pr = print_c_stmt(pa, nullptr, opts);
    assert(pr.ok && !pr.truncated);
    assert(pr.text != nullptr && pr.text_len == 0u && pr.text[0] == '\0');
  }

  // Exact-fit boundary: len == max_text_bytes at 16, 64, 4096.
  static char exact_buf[4096];
  std::memset(exact_buf, 'z', sizeof(exact_buf));
  const uint32_t exact_sizes[] = {16u, 64u, 4096u};
  for (uint32_t sz : exact_sizes) {
    CExpr expr{};
    expr.kind = CEXPR_VAR;
    expr.text = hex::StringView(exact_buf, sz);

    // Exact fit: no truncation, trailing NUL in-place.
    {
      hex::Arena pa;
      init_arena(print_buf, sizeof(print_buf), pa);
      CPrinterOptions opts{};
      opts.max_text_bytes = sz;
      opts.max_linemap_entries = 0u;
      CPrintResult pr = print_c_expr(pa, &expr, opts);
      assert(pr.ok && !pr.truncated);
      assert(pr.text != nullptr);
      assert(pr.text_len == sz);
      assert(std::strlen(pr.text) == sz);
      assert(pr.text[sz] == '\0');
      assert(std::memcmp(pr.text, exact_buf, sz) == 0);
    }
    // One byte short: truncated at sz - 1.
    {
      hex::Arena pa;
      init_arena(print_buf, sizeof(print_buf), pa);
      CPrinterOptions opts{};
      opts.max_text_bytes = sz - 1u;
      opts.max_linemap_entries = 0u;
      CPrintResult pr = print_c_expr(pa, &expr, opts);
      assert(pr.ok && pr.truncated);
      assert(pr.text_len == sz - 1u);
      assert(std::strlen(pr.text) == sz - 1u);
    }
    // One byte extra: fits without truncation.
    {
      hex::Arena pa;
      init_arena(print_buf, sizeof(print_buf), pa);
      CPrinterOptions opts{};
      opts.max_text_bytes = sz + 1u;
      opts.max_linemap_entries = 0u;
      CPrintResult pr = print_c_expr(pa, &expr, opts);
      assert(pr.ok && !pr.truncated);
      assert(pr.text_len == sz);
      assert(std::strlen(pr.text) == sz);
    }
  }
}

static void test_tight_arena_1mib_truncation_no_nul_realloc_oom() {
  // With 1 MiB max_text_bytes, capacity growth is clamped to (1 MiB + 1)
  // including NUL, so total arena usage is < 2.01 MiB (proving ZERO 2 MiB NUL
  // reallocation OOM in finish()).
  static uint8_t tight_buf[2150u * 1024u];
  static char huge_ident[1536u * 1024u];
  std::memset(huge_ident, 'a', sizeof(huge_ident));

  // 1) Truncated 1.5 MiB identifier in a 2.10 MiB arena.
  {
    CExpr expr{};
    expr.kind = CEXPR_VAR;
    expr.text = hex::StringView(huge_ident, sizeof(huge_ident));

    hex::Arena tight_arena;
    init_arena(tight_buf, sizeof(tight_buf), tight_arena);
    CPrinterOptions opts{};
    opts.max_text_bytes = 1024u * 1024u;
    opts.max_linemap_entries = 0u;

    CPrintResult pr = print_c_expr(tight_arena, &expr, opts);
    assert(pr.ok);
    assert(pr.truncated);
    assert(pr.text != nullptr);
    assert(pr.text_len == 1024u * 1024u);
    assert(pr.text[pr.text_len] == '\0');
    assert(std::strlen(pr.text) == pr.text_len);
  }

  // 2) Exact-fit 1 MiB identifier in the same 2.10 MiB arena.
  {
    CExpr expr{};
    expr.kind = CEXPR_VAR;
    expr.text = hex::StringView(huge_ident, 1024u * 1024u);

    hex::Arena tight_arena;
    init_arena(tight_buf, sizeof(tight_buf), tight_arena);
    CPrinterOptions opts{};
    opts.max_text_bytes = 1024u * 1024u;
    opts.max_linemap_entries = 0u;

    CPrintResult pr = print_c_expr(tight_arena, &expr, opts);
    assert(pr.ok);
    assert(!pr.truncated);
    assert(pr.text != nullptr);
    assert(pr.text_len == 1024u * 1024u);
    assert(pr.text[pr.text_len] == '\0');
    assert(std::strlen(pr.text) == pr.text_len);
  }

  // 3) Full CFuncAst emitting > 1 MiB across statements + linemap in tight 2.15 MiB arena.
  {
    static uint8_t ast_buf[4u * 1024u * 1024u];
    hex::Arena ast_arena;
    init_arena(ast_buf, sizeof(ast_buf), ast_arena);
    CAstBuilder b(&ast_arena);

    constexpr uint32_t kStmtCnt = 120000u;
    CStmt** stmts = ast_arena.alloc<CStmt*>(kStmtCnt);
    assert(stmts != nullptr);
    CExpr* vx = b.make_var("x", CType::i(32u), 0x50000ULL, 0u);
    CExpr* one = b.make_const_int(1ULL, CType::i(32u), true, false, 0x50000ULL, 0u);
    CStmt* assign_s = b.make_assign(vx, one, CASSIGN_ADD, 0x50000ULL, 0u);
    for (uint32_t i = 0u; i < kStmtCnt; ++i) {
      stmts[i] = assign_s;
    }
    CFuncAst fn{};
    fn.name = "big_fn";
    fn.ret_type = CType::void_t();
    fn.body = b.make_block(stmts, kStmtCnt, 0x50000ULL, 0u);
    fn.entry_addr = 0x50000ULL;

    static uint8_t tight_fn_buf[2260u * 1024u];
    hex::Arena tight_arena;
    init_arena(tight_fn_buf, sizeof(tight_fn_buf), tight_arena);
    CPrinterOptions opts{};
    opts.max_text_bytes = 1024u * 1024u;
    opts.max_linemap_entries = 4096u;
    CPrintResult pr = print_c_function(tight_arena, fn, opts);
    assert(pr.ok);
    assert(pr.truncated);
    assert(pr.text != nullptr);
    assert(pr.text_len == 1024u * 1024u);
    assert(pr.text[pr.text_len] == '\0');
  }
}

static void test_max_text_bytes_uint32_max_and_real_oom() {
  static char text_buf[4096];
  std::memset(text_buf, 'k', sizeof(text_buf));

  // 1) max_text_bytes == UINT32_MAX must not overflow size_t (max_total / cap).
  {
    static uint8_t buf[64 * 1024];
    hex::Arena arena;
    init_arena(buf, sizeof(buf), arena);
    CExpr expr{};
    expr.kind = CEXPR_VAR;
    expr.text = hex::StringView(text_buf, 128u);

    CPrinterOptions opts{};
    opts.max_text_bytes = UINT32_MAX;
    opts.max_linemap_entries = 0u;
    CPrintResult pr = print_c_expr(arena, &expr, opts);
    assert(pr.ok && !pr.truncated);
    assert(pr.text != nullptr && pr.text_len == 128u);
    assert(std::strlen(pr.text) == 128u);
    assert(std::memcmp(pr.text, text_buf, 128u) == 0);
  }

  // 2) Real arena exhaustion OOM with UINT32_MAX cap when output exceeds arena.
  {
    uint8_t small_buf[1024];
    hex::Arena small_arena;
    init_arena(small_buf, sizeof(small_buf), small_arena);
    CExpr expr{};
    expr.kind = CEXPR_VAR;
    expr.text = hex::StringView(text_buf, sizeof(text_buf));

    CPrinterOptions opts{};
    opts.max_text_bytes = UINT32_MAX;
    opts.max_linemap_entries = 0u;
    CPrintResult pr = print_c_expr(small_arena, &expr, opts);
    assert(!pr.ok);
  }

  // 3) Real arena exhaustion OOM when arena has 0 capacity even with max_text_bytes == 0.
  {
    hex::Arena null_arena;
    null_arena.init_fixed(nullptr, 0u);
    CPrinterOptions opts{};
    opts.max_text_bytes = 0u;
    CPrintResult pr = print_c_stmt(null_arena, nullptr, opts);
    assert(!pr.ok);
  }

  // 4) Real arena exhaustion OOM when initial 256-byte capacity cannot be allocated.
  {
    uint8_t tiny[32];
    hex::Arena tiny_arena;
    init_arena(tiny, sizeof(tiny), tiny_arena);
    CExpr expr{};
    expr.kind = CEXPR_VAR;
    expr.text = hex::StringView("hello_world");
    CPrinterOptions opts{};
    opts.max_text_bytes = 1024u;
    CPrintResult pr = print_c_expr(tiny_arena, &expr, opts);
    assert(!pr.ok);
  }
}

static void test_headers_math_stdbool_g_externs_and_trailing_label() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  CDecl locals[1] = {b.make_decl("flag", CType::bool_t(), nullptr, {}, 0x50000ULL, 0u)};
  CExpr* arg = b.make_var("x", CType::f(64u), 0x50004ULL, 0u);
  CExpr* call_args[1] = {arg};
  CExpr* sqrt_call = b.make_call("sqrt", call_args, 1u, CType::f(64u), 0x50004ULL, 0u);
  CExpr* gvar = b.make_var("g_40", CType::ptr_to(CType::void_t()), 0x50008ULL, 0u);
  CStmt* stmts[4] = {
      b.make_assign(b.make_var("flag", CType::bool_t()), b.make_const_int(1ULL, CType::bool_t(), false), CASSIGN_EQ, 0x50004ULL, 0u),
      b.make_expr_stmt(sqrt_call, 0x50004ULL, 0u),
      b.make_expr_stmt(gvar, 0x50008ULL, 0u),
      b.make_label("L_end", 0x5000CULL, 0u),
  };
  CDecl params[1] = {b.make_decl("x", CType::f(64u), nullptr, {}, 0x50000ULL, 0u, true)};
  CFuncAst fn{};
  fn.name = "test_fn";
  fn.ret_type = CType::void_t();
  fn.params = params;
  fn.param_count = 1u;
  fn.locals = locals;
  fn.local_count = 1u;
  fn.body = b.make_block(stmts, 4u, 0x50000ULL, 0u);
  fn.entry_addr = 0x50000ULL;
  fn.arm64_math_header = true;

  CPrinterOptions opts{};
  opts.emit_stdint_header = true;
  opts.emit_g_extern_decls = true;
  CPrintResult pr = print_c_function(arena, fn, opts);
  assert(pr.ok && !pr.truncated);
  assert(contains(pr.text, "#include <stdint.h>\n"));
  assert(contains(pr.text, "#include <stdbool.h>\n"));
  assert(contains(pr.text, "#include <math.h>\n"));
  assert(contains(pr.text, "extern unsigned char g_40[];\n"));
  assert(contains(pr.text, "L_end: ;\n"));
}

void test_index_and_field_preserve_pointer_casts() {
  uint8_t mem[65536];
  hex::Arena arena;
  init_arena(mem, sizeof(mem), arena);
  CAstBuilder b(&arena);

  // 1) Integer (uint64_t) base cast to (float *) for CEXPR_INDEX must NOT be stripped.
  CExpr* u64_slot = b.make_var(hex::StringView("stack_slot"), CType::u(64u), 0x1000ULL, 0u);
  CExpr* cast_f32_ptr = b.make_cast(CType::ptr_to(CType::f(32u)), u64_slot, 0x1000ULL, 0u);
  CExpr* idx = b.make_var(hex::StringView("i"), CType::i(32u), 0x1000ULL, 0u);
  CExpr* idx_expr = b.make_index(cast_f32_ptr, idx, CType::f(32u), 0x1000ULL, 0u);

  CPrinterOptions opts{};
  opts.elide_redundant_casts = true;
  opts.minimal_parens = true;
  CPrintResult pr1 = print_c_expr(arena, idx_expr, opts);
  assert(pr1.ok);
  assert(std::strcmp(pr1.text, "((float*)stack_slot)[i]") == 0);

  // 2) void * base cast to (uint32_t *) for CEXPR_INDEX must NOT be stripped.
  CExpr* void_ptr = b.make_var(hex::StringView("vp"), CType::ptr_to(CType::void_t()), 0x1004ULL, 0u);
  CExpr* cast_u32_ptr = b.make_cast(CType::ptr_to(CType::u(32u)), void_ptr, 0x1004ULL, 0u);
  CExpr* idx_expr2 = b.make_index(cast_u32_ptr, idx, CType::u(32u), 0x1004ULL, 0u);
  CPrintResult pr2 = print_c_expr(arena, idx_expr2, opts);
  assert(pr2.ok);
  assert(std::strcmp(pr2.text, "((uint32_t*)vp)[i]") == 0);

  // 3) Truly redundant cast on an already-typed (float *) base IS still elided.
  CExpr* f32_ptr = b.make_var(hex::StringView("fp"), CType::ptr_to(CType::f(32u)), 0x1008ULL, 0u);
  CExpr* redundant_cast = b.make_cast(CType::ptr_to(CType::f(32u)), f32_ptr, 0x1008ULL, 0u);
  CExpr* idx_expr3 = b.make_index(redundant_cast, idx, CType::f(32u), 0x1008ULL, 0u);
  CPrintResult pr3 = print_c_expr(arena, idx_expr3, opts);
  assert(pr3.ok);
  assert(std::strcmp(pr3.text, "fp[i]") == 0);

  // 4) Integer (uint64_t) base cast to (MyStruct *) for CEXPR_FIELD must NOT be stripped.
  CExpr* cast_st = b.make_cast(CType::struct_t(hex::StringView("MyStruct"), 1u), u64_slot, 0x100CULL, 0u);
  CExpr* fld_expr = b.make_field(cast_st, hex::StringView("field_0"), true, CType::u(32u), 0x100CULL, 0u);
  CPrintResult pr4 = print_c_expr(arena, fld_expr, opts);
  assert(pr4.ok);
  assert(std::strcmp(pr4.text, "((struct MyStruct*)stack_slot)->field_0") == 0);
}


static void test_call_extern_chained_cast_and_global_local_filters() {
  static uint8_t buf[64 * 1024];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  CAstBuilder b(&arena);

  const CType fn_ty = b.make_func_ptr_type(CType::u(64u), nullptr, 0u);
  const CType vp_ty = CType::ptr_to(CType::void_t());

  // 1) Chained cast ((uint64_t (*)(void))(void*)sub_1234)() -> emits extern uint64_t sub_1234();
  CExpr* sub1234 = b.make_var(hex::StringView("sub_1234"), CType::u(64u), 0x1000ULL, 0u);
  CExpr* c1 = b.make_cast(vp_ty, sub1234, 0x1000ULL, 0u);
  CExpr* c2 = b.make_cast(fn_ty, c1, 0x1000ULL, 0u);
  c2->flags |= kCExprFlagKeepCast;
  CExpr* call1 = b.make_indirect_call(c2, nullptr, 0u, CType::u(64u), 0x1000ULL, 0u);

  // 2) g_1000 and unk_2000 inside casted calls must NOT emit extern uint64_t g_1000()/unk_2000();
  CExpr* g1000 = b.make_var(hex::StringView("g_1000"), CType::u(64u), 0x1004ULL, 0u);
  CExpr* cg = b.make_cast(fn_ty, g1000, 0x1004ULL, 0u);
  cg->flags |= kCExprFlagKeepCast;
  CExpr* call_g = b.make_indirect_call(cg, nullptr, 0u, CType::u(64u), 0x1004ULL, 0u);

  CExpr* unk2000 = b.make_var(hex::StringView("unk_2000"), CType::u(64u), 0x1008ULL, 0u);
  CExpr* cu = b.make_cast(fn_ty, unk2000, 0x1008ULL, 0u);
  cu->flags |= kCExprFlagKeepCast;
  CExpr* call_u = b.make_indirect_call(cu, nullptr, 0u, CType::u(64u), 0x1008ULL, 0u);

  // 3) Shadowed local variable sub_5678 must NOT emit extern uint64_t sub_5678();
  CExpr* sub5678 = b.make_var(hex::StringView("sub_5678"), CType::u(64u), 0x100CULL, 0u);
  CExpr* cs = b.make_cast(fn_ty, sub5678, 0x100CULL, 0u);
  cs->flags |= kCExprFlagKeepCast;
  CExpr* call_s = b.make_indirect_call(cs, nullptr, 0u, CType::u(64u), 0x100CULL, 0u);

  CStmt* stmts[4] = {
      b.make_expr_stmt(call1, 0x1000ULL, 0u),
      b.make_expr_stmt(call_g, 0x1004ULL, 0u),
      b.make_expr_stmt(call_u, 0x1008ULL, 0u),
      b.make_expr_stmt(call_s, 0x100CULL, 0u),
  };
  CDecl locals[1] = {b.make_decl(hex::StringView("sub_5678"), CType::u(64u), nullptr, {}, 0x1000ULL, 0u, false)};
  CFuncAst fn{};
  fn.name = hex::StringView("test_fn");
  fn.ret_type = CType::void_t();
  fn.locals = locals;
  fn.local_count = 1u;
  fn.body = b.make_block(stmts, 4u, 0x1000ULL, 0u);

  CPrinterOptions opts{};
  opts.emit_function_header = true;
  opts.emit_unk_extern_decls = true;
  CPrintResult pr = print_c_function(arena, fn, opts);
  assert(pr.ok && pr.text != nullptr);
  assert(std::strstr(pr.text, "extern uint64_t sub_1234();") != nullptr);
  assert(std::strstr(pr.text, "extern uint64_t g_1000();") == nullptr);
  assert(std::strstr(pr.text, "extern uint64_t unk_2000();") == nullptr);
  assert(std::strstr(pr.text, "extern uint64_t sub_5678();") == nullptr);
}



static void test_call_extern_uses_printed_statement_depth() {
  for (const uint32_t depth : {47u, 48u, 63u, 80u}) {
    static uint8_t buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(buf, sizeof(buf));
    CAstBuilder b(&arena);
    constexpr uint64_t kCallAddr = 0x60010ULL;
    constexpr uint32_t kCallBlock = 3u;
    const CType fn_ty = b.make_func_ptr_type(CType::u(64u), nullptr, 0u);
    CExpr* symbol = b.make_var("sub_6000", CType::u(64u), kCallAddr, kCallBlock);
    CExpr* cast = b.make_cast(fn_ty, symbol, kCallAddr, kCallBlock);
    cast->flags |= kCExprFlagKeepCast;
    CExpr* call = b.make_indirect_call(cast, nullptr, 0u, CType::u(64u), kCallAddr, kCallBlock);
    CStmt* stmt = b.make_expr_stmt(call, kCallAddr, kCallBlock);
    CExpr* cond = b.make_const_int(1);
    for (uint32_t j = 0u; j < depth; ++j) {
      stmt = b.make_while(cond, b.make_block(&stmt, 1u));
      assert(stmt);
    }
    CFuncAst fn{};
    fn.name = "deep_call";
    fn.ret_type = CType::void_t();
    fn.body = b.make_block(&stmt, 1u, 0x60000ULL, 0u);
    CPrinterOptions opts{};
    opts.emit_function_header = true;
    opts.emit_stdint_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.truncated);
    const char* symbol_decl = "extern uint64_t sub_6000();";
    const char* decl = std::strstr(pr.text, symbol_decl);
    assert(decl && !std::strstr(decl + std::strlen(symbol_decl), symbol_decl));
    assert(!contains(pr.text, "depth limit"));
    const uint32_t source_line = find_line_no(pr.text, "sub_6000)(");
    assert(source_line && linemap_has(pr.linemap, pr.linemap_count, source_line, kCallAddr, kCallBlock));
    const uint32_t decl_line = find_line_no(pr.text, symbol_decl);
    assert(decl_line && !linemap_has(pr.linemap, pr.linemap_count, decl_line, kCallAddr, kCallBlock));
    opts.emit_function_header = false;
    const auto snippet = print_c_function(arena, fn, opts);
    assert(snippet.ok && contains(snippet.text, "sub_6000)(") && !contains(snippet.text, symbol_decl));
  }
}

static void test_for_header_externs() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  CAstBuilder b(&arena);
  const CType fn_ty = b.make_func_ptr_type(CType::u(64u), nullptr, 0u);
  const auto call = [&](const char* name) {
    CExpr* symbol = b.make_var(hex::StringView(name), CType::u(64u));
    CExpr* cast = b.make_cast(fn_ty, symbol);
    cast->flags |= kCExprFlagKeepCast;
    return b.make_indirect_call(cast, nullptr, 0u, CType::u(64u));
  };
  CStmt* loop = b.make_for(b.make_expr_stmt(call("sub_7000")),
                          call("sub_7004"), call("sub_7008"),
                          b.make_block(nullptr, 0u));
  CFuncAst fn{};
  fn.name = "for_header";
  fn.ret_type = CType::void_t();
  fn.body = b.make_block(&loop, 1u);
  CPrinterOptions opts{};
  opts.emit_function_header = true;
  opts.emit_stdint_header = true;
  const auto printed = print_c_function(arena, fn, opts);
  assert(printed.ok && !printed.truncated);
  assert(contains(printed.text, "extern uint64_t sub_7000();"));
  assert(contains(printed.text, "extern uint64_t sub_7004();"));
  assert(contains(printed.text, "extern uint64_t sub_7008();"));
}

// A direct callee is declared from its sites so it never gets C's implicit
// `int` return; values are converted only where the conversion is exact.
static void test_direct_call_extern_decls_and_x0_casts() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  const CType vp = CType::ptr_to(CType::void_t());
  const CType u32p = CType::ptr_to(CType::u(32u));
  const CType vec = CType::custom(hex::StringView("hex_vec128_t", 12u), 128u);
  auto var = [&](const char* n, CType t) { return b.make_var(hex::StringView(n), t); };
  auto call = [&](const char* n, CType ret, CExpr* arg = nullptr) {
    CExpr* args[1] = {arg};
    return b.make_call(hex::StringView(n), arg ? args : nullptr, arg ? 1u : 0u, ret);
  };

  CDecl params[1] = {b.make_decl("a1", vp, nullptr, {}, 0x4000ULL, 0u, true)};
  CDecl locals[6] = {
      b.make_decl("p", vp), b.make_decl("q", u32p), b.make_decl("n", CType::u(64u)),
      b.make_decl("f", CType::f(32u)), b.make_decl("v", vec), b.make_decl("s", CType::i(32u)),
  };
  CStmt* stmts[] = {
      // sub_A: X0 sites that disagree -> one uint64_t declaration, converted per site.
      b.make_assign(var("p", vp), call("sub_A", CType::u(64u), b.make_const_int(1u, CType::i(32u)))),
      b.make_assign(var("q", u32p), call("sub_A", u32p, b.make_const_int(2u, CType::i(32u)))),
      // PR #10016, corpus 2422 and 2515. A discarded X0 needs no
      // conversion. The nested pointer argument still needs its cast.
      b.make_expr_stmt(call("sub_A", u32p, call("sub_A", u32p, b.make_const_int(3u, CType::i(32u))))),
      // sub_F: one FP site -> declared float.
      b.make_assign(var("f", CType::f(32u)), call("sub_F", CType::f(32u))),
      b.make_expr_stmt(call("use_only", CType::void_t())),
      b.make_expr_stmt(call("__builtin_trap", CType::void_t())),
      // Register copies between pointer and X0 integer types.
      b.make_assign(var("p", vp), var("n", CType::u(64u))),
      b.make_assign(var("n", CType::u(64u)), var("q", u32p)),
      b.make_assign(var("p", vp), b.make_const_int(1u, CType::i(32u))),
      // A self call is checked against the definition.
      b.make_expr_stmt(call("self_fn", CType::void_t(), var("n", CType::u(64u)))),
      b.make_return(nullptr),
  };
  CFuncAst fn{};
  fn.name = "self_fn";
  fn.ret_type = CType::void_t();
  fn.params = params;
  fn.param_count = 1u;
  fn.locals = locals;
  fn.local_count = 6u;
  fn.body = b.make_block(stmts, static_cast<uint32_t>(sizeof(stmts) / sizeof(stmts[0])), 0x4000ULL, 0u);

  CPrinterOptions opts;
  opts.emit_stdint_header = true;
  opts.indent_spaces = 4u;
  CPrintResult pr = print_c_function(arena, fn, opts);
  assert(pr.ok && !pr.truncated);
  const char* t = pr.text;
  // Declarations precede the definition.
  const char* def = std::strstr(t, "void self_fn(void* a1)\n");
  assert(def != nullptr);
  auto declared = [&](const char* name) {
    const char* hit = std::strstr(t, name);
    return hit != nullptr && hit < def;
  };
  assert(contains(t, "extern uint64_t sub_A();\n") && declared("sub_A"));
  assert(contains(t, "extern float sub_F();\n"));
  assert(contains(t, "extern void use_only();\n"));
  assert(!declared("__builtin_trap"));
  assert(!declared("self_fn"));
  assert(contains(t, "p = (void*)sub_A(1);"));
  assert(contains(t, "q = ((uint32_t*)sub_A(2));"));
  assert(contains(t, "\n    sub_A(((uint32_t*)sub_A(3)));"));
  assert(contains(t, "f = sub_F();"));
  assert(contains(t, "p = (void*)n;"));
  assert(contains(t, "n = (uint64_t)q;"));
  assert(contains(t, "p = (void*)1;"));
  assert(contains(t, "self_fn((void*)n);"));
  // A signed narrower source has no known extension:
  // default display mode preserves output without guessing a cast;
  // strict_int_to_ptr fails closed instead of emitting invalid uncast C.
  CStmt* signed_narrow[] = {b.make_assign(var("p", vp), var("s", CType::i(32u)))};
  fn.body = b.make_block(signed_narrow, 1u);
  const auto signed_narrow_display = print_c_function(arena, fn, opts);
  assert(signed_narrow_display.ok && !signed_narrow_display.truncated);
  assert(contains(signed_narrow_display.text, "p = s;"));
  assert(!contains(signed_narrow_display.text, "p = (void*)s;"));
  CPrinterOptions strict_opts = opts;
  strict_opts.strict_int_to_ptr = true;
  const auto signed_narrow_rejected = print_c_function(arena, fn, strict_opts);
  assert(!signed_narrow_rejected.ok && signed_narrow_rejected.declaration_conflict);
  CStmt* conflict[] = {
      b.make_assign(var("n", CType::u(64u)), call("sub_V", CType::u(64u))),
      b.make_assign(var("f", CType::f(32u)), call("sub_V", CType::f(32u))),
  };
  fn.body = b.make_block(conflict, 2u);
  const auto rejected = print_c_function(arena, fn, opts);
  assert(!rejected.ok && rejected.declaration_conflict);
  CStmt* vector_only[] = {b.make_assign(var("v", vec), call("sub_Q", vec))};
  fn.body = b.make_block(vector_only, 1u);
  const auto vector_rejected = print_c_function(arena, fn, opts);
  assert(!vector_rejected.ok && vector_rejected.declaration_conflict);
  // bool* is a full-width pointer, unlike a scalar bool return.
  const auto bp = CType::ptr_to(CType::bool_t());
  CStmt* pointer_join[] = {
      b.make_expr_stmt(call("sub_bp", CType::u(64u))),
      b.make_expr_stmt(call("sub_bp", bp)),
      b.make_return(nullptr),
  };
  fn.body = b.make_block(pointer_join, 3u);
  const auto pointer_ok = print_c_function(arena, fn, opts);
  assert(pointer_ok.ok && contains(pointer_ok.text, "extern uint64_t sub_bp();"));
  CStmt* reversed[] = {pointer_join[1], pointer_join[0], pointer_join[2]};
  fn.body = b.make_block(reversed, 3u);
  const auto reverse_ok = print_c_function(arena, fn, opts);
  assert(reverse_ok.ok && contains(reverse_ok.text, "extern uint64_t sub_bp();"));
  CStmt* already_wide[] = {pointer_join[0],
      b.make_expr_stmt(call("sub_bp", CType::u(32u))), pointer_join[1], pointer_join[2]};
  fn.body = b.make_block(already_wide, 4u);
  const auto wide_ok = print_c_function(arena, fn, opts);
  assert(wide_ok.ok && contains(wide_ok.text, "extern uint64_t sub_bp();"));
}

static void test_non_c11_main_signature_renamed_and_valid_main_preserved() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  // 1. Positive: non-C11 main with 5 uint64_t params (plus recursive self-call) -> _main with all 5 params intact.
  {
    CDecl params[5] = {
        b.make_decl(hex::StringView("a1"), CType::u(64u), nullptr, {}, 0ULL, 0u, false),
        b.make_decl(hex::StringView("a2"), CType::u(64u), nullptr, {}, 0ULL, 0u, false),
        b.make_decl(hex::StringView("a3"), CType::u(64u), nullptr, {}, 0ULL, 0u, false),
        b.make_decl(hex::StringView("in_x29"), CType::u(64u), nullptr, {}, 0ULL, 0u, false),
        b.make_decl(hex::StringView("in_x30"), CType::u(64u), nullptr, {}, 0ULL, 0u, false),
    };
    CExpr* call_args[5] = {
        b.make_var("a1", CType::u(64u)),
        b.make_var("a2", CType::u(64u)),
        b.make_var("a3", CType::u(64u)),
        b.make_var("in_x29", CType::u(64u)),
        b.make_var("in_x30", CType::u(64u)),
    };
    CExpr* self_call = b.make_call(hex::StringView("main"), call_args, 5u, CType::u(32u));
    CStmt* ret_stmt = b.make_return(self_call);
    CStmt* stmts[1] = {ret_stmt};
    CFuncAst fn{};
    fn.name = hex::StringView("main");
    fn.ret_type = CType::u(32u);
    fn.params = params;
    fn.param_count = 5u;
    fn.body = b.make_block(stmts, 1u);

    CPrinterOptions opts{};
    opts.emit_function_header = true;
    opts.emit_unk_extern_decls = true;
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && pr.text != nullptr);
    assert(contains(pr.text, "uint32_t _main(uint64_t a1, uint64_t a2, uint64_t a3, uint64_t in_x29, uint64_t in_x30)"));
    assert(contains(pr.text, "return _main(a1, a2, a3, in_x29, in_x30);"));
    assert(!contains(pr.text, "uint32_t main("));
    assert(!contains(pr.text, "extern uint64_t _main();"));
  }

  // 2. Positive: collision on _main falls back to fn_main.
  {
    CDecl params[1] = {b.make_decl(hex::StringView("_main"), CType::u(64u), nullptr, {}, 0ULL, 0u, false)};
    CStmt* stmts[1] = {b.make_return(b.make_const_int(0ULL))};
    CFuncAst fn{};
    fn.name = hex::StringView("main");
    fn.ret_type = CType::i(32u);
    fn.params = params;
    fn.param_count = 1u;
    fn.body = b.make_block(stmts, 1u);
    CPrinterOptions opts{};
    opts.emit_function_header = true;
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && pr.text != nullptr);
    assert(contains(pr.text, "int32_t fn_main(uint64_t _main)"));
  }

  // 3. Negative: valid C11 int main(void) and int main(int argc, char **argv) stay main.
  {
    CStmt* stmts[1] = {b.make_return(b.make_const_int(0ULL))};
    CFuncAst fn{};
    fn.name = hex::StringView("main");
    fn.ret_type = CType::i(32u);
    fn.body = b.make_block(stmts, 1u);
    CPrinterOptions opts{};
    opts.emit_function_header = true;
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && pr.text != nullptr);
    assert(contains(pr.text, "int32_t main(void)"));
  }
  {
    CDecl params[2] = {
        b.make_decl(hex::StringView("argc"), CType::custom("int", 32u), nullptr, {}, 0ULL, 0u, false),
        b.make_decl(hex::StringView("argv"), CType::custom("char", 8u, 2u), nullptr, {}, 0ULL, 0u, false),
    };
    CStmt* stmts[1] = {b.make_return(b.make_const_int(0ULL))};
    CFuncAst fn{};
    fn.name = hex::StringView("main");
    fn.ret_type = CType::custom("int", 32u);
    fn.params = params;
    fn.param_count = 2u;
    fn.body = b.make_block(stmts, 1u);
    CPrinterOptions opts{};
    opts.emit_function_header = true;
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && pr.text != nullptr);
    assert(contains(pr.text, "int main(int argc, char** argv)"));
  }
}

static void test_call_extern_math_header_cast_priority_and_custom_ptr() {
  static uint8_t buf[512 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  // 1. Standard <math.h> function (e.g. sinf) must not be redeclared when
  // <math.h> is emitted, avoiding C11 prototype incompatibility.
  {
    CDecl params[1] = {b.make_decl("x", CType::f(32u))};
    CExpr* args[1] = {b.make_var("x", CType::f(32u))};
    CExpr* call_sinf = b.make_call("sinf", args, 1u, CType::f(32u));
    CExpr* sqrt_args[1] = {call_sinf};
    CExpr* call_sqrtf = b.make_call("sqrtf", sqrt_args, 1u, CType::f(32u));
    CStmt* stmts[1] = {b.make_return(call_sqrtf)};
    CFuncAst fn{};
    fn.name = "use_sinf_with_math";
    fn.ret_type = CType::f(32u);
    fn.params = params;
    fn.param_count = 1u;
    fn.body = b.make_block(stmts, 1u);
    fn.arm64_math_header = true;

    CPrinterOptions opts{};
    opts.emit_function_header = true;
    opts.emit_stdint_header = true;
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.truncated);
    assert(contains(pr.text, "#include <math.h>\n"));
    assert(!contains(pr.text, "extern float sinf();"));
    assert(!contains(pr.text, "extern float sqrtf();"));
    assert(contains(pr.text, "return sqrtf(sinf(x));"));

    // Without <math.h>, sinf is not reserved and gets its direct declaration.
    fn.arm64_math_header = false;
    CPrintResult pr_nomath = print_c_function(arena, fn, opts);
    assert(pr_nomath.ok && !pr_nomath.truncated);
    assert(!contains(pr_nomath.text, "#include <math.h>\n"));
    assert(contains(pr_nomath.text, "extern float sinf();\n"));
    const CType dp = CType::f(64u);
    auto fp = b.make_func_ptr_type(CType::i(32u), &dp, 1u);
    for (const char* macro : {"isnan", "isfinite"}) {
      CExpr* callee = b.make_cast(fp, b.make_var(macro, CType::u(64u)));
      CExpr* margs[] = {b.make_const_int(0u, CType::u(32u))};
      CStmt* body[] = {b.make_return(b.make_indirect_call(callee, margs, 1u, CType::i(32u)))};
      fn.ret_type = CType::i(32u);
      fn.arm64_math_header = true;
      fn.body = b.make_block(body, 1u);
      const auto invalid = print_c_function(arena, fn, opts);
      assert(!invalid.ok && invalid.declaration_conflict);
    }
  }

  // 2. More than CallExternSet::kCap (256) distinct direct callees must not
  // evict a subsequent cast-call target's extern declaration.
  {
    static char names[260][20];
    CStmt* stmts[262];
    uint32_t ns = 0u;
    for (uint32_t i = 0u; i < 260u; ++i) {
      std::snprintf(names[i], sizeof(names[i]), "sub_d_%u", i);
      stmts[ns++] = b.make_expr_stmt(b.make_call(hex::StringView(names[i]), nullptr, 0u, CType::u(64u)));
    }
    CFuncSig* sig = arena.alloc<CFuncSig>(1u);
    assert(sig != nullptr);
    CType fp = CType::f(32u);
    sig->ret_type = CType::void_t();
    sig->param_types = &fp;
    sig->param_count = 1u;
    CType fptr{};
    fptr.kind = CTYPE_FUNC_PTR;
    fptr.ptr_depth = 0u;
    fptr.func_sig = sig;
    CExpr* cast_target = b.make_cast(fptr, b.make_var("sub_cast_tail", CType::u(64u)));
    CExpr* cargs[1] = {b.make_var("a1", CType::f(32u))};
    stmts[ns++] = b.make_expr_stmt(b.make_indirect_call(cast_target, cargs, 1u, CType::void_t()));
    stmts[ns++] = b.make_return(nullptr);

    CDecl params[1] = {b.make_decl("a1", CType::f(32u))};
    CFuncAst fn{};
    fn.name = "many_direct_then_cast";
    fn.ret_type = CType::void_t();
    fn.params = params;
    fn.param_count = 1u;
    fn.body = b.make_block(stmts, ns);

    CPrinterOptions opts{};
    opts.emit_function_header = true;
    opts.emit_stdint_header = true;
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
    // Exactly 255 direct names + one cast name fits the bounded table.
    stmts[255] = stmts[260];
    stmts[256] = stmts[261];
    fn.body = b.make_block(stmts, 257u);
    const auto fits = print_c_function(arena, fn, opts);
    assert(fits.ok && !fits.truncated);
    assert(contains(fits.text, "extern uint64_t sub_cast_tail();\n"));
    assert(contains(fits.text, "extern uint64_t sub_d_254();\n"));
  }

  // 3. Data pointers to custom/struct types are valid X0-castable return types.
  {
    const CType custom_ptr = CType::custom("MyStruct", 0u, 1u);
    const CType struct_ptr = CType::struct_t("Foo", 1u);
    CDecl locals[3] = {
        b.make_decl("s", custom_ptr),
        b.make_decl("f", struct_ptr),
        b.make_decl("n", CType::u(64u)),
    };
    CStmt* stmts[5] = {
        b.make_assign(b.make_var("s", custom_ptr), b.make_call("sub_custom_only", nullptr, 0u, custom_ptr)),
        b.make_assign(b.make_var("f", struct_ptr), b.make_call("sub_struct_only", nullptr, 0u, struct_ptr)),
        b.make_assign(b.make_var("s", custom_ptr), b.make_call("sub_custom_mix", nullptr, 0u, custom_ptr)),
        b.make_assign(b.make_var("n", CType::u(64u)), b.make_call("sub_custom_mix", nullptr, 0u, CType::u(64u))),
        b.make_return(nullptr),
    };
    CFuncAst fn{};
    fn.name = "use_custom_ptr_ret";
    fn.ret_type = CType::void_t();
    fn.locals = locals;
    fn.local_count = 3u;
    fn.body = b.make_block(stmts, 5u);

    CPrinterOptions opts{};
    opts.emit_function_header = true;
    opts.emit_stdint_header = true;
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.truncated);
    assert(contains(pr.text, "extern MyStruct* sub_custom_only();\n"));
    assert(contains(pr.text, "extern struct Foo* sub_struct_only();\n"));
    assert(contains(pr.text, "extern uint64_t sub_custom_mix();\n"));
    assert(contains(pr.text, "s = ((MyStruct*)sub_custom_mix());"));
  }

  // 4. POSIX/GNU <math.h> extensions (e.g. lgamma_r, exp10, sincos, j0) must
  // keep their extern declarations even when #include <math.h> is emitted, and
  // compile cleanly under -std=gnu11.
  {
    CDecl params[2] = {
        b.make_decl("x", CType::f(64u)),
        b.make_decl("signp", CType::ptr_to(CType::i(32u))),
    };
    CExpr* args[2] = {
        b.make_var("x", CType::f(64u)),
        b.make_var("signp", CType::ptr_to(CType::i(32u))),
    };
    CExpr* call_lgamma_r = b.make_call("lgamma_r", args, 2u, CType::f(64u));
    CExpr* call_sin = b.make_call("sin", args, 1u, CType::f(64u));
    CExpr* sum = b.make_binary(CBIN_ADD, call_lgamma_r, call_sin, CType::f(64u));
    CStmt* stmts[1] = {b.make_return(sum)};
    CFuncAst fn{};
    fn.name = "use_lgamma_r_with_math";
    fn.ret_type = CType::f(64u);
    fn.params = params;
    fn.param_count = 2u;
    fn.body = b.make_block(stmts, 1u);
    fn.arm64_math_header = true;

    CPrinterOptions opts{};
    opts.emit_function_header = true;
    opts.emit_stdint_header = true;
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.truncated);
    assert(contains(pr.text, "#include <math.h>\n"));
    assert(contains(pr.text, "extern double lgamma_r();\n"));
    assert(!contains(pr.text, "extern double sin();"));
    assert(check_c_syntax_gnu11(pr.text));
  }

  // 5. Tail-call return of a typed pointer/integer callee must cast when the
  // wrapper's authoritative return type is an integer/pointer counterpart.
  {
    CStmt* stmts_int[1] = {
        b.make_return(b.make_call("external_ptr", nullptr, 0u, CType::ptr_to(CType::void_t()))),
    };
    CFuncAst fn_int{};
    fn_int.name = "wrapper_int";
    fn_int.ret_type = CType::u(64u);
    fn_int.body = b.make_block(stmts_int, 1u);

    CPrinterOptions opts{};
    opts.emit_function_header = true;
    opts.emit_stdint_header = true;
    CPrintResult pr_int = print_c_function(arena, fn_int, opts);
    assert(pr_int.ok && !pr_int.truncated);
    assert(contains(pr_int.text, "extern void* external_ptr();\n"));
    assert(contains(pr_int.text, "return (uint64_t)external_ptr();"));
    assert(check_c_syntax_gnu11(pr_int.text));

    CStmt* stmts_ptr[1] = {
        b.make_return(b.make_call("external_u64", nullptr, 0u, CType::u(64u))),
    };
    CFuncAst fn_ptr{};
    fn_ptr.name = "wrapper_ptr";
    fn_ptr.ret_type = CType::ptr_to(CType::void_t());
    fn_ptr.body = b.make_block(stmts_ptr, 1u);

    CPrintResult pr_ptr = print_c_function(arena, fn_ptr, opts);
    assert(pr_ptr.ok && !pr_ptr.truncated);
    assert(contains(pr_ptr.text, "extern uint64_t external_u64();\n"));
    assert(contains(pr_ptr.text, "return (void*)external_u64();"));
    assert(check_c_syntax_gnu11(pr_ptr.text));

    CDecl params_narrow[2] = {
        b.make_decl("p", CType::ptr_to(CType::void_t())),
        b.make_decl("word", CType::u(32u)),
    };
    CStmt* narrow_assigns[] = {
        b.make_assign(b.make_var("word", CType::u(32u)),
                      b.make_var("p", CType::ptr_to(CType::void_t()))),
        b.make_assign(b.make_var("p", CType::ptr_to(CType::void_t())),
                      b.make_var("word", CType::u(32u))),
        b.make_return(b.make_var("p", CType::ptr_to(CType::void_t()))),
    };
    CFuncAst fn_assign{};
    fn_assign.name = "narrow_register_copies";
    fn_assign.ret_type = CType::ptr_to(CType::void_t());
    fn_assign.params = params_narrow;
    fn_assign.param_count = 2u;
    fn_assign.body = b.make_block(narrow_assigns, 3u);
    CPrintResult pr_assign = print_c_function(arena, fn_assign, opts);
    assert(pr_assign.ok && !pr_assign.truncated);
    assert(contains(pr_assign.text, "word = (uint32_t)(uintptr_t)p;"));
    assert(contains(pr_assign.text, "p = (void*)(uintptr_t)word;"));
    assert(check_c_syntax_gnu11(pr_assign.text));

    // Matching pointer return type must not emit a redundant cast.
    CStmt* stmts_same[1] = {
        b.make_return(b.make_call("external_ptr", nullptr, 0u, CType::ptr_to(CType::void_t()))),
    };
    CFuncAst fn_same{};
    fn_same.name = "wrapper_same_ptr";
    fn_same.ret_type = CType::ptr_to(CType::void_t());
    fn_same.body = b.make_block(stmts_same, 1u);

    CPrintResult pr_same = print_c_function(arena, fn_same, opts);
    assert(pr_same.ok && !pr_same.truncated);
    assert(contains(pr_same.text, "return external_ptr();"));
    assert(check_c_syntax_gnu11(pr_same.text));
  }

  // 6. Cast-target callee with mixed 32/64-bit direct call return types must
  // widen to `uint64_t` regardless of [u32, u64, u32] vs [u32, u32, u64] order.
  {
    auto run_perm = [&](bool u64_second) {
      const CType t1 = CType::u(32u);
      const CType t2 = u64_second ? CType::u(64u) : CType::u(32u);
      const CType t3 = u64_second ? CType::u(32u) : CType::u(64u);
      CExpr* fn_var = b.make_var("mix_fn", CType::u(64u));
      CExpr* fn_cast = b.make_cast(
          b.make_func_ptr_type(CType::u(64u), nullptr, 0u), fn_var);
      CExpr* indirect_call = b.make_indirect_call(fn_cast, nullptr, 0u, CType::u(64u));
      CStmt* stmts[4] = {
          b.make_expr_stmt(b.make_call("mix_fn", nullptr, 0u, t1)),
          b.make_expr_stmt(b.make_call("mix_fn", nullptr, 0u, t2)),
          b.make_expr_stmt(b.make_call("mix_fn", nullptr, 0u, t3)),
          b.make_return(indirect_call),
      };
      CFuncAst fn{};
      fn.name = u64_second ? "perm_32_64_32" : "perm_32_32_64";
      fn.ret_type = CType::u(64u);
      fn.body = b.make_block(stmts, 4u);

      CPrinterOptions opts{};
      opts.emit_function_header = true;
      opts.emit_stdint_header = true;
      CPrintResult pr = print_c_function(arena, fn, opts);
      assert(pr.ok && !pr.truncated);
      assert(contains(pr.text, "extern uint64_t mix_fn();\n"));
      assert(!contains(pr.text, "extern uint32_t mix_fn();\n"));
      assert(check_c_syntax_gnu11(pr.text));
    };
    run_perm(true);
    run_perm(false);
  }
}

static void test_math_ext_guards_narrow_uintptr_state_machine_and_bool() {
  static uint8_t buf[512 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  CPrinterOptions opts{};
  opts.emit_function_header = true;
  opts.emit_stdint_header = true;

  // (c) <math.h> extensions (lgamma_r, lgammaf_r, j0f, sincosf) across
  // -std=c11, -std=gnu11, -std=gnu11 -D_GNU_SOURCE with and without <math.h>.
  {
    CDecl params[4] = {
        b.make_decl("x", CType::f(64u)),
        b.make_decl("xf", CType::f(32u)),
        b.make_decl("signp", CType::ptr_to(CType::i(32u))),
        b.make_decl("outf", CType::ptr_to(CType::f(32u))),
    };
    CExpr* lg_args[2] = {b.make_var("x", CType::f(64u)), b.make_var("signp", CType::ptr_to(CType::i(32u)))};
    CExpr* lgf_args[2] = {b.make_var("xf", CType::f(32u)), b.make_var("signp", CType::ptr_to(CType::i(32u)))};
    CExpr* j0f_args[1] = {b.make_var("xf", CType::f(32u))};
    CExpr* sc_args[3] = {
        b.make_var("xf", CType::f(32u)),
        b.make_var("outf", CType::ptr_to(CType::f(32u))),
        b.make_var("outf", CType::ptr_to(CType::f(32u))),
    };
    CType sc_params[3] = {CType::f(32u), CType::ptr_to(CType::f(32u)), CType::ptr_to(CType::f(32u))};
    CType sc_fptr = b.make_func_ptr_type(CType::void_t(), sc_params, 3u);
    CExpr* sc_cast = b.make_cast(sc_fptr, b.make_var("sincosf", CType::ptr_to(CType::void_t())));
    sc_cast->flags |= kCExprFlagKeepCast;

    CExpr* d1_args[1] = {b.make_var("x", CType::f(64u))};
    CExpr* d2_args[2] = {b.make_var("x", CType::f(64u)), b.make_var("x", CType::f(64u))};
    const CType lgf_params[] = {CType::f(32u), CType::ptr_to(CType::i(32u))};
    const CType jf_param = CType::f(32u);
    CExpr* lgf_call = b.make_call("lgammaf_r", lgf_args, 2u, CType::f(32u));
    lgf_call->call_sig = b.make_func_sig(CType::f(32u), lgf_params, 2u);
    CExpr* jf_call = b.make_call("j0f", j0f_args, 1u, CType::f(32u));
    jf_call->call_sig = b.make_func_sig(CType::f(32u), &jf_param, 1u);
    CStmt* stmts[8] = {
        b.make_expr_stmt(b.make_call("lgamma_r", lg_args, 2u, CType::f(64u))),
        b.make_expr_stmt(lgf_call),
        b.make_expr_stmt(b.make_call("j0", d1_args, 1u, CType::f(64u))),
        b.make_expr_stmt(jf_call),
        b.make_expr_stmt(b.make_call("scalb", d2_args, 2u, CType::f(64u))),
        b.make_expr_stmt(b.make_call("gamma", d1_args, 1u, CType::f(64u))),
        b.make_expr_stmt(b.make_call("pow10", d1_args, 1u, CType::f(64u))),
        b.make_expr_stmt(b.make_indirect_call(sc_cast, sc_args, 3u, CType::void_t())),
    };
    CFuncAst fn{};
    fn.name = "use_math_exts";
    fn.ret_type = CType::void_t();
    fn.params = params;
    fn.param_count = 4u;
    fn.body = b.make_block(stmts, 8u);

    fn.arm64_math_header = true;
    CPrintResult pr_with = print_c_function(arena, fn, opts);
    assert(pr_with.ok && !pr_with.truncated);
    assert(contains(pr_with.text, "#include <math.h>\n"));
    assert(contains(pr_with.text, "#if !(defined(__GLIBC__) && (defined(_GNU_SOURCE) || defined(_DEFAULT_SOURCE) || defined(_BSD_SOURCE) || defined(_SVID_SOURCE)))\nextern float lgammaf_r(float, int32_t*);\n#endif\n"));
    assert(contains(pr_with.text, "#if !(defined(__GLIBC__) && (defined(_GNU_SOURCE) || defined(_DEFAULT_SOURCE) || defined(_BSD_SOURCE) || defined(_SVID_SOURCE) || defined(_XOPEN_SOURCE)))\nextern double j0();\n#endif\n"));
    assert(contains(pr_with.text, "#if !(defined(__GLIBC__) && (defined(_GNU_SOURCE) || defined(_DEFAULT_SOURCE) || defined(_BSD_SOURCE) || defined(_SVID_SOURCE) || (defined(_XOPEN_SOURCE) && (_XOPEN_SOURCE + 0) < 600)))\nextern double gamma();\n#endif\n"));
    assert(contains(pr_with.text, "#if !(defined(__GLIBC__) && (defined(_GNU_SOURCE) || defined(_DEFAULT_SOURCE) || defined(_BSD_SOURCE) || defined(_SVID_SOURCE) || (defined(_XOPEN_SOURCE) && ((_XOPEN_SOURCE + 0) >= 500 || defined(_XOPEN_SOURCE_EXTENDED)) && (_XOPEN_SOURCE + 0) < 700)))\nextern double scalb();\n#endif\n"));
    assert(contains(pr_with.text, "#if !(defined(__GLIBC__) && defined(_GNU_SOURCE))\nextern uint64_t sincosf();\n#endif\n"));
    assert(contains(pr_with.text, "#if !(defined(__GLIBC__) && defined(_GNU_SOURCE) && (__GLIBC__ < 2 || (__GLIBC__ == 2 && __GLIBC_MINOR__ < 27)))\nextern double pow10();\n#endif\n"));
    assert(check_c_syntax_all_modes(pr_with.text));

    fn.arm64_math_header = false;
    CPrintResult pr_without = print_c_function(arena, fn, opts);
    assert(pr_without.ok && !pr_without.truncated);
    assert(!contains(pr_without.text, "#include <math.h>\n"));
    assert(!contains(pr_without.text, "defined(__GLIBC__)"));
    assert(contains(pr_without.text, "extern double lgamma_r();\n"));
    assert(contains(pr_without.text, "extern float lgammaf_r(float, int32_t*);\n"));
    assert(contains(pr_without.text, "extern double j0();\n"));
    assert(contains(pr_without.text, "extern float j0f(float);\n"));
    assert(contains(pr_without.text, "extern double scalb();\n"));
    assert(contains(pr_without.text, "extern double gamma();\n"));
    assert(contains(pr_without.text, "extern double pow10();\n"));
    assert(contains(pr_without.text, "extern uint64_t sincosf();\n"));
    assert(check_c_syntax_all_modes(pr_without.text));

    // A user-defined function may share a non-ISO extension name. Do not
    // manufacture a library declaration from its spelling.
    CExpr* custom_args[] = {b.make_const_int(3u, CType::i(32u)),
                            b.make_const_int(4u, CType::i(32u))};
    const CType custom_types[] = {CType::i(32u), CType::i(32u)};
    CExpr* custom_call = b.make_call("j0f", custom_args, 2u, CType::f(32u));
    custom_call->call_sig = b.make_func_sig(CType::f(32u), custom_types, 2u);
    CStmt* custom_body[] = {b.make_return(custom_call)};
    CFuncAst custom_fn{};
    custom_fn.name = "custom_math_name";
    custom_fn.ret_type = CType::f(32u);
    custom_fn.body = b.make_block(custom_body, 1u);
    const auto custom = print_c_function(arena, custom_fn, opts);
    assert(custom.ok && contains(custom.text, "extern float j0f(int32_t, int32_t);"));
    assert(check_c_syntax_gnu11(custom.text, "-fno-builtin"));
  }

  // (d) Narrow pointer -> integer tail returns (uint32_t, uint16_t, uint8_t)
  // must route through uintptr_t and pass -Werror=pointer-to-int-cast.
  {
    const struct { const char* fname; CType ret; const char* expected; } cases[] = {
        {"wrap_u32", CType::u(32u), "return (uint32_t)(uintptr_t)external_ptr();"},
        {"wrap_u16", CType::u(16u), "return (uint16_t)(uintptr_t)external_ptr();"},
        {"wrap_u8",  CType::u(8u),  "return (uint8_t)(uintptr_t)external_ptr();"},
    };
    for (const auto& tc : cases) {
      CStmt* stmts[1] = {
          b.make_return(b.make_call("external_ptr", nullptr, 0u, CType::ptr_to(CType::void_t()))),
      };
      CFuncAst fn{};
      fn.name = tc.fname;
      fn.ret_type = tc.ret;
      fn.body = b.make_block(stmts, 1u);
      CPrintResult pr = print_c_function(arena, fn, opts);
      assert(pr.ok && !pr.truncated);
      assert(contains(pr.text, tc.expected));
      assert(check_c_syntax_gnu11(pr.text));
    }
  }

  // A canonical declaration can return a pointer while the site reads X0.
  {
    const CType vp = CType::ptr_to(CType::void_t());
    CExpr* c = b.make_call("canonical_pointer", nullptr, 0u, CType::u(64u));
    c->call_sig = b.make_func_sig(vp, nullptr, 0u);
    CStmt* body[] = {b.make_return(c)};
    CFuncAst fn{};
    fn.name = "canonical_pointer_wrapper";
    fn.ret_type = CType::u(64u);
    fn.body = b.make_block(body, 1u);
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && contains(pr.text, "extern void* canonical_pointer(void);"));
    assert(check_c_syntax_gnu11(pr.text));
  }

  // (e) CallExternSet state machine:
  //   - cast_target + direct uint32_t + void* + uint32_t stays uint64_t (no regression)
  //   - cast_target + direct float + void* -> Conflict -> refuse unsafe output
  //   - non-cast + direct float + void* -> Conflict -> skipped
  //   - __errno_location IS declared, __builtin_trap / __hex_a64_fmax are NOT
  {
    const CType vp = CType::ptr_to(CType::void_t());
    CType fp_ty = b.make_func_ptr_type(CType::u(64u), nullptr, 0u);
    CExpr* c_mix = b.make_cast(fp_ty, b.make_var("fn_mix3", vp));
    c_mix->flags |= kCExprFlagKeepCast;
    CExpr* c_conf = b.make_cast(fp_ty, b.make_var("fn_fp_x0_cast", vp));
    c_conf->flags |= kCExprFlagKeepCast;

    CDecl locals[4] = {
        b.make_decl("u32", CType::u(32u)),
        b.make_decl("p", vp),
        b.make_decl("f", CType::f(32u)),
        b.make_decl("u64", CType::u(64u)),
    };
    CStmt* stmts[8] = {
        b.make_expr_stmt(b.make_indirect_call(c_mix, nullptr, 0u, CType::u(64u))),
        b.make_assign(b.make_var("u32", CType::u(32u)), b.make_call("fn_mix3", nullptr, 0u, CType::u(32u))),
        b.make_assign(b.make_var("p", vp), b.make_call("fn_mix3", nullptr, 0u, vp)),
        b.make_assign(b.make_var("u32", CType::u(32u)), b.make_call("fn_mix3", nullptr, 0u, CType::u(32u))),
        // Also check no double cast when assigning X0-widened call to uint64_t
        b.make_assign(b.make_var("u64", CType::u(64u)), b.make_call("fn_mix3", nullptr, 0u, vp)),
        b.make_assign(b.make_var("p", vp), b.make_call("__errno_location", nullptr, 0u, vp)),
        b.make_expr_stmt(b.make_call("__builtin_trap", nullptr, 0u, CType::void_t())),
        b.make_return(nullptr),
    };
    CFuncAst fn{};
    fn.name = "test_state_machine";
    fn.ret_type = CType::void_t();
    fn.locals = locals;
    fn.local_count = 4u;
    fn.body = b.make_block(stmts, 8u);
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.truncated);
    assert(contains(pr.text, "extern uint64_t fn_mix3();\n"));
    assert(!contains(pr.text, "extern uint32_t fn_mix3();\n"));
    assert(contains(pr.text, "extern void* __errno_location();\n"));
    assert(!contains(pr.text, "extern void __builtin_trap"));
    assert(contains(pr.text, "u64 = fn_mix3();"));
    assert(!contains(pr.text, "(uint64_t)((void*)fn_mix3())"));
    assert(check_c_syntax_gnu11(pr.text));

    // Conflicting direct FP and GP return observations cannot be reconciled
    // with a generic declaration just because a typed indirect use exists.
    CStmt* conflict[4] = {
        b.make_expr_stmt(b.make_indirect_call(c_conf, nullptr, 0u, CType::u(64u))),
        b.make_assign(b.make_var("f", CType::f(32u)), b.make_call("fn_fp_x0_cast", nullptr, 0u, CType::f(32u))),
        b.make_assign(b.make_var("p", vp), b.make_call("fn_fp_x0_cast", nullptr, 0u, vp)),
        b.make_return(nullptr),
    };
    fn.body = b.make_block(conflict, 4u);
    const CPrintResult rejected = print_c_function(arena, fn, opts);
    assert(!rejected.ok && rejected.declaration_conflict && rejected.text == nullptr);

    // Suppressed top-level initializers must not participate in declarations.
    CDecl hidden[3] = {
        b.make_decl("hidden_indirect", CType::u(64u)),
        b.make_decl("hidden_fp", CType::f(32u)),
        b.make_decl("hidden_gp", vp),
    };
    hidden[0].init = b.make_indirect_call(c_conf, nullptr, 0u, CType::u(64u));
    hidden[1].init = b.make_call("fn_fp_x0_cast", nullptr, 0u, CType::f(32u));
    hidden[2].init = b.make_call("fn_fp_x0_cast", nullptr, 0u, vp);
    CStmt* empty_body[1] = {b.make_return(nullptr)};
    CFuncAst hidden_fn{};
    hidden_fn.name = "hidden_conflict";
    hidden_fn.ret_type = CType::void_t();
    hidden_fn.locals = hidden;
    hidden_fn.local_count = 3u;
    hidden_fn.body = b.make_block(empty_body, 1u);
    auto hidden_opts = opts;
    hidden_opts.emit_decls_at_top = true;
    const auto visible_conflict = print_c_function(arena, hidden_fn, hidden_opts);
    assert(!visible_conflict.ok && visible_conflict.declaration_conflict);
    hidden_opts.emit_decls_at_top = false;
    const auto hidden_ok = print_c_function(arena, hidden_fn, hidden_opts);
    assert(hidden_ok.ok && !hidden_ok.declaration_conflict);
    assert(!contains(hidden_ok.text, "fn_fp_x0_cast"));

    // Also verify __hex_* helper prefix is never extern-declared.
    CStmt* hs[1] = {b.make_expr_stmt(b.make_call("__hex_a64_fmax", nullptr, 0u, CType::f(64u)))};
    CFuncAst hfn{};
    hfn.name = "skip_hex_prefix";
    hfn.ret_type = CType::void_t();
    hfn.body = b.make_block(hs, 1u);
    CPrintResult hpr = print_c_function(arena, hfn, opts);
    assert(hpr.ok && !hpr.truncated);
    assert(!contains(hpr.text, "extern double __hex_a64_fmax"));
  }

  // (f) bool* return triggers #include <stdbool.h>, CSTMT_RETURN unwraps
  // redundant cast, printed_type prefers local decl over ref e->type, and
  // negative signed narrow constant is not cast to pointer.
  {
    const CType bp = CType::ptr_to(CType::bool_t());
    CStmt* stmts[1] = {b.make_return(b.make_call("get_flag_ptr", nullptr, 0u, bp))};
    CFuncAst fn{};
    fn.name = "ret_bool_ptr";
    fn.ret_type = bp;
    fn.body = b.make_block(stmts, 1u);
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.truncated);
    assert(contains(pr.text, "#include <stdbool.h>\n"));
    assert(contains(pr.text, "extern bool* get_flag_ptr();\n"));
    assert(check_c_syntax_gnu11(pr.text));
  }
  {
    const CType vp = CType::ptr_to(CType::void_t());
    CDecl locals[4] = {
        b.make_decl("loc_ptr", vp, b.make_const_int(0ULL, CType::u(64u))),
        b.make_decl("p", vp),
        b.make_decl("u32", CType::u(32u), b.make_const_int(4u, CType::u(32u))),
        b.make_decl("s32", CType::i(32u), b.make_const_int(1u, CType::i(32u))),
    };
    // Positive controls: NULL constant (0) and proven unsigned narrow u32 ->
    // (void*)(uintptr_t)u32, plus CSTMT_RETURN unwrap_cast + local decl priority.
    CExpr* stale_ref = b.make_var("loc_ptr", CType::u(64u));
    CExpr* redundant_cast = b.make_cast(CType::u(64u), stale_ref);
    CExpr* zero_i32 = b.make_const_int(0ULL, CType::i(32u), true, false);
    CStmt* ok_stmts[3] = {
        b.make_assign(b.make_var("p", vp), zero_i32),
        b.make_assign(b.make_var("p", vp), b.make_var("u32", CType::u(32u))),
        b.make_return(redundant_cast),
    };
    CFuncAst fn{};
    fn.name = "ret_local_ptr_as_u32";
    fn.ret_type = CType::u(32u);
    fn.locals = locals;
    fn.local_count = 4u;
    fn.body = b.make_block(ok_stmts, 3u);
    CPrinterOptions strict_opts = opts;
    strict_opts.strict_int_to_ptr = true;
    for (int sm = 0; sm < 2; ++sm) {
      const CPrinterOptions& cur_opts = (sm == 0) ? opts : strict_opts;
      CPrintResult pr = print_c_function(arena, fn, cur_opts);
      assert(pr.ok && !pr.truncated);
      assert(contains(pr.text, "p = (void*)0;"));
      assert(contains(pr.text, "p = (void*)(uintptr_t)u32;"));
      assert(contains(pr.text, "return (uint32_t)(uintptr_t)loc_ptr;"));
      assert(check_c_syntax_gnu11(pr.text));
    }

    // Negative signed narrow constant (-1) and unproven signed narrow variable
    // (int32_t) assigned to void*:
    // - default display mode (strict_int_to_ptr = false) preserves output without a guessed cast
    // - strict recompile mode (strict_int_to_ptr = true) fails closed with declaration_conflict
    CExpr* neg_i32 = b.make_const_int(static_cast<uint64_t>(-1), CType::i(32u), true, false);
    CStmt* neg_stmts[2] = {
        b.make_assign(b.make_var("p", vp), neg_i32),
        b.make_return(redundant_cast),
    };
    fn.body = b.make_block(neg_stmts, 2u);
    CPrintResult pr_neg_disp = print_c_function(arena, fn, opts);
    assert(pr_neg_disp.ok && !pr_neg_disp.truncated);
    assert(contains(pr_neg_disp.text, "p = -1;"));
    assert(!contains(pr_neg_disp.text, "p = (void*)-1;"));
    CPrintResult pr_neg_strict = print_c_function(arena, fn, strict_opts);
    assert(!pr_neg_strict.ok && pr_neg_strict.declaration_conflict);

    CStmt* s32_stmts[2] = {
        b.make_assign(b.make_var("p", vp), b.make_var("s32", CType::i(32u))),
        b.make_return(redundant_cast),
    };
    fn.body = b.make_block(s32_stmts, 2u);
    CPrintResult pr_s32_disp = print_c_function(arena, fn, opts);
    assert(pr_s32_disp.ok && !pr_s32_disp.truncated);
    assert(contains(pr_s32_disp.text, "p = s32;"));
    assert(!contains(pr_s32_disp.text, "p = (void*)s32;"));
    CPrintResult pr_s32_strict = print_c_function(arena, fn, strict_opts);
    assert(!pr_s32_strict.ok && pr_s32_strict.declaration_conflict);
  }

  // (g) Adversarial regressions:
  //   1) Narrow uint32_t / bool site casts on an X0-widened call assigned to void*
  //      must NOT be suppressed (preserve truncation / bool normalization via uintptr_t).
  {
    const CType vp = CType::ptr_to(CType::void_t());
    CDecl locals[2] = {
        b.make_decl("p", vp),
        b.make_decl("q", vp),
    };
    CStmt* stmts[4] = {
        b.make_expr_stmt(b.make_call("sub_narrow_x0", nullptr, 0u, CType::u(64u))),
        b.make_assign(b.make_var("p", vp), b.make_call("sub_narrow_x0", nullptr, 0u, CType::u(32u))),
        b.make_assign(b.make_var("q", vp), b.make_call("sub_narrow_x0", nullptr, 0u, CType::bool_t())),
        b.make_return(nullptr),
    };
    CFuncAst fn{};
    fn.name = "preserve_narrow_and_bool_site_casts";
    fn.ret_type = CType::void_t();
    fn.locals = locals;
    fn.local_count = 2u;
    fn.body = b.make_block(stmts, 4u);
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
    // A u32/u64 join remains valid without the ambiguous bool observation.
    stmts[2] = stmts[3];
    fn.body = b.make_block(stmts, 3u);
    const auto fits = print_c_function(arena, fn, opts);
    assert(fits.ok && !fits.truncated);
    assert(contains(fits.text, "extern uint64_t sub_narrow_x0();\n"));
    assert(contains(fits.text, "p = (void*)(uintptr_t)((uint32_t)sub_narrow_x0());"));
    assert(check_c_syntax_gnu11(fits.text));
  }

  //   2) glibc internal <math.h> helpers (__isnanf, __signbit) must not be
  //      redeclared when #include <math.h> is emitted.
  {
    CDecl params[2] = {b.make_decl("xf", CType::f(32u)), b.make_decl("xd", CType::f(64u))};
    CExpr* a_f[1] = {b.make_var("xf", CType::f(32u))};
    CExpr* a_d[1] = {b.make_var("xd", CType::f(64u))};
    CStmt* stmts[2] = {
        b.make_expr_stmt(b.make_call("__isnanf", a_f, 1u, CType::i(32u))),
        b.make_return(b.make_call("__signbit", a_d, 1u, CType::i(32u))),
    };
    CFuncAst fn{};
    fn.name = "use_glibc_math_internals";
    fn.ret_type = CType::i(32u);
    fn.params = params;
    fn.param_count = 2u;
    fn.body = b.make_block(stmts, 2u);
    fn.arm64_math_header = true;
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.truncated);
    assert(!contains(pr.text, "extern int32_t __isnanf"));
    assert(!contains(pr.text, "extern int32_t __signbit"));
    assert(check_c_syntax_all_modes(pr.text));
  }

  //   3) Function-pointer cast returning bool (`((bool(*)(float))fn)(x)`) must
  //      emit #include <stdbool.h>.
  {
    CType fparam = CType::f(32u);
    CType fp_bool = b.make_func_ptr_type(CType::bool_t(), &fparam, 1u);
    CExpr* cast_fn = b.make_cast(fp_bool, b.make_var("check_f", CType::ptr_to(CType::void_t())));
    cast_fn->flags |= kCExprFlagKeepCast;
    CExpr* args[1] = {b.make_var("x", CType::f(32u))};
    CDecl params[1] = {b.make_decl("x", CType::f(32u))};
    CStmt* stmts[1] = {b.make_return(b.make_indirect_call(cast_fn, args, 1u, CType::i(32u)))};
    CFuncAst fn{};
    fn.name = "cast_fp_ret_bool";
    fn.ret_type = CType::i(32u);
    fn.params = params;
    fn.param_count = 1u;
    fn.body = b.make_block(stmts, 1u);
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.truncated);
    assert(contains(pr.text, "#include <stdbool.h>\n"));
    assert(check_c_syntax_gnu11(pr.text));
  }

  //   4) Unprototyped void call mixed with prototyped call_sig in EITHER order
  //      must transition to Conflict (skip extern decl) instead of emitting a
  //      prototype that fails compilation at the 0-arg void call.
  {
    for (int order = 0; order < 2; ++order) {
      CType fparam = CType::f(32u);
      const CFuncSig* vsig = b.make_func_sig(CType::void_t(), &fparam, 1u, true);
      CExpr* a1[1] = {b.make_var("x", CType::f(32u))};
      CExpr* c_proto = b.make_call("mixed_vfn", a1, 1u, CType::void_t());
      c_proto->call_sig = vsig;
      CExpr* c_unproto = b.make_call("mixed_vfn", nullptr, 0u, CType::void_t());
      CStmt* stmts[2] = {
          b.make_expr_stmt(order == 0 ? c_proto : c_unproto),
          b.make_expr_stmt(order == 0 ? c_unproto : c_proto),
      };
      CDecl params[1] = {b.make_decl("x", CType::f(32u))};
      CFuncAst fn{};
      fn.name = order == 0 ? "void_sig_conflict_a" : "void_sig_conflict_b";
      fn.ret_type = CType::void_t();
      fn.params = params;
      fn.param_count = 1u;
      fn.body = b.make_block(stmts, 2u);
      CPrintResult pr = print_c_function(arena, fn, opts);
      assert(!pr.ok && pr.declaration_conflict);
    }
  }

  // #10016, corpus 2291. Only direct calls constrain the symbol.
  // An intervening X8 bridge must not hide two incompatible direct sites.
  for (bool bridge_first : {true, false}) {
    const auto group = CType::custom("hex_ret_v128x4_t", 128u);
    const auto ptr = CType::ptr_to(CType::void_t());
    CType types[11] = {ptr};
    CExpr* args[11] = {b.make_var("p", ptr)};
    for (uint32_t i = 1u; i <= 8u; ++i) {
      types[i] = CType::u(64u);
      args[i] = b.make_const_int(i, types[i]);
    }
    types[9] = types[10] = group;
    args[9] = b.make_var("lo", group);
    args[10] = b.make_var("hi", group);
    auto* bridge = b.make_call("mixed_x8", args, 11u, CType::void_t());
    bridge->call_sig = b.make_func_sig(CType::void_t(), types, 11u, false, true, true);
    // #10016 / 4938269480. With eight GP arguments the standalone
    // printer used to reach the frame mask without a containing function.
    // A non-stack expression still needs no frame metadata.
    const auto plain = print_c_expr(arena, bridge, opts);
    assert(plain.ok && contains(plain.text, "hex_call_x8_gp8("));
    bridge->outgoing_stack_bytes = 32u;
    const auto expr = print_c_expr(arena, bridge, opts);
    assert(!expr.ok && expr.declaration_conflict && !expr.text);
    const auto stmt = print_c_stmt(arena, b.make_expr_stmt(bridge), opts);
    assert(!stmt.ok && stmt.declaration_conflict && !stmt.text);
    bridge->outgoing_stack_bytes = 0u;
    auto* direct = b.make_call("mixed_x8", args, 1u, CType::u(64u));
    auto* other = b.make_call("mixed_x8", args, 1u, CType::f(64u));
    CStmt* stmts[] = {b.make_expr_stmt(bridge_first ? bridge : direct),
                      b.make_expr_stmt(bridge_first ? direct : bridge),
                      b.make_expr_stmt(other)};
    CDecl params[] = {b.make_decl("p", ptr), b.make_decl("lo", group), b.make_decl("hi", group)};
    CFuncAst fn{};
    fn.name = "mixed_caller";
    fn.ret_type = CType::void_t();
    fn.params = params;
    fn.param_count = 3u;
    fn.arm64_ret_typedef_mask = kRetTypedefV128x4;
    fn.arm64_vec128_typedef = true;
    fn.body = b.make_block(stmts, 2u);
    const auto ok = print_c_function(arena, fn, opts);
    assert(ok.ok && contains(ok.text, "extern uint64_t mixed_x8();"));
    assert(contains(ok.text, "mixed_x8(p);") && contains(ok.text, "(void (*)(void))mixed_x8, p,"));
    fn.body = b.make_block(stmts, 3u);
    const auto bad = print_c_function(arena, fn, opts);
    assert(!bad.ok && bad.declaration_conflict && !bad.text);
  }

  //   5) emit_call_arg converts integer arg to pointer fixed param of a
  //      prototyped direct call, and param_count==0 && is_variadic emits `()`.
  {
    const CType vp = CType::ptr_to(CType::void_t());
    const CFuncSig* psig = b.make_func_sig(CType::void_t(), &vp, 1u, true);
    CExpr* args[1] = {b.make_var("addr", CType::u(64u))};
    CExpr* c = b.make_call("take_ptr_var", args, 1u, CType::void_t());
    c->call_sig = psig;
    const CFuncSig* v0sig = b.make_func_sig(CType::u(64u), nullptr, 0u, true);
    CExpr* c0 = b.make_call("var_zero_fixed", nullptr, 0u, CType::u(64u));
    c0->call_sig = v0sig;
    CDecl params[1] = {b.make_decl("addr", CType::u(64u))};
    CStmt* stmts[2] = {b.make_expr_stmt(c), b.make_return(c0)};
    CFuncAst fn{};
    fn.name = "proto_arg_cast_and_var0";
    fn.ret_type = CType::u(64u);
    fn.params = params;
    fn.param_count = 1u;
    fn.body = b.make_block(stmts, 2u);
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.truncated);
    assert(contains(pr.text, "extern void take_ptr_var(void*, ...);\n"));
    assert(contains(pr.text, "take_ptr_var((void*)addr);"));
    assert(contains(pr.text, "extern uint64_t var_zero_fixed();\n"));
    assert(!contains(pr.text, "var_zero_fixed(...)"));
    assert(check_c_syntax_gnu11(pr.text));
  }

  // A declarable site type cannot legalize an undeclared prototype return.
  // The extern emitter uses the signature's return type, including discarded
  // results. Keep a positive scalar control to prevent over-rejection.
  {
    const CType u64 = CType::u(64u);
    const CType invalid_ret = CType::custom("UndeclaredAggregate", 128u, 0u);
    for (const CType site : {u64, CType::void_t()}) {
      for (bool valid : {false, true}) {
        const CFuncSig* sig = b.make_func_sig(valid ? u64 : invalid_ret, nullptr, 0u, false);
        CExpr* call = b.make_call("signature_ret_probe", nullptr, 0u, site);
        call->call_sig = sig;
        CStmt* stmts[] = {b.make_expr_stmt(call), b.make_return(nullptr)};
        CFuncAst fn{};
        fn.name = "probe_signature_ret";
        fn.ret_type = CType::void_t();
        fn.body = b.make_block(stmts, 2u);
        const auto pr = print_c_function(arena, fn, opts);
        if (valid) {
          assert(pr.ok && !pr.truncated);
          assert(contains(pr.text, "extern uint64_t signature_ret_probe(void);"));
          assert(check_c_syntax_gnu11(pr.text));
        } else {
          assert(!pr.ok && pr.declaration_conflict);
        }
      }
    }
  }

  //   6) Cast-call / indirect function-pointer call argument conversion:
  //      uint64_t v1 (with stale refined ref void*) passed to ((void(*)(void*, float))foo)(v1, x)
  //      must convert v1 to (void*)v1 and compile cleanly under Clang & GCC.
  {
    const CType vp = CType::ptr_to(CType::void_t());
    CType ptys[2] = {vp, CType::f(32u)};
    CType fp_ty = b.make_func_ptr_type(CType::void_t(), ptys, 2u);
    CExpr* cast_foo = b.make_cast(fp_ty, b.make_var("foo", vp));
    cast_foo->flags |= kCExprFlagKeepCast;
    CExpr* args[2] = {b.make_var("v1", vp), b.make_var("x", CType::f(32u))};
    CDecl locals[1] = {b.make_decl("v1", CType::u(64u), b.make_const_int(0ULL, CType::u(64u)))};
    CDecl params[1] = {b.make_decl("x", CType::f(32u))};
    CStmt* stmts[1] = {b.make_expr_stmt(b.make_indirect_call(cast_foo, args, 2u, CType::void_t()))};
    CFuncAst fn{};
    fn.name = "cast_call_arg_ptr_conv";
    fn.ret_type = CType::void_t();
    fn.params = params;
    fn.param_count = 1u;
    fn.locals = locals;
    fn.local_count = 1u;
    fn.body = b.make_block(stmts, 1u);
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.truncated);
    assert(contains(pr.text, "((void (*)(void*, float))foo)((void*)v1, x);"));
    assert(check_c_syntax_gnu11(pr.text));
  }

  //   7) Order symmetry of (D1, D2, U) / (U, D1, D2) / (D1, U, D2) for
  //      has_unproto_void with non-proto-required vs proto-required call_sig.
  {
    CType u64 = CType::u(64u);
    const CFuncSig* opt_sig = b.make_func_sig(u64, &u64, 1u, false);
    CType f32 = CType::f(32u);
    const CFuncSig* req_sig = b.make_func_sig(u64, &f32, 1u, true);
    for (int mode = 0; mode < 2; ++mode) {
      const CFuncSig* sig = (mode == 0) ? opt_sig : req_sig;
      const char* cname = (mode == 0) ? "sym_opt_fn" : "sym_req_fn";
      for (int perm = 0; perm < 3; ++perm) {
        CExpr* a1[1] = {b.make_var("a", mode == 0 ? u64 : f32)};
        CExpr* d1 = b.make_call(cname, a1, 1u, u64);
        d1->call_sig = sig;
        CExpr* d2 = b.make_call(cname, a1, 1u, u64);
        d2->call_sig = sig;
        CExpr* u = b.make_call(cname, nullptr, 0u, CType::void_t());
        CStmt* stmts[3];
        if (perm == 0) {
          stmts[0] = b.make_expr_stmt(d1); stmts[1] = b.make_expr_stmt(d2); stmts[2] = b.make_expr_stmt(u);
        } else if (perm == 1) {
          stmts[0] = b.make_expr_stmt(u); stmts[1] = b.make_expr_stmt(d1); stmts[2] = b.make_expr_stmt(d2);
        } else {
          stmts[0] = b.make_expr_stmt(d1); stmts[1] = b.make_expr_stmt(u); stmts[2] = b.make_expr_stmt(d2);
        }
        CDecl params[1] = {b.make_decl("a", mode == 0 ? u64 : f32)};
        CFuncAst fn{};
        fn.name = "sym_void_order";
        fn.ret_type = CType::void_t();
        fn.params = params;
        fn.param_count = 1u;
        fn.body = b.make_block(stmts, 3u);
        CPrintResult pr = print_c_function(arena, fn, opts);
        if (mode == 0) {
          assert(pr.ok && !pr.truncated);
          assert(contains(pr.text, "extern uint64_t sym_opt_fn();\n"));
          assert(check_c_syntax_gnu11(pr.text));
        } else {
          assert(!pr.ok && pr.declaration_conflict);
        }
      }
    }
  }

  //   8) hex_ret_*_t direct call is declared after its typedef when
  //      arm64_ret_typedef_mask emits the typedef.
  {
    const CType hfa2 = CType::custom("hex_ret_f32x2_t", 64u);
    CDecl locals[1] = {b.make_decl("r", hfa2)};
    CStmt* stmts[2] = {
        b.make_assign(b.make_var("r", hfa2), b.make_call("get_pair_f32", nullptr, 0u, hfa2)),
        b.make_return(b.make_var("r", hfa2)),
    };
    CFuncAst fn{};
    fn.name = "ret_hfa_pair";
    fn.ret_type = hfa2;
    fn.locals = locals;
    fn.local_count = 1u;
    fn.body = b.make_block(stmts, 2u);
    fn.arm64_ret_typedef_mask = kRetTypedefF32x2;
    CPrintResult pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.truncated);
    assert(contains(pr.text, "extern hex_ret_f32x2_t get_pair_f32();\n"));
    assert(check_c_syntax_gnu11(pr.text));
  }

  //   9) Hidden bool local must not emit #include <stdbool.h> when
  //      opts.emit_decls_at_top is false.
  {
    CDecl locals[1] = {b.make_decl("hidden_flag", CType::bool_t())};
    CStmt* stmts[1] = {b.make_return(nullptr)};
    CFuncAst fn{};
    fn.name = "hidden_bool_local";
    fn.ret_type = CType::void_t();
    fn.locals = locals;
    fn.local_count = 1u;
    fn.body = b.make_block(stmts, 1u);

    CPrinterOptions opts_off = opts;
    opts_off.emit_decls_at_top = false;
    CPrintResult pr_off = print_c_function(arena, fn, opts_off);
    assert(pr_off.ok && !pr_off.truncated);
    assert(!contains(pr_off.text, "#include <stdbool.h>"));
    assert(check_c_syntax_gnu11(pr_off.text));

    CPrinterOptions opts_on = opts;
    opts_on.emit_decls_at_top = true;
    CPrintResult pr_on = print_c_function(arena, fn, opts_on);
    assert(pr_on.ok && !pr_on.truncated);
    assert(contains(pr_on.text, "#include <stdbool.h>\n"));
    assert(check_c_syntax_gnu11(pr_on.text));
  }
}

static void test_hidden_locals_do_not_exhaust_global_externs() {
  static uint8_t buf[512 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);
  const CType ptr = CType::ptr_to(CType::void_t());
  CDecl locals[256];
  char hidden_names[256][24];
  char global_names[256][24];
  for (unsigned i = 0; i < 256u; ++i) {
    std::snprintf(hidden_names[i], sizeof(hidden_names[i]), "hidden_%u", i);
    std::snprintf(global_names[i], sizeof(global_names[i]), "unk_%x", i + 1u);
    locals[i] = b.make_decl(hex::StringView(hidden_names[i], std::strlen(hidden_names[i])), ptr,
        b.make_var(hex::StringView(global_names[i], std::strlen(global_names[i])), ptr));
  }
  CStmt* body[1] = {b.make_return(b.make_var("unk_1000", ptr))};
  CFuncAst fn{};
  fn.name = "uses_visible_global";
  fn.ret_type = ptr;
  fn.locals = locals;
  fn.local_count = 256u;
  fn.body = b.make_block(body, 1u);
  CPrinterOptions opts;
  opts.emit_decls_at_top = false;
  opts.emit_unk_extern_decls = true;
  const auto out = print_c_function(arena, fn, opts);
  assert(out.ok && !out.truncated);
  assert(contains(out.text, "extern unsigned char unk_1000[];"));
  assert(!contains(out.text, "extern unsigned char unk_1[];"));
  assert(!contains(out.text, "hidden_0"));
  assert(check_c_syntax_gnu11(out.text));

  fn.local_count = 1u;
  opts.emit_decls_at_top = true;
  const auto shown = print_c_function(arena, fn, opts);
  assert(shown.ok && !shown.truncated);
  assert(contains(shown.text, "extern unsigned char unk_1[];\nextern unsigned char unk_1000[];"));
  assert(contains(shown.text, "hidden_0"));
  assert(check_c_syntax_gnu11(shown.text));
}

static void test_call_declaration_visit_budget() {
  static uint8_t buf[2u * 1024u * 1024u];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);
  CStmt* stmts[2537];
  for (uint32_t i = 0; i < 1536u; ++i)
    stmts[i] = b.make_expr_stmt(b.make_const_int(i, CType::u(64u)));
  CExpr* shared = b.make_const_int(0u, CType::u(64u));
  for (uint32_t i = 1; i < 64u; ++i)
    shared = b.make_cast(CType::u(64u), shared);
  for (uint32_t i = 1536; i < 2536u; ++i) stmts[i] = b.make_expr_stmt(shared);
  CStmt* last = b.make_return(b.make_call("late_callee", nullptr, 0u, CType::u(64u)));
  CFuncAst fn{};
  fn.name = "budget_test";
  fn.ret_type = CType::u(64u);
  CPrinterOptions opts{};
  opts.emit_stdint_header = true;
  CStmt* saved = stmts[2535];
  stmts[2535] = last;
  fn.body = b.make_block(stmts, 2536u);
  const auto below = print_c_function(arena, fn, opts);
  assert(below.ok && contains(below.text, "extern uint64_t late_callee();"));
  stmts[2535] = saved;
  stmts[2536] = last;
  fn.body = b.make_block(stmts, 2537u);
  const auto over = print_c_function(arena, fn, opts);
  assert(over.ok && contains(over.text, "extern uint64_t late_callee();"));
  // Shared non-call expressions must not cause a false unsupported result.
  stmts[2536] = b.make_return(b.make_const_int(0u, CType::u(64u)));
  fn.body = b.make_block(stmts, 2537u);
  const auto no_calls = print_c_function(arena, fn, opts);
  assert(no_calls.ok && !no_calls.declaration_conflict);

  // Fill the cache with distinct non-leaf nodes before the shared subtree.
  // The late shared nodes must still be cached after saturation.
  static CExpr casts[3000];
  static CStmt prefix[3000];
  static CStmt* many[5001];
  CExpr* leaf = b.make_const_int(1u, CType::u(64u));
  for (uint32_t i = 0u; i < 3000u; ++i) {
    casts[i].kind = CEXPR_CAST;
    casts[i].type = CType::u(64u);
    casts[i].lhs = leaf;
    prefix[i].kind = CSTMT_EXPR;
    prefix[i].expr = &casts[i];
    many[i] = &prefix[i];
  }
  for (uint32_t i = 3000u; i < 5000u; ++i) many[i] = saved;
  many[5000] = last;
  fn.body = b.make_block(many, 5001u);
  const auto saturated = print_c_function(arena, fn, opts);
  assert(saturated.ok && contains(saturated.text, "extern uint64_t late_callee();"));

  // A real traversal-budget exhaustion remains a hard failure. Every node
  // is distinct and non-leaf, so cache hits cannot hide the boundary.
  static CExpr unique[65537];
  static CStmt unique_stmt[65537];
  static CStmt* unique_ptr[65537];
  for (uint32_t i = 0u; i < 65537u; ++i) {
    unique[i].kind = CEXPR_CAST;
    unique[i].type = CType::u(64u);
    unique[i].lhs = leaf;
    unique_stmt[i].kind = CSTMT_EXPR;
    unique_stmt[i].expr = &unique[i];
    unique_ptr[i] = &unique_stmt[i];
  }
  CStmt root{};
  root.kind = CSTMT_BLOCK;
  root.stmts = unique_ptr;
  root.stmt_count = 65537u;
  fn.body = &root;
  const auto exhausted = print_c_function(arena, fn, opts);
  assert(!exhausted.ok && exhausted.declaration_conflict);
}

static int run_argv_wait(const char* const argv[]) {
  const pid_t pid = fork();
  if (pid < 0) return -1;
  if (pid == 0) {
    execvp(argv[0], const_cast<char* const*>(argv));
    _exit(127);
  }
  int status = 0;
  while (waitpid(pid, &status, 0) < 0) {
    if (errno != EINTR) return -1;
  }
  return (WIFEXITED(status) && WEXITSTATUS(status) == 0) ? 0 : -1;
}

static std::string resolve_exec_temp_base() {
  const char* work_dir = std::getenv("HEX_NATIVE_TEST_WORK_DIR");
  const char* tmp_dir = std::getenv("TMPDIR");
  std::string base = (work_dir && work_dir[0] != '\0')
                         ? std::string(work_dir)
                         : ((tmp_dir && tmp_dir[0] != '\0') ? std::string(tmp_dir) : std::string("/tmp"));
  while (base.size() > 1u && base.back() == '/') {
    base.pop_back();
  }
  return base;
}

static bool compile_and_run_c_cc(const char* cc, const std::string& code) {
  // Prefer the runner's writable/executable work dir, falling back to TMPDIR or /tmp
  // so read-only checkouts never write into the repository working directory.
  const std::string tmpl = resolve_exec_temp_base() + "/.hex-c-printer-exec-XXXXXX";
  std::vector<char> dir_buf(tmpl.begin(), tmpl.end());
  dir_buf.push_back('\0');
  if (!mkdtemp(dir_buf.data())) return false;
  const std::string dir(dir_buf.data());
  const std::string src_path = dir + "/prog.c";
  const std::string bin_path = dir + "/prog";
  {
    std::ofstream out(src_path);
    out << code;
    if (!out.good()) {
      unlink(src_path.c_str());
      rmdir(dir.c_str());
      return false;
    }
  }
  const char* const build_argv[] = {
      cc,
      "-std=gnu11",
      "-O1",
      "-Werror=int-conversion",
      "-Werror=pointer-to-int-cast",
      "-Werror=implicit-function-declaration",
      "-Werror=shift-count-overflow",
      src_path.c_str(),
      "-o",
      bin_path.c_str(),
      nullptr,
  };
  const int build_rc = run_argv_wait(build_argv);
  const char* const run_argv[] = {bin_path.c_str(), nullptr};
  const int run_rc = (build_rc == 0) ? run_argv_wait(run_argv) : -1;
  unlink(bin_path.c_str());
  unlink(src_path.c_str());
  rmdir(dir.c_str());
  return build_rc == 0 && run_rc == 0;
}

// Explicit integer narrowing casts in return statements must be preserved and
// execute with exact truncation and signedness across return/cast widths.
static void test_return_preserves_integer_narrowing() {
  static uint8_t storage[1024 * 1024];
  hex::Arena arena;
  init_arena(storage, sizeof(storage), arena);
  CAstBuilder b(&arena);

  struct UnaryCase {
    const char* name;
    CType ret_ty;
    CType param_ty;
    CType var_ast_ty;
    CType cast_ty;
    bool has_cast;
    const char* expected_when_elide;
    const char* expected_when_no_elide;
  };

  const CType u64 = CType::u(64u);
  const CType i64 = CType::i(64u);
  const UnaryCase cases[] = {
      {"ret_i64_u8",  i64, i64, i64, CType::u(8u),  true,  "return (uint8_t)x;",  "return (uint8_t)x;"},
      {"ret_i64_i8",  i64, i64, i64, CType::i(8u),  true,  "return (int8_t)x;",   "return (int8_t)x;"},
      {"ret_u64_u8",  u64, u64, u64, CType::u(8u),  true,  "return (uint8_t)x;",  "return (uint8_t)x;"},
      {"ret_u64_i8",  u64, u64, u64, CType::i(8u),  true,  "return (int8_t)x;",   "return (int8_t)x;"},
      {"ret_i64_u16", i64, i64, i64, CType::u(16u), true,  "return (uint16_t)x;", "return (uint16_t)x;"},
      {"ret_i64_i16", i64, i64, i64, CType::i(16u), true,  "return (int16_t)x;",  "return (int16_t)x;"},
      {"ret_u64_i16", u64, u64, u64, CType::i(16u), true,  "return (int16_t)x;",  "return (int16_t)x;"},
      {"ret_i64_u32", i64, i64, i64, CType::u(32u), true,  "return (uint32_t)x;", "return (uint32_t)x;"},
      {"ret_i64_i32", i64, i64, i64, CType::i(32u), true,  "return (int32_t)x;",  "return (int32_t)x;"},
      {"ret_u64_i32", u64, u64, u64, CType::i(32u), true,  "return (int32_t)x;",  "return (int32_t)x;"},
      // Stale narrow AST type on CEXPR_VAR while declared parameter is 64-bit.
      {"ret_stale_u8", i64, i64, CType::u(8u), CType::u(8u), true, "return (uint8_t)x;", "return (uint8_t)x;"},
      {"ret_stale_i8", u64, u64, CType::i(8u), CType::i(8u), true, "return (int8_t)x;",  "return (int8_t)x;"},
      // Normal controls: redundant same-width same-sign cast and plain return.
      {"ret_id_u64",   u64, u64, u64, u64, true,  "return x;", "return (uint64_t)x;"},
      {"ret_id_i64",   i64, i64, i64, i64, true,  "return x;", "return (int64_t)x;"},
      {"ret_plain_i64", i64, i64, i64, i64, false, "return x;", "return x;"},
  };

  for (bool elide : {false, true}) {
    for (bool strict : {false, true}) {
      CPrinterOptions opts{};
      opts.emit_stdint_header = false;
      opts.elide_redundant_casts = elide;
      opts.strict_int_to_ptr = strict;

      std::string tu = "#include <assert.h>\n#include <stdint.h>\n\n";

      for (const UnaryCase& tc : cases) {
        CDecl params[1] = {b.make_decl("x", tc.param_ty, nullptr, {}, 0u, 0u, true)};
        CExpr* vx = b.make_var("x", tc.var_ast_ty);
        CExpr* rv = tc.has_cast ? b.make_cast(tc.cast_ty, vx) : vx;
        CStmt* stmts[1] = {b.make_return(rv)};
        CFuncAst fn{};
        fn.name = tc.name;
        fn.ret_type = tc.ret_ty;
        fn.params = params;
        fn.param_count = 1u;
        fn.body = b.make_block(stmts, 1u);
        const auto out = print_c_function(arena, fn, opts);
        assert(out.ok && !out.truncated);
        const char* expected = elide ? tc.expected_when_elide : tc.expected_when_no_elide;
        assert(contains(out.text, expected));
        tu.append(out.text, out.text_len);
        tu.append("\n");
      }

      // Out-of-range integer constant wrapped in narrowing cast with matching AST type.
      {
        CExpr* c_u8 = b.make_cast(CType::u(8u), b.make_const_int(0x1234ULL, CType::u(8u), false, true));
        CStmt* s_u8[1] = {b.make_return(c_u8)};
        CFuncAst fn_u8{};
        fn_u8.name = "ret_const_u8";
        fn_u8.ret_type = i64;
        fn_u8.body = b.make_block(s_u8, 1u);
        const auto out_u8 = print_c_function(arena, fn_u8, opts);
        assert(out_u8.ok && !out_u8.truncated);
        assert(contains(out_u8.text, "return (uint8_t)0x1234;"));
        tu.append(out_u8.text, out_u8.text_len);
        tu.append("\n");

        CExpr* c_i8 = b.make_cast(CType::i(8u), b.make_const_int(0x80ULL, CType::i(8u), false, true));
        CStmt* s_i8[1] = {b.make_return(c_i8)};
        CFuncAst fn_i8{};
        fn_i8.name = "ret_const_i8";
        fn_i8.ret_type = i64;
        fn_i8.body = b.make_block(s_i8, 1u);
        const auto out_i8 = print_c_function(arena, fn_i8, opts);
        assert(out_i8.ok && !out_i8.truncated);
        assert(contains(out_i8.text, "return (int8_t)0x80;"));
        tu.append(out_i8.text, out_i8.text_len);
        tu.append("\n");
      }

      tu += R"c(
int main(void) {
  assert(ret_i64_u8(INT64_C(0x1234)) == INT64_C(0x34));
  assert(ret_i64_u8(INT64_C(0x1280)) == INT64_C(0x80));
  assert(ret_i64_i8(INT64_C(0x1234)) == INT64_C(0x34));
  assert(ret_i64_i8(INT64_C(0x1280)) == INT64_C(-128));
  assert(ret_u64_u8(UINT64_C(0x1234)) == UINT64_C(0x34));
  assert(ret_u64_u8(UINT64_C(0x1280)) == UINT64_C(0x80));
  assert(ret_u64_i8(UINT64_C(0x1234)) == UINT64_C(0x34));
  assert(ret_u64_i8(UINT64_C(0x1280)) == UINT64_C(0xffffffffffffff80));

  assert(ret_i64_u16(INT64_C(0x12348001)) == INT64_C(0x8001));
  assert(ret_i64_i16(INT64_C(0x12348001)) == INT64_C(-32767));
  assert(ret_u64_i16(UINT64_C(0x12348001)) == UINT64_C(0xffffffffffff8001));

  assert(ret_i64_u32(INT64_C(0x1234567880000001)) == INT64_C(0x80000001));
  assert(ret_i64_i32(INT64_C(0x1234567880000001)) == INT64_C(-2147483647));
  assert(ret_u64_i32(UINT64_C(0x1234567880000001)) == UINT64_C(0xffffffff80000001));

  assert(ret_stale_u8(INT64_C(0x1234)) == INT64_C(0x34));
  assert(ret_stale_u8(INT64_C(0x1280)) == INT64_C(0x80));
  assert(ret_stale_i8(UINT64_C(0x1280)) == UINT64_C(0xffffffffffffff80));

  assert(ret_const_u8() == INT64_C(0x34));
  assert(ret_const_i8() == INT64_C(-128));

  assert(ret_id_u64(UINT64_C(0x123456789abcdef0)) == UINT64_C(0x123456789abcdef0));
  assert(ret_id_i64(INT64_C(-0x123456789abc)) == INT64_C(-0x123456789abc));
  assert(ret_plain_i64(INT64_C(0x123456789abc)) == INT64_C(0x123456789abc));
  return 0;
}
)c";

      assert(compile_and_run_c_cc("clang", tu));
      assert(compile_and_run_c_cc("gcc", tu));
    }
  }
}

// Explicit integer casts on literals in nested expressions must be preserved
// whenever the emitted C literal token does not have the equivalent promoted
// type (e.g. `(uint64_t)1 << 40`, `(int64_t)1 << 40`, `(uint32_t)1 << 31`,
// `(uint32_t)0 < x`, `(int32_t)-2147483648 >> 1`, `(unsigned __int128)1 << 80`).
static void test_const_int_cast_preserves_emitted_token_type() {
  static uint8_t storage[1024 * 1024];
  hex::Arena arena;
  init_arena(storage, sizeof(storage), arena);
  CAstBuilder b(&arena);

  for (bool elide : {false, true}) {
    CPrinterOptions opts{};
    opts.emit_stdint_header = false;
    opts.elide_redundant_casts = elide;

    // 1. Direct print_c_expr on 40-bit left shift of `(uint64_t)1` and `(int64_t)1`.
    {
      CExpr* u64_one = b.make_cast(CType::u(64u), b.make_const_int(1ULL, CType::u(64u)));
      CExpr* shl_u64 = b.make_binary(CBIN_SHL, u64_one, b.make_const_int(40ULL, CType::u(32u)));
      const auto pr = print_c_expr(arena, shl_u64, opts);
      assert(pr.ok && !pr.truncated);
      assert(std::strcmp(pr.text, "(uint64_t)1 << 40") == 0);

      CExpr* i64_one = b.make_cast(CType::i(64u), b.make_const_int(1ULL, CType::i(64u), true, false));
      CExpr* shl_i64 = b.make_binary(CBIN_SHL, i64_one, b.make_const_int(40ULL, CType::i(32u)));
      const auto pr_i64 = print_c_expr(arena, shl_i64, opts);
      assert(pr_i64.ok && !pr_i64.truncated);
      assert(std::strcmp(pr_i64.text, "(int64_t)1 << 40") == 0);
    }

    // 2. `(uint32_t)1 << 31`, `(uint32_t)0 < x`, `(int32_t)-2147483648 >> 1`,
    //    and `(unsigned __int128)1 << 80`.
    {
      CExpr* u32_one = b.make_cast(CType::u(32u), b.make_const_int(1ULL, CType::u(32u)));
      CExpr* shl_u32 = b.make_binary(CBIN_SHL, u32_one, b.make_const_int(31ULL, CType::u(32u)));
      const auto pr_u32 = print_c_expr(arena, shl_u32, opts);
      assert(pr_u32.ok && std::strcmp(pr_u32.text, "(uint32_t)1 << 31") == 0);

      CExpr* u32_zero = b.make_cast(CType::u(32u), b.make_const_int(0ULL, CType::u(32u)));
      CExpr* vx = b.make_var("x", CType::i(32u));
      CExpr* cmp_u32 = b.make_compare(CCMP_LT, u32_zero, vx);
      const auto pr_cmp = print_c_expr(arena, cmp_u32, opts);
      assert(pr_cmp.ok && std::strcmp(pr_cmp.text, "(uint32_t)0 < x") == 0);

      CExpr* i32_min = b.make_cast(
          CType::i(32u),
          b.make_const_int(static_cast<uint64_t>(INT32_MIN), CType::i(32u), true, false));
      CExpr* shr_i32 = b.make_binary(CBIN_SHR, i32_min, b.make_const_int(1ULL, CType::i(32u)));
      const auto pr_i32min = print_c_expr(arena, shr_i32, opts);
      assert(pr_i32min.ok && std::strcmp(pr_i32min.text, "(int32_t)-2147483648 >> 1") == 0);

      CExpr* u128_one = b.make_cast(CType::u(128u), b.make_const_int(1ULL, CType::u(128u)));
      CExpr* shl_u128 = b.make_binary(CBIN_SHL, u128_one, b.make_const_int(80ULL, CType::u(32u)));
      const auto pr_u128 = print_c_expr(arena, shl_u128, opts);
      assert(pr_u128.ok && std::strcmp(pr_u128.text, "(unsigned __int128)1 << 80") == 0);
    }

    // 3. Controls: when the emitted C token already has the exact promoted type
    //    and fits in `dst`, elision strips the redundant cast.
    {
      CExpr* i32_42 = b.make_cast(CType::i(32u), b.make_const_int(42ULL, CType::i(32u), true, false));
      const auto pr_i32 = print_c_expr(arena, i32_42, opts);
      assert(pr_i32.ok && std::strcmp(pr_i32.text, elide ? "42" : "(int32_t)42") == 0);

      CExpr* u32_hi = b.make_cast(CType::u(32u), b.make_const_int(0x80000000ULL, CType::u(32u), false, true));
      const auto pr_u32 = print_c_expr(arena, u32_hi, opts);
      assert(pr_u32.ok && std::strcmp(pr_u32.text, elide ? "0x80000000" : "(uint32_t)0x80000000") == 0);

      CExpr* i64_hi = b.make_cast(CType::i(64u), b.make_const_int(0x100000000ULL, CType::i(64u), false, true));
      const auto pr_i64 = print_c_expr(arena, i64_hi, opts);
      assert(pr_i64.ok && std::strcmp(pr_i64.text, elide ? "0x100000000" : "(int64_t)0x100000000") == 0);

      CExpr* u64_hi = b.make_cast(CType::u(64u), b.make_const_int(0x8000000000000000ULL, CType::u(64u), false, true));
      const auto pr_u64 = print_c_expr(arena, u64_hi, opts);
      assert(pr_u64.ok && std::strcmp(pr_u64.text, elide ? "0x8000000000000000" : "(uint64_t)0x8000000000000000") == 0);

      CExpr* u8_one = b.make_cast(CType::u(8u), b.make_const_int(1ULL, CType::u(8u)));
      const auto pr_u8 = print_c_expr(arena, u8_one, opts);
      assert(pr_u8.ok && std::strcmp(pr_u8.text, elide ? "1" : "(uint8_t)1") == 0);
    }

    // 4. Strict GCC & Clang compilation + execution of nested expressions.
    std::string tu = "#include <assert.h>\n#include <stdint.h>\n\n";

    auto add_fn = [&](const char* name, CType ret_ty, CDecl* params, uint32_t nparams, CExpr* ret_expr) {
      CStmt* stmts[1] = {b.make_return(ret_expr)};
      CFuncAst fn{};
      fn.name = name;
      fn.ret_type = ret_ty;
      fn.params = params;
      fn.param_count = nparams;
      fn.body = b.make_block(stmts, 1u);
      const auto out = print_c_function(arena, fn, opts);
      assert(out.ok && !out.truncated);
      tu.append(out.text, out.text_len);
      tu.append("\n");
    };

    add_fn("shl_u64_40", CType::u(64u), nullptr, 0u,
           b.make_binary(CBIN_SHL,
                         b.make_cast(CType::u(64u), b.make_const_int(1ULL, CType::u(64u))),
                         b.make_const_int(40ULL, CType::u(32u))));

    add_fn("shl_i64_40", CType::i(64u), nullptr, 0u,
           b.make_binary(CBIN_SHL,
                         b.make_cast(CType::i(64u), b.make_const_int(1ULL, CType::i(64u), true, false)),
                         b.make_const_int(40ULL, CType::i(32u))));

    add_fn("shl_u32_31", CType::u(32u), nullptr, 0u,
           b.make_binary(CBIN_SHL,
                         b.make_cast(CType::u(32u), b.make_const_int(1ULL, CType::u(32u))),
                         b.make_const_int(31ULL, CType::u(32u))));

    CDecl cmp_param[1] = {b.make_decl("x", CType::i(32u), nullptr, {}, 0u, 0u, true)};
    add_fn("cmp_u32_zero_lt", CType::i(32u), cmp_param, 1u,
           b.make_compare(CCMP_LT,
                          b.make_cast(CType::u(32u), b.make_const_int(0ULL, CType::u(32u))),
                          b.make_var("x", CType::i(32u))));

    add_fn("shl_u128_80_hi", CType::u(64u), nullptr, 0u,
           b.make_cast(CType::u(64u),
                       b.make_binary(
                           CBIN_SHR,
                           b.make_binary(CBIN_SHL,
                                         b.make_cast(CType::u(128u), b.make_const_int(1ULL, CType::u(128u))),
                                         b.make_const_int(80ULL, CType::u(32u))),
                           b.make_const_int(64ULL, CType::u(32u)))));

    tu += R"c(
int main(void) {
  assert(shl_u64_40() == (UINT64_C(1) << 40));
  assert(shl_i64_40() == (INT64_C(1) << 40));
  assert(shl_u32_31() == (UINT32_C(1) << 31));
  assert(cmp_u32_zero_lt(-1) == 1);
  assert(cmp_u32_zero_lt(0) == 0);
  assert(shl_u128_80_hi() == (UINT64_C(1) << 16));
  return 0;
}
)c";

    assert(check_c_syntax_gnu11(tu.c_str(), "-Werror=shift-count-overflow"));
    assert(compile_and_run_c_cc("clang", tu));
    assert(compile_and_run_c_cc("gcc", tu));
  }
}


static void test_extern_worklist_oom_precedes_initializer_conflict() {
  // #10014: the first extern worklist allocation fails with a zero-capacity
  // output arena. Do not continue into an unproven signed narrow initializer.
  static uint8_t ast_mem[64u * 1024u];
  hex::Arena ast_arena;
  init_arena(ast_mem, sizeof(ast_mem), ast_arena);
  CAstBuilder b(&ast_arena);
  const auto narrow = CType::i(32u);
  const auto ptr = CType::ptr_to(CType::void_t());
  CDecl param = b.make_decl("s", narrow, nullptr, {}, 0u, 0u, true);
  CDecl local = b.make_decl("p", ptr, b.make_var("s", narrow));
  CFuncAst fn{};
  fn.name = "extern_worklist_oom";
  fn.ret_type = CType::void_t();
  fn.params = &param;
  fn.param_count = 1u;
  fn.locals = &local;
  fn.local_count = 1u;
  CPrinterOptions opts{};
  opts.strict_int_to_ptr = true;
  hex::Arena empty;
  empty.init_fixed(nullptr, 0u);
  const auto oom = print_c_function(empty, fn, opts);
  assert(!oom.ok && !oom.declaration_conflict && oom.text == nullptr);
  // With a sufficient arena the same unproven initializer remains rejected.
  static uint8_t output_mem[64u * 1024u];
  hex::Arena output;
  init_arena(output_mem, sizeof(output_mem), output);
  const auto unsupported = print_c_function(output, fn, opts);
  assert(!unsupported.ok && unsupported.declaration_conflict && unsupported.text == nullptr);
  // Display mode is unchanged when the worklist and output fit.
  opts.strict_int_to_ptr = false;
  const auto display = print_c_function(output, fn, opts);
  assert(display.ok && !display.declaration_conflict && contains(display.text, "p = s;"));
}

static void test_deep_call_free_and_deep_call_expr_chains() {
  // #10014: a printable 100-deep expression, with or without a deep call,
  // must succeed. A 140-deep non-elidable expression must fail closed.
  auto run_chain = [](bool embed_call_at_leaf, uint32_t depth, bool expected_ok) {
    static uint8_t mem[1024u * 1024u];
    hex::Arena arena;
    init_arena(mem, sizeof(mem), arena);
    CAstBuilder b(&arena);
    const auto ty = CType::u(64u);
    CExpr* cur = b.make_var("a1", ty);
    assert(cur);
    if (embed_call_at_leaf) {
      CExpr* callee = b.make_call("sub_deep", nullptr, 0u, ty);
      assert(callee);
      cur = b.make_binary(CBIN_ADD, callee, cur, ty);
      assert(cur);
    }
    for (uint32_t i = 0u; i < depth; ++i) {
      CExpr* one = b.make_const_int(1u, ty);
      assert(one);
      cur = b.make_binary(CBIN_ADD, cur, one, ty);
      assert(cur);
    }
    CStmt* ret_s = b.make_return(cur);
    assert(ret_s);
    CStmt* body = b.make_block(&ret_s, 1u);
    assert(body);
    CDecl param = b.make_decl("a1", ty, nullptr, {}, 0u, 0u, true);
    CFuncAst fn{};
    fn.name = "f_deep";
    fn.ret_type = ty;
    fn.params = &param;
    fn.param_count = 1u;
    fn.body = body;
    for (bool strict : {false, true}) {
      CPrinterOptions opts{};
      opts.emit_stdint_header = true;
      opts.strict_int_to_ptr = strict;
      const auto out = print_c_function(arena, fn, opts);
      assert(out.ok == expected_ok);
      if (!expected_ok) {
        assert(out.declaration_conflict && out.text == nullptr);
        const auto standalone = print_c_expr(arena, cur, opts);
        assert(!standalone.ok && standalone.text == nullptr);
        continue;
      }
      assert(!out.truncated && !out.declaration_conflict);
      assert(!contains(out.text, "/*...*/"));
      assert(check_c_syntax_gnu11(out.text));
      std::string tu = out.text;
      if (embed_call_at_leaf) {
        assert(contains(out.text, "extern uint64_t sub_deep();"));
        tu += "\nuint64_t sub_deep(void) { return 7; }\n";
      } else {
        assert(!contains(out.text, "extern "));
      }
      tu += "\nint main(void) { return f_deep(3) == ";
      tu += std::to_string(3u + depth + (embed_call_at_leaf ? 7u : 0u));
      tu += " ? 0 : 1; }\n";
      assert(compile_and_run_c_cc("clang", tu));
      assert(compile_and_run_c_cc("gcc", tu));
    }
  };
  for (bool call : {false, true}) {
    run_chain(call, 100u, true);
    run_chain(call, 140u, false);
  }
}

static void test_z3_proved_cast_collapse_and_bitcast_identity() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  CAstBuilder b(&arena);
  CPrinterOptions opts{};
  opts.emit_stdint_header = true;
  opts.elide_redundant_casts = true;
  opts.minimal_parens = true;

  const CType vp = CType::ptr_to(CType::void_t());
  const CType u64p = CType::ptr_to(CType::u(64u));
  const CType u32 = CType::u(32u);
  const CType i32 = CType::i(32u);
  const CType u64 = CType::u(64u);
  const CType i64 = CType::i(64u);
  const CType i8 = CType::i(8u);
  const CType u16 = CType::u(16u);
  const CType f32 = CType::f(32u);
  const CType uptr = CType::custom(hex::StringView("uintptr_t", 9u), 64u);

  CDecl params[5] = {
      b.make_decl("p", vp, nullptr, {}, 0ULL, 0u, true),
      b.make_decl("a_i32", i32, nullptr, {}, 0ULL, 0u, true),
      b.make_decl("a_u32", u32, nullptr, {}, 0ULL, 0u, true),
      b.make_decl("a_u64", u64, nullptr, {}, 0ULL, 0u, true),
      b.make_decl("a_i8", i8, nullptr, {}, 0ULL, 0u, true),
  };
  CDecl locals[12] = {
      b.make_decl("r_vp", vp),
      b.make_decl("r_u64p", u64p),
      b.make_decl("r_u64_a", u64),
      b.make_decl("r_u64_b", u64),
      b.make_decl("r_u64_neg1", u64),
      b.make_decl("r_u64_neg2", u64),
      b.make_decl("r_u64_neg3", u64),
      b.make_decl("r_u32_ptr", u32),
      b.make_decl("r_u64_bool", u64),
      b.make_decl("r_bc", u32),
      b.make_decl("r_u64_cmp", u64),
      b.make_decl("r_u64_stale", u64),
  };

  auto keep = [](CExpr* c) -> CExpr* {
    c->flags |= kCExprFlagKeepCast;
    return c;
  };

  // Positive 1: (void*)(void*)((uint64_t)p + 8) -> (void*)((uint64_t)p + 8)
  CExpr* p_add_8 = b.make_binary(
      CBIN_ADD, keep(b.make_cast(u64, b.make_var("p", vp))),
      b.make_const_int(8ULL, u64), u64);
  CExpr* dup_vp = keep(b.make_cast(vp, keep(b.make_cast(vp, p_add_8))));

  // Positive 2: (uint64_t*)(void*)((uint64_t)p + 8) -> (uint64_t*)((uint64_t)p + 8)
  CExpr* ptr_void = keep(b.make_cast(u64p, keep(b.make_cast(vp, p_add_8))));

  // Positive 3: (uint64_t)(void*)((uint64_t)p + 8) -> (uint64_t)p + 8
  CExpr* u64_void_u64 = keep(b.make_cast(u64, keep(b.make_cast(vp, p_add_8))));

  // Positive 4 (Rule 4b): (uint64_t)(uint32_t)a_u32 -> (uint64_t)a_u32
  CExpr* u64_u32_u32 = keep(b.make_cast(u64, keep(b.make_cast(u32, b.make_var("a_u32", u32)))));

  // Negative 1 (MUST KEEP mid cast): (uint64_t)(uint32_t)a_i32 (zero-ext vs sign-ext!)
  CExpr* neg_zext_i32 = keep(b.make_cast(u64, keep(b.make_cast(u32, b.make_var("a_i32", i32)))));

  // Negative 2 (MUST KEEP mid cast): (uint64_t)(uint32_t)a_u64 (truncation to 32 bits!)
  CExpr* neg_trunc_u64 = keep(b.make_cast(u64, keep(b.make_cast(u32, b.make_var("a_u64", u64)))));

  // Negative 3 (MUST KEEP mid cast): (uint64_t)(uint16_t)a_i8 (sign-ext to 16 then zero-ext!)
  CExpr* neg_i8_u16 = keep(b.make_cast(u64, keep(b.make_cast(u16, b.make_var("a_i8", i8)))));

  // Negative 4 (MUST KEEP uintptr_t): (uint32_t)(uintptr_t)p (-Werror=pointer-to-int-cast!)
  CExpr* neg_ptr_u32 = keep(b.make_cast(u32, keep(b.make_cast(uptr, b.make_var("p", vp)))));

  // Negative 5 (MUST KEEP bool): (uint64_t)(bool)a_u32 (normalizes nonzero->1!)
  CExpr* neg_bool = keep(b.make_cast(u64, keep(b.make_cast(CType::bool_t(), b.make_var("a_u32", u32)))));

  // Negative 6 (MUST KEEP cast): C11 `==` yields `int`, never `uint64_t`.
  CExpr* neg_cmp_u64 = keep(b.make_cast(
      u64, b.make_compare(CCMP_EQ, b.make_var("a_u64", u64), b.make_var("a_u64", u64))));

  // Negative 7 (MUST KEEP mid cast): CEXPR_VAR annotated u32 but declared int32_t.
  CExpr* neg_stale_annot = keep(b.make_cast(u64, keep(b.make_cast(u32, b.make_var("a_i32", u32)))));

  // Positive 5: round-trip bitcast u32 -> float -> u32 collapses to a_u32.
  CExpr* bc_rt = b.make_bit_cast(u32, b.make_bit_cast(f32, b.make_var("a_u32", u32), 0ULL, 0u), 0ULL, 0u);

  // Positive 6 (Rule 4a): (uint64_t)(int64_t)(int32_t)a_u32 -> (uint64_t)(int32_t)a_u32.
  CExpr* sext_chain = keep(b.make_cast(u64, b.make_cast(i64, b.make_cast(i32, b.make_var("a_u32", u32)))));

  CStmt* stmts[13] = {
      b.make_assign(b.make_var("r_vp", vp), dup_vp),
      b.make_assign(b.make_var("r_u64p", u64p), ptr_void),
      b.make_assign(b.make_var("r_u64_a", u64), u64_void_u64),
      b.make_assign(b.make_var("r_u64_b", u64), u64_u32_u32),
      b.make_assign(b.make_var("r_u64_neg1", u64), neg_zext_i32),
      b.make_assign(b.make_var("r_u64_neg2", u64), neg_trunc_u64),
      b.make_assign(b.make_var("r_u64_neg3", u64), neg_i8_u16),
      b.make_assign(b.make_var("r_u32_ptr", u32), neg_ptr_u32),
      b.make_assign(b.make_var("r_u64_bool", u64), neg_bool),
      b.make_assign(b.make_var("r_bc", u32), bc_rt),
      b.make_assign(b.make_var("r_u64_cmp", u64), neg_cmp_u64),
      b.make_assign(b.make_var("r_u64_stale", u64), neg_stale_annot),
      b.make_return(b.make_binary(
          CBIN_ADD,
          b.make_binary(CBIN_ADD,
                        b.make_binary(CBIN_ADD, b.make_var("r_u64_neg1", u64), b.make_var("r_u64_neg2", u64), u64),
                        b.make_binary(CBIN_ADD, b.make_var("r_u64_neg3", u64), b.make_var("r_u64_bool", u64), u64),
                        u64),
          b.make_binary(CBIN_ADD, sext_chain, b.make_var("r_bc", u32), u64),
          u64)),
  };

  CFuncAst fn{};
  fn.name = "test_cast_collapse_fn";
  fn.ret_type = u64;
  fn.params = params;
  fn.param_count = 5u;
  fn.locals = locals;
  fn.local_count = 12u;
  fn.body = b.make_block(stmts, 13u);

  const CPrintResult pr = print_c_function(arena, fn, opts);
  assert(pr.ok && !pr.truncated && !pr.declaration_conflict);
  // Positives collapsed:
  assert(!contains(pr.text, "(void*)(void*)"));
  assert(!contains(pr.text, "(uint64_t*)(void*)"));
  assert(!contains(pr.text, "(uint64_t)(void*)"));
  assert(contains(pr.text, "r_vp = (void*)((uint64_t)p + 8);"));
  assert(contains(pr.text, "r_u64p = (uint64_t*)((uint64_t)p + 8);"));
  assert(contains(pr.text, "r_u64_a = (uint64_t)p + 8;"));
  assert(contains(pr.text, "r_u64_b = (uint64_t)a_u32;"));
  assert(contains(pr.text, "r_bc = a_u32;"));
  assert(!contains(pr.text, "union {"));
  assert(!contains(pr.text, "(uint64_t)(int64_t)(int32_t)"));
  // Negatives strictly preserved:
  assert(contains(pr.text, "r_u64_neg1 = (uint64_t)(uint32_t)a_i32;"));
  assert(contains(pr.text, "r_u64_neg2 = (uint64_t)(uint32_t)a_u64;"));
  assert(contains(pr.text, "r_u64_neg3 = (uint64_t)(uint16_t)a_i8;"));
  assert(contains(pr.text, "r_u32_ptr = (uint32_t)(uintptr_t)p;"));
  assert(contains(pr.text, "r_u64_bool = (uint64_t)(bool)a_u32;"));
  assert(contains(pr.text, "r_u64_cmp = (uint64_t)(a_u64 == a_u64);"));
  assert(contains(pr.text, "r_u64_stale = (uint64_t)(uint32_t)a_i32;"));
  assert(check_c_syntax_gnu11(pr.text));

  // Execute compiled C under both clang and gcc with boundary negative/high-bit inputs:
  // a_i32 = -1 -> neg1 = 0xFFFFFFFFULL
  // a_u64 = 0x100000005ULL -> neg2 = 5ULL
  // a_i8 = -1 -> neg3 = 0xFFFFULL
  // a_u32 = 0x80000005u -> bool = 1ULL, sext_chain = 0xFFFFFFFF80000005ULL, r_bc = 0x80000005ULL
  std::string tu = pr.text;
  tu += "\nint main(void) {\n"
        "  uint64_t got = test_cast_collapse_fn((void*)0x1000, -1, 0x80000005u, 0x100000005ULL, (int8_t)-1);\n"
        "  uint64_t exp = 0xFFFFFFFFULL + 5ULL + 0xFFFFULL + 1ULL + 0xFFFFFFFF80000005ULL + 0x80000005ULL;\n"
        "  return got == exp ? 0 : 1;\n"
        "}\n";
  assert(compile_and_run_c_cc("clang", tu));
  assert(compile_and_run_c_cc("gcc", tu));
}

static void test_heydeer_bitcast_from_budget_and_var_index() {
  // 1. PR #10060 HeyDeer Finding #1: CEXPR_BIT_CAST `.from` implicit conversion preservation.
  //    `v` declared uint32_t (= 1), AST node annotated float -> `.from = v` converts 1 -> 1.0f
  //    (0x3f800000); identity, round-trip, and nested union collapse MUST preserve this.
  {
    static uint8_t ast_buf[256 * 1024];
    static uint8_t pr_buf[256 * 1024];
    hex::Arena ast_arena;
    hex::Arena pr_arena;
    ast_arena.init_fixed(ast_buf, sizeof(ast_buf));
    pr_arena.init_fixed(pr_buf, sizeof(pr_buf));
    CAstBuilder b(&ast_arena);

    CDecl params[1]{};
    params[0] = b.make_decl(hex::StringView("v", 1u), CType::u(32u));
    CDecl locals[3]{};
    locals[0] = b.make_decl(hex::StringView("r_id", 4u), CType::u(32u));
    locals[1] = b.make_decl(hex::StringView("r_rt", 4u), CType::u(32u));
    locals[2] = b.make_decl(hex::StringView("r_nest", 6u), CType::i(32u));

    // Stale float-annotated reference to uint32_t param `v`:
    CExpr* v_as_f = b.make_var(hex::StringView("v", 1u), CType::f(32u));
    // Identity-looking bitcast: union { float from; uint32_t to; }{ .from = v }.to
    CExpr* bc_id = b.make_bit_cast(CType::u(32u), v_as_f, 0ULL, 0u);
    // Round-trip-looking bitcast: bit_cast<u32>(bit_cast<i32>(v_as_f))
    CExpr* bc_inner = b.make_bit_cast(CType::i(32u), v_as_f, 0ULL, 0u);
    CExpr* bc_rt = b.make_bit_cast(CType::u(32u), bc_inner, 0ULL, 0u);
    // Nested union collapse target: bit_cast<i32>(bit_cast<u32>(v_as_f))
    CExpr* bc_nest = b.make_bit_cast(CType::i(32u), bc_id, 0ULL, 0u);

    CExpr* e_id = b.make_var(hex::StringView("r_id", 4u), CType::u(32u));
    CExpr* e_rt = b.make_var(hex::StringView("r_rt", 4u), CType::u(32u));
    CExpr* e_nest = b.make_var(hex::StringView("r_nest", 6u), CType::i(32u));

    CStmt* stmts[4] = {
        b.make_assign(e_id, bc_id, CASSIGN_EQ),
        b.make_assign(e_rt, bc_rt, CASSIGN_EQ),
        b.make_assign(e_nest, bc_nest, CASSIGN_EQ),
        b.make_return(b.make_binary(
            CBIN_ADD,
            b.make_binary(CBIN_ADD, e_id, e_rt, CType::u(32u)),
            b.make_cast(CType::u(32u), e_nest),
            CType::u(32u))),
    };
    CFuncAst fn{};
    fn.name = hex::StringView("test_bc_from_conv", 17u);
    fn.ret_type = CType::u(32u);
    fn.params = params;
    fn.param_count = 1u;
    fn.locals = locals;
    fn.local_count = 3u;
    fn.body = b.make_block(stmts, 4u);

    CPrinterOptions opts{};
    opts.emit_stdint_header = true;
    opts.elide_redundant_casts = true;
    const CPrintResult pr = print_c_function(pr_arena, fn, opts);
    assert(pr.ok && pr.text != nullptr);
    assert(contains(pr.text, "union { float from; uint32_t to; }"));
    assert(check_c_syntax_gnu11(pr.text));
    std::string tu = pr.text;
    tu += "\nint main(void) {\n"
          "  uint32_t got = test_bc_from_conv(1u);\n"
          "  uint32_t exp = 0x3f800000u + 0x3f800000u + 0x3f800000u;\n"
          "  return got == exp ? 0 : 1;\n"
          "}\n";
    assert(compile_and_run_c_cc("clang", tu));
    assert(compile_and_run_c_cc("gcc", tu));
  }

  // 2. PR #10060 HeyDeer Finding #3: 48-deep alternating non-elidable CEXPR_BIT_CAST chain
  //    must terminate instantaneously without Fibonacci blowup.
  {
    static uint8_t ast_buf[256 * 1024];
    static uint8_t pr_buf[256 * 1024];
    hex::Arena ast_arena;
    hex::Arena pr_arena;
    ast_arena.init_fixed(ast_buf, sizeof(ast_buf));
    pr_arena.init_fixed(pr_buf, sizeof(pr_buf));
    CAstBuilder b(&ast_arena);

    CDecl params[1]{};
    params[0] = b.make_decl(hex::StringView("x", 1u), CType::u(32u));
    CExpr* cur = b.make_var(hex::StringView("x", 1u), CType::u(32u));
    const CType cycle[3] = {CType::f(32u), CType::i(32u), CType::u(32u)};
    for (uint32_t i = 0u; i < 48u; ++i) {
      cur = b.make_bit_cast(cycle[i % 3u], cur, 0ULL, 0u);
    }
    CStmt* stmts[1] = {b.make_return(cur)};
    CFuncAst fn{};
    fn.name = hex::StringView("test_deep_alt_bc", 16u);
    fn.ret_type = CType::u(32u);
    fn.params = params;
    fn.param_count = 1u;
    fn.body = b.make_block(stmts, 1u);

    CPrinterOptions opts{};
    opts.emit_stdint_header = true;
    opts.elide_redundant_casts = true;
    const CPrintResult pr = print_c_function(pr_arena, fn, opts);
    assert(pr.ok && pr.text != nullptr);
    assert(check_c_syntax_gnu11(pr.text));
  }

  // 3. PR #10060 HeyDeer/Cubic Finding #4: >1024 locals exercise both the arena-backed
  //    O(1) VarDeclIndex (sufficient headroom) and the tight-arena headroom fallback.
  {
    static uint8_t ast_buf[2 * 1024 * 1024];
    static uint8_t pr_big_buf[2 * 1024 * 1024];
    static uint8_t pr_tight_buf[192 * 1024];
    hex::Arena ast_arena;
    ast_arena.init_fixed(ast_buf, sizeof(ast_buf));
    CAstBuilder b(&ast_arena);

    constexpr uint32_t kNumLocals = 1100u;
    CDecl* locals = ast_arena.alloc<CDecl>(kNumLocals);
    CStmt** stmts = ast_arena.alloc<CStmt*>(kNumLocals + 2u);
    assert(locals != nullptr && stmts != nullptr);

    CExpr* acc_stale = nullptr;
    CExpr* acc_match = nullptr;
    for (uint32_t i = 0u; i < kNumLocals; ++i) {
      char nbuf[16];
      const int nlen = std::snprintf(nbuf, sizeof(nbuf), "lv_%u", i);
      hex::StringView sv = b.clone_str(hex::StringView(nbuf, static_cast<size_t>(nlen)));
      const CType decl_ty = (i == kNumLocals - 2u) ? CType::u(64u) : CType::i(32u);
      locals[i] = b.make_decl(sv, decl_ty);
      stmts[i] = b.make_assign(b.make_var(sv, decl_ty),
                               b.make_const_int(i, decl_ty), CASSIGN_EQ);
      if (i == kNumLocals - 2u) {
        // Matching u64 declared local under kCExprFlagKeepCast: elided when index is ready.
        CExpr* c_id = b.make_cast(CType::u(64u), b.make_var(sv, CType::u(64u)));
        c_id->flags |= kCExprFlagKeepCast;
        acc_match = c_id;
      } else if (i == kNumLocals - 1u) {
        // Stale uint32_t AST annotation on int32_t declared local:
        // `(uint64_t)(uint32_t)lv_1099` MUST keep `(uint32_t)`!
        CExpr* v_stale = b.make_var(sv, CType::u(32u));
        CExpr* c_mid = b.make_cast(CType::u(32u), v_stale);
        c_mid->flags |= kCExprFlagKeepCast;
        CExpr* c_out = b.make_cast(CType::u(64u), c_mid);
        c_out->flags |= kCExprFlagKeepCast;
        acc_stale = c_out;
      }
    }
    stmts[kNumLocals] = b.make_assign(
        b.make_var(locals[kNumLocals - 2u].name, CType::u(64u)), acc_match, CASSIGN_EQ);
    stmts[kNumLocals + 1u] = b.make_return(acc_stale);

    CFuncAst fn{};
    fn.name = hex::StringView("test_many_locals_idx", 20u);
    fn.ret_type = CType::u(64u);
    fn.locals = locals;
    fn.local_count = kNumLocals;
    fn.body = b.make_block(stmts, kNumLocals + 2u);

    CPrinterOptions opts{};
    opts.emit_stdint_header = true;
    opts.elide_redundant_casts = true;

    // 3a. Large arena (> 2x max_text_bytes headroom): arena-backed O(1) index active.
    hex::Arena pr_big;
    pr_big.init_fixed(pr_big_buf, sizeof(pr_big_buf));
    const CPrintResult pr1 = print_c_function(pr_big, fn, opts);
    assert(pr1.ok && pr1.text != nullptr);
    assert(contains(pr1.text, "lv_1098 = lv_1098;"));
    assert(contains(pr1.text, "return (uint64_t)(uint32_t)lv_1099;"));
    assert(check_c_syntax_gnu11(pr1.text));

    // 3b. Tight arena (< 2x max_text_bytes headroom): safely falls back without OOM.
    hex::Arena pr_tight;
    pr_tight.init_fixed(pr_tight_buf, sizeof(pr_tight_buf));
    const CPrintResult pr2 = print_c_function(pr_tight, fn, opts);
    assert(pr2.ok && pr2.text != nullptr);
    assert(contains(pr2.text, "return (uint64_t)(uint32_t)lv_1099;"));
    assert(check_c_syntax_gnu11(pr2.text));
  }
}

// PR #10060 review 4905366231: with more than 1,024 declarations and an
// output arena that cannot also reserve the declaration index (the
// PR1-VARINDEX-HEADROOM rule), printed_type fell back to a linear scan for
// every variable, which is quadratic in the number of locals. A distinct work
// arena now carries the index; the text must match the output printed with an
// index in the output arena, the index must be released after printing, and
// the work arena must not be used when it aliases the output arena.
static void test_var_index_uses_work_arena_when_output_lacks_headroom() {
  constexpr uint32_t kLocals = 2048u;
  static char names[kLocals][8];
  static uint8_t ast_buf[2u * 1024u * 1024u];
  hex::Arena ast_arena;
  init_arena(ast_buf, sizeof(ast_buf), ast_arena);
  CAstBuilder b(&ast_arena);
  CDecl* locals = ast_arena.alloc<CDecl>(kLocals);
  CStmt** stmts = ast_arena.alloc<CStmt*>(kLocals);
  assert(locals && stmts);
  for (uint32_t i = 0u; i < kLocals; ++i) {
    const int n = std::snprintf(names[i], sizeof(names[i]), "v%u", i);
    const hex::StringView name(names[i], static_cast<size_t>(n));
    locals[i] = b.make_decl(name, CType::i(32u));
    stmts[i] = b.make_assign(b.make_var(name, CType::i(32u)),
                             b.make_const_int(i, CType::i(32u), true, false, 0ULL, 0u), CASSIGN_EQ);
  }
  // PR #10060 review 4905878645: the declaration index decides whether an
  // explicit cast to the declared type is elided, so the comparison needs
  // one cast to the same type (elided only with the index) and one to a
  // different type (always kept).
  {
    const hex::StringView n1(names[1], 2u);
    const hex::StringView n2(names[2], 2u);
    CExpr* same = b.make_cast(CType::i(32u), b.make_var(n1, CType::i(32u)));
    same->flags |= kCExprFlagKeepCast;
    stmts[1] = b.make_assign(b.make_var(n1, CType::i(32u)), same, CASSIGN_EQ);
    CExpr* narrow = b.make_cast(CType::u(8u), b.make_var(n1, CType::i(32u)));
    narrow->flags |= kCExprFlagKeepCast;
    stmts[2] = b.make_assign(b.make_var(n2, CType::i(32u)), narrow, CASSIGN_EQ);
  }
  CFuncAst fn{};
  fn.name = "many_locals";
  fn.ret_type = CType::void_t();
  fn.locals = locals;
  fn.local_count = kLocals;
  fn.body = b.make_block(stmts, kLocals);

  CPrinterOptions opts{};
  opts.max_text_bytes = 1024u * 1024u;  // headroom rule reserves > 3 MiB
  opts.elide_redundant_casts = true;

  // Reference: an output arena large enough to hold the index itself.
  static uint8_t ref_buf[6u * 1024u * 1024u];
  hex::Arena ref_arena;
  init_arena(ref_buf, sizeof(ref_buf), ref_arena);
  const CPrintResult reference = print_c_function(ref_arena, fn, opts);
  assert(reference.ok && !reference.truncated);
  assert(reference.decl_index_ready);
  assert(contains(reference.text, "v1 = v1;"));
  assert(contains(reference.text, "(uint8_t)v1"));

  static uint8_t out0_buf[1024u * 1024u];
  hex::Arena out0;
  init_arena(out0_buf, sizeof(out0_buf), out0);
  const CPrintResult linear = print_c_function(out0, fn, opts);
  assert(linear.ok && !linear.truncated);
  assert(!linear.decl_index_ready);  // the 1 MiB output arena cannot hold the index
  // Without the index the same-type cast cannot be proven redundant, so the
  // text differs from the reference; this keeps the comparison below sensitive.
  assert(contains(linear.text, "v1 = (int32_t)v1;"));
  assert(contains(linear.text, "(uint8_t)v1"));

  static uint8_t out1_buf[1024u * 1024u];
  static uint8_t work_buf[64u * 1024u];
  hex::Arena out1;
  hex::Arena work;
  init_arena(out1_buf, sizeof(out1_buf), out1);
  init_arena(work_buf, sizeof(work_buf), work);
  (void)work.alloc<uint32_t>(3u);
  const size_t work_mark = work.used();
  const CPrintResult indexed = print_c_function(out1, fn, opts, &work);
  assert(indexed.ok && !indexed.truncated);
  assert(indexed.decl_index_ready);
  assert(work.used() == work_mark);  // the index is released after printing
  assert(indexed.text_len == reference.text_len);
  assert(std::memcmp(indexed.text, reference.text, reference.text_len) == 0);
  assert(contains(indexed.text, "v2047 = 2047;"));

  // The work arena must be distinct from the output arena.
  static uint8_t out2_buf[1024u * 1024u];
  hex::Arena out2;
  init_arena(out2_buf, sizeof(out2_buf), out2);
  const CPrintResult aliased = print_c_function(out2, fn, opts, &out2);
  assert(aliased.ok && !aliased.decl_index_ready);
  assert(aliased.text_len == linear.text_len);
  assert(std::memcmp(aliased.text, linear.text, linear.text_len) == 0);
}

static void test_conditional_bit_to_pointer() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);
  const CType ptr = CType::ptr_to(CType::void_t());
  const CType i32 = CType::i(32u);
  CDecl param = b.make_decl("x", i32);
  CDecl local = b.make_decl("p", ptr);
  CFuncAst fn{};
  fn.name = "conditional_bit_to_pointer";
  fn.ret_type = ptr;
  fn.params = &param;
  fn.param_count = 1u;
  fn.locals = &local;
  fn.local_count = 1u;
  CExpr* x = b.make_var("x", i32);
  CExpr* p = b.make_var("p", ptr);
  CExpr* cond = b.make_compare(CCMP_GE, x, b.make_const_int(0));
  for (const CType result_type : {i32, ptr}) {
    for (bool strict : {false, true}) {
      CExpr* bit = b.make_ternary(cond, b.make_const_int(0), b.make_const_int(1), result_type);
      CStmt* stmts[] = {b.make_assign(p, bit), b.make_return(p)};
      fn.body = b.make_block(stmts, 2u);
      CPrinterOptions opts{};
      opts.emit_stdint_header = true;
      opts.strict_int_to_ptr = strict;
      const auto pr = print_c_function(arena, fn, opts);
      assert(pr.ok && !pr.truncated);
      assert(contains(pr.text, "p = (void*)(uintptr_t)(x >= 0 ? 0 : 1);"));
      assert(check_c_syntax_gnu11(pr.text));
    }
  }
  // A potentially negative signed value must not acquire an invented
  // extension rule merely because it occurs in a conditional.
  CExpr* unknown = b.make_ternary(cond, x, b.make_const_int(0), i32);
  CStmt* rejected[] = {b.make_assign(p, unknown), b.make_return(p)};
  fn.body = b.make_block(rejected, 2u);
  CPrinterOptions strict{};
  strict.strict_int_to_ptr = true;
  const auto bad = print_c_function(arena, fn, strict);
  assert(!bad.ok && bad.declaration_conflict);
}

int main() {
  if (std::system("command -v clang >/dev/null 2>&1 && command -v gcc >/dev/null 2>&1") != 0) {
    std::fprintf(stderr, "test_c_printer_native: required clang and gcc not both available\n");
    return EXIT_FAILURE;
  }
  test_conditional_bit_to_pointer();
  test_call_declaration_visit_budget();
  test_return_preserves_integer_narrowing();
  test_const_int_cast_preserves_emitted_token_type();
  test_deep_call_free_and_deep_call_expr_chains();
  test_extern_worklist_oom_precedes_initializer_conflict();
  // Aggregate widths must not truncate to 8 bits.
  static_assert(CType::custom(hex::StringView("ret"), 192u).width_bits == 192u);
  static_assert(CType::custom(hex::StringView("ret"), 256u).width_bits == 256u);
  static_assert(CType::custom(hex::StringView("ret"), 384u).width_bits == 384u);
  static_assert(CType::custom(hex::StringView("ret"), 512u).width_bits == 512u);
  test_minimal_parens_and_casts();
  test_decl_aggregation_indent_and_linemap();
  test_two_run_byte_determinism();
  test_unk_extern_decls_sorted_by_address();
  test_hidden_locals_do_not_exhaust_global_externs();
  test_truncation_and_exact_fit_boundaries();
  test_tight_arena_1mib_truncation_no_nul_realloc_oom();
  test_max_text_bytes_uint32_max_and_real_oom();
  test_headers_math_stdbool_g_externs_and_trailing_label();
  test_index_and_field_preserve_pointer_casts();
  test_call_extern_chained_cast_and_global_local_filters();
  test_call_extern_uses_printed_statement_depth();
  test_for_header_externs();
  test_direct_call_extern_decls_and_x0_casts();
  test_call_extern_math_header_cast_priority_and_custom_ptr();
  test_non_c11_main_signature_renamed_and_valid_main_preserved();
  test_math_ext_guards_narrow_uintptr_state_machine_and_bool();
  test_z3_proved_cast_collapse_and_bitcast_identity();
  test_heydeer_bitcast_from_budget_and_var_index();
  test_var_index_uses_work_arena_when_output_lacks_headroom();
  std::printf("test_c_printer_native: ALL PASS\n");
  return 0;
}
