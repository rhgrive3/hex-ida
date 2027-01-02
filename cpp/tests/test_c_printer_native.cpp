#include "native_exec_workspace.hpp"
#include <cassert>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cstdlib>
#include <fstream>
#include <initializer_list>
#include <iterator>
#include <new>
#include <string>
#include <sys/wait.h>
#include <unistd.h>
#include <vector>

#include "../src/decompiler/ir/ir_decompile.hpp"
#include "../src/decompiler/passes/arm64_ir_pipeline.hpp"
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

// REG-DISPLAY-WORD-SENTINEL. The default arm of a classifier loads
// MOVN W0,#0. Its bits do not prove a signed function declaration.
static void test_display_word_sentinel() {
  static uint8_t buf[1024 * 1024];
  auto print = [&](CType dst, uint64_t bits, bool strict, bool assign, bool comment) {
    hex::Arena arena;
    init_arena(buf, sizeof(buf), arena);
    CAstBuilder b(&arena);
    CFuncAst f{};
    f.name = "result";
    f.ret_type = dst;
    auto* literal = b.make_const_int(bits, CType::u(32), false, true);
    CDecl local = b.make_decl("value", dst);
    CStmt* body[2]{};
    if (assign) {
      f.locals = &local;
      f.local_count = 1;
      body[0] = b.make_assign(b.make_var("value", dst), literal, CASSIGN_EQ);
      body[1] = b.make_return(b.make_var("value", dst));
    } else {
      body[0] = b.make_return(literal);
    }
    if (comment) body[0]->comment = "existing";
    f.body = b.make_block(body, assign ? 2u : 1u);
    CPrinterOptions opts{};
    opts.strict_int_to_ptr = strict;
    const auto result = print_c_function(arena, f, opts);
    assert(result.ok);
    return std::string(result.text, result.text_len);
  };
  for (bool assign : {false, true}) {
    const auto u32 = CType::u(32);
    const auto shown = print(u32, UINT32_MAX, false, assign, false);
    assert(shown.find("0xFFFFFFFF; // -1 as int32_t") != std::string::npos);
    assert(print(u32, UINT32_MAX, true, assign, false).find("//") == std::string::npos);
    assert(print(CType::u(64), UINT32_MAX, false, assign, false).find("//") == std::string::npos);
    assert(print(u32, UINT32_MAX - 1u, false, assign, false).find("//") == std::string::npos);
    const auto noted = print(u32, UINT32_MAX, false, assign, true);
    assert(noted.find("// existing") != std::string::npos && noted.find("-1 as") == std::string::npos);
  }
}

// B6-003/005/006: the signed NEG overflow domain is a singleton. Check
// the actual printed expression against the exact 64-bit modular result
// as a C constant expression, with overflow diagnostics promoted to errors.
static void test_integer_grouping_and_literals() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);
  auto print = [&](CExpr* expr) {
    const auto pr = print_c_expr(arena, expr);
    assert(pr.ok && !pr.truncated);
    return std::string(pr.text);
  };
  const CType u64 = CType::u(64u), i64 = CType::i(64u);
  constexpr uint64_t high = UINT64_C(1) << 63;
  std::string tu = "#include <stdint.h>\n";
  for (uint64_t n : {high - 1u, high, UINT64_MAX}) {
    const auto literal = print(b.make_const_int(n, u64, false, false));
    assert(literal == std::to_string(n) + (n >= high ? "ULL" : ""));
    tu += "_Static_assert(" + literal + " == " + std::to_string(n) + "ULL, \"decimal\");\n";
  }
  // REG-PRINT-NEG-MIN: a hexadecimal preference must not make NEG X
  // produce an unsigned token when its result is signed.
  for (bool hex : {false, true}) {
    auto* minimum = b.make_const_int(high, i64, true, hex);
    for (CType result : {i64, u64}) {
      const auto neg = print(b.make_unary(CUN_NEG, minimum, result));
      tu += "_Static_assert((uint64_t)(" + neg + ") == 0ULL - 9223372036854775808ULL, \"NEG X\");\n";
      tu += "_Static_assert((" + neg + ") < 0 == " + (result.kind == CTYPE_INT ? "1" : "0") + ", \"sign\");\n";
    }
  }
  // REG-PRINT-U64-CMP: the unsigned conversion of -1 is UINT64_MAX.
  auto* s = b.make_var("s", i64);
  tu += "#define s ((int64_t)-1)\n";
  for (uint64_t n : {uint64_t{0}, uint64_t{17}, high - 1u, high, UINT64_MAX}) {
    auto* k = b.make_const_int(n, u64, false, false);
    const auto gt = print(b.make_compare(CCMP_GT, k, s));
    const auto le = print(b.make_compare(CCMP_LE, s, k));
    tu += "_Static_assert(!(" + gt + "), \"unsigned left\");\n";
    tu += "_Static_assert((" + le + ") == " + (n == UINT64_MAX ? "1" : "0") + ", \"unsigned right\");\n";
  }
  auto* k = b.make_const_int(17, u64, false, false);
  assert(print(b.make_compare(CCMP_GT, k, b.make_var("u", u64))) == "17 > u");
  assert(print(b.make_compare(CCMP_GT, b.make_const_int(17, i64), s)) == "17 > s");
  // REG-PRINT-BIT-GROUP: the inner uint32_t result must zero extend.
  auto* a = b.make_var("a", u64);
  auto* x = b.make_var("b", CType::i(32));
  auto* y = b.make_var("c", CType::u(32));
  tu += "#define a UINT64_C(0)\n#define b ((int32_t)-1)\n#define c UINT32_C(0)\n";
  for (auto op : {CBIN_BIT_XOR, CBIN_BIT_OR, CBIN_BIT_AND}) {
    auto* rhs = b.make_binary(op, x, y, CType::u(32));
    const auto expr = print(b.make_binary(op, a, rhs, u64));
    assert(expr.find("(b ") != std::string::npos);
    tu += "_Static_assert((" + expr + ") == " + (op == CBIN_BIT_AND ? "0" : "UINT32_MAX") +
          ", \"inner promotion\");\n";
  }
  assert(print(b.make_binary(CBIN_LOG_AND, a, b.make_binary(CBIN_LOG_AND, x, y))) == "a && b && c");
  assert(print(b.make_unary(CUN_NEG, b.make_const_int(high + 1u, i64, true, false))) == "-(-9223372036854775807)");
  for (CType t : {CType::i(32u), i64}) {
    auto* a = b.make_var("a", t);
    auto* x = b.make_var("b", t);
    auto* y = b.make_var("c", t);
    for (auto op : {CBIN_ADD, CBIN_MUL}) {
      auto* rhs = b.make_binary(op, x, y, t);
      assert(print(b.make_binary(op, a, rhs, t)) == (op == CBIN_ADD ? "a + (b + c)" : "a * (b * c)"));
    }
  }
  assert(check_c_syntax_cc("gcc", tu.c_str(), "-std=c11", "-pedantic-errors -Werror=overflow"));
  assert(check_c_syntax_cc("clang", tu.c_str(), "-std=c11", "-pedantic-errors -Werror=integer-overflow"));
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

static void test_hex_string_boundaries_and_terminal_labels() {
  static uint8_t storage[256 * 1024];
  hex::Arena arena;
  init_arena(storage, sizeof(storage), arena);
  CAstBuilder b(&arena);

  // A following hex digit would otherwise become part of the escape,
  // even when the compiler accepts the resulting (different) byte.
  const char bytes[] = "\0010\002A\003f\004G";
  const auto literal = print_c_expr(arena, b.make_const_str(bytes));
  assert(literal.ok && !literal.truncated);
  const std::string code = std::string("_Static_assert(sizeof(") + literal.text +
      ") == " + std::to_string(sizeof(bytes)) + ", \"escaped byte count\");\n";

  CStmt* then_stmts[] = {b.make_label("then_end")};
  CStmt* nested[] = {b.make_label("nested_end")};
  CStmt* body[] = {
      b.make_if(b.make_const_int(1u), b.make_block(then_stmts, 1u), b.make_label("else_end")),
      b.make_block(nested, 1u),
      b.make_label("followed"),
      b.make_return(),
      b.make_label("fn_end"),
  };
  CFuncAst fn{};
  fn.name = "sample";
  fn.ret_type = CType::void_t();
  fn.body = b.make_block(body, 5u);
  const auto printed = print_c_function(arena, fn);
  assert(printed.ok && !printed.truncated);
  for (const char* label : {"then_end:", "else_end:", "nested_end:", "fn_end:", "followed:"}) {
    assert(contains(printed.text, label));
  }
  assert(!contains(printed.text, "followed: ;"));
  const std::string unit = code + printed.text;
  for (const char* cc : {"clang", "gcc"}) {
    assert(check_c_syntax_cc(cc, unit.c_str(), "-std=c11", "-pedantic-errors"));
  }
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
  // One more than ExprVisitGuard::kMaxSteps (REG-LARGE-FUNCTION-LINEAR moved it
  // from 65536: a function of 9,000 words needs more).
  static CExpr unique[262145];
  static CStmt unique_stmt[262145];
  static CStmt* unique_ptr[262145];
  for (uint32_t i = 0u; i < 262145u; ++i) {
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
  root.stmt_count = 262145u;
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

static bool compile_and_run_c_cc(const char* cc, const std::string& code, const char* opt = "-O1",
                                 bool check_alignment = false, bool strict_c11 = false) {
  // Prefer the runner's writable/executable work dir, falling back to TMPDIR or /tmp
  // so read-only checkouts never write into the repository working directory.
  const std::string tmpl = native_exec::base_dir().string() + "/.hex-c-printer-exec-XXXXXX";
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
  std::vector<const char*> build_argv = {
      cc,
      strict_c11 ? "-std=c11" : "-std=gnu11",
      opt,
      "-Werror=int-conversion",
      "-Werror=pointer-to-int-cast",
      "-Werror=implicit-function-declaration",
      "-Werror=shift-count-overflow",
      src_path.c_str(),
      "-o",
      bin_path.c_str(),
  };
  if (check_alignment)
    build_argv.insert(build_argv.end(), {"-fsanitize=alignment", "-fno-sanitize-recover=alignment"});
  if (strict_c11)
    build_argv.insert(build_argv.end(), {"-Wall", "-Werror", "-Waddress-of-packed-member"});
  build_argv.push_back(nullptr);
  const int build_rc = run_argv_wait(build_argv.data());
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

// REG-NOT-ADDRESS: corpus v1 #4606. A pointer inferred from uses of MVN's
// result cannot make the C expression ~(uint64_t)p itself a pointer.
static void test_complement_address() {
  static uint8_t buf[256 * 1024];
  const CType ptr = CType::ptr_to(CType::void_t());
  const CType word = CType::u(64u);
  for (bool strict : {false, true}) {
    hex::Arena arena;
    init_arena(buf, sizeof(buf), arena);
    CAstBuilder b(&arena);
    CDecl param = b.make_decl("p", ptr);
    CDecl local = b.make_decl("result", ptr);
    CExpr* p = b.make_var("p", ptr);
    CExpr* dst = b.make_var("result", ptr);
    CExpr* inverted = b.make_unary(CUN_BIT_NOT, b.make_cast(word, p), ptr);
    CStmt* stmts[] = {b.make_assign(dst, p), b.make_assign(dst, inverted), b.make_return(dst)};
    CFuncAst fn{};
    fn.name = "invert_address";
    fn.ret_type = ptr;
    fn.params = &param;
    fn.param_count = 1u;
    fn.locals = &local;
    fn.local_count = 1u;
    fn.body = b.make_block(stmts, 3u);
    CPrinterOptions opts{};
    opts.strict_int_to_ptr = strict;
    opts.emit_stdint_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.truncated);
    assert(contains(pr.text, "result = p;"));
    assert(check_c_syntax_gnu11(pr.text));
    const std::string program = std::string(pr.text) + R"(
int main(void) {
  const uint64_t inputs[] = {0, 1, 0x8000000000000000ULL, 0x0123456789abcdefULL, UINT64_MAX};
  for (unsigned i = 0; i < sizeof(inputs) / sizeof(inputs[0]); ++i)
    if ((uintptr_t)invert_address((void*)(uintptr_t)inputs[i]) != UINT64_MAX - inputs[i]) return 1;
  return 0;
}
)";
    assert(compile_and_run_c_cc("clang", program));
    assert(compile_and_run_c_cc("gcc", program));
  }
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


static void test_indirect_x8_mixed_call_extern_declarations() {
  static uint8_t buf[256 * 1024];
  const CType ptr = CType::ptr_to(CType::void_t());
  const CType u64 = CType::u(64u);

  // 1. Positive: direct swiftcall X8 indirect-result site coexisting with a
  //    regular unprototyped direct call to the same symbol (both visit orders).
  for (bool x8_first : {true, false}) {
    hex::Arena arena;
    init_arena(buf, sizeof(buf), arena);
    CAstBuilder b(&arena);
    CDecl params_decl[2] = {b.make_decl("p", ptr), b.make_decl("x", u64)};
    CDecl local = b.make_decl("r", u64);

    CType x8_params[2] = {ptr, u64};
    CExpr* x8_args[2] = {b.make_var("p", ptr), b.make_var("x", u64)};
    CExpr* c_x8 = b.make_call("sub_x8_mix", x8_args, 2u, CType::void_t());
    c_x8->call_sig = b.make_func_sig(CType::void_t(), x8_params, 2u, false, true, false, 0u);

    CExpr* reg_args[1] = {b.make_var("x", u64)};
    CExpr* c_reg = b.make_call("sub_x8_mix", reg_args, 1u, u64);

    CStmt* s_x8 = b.make_expr_stmt(c_x8);
    CStmt* s_reg = b.make_assign(b.make_var("r", u64), c_reg);
    CStmt* stmts[3] = {
        x8_first ? s_x8 : s_reg,
        x8_first ? s_reg : s_x8,
        b.make_return(b.make_var("r", u64)),
    };
    CFuncAst fn{};
    fn.name = "mixed_x8_and_direct";
    fn.ret_type = u64;
    fn.params = params_decl;
    fn.param_count = 2u;
    fn.locals = &local;
    fn.local_count = 1u;
    fn.body = b.make_block(stmts, 3u);
    CPrinterOptions opts{};
    opts.emit_stdint_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.declaration_conflict && !pr.truncated);
    assert(contains(pr.text, "extern uint64_t sub_x8_mix();"));
    assert(contains(pr.text, "((__attribute__((swiftcall)) void (*)(void* __attribute__((swift_indirect_result)), uint64_t))(void*)sub_x8_mix)(p, x);"));
    assert(check_c_syntax_gnu11(pr.text));
  }

  // 2. Positive: two direct swiftcall X8 calls to the same symbol with
  //    different arities/parameter types stay conflict-free via function-pointer casts.
  {
    hex::Arena arena;
    init_arena(buf, sizeof(buf), arena);
    CAstBuilder b(&arena);
    CDecl params_decl[2] = {b.make_decl("p", ptr), b.make_decl("x", u64)};

    CType p2[2] = {ptr, u64};
    CExpr* a2[2] = {b.make_var("p", ptr), b.make_var("x", u64)};
    CExpr* c1 = b.make_call("sub_x8_diff", a2, 2u, CType::void_t());
    c1->call_sig = b.make_func_sig(CType::void_t(), p2, 2u, false, true, false, 0u);

    CType p3[3] = {ptr, u64, u64};
    CExpr* a3[3] = {b.make_var("p", ptr), b.make_var("x", u64), b.make_const_int(1ULL, u64)};
    CExpr* c2 = b.make_call("sub_x8_diff", a3, 3u, CType::void_t());
    c2->call_sig = b.make_func_sig(CType::void_t(), p3, 3u, false, true, false, 0u);

    CStmt* stmts[2] = {b.make_expr_stmt(c1), b.make_expr_stmt(c2)};
    CFuncAst fn{};
    fn.name = "mixed_x8_arities";
    fn.ret_type = CType::void_t();
    fn.params = params_decl;
    fn.param_count = 2u;
    fn.body = b.make_block(stmts, 2u);
    CPrinterOptions opts{};
    opts.emit_stdint_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.declaration_conflict && !pr.truncated);
    assert(contains(pr.text, "extern void sub_x8_diff();"));
    assert(contains(pr.text, "((__attribute__((swiftcall)) void (*)(void* __attribute__((swift_indirect_result)), uint64_t))(void*)sub_x8_diff)(p, x);"));
    assert(contains(pr.text, "((__attribute__((swiftcall)) void (*)(void* __attribute__((swift_indirect_result)), uint64_t, uint64_t))(void*)sub_x8_diff)(p, x, 1);"));
    assert(check_c_syntax_gnu11(pr.text));
  }

  // 3. Negative (fail-closed): non-X8 conflicting prototyped signatures must
  //    still be rejected with declaration_conflict.
  {
    hex::Arena arena;
    init_arena(buf, sizeof(buf), arena);
    CAstBuilder b(&arena);
    CDecl params_decl[1] = {b.make_decl("x", u64)};
    CType p1[1] = {u64};
    CExpr* a1[1] = {b.make_var("x", u64)};
    CExpr* c1 = b.make_call("sub_conflict", a1, 1u, u64);
    c1->call_sig = b.make_func_sig(u64, p1, 1u, true, false, false, 0u);

    CType p2[2] = {u64, u64};
    CExpr* a2[2] = {b.make_var("x", u64), b.make_const_int(1ULL, u64)};
    CExpr* c2 = b.make_call("sub_conflict", a2, 2u, u64);
    c2->call_sig = b.make_func_sig(u64, p2, 2u, true, false, false, 0u);

    CStmt* stmts[2] = {b.make_expr_stmt(c1), b.make_expr_stmt(c2)};
    CFuncAst fn{};
    fn.name = "conflicting_varargs_fail_closed";
    fn.ret_type = CType::void_t();
    fn.params = params_decl;
    fn.param_count = 1u;
    fn.body = b.make_block(stmts, 2u);
    CPrinterOptions opts{};
    opts.emit_stdint_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }
}


static size_t count_occurrences(const char* haystack, const char* needle) {
  if (!haystack || !needle || !*needle) return 0u;
  size_t count = 0u;
  const size_t nlen = std::strlen(needle);
  for (const char* pos = std::strstr(haystack, needle); pos != nullptr;
       pos = std::strstr(pos + nlen, needle)) {
    ++count;
  }
  return count;
}

static void test_resume_general_per_occurrence_continuation_ids() {
  std::vector<uint8_t> buf(256u * 1024u);
  hex::Arena arena;
  init_arena(buf.data(), buf.size(), arena);
  CAstBuilder b(&arena);
  const CType u64 = CType::u(64u);

  CDecl params[4]{};
  params[0].name = "cond"; params[0].type = u64;
  params[1].name = "a";    params[1].type = u64;
  params[2].name = "b";    params[2].type = u64;
  params[3].name = "c";    params[3].type = u64;

  CDecl locals[1]{};
  locals[0].name = "r"; locals[0].type = u64;

  // Shared non-tail call expression (simulates structurer tail-duplication of the same CResumeSite).
  CExpr* arg_a[1] = {b.make_var("a", u64)};
  CExpr* call_work = b.make_call("sub_work", arg_a, 1u, u64);
  CExpr* arg_r[1] = {b.make_var("r", u64)};
  CExpr* call_tail = b.make_call("sub_tail", arg_r, 1u, u64);

  CResumeSite sites[2]{};
  sites[0].call = call_work;
  sites[0].is_tail = false;
  sites[0].gp_arg_count = 1u;
  sites[1].call = call_tail;
  sites[1].is_tail = true;
  sites[1].gp_arg_count = 1u;

  // Branch 1 (then): only `a` is live across call_work, then either returns r + a or tail-calls.
  CStmt* then_call = b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ);
  CStmt* then_tail_if = b.make_if(
      b.make_var("r", u64),
      b.make_return(b.make_binary(CBIN_ADD, b.make_var("r", u64), b.make_var("a", u64))),
      b.make_return(call_tail));
  CStmt* then_stmts[2] = {then_call, then_tail_if};

  // Branch 2 (else): both `b` and `c` are live across the second occurrence of call_work, then
  // returns r + b + c or tail-calls the second occurrence of call_tail.
  CStmt* else_call = b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ);
  CStmt* else_sum = b.make_return(b.make_binary(
      CBIN_ADD,
      b.make_binary(CBIN_ADD, b.make_var("r", u64), b.make_var("b", u64)),
      b.make_var("c", u64)));
  CStmt* else_tail_if = b.make_if(b.make_var("r", u64), else_sum, b.make_return(call_tail));
  CStmt* else_stmts[2] = {else_call, else_tail_if};

  CStmt* root_if = b.make_if(
      b.make_var("cond", u64),
      b.make_block(then_stmts, 2u),
      b.make_block(else_stmts, 2u));
  CStmt* body_stmts[1] = {root_if};

  CFuncAst fn{};
  fn.name = "resume_general_dup_sites";
  fn.ret_type = u64;
  fn.params = params;
  fn.param_count = 4u;
  fn.locals = locals;
  fn.local_count = 1u;
  fn.body = b.make_block(body_stmts, 1u);
  fn.resume_sites = sites;
  fn.resume_count = 2u;
  fn.resume_bytes = 64u;
  fn.resume_saved_gp = (1u << 19) | (1u << 20);  // 2 spill slots (x19, x20)
  fn.resume_saved_off[0] = 32u;
  fn.resume_saved_off[1] = 24u;
  fn.resume_general = true;

  CPrinterOptions opts{};
  opts.emit_decls_at_top = true;
  opts.emit_function_header = true;
  opts.emit_stdint_header = true;
  const auto pr = print_c_function(arena, fn, opts);
  assert(pr.ok && !pr.declaration_conflict);
  const char* txt = pr.text;

  // Four emitted call occurrences: #1 (then work, non-tail), #2 (then tail),
  // #3 (else work, non-tail), #4 (else tail).
  assert(contains(txt, "cmp x12,#1"));
  assert(contains(txt, "cmp x12,#2"));
  assert(contains(txt, "cmp x12,#3"));
  assert(contains(txt, "cmp x12,#4"));
  assert(!contains(txt, "cmp x12,#5"));
  assert(contains(txt, "case 1: goto hex_resume_1;"));
  assert(contains(txt, "case 3: goto hex_resume_3;"));
  assert(!contains(txt, "case 2:"));
  assert(!contains(txt, "case 4:"));
  assert(count_occurrences(txt, "hex_resume_1: ;") == 1u);
  assert(count_occurrences(txt, "hex_resume_3: ;") == 1u);
  assert(!contains(txt, "hex_resume_2: ;"));
  assert(!contains(txt, "hex_resume_4: ;"));

  // Distinct per-occurrence spill sets: occurrence #1 spills only `a` (slot 28),
  // while occurrence #3 spills both `b` and `c` (slots 28 and 29).
  assert(contains(txt, "hex_bank[28] = (uint64_t)(a);"));
  assert(contains(txt, "hex_bank[28] = (uint64_t)(b);"));
  assert(contains(txt, "hex_bank[29] = (uint64_t)(c);"));
}

