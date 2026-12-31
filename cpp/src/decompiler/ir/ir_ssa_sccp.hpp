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

// Acyclic SCCP. At a block's turn every predecessor has been processed,
// so an unknown operand is overdefined, never a provisional constant.
// The existing optimizer folds arithmetic between passes. Here each fact
// is the id of a live GP constant, and only PHI definitions are rewritten.
inline bool propagate(hex::Arena& arena, SsaFunction& fn, uint32_t* fact) {
  const uint32_t nb = fn.num_blocks, ni = fn.num_insts;
  if (!fn.num_phi_args || !fn.phi_args || nb < 2 || !fn.cfg.reachable_mask ||
      !fn.cfg.reachable_mask[0] || !fn.cfg.dom_tin || !fn.cfg.dom_tout ||
      fn.loops.num_back_edges || fn.irreducible_cfg || fn.num_call_snaps ||
      !fn.blk_ir_off || !fn.blk_ir_ids || !fn.pred_off || !fn.pred_src ||
      !fn.succ_off || !fn.succ_dst || fn.pred_off[1] != 0) return false;

  // REG-SCCP-EDGE: in "x0=2; do --x0; while (x0)" the backedge changes
  // the first 2. Never commit a partial order, including on arena exhaustion.
  hex::ArenaScope scope(arena);
  constexpr int32_t unseen = -2, all = -1;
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
    uint32_t result = kNoVal, arm = 0;
    for (uint32_t j = fn.pred_off[b]; j < fn.pred_off[b + 1]; ++j) {
      const auto pred = static_cast<uint32_t>(fn.pred_src[j]);
      if (!fn.cfg.reachable_mask[pred]) continue;
      if (arm >= phi.phi_cnt) return kNoVal;
      const PhiArg& arg = fn.phi_args[phi.phi_off + arm++];
      if (arg.pred_blk != pred || arg.val >= ni) return kNoVal;
      const IrInst& value = fn.insts[arg.val];
      // REG-SCCP-EDGE: the 42 written on the fallthrough cannot also reach
      // the direct edge. Reject swapped sources even if their IDs are valid.
      if (!fn.dominates(value.block, pred) || value.dead ||
          value.reg_class != REG_CLASS_GP || value.width != phi.width ||
          (value.op != OP_CONST && value.op != OP_PHI)) return kNoVal;
      // REG-SCCP-EDGE: mov x0,99; cbz x8,join; mov x0,42; join: ret
      // with x8=1 executes the predecessor of the 99 arm but not that edge.
      // With unknown x8 both arms matter and their disagreement must survive.
      if (!edge_live(arg.pred_blk, b)) continue;
      const uint32_t id = fact[arg.val];
      if (id == kNoVal || (result != kNoVal && fn.insts[result].imm != fn.insts[id].imm))
        return kNoVal;
      result = id;
    }
    return arm == phi.phi_cnt ? result : kNoVal;
  };

  for (uint32_t head = 0; head < tail; ++head) {
    const uint32_t b = queue[head];
    const uint32_t begin = fn.succ_off[b], end = fn.succ_off[b + 1];
    if (end > fn.num_edges || begin > end) return false;
    if (blocks[b].target != unseen) {
      if (fn.blk_ir_off[b] > fn.blk_ir_off[b + 1] || fn.blk_ir_off[b + 1] > fn.total_blk_ir)
        return false;
      for (uint32_t k = fn.blk_ir_off[b]; k < fn.blk_ir_off[b + 1]; ++k) {
        const uint32_t id = fn.blk_ir_ids[k];
        if (id >= ni || fn.insts[id].block != b) return false;
        const IrInst& v = fn.insts[id];
        if (v.dead || v.reg_class != REG_CLASS_GP || (v.width != 32 && v.width != 64)) continue;
        if (v.op == OP_CONST && (v.width == 64 || v.imm <= 0xffffffffULL)) fact[id] = id;
        if (v.op == OP_PHI) fact[id] = meet(v, b);
      }
      const BlockTerm& t = fn.terms[b];
      // Match both actual edges. Unknown conditions, flags and switches
      // leave every successor executable. Keep the original CFG intact.
      if ((t.op == TERM_COND_ZERO || (t.op == TERM_COND_BIT && t.bit_pos < t.width)) &&
          (t.width == 32 || t.width == 64) && t.cond <= 1 &&
          t.val < ni && fact[t.val] != kNoVal && fn.dominates(fn.insts[t.val].block, b) &&
          end - begin == 2 &&
          fn.succ_dst[begin] == t.succ_true && fn.succ_dst[begin + 1] == t.succ_false) {
        blocks[b].target = takes_branch(t, fn.insts[fact[t.val]].imm) ? t.succ_true : t.succ_false;
      }
    }
    for (uint32_t e = begin; e < end; ++e) {
      const uint32_t dst = static_cast<uint32_t>(fn.succ_dst[e]);
      if (dst >= nb || !blocks[dst].pending) return false;
      if (edge_live(b, dst)) blocks[dst].target = all;
      if (!--blocks[dst].pending) queue[tail++] = dst;
    }
  }
  if (tail != fn.cfg.reach_count) return false;
  bool changed = false;
  for (uint32_t i = 0; i < ni; ++i) {
    IrInst& phi = fn.insts[i];
    if (phi.op != OP_PHI || fact[i] == kNoVal) continue;
    phi.op = OP_CONST;
    phi.imm = fn.insts[fact[i]].imm;
    phi.phi_off = phi.phi_cnt = 0;
    phi.slot = kNoVal;
    changed = true;
  }
  return changed;
}

}  // namespace hex::decompiler::ir::sccp
