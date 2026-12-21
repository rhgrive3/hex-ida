// #9993 A42 (batch 8) + A43 (batch 9): labels only, never evaluated as code.
// g++ -std=c++20 -O1 -ffunction-sections -fdata-sections -Icpp/include
// docs/audit/repro-pr-9993-a42-a43.cpp cpp/src/decompiler/ida_structure_wasm.cpp
// -Wl,--gc-sections -o /tmp/a42-a43 && /tmp/a42-a43
#include <cstdio>
#include <initializer_list>
#include <string>
#include "hex_ida_structure.hpp"

int main() {
  unsigned checks = 0, failed = 0;
  const auto check = [&](const char* group, const std::string& text, bool ok) {
    ++checks;
    if (!ok) {
      ++failed;
      std::fprintf(stderr, "%s: %s\n", group, text.c_str());
    }
  };
  const auto single = [&](const std::string& left, const std::string& sign, uint8_t op,
                          const std::string& right) {
    const std::string text = left + sign + right;
    HexStructTopCmp pos{};
    int rc = hex_struct_find_top_cmp(text.data(), static_cast<uint32_t>(text.size()), &pos);
    check("single", text, rc == 1 && pos.op_off == left.size() && pos.op_len == sign.size() &&
          pos.op_code == op && text.substr(pos.op_off, pos.op_len) == sign);
  };
  const auto skip = [&](const char* group, const std::string& text) {
    HexStructTopCmp pos{};
    check(group, text, hex_struct_find_top_cmp(text.data(), static_cast<uint32_t>(text.size()), &pos) == 0);
  };

  // Common to A42 and A43: only the outer separator counts, even after
  // escaped quotes, punctuation, nested captions or multibyte text.
  single(R"cap("表示 == > , ? [" )cap", "==", HEX_STRUCT_CMP_EQ, " title");
  single(R"cap("a \" < \" b" )cap", "!=", HEX_STRUCT_CMP_NE, " caption");
  single(R"cap('>' )cap", "<", HEX_STRUCT_CMP_LT, " end");
  single(R"cap('\'' )cap", "<=", HEX_STRUCT_CMP_LE, " letter");
  single("label(a == b, c) ", ">", HEX_STRUCT_CMP_GT, " value[index < limit]");
  single("page[mode | 1] ", ">=", HEX_STRUCT_CMP_GE, " (left = right)");
  single("count << 1 ", "<", HEX_STRUCT_CMP_LT, " end >> 1");
  single("entry->title ", "!=", HEX_STRUCT_CMP_NE, " next->title");
  single("&left ", "==", HEX_STRUCT_CMP_EQ, " &right");
  single("(left & right) ", "==", HEX_STRUCT_CMP_EQ, " end");
  single("name ", "==", HEX_STRUCT_CMP_EQ, R"cap("x == y || [")cap");
  for (const char* text : {R"cap("x == y")cap", "'<'", "(count == 1)", "list[name != key]",
                           "label(first < next, other)", "left == (right != end) == next",
                           "count < next < end", "caption", "left ? key : count < end",
                           "left == right && shown", "shown || count > limit"}) {
    skip("nested or ambiguous", text);
  }
  for (const char* op : {",", "^", "|", "&", "=", "+=", "-=", "*=", "/=", "%=", "&=", "<<=", ">>="}) {
    skip("compound", std::string("count ") + op + " start == end");
  }
  for (const char* left : {"count", "label(value)", "color[index]"}) {
    skip("binary ampersand", std::string(left) + " & mode == end");
  }
  // A42 additionally protects an ampersand following a closed quote.
  skip("A42 quoted left", "'a' & mode == end");
  skip("A42 quoted left", R"cap("a" & mode == end)cap");
  // Subsequent contract: postfix punctuation is not a unary prefix either.
  skip("later postfix", "index++ & mode == end");
  skip("later postfix", "index-- & mode == end");
  std::printf("A42/A43: %u/%u\n", checks - failed, checks);
  return failed ? 1 : 0;
}
