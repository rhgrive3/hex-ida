#include <cstdint>
#include <cstdio>
#include <string>

#include "decompiler/ida_expr_ast.hpp"
#include "decompiler/ida_frame_common.hpp"
#include "decompiler/ida_layout_common.hpp"
#include "hex_ida_webs.hpp"

using hex_decomp::Str;
using hex_decomp::str_c;
using hex_decomp::VolatileArena;

#define CHECK(expr) do { if (!(expr)) { \
  std::fprintf(stderr, "line %d: %s\n", __LINE__, #expr); \
  ++failures; \
} } while (0)

static int check_declarations() {
  int failures = 0;
  VolatileArena arena;
  hex_layout::LayoutCtx ctx{&arena};
  hex_layout::AVec<hex_layout::Rec> body, top, exec;
  // C8-001. Indentation can be flat across a block boundary. Hoisting
  // the shadows would put conflicting declarations in the outer scope.
  const char* lines[] = {
    "int first;", "work();", "int x = 1;", "char buf[8], tail;", "volatile int flag;",
    "{", "long x, other;", "{", "int other;", "}", "int buf;", "int tail;", "int flag;", "}",
    "int fresh;"
  };
  for (const char* line : lines) {
    hex_layout::Rec rec;
    rec.indent = 1;
    rec.code = str_c(line);
    CHECK(body.push(arena, rec));
  }
  hex_layout::partition_and_hoist_decls(ctx, body, 1, top, exec);
  CHECK(!ctx.check_oom());
  CHECK(top.len == 2 && top[0].code.eq_c("int first;") && top[1].code.eq_c("int fresh;"));
  CHECK(exec.len == body.len - 2);
  for (uint32_t i = 0; i < exec.len; ++i) {
    CHECK(i + 1 < body.len && exec[i].code.eq(body[i + 1].code));
  }
  return failures;
}

static int check_frame_offsets() {
  int failures = 0;
  VolatileArena arena;
  Str out{};
  hex_frame::DerefMatch match{};
  // C8-002. Build the expected sum independently at wider precision.
  for (int64_t a : {INT64_MIN, -INT64_MAX, int64_t(-1), int64_t(1), INT64_MAX}) {
    for (int64_t b : {INT64_MIN, -INT64_MAX, int64_t(-2), int64_t(-1), int64_t(1), INT64_MAX}) {
      const auto chain = [](int64_t n) -> std::string {
        if (n == INT64_MIN) return " - 9223372036854775807 - 1";
        return n < 0 ? " - " + std::to_string(-n) : " + " + std::to_string(n);
      };
      const std::string nested = "(sp" + chain(a) + ")" + chain(b);
      const std::string deref = "*(int *)(uintptr_t)(" + nested + ")";
      const __int128 total = static_cast<__int128>(a) + b;
      const bool fits = total >= INT64_MIN && total <= INT64_MAX;
      const bool matched = hex_frame::match_deref_at(str_c(deref.c_str()), 0, str_c("sp"), &match);
      CHECK(matched == fits);
      if (matched) CHECK(match.off == total && match.end == deref.size());
      const bool folded = hex_frame::match_nested_base_off(arena, str_c(nested.c_str()), false, &out);
      CHECK(folded == (fits && total != INT64_MIN));
      if (folded && fits) {
        const std::string expected = total == 0 ? "sp" : "sp" + chain(static_cast<int64_t>(total));
        CHECK(out.eq_c(expected.c_str()));
      }
    }
  }
  CHECK(hex_frame::match_nested_base_off(arena,
      str_c("f((sp + 9223372036854775807) + 1, (x29 - 8) + 4)"), true, &out));
  CHECK(out.eq_c("f((sp + 9223372036854775807) + 1, x29 - 4)"));
  CHECK(!hex_frame::match_nested_base_off(arena, str_c("(sp - 8) + 4 * n"), false, &out));
  return failures;
}

