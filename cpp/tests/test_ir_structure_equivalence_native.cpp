#include <array>
#include <cassert>
#include <cstdio>
#include <random>
#include <utility>
#include <vector>

#include "decompiler/ir/c_printer.hpp"
#include "decompiler/ir/ir_structurer.hpp"
#include "decompiler/ir/ir_structure_loops.hpp"

using namespace hex::decompiler::ir;

namespace {

constexpr uint32_t kTraceLimit = 64u;
constexpr uint32_t kStepLimit = 512u;
constexpr uint32_t kMaxBlocks = 12u;

struct Trace {
  uint32_t seed;
  std::array<uint32_t, kMaxBlocks> visits{};
  std::vector<uint32_t> events;

  uint32_t branch(uint32_t block, bool selector = false) {
    events.push_back(kMaxBlocks + block);
    const uint32_t shift = (block + 5u * visits[block]++) % 32u;
    return (seed >> shift) & (selector ? 3u : 1u);
  }

  uint32_t eval(const CExpr* expr) {
    assert(expr);
    switch (expr->kind) {
      case CEXPR_CONST_INT: return static_cast<uint32_t>(expr->int_val);
      case CEXPR_UNARY:
        assert(expr->op == CUN_LOG_NOT);
        return !eval(expr->lhs);
      case CEXPR_BINARY:
        if (expr->op == CBIN_LOG_AND) return eval(expr->lhs) && eval(expr->rhs);
        assert(expr->op == CBIN_LOG_OR);
        return eval(expr->lhs) || eval(expr->rhs);
      case CEXPR_CALL:
        if (expr->text == "branch") return branch(eval(expr->args[0]));
        if (expr->text == "key") return branch(eval(expr->args[0]), true);
        assert(expr->text == "mark");
        events.push_back(eval(expr->args[0]));
        return 0u;
      default: assert(false); return 0u;
    }
  }
};

struct Input {
  int32_t taken;
  int32_t untaken = -1;
  bool mark = true;
  int32_t default_case = -1;
};

void run_cfg(const std::vector<Input>& graph, Trace& trace) {
  uint32_t block = 0u;
  for (uint32_t i = 0u; i < kStepLimit && trace.events.size() < kTraceLimit; ++i) {
    const Input& ins = graph[block];
    if (ins.mark) trace.events.push_back(block);
    if (ins.taken < 0) {
      trace.events.push_back(2u * kMaxBlocks + block);
      return;
    }
    if (ins.default_case >= 0) {
      const uint32_t key = trace.branch(block, true);
      if (key == 1u) block = static_cast<uint32_t>(ins.taken);
      else if (key == 2u) block = static_cast<uint32_t>(ins.untaken);
      else block = static_cast<uint32_t>(ins.default_case);
    } else {
      block = static_cast<uint32_t>(ins.untaken < 0 || trace.branch(block) ? ins.taken : ins.untaken);
    }
  }
}

// Compile the emitted C AST into an independent small-step program. Labels
// have function scope, switch break is switch-local, and do-while continue
// jumps to its test. This evaluates the result without using the structurer's
// CFG or its lexical transfer decisions.
class AstMachine {
 public:
  uint32_t compile(const CStmt* stmt, uint32_t next = 0u, uint32_t brk = 0u, uint32_t cont = 0u) {
    if (!stmt) return next;
    switch (stmt->kind) {
      case CSTMT_BLOCK:
        for (uint32_t i = stmt->stmt_count; i; --i) next = compile(stmt->stmts[i - 1u], next, brk, cont);
        return next;
      case CSTMT_BREAK: return brk;
      case CSTMT_CONTINUE: return cont;
      case CSTMT_LABEL:
        next = compile(stmt->body, next, brk, cont);
        assert(labels_[stmt->source_block] == UINT32_MAX);
        labels_[stmt->source_block] = next;
        return next;
      case CSTMT_IF: {
        const uint32_t t = compile(stmt->body, next, brk, cont);
        const uint32_t f = compile(stmt->else_body, next, brk, cont);
        return append({stmt, t, f, {}});
      }
      case CSTMT_WHILE:
      case CSTMT_DO_WHILE: {
        const uint32_t test = append({stmt, 0u, next, {}});
        const uint32_t body = compile(stmt->body, test, next, test);
        ops_[test].next = body;
        return stmt->kind == CSTMT_WHILE ? test : body;
      }
      case CSTMT_SWITCH: {
        Op dispatch{stmt, next, 0u, {}};
        dispatch.cases.resize(stmt->case_count);
        uint32_t fallthrough = next;
        for (uint32_t i = stmt->case_count; i; --i) {
          const CSwitchCase& c = stmt->cases[i - 1u];
          fallthrough = compile(c.body, fallthrough, next, cont);
          dispatch.cases[i - 1u] = fallthrough;
          if (c.is_default) dispatch.next = fallthrough;
        }
        return append(std::move(dispatch));
      }
      default:
        return append({stmt, next, 0u, {}});
    }
  }

