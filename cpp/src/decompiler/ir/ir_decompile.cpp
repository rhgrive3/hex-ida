#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/elf_display_printf.hpp"
#include "decompiler/ir/arm64_dispatch.hpp"

#include "decompiler/ir/ir_call_abi.hpp"
#include "decompiler/ir/ir_ctype_bridge.hpp"
#include "decompiler/ir/ir_objc_swift.hpp"
#include "decompiler/ir/ir_nullable_allocator_return.hpp"
#include "decompiler/ir/ir_reduction_display.hpp"
#include "decompiler/ir/ir_library_inputs.hpp"
#include "decompiler/ir/ir_fresh_return.hpp"
#include "decompiler/ir/ir_sp_analysis.hpp"
#include "decompiler/known_call_sigs_table.hpp"

namespace hex::decompiler::ir {

namespace {

static constexpr uint32_t kMaxIrV2Words = kMaxSsaWords;
static constexpr uint32_t kMaxAstWalkDepth = 128u;

// #10016, test_joined_call_results_q_copy and test_joined_checked_x1_pair.
// The frame planner must mirror each live definition to its result register.
struct JoinedReturnWrites {
  uint64_t physical_error_test = 0u;
  bool tagged_x0 = false;
  uint64_t saved_error_call = 0u;
  bool nullable_global = false;
  bool scalar_bank = false;
  uint32_t paired_x1 = kNoVal;
  uint32_t updated_x0 = kNoVal;
  uint32_t restore_x1_call = kNoVal;
  uint32_t stack_q = kNoVal;
  uint32_t nullable_x0 = kNoVal;
  uint32_t copy_cursor = kNoVal;
  bool saw_cursor_store = false;
  bool scalar_selection = false;
  bool saw_x0_zero = false;
  bool byte_loop = false;
  uint32_t lane_count = 0u;
  static constexpr uint32_t kLaneCapacity = 128u;
  uint32_t lanes[kLaneCapacity]{};
  static constexpr uint32_t kCapacity = 16u;
  // #10016 (2180), test_resume_swift_error_carrier. A bare SSA id
  // silently lost its Q0 mirror when the D/Q tags were added.
  struct Write { uint32_t id; uint8_t tag; };
  Write writes[kCapacity];
  bool append(uint32_t id, uint8_t tag) {
    if (count >= kCapacity || !tag) return false;
    writes[count++] = {id, tag};
    return true;
  }
  uint32_t count = 0u;
};

// Every incoming definition of the comparison target must be a
// computed scalar, never the unwritten preserved register itself.
static bool scalar_selection_compare(const SsaFunction& fn, uint32_t load,
                                     uint64_t pc, uint32_t reg) {
  auto defined = [&](uint32_t id) {
    if (id >= fn.num_insts) return false;
    const auto& v = fn.insts[id];
    const auto off = v.pc - fn.base_addr;
    return !v.dead && v.width == 32u && v.reg_class == REG_CLASS_VEC &&
        (v.op == OP_MEM_LOAD || v.op == OP_FP_MADD) &&
        !(off % 4u) && off / 4u < fn.word_count && fn.dec[off / 4u].rd == reg;
  };
  for (uint32_t i = load + 1u; i < fn.num_insts; ++i) {
    const auto& cmp = fn.insts[i];
    if (cmp.dead || cmp.op != OP_FP_CMP || cmp.pc != pc || cmp.src1 != load ||
        cmp.src0 >= fn.num_insts) continue;
    if (defined(cmp.src0)) return true;
    const auto& p = fn.insts[cmp.src0];
    if (p.dead || p.op != OP_PHI || !p.phi_cnt || !fn.phi_args ||
        p.phi_off > fn.num_phi_args || p.phi_cnt > fn.num_phi_args - p.phi_off)
      return false;
    for (uint32_t j = 0u; j < p.phi_cnt; ++j)
      if (!defined(fn.phi_args[p.phi_off + j].val)) return false;
    return true;
  }
  return false;
}

// #10016, test_joined_scalar_selection. The recurrence consumes an
// initialized S value or its own prior result through a two-input PHI.
// No implicit entry, callee-saved or call-clobbered scalar may feed it.
static bool joined_scalar_inputs(const SsaFunction& fn, const JoinedReturnWrites& w) {
  auto mirrored = [&](uint32_t id, uint8_t tag) {
    for (uint32_t k = 0u; k < w.count; ++k)
      if (w.writes[k].id == id && w.writes[k].tag == tag) return true;
    return false;
  };
  for (uint32_t i = 0u; i < w.count; ++i) {
    const auto tag = w.writes[i].tag;
    if (tag < 0x60u || tag > 0x62u) return false;
    const auto& ins = fn.insts[w.writes[i].id];
    if (ins.op == OP_MEM_LOAD) continue;  // Address already checked.
    if (ins.op == OP_FP_MOV) {
      if (ins.subop == FP_MOV_IMM) continue;
      // GP bit construction must be a direct call result shifted and
      // masked with constants before the exponent is inserted.
      uint32_t id = ins.src0;
      const IrOp ops[] = {OP_OR, OP_AND, OP_LSR};
      for (auto op : ops) {
        if (id >= fn.num_insts) return false;
        const auto& v = fn.insts[id];
        if (v.dead || v.op != op || v.src1 >= fn.num_insts ||
            fn.insts[v.src1].op != OP_CONST) return false;
        id = v.src0;
      }
      if (id >= fn.num_insts || fn.insts[id].dead || fn.insts[id].op != OP_CALL) return false;
      continue;
    }
    if (!mirrored(ins.src1, static_cast<uint8_t>(tag + 1u))) return false;
    if (mirrored(ins.src0, tag)) continue;
    if (ins.src0 >= fn.num_insts || !fn.phi_args) return false;
    const auto& p = fn.insts[ins.src0];
    if (p.dead || p.op != OP_PHI || p.reg_class != REG_CLASS_VEC || p.phi_cnt != 2u ||
        p.phi_off > fn.num_phi_args || fn.num_phi_args - p.phi_off < 2u) return false;
    const auto first = fn.phi_args[p.phi_off].val;
    const auto second = fn.phi_args[p.phi_off + 1u].val;
    if (first == second || (first != w.writes[i].id && second != w.writes[i].id) ||
        !mirrored(first, tag) || !mirrored(second, tag)) return false;
  }
  return true;
}

// #10016 (2421, 2615), test_joined_stack_s_pair. The only RET block
// begins with LDP S0,S1,[sp,#off], followed only by frame restores. A
// dominating full-width store must initialize the slot before that block.
// The frame planner independently checks SP balance and saved registers.
static uint16_t joined_stack_s_pair(const SsaFunction& fn) {
  if (!fn.cfg.dom_tin || !fn.cfg.dom_tout || !fn.cfg.reachable_mask ||
      !fn.word_count || !fn.dec || fn.dec[0].kind != DEC_SP_ADD_IMM || fn.dec[0].imm_s >= 0)
    return 0u;
  uint32_t ret = fn.num_blocks;
  for (uint32_t b = 0; b < fn.num_blocks; ++b) {
    if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
    if (ret != fn.num_blocks) return 0u;
    ret = b;
  }
  if (ret == fn.num_blocks) return 0u;
  const uint32_t start = fn.blk_start[ret], end = fn.blk_end[ret];
  if (end < start + 4u || end > fn.word_count) return 0u;
  const auto& pair = fn.dec[start];
  if (pair.kind != DEC_LDP || pair.width != 32u || pair.flags != DEC_FLAG_FP_SIMD ||
      pair.rd != 0u || pair.rm != 1u || pair.rn != 31u || pair.subop ||
      pair.addr_mode != ADDR_SIGNED_OFFSET || pair.imm_s <= 0 || pair.imm_s % 8)
    return 0u;
  for (uint32_t i = start + 1u; i < end - 2u; ++i) {
    const auto& restore = fn.dec[i];
    if (restore.kind != DEC_LDP || restore.flags || restore.subop ||
        restore.rn != 31u || restore.width != 64u || restore.addr_mode != ADDR_SIGNED_OFFSET ||
        restore.rd < 19u || restore.rm < 19u || restore.imm_s < pair.imm_s + 8)
      return 0u;
  }
  if (fn.dec[end - 1u].kind != DEC_RET || fn.dec[end - 2u].kind != DEC_SP_ADD_IMM ||
      fn.dec[end - 2u].imm_s != -fn.dec[0].imm_s) return 0u;
  // The initializer and the reload must use the same physical SP.
  for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
    if (!fn.cfg.reachable_mask[b] || b == ret) continue;
    for (uint32_t i = fn.blk_start[b]; i < fn.blk_end[b]; ++i) {
      const auto& d = fn.dec[i];
      if ((i && d.kind == DEC_SP_ADD_IMM) || d.kind == DEC_SP_FROM_FP ||
          (d.rn == 31u && (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX)))
        return 0u;
    }
  }
  for (uint32_t k = 0; k < fn.num_insts; ++k) {
    const auto& st = fn.insts[k];
    if (st.dead || st.op != OP_MEM_STORE || st.width != 64u ||
        st.block == ret || !fn.dominates(st.block, ret)) continue;
    const uint64_t offset = st.pc - fn.base_addr;
    if (offset % 4u || offset / 4u >= fn.word_count) continue;
    const auto& init = fn.dec[offset / 4u];
    if (init.kind == DEC_MEM_STORE && init.rn == 31u && !init.flags &&
        init.rd == 31u && init.width == 64u && init.addr_mode == ADDR_UNSIGNED_OFFSET &&
        init.imm_s == pair.imm_s) return static_cast<uint16_t>(pair.imm_s);
  }
  return 0u;
}

// #10016 (2266), test_joined_scalar_bank. A skipped dispatch can
// expose four earlier scalar writes. A taken dispatch replaces the bank.
// For each lane, walk backwards to its last write or call on every path.
// Only a live, zero-extending write already mirrored by the frame planner
// proves a local result. A dead load or an untracked PHI is insufficient.
static bool verified_scalar_bank(hex::Arena& scratch, const SsaFunction& fn,
                                 const SsaCallAbiTable& table) {
  if (!table.resume_x8_general || table.resume_stack_receiver || !table.resume_fp_pair_count ||
      !table.resume_writes || table.resume_inst_count != fn.num_insts ||
      !fn.blk_ir_off || !fn.blk_ir_ids || !fn.blk_ir_cnt) return false;
  hex::ArenaScope scope(scratch);
  auto* seen = hex::arena_alloc_zeroed<uint8_t>(scratch, fn.num_blocks);
  auto* work = scratch.alloc<uint32_t>(fn.num_blocks);
  if (!seen || !work) return false;
  for (uint32_t r = 0u; r < 4u; ++r) {
    uint32_t wt = 0u;
    auto enqueue = [&](uint32_t b) {
      if (fn.cfg.reachable_mask[b] && !(seen[b] & (1u << r))) {
        seen[b] |= static_cast<uint8_t>(1u << r);
        work[wt++] = b;
      }
    };
    for (uint32_t b = 0u; b < fn.num_blocks; ++b)
      if (fn.terms[b].op == TERM_RET) enqueue(b);
    bool mirrored = false;
    for (uint32_t h = 0u; h < wt; ++h) {
      const uint32_t b = work[h];
      bool found = false;
      for (uint32_t j = fn.blk_end[b]; j > fn.blk_start[b]; --j) {
        const auto& d = fn.dec[j - 1u];
        if (d.kind == DEC_BL || d.kind == DEC_BLR) { found = true; break; }
        if (d.flags != DEC_FLAG_FP_SIMD || d.rd != r || d.kind == DEC_MEM_STORE ||
            d.kind == DEC_FP_CMP || d.kind == DEC_STP) continue;
        if (d.width != 32u) return false;
        for (uint32_t k = 0u; k < fn.blk_ir_cnt[b]; ++k) {
          const uint32_t id = fn.blk_ir_ids[fn.blk_ir_off[b] + k];
          if (id >= fn.num_insts || table.resume_writes[id] != (0x60u | r)) continue;
          const auto& v = fn.insts[id];
          if (v.dead || v.pc != d.pc || v.reg_class != REG_CLASS_VEC || v.width != 32u) continue;
          found = (v.op == OP_MEM_LOAD && d.kind == DEC_MEM_LOAD) ||
                  (v.op == OP_FP_MOV && d.kind == DEC_FP_MOV && d.subop == FP_MOV_IMM) ||
                  (v.op == OP_FP_SELECT && d.kind == DEC_FP_CSEL);
          if (found) break;
        }
        if (!found) return false;
        mirrored = true;
        break;
      }
      if (found) continue;
      if (!b) return false;
      for (uint32_t p = fn.pred_off[b]; p < fn.pred_off[b + 1u]; ++p) {
        const auto pred = static_cast<uint32_t>(fn.pred_src[p]);
        if (pred >= fn.num_blocks) return false;
        enqueue(pred);
      }
    }
    if (!mirrored) return false;
  }
  return true;
}

// #10016, test_opaque_joined_result (2340), test_joined_call_results_r14_h3_h1a.
// After either constructor, optional releases may replace the result. Walk every
// reachable path backwards from RET to its last BL using an arena-backed worklist
// and visited array (zero bit-shifts on block indices, UB-free for >64 blocks and
// >32 calls). A skip edge may preserve that BL's result, but cannot invent one from
// an incoming register or alter X0:X1, Q0..Q3 without an explicit SSA X0 or
// Q write-site restoration plan. Only the frame planner can authorize restores.
static bool joined_call_results(hex::Arena& scratch_arena, const SsaFunction& fn,
                                bool* out_has_blr = nullptr,
                                bool* out_replaces_x0 = nullptr,
                                bool* out_reaches_entry = nullptr,
                                bool* out_has_early_ret = nullptr,
                                bool* out_has_bare_x0_load = nullptr,
                                JoinedReturnWrites* joined_writes = nullptr,
                                uint16_t s_pair = 0u) {
  if (out_has_blr) *out_has_blr = false;
  if (out_replaces_x0) *out_replaces_x0 = false;
  if (out_reaches_entry) *out_reaches_entry = false;
  if (out_has_early_ret) *out_has_early_ret = false;
  if (out_has_bare_x0_load) *out_has_bare_x0_load = false;
  if (fn.num_blocks < 1u || !fn.cfg.reachable_mask ||
      !fn.terms || !fn.blk_start || !fn.blk_end || !fn.pred_off || !fn.pred_src ||
      !fn.dec || fn.num_call_snaps < 1u) return false;
  hex::ArenaScope scope(scratch_arena);
  uint8_t* seen = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, fn.num_blocks);
  uint8_t* pre_prol_guard = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, fn.num_blocks);
  uint32_t* work = scratch_arena.alloc<uint32_t>(fn.num_blocks);
  if (!seen || !pre_prol_guard || !work) return false;
  // #10016 (R16 Role R, test_joined_call_results_r16_r_early_ret):
  // Identify shrink-wrapped pre-prologue guard blocks starting at block 0 whose
  // only instructions are non-writeback scratch loads (x8..x15 from x0..x15,
  // non-FP, non-SP) and conditional branches targeting a bare DEC_RET directly.
  // Such paths never touch x0..x7, v0..v7, sp, or callee-saved regs; under
  // resume_x8_general (which snapshots entry x0..x7, q0..q7 into hex_bank and
  // restores x0, x1, q0..q3 on 0-call return), early return preserves all
  // return registers bit-exactly. Post-prologue call-free skips remain rejected.
  if (out_has_early_ret) {
    uint32_t cur = 0u;
    while (cur < fn.num_blocks && fn.cfg.reachable_mask[cur] && !pre_prol_guard[cur]) {
      const uint32_t bs = fn.blk_start[cur], be = fn.blk_end[cur];
      if (bs >= be || be > fn.word_count) break;
      bool ok_guard = true;
      bool has_ret_branch = false;
      for (uint32_t i = bs; i < be; ++i) {
        const auto& d = fn.dec[i];
        if (d.kind == DEC_MEM_LOAD) {
          const bool ok_mode = (d.addr_mode == ADDR_UNSIGNED_OFFSET || d.addr_mode == ADDR_UNSCALED);
          if (d.flags || !ok_mode || d.rn >= 16u || d.rd < 8u || d.rd > 15u) {
            ok_guard = false;
            break;
          }
        } else if (d.kind == DEC_CBZ || d.kind == DEC_CBNZ ||
                   d.kind == DEC_TBZ || d.kind == DEC_TBNZ) {
          if (i + 1u != be || d.rd >= 16u || d.target_idx >= fn.word_count ||
              fn.dec[d.target_idx].kind != DEC_RET || fn.dec[d.target_idx].rn != 30u) {
            ok_guard = false;
            break;
          }
          has_ret_branch = true;
        } else {
          ok_guard = false;
          break;
        }
      }
      if (!ok_guard || !has_ret_branch) break;
      pre_prol_guard[cur] = 1u;
      uint32_t next_blk = fn.num_blocks;
      for (uint32_t nb = 0u; nb < fn.num_blocks; ++nb) {
        if (fn.blk_start[nb] == be) { next_blk = nb; break; }
      }
      cur = next_blk;
    }
  }
  uint32_t wh = 0u, wt = 0u;
  for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
    if (fn.cfg.reachable_mask[b] && fn.terms[b].op == TERM_RET) {
      seen[b] = 1u;
      work[wt++] = b;
    }
  }
  // #10016 (R16 Role L, test_joined_call_results_r16_l_proven_base):
  // Prove that a non-SP/FP callee-saved base register (x19..x28) for a
  // post-call 64-bit GP load into X0 (e.g. 2399 `ldr x0, [x19, #24]`,
  // 4354 `ldr x0, [x19, #6040]`, 2494 `ldr x0, [x20]`) has a complete
  // in-function SSA provenance with no unwritten OP_CALLEE_SAVED or
  // OP_CALL_CLOBBER root (preserving R15 Neg 6 unwritten-x19 rejection).
  auto has_proven_load_base = [&](uint32_t blk, uint64_t load_pc,
                                 uint32_t* q_id = nullptr, uint32_t vec_width = 128u,
                                 uint32_t* gp_id = nullptr, bool cursor = false) -> bool {
    uint32_t load_id = kNoVal;
    for (uint32_t k = 0u; k < fn.num_insts; ++k) {
      const auto& ins = fn.insts[k];
      if (cursor && q_id && *q_id != kNoVal && k != *q_id) continue;
      if (!ins.dead && ins.block == blk && ins.pc == load_pc &&
          ins.op == OP_MEM_LOAD &&
          ins.reg_class == (q_id ? REG_CLASS_VEC : REG_CLASS_GP) &&
          ins.width == (q_id ? vec_width : 64u)) {
        if (load_id != kNoVal) return false;
        load_id = k;
      }
    }
    if (load_id == kNoVal) return false;
    if (q_id) *q_id = load_id;
    if (gp_id) *gp_id = load_id;
    const uint32_t addr_id = fn.insts[load_id].src0;
    if (addr_id >= fn.num_insts) return false;
    // #10016 (3218), test_joined_nullable_stack_copy. Only the frame
    // base itself can supply this Q load. Verify the same offset against
    // the ABI planner's X8 result location after call materialization.
    if (q_id && vec_width == 128u && joined_writes && !cursor) {
      const auto& addr = fn.insts[addr_id];
      if (!addr.dead && addr.reg_class == REG_CLASS_SP && addr.op == OP_ADD &&
          addr.src0 < fn.num_insts && addr.src1 < fn.num_insts) {
        const auto& base = fn.insts[addr.src0];
        const auto& off = fn.insts[addr.src1];
        if (base.op != OP_PARAM || base.reg_class != REG_CLASS_SP ||
            off.op != OP_CONST || joined_writes->stack_q != kNoVal) return false;
        joined_writes->stack_q = load_id;
        return true;
      }
    }
    uint32_t q[64];
    uint32_t vis[64];
    uint32_t qh = 0u, qt = 0u, vc = 0u;
    auto push = [&](uint32_t v) -> bool {
      if (v >= fn.num_insts || fn.insts[v].dead) return false;
      for (uint32_t vi = 0u; vi < vc; ++vi)
        if (vis[vi] == v) return true;
      if (vc >= 64u || qt >= 64u) return false;
      vis[vc++] = v;
      q[qt++] = v;
      return true;
    };
    const bool scalar_index = cursor && q_id && vec_width == 32u;
    if (!push(addr_id)) return false;
    while (qh < qt) {
      const uint32_t v = q[qh++];
      const auto& ins = fn.insts[v];
      switch (ins.op) {
        case OP_CALLEE_SAVED:
        case OP_CALL_CLOBBER:
        case OP_NOP:
          return false;
        case OP_PARAM:
          if (q_id && ins.reg_class != REG_CLASS_GP) return false;
          if (ins.reg_class == REG_CLASS_GP && ins.imm > 7u) return false;
          break;
        case OP_CONST:
        case OP_ADDR_GLOBAL:
        case OP_CALL:
        case OP_ICALL:
          break;
        case OP_MEM_LOAD:
        case OP_LOAD:
        case OP_ATOMIC_LOAD:
        case OP_COPY:
        case OP_SEXT:
        case OP_ZEXT:
          if (!push(ins.src0)) return false;
          break;
        case OP_AND:
          if (!cursor || ins.src1 >= fn.num_insts || fn.insts[ins.src1].op != OP_CONST ||
              !push(ins.src0)) return false;
          break;
        case OP_SHL:
          if (!q_id || ins.src1 >= fn.num_insts ||
              fn.insts[ins.src1].op != OP_CONST || (fn.insts[ins.src1].imm != (cursor ? 3u : 4u) &&
              !(scalar_index && fn.insts[ins.src1].imm == 2u)))
            return false;  // Pointer-table index or full Q element index.
          [[fallthrough]];
        case OP_ADD:
        case OP_SUB:
          if (!push(ins.src0) || !push(ins.src1)) return false;
          break;
        case OP_PHI: {
          // #10016 (3040), test_joined_double_copy. For an advancing
          // cursor, visit both the initial address and the loop update.
          if (q_id && ((!cursor && vec_width != 64u) ||
                       (ins.phi_cnt != 2u && !(scalar_index && ins.phi_cnt <= 4u)) ||
                       ins.reg_class != REG_CLASS_GP || ins.width != 64u))
            return false;
          if (ins.phi_cnt == 0u || !fn.phi_args || ins.phi_off > fn.num_phi_args ||
              ins.phi_cnt > fn.num_phi_args - ins.phi_off) return false;
          for (uint32_t pi = 0u; pi < ins.phi_cnt; ++pi) {
            if (!push(fn.phi_args[ins.phi_off + pi].val)) return false;
          }
          break;
        }
        case OP_SELECT:
          if (q_id) {
            if (!scalar_index || ins.src0 >= fn.num_insts) return false;
            const auto& flag = fn.insts[ins.src0];
            if (flag.dead || flag.op != OP_FLAG_SUB || !push(flag.src0) ||
                !push(flag.src1)) return false;
          }
          if (!push(ins.src1) || !push(ins.src2)) return false;
          break;
        default:
          return false;
      }
    }
    return true;
  };
  // #10016, test_resume_swift_error_carrier. A guarded BLR can
  // return an error in X21 while Q0 is restored from a private slot.
  // Mirror the actual live reload, including on the no-more-calls edge.
  auto prove_error_reload = [&](uint32_t b, uint32_t i) {
    if (!joined_writes || joined_writes->physical_error_test ||
        joined_writes->count >= JoinedReturnWrites::kCapacity || fn.num_blocks != 4u ||
        i < fn.blk_start[b] + 2u || i + 2u != fn.blk_end[b] || i + 2u >= fn.word_count)
      return false;
    const auto& save = fn.dec[i - 2u];
    const auto& call = fn.dec[i - 1u];
    const auto& load = fn.dec[i];
    const auto& test = fn.dec[i + 1u];
    const auto& spill = fn.dec[i + 2u];
    auto local_q0 = [](const auto& d) {
      return d.width == 128u && d.flags == DEC_FLAG_FP_SIMD && d.rd == 0u &&
          d.rn == 31u && d.addr_mode == ADDR_UNSIGNED_OFFSET;
    };
    if (save.kind != DEC_MEM_STORE || !local_q0(save) || !local_q0(load) ||
        save.imm_s != load.imm_s || call.kind != DEC_BLR || call.flags ||
        call.width != 64u || call.rn < 8u || call.rn > 15u ||
        test.kind != DEC_CBNZ || test.width != 64u || test.rd != 21u || !test.pc ||
        test.target_idx <= i + 2u || test.target_idx >= fn.word_count ||
        spill.kind != DEC_MEM_STORE || !local_q0(spill) || spill.imm_s == save.imm_s)
      return false;
    for (uint32_t j = 0u; j < fn.word_count; ++j) {
      if (j == i + 1u) continue;
      const auto& d = fn.dec[j];
      if (d.rd == 21u || d.rn == 21u || d.rm == 21u || d.ra == 21u) return false;
    }
    uint32_t id = kNoVal;
    for (uint32_t k = 0u; k < fn.num_insts; ++k) {
      const auto& v = fn.insts[k];
      if (v.dead || v.block != b || v.pc != load.pc || v.op != OP_MEM_LOAD) continue;
      if (id != kNoVal || v.width != 128u || v.reg_class != REG_CLASS_VEC) return false;
      id = k;
    }
    if (id == kNoVal) return false;
    if (!joined_writes->append(id, 0x40u)) return false;
    joined_writes->physical_error_test = test.pc;
    return true;
  };
  uint32_t sources = 0u;
  bool hit_entry = false;
  bool saw_early_ret = false;
  bool saw_blr = false;
  const auto cursor_id = joined_writes ? joined_copy_cursor(fn) : kNoVal;
  // #10016 (4415 vs 2266). Indexed selections require the complete
  // recurrence proof, including ADD with a sign-extended scaled index.
  bool indexed_selection = false;
  // #10016 (4618). The byte-loop proof tracks vector unpacking
  // independently of the scalar selection and dispatch paths.
  bool unpacks_bytes = false;
  for (uint32_t k = 0u; k < fn.word_count; ++k)
    if (fn.dec[k].kind == DEC_SIMD_BINOP && fn.dec[k].subop == SIMD_UZP1)
      unpacks_bytes = true;
  for (uint32_t k = 0u; k < fn.word_count; ++k)
    if (fn.dec[k].kind == DEC_ADD_EXT && fn.dec[k].subop == 6u && fn.dec[k].aux == 3u)
      indexed_selection = true;
  bool saw_scalar_write = false, saw_selection = false, saw_scale = false;
  bool saw_bare_x0_load = false;
  bool saw_w0_literal = false;
  bool saw_x0_load = false;
  bool all_x0_tagged = true;
  bool saw_entry_field_compare = false;
  bool saw_checked_reload = false;
  bool all_field_loads_guarded = true;
  while (wh < wt) {
    const uint32_t b = work[wh++];
    bool found = false;
    uint32_t pending_q_reads = 0u;
    for (uint32_t i = fn.blk_end[b]; i > fn.blk_start[b]; --i) {
      const auto& d = fn.dec[i - 1u];
      // #10016 (R15 Role B, test_joined_call_results_r15_b_m1):
      // Strictly admit plain 64-bit scratch-register DEC_BLR (x8..x15, flags==0);
      // reject x0..x7, x16..x18, callee-saved x19..x28, x29/x30/xzr, and PAC.
      const bool ok_blr = d.kind == DEC_BLR && !d.flags && d.width == 64u &&
                          d.rn >= 8u && d.rn <= 15u;
      // #10016, test_resume_swift_error_carrier. A nonvolatile target
      // must be a proven pointer load followed by a captured error.
      // Confirm the full transfer and saved-register plan after SSA binding.
      bool saved_blr = false;
      if (joined_writes && !joined_writes->saved_error_call && d.kind == DEC_BLR &&
          !d.flags && d.width == 64u && d.rn >= 19u && d.rn <= 28u && d.rn != 20u && d.rn != 21u && d.pc &&
          i + 1u < fn.word_count && fn.dec[i].kind == DEC_LOGIC_REG &&
          fn.dec[i].rm == 21u && fn.dec[i + 1u].kind == DEC_CBNZ && fn.dec[i + 1u].rd == 21u) {
        for (uint32_t j = 0u; j < fn.num_insts; ++j) {
          const auto& invoke = fn.insts[j];
          if (invoke.dead || invoke.op != OP_ICALL || invoke.pc != d.pc || invoke.src0 >= j)
            continue;
          const auto& target = fn.insts[invoke.src0];
          const uint64_t offset = target.pc - fn.base_addr;
          if (target.block == b && target.op == OP_MEM_LOAD && target.width == 64u &&
              target.mem_bytes == 8u && !(offset % 4u) && offset / 4u < i - 1u &&
              fn.dec[offset / 4u].rd == d.rn && has_proven_load_base(b, target.pc)) {
            saved_blr = true;
            joined_writes->saved_error_call = d.pc;
          }
        }
      }
      if (d.kind == DEC_BL || ok_blr || saved_blr) {
        if (ok_blr || saved_blr) {
          saw_blr = true;
          if (out_has_blr) *out_has_blr = true;
        }
        ++sources;
        found = true;
        break;
      }
      // #10016: the final S pair clears the entire V0,V1 registers.
      // Only allow earlier operations confined to these two destinations,
      // with no GP writeback or changes to the other return registers.
      if (s_pair && d.flags == DEC_FLAG_FP_SIMD && d.rd < 2u) {
        if (d.kind == DEC_LDP && fn.terms[b].op == TERM_RET &&
            i - 1u == fn.blk_start[b]) continue;
        if (d.kind == DEC_MEM_LOAD && d.addr_mode == ADDR_UNSIGNED_OFFSET &&
            (d.width == 32u || d.width == 64u)) continue;
        if ((d.kind == DEC_FP_MOV && d.subop == FP_MOV_IMM) ||
            (d.kind == DEC_FP_BINOP && d.subop == FP_MUL) ||
            (d.kind == DEC_SIMD_BINOP && (d.subop == SIMD_FADD || d.subop == SIMD_FSUB)) ||
            (d.kind == DEC_SIMD_STRUCT_LDST && d.subop == SIMD_STRUCT_SINGLE &&
             d.addr_mode == ADDR_NONE && (d.aux & 0x80u))) continue;
      }
      // #10016, test_joined_scalar_bank. Defer these S-register
      // definitions to verified_scalar_bank after ABI planning. Exclude
      // all load writebacks and pair writes to possible return lanes.
      if (!unpacks_bytes && !indexed_selection && joined_writes && !s_pair && d.flags == DEC_FLAG_FP_SIMD &&
          d.width == 32u && d.rd <= 15u &&
          ((d.kind == DEC_MEM_LOAD && d.addr_mode == ADDR_UNSIGNED_OFFSET &&
            (d.rn != 31u || d.rd < 8u)) ||
           (d.kind == DEC_LDP && !d.subop && d.addr_mode == ADDR_SIGNED_OFFSET &&
            d.rd >= 8u && d.rm >= 8u && d.rm <= 15u) ||
           (d.kind == DEC_FP_MOV && d.subop == FP_MOV_IMM) ||
           (d.kind == DEC_FP_UNOP && d.subop == FP_NEG && d.rd >= 8u) ||
           (d.kind == DEC_FP_BINOP && d.subop <= FP_SUB) || d.kind == DEC_FP_CSEL)) {
        joined_writes->scalar_bank = true;
        continue;
      }
      // #10016 (4415), test_joined_scalar_selection. All scalar
      // assignments in the weighted selection must remain live. The
      // final load feeds a compare against a preserved scalar. Each
      // executed write clears the other 96 bits of its result register.
      if (!unpacks_bytes && indexed_selection && joined_writes && d.width == 32u && d.flags == DEC_FLAG_FP_SIMD && d.rd <= 2u &&
          (d.kind == DEC_MEM_LOAD || d.kind == DEC_FP_MOV || d.kind == DEC_FP_BINOP)) {
        uint32_t id = kNoVal;
        if (d.kind == DEC_MEM_LOAD) {
          if (d.addr_mode != ADDR_UNSIGNED_OFFSET || d.rn < 8u || d.rn > 28u ||
              !has_proven_load_base(b, d.pc, &id, 32u, nullptr, true)) return false;
          if (!d.rd) {
            if (saw_selection || i + 1u >= fn.blk_end[b]) return false;
            const auto& cmp = fn.dec[i];
            if (cmp.kind != DEC_FP_CMP || cmp.subop || cmp.rn < 8u || cmp.rn > 15u || cmp.rm ||
                cmp.width != 32u || fn.dec[i + 1u].kind != DEC_B_COND ||
                !scalar_selection_compare(fn, id, cmp.pc, cmp.rn)) return false;
            saw_selection = true;
          }
        } else {
          const bool mul = d.kind == DEC_FP_BINOP && !d.rd && d.subop == FP_MUL;
          if (d.kind == DEC_FP_MOV) {
            if (d.subop != FP_MOV_IMM && !(d.subop == FP_MOV_FROM_GP &&
                (d.rn == 31u || (d.rn >= 8u && d.rn <= 28u)))) return false;
          } else if ((!mul && d.subop != FP_ADD) || d.rn != d.rd || d.rm != d.rd + 1u ||
                     d.rd >= 2u) return false;
          for (uint32_t k = 0u; k < fn.num_insts; ++k) {
            const auto& t = fn.insts[k];
            if (t.dead || t.block != b || t.pc != d.pc || t.reg_class != REG_CLASS_VEC ||
                t.width != 32u || t.op != (d.kind == DEC_FP_MOV ? OP_FP_MOV :
                    (mul ? OP_FP_MUL : OP_FP_ADD))) continue;
            if (id != kNoVal) return false;
            id = k;
          }
          if (id == kNoVal) return false;
          if (mul) saw_scale = true;
        }
        if (!joined_writes->append(id, static_cast<uint8_t>(0x60u | d.rd))) return false;
        saw_scalar_write = true;
        continue;
      }
      // #10016, test_joined_byte_loop. Preserve every reaching
      // definition in V0..V3, including scratch vectors which may be
      // observable at an untyped exit. Only the proven byte-loop frame
      // below can accept this plan. Do not treat vector work as void.
      if (unpacks_bytes && joined_writes && !s_pair && !pending_q_reads) {
        if (d.flags == DEC_FLAG_FP_SIMD && d.rd < 4u &&
            ((d.kind == DEC_MEM_LOAD && d.width == 32u &&
              (d.addr_mode == ADDR_UNSIGNED_OFFSET || d.addr_mode == ADDR_REG_OFFSET)) ||
             (d.kind == DEC_FP_MOV && d.subop == FP_MOV_FROM_GP && d.width == 32u) ||
             (d.kind == DEC_SIMD_UNOP && d.subop == SIMD_UN_UXTL && !d.aux) ||
             (d.kind == DEC_SIMD_BINOP && d.width == 64u &&
              (d.subop == SIMD_EOR || d.subop == SIMD_UZP1 || d.subop == SIMD_ZIP1)))) {
          if (joined_writes->lane_count >= JoinedReturnWrites::kLaneCapacity) return false;
          joined_writes->lanes[joined_writes->lane_count++] = i - 1u;
          joined_writes->byte_loop = true;
          continue;
        }
        // Post-index LDRB also writes its base. Both destinations
        // must be distinct scratch GPs outside the result registers.
        if (!d.flags && d.rd >= 8u && d.rd <= 28u &&
            ((d.kind == DEC_MEM_LOAD && d.addr_mode == ADDR_POST_INDEX &&
              d.aux == 1u && d.rn >= 8u && d.rn <= 28u && d.rn != d.rd) ||
             d.kind == DEC_ADD_EXT || d.kind == DEC_SMADDL)) {
          joined_writes->byte_loop = true;
          continue;
        }
      }
      switch (d.kind) {
        case DEC_ADD_EXT:
          if (!joined_writes || d.flags || d.width != 64u || d.rd < 8u || d.rd > 28u ||
              d.rn < 19u || d.rn > 28u || d.rm < 8u || d.rm > 28u ||
              d.subop != 6u || d.aux != 3u) return false;
          saw_scalar_write = true;
          break;
        case DEC_RET:
          if (d.rn != 30u) return false;
          break;
        case DEC_B: case DEC_B_COND: case DEC_TBZ: case DEC_TBNZ:
        case DEC_CBZ: case DEC_CBNZ: case DEC_NOP: case DEC_SP_ADD_IMM:
          break;
        case DEC_LDP: {
          // #10016, test_joined_scratch_comparisons (4800). Plain LDP W
          // zero-extends both destinations. No writeback, no return lane,
          // and no overlapping pair destinations.
          if (d.width == 32u && !d.flags && !d.subop && d.addr_mode == ADDR_SIGNED_OFFSET &&
              d.rn >= 8u && d.rn <= 28u && d.rd >= 8u && d.rd <= 28u &&
              d.rm >= 8u && d.rm <= 28u && d.rd != d.rm) break;
          // #10016 (4442), test_joined_copy_loops. LDP Q followed
          // immediately by STP Q. The high address must be low + 16.
          if (joined_writes && d.width == 128u && d.flags == DEC_FLAG_FP_SIMD &&
              !d.subop && d.addr_mode == ADDR_SIGNED_OFFSET && d.rn >= 8u && d.rn <= 28u &&
              d.rd < 4u && d.rm < 4u && d.rd != d.rm && i < fn.blk_end[b]) {
            const auto& store = fn.dec[i];
            if (store.kind != DEC_STP || store.subop || store.width != 128u ||
                store.flags != DEC_FLAG_FP_SIMD || store.addr_mode != ADDR_SIGNED_OFFSET ||
                store.rn < 8u || store.rn > 28u || store.rd != d.rd || store.rm != d.rm ||
                joined_writes->count + 2u > JoinedReturnWrites::kCapacity) return false;
            uint32_t loads[2]{};
            uint32_t n = 0u;
            for (uint32_t k = 0u; k < fn.num_insts; ++k) {
              const auto& t = fn.insts[k];
              if (t.dead || t.block != b || t.pc != store.pc || t.op != OP_MEM_STORE) continue;
              if (n == 2u || t.width != 128u || t.src1 >= fn.num_insts) return false;
              loads[n++] = t.src1;
            }
            if (n != 2u || !has_proven_load_base(b, d.pc, &loads[0], 128u, nullptr, true) ||
                !has_proven_load_base(b, d.pc, &loads[1], 128u, nullptr, true)) return false;
            const auto& high = fn.insts[fn.insts[loads[1]].src0];
            if (high.op != OP_ADD || high.src0 != fn.insts[loads[0]].src0 ||
                high.src1 >= fn.num_insts || fn.insts[high.src1].op != OP_CONST ||
                fn.insts[high.src1].imm != 16u) return false;
            for (uint32_t j = 0u; j < 2u; ++j) {
              if (!joined_writes->append(loads[j], static_cast<uint8_t>(0x40u | (j ? d.rm : d.rd))))
                return false;
            }
            break;
          }
          if (d.width != 64u) return false;
          // #10016 (2635), test_joined_checked_x1_pair. Preserve a high
          // X1 load on a call-free branch. The two addresses must be an
          // incoming pointer and that pointer + 8. Match the actual live
          // SSA operands of the immediately following bounds check.
          if (joined_writes && !d.flags && !d.subop && d.addr_mode == ADDR_SIGNED_OFFSET &&
              !d.imm_s && d.rn >= 19u && d.rn <= 28u && d.rd >= 8u && d.rd <= 28u &&
              d.rm == 1u && i + 1u < fn.blk_end[b]) {
            const auto& test = fn.dec[i];
            if (joined_writes->paired_x1 != kNoVal || test.kind != DEC_SUB_REG ||
                test.flags != DEC_FLAG_SETS_FLAGS || test.width != 64u ||
                test.rn != 1u || test.rm != d.rd || fn.dec[i + 1u].kind != DEC_B_COND)
              return false;
            for (uint32_t k = 0u; k < fn.num_insts; ++k) {
              const auto& sub = fn.insts[k];
              if (sub.dead || sub.block != b || sub.pc != test.pc || sub.op != OP_SUB ||
                  sub.width != 64u || sub.src0 >= fn.num_insts || sub.src1 >= fn.num_insts)
                continue;
              const auto& hi = fn.insts[sub.src0];
              const auto& lo = fn.insts[sub.src1];
              auto is_load = [&](const IrInst& ins) {
                return !ins.dead && ins.block == b && ins.pc == d.pc &&
                    ins.op == OP_MEM_LOAD && ins.reg_class == REG_CLASS_GP &&
                    ins.width == 64u && ins.src0 < fn.num_insts;
              };
              if (!is_load(lo) || !is_load(hi)) return false;
              const auto& base = fn.insts[lo.src0];
              const auto& addr = fn.insts[hi.src0];
              if (base.dead || base.op != OP_PARAM || base.reg_class != REG_CLASS_GP ||
                  base.width != 64u || base.imm > 7u || addr.dead || addr.op != OP_ADD ||
                  addr.width != 64u || addr.src0 != lo.src0 || addr.src1 >= fn.num_insts ||
                  fn.insts[addr.src1].op != OP_CONST || fn.insts[addr.src1].imm != 8u)
                return false;
              joined_writes->paired_x1 = sub.src0;
              break;
            }
            if (joined_writes->paired_x1 == kNoVal) return false;
            break;
          }
          // #10016 (R15 Cluster M-1, 2574, test_joined_call_results_r15_b_m1):
          // Admit non-writeback 64-bit GP pair loads strictly targeting x8..x28
          // (never x0..x7, x29/x30/sp/xzr, writeback, or FP/SIMD).
          if (!d.flags && d.subop == 0u &&
              d.rd >= 8u && d.rd <= 28u && d.rm >= 8u && d.rm <= 28u) {
            break;
          }
          if (d.rn != 31u) return false;
          if (d.subop != 0u && !(d.subop == 2u && d.imm_s > 0)) return false;
          const bool ok_gp = !d.flags && d.rd >= 19u && d.rm >= 19u;
          const bool ok_fp = d.flags == DEC_FLAG_FP_SIMD &&
                             d.rd >= 8u && d.rd <= 15u && d.rm >= 8u && d.rm <= 15u;
          if (!ok_gp && !ok_fp) return false;
          break;
        }
        case DEC_MEM_LOAD: {
          // #10016 (R14 H1-A, test_joined_call_results_r14_h3_h1a):
          // Reject untracked pre-index writeback.
          // Admit SP-based 64-bit callee-saved post-index restores (x19..x28 or d8..d15)
          // and non-writeback SP-based 64-bit FP callee-saved restores (d8..d15).
          // #10016 (R17 Role M): Admit non-FP 64-bit pre-index loads only when
          // both destination rd and updated base rn are in x8..x28 (never x0..x7,
          // x29/x30/sp/xzr) unless the guarded entry update below is proven.
          if (d.addr_mode == ADDR_PRE_INDEX) {
            // #10016 (3646), test_joined_checked_x1_pair. A pre-index
            // access can advance the entry pointer before checking two
            // adjacent bounds. Mirror the address, not the loaded value.
            if (joined_writes && !b && !d.flags && d.width == 64u && !d.rn &&
                d.rd >= 8u && d.rd <= 28u && d.imm_s > 0 && !(d.imm_s % 8) &&
                i + 2u < fn.blk_end[b]) {
              const auto& other = fn.dec[i];
              const auto& cmp = fn.dec[i + 1u];
              if (joined_writes->updated_x0 != kNoVal ||
                  other.kind != DEC_MEM_LOAD || other.flags || other.rn ||
                  other.rd < 8u || other.rd > 28u || other.rd == d.rd ||
                  other.width != 64u || other.addr_mode != ADDR_UNSCALED || other.imm_s != -8 ||
                  cmp.kind != DEC_SUB_REG || cmp.flags != DEC_FLAG_SETS_FLAGS ||
                  cmp.width != 64u || cmp.rd != 31u || cmp.rn != other.rd || cmp.rm != d.rd ||
                  fn.dec[i + 2u].kind != DEC_B_COND) return false;
              for (uint32_t k = 0u; k < fn.num_insts; ++k) {
                const auto& load = fn.insts[k];
                if (load.dead || load.block != b || load.pc != d.pc ||
                    load.op != OP_MEM_LOAD || load.reg_class != REG_CLASS_GP ||
                    load.width != 64u || load.src0 >= fn.num_insts) continue;
                const auto& addr = fn.insts[load.src0];
                if (addr.dead || addr.block != b || addr.pc != d.pc ||
                    addr.op != OP_ADD || addr.width != 64u || addr.src0 >= fn.num_insts ||
                    addr.src1 >= fn.num_insts) return false;
                const auto& base = fn.insts[addr.src0];
                const auto& off = fn.insts[addr.src1];
                if (base.dead || base.op != OP_PARAM || base.reg_class != REG_CLASS_GP ||
                    base.width != 64u || base.imm || off.op != OP_CONST ||
                    off.imm != static_cast<uint64_t>(d.imm_s)) return false;
                joined_writes->updated_x0 = load.src0;
                break;
              }
              if (joined_writes->updated_x0 == kNoVal) return false;
              break;
            }
            if (d.flags || d.width != 64u ||
                d.rd < 8u || d.rd > 28u || d.rn < 8u || d.rn > 28u)
              return false;
            break;
          }
          // #10016 (4442). Paired post-index load/store copies may
          // advance only scratch cursors. LDRB also writes a scratch GP.
          bool post_d = false;
          if (joined_writes && d.addr_mode == ADDR_POST_INDEX && i < fn.blk_end[b] &&
              d.rn >= 8u && d.rn <= 28u) {
            const auto& store = fn.dec[i];
            if (store.kind != DEC_MEM_STORE || store.flags != d.flags ||
                store.addr_mode != ADDR_POST_INDEX || store.rd != d.rd ||
                store.rn < 8u || store.rn > 28u || store.rn == d.rn ||
                store.imm_s != d.imm_s) return false;
            if (!d.flags && d.aux == 1u && d.width == 32u && store.width == 8u &&
                d.imm_s == 1 && d.rd >= 8u && d.rd <= 28u &&
                d.rd != d.rn && d.rd != store.rn) break;
            post_d = d.flags == DEC_FLAG_FP_SIMD && d.width == 64u &&
                     store.width == 64u && d.rd < 4u && d.imm_s == 8;
            if (!post_d) return false;
          }
          if (!post_d && d.addr_mode == ADDR_POST_INDEX) {
            if (d.rn != 31u || d.width != 64u || d.imm_s <= 0) return false;
            const bool ok_gp = !d.flags && d.rd >= 19u && d.rd <= 28u;
            const bool ok_fp = d.flags == DEC_FLAG_FP_SIMD &&
                               d.rd >= 8u && d.rd <= 15u;
            if (!ok_gp && !ok_fp) return false;
            break;
          }
          if (prove_error_reload(b, i - 1u)) break;
          // #10016 (1322, 2313), test_joined_call_results_q_copy. A full
          // Q load consumed by a live same-block store is materialized even
          // when there is no subsequent call. Require a proven address and
          // mirror the loaded bits at the definition, never by reloading.
          // #10016 (3040), test_joined_double_copy. A D load clears the
          // high half. Use the existing 64-bit write tag, not a Q copy.
          const bool d_copy = d.width == 64u && d.addr_mode == ADDR_UNSIGNED_OFFSET &&
              i < fn.blk_end[b] && fn.dec[i].kind == DEC_MEM_STORE &&
              fn.dec[i].width == 64u && fn.dec[i].flags == DEC_FLAG_FP_SIMD &&
              fn.dec[i].rd == d.rd && fn.dec[i].addr_mode == ADDR_UNSIGNED_OFFSET;
          // #10016, test_joined_cursor_store. Restrict the Q PHI
          // exception to the store at the checked X0 writeback address.
          const bool copy_q = d.width == 128u && d.flags == DEC_FLAG_FP_SIMD &&
              d.rd == 0u && d.addr_mode == ADDR_UNSIGNED_OFFSET && !d.imm_s &&
              d.rn >= 19u && d.rn <= 28u && cursor_id != kNoVal;
          if (joined_writes && d.flags == DEC_FLAG_FP_SIMD && (d.width == 128u || d_copy || post_d) &&
              d.rd < 4u && (post_d || d.addr_mode == ADDR_UNSIGNED_OFFSET ||
                            d.addr_mode == ADDR_UNSCALED || d.addr_mode == ADDR_REG_OFFSET)) {
            uint32_t id = kNoVal;
            if (joined_writes->count >= JoinedReturnWrites::kCapacity ||
                !has_proven_load_base(b, d.pc, &id, d.width, nullptr, post_d || copy_q)) return false;
            bool stored = false;
            for (uint32_t k = id + 1u; k < fn.num_insts; ++k) {
              const auto& use = fn.insts[k];
              if (!use.dead && use.block == b && use.op == OP_MEM_STORE &&
                  use.width == d.width && use.src1 == id && use.pc > d.pc) {
                if (copy_q) {
                  if (joined_writes->copy_cursor != kNoVal || use.src0 != cursor_id)
                    return false;
                  joined_writes->copy_cursor = use.src0;
                }
                stored = true;
                break;
              }
            }
            if (!stored) return false;
            const auto tag = static_cast<uint8_t>((d.width == 64u ? 0x50u : 0x40u) | d.rd);
            if (!joined_writes->append(id, tag)) return false;
            if (d.width == 128u) pending_q_reads &= ~(1u << d.rd);
            break;
          }
          if (d.flags & DEC_FLAG_FP_SIMD) {
            // #10016, test_joined_indexed_null (4659). A constant
            // pool load into a saved D register cannot touch Q0..Q3.
            if (d.flags == DEC_FLAG_FP_SIMD && d.width == 64u &&
                d.rd >= 8u && d.rd <= 15u && d.addr_mode == ADDR_UNSIGNED_OFFSET &&
                d.rn >= 8u && d.rn <= 15u && i >= fn.blk_start[b] + 2u &&
                fn.dec[i - 2u].kind == DEC_ADRP && fn.dec[i - 2u].rd == d.rn) break;
            // #10016 (R17 Role M): Admit non-writeback SP-based 32-bit/64-bit FP
            // callee-saved restores (s8..s15 / d8..d15) alongside d8..d15; they
            // only write v8..v15 and never touch X0:X1 or Q0..Q3.
            if (d.flags != DEC_FLAG_FP_SIMD || d.rn != 31u ||
                (d.width != 32u && d.width != 64u) ||
                d.rd < 8u || d.rd > 15u)
              return false;
            break;
          }
          // #10016 (R15 Role L / R16 Role L / R17 Role L):
          // Strictly admit non-writeback 64-bit GP loads into X0 from SP/FP,
          // proven callee-saved x19..x28, or proven incoming GP param x0..x7
          // (`ldr x0, [x0, #off]` / `ldr x0, [x1, #off]`) when the caller
          // preserves SSA X0 via forward_joined_result_keep_x0. Reject x1..x7
          // dests, writeback, non-64-bit, unproven/clobbered bases, or FP/SIMD.
          if (d.rd == 0u) {
            uint32_t gp_id = kNoVal;
            // #10016, test_joined_indexed_null. Prove the entire
            // address, including the loop-carried byte offset. Keep the
            // live X0 value tested by the immediately following CBZ.
            const bool indexed_null = d.addr_mode == ADDR_REG_OFFSET &&
                d.rn >= 19u && d.rn <= 28u && d.rm >= 19u && d.rm <= 28u &&
                d.rn != d.rm && i < fn.blk_end[b] && fn.dec[i].kind == DEC_CBZ &&
                !fn.dec[i].rd && fn.dec[i].width == 64u;
            // #10016, test_joined_nullable_global (4650). Entry
            // either returns the null global or calls through. Require
            // ADRP and the actual X0 load and test in the same block,
            // and require that the taken edge reaches only restores.
            const bool nullable_global = [&] {
              if (!joined_writes || b || i < 2u || i + 1u != fn.blk_end[b] ||
                  d.rn != 8u || d.addr_mode != ADDR_UNSIGNED_OFFSET ||
                  fn.dec[i - 2u].kind != DEC_ADRP || fn.dec[i - 2u].rd != d.rn ||
                  fn.dec[i].kind != DEC_CBZ || fn.dec[i].rd || fn.dec[i].width != 64u ||
                  !has_proven_load_base(b, d.pc)) return false;
              const uint32_t target = fn.dec[i].target_idx;
              if (target <= i || fn.word_count < 3u || target >= fn.word_count - 2u ||
                  fn.dec[fn.word_count - 2u].kind != DEC_SP_ADD_IMM ||
                  fn.dec[fn.word_count - 1u].kind != DEC_RET) return false;
              for (uint32_t j = target; j < fn.word_count - 2u; ++j)
                if (fn.dec[j].kind != DEC_LDP || fn.dec[j].rn != 31u) return false;
              return true;
            }();
            const bool ok_base = (nullable_global || d.rn == 31u || d.rn == 29u ||
                                  ((d.rn <= 7u || (d.rn >= 19u && d.rn <= 28u)) &&
                                   has_proven_load_base(b, d.pc, nullptr, 0u, &gp_id)));
            const bool ok_mode = (indexed_null || d.addr_mode == ADDR_UNSIGNED_OFFSET ||
                                  d.addr_mode == ADDR_UNSCALED);
            // #10016 (R14 H3 / R15 Role L / R16 Role R):
            // Require a nullable/SBO guard test on X0 immediately following the load
            // (`cbz`/`cbnz x0` or `cmp x0, ...`), rejecting bare post-call X0
            // clobbers (protects r14_h3_wide_cfg_neg_ldrx0).
            const bool ok_x0_test =
                (i < fn.blk_end[b]) &&
                (((fn.dec[i].kind == DEC_CBZ || fn.dec[i].kind == DEC_CBNZ) &&
                  fn.dec[i].rd == 0u) ||
                 (fn.dec[i].kind == DEC_SUB_REG && fn.dec[i].rd == 31u &&
                  (fn.dec[i].flags & DEC_FLAG_SETS_FLAGS) &&
                  (fn.dec[i].rn == 0u || fn.dec[i].rm == 0u)));
            if (!out_replaces_x0 || d.flags || d.width != 64u || !ok_base || !ok_mode)
              return false;
            // #10016, test_joined_call_results_direct_guarded_field (1566/1668).
            // The entry load is compared with the new value. A reload after
            // retain can fall through to CBZ in a separate block because the
            // no-retain path also targets that test. The load has exactly one
            // successor, so its next instruction still guards that reload.
            const bool entry_compare =
                b == 0u && d.rn == 0u && ok_x0_test &&
                fn.dec[i].kind == DEC_SUB_REG && fn.dec[i].width == 64u &&
                fn.dec[i].rn == 0u && fn.dec[i].rm > 0u && fn.dec[i].rm <= 7u &&
                i + 1u < fn.blk_end[b] && fn.dec[i + 1u].kind == DEC_B_COND;
            const bool checked_reload =
                d.rn >= 19u && d.rn <= 28u && i < fn.word_count &&
                fn.dec[i].kind == DEC_CBZ && fn.dec[i].rd == 0u &&
                fn.dec[i].width == 64u;
            // #10016, test_joined_scratch_comparisons (4800).
            // Guarded string access: the sign of the byte loaded through
            // X0 selects the representation. Keep this value from SSA,
            // whether it came directly from a parameter or from a reload.
            const bool tagged = [&] {
              if (i + 3u != fn.blk_end[b] || d.addr_mode != ADDR_UNSIGNED_OFFSET ||
                  !((!b && d.rn >= 1u && d.rn <= 7u) ||
                    (b && d.rn >= 19u && d.rn <= 28u))) return false;
              const auto& tag = fn.dec[i];
              const auto& mask = fn.dec[i + 1u];
              const auto& test = fn.dec[i + 2u];
              return tag.kind == DEC_MEM_LOAD && tag.flags == DEC_FLAG_SIGNED &&
                  tag.addr_mode == ADDR_UNSIGNED_OFFSET && !tag.rn && tag.aux == 1u &&
                  tag.rd >= 8u && tag.rd <= 15u && tag.width == 32u &&
                  mask.kind == DEC_LOGIC_IMM && !mask.flags && !mask.subop &&
                  mask.rd >= 8u && mask.rd <= 15u && mask.rd != tag.rd &&
                  mask.rn == tag.rd && mask.width == 32u && mask.imm_u == 255u &&
                  test.kind == DEC_TBNZ && test.rd == tag.rd && test.aux == 31u;
            }();
            all_x0_tagged &= tagged;
            if (nullable_global) {
              if (saw_x0_load) return false;
              joined_writes->nullable_global = true;
            } else if (joined_writes && joined_writes->nullable_global) return false;
            saw_x0_load = true;
            // #10016 (3218). On the call-free pre-prologue exit X0
            // must remain untouched. Mirror this nullable load where it
            // executes, so a later call still supersedes it on its arm.
            if (joined_writes && pre_prol_guard[0] && checked_reload && ok_x0_test &&
                i >= fn.blk_start[b] + 2u && fn.dec[i - 2u].kind == DEC_BL &&
                fn.dec[i].target_idx < fn.word_count &&
                fn.dec[fn.dec[i].target_idx].kind == DEC_MEM_LOAD &&
                fn.dec[fn.dec[i].target_idx].rn == 31u &&
                fn.dec[fn.dec[i].target_idx].width == 128u) {
              if (joined_writes->nullable_x0 != kNoVal || gp_id == kNoVal) return false;
              joined_writes->nullable_x0 = gp_id;
              break;
            }
            saw_entry_field_compare |= entry_compare;
            saw_checked_reload |= checked_reload;
            all_field_loads_guarded &= entry_compare || checked_reload;
            if (!ok_x0_test) saw_bare_x0_load = true;
            *out_replaces_x0 = true;
            break;
          }
          if (d.rd < 8u) return false;
          break;
        }
        case DEC_MEM_STORE:
          if (joined_writes && d.flags == DEC_FLAG_FP_SIMD && d.width == 64u &&
              d.addr_mode == ADDR_POST_INDEX && d.rn >= 8u && d.rn <= 28u &&
              i > fn.blk_start[b] + 1u && fn.dec[i - 2u].kind == DEC_MEM_LOAD &&
              fn.dec[i - 2u].addr_mode == ADDR_POST_INDEX &&
              fn.dec[i - 2u].rn >= 8u && fn.dec[i - 2u].rn <= 28u)
            break;  // The immediate predecessor validates both halves.
          if (joined_writes && !d.rn && d.addr_mode == ADDR_POST_INDEX &&
              i > fn.blk_start[b] + 1u) {
            const auto id = cursor_id;
            if (id == kNoVal || fn.insts[id].pc != d.pc || joined_writes->saw_cursor_store)
              return false;
            joined_writes->saw_cursor_store = true;
            --i;  // The same proof consumed MOV X0,X8 in this block.
            break;
          }
          // #10016 (R17 Role M): Admit non-FP writeback stores only when the
          // updated base register rn is in x8..x28 (never x0..x7, x29/x30/sp/xzr).
          if ((d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) &&
              (d.flags != 0u || d.rn < 8u || d.rn > 28u))
            return false;
          break;
        case DEC_FP_FROM_SP:
          // #10016 (R16 Role A, 1044/1191/1865/3952/3921, test_joined_call_results_r16_a_entry_passthrough):
          // `add x29, sp, #imm` writes only FP (x29), leaving X0:X1 and Q0..Q3 intact.
          if ((d.flags & ~DEC_FLAG_USES_SP) || d.rd != 29u || d.rn != 31u || d.width != 64u)
            return false;
          break;
        case DEC_STP:
          // #10016 (R16 Role A, 1044/1191/1865, test_joined_call_results_r16_a_entry_passthrough):
          // Allow entry-block prologue callee-saved pre-index saves (`stp xA, xB, [sp, #-imm]!`
          // with x19..x30 or d8..d15); they write only stack memory and SP, never X0:X1/Q0..Q3.
          if (b == 0u && d.subop == 1u && d.addr_mode == ADDR_PRE_INDEX &&
              d.rn == 31u && d.width == 64u && d.imm_s < 0) {
            const bool ok_gp = !d.flags && d.rd >= 19u && d.rd <= 30u &&
                               d.rm >= 19u && d.rm <= 30u;
            const bool ok_fp = d.flags == DEC_FLAG_FP_SIMD &&
                               d.rd >= 8u && d.rd <= 15u &&
                               d.rm >= 8u && d.rm <= 15u;
            if (ok_gp || ok_fp) break;
          }
          if (d.subop || d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) return false;
          break;
        case DEC_ADD_IMM:
        case DEC_SUB_IMM:
        case DEC_LOGIC_IMM:
          if ((d.flags & DEC_FLAG_FP_SIMD) ||
              (d.rd == 31u ? !(d.flags & DEC_FLAG_SETS_FLAGS) : (d.rd < 8u || d.rd > 28u)))
            return false;
          break;
        case DEC_MOVZ:
          // #10016 (3040): keep the SSA zero alternative to a call's
          // X0 only with the checked entry-X1 restoration below.
          if (joined_writes && out_replaces_x0 && !d.rd && !d.flags &&
              d.width == 64u && !d.imm_u) {
            joined_writes->saw_x0_zero = true;
            *out_replaces_x0 = true;
            break;
          }
          // #10016 (3488), test_joined_w0_literal. MOVZ W0 zero-extends
          // its literal into X0. Keep this SSA result across the join and
          // restore X1 and Q0..Q3 from the entry or most recent BL bank.
          if (out_replaces_x0 && d.rd == 0u && !d.flags && d.width == 32u) {
            saw_w0_literal = true;
            *out_replaces_x0 = true;
            break;
          }
          [[fallthrough]];
        case DEC_ADD_REG:
        case DEC_MOVN:
        case DEC_MOVK:
        case DEC_LOGIC_REG:
          // #10016 (3040), test_joined_double_copy. MOV X1,Xsaved
          // immediately follows BL. Require the exact entry X1 live in
          // Xsaved at that call and independently verify its C spill.
          if (joined_writes && d.kind == DEC_LOGIC_REG && d.rd == 1u &&
              d.rn == 31u && d.rm >= 19u && d.rm <= 28u && !d.flags &&
              d.width == 64u && d.subop == 4u && !d.aux && i >= fn.blk_start[b] + 2u &&
              fn.dec[i - 2u].kind == DEC_BL) {
            if (joined_writes->restore_x1_call != kNoVal || !fn.call_snaps) return false;
            for (uint32_t k = 0u; k < fn.num_call_snaps; ++k) {
              const auto& snap = fn.call_snaps[k];
              if (snap.call_inst >= fn.num_insts ||
                  fn.insts[snap.call_inst].pc != fn.dec[i - 2u].pc) continue;
              if (snap.gp[d.rm] >= fn.num_insts) return false;
              const auto& saved = fn.insts[snap.gp[d.rm]];
              if (saved.dead || saved.op != OP_PARAM || saved.imm != 1u ||
                  saved.reg_class != REG_CLASS_GP || saved.width != 64u) return false;
              joined_writes->restore_x1_call = snap.call_inst;
              break;
            }
            if (joined_writes->restore_x1_call == kNoVal) return false;
            break;
          }
          // #10016, test_joined_scratch_comparisons. X2 is a
          // comparison temporary, copied directly from a BL result.
          // Neither MOV nor the tag test alters X0:X1 or Q0..Q3.
          if (d.kind == DEC_LOGIC_REG && !d.flags && d.width == 64u &&
              d.subop == 4u && !d.aux && d.rd == 2u && d.rn == 31u && !d.rm &&
              i >= fn.blk_start[b] + 2u && fn.dec[i - 2u].kind == DEC_BL &&
              i + 2u == fn.blk_end[b] && i + 3u < fn.word_count) {
            const auto& tag = fn.dec[i];
            const auto& sign = fn.dec[i + 1u];
            const auto& cmp = fn.dec[i + 2u];
            if (tag.kind == DEC_MEM_LOAD && tag.flags == DEC_FLAG_SIGNED && tag.width == 64u &&
                tag.addr_mode == ADDR_UNSIGNED_OFFSET && tag.rd == 8u &&
                tag.rn >= 19u && tag.rn <= 28u && tag.aux == 1u &&
                sign.kind == DEC_TBNZ && sign.rd == tag.rd && sign.aux == 63u &&
                cmp.kind == DEC_SUB_REG && cmp.width == 64u && cmp.rd == 31u &&
                cmp.flags == DEC_FLAG_SETS_FLAGS && cmp.rn == d.rd &&
                cmp.rm == tag.rd && fn.dec[i + 3u].kind == DEC_B_COND)
              break;
          }
          if ((d.flags & DEC_FLAG_FP_SIMD) ||
              (d.rd != 31u && (d.rd < 8u || d.rd > 28u)))
            return false;
          break;
        case DEC_ADRP:
          // #10016 (R17 Role H): ADRP writes only GP register d.rd (no memory/FP/flags).
          if ((d.flags & DEC_FLAG_FP_SIMD) || d.rd < 8u || d.rd > 28u) return false;
          break;
        case DEC_SUB_REG:
          // #10016 (R17 Role H, 2635): SUB/SUBS writes only GP d.rd (or xzr) and optional NZCV flags.
          if ((d.flags & DEC_FLAG_FP_SIMD) ||
              (d.rd != 31u && (d.rd < 8u || d.rd > 28u)))
            return false;
          break;
        case DEC_COND_SEL:
          if (d.rd < 8u || d.rd > 28u || (d.flags & DEC_FLAG_FP_SIMD)) return false;
          break;
        case DEC_SDIV:
        case DEC_UDIV:
        case DEC_SBFM:
        case DEC_UBFM:
        case DEC_MADD:
        case DEC_MSUB:
          // #10016 (R16 Role H, 3931, test_joined_call_results_r16_h_alu_ccmp;
          // R17 Role H, 2635/4659): Pure integer division (SDIV/UDIV, non-trapping on
          // AArch64), bitfield/shift (SBFM/UBFM), and multiply-add/sub (MADD/MSUB)
          // write only GP register d.rd (no memory/FP/flag side effects). Restrict
          // strictly to scratch/callee-saved x8..x28, never x0..x7/x29/x30/sp.
          if ((d.flags & DEC_FLAG_FP_SIMD) || d.rd < 8u || d.rd > 28u) return false;
          break;
        case DEC_CCMP_IMM:
        case DEC_CCMP_REG:
          // #10016 (R16 Role H, test_joined_call_results_r16_h_alu_ccmp):
          // CCMP/CCMN updates NZCV condition flags only and writes no GPR/FPR.
          if (d.flags & DEC_FLAG_FP_SIMD) return false;
          break;
        case DEC_FP_CMP:
          // #10016 (R14 H2-A, 1289, test_joined_call_results_r14_h2a):
          // FCMP/FCMPE updates NZCV flags only and writes no GPR/FPR.
          break;
        case DEC_SIMD_UMOV: {
          // #10016 (2313): extracting an entire D lane writes only the
          // scratch/callee-saved destination, never the source vector.
          if (!joined_writes || d.flags != DEC_FLAG_FP_SIMD || d.width != 64u ||
              d.aux != 64u || d.rn >= 4u || d.rd < 8u || d.rd > 28u) return false;
          // Require the same-block copy before this read, with no
          // intervening calls or unsupported vector assignments.
          pending_q_reads |= 1u << d.rn;
          break;
        }
        case DEC_FP_MOV:
          // #10016, test_joined_indexed_null. Immediate D8..D15
          // initialization changes neither return bank.
          if (d.subop == FP_MOV_IMM && d.flags == DEC_FLAG_FP_SIMD && d.width == 64u &&
              d.rd >= 8u && d.rd <= 15u) break;
          // #10016 (R14 H2-A, 2313, test_joined_call_results_r14_h2a):
          // Allow only FP->GP FMOV into scratch/callee-saved x8..x28
          // (never FP/SIMD destinations or x0..x7/x29/x30/sp).
          if (d.subop != FP_MOV_TO_GP || d.rd < 8u || d.rd > 28u) return false;
          break;
        case DEC_ATOMIC_LDXR:
          // #10016 (R14 H2-A, 2758/2227/3990/4833, test_joined_call_results_r14_h2a):
          // Atomic load-exclusive/acquire writes rd (and rm for LDXP/LDAXP);
          // require all written GPRs to stay in x8..x28.
          if (d.rd < 8u || d.rd > 28u) return false;
          if ((d.subop == ATOMIC_LDXP || d.subop == ATOMIC_LDAXP) &&
              (d.rm < 8u || d.rm > 28u))
            return false;
          break;
        case DEC_ATOMIC_STXR:
          // #10016 (R14 H2-A, 2758/2227/3990/4833, test_joined_call_results_r14_h2a):
          // STLR writes no register; STXR/STLXR/STXP/STLXP write status register
          // d.ra (rs), which must stay in x8..x28 (never x0..x7/x29/x30/sp).
          if (d.subop != ATOMIC_STLR && (d.ra < 8u || d.ra > 28u)) return false;
          break;
        default: return false;
      }
    }
    if (pending_q_reads) return false;
    if (found) continue;
    if (pre_prol_guard[b]) {
      saw_early_ret = true;
      continue;
    }
    if (b == 0u) {
      // #10016 (R16 Role A, 1044/1191/1865/3952/3921, test_joined_call_results_r16_a_entry_passthrough):
      // A call-free path from entry to RET that never writes X0:X1 or Q0..Q3
      // preserves the incoming entry registers verbatim; the resume wrapper's
      // entry bank holds those exact values and restores them on return when
      // no call occurred (state x12 == 0).
      hit_entry = true;
      continue;
    }
    for (uint32_t i = fn.pred_off[b]; i < fn.pred_off[b + 1u]; ++i) {
      const uint32_t prev = static_cast<uint32_t>(fn.pred_src[i]);
      if (prev >= fn.num_blocks) return false;
      if (fn.cfg.reachable_mask[prev] && !seen[prev]) {
        seen[prev] = 1u;
        work[wt++] = prev;
      }
    }
  }
  // #10016 (R17 Role L, 1053/2509/2458/2562/2602, test_joined_call_results_r17_l_param_base_entry):
  // When saw_blr is true, downstream requires resume_x8_general (which snapshots
  // entry x0..x7, q0..q7 into hex_bank and restores x1 + q0..q3 on 0-call return
  // while keeping C-returned SSA X0). Direct calls require a proven general
  // frame below. Do not combine the immediate and field-load proofs.
  if (joined_writes && (joined_writes->saw_x0_zero || joined_writes->restore_x1_call != kNoVal)) {
    if (!hit_entry || !joined_writes->saw_x0_zero || joined_writes->restore_x1_call == kNoVal ||
        saw_blr || saw_x0_load || saw_w0_literal || !joined_writes->count) return false;
  } else if (saw_w0_literal) {
    if (!hit_entry || saw_blr || saw_x0_load) return false;
  } else if (hit_entry && out_replaces_x0 && *out_replaces_x0 && !saw_blr &&
             joined_writes && saw_x0_load && all_x0_tagged) {
    joined_writes->tagged_x0 = true;
  } else if (hit_entry && out_replaces_x0 && *out_replaces_x0 && !saw_blr) {
    if (!(joined_writes && joined_writes->nullable_global) &&
        (!saw_entry_field_compare || !saw_checked_reload || !all_field_loads_guarded))
      return false;
    // All loads have a guard, including fallthrough to a shared CBZ.
    saw_bare_x0_load = false;
  }
  if (out_reaches_entry) *out_reaches_entry = hit_entry;
  if (out_has_bare_x0_load) *out_has_bare_x0_load = saw_bare_x0_load;
  else if (saw_bare_x0_load && !saw_blr) return false;
  if (saw_scalar_write) {
    if (!joined_writes || !saw_selection || !saw_scale || !hit_entry || !saw_blr ||
        saw_early_ret || (out_replaces_x0 && *out_replaces_x0)) return false;
    if (!joined_scalar_inputs(fn, *joined_writes)) return false;
    joined_writes->scalar_selection = true;
  }
  if (joined_writes && (joined_writes->saw_cursor_store || joined_writes->copy_cursor != kNoVal)) {
    if (!joined_writes->saw_cursor_store || joined_writes->copy_cursor == kNoVal ||
        !hit_entry || saw_blr || saw_early_ret || (out_replaces_x0 && *out_replaces_x0))
      return false;
  }
  if (joined_writes && (joined_writes->stack_q != kNoVal || joined_writes->nullable_x0 != kNoVal)) {
    if (!saw_early_ret || joined_writes->stack_q == kNoVal ||
        joined_writes->nullable_x0 == kNoVal || joined_writes->updated_x0 != kNoVal ||
        (out_replaces_x0 && *out_replaces_x0)) return false;
  }
  if (saw_early_ret) {
    if (!out_has_early_ret || (out_replaces_x0 && *out_replaces_x0)) return false;
    *out_has_early_ret = true;
  }
  return sources >= 1u;
}

}  // namespace

