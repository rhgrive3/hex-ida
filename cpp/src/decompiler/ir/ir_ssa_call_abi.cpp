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

struct SpAccessEntry {
  uint32_t inst_id;
  int64_t lo;
  int64_t hi;
};

template <typename Entry>
inline bool sp_entry_less(const Entry& a, const Entry& b) {
  if (a.lo != b.lo) return a.lo < b.lo;
  if (a.hi != b.hi) return a.hi < b.hi;
  return a.inst_id < b.inst_id;
}

template <typename Entry, typename Less>
void sort_entries(Entry* arr, uint32_t n, Less less) {
  if (!arr || n < 2u) return;
  auto sift_down = [&](uint32_t start, uint32_t count) {
    uint32_t root = start;
    while (true) {
      const uint32_t left = root * 2u + 1u;
      if (left >= count) break;
      uint32_t swap_idx = root;
      if (less(arr[swap_idx], arr[left])) swap_idx = left;
      const uint32_t right = left + 1u;
      if (right < count && less(arr[swap_idx], arr[right])) swap_idx = right;
      if (swap_idx == root) break;
      const Entry tmp = arr[root];
      arr[root] = arr[swap_idx];
      arr[swap_idx] = tmp;
      root = swap_idx;
    }
  };
  for (uint32_t i = n / 2u; i > 0u; --i) {
    sift_down(i - 1u, n);
  }
  for (uint32_t end = n; end > 1u; --end) {
    const Entry tmp = arr[0u];
    arr[0u] = arr[end - 1u];
    arr[end - 1u] = tmp;
    sift_down(0u, end - 1u);
  }
}

template <typename Entry>
uint32_t upper_bound_sp_lo(const Entry* arr, uint32_t n, int64_t key_lo) {
  uint32_t lo = 0u, hi = n;
  while (lo < hi) {
    const uint32_t mid = lo + ((hi - lo) >> 1u);
    if (arr[mid].lo <= key_lo) lo = mid + 1u;
    else hi = mid;
  }
  return lo;
}

struct MemChainTable {
  uint32_t* chain_id = nullptr;
  uint32_t* chain_pos = nullptr;
  uint32_t* chain_len = nullptr;
  uint32_t* chain_exit = nullptr;
  uint32_t num_chains = 0u;
  uint32_t cap = 0u;
};

struct ReachMemoEntry {
  uint32_t token;
  uint32_t target;
  int64_t lo;
  int64_t hi;
  int64_t sp_off;
  uint8_t mode;    // 0 = empty, 1 = entry_sp, 2 = sp_rel
  uint8_t result;  // 0 = false, 1 = true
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
  uint32_t guard_store = kNoVal;
  uint32_t guard_failure_block = kNoVal;
  int64_t local_object_base = INT64_MAX;
  uint8_t* local_field_store = nullptr;
  SpOffsetTable sp_table;
  MemSsaScratch ms;
  MemSsaScratch ms_kill;
  WalkScratch walk;
  CleanWalkScratch clean_walk;
  SpAccessEntry* sp_loads = nullptr;
  uint32_t num_sp_loads = 0u;
  SpAccessEntry* sp_stores = nullptr;
  int64_t* sp_stores_prefix_max_hi = nullptr;
  uint32_t num_sp_stores = 0u;
  int64_t sp_stores_min_lo = 0LL;
  int64_t sp_stores_max_hi = 0LL;
  uint8_t sp_stores_has_overflow = 0u;
  uint8_t* store_no_other_killer = nullptr;
  uint32_t* frame_record_stores = nullptr;
  uint32_t num_frame_record_stores = 0u;
  MemChainTable mem_chains;
  ReachMemoEntry* reach_memo = nullptr;
  uint32_t reach_memo_mask = 0u;
  const SsaCallRegSnapshot** call_snap_by_inst = nullptr;
  uint8_t* can_reach_return = nullptr;
  SsaCallAbiWorkStats* work = nullptr;
};

inline bool is_linear_mem_node(const SsaFunction& fn, uint32_t u, uint32_t* out_next) {
  if (u >= fn.num_insts) return false;
  const IrInst& ins = fn.insts[u];
  if (ins.dead) return false;
  if (ins.op == OP_PARAM && ins.reg_class == REG_CLASS_MEM) return false;
  if (ins.op == OP_PHI) return false;
  const uint32_t next = (ins.op == OP_COPY) ? ins.src0 : ins.mem_token;
  if (next >= fn.num_insts) return false;
  if (out_next) *out_next = next;
  return true;
}

bool init_mem_chains(const SsaFunction& fn, hex::Arena& arena, MemChainTable* out) {
  if (!out) return false;
  *out = MemChainTable{};
  const uint32_t ni = fn.num_insts;
  const uint32_t alloc_n = (ni > 0u) ? ni : 1u;
  out->chain_id = arena.alloc<uint32_t>(alloc_n);
  out->chain_pos = hex::arena_alloc_zeroed<uint32_t>(arena, alloc_n);
  out->chain_len = arena.alloc<uint32_t>(alloc_n);
  out->chain_exit = arena.alloc<uint32_t>(alloc_n);
  if (!out->chain_id || !out->chain_pos || !out->chain_len || !out->chain_exit) {
    *out = MemChainTable{};
    return false;
  }
  for (uint32_t i = 0u; i < ni; ++i) out->chain_id[i] = kNoVal;
  out->cap = ni;

  hex::ArenaScope sc(arena);
  uint8_t* state = hex::arena_alloc_zeroed<uint8_t>(arena, alloc_n);
  uint32_t* path = arena.alloc<uint32_t>(alloc_n);
  if (!state || !path) {
    *out = MemChainTable{};
    return false;
  }

  uint32_t num_chains = 0u;
  for (uint32_t ri = ni; ri > 0u; --ri) {
    const uint32_t start = ri - 1u;
    if (state[start] != 0u) continue;
    uint32_t cur = start;
    uint32_t next = 0u;
    if (!is_linear_mem_node(fn, cur, &next)) continue;
    uint32_t plen = 0u;
    while (state[cur] == 0u && is_linear_mem_node(fn, cur, &next)) {
      state[cur] = 1u;
      path[plen++] = cur;
      cur = next;
    }
    const uint32_t cid = num_chains++;
    for (uint32_t p = 0u; p < plen; ++p) {
      const uint32_t node = path[p];
      out->chain_id[node] = cid;
      out->chain_pos[node] = p;
      state[node] = 2u;
    }
    out->chain_len[cid] = plen;
    out->chain_exit[cid] = cur;
  }
  out->num_chains = num_chains;
  return true;
}

bool init_call_abi_scratch(const SsaFunction& fn, hex::Arena& arena, CallAbiScratch* out) {
  if (!out) return false;
  *out = CallAbiScratch{};
  if (!compute_sp_offsets(arena, arena, fn.insts, fn.num_insts, fn.phi_args, fn.num_phi_args,
                          &out->sp_table)) {
    return false;
  }
  if (!out->ms.init(arena, fn.num_insts) ||
      !out->ms_kill.init(arena, fn.num_insts) ||
      !out->walk.init(arena, fn.num_insts) ||
      !out->clean_walk.init(arena, fn.num_insts)) {
    return false;
  }

  // #10016 review 4924150601: repeated ADD X8,SP,#n; BL sites
  // share a single sorted index of possible result reads. A proven
  // restore is never an aggregate field (test_x8_spill_paths).
  auto result_load = [&](const IrInst& ins) {
    return !ins.dead && ins.op == OP_MEM_LOAD && ins.mem_bytes &&
           !(ins.mem_flags & IR_MEM_CALLEE_SPILL) && out->sp_table.has_offset(ins.src0) &&
           out->sp_table.offset_of(ins.src0) < 0;
  };
  uint32_t load_cnt = 0u;
  uint32_t store_cnt = 0u;
  uint32_t frame_store_cnt = 0u;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (result_load(ins)) ++load_cnt;
    if (!ins.dead && ins.op == OP_MEM_STORE && ins.mem_bytes != 0u) {
      // IR_MEM_CALLEE_SPILL and IR_MEM_PROLOGUE_CALLEE_SAVE pass the full
      // Memory SSA epilogue-restore proof. IR_MEM_PRE_ESCAPE_SAVE is also a
      // candidate here, but the call-site scan admits it as a bound only for
      // IR_CALL_BEFORE_DYNAMIC_ESCAPE.
      if (((ins.mem_flags & IR_MEM_CALLEE_SPILL) != 0u ||
           (ins.call_arg_flags & (IR_MEM_PROLOGUE_CALLEE_SAVE | IR_MEM_PRE_ESCAPE_SAVE)) != 0u) &&
          out->sp_table.is_derived(ins.src0)) {
        ++frame_store_cnt;
      }
      if (out->sp_table.has_offset(ins.src0)) {
        const int64_t slo = out->sp_table.offset_of(ins.src0);
        int64_t shi = 0LL;
        if (!__builtin_add_overflow(slo, static_cast<int64_t>(ins.mem_bytes), &shi)) {
          ++store_cnt;
        } else {
          out->sp_stores_has_overflow = 1u;
        }
      }
    }
  }

  if (load_cnt) {
    out->sp_loads = arena.alloc<SpAccessEntry>(load_cnt);
    if (!out->sp_loads) return false;
  }
  out->sp_stores = arena.alloc<SpAccessEntry>(store_cnt > 0u ? store_cnt : 1u);
  out->sp_stores_prefix_max_hi = arena.alloc<int64_t>(store_cnt > 0u ? store_cnt : 1u);
  out->frame_record_stores = arena.alloc<uint32_t>(frame_store_cnt > 0u ? frame_store_cnt : 1u);
  if (!out->sp_stores || !out->sp_stores_prefix_max_hi || !out->frame_record_stores) {
    return false;
  }
  out->num_sp_stores = 0u;
  out->num_frame_record_stores = 0u;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (result_load(ins)) {
      const int64_t lo = out->sp_table.offset_of(ins.src0);
      out->sp_loads[out->num_sp_loads++] = SpAccessEntry{i, lo, lo + ins.mem_bytes};
    }
    if (!ins.dead && ins.op == OP_MEM_STORE && ins.mem_bytes != 0u) {
      if (((ins.mem_flags & IR_MEM_CALLEE_SPILL) != 0u ||
           (ins.call_arg_flags & (IR_MEM_PROLOGUE_CALLEE_SAVE | IR_MEM_PRE_ESCAPE_SAVE)) != 0u) &&
          out->sp_table.is_derived(ins.src0)) {
        out->frame_record_stores[out->num_frame_record_stores++] = i;
      }
      if (out->sp_table.has_offset(ins.src0)) {
        const int64_t slo = out->sp_table.offset_of(ins.src0);
        int64_t shi = 0LL;
        if (!__builtin_add_overflow(slo, static_cast<int64_t>(ins.mem_bytes), &shi)) {
          out->sp_stores[out->num_sp_stores++] = SpAccessEntry{i, slo, shi};
        }
      }
    }
  }

  sort_entries(out->sp_loads, out->num_sp_loads, sp_entry_less<SpAccessEntry>);
  sort_entries(out->sp_stores, out->num_sp_stores, sp_entry_less<SpAccessEntry>);
  for (uint32_t i = 0u; i < out->num_sp_stores; ++i) {
    const int64_t hi = out->sp_stores[i].hi;
    out->sp_stores_prefix_max_hi[i] =
        (i == 0u || hi > out->sp_stores_prefix_max_hi[i - 1u]) ? hi
                                                               : out->sp_stores_prefix_max_hi[i - 1u];
  }
  if (out->num_sp_stores > 0u) {
    out->sp_stores_min_lo = out->sp_stores[0u].lo;
    out->sp_stores_max_hi = out->sp_stores_prefix_max_hi[out->num_sp_stores - 1u];
  }
  if (fn.num_insts > 0u) {
    uint8_t* no_killer = hex::arena_alloc_zeroed<uint8_t>(arena, fn.num_insts);
    if (no_killer) {
      for (uint32_t i = 0u; i < out->num_sp_stores; ++i) {
        const SpAccessEntry& se = out->sp_stores[i];
        const bool covered_left = (i > 0u && out->sp_stores_prefix_max_hi[i - 1u] >= se.hi);
        const bool covered_right =
            (i + 1u < out->num_sp_stores && out->sp_stores[i + 1u].lo == se.lo);
        if (!covered_left && !covered_right && se.inst_id < fn.num_insts) {
          no_killer[se.inst_id] = 1u;
        }
      }
      out->store_no_other_killer = no_killer;
    }
  }

  // Optional accelerators: degrade cleanly to uncached/linear fallback if arena is tight.
  init_mem_chains(fn, arena, &out->mem_chains);
  if (fn.num_insts > 0u) {
    uint32_t memo_cap = 256u;
    const uint32_t target_cap = (fn.num_insts < 4096u) ? (fn.num_insts * 4u) : 16384u;
    while (memo_cap < target_cap && memo_cap < 16384u) memo_cap <<= 1u;
    ReachMemoEntry* memo = hex::arena_alloc_zeroed<ReachMemoEntry>(arena, memo_cap);
    if (memo) {
      out->reach_memo = memo;
      out->reach_memo_mask = memo_cap - 1u;
    }
    if (fn.num_call_snaps > 0u && fn.call_snaps) {
      const SsaCallRegSnapshot** snap_map =
          hex::arena_alloc_zeroed<const SsaCallRegSnapshot*>(arena, fn.num_insts);
      if (snap_map) {
        for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
          const uint32_t cid = fn.call_snaps[c].call_inst;
          if (cid < fn.num_insts && !snap_map[cid]) snap_map[cid] = &fn.call_snaps[c];
        }
        out->call_snap_by_inst = snap_map;
      }
    }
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

// #10016 / 4928663727. When GP inputs include call clobbers,
// correlate their origins with the live vector bank on each edge.
// A copy may have been folded away before call materialization.
struct CallBankPeers {
  uint32_t* ids;
  bool agree;
};

