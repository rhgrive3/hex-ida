#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "../src/decompiler/ir/c_ast.hpp"
#include "../src/decompiler/ir/c_printer.hpp"
#include "../src/decompiler/ir/ir_structurer.hpp"

// Exercise the diagnostic oracle separately from the production implementation.
#define structure_cfg structure_cfg_reference_for_test
#include "../../tools/decompiler/quality/reference-cfg-structurer.cpp"
#undef structure_cfg

using namespace hex::decompiler::ir;

static bool contains(const char* haystack, const char* needle) {
  return haystack != nullptr && needle != nullptr && std::strstr(haystack, needle) != nullptr;
}

static void init_arena(uint8_t* storage, size_t cap, hex::Arena& arena) {
  std::memset(storage, 0, cap);
  arena.init_fixed(storage, cap);
}

static void test_if_else_and_single_branch() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  // CFG:
  // B0 (0x1000): if (x > 0) -> B1 else -> B2
  // B1 (0x1010): res = x; goto B3
  // B2 (0x1020): res = -x; goto B3
  // B3 (0x1030): return res;
  CExpr* vx = b.make_var("x", CType::i(32u), 0x1000ULL, 0u);
  CExpr* vres = b.make_var("res", CType::i(32u), 0x1010ULL, 1u);
  CExpr* zero = b.make_const_int(0ULL, CType::i(32u), true, false, 0x1000ULL, 0u);
  CExpr* cond = b.make_compare(CCMP_GT, vx, zero, 0x1004ULL, 0u);

  CStmt* b1_stmts[] = {b.make_assign(vres, vx, CASSIGN_EQ, 0x1010ULL, 1u)};
  CStmt* b2_stmts[] = {b.make_assign(vres, b.make_unary(CUN_NEG, vx, CType::i(32u), 0x1020ULL, 2u),
                                     CASSIGN_EQ, 0x1020ULL, 2u)};

  StructurerBlock blocks[4]{};
  blocks[0] = {0u, 0x1000ULL, 0x1004ULL, nullptr, 0u, TERM_COND_FLAG, cond, nullptr, 1, 2, nullptr, 0u, -1};
  blocks[1] = {1u, 0x1010ULL, 0x1014ULL, b1_stmts, 1u, TERM_BR, nullptr, nullptr, 3, -1, nullptr, 0u, -1};
  blocks[2] = {2u, 0x1020ULL, 0x1024ULL, b2_stmts, 1u, TERM_BR, nullptr, nullptr, 3, -1, nullptr, 0u, -1};
  blocks[3] = {3u, 0x1030ULL, 0x1034ULL, nullptr, 0u, TERM_RET, nullptr, vres, -1, -1, nullptr, 0u, -1};

  StructurerCfg cfg{blocks, 4u, 0u};
  StructurerResult sr = structure_cfg(b, cfg);
  assert(sr.ok);
  assert(!sr.degraded_to_goto);
  assert(sr.degrade_reason == STRUCT_DEGRADE_NONE);
  assert(sr.num_if == 1u);
  assert(sr.num_goto == 0u);

  CFuncAst fn{};
  fn.name = "abs_val";
  fn.ret_type = CType::i(32u);
  CDecl params[1] = {b.make_decl("x", CType::i(32u), nullptr, {}, 0x1000ULL, 0u, true)};
  CDecl locals[1] = {b.make_decl("res", CType::i(32u), nullptr, {}, 0x1000ULL, 0u)};
  fn.params = params;
  fn.param_count = 1u;
  fn.locals = locals;
  fn.local_count = 1u;
  fn.body = sr.root_block;
  fn.entry_addr = 0x1000ULL;

  CPrintResult pr = print_c_function(arena, fn);
  assert(pr.ok);
  assert(contains(pr.text, "if (x > 0) {\n"));
  assert(contains(pr.text, "  } else {\n"));
  assert(contains(pr.text, "    res = -x;\n"));
  assert(contains(pr.text, "  return res;\n"));
  assert(!contains(pr.text, "goto "));

  // Single-branch inverted if: B0: if (x == 0) -> B2 else -> B1; B1: x = 1; -> B2; B2: return x;
  CExpr* eq0 = b.make_compare(CCMP_EQ, vx, zero, 0x1104ULL, 0u);
  CStmt* sb1[] = {b.make_assign(vx, b.make_const_int(1ULL, CType::i(32u)), CASSIGN_EQ, 0x1110ULL, 1u)};
  StructurerBlock sblocks[3]{};
  sblocks[0] = {0u, 0x1100ULL, 0x1104ULL, nullptr, 0u, TERM_COND_FLAG, eq0, nullptr, 2, 1, nullptr, 0u, -1};
  sblocks[1] = {1u, 0x1110ULL, 0x1114ULL, sb1, 1u, TERM_BR, nullptr, nullptr, 2, -1, nullptr, 0u, -1};
  sblocks[2] = {2u, 0x1120ULL, 0x1124ULL, nullptr, 0u, TERM_RET, nullptr, vx, -1, -1, nullptr, 0u, -1};

  StructurerResult sr2 = structure_cfg(b, {sblocks, 3u, 0u});
  assert(sr2.ok && !sr2.degraded_to_goto && sr2.num_if == 1u);
  CPrintResult pr2 = print_c_stmt(arena, sr2.root_block);
  assert(pr2.ok);
  assert(contains(pr2.text, "if (x != 0) {\n"));
  assert(!contains(pr2.text, "else"));
}

static void test_while_with_break_and_continue() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  // B0 (header): if (n > 0) -> B1 else -> B4
  // B1: if (n == 5) -> B4 (break) else -> B2
  // B2: n -= 1; if (n == 2) -> B0 (continue) else -> B3
  // B3: acc += n; -> B0
  // B4: return acc;
  CExpr* vn = b.make_var("n", CType::i(32u), 0x2000ULL, 0u);
  CExpr* vacc = b.make_var("acc", CType::i(32u), 0x2000ULL, 0u);
  CExpr* c_gt0 = b.make_compare(CCMP_GT, vn, b.make_const_int(0ULL), 0x2004ULL, 0u);
  CExpr* c_eq5 = b.make_compare(CCMP_EQ, vn, b.make_const_int(5ULL), 0x2010ULL, 1u);
  CExpr* c_eq2 = b.make_compare(CCMP_EQ, vn, b.make_const_int(2ULL), 0x2024ULL, 2u);

  CStmt* b2_stmts[] = {b.make_assign(vn, b.make_const_int(1ULL), CASSIGN_SUB, 0x2020ULL, 2u)};
  CStmt* b3_stmts[] = {b.make_assign(vacc, vn, CASSIGN_ADD, 0x2030ULL, 3u)};

  StructurerBlock blocks[5]{};
  blocks[0] = {0u, 0x2000ULL, 0x2004ULL, nullptr, 0u, TERM_COND_FLAG, c_gt0, nullptr, 1, 4, nullptr, 0u, -1};
  blocks[1] = {1u, 0x2010ULL, 0x2014ULL, nullptr, 0u, TERM_COND_FLAG, c_eq5, nullptr, 4, 2, nullptr, 0u, -1};
  blocks[2] = {2u, 0x2020ULL, 0x2024ULL, b2_stmts, 1u, TERM_COND_FLAG, c_eq2, nullptr, 0, 3, nullptr, 0u, -1};
  blocks[3] = {3u, 0x2030ULL, 0x2034ULL, b3_stmts, 1u, TERM_BR, nullptr, nullptr, 0, -1, nullptr, 0u, -1};
  blocks[4] = {4u, 0x2040ULL, 0x2044ULL, nullptr, 0u, TERM_RET, nullptr, vacc, -1, -1, nullptr, 0u, -1};

  StructurerResult sr = structure_cfg(b, {blocks, 5u, 0u});
  assert(sr.ok && !sr.degraded_to_goto);
  assert(sr.num_while == 1u);
  assert(sr.num_break >= 1u);
  assert(sr.num_continue >= 1u);

  CPrintResult pr = print_c_stmt(arena, sr.root_block);
  assert(pr.ok);
  assert(contains(pr.text, "while (n > 0) {\n"));
  assert(contains(pr.text, "break;\n"));
  assert(contains(pr.text, "continue;\n"));
}