// Internal test entry point for verifying joined_call_results preconditions directly.
bool joined_call_results_for_test(hex::Arena& scratch_arena, const SsaFunction& fn);
bool joined_call_results_for_test(hex::Arena& scratch_arena, const SsaFunction& fn) {
  return joined_call_results(scratch_arena, fn);
}

namespace {

// REG-NEON-V0-SPILL (test_mixed_vector_returns): STR Q3,[SP] followed
// by LD1 {V0.S}[1],[SP] reads only Q3's low four bytes. Translate memory
// demand back to source register bytes, including lane and interleaved stores.
static uint16_t store_demand(const IrInst& st, uint64_t delta,
                             unsigned load_size, uint64_t& bytes) {
  if (!load_size || load_size > 64u || !st.mem_bytes || st.mem_bytes > 16u) return 0xffffu;
  const bool neon = st.op == OP_NEON_INTRINSIC;
  const bool interleaved = neon && st.subop == IR_NEON_ST_STRUCT_REG;
  const unsigned size = interleaved ? 1u << ((st.imm >> 4u) & 3u) : 1u;
  const unsigned regs = interleaved ? (st.imm >> 16u) & 7u : 1u;
  const unsigned reg = interleaved ? (st.imm >> 8u) & 7u : 0u;
  const unsigned first = neon && st.subop == IR_NEON_ST_LANE ? (st.imm & 0xffu) * st.mem_bytes : 0u;
  if (first + st.mem_bytes > 16u) return 0xffffu;
  uint16_t result = 0u;
  for (unsigned i = 0; i < st.mem_bytes; ++i) {
    // Unsigned subtraction also handles a load starting inside the store.
    const uint64_t j = delta + (i / size * regs + reg) * size + i % size;
    if (j < load_size && (bytes & (1ULL << j))) {
      result |= 1u << (first + i);
      bytes &= ~(1ULL << j);
    }
  }
  return result;
}

static bool return_value_store(const IrInst& v) {
  return v.op == OP_MEM_STORE || v.op == OP_ATOMIC_STORE || v.op == OP_ATOMIC_RMW ||
         v.op == OP_ATOMIC_CAS || (v.op == OP_NEON_INTRINSIC && v.reg_class == REG_CLASS_MEM);
}

static bool return_value_load(const IrInst& v) {
  return v.op == OP_MEM_LOAD || v.op == OP_ATOMIC_LOAD || v.op == OP_ATOMIC_RMW ||
         v.op == OP_ATOMIC_CAS || (v.op == OP_NEON_INTRINSIC &&
         (v.subop == IR_NEON_LD1R || v.subop == IR_NEON_LD_STRUCT_LANE || v.subop == IR_NEON_LD_LANE));
}

static inline bool post_call_dce_has_side_effect(const IrInst& ins);

// REG-NEON-V0-ALIAS / REG-NEON-V0-ADDRESS (test_mixed_vector_returns).
// STR Q0,[X0]; BL; LDR Q0,[X19] can reload the same bytes, even for
// distinct pointer arguments. Likewise a masked or selected pointer, or
// LDR X0 from the high lane of a spilled Q register, may still point at
// SP+32. Require proof of separation, never proof of frame provenance.
struct ReturnMemory {
  const SsaFunction& fn;
  hex::decompiler::WorkBudget* budget;
  MemSsaScratch tokens{};
  struct ByteDemand { uint64_t seen, pending; };
  ByteDemand* demand = nullptr;
  uint8_t* effect_input = nullptr;
  bool exhausted = false;
  // Charge repeated walks (including PHI edges and address chains) across
  // all RETs. Exhaustion must never publish a partially checked return.
  uint32_t remaining = 4u * 1024u * 1024u;

