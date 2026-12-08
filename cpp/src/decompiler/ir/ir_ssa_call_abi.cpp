#include "decompiler/ir/ir_ssa_call_abi.hpp"

namespace hex::decompiler::ir {

namespace {

const SsaCallRegSnapshot* find_snapshot(const SsaFunction& fn, uint32_t call_id) {
  for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
    if (fn.call_snaps[c].call_inst == call_id) return &fn.call_snaps[c];
  }
  return nullptr;
}

uint32_t snapshot_value(const SsaCallRegSnapshot* snap, hex::abi::RegRef reg) {
  if (!snap || !reg.valid()) return kNoVal;
  if (reg.bank == hex::abi::RegBank::GP) {
    return (reg.index < kCallSnapGpRegs) ? snap->gp[reg.index] : kNoVal;
  }
  if (reg.bank == hex::abi::RegBank::FP) {
    return (reg.index < kCallSnapVecRegs) ? snap->vec[reg.index] : kNoVal;
  }
  return kNoVal;
}

struct SpLoadEntry {
  uint32_t inst_id;
  int64_t lo;
  int64_t hi;
};

struct WalkScratch {
  uint32_t* stack_node = nullptr;
  uint32_t* stack_child = nullptr;
  uint32_t* stack_merged = nullptr;
  uint8_t* stack_merged_wb = nullptr;
  uint8_t* stack_merged_st = nullptr;
  uint32_t* stamp = nullptr;
  uint32_t* memo_val = nullptr;
  uint8_t* memo_wb = nullptr;
  uint32_t cap = 0u;
  uint32_t cur_stamp = 0u;

  bool init(hex::Arena& arena, uint32_t inst_count) {
    const uint32_t alloc_n = (inst_count > 0u) ? inst_count : 1u;
    stack_node = arena.alloc<uint32_t>(alloc_n + 1u);
    stack_child = arena.alloc<uint32_t>(alloc_n + 1u);
    stack_merged = arena.alloc<uint32_t>(alloc_n + 1u);
    stack_merged_wb = arena.alloc<uint8_t>(alloc_n + 1u);
    stack_merged_st = arena.alloc<uint8_t>(alloc_n + 1u);
    stamp = hex::arena_alloc_zeroed<uint32_t>(arena, alloc_n);
    memo_val = arena.alloc<uint32_t>(alloc_n);
    memo_wb = arena.alloc<uint8_t>(alloc_n);
    if (!stack_node || !stack_child || !stack_merged || !stack_merged_wb ||
        !stack_merged_st || !stamp || !memo_val || !memo_wb) {
      return false;
    }
    cap = inst_count;
    cur_stamp = 0u;
    return true;
  }

  uint32_t next_base() {
    if (cur_stamp > UINT32_MAX - 5u) {
      if (stamp && cap > 0u) hex::mem_set(stamp, 0, sizeof(uint32_t) * cap);
      cur_stamp = 0u;
    }
    const uint32_t base = cur_stamp + 1u;
    cur_stamp += 4u;
    return base;
  }
};

struct CleanWalkScratch {
  uint32_t* stack_node = nullptr;
  uint32_t* stack_child = nullptr;
  uint32_t* stamp = nullptr;
  uint32_t cap = 0u;
  uint32_t cur_stamp = 0u;

  bool init(hex::Arena& arena, uint32_t inst_count) {
    const uint32_t alloc_n = (inst_count > 0u) ? inst_count : 1u;
    stack_node = arena.alloc<uint32_t>(alloc_n + 1u);
    stack_child = arena.alloc<uint32_t>(alloc_n + 1u);
    stamp = hex::arena_alloc_zeroed<uint32_t>(arena, alloc_n);
    if (!stack_node || !stack_child || !stamp) return false;
    cap = inst_count;
    cur_stamp = 0u;
    return true;
  }

  uint32_t next_base() {
    if (cur_stamp > UINT32_MAX - 4u) {
      if (stamp && cap > 0u) hex::mem_set(stamp, 0, sizeof(uint32_t) * cap);
      cur_stamp = 0u;
    }
    const uint32_t base = cur_stamp + 1u;
    cur_stamp += 3u;
    return base;
  }
};

struct CallAbiScratch {
  SpOffsetTable sp_table;
  MemSsaScratch ms;
  MemSsaScratch ms_kill;
  MemSsaScratch ms_clean;
  WalkScratch walk;
  CleanWalkScratch clean_walk;
  SpLoadEntry* sp_loads = nullptr;
  uint32_t num_sp_loads = 0u;
  uint8_t* saved_store_flags = nullptr;
  uint8_t any_sp_escape = 1u;  // 0 only when no SP-derived value can escape
  uint8_t* can_reach_return = nullptr;
};

bool function_may_escape_sp(const SsaFunction& fn, const SpOffsetTable& sp_table,
                            const uint8_t* may_hold_sp);

bool init_call_abi_scratch(const SsaFunction& fn, hex::Arena& arena, CallAbiScratch* out) {
  if (!out) return false;
  *out = CallAbiScratch{};
  if (!compute_sp_offsets(arena, arena, fn.insts, fn.num_insts, fn.phi_args, fn.num_phi_args,
                          &out->sp_table)) {
    return false;
  }
  if (!out->ms.init(arena, fn.num_insts) ||
      !out->ms_kill.init(arena, fn.num_insts) ||
      !out->ms_clean.init(arena, fn.num_insts) ||
      !out->walk.init(arena, fn.num_insts) ||
      !out->clean_walk.init(arena, fn.num_insts)) {
    return false;
  }

  uint32_t load_cnt = 0u;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    // A machine reload proves the caller reads the slot after the call even
    // when the loaded value is unused in IR (e.g. a restore into x20). Only
    // the saved-value proof uses dead reloads, with a stricter path check.
    if (ins.dead && ins.op != OP_MEM_LOAD) continue;
    if (fn.cfg.reachable_mask && ins.block < fn.num_blocks && !fn.cfg.reachable_mask[ins.block]) {
      continue;
    }
    if (ins.op != OP_MEM_LOAD && ins.op != OP_ATOMIC_LOAD &&
        !(ins.op == OP_NEON_INTRINSIC && ins.subop == 0xFDu)) {
      continue;
    }
    if ((ins.mem_flags & IR_MEM_CALLEE_SPILL) != 0u) continue;
    if (ins.mem_bytes == 0u || ins.mem_token >= fn.num_insts) continue;
    if (!out->sp_table.has_offset(ins.src0)) continue;
    int64_t rlo = out->sp_table.offset_of(ins.src0);
    if (ins.op == OP_ATOMIC_LOAD && ins.src1 != kNoVal) {
      if (__builtin_add_overflow(rlo, static_cast<int64_t>(ins.imm), &rlo)) continue;
    }
    int64_t rhi = 0LL;
    if (__builtin_add_overflow(rlo, static_cast<int64_t>(ins.mem_bytes), &rhi)) continue;
    ++load_cnt;
  }

  out->sp_loads = arena.alloc<SpLoadEntry>(load_cnt > 0u ? load_cnt : 1u);
  if (!out->sp_loads) return false;
  out->num_sp_loads = 0u;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    // A machine reload proves the caller reads the slot after the call even
    // when the loaded value is unused in IR (e.g. a restore into x20). Only
    // the saved-value proof uses dead reloads, with a stricter path check.
    if (ins.dead && ins.op != OP_MEM_LOAD) continue;
    if (fn.cfg.reachable_mask && ins.block < fn.num_blocks && !fn.cfg.reachable_mask[ins.block]) {
      continue;
    }
    if (ins.op != OP_MEM_LOAD && ins.op != OP_ATOMIC_LOAD &&
        !(ins.op == OP_NEON_INTRINSIC && ins.subop == 0xFDu)) {
      continue;
    }
    if ((ins.mem_flags & IR_MEM_CALLEE_SPILL) != 0u) continue;
    if (ins.mem_bytes == 0u || ins.mem_token >= fn.num_insts) continue;
    if (!out->sp_table.has_offset(ins.src0)) continue;
    int64_t rlo = out->sp_table.offset_of(ins.src0);
    if (ins.op == OP_ATOMIC_LOAD && ins.src1 != kNoVal) {
      if (__builtin_add_overflow(rlo, static_cast<int64_t>(ins.imm), &rlo)) continue;
    }
    int64_t rhi = 0LL;
    if (__builtin_add_overflow(rlo, static_cast<int64_t>(ins.mem_bytes), &rhi)) continue;
    out->sp_loads[out->num_sp_loads++] = SpLoadEntry{i, rlo, rhi};
  }

  // Call snapshots record registers without making them uses, so a value a
  // callee can read may be dead in IR and absent from the SP provenance table.
  // Recompute provenance for dead values from their operands.
  {
    hex::ArenaScope sc(arena);
    const uint32_t ni = fn.num_insts;
    uint8_t* may_hold_sp = hex::arena_alloc_zeroed<uint8_t>(arena, ni > 0u ? ni : 1u);
    if (!may_hold_sp) return false;
    for (uint32_t i = 0u; i < ni; ++i) may_hold_sp[i] = out->sp_table.is_derived(i) ? 1u : 0u;
    bool changed = true;
    bool malformed = false;
    for (uint32_t pass = 0u; changed && pass <= ni; ++pass) {
      changed = false;
      for (uint32_t i = 0u; i < ni; ++i) {
        const IrInst& ins = fn.insts[i];
        if (may_hold_sp[i] || !ins.dead) continue;
        bool hit = false;
        auto in = [&](uint32_t v) { return v != kNoVal && v < ni && may_hold_sp[v] != 0u; };
        if (ins.op == OP_PHI) {
          if (!fn.phi_args || ins.phi_off > fn.num_phi_args ||
              ins.phi_cnt > fn.num_phi_args - ins.phi_off) {
            malformed = true;
            break;
          }
          for (uint32_t k = 0u; k < ins.phi_cnt && !hit; ++k) hit = in(fn.phi_args[ins.phi_off + k].val);
        } else if (ins.op != OP_MEM_LOAD && ins.op != OP_LOAD && ins.op != OP_ATOMIC_LOAD) {
          hit = in(ins.src0) || in(ins.src1) || in(ins.src2);
        }
        if (hit) {
          may_hold_sp[i] = 1u;
          changed = true;
        }
      }
      if (malformed) break;
    }
    out->any_sp_escape = (malformed || changed ||
                          function_may_escape_sp(fn, out->sp_table, may_hold_sp)) ? 1u : 0u;
  }
  // Mark every CFG block that has a path to a TERM_RET or TERM_TAILCALL exit.
  if (fn.num_blocks > 0u && fn.terms && fn.succ_off && fn.succ_dst) {
    const uint32_t nb = fn.num_blocks;
    out->can_reach_return = hex::arena_alloc_zeroed<uint8_t>(arena, nb);
    if (!out->can_reach_return) return false;
    hex::ArenaScope rev_sc(arena);
    uint32_t* pred_off = hex::arena_alloc_zeroed<uint32_t>(arena, nb + 1u);
    uint32_t* pred_cur = arena.alloc<uint32_t>(nb);
    uint32_t* q = arena.alloc<uint32_t>(nb);
    if (!pred_off || !pred_cur || !q) return false;
    for (uint32_t b = 0u; b < nb; ++b) {
      if (fn.cfg.reachable_mask && !fn.cfg.reachable_mask[b]) continue;
      for (uint32_t e = fn.succ_off[b]; e < fn.succ_off[b + 1u]; ++e) {
        const int32_t dst = fn.succ_dst[e];
        if (dst >= 0 && static_cast<uint32_t>(dst) < nb) ++pred_off[static_cast<uint32_t>(dst) + 1u];
      }
    }
    for (uint32_t b = 0u; b < nb; ++b) pred_off[b + 1u] += pred_off[b];
    const uint32_t total_edges = pred_off[nb];
    uint32_t* pred_src = arena.alloc<uint32_t>(total_edges > 0u ? total_edges : 1u);
    if (!pred_src) return false;
    for (uint32_t b = 0u; b < nb; ++b) pred_cur[b] = pred_off[b];
    for (uint32_t b = 0u; b < nb; ++b) {
      if (fn.cfg.reachable_mask && !fn.cfg.reachable_mask[b]) continue;
      for (uint32_t e = fn.succ_off[b]; e < fn.succ_off[b + 1u]; ++e) {
        const int32_t dst = fn.succ_dst[e];
        if (dst >= 0 && static_cast<uint32_t>(dst) < nb) {
          pred_src[pred_cur[static_cast<uint32_t>(dst)]++] = b;
        }
      }
    }
    uint32_t qh = 0u, qt = 0u;
    for (uint32_t b = 0u; b < nb; ++b) {
      if (fn.cfg.reachable_mask && !fn.cfg.reachable_mask[b]) continue;
      if (fn.terms[b].op == TERM_RET || fn.terms[b].op == TERM_TAILCALL) {
        out->can_reach_return[b] = 1u;
        q[qt++] = b;
      }
    }
    while (qh < qt) {
      const uint32_t cur = q[qh++];
      for (uint32_t e = pred_off[cur]; e < pred_off[cur + 1u]; ++e) {
        const uint32_t pr = pred_src[e];
        if (out->can_reach_return[pr] == 0u) {
          out->can_reach_return[pr] = 1u;
          q[qt++] = pr;
        }
      }
    }
  }

  return true;
}

