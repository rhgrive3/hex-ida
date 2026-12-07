#include "decompiler/ir/ir_structurer.hpp"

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
  if (!s || depth > 32u) return false;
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

struct BitVec {
  uint64_t* words = nullptr;
  uint32_t nwords = 0u;

  bool init(hex::Arena* arena, uint32_t nbits) {
    nwords = (nbits + 63u) >> 6u;
    if (nwords == 0u) nwords = 1u;
    words = hex::arena_alloc_zeroed<uint64_t>(*arena, nwords);
    if (!words) {
      nwords = 0u;
      return false;
    }
    return true;
  }

  void set(uint32_t idx) {
    const uint32_t w = idx >> 6u;
    if (w < nwords) words[w] |= (1ULL << (idx & 63u));
  }

  bool has(uint32_t idx) const {
    const uint32_t w = idx >> 6u;
    return w < nwords && ((words[w] >> (idx & 63u)) & 1ULL) != 0ULL;
  }
};

enum LoopKind : uint8_t {
  LOOP_NONE = 0,
  LOOP_WHILE,
  LOOP_DO_WHILE,
  LOOP_WHILE_INF,
};

struct LoopInfo {
  uint32_t header = kNoVal;
  int32_t primary_latch = -1;
  uint32_t latch_count = 0u;
  int32_t exit_block = -1;
  int32_t body_entry = -1;
  bool invert_header_cond = false;
  bool invert_latch_cond = false;
  LoopKind kind = LOOP_NONE;
  BitVec body{};
};