static void test_resume_general_per_occurrence_negative_guards() {
  const CType u64 = CType::u(64u);

  // Neg 1: Second occurrence of duplicated non-tail site has 2 live vars (b, c),
  // exceeding max_live_slots == 1 (only x19 saved) -> must fail closed.
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[4]{};
    params[0].name = "cond"; params[0].type = u64;
    params[1].name = "a";    params[1].type = u64;
    params[2].name = "b";    params[2].type = u64;
    params[3].name = "c";    params[3].type = u64;
    CDecl locals[1]{};
    locals[0].name = "r"; locals[0].type = u64;

    CExpr* arg_a[1] = {b.make_var("a", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].is_tail = false;
    sites[0].gp_arg_count = 1u;

    CStmt* then_stmts[2] = {
        b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_binary(CBIN_ADD, b.make_var("r", u64), b.make_var("a", u64))),
    };
    CStmt* else_stmts[2] = {
        b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_binary(
            CBIN_ADD,
            b.make_binary(CBIN_ADD, b.make_var("r", u64), b.make_var("b", u64)),
            b.make_var("c", u64))),
    };
    CStmt* body_stmts[1] = {
        b.make_if(b.make_var("cond", u64), b.make_block(then_stmts, 2u), b.make_block(else_stmts, 2u)),
    };
    CFuncAst fn{};
    fn.name = "resume_general_dup_spill_overflow";
    fn.ret_type = u64;
    fn.params = params;
    fn.param_count = 4u;
    fn.locals = locals;
    fn.local_count = 1u;
    fn.body = b.make_block(body_stmts, 1u);
    fn.resume_sites = sites;
    fn.resume_count = 1u;
    fn.resume_bytes = 64u;
    fn.resume_saved_gp = (1u << 19);  // Only 1 spill slot -> else occurrence needs 2!
    fn.resume_saved_off[0] = 32u;
    fn.resume_general = true;

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }

  // Neg 2: forward_opaque_result with a duplicated site (resume_emit_total_ == 2 != 1)
  // -> must fail closed.
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[2]{};
    params[0].name = "cond"; params[0].type = u64;
    params[1].name = "a";    params[1].type = u64;

    CExpr* arg_a[1] = {b.make_var("a", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].is_tail = false;
    sites[0].gp_arg_count = 1u;

    CStmt* then_stmts[1] = {b.make_expr_stmt(call_work)};
    CStmt* else_stmts[1] = {b.make_expr_stmt(call_work)};
    CStmt* body_stmts[1] = {
        b.make_if(b.make_var("cond", u64), b.make_block(then_stmts, 1u), b.make_block(else_stmts, 1u)),
    };
    CFuncAst fn{};
    fn.name = "resume_general_dup_opaque_reject";
    fn.ret_type = CType::void_t();
    fn.params = params;
    fn.param_count = 2u;
    fn.body = b.make_block(body_stmts, 1u);
    fn.resume_sites = sites;
    fn.resume_count = 1u;
    fn.resume_bytes = 64u;
    fn.resume_saved_gp = (1u << 19);
    fn.resume_saved_off[0] = 32u;
    fn.resume_general = true;

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    opts.forward_opaque_result = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }

  // Neg 3: resume_id call inside CSTMT_FOR init (else_body) cannot be emitted by emit_for_init
  // -> must fail closed.
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a"; params[0].type = u64;
    CDecl locals[1]{};
    locals[0].name = "i"; locals[0].type = u64;

    CExpr* arg_a[1] = {b.make_var("a", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].is_tail = false;
    sites[0].gp_arg_count = 1u;

    CStmt* for_init = b.make_assign(b.make_var("i", u64), call_work, CASSIGN_EQ);
    CStmt* for_stmt = b.make_for(
        for_init,
        b.make_var("i", u64),
        b.make_assign_expr(CASSIGN_EQ, b.make_var("i", u64), b.make_const_int(0ULL)),
        b.make_block(nullptr, 0u));
    CStmt* body_stmts[2] = {for_stmt, b.make_return(b.make_var("i", u64))};

    CFuncAst fn{};
    fn.name = "resume_general_for_init_call_reject";
    fn.ret_type = u64;
    fn.params = params;
    fn.param_count = 1u;
    fn.locals = locals;
    fn.local_count = 1u;
    fn.body = b.make_block(body_stmts, 2u);
    fn.resume_sites = sites;
    fn.resume_count = 1u;
    fn.resume_bytes = 64u;
    fn.resume_saved_gp = (1u << 19);
    fn.resume_saved_off[0] = 32u;
    fn.resume_general = true;

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }
}


