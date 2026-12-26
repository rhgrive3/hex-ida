// Part 3 C7: drive the actual structuring and negation entry points.
#include "hex_ida_structure.hpp"

#include <cassert>
#include <cstdio>
#include <string>
#include <vector>

namespace {
using std::string;
using Lines = std::vector<string>;

// One leading space per indentation level. Reconstruct unchanged records too.
string structure(const Lines& lines) {
  string text, original;
  std::vector<HexStructInRec> input;
  for (const auto& line : lines) {
    auto depth = line.find_first_not_of(' ');
    const auto code = line.substr(depth);
    input.push_back({uint32_t(text.size()), uint32_t(code.size()), 0, 0, uint8_t(depth), 0});
    text += code;
    original += code + "\n";
  }
  HexStructOutRec output[64]{};
  char buf[4096];
  HexStructFuncArgs a{};
  a.text_buf = text.data();
  a.text_len = text.size();
  a.in_recs = input.data();
  a.in_rec_count = input.size();
  a.out_code_buf = buf;
  a.out_code_cap = sizeof(buf);
  a.out_recs = output;
  a.out_rec_cap = 64;
  const int rc = hex_struct_loops(&a);
  assert(rc == 0 || rc == 1);
  if (!rc) return original;
  string result;
  for (unsigned i = 0; i < a.out_rec_count; ++i) {
    const auto& r = output[i];
    if (r.flags & (HEX_STRUCT_OF_MODIFIED_CODE | HEX_STRUCT_OF_SYNTHETIC)) {
      result.append(buf + r.code_off, r.code_len);
    } else {
      const auto& rec = input.at(r.orig_idx);
      result.append(text, rec.code_off, rec.code_len);
    }
    result += "\n";
  }
  return result;
}

string negate(const string& cond) {
  char buf[256];
  uint32_t len = 0;
  const int rc = hex_struct_negate_cond(cond.data(), cond.size(), nullptr, 0, 0, buf, sizeof(buf), &len);
  assert(rc == HEX_STRUCT_NEG_OK);
  return string(buf, len);
}

string branch(const string& cond) {
  return structure({"if (" + cond + ") {", " record();", " return 33;", "}", "return 0;"});
}
} // namespace

int main() {
  int failures = 0;
#define CHECK(expr) do { if (!(expr)) { ++failures; std::fprintf(stderr, "line %d: %s\n", __LINE__, #expr); } } while (0)
  // C7-001/008. Both early exits and enclosing guards describe pre-assignment values.
  for (bool enclosing : {false, true}) {
    auto loop = [enclosing](string guard, Lines setup, string cond) {
      Lines body = {"if (" + guard + ") {"};
      const string pad = enclosing ? " " : "";
      if (!enclosing) body.insert(body.end(), {" return 0;", "}"});
      for (const auto& s : setup) body.push_back(pad + s);
      body.insert(body.end(), {pad + "do {", pad + " work(i);", pad + " ++i;", pad + "} while (" + cond + ");"});
      if (enclosing) body.push_back("}");
      return structure(body);
    };
    const string direct = enclosing ? "i < n" : "i >= n";
    const string bound = enclosing ? "n > 0" : "n <= 0";
    CHECK(loop(direct, {"i = n;"}, "i < n").find("do {") != string::npos);
    CHECK(loop(direct, {"n = 0;", "i = 0;"}, "i < n").find("do {") != string::npos);
    CHECK(loop(bound, {"n = 0;", "i = 0;"}, "i < n").find("do {") != string::npos);
    CHECK(loop(bound, {"i = 0;", "n = 0;"}, "i < n").find("do {") != string::npos);
    CHECK(loop(bound, {"k = n = 0;", "i = 0;"}, "i < n").find("do {") != string::npos);
    if (enclosing) {
      CHECK(loop("n > 0 && (n = 0, ok)", {"i = 0;"}, "i < n").find("do {") != string::npos);
      CHECK(loop("a || b && n > 0", {"i = 0;"}, "i < n").find("do {") != string::npos);
      CHECK(loop("a && n > 0", {"i = 0;"}, "i < n").find("for (") != string::npos);
    }
    // C7-003: n=256 narrows to zero. C7-004: 0x80000000u becomes negative.
    CHECK(loop(bound, {"i = (uint8_t)n;"}, "i != 0").find("do {") != string::npos);
    CHECK(loop(bound, {"i = 0;"}, "(int32_t)i < (int32_t)n").find("do {") != string::npos);
    CHECK(loop(enclosing ? "(uint32_t)n > 0" : "(uint32_t)n <= 0", {"i = 0;"}, "i < n").find("do {") != string::npos);
    CHECK(loop(bound, {"k = 1;", "i = 0;", "j = 2;"}, "i < n").find("for (i = 0; i < n; ++i)") != string::npos);
    CHECK(loop(bound, {"i = n;"}, "i != 0").find("for (i = n; i != 0; ++i)") != string::npos);
  }

  // C7-002. Casts on any operand can change the first comparison.
  CHECK(structure({"i = 255;", "do {", " work(i);", " ++i;", "} while ((int8_t)i > 0);"}).starts_with("i = 255;\ndo {"));
  CHECK(structure({"i = (uint8_t)256;", "do {", " ++i;", "} while (i != 0);"}).find("do {") != string::npos);
  CHECK(structure({"i = 0;", "do {", " ++i;", "} while ((uint8_t)256 > i);"}).find("do {") != string::npos);
  CHECK(structure({"i = (0);", "do {", " ++i;", "} while ((i) < (10));"}).starts_with("for ("));

  // C7-005. Loop-local names must not escape in either a test or a return.
  CHECK(structure({"while (1) {", " int x = read();", " if (x == 0) break;", "}"}).starts_with("while (1) {"));
  CHECK(structure({"while (1) {", " int x = read();", " if (done) {", "  return x;", " }", "}"}).starts_with("while (1) {"));
  CHECK(structure({"while (1) {", " x = read();", " if (x == 0) break;", "}"}).ends_with("} while (x != 0);\n"));

  CHECK(structure({"while (1) {", " int y = f(x);", " if (x == 0) break;", "}"}).ends_with("} while (x != 0);\n"));

  // C7-006. Quoted parentheses, escaped delimiters, and a real trailing operand.
  CHECK(negate(R"c(!(foo(")")))c") == R"c(foo(")"))c");
  CHECK(negate("!(foo('('))") == "foo('(')");
  CHECK(negate(R"c(!(foo("\")")))c") == R"c(foo("\")"))c");
  CHECK(negate(R"c(!(foo(")")) && bar)c") == R"c(!(!(foo(")")) && bar))c");

  // C7-007. No partial match, including inside an otherwise canonical composite.
  for (const string& expr : {"(__hex_nzcv & 40) != 0", "(__hex_nzcv & 80u) == 0u",
                             "(__hex_nzcv & 20) != 0", "(__hex_nzcv & 6) == 20",
                             "((__hex_nzcv >> 30) & 1) == (__hex_nzcv & 1)",
                             "((__hex_nzcv & 2) != 0) && ((__hex_nzcv & 40) == 0)",
                             "(__hex_nzcv & 4) == 0 + 1", "(other__hex_nzcv & 4) == 0"}) {
    CHECK(branch(expr) == "if (" + expr + ") {\nrecord();\nreturn 33;\n}\nreturn 0;\n");
  }
  // Bind the actual inverted predicate to compiled C expressions and check
  // the entire NZCV domain (N Z C V, four bits).