// Returns true iff every non-COPY/non-PHI leaf of val is OP_CALL_CLOBBER
// (meaning a dominating call clobbered this register and no path wrote or
// forwarded an incoming OP_PARAM into it).
bool is_definitely_call_clobbered(const SsaFunction& fn, uint32_t val, MemSsaScratch& ms) {
  const uint32_t ni = fn.num_insts;
  if (val == kNoVal || val >= ni) return false;
  if (!ms.stamp || !ms.worklist || ms.cap < ni) return false;
  const uint32_t st = ms.next_stamp();
  uint32_t np = 0u;
  ms.stamp[val] = st;
  ms.worklist[np++] = val;
  bool saw_clobber = false;
  while (np != 0u) {
    const uint32_t cur = ms.worklist[--np];
    if (cur >= ni) return false;
    const IrInst& ins = fn.insts[cur];
    if (ins.op == OP_CALL_CLOBBER) {
      saw_clobber = true;
      continue;
    }
    if (ins.op == OP_COPY) {
      if (ins.src0 >= ni) return false;
      if (ms.stamp[ins.src0] != st) {
        ms.stamp[ins.src0] = st;
        ms.worklist[np++] = ins.src0;
      }
      continue;
    }
    if (ins.op == OP_PHI) {
      if (!fn.phi_args || ins.phi_cnt == 0u ||
          ins.phi_off > fn.num_phi_args || ins.phi_cnt > fn.num_phi_args - ins.phi_off) {
        return false;
      }
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        const uint32_t pv = fn.phi_args[ins.phi_off + k].val;
        if (pv >= ni) return false;
        if (ms.stamp[pv] != st) {
          ms.stamp[pv] = st;
          ms.worklist[np++] = pv;
        }
      }
      continue;
    }
    return false;
  }
  return saw_clobber;
}

// A saved register's entry value is not necessarily a prologue-only spill:
// it may be passed as an outgoing stack argument to an untyped call.
bool is_stack_store(const SpOffsetTable& sp_table, const IrInst& ins) {
  if (ins.op != OP_MEM_STORE || ins.dead ||
      (ins.mem_flags & (IR_MEM_FRAME_RECORD | IR_MEM_CALLEE_SPILL)) != 0u) {
    return false;
  }
  return sp_table.is_derived(ins.src0);
}

bool stores_saved_value(const SsaFunction& fn, const IrInst& ins, MemSsaScratch& ms) {
  const uint32_t root = ins.src1;
  const uint32_t ni = fn.num_insts;
  if (root == kNoVal || root >= ni) return false;
  if (!ms.stamp || !ms.worklist || ms.cap < ni) return true;
  const uint32_t st = ms.next_stamp();
  uint32_t sp = 0u;
  ms.stamp[root] = st;
  ms.worklist[sp++] = root;
  while (sp > 0u) {
    const uint32_t id = ms.worklist[--sp];
    const IrInst& v = fn.insts[id];
    if (v.op == OP_CALLEE_SAVED) return true;
    if (v.op == OP_COPY && v.src0 < ni) {
      if (ms.stamp[v.src0] != st) {
        ms.stamp[v.src0] = st;
        ms.worklist[sp++] = v.src0;
      }
    } else if (v.op == OP_PHI && fn.phi_args && v.phi_cnt > 0u &&
               v.phi_off <= fn.num_phi_args && v.phi_cnt <= fn.num_phi_args - v.phi_off) {
      for (uint32_t k = 0u; k < v.phi_cnt; ++k) {
        const uint32_t pv = fn.phi_args[v.phi_off + k].val;
        if (pv < ni && ms.stamp[pv] != st) {
          ms.stamp[pv] = st;
          ms.worklist[sp++] = pv;
        }
      }
    }
  }
  return false;
}

// Architectural slot of the single callee-saved register whose entry value
// the store writes, or kNoVal when the value has no single such root.
uint32_t saved_value_reg_slot(const SsaFunction& fn, const IrInst& ins, MemSsaScratch& ms) {
  const uint32_t root = ins.src1;
  const uint32_t ni = fn.num_insts;
  if (root == kNoVal || root >= ni) return kNoVal;
  if (!ms.stamp || !ms.worklist || ms.cap < ni) return kNoVal;
  const uint32_t st = ms.next_stamp();
  uint32_t sp = 0u;
  uint32_t found = kNoVal;
  ms.stamp[root] = st;
  ms.worklist[sp++] = root;
  while (sp > 0u) {
    const uint32_t id = ms.worklist[--sp];
    const IrInst& v = fn.insts[id];
    if (v.op == OP_CALLEE_SAVED) {
      if (found != kNoVal && found != v.slot) return kNoVal;
      found = v.slot;
    } else if (v.op == OP_COPY && v.src0 < ni) {
      if (ms.stamp[v.src0] != st) {
        ms.stamp[v.src0] = st;
        ms.worklist[sp++] = v.src0;
      }
    } else if (v.op == OP_PHI && fn.phi_args && v.phi_cnt > 0u &&
               v.phi_off <= fn.num_phi_args && v.phi_cnt <= fn.num_phi_args - v.phi_off) {
      for (uint32_t k = 0u; k < v.phi_cnt; ++k) {
        const uint32_t pv = fn.phi_args[v.phi_off + k].val;
        if (pv < ni && ms.stamp[pv] != st) {
          ms.stamp[pv] = st;
          ms.worklist[sp++] = pv;
        }
      }
    } else {
      return kNoVal;
    }
  }
  return found;
}

// Architectural destination slot of a stack reload, decoded from the
// machine instruction. A pair load picks the half by lift order.
uint32_t sp_load_dest_slot(const SsaFunction& fn, const SpLoadEntry& rd) {
  const IrInst& ins = fn.insts[rd.inst_id];
  if (!fn.dec || ins.pc < fn.base_addr) return kNoVal;
  const uint64_t diff = ins.pc - fn.base_addr;
  if ((diff & 3ULL) != 0ULL || (diff >> 2u) >= fn.word_count) return kNoVal;
  const DecInsn& d = fn.dec[diff >> 2u];
  uint8_t reg = 0u;
  if (d.kind == DEC_MEM_LOAD) {
    reg = d.rd;
  } else if (d.kind == DEC_LDP) {
    // The lifter emits the Rt load first and the Rt2 load right after it,
    // at the same pc; dead halves stay in place, so adjacency is reliable.
    const auto same_pair = [&](uint32_t id) -> bool {
      return id < fn.num_insts && fn.insts[id].op == OP_MEM_LOAD && fn.insts[id].pc == ins.pc;
    };
    const bool prev = rd.inst_id > 0u && same_pair(rd.inst_id - 1u);
    const bool next = same_pair(rd.inst_id + 1u);
    if (prev == next) return kNoVal;
    reg = next ? d.rd : d.rm;
  } else {
    return kNoVal;
  }
  return ((d.flags & DEC_FLAG_FP_SIMD) != 0u) ? reg_slot_vec(reg) : reg_slot_gp(reg);
}

