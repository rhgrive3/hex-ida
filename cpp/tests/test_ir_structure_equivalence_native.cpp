#include <algorithm>
#include <array>
#include <cstdlib>
#include <map>
#include <set>
#include <string>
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
constexpr uint32_t kMaxBlocks = 12u;
constexpr uint32_t kStepLimit = kMaxBlocks * (kTraceLimit + 1u);

// Checks must remain active under NDEBUG.
#define CHECK(condition) do { \
  if (!(condition)) { \
    std::fprintf(stderr, "CHECK failed: %s (%s:%d)\n", #condition, __FILE__, __LINE__); \
    std::abort(); \
  } \
} while (false)

enum class Outcome { Prefix, Fuel, SilentCycle, Return, Falloff };
using Tape = std::array<int32_t, kMaxBlocks>;
Tape empty_tape() {
  Tape tape{};
  tape.fill(-1);
  return tape;
}

struct Trace {
  uint32_t seed;
  std::array<uint32_t, kMaxBlocks> visits{};
  std::vector<uint32_t> events;
  Tape tape = empty_tape();

  uint32_t branch(uint32_t block, bool selector = false) {
    events.push_back(kMaxBlocks + block);
    CHECK(block < kMaxBlocks);
    const uint32_t visit = visits[block]++;
    if (visit == 0u && tape[block] >= 0) {
      CHECK(static_cast<uint32_t>(tape[block]) <= (selector ? 3u : 1u));
      return static_cast<uint32_t>(tape[block]);
    }
    const uint32_t shift = (block + 5u * visit) % 32u;
    return (seed >> shift) & (selector ? 3u : 1u);
  }

  uint32_t eval(const CExpr* expr) {
    CHECK(expr);
    switch (expr->kind) {
      case CEXPR_CONST_INT: return static_cast<uint32_t>(expr->int_val);
      case CEXPR_UNARY:
        CHECK(expr->op == CUN_LOG_NOT);
        return !eval(expr->lhs);
      case CEXPR_BINARY:
        if (expr->op == CBIN_LOG_AND) return eval(expr->lhs) && eval(expr->rhs);
        CHECK(expr->op == CBIN_LOG_OR);
        return eval(expr->lhs) || eval(expr->rhs);
      case CEXPR_CALL:
        if (expr->text == "branch") return branch(eval(expr->args[0]));
        if (expr->text == "key") return branch(eval(expr->args[0]), true);
        CHECK(expr->text == "mark");
        events.push_back(eval(expr->args[0]));
        return 0u;
      default: CHECK(false); return 0u;
    }
  }
};

struct Input {
  int32_t taken;
  int32_t untaken = -1;
  bool mark = true;
  int32_t default_case = -1;
};

Outcome run_cfg(const std::vector<Input>& graph, Trace& trace) {
  uint32_t block = 0u;
  // Visits change only when an event is emitted, so revisiting a block at
  // the same event count proves a deterministic silent cycle.
  std::set<std::pair<uint32_t, size_t>> states;
  for (uint32_t i = 0u; i < kStepLimit && trace.events.size() < kTraceLimit; ++i) {
    if (!states.emplace(block, trace.events.size()).second) return Outcome::SilentCycle;
    const Input& ins = graph[block];
    if (ins.mark) trace.events.push_back(block);
    if (ins.taken == -2) {
      return trace.events.size() >= kTraceLimit ? Outcome::Prefix : Outcome::Falloff;
    }
    if (ins.taken < 0) {
      trace.events.push_back(2u * kMaxBlocks + block);
      return trace.events.size() >= kTraceLimit ? Outcome::Prefix : Outcome::Return;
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
  return trace.events.size() >= kTraceLimit ? Outcome::Prefix : Outcome::Fuel;
}

// A shortest simple path to every reachable branch, with each concrete
// selector value at its first visit. Preserve seeded repeated visits too.
std::vector<Tape> coverage_tapes(const std::vector<Input>& graph) {
  std::vector<Tape> result;
  std::array<Tape, kMaxBlocks> paths{};
  std::array<bool, kMaxBlocks> seen{};
  std::vector<uint32_t> queue{0u};
  paths[0] = empty_tape();
  seen[0] = true;
  for (size_t i = 0; i < queue.size(); ++i) {
    const uint32_t b = queue[i];
    const Input& ins = graph[b];
    if (ins.taken < 0) continue;
    const auto edge = [&](uint32_t dest, int32_t value) {
      Tape tape = paths[b];
      if (value >= 0) {
        tape[b] = value;
        result.push_back(tape);
      }
      CHECK(dest < graph.size());
      if (!seen[dest]) {
        seen[dest] = true;
        paths[dest] = tape;
        queue.push_back(dest);
      }
    };
    if (ins.default_case >= 0) {
      edge(static_cast<uint32_t>(ins.default_case), 0);
      edge(static_cast<uint32_t>(ins.taken), 1);
      edge(static_cast<uint32_t>(ins.untaken), 2);
      edge(static_cast<uint32_t>(ins.default_case), 3);
    } else if (ins.untaken >= 0) {
      edge(static_cast<uint32_t>(ins.untaken), 0);
      edge(static_cast<uint32_t>(ins.taken), 1);
    } else {
      edge(static_cast<uint32_t>(ins.taken), -1);
    }
  }
  return result;
}

bool equivalent(Trace& a, Outcome ao, Trace& b, Outcome bo) {
  if (a.events.size() > kTraceLimit) a.events.resize(kTraceLimit);
  if (b.events.size() > kTraceLimit) b.events.resize(kTraceLimit);
  return ao != Outcome::Fuel && bo != Outcome::Fuel && a.events == b.events && ao == bo;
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
        if (!labels_.emplace(label_name(stmt), next).second) valid_ = false;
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
        // The model's key() is signed int32_t (C integer promotion width 32).
        // Distinct int64 literals can collide after conversion to that type.
        std::set<uint32_t> values;
        bool has_default = false;
        for (uint32_t i = stmt->case_count; i; --i) {
          const CSwitchCase& c = stmt->cases[i - 1u];
          fallthrough = compile(c.body, fallthrough, next, cont);
          dispatch.cases[i - 1u] = fallthrough;
          if (c.is_default) {
            if (has_default || c.value_count != 0u) valid_ = false;
            has_default = true;
            dispatch.next = fallthrough;
          } else {
            if (!c.value_count || !c.values) valid_ = false;
            for (uint32_t k = 0; c.values && k < c.value_count; ++k) {
              if (!values.insert(static_cast<uint32_t>(c.values[k])).second) valid_ = false;
            }
          }
        }
        return append(std::move(dispatch));
      }
      default:
        return append({stmt, next, 0u, {}});
    }
  }

  bool valid() const {
    if (!valid_) return false;
    for (const auto& op : ops_) {
      if (op.stmt && op.stmt->kind == CSTMT_GOTO &&
          labels_.find(label_name(op.stmt)) == labels_.end()) return false;
    }
    return true;
  }

  Outcome run(uint32_t pc, Trace& trace, size_t fuel = 0u) const {
    // There are at most ops_.size() distinct silent states per observable
    // event count. Default fuel therefore cannot truncate a finite model run
    // before the trace limit; an explicit smaller budget is only a test control.
    if (!fuel) fuel = ops_.size() * (kTraceLimit + 1u);
    std::set<std::pair<uint32_t, size_t>> states;
    for (size_t i = 0u; i < fuel && pc && trace.events.size() < kTraceLimit; ++i) {
      if (!states.emplace(pc, trace.events.size()).second) return Outcome::SilentCycle;
      const Op& op = ops_[pc];
      const CStmt* stmt = op.stmt;
      switch (stmt->kind) {
        case CSTMT_WHILE:
        case CSTMT_DO_WHILE:
        case CSTMT_IF:
          pc = trace.eval(stmt->cond) ? op.next : op.other;
          break;
        case CSTMT_SWITCH: {
          const uint32_t key = trace.eval(stmt->cond);
          pc = op.next;
          for (uint32_t j = 0u; j < stmt->case_count; ++j) {
            const CSwitchCase& c = stmt->cases[j];
            for (uint32_t k = 0u; k < c.value_count; ++k) {
              if (static_cast<uint32_t>(c.values[k]) == key) pc = op.cases[j];
            }
          }
          break;
        }
        case CSTMT_RETURN:
          trace.events.push_back(2u * kMaxBlocks + trace.eval(stmt->expr));
          return trace.events.size() >= kTraceLimit ? Outcome::Prefix : Outcome::Return;
        case CSTMT_GOTO: {
          const auto it = labels_.find(label_name(stmt));
          CHECK(it != labels_.end());
          pc = it->second;
          break;
        }
        case CSTMT_EXPR:
          if (stmt->expr) trace.eval(stmt->expr);
          pc = op.next;
          break;
        default:
          CHECK(false);
      }
    }
    if (trace.events.size() >= kTraceLimit) return Outcome::Prefix;
    return pc ? Outcome::Fuel : Outcome::Falloff;
  }

 private:
  static std::string label_name(const CStmt* stmt) {
    std::string name;
    for (size_t i = 0; i < stmt->text.size(); ++i) name.push_back(stmt->text[i]);
    return name;
  }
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
  std::map<std::string, uint32_t> labels_;
  bool valid_ = true;
};