  bool spend(uint32_t cost = 1u) {
    if (cost > remaining || (budget && !budget->consume(cost))) {
      exhausted = true;
      return false;
    }
    remaining -= cost;
    return true;
  }

  struct Address { uint32_t base; uint64_t offset; };
  Address* addresses = nullptr;

  // REG-NEON-V0-POSTINDEX (test_postindex_return_cost): a load just
  // beyond 2,900 post-indexed stores used to walk every prefix afresh.
  // Normalize each prefix once before the token walk needs the worklist.
  // Keep offsets modulo 2^64, including a negative displacement followed
  // by a positive one. Stop at non-affine definitions such as PHIs.
  void cache_address(uint32_t id, const SpOffsetTable& sp) {
    uint32_t count = 0;
    while (id < fn.num_insts && addresses[id].base == kNoVal) {
      if (!spend()) return;
      const auto& v = fn.insts[id];
      if (sp.has_offset(id)) {
        addresses[id] = {sp.entry_sp_id, static_cast<uint64_t>(sp.offset_of(id))};
        break;
      }
      uint32_t next = v.src0;
      int64_t delta = 0;
      if (v.width != 64u || (v.op != OP_COPY && !detail::sp_addsub_shape(v, sp, &next, &delta))) {
        addresses[id] = {id, 0};
        break;
      }
      if (count >= tokens.cap) { exhausted = true; return; }
      tokens.worklist[count++] = id;
      addresses[id].offset = static_cast<uint64_t>(delta);
      id = next;
    }
    if (id >= fn.num_insts) return;
    Address value = addresses[id];
    while (count) {
      auto& entry = addresses[tokens.worklist[--count]];
      value.offset += entry.offset;
      entry = value;
    }
  }

  // REG-NEON-V0-DEST-CHOICE (test_mixed_vector_returns): the address
  // of STR Q0,[X0],#16 is the old X0. The ADD at the same PC writes
  // the new X0, which can also be residue at RET. Include pair and
  // structure stores, whose writebacks are separate SSA definitions too.
  bool store_writeback(const IrInst& v) const {
    if (v.op != OP_ADD || v.pc < fn.base_addr || ((v.pc - fn.base_addr) & 3u)) return false;
    const uint64_t i = (v.pc - fn.base_addr) / 4u;
    if (i >= fn.word_count) return false;
    const auto& d = fn.dec[i];
    return d.addr_mode == ADDR_POST_INDEX &&
           (d.kind == DEC_MEM_STORE || d.kind == DEC_STP ||
            (d.kind == DEC_SIMD_STRUCT_LDST && !(d.aux & 0x80u)));
  }

  bool init(hex::Arena& arena, bool has_loads) {
    effect_input = hex::arena_alloc_zeroed<uint8_t>(arena, fn.num_insts);
    if (!effect_input || !tokens.init(arena, fn.num_insts)) return false;
    if (has_loads) {
      addresses = arena.alloc<Address>(fn.num_insts);
      if (!addresses) return false;
      hex::ArenaScope scope(arena);
      SpOffsetTable sp{};
      if (!compute_sp_offsets(arena, arena, fn.insts, fn.num_insts, fn.phi_args, fn.num_phi_args, &sp))
        return false;
      for (uint32_t i = 0; i < fn.num_insts; ++i) addresses[i] = {kNoVal, 0};
      for (uint32_t i = 0; i < fn.num_insts && !exhausted; ++i) {
        const auto& v = fn.insts[i];
        if (fn.cfg.reachable_mask[v.block] && (return_value_load(v) || return_value_store(v)))
          cache_address(v.src0, sp);
      }
    }
    if (has_loads && !(demand = arena.alloc<ByteDemand>(fn.num_insts))) return false;

    // REG-NEON-V0-INDEX / REG-NEON-V0-EFFECT (test_mixed_vector_returns):
    // X0 may be live solely to address a store, supply its value (e.g. a
    // saved end pointer), or choose its destination. Include SELECT flags
    // and visit each definition at most once.
    uint32_t count = 0;
    auto mark = [&](uint32_t id) {
      if (id >= fn.num_insts || effect_input[id]) return;
      effect_input[id] = 1;
      tokens.worklist[count++] = id;
    };
    hex::ArenaScope scope(arena);
    struct ReturnTail { uint32_t lo, hi; uint8_t remaining; bool effect, choice; };
    auto* tail = hex::arena_alloc_zeroed<ReturnTail>(arena, fn.num_blocks);
    auto* blocks = arena.alloc<uint32_t>(fn.num_blocks);
    if (!tail || !blocks) return false;
    // REG-NEON-V0-RETURN-CHOICE (test_mixed_vector_returns): after
    // *out = r, a branch on W0 can still choose r or another vector,
    // either at a PHI or at separate RETs. Only omit return paths from
    // the control walk if every RET preserves one SSA input to a store.
    uint32_t common_v0 = kNoVal;
    for (uint32_t b = 0; b < fn.num_blocks; ++b) {
      if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
      const uint32_t id = fn.ret_v0[b];
      if (id >= fn.num_insts || (common_v0 != kNoVal && common_v0 != id)) {
        common_v0 = kNoVal;
        break;
      }
      common_v0 = id;
    }
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (!fn.cfg.reachable_mask[v.block]) continue;
      if (post_call_dce_has_side_effect(v) || v.op == OP_ATOMIC_LOAD ||
          detail::ordered_fp_effect(v, fn.ordered_fp_width)) tail[v.block].effect = true;
      if (return_value_store(v)) {
        mark(v.src0);
        mark(v.src1);
        mark(v.src2);
      }
      if (store_writeback(v)) mark(i);
    }
    // REG-NEON-V0-STORE-INPUT (test_mixed_vector_returns): lane and
    // interleaved stores, or a store of r + b, may all leave r in V0.
    // Close over store inputs before adding branch predicates. Both
    // phases share the visited set, so each definition is charged once.
    auto propagate_inputs = [&]() {
      while (count && !exhausted) {
        const auto& v = fn.insts[tokens.worklist[--count]];
        if (!spend(1u + v.phi_cnt)) break;
        if (v.op == OP_PHI) {
          for (uint32_t k = 0; k < v.phi_cnt; ++k) {
            const auto& arm = fn.phi_args[v.phi_off + k];
            if (arm.pred_blk < fn.num_blocks && fn.cfg.reachable_mask[arm.pred_blk]) mark(arm.val);
          }
        } else if (v.op != OP_CALL && v.op != OP_ICALL && v.op != OP_CALL_CLOBBER &&
                   !return_value_store(v)) {
          // REG-NEON-V0-EFFECT-LOAD: a load also uses its address. Follow
          // register operands (including the old vector for a lane load),
          // leaving memory tokens to the separate byte-demand walk.
          mark(v.src0);
          mark(v.src1);
          mark(v.src2);
        }
      }
    };
    propagate_inputs();
    // REG-NEON-V0-POLL / REG-NEON-V0-RETURN-PHI: a post-store
    // predicate can govern termination or another effect. Walk backwards
    // from RET only after all successors prove effect-free return paths.
    // Each block enters the queue at most once and cycles cannot drain.
    auto conditional = [](TermOp op) {
      return op == TERM_COND_FLAG || op == TERM_COND_ZERO || op == TERM_COND_BIT;
    };
    if (common_v0 != kNoVal && effect_input[common_v0]) {
      uint32_t pending = 0;
      for (uint32_t b = 0; b < fn.num_blocks; ++b) {
        if (!fn.cfg.reachable_mask[b]) continue;
        const auto& t = fn.terms[b];
        const uint32_t edges = fn.succ_off[b + 1u] - fn.succ_off[b];
        if (conditional(t.op) && edges == 2u && t.succ_true != t.succ_false) tail[b].remaining = 2;
        if (t.op == TERM_BR && edges == 1u) tail[b].remaining = 1;
        if (!tail[b].effect && t.op == TERM_RET && t.val < fn.num_insts) {
          tail[b].lo = tail[b].hi = t.val;
          blocks[pending++] = b;
        }
      }
      // REG-NEON-V0-NESTED-RETURN: keep the lowest and highest SSA
      // IDs returned by each subtree. Different bounds prove distinct
      // sets of alternatives. Equal bounds give no such evidence.
      auto incoming = [&](uint32_t pred, uint32_t lo, uint32_t hi) {
        if (pred >= fn.num_blocks || !fn.cfg.reachable_mask[pred] || hi >= fn.num_insts) return;
        auto& path = tail[pred];
        if (!path.remaining) return;
        if (fn.terms[pred].op == TERM_BR || path.remaining == 2u) {
          path.lo = lo;
          path.hi = hi;
        } else {
          if (path.lo == lo && path.hi == hi) return;
          path.choice = true;
          // A PHI still awaiting edge translation may collapse on a
          // predecessor. Do not summarize it as a fixed set of leaves.
          if (fn.insts[path.lo].op == OP_PHI || fn.insts[lo].op == OP_PHI) return;
          if (lo < path.lo) path.lo = lo;
          if (hi > path.hi) path.hi = hi;
        }
        if (--path.remaining == 0u && !path.effect) blocks[pending++] = pred;
      };
      while (pending && !exhausted) {
        const uint32_t b = blocks[--pending];
        const auto& result = fn.insts[tail[b].lo];
        if (tail[b].lo == tail[b].hi && result.op == OP_PHI && result.block == b) {
          if (!spend(1u + result.phi_cnt)) break;
          for (uint32_t k = 0; k < result.phi_cnt; ++k) {
            const auto& arm = fn.phi_args[result.phi_off + k];
            incoming(arm.pred_blk, arm.val, arm.val);
          }
        } else {
          if (!spend(1u + (fn.pred_off[b + 1u] - fn.pred_off[b]))) break;
          for (uint32_t e = fn.pred_off[b]; e < fn.pred_off[b + 1u]; ++e)
            incoming(static_cast<uint32_t>(fn.pred_src[e]), tail[b].lo, tail[b].hi);
        }
      }
    }
    for (uint32_t b = 0; b < fn.num_blocks; ++b) {
      if (!fn.cfg.reachable_mask[b]) continue;
      const auto& t = fn.terms[b];
      if (t.op == TERM_SWITCH || (conditional(t.op) && !tail[b].choice)) mark(t.val);
    }
    propagate_inputs();
    return true;
  }

  // REG-NEON-V0-DEST (test_mixed_vector_returns): LDR X0,[X0];
  // FRINTA V0,V0; STR Q0,[X0] leaves the destination in X0. Follow
  // copies and alternatives. A fresh result such as a computed count
  // can still prove a GP return. Calls are checked separately.
  bool feeds_effect(uint32_t root) {
    if (!effect_input) return false;
    const auto stamp = tokens.next_stamp();
    uint32_t count = 0;
    auto push = [&](uint32_t id) {
      if (id >= fn.num_insts || tokens.stamp[id] == stamp) return;
      tokens.stamp[id] = stamp;
      tokens.worklist[count++] = id;
    };
    push(root);
    while (count) {
      const auto id = tokens.worklist[--count];
      const auto& v = fn.insts[id];
      if (!spend(1u + v.phi_cnt)) return true;
      if (v.op == OP_CALL || v.op == OP_ICALL) continue;
      if (effect_input[id]) return true;
      if (v.op == OP_COPY) push(v.src0);
      if (v.op == OP_SELECT) { push(v.src1); push(v.src2); }
      if (v.op == OP_PHI) {
        for (uint32_t k = 0; k < v.phi_cnt; ++k) {
          const auto& arm = fn.phi_args[v.phi_off + k];
          if (arm.pred_blk < fn.num_blocks && fn.cfg.reachable_mask[arm.pred_blk]) push(arm.val);
        }
      }
    }
    return false;
  }

  // REG-NEON-V0-ATOMIC / REG-NEON-V0-RELOAD: both X0 and V0 may
  // receive a spill via LDAR, LD1R, an interleaved load or a lane insert.
  template <typename Visit>
  bool load_inputs(const IrInst& v, uint16_t bytes, Visit visit) {
    unsigned size = v.mem_bytes;
    uint64_t mask = bytes;
    if (v.op == OP_NEON_INTRINSIC) {
      if (v.subop == IR_NEON_LD_LANE) {
        size = 1u << ((v.imm >> 8u) & 3u);
        const unsigned dst = (v.imm & 0xffu) * size;
        if (dst + size > 16u) return false;
        const unsigned lane = ((1u << size) - 1u) << dst;
        if (bytes & ~lane) visit(v.src1, bytes & ~lane);
        mask = (bytes & lane) >> dst;
      } else {
        const bool replicate = v.subop == IR_NEON_LD1R;
        const unsigned elem = 1u << ((v.imm >> (replicate ? 0u : 4u)) & 3u);
        const unsigned regs = replicate ? 0u : (v.imm >> 16u) & 7u;
        const unsigned reg = replicate ? 0u : (v.imm >> 8u) & 7u;
        size = replicate ? elem : regs * v.mem_bytes;
        mask = 0;
        for (unsigned i = 0; i < v.width / 8u; ++i) {
          const unsigned j = (i / elem * regs + reg) * elem + i % elem;
          if (j >= 64u) return false;
          if (bytes & (1u << i)) mask |= 1ULL << j;
        }
      }
    }
    if (!size || size > 64u) return false;
    // REG-NEON-SIGNED-RELOAD (test_mixed_vector_returns): after
    // LDRSW X9; FMOV D0,X9; INS V0.S[0],W1, bytes 4..7 still
    // depend on byte 3. A signed W load extends only as far as byte 3.
    if (v.op == OP_MEM_LOAD && (v.mem_flags & IR_MEM_SIGNED)) {
      const unsigned width = v.width / 8u;
      if (size > width || width > 8u) return false;
      const uint64_t extended = (1ULL << width) - (1ULL << size);
      if (mask & extended) mask |= 1ULL << (size - 1u);
    }
    if (size < 64u) mask &= (1ULL << size) - 1u;
    if (!mask || !tokens.cap) return true;
    if (!addresses || v.src0 >= fn.num_insts) return false;
    Address read = addresses[v.src0];
    if (v.op == OP_ATOMIC_LOAD) read.offset += v.imm; // second LDXP result
    if (exhausted || v.mem_token >= fn.num_insts) return false;
    const auto stamp = tokens.next_stamp();
    uint32_t count = 0;
    // REG-NEON-V0-COVER: two STR D writes can replace one STR Q.
    // Merge remaining bytes at each token. Each byte enters at most once
    // per token, even if a backedge or a second predecessor adds demand.
    auto enqueue = [&](uint32_t id, uint64_t needed) {
      if (id >= fn.num_insts) return false;
      auto& d = demand[id];
      if (tokens.stamp[id] != stamp) {
        tokens.stamp[id] = stamp;
        d = {};
      }
      needed &= ~d.seen;
      if (needed && !d.pending) tokens.worklist[count++] = id;
      d.seen |= needed;
      d.pending |= needed;
      return true;
    };
    enqueue(v.mem_token, mask);
    while (count) {
      const auto id = tokens.worklist[--count];
      const auto& st = fn.insts[id];
      uint64_t needed = demand[id].pending;
      demand[id].pending = 0u;
      if (id == fn.entry_mem_token || !fn.cfg.reachable_mask[st.block]) continue;
      if (!spend(1u + st.phi_cnt)) return false;
      if (return_value_store(st)) {
        if (st.src0 >= fn.num_insts) return false;
        const Address write = addresses[st.src0];
        // A loop may visit the same SSA definition with a different
        // pointer. Only an invariant base proves the distance then.
        const bool exact = read.base == write.base && read.base < fn.num_insts &&
            (fn.num_blocks == 1u || fn.insts[read.base].op == OP_PARAM);
        const uint64_t delta = write.offset - read.offset;
        uint64_t before = needed;
        const uint16_t src = exact ? store_demand(st, delta, size, before) : 0xffffu;
        // CAS and non-swap RMW can mix old and new values. Their
        // dependence on old bytes may extend beyond this load's mask.
        if (src && (st.op == OP_ATOMIC_CAS ||
                    (st.op == OP_ATOMIC_RMW && st.subop != ATOMIC_SWP))) return false;
        if (src) visit(st.src1, src);
        if (st.op == OP_ATOMIC_STORE && st.src2 < fn.num_insts) {
          const uint16_t high = exact ? store_demand(st, delta + st.mem_bytes, size, before) : 0xffffu;
          if (high) visit(st.src2, high);
        }
        // An exclusive store can fail, so its old bytes may still reach us.
        if (st.op != OP_ATOMIC_STORE || st.subop == ATOMIC_STLR) needed = before;
        if (!needed) continue;
      }
      // A call may preserve memory. Follow its token, never its arguments.
      if (st.op == OP_PHI) {
        if (!st.phi_cnt || st.phi_off > fn.num_phi_args || st.phi_cnt > fn.num_phi_args - st.phi_off)
          return false;
        for (uint32_t k = 0; k < st.phi_cnt; ++k) {
          const auto& arm = fn.phi_args[st.phi_off + k];
          if (arm.pred_blk >= fn.num_blocks ||
              (fn.cfg.reachable_mask[arm.pred_blk] && !enqueue(arm.val, needed))) return false;
        }
      } else if (!enqueue(st.op == OP_COPY ? st.src0 : st.mem_token, needed)) return false;
    }
    return true;
  }
};

// REG-NEON-X0-LOW (test_mixed_vector_returns): FMOV X0,D1 after
// LD1 {V1.D}[1] cannot see the high lane. Keep distinct byte requests
// through joins and spill reloads, even if a later path adds new bytes.
struct RegisterDemand {
  uint16_t seen, pending;

  bool add(uint16_t bytes) {
    bytes &= ~seen;
    const bool queue = bytes && !pending;
    seen |= bytes;
    pending |= bytes;
    return queue;
  }

  uint16_t take() {
    const uint16_t bytes = pending;
    pending = 0u;
    return bytes;
  }
};

template <typename Push>
static bool return_copy_inputs(const IrInst& v, uint16_t bytes, Push push) {
  if (v.op == OP_COPY || v.op == OP_FP_MOV) {
    if (v.op == OP_FP_MOV && v.subop == FP_MOV_IMM) return true;
    if (v.width && v.width < 128u) bytes &= (1u << (v.width / 8u)) - 1u;
    push(v.src0, bytes);
    return true;
  }
  if (v.op != OP_NEON_INTRINSIC) return false;
  if (v.subop == IR_NEON_ORR && v.src0 == v.src1) {
    push(v.src0, bytes);
    return true;
  }
  if (v.subop != IR_NEON_LANE_INS_ELEM && v.subop != IR_NEON_LANE_INS_GEN) return false;
  const unsigned size = ((v.imm >> 16u) & 0xffu) / 8u;
  const unsigned dst = (v.imm & 0xffu) * size;
  const unsigned src = ((v.imm >> 8u) & 0xffu) * size;
  if (!size || size > 8u || dst + size > 16u || src + size > 16u) return false;
  const unsigned lane = ((1u << size) - 1u) << dst;
  push(v.src0, bytes & ~lane);
  push(v.src1, ((bytes & lane) >> dst) << src);
  return true;
}

// REG-NEON-V0-CALL (test_mixed_vector_returns): cond_call_store_V joins
// an untyped BL result with a parameter. A guessed prototype cannot settle
// the return bank. The ABI table is materialized only after this check.
static bool untyped_call_reaches_x0(const SsaFunction& fn, uint32_t root,
                                    const SsaCallProtoLookup* lookup, hex::abi::Arm64AbiVariant abi,
                                    MemSsaScratch& walk, RegisterDemand* demand, ReturnMemory& memory) {
  uint32_t count = 0u;
  const auto stamp = walk.next_stamp();
  auto push = [&](uint32_t id, uint16_t bytes = 0xffffu) {
    if (id >= fn.num_insts || !bytes) return;
    if (walk.stamp[id] != stamp) {
      walk.stamp[id] = stamp;
      demand[id] = {};
    }
    if (demand[id].add(bytes)) walk.worklist[count++] = id;
  };
  push(root, 0xffu); // X0
  while (count) {
    const uint32_t id = walk.worklist[--count];
    const auto& v = fn.insts[id];
    const uint16_t bytes = demand[id].take();
    if (!memory.spend(1u + v.phi_cnt)) return true;
    if (return_copy_inputs(v, bytes, push)) continue;
    if (v.op == OP_PHI) {
      for (uint32_t k = 0; k < v.phi_cnt; ++k) {
        const auto& arm = fn.phi_args[v.phi_off + k];
        if (arm.pred_blk < fn.num_blocks && fn.cfg.reachable_mask[arm.pred_blk]) push(arm.val, bytes);
      }
    } else if (return_value_load(v)) {
      // REG-NEON-V0-CALL-DATA: STR X0,[SP,#56]; LDR X0,[SP,#56].
      // Follow stored values, not the load address or the call memory token.
      if (!memory.load_inputs(v, bytes, push)) return true;
    } else if (v.op == OP_CALL || v.op == OP_ICALL) {
      hex::abi::CallPrototype proto{};
      const uint64_t target = v.op == OP_CALL ? v.imm : 0u;
      if (!lookup || !lookup->resolve || !lookup->resolve(lookup->user, target, id, &proto) ||
          !proto.has_return || proto.name_only || proto.caller_inferred || proto.callee_inferred)
        return true;
      hex::abi::ClassifiedReturn ret{};
      hex::abi::classify_call_return(abi, proto, ret);
      using hex::abi::AbiClass;
      if (ret.is_void || ret.partial || ret.unsupported || ret.indirect || ret.aggregate ||
          ret.swift_throws || ret.reg_count != 1u || ret.regs[0].bank != hex::abi::RegBank::GP ||
          ret.regs[0].index != 0u ||
          (ret.abi_class != AbiClass::INTEGER && ret.abi_class != AbiClass::POINTER)) return true;
    } else if (v.op != OP_CALL_CLOBBER && v.op != OP_TAILCALL && !return_value_store(v)) {
      // A CSEL, shift, mask or arithmetic operation still depends on
      // its inputs. Stop at calls even when their prototypes are known.
      push(v.src0);
      push(v.src1);
      push(v.src2);
    }
  }
  return false;
}

static inline bool post_call_dce_has_side_effect(const IrInst& ins) {
  switch (ins.op) {
    case OP_MEM_LOAD:
      return (ins.call_arg_flags & IR_MEM_DISPLAY_EVAL) != 0u;
    case OP_ATOMIC_LOAD:
      return ins.imm == 0ULL;
    case OP_EXCLUSIVE_CLEAR:
    case OP_MEM_STORE:
    case OP_CALL:
    case OP_ICALL:
    case OP_TAILCALL:
    case OP_ATOMIC_STORE:
    case OP_ATOMIC_RMW:
    case OP_ATOMIC_CAS:
    case OP_SYS_INTRINSIC:
    case OP_PAC_INTRINSIC:
    case OP_TRAP:
    case OP_SWITCH:
      return true;
    case OP_NEON_INTRINSIC:
      return ins.reg_class == REG_CLASS_MEM || detail::neon_fp_effect(ins) ||
             ins.subop == IR_NEON_ST_LANE ||
             ins.subop == IR_NEON_ST_STRUCT_REG;
    default:
      return false;
  }
}

static void sweep_dead_ssa_after_callargs(hex::Arena& scratch_arena,
                                          SsaFunction& fn,
                                          const SsaCallAbiTable& table,
                                          uint64_t self_addr, bool recompile) {
  const uint32_t ni = fn.num_insts;
  if (ni == 0u) return;
  uint8_t* live = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, ni);
  uint32_t* work = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, ni);
  if (!live || !work) return;  // OOM: skip DCE cleanly rather than corrupting IR.

  uint32_t wt = 0u;
  // PR #10016 / 4929016482, test_computed_capture_address.
  // ADD X8,X1,#8 need not have any ordinary users. The captured BL
  // introduces a new SSA use after initial DCE. Restore only the
  // selected address and its dependencies, including shared PHIs.
  // Keeping all X8 snapshots live produces a spurious in_x8 on 1182.
  auto mark_live = [&](uint32_t v, bool new_use = false) {
    if (v >= ni) return;
    auto& def = fn.insts[v];
    if (new_use && def.use_count < 0xffffu) ++def.use_count;
    if (!live[v] && (!def.dead || new_use)) {
      live[v] = 1u;
      work[wt++] = v;
    }
  };

  for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
    if (!fn.cfg.reachable_mask[b]) continue;
    if (fn.terms[b].val != kNoVal) mark_live(fn.terms[b].val);
    if (fn.fp_returns) fn.fp_returns[b].for_each(mark_live);
  }
  if (fn.ret_gp_x1 != kNoVal) mark_live(fn.ret_gp_x1);
  for (uint32_t i = 0u; i < ni; ++i) {
    const IrInst& ins = fn.insts[i];
    // #10016, test_resume_x8_sp_copy_on_one_edge. Only the selected MOV
    // supplies the bank write. Its X8 PHI can stay dead.
    if (recompile && table.resume_writes && i < table.resume_inst_count &&
        table.resume_writes[i] == 8u && ins.op == OP_COPY)
      mark_live(i, true);
    if (ins.dead) continue;
    if (ins.op == OP_PARAM || ins.op == OP_CALLEE_SAVED) {
      mark_live(i);
      continue;
    }
    if (ins.block < fn.num_blocks && fn.cfg.reachable_mask[ins.block] &&
        (post_call_dce_has_side_effect(ins) || detail::ordered_fp_effect(ins, fn.ordered_fp_width))) {
      mark_live(i);
    }
  }
  for (uint32_t s = 0u; s < table.count; ++s) {
    const SsaCallSite& site = table.sites[s];
    if (site.call_inst_id >= ni) continue;
    const IrInst& ci = fn.insts[site.call_inst_id];
    if (ci.dead || ci.block >= fn.num_blocks || !fn.cfg.reachable_mask[ci.block]) continue;
    if (site.abi.uses_x8_sret) mark_live(site.sret_value_id);
    else if (recompile && site.capture_call_outputs) mark_live(site.sret_value_id, true);
    // #10016, test_resume_mixed_receiver. The verified loop PHI is
    // consumed by the physical receiver even if no C argument uses it.
    if (recompile && table.mixed_receiver && site.has_resume_x20_val &&
        site.resume_x20_val < ni && fn.insts[site.resume_x20_val].op == OP_PHI)
      mark_live(site.resume_x20_val, true);
    if (recompile && site.has_resume_x8) mark_live(site.resume_x8_val, true);
    // #10016, test_receiver_record_tail. Preserve the receiver load at
    // the original LDP, before any payload writes to the call frame.
    // #10016, test_resume_saved_triples: preserve each receiver at its load.
    if (recompile && site.has_resume_x20_val &&
        (table.resume_saved_doubles || (table.count == 1u && site.resume_icall_target_is_x8))) mark_live(site.resume_x20_val, true);
    if (recompile && site.resume_vec_mask) {
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (site.resume_vec_mask & (1u << r)) mark_live(site.resume_vec_vals[r], true);
      }
    }
    if (recompile && site.resume_extra_gp_mask) {
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (site.resume_extra_gp_mask & (1u << r)) mark_live(site.resume_extra_gp_vals[r], true);
      }
    }
    if (recompile && site.pass_entry_vectors && site.bridge_overrides) {
      if (site.bridge_vec_mask) {
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (site.bridge_vec_mask & (1u << r)) mark_live(site.bridge_overrides->vec_vals[r], true);
        }
      }
      if (site.bridge_gp_override_mask) {
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (site.bridge_gp_override_mask & (1u << r)) mark_live(site.bridge_overrides->gp_vals[r], true);
        }
      }
    }
    // #10016, test_single_gp_window. In 963 the receiver load
    // has no ordinary users. Only an actual stack bridge consumes it.
    if (recompile && site.outgoing_frame_bytes && site.capture_call_outputs &&
        (ci.call_arg_flags & IR_CALL_SAVED_RECEIVER) && fn.call_snaps &&
        fn.num_call_snaps == 1u && fn.call_snaps[0].call_inst == site.call_inst_id)
      mark_live(fn.call_snaps[0].gp[20], true);
    const uint32_t max_args = (site.arg_count < hex::abi::kMaxClassifierArgs)
                                  ? site.arg_count
                                  : hex::abi::kMaxClassifierArgs;
    for (uint32_t a = 0u; a < max_args; ++a) {
      mark_live(site.arg_value_ids[a]);
      const uint32_t rc = (site.abi.args[a].reg_count <= hex::abi::kMaxClassifierPieces)
                              ? site.abi.args[a].reg_count
                              : hex::abi::kMaxClassifierPieces;
      for (uint32_t p = 0u; p < rc; ++p) {
        mark_live(site.arg_piece_value_ids[a][p]);
      }
    }
    for (uint32_t v = 0u; v < site.variadic_arg_count && v < 16u; ++v) {
      mark_live(site.variadic_arg_ids[v]);
    }
  }
  for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
    const SsaCallRegSnapshot& sn = fn.call_snaps[c];
    if (sn.call_inst >= ni) continue;
    const IrInst& ci = fn.insts[sn.call_inst];
    if (ci.dead || ci.block >= fn.num_blocks || !fn.cfg.reachable_mask[ci.block]) continue;
    if (ci.op == OP_CALL && ci.imm == self_addr) {
      for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r) mark_live(sn.gp[r]);
      for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) mark_live(sn.vec[v]);
      mark_live(sn.sp);
    }
  }

  uint32_t wh = 0u;
  while (wh < wt) {
    auto& ins = fn.insts[work[wh++]];
    const bool restored = ins.dead;
    if (restored) {
      ins.dead = 0u;
      ++fn.live_inst_count;
    }
    auto operand = [&](uint32_t id) { mark_live(id, restored); };
    operand(ins.src0);
    operand(ins.src1);
    operand(ins.src2);
    operand(ins.mem_token);
    if (ins.op == OP_ATOMIC_STORE && ins.subop != ATOMIC_STLR) {
      operand(static_cast<uint32_t>(ins.imm));
    }
    if (ins.op == OP_PHI && fn.phi_args && ins.phi_cnt > 0u &&
        ins.phi_off <= fn.num_phi_args && ins.phi_cnt <= fn.num_phi_args - ins.phi_off) {
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        operand(fn.phi_args[ins.phi_off + k].val);
      }
    }
    if (fn.call_args && ins.call_arg_cnt > 0u &&
        ins.call_arg_off <= fn.num_call_args &&
        ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off) {
      for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
        operand(fn.call_args[ins.call_arg_off + k]);
      }
    }
  }

  for (uint32_t i = 0u; i < ni; ++i) {
    if (!live[i] && !fn.insts[i].dead) {
      fn.insts[i].dead = 1u;
    }
  }
}

static bool accesses_fp_environment(const SsaFunction& fn) {
  for (uint32_t i = 0u; i < fn.word_count; ++i) {
    const DecInsn& ins = fn.dec[i];
    if ((ins.kind == DEC_MRS || ins.kind == DEC_MSR) &&
        (ins.imm_u == kSysRegFpcr || ins.imm_u == kSysRegFpsr)) {
      const uint32_t block = fn.insn_to_blk[i];
      if (block < fn.num_blocks && fn.cfg.reachable_mask[block]) return true;
    }
  }
  return false;
}

// REG-DISPLAY-FPSR-FLAGS (`fdiv d2,d0,d1; mrs x0,fpsr; ret`): FP operations
// accumulate exception and saturation flags in FPSR. The IR has no such
// dependency, so DCE drops the unused quotient that set the flag. True when a
// reachable FPSR access shares the function with any SIMD&FP data-processing
// word (bits [27:25] = 111).
static bool fpsr_depends_on_fp_ops(const SsaFunction& fn, const uint32_t* words) {
  bool fpsr = false, fp = false;
  for (uint32_t i = 0u; i < fn.word_count; ++i) {
    const uint32_t block = fn.insn_to_blk[i];
    if (block >= fn.num_blocks || !fn.cfg.reachable_mask[block]) continue;
    const DecInsn& ins = fn.dec[i];
    fpsr = fpsr || ((ins.kind == DEC_MRS || ins.kind == DEC_MSR) && ins.imm_u == kSysRegFpsr);
    fp = fp || ((words[i] >> 25u) & 7u) == 7u;
  }
  return fpsr && fp;
}