// #10016 (R13 Wave 2 Agent E): plan_resumes_x8_general & emit_resume_call coverage:
// CSTMT_FOR body resume pass vs init/step resume reject, depth > 96 pass,
// vars > 512 pass, pure CEXPR_BIT_CAST local init pass vs live-across-call 128-bit
// local reject, and hex_ret_f32x2_t return capture pass vs live-across-call reject.
static void test_resume_x8_general_r13_wave2() {
  const CType u64 = CType::u(64u);
  const CType u128 = CType::u(128u);
  const CType f32 = CType::f(32u);
  const CType vec128 = CType::custom(hex::StringView("hex_vec128_t", 12u), 128u);
  const CType ret_f32x2 = CType::custom(hex::StringView("hex_ret_f32x2_t", 15u), 64u);

  auto init_x8_fn = [](CFuncAst& fn) {
    fn.resume_x8_general = true;
    fn.resume_bytes = 96u;
    fn.resume_pair_count = 2u;
    fn.resume_pairs[0][0] = 19u; fn.resume_pairs[0][1] = 20u; fn.resume_pair_offs[0] = 64u;
    fn.resume_pairs[1][0] = 21u; fn.resume_pairs[1][1] = 22u; fn.resume_pair_offs[1] = 48u;
  };

  // Pos 1: CSTMT_FOR with resume call in body succeeds and spills loop vars (i, n, acc).
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "n"; params[0].type = u64;
    CDecl locals[3]{};
    locals[0].name = "i"; locals[0].type = u64;
    locals[1].name = "acc"; locals[1].type = u64;
    locals[2].name = "r"; locals[2].type = u64;

    CExpr* arg_i[1] = {b.make_var("i", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_i, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CStmt* loop_stmts[2] = {
        b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ),
        b.make_assign(b.make_var("acc", u64),
                      b.make_binary(CBIN_ADD, b.make_var("acc", u64), b.make_var("r", u64)),
                      CASSIGN_EQ),
    };
    CStmt* for_stmt = b.make_for(
        b.make_assign(b.make_var("i", u64), b.make_const_int(0ULL), CASSIGN_EQ),
        b.make_compare(CCMP_LT, b.make_var("i", u64), b.make_var("n", u64)),
        b.make_assign_expr(CASSIGN_EQ, b.make_var("i", u64),
                           b.make_binary(CBIN_ADD, b.make_var("i", u64), b.make_const_int(1ULL))),
        b.make_block(loop_stmts, 2u));
    CStmt* body_stmts[3] = {
        b.make_assign(b.make_var("acc", u64), b.make_const_int(0ULL), CASSIGN_EQ),
        for_stmt,
        b.make_return(b.make_var("acc", u64)),
    };

    CFuncAst fn{};
    fn.name = "resume_x8_for_body_pass";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 3u;
    fn.body = b.make_block(body_stmts, 3u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.declaration_conflict);
    const std::string out(pr.text, pr.text_len);
    assert(out.find("for (i = 0") != std::string::npos);
    assert(out.find("hex_resume_1:") != std::string::npos);
    assert(out.find("= (uint64_t)(n);") != std::string::npos);
    assert(out.find("= (uint64_t)(i);") != std::string::npos);
    assert(out.find("= (uint64_t)(acc);") != std::string::npos);
  }

  // Neg 1: CSTMT_FOR with resume call in init must fail closed.
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "n"; params[0].type = u64;
    CDecl locals[1]{};
    locals[0].name = "i"; locals[0].type = u64;

    CExpr* arg_n[1] = {b.make_var("n", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_n, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CStmt* for_stmt = b.make_for(
        b.make_assign(b.make_var("i", u64), call_work, CASSIGN_EQ),
        b.make_compare(CCMP_LT, b.make_var("i", u64), b.make_var("n", u64)),
        b.make_assign_expr(CASSIGN_EQ, b.make_var("i", u64),
                           b.make_binary(CBIN_ADD, b.make_var("i", u64), b.make_const_int(1ULL))),
        b.make_block(nullptr, 0u));
    CStmt* body_stmts[2] = {for_stmt, b.make_return(b.make_var("i", u64))};

    CFuncAst fn{};
    fn.name = "resume_x8_for_init_reject";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 1u;
    fn.body = b.make_block(body_stmts, 2u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }

  // Neg 2: CSTMT_FOR with resume call in step must fail closed.
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "n"; params[0].type = u64;
    CDecl locals[1]{};
    locals[0].name = "i"; locals[0].type = u64;

    CExpr* arg_i[1] = {b.make_var("i", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_i, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CStmt* for_stmt = b.make_for(
        b.make_assign(b.make_var("i", u64), b.make_const_int(0ULL), CASSIGN_EQ),
        b.make_compare(CCMP_LT, b.make_var("i", u64), b.make_var("n", u64)),
        b.make_assign_expr(CASSIGN_EQ, b.make_var("i", u64), call_work),
        b.make_block(nullptr, 0u));
    CStmt* body_stmts[2] = {for_stmt, b.make_return(b.make_var("i", u64))};

    CFuncAst fn{};
    fn.name = "resume_x8_for_step_reject";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 1u;
    fn.body = b.make_block(body_stmts, 2u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }

  // Pos 2: AST depth > 96 (105-deep else-if chain) succeeds in plan_resumes_x8_general.
  {
    std::vector<uint8_t> buf(512u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "x"; params[0].type = u64;
    CDecl locals[1]{};
    locals[0].name = "r"; locals[0].type = u64;

    CExpr* arg_x[1] = {b.make_var("x", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_x, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CStmt* leaf_stmts[2] = {
        b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_var("r", u64)),
    };
    CStmt* cur = b.make_block(leaf_stmts, 2u);
    for (uint32_t d = 0u; d < 105u; ++d) {
      CStmt* then_stmts[1] = {b.make_return(b.make_const_int(d))};
      cur = b.make_if(b.make_compare(CCMP_EQ, b.make_var("x", u64), b.make_const_int(d)),
                      b.make_block(then_stmts, 1u), cur);
    }

    CFuncAst fn{};
    fn.name = "resume_x8_depth_over_96_pass";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 1u;
    fn.body = cur;
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.declaration_conflict);
    const std::string out(pr.text, pr.text_len);
    assert(out.find("hex_resume_1:") != std::string::npos);
  }

  // Pos 3: vars > 512 (550 locals + 1 param = 551) succeeds and spills high-index local.
  {
    std::vector<uint8_t> buf(1024u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a"; params[0].type = u64;
    std::vector<std::string> names(550u);
    std::vector<CDecl> locals(550u);
    for (uint32_t i = 0u; i < 550u; ++i) {
      names[i] = "v" + std::to_string(i);
      locals[i].name = hex::StringView(names[i].c_str(), names[i].size());
      locals[i].type = u64;
    }

    CExpr* arg_a[1] = {b.make_var("a", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CStmt* body_stmts[3] = {
        b.make_assign(b.make_var(locals[549].name, u64), b.make_var("a", u64), CASSIGN_EQ),
        b.make_assign(b.make_var(locals[0].name, u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_binary(CBIN_ADD, b.make_var(locals[0].name, u64),
                                    b.make_var(locals[549].name, u64))),
    };

    CFuncAst fn{};
    fn.name = "resume_x8_vars_over_512_pass";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals.data(); fn.local_count = 550u;
    fn.body = b.make_block(body_stmts, 3u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.declaration_conflict);
    const std::string out(pr.text, pr.text_len);
    assert(out.find("hex_resume_1:") != std::string::npos);
    assert(out.find("= (uint64_t)(v549);") != std::string::npos);
  }

  // Pos 4: pure CEXPR_BIT_CAST local init from visible hex_vec128_t param (dead across call)
  // succeeds and defers initialization until after switch(hex_resume_pc).
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[2]{};
    params[0].name = "a0"; params[0].type = u64;
    params[1].name = "a1_q"; params[1].type = vec128;
    CDecl locals[2]{};
    locals[0].name = "a1";
    locals[0].type = u128;
    locals[0].init = b.make_bit_cast(u128, b.make_var("a1_q", vec128), 0ULL, kNoVal);
    locals[1].name = "lo";
    locals[1].type = u64;

    CExpr* arg_lo[1] = {b.make_var("lo", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_lo, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CStmt* body_stmts[3] = {
        b.make_assign(b.make_var("lo", u64), b.make_cast(u64, b.make_var("a1", u128)), CASSIGN_EQ),
        b.make_assign(b.make_var("lo", u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_var("lo", u64)),
    };

    CFuncAst fn{};
    fn.name = "resume_x8_bitcast_init_pass";
    fn.ret_type = u64;
    fn.arm64_vec128_typedef = true;
    fn.params = params; fn.param_count = 2u;
    fn.locals = locals; fn.local_count = 2u;
    fn.body = b.make_block(body_stmts, 3u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.declaration_conflict);
    const std::string out(pr.text, pr.text_len);
    const size_t sw_pos = out.find("switch (hex_resume_pc)");
    const size_t init_pos = out.find("a1 = ");
    assert(sw_pos != std::string::npos && init_pos != std::string::npos && init_pos > sw_pos);
  }

  // Neg 3: non-spillable hex_vec128_t local with CEXPR_BIT_CAST init live across resume call must fail closed.
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[2]{};
    params[0].name = "a0"; params[0].type = u64;
    params[1].name = "a1_q"; params[1].type = vec128;
    CDecl locals[2]{};
    locals[0].name = "a1";
    locals[0].type = vec128;
    locals[0].init = b.make_bit_cast(vec128, b.make_var("a1_q", vec128), 0ULL, kNoVal);
    locals[1].name = "r";
    locals[1].type = u64;

    CExpr* arg_a0[1] = {b.make_var("a0", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CStmt* body_stmts[2] = {
        b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_binary(CBIN_ADD, b.make_var("r", u64),
                                    b.make_cast(u64, b.make_bit_cast(u128, b.make_var("a1", vec128), 0ULL, kNoVal)))),
    };

    CFuncAst fn{};
    fn.name = "resume_x8_bitcast_vec128_live_reject";
    fn.ret_type = u64;
    fn.arm64_vec128_typedef = true;
    fn.params = params; fn.param_count = 2u;
    fn.locals = locals; fn.local_count = 2u;
    fn.body = b.make_block(body_stmts, 2u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }

  // Pos 5: hex_ret_f32x2_t return capture copies 4B from hex_bank[22] and 4B from hex_bank[24].
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a"; params[0].type = u64;
    CDecl locals[1]{};
    locals[0].name = "pair"; locals[0].type = ret_f32x2;

    CExpr* arg_a[1] = {b.make_var("a", u64)};
    CExpr* call_pair = b.make_call("sub_pair", arg_a, 1u, ret_f32x2);
    CResumeSite sites[1]{};
    sites[0].call = call_pair;
    sites[0].gp_arg_count = 1u;

    CStmt* body_stmts[2] = {
        b.make_assign(b.make_var("pair", ret_f32x2), call_pair, CASSIGN_EQ),
        b.make_return(b.make_binary(CBIN_ADD,
                                    b.make_field(b.make_var("pair", ret_f32x2), "f0", false, f32),
                                    b.make_field(b.make_var("pair", ret_f32x2), "f1", false, f32))),
    };

    CFuncAst fn{};
    fn.name = "resume_x8_f32x2_ret_pass";
    fn.ret_type = f32;
    fn.arm64_ret_typedef_mask = kRetTypedefF32x2;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 1u;
    fn.body = b.make_block(body_stmts, 2u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.declaration_conflict);
    const std::string out(pr.text, pr.text_len);
    assert(out.find("__builtin_memcpy(&pair.f0, &hex_bank[22], 4);") != std::string::npos);
    assert(out.find("__builtin_memcpy(&pair.f1, &hex_bank[24], 4);") != std::string::npos);
  }

  // Neg 4: hex_ret_f32x2_t local live across a second resume call must fail closed.
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a"; params[0].type = u64;
    CDecl locals[1]{};
    locals[0].name = "pair"; locals[0].type = ret_f32x2;

    CExpr* arg_a1[1] = {b.make_var("a", u64)};
    CExpr* call_pair = b.make_call("sub_pair", arg_a1, 1u, ret_f32x2);
    CExpr* arg_a2[1] = {b.make_var("a", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a2, 1u, u64);
    CResumeSite sites[2]{};
    sites[0].call = call_pair; sites[0].gp_arg_count = 1u;
    sites[1].call = call_work; sites[1].gp_arg_count = 1u;

    CStmt* body_stmts[3] = {
        b.make_assign(b.make_var("pair", ret_f32x2), call_pair, CASSIGN_EQ),
        b.make_expr_stmt(call_work),
        b.make_return(b.make_field(b.make_var("pair", ret_f32x2), "f0", false, f32)),
    };

    CFuncAst fn{};
    fn.name = "resume_x8_f32x2_live_reject";
    fn.ret_type = f32;
    fn.arm64_ret_typedef_mask = kRetTypedefF32x2;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 1u;
    fn.body = b.make_block(body_stmts, 3u);
    fn.resume_sites = sites; fn.resume_count = 2u;
    init_x8_fn(fn);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }
}

static void test_resume_general_r13_c_512vars_extra_spills_and_extra_gp() {
  const CType u64 = CType::u(64u);
  const CType u32 = CType::u(32u);

  // Pos 1: > 64 locals (1 param + 70 locals = 71 total) with v68 live across BL.
  {
    std::vector<uint8_t> buf(512u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a"; params[0].type = u64;
    static char local_names[70][8];
    CDecl locals[70]{};
    for (uint32_t i = 0u; i < 70u; ++i) {
      std::snprintf(local_names[i], sizeof(local_names[i]), "v%u", i);
      locals[i].name = hex::StringView(local_names[i], std::strlen(local_names[i]));
      locals[i].type = u64;
    }
    CExpr* arg_a[1] = {b.make_var("a", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].is_tail = false;
    sites[0].gp_arg_count = 1u;

    CStmt* body_stmts[3] = {
        b.make_assign(b.make_var("v68", u64), b.make_var("a", u64), CASSIGN_EQ),
        b.make_assign(b.make_var("v69", u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_binary(CBIN_ADD, b.make_var("v69", u64), b.make_var("v68", u64))),
    };
    CFuncAst fn{};
    fn.name = "resume_general_71_vars";
    fn.ret_type = u64;
    fn.params = params;
    fn.param_count = 1u;
    fn.locals = locals;
    fn.local_count = 70u;
    fn.body = b.make_block(body_stmts, 3u);
    fn.resume_sites = sites;
    fn.resume_count = 1u;
    fn.resume_bytes = 64u;
    fn.resume_saved_gp = (1u << 19);
    fn.resume_saved_off[0] = 32u;
    fn.resume_general = true;

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.declaration_conflict);
    assert(contains(pr.text, "hex_bank[28] = (uint64_t)(v68);"));
    assert(contains(pr.text, "v68 = (uint64_t)hex_bank[28];"));
  }

  // Neg 1: > 512 total vars (1 param + 512 locals = 513) -> must fail closed.
  {
    std::vector<uint8_t> buf(1024u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a"; params[0].type = u64;
    static char big_names[512][8];
    std::vector<CDecl> locals(512u);
    for (uint32_t i = 0u; i < 512u; ++i) {
      std::snprintf(big_names[i], sizeof(big_names[i]), "v%u", i);
      locals[i].name = hex::StringView(big_names[i], std::strlen(big_names[i]));
      locals[i].type = u64;
    }
    CExpr* arg_a[1] = {b.make_var("a", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].is_tail = false;
    sites[0].gp_arg_count = 1u;

    CStmt* body_stmts[2] = {
        b.make_assign(b.make_var("v0", u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_var("v0", u64)),
    };
    CFuncAst fn{};
    fn.name = "resume_general_513_vars_reject";
    fn.ret_type = u64;
    fn.params = params;
    fn.param_count = 1u;
    fn.locals = locals.data();
    fn.local_count = 512u;
    fn.body = b.make_block(body_stmts, 2u);
    fn.resume_sites = sites;
    fn.resume_count = 1u;
    fn.resume_bytes = 64u;
    fn.resume_saved_gp = (1u << 19);
    fn.resume_saved_off[0] = 32u;
    fn.resume_general = true;

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }

  // Pos 2: resume_saved_gp == 0 with 3 live locals + resume_no_caller_stack +
  // forward_joined_result (1381 shape).
  // Neg 2: same with resume_no_caller_stack == false -> must fail closed.
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[3]{};
    params[0].name = "a"; params[0].type = u64;
    params[1].name = "b"; params[1].type = u64;
    params[2].name = "c"; params[2].type = u64;
    CDecl locals[1]{};
    locals[0].name = "r"; locals[0].type = u64;

    CExpr* arg_c[1] = {b.make_var("c", u64)};
    CExpr* call_chk = b.make_call("sub_chk", arg_c, 1u, u64);
    CExpr* args3[3] = {b.make_var("a", u64), b.make_var("b", u64), b.make_var("c", u64)};
    CExpr* call_hi = b.make_call("sub_hi", args3, 3u, u64);
    CResumeSite sites[2]{};
    sites[0].call = call_chk;
    sites[0].is_tail = false;
    sites[0].gp_arg_count = 1u;
    sites[1].call = call_hi;
    sites[1].is_tail = false;
    sites[1].gp_arg_count = 3u;

    CStmt* body_stmts[3] = {
        b.make_assign(b.make_var("r", u64), call_chk, CASSIGN_EQ),
        b.make_expr_stmt(call_hi),
        b.make_return(nullptr),
    };
    CFuncAst fn{};
    fn.name = mode == 0u ? "resume_general_no_saved_gp_extra_spill" : "resume_general_no_saved_gp_reject";
    fn.ret_type = CType::void_t();
    fn.params = params;
    fn.param_count = 3u;
    fn.locals = locals;
    fn.local_count = 1u;
    fn.body = b.make_block(body_stmts, 3u);
    fn.resume_sites = sites;
    fn.resume_count = 2u;
    fn.resume_bytes = 48u;
    fn.resume_saved_gp = 0u;
    fn.resume_no_caller_stack = (mode == 0u);
    fn.resume_general = true;

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    opts.forward_joined_result = true;
    const auto pr = print_c_function(arena, fn, opts);
    if (mode == 0u) {
      assert(pr.ok && !pr.declaration_conflict);
      assert(contains(pr.text, "sub sp, sp, #32"));
      assert(contains(pr.text, "*(uint64_t*)(stack_frame + 48) = (uint64_t)(a);"));
      assert(contains(pr.text, "*(uint64_t*)(stack_frame + 56) = (uint64_t)(b);"));
      assert(contains(pr.text, "*(uint64_t*)(stack_frame + 64) = (uint64_t)(c);"));
      assert(contains(pr.text, "2: ldp x0,x1,[sp]\\nldp q0,q1,[sp,#96]\\nldp q2,q3,[sp,#128]"));
      assert(contains(pr.text, "add sp, sp, #32"));
    } else {
      assert(!pr.ok && pr.declaration_conflict);
    }
  }

  // Pos 3: extra_gp_mask / extra_gp_exprs in plan_resumes_general.
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[2]{};
    params[0].name = "a"; params[0].type = u64;
    params[1].name = "b"; params[1].type = u64;
    CDecl locals[1]{};
    locals[0].name = "r"; locals[0].type = u64;

    CExpr* arg_a[1] = {b.make_var("a", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].is_tail = false;
    sites[0].gp_arg_count = 1u;
    sites[0].arg_u32_mask = (1u << 3);
    sites[0].extra_gp_mask = static_cast<uint8_t>((1u << 3) | (1u << 4) | (1u << 5));
    sites[0].extra_gp_exprs[3] = b.make_const_int(1u, u32);
    sites[0].extra_gp_exprs[4] = b.make_const_int(0u, u64);
    sites[0].extra_gp_exprs[5] = b.make_var("b", u64);

    CStmt* body_stmts[2] = {
        b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_var("r", u64)),
    };
    CFuncAst fn{};
    fn.name = "resume_general_extra_gp_lanes";
    fn.ret_type = u64;
    fn.params = params;
    fn.param_count = 2u;
    fn.locals = locals;
    fn.local_count = 1u;
    fn.body = b.make_block(body_stmts, 2u);
    fn.resume_sites = sites;
    fn.resume_count = 1u;
    fn.resume_bytes = 64u;
    fn.resume_saved_gp = (1u << 19);
    fn.resume_saved_off[0] = 32u;
    fn.resume_general = true;

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.declaration_conflict);
    assert(contains(pr.text, "hex_bank[3] = (uint64_t)(uint32_t)("));
    assert(contains(pr.text, "hex_bank[4] = (uint64_t)("));
    assert(contains(pr.text, "hex_bank[5] = (uint64_t)(b);"));
  }
}

static void test_resume_r14_agent_p_fixes() {
  const CType u64 = CType::u(64u);
  const CType u128 = CType::u(128u);
  const CType s128 = CType::i(128u);
  const CType f32 = CType::f(32u);
  const CType f64 = CType::f(64u);
  const CType vec128 = CType::custom(hex::StringView("hex_vec128_t", 12u), 128u);
  const CType ret_f64x4 = CType::custom(hex::StringView("hex_ret_f64x4_t", 15u), 256u);
  const CType ret_f32x3 = CType::custom(hex::StringView("hex_ret_f32x3_t", 15u), 96u);
  const CType ret_v128x2 = CType::custom(hex::StringView("hex_ret_v128x2_t", 16u), 256u);

  auto init_x8_fn = [](CFuncAst& fn, bool ncs) {
    fn.resume_x8_general = true;
    fn.resume_no_caller_stack = ncs;
    fn.resume_bytes = 96u;
    fn.resume_pair_count = 1u;
    fn.resume_pairs[0][0] = 20u; fn.resume_pairs[0][1] = 19u; fn.resume_pair_offs[0] = 64u;
  };

  // --- Fix P-D Pos 1: unsigned __int128 live across resume call (straddling bank/stack boundary) ---
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    CDecl locals[3]{};
    locals[0].name = "k"; locals[0].type = u64;
    locals[1].name = "w"; locals[1].type = u128;
    locals[2].name = "r"; locals[2].type = u64;

    CExpr* arg_a0[1] = {b.make_var("a0", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CStmt* stmts[4] = {
        b.make_assign(b.make_var("k", u64), b.make_var("a0", u64), CASSIGN_EQ),
        b.make_assign(b.make_var("w", u128), b.make_cast(u128, b.make_var("a0", u64)), CASSIGN_EQ),
        b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_binary(CBIN_ADD,
            b.make_binary(CBIN_ADD, b.make_var("r", u64), b.make_var("k", u64)),
            b.make_cast(u64, b.make_var("w", u128)))),
    };
    CFuncAst fn{};
    fn.name = "r14_p_u128_spill_straddle";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 3u;
    fn.body = b.make_block(stmts, 4u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn, true);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.declaration_conflict);
    // k takes slot 0 (bank[12]); w takes slot 1 (bank[13]) + slot 2 (stack_frame + 96).
    assert(contains(pr.text, "hex_bank[13] = (uint64_t)(unsigned __int128)(w);"));
    assert(contains(pr.text, "*(uint64_t*)(stack_frame + 96) = (uint64_t)((unsigned __int128)(w) >> 64);"));
    assert(contains(pr.text, "w = (unsigned __int128)(((unsigned __int128)((*(uint64_t*)(stack_frame + 96))) << 64) | (unsigned __int128)(hex_bank[13]));"));
  }

  // --- Fix P-D Pos 2: signed __int128 live across resume call ---
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    CDecl locals[2]{};
    locals[0].name = "sw"; locals[0].type = s128;
    locals[1].name = "r"; locals[1].type = u64;

    CExpr* arg_a0[1] = {b.make_var("a0", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CStmt* stmts[3] = {
        b.make_assign(b.make_var("sw", s128), b.make_cast(s128, b.make_var("a0", u64)), CASSIGN_EQ),
        b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_binary(CBIN_ADD, b.make_var("r", u64), b.make_cast(u64, b.make_var("sw", s128)))),
    };
    CFuncAst fn{};
    fn.name = "r14_p_s128_spill";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 2u;
    fn.body = b.make_block(stmts, 3u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn, true);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.declaration_conflict);
    assert(contains(pr.text, "hex_bank[12] = (uint64_t)(unsigned __int128)(sw);"));
    assert(contains(pr.text, "hex_bank[13] = (uint64_t)((unsigned __int128)(sw) >> 64);"));
    assert(contains(pr.text, "sw = (__int128)(((unsigned __int128)(hex_bank[13]) << 64) | (unsigned __int128)(hex_bank[12]));"));
  }

  // --- Fix P-D Neg 1: ncs=0 with 128-bit spill exceeding usable_reg_spills (4004 guard) ---
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    CDecl locals[3]{};
    locals[0].name = "k"; locals[0].type = u64;
    locals[1].name = "w"; locals[1].type = u128;
    locals[2].name = "r"; locals[2].type = u64;

    CExpr* arg_a0[1] = {b.make_var("a0", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CStmt* stmts[4] = {
        b.make_assign(b.make_var("k", u64), b.make_var("a0", u64), CASSIGN_EQ),
        b.make_assign(b.make_var("w", u128), b.make_cast(u128, b.make_var("a0", u64)), CASSIGN_EQ),
        b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_binary(CBIN_ADD,
            b.make_binary(CBIN_ADD, b.make_var("r", u64), b.make_var("k", u64)),
            b.make_cast(u64, b.make_var("w", u128)))),
    };
    CFuncAst fn{};
    fn.name = "r14_p_u128_ncs0_reject";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 3u;
    fn.body = b.make_block(stmts, 4u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn, false);  // usable_reg_spills = 2, needs 3 slots -> must fail closed!

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }

  // --- Fix P-E Pos 1: > 32 live spill slots (40 vars) with ncs=1 succeeds ---
  {
    std::vector<uint8_t> buf(512u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    static char names40[41][8];
    CDecl locals[41]{};
    for (uint32_t i = 0u; i < 40u; ++i) {
      std::snprintf(names40[i], sizeof(names40[i]), "v%u", i);
      locals[i].name = hex::StringView(names40[i], std::strlen(names40[i]));
      locals[i].type = u64;
    }
    locals[40].name = "r"; locals[40].type = u64;

    CExpr* arg_a0[1] = {b.make_var("a0", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    std::vector<CStmt*> stmts;
    for (uint32_t i = 0u; i < 40u; ++i) {
      stmts.push_back(b.make_assign(
          b.make_var(locals[i].name, u64),
          b.make_binary(CBIN_ADD, b.make_var("a0", u64), b.make_const_int(i + 1u, u64)),
          CASSIGN_EQ));
    }
    stmts.push_back(b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ));
    CExpr* sum = b.make_var("r", u64);
    for (uint32_t i = 0u; i < 40u; ++i) {
      sum = b.make_binary(CBIN_ADD, sum, b.make_var(locals[i].name, u64));
    }
    stmts.push_back(b.make_return(sum));

    CFuncAst fn{};
    fn.name = "r14_p_40_spills_pass";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 41u;
    fn.body = b.make_block(stmts.data(), static_cast<uint32_t>(stmts.size()));
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn, true);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.declaration_conflict);
    assert(contains(pr.text, "*(uint64_t*)(stack_frame + 392) = (uint64_t)(v39);"));
  }

  // --- Fix P-E Neg 1: resume_bytes + extra_spill_bytes > 4080 must fail closed ---
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    CDecl locals[4]{};
    locals[0].name = "v0"; locals[0].type = u64;
    locals[1].name = "v1"; locals[1].type = u64;
    locals[2].name = "v2"; locals[2].type = u64;
    locals[3].name = "r"; locals[3].type = u64;

    CExpr* arg_a0[1] = {b.make_var("a0", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CStmt* stmts[5] = {
        b.make_assign(b.make_var("v0", u64), b.make_var("a0", u64), CASSIGN_EQ),
        b.make_assign(b.make_var("v1", u64), b.make_var("a0", u64), CASSIGN_EQ),
        b.make_assign(b.make_var("v2", u64), b.make_var("a0", u64), CASSIGN_EQ),
        b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_binary(CBIN_ADD, b.make_var("r", u64),
            b.make_binary(CBIN_ADD, b.make_var("v0", u64),
                b.make_binary(CBIN_ADD, b.make_var("v1", u64), b.make_var("v2", u64))))),
    };
    CFuncAst fn{};
    fn.name = "r14_p_frame_4080_overflow_reject";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 4u;
    fn.body = b.make_block(stmts, 5u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn, true);
    fn.resume_bytes = 4080u;  // 0 bytes headroom; 3 spills > 2 reg spills needs +16B -> 4096 > 4080!

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }

  // --- Fix P-C Pos 1 & 2: HFA/HVA return unpacking in plan_resumes_general ---
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    CDecl locals[5]{};
    locals[0].name = "rf4"; locals[0].type = ret_f64x4;
    locals[1].name = "rf3"; locals[1].type = ret_f32x3;
    locals[2].name = "rv2"; locals[2].type = ret_v128x2;
    locals[3].name = "dsum"; locals[3].type = f64;
    locals[4].name = "fsum"; locals[4].type = f32;

    CExpr* arg0[1] = {b.make_var("a0", u64)};
    CExpr* c0 = b.make_call("sub_f64x4", arg0, 1u, ret_f64x4);
    CExpr* arg1[1] = {b.make_var("a0", u64)};
    CExpr* c1 = b.make_call("sub_f32x3", arg1, 1u, ret_f32x3);
    CExpr* arg2[1] = {b.make_var("a0", u64)};
    CExpr* c2 = b.make_call("sub_v128x2", arg2, 1u, ret_v128x2);
    CResumeSite sites[3]{};
    sites[0].call = c0; sites[0].gp_arg_count = 1u;
    sites[1].call = c1; sites[1].gp_arg_count = 1u;
    sites[2].call = c2; sites[2].gp_arg_count = 1u;

    CStmt* stmts[6] = {
        b.make_assign(b.make_var("rf4", ret_f64x4), c0, CASSIGN_EQ),
        b.make_assign(b.make_var("dsum", f64),
            b.make_binary(CBIN_ADD,
                b.make_field(b.make_var("rf4", ret_f64x4), "f0", false, f64),
                b.make_field(b.make_var("rf4", ret_f64x4), "f3", false, f64)),
            CASSIGN_EQ),
        b.make_assign(b.make_var("rf3", ret_f32x3), c1, CASSIGN_EQ),
        b.make_assign(b.make_var("fsum", f32),
            b.make_field(b.make_var("rf3", ret_f32x3), "f2", false, f32), CASSIGN_EQ),
        b.make_assign(b.make_var("rv2", ret_v128x2), c2, CASSIGN_EQ),
        b.make_return(b.make_binary(CBIN_ADD, b.make_var("dsum", f64),
                                    b.make_cast(f64, b.make_var("fsum", f32)))),
    };
    CFuncAst fn{};
    fn.name = "r14_p_general_hfa_hva_pass";
    fn.ret_type = f64;
    fn.arm64_vec128_typedef = true;
    fn.arm64_ret_typedef_mask = kRetTypedefF64x4 | kRetTypedefF32x3 | kRetTypedefV128x2;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 5u;
    fn.body = b.make_block(stmts, 6u);
    fn.resume_sites = sites; fn.resume_count = 3u;
    fn.resume_bytes = 64u;
    fn.resume_saved_gp = (1u << 19) | (1u << 20) | (1u << 21);
    fn.resume_saved_off[0] = 32u;
    fn.resume_saved_off[1] = 24u;
    fn.resume_saved_off[2] = 16u;
    fn.resume_general = true;

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.ok && !pr.declaration_conflict);
    assert(contains(pr.text, "__builtin_memcpy(&rf4.f0, &hex_bank[12], 8);"));
    assert(contains(pr.text, "__builtin_memcpy(&rf4.f3, &hex_bank[18], 8);"));
    assert(contains(pr.text, "__builtin_memcpy(&rf3.f2, &hex_bank[16], 4);"));
    assert(contains(pr.text, "__builtin_memcpy(&rv2.v1, &hex_bank[14], 16);"));
  }

  // --- Fix P-C Neg 1: HFA local live across a subsequent resume call in plan_resumes_general -> reject ---
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    CDecl locals[1]{};
    locals[0].name = "rf4"; locals[0].type = ret_f64x4;

    CExpr* arg0[1] = {b.make_var("a0", u64)};
    CExpr* c0 = b.make_call("sub_f64x4", arg0, 1u, ret_f64x4);
    CExpr* arg1[1] = {b.make_var("a0", u64)};
    CExpr* c1 = b.make_call("sub_work", arg1, 1u, u64);
    CResumeSite sites[2]{};
    sites[0].call = c0; sites[0].gp_arg_count = 1u;
    sites[1].call = c1; sites[1].gp_arg_count = 1u;

    CStmt* stmts[3] = {
        b.make_assign(b.make_var("rf4", ret_f64x4), c0, CASSIGN_EQ),
        b.make_expr_stmt(c1),
        b.make_return(b.make_field(b.make_var("rf4", ret_f64x4), "f0", false, f64)),
    };
    CFuncAst fn{};
    fn.name = "r14_p_general_hfa_live_reject";
    fn.ret_type = f64;
    fn.arm64_ret_typedef_mask = kRetTypedefF64x4;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 1u;
    fn.body = b.make_block(stmts, 3u);
    fn.resume_sites = sites; fn.resume_count = 2u;
    fn.resume_bytes = 64u;
    fn.resume_saved_gp = (1u << 19);
    fn.resume_saved_off[0] = 32u;
    fn.resume_general = true;

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }

  // --- Fix P-B Pos 1: unsaved read-only x21 in x8_general (1821/3803 shape) ---
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[6]{};
    params[0].name = "a0"; params[0].type = u64;
    params[1].name = "in_x19"; params[1].type = u64;
    params[2].name = "in_x20"; params[2].type = u64;
    params[3].name = "in_x21"; params[3].type = u64;
    params[4].name = "in_x29"; params[4].type = u64;
    params[5].name = "in_x30"; params[5].type = u64;
    CDecl locals[1]{};
    locals[0].name = "r"; locals[0].type = u64;

    CExpr* arg0[1] = {b.make_var("a0", u64)};
    CExpr* c0 = b.make_call("sub_throw", arg0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = c0; sites[0].gp_arg_count = 1u;

    CStmt* stmts[2] = {
        b.make_assign(b.make_var("r", u64), c0, CASSIGN_EQ),
        b.make_return(b.make_binary(CBIN_ADD, b.make_var("r", u64), b.make_var("in_x21", u64))),
    };
    CFuncAst fn{};
    // Unsaved x21 (Swift swifterror) MUST fail closed (cannot be treated as immutable entry snapshot).
    fn.name = "r14_p_unsaved_x21_reject";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 6u;
    fn.locals = locals; fn.local_count = 1u;
    fn.body = b.make_block(stmts, 2u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    fn.arm64_stack_saved_gp = (1u << 19) | (1u << 20) | (1u << 21) | (3u << 29);
    init_x8_fn(fn, true);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(pr.declaration_conflict);
  }

  // --- Fix P-B Neg 1: mutated unsaved in_x21 (def_cnt > 0) -> reject ---
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[6]{};
    params[0].name = "a0"; params[0].type = u64;
    params[1].name = "in_x19"; params[1].type = u64;
    params[2].name = "in_x20"; params[2].type = u64;
    params[3].name = "in_x21"; params[3].type = u64;
    params[4].name = "in_x29"; params[4].type = u64;
    params[5].name = "in_x30"; params[5].type = u64;
    CDecl locals[1]{};
    locals[0].name = "r"; locals[0].type = u64;

    CExpr* arg0[1] = {b.make_var("a0", u64)};
    CExpr* c0 = b.make_call("sub_throw", arg0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = c0; sites[0].gp_arg_count = 1u;

    CStmt* stmts[3] = {
        b.make_assign(b.make_var("in_x21", u64), b.make_const_int(0ULL, u64), CASSIGN_EQ),
        b.make_assign(b.make_var("r", u64), c0, CASSIGN_EQ),
        b.make_return(b.make_var("r", u64)),
    };
    CFuncAst fn{};
    fn.name = "r14_p_unsaved_x21_mutated_reject";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 6u;
    fn.locals = locals; fn.local_count = 1u;
    fn.body = b.make_block(stmts, 3u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    fn.arm64_stack_saved_gp = (1u << 19) | (1u << 20) | (1u << 21) | (3u << 29);
    init_x8_fn(fn, true);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }

  // --- Fix P-B Neg 2: unsaved reg outside x19..x28 (x18) or unsaved FP (d8) -> reject ---
  for (unsigned kind = 0u; kind < 2u; ++kind) {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[6]{};
    params[0].name = "a0"; params[0].type = u64;
    params[1].name = "in_x19"; params[1].type = u64;
    params[2].name = "in_x20"; params[2].type = u64;
    params[3].name = "in_x29"; params[3].type = u64;
    params[4].name = "in_x30"; params[4].type = u64;
    params[5].name = kind == 0u ? "in_x18" : "in_v8";
    params[5].type = kind == 0u ? u64 : f64;
    CDecl locals[1]{};
    locals[0].name = "r"; locals[0].type = u64;

    CExpr* arg0[1] = {b.make_var("a0", u64)};
    CExpr* c0 = b.make_call("sub_work", arg0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = c0; sites[0].gp_arg_count = 1u;

    CStmt* stmts[2] = {
        b.make_assign(b.make_var("r", u64), c0, CASSIGN_EQ),
        b.make_return(b.make_var("r", u64)),
    };
    CFuncAst fn{};
    fn.name = kind == 0u ? "r14_p_unsaved_x18_reject" : "r14_p_unsaved_d8_reject";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 6u;
    fn.locals = locals; fn.local_count = 1u;
    fn.body = b.make_block(stmts, 2u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    fn.arm64_stack_saved_gp = (1u << 19) | (1u << 20) | (3u << 29) | (kind == 0u ? (1u << 18) : 0u);
    fn.arm64_stack_saved_fp = kind == 1u ? 1u : 0u;
    init_x8_fn(fn, true);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }

  // --- Fix P-F Pos 1 (640 emits > 512) & Neg 1 (2049 emits > 2048) ---
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    const uint32_t target_emits = mode == 0u ? 640u : 2049u;
    std::vector<uint8_t> buf(2u * 1024u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    CDecl locals[1]{};
    locals[0].name = "r"; locals[0].type = u64;

    CExpr* arg0[1] = {b.make_var("a0", u64)};
    CExpr* c0 = b.make_call("sub_work", arg0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = c0; sites[0].gp_arg_count = 1u;

    CStmt* call_stmt = b.make_assign(b.make_var("r", u64), c0, CASSIGN_EQ);
    std::vector<CStmt*> stmts(target_emits + 1u, call_stmt);
    stmts[target_emits] = b.make_return(b.make_var("r", u64));

    CFuncAst fn{};
    fn.name = mode == 0u ? "r14_p_emits_640_pass" : "r14_p_emits_2049_reject";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 1u;
    fn.body = b.make_block(stmts.data(), static_cast<uint32_t>(stmts.size()));
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn, true);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    if (mode == 0u) {
      assert(pr.ok && !pr.declaration_conflict);
      assert(contains(pr.text, "hex_resume_640: ;"));
    } else {
      assert(!pr.ok && pr.declaration_conflict);
    }
  }
}

static void test_r15_agent_p_fixes() {
  const CType u64 = CType::u(64u);
  const CType i32 = CType::i(32u);

  auto init_x8_fn = [](CFuncAst& fn, bool no_caller_stack) {
    fn.resume_x8_general = true;
    fn.resume_no_caller_stack = no_caller_stack;
    fn.resume_bytes = 64u;
    fn.resume_pair_count = 1u;
    fn.resume_pairs[0][0] = 20u;
    fn.resume_pairs[0][1] = 19u;
    fn.resume_pair_offs[0] = 32u;
  };

  // --- P-1920 Negative Control: c_printer.cpp:5534 must stay fail-closed on narrow GP param ---
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[7]{};
    for (uint32_t i = 0u; i < 7u; ++i) {
      char nb[4] = {'a', static_cast<char>('1' + i), '\0', '\0'};
      params[i].name = b.clone_str(hex::StringView(nb, 2u));
      params[i].type = (i == 6u) ? i32 : u64;
    }
    CExpr* args[1] = {b.make_var("a1", u64)};
    CExpr* call = b.make_call("sub_work", args, 1u, u64);
    call->restore_entry_gp = static_cast<uint8_t>(1u << 6);
    CStmt* stmts[1] = {b.make_return(call)};
    CFuncAst fn{};
    fn.name = "r15_p_1920_narrow_gp_reject";
    fn.ret_type = u64;
    fn.params = params;
    fn.param_count = 7u;
    fn.body = b.make_block(stmts, 1u);
    fn.arm64_x8_gp_inputs = static_cast<uint8_t>(1u << 6);
    fn.arm64_x8_gp_name = "hex_gp";
    fn.arm64_capture_x8 = true;
    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }

  // --- P-4833: kMaxVars 2048 -> 8192 (3000 pass, 8193 reject) ---
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    const uint32_t nlocals = mode == 0u ? 3000u : 8193u;
    std::vector<uint8_t> buf(4u * 1024u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    std::vector<CDecl> locals(nlocals);
    for (uint32_t i = 0u; i < nlocals; ++i) {
      char nb[16];
      const int n = std::snprintf(nb, sizeof(nb), "v%u", i);
      locals[i].name = b.clone_str(hex::StringView(nb, static_cast<size_t>(n)));
      locals[i].type = u64;
    }
    CExpr* arg0[1] = {b.make_var("a0", u64)};
    CExpr* c0 = b.make_call("sub_work", arg0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = c0; sites[0].gp_arg_count = 1u;
    CStmt* stmts[2] = {
        b.make_assign(b.make_var("v0", u64), c0, CASSIGN_EQ),
        b.make_return(b.make_var("v0", u64)),
    };
    CFuncAst fn{};
    fn.name = mode == 0u ? "r15_p_4833_vars_3000_pass" : "r15_p_4833_vars_8193_reject";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals.data(); fn.local_count = nlocals;
    fn.body = b.make_block(stmts, 2u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn, true);
    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    if (mode == 0u) {
      assert(pr.ok && !pr.declaration_conflict);
    } else {
      assert(!pr.ok && pr.declaration_conflict);
    }
  }

  // --- X-A (4877): kMaxSites/kMaxOccs 512 -> 1024 (600 pass, 1025 reject) ---
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    const uint32_t nsites = mode == 0u ? 600u : 1025u;
    std::vector<uint8_t> buf(4u * 1024u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    CDecl locals[1]{};
    locals[0].name = "r"; locals[0].type = u64;
    std::vector<CResumeSite> sites(nsites);
    std::vector<CStmt*> stmts(nsites + 1u);
    for (uint32_t i = 0u; i < nsites; ++i) {
      CExpr* arg0[1] = {b.make_var("a0", u64)};
      CExpr* ci = b.make_call("sub_work", arg0, 1u, u64);
      sites[i].call = ci;
      sites[i].gp_arg_count = 1u;
      stmts[i] = b.make_assign(b.make_var("r", u64), ci, CASSIGN_EQ);
    }
    stmts[nsites] = b.make_return(b.make_var("r", u64));
    CFuncAst fn{};
    fn.name = mode == 0u ? "r15_x_a_sites_600_pass" : "r15_x_a_sites_1025_reject";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 1u;
    fn.body = b.make_block(stmts.data(), static_cast<uint32_t>(stmts.size()));
    fn.resume_sites = sites.data(); fn.resume_count = nsites;
    init_x8_fn(fn, true);
    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    if (mode == 0u) {
      assert(pr.ok && !pr.declaration_conflict);
      assert(contains(pr.text, "hex_resume_600: ;"));
    } else {
      assert(!pr.ok && pr.declaration_conflict);
    }
  }

  // --- X-B (4356): seen_write_pcs 128 -> 512 (200 pass, 513 reject) ---
  for (unsigned mode = 0u; mode < 2u; ++mode) {
    const uint32_t nwrites = mode == 0u ? 200u : 513u;
    std::vector<uint8_t> buf(4u * 1024u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    CDecl locals[2]{};
    locals[0].name = "r"; locals[0].type = u64;
    locals[1].name = "w"; locals[1].type = u64;
    CExpr* arg0[1] = {b.make_var("a0", u64)};
    CExpr* c0 = b.make_call("sub_work", arg0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = c0; sites[0].gp_arg_count = 1u;
    std::vector<CStmt*> stmts;
    stmts.reserve(nwrites + 2u);
    stmts.push_back(b.make_assign(b.make_var("r", u64), c0, CASSIGN_EQ));
    for (uint32_t i = 0u; i < nwrites; ++i) {
      CStmt* ws = b.make_assign(b.make_var("w", u64), b.make_const_int(i, u64), CASSIGN_EQ, 0x1000ULL + i * 4ULL);
      ws->resume_write = 1u;
      stmts.push_back(ws);
    }
    stmts.push_back(b.make_return(b.make_var("r", u64)));
    CFuncAst fn{};
    fn.name = mode == 0u ? "r15_x_b_writes_200_pass" : "r15_x_b_writes_513_reject";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 2u;
    fn.body = b.make_block(stmts.data(), static_cast<uint32_t>(stmts.size()));
    fn.resume_sites = sites; fn.resume_count = 1u;
    fn.resume_write_count = nwrites;
    init_x8_fn(fn, true);
    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    if (mode == 0u) {
      assert(pr.ok && !pr.declaration_conflict);
    } else {
      assert(!pr.ok && pr.declaration_conflict);
    }
  }

  // --- End-to-end IR-v2 Recompile tests for P-1920, S2-1732, and S2-2962 negative control ---
  auto run_ir_v2_recompile = [](const uint32_t* words, uint32_t count, uint64_t base, const char* name) -> std::pair<HexStatus, std::string> {
    std::vector<uint8_t> out_buf(2u * 1024u * 1024u);
    std::vector<uint8_t> scratch_buf(4u * 1024u * 1024u);
    hex::Arena out_arena;
    hex::Arena scratch_arena;
    init_arena(out_buf.data(), out_buf.size(), out_arena);
    init_arena(scratch_buf.data(), scratch_buf.size(), scratch_arena);
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = base;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    in.emit_stdint_header = true;
    in.emit_unk_extern_decls = true;
    in.output_intent = IrV2OutputIntent::Recompile;
    IrV2Result res{};
    const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
    return {st, (res.text && res.text_len) ? std::string(res.text, res.text_len) : std::string()};
  };

  // REG-PRINT-U64-CMP: CMP X0,#17 / CSET W0,LT / RET is signed.
  {
    const uint32_t words[] = {0xf100441fu, 0x1a9fa7e0u, 0xd65f03c0u};
    const auto [st, txt] = run_ir_v2_recompile(words, 3u, 0x1000u, "lt17");
    assert(st == HEX_OK && contains(txt.c_str(), "lt17(int64_t a1)"));
    assert(contains(txt.c_str(), "a1 >= 17 ? 0 : 1"));
  }

  // P-1920 positive: narrow GP param a7 widened to uint64_t a7_gp + local int32_t a7 = (int32_t)a7_gp
  {
    static const uint32_t kWords1920[] = {
      0xd101c3ffu, 0xa9016ffcu, 0xa90267fau, 0xa9035ff8u, 0xa90457f6u, 0xa9054ff4u, 0xa9067bfdu, 0x910183fdu,
      0xb94013bbu, 0x7100077fu, 0x540003abu, 0xaa0703f5u, 0xaa0503f4u, 0xaa0403f9u, 0xaa0303f6u, 0xaa0203f7u,
      0xaa0003f8u, 0x5280001au, 0xf9400fa9u, 0xf90007e9u, 0x93407c3cu, 0x93407cd3u, 0xaa1803e0u, 0xaa1703e1u,
      0xaa1603e2u, 0xaa1403e3u, 0xaa1503e4u, 0xf94007e8u, 0xd63f0100u, 0x8b1c0318u, 0x13000348u, 0x0a190108u,
      0x93407d08u, 0x8b0802d6u, 0x8b0802f7u, 0x8b130294u, 0x1100075au, 0x6b1a037fu, 0x54fffe01u, 0xa9467bfdu,
      0xa9454ff4u, 0xa94457f6u, 0xa9435ff8u, 0xa94267fau, 0xa9416ffcu, 0x9101c3ffu, 0xd65f03c0u,
    };
    const auto [st, txt] = run_ir_v2_recompile(kWords1920, static_cast<uint32_t>(sizeof(kWords1920) / 4u), 0x1018f3fb4ULL, "sub_1018f3fb4");
    assert(st == HEX_OK);
    assert(contains(txt.c_str(), "uint64_t a7_gp"));
    assert(contains(txt.c_str(), "int32_t a7 = (int32_t)a7_gp;"));
    assert(contains(txt.c_str(), "[6] = (uint64_t)a7_gp"));
  }

  // Cluster S2 positive (1732): purely register-read x20 alongside mirrored_gp with preserved x21
  {
    static const uint32_t kWords1732[] = {
      0xd10103ffu, 0xa9015ff8u, 0xa9024ff6u, 0xa9037bfdu, 0x9100c3fdu, 0xaa1503f3u, 0xb000a8e8u, 0xf9453508u,
      0xf9400108u, 0xf90007e8u, 0xf9400815u, 0xb40003b5u, 0xf9400296u, 0x531d7028u, 0x528000a9u, 0xaa090117u,
      0x91008018u, 0x94343868u, 0xd2800008u, 0x14000008u, 0xaa1703ebu, 0x91000508u, 0x390002cbu, 0xb80012c9u,
      0x910016d6u, 0xeb15011fu, 0x54000180u, 0xb8687b09u, 0xf10202ffu, 0x54fffee3u, 0xaa1703eau, 0x3219014bu,
      0x380016cbu, 0xd347fd4bu, 0xd34efd4cu, 0xaa0b03eau, 0xb5ffff6cu, 0x17fffff0u, 0x9434384du, 0xf9000296u,
      0xf94007e8u, 0xb000a8e9u, 0xf9453529u, 0xf9400129u, 0xeb08013fu, 0x540000e1u, 0xaa1303f5u, 0xa9437bfdu,
      0xa9424ff6u, 0xa9415ff8u, 0x910103ffu, 0xd65f03c0u, 0x943431b8u,
    };
    const auto [st, txt] = run_ir_v2_recompile(kWords1732, static_cast<uint32_t>(sizeof(kWords1732) / 4u), 0x100db6008ULL, "sub_100db6008");
    assert(st == HEX_OK);
    assert(contains(txt.c_str(), "in_x20"));
  }

  // Cluster S2 negative control (2962): Swift swifterror x21 mutated across call MUST stay rejected
  {
    static const uint32_t kWords2962[] = {
      0xa9be4ff6u, 0xa9017bfdu, 0x910043fdu, 0xa942a289u, 0xeb08013fu, 0x54000300u, 0xaa1503f3u, 0xaa0903eau,
      0x3840154cu, 0xf900168au, 0x7100c18bu, 0x540001c1u, 0xeb08015fu, 0x54000c60u, 0x3940014au, 0x7101d55fu,
      0x54000c40u, 0x7101e15fu, 0x54000c81u, 0x91000929u, 0xf9001689u, 0xeb08013fu, 0x54000c80u, 0xd2800016u,
      0x1400001cu, 0x5100e98cu, 0x12001d8cu, 0x7103dd9fu, 0x540005a2u, 0x97fe7f85u, 0xaa0003e1u, 0xb0008ec0u,
      0x9104c000u, 0xd2800002u, 0x52800003u, 0x94040606u, 0xaa0003f3u, 0x52800028u, 0x39000028u, 0xaa0003f5u,
      0x94040712u, 0x14000053u, 0x52801a0bu, 0xd37cfeccu, 0xb5fffe2cu, 0x0b0b014au, 0x91000529u, 0xf9001689u,
      0xd37ceecbu, 0x8b2a0176u, 0xeb08013fu, 0x54000900u, 0x3940012au, 0x5100e94bu, 0x12001d6bu, 0x7103d57fu,
      0x54fffe48u, 0x51019d4bu, 0x12001d6bu, 0x7103e57fu, 0x54000128u, 0x51011d4bu, 0x12001d6bu, 0x7103e57fu,
      0x54000b29u, 0x5280192bu, 0xd37cfeccu, 0xb4fffd4cu, 0x17ffffd9u, 0x5280152bu, 0xd37cfeccu, 0xb4fffcccu,
      0x17ffffd5u, 0x92401d76u, 0xeb08015fu, 0x54000600u, 0x3940014au, 0x7101d55fu, 0x540004a0u, 0x5100e94bu,
      0x12001d6bu, 0x7103d97fu, 0x54000523u, 0x5100c14au, 0x92401d4cu, 0x8b160acau, 0xd37ff94bu, 0x9100092du,
      0xb201e7eau, 0xf2e3332au, 0xab0c0176u, 0x54000842u, 0xaa0d03e9u, 0xeb0801bfu, 0x540002c0u, 0x3940012cu,
      0x7101d59fu, 0x54000680u, 0x5100e98bu, 0x12001d6bu, 0x7103d97fu, 0x54000643u, 0xeb0a02dfu, 0x54000588u,
      0x8b160acbu, 0xd37ff96bu, 0x5100c18cu, 0x92401d8cu, 0x9100052du, 0xab0b019fu, 0x54fffd83u, 0x14000024u,
      0xd2800016u, 0x1400000bu, 0xd2800016u, 0x91000928u, 0xf9001688u, 0x14000006u, 0x5100e14bu, 0x12001d6bu,
      0x7103e17fu, 0x54000102u, 0xd2800016u, 0x94000825u, 0xaa1603e0u, 0xaa1303f5u, 0xa9417bfdu, 0xa8c24ff6u,
      0xd65f03c0u, 0xd2800016u, 0x91000929u, 0x5100c14au, 0xd37df2cbu, 0x8b2a0176u, 0xeb08013fu, 0x54fffda0u,
      0x3940012au, 0x7101d55fu, 0x54000160u, 0x5100e14bu, 0x12001d6bu, 0x7103e17fu, 0x54000123u, 0x91000529u,
      0xd37dfecbu, 0xb4fffe4bu, 0xd1000529u, 0xf9001689u, 0x17ffff89u, 0xd1000529u, 0x17ffffddu, 0xf9001689u,
      0x17ffffe3u, 0x7101d55fu, 0x54fffc21u, 0x91000528u, 0x17ffffd8u, 0xd4200020u,
    };
    const auto [st, txt] = run_ir_v2_recompile(kWords2962, static_cast<uint32_t>(sizeof(kWords2962) / 4u), 0x102522e80ULL, "sub_102522e80");
    assert(st != HEX_OK);
  }

}


static void test_r16_agent_p_fixes() {
  const CType u32 = CType::u(32u);
  const CType u64 = CType::u(64u);
  const CType u128 = CType::u(128u);

  auto init_x8_fn = [](CFuncAst& fn, bool ncs) {
    fn.resume_x8_general = true;
    fn.resume_no_caller_stack = ncs;
    fn.resume_bytes = 96u;
    fn.resume_pair_count = 1u;
    fn.resume_pairs[0][0] = 20u; fn.resume_pairs[0][1] = 19u; fn.resume_pair_offs[0] = 64u;
  };

  // --- R16 Role P Fix 1 Pos: while(1) kills post-loop local in x8_general liveness ---
  // With ncs=0 and usable_reg_spills=2, k0 and k1 are live across call_work.
  // z is defined inside while(1) and read after the loop; because while(1) always enters,
  // z must NOT leak backward as live across call_work.
  for (unsigned is_const_true = 0u; is_const_true < 2u; ++is_const_true) {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    CDecl locals[4]{};
    locals[0].name = "k0"; locals[0].type = u64;
    locals[1].name = "k1"; locals[1].type = u64;
    locals[2].name = "z";  locals[2].type = u64;
    locals[3].name = "r";  locals[3].type = u64;

    CExpr* arg_a0[1] = {b.make_var("a0", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CStmt* loop_stmts[2] = {
        b.make_assign(b.make_var("z", u64), b.make_var("r", u64), CASSIGN_EQ),
        b.make_break(),
    };
    CExpr* cond = is_const_true ? b.make_const_int(1ULL, u32) : b.make_var("r", u64);
    CStmt* stmts[5] = {
        b.make_assign(b.make_var("k0", u64), b.make_var("a0", u64), CASSIGN_EQ),
        b.make_assign(b.make_var("k1", u64), b.make_binary(CBIN_ADD, b.make_var("a0", u64), b.make_const_int(1ULL, u64)), CASSIGN_EQ),
        b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ),
        b.make_while(cond, b.make_block(loop_stmts, 2u)),
        b.make_return(b.make_binary(CBIN_ADD,
            b.make_binary(CBIN_ADD, b.make_var("k0", u64), b.make_var("k1", u64)),
            b.make_var("z", u64))),
    };
    CFuncAst fn{};
    fn.name = is_const_true ? "r16_p_while1_liveness_pos" : "r16_p_while_var_liveness_neg";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 4u;
    fn.body = b.make_block(stmts, 5u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn, false);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    if (is_const_true) {
      assert(pr.ok && !pr.declaration_conflict);
    } else {
      // Nearby negative control: non-constant while(r) may execute 0 times -> z leaks -> 3 > 2 -> reject.
      assert(!pr.ok && pr.declaration_conflict);
    }
  }

  // --- R16 Role P Fix 2 Pos/Neg: FP callee-saved spill slots (d8..d9) with ncs=0 ---
  // Pos (4 live locals): 2 GP + 2 FP hardware callee-saved regs = 4 slots -> succeeds with zero caller-stack writes.
  // Neg (5 live locals): 5 > 4 hardware callee-saved regs with ncs=0 -> must fail closed.
  for (unsigned live_cnt = 4u; live_cnt <= 5u; ++live_cnt) {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    CDecl locals[6]{};
    locals[0].name = "k0"; locals[0].type = u64;
    locals[1].name = "k1"; locals[1].type = u64;
    locals[2].name = "k2"; locals[2].type = u64;
    locals[3].name = "k3"; locals[3].type = u64;
    locals[4].name = "k4"; locals[4].type = u64;
    locals[5].name = "r";  locals[5].type = u64;

    CExpr* arg_a0[1] = {b.make_var("a0", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CExpr* sum = b.make_var("r", u64);
    for (unsigned i = 0u; i < live_cnt; ++i) {
      sum = b.make_binary(CBIN_ADD, sum, b.make_var(locals[i].name, u64));
    }
    CStmt* stmts[7]{};
    uint32_t sc = 0u;
    for (unsigned i = 0u; i < live_cnt; ++i) {
      stmts[sc++] = b.make_assign(b.make_var(locals[i].name, u64),
                                  b.make_binary(CBIN_ADD, b.make_var("a0", u64), b.make_const_int(i + 1ULL, u64)),
                                  CASSIGN_EQ);
    }
    stmts[sc++] = b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ);
    stmts[sc++] = b.make_return(sum);

    CFuncAst fn{};
    fn.name = live_cnt == 4u ? "r16_p_fp_spills_ncs0_pos" : "r16_p_fp_spills_ncs0_overflow_neg";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 6u;
    fn.body = b.make_block(stmts, sc);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn, false);
    fn.resume_fp_pair_count = 1u;
    fn.resume_fp_pairs[0][0] = 9u; fn.resume_fp_pairs[0][1] = 8u; fn.resume_fp_pair_offs[0] = 48u;

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    if (live_cnt == 4u) {
      assert(pr.ok && !pr.declaration_conflict);
      assert(contains(pr.text, "sub sp, sp, #320"));
      assert(contains(pr.text, "stp d9,d8,[sp,#304]"));
      assert(contains(pr.text, "ldp d9,d8,[sp,#304]"));
      assert(contains(pr.text, "hex_bank[38]"));
      assert(contains(pr.text, "hex_bank[39]"));
    } else {
      assert(!pr.ok && pr.declaration_conflict);
    }
  }

  // --- R16 Role P Fix 2 Neg 2: duplicate FP reg across resume_fp_pairs -> reject ---
  {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    CDecl locals[1]{};
    locals[0].name = "r"; locals[0].type = u64;
    CExpr* arg_a0[1] = {b.make_var("a0", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;
    CStmt* stmts[2] = {
        b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ),
        b.make_return(b.make_var("r", u64)),
    };
    CFuncAst fn{};
    fn.name = "r16_p_dup_fp_pair_neg";
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 1u;
    fn.body = b.make_block(stmts, 2u);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn, false);
    fn.resume_bytes = 112u;
    fn.resume_pair_offs[0] = 80u;
    fn.resume_fp_pair_count = 2u;
    fn.resume_fp_pairs[0][0] = 9u;  fn.resume_fp_pairs[0][1] = 8u; fn.resume_fp_pair_offs[0] = 64u;
    fn.resume_fp_pairs[1][0] = 10u; fn.resume_fp_pairs[1][1] = 8u; fn.resume_fp_pair_offs[1] = 48u;
    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    assert(!pr.ok && pr.declaration_conflict);
  }

  // --- R16 Role P Fix 3 Pos/Neg: zero-upper-64 u128 local (<=32-bit unsigned cast + copy) ---
  // mode 0: w = (u128)(u32)a0; w2 = w; -> provably zero upper 64 bits -> 1 slot (+ k = 2 <= 2) -> succeeds.
  // mode 1: w = (u128)a0 (u64); w2 = w; -> NOT <=32-bit -> 2 slots (+ k = 3 > 2) -> fails closed (4004 guard).
  // mode 2: &w taken -> NOT narrowed -> 2 slots (+ k = 3 > 2) -> fails closed.
  for (unsigned mode = 0u; mode < 3u; ++mode) {
    std::vector<uint8_t> buf(256u * 1024u);
    hex::Arena arena;
    init_arena(buf.data(), buf.size(), arena);
    CAstBuilder b(&arena);
    CDecl params[1]{};
    params[0].name = "a0"; params[0].type = u64;
    CDecl locals[4]{};
    locals[0].name = "k";  locals[0].type = u64;
    locals[1].name = "w";  locals[1].type = u128;
    locals[2].name = "w2"; locals[2].type = u128;
    locals[3].name = "r";  locals[3].type = u64;

    CExpr* arg_a0[1] = {b.make_var("a0", u64)};
    CExpr* call_work = b.make_call("sub_work", arg_a0, 1u, u64);
    CResumeSite sites[1]{};
    sites[0].call = call_work;
    sites[0].gp_arg_count = 1u;

    CExpr* w_src = (mode == 1u)
                       ? b.make_cast(u128, b.make_var("a0", u64))
                       : b.make_cast(u128, b.make_cast(u32, b.make_var("a0", u64)));
    CStmt* stmts[6]{};
    uint32_t sc = 0u;
    stmts[sc++] = b.make_assign(b.make_var("k", u64), b.make_var("a0", u64), CASSIGN_EQ);
    stmts[sc++] = b.make_assign(b.make_var("w", u128), w_src, CASSIGN_EQ);
    if (mode == 2u) {
      stmts[sc++] = b.make_assign(b.make_var("k", u64),
                                  b.make_cast(u64, b.make_addr_of(b.make_var("w", u128))),
                                  CASSIGN_EQ);
    }
    stmts[sc++] = b.make_assign(b.make_var("w2", u128), b.make_var("w", u128), CASSIGN_EQ);
    stmts[sc++] = b.make_assign(b.make_var("r", u64), call_work, CASSIGN_EQ);
    stmts[sc++] = b.make_return(b.make_binary(CBIN_ADD,
        b.make_binary(CBIN_ADD, b.make_var("r", u64), b.make_var("k", u64)),
        b.make_cast(u64, b.make_var("w2", u128))));

    CFuncAst fn{};
    fn.name = mode == 0u ? "r16_p_u128_narrow32_pos"
                         : (mode == 1u ? "r16_p_u128_widen64_neg" : "r16_p_u128_addr_taken_neg");
    fn.ret_type = u64;
    fn.params = params; fn.param_count = 1u;
    fn.locals = locals; fn.local_count = 4u;
    fn.body = b.make_block(stmts, sc);
    fn.resume_sites = sites; fn.resume_count = 1u;
    init_x8_fn(fn, false);

    CPrinterOptions opts{};
    opts.emit_decls_at_top = true;
    opts.emit_function_header = true;
    const auto pr = print_c_function(arena, fn, opts);
    if (mode == 0u) {
      assert(pr.ok && !pr.declaration_conflict);
      assert(contains(pr.text, "w2 = (unsigned __int128)(hex_bank[13]);"));
    } else {
      assert(!pr.ok && pr.declaration_conflict);
    }
  }
}

static void test_grouped_display_locals() {
  static uint8_t storage[512 * 1024];
  hex::Arena arena;
  init_arena(storage, sizeof(storage), arena);
  CAstBuilder b(&arena);
  const char* names[] = {"phi_1","phi_2","ptr","x","y","z","a","c","d","e","f","g"};
  CDecl locals[12];
  for (unsigned i = 0; i < 12; ++i)
    locals[i] = b.make_decl(names[i], CType::u(64), nullptr, {}, 0x4000 + 4*i, i);
  locals[2].type = CType::ptr_to(CType::void_t());
  locals[3].comment = "separate";
  locals[4].init = b.make_const_int(1);
  CFuncAst fn{};
  fn.name = "grouped";
  fn.ret_type = CType::void_t();
  fn.locals = locals;
  fn.local_count = 12;
  fn.body = b.make_block(nullptr, 0u, 0x4000, 0u);
  assert(contains(print_c_function(arena, fn).text, "uint64_t phi_1;"));
  CPrinterOptions opts{};
  opts.group_scalar_locals = true;
  const auto r = print_c_function(arena, fn, opts);
  assert(r.ok && contains(r.text, "uint64_t phi_1, phi_2;"));
  assert(contains(r.text, "void* ptr;") && contains(r.text, "x; // separate") && contains(r.text, "y = 1;"));
  const auto row = find_line_no(r.text, "phi_1, phi_2;");
  assert(linemap_has(r.linemap, r.linemap_count, row, 0x4000, 0u));
  assert(linemap_has(r.linemap, r.linemap_count, row, 0x4004, 1u));
}

// REG-ALIAS-ARG-ABI (#10308). On GCC14 AArch64 -O0 the alignment(1)
// typedef's value type ICEs in aarch64_function_arg_alignment. Test
// ordinary 64-bit snapshots while retaining address/lvalue identity.
static void test_word_alias_call_arguments() {
  static uint8_t storage[1024 * 1024];
  std::string source;
  const CAssignOp ops[]={CASSIGN_ADD,CASSIGN_SUB,CASSIGN_MUL,CASSIGN_DIV,CASSIGN_MOD,
                         CASSIGN_AND,CASSIGN_OR,CASSIGN_XOR,CASSIGN_SHL,CASSIGN_SHR};
  for (unsigned mode=0; mode<31; ++mode) {
    hex::Arena a; init_arena(storage,sizeof(storage),a);
    CAstBuilder b(&a); const auto word=CType::u(64), ptr=CType::ptr_to(word);
    CDecl params[]={b.make_decl("p",ptr),b.make_decl("n",word)};
    auto* base=b.make_var("p",ptr);
    auto* v=mode&1 ? b.make_index(base,b.make_const_int(1,word),word) : b.make_deref(base);
    CExpr* arg=v;
    if (mode==2 || mode==3) arg=b.make_binary(CBIN_BIT_XOR,v,b.make_const_int(85,word),word);
    if (mode==4 || mode==5) arg=b.make_addr_of(v);
    if (mode==6) arg=b.make_unary(CUN_POST_INC,v,word);
    if (mode==7) arg=b.make_assign_expr(CASSIGN_EQ,v,b.make_const_int(19,word));
    if (mode>=8 && mode<28) {
      if (mode&1) {
        auto* idx=b.make_call("index_once",nullptr,0,word);
        idx->call_sig=b.make_func_sig(word,nullptr,0);
        v=b.make_index(base,idx,word);
      }
      arg=b.make_assign_expr(ops[(mode-8)/2],v,b.make_const_int(2,word));
    }
    if (mode>=28) {
      auto* n=b.make_var("n",word);
      if (mode==29) {
        auto* idx=b.make_call("index_once",nullptr,0,word);
        idx->call_sig=b.make_func_sig(word,nullptr,0);
        v=b.make_index(base,idx,word);
      }
      arg=b.make_assign_expr(CASSIGN_EQ,mode==30?n:v,mode==30?b.make_const_int(17,word):n);
    }
    const auto argType=mode==4 || mode==5 ? ptr : word;
    CExpr* args[]={arg}; auto* call=b.make_call(mode==4 || mode==5 ? "remember" : "called",args,1,word);
    call->call_sig=b.make_func_sig(word,&argType,1);
    CStmt* body[]={b.make_return(call)};
    CFuncAst f{};
    const char* names[]={"direct","indexword","xor_direct","xor_index","addr_direct","addr_index","inc","assignword"};
    const std::string name=mode<8?names[mode]:mode<28?"compound_"+std::to_string(mode-8):
        mode==28?"assign_direct_variable":mode==29?"assign_index_variable":"assign_ordinary_variable";
    f.name=hex::StringView(name.data(),name.size()); f.params=params; f.param_count=mode>=28?2:1; f.ret_type=word; f.body=b.make_block(body,1);
    CPrinterOptions opts{}; opts.emit_stdint_header=true;
    const auto out=print_c_function(a,f,opts); assert(out.ok);
    assert(contains(out.text,"may_alias")==(mode!=30));
    // Snapshot mutation results after updating original storage; never
    // replace an address argument by the address of a fresh object.
    assert(contains(out.text,"((uint64_t){")==(mode<4 || (mode>=6 && mode<30)));
    source+=out.text;
  }
  source+=R"(
static uint64_t seen, calls, indexes;
uint64_t index_once(void) { ++indexes; return 1; }
static uint64_t *where;
uint64_t called(uint64_t x) { seen=x; ++calls; return x+9; }
uint64_t remember(uint64_t *q) { where=q; ++calls; return 1; }
int main(void) {
  uint64_t p[2]={UINT64_MAX, UINT64_C(0x1020304050607080)};
  if (direct(p)!=8 || seen!=p[0] || calls!=1) return 1;
  if (indexword(p)!=p[1]+9 || seen!=p[1] || calls!=2) return 2;
  if (xor_direct(p)!=(p[0]^85)+9 || xor_index(p)!=(p[1]^85)+9 || calls!=4) return 3;
  if (addr_direct(p)!=1 || where!=p || addr_index(p)!=1 || where!=p+1 || calls!=6) return 4;
  if (inc(p)!=8 || p[0]!=0 || seen!=UINT64_MAX || calls!=7) return 5;
  if (assignword(p)!=28 || p[1]!=19 || seen!=19 || calls!=8) return 6;
  typedef uint64_t (*Update)(uint64_t*);
  static const Update update[] = {
    compound_0, compound_1, compound_2, compound_3, compound_4, compound_5,
    compound_6, compound_7, compound_8, compound_9, compound_10, compound_11,
    compound_12, compound_13, compound_14, compound_15, compound_16, compound_17,
    compound_18, compound_19
  };
  // Test every compound op on both a direct word and a dynamically indexed
  // word. Count the address computation and callback; preserve the other
  // object and observe the exact converted value after the original store.
  const uint64_t edge[] = {0,1,2,3,UINT64_MAX,UINT64_C(0x8000000000000000),
                           UINT64_C(0x89123456abcdef00)};
  for (unsigned k=0;k<20;++k) for (unsigned i=0;i<sizeof edge/sizeof edge[0];++i) {
    const unsigned which=k&1;
    const uint64_t old=edge[i], neighbor=UINT64_C(0x123456789abcdef0);
    uint64_t expect;
    switch(k/2) {
      case 0: expect=old+2; break; case 1: expect=old-2; break;
      case 2: expect=old*2; break; case 3: expect=old/2; break;
      case 4: expect=old%2; break; case 5: expect=old&2; break;
      case 6: expect=old|2; break; case 7: expect=old^2; break;
      case 8: expect=old<<2; break; default: expect=old>>2; break;
    }
    p[which]=old; p[which^1]=neighbor;
    const uint64_t before_calls=calls,before_indexes=indexes;
    if (update[k](p)!=expect+9 || seen!=expect || p[which]!=expect ||
        p[which^1]!=neighbor || calls!=before_calls+1 ||
        indexes!=before_indexes+which) return 7;
  }
  for (unsigned i=0;i<sizeof edge/sizeof edge[0];++i) {
    const uint64_t v=edge[i], before_calls=calls,before_indexes=indexes, other=p[1];
    if (assign_direct_variable(p,v)!=v+9 || seen!=v || p[0]!=v ||
        p[1]!=other || calls!=before_calls+1 || indexes!=before_indexes) return 8;
    if (assign_index_variable(p,v)!=v+9 || seen!=v || p[1]!=v ||
        p[0]!=v || calls!=before_calls+2 || indexes!=before_indexes+1) return 9;
    if (assign_ordinary_variable(p,v)!=26 || seen!=17 || p[0]!=v ||
        p[1]!=v || calls!=before_calls+3 || indexes!=before_indexes+1) return 10;
  }
  return 0;
}
)";
  for (const char* cc : {"gcc","clang"}) for (const char* opt : {"-O0","-O2"})
    assert(compile_and_run_c_cc(cc,source,opt,true));
}

// REG-WORD-ALIAS. A recovered machine word can hold a pointer or be one
// element of a long long array even on LP64 where uint64_t is unsigned long.
static void test_word_alias_access() {
  static uint8_t storage[1024 * 1024];
  auto render = [&](CType word, bool index, bool collision = false) {
    hex::Arena arena;
    init_arena(storage, sizeof(storage), arena);
    CAstBuilder b(&arena);
    auto ptr = CType::ptr_to(word);
    CDecl params[] = {b.make_decl("dst", ptr), b.make_decl("src", ptr)};
    auto* src = b.make_var("src", ptr);
    auto* value = index ? b.make_index(src, b.make_const_int(1, CType::u(32)), word)
                        : b.make_deref(src);
    CStmt* body[] = {b.make_assign(b.make_deref(b.make_var("dst", ptr)), value, CASSIGN_EQ),
                     b.make_return(b.make_deref(src))};
    CFuncAst f{};
    f.name = collision ? "__hex_alias_u64" : "copy_word";
    f.ret_type = word;
    f.params = params;
    f.param_count = 2u;
    f.body = b.make_block(body, 2u);
    CPrinterOptions opts{};
    opts.emit_stdint_header = true;
    const auto result = print_c_function(arena, f, opts);
    assert(result.ok);
    return std::string(result.text, result.text_len);
  };
  // A pointer slot in the caller may have a different effective type.
  auto read_slot = [&](CType base) {
    hex::Arena arena;
    init_arena(storage, sizeof(storage), arena);
    CAstBuilder b(&arena);
    const auto ptr = CType::ptr_to(CType::u(32));
    CDecl params[] = {b.make_decl("dst", ptr), b.make_decl("src", base)};
    auto* addr = b.make_cast(CType::ptr_to(ptr), b.make_var("src", base));
    CStmt* body[] = {b.make_assign(b.make_var("dst", ptr), b.make_deref(addr), CASSIGN_EQ),
                     b.make_return(b.make_var("dst", ptr))};
    CFuncAst f{};
    f.name = "load_slot";
    f.ret_type = ptr;
    f.params = params;
    f.param_count = 2u;
    f.body = b.make_block(body, 2u);
    const auto result = print_c_function(arena, f);
    assert(result.ok);
    return std::string(result.text, result.text_len);
  };
  const auto slot = read_slot(CType::ptr_to(CType::void_t()));
  assert(slot.find("__builtin_memmove(&dst, src, sizeof(dst));") != std::string::npos);
  assert(read_slot(CType::ptr_to(CType::ptr_to(CType::u(32)))).find("__builtin_memmove") == std::string::npos);
  for (const char* cc : {"gcc", "clang"}) {
    assert(compile_and_run_c_cc(cc, "#include <stdint.h>\n" + slot + R"(
int main(void) {
    int x = 9;
    int *row = &x;
    return load_slot(0, &row) != (uint32_t *)&x;
}
)", "-O2"));
  }
  const auto code = render(CType::u(64), true);
  const std::string program = code + R"(
__attribute__((noinline)) int roundtrip(int **out, uint64_t *slot, long long *a) {
    *out = 0;
    if (copy_word(slot, (uint64_t *)a) != UINT64_MAX) return 0;
    return *out != 0;
}
int main(void) {
    int n;
    int *out = 0;
    long long a[] = {-1, (long long)(uintptr_t)&n};
    return !roundtrip(&out, (uint64_t*)&out, a) || out != &n;
}
)";
  for (const char* cc : {"gcc", "clang"}) assert(compile_and_run_c_cc(cc, program, "-O2"));
  assert(contains(code.c_str(), "may_alias"));
  assert(contains(code.c_str(), "(*(__hex_alias_u64*)&src[1])"));
  assert(contains(render(CType::u(64), false).c_str(), "return *(__hex_alias_u64*)src;"));
  const auto renamed = render(CType::u(64), true, true);
  assert(!contains(renamed.c_str(), "may_alias"));
  assert(check_c_syntax_gnu11(renamed.c_str()));
  for (auto type : {CType::u(32), CType::f(64), CType::ptr_to(CType::u(64))}) {
    assert(!contains(render(type, true).c_str(), "may_alias"));
  }
  // A callback cast can introduce a type name absent from the outer declarations.
  for (bool collision_in_return : {false, true}) {
    hex::Arena arena;
    init_arena(storage, sizeof(storage), arena);
    CAstBuilder b(&arena);
    const auto word = CType::u(64);
    const auto ptr = CType::ptr_to(word);
    const auto raw = CType::ptr_to(CType::void_t());
    const auto alias = CType::custom("__hex_alias_u64");
    const auto arg = collision_in_return ? CType::u(32) : alias;
    const auto ret = collision_in_return ? alias : CType::i(32);
    CDecl args[] = {b.make_decl("p", ptr), b.make_decl("raw", raw)};
    auto* cast = b.make_cast(b.make_func_ptr_type(ret, &arg, 1), b.make_var("raw", raw));
    cast->flags |= kCExprFlagKeepCast;
    CExpr* actual[] = {b.make_const_int(1, CType::u(32))};
    auto* call = b.make_indirect_call(cast, actual, 1, ret);
    CStmt* body[] = {b.make_return(b.make_binary(CBIN_ADD, b.make_deref(b.make_var("p", ptr)), call, word))};
    CFuncAst f{};
    f.name = "read_callback";
    f.ret_type = word;
    f.params = args;
    f.param_count = 2;
    f.body = b.make_block(body, 1);
    CPrinterOptions opts{};
    opts.emit_stdint_header = true;
    const auto result = print_c_function(arena, f, opts);
    assert(result.ok);
    const std::string source = std::string("#include <stdint.h>\ntypedef uint32_t __hex_alias_u64;\n") + result.text;
    assert(check_c_syntax_gnu11(source.c_str(), "-Werror"));
    assert(!contains(result.text, "may_alias"));
  }
  // REG-WORD-ALIAS: inferred expression types do not reflect volatile
  // qualifiers on external members, nor override a narrower declaration.
  for (int mode = 0; mode < 4; ++mode) {
    hex::Arena arena;
    init_arena(storage, sizeof(storage), arena);
    CAstBuilder b(&arena);
    const auto word = CType::u(64);
    const auto ptr = CType::ptr_to(word);
    const auto box = CType::ptr_to(CType::custom("Box"));
    auto param = b.make_decl("p", mode == 0 ? box : mode == 1 ? CType::ptr_to(CType::u(32)) : ptr);
    auto* base = mode == 0 ? b.make_field(b.make_var("p", box), "slot", true, ptr)
                           : b.make_var("p", ptr);
    auto* value = b.make_deref(base);
    if (mode >= 2) {
      const auto name = mode == 2 ? "hex_word" : "__hex_alias_u64";
      value = b.make_binary(CBIN_ADD, value, b.make_var(name, word), word);
    }
    CStmt* body[] = {b.make_return(value)};
    CFuncAst f{};
    f.name = "read_word";
    f.ret_type = word;
    f.params = &param;
    f.param_count = 1;
    f.body = b.make_block(body, 1);
    CPrinterOptions opts{};
    opts.emit_stdint_header = true;
    const auto result = print_c_function(arena, f, opts);
    assert(result.ok);
    const std::string source = std::string("#include <stdint.h>\n") +
      "typedef struct { volatile uint64_t *slot; } Box;\n" +
      (mode == 3 ? "extern uint64_t __hex_alias_u64;\n" : "extern uint64_t hex_word;\n") + result.text;
    if (mode < 2) assert(!contains(result.text, "may_alias"));
    if (mode == 0) assert(contains(result.text, "return *p->slot;"));
    if (mode == 1) assert(contains(result.text, "return *p;"));
    assert(check_c_syntax_gnu11(source.c_str(), "-Werror -Wunused-local-typedefs"));
  }
}

// REG-INDEXED-POINTER-ALIAS. A table of int* seen through a word
// parameter need not have uint32_t* effective type, even at index 1.
static void test_indexed_pointer_alias() {
  static uint8_t storage[1024 * 1024];
  const auto ptr = CType::ptr_to(CType::u(32));
  auto render = [&](CType table, CType result_type, bool direct = false, bool indexed = false,
                    bool commuted = false, unsigned wrappers = 0) {
    hex::Arena arena;
    init_arena(storage, sizeof(storage), arena);
    CAstBuilder b(&arena);
    const auto word = CType::u(64);
    const auto address = CType::custom("uintptr_t", 64);
    CDecl params[] = {b.make_decl("table", table), b.make_decl("index", word)};
    CDecl local = b.make_decl("dst", result_type);
    auto* base = b.make_cast(address, b.make_var("table", table));
    auto* offset = b.make_binary(CBIN_MUL, b.make_var("index", word), b.make_const_int(8, word), word);
    auto* addr = commuted ? b.make_binary(CBIN_ADD, offset, base, address)
                          : b.make_binary(CBIN_ADD, base, offset, address);
    for (unsigned i = 0; i < wrappers; ++i)
      addr = b.make_cast(i % 2 ? CType::ptr_to(word) : CType::ptr_to(CType::void_t()), addr);
    auto* slot = b.make_cast(CType::ptr_to(result_type), addr);
    auto* value = indexed ? b.make_index(b.make_cast(slot->type, b.make_var("table", table)),
                                         b.make_var("index", word), result_type)
                          : b.make_deref(slot);
    auto* dst = b.make_var("dst", result_type);
    CStmt* body[] = {b.make_assign(dst, value), b.make_return(direct ? value : dst)};
    CFuncAst f{};
    f.name = "table_load";
    f.ret_type = result_type;
    f.params = params;
    f.param_count = 2u;
    f.locals = &local;
    f.local_count = direct ? 0u : 1u;
    f.body = b.make_block(body + (direct ? 1 : 0), direct ? 1u : 2u);
    CPrinterOptions opts{};
    opts.emit_stdint_header = true;
    const auto result = print_c_function(arena, f, opts);
    assert(result.ok);
    return std::string(result.text, result.text_len);
  };
  const auto code = render(CType::ptr_to(CType::u(64)), ptr);
  assert(contains(code.c_str(), "__builtin_memmove(&dst, (const void*)"));
  assert(!contains(render(CType::ptr_to(CType::ptr_to(CType::u(32))), ptr).c_str(), "__builtin_memmove"));
  const auto raw = CType::ptr_to(CType::void_t());
  assert(contains(render(raw, ptr, true, true).c_str(), "__builtin_memmove("));
  assert(!contains(render(CType::ptr_to(ptr), ptr, true, true).c_str(), "__builtin_memmove"));
  // REG-RAW-SLOTS. Only a matching element type warrants a typed
  // access. The declaration may also be a register or a byte cursor.
  const auto bytes = CType::ptr_to(CType::u(8));
  for (auto table : {CType::u(64), CType::i(64), CType::custom("uintptr_t", 64),
                     CType::ptr_to(CType::i(64)), ptr, CType::ptr_to(CType::i(32)), bytes,
                     CType::ptr_to(CType::i(8)), CType::custom("char", 8, 1), CType::ptr_to(raw)}) {
    assert(contains(render(table, ptr).c_str(), "__builtin_memmove("));
  }
  assert(contains(render(raw, ptr, true, false, true).c_str(), "__builtin_memmove("));
  assert(contains(render(bytes, CType::u(64)).c_str(), "__builtin_memmove("));
  assert(!contains(render(CType::ptr_to(ptr), ptr, true, false, true).c_str(), "__builtin_memmove"));
  assert(!contains(render(raw, CType::u(32)).c_str(), "__builtin_memmove"));
  // REG-COMPUTED-WORD-SLOTS. Stop at eight wrappers, and keep
  // narrower and floating tables outside the integer-word rule.
  for (auto word : {CType::i(64), CType::u(64)}) {
    auto wrapped = [&](CType element, unsigned depth) {
      return contains(render(CType::ptr_to(element), word, false, false, false, depth).c_str(), "__builtin_memmove(");
    };
    assert(wrapped(word, 8) && !wrapped(word, 9));
    assert(!wrapped(CType::u(32), 1) && !wrapped(CType::f(64), 1));
  }
  auto const_ptr = ptr;
  const_ptr.is_const = 1;
  std::string cases;
  unsigned count = 0;
  for (auto table : {CType::ptr_to(CType::void_t()), CType::ptr_to(CType::u(64))}) {
    for (unsigned qual : {0u, 1u}) {
      table.is_const = qual;
      for (auto type : {ptr, const_ptr, CType::ptr_to(CType::void_t()), CType::ptr_to(CType::f(32)),
                        CType::ptr_to(CType::f(64)), CType::ptr_to(ptr)}) {
        for (bool direct : {false, true}) {
          auto fn = render(table, type, direct);
          assert(contains(fn.c_str(), "__builtin_memmove("));
          auto typed = render(CType::ptr_to(type), type, direct);
          assert(!contains(typed.c_str(), "__builtin_memmove"));
          const auto name = "slot_" + std::to_string(++count);
          fn.replace(fn.find("table_load"), 10, name);
          cases += fn;
        }
      }
    }
  }
  std::string calls = "int main(void) { int a, b; int *rows[] = {&a, &b}; volatile int i = 1;\n";
  for (unsigned n = 1; n <= count; ++n) {
    calls += "if ((const void*)slot_" + std::to_string(n) + "((void*)rows, i) != &b) return 1;\n";
  }
  calls += "return 0; }\n";
  for (const char* cc : {"gcc", "clang"}) assert(compile_and_run_c_cc(cc, cases + calls, "-O2"));
  for (const char* cc : {"gcc", "clang"}) {
    assert(compile_and_run_c_cc(cc, code + R"(
int main(void) {
    int a = 10, b = 25;
    int *rows[] = {&a, &b};
    return table_load((uint64_t*)rows, 0) != (uint32_t*)&a ||
           table_load((uint64_t*)rows, 1) != (uint32_t*)&b;
}
)", "-O2"));
  }
}

// REG-SPILL-BYTES. A W store changes the high four bytes of the
// previously saved X register. GCC can reorder disjoint typed accesses.
static void test_overlapping_spill_bytes() {
  static uint8_t output[1024 * 1024], workspace[2 * 1024 * 1024];
  const uint32_t words[] = {
      0xa9be7bfdu, 0x910003fdu, 0xf9000fe0u, 0xb9001fffu,
      0xf9400fe0u, 0xa8c27bfdu, 0xd65f03c0u,
  };
  hex::Arena out, scratch;
  init_arena(output, sizeof(output), out);
  init_arena(workspace, sizeof(workspace), scratch);
  IrV2Inputs input{};
  input.words = words;
  input.word_count = sizeof(words) / sizeof(*words);
  input.base_addr = 0x100000;
  input.name = "partial";
  input.name_len = 7u;
  input.emit_stdint_header = true;
  input.output_intent = IrV2OutputIntent::Recompile;
  input.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
  IrV2Result result{};
  assert(decompile_arm64_ir_v2(out, scratch, input, &result) == HEX_OK);
  assert(contains(result.text, "int64_t partial("));
  assert(contains(result.text, "__builtin_memcpy("));
  const std::string code(result.text, result.text_len);
  for (const char* cc : {"gcc", "clang"}) {
    assert(compile_and_run_c_cc(cc, code + R"(
int main(void) {
    return partial(0x1122334455667788ULL) != 0x55667788 ||
           partial(0xffffffffffffffffULL) != 0xffffffffULL;
}
)", "-O2"));
  }
}

// REG-SPILL-BYTES. Exercise the real lowering, including aliases introduced by
// SSA materialization. Keep the execution cases together in one translation unit.
static std::string recompile_access(const char* name, std::initializer_list<uint32_t> words) {
  static uint8_t output[1024 * 1024], workspace[2 * 1024 * 1024];
  hex::Arena out, scratch;
  out.init_fixed(output, sizeof(output));
  scratch.init_fixed(workspace, sizeof(workspace));
  hex::decompiler::DecompSession session{};
  session.emit = &out;
  session.scratch = &scratch;
  session.emit_flags = HEX_EMIT_FLAG_RECOMPILE_C;
  assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
      session, words.begin(), words.size(), 0x100000, name, std::strlen(name)) == HEX_OK);
  assert(scratch.used() == 0u && session.result.loss_flags == 0u && session.result.text);
  return std::string(session.result.text, session.result.text_len);
}

static void test_byte_frame_accesses() {
  std::string code;
  auto add = [&](const char* name, std::initializer_list<uint32_t> words) {
    auto fn = recompile_access(name, words);
    assert(contains(fn.c_str(), "stack_frame["));
    assert(contains(fn.c_str(), "__builtin_memcpy("));
    code += fn;
  };
  // CBZ around a partial overwrite, [SP] at offset zero, ADD X8,SP,#24.
  add("branch_store", {0xa9be7bfd, 0x910003fd, 0xf9000fe0, 0xb4000041, 0xb9001fff,
                       0xf9400fe0, 0xa8c27bfd, 0xd65f03c0});
  add("zero_slot", {0xd10043ff, 0xf90003e0, 0xb90007ff, 0xf94003e0, 0x910043ff, 0xd65f03c0});
  add("via_add", {0xa9be7bfd, 0x910003fd, 0x910063e8, 0xf9000100, 0xb900051f,
                  0xf9400100, 0xa8c27bfd, 0xd65f03c0});
  // LDRSW/LDRSH/LDRSB before and after a full-width store.
  auto difference = [&](const char* name, uint32_t load) {
    add(name, {0xa9be7bfd, 0x910003fd, 0xf9000fe1, load, 0xf9000fe0, load + 1,
               0xcb080120, 0xa8c27bfd, 0xd65f03c0});
  };
  difference("signed_w", 0xb9801fe8);
  difference("signed_h", 0x798037e8);
  difference("signed_b", 0x39806be8);
  // STR S0 over the upper word, STR D0 over X0 and STR WZR over D0.
  add("store_s", {0xa9be7bfd, 0x910003fd, 0xf9000fe0, 0xbd001fe0, 0xf9400fe0, 0xa8c27bfd, 0xd65f03c0});
  add("store_d", {0xa9be7bfd, 0x910003fd, 0xf9000fe0, 0xfd000fe0, 0xf9400fe0, 0xa8c27bfd, 0xd65f03c0});
  add("load_d", {0xa9be7bfd, 0x910003fd, 0xfd000fe0, 0xb9001fff, 0xfd400fe0, 0xa8c27bfd, 0xd65f03c0});
  // LDUR X0,[SP,#20] and STUR W1,[SP,#26] are unaligned even at uniform width.
  add("odd_x", {0xa9be7bfd, 0x910003fd, 0xf80143e0, 0xf9000fe1, 0xf84143e0, 0xa8c27bfd, 0xd65f03c0});
  add("odd_w", {0xa9be7bfd, 0x910003fd, 0xb9001be0, 0xb801a3e1, 0xb9401be0, 0xa8c27bfd, 0xd65f03c0});
  // DUP V0.2D,X9 stores two copies of SP+8. LDR X9,[SP,#24] reads the second.
  add("dup_slot", {0xd100c3ff, 0xf90007e0, 0xb4000041, 0xf9000be2, 0xf94007e9, 0xf940012a,
                   0x910023e9, 0x4e080d20, 0x3d8007e0, 0xf9400fe9, 0xb9400129, 0x8b090140,
                   0x9100c3ff, 0xd65f03c0});
  code += R"(
int main(void) {
    volatile uint64_t x = 0x1122334455667788ULL, y = 0xaabbccddeeff0011ULL;
    uint64_t n = 37;
    return branch_store(x, 1) != 0x55667788 || branch_store(x, 0) != x ||
           zero_slot(x) != 0x55667788 || via_add(x) != 0x55667788 ||
           signed_w(x, y) != 0x66666667 || signed_h(x, y) != 0x6667 ||
           signed_b(x, y) != 0x67 || store_s(x, 1.5f) != 0x3fc0000055667788ULL ||
           store_d(x, 1.5) != 0x3ff8000000000000ULL || load_d(1.5) != 0 ||
           (uint64_t)odd_x(x, y) != 0xeeff001155667788ULL ||
           odd_w(0x11223344, 0xaabbccdd) != 0xccdd3344u ||
           dup_slot((uintptr_t)&n, 1, y) != n + (uint32_t)(uintptr_t)&n;
}
)";
  for (const char* cc : {"gcc", "clang"}) assert(compile_and_run_c_cc(cc, code, "-O2", true));
}

// REG-SPILL-BYTES. Both sides of the same assignment can access the frame.
// A signed destination must receive the converted value, not a partial copy.
static void test_byte_frame_expressions() {
  static uint8_t storage[1024 * 1024], work[128 * 1024];
  hex::Arena arena, scratch;
  init_arena(storage, sizeof(storage), arena);
  init_arena(work, sizeof(work), scratch);
  CAstBuilder b(&arena);
  const auto word = CType::u(64), bytes = CType::ptr_to(CType::u(8));
  CDecl params[] = {b.make_decl("offset", word), b.make_decl("other", CType::ptr_to(CType::u(32)))};
  CDecl locals[] = {b.make_decl("stack_frame[24]", CType::u(8)), b.make_decl("p", bytes),
                    b.make_decl("number", CType::i(64))};
  auto* frame = b.make_var("stack_frame", bytes);
  auto* p = b.make_var("p", bytes);
  auto* number = b.make_var("number", CType::i(64));
  auto* src = b.make_deref(b.make_cast(CType::ptr_to(word), frame));
  auto* dst = b.make_deref(b.make_cast(CType::ptr_to(word), p));
  auto* low = b.make_deref(b.make_cast(CType::ptr_to(CType::i(16)), p));
  auto* other = b.make_deref(b.make_var("other", params[1].type));
  CExpr* args[] = {dst};
  auto* call = b.make_call("identity", args, 1, word);
  call->call_sig = b.make_func_sig(word, &word, 1);
  CStmt* body[] = {
      b.make_assign(p, b.make_binary(CBIN_ADD, frame, b.make_var("offset", word), bytes)),
      b.make_assign(src, b.make_const_int(0xfffe, word)), b.make_assign(dst, src),
      b.make_assign(number, low), b.make_assign(other, b.make_cast(CType::u(32), dst)),
      b.make_assign(dst, b.make_const_int(1, word), CASSIGN_ADD),
      b.make_return(b.make_binary(CBIN_ADD, call, b.make_binary(CBIN_ADD, number, dst, word), word))};
  CFuncAst f{};
  f.name = "nested";
  f.ret_type = word;
  f.params = params;
  f.param_count = 2;
  f.locals = locals;
  f.local_count = 3;
  f.body = b.make_block(body, 7);
  CPrinterOptions opts{};
  opts.emit_stdint_header = true;
  const auto r = print_c_function(arena, f, opts, &scratch);
  assert(r.ok && scratch.used() == 0u);
  assert(contains(r.text, "*other = ") && !contains(r.text, "*(uint64_t*)p"));
  const std::string code = std::string(r.text) + R"(
uint64_t identity(uint64_t x) { return x; }
int main(void) {
    uint32_t value = 0;
    return nested(3, &value) != 131068 || value != 65534;
}
)";
  for (const char* cc : {"gcc", "clang"}) assert(compile_and_run_c_cc(cc, code, "-O2", true));
}

// REG-INDEXED-POINTER-ALIAS. A word read and a pointer read through the
// same X0 yield a void* table. At -O2 GCC used to drop the rows[] stores.
static void test_mixed_pointer_table() {
  const auto code = recompile_access("mixed_table", {0xf9400009, 0xf8617808, 0xb940010a,
                                                     0x8b0a0120, 0xd65f03c0});
  assert(contains(code.c_str(), "mixed_table(void*"));
  assert(contains(code.c_str(), "__builtin_memmove(") && !contains(code.c_str(), "*(uint32_t**)"));
  assert(!contains(code.c_str(), "*(uint64_t*)"));
  const auto program = code + R"(
__attribute__((noinline)) static int check(int i) {
    int a = 10, b = 25;
    int *rows[] = {&a, &b};
    return mixed_table(rows, i) != (uintptr_t)&a + (i ? 25 : 10);
}
int main(void) {
    volatile int zero = 0, one = 1;
    return check(zero) | check(one);
}
)";
  for (const char* cc : {"gcc", "clang"}) assert(compile_and_run_c_cc(cc, program, "-O2", true));
}

// REG-RAW-SLOTS. LDR at +8, both writeback modes, and the second
// half of LDP use byte arithmetic even when the first slot uses a cast.
static void test_constant_table_offsets() {
  std::string code;
  auto add = [&](const char* name, std::initializer_list<uint32_t> words) {
    const auto fn = recompile_access(name, words);
    assert(contains(fn.c_str(), "__builtin_memmove("));
    assert(!contains(fn.c_str(), "*(uint32_t**)"));
    code += fn;
  };
  add("second_row", {0xf9400408, 0xb9400100, 0xd65f03c0});
  add("two_rows", {0xf9400009, 0xf9400408, 0xb9400100, 0x8b090000, 0xcb090000, 0xd65f03c0});
  add("pre_index", {0xf9400009, 0xf8408c08, 0xb9400100, 0x8b090000, 0xcb090000, 0xd65f03c0});
  add("post_index", {0xf8408409, 0xf9400008, 0xb9400100, 0x8b090000, 0xcb090000, 0xd65f03c0});
  add("pair_rows", {0xa9402009, 0xb9400100, 0x8b090000, 0xcb090000, 0xd65f03c0});
  add("integer_base", {0x92400009, 0xf8617808, 0xb9400100, 0x8b090000, 0xd65f03c0});
  code += R"(
int main(void) {
    int a = 10, b = 25;
    int *rows[] = {&a, &b};
    volatile int i = 1;
    return second_row((void*)rows) != b || two_rows(rows) != b || pre_index(rows) != b ||
           post_index(rows) != b || pair_rows(rows) != b || integer_base((uintptr_t)rows, i) != b;
}
)";
  for (const char* cc : {"gcc", "clang"}) assert(compile_and_run_c_cc(cc, code, "-O2", true));
}

// REG-RAW-SLOTS. A store through an inferred word pointer can disappear
// when the caller next reads int *rows[]. Include overlap at i == 0.
static void test_raw_table_stores() {
  auto store = recompile_access("store_row", {0xf9400009, 0xf8217809, 0xf8617808, 0xb9400100, 0xd65f03c0});
  auto swap = recompile_access("swap_rows", {0xf9400009, 0xf9400408, 0xf9000008, 0xf9000409,
                                              0xb9400100, 0xd65f03c0});
  for (const auto& fn : {store, swap}) {
    assert(contains(fn.c_str(), "__builtin_memcpy("));
    assert(!contains(fn.c_str(), "*(uint64_t*)"));
  }
  static uint8_t storage[256 * 1024];
  hex::Arena arena;
  init_arena(storage, sizeof(storage), arena);
  CAstBuilder b(&arena);
  const auto ptr = CType::ptr_to(CType::u(32)), word = CType::u(64);
  auto copy = [&](CType table) {
    CDecl params[] = {b.make_decl("rows", table), b.make_decl("i", word)};
    auto* rows = b.make_var("rows", table);
    auto cursor = b.make_decl("cursor", CType::ptr_to(CType::u(8)), rows);
    auto* base = b.make_cast(CType::ptr_to(ptr), table.ptr_depth == 1u ? b.make_var("cursor", cursor.type) : rows);
    auto* dst = b.make_index(base, b.make_var("i", word), ptr);
    CStmt* body[] = {b.make_assign(dst, b.make_deref(base))};
    CFuncAst f{};
    f.name = "copy_row";
    f.locals = &cursor;
    f.local_count = table.ptr_depth == 1u ? 1u : 0u;
    f.ret_type = CType::void_t();
    f.params = params;
    f.param_count = 2;
    f.body = b.make_block(body, 1);
    auto result = print_c_function(arena, f);
    assert(result.ok);
    return std::string(result.text, result.text_len);
  };
  auto both = copy(CType::ptr_to(CType::void_t()));
  assert(contains(both.c_str(), "__builtin_memcpy(") && contains(both.c_str(), "__builtin_memmove("));
  assert(!contains(copy(CType::ptr_to(ptr)).c_str(), "__builtin_mem"));
  const auto code = store + swap + both + R"(
int main(void) {
    int a = 10, b = 25;
    int *rows[] = {&a, &b};
    volatile int zero = 0, one = 1;
    copy_row(rows, zero);
    if (swap_rows(rows) != b || rows[0] != &b || rows[1] != &a) return 1;
    if (store_row(rows, one) != b || rows[1] != &b) return 2;
    rows[0] = &a;
    copy_row(rows, one);
    return rows[1] != &a;
}
)";
  for (const char* cc : {"gcc", "clang"}) assert(compile_and_run_c_cc(cc, code, "-O2", true));
}

// REG-UXTW-SLOTS. The load of rows[0] already uses memmove. The
// UXTW-indexed load must also copy the pointer representation, even
// when ADD and LDR are separate or EOR changes the index.
static void test_uxtw_slots() {
  std::string code;
  auto add = [&](const char* name, std::initializer_list<uint32_t> words) {
    const auto fn = recompile_access(name, words);
    assert(!contains(fn.c_str(), "*(uint32_t**)"));
    assert(fn.find("__builtin_memmove(") != fn.rfind("__builtin_memmove("));
    code += fn;
  };
  add("r_pick", {0xf9400002, 0xb4000082, 0xf8615800, 0xb9400000, 0xd65f03c0, 0x52800000, 0x17fffffe});
  add("r_diff", {0xf8615801, 0xf9400002, 0xf9400400, 0xeb00005f, 0xb9400020, 0x1a800400, 0xd65f03c0});
  add("r_u1n", {0xf9400008, 0xb40000a8, 0x52000028, 0xf8685808, 0xb9400100, 0xd65f03c0,
                0x528000e0, 0xd65f03c0});
  add("add_pick", {0xf9400009, 0xb40000a9, 0x8b214c0a, 0xf9400148, 0xb9400100, 0xd65f03c0,
                   0x52800000, 0xd65f03c0});
  code += R"(
int main(void) {
    int a = 10, b = 25;
    int *rows[] = {&a, &b};
    volatile unsigned i = 1;
    if (r_pick(rows, i) != 25 || r_diff(rows, i) != 26 ||
        r_u1n(rows, i) != 10 || add_pick(rows, i) != 25) return 1;
    rows[0] = 0;
    return r_pick(rows, i) || r_u1n(rows, i) != 7 || add_pick(rows, i);
}
)";
  for (const char* cc : {"gcc", "clang"}) assert(compile_and_run_c_cc(cc, code, "-O2", true, true));
}

// REG-COMPUTED-WORD-SLOTS. Swapping pointers never dereferences the
// elements, so inference sees only integer words. STR XZR in a loop
// with a shared byte offset must update the caller's pointer array too.
static void test_computed_word_slots() {
  auto swap = recompile_access("r_swap", {0xf9400002, 0x2a0103e1, 0xf8617803, 0xf9000003,
                                          0xf8217802, 0x52800020, 0xd65f03c0});
  auto rot = recompile_access("r_rot", {0x2a0103e2, 0xf8627803, 0x52000021, 0xf8617804,
                                        0xf8227804, 0xf8217803, 0x52800020, 0xd65f03c0});
  auto clear = recompile_access("clear_rows", {0x52800002, 0xd37df021, 0xd37df043, 0xf823681f,
                                               0x91000442, 0xeb03003f, 0x54ffff88, 0x52800020, 0xd65f03c0});
  for (const auto& fn : {swap, rot, clear}) {
    assert(!contains(fn.c_str(), "*(uint64_t*)"));
    assert(contains(fn.c_str(), "__builtin_memcpy("));
  }
  assert(contains(swap.c_str(), "*(__hex_alias_u64*)a1"));
  assert(contains(swap.c_str(), "__builtin_memmove(") && contains(rot.c_str(), "__builtin_memmove("));
  const auto code = swap + rot + clear + R"(
int main(void) {
    int a, b;
    int *rows[] = {&a, &b};
    volatile unsigned zero = 0, one = 1;
    if (!r_swap((void*)rows, zero) || rows[0] != &a || rows[1] != &b) return 1;
    if (!r_swap((void*)rows, one) || rows[0] != &b || rows[1] != &a) return 2;
    if (!r_rot((void*)rows, one) || rows[0] != &a || rows[1] != &b) return 3;
    if (!clear_rows((void*)rows, zero) || rows[0] || rows[1] != &b) return 4;
    return !clear_rows((void*)rows, one) || rows[0] || rows[1];
}
)";
  for (const char* cc : {"gcc", "clang"}) assert(compile_and_run_c_cc(cc, code, "-O2", true, true));
}

// REG-FRAME-ESCAPE. Publish SP through a heap slot, global or call, then
// recover it without passing SP to the getter. An X store must replace
// the preceding high W store even through this second address.
static void test_escaped_frame_accesses() {
  static uint8_t storage[512 * 1024], work[128 * 1024];
  std::string code;
  enum Path { Heap, Call, Unpublished, Field, Global, GlobalGetter };
  for (auto mode : {Heap, Call, Unpublished, Field, Global, GlobalGetter}) {
    hex::Arena arena, scratch;
    init_arena(storage, sizeof(storage), arena);
    init_arena(work, sizeof(work), scratch);
    CAstBuilder b(&arena);
    const auto word = CType::u(64), half = CType::u(32), bytes = CType::ptr_to(CType::u(8));
    const auto table = CType::ptr_to(bytes);
    CDecl params[] = {b.make_decl("x", word), b.make_decl("heap", table)};
    CDecl locals[] = {b.make_decl("stack_frame[16]", CType::u(8)), b.make_decl("p", bytes)};
    auto* frame = b.make_var("stack_frame", bytes);
    auto* p = b.make_var("p", bytes);
    auto* slot = b.make_deref(b.make_var("heap", table));
    if (mode == Field) {
      params[1] = b.make_decl("h", CType::struct_t("Holder", 1));
      slot = b.make_field(b.make_var("h", params[1].type), "p", true, bytes);
    }
    if (mode == Call || mode == Global || mode == GlobalGetter) slot = b.make_var("saved", bytes);
    CExpr* args[] = {frame};
    auto* publish = b.make_call("publish", args, 1, CType::void_t());
    publish->call_sig = b.make_func_sig(CType::void_t(), &bytes, 1);
    auto* getter = b.make_call("getter", nullptr, 0, bytes);
    getter->call_sig = b.make_func_sig(bytes, nullptr, 0);
    auto* high = b.make_binary(CBIN_ADD, p, b.make_const_int(4, word), bytes);
    auto* upper = b.make_deref(b.make_cast(CType::ptr_to(half), high));
    auto* full = b.make_deref(b.make_cast(CType::ptr_to(word), p));
    CStmt* setup = mode == Call ? b.make_expr_stmt(publish) : b.make_assign(slot, frame);
    if (mode == Unpublished) setup = b.make_assign(b.make_deref(frame), b.make_const_int(0));
    CStmt* body[6];
    uint32_t count = 0;
    body[count++] = setup;
    body[count++] = b.make_assign(p, mode == Heap || mode == Field || mode == Global ? slot : getter);
    // Keep the recovered pointer local once the publication has been observed.
    if (mode != Unpublished) body[count++] = b.make_assign(slot, b.make_const_int(0));
    body[count++] = b.make_assign(upper, b.make_const_int(1, half));
    body[count++] = b.make_assign(full, b.make_var("x", word));
    body[count++] = b.make_return(upper);
    CFuncAst f{};
    const char* names[] = {"heapesc2", "getter2", "unpublished", "fieldesc", "globalesc", "global_getter"};
    f.name = names[mode];
    f.params = params;
    f.param_count = mode == Heap || mode == Field ? 2 : 1;
    f.locals = locals;
    f.local_count = 2;
    f.ret_type = half;
    f.body = b.make_block(body, count);
    const auto r = print_c_function(arena, f, {}, &scratch);
    assert(r.ok && scratch.used() == 0u);
    if (mode == Unpublished) {
      assert(contains(r.text, "*(uint32_t*)") && !contains(r.text, "__builtin_memmove("));
    } else {
      assert(!contains(r.text, "*(uint32_t*)(p + 4)"));
      assert(contains(r.text, "__builtin_memmove("));
      code += r.text;
    }
  }
  code = "#include <stdint.h>\nstruct Holder { uint8_t *p; };\nstatic uint8_t *saved;\n" + code + R"(
void publish(uint8_t *p) { saved = p; }
uint8_t *getter(void) { return saved; }
int main(void) {
    uint8_t *heap;
    volatile uint64_t x = 0x1122334455667788ULL;
    struct Holder h;
    return heapesc2(x, &heap) != 0x11223344 || getter2(x) != 0x11223344 ||
           fieldesc(x, &h) != 0x11223344 || globalesc(x) != 0x11223344 || global_getter(x) != 0x11223344;
}
)";
  for (const char* cc : {"gcc", "clang"}) {
    assert(check_c_syntax_cc(cc, code.c_str(), "-std=c11", "-Wall -Werror -Waddress-of-packed-member"));
    assert(compile_and_run_c_cc(cc, code, "-O2", true, true));
  }
}

// #10308 review 5120583443. Publishing the frame does not erase a
// pointee qualifier supplied by an external struct declaration. Test a
// discarded read too: a nonvolatile copy in this position can disappear.
static void test_external_slot_after_frame_publication() {
  static uint8_t storage[512 * 1024];
  std::string bodies;
  for (bool indexed : {false, true}) {
    hex::Arena a;
    init_arena(storage, sizeof(storage), a);
    CAstBuilder b(&a);
    auto u = CType::u(64), ptr = CType::ptr_to(u), bytes = CType::ptr_to(CType::u(8));
    auto box = CType::struct_t("Box", 1);
    CDecl p = b.make_decl("box", box), frame = b.make_decl("stack_frame[16]", CType::u(8));
    auto* field = b.make_field(b.make_var("box", box), "slot", true, ptr);
    auto* read = indexed ? b.make_index(field, b.make_const_int(1, u), u) : b.make_deref(field);
    CExpr* args[] = {b.make_var("stack_frame", bytes)};
    auto* publish = b.make_call("publish", args, 1, CType::void_t());
    publish->call_sig = b.make_func_sig(CType::void_t(), &bytes, 1);
    CStmt* body[] = {b.make_expr_stmt(publish), b.make_expr_stmt(read), b.make_return(read)};
    CFuncAst f{};
    f.name = indexed ? "read_second" : "read_first";
    f.params = &p; f.param_count = 1;
    f.locals = &frame; f.local_count = 1;
    f.ret_type = u; f.body = b.make_block(body, 3);
    const auto out = print_c_function(a, f);
    assert(out.ok && !contains(out.text, "__builtin_memmove"));
    assert(contains(out.text, "__typeof__(")); // qualifiers from the actual C slot
    bodies += out.text;
  }
  // A real header may declare the field as a byte/void pointer. Inherit
  // its qualifications only; ld64 is not a one-byte load and an indexed
  // word advances by eight. All targets below provide two full words.
  for (const char* slot : {"volatile uint64_t*", "volatile unsigned char*", "const volatile uint16_t*",
                           "volatile void*", "void*", "const unsigned char*"}) {
    std::string code = "#include <stdint.h>\nstruct Box { ";
    code += slot; code += " slot; };\n"; code += bodies;
    // Value results alone cannot expose dropped or manufactured volatile
    // reads. Inspect optimized Clang IR for these two tiny emitted bodies.
    const auto dir = native_exec::make_workspace("hex-slot-qual-");
    assert(!dir.empty());
    const auto input = (dir / "read.c").string(), ir = (dir / "read.ll").string();
    { std::ofstream out(input); out << code; assert(out.good()); }
    const char* const flags[] = {"clang", "-std=c11", "-O2", "-S", "-emit-llvm", input.c_str(), "-o", ir.c_str(), nullptr};
    assert(run_argv_wait(flags) == 0);
    std::ifstream in(ir);
    const std::string llvm{std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>()};
    assert(llvm.find("@read_first") != std::string::npos && llvm.find("@read_second") != std::string::npos);
    const bool observable = std::strstr(slot, "volatile") != nullptr;
    assert(count_occurrences(llvm.c_str(), "load volatile ") == (observable ? 4u : 0u));
    assert(count_occurrences(llvm.c_str(), "load volatile i64") == (observable ? 4u : 0u));
    in.close(); std::filesystem::remove_all(dir);
    code += R"(
void publish(uint8_t *p) { (void)p; }
int main(void) {
  uint64_t words[2] = {UINT64_C(0x0807060504030201), UINT64_C(0xfedcba9876543210)};
  struct Box b = {(void*)words};
  return read_first(&b) != words[0] || read_second(&b) != words[1];
}
)";
    for (const char* cc : {"gcc", "clang"})
      assert(compile_and_run_c_cc(cc, code, "-O2", true, true));
  }
}

// PR10308-EXTERNAL-FRAME-MEMBER: a byte frame reinterpreted as an
// external record still inherits the selected member's volatile qualifier.
// Read the selected machine-width value, not a whole containing object.
static void test_external_scalar_member_qualifiers() {
  static uint8_t storage[512 * 1024];
  for (bool indirect : {false, true}) {
    std::string bodies;
    for (bool nested : {false, true}) {
      hex::Arena a;
      init_arena(storage, sizeof(storage), a);
      CAstBuilder b(&a);
      const auto u = CType::u(32), bytes = CType::ptr_to(CType::u(8));
      const auto box = CType::struct_t("Box", 1), inner = CType::struct_t("S");
      CDecl locals[] = {b.make_decl("box", box), b.make_decl("stack_frame[48]", CType::u(8))};
      auto* root = b.make_var("box", box);
      auto* frame = b.make_var("stack_frame", bytes);
      const auto member_type = indirect ? CType::ptr_to(u) : u;
      auto* field = nested ? b.make_field(b.make_field(root, "s", true, inner), "hi", false, member_type)
                           : b.make_field(root, "direct", true, member_type);
      auto* read = indirect ? b.make_deref(field) : field;
      CExpr* args[] = {frame};
      auto* publish = b.make_call("publish", args, 1, CType::void_t());
      publish->call_sig = b.make_func_sig(CType::void_t(), &bytes, 1);
      CStmt* body[] = {b.make_assign(root, b.make_cast(box, frame)), b.make_expr_stmt(publish),
                       b.make_expr_stmt(read), b.make_return(read)};
      CFuncAst f{};
      f.name = nested ? "read_nested" : "read_direct";
      f.locals = locals; f.local_count = 2;
      f.ret_type = u; f.body = b.make_block(body, 4);
      const auto out = print_c_function(a, f);
      assert(out.ok && !contains(out.text, "__builtin_memmove"));
      assert(contains(out.text, nested ? "__builtin_offsetof(struct Box, s.hi)"
                                      : "__builtin_offsetof(struct Box, direct)"));
      bodies += out.text;
    }
    for (const char* type : {"volatile uint32_t", "uint32_t", "const volatile uint16_t",
                             "const unsigned char"}) {
      std::string code = "#include <stdint.h>\nstruct S { ";
      code += type; if (indirect) code += "*";
      code += " hi; uint32_t filler[7]; };\nstruct Box { struct S s; ";
      code += type; if (indirect) code += "*";
      code += " direct; };\n"; code += bodies;
      const auto dir = native_exec::make_workspace("hex-member-qual-");
      assert(!dir.empty());
      const auto input = (dir / "read.c").string(), ir = (dir / "read.ll").string();
      { std::ofstream out(input); out << code; assert(out.good()); }
      const char* const flags[] = {"clang", "-std=c11", "-O2", "-S", "-emit-llvm", input.c_str(), "-o", ir.c_str(), nullptr};
      assert(run_argv_wait(flags) == 0);
      std::ifstream in(ir);
      const std::string llvm{std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>()};
      const bool observable = std::strstr(type, "volatile") != nullptr;
      assert(count_occurrences(llvm.c_str(), "load volatile ") == (observable ? 4u : 0u));
      assert(count_occurrences(llvm.c_str(), "load volatile i32") == (observable ? 4u : 0u));
      in.close(); std::filesystem::remove_all(dir);
      code += indirect ? R"(
void publish(uint8_t *p) {
  static uint32_t x = UINT32_C(0x87654321), y = UINT32_C(0xfedcba98);
  uint32_t *px = &x, *py = &y;
  __builtin_memcpy(p + __builtin_offsetof(struct Box, s.hi), &px, sizeof(px));
  __builtin_memcpy(p + __builtin_offsetof(struct Box, direct), &py, sizeof(py));
}
)" : R"(
  void publish(uint8_t *p) {
    uint32_t x = UINT32_C(0x87654321), y = UINT32_C(0xfedcba98);
    __builtin_memcpy(p + __builtin_offsetof(struct Box, s.hi), &x, 4);
    __builtin_memcpy(p + __builtin_offsetof(struct Box, direct), &y, 4);
  }
  )";
      code += R"(
int main(void) {
  return read_nested() != UINT32_C(0x87654321) || read_direct() != UINT32_C(0xfedcba98);
}
)";
      for (const char* cc : {"gcc", "clang"})
        assert(compile_and_run_c_cc(cc, code, "-O2", true, true));
    }
  }
}

// REG-FRAME-LVALUE. Preserve the identity of frame members and &*p,
// including a reassigned parameter when there is no room for frame_defs.
static void test_frame_lvalues() {
  static uint8_t storage[512 * 1024], work[128 * 1024];
  hex::Arena arena;
  init_arena(storage, sizeof(storage), arena);
  CAstBuilder b(&arena);
  const auto word = CType::u(64), half = CType::u(32), bytes = CType::ptr_to(CType::u(8));
  const auto ptr = CType::ptr_to(half), st = CType::struct_t("S");
  auto* frame = b.make_var("stack_frame", bytes);
  auto* full = b.make_deref(b.make_cast(CType::ptr_to(word), frame));
  auto* high = b.make_binary(CBIN_ADD, frame, b.make_const_int(4, word), bytes);
  auto* high_ptr = b.make_cast(ptr, high);
  auto* zero = b.make_const_int(0, half);
  std::string code = "#include <stdint.h>\nstruct S { uint32_t lo, hi; };\n"
                     "struct N { struct S s; uint32_t tail; };\n";
  auto render = [&](const char* name, CType ptype, CStmt* init, CExpr* member, bool tiny = false,
                    CExpr* integer_address = nullptr) {
    hex::Arena scratch;
    scratch.init_fixed(work, tiny ? 16u : sizeof(work));
    CDecl params[] = {b.make_decl("x", word), b.make_decl("p", ptype)};
    CDecl locals[] = {b.make_decl("stack_frame[16]", CType::u(8)), params[1],
                      b.make_decl("q", word, integer_address)};
    CStmt* body[] = {init, b.make_assign(full, b.make_var("x", word)), b.make_assign(member, zero),
                     b.make_return(b.make_binary(CBIN_ADD, full, member, word))};
    CFuncAst f{};
    f.name = name;
    f.params = params;
    f.param_count = tiny ? 2 : 1;
    f.locals = locals;
    f.local_count = integer_address ? 3 : init && !tiny ? 2 : 1;
    f.ret_type = word;
    f.body = b.make_block(body + !init, init ? 4 : 3);
    auto r = print_c_function(arena, f, {}, &scratch);
    assert(r.ok && scratch.used() == 0u);
    code += r.text;
    return std::string(r.text, r.text_len);
  };
  auto* base = b.make_cast(CType::ptr_to(st), frame);
  auto field = render("by_field", ptr, nullptr, b.make_field(b.make_deref(base), "hi", false, half));
  assert(contains(field.c_str(), "__builtin_offsetof(struct S, hi)") && !contains(field.c_str(), "sizeof(struct S)"));
  auto arrow = render("by_arrow", ptr, nullptr, b.make_field(base, "hi", true, half));
  assert(contains(arrow.c_str(), "__builtin_offsetof(struct S, hi)") && !contains(arrow.c_str(), "stack_frame)->hi"));
  auto* p = b.make_var("p", ptr);
  auto address = render("by_address", ptr, b.make_assign(p, b.make_addr_of(b.make_deref(high_ptr))), b.make_deref(p));
  assert(!contains(address.c_str(), "packed") && !contains(address.c_str(), "*p ="));
  // REG-FRAME-ADDRESS. Neither &a[i] nor &p->hi takes the address of
  // a packed temporary. The saved pointer still aliases the byte frame.
  auto* index = b.make_index(b.make_cast(ptr, frame), b.make_const_int(1, word), half);
  auto* member = b.make_field(base, "hi", true, half);
  for (auto* target : {index, member}) {
    const auto text = render(target == index ? "addr_index" : "addr_field", ptr,
                             b.make_assign(p, b.make_addr_of(target)), b.make_deref(p));
    assert(!contains(text.c_str(), "packed") && !contains(text.c_str(), "*p ="));
  }
  // REG-FRAME-ADDRESS. &p->s.hi and &p[i].hi reach the member through
  // another member or element. GCC warned about both, and the saved
  // pointer was no longer recognized as an alias of the byte frame.
  auto* outer = b.make_cast(CType::ptr_to(CType::struct_t("N")), frame);
  auto* nested = b.make_field(b.make_field(outer, "s", true, st), "hi", false, half);
  auto* element = b.make_field(b.make_index(base, b.make_binary(CBIN_BIT_AND, b.make_var("x", word),
                                                                b.make_const_int(0, word), word), st),
                               "hi", false, half);
  auto* deep = b.make_field(b.make_field(b.make_index(outer, b.make_const_int(0, word), CType::struct_t("N")),
                                         "s", false, st), "hi", false, half);
  const struct { const char* name; CExpr* target; const char* offset; } members[] = {
      {"addr_nested", nested, "__builtin_offsetof(struct N, s.hi)"},
      {"addr_element", element, "sizeof(struct S) + __builtin_offsetof(struct S, hi)"},
      {"addr_deep", deep, "sizeof(struct N) + __builtin_offsetof(struct N, s.hi)"}};
  for (const auto& m : members) {
    const auto text = render(m.name, ptr, b.make_assign(p, b.make_addr_of(m.target)), b.make_deref(p));
    assert(contains(text.c_str(), m.offset));
    assert(!contains(text.c_str(), "packed") && !contains(text.c_str(), "*p ="));
    // #10308 review 5120583437: an ordinary scalar value read or store
    // must touch only .hi, not copy .s or an entire indexed element.
    const auto direct = render((std::string(m.name) + "_value").c_str(), ptr, nullptr, m.target);
    assert(contains(direct.c_str(), m.offset));
    assert(!contains(direct.c_str(), ", sizeof(struct "));
  }
  auto tiny = render("by_param", ptr, b.make_assign(p, high_ptr), b.make_deref(p), true);
  assert(!contains(tiny.c_str(), "*p ="));
  auto qualified = bytes;
  qualified.is_const = 1;
  for (bool integer : {false, true}) {
    const auto decl = integer ? word : qualified;
    auto* addr = b.make_var("p", integer ? bytes : qualified);
    auto* init = b.make_assign(b.make_var("p", decl), integer ? b.make_cast(word, high) : high);
    auto text = render(integer ? "by_word" : "by_const", decl, init, b.make_deref(b.make_cast(ptr, addr)));
    assert(contains(text.c_str(), "(void*)(p)") && contains(text.c_str(), "(const void*)(p)"));
    auto* start = b.make_assign(b.make_var("p", decl), integer ? b.make_cast(word, frame) : frame);
    auto* sum = b.make_binary(CBIN_ADD, addr, b.make_const_int(4, word), bytes);
    render(integer ? "word_add" : "const_add", decl, start, b.make_deref(b.make_cast(ptr, sum)));
    auto* choice = b.make_ternary(b.make_var("x", word), addr, addr, bytes);
    render(integer ? "word_cond" : "const_cond", decl, init, b.make_deref(b.make_cast(ptr, choice)));
  }
  // &*q has pointer type even when the local declaration is an integer.
  auto* as_ptr = b.make_addr_of(b.make_deref(b.make_var("q", ptr)));
  render("word_addr", ptr, b.make_assign(p, as_ptr), b.make_deref(p), false, b.make_cast(word, high));
  code += R"(
int main(void) {
    volatile uint64_t x = 0x1122334455667788ULL;
    const uint32_t low = 0x55667788;
    return by_field(x) != low || by_arrow(x) != low || by_address(x) != low ||
           by_param(x, 0) != low || by_const(x) != low || by_word(x) != low ||
           addr_index(x) != low || addr_field(x) != low || word_addr(x) != low ||
           addr_nested(x) != low || addr_element(x) != low || addr_deep(x) != low ||
           addr_nested_value(x) != low || addr_element_value(x) != low || addr_deep_value(x) != low ||
           word_add(x) != low || const_add(x) != low || word_cond(x) != low || const_cond(x) != low;
}
)";
  for (const char* cc : {"gcc", "clang"}) {
    assert(check_c_syntax_cc(cc, code.c_str(), "-std=c11", "-Wall -Werror -Waddress-of-packed-member"));
    assert(compile_and_run_c_cc(cc, code, "-O2", true, true));
  }
}

// REG-RAW-WORD-VISITS. A shared store at 0x1019f61bc (corpus 2702)
// reached the compact threshold only when its expression was evicted.
// Force five nodes into one four-way set without depending on ASLR.
static void test_distinct_raw_words() {
  static uint8_t storage[512 * 1024];
  alignas(65536) static uint8_t colliding[65536];
  // ExprVisitGuard mixes (address >> 4) with (address >> 13).
  // Setting the same low bits in both terms cancels in the set index.
  constexpr size_t stride = (1u << 13) + (1u << 4);
  static_assert(stride >= sizeof(CExpr) && stride % alignof(CExpr) == 0);
  for (bool shared : {true, false}) {
    hex::Arena arena;
    init_arena(storage, sizeof(storage), arena);
    CAstBuilder b(&arena);
    const auto word = CType::u(64), bytes = CType::ptr_to(CType::u(8));
    CDecl param = b.make_decl("out", bytes);
    CStmt* body[16];
    CExpr* first = nullptr;
    for (unsigned i = 0; i < 16; ++i) {
      auto* addr = b.make_binary(CBIN_ADD, b.make_var("out", bytes), b.make_const_int(8 * i + 1, word), bytes);
      auto* slot = b.make_deref(b.make_cast(CType::ptr_to(word), addr));
      if (i < 5) slot = new (colliding + i * stride) CExpr(*slot);
      if (!i) first = slot;
      body[i] = b.make_assign(shared && i == 15 ? first : slot, b.make_const_int(i, word));
    }
    CFuncAst f{};
    f.name = "write_words";
    f.ret_type = CType::void_t();
    f.params = &param;
    f.param_count = 1;
    f.body = b.make_block(body, 16);
    const auto out = print_c_function(arena, f);
    assert(out.ok && contains(out.text, "__builtin_memcpy("));
    assert(contains(out.text, "sizeof(uint64_t)") == shared);
  }
}

// #10308, same raw-word path as the 9,202-instruction size regression.
// Cross declared element types at unaligned addresses, including overlap.
// Each destination observes the preceding stores, not a bulk copy.
static void test_compact_raw_words() {
  static uint8_t storage[512 * 1024];
  std::string code = "#include <stdint.h>\n#include <string.h>\n"
                     "struct Slots { volatile uint64_t *p; };\n";
  for (bool collision : {false, true}) {
    hex::Arena arena;
    init_arena(storage, sizeof(storage), arena);
    CAstBuilder b(&arena);
    const auto word = CType::u(64), raw = CType::ptr_to(CType::void_t()), bytes = CType::ptr_to(CType::u(8));
    const auto box = CType::struct_t("Slots", 1);
    CDecl params[] = {b.make_decl("out", raw), b.make_decl("src", raw), b.make_decl("box", box)};
    CStmt* body[21];
    for (unsigned i = 0; i < 20; ++i) {
      auto at = [&](const char* p) {
        auto* addr = b.make_binary(CBIN_ADD, b.make_cast(bytes, b.make_var(p, raw)),
                                   b.make_const_int(i * 8u + 1u, word), bytes);
        return b.make_deref(b.make_cast(CType::ptr_to(word), addr));
      };
      body[i] = b.make_assign(at("out"), at("src"));
    }
    auto* ext = b.make_field(b.make_var("box", box), "p", true, CType::ptr_to(word));
    body[20] = b.make_return(b.make_deref(ext));
    CFuncAst f{};
    f.name = collision ? "__hex_alias_u64" : "unaligned_words";
    f.params = params; f.param_count = 3; f.ret_type = word; f.body = b.make_block(body, 21);
    const auto out = print_c_function(arena, f);
    assert(out.ok && contains(out.text, "return *box->p;"));
    // 2-byte displacement: a scalar assignment between the two raw
    // 8-byte objects would itself be undefined (C11 6.5.16.1p3), even
    // when both pointers use aligned(1), may_alias. Require an actual
    // overlap-safe transfer, not luck on the observed compiler.
    assert(!contains(out.text, " = *(__hex_alias_u64*)"));
    assert(contains(out.text, "__builtin_memmove("));
    if (!collision) {
      assert(contains(out.text, "__builtin_memmove((uint8_t*)out + 1, (uint8_t*)src + 1, 8);"));
      assert(!contains(out.text, "__builtin_memcpy("));
    } else {
      assert(!contains(out.text, " may_alias"));
    }
    code += out.text;
  }
  code += R"(
int main(void) {
  uint32_t src[48]; uint16_t dst[96];
  unsigned char initial[sizeof src], expected[sizeof src];
  volatile uint64_t check = 9; struct Slots box = {&check};
  for (unsigned i = 0; i < sizeof src; ++i) initial[i] = (unsigned char)(i * 17 + 1);
  for (unsigned pass = 0; pass < 2; ++pass) {
    uint64_t (*copy)(void*,void*,struct Slots*) = pass ? __hex_alias_u64 : unaligned_words;
    memcpy(src, initial, sizeof src); memset(dst, 0x54, sizeof dst);
    memset(expected, 0x54, sizeof expected);
    memcpy(expected + 1, initial + 1, 160);
    if (copy(dst, src, &box) != 9 || memcmp(dst, expected, sizeof dst)) return 1;
    memcpy(expected, initial, sizeof expected);
    for (unsigned i = 0; i < 20; ++i) memmove(expected + 3 + 8*i, expected + 1 + 8*i, 8);
    if (copy((unsigned char*)src + 2, src, &box) != 9 || memcmp(src, expected, sizeof src)) return 2;
  }
  return 0;
}
)";
  for (const char* cc : {"gcc", "clang"})
    assert(compile_and_run_c_cc(cc, code, "-O2", true, true));
}

// REG-TRANSFER-CASTS. The copy of an unaligned frame word converts its
// address to void* once. A chain of pointer casts below it is noise, but
// a cast to W truncates the address and has to remain.
static void test_transfer_address_casts() {
  static uint8_t storage[512 * 1024], work[128 * 1024];
  hex::Arena arena;
  init_arena(storage, sizeof(storage), arena);
  CAstBuilder b(&arena);
  const auto word = CType::u(64), half = CType::u(32), bytes = CType::ptr_to(CType::u(8));
  const auto wide = CType::ptr_to(word), any = CType::ptr_to(CType::void_t());
  auto* frame = b.make_var("stack_frame", bytes);
  auto* slot = b.make_binary(CBIN_ADD, frame, b.make_const_int(4, word), bytes);
  auto render = [&](const char* name, CExpr* address) {
    hex::Arena scratch;
    scratch.init_fixed(work, sizeof(work));
    CDecl params[] = {b.make_decl("x", word)};
    CDecl locals[] = {b.make_decl("stack_frame[16]", CType::u(8)), b.make_decl("q", word, b.make_cast(word, slot))};
    auto* target = b.make_deref(b.make_cast(wide, address));
    CStmt* body[] = {b.make_assign(target, b.make_var("x", word)), b.make_return(target)};
    CFuncAst f{};
    f.name = name;
    f.params = params;
    f.param_count = 1;
    f.locals = locals;
    f.local_count = 2;
    f.ret_type = word;
    f.body = b.make_block(body, 2);
    auto r = print_c_function(arena, f, {}, &scratch);
    assert(r.ok && scratch.used() == 0u);
    return std::string(r.text, r.text_len);
  };
  std::string code = "#include <stdint.h>\n";
  const struct { const char* name; CExpr* address; } chains[] = {
      {"cast_void", b.make_cast(any, slot)},
      {"cast_word", b.make_cast(wide, slot)},
      {"cast_chain", b.make_cast(any, b.make_cast(wide, b.make_cast(any, slot)))},
      {"cast_integer", b.make_cast(any, b.make_cast(word, b.make_cast(any, slot)))}};
  for (const auto& c : chains) {
    const auto text = render(c.name, c.address);
    assert(contains(text.c_str(), "__builtin_memcpy((void*)("));
    for (const char* nested : {"(void*)((void*)(", "(void*)((uint64_t*)(", "(void*)((uint64_t)("})
      assert(!contains(text.c_str(), nested));
    for (const char* nested : {"(const void*)((void*)(", "(const void*)((uint64_t*)("})
      assert(!contains(text.c_str(), nested));
    code += text;
  }
  const auto low = render("cast_low", b.make_cast(wide, b.make_cast(half, b.make_var("q", word))));
  assert(contains(low.c_str(), "(uint32_t)"));
  code += R"(
int main(void) {
    volatile uint64_t x = 0x1122334455667788ULL;
    return cast_void(x) != x || cast_word(x) != x || cast_chain(x) != x || cast_integer(x) != x;
}
)";
  for (const char* cc : {"gcc", "clang"}) assert(compile_and_run_c_cc(cc, code, "-O2", true));
}