// Existential clean-path proof for a reload that is dead in IR: some
// memory-SSA path from the reload's token reaches the call without a store
// that covers the range. Unlike memory_store_may_reach_fast, dead writers
// (e.g. stores removed because only this dead reload read them) block the
// path instead of being assumed to reach, so a removed write cannot fake the
// proof. Dead memory PHIs and COPYs write nothing and are traversed.
template <typename ResolveOffset>
bool dead_reload_reads_call_memory(const SsaFunction& fn, uint32_t token, uint32_t call_id,
                                   int64_t lo, int64_t hi, ResolveOffset&& resolve_offset,
                                   MemSsaScratch& ms) {
  const uint32_t ni = fn.num_insts;
  if (token >= ni || call_id >= ni) return false;
  if (!ms.stamp || !ms.worklist || ms.cap < ni) return false;
  const uint32_t st = ms.next_stamp();
  uint32_t np = 0u;
  ms.stamp[token] = st;
  ms.worklist[np++] = token;
  auto push = [&](uint32_t next) {
    if (next < ni && ms.stamp[next] != st) {
      ms.stamp[next] = st;
      ms.worklist[np++] = next;
    }
  };
  while (np != 0u) {
    const uint32_t id = ms.worklist[--np];
    if (id == call_id) return true;
    const IrInst& ins = fn.insts[id];
    // A dead PHI or COPY only merges or forwards tokens and writes nothing;
    // any other dead node may be a removed write and ends the path.
    if (ins.dead && ins.op != OP_PHI && ins.op != OP_COPY) continue;
    if (ins.op == OP_COPY) {
      push(ins.src0);
    } else if (ins.op == OP_PHI) {
      if (!fn.phi_args || ins.phi_cnt == 0u || ins.phi_off > fn.num_phi_args ||
          ins.phi_cnt > fn.num_phi_args - ins.phi_off) {
        continue;
      }
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) push(fn.phi_args[ins.phi_off + k].val);
    } else {
      // Same traversal as memory_store_may_reach_fast: only a resolved store
      // that covers the range ends the path.
      if (ins.op == OP_MEM_STORE && ins.mem_bytes != 0u) {
        int64_t start = 0LL, end = 0LL;
        if (resolve_offset(ins.src0, &start) && start <= lo &&
            !__builtin_add_overflow(start, static_cast<int64_t>(ins.mem_bytes), &end) &&
            end >= hi) {
          continue;
        }
      }
      push(ins.mem_token);
    }
  }
  return false;
}

// True unless no SP-derived value can reach code outside this function:
// not as a call argument, not in any x0..x28 or v0..v7 register visible to a
// callee, not stored to memory, not returned, and not consumed by an operation
// whose result stops being tracked as SP-derived. Offsets are deliberately
// ignored: an escaped pointer gives no bound on how far the callee may index
// from it, backwards included. x29 (the frame-record chain) and x30 are not
// argument registers, and SP itself is how every callee addresses its own
// stack arguments, so neither counts as an escape here.
bool function_may_escape_sp(const SsaFunction& fn, const SpOffsetTable& sp_table,
                            const uint8_t* may_hold_sp) {
  const uint32_t ni = fn.num_insts;
  const uint32_t nb = fn.num_blocks;
  auto derived = [&](uint32_t v) {
    return v != kNoVal && v < ni && (sp_table.is_derived(v) || may_hold_sp[v] != 0u);
  };
  for (uint32_t i = 0u; i < ni; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead || (fn.cfg.reachable_mask && ins.block < nb && !fn.cfg.reachable_mask[ins.block])) {
      continue;
    }
    if (ins.call_arg_cnt > 0u) {
      if (!fn.call_args || ins.call_arg_off > fn.num_call_args ||
          ins.call_arg_cnt > fn.num_call_args - ins.call_arg_off) {
        return true;
      }
      for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
        if (derived(fn.call_args[ins.call_arg_off + k])) return true;
      }
    }
    if (ins.op == OP_PHI) {
      if (sp_table.is_derived(i)) continue;
      if (!fn.phi_args || ins.phi_off > fn.num_phi_args ||
          ins.phi_cnt > fn.num_phi_args - ins.phi_off) {
        return true;
      }
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        if (derived(fn.phi_args[ins.phi_off + k].val)) return true;
      }
      continue;
    }
    const uint32_t srcs[3] = {ins.src0, ins.src1, ins.src2};
    for (uint32_t k = 0u; k < 3u; ++k) {
      const uint32_t s = srcs[k];
      if (!derived(s)) continue;
      const bool address_use =
          k == 0u && (ins.op == OP_MEM_LOAD || ins.op == OP_LOAD || ins.op == OP_ATOMIC_LOAD ||
                      ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE ||
                      ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS);
      const bool flag_use = ins.op == OP_FLAG_SUB || ins.op == OP_FLAG_ADD ||
                            ins.op == OP_FLAG_TST || ins.op == OP_FLAG_CCMP;
      const bool value_store = ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE ||
                               ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS ||
                               ins.op == OP_NEON_INTRINSIC;
      if (address_use && s != ins.src1 && s != ins.src2) continue;
      if (flag_use) continue;
      // The result keeps the SP provenance, so its own uses are checked.
      if (!value_store && ins.op != OP_CALL && ins.op != OP_ICALL && ins.op != OP_TAILCALL &&
          sp_table.is_derived(i)) {
        continue;
      }
      return true;
    }
  }
  for (uint32_t b = 0u; b < nb && fn.terms; ++b) {
    if (fn.cfg.reachable_mask && !fn.cfg.reachable_mask[b]) continue;
    if (fn.terms[b].op == TERM_RET && derived(fn.terms[b].val)) return true;
  }
  for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
    if (!fn.call_snaps) return true;
    const SsaCallRegSnapshot& sn = fn.call_snaps[c];
    if (sn.call_inst >= ni) continue;
    const IrInst& ci = fn.insts[sn.call_inst];
    if (ci.dead || (fn.cfg.reachable_mask && ci.block < nb && !fn.cfg.reachable_mask[ci.block])) {
      continue;
    }
    for (uint32_t r = 0u; r <= 28u && r < kCallSnapGpRegs; ++r) {
      if (derived(sn.gp[r])) return true;
    }
    for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) {
      if (derived(sn.vec[v])) return true;
    }
  }
  return false;
}

// Guard (PR #10016, regression test_ir_ssa_call_abi_native
// test_sp_escape_select_and_cold_noreturn_saves 7b-7e): a cold noreturn call
// after `stp x19, x20, [sp, #16]` with [sp, #0..7] never written has no stack
// arguments (7b, expected known); a byte store to [sp] (7c) or an escaped
// stack pointer (7d, 7e) keeps it unknown.
// Whether any write may have initialized [sp, #0..7) at the call, the first
// byte of any stack-passed argument (AAPCS64 and Darwin both allocate stack
// arguments upward from SP, starting at offset 0). Every SP-addressed write
// on an incoming memory path counts, whatever its flags. Writes through other
// pointers, and other calls, count whenever an SP-derived value escapes.
bool first_stack_arg_slot_may_be_written(const SsaFunction& fn, const IrInst& call,
                                         uint32_t snap_sp, CallAbiScratch& scratch) {
  const uint32_t ni = fn.num_insts;
  if (call.mem_token >= ni || snap_sp >= ni) return true;
  // The bytes must lie wholly inside this function's own frame. At or above
  // the entry SP they belong to the caller (incoming stack arguments, which a
  // sibling call may forward unchanged), so "not written here" proves nothing.
  if (!scratch.sp_table.has_offset(snap_sp) || scratch.sp_table.offset_of(snap_sp) > -8LL) {
    return true;
  }
  MemSsaScratch& walk = scratch.ms_clean;
  if (!walk.stamp || !walk.worklist || walk.cap < ni) return true;
  const bool escaped = scratch.any_sp_escape != 0u;
  auto sp_rel = [&](uint32_t addr, int64_t* out_off) -> bool {
    return scratch.sp_table.relative_offset(fn.insts, addr, snap_sp, out_off);
  };
  const uint32_t st = walk.next_stamp();
  uint32_t np = 0u;
  walk.stamp[call.mem_token] = st;
  walk.worklist[np++] = call.mem_token;
  while (np != 0u) {
    const uint32_t id = walk.worklist[--np];
    if (id >= ni) return true;
    const IrInst& v = fn.insts[id];
    if (v.dead) return true;
    if (v.op == OP_PARAM && v.reg_class == REG_CLASS_MEM) continue;
    const bool store = v.op == OP_MEM_STORE || v.op == OP_ATOMIC_STORE ||
                       v.op == OP_ATOMIC_RMW || v.op == OP_ATOMIC_CAS;
    if (store) {
      if (scratch.sp_table.is_derived(v.src0)) {
        int64_t off = 0LL, end = 0LL;
        if (v.mem_bytes == 0u || !sp_rel(v.src0, &off) ||
            __builtin_add_overflow(off, static_cast<int64_t>(v.mem_bytes), &end)) {
          return true;
        }
        if (v.op != OP_MEM_STORE && end > 0LL && off < 8LL) return true;
        if (end > 0LL && off < 8LL &&
            memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args,
                                        call.mem_token, id, off < 0LL ? 0LL : off,
                                        end < 8LL ? end : 8LL, sp_rel, scratch.ms_kill)) {
          return true;
        }
      } else if (escaped) {
        return true;
      }
    } else if (v.op == OP_CALL || v.op == OP_ICALL || v.op == OP_TAILCALL) {
      if (escaped) return true;
    } else if (v.op != OP_PHI && v.op != OP_COPY && v.op != OP_MEM_LOAD && v.op != OP_LOAD &&
               v.op != OP_ATOMIC_LOAD && v.op != OP_EXCLUSIVE_CLEAR) {
      // NEON stores, system intrinsics and anything unclassified.
      return true;
    }
    if (v.op == OP_PHI) {
      if (!fn.phi_args || !v.phi_cnt || v.phi_off > fn.num_phi_args ||
          v.phi_cnt > fn.num_phi_args - v.phi_off) {
        return true;
      }
      for (uint32_t k = 0u; k < v.phi_cnt; ++k) {
        const uint32_t pv = fn.phi_args[v.phi_off + k].val;
        if (pv >= ni) return true;
        if (walk.stamp[pv] != st) {
          walk.stamp[pv] = st;
          walk.worklist[np++] = pv;
        }
      }
    } else {
      const uint32_t next = (v.op == OP_COPY) ? v.src0 : v.mem_token;
      if (next >= ni) return true;
      if (walk.stamp[next] != st) {
        walk.stamp[next] = st;
        walk.worklist[np++] = next;
      }
    }
  }
  return false;
}

