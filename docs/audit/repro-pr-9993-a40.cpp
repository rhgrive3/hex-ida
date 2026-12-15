// #9993 A40, displayed condition captions and step labels only. Build at repository root:
// g++ -std=c++20 -O1 -ffunction-sections -fdata-sections -Icpp/include -Icpp/src
// -Icpp/src/decompiler docs/audit/repro-pr-9993-a40.cpp
// cpp/src/decompiler/ida_structure_common.cpp -Wl,--gc-sections -o /tmp/a40 && /tmp/a40
#include <cstdio>
#include <initializer_list>
#include <string>
#include "ida_structure_common.hpp"

int main() {
  unsigned checks = 0, failed = 0;
  const auto check = [&](const char* group, const std::string& text, bool ok) {
    ++checks;
    if (!ok) {
      ++failed;
      std::fprintf(stderr, "%s: %s\n", group, text.c_str());
    }
  };
  // These invented strings are captions, never evaluated as code.
  const auto heading = [&](const char* group, const std::string& text, bool expected) {
    check(group, text, hex_struct::has_side_effect_cond(hex_decomp::str_c(text.c_str())) == expected);
  };
  for (const char* label : {"++count", "count++", "--count", "count--", "count = 2",
                            "count += 2", "count -= 2", "count *= 2", "(int)count++",
                            "show()", "show (count)", "count == show((int)next)"}) {
    heading("heading", label, true);
  }
  for (const char* label : {"count", "count + 1", "count == 2", "count != 2", "count <= 2",
                            "count >= 2", "(int)count", "(unsigned int)count", "sizeof(count)",
                            "count == '='", R"cap("show()" == caption)cap", R"cap("a \"show()\" ++" == caption)cap",
                            R"cap('show()' == caption)cap", R"cap("++ -- = show()" != caption)cap"}) {
    heading("plain", label, false);
  }
  for (const char* label : {R"cap("show()" == writeTitle())cap", R"cap("++" == label && ++count)cap",
                            R"cap('show()' == label && count = 2)cap"}) {
    heading("after quote", label, true);
  }
  // The later fix also treats shifts with assignment differently from comparisons.
  for (const char* label : {"count <<= 2", "count >>= 2"}) heading("later shift", label, true);

  const auto step = [&](const std::string& text, bool expected) {
    hex_struct::SimpleStep out{};
    const bool accepted = hex_struct::parse_simple_step(hex_decomp::str_c(text.c_str()), &out);
    const std::string body = text.substr(0, text.size() - 1);
    check("step", text, accepted == expected &&
          (!accepted || (out.var_name.eq_c("count") && out.expr.eq_c(body.c_str()))));
  };
  for (const char* label : {"count++;", "++count;", "count--;", "--count;", "count += 1;",
                            "count = count + 1;", "count += (int)next;", "count += sizeof(next);",
                            R"cap(count += "show()";)cap", R"cap(count += "a \"show()\"";)cap", "count += 'show()';"}) {
    step(label, true);
  }
  for (const char* label : {"count += show();", "count = count + show(title);",
                            R"cap(count += "show()" + refresh();)cap", "count == next;", "count = next;"}) {
    step(label, false);
  }
  std::printf("A40: %u/%u\n", checks - failed, checks);
  return failed ? 1 : 0;
}