static int check_expressions() {
  using namespace hex_expr;
  int failures = 0;
  VolatileArena arena;
  AstPool pool(arena);
  const auto is_var = [](void*, Str name) { return name.eq_c("foo") || name.eq_c("x"); };
  for (const char* text : {"sizeof(struct foo)", "sizeof(void *)", "sizeof(x + 1)",
                           "sizeof(const union foo *)", "sizeof(enum foo)", "sizeof((char)x)",
                           "sizeof(x)", "sizeof(unsigned long **)", "sizeof(f(x, y[2]))",
                           "sizeof(sizeof(x) + 1)", "sizeof(\")\")"}) {
    const uint32_t root = parse_expr(pool, str_c(text), is_var, nullptr);
    CHECK(root != kNoNode && pool.nodes[root].kind == NK_SIZEOF);
    CHECK(root != kNoNode && print_expr_str(pool, root).eq_c(text));
  }
  const auto char_type = literal_type_str(str_c("';'"));
  CHECK(char_type.k == TK_INT && char_type.w == 32 && char_type.s);
  const auto call = parse_expr(pool, str_c("f(1, sizeof(g(x)), ';')"), is_var, nullptr);
  CHECK(call != kNoNode && print_expr_str(pool, call).eq_c("f(1, sizeof(g(x)), ';')"));
  for (const char* text : {"sizeof()", "sizeof(x + )", "sizeof((x)", "sizeof(x])"}) {
    CHECK(parse_expr(pool, str_c(text), nullptr, nullptr) == kNoNode);
  }
  for (const char* line : {
      "for (i = 0; s[i] != ';'; ++i) {",
      R"(for (i = find("a\";b"); i < sizeof(struct foo); i++) {)",
      R"(for (c = '\''; c != ';'; c = get("';")) {)",
      "for (; ; ) {"}) {
    Stmt st;
    StrBuf buf;
    CHECK(parse_statement(pool, str_c(line), nullptr, nullptr, &st) && st.kind == SK_FOR);
    CHECK(print_statement(pool, st, buf) && buf.view().eq_c(line));
  }
  for (const char* line : {"for (i = 0; i < 2; ++i; ) {", "for (i = 0; s[i] != ';; ++i) {",
                           "for (i = 0; f(\";\") ) {", "for (i = ''; i; ++i) {"}) {
    Stmt st;
    CHECK(!parse_statement(pool, str_c(line), nullptr, nullptr, &st));
  }
  CHECK(!arena.oom);
  return failures;
}

// C8-CAND-001. The first coalescing must transfer the interference
// between x8 and x9 to x0, so the saved value survives the shift.
static int check_sibling_copies() {
  int failures = 0;
  std::string lines[] = {
    "uint64 x0 = 0;", "uint64 x8 = 0;", "uint64 x9 = 0;", "x0 = get_n();",
    "x8 = x0;", "x9 = x0;", "x8 = x8 << 1;", "return x8 + x9;"
  };
  HexWebsInRec input[8]{};
  std::string source;
  for (uint32_t i = 0; i < 8; ++i) {
    input[i].code_off = static_cast<uint32_t>(source.size());
    input[i].code_len = static_cast<uint32_t>(lines[i].size());
    input[i].flags = i < 3 ? HEX_WEBS_IN_IS_DECL : 0;
    input[i].indent = 1;
    source += lines[i];
  }
  const char candidates[] = "x0\0x8\0x9";
  HexWebsRecEdit edits[24]{};
  HexWebsAddedDecl added[8]{};
  HexWebsNoEntry no_entry[8]{};
  uint32_t n = 0, n_added = 0, n_no_entry = 0, len = 0;
  char out[2048]{};
  HexWebsSplitArgs args{source.data(), static_cast<uint32_t>(source.size()), input, 8,
                        candidates, sizeof(candidates), nullptr, 0, 1, edits, 24, added, 8,
                        no_entry, 8, out, sizeof(out), &n, &n_added, &n_no_entry, &len};
  CHECK(hex_webs_split(&args) == 1);
  for (uint32_t i = 0; i < n; ++i) {
    const auto& e = edits[i];
    if (e.edit_flags & HEX_WEBS_EF_CODE) lines[e.rec_idx].assign(out + e.str_off, e.str_len);
    if (e.edit_flags & HEX_WEBS_EF_REMOVED) lines[e.rec_idx].clear();
  }
  CHECK(lines[4].empty() && lines[5] == "x9 = x0;");
  CHECK(lines[6] == "x0 = x0 << 1;" && lines[7] == "return x0 + x9;");
  return failures;
}

int main() {
  int failures = check_declarations();
  failures += check_frame_offsets();
  failures += check_expressions();
  failures += check_sibling_copies();
  return failures ? 1 : 0;
}