// REG-SCALAR-TABLE-WORD-SLOTS. When the table address is also used
// in integer arithmetic (a_xorp: ((uintptr_t)r ^ (uintptr_t)(r + 1)) & 8),
// the parameter prints as uint64_t. Computed 64-bit word loads and stores
// must still copy bytes so GCC/Clang -O2 preserve the caller's pointer swap.
static void test_scalar_table_computed_word_slots() {
  const auto fn = recompile_access(
      "a_xorp", {0xaa0003e2, 0x52800063, 0x4b010063, 0x2a0103e1,
                 0x91002000, 0x4a020000, 0xf8637845, 0x121d0000,
                 0xf8617844, 0xf8217845, 0xf8237844, 0xd65f03c0});
  assert(contains(fn.c_str(), "a_xorp(uint64_t a1"));
  assert(!contains(fn.c_str(), "*(uint64_t*)"));
  assert(contains(fn.c_str(), "__builtin_memmove("));
  assert(contains(fn.c_str(), "__builtin_memcpy("));
  const auto code = fn + R"(
int main(void) {
    int a, b, c, d;
    int *r[4] = {&a, &b, &c, &d};
    volatile unsigned i = 1;
    a_xorp((uint64_t)(uintptr_t)r, i);
    return r[1] != &c || r[2] != &b;
}
)";
  for (const char* cc : {"gcc", "clang"}) assert(compile_and_run_c_cc(cc, code, "-O2", true, true));
}