// Inspect the actual incoming memory SSA graph, not instruction order.
// Missing snapshots or malformed tokens cannot prove that a potentially
// observable stack argument is absent.
bool unknown_stack_args_may_read_store(const SsaFunction& fn, uint32_t call_inst_id,
                                        const SsaCallRegSnapshot* snap, bool check_all_stores,
                                        hex::abi::Arm64AbiVariant variant,
                                        CallAbiScratch& scratch) {
  const uint32_t ni = fn.num_insts;
  if (call_inst_id >= ni || !snap || snap->sp >= ni) return true;
  const IrInst& call = fn.insts[call_inst_id];
  if (call.mem_token >= ni) return true;
  if (!scratch.ms.stamp || !scratch.ms.worklist || scratch.ms.cap < ni) return true;

  auto sp_rel_lambda = [&](uint32_t addr, int64_t* out_off) -> bool {
    return scratch.sp_table.relative_offset(fn.insts, addr, snap->sp, out_off);
  };
  auto entry_sp_lambda = [&](uint32_t addr, int64_t* out_off) -> bool {
    if (!scratch.sp_table.has_offset(addr)) return false;
    if (out_off) *out_off = scratch.sp_table.offset_of(addr);
    return true;
  };

  // On a returning non-tail call, if the caller's own epilogue-restored frame
  // record (x29/x30) occupies [sp, #0..7] and reaches the call, the caller
  // allocated no outgoing stack argument area below its frame record, so
  // ordinary stores at off >= 16 are caller locals rather than stack args.
  bool returning_frame_record_at_sp0 = false;
  if (call.op != OP_TAILCALL && scratch.can_reach_return &&
      call.block < fn.num_blocks && scratch.can_reach_return[call.block] != 0u) {
    for (uint32_t fid = 0u; fid < ni; ++fid) {
      const IrInst& fv = fn.insts[fid];
      if (fv.dead || fv.op != OP_MEM_STORE) continue;
      if ((fv.mem_flags & IR_MEM_FRAME_RECORD) == 0u ||
          (fv.mem_flags & IR_MEM_CALLEE_SPILL) == 0u) continue;
      if (!scratch.sp_table.is_derived(fv.src0) || fv.mem_bytes == 0u) continue;
      int64_t foff = 0LL, fend = 0LL;
      if (!scratch.sp_table.relative_offset(fn.insts, fv.src0, snap->sp, &foff) ||
          __builtin_add_overflow(foff, static_cast<int64_t>(fv.mem_bytes), &fend)) {
        continue;
      }
      if (foff <= 0LL && fend >= 8LL &&
          memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args,
                                      call.mem_token, fid, 0LL, 8LL,
                                      sp_rel_lambda, scratch.ms_kill)) {
        returning_frame_record_at_sp0 = true;
        break;
      }
    }
  }

  const uint32_t st = scratch.ms.next_stamp();
  uint32_t np = 0u;
  scratch.ms.stamp[call.mem_token] = st;
  scratch.ms.worklist[np++] = call.mem_token;

  while (np != 0u) {
    const uint32_t id = scratch.ms.worklist[--np];
    if (id >= ni) return true;
    const IrInst& v = fn.insts[id];
    if (v.dead) return true;
    if (v.op == OP_PARAM && v.reg_class == REG_CLASS_MEM) continue;
    // F-03: Under Darwin ARM64 / Swift, anonymous variadic arguments start at
    // [sp, #0..]. On a cold non-returning call, even a store marked
    // IR_MEM_FRAME_RECORD or IR_MEM_CALLEE_SPILL that occupies [sp, #0..7] is
    // live in memory and not restored on this path, so fail closed.
    const bool darwin_cold_noreturn =
        (variant == hex::abi::Arm64AbiVariant::DARWIN_ARM64 ||
         variant == hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64) &&
        call.op != OP_TAILCALL && scratch.can_reach_return &&
        call.block < fn.num_blocks && scratch.can_reach_return[call.block] == 0u;
    if (darwin_cold_noreturn && v.op == OP_MEM_STORE && !v.dead &&
        (v.mem_flags & (IR_MEM_FRAME_RECORD | IR_MEM_CALLEE_SPILL)) != 0u &&
        scratch.sp_table.is_derived(v.src0)) {
      int64_t foff = 0LL, fend = 0LL;
      if (v.mem_bytes == 0u ||
          !scratch.sp_table.relative_offset(fn.insts, v.src0, snap->sp, &foff) ||
          __builtin_add_overflow(foff, static_cast<int64_t>(v.mem_bytes), &fend)) {
        return true;
      }
      if (fend > 0LL && foff < 8LL &&
          memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args,
                                      call.mem_token, id, (foff < 0LL) ? 0LL : foff,
                                      (fend < 8LL) ? fend : 8LL,
                                      sp_rel_lambda, scratch.ms_kill)) {
        return true;
      }
    }
    if (is_stack_store(scratch.sp_table, v)) {
      const bool saved_value = scratch.saved_store_flags
          ? (scratch.saved_store_flags[id] != 0u)
          : stores_saved_value(fn, v, scratch.ms_kill);
      if (check_all_stores || saved_value) {
      int64_t off = 0LL, end = 0LL;
      if (v.mem_bytes == 0u ||
          !scratch.sp_table.relative_offset(fn.insts, v.src0, snap->sp, &off) ||
          __builtin_add_overflow(off, static_cast<int64_t>(v.mem_bytes), &end)) {
        return true;
      }
      // F-02: Inspect all reaching stack stores with end > 0 (including ordinary
      // stores at off >= 8, e.g. 2nd stack word with uninitialized padding at [sp, #0]),
      // unless a live epilogue-restored frame record occupies [sp, #0..7] on a
      // returning call (in which case ordinary stores above [sp, #0..15] are locals).
      if (end > 0LL && (saved_value || !returning_frame_record_at_sp0 || off < 16LL)) {
        if (memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args,
                                        call.mem_token, id, (off < 0LL) ? 0LL : off, end,
                                        sp_rel_lambda, scratch.ms_kill)) {
          // A saved callee-saved value is not automatically an outgoing
          // argument. AAPCS64 lets a callee overwrite its stack arguments,
          // so a slot the caller reloads in full after the call cannot be one.
          // Saved values need that full reload; locals keep the overlap rule.
          const uint32_t saved_slot =
              saved_value ? saved_value_reg_slot(fn, v, scratch.ms_kill) : kNoVal;

          // Distinguish caller-owned slots from outgoing args.
          bool proven_local = false;
          int64_t entry_lo = 0LL, entry_hi = 0LL;
          if (scratch.sp_table.has_offset(v.src0)) {
            entry_lo = scratch.sp_table.offset_of(v.src0);
            if (!__builtin_add_overflow(entry_lo, static_cast<int64_t>(v.mem_bytes), &entry_hi) &&
                entry_hi <= 0LL) {
              // A pointer argument may alias an outgoing stack argument at
              // the same address. Without a prototype it is not proof of locality.
              // (L-after): caller reloads overlapping bytes after the call cleanly.
              if (!proven_local && scratch.num_sp_loads > 0u) {
                for (uint32_t li = 0u; li < scratch.num_sp_loads; ++li) {
                  const SpLoadEntry& rd = scratch.sp_loads[li];
                  if (rd.hi <= entry_lo || rd.lo >= entry_hi) continue;
                  // A saved value needs an exact restore-shaped reload of the
                  // slot, not the frame record or a wider/narrower read.
                  if (saved_value &&
                      (saved_slot == kNoVal || rd.lo != entry_lo || rd.hi != entry_hi ||
                       (fn.insts[rd.inst_id].mem_flags & IR_MEM_FRAME_RECORD) != 0u ||
                       sp_load_dest_slot(fn, rd) != saved_slot)) {
                    continue;
                  }
                  const int64_t ov_lo = (rd.lo > entry_lo) ? rd.lo : entry_lo;
                  const int64_t ov_hi = (rd.hi < entry_hi) ? rd.hi : entry_hi;
                  const IrInst& r_ins = fn.insts[rd.inst_id];
                  if (r_ins.mem_token >= ni) continue;
                  if (r_ins.dead &&
                      (!saved_value ||
                       !dead_reload_reads_call_memory(fn, r_ins.mem_token, call_inst_id, ov_lo,
                                                      ov_hi, entry_sp_lambda, scratch.ms_kill))) {
                    continue;
                  }
                  if (memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args,
                                                  call.mem_token, id, ov_lo, ov_hi,
                                                  entry_sp_lambda, scratch.ms_kill) &&
                      memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args,
                                                  r_ins.mem_token, call_inst_id, ov_lo, ov_hi,
                                                  entry_sp_lambda, scratch.ms_kill)) {
                    proven_local = true;
                    break;
                  }
                }
              }
              // A reload on another (warm) path does not prove that this
              // call cannot consume the same saved words as stack arguments.
            }
          }
          // Stack arguments are allocated upward from [sp, #0]. A saved value
          // wholly above the first eight bytes can only be one if [sp, #0..7]
          // also holds an argument. When no write can have initialized those
          // bytes (no SP-addressed store reaches them and no SP-derived pointer
          // escapes to code that could write them), the call has no stack
          // arguments at all. This is path-local, so it also covers calls on
          // cold non-returning paths, which have no reload after them.
          if (!proven_local && saved_value && off >= 8LL &&
              !first_stack_arg_slot_may_be_written(fn, call, snap->sp, scratch)) {
            proven_local = true;
          }
          if (!proven_local) {
            return true;
          }
        }
      }
      }
    }
    if (v.op == OP_PHI) {
      if (!fn.phi_args || !v.phi_cnt || v.phi_off > fn.num_phi_args ||
          v.phi_cnt > fn.num_phi_args - v.phi_off) {
        return true;
      }
      for (uint32_t k = 0u; k < v.phi_cnt; ++k) {
        const uint32_t pv = fn.phi_args[v.phi_off + k].val;
        if (pv >= ni) return true;
        if (scratch.ms.stamp[pv] != st) {
          scratch.ms.stamp[pv] = st;
          scratch.ms.worklist[np++] = pv;
        }
      }
    } else {
      const uint32_t next = (v.op == OP_COPY) ? v.src0 : v.mem_token;
      if (next >= ni) return true;
      if (scratch.ms.stamp[next] != st) {
        scratch.ms.stamp[next] = st;
        scratch.ms.worklist[np++] = next;
      }
    }
  }
  return false;
}

