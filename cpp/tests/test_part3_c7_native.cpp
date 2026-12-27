// Part 3 C7: drive the actual structuring and negation entry points.
#include "hex_ida_structure.hpp"
#include "decompiler/ida_structure_common.hpp"

#include <cassert>
#include <cstdio>
#include <limits>
#include <string>
#include <vector>

namespace {
using std::string;
using Lines = std::vector<string>;

// One leading space per indentation level. Reconstruct unchanged records too.
string structure(const Lines& lines, const string& params = {}) {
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
  a.sig_params_buf = params.data();
  a.sig_params_len = params.size();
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
    // Give dependency and cast controls explicit types so they exercise
    // those checks even when an unknown bound blocks the rewrite.
    auto loop = [enclosing, &failures](string guard, Lines setup, string cond, Lines body = {"int32_t i;", "int32_t n;"}) {
      body.push_back("if (" + guard + ") {");
      const string pad = enclosing ? " " : "";
      if (!enclosing) body.insert(body.end(), {" return 0;", "}"});
      for (const auto& s : setup) body.push_back(pad + s);
      const auto call = body.size() + 1;
      body.insert(body.end(), {pad + "do {", pad + " work(i);", pad + " ++i;", pad + "} while (" + cond + ");"});
      if (enclosing) body.push_back("}");
      // #10201: work(i) can declare i. Use +i to isolate the guard proof.
      CHECK(structure(body).find("do {") != string::npos);
      body[call] = pad + " work(+i);";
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
    // #10201: the original untyped positive could be uint8_t i, int32_t n
    // with n=256. Keep the exact for assertion with the missing premise.
    const Lines same = {"int32_t i;", "int32_t n;"};
    CHECK(loop(bound, {"i = n;"}, "i != 0", same).find("for (i = n; i != 0; ++i)") != string::npos);
    CHECK(loop(bound, {"i = n;"}, "i != 0", {}).find("do {") != string::npos);
    // #10201: a float typedef may round 16777217 down to 16777216.
    // Even n <= 0 falling through need not imply n > 0 (NaN).
    CHECK(loop(bound, {"i = 0;"}, "i < n", {}).find("do {") != string::npos);
    const string rounded = enclosing ? "n >= 16777217" : "n < 16777217";
    CHECK(loop(rounded, {"i = 16777216;"}, "i < n", {"scalar_t n;", "int32_t i;"}).find("do {") != string::npos);
    CHECK(loop(rounded, {"i = 16777216;"}, "i < n", {"int32_t i;"}).find("do {") != string::npos);
    CHECK(loop(rounded, {"i = 16777216;"}, "i < n", {"uint32 n;", "int32_t i;"}).find("do {") != string::npos);
    CHECK(loop(rounded, {"i = 16777216;"}, "i < n", same).find("for (") != string::npos);
    const string nonzero = enclosing ? "n != 0" : "n == 0";
    CHECK(loop(nonzero, {"i = n;"}, "i != 0", {"uint8_t i;", "int32_t n;"}).find("do {") != string::npos);
    CHECK(loop(nonzero, {"i = n;"}, "i != 0", {"uint8_t i;"}).find("do {") != string::npos);
    CHECK(loop(nonzero, {"i = n;"}, "i != 0", {"int32_t n;"}).find("do {") != string::npos);
    CHECK(loop(bound, {"i = n;"}, "i > 0", {"int8_t i;", "uint8_t n;"}).find("do {") != string::npos);
    CHECK(loop(bound, {"i = n;"}, "i > 0", {"int16_t i;", "uint8_t n;"}).find("for (") != string::npos);
    // At n=-1 the unsigned guard succeeds but the signed test fails.
    CHECK(loop(enclosing ? "n > 256U" : "n <= 256U", {"i = 256;"}, "i < n", same).find("do {") != string::npos);
    CHECK(loop(enclosing ? "256U < n" : "256U >= n", {"i = 256;"}, "n > i", same).find("do {") != string::npos);
    CHECK(loop(enclosing ? "n > 0x80000000" : "n <= 0x80000000", {"i = 256;"}, "i < n", same).find("do {") != string::npos);
    CHECK(loop(enclosing ? "n > 0U" : "n <= 0U", {"i = n;"}, "i > 0", same).find("do {") != string::npos);
    CHECK(loop(enclosing ? "n > 256" : "n <= 256", {"i = 256;"}, "i < n", same).find("for (") != string::npos);
  }

  // C7-002. Casts on any operand can change the first comparison.
  const string int_param("i\0int32_t\0", 10);
  CHECK(structure({"i = 255;", "do {", " work(+i);", " ++i;", "} while ((int8_t)i > 0);"}, int_param).starts_with("i = 255;\ndo {"));
  CHECK(structure({"i = (uint8_t)256;", "do {", " ++i;", "} while (i != 0);"}, int_param).find("do {") != string::npos);
  CHECK(structure({"i = 0;", "do {", " ++i;", "} while ((uint8_t)256 > i);"}, int_param).find("do {") != string::npos);
  CHECK(structure({"i = (0);", "do {", " ++i;", "} while ((i) < (10));"}, int_param).starts_with("for ("));

  // #10201. Admission is a single closed interval per sign. Comparing its
  // actual upper endpoint to the language type's limit checks every magnitude,
  // including the extra signed minimum and the 64-bit shift boundary.
  struct IntRange { uint32_t info; __int128 low; unsigned __int128 high; };
  std::vector<IntRange> ranges;
  auto check_limits = [&](const string& name, auto value) {
    using Limits = std::numeric_limits<decltype(value)>;
    const auto info = hex_struct::do_integer_info(hex_decomp::str_c(name.c_str()));
    if (info) ranges.push_back({info, Limits::min(), static_cast<unsigned __int128>(Limits::max())});
    const uint64_t neg_max = Limits::digits > 64 && Limits::is_signed
        ? UINT64_MAX : 0ULL - static_cast<uint64_t>(Limits::min());
    return hex_struct::do_init_limit(info, false) == static_cast<uint64_t>(Limits::max()) &&
           hex_struct::do_init_limit(info, true) == neg_max;
  };
  CHECK(check_limits("bool", false));
  CHECK(check_limits("int8_t", int8_t{}));
  CHECK(check_limits("uint8_t", uint8_t{}));
  CHECK(check_limits("int16_t", int16_t{}));
  CHECK(check_limits("uint16_t", uint16_t{}));
  CHECK(check_limits("int32_t", int32_t{}));
  CHECK(check_limits("uint32_t", uint32_t{}));
  CHECK(check_limits("int64_t", int64_t{}));
  CHECK(check_limits("uint64_t", uint64_t{}));
  CHECK(check_limits("__int128", __int128{}));
  CHECK(check_limits("unsigned __int128", static_cast<unsigned __int128>(0)));
  // Independent interval inclusion for every signed/unsigned width pair.
  CHECK(ranges.size() == 10);
  for (const auto& dst : ranges) for (const auto& src : ranges) {
    CHECK(hex_struct::do_assignment_preserves_range(dst.info, src.info) ==
          (dst.low <= src.low && src.high <= dst.high));
  }

  // #10201 r5063521973. The pre-test reads the stored value. Both
  // comparison orders and both guard paths must preserve the first work(i).
  auto do_loop = [&failures](Lines prefix, string init, string cond, string param = {}) {
    prefix.insert(prefix.end(), {"i = " + init + ";", "do {", " work(i);", " ++i;", "} while (" + cond + ");"});
    const string params = param.empty() ? string{} : string("i\0", 2) + param + '\0';
    CHECK(structure(prefix, params).find("do {\nwork(i);") != string::npos);
    prefix[prefix.size() - 3] = " work(+i);";
    return structure(prefix, params);
  };
  CHECK(do_loop({"uint8_t i;"}, "256", "i != 0") == "uint8_t i;\ni = 256;\ndo {\nwork(+i);\n++i;\n} while (i != 0);\n");
  CHECK(do_loop({"int8_t i;"}, "128", "0 < i").find("do {") != string::npos);
  CHECK(do_loop({"uint16_t i;"}, "0x10000U", "0 != i").find("do {") != string::npos);
  CHECK(do_loop({"uint32_t i;"}, "0x100000000ULL", "i != 0").find("do {") != string::npos);
  CHECK(do_loop({"uint8_t i;"}, "-1", "i != 255").find("do {") != string::npos);
  CHECK(do_loop({"int32_t i;"}, "-1", "i != 0xFFFFFFFFU").find("do {") != string::npos);
  CHECK(do_loop({"int64_t i;"}, "-1U", "i != 0xFFFFFFFFU").find("do {") != string::npos);
  CHECK(do_loop({"int64_t i;"}, "-0xFFFFFFFF", "i != 1").find("do {") != string::npos);
  CHECK(do_loop({"uint8_t i;"}, "010", "i != 8").find("do {") != string::npos);
  CHECK(do_loop({"uint64_t i;"}, "0x10000000000000000ULL", "i != 0").find("do {") != string::npos);
  CHECK(do_loop({"_Bool i;"}, "2", "i != 1").find("do {") != string::npos);
  CHECK(do_loop({}, "256", "i != 0").find("do {") != string::npos);
  CHECK(do_loop({"counter_t i;"}, "256", "i != 0").find("do {") != string::npos);
  CHECK(do_loop({}, "256", "i != 0", "uint8_t").find("do {") != string::npos);
  CHECK(do_loop({"uint8_t i;"}, "256", "i != 0", "uint32_t").find("do {") != string::npos);
  CHECK(do_loop({"uint8_t i;", "if (n == 256) {", " return 0;", "}"}, "256", "i != n").find("do {") != string::npos);
  CHECK(structure({"uint8_t i;", "if (n != 256) {", " i = 256;", " do {", "  work(+i);", "  ++i;",
                   " } while (i != n);", "}"}).find("do {") != string::npos);
  CHECK(do_loop({"uint8_t i;"}, "255", "i != 0").find("for (i = 255; i != 0; ++i)") != string::npos);
  CHECK(do_loop({"int8_t i;"}, "127", "0 < i").find("for (") != string::npos);
  CHECK(do_loop({"int8_t i;"}, "-128", "i != 0").find("for (") != string::npos);
  // #10201: even 0 and 1 add a read that may be volatile without a type.
  CHECK(structure({"i = (0);", "do {", " ++i;", "} while ((i) < (10));"}).starts_with("i = (0);\ndo {"));
  CHECK(do_loop({}, "1", "i != 0").find("do {") != string::npos);
  CHECK(do_loop({}, "1", "i != 0", "int").find("for (") != string::npos);
  CHECK(do_loop({"volatile int i;"}, "0", "i < 10").find("do {") != string::npos);
  CHECK(do_loop({}, "1", "i != 0", "volatile int").find("do {") != string::npos);
  for (const string ty : {"uint32", "int32", "_DWORD", "uint128"}) {
    CHECK(do_loop({ty + " i;"}, "256", "i != 0").find("do {") != string::npos);
    CHECK(do_loop({}, "256", "i != 0", ty).find("do {") != string::npos);
  }
  CHECK(do_loop({}, "256", "i != 0", "uint16_t").find("for (") != string::npos);
  CHECK(do_loop({"uint64_t i;"}, "0x100000000ULL", "i != 0").find("for (") != string::npos);
  for (const string& ty : {"long", "unsigned long", "size_t", "uintptr_t", "intptr_t"}) {
    CHECK(do_loop({ty + " i;"}, "0x100000000ULL", "i != 0").find("do {") != string::npos);
    CHECK(do_loop({}, "0x100000000ULL", "i != 0", ty).find("do {") != string::npos);
  }
  CHECK(do_loop({"unsigned long long i;"}, "0x100000000ULL", "i != 0").find("for (") != string::npos);

  // #10201: labels do not end the scope of a shadowing declaration.
  const string wide_param("i\0uint32_t\0", 11);
  CHECK(structure({"switch (x) {", " case 0:", "  work(7);", "  uint8_t i;", " case 1:",
                   "  i = 256;", "  do {", "   work(+i);", "   ++i;", "  } while (i != 0);", "  break;", "}"},
                  wide_param).find("i = 256;\ndo {\nwork(+i);") != string::npos);
  CHECK(structure({"{", " uint8_t i;", "L:", " i = 256;", " do {", "  work(+i);",
                   "  ++i;", " } while (i != 0);", "}"}, wide_param).find("do {") != string::npos);
  CHECK(do_loop({"{", "uint32_t i;", "}"}, "256", "i != 0", "uint8_t").find("do {") != string::npos);
  CHECK(do_loop({"typedef uint8_t uint32;", "uint32 i;"}, "256", "i != 0").find("do {") != string::npos);

  // #10201: C11 digraphs and trigraphs are braces too. A declaration
  // between them does not determine the width of the subsequent assignment.
  CHECK(do_loop({"if (x) <%", " uint32_t i;", "%>"}, "256", "i != 0", "volatile uint8_t").find("do {") != string::npos);
  CHECK(do_loop({"if (x) ?" "?<", " uint32_t i;", "?" "?>" }, "256", "i != 0", "uint8_t").find("do {") != string::npos);
  auto step_loop = [](Lines body, string step) {
    Lines rows{"int32_t i;", "i = 1;", "do {"};
    for (const auto& line : body) rows.push_back(" " + line);
    rows.insert(rows.end(), {" " + step + ";", "} while (i != 0);"});
    return structure(rows);
  };
  // #10201: a typedef followed by (i) declares a new i, even with no space.
  for (const string decl : {"counter_t (i);", "counter_t(i);", "counter_t ((i));"}) {
    CHECK(step_loop({"p = &i;", decl, "i = 7;", "work(p, i);"}, "--i").find("do {") != string::npos);
  }
  CHECK(step_loop({"work(i);"}, "i = i - 1").find("do {") != string::npos);
  CHECK(step_loop({"work(i);"}, "i++").find("do {") != string::npos);
  CHECK(step_loop({"work(p, i);"}, "--i").find("for (i = 1; i != 0; --i)") != string::npos);
  CHECK(step_loop({"uint8_t i = 2;", "work(+i);"}, "--i").find("do {") != string::npos);
  CHECK(step_loop({"counter_t i = 2;", "work(+i);"}, "--i").find("do {") != string::npos);
  CHECK(step_loop({"int delta = 1;", "work(+i);"}, "i -= delta").find("do {") != string::npos);
  CHECK(step_loop({"work(+i);", "if (x)"}, "--i").find("do {") != string::npos);
  CHECK(step_loop({"work(+i);"}, "i = i + 1U").find("i = i + 1U") != string::npos);
  CHECK(step_loop({"work(+i);"}, "i = i - 1LL").find("i = i - 1LL") != string::npos);
  CHECK(step_loop({"work(+i);"}, "i = (int32_t)(i + 1U)").find("do {") != string::npos);
  CHECK(step_loop({"work(+i);"}, "i = i - 1").find("for (i = 1; i != 0; --i)") != string::npos);
  CHECK(step_loop({"work(+i);"}, "i++").find("for (i = 1; i != 0; i++)") != string::npos);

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