// A call to a prototyped void callee defines no return value: x0 after it is
// register residue. When every reachable RET only forwards such proven void
// call results (directly or through a shared epilogue PHI of proven void calls),
// the function is void, and `return voidcall();` is not valid C.
static bool every_ret_forwards_void_call(const SsaFunction& fn, const SsaCallAbiTable& table,
                                         const IrV2Inputs& in) {
  // REG-MACHO-VOID-EXIT (test_verified_void_exits): the optional BL
  // __ZdlPv leaves no return value. Its common RET may merge the residue
  // with untouched X0 from the skip edge. Require a verified void call
  // in that same merge, and reject any conflicting sibling exit.
  bool allow_skip = in.output_intent == IrV2OutputIntent::Display && in.user_ctx &&
      !fn.ret_abi_ambiguous && !fn.hfa_count && fn.ret_gp_x1 == kNoVal;
  auto verified_void = [&](const SsaCallSite& site) {
    if (!site.library_proto || site.partial || site.abi.partial) return false;
    const char* name = in.user_ctx->lookup_name(site.target);
    return name && !is_known_noreturn_symbol(name, 0u) &&
        library_signature(site, hex::StringView(name), site.arg_count, CType::void_t());
  };
  for (uint32_t i = 0u; allow_skip && i < table.count; ++i) {
    const auto& site = table.sites[i];
    const auto& call = fn.insts[site.call_inst_id];
    if (call.op == OP_TAILCALL && fn.cfg.reachable_mask[call.block] &&
        (call.subop != 0u || !verified_void(site))) allow_skip = false;
  }
  bool saw_skip = false;
  auto is_proven_void_call = [&](uint32_t inst_id) -> bool {
    if (inst_id >= fn.num_insts || fn.insts[inst_id].dead || fn.insts[inst_id].op != OP_CALL) {
      return false;
    }
    for (uint32_t i = 0u; i < table.count; ++i) {
      const SsaCallSite& site = table.sites[i];
      if (site.call_inst_id == inst_id) {
        if (allow_skip && !verified_void(site)) allow_skip = false;
        // Guard (PR #10016 review thread 4838360586, regression
        // test_ir_decompile_native test_undeclared_return_is_not_void): a
        // resolver may know the arguments but not the return
        // (has_return == false); the classified VOID default then proves
        // nothing, and two such calls joined at a RET must keep X0.
        return site.has_proto && !site.proto_inferred && site.ret_declared &&
               site.abi.ret.kind == hex::decomp::ir::CallReturnKind::VOID;
      }
    }
    return false;
  };

  bool any = false;
  for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
    if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
    const uint32_t root = fn.terms[b].val;
    if (root == kNoVal || root >= fn.num_insts) return false;

    uint32_t walk[64] = {root};
    uint32_t count = 1u;
    bool saw_void_leaf = false;
    for (uint32_t j = 0u; j < count; ++j) {
      const uint32_t id = walk[j];
      if (id >= fn.num_insts || fn.insts[id].dead) return false;
      const IrInst& ins = fn.insts[id];
      auto push = [&](uint32_t next) -> bool {
        if (next >= fn.num_insts) return false;
        for (uint32_t s = 0u; s < count; ++s) {
          if (walk[s] == next) return true;
        }
        if (count == 64u) return false;
        walk[count++] = next;
        return true;
      };
      if (ins.op == OP_COPY) {
        if (!push(ins.src0)) return false;
        continue;
      }
      if (ins.op == OP_PHI) {
        if (!fn.phi_args || ins.phi_cnt == 0u ||
            ins.phi_off > fn.num_phi_args ||
            ins.phi_cnt > fn.num_phi_args - ins.phi_off) {
          return false;
        }
        bool any_reachable_arm = false;
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          const PhiArg& arm = fn.phi_args[ins.phi_off + k];
          if (arm.pred_blk >= fn.num_blocks || !fn.cfg.reachable_mask[arm.pred_blk]) continue;
          any_reachable_arm = true;
          if (!push(arm.val)) return false;
        }
        if (!any_reachable_arm) return false;
        continue;
      }
      if (allow_skip && ins.op == OP_PARAM && ins.reg_class == REG_CLASS_GP &&
          ins.imm == 0u && ins.width == 64u) {
        saw_skip = true;
        continue;
      }
      if (!is_proven_void_call(id)) return false;
      saw_void_leaf = true;
    }
    if (!saw_void_leaf) return false;
    any = true;
  }
  return any && (!saw_skip || allow_skip);
}

struct CallArgRootCtx {
  const IrV2Inputs* mapped = nullptr;
  const IrV2Inputs* display = nullptr;
  const SsaFunction* fn = nullptr;
  const ObjcSelectorTable* slots = nullptr;
  hex::abi::Arm64AbiVariant abi_variant;
  const SsaCallProtoLookup* protos;
};

static hex::abi::TypeDesc objc_site_param_desc(uint8_t pk) {
  hex::abi::TypeDesc t{};
  switch (pk) {
    case hex_known_sigs::PK_INT:
      t.type_name = "int"; t.bits = 32u; t.bytes = 4u; t.is_signed = hex::abi::TriBool::TRUE_VAL; break;
    case hex_known_sigs::PK_LONG:
      t.type_name = "int64_t"; t.bits = 64u; t.bytes = 8u; t.is_signed = hex::abi::TriBool::TRUE_VAL; break;
    case hex_known_sigs::PK_SIZE:
      t.type_name = "size_t"; t.bits = 64u; t.bytes = 8u; t.is_signed = hex::abi::TriBool::FALSE_VAL; break;
    case hex_known_sigs::PK_PTR:
      t.type_name = "void *"; t.bits = 64u; t.bytes = 8u; t.is_pointer = hex::abi::TriBool::TRUE_VAL; break;
    case hex_known_sigs::PK_DOUBLE:
      t.type_name = "double"; t.bits = 64u; t.bytes = 8u; break;
    case hex_known_sigs::PK_FLOAT:
      t.type_name = "float"; t.bits = 32u; t.bytes = 4u; break;
    case hex_known_sigs::PK_UINT:
      t.type_name = "uint32_t"; t.bits = 32u; t.bytes = 4u; t.is_signed = hex::abi::TriBool::FALSE_VAL; break;
    case hex_known_sigs::PK_CHAR:
      t.type_name = "int8_t"; t.bits = 8u; t.bytes = 1u; t.is_signed = hex::abi::TriBool::TRUE_VAL; break;
    case hex_known_sigs::PK_UINT64:
    default:
      t.type_name = "uint64_t"; t.bits = 64u; t.bytes = 8u; t.is_signed = hex::abi::TriBool::FALSE_VAL; break;
  }
  return t;
}

static hex::abi::TypeDesc objc_site_ret_desc(uint8_t rk, uint8_t proto_flags) {
  hex::abi::TypeDesc t{};
  if (proto_flags == 8u && rk == hex_known_sigs::RET_UINT) {
    t.type_name = "bool"; t.bits = 8u; t.bytes = 1u; t.is_signed = hex::abi::TriBool::FALSE_VAL;
    return t;
  }
  switch (rk) {
    case hex_known_sigs::RET_VOID:
      t.type_name = "void"; t.is_void = true; break;
    case hex_known_sigs::RET_INT:
      t.type_name = "int"; t.bits = 32u; t.bytes = 4u; t.is_signed = hex::abi::TriBool::TRUE_VAL; break;
    case hex_known_sigs::RET_LONG:
      t.type_name = "int64_t"; t.bits = 64u; t.bytes = 8u; t.is_signed = hex::abi::TriBool::TRUE_VAL; break;
    case hex_known_sigs::RET_SIZE:
      t.type_name = "size_t"; t.bits = 64u; t.bytes = 8u; t.is_signed = hex::abi::TriBool::FALSE_VAL; break;
    case hex_known_sigs::RET_PTR:
      t.type_name = "void *"; t.bits = 64u; t.bytes = 8u; t.is_pointer = hex::abi::TriBool::TRUE_VAL; break;
    case hex_known_sigs::RET_DOUBLE:
      t.type_name = "double"; t.bits = 64u; t.bytes = 8u; break;
    case hex_known_sigs::RET_FLOAT:
      t.type_name = "float"; t.bits = 32u; t.bytes = 4u; break;
    case hex_known_sigs::RET_UINT:
      t.type_name = "uint32_t"; t.bits = 32u; t.bytes = 4u; t.is_signed = hex::abi::TriBool::FALSE_VAL; break;
    case hex_known_sigs::RET_UINT64:
    default:
      t.type_name = "uint64_t"; t.bits = 64u; t.bytes = 8u; t.is_signed = hex::abi::TriBool::FALSE_VAL; break;
  }
  return t;
}

static bool fill_objc_callsite_proto(const UserDecompileContext* uctx, const SsaFunction* fn,
                                     uint32_t call_inst_id, hex::abi::TypeDesc* arg_buf,
                                     hex::abi::CallPrototype* out) {
  if (!uctx || !uctx->objc_callsite_proto_count || !fn || call_inst_id >= fn->num_insts ||
      !arg_buf || !out) return false;
  const auto* p = uctx->lookup_objc_callsite_proto(fn->insts[call_inst_id].pc);
  const uint8_t min_args = p && p->is_verified_nslog ? 1u : 2u;
  if (!p || p->arg_count < min_args || p->arg_count > HEX_USER_CTX_MAX_CALL_PROTO_ARGS) return false;
  *out = hex::abi::CallPrototype{};
  out->has_args = true;
  out->arg_count = p->arg_count;
  out->variadic = p->is_verified_nslog;
  out->fixed_param_count = p->is_verified_nslog ? 1 : -1;
  out->library_proto = true;
  for (uint32_t i = 0u; i < p->arg_count; ++i) {
    arg_buf[i] = objc_site_param_desc(p->arg_kinds[i]);
  }
  out->args = arg_buf;
  out->has_return = true;
  out->ret = objc_site_ret_desc(p->ret_kind, p->proto_flags);
  return true;
}

struct ObjcCallSiteProtoAdapter {
  const SsaCallProtoLookup* inner;
  const UserDecompileContext* uctx;
  const SsaFunction* fn;
  hex::abi::TypeDesc arg_buf[HEX_USER_CTX_MAX_CALL_PROTO_ARGS];
  static bool resolve(void* user, uint64_t target, uint32_t call_inst_id,
                      hex::abi::CallPrototype* out) {
    auto* self = static_cast<ObjcCallSiteProtoAdapter*>(user);
    if (!self) return false;
    if (fill_objc_callsite_proto(self->uctx, self->fn, call_inst_id, self->arg_buf, out)) {
      return true;
    }
    return self->inner && self->inner->resolve &&
           self->inner->resolve(self->inner->user, target, call_inst_id, out);
  }
};

static uint64_t resolve_call_arg_roots(void* user, uint32_t call_inst_id, uint64_t target) {
  const CallArgRootCtx* ctx = static_cast<const CallArgRootCtx*>(user);
  if (!ctx) return 0ULL;

  hex::abi::TypeDesc site_args[HEX_USER_CTX_MAX_CALL_PROTO_ARGS]{};
  hex::abi::CallPrototype proto{};
  const bool from_site = ctx->display && ctx->display->output_intent == IrV2OutputIntent::Display &&
      ctx->display->fold_global_addresses && ctx->display->user_ctx &&
      !ctx->display->user_ctx->objc_c_syntax &&
      fill_objc_callsite_proto(ctx->display->user_ctx, ctx->fn, call_inst_id, site_args, &proto);
  if (!from_site &&
      (!ctx->protos || !ctx->protos->resolve ||
       !ctx->protos->resolve(ctx->protos->user, target, call_inst_id, &proto) || !proto.has_args)) {
    return 0ULL;
  }

  hex::decomp::ir::IrCallSiteMaterialization mat{};
  hex::decomp::ir::materialize_call_abi(ctx->abi_variant, target, proto, mat);

  // Bits 0..30 = x0..x30 (x0..x8 + E13 Swift x20..x22), bits 32..39 = v0..v7.
  uint64_t gp_bits = static_cast<uint64_t>(mat.gp_arg_mask & 0x1FFu);
  // REG-SWIFT-SELF-IMPORT: keep the X20 definition live even in
  // a Darwin caller without a function-wide Swift ABI.
  if (proto.library_proto) gp_bits |= mat.gp_arg_mask & (1u << 20);
  if (ctx->abi_variant == hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64) {
    gp_bits |= static_cast<uint64_t>((mat.gp_arg_mask & 0x00700000u) | 0x00700000u);
  }
  const uint64_t fp_bits =
      static_cast<uint64_t>(mat.fp_arg_mask & 0xFFu) << SsaBuildOptions::kCallArgRootVecShift;
  return gp_bits | fp_bits;
}

static bool resolve_call_arg_roots_v2(void* user,
                                      uint32_t call_inst_id,
                                      uint64_t target,
                                      SsaBuildOptions::SsaCallArgRootInfo* out) {
  if (!out) return false;
  *out = SsaBuildOptions::SsaCallArgRootInfo{};
  const CallArgRootCtx* ctx = static_cast<const CallArgRootCtx*>(user);
  if (!ctx) return true;

  hex::abi::TypeDesc site_args[HEX_USER_CTX_MAX_CALL_PROTO_ARGS]{};
  hex::abi::CallPrototype proto{};
  const bool from_site = ctx->display && ctx->display->output_intent == IrV2OutputIntent::Display &&
      ctx->display->fold_global_addresses && ctx->display->user_ctx &&
      !ctx->display->user_ctx->objc_c_syntax &&
      fill_objc_callsite_proto(ctx->display->user_ctx, ctx->fn, call_inst_id, site_args, &proto);
  if (!from_site && (!ctx->protos || !ctx->protos->resolve ||
      !ctx->protos->resolve(ctx->protos->user, target, call_inst_id, &proto))) {
    // REG-CALLEE-FORWARDED-GP (test_forwarded_gp_inputs): an observed
    // X0,X1 pair can extend MOV X0,#7; BL add. Require agreement with
    // every possible input except LR. A hole, X8, Vn or stack read does
    // not prove a GP prefix. Keep the call unprototyped and its loss flag.
    const auto* map = ctx->mapped;
    if (map && target && target != map->base_addr) {
      const auto* r = find_callee_reads(map->callee_reads, map->callee_reads_count, target);
      if (r && ctx->display) {
        out->replaces_x0 = r->replaces_x0;
        out->overwrites_void_x0 = r->overwrites_void_x0;
      }
      if (r && !r->stack && r->reads != ~0ULL) {
        out->callee_unread_gp = static_cast<uint8_t>(~r->reads & 0xFFu);
        out->callee_unread_vec = r->never_reads_vec_args();
      }
      if (r && !r->stack) {
        uint32_t mask = r->entry_gp_inputs;
        if (mask && !(mask & (mask + 1u)) && (r->reads & ~(1ULL << 30u)) == mask) {
          for (; mask; mask >>= 1u) ++out->callee_gp_end;
        } else if (r->proven_sparse_gp_contract && r->proven_gp_mask != 0u &&
                   (r->reads & ~(1ULL << 30u)) == r->proven_gp_mask) {
          out->callee_sparse_gp_mask = r->proven_gp_mask;
        }
      }
    }
    if (!ctx->protos || !ctx->protos->resolve) return true;
    // #10201, test_objc_dispatch_display_native: the stub supplies X1.
    const auto* in = ctx->display;
    if (in && in->user_ctx && target && target != in->base_addr) {
      const auto* entry = in->user_ctx->lookup_name_entry(target);
      if (entry && entry->supplies_x1) {
        out->compact_selector = out->selector_stub = true;
        out->nullary_stub = entry->nullary_selector;
        return true;
      }
      const char* name = entry ? entry->name : nullptr;
      const auto sel = name ? objc_msgsend_stub_selector(name) : hex::StringView{};
      if (!sel.empty()) {
        out->selector_stub = true;
        out->nullary_stub = sel.find(':') == hex::StringView::npos;
      }
      // #10212 (test_objc_dispatch_display_native): a double in D0
      // can pass through unchanged. Extend only a verified all-GP IMP
      // with matching selector arity. Never bind a callee prototype
      // from this caller-side evidence.
      out->msgsend_slots = ctx->slots && name &&
          (hex::StringView(name) == "_objc_msgSend" || hex::StringView(name) == "objc_msgSend");
      const auto* fn = ctx->fn;
      const unsigned gp = (in->user_ctx->flags >> 16u) & 7u;
      if (gp && gp <= 6u && in->fold_global_addresses && !in->swift_abi &&
          fn && fn->call_snaps && fn->num_call_snaps) {
        auto arity = [](hex::StringView s) {
          unsigned n = 0;
          for (size_t i = 0; i < s.size(); ++i) n += s[i] == ':';
          return n;
        };
        const auto method = objc_method_selector({in->raw_name, in->raw_name_len});
        if (arity(method) != gp) return true;
        const bool single = fn->num_call_snaps == 1u && fn->call_snaps[0].call_inst == call_inst_id;
        // REG-OBJC-MULTICALL-FORWARD (test_objc_dispatch_display_native):
        // a receiver factory before send:to:with: used to drop restored X3/X4.
        // For multiple calls require the exact stub selector. forwarded_gp_end
        // in ir_ssa checks each snapshot for unchanged X2..Xn and no FP args
        // both before dead-code elimination and when building the final list.
        const bool same_stub = fn->num_call_snaps > 1u && sel == method;
        if (same_stub || (single && (arity(sel) == gp ||
            (out->msgsend_slots &&
             objc_slot_arity(fn->insts, fn->num_insts, fn->call_snaps[0].gp[1], ctx->slots) == gp))))
          out->forwarded_gp_end = static_cast<uint8_t>(gp + 2u);
      }
    }
    return true;
  }

  hex::decomp::ir::IrCallSiteMaterialization mat{};
  hex::decomp::ir::materialize_call_abi(ctx->abi_variant, target, proto, mat);
  out->proto_inferred = proto.caller_inferred;
  if (proto.has_args &&
      !(mat.partial && (!proto.variadic || (mat.gp_arg_mask == 0u && mat.fp_arg_mask == 0u && proto.arg_count != 0u)))) {
    out->proto_known = true;
    out->is_variadic = proto.variadic;

    uint64_t gp_bits = static_cast<uint64_t>(mat.gp_arg_mask & 0x1FFu);
    if (proto.library_proto) gp_bits |= mat.gp_arg_mask & (1u << 20);
    if (ctx->abi_variant == hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64) {
      gp_bits |= static_cast<uint64_t>((mat.gp_arg_mask & 0x00700000u) | 0x00700000u);
    }
    const uint64_t fp_bits =
        static_cast<uint64_t>(mat.fp_arg_mask & 0xFFu) << SsaBuildOptions::kCallArgRootVecShift;
    out->reg_mask = gp_bits | fp_bits;
    // REG-OBJC-STUB-X1: X1 is defined inside a verified dispatch stub.
    const auto* in = ctx->display;
    if (in && in->fold_global_addresses && in->user_ctx && !in->user_ctx->objc_c_syntax &&
        !in->swift_abi && !proto.caller_inferred && !proto.callee_inferred && !proto.variadic &&
        target && target != in->base_addr && !mat.partial && !mat.uses_x8_sret && !fp_bits) {
      const auto* entry = in->user_ctx->lookup_name_entry(target);
      if (entry && entry->supplies_x1) out->selector_stub = true;
    }
    out->leaf_preserves_arg_tail = proto.callee_inferred;
    out->leaf_gp_writes = proto.leaf_gp_writes;
  }

  const bool ret_kind_allows_aggregate =
      mat.ret.kind == hex::decomp::ir::CallReturnKind::HFA_HVA ||
      mat.ret.kind == hex::decomp::ir::CallReturnKind::SWIFT_MULTI;
  // Even a caller-inferred signature can constrain how a call will be
  // lowered. The width is only a hint unless ret_proto_known is set below.
  if (proto.has_return && !mat.uses_x8_sret && !mat.ret.partial &&
      mat.ret.kind == hex::decomp::ir::CallReturnKind::FP_SCALAR &&
      (mat.ret.bits == 32u || mat.ret.bits == 64u)) {
    out->ret_fp_bits = static_cast<uint8_t>(mat.ret.bits);
  }
  if (proto.has_return && !proto.caller_inferred && !mat.uses_x8_sret &&
      !mat.ret.partial &&
      (!mat.ret.is_aggregate || ret_kind_allows_aggregate) &&
      mat.ret.kind != hex::decomp::ir::CallReturnKind::UNKNOWN &&
      mat.ret.kind != hex::decomp::ir::CallReturnKind::SRET_X8) {
    out->ret_proto_known = true;
    out->ret_is_void = (mat.ret.kind == hex::decomp::ir::CallReturnKind::VOID);
    if (mat.ret.kind == hex::decomp::ir::CallReturnKind::GPR2 &&
        mat.ret.reg_count == 2u &&
        mat.ret.regs[0].bank == hex::abi::RegBank::GP &&
        mat.ret.regs[1].bank == hex::abi::RegBank::GP &&
        mat.ret.regs[0].index == 0u &&
        mat.ret.regs[1].index == 1u) {
      out->ret_reg_mask |= (1ULL << 0u) | (1ULL << 1u);
    } else if (mat.ret.kind == hex::decomp::ir::CallReturnKind::GPR1 &&
               mat.ret.reg_count >= 1u &&
               mat.ret.regs[0].bank == hex::abi::RegBank::GP) {
      out->ret_reg_mask |= (1ULL << mat.ret.regs[0].index);
    } else if (mat.ret.kind == hex::decomp::ir::CallReturnKind::FP_SCALAR ||
               mat.ret.kind == hex::decomp::ir::CallReturnKind::HFA_HVA) {
      for (uint32_t r = 0u; r < mat.ret.reg_count && r < 4u; ++r) {
        if (mat.ret.regs[r].bank == hex::abi::RegBank::FP && mat.ret.regs[r].index < 8u) {
          out->ret_reg_mask |= (1ULL << (SsaBuildOptions::kCallArgRootVecShift + mat.ret.regs[r].index));
        }
      }
    } else if (mat.ret.kind == hex::decomp::ir::CallReturnKind::SWIFT_MULTI) {
      for (uint32_t r = 0u; r < mat.ret.reg_count && r < 4u; ++r) {
        if (mat.ret.regs[r].bank == hex::abi::RegBank::GP && mat.ret.regs[r].index < 31u) {
          out->ret_reg_mask |= (1ULL << mat.ret.regs[r].index);
        } else if (mat.ret.regs[r].bank == hex::abi::RegBank::FP && mat.ret.regs[r].index < 8u) {
          out->ret_reg_mask |= (1ULL << (SsaBuildOptions::kCallArgRootVecShift + mat.ret.regs[r].index));
        }
      }
    }
  }
  return true;
}

static uint32_t cstr_len_bounded(const char* s, uint32_t cap) {
  if (!s) return 0u;
  uint32_t n = 0u;
  while (n < cap && s[n] != '\0') ++n;
  return n;
}

// REG-SSA-MAPPED-LAYOUT (test_mapped_layout). BL sum reads X0 at
// offsets 0..32. A prefix ending at LDR X2,[X0,#32] could still escape
// the pointer. Require the mapped RET, the complete incoming GP mask,
// and the same direct target in machine code and in the live snapshot.
// No caller names, ambient prototypes or recursively inferred summaries
// enter the leaf solver. The returned facts own all of their storage.
static bool mapped_leaf_layout(const IrV2Inputs& in, const SsaFunction& fn,
                               const SsaCallAbiTable& table, hex::Arena& scratch,
                               SsaDataLayout& layout, IrType* gp_types) {
  if (!in.callee_code || in.callee_code->count > CalleeCode::kMaxRegions ||
      table.count != 1u || fn.num_call_snaps != 1u || !fn.call_snaps ||
      (in.budget && (in.budget->max_steps || in.budget->max_nodes))) return false;
  const auto& site = table.sites[0];
  const auto target = site.target;
  if (!target || target == in.base_addr || (target & 3u) ||
      site.call_inst_id >= fn.num_insts || fn.call_snaps[0].call_inst != site.call_inst_id ||
      site.library_proto || site.ret_only_bound || site.gp_return_only ||
      // #10312: a proven GP contract comes from the mapped instructions,
      // just like a word accessor. It is not an external declaration.
      (site.has_proto && !site.proto_inferred && !site.callee_inferred &&
       !site.word_accessor && !site.proven_gp_contract))
    return false;
  const auto& call = fn.insts[site.call_inst_id];
  const uint64_t word = (call.pc - in.base_addr) / 4u;
  if (call.dead || call.op != OP_CALL || call.imm != target || word >= in.word_count ||
      fn.dec[word].kind != DEC_BL || fn.dec[word].target_addr != target) return false;
  const auto* r = find_callee_reads(in.callee_reads, in.callee_reads_count, target);
  if (!r || r->stack || !r->entry_gp_inputs ||
      (r->entry_gp_inputs & (r->entry_gp_inputs + 1u)) ||
      (r->reads & ~(1ULL << 30u)) != r->entry_gp_inputs) return false;

  // The bridge's windows may overlap. Equal copies are harmless, but
  // choosing the first of two different bytes would invalidate the proof.
  uint32_t words[64];
  uint32_t count = 0u;
  uint32_t observed = 0u;
  uint64_t incoming = r->entry_gp_inputs;
  for (; count < 64u; ++count) {
    const auto pc = target + count * 4u;
    if (pc < target || (pc >= in.base_addr && (pc - in.base_addr) / 4u < in.word_count))
      return false;
    bool found = false;
    for (uint32_t i = 0; i < in.callee_code->count; ++i) {
      const auto& map = in.callee_code->regions[i];
      if (pc < map.va || (pc - map.va) / 4u >= map.count) continue;
      if (!map.words || (map.va & 3u)) return false;
      const auto w = map.words[(pc - map.va) / 4u];
      if (found && words[count] != w) return false;
      words[count] = w;
      found = true;
    }
    if (!found) return false;
    if (words[count] == 0xd65f03c0u) break;  // RET X30
    DecInsn d{};
    if (!decode_arm64_for_lifting(words[count], pc, target, 64u, &d)) return false;
    // Cross-check DCE against every decoded memory operand. A dead
    // second load with a different width still contradicts the layout.
    if (d.kind == DEC_LDP || d.kind == DEC_STP ||
        d.kind == DEC_MEM_LOAD || d.kind == DEC_MEM_STORE) {
      // A W0 write before LDR [X0] clears the high half even when an
      // optimizer later elides it. Require the original physical base.
      if (d.rn >= 8u || !(incoming & (1u << d.rn))) return false;
      observed += (d.kind == DEC_LDP || d.kind == DEC_STP) ? 2u : 1u;
    } else if (d.kind < DEC_NOP || d.kind > DEC_CCMP_IMM) return false;
    incoming &= ~arm64_reg_effects(words[count], d).may_write;
  }
  if (count == 64u || !observed || observed > SsaDataLayout::capacity ||
      (in.budget && in.budget->max_words && count + 1u > in.budget->max_words)) return false;

  hex::ArenaScope scope(scratch);
  SsaFunction leaf{};
  SsaBuildOptions opts{};
  opts.run_optimize = true;
  opts.require_lowerable_entry = true;
  opts.darwin_abi = in.abi_variant == hex::abi::Arm64AbiVariant::DARWIN_ARM64;
  if (build_and_optimize_arm64_ssa(scratch, words, count + 1u, target, &opts, &leaf) != HEX_OK ||
      leaf.inst_overflow || leaf.num_blocks != 1u || leaf.num_call_snaps ||
      leaf.terms[0].op != TERM_RET) return false;
  auto* env = hex::arena_alloc_zeroed<TypeEnv>(scratch, 1u);
  if (!env) return false;
  env->reset();
  auto* local = hex::arena_alloc_zeroed<SsaLayoutAnalysis>(scratch, 1u);
  if (!local) return false;
  env->layouts = local;
  TypePropConfig cfg{};
  cfg.abi_variant = in.abi_variant;
  IrTypeMap map{};
  if (propagate_ssa_types(leaf, *env, scratch, scratch, &map, &cfg) != HEX_OK ||
      !local->result.complete || local->result.count != observed || env->get_conflict_count()) return false;
  // The field observations can follow a linked-list PHI. Propagating
  // an element type requires a stronger proof, namely the very same
  // unchanged register from caller entry to BL, including all W writes.
  uint64_t forwarded = call.block == 0u ? r->entry_gp_inputs : 0u;
  for (uint32_t i = 0u; i < word && forwarded; ++i)
    forwarded &= ~arm64_reg_effects(in.words[i], fn.dec[i]).may_write;
  for (uint32_t i = 0u; i < leaf.num_insts; ++i) {
    const auto& p = leaf.insts[i];
    if (p.dead || p.op != OP_PARAM || p.reg_class != REG_CLASS_GP || p.width != 64u ||
        p.imm >= 8u || !(forwarded & (1u << p.imm))) continue;
    const IrType type = map.type_of(i);
    if (type.kind == TypeKind::PTR && type.name_len && map.source_of(i) <= TypeSource::INFERRED)
      gp_types[p.imm] = type;
  }
  layout = local->result;
  return true;
}

// Sibling branches and proven direct BL/RET wrappers both forward the
// callee's return registers. Recover that shape only from a known ABI.
static CType forwarded_call_return_type(const IrV2Inputs& in, const SsaCallSite& site,
                                        hex::StringView name, bool local_gp) {
  if (!site.has_proto || !in.protos || !in.protos->resolve) return CType::unknown();
  hex::abi::CallPrototype proto{};
  // PR #10186, comment 5057967506 (test_import_tail_returns): naming a
  // B target strlen cannot prove that the wrapper forwards X0.
  if (!in.protos->resolve(in.protos->user, site.target, site.call_inst_id, &proto) ||
      !proto.has_return || proto.name_only) return CType::unknown();
  // REG-MIXED-TAIL-RETURN (test_explicit_direct_tail_return_only):
  // B target with a guessed int32_t result is still unknown, even when
  // the resolver supplies an argument list and no user context exists.
  if (!site.ret_declared || site.proto_inferred || site.callee_inferred ||
      proto.caller_inferred || proto.callee_inferred || site.library_proto != proto.library_proto)
    return CType::unknown();
  const bool verified_library = site.library_proto;
  if (!verified_library && in.user_ctx) {
    // #10090, tests/decompiler/arm64-signature-recovery.test.mjs: b memcmp@plt
    // forwards signed W0 and b strlen@plt forwards unsigned X0. The bridge
    // marks even verified imports as inferred so the library table can
    // override its placeholder. Require that override in both ABI lookups.
    // Neither a bare name nor the fallback arity proves a return register.
    constexpr uint8_t kCallerInferred = 2u;
    const auto* context_proto = in.user_ctx->lookup_call_proto(site.target);
    if (context_proto && (context_proto->proto_flags & kCallerInferred) != 0u) {
      return CType::unknown();
    }
  }

  hex::abi::ClassifiedReturn ret{};
  hex::abi::classify_call_return(in.abi_variant, proto, ret);
  if (ret.partial || ret.unsupported || ret.indirect || ret.aggregate || ret.swift_throws) {
    return CType::unknown();
  }
  using AbiClass = hex::abi::AbiClass;
  // PR #10186, test_verified_bl_returns and test_import_tail_returns:
  // KnownSig models getuid as int. Requiring the exact C declaration
  // avoids turning uid_t 0x80000001 into a negative wrapper result.
  if (local_gp || (verified_library && (ret.abi_class == AbiClass::INTEGER ||
                                        ret.abi_class == AbiClass::POINTER))) {
    if (!verified_library || ret.bits != site.abi.ret.bits) return CType::unknown();
    // REG-DARWIN-NARROW-RESULT (test_verified_macho_imports):
    // CFNumberGetValue returns MacTypes Boolean, an unsigned byte.
    // Preserve all eight bits only when both declarations agree on
    // uint8_t and the complete call binding proves a single W0 result.
    if (ret.abi_class == AbiClass::INTEGER && ret.bits == 8u && proto.ret.bytes == 1u &&
        proto.ret.bits == 8u && proto.ret.type_name && hex::StringView(proto.ret.type_name) == "uint8_t" &&
        proto.ret.is_signed == hex::abi::TriBool::FALSE_VAL && !site.abi.ret.is_signed &&
        !site.partial && !site.abi.partial && site.abi.gp_ret_mask == 1u && !site.abi.fp_ret_mask) {
      const auto byte = CType::u(8u);
      const auto* sig = library_signature(site, name, site.arg_count, byte);
      return sig && sig->ret_type.equals(byte) ? byte : CType::unknown();
    }
    // REG-MACHO-BOOL-ABI (test_verified_macho_imports): a zero-extended
    // Swift C runtime Bool must agree with the independent C declaration.
    // A byte-sized GP result on its own is insufficient.
    if (ret.abi_class == AbiClass::INTEGER && ret.bits == 8u && proto.ret.bytes == 1u &&
        proto.ret.bits == 8u && proto.ret.type_name && hex::StringView(proto.ret.type_name) == "bool" &&
        proto.ret.is_signed == hex::abi::TriBool::FALSE_VAL && !site.partial && !site.abi.partial &&
        site.abi.gp_ret_mask == 1u && !site.abi.fp_ret_mask) {
      const auto* sig = library_signature(site, name, site.arg_count, CType::bool_t());
      return sig && sig->ret_type.kind == CTYPE_BOOL ? sig->ret_type : CType::unknown();
    }
    if (ret.abi_class != AbiClass::POINTER &&
        (ret.abi_class != AbiClass::INTEGER || (ret.bits != 32u && ret.bits != 64u) ||
         proto.ret.is_signed != (site.abi.ret.is_signed ? hex::abi::TriBool::TRUE_VAL
                                                       : hex::abi::TriBool::FALSE_VAL))) return CType::unknown();
    const bool pointer = ret.abi_class == AbiClass::POINTER;
    const auto bits = static_cast<uint8_t>(ret.bits);
    const auto candidate = pointer ? CType::ptr_to(CType::void_t())
                                   : site.abi.ret.is_signed ? CType::i(bits) : CType::u(bits);
    const auto* sig = library_signature(site, name, site.arg_count, candidate);
    if (!sig || (pointer ? !sig->ret_type.ptr_depth : sig->ret_type.kind != candidate.kind))
      return CType::unknown();
    // REG-TAIL-POINTER (test_mixed_tail_returns): match an explicit
    // pointee against the library declaration. A void wrapper discards
    // malloc and strcpy alike, so retain their common pointer shape.
    // REG-MACHO-IMPORT-RETURN: the witness table remains const when
    // forwarded unchanged. A plain void* wrapper drops this qualifier.
    if (pointer && (sig->ret_type.is_const ||
                    (in.user_ctx && in.user_ctx->has_ret_type() && !user_declares_void_return(in.user_ctx))))
      return sig->ret_type;
    return candidate;
  }
  if (ret.is_void) return CType::void_t();
  if (ret.abi_class == AbiClass::POINTER && ret.bits == 64u) {
    return CType::ptr_to(CType::void_t());
  }
  if (ret.abi_class == AbiClass::FP && (ret.bits == 32u || ret.bits == 64u)) {
    return CType::f(static_cast<uint8_t>(ret.bits));
  }
  if ((ret.abi_class == AbiClass::INTEGER || ret.abi_class == AbiClass::WIDE_INTEGER) &&
      (ret.bits == 8u || ret.bits == 16u || ret.bits == 32u || ret.bits == 64u || ret.bits == 128u)) {
    const uint8_t bits = static_cast<uint8_t>(ret.bits);
    // REG-OBJC-BOOL-TAIL (test_objc_dispatch_display_native): the
    // B40@0:8@16@24@32 class send returns a Boolean in W0. Preserve
    // that declaration across the sibling branch. An unsigned-byte
    // result alone cannot establish the Boolean value domain.
    if (in.output_intent == IrV2OutputIntent::Display && in.user_ctx && in.user_ctx->has_ret_type() &&
        site.target && site.target != in.base_addr && site.has_arg_proto() && !site.partial &&
        ret.abi_class == AbiClass::INTEGER && bits == 8u && proto.ret.type_name &&
        hex::StringView(proto.ret.type_name) == "bool" && proto.ret.bits == 8u && proto.ret.bytes == 1u &&
        proto.ret.is_signed == hex::abi::TriBool::FALSE_VAL &&
        site.abi.ret.kind == hex::decomp::ir::CallReturnKind::GPR1 && !site.abi.ret.is_signed &&
        site.abi.ret.bits == 8u && site.abi.gp_ret_mask == 1u && !site.abi.fp_ret_mask)
      return CType::bool_t();
    return site.abi.ret.is_signed ? CType::i(bits) : CType::u(bits);
  }
  return CType::unknown();
}