uint32_t resolve_stack_arg_from_token(const SsaFunction& fn, const SpOffsetTable& sp_table,
                                      uint32_t start_tok, uint32_t snap_sp,
                                      int64_t arg_lo, int64_t arg_hi, uint32_t expected_bytes,
                                      WalkScratch& ws) {
  const uint32_t ni = fn.num_insts;
  if (start_tok >= ni || !ws.stamp || ws.cap < ni) return kNoVal;
  const uint32_t st_base = ws.next_base();
  const uint32_t st_visit = st_base;
  const uint32_t st_fail = st_base + 1u;
  const uint32_t st_val = st_base + 3u;

  uint32_t sp = 0u;
  ws.stamp[start_tok] = st_visit;
  ws.stack_node[sp] = start_tok;
  ws.stack_child[sp] = 0u;
  ws.stack_merged[sp] = kNoVal;
  ++sp;

  while (sp > 0u) {
    const uint32_t top = sp - 1u;
    const uint32_t tok = ws.stack_node[top];
    const IrInst& ins = fn.insts[tok];
    auto finish_fail = [&]() {
      ws.stamp[tok] = st_fail;
      ws.memo_val[tok] = kNoVal;
      --sp;
    };
    auto finish_val = [&](uint32_t val) {
      ws.stamp[tok] = (val == kNoVal) ? st_fail : st_val;
      ws.memo_val[tok] = val;
      --sp;
    };

    if (ins.dead != 0u || ins.op == OP_PARAM) {
      finish_fail();
      continue;
    }

    if (ins.op == OP_PHI) {
      if (ins.phi_cnt == 0u || fn.phi_args == nullptr ||
          ins.phi_off > fn.num_phi_args || ins.phi_cnt > fn.num_phi_args - ins.phi_off) {
        finish_fail();
        continue;
      }
      const uint32_t k = ws.stack_child[top];
      if (k < ins.phi_cnt) {
        const uint32_t pv = fn.phi_args[ins.phi_off + k].val;
        if (pv >= ni) {
          finish_fail();
          continue;
        }
        const uint32_t pst = ws.stamp[pv];
        if (pst == st_visit) {
          finish_fail();
          continue;
        }
        if (pst < st_base) {
          ws.stamp[pv] = st_visit;
          ws.stack_node[sp] = pv;
          ws.stack_child[sp] = 0u;
          ws.stack_merged[sp] = kNoVal;
          ++sp;
          continue;
        }
        const uint32_t bv = (pst == st_val) ? ws.memo_val[pv] : kNoVal;
        if (bv == kNoVal) {
          finish_fail();
          continue;
        }
        if (k == 0u) ws.stack_merged[top] = bv;
        else if (bv != ws.stack_merged[top]) {
          finish_fail();
          continue;
        }
        ws.stack_child[top] = k + 1u;
        continue;
      }
      finish_val(ws.stack_merged[top]);
      continue;
    }

    uint32_t next_tok = kNoVal;
    if (ins.op == OP_COPY) {
      next_tok = ins.src0;
    } else if (ins.op == OP_ATOMIC_LOAD || ins.op == OP_EXCLUSIVE_CLEAR ||
               (ins.op == OP_SYS_INTRINSIC && ins.subop == IR_SYS_MRS)) {
      next_tok = ins.mem_token;
    } else if (ins.op == OP_ATOMIC_STORE || ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS) {
      const uint32_t abytes = ins.mem_bytes;
      int64_t alo = 0LL, ahi = 0LL;
      if (abytes == 0u || !sp_table.relative_offset(fn.insts, ins.src0, snap_sp, &alo) ||
          __builtin_add_overflow(alo, static_cast<int64_t>(abytes), &ahi) ||
          !(ahi <= arg_lo || alo >= arg_hi)) {
        finish_fail();
        continue;
      }
      next_tok = ins.mem_token;
    } else if (ins.op == OP_MEM_STORE) {
      const uint32_t store_bytes = ins.mem_bytes;
      int64_t store_lo = 0LL, store_hi = 0LL;
      if (store_bytes == 0u || !sp_table.relative_offset(fn.insts, ins.src0, snap_sp, &store_lo) ||
          __builtin_add_overflow(store_lo, static_cast<int64_t>(store_bytes), &store_hi)) {
        finish_fail();
        continue;
      }
      if (store_hi <= arg_lo || store_lo >= arg_hi) {
        next_tok = ins.mem_token;
      } else if (store_lo == arg_lo && store_bytes == expected_bytes) {
        finish_val(ins.src1);
        continue;
      } else {
        finish_fail();
        continue;
      }
    } else {
      finish_fail();
      continue;
    }

    if (next_tok >= ni) {
      finish_fail();
      continue;
    }
    const uint32_t nst = ws.stamp[next_tok];
    if (nst == st_visit) {
      finish_fail();
      continue;
    }
    if (nst < st_base) {
      ws.stamp[next_tok] = st_visit;
      ws.stack_node[sp] = next_tok;
      ws.stack_child[sp] = 0u;
      ws.stack_merged[sp] = kNoVal;
      ++sp;
      continue;
    }
    finish_val((nst == st_val) ? ws.memo_val[next_tok] : kNoVal);
  }

  return (ws.stamp[start_tok] == st_val) ? ws.memo_val[start_tok] : kNoVal;
}

bool is_range_clean_unwritten_from_token(const SsaFunction& fn, const SpOffsetTable& sp_table,
                                         uint32_t start_tok, uint32_t snap_sp,
                                         int64_t range_lo, int64_t range_hi,
                                         CleanWalkScratch& ws) {
  const uint32_t ni = fn.num_insts;
  if (start_tok >= ni || !ws.stamp || ws.cap < ni) return false;
  const uint32_t st_base = ws.next_base();
  const uint32_t st_visit = st_base;
  const uint32_t st_false = st_base + 1u;
  const uint32_t st_true = st_base + 2u;

  uint32_t sp = 0u;
  ws.stamp[start_tok] = st_visit;
  ws.stack_node[sp] = start_tok;
  ws.stack_child[sp] = 0u;
  ++sp;

  while (sp > 0u) {
    const uint32_t top = sp - 1u;
    const uint32_t tok = ws.stack_node[top];
    const IrInst& ins = fn.insts[tok];
    auto finish_false = [&]() {
      ws.stamp[tok] = st_false;
      --sp;
    };
    auto finish_true = [&]() {
      ws.stamp[tok] = st_true;
      --sp;
    };

    if (ins.dead != 0u) {
      finish_false();
      continue;
    }
    if (ins.op == OP_PARAM) {
      finish_true();
      continue;
    }
    if (ins.op == OP_PHI) {
      if (ins.phi_cnt == 0u || fn.phi_args == nullptr ||
          ins.phi_off > fn.num_phi_args || ins.phi_cnt > fn.num_phi_args - ins.phi_off) {
        finish_false();
        continue;
      }
      const uint32_t k = ws.stack_child[top];
      if (k < ins.phi_cnt) {
        const uint32_t pv = fn.phi_args[ins.phi_off + k].val;
        if (pv >= ni) {
          finish_false();
          continue;
        }
        const uint32_t pst = ws.stamp[pv];
        if (pst == st_visit || pst == st_false) {
          finish_false();
          continue;
        }
        if (pst < st_base) {
          ws.stamp[pv] = st_visit;
          ws.stack_node[sp] = pv;
          ws.stack_child[sp] = 0u;
          ++sp;
          continue;
        }
        ws.stack_child[top] = k + 1u;
        continue;
      }
      finish_true();
      continue;
    }

    uint32_t next_tok = kNoVal;
    if (ins.op == OP_COPY) {
      next_tok = ins.src0;
    } else if (ins.op == OP_ATOMIC_LOAD || ins.op == OP_EXCLUSIVE_CLEAR ||
               (ins.op == OP_SYS_INTRINSIC && ins.subop == IR_SYS_MRS)) {
      next_tok = ins.mem_token;
    } else if (ins.op == OP_ATOMIC_STORE || ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS) {
      const uint32_t abytes = ins.mem_bytes;
      int64_t alo = 0LL, ahi = 0LL;
      if (abytes == 0u || !sp_table.relative_offset(fn.insts, ins.src0, snap_sp, &alo) ||
          __builtin_add_overflow(alo, static_cast<int64_t>(abytes), &ahi) ||
          !(ahi <= range_lo || alo >= range_hi)) {
        finish_false();
        continue;
      }
      next_tok = ins.mem_token;
    } else if (ins.op == OP_MEM_STORE) {
      const uint32_t store_bytes = ins.mem_bytes;
      int64_t store_lo = 0LL, store_hi = 0LL;
      if (store_bytes == 0u || !sp_table.relative_offset(fn.insts, ins.src0, snap_sp, &store_lo) ||
          __builtin_add_overflow(store_lo, static_cast<int64_t>(store_bytes), &store_hi) ||
          !(store_hi <= range_lo || store_lo >= range_hi)) {
        finish_false();
        continue;
      }
      next_tok = ins.mem_token;
    } else {
      finish_false();
      continue;
    }

    if (next_tok >= ni) {
      finish_false();
      continue;
    }
    const uint32_t nst = ws.stamp[next_tok];
    if (nst == st_visit || nst == st_false) {
      finish_false();
      continue;
    }
    if (nst < st_base) {
      ws.stamp[next_tok] = st_visit;
      ws.stack_node[sp] = next_tok;
      ws.stack_child[sp] = 0u;
      ++sp;
      continue;
    }
    finish_true();
  }

  return ws.stamp[start_tok] == st_true;
}

