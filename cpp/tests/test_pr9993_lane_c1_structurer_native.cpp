// PR #9993 remaining-audit lane C1: executable evidence for historical audit
// hunks in cpp/src/decompiler/ir/ir_structurer.cpp (semantic ledger rows 81
// and 83). Drives the production CfgStructurer through structure_cfg().

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "../src/decompiler/ir/c_ast.hpp"
#include "../src/decompiler/ir/c_printer.hpp"
#include "../src/decompiler/ir/ir_structurer.hpp"

using namespace hex::decompiler::ir;

namespace {

uint32_t g_checks = 0u;
#define CHECK(c)                                                                     \
  do {                                                                               \
    if (!(c)) std::fprintf(stderr, "CHECK failed at line %d: %s\n", __LINE__, #c); \
    assert(c);                                                                       \
    ++g_checks;                                                                      \
  } while (0)

// ---------------------------------------------------------------------------
// Rows 81 (B5) / 83 (B8): ir_structurer.
// ---------------------------------------------------------------------------
bool contains(const char* h, const char* n) { return h && n && std::strstr(h, n) != nullptr; }

// Regression ID PR9993-B8-83 / PR9993-B5-81. A loop whose conditional latch
// is not the only back edge must not become do { } while (c2): a `continue;`
// from the other back edge would evaluate c2 instead of re-entering the header.
//   B0: s0; if (c1) -> B1 else -> B2      (header, has statements)
//   B1: s1; -> B0                         (second back edge)
//   B2: s2; if (c2) -> B0 else -> B3      (conditional latch)
//   B3: return
void test_structurer_multi_backedge_do_while_rows_81_83() {
  static uint8_t buf[256 * 1024];
  std::memset(buf, 0, sizeof(buf));
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  CAstBuilder b(&arena);
  CExpr* vx = b.make_var("x", CType::i(32u), 0x3000ULL, 0u);
  CExpr* c1 = b.make_compare(CCMP_EQ, vx, b.make_const_int(1ULL), 0x3004ULL, 0u);
  CExpr* c2 = b.make_compare(CCMP_NE, vx, b.make_const_int(9ULL), 0x3024ULL, 2u);
  CStmt* s0[] = {b.make_assign(vx, b.make_const_int(2ULL), CASSIGN_ADD, 0x3000ULL, 0u)};
  CStmt* s1[] = {b.make_assign(vx, b.make_const_int(3ULL), CASSIGN_ADD, 0x3010ULL, 1u)};
  CStmt* s2[] = {b.make_assign(vx, b.make_const_int(4ULL), CASSIGN_ADD, 0x3020ULL, 2u)};
  StructurerBlock blocks[4]{};
  blocks[0] = {0u, 0x3000ULL, 0x3004ULL, s0, 1u, TERM_COND_FLAG, c1, nullptr, 1, 2, nullptr, 0u, -1};
  blocks[1] = {1u, 0x3010ULL, 0x3014ULL, s1, 1u, TERM_BR, nullptr, nullptr, 0, -1, nullptr, 0u, -1};
  blocks[2] = {2u, 0x3020ULL, 0x3024ULL, s2, 1u, TERM_COND_FLAG, c2, nullptr, 0, 3, nullptr, 0u, -1};
  blocks[3] = {3u, 0x3030ULL, 0x3034ULL, nullptr, 0u, TERM_RET, nullptr, vx, -1, -1, nullptr, 0u, -1};
  StructurerResult sr = structure_cfg(b, StructurerCfg{blocks, 4u, 0u});
  CHECK(sr.ok && sr.root_block != nullptr);
  CPrintResult pr = print_c_stmt(arena, sr.root_block);
  CHECK(pr.ok);
  CHECK(!contains(pr.text, "do {"));
  CHECK(!(contains(pr.text, "} while (") && contains(pr.text, "continue;")));

  // Control: a single conditional latch is still a do-while.
  StructurerBlock one[3]{};
  one[0] = {0u, 0x3100ULL, 0x3104ULL, s0, 1u, TERM_BR, nullptr, nullptr, 1, -1, nullptr, 0u, -1};
  one[1] = {1u, 0x3120ULL, 0x3124ULL, s2, 1u, TERM_COND_FLAG, c2, nullptr, 0, 2, nullptr, 0u, -1};
  one[2] = {2u, 0x3130ULL, 0x3134ULL, nullptr, 0u, TERM_RET, nullptr, vx, -1, -1, nullptr, 0u, -1};
  StructurerResult sr1 = structure_cfg(b, StructurerCfg{one, 3u, 0u});
  CHECK(sr1.ok && !sr1.degraded_to_goto);
  CPrintResult pr1 = print_c_stmt(arena, sr1.root_block);
  CHECK(pr1.ok && contains(pr1.text, "do {"));
}

// Regression ID PR9993-B5-81 (switch guard). A TERM_SWITCH block that claims
// targets without a target array must be refused, not dereferenced.
void test_structurer_null_switch_targets_row_81() {
  static uint8_t buf[128 * 1024];
  std::memset(buf, 0, sizeof(buf));
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  CAstBuilder b(&arena);
  CExpr* vx = b.make_var("x", CType::i(32u), 0x4000ULL, 0u);
  StructurerBlock blocks[2]{};
  blocks[0] = {0u, 0x4000ULL, 0x4004ULL, nullptr, 0u, TERM_SWITCH, vx, nullptr, -1, -1, nullptr, 2u, 1};
  blocks[1] = {1u, 0x4010ULL, 0x4014ULL, nullptr, 0u, TERM_RET, nullptr, vx, -1, -1, nullptr, 0u, -1};
  for (int recover = 0; recover < 2; ++recover) {
    StructurerOptions opts{};
    opts.enable_switch_recovery = recover != 0;
    StructurerResult sr = structure_cfg(b, StructurerCfg{blocks, 2u, 0u}, opts);
    CHECK(!sr.ok);
  }
}

}  // namespace

int main() {
  test_structurer_multi_backedge_do_while_rows_81_83();
  test_structurer_null_switch_targets_row_81();
  std::printf("[PASS] test_pr9993_lane_c1_structurer_native (%u checks)\n", g_checks);
  return 0;
}
