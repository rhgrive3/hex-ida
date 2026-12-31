#include "decompiler/ir/ir_structurer.hpp"

#include "decompiler/ir/ir_structure_loops.hpp"

namespace hex::decompiler::ir {

namespace {


static inline bool is_cond_term(TermOp op) {
  return op == TERM_COND_FLAG || op == TERM_COND_ZERO || op == TERM_COND_BIT;
}

static inline uint64_t effective_term_addr(const StructurerBlock& b) {
  return b.term_addr != 0ULL ? b.term_addr : b.addr;
}

static hex::StringView make_label_name(CAstBuilder& builder, uint32_t block_id) {
  char tmp[24];
  tmp[0] = 'L';
  tmp[1] = '_';
  uint32_t pos = 2u;
  uint32_t v = block_id;
  char digits[12];
  uint32_t dlen = 0u;
  if (v == 0u) {
    digits[dlen++] = '0';
  } else {
    while (v > 0u) {
      digits[dlen++] = static_cast<char>('0' + (v % 10u));
      v /= 10u;
    }
  }
  for (uint32_t i = 0u; i < dlen; ++i) {
    tmp[pos++] = digits[dlen - 1u - i];
  }
  return builder.clone_str(hex::StringView(tmp, pos));
}

static bool expr_mentions_var(const CExpr* e, hex::StringView name, uint32_t depth = 0u) {
  if (!e || depth > 32u) return false;
  if (e->kind == CEXPR_VAR && e->text == name) return true;
  if (expr_mentions_var(e->lhs, name, depth + 1u)) return true;
  if (expr_mentions_var(e->rhs, name, depth + 1u)) return true;
  if (expr_mentions_var(e->third, name, depth + 1u)) return true;
  for (uint32_t i = 0u; i < e->arg_count; ++i) {
    if (expr_mentions_var(e->args[i], name, depth + 1u)) return true;
  }
  return false;
}

static bool stmt_has_continue(const CStmt* s, uint32_t depth = 0u) {
  if (!s) return false;
  // Reaching the traversal bound is not evidence that a continue is absent.
  // Body wrappers add AST depth without adding printed C depth. In particular,
  // the old 32-level cutoff could move a skipped increment into a for header.
  if (depth >= 256u) return true;
  switch (s->kind) {
    case CSTMT_CONTINUE:
      return true;
    case CSTMT_BLOCK:
      for (uint32_t i = 0u; i < s->stmt_count; ++i) {
        if (stmt_has_continue(s->stmts[i], depth + 1u)) return true;
      }
      return false;
    case CSTMT_IF:
      return stmt_has_continue(s->body, depth + 1u) || stmt_has_continue(s->else_body, depth + 1u);
    case CSTMT_LABEL:
      return stmt_has_continue(s->body, depth + 1u);
    case CSTMT_SWITCH:
      for (uint32_t i = 0u; i < s->case_count; ++i) {
        if (stmt_has_continue(s->cases[i].body, depth + 1u)) return true;
      }
      return false;
    default:
      // Nested loops bind their own continue.
      return false;
  }
}

static bool block_ends_with_terminator_stmt(const CStmt* s) {
  if (!s) return false;
  if (s->kind == CSTMT_RETURN || s->kind == CSTMT_BREAK || s->kind == CSTMT_CONTINUE || s->kind == CSTMT_GOTO) {
    return true;
  }
  if (s->kind == CSTMT_BLOCK && s->stmt_count > 0u) {
    return block_ends_with_terminator_stmt(s->stmts[s->stmt_count - 1u]);
  }
  return false;
}

using detail::kNoVertex;
using detail::LoopInfo;
using detail::LOOP_WHILE;
using detail::LOOP_DO_WHILE;
using detail::LOOP_WHILE_INF;

static bool expr_has_side_effects(const CExpr* e, uint32_t depth = 0u) {
  if (!e) return false;
  if (depth >= 64u) return true;
  switch (e->kind) {
    case CEXPR_CALL:
    case CEXPR_ASSIGN:
    case CEXPR_DEREF:
    case CEXPR_INDEX:
    case CEXPR_FIELD:
      return true;
    case CEXPR_UNARY:
      if (e->op == CUN_PRE_INC || e->op == CUN_PRE_DEC ||
          e->op == CUN_POST_INC || e->op == CUN_POST_DEC) {
        return true;
      }
      return expr_has_side_effects(e->lhs, depth + 1u);
    default:
      break;
  }
  if (expr_has_side_effects(e->lhs, depth + 1u) ||
      expr_has_side_effects(e->rhs, depth + 1u) ||
      expr_has_side_effects(e->third, depth + 1u)) {
    return true;
  }
  if (e->args) {
    for (uint32_t i = 0u; i < e->arg_count; ++i) {
      if (expr_has_side_effects(e->args[i], depth + 1u)) return true;
    }
  }
  return false;
}

class CfgStructurer {
 public:
  CfgStructurer(CAstBuilder& builder, const StructurerCfg& cfg, const StructurerOptions& opts)
      : builder_(builder), arena_(builder.arena()), cfg_(cfg), opts_(opts) {}

  StructurerResult run() {
    StructurerResult res{};
    // #10024: a failed upstream AST allocation is not speculative work.
    // A caller with a sticky OOM must never get a successful fallback after
    // the structurer clears its own transactional allocation failures.
    // Regression: test_short_circuit_oom in test_ir_structure_equivalence_native.
    if (!arena_ || builder_.oom() || !cfg_.blocks || cfg_.block_count == 0u ||
        cfg_.entry_block >= cfg_.block_count ||
        cfg_.block_count > static_cast<uint32_t>(INT32_MAX)) {
      res.ok = false;
      res.degrade_reason = (!arena_ || builder_.oom()) ? STRUCT_DEGRADE_ARENA_OOM : STRUCT_DEGRADE_NONE;
      return res;
    }

    n_ = cfg_.block_count;
    const size_t fold_mark = arena_->used();
    if (!fold_short_circuit()) {
      // cfg_.blocks is published only after the entire fold succeeds.
      // All failed speculative allocations are therefore dead at this mark.
      // The original CFG is still intact; mandatory allocations below must
      // succeed independently (or report ARENA_OOM). Entry OOM was rejected.
      arena_->restore(fold_mark);
      builder_.clear_oom();
    }
    if (!build_graph()) {
      res.ok = false;
      res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
      return res;
    }

    if (!compute_dominators()) {
      res.ok = false;
      res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
      return res;
    }

    // Check reducibility: removing all dominator back-edges must yield a DAG.
    bool irreducible = false;
    if (!check_reducibility(irreducible)) {
      res.ok = false;
      res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
      return res;
    }

    const size_t loop_mark = arena_->used();
    const detail::DominanceGraph graph{n_, cfg_.entry_block, succ_off_, succ_dst_, pred_off_, pred_src_};
    if (!loop_forest_.build(*arena_, graph, rpo_order_, rpo_len_,
                            [&](uint32_t a, uint32_t b) { return dominates(a, b); },
                            [&](uint32_t b) { return is_cond_term(cfg_.blocks[b].term_op); })) {
      arena_->restore(loop_mark);
      loop_forest_ = {};
      return emit_goto_fallback(irreducible ? STRUCT_DEGRADE_IRREDUCIBLE_CFG : STRUCT_DEGRADE_ARENA_OOM);
    }

    if (irreducible) {
      return emit_goto_fallback(STRUCT_DEGRADE_IRREDUCIBLE_CFG, layout_depth_fits());
    }

    if (!compute_post_dominators()) {
      res.ok = false;
      res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
      return res;
    }
    classify_loops();

    // Compute a linear upper bound on emitted statements during region structuring
    // to stop exponential tail-duplication on diamond/early-exit CFGs before arena exhaustion.
    uint64_t total_input_stmts = 0u;
    for (uint32_t b = 0u; b < n_; ++b) {
      total_input_stmts += cfg_.blocks[b].stmt_count;
    }
    const uint64_t stmt_cap_raw = total_input_stmts * 8u + 4096u;
    max_emitted_stmts_ = (stmt_cap_raw > 65536u) ? 65536u : static_cast<uint32_t>(stmt_cap_raw);
    emitted_stmts_ = 0u;

    // PR #10016, test_shared_tail_expansion_budget: a 15-block graph
    // branching to i+1 or i+2 should fall back to explicit transfers.
    // Corpus 4485/4525 expanded only on wasm32, losing Recompile for 4525.
    // Shared tails can duplicate whole regions without copying any input
    // statements. Bound traversal as well as statement count: the same CFG
    // must not expand much further just because pointers are smaller on wasm32.
    // Allow eight visits per block plus slack for small graphs, loops and
    // switch dispatch. Preserve tighter limits supplied by the caller.
    const uint64_t step_cap = static_cast<uint64_t>(n_) * 8u + 512u;
    if (step_cap < opts_.max_work_steps) {
      opts_.max_work_steps = static_cast<uint32_t>(step_cap);
    }

    // Direct arena byte budget covering ALL newly created AST nodes (if/while/for/switch/
    // block/negate_cond) and Vec reallocations during region structuring.
    const uint64_t byte_cap_raw = static_cast<uint64_t>(n_) * 4096ULL;
    const size_t byte_cap_min = 512u * 1024u;
    const size_t byte_cap_max = 4u * 1024u * 1024u;
    max_region_bytes_ = (byte_cap_raw < byte_cap_min)
                            ? byte_cap_min
                            : ((byte_cap_raw > byte_cap_max) ? byte_cap_max
                                                             : static_cast<size_t>(byte_cap_raw));

    // Attempt region-based structuring with work-step, recursion-depth, and arena-byte budgets.
    // Reclaim any aborted AST allocations before falling back to linear goto emission.
    const size_t region_mark = arena_->used();
    if (!loop_forest_.loops.empty()) {
      emitted_loop_ = hex::arena_alloc_zeroed<uint8_t>(*arena_, loop_forest_.loops.size());
      if (!emitted_loop_) return emit_goto_fallback(STRUCT_DEGRADE_ARENA_OOM, layout_depth_fits());
    }
    region_mark_ = region_mark;
    hex::Vec<CStmt*> root_stmts(arena_);
    if (!structure_region(static_cast<int32_t>(cfg_.entry_block), -1, -1, -1, -1, 0u, root_stmts)) {
      if (abort_reason_ != STRUCT_DEGRADE_NONE) {
        arena_->restore(region_mark);
        builder_.clear_oom();
        return emit_goto_fallback(abort_reason_, layout_depth_fits());
      }
      if (builder_.oom()) {
        arena_->restore(region_mark);
        res.ok = false;
        res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
        return res;
      }
      arena_->restore(region_mark);
      builder_.clear_oom();
      return emit_goto_fallback(STRUCT_DEGRADE_WORK_BUDGET, layout_depth_fits());
    }

    if (!finish_cfg_exit(root_stmts)) {
      res.ok = false;
      res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
      return res;
    }
    CStmt* root = builder_.make_block(root_stmts.data(),
                                      static_cast<uint32_t>(root_stmts.size()),
                                      cfg_.blocks[cfg_.entry_block].addr,
                                      cfg_.entry_block);
    if (!root || builder_.oom()) {
      res.ok = false;
      res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
      return res;
    }

    res = stats_;
    res.root_block = root;
    res.ok = true;
    res.degraded_to_goto = false;
    res.degrade_reason = STRUCT_DEGRADE_NONE;
    res.work_steps_used = work_steps_;
    res.max_depth_reached = max_depth_;
    return res;
  }

 private:
  bool check_region_memory_budget() {
    if (max_region_bytes_ > 0u && arena_->used() >= region_mark_ &&
        (arena_->used() - region_mark_) > max_region_bytes_) {
      abort_reason_ = STRUCT_DEGRADE_WORK_BUDGET;
      return false;
    }
    return true;
  }