enum class DarwinSlotStatus : uint8_t {
  CLEAN_NONE = 0,
  VALUE = 1,
  AMBIGUOUS = 2,
};

struct DarwinSlotResult {
  DarwinSlotStatus status;
  uint32_t val;
  uint8_t width_bytes;
};

DarwinSlotResult resolve_darwin_variadic_slot_from_token(const SsaFunction& fn,
                                                         const SpOffsetTable& sp_table,
                                                         uint32_t start_tok, uint32_t snap_sp,
                                                         int64_t slot_lo, int64_t slot_hi,
                                                         WalkScratch& ws,
                                                         CleanWalkScratch& cws) {
  const uint32_t ni = fn.num_insts;
  if (start_tok >= ni || !ws.stamp || ws.cap < ni) {
    return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
  }
  const uint32_t st_base = ws.next_base();
  const uint32_t st_visit = st_base;
  const uint32_t st_ambig = st_base + 1u;
  const uint32_t st_clean = st_base + 2u;
  const uint32_t st_val = st_base + 3u;

  uint32_t sp = 0u;
  ws.stamp[start_tok] = st_visit;
  ws.stack_node[sp] = start_tok;
  ws.stack_child[sp] = 0u;
  ws.stack_merged[sp] = kNoVal;
  ws.stack_merged_wb[sp] = 0u;
  ws.stack_merged_st[sp] = static_cast<uint8_t>(DarwinSlotStatus::AMBIGUOUS);
  ++sp;

  while (sp > 0u) {
    const uint32_t top = sp - 1u;
    const uint32_t tok = ws.stack_node[top];
    const IrInst& ins = fn.insts[tok];
    auto finish_ambig = [&]() {
      ws.stamp[tok] = st_ambig;
      ws.memo_val[tok] = kNoVal;
      ws.memo_wb[tok] = 0u;
      --sp;
    };
    auto finish_clean = [&]() {
      ws.stamp[tok] = st_clean;
      ws.memo_val[tok] = kNoVal;
      ws.memo_wb[tok] = 0u;
      --sp;
    };
    auto finish_val = [&](uint32_t val, uint8_t wb) {
      ws.stamp[tok] = st_val;
      ws.memo_val[tok] = val;
      ws.memo_wb[tok] = wb;
      --sp;
    };

    if (ins.dead != 0u) {
      finish_ambig();
      continue;
    }
    if (ins.op == OP_PARAM || ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) {
      finish_clean();
      continue;
    }

    if (ins.op == OP_PHI) {
      if (ins.phi_cnt == 0u || fn.phi_args == nullptr ||
          ins.phi_off > fn.num_phi_args || ins.phi_cnt > fn.num_phi_args - ins.phi_off) {
        finish_ambig();
        continue;
      }
      const uint32_t k = ws.stack_child[top];
      if (k < ins.phi_cnt) {
        const uint32_t pv = fn.phi_args[ins.phi_off + k].val;
        if (pv >= ni) {
          finish_ambig();
          continue;
        }
        const uint32_t pst = ws.stamp[pv];
        if (pst == st_visit || pst == st_ambig) {
          finish_ambig();
          continue;
        }
        if (pst < st_base) {
          ws.stamp[pv] = st_visit;
          ws.stack_node[sp] = pv;
          ws.stack_child[sp] = 0u;
          ws.stack_merged[sp] = kNoVal;
          ws.stack_merged_wb[sp] = 0u;
          ws.stack_merged_st[sp] = static_cast<uint8_t>(DarwinSlotStatus::AMBIGUOUS);
          ++sp;
          continue;
        }
        const DarwinSlotStatus bst = (pst == st_clean)
                                         ? DarwinSlotStatus::CLEAN_NONE
                                         : DarwinSlotStatus::VALUE;
        const uint32_t bval = (bst == DarwinSlotStatus::VALUE) ? ws.memo_val[pv] : kNoVal;
        const uint8_t bwb = (bst == DarwinSlotStatus::VALUE) ? ws.memo_wb[pv] : 0u;
        if (k == 0u) {
          ws.stack_merged_st[top] = static_cast<uint8_t>(bst);
          ws.stack_merged[top] = bval;
          ws.stack_merged_wb[top] = bwb;
        } else if (static_cast<uint8_t>(bst) != ws.stack_merged_st[top] ||
                   bval != ws.stack_merged[top] || bwb != ws.stack_merged_wb[top]) {
          finish_ambig();
          continue;
        }
        ws.stack_child[top] = k + 1u;
        continue;
      }
      if (ws.stack_merged_st[top] == static_cast<uint8_t>(DarwinSlotStatus::CLEAN_NONE)) {
        finish_clean();
      } else if (ws.stack_merged_st[top] == static_cast<uint8_t>(DarwinSlotStatus::VALUE)) {
        finish_val(ws.stack_merged[top], ws.stack_merged_wb[top]);
      } else {
        finish_ambig();
      }
      continue;
    }

    uint32_t next_tok = kNoVal;
    if (ins.op == OP_COPY) {
      next_tok = ins.src0;
    } else if (ins.op == OP_ATOMIC_LOAD || ins.op == OP_EXCLUSIVE_CLEAR ||
               (ins.op == OP_SYS_INTRINSIC && ins.subop == IR_SYS_MRS)) {
      next_tok = ins.mem_token;
    } else if (ins.op == OP_ATOMIC_STORE || ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS) {
      const uint32_t abytes = ins.mem_bytes;
      int64_t alo = 0LL, ahi = 0LL;
      if (abytes == 0u || !sp_table.relative_offset(fn.insts, ins.src0, snap_sp, &alo) ||
          __builtin_add_overflow(alo, static_cast<int64_t>(abytes), &ahi) ||
          !(ahi <= slot_lo || alo >= slot_hi)) {
        finish_ambig();
        continue;
      }
      next_tok = ins.mem_token;
    } else if (ins.op == OP_MEM_STORE) {
      const uint32_t store_bytes = ins.mem_bytes;
      int64_t store_lo = 0LL, store_hi = 0LL;
      if (store_bytes == 0u || !sp_table.relative_offset(fn.insts, ins.src0, snap_sp, &store_lo) ||
          __builtin_add_overflow(store_lo, static_cast<int64_t>(store_bytes), &store_hi)) {
        finish_ambig();
        continue;
      }
      if (store_hi <= slot_lo || store_lo >= slot_hi) {
        next_tok = ins.mem_token;
      } else if (store_lo == slot_lo && store_bytes == 8u) {
        finish_val(ins.src1, 8u);
        continue;
      } else if (store_lo == slot_lo && store_bytes == 4u) {
        if (is_range_clean_unwritten_from_token(fn, sp_table, ins.mem_token, snap_sp,
                                                slot_lo + 4LL, slot_hi, cws)) {
          finish_val(ins.src1, 4u);
        } else {
          finish_ambig();
        }
        continue;
      } else {
        finish_ambig();
        continue;
      }
    } else {
      finish_ambig();
      continue;
    }

    if (next_tok >= ni) {
      finish_ambig();
      continue;
    }
    const uint32_t nst = ws.stamp[next_tok];
    if (nst == st_visit || nst == st_ambig) {
      finish_ambig();
      continue;
    }
    if (nst < st_base) {
      ws.stamp[next_tok] = st_visit;
      ws.stack_node[sp] = next_tok;
      ws.stack_child[sp] = 0u;
      ws.stack_merged[sp] = kNoVal;
      ws.stack_merged_wb[sp] = 0u;
      ws.stack_merged_st[sp] = static_cast<uint8_t>(DarwinSlotStatus::AMBIGUOUS);
      ++sp;
      continue;
    }
    if (nst == st_clean) finish_clean();
    else finish_val(ws.memo_val[next_tok], ws.memo_wb[next_tok]);
  }

  const uint32_t final_st = ws.stamp[start_tok];
  if (final_st == st_clean) return {DarwinSlotStatus::CLEAN_NONE, kNoVal, 0u};
  if (final_st == st_val) return {DarwinSlotStatus::VALUE, ws.memo_val[start_tok], ws.memo_wb[start_tok]};
  return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
}

DarwinSlotResult resolve_darwin_variadic_slot(const SsaFunction& fn, uint32_t call_id,
                                              uint32_t snap_sp, uint32_t slot_offset,
                                              CallAbiScratch& scratch) {
  if (call_id >= fn.num_insts || snap_sp == kNoVal) {
    return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
  }
  const int64_t slot_lo = static_cast<int64_t>(slot_offset);
  int64_t slot_hi = 0LL;
  if (__builtin_add_overflow(slot_lo, 8LL, &slot_hi)) {
    return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
  }
  return resolve_darwin_variadic_slot_from_token(fn, scratch.sp_table,
                                                 fn.insts[call_id].mem_token, snap_sp,
                                                 slot_lo, slot_hi,
                                                 scratch.walk, scratch.clean_walk);
}

uint32_t resolve_stack_arg_value(const SsaFunction& fn, uint32_t call_id, uint32_t snap_sp,
                                 uint32_t stack_offset, uint32_t expected_bytes,
                                 CallAbiScratch& scratch) {
  if (call_id >= fn.num_insts || snap_sp == kNoVal) return kNoVal;
  if (expected_bytes == 0u || expected_bytes > 16u) return kNoVal;
  const int64_t arg_lo = static_cast<int64_t>(stack_offset);
  int64_t arg_hi = 0LL;
  if (__builtin_add_overflow(arg_lo, static_cast<int64_t>(expected_bytes), &arg_hi)) return kNoVal;
  return resolve_stack_arg_from_token(fn, scratch.sp_table, fn.insts[call_id].mem_token, snap_sp,
                                      arg_lo, arg_hi, expected_bytes, scratch.walk);
}

void clear_site(SsaCallSite& s) {
  __builtin_memset(&s, 0, sizeof(s));
  s.call_inst_id = kNoVal;
  s.sret_value_id = kNoVal;
  for (uint32_t i = 0u; i < hex::abi::kMaxClassifierArgs; ++i) {
    s.arg_value_ids[i] = kNoVal;
    for (uint32_t p = 0u; p < hex::abi::kMaxClassifierPieces; ++p) s.arg_piece_value_ids[i][p] = kNoVal;
  }
  for (uint32_t p = 0u; p < hex::abi::kMaxClassifierPieces; ++p) s.ret_value_ids[p] = kNoVal;
  for (uint32_t v = 0u; v < 16u; ++v) s.variadic_arg_ids[v] = kNoVal;
}