struct Fixture {
  Fixture() : builder(&arena) { arena.init_fixed(storage.data(), storage.size()); }

  StructurerResult run(const std::vector<Input>& graph, bool force_layout = false,
                       bool compact_display = false, uint32_t decision_bits = 0u) {
    CHECK(graph.size() <= kMaxBlocks);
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
      if (ins.taken == -2) {
        blk.term_op = TERM_NONE;
      } else if (ins.taken < 0) {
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
    opts.compact_display = compact_display;
    const auto result = structure_cfg(builder, {blocks.data(), static_cast<uint32_t>(graph.size()), 0u}, opts);
    CHECK(result.ok);
    AstMachine machine;
    const uint32_t start = machine.compile(result.root_block);
    CHECK(machine.valid());
    const auto compare = [&](uint32_t seed, const Tape& tape) {
      Trace original{seed};
      Trace emitted{seed};
      original.tape = emitted.tape = tape;
      const Outcome ao = run_cfg(graph, original);
      const Outcome bo = machine.run(start, emitted);
      if (!equivalent(original, ao, emitted, bo)) {
        std::fprintf(stderr, "Trace mismatch, seed=%u, layout=%d, outcome=%d/%d\n",
                     seed, force_layout, static_cast<int>(ao), static_cast<int>(bo));
        for (uint32_t b = 0; b < graph.size(); ++b) {
          if (tape[b] >= 0) std::fprintf(stderr, "tape[%u]=%d\n", b, tape[b]);
        }
        for (const Input& block : graph) {
          std::fprintf(stderr, "{%d,%d,%d,%d}\n", block.taken, block.untaken, block.mark, block.default_case);
        }
        const auto printed = print_c_stmt(arena, result.root_block);
        if (printed.ok) std::fprintf(stderr, "%.*s\n", static_cast<int>(printed.text_len), printed.text);
        CHECK(false);
      }
    };
    for (uint32_t seed : {0u, 1u, UINT32_MAX, 0xaaaaaaaau, 0x55555555u, 0x19816723u}) {
      compare(seed, empty_tape());
    }
    for (const Tape& tape : coverage_tapes(graph)) compare(0x19816723u, tape);
    // In the acyclic predicate tests, blocks [0, decision_bits) are all
    // the decisions. The first visit to block b reads seed bit b.
    CHECK(decision_bits <= graph.size());
    if (decision_bits) {
      for (uint32_t seed = 0u; seed < (1u << decision_bits); ++seed) compare(seed, empty_tape());
    }
    return result;
  }

  bool contains(const StructurerResult& result, const char* text) {
    const auto printed = print_c_stmt(arena, result.root_block);
    CHECK(printed.ok);
    return hex::StringView(printed.text, printed.text_len).find(text) != hex::StringView::npos;
  }

  inline static std::array<uint8_t, 2u * 1024u * 1024u> storage{};
  hex::Arena arena;
  CAstBuilder builder;
};

void test_oracle_controls() {
  Trace original{0u};
  Trace emitted{0u};
  AstMachine empty;
  const Outcome ao = run_cfg({{0, -1, false}}, original);
  const Outcome bo = empty.run(0u, emitted);
  CHECK(ao == Outcome::SilentCycle && bo == Outcome::Falloff);
  CHECK(!equivalent(original, ao, emitted, bo));
  CHECK(!equivalent(original, Outcome::Fuel, emitted, Outcome::Fuel));
  // A long finite path is not proof of divergence, even if its observable
  // prefix is identical to that of the source self-loop.
  {
    Fixture f;
    CStmt noop{};
    noop.kind = CSTMT_EXPR;
    CStmt* ret = f.builder.make_return(f.builder.make_const_int(0));
    std::vector<CStmt*> stmts(8u * kStepLimit, &noop);
    stmts.push_back(ret);
    CStmt body{};
    body.kind = CSTMT_BLOCK;
    body.stmts = stmts.data();
    body.stmt_count = static_cast<uint32_t>(stmts.size());
    AstMachine finite;
    Trace delayed{0u};
    const uint32_t entry = finite.compile(&body);
    const auto outcome = finite.run(entry, delayed, 8u * kStepLimit);
    CHECK(outcome == Outcome::Fuel);
    CHECK(!equivalent(original, ao, delayed, outcome));
    Trace complete{0u};
    CHECK(finite.run(entry, complete) == Outcome::Return);
  }

  CStmt label{};
  label.kind = CSTMT_LABEL;
  label.text = "L_1";
  label.source_block = 1u;
  CStmt jump{};
  jump.kind = CSTMT_GOTO;
  jump.text = "L_1";
  {
    AstMachine machine;
    machine.compile(&label);
    machine.compile(&jump);
    CHECK(machine.valid());
  }
  {
    AstMachine machine;
    label.text = "L_2";  // Unchanged provenance; changed emitted name.
    machine.compile(&label);
    machine.compile(&jump);
    CHECK(!machine.valid());
  }
  {
    AstMachine machine;
    machine.compile(&label);
    machine.compile(&label);
    CHECK(!machine.valid());
  }
  {
    int64_t value = 1;
    CSwitchCase cases[2]{};
    cases[0].values = cases[1].values = &value;
    cases[0].value_count = cases[1].value_count = 1u;
    CStmt sw{};
    sw.kind = CSTMT_SWITCH;
    sw.cases = cases;
    sw.case_count = 2u;
    AstMachine machine;
    machine.compile(&sw);
    CHECK(!machine.valid());
    int64_t collision = 4294967297LL;
    cases[1].values = &collision;
    AstMachine converted;
    converted.compile(&sw);
    CHECK(!converted.valid());
    cases[0].value_count = cases[1].value_count = 0u;
    cases[0].is_default = cases[1].is_default = 1u;
    AstMachine defaults;
    defaults.compile(&sw);
    CHECK(!defaults.valid());
  }

  const std::vector<Input> graph{{5,2,false,-1},{-1,-1,false,-1},
      {3,1,false,-1},{-1,-1,false,-1},{4,5,false,-1},{1,5,false,-1}};
  bool reaches_b3 = false;
  for (const Tape& tape : coverage_tapes(graph)) {
    Trace trace{0x19816723u};
    trace.tape = tape;
    if (run_cfg(graph, trace) == Outcome::Return &&
        trace.events.back() == 2u * kMaxBlocks + 3u) reaches_b3 = true;
  }
  CHECK(reaches_b3);
}

void test_trap_after_side_effect() {
  for (bool force_layout : {false, true}) {
    Fixture f;
    CExpr* call = f.builder.make_call("side_effect", nullptr, 0u, CType::i(32u));
    CStmt* stmts[] = {f.builder.make_expr_stmt(call)};
    StructurerBlock block{};
    block.term_op = TERM_TRAP;
    block.stmts = stmts;
    block.stmt_count = 1u;
    StructurerOptions opts{};
    if (force_layout) opts.max_work_steps = 0u;
    const auto result = structure_cfg(f.builder, {&block, 1u, 0u}, opts);
    CHECK(result.ok);
    const auto printed = print_c_stmt(f.arena, result.root_block);
    CHECK(printed.ok);
    const std::string code(printed.text, printed.text_len);
    const auto effect = code.find("side_effect();");
    const auto trap = code.find("__builtin_trap();");
    CHECK(effect != std::string::npos && trap != std::string::npos && effect < trap);
    CHECK(code.find("__builtin_unreachable") == std::string::npos);
  }
}

void test_display_guards_and_latches() {
  // B4-001: two loop exits into a shared tail. Compare branch calls,
  // marks and return values even if the tail is duplicated in the AST.
  for (bool display : {false, true}) {
    Fixture f;
    f.run({{1, 3}, {2, 4}, {0}, {5}, {5}, {-1}}, false, display);
  }
  // REG-DISPLAY-GUARD: skip over a conditional but preserve its taken edge.
  // The trace includes the branch calls as well as every marked statement.
  for (bool compact : {false, true}) {
    Fixture f;
    const auto jump = f.run({{1, 2, false}, {2, 3}, {3}, {-1}}, true, compact);
    CHECK(jump.num_goto == (compact ? 1u : 2u));
    CHECK(f.contains(jump, "goto L_3;"));
    CHECK(f.contains(jump, "L_2:") == !compact);
    Fixture g;
    const auto latch = g.run({{1}, {0, 2}, {-1}}, true, compact);
    CHECK(latch.num_do_while == (compact ? 1u : 0u));
    CHECK(latch.num_break == (compact ? 0u : 1u));
    CHECK(g.contains(latch, "} while (branch(1));") == compact);
    Fixture h;
    const auto guard = h.run({{1, 2, false}, {-1, -1, false}, {-1}}, false, compact);
    CHECK(h.contains(guard, "else {") == !compact);
  }
  // #10119: keep the exceptional path under its original predicate.
  Fixture failure;
  const auto inverted = failure.run({{1, 2, false}, {-1}, {-1, -1, false}}, false, true);
  CHECK(failure.contains(inverted, "if (branch(0))") && failure.contains(inverted, "else {"));
  // REG-DISPLAY-LATCH: taking the first backedge must skip branch(2).
  Fixture f;
  const auto early = f.run({{1}, {0, 2}, {0, 3}, {-1}}, true, true);
  CHECK(early.num_while == 1u && early.num_continue == 1u && early.num_do_while == 0u);
  Fixture g;
  const auto shared = g.run({{1, 2, false}, {2, 3}, {1, 3}, {-1}}, true, true);
  CHECK(g.contains(shared, "L_1:") && g.contains(shared, "L_2:"));
  Fixture h;
  const auto diamond = h.run({{1, 2, false}, {3}, {3}, {-1}}, false, true);
  CHECK(h.contains(diamond, "else {"));
}

// REG-FORWARD-JOIN: these shapes occur in the fallback, where a whole
// single-entry loop or a nested conditional can precede the common tail.
// Fixture::run compares the CFG and the emitted AST, including branch()
// calls, mark() order and the final return, for both branch outcomes.
void test_display_forward_joins() {
  for (bool display : {false, true}) {
    Fixture f;
    const auto loop = f.run({{1, 3, false}, {2}, {2, 3}, {-1}}, true, display);
    CHECK(loop.num_goto == (display ? 0u : 1u));
    CHECK(f.contains(loop, "L_3:") == !display);
    if (display) {
      CHECK(f.contains(loop, "if (branch(0))"));
      CHECK(loop.num_do_while == 1u);
    }
    Fixture g;
    const auto diamond = g.run({{1, 3, false}, {2}, {4}, {4}, {-1}}, true, display);
    CHECK(diamond.num_goto == (display ? 0u : 2u));
    CHECK(g.contains(diamond, "else {") == display);
  }
  Fixture f;
  const auto nested = f.run({{1, 4, false}, {2, 3}, {3}, {4}, {-1}}, true, true);
  CHECK(nested.num_goto == 0 && nested.num_if == 2);
  // A branch from block 3 can enter block 2 in the middle of the span.
  Fixture g;
  const auto shared = g.run({{1, 3, false}, {2}, {4}, {2, 4}, {-1}}, true, true);
  CHECK(shared.num_goto == 2 && g.contains(shared, "L_2:") && g.contains(shared, "L_4:"));

  // Multiple guards can skip the same loop. Keep the label until the last
  // jump disappears, and do not replace a long series with deep nesting.
  Fixture h;
  const auto pair = h.run({{1, 3, false}, {2, 3}, {2, 3}, {-1}}, true, true);
  CHECK(pair.num_goto == 0 && !h.contains(pair, "L_3:"));
  Fixture k;
  const auto chain = k.run({{1, 5, false}, {2, 5}, {3, 5}, {4, 5}, {4, 5}, {-1}}, true, true);
  CHECK(chain.num_goto == 2 && k.contains(chain, "L_5:"));
}

// REG-PRIVATE-GUARD-ARM: all five tests have observable side effects.
// Exercise all 32 branch-bit combinations, including the cases
// where block 9 must retain its label or its original fallthrough to 10.
void test_private_guard_arms() {
  const std::vector<Input> chain{{10, 1}, {9, 2}, {8, 3}, {7, 4}, {6, 5},
                                 {11}, {11}, {11}, {11}, {11}, {11}, {-1}};
  for (bool display : {false, true}) {
    Fixture f;
    const auto result = f.run(chain, true, display, 5u);
    CHECK(f.contains(result, "goto L_9;") == !display);
    CHECK(f.contains(result, "L_9:") == !display);
    CHECK(f.contains(result, "goto L_11;") && f.contains(result, "L_11:"));
  }

  auto shared = chain;
  shared[5] = {9};
  Fixture g;
  const auto result = g.run(shared, true, true, 5u);
  CHECK(g.contains(result, "goto L_9;") && g.contains(result, "L_9:"));

  // A second, independent control. Taking the edge to 9 must execute
  // mark(10) next, even if a forward join eliminates the label for 9.
  auto fallthrough = chain;
  fallthrough[9] = {10};
  Fixture h;
  h.run(fallthrough, true, true, 5u);

  // REG-ADJACENT-GUARD: the cycle has two entries. Keep the backedge
  // from 5 to 4, but let 2 reach 4 without a second jump to its label.
  Fixture adjacent;
  const auto cycle = adjacent.run({{4, 1}, {3, 2}, {4}, {5}, {5, 6}, {4, 6}, {-1}}, false, true);
  CHECK(cycle.degrade_reason == STRUCT_DEGRADE_IRREDUCIBLE_CFG);
  CHECK(cycle.num_goto == 3u);
  CHECK(adjacent.contains(cycle, "goto L_4;") && adjacent.contains(cycle, "L_4:"));

  // REG-GUARD-FALLTHROUGH: moving 4 into the guard at 1 leaves
  // 2 -> 3 -> 5 adjacent. Only the backedge from 6 needs a jump to 5.
  Fixture longer;
  const auto path = longer.run({{5, 1}, {4, 2}, {3}, {5}, {6}, {6, 7}, {5, 7}, {-1}}, false, true);
  CHECK(path.degrade_reason == STRUCT_DEGRADE_IRREDUCIBLE_CFG);
  CHECK(path.num_goto == 3u);
  CHECK(longer.contains(path, "goto L_5;") && longer.contains(path, "L_5:"));

  // Two consecutive arms move. Block 4 now falls through to 7, but
  // moving 5 must preserve its jump to 7 or it would execute 3 and 4.
  Fixture pair;
  const auto moved = pair.run({{7, 1}, {6, 2}, {5, 3}, {4}, {7}, {7}, {8},
                               {8, 9}, {7, 9}, {-1}}, false, true);
  CHECK(moved.degrade_reason == STRUCT_DEGRADE_IRREDUCIBLE_CFG);
  CHECK(moved.num_goto == 3u);
  CHECK(pair.contains(moved, "goto L_7;") && pair.contains(moved, "L_7:"));

  // Both consecutive private arms still move when their jumps have
  // the same non-adjacent destination. Both skip block 7.
  Fixture consecutive;
  const auto two = consecutive.run({{7, 1}, {6, 2}, {5, 3}, {4}, {7}, {8},
                                    {8}, {8, 9}, {7, 9}, {-1}}, false, true);
  CHECK(two.num_goto == 4u);
  CHECK(consecutive.contains(two, "if (branch(1)) {\n      mark(6);"));
  CHECK(consecutive.contains(two, "if (branch(2)) {\n      mark(5);"));

  // REG-INNER-GUARD-JOIN: the alternative starts at 5. Its own
  // branch and fallthrough both enter 7, which can still reach 8.
  Fixture inner;
  const auto compact = inner.run({{5, 1}, {4, 2}, {3}, {9}, {8}, {7, 6}, {7},
                                   {10, 8}, {9}, {8, 10}, {-1}}, false, true);
  CHECK(compact.num_goto == 3u);

  // REG-ADJACENT-ALTERNATIVE: the two sibling arms can both join
  // block 8, or the first can leave the enclosing alternative.
  for (const int dest : {8, 9, 10}) {
    Fixture sibling;
    const auto arms = sibling.run({{5, 1}, {4, 2}, {3}, {9}, {8}, {7, 6}, {dest},
                                   {8}, {9}, {8, 10}, {-1}}, false, true);
    CHECK(arms.num_goto == (dest == 8 ? 2u : 3u));
  }

  // REG-EXTERNAL-GUARD-ENTRY: block 3 can enter block 7 without
  // passing through 5. Folding across it adds a jump to L_7.
  Fixture external;
  const auto externalPath = external.run({{5, 1}, {4, 2}, {3}, {7}, {8}, {7, 6}, {9},
                                     {8}, {9}, {8, 10}, {-1}}, false, true);
  CHECK(externalPath.num_goto == 3u);

  // REG-CONDITIONAL-GUARD-JOIN: either side of block 5 can fall
  // through to 6, leaving 4's jump available to the enclosing if.
  for (const Input other : {Input{8, 6}, Input{6, 8}}) {
    Fixture conditional;
    const auto branch = conditional.run({{5, 1}, {4, 2}, {3}, {7}, {6}, other,
                                         {7}, {6, 8}, {-1}}, false, true);
    CHECK(branch.num_goto == 3u);
  }

  // REG-NESTED-GUARD-JOIN: 4 and 5 reach 6. Keep 4 at the tail
  // of the outer arm so the join can remove its jump without executing
  // the marks in 2, 3 or 5 when the inner test chooses 4.
  for (bool loop : {false, true}) {
    Fixture nested;
    const Input other = loop ? Input{5, 6} : Input{6};
    const auto join = nested.run({{5, 1}, {4, 2}, {3}, {7}, {6}, other,
                                  {7}, {6, 8}, {-1}}, false, true);
    CHECK(join.degrade_reason == STRUCT_DEGRADE_IRREDUCIBLE_CFG);
    CHECK(join.num_goto == 2u);
    CHECK(nested.contains(join, "else {"));
  }
  // The outer arm can also be a straight path of more than one block.
  Fixture straight;
  const auto span = straight.run({{5, 1}, {4, 2}, {3}, {8}, {7}, {6}, {7},
                                  {8}, {7, 9}, {-1}}, false, true);
  CHECK(span.num_goto == 2u);
  CHECK(straight.contains(span, "else {"));
}

// REG-PRIVATE-LOOP-EXIT: 1 -> 4 -> 6 used two jumps even though 4 was
// private to the exit. Check both branch polarities, the side-effect trace
// on each exit, and the other incoming jump to the common destination.
void test_private_loop_exits() {
  for (bool display : {false, true}) {
    for (bool inverted : {false, true}) {
      Fixture f;
      const Input middle = inverted ? Input{4, 2} : Input{2, 4};
      const Input latch = inverted ? Input{5, 0} : Input{0, 5};
      const auto result = f.run({{1, 3}, middle, latch, {6}, {6}, {6}, {-1}}, true, display);
      CHECK(result.num_while == 1 && result.num_break == 1);
      CHECK(result.num_goto == (display ? 3u : 4u));
      CHECK(f.contains(result, "goto L_6;") && f.contains(result, "L_6:"));
      // The last exit falls through to 6. Moving it without an explicit
      // jump would instead repeat the loop.
      CHECK(f.contains(result, inverted ? "L_4:" : "L_5:"));
      CHECK(f.contains(result, inverted ? "L_5:" : "L_4:") == !display);
    }
  }
  // Block 3 can also enter block 4. Its mark must remain reachable there.
  Fixture shared;
  const auto result = shared.run({{1, 3}, {2, 4}, {0, 5}, {4}, {6}, {6}, {-1}}, true, true);
  CHECK(shared.contains(result, "goto L_4;") && shared.contains(result, "L_4:"));
}

// REG-SCOPE-FOLLOW-SPIN: a pure unsigned loop from spin=0 cannot reach
// 1 by adding 2. With a nonconstant controlling expression, C17 6.8.5p6
// lets Clang -O2 assume it terminates and call outer() a second time.
// Check the actual emitted C for both test positions and output modes.
void test_nested_loop_progress() {
  for (bool display : {false, true}) {
    for (bool latch : {false, true}) {
      Fixture f;
      CExpr* spin = f.builder.make_var("spin", CType::u(32u));
      CExpr* outer = f.builder.make_call("outer", nullptr, 0u, CType::i(32u));
      CExpr* more = f.builder.make_compare(CCMP_NE, spin, f.builder.make_const_int(1u, CType::u(32u)));
      CStmt* step = f.builder.make_assign(spin, f.builder.make_const_int(2u, CType::u(32u)), CASSIGN_ADD);
      StructurerBlock blocks[] = {
          {0u, 0, 0, nullptr, 0u, TERM_COND_FLAG, outer, nullptr, 1, 3},
          {1u, 0, 0, nullptr, 0u, TERM_BR, nullptr, nullptr, 2},
          {2u, 0, 0, &step, 1u, TERM_BR, nullptr, nullptr, 1},
          {3u, 0, 0, nullptr, 0u, TERM_RET}};
      auto& test = blocks[latch ? 2 : 1];
      test.term_op = TERM_COND_FLAG;
      test.cond = more;
      test.succ_false = 0;
      StructurerOptions opts{};
      opts.max_work_steps = 0;
      opts.compact_display = display;
      const auto result = structure_cfg(f.builder, {blocks, 4u, 0u}, opts);
      CHECK(result.ok && result.degraded_to_goto);
      CHECK(f.contains(result, "while (1) {") && f.contains(result, "if (spin == 1) {"));
      CHECK(result.num_while == 2 && !result.num_do_while && result.num_break == 1 && !result.num_goto);
      CHECK(f.contains(result, "spin += 2;") && f.contains(result, "break;"));
    }
  }
}

// REG-SCOPE-FOLLOW: the inner loop is the final statement in the outer
// body. Its normal exit reaches the outer test, including all its effects.
void test_nested_loop_follow() {
  for (bool inverted : {false, true}) {
    Fixture f;
    const auto inner = inverted ? Input{0, 2, false} : Input{2, 0, false};
    const auto result = f.run({{1, 3, false}, inner, {1}, {-1}}, true, true);
    CHECK(result.num_while == 2 && !result.num_goto && result.num_break == 1);
    CHECK(f.contains(result, "while (1) {") && f.contains(result, "break;"));
    CHECK(f.contains(result, inverted ? "if (branch(1))" : "if (!branch(1))"));
    CHECK(!f.contains(result, "L_0:"));
  }
  Fixture g;
  const auto latch = g.run({{1, 3, false}, {2}, {1, 0}, {-1}}, true, true);
  CHECK(latch.num_while == 2 && !latch.num_do_while && !latch.num_goto && latch.num_break == 1);
  // A double latch in this position must short-circuit both tests before
  // the outer loop resumes. Its first exit must skip branch(2).
  Fixture pair;
  const auto both = pair.run({{1, 3, false}, {2, 0}, {1, 0, false}, {-1}}, true, true);
  CHECK(both.num_while == 2 && !both.num_do_while && !both.num_goto && both.num_break == 2);
  CHECK(pair.contains(both, "if (!branch(1))") && pair.contains(both, "if (!branch(2))"));
  // A switch break cannot leave the inner loop. The outer test still
  // needs a label here, as it does when an intervening statement is skipped.
  Fixture s;
  const auto sw = s.run({{1, 3, false}, {2, 0, true, 1}, {1}, {-1}}, true, true);
  CHECK(sw.num_switch == 1 && s.contains(sw, "goto L_0;"));
  Fixture h;
  const auto bypass = h.run({{1, 4, false}, {2, 3, false}, {0, 1}, {0}, {-1}}, true, true);
  CHECK(h.contains(bypass, "goto L_0;") && h.contains(bypass, "mark(3);"));
}

// REG-SCOPE-GUARD: an early return prevents postdominance but both live
// paths share the entire continuation. Emit its calls just once in the AST.
void test_early_return_join() {
  for (bool inverted : {false, true}) {
    Fixture f;
    const Input guard = inverted ? Input{2, 1} : Input{1, 2};
    const Input check = inverted ? Input{2, 3} : Input{3, 2};
    const auto result = f.run({guard, check, {4, 5}, {-1}, {-1}, {-1}}, false, true, 3u);
    const auto printed = print_c_stmt(f.arena, result.root_block);
    CHECK(printed.ok);
    const std::string code(printed.text, printed.text_len);
    for (const char* effect : {"mark(2);", "branch(2)", "mark(3);", "mark(4);", "mark(5);"}) {
      CHECK(code.find(effect) != std::string::npos && code.find(effect) == code.rfind(effect));
    }
    CHECK(result.num_if == 3 && !result.num_goto);
  }
  // Each arm performs work before reaching the same loop. Without a
  // shared continuation the second visit to loop 3 aborts region recovery.
  Fixture loop;
  const auto shared = loop.run({{1, 2}, {3, 4}, {3}, {5, 6, false}, {-1}, {3}, {-1}}, false, true);
  CHECK(!shared.degraded_to_goto && !shared.num_goto && shared.num_while == 1);
  // REG-SCOPE-GUARD-SPIN: sharing this tail also lets region recovery
  // promote the inner loop test, defeating REG-SCOPE-FOLLOW-SPIN.
  Fixture nested;
  const auto inner = nested.run({{1, 2}, {3, 4}, {3}, {5, 7, false},
                                 {-1}, {6, 3, false}, {5}, {-1}}, false, true);
  CHECK(inner.degraded_to_goto && inner.num_while == 2 && !inner.num_goto);
  CHECK(nested.contains(inner, "while (1) {") && nested.contains(inner, "break;"));
  // Even an unnested loop can have the wrong lexical successor. Here
  // block 1 reaches return 7 directly and return 6 follows the loop.
  Fixture outside;
  const auto bypass = outside.run({{1, 2, false}, {7, -1, false}, {3, 4, false}, {6, 5, false},
                                   {5, -1, false}, {8, 7, false}, {-1}, {-1}, {5}}, false, true);
  CHECK(bypass.degraded_to_goto && bypass.num_while == 1 && outside.contains(bypass, "while (1) {"));
  CHECK(outside.contains(bypass, "goto L_7;"));
  // The branch to 3 can rejoin after executing another effect. It must
  // retain its transfer to 2, even though 2 looks like a continuation.
  Fixture g;
  g.run({{1, 2}, {3, 2}, {4, 5}, {2}, {-1}, {-1}}, false, true);
}

// REG-SCOPE-PREDICATES: call order and short circuiting are part of
// the trace. A statement or another entry must keep its own evaluation.
void test_predicate_chains() {
  for (bool layout : {false, true}) {
    Fixture f;
    const auto chain = f.run({{1, 5}, {2, 5, false}, {3, 5, false}, {4, 5, false},
                              {-1}, {-1}}, layout, true);
    CHECK(chain.num_if == 1 && !chain.num_goto);
    CHECK(f.contains(chain, "branch(0) && branch(1) && branch(2) && branch(3)"));
    for (uint32_t mask = 0; mask < 16; ++mask) {
      std::vector<Input> graph;
      for (int32_t i = 0; i < 4; ++i) {
        const bool skip_true = (mask & (1u << i)) != 0u;
        graph.push_back({skip_true ? 5 : i + 1, skip_true ? i + 1 : 5, i == 0});
      }
      graph.push_back({-1});
      graph.push_back({-1});
      Fixture variant;
      const auto scope = variant.run(graph, layout, true, 4u);
      CHECK(scope.num_if == 1 && !scope.num_goto);
    }
    // REG-SCOPE-PREDICATES-SPIN: with a,b,c true and spin initially
    // zero, spin += 2 can never satisfy spin == 1. Folding the final
    // pair into the header used to turn while (1) into a C loop whose
    // termination Clang -O2 may assume. Keep both tests in the body.
    Fixture cycle;
    const auto spin = cycle.run({{1}, {2, 5, false}, {3, 5, false}, {4, 5, false},
                                 {6, 5, false}, {1}, {-1}}, layout, true, 5u);
    CHECK(spin.num_if == 2 && spin.num_while == 1 && !spin.num_do_while);
    CHECK(cycle.contains(spin, "while (1) {"));
    // REG-SCOPE-PREDICATES-ORDER: the middle pair may be visited first.
    // Entry 0 jumps to the head, so all four predicate IDs can permute.
    std::array<int32_t, 4> ids{1, 2, 3, 4};
    do {
      std::vector<Input> graph(7, Input{-1});
      graph[0] = {ids.front()};
      for (size_t i = 0; i < ids.size(); ++i) {
        graph[ids[i]] = {i + 1 < ids.size() ? ids[i + 1] : 5, 6, false};
      }
      Fixture permuted;
      const auto result = permuted.run(graph, layout, true, 5u);
      CHECK(result.num_if == 1 && !result.num_goto);
    } while (std::next_permutation(ids.begin(), ids.end()));
    Fixture capped;
    const auto five = capped.run({{1, 6}, {2, 6, false}, {3, 6, false}, {4, 6, false},
                                  {5, 6, false}, {-1}, {-1}}, layout, true);
    CHECK(five.num_if == 2);
    Fixture g;
    const auto mixed = g.run({{4, 1}, {2, 4, false}, {4, 3, false}, {-1}, {-1}}, layout, true);
    CHECK(mixed.num_if == 1 && !mixed.num_goto);
    Fixture h;
    const auto effect = h.run({{1, 4}, {2, 4, false}, {3, 4}, {-1}, {-1}}, layout, true);
    CHECK(effect.num_if >= 2 && h.contains(effect, "mark(2);"));
    Fixture k;
    const auto shared = k.run({{1, 4}, {2, 4, false}, {3, 4, false}, {-1}, {2, 5}, {-1}}, layout, true);
    CHECK(shared.num_if >= 2);
  }
}

void test_boundaries() {
  {
    Fixture f;
    // A residual two-entry cycle follows a natural loop with one entry.
    const auto result = f.run({{1, 2, false}, {0}, {3, 4}, {4, 5}, {3, 5}, {-1}});
    CHECK(result.degraded_to_goto && result.num_while == 1u && result.num_goto > 0u);
    CHECK(f.contains(result, "while (branch(0))"));
  }
  {
    Fixture f;
    // B2 exits directly to the outer header, while B3 reaches it via a
    // distinct edge. Neither edge may repeat the outer loop inside B1.
    const auto result = f.run({{1}, {2, 3, false}, {0, 1, false}, {0, -1, false}});
    CHECK(result.num_while == 2u);
  }
  {
    Fixture f;
    // Three independent targets, including two exits of the inner loop.
    // Switch-local break must never stand in for either enclosing transfer.
    const auto result = f.run({{1, 5}, {2, 3, false, 4}, {1}, {0}, {5}, {-1}});
    CHECK(result.num_switch == 1u);
  }
  {
    Fixture f;
    // Both edges fall through, but branch(0) must still execute exactly once.
    const auto result = f.run({{1, 1, false}, {-1}}, true);
    CHECK(result.num_goto == 0u && result.num_if == 0u);
    CHECK(f.contains(result, "branch(0);"));
  }
  {
    Fixture f;
    // Adjacent single-entry arms form an exact diamond even in the fallback.
    const auto result = f.run({{1, 2, false}, {3}, {3}, {-1}}, true);
    CHECK(result.num_if == 1u && result.num_goto == 0u);
    CHECK(f.contains(result, "else {"));
  }
  {
    Fixture f;
    // REG-GUARD-CHAIN: both marked blocks are exclusive to the same arm.
    // Both outcomes must execute the shared return exactly once.
    const auto result = f.run({{1, 3, false}, {2}, {3}, {-1}}, true, true);
    CHECK(result.num_if == 1u && result.num_goto == 0u);
    CHECK(!f.contains(result, "goto "));
  }
  {
    Fixture f;
    // Another predecessor can enter the second block without the first.
    const auto result = f.run({{1, 3, false}, {2}, {4}, {2, 4}, {-1}}, true, true);
    CHECK(result.num_goto > 0u);
  }
  {
    Fixture f;
    // Two arms share a loop, but one can return before reaching it. The
    // shared loop is therefore not a postdominator of their dispatch.
    const auto result = f.run({{1, 2}, {3, 4}, {3}, {5, 6, false}, {-1}, {3}, {-1}});
    CHECK(result.num_while == 1u && result.num_goto > 0u);
  }
  {
    Fixture f;
    // Block 1 also has an incoming edge from 3. Moving it into branch 0
    // would hide that entry and bypass its side effect.
    const auto result = f.run({{1, 2, false}, {4}, {3, 4}, {1}, {-1}}, true);
    CHECK(result.num_goto > 0u);
  }
}

// REG-DOUBLE-LATCH: the independent CFG and C AST interpreters above
// compare every branch() and mark() event including repeated iterations.
void test_display_double_latch() {
  for (bool layout : {false, true}) {
    for (bool compact : {false, true}) {
      for (bool first : {false, true}) {
        for (bool last : {false, true}) {
          Fixture f;
          const auto result = f.run({{first ? 1 : 2, first ? 2 : 1},
                                     {last ? 0 : 2, last ? 2 : 0, false}, {-1}}, layout, compact);
          const uint32_t remaining = compact ? 0u : layout ? 2u : 1u;
          CHECK(result.num_if == remaining);
          CHECK(result.num_break == remaining);
          if (compact) {
            CHECK(result.num_do_while == 1u);
            CHECK(f.contains(result, " && "));
          }
        }
      }
    }
    // Intervening work (including PHI edge copies) and separate exits
    // must keep their own guards. An early continue skips both tests.
    Fixture g;
    const auto copy = g.run({{1, 2}, {0, 2}, {-1}}, layout, true);
    CHECK(copy.num_if == 1u && !g.contains(copy, " && "));
    Fixture h;
    const auto exits = h.run({{1, 2}, {0, 3, false}, {-1}, {-1}}, layout, true);
    CHECK(!h.contains(exits, " && "));
    Fixture k;
    const auto early = k.run({{0, 1}, {2, 3}, {0, 3, false}, {-1}}, layout, true);
    CHECK(early.num_do_while == 0u);
  }
}

void test_short_circuit() {
  {
    Fixture f;
    const auto result = f.run({{1, 3, false}, {2, 3, false}, {-1}, {-1}});
    CHECK(f.contains(result, "branch(0) && branch(1)"));
    CHECK(result.num_if == 1u);
  }
  {
    Fixture f;
    const auto result = f.run({{2, 1, false}, {3, 2, false}, {-1}, {-1}});
    CHECK(f.contains(result, "branch(0) || !branch(1)"));
    CHECK(result.num_if == 1u);
  }
  {
    Fixture f;
    // The statement stands in for a materialized value or PHI-edge copy.
    const auto result = f.run({{1, 3, false}, {2, 3}, {-1}, {-1}});
    CHECK(!f.contains(result, " && "));
  }
  {
    Fixture f;
    const auto result = f.run({{1, 3, false}, {2, 3, false}, {-1}, {1, 4}, {-1}});
    CHECK(!f.contains(result, " && "));
  }
}

void test_short_circuit_oom() {
  // #10024: an upstream allocation failure remains fatal even if the
  // arena has space for a subsequent fallback. Force the region abort
  // path which previously cleared that sticky builder error.
  {
    Fixture f;
    StructurerBlock block{};
    block.term_op = TERM_RET;
    CHECK(f.builder.alloc_zero<uint8_t>(f.arena.capacity() + 1u) == nullptr);
    CHECK(f.builder.oom());
    const size_t mark = f.arena.used();
    StructurerOptions opts{};
    opts.max_work_steps = 0u;
    const auto result = structure_cfg(f.builder, {&block, 1u, 0u}, opts);
    CHECK(!result.ok && result.root_block == nullptr);
    CHECK(result.degrade_reason == STRUCT_DEGRADE_ARENA_OOM);
    CHECK(f.builder.oom() && f.arena.used() == mark);
  }
  // A fresh builder with no remaining capacity cannot silently produce
  // a successful AST when optional and mandatory allocations both fail.
  {
    alignas(8) uint8_t storage[8]{};
    hex::Arena arena;
    arena.init_fixed(storage, sizeof(storage));
    CHECK(arena.alloc_bytes(sizeof(storage)) != nullptr);
    CAstBuilder builder(&arena);
    StructurerBlock block{};
    block.term_op = TERM_RET;
    const auto result = structure_cfg(builder, {&block, 1u, 0u});
    CHECK(!result.ok && result.root_block == nullptr);
    CHECK(result.degrade_reason == STRUCT_DEGRADE_ARENA_OOM);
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
  const bool forward_ok = immediate_dominators(f.arena, forward, idom, rpo, &reached);
  CHECK(forward_ok);
  CHECK(reached == 5u && idom[5] == kNoVertex && idom[3] == 1u && idom[4] == 3u);
  const auto dominates = [&](uint32_t a, uint32_t b) {
    for (uint32_t v = b; idom[v] != kNoVertex; v = idom[v]) {
      if (v == a) return true;
      if (idom[v] == v) break;
    }
    return false;
  };
  LoopForest forest{};
  const bool forest_ok = forest.build(f.arena, forward, rpo, reached, dominates, [](uint32_t) { return false; });
  CHECK(forest_ok);
  CHECK(forest.loops.size() == 1u && forest.loops[0].header == 2u &&
         forest.loops[0].exit_block == -1 && forest.contains(0u, 2u) &&
         !forest.contains(0u, 1u));

  const DominanceGraph reverse{6u, 6u, pred_off, pred_src, succ_off, succ_dst, virtual_targets, 2u};
  const bool reverse_ok = immediate_dominators(f.arena, reverse, idom);
  CHECK(reverse_ok);
  CHECK(idom[0] == 6u && idom[2] == 6u && idom[1] == 3u && idom[3] == 4u);
}

void test_large_independent_loops(uint32_t count, size_t bytes, bool display) {
  std::vector<uint8_t> storage(bytes);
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
  opts.compact_display = display;
  const auto result = structure_cfg(builder, {blocks.data(), count, 0u}, opts);
  CHECK(result.ok && result.num_while == count - 1u && result.num_goto == 0u);
  CHECK(arena.used() < 6u * 1024u * 1024u);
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
    CHECK(result.ok && result.num_switch == 1u);
    const CStmt* sw = result.root_block->stmts[0];
    CHECK(sw->kind == CSTMT_SWITCH && sw->case_count == 3u);
    CHECK(sw->cases[0].value_count == 2u && sw->cases[0].values[0] == 3 && sw->cases[0].values[1] == 5);
    CHECK(sw->cases[1].value_count == 2u && sw->cases[1].values[0] == 7 && sw->cases[1].values[1] == 9);
    CHECK(sw->cases[2].is_default);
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
    CHECK(result.ok && f.contains(result, "!(a < b)") && !f.contains(result, "a >= b"));
  }
}

void test_cfg_fragment_exit() {
  // -2 is an end-of-input boundary; -1 is an actual machine return. The
  // oracle distinguishes them and checks the entire observable event trace.
  for (bool force_layout : {false, true}) {
    {
      Fixture f;
      const auto result = f.run({{1, 2, false}, {-2}, {-1}}, force_layout);
      // A true function-tail branch needs no artificial end transfer in
      // structured region mode; the independent oracle checks both arms.
      if (!force_layout) CHECK(!f.contains(result, "L_cfg_end"));
    }
    {
      Fixture f;
      const auto result = f.run({{1, 2, false}, {-1}, {-2}}, force_layout);
      if (!force_layout) CHECK(!f.contains(result, "L_cfg_end"));
    }
    {
      Fixture f;
      f.run({{1, 2, false, 3}, {-2}, {-1}, {-1}}, force_layout);
    }
    {
      Fixture f;
      f.run({{1, 2, false}, {0}, {-2}}, force_layout);
    }
    {
      Fixture f;
      const auto result = f.run({{-2}}, force_layout);
      CHECK(result.num_goto == 0u);
      CHECK(!f.contains(result, "L_cfg_end"));
    }
  }
}

// REG-GUARDED-RETURN-SWITCH: Clang -Werror=return-type sees a missing
// path for "if (key <= 3) switch (key) { case 0..3: return ...; }
// else return 99;". Check exact dispatch and original return identities.
void test_guarded_return_switch() {
  enum Variant { Exact, Unproven, GuardOnly, SelectorOnly, Signed, Width, Other, Origin, Effect, Text,
                 Mutation, Label, Gap, Duplicate, Extra, Missing, ExternalEntry, ExistingDefault };
  const auto run = [](Variant variant, CCmpOp op, bool display, uint8_t width, uint32_t count = 4u) {
    Fixture f;
    auto& b = f.builder;
    const auto ty = variant == Signed ? CType::i(width) : CType::u(width);
    const auto variable = [&]() {
      return b.make_var(variant == Text ? "next()" : "key", ty, 0x1000u, 0u);
    };
    const bool inclusive = op == CCMP_LE || op == CCMP_GT;
    const bool direct = op == CCMP_LE || op == CCMP_LT;
    CExpr* key = variable();
    CExpr* selector = variable();
    if (variant == Width) selector = b.make_var("key", CType::u(64u), 0x1000u, 0u);
    if (variant == Other) selector = b.make_var("other", ty, 0x1000u, 0u);
    if (variant == Origin) selector = b.make_var("key", ty, 0x1010u, 2u);
    // A plain identifier can denote an extern volatile object. Only the
    // producer can establish that each read is a by-value parameter.
    if (variant != Unproven && variant != SelectorOnly) key->flags = kCExprFlagValueParam;
    if (variant != Unproven && variant != GuardOnly) selector->flags = kCExprFlagValueParam;
    if (variant == Effect) key = selector = b.make_call("next", nullptr, 0u, ty);
    CExpr* cond = b.make_compare(op, key, b.make_const_int(inclusive ? count - 1u : count, ty, false));
    StructurerSwitchTarget cases[] = {{0, 3}, {1, 6}, {2, 4}, {3, 5}, {4, 5}};
    if (variant == Gap) cases[1].value = 8;
    if (variant == Duplicate) cases[2].value = 1;
    StructurerBlock blocks[8]{};
    blocks[0] = {0u, 0x1000u, 0x1004u, nullptr, 0u, TERM_COND_FLAG, cond, nullptr, direct ? 2 : 1, direct ? 1 : 2};
    blocks[1] = {1u, 0, 0, nullptr, 0u, TERM_RET, nullptr, b.make_const_int(99u)};
    blocks[2] = {2u, 0x1010u, 0x101cu, nullptr, 0u, TERM_SWITCH, selector, nullptr, -1, -1, cases,
                 variant == Extra ? 5u : variant == Missing ? 3u : count, variant == ExistingDefault ? 7 : -1};
    for (uint32_t i = 3u; i < 8u; ++i) {
      blocks[i] = {i, 0, 0, nullptr, 0u, TERM_RET, nullptr, b.make_const_int(i)};
    }
    CStmt* prefix = nullptr;
    if (variant == Mutation) prefix = b.make_assign(key, b.make_const_int(7u));
    if (variant == Label) prefix = b.make_label("other_entry");
    if (prefix) {
      blocks[2].stmts = &prefix;
      blocks[2].stmt_count = 1u;
    }
    if (variant == ExternalEntry) blocks[7] = {7u, 0, 0, nullptr, 0u, TERM_BR, nullptr, nullptr, 2};
    StructurerOptions options{};
    options.compact_display = display;
    const auto result = structure_cfg(b, {blocks, 8u, 0u}, options);
    CHECK(result.ok && result.num_switch == 1);
    if (variant != Exact) {
      CHECK(result.num_if == 1 && f.contains(result, "if ("));
      CHECK(f.contains(result, "default:") == (variant == ExistingDefault));
      if (variant == Unproven || variant == GuardOnly || variant == SelectorOnly) {
        CHECK(result.root_block->stmts[0]->cond == cond);
        CHECK(f.contains(result, "switch (key)"));
      }
      if (variant == Mutation) CHECK(f.contains(result, "key = 7;"));
      if (variant == Label) CHECK(f.contains(result, "other_entry:"));
      return;
    }
    CHECK(!result.num_if && !result.degraded_to_goto && !result.num_goto);
    CHECK(f.contains(result, "switch (key)") && f.contains(result, "default:"));
    CHECK(result.root_block->stmt_count == 1);
    const CStmt* sw = result.root_block->stmts[0];
    CHECK(sw->kind == CSTMT_SWITCH && sw->case_count == count + 1u && sw->cond == selector);
    for (uint32_t i = 0u; i <= count; ++i) {
      const auto& arm = sw->cases[i];
      CHECK(arm.is_default == (i == count));
      if (i < count) CHECK(arm.value_count == 1 && arm.values[0] == i);
      CHECK(arm.body->stmt_count == 1 && arm.body->stmts[0]->kind == CSTMT_RETURN);
      const auto& source = blocks[i == count ? 1 : cases[i].target_block];
      CHECK(arm.body->stmts[0]->expr == source.ret_expr && arm.source_block == source.id);
    }
    CHECK(blocks[2].switch_default == -1);
    const auto printed = print_c_stmt(f.arena, result.root_block);
    CHECK(printed.ok && printed.linemap_count >= 3u);
    const auto mapped = [&](uint64_t addr, uint32_t block) {
      for (uint32_t i = 0u; i < printed.linemap_count; ++i) {
        const auto& entry = printed.linemap[i];
        if (entry.addr == addr && entry.block_id == block && entry.line_no == printed.linemap[0].line_no)
          return true;
      }
      return false;
    };
    CHECK(mapped(0x1000u, 0u) && mapped(0x1004u, 0u) && mapped(0x101cu, 2u));
  };
  for (bool display : {false, true}) {
    for (Variant v : {Unproven, GuardOnly, SelectorOnly}) run(v, CCMP_LE, display, 32u);
    for (CCmpOp op : {CCMP_LE, CCMP_LT, CCMP_GT, CCMP_GE}) {
      run(Exact, op, display, 32u, 2u);
      run(Exact, op, display, 32u);
      run(Exact, op, display, 64u);
    }
    for (Variant v : {Signed, Width, Other, Origin, Effect, Text, Mutation, Label, Gap,
                      Duplicate, Extra, Missing, ExternalEntry, ExistingDefault}) {
      run(v, CCMP_LE, display, 32u);
    }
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
    Fixture display;
    display.run(graph, (i & 1u) != 0u, true);
  }
}

}  // namespace

int main() {
  test_guarded_return_switch();
  test_display_double_latch();
  test_oracle_controls();
  test_trap_after_side_effect();
  test_boundaries();
  test_display_guards_and_latches();
  test_display_forward_joins();
  test_private_guard_arms();
  test_private_loop_exits();
  test_nested_loop_progress();
  test_nested_loop_follow();
  test_early_return_join();
  test_predicate_chains();
  test_short_circuit();
  test_short_circuit_oom();
  test_dominance_with_nonreturning_arm();
  test_large_independent_loops(8192u, 8u * 1024u * 1024u, false);
  // #10131: adding a per-block reference count exhausted a 1 MiB arena
  // even on strict output with no jumps to fold. All loops must survive.
  for (bool display : {false, true})
    test_large_independent_loops(2200u, 1024u * 1024u, display);
  test_grouped_cases_and_float_inversion();
  test_cfg_fragment_exit();
  test_generated_graphs();
  std::puts("test_ir_structure_equivalence_native: ALL PASS");
}