// REG-CTYPE-DECL. C11 7.1.4 allows <ctype.h> to define tolower(c) and
// isalpha(c) as macros. extern int32_t tolower(int32_t); is a syntax
// error behind the glibc ones at -O2. extern int32_t (tolower)(int32_t);
// is valid in both cases. Other names keep the plain declaration.
static void test_ctype_declarations() {
  static uint8_t storage[512 * 1024];
  hex::Arena arena;
  arena.init_fixed(storage, sizeof(storage));
  CAstBuilder b(&arena);
  const auto word = CType::i(32);
  const auto* sig = b.make_func_sig(word, &word, 1u, false);
  const char* const names[] = {"isalnum", "isalpha", "isblank", "iscntrl", "isdigit", "isgraph", "islower",
                               "isprint", "ispunct", "isspace", "isupper", "isxdigit", "tolower", "toupper", "abs"};
  std::string code, run = "int main(void) {\n    for (int c = -1; c < 256; ++c)\n        if (0";
  for (const char* name : names) {
    CDecl params[] = {b.make_decl("c", word)};
    CExpr* args[] = {b.make_var("c", word)};
    auto* call = b.make_call(name, args, 1u, word);
    call->call_sig = sig;
    CStmt* body[] = {b.make_return(call)};
    const std::string function = std::string("call_") + name;
    CFuncAst f{};
    f.name = function.c_str();
    f.params = params;
    f.param_count = 1u;
    f.ret_type = word;
    f.body = b.make_block(body, 1u);
    CPrinterOptions opts{};
    opts.emit_function_header = true;
    opts.emit_stdint_header = code.empty();
    const auto printed = print_c_function(arena, f, opts);
    assert(printed.ok && !printed.truncated);
    const bool macro = std::strcmp(name, "abs") != 0;
    const std::string wanted =
        macro ? "extern int32_t (" + std::string(name) + ")(int32_t);\n" : "extern int32_t abs(int32_t);\n";
    assert(contains(printed.text, wanted.c_str()));
    assert(contains(printed.text, ("return " + std::string(name) + "(c);").c_str()));
    // REG-CTYPE-UNPROTOTYPED. Even an empty parameter list invokes
    // function-like macros such as isblank() after <ctype.h>.
    call->call_sig = nullptr;
    const auto untyped = print_c_function(arena, f, opts);
    assert(untyped.ok && !untyped.truncated);
    const std::string decl = macro ? "extern int32_t (" + std::string(name) + ")();" : "extern int32_t abs();";
    assert(contains(untyped.text, decl.c_str()));
    code += printed.text;
    run += "\n            || !call_" + std::string(name) + "(c) != !(" + name + ")(c)";
  }
  run += ") return 1;\n    return call_tolower('Q') != 'q' || call_toupper('q') != 'Q' || !call_isdigit('7');\n}\n";
  for (const char* cc : {"gcc", "clang"})
    for (const char* opt : {"-O0", "-O2"})
      for (const char* header : {"", "#include <ctype.h>\n"})
        assert(compile_and_run_c_cc(cc, header + code + run, opt, false, true));
}