// Follow the incoming definitions through joins without assuming a
// PHI of call-clobbered values has the same producer on every edge.
template <class Accept>
bool all_reaching_leaves(const SsaFunction& fn, uint32_t val, MemSsaScratch& ms, Accept accept,
                         const IrInst* nonzero_phi = nullptr, CallBankPeers* peers = nullptr) {
  const uint32_t ni = fn.num_insts;
  if (val == kNoVal || val >= ni) return false;
  if (!ms.stamp || !ms.worklist || ms.cap < ni) return false;
  const uint32_t st = ms.next_stamp();
  uint32_t np = 0u;
  ms.stamp[val] = st;
  ms.worklist[np++] = val;
  bool saw_leaf = false;
  auto pair = [&](uint32_t id, uint32_t peer) {
    if (!peers) return;
    if (ms.stamp[id] == st && peers->ids[id] != peer) peers->agree = false;
    peers->ids[id] = peer;
  };
  while (np != 0u) {
    const uint32_t cur = ms.worklist[--np];
    if (cur >= ni) return false;
    const IrInst& ins = fn.insts[cur];
    const auto other = peers ? peers->ids[cur] : kNoVal;
    const auto* peer = other < ni ? &fn.insts[other] : nullptr;
    if (ins.op != OP_COPY && ins.op != OP_PHI) {
      if (peers && (!peer || peer->op != ins.op ||
          (ins.op == OP_CALL_CLOBBER && peer->src0 != ins.src0))) peers->agree = false;
      if (!accept(ins)) return false;
      saw_leaf = true;
      continue;
    }
    if (ins.op == OP_COPY) {
      if (ins.src0 >= ni) return false;
      pair(ins.src0, other);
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
        // #10016, test_x8_repeated_target_vectors: a nonzero guard
        // excludes the parallel vector input on a known-zero GP edge.
        if (nonzero_phi && ins.block == nonzero_phi->block && k < nonzero_phi->phi_cnt) {
          const auto& edge = fn.phi_args[nonzero_phi->phi_off + k];
          if (edge.pred_blk == fn.phi_args[ins.phi_off + k].pred_blk && edge.val < ni &&
              fn.insts[edge.val].op == OP_CONST && fn.insts[edge.val].imm == 0u)
            continue;
        }
        const uint32_t pv = fn.phi_args[ins.phi_off + k].val;
        if (pv >= ni) return false;
        if (peer && peer->op == OP_PHI && peer->block == ins.block &&
            peer->phi_cnt == ins.phi_cnt && peer->phi_off <= fn.num_phi_args - peer->phi_cnt &&
            fn.phi_args[peer->phi_off + k].pred_blk == fn.phi_args[ins.phi_off + k].pred_blk)
          pair(pv, fn.phi_args[peer->phi_off + k].val);
        else
          pair(pv, other);
        if (ms.stamp[pv] != st) {
          ms.stamp[pv] = st;
          ms.worklist[np++] = pv;
        }
      }
      continue;
    }
    return false;
  }
  return saw_leaf;
}

// #10016, corpus 2259. A CBZ bypassing a call can rule out a
// reaching definition even through intervening joins. Only correlate
// PHIs outside loops, where a definition has a single dynamic instance.
static const IrInst* nonzero_phi_at_entry(const SsaFunction& fn, uint32_t block) {
  if (!fn.pred_off || !fn.pred_src || !fn.terms || !fn.loops.node_loop_depth ||
      fn.irreducible_cfg || block == 0u || block >= fn.num_blocks ||
      fn.pred_off[block + 1u] != fn.pred_off[block] + 1u) return nullptr;
  const uint32_t pred = fn.pred_src[fn.pred_off[block]];
  if (pred >= fn.num_blocks) return nullptr;
  const auto& term = fn.terms[pred];
  if (term.op != TERM_COND_ZERO || term.succ_true == term.succ_false ||
      static_cast<uint32_t>(term.cond ? term.succ_true : term.succ_false) != block ||
      term.val >= fn.num_insts) return nullptr;
  const auto& phi = fn.insts[term.val];
  if (phi.op != OP_PHI || phi.reg_class != REG_CLASS_GP || phi.block >= fn.num_blocks ||
      fn.loops.node_loop_depth[phi.block] != 0 || phi.phi_off > fn.num_phi_args ||
      phi.phi_cnt > fn.num_phi_args - phi.phi_off) return nullptr;
  return &phi;
}

bool is_definitely_call_clobbered(const SsaFunction& fn, uint32_t val, MemSsaScratch& ms) {
  return all_reaching_leaves(fn, val, ms, [](const IrInst& ins) { return ins.op == OP_CALL_CLOBBER; });
}

// #10016 / 4939636052, test_terminal_frame_after_branch. UMOV
// W9,V16.B[1] cannot observe an early FP/LR store. Only the defined
// register operations qualify. LD1R, lane/structure memory operations,
// opaque intrinsics and gaps in IrNeonSubop stay unclassified.
bool register_only_neon(uint8_t op) {
  return op <= IR_NEON_EXT ||
         (op >= IR_NEON_MOVI && op <= IR_NEON_UMOV_PROVEN_GP) ||
         (op >= IR_NEON_MVN && op <= IR_NEON_ADDV) ||
         (op >= IR_NEON_LANE_INS_ELEM && op <= IR_NEON_TBL_STEP) ||
         (op >= IR_NEON_FSUB && op <= IR_NEON_FP_ELEM) ||
         (op >= IR_NEON_TAIL_BINOP && op <= IR_NEON_TAIL_SHIFT_ACC);
}

bool direct_global_address(const SsaFunction& fn, uint32_t addr, uint64_t& address) {
  if (addr >= fn.num_insts) return false;
  const auto& sum = fn.insts[addr];
  if (sum.op == OP_ADDR_GLOBAL) { address = sum.imm; return true; }
  if (sum.op != OP_ADD || sum.width != 64u || sum.src0 >= fn.num_insts ||
      sum.src1 >= fn.num_insts || fn.insts[sum.src0].op != OP_ADDR_GLOBAL ||
      fn.insts[sum.src1].op != OP_CONST) return false;
  address = fn.insts[sum.src0].imm + fn.insts[sum.src1].imm;
  return true;
}

// #10016, test_checked_frame_guard. A compiler stack guard can be the
// sole apparent outgoing argument at every call. Identify its entry store
// from the exit check, not just a reload: the same indirect global must be
// read again and inequality must lead to a terminal call. This affects ABI
// inference only. Keep both loads, the store, and the failure path in C.
void identify_checked_frame_guard(const SsaFunction& fn, CallAbiScratch& scratch) {
  if (!scratch.can_reach_return || !scratch.num_frame_record_stores || !fn.terms) return;
  const auto& sp = scratch.sp_table;
  const auto load64 = [&](uint32_t id) {
    return id < fn.num_insts && !fn.insts[id].dead && fn.insts[id].op == OP_MEM_LOAD &&
           fn.insts[id].mem_bytes == 8u && !(fn.insts[id].mem_flags & IR_MEM_VOLATILE);
  };
  const auto global_slot = [&](uint32_t id, uint64_t& address) {
    if (!load64(id) || !load64(fn.insts[id].src0)) return false;
    const uint32_t addr = fn.insts[fn.insts[id].src0].src0;
    return direct_global_address(fn, addr, address);
  };

  for (uint32_t b = 0; b < fn.num_blocks; ++b) {
    const auto& t = fn.terms[b];
    if (t.op != TERM_COND_FLAG || t.cond > 1u || t.val >= fn.num_insts ||
        !scratch.can_reach_return[b]) continue;
    const uint32_t fail = t.cond ? t.succ_true : t.succ_false;
    const uint32_t pass = t.cond ? t.succ_false : t.succ_true;
    if (fail >= fn.num_blocks || pass >= fn.num_blocks ||
        scratch.can_reach_return[fail] || fn.terms[pass].op != TERM_RET) continue;
    const auto& cmp = fn.insts[t.val];
    if (cmp.op != OP_FLAG_SUB || cmp.width != 64u || !load64(cmp.src0) || !load64(cmp.src1)) continue;
    const bool left = sp.has_offset(fn.insts[cmp.src0].src0);
    const auto& reload = fn.insts[left ? cmp.src0 : cmp.src1];
    const uint32_t fresh = left ? cmp.src1 : cmp.src0;
    uint64_t slot;
    if (!sp.has_offset(reload.src0) || !global_slot(fresh, slot) ||
        reload.block != b || fn.insts[fresh].block != b) continue;
    const int64_t off = sp.offset_of(reload.src0);
    if (off >= -8 || off % 8) continue;

    // One fixed-offset store immediately below a verified save area. Never
    // infer from a partial overwrite or a different global pointer.
    uint32_t store = kNoVal;
    bool adjacent = false;
    for (uint32_t k = 0; k < scratch.num_sp_stores; ++k) {
      const auto& row = scratch.sp_stores[k];
      const auto& v = fn.insts[row.inst_id];
      if (row.lo == off + 8 && ((v.mem_flags & IR_MEM_CALLEE_SPILL) ||
          (v.call_arg_flags & IR_MEM_PROLOGUE_CALLEE_SAVE))) adjacent = true;
      if (row.hi <= off || row.lo >= off + 8) continue;
      uint64_t saved;
      if (store != kNoVal || row.lo != off || row.hi != off + 8 || v.block != 0u ||
          v.pc >= reload.pc || v.pc >= fn.insts[fresh].pc || (v.mem_flags & IR_MEM_VOLATILE) ||
          !global_slot(v.src1, saved) || saved != slot || v.src1 == fresh) return;
      store = row.inst_id;
    }
    if (!adjacent || store == kNoVal) return;
    uint32_t failure_call = kNoVal;
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (v.dead) continue;
      if (v.op == OP_MEM_STORE && sp.is_derived(v.src0) && !sp.has_offset(v.src0)) return;
      if (v.op != OP_CALL && v.op != OP_ICALL) continue;
      if (v.block == 0u && i < store) return;
      if (v.block == fail && failure_call == kNoVal) {
        if (v.op != OP_CALL) return;
        failure_call = i;
      }
    }
    if (failure_call != kNoVal) {
      scratch.guard_store = store;
      scratch.guard_failure_block = fail;
    }
    return;
  }
}

// #10016, test_guarded_object_fields. In a checked frame, identify
// address-taken storage below the guard. Only mark fields with an actual
// later reload of the same bytes. A pointer argument alone may alias an
// outgoing argument, so the per-call test also checks the entire prefix.
void identify_guarded_fields(const SsaFunction& fn, CallAbiScratch& scratch, hex::Arena& arena) {
  if (scratch.guard_store == kNoVal || !fn.call_args || scratch.sp_stores_has_overflow) return;
  const auto& sp = scratch.sp_table;
  const int64_t guard = sp.offset_of(fn.insts[scratch.guard_store].src0);
  for (uint32_t k = 0u; k < fn.num_call_args; ++k) {
    const uint32_t id = fn.call_args[k];
    if (!sp.has_offset(id)) continue;
    const int64_t off = sp.offset_of(id);
    if (off < guard && off < scratch.local_object_base) scratch.local_object_base = off;
  }
  if (scratch.local_object_base == INT64_MAX) return;
  scratch.local_field_store = hex::arena_alloc_zeroed<uint8_t>(arena, fn.num_insts);
  if (!scratch.local_field_store) return;
  // Group stores by their sorted byte interval. Remember the last read
  // once per interval instead of scanning all its stores for each load.
  hex::ArenaScope scope(arena);
  auto* last_read = hex::arena_alloc_zeroed<uint64_t>(arena, scratch.num_sp_stores);
  if (!last_read) return;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const auto& load = fn.insts[i];
    if (load.dead || load.op != OP_MEM_LOAD || !sp.has_offset(load.src0)) continue;
    const int64_t off = sp.offset_of(load.src0);
    if (off < scratch.local_object_base || off >= guard || !load.mem_bytes) continue;
    const SpAccessEntry key{0u, off, off + load.mem_bytes};
    uint32_t lo = 0, hi = scratch.num_sp_stores;
    while (lo < hi) {
      const uint32_t mid = lo + (hi - lo) / 2u;
      if (sp_entry_less(scratch.sp_stores[mid], key)) lo = mid + 1u;
      else hi = mid;
    }
    if (lo == scratch.num_sp_stores) continue;
    const auto& row = scratch.sp_stores[lo];
    if (row.lo == key.lo && row.hi == key.hi && last_read[lo] < load.pc) last_read[lo] = load.pc;
  }
  uint64_t read_pc = 0u;
  for (uint32_t k = 0; k < scratch.num_sp_stores; ++k) {
    const auto& row = scratch.sp_stores[k];
    if (!k || row.lo != scratch.sp_stores[k - 1u].lo || row.hi != scratch.sp_stores[k - 1u].hi)
      read_pc = last_read[k];
    const auto& store = fn.insts[row.inst_id];
    if (row.hi <= guard && store.pc < read_pc && !(store.mem_flags & IR_MEM_VOLATILE))
      scratch.local_field_store[row.inst_id] = 1u;
  }
}

// A saved register's entry value is not necessarily a prologue-only spill:
// it may be passed as an outgoing stack argument to an untyped call.
// Note: IR_MEM_PROLOGUE_CALLEE_SAVE is intentionally NOT excluded here so that
// non-returning cold calls remain fail-closed (test 7d); on returning calls it
// participates in returning_frame_record_off via frame_record_stores.
bool is_stack_store(const SpOffsetTable& sp_table, const IrInst& ins) {
  if (ins.op != OP_MEM_STORE || ins.dead ||
      (ins.mem_flags & (IR_MEM_FRAME_RECORD | IR_MEM_CALLEE_SPILL)) != 0u) {
    return false;
  }
  return sp_table.is_derived(ins.src0);
}