static bool same_return_type(const CType& a, const CType& b) {
  return a.kind == b.kind && a.width_bits == b.width_bits && a.ptr_depth == b.ptr_depth &&
         a.is_const == b.is_const;
}

// REG-GP-RETURN-SIGN (tests/decompiler/arm64-signature-recovery.test.mjs):
// SDIV W0,W0,W1 has signed operands but formerly returned uint32_t;
// UDIV X0,X0,X1 formerly returned int64_t. Neither register width alone
// determines signedness. Use the actual reaching scalar operations, keeping
// the register-width ABI carrier unchanged. A sign extension proves a signed
// interpretation at the carrier width, not the original narrower C return
// declaration. Mixed evidence, arbitrary arithmetic and unknown paths retain
// the conservative existing type. No inference from names or constant tests.
static CType inferred_local_gp_return_type(const SsaFunction& fn, const IrTypeMap& types,
                                            uint8_t width) {
  if ((width != 32u && width != 64u) || fn.ret_abi_ambiguous ||
      fn.ret_gp_x1 != kNoVal || fn.hfa_count) return CType::unknown();
  constexpr uint32_t cap = 128u;
  uint32_t defs[cap]{};
  uint32_t count = 0u;
  auto append = [&](uint32_t id) -> bool {
    if (id >= fn.num_insts) return false;
    for (uint32_t i = 0u; i < count; ++i) if (defs[i] == id) return true;
    if (count == cap) return false;
    defs[count++] = id;
    return true;
  };
  for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
    if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
    if (!append(fn.terms[b].val)) return CType::unknown();
  }
  // Signedness evidence: 1 signed, 2 unsigned. A forwarded input is neutral
  // only if the same SSA value is independently an operand of a reaching div.
  uint8_t evidence = 0u;
  uint32_t neutral[cap]{};
  uint32_t neutral_count = 0u;
  uint32_t operands[cap * 2u]{};
  uint32_t operand_count = 0u;
  auto base = [&](uint32_t id) -> uint32_t {
    for (uint32_t i = 0u; i < cap && id < fn.num_insts; ++i) {
      const auto& v = fn.insts[id];
      if (v.op != OP_COPY) return id;
      if (v.reg_class != REG_CLASS_GP || v.width != width) break;
      id = v.src0;
    }
    return kNoVal;
  };
  // O0 stack spills can make identical incoming values appear as distinct
  // loads. Match only nonvolatile full-width loads of the same address in
  // the very same memory SSA state. Never infer an alias from a type, symbol,
  // offset alone, or a later store. These comparisons do not rewrite IR.
  auto same_address = [&](auto&& self, uint32_t a, uint32_t b, uint32_t depth) -> bool {
    if (a >= fn.num_insts || b >= fn.num_insts || depth == 0u) return false;
    if (a == b) return true;
    const auto& x = fn.insts[a];
    const auto& y = fn.insts[b];
    if (x.dead || y.dead || x.width != 64u || y.width != 64u) return false;
    if (x.op == OP_COPY) return self(self, x.src0, b, depth - 1u);
    if (y.op == OP_COPY) return self(self, a, y.src0, depth - 1u);
    if (x.op != y.op) return false;
    if (x.op == OP_CONST) return x.imm == y.imm;
    if (x.op != OP_ADD && x.op != OP_SUB) return false;
    return self(self, x.src0, y.src0, depth - 1u) &&
           self(self, x.src1, y.src1, depth - 1u);
  };
  auto plain_load = [&](const IrInst& v) -> bool {
    return v.op == OP_MEM_LOAD && v.width == width && v.mem_bytes == width / 8u &&
           v.mem_flags == IR_MEM_NONE && v.call_arg_flags == 0u && v.is_signed_hint == 0u &&
           v.mem_token < fn.num_insts;
  };
  auto same_value = [&](uint32_t a, uint32_t b) -> bool {
    a = base(a);
    b = base(b);
    if (a >= fn.num_insts || b >= fn.num_insts) return false;
    if (a == b) return true;
    const auto& x = fn.insts[a];
    const auto& y = fn.insts[b];
    return plain_load(x) && plain_load(y) && x.mem_token == y.mem_token &&
           same_address(same_address, x.src0, y.src0, 8u);
  };
  auto division = [&](uint32_t id) -> const IrInst* {
    id = base(id);
    if (id >= fn.num_insts) return nullptr;
    const auto& d = fn.insts[id];
    return d.width == width && (d.op == OP_SDIV || d.op == OP_UDIV) ? &d : nullptr;
  };
  // Remainder lowered as a - (a / b) * b has the same signedness evidence
  // as its division, including alternate raw-load SSA ids. Do not change
  // the arithmetic or recognize a different multiply/subtraction as modulo.
  auto remainder_division = [&](const IrInst& v) -> const IrInst* {
    if (v.op != OP_SUB || v.width != width) return nullptr;
    const uint32_t m = base(v.src1);
    if (m >= fn.num_insts) return nullptr;
    const auto& mul = fn.insts[m];
    if (mul.op != OP_MUL || mul.width != width) return nullptr;
    for (uint32_t which = 0u; which < 2u; ++which) {
      const auto* d = division(which == 0u ? mul.src0 : mul.src1);
      if (d && same_value(v.src0, d->src0) &&
          same_value(which == 0u ? mul.src1 : mul.src0, d->src1)) return d;
    }
    return nullptr;
  };
  for (uint32_t i = 0u; i < count; ++i) {
    const uint32_t id = defs[i];
    const auto& v = fn.insts[id];
    if (v.dead || v.reg_class != REG_CLASS_GP || v.block >= fn.num_blocks ||
        !fn.cfg.reachable_mask[v.block]) return CType::unknown();
    const auto inferred = types.type_of(id);
    if (inferred.ptr_depth || inferred.kind == TypeKind::PTR ||
        inferred.kind == TypeKind::STRUCT_OFFSET || inferred.kind == TypeKind::FUNC ||
        inferred.kind == TypeKind::FLOAT || inferred.kind == TypeKind::DOUBLE ||
        inferred.kind == TypeKind::VEC) return CType::unknown();
    if (v.op == OP_COPY) {
      if (v.width != width || !append(v.src0)) return CType::unknown();
      continue;
    }
    if (v.op == OP_PHI) {
      if (v.width != width || !v.phi_cnt || v.phi_off > fn.num_phi_args ||
          v.phi_cnt > fn.num_phi_args - v.phi_off) return CType::unknown();
      for (uint32_t j = 0u; j < v.phi_cnt; ++j) {
        if (!append(fn.phi_args[v.phi_off + j].val)) return CType::unknown();
      }
      continue;
    }
    if (v.op == OP_SELECT) {
      if (v.width != width || !append(v.src1) || !append(v.src2)) return CType::unknown();
      continue;
    }
    if (v.op == OP_CONST) {
      // Only a value representable in both signed and unsigned carriers
      // contributes no sign conflict.
      if (v.imm >= (uint64_t{1u} << (width - 1u))) return CType::unknown();
      continue;
    }
    if (v.op == OP_PARAM || plain_load(v)) {
      if (v.width != width && !(v.width == 64u && width == 32u)) return CType::unknown();
      neutral[neutral_count++] = id;
      continue;
    }
    if (v.width != width) return CType::unknown();
    uint8_t sign = 0u;
    const auto* d = division(id);
    if (!d) d = remainder_division(v);
    if (d) {
      sign = d->op == OP_SDIV ? 1u : 2u;
      operands[operand_count++] = base(d->src0);
      operands[operand_count++] = base(d->src1);
    } else if ((v.op == OP_SEXT || v.op == OP_ZEXT) && v.imm < width &&
               (v.imm == 8u || v.imm == 16u || v.imm == 32u)) {
      sign = v.op == OP_SEXT ? 1u : 2u;
    } else if (v.op == OP_MEM_LOAD && v.mem_flags == IR_MEM_SIGNED &&
               (v.mem_bytes == 1u || v.mem_bytes == 2u) && !v.call_arg_flags) {
      // REG-FUSED-NARROW-RETURN (test_ir_c_pointer_sext_native):
      // LDRSB W0,[X0]; RET of -1 has the same W result as LDRB followed
      // by SXTB. The extension is encoded in the load, not in a separate
      // SSA operation. Infer its signed carrier, never an 8/16-bit ABI.
      sign = 1u;
    } else {
      return CType::unknown();
    }
    if (evidence != 0u && sign != evidence) return CType::unknown();
    evidence = sign;
  }
  if (evidence == 0u) return CType::unknown();
  for (uint32_t i = 0u; i < neutral_count; ++i) {
    bool seen = false;
    for (uint32_t j = 0u; j < operand_count; ++j) seen |= same_value(operands[j], neutral[i]);
    if (!seen) return CType::unknown();
  }
  // Exact external type evidence takes precedence over an inferred sign;
  // do not select a candidate incompatible with any typed reaching value.
  for (uint32_t i = 0u; i < count; ++i) {
    const auto id = defs[i];
    const auto t = types.type_of(id);
    if (types.source_of(id) > TypeSource::INFERRED &&
        ((t.kind == TypeKind::INT_N && evidence != 1u) ||
         (t.kind == TypeKind::UINT_N && evidence != 2u))) return CType::unknown();
  }
  return evidence == 1u ? CType::i(width) : CType::u(width);
}

// PR #10186, test_verified_bl_returns: BL memcmp; LDP X29,X30,[SP],#16;
// RET forwards signed W0. The 64-bit SSA carrier does not imply int64_t.
// Require the exact call result on every reachable return, without other
// consumers or conversions (e.g. SXTW X0,W0 establishes a wider result).
static CType forwarded_library_gp_type(const IrV2Inputs& in, const SsaFunction& fn,
                                       const SsaCallAbiTable& table, uint32_t returns,
                                       const char* const* names, const uint32_t* lens) {
  if (!returns || returns > table.count || fn.ret_abi_ambiguous ||
      fn.ret_gp_x1 != kNoVal || fn.hfa_count) return CType::unknown();
  CType common = CType::unknown();
  for (uint32_t i = 0u; i < table.count; ++i) {
    const auto& site = table.sites[i];
    const auto id = site.call_inst_id;
    const auto& call = fn.insts[id];
    const auto b = call.block;
    if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET || fn.terms[b].val != id) continue;
    const auto& ret = site.abi.ret;
    if (call.dead || call.op != OP_CALL || call.use_count != 1u ||
        !site.library_proto || !site.has_arg_proto() || site.partial || site.abi.partial ||
        ret.kind != hex::decomp::ir::CallReturnKind::GPR1 || ret.is_aggregate || ret.partial ||
        ret.reg_count != 1u || ret.regs[0].bank != hex::abi::RegBank::GP || ret.regs[0].index != 0u ||
        site.ret_value_count != 1u || site.ret_value_ids[0] != id) return CType::unknown();

    // Check the decoded epilogue too: an optimizer can discard an apparently
    // redundant MOV W0,W0 that writes the upper half of X0.
    uint32_t end = fn.blk_end[b];
    const uint32_t start = fn.blk_start[b];
    if (end <= start || fn.dec[end - 1u].kind != DEC_RET || fn.dec[end - 1u].rn != 30u)
      return CType::unknown();
    for (--end; end > start; --end) {
      const auto& d = fn.dec[end - 1u];
      if (d.kind == DEC_BL) break;
      if (d.kind == DEC_NOP || d.kind == DEC_SP_ADD_IMM || d.kind == DEC_SP_FROM_FP) continue;
      if (d.rn == 31u && d.rd != 0u &&
          (d.kind == DEC_MEM_LOAD || (d.kind == DEC_LDP && d.rm != 0u))) continue;
      return CType::unknown();
    }
    if (end == start || fn.dec[end - 1u].pc != call.pc ||
        fn.dec[end - 1u].target_addr != site.target) return CType::unknown();

    const CType type = forwarded_call_return_type(in, site, {names[i], lens[i]}, true);
    if (!type.is_known() || (common.is_known() && !same_return_type(common, type))) return CType::unknown();
    common = type;
    --returns;
  }
  return returns == 0u ? common : CType::unknown();
}

// REG-ELF-LIBC-SIGNATURES (arm64-signature-recovery.test.mjs).
// B strdup and STP/MOV/BL/LDP/RET forward the same const char* in X0.
// Check both machine instructions and argument identities. MOV W0,W0,
// pointer tagging or a second use of any argument preclude this proof.
static const CFuncSig* forwarded_string_signature(const IrV2Inputs& in, const SsaFunction& fn,
                                                   const SsaCallSite& site, hex::StringView name,
                                                   const IrTypeMap& types, CType result) {
  // test_verified_macho_imports supplies _strchr even to a default
  // AAPCS64 session. Do not reinterpret Mach-O aliases as ELF wrappers.
  if (name.empty() || name[0] == '_' ||
      in.abi_variant != hex::abi::Arm64AbiVariant::AAPCS64 || in.swift_abi ||
      !site.library_proto || site.is_variadic || site.partial || site.abi.partial ||
      !result.equals(CType::ptr_to(CType::void_t())) ||
      (in.user_ctx && (in.user_ctx->var_type_count || in.user_ctx->var_struct_count ||
                       in.user_ctx->has_cxx_this_class()))) return nullptr;
  const auto& call = fn.insts[site.call_inst_id];
  if (call.imm != site.target || !site.target || site.target == in.base_addr) return nullptr;
  const auto n = in.word_count;
  if (call.op == OP_TAILCALL && !call.subop) {
    if (n != 1u) return nullptr;
  } else if (call.op == OP_CALL) {
    if ((n != 4u && n != 5u) || in.words[0] != 0xa9bf7bfdu ||
        (n == 5u && in.words[1] != 0x910003fdu) ||
        in.words[n - 2u] != 0xa8c17bfdu || in.words[n - 1u] != 0xd65f03c0u) return nullptr;
  } else return nullptr;
  const auto* sig = library_signature(site, name, site.arg_count, result);
  if (!sig || !sig->ret_type.equals(CType::custom("char", 8u, 1u)) ||
      !sig->param_count || sig->param_count > 8u) return nullptr;
  for (uint32_t i = 0u; i < sig->param_count; ++i) {
    const auto id = site.arg_value_ids[i];
    const auto& a = site.abi.args[i];
    if (id >= fn.num_insts || types.source_of(id) >= TypeSource::TIL ||
        a.reg_count != 1u || a.regs[0].bank != hex::abi::RegBank::GP || a.regs[0].index != i)
      return nullptr;
    const auto& param = fn.insts[id];
    if (param.op != OP_PARAM || param.reg_class != REG_CLASS_GP || param.imm != i ||
        param.width != 64u) return nullptr;
  }
  return sig;
}

// A width-compatible declaration is not a library contract. Recheck the
// resolver and the full signature, including a void(void*) release.
static bool verified_library_call(const IrV2Inputs& in, const SsaCallSite& site, hex::StringView name) {
  if (name == "free" || name == "__stack_chk_fail") {
    // REG-SPILL-LIFETIME: a void binding alone does not establish
    // free(void*). Recheck the declaration against the resolver.
    hex::abi::CallPrototype proto{};
    if (!in.protos || !in.protos->resolve ||
        !in.protos->resolve(in.protos->user, site.target, site.call_inst_id, &proto) ||
        !proto.library_proto || proto.name_only || proto.caller_inferred || proto.callee_inferred ||
        !proto.has_args || proto.variadic || !proto.has_return || !proto.ret.is_void ||
        proto.ret.bits || proto.ret.bytes || proto.swift_throws || proto.swift_async) return false;
    // REG-ALLOCATOR-STACK-FAIL (test_nullable_allocator_returns).
    // The ELF guard in he-148-O2 has no arguments. The caller also
    // requires the BL to terminate a non-returning block.
    if (name == "__stack_chk_fail") return !proto.arg_count && !site.arg_count;
    return proto.args && proto.arg_count == 1u &&
        proto.args[0].is_pointer == hex::abi::TriBool::TRUE_VAL && proto.args[0].bits == 64u &&
        library_signature(site, name, site.arg_count, CType::void_t());
  }
  const CType result = forwarded_call_return_type(in, site, name, true);
  return result.is_known() && library_signature(site, name, site.arg_count, result);
}

// REG-NULLABLE-ALLOCATOR. A width-compatible BL is not sufficient:
// strlen and an inferred malloc name also leave 64 bits in X0.
static bool returns_nullable_allocation(const IrV2Inputs& in, const SsaFunction& fn,
                                        const SsaCallAbiTable& table, const IrTypeMap& types,
                                        const char* const* names, const uint32_t* lens,
                                        SsaReturnedStorage& storage, CType& result_type, hex::Arena& scratch) {
  if (!table.count || !names || !lens || in.swift_abi ||
      in.abi_variant != hex::abi::Arm64AbiVariant::AAPCS64 ||
      (in.user_ctx && (in.user_ctx->var_type_count || in.user_ctx->var_struct_count ||
                       in.user_ctx->has_cxx_this_class()))) return false;
  detail::SpillElement element;
  const auto verified = [&](const SsaCallSite& site, hex::StringView name) {
    return verified_library_call(in, site, name);
  };
  bool saw_null = false;
  auto id = detail::allocation_return_root(fn, types, in.words, table, saw_null);
  if (id == kNoVal) return false;
  const auto& root = fn.insts[id];
  if (root.op == OP_MEM_LOAD) {
    id = detail::spilled_allocation_id(fn, types, in.words, table, root, names, lens, verified,
                                        &element, nullptr, &scratch);
  } else {
    // REG-NULLABLE-RELEASE (test_nullable_allocator_returns). A separate
    // RET of zero cannot justify returning X19 after free(X19).
    if (!detail::fresh_register_return(fn, in.words, table, names, lens, verified, id, saw_null))
      return false;
  }
  if (id == kNoVal) return false;
  for (uint32_t i = 0; i < table.count; ++i) {
    const auto& site = table.sites[i];
    if (site.call_inst_id != id) continue;
    const hex::StringView name{names[i], lens[i]};
    if (name != "malloc" && name != "calloc" && name != "aligned_alloc" && name != "realloc")
      return false;
    if (!site.target || site.target == in.base_addr || site.target != fn.insts[id].imm ||
        !site.library_proto || !site.has_arg_proto() || site.is_variadic || site.partial ||
        site.abi.partial || site.abi.ret.partial || site.abi.ret.kind != hex::decomp::ir::CallReturnKind::GPR1 ||
        site.abi.gp_ret_mask != 1u || site.abi.fp_ret_mask ||
        site.ret_value_count != 1u || site.ret_value_ids[0] != id) return false;
    const auto pointer = CType::ptr_to(CType::void_t());
    if (!forwarded_call_return_type(in, site, name, true).equals(pointer)) return false;
    result_type = pointer;
    // REG-SPILL-RESIZE. Use the declared element type for both the
    // wrapper and its store, avoiding a conflicting integer lvalue.
    if (element.store != kNoVal && element.producer_site < table.count) {
      const auto j = element.producer_site;
      const auto& producer = table.sites[j];
      const auto* sig = library_signature(producer, {names[j], lens[j]}, producer.arg_count, pointer);
      if (sig && sig->ret_type.ptr_depth == 1u) {
        result_type = CType::ptr_to(sig->ret_type);
        storage.stores[0] = element.store;
        storage.element_count = 1u;
      }
    }
    return true;
  }
  return false;
}

// REG-RETURN-POINTER-JOIN. Preserve the inner qualifier and pointer depth
// from the declaration, not the ABI's generic pointer-sized carrier.
static CType returned_storage_type(const IrV2Inputs& in, const SsaFunction& fn,
                                   const SsaCallAbiTable& table, const IrTypeMap& types,
                                   const char* const* names, const uint32_t* lens,
                                   SsaReturnedStorage& storage) {
  if (in.abi_variant != hex::abi::Arm64AbiVariant::AAPCS64 || in.swift_abi ||
      fn.ret_abi_ambiguous || fn.ret_gp_x1 != kNoVal || fn.hfa_count || fn.ret_width != 64u ||
      !table.count || table.count > 32u || !names || !lens ||
      (in.user_ctx && (in.user_ctx->var_type_count || in.user_ctx->var_struct_count ||
                       in.user_ctx->has_cxx_this_class()))) return CType::unknown();
  if (!collect_returned_storage(fn, types, in.words, storage)) return CType::unknown();

  // Unknown argument lists can hide an alias, even for calls whose result
  // is discarded. Only accept fully bound, nonvariadic library calls.
  for (uint32_t i = 0; i < table.count; ++i) {
    const auto& site = table.sites[i];
    if (!site.library_proto || !site.has_arg_proto() || site.is_variadic || site.partial ||
        site.abi.partial || site.proto_inferred || site.callee_inferred) return CType::unknown();
  }
  CType element = CType::unknown();
  bool fresh = false;
  for (uint32_t j = 0; j < storage.origin_count + storage.element_count; ++j) {
    const bool origin = j < storage.origin_count;
    const auto id = origin ? storage.origins[j]
                           : fn.insts[storage.stores[j - storage.origin_count]].src1;
    uint32_t i = 0;
    while (i < table.count && table.sites[i].call_inst_id != id) ++i;
    if (i == table.count) return CType::unknown();
    const auto& site = table.sites[i];
    const auto& call = fn.insts[id];
    const auto index = (call.pc - fn.base_addr) / 4u;
    if (!site.target || site.target == in.base_addr || site.target != call.imm ||
        index >= fn.word_count || fn.dec[index].kind != DEC_BL || fn.dec[index].target_addr != site.target ||
        site.abi.ret.partial || site.abi.ret.kind != hex::decomp::ir::CallReturnKind::GPR1 ||
        site.abi.gp_ret_mask != 1u || site.abi.fp_ret_mask ||
        site.ret_value_count != 1u || site.ret_value_ids[0] != id) return CType::unknown();
    const hex::StringView name{names[i], lens[i]};
    if (name.empty() || name[0] == '_') return CType::unknown();
    const auto result = forwarded_call_return_type(in, site, name, true);
    if (result.ptr_depth != 1u) return CType::unknown();
    const auto* sig = library_signature(site, name, site.arg_count, result);
    if (!sig || sig->ret_type.ptr_depth != 1u) return CType::unknown();
    if (origin) {
      if (!sig->ret_type.equals(CType::ptr_to(CType::void_t()))) return CType::unknown();
      if (storage.resize[j]) {
        if (name != "realloc" || site.arg_count != 2u || !call.call_arg_cnt ||
            site.arg_value_ids[0] != fn.call_args[call.call_arg_off]) return CType::unknown();
      } else {
        // REG-RETURN-POINTER-JOIN (test_joined_library_pointers). A store
        // on one branch cannot type a second allocation on another branch
        // or a fresh object on the next iteration. Require a single fresh
        // origin in the non-reentrant entry block. It dominates all of
        // the accepted PHIs, indexed stores and resizing calls.
        if (fresh || call.block != 0u || !fn.pred_off || fn.pred_off[0] != fn.pred_off[1] ||
            (name != "malloc" && name != "calloc" && name != "aligned_alloc")) return CType::unknown();
        fresh = true;
      }
    } else {
      if (sig->ret_type.kind == CTYPE_VOID || (element.is_known() && !element.equals(sig->ret_type)))
        return CType::unknown();
      element = sig->ret_type;
    }
  }
  return fresh && element.is_known() ? CType::ptr_to(element) : CType::unknown();
}

// REG-ALLOCATOR-EXITS (test_mixed_tail_returns). A BL malloc, stores
// through X0 and a later RET can coexist with B malloc on the empty path.
// Unlike a scalar W0 result, the verified pointer fills X0. Require the
// same SSA call at every local return and check its physical register too:
// even MOV W0,W0 after the call would discard the high half of the pointer.
static CType preserved_library_pointer(const IrV2Inputs& in, const SsaFunction& fn,
                                        const SsaCallAbiTable& table, bool live_allocation,
                                        const char* const* names, const uint32_t* lens) {
  if (fn.num_blocks > 64u || fn.ret_abi_ambiguous || fn.ret_gp_x1 != kNoVal ||
      fn.hfa_count || !fn.pred_off || !fn.pred_src) return CType::unknown();
  uint32_t id = kNoVal;
  uint64_t pending = 0u;
  for (uint32_t b = 0; b < fn.num_blocks; ++b) {
    if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
    const auto v = fn.terms[b].val;
    if (v >= fn.num_insts || (id != kNoVal && id != v)) return CType::unknown();
    id = v;
    pending |= 1ULL << b;
  }
  if (id == kNoVal) return CType::unknown();
  const auto& call = fn.insts[id];
  if (call.dead || call.op != OP_CALL || call.width != 64u ||
      call.reg_class != REG_CLASS_GP || !call.imm) return CType::unknown();
  uint32_t i = 0u;
  while (i < table.count && table.sites[i].call_inst_id != id) ++i;
  if (i == table.count) return CType::unknown();
  const auto& site = table.sites[i];
  if (site.target != call.imm || !site.library_proto || !site.has_arg_proto() ||
      site.is_variadic || site.partial || site.abi.partial || site.abi.ret.partial ||
      site.abi.ret.kind != hex::decomp::ir::CallReturnKind::GPR1 ||
      site.abi.gp_ret_mask != 1u || site.abi.fp_ret_mask || site.ret_value_count != 1u ||
      site.ret_value_ids[0] != id) return CType::unknown();
  const CType type = forwarded_call_return_type(in, site, {names[i], lens[i]}, true);
  if (!type.equals(CType::ptr_to(CType::void_t()))) return CType::unknown();

  // REG-SAVED-ALLOCATOR-EXIT (test_saved_allocator_exit). In he-162-O2
  // X20 keeps malloc's X0 across sprintf, then MOV X0,X20 feeds RET.
  // PointerFlow proves the object is live on every local exit (free
  // would invalidate it). Independently trace full-width copies to this
  // exact BL, since MOV W20,W0 would truncate the address. The caller
  // still checks the return type of every sibling branch.
  if (live_allocation && detail::nullable_register_flow(fn, in.words, call, false)) return type;

  // Reverse reachability stops at the verified BL. Each block is scanned
  // once even when an initialization loop has a back edge or several exits.
  uint64_t visited = 0u;
  bool found = false;
  while (pending) {
    const uint32_t b = static_cast<uint32_t>(__builtin_ctzll(pending));
    pending &= pending - 1u;
    visited |= 1ULL << b;
    const auto start = fn.blk_start[b], end = fn.blk_end[b];
    if (start >= end || end > fn.word_count) return CType::unknown();
    if (fn.terms[b].op == TERM_RET &&
        (fn.dec[end - 1u].kind != DEC_RET || fn.dec[end - 1u].rn != 30u)) return CType::unknown();
    for (uint32_t k = end; k > start; --k) {
      const auto& d = fn.dec[k - 1u];
      if (b == call.block && d.pc == call.pc && d.kind == DEC_BL && d.target_addr == site.target) {
        found = true;
        break;
      }
      if (dec_insn_may_write_gp_reg(d, 0u)) return CType::unknown();
    }
    if (b == call.block) continue;
    if (b == 0u) return CType::unknown();
    for (uint32_t p = fn.pred_off[b]; p < fn.pred_off[b + 1u]; ++p) {
      const auto pred = static_cast<uint32_t>(fn.pred_src[p]);
      if (pred >= fn.num_blocks) return CType::unknown();
      if (fn.cfg.reachable_mask[pred]) pending |= (1ULL << pred) & ~visited;
    }
  }
  return found ? type : CType::unknown();
}

static uint16_t arm64_long_double_bits(hex::abi::Arm64AbiVariant abi) {
  switch (abi) {
    case hex::abi::Arm64AbiVariant::AAPCS64: return 128u;
    case hex::abi::Arm64AbiVariant::DARWIN_ARM64:
    case hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64: return 64u;
  }
  // Unknown ABI: do not infer a long-double width without a known layout.
  return 0u;
}

// Width of a well-known Apple floating typedef, or 0. These names keep the
// user's spelling in the output but are not part of the generic C type
// parser, whose other callers must keep treating them as opaque.
static uint32_t known_fp_alias_bits(const char* s, uint32_t n) {
  auto is_ws = [](char c) -> bool {
    return c == ' ' || c == '\t' || c == '\n' || c == '\r';
  };
  auto trim = [&]() {
    while (n > 0u && is_ws(s[0])) { ++s; --n; }
    while (n > 0u && is_ws(s[n - 1u])) --n;
  };
  auto eq_span = [](const char* p, uint32_t len, const char* lit) -> bool {
    uint32_t i = 0u;
    for (; i < len && lit[i] != '\0'; ++i) {
      if (p[i] != lit[i]) return false;
    }
    return i == len && lit[i] == '\0';
  };
  auto is_qual = [&](const char* p, uint32_t len) -> bool {
    return eq_span(p, len, "const") || eq_span(p, len, "volatile") ||
           eq_span(p, len, "restrict") || eq_span(p, len, "__restrict") ||
           eq_span(p, len, "__restrict__");
  };
  trim();
  for (;;) {
    bool stripped = false;
    uint32_t w = 0u;
    while (w < n && !is_ws(s[w])) ++w;
    if (w < n && is_qual(s, w)) {
      s += w;
      n -= w;
      trim();
      stripped = true;
    }
    uint32_t end_w = n;
    while (end_w > 0u && !is_ws(s[end_w - 1u])) --end_w;
    if (end_w > 0u && is_qual(s + end_w, n - end_w)) {
      n = end_w;
      trim();
      stripped = true;
    }
    if (!stripped) break;
  }
  auto eq = [&](const char* lit) -> bool { return eq_span(s, n, lit); };
  // CGFloat is double on every 64-bit Apple target.
  if (eq("CGFloat") || eq("NSTimeInterval") || eq("CFTimeInterval") ||
      eq("CFAbsoluteTime") || eq("Float64")) {
    return 64u;
  }
  if (eq("Float32")) return 32u;
  // <math.h> evaluation types. AArch64 has FLT_EVAL_METHOD 0 under AAPCS64
  // and Darwin, so float_t is float and double_t is double (PR #10016 review
  // thread 4835574442: `double_t` with `fadd d0, d0, d1; ret` was rejected;
  // regression test_ir_decompile_native test_declared_fp_return_spellings).
  if (eq("float_t")) return 32u;
  if (eq("double_t")) return 64u;
  return 0u;
}

static SsaBuildOptions::ExplicitRetBank user_explicit_ret_bank(
    const hex::decompiler::UserDecompileContext* ctx, hex::abi::Arm64AbiVariant abi) {
  if (user_declares_void_return(ctx)) return SsaBuildOptions::ExplicitRetBank::VOID;
  if (!ctx || !ctx->has_ret_type()) return SsaBuildOptions::ExplicitRetBank::NONE;
  const IrType declared = parse_c_type(ctx->ret_type, ctx->ret_type_len, arm64_long_double_bits(abi));
  if (declared.ptr_depth != 0u || declared.kind == TypeKind::PTR) {
    return SsaBuildOptions::ExplicitRetBank::GP;
  }
  if ((declared.kind == TypeKind::FLOAT || declared.kind == TypeKind::DOUBLE) &&
      (declared.bit_width == 32u || declared.bit_width == 64u)) {
    return SsaBuildOptions::ExplicitRetBank::FP;
  }
  if (declared.is_unknown() && known_fp_alias_bits(ctx->ret_type, ctx->ret_type_len) != 0u) {
    return SsaBuildOptions::ExplicitRetBank::FP;
  }
  if ((declared.kind == TypeKind::INT_N || declared.kind == TypeKind::UINT_N) &&
      declared.bit_width > 0u && declared.bit_width <= 64u) {
    return SsaBuildOptions::ExplicitRetBank::GP;
  }
  return SsaBuildOptions::ExplicitRetBank::NONE;
}

// The 128-bit result type that this decompiler prints itself.
static bool user_declares_vec128_return(const hex::decompiler::UserDecompileContext* ctx) {
  static constexpr char kVec128[] = "hex_vec128_t";
  if (!ctx || !ctx->has_ret_type() || ctx->ret_type_len != sizeof(kVec128) - 1u) return false;
  for (uint32_t i = 0u; i < sizeof(kVec128) - 1u; ++i)
    if (ctx->ret_type[i] != kVec128[i]) return false;
  return true;
}

static bool explicit_tail_return_matches(
    const hex::decompiler::UserDecompileContext* ctx, const CType& callee,
    hex::abi::Arm64AbiVariant abi) {
  // A declared void wrapper can discard a result; a non-void wrapper cannot
  // gain a C conversion that the machine's sibling branch does not execute.
  if (user_declares_void_return(ctx)) return true;
  if (!ctx || !ctx->has_ret_type() || callee.ptr_depth != 0u) return false;
  const IrType declared = parse_c_type(ctx->ret_type, ctx->ret_type_len, arm64_long_double_bits(abi));
  if (declared.is_unknown()) {
    const uint32_t alias_bits = known_fp_alias_bits(ctx->ret_type, ctx->ret_type_len);
    return alias_bits != 0u && callee.kind == CTYPE_FLOAT &&
           alias_bits == callee.width_bits;
  }
  if (declared.bit_width != callee.width_bits) return false;
  // REG-OBJC-BOOL-TAIL: parse_c_type represents bool and uint8_t as
  // UINT_N(8). Require a Boolean spelling on the wrapper independently.
  if (callee.kind == CTYPE_BOOL) {
    const hex::StringView wrapper(ctx->ret_type, ctx->ret_type_len);
    return wrapper == "bool" || wrapper == "_Bool";
  }
  switch (declared.kind) {
    case TypeKind::INT_N: return callee.kind == CTYPE_INT;
    // G9: an 8-bit unsigned ABI shape alone does not distinguish _Bool,
    // whose conversion could normalize a nonzero value, from uint8_t.
    case TypeKind::UINT_N: return callee.kind == CTYPE_UINT && declared.bit_width != 8u;
    case TypeKind::FLOAT:
    case TypeKind::DOUBLE: return callee.kind == CTYPE_FLOAT;
    default: return false;
  }
}

// Width of an int8_t..uint16_t wrapper, else 0. The caller reads only those low
// bits of W0, so a wider integer result is not a conflict for them. An FP one is,
// and so is a narrower one: AAPCS64 leaves the bits above it unspecified, while
// a C return would extend them.
static uint32_t narrow_int_wrapper_width(const IrV2Inputs& in) {
  if (!in.user_ctx || !in.user_ctx->has_ret_type()) return 0u;
  const IrType type = parse_c_type(in.user_ctx->ret_type, in.user_ctx->ret_type_len,
                                   arm64_long_double_bits(in.abi_variant));
  const bool narrow = !type.is_unknown() && type.ptr_depth == 0u &&
      (type.bit_width == 8u || type.bit_width == 16u) &&
      (type.kind == TypeKind::INT_N || type.kind == TypeKind::UINT_N);
  return narrow ? type.bit_width : 0u;
}

static bool known_scalar_wrapper_return(const IrV2Inputs& in) {
  if (!in.user_ctx || !in.user_ctx->has_ret_type()) return false;
  if (user_declares_void_return(in.user_ctx)) return true;
  const auto* name = in.user_ctx->ret_type;
  const auto len = in.user_ctx->ret_type_len;
  const IrType type = parse_c_type(name, len, arm64_long_double_bits(in.abi_variant));
  if (type.is_unknown()) return known_fp_alias_bits(name, len) != 0u;
  return type.ptr_depth == 0u && (type.bit_width == 32u || type.bit_width == 64u) &&
      (type.kind == TypeKind::INT_N || type.kind == TypeKind::UINT_N ||
       type.kind == TypeKind::FLOAT || type.kind == TypeKind::DOUBLE);
}