static void test_do_while_loop() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  // B0: sum = 0; -> B1
  // B1 (header & latch): sum += n; n -= 1; if (n > 0) -> B1 else -> B2
  // B2: return sum;
  CExpr* vsum = b.make_var("sum", CType::i(32u), 0x3000ULL, 0u);
  CExpr* vn = b.make_var("n", CType::i(32u), 0x3000ULL, 0u);
  CStmt* b0_stmts[] = {b.make_assign(vsum, b.make_const_int(0ULL), CASSIGN_EQ, 0x3000ULL, 0u)};
  CStmt* b1_stmts[] = {
      b.make_assign(vsum, vn, CASSIGN_ADD, 0x3010ULL, 1u),
      b.make_assign(vn, b.make_const_int(1ULL), CASSIGN_SUB, 0x3014ULL, 1u),
  };
  CExpr* cond = b.make_compare(CCMP_GT, vn, b.make_const_int(0ULL), 0x3018ULL, 1u);

  StructurerBlock blocks[3]{};
  blocks[0] = {0u, 0x3000ULL, 0x3004ULL, b0_stmts, 1u, TERM_BR, nullptr, nullptr, 1, -1, nullptr, 0u, -1};
  blocks[1] = {1u, 0x3010ULL, 0x3018ULL, b1_stmts, 2u, TERM_COND_FLAG, cond, nullptr, 1, 2, nullptr, 0u, -1};
  blocks[2] = {2u, 0x3020ULL, 0x3024ULL, nullptr, 0u, TERM_RET, nullptr, vsum, -1, -1, nullptr, 0u, -1};

  StructurerResult sr = structure_cfg(b, {blocks, 3u, 0u});
  assert(sr.ok && !sr.degraded_to_goto);
  assert(sr.num_do_while == 1u);

  CPrintResult pr = print_c_stmt(arena, sr.root_block);
  assert(pr.ok);
  assert(contains(pr.text, "do {\n"));
  assert(contains(pr.text, "} while (n > 0);\n"));
}

static void test_for_loop_recovery() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  // B0: sum = 0; i = 0; -> B1
  // B1 (header): if (i < n) -> B2 else -> B3
  // B2 (body/latch): sum += i; i += 1; -> B1
  // B3: return sum;
  CExpr* vsum = b.make_var("sum", CType::i(32u), 0x4000ULL, 0u);
  CExpr* vi = b.make_var("i", CType::i(32u), 0x4004ULL, 0u);
  CExpr* vn = b.make_var("n", CType::i(32u), 0x4008ULL, 1u);

  CStmt* b0_stmts[] = {
      b.make_assign(vsum, b.make_const_int(0ULL), CASSIGN_EQ, 0x4000ULL, 0u),
      b.make_assign(vi, b.make_const_int(0ULL), CASSIGN_EQ, 0x4004ULL, 0u),
  };
  CExpr* cond = b.make_compare(CCMP_LT, vi, vn, 0x4010ULL, 1u);
  CStmt* b2_stmts[] = {
      b.make_assign(vsum, vi, CASSIGN_ADD, 0x4020ULL, 2u),
      b.make_assign(vi, b.make_const_int(1ULL), CASSIGN_ADD, 0x4024ULL, 2u),
  };

  StructurerBlock blocks[4]{};
  blocks[0] = {0u, 0x4000ULL, 0x4008ULL, b0_stmts, 2u, TERM_BR, nullptr, nullptr, 1, -1, nullptr, 0u, -1};
  blocks[1] = {1u, 0x4010ULL, 0x4010ULL, nullptr, 0u, TERM_COND_FLAG, cond, nullptr, 2, 3, nullptr, 0u, -1};
  blocks[2] = {2u, 0x4020ULL, 0x4028ULL, b2_stmts, 2u, TERM_BR, nullptr, nullptr, 1, -1, nullptr, 0u, -1};
  blocks[3] = {3u, 0x4030ULL, 0x4034ULL, nullptr, 0u, TERM_RET, nullptr, vsum, -1, -1, nullptr, 0u, -1};

  StructurerResult sr = structure_cfg(b, {blocks, 4u, 0u});
  assert(sr.ok && !sr.degraded_to_goto);
  assert(sr.num_for == 1u);
  assert(sr.num_while == 0u);

  CPrintResult pr = print_c_stmt(arena, sr.root_block);
  assert(pr.ok);
  assert(contains(pr.text, "for (i = 0; i < n; i += 1) {\n"));
  assert(contains(pr.text, "sum += i;\n"));
}

static void test_for_recovery_preserves_deep_continue(bool has_continue, bool labeled) {
  static uint8_t buf[512 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);
  CExpr* i = b.make_var("i", CType::i(32u));
  CExpr* n = b.make_var("n", CType::i(32u));
  CExpr* cond = b.make_compare(CCMP_LT, i, n);
  CStmt* init = b.make_assign(i, b.make_const_int(0ULL));
  CStmt* step = b.make_assign(i, b.make_const_int(1ULL), CASSIGN_ADD);
  CStmt* nested = has_continue ? b.make_continue() : b.make_expr_stmt(n);
  if (labeled) {
    CStmt* label = b.make_label("inner_label");
    assert(label);
    label->body = nested;
    nested = label;
  } else {
    // 24 printed ifs plus their body wrappers exceed the old AST depth
    // bound, but remain comfortably inside the C printer's depth budget.
    for (uint32_t depth = 0u; depth < 24u; ++depth) {
      CStmt* body = b.make_block(&nested, 1u);
      nested = b.make_if(n, body);
      assert(nested && body);
    }
  }
  CStmt* body_stmts[] = {nested, step};
  StructurerBlock blocks[4]{};
  blocks[0] = {0u, 0x4000ULL, 0x4008ULL, &init, 1u, TERM_BR, nullptr, nullptr, 1, -1, nullptr, 0u, -1};
  blocks[1] = {1u, 0x4010ULL, 0x4010ULL, nullptr, 0u, TERM_COND_FLAG, cond, nullptr, 2, 3, nullptr, 0u, -1};
  blocks[2] = {2u, 0x4020ULL, 0x4028ULL, body_stmts, 2u, TERM_BR, nullptr, nullptr, 1, -1, nullptr, 0u, -1};
  blocks[3] = {3u, 0x4030ULL, 0x4034ULL, nullptr, 0u, TERM_RET, nullptr, i, -1, -1, nullptr, 0u, -1};
  const auto sr = structure_cfg(b, {blocks, 4u, 0u});
  assert(sr.ok && !sr.degraded_to_goto);
  const auto pr = print_c_stmt(arena, sr.root_block);
  assert(pr.ok && !pr.truncated);
  if (has_continue) {
    assert(sr.num_for == 0u && sr.num_while == 1u);
    assert(contains(pr.text, "continue;"));
    assert(contains(pr.text, "i += 1;"));
  } else {
    assert(sr.num_for == 1u && sr.num_while == 0u);
    assert(contains(pr.text, "for (i = 0; i < n; i += 1)"));
  }
}

// REG-GUARD-JOIN-REF (#10131): B0 guards B1, which still jumps to B4.
// Folding B2's skip over the loop removes just one of the two references.
static void test_guard_join_keeps_nested_target() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);
  StructurerBlock blocks[5]{};
  const int32_t targets[][2] = {{1, 2}, {2, 4}, {3, 4}, {3, 4}};
  const char* names[] = {"enter", "check", "run", "again"};
  for (uint32_t i = 0; i < 4u; ++i) {
    CExpr* cond = b.make_var(names[i], CType::i(32u), i, i);
    blocks[i] = {i, i, i, nullptr, 0u, TERM_COND_FLAG, cond, nullptr, targets[i][0], targets[i][1]};
  }
  CStmt* effect[] = {b.make_assign(blocks[0].cond, b.make_const_int(0u), CASSIGN_EQ, 1u, 1u)};
  blocks[1].stmts = effect;
  blocks[1].stmt_count = 1u;
  blocks[4] = {4u, 4u, 4u, nullptr, 0u, TERM_RET};

  StructurerOptions opts{};
  opts.max_work_steps = 0u;
  opts.compact_display = true;
  const auto result = structure_cfg(b, {blocks, 5u, 0u}, opts);
  assert(result.ok && result.degraded_to_goto && result.num_goto == 1u);
  const auto printed = print_c_stmt(arena, result.root_block);
  assert(printed.ok && contains(printed.text, "goto L_4;") && contains(printed.text, "L_4:"));
  assert(!contains(printed.text, "L_2:"));
}