bool is_written_variadic_arg(const SsaFunction& fn, uint32_t root, uint8_t reg_cls, uint32_t reg_idx,
                             MemSsaScratch& ms) {
  const uint32_t ni = fn.num_insts;
  if (root == kNoVal || root >= ni || fn.insts[root].dead != 0u) return false;
  if (!ms.stamp || !ms.worklist || ms.cap < ni) return true;
  const uint32_t st = ms.next_stamp();
  uint32_t sp = 0u;
  ms.stamp[root] = st;
  ms.worklist[sp++] = root;
  while (sp > 0u) {
    const uint32_t v = ms.worklist[--sp];
    const IrInst& def = fn.insts[v];
    if (def.op == OP_CALL_CLOBBER) continue;
    if (def.op == OP_PARAM && def.reg_class == reg_cls &&
        def.imm == static_cast<uint64_t>(reg_idx)) {
      continue;
    }
    if (def.op == OP_COPY && def.src0 != kNoVal) {
      if (def.src0 < ni && ms.stamp[def.src0] != st) {
        ms.stamp[def.src0] = st;
        ms.worklist[sp++] = def.src0;
      }
      continue;
    }
    if (def.op == OP_PHI) {
      if (fn.phi_args == nullptr || def.phi_off > fn.num_phi_args ||
          def.phi_cnt > fn.num_phi_args - def.phi_off) {
        return true;
      }
      for (uint32_t k = 0u; k < def.phi_cnt; ++k) {
        const uint32_t pv = fn.phi_args[def.phi_off + k].val;
        if (pv != kNoVal) {
          if (pv >= ni) return true;
          if (ms.stamp[pv] != st) {
            ms.stamp[pv] = st;
            ms.worklist[sp++] = pv;
          }
        }
      }
      continue;
    }
    return true;
  }
  return false;
}

}  // namespace

uint32_t find_call_defined_value(const SsaFunction& fn, uint32_t call_id, hex::abi::RegRef reg) {
  if (call_id == kNoVal || call_id >= fn.num_insts || !reg.valid()) return kNoVal;
  if (fn.insts[call_id].dead != 0u) return kNoVal;
  const IrOp op = fn.insts[call_id].op;
  if (op != OP_CALL && op != OP_ICALL) return kNoVal;
  if (reg.bank != hex::abi::RegBank::GP && reg.bank != hex::abi::RegBank::FP) return kNoVal;
  // x0 is the call's own SSA value (ir_ssa.cpp DEC_BL / DEC_BLR set slot x0 := call).
  if (reg.bank == hex::abi::RegBank::GP && reg.index == 0u) return call_id;
  // Other return registers are the OP_CALL_CLOBBER values that W1 defines right
  // after the call (src0 = call id, imm = register index, reg_class = bank).
  // A clobber with CLOBBER_KEEP_LO64 (v8..v15) is never a return register.
  const uint8_t want_class = (reg.bank == hex::abi::RegBank::GP)
                                 ? static_cast<uint8_t>(REG_CLASS_GP)
                                 : static_cast<uint8_t>(REG_CLASS_VEC);
  for (uint32_t i = call_id + 1u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead != 0u || ins.op != OP_CALL_CLOBBER || ins.src0 != call_id) continue;
    if (ins.reg_class != want_class || ins.subop != CLOBBER_FULL) continue;
    if (ins.imm == static_cast<uint64_t>(reg.index)) return i;
  }
  return kNoVal;
}

HexStatus materialize_ssa_call_sites(const SsaFunction& fn, hex::abi::Arm64AbiVariant variant,
                                     const SsaCallProtoLookup* lookup, hex::Arena& out_arena,
                                     SsaCallAbiTable* out) {
  if (!out) return HEX_ERR_INVALID_ARG;
  out->sites = nullptr;
  out->count = 0u;

  uint32_t n = 0u;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (!ins.dead && (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL)) ++n;
  }
  if (n == 0u) return HEX_OK;

  SsaCallSite* sites = out_arena.alloc<SsaCallSite>(n);
  if (!sites) return HEX_ERR_OOM;

  hex::ArenaScope sc(out_arena);
  CallAbiScratch scratch{};
  if (!init_call_abi_scratch(fn, out_arena, &scratch)) return HEX_ERR_OOM;

  scratch.saved_store_flags =
      hex::arena_alloc_zeroed<uint8_t>(out_arena, fn.num_insts > 0u ? fn.num_insts : 1u);
  if (!scratch.saved_store_flags) return HEX_ERR_OOM;

  bool has_stack_store = false;
  bool has_saved_stack_store = false;
  bool has_any_sp_store = false;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.op == OP_MEM_STORE && !ins.dead && scratch.sp_table.is_derived(ins.src0)) {
      has_any_sp_store = true;
    }
    if (is_stack_store(scratch.sp_table, ins)) {
      has_stack_store = true;
      if (stores_saved_value(fn, ins, scratch.ms)) {
        scratch.saved_store_flags[i] = 1u;
        has_saved_stack_store = true;
      }
    }
  }

  uint32_t k = 0u;
  for (uint32_t i = 0u; i < fn.num_insts && k < n; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead || (ins.op != OP_CALL && ins.op != OP_ICALL && ins.op != OP_TAILCALL)) continue;
    SsaCallSite& s = sites[k++];
    clear_site(s);
    s.call_inst_id = i;
    s.target = (ins.op == OP_CALL || (ins.op == OP_TAILCALL && ins.subop == 0u)) ? ins.imm : 0ULL;

    hex::abi::CallPrototype proto{};
    const bool have = lookup && lookup->resolve &&
                      lookup->resolve(lookup->user, s.target, i, &proto) && proto.has_args;
    if (!have) {
      // G9: do not invent an argument count or return shape.
      s.has_proto = false;
      s.partial = true;
      // GP and FP/SIMD banks overflow independently. Aggregates can spill
      // before a bank is full: a two-register GP aggregate with only x7
      // left, or a four-member HFA/HVA with only v5..v7 left.
      // Guessed arguments are emitted as a GP prefix and then an FP prefix.
      const SsaCallRegSnapshot* snap = find_snapshot(fn, i);
      const bool valid_args = snap && fn.call_args &&
          ins.call_arg_off <= fn.num_call_args &&
          ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off;
      // Materialized unprototyped call_args are a GP prefix (0..8) followed by
      // an FP prefix (0..8), where either prefix may contain kNoVal positional
      // holes. Check all valid (g, f) splits so holes cannot mask bank overflow.
      bool possible_bank_overflow = false;
      if (valid_args) {
        const uint32_t cnt = ins.call_arg_cnt;
        if (cnt > 8u + kCallSnapVecRegs) {
          // More materialized arguments than both register banks combined: fail closed.
          possible_bank_overflow = true;
        } else {
          bool any_match = false;
          uint32_t max_gp_prefix = 0u;
          uint32_t max_fp_prefix = 0u;
          const uint32_t g_max = (cnt < 8u) ? cnt : 8u;
          for (uint32_t g = 0u; g <= g_max; ++g) {
            const uint32_t f = cnt - g;
            if (f > kCallSnapVecRegs) continue;
            bool match = true;
            for (uint32_t r = 0u; r < g; ++r) {
              const uint32_t value = fn.call_args[ins.call_arg_off + r];
              if (value != kNoVal && (value >= fn.num_insts || value != snap->gp[r])) {
                match = false;
                break;
              }
            }
            if (!match) continue;
            for (uint32_t r = 0u; r < f; ++r) {
              const uint32_t value = fn.call_args[ins.call_arg_off + g + r];
              if (value != kNoVal && (value >= fn.num_insts || value != snap->vec[r])) {
                match = false;
                break;
              }
            }
            if (match) {
              any_match = true;
              if (g > max_gp_prefix) max_gp_prefix = g;
              if (f > max_fp_prefix) max_fp_prefix = f;
            }
          }
          possible_bank_overflow = (cnt > 0u && !any_match) || max_gp_prefix >= 7u || max_fp_prefix >= 5u;
        }
      }
      // F-04: An AAPCS64 wrapper forwarding unchanged incoming OP_PARAM registers
      // in x0..x7 / v0..v7 can overflow to [sp, #0..] even when call_arg_cnt == 0.
      // Bank overflow is only impossible when x6..x7 and v4..v7 are all definitely
      // clobbered by a dominating call.
      if (!possible_bank_overflow && snap) {
        const bool gp_may_forward =
            !is_definitely_call_clobbered(fn, snap->gp[6], scratch.ms) ||
            !is_definitely_call_clobbered(fn, snap->gp[7], scratch.ms);
        const bool fp_may_forward =
            !is_definitely_call_clobbered(fn, snap->vec[4], scratch.ms) ||
            !is_definitely_call_clobbered(fn, snap->vec[5], scratch.ms) ||
            !is_definitely_call_clobbered(fn, snap->vec[6], scratch.ms) ||
            !is_definitely_call_clobbered(fn, snap->vec[7], scratch.ms);
        if (gp_may_forward || fp_may_forward) {
          possible_bank_overflow = true;
        }
      }
      // Darwin C anonymous variadic arguments go on the stack regardless of
      // how many fixed arguments occupy either register bank, and Swift wrappers
      // forwarding unchanged register args can also pass fixed stack arguments
      // when visible modified arg count is below the bank overflow threshold.
      const bool darwin_stack_varargs =
          variant == hex::abi::Arm64AbiVariant::DARWIN_ARM64 ||
          variant == hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64;
      const bool check_all_stores = possible_bank_overflow || darwin_stack_varargs;
      const bool darwin_cold_has_sp_store =
          darwin_stack_varargs && has_any_sp_store && ins.op != OP_TAILCALL &&
          scratch.can_reach_return && ins.block < fn.num_blocks &&
          scratch.can_reach_return[ins.block] == 0u;
      s.unprototyped_stack_args_unknown =
          (has_saved_stack_store || (has_stack_store && check_all_stores) || darwin_cold_has_sp_store) &&
          unknown_stack_args_may_read_store(fn, i, snap, check_all_stores, variant, scratch);
      continue;
    }

    s.has_proto = true;
    s.proto_inferred = proto.caller_inferred;
    hex::decomp::ir::materialize_call_abi(variant, s.target, proto, s.abi);
    s.abi.call_inst_id = i;
    bool partial = s.abi.partial;

    const SsaCallRegSnapshot* snap = find_snapshot(fn, i);
    if (!snap) partial = true;

    // Arguments.
    s.arg_count = s.abi.arg_count;
    for (uint32_t a = 0u; a < s.abi.arg_count; ++a) {
      const hex::decomp::ir::IrCallArgBinding& b = s.abi.args[a];
      using Kind = hex::decomp::ir::CallArgBindingKind;
      const bool reg_kind = (b.kind == Kind::REG || b.kind == Kind::REG_PAIR || b.kind == Kind::REG_MULTI ||
                             b.kind == Kind::INDIRECT_REG || b.kind == Kind::SWIFT_DEDICATED);
      if (b.kind == Kind::STACK || b.kind == Kind::INDIRECT_STACK) {
        const uint32_t expected_bytes = (b.kind == Kind::INDIRECT_STACK)
                                            ? 8u
                                            : (b.bytes > 0u ? b.bytes : ((b.bits + 7u) / 8u));
        const uint32_t sv =
            snap ? resolve_stack_arg_value(fn, i, snap->sp, b.stack_offset, expected_bytes, scratch)
                 : kNoVal;
        s.arg_piece_value_ids[a][0] = sv;
        s.arg_value_ids[a] = sv;
        s.abi.args[a].ir_value_id = sv;
        if (sv == kNoVal) partial = true;
        continue;
      }
      if (!reg_kind || b.reg_count == 0u) {
        partial = true;
        continue;
      }
      bool all = true;
      for (uint32_t p = 0u; p < b.reg_count && p < hex::abi::kMaxClassifierPieces; ++p) {
        const uint32_t v = snapshot_value(snap, b.regs[p]);
        s.arg_piece_value_ids[a][p] = v;
        if (v == kNoVal) all = false;
      }
      s.arg_value_ids[a] = s.arg_piece_value_ids[a][0];
      s.abi.args[a].ir_value_id = s.arg_value_ids[a];
      if (!all) partial = true;
    }

    // Variadic tail arguments:
    //   * Darwin ARM64: anonymous variadic args are passed on the stack in 8-byte slots
    //     starting at s.abi.stack_arg_bytes (never in x0..x7 / v0..v7).
    //   * AAPCS64: anonymous variadic args use written GP x0..x7 / FP v0..v7 not in fixed masks.
    if (proto.variadic && snap) {
      const bool darwin_varargs =
          (variant == hex::abi::Arm64AbiVariant::DARWIN_ARM64 ||
           variant == hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64);
      if (darwin_varargs) {
        // Bind explicitly classified anonymous arguments above. Adjacent
        // stores may be locals; a reaching store never proves another arg.
        const uint32_t slot_off = (s.abi.stack_arg_bytes + 7u) & ~7u;
        const DarwinSlotResult dr =
            resolve_darwin_variadic_slot(fn, i, snap->sp, slot_off, scratch);
        const bool adjacent_store = (dr.status != DarwinSlotStatus::CLEAN_NONE);
        bool explicit_tail = false;
        for (uint32_t a = 0u; a < s.abi.arg_count; ++a)
          if (s.abi.args[a].is_variadic_anonymous) explicit_tail = true;
        s.variadic_extent_unknown = !explicit_tail || adjacent_store;
        if (s.variadic_extent_unknown) partial = true;
      } else {
        for (uint32_t r = 0u; r < 8u && r < kCallSnapGpRegs; ++r) {
          if ((s.abi.gp_arg_mask & (1u << r)) == 0u &&
              is_written_variadic_arg(fn, snap->gp[r], REG_CLASS_GP, r, scratch.ms)) {
            if (s.variadic_arg_count < 16u) {
              s.variadic_arg_ids[s.variadic_arg_count++] = snap->gp[r];
            }
          }
        }
        const uint32_t gp_tail_count = s.variadic_arg_count;
        for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) {
          if ((s.abi.fp_arg_mask & (1u << v)) == 0u &&
              is_written_variadic_arg(fn, snap->vec[v], REG_CLASS_VEC, v, scratch.ms)) {
            if (s.variadic_arg_count < 16u) {
              s.variadic_arg_ids[s.variadic_arg_count++] = snap->vec[v];
            }
          }
        }
        // Register assignment preserves order within each bank, not between banks.
        // Keep both banks for SSA liveness/diagnostics, but never certify this
        // guessed concatenation as the original source argument order.
        if (gp_tail_count != 0u && s.variadic_arg_count > gp_tail_count) {
          s.variadic_order_unknown = true;
          partial = true;
        }
      }
    }

    // Indirect result pointer (x8).
    if (s.abi.uses_x8_sret) {
      s.sret_value_id = snapshot_value(snap, hex::abi::RegRef{hex::abi::RegBank::GP, 8u});
      if (s.sret_value_id == kNoVal) partial = true;
    }

    // Return pieces (OP_TAILCALL has no post-call return value in the caller).
    s.ret_value_count = 0u;
    if (ins.op != OP_TAILCALL &&
        s.abi.ret.kind != hex::decomp::ir::CallReturnKind::VOID &&
        s.abi.ret.kind != hex::decomp::ir::CallReturnKind::SRET_X8) {
      if (s.abi.ret.kind == hex::decomp::ir::CallReturnKind::UNKNOWN) partial = true;
      for (uint32_t p = 0u; p < s.abi.ret.reg_count && p < hex::abi::kMaxClassifierPieces; ++p) {
        const uint32_t v = find_call_defined_value(fn, i, s.abi.ret.regs[p]);
        s.ret_value_ids[p] = v;
        s.abi.ret.ir_value_ids[p] = v;
        if (v == kNoVal) partial = true;
        ++s.ret_value_count;
      }
    }
    if (s.abi.ret.swift_throws && s.abi.ret.swift_error_reg == 21u) {
      partial = true;
    }
    s.partial = partial;
  }

  out->sites = sites;
  out->count = k;
  return HEX_OK;
}