// A direct sibling branch has no local SSA result. Preserve a declared scalar
// return only with both callee and wrapper declarations; otherwise a void
// wrapper could legitimately discard the callee result.
static CType explicit_return_only_tail(const IrV2Inputs& in, SsaCallSite& site) {
  if (!in.user_ctx || !in.user_ctx->has_ret_type() || !in.protos || !in.protos->resolve ||
      site.has_proto || site.target == 0ULL || site.target == in.base_addr)
    return CType::unknown();
  constexpr uint8_t kCallerInferred = 2u;
  const auto* context_proto = in.user_ctx->lookup_call_proto(site.target);
  if (context_proto && (context_proto->proto_flags & kCallerInferred)) return CType::unknown();
  hex::abi::CallPrototype proto{};
  if (!in.protos->resolve(in.protos->user, site.target, site.call_inst_id, &proto) ||
      !proto.has_return || proto.has_args || proto.name_only || proto.library_proto ||
      proto.caller_inferred || proto.callee_inferred)
    return CType::unknown();

  const char* type_name = proto.ret.type_name;
  const uint32_t type_len = cstr_len_bounded(type_name, kIrSymbolCap);
  const IrType declared = parse_c_type(type_name, type_len, arm64_long_double_bits(in.abi_variant));
  const bool scalar_fp = declared.ptr_depth == 0u &&
      (declared.kind == TypeKind::FLOAT || declared.kind == TypeKind::DOUBLE);
  const uint32_t fp_bits = scalar_fp ? declared.bit_width :
      (declared.is_unknown() && type_name ? known_fp_alias_bits(type_name, type_len) : 0u);
  using Sign = hex::abi::TriBool;
  if (fp_bits) {
    // An ABI class hint does not prove the spelling or scalar width.
    // Check all supplied evidence before filling in absent width fields.
    const char* hint_text = proto.ret.abi_class_hint;
    const hex::StringView hint = hint_text ? hex::StringView(hint_text) : hex::StringView{};
    const bool fp_hint = hint.empty() || hint == hex::StringView("fp") || hint == hex::StringView("FP") ||
        hint == hex::StringView("float") || hint == hex::StringView("double") || hint == hex::StringView("floating");
    if ((fp_bits != 32u && fp_bits != 64u) || !fp_hint || proto.ret.is_void ||
        proto.ret.is_pointer == Sign::TRUE_VAL || proto.ret.is_pointer == Sign::INVALID ||
        (proto.ret.bits != 0u && proto.ret.bits != fp_bits) ||
        (proto.ret.bytes != 0u && proto.ret.bytes != fp_bits / 8u))
      return CType::unknown();
    proto.ret.type_name = fp_bits == 32u ? "float" : "double";
    proto.ret.bits = fp_bits;
    proto.ret.bytes = fp_bits / 8u;
  }
  hex::decomp::ir::IrCallSiteMaterialization mat{};
  hex::decomp::ir::materialize_call_abi(in.abi_variant, site.target, proto, mat);
  const auto& ret = mat.ret;
  if (ret.partial || ret.swift_throws || ret.is_aggregate || mat.uses_x8_sret)
    return CType::unknown();
  using Kind = hex::decomp::ir::CallReturnKind;
  using Bank = hex::abi::RegBank;
  CType type = CType::unknown();
  if (ret.kind == Kind::VOID && proto.ret.is_void &&
      (!type_len || hex::StringView(type_name, type_len) == hex::StringView("void")) &&
      !proto.ret.bits && !proto.ret.bytes)
    type = CType::void_t();
  if (ret.reg_count == 1u && ret.regs[0].index == 0u &&
      (ret.bits == 32u || ret.bits == 64u)) {
    const auto bits = static_cast<uint8_t>(ret.bits);
    if (ret.kind == Kind::FP_SCALAR && ret.regs[0].bank == Bank::FP && fp_bits == bits)
      type = CType::f(bits);
    if (ret.kind == Kind::GPR1 && ret.regs[0].bank == Bank::GP &&
        proto.ret.is_pointer != Sign::TRUE_VAL && type_name &&
        declared.ptr_depth == 0u && declared.bit_width == bits &&
        ((declared.kind == TypeKind::INT_N && ret.is_signed) ||
         (declared.kind == TypeKind::UINT_N && !ret.is_signed)))
      type = ret.is_signed ? CType::i(bits) : CType::u(bits);
  }
  if (type.is_known() && (type.kind != CTYPE_VOID || user_declares_void_return(in.user_ctx))) {
    site.abi.ret = ret;
    site.ret_declared = true;
  }
  return type;
}

static bool user_ctx_has_overrides(const hex::decompiler::UserDecompileContext* ctx) {
  if (!ctx) return false;
  return ctx->has_func_name() || ctx->has_ret_type() || ctx->has_cxx_this_class() ||
         ctx->name_count > 0u || ctx->var_rename_count > 0u || ctx->var_type_count > 0u ||
         ctx->struct_field_count > 0u || ctx->var_struct_count > 0u || ctx->comment_count > 0u ||
         ctx->objc_c_syntax || ctx->beginner_mode;
}

struct CastCountVisitedSet {
  uintptr_t* slots = nullptr;
  uint32_t mask = 0u;
  uint32_t count = 0u;
  uintptr_t fallback[512]{};
  void init(hex::Arena* arena) {
    slots = nullptr;
    mask = 0u;
    count = 0u;
    if (arena) {
      for (uint32_t cap = 262144u; cap >= 1024u; cap >>= 1u) {
        uintptr_t* mem = hex::arena_alloc_zeroed<uintptr_t>(*arena, cap);
        if (mem) {
          slots = mem;
          mask = cap - 1u;
          return;
        }
      }
    }
    for (uint32_t i = 0u; i < 512u; ++i) fallback[i] = 0u;
    slots = fallback;
    mask = 511u;
  }
  bool insert(const void* ptr) {
    if (!ptr || !slots) return true;
    const uintptr_t key = reinterpret_cast<uintptr_t>(ptr);
    uint32_t idx = static_cast<uint32_t>((key * 0x9E3779B97F4A7C15ULL) >> 32u) & mask;
    for (uint32_t probe = 0u; probe <= mask; ++probe) {
      const uintptr_t cur = slots[idx];
      if (cur == 0u) {
        if (count * 4u >= (mask + 1u) * 3u) return true;
        slots[idx] = key;
        ++count;
        return true;
      }
      if (cur == key) return false;
      idx = (idx + 1u) & mask;
    }
    return true;
  }
};

static uint32_t count_casts_expr(const CExpr* e, uint32_t depth, CastCountVisitedSet& vis) {
  if (!e || depth >= kMaxAstWalkDepth) return 0u;
  if (depth + 1u < kMaxAstWalkDepth && !vis.insert(e)) return 0u;
  uint32_t total = (e->kind == CEXPR_CAST) ? 1u : 0u;
  total += count_casts_expr(e->lhs, depth + 1u, vis);
  total += count_casts_expr(e->rhs, depth + 1u, vis);
  total += count_casts_expr(e->third, depth + 1u, vis);
  if (e->args) {
    for (uint32_t i = 0u; i < e->arg_count; ++i) {
      total += count_casts_expr(e->args[i], depth + 1u, vis);
    }
  }
  return total;
}

static uint32_t count_casts_stmt(const CStmt* s, uint32_t depth, CastCountVisitedSet& vis) {
  if (!s || depth >= kMaxAstWalkDepth) return 0u;
  if (depth + 1u < kMaxAstWalkDepth && !vis.insert(s)) return 0u;
  uint32_t total = 0u;
  total += count_casts_expr(s->cond, 0u, vis);
  total += count_casts_expr(s->expr, 0u, vis);
  total += count_casts_expr(s->rhs, 0u, vis);
  total += count_casts_stmt(s->body, depth + 1u, vis);
  total += count_casts_stmt(s->else_body, depth + 1u, vis);
  if (s->stmts) {
    for (uint32_t i = 0u; i < s->stmt_count; ++i) {
      total += count_casts_stmt(s->stmts[i], depth + 1u, vis);
    }
  }
  if (s->cases) {
    for (uint32_t i = 0u; i < s->case_count; ++i) {
      total += count_casts_stmt(s->cases[i].body, depth + 1u, vis);
    }
  }
  return total;
}

static uint32_t count_casts_func(const CFuncAst& fn, hex::Arena& scratch_arena) {
  hex::ArenaScope vis_scope(scratch_arena);
  CastCountVisitedSet vis;
  vis.init(&scratch_arena);
  uint32_t total = 0u;
  if (fn.params) {
    for (uint32_t i = 0u; i < fn.param_count; ++i) {
      total += count_casts_expr(fn.params[i].init, 0u, vis);
    }
  }
  if (fn.locals) {
    for (uint32_t i = 0u; i < fn.local_count; ++i) {
      total += count_casts_expr(fn.locals[i].init, 0u, vis);
    }
  }
  total += count_casts_stmt(fn.body, 0u, vis);
  return total;
}

static const char* find_til_addr_sym(const TilSymbolTable* til, uint64_t addr, uint32_t* out_len) {
  if (!til || !til->addr_syms || til->addr_sym_count == 0u) return nullptr;
  for (uint32_t i = 0u; i < til->addr_sym_count; ++i) {
    const TilAddrSymbol& sym = til->addr_syms[i];
    if (sym.addr == addr && sym.name) {
      const uint32_t len = (sym.name_len > 0u) ? sym.name_len : cstr_len_bounded(sym.name, kIrCallSymbolCap);
      if (len > 0u) {
        if (out_len) *out_len = len;
        return sym.name;
      }
    }
  }
  return nullptr;
}

}  // namespace


static bool consume_stage_budget(hex::decompiler::WorkBudget* budget,
                                 uint32_t cost,
                                 IrV2Result* out) {
  if (!budget) return true;
  if (!budget->consume(cost)) {
    out->status = HEX_ERR_RESOURCE_LIMIT;
    out->failed_stage = IRV2_BUDGET;
    return false;
  }
  return true;
}

static uint32_t budget_remaining_steps(const hex::decompiler::WorkBudget* budget) {
  if (!budget || budget->max_steps == 0u) return 0u;
  return (budget->steps_used < budget->max_steps) ? (budget->max_steps - budget->steps_used) : 0u;
}