  bool charge_work() {
    if (work_steps_ >= opts_.max_work_steps) {
      abort_reason_ = STRUCT_DEGRADE_WORK_BUDGET;
      return false;
    }
    if (!check_region_memory_budget()) {
      return false;
    }
    ++work_steps_;
    return true;
  }

  bool is_valid_block(int32_t b) const {
    return b >= 0 && static_cast<uint32_t>(b) < n_;
  }

  CExpr* negate_branch(CExpr* cond, uint64_t pc, uint32_t block) {
    // REG-LINE-MAP-OPERANDS: the opposite comparison is still the CMP's.
    // Regression: test_linemap_has_operand_instructions.
    if (cond && cond->kind == CEXPR_COMPARE && cond->source_addr) pc = cond->source_addr;
    if (cond && cond->kind == CEXPR_COMPARE && cond->op != CCMP_EQ && cond->op != CCMP_NE &&
        ((cond->lhs && cond->lhs->type.kind == CTYPE_FLOAT && !cond->lhs->type.ptr_depth) ||
         (cond->rhs && cond->rhs->type.kind == CTYPE_FLOAT && !cond->rhs->type.ptr_depth))) {
      // Ordered FP comparisons are not complements on unordered inputs.
      return builder_.make_unary(CUN_LOG_NOT, cond, CType::bool_t(), pc, block);
    }
    return builder_.negate_cond(cond, pc, block);
  }

  bool fold_short_circuit() {
    // A statement-free, single-entry RHS can be selected by C short circuit
    // exactly when the machine CFG evaluates it. A PHI-copy block is never
    // fused because its assignments belong to the original edge.
    const size_t mark = arena_->used();
    uint32_t* unique_pred = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    uint8_t* pred_count = hex::arena_alloc_zeroed<uint8_t>(*arena_, n_);
    uint8_t* rewritten = hex::arena_alloc_zeroed<uint8_t>(*arena_, n_);
    if (!unique_pred || !pred_count || !rewritten) return false;
    const auto record_edge = [&](uint32_t src, int32_t dst) {
      if (!is_valid_block(dst)) return;
      if (!pred_count[dst]) {
        unique_pred[dst] = src;
        pred_count[dst] = 1u;
      } else if (unique_pred[dst] != src) {
        pred_count[dst] = 2u;
      }
    };
    for (uint32_t b = 0u; b < n_; ++b) {
      const StructurerBlock& blk = cfg_.blocks[b];
      if (blk.term_op == TERM_BR || is_cond_term(blk.term_op)) record_edge(b, blk.succ_true);
      if (is_cond_term(blk.term_op)) record_edge(b, blk.succ_false);
      if (blk.term_op == TERM_SWITCH) {
        if (blk.switch_target_count && !blk.switch_targets) return false;
        for (uint32_t i = 0u; i < blk.switch_target_count; ++i) {
          record_edge(b, blk.switch_targets[i].target_block);
        }
        record_edge(b, blk.switch_default);
      }
    }

    StructurerBlock* copy = nullptr;
    for (uint32_t b = 0u; b < n_; ++b) {
      const StructurerBlock& lhs = cfg_.blocks[b];
      if (rewritten[b] || (b == cfg_.entry_block && pred_count[b]) ||
          !is_cond_term(lhs.term_op) || !lhs.cond ||
          !is_valid_block(lhs.succ_true) || !is_valid_block(lhs.succ_false) ||
          lhs.succ_true == lhs.succ_false) continue;
      for (uint32_t arm = 0u; arm < 2u; ++arm) {
        const bool on_true = arm == 0u;
        const int32_t rhs_id = on_true ? lhs.succ_true : lhs.succ_false;
        const int32_t skip = on_true ? lhs.succ_false : lhs.succ_true;
        const uint32_t r = static_cast<uint32_t>(rhs_id);
        if (r == cfg_.entry_block || r == b || rewritten[r] || pred_count[r] != 1u ||
            unique_pred[r] != b) continue;
        const StructurerBlock& rhs = cfg_.blocks[r];
        if (!is_cond_term(rhs.term_op) || !rhs.cond || rhs.stmt_count ||
            !is_valid_block(rhs.succ_true) || !is_valid_block(rhs.succ_false) ||
            rhs.succ_true == rhs.succ_false) continue;
        const bool shared_true = rhs.succ_true == skip;
        const bool shared_false = rhs.succ_false == skip;
        if (!shared_true && !shared_false) continue;
        const int32_t other = shared_true ? rhs.succ_false : rhs.succ_true;
        if (static_cast<uint32_t>(other) == b || other == rhs_id) continue;
        if (!copy) {
          copy = arena_->alloc<StructurerBlock>(n_);
          if (!copy) return false;
          hex::mem_copy(copy, cfg_.blocks, static_cast<size_t>(n_) * sizeof(StructurerBlock));
        }
        const uint64_t rhs_pc = effective_term_addr(rhs);
        CExpr* tail = on_true == shared_false ? rhs.cond : negate_branch(rhs.cond, rhs_pc, rhs.id);
        if (!tail) return false;
        const CBinaryOp op = on_true ? CBIN_LOG_AND : CBIN_LOG_OR;
        copy[b].cond = builder_.make_binary(op, lhs.cond, tail, CType::bool_t(),
                                            effective_term_addr(lhs), lhs.id);
        if (!copy[b].cond) return false;
        copy[b].succ_true = on_true ? other : skip;
        copy[b].succ_false = on_true ? skip : other;
        copy[r].term_op = TERM_NONE;
        rewritten[b] = rewritten[r] = 1u;
        break;
      }
    }
    if (copy) cfg_.blocks = copy;
    else arena_->restore(mark);
    return true;
  }

  bool build_graph() {
    succ_off_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_ + 1u);
    pred_off_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_ + 1u);
    if (!succ_off_ || !pred_off_) return false;

    hex::Vec<uint32_t> tmp_succs(arena_);
    uint32_t* seen = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    if (!seen) return false;

    for (uint32_t b = 0u; b < n_; ++b) {
      succ_off_[b] = static_cast<uint32_t>(tmp_succs.size());
      const StructurerBlock& blk = cfg_.blocks[b];
      auto add_unique = [&](int32_t dst) -> bool {
        if (!is_valid_block(dst)) return true;
        const uint32_t u = static_cast<uint32_t>(dst);
        if (seen[u] == b + 1u) return true;
        seen[u] = b + 1u;
        if (!tmp_succs.push_back(u)) return false;
        ++pred_off_[u + 1u];
        return true;
      };

      if (blk.term_op == TERM_BR) {
        if (!add_unique(blk.succ_true)) return false;
      } else if (is_cond_term(blk.term_op)) {
        if (!add_unique(blk.succ_true)) return false;
        if (!add_unique(blk.succ_false)) return false;
      } else if (blk.term_op == TERM_SWITCH) {
        if (blk.switch_target_count > 0u && !blk.switch_targets) return false;
        for (uint32_t i = 0u; i < blk.switch_target_count; ++i) {
          if (!add_unique(blk.switch_targets[i].target_block)) return false;
        }
        if (!add_unique(blk.switch_default)) return false;
      }
    }
    succ_off_[n_] = static_cast<uint32_t>(tmp_succs.size());

