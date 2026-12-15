// C source layout only. Build at repository root with g++ -std=c++20 -O1
// -Icpp/include -Icpp/src -Icpp/src/decompiler -ffunction-sections -fdata-sections
// docs/audit/repro-pr-9993-a44.cpp cpp/src/analysis/type_arena.cpp
// cpp/src/decompiler/{ida_style_ctrl,ida_style_prep,ida_passes_wasm}.cpp -Wl,--gc-sections
#include <cstdlib>
#include <cstdio>
#include <initializer_list>
#include <string>
#include <utility>
#include <vector>
#include "ida_style_common.hpp"

using Lines = std::vector<std::string>;
static Lines render(std::initializer_list<std::pair<int, const char*>> lines) {
  using namespace hex_style;
  VolatileArena a(HEX_ARENA_SLOT_VOLATILE_B);
  StyleCtx ctx(a, 0u, 100000u, 0u, 8u, 1);
  AVec<StyleRec> body{};
  for (const auto& [indent, line] : lines) {
    StyleRec rec = ctx.make_rec(-1, indent, str_c(line), 0u, 0u, {}, HEX_STYLE_KIND_STMT);
    rec.set_blank(*line == 0);
    if (!body.push(a, rec)) std::exit(2);
  }
  run_post_names_ctrl(ctx, {}, {}, body, {});
  if (ctx.check_oom()) std::exit(2);
  Lines result;
  for (uint32_t i = 0; i < body.len; ++i) {
    if (!body[i].blank() && !body[i].removed()) result.emplace_back(body[i].code.p, body[i].code.n);
  }
  return result;
}

int main() {
  unsigned checks = 0, failed = 0;
  auto test = [&](const char* name, bool ok) {
    ++checks;
    if (!ok) { std::fprintf(stderr, "unexpected layout: %s\n", name); ++failed; }
  };
  // Removing these braces would attach the outer else to the inner if.
  test("same line", render({{1, "if (x) {"}, {2, "if (y) z++;"}, {1, "} else {"}, {2, "z--;"}, {1, "}"}})
      == Lines{"if ( x ) {", "if ( y ) z++;", "} else", "z--;"});
  for (bool blank : {false, true}) {
    const auto body = blank
        ? render({{1, "if (x) {"}, {2, "if (y) z++;"}, {1, "}"}, {1, ""}, {1, "else {"}, {2, "z--;"}, {1, "}"}})
        : render({{1, "if (x) {"}, {2, "if (y) z++;"}, {1, "}"}, {1, "else {"}, {2, "z--;"}, {1, "}"}});
    test(blank ? "blank before else" : "next line", body == Lines{"if ( x ) {", "if ( y ) z++;", "}", "else", "z--;"});
  }
  test("not a keyword", render({{1, "if (x) {"}, {2, "iffy++;"}, {1, "} else {"}, {2, "z--;"}, {1, "}"}})
      == Lines{"if ( x )", "iffy++;", "else", "z--;"});
  auto fold = [](const char* head) {
    return render({{1, head}, {2, "return 4;"}, {1, "return 5;"}});
  };
  for (const std::string cond : {"x = y", "x, y", "x += y", "x <<= y", "x >>= y"}) {
    test(cond.c_str(), fold(("if (" + cond + ")").c_str()) == Lines{"return (" + cond + ") ? 4 : 5;"});
  }
  for (const std::string cond : {"x <= y", "x != y", "x == y", "f(x, y)", "x == '='", "(x = y)"}) {
    test(cond.c_str(), fold(("if (" + cond + ")").c_str()) == Lines{"return " + cond + " ? 4 : 5;"});
  }
  for (unsigned n : {50u, 51u}) {
    const std::string cond = "x = " + std::string(n, 'y');
    const auto body = fold(("if (" + cond + ")").c_str());
    test("72 column budget", n == 50 ? body == Lines{"return (" + cond + ") ? 4 : 5;"}
                                      : body == Lines{"if ( " + cond + " )", "return 4;", "return 5;"});
  }
  std::printf("A44: %u/%u\n", checks - failed, checks);
  return failed ? 1 : 0;
}