static void test_display_arity_permutations() {
  const CType word = CType::u(64u);
  for (unsigned first = 0; first < 3; ++first) {
    for (unsigned second = 0; second < 3; ++second) {
      if (first == second) continue;
      std::vector<uint8_t> buf(256u * 1024u);
      hex::Arena arena;
      init_arena(buf.data(), buf.size(), arena);
      CAstBuilder b(&arena);
      CType types[] = {word, word};
      CExpr* args[] = {b.make_const_int(1u, word), b.make_const_int(2u, word)};
      CFuncSig sigs[] = {{CType::void_t(), types, 1}, {word, types, 1}, {word, types, 2}};
      CStmt* sites[3]{};
      for (unsigned i = 0; i < 3; ++i) {
        auto* call = b.make_call("sub_target", args, sigs[i].param_count, sigs[i].ret_type);
        call->call_sig = &sigs[i];
        sites[i] = b.make_expr_stmt(call);
      }
      CStmt* stmts[] = {sites[first], sites[second], sites[3 - first - second]};
      CFuncAst fn{};
      fn.name = "wrapper";
      fn.ret_type = CType::void_t();
      fn.display_abi_gaps = true;
      fn.body = b.make_block(stmts, 3u);
      CPrinterOptions opts{};
      opts.emit_function_header = true;
      const auto pr = print_c_function(arena, fn, opts);
      assert(!pr.ok && pr.declaration_conflict);
    }
  }
}