static void test_switch_case_default() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  // B0: switch (k) { case 0: case 1: -> B1; case 2: -> B2; default: -> B3; }
  // B1: r = 10; -> B4
  // B2: r = 20; -> B4
  // B3: r = -1; -> B4
  // B4: return r;
  CExpr* vk = b.make_var("k", CType::i(32u), 0x5000ULL, 0u);
  CExpr* vr = b.make_var("r", CType::i(32u), 0x5010ULL, 1u);
  CStmt* b1_stmts[] = {b.make_assign(vr, b.make_const_int(10ULL), CASSIGN_EQ, 0x5010ULL, 1u)};
  CStmt* b2_stmts[] = {b.make_assign(vr, b.make_const_int(20ULL), CASSIGN_EQ, 0x5020ULL, 2u)};
  CStmt* b3_stmts[] = {b.make_assign(vr, b.make_const_int(static_cast<uint64_t>(-1), CType::i(32u), true),
                                     CASSIGN_EQ, 0x5030ULL, 3u)};

  StructurerSwitchTarget sw_targets[3] = {{0, 1}, {1, 1}, {2, 2}};

  StructurerBlock blocks[5]{};
  blocks[0] = {0u, 0x5000ULL, 0x5004ULL, nullptr, 0u, TERM_SWITCH, vk, nullptr, -1, -1, sw_targets, 3u, 3};
  blocks[1] = {1u, 0x5010ULL, 0x5014ULL, b1_stmts, 1u, TERM_BR, nullptr, nullptr, 4, -1, nullptr, 0u, -1};
  blocks[2] = {2u, 0x5020ULL, 0x5024ULL, b2_stmts, 1u, TERM_BR, nullptr, nullptr, 4, -1, nullptr, 0u, -1};
  blocks[3] = {3u, 0x5030ULL, 0x5034ULL, b3_stmts, 1u, TERM_BR, nullptr, nullptr, 4, -1, nullptr, 0u, -1};
  blocks[4] = {4u, 0x5040ULL, 0x5044ULL, nullptr, 0u, TERM_RET, nullptr, vr, -1, -1, nullptr, 0u, -1};

  StructurerResult sr = structure_cfg(b, {blocks, 5u, 0u});
  assert(sr.ok && !sr.degraded_to_goto);
  assert(sr.num_switch == 1u);

  CPrintResult pr = print_c_stmt(arena, sr.root_block);
  assert(pr.ok);
  assert(contains(pr.text, "switch (k) {\n"));
  assert(contains(pr.text, "case 0:\n"));
  assert(contains(pr.text, "case 1:\n"));
  assert(contains(pr.text, "case 2:\n"));
  assert(contains(pr.text, "default:\n"));
  assert(contains(pr.text, "break;\n"));

  // REG-SWITCH-DISABLED: a disabled transform still preserves the switch
  // dispatch through the layout fallback, without exhausting the budget.
  StructurerOptions opts{};
  opts.enable_switch_recovery = false;
  const auto layout = structure_cfg(b, {blocks, 5u, 0u}, opts);
  assert(layout.ok && layout.degraded_to_goto && layout.num_switch == 1u);
  assert(layout.degrade_reason == STRUCT_DEGRADE_UNHANDLED_TERMINATOR);

  opts.max_work_steps = 0u;
  const auto limited = structure_cfg(b, {blocks, 5u, 0u}, opts);
  assert(limited.ok && limited.degraded_to_goto && limited.num_switch == 1u);
  assert(limited.degrade_reason == STRUCT_DEGRADE_WORK_BUDGET);
}

static void test_reference_switch_transfers() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);
  CExpr* key = b.make_var("key", CType::i(32u));
  StructurerSwitchTarget targets[] = {{-1, 1}, {2, 1}, {7, 2}};
  StructurerBlock blocks[] = {
      {0u, 0x1000u, 0x1004u, nullptr, 0u, TERM_SWITCH, key, nullptr, -1, -1, targets, 3u, 3},
      {1u, 0x1010u, 0x1014u, nullptr, 0u, TERM_RET, nullptr, b.make_const_int(11u), -1, -1},
      {2u, 0x1020u, 0x1024u, nullptr, 0u, TERM_RET, nullptr, b.make_const_int(22u), -1, -1},
      {3u, 0x1030u, 0x1034u, nullptr, 0u, TERM_RET, nullptr, b.make_const_int(33u), -1, -1},
  };
  const auto result = structure_cfg_reference_for_test(b, {blocks, 4u, 0u}, {});
  assert(result.ok && result.root_block->stmt_count == 8u);
  const CStmt* sw = result.root_block->stmts[1];
  assert(sw->kind == CSTMT_SWITCH && sw->cond == key && sw->case_count == 4u);
  const int64_t expected[] = {-1, 2, 7};
  const char* labels[] = {"L_1", "L_1", "L_2", "L_3"};
  for (uint32_t i = 0u; i < 4u; ++i) {
    const auto& c = sw->cases[i];
    assert(c.is_default == (i == 3u));
    assert(c.value_count == (i == 3u ? 0u : 1u));
    if (i < 3u) assert(c.values[0] == expected[i]);
    assert(c.body && c.body->kind == CSTMT_GOTO && c.body->text == hex::StringView(labels[i], 3u));
  }
  const auto printed = print_c_stmt(arena, result.root_block);
  assert(printed.ok && contains(printed.text, "default:") && contains(printed.text, "goto L_3;"));
  targets[0].target_block = 4;
  assert(!structure_cfg_reference_for_test(b, {blocks, 4u, 0u}, {}).ok);
  targets[0].target_block = 1;
  blocks[0].switch_default = -1;
  // #10024: a range check alone admits key=0, which is not a case.
  // Admit exactly {-1, 2, 7}; all other inputs return before the table.
  // The unreachable default must not fall into another label.
  StructurerBlock guarded[7]{};
  for (uint32_t i = 0u; i < 4u; ++i) guarded[i] = blocks[i];
  for (uint32_t i = 0u; i < 3u; ++i) {
    const uint32_t id = 4u + i;
    const uint64_t pc = 0x0fe8u + 8u * i;
    CExpr* condition = b.make_compare(CCMP_EQ, key,
        b.make_const_int(static_cast<uint64_t>(expected[i]), CType::i(32u), true), pc + 4u, id);
    guarded[id] = {id, pc, pc + 4u, nullptr, 0u, TERM_COND_FLAG, condition, nullptr, 0,
        i == 2u ? 3 : static_cast<int32_t>(id + 1u)};
  }
  const auto no_default = structure_cfg_reference_for_test(b, {guarded, 7u, 4u}, {});
  assert(no_default.ok);
  const CStmt* table = nullptr;
  for (uint32_t i = 0u; i < no_default.root_block->stmt_count; ++i) {
    const CStmt* s = no_default.root_block->stmts[i];
    if (s->kind == CSTMT_SWITCH) table = s;
  }
  assert(table && table->case_count == 4u);
  const auto& unreachable = table->cases[3];
  assert(unreachable.is_default && unreachable.body && unreachable.body->kind == CSTMT_EXPR);
  assert(unreachable.body->expr && unreachable.body->expr->kind == CEXPR_CALL &&
         unreachable.body->expr->text == "__builtin_trap");
  guarded[0].switch_default = -2;
  assert(!structure_cfg_reference_for_test(b, {guarded, 7u, 4u}, {}).ok);
  guarded[0].switch_default = 7;
  assert(!structure_cfg_reference_for_test(b, {guarded, 7u, 4u}, {}).ok);
}

