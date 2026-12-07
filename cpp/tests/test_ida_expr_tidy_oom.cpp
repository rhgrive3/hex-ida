// Standalone ASan+UBSan regression test for VolatileArena OOM safety in hex_expr_tidy_function.
//
// Compile & run:
//   g++ -std=c++20 -O1 -g -fsanitize=address,undefined -Icpp/include -Icpp/src \
//     cpp/tests/test_ida_expr_tidy_oom.cpp \
//     cpp/src/analysis/type_arena.cpp \
//     cpp/src/decompiler/ida_expr_wasm.cpp \
//     cpp/src/decompiler/ida_expr_ast.cpp \
//     cpp/src/decompiler/ida_expr_narrow.cpp \
//     cpp/src/decompiler/ida_expr_tidy.cpp \
//     -o /tmp/test_ida_expr_tidy_oom && /tmp/test_ida_expr_tidy_oom

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

#include "hex_ida_expr.hpp"
#include "hex_type_system.hpp"

static int32_t run_tidy_case(uint32_t pad_stmts, uint32_t mod_stmts, bool include_for) {
  std::string text_buf;
  const std::string sig = "int f(unsigned int a, unsigned int b)";
  const uint32_t sig_off = static_cast<uint32_t>(text_buf.size());
  text_buf += sig;
  const std::string ret = "int";
  const uint32_t ret_off = static_cast<uint32_t>(text_buf.size());
  text_buf += ret;

  std::vector<HexExprTidyRec> recs;
  auto add_rec = [&](uint8_t flags, const std::string& s) {
    HexExprTidyRec r{};
    r.code_off = static_cast<uint32_t>(text_buf.size());
    r.code_len = static_cast<uint32_t>(s.size());
    r.flags = flags;
    text_buf += s;
    recs.push_back(r);
  };

  add_rec(HEX_EXPR_REC_IS_DECL, "unsigned int x;");
  for (uint32_t i = 0u; i < pad_stmts; ++i) {
    add_rec(0u, "x = (unsigned int)((a + b) + (a ^ b));");
  }
  for (uint32_t i = 0u; i < mod_stmts; ++i) {
    add_rec(0u, "x = (unsigned int)((a + b) - (a * b) + (a ^ b));");
  }
  if (include_for) {
    add_rec(0u, "for (x = 0u; x < (unsigned int)(a + b); x = (unsigned int)(x + 1u)) {");
    add_rec(0u, "  x = (unsigned int)((a + b) ^ (a - b));");
    add_rec(0u, "}");
  }

  std::vector<HexExprTidyEdit> out_edits(recs.size() + 16u);
  std::vector<char> out_code(text_buf.size() * 4u + 65536u);
  uint32_t out_edit_count = 0u;

  HexExprTidyArgs args{};
  args.text_buf = text_buf.data();
  args.text_buf_len = static_cast<uint32_t>(text_buf.size());
  args.sig_off = sig_off;
  args.sig_len = static_cast<uint32_t>(sig.size());
  args.ret_off = ret_off;
  args.ret_len = static_cast<uint32_t>(ret.size());
  args.recs = recs.data();
  args.rec_count = static_cast<uint32_t>(recs.size());
  args.out_edits = out_edits.data();
  args.out_edits_cap = static_cast<uint32_t>(out_edits.size());
  args.out_code_buf = out_code.data();
  args.out_code_cap = static_cast<uint32_t>(out_code.size());
  args.out_edit_count = &out_edit_count;

  return hex_expr_tidy_function(&args);
}

int main() {
  hex_type_arena_init();
  const int32_t kOomErr = -static_cast<int32_t>(HEX_ERR_OOM);

  // 1. Direct repro from Clean R1 Agent 2 (1500 statements -> must return -HEX_ERR_OOM without SEGV)
  const int32_t rc1500 = run_tidy_case(1500u, 0u, false);
  std::printf("direct 1500 stmts -> rc=%d (expected %d)\n", rc1500, kOomErr);
  assert(rc1500 == kOomErr);

  // 2. Binary-search exact VolatileArena OOM threshold (rc >= 0 vs rc == -HEX_ERR_OOM)
  uint32_t lo = 1u, hi = 3000u;
  while (lo + 1u < hi) {
    const uint32_t mid = (lo + hi) / 2u;
    const int32_t rc = run_tidy_case(mid, 0u, false);
    assert(rc >= 0 || rc == kOomErr);
    if (rc >= 0) lo = mid;
    else hi = mid;
  }
  std::printf("exact OOM boundary: lo=%u (ok), hi=%u (oom)\n", lo, hi);
  assert(lo > 10u && hi < 3000u);

  // 3. Sweep across exact OOM boundary with both modular expressions and for-loop polish_expr
  const uint32_t start_n = (lo > 20u) ? (lo - 20u) : 1u;
  uint32_t ok_cnt = 0u, oom_cnt = 0u;
  for (uint32_t n = start_n; n <= hi + 20u; ++n) {
    const int32_t rc1 = run_tidy_case(n, 1u, false);
    assert(rc1 >= 0 || rc1 == kOomErr);
    if (rc1 == kOomErr) ++oom_cnt; else ++ok_cnt;

    const int32_t rc2 = run_tidy_case(n, 1u, true);
    assert(rc2 >= 0 || rc2 == kOomErr);
    if (rc2 == kOomErr) ++oom_cnt; else ++ok_cnt;
  }
  assert(ok_cnt > 0u && oom_cnt > 0u);
  std::printf("[PASS] test_ida_expr_tidy_oom: ok=%u, clean_oom=%u\n", ok_cnt, oom_cnt);
  return 0;
}
