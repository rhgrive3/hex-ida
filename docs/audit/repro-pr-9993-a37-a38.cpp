// A37/A38: synthetic C display only; the emitted source is never executed.
// Build at repository root: g++ -std=c++20 -O1 -Icpp/include -Icpp/src
// -Icpp/src/decompiler -ffunction-sections -fdata-sections -Wl,--gc-sections
// docs/audit/repro-pr-9993-a37-a38.cpp cpp/src/decompiler/ida_passes_wasm.cpp

#include "hex_ida_passes.hpp"
#include <cstdio>
#include <cstdlib>
#include <string>
#include <initializer_list>
#include <array>
#include <cstddef>

extern "C" void* hex_engine_scratch_alloc(uint32_t n) {
  alignas(std::max_align_t) static unsigned char scratch[8192];
  return n <= sizeof(scratch) ? scratch : nullptr;
}
static std::string format(char task, const std::string& s) {
  const char* a = s.data();
  uint32_t n = static_cast<uint32_t>(s.size());
  std::array<char, 4096> buf{};
  uint32_t len = 0;
  int rc = 0;
  if (task == 's' || task == 'S') {
    const std::string table = "xfreshyother";
    const HexIdaSubstPair pairs[] = {{0, 1, 1, 5}, {6, 1, 7, 5}};
    rc = hex_ida_subst_ident(a, n, table.data(), table.size(), pairs, 2,
                             task == 's' ? HEX_IDA_SUBST_SKIP_MEMBER : 0,
                             buf.data(), buf.size(), &len);
  } else if (task == 'n' || task == 'f') {
    rc = hex_ida_simplify_negations(a, n, task == 'f', buf.data(), buf.size(), &len);
  } else if (task == 'p') {
    rc = hex_ida_drop_redundant_parens(a, n, buf.data(), buf.size(), &len);
  } else if (task == 'c' || task == 'r') {
    const std::string names = "xyzfpuv1v2";
    constexpr auto k = HEX_IDA_VAR_IS_INT | HEX_IDA_VAR_IS_SIGNED;
    const HexIdaVarInfo vars[] = {
        {0, 1, 32, k}, {1, 1, 32, k}, {2, 1, 32, k}, {3, 1, 32, HEX_IDA_VAR_IS_FLOAT},
        {4, 1, 0, 0}, {5, 1, 32, HEX_IDA_VAR_IS_INT}, {6, 2, 32, k},
        {8, 2, 64, HEX_IDA_VAR_IS_INT}};
    const HexIdaSimplifyCtx ctx = {
        names.data(), static_cast<uint32_t>(names.size()), vars, 8, hex_ida_int_info("int", 3),
        HEX_IDA_SIMPLIFY_HAS_RET | (task == 'r' ? HEX_IDA_SIMPLIFY_REEXECUTABLE : 0u)};
    rc = hex_ida_simplify_statement(a, n, &ctx, buf.data(), buf.size(), &len);
  } else std::exit(3);
  if (rc < 0) {
    std::fprintf(stderr, "normal text fixture rc=%d\n", rc);
    std::exit(2);
  }
  return rc ? std::string(buf.data(), len) : s;
}