// Returns true if the stored value traces through copies/PHIs/extensions to a load
// from the caller's incoming stack argument region ([sp_entry, #+...]).
bool stores_caller_stack_arg(const SsaFunction& fn, const IrInst& ins,
                             const SpOffsetTable& sp_table, MemSsaScratch& ms) {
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
    if (!v.dead && (v.op == OP_MEM_LOAD || v.op == OP_ATOMIC_LOAD)) {
      if (sp_table.has_offset(v.src0) && sp_table.offset_of(v.src0) >= 0LL) {
        return true;
      }
      continue;
    }
    if ((v.op == OP_COPY || v.op == OP_ZEXT || v.op == OP_SEXT) &&
        v.src0 < ni) {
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

inline uint32_t hash_reach_memo_key(uint32_t token, uint32_t target, int64_t lo, int64_t hi,
                                    int64_t sp_off, uint8_t mode) {
  uint64_t h = 0x9E3779B97F4A7C15ULL;
  auto mix = [&](uint64_t v) {
    h ^= v + 0x9E3779B97F4A7C15ULL + (h << 6u) + (h >> 2u);
  };
  mix((static_cast<uint64_t>(token) << 32u) | static_cast<uint64_t>(target));
  mix(static_cast<uint64_t>(lo));
  mix(static_cast<uint64_t>(hi));
  mix(static_cast<uint64_t>(sp_off));
  mix(static_cast<uint64_t>(mode));
  h ^= h >> 33u;
  h *= 0xFF51AFD7ED558CCDULL;
  h ^= h >> 33u;
  return static_cast<uint32_t>(h);
}

inline bool reach_memo_lookup(const CallAbiScratch& scratch, uint32_t token, uint32_t target,
                              int64_t lo, int64_t hi, int64_t sp_off, uint8_t mode,
                              bool* out_result) {
  if (!scratch.reach_memo) return false;
  const uint32_t mask = scratch.reach_memo_mask;
  const uint32_t base = hash_reach_memo_key(token, target, lo, hi, sp_off, mode) & mask;
  for (uint32_t p = 0u; p < 4u; ++p) {
    const ReachMemoEntry& e = scratch.reach_memo[(base + p) & mask];
    if (e.mode == 0u) return false;
    if (e.mode == mode && e.token == token && e.target == target && e.lo == lo && e.hi == hi &&
        e.sp_off == sp_off) {
      *out_result = (e.result != 0u);
      return true;
    }
  }
  return false;
}

inline void reach_memo_store(CallAbiScratch& scratch, uint32_t token, uint32_t target, int64_t lo,
                             int64_t hi, int64_t sp_off, uint8_t mode, bool result) {
  if (!scratch.reach_memo) return;
  const uint32_t mask = scratch.reach_memo_mask;
  const uint32_t base = hash_reach_memo_key(token, target, lo, hi, sp_off, mode) & mask;
  uint32_t slot = base;
  for (uint32_t p = 0u; p < 4u; ++p) {
    const uint32_t idx = (base + p) & mask;
    const ReachMemoEntry& e = scratch.reach_memo[idx];
    if (e.mode == 0u || (e.mode == mode && e.token == token && e.target == target && e.lo == lo &&
                         e.hi == hi && e.sp_off == sp_off)) {
      slot = idx;
      break;
    }
  }
  scratch.reach_memo[slot] = ReachMemoEntry{
      token, target, lo, hi, sp_off, mode, static_cast<uint8_t>(result ? 1u : 0u)};
}

// Indexed, chain-compressed, memoized equivalent of memory_store_may_reach_fast
// for entry-SP coordinates (and SP-relative coordinates when snap->sp has a
// constant entry-SP offset). Preserves exact soundness and overflow semantics.
// When `sole_covering_store != kNoVal`, the caller has already proven that no
// other live SP-offset store covers [abs_lo, abs_hi) besides `sole_covering_store`
// (so we skip the binary search over sp_stores).
bool memory_store_may_reach_indexed(const SsaFunction& fn, uint32_t start_tok, uint32_t target_id,
                                    int64_t abs_lo, int64_t abs_hi, bool check_rel_ovf,
                                    int64_t sp_off, CallAbiScratch& scratch,
                                    uint32_t sole_covering_store = kNoVal) {
  if (scratch.work) ++scratch.work->reach_queries;
  const uint32_t ni = fn.num_insts;
  if (!fn.insts || !scratch.ms_kill.stamp || !scratch.ms_kill.worklist ||
      scratch.ms_kill.cap < ni) {
    return true;
  }
  if (start_tok == target_id || start_tok >= ni) return true;

  const MemChainTable& mc = scratch.mem_chains;
  const bool have_chains = (mc.chain_id != nullptr && mc.cap >= ni);
  const uint32_t start_cid = have_chains ? mc.chain_id[start_tok] : kNoVal;
  const bool same_chain_fast =
      have_chains && start_cid != kNoVal && target_id < ni &&
      mc.chain_id[target_id] == start_cid && mc.chain_pos[target_id] >= mc.chain_pos[start_tok];

  const uint8_t mode = check_rel_ovf ? 2u : 1u;
  const int64_t key_sp_off = check_rel_ovf ? sp_off : 0LL;
  bool cached = false;
  if (!same_chain_fast &&
      reach_memo_lookup(scratch, start_tok, target_id, abs_lo, abs_hi, key_sp_off, mode, &cached)) {
    return cached;
  }

  // Collect all live SP-offset stores that cover [abs_lo, abs_hi) (excluding target_id).
  static constexpr uint32_t kMaxLocalKillers = 32u;
  uint32_t killers[kMaxLocalKillers];
  uint32_t num_killers = 0u;
  bool killer_overflow = false;
  if (sole_covering_store != kNoVal) {
    if (sole_covering_store != target_id) {
      bool valid_killer = true;
      if (check_rel_ovf && sole_covering_store < ni) {
        const IrInst& ks = fn.insts[sole_covering_store];
        int64_t rel_s = 0LL, rel_e = 0LL;
        if (!scratch.sp_table.has_offset(ks.src0) ||
            __builtin_sub_overflow(scratch.sp_table.offset_of(ks.src0), sp_off, &rel_s) ||
            __builtin_add_overflow(rel_s, static_cast<int64_t>(ks.mem_bytes), &rel_e)) {
          valid_killer = false;
        }
      }
      if (valid_killer) killers[num_killers++] = sole_covering_store;
    }
  } else if (scratch.num_sp_stores > 0u) {
    const uint32_t end_idx = upper_bound_sp_lo(scratch.sp_stores, scratch.num_sp_stores, abs_lo);
    for (uint32_t i = end_idx; i > 0u; --i) {
      if (scratch.work) ++scratch.work->killer_candidates;
      if (scratch.sp_stores_prefix_max_hi[i - 1u] < abs_hi) break;
      const SpAccessEntry& se = scratch.sp_stores[i - 1u];
      if (se.hi < abs_hi || se.inst_id == target_id) continue;
      if (check_rel_ovf) {
        int64_t rel_s = 0LL, rel_e = 0LL;
        if (__builtin_sub_overflow(se.lo, sp_off, &rel_s) ||
            __builtin_add_overflow(rel_s, static_cast<int64_t>(fn.insts[se.inst_id].mem_bytes),
                                   &rel_e)) {
          continue;
        }
      }
      if (num_killers < kMaxLocalKillers) {
        killers[num_killers++] = se.inst_id;
      } else {
        killer_overflow = true;
        break;
      }
    }
  }

  if (!have_chains || killer_overflow) {
    if (scratch.work) ++scratch.work->fallback_queries;
    bool res = false;
    if (check_rel_ovf) {
      auto sp_off_resolve = [&](uint32_t addr, int64_t* out_off) -> bool {
        if (!scratch.sp_table.has_offset(addr)) return false;
        int64_t diff = 0LL;
        if (__builtin_sub_overflow(scratch.sp_table.offset_of(addr), sp_off, &diff)) return false;
        if (out_off) *out_off = diff;
        return true;
      };
      int64_t q_lo = 0LL, q_hi = 0LL;
      if (__builtin_sub_overflow(abs_lo, sp_off, &q_lo) ||
          __builtin_sub_overflow(abs_hi, sp_off, &q_hi)) {
        return true;
      }
      res = memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args, start_tok,
                                        target_id, q_lo, q_hi, sp_off_resolve, scratch.ms_kill);
    } else {
      auto entry_resolve = [&](uint32_t addr, int64_t* out_off) -> bool {
        if (!scratch.sp_table.has_offset(addr)) return false;
        if (out_off) *out_off = scratch.sp_table.offset_of(addr);
        return true;
      };
      res = memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args, start_tok,
                                        target_id, abs_lo, abs_hi, entry_resolve, scratch.ms_kill);
    }
    reach_memo_store(scratch, start_tok, target_id, abs_lo, abs_hi, key_sp_off, mode, res);
    return res;
  }

  auto has_killer_on_chain = [&](uint32_t cid, uint32_t pos_from, uint32_t pos_stop) -> bool {
    for (uint32_t ki = 0u; ki < num_killers; ++ki) {
      const uint32_t kw = killers[ki];
      if (mc.chain_id[kw] == cid) {
        const uint32_t kp = mc.chain_pos[kw];
        if (kp >= pos_from && kp < pos_stop) return true;
      }
    }
    return false;
  };
  auto is_killer = [&](uint32_t id) -> bool {
    for (uint32_t ki = 0u; ki < num_killers; ++ki) {
      if (killers[ki] == id) return true;
    }
    return false;
  };

  // Fast O(1) path when start_tok and target_id lie on the same linear chain.
  if (same_chain_fast) {
    return !has_killer_on_chain(start_cid, mc.chain_pos[start_tok], mc.chain_pos[target_id]);
  }

  const uint32_t s = scratch.ms_kill.next_stamp();
  uint32_t np = 0u;
  scratch.ms_kill.stamp[start_tok] = s;
  scratch.ms_kill.worklist[np++] = start_tok;
  bool result = false;

  while (np != 0u) {
    if (scratch.work) ++scratch.work->reach_walk_nodes;
    const uint32_t id = scratch.ms_kill.worklist[--np];
    if (id == target_id || id >= ni) {
      result = true;
      break;
    }
    if (id != start_tok &&
        reach_memo_lookup(scratch, id, target_id, abs_lo, abs_hi, key_sp_off, mode, &cached)) {
      if (cached) {
        result = true;
        break;
      }
      continue;
    }

    const uint32_t cid = mc.chain_id[id];
    if (cid != kNoVal) {
      const uint32_t pos = mc.chain_pos[id];
      if (target_id < ni && mc.chain_id[target_id] == cid && mc.chain_pos[target_id] >= pos) {
        if (!has_killer_on_chain(cid, pos, mc.chain_pos[target_id])) {
          result = true;
          break;
        }
        continue;
      }
      if (has_killer_on_chain(cid, pos, mc.chain_len[cid])) continue;
      const uint32_t next = mc.chain_exit[cid];
      if (next == target_id || next >= ni) {
        result = true;
        break;
      }
      if (scratch.ms_kill.stamp[next] != s) {
        scratch.ms_kill.stamp[next] = s;
        scratch.ms_kill.worklist[np++] = next;
      }
      continue;
    }

    const IrInst& ins = fn.insts[id];
    if (ins.dead) {
      result = true;
      break;
    }
    if (ins.op == OP_PARAM && ins.reg_class == REG_CLASS_MEM) continue;
    if (ins.op == OP_MEM_STORE && is_killer(id)) continue;
    if (ins.op == OP_PHI) {
      if (!fn.phi_args || !ins.phi_cnt || ins.phi_off > fn.num_phi_args ||
          ins.phi_cnt > fn.num_phi_args - ins.phi_off) {
        result = true;
        break;
      }
      bool hit_target = false;
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        const uint32_t pv = fn.phi_args[ins.phi_off + k].val;
        if (pv == target_id || pv >= ni) {
          hit_target = true;
          break;
        }
        if (scratch.ms_kill.stamp[pv] != s) {
          scratch.ms_kill.stamp[pv] = s;
          scratch.ms_kill.worklist[np++] = pv;
        }
      }
      if (hit_target) {
        result = true;
        break;
      }
    } else {
      const uint32_t next = (ins.op == OP_COPY) ? ins.src0 : ins.mem_token;
      if (next == target_id || next >= ni) {
        result = true;
        break;
      }
      if (scratch.ms_kill.stamp[next] != s) {
        scratch.ms_kill.stamp[next] = s;
        scratch.ms_kill.worklist[np++] = next;
      }
    }
  }

  reach_memo_store(scratch, start_tok, target_id, abs_lo, abs_hi, key_sp_off, mode, result);
  return result;
}