static bool expr_has_side_effects(const CExpr* e, uint32_t depth = 0u) {
  if (!e) return false;
  if (depth >= 64u) return true;
  switch (e->kind) {
    case CEXPR_CALL:
    case CEXPR_ASSIGN:
    case CEXPR_DEREF:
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
    if (!arena_ || !cfg_.blocks || cfg_.block_count == 0u || cfg_.entry_block >= cfg_.block_count) {
      res.ok = false;
      res.degrade_reason = !arena_ ? STRUCT_DEGRADE_ARENA_OOM : STRUCT_DEGRADE_NONE;
      return res;
    }

    n_ = cfg_.block_count;
    if (!build_graph()) {
      res.ok = false;
      res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
      return res;
    }

    if (!compute_rpo()) {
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

    if (irreducible) {
      return emit_goto_fallback(STRUCT_DEGRADE_IRREDUCIBLE_CFG);
    }

    if (!compute_post_dominators()) {
      res.ok = false;
      res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
      return res;
    }

    if (!detect_natural_loops()) {
      res.ok = false;
      res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
      return res;
    }

    // Compute a linear upper bound on emitted statements during region structuring
    // to stop exponential tail-duplication on diamond/early-exit CFGs before arena exhaustion.
    uint64_t total_input_stmts = 0u;
    for (uint32_t b = 0u; b < n_; ++b) {
      total_input_stmts += cfg_.blocks[b].stmt_count;
    }
    const uint64_t stmt_cap_raw = total_input_stmts * 8u + 4096u;
    max_emitted_stmts_ = (stmt_cap_raw > 65536u) ? 65536u : static_cast<uint32_t>(stmt_cap_raw);
    emitted_stmts_ = 0u;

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
    region_mark_ = region_mark;
    hex::Vec<CStmt*> root_stmts(arena_);
    if (!structure_region(static_cast<int32_t>(cfg_.entry_block), -1, -1, -1, -1, 0u, root_stmts)) {
      if (abort_reason_ != STRUCT_DEGRADE_NONE) {
        arena_->restore(region_mark);
        builder_.clear_oom();
        return emit_goto_fallback(abort_reason_);
      }
      if (builder_.oom()) {
        arena_->restore(region_mark);
        res.ok = false;
        res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
        return res;
      }
      arena_->restore(region_mark);
      builder_.clear_oom();
      return emit_goto_fallback(STRUCT_DEGRADE_WORK_BUDGET);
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

  bool build_graph() {
    succ_off_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_ + 1u);
    pred_off_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_ + 1u);
    if (!succ_off_ || !pred_off_) return false;

    hex::Vec<uint32_t> tmp_succs(arena_);
    uint32_t* pred_cnt = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    if (!pred_cnt) return false;

    for (uint32_t b = 0u; b < n_; ++b) {
      succ_off_[b] = static_cast<uint32_t>(tmp_succs.size());
      const StructurerBlock& blk = cfg_.blocks[b];
      auto add_unique = [&](int32_t dst) -> bool {
        if (!is_valid_block(dst)) return true;
        const uint32_t u = static_cast<uint32_t>(dst);
        for (uint32_t k = succ_off_[b]; k < tmp_succs.size(); ++k) {
          if (tmp_succs[k] == u) return true;
        }
        if (!tmp_succs.push_back(u)) return false;
        ++pred_cnt[u];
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
    if (total_edges_ > 0u) {
      succ_dst_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, total_edges_);
      pred_src_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, total_edges_);
      if (!succ_dst_ || !pred_src_) return false;
      hex::mem_copy(succ_dst_, tmp_succs.data(), total_edges_ * sizeof(uint32_t));
    }

    uint32_t acc = 0u;
    for (uint32_t b = 0u; b < n_; ++b) {
      pred_off_[b] = acc;
      acc += pred_cnt[b];
    }
    pred_off_[n_] = acc;

    uint32_t* pred_cur = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    if (!pred_cur) return false;
    for (uint32_t b = 0u; b < n_; ++b) pred_cur[b] = pred_off_[b];
    for (uint32_t b = 0u; b < n_; ++b) {
      for (uint32_t e = succ_off_[b]; e < succ_off_[b + 1u]; ++e) {
        const uint32_t dst = succ_dst_[e];
        pred_src_[pred_cur[dst]++] = b;
      }
    }
    return true;
  }

  bool compute_rpo() {
    rpo_order_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    rpo_index_ = hex::arena_alloc_zeroed<int32_t>(*arena_, n_);
    uint8_t* visited = hex::arena_alloc_zeroed<uint8_t>(*arena_, n_);
    uint32_t* stack_node = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    uint32_t* stack_edge = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    uint32_t* post_order = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    if (!rpo_order_ || !rpo_index_ || !visited || !stack_node || !stack_edge || !post_order) {
      return false;
    }

    for (uint32_t i = 0u; i < n_; ++i) rpo_index_[i] = -1;

    uint32_t sp = 0u;
    uint32_t post_len = 0u;
    visited[cfg_.entry_block] = 1u;
    stack_node[sp] = cfg_.entry_block;
    stack_edge[sp] = succ_off_[cfg_.entry_block];
    ++sp;

    while (sp > 0u) {
      const uint32_t u = stack_node[sp - 1u];
      uint32_t& e = stack_edge[sp - 1u];
      if (e < succ_off_[u + 1u]) {
        const uint32_t v = succ_dst_[e++];
        if (!visited[v]) {
          visited[v] = 1u;
          stack_node[sp] = v;
          stack_edge[sp] = succ_off_[v];
          ++sp;
        }
      } else {
        post_order[post_len++] = u;
        --sp;
      }
    }

    rpo_len_ = post_len;
    for (uint32_t i = 0u; i < rpo_len_; ++i) {
      const uint32_t b = post_order[rpo_len_ - 1u - i];
      rpo_order_[i] = b;
      rpo_index_[b] = static_cast<int32_t>(i);
    }
    return true;
  }

  int32_t intersect_dom(int32_t b1, int32_t b2, const int32_t* idom, const int32_t* order_idx) const {
    uint32_t guard = 0u;
    const uint32_t limit = (n_ + 2u) * 2u;
    while (b1 != b2 && guard++ < limit) {
      while (order_idx[b1] > order_idx[b2] && guard++ < limit) {
        b1 = idom[b1];
        if (b1 < 0) return -1;
      }
      while (order_idx[b2] > order_idx[b1] && guard++ < limit) {
        b2 = idom[b2];
        if (b2 < 0) return -1;
      }
    }
    return b1;
  }

  bool compute_dominators() {
    idom_ = hex::arena_alloc_zeroed<int32_t>(*arena_, n_);
    if (!idom_) return false;
    for (uint32_t i = 0u; i < n_; ++i) idom_[i] = -1;
    idom_[cfg_.entry_block] = static_cast<int32_t>(cfg_.entry_block);

    bool changed = true;
    uint32_t iter = 0u;
    const uint32_t max_iters = n_ * 4u + 16u;
    while (changed && iter++ < max_iters) {
      changed = false;
      for (uint32_t ri = 1u; ri < rpo_len_; ++ri) {
        const uint32_t b = rpo_order_[ri];
        int32_t new_idom = -1;
        for (uint32_t pe = pred_off_[b]; pe < pred_off_[b + 1u]; ++pe) {
          const uint32_t p = pred_src_[pe];
          if (rpo_index_[p] < 0 || idom_[p] < 0) continue;
          if (new_idom < 0) {
            new_idom = static_cast<int32_t>(p);
          } else {
            new_idom = intersect_dom(static_cast<int32_t>(p), new_idom, idom_, rpo_index_);
          }
        }
        if (new_idom >= 0 && idom_[b] != new_idom) {
          idom_[b] = new_idom;
          changed = true;
        }
      }
    }
    // Build dominator tree Euler tour (tin/tout) for O(1) dominance queries.
    dom_tin_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    dom_tout_ = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    uint32_t* d_off = hex::arena_alloc_zeroed<uint32_t>(*arena_, static_cast<size_t>(n_) + 1u);
    uint32_t* d_cur = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    uint32_t* d_dst = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    uint32_t* st_n = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    uint32_t* st_e = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    if (!dom_tin_ || !dom_tout_ || !d_off || !d_cur || !d_dst || !st_n || !st_e) return false;
    for (uint32_t ri = 1u; ri < rpo_len_; ++ri) {
      const uint32_t b = rpo_order_[ri];
      const int32_t p = idom_[b];
      if (p >= 0 && static_cast<uint32_t>(p) < n_ && static_cast<uint32_t>(p) != b) {
        d_off[static_cast<uint32_t>(p) + 1u]++;
      }
    }
    for (uint32_t i = 0u; i < n_; ++i) {
      d_off[i + 1u] += d_off[i];
      d_cur[i] = d_off[i];
    }
    for (uint32_t ri = 1u; ri < rpo_len_; ++ri) {
      const uint32_t b = rpo_order_[ri];
      const int32_t p = idom_[b];
      if (p >= 0 && static_cast<uint32_t>(p) < n_ && static_cast<uint32_t>(p) != b) {
        d_dst[d_cur[static_cast<uint32_t>(p)]++] = b;
      }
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

    if (qt < rpo_len_) {
      out_irreducible = true;
    }
    return true;
  }

  bool compute_post_dominators() {
    const uint32_t vexit = n_;
    const uint32_t total = n_ + 1u;

    ipdom_ = hex::arena_alloc_zeroed<int32_t>(*arena_, n_);
    int32_t* pdom = hex::arena_alloc_zeroed<int32_t>(*arena_, total);
    int32_t* rev_rpo_idx = hex::arena_alloc_zeroed<int32_t>(*arena_, total);
    uint32_t* rev_rpo = hex::arena_alloc_zeroed<uint32_t>(*arena_, total);
    uint8_t* vis = hex::arena_alloc_zeroed<uint8_t>(*arena_, total);
    uint32_t* st_node = hex::arena_alloc_zeroed<uint32_t>(*arena_, total);
    uint32_t* st_edge = hex::arena_alloc_zeroed<uint32_t>(*arena_, total);
    uint32_t* post = hex::arena_alloc_zeroed<uint32_t>(*arena_, total);
    if (!ipdom_ || !pdom || !rev_rpo_idx || !rev_rpo || !vis || !st_node || !st_edge || !post) {
      return false;
    }

    for (uint32_t i = 0u; i < n_; ++i) ipdom_[i] = -1;
    for (uint32_t i = 0u; i < total; ++i) {
      pdom[i] = -1;
      rev_rpo_idx[i] = -1;
    }

    // Collect exit nodes (reachable nodes with 0 successors).
    hex::Vec<uint32_t> exits(arena_);
    for (uint32_t ri = 0u; ri < rpo_len_; ++ri) {
      const uint32_t b = rpo_order_[ri];
      if (succ_off_[b] == succ_off_[b + 1u]) {
        if (!exits.push_back(b)) return false;
      }
    }
    if (exits.empty()) return true;

    // Reverse iterative DFS from virtual exit node vexit.
    uint32_t sp = 0u;
    uint32_t post_len = 0u;
    vis[vexit] = 1u;
    st_node[sp] = vexit;
    st_edge[sp] = 0u;
    ++sp;

    while (sp > 0u) {
      const uint32_t u = st_node[sp - 1u];
      uint32_t& ei = st_edge[sp - 1u];
      if (u == vexit) {
        if (ei < exits.size()) {
          const uint32_t v = exits[ei++];
          if (!vis[v]) {
            vis[v] = 1u;
            st_node[sp] = v;
            st_edge[sp] = pred_off_[v];
            ++sp;
          }
        } else {
          post[post_len++] = u;
          --sp;
        }
      } else {
        if (ei < pred_off_[u + 1u]) {
          const uint32_t v = pred_src_[ei++];
          if (rpo_index_[v] >= 0 && !vis[v]) {
            vis[v] = 1u;
            st_node[sp] = v;
            st_edge[sp] = pred_off_[v];
            ++sp;
          }
        } else {
          post[post_len++] = u;
          --sp;
        }
      }
    }

    for (uint32_t i = 0u; i < post_len; ++i) {
      const uint32_t b = post[post_len - 1u - i];
      rev_rpo[i] = b;
      rev_rpo_idx[b] = static_cast<int32_t>(i);
    }

    pdom[vexit] = static_cast<int32_t>(vexit);
    bool changed = true;
    uint32_t iter = 0u;
    const uint32_t max_iters = total * 4u + 16u;
    while (changed && iter++ < max_iters) {
      changed = false;
      for (uint32_t ri = 1u; ri < post_len; ++ri) {
        const uint32_t b = rev_rpo[ri];
        int32_t new_pdom = -1;
        if (succ_off_[b] == succ_off_[b + 1u]) {
          new_pdom = static_cast<int32_t>(vexit);
        } else {
          for (uint32_t se = succ_off_[b]; se < succ_off_[b + 1u]; ++se) {
            const uint32_t s = succ_dst_[se];
            if (rev_rpo_idx[s] < 0 || pdom[s] < 0) continue;
            if (new_pdom < 0) {
              new_pdom = static_cast<int32_t>(s);
            } else {
              new_pdom = intersect_dom(static_cast<int32_t>(s), new_pdom, pdom, rev_rpo_idx);
            }
          }
        }
        if (new_pdom >= 0 && pdom[b] != new_pdom) {
          pdom[b] = new_pdom;
          changed = true;
        }
      }
    }

    for (uint32_t b = 0u; b < n_; ++b) {
      if (pdom[b] >= 0 && static_cast<uint32_t>(pdom[b]) != vexit) {
        ipdom_[b] = pdom[b];
      }
    }
    return true;
  }

  bool detect_natural_loops() {
    header_to_loop_ = hex::arena_alloc_zeroed<int32_t>(*arena_, n_);
    if (!header_to_loop_) return false;
    for (uint32_t i = 0u; i < n_; ++i) header_to_loop_[i] = -1;

    loops_.init(arena_);

    uint32_t* work = hex::arena_alloc_zeroed<uint32_t>(*arena_, n_);
    if (!work) return false;

    for (uint32_t ri = 0u; ri < rpo_len_; ++ri) {
      const uint32_t u = rpo_order_[ri];
      for (uint32_t e = succ_off_[u]; e < succ_off_[u + 1u]; ++e) {
        const uint32_t h = succ_dst_[e];
        if (!dominates(h, u)) continue;

        int32_t lid = header_to_loop_[h];
        if (lid < 0) {
          LoopInfo info{};
          info.header = h;
          info.primary_latch = static_cast<int32_t>(u);
          info.latch_count = 1u;
          if (!info.body.init(arena_, n_)) return false;
          info.body.set(h);
          lid = static_cast<int32_t>(loops_.size());
          if (!loops_.push_back(info)) return false;
          header_to_loop_[h] = lid;
        } else {
          ++loops_[static_cast<size_t>(lid)].latch_count;
          // Prefer latch with conditional exit if present.
          const StructurerBlock& cand = cfg_.blocks[u];
          const StructurerBlock& prev = cfg_.blocks[loops_[static_cast<size_t>(lid)].primary_latch];
          if (is_cond_term(cand.term_op) && !is_cond_term(prev.term_op)) {
            loops_[static_cast<size_t>(lid)].primary_latch = static_cast<int32_t>(u);
          }
        }

        LoopInfo& loop = loops_[static_cast<size_t>(lid)];
        uint32_t wt = 0u;
        if (!loop.body.has(u)) {
          loop.body.set(u);
          work[wt++] = u;
        }
        uint32_t wh = 0u;
        while (wh < wt) {
          const uint32_t cur = work[wh++];
          for (uint32_t pe = pred_off_[cur]; pe < pred_off_[cur + 1u]; ++pe) {
            const uint32_t p = pred_src_[pe];
            if (rpo_index_[p] >= 0 && !loop.body.has(p)) {
              loop.body.set(p);
              work[wt++] = p;
            }
          }
        }
      }
    }

    // Classify each loop (while / do-while / while(1)) and find canonical exit.
    for (size_t i = 0u; i < loops_.size(); ++i) {
      LoopInfo& lp = loops_[i];
      const StructurerBlock& hdr = cfg_.blocks[lp.header];

      // 1. Check top-tested while loop: header is conditional, one edge exits loop, one enters body.
      if (is_cond_term(hdr.term_op) && is_valid_block(hdr.succ_true) && is_valid_block(hdr.succ_false)) {
        const bool t_in = lp.body.has(static_cast<uint32_t>(hdr.succ_true));
        const bool f_in = lp.body.has(static_cast<uint32_t>(hdr.succ_false));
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
      bool has_other_backedge = false;
      for (uint32_t pi = pred_off_[lp.header]; pi < pred_off_[lp.header + 1u]; ++pi) {
        const uint32_t p = pred_src_[pi];
        if (lp.body.has(p) && static_cast<int32_t>(p) != lp.primary_latch) {
          has_other_backedge = true;
          break;
        }
      }
      if (lp.primary_latch >= 0 && !has_other_backedge) {
        const StructurerBlock& lat = cfg_.blocks[static_cast<uint32_t>(lp.primary_latch)];
        if (is_cond_term(lat.term_op) && is_valid_block(lat.succ_true) && is_valid_block(lat.succ_false)) {
          const bool t_hdr = static_cast<uint32_t>(lat.succ_true) == lp.header;
          const bool f_hdr = static_cast<uint32_t>(lat.succ_false) == lp.header;
          const bool t_out = !lp.body.has(static_cast<uint32_t>(lat.succ_true));
          const bool f_out = !lp.body.has(static_cast<uint32_t>(lat.succ_false));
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
      if (ipdom_[lp.header] >= 0 && !lp.body.has(static_cast<uint32_t>(ipdom_[lp.header]))) {
        lp.exit_block = ipdom_[lp.header];
      } else {
        int32_t best_exit = -1;
        int32_t best_rpo = 0x7FFFFFFF;
        for (uint32_t ri = 0u; ri < rpo_len_; ++ri) {
          const uint32_t b = rpo_order_[ri];
          if (!lp.body.has(b)) continue;
          for (uint32_t e = succ_off_[b]; e < succ_off_[b + 1u]; ++e) {
            const uint32_t s = succ_dst_[e];
            if (!lp.body.has(s) && rpo_index_[s] >= 0 && rpo_index_[s] < best_rpo) {
              best_rpo = rpo_index_[s];
              best_exit = static_cast<int32_t>(s);
            }
          }
        }
        lp.exit_block = best_exit;
      }
    }
    return true;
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

  bool emit_block_return_if_needed(const StructurerBlock& blk, hex::Vec<CStmt*>& out) {
    if (blk.term_op == TERM_RET) {
      bool already_ret = false;
      if (blk.stmt_count > 0u && blk.stmts && blk.stmts[blk.stmt_count - 1u]) {
        already_ret = (blk.stmts[blk.stmt_count - 1u]->kind == CSTMT_RETURN);
      }
      if (!already_ret) {
        CStmt* r = builder_.make_return(blk.ret_expr, effective_term_addr(blk), blk.id);
        if (!r || !out.push_back(r)) return false;
      }
    } else if (blk.term_op == TERM_TRAP && blk.stmt_count == 0u) {
      CStmt* c = builder_.make_comment("trap", effective_term_addr(blk), blk.id);
      if (!c || !out.push_back(c)) return false;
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
                        ? builder_.negate_cond(hdr.cond, effective_term_addr(hdr), lp.header)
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
                        ? builder_.negate_cond(lat.cond, effective_term_addr(lat), lat.id)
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
      CStmt* dw = builder_.make_do_while(body_blk, cond, effective_term_addr(lat), lat.id);
      if (!dw || !out.push_back(dw)) return false;
      ++stats_.num_do_while;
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
                          body_stmts)) {
      return false;
    }
    CStmt* body_blk = builder_.make_block(body_stmts.data(),
                                          static_cast<uint32_t>(body_stmts.size()),
                                          hdr.addr,
                                          lp.header);
    CStmt* w = builder_.make_while(one, body_blk, hdr.addr, lp.header);
    if (!w || !out.push_back(w)) return false;
    ++stats_.num_while;
    return true;
  }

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

    if (blk.switch_target_count > 0u && !blk.switch_targets) return false;
    // Group case values targeting the same block in deterministic first-seen order.
    hex::Vec<int32_t> unique_targets(arena_);
    for (uint32_t i = 0u; i < blk.switch_target_count; ++i) {
      const int32_t t = blk.switch_targets[i].target_block;
      bool found = false;
      for (size_t j = 0u; j < unique_targets.size(); ++j) {
        if (unique_targets[j] == t) { found = true; break; }
      }
      if (!found && !unique_targets.push_back(t)) return false;
    }

    const bool has_default = is_valid_block(blk.switch_default) && blk.switch_default != merge_block;
    const uint32_t total_cases = static_cast<uint32_t>(unique_targets.size()) + (has_default ? 1u : 0u);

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
      for (size_t gi = 0u; gi < unique_targets.size(); ++gi) {
        if (!seed_target(unique_targets[gi])) return false;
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

    for (size_t gi = 0u; gi < unique_targets.size(); ++gi) {
      const int32_t target = unique_targets[gi];
      hex::Vec<int64_t> vals(arena_);
      for (uint32_t i = 0u; i < blk.switch_target_count; ++i) {
        if (blk.switch_targets[i].target_block == target) {
          if (!vals.push_back(blk.switch_targets[i].value)) return false;
        }
      }

      hex::Vec<CStmt*> case_stmts(arena_);
      if (is_valid_block(target) && target != merge_block) {
        if (!structure_region(target, merge_block, loop_header, merge_block, -1, depth + 1u, case_stmts, true)) {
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
      sc.values = builder_.alloc_zero<int64_t>(vals.size());
      if (!sc.values && !vals.empty()) return false;
      for (size_t vi = 0u; vi < vals.size(); ++vi) sc.values[vi] = vals[vi];
      sc.value_count = static_cast<uint32_t>(vals.size());
      sc.is_default = 0u;
      sc.source_addr = is_valid_block(target) ? cfg_.blocks[target].addr : effective_term_addr(blk);
      sc.source_block = is_valid_block(target) ? static_cast<uint32_t>(target) : blk.id;
      sc.body = builder_.make_block(case_stmts.data(), static_cast<uint32_t>(case_stmts.size()),
                                    sc.source_addr, sc.source_block);
      if (!sc.body || !cases.push_back(sc)) return false;
    }

    if (has_default) {
      hex::Vec<CStmt*> def_stmts(arena_);
      if (!structure_region(blk.switch_default, merge_block, loop_header, merge_block, -1, depth + 1u, def_stmts, true)) {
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

    (void)total_cases;
    CStmt* sw = builder_.make_switch(blk.cond, cases.data(), static_cast<uint32_t>(cases.size()),
                                     effective_term_addr(blk), blk.id);
    if (!sw || !out.push_back(sw)) return false;
    ++stats_.num_switch;
    return true;
  }

  bool switch_targets_reach_loop_header(const StructurerBlock& blk, int32_t header) {
    const int32_t lid = header_to_loop_[header];
    if (lid < 0) return false;
    const LoopInfo& lp = loops_[static_cast<size_t>(lid)];
    // In a do-while, C continue targets the latch, not the machine header.
    if (lp.kind != LOOP_WHILE_INF) return false;

    auto reaches_header = [&](int32_t target) {
      for (uint32_t steps = 0u; steps < n_; ++steps) {
        if (!charge_work() || !is_valid_block(target)) return false;
        if (target == header) return true;
        const StructurerBlock& next = cfg_.blocks[static_cast<uint32_t>(target)];
        if (!lp.body.has(static_cast<uint32_t>(target)) || header_to_loop_[target] >= 0 ||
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
                        bool emit_continue_on_loop_header = false) {
    if (depth >= opts_.max_recursion_depth) {
      abort_reason_ = STRUCT_DEGRADE_RECURSION_DEPTH;
      return false;
    }
    if (depth > max_depth_) max_depth_ = depth;

    uint32_t step_guard = 0u;
    while (is_valid_block(cur) && cur != stop_block) {
      if (!charge_work()) return false;
      if (++step_guard > n_ * 4u + 16u) {
        abort_reason_ = STRUCT_DEGRADE_WORK_BUDGET;
        return false;
      }

      // Reaching the enclosing loop header from inside its body ends the iteration.
      // When nested inside a sub-region (e.g. switch case or if-branch where stop_block != loop_exit),
      // emit an explicit continue (or degrade if a do-while latch would be bypassed).
      if (loop_header >= 0 && cur == loop_header && cur != skip_loop_header) {
        if (emit_continue_on_loop_header || (stop_block >= 0 && stop_block != loop_exit)) {
          const int32_t enc_lid = header_to_loop_[loop_header];
          if (enc_lid >= 0) {
            const LoopInfo& enc_lp = loops_[static_cast<size_t>(enc_lid)];
            if (enc_lp.kind == LOOP_DO_WHILE && enc_lp.primary_latch != loop_header) {
              abort_reason_ = STRUCT_DEGRADE_IRREDUCIBLE_CFG;
              return false;
            }
          }
          CStmt* cont = builder_.make_continue(cfg_.blocks[static_cast<uint32_t>(cur)].addr, cur);
          if (!cont || !out.push_back(cont)) return false;
          ++stats_.num_continue;
        }
        return true;
      }

      // Check if cur is a loop header (and not the header we are currently expanding).
      const int32_t lid = header_to_loop_[cur];
      if (lid >= 0 && cur != skip_loop_header) {
        const LoopInfo& lp = loops_[static_cast<size_t>(lid)];
        if (!structure_loop(lp, stop_block, depth + 1u, out)) return false;
        cur = lp.exit_block;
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

      if (blk.term_op == TERM_BR) {
        const int32_t nxt = blk.succ_true;
        if (loop_exit >= 0 && nxt == loop_exit) {
          CStmt* brk = builder_.make_break(effective_term_addr(blk), blk.id);
          if (!brk || !out.push_back(brk)) return false;
          ++stats_.num_break;
          return true;
        }
        if (nxt == stop_block) return true;
        if (loop_header >= 0 && nxt == loop_header) {
          CStmt* cont = builder_.make_continue(effective_term_addr(blk), blk.id);
          if (!cont || !out.push_back(cont)) return false;
          ++stats_.num_continue;
          return true;
        }
        cur = nxt;
        continue;
      }

      if (blk.term_op == TERM_SWITCH && opts_.enable_switch_recovery) {
        int32_t merge = ipdom_[cur];
        if (merge < 0) merge = stop_block;
        if (!structure_switch(blk, merge, loop_header, loop_exit, depth + 1u, out)) return false;
        if (loop_exit >= 0 && merge == loop_exit && merge == stop_block) {
          // Case breaks leave only the switch. Fallthrough from this switch
          // reaches the enclosing loop's exit, not its next iteration.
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
          CExpr* ncond = builder_.negate_cond(blk.cond, effective_term_addr(blk), blk.id);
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
          CExpr* ncond = builder_.negate_cond(blk.cond, effective_term_addr(blk), blk.id);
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
        // If merge is outside current stop_block (e.g. loop exit), clamp to stop_block,
        // but only when stop_block follows cur in RPO (not a dominating loop header).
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
            CExpr* ncond = builder_.negate_cond(blk.cond, effective_term_addr(blk), blk.id);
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
          CExpr* ncond = builder_.negate_cond(blk.cond, effective_term_addr(blk), blk.id);
          CStmt* then_blk = builder_.make_block(else_stmts.data(), static_cast<uint32_t>(else_stmts.size()),
                                                is_valid_block(f) ? cfg_.blocks[f].addr : effective_term_addr(blk),
                                                is_valid_block(f) ? static_cast<uint32_t>(f) : blk.id);
          CStmt* ifs = builder_.make_if(ncond, then_blk, nullptr, effective_term_addr(blk), blk.id);
          if (!ifs || !out.push_back(ifs)) return false;
          ++stats_.num_if;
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
        if (loop_exit >= 0 && merge == loop_exit && merge == stop_block) {
          CStmt* brk = builder_.make_break(effective_term_addr(blk), blk.id);
          if (!brk || !out.push_back(brk)) return false;
          ++stats_.num_break;
          return true;
        }
        cur = merge;
        continue;
      }

      // Unhandled terminator (e.g. switch disabled): degrade safely.
      abort_reason_ = STRUCT_DEGRADE_WORK_BUDGET;
      return false;
    }

    return true;
  }

  StructurerResult emit_goto_fallback(StructurerDegradeReason reason) {
    emitted_stmts_ = 0u;
    max_emitted_stmts_ = UINT32_MAX;
    max_region_bytes_ = 0u;
    StructurerResult res{};
    res.degraded_to_goto = true;
    res.degrade_reason = reason;
    res.work_steps_used = work_steps_;
    res.max_depth_reached = max_depth_;

    uint8_t* needs_label = hex::arena_alloc_zeroed<uint8_t>(*arena_, n_);
    if (!needs_label) {
      res.ok = false;
      res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
      return res;
    }

    // Pass 1: determine which blocks are explicit goto targets.
    for (uint32_t ri = 0u; ri < rpo_len_; ++ri) {
      const uint32_t b = rpo_order_[ri];
      const int32_t next_b = (ri + 1u < rpo_len_) ? static_cast<int32_t>(rpo_order_[ri + 1u]) : -1;
      const StructurerBlock& blk = cfg_.blocks[b];
      if (blk.term_op == TERM_BR) {
        if (is_valid_block(blk.succ_true) && blk.succ_true != next_b) {
          needs_label[blk.succ_true] = 1u;
        }
      } else if (is_cond_term(blk.term_op)) {
        if (is_valid_block(blk.succ_true) && blk.succ_true != next_b) {
          needs_label[blk.succ_true] = 1u;
        }
        if (is_valid_block(blk.succ_false) && blk.succ_false != next_b) {
          needs_label[blk.succ_false] = 1u;
        }
      } else if (blk.term_op == TERM_SWITCH) {
        if (blk.switch_targets) {
          for (uint32_t i = 0u; i < blk.switch_target_count; ++i) {
              if (is_valid_block(blk.switch_targets[i].target_block)) {
              needs_label[blk.switch_targets[i].target_block] = 1u;
            }
          }
        }
        if (is_valid_block(blk.switch_default)) {
          needs_label[blk.switch_default] = 1u;
        }
      }
    }

    // Pass 2: emit all reachable blocks in deterministic RPO order with labels & gotos.
    hex::Vec<CStmt*> stmts(arena_);
    for (uint32_t ri = 0u; ri < rpo_len_; ++ri) {
      const uint32_t b = rpo_order_[ri];
      const int32_t next_b = (ri + 1u < rpo_len_) ? static_cast<int32_t>(rpo_order_[ri + 1u]) : -1;
      const StructurerBlock& blk = cfg_.blocks[b];

      if (needs_label[b]) {
        CStmt* lbl = builder_.make_label(make_label_name(builder_, blk.id), blk.addr, blk.id);
        if (!lbl || !stmts.push_back(lbl)) {
          res.ok = false;
          res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
          return res;
        }
      }

      if (!emit_block_stmts(blk, stmts)) {
        res.ok = false;
        res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
        return res;
      }

      const uint64_t taddr = effective_term_addr(blk);
      if (blk.term_op == TERM_RET || blk.term_op == TERM_TRAP) {
        if (!emit_block_return_if_needed(blk, stmts)) {
          res.ok = false;
          res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
          return res;
        }
      } else if (blk.term_op == TERM_BR) {
        if (is_valid_block(blk.succ_true) && blk.succ_true != next_b) {
          CStmt* g = builder_.make_goto(make_label_name(builder_, cfg_.blocks[blk.succ_true].id), taddr, blk.id);
          if (!g || !stmts.push_back(g)) {
            res.ok = false;
            res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
            return res;
          }
          ++res.num_goto;
        }
      } else if (is_cond_term(blk.term_op)) {
        const bool t_valid = is_valid_block(blk.succ_true);
        const bool f_valid = is_valid_block(blk.succ_false);
        const bool t_fall = t_valid && blk.succ_true == next_b;
        const bool f_fall = f_valid && blk.succ_false == next_b;
        if ((t_fall || !t_valid) && (f_fall || !f_valid)) {
          // Both targets fall through to next_b (or invalid); no goto needed.
          // The condition still has to be evaluated when it has side effects.
          if (expr_has_side_effects(blk.cond)) {
            CStmt* es = builder_.make_expr_stmt(blk.cond, taddr, blk.id);
            if (!es || !stmts.push_back(es)) {
              res.ok = false;
              res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
              return res;
            }
          }
        } else if (t_valid && !t_fall && (!f_valid || f_fall)) {
          CStmt* gt = builder_.make_goto(make_label_name(builder_, cfg_.blocks[blk.succ_true].id), taddr, blk.id);
          CStmt* tb = builder_.make_block(&gt, 1u, taddr, blk.id);
          CStmt* ifs = builder_.make_if(blk.cond, tb, nullptr, taddr, blk.id);
          if (!ifs || !stmts.push_back(ifs)) {
            res.ok = false;
            res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
            return res;
          }
          ++res.num_if;
          ++res.num_goto;
        } else if (f_valid && !f_fall && (!t_valid || t_fall)) {
          CExpr* nc = builder_.negate_cond(blk.cond, taddr, blk.id);
          CStmt* gf = builder_.make_goto(make_label_name(builder_, cfg_.blocks[blk.succ_false].id), taddr, blk.id);
          CStmt* tb = builder_.make_block(&gf, 1u, taddr, blk.id);
          CStmt* ifs = builder_.make_if(nc, tb, nullptr, taddr, blk.id);
          if (!ifs || !stmts.push_back(ifs)) {
            res.ok = false;
            res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
            return res;
          }
          ++res.num_if;
          ++res.num_goto;
        } else if (t_valid && f_valid) {
          CStmt* gt = builder_.make_goto(make_label_name(builder_, cfg_.blocks[blk.succ_true].id), taddr, blk.id);
          CStmt* gf = builder_.make_goto(make_label_name(builder_, cfg_.blocks[blk.succ_false].id), taddr, blk.id);
          CStmt* tb = builder_.make_block(&gt, 1u, taddr, blk.id);
          CStmt* fb = builder_.make_block(&gf, 1u, taddr, blk.id);
          CStmt* ifs = builder_.make_if(blk.cond, tb, fb, taddr, blk.id);
          if (!ifs || !stmts.push_back(ifs)) {
            res.ok = false;
            res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
            return res;
          }
          ++res.num_if;
          res.num_goto += 2u;
        }
      } else if (blk.term_op == TERM_SWITCH) {
        hex::Vec<CSwitchCase> cases(arena_);
        const uint32_t stc = blk.switch_targets ? blk.switch_target_count : 0u;
        for (uint32_t i = 0u; i < stc; ++i) {
          const int32_t tgt = blk.switch_targets[i].target_block;
          if (!is_valid_block(tgt)) continue;
          CSwitchCase sc{};
          sc.values = builder_.alloc_zero<int64_t>(1u);
          if (!sc.values) {
            res.ok = false;
            res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
            return res;
          }
          sc.values[0] = blk.switch_targets[i].value;
          sc.value_count = 1u;
          sc.source_addr = taddr;
          sc.source_block = blk.id;
          CStmt* g = builder_.make_goto(make_label_name(builder_, cfg_.blocks[tgt].id), taddr, blk.id);
          sc.body = builder_.make_block(&g, 1u, taddr, blk.id);
          if (!sc.body || !cases.push_back(sc)) {
            res.ok = false;
            res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
            return res;
          }
          ++res.num_goto;
        }
        if (is_valid_block(blk.switch_default)) {
          CSwitchCase sc{};
          sc.is_default = 1u;
          sc.source_addr = taddr;
          sc.source_block = blk.id;
          CStmt* g = builder_.make_goto(make_label_name(builder_, cfg_.blocks[blk.switch_default].id), taddr, blk.id);
          sc.body = builder_.make_block(&g, 1u, taddr, blk.id);
          if (!sc.body || !cases.push_back(sc)) {
            res.ok = false;
            res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
            return res;
          }
          ++res.num_goto;
        }
        CStmt* sw = builder_.make_switch(blk.cond, cases.data(), static_cast<uint32_t>(cases.size()), taddr, blk.id);
        if (!sw || !stmts.push_back(sw)) {
          res.ok = false;
          res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
          return res;
        }
        ++res.num_switch;
      }
    }

    // C99/C11/C17 forbids a trailing label before '}' without a statement.
    if (!stmts.empty() && stmts[stmts.size() - 1u] &&
        stmts[stmts.size() - 1u]->kind == CSTMT_LABEL &&
        stmts[stmts.size() - 1u]->body == nullptr) {
      const CStmt* last_lbl = stmts[stmts.size() - 1u];
      CStmt* empty_st = builder_.make_expr_stmt(nullptr, last_lbl->source_addr, last_lbl->source_block);
      if (!empty_st || !stmts.push_back(empty_st)) {
        res.ok = false;
        res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
        return res;
      }
    }
    res.root_block = builder_.make_block(stmts.data(), static_cast<uint32_t>(stmts.size()),
                                         cfg_.blocks[cfg_.entry_block].addr, cfg_.entry_block);
    res.ok = (res.root_block != nullptr && !builder_.oom());
    if (!res.ok) res.degrade_reason = STRUCT_DEGRADE_ARENA_OOM;
    return res;
  }

  CAstBuilder& builder_;
  hex::Arena* arena_ = nullptr;
  const StructurerCfg& cfg_;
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

  int32_t* idom_ = nullptr;
  uint32_t* dom_tin_ = nullptr;
  uint32_t* dom_tout_ = nullptr;
  int32_t* ipdom_ = nullptr;

  int32_t* header_to_loop_ = nullptr;
  hex::Vec<LoopInfo> loops_{};
  uint32_t* sw_bfs_vis_ = nullptr;
  uint32_t* sw_bfs_q_ = nullptr;
  uint32_t sw_bfs_stamp_ = 0u;

  uint32_t work_steps_ = 0u;
  uint32_t emitted_stmts_ = 0u;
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
