#pragma once

#include "decompiler/ir/ir_ssa.hpp"
#include "hex_core/arena.hpp"

namespace hex::decompiler::ir::sccp {

// REG-SCCP-EDGE: CBZ W8 on X8=1<<32 takes the branch, CBZ X8 does not.
// test_conditional_phi_constants (test_arm64_ir_ssa_native.cpp) and
// prove_sccp (cast-expr-simplify-proof.py) check the matcher and this
// production predicate, including every valid TBZ/TBNZ bit position.
template<class Word>
inline auto takes_branch(const BlockTerm& term, Word value) {
  const uint64_t mask = term.op == TERM_COND_BIT ? 1ULL << term.bit_pos
                         : term.width == 32 ? 0xffffffffULL : ~0ULL;
  return term.cond ? (value & mask) != Word(0) : (value & mask) == Word(0);
}

// Acyclic graphs use one topological sweep. For a loop a PHI is initially
// pending, then a constant ID, then overdefined (kNoVal) on disagreement.
// Arithmetic stays with the existing optimizer between passes.
inline bool propagate(hex::Arena& arena, SsaFunction& fn, uint32_t* fact,
                      uint32_t loop_budget = 1u << 20) {
  const uint32_t nb = fn.num_blocks, ni = fn.num_insts;
  if (!fn.num_phi_args || !fn.phi_args || nb < 2 || !fn.cfg.reachable_mask ||
      !fn.cfg.reachable_mask[0] || !fn.cfg.dom_tin || !fn.cfg.dom_tout ||
      !fact || !fn.insts || !fn.terms || fn.inst_overflow || fn.irreducible_cfg || fn.num_call_snaps ||
      !fn.blk_ir_off || !fn.blk_ir_ids || !fn.pred_off || !fn.pred_src ||
      !fn.succ_off || !fn.succ_dst || fn.pred_off[1] != 0) return false;

  // REG-SCCP-EDGE: in "x0=2; do --x0; while (x0)" the backedge changes
  // the first 2. Never commit a partial order, including on arena exhaustion.
  const bool cyclic = fn.loops.num_back_edges != 0;
  // Bound extra loop work independently of the single-sweep DAG path.
  if (cyclic && (ni > 65536 || nb > kMaxSsaWords || fn.num_phi_args > 131072 ||
                 fn.num_edges > 131072 || fn.total_blk_ir != ni)) return false;
  auto eligible = [](const IrInst& v) {
    return !v.dead && v.reg_class == REG_CLASS_GP && (v.width == 32 || v.width == 64);
  };
  if (cyclic) {
    // REG-SCCP-LOOP: phi(0, i+1) alone cannot seed this pass. Every
    // provable component must contain a PHI that reads a literal directly.
    // Avoid building a reader index for ordinary induction-only loops.
    bool seed = false;
    uint32_t remaining = fn.num_phi_args;
    for (uint32_t i = 0; i < ni && !seed; ++i) {
      const auto& v = fn.insts[i];
      if (v.op != OP_PHI || !eligible(v) || !reg_slot_is_gp(v.slot)) continue;
      if (v.phi_off > fn.num_phi_args || v.phi_cnt > fn.num_phi_args - v.phi_off ||
          v.phi_cnt > remaining) return false;
      remaining -= v.phi_cnt;
      for (uint32_t k = 0; k < v.phi_cnt; ++k) {
        const uint32_t id = fn.phi_args[v.phi_off + k].val;
        if (id >= ni) return false;
        const auto op = fn.insts[id].op;
        if (op == OP_CONST) seed = true;
        else if (op != OP_PHI) { seed = false; break; }
      }
    }
    if (!seed) return false;
  }
  constexpr uint32_t pending = kNoVal - 1;
  hex::ArenaScope scope(arena);
  constexpr int32_t waiting = -3, unseen = -2, all = -1;
  struct Block { uint32_t pending; int32_t target; };
  auto* blocks = arena.alloc<Block>(nb);
  auto* queue = arena.alloc<uint32_t>(nb);
  if (!blocks || !queue) return false;
  // The builder may have already folded adjacent MOVZ/CBZ. Its discarded
  // predecessor still has a CFG row but no corresponding PHI argument.
  for (uint32_t b = 0; b < nb; ++b) {
    blocks[b] = {0, unseen};
    if (fn.pred_off[b] > fn.pred_off[b + 1] || fn.pred_off[b + 1] > fn.num_edges) return false;
    for (uint32_t j = fn.pred_off[b]; j < fn.pred_off[b + 1]; ++j) {
      const auto pred = static_cast<uint32_t>(fn.pred_src[j]);
      if (pred >= nb) return false;
      if (fn.cfg.reachable_mask[pred]) ++blocks[b].pending;
    }
  }
  blocks[0].target = all;
  queue[0] = 0;
  uint32_t tail = 1;
  hex::mem_set(fact, 0xff, sizeof(uint32_t) * ni);
  auto edge_live = [&](uint32_t from, uint32_t to) {
    return blocks[from].target == all || blocks[from].target == static_cast<int32_t>(to);
  };

  auto meet = [&](const IrInst& phi, uint32_t b) {
    if (!reg_slot_is_gp(phi.slot) || phi.phi_off > fn.num_phi_args ||
        phi.phi_cnt > fn.num_phi_args - phi.phi_off) return kNoVal;
    uint32_t result = pending, arm = 0;
    for (uint32_t j = fn.pred_off[b]; j < fn.pred_off[b + 1]; ++j) {
      const auto pred = static_cast<uint32_t>(fn.pred_src[j]);
      if (!fn.cfg.reachable_mask[pred]) continue;
      if (arm >= phi.phi_cnt) return kNoVal;
      const PhiArg& arg = fn.phi_args[phi.phi_off + arm++];
      if (arg.pred_blk != pred || arg.val >= ni) return kNoVal;
      const IrInst& value = fn.insts[arg.val];
      // REG-SCCP-EDGE: the 42 written on the fallthrough cannot also reach
      // the direct edge. Reject swapped sources even if their IDs are valid.
      // REG-SCCP-LOOP: cyclic W joins check widths simultaneously below.
      if (!fn.dominates(value.block, pred) || value.dead ||
          value.reg_class != REG_CLASS_GP || (!cyclic && value.width != phi.width) ||
          (value.op != OP_CONST && value.op != OP_PHI)) return kNoVal;
      // REG-SCCP-EDGE: mov x0,99; cbz x8,join; mov x0,42; join: ret
      // with x8=1 executes the predecessor of the 99 arm but not that edge.
      // With unknown x8 both arms matter and their disagreement must survive.
      if (!edge_live(arg.pred_blk, b)) continue;
      const uint32_t id = fact[arg.val];
      if (id == pending) continue;
      if (id == kNoVal || (result != pending && (fn.insts[result].imm != fn.insts[id].imm ||
                                                fn.insts[result].width != fn.insts[id].width)))
        return kNoVal;
      result = id;
    }
    return arm == phi.phi_cnt && (cyclic || result != pending) ? result : kNoVal;
  };

  auto successor = [&](uint32_t b) -> int32_t {
    const BlockTerm& t = fn.terms[b];
    const uint32_t begin = fn.succ_off[b], end = fn.succ_off[b + 1];
    // Match both actual edges. Unknown conditions, flags and switches
    // leave every successor executable. Keep the original CFG intact.
    if ((t.op == TERM_COND_ZERO || (t.op == TERM_COND_BIT && t.bit_pos < t.width)) &&
        (t.width == 32 || t.width == 64) && t.cond <= 1 &&
        t.val < ni && fact[t.val] != kNoVal && fn.dominates(fn.insts[t.val].block, b) &&
        end - begin == 2 &&
        fn.succ_dst[begin] == t.succ_true && fn.succ_dst[begin + 1] == t.succ_false) {
      if (fact[t.val] == pending) return waiting;
      return takes_branch(t, fn.insts[fact[t.val]].imm) ? t.succ_true : t.succ_false;
    }
    return all;
  };
  // REG-SCCP-LOOP (test_loop_phi_constants): a newly executable backedge
  // can change a PHI used in a distant block, even after that block ran.
  // Track just PHI and terminator readers. DAGs need no reverse index.
  struct Use { uint32_t block, next; };
  uint32_t* first = nullptr;
  Use* uses = nullptr;
  if (cyclic) {
    // REG-SCCP-LOOP: a missing backedge must never certify the entry
    // constant. Check the builder's CSR transpose before using a worklist
    // that visits only executable edges (test_loop_sccp_limits).
    if (fn.pred_off[0] || fn.succ_off[0] || fn.pred_off[nb] != fn.num_edges ||
        fn.succ_off[nb] != fn.num_edges) return false;
    uint32_t reachable = 0;
    for (uint32_t b = 0; b < nb; ++b) {
      blocks[b].pending = fn.pred_off[b];
      if (fn.cfg.reachable_mask[b]) ++reachable;
    }
    if (reachable != fn.cfg.reach_count) return false;
    for (uint32_t b = 0; b < nb; ++b) {
      if (fn.succ_off[b] > fn.succ_off[b + 1] || fn.succ_off[b + 1] > fn.num_edges) return false;
      for (uint32_t e = fn.succ_off[b]; e < fn.succ_off[b + 1]; ++e) {
        const uint32_t dst = static_cast<uint32_t>(fn.succ_dst[e]);
        if (dst >= nb || blocks[dst].pending >= fn.pred_off[dst + 1] ||
            fn.pred_src[blocks[dst].pending++] != static_cast<int32_t>(b) ||
            (fn.cfg.reachable_mask[b] && !fn.cfg.reachable_mask[dst])) return false;
      }
    }
    first = hex::arena_alloc_zeroed<uint32_t>(arena, ni);
    uses = arena.alloc<Use>(fn.num_phi_args + nb);
    if (!first || !uses) return false;
    uint32_t count = 0;
    auto observe = [&](uint32_t id, uint32_t b) {
      if (id >= ni) return false;
      if (fn.insts[id].op == OP_PHI) {
        if (count >= fn.num_phi_args + nb) return false;
        uses[count] = {b, first[id]};
        first[id] = ++count;
      }
      return true;
    };
    for (uint32_t b = 0; b < nb; ++b) {
      blocks[b].pending = 0;  // queue membership on cyclic graphs
      const auto& t = fn.terms[b];
      if ((t.op == TERM_COND_ZERO || t.op == TERM_COND_BIT) && t.val < ni && !observe(t.val, b))
        return false;
    }
    // REG-SCCP-LOOP, test_loop_sccp_limits: overlapping slices of literal
    // inputs create no readers. Charge every arm, including literals, so
    // repeated scans cannot exceed the builder's entire argument pool.
    uint32_t remaining = fn.num_phi_args;
    for (uint32_t i = 0; i < ni; ++i) {
      const auto& v = fn.insts[i];
      if (!eligible(v) || v.op != OP_PHI) continue;
      if (v.block >= nb || v.phi_off > fn.num_phi_args || v.phi_cnt > fn.num_phi_args - v.phi_off ||
          v.phi_cnt > remaining) return false;
      remaining -= v.phi_cnt;
      fact[i] = pending;
      for (uint32_t k = 0; k < v.phi_cnt; ++k)
        if (!observe(fn.phi_args[v.phi_off + k].val, v.block)) return false;
    }
    blocks[0].target = waiting;
  }

  auto enqueue = [&](uint32_t b) {
    if (!blocks[b].pending && blocks[b].target != unseen) {
      blocks[b].pending = 1;
      queue[tail++] = b;
    }
  };
  auto notify = [&](uint32_t id) {
    for (uint32_t u = first[id]; u; u = uses[u - 1].next) enqueue(uses[u - 1].block);
  };
  uint32_t head = 0;
  for (;;) {
    if (head == tail) {
      if (!cyclic) break;
      // REG-SCCP-LOOP (test_loop_sccp_independent_facts). Wait until
      // mutually dependent W PHIs can narrow together. A genuine X/W
      // conflict at a store must not veto an unrelated constant return.
      // Withdraw the candidate, wake its readers and let any branches
      // that depended on it expose both edges before checking again.
      const uint32_t cost = ni + fn.num_phi_args;
      if (cost > loop_budget) return false;
      loop_budget -= cost;
      for (uint32_t i = 0; i < ni; ++i) {
        const auto& v = fn.insts[i];
        if (v.op != OP_PHI || fact[i] >= ni) continue;
        const auto width = fn.insts[fact[i]].width;
        bool compatible = width <= v.width;
        for (uint32_t k = 0; compatible && k < v.phi_cnt; ++k) {
          const uint32_t src = fn.phi_args[v.phi_off + k].val;
          compatible = fn.insts[fact[src] < ni ? fact[src] : src].width == width;
        }
        if (!compatible) {
          fact[i] = kNoVal;
          notify(i);
        }
      }
      if (!tail) break;
    }
    const uint32_t b = cyclic ? queue[--tail] : queue[head++];
    const uint32_t begin = fn.succ_off[b], end = fn.succ_off[b + 1];
    if (end > fn.num_edges || begin > end) return false;
    if (blocks[b].target != unseen) {
      const uint32_t lo = fn.blk_ir_off[b], hi = fn.blk_ir_off[b + 1];
      if (lo > hi || hi > fn.total_blk_ir) return false;
      if (cyclic) {
        blocks[b].pending = 0;
        const uint64_t cost = 1ULL + (hi - lo) + (end - begin);
        if (cost > loop_budget) return false;
        loop_budget -= static_cast<uint32_t>(cost);
      }
      for (uint32_t k = lo; k < hi; ++k) {
        const uint32_t id = fn.blk_ir_ids[k];
        if (id >= ni || fn.insts[id].block != b) return false;
        const IrInst& v = fn.insts[id];
        if (!eligible(v)) continue;
        if (v.op == OP_CONST && (v.width == 64 || v.imm <= 0xffffffffULL)) fact[id] = id;
        if (v.op != OP_PHI) continue;
        if (!cyclic) {
          fact[id] = meet(v, b);
          continue;
        }
        if (fact[id] == kNoVal) continue;
        const uint32_t degree = fn.pred_off[b + 1] - fn.pred_off[b];
        if (degree > loop_budget) return false;
        loop_budget -= degree;
        const uint32_t next = meet(v, b);
        if (next == pending || next == fact[id]) continue;
        if (fact[id] != pending && next != kNoVal &&
            fn.insts[fact[id]].imm == fn.insts[next].imm &&
            fn.insts[fact[id]].width == fn.insts[next].width) continue;
        fact[id] = fact[id] == pending ? next : kNoVal;
        notify(id);
      }
      const int32_t dest = successor(b);
      if (cyclic) {
        if (blocks[b].target == all || blocks[b].target == dest) continue;
        if (blocks[b].target != waiting && dest != all) return false;
      }
      blocks[b].target = dest;
    }
    for (uint32_t e = begin; e < end; ++e) {
      const uint32_t dst = static_cast<uint32_t>(fn.succ_dst[e]);
      if (dst >= nb) return false;
      if (cyclic) {
        if (!edge_live(b, dst)) continue;
        if (blocks[dst].target == unseen) blocks[dst].target = waiting;
        enqueue(dst);
      } else {
        if (!blocks[dst].pending) return false;
        if (edge_live(b, dst)) blocks[dst].target = all;
        if (!--blocks[dst].pending) queue[tail++] = dst;
      }
    }
  }
  if (!cyclic && tail != fn.cfg.reach_count) return false;
  if (cyclic) {
    // REG-SCCP-LOOP: two W PHIs may initially be annotated X because each
    // waits for the other to narrow. Check the entire proposed assignment
    // before committing. Every arm, even an infeasible one, must have the
    // same width after substitution. A real mixed W/X join stays intact.
    for (uint32_t b = 0; b < nb; ++b) {
      if (blocks[b].target == waiting) return false;
      if (blocks[b].target >= 0 && successor(b) != blocks[b].target) return false;
    }
    for (uint32_t i = 0; i < ni; ++i) {
      const auto& v = fn.insts[i];
      if (v.op != OP_PHI || fact[i] == kNoVal || blocks[v.block].target == unseen) continue;
      if (fact[i] == pending) return false;
      const auto& proof = fn.insts[fact[i]];
      if (proof.op != OP_CONST || proof.width > v.width ||
          proof.mem_token != kNoVal || v.mem_token != kNoVal) return false;
      for (uint32_t k = 0; k < v.phi_cnt; ++k) {
        const auto& a = fn.phi_args[v.phi_off + k];
        const uint32_t src = fact[a.val];
        if ((src < ni ? fn.insts[src].width : fn.insts[a.val].width) != proof.width) return false;
        if (edge_live(a.pred_blk, v.block) && (src >= ni || fn.insts[src].imm != proof.imm))
          return false;
      }
    }
  }
  bool changed = false;
  for (uint32_t i = 0; i < ni; ++i) {
    IrInst& phi = fn.insts[i];
    if (phi.op != OP_PHI || fact[i] >= ni) continue;
    phi.op = OP_CONST;
    phi.imm = fn.insts[fact[i]].imm;
    phi.width = fn.insts[fact[i]].width;
    phi.phi_off = phi.phi_cnt = 0;
    phi.slot = kNoVal;
    changed = true;
  }
  return changed;
}

}  // namespace hex::decompiler::ir::sccp