int main() {
  test_display_arity_permutations();
  test_scalar_table_computed_word_slots();
  test_uxtw_slots();
  test_computed_word_slots();
  test_external_slot_after_frame_publication();
  test_external_scalar_member_qualifiers();
  test_escaped_frame_accesses();
  test_frame_lvalues();
  test_distinct_raw_words();
  test_compact_raw_words();
  test_transfer_address_casts();
  test_constant_table_offsets();
  test_raw_table_stores();
  test_mixed_pointer_table();
  test_byte_frame_accesses();
  test_byte_frame_expressions();
  test_overlapping_spill_bytes();
  test_indexed_pointer_alias();
  test_word_alias_access();
  test_word_alias_call_arguments();
  test_grouped_display_locals();
  if (std::system("command -v clang >/dev/null 2>&1 && command -v gcc >/dev/null 2>&1") != 0) {
    std::fprintf(stderr, "test_c_printer_native: required clang and gcc not both available\n");
    return EXIT_FAILURE;
  }
  test_ctype_declarations();
  test_indirect_x8_mixed_call_extern_declarations();
  test_complement_address();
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
  test_display_word_sentinel();
  test_integer_grouping_and_literals();
  test_minimal_parens_and_casts();
  test_decl_aggregation_indent_and_linemap();
  test_two_run_byte_determinism();
  test_unk_extern_decls_sorted_by_address();
  test_hidden_locals_do_not_exhaust_global_externs();
  test_truncation_and_exact_fit_boundaries();
  test_tight_arena_1mib_truncation_no_nul_realloc_oom();
  test_max_text_bytes_uint32_max_and_real_oom();
  test_headers_math_stdbool_g_externs_and_trailing_label();
  test_hex_string_boundaries_and_terminal_labels();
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
  test_resume_general_per_occurrence_continuation_ids();
  test_resume_general_per_occurrence_negative_guards();
  test_resume_x8_general_r13_wave2();
  test_resume_general_r13_c_512vars_extra_spills_and_extra_gp();
  test_resume_r14_agent_p_fixes();
  test_r15_agent_p_fixes();
  test_r16_agent_p_fixes();
  std::printf("test_c_printer_native: ALL PASS\n");
  return 0;
}
