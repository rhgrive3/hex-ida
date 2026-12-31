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
                       bool compact_display = false) {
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
  test_display_double_latch();
  test_oracle_controls();
  test_trap_after_side_effect();
  test_boundaries();
  test_display_guards_and_latches();
  test_display_forward_joins();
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