static void test_switch_exit_in_top_tested_loop(bool nested) {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);
  CExpr* run = b.make_var("run", CType::i(32u));
  CExpr* tag = b.make_var("tag", CType::i(32u));
  CExpr* arm = b.make_var("arm", CType::i(32u));
  CStmt* finish[] = {b.make_expr_stmt(b.make_call("finish", nullptr, 0u, CType::void_t()))};
  StructurerSwitchTarget targets[] = {{1, 2}, {2, 3}};
  // The region stops at B0. Case 1 repeats; case 2 and default join the
  // false header edge at B3. Never print B3 both inside and after the loop.
  StructurerBlock blocks[] = {
      {0u, 1u, 1u, nullptr, 0u, TERM_COND_FLAG, run, nullptr, 1, 3},
      {1u, 2u, 2u, nullptr, 0u, TERM_SWITCH, tag, nullptr, -1, -1, targets, 2u, 3},
      {2u, 3u, 3u, nullptr, 0u, TERM_BR, nullptr, nullptr, 0, -1},
      {3u, 4u, 4u, finish, 1u, TERM_RET},
      {4u, 5u, 5u, nullptr, 0u, TERM_COND_FLAG, arm, nullptr, 1, 5},
      {5u, 6u, 6u, nullptr, 0u, TERM_BR, nullptr, nullptr, 0, -1},
  };
  if (nested) blocks[0].succ_true = 4;
  const StructurerResult sr = structure_cfg(b, {blocks, nested ? 6u : 4u, 0u});
  assert(sr.ok && !sr.degraded_to_goto);
  assert(sr.root_block && sr.root_block->stmt_count == 3u);
  assert(sr.root_block->stmts[1] == finish[0] && sr.root_block->stmts[2]->kind == CSTMT_RETURN);
  const CStmt* loop = sr.root_block->stmts[0];
  assert(loop->kind == CSTMT_WHILE && loop->body);
  const CStmt* body = loop->body;
  if (nested) {
    assert(body->stmt_count == 1u && body->stmts[0]->kind == CSTMT_IF);
    const CStmt* other = body->stmts[0]->else_body;
    assert(other && other->stmt_count == 1u && other->stmts[0]->kind == CSTMT_CONTINUE);
    body = body->stmts[0]->body;
  }
  assert(body && body->stmt_count == 2u);
  const CStmt* sw = body->stmts[0];
  assert(sw->kind == CSTMT_SWITCH && sw->case_count == 2u);
  assert(sw->cases[0].body->stmt_count == 1u && sw->cases[0].body->stmts[0]->kind == CSTMT_CONTINUE);
  assert(sw->cases[1].body->stmt_count == 1u && sw->cases[1].body->stmts[0]->kind == CSTMT_BREAK);
  assert(body->stmts[1]->kind == CSTMT_BREAK);
}

static void test_switch_merge_inside_while_inf(bool merge_exits_loop) {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  CExpr* i = b.make_var("i", CType::u(32u), 0x5100ULL, 0u);
  CExpr* c0 = b.make_const_int(0ULL, CType::u(32u));
  CExpr* c1 = b.make_const_int(1ULL, CType::u(32u));
  CExpr* c4 = b.make_const_int(4ULL, CType::u(32u));
  CStmt* init[] = {b.make_assign(i, c0, CASSIGN_EQ, 0x5100ULL, 0u)};
  CStmt* step[] = {b.make_assign(i, c1, CASSIGN_ADD, 0x5110ULL, 1u)};
  CExpr* done = b.make_compare(CCMP_GE, i, c4, 0x5114ULL, 1u);
  StructurerSwitchTarget exit_targets[] = {{1, 2}, {2, 3}};
  StructurerSwitchTarget local_targets[] = {{1, 3}, {2, 4}};
  // Case 1 continues the enclosing loop; case 2/default exit it.
  StructurerBlock shared_exit[] = {
      {0u, 0x5100ULL, 0x5104ULL, init, 1u, TERM_BR, nullptr, nullptr, 1, -1},
      {1u, 0x5110ULL, 0x5114ULL, step, 1u, TERM_SWITCH, i, nullptr, -1, -1, exit_targets, 2u, 3},
      {2u, 0x5120ULL, 0x5124ULL, nullptr, 0u, TERM_BR, nullptr, nullptr, 1, -1},
      {3u, 0x5130ULL, 0x5134ULL, nullptr, 0u, TERM_RET, nullptr, i, -1, -1},
  };
  // The switch converges at B5, which repeats; only the header can exit.
  StructurerBlock local_merge[] = {
      {0u, 0x5100ULL, 0x5104ULL, init, 1u, TERM_BR, nullptr, nullptr, 1, -1},
      {1u, 0x5110ULL, 0x5114ULL, step, 1u, TERM_COND_FLAG, done, nullptr, 6, 2},
      {2u, 0x5120ULL, 0x5124ULL, nullptr, 0u, TERM_SWITCH, i, nullptr, -1, -1, local_targets, 2u, 5},
      {3u, 0x5130ULL, 0x5134ULL, nullptr, 0u, TERM_BR, nullptr, nullptr, 5, -1},
      {4u, 0x5140ULL, 0x5144ULL, nullptr, 0u, TERM_BR, nullptr, nullptr, 5, -1},
      {5u, 0x5150ULL, 0x5154ULL, nullptr, 0u, TERM_BR, nullptr, nullptr, 1, -1},
      {6u, 0x5160ULL, 0x5164ULL, nullptr, 0u, TERM_RET, nullptr, i, -1, -1},
  };
  const StructurerResult sr = structure_cfg(b, {merge_exits_loop ? shared_exit : local_merge,
                                                 merge_exits_loop ? 4u : 7u, 0u});
  assert(sr.ok && !sr.degraded_to_goto);
  assert(sr.num_while == 1u && sr.num_switch == 1u && sr.num_break == (merge_exits_loop ? 2u : 3u));
  assert(sr.root_block && sr.root_block->stmt_count == 3u);
  assert(sr.root_block->stmts[2]->kind == CSTMT_RETURN);
  const CStmt* loop = sr.root_block->stmts[1];
  const uint32_t sw_index = merge_exits_loop ? 1u : 2u;
  assert(loop->kind == CSTMT_WHILE && loop->body->stmt_count == sw_index + 2u);
  const CStmt* sw = loop->body->stmts[sw_index];
  assert(sw->kind == CSTMT_SWITCH && sw->case_count == 2u);
  assert(sw->cases[0].body->stmt_count == 1u);
  assert(sw->cases[0].body->stmts[0]->kind == (merge_exits_loop ? CSTMT_CONTINUE : CSTMT_BREAK));
  assert(sw->cases[1].body->stmt_count == 1u && sw->cases[1].body->stmts[0]->kind == CSTMT_BREAK);
  // Only the shared exit gets an unconditional break at loop-body level.
  assert(loop->body->stmts[sw_index + 1u]->kind == (merge_exits_loop ? CSTMT_BREAK : CSTMT_CONTINUE));
}

static void test_switch_header_merge_preserves_following_computations(bool bridge_continue) {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  const CType ty = CType::u(32u);
  CExpr* i = b.make_var("i", ty, 0x5200ULL, 0u);
  CExpr* sum = b.make_var("sum", ty, 0x5200ULL, 0u);
  CExpr* limit = b.make_var("limit", ty, 0x5200ULL, 0u);
  auto assign = [&](CExpr* var, uint32_t value, CAssignOp op, uint32_t id) {
    return b.make_assign(var, b.make_const_int(value, ty), op, 0x5200ULL + 16u * id, id);
  };
  CStmt* init[] = {assign(i, 0u, CASSIGN_EQ, 0u), assign(sum, 0u, CASSIGN_EQ, 0u)};
  CStmt* step[] = {assign(i, 1u, CASSIGN_ADD, 1u)};
  CStmt* special[] = {assign(sum, 7u, CASSIGN_ADD, 3u)};
  CStmt* fallback[] = {assign(sum, 3u, CASSIGN_ADD, 4u)};
  CStmt* after[] = {assign(sum, 10u, CASSIGN_ADD, 5u)};
  CExpr* done = b.make_compare(CCMP_GE, i, limit, 0x5214ULL, 1u);
  // Case 1 skips the post-switch sum update (directly or via a bridge).
  // Other cases reach the update before they re-enter the same header.
  StructurerSwitchTarget targets[] = {{1, bridge_continue ? 7 : 1}, {2, 3}};
  StructurerBlock blocks[] = {
      {0u, 0x5200ULL, 0x5204ULL, init, 2u, TERM_BR, nullptr, nullptr, 1, -1},
      {1u, 0x5210ULL, 0x5214ULL, step, 1u, TERM_COND_FLAG, done, nullptr, 6, 2},
      {2u, 0x5220ULL, 0x5224ULL, nullptr, 0u, TERM_SWITCH, i, nullptr, -1, -1, targets, 2u, 4},
      {3u, 0x5230ULL, 0x5234ULL, special, 1u, TERM_BR, nullptr, nullptr, 5, -1},
      {4u, 0x5240ULL, 0x5244ULL, fallback, 1u, TERM_BR, nullptr, nullptr, 5, -1},
      {5u, 0x5250ULL, 0x5254ULL, after, 1u, TERM_BR, nullptr, nullptr, 1, -1},
      {6u, 0x5260ULL, 0x5264ULL, nullptr, 0u, TERM_RET, nullptr, sum, -1, -1},
      {7u, 0x5270ULL, 0x5274ULL, nullptr, 0u, TERM_BR, nullptr, nullptr, 1, -1},
  };
  const StructurerResult sr = structure_cfg(b, {blocks, 8u, 0u});
  assert(sr.ok && !sr.degraded_to_goto && sr.num_goto == 0u);
  assert(sr.num_while == 1u && sr.num_switch == 1u && sr.num_continue == 1u);
  assert(sr.root_block && sr.root_block->stmt_count == 4u);
  assert(sr.root_block->stmts[3]->kind == CSTMT_RETURN);
  const CStmt* loop = sr.root_block->stmts[2];
  assert(loop->kind == CSTMT_WHILE && loop->body->stmt_count == 4u);
  const CStmt* sw = loop->body->stmts[2];
  assert(sw->kind == CSTMT_SWITCH && sw->case_count == 3u);
  assert(sw->cases[0].body->stmt_count == 1u);
  assert(sw->cases[0].body->stmts[0]->kind == CSTMT_BREAK);
  assert(sw->cases[1].body->stmt_count == 3u && sw->cases[2].body->stmt_count == 3u);
  assert(sw->cases[1].body->stmts[1]->source_block == 5u);
  assert(sw->cases[2].body->stmts[1]->source_block == 5u);
  assert(loop->body->stmts[3]->kind == CSTMT_CONTINUE);
}