#define FLAG(expr) {#expr, [](unsigned __hex_nzcv) { return (expr); }}
  struct Predicate { const char* text; bool (*eval)(unsigned); };
  const Predicate predicates[] = {
    FLAG((__hex_nzcv & 4u) != 0u), FLAG((__hex_nzcv & 4u) == 0u),
    FLAG((__hex_nzcv & 2u) != 0u), FLAG((__hex_nzcv & 2u) == 0u),
    FLAG((__hex_nzcv & 8u) != 0u), FLAG((__hex_nzcv & 8u) == 0u),
    FLAG((((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))),
    FLAG((((__hex_nzcv >> 3u) & 1u) != (__hex_nzcv & 1u))),
    FLAG(((__hex_nzcv & 4u) == 0u) && (((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))),
    FLAG(((__hex_nzcv & 4u) != 0u) || (((__hex_nzcv >> 3u) & 1u) != (__hex_nzcv & 1u))),
    FLAG(((__hex_nzcv & 2u) != 0u) && ((__hex_nzcv & 4u) == 0u)),
    FLAG(((__hex_nzcv & 2u) == 0u) || ((__hex_nzcv & 4u) != 0u)),
    FLAG((__hex_nzcv & 6) == 2), FLAG((__hex_nzcv & 6) != 2),
  };
  for (const auto& src : predicates) {
    const string out = branch(src.text);
    bool found = false;
    for (const auto& dst : predicates) {
      if (out != string("if (") + dst.text + ") {\nreturn 0;\n}\nrecord();\nreturn 33;\n") continue;
      found = true;
      for (unsigned flags = 0; flags < 16; ++flags) CHECK(src.eval(flags) != dst.eval(flags));
    }
    CHECK(found);
  }

  // C7-CAND-001. Closing two nested blocks on a single line must not
  // conceal the outer break or move it into the return tail outside the loop.
  CHECK(structure({"while (1) {", " if (a)", "  continue;", " while (b) {", "  if (c) {",
                   "   work();", "  } }", " if (stop) break;", " return 42;", "}"})
            .ends_with("if (stop) break;\nreturn 42;\n}\n"));
  CHECK(structure({"switch (x) {", " case 1: goto L1;", " case 2: goto L2;", " default: return 42;", "}",
                   "do {", " if (a) { if (b) {", "   work();", "  }", "L1:", "  work();", " }",
                   "L2:", " work();", "} while (cond);"}).find("case 1: goto L1;") != string::npos);
  CHECK(structure({"switch (x) {", " case 1: goto L1;", " case 2: goto L2;", " default: return 42;", "}",
                   "if (cond) {", " do {", "  if (a) { if (b) {", "    work();", "   }", "L1:", "   work();", "  }",
                   "L2:", "  work();", " } while (cond);", "}"}).find("case 1: goto L1;") != string::npos);
  CHECK(structure({"switch (x) {", " case 1: goto L1;", " case 2: goto L2;", " default: return 42;", "}",
                   "do {", " if (a) { work(); }", "L1:", " work();", "L2:", " work();", "} while (cond);"})
            .find("case 1:\nwork();") != string::npos);
  return failures ? 1 : 0;
}