  void run(uint32_t pc, Trace& trace) const {
    for (uint32_t i = 0u; i < 8u * kStepLimit && pc && trace.events.size() < kTraceLimit; ++i) {
      const Op& op = ops_[pc];
      const CStmt* stmt = op.stmt;
      switch (stmt->kind) {
        case CSTMT_WHILE:
        case CSTMT_DO_WHILE:
        case CSTMT_IF:
          pc = trace.eval(stmt->cond) ? op.next : op.other;
          break;
        case CSTMT_SWITCH: {
          const int64_t key = trace.eval(stmt->cond);
          pc = op.next;
          for (uint32_t j = 0u; j < stmt->case_count; ++j) {
            const CSwitchCase& c = stmt->cases[j];
            for (uint32_t k = 0u; k < c.value_count; ++k) {
              if (c.values[k] == key) pc = op.cases[j];
            }
          }
          break;
        }
        case CSTMT_RETURN:
          trace.events.push_back(2u * kMaxBlocks + trace.eval(stmt->expr));
          return;
        case CSTMT_GOTO: {
          uint32_t target = 0u;
          assert(stmt->text.starts_with("L_"));
          for (size_t j = 2u; j < stmt->text.size(); ++j) {
            target = target * 10u + static_cast<uint32_t>(stmt->text[j] - '0');
          }
          assert(target < labels_.size() && labels_[target] != UINT32_MAX);
          pc = labels_[target];
          break;
        }
        case CSTMT_EXPR:
          if (stmt->expr) trace.eval(stmt->expr);
          pc = op.next;
          break;
        default:
          assert(false);
      }
    }
  }

  AstMachine() { labels_.fill(UINT32_MAX); }

 private:
  struct Op {
    const CStmt* stmt;
    uint32_t next;
    uint32_t other;
    std::vector<uint32_t> cases;
  };

  uint32_t append(Op op) {
    ops_.push_back(std::move(op));
    return static_cast<uint32_t>(ops_.size() - 1u);
  }

  std::vector<Op> ops_{Op{}};
  std::array<uint32_t, kMaxBlocks> labels_{};
};

struct Fixture {
  Fixture() : builder(&arena) { arena.init_fixed(storage.data(), storage.size()); }