static void test_irreducible_cfg_degrades_to_goto() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  // Classic two-entry irreducible cycle:
  // B0: if (flag) -> B1 else -> B2
  // B1: x += 1; -> B2
  // B2: x += 2; if (x < 10) -> B1 else -> B3
  // B3: return x;
  CExpr* vflag = b.make_var("flag", CType::i(32u), 0x6000ULL, 0u);
  CExpr* vx = b.make_var("x", CType::i(32u), 0x6010ULL, 1u);
  CStmt* b1_stmts[] = {b.make_assign(vx, b.make_const_int(1ULL), CASSIGN_ADD, 0x6010ULL, 1u)};
  CStmt* b2_stmts[] = {b.make_assign(vx, b.make_const_int(2ULL), CASSIGN_ADD, 0x6020ULL, 2u)};
  CExpr* c_lt10 = b.make_compare(CCMP_LT, vx, b.make_const_int(10ULL), 0x6024ULL, 2u);

  StructurerBlock blocks[4]{};
  blocks[0] = {0u, 0x6000ULL, 0x6004ULL, nullptr, 0u, TERM_COND_FLAG, vflag, nullptr, 1, 2, nullptr, 0u, -1};
  blocks[1] = {1u, 0x6010ULL, 0x6014ULL, b1_stmts, 1u, TERM_BR, nullptr, nullptr, 2, -1, nullptr, 0u, -1};
  blocks[2] = {2u, 0x6020ULL, 0x6024ULL, b2_stmts, 1u, TERM_COND_FLAG, c_lt10, nullptr, 1, 3, nullptr, 0u, -1};
  blocks[3] = {3u, 0x6030ULL, 0x6034ULL, nullptr, 0u, TERM_RET, nullptr, vx, -1, -1, nullptr, 0u, -1};

  StructurerResult sr = structure_cfg(b, {blocks, 4u, 0u});
  assert(sr.ok);
  assert(sr.degraded_to_goto);
  assert(sr.degrade_reason == STRUCT_DEGRADE_IRREDUCIBLE_CFG);
  assert(sr.num_goto >= 1u);

  CPrintResult pr = print_c_stmt(arena, sr.root_block);
  assert(pr.ok);
  assert(contains(pr.text, "goto L_"));
  assert(contains(pr.text, "L_1:\n") || contains(pr.text, "L_2:\n"));
  assert(contains(pr.text, "return x;\n"));
}

// #9993 + #10016: a shared path with a side effect is not an empty
// break path. The effect must survive independently in both case bodies.
static void test_switch_shared_tail_keeps_effect() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);
  StructurerSwitchTarget targets[] = {{0, 1}, {1, 2}};
  StructurerBlock blocks[7]{};
  for (uint32_t i = 0; i < 7; ++i) {
    blocks[i].id = i;
    blocks[i].addr = blocks[i].term_addr = 0x9000ULL + 4u * i;
  }
  blocks[0].term_op = TERM_SWITCH;
  blocks[0].cond = b.make_var("sel");
  blocks[0].switch_targets = targets;
  blocks[0].switch_target_count = 2;
  blocks[0].switch_default = 6;
  for (uint32_t i = 1; i < 6; ++i) {
    blocks[i].term_op = TERM_BR;
    blocks[i].succ_true = i <= 2 ? 3 : static_cast<int32_t>(i + 1);
  }
  CStmt* side[] = {b.make_expr_stmt(b.make_call("effect", nullptr, 0u, CType::void_t()))};
  blocks[4].stmts = side;
  blocks[4].stmt_count = 1;
  blocks[6].term_op = TERM_RET;
  const auto sr = structure_cfg(b, {blocks, 7, 0});
  assert(sr.ok && !sr.degraded_to_goto && sr.root_block && sr.root_block->stmt_count);
  const CStmt* sw = sr.root_block->stmts[0];
  assert(sw->kind == CSTMT_SWITCH && sw->case_count == 2u);
  for (uint32_t i = 0; i < 2; ++i) {
    const CStmt* body = sw->cases[i].body;
    assert(body && body->stmt_count == 2 && body->stmts[0] == side[0]);
    assert(body->stmts[1]->kind == CSTMT_BREAK);
  }
}

static void test_shared_tail_expansion_budget() {
  static uint8_t buf[1024 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  // Each branch skips one or two blocks, ending at two distinct returns.
  // No input statements are copied. Expanding every path would still
  // generate a Fibonacci number of branches, even on a large arena.
  constexpr uint32_t count = 15u;
  StructurerBlock blocks[count]{};
  for (uint32_t i = 0u; i < count; ++i) {
    auto& block = blocks[i];
    block.id = i;
    block.addr = block.term_addr = 0x8000ULL + i * 4u;
    if (i + 2u < count) {
      block.term_op = TERM_COND_FLAG;
      block.cond = b.make_var("flag", CType::i(32u), block.addr, i);
      block.succ_true = static_cast<int32_t>(i + 1u);
      block.succ_false = static_cast<int32_t>(i + 2u);
    } else {
      block.term_op = TERM_RET;
      block.ret_expr = b.make_const_int(i);
    }
  }
  const auto result = structure_cfg(b, {blocks, count, 0u});
  assert(result.ok && result.root_block && !b.oom());
  assert(result.degraded_to_goto && result.num_goto > 0u);
  assert(result.degrade_reason == STRUCT_DEGRADE_WORK_BUDGET);
  assert(result.work_steps_used == 8u * count + 512u);
}

static void test_budget_and_depth_degrade_to_goto() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  // 3-deep nested if chain:
  // B0 -> (B1, B6), B1 -> (B2, B5), B2 -> (B3, B4), B3/B4 -> B5 -> B6 -> ret
  CExpr* va = b.make_var("a", CType::i(32u), 0x7000ULL, 0u);
  CExpr* vb = b.make_var("b", CType::i(32u), 0x7010ULL, 1u);
  CExpr* vc = b.make_var("c", CType::i(32u), 0x7020ULL, 2u);
  CExpr* vr = b.make_var("r", CType::i(32u), 0x7030ULL, 3u);
  CStmt* s3[] = {b.make_assign(vr, b.make_const_int(3ULL), CASSIGN_EQ, 0x7030ULL, 3u)};
  CStmt* s4[] = {b.make_assign(vr, b.make_const_int(4ULL), CASSIGN_EQ, 0x7040ULL, 4u)};

  StructurerBlock blocks[7]{};
  blocks[0] = {0u, 0x7000ULL, 0x7004ULL, nullptr, 0u, TERM_COND_FLAG, va, nullptr, 1, 6, nullptr, 0u, -1};
  blocks[1] = {1u, 0x7010ULL, 0x7014ULL, nullptr, 0u, TERM_COND_FLAG, vb, nullptr, 2, 5, nullptr, 0u, -1};
  blocks[2] = {2u, 0x7020ULL, 0x7024ULL, nullptr, 0u, TERM_COND_FLAG, vc, nullptr, 3, 4, nullptr, 0u, -1};
  blocks[3] = {3u, 0x7030ULL, 0x7034ULL, s3, 1u, TERM_BR, nullptr, nullptr, 5, -1, nullptr, 0u, -1};
  blocks[4] = {4u, 0x7040ULL, 0x7044ULL, s4, 1u, TERM_BR, nullptr, nullptr, 5, -1, nullptr, 0u, -1};
  blocks[5] = {5u, 0x7050ULL, 0x7054ULL, nullptr, 0u, TERM_BR, nullptr, nullptr, 6, -1, nullptr, 0u, -1};
  blocks[6] = {6u, 0x7060ULL, 0x7064ULL, nullptr, 0u, TERM_RET, nullptr, vr, -1, -1, nullptr, 0u, -1};

  // 1. Work budget exceeded
  StructurerOptions opt_work{};
  opt_work.max_work_steps = 2u;
  StructurerResult sr_work = structure_cfg(b, {blocks, 7u, 0u}, opt_work);
  assert(sr_work.ok);
  assert(sr_work.degraded_to_goto);
  assert(sr_work.degrade_reason == STRUCT_DEGRADE_WORK_BUDGET);
  assert(sr_work.num_goto >= 1u);

  // 2. Recursion depth exceeded
  StructurerOptions opt_depth{};
  opt_depth.max_recursion_depth = 2u;
  StructurerResult sr_depth = structure_cfg(b, {blocks, 7u, 0u}, opt_depth);
  assert(sr_depth.ok);
  assert(sr_depth.degraded_to_goto);
  assert(sr_depth.degrade_reason == STRUCT_DEGRADE_RECURSION_DEPTH);
  assert(sr_depth.num_goto >= 1u);
}