HexStatus attach_call_args_to_ssa(hex::Arena& arena, SsaFunction& fn, const SsaCallAbiTable& table) {
  if (!table.sites || table.count == 0u) return HEX_OK;
  for (uint32_t i = 0u; i < table.count; ++i) {
    const SsaCallSite& s = table.sites[i];
    if (!s.has_proto || s.call_inst_id >= fn.num_insts) continue;
    uint32_t max_needed = (s.abi.uses_x8_sret ? 1u : 0u) + s.variadic_arg_count;
    for (uint32_t a = 0u; a < s.arg_count && a < hex::abi::kMaxClassifierArgs; ++a) {
      const uint32_t rc = s.abi.args[a].reg_count;
      max_needed += (rc > 0u) ? rc : 1u;
    }
    if (max_needed == 0u) continue;
    constexpr uint32_t kInlineBufCap =
        1u + hex::abi::kMaxClassifierArgs * hex::abi::kMaxClassifierPieces;
    uint32_t inline_buf[kInlineBufCap];
    uint32_t* buf = (max_needed <= kInlineBufCap)
                        ? inline_buf
                        : arena.alloc<uint32_t>(max_needed);
    if (!buf) return HEX_ERR_OOM;
    uint32_t cnt = 0u;
    if (s.abi.uses_x8_sret && s.sret_value_id != kNoVal) {
      buf[cnt++] = s.sret_value_id;
    }
    for (uint32_t a = 0u; a < s.arg_count && a < hex::abi::kMaxClassifierArgs; ++a) {
      const auto& b = s.abi.args[a];
      using Kind = hex::decomp::ir::CallArgBindingKind;
      if (b.kind == Kind::STACK || b.kind == Kind::INDIRECT_STACK) {
        if (s.arg_value_ids[a] != kNoVal) buf[cnt++] = s.arg_value_ids[a];
      } else {
        const uint32_t rc = (b.reg_count <= hex::abi::kMaxClassifierPieces)
                                ? b.reg_count
                                : hex::abi::kMaxClassifierPieces;
        for (uint32_t p = 0u; p < rc; ++p) {
          if (s.arg_piece_value_ids[a][p] != kNoVal) {
            buf[cnt++] = s.arg_piece_value_ids[a][p];
          }
        }
      }
    }
    for (uint32_t v = 0u; v < s.variadic_arg_count && v < 16u; ++v) {
      if (s.variadic_arg_ids[v] != kNoVal) {
        buf[cnt++] = s.variadic_arg_ids[v];
      }
    }
    if (cnt > 0u) {
      const HexStatus st = set_ssa_call_args(arena, fn, s.call_inst_id, buf, cnt);
      if (st != HEX_OK) return st;
    }
  }
  return HEX_OK;
}

uint32_t build_type_call_site_meta(const SsaCallAbiTable& table, const char* const* callee_names,
                                   IrCallSiteMeta* out, uint32_t out_cap) {
  if (!out || !table.sites) return 0u;
  uint32_t w = 0u;
  for (uint32_t i = 0u; i < table.count && w < out_cap; ++i) {
    const SsaCallSite& s = table.sites[i];
    IrCallSiteMeta& m = out[w++];
    __builtin_memset(&m, 0, sizeof(m));
    m.inst_id = s.call_inst_id;
    m.callee_name = callee_names ? callee_names[i] : nullptr;
    m.callee_name_len = 0u;
    const uint32_t cnt = s.has_proto ? (s.arg_count < HEX_TIL1_MAX_ARITY ? s.arg_count : HEX_TIL1_MAX_ARITY) : 0u;
    m.arg_count = cnt;
    for (uint32_t a = 0u; a < HEX_TIL1_MAX_ARITY; ++a) {
      m.arg_ssa_ids[a] = (a < cnt) ? s.arg_value_ids[a] : kNoVal;
    }
  }
  return w;
}

}  // namespace hex::decompiler::ir