  StructurerResult run(const std::vector<Input>& graph, bool force_layout = false) {
    assert(graph.size() <= kMaxBlocks);
    std::array<StructurerBlock, kMaxBlocks> blocks{};
    std::array<CStmt*, kMaxBlocks> statements{};
    std::array<StructurerSwitchTarget, 2u * kMaxBlocks> targets{};
    for (uint32_t i = 0u; i < graph.size(); ++i) {
      const Input& ins = graph[i];
      StructurerBlock& blk = blocks[i];
      blk.id = i;
      blk.addr = 0x1000u + 8u * i;
      blk.term_addr = blk.addr + 4u;
      CExpr* arg = builder.make_const_int(i);
      if (ins.mark) {
        CExpr* mark = builder.make_call("mark", &arg, 1u, CType::i(32u), blk.addr, i);
        statements[i] = builder.make_expr_stmt(mark, blk.addr, i);
        blk.stmts = &statements[i];
        blk.stmt_count = 1u;
      }
      if (ins.taken < 0) {
        blk.term_op = TERM_RET;
        blk.ret_expr = arg;
      } else if (ins.untaken < 0) {
        blk.term_op = TERM_BR;
        blk.succ_true = ins.taken;
      } else {
        blk.cond = builder.make_call(ins.default_case < 0 ? "branch" : "key",
                                     &arg, 1u, CType::i(32u), blk.term_addr, i);
        if (ins.default_case < 0) {
          blk.term_op = TERM_COND_FLAG;
          blk.succ_true = ins.taken;
          blk.succ_false = ins.untaken;
        } else {
          blk.term_op = TERM_SWITCH;
          targets[2u * i] = {1, ins.taken};
          targets[2u * i + 1u] = {2, ins.untaken};
          blk.switch_targets = &targets[2u * i];
          blk.switch_target_count = 2u;
          blk.switch_default = ins.default_case;
        }
      }
    }
    StructurerOptions opts{};
    if (force_layout) opts.max_work_steps = 0u;
    const auto result = structure_cfg(builder, {blocks.data(), static_cast<uint32_t>(graph.size()), 0u}, opts);
    assert(result.ok);
    AstMachine machine;
    const uint32_t start = machine.compile(result.root_block);
    for (uint32_t seed : {0u, 1u, UINT32_MAX, 0xaaaaaaaau, 0x55555555u, 0x19816723u}) {
      Trace original{seed};
      Trace emitted{seed};
      run_cfg(graph, original);
      machine.run(start, emitted);
      if (original.events.size() > kTraceLimit) original.events.resize(kTraceLimit);
      if (emitted.events.size() > kTraceLimit) emitted.events.resize(kTraceLimit);
      if (original.events != emitted.events) {
        std::fprintf(stderr, "Trace mismatch, seed=%u, layout=%d\n", seed, force_layout);
        for (const Input& block : graph) {
          std::fprintf(stderr, "{%d,%d,%d,%d}\n", block.taken, block.untaken, block.mark, block.default_case);
        }
        const auto printed = print_c_stmt(arena, result.root_block);
        if (printed.ok) std::fprintf(stderr, "%s\n", printed.text);
        assert(false);
      }
    }
    return result;
  }

  bool contains(const StructurerResult& result, const char* text) {
    const auto printed = print_c_stmt(arena, result.root_block);
    assert(printed.ok);
    return hex::StringView(printed.text, printed.text_len).find(text) != hex::StringView::npos;
  }