static void test_two_run_byte_determinism() {
  static uint8_t buf1[256 * 1024];
  static uint8_t buf2[256 * 1024];

  auto run_once = [](uint8_t* storage, size_t cap, CPrintResult& out_pr, StructurerResult& out_sr) {
    hex::Arena arena;
    init_arena(storage, cap, arena);
    CAstBuilder b(&arena);

    CExpr* vi = b.make_var("i", CType::i(32u), 0x8000ULL, 0u);
    CExpr* vn = b.make_var("n", CType::i(32u), 0x8000ULL, 0u);
    CExpr* vs = b.make_var("s", CType::i(32u), 0x8000ULL, 0u);

    CStmt* b0[] = {
        b.make_assign(vs, b.make_const_int(0ULL), CASSIGN_EQ, 0x8000ULL, 0u),
        b.make_assign(vi, b.make_const_int(0ULL), CASSIGN_EQ, 0x8004ULL, 0u),
    };
    CExpr* cond = b.make_compare(CCMP_LT, vi, vn, 0x8010ULL, 1u);
    CStmt* b2[] = {
        b.make_assign(vs, vi, CASSIGN_ADD, 0x8020ULL, 2u),
        b.make_assign(vi, b.make_const_int(1ULL), CASSIGN_ADD, 0x8024ULL, 2u),
    };

    StructurerBlock blocks[4]{};
    blocks[0] = {0u, 0x8000ULL, 0x8008ULL, b0, 2u, TERM_BR, nullptr, nullptr, 1, -1, nullptr, 0u, -1};
    blocks[1] = {1u, 0x8010ULL, 0x8010ULL, nullptr, 0u, TERM_COND_FLAG, cond, nullptr, 2, 3, nullptr, 0u, -1};
    blocks[2] = {2u, 0x8020ULL, 0x8028ULL, b2, 2u, TERM_BR, nullptr, nullptr, 1, -1, nullptr, 0u, -1};
    blocks[3] = {3u, 0x8030ULL, 0x8034ULL, nullptr, 0u, TERM_RET, nullptr, vs, -1, -1, nullptr, 0u, -1};

    out_sr = structure_cfg(b, {blocks, 4u, 0u});
    assert(out_sr.ok && !out_sr.degraded_to_goto && out_sr.num_for == 1u);

    CFuncAst fn{};
    fn.name = "sum_to_n";
    fn.ret_type = CType::i(32u);
    CDecl params[1] = {b.make_decl("n", CType::i(32u), nullptr, {}, 0x8000ULL, 0u, true)};
    CDecl locals[2] = {
        b.make_decl("s", CType::i(32u), nullptr, {}, 0x8000ULL, 0u),
        b.make_decl("i", CType::i(32u), nullptr, {}, 0x8004ULL, 0u),
    };
    fn.params = params;
    fn.param_count = 1u;
    fn.locals = locals;
    fn.local_count = 2u;
    fn.body = out_sr.root_block;
    fn.entry_addr = 0x8000ULL;

    out_pr = print_c_function(arena, fn);
    assert(out_pr.ok);
  };

  CPrintResult pr1{}, pr2{};
  StructurerResult sr1{}, sr2{};
  run_once(buf1, sizeof(buf1), pr1, sr1);
  run_once(buf2, sizeof(buf2), pr2, sr2);

  assert(pr1.text_len == pr2.text_len);
  assert(std::memcmp(pr1.text, pr2.text, pr1.text_len) == 0);
  assert(pr1.linemap_count == pr2.linemap_count);
  assert(pr1.linemap_count > 0u);
  assert(std::memcmp(pr1.linemap, pr2.linemap, pr1.linemap_count * sizeof(HexLineMapEntry)) == 0);
}


static void test_while_inf_two_term_br_exits() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  // Mirrors he-003-O0 / he-024-O0: LOOP_WHILE_INF (header has stmt_count > 0)
  // with two distinct TERM_BR exit blocks merging at lp.exit_block (B5).
  CExpr* vi = b.make_var("i", CType::i(32u), 0x9000ULL, 0u);
  CExpr* vn = b.make_var("n", CType::i(32u), 0x9000ULL, 0u);
  CExpr* vt = b.make_var("t", CType::i(32u), 0x9010ULL, 1u);
  CExpr* vres = b.make_var("res", CType::i(32u), 0x9020ULL, 2u);
  CExpr* c0 = b.make_const_int(0ULL, CType::i(32u), true, false, 0x9000ULL, 0u);
  CExpr* c1 = b.make_const_int(1ULL, CType::i(32u), true, false, 0x9000ULL, 0u);
  CExpr* c5 = b.make_const_int(5ULL, CType::i(32u), true, false, 0x9030ULL, 3u);

  CStmt* b0_stmts[] = {b.make_assign(vi, c0, CASSIGN_EQ, 0x9000ULL, 0u)};
  CStmt* b1_stmts[] = {b.make_assign(vt, vi, CASSIGN_EQ, 0x9010ULL, 1u)};
  CExpr* cond_ge = b.make_compare(CCMP_GE, vt, vn, 0x9014ULL, 1u);
  CStmt* b2_stmts[] = {b.make_assign(vres, c0, CASSIGN_EQ, 0x9020ULL, 2u)};
  CExpr* cond_eq5 = b.make_compare(CCMP_EQ, vt, c5, 0x9034ULL, 3u);
  CStmt* b4_stmts[] = {b.make_assign(vres, c1, CASSIGN_EQ, 0x9040ULL, 4u)};
  CStmt* b6_stmts[] = {b.make_assign(vi, b.make_binary(CBIN_ADD, vi, c1, CType::i(32u), 0x9060ULL, 6u),
                                     CASSIGN_EQ, 0x9060ULL, 6u)};

  StructurerBlock blocks[7]{};
  blocks[0] = {0u, 0x9000ULL, 0x9004ULL, b0_stmts, 1u, TERM_BR, nullptr, nullptr, 1, -1, nullptr, 0u, -1};
  blocks[1] = {1u, 0x9010ULL, 0x9014ULL, b1_stmts, 1u, TERM_COND_FLAG, cond_ge, nullptr, 2, 3, nullptr, 0u, -1};
  blocks[2] = {2u, 0x9020ULL, 0x9024ULL, b2_stmts, 1u, TERM_BR, nullptr, nullptr, 5, -1, nullptr, 0u, -1};
  blocks[3] = {3u, 0x9030ULL, 0x9034ULL, nullptr, 0u, TERM_COND_FLAG, cond_eq5, nullptr, 4, 6, nullptr, 0u, -1};
  blocks[4] = {4u, 0x9040ULL, 0x9044ULL, b4_stmts, 1u, TERM_BR, nullptr, nullptr, 5, -1, nullptr, 0u, -1};
  blocks[5] = {5u, 0x9050ULL, 0x9054ULL, nullptr, 0u, TERM_RET, nullptr, vres, -1, -1, nullptr, 0u, -1};
  blocks[6] = {6u, 0x9060ULL, 0x9064ULL, b6_stmts, 1u, TERM_BR, nullptr, nullptr, 1, -1, nullptr, 0u, -1};

  StructurerResult sr = structure_cfg(b, {blocks, 7u, 0u});
  assert(sr.ok && !sr.degraded_to_goto);
  assert(sr.num_break >= 2u);

  CFuncAst fn{};
  fn.name = "two_exit_while_inf";
  fn.ret_type = CType::i(32u);
  CDecl params[1] = {b.make_decl("n", CType::i(32u), nullptr, {}, 0x9000ULL, 0u, true)};
  CDecl locals[3] = {
      b.make_decl("i", CType::i(32u), nullptr, {}, 0x9000ULL, 0u),
      b.make_decl("t", CType::i(32u), nullptr, {}, 0x9010ULL, 1u),
      b.make_decl("res", CType::i(32u), nullptr, {}, 0x9020ULL, 2u),
  };
  fn.params = params;
  fn.param_count = 1u;
  fn.locals = locals;
  fn.local_count = 3u;
  fn.body = sr.root_block;
  fn.entry_addr = 0x9000ULL;

  CPrintResult pr = print_c_function(arena, fn);
  assert(pr.ok);
  if (!contains(pr.text, "res = 0;") || !contains(pr.text, "res = 1;") || !contains(pr.text, "break;")) { std::printf("%s\n", pr.text); assert(false); }
  assert(contains(pr.text, "res = 0;\n      break;\n"));
  assert(contains(pr.text, "res = 1;\n      break;\n") || contains(pr.text, "res = 1;\n        break;\n"));
}

