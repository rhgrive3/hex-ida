// A36: synthetic formatting inputs only. The resulting C text is never run.
// From the repository root:
// g++ -std=c++20 -O1 -Icpp/include -Icpp/src -Icpp/src/decompiler -ffunction-sections -fdata-sections -Wl,--gc-sections docs/audit/repro-pr-9993-a36.cpp cpp/src/decompiler/ida_passes_wasm.cpp -o /tmp/a36
#include "hex_ida_passes.hpp"
#include <cstdio>
#include <string>
#include <initializer_list>

struct Group {
  const char* name;
  unsigned pass = 0, total = 0;
  void check(bool ok) {
    ++total;
    if (ok) ++pass;
    else if (total - pass <= 3) std::fprintf(stderr, "FAIL: %s case %u\n", name, total);
  }
};

static bool mask(const std::string& code, int expected, unsigned count = 0,
                 const std::string& comment = {}) {
  const auto text = code + (comment.empty() ? "" : " " + comment);
  char masked[4096], plain[4096];
  HexIdaSpan spans[32]{};
  HexIdaMaskOut m{};
  int rc = hex_ida_mask(text.data(), text.size(), masked, sizeof(masked), spans, 32, &m);
  if (rc != expected) return false;
  if (rc != 1) return true;
  if (m.lit_count != count || text.substr(m.cmt_off, m.cmt_len) != comment) return false;
  uint32_t n = 0;
  int urc = hex_ida_unmask(masked, m.code_len, text.data(), text.size(), spans, m.lit_count,
                           plain, sizeof(plain), &n);
  if (!count) return urc == 0 && std::string(masked, m.code_len) == code;
  return urc == 1 && std::string(plain, n) == code;
}

static bool render(const std::string& text, int expected, const std::string& expanded = {}) {
  char out[4096];
  uint32_t n = 0;
  int rc = hex_ida_match_magic_division(text.data(), text.size(), out, sizeof(out), &n);
  return rc == expected && std::string(out, n) == expanded;
}

int main() {
  Group syntax{"code"}, literal{"quoted/comment"}, other{"ordinary controls"}, div{"division"};
  constexpr int invalid = -static_cast<int>(HEX_ERR_INVALID_ARG);
  for (std::string w : {"\u00a0", "\u1680", "\u2000", "\u2001", "\u2002", "\u2003",
                        "\u2004", "\u2005", "\u2006", "\u2007", "\u2008", "\u2009",
                        "\u200a", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000", "\ufeff"}) {
    syntax.check(mask("left" + w + "= right;", invalid));
    syntax.check(mask("puts(\"abc\");" + w + "x = y;", invalid));
    syntax.check(mask("a" + w + "= b /* note */;", invalid));
    syntax.check(mask("a =" + w + "b;", invalid, 0, "// note"));
    // Plain C whitespace handling does not apply to preserved text.
    literal.check(mask("puts(\"left" + w + "right\");", 1, 1));
    literal.check(mask("c = L'" + w + "';", 1, 1));
    literal.check(mask("a = b /* see" + w + "note */;", 1, 1));
    literal.check(mask("a = b;", 1, 0, "// see" + w + "note"));
    literal.check(mask("log(\"a\\\"" + w + "//b\", \"c\"); /*d" + w + "e*/", 1, 3,
                       "// f" + w + "g"));
  }
  for (std::string w : {" ", "\t", "\r", "\n", "\v", "\f"}) {
    other.check(mask("x" + w + "= y;", 0));
    other.check(mask("x" + w + "= \"hello\";", 1, 1));
  }
  for (std::string id : {"価格", "длина", "étage", "αβ"}) {
    other.check(mask(id + " = value;", 0));
    other.check(mask(id + " = \"ok\";", 1, 1, "// 注釈"));
  }
  div.check(render("", 0));
  div.check(render("subtotal + sales_tax", 0));
  div.check(render("((uint64_t)(uint32_t)n * 0xCCCCCCCDULL) >> 35", 1,
                   "(uint32_t)((uint32_t)n / 10)"));
  std::string sum = "item";
  while (sum.size() < 1018) sum += " + item";
  sum += std::string(1024 - sum.size(), ' ');
  div.check(render(sum, 0));
  div.check(render(sum + " ", invalid));
  div.check(render(sum + " + tax", invalid));
  unsigned failures = 0;
  for (const Group& g : {syntax, literal, other, div}) {
    std::printf("%s: %u/%u\n", g.name, g.pass, g.total);
    failures += g.total - g.pass;
  }
  return failures ? 1 : 0;
}