  inline static std::array<uint8_t, 2u * 1024u * 1024u> storage{};
  hex::Arena arena;
  CAstBuilder builder;
};

void test_boundaries() {
  {
    Fixture f;
    // A residual two-entry cycle follows a natural loop with one entry.
    const auto result = f.run({{1, 2, false}, {0}, {3, 4}, {4, 5}, {3, 5}, {-1}});
    assert(result.degraded_to_goto && result.num_while == 1u && result.num_goto > 0u);
    assert(f.contains(result, "while (branch(0))"));
  }
  {
    Fixture f;
    // B2 exits directly to the outer header, while B3 reaches it via a
    // distinct edge. Neither edge may repeat the outer loop inside B1.
    const auto result = f.run({{1}, {2, 3, false}, {0, 1, false}, {0, -1, false}});
    assert(result.num_while == 2u);
  }
  {
    Fixture f;
    // Three independent targets, including two exits of the inner loop.
    // Switch-local break must never stand in for either enclosing transfer.
    const auto result = f.run({{1, 5}, {2, 3, false, 4}, {1}, {0}, {5}, {-1}});
    assert(result.num_switch == 1u);
  }
  {
    Fixture f;
    // Both edges fall through, but branch(0) must still execute exactly once.
    const auto result = f.run({{1, 1, false}, {-1}}, true);
    assert(result.num_goto == 0u && result.num_if == 0u);
    assert(f.contains(result, "branch(0);"));
  }
  {
    Fixture f;
    // Adjacent single-entry arms form an exact diamond even in the fallback.
    const auto result = f.run({{1, 2, false}, {3}, {3}, {-1}}, true);
    assert(result.num_if == 1u && result.num_goto == 0u);
    assert(f.contains(result, "else {"));
  }
  {
    Fixture f;
    // Two arms share a loop, but one can return before reaching it. The
    // shared loop is therefore not a postdominator of their dispatch.
    const auto result = f.run({{1, 2}, {3, 4}, {3}, {5, 6, false}, {-1}, {3}, {-1}});
    assert(result.num_while == 1u && result.num_goto > 0u);
  }
  {
    Fixture f;
    // Block 1 also has an incoming edge from 3. Moving it into branch 0
    // would hide that entry and bypass its side effect.
    const auto result = f.run({{1, 2, false}, {4}, {3, 4}, {1}, {-1}}, true);
    assert(result.num_goto > 0u);
  }
}

void test_short_circuit() {
  {
    Fixture f;
    const auto result = f.run({{1, 3, false}, {2, 3, false}, {-1}, {-1}});
    assert(f.contains(result, "branch(0) && branch(1)"));
    assert(result.num_if == 1u);
  }
  {
    Fixture f;
    const auto result = f.run({{2, 1, false}, {3, 2, false}, {-1}, {-1}});
    assert(f.contains(result, "branch(0) || !branch(1)"));
    assert(result.num_if == 1u);
  }
  {
    Fixture f;
    // The statement stands in for a materialized value or PHI-edge copy.
    const auto result = f.run({{1, 3, false}, {2, 3}, {-1}, {-1}});
    assert(!f.contains(result, " && "));
  }
  {
    Fixture f;
    const auto result = f.run({{1, 3, false}, {2, 3, false}, {-1}, {1, 4}, {-1}});
    assert(!f.contains(result, " && "));
  }
}

void test_dominance_with_nonreturning_arm() {
  using namespace hex::decompiler::ir::detail;
  // 0 branches to 1 -> 3 -> 4 (real exit) or to the sink cycle 2 -> 2.
  // The dead predecessor 5 -> 1 cannot affect forward dominators.
  constexpr uint32_t succ_off[] = {0, 2, 3, 4, 5, 5, 6};
  constexpr uint32_t succ_dst[] = {1, 2, 3, 2, 4, 1};
  constexpr uint32_t pred_off[] = {0, 0, 2, 4, 5, 6, 6};
  constexpr uint32_t pred_src[] = {0, 5, 0, 2, 1, 3};
  constexpr uint32_t virtual_targets[] = {2, 4};
  Fixture f;
  uint32_t idom[7]{};
  uint32_t rpo[6]{};
  uint32_t reached = 0u;
  const DominanceGraph forward{6u, 0u, succ_off, succ_dst, pred_off, pred_src};
  assert(immediate_dominators(f.arena, forward, idom, rpo, &reached));
  assert(reached == 5u && idom[5] == kNoVertex && idom[3] == 1u && idom[4] == 3u);
  const auto dominates = [&](uint32_t a, uint32_t b) {
    for (uint32_t v = b; idom[v] != kNoVertex; v = idom[v]) {
      if (v == a) return true;
      if (idom[v] == v) break;
    }
    return false;
  };
  LoopForest forest{};
  assert(forest.build(f.arena, forward, rpo, reached, dominates, [](uint32_t) { return false; }));
  assert(forest.loops.size() == 1u && forest.loops[0].header == 2u &&
         forest.loops[0].exit_block == -1 && forest.contains(0u, 2u) &&
         !forest.contains(0u, 1u));

  const DominanceGraph reverse{6u, 6u, pred_off, pred_src, succ_off, succ_dst, virtual_targets, 2u};
  assert(immediate_dominators(f.arena, reverse, idom));
  assert(idom[0] == 6u && idom[2] == 6u && idom[1] == 3u && idom[3] == 4u);
}

void test_large_independent_loops() {
  constexpr uint32_t count = 8192u;
  std::vector<uint8_t> storage(8u * 1024u * 1024u);
  hex::Arena arena;
  arena.init_fixed(storage.data(), storage.size());
  CAstBuilder builder(&arena);
  CExpr* test = builder.make_var("keep_going", CType::i(32u));
  std::vector<StructurerBlock> blocks(count);
  for (uint32_t i = 0u; i + 1u < count; ++i) {
    blocks[i].id = i;
    blocks[i].term_op = TERM_COND_ZERO;
    blocks[i].cond = test;
    blocks[i].succ_true = static_cast<int32_t>(i);
    blocks[i].succ_false = static_cast<int32_t>(i + 1u);
  }
  blocks.back().id = count - 1u;
  blocks.back().term_op = TERM_RET;
  StructurerOptions opts{};
  opts.max_work_steps = 0u;
  const auto result = structure_cfg(builder, {blocks.data(), count, 0u}, opts);
  assert(result.ok && result.num_while == count - 1u && result.num_goto == 0u);
  assert(arena.used() < 6u * 1024u * 1024u);
}

void test_grouped_cases_and_float_inversion() {
  {
    Fixture f;
    const StructurerSwitchTarget targets[] = {{3, 1}, {7, 2}, {5, 1}, {9, 2}};
    StructurerBlock blocks[4]{};
    blocks[0].term_op = TERM_SWITCH;
    blocks[0].cond = f.builder.make_var("key", CType::i(32u));
    blocks[0].switch_targets = targets;
    blocks[0].switch_target_count = 4u;
    blocks[0].switch_default = 3;
    for (uint32_t i = 1u; i < 4u; ++i) {
      blocks[i].id = i;
      blocks[i].term_op = TERM_RET;
      blocks[i].ret_expr = f.builder.make_const_int(i);
    }
    StructurerOptions opts{};
    opts.max_work_steps = 0u;
    const auto result = structure_cfg(f.builder, {blocks, 4u, 0u}, opts);
    assert(result.ok && result.num_switch == 1u);
    const CStmt* sw = result.root_block->stmts[0];
    assert(sw->kind == CSTMT_SWITCH && sw->case_count == 3u);
    assert(sw->cases[0].value_count == 2u && sw->cases[0].values[0] == 3 && sw->cases[0].values[1] == 5);
    assert(sw->cases[1].value_count == 2u && sw->cases[1].values[0] == 7 && sw->cases[1].values[1] == 9);
    assert(sw->cases[2].is_default);
  }
  {
    Fixture f;
    CExpr* a = f.builder.make_var("a", CType::f(64u));
    CExpr* b = f.builder.make_var("b", CType::f(64u));
    CStmt* assign[] = {f.builder.make_assign(a, b)};
    StructurerBlock blocks[3]{};
    blocks[0].term_op = TERM_COND_FLAG;
    blocks[0].cond = f.builder.make_compare(CCMP_LT, a, b);
    blocks[0].succ_true = 2;
    blocks[0].succ_false = 1;
    blocks[1].id = 1u;
    blocks[1].term_op = TERM_BR;
    blocks[1].succ_true = 2;
    blocks[1].stmts = assign;
    blocks[1].stmt_count = 1u;
    blocks[2].id = 2u;
    blocks[2].term_op = TERM_RET;
    blocks[2].ret_expr = a;
    const auto result = structure_cfg(f.builder, {blocks, 3u, 0u});
    assert(result.ok && f.contains(result, "!(a < b)") && !f.contains(result, "a >= b"));
  }
}

void test_generated_graphs() {
  std::mt19937 random(623231u);
  for (uint32_t i = 0u; i < 4096u; ++i) {
    const uint32_t count = 3u + random() % 8u;
    std::vector<Input> graph;
    for (uint32_t j = 0u; j < count; ++j) {
      const uint32_t kind = random() % 10u;
      const int32_t t = kind < 2u ? -1 : static_cast<int32_t>(random() % count);
      const int32_t f = kind < 5u ? -1 : static_cast<int32_t>(random() % count);
      const int32_t d = kind == 9u ? static_cast<int32_t>(random() % count) : -1;
      graph.push_back({t, f, random() % 3u == 1u, d});
    }
    Fixture f;
    f.run(graph, (i & 1u) != 0u);
  }
}

}  // namespace

int main() {
  test_boundaries();
  test_short_circuit();
  test_dominance_with_nonreturning_arm();
  test_large_independent_loops();
  test_grouped_cases_and_float_inversion();
  test_generated_graphs();
  std::puts("test_ir_structure_equivalence_native: ALL PASS");
}