static void test_nested_while_inf_inner_term_br_exit() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  // Mirrors he-010-O0: nested LOOP_WHILE_INF where inner else arm sets found = 0
  // and branches via TERM_BR to inner lp.exit_block (B5).
  CExpr* vi = b.make_var("i", CType::i(32u), 0xa000ULL, 0u);
  CExpr* vj = b.make_var("j", CType::i(32u), 0xa000ULL, 0u);
  CExpr* vn = b.make_var("n", CType::i(32u), 0xa000ULL, 0u);
  CExpr* vfound = b.make_var("found", CType::i(32u), 0xa010ULL, 1u);
  CExpr* vt = b.make_var("t", CType::i(32u), 0xa020ULL, 2u);
  CExpr* c0 = b.make_const_int(0ULL, CType::i(32u), true, false, 0xa000ULL, 0u);
  CExpr* c1 = b.make_const_int(1ULL, CType::i(32u), true, false, 0xa000ULL, 0u);

  CStmt* b0_stmts[] = {b.make_assign(vi, c0, CASSIGN_EQ, 0xa000ULL, 0u)};
  CStmt* b1_stmts[] = {b.make_assign(vfound, c1, CASSIGN_EQ, 0xa010ULL, 1u),
                       b.make_assign(vj, c0, CASSIGN_EQ, 0xa014ULL, 1u)};
  CExpr* outer_done = b.make_compare(CCMP_GE, vi, vn, 0xa018ULL, 1u);
  CStmt* b2_stmts[] = {b.make_assign(vt, vj, CASSIGN_EQ, 0xa020ULL, 2u)};
  CExpr* inner_done = b.make_compare(CCMP_GE, vt, vn, 0xa024ULL, 2u);
  CExpr* inner_eq = b.make_compare(CCMP_EQ, vt, vi, 0xa034ULL, 3u);
  CStmt* b3_stmts[] = {b.make_assign(vj, b.make_binary(CBIN_ADD, vj, c1, CType::i(32u), 0xa038ULL, 3u),
                                     CASSIGN_EQ, 0xa038ULL, 3u)};
  CStmt* b4_stmts[] = {b.make_assign(vfound, c0, CASSIGN_EQ, 0xa040ULL, 4u)};
  CExpr* found_nz = b.make_compare(CCMP_NE, vfound, c0, 0xa054ULL, 5u);
  CStmt* b6_stmts[] = {b.make_assign(vi, b.make_binary(CBIN_ADD, vi, c1, CType::i(32u), 0xa060ULL, 6u),
                                     CASSIGN_EQ, 0xa060ULL, 6u)};

  StructurerBlock nblocks[9]{};
  nblocks[0] = {0u, 0xa000ULL, 0xa004ULL, b0_stmts, 1u, TERM_BR, nullptr, nullptr, 1, -1, nullptr, 0u, -1};
  nblocks[1] = {1u, 0xa010ULL, 0xa018ULL, b1_stmts, 2u, TERM_COND_FLAG, outer_done, nullptr, 7, 2, nullptr, 0u, -1};
  nblocks[2] = {2u, 0xa020ULL, 0xa024ULL, b2_stmts, 1u, TERM_COND_FLAG, inner_done, nullptr, 5, 3, nullptr, 0u, -1};
  nblocks[3] = {3u, 0xa030ULL, 0xa034ULL, nullptr, 0u, TERM_COND_FLAG, inner_eq, nullptr, 8, 4, nullptr, 0u, -1};
  nblocks[4] = {4u, 0xa040ULL, 0xa044ULL, b4_stmts, 1u, TERM_BR, nullptr, nullptr, 5, -1, nullptr, 0u, -1};
  nblocks[5] = {5u, 0xa050ULL, 0xa054ULL, nullptr, 0u, TERM_COND_FLAG, found_nz, nullptr, 7, 6, nullptr, 0u, -1};
  nblocks[6] = {6u, 0xa060ULL, 0xa064ULL, b6_stmts, 1u, TERM_BR, nullptr, nullptr, 1, -1, nullptr, 0u, -1};
  nblocks[7] = {7u, 0xa070ULL, 0xa074ULL, nullptr, 0u, TERM_RET, nullptr, vi, -1, -1, nullptr, 0u, -1};
  nblocks[8] = {8u, 0xa080ULL, 0xa084ULL, b3_stmts, 1u, TERM_BR, nullptr, nullptr, 2, -1, nullptr, 0u, -1};

  StructurerResult sr = structure_cfg(b, {nblocks, 9u, 0u});
  assert(sr.ok && !sr.degraded_to_goto);
  assert(sr.num_break >= 3u);

  CFuncAst fn{};
  fn.name = "nested_while_inf";
  fn.ret_type = CType::i(32u);
  CDecl params[1] = {b.make_decl("n", CType::i(32u), nullptr, {}, 0xa000ULL, 0u, true)};
  CDecl locals[4] = {
      b.make_decl("i", CType::i(32u), nullptr, {}, 0xa000ULL, 0u),
      b.make_decl("j", CType::i(32u), nullptr, {}, 0xa000ULL, 0u),
      b.make_decl("found", CType::i(32u), nullptr, {}, 0xa010ULL, 1u),
      b.make_decl("t", CType::i(32u), nullptr, {}, 0xa020ULL, 2u),
  };
  fn.params = params;
  fn.param_count = 1u;
  fn.locals = locals;
  fn.local_count = 4u;
  fn.body = sr.root_block;
  fn.entry_addr = 0xa000ULL;

  CPrintResult pr = print_c_function(arena, fn);
  assert(pr.ok);
  assert(contains(pr.text, "found = 0;\n        break;\n") || contains(pr.text, "found = 0;\n          break;\n"));
}