// Inspect the actual incoming memory SSA graph, not instruction order.
// Missing snapshots or malformed tokens cannot prove that a potentially
// observable stack argument is absent.
bool unknown_stack_args_may_read_store(const SsaFunction& fn, uint32_t call_inst_id,
                                        const SsaCallRegSnapshot* snap, bool check_all_stores,
                                        hex::abi::Arm64AbiVariant variant, bool fp_bank_pressure,
                                        CallAbiScratch& scratch, uint32_t& frame_bytes,
                                        bool& mirror_guard) {
  const uint32_t ni = fn.num_insts;
  if (call_inst_id >= ni || !snap || snap->sp >= ni) return true;
  const IrInst& call = fn.insts[call_inst_id];
  if (call.mem_token >= ni) return true;
  if (!scratch.ms.stamp || !scratch.ms.worklist || scratch.ms.cap < ni) return true;

  const bool snap_has_off = scratch.sp_table.has_offset(snap->sp);
  const int64_t snap_sp_off = snap_has_off ? scratch.sp_table.offset_of(snap->sp) : 0LL;
  bool sp_rel_no_sub_ovf = false;
  if (snap_has_off && !scratch.sp_stores_has_overflow) {
    int64_t tmp_lo = 0LL, tmp_hi = 0LL;
    sp_rel_no_sub_ovf =
        scratch.num_sp_stores == 0u ||
        (!__builtin_sub_overflow(scratch.sp_stores_min_lo, snap_sp_off, &tmp_lo) &&
         !__builtin_sub_overflow(scratch.sp_stores_max_hi, snap_sp_off, &tmp_hi));
  }

  auto sp_rel_lambda = [&](uint32_t addr, int64_t* out_off) -> bool {
    return scratch.sp_table.relative_offset(fn.insts, addr, snap->sp, out_off);
  };
  auto may_reach_sp_rel = [&](uint32_t token, uint32_t target, int64_t q_lo, int64_t q_hi,
                              uint32_t sole_store = kNoVal) -> bool {
    int64_t abs_lo = 0LL, abs_hi = 0LL;
    if (snap_has_off && !scratch.sp_stores_has_overflow &&
        !__builtin_add_overflow(q_lo, snap_sp_off, &abs_lo) &&
        !__builtin_add_overflow(q_hi, snap_sp_off, &abs_hi)) {
      return memory_store_may_reach_indexed(fn, token, target, abs_lo, abs_hi, !sp_rel_no_sub_ovf,
                                            sp_rel_no_sub_ovf ? 0LL : snap_sp_off, scratch,
                                            sole_store);
    }
    if (scratch.work) {
      ++scratch.work->reach_queries;
      ++scratch.work->fallback_queries;
    }
    return memory_store_may_reach_fast(fn.insts, ni, fn.phi_args, fn.num_phi_args, token, target,
                                       q_lo, q_hi, sp_rel_lambda, scratch.ms_kill);
  };

  // C1-3a: On a returning non-tail call, find the lowest SP-relative offset of a
  // live, epilogue-restored frame record (x29/x30, IR_MEM_FRAME_RECORD | IR_MEM_CALLEE_SPILL)
  // reaching the call:
  // - If it occupies [sp, #0..7], ordinary stores at off >= 16 are caller locals.
  // - For standard Clang/ARM64 frames (`stp x29, x30, [sp, #N-16]; add x29, sp, #N-16`),
  //   any store at or above the live frame record (off >= returning_frame_record_off)
  //   cannot be an outgoing stack argument (outgoing args start at [sp, #0] and cannot
  //   span across the caller's epilogue-restored frame record).
  const bool returning_call =
      call.op != OP_TAILCALL && scratch.can_reach_return &&
      call.block < fn.num_blocks && scratch.can_reach_return[call.block] != 0u;
  bool has_returning_frame_record = false;
  int64_t returning_frame_record_off = INT64_MAX;
  if (returning_call) {
    for (uint32_t fi = 0u; fi < scratch.num_frame_record_stores; ++fi) {
      if (scratch.work) ++scratch.work->frame_record_candidates;
      const uint32_t fid = scratch.frame_record_stores[fi];
      const IrInst& fv = fn.insts[fid];
      if ((fv.call_arg_flags & IR_MEM_PRE_ESCAPE_SAVE) &&
          !(call.call_arg_flags & IR_CALL_BEFORE_DYNAMIC_ESCAPE)) continue;
      int64_t foff = 0LL, fend = 0LL;
      if (!scratch.sp_table.relative_offset(fn.insts, fv.src0, snap->sp, &foff) ||
          __builtin_add_overflow(foff, static_cast<int64_t>(fv.mem_bytes), &fend)) {
        continue;
      }
      // PR #10016 / 4867976228, test_opaque_stack_window. A live
      // frame record at entry SP-16 bounds the entire outgoing area.
      // This does not identify individual arguments or exclude padding.
      if (snap_has_off && snap_sp_off <= -32 && snap_sp_off >= -(1LL << 20) &&
          snap_sp_off % 16 == 0 && foff == -snap_sp_off - 16 &&
          (fv.mem_flags & IR_MEM_FRAME_RECORD) && fv.mem_bytes == 8u &&
          (fv.block == call.block ? fid < call_inst_id :
              fn.cfg.dom_tin && fn.cfg.dom_tout && fn.dominates(fv.block, call.block)) &&
          may_reach_sp_rel(call.mem_token, fid, foff, fend))
        frame_bytes = static_cast<uint32_t>(-snap_sp_off);
      if (foff <= 0LL && fend >= 8LL && may_reach_sp_rel(call.mem_token, fid, 0LL, 8LL)) {
        has_returning_frame_record = true;
        returning_frame_record_off = 0LL;
        break;
      }
      if (foff >= 0LL && fend > foff && may_reach_sp_rel(call.mem_token, fid, foff, fend)) {
        if (!has_returning_frame_record || foff < returning_frame_record_off) {
          has_returning_frame_record = true;
          returning_frame_record_off = foff;
        }
      }
    }
  }
  // PR #10016 reviews 047a99d6 / 4867976228 & a9bbc3ed / 4868479988:
  // A post-call load (whether of an ordinary local or of a non-spill saved
  // callee-saved register such as `str x19, [sp]; bl opaque; ldr x19, [sp]`)
  // does NOT prove that an opaque callee cannot read `[sp, #0..)` as a stack
  // or variadic argument (a callee that only reads its stack argument leaves
  // the slot intact for the reload). Only independently proven exclusions
  // (pure callee-save spills filtered by is_stack_store, a live returning
  // frame-record upper bound, proven zero-stack self-recursion, or a known
  // non-variadic prototype) may exclude a reaching store.
  // Regression: test_ir_ssa_call_abi_native.cpp.

  // Review 4923359858, test_checked_frame_guard. A padded aggregate
  // can have its only initialized word at SP+8. Require the guard to be
  // outside the first direct aggregate. Other outgoing stores
  // are checked for reachability below, including every lower argument.
  // A store on a later, disjoint exit cannot be such an argument
  // (test_guard_with_later_local_store).
  // A failure call may be followed by cleanup blocks. Preserve their
  // effects and only extend the frame interpretation to dominated calls.
  const bool on_failure_path = scratch.guard_failure_block != kNoVal &&
      (scratch.guard_failure_block == call.block ||
       (fn.cfg.dom_tin && fn.cfg.dom_tout && fn.dominates(scratch.guard_failure_block, call.block)));
  // #10016 review 4923537849, test_guard_hfa_window: five observed
  // FP arguments leave fewer than four registers for an HFA or HVA.
  // The latter can use SP+56 even when no lower field is initialized
  // (review 4924150584). Distinguish materialized FP arguments from
  // possible forwarding, which is also relevant when GP already overflowed.
  const int64_t first_arg_bytes = fp_bank_pressure ? 64 : 16;
  int64_t guard_off = 0;
  const bool guard_above_arg_window =
      scratch.guard_store != kNoVal && (returning_call || on_failure_path) &&
      sp_rel_lambda(fn.insts[scratch.guard_store].src0, &guard_off) && guard_off >= first_arg_bytes;

  // #10016 / 4924831895, test_forwarded_guard_window. A caller
  // can forward V0..V4 without a single FP write. SP+48 is then
  // reachable by a four-vector argument below a checked guard at +72.
  // Count whole 16-byte lanes below the guard. A possible overlap
  // with the guard itself is handled by copying the bounded window.
  // In corpus 2348 an earlier BL can reach the same snapshot.
  // A mixed PHI is not evidence of an intact incoming register bank.
  bool forwarded = guard_above_arg_window && !fp_bank_pressure;
  for (uint32_t r = 0u; forwarded && r < 5u; ++r) {
    forwarded = all_reaching_leaves(fn, snap->vec[r], scratch.ms, [r](const IrInst& v) {
      return v.op == OP_PARAM && v.reg_class == REG_CLASS_VEC && v.imm == r;
    });
  }
  const int64_t field_window = forwarded ? (guard_off < 64 ? guard_off - guard_off % 16 : 64)
                                         : first_arg_bytes;

  // The explicit object address must start inside an unwritten first
  // argument window. Keep SP+0 and padded SP+8 arguments unresolved.
  int64_t object_off = 0;
  int64_t first_store_off = 0;
  const bool guarded_object = guard_above_arg_window && scratch.local_field_store && snap_has_off &&
      !__builtin_sub_overflow(scratch.sp_stores_min_lo, snap_sp_off, &first_store_off) &&
      first_store_off >= 16 &&
      !__builtin_sub_overflow(scratch.local_object_base, snap_sp_off, &object_off) &&
      object_off >= 0 && object_off < 16;

  const bool darwin_cold_noreturn =
      (variant == hex::abi::Arm64AbiVariant::DARWIN_ARM64 ||
       variant == hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64) &&
      call.op != OP_TAILCALL && scratch.can_reach_return &&
      call.block < fn.num_blocks && scratch.can_reach_return[call.block] == 0u;

  const uint32_t st = scratch.ms.next_stamp();
  uint32_t np = 0u;
  scratch.ms.stamp[call.mem_token] = st;
  scratch.ms.worklist[np++] = call.mem_token;

  while (np != 0u) {
    if (scratch.work) ++scratch.work->incoming_nodes;
    const uint32_t id = scratch.ms.worklist[--np];
    if (id >= ni) return true;
    const IrInst& v = fn.insts[id];
    if (v.dead) return true;
    if (v.op == OP_PARAM && v.reg_class == REG_CLASS_MEM) continue;
    // F-03: Under Darwin ARM64 / Swift, anonymous variadic arguments start at
    // [sp, #0..]. On a cold non-returning call, even a store marked
    // IR_MEM_FRAME_RECORD, IR_MEM_CALLEE_SPILL, or IR_MEM_PROLOGUE_CALLEE_SAVE
    // that occupies [sp, #0..7] is live in memory and not restored on this path,
    // so fail closed.
    if (darwin_cold_noreturn && v.op == OP_MEM_STORE && !v.dead &&
        ((v.mem_flags & (IR_MEM_FRAME_RECORD | IR_MEM_CALLEE_SPILL)) != 0u ||
         (v.call_arg_flags & IR_MEM_PROLOGUE_CALLEE_SAVE) != 0u) &&
        scratch.sp_table.is_derived(v.src0)) {
      int64_t foff = 0LL, fend = 0LL;
      if (v.mem_bytes == 0u ||
          !scratch.sp_table.relative_offset(fn.insts, v.src0, snap->sp, &foff) ||
          __builtin_add_overflow(foff, static_cast<int64_t>(v.mem_bytes), &fend)) {
        return true;
      }
      if (fend > 0LL && foff < 8LL &&
          may_reach_sp_rel(call.mem_token, id, (foff < 0LL) ? 0LL : foff,
                           (fend < 8LL) ? fend : 8LL)) {
        return true;
      }
    }
    if (check_all_stores && is_stack_store(scratch.sp_table, v)) {
      int64_t off = 0LL, end = 0LL;
      if (v.mem_bytes == 0u ||
          !scratch.sp_table.relative_offset(fn.insts, v.src0, snap->sp, &off) ||
          __builtin_add_overflow(off, static_cast<int64_t>(v.mem_bytes), &end)) {
        return true;
      }
      // F-02: Inspect all reaching stack stores with end > 0 (including ordinary
      // stores at off >= 8, e.g. 2nd stack word with uninitialized padding at [sp, #0]),
      // unless a live epilogue-restored frame record sits at or below `off` on a
      // returning call.
      const bool above_returning_frame_record =
          has_returning_frame_record && off >= returning_frame_record_off;
      const bool checked_guard = guard_above_arg_window && id == scratch.guard_store;
      // #10016 / 4924167773, test_forwarded_guard_window. SP+24 may
      // also be consumed by a stacked HFA. Keep the guard inference,
      // but transfer its actual bytes and copy back before the check.
      if (checked_guard && forwarded && off < 64 && !above_returning_frame_record &&
          may_reach_sp_rel(call.mem_token, id, off, end)) {
        // #10016 / 4930033542. Swift self can expose the guarded
        // frame itself, invalidating its private-copy bound.
        if (variant == hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64 &&
            scratch.sp_table.is_derived(snap->gp[20])) return true;
        // #10016, test_forwarded_guard_window. Even the high half
        // of Q3 at SP+56 is observable. Preserve the requirement
        // when the frame bound is missing so Display reports the gap.
        // #10016 / 4931948652, test_guarded_object_fields. Reloading
        // the other half of this Q lane cannot exclude a stacked HVA.
        mirror_guard = true;
      }
      // On the mismatch edge the normal epilogue is bypassed. Only
      // independently verified saves above the guard remain frame data.
      const bool failure_save = guard_above_arg_window && on_failure_path &&
          (v.call_arg_flags & IR_MEM_PROLOGUE_CALLEE_SAVE) && off > 0 &&
          scratch.sp_table.has_offset(v.src0) && scratch.sp_table.offset_of(v.src0) >
              scratch.sp_table.offset_of(fn.insts[scratch.guard_store].src0);
      // An object address passed elsewhere cannot distinguish a slot
      // inside a four-double HFA or a stacked HVA from a reloaded field
      // (review 4924150584, test_guard_hfa_window, SP+48 below guard).
      const bool local_field = guarded_object && off >= 32 && off >= field_window &&
                               scratch.local_field_store[id];
      if (end > 0LL && !above_returning_frame_record && !checked_guard && !failure_save && !local_field) {
        const bool full_slot_no_other_killer =
            (off >= 0LL && scratch.store_no_other_killer &&
             scratch.store_no_other_killer[id] != 0u);
        const uint32_t sole_for_store = full_slot_no_other_killer ? id : kNoVal;
        if (may_reach_sp_rel(call.mem_token, id, (off < 0LL) ? 0LL : off, end, sole_for_store)) {
          return true;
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

// #10016, test_unprototyped_indirect_result. The call may be the only
// writer of an aggregate. X8 is absent from the ordinary GP prefix. Its
// pre-call snapshot survives DCE even when forming the address is dead.
// A field read alone cannot tell us the full object size or return type.
bool reads_indirect_result(const SsaFunction& fn, CallAbiScratch& scratch,
                           const SsaCallRegSnapshot& snap, uint32_t call) {
  const auto& sp = scratch.sp_table;
  const uint32_t x8 = snap.gp[8];
  if (!scratch.num_sp_loads || !sp.has_offset(x8) || !sp.has_offset(snap.sp) ||
      fn.insts[call].op == OP_TAILCALL || scratch.sp_stores_has_overflow) return false;
  const int64_t base = sp.offset_of(x8);
  if (base < sp.offset_of(snap.sp) || base >= 0) return false;
  // #10016, test_unprototyped_indirect_result. MOV X0,X8 leaves
  // both registers pointing at the object. Neither copy direction
  // rules out a callee writing [X8+24]. Follow the actual memory use.
  const auto& site = fn.insts[call];
  // Bound the candidate object by the protected frame area. A restore
  // above it is not evidence of an indirect result. Use memory SSA across
  // CFG edges: an earlier initializer or a later write cannot kill the
  // call's definition. A covering store between call and load can.
  // See test_x8_result_memory_paths.
  int64_t limit = 0;
  auto bound_by = [&](uint32_t id) {
    if (id >= fn.num_insts || !sp.has_offset(fn.insts[id].src0)) return;
    const IrInst& save = fn.insts[id];
    const int64_t off = sp.offset_of(save.src0);
    if (off < base || off >= limit) return;
    // #10016, test_x8_spill_paths: a shrink-wrapped save at SP+16
    // in a sibling branch cannot exclude a result field at SP+24.
    if ((save.call_arg_flags & IR_MEM_PRE_ESCAPE_SAVE) &&
        !(site.call_arg_flags & IR_CALL_BEFORE_DYNAMIC_ESCAPE)) return;
    if (save.block == site.block ? id >= call :
        (!fn.cfg.dom_tin || !fn.cfg.dom_tout || !fn.dominates(save.block, site.block))) return;
    if (memory_store_may_reach_indexed(fn, site.mem_token, id, off, off + save.mem_bytes,
                                       false, 0LL, scratch)) limit = off;
  };
  bound_by(scratch.guard_store);
  for (uint32_t k = 0u; k < scratch.num_frame_record_stores; ++k)
    bound_by(scratch.frame_record_stores[k]);
  if (limit <= base) return false;
  uint32_t k = upper_bound_sp_lo(scratch.sp_loads, scratch.num_sp_loads, limit - 1);
  while (k) {
    const auto& row = scratch.sp_loads[--k];
    if (row.lo < base) break;
    if (row.hi > limit) continue;
    if (memory_store_may_reach_indexed(fn, fn.insts[row.inst_id].mem_token, call,
                                       row.lo, row.hi, false, 0LL, scratch)) return true;
  }
  return false;
}

void bind_prepared_x8(const SsaFunction& fn, SsaCallSite& site, const SsaCallRegSnapshot& before) {
  // #10016 / 4928805205, test_capture_nonlocal_x8. The
  // captured BL can write to MOV X8,X1 even without an SP
  // alias. Bind explicit X8 definitions independently of the
  // local-result heuristic. An untouched entry X8 or a volatile
  // call clobber does not itself establish a result argument.
  if (before.gp[8] < fn.num_insts) {
    const auto& x8 = fn.insts[before.gp[8]];
    site.forwards_entry_x8 = x8.op == OP_PARAM && x8.reg_class == REG_CLASS_GP && x8.imm == 8u;
    if (x8.op != OP_CALL_CLOBBER && !site.forwards_entry_x8)
      site.sret_value_id = before.gp[8];
  }
}

void clear_site(SsaCallSite& s) {
  __builtin_memset(&s, 0, sizeof(s));
  s.call_inst_id = kNoVal;
  s.sret_value_id = kNoVal;
  s.bridge_gp_prefix = 0xffu;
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
                                     SsaCallAbiTable* out, SsaCallAbiWorkStats* work,
                                     bool plan_guard_copy) {
  if (!out) return HEX_ERR_INVALID_ARG;
  if (work) *work = SsaCallAbiWorkStats{};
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
  scratch.work = work;
  identify_checked_frame_guard(fn, scratch);
  identify_guarded_fields(fn, scratch, out_arena);

  bool has_stack_store = false;
  bool has_any_sp_store = false;
  bool has_caller_stack_arg_copy = false;
  bool has_any_self_call = false;
  bool has_any_tailcall = false;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (!ins.dead) {
      if (ins.op == OP_TAILCALL) has_any_tailcall = true;
      if (ins.op == OP_CALL && fn.base_addr != 0ULL && ins.imm == fn.base_addr) {
        has_any_self_call = true;
      }
    }
    if (ins.op == OP_MEM_STORE && !ins.dead && scratch.sp_table.is_derived(ins.src0)) {
      has_any_sp_store = true;
    }
    if (is_stack_store(scratch.sp_table, ins)) {
      has_stack_store = true;
      if (!has_caller_stack_arg_copy &&
          stores_caller_stack_arg(fn, ins, scratch.sp_table, scratch.ms)) {
        has_caller_stack_arg_copy = true;
      }
    }
  }

  // PR #10016 (PR10016-SELF-STACK-ARGS): For a direct self-recursive call
  // (`bl fn.base_addr`), the callee's complete machine code is `fn` itself.
  // If `fn` has no tail calls (which could forward caller stack args), no
  // memory access at or above `entry_sp` (or at an unknown SP offset), and no
  // SP-derived pointer at `offset >= 0` or unknown offset escaping to memory,
  // calls, or return (which excludes Darwin `va_start` = `entry_sp + 0`), then
  // `fn` provably reads zero outgoing stack arguments.
  // Regression: test_ir_ssa_call_abi_native::test_self_recursive_stack_args_proof.
  bool self_reads_no_caller_stack_args =
      has_any_self_call && !has_any_tailcall && fn.base_addr != 0ULL &&
      scratch.sp_table.entry_sp_id != kNoVal;
  if (self_reads_no_caller_stack_args) {
    auto unsafe_sp_ptr = [&](uint32_t v) -> bool {
      if (v == kNoVal || v >= fn.num_insts) return false;
      return scratch.sp_table.is_derived(v);
    };
    for (uint32_t i = 0u; i < fn.num_insts && self_reads_no_caller_stack_args; ++i) {
      const IrInst& ins = fn.insts[i];
      if (ins.dead) continue;
      if (fn.cfg.reachable_mask && ins.block < fn.num_blocks && !fn.cfg.reachable_mask[ins.block]) {
        continue;
      }
      const bool is_mem_op =
          ins.op == OP_MEM_LOAD || ins.op == OP_LOAD || ins.op == OP_ATOMIC_LOAD ||
          ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE ||
          ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS ||
          (ins.op == OP_NEON_INTRINSIC &&
           (ins.subop == 0xFDu || ins.subop == 0xFEu ||
            ins.subop == IR_NEON_LD1R || ins.subop == IR_NEON_LD_LANE ||
            ins.subop == IR_NEON_ST_LANE || ins.subop == IR_NEON_LD_STRUCT_LANE ||
            ins.subop == IR_NEON_ST_STRUCT_REG));
      if (is_mem_op && scratch.sp_table.is_derived(ins.src0)) {
        if (!scratch.sp_table.has_offset(ins.src0)) {
          self_reads_no_caller_stack_args = false;
          break;
        }
        int64_t lo = scratch.sp_table.offset_of(ins.src0);
        if ((ins.op == OP_ATOMIC_LOAD || ins.op == OP_ATOMIC_STORE) && ins.src1 != kNoVal) {
          if (__builtin_add_overflow(lo, static_cast<int64_t>(ins.imm), &lo)) {
            self_reads_no_caller_stack_args = false;
            break;
          }
        }
        // Compute the full architectural byte extent accessed from ins.src0.
        // PR #10016 review 20e0efb8-89c6-481b-9d92-f04b72088578 (HeyDeer) and
        // BUG_0003 (Devin): NEON multi-register interleaved struct loads/stores
        // (IR_NEON_LD_STRUCT_LANE / IR_NEON_ST_STRUCT_REG) store 1-register size
        // in mem_bytes, while the actual contiguous span is (nregs * reg_bytes)
        // encoded in imm (k = (imm >> 16) & 0xFF, reg_bytes = (imm & 1) ? 16 : 8).
        // Fail closed whenever the byte extent cannot be proved.
        // Regression: test_self_recursive_stack_args_proof (LD2 straddling entry_sp).
        uint32_t mbytes = 0u;
        if (ins.op == OP_NEON_INTRINSIC) {
          if (ins.subop == IR_NEON_LD_STRUCT_LANE || ins.subop == IR_NEON_ST_STRUCT_REG) {
            const uint32_t nregs = static_cast<uint32_t>((ins.imm >> 16u) & 0xFFu);
            const uint32_t reg_bytes = (ins.imm & 1ULL) != 0ULL ? 16u : 8u;
            if (nregs < 1u || nregs > 4u) {
              self_reads_no_caller_stack_args = false;
              break;
            }
            mbytes = nregs * reg_bytes;
          } else if (ins.subop == IR_NEON_LD_LANE || ins.subop == IR_NEON_ST_LANE) {
            const uint32_t elog = static_cast<uint32_t>((ins.imm >> 8u) & 0xFFu);
            if (elog > 3u) {
              self_reads_no_caller_stack_args = false;
              break;
            }
            mbytes = 1u << elog;
          } else if (ins.subop == IR_NEON_LD1R) {
            const uint32_t elog = static_cast<uint32_t>(ins.imm & 0xFu);
            if (elog > 3u) {
              self_reads_no_caller_stack_args = false;
              break;
            }
            mbytes = 1u << elog;
          } else {
            // Unknown NEON memory subop (e.g. 0xFD / 0xFE): fail closed.
            self_reads_no_caller_stack_args = false;
            break;
          }
        } else {
          if (ins.mem_bytes == 0u) {
            self_reads_no_caller_stack_args = false;
            break;
          }
          mbytes = static_cast<uint32_t>(ins.mem_bytes);
        }
        int64_t hi = 0LL;
        if (__builtin_add_overflow(lo, static_cast<int64_t>(mbytes), &hi) || hi > 0LL) {
          self_reads_no_caller_stack_args = false;
          break;
        }
      }
      if (ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE ||
          ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS) {
        if (unsafe_sp_ptr(ins.src1) ||
            ((ins.op == OP_ATOMIC_STORE || ins.op == OP_ATOMIC_CAS) && unsafe_sp_ptr(ins.src2))) {
          self_reads_no_caller_stack_args = false;
          break;
        }
      } else if (ins.op == OP_CALL || ins.op == OP_ICALL) {
        if (unsafe_sp_ptr(ins.src0) || unsafe_sp_ptr(ins.src1) || unsafe_sp_ptr(ins.src2)) {
          self_reads_no_caller_stack_args = false;
          break;
        }
        if (fn.call_args && ins.call_arg_cnt > 0u &&
            ins.call_arg_off <= fn.num_call_args &&
            ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off) {
          for (uint32_t a = 0u; a < ins.call_arg_cnt; ++a) {
            if (unsafe_sp_ptr(fn.call_args[ins.call_arg_off + a])) {
              self_reads_no_caller_stack_args = false;
              break;
            }
          }
        }
        const SsaCallRegSnapshot* csnap =
            scratch.call_snap_by_inst ? scratch.call_snap_by_inst[i] : find_snapshot(fn, i);
        if (csnap) {
          for (uint32_t r = 0u; r < 9u && r < kCallSnapGpRegs; ++r) {
            if (unsafe_sp_ptr(csnap->gp[r])) {
              self_reads_no_caller_stack_args = false;
              break;
            }
          }
        }
      }
    }
    for (uint32_t b = 0u; b < fn.num_blocks && self_reads_no_caller_stack_args; ++b) {
      if (fn.cfg.reachable_mask && !fn.cfg.reachable_mask[b]) continue;
      if (fn.terms[b].op == TERM_RET && unsafe_sp_ptr(fn.terms[b].val)) {
        self_reads_no_caller_stack_args = false;
        break;
      }
    }
  }

  // #10016, test_frame_tail_transfer (1878, 1879, 1982). BL with a
  // stack pointer in X0 is followed by LDP FP,LR; ADD SP; B target.
  // Only that complete epilogue can forward every returned register
  // without a C call between BL and B. Reject additional instructions,
  // partial restores, indirect branches and non-entry paths.
  auto restores_before_tail = [&](const IrInst& call, int64_t sp) {
    if (n != 2u || fn.num_blocks != 1u || !fn.terms || !fn.dec || fn.word_count < 4u ||
        call.op != OP_CALL || call.block != 0u || sp > -32 || sp < -4096 ||
        fn.terms[0].op != TERM_TAILCALL || fn.terms[0].val >= fn.num_insts) return false;
    const auto& tail = fn.insts[fn.terms[0].val];
    const auto* d = fn.dec + fn.word_count - 4u;
    return d[0].pc == call.pc && d[0].kind == DEC_BL && d[0].target_addr == call.imm &&
           d[1].pc == call.pc + 4u && d[2].pc == call.pc + 8u && d[3].pc == call.pc + 12u &&
           d[1].kind == DEC_LDP && !d[1].subop && !d[1].flags && d[1].width == 64u &&
           d[1].rn == 31u && d[1].rd == 29u && d[1].rm == 30u && d[1].imm_s == -sp - 16 &&
           d[2].kind == DEC_SP_ADD_IMM && d[2].imm_s == -sp &&
           d[3].kind == DEC_B_TAIL && d[3].pc == tail.pc && d[3].target_addr == tail.imm &&
           tail.op == OP_TAILCALL && !tail.dead && !tail.subop && tail.imm != fn.base_addr;
  };
  auto entry_vectors_from = [&](const SsaCallRegSnapshot& snap, uint32_t first) {
    for (uint32_t r = first; r < kCallSnapVecRegs; ++r) {
      const auto id = snap.vec[r];
      if (id >= fn.num_insts || fn.insts[id].op != OP_PARAM ||
          fn.insts[id].reg_class != REG_CLASS_VEC || fn.insts[id].imm != r) return false;
    }
    return true;
  };
  bool has_stack_bridge = false;
  auto bind_stack = [&](SsaCallSite& s, const SsaCallRegSnapshot& snap, uint32_t frame_bytes, bool mirror_guard) {
    const auto& ins = fn.insts[s.call_inst_id];
    if (!s.unprototyped_stack_args_unknown && !mirror_guard) return;
    // #10016 / 4930033542, test_swift_guard_context. A guard at SP+24
    // can be the only observable stack argument. Losing the transfer
    // plan must not turn that requirement into a register-only call.
    // Copies and joins of the same Swift entry context are reversible.
    const bool entry_self = variant != hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64 ||
        all_reaching_leaves(fn, snap.gp[20], scratch.ms, [](const IrInst& v) {
          return v.op == OP_PARAM && v.reg_class == REG_CLASS_GP && v.imm == 20u;
        });
    // #10016 / 4867976228, test_frame_gp_alias. A fixed pointer
    // into the outgoing arguments can also observe the saved FP/LR.
    // Keep both stores, and reserve the frame at its original SP for BL.
    // The prologue evidence alone never permits spill elimination.
    const bool tail = !frame_bytes && scratch.sp_table.has_offset(snap.sp) &&
        restores_before_tail(ins, scratch.sp_table.offset_of(snap.sp));
    // LDR D0 is a prepared input, not a forwarded entry value.
    // All other lanes must independently reach this BL from entry.
    const bool vectors = s.forwards_entry_vectors ||
        (tail && s.q0_input == SsaCallSite::Q0Input::Load && entry_vectors_from(snap, 1u));
    // #10016, test_guard_before_frame_escape (1204). A later BL
    // receives SP+8 and can inspect the saved FP/LR. For the first
    // BL only, copy the checked guard below that pair. No argument
    // may already point into the frame, including an unbound lane.
    // #10016, test_guard_before_frame_escape (1300). Display never
    // copies this prefix back. Do not turn a subsequent local store
    // into a stack-argument diagnostic just for the executable helper.
    bool guard_prefix = plan_guard_copy && mirror_guard && !s.unprototyped_stack_args_unknown &&
        variant == hex::abi::Arm64AbiVariant::AAPCS64 && &s == sites &&
        ins.block == 0u && n > 1u && !tail;
    if (!frame_bytes && (n == 1u || tail || guard_prefix) && ins.op == OP_CALL && s.forward_entry_gp_tail &&
        vectors && s.bridge_gp_prefix <= 8u && scratch.sp_table.has_offset(snap.sp) &&
        // #10016 / 4938219629, test_frame_gp_alias_execution. The saved
        // pair does not by itself prove that X29 points at the record.
        scratch.sp_table.has_offset(snap.gp[29]) && scratch.sp_table.offset_of(snap.gp[29]) == -16) {
      const auto sp = scratch.sp_table.offset_of(snap.sp);
      uint8_t mask = 0u;
      for (uint32_t r = 0u; r < 8u; ++r) {
        const auto id = snap.gp[r];
        if (!scratch.sp_table.is_derived(id) && !scratch.sp_table.has_offset(id)) continue;
        if (guard_prefix) { guard_prefix = false; break; }
        if (id >= fn.num_insts || r >= s.bridge_gp_prefix || fn.insts[id].width != 64u ||
            !scratch.sp_table.has_offset(id) || scratch.sp_table.offset_of(id) < sp ||
            scratch.sp_table.offset_of(id) >= -16) { mask = 0u; break; }
        mask |= 1u << r;
      }
      if ((mask || guard_prefix) && sp <= -32 && sp >= -4096 && sp % 16 == 0) {
        for (uint32_t j = 0u; j < scratch.num_frame_record_stores; ++j) {
          const auto id = scratch.frame_record_stores[j];
          if (id + 1u >= s.call_inst_id) continue;
          const auto& fp = fn.insts[id];
          const auto& lr = fn.insts[id + 1u];
          auto saved = [&](const IrInst& v, uint32_t reg, int64_t off) {
            return !v.dead && v.block == ins.block && v.op == OP_MEM_STORE && v.mem_bytes == 8u &&
                   (v.call_arg_flags & IR_MEM_PROLOGUE_CALLEE_SAVE) && v.src1 < fn.num_insts &&
                   fn.insts[v.src1].op == OP_CALLEE_SAVED && fn.insts[v.src1].slot == kSlotX0 + reg &&
                   scratch.sp_table.has_offset(v.src0) && scratch.sp_table.offset_of(v.src0) == off;
          };
          if (fp.pc == lr.pc && saved(fp, 29u, -16) && saved(lr, 30u, -8)) {
            // #10016 / 4939459887, test_frame_tail_transfer. A terminal
            // shim saves FP/LR before C runs. LDR D0,[X1] can still see
            // the old bytes at entry SP-16. Do not hoist the save past
            // a possible reader, including an earlier control-flow block.
            if (mask) {
              for (uint32_t k = 0u; k < fn.num_insts; ++k) {
                const auto& v = fn.insts[k];
                if (v.dead || (v.block == fp.block && k >= id)) continue;
                // A direct global load (test_terminal_frame_after_branch,
                // corpus 1038) cannot alias the stack. Its result can.
                uint64_t address;
                if ((v.op == OP_MEM_LOAD || v.op == OP_LOAD) &&
                    direct_global_address(fn, v.src0, address)) continue;
                if (v.op == OP_LOAD || v.op == OP_MEM_LOAD || ir_op_is_atomic(v.op) ||
                    (v.op == OP_NEON_INTRINSIC && !register_only_neon(v.subop)) ||
                    v.op == OP_SYS_INTRINSIC) {
                  s.unprototyped_stack_args_unknown = true;
                  return;
                }
              }
            }
            frame_bytes = static_cast<uint32_t>(-sp);
            s.frame_gp_mask = mask;
            s.frame_tail = tail;
            s.guard_before_escape = guard_prefix;
            break;
          }
        }
      }
    }
    if (!entry_self || !frame_bytes || s.indirect_result_unknown || s.bridge_gp_prefix > 8u ||
        scratch.sp_table.is_derived(snap.gp[8]) || scratch.sp_table.has_offset(snap.gp[8]) ||
        (ins.op == OP_CALL && ins.imm == fn.base_addr) || (ins.call_arg_flags & IR_CALL_ARG_MISSING_WIDE)) {
      s.unprototyped_stack_args_unknown = true;
      return;
    }
    s.outgoing_frame_bytes = frame_bytes;
    has_stack_bridge = true;
    if (!s.forward_entry_gp_tail || !vectors) return;
    s.capture_call_outputs = true;
    for (uint32_t r = 0u; r < 8u; ++r) s.arg_value_ids[r] = snap.gp[r];
    bind_prepared_x8(fn, s, snap);
  };
  uint32_t k = 0u;
  for (uint32_t i = 0u; i < fn.num_insts && k < n; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead || (ins.op != OP_CALL && ins.op != OP_ICALL && ins.op != OP_TAILCALL)) continue;
    SsaCallSite& s = sites[k++];
    clear_site(s);
    s.call_inst_id = i;
    s.target = (ins.op == OP_CALL || (ins.op == OP_TAILCALL && ins.subop == 0u)) ? ins.imm : 0ULL;

    hex::abi::CallPrototype proto{};
    const bool resolved = lookup && lookup->resolve && lookup->resolve(lookup->user, s.target, i, &proto);
    const bool have = resolved && proto.has_args;
    if (!have) {
      // Guard (PR #10016 review thread 4838360598, regression
      // test_ir_decompile_native test_return_only_fp_prototype): `double
      // g()` declared without its parameters already tells SSA that D0 is the
      // 64-bit result. Dropping it here let C lowering infer the call's type
      // from an S0 read and call g as `float (*)()`. Bind the declared scalar
      // FP result; the arguments stay unprototyped.
      // #10016 review 4924150592, test_x8_tail_result_only: B target
      // still needs the declared X8 binding, but defines no local D0.
      if (resolved && proto.has_return && !proto.caller_inferred) {
        hex::decomp::ir::IrCallSiteMaterialization rm{};
        hex::decomp::ir::materialize_call_abi(variant, s.target, proto, rm);
        // A declared indirect return does not supply the absent input
        // prototype. Report the missing binding without claiming a
        // materialized sret argument on this unprototyped site.
        if (rm.uses_x8_sret) s.indirect_result_unknown = true;
        if (ins.op != OP_TAILCALL && !rm.ret.partial &&
            rm.ret.kind == hex::decomp::ir::CallReturnKind::FP_SCALAR &&
            !rm.uses_x8_sret && rm.ret.reg_count == 1u && (rm.ret.bits == 32u || rm.ret.bits == 64u) &&
            rm.ret.regs[0].bank == hex::abi::RegBank::FP && rm.ret.regs[0].index == 0u) {
          const uint32_t v = find_call_defined_value(fn, i, rm.ret.regs[0]);
          if (v != kNoVal) {
            s.ret_only_bound = true;
            s.abi.ret = rm.ret;
            s.abi.ret.ir_value_ids[0] = v;
            s.ret_value_ids[0] = v;
            s.ret_value_count = 1u;
          }
        }
      }
      // G9: do not invent an argument count or return shape.
      s.has_proto = false;
      s.partial = true;
      // GP and FP/SIMD banks overflow independently. Aggregates can spill
      // before a bank is full: a two-register GP aggregate with only x7
      // left, or a four-member HFA/HVA with only v5..v7 left.
      // Guessed arguments are emitted as a GP prefix and then an FP prefix.
      const SsaCallRegSnapshot* snap = scratch.call_snap_by_inst ? scratch.call_snap_by_inst[i] : find_snapshot(fn, i);
      if (snap && !(resolved && proto.has_return && !proto.caller_inferred))
        s.indirect_result_unknown = reads_indirect_result(fn, scratch, *snap, i);
      const bool valid_args = snap &&
          (ins.call_arg_cnt == 0u ||
           (fn.call_args && ins.call_arg_off <= fn.num_call_args &&
            ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off));
      // #10016, test_unprototyped_indirect_result. Preserve the address
      // even if DCE removes ADD X8,SP,#n. A shared base requires
      // explicit register binding without Clang's noalias sret. Do not infer
      // a prototype for holes, reordered inputs or mixed register banks.
      // #10016, test_indirect_stack_window. BLR also has a GP
      // argument prefix. Its target occupies src0, never an argument.
      if (valid_args && (ins.op == OP_CALL || (ins.op == OP_ICALL && !s.indirect_result_unknown)) &&
          !(resolved && proto.has_return && !proto.caller_inferred) && ins.call_arg_cnt <= 8u) {
        bool eligible = true, shared = false;
        const auto& sp = scratch.sp_table;
        const uint32_t fallback[] = {ins.src0, ins.src1, ins.src2};
        const uint32_t start = ins.op == OP_ICALL ? 1u : 0u;
        const uint32_t count = ins.call_arg_cnt ? ins.call_arg_cnt : 3u - start;
        uint32_t prefix = 0u;
        for (; prefix < count; ++prefix) {
          const uint32_t id = ins.call_arg_cnt ? fn.call_args[ins.call_arg_off + prefix] : fallback[start + prefix];
          if (!ins.call_arg_cnt && id == kNoVal) break;
          // #10016, test_x8_zero_q0_after_call. FMOV S0,WZR
          // clears Q0, including its upper bits. #10016, corpus 4069,
          // test_scalar_q0_after_call: this also holds for an ordinary
          // direct call with captured GP lanes and no local result.
          if (((s.indirect_result_unknown && shared && prefix == 1u) ||
               (!s.indirect_result_unknown && ins.op == OP_CALL && snap->vec[1] < id)) &&
              prefix + 1u == ins.call_arg_cnt &&
              id < fn.num_insts && id == snap->vec[0] && id != snap->gp[prefix]) {
            const auto& v = fn.insts[id];
            const auto word = (v.pc - fn.base_addr) / 4u;
            const auto* d = fn.dec && word < fn.word_count ? &fn.dec[word] : nullptr;
            if (d && d->pc == v.pc && d->kind == DEC_FP_MOV && d->subop == FP_MOV_FROM_GP &&
                d->rd == 0u && d->rn == 31u && d->width == 32u &&
                !v.dead && v.reg_class == REG_CLASS_VEC && v.op == OP_FP_MOV &&
                v.subop == FP_MOV_IMM && v.width == 32u && v.imm == 0u &&
                v.block == ins.block && snap->vec[1] < fn.num_insts &&
                // #10016, test_zero_after_call_join (2555). CBZ skips
                // a BL before FMOV S0,WZR. Every Q1 leaf must be a
                // full call output. CallBankPeers still checks every
                // forwarded lane against that path's producer.
                (fn.insts[snap->vec[1]].op == OP_CALL_CLOBBER ||
                 (!s.indirect_result_unknown && ins.op == OP_CALL &&
                  fn.insts[snap->vec[1]].op == OP_PHI && variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
                  all_reaching_leaves(fn, snap->vec[1], scratch.ms, [](const IrInst& x) {
                    return x.op == OP_CALL_CLOBBER && x.reg_class == REG_CLASS_VEC &&
                           x.subop == CLOBBER_FULL && x.imm == 1u;
                  })))) {
              s.q0_input = SsaCallSite::Q0Input::Zero;
              break;
            }
          }
          // #10016, test_loaded_q0_after_call (3954, 4344).
          // A final load after the producer replaces all of Q0.
          // Require Q1 as the unchanged peer for both
          // the omitted GP arguments and the remaining vector lanes.
          if (ins.op == OP_CALL && prefix + 1u == ins.call_arg_cnt &&
              id < i && id == snap->vec[0] && id != snap->gp[prefix] &&
              snap->vec[1] < id) {
            const auto& v = fn.insts[id];
            const auto& peer = fn.insts[snap->vec[1]];
            // #10016, test_scalar_q0_after_call (2451, 2592, 3627).
            // LDR D0 clears the upper half. Require a decoded scalar
            // load into D0, never a partial lane write or a GP load.
            const auto word = (v.pc - fn.base_addr) / 4u;
            const auto* d = fn.dec && word < fn.word_count ? &fn.dec[word] : nullptr;
            const bool wide = ins.call_arg_flags & IR_CALL_ARG_UNPROTOTYPED_WIDE;
            // #10016, test_immediate_s0_after_call (4181). FMOV
            // S0,#30.0 after BL overwrites Q0 and clears bits 32..127.
            // Require the decoded literal and the matching SSA value.
            // Restrict this to AAPCS64 local results. Unknown Darwin
            // variadic arguments can occupy a different stack slot.
            if (!wide && variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
                shared && s.indirect_result_unknown && d && d->pc == v.pc &&
                d->kind == DEC_FP_MOV && d->subop == FP_MOV_IMM && d->rd == 0u &&
                d->width == 32u && d->imm_u == v.imm && v.imm <= UINT32_MAX &&
                !v.dead && v.op == OP_FP_MOV && v.subop == FP_MOV_IMM && v.width == 32u &&
                v.reg_class == REG_CLASS_VEC && v.block == ins.block &&
                peer.op == OP_CALL_CLOBBER && peer.subop == CLOBBER_FULL &&
                peer.reg_class == REG_CLASS_VEC && peer.imm == 1u) {
              s.q0_input = SsaCallSite::Q0Input::Immediate;
              break;
            }
            const bool full = wide ? v.mem_bytes == 16u && v.width == 128u :
                v.mem_bytes == 8u && v.width == 64u && d && d->pc == v.pc &&
                d->kind == DEC_MEM_LOAD && (d->flags & DEC_FLAG_FP_SIMD) &&
                d->rd == 0u && d->aux == 8u && d->width == 64u;
            if (!v.dead && v.op == OP_MEM_LOAD && full &&
                v.reg_class == REG_CLASS_VEC && v.block == ins.block &&
                ((peer.op == OP_CALL_CLOBBER && peer.subop == CLOBBER_FULL &&
                  peer.reg_class == REG_CLASS_VEC && peer.imm == 1u) ||
                 // #10016, test_frame_tail_transfer. LDR D0 replaces Q0
                 // while Q1..Q7 are still the entry values. The frame
                 // transfer below checks each remaining vector separately.
                 (!wide && shared && peer.op == OP_PARAM && peer.imm == 1u &&
                  peer.reg_class == REG_CLASS_VEC && sp.has_offset(snap->sp) &&
                  restores_before_tail(ins, sp.offset_of(snap->sp))))) {
              s.q0_input = SsaCallSite::Q0Input::Load;
              break;
            }
          }
          if (id >= fn.num_insts || id != snap->gp[prefix]) { eligible = false; break; }
          // #10016, test_unprototyped_indirect_result. A write to
          // X0+16 with X0=SP+8 can update X8+24 at X8=SP. Preserve
          // both addresses in the same frame via the register bridge,
          // including interior aliases. Never bind a caller-frame
          // pointer or dynamic SP expression as a local offset.
          if (sp.has_offset(id) && sp.has_offset(snap->sp) &&
              sp.offset_of(id) >= sp.offset_of(snap->sp) && sp.offset_of(id) < 0) {
            shared = true;
          } else if (sp.is_derived(id) || sp.has_offset(id)) {
            eligible = false;
            break;
          }
        }
        if (eligible) {
          if (s.indirect_result_unknown) s.indirect_result_offset = sp.offset_of(snap->gp[8]);
          s.bridge_gp_prefix = static_cast<uint8_t>(prefix);
          // #10016, test_x8_local_result_binding: MOV X0,X1 before
          // BL need not be the last argument. The callee may store
          // X2 at X8+16. Retain only a contiguous untouched GP tail.
          s.forward_entry_gp_tail = true;
          for (uint32_t r = 0u; r < 8u; ++r) {
            const auto id = snap->gp[r];
            if (s.indirect_result_unknown) s.arg_value_ids[r] = id;
            if (r >= prefix && (id >= fn.num_insts || fn.insts[id].op != OP_PARAM ||
                fn.insts[id].reg_class != REG_CLASS_GP || fn.insts[id].imm != r))
              s.forward_entry_gp_tail = false;
          }
          s.vector_bank_inout = shared && s.indirect_result_unknown;
          s.forwards_entry_vectors = entry_vectors_from(*snap, 0u);
        }
      }
      // Materialized unprototyped call_args are a GP prefix (0..8) followed by
      // an FP prefix (0..8), where either prefix may contain kNoVal positional
      // holes. Check all valid (g, f) splits so holes cannot mask bank overflow.
      uint32_t max_fp_prefix = 0u;
      bool fp_bank_pressure = !valid_args;
      bool possible_bank_overflow = !snap || !valid_args;
      if (valid_args && ins.call_arg_cnt > 0u) {
        const uint32_t cnt = ins.call_arg_cnt;
        if (cnt > 8u + kCallSnapVecRegs) {
          // More materialized arguments than both register banks combined: fail closed.
          fp_bank_pressure = true;
          possible_bank_overflow = true;
        } else {
          bool any_match = false;
          uint32_t max_gp_prefix = 0u;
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
          fp_bank_pressure = !any_match || max_fp_prefix >= 5u;
          possible_bank_overflow = fp_bank_pressure || max_gp_prefix >= 7u;
        }
      }
      // #10016, test_forwarded_guard_window. A prepared D0 plus
      // incoming D1..D4 can spill a four-member HFA onto SP+24.
      // Count the unchanged suffix even when the GP bank is full.
      if (!fp_bank_pressure && max_fp_prefix && scratch.guard_store != kNoVal) {
        fp_bank_pressure = true;
        for (uint32_t r = max_fp_prefix; r < 5u; ++r) {
          if (!all_reaching_leaves(fn, snap->vec[r], scratch.ms, [r](const IrInst& v) {
                return v.op == OP_PARAM && v.reg_class == REG_CLASS_VEC && v.imm == r;
              })) {
            fp_bank_pressure = false;
            break;
          }
        }
        possible_bank_overflow |= fp_bank_pressure;
      }
      // Bank overflow can also occur when a wrapper modifies only a leading
      // prefix of argument registers (e.g. x0..x1) and forwards the remaining
      // registers unchanged from function entry (x2..x7), passing an extra
      // constant or computed stack argument at [sp]. Check the full snapshot
      // prefix (x0..x6 or v0..v4 all not definitely call-clobbered) regardless
      // of ins.call_arg_cnt.
      if (!possible_bank_overflow && snap) {
        bool gp_prefix_live = true;
        for (uint32_t r = 0u; r < 7u; ++r) {
          if (is_definitely_call_clobbered(fn, snap->gp[r], scratch.ms)) {
            gp_prefix_live = false;
            break;
          }
        }
        bool fp_prefix_live = true;
        for (uint32_t r = 0u; r < 5u; ++r) {
          if (is_definitely_call_clobbered(fn, snap->vec[r], scratch.ms)) {
            fp_prefix_live = false;
            break;
          }
        }
        const bool gp_hi_unclobbered =
            !is_definitely_call_clobbered(fn, snap->gp[6], scratch.ms) ||
            !is_definitely_call_clobbered(fn, snap->gp[7], scratch.ms);
        const bool fp_hi_unclobbered =
            !is_definitely_call_clobbered(fn, snap->vec[4], scratch.ms) ||
            !is_definitely_call_clobbered(fn, snap->vec[5], scratch.ms) ||
            !is_definitely_call_clobbered(fn, snap->vec[6], scratch.ms) ||
            !is_definitely_call_clobbered(fn, snap->vec[7], scratch.ms);
        if (gp_prefix_live || fp_prefix_live ||
            (has_caller_stack_arg_copy && (gp_hi_unclobbered || fp_hi_unclobbered))) {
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
      // C1-1: Under non-Darwin AAPCS64 (!darwin_stack_varargs), stack arguments
      // cannot exist unless a register bank can overflow (check_all_stores).
      // Gate has_saved_stack_store under check_all_stores so callee-saved spills
      // cannot trigger unknown stack arguments when bank overflow is impossible.
      // For a direct self-recursive call where fn provably never reads or escapes
      // [entry_sp + 0..), no outgoing stack arguments exist under any ABI.
      const bool proven_zero_stack_self_call =
          self_reads_no_caller_stack_args && ins.op == OP_CALL && ins.imm == fn.base_addr;
      uint32_t frame_bytes = 0u;
      bool mirror_guard = false;
      s.unprototyped_stack_args_unknown =
          !proven_zero_stack_self_call &&
          ((has_stack_store && check_all_stores) || darwin_cold_has_sp_store) &&
          unknown_stack_args_may_read_store(fn, i, snap, check_all_stores, variant, fp_bank_pressure,
                                            scratch, frame_bytes, mirror_guard);
      if (snap) bind_stack(s, *snap, frame_bytes, mirror_guard);
      continue;
    }

    s.has_proto = true;
    s.proto_inferred = proto.caller_inferred;
    s.callee_inferred = proto.callee_inferred;
    s.ret_declared = proto.has_return;
    hex::decomp::ir::materialize_call_abi(variant, s.target, proto, s.abi);
    s.abi.call_inst_id = i;
    s.is_variadic = proto.variadic;
    if (proto.fixed_param_count >= 0) {
      const uint32_t fpc = static_cast<uint32_t>(proto.fixed_param_count);
      s.fixed_param_count = fpc < s.abi.arg_count ? fpc : s.abi.arg_count;
    } else {
      uint32_t fpc = s.abi.arg_count;
      for (uint32_t a = 0u; a < s.abi.arg_count && a < hex::abi::kMaxClassifierArgs; ++a) {
        if (s.abi.args[a].is_variadic_anonymous) {
          fpc = a;
          break;
        }
      }
      s.fixed_param_count = fpc;
    }
    bool partial = s.abi.partial;

    const SsaCallRegSnapshot* snap = scratch.call_snap_by_inst ? scratch.call_snap_by_inst[i] : find_snapshot(fn, i);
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

  // #10016, test_reused_stack_arguments / test_stack_bridge_and_direct_call.
  // SP+0 can reach another target after BL clobbers the register banks.
  // Recheck incoming memory, not target equality. Keep disjoint paths
  // and proven register-only recursion out of the bridge.
  if (has_stack_bridge && k > 1u && variant == hex::abi::Arm64AbiVariant::AAPCS64) {
    for (uint32_t j = 0; j < k; ++j) {
      auto& site = sites[j];
      const auto& ins = fn.insts[site.call_inst_id];
      if (site.has_proto || site.unprototyped_stack_args_unknown || site.outgoing_frame_bytes ||
          (ins.op != OP_CALL && ins.op != OP_ICALL) ||
          (self_reads_no_caller_stack_args && ins.op == OP_CALL && ins.imm == fn.base_addr)) continue;
      const auto id = site.call_inst_id;
      const auto* snap = scratch.call_snap_by_inst ? scratch.call_snap_by_inst[id] : find_snapshot(fn, id);
      uint32_t frame_bytes = 0u;
      bool mirror_guard = false;
      site.unprototyped_stack_args_unknown = unknown_stack_args_may_read_store(
          fn, id, snap, true, variant, false, scratch, frame_bytes, mirror_guard);
      if (snap) bind_stack(site, *snap, frame_bytes, mirror_guard);
    }
  }

  // #10016 / 4924499392, test_x8_repeated_target_vectors. After a
  // conditional BL, V0 may be either the entry D0 (3.5) or the first
  // callee's updated D0 (7.0). Share the signature, not the entry value.
  uint32_t result_count = 0u;
  bool stacked_consumer = false;
  for (uint32_t j = 0u; j < k; ++j) {
    sites[j].pass_entry_vectors = (sites[j].indirect_result_unknown || sites[j].capture_call_outputs) &&
                                  (sites[j].forwards_entry_vectors || sites[j].frame_tail);
    if (sites[j].indirect_result_offset < 0) ++result_count;
    if (sites[j].outgoing_frame_bytes && !sites[j].capture_call_outputs) stacked_consumer = true;
  }
  auto site_index = [&](uint32_t source) {
    uint32_t lo = 0u, hi = k;
    while (lo < hi) {
      const auto mid = lo + (hi - lo) / 2u;
      if (sites[mid].call_inst_id < source) lo = mid + 1u;
      else hi = mid;
    }
    return lo < k && sites[lo].call_inst_id == source ? lo : k;
  };
  if (result_count || stacked_consumer) {
    // A declaration must be consistent for each target. A vector value
    // reaching a different target also requires both ends to use the
    // bridge. Keep failures local to those connected calls (#10016,
    // test_x8_repeated_target_vectors, independent branches).
    struct Flow {
      SsaCallSite* site;
      uint32_t parent;
      bool untracked, entry, updated;
      bool uses_x0 = false;
    };
    auto* flow = out_arena.alloc<Flow>(result_count);
    auto* order = out_arena.alloc<uint32_t>(result_count);
    if (result_count && (!flow || !order)) return HEX_ERR_OOM;
    uint32_t pos = 0u;
    for (uint32_t j = 0u; j < k; ++j) {
      if (sites[j].indirect_result_offset >= 0) continue;
      flow[pos] = {&sites[j], pos, false, sites[j].forwards_entry_vectors,
                   !sites[j].forwards_entry_vectors || !sites[j].forward_entry_gp_tail};
      order[pos] = pos;
      ++pos;
    }
    auto root = [&](uint32_t j) {
      while (flow[j].parent != j) {
        flow[j].parent = flow[flow[j].parent].parent;
        j = flow[j].parent;
      }
      return j;
    };
    auto link = [&](uint32_t a, uint32_t b) {
      a = root(a);
      b = root(b);
      if (a == b) return;
      flow[b].parent = a;
      flow[a].entry |= flow[b].entry;
      flow[a].updated |= flow[b].updated;
      flow[a].untracked |= flow[b].untracked;
    };
    // Keep flow in instruction order for clobber lookups, including
    // producers reached through either arm of an entry/clobber PHI.
    sort_entries(order, result_count, [&](uint32_t a, uint32_t b) {
      return flow[a].site->target < flow[b].site->target;
    });
    for (uint32_t j = 1u; j < result_count; ++j)
      if (flow[order[j - 1u]].site->target == flow[order[j]].site->target)
        link(order[j - 1u], order[j]);

    for (uint32_t j = 0u; j < result_count; ++j) {
      auto& site = *flow[j].site;
      if (site.forwards_entry_vectors && site.forward_entry_gp_tail) continue;
      const auto id = site.call_inst_id;
      const auto* snap = scratch.call_snap_by_inst ? scratch.call_snap_by_inst[id] : find_snapshot(fn, id);
      // A loop header may be the only consumer of an entry lane. Also
      // visit every producer on mixed PHIs, even when an earlier leaf
      // cannot be captured (test_x8_repeated_target_vectors).
      const auto* nonzero = nonzero_phi_at_entry(fn, fn.insts[id].block);
      bool tracked = snap != nullptr;
      // #10016 / 4927999910, test_x8_repeated_target_vectors. After
      // CBZ skips BL, X1 may come from entry instead of BL's clobber.
      // Track each omitted GP lane with the vector producers. A GP
      // write to a different lane is not a forwarded register.
      auto track = [&](uint32_t value, uint32_t r, bool gp) {
        bool has_clobber = false;
        // The kill worklist is idle during this walk. Both scratch
        // arrays are indexed by instruction ID and allocated together.
        CallBankPeers peers{scratch.ms_kill.worklist, true};
        if (gp && value < fn.num_insts) peers.ids[value] = snap->vec[0];
        const bool walked = all_reaching_leaves(fn, value, scratch.ms, [&](const IrInst& def) {
          if (def.reg_class != (gp ? REG_CLASS_GP : REG_CLASS_VEC) || def.imm != r) {
            tracked = false;
          } else if (def.op == OP_PARAM) {
            if (gp) site.bridge_gp_inputs |= 1u << r;
            else flow[root(j)].entry = true;
          } else if (def.op == OP_CALL_CLOBBER) {
            has_clobber = true;
            uint32_t lo = 0u, hi = result_count;
            while (lo < hi) {
              const uint32_t mid = lo + (hi - lo) / 2u;
              if (flow[mid].site->call_inst_id < def.src0) lo = mid + 1u;
              else hi = mid;
            }
            if (lo < result_count && flow[lo].site->call_inst_id == def.src0)
              link(j, lo);
            else
              tracked = false;
          } else {
            tracked = false;
          }
          return true;
        }, nonzero, gp ? &peers : nullptr);
        // #10016 / 4928663727, test_x8_restored_argument_and_symbol.
        // MOV X1,X19 restores entry X1 after BL changed 7 to 99.
        // A bank initialized only at entry now contains 99. Restore
        // before this BL when all paths agree. A copied call value
        // may instead predate the latest BL on one of the paths.
        if (gp && !has_clobber) site.restore_entry_gp |= 1u << r;
        if (!walked || (gp && has_clobber && !peers.agree)) tracked = false;
      };
      if (snap) {
        for (uint32_t r = 0u; r < kCallSnapVecRegs; ++r) track(snap->vec[r], r, false);
        if (!site.forward_entry_gp_tail) {
          for (uint32_t r = site.bridge_gp_prefix; r < 8u; ++r)
            track(snap->gp[r], r, true);
        }
      }
      if (!tracked) flow[root(j)].untracked = true;
    }
    // #10016, test_x8_capture_direct_predecessor. In corpus 1324
    // a BL precedes the constructor with X0=X8+23. Capture the actual
    // outgoing bank of that BL. Reusing the entry bank loses X1/Q0.
    // #10016, test_x8_capture_predecessor_join. Either branch can
    // produce the next bank, including an earlier X8 call. Follow
    // all producers to entry, matching the GP and vector PHI edges.
    // Publish only complete components. The stack walk is finished
    // before this phase and its storage is indexed by instruction ID.
    auto capture_predecessors = [&](const SsaCallSite& consumer) {
      auto snapshot = [&](uint32_t i) {
        return scratch.call_snap_by_inst ? scratch.call_snap_by_inst[i] : find_snapshot(fn, i);
      };
      auto& walk = scratch.clean_walk;
      const auto stamp = walk.next_base();
      uint32_t count = 0u;
      bool has_input = false;
      auto enqueue = [&](uint32_t source) {
        if (source >= fn.num_insts) return false;
        const auto& call = fn.insts[source];
        if (call.op == OP_ICALL) {
          // #10016, test_x8_capture_loaded_target. LDR X8,[X0]
          // followed by BLR X8 supplies the same full-width SSA value
          // for the branch and X8. Reuse that load for both operands.
          // Keep the separate stack-consumer proof for BLR X19.
          if (source != consumer.call_inst_id || !consumer.outgoing_frame_bytes) {
            const auto* before = snapshot(source);
            if (!before || call.src0 >= fn.num_insts || before->gp[8] != call.src0) return false;
            const auto& target = fn.insts[call.src0];
            if (target.dead || target.op != OP_MEM_LOAD || target.reg_class != REG_CLASS_GP ||
                target.mem_bytes != 8u) return false;
          }
        } else if (call.op != OP_CALL) return false;
        if (walk.stamp[source] == stamp) return true;
        const auto lo = site_index(source);
        if (lo == k) return false;
        walk.stamp[source] = stamp;
        // Keep provisional GP inputs local until all predecessors
        // agree. The earlier clean walk has released its child stack.
        walk.stack_child[count] = 0u;
        walk.stack_node[count++] = lo;
        return true;
      };
      if (!enqueue(consumer.call_inst_id)) return false;
      for (uint32_t i = 0u; i < count; ++i) {
        const auto& site = sites[walk.stack_node[i]];
        const auto id = site.call_inst_id;
        const auto* snap = snapshot(id);
        // #10016 / 4934513594, test_x8_capture_loaded_target.
        // The vector helper uses X20 for its own context. Only the
        // stack helper restores Swift self before branching to the target.
        if (variant == hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64 &&
            !site.outgoing_frame_bytes) return false;
        if (!snap || site.bridge_gp_prefix > 8u || site.ret_only_bound ||
            (site.unprototyped_stack_args_unknown && !site.outgoing_frame_bytes) ||
            (fn.insts[id].op == OP_CALL && site.target == fn.base_addr) ||
            (fn.insts[id].call_arg_flags & IR_CALL_ARG_MISSING_WIDE)) return false;
        if (site.indirect_result_unknown ? site.indirect_result_offset >= 0 :
            scratch.sp_table.is_derived(snap->gp[8])) return false;
        if (site.capture_call_outputs || (site.forwards_entry_vectors && site.forward_entry_gp_tail)) {
          has_input = true;
          continue;
        }
        auto trace = [&](uint32_t value, uint32_t r, bool gp) {
          if (value >= fn.num_insts) return false;
          CallBankPeers peers{scratch.ms_kill.worklist, true};
          // #10016, test_x8_zero_q0_after_call. When Q0 is
          // replaced, Q1 must agree with every forwarded lane.
          peers.ids[value] = snap->vec[site.q0_input == SsaCallSite::Q0Input::Forward ? 0u : 1u];
          return all_reaching_leaves(fn, value, scratch.ms, [&](const IrInst& v) {
            // #10016, test_stack_entry_join (1913). CBZ can skip
            // the first BL. Seed untouched GP lanes from entry on
            // that edge. The peer check also requires Q0 (or Q1)
            // to reach this edge from entry, never from a later BL.
            if (v.op == OP_PARAM && v.reg_class == (gp ? REG_CLASS_GP : REG_CLASS_VEC) &&
                v.imm == r) {
              has_input = true;
              if (gp) walk.stack_child[i] |= 1u << r;
              return true;
            }
            // #10016, test_stack_gp_source_lanes (1894). MOV X1,X2
            // after BL selects saved X2. Only the stack helper accepts
            // a per-lane mapping. A PHI may select different registers,
            // so require the clobber itself in the snapshot, paired
            // with the same call's vector producer by CallBankPeers.
            const bool copied = gp && site.outgoing_frame_bytes && &v == &fn.insts[value] &&
                v.width == 64u && v.imm > 0u && v.imm < 8u && v.src0 < value;
            return v.op == OP_CALL_CLOBBER && v.subop == CLOBBER_FULL &&
                   v.reg_class == (gp ? REG_CLASS_GP : REG_CLASS_VEC) && (v.imm == r || copied) &&
                   enqueue(v.src0);
          }, nullptr, &peers) && peers.agree;
        };
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (((r || site.q0_input == SsaCallSite::Q0Input::Forward) && !trace(snap->vec[r], r, false)) ||
              (r >= site.bridge_gp_prefix && !trace(snap->gp[r], r, true))) return false;
        }
      }
      if (!has_input) return false;
      for (uint32_t i = 0u; i < count; ++i) {
        auto& producer = sites[walk.stack_node[i]];
        const auto* before = snapshot(producer.call_inst_id);
        for (uint32_t r = 0u; r < 8u; ++r) producer.arg_value_ids[r] = before->gp[r];
        producer.bridge_gp_inputs |= static_cast<uint8_t>(walk.stack_child[i]);
        producer.capture_call_outputs = !producer.indirect_result_unknown;
        if (producer.capture_call_outputs) bind_prepared_x8(fn, producer, *before);
        producer.vector_bank_inout = producer.pass_entry_vectors = true;
      }
      return true;
    };
    for (uint32_t begin = 0u; begin < result_count;) {
      const auto& bank = flow[root(order[begin])];
      const bool bridge = bank.entry && bank.updated && !bank.untracked;
      const auto& first = *flow[order[begin]].site;
      uint32_t end = begin;
      bool shared = false;
      while (end < result_count && flow[order[end]].site->target == first.target) {
        const auto& site = *flow[order[end++]].site;
        shared |= site.vector_bank_inout;
      }
      for (uint32_t j = begin; j < end; ++j) {
        auto& site = *flow[order[j]].site;
        site.vector_bank_inout = bridge || shared;
        site.pass_entry_vectors |= bridge;
        // A PHI can mix a captured X8 output with an ordinary BL clobber
        // even when the calls have distinct targets. A partial bank would
        // read stale values along the untracked edge.
        if (bank.entry && bank.updated && bank.untracked) site.indirect_result_offset = 0;
      }
      begin = end;
    }
    // #10016, test_x8_status_after_call. The BL at 1127 writes
    // [X8+8] and supplies one X0 arm of the return PHI. That live
    // status needs the same bridge as an aliasing buffer. Memory
    // tokens and OP_CALL_CLOBBER refer to the call, not its X0.
    // Finish the scan before capture_predecessors reuses scratch.ms.
    if (result_count && scratch.ms.stamp && scratch.ms.cap >= fn.num_insts) {
      const auto used = scratch.ms.next_stamp();
      auto mark = [&](uint32_t id) {
        if (id < fn.num_insts && fn.insts[id].op == OP_CALL) scratch.ms.stamp[id] = used;
      };
      for (uint32_t i = 0u; i < fn.num_insts; ++i) {
        const auto& v = fn.insts[i];
        if (v.dead || v.op == OP_CALL_CLOBBER) continue;
        // #10016 / 4936351969, test_x8_store_only_status. STR X0,[X19]
        // and STR X19,[X0] consume the GP result. Neither the store's
        // memory token nor an incoming memory PHI is a use of X0.
        if (v.reg_class == REG_CLASS_MEM) {
          // #10016 / 4937295478, test_x8_memory_address. ST1 and
          // LDAR XZR still consume the address returned in X0.
          if (v.op == OP_MEM_LOAD || v.op == OP_LOAD || v.op == OP_MEM_STORE ||
              ir_op_is_atomic(v.op) || v.op == OP_NEON_INTRINSIC) {
            mark(v.src0);
            if (v.op == OP_MEM_STORE || v.op == OP_ATOMIC_STORE ||
                v.op == OP_ATOMIC_RMW || v.op == OP_ATOMIC_CAS) mark(v.src1);
            if (v.op == OP_ATOMIC_CAS) mark(v.src2);
          }
          continue;
        }
        if (v.op == OP_PHI) {
          if (v.reg_class == REG_CLASS_GP && fn.phi_args && v.phi_off <= fn.num_phi_args &&
              v.phi_cnt <= fn.num_phi_args - v.phi_off)
            for (uint32_t j = 0u; j < v.phi_cnt; ++j) mark(fn.phi_args[v.phi_off + j].val);
        } else {
          mark(v.src0);
          mark(v.src1);
          mark(v.src2);
          if (fn.call_args && v.call_arg_off <= fn.num_call_args &&
              v.call_arg_cnt <= fn.num_call_args - v.call_arg_off)
            for (uint32_t j = 0u; j < v.call_arg_cnt; ++j) mark(fn.call_args[v.call_arg_off + j]);
        }
      }
      for (uint32_t b = 0u; fn.terms && b < fn.num_blocks; ++b)
        if (!fn.cfg.reachable_mask || fn.cfg.reachable_mask[b]) mark(fn.terms[b].val);
      for (uint32_t j = 0u; j < result_count; ++j)
        flow[j].uses_x0 = scratch.ms.stamp[flow[j].site->call_inst_id] == used;
    }
    // Set all target signatures first. Capturing an upstream X8
    // producer must not depend on the two symbols' address order.
    for (uint32_t j = 0u; j < result_count; ++j) {
      const auto& bank = flow[root(j)];
      const auto& site = *flow[j].site;
      if (!bank.entry && bank.untracked && (site.vector_bank_inout || flow[j].uses_x0) &&
          !site.pass_entry_vectors && !site.unprototyped_stack_args_unknown)
        capture_predecessors(site);
    }
    // PR #10016, test_opaque_stack_chain. The second BL reads both
    // the first BL's modified SP+8 and its returned X1/Q0. Require a
    // complete bank on every incoming path, just as for X8 consumers.
    if (stacked_consumer) {
      for (uint32_t j = 0u; j < k; ++j) {
        auto& site = sites[j];
        if (site.outgoing_frame_bytes && !site.capture_call_outputs && !capture_predecessors(site)) {
          site.unprototyped_stack_args_unknown = true;
          site.outgoing_frame_bytes = 0u;
        }
      }
    }
  }

  // #10016, test_forward_captured_x8 (2441). LDR X8,[X0] and
  // BLR X8 establish the input, but the next BL receives the X8
  // left by BLR. Require the same producer as the forwarded Q1
  // and the register bank saved by that producer.
  // #10016 / 4937068357, test_direct_x8_chain. After BLR X8,
  // BL A, BL B, the register observed by B comes from A. Reject
  // an untracked clobber instead of passing zero to B.
  using CapturedX8 = SsaCallSite::CapturedX8;
  for (uint32_t j = 0u; j < k; ++j) {
    auto& site = sites[j];
    if (!site.capture_call_outputs || !site.pass_entry_vectors || site.forwards_entry_x8 ||
        site.sret_value_id != kNoVal) continue;
    site.captured_x8 = CapturedX8::Unresolved;
    if (!scratch.call_snap_by_inst) continue;
    const auto* before = scratch.call_snap_by_inst[site.call_inst_id];
    if (!before || before->gp[8] >= fn.num_insts || before->vec[1] >= fn.num_insts) continue;
    const auto& x = fn.insts[before->gp[8]];
    const auto& q = fn.insts[before->vec[1]];
    if (x.op != OP_CALL_CLOBBER || x.subop != CLOBBER_FULL || x.reg_class != REG_CLASS_GP ||
        x.imm > 8u || x.width != 64u || x.src0 >= fn.num_insts ||
        q.op != OP_CALL_CLOBBER || q.subop != CLOBBER_FULL || q.reg_class != REG_CLASS_VEC ||
        q.imm != 1u || q.src0 != x.src0) continue;
    // The Q1 proof in capture_predecessors already follows the
    // execution path. Unrelated blocks may lie between the sites
    // in instruction order (2372). Check the actual bank writer.
    const auto lo = site_index(x.src0);
    if (lo == k) continue;
    const auto& prev = sites[lo];
    const auto& call = fn.insts[x.src0];
    if (!prev.pass_entry_vectors || call.dead || call.block != x.block ||
        (!prev.capture_call_outputs && !(prev.indirect_result_unknown &&
          prev.indirect_result_offset < 0 && prev.vector_bank_inout))) continue;
    const bool loaded = prev.capture_call_outputs && call.op == OP_ICALL &&
        call.src0 == prev.sret_value_id && call.src0 < fn.num_insts && !fn.insts[call.src0].dead &&
        fn.insts[call.src0].op == OP_MEM_LOAD && fn.insts[call.src0].mem_bytes == 8u;
    if (!loaded && call.op != OP_CALL) continue;
    // #10016 / 4937295500, 4937306206, test_loaded_x8_paths.
    // Both SSA inputs directly name the last writer. Any intervening
    // call defines a fresh Q1 clobber, even on one arm of a branch.
    // Unrelated calls may lie between these sites in the table.
    // #10016, test_stack_x8_source_lane. MOV X8,X1 after BL
    // uses the saved X1, even if X1 is rewritten before the next
    // call. Reject registers outside the producer's snapshot.
    site.captured_x8_lane = static_cast<uint8_t>(x.imm);
    site.captured_x8 = loaded ? CapturedX8::LoadedTarget : CapturedX8::Direct;
  }

  out->sites = sites;
  out->count = k;
  return HEX_OK;
}

HexStatus attach_call_args_to_ssa(hex::Arena& arena, SsaFunction& fn, const SsaCallAbiTable& table,
                                  bool bind_entry_gp) {
  if (!table.sites || table.count == 0u) return HEX_OK;
  for (uint32_t i = 0u; i < table.count; ++i) {
    const SsaCallSite& s = table.sites[i];
    if (s.call_inst_id >= fn.num_insts) continue;
    if (!s.has_proto) {
      // #10016 test_x8_local_result_binding. With a 1536-byte local
      // frame Clang's zero-init memset overwrites X1/X2 before BL. Keep
      // the trailing parameters live even when DCE pruned their only use.
      const auto& call = fn.insts[s.call_inst_id];
      const bool loaded = s.frame_tail && s.q0_input == SsaCallSite::Q0Input::Load;
      const auto prefix = loaded ? s.bridge_gp_prefix : call.call_arg_cnt;
      if (!bind_entry_gp || !s.forward_entry_gp_tail || (!s.capture_call_outputs && s.indirect_result_offset >= 0) ||
          (s.unprototyped_stack_args_unknown && !s.outgoing_frame_bytes) || prefix >= 8u) continue;
      // #10016, test_frame_tail_transfer. Inserting the untouched
      // GP suffix before D0 must keep the original load live.
      uint32_t args[9]{};
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (s.arg_value_ids[r] >= fn.num_insts) return HEX_ERR_INVALID_ARG;
        args[r] = s.arg_value_ids[r];
      }
      if (loaded) {
        if (call.call_arg_cnt != prefix + 1u || !fn.call_args || call.call_arg_off >= fn.num_call_args ||
            prefix >= fn.num_call_args - call.call_arg_off) return HEX_ERR_INVALID_ARG;
        args[8] = fn.call_args[call.call_arg_off + prefix];
      }
      const auto st = set_ssa_call_args(arena, fn, s.call_inst_id, args, loaded ? 9u : 8u);
      if (st != HEX_OK) return st;
      for (uint32_t r = prefix; r < 8u; ++r) {
        auto& arg = fn.insts[s.arg_value_ids[r]];
        if (arg.dead) {
          arg.dead = 0u;
          ++fn.live_inst_count;
        }
        if (arg.use_count < 0xffffu) ++arg.use_count;
      }
      fn.max_param_count = 8u;
      continue;
    }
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
                                   IrCallSiteMeta* out, uint32_t out_cap, const uint32_t* callee_name_lens,
                                   uint32_t callee_name_lens_count) {
  if (!out || !table.sites) return 0u;
  uint32_t w = 0u;
  for (uint32_t i = 0u; i < table.count && w < out_cap; ++i) {
    const SsaCallSite& s = table.sites[i];
    IrCallSiteMeta& m = out[w++];
    __builtin_memset(&m, 0, sizeof(m));
    m.inst_id = s.call_inst_id;
    m.callee_name = callee_names ? callee_names[i] : nullptr;
    m.callee_name_len = m.callee_name && callee_name_lens && i < callee_name_lens_count ? callee_name_lens[i] : 0u;
    const uint32_t cnt = s.has_proto ? (s.arg_count < HEX_TIL1_MAX_ARITY ? s.arg_count : HEX_TIL1_MAX_ARITY) : 0u;
    m.arg_count = cnt;
    for (uint32_t a = 0u; a < HEX_TIL1_MAX_ARITY; ++a) {
      m.arg_ssa_ids[a] = (a < cnt) ? s.arg_value_ids[a] : kNoVal;
    }
  }
  return w;
}

}  // namespace hex::decompiler::ir
