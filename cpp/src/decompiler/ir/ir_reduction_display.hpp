#pragma once

#include "decompiler/ir/ir_ssa.hpp"

namespace hex::decompiler::ir::detail {

// #10308 (test_mixed_vector_returns, test_neon_frint_nan_bits): FABD V2.4S,
// V0.4S,V1.4S followed by MOV W0,#1 and RET still raises invalid for
// +inf minus +inf. These lane helpers also preserve invalid for signaling
// NaNs. Keep them independent of any scalar reduction or return bank.
inline bool neon_fp_effect(const IrInst& v) {
  return v.op == OP_NEON_INTRINSIC && (v.subop == IR_NEON_FABD ||
      (v.subop == IR_NEON_FP_UNOP && is_simd_fp_round(v.imm & 0xffu)));
}

// REG-DECLARED-FP-EFFECTS (test_fp_reduction_views). FDIV S31,S0,S1
// can raise FE_DIVBYZERO even when RET returns X0 or a later FADD in S0.
// Preserve these operations through both dead-code sweeps. The printer
// has ordered scalar helpers for one precision and signed W conversions.
inline bool ordered_fp_effect(const IrInst& v, uint8_t width) {
  return width && v.width == width &&
      (v.op == OP_FP_ADD || v.op == OP_FP_SUB || v.op == OP_FP_MUL || v.op == OP_FP_DIV ||
       (v.op == OP_FP_SCVTF && v.imm == 32u && !v.subop));
}

// REG-DECLARED-FP-EFFECTS (test_fp_reduction_views). FDIV D31,D1,D1
// and FDIV V31.4S,V1.4S,V1.4S before a float sum can raise FE_INVALID.
// Zero means no ordered arithmetic. A conflicting operation must instead
// fail validation, even if DCE later removes the conflicting definition.
inline constexpr uint8_t kUnsupportedFpEffects = 0xffu;
inline uint8_t declared_fp_effect_width(const SsaFunction& f) {
  uint8_t width = 0u;
  bool has_fabd = false;
  for (uint32_t i = 0; i < f.num_insts; ++i) {
    const auto& v = f.insts[i];
    if (v.dead || !f.cfg.reachable_mask[v.block]) continue;
    if (v.op == OP_NEON_INTRINSIC) {
      // #10308 (test_declared_gp_vector_effects): with an explicit GP
      // return, FRINT and FABD execute via their own lane helpers even
      // when no scalar operation selects an ordered reduction width.
      if (!f.ret_is_fp && neon_fp_effect(v)) continue;
      // ADD V31.4S,V1.4S,V1.4S can disappear without affecting FPSR.
      // Vector FP and saturating integer operations (QC) cannot.
      if (v.subop == IR_NEON_FADD || v.subop == IR_NEON_FMUL ||
          (v.subop >= IR_NEON_FSUB && v.subop <= IR_NEON_FP_ELEM))
        return kUnsupportedFpEffects;
      if (v.subop >= IR_NEON_TAIL_BINOP && v.subop <= IR_NEON_TAIL_SHIFT_ACC) {
        const auto op = static_cast<uint8_t>(v.imm);
        if (op == TAIL_SQDMULH || (op >= TAIL_SQADD && op <= TAIL_UQSUB) ||
            op == TAIL_SQSHRUN) return kUnsupportedFpEffects;
      }
      if (v.subop == IR_NEON_FABD) has_fabd = true;
      continue;
    }
    // FSQRT S0,S0 alone can raise FE_INVALID for -1. Reject unsupported
    // effects even when there is no ordered scalar operation in the leaf.
    if (v.op >= OP_FP_MAX && v.op <= OP_FP_RINT) return kUnsupportedFpEffects;
    if (!ir_op_is_fp(v.op) || v.op == OP_FP_MOV || v.op == OP_FP_SELECT ||
        v.op == OP_FP_ABS || v.op == OP_FP_NEG) continue;
    if ((v.width != 32u && v.width != 64u) || !ordered_fp_effect(v, v.width) ||
        (width && width != v.width)) return kUnsupportedFpEffects;
    width = v.width;
  }
  // FABD has a lowering in the ordered reduction. Validation checks
  // after DCE that it still executes.
  return has_fabd && !width ? kUnsupportedFpEffects : width;
}

// REG-FP-REDUCTION-VIEWS (test_reduction_display_width, test_fp_reduction_views).
// After a vectorized sum with a scalar tail, X0 may still address the last
// chunk when S0 holds sum/count. Strict FP exceptions alone can explain the
// divide, so this selects a standalone display view, NEVER a return ABI.
inline uint8_t reduction_display_width(const SsaFunction& f) {
  if (!f.ret_abi_ambiguous || !f.has_ret_val || f.ret_is_fp || f.ret_width != 64u ||
      f.hfa_count || f.ret_gp_x1 != kNoVal || f.is_swift_abi || !f.fp_returns ||
      !f.loops.complete || !f.loops.num_loops || f.irreducible_cfg ||
      f.num_blocks > 64u || f.num_insts > 1024u || !f.phi_args) return 0u;

  // REG-FP-REDUCTION-VIEWS. A branch to a closed cycle is not the
  // empty reduction path. Require an exit for every natural loop.
  if (!f.loops.loop_exit_off) return 0u;
  for (uint32_t i = 0; i < f.loops.num_loops; ++i)
    if (f.loops.loop_exit_off[i] == f.loops.loop_exit_off[i + 1u]) return 0u;

  uint32_t base = kNoVal, count = kNoVal;
  for (uint32_t i = 0; i < f.num_insts; ++i) {
    const auto& v = f.insts[i];
    if (v.dead) {
      // REG-FP-REDUCTION-VIEWS. DCE removes FDIV S31,S6,S0 before a
      // result-only FDIV, losing FE_DIVBYZERO. A folded MOVI zero seed
      // cannot raise an FP exception. Decline other discarded FP work.
      if (ir_op_is_fp(v.op) || (v.op == OP_NEON_INTRINSIC && v.subop != IR_NEON_MOVI))
        return 0u;
      continue;
    }
    switch (v.op) {
      case OP_PARAM:
        if (v.reg_class == REG_CLASS_MEM) break;
        if (v.reg_class != REG_CLASS_GP || v.imm >= 8u) return 0u;
        if (!v.imm) base = i;
        else if (count == kNoVal) count = i;
        else return 0u;
        break;
      case OP_FP_SCVTF:
        if (v.imm != 32u || v.subop != 0u) return 0u;
        break;
      case OP_MEM_LOAD:
        if (v.reg_class != REG_CLASS_VEC || v.mem_flags != IR_MEM_FP_SIMD) return 0u;
        break;
      case OP_NEON_INTRINSIC:
        if (v.subop != IR_NEON_FABD && v.subop != IR_NEON_DUP_ELEM &&
            v.subop != IR_NEON_DUP_SCALAR) return 0u;
        break;
      case OP_CONST: case OP_ADD: case OP_SUB: case OP_AND:
      case OP_SHL: case OP_LSR: case OP_ASR: case OP_SEXT: case OP_ZEXT:
      case OP_PHI: case OP_FLAG_SUB: case OP_FLAG_TST:
      case OP_FP_MOV: case OP_FP_ADD:
      case OP_FP_DIV: case OP_FP_SUB: case OP_FP_ABS: break;
      default: return 0u; // In particular no escaped pointer, call, store or opaque effect.
    }
  }
  if (base == kNoVal || count == kNoVal) return 0u;
  auto is = [&](uint32_t id, IrOp op) {
    return id < f.num_insts && !f.insts[id].dead && f.insts[id].op == op;
  };
  auto valid_phi = [&](const IrInst& v) {
    return v.op == OP_PHI && v.phi_cnt >= 2u && v.phi_cnt <= 16u &&
        v.phi_off <= f.num_phi_args && v.phi_cnt <= f.num_phi_args - v.phi_off;
  };
  uint8_t width = 0u;
  auto zero = [&](uint32_t id) {
    return is(id, OP_FP_MOV) && f.insts[id].width == width &&
        f.insts[id].subop == FP_MOV_IMM && f.insts[id].imm == 0u;
  };

  // Follow one scalar addition chain, including horizontal adds from a
  // vector load. Require the self edge to feed this very sum to the PHI.
  // An ordinary FADD using two loads is not a reduction.
  auto loop_sum = [&](uint32_t sum) {
    const auto b = f.insts[sum].block;
    uint32_t acc = sum;
    bool loaded = false;
    for (unsigned i = 0; i < 16u && is(acc, OP_FP_ADD); ++i) {
      const auto& add = f.insts[acc];
      if (add.width != width || add.block != b) return false;
      auto lane = add.src1;
      acc = add.src0;
      if (is(lane, OP_FP_ADD) || is(lane, OP_PHI)) {
        acc = add.src1;
        lane = add.src0;
      }
      if (is(lane, OP_NEON_INTRINSIC) && f.insts[lane].subop == IR_NEON_DUP_SCALAR)
        lane = f.insts[lane].src0;
      if (is(lane, OP_NEON_INTRINSIC) && f.insts[lane].subop == IR_NEON_FABD)
        lane = f.insts[lane].src0;
      if (!is(lane, OP_MEM_LOAD) || f.insts[lane].block != b) return false;
      const auto& load = f.insts[lane];
      if (!is(load.src0, OP_PHI)) return false;
      const auto& ptr = f.insts[load.src0];
      if (!valid_phi(ptr) || ptr.block != b || ptr.phi_cnt != 2u || ptr.width != 64u) return false;
      for (unsigned k = 0; k < 2u; ++k) {
        const auto& a = f.phi_args[ptr.phi_off + k];
        if (a.pred_blk != b) {
          if (a.val != base) return false;
        } else {
          if (!is(a.val, OP_ADD)) return false;
          const auto& step = f.insts[a.val];
          if (step.src0 != load.src0 || !is(step.src1, OP_CONST) ||
              f.insts[step.src1].imm != load.mem_bytes) return false;
          loaded = true;
        }
      }
    }
    if (!loaded || !is(acc, OP_PHI)) return false;
    const auto& phi = f.insts[acc];
    if (!valid_phi(phi) || phi.block != b || phi.phi_cnt != 2u) return false;
    const auto& a = f.phi_args[phi.phi_off];
    const auto& z = f.phi_args[phi.phi_off + 1u];
    return (a.pred_blk == b && a.val == sum && z.pred_blk != b && zero(z.val)) ||
           (z.pred_blk == b && z.val == sum && a.pred_blk != b && zero(a.val));
  };
  // Match the tail load on the SAME incoming edge as the cursor. A load
  // on a sibling edge, or a discarded load before the FADD, is insufficient.
  auto tail = [&](uint32_t gp, uint32_t sum, uint32_t pred) {
    const auto& add = f.insts[sum];
    if (add.block != pred) return false;
    auto lane = add.src1;
    if (is(lane, OP_FP_ABS) && is(f.insts[lane].src0, OP_FP_SUB))
      lane = f.insts[f.insts[lane].src0].src0;
    if (!is(lane, OP_MEM_LOAD) || f.insts[lane].block != pred || f.insts[lane].width != width)
      return false;
    const auto addr = f.insts[lane].src0;
    // Before the cursor is advanced, the first remainder element may
    // use an indexed load while the GP result still holds the base.
    const auto index = gp == base ? addr : gp;
    if (!is(index, OP_ADD)) return false;
    const auto& ptr = f.insts[index];
    if (ptr.src0 != base || ptr.width != 64u || !is(ptr.src1, OP_SHL)) return false;
    const auto shift = f.insts[ptr.src1].src1;
    if (!is(shift, OP_CONST) || f.insts[shift].imm != (width == 32u ? 2u : 3u)) return false;
    return addr == index || (is(addr, OP_ADD) && f.insts[addr].width == 64u &&
           f.insts[addr].src0 == index && is(f.insts[addr].src1, OP_CONST));
  };

  uint32_t divisor = kNoVal;
  bool reduced = false;
  for (uint32_t b = 0; b < f.num_blocks; ++b) {
    if (!f.cfg.reachable_mask[b]) continue;
    const auto& t = f.terms[b];
    if (t.op >= TERM_BR && t.op <= TERM_COND_BIT) continue;
    const auto& fp = f.fp_returns[b];
    if (t.op != TERM_RET || fp.count != 1u || (fp.width != 32u && fp.width != 64u) ||
        (width && fp.width != width) || !is(fp.ids[0], OP_FP_DIV)) return 0u;
    width = fp.width;
    const auto& div = f.insts[fp.ids[0]];
    if (div.block != b || div.width != width || div.use_count != 1u ||
        (divisor != kNoVal && divisor != div.src1)) return 0u;
    divisor = div.src1;
    if (!is(divisor, OP_FP_SCVTF) ||
        f.insts[divisor].src0 != count || f.insts[divisor].width != width) return 0u;
    if (zero(div.src0) && t.val == base) continue;
    if (!is(t.val, OP_PHI) || !is(div.src0, OP_PHI)) return 0u;
    const auto& gp = f.insts[t.val];
    const auto& sums = f.insts[div.src0];
    if (!valid_phi(gp) || !valid_phi(sums) || gp.block != b || sums.block != b ||
        gp.phi_cnt != sums.phi_cnt || gp.width != 64u || gp.use_count != 1u) return 0u;
    uint32_t loop = kNoVal;
    bool cursor = false;
    for (uint32_t k = 0; k < gp.phi_cnt; ++k) {
      const auto& g = f.phi_args[gp.phi_off + k];
      const auto& s = f.phi_args[sums.phi_off + k];
      if (g.pred_blk != s.pred_blk || !is(s.val, OP_FP_ADD) || f.insts[s.val].width != width)
        return 0u;
      if (g.val == base && loop_sum(s.val)) {
        if (loop != kNoVal && loop != s.val) return 0u;
        loop = s.val;
      } else if (tail(g.val, s.val, g.pred_blk)) cursor |= g.val != base;
      else return 0u;
    }
    if (loop == kNoVal || !cursor) return 0u;
    // REG-FP-REDUCTION-VIEWS. FADD S0,S2,S1 on the tail edge can read
    // the right load while discarding the sum. Every tail must extend the
    // same reduction, possibly seeded with zero on a short-input path.
    for (uint32_t k = 0; k < sums.phi_cnt; ++k) {
      auto id = f.phi_args[sums.phi_off + k].val;
      for (uint32_t n = 0; n < sums.phi_cnt && id != loop && is(id, OP_FP_ADD); ++n) {
        bool known = false;
        for (uint32_t j = 0; j < sums.phi_cnt; ++j)
          known |= f.phi_args[sums.phi_off + j].val == id;
        if (!known) return 0u;
        id = f.insts[id].src0;
      }
      if (id == loop) continue;
      if (!is(id, OP_PHI) || !valid_phi(f.insts[id])) return 0u;
      const auto& seed = f.insts[id];
      bool from_loop = false;
      for (uint32_t j = 0; j < seed.phi_cnt; ++j) {
        const auto v = f.phi_args[seed.phi_off + j].val;
        if (v == loop) from_loop = true;
        else if (!zero(v)) return 0u;
      }
      if (!from_loop) return 0u;
    }
    reduced = true;
  }
  return reduced ? width : 0u;
}

}  // namespace hex::decompiler::ir::detail