static void test_empty_if_blocks_eliminated_and_side_effects_preserved() {
  static uint8_t buf[128 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);

  CExpr* x = b.make_var("x", CType::i(32u), 0xb000ULL, 0u);
  CExpr* c0 = b.make_const_int(0ULL, CType::i(32u));
  CExpr* c1 = b.make_const_int(1ULL, CType::i(32u));
  CExpr* cond = b.make_compare(CCMP_EQ, x, c0, 0xb000ULL, 0u);
  CStmt* else_s[] = {b.make_assign(x, c1, CASSIGN_EQ, 0xb008ULL, 2u)};

  // Case A: if (x == 0) {} else { x = 1; } -> if (x != 0) { x = 1; }
  {
    StructurerBlock blks[] = {
        {0u, 0xb000ULL, 0xb004ULL, nullptr, 0u, TERM_COND_FLAG, cond, nullptr, 1, 2},
        {1u, 0xb004ULL, 0xb008ULL, nullptr, 0u, TERM_BR, nullptr, nullptr, 3, -1},
        {2u, 0xb008ULL, 0xb00cULL, else_s, 1u, TERM_BR, nullptr, nullptr, 3, -1},
        {3u, 0xb00cULL, 0xb010ULL, nullptr, 0u, TERM_RET, nullptr, x, -1, -1},
    };
    const StructurerResult sr = structure_cfg(b, {blks, 4u, 0u});
    assert(sr.ok && !sr.degraded_to_goto);
    CPrintResult pr = print_c_stmt(arena, sr.root_block);
    assert(pr.ok);
    assert(!contains(pr.text, "{}") && !contains(pr.text, "{\n}"));
    assert(contains(pr.text, "x != 0"));
    assert(contains(pr.text, "x = 1;"));
  }

  // Case B: pure if (x == 0) {} -> omitted completely
  {
    StructurerBlock blks[] = {
        {0u, 0xb100ULL, 0xb104ULL, nullptr, 0u, TERM_COND_FLAG, cond, nullptr, 1, 2},
        {1u, 0xb104ULL, 0xb108ULL, nullptr, 0u, TERM_BR, nullptr, nullptr, 2, -1},
        {2u, 0xb108ULL, 0xb10cULL, nullptr, 0u, TERM_RET, nullptr, x, -1, -1},
    };
    const StructurerResult sr = structure_cfg(b, {blks, 3u, 0u});
    assert(sr.ok && !sr.degraded_to_goto);
    assert(sr.num_if == 0u);
    CPrintResult pr = print_c_stmt(arena, sr.root_block);
    assert(pr.ok);
    assert(!contains(pr.text, "if ("));
  }

  // Case C: side-effecting if (foo() == 0) {} -> preserves foo() == 0; without empty {}
  {
    CExpr* call_e = b.make_call("foo", nullptr, 0u, CType::i(32u), 0xb200ULL, 0u);
    CExpr* se_cond = b.make_compare(CCMP_EQ, call_e, c0, 0xb200ULL, 0u);
    StructurerBlock blks[] = {
        {0u, 0xb200ULL, 0xb204ULL, nullptr, 0u, TERM_COND_FLAG, se_cond, nullptr, 1, 2},
        {1u, 0xb204ULL, 0xb208ULL, nullptr, 0u, TERM_BR, nullptr, nullptr, 2, -1},
        {2u, 0xb208ULL, 0xb20cULL, nullptr, 0u, TERM_RET, nullptr, x, -1, -1},
    };
    const StructurerResult sr = structure_cfg(b, {blks, 3u, 0u});
    assert(sr.ok && !sr.degraded_to_goto);
    CPrintResult pr = print_c_stmt(arena, sr.root_block);
    assert(pr.ok);
    assert(contains(pr.text, "foo()"));
    assert(!contains(pr.text, "{\n}"));
  }
}

static void test_fallback_same_target_effectful_condition() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);
  CExpr* tick = b.make_call("tick", nullptr, 0u, CType::i(32u), 0xc000ULL, 0u);
  CExpr* ret = b.make_const_int(0ULL, CType::i(32u));
  StructurerBlock blocks[] = {
      {0u, 0xc000ULL, 0xc004ULL, nullptr, 0u, TERM_COND_FLAG, tick, nullptr, 1, 1},
      {1u, 0xc004ULL, 0xc008ULL, nullptr, 0u, TERM_BR, nullptr, nullptr, 2, -1},
      {2u, 0xc008ULL, 0xc00cULL, nullptr, 0u, TERM_RET, nullptr, ret, -1, -1},
  };
  StructurerOptions opts{};
  opts.max_work_steps = 1u;
  const StructurerResult sr = structure_cfg(b, {blocks, 3u, 0u}, opts);
  assert(sr.ok && sr.degraded_to_goto);
  const CPrintResult pr = print_c_stmt(arena, sr.root_block);
  assert(pr.ok && contains(pr.text, "tick()"));
  const char* first = std::strstr(pr.text, "tick()");
  assert(std::strstr(first + 6, "tick()") == nullptr);
}


static void test_r2_f5_switch_in_loop_multisource_bfs_no_degrade() {
  // 256-case reducible switch inside a while loop with a 128-block shared post-case
  // tail before merge_block. Previously O(C*(V+E)) per-case BFS exhausted max_work_steps
  // (65536) and degraded to 514 gotos; single multi-source BFS keeps work ~33k and goto=0.
  constexpr uint32_t kCases = 256u;
  constexpr uint32_t kChain = 128u;
  constexpr uint32_t kChainStart = 2u + kCases;
  constexpr uint32_t kMerge = kChainStart + kChain;
  constexpr uint32_t kExit = kMerge + 1u;
  constexpr uint32_t kTotal = kExit + 1u;

  static uint8_t buf[2u * 1024u * 1024u];
  hex::Arena arena;
  init_arena(buf, sizeof(buf), arena);
  CAstBuilder b(&arena);
  CExpr* cond = b.make_var("cond");
  CExpr* sel = b.make_var("op");

  StructurerSwitchTarget targets[kCases];
  for (uint32_t c = 0u; c < kCases; ++c) {
    targets[c] = {static_cast<int64_t>(c), static_cast<int32_t>(2u + c)};
  }
  StructurerBlock blocks[kTotal]{};
  for (uint32_t i = 0u; i < kTotal; ++i) {
    blocks[i].id = i;
    blocks[i].addr = 0x10000ULL + i * 4ULL;
    blocks[i].term_addr = 0x10000ULL + i * 4ULL;
  }
  blocks[0].term_op = TERM_COND_ZERO;
  blocks[0].cond = cond;
  blocks[0].succ_true = 1;
  blocks[0].succ_false = static_cast<int32_t>(kExit);

  blocks[1].term_op = TERM_SWITCH;
  blocks[1].cond = sel;
  blocks[1].switch_targets = targets;
  blocks[1].switch_target_count = kCases;
  blocks[1].switch_default = static_cast<int32_t>(kMerge);

  for (uint32_t c = 0u; c < kCases; ++c) {
    blocks[2u + c].term_op = TERM_BR;
    blocks[2u + c].succ_true = static_cast<int32_t>(kChainStart);
  }
  for (uint32_t k = 0u; k < kChain; ++k) {
    blocks[kChainStart + k].term_op = TERM_BR;
    blocks[kChainStart + k].succ_true =
        static_cast<int32_t>((k + 1u < kChain) ? (kChainStart + k + 1u) : kMerge);
  }
  blocks[kMerge].term_op = TERM_BR;
  blocks[kMerge].succ_true = 0;
  blocks[kExit].term_op = TERM_RET;

  StructurerOptions opts{};
  opts.max_work_steps = 65536u;
  const StructurerResult sr = structure_cfg(b, {blocks, kTotal, 0u}, opts);
  assert(sr.ok);
  assert(!sr.degraded_to_goto);
  assert(sr.degrade_reason == STRUCT_DEGRADE_NONE);
  assert(sr.num_switch == 1u);
  assert(sr.num_goto == 0u);
  assert(sr.work_steps_used < 40000u);


}

int main() {
  test_fallback_same_target_effectful_condition();
  test_if_else_and_single_branch();
  test_while_with_break_and_continue();
  test_do_while_loop();
  test_for_loop_recovery();
  test_for_recovery_preserves_deep_continue(true, false);
  test_for_recovery_preserves_deep_continue(false, false);
  test_for_recovery_preserves_deep_continue(true, true);
  test_for_recovery_preserves_deep_continue(false, true);
  test_guard_join_keeps_nested_target();
  test_switch_case_default();
  test_reference_switch_transfers();
  test_switch_exit_in_top_tested_loop(false);
  test_switch_exit_in_top_tested_loop(true);
  test_switch_merge_inside_while_inf(true);
  test_switch_merge_inside_while_inf(false);
  test_switch_header_merge_preserves_following_computations(false);
  test_switch_header_merge_preserves_following_computations(true);
  test_irreducible_cfg_degrades_to_goto();
  test_switch_shared_tail_keeps_effect();
  test_shared_tail_expansion_budget();
  test_budget_and_depth_degrade_to_goto();
  test_two_run_byte_determinism();
  test_while_inf_two_term_br_exits();
  test_nested_while_inf_inner_term_br_exit();
  test_empty_if_blocks_eliminated_and_side_effects_preserved();
  test_r2_f5_switch_in_loop_multisource_bfs_no_degrade();
  std::printf("test_ir_structurer_native: ALL PASS\n");
  return 0;
}