HexStatus decompile_arm64_ir_v2(hex::Arena& out_arena,
                                hex::Arena& scratch_arena,
                                const IrV2Inputs& in,
                                IrV2Result* out) {
  if (!out) return HEX_ERR_INVALID_ARG;
  *out = IrV2Result{};

  if (in.words == nullptr || in.word_count == 0u) {
    out->status = HEX_ERR_INVALID_ARG;
    out->failed_stage = IRV2_DECODE;
    return HEX_ERR_INVALID_ARG;
  }

  const uint32_t word_limit =
      (in.budget && in.budget->max_words > 0u && in.budget->max_words < kMaxIrV2Words)
          ? in.budget->max_words
          : kMaxIrV2Words;
  if (in.word_count > word_limit) {
    out->status = HEX_ERR_RESOURCE_LIMIT;
    out->failed_stage = IRV2_BUDGET;
    return HEX_ERR_RESOURCE_LIMIT;
  }

  if (!consume_stage_budget(in.budget, in.word_count, out)) return HEX_ERR_RESOURCE_LIMIT;

  // (1) Build & optimize ARM64 SSA IR with W3a call_arg_roots callback.
  CallArgRootCtx root_ctx{};
  if (in.output_intent == IrV2OutputIntent::Display) root_ctx.display = &in;
  root_ctx.abi_variant = in.abi_variant;
  root_ctx.protos = in.protos;
  if (in.callee_reads && in.callee_reads_count && !in.swift_abi &&
      (in.abi_variant == hex::abi::Arm64AbiVariant::AAPCS64 ||
       in.abi_variant == hex::abi::Arm64AbiVariant::DARWIN_ARM64))
    root_ctx.mapped = &in;

  SsaBuildOptions ssa_opts{};
  ssa_opts.darwin_abi = (in.abi_variant == hex::abi::Arm64AbiVariant::DARWIN_ARM64 ||
                         in.abi_variant == hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64);
  ssa_opts.is_swift_abi =
      in.swift_abi || (in.abi_variant == hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64);
  ssa_opts.run_optimize = true;
  ssa_opts.require_lowerable_entry = true;
  ssa_opts.preserve_display_returns = in.output_intent == IrV2OutputIntent::Display &&
      !(in.user_ctx && in.user_ctx->has_ret_type());
  ssa_opts.mark_unmodeled_insns = in.output_intent == IrV2OutputIntent::Display;
  ssa_opts.check_executable_return_abi = in.output_intent == IrV2OutputIntent::Recompile;
  ssa_opts.explicit_ret_bank = user_explicit_ret_bank(in.user_ctx, in.abi_variant);
  // #10212 (test_objc_dispatch_display_native): v16@0:8 rules out
  // returning X0, not evaluating the LDR that populated it.
  ssa_opts.preserve_discarded_loads = in.output_intent == IrV2OutputIntent::Display &&
      in.fold_global_addresses && in.raw_name && in.user_ctx && !in.user_ctx->objc_c_syntax &&
      ssa_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::VOID &&
      !objc_method_selector({in.raw_name, in.raw_name_len}).empty();
  // An unresolved user spelling gives no evidence for or against Q0.
  ssa_opts.infer_vec128_return = !in.user_ctx || !in.user_ctx->has_ret_type() ||
                                 user_declares_vec128_return(in.user_ctx);
  ssa_opts.preserve_unprototyped_call_args = true;
  ssa_opts.call_arg_roots = resolve_call_arg_roots;
  ssa_opts.call_arg_roots_v2 = resolve_call_arg_roots_v2;
  ssa_opts.call_arg_roots_user = &root_ctx;
  ssa_opts.read_mem = in.read_mem;
  ssa_opts.read_mem_user = in.read_mem_user;
  ssa_opts.callee_code_regions = in.callee_code_regions;
  ssa_opts.callee_code_count = in.callee_code_count;

  ssa_opts.is_noreturn_target = [](void* user, uint64_t target) -> bool {
    const IrV2Inputs* inp = static_cast<const IrV2Inputs*>(user);
    if (!inp || target == 0ULL) return false;
    if (inp->callee_name) {
      uint32_t len = 0u;
      const char* s = inp->callee_name(inp->callee_name_user, target, &len);
      if (s && is_known_noreturn_symbol(s, len)) return true;
    }
    if (inp->user_ctx) {
      const char* s = inp->user_ctx->lookup_name(target);
      if (s && is_known_noreturn_symbol(s, 0u)) return true;
    }
    if (inp->til_syms) {
      uint32_t len = 0u;
      const char* s = find_til_addr_sym(inp->til_syms, target, &len);
      if (s && is_known_noreturn_symbol(s, len)) return true;
    }
    if (inp->callee_reads && inp->callee_reads_count > 0u) {
      if (const auto* r = find_callee_reads(inp->callee_reads, inp->callee_reads_count, target)) {
        if (r->proven_noreturn) return true;
      }
    }
    return false;
  };
  ssa_opts.is_noreturn_user = const_cast<IrV2Inputs*>(&in);

  // #10016: BLs to the same ObjC send entry need not have the same return
  // bank. Suppress only cross-call inference, not local/prototype evidence.
  // See test_selector_dispatch_does_not_share_return_bank.
  if (in.callee_name || in.user_ctx || in.til_syms) {
    ssa_opts.can_share_direct_return_bank = [](void* user, uint64_t target) -> bool {
      const auto& inp = *static_cast<const IrV2Inputs*>(user);
      if (target == 0ULL) return false;
      bool resolved = false;
      const auto is_objc_dispatch = [&](const char* name, uint32_t len) -> bool {
        if (!name) return false;
        if (len == 0u) len = cstr_len_bounded(name, kIrCallSymbolCap);
        // #10016: the import name carries the real dispatcher after the
        // producer's stub prefix. Keep the selector for exact classification.
        static constexpr char kImportStubPrefix[] = "imp___stubs__";
        while (len && *name == '_') { ++name; --len; }
        constexpr uint32_t kPrefixLen = sizeof(kImportStubPrefix) - 1u;
        uint32_t n = 0u;
        while (n < kPrefixLen && n < len && name[n] == kImportStubPrefix[n]) ++n;
        if (n == kPrefixLen) {
          name += n;
          len -= n;
        }
        // #10016: names like sub_100050 encode the same address we already
        // have, not an implementation. Don't treat those as positive evidence.
        while (len && *name == '_') { ++name; --len; }
        if (!len || *name == '\0') return false;
        if (len > 4u && name[0] == 's' && name[1] == 'u' && name[2] == 'b' && name[3] == '_') {
          uint32_t i = 4u;
          while (i < len && ((name[i] >= '0' && name[i] <= '9') ||
                             (name[i] >= 'a' && name[i] <= 'f') ||
                             (name[i] >= 'A' && name[i] <= 'F'))) ++i;
          if (i == len) return false;
        }
        resolved = true;
        // #10016: classify the dispatcher independently of a $selector
        // suffix. objc_msgSendSuper2$length and objc_msgSend_noarg also
        // dispatch dynamically. Keep ordinary *_wrapper functions distinct.
        const hex::StringView symbol(name, len);
        const auto base = symbol.substr(0u, symbol.find('$'));
        if (base == hex::StringView("objc_msgSend_noarg")) return true;
        switch (classify_objc_swift_symbol(name, static_cast<uint32_t>(base.size()), nullptr, nullptr, nullptr, 0u, nullptr)) {
          case CALL_KIND_OBJC_MSG_SEND:
          case CALL_KIND_OBJC_MSG_SEND_SUPER:
          case CALL_KIND_OBJC_MSG_SEND_STUB:
            return true;
          default:
            return false;
        }
      };
      if (inp.callee_name) {
        uint32_t len = 0u;
        const char* name = inp.callee_name(inp.callee_name_user, target, &len);
        if (is_objc_dispatch(name, len)) return false;
      }
      if (inp.user_ctx && is_objc_dispatch(inp.user_ctx->lookup_name(target), 0u)) return false;
      uint32_t len = 0u;
      const char* til_name = find_til_addr_sym(inp.til_syms, target, &len);
      if (is_objc_dispatch(til_name, len)) return false;
      return resolved;
    };
    ssa_opts.direct_return_bank_user = const_cast<IrV2Inputs*>(&in);
  }

  ObjcSelectorEntry selectors[HEX_MAX_OBJC_SLOTS];
  ObjcSelectorTable slots{};
  if (in.output_intent == IrV2OutputIntent::Display && in.fold_global_addresses &&
      in.user_ctx && in.user_ctx->selref_count && in.user_ctx->selref_count <= HEX_MAX_OBJC_SLOTS) {
    for (uint32_t i = 0; i < in.user_ctx->selref_count; ++i) {
      const auto& ref = in.user_ctx->objc_slots[i];
      selectors[i] = {ref.address, ref.name, ref.len};
    }
    slots = {selectors, in.user_ctx->selref_count, true};
    root_ctx.slots = &slots;
  }
  SsaFunction fn{};
  root_ctx.fn = &fn;
  ElfDisplayPrintf printf_sites{in.protos, in.user_ctx, fn, ElfDisplayStrings(in.display_elf)};
  const SsaCallProtoLookup per_site{ElfDisplayPrintf::resolve, &printf_sites};
  if (in.abi_variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
      in.protos && in.protos->resolve && printf_sites.strings.valid())
    root_ctx.protos = &per_site;
  const HexStatus ssa_st = build_and_optimize_arm64_ssa(
      scratch_arena, in.words, in.word_count, in.base_addr, &ssa_opts, &fn);
  if (ssa_st != HEX_OK) {
    out->status = ssa_st;
    out->failed_stage = (ssa_st == HEX_ERR_OOM) ? IRV2_OOM : IRV2_SSA;
    return ssa_st;
  }

  // REG-DISPLAY-UNDECODED-MOST-LOST: one unknown word at the start of a
  // function ends its only path. A few lines plus a marker would then replace
  // the caller's fallback, which can still list the code. Publish the marker
  // only when at least half of the words remain reachable (4278, 4285 and 4872
  // do). See test_display_unmodeled_effects_native.
  if (ssa_opts.mark_unmodeled_insns) {
    uint32_t shown = 0u;
    bool undecoded = false;
    for (uint32_t i = 0u; i < fn.word_count; ++i) {
      const uint32_t b = fn.insn_to_blk[i];
      if (b >= fn.num_blocks || !fn.cfg.reachable_mask[b]) continue;
      if (fn.dec[i].kind == DEC_TRAP && fn.dec[i].subop == TRAP_UNDECODED) undecoded = true;
      else ++shown;
    }
    if (undecoded && shown < fn.word_count - shown) {
      out->status = HEX_ERR_UNSUPPORTED;
      out->failed_stage = IRV2_SSA;
      out->loss_flags = HEX_DECOMP_LOSS_UNSUPPORTED_INSN;
      return out->status;
    }
  }

  // SVC is an exception instruction, not an ordinary AAPCS64 call. Its
  // argument, return, and NZCV contract depends on the target OS and syscall
  // convention. The current SSA does not model those register effects.
  // Reject reachable SVC before type/return inference and C rendering rather
  // than construct diagnostic C with a stale pre-SVC result.
  // Display reaches this only for an SVC without a known syscall convention:
  // mark_unmodeled_insns made #0 and #0x80 an opaque call that replaces X0
  // and every other caller-saved register.
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.op != OP_SYS_INTRINSIC || ins.subop != IR_SYS_SVC ||
        ins.block >= fn.num_blocks || !fn.cfg.reachable_mask[ins.block]) continue;
    out->status = HEX_ERR_UNSUPPORTED;
    out->failed_stage = IRV2_VALIDATE;
    out->loss_flags = HEX_DECOMP_LOSS_UNSUPPORTED_INSN;
    out->validate.ok = false;
    out->validate.unhandled_op_count = 1u;
    return out->status;
  }

  // #10016, test_swift_passthrough_arg_with_other_bank_result:
  // Swift may return the input X0 alongside a computed D0. Such a
  // function still requires a known ABI for recompilation.
  // #10016, test_opaque_terminal_result (1406). A final untyped
  // BL followed solely by frame teardown transfers *all* result lanes.
  // Defer this one-block candidate until the ABI pass proves the call
  // inputs and the private frame. No user-supplied type is overridden.
  const bool opaque_result = fn.ret_abi_ambiguous &&
      in.output_intent == IrV2OutputIntent::Recompile;
  const auto can_forward = [&] {
    if (in.abi_variant != hex::abi::Arm64AbiVariant::AAPCS64 || in.swift_abi ||
        (in.user_ctx && in.user_ctx->has_ret_type()) || fn.num_blocks != 1u ||
        !fn.terms || fn.terms[0].op != TERM_RET || fn.ret_is_fp || fn.hfa_count ||
        !fn.dec || fn.word_count < 7u || fn.num_call_snaps != 1u) return false;
    const auto* tail = fn.dec + fn.word_count - 4u;
    return tail[0].kind == DEC_BL && tail[1].kind == DEC_LDP &&
           tail[2].kind == DEC_SP_ADD_IMM && tail[3].kind == DEC_RET && tail[3].rn == 30u;
  };
  auto reject_opaque = [&] {
    out->status = HEX_ERR_UNSUPPORTED;
    out->failed_stage = IRV2_VALIDATE;
    out->loss_flags = HEX_DECOMP_LOSS_UNSUPPORTED_INSN;
    out->validate.ok = false;
    out->validate.unhandled_op_count = 1u;
    return out->status;
  };
  const bool single_fwd = opaque_result && can_forward();
  bool joined_has_blr = false;
  bool joined_replaces_x0 = false;
  bool joined_reaches_entry = false;
  bool joined_has_early_ret = false;
  bool joined_has_bare_x0_load = false;
  JoinedReturnWrites joined_writes{};
  uint16_t restore_entry_x1 = 0u;
  const uint16_t s_pair = opaque_result && !single_fwd && !fn.ret_is_fp ? joined_stack_s_pair(fn) : 0u;
  const auto* gp_literals = opaque_result && !single_fwd ? guarded_gp_tags(fn) : nullptr;
  JoinedGpTags gp_tags{};
  const bool scaled_s0 = opaque_result && fn.ret_is_fp && fn.ret_width == 32u &&
      scaled_call_return_block(fn) != kNoVal;
  uint32_t saved_count = 0u;
  const uint32_t saved_block = opaque_result && fn.fp_returns
      ? saved_double_result_block(fn, &saved_count) : kNoVal;
  const auto* saved = saved_block != kNoVal ? &fn.fp_returns[saved_block] : nullptr;
  const bool keep_s0 = scaled_s0 || (opaque_result && guarded_fcvt_result(fn));
  const bool joined_result = opaque_result && !single_fwd && (!fn.ret_is_fp || keep_s0) && !fn.hfa_count &&
      in.abi_variant == hex::abi::Arm64AbiVariant::AAPCS64 && !in.swift_abi &&
      !(in.user_ctx && in.user_ctx->has_ret_type()) &&
      (saved || keep_s0 || gp_literals || joined_call_results(scratch_arena, fn, &joined_has_blr, &joined_replaces_x0,
                                      &joined_reaches_entry, &joined_has_early_ret,
                                      &joined_has_bare_x0_load, &joined_writes, s_pair));
  if (opaque_result && !joined_result && !single_fwd) return reject_opaque();
  // REG-DECLARED-FP-EFFECTS (test_fp_reduction_views). Do not fall back
  // to an ordinary C return after dropping an independently observable
  // mixed-width divide or a vector subtraction with unused output.
  if (fn.ordered_fp_width == detail::kUnsupportedFpEffects) return reject_opaque();
  if (fn.ordered_fp_width) {
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (v.dead && v.op == OP_NEON_INTRINSIC && v.subop == IR_NEON_FABD &&
          fn.cfg.reachable_mask[v.block]) return reject_opaque();
    }
  }

  // #10016: a reachable scalar FRINT can be lost when X0 also holds a
  // constant used as an FP operand. Keep that conservative check.
  // REG-NEON-V0-RET (test_mixed_vector_returns): LDR Q0,[X0]; ADD X0,X1,#1;
  // FRINTA V0.4S,V0.4S; RET used to publish only X1+1. A dead FRINT or
  // ADDW/SUBW in another register is not return evidence. Trace the actual
  // V0 snapshots through the SSA graph, including copies, PHIs and lanes.
  if (!fn.ret_is_fp && fn.ret_v0_computed) {
    auto is_tracked_vector = [&](const IrInst& v) {
      if (v.op != OP_NEON_INTRINSIC || v.pc < fn.base_addr ||
          ((v.pc - fn.base_addr) & 3u) != 0u) return false;
      const uint64_t index = (v.pc - fn.base_addr) / 4u;
      if (index >= fn.word_count) return false;
      const auto& d = fn.dec[index];
      // #10308 (test_declared_gp_vector_effects): a declared GP return
      // settles the bank when the vector helper preserves the FP effect.
      if (ssa_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::GP &&
          !v.dead && detail::neon_fp_effect(v)) return false;
      // #10308: FABD with an independent X0 result competes for the return
      // bank. Preserve the store-only form with no GP result (fabd_2s,
      // test_ir_c_semantics_native) when its vector value was consumed.
      if (d.kind == DEC_SIMD_BINOP && d.subop == SIMD_FABD) return fn.has_ret_val || !v.use_count;
      return (d.kind == DEC_SIMD_FP_UNOP && is_simd_fp_round(d.subop)) ||
             (d.kind == DEC_SIMD_BINOP && d.subop >= SIMD_SADDW && d.subop <= SIMD_USUBW);
    };
    auto is_extension = [](const IrInst& v) {
      return v.op == OP_NEON_INTRINSIC && !(v.imm & 0xffu) &&
             (v.subop == IR_NEON_UXTL || v.subop == IR_NEON_SXTL);
    };
    auto is_wide_arithmetic = [](const IrInst& v) {
      // b8 doubles an already widened value. ADDW needs a distinct narrow input.
      return v.op == OP_NEON_INTRINSIC && v.width == 128u && v.src0 != v.src1 &&
             (v.subop == IR_NEON_ADD || v.subop == IR_NEON_SUB) &&
             (v.vec_arrangement == ARR_8H || v.vec_arrangement == ARR_4S || v.vec_arrangement == ARR_2D);
    };
    bool ambiguous = false, candidate = false;
    bool extension = false, arithmetic = false;
    bool stores = false, loads = false;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (!fn.cfg.reachable_mask[v.block]) continue;
      if (v.op == OP_FP_RINT) { ambiguous = true; break; }
      if (is_tracked_vector(v)) candidate = true;
      extension |= is_extension(v);
      arithmetic |= is_wide_arithmetic(v);
      stores |= return_value_store(v);
      loads |= return_value_load(v);
    }
    // REG-NEON-V0-EXTEND: Clang -O0 splits ADDW/SUBW into an extension,
    // a spill and ADD/SUB. A standalone extension (a3 or c9) is unrelated.
    const bool split_widen = extension && arithmetic;
    if ((candidate || split_widen) && !ambiguous) {
      hex::ArenaScope scope(scratch_arena);
      // A later INS can replace just the bytes supplied by an earlier INS.
      // A live stored FRINT may reach both a live V0 and a dropped reload.
      // Keep independent masks for both paths, even for loop-carried PHIs.
      enum Path : uint32_t { Live, Dropped, Widen8, Widen16, Widen32 };
      const uint32_t paths = split_widen ? 5u : 2u;
      auto* demand = hex::arena_alloc_zeroed<RegisterDemand>(scratch_arena, paths * fn.num_insts);
      auto* work = scratch_arena.alloc<uint32_t>(paths * fn.num_insts);
      ReturnMemory memory{fn, in.budget};
      MemSsaScratch walk{};
      auto* gp_demand = fn.num_call_snaps ? scratch_arena.alloc<RegisterDemand>(fn.num_insts) : nullptr;
      if (!demand || !work || (fn.num_call_snaps && (!gp_demand || !walk.init(scratch_arena, fn.num_insts))) ||
          (stores && !memory.init(scratch_arena, loads))) {
        out->status = HEX_ERR_OOM;
        out->failed_stage = IRV2_OOM;
        return out->status;
      }
      uint32_t count = 0u;
      auto enqueue = [&](uint32_t id, Path path, uint16_t bytes) {
        if (id >= fn.num_insts) return;
        const uint32_t key = paths * id + path;
        if (demand[key].add(bytes)) work[count++] = key;
      };
      for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
        if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
        const bool call_x0 = fn.num_call_snaps &&
            untyped_call_reaches_x0(fn, fn.terms[b].val, root_ctx.protos, in.abi_variant,
                                    walk, gp_demand, memory);
        if (memory.exhausted) break;
        // REG-NEON-V0-STORED: *p = vrndaq_f32(*q); return *p can
        // compile as a void store. The input's origin cannot prove void.
        const bool unproven_gp = ssa_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE &&
            (!fn.has_ret_val || memory.feeds_effect(fn.terms[b].val));
        enqueue(fn.ret_v0[b], call_x0 || unproven_gp ? Dropped : Live, 0xffffu);
      }
      while (count && !ambiguous && !memory.exhausted) {
        const uint32_t key = work[--count];
        const auto& v = fn.insts[key / paths];
        if (!memory.spend(1u + v.phi_cnt)) break;
        const uint16_t bytes = demand[key].take();
        if (!fn.cfg.reachable_mask[v.block]) continue;
        // A dead PHI or COPY alone can still describe a live store in an
        // integer-returning loop (loopstorernd in test_mixed_vector_returns).
        auto path = static_cast<Path>(key % paths);
        // #10308 (test_mixed_vector_returns): FABD V0.4S,V0.4S,V1.4S
        // after ADD X0,X1,#1 may be the result. Executing FABD solely for
        // its FP exceptions is not evidence that its V0 value was consumed.
        if (path == Live && ((v.dead && v.op != OP_PHI && v.op != OP_COPY) ||
            (!v.use_count && detail::neon_fp_effect(v)))) path = Dropped;
        if (path != Live && is_tracked_vector(v)) { ambiguous = true; break; }
        if (path >= Widen8 && is_extension(v) && ((v.imm >> 8u) & 0xffu) == (8u << (path - Widen8))) {
          ambiguous = true;
          break;
        }
        auto push = [&](uint32_t id, uint16_t mask = 0xffffu) { enqueue(id, path, mask); };
        if (v.op == OP_PHI) {
          for (uint32_t k = 0u; k < v.phi_cnt; ++k) {
            const auto& arm = fn.phi_args[v.phi_off + k];
            if (arm.pred_blk < fn.num_blocks && fn.cfg.reachable_mask[arm.pred_blk]) push(arm.val, bytes);
          }
          continue;
        }
        if (return_copy_inputs(v, bytes, push)) continue;
        if (return_value_load(v)) {
          if (!memory.load_inputs(v, bytes, push)) ambiguous = true;
          continue;
        }
        if (v.op == OP_CALL || v.op == OP_ICALL || v.op == OP_TAILCALL ||
            v.op == OP_CALL_CLOBBER || return_value_store(v)) continue;
        // Only the widening operand of a dropped ADD/SUB may make
        // a split extension relevant. COPY, PHI and frame reloads above
        // preserve that path. Other arithmetic ends it.
        if (path >= Widen8) path = Dropped;
        if (split_widen && path == Dropped && is_wide_arithmetic(v)) {
          // REG-NEON-V0-COMMUTE: ADD after UXTL can commute its
          // operands. Only the subtrahend is widened in SUBW.
          const auto narrow = v.vec_arrangement == ARR_8H ? Widen8 :
                              v.vec_arrangement == ARR_4S ? Widen16 : Widen32;
          enqueue(v.src0, v.subop == IR_NEON_ADD ? narrow : Dropped, 0xffffu);
          enqueue(v.src1, narrow, 0xffffu);
          continue;
        }
        // Scalar FP or GP arithmetic can carry the result back to V0
        // (FMAXNM or FMOV/ADD/FMOV in test_mixed_vector_returns).
        push(v.src0);
        push(v.src1);
        push(v.src2);
      }
      if (memory.exhausted) {
        out->status = HEX_ERR_RESOURCE_LIMIT;
        out->failed_stage = IRV2_BUDGET;
        return out->status;
      }
    }
    if (ambiguous) {
      if (in.output_intent != IrV2OutputIntent::Display) return reject_opaque();
      fn.ret_abi_ambiguous = true;
    }
  }

  // Scalar C lowering assumes the default ARM FP environment (round to
  // nearest/even, no flush-to-zero, default-NaN mode off and traps disabled).
  // It does not carry FPCR as an SSA input or model cumulative FPSR effects.
  // Reject an explicit reachable access rather than publish a disconnected
  // __hex_sys_op next to FP expressions or equate the host fenv to ARM FPSR.
  // REG-DISPLAY-FP-ENVIRONMENT (corpus 3875-3883, __addtf3: MRS X16,FPCR, then
  // integer-only soft-float): Display keeps the access in place as an
  // unresolved __hex_read_fpcr() with a note and the loss flag instead of
  // dropping all 741 instructions. See test_display_unmodeled_effects_native.
  if (in.output_intent != IrV2OutputIntent::Display ? accesses_fp_environment(fn)
                                                    : fpsr_depends_on_fp_ops(fn, in.words)) {
    out->status = HEX_ERR_UNSUPPORTED;
    out->failed_stage = IRV2_VALIDATE;
    out->loss_flags = HEX_DECOMP_LOSS_UNSUPPORTED_INSN;
    out->validate.ok = false;
    out->validate.unhandled_op_count = 1u;
    return out->status;
  }

  if (!consume_stage_budget(in.budget, fn.num_call_snaps > 0u ? fn.num_call_snaps : 1u, out)) {
    return HEX_ERR_RESOURCE_LIMIT;
  }

  // (2) Materialize caller-side call ABI bindings.
  ObjcCallSiteProtoAdapter site_adapter{};
  SsaCallProtoLookup site_lookup{};
  const SsaCallProtoLookup* call_protos = root_ctx.protos;
  if (in.output_intent == IrV2OutputIntent::Display && in.fold_global_addresses &&
      in.user_ctx && !in.user_ctx->objc_c_syntax && in.user_ctx->objc_callsite_proto_count) {
    site_adapter.inner = root_ctx.protos;
    site_adapter.uctx = in.user_ctx;
    site_adapter.fn = &fn;
    site_lookup.resolve = ObjcCallSiteProtoAdapter::resolve;
    site_lookup.user = &site_adapter;
    call_protos = &site_lookup;
  }
  SsaCallAbiTable table{};
  const HexStatus abi_st =
      materialize_ssa_call_sites(fn, in.abi_variant, call_protos, scratch_arena, &table, nullptr,
                                 in.output_intent == IrV2OutputIntent::Recompile, in.error_transfer,
                                 in.callee_reads, in.callee_reads_count,
                                 in.output_intent == IrV2OutputIntent::Display && in.fold_global_addresses &&
                                 !in.swift_abi);
  if (abi_st != HEX_OK) {
    out->status = abi_st;
    out->failed_stage = (abi_st == HEX_ERR_OOM) ? IRV2_OOM : IRV2_CALL_ABI;
    return abi_st;
  }

  // printf(fmt, i, d) and printf(fmt, d, i) can compile identically; even
  // printf(fmt) and printf(fmt, i, d) can be identical with forwarded inputs.
  // A single written bank cannot prove the other bank was unused. Keep a
  // display estimate, but do not advertise it as complete or recompilable.
  if (in.abi_variant == hex::abi::Arm64AbiVariant::AAPCS64) {
    for (uint32_t i = 0; i < table.count; ++i) {
      auto& site = table.sites[i];
      if (!site.library_proto || !printf_sites.verified(site.target) ||
          !printf_sites.unproven_inputs(site)) continue;
      if (in.output_intent == IrV2OutputIntent::Recompile) site.variadic_extent_unknown = true;
      else site.printf_inputs_unproven = true;
    }
  }

  // #10016, test_resume_swift_error_carrier. A failed X21 capture proof
  // cannot fall through to an ordinary AAPCS64 call and lose a thrown error.
  if (table.unverified_error_carrier) return reject_opaque();
  if (joined_result) {
    if (gp_literals) {
      if (!table.resume_general || table.resume_bytes != 16u || table.resume_saved_gp ||
          table.resume_stack_receiver || !table.sites || table.count != fn.num_call_snaps)
        return reject_opaque();
      for (uint32_t r = 0u; r < 2u; ++r)
        gp_tags.literals[r] = gp_literals[r].imm_u << (16u * gp_literals[r].aux);
      for (uint32_t i = 0u; i < table.count; ++i) {
        const auto& site = table.sites[i];
        if (site.has_proto || site.ret_only_bound || site.call_inst_id >= fn.num_insts)
          return reject_opaque();
        const auto& call = fn.insts[site.call_inst_id];
        const uint64_t off = call.pc - fn.base_addr;
        if (call.dead || call.op != OP_CALL || off % 4u || off / 4u + 1u >= fn.word_count ||
            fn.dec[off / 4u].kind != DEC_BL) return reject_opaque();
        const auto& tag = fn.dec[off / 4u + 1u];
        gp_tags.masks[i] = tag.imm_u;
        if (tag.subop == 1u) gp_tags.or_mask |= static_cast<uint8_t>(1u << i);
      }
    }
    // #10016, test_scaled_call_result. Only the general X8 planner
    // preserves scalar spills and all banked call registers in this frame.
    if (scaled_s0) {
      if (!table.resume_x8_general || table.resume_stack_receiver ||
          !table.resume_fp_pair_count || table.resume_result_x1_offset ||
          !table.sites || table.count < 2u)
        return reject_opaque();
      for (uint32_t i = 0u; i < table.count; ++i) {
        const auto& site = table.sites[i];
        if (site.has_proto || site.ret_only_bound || site.call_inst_id >= fn.num_insts ||
            fn.insts[site.call_inst_id].op != OP_CALL) return reject_opaque();
      }
    } else if (keep_s0 && (!table.resume_general || table.resume_bytes != 16u ||
                           table.count != 1u || !table.sites || table.sites[0].has_proto ||
                           table.sites[0].ret_only_bound)) return reject_opaque();
    bool has_icall_site = joined_has_blr;
    bool all_direct = !joined_has_blr && table.sites;
    if (!has_icall_site && table.sites) {
      for (uint32_t si = 0u; si < table.count; ++si) {
        const uint32_t cid = table.sites[si].call_inst_id;
        if (cid >= fn.num_insts || fn.insts[cid].dead || fn.insts[cid].op != OP_CALL)
          all_direct = false;
        if (cid < fn.num_insts && !fn.insts[cid].dead && fn.insts[cid].op == OP_ICALL) {
          has_icall_site = true;
          break;
        }
      }
    }
    // #10016 (1566/1668): keep the SSA result only on a fully planned
    // direct-call frame. Its bank snapshots X1 and Q0..Q3 both at entry
    // and after every call. Never use the stack-receiver or tail path.
    if (joined_writes.restore_x1_call != kNoVal) {
      if (!all_direct || !table.resume_x8_general || table.resume_result_x1_offset ||
          table.count > 65535u || joined_has_early_ret) return reject_opaque();
      for (uint32_t i = 0u; i < table.count; ++i) {
        if (table.sites[i].call_inst_id == joined_writes.restore_x1_call)
          restore_entry_x1 = static_cast<uint16_t>(i + 1u);
      }
      if (!restore_entry_x1) return reject_opaque();
    }
    const bool direct_entry = joined_reaches_entry && !joined_has_blr && !restore_entry_x1;
    // #10016, test_joined_scratch_comparisons. This secondary path
    // requires an actual indirect call and a complete X8 frame. Other
    // entry-field cases still require the all-direct proof below.
    const bool tagged_x0 = joined_writes.tagged_x0 && has_icall_site &&
        table.resume_x8_general && !joined_has_early_ret && !restore_entry_x1;
    // #10016, test_joined_nullable_global. A zero-call return
    // uses the entry bank, all other returns use the most recent BL.
    if (joined_writes.nullable_global && (!all_direct || !table.resume_x8_general ||
        !direct_entry || joined_has_early_ret || joined_has_bare_x0_load))
      return reject_opaque();
    const bool can_keep_x0 = (direct_entry && !tagged_x0 && !joined_writes.nullable_global)
        ? all_direct && table.resume_general && !table.resume_x8_general &&
          !joined_has_bare_x0_load && !joined_has_early_ret
        : table.resume_x8_general;
    if ((!table.resume_general && !table.resume_x8_general) ||
        ((joined_has_blr || joined_has_early_ret) && !table.resume_x8_general) ||
        (joined_reaches_entry && table.resume_stack_receiver) ||
        // #10016 (R16 Role L + Role R):
        // resume_x8_general saves/restores x1 + q0..q3 identically after BL and BLR,
        // so keep_x0 admits functions with any resumable OP_ICALL site (4354) or
        // nullable cleanup x0 loads (3584) while rejecting bare BL-only ldr x0
        // without a null test (r14_h3_wide_cfg_neg_ldrx0).
        (joined_replaces_x0 && ((joined_has_bare_x0_load && !has_icall_site) ||
                                !can_keep_x0 ||
                                table.resume_stack_receiver || fn.ret_width != 64u)) ||
        !table.resume_bytes || table.count < 1u || !table.sites || !fn.has_ret_val)
      return reject_opaque();
    if (s_pair) {
      const uint32_t slot_end = s_pair + 8u;
      if (!table.resume_x8_general || table.resume_stack_receiver ||
          table.resume_fp_pair_count || table.resume_bytes < slot_end + 16u ||
          table.resume_bytes != static_cast<uint32_t>(-fn.dec[0].imm_s))
        return reject_opaque();
      for (uint32_t p = 0u; p < table.resume_pair_count; ++p)
        if (table.resume_pair_offs[p] < slot_end) return reject_opaque();
    }
    if (joined_writes.saved_error_call) {
      bool bound = false;
      for (uint32_t c = 0u; c < table.count; ++c) {
        const auto& site = table.sites[c];
        if (site.resume_error_checked && site.resume_capture_error &&
            fn.insts[site.call_inst_id].pc == joined_writes.saved_error_call) bound = true;
      }
      const uint32_t reg = fn.dec[(joined_writes.saved_error_call - fn.base_addr) / 4u].rn;
      bool saved = false;
      for (uint32_t p = 0u; p < table.resume_pair_count; ++p)
        if (table.resume_pairs[p][0] == reg || table.resume_pairs[p][1] == reg) saved = true;
      if (!bound || !saved || !table.resume_x8_general || !table.error_carrier_slot)
        return reject_opaque();
    }
    if (joined_writes.physical_error_test) {
      if (!table.resume_x8_general || !table.resume_no_caller_stack || table.count != 2u ||
          table.error_test_pc || table.error_slot || table.error_carrier_slot ||
          !table.receiver_slot || !table.sites[0].has_resume_x20_val ||
          !table.sites[1].resume_has_x20_offset || !joined_has_blr ||
          fn.insts[table.sites[0].call_inst_id].pc + 8u != joined_writes.physical_error_test ||
          fn.insts[table.sites[1].call_inst_id].op != OP_CALL) return reject_opaque();
      table.error_test_pc = joined_writes.physical_error_test;
    }
    // #10016, test_saved_double_results. Tag each actual definition in
    // the final block for zero-extending writes to the captured Q bank.
    // Existing X0:X1 and untouched Q lanes belong to the final BL.
    if (saved) {
      if (!all_direct || !table.resume_x8_general || table.resume_stack_receiver ||
          table.resume_result_x1_offset || table.error_slot || !table.resume_fp_pair_count ||
          !table.resume_writes || table.resume_inst_count != fn.num_insts ||
          saved->count != saved_count || saved->width != 64u) return reject_opaque();
      auto* writes = scratch_arena.alloc<uint8_t>(fn.num_insts);
      if (!writes) {
        out->status = HEX_ERR_OOM;
        out->failed_stage = IRV2_OOM;
        return HEX_ERR_OOM;
      }
      for (uint32_t i = 0u; i < fn.num_insts; ++i) writes[i] = table.resume_writes[i];
      const bool guarded = fn.blk_end[saved_block] != fn.word_count;
      // saved_double_result_block verified the separate ADD SP before RET.
      uint32_t end = fn.blk_end[saved_block] - (guarded ? 2u : 1u);
      while (end && fn.dec[end - 1u].kind == DEC_LDP) --end;
      if (end < saved_count) return reject_opaque();
      for (uint32_t j = 0u; j < saved_count; ++j) {
        const uint32_t id = saved->ids[j];
        if (id >= fn.num_insts || writes[id]) return reject_opaque();
        const auto& v = fn.insts[id];
        if (v.dead || v.block != saved_block || v.width != 64u || v.reg_class != REG_CLASS_VEC ||
            v.pc != fn.dec[end - saved_count + j].pc ||
            v.op != (j || guarded ? OP_FP_MOV : OP_FP_ADD)) return reject_opaque();
        writes[id] = static_cast<uint8_t>(0x50u | j);
      }
      table.resume_writes = writes;
      for (uint32_t i = 0u; i < table.count; ++i) {
        auto& site = table.sites[i];
        if (site.has_proto || site.ret_only_bound) return reject_opaque();
        if (saved_count != 2u || !(site.resume_extra_gp_mask & 1u)) continue;
        const uint32_t src = site.resume_extra_gp_vals[0];
        if (src >= fn.num_insts) return reject_opaque();
        const auto& def = fn.insts[src];
        if (def.op != OP_CALL) continue;
        // #10016 (3654). BL; FMOV; FADD; BL passes the first BL's
        // physical X0 through unchanged. The scalar result in D0 cannot
        // simultaneously define a GP local. Retain bank[0] directly.
        const auto& call = fn.insts[site.call_inst_id];
        if (def.dead || def.block != call.block || call.pc <= def.pc ||
            call.pc < fn.base_addr || def.pc < fn.base_addr || ((call.pc - fn.base_addr) % 4u) ||
            ((def.pc - fn.base_addr) % 4u) || (call.pc - fn.base_addr) / 4u >= fn.word_count)
          return reject_opaque();
        for (uint64_t pc = def.pc + 4u; pc < call.pc; pc += 4u) {
          const auto& d = fn.dec[(pc - fn.base_addr) / 4u];
          if (d.width != 64u || d.rd < 8u || d.rd > 15u ||
              !((d.kind == DEC_FP_MOV && d.subop == FP_MOV_IMM) ||
                (d.kind == DEC_FP_BINOP && d.subop == FP_ADD))) return reject_opaque();
        }
        site.resume_extra_gp_mask &= 0xfeu;
      }
    }
    if (joined_writes.scalar_bank &&
        (!joined_has_blr || joined_reaches_entry || joined_has_early_ret || joined_replaces_x0 ||
         joined_writes.count || joined_writes.paired_x1 != kNoVal ||
         !verified_scalar_bank(scratch_arena, fn, table))) return reject_opaque();
    if (joined_writes.byte_loop &&
        (!table.resume_byte_loop || !joined_writes.lane_count || joined_writes.count ||
         joined_writes.paired_x1 != kNoVal || joined_writes.updated_x0 != kNoVal ||
         joined_replaces_x0 || joined_has_early_ret)) return reject_opaque();
    if (joined_writes.byte_loop || joined_writes.count || joined_writes.paired_x1 != kNoVal ||
        joined_writes.updated_x0 != kNoVal) {
      // Only the general X8 wrapper snapshots/restores the entire result bank
      // on entry, after calls and on return. Retain all existing write tags.
      if (!table.resume_x8_general || table.resume_stack_receiver ||
          !table.resume_writes || table.resume_inst_count != fn.num_insts)
        return reject_opaque();
      auto* writes = scratch_arena.alloc<uint8_t>(fn.num_insts);
      if (!writes) {
        out->status = HEX_ERR_OOM;
        out->failed_stage = IRV2_OOM;
        return HEX_ERR_OOM;
      }
      for (uint32_t i = 0u; i < fn.num_insts; ++i) writes[i] = table.resume_writes[i];
      // #10016, test_joined_byte_loop. Require a single live
      // vector definition per instruction, of the exact width that
      // the bank mirrors. S and D writes zero the remaining high bits.
      for (uint32_t i = 0u; i < joined_writes.lane_count; ++i) {
        const auto& d = fn.dec[joined_writes.lanes[i]];
        const uint32_t width = d.kind == DEC_SIMD_UNOP ? 128u :
            d.kind == DEC_SIMD_BINOP ? 64u : 32u;
        const auto expected = d.kind == DEC_MEM_LOAD ? OP_MEM_LOAD :
            d.kind == DEC_FP_MOV ? OP_FP_MOV : OP_NEON_INTRINSIC;
        const auto tag = static_cast<uint8_t>((width == 128u ? 0x40u :
            width == 64u ? 0x50u : 0x60u) | d.rd);
        uint32_t id = kNoVal;
        for (uint32_t j = 0u; j < fn.num_insts; ++j) {
          const auto& v = fn.insts[j];
          // PHIs at the block entry may share the first instruction's PC.
          if (v.pc != d.pc || v.reg_class != REG_CLASS_VEC || v.op == OP_PHI) continue;
          if (id != kNoVal || v.op != expected || v.dead || v.width != width ||
              (writes[j] && writes[j] != tag)) return reject_opaque();
          id = j;
        }
        if (id == kNoVal) return reject_opaque();
        writes[id] = tag;
      }
      for (uint32_t i = 0u; i < joined_writes.count; ++i) {
        const uint32_t id = joined_writes.writes[i].id;
        const auto& load = fn.insts[id];
        const uint64_t offset = load.pc - fn.base_addr;
        if (load.dead || offset % 4u || offset / 4u >= fn.word_count) return reject_opaque();
        const auto tag = joined_writes.writes[i].tag;
        if (writes[id] && writes[id] != tag) return reject_opaque();
        writes[id] = tag;
      }
      if (joined_writes.scalar_selection && (!table.resume_fp_pair_count ||
          table.resume_result_x1_offset || !has_icall_site)) return reject_opaque();
      if (joined_writes.copy_cursor != kNoVal) {
        const auto id = joined_writes.copy_cursor;
        if (!all_direct || writes[id] || fn.insts[id].dead || table.resume_result_x1_offset)
          return reject_opaque();
        writes[id] = 0x70u;
      }
      if (joined_writes.nullable_x0 != kNoVal) {
        const auto id = joined_writes.nullable_x0;
        const auto& load = fn.insts[id];
        const auto& vec = fn.insts[joined_writes.stack_q];
        const auto& addr = fn.insts[vec.src0];
        const uint64_t frame_off = fn.insts[addr.src1].imm;
        const uint64_t index = (load.pc - fn.base_addr) / 4u;
        if (load.dead || writes[id] || index == 0u || index + 1u >= fn.word_count ||
            !fn.cfg.dom_tin || !fn.cfg.dom_tout || !fn.dominates(load.block, vec.block) ||
            fn.dec[index + 1u].target_idx != (vec.pc - fn.base_addr) / 4u ||
            frame_off != 0u - static_cast<uint64_t>(table.resume_bytes)) return reject_opaque();
        for (uint32_t p = 0u; p < table.resume_pair_count; ++p)
          if (table.resume_pair_offs[p] < 16u) return reject_opaque();
        for (uint32_t p = 0u; p < table.resume_fp_pair_count; ++p)
          if (table.resume_fp_pair_offs[p] < 16u) return reject_opaque();
        bool result_slot = false;
        for (uint32_t j = 0u; j < table.count; ++j) {
          const auto& site = table.sites[j];
          if (site.call_inst_id < fn.num_insts &&
              fn.insts[site.call_inst_id].pc == fn.dec[index - 1u].pc &&
              site.resume_has_x8_offset && static_cast<uint64_t>(site.resume_x8_offset) == frame_off)
            result_slot = true;
        }
        if (!result_slot) return reject_opaque();
        writes[id] = 0x70u;
      }
      if (joined_writes.paired_x1 != kNoVal) {
        const uint32_t id = joined_writes.paired_x1;
        if (!joined_reaches_entry || table.resume_result_x1_offset || writes[id] ||
            fn.insts[id].dead) return reject_opaque();
        writes[id] = 0x71u;  // X1; tag 1 is reserved for the legacy X8 write.
      }
      if (joined_writes.updated_x0 != kNoVal) {
        const uint32_t id = joined_writes.updated_x0;
        if (joined_writes.paired_x1 == kNoVal || joined_replaces_x0 || writes[id] ||
            fn.insts[id].dead) return reject_opaque();
        writes[id] = 0x70u;  // X0; zero means no write.
      }
      table.resume_writes = writes;
    }
    if (joined_replaces_x0) {
      bool any_ret = false;
      for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
        if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
        any_ret = true;
        const uint32_t rv = fn.terms[b].val;
        if (rv >= fn.num_insts || fn.insts[rv].dead) return reject_opaque();
      }
      if (!any_ret) return reject_opaque();
    }
    fn.ret_abi_ambiguous = false;
  } else if (opaque_result) {
    // resumable_stack_frame checks the FP/LR pair, SP delta, live
    // input registers and stores. The assembly entry owns the result.
    // Only the private C argument builder has a void return type.
    if (!table.resume_general || !table.resume_bytes || table.resume_saved_gp ||
        table.count != 1u || !table.sites || table.sites[0].has_proto ||
        table.sites[0].ret_only_bound) return reject_opaque();
    const auto id = table.sites[0].call_inst_id;
    if (id >= fn.num_insts || fn.insts[id].op != OP_CALL ||
        fn.insts[id].pc != fn.dec[fn.word_count - 4u].pc ||
        fn.terms[0].val != id) return reject_opaque();
    fn.terms[0].val = kNoVal;
    if (fn.insts[id].use_count) --fn.insts[id].use_count;
    fn.has_ret_val = false;
    fn.ret_width = 0u;
    fn.ret_abi_ambiguous = false;
  }

  const HexStatus attach_st = attach_call_args_to_ssa(
      scratch_arena, fn, table, in.output_intent == IrV2OutputIntent::Recompile);
  if (attach_st != HEX_OK) {
    out->status = attach_st;
    out->failed_stage = (attach_st == HEX_ERR_OOM) ? IRV2_OOM : IRV2_CALL_ABI;
    return attach_st;
  }

  if (fn.has_ret_val && !fn.ret_is_fp && !(in.user_ctx && in.user_ctx->has_ret_type()) &&
      !joined_replaces_x0 && (joined_result || every_ret_forwards_void_call(fn, table, in))) {
    // Drop the residue return root (including cyclic loop PHIs and wide DAGs)
    // before type propagation and C lowering, keeping use_count exact.
    fn.has_ret_val = false;
    fn.ret_width = 0u;
    const uint32_t ni = fn.num_insts;
    hex::ArenaScope void_drop_scope(scratch_arena);
    uint8_t* in_chain = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, ni > 0u ? ni : 1u);
    uint8_t* keep_live = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, ni > 0u ? ni : 1u);
    uint32_t* work = scratch_arena.alloc<uint32_t>(ni > 0u ? ni : 1u);
    if (!in_chain || !keep_live || !work) {
      out->status = HEX_ERR_OOM;
      out->failed_stage = IRV2_OOM;
      return HEX_ERR_OOM;
    }
    uint32_t wt = 0u;
    auto enqueue_chain = [&](uint32_t id) {
      if (id >= ni || in_chain[id] != 0u || fn.insts[id].dead != 0u) return;
      const IrOp op = fn.insts[id].op;
      if (op != OP_COPY && op != OP_PHI) return;
      in_chain[id] = 1u;
      work[wt++] = id;
    };
    for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
      if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
      const uint32_t root = fn.terms[b].val;
      fn.terms[b].val = kNoVal;
      if (root < ni) {
        if (fn.insts[root].use_count > 0u) --fn.insts[root].use_count;
        enqueue_chain(root);
      }
    }
    for (uint32_t wh = 0u; wh < wt; ++wh) {
      const IrInst& ins = fn.insts[work[wh]];
      if (ins.op == OP_COPY) {
        enqueue_chain(ins.src0);
      } else if (ins.op == OP_PHI && fn.phi_args && ins.phi_cnt > 0u &&
                 ins.phi_off <= fn.num_phi_args &&
                 ins.phi_cnt <= fn.num_phi_args - ins.phi_off) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          enqueue_chain(fn.phi_args[ins.phi_off + k].val);
        }
      }
    }
    uint32_t kwt = 0u;
    auto mark_keep = [&](uint32_t id) {
      if (id < ni && in_chain[id] != 0u && keep_live[id] == 0u) {
        keep_live[id] = 1u;
        work[kwt++] = id;
      }
    };
    for (uint32_t i = 0u; i < ni; ++i) {
      if (in_chain[i] != 0u || fn.insts[i].dead != 0u) continue;
      const IrInst& ins = fn.insts[i];
      if (ins.op == OP_NOP) continue;
      mark_keep(ins.src0);
      mark_keep(ins.src1);
      mark_keep(ins.src2);
      if (ins.op == OP_ATOMIC_STORE && ins.subop != ATOMIC_STLR) {
        mark_keep(static_cast<uint32_t>(ins.imm));
      }
      if (ins.op == OP_PHI && fn.phi_args && ins.phi_cnt > 0u &&
          ins.phi_off <= fn.num_phi_args &&
          ins.phi_cnt <= fn.num_phi_args - ins.phi_off) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          mark_keep(fn.phi_args[ins.phi_off + k].val);
        }
      }
      if (fn.call_args && ins.call_arg_cnt > 0u &&
          ins.call_arg_off <= fn.num_call_args &&
          ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off) {
        for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
          mark_keep(fn.call_args[ins.call_arg_off + k]);
        }
      }
    }
    for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
      if (!fn.cfg.reachable_mask[b] || fn.terms[b].op == TERM_RET) continue;
      mark_keep(fn.terms[b].val);
    }
    for (uint32_t kwh = 0u; kwh < kwt; ++kwh) {
      const IrInst& ins = fn.insts[work[kwh]];
      if (ins.op == OP_COPY) {
        mark_keep(ins.src0);
      } else if (ins.op == OP_PHI && fn.phi_args && ins.phi_cnt > 0u &&
                 ins.phi_off <= fn.num_phi_args &&
                 ins.phi_cnt <= fn.num_phi_args - ins.phi_off) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          mark_keep(fn.phi_args[ins.phi_off + k].val);
        }
      }
    }
    auto dec_surviving = [&](uint32_t target) {
      if (target < ni && (in_chain[target] == 0u || keep_live[target] != 0u)) {
        if (fn.insts[target].use_count > 0u) --fn.insts[target].use_count;
      }
    };
    for (uint32_t i = 0u; i < ni; ++i) {
      if (in_chain[i] == 0u || keep_live[i] != 0u) continue;
      IrInst& ins = fn.insts[i];
      ins.dead = 1u;
      ins.use_count = 0u;
      if (ins.op == OP_COPY) {
        dec_surviving(ins.src0);
      } else if (ins.op == OP_PHI && fn.phi_args && ins.phi_cnt > 0u &&
                 ins.phi_off <= fn.num_phi_args &&
                 ins.phi_cnt <= fn.num_phi_args - ins.phi_off) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          dec_surviving(fn.phi_args[ins.phi_off + k].val);
        }
      }
    }
  }

  sweep_dead_ssa_after_callargs(scratch_arena, fn, table, in.base_addr,
                                in.output_intent == IrV2OutputIntent::Recompile);

  if (joined_result && table.count == 1u && table.sites[0].has_resume_x20_val &&
      table.sites[0].resume_icall_target_is_x8) {
    const auto receiver = table.sites[0].resume_x20_val;
    if (receiver >= fn.num_insts || fn.insts[receiver].dead) return reject_opaque();
  }

  // (4) Resolve callee names and build TypePropConfig::call_sites + merged TilSymbolTable.
  const char** callee_names = nullptr;
  uint32_t* callee_name_lens = nullptr;
  IrCallSiteMeta* metas = nullptr;
  uint32_t meta_count = 0u;
  const TilSymbolTable* effective_til = in.til_syms;

  if (table.count > 0u) {
    callee_names = hex::arena_alloc_zeroed<const char*>(scratch_arena, table.count);
    callee_name_lens = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, table.count);
    metas = hex::arena_alloc_zeroed<IrCallSiteMeta>(scratch_arena, table.count);
    if (!callee_names || !callee_name_lens || !metas) {
      out->status = HEX_ERR_OOM;
      out->failed_stage = IRV2_OOM;
      return HEX_ERR_OOM;
    }

    const uint32_t base_addr_cnt = (in.til_syms && in.til_syms->addr_syms) ? in.til_syms->addr_sym_count : 0u;
    TilAddrSymbol* merged_syms = nullptr;
    uint32_t merged_cnt = 0u;
    if (in.callee_name != nullptr) {
      merged_syms = hex::arena_alloc_zeroed<TilAddrSymbol>(scratch_arena, base_addr_cnt + table.count);
      if (!merged_syms) {
        out->status = HEX_ERR_OOM;
        out->failed_stage = IRV2_OOM;
        return HEX_ERR_OOM;
      }
      for (uint32_t j = 0u; j < base_addr_cnt; ++j) {
        merged_syms[merged_cnt++] = in.til_syms->addr_syms[j];
      }
    }

    for (uint32_t i = 0u; i < table.count; ++i) {
      const uint64_t target = table.sites[i].target;
      if (target == 0ULL) continue;

      const char* resolved_name = nullptr;
      uint32_t resolved_len = 0u;

      if (in.callee_name != nullptr) {
        uint32_t cb_len = 0u;
        const char* cb_name = in.callee_name(in.callee_name_user, target, &cb_len);
        if (cb_name) {
          const uint32_t len = (cb_len > 0u) ? cb_len : cstr_len_bounded(cb_name, kIrCallSymbolCap);
          if (len > 0u) {
            char* copy = hex::arena_alloc_zeroed<char>(scratch_arena, len + 1u);
            if (!copy) {
              out->status = HEX_ERR_OOM;
              out->failed_stage = IRV2_OOM;
              return HEX_ERR_OOM;
            }
            __builtin_memcpy(copy, cb_name, len);
            copy[len] = '\0';
            resolved_name = copy;
            resolved_len = len;
          }
        }
      }

      if (!resolved_name && in.user_ctx) {
        const char* u_name = in.user_ctx->lookup_name(target);
        if (u_name && u_name[0] != '\0') {
          resolved_name = u_name;
          resolved_len = cstr_len_bounded(u_name, kIrCallSymbolCap);
        }
      }

      if (!resolved_name && in.til_syms) {
        resolved_name = find_til_addr_sym(in.til_syms, target, &resolved_len);
      }

      callee_names[i] = resolved_name;
      callee_name_lens[i] = resolved_len;

      if (merged_syms && resolved_name && resolved_len > 0u) {
        bool already_present = false;
        for (uint32_t j = 0u; j < merged_cnt; ++j) {
          if (merged_syms[j].addr == target) {
            already_present = true;
            break;
          }
        }
        if (!already_present) {
          merged_syms[merged_cnt].addr = target;
          merged_syms[merged_cnt].name = resolved_name;
          merged_syms[merged_cnt].name_len = resolved_len;
          ++merged_cnt;
        }
      }
    }

    if (merged_syms && merged_cnt > base_addr_cnt) {
      TilSymbolTable* til_copy = hex::arena_alloc_zeroed<TilSymbolTable>(scratch_arena, 1u);
      if (!til_copy) {
        out->status = HEX_ERR_OOM;
        out->failed_stage = IRV2_OOM;
        return HEX_ERR_OOM;
      }
      if (in.til_syms) {
        *til_copy = *in.til_syms;
      }
      til_copy->addr_syms = merged_syms;
      til_copy->addr_sym_count = merged_cnt;
      effective_til = til_copy;
    }

    meta_count = build_type_call_site_meta(table, callee_names, metas, table.count, callee_name_lens, table.count);
    for (uint32_t i = 0u; i < meta_count; ++i) {
      const SsaCallSite& s = table.sites[i];
      if (!s.has_proto) continue;
      IrCallSiteMeta& m = metas[i];
      m.has_abi_args = s.has_arg_proto() ? 1u : 0u;
      m.has_abi_ret = 1u;
      m.ret_kind = static_cast<uint8_t>(s.abi.ret.kind);
      const uint8_t rcnt = s.ret_value_count < kIrCallMaxPieces
                               ? static_cast<uint8_t>(s.ret_value_count)
                               : static_cast<uint8_t>(kIrCallMaxPieces);
      m.ret_value_count = rcnt;
      for (uint8_t p = 0u; p < rcnt; ++p) {
        m.ret_value_ids[p] = s.ret_value_ids[p];
      }
      m.sret_value_id = s.sret_value_id;
      for (uint32_t a = 0u; a < m.arg_count && a < HEX_TIL1_MAX_ARITY; ++a) {
        const uint8_t pc = s.abi.args[a].reg_count < kIrCallMaxPieces
                               ? s.abi.args[a].reg_count
                               : static_cast<uint8_t>(kIrCallMaxPieces);
        m.arg_piece_counts[a] = pc;
        for (uint8_t p = 0u; p < pc; ++p) {
          m.arg_piece_ssa_ids[a][p] = s.arg_piece_value_ids[a][p];
        }
      }
    }
  }

  if (!consume_stage_budget(in.budget, fn.num_insts > 0u ? fn.num_insts : 1u, out)) {
    return HEX_ERR_RESOURCE_LIMIT;
  }

  // (5) Propagate SSA types (HEX_ERR_RESOURCE_LIMIT continues with partial types).
  TypeEnv* env = in.type_env;
  if (!env) {
    env = hex::arena_alloc_zeroed<TypeEnv>(scratch_arena, 1u);
    if (!env) {
      out->status = HEX_ERR_OOM;
      out->failed_stage = IRV2_OOM;
      return HEX_ERR_OOM;
    }
    env->reset();
  }
  if (in.user_ctx && !env->user_ctx) {
    env->attach_user_context(in.user_ctx);
  }
  if (in.til && !env->has_til()) {
    env->attach_til(*in.til);
  } else if (!in.til && !in.type_env && !env->has_til()) {
    env->attach_active_til();
  }

  TypePropConfig type_cfg{};
  type_cfg.call_sites = metas;
  type_cfg.call_site_count = meta_count;
  type_cfg.abi_variant = in.abi_variant;
  if (in.budget && in.budget->max_steps > 0u) {
    const uint32_t rem = budget_remaining_steps(in.budget);
    if (rem > 0u && rem < type_cfg.work_budget) {
      type_cfg.work_budget = rem;
    }
  }

  IrTypeMap types{};
  TypePropStats type_stats{};
  // Borrow the automatic summary for this solve only. Restore the
  // caller's sink even on error, preserving any explicit input summaries.
  auto* sink = env->layouts;
  if (root_ctx.mapped && in.callee_code && table.count == 1u &&
      (!sink || (!sink->callees && !sink->callee_count))) {
    const size_t mark = scratch_arena.used();
    auto* automatic = hex::arena_alloc_zeroed<SsaLayoutAnalysis>(scratch_arena, 1u);
    auto* leaf = scratch_arena.alloc<SsaDataLayout>(1u);
    auto* gp_types = hex::arena_alloc_zeroed<IrType>(scratch_arena, 8u);
    if (automatic && leaf && gp_types &&
        mapped_leaf_layout(in, fn, table, scratch_arena, *leaf, gp_types)) {
      automatic->callees = leaf;
      automatic->callee_count = 1u;
      automatic->direct_gp_types = gp_types;
      env->layouts = automatic;
    } else {
      scratch_arena.restore(mark);
    }
  }
  const HexStatus type_st =
      propagate_ssa_types(fn, *env, scratch_arena, scratch_arena, &types, &type_cfg, &type_stats);
  if (sink && env->layouts != sink) sink->result = env->layouts->result;
  env->layouts = sink;
  if (type_st != HEX_OK && type_st != HEX_ERR_RESOURCE_LIMIT) {
    out->status = type_st;
    out->failed_stage = (type_st == HEX_ERR_OOM) ? IRV2_OOM : IRV2_TYPES;
    return type_st;
  }

  if (fn.ret_is_fp && fn.has_ret_val && fn.ret_width == 0u) {
    // The SSA roots are already live. Do not let a polymorphic zero (or a
    // PHI constraint derived from it) invent a double signature.
    auto scalar_width = [](const IrType& ty) -> uint8_t {
      if (ty.ptr_depth != 0u) return 0u;
      if (ty.kind == TypeKind::FLOAT && ty.bit_width == 32u) return 32u;
      if (ty.kind == TypeKind::DOUBLE && ty.bit_width == 64u) return 64u;
      return 0u;
    };
    uint32_t entry = kNoVal;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      const IrInst& p = fn.insts[i];
      if (!p.dead && p.op == OP_PARAM && p.reg_class == REG_CLASS_VEC && p.imm == 0ULL) {
        entry = i;
        break;
      }
    }
    // A live entry v0 can be used for an unrelated side effect. Only use
    // its width when it actually reaches a return root through COPY/PHI.
    // This walk is bounded exactly as in SSA return recovery.
    bool returns_entry = false;
    bool roots_valid = true;
    bool saw_zero = false;
    for (uint32_t b = 0u; roots_valid && b < fn.num_blocks; ++b) {
      if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
      uint32_t defs[128] = {fn.terms[b].val};
      uint32_t count = 1u;
      for (uint32_t j = 0u; roots_valid && j < count; ++j) {
        const uint32_t id = defs[j];
        if (id >= fn.num_insts) { roots_valid = false; break; }
        const IrInst& def = fn.insts[id];
        if (id == entry) { returns_entry = true; continue; }
        if (def.op == OP_FP_MOV && def.subop == FP_MOV_IMM &&
            def.imm == 0ULL && def.vec_arrangement == ARR_1D) {
          saw_zero = true;
          continue;
        }
        if (def.op != OP_PHI && def.op != OP_COPY) { roots_valid = false; break; }
        if (def.op == OP_PHI &&
            (def.phi_off > fn.num_phi_args || def.phi_cnt > fn.num_phi_args - def.phi_off)) {
          roots_valid = false;
          break;
        }
        const uint32_t n = def.op == OP_PHI ? def.phi_cnt : 1u;
        for (uint32_t k = 0u; k < n; ++k) {
          const uint32_t incoming = def.op == OP_PHI ? fn.phi_args[def.phi_off + k].val : def.src0;
          uint32_t seen = 0u;
          while (seen < count && defs[seen] != incoming) ++seen;
          if (seen == count) {
            if (count == sizeof(defs) / sizeof(defs[0])) { roots_valid = false; break; }
            defs[count++] = incoming;
          }
        }
      }
    }
    // D8-R3-001 (test_ir_decompile_native): MOVI D0,#0 has no intrinsic
    // precision. Use the target long double width in both consistency checks.
    uint8_t declared_width = 0u;
    IrType declared{};
    if (env->user_ctx && env->user_ctx->has_ret_type()) {
      declared = parse_c_type(env->user_ctx->ret_type, env->user_ctx->ret_type_len,
                              arm64_long_double_bits(in.abi_variant));
      declared_width = scalar_width(declared);
    } else {
      for (uint32_t h = 0u; h < env->abi_hint_count; ++h) {
        const auto& hint = env->abi_hints[h];
        if (hint.is_return != 0u && !hint.type.is_unknown()) {
          declared_width = scalar_width(hint.type);
          break;
        }
      }
    }
    const uint8_t width = returns_entry ? scalar_width(types.type_of(entry)) : declared_width;
    bool consistent = roots_valid && saw_zero && width != 0u;
    bool independent = returns_entry
        ? static_cast<uint8_t>(types.source_of(entry)) >= static_cast<uint8_t>(TypeSource::ABI)
        : declared_width != 0u;
    // Check explicit return metadata as well as the inferred parameter type.
    if (env->user_ctx && env->user_ctx->has_ret_type()) {
      if (!declared.is_unknown() && declared_width != width) consistent = false;
    } else {
      for (uint32_t h = 0u; h < env->abi_hint_count; ++h) {
        const auto& hint = env->abi_hints[h];
        if (hint.is_return != 0u && !hint.type.is_unknown()) {
          if (scalar_width(hint.type) != width) consistent = false;
          break;
        }
      }
    }
    // An actual scalar read of the same incoming value is independent of
    // the zero. Conflicting explicit reads cannot establish one C ABI type.
    for (uint32_t i = 0u; returns_entry && i < fn.num_insts; ++i) {
      const IrInst& u = fn.insts[i];
      if (u.dead || u.block >= fn.num_blocks || !fn.cfg.reachable_mask[u.block]) continue;
      if (u.src0 != entry && u.src1 != entry && u.src2 != entry) continue;
      uint8_t view = 0u;
      uint8_t fallback = 0u;
      switch (u.op) {
        case OP_FP_ADD: case OP_FP_SUB: case OP_FP_MUL: case OP_FP_DIV:
        case OP_FP_MADD: case OP_FP_MSUB: case OP_FP_NEG: case OP_FP_ABS:
        case OP_FP_SQRT: case OP_FP_MAX: case OP_FP_MIN: case OP_FP_MAXNM:
        case OP_FP_MINNM: case OP_FP_RINT: case OP_FP_CMP:
          view = u.vec_subview;
          fallback = u.width;
          break;
        case OP_FP_SELECT:
          if (u.src1 == entry || u.src2 == entry) { view = u.vec_subview; fallback = u.width; }
          break;
        case OP_FP_CVT:
          if (u.src0 == entry) { view = u.subop; if (u.imm == 32ULL || u.imm == 64ULL) fallback = static_cast<uint8_t>(u.imm); }
          break;
        case OP_FP_FCVTZS: case OP_FP_FCVTZU:
          if (u.src0 == entry) { view = u.vec_subview; if (u.imm == 32ULL || u.imm == 64ULL) fallback = static_cast<uint8_t>(u.imm); }
          break;
        case OP_FP_MOV:
          // A raw GP bit-copy may read a subview of a wider FP value.
          // Its width neither proves the ABI type nor contradicts metadata.
          if (u.src0 == entry && u.subop == FP_MOV_REG) view = u.vec_subview;
          break;
        default: break;
      }
      const uint8_t observed = view == VEC_SUB_S ? 32u : view == VEC_SUB_D ? 64u :
          (view == 0u && (fallback == 32u || fallback == 64u) ? fallback : 0u);
      if (observed != 0u) {
        independent = true;
        if (observed != width) consistent = false;
      }
    }
    // COPY/PHI graphs with only positive-zero leaves are exact at either
    // width. Do not extend that exception to graphs returning an input value:
    // a carrier-width mismatch there could corrupt nonzero/NaN payload bits.
    auto all_poly_zero = [&](uint32_t root) -> bool {
      uint32_t defs[128] = {root};
      uint32_t count = 1u;
      bool saw_leaf = false;
      for (uint32_t j = 0u; j < count; ++j) {
        const uint32_t id = defs[j];
        if (id >= fn.num_insts) return false;
        const IrInst& def = fn.insts[id];
        if (def.op == OP_FP_MOV && def.subop == FP_MOV_IMM &&
            def.imm == 0ULL && def.vec_arrangement == ARR_1D) {
          saw_leaf = true;
          continue;
        }
        if (def.op != OP_COPY && def.op != OP_PHI) return false;
        if (def.op == OP_PHI &&
            (def.phi_off > fn.num_phi_args || def.phi_cnt == 0u ||
             def.phi_cnt > fn.num_phi_args - def.phi_off)) return false;
        const uint32_t n = def.op == OP_PHI ? def.phi_cnt : 1u;
        for (uint32_t k = 0u; k < n; ++k) {
          const uint32_t incoming = def.op == OP_PHI ? fn.phi_args[def.phi_off + k].val : def.src0;
          uint32_t seen = 0u;
          while (seen < count && defs[seen] != incoming) ++seen;
          if (seen != count) continue;
          if (count == sizeof(defs) / sizeof(defs[0])) return false;
          defs[count++] = incoming;
        }
      }
      return saw_leaf;
    };
    for (uint32_t b = 0u; consistent && b < fn.num_blocks; ++b) {
      if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
      uint32_t root = fn.terms[b].val;
      for (uint32_t hop = 0u; root < fn.num_insts && hop < 64u; ++hop) {
        if (fn.insts[root].op != OP_COPY) break;
        root = fn.insts[root].src0;
      }
      if (root >= fn.num_insts) {
        consistent = false;
        break;
      }
      if (scalar_width(types.type_of(root)) != width && !all_poly_zero(root)) consistent = false;
    }
    if (!consistent || !independent) {
      out->status = HEX_ERR_UNSUPPORTED;
      out->failed_stage = IRV2_VALIDATE;
      out->loss_flags = HEX_DECOMP_LOSS_UNSUPPORTED_INSN;
      out->validate.ok = false;
      out->validate.unhandled_op_count = 1u;
      return out->status;
    }
    fn.ret_width = width;
  }

  const uint32_t struct_cost = fn.num_blocks > 0u ? fn.num_blocks : 1u;
  if (!consume_stage_budget(in.budget, struct_cost, out)) {
    return HEX_ERR_RESOURCE_LIMIT;
  }
  const uint32_t print_cost = fn.num_blocks > 0u ? fn.num_blocks : 1u;
  if (!consume_stage_budget(in.budget, print_cost, out)) {
    return HEX_ERR_RESOURCE_LIMIT;
  }

  // (6) Run IR C backend (no post-hoc text pipeline).
  uint32_t io_inst_count = fn.num_insts;
  IrCBackendInput backend_in{};
  backend_in.insts = fn.insts;
  backend_in.io_inst_count = &io_inst_count;
  backend_in.inst_cap = fn.inst_cap;
  backend_in.phi_args = fn.phi_args;
  backend_in.phi_arg_count = fn.num_phi_args;
  backend_in.call_args = fn.call_args;
  backend_in.call_arg_count = fn.num_call_args;
  backend_in.call_snaps = fn.call_snaps;
  backend_in.recursive_saved_gp_mask = fn.recursive_saved_gp_mask;
  backend_in.call_snap_count = fn.num_call_snaps;
  backend_in.block_terms = fn.terms;
  if (fn.ret_abi_ambiguous || fn.hfa_count) backend_in.fp_returns = fn.fp_returns;
  backend_in.hfa_count = fn.hfa_count;
  backend_in.ret_gp_x1 = fn.ret_gp_x1;
  backend_in.block_count = fn.num_blocks;
  backend_in.entry_block = 0u;
  backend_in.block_addrs = fn.blk_addr;
  backend_in.code_begin = fn.base_addr;
  const uint64_t code_bytes = static_cast<uint64_t>(fn.word_count) * 4ULL;
  backend_in.code_end = fn.base_addr <= UINT64_MAX - code_bytes ? fn.base_addr + code_bytes : 0ULL;
  backend_in.sel_table = root_ctx.slots;
  backend_in.user_ctx = in.user_ctx;
  backend_in.til_view = env->til_view;
  backend_in.til_syms = effective_til;
  backend_in.types = &types;
  backend_in.call_abi = &table;
  if (fn.switch_targets && fn.switch_target_counts && fn.num_blocks > 0u) {
    auto** sw_targets = scratch_arena.alloc<const StructurerSwitchTarget*>(fn.num_blocks);
    if (!sw_targets) {
      out->status = HEX_ERR_OOM;
      out->failed_stage = IRV2_OOM;
      return HEX_ERR_OOM;
    }
    for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
      const uint32_t cnt = fn.switch_target_counts[b];
      if (cnt == 0u || !fn.switch_targets[b]) {
        sw_targets[b] = nullptr;
        continue;
      }
      auto* arr = scratch_arena.alloc<StructurerSwitchTarget>(cnt);
      if (!arr) {
        out->status = HEX_ERR_OOM;
        out->failed_stage = IRV2_OOM;
        return HEX_ERR_OOM;
      }
      for (uint32_t k = 0u; k < cnt; ++k) {
        arr[k].value = fn.switch_targets[b][k].value;
        arr[k].target_block = fn.switch_targets[b][k].target_block;
      }
      sw_targets[b] = arr;
    }
    backend_in.switch_targets = sw_targets;
    backend_in.switch_target_counts = fn.switch_target_counts;
    backend_in.switch_defaults = fn.switch_defaults;
  }

  SsaReturnedStorage storage{};
  IrCBackendConfig backend_cfg{};
  backend_cfg.naming.is_swift_abi = ssa_opts.is_swift_abi;
  backend_cfg.naming.default_func_name = in.name;
  backend_cfg.naming.default_func_name_len =
      (in.name && in.name_len == 0u) ? cstr_len_bounded(in.name, kIrSymbolCap) : in.name_len;
  backend_cfg.naming.func_addr = in.base_addr;
  const char* objc_name = (in.raw_name && in.raw_name_len > 0u) ? in.raw_name : in.name;
  const uint32_t objc_name_len =
      (in.raw_name && in.raw_name_len > 0u) ? in.raw_name_len
                                            : backend_cfg.naming.default_func_name_len;
  backend_cfg.objc_swift.func_name = objc_name;
  backend_cfg.objc_swift.func_name_len = objc_name_len;
  if (in.budget && in.budget->max_steps > 0u) {
    const uint32_t rem = budget_remaining_steps(in.budget);
    if (rem > 0u && rem < backend_cfg.structurer.max_work_steps) {
      backend_cfg.structurer.max_work_steps = rem;
    }
  }

  uint32_t local_returns = 0u;
  for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
    if (fn.cfg.reachable_mask[b] && fn.terms[b].op == TERM_RET) ++local_returns;
  }
  const bool has_local_return = local_returns != 0u;
  bool has_reachable_tailcall = false;
  for (uint32_t i = 0u; i < table.count; ++i) {
    const IrInst& call = fn.insts[table.sites[i].call_inst_id];
    if (call.op == OP_TAILCALL && fn.cfg.reachable_mask[call.block]) {
      has_reachable_tailcall = true;
      break;
    }
  }
  const bool explicit_return = in.user_ctx && in.user_ctx->has_ret_type();
  CType forwarded_gp = CType::unknown();

  // REG-POINTER-FLOW (test_pointer_flow). One data-flow certifies both the returned objects
  // and the address inputs missed by the specialized proofs below.
  detail::PointerFacts facts;
  if (type_st == HEX_OK) {
    detail::PointerFlow flow(in, fn, table);
    const auto verify = [&](uint32_t i) {
      return callee_names && callee_name_lens && callee_names[i] &&
             verified_library_call(in, table.sites[i], {callee_names[i], callee_name_lens[i]});
    };
    if (!flow.run(scratch_arena, in, callee_names, callee_name_lens, verify, facts)) facts = {};
  }
  // A second result register, a competing FP result or a stronger type
  // of any returned value leaves the integer fallback in place.
  if (fn.ret_abi_ambiguous || fn.ret_gp_x1 != kNoVal || fn.hfa_count) facts.allocation = facts.pointers = false;
  for (uint32_t b = 0u; b < fn.num_blocks && (facts.allocation || facts.pointers); ++b) {
    if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET || fn.terms[b].val >= fn.num_insts) continue;
    if (types.source_of(fn.terms[b].val) > TypeSource::INFERRED) facts.allocation = facts.pointers = false;
  }

  if (fn.has_ret_val) {
    const uint8_t rw =
        (fn.ret_width == 8u || fn.ret_width == 16u || fn.ret_width == 32u || fn.ret_width == 64u)
            ? fn.ret_width
            : 64u;
    // REG-IV-S1-VEC128-RETURN: AAPCS64 returns hex_vec128_t in Q0. An
    // unsigned __int128 would be returned in X0:X1.
    backend_cfg.ret_type = fn.ret_is_fp && fn.ret_width == 128u
                               ? CType::custom(hex::StringView("hex_vec128_t", 12u), 128u)
                           : fn.ret_is_fp ? CType::f(rw)
                                        : (rw == 32u ? CType::u(32u) : CType::i(rw));
    if (!explicit_return && !fn.ret_is_fp && has_local_return) {
      // REG-MIXED-TAIL-RETURN (test_mixed_tail_returns): BL memcmp; RET
      // and B strcmp both forward signed W0. Compare the verified local
      // type with each sibling exit before committing it to the wrapper.
      forwarded_gp = forwarded_library_gp_type(in, fn, table, local_returns,
                                                callee_names, callee_name_lens);
      if (!forwarded_gp.is_known() && has_reachable_tailcall && rw == 64u) {
        forwarded_gp = preserved_library_pointer(in, fn, table, facts.allocation,
                                                  callee_names, callee_name_lens);
      }
      if (!forwarded_gp.is_known() && !has_reachable_tailcall && rw == 64u) {
        CAstBuilder ret_builder(&scratch_arena);
        bool all_ptr = true;
        bool saw_ptr = false;
        CType common_ptr = CType::unknown();
        for (uint32_t b = 0u; b < fn.num_blocks && all_ptr; ++b) {
          if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
          const uint32_t rv = fn.terms[b].val;
          if (rv == kNoVal || rv >= fn.num_insts) { all_ptr = false; break; }
          // Allow `return 0;` (NULL) alongside pointer return sites.
          if (fn.insts[rv].op == OP_CONST && fn.insts[rv].imm == 0ULL) continue;
          const IrType rt = types.type_of(rv);
          if (rt.kind == TypeKind::PTR || rt.kind == TypeKind::STRUCT_OFFSET) {
            const CType ct = ctype_from_ir_type(ret_builder, rt);
            if (!ct.is_known() || ct.ptr_depth == 0u) { all_ptr = false; break; }
            if (!saw_ptr) {
              common_ptr = ct;
              saw_ptr = true;
            } else if (!common_ptr.equals(ct)) {
              // Guard PR2-RET-CONST (PR #10061 Devin review):
              // Preserve pointee `const` when merging single-level object pointers
              // (e.g. `const uint32_t*` + `uint32_t*` -> `const uint32_t*`,
              // `const uint32_t*` + `uint64_t*` -> `const void*`). Reject disagreeing
              // multi-level pointers rather than dropping inner qualifiers.
              if (common_ptr.ptr_depth == 1u && ct.ptr_depth == 1u) {
                const bool merged_const = common_ptr.is_const || ct.is_const;
                const bool same_pointee =
                    (common_ptr.kind == ct.kind && common_ptr.width_bits == ct.width_bits &&
                     common_ptr.custom_name == ct.custom_name);
                if (same_pointee) {
                  common_ptr.is_const = merged_const;
                } else {
                  common_ptr = CType::ptr_to(CType::void_t());
                  common_ptr.is_const = merged_const;
                }
              } else {
                all_ptr = false;
              }
            }
          } else {
            all_ptr = false;
          }
        }
        if (all_ptr && saw_ptr && common_ptr.is_known()) {
          backend_cfg.ret_type = common_ptr;
        } else if (type_st == HEX_OK && returns_nullable_allocation(
                       in, fn, table, types, callee_names, callee_name_lens, storage, backend_cfg.ret_type, scratch_arena)) {
          backend_cfg.returned_pointer_stores = {storage.stores, storage.element_count};
        } else if (local_returns == 1u && type_st == HEX_OK) {
          const auto recovered = returned_storage_type(in, fn, table, types, callee_names,
                                                        callee_name_lens, storage);
          if (recovered.is_known()) {
            backend_cfg.ret_type = recovered;
            backend_cfg.returned_pointer_stores = {storage.stores, storage.element_count};
          }
        }
        if (facts.allocation && backend_cfg.ret_type.equals(CType::i(64u)))
          backend_cfg.ret_type = CType::ptr_to(CType::void_t());
      }
      if (!forwarded_gp.is_known() && !has_reachable_tailcall &&
          backend_cfg.ret_type.ptr_depth == 0u &&
          (backend_cfg.ret_type.kind == CTYPE_INT || backend_cfg.ret_type.kind == CTYPE_UINT)) {
        const CType inferred_gp = inferred_local_gp_return_type(fn, types, rw);
        // REG-W-RETURN-CARRIER (test_arm64_semantic_diff_exec_native):
        // SDIV W0,W0,W1 with -10/2 leaves X0=0x00000000fffffffb.
        // Display may hypothesize int32_t, but an executable raw result
        // converted to uint64_t would then be 0xfffffffffffffffb. Keep
        // the unsigned W carrier for inferred-only Recompile signatures.
        // Verified/explicit return prototypes are handled separately.
        if (inferred_gp.is_known() &&
            !((in.raw_gp_return_carrier || in.output_intent == IrV2OutputIntent::Recompile) &&
              rw == 32u && inferred_gp.kind == CTYPE_INT)) backend_cfg.ret_type = inferred_gp;
      }
    }
  } else {
    backend_cfg.ret_type = CType::void_t();
  }
  if (explicit_return && has_local_return) {
    const IrType declared = parse_c_type(in.user_ctx->ret_type, in.user_ctx->ret_type_len,
                                         arm64_long_double_bits(in.abi_variant));
    // A user declaration must not turn the selected architectural FP return
    // view into an implicit C numeric conversion. An unchanged D0 result
    // observed as S0 is a bit view, not a double-to-float conversion.
    // Until a matching return root is available, reject the mismatch.
    // An unresolved spelling is no evidence that the declared type is FP:
    // only admit an FP result under a known Apple FP alias of the same width,
    // and reject GP returns annotated with a known Apple FP alias.
    // SIMD vectors (TypeKind::VEC) cannot match a scalar FP/GP local return root.
    const uint32_t alias_fp_bits = declared.is_unknown()
        ? known_fp_alias_bits(in.user_ctx->ret_type, in.user_ctx->ret_type_len)
        : 0u;
    const bool declared_fp =
        (declared.ptr_depth == 0u &&
         (declared.kind == TypeKind::FLOAT || declared.kind == TypeKind::DOUBLE)) ||
        (alias_fp_bits != 0u);
    const uint32_t declared_fp_bits = alias_fp_bits != 0u ? alias_fp_bits : declared.bit_width;
    const bool declared_vec =
        declared.ptr_depth == 0u && declared.kind == TypeKind::VEC;
    const bool declared_return_bank_mismatch = !user_declares_void_return(in.user_ctx) &&
        (declared_fp
          ? (!fn.has_ret_val || !fn.ret_is_fp || declared_fp_bits != fn.ret_width)
          : (declared_vec || fn.ret_is_fp) &&
                !(user_declares_vec128_return(in.user_ctx) && fn.ret_is_fp && fn.ret_width == 128u));
    // REG-DECLARED-FP-EFFECTS (test_fp_reduction_views). An opaque
    // typedef over competing X0/S0 results would publish a GP body
    // without the FP operations. No explicit register bank was supplied.
    const bool unknown_mixed_return = fn.ret_abi_ambiguous && fn.ret_v0_computed &&
        fn.has_ret_val && !fn.ret_is_fp && declared.is_unknown() &&
        ssa_opts.explicit_ret_bank == SsaBuildOptions::ExplicitRetBank::NONE;
    if (declared_return_bank_mismatch || unknown_mixed_return) {
      out->status = HEX_ERR_UNSUPPORTED;
      out->failed_stage = IRV2_VALIDATE;
      out->loss_flags = HEX_DECOMP_LOSS_UNSUPPORTED_INSN;
      out->validate.ok = false;
      out->validate.unhandled_op_count = 1u;
      return out->status;
    }
    if (declared.bit_width == 128u &&
        (declared.kind == TypeKind::INT_N || declared.kind == TypeKind::UINT_N)) {
      // A local RET only records one SSA value. Lowering a declared wide
      // result here would silently lose the independently reaching x1.
      // A proven tail branch can forward both registers without that edge.
      out->status = HEX_ERR_UNSUPPORTED;
      out->failed_stage = IRV2_VALIDATE;
      out->loss_flags = HEX_DECOMP_LOSS_UNSUPPORTED_INSN;
      out->validate.ok = false;
      out->validate.unhandled_op_count = 1u;
      return out->status;
    }
  }
  bool unproven_tail_return = false;
  CType inferred_tail_type = CType::unknown();
  const uint32_t narrow_width = has_reachable_tailcall && explicit_return ? narrow_int_wrapper_width(in) : 0u;
  const bool known_wrapper = has_reachable_tailcall && explicit_return &&
      (narrow_width != 0u || known_scalar_wrapper_return(in));
  for (uint32_t i = 0u; i < table.count; ++i) {
    SsaCallSite& site = table.sites[i];
    const IrInst& call = fn.insts[site.call_inst_id];
    if (call.op != OP_TAILCALL || !fn.cfg.reachable_mask[call.block]) continue;
    CType type = forwarded_call_return_type(in, site, {callee_names[i], callee_name_lens[i]}, false);
    if (known_wrapper && call.subop == 0u && site.target != in.base_addr) {
      if (!type.is_known()) type = explicit_return_only_tail(in, site);
      // B performs no C conversion. Do not publish such a value as an
      // executable result when independently proven scalar types conflict.
      const bool scalar = type.ptr_depth == 0u &&
          (type.kind == CTYPE_FLOAT || type.kind == CTYPE_INT ||
           type.kind == CTYPE_UINT || type.kind == CTYPE_VOID) &&
          (narrow_width == 0u || type.kind == CTYPE_FLOAT || type.kind == CTYPE_VOID ||
           type.width_bits < narrow_width);
      if (in.output_intent == IrV2OutputIntent::Recompile && scalar &&
          !site.proto_inferred && !site.callee_inferred &&
          !explicit_tail_return_matches(in.user_ctx, type, in.abi_variant)) {
        out->status = HEX_ERR_UNSUPPORTED;
        out->failed_stage = IRV2_VALIDATE;
        out->loss_flags = HEX_DECOMP_LOSS_DROPPED_TAIL_CALL | HEX_DECOMP_LOSS_UNSUPPORTED_INSN;
        out->validate.ok = false;
        out->validate.unhandled_op_count = 1u;
        return out->status;
      }
    }
    if (!type.is_known() ||
        (explicit_return && !explicit_tail_return_matches(in.user_ctx, type, in.abi_variant) &&
         !(site.library_proto && matches_library_pointer_return(in.user_ctx, type)))) {
      unproven_tail_return = true;
    } else if (!explicit_return && has_local_return &&
               !same_return_type(forwarded_gp.is_known() ? forwarded_gp : backend_cfg.ret_type, type)) {
      unproven_tail_return = true;
    } else if (!inferred_tail_type.is_known()) {
      inferred_tail_type = type;
    } else if (!same_return_type(inferred_tail_type, type)) {
      unproven_tail_return = true;
    }
  }
  if (!unproven_tail_return && forwarded_gp.is_known()) {
    backend_cfg.ret_type = forwarded_gp;
    backend_cfg.forwards_library_gp = true;
  } else if (!explicit_return && !has_local_return &&
             !unproven_tail_return && inferred_tail_type.is_known()) {
    backend_cfg.ret_type = inferred_tail_type;
  }
  if (!explicit_return && !unproven_tail_return && table.count == 1u &&
      (forwarded_gp.is_known() || inferred_tail_type.is_known())) {
    backend_cfg.forwarded_signature = forwarded_string_signature(
        in, fn, table.sites[0], {callee_names[0], callee_name_lens[0]}, types, backend_cfg.ret_type);
    if (backend_cfg.forwarded_signature)
      backend_cfg.ret_type = backend_cfg.forwarded_signature->ret_type;
  }
  // REG-SSA-LIBRARY-INPUT. Project only proven X0..X7 input types.
  // Keep the independently selected caller return and all other slots.
  CType library_params[8]{};
  const CFuncSig library_inputs{CType::unknown(), library_params, 8u};
  if (!backend_cfg.forwarded_signature && callee_names && callee_name_lens && type_st == HEX_OK &&
      detail::library_string_inputs(in, fn, types, table, callee_names, callee_name_lens, [&](uint32_t i) -> const CFuncSig* {
        const auto& site = table.sites[i];
        const hex::StringView name{callee_names[i], callee_name_lens[i]};
        if (name.empty() || name[0] == '_') return nullptr;
        const auto result = forwarded_call_return_type(in, site, name, true);
        return result.is_known() ? library_signature(site, name, site.arg_count, result) : nullptr;
      }, library_params))
    backend_cfg.forwarded_signature = &library_inputs;
  if ((!backend_cfg.forwarded_signature || backend_cfg.forwarded_signature == &library_inputs) &&
      type_st == HEX_OK) {
    if (detail::infer_address_inputs(scratch_arena, in, fn, types, table, callee_names, callee_name_lens,
                                     library_params))
      backend_cfg.forwarded_signature = &library_inputs;
    if (detail::publish_address_inputs(fn, types, facts.inputs, library_params))
      backend_cfg.forwarded_signature = &library_inputs;
    // REG-RETURNED-INPUT (test_pointer_flow). Forwarding
    // X0 alone proves nothing. A returned input must be a pointer in
    // the recovered signature as well, on every path that returns it.
    if (facts.pointers && !explicit_return && !has_reachable_tailcall && fn.has_ret_val && !fn.ret_is_fp &&
        backend_cfg.ret_type.equals(CType::i(64u))) {
      uint8_t typed = 0u;
      for (uint32_t i = 0; i < 8u; ++i)
        if (library_params[i].ptr_depth) typed |= 1u << i;
      for (uint32_t id = 0; id < fn.num_insts; ++id) {
        const auto& p = fn.insts[id];
        if (!p.dead && p.op == OP_PARAM && p.reg_class == REG_CLASS_GP && p.imm < 8u &&
            types.type_of(id).kind == TypeKind::PTR) typed |= 1u << p.imm;
      }
      if (!(facts.returned & ~typed)) backend_cfg.ret_type = CType::ptr_to(CType::void_t());
    }
  }
  // #10201 (test_objc_dispatch_display_native): LDR X0,[X0,#8]; B
  // objc_msgSend$count has no local RET. Display the forwarded expression
  // without claiming to know the return bank. Never override a declaration
  // or turn an untyped tail into a proven return for recompilation.
  const bool display_tail = in.output_intent == IrV2OutputIntent::Display &&
      !projects_void_imp(in) && !explicit_return && !has_local_return && unproven_tail_return &&
      table.count == 1u && !table.sites[0].has_proto && !table.sites[0].ret_only_bound &&
      !table.sites[0].ret_declared && callee_names[0] &&
      !objc_msgsend_stub_selector({callee_names[0], callee_name_lens[0]}).empty();
  if (display_tail) backend_cfg.ret_type = CType::i(64u);
  // #10212 (test_objc_dispatch_display_native): BL removeAllObjects
  // leaves incidental X0 at RET. A verified void IMP must not infer a
  // result even if the optional final AST projection declines the body.
  // Only discard a call result. Leave loads and other expressions
  // for the final projection, which preserves their evaluation.
  bool void_dispatch = projects_void_imp(in) && in.fold_global_addresses &&
      in.output_intent == IrV2OutputIntent::Display && !explicit_return &&
      !(in.user_ctx && in.user_ctx->objc_c_syntax) && (has_local_return || has_reachable_tailcall);
  for (uint32_t b = 0; void_dispatch && b < fn.num_blocks; ++b) {
    if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
    const auto v = fn.terms[b].val;
    void_dispatch = v < fn.num_insts && (fn.insts[v].op == OP_CALL || fn.insts[v].op == OP_ICALL);
  }
  if (void_dispatch) backend_cfg.ret_type = CType::void_t();
  backend_cfg.printer.indent_spaces = 4u;
  backend_cfg.printer.emit_stdint_header = in.emit_stdint_header;
  backend_cfg.printer.emit_unk_extern_decls = in.emit_unk_extern_decls;
  backend_cfg.printer.emit_g_extern_decls = in.emit_unk_extern_decls;
  backend_cfg.printer.strict_int_to_ptr = in.output_intent == IrV2OutputIntent::Recompile;
  backend_cfg.display_abi_gaps = in.output_intent == IrV2OutputIntent::Display;
  backend_cfg.fold_global_addresses = in.fold_global_addresses;
  backend_cfg.display_objc_void_method = in.display_objc_void_method;
  backend_cfg.sole_renderer = in.sole_renderer;
  backend_cfg.display_elf = in.display_elf;
  backend_cfg.printer.ambiguous_return = fn.ret_abi_ambiguous;
  backend_cfg.printer.reduction_display_width = fn.ordered_fp_width;
  // REG-FP-REDUCTION-VIEWS. A headerless embedding or typed caller owns
  // its declaration. Keep the unresolved diagnostic in either case.
  if (backend_cfg.display_abi_gaps && in.emit_stdint_header && !explicit_return &&
      !in.fold_global_addresses && !ssa_opts.is_swift_abi && !table.count &&
      backend_cfg.ret_type.equals(CType::i(64u)))
    backend_cfg.printer.reduction_display_width = detail::reduction_display_width(fn);
  backend_cfg.printer.forward_stack_receiver = table.resume_stack_receiver;
  backend_cfg.printer.forward_opaque_result = opaque_result && (!joined_result || table.resume_stack_receiver);
  backend_cfg.printer.forward_joined_result = joined_result && !table.resume_stack_receiver;
  backend_cfg.printer.forward_joined_result_keep_s0 = keep_s0;
  backend_cfg.printer.group_scalar_locals = backend_cfg.display_abi_gaps && in.fold_global_addresses;
  // REG-OBJC-THUNK-FORWARD (test_objc_dispatch_display_native): the two
  // loads in a selector thunk only write X1 and X16. BR X16 forwards the
  // remaining machine inputs. Report that fact beside the sole indirect
  // call without inferring a signature from the initial selector string.
  if (backend_cfg.display_abi_gaps && in.fold_global_addresses && in.word_count == 5u &&
      table.count == 1u && !table.sites[0].has_arg_proto()) {
    const auto* w = in.words;
    backend_cfg.printer.display_forwarded_tail_inputs =
        (w[0] & 0x9f00001fu) == 0x90000001u && (w[1] & 0xffc003ffu) == 0xf9400021u &&
        (w[2] & 0x9f00001fu) == 0x90000010u && (w[3] & 0xffc003ffu) == 0xf9400210u &&
        w[4] == 0xd61f0200u;
  }
  if (display_tail) backend_cfg.printer.ambiguous_return = true;
  if (void_dispatch) backend_cfg.printer.ambiguous_return = false;
  if (backend_cfg.display_abi_gaps && in.fold_global_addresses && in.user_ctx &&
      !in.user_ctx->objc_c_syntax && in.user_ctx->objc_slot_count > in.user_ctx->selref_count)
    backend_cfg.printer.objc_slots = in.user_ctx;
  backend_cfg.printer.joined_tagged_x0 = joined_result && joined_writes.tagged_x0;
  backend_cfg.printer.joined_gp_tags = gp_literals ? &gp_tags : nullptr;
  backend_cfg.printer.restore_entry_x1_site = restore_entry_x1;
  backend_cfg.printer.joined_d_count = static_cast<uint8_t>(saved_count);
  backend_cfg.printer.joined_s_pair_offset = joined_result ? s_pair : 0u;
  backend_cfg.printer.forward_joined_result_keep_x0 =
      joined_result && joined_replaces_x0 && !table.resume_stack_receiver;
  if (in.word_count > 512u || fn.num_insts > 1024u) {
    backend_cfg.printer.max_text_bytes =
        (fn.num_insts > 8192u || in.word_count > 1024u) ? (1536u * 1024u) : (1024u * 1024u);
    backend_cfg.printer.max_linemap_entries = 32768u;
  }

  IrCBackendResult res{};
  const bool dispatch = lower_live_frame_dispatch(in, fn, table, backend_cfg, out_arena, scratch_arena, res);
  if (!dispatch)
    res = run_ir_c_backend(out_arena, scratch_arena, backend_in, backend_cfg);
  if (res.arena_oom) {
    out->status = HEX_ERR_OOM;
    out->failed_stage = IRV2_OOM;
    return HEX_ERR_OOM;
  }
  if (opaque_result &&
      (!(res.func_ast.resume_general || (joined_result && res.func_ast.resume_x8_general)) ||
       !res.func_ast.resume_sites || res.func_ast.resume_count != table.count))
    return reject_opaque();
  // REG-ARM64-DIAMOND-PAIR (test_word_diamond): the X2 read was
  // rejected before structuring. Report the ABI gap, not a CFG failure.
  if (res.unsupported_gp_return) return reject_opaque();
  if (!res.structurer.ok) {
    out->status = HEX_ERR_INTERNAL;
    out->failed_stage = IRV2_STRUCTURE;
    return HEX_ERR_INTERNAL;
  }
  if (res.printed.declaration_conflict) {
    out->status = HEX_ERR_UNSUPPORTED;
    out->failed_stage = IRV2_VALIDATE;
    out->loss_flags = HEX_DECOMP_LOSS_UNSUPPORTED_INSN;
    out->validate.ok = false;
    out->validate.unhandled_op_count = 1u;
    return HEX_ERR_UNSUPPORTED;
  }
  if (!res.printed.ok) {
    out->status = HEX_ERR_INTERNAL;
    out->failed_stage = IRV2_PRINT;
    return HEX_ERR_INTERNAL;
  }
  const IrCValidateResult val = validate_ir_v2_c_output(res, in.output_intent);
  out->validate = val;
  uint32_t loss = HEX_DECOMP_LOSS_NONE;
  // REG-RETURN-REASON (decompile-engine-field.test.mjs): the calls in
  // 0x1000923a0 leave the GP/FP return bank uncertain. Neither is an
  // unsupported instruction. Preserve independent causes on mixed inputs.
  if (fn.ret_abi_ambiguous) loss |= HEX_DECOMP_LOSS_AMBIGUOUS_RETURN;
  if (val.unhandled_op_count) loss |= HEX_DECOMP_LOSS_UNMODELED_OPERATION;
  if (val.unresolved_post_call_gp || val.unresolved_post_call_fp)
    loss |= HEX_DECOMP_LOSS_POST_CALL_VALUE;
  if (val.unresolved_jump_table) loss |= HEX_DECOMP_LOSS_JUMP_TABLE;
  if (loss) loss |= HEX_DECOMP_LOSS_UNSUPPORTED_INSN;
  // #10016, test_wp4_fp_gap_nonrecursive_and_self_arity_with_callee_in.
  // Even a known self-call can have an unresolved saved input.
  if (res.partial_call_count || res.guessed_call_count || val.annotated_arg_count) {
    loss |= HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS;
  }
  // A computed transfer emits the original BR and never synthesizes a C return.
  if (unproven_tail_return && !dispatch) loss |= HEX_DECOMP_LOSS_DROPPED_TAIL_CALL;
  if (res.printed.truncated) {
    loss |= HEX_DECOMP_LOSS_TRUNCATED;
  }
  out->uncertain_call_pc = res.uncertain_call_pc;
  out->loss_flags = loss;
  if (!val.ok) {
    // Fail closed: never hand out C that does not match the IR.
    // The rejected text stays available for diagnostics only.
    out->text = res.printed.text;
    out->text_len = res.printed.text_len;
    out->status = HEX_ERR_UNSUPPORTED;
    out->failed_stage = IRV2_VALIDATE;
    return HEX_ERR_UNSUPPORTED;
  }

  out->status = HEX_OK;
  out->failed_stage = IRV2_OK;
  out->text = res.printed.text;
  out->text_len = res.printed.text_len;
  out->linemap = res.printed.linemap;
  out->linemap_count = res.printed.linemap_count;
  out->partial_call_count = res.partial_call_count;
  out->guessed_call_count = res.guessed_call_count;
  out->unknown_type_count = type_stats.unknown_value_count;
  out->goto_count = res.structurer.num_goto;
  out->cast_count = count_casts_func(res.func_ast, scratch_arena);
  out->line_count = res.printed.line_count;
  out->user_ctx_applied = user_ctx_has_overrides(in.user_ctx);
  return HEX_OK;
}

}  // namespace hex::decompiler::ir