    total_edges_ = static_cast<uint32_t>(tmp_succs.size());
    succ_dst_ = tmp_succs.data();
    if (total_edges_ > 0u) {
      pred_src_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, total_edges_);
      if (!pred_src_) return false;
    }
    for (uint32_t b = 0u; b < n_; ++b) {
      pred_off_[b + 1u] += pred_off_[b];
      seen[b] = pred_off_[b];
    }
    for (uint32_t b = 0u; b < n_; ++b) {
      for (uint32_t e = succ_off_[b]; e < succ_off_[b + 1u]; ++e) {
        pred_src_[seen[succ_dst_[e]]++] = b;
      }
    }
    // #10131, test_large_independent_loops: storing a count in LayoutBlock
    // cost 8 extra bytes per block with padding. The predecessor cursors are
    // dead now. Reuse their n_ slots, allocated before any layout rollback.
    jump_refs_ = seen;
    return true;
  }

  bool compute_dominators() {
    rpo_order_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    rpo_index_ = hex::arena_alloc_zeroed<int32_t>(*arena_, n_);
    dom_tin_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    dom_tout_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    if (!rpo_order_ || !rpo_index_ || !dom_tin_ || !dom_tout_) return false;

    const size_t mark = arena_->used();
    uint32_t* idom = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    const detail::DominanceGraph graph{n_, cfg_.entry_block, succ_off_, succ_dst_, pred_off_, pred_src_};
    if (!idom || !detail::immediate_dominators(*arena_, graph, idom, rpo_order_, &rpo_len_)) return false;
    for (uint32_t b = 0u; b < n_; ++b) rpo_index_[b] = -1;
    for (uint32_t i = 0u; i < rpo_len_; ++i) rpo_index_[rpo_order_[i]] = static_cast<int32_t>(i);

    // Index the dominator tree by Euler intervals for constant-time queries.
    uint32_t* d_off = hex::arena_alloc_zeroed<uint32_t>(*arena_, static_cast<size_t>(n_) + 1u);
    uint32_t* d_cur = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    uint32_t* d_dst = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    uint32_t* st_n = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    uint32_t* st_e = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    if (!dom_tin_ || !dom_tout_ || !d_off || !d_cur || !d_dst || !st_n || !st_e) return false;
    for (uint32_t ri = 1u; ri < rpo_len_; ++ri) {
      const uint32_t b = rpo_order_[ri];
      ++d_off[idom[b] + 1u];
    }
    for (uint32_t i = 0u; i < n_; ++i) {
      d_off[i + 1u] += d_off[i];
      d_cur[i] = d_off[i];
    }
    for (uint32_t ri = 1u; ri < rpo_len_; ++ri) {
      const uint32_t b = rpo_order_[ri];
      d_dst[d_cur[idom[b]]++] = b;
    }
    uint32_t timer = 1u;
    uint32_t sp = 0u;
    const uint32_t root = cfg_.entry_block;
    dom_tin_[root] = timer++;
    st_n[sp] = root;
    st_e[sp] = d_off[root];
    ++sp;
    while (sp > 0u) {
      const uint32_t u = st_n[sp - 1u];
      uint32_t& ei = st_e[sp - 1u];
      if (ei < d_off[u + 1u]) {
        const uint32_t v = d_dst[ei++];
        if (dom_tin_[v] == 0u) {
          dom_tin_[v] = timer++;
          st_n[sp] = v;
          st_e[sp] = d_off[v];
          ++sp;
        }
      } else {
        dom_tout_[u] = timer;
        --sp;
      }
    }
    arena_->restore(mark);
    return true;
  }

  bool dominates(uint32_t a, uint32_t b) const {
    if (a == b) return true;
    if (rpo_index_[a] < 0 || rpo_index_[b] < 0) return false;
    return dom_tin_[a] > 0u && dom_tin_[a] <= dom_tin_[b] && dom_tin_[b] < dom_tout_[a];
  }

  bool check_reducibility(bool& out_irreducible) {
    out_irreducible = false;
    // Kahn's topological sort on reachable subgraph excluding dominator back-edges.
    const size_t mark = arena_->used();
    uint32_t* indeg = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    uint32_t* queue = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    if (!indeg || !queue) return false;

    for (uint32_t ri = 0u; ri < rpo_len_; ++ri) {
      const uint32_t u = rpo_order_[ri];
      for (uint32_t e = succ_off_[u]; e < succ_off_[u + 1u]; ++e) {
        const uint32_t v = succ_dst_[e];
        if (rpo_index_[v] < 0) continue;
        if (dominates(v, u)) continue;  // Skip dominator back-edge.
        ++indeg[v];
      }
    }

    uint32_t qh = 0u;
    uint32_t qt = 0u;
    for (uint32_t ri = 0u; ri < rpo_len_; ++ri) {
      const uint32_t u = rpo_order_[ri];
      if (indeg[u] == 0u) queue[qt++] = u;
    }

    while (qh < qt) {
      const uint32_t u = queue[qh++];
      for (uint32_t e = succ_off_[u]; e < succ_off_[u + 1u]; ++e) {
        const uint32_t v = succ_dst_[e];
        if (rpo_index_[v] < 0) continue;
        if (dominates(v, u)) continue;
        if (--indeg[v] == 0u) queue[qt++] = v;
      }
    }

    out_irreducible = qt < rpo_len_;
    arena_->restore(mark);
    return true;
  }

  bool compute_post_dominators() {
    ipdom_ = hex::arena_alloc_zeroed<int32_t>(*arena_, n_);
    if (!ipdom_) return false;
    const size_t mark = arena_->used();
    uint32_t* pdom = hex::arena_alloc_zeroed<uint32_t>(*arena_, static_cast<size_t>(n_) + 1u);
    uint8_t* reaches_exit = hex::arena_alloc_zeroed<uint8_t>(*arena_, n_);
    uint32_t* exits = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    if (!pdom || !reaches_exit || !exits) return false;

    uint32_t exit_count = 0u;
    for (uint32_t b = 0u; b < n_; ++b) {
      if (succ_off_[b] == succ_off_[b + 1u]) {
        exits[exit_count++] = b;
        reaches_exit[b] = 1u;
      }
    }
    // Temporarily use pdom as a reverse-reachability queue. Give every
    // non-returning vertex a conservative edge to the synthetic exit, so a
    // branch into a sink cycle cannot make the returning arm a false join.
    for (uint32_t i = 0u; i < exit_count; ++i) pdom[i] = exits[i];
    uint32_t tail = exit_count;
    for (uint32_t head = 0u; head < tail; ++head) {
      const uint32_t b = pdom[head];
      for (uint32_t e = pred_off_[b]; e < pred_off_[b + 1u]; ++e) {
        const uint32_t pred = pred_src_[e];
        if (reaches_exit[pred]) continue;
        reaches_exit[pred] = 1u;
        pdom[tail++] = pred;
      }
    }
    for (uint32_t b = 0u; b < n_; ++b) {
      if (!reaches_exit[b]) exits[exit_count++] = b;
    }

    const detail::DominanceGraph graph{n_, n_, pred_off_, pred_src_, succ_off_, succ_dst_, exits, exit_count};
    if (!detail::immediate_dominators(*arena_, graph, pdom)) return false;
    for (uint32_t b = 0u; b < n_; ++b) {
      ipdom_[b] = pdom[b] < n_ ? static_cast<int32_t>(pdom[b]) : -1;
    }
    arena_->restore(mark);
    return true;
  }

  void classify_loops() {
    // Classify each loop and choose its preferred normal continuation.
    for (uint32_t i = 0u; i < loop_forest_.loops.size(); ++i) {
      LoopInfo& lp = loop_forest_.loops[i];
      const StructurerBlock& hdr = cfg_.blocks[lp.header];

      // 1. Check top-tested while loop: header is conditional, one edge exits loop, one enters body.
      if (is_cond_term(hdr.term_op) && is_valid_block(hdr.succ_true) && is_valid_block(hdr.succ_false)) {
        const bool t_in = loop_forest_.contains(i, static_cast<uint32_t>(hdr.succ_true));
        const bool f_in = loop_forest_.contains(i, static_cast<uint32_t>(hdr.succ_false));
        if (t_in != f_in && hdr.stmt_count == 0u) {
          lp.kind = LOOP_WHILE;
          if (t_in) {
            lp.body_entry = hdr.succ_true;
            lp.exit_block = hdr.succ_false;
            lp.invert_header_cond = false;
          } else {
            lp.body_entry = hdr.succ_false;
            lp.exit_block = hdr.succ_true;
            lp.invert_header_cond = true;
          }
          continue;
        }
      }

      // 2. Check bottom-tested do-while loop: primary latch is conditional, one edge back to header, one exits.
      // Only valid when no other block in the loop body branches directly back to header (otherwise
      // `continue;` in do-while would evaluate the latch condition instead of jumping to header).
      if (lp.latch_count == 1u) {
        const StructurerBlock& lat = cfg_.blocks[static_cast<uint32_t>(lp.primary_latch)];
        if (is_cond_term(lat.term_op) && is_valid_block(lat.succ_true) && is_valid_block(lat.succ_false)) {
          const bool t_hdr = static_cast<uint32_t>(lat.succ_true) == lp.header;
          const bool f_hdr = static_cast<uint32_t>(lat.succ_false) == lp.header;
          const bool t_out = !loop_forest_.contains(i, static_cast<uint32_t>(lat.succ_true));
          const bool f_out = !loop_forest_.contains(i, static_cast<uint32_t>(lat.succ_false));
          if (t_hdr && f_out) {
            lp.kind = LOOP_DO_WHILE;
            lp.exit_block = lat.succ_false;
            lp.invert_latch_cond = false;
            continue;
          }
          if (f_hdr && t_out) {
            lp.kind = LOOP_DO_WHILE;
            lp.exit_block = lat.succ_true;
            lp.invert_latch_cond = true;
            continue;
          }
        }
      }

      // 3. Fallback: while (1) loop with break/continue.
      lp.kind = LOOP_WHILE_INF;
      if (ipdom_[lp.header] >= 0 && !loop_forest_.contains(i, static_cast<uint32_t>(ipdom_[lp.header]))) {
        lp.exit_block = ipdom_[lp.header];
      }
    }
  }

  bool emit_block_stmts(const StructurerBlock& blk, hex::Vec<CStmt*>& out) {
    for (uint32_t i = 0u; i < blk.stmt_count; ++i) {
      if (blk.stmts && blk.stmts[i]) {
        if (emitted_stmts_ >= max_emitted_stmts_ || !check_region_memory_budget()) {
          abort_reason_ = STRUCT_DEGRADE_WORK_BUDGET;
          return false;
        }
        ++emitted_stmts_;
        if (!out.push_back(blk.stmts[i])) return false;
      }
    }
    return true;
  }

  // TERM_NONE is the end of the supplied machine-code region, not proof of
  // a return or trap. Reordering blocks must not invent a fallthrough into
  // another reachable block. A function-scope end label models that boundary
  // without manufacturing a return value or asserting that a call is noreturn.
  bool is_cfg_exit_jump(const CStmt* s) const {
    return s && s->kind == CSTMT_GOTO && s->text == "L_cfg_end";
  }

  void remove_cfg_exit_jump() {
    --cfg_exit_jumps_;
    --stats_.num_goto;
  }

  // Only prune a synthetic transfer when lexical fallthrough is already
  // the function exit. In particular never descend into a loop or switch:
  // reaching the end of such a body has a different continuation.
  // Source AST statements cannot contain this reserved synthetic label.
  void prune_cfg_exit_tail(CStmt* s, uint32_t depth = 0u) {
    if (!s || !cfg_exit_jumps_ || depth >= 256u) return;
    if (s->kind == CSTMT_BLOCK && s->stmts) {
      while (s->stmt_count && is_cfg_exit_jump(s->stmts[s->stmt_count - 1u])) {
        --s->stmt_count;
        remove_cfg_exit_jump();
      }
      if (s->stmt_count) prune_cfg_exit_tail(s->stmts[s->stmt_count - 1u], depth + 1u);
    } else if (s->kind == CSTMT_IF) {
      prune_cfg_exit_tail(s->body, depth + 1u);
      prune_cfg_exit_tail(s->else_body, depth + 1u);
    }
  }

  bool finish_cfg_exit(hex::Vec<CStmt*>& out) {
    if (!cfg_exit_jumps_) return true;
    while (!out.empty() && is_cfg_exit_jump(out.back())) {
      out.pop_back();
      remove_cfg_exit_jump();
    }
    if (!out.empty()) prune_cfg_exit_tail(out.back());
    if (!cfg_exit_jumps_) return true;
    CStmt* label = builder_.make_label("L_cfg_end");
    return label && out.push_back(label);
  }

  bool emit_block_return_if_needed(const StructurerBlock& blk, hex::Vec<CStmt*>& out) {
    if (blk.term_op == TERM_NONE) {
      CStmt* jump = builder_.make_goto("L_cfg_end", effective_term_addr(blk), blk.id);
      if (!jump || !out.push_back(jump)) return false;
      ++cfg_exit_jumps_;
      ++stats_.num_goto;
    } else if (blk.term_op == TERM_RET) {
      bool already_ret = false;
      if (blk.stmt_count > 0u && blk.stmts && blk.stmts[blk.stmt_count - 1u]) {
        already_ret = (blk.stmts[blk.stmt_count - 1u]->kind == CSTMT_RETURN);
      }
      if (!already_ret) {
        CStmt* r = builder_.make_return(blk.ret_expr, effective_term_addr(blk), blk.id);
        if (!r || !out.push_back(r)) return false;
      }
    } else if (blk.term_op == TERM_TRAP) {
      const CStmt* last = blk.stmt_count && blk.stmts ? blk.stmts[blk.stmt_count - 1u] : nullptr;
      if (last && last->kind == CSTMT_EXPR && last->expr && last->expr->kind == CEXPR_CALL &&
          // REG-DISPLAY-UNDECODED-WORD: the marker is declared noreturn. A
          // __builtin_trap() after it would claim a BRK that is not there.
          (last->expr->text == "__builtin_trap" || last->expr->text == "__hex_undecoded")) return true;
      const uint64_t pc = effective_term_addr(blk);
      // A nonempty block is not proof of a noreturn callee. A real trap
      // must remain observable after preceding side effects; unreachable
      // would instead introduce undefined behavior on that path. For a
      // genuinely noreturn call this conservative trap is never executed.
      CExpr* end = builder_.make_call("__builtin_trap",
                                      nullptr, 0u, CType::void_t(), pc, blk.id);
      CStmt* stmt = builder_.make_expr_stmt(end, pc, blk.id);
      if (!end || !stmt || !out.push_back(stmt)) return false;
    }
    return true;
  }

  bool try_lift_for_loop(const LoopInfo& lp,
                         CExpr* cond_expr,
                         hex::Vec<CStmt*>& body_stmts,
                         hex::Vec<CStmt*>& parent_out,
                         CStmt*& out_for_stmt) {
    out_for_stmt = nullptr;
    if (!opts_.enable_for_recovery) return true;
    if (parent_out.empty() || body_stmts.empty() || !cond_expr) return true;

    // 1. Preceding statement must be `iv = init_val;`
    CStmt* init_stmt = parent_out.back();
    if (!init_stmt || init_stmt->kind != CSTMT_ASSIGN ||
        static_cast<CAssignOp>(init_stmt->assign_op) != CASSIGN_EQ ||
        !init_stmt->expr || init_stmt->expr->kind != CEXPR_VAR) {
      return true;
    }
    const hex::StringView iv_name = init_stmt->expr->text;
    if (iv_name.empty()) return true;

    // 2. Loop condition must reference `iv`.
    if (!expr_mentions_var(cond_expr, iv_name)) return true;

    // 3. Last statement of loop body must update `iv`.
    CStmt* last_stmt = body_stmts.back();
    if (!last_stmt) return true;
    CExpr* step_expr = nullptr;
    if (last_stmt->kind == CSTMT_ASSIGN && last_stmt->expr &&
        last_stmt->expr->kind == CEXPR_VAR && last_stmt->expr->text == iv_name) {
      step_expr = builder_.make_assign_expr(static_cast<CAssignOp>(last_stmt->assign_op),
                                            last_stmt->expr,
                                            last_stmt->rhs,
                                            last_stmt->source_addr,
                                            last_stmt->source_block);
    } else if (last_stmt->kind == CSTMT_EXPR && last_stmt->expr &&
               last_stmt->expr->kind == CEXPR_UNARY && last_stmt->expr->lhs &&
               last_stmt->expr->lhs->kind == CEXPR_VAR && last_stmt->expr->lhs->text == iv_name) {
      const CUnaryOp uop = static_cast<CUnaryOp>(last_stmt->expr->op);
      if (uop == CUN_PRE_INC || uop == CUN_POST_INC || uop == CUN_PRE_DEC || uop == CUN_POST_DEC) {
        step_expr = last_stmt->expr;
      }
    }
    if (!step_expr) return true;

    // 4. Verify no `continue` inside remaining body statements would change semantics.
    for (size_t i = 0u; i + 1u < body_stmts.size(); ++i) {
      if (stmt_has_continue(body_stmts[i])) return true;
    }

    // Lift init & step into CSTMT_FOR.
    parent_out.pop_back();
    body_stmts.pop_back();
    const StructurerBlock& hdr = cfg_.blocks[lp.header];
    CStmt* body_blk = builder_.make_block(body_stmts.data(),
                                          static_cast<uint32_t>(body_stmts.size()),
                                          lp.body_entry >= 0 ? cfg_.blocks[lp.body_entry].addr : hdr.addr,
                                          lp.body_entry >= 0 ? static_cast<uint32_t>(lp.body_entry) : lp.header);
    if (!body_blk) return false;
    out_for_stmt = builder_.make_for(init_stmt, cond_expr, step_expr, body_blk,
                                     effective_term_addr(hdr), lp.header);
    if (!out_for_stmt) return false;
    ++stats_.num_for;
    return true;
  }

  // REG-DISPLAY-LATCH (test_ir_structure_equivalence_native). For
  // while (1) { work(); if (done()) break; }, test done() exactly once
  // after work(). A continue would start evaluating done() on a path
  // that skipped it, and a preceding label could lose its statement.
  const CStmt* trailing_break(const CStmt* body) const {
    if (!opts_.compact_display || body->stmt_count < 2u || !stats_.num_if || !stats_.num_break)
      return nullptr;
    const CStmt* tail = body->stmts[body->stmt_count - 1u];
    if (tail->kind != CSTMT_IF || !tail->cond || tail->else_body || !tail->comment.empty() ||
        !tail->body || tail->body->kind != CSTMT_BLOCK || tail->body->stmt_count != 1u ||
        !tail->body->stmts[0] || tail->body->stmts[0]->kind != CSTMT_BREAK ||
        !tail->body->stmts[0]->comment.empty() ||
        body->stmts[body->stmt_count - 2u]->kind == CSTMT_LABEL) return nullptr;
    return tail;
  }

  CStmt* make_post_test(CStmt* body, CExpr* cond, uint64_t pc, uint32_t block) {
    if (!body || !cond) return nullptr;
    // REG-DOUBLE-LATCH (test_display_double_latch): do { work();
    // if (stop()) break; } while (more()); must skip more() on stop().
    // Only absorb the immediately preceding bare break. A PHI copy on
    // either edge interrupts that shape. A straight-line prefix excludes
    // other exits, labels and continues that would bypass the first test.
    if (const CStmt* tail = trailing_break(body)) {
      bool straight = true;
      for (uint32_t i = 0u; i + 1u < body->stmt_count; ++i) {
        const CStmtKind kind = body->stmts[i]->kind;
        if (kind != CSTMT_EXPR && kind != CSTMT_ASSIGN) {
          straight = false;
          break;
        }
      }
      if (straight) {
        CExpr* first = negate_branch(tail->cond, tail->source_addr, tail->source_block);
        if (!first) return nullptr;
        cond = builder_.make_binary(CBIN_LOG_AND, first, cond, CType::bool_t(),
                                    tail->source_addr, tail->source_block);
        if (!cond) return nullptr;
        --body->stmt_count;
        --stats_.num_if;
        --stats_.num_break;
      }
    }
    ++stats_.num_do_while;
    return builder_.make_do_while(body, cond, pc, block);
  }

  CStmt* make_display_loop(CExpr* cond, CStmt* body, uint64_t pc, uint32_t block) {
    if (!cond || !body) return nullptr;
    if (cond->kind == CEXPR_CONST_INT && cond->int_val == 1u) {
      const CStmt* tail = trailing_break(body);
      if (tail && !stmt_has_continue(body)) {
        CExpr* repeat = negate_branch(tail->cond, tail->source_addr, tail->source_block);
        if (!repeat) return nullptr;
        --body->stmt_count;
        --stats_.num_if;
        --stats_.num_break;
        return make_post_test(body, repeat, tail->source_addr, tail->source_block);
      }
    }
    ++stats_.num_while;
    return builder_.make_while(cond, body, pc, block);
  }

  bool structure_loop(const LoopInfo& lp,
                      int32_t stop_block,
                      uint32_t depth,
                      hex::Vec<CStmt*>& out) {
    if (!charge_work()) return false;
    if (depth >= opts_.max_recursion_depth) {
      abort_reason_ = STRUCT_DEGRADE_RECURSION_DEPTH;
      return false;
    }
    if (depth > max_depth_) max_depth_ = depth;

    const StructurerBlock& hdr = cfg_.blocks[lp.header];

    if (lp.kind == LOOP_WHILE) {
      CExpr* cond = lp.invert_header_cond
                        ? negate_branch(hdr.cond, effective_term_addr(hdr), lp.header)
                        : hdr.cond;
      if (!cond) {
        cond = builder_.make_const_int(1ULL, CType::i(32u), true, false, effective_term_addr(hdr), lp.header);
      }

      hex::Vec<CStmt*> body_stmts(arena_);
      if (!structure_region(lp.body_entry,
                            static_cast<int32_t>(lp.header),
                            static_cast<int32_t>(lp.header),
                            lp.exit_block,
                            static_cast<int32_t>(lp.header),
                            depth + 1u,
                            body_stmts)) {
        return false;
      }

      CStmt* for_stmt = nullptr;
      if (!try_lift_for_loop(lp, cond, body_stmts, out, for_stmt)) return false;
      if (for_stmt) {
        return out.push_back(for_stmt);
      }

      CStmt* body_blk = builder_.make_block(body_stmts.data(),
                                            static_cast<uint32_t>(body_stmts.size()),
                                            lp.body_entry >= 0 ? cfg_.blocks[lp.body_entry].addr : hdr.addr,
                                            lp.body_entry >= 0 ? static_cast<uint32_t>(lp.body_entry) : lp.header);
      CStmt* w = builder_.make_while(cond, body_blk, effective_term_addr(hdr), lp.header);
      if (!w || !out.push_back(w)) return false;
      ++stats_.num_while;
      return true;
    }

    if (lp.kind == LOOP_DO_WHILE) {
      const StructurerBlock& lat = cfg_.blocks[static_cast<uint32_t>(lp.primary_latch)];
      CExpr* cond = lp.invert_latch_cond
                        ? negate_branch(lat.cond, effective_term_addr(lat), lat.id)
                        : lat.cond;
      if (!cond) {
        cond = builder_.make_const_int(1ULL, CType::i(32u), true, false, effective_term_addr(lat), lat.id);
      }

      hex::Vec<CStmt*> body_stmts(arena_);
      // Structure from header through latch (stopping at latch so we emit latch stmts cleanly without re-branching).
      if (static_cast<int32_t>(lp.header) == lp.primary_latch) {
        if (!emit_block_stmts(hdr, body_stmts)) return false;
      } else {
        if (!structure_region(static_cast<int32_t>(lp.header),
                              lp.primary_latch,
                              static_cast<int32_t>(lp.header),
                              lp.exit_block,
                              static_cast<int32_t>(lp.header),
                              depth + 1u,
                              body_stmts)) {
          return false;
        }
        if (!emit_block_stmts(lat, body_stmts)) return false;
      }

      CStmt* body_blk = builder_.make_block(body_stmts.data(),
                                            static_cast<uint32_t>(body_stmts.size()),
                                            hdr.addr,
                                            lp.header);
      CStmt* dw = make_post_test(body_blk, cond, effective_term_addr(lat), lat.id);
      if (!dw || !out.push_back(dw)) return false;
      return true;
    }

    // LOOP_WHILE_INF: while (1) { ... }
    CExpr* one = builder_.make_const_int(1ULL, CType::i(32u), true, false, hdr.addr, lp.header);
    hex::Vec<CStmt*> body_stmts(arena_);
    const int32_t body_stop = (lp.exit_block >= 0) ? lp.exit_block : stop_block;
    if (!structure_region(static_cast<int32_t>(lp.header),
                          body_stop,
                          static_cast<int32_t>(lp.header),
                          lp.exit_block,
                          static_cast<int32_t>(lp.header),
                          depth + 1u,
                          body_stmts, nullptr, opts_.compact_display)) {
      return false;
    }
    CStmt* body_blk = builder_.make_block(body_stmts.data(),
                                          static_cast<uint32_t>(body_stmts.size()),
                                          hdr.addr,
                                          lp.header);
    CStmt* w = make_display_loop(one, body_blk, hdr.addr, lp.header);
    if (!w || !out.push_back(w)) return false;
    return true;
  }

  struct SwitchGroup {
    int32_t target;
    uint32_t count;
    int64_t* values;
  };

  bool group_switch(const StructurerBlock& blk, hex::Vec<SwitchGroup>& groups) {
    if (!blk.switch_target_count) return true;
    if (!blk.switch_targets) return false;
    if (!switch_group_by_target_) {
      switch_group_by_target_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, static_cast<size_t>(n_) + 1u);
      if (!switch_group_by_target_) return false;
    }
    const auto index = [&](int32_t target) { return is_valid_block(target) ? static_cast<uint32_t>(target) : n_; };
    for (uint32_t i = 0u; i < blk.switch_target_count; ++i) {
      const int32_t target = blk.switch_targets[i].target_block;
      uint32_t& slot = switch_group_by_target_[index(target)];
      if (!slot) {
        if (!groups.push_back({target, 0u, nullptr})) return false;
        slot = static_cast<uint32_t>(groups.size());
      }
      ++groups[slot - 1u].count;
    }

    int64_t* values = builder_.alloc_zero<int64_t>(blk.switch_target_count);
    if (!values) return false;
    for (SwitchGroup& group : groups) {
      group.values = values;
      values += group.count;
      group.count = 0u;
    }
    for (uint32_t i = 0u; i < blk.switch_target_count; ++i) {
      const auto& target = blk.switch_targets[i];
      SwitchGroup& group = groups[switch_group_by_target_[index(target.target_block)] - 1u];
      group.values[group.count++] = target.value;
    }
    for (const SwitchGroup& group : groups) switch_group_by_target_[index(group.target)] = 0u;
    return true;
  }

  // #9993 test_r2_f5_switch_in_loop_multisource_bfs_no_degrade:
  // 256 cases can share a 128-block empty branch chain. Cache only a
  // fully traversed path to this switch's break, with its source location.
  // Keep #10016 test_shared_tail_expansion_budget's work limit unchanged.
  struct EmptyBreakPath {
    int32_t start = -1;
    int32_t last = -1;
  };

  bool structure_switch(const StructurerBlock& blk,
                        int32_t merge_block,
                        int32_t loop_header,
                        int32_t loop_exit,
                        uint32_t depth,
                        hex::Vec<CStmt*>& out) {
    if (!charge_work()) return false;
    if (depth >= opts_.max_recursion_depth) {
      abort_reason_ = STRUCT_DEGRADE_RECURSION_DEPTH;
      return false;
    }
    if (depth > max_depth_) max_depth_ = depth;

    hex::Vec<SwitchGroup> groups(arena_);
    if (!group_switch(blk, groups)) return false;
    const bool has_default = is_valid_block(blk.switch_default) && blk.switch_default != merge_block;
    // Inside an enclosing loop, a switch case that exits directly to outer loop_exit
    // (when loop_exit != merge_block) cannot use C `break;` (which only breaks the switch)
    // and would otherwise duplicate loop_exit inside and outside the loop.
    // Use a single O(V + E) multi-source BFS seeded with all case targets + default
    // (strictly equivalent to per-case reachability without O(C*(V+E)) work blowup).
    if (loop_exit >= 0 && loop_exit != merge_block) {
      if (!sw_bfs_vis_) sw_bfs_vis_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
      if (!sw_bfs_q_) sw_bfs_q_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
      if (!sw_bfs_vis_ || !sw_bfs_q_ || sw_bfs_stamp_ == UINT32_MAX) {
        abort_reason_ = STRUCT_DEGRADE_ARENA_OOM;
        return false;
      }
      const uint32_t stamp = ++sw_bfs_stamp_;
      uint32_t qh = 0u;
      uint32_t qt = 0u;
      auto seed_target = [&](int32_t start) -> bool {
        if (!is_valid_block(start) || start == merge_block || start == loop_header) return true;
        if (start == loop_exit) {
          abort_reason_ = STRUCT_DEGRADE_IRREDUCIBLE_CFG;
          return false;
        }
        const uint32_t su = static_cast<uint32_t>(start);
        if (sw_bfs_vis_[su] != stamp) {
          sw_bfs_vis_[su] = stamp;
          sw_bfs_q_[qt++] = su;
        }
        return true;
      };
      for (const SwitchGroup& group : groups) {
        if (!seed_target(group.target)) return false;
      }
      if (has_default && !seed_target(blk.switch_default)) return false;
      while (qh < qt) {
        if (!charge_work()) return false;
        const uint32_t u = sw_bfs_q_[qh++];
        for (uint32_t e = succ_off_[u]; e < succ_off_[u + 1u]; ++e) {
          if (!charge_work()) return false;
          const uint32_t v = succ_dst_[e];
          const int32_t vi = static_cast<int32_t>(v);
          if (vi == loop_exit) {
            abort_reason_ = STRUCT_DEGRADE_IRREDUCIBLE_CFG;
            return false;
          }
          if (vi == merge_block || vi == loop_header) continue;
          if (sw_bfs_vis_[v] != stamp) {
            sw_bfs_vis_[v] = stamp;
            sw_bfs_q_[qt++] = v;
          }
        }
      }
    }

    hex::Vec<CSwitchCase> cases(arena_);
    EmptyBreakPath empty_path;

    for (const SwitchGroup& group : groups) {
      const int32_t target = group.target;
      hex::Vec<CStmt*> case_stmts(arena_);
      if (is_valid_block(target) && target != merge_block) {
        if (!structure_region(target, merge_block, loop_header, merge_block, -1, depth + 1u, case_stmts, &empty_path)) {
          return false;
        }
      }
      if (case_stmts.empty() || !block_ends_with_terminator_stmt(case_stmts.back())) {
        const uint64_t baddr = is_valid_block(target) ? cfg_.blocks[target].addr : effective_term_addr(blk);
        const uint32_t bblk = is_valid_block(target) ? static_cast<uint32_t>(target) : blk.id;
        CStmt* brk = builder_.make_break(baddr, bblk);
        if (!brk || !case_stmts.push_back(brk)) return false;
        ++stats_.num_break;
      }

      CSwitchCase sc{};
      sc.values = group.values;
      sc.value_count = group.count;
      sc.is_default = 0u;
      sc.source_addr = is_valid_block(target) ? cfg_.blocks[target].addr : effective_term_addr(blk);
      sc.source_block = is_valid_block(target) ? static_cast<uint32_t>(target) : blk.id;
      sc.body = builder_.make_block(case_stmts.data(), static_cast<uint32_t>(case_stmts.size()),
                                    sc.source_addr, sc.source_block);
      if (!sc.body || !cases.push_back(sc)) return false;
    }

    if (has_default) {
      hex::Vec<CStmt*> def_stmts(arena_);
      if (!structure_region(blk.switch_default, merge_block, loop_header, merge_block, -1, depth + 1u, def_stmts)) {
        return false;
      }
      if (def_stmts.empty() || !block_ends_with_terminator_stmt(def_stmts.back())) {
        const uint64_t daddr = cfg_.blocks[blk.switch_default].addr;
        CStmt* brk = builder_.make_break(daddr, static_cast<uint32_t>(blk.switch_default));
        if (!brk || !def_stmts.push_back(brk)) return false;
        ++stats_.num_break;
      }
      CSwitchCase sc{};
      sc.is_default = 1u;
      sc.source_addr = cfg_.blocks[blk.switch_default].addr;
      sc.source_block = static_cast<uint32_t>(blk.switch_default);
      sc.body = builder_.make_block(def_stmts.data(), static_cast<uint32_t>(def_stmts.size()),
                                    sc.source_addr, sc.source_block);
      if (!sc.body || !cases.push_back(sc)) return false;
    }

    CStmt* sw = builder_.make_switch(blk.cond, cases.data(), static_cast<uint32_t>(cases.size()),
                                     effective_term_addr(blk), blk.id);
    if (!sw || !out.push_back(sw)) return false;
    ++stats_.num_switch;
    return true;
  }

  bool switch_targets_reach_loop_header(const StructurerBlock& blk, int32_t header) {
    const uint32_t lid = loop_forest_.header_loop[header];
    if (lid == kNoVertex) return false;
    const LoopInfo& lp = loop_forest_.loops[lid];
    // In a do-while, C continue targets the latch, not the machine header.
    if (lp.kind != LOOP_WHILE_INF) return false;

    auto reaches_header = [&](int32_t target) {
      for (uint32_t steps = 0u; steps < n_; ++steps) {
        if (!charge_work() || !is_valid_block(target)) return false;
        if (target == header) return true;
        const StructurerBlock& next = cfg_.blocks[static_cast<uint32_t>(target)];
        if (!loop_forest_.contains(lid, static_cast<uint32_t>(target)) || loop_forest_.header_loop[target] != kNoVertex ||
            next.term_op != TERM_BR) return false;
        target = next.succ_true;
      }
      return false;
    };

    if (!reaches_header(blk.switch_default)) return false;
    for (uint32_t i = 0u; i < blk.switch_target_count; ++i) {
      if (!reaches_header(blk.switch_targets[i].target_block)) return false;
    }
    return true;
  }

  bool structure_region(int32_t cur,
                        int32_t stop_block,
                        int32_t loop_header,
                        int32_t loop_exit,
                        int32_t skip_loop_header,
                        uint32_t depth,
                        hex::Vec<CStmt*>& out,
                        EmptyBreakPath* empty_path = nullptr,
                        bool ends_at_header = false) {
    int32_t empty_start = -1;
    if (depth >= opts_.max_recursion_depth) {
      abort_reason_ = STRUCT_DEGRADE_RECURSION_DEPTH;
      return false;
    }
    if (depth > max_depth_) max_depth_ = depth;

    const uint32_t active = loop_header >= 0 ? loop_forest_.header_loop[loop_header] : kNoVertex;
    uint32_t step_guard = 0u;
    while (is_valid_block(cur) && cur != stop_block) {
      if (!charge_work()) return false;
      if (++step_guard > n_ * 4u + 16u) {
        abort_reason_ = STRUCT_DEGRADE_WORK_BUDGET;
        return false;
      }

      if (active != kNoVertex) {
        const LoopInfo& scope = loop_forest_.loops[active];
        if ((cur == scope.exit_block && cur != loop_exit) ||
            (scope.kind == LOOP_DO_WHILE && cur == scope.primary_latch && cur != skip_loop_header)) {
          // A switch or nested branch reached a boundary it cannot express
          // with its current stop target. Keep that machine edge explicit.
          abort_reason_ = STRUCT_DEGRADE_REGION_BOUNDARY;
          return false;
        }
        if (cur == loop_header && cur != skip_loop_header) {
          if (scope.kind == LOOP_DO_WHILE) {
            abort_reason_ = STRUCT_DEGRADE_REGION_BOUNDARY;
            return false;
          }
          CStmt* cont = builder_.make_continue(cfg_.blocks[cur].addr, cfg_.blocks[cur].id);
          if (!cont || !out.push_back(cont)) return false;
          ++stats_.num_continue;
          return true;
        }
      }

      // Check if cur is a loop header (and not the header we are currently expanding).
      const uint32_t lid = loop_forest_.header_loop[cur];
      if (lid != kNoVertex && cur != skip_loop_header) {
        if (active != kNoVertex && loop_forest_.contains(lid, static_cast<uint32_t>(loop_header))) {
          // An edge out of this loop reaches an enclosing header. In C
          // continue would bind to the wrong loop.
          abort_reason_ = STRUCT_DEGRADE_REGION_BOUNDARY;
          return false;
        }
        // A shared tail can contain a natural loop and be visited through
        // several branches. Keep one lexical instance of that loop instead
        // of recursively copying the region into each incoming path.
        if (emitted_loop_[lid]) {
          abort_reason_ = STRUCT_DEGRADE_REGION_BOUNDARY;
          return false;
        }
        empty_start = -1;
        emitted_loop_[lid] = 1u;
        const LoopInfo& lp = loop_forest_.loops[lid];
        if (!structure_loop(lp, stop_block, depth + 1u, out)) return false;
        cur = lp.exit_block;
        if (loop_exit >= 0 && cur == loop_exit) {
          const StructurerBlock& header = cfg_.blocks[lp.header];
          CStmt* brk = builder_.make_break(effective_term_addr(header), header.id);
          if (!brk || !out.push_back(brk)) return false;
          ++stats_.num_break;
          return true;
        }
        skip_loop_header = -1;
        continue;
      }
      skip_loop_header = -1;

      const StructurerBlock& blk = cfg_.blocks[static_cast<uint32_t>(cur)];
      if (!emit_block_stmts(blk, out)) return false;

      if (blk.term_op == TERM_RET || blk.term_op == TERM_TAILCALL || blk.term_op == TERM_TRAP || blk.term_op == TERM_NONE) {
        if (!emit_block_return_if_needed(blk, out)) return false;
        return true;
      }

      if (blk.term_op != TERM_BR || blk.stmt_count) empty_start = -1;
      if (blk.term_op == TERM_BR) {
        const int32_t nxt = blk.succ_true;
        if (empty_path && empty_path->start >= 0 && cur == empty_path->start) {
          const auto& last = cfg_.blocks[empty_path->last];
          CStmt* brk = builder_.make_break(effective_term_addr(last), last.id);
          if (!brk || !out.push_back(brk)) return false;
          ++stats_.num_break;
          return true;
        }
        if (loop_exit >= 0 && nxt == loop_exit) {
          if (empty_path && empty_start >= 0) *empty_path = {empty_start, cur};
          CStmt* brk = builder_.make_break(effective_term_addr(blk), blk.id);
          if (!brk || !out.push_back(brk)) return false;
          ++stats_.num_break;
          return true;
        }
        if (nxt == stop_block) return true;
        if (loop_header >= 0 && nxt == loop_header) {
          // REG-SELECT-SHIFT: the final PHI copies of count_bits already
          // fall through to the while test. A nested arm may skip following
          // statements, so it must retain its continue (roundtrip test).
          if (ends_at_header) return true;
          CStmt* cont = builder_.make_continue(effective_term_addr(blk), blk.id);
          if (!cont || !out.push_back(cont)) return false;
          ++stats_.num_continue;
          return true;
        }
        if (empty_path && empty_start < 0) empty_start = nxt;
        cur = nxt;
        continue;
      }

      if (blk.term_op == TERM_SWITCH && opts_.enable_switch_recovery) {
        int32_t merge = ipdom_[cur];
        if (merge < 0) merge = stop_block;
        if (!structure_switch(blk, merge, loop_header, loop_exit, depth + 1u, out)) return false;
        if (loop_exit >= 0 && merge == loop_exit) {
          // A case break leaves only the switch. Exit the enclosing scope as
          // well, even when the region stops at a loop header, not its exit.
          CStmt* brk = builder_.make_break(effective_term_addr(blk), blk.id);
          if (!brk || !out.push_back(brk)) return false;
          ++stats_.num_break;
          return true;
        }
        if (is_valid_block(loop_header) && ipdom_[cur] == loop_header && merge != stop_block) {
          if (switch_targets_reach_loop_header(blk, loop_header)) {
            // After the case-local breaks, re-enter the active loop without
            // recursively structuring its header again.
            CStmt* cont = builder_.make_continue(effective_term_addr(blk), blk.id);
            if (!cont || !out.push_back(cont)) return false;
            ++stats_.num_continue;
            return true;
          }
          if (abort_reason_ != STRUCT_DEGRADE_NONE) return false;
        }
        cur = merge;
        continue;
      }

      if (is_cond_term(blk.term_op)) {
        const int32_t t = blk.succ_true;
        const int32_t f = blk.succ_false;

        // Special-case loop break / continue branches:
        // e.g. `if (cond) break;` or `if (cond) continue;`
        if (loop_exit >= 0 && t == loop_exit && f != loop_exit) {
          CStmt* brk = builder_.make_break(effective_term_addr(blk), blk.id);
          CStmt* bblk = builder_.make_block(&brk, 1u, effective_term_addr(blk), blk.id);
          CStmt* ifs = builder_.make_if(blk.cond, bblk, nullptr, effective_term_addr(blk), blk.id);
          if (!ifs || !out.push_back(ifs)) return false;
          ++stats_.num_break;
          ++stats_.num_if;
          cur = f;
          continue;
        }
        if (loop_exit >= 0 && f == loop_exit && t != loop_exit) {
          CExpr* ncond = negate_branch(blk.cond, effective_term_addr(blk), blk.id);
          CStmt* brk = builder_.make_break(effective_term_addr(blk), blk.id);
          CStmt* bblk = builder_.make_block(&brk, 1u, effective_term_addr(blk), blk.id);
          CStmt* ifs = builder_.make_if(ncond, bblk, nullptr, effective_term_addr(blk), blk.id);
          if (!ifs || !out.push_back(ifs)) return false;
          ++stats_.num_break;
          ++stats_.num_if;
          cur = t;
          continue;
        }
        if (loop_header >= 0 && t == loop_header && f != loop_header) {
          CStmt* cont = builder_.make_continue(effective_term_addr(blk), blk.id);
          CStmt* cblk = builder_.make_block(&cont, 1u, effective_term_addr(blk), blk.id);
          CStmt* ifs = builder_.make_if(blk.cond, cblk, nullptr, effective_term_addr(blk), blk.id);
          if (!ifs || !out.push_back(ifs)) return false;
          ++stats_.num_continue;
          ++stats_.num_if;
          cur = f;
          continue;
        }
        if (loop_header >= 0 && f == loop_header && t != loop_header) {
          CExpr* ncond = negate_branch(blk.cond, effective_term_addr(blk), blk.id);
          CStmt* cont = builder_.make_continue(effective_term_addr(blk), blk.id);
          CStmt* cblk = builder_.make_block(&cont, 1u, effective_term_addr(blk), blk.id);
          CStmt* ifs = builder_.make_if(ncond, cblk, nullptr, effective_term_addr(blk), blk.id);
          if (!ifs || !out.push_back(ifs)) return false;
          ++stats_.num_continue;
          ++stats_.num_if;
          cur = t;
          continue;
        }

        // General if / if-else with merge = ipdom[cur] (or stop_block).
        int32_t merge = ipdom_[cur];
        if (merge < 0) merge = stop_block;
        // If merge is outside current stop_block (e.g. loop exit), clamp to stop_block
        // only if the stop follows cur, not when it is a dominating loop header.
        if (stop_block >= 0 && merge != stop_block && t != merge && f != merge &&
            is_valid_block(merge) && is_valid_block(stop_block) &&
            rpo_index_[stop_block] > rpo_index_[cur] &&
            rpo_index_[merge] > rpo_index_[stop_block]) {
          merge = stop_block;
        }

        if (t == merge && f != merge) {
          // Single-branch inverted if: if (!cond) { f... }
          hex::Vec<CStmt*> then_stmts(arena_);
          if (!structure_region(f, merge, loop_header, loop_exit, -1, depth + 1u, then_stmts)) {
            return false;
          }
          if (then_stmts.empty()) {
            if (expr_has_side_effects(blk.cond)) {
              CStmt* es = builder_.make_expr_stmt(blk.cond, effective_term_addr(blk), blk.id);
              if (!es || !out.push_back(es)) return false;
            }
          } else {
            CExpr* ncond = negate_branch(blk.cond, effective_term_addr(blk), blk.id);
            CStmt* then_blk = builder_.make_block(then_stmts.data(), static_cast<uint32_t>(then_stmts.size()),
                                                  is_valid_block(f) ? cfg_.blocks[f].addr : effective_term_addr(blk),
                                                  is_valid_block(f) ? static_cast<uint32_t>(f) : blk.id);
            CStmt* ifs = builder_.make_if(ncond, then_blk, nullptr, effective_term_addr(blk), blk.id);
            if (!ifs || !out.push_back(ifs)) return false;
            ++stats_.num_if;
          }
          if (loop_exit >= 0 && merge == loop_exit && merge == stop_block) {
            CStmt* brk = builder_.make_break(effective_term_addr(blk), blk.id);
            if (!brk || !out.push_back(brk)) return false;
            ++stats_.num_break;
            return true;
          }
          cur = merge;
          continue;
        }

        if (f == merge && t != merge) {
          // Single-branch if: if (cond) { t... }
          hex::Vec<CStmt*> then_stmts(arena_);
          if (!structure_region(t, merge, loop_header, loop_exit, -1, depth + 1u, then_stmts)) {
            return false;
          }
          if (then_stmts.empty()) {
            if (expr_has_side_effects(blk.cond)) {
              CStmt* es = builder_.make_expr_stmt(blk.cond, effective_term_addr(blk), blk.id);
              if (!es || !out.push_back(es)) return false;
            }
          } else {
            CStmt* then_blk = builder_.make_block(then_stmts.data(), static_cast<uint32_t>(then_stmts.size()),
                                                  is_valid_block(t) ? cfg_.blocks[t].addr : effective_term_addr(blk),
                                                  is_valid_block(t) ? static_cast<uint32_t>(t) : blk.id);
            CStmt* ifs = builder_.make_if(blk.cond, then_blk, nullptr, effective_term_addr(blk), blk.id);
            if (!ifs || !out.push_back(ifs)) return false;
            ++stats_.num_if;
          }
          if (loop_exit >= 0 && merge == loop_exit && merge == stop_block) {
            CStmt* brk = builder_.make_break(effective_term_addr(blk), blk.id);
            if (!brk || !out.push_back(brk)) return false;
            ++stats_.num_break;
            return true;
          }
          cur = merge;
          continue;
        }

        // Two-branch if-else: if (cond) { t... } else { f... }
        hex::Vec<CStmt*> then_stmts(arena_);
        hex::Vec<CStmt*> else_stmts(arena_);
        if (is_valid_block(t) && t != merge) {
          if (!structure_region(t, merge, loop_header, loop_exit, -1, depth + 1u, then_stmts)) {
            return false;
          }
        }
        if (is_valid_block(f) && f != merge) {
          if (!structure_region(f, merge, loop_header, loop_exit, -1, depth + 1u, else_stmts)) {
            return false;
          }
        }
        if (then_stmts.empty() && else_stmts.empty()) {
          if (expr_has_side_effects(blk.cond)) {
            CStmt* es = builder_.make_expr_stmt(blk.cond, effective_term_addr(blk), blk.id);
            if (!es || !out.push_back(es)) return false;
          }
        } else if (then_stmts.empty()) {
          CExpr* ncond = negate_branch(blk.cond, effective_term_addr(blk), blk.id);
          CStmt* then_blk = builder_.make_block(else_stmts.data(), static_cast<uint32_t>(else_stmts.size()),
                                                is_valid_block(f) ? cfg_.blocks[f].addr : effective_term_addr(blk),
                                                is_valid_block(f) ? static_cast<uint32_t>(f) : blk.id);
          CStmt* ifs = builder_.make_if(ncond, then_blk, nullptr, effective_term_addr(blk), blk.id);
          if (!ifs || !out.push_back(ifs)) return false;
          ++stats_.num_if;
        } else if (opts_.compact_display && !else_stmts.empty() && then_stmts.size() == 1u &&
                   then_stmts.back()->kind == CSTMT_RETURN) {
          // #10119: count_bits(0) returns immediately. Keep the original
          // polarity when only the else arm returns: in test_guarded_object_fields
          // (v19 != v15) must still guard the unresolved failure call.
          CStmt* ret = then_stmts.back();
          CStmt* arm = builder_.make_block(&ret, 1u, ret->source_addr, ret->source_block);
          if (!arm) return false;
          CStmt* branch = builder_.make_if(blk.cond, arm, nullptr, effective_term_addr(blk), blk.id);
          if (!branch || !out.push_back(branch)) return false;
          ++stats_.num_if;
          for (CStmt* stmt : else_stmts) if (!out.push_back(stmt)) return false;
        } else {
          CStmt* then_blk = builder_.make_block(then_stmts.data(), static_cast<uint32_t>(then_stmts.size()),
                                                is_valid_block(t) ? cfg_.blocks[t].addr : effective_term_addr(blk),
                                                is_valid_block(t) ? static_cast<uint32_t>(t) : blk.id);
          CStmt* else_blk = else_stmts.empty()
                                ? nullptr
                                : builder_.make_block(else_stmts.data(), static_cast<uint32_t>(else_stmts.size()),
                                                      is_valid_block(f) ? cfg_.blocks[f].addr : effective_term_addr(blk),
                                                      is_valid_block(f) ? static_cast<uint32_t>(f) : blk.id);
          CStmt* ifs = builder_.make_if(blk.cond, then_blk, else_blk, effective_term_addr(blk), blk.id);
          if (!ifs || !out.push_back(ifs)) return false;
          ++stats_.num_if;
        }
        // In a top-tested loop, both arms may already transfer control
        // (e.g. a switch ending in break versus a continue). There is no
        // fallthrough to print a second copy of the loop exit here.
        if (loop_exit >= 0 && merge == loop_exit && stop_block == loop_header &&
            !then_stmts.empty() && !else_stmts.empty() &&
            block_ends_with_terminator_stmt(then_stmts.back()) &&
            block_ends_with_terminator_stmt(else_stmts.back())) {
          return true;
        }
        if (loop_exit >= 0 && merge == loop_exit && merge == stop_block) {
          CStmt* brk = builder_.make_break(effective_term_addr(blk), blk.id);
          if (!brk || !out.push_back(brk)) return false;
          ++stats_.num_break;
          return true;
        }
        cur = merge;
        continue;
      }

      // REG-SWITCH-DISABLED (test_switch_case_default): a disabled
      // switch transform reaches layout even with plenty of work left.
      abort_reason_ = STRUCT_DEGRADE_UNHANDLED_TERMINATOR;
      return false;
    }

    return true;
  }

  bool layout_depth_fits() const {
    return loop_forest_.max_depth < opts_.max_recursion_depth;
  }

  enum class Transfer : uint8_t { Fallthrough, Break, Continue, Goto };

  enum class GuardArm : uint8_t { None, Absorbed, KeepTransfer };

  struct LayoutBlock {
    uint32_t next;
    uint32_t owner;
    uint32_t guard_first;
    uint32_t guard_second;
    GuardArm arm;
    bool while_test;
    bool guard_chain;
  };

  struct LayoutScope {
    uint32_t first;
    uint32_t last;
  };

  uint32_t layout_target(int32_t block) const {
    return is_valid_block(block) ? static_cast<uint32_t>(block) : kNoVertex;
  }

  uint32_t layout_next(const LayoutBlock* layout, uint32_t block) const {
    const uint32_t next = layout[block].next;
    const uint32_t owner = layout[block].owner;
    return next == kNoVertex && owner != kNoVertex ? loop_forest_.loops[owner].header : next;
  }

  bool layout_guard_arm(const LayoutBlock* layout, uint32_t source, uint32_t arm, uint32_t join) const {
    if (arm == kNoVertex || pred_off_[arm + 1u] - pred_off_[arm] != 1u ||
        pred_src_[pred_off_[arm]] != source ||
        (layout[arm].owner != kNoVertex && loop_forest_.header_loop[arm] != kNoVertex)) return false;
    const StructurerBlock& blk = cfg_.blocks[arm];
    return (blk.term_op == TERM_BR && layout_target(blk.succ_true) == join) ||
           blk.term_op == TERM_RET || blk.term_op == TERM_TAILCALL || blk.term_op == TERM_TRAP;
  }

  void plan_layout_guards(LayoutBlock* layout) const {
    // A guard arm can move inside its conditional only if no other CFG
    // edge enters it. A transfer that does not reach the next sibling
    // must be emitted inside the arm, including its destination label reference.
    for (uint32_t i = 0u; i < rpo_len_; ++i) {
      const uint32_t block = rpo_order_[i];
      const StructurerBlock& blk = cfg_.blocks[block];
      LayoutBlock& plan = layout[block];
      if (!is_cond_term(blk.term_op) || !blk.cond || plan.arm != GuardArm::None ||
          (plan.owner != kNoVertex && loop_forest_.header_loop[block] != kNoVertex)) continue;
      const uint32_t first = plan.next;
      const uint32_t t = layout_target(blk.succ_true);
      const uint32_t f = layout_target(blk.succ_false);
      if (first == kNoVertex || t == f || (first != t && first != f)) continue;
      const uint32_t other = first == t ? f : t;
      if (other == kNoVertex) continue;

      const uint32_t second = layout[first].next;
      if (other == layout_next(layout, first) && layout_guard_arm(layout, block, first, other)) {
        plan.guard_first = first;
        plan.next = second;
        layout[first].arm = GuardArm::Absorbed;
      } else if (other == second && layout_guard_arm(layout, block, second, layout_next(layout, second)) &&
                 layout_guard_arm(layout, block, first, layout_next(layout, second))) {
        plan.guard_first = first;
        plan.guard_second = second;
        plan.next = layout[second].next;
        layout[first].arm = layout[second].arm = GuardArm::Absorbed;
      } else if (opts_.compact_display && other == second &&
                 pred_off_[first + 1u] - pred_off_[first] == 1u &&
                 pred_src_[pred_off_[first]] == block &&
                 (layout[first].owner == kNoVertex || loop_forest_.header_loop[first] == kNoVertex) &&
                 (cfg_.blocks[first].term_op == TERM_BR || is_cond_term(cfg_.blocks[first].term_op))) {
        // REG-DISPLAY-GUARD: 0 -> {1,2}, 1 -> {2,3}. Guard 1 but keep
        // its jump to 3. If 1 has another entry its label must remain
        // reachable outside the guard (test_ir_structure_equivalence_native).
        plan.guard_first = first;
        plan.next = other;
        layout[first].arm = GuardArm::KeepTransfer;
      } else if (opts_.compact_display) {
        // REG-GUARD-CHAIN (test_ir_structure_equivalence_native): in
        // 0 -> {1,3}, 1 -> 2 -> 3, guard both statements and fall through
        // to 3. An external edge into 2 would invalidate that layout.
        uint32_t prev = block;
        uint32_t cur = first;
        while (cur != other && cur != kNoVertex && cfg_.blocks[cur].term_op == TERM_BR &&
               layout_guard_arm(layout, prev, cur, layout[cur].next)) {
          prev = cur;
          cur = layout[cur].next;
        }
        if (cur != other) continue;
        plan.guard_first = first;
        plan.guard_chain = true;
        plan.next = other;
        for (cur = first; cur != other; cur = layout[cur].next) layout[cur].arm = GuardArm::Absorbed;
      }
    }
  }

  bool emit_layout_guard(const LayoutBlock* layout, const LayoutScope* scopes, const LayoutBlock& plan,
                         const StructurerBlock& blk, hex::Vec<CStmt*>& out) {
    const uint64_t pc = effective_term_addr(blk);
    const auto arm_body = [&](uint32_t block) -> CStmt* {
      if (block == kNoVertex) return nullptr;
      const StructurerBlock& arm = cfg_.blocks[block];
      hex::Vec<CStmt*> stmts(arena_);
      if (layout[block].arm == GuardArm::KeepTransfer) {
        if (!emit_layout_block(block, layout, scopes, stmts)) return nullptr;
      } else if (plan.guard_chain) {
        for (uint32_t i = block; i != plan.next; i = layout[i].next) {
          if (!emit_block_stmts(cfg_.blocks[i], stmts)) return nullptr;
        }
      } else if (!emit_block_stmts(arm, stmts) || !emit_block_return_if_needed(arm, stmts)) {
        return nullptr;
      }
      return builder_.make_block(stmts.data(), static_cast<uint32_t>(stmts.size()), arm.addr, arm.id);
    };
    CStmt* first = arm_body(plan.guard_first);
    CStmt* second = arm_body(plan.guard_second);
    if (!first || (plan.guard_second != kNoVertex && !second)) return false;
    uint32_t first_block = plan.guard_first;
    if (!first->stmt_count) {
      if (!second || !second->stmt_count) {
        if (!expr_has_side_effects(blk.cond)) return true;
        CStmt* stmt = builder_.make_expr_stmt(blk.cond, pc, blk.id);
        return stmt && out.push_back(stmt);
      }
      first = second;
      first_block = plan.guard_second;
      second = nullptr;
    }
    if (second && !second->stmt_count) second = nullptr;
    CExpr* cond = layout_target(blk.succ_true) == first_block
                     ? blk.cond : negate_branch(blk.cond, pc, blk.id);
    CStmt* stmt = builder_.make_if(cond, first, second, pc, blk.id);
    ++stats_.num_if;
    return stmt && out.push_back(stmt);
  }

  Transfer layout_transfer(const LayoutBlock* layout, const LayoutScope* scopes,
                           uint32_t block, int32_t dst, bool in_switch) const {
    if (!is_valid_block(dst)) return Transfer::Fallthrough;
    const uint32_t target = static_cast<uint32_t>(dst);
    const uint32_t owner = layout[block].owner;
    if (owner == kNoVertex) {
      return target == layout[block].next ? Transfer::Fallthrough : Transfer::Goto;
    }
    const uint32_t header = loop_forest_.loops[owner].header;
    const uint32_t next = block == header ? scopes[owner].first : layout[block].next;
    if (target == (next == kNoVertex ? header : next)) return Transfer::Fallthrough;
    if (target == header) return Transfer::Continue;
    if (!in_switch && target == layout[header].next) return Transfer::Break;
    return Transfer::Goto;
  }

  CStmt* emit_layout_transfer(Transfer transfer, int32_t target, const StructurerBlock& blk) {
    const uint64_t pc = effective_term_addr(blk);
    switch (transfer) {
      case Transfer::Fallthrough: return nullptr;
      case Transfer::Break:
        ++stats_.num_break;
        return builder_.make_break(pc, blk.id);
      case Transfer::Continue:
        ++stats_.num_continue;
        return builder_.make_continue(pc, blk.id);
      case Transfer::Goto:
        ++stats_.num_goto;
        return builder_.make_goto(make_label_name(builder_, cfg_.blocks[target].id), pc, blk.id);
    }
    return nullptr;
  }

  bool emit_layout_block(uint32_t block, const LayoutBlock* layout, const LayoutScope* scopes,
                         hex::Vec<CStmt*>& out) {
    const StructurerBlock& blk = cfg_.blocks[block];
    const uint64_t pc = effective_term_addr(blk);
    if (!emit_block_stmts(blk, out)) return false;
    if (layout[block].guard_first != kNoVertex) return emit_layout_guard(layout, scopes, layout[block], blk, out);
    const auto edge = [&](int32_t dst, bool in_switch = false) {
      return emit_layout_transfer(layout_transfer(layout, scopes, block, dst, in_switch), dst, blk);
    };
    if (blk.term_op == TERM_BR) {
      CStmt* jump = edge(blk.succ_true);
      return !jump || out.push_back(jump);
    }
    if (is_cond_term(blk.term_op)) {
      if (blk.succ_true == blk.succ_false) {
        if (expr_has_side_effects(blk.cond)) {
          CStmt* eval = builder_.make_expr_stmt(blk.cond, pc, blk.id);
          if (!eval || !out.push_back(eval)) return false;
        }
        CStmt* jump = edge(blk.succ_true);
        return !jump || out.push_back(jump);
      }
      CStmt* t = edge(blk.succ_true);
      CStmt* f = edge(blk.succ_false);
      if (!t && !f) {
        if (!expr_has_side_effects(blk.cond)) return true;
        CStmt* eval = builder_.make_expr_stmt(blk.cond, pc, blk.id);
        return eval && out.push_back(eval);
      }
      CExpr* cond = t ? blk.cond : negate_branch(blk.cond, pc, blk.id);
      CStmt* primary = t ? t : f;
      CStmt* then_body = builder_.make_block(&primary, 1u, pc, blk.id);
      CStmt* else_body = t && f ? builder_.make_block(&f, 1u, pc, blk.id) : nullptr;
      CStmt* branch = builder_.make_if(cond, then_body, else_body, pc, blk.id);
      ++stats_.num_if;
      return branch && out.push_back(branch);
    }
    if (blk.term_op == TERM_SWITCH) {
      hex::Vec<SwitchGroup> groups(arena_);
      if (!group_switch(blk, groups)) return false;
      hex::Vec<CSwitchCase> cases(arena_);
      const auto append_case = [&](int32_t target, int64_t* values, uint32_t value_count) {
        if (!is_valid_block(target)) return true;
        CStmt* jump = edge(target, true);
        if (!jump) jump = emit_layout_transfer(Transfer::Break, -1, blk);
        CSwitchCase c{};
        c.is_default = values == nullptr;
        c.values = values;
        c.value_count = value_count;
        c.source_addr = pc;
        c.source_block = blk.id;
        c.body = builder_.make_block(&jump, 1u, pc, blk.id);
        return jump && c.body && cases.push_back(c);
      };
      for (const SwitchGroup& group : groups) {
        if (!append_case(group.target, group.values, group.count)) return false;
      }
      if (!append_case(blk.switch_default, nullptr, 0u)) return false;
      CStmt* branch = builder_.make_switch(blk.cond, cases.data(), static_cast<uint32_t>(cases.size()), pc, blk.id);
      ++stats_.num_switch;
      return branch && out.push_back(branch);
    }
    return emit_block_return_if_needed(blk, out);
  }

  // REG-FORWARD-JOIN (test_display_forward_joins): keep short skips local.
  // Never indent a label under an if: a second entry could bypass the test.
  // Count the whole subtree so repeated folds cannot produce a staircase of
  // deeply nested tests or repeatedly scan a large function.
  static bool short_arm(const CStmt* stmt, uint32_t depth, uint32_t& budget) {
    if (!stmt || !budget) return false;
    --budget;
    switch (stmt->kind) {
      case CSTMT_LABEL:
      case CSTMT_SWITCH:
      case CSTMT_FOR:
        return false;
      case CSTMT_BLOCK:
        for (uint32_t i = 0; i < stmt->stmt_count; ++i) {
          if (!short_arm(stmt->stmts[i], depth, budget)) return false;
        }
        return true;
      case CSTMT_IF:
      case CSTMT_WHILE:
      case CSTMT_DO_WHILE:
        return depth && short_arm(stmt->body, depth - 1u, budget) &&
               (!stmt->else_body || short_arm(stmt->else_body, depth - 1u, budget));
      default:
        return true;
    }
  }

  bool close_forward_join(hex::Vec<CStmt*>& out, hex::StringView label, uint32_t& refs,
                          uint32_t loop_depth) {
    // Allow at most three nested control statements here, and at most
    // four including surrounding loops. Prefer a jump to a deep staircase.
    if (loop_depth >= 3u) return true;
    const uint32_t span_depth = loop_depth == 2u ? 1u : 2u;
    uint32_t budget = 24u;
    for (size_t i = out.size(); i && refs; ) {
      CStmt* branch = out[--i];
      if (!short_arm(branch, span_depth, budget)) break;
      if (branch->kind != CSTMT_IF || branch->else_body || !branch->cond ||
          branch->body->kind != CSTMT_BLOCK || !branch->body->stmt_count) continue;
      CStmt* body = branch->body;
      const CStmt* tail = body->stmts[body->stmt_count - 1u];
      if (tail->kind != CSTMT_GOTO || tail->text != label || i + 1u == out.size()) continue;

      // if (c) { A; goto join; } B; join:  ->  if (c) { A; } else { B; }
      // With no A, invert the guard instead. The original condition still
      // runs once, before either arm, and neither arm is cloned.
      const auto count = static_cast<uint32_t>(out.size() - i - 1u);
      CStmt* first = out[i + 1u];
      CStmt* span = builder_.make_block(out.data() + i + 1u, count, first->source_addr, first->source_block);
      if (!span) return false;
      if (body->stmt_count == 1u) {
        branch->cond = negate_branch(branch->cond, branch->source_addr, branch->source_block);
        if (!branch->cond) return false;
        branch->body = span;
      } else {
        --body->stmt_count;
        branch->else_body = span;
      }
      while (out.size() > i + 1u) out.pop_back();
      --refs;
      --stats_.num_goto;
      // Check the new nesting before another branch can wrap this one.
      if (!short_arm(branch, span_depth, budget)) break;
    }
    return true;
  }

  bool emit_layout_scope(uint32_t scope, uint32_t depth, const LayoutBlock* layout,
                         const LayoutScope* scopes, hex::Vec<CStmt*>& out) {
    if (depth > max_depth_) max_depth_ = depth;
    for (uint32_t block = scopes[scope].first; block != kNoVertex; block = layout[block].next) {
      const StructurerBlock& blk = cfg_.blocks[block];
      if (jump_refs_[block]) {
        const auto name = make_label_name(builder_, blk.id);
        uint32_t refs = jump_refs_[block];
        if (fold_forward_joins_ && !close_forward_join(out, name, refs, depth)) return false;
        if (refs) {
          CStmt* label = builder_.make_label(name, blk.addr, blk.id);
          if (!label || !out.push_back(label)) return false;
        }
      }
      const uint32_t owner = layout[block].owner;
      const bool loop_header = owner != kNoVertex && loop_forest_.loops[owner].header == block;
      if (!loop_header) {
        if (!emit_layout_block(block, layout, scopes, out)) return false;
        continue;
      }

      CExpr* cond = nullptr;
      hex::Vec<CStmt*> body(arena_);
      const uint64_t pc = effective_term_addr(blk);
      if (layout[block].while_test) {
        cond = layout_target(blk.succ_true) == layout[block].next
                   ? negate_branch(blk.cond, pc, blk.id) : blk.cond;
      } else {
        cond = builder_.make_const_int(1ULL, CType::i(32u), true, false, pc, blk.id);
        if (!emit_layout_block(block, layout, scopes, body)) return false;
      }
      if (!emit_layout_scope(owner, depth + 1u, layout, scopes, body)) return false;
      CStmt* body_block = builder_.make_block(body.data(), static_cast<uint32_t>(body.size()), blk.addr, blk.id);
      CStmt* loop = make_display_loop(cond, body_block, pc, blk.id);
      if (!loop || !out.push_back(loop)) return false;
    }
    return true;
  }

  // Give each block one lexical home, using the single-entry natural-loop
  // forest as scopes. All other edges retain direct transfers. In particular,
  // a residual cycle with multiple entries never receives a synthetic header.
  StructurerResult emit_goto_fallback(StructurerDegradeReason reason, bool keep_loops = false) {
    emitted_stmts_ = 0u;
    max_emitted_stmts_ = UINT32_MAX;
    max_region_bytes_ = 0u;
    stats_ = {};
    cfg_exit_jumps_ = 0u;
    // Region rollback may have invalidated the temporary index.
    switch_group_by_target_ = nullptr;
    sw_bfs_vis_ = nullptr;
    sw_bfs_q_ = nullptr;
    sw_bfs_stamp_ = 0u;
    StructurerResult failure{};
    failure.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;

    const uint32_t loop_count = static_cast<uint32_t>(loop_forest_.loops.size());
    const uint32_t root_scope = keep_loops ? loop_count : 0u;
    LayoutBlock* layout = hex::arena_alloc_zeroed<LayoutBlock>(*arena_, n_);
    LayoutScope* scopes = hex::arena_alloc_zeroed<LayoutScope>(*arena_, root_scope + 1u);
    if (!layout || !scopes) return failure;
    for (uint32_t i = 0u; i <= root_scope; ++i) scopes[i] = {kNoVertex, kNoVertex};
    for (uint32_t i = 0u; i < rpo_len_; ++i) {
      const uint32_t block = rpo_order_[i];
      const uint32_t owner = keep_loops ? loop_forest_.owner[block] : kNoVertex;
      uint32_t scope = root_scope;
      if (owner != kNoVertex) {
        scope = owner;
        if (loop_forest_.loops[owner].header == block) scope = loop_forest_.loops[owner].parent;
        if (scope == kNoVertex) scope = root_scope;
      }
      jump_refs_[block] = 0u;
      layout[block].owner = owner;
      layout[block].next = kNoVertex;
      layout[block].guard_first = kNoVertex;
      layout[block].guard_second = kNoVertex;
      LayoutScope& list = scopes[scope];
      if (list.last == kNoVertex) list.first = block;
      else layout[list.last].next = block;
      list.last = block;
    }

    plan_layout_guards(layout);
    fold_forward_joins_ = opts_.compact_display;
    for (uint32_t i = 0u; i < rpo_len_; ++i) {
      const uint32_t block = rpo_order_[i];
      const StructurerBlock& blk = cfg_.blocks[block];
      // The reference counts cover only generated CFG transfers. A caller
      // supplying its own control statements also owns their AST nodes.
      for (uint32_t j = 0; fold_forward_joins_ && blk.stmts && j < blk.stmt_count; ++j) {
        const CStmt* s = blk.stmts[j];
        if (s && s->kind != CSTMT_ASSIGN && s->kind != CSTMT_EXPR &&
            s->kind != CSTMT_RETURN && s->kind != CSTMT_COMMENT) fold_forward_joins_ = false;
      }
      // REG-GUARD-JOIN-REF: emit_layout_guard replaces the parent's
      // transfers. Its KeepTransfer arm still emits its own jumps, counted
      // separately here so folding another jump cannot erase their label.
      if (layout[block].arm == GuardArm::Absorbed || layout[block].guard_first != kNoVertex) continue;
      const uint32_t owner = layout[block].owner;
      if (owner != kNoVertex && loop_forest_.loops[owner].header == block &&
          is_cond_term(blk.term_op) && blk.cond && !blk.stmt_count && layout[block].next != kNoVertex) {
        const uint32_t body = scopes[owner].first == kNoVertex ? block : scopes[owner].first;
        const uint32_t t = layout_target(blk.succ_true);
        const uint32_t f = layout_target(blk.succ_false);
        layout[block].while_test = (t == body && f == layout[block].next) ||
                                   (f == body && t == layout[block].next);
        if (layout[block].while_test) continue;
      }
      const bool in_switch = blk.term_op == TERM_SWITCH;
      for (uint32_t e = succ_off_[block]; e < succ_off_[block + 1u]; ++e) {
        const uint32_t target = succ_dst_[e];
        if (layout_transfer(layout, scopes, block, static_cast<int32_t>(target), in_switch) == Transfer::Goto) {
          ++jump_refs_[target];
        }
      }
    }

    hex::Vec<CStmt*> out(arena_);
    if (!emit_layout_scope(root_scope, 0u, layout, scopes, out) || !finish_cfg_exit(out)) return failure;
    const StructurerBlock& entry = cfg_.blocks[cfg_.entry_block];
    stats_.root_block = builder_.make_block(out.data(), static_cast<uint32_t>(out.size()), entry.addr, entry.id);
    if (!stats_.root_block || builder_.oom()) return failure;
    stats_.ok = true;
    stats_.degraded_to_goto = true;
    stats_.degrade_reason = reason;
    stats_.work_steps_used = work_steps_;
    stats_.max_depth_reached = max_depth_;
    return stats_;
  }

  uint32_t* jump_refs_ = nullptr;
  bool fold_forward_joins_ = false;
  CAstBuilder& builder_;
  hex::Arena* arena_ = nullptr;
  StructurerCfg cfg_;
  StructurerOptions opts_{};

  uint32_t n_ = 0u;
  uint32_t total_edges_ = 0u;
  uint32_t* succ_off_ = nullptr;
  uint32_t* succ_dst_ = nullptr;
  uint32_t* pred_off_ = nullptr;
  uint32_t* pred_src_ = nullptr;

  uint32_t* rpo_order_ = nullptr;
  int32_t* rpo_index_ = nullptr;
  uint32_t rpo_len_ = 0u;

  uint32_t* dom_tin_ = nullptr;
  uint32_t* dom_tout_ = nullptr;
  int32_t* ipdom_ = nullptr;

  detail::LoopForest loop_forest_{};
  uint32_t* switch_group_by_target_ = nullptr;
  uint32_t* sw_bfs_vis_ = nullptr;
  uint32_t* sw_bfs_q_ = nullptr;
  uint32_t sw_bfs_stamp_ = 0u;
  uint8_t* emitted_loop_ = nullptr;

  uint32_t work_steps_ = 0u;
  uint32_t emitted_stmts_ = 0u;
  uint32_t cfg_exit_jumps_ = 0u;
  uint32_t max_emitted_stmts_ = 65536u;
  size_t region_mark_ = 0u;
  size_t max_region_bytes_ = 0u;
  uint32_t max_depth_ = 0u;
  StructurerDegradeReason abort_reason_ = STRUCT_DEGRADE_NONE;
  StructurerResult stats_{};
};

}  // namespace

StructurerResult structure_cfg(CAstBuilder& builder,
                               const StructurerCfg& cfg,
                               const StructurerOptions& opts) {
  CfgStructurer s(builder, cfg, opts);
  return s.run();
}

}  // namespace hex::decompiler::ir