int main() {
  unsigned total = 0, failed = 0;
  auto check = [&](char task, const std::string& text, const std::string& want) {
    ++total;
    const auto got = format(task, text);
    if (got != want) {
      ++failed;
      std::fprintf(stderr, "case %u: %s\n  expected: %s\n  got: %s\n",
                   total, text.c_str(), want.c_str(), got.c_str());
    }
  };
  auto same = [&](char task, const std::string& text) { check(task, text, text); };
  // A37: a slash and a dereference must not join into a comment.
  for (const char* text : {"x/(*p)", "x+(+y)", "x-(-y)"}) same('p', text);
  check('p', "x/(((*p)))", "x/(*p)");
  check('p', "if (((x) + (y)) == (1)) return (z);", "if ((x + y) == 1) return z;");
  check('s', R"c(show("x \" y", x, 'y', y); /* x */)c",
             R"c(show("x \" y", fresh, 'y', other); /* x */)c");
  check('s', "x = y; // x\n y = x;", "fresh = other; // x\n other = fresh;");
  check('s', "x = y; // x\\\n y;\n y = x;", "fresh = other; // x\\\n y;\n other = fresh;");
  check('s', "obj.x = node->y + x + x1;", "obj.x = node->y + fresh + x1;");
  check('S', "obj.x = node->y + x + x1;", "obj.fresh = node->other + fresh + x1;");
  same('s', R"c(show("x", 'y'); // x)c");
  for (const char task : {'p', 'n'}) {
    same(task, R"c(show("!(x == y)", "(x)"); /* !(x < y) */)c");
    same(task, "x += y; // (x) and !(x < y)");
  }
  for (const char* text : {"!(x = y < z)", "!(x <<= y < z)", "!(x >>= y < z)",
                           "!(x < y, z)", "!(x < y | z)", "!(x < y ^ z)", "!(x & y < z)",
                           "!(x < y ? z : 1)", "!(x < y && z)", "!(x < y || z)",
                           "!(x == ')' && z)", "!(x == ')' || z)", R"c(!(x < fn(")") && y))c",
                           "!(x < y /* ) */ && z)"}) same('n', text);
  check('n', "!(x == '>')", "x != '>'");
  check('n', "!(p == &x)", "p != &x");
  check('n', "!(x >> 2 >= y)", "x >> 2 < y");
  check('n', "!(node->x < y)", "node->x >= y");
  // A38: retain floating comparisons and uncertain casts, keep valid tidy-ups.
  same('p', "x / (*p)");
  for (const char* lit : {".5", "5.", "1e-3", "1.E2", "0x1.fp-3", "0X2P1", "(float)y", "(double)y"})
    same('n', std::string("!(x < ") + lit + ")");
  same('f', "!(x >= y)");
  check('n', "!(x < 0xFee2)", "x >= 0xFee2");
  check('n', R"c(!(x == fn("2.7")))c", R"c(x != fn("2.7"))c");
  for (const char task : {'c', 'r'}) {
    for (const char* expr : {"x && y", "x || y", "x && !y", "x && *p", "x && (z > y)",
                             "(int)(f + y)", "(int)((float)y + z)", "(int)(missing + 1)",
                             "(int)((int)f + missing)", "(int)((int)f + f)"})
      same(task, std::string("x = ") + expr + ";");
    same(task, "return (int)(y + f);");
    check(task, "x = (int)((int)f + y);", "x = (int)f + y;");
    check(task, "x = (int)(x + 1);", "++x;");
    check(task, "x = x - 1;", "--x;");
    check(task, "x = x + y;", "x += y;");
    check(task, "x = x & y;", "x &= y;");
    check(task, "x = x << 2;", "x <<= 2;");
    check(task, "case 1: return (int)(v1);", "case 1: return v1;");
  }
  // Independent checks: keep token boundaries, comments and expression scope.
  for (const char* text : {"return(x);", "return(x + y);", "return(1);",
                           "fn/*note*/(x);", "(*p) /*note*/ ++;", "fn((x // note\n));",
                           "return (x // note\n);", "x = (y // note\r\n);"}) same('p', text);
  check('p', R"c(return (fn("a // b"));)c", R"c(return fn("a // b");)c");
  check('p', "if (((x // note\n))) return (y);", "if (((x // note\n))) return y;");
  check('s', "obj. x = node->/* y */ y + x;", "obj. x = node->/* y */ y + fresh;");
  check('S', "obj. x = node->/* y */ y + x;", "obj. fresh = node->/* y */ other + fresh;");
  check('s', "x = y; // x\\\r\n y;\r\n y = x;", "fresh = other; // x\\\r\n y;\r\n other = fresh;");
  check('s', "x = y; // x\r y = x;", "fresh = other; // x\r other = fresh;");
  for (const char* text : {"!(x++ & y < z)", "!(x-- & y != z)",
                           "!(z == y++ & x)", "!(z > y-- & x)"}) same('n', text);
  for (const char task : {'c', 'r'}) {
    check(task, "x = (int)(y, z);", "x = (y, z);");
    check(task, "x = (int)(x + 1, y);", "x = (x + 1, y);");
    check(task, "x = (int)(y + 0xFE);", "x = y + 0xFE;");
    for (const char* text : {"x = (int)(y + .5);", "x = (int)(y + 1e-2);",
                             "return (int)(0x1p3 + y);", "return (x // note\n);",
                             "x = (y // note\n);", "x = y && x;"}) same(task, text);
  }
  std::printf("A37/A38 C text: %u/%u\n", total - failed, total);
  return failed ? 1 : 0;
}
