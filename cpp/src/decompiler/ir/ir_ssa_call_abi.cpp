#include "decompiler/ir/ir_ssa_call_abi.hpp"
#include <hex_core/hex_core.hpp>

namespace hex::decompiler::ir {

namespace {

const SsaCallRegSnapshot* find_snapshot(const SsaFunction& fn, uint32_t call_id) {
  if (!fn.call_snaps) return nullptr;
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
      // PR #10016, test_pure_noreturn_frame_record_stack_window (corpus 1386,
      // 1387): pure-noreturn functions (stp x29, x30, [sp, #16] with no ret)
      // set IR_MEM_FRAME_RECORD without IR_MEM_CALLEE_SPILL; include it here
      // so the noreturn FP/LR window check (outgoing_frame_bytes == 32) sees
      // both halves, while returning-call and X8 bounds still require spill/save.
      if (((ins.mem_flags & (IR_MEM_CALLEE_SPILL | IR_MEM_FRAME_RECORD)) != 0u ||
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
      if (((ins.mem_flags & (IR_MEM_CALLEE_SPILL | IR_MEM_FRAME_RECORD)) != 0u ||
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
  bool has_spill_or_save_frame_store = false;
  for (uint32_t fi = 0u; fi < scratch.num_frame_record_stores; ++fi) {
    const IrInst& fv = fn.insts[scratch.frame_record_stores[fi]];
    if ((fv.mem_flags & IR_MEM_CALLEE_SPILL) ||
        (fv.call_arg_flags & (IR_MEM_PROLOGUE_CALLEE_SAVE | IR_MEM_PRE_ESCAPE_SAVE))) {
      has_spill_or_save_frame_store = true;
      break;
    }
  }
  if (!has_spill_or_save_frame_store) return;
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

  const auto const_bit_val = [&](uint32_t id, uint64_t& out) {
    if (id >= fn.num_insts || fn.insts[id].dead) return false;
    const auto& v = fn.insts[id];
    if (v.op == OP_CONST) { out = v.imm; return true; }
    if (v.op == OP_ADD && v.src0 < fn.num_insts && v.src1 < fn.num_insts &&
        !fn.insts[v.src0].dead && !fn.insts[v.src1].dead &&
        fn.insts[v.src0].op == OP_CONST && fn.insts[v.src1].op == OP_CONST) {
      out = fn.insts[v.src0].imm + fn.insts[v.src1].imm;
      return true;
    }
    return false;
  };
  const auto block_is_empty_br = [&](uint32_t blk) {
    if (blk >= fn.num_blocks || fn.terms[blk].op != TERM_BR ||
        fn.terms[blk].succ_true < 0 ||
        static_cast<uint32_t>(fn.terms[blk].succ_true) >= fn.num_blocks) return false;
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (!v.dead && v.block == blk && v.op != OP_NOP) return false;
    }
    return true;
  };
  const auto block_is_sole_direct_call_to = [&](uint32_t blk, uint32_t target_blk) {
    if (blk >= fn.num_blocks || fn.terms[blk].op != TERM_BR ||
        fn.terms[blk].succ_true != static_cast<int32_t>(target_blk)) return false;
    uint32_t calls = 0u;
    for (uint32_t i = 0; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (v.dead || v.block != blk) continue;
      if (v.op == OP_NOP || v.op == OP_COPY || v.op == OP_CALL_CLOBBER) continue;
      if (v.op == OP_CALL) { ++calls; continue; }
      return false;
    }
    return calls == 1u;
  };

  for (uint32_t b = 0; b < fn.num_blocks; ++b) {
    const auto& t = fn.terms[b];
    if (t.val >= fn.num_insts || !scratch.can_reach_return[b]) continue;
    uint32_t cmp_id = kNoVal;
    uint32_t fail = kNoVal;
    uint32_t pass = kNoVal;
    if (t.op == TERM_COND_FLAG) {
      if (t.cond > 1u) continue;
      cmp_id = t.val;
      fail = t.cond ? t.succ_true : t.succ_false;
      pass = t.cond ? t.succ_false : t.succ_true;
    } else if (t.op == TERM_COND_BIT) {
      // #10016, test_checked_frame_guard_cset_tbnz (corpus 2763, 4333):
      // Match `subs; cset w, eq/ne; tbnz/tbz w, #0, pass` with an optional
      // empty trampoline branch to the failure call block.
      if (t.bit_pos != 0u || t.cond > 1u) continue;
      const auto& sel = fn.insts[t.val];
      uint64_t tv = 0u, fv = 0u;
      if (sel.dead || sel.block != b || sel.op != OP_SELECT || sel.subop > 1u ||
          sel.src0 >= fn.num_insts || !const_bit_val(sel.src1, tv) ||
          !const_bit_val(sel.src2, fv) || ((tv ^ fv) & 1u) == 0u) continue;
      const uint64_t bit_when_eq = (sel.subop == 0u) ? (tv & 1u) : (fv & 1u);
      const bool eq_takes_true = (t.cond == 1u) ? (bit_when_eq == 1u) : (bit_when_eq == 0u);
      pass = eq_takes_true ? t.succ_true : t.succ_false;
      fail = eq_takes_true ? t.succ_false : t.succ_true;
      cmp_id = sel.src0;
    } else {
      continue;
    }
    if (fail < fn.num_blocks && block_is_empty_br(fail)) {
      fail = static_cast<uint32_t>(fn.terms[fail].succ_true);
    }
    if (fail >= fn.num_blocks || pass >= fn.num_blocks || fail == b || fail == pass) continue;
    const bool fail_ok = !scratch.can_reach_return[fail] ||
        (t.op == TERM_COND_BIT && block_is_sole_direct_call_to(fail, pass));
    if (!fail_ok) continue;
    // #10016, test_checked_frame_guard_tailcall_and_padding (corpus 3450, 3433).
    // Accept a stack-guard pass block that exits via a frame-restored tailcall
    // (SP offset == 0) in addition to TERM_RET.
    bool pass_exit = (fn.terms[pass].op == TERM_RET);
    if (!pass_exit && fn.terms[pass].op == TERM_TAILCALL &&
        fn.terms[pass].val < fn.num_insts) {
      const uint32_t tc_id = fn.terms[pass].val;
      const auto& tc = fn.insts[tc_id];
      const SsaCallRegSnapshot* tc_snap =
          scratch.call_snap_by_inst ? scratch.call_snap_by_inst[tc_id] : find_snapshot(fn, tc_id);
      if (!tc.dead && tc.op == OP_TAILCALL && tc_snap &&
          sp.has_offset(tc_snap->sp) && sp.offset_of(tc_snap->sp) == 0LL) {
        pass_exit = true;
      }
    }
    if (!pass_exit) continue;
    const auto& cmp = fn.insts[cmp_id];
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
    bool adjacent_pad = false;
    bool pad_written = false;
    for (uint32_t k = 0; k < scratch.num_sp_stores; ++k) {
      const auto& row = scratch.sp_stores[k];
      const auto& v = fn.insts[row.inst_id];
      const bool proven_save = (v.mem_flags & IR_MEM_CALLEE_SPILL) ||
          (v.call_arg_flags & IR_MEM_PROLOGUE_CALLEE_SAVE);
      if (row.lo == off + 8 && proven_save) adjacent = true;
      // #10016, test_checked_frame_guard_tailcall_and_padding (corpus 3433):
      // Allow an unwritten 8-byte alignment pad between the guard slot and
      // the lowest proven callee-save slot.
      if (row.lo == off + 16 && proven_save) adjacent_pad = true;
      if (row.hi > off + 8 && row.lo < off + 16) pad_written = true;
      if (row.hi <= off || row.lo >= off + 8) continue;
      uint64_t saved;
      if (store != kNoVal || row.lo != off || row.hi != off + 8 || v.block != 0u ||
          v.pc >= reload.pc || v.pc >= fn.insts[fresh].pc || (v.mem_flags & IR_MEM_VOLATILE) ||
          !global_slot(v.src1, saved) || saved != slot || v.src1 == fresh) return;
      store = row.inst_id;
    }
    if ((!adjacent && !(adjacent_pad && !pad_written)) || store == kNoVal) return;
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
                                        bool& mirror_guard, bool plan_guard_copy,
                                        bool allow_prologue_fp_lr = false,
                                        bool allow_d1_prologue_fp_lr = false,
                                        bool* used_d1 = nullptr) {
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
  uint32_t d1_frame_bytes = 0u;
  if (returning_call) {
    for (uint32_t fi = 0u; fi < scratch.num_frame_record_stores; ++fi) {
      if (scratch.work) ++scratch.work->frame_record_candidates;
      const uint32_t fid = scratch.frame_record_stores[fi];
      const IrInst& fv = fn.insts[fid];
      if (!(fv.mem_flags & IR_MEM_CALLEE_SPILL) &&
          !(fv.call_arg_flags & (IR_MEM_PROLOGUE_CALLEE_SAVE | IR_MEM_PRE_ESCAPE_SAVE))) continue;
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
      // PR #10016 (Round 5 Agent D, test_aapcs64_stack_bridge_prologue_callee_save_frame_record,
      // test_aapcs64_combined_stack_and_x8_unaligned_copyback_and_prologue_save):
      // Any later SP escape (such as a local X8 call) demotes prologue `stp x29,x30,[sp,#N-16]`
      // from IR_MEM_FRAME_RECORD to IR_MEM_PROLOGUE_CALLEE_SAVE or IR_MEM_PRE_ESCAPE_SAVE
      // (already gated above by IR_CALL_BEFORE_DYNAMIC_ESCAPE). In Recompile mode on AAPCS64,
      // accept a dominating, reaching FP/LR callee-save pair at [-16,-8) as bounding -snap_sp_off.
      // Reject if either FP or LR was overwritten before the call.
      // PR #10016 (R15 Wave 2A Role X, Cluster D1: 1902, 4766):
      // Permit prologue_fp_lr on AAPCS64 Recompile even when !indirect_result_unknown,
      // strictly gated on dominating unmodified stp x29,x30 at [-16,-8), -snap_sp_off <= 4096,
      // and zero SP-derived GP args x0..x7 (keeps 1281, 1308, 2972, 4880 rejected).
      bool d1_eligible = false;
      if (!allow_prologue_fp_lr && allow_d1_prologue_fp_lr && plan_guard_copy &&
          variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
          snap_has_off && snap_sp_off >= -4096) {
        bool has_sp_gp_arg = false;
        const uint32_t check_regs[9] = {0u, 1u, 2u, 3u, 4u, 5u, 6u, 7u, 20u};
        for (uint32_t r : check_regs) {
          const uint32_t g = snap->gp[r];
          if (g < fn.num_insts &&
              (scratch.sp_table.is_derived(g) || scratch.sp_table.has_offset(g))) {
            has_sp_gp_arg = true;
            break;
          }
        }
        d1_eligible = !has_sp_gp_arg;
      }
      bool prologue_fp_lr = false;
      if ((allow_prologue_fp_lr || d1_eligible) && plan_guard_copy && variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
          !(fv.mem_flags & IR_MEM_FRAME_RECORD) && fv.mem_bytes == 8u &&
          (fv.call_arg_flags & (IR_MEM_PROLOGUE_CALLEE_SAVE | IR_MEM_PRE_ESCAPE_SAVE)) != 0u &&
          fv.src1 < fn.num_insts && fn.insts[fv.src1].op == OP_CALLEE_SAVED &&
          fn.insts[fv.src1].slot == kSlotX0 + 29u && fid + 1u < fn.num_insts) {
        const IrInst& lr = fn.insts[fid + 1u];
        int64_t lroff = 0LL, lrend = 0LL;
        if (!lr.dead && lr.pc == fv.pc && lr.block == fv.block && lr.op == OP_MEM_STORE &&
            lr.mem_bytes == 8u &&
            (lr.call_arg_flags & (IR_MEM_PROLOGUE_CALLEE_SAVE | IR_MEM_PRE_ESCAPE_SAVE)) != 0u &&
            lr.src1 < fn.num_insts && fn.insts[lr.src1].op == OP_CALLEE_SAVED &&
            fn.insts[lr.src1].slot == kSlotX0 + 30u &&
            scratch.sp_table.relative_offset(fn.insts, lr.src0, snap->sp, &lroff) &&
            lroff == -snap_sp_off - 8 &&
            !__builtin_add_overflow(lroff, static_cast<int64_t>(lr.mem_bytes), &lrend) &&
            may_reach_sp_rel(call.mem_token, fid + 1u, lroff, lrend)) {
          prologue_fp_lr = true;
        }
      }
      if (snap_has_off && snap_sp_off <= -32 && snap_sp_off >= -(1LL << 20) &&
          snap_sp_off % 16 == 0 && foff == -snap_sp_off - 16 &&
          ((fv.mem_flags & IR_MEM_FRAME_RECORD) || prologue_fp_lr) && fv.mem_bytes == 8u &&
          (fv.block == call.block ? fid < call_inst_id :
              fn.cfg.dom_tin && fn.cfg.dom_tout && fn.dominates(fv.block, call.block)) &&
          may_reach_sp_rel(call.mem_token, fid, foff, fend)) {
        if ((fv.mem_flags & IR_MEM_FRAME_RECORD) || allow_prologue_fp_lr)
          frame_bytes = static_cast<uint32_t>(-snap_sp_off);
        else
          d1_frame_bytes = static_cast<uint32_t>(-snap_sp_off);
      }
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
  } else if (plan_guard_copy && variant == hex::abi::Arm64AbiVariant::AAPCS64 && call.op != OP_TAILCALL && snap_has_off &&
             snap_sp_off <= -32 && snap_sp_off >= -(1LL << 20) && snap_sp_off % 16 == 0) {
    // PR #10016, test_noreturn_frame_record_window (1718, 1841, 1845, 3445, 4699).
    // A cold non-returning BL (such as __stack_chk_fail or __assert_rtn) cannot
    // exclude higher stores via returning_frame_record_off, but when both halves
    // of the prologue FP/LR frame record at entry SP-16 and entry SP-8 dominate
    // the call and reach its memory token unmodified, the outgoing stack window
    // below that record is bounded by -snap_sp_off for private stack transfer.
    bool live_fp = false;
    bool live_lr = false;
    for (uint32_t fi = 0u; fi < scratch.num_frame_record_stores && (!live_fp || !live_lr); ++fi) {
      if (scratch.work) ++scratch.work->frame_record_candidates;
      const uint32_t fid = scratch.frame_record_stores[fi];
      const IrInst& fv = fn.insts[fid];
      if ((fv.call_arg_flags & IR_MEM_PRE_ESCAPE_SAVE) &&
          !(call.call_arg_flags & IR_CALL_BEFORE_DYNAMIC_ESCAPE)) continue;
      if (!(fv.mem_flags & IR_MEM_FRAME_RECORD) || fv.mem_bytes != 8u) continue;
      int64_t foff = 0LL, fend = 0LL;
      if (!scratch.sp_table.relative_offset(fn.insts, fv.src0, snap->sp, &foff) ||
          __builtin_add_overflow(foff, static_cast<int64_t>(fv.mem_bytes), &fend)) continue;
      const bool is_fp = (foff == -snap_sp_off - 16);
      const bool is_lr = (foff == -snap_sp_off - 8);
      if (!is_fp && !is_lr) continue;
      if ((fv.block == call.block ? fid < call_inst_id :
           fn.cfg.dom_tin && fn.cfg.dom_tout && fn.dominates(fv.block, call.block)) &&
          may_reach_sp_rel(call.mem_token, fid, foff, fend)) {
        if (is_fp) live_fp = true;
        if (is_lr) live_lr = true;
      }
    }
    if (live_fp && live_lr) frame_bytes = static_cast<uint32_t>(-snap_sp_off);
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
          if (!frame_bytes && d1_frame_bytes) {
            frame_bytes = d1_frame_bytes;
            if (used_d1) *used_d1 = true;
          }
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
                                      WalkScratch& ws, bool allow_narrow_scalar = false,
                                      uint32_t scalar_bytes = 0u) {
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
      } else if (allow_narrow_scalar && store_lo == arg_lo && store_bytes < expected_bytes &&
                 (store_bytes == 1u || store_bytes == 2u || store_bytes == 4u) &&
                 store_bytes == scalar_bytes && ins.src1 < ni) {
        // AAPCS64/Darwin permits a narrow scalar integer store into an 8-byte
        // stack slot with upper bytes unspecified; accept only when the store
        // width matches the prototyped scalar width (no zero-filling).
        const IrInst& sv = fn.insts[ins.src1];
        if (!sv.dead && sv.reg_class == REG_CLASS_GP && sv.width > 0u && sv.width <= 64u) {
          finish_val(ins.src1);
          continue;
        }
        finish_fail();
        continue;
      } else if (store_lo <= arg_lo && store_hi >= arg_hi && store_bytes > expected_bytes &&
                 ins.src1 < ni) {
        // Wide store covering [arg_lo, arg_hi). Because `fn` is const here, we
        // cannot materialize a new shift/extract SSA instruction; accept ONLY
        // when an exact expected_bytes-wide SSA slice already exists (rel_off==0
        // and the stored value is an explicit ZEXT/SEXT of that exact width).
        const int64_t rel_off = arg_lo - store_lo;
        const IrInst& sv = fn.insts[ins.src1];
        if (rel_off == 0 && !sv.dead &&
            (sv.op == OP_ZEXT || sv.op == OP_SEXT) &&
            sv.src0 < ni && !fn.insts[sv.src0].dead &&
            fn.insts[sv.src0].reg_class == REG_CLASS_GP &&
            // #10244: SXTB of 0x180 changes the low word to 0xffffff80.
            // Only an extension of the entire argument preserves its bits
            // (test_ir_call_args_native, wide stack stores).
            sv.imm == expected_bytes * 8u &&
            fn.insts[sv.src0].width == expected_bytes * 8u) {
          finish_val(sv.src0);
          continue;
        }
        finish_fail();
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

    // A previous call can write to the adjacent outgoing slot. Only the
    // entry memory token proves there are no more stores to inspect.
    if (ins.dead != 0u || ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) {
      finish_ambig();
      continue;
    }
    if (ins.op == OP_PARAM) {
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

// REG-DARWIN-PRINTF-SLOTS (test_verified_darwin_printf_slots): a verified
// literal format proves the consumed arguments even if the caller saved a
// register at SP+16. A plain variadic declaration cannot exclude a third
// conversion. Require the exact %s,%s or %s,%d layout of the format proof.
bool verified_darwin_printf_slots(const hex::abi::CallPrototype& proto, const SsaCallSite& site) {
  using Kind = hex::decomp::ir::CallArgBindingKind;
  using Class = hex::abi::AbiClass;
  const auto& abi = site.abi;
  if (!proto.library_proto || proto.name_only || proto.caller_inferred || proto.callee_inferred ||
      !proto.variadic || proto.fixed_param_count != 1 || !proto.args || !proto.has_return ||
      abi.arg_count != proto.arg_count || abi.gp_arg_mask != 1u || abi.fp_arg_mask ||
      abi.uses_x8_sret || abi.ret.partial || abi.fp_ret_mask) return false;
  // Exact _printf(%s,%s) / _printf(%s,%d) format proof.
  if (abi.ret.kind == hex::decomp::ir::CallReturnKind::GPR1) {
    if (proto.arg_count != 3u || abi.stack_arg_bytes != 16u || !abi.ret.is_signed ||
        abi.ret.bits != 32u || abi.gp_ret_mask != 1u) return false;
    for (uint32_t i = 0u; i < 3u; ++i) {
      const auto& arg = abi.args[i];
      if (arg.param_index != static_cast<int32_t>(i) || arg.is_aggregate ||
          arg.is_variadic_anonymous != (i != 0u)) return false;
      if (i == 0u ? arg.kind != Kind::REG :
          (arg.kind != Kind::STACK || arg.stack_offset != (i - 1u) * 8u)) return false;
      if (i == 2u && arg.abi_class == Class::INTEGER && arg.is_signed &&
          arg.bits == 32u && arg.bytes == 4u) continue;
      if (arg.abi_class != Class::POINTER || arg.bits != 64u || arg.bytes != 8u ||
          !proto.args[i].type_name || hex::StringView(proto.args[i].type_name) != "const char *") return false;
    }
    return true;
  }
  // Exact _NSLog(NSString *fmt, ...) static __cfstring format proof.
  if (abi.ret.kind == hex::decomp::ir::CallReturnKind::VOID) {
    if (proto.arg_count < 1u || proto.arg_count > hex::abi::kMaxClassifierArgs ||
        abi.gp_ret_mask != 0u) return false;
    const uint32_t full_stack = (proto.arg_count - 1u) * 8u;
    const bool tail_i32 = (proto.arg_count >= 2u &&
                           abi.args[proto.arg_count - 1u].abi_class == Class::INTEGER &&
                           abi.args[proto.arg_count - 1u].is_signed &&
                           abi.args[proto.arg_count - 1u].bits == 32u &&
                           abi.args[proto.arg_count - 1u].bytes == 4u);
    if (abi.stack_arg_bytes != full_stack &&
        !(tail_i32 && abi.stack_arg_bytes == full_stack - 4u)) return false;
    for (uint32_t i = 0u; i < proto.arg_count; ++i) {
      const auto& arg = abi.args[i];
      if (arg.param_index != static_cast<int32_t>(i) || arg.is_aggregate ||
          arg.is_variadic_anonymous != (i != 0u)) return false;
      if (i == 0u ? arg.kind != Kind::REG :
          (arg.kind != Kind::STACK || arg.stack_offset != (i - 1u) * 8u)) return false;
      if (i == 0u) {
        if (arg.abi_class != Class::POINTER || arg.bits != 64u || arg.bytes != 8u ||
            !proto.args[0].type_name || hex::StringView(proto.args[0].type_name) != "void *") return false;
        continue;
      }
      if (arg.abi_class == Class::POINTER && arg.bits == 64u && arg.bytes == 8u &&
          proto.args[i].type_name && hex::StringView(proto.args[i].type_name) == "void *") continue;
      if (arg.abi_class == Class::INTEGER && arg.is_signed &&
          ((arg.bits == 32u && arg.bytes == 4u) || (arg.bits == 64u && arg.bytes == 8u))) continue;
      return false;
    }
    return true;
  }
  return false;
}

uint32_t resolve_stack_arg_value(const SsaFunction& fn, uint32_t call_id, uint32_t snap_sp,
                                 uint32_t stack_offset, uint32_t expected_bytes,
                                 CallAbiScratch& scratch, bool allow_narrow_scalar = false,
                                 uint32_t scalar_bytes = 0u) {
  if (call_id >= fn.num_insts || snap_sp == kNoVal) return kNoVal;
  if (expected_bytes == 0u || expected_bytes > 16u) return kNoVal;
  const int64_t arg_lo = static_cast<int64_t>(stack_offset);
  int64_t arg_hi = 0LL;
  if (__builtin_add_overflow(arg_lo, static_cast<int64_t>(expected_bytes), &arg_hi)) return kNoVal;
  return resolve_stack_arg_from_token(fn, scratch.sp_table, fn.insts[call_id].mem_token, snap_sp,
                                      arg_lo, arg_hi, expected_bytes, scratch.walk,
                                      allow_narrow_scalar, scalar_bytes);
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
    if (!(save.mem_flags & IR_MEM_CALLEE_SPILL) &&
        !(save.call_arg_flags & (IR_MEM_PROLOGUE_CALLEE_SAVE | IR_MEM_PRE_ESCAPE_SAVE))) return;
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

// #10016: Reject any override expression that reads an unmaterialized
// OP_CALL_CLOBBER (directly or through a PHI chain).
bool operand_reads_call_clobber(const SsaFunction& fn, uint32_t id, uint32_t depth = 0u) {
  if (id >= fn.num_insts) return false;
  if (depth >= 4u) return true;
  const auto& v = fn.insts[id];
  if (v.op == OP_CALL_CLOBBER) return true;
  if (v.op == OP_PHI) {
    if (!fn.phi_args || v.phi_off > fn.num_phi_args || v.phi_cnt > fn.num_phi_args - v.phi_off)
      return true;
    for (uint32_t j = 0u; j < v.phi_cnt; ++j) {
      if (operand_reads_call_clobber(fn, fn.phi_args[v.phi_off + j].val, depth + 1u))
        return true;
    }
    return false;
  }
  if (v.op == OP_COPY || v.op == OP_ZEXT || v.op == OP_SEXT) {
    return operand_reads_call_clobber(fn, v.src0, depth + 1u);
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

bool inst_operands_read_call_clobber(const SsaFunction& fn, const IrInst& v) {
  if (v.src0 != kNoVal && operand_reads_call_clobber(fn, v.src0)) return true;
  if (v.src1 != kNoVal && operand_reads_call_clobber(fn, v.src1)) return true;
  if (v.src2 != kNoVal && operand_reads_call_clobber(fn, v.src2)) return true;
  return false;
}

// #10016: Prove that an SP-derived expression (such as OP_SELECT for SSO
// std::string::c_str() or OP_PHI of local stack addresses) only ever produces
// in-frame stack offsets [sp_off, 0) or non-SP pointers. Never accepts caller-frame
// offsets (>= 0) or dynamic SP arithmetic.
bool is_safe_inframe_sp_expr(const SsaFunction& fn, const SpOffsetTable& sp,
                             uint32_t snap_sp, uint32_t id, uint32_t depth = 0u) {
  if (id >= fn.num_insts) return false;
  if (!sp.is_derived(id) && !sp.has_offset(id)) return true;
  if (sp.has_offset(id)) {
    return sp.has_offset(snap_sp) &&
           sp.offset_of(id) >= sp.offset_of(snap_sp) &&
           sp.offset_of(id) < 0;
  }
  if (depth >= 4u) return false;
  const auto& v = fn.insts[id];
  if (v.op == OP_COPY) return is_safe_inframe_sp_expr(fn, sp, snap_sp, v.src0, depth + 1u);
  if (v.op == OP_SELECT) {
    return is_safe_inframe_sp_expr(fn, sp, snap_sp, v.src1, depth + 1u) &&
           is_safe_inframe_sp_expr(fn, sp, snap_sp, v.src2, depth + 1u);
  }
  if (v.op == OP_PHI) {
    if (!fn.phi_args || v.phi_off > fn.num_phi_args || v.phi_cnt == 0u ||
        v.phi_cnt > fn.num_phi_args - v.phi_off)
      return false;
    for (uint32_t j = 0u; j < v.phi_cnt; ++j) {
      if (!is_safe_inframe_sp_expr(fn, sp, snap_sp, fn.phi_args[v.phi_off + j].val, depth + 1u))
        return false;
    }
    return true;
  }
  return false;
}

// #10016: Prove that SSA instruction `id` defines all 128 bits of a Q register
// on AArch64 (either a full 128-bit write or a 32/64-bit scalar FP/load write
// that architecturally zeroes upper bits). Partial-lane inserts fail closed.
bool is_full_vec_overwrite(const SsaFunction& fn, uint32_t id, uint32_t call_id,
                           bool allow_fp_mov = false, bool allow_phi = false,
                           uint32_t lane = 0u, uint32_t depth = 0u,
                           const SpOffsetTable* sp = nullptr,
                           uint32_t* visited = nullptr) {
  if (id >= fn.num_insts || call_id >= fn.num_insts || depth >= 8u) return false;
  uint32_t local_visited[8]{};
  if (!visited) visited = local_visited;
  for (uint32_t k = 0u; k < depth; ++k) {
    if (visited[k] == id) return false;
  }
  visited[depth] = id;
  const auto& v = fn.insts[id];
  const auto& c = fn.insts[call_id];
  if (v.dead || v.reg_class != REG_CLASS_VEC) return false;
  if (depth == 0u && v.block != c.block &&
      (!fn.cfg.dom_tin || !fn.cfg.dom_tout || !fn.dominates(v.block, c.block)))
    return false;
  if (v.op == OP_COPY) {
    return is_full_vec_overwrite(fn, v.src0, call_id, allow_fp_mov, allow_phi, lane,
                                 depth + 1u, sp, visited);
  }
  if (v.op == OP_PHI) {
    // PR #10016 (Round 5 Agent B / R14 W2B Fix D-R3, corpus 3268, 3518):
    // A vector PHI merging full-width or scalar-zero-extended vector overwrites
    // (bounded depth <= 8, cycle-safe, no SP-derived operands, no untracked clobbers)
    // provably overwrites the entire Q lane on every incoming path.
    if (!allow_phi || (v.width != 32u && v.width != 64u && v.width != 128u) ||
        !fn.phi_args || !v.phi_cnt || v.phi_off > fn.num_phi_args ||
        v.phi_cnt > fn.num_phi_args - v.phi_off)
      return false;
    for (uint32_t m = 0u; m < v.phi_cnt; ++m) {
      const uint32_t pv = fn.phi_args[v.phi_off + m].val;
      if (pv == id || pv >= fn.num_insts) return false;
      const uint32_t pw = fn.insts[pv].width;
      if (pw != 32u && pw != 64u && pw != 128u) return false;
      if (!is_full_vec_overwrite(fn, pv, call_id, allow_fp_mov, allow_phi, lane,
                                 depth + 1u, sp, visited))
        return false;
    }
    return true;
  }
  if (inst_operands_read_call_clobber(fn, v)) return false;
  if (sp) {
    if (v.op == OP_MEM_LOAD) {
      // #10016 (R15 Wave 2A Role X, Cluster S1: 1027, 1186):
      // Under plan_guard_copy (allow_phi), permit data loads from read-only
      // caller-stack constant offsets (>= 0); non-constant SP-derived addresses
      // and non-load SP-derived operands remain rejected.
      if (v.src0 != kNoVal && sp->is_derived(v.src0) &&
          (!sp->has_offset(v.src0) || (!allow_phi && sp->offset_of(v.src0) >= 0)))
        return false;
    } else {
      const uint32_t srcs[3] = {v.src0, v.src1, v.src2};
      for (uint32_t s : srcs) {
        if (s != kNoVal && (sp->is_derived(s) || sp->has_offset(s))) return false;
      }
    }
  }
  switch (v.op) {
    case OP_MEM_LOAD:
      return (v.mem_bytes == 4u && v.width == 32u) ||
             (v.mem_bytes == 8u && v.width == 64u) ||
             (v.mem_bytes == 16u && v.width == 128u);
    case OP_FP_ADD:
    case OP_FP_SUB:
    case OP_FP_MUL:
    case OP_FP_DIV:
    case OP_FP_NEG:
    case OP_FP_ABS:
    case OP_FP_SQRT:
    case OP_FP_MIN:
    case OP_FP_MAX:
    case OP_FP_MADD:
    case OP_FP_MSUB:
    case OP_FP_CVT:
    case OP_FP_SCVTF:
    case OP_FP_UCVTF:
    case OP_FP_SELECT:
    case OP_FP_MAXNM:
    case OP_FP_MINNM:
    case OP_FP_RINT:
      return v.width == 32u || v.width == 64u;
    case OP_FP_MOV:
      // #10016 (corpus 2337/2659/2376, test_aapcs64_x8_fmov_vec_override):
      // Scalar FMOV into S/D (imm, reg, or GP-to-FP) writes bits [31:0]/[63:0]
      // and architecturally zeroes upper Q bits. Operands were checked against
      // call clobbers above so post-call clobber sources still fail closed.
      return allow_fp_mov && (v.width == 32u || v.width == 64u) &&
             (v.subop == FP_MOV_IMM || v.subop == FP_MOV_REG || v.subop == FP_MOV_FROM_GP);
    case OP_NEON_INTRINSIC: {
      // #10016 (corpus 3156/4376, test_aapcs64_x8_neon_movi_vec_override):
      // Full-128-bit zero MOVI into V0 (MOVI V0.16B, #0) clears all 128 bits of
      // Q0 with no register inputs. Non-zero MOVI, MVNI, V1..V7 MOVI, and
      // partial-lane inserts stay rejected in Display mode (allow_phi == false,
      // preserving test_q0_zero_movi_and_scalar_q0_after_call).
      if (allow_fp_mov && lane == 0u && v.width == 128u &&
          v.subop == IR_NEON_MOVI && v.imm == 0u)
        return true;
      // #10016 (R16 Role S, Cluster S-C / corpus 3518):
      // In Recompile mode (allow_phi && allow_fp_mov), lowered 64-bit
      // (zero-extending upper 64 bits) and 128-bit NEON value ops define all
      // 128 bits of the Q register. Partial-lane updates qualify only when
      // their base src0 is itself a proven full-vector overwrite.
      if (!allow_phi || !allow_fp_mov || !sp || (v.width != 64u && v.width != 128u)) return false;
      if (v.subop == IR_NEON_LANE_INS_ELEM || v.subop == IR_NEON_LANE_INS_GEN ||
          v.subop == IR_NEON_ORR_IMM || v.subop == IR_NEON_BIC_IMM) {
        return is_full_vec_overwrite(fn, v.src0, call_id, allow_fp_mov, allow_phi, lane,
                                     depth + 1u, sp, visited);
      }
      if (v.subop == IR_NEON_ADD || v.subop == IR_NEON_SUB || v.subop == IR_NEON_AND ||
          v.subop == IR_NEON_ORR || v.subop == IR_NEON_EOR || v.subop == IR_NEON_FADD ||
          v.subop == IR_NEON_FMUL || v.subop == IR_NEON_BIC || v.subop == IR_NEON_ORN ||
          v.subop == IR_NEON_BSL || v.subop == IR_NEON_BIT || v.subop == IR_NEON_BIF ||
          v.subop == IR_NEON_USHL || v.subop == IR_NEON_CMEQ || v.subop == IR_NEON_CMHI ||
          v.subop == IR_NEON_CMHS || v.subop == IR_NEON_DUP_GEN || v.subop == IR_NEON_DUP_ELEM ||
          v.subop == IR_NEON_CMGT || v.subop == IR_NEON_CMGE || v.subop == IR_NEON_UZP1 ||
          v.subop == IR_NEON_UZP2 || v.subop == IR_NEON_ZIP1 || v.subop == IR_NEON_ZIP2 ||
          v.subop == IR_NEON_TRN1 || v.subop == IR_NEON_TRN2 || v.subop == IR_NEON_EXT ||
          v.subop == IR_NEON_MOVI || v.subop == IR_NEON_MVNI || v.subop == IR_NEON_MVN ||
          v.subop == IR_NEON_NEG || v.subop == IR_NEON_ABS || v.subop == IR_NEON_CNT ||
          v.subop == IR_NEON_REV64 || v.subop == IR_NEON_REV32 || v.subop == IR_NEON_REV16 ||
          v.subop == IR_NEON_CMEQ_ZERO || v.subop == IR_NEON_CMLT_ZERO ||
          v.subop == IR_NEON_CMGT_ZERO || v.subop == IR_NEON_CMGE_ZERO ||
          v.subop == IR_NEON_SHL_IMM || v.subop == IR_NEON_USHR_IMM ||
          v.subop == IR_NEON_SSHR_IMM || v.subop == IR_NEON_XTN ||
          v.subop == IR_NEON_UXTL || v.subop == IR_NEON_SXTL ||
          v.subop == IR_NEON_UADDLV || v.subop == IR_NEON_ADDV ||
          v.subop == IR_NEON_DUP_SCALAR || v.subop == IR_NEON_TBL ||
          (v.subop >= IR_NEON_FSUB && v.subop <= IR_NEON_FP_ELEM) ||
          (v.subop >= IR_NEON_TAIL_BINOP && v.subop <= IR_NEON_TAIL_SHIFT_ACC)) {
        return true;
      }
      return false;
    }

    default:
      return false;
  }
}

// #10016: Prove that SSA instruction `id` is a safe explicit GP register value
// for an omitted bridge lane X{r} (r >= bridge_gp_prefix). Never bind caller-frame
// or dynamic SP expressions, PHIs, call clobbers, or dead calls.
bool is_explicit_gp_override(const SsaFunction& fn, const SpOffsetTable& sp,
                             const SsaCallRegSnapshot& snap, uint32_t id,
                             uint32_t r, uint32_t call_id, bool reject_sp_derived = false,
                             bool allow_phi = false, uint32_t depth = 0u,
                             uint32_t* visited = nullptr) {
  if (id >= fn.num_insts || call_id >= fn.num_insts || depth >= 8u) return false;
  uint32_t local_visited[8]{};
  if (!visited) visited = local_visited;
  for (uint32_t k = 0u; k < depth; ++k) {
    if (visited[k] == id) return false;
  }
  visited[depth] = id;
  const auto& g = fn.insts[id];
  const auto& c = fn.insts[call_id];
  if (g.reg_class != REG_CLASS_GP || (g.width != 32u && g.width != 64u)) return false;
  if (g.op == OP_COPY) {
    return is_explicit_gp_override(fn, sp, snap, g.src0, r, call_id, reject_sp_derived,
                                   allow_phi, depth + 1u, visited);
  }
  if (g.op == OP_PHI) {
    // #10016 (R14 W2B Fix D-R3, corpus 3388, 4485): Under Recompile stack-bridged calls,
    // allow a live GP PHI merging non-SP-derived, non-clobber explicit GP values
    // (bounded depth <= 8, cycle-safe) to materialize via bridge_overrides->gp_vals[r].
    if (!allow_phi || g.dead || !fn.phi_args || !g.phi_cnt ||
        g.phi_off > fn.num_phi_args || g.phi_cnt > fn.num_phi_args - g.phi_off)
      return false;
    if (depth == 0u && g.block != c.block &&
        (!fn.cfg.dom_tin || !fn.cfg.dom_tout || !fn.dominates(g.block, c.block)))
      return false;
    for (uint32_t m = 0u; m < g.phi_cnt; ++m) {
      const uint32_t pv = fn.phi_args[g.phi_off + m].val;
      if (pv == id || !is_explicit_gp_override(fn, sp, snap, pv, r, call_id, reject_sp_derived,
                                               allow_phi, depth + 1u, visited))
        return false;
    }
    return true;
  }
  if (g.op == OP_CALL_CLOBBER || g.op == OP_CALLEE_SAVED || g.op == OP_NOP)
    return false;
  if (g.op == OP_PARAM) {
    if (depth == 0u && (!allow_phi || g.imm == r)) return false;
    return !g.dead;
  }
  if (g.dead && g.op != OP_CONST) return false;
  if (depth == 0u && g.block != c.block &&
      (!fn.cfg.dom_tin || !fn.cfg.dom_tout || !fn.dominates(g.block, c.block)))
    return false;
  if (inst_operands_read_call_clobber(fn, g)) return false;
  if (sp.is_derived(id) || sp.has_offset(id)) {
    // PR #10016 (Round 4 Agent B): On a stack-bridged call (outgoing_frame_bytes != 0),
    // the callee runs on a copied private stack frame. An SP-derived omitted GP lane
    // (e.g. ADD X3, SP, #8 before a second BL; test_stack_bridge_vector_and_gp_overrides
    // mode 2) would pass a pointer into the caller's original stack frame instead of the
    // copied frame; reject it so Recompile fails closed (HEX_ERR_UNSUPPORTED).
    if (reject_sp_derived) return false;
    if (!sp.has_offset(id) || !sp.has_offset(snap.sp) ||
        sp.offset_of(id) < sp.offset_of(snap.sp) || sp.offset_of(id) >= 0)
      return false;
  }
  return true;
}

void clear_site(SsaCallSite& s) {
  __builtin_memset(&s, 0, sizeof(s));
  s.call_inst_id = kNoVal;
  s.sret_value_id = kNoVal;
  s.swift_error_value_id = kNoVal;
  s.frame_step_x8_val = kNoVal;
  for (uint32_t r = 0u; r < 8u; ++r) {
    s.frame_step_gp_vals[r] = kNoVal;
  }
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
  if (!fn.insts || call_id == kNoVal || call_id >= fn.num_insts || !reg.valid()) return kNoVal;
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

// #10016 (1512), test_guarded_gp_tags. All exits share one 16-byte
// frame. A call exit transforms only X1, using its own logical immediate.
// The one call-free exit writes a constant GP pair. Neither touches Q0..Q3.
const DecInsn* guarded_gp_tags(const SsaFunction& fn) {
  if (!fn.ret_abi_ambiguous || !fn.has_ret_val || fn.ret_is_fp || fn.ret_width != 64u ||
      fn.hfa_count || !fn.num_call_snaps || fn.num_call_snaps > 8u || !fn.dec ||
      fn.word_count < 10u || fn.word_count > 128u || !fn.cfg.reachable_mask) return nullptr;
  const auto* d = fn.dec;
  if (d[0].kind != DEC_STP || d[0].addr_mode != ADDR_PRE_INDEX || d[0].flags ||
      d[0].width != 64u || d[0].rn != 31u || d[0].rd != 29u || d[0].rm != 30u ||
      d[0].imm_s != -16 || d[1].kind != DEC_FP_FROM_SP || d[1].imm_s) return nullptr;
  const DecInsn* literals = nullptr;
  uint32_t calls = 0u;
  // Only a 64-bit CBZ X0 may skip MOVZ X0,#0. All other branches
  // must land before a complete exit or inside the dispatcher.
  bool targeted[128]{}, nonzero_possible[128]{};
  for (uint32_t i = 2u; i < fn.word_count; ++i) {
    const auto& v = d[i];
    if (v.kind == DEC_BL || (v.kind == DEC_MOVZ && !v.rd)) {
      if (i + 3u >= fn.word_count || targeted[i + 2u] || targeted[i + 3u] ||
          (targeted[i + 1u] &&
           (nonzero_possible[i + 1u] || v.kind != DEC_MOVZ || v.imm_u))) return nullptr;
      const auto* t = d + i;
      if (t[2].kind != DEC_LDP || t[2].addr_mode != ADDR_POST_INDEX || t[2].flags ||
          t[2].width != 64u || t[2].rd != 29u || t[2].rm != 30u ||
          t[2].rn != 31u || t[2].imm_s != 16 || t[3].kind != DEC_RET ||
          t[3].rn != 30u) return nullptr;
      if (t[0].kind == DEC_BL && t[1].kind == DEC_LOGIC_IMM && !t[1].flags &&
          t[1].width == 64u && t[1].rn == 1u && t[1].rd == 1u && t[1].subop <= 1u) {
        ++calls;
      } else if (!literals && t[0].kind == DEC_MOVZ && t[1].kind == DEC_MOVZ &&
                 t[0].rd == 0u && t[1].rd == 1u && t[0].width == 64u && t[1].width == 64u &&
                 t[0].aux < 4u && t[1].aux < 4u) {
        literals = t;
      } else return nullptr;
      i += 3u;
      continue;
    }
    if (v.kind == DEC_B_COND ||
        ((v.kind == DEC_CBZ || v.kind == DEC_CBNZ) && v.rd <= 1u)) {
      if (v.target_idx <= i || v.target_idx >= fn.word_count) return nullptr;
      targeted[v.target_idx] = true;
      if (v.kind != DEC_CBZ || v.rd || v.width != 64u) nonzero_possible[v.target_idx] = true;
      continue;
    }
    if (v.kind == DEC_MOVN && v.rd == 9u) continue;
    if ((v.kind == DEC_SUB_REG || v.kind == DEC_SUB_IMM) &&
        v.flags == DEC_FLAG_SETS_FLAGS && v.width == 64u &&
        (v.rd == 8u || v.rd == 31u)) continue;
    return nullptr;
  }
  if (d[fn.word_count - 1u].kind != DEC_RET) return nullptr;
  return calls == fn.num_call_snaps ? literals : nullptr;
}

// #10016, 826, test_guarded_fcvt_result. A guarded unary call returning
// FCVT S0,D0 or zero also has a possible GP return. Prove that X0:X1
// and Q1..Q3 on the alternate exit still equal their entry values, and
// that the call exit preserves those lanes from the BL. Neither the
// callee's prototype nor the public function's return type is assumed.
bool guarded_fcvt_result(const SsaFunction& fn) {
  if (!fn.ret_abi_ambiguous || !fn.has_ret_val || !fn.ret_is_fp ||
      fn.ret_width != 32u || fn.hfa_count || fn.num_call_snaps != 1u ||
      !fn.dec || fn.word_count < 9u || fn.word_count > 64u) return false;
  const uint32_t start = fn.word_count - 8u;
  const auto* t = fn.dec + start;
  if (t[0].kind != DEC_STP || t[0].addr_mode != ADDR_PRE_INDEX ||
      t[0].flags || t[0].width != 64u || t[0].rd != 29u || t[0].rm != 30u ||
      t[0].rn != 31u || t[0].imm_s != -16 ||
      t[1].kind != DEC_FP_FROM_SP || t[1].imm_s != 0 || t[2].kind != DEC_BL ||
      t[3].kind != DEC_FP_CVT || t[3].rd || t[3].rn ||
      t[3].width != 32u || t[3].aux != 64u ||
      t[4].kind != DEC_LDP || t[4].addr_mode != ADDR_POST_INDEX ||
      t[4].flags || t[4].width != 64u || t[4].rd != 29u || t[4].rm != 30u ||
      t[4].rn != 31u || t[4].imm_s != 16 ||
      t[5].kind != DEC_RET || t[5].rn != 30u ||
      t[6].kind != DEC_FP_MOV || t[6].subop != FP_MOV_FROM_GP ||
      t[6].rd != 0u || t[6].rn != 31u || t[6].width != 32u ||
      t[7].kind != DEC_RET || t[7].rn != 30u) return false;

  // Acyclic argument selection. Only W8 tests/loads and X0 address
  // selection, no branch into the frame or the middle of the zero exit.
  // W8 must be defined before any split. Otherwise a mixed-width PHI
  // might truncate an incoming 64-bit indirect-result pointer on one arm.
  if (fn.dec[0].kind != DEC_MEM_LOAD || fn.dec[0].rd != 8u) return false;
  bool reaches_zero[64]{};
  reaches_zero[start + 6u] = true;
  for (uint32_t j = start; j; --j) {
    const auto& v = fn.dec[j - 1u];
    if (v.kind == DEC_B || v.kind == DEC_CBZ || v.kind == DEC_CBNZ ||
        v.kind == DEC_TBZ || v.kind == DEC_TBNZ) {
      if (v.target_idx < j || (v.target_idx > start && v.target_idx != start + 6u) ||
          (v.kind != DEC_B && v.rd != 8u && v.rd != 0u)) return false;
      reaches_zero[j - 1u] = reaches_zero[v.target_idx] ||
          (v.kind != DEC_B && reaches_zero[j]);
      continue;
    }
    const bool load = v.kind == DEC_MEM_LOAD && v.addr_mode == ADDR_UNSIGNED_OFFSET &&
        !(v.flags & ~DEC_FLAG_SIGNED) && v.rn == 0u;
    if (v.rd == 0u && v.width == 64u && !v.flags && v.rn == 0u &&
        (v.kind == DEC_ADD_IMM || load)) {
      if (reaches_zero[j]) return false;
    } else if (!load || v.rd != 8u || v.width != 32u) return false;
    reaches_zero[j - 1u] = reaches_zero[j];
  }
  return reaches_zero[0];
}

// #10016, test_joined_cursor_store. A direct allocation feeds the
// destination PHI. Each iteration advances X0 by the header size, then
// either copies Q0 to that address or passes it to the next BL.
uint32_t joined_copy_cursor(const SsaFunction& fn) {
  if (!fn.ret_abi_ambiguous || !fn.call_snaps || !fn.dec || !fn.phi_args ||
      !fn.cfg.dom_tin || !fn.cfg.dom_tout || !fn.blk_start || !fn.terms ||
      fn.num_call_snaps < 2u || fn.num_call_snaps > 3u) return kNoVal;
  for (uint32_t c = 0; c < fn.num_call_snaps; ++c) {
    const auto& snap = fn.call_snaps[c];
    if (snap.call_inst >= fn.num_insts || snap.gp[0] >= fn.num_insts ||
        snap.gp[8] >= fn.num_insts) continue;
    const auto& call = fn.insts[snap.call_inst];
    const auto& arg = fn.insts[snap.gp[0]];
    const auto& cursor = fn.insts[snap.gp[8]];
    if (call.dead || call.op != OP_CALL || call.block >= fn.num_blocks ||
        fn.terms[call.block].op == TERM_TRAP || arg.dead || arg.op != OP_ADD ||
        arg.width != 64u || arg.src0 != snap.gp[8] || arg.src1 >= fn.num_insts ||
        fn.insts[arg.src1].op != OP_CONST || fn.insts[arg.src1].imm != 8u ||
        cursor.dead || cursor.op != OP_PHI || cursor.width != 64u ||
        cursor.block != arg.block || cursor.block >= fn.num_blocks ||
        cursor.phi_cnt != 2u || cursor.phi_off > fn.num_phi_args ||
        fn.num_phi_args - cursor.phi_off < 2u || !fn.dominates(cursor.block, call.block))
      continue;
    const uint64_t idx = (arg.pc - fn.base_addr) / 4u;
    if (idx >= fn.word_count || idx <= fn.blk_start[arg.block]) continue;
    const auto& mov = fn.dec[idx - 1u];
    const auto& st = fn.dec[idx];
    if (mov.kind != DEC_LOGIC_REG || mov.rd || mov.rn != 31u || mov.rm != 8u ||
        mov.flags || mov.width != 64u || mov.subop != 4u || mov.aux ||
        st.kind != DEC_MEM_STORE || st.flags || st.width != 64u || st.rn ||
        st.rd < 8u || st.rd > 28u || st.addr_mode != ADDR_POST_INDEX || st.imm_s != 8)
      continue;
    bool init = false, advance = false;
    for (uint32_t j = 0; j < 2u; ++j) {
      const auto& edge = fn.phi_args[cursor.phi_off + j];
      if (edge.val >= fn.num_insts || edge.pred_blk >= fn.num_blocks) return kNoVal;
      const auto& v = fn.insts[edge.val];
      if (v.dead || v.width != 64u || v.block >= fn.num_blocks) return kNoVal;
      if (v.op == OP_CALL && v.block != cursor.block && fn.dominates(v.block, cursor.block))
        init = true;
      if (v.op == OP_ADD && v.block == edge.pred_blk && fn.dominates(cursor.block, v.block) &&
          v.src1 < fn.num_insts && fn.insts[v.src1].op == OP_CONST &&
          fn.insts[v.src1].imm == 32u && v.src0 < fn.num_insts) {
        // The next record follows either this same cursor or its SP
        // reload after BL. The update is stored back to that same slot.
        const auto& base = fn.insts[v.src0];
        const uint64_t step = (v.pc - fn.base_addr) / 4u;
        if (base.dead || base.op != OP_PHI || base.block != v.block || base.phi_cnt != 2u ||
            base.phi_off > fn.num_phi_args || fn.num_phi_args - base.phi_off < 2u ||
            step + 1u >= fn.word_count) return kNoVal;
        const auto& save = fn.dec[step + 1u];
        if (save.kind != DEC_MEM_STORE || save.flags || save.rn != 31u || save.rd != 8u ||
            save.width != 64u || save.addr_mode != ADDR_UNSIGNED_OFFSET ||
            fn.dec[step].kind != DEC_ADD_IMM || fn.dec[step].rd != 8u) return kNoVal;
        bool same = false, reloaded = false;
        for (uint32_t l = 0u; l < 2u; ++l) {
          const auto& prev = fn.phi_args[base.phi_off + l];
          if (prev.val >= fn.num_insts) return kNoVal;
          if (prev.val == snap.gp[8]) same = true;
          const auto& ld = fn.insts[prev.val];
          if (ld.dead || ld.op != OP_MEM_LOAD || ld.block != call.block ||
              ld.pc != call.pc + 4u || ld.pc - fn.base_addr >= fn.word_count * 4ULL) continue;
          const auto& reload = fn.dec[(ld.pc - fn.base_addr) / 4u];
          if (reload.kind == DEC_MEM_LOAD && !reload.flags && reload.rn == 31u &&
              reload.rd == 8u && reload.width == 64u && reload.addr_mode == ADDR_UNSIGNED_OFFSET &&
              reload.imm_s == save.imm_s) reloaded = true;
        }
        advance = same && reloaded;
      }
    }
    if (init && advance) return snap.gp[0];
  }
  return kNoVal;
}

bool stack_frame_may_depend_on_clobber(const SsaFunction& fn, uint32_t root,
                                       const SpOffsetTable& sp, int64_t base,
                                       int64_t saved_top, bool darwin) {
  uint32_t stack[64]{};
  uint32_t seen_ids[64]{};
  uint32_t sp_top = 0u, seen_cnt = 0u;
  bool incomplete = false;
  auto push = [&](uint32_t vid) {
    if (vid >= fn.num_insts) { incomplete = true; return; }
    for (uint32_t j = 0u; j < seen_cnt; ++j)
      if (seen_ids[j] == vid) return;
    if (seen_cnt < 64u && sp_top < 64u) {
      seen_ids[seen_cnt++] = vid;
      stack[sp_top++] = vid;
    } else incomplete = true;
  };
  push(root);
  while (sp_top && !incomplete) {
    const uint32_t cur = stack[--sp_top];
    const auto& ci = fn.insts[cur];
    if (ci.op == OP_CALL_CLOBBER) return true;
    // #10016, test_reused_stack_arguments: a prior BL can write a
    // pointer to [SP] later reloaded into X8 alongside X0 = SP+8.
    // Darwin replay excludes stacked sources of hidden registers.
    // A truncated dependency walk cannot establish this exclusion.
    if (darwin && ci.op == OP_MEM_LOAD && sp.is_derived(ci.src0)) return true;
    if (ci.dead && ci.op == OP_MEM_LOAD && sp.is_derived(ci.src0) &&
        (!sp.has_offset(ci.src0) || !ci.mem_bytes || sp.offset_of(ci.src0) < base ||
         sp.offset_of(ci.src0) > saved_top - static_cast<int64_t>(ci.mem_bytes)))
      return true;
    if (ci.op == OP_PHI) {
      // PR #10194 IR-R4-002. A PHI starting at UINT32_MAX with one
      // argument must not wrap to zero (test_stack_frame_dependency_limit).
      if (!fn.phi_args || !ci.phi_cnt || static_cast<uint64_t>(ci.phi_off) + ci.phi_cnt > fn.num_phi_args) return true;
      for (uint32_t pi = 0u; pi < ci.phi_cnt; ++pi) push(fn.phi_args[ci.phi_off + pi].val);
    } else if (ci.op != OP_CALL && ci.op != OP_ICALL && ci.op != OP_PARAM && ci.op != OP_CONST) {
      if (ci.src0 != kNoVal) push(ci.src0);
      if (ci.src1 != kNoVal) push(ci.src1);
      if (ci.src2 != kNoVal) push(ci.src2);
    }
  }
  // PR #10194 IR-R4-001. X4 after 65 ADDs may depend on a
  // clobber beyond the walk budget on AAPCS64 as well as Darwin.
  // test_ir_ssa_call_abi_native.cpp, test_stack_frame_dependency_limit.
  return incomplete;
}

// Determine the proven GP argument count of a direct OP_CALL/OP_TAILCALL when
// available, so synthetic pre-ABI src0/src1/src2 slots (which SSA populates
// unconditionally with X0/X1/X2) do not falsely mark a preceding void/sret call
// result as used. Returns true and writes *out_gp_argc only when soundly proven.
static bool proven_direct_call_gp_argc(const SsaFunction& fn, const IrInst& u,
                                       const SsaCallProtoLookup* lookup,
                                       const Arm64CalleeReads* callee_reads,
                                       uint32_t callee_reads_count,
                                       uint32_t* out_gp_argc) {
  if ((u.op != OP_CALL && !(u.op == OP_TAILCALL && u.subop != 1u)) || u.imm == 0u) return false;
  if (callee_reads && callee_reads_count > 0u) {
    if (const auto* r = find_callee_reads(callee_reads, callee_reads_count, u.imm)) {
      if (r->proven_gp_contract || r->proven_sret_x8) {
        *out_gp_argc = r->proven_gp_argc;
        return true;
      }
      if (r->word_accessor) {
        *out_gp_argc = 1u;
        return true;
      }
    }
  }
  if (lookup && lookup->resolve) {
    hex::abi::CallPrototype pr{};
    const uint32_t uid = static_cast<uint32_t>(&u - fn.insts);
    if (lookup->resolve(lookup->user, u.imm, uid, &pr) &&
        // #10312: an inferred zero-argument placeholder cannot rule
        // out forwarding the preceding call's X1 result.
        pr.has_args && !pr.variadic && !pr.callee_inferred && !pr.caller_inferred &&
        !pr.name_only && pr.arg_count <= 8u && (!pr.arg_count || pr.args)) {
      uint32_t gp_n = 0u;
      bool ok = true;
      for (uint32_t a = 0u; a < pr.arg_count; ++a) {
        const auto& ad = pr.args[a];
        if (!ad.type_name || !ad.type_name[0] || ad.is_aggregate == hex::abi::TriBool::TRUE_VAL ||
            ad.is_hfa == hex::abi::TriBool::TRUE_VAL || ad.is_hva == hex::abi::TriBool::TRUE_VAL) {
          ok = false;
          break;
        }
        const hex::StringView tn(ad.type_name);
        if (tn != "float" && tn != "double" && tn != "hex_vec128_t") ++gp_n;
      }
      if (ok) {
        *out_gp_argc = gp_n;
        return true;
      }
    }
  }
  return false;
}

// Transitive live-use check for a call result (X0 = call_id, and optionally
// V0 = extra_val). Follows OP_PHI transitively so dead SSA join PHIs do not
// trigger false return-value uses, and ignores unused synthetic src0/src1/src2
// slots on subsequent direct calls whose proven GP arity is smaller.
static bool is_call_result_truly_used(const SsaFunction& fn, hex::Arena& scratch_arena,
                                      uint32_t call_id, uint32_t extra_val,
                                      const SsaCallProtoLookup* lookup,
                                      const Arm64CalleeReads* callee_reads,
                                      uint32_t callee_reads_count,
                                      bool ignore_x0_term_ret,
                                      bool allow_void_caller_term_ret,
                                      bool ignore_x0_phi_term_ret = false) {
  if (fn.num_insts == 0u) return false;
  hex::ArenaScope scope(scratch_arena);
  uint8_t* visited = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, fn.num_insts);
  uint32_t* work = scratch_arena.alloc<uint32_t>(fn.num_insts);
  if (!visited || !work) return true;  // Fail closed on OOM.

  uint32_t head = 0u, tail = 0u;
  auto push_val = [&](uint32_t v) {
    if (v < fn.num_insts && !visited[v]) {
      visited[v] = 1u;
      work[tail++] = v;
    }
  };
  push_val(call_id);
  if (extra_val != kNoVal) push_val(extra_val);

  constexpr uint32_t kMaxUseScanSteps = 65536u;
  uint32_t use_scan_steps = 0u;
  while (head < tail) {
    const uint32_t cur = work[head++];
    for (uint32_t ui = 0u; ui < fn.num_insts; ++ui) {
      if (++use_scan_steps > kMaxUseScanSteps) return true;
      const auto& u = fn.insts[ui];
      if (u.dead != 0u || u.op == OP_CALL_CLOBBER) continue;
      if (u.reg_class == REG_CLASS_MEM) {
        if (u.op == OP_MEM_LOAD || u.op == OP_LOAD || u.op == OP_MEM_STORE ||
            ir_op_is_atomic(u.op) || u.op == OP_NEON_INTRINSIC) {
          if (u.src0 == cur) return true;
          // #10312 test_sparse_sret_contract: ST1 consumes V0 in src1.
          if (u.op == OP_NEON_INTRINSIC && u.src1 == cur) return true;
          if ((u.op == OP_MEM_STORE || u.op == OP_ATOMIC_STORE ||
               u.op == OP_ATOMIC_RMW || u.op == OP_ATOMIC_CAS) && u.src1 == cur) return true;
          if (u.op == OP_ATOMIC_CAS && u.src2 == cur) return true;
        }
        continue;
      }
      if (u.op == OP_PHI) {
        if (fn.phi_args && u.phi_off <= fn.num_phi_args &&
            u.phi_cnt <= fn.num_phi_args - u.phi_off) {
          // #10312 test_sparse_sret_contract: a V0 seed can pass through
          // vector PHIs even when no second result value was supplied.
          if (u.reg_class != fn.insts[cur].reg_class) continue;
          for (uint32_t j = 0u; j < u.phi_cnt; ++j) {
            if (fn.phi_args[u.phi_off + j].val == cur) {
              push_val(ui);
              break;
            }
          }
        }
        continue;
      }
      if (u.op == OP_CALL || u.op == OP_TAILCALL) {
        if (fn.call_args && u.call_arg_off <= fn.num_call_args &&
            u.call_arg_cnt <= fn.num_call_args - u.call_arg_off) {
          for (uint32_t j = 0u; j < u.call_arg_cnt; ++j) {
            if (fn.call_args[u.call_arg_off + j] == cur) return true;
          }
        }
        if (u.src0 == cur || u.src1 == cur || u.src2 == cur) {
          uint32_t gp_argc = 3u;
          if (proven_direct_call_gp_argc(fn, u, lookup, callee_reads, callee_reads_count, &gp_argc)) {
            if ((u.src0 == cur && gp_argc >= 1u) ||
                (u.src1 == cur && gp_argc >= 2u) ||
                (u.src2 == cur && gp_argc >= 3u)) {
              return true;
            }
          } else {
            return true;
          }
        }
        continue;
      }
      if (u.src0 == cur || u.src1 == cur || u.src2 == cur) return true;
      if (fn.call_args && u.call_arg_off <= fn.num_call_args &&
          u.call_arg_cnt <= fn.num_call_args - u.call_arg_off) {
        for (uint32_t j = 0u; j < u.call_arg_cnt; ++j) {
          if (fn.call_args[u.call_arg_off + j] == cur) return true;
        }
      }
    }
  }

  for (uint32_t b = 0u; fn.terms && b < fn.num_blocks; ++b) {
    if (fn.cfg.reachable_mask && !fn.cfg.reachable_mask[b]) continue;
    const uint32_t tv = fn.terms[b].val;
    if (tv >= fn.num_insts || !visited[tv]) continue;
    if (fn.terms[b].op == TERM_RET) {
      if (fn.ret_is_fp && tv == call_id) continue;
      if (ignore_x0_term_ret && tv == call_id) continue;
      if (ignore_x0_phi_term_ret &&
          (tv == call_id || (fn.insts[tv].op == OP_PHI && fn.insts[tv].reg_class == REG_CLASS_GP))) continue;
      if (allow_void_caller_term_ret && callee_reads && callee_reads_count > 0u &&
          (tv == call_id || (tv < fn.num_insts && fn.insts[tv].op == OP_PHI && fn.insts[tv].reg_class == REG_CLASS_GP))) {
        if (fn.base_addr != 0u) {
          if (const auto* self_r = find_callee_reads(callee_reads, callee_reads_count, fn.base_addr)) {
            if ((self_r->proven_gp_contract || self_r->proven_sparse_gp_contract ||
                 self_r->proven_fixed_stack_contract) &&
                !self_r->proven_gp_returns_x0 && !self_r->proven_gp_passthrough_x0 &&
                self_r->proven_vec_ret == 0u) {
              continue;
            }
          }
        }
        auto is_void_call_val = [&](uint32_t v) -> bool {
          if (v >= fn.num_insts || fn.insts[v].op != OP_CALL || fn.insts[v].imm == 0u) return false;
          if (const auto* r2 = find_callee_reads(callee_reads, callee_reads_count, fn.insts[v].imm)) {
            if ((r2->proven_gp_contract || r2->proven_sparse_gp_contract ||
                 r2->proven_fixed_stack_contract) && !r2->proven_gp_returns_x0 &&
                !r2->proven_gp_passthrough_x0 && r2->proven_vec_ret == 0u) {
              return true;
            }
          }
          if (lookup && lookup->resolve) {
            hex::abi::CallPrototype lp{};
            if (lookup->resolve(lookup->user, fn.insts[v].imm, v, &lp) && lp.has_return &&
                lp.ret.type_name && hex::StringView(lp.ret.type_name) == "void" &&
                lp.ret.bits == 0u && lp.ret.bytes == 0u) {
              return true;
            }
          }
          return false;
        };
        auto is_void_or_param_ret = [&](uint32_t v) -> bool {
          if (v == kNoVal) return true;
          if (v >= fn.num_insts) return false;
          if (is_void_call_val(v)) return true;
          const IrInst& iv = fn.insts[v];
          if (iv.op == OP_PHI && iv.reg_class == REG_CLASS_GP &&
              fn.phi_args && iv.phi_off <= fn.num_phi_args && iv.phi_cnt <= fn.num_phi_args - iv.phi_off) {
            bool saw_void = false;
            for (uint32_t j = 0u; j < iv.phi_cnt; ++j) {
              const uint32_t pv = fn.phi_args[iv.phi_off + j].val;
              if (is_void_call_val(pv)) { saw_void = true; continue; }
              if (pv < fn.num_insts && fn.insts[pv].op == OP_PARAM &&
                  fn.insts[pv].reg_class == REG_CLASS_GP && fn.insts[pv].imm == 0u) {
                bool param_used_elsewhere = false;
                for (uint32_t ui = 0u; ui < fn.num_insts && !param_used_elsewhere; ++ui) {
                  if (++use_scan_steps > kMaxUseScanSteps) { param_used_elsewhere = true; break; }
                  const IrInst& u = fn.insts[ui];
                  if (u.dead || ui == v) continue;
                  if (u.src0 == pv || u.src1 == pv || u.src2 == pv) { param_used_elsewhere = true; break; }
                  if (u.op == OP_PHI && fn.phi_args && u.phi_off <= fn.num_phi_args &&
                      u.phi_cnt <= fn.num_phi_args - u.phi_off) {
                    for (uint32_t pj = 0u; pj < u.phi_cnt; ++pj) {
                      if (fn.phi_args[u.phi_off + pj].val == pv) { param_used_elsewhere = true; break; }
                    }
                  }
                  if (!param_used_elsewhere && fn.call_args && u.call_arg_off <= fn.num_call_args &&
                      u.call_arg_cnt <= fn.num_call_args - u.call_arg_off) {
                    for (uint32_t cj = 0u; cj < u.call_arg_cnt; ++cj) {
                      if (fn.call_args[u.call_arg_off + cj] == pv) { param_used_elsewhere = true; break; }
                    }
                  }
                }
                for (uint32_t tb = 0u; tb < fn.num_blocks && !param_used_elsewhere; ++tb) {
                  if (fn.cfg.reachable_mask && !fn.cfg.reachable_mask[tb]) continue;
                  if (fn.terms[tb].op == TERM_RET) continue;
                  if (fn.terms[tb].val == pv) { param_used_elsewhere = true; break; }
                }
                if (!param_used_elsewhere && fn.call_snaps) {
                  for (uint32_t si = 0u; si < fn.num_call_snaps && !param_used_elsewhere; ++si) {
                    const uint32_t ci = fn.call_snaps[si].call_inst;
                    if (ci >= fn.num_insts || fn.insts[ci].dead || fn.insts[ci].call_arg_cnt != 0u) continue;
                    for (uint32_t gr = 0u; gr < 8u; ++gr) {
                      if (fn.call_snaps[si].gp[gr] == pv) { param_used_elsewhere = true; break; }
                    }
                  }
                }
                if (!param_used_elsewhere) continue;
              }
              return false;
            }
            return saw_void;
          }
          return false;
        };
        bool all_void_rets = is_void_or_param_ret(tv);
        for (uint32_t b2 = 0u; all_void_rets && b2 < fn.num_blocks; ++b2) {
          if (fn.cfg.reachable_mask && !fn.cfg.reachable_mask[b2]) continue;
          if (fn.terms[b2].op != TERM_RET) continue;
          if (!is_void_or_param_ret(fn.terms[b2].val)) {
            all_void_rets = false;
            break;
          }
        }
        if (all_void_rets) continue;
      }
    }
    return true;
  }
  return false;
}

HexStatus materialize_ssa_call_sites(const SsaFunction& fn, hex::abi::Arm64AbiVariant variant,
                                     const SsaCallProtoLookup* lookup, hex::Arena& out_arena,
                                     SsaCallAbiTable* out, SsaCallAbiWorkStats* work,
                                     bool plan_guard_copy, const ErrorTransfer* transfer,
                                     const Arm64CalleeReads* callee_reads, uint32_t callee_reads_count,
                                     bool display_accessors) {
  if (!out) return HEX_ERR_INVALID_ARG;
  if (work) *work = SsaCallAbiWorkStats{};
  // #10016, test_reuse_call_table_for_leaf. Clear all per-function
  // transfer proofs, including on the call-free fast path.
  *out = SsaCallAbiTable{};

  if (!fn.insts) return (fn.num_insts == 0u) ? HEX_OK : HEX_ERR_INVALID_ARG;
  uint32_t n = 0u;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (!ins.dead && (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL)) ++n;
  }
  if (n == 0u) return HEX_OK;

  SsaCallSite* sites = out_arena.alloc<SsaCallSite>(n);
  if (!sites) return HEX_ERR_OOM;

  constexpr uint32_t kMaxResumeWrites = 512u;
  uint32_t saved_write_ids[kMaxResumeWrites]{};
  uint8_t saved_write_regs[kMaxResumeWrites]{};
  uint32_t write_count = 0u;
  uint32_t k = 0u;
  {
  hex::ArenaScope sc(out_arena);
  uint8_t* d1_site = hex::arena_alloc_zeroed<uint8_t>(out_arena, n);
  if (!d1_site) return HEX_ERR_OOM;
  CallAbiScratch scratch{};
  if (!init_call_abi_scratch(fn, out_arena, &scratch)) return HEX_ERR_OOM;
  scratch.work = work;
  identify_checked_frame_guard(fn, scratch);
  identify_guarded_fields(fn, scratch, out_arena);

  bool has_any_sp_x8 = false;
  if (fn.call_snaps) {
    for (uint32_t si = 0u; si < fn.num_call_snaps; ++si) {
      const uint32_t x8v = fn.call_snaps[si].gp[8];
      if (x8v < fn.num_insts &&
          (scratch.sp_table.is_derived(x8v) || scratch.sp_table.has_offset(x8v))) {
        has_any_sp_x8 = true;
        break;
      }
    }
  }
  bool has_stack_store = false;
  bool has_any_sp_store = false;
  bool has_caller_stack_arg_copy = false;
  bool has_any_self_call = false;
  bool has_any_tailcall = false;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (!ins.dead) {
      if (ins.op == OP_TAILCALL) {
        const auto* tr = (ins.subop == 0u && ins.imm != 0ULL && callee_reads && callee_reads_count > 0u)
                             ? find_callee_reads(callee_reads, callee_reads_count, ins.imm)
                             : nullptr;
        const bool tail_no_stack =
            tr && !tr->stack &&
            (tr->proven_gp_contract || tr->proven_sparse_gp_contract || tr->word_accessor);
        if (!tail_no_stack) has_any_tailcall = true;
      }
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
      } else if (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) {
        // #10312: a tail callee with no incoming SP reads may still
        // dereference a pointer to the caller's stack passed in X0.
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
        (tail && s.q0_input == SsaCallSite::Q0Input::Load && entry_vectors_from(snap, 1u)) ||
        (n == 1u && !tail && s.frame_vec_prefix > 0u && s.frame_vec_prefix <= 4u &&
         entry_vectors_from(snap, s.frame_vec_prefix));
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
    // #10016, test_frame_step_execution (759, 1704, 1555, 1427, 1708, 1428).
    // A single-block function whose entry BL takes stack pointers can run
    // every BL at the exact entry SP via a multi-step entry shim.
    const bool three_block_skip = fn.num_blocks == 3u && fn.terms != nullptr &&
        fn.terms[0].op == TERM_COND_ZERO &&
        ((fn.terms[0].succ_true == 2 && fn.terms[0].succ_false == 1) ||
         (fn.terms[0].succ_true == 1 && fn.terms[0].succ_false == 2)) &&
        fn.terms[1].op == TERM_BR && fn.terms[1].succ_true == 2 &&
        fn.terms[2].op == TERM_RET;
    const bool entry_frame_steps = plan_guard_copy && !tail && !guard_prefix &&
        (fn.num_blocks == 1u || three_block_skip) && &s == sites && ins.block == 0u && n > 1u;
    // #10016, test_terminal_frame_bank_join (1870). A common final BL
    // can take SP in X0 after an optional earlier BL. The omitted lanes
    // must still pass capture_predecessors below, including the skip edge.
    const bool joined = plan_guard_copy && n > 1u && variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
        !tail && ins.block != 0u && ins.block < fn.num_blocks && fn.terms &&
        fn.terms[ins.block].op == TERM_RET && fn.terms[ins.block].val == s.call_inst_id &&
        &s == &sites[n - 1u] && s.q0_input == SsaCallSite::Q0Input::Forward;
    const bool entry_bank = (n == 1u || tail || guard_prefix || entry_frame_steps) &&
        s.forward_entry_gp_tail && vectors;
    if (!frame_bytes && (entry_bank || joined) && ins.op == OP_CALL &&
        s.bridge_gp_prefix <= 8u && scratch.sp_table.has_offset(snap.sp) &&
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
          const bool entry_record = joined && fp.block == 0u && fn.cfg.dom_tin &&
              fn.cfg.dom_tout && fn.dominates(fp.block, ins.block);
          if (!entry_record && (!entry_bank || fp.block != ins.block)) continue;
          auto saved = [&](const IrInst& v, uint32_t reg, int64_t off) {
            return !v.dead && v.block == fp.block && v.op == OP_MEM_STORE && v.mem_bytes == 8u &&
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
                if (v.dead || (v.block == fp.block && k >= id) ||
                    ((entry_record || entry_frame_steps) && v.block != fp.block)) continue;
                if (entry_record && (v.op == OP_CALL || v.op == OP_ICALL)) return;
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
            if (entry_record) {
              // #10016, test_terminal_frame_bank_join. BL1 runs below the
              // frame. Even omitted arguments (e.g. X7 = SP+8) must not
              // expose that frame to it. Check snapshots before DCE.
              for (uint32_t c = 0u; c + 1u < n; ++c) {
                const auto prev = sites[c].call_inst_id;
                if (prev >= s.call_inst_id || fn.insts[prev].op != OP_CALL ||
                    sites[c].unprototyped_stack_args_unknown) return;
                const auto* before = scratch.call_snap_by_inst
                    ? scratch.call_snap_by_inst[prev] : find_snapshot(fn, prev);
                if (!before || !scratch.sp_table.has_offset(before->sp) ||
                    scratch.sp_table.offset_of(before->sp) != sp) return;
                for (uint32_t r = 0u; r <= 8u; ++r)
                  if (scratch.sp_table.is_derived(before->gp[r]) ||
                      scratch.sp_table.has_offset(before->gp[r])) return;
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
    if (!s.frame_gp_mask) s.frame_vec_prefix = 0u;
    // PR #10016 (Round 5 Agent D, test_aapcs64_combined_stack_and_local_x8_with_inline_vecs,
    // test_aapcs64_combined_stack_and_x8_unaligned_copyback_and_prologue_save):
    // On AAPCS64 Recompile, allow a combined outgoing-stack-arg + local-X8 indirect-result
    // call (e.g. corpus 1542: SP=-144, X8=-64; corpus 2354: SP=-96, X8=-88) when X8 lies
    // strictly above outgoing SP+0 and strictly below FP/LR (-16), and no GP arg X0..X7 is
    // SP-derived. hex_call_stack_gp8 passes &stack_frame[x8_rel] directly in X8 and clamps
    // post-call copy-back to [0, x8_rel) so callee writes through X8 are never overwritten.
    bool combo_x8_stack =
        plan_guard_copy && variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
        frame_bytes != 0u && !s.frame_gp_mask &&
        s.indirect_result_unknown && s.indirect_result_offset < -16 &&
        scratch.sp_table.has_offset(snap.sp) &&
        s.indirect_result_offset > scratch.sp_table.offset_of(snap.sp) &&
        scratch.sp_table.has_offset(snap.gp[8]) &&
        scratch.sp_table.offset_of(snap.gp[8]) == s.indirect_result_offset;
    if (combo_x8_stack) {
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (scratch.sp_table.is_derived(snap.gp[r]) || scratch.sp_table.has_offset(snap.gp[r])) {
          combo_x8_stack = false;
          break;
        }
      }
    }
    if (!entry_self || !frame_bytes || (!combo_x8_stack && s.indirect_result_unknown) ||
        s.bridge_gp_prefix > 8u ||
        (!combo_x8_stack && (scratch.sp_table.is_derived(snap.gp[8]) || scratch.sp_table.has_offset(snap.gp[8]))) ||
        (ins.op == OP_CALL && ins.imm == fn.base_addr) || (ins.call_arg_flags & IR_CALL_ARG_MISSING_WIDE)) {
      s.frame_vec_prefix = 0u;
      s.unprototyped_stack_args_unknown = true;
      return;
    }
    s.outgoing_frame_bytes = frame_bytes;
    if (!s.forward_entry_gp_tail || !vectors) return;
    // PR #10016 (Round 4 Agent B): Only record has_stack_bridge when a call actually
    // binds a Recompile stack bridge (plan_guard_copy && capture_call_outputs).
    // Setting it earlier (for Display mode or calls with overwritten Q0/D0 such as
    // corpus 3268, 3684, 1340; test_display_no_spurious_stack_bridge_notes) triggered
    // the pass-2 store recheck on all later BLs and polluted them with spurious
    // /* unresolved stack arguments */ notes.
    if (plan_guard_copy) has_stack_bridge = true;
    s.capture_call_outputs = true;
    for (uint32_t r = 0u; r < 8u; ++r) s.arg_value_ids[r] = snap.gp[r];
    if (!combo_x8_stack) bind_prepared_x8(fn, s, snap);
  };
  k = 0u;
  for (uint32_t i = 0u; i < fn.num_insts && k < n; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead || (ins.op != OP_CALL && ins.op != OP_ICALL && ins.op != OP_TAILCALL)) continue;
    SsaCallSite& s = sites[k++];
    clear_site(s);
    s.call_inst_id = i;
    s.target = (ins.op == OP_CALL || (ins.op == OP_TAILCALL && ins.subop == 0u)) ? ins.imm : 0ULL;

    const auto bind_return_pieces = [&](bool& partial) {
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
        s.swift_error_value_id = find_call_defined_value(fn, i, hex::abi::RegRef{hex::abi::RegBank::GP, 21u});
        if (s.swift_error_value_id == kNoVal) partial = true;
      }
    };

    hex::abi::CallPrototype proto{};
    const bool resolved = lookup && lookup->resolve && lookup->resolve(lookup->user, s.target, i, &proto);
    // REG-ARM64-ACCESSOR (test_accessor_contract): stale X1 = 9 is
    // not an argument to the tagged getter. Only ordinary direct calls,
    // without a conflicting declaration or transfer convention.
    hex::abi::TypeDesc word{};
    hex::abi::TypeDesc contract_args[hex::abi::kMaxClassifierArgs]{};
    const bool is_direct_call_or_tail =
        ins.op == OP_CALL || (ins.op == OP_TAILCALL && ins.subop != 1u);
    if (display_accessors && is_direct_call_or_tail && s.target) {
      const bool is_self_call = (s.target == fn.base_addr);
      if (resolved && !is_self_call) {
        if (ins.op == OP_CALL) s.word_accessor = proto.word_accessor && proto.callee_inferred;
        s.proven_leaf = proto.proven_leaf && proto.callee_inferred;
        if (s.proven_leaf && !proto.has_return && proto.leaf_gp_defined == 2u) {
          bool use_gp2_ret = false;
          for (uint32_t ci = 0u; ci < fn.num_insts && !use_gp2_ret; ++ci) {
            const IrInst& cins = fn.insts[ci];
            if (cins.dead || cins.op != OP_CALL || cins.imm != s.target) continue;
            for (uint32_t ci2 = ci + 1u; ci2 < fn.num_insts; ++ci2) {
              const IrInst& c = fn.insts[ci2];
              if (c.block != cins.block || c.op != OP_CALL_CLOBBER) break;
              if (c.reg_class == REG_CLASS_GP && c.imm == 1u) {
                if (is_call_result_truly_used(
                        fn, out_arena, ci2, ci2, lookup, callee_reads, callee_reads_count,
                        /*ignore_x0_term_ret=*/false, /*allow_void_caller_term_ret=*/false)) {
                  use_gp2_ret = true;
                }
                break;
              }
            }
          }
          proto.has_return = true;
          if (use_gp2_ret) {
            static const hex::abi::MemberDesc kLeafGp2Members[2] = {
                {"uint64_t", 64u, 8u, 0u, 8u, nullptr, 0u, 0u, 0u, false},
                {"uint64_t", 64u, 8u, 8u, 8u, nullptr, 0u, 0u, 0u, false},
            };
            proto.ret.type_name = "hex_ret_gp2_t";
            proto.ret.is_aggregate = hex::abi::TriBool::TRUE_VAL;
            proto.ret.bits = 128u;
            proto.ret.bytes = 16u;
            proto.ret.alignment = 8u;
            proto.ret.has_layout = true;
            proto.ret.members = kLeafGp2Members;
            proto.ret.member_count = 2u;
          } else {
            word.type_name = "uint64_t";
            word.bits = 64u;
            word.alignment = word.bytes = 8u;
            word.is_signed = hex::abi::TriBool::FALSE_VAL;
            proto.ret = word;
          }
        }
      }
      bool self_proven_no_stack = false;
      if (is_self_call && ins.op == OP_CALL && callee_reads && callee_reads_count > 0u) {
        if (const auto* sr = find_callee_reads(callee_reads, callee_reads_count, s.target)) {
          self_proven_no_stack = (sr->proven_gp_contract || sr->proven_sparse_gp_contract) && !sr->stack;
        }
      }
      const bool upgrade_inferred =
          resolved && proto.callee_inferred && !s.word_accessor && !s.proven_leaf &&
          (!is_self_call || ((self_reads_no_caller_stack_args || self_proven_no_stack) && ins.op == OP_CALL));
      if ((!resolved || upgrade_inferred) &&
          callee_reads && callee_reads_count > 0u)
      if (const auto* r = find_callee_reads(callee_reads, callee_reads_count, s.target)) {
        if (!is_self_call && r->word_accessor) {
          word.type_name = "uint64_t";
          word.bits = 64u;
          word.alignment = word.bytes = 8u;
          word.is_signed = hex::abi::TriBool::FALSE_VAL;
          proto = {};
          proto.has_args = proto.has_return = true;
          proto.args = &word;
          proto.arg_count = 1u;
          proto.fixed_param_count = -1;
          proto.ret = word;
          s.word_accessor = true;
        // #10312 test_sparse_sret_contract: STR X2,[X8] is sparse and
        // still requires X8, which the ordinary GP path cannot express.
        } else if (!r->proven_sret_x8 && (r->proven_gp_contract || r->proven_sparse_gp_contract) &&
                   r->proven_gp_argc <= 8u && r->proven_vec_argc <= 8u &&
                   static_cast<uint32_t>(r->proven_gp_argc) + static_cast<uint32_t>(r->proven_vec_argc) <= 16u &&
                   !(r->proven_gp_returns_x0 && r->proven_vec_ret != 0u)) {
          // Check that no required GP/VEC argument at this site is an unresolved
          // full call-clobber (which cannot be lowered under a fixed contract
          // without triggering undeclared_ref_count validation failure).
          const SsaCallRegSnapshot* gp_snap =
              scratch.call_snap_by_inst ? scratch.call_snap_by_inst[i] : find_snapshot(fn, i);
          const bool is_bare_tail_thunk =
              (fn.num_blocks == 1u && ins.op == OP_TAILCALL && ins.subop == 0u &&
               gp_snap && r->proven_sparse_gp_contract);
          bool has_clobbered_arg = r->proven_sparse_gp_contract && (!gp_snap || r->proven_gp_mask == 0u);
          if (!has_clobbered_arg && r->proven_sparse_gp_contract && !is_bare_tail_thunk) {
            for (uint32_t ci = 0u; ci < fn.num_insts && !has_clobbered_arg; ++ci) {
              const IrInst& cins = fn.insts[ci];
              if (cins.dead || (cins.op != OP_CALL && cins.op != OP_TAILCALL) || cins.imm != s.target) continue;
              const SsaCallRegSnapshot* csnap =
                  scratch.call_snap_by_inst ? scratch.call_snap_by_inst[ci] : find_snapshot(fn, ci);
              if (!csnap) { has_clobbered_arg = true; break; }
              for (uint8_t a = 0u; a < r->proven_gp_argc; ++a) {
                const bool is_gap = ((r->proven_gp_mask >> a) & 1u) == 0u;
                if (is_gap) continue;
                const uint32_t av = csnap->gp[a];
                if (av == kNoVal || av >= fn.num_insts || fn.insts[av].dead != 0u ||
                    fn.insts[av].op == OP_CALL_CLOBBER) {
                  has_clobbered_arg = true;
                  break;
                }
              }
            }
          }
          if (gp_snap) {
            for (uint8_t a = 0u; a < r->proven_gp_argc; ++a) {
              if (r->proven_sparse_gp_contract && ((r->proven_gp_mask >> a) & 1u) == 0u) continue;
              const uint32_t av = gp_snap->gp[a];
              if (r->proven_sparse_gp_contract &&
                  (av == kNoVal || av >= fn.num_insts || fn.insts[av].dead != 0u ||
                   (!is_bare_tail_thunk && fn.insts[av].op == OP_CALL_CLOBBER))) {
                has_clobbered_arg = true;
                break;
              }
              if (av < fn.num_insts &&
                  fn.insts[av].op == OP_CALL_CLOBBER && fn.insts[av].subop == CLOBBER_FULL) {
                has_clobbered_arg = true;
                break;
              }
            }
            for (uint8_t v = 0u; !has_clobbered_arg && v < r->proven_vec_argc; ++v) {
              const uint32_t av = gp_snap->vec[v];
              if (av < fn.num_insts &&
                  fn.insts[av].op == OP_CALL_CLOBBER && fn.insts[av].subop == CLOBBER_FULL) {
                has_clobbered_arg = true;
                break;
              }
            }
          }
          bool passthrough_x0_return = false;
          if (!has_clobbered_arg && !r->proven_gp_returns_x0 && r->proven_gp_passthrough_x0) {
            // Keep the return type of a passthrough-X0 callee uniform across
            // all call sites to s.target in fn so mixed used/unused sites do
            // not trigger a declaration conflict. If proven_vec_ret is also
            // set (e.g. a C++ ctor using D0/S0 as scratch), only choose
            // uint64_t when at least one site uses X0 and no site uses V0.
            bool any_x0_use = false;
            bool any_v0_use = false;
            for (uint32_t ci = 0u; ci < fn.num_insts && !any_v0_use; ++ci) {
              const IrInst& cins = fn.insts[ci];
              if (cins.dead || cins.op != OP_CALL || cins.imm != s.target) continue;
              if (r->proven_vec_ret != 0u) {
                uint32_t v0_cid = kNoVal;
                for (uint32_t ci2 = ci + 1u; ci2 < fn.num_insts; ++ci2) {
                  const IrInst& c = fn.insts[ci2];
                  if (c.block != cins.block || c.op != OP_CALL_CLOBBER) break;
                  if (c.reg_class == REG_CLASS_VEC && c.imm == 0u) {
                    v0_cid = ci2;
                    break;
                  }
                }
                if (v0_cid != kNoVal && is_call_result_truly_used(
                        fn, out_arena, v0_cid, v0_cid, lookup, callee_reads, callee_reads_count,
                        /*ignore_x0_term_ret=*/false, /*allow_void_caller_term_ret=*/false)) {
                  any_v0_use = true;
                  break;
                }
              }
              if (!any_x0_use && is_call_result_truly_used(
                      fn, out_arena, ci, kNoVal, lookup, callee_reads, callee_reads_count,
                      /*ignore_x0_term_ret=*/false, /*allow_void_caller_term_ret=*/false)) {
                any_x0_use = true;
                if (r->proven_vec_ret == 0u) break;
              }
            }
            if (any_x0_use && !any_v0_use) passthrough_x0_return = true;
          }
          bool ret_used = false;
          if (!has_clobbered_arg && ins.op == OP_CALL &&
              !r->proven_noreturn && !r->proven_gp_returns_x0 && !passthrough_x0_return) {
            const bool allow_void_ret = r->proven_vec_ret == 0u;
            ret_used = is_call_result_truly_used(
                fn, out_arena, i, kNoVal, lookup, callee_reads, callee_reads_count,
                r->proven_vec_ret != 0u, allow_void_ret, r->proven_vec_ret != 0u);
          }
          // Guard (REG-ARM64-GP-CONTRACT): if the proven contract does not
          // define or preserve entry X0 and the caller reads X0 as a return
          // value, fail closed instead of inventing a return value.
          if (!has_clobbered_arg &&
              (r->proven_noreturn || r->proven_gp_returns_x0 || passthrough_x0_return || !ret_used)) {
            word.type_name = "uint64_t";
            word.bits = 64u;
            word.alignment = word.bytes = 8u;
            word.is_signed = hex::abi::TriBool::FALSE_VAL;
            uint32_t total_argc = 0u;
            for (uint8_t a = 0u; a < r->proven_gp_argc; ++a) contract_args[total_argc++] = word;
            for (uint8_t v = 0u; v < r->proven_vec_argc; ++v) {
              hex::abi::TypeDesc vt{};
              if (r->proven_vec_arg_bits[v] == 32u) {
                vt.type_name = "float";
                vt.bits = 32u;
                vt.alignment = vt.bytes = 4u;
              } else if (r->proven_vec_arg_bits[v] == 64u) {
                vt.type_name = "double";
                vt.bits = 64u;
                vt.alignment = vt.bytes = 8u;
              } else {
                vt.type_name = "hex_vec128_t";
                vt.bits = 128u;
                vt.alignment = vt.bytes = 16u;
                vt.is_vector = hex::abi::TriBool::TRUE_VAL;
              }
              contract_args[total_argc++] = vt;
            }
            proto = {};
            proto.has_args = true;
            proto.has_return = true;
            proto.args = total_argc ? contract_args : nullptr;
            proto.arg_count = total_argc;
            proto.fixed_param_count = -1;
            bool use_gp2_ret = false;
            if (r->proven_gp_returns_x0_x1) {
              for (uint32_t ci = 0u; ci < fn.num_insts && !use_gp2_ret; ++ci) {
                const IrInst& cins = fn.insts[ci];
                if (cins.dead || cins.op != OP_CALL || cins.imm != s.target) continue;
                for (uint32_t ci2 = ci + 1u; ci2 < fn.num_insts; ++ci2) {
                  const IrInst& c = fn.insts[ci2];
                  if (c.block != cins.block || c.op != OP_CALL_CLOBBER) break;
                  if (c.reg_class == REG_CLASS_GP && c.imm == 1u) {
                    if (is_call_result_truly_used(
                            fn, out_arena, ci2, ci2, lookup, callee_reads, callee_reads_count,
                            /*ignore_x0_term_ret=*/false, /*allow_void_caller_term_ret=*/false)) {
                      use_gp2_ret = true;
                    }
                    break;
                  }
                }
              }
            }
            if (use_gp2_ret) {
              static const hex::abi::MemberDesc kGp2Members[2] = {
                  {"uint64_t", 64u, 8u, 0u, 8u, nullptr, 0u, 0u, 0u, false},
                  {"uint64_t", 64u, 8u, 8u, 8u, nullptr, 0u, 0u, 0u, false},
              };
              proto.ret.type_name = "hex_ret_gp2_t";
              proto.ret.is_aggregate = hex::abi::TriBool::TRUE_VAL;
              proto.ret.bits = 128u;
              proto.ret.bytes = 16u;
              proto.ret.alignment = 8u;
              proto.ret.has_layout = true;
              proto.ret.members = kGp2Members;
              proto.ret.member_count = 2u;
            } else if (r->proven_gp_returns_x0 || passthrough_x0_return) {
              proto.ret = word;
            } else if (r->proven_vec_ret == 32u) {
              proto.ret.type_name = "float";
              proto.ret.bits = 32u;
              proto.ret.alignment = proto.ret.bytes = 4u;
            } else if (r->proven_vec_ret == 64u) {
              proto.ret.type_name = "double";
              proto.ret.bits = 64u;
              proto.ret.alignment = proto.ret.bytes = 8u;
            } else {
              proto.ret.type_name = "void";
              proto.ret.bits = 0u;
              proto.ret.alignment = proto.ret.bytes = 0u;
            }
            s.proven_gp_contract = true;
            if (r->proven_sparse_gp_contract) s.proven_sparse_gp_mask = r->proven_gp_mask;
          }
        } else if (!is_self_call &&
                   (ins.op == OP_CALL || (ins.op == OP_TAILCALL && ins.subop != 1u)) &&
                   r->proven_sret_x8 && r->proven_gp_argc <= 8u &&
                   r->proven_vec_argc <= 8u &&
                   static_cast<uint32_t>(r->proven_gp_argc) + static_cast<uint32_t>(r->proven_vec_argc) <= 15u) {
          const SsaCallRegSnapshot* snap =
              scratch.call_snap_by_inst ? scratch.call_snap_by_inst[i] : find_snapshot(fn, i);
          const bool inframe_x8 =
              ins.op == OP_CALL && snap && scratch.sp_table.has_offset(snap->gp[8]) &&
              scratch.sp_table.has_offset(snap->sp) &&
              scratch.sp_table.offset_of(snap->gp[8]) >= scratch.sp_table.offset_of(snap->sp) &&
              scratch.sp_table.offset_of(snap->gp[8]) < 0;
          const bool forwarded_param_x8 =
              ins.op == OP_TAILCALL && snap && snap->gp[8] < fn.num_insts &&
              fn.insts[snap->gp[8]].op == OP_PARAM && fn.insts[snap->gp[8]].reg_class == REG_CLASS_GP &&
              fn.insts[snap->gp[8]].imm == 8u;
          const bool defined_gp_x8 =
              ins.op == OP_CALL && snap && snap->gp[8] != kNoVal && snap->gp[8] < fn.num_insts &&
              fn.insts[snap->gp[8]].op != OP_CALL_CLOBBER;
          const bool valid_x8 =
              ins.op == OP_TAILCALL ? forwarded_param_x8
                                    : (inframe_x8 || defined_gp_x8 || (snap && reads_indirect_result(fn, scratch, *snap, i)));
          bool sret_clobbered_arg = false;
          if (snap) {
            for (uint8_t a = 0u; a < r->proven_gp_argc; ++a) {
              if (r->proven_sparse_gp_contract && ((r->proven_gp_mask >> a) & 1u) == 0u) continue;
              const uint32_t av = snap->gp[a];
              if (av < fn.num_insts &&
                  (fn.insts[av].dead != 0u ||
                   (fn.insts[av].op == OP_CALL_CLOBBER && fn.insts[av].subop == CLOBBER_FULL))) {
                sret_clobbered_arg = true;
                break;
              }
            }
            for (uint8_t v = 0u; !sret_clobbered_arg && v < r->proven_vec_argc; ++v) {
              const uint32_t av = snap->vec[v];
              if (av < fn.num_insts &&
                  (fn.insts[av].dead != 0u ||
                   (fn.insts[av].op == OP_CALL_CLOBBER && fn.insts[av].subop == CLOBBER_FULL))) {
                sret_clobbered_arg = true;
                break;
              }
            }
          }
          if (snap && valid_x8 && !sret_clobbered_arg) {
            bool ret_used = false;
            uint32_t v0_clobber_id = kNoVal;
            for (uint32_t ci = i + 1u; ci < fn.num_insts; ++ci) {
              const auto& c = fn.insts[ci];
              if (c.op != OP_CALL_CLOBBER || c.src0 != i) break;
              if (!c.dead && c.reg_class == REG_CLASS_VEC && c.imm == 0u) {
                v0_clobber_id = ci;
                break;
              }
            }
            const bool v0_used = (v0_clobber_id != kNoVal) && is_call_result_truly_used(
                fn, out_arena, v0_clobber_id, kNoVal, lookup, callee_reads, callee_reads_count,
                false, false);
            const bool x0_used = is_call_result_truly_used(
                fn, out_arena, i, kNoVal, lookup, callee_reads, callee_reads_count,
                true, false, true);
            ret_used = x0_used || v0_used;
            if (!ret_used) {
              word.type_name = "uint64_t";
              word.bits = 64u;
              word.alignment = word.bytes = 8u;
              word.is_signed = hex::abi::TriBool::FALSE_VAL;
              uint32_t total_argc = 0u;
              for (uint8_t a = 0u; a < r->proven_gp_argc; ++a) contract_args[total_argc++] = word;
              for (uint8_t v = 0u; v < r->proven_vec_argc; ++v) {
                hex::abi::TypeDesc vt{};
                if (r->proven_vec_arg_bits[v] == 32u) {
                  vt.type_name = "float";
                  vt.bits = 32u;
                  vt.alignment = vt.bytes = 4u;
                } else if (r->proven_vec_arg_bits[v] == 64u) {
                  vt.type_name = "double";
                  vt.bits = 64u;
                  vt.alignment = vt.bytes = 8u;
                } else {
                  vt.type_name = "hex_vec128_t";
                  vt.bits = 128u;
                  vt.alignment = vt.bytes = 16u;
                  vt.is_vector = hex::abi::TriBool::TRUE_VAL;
                }
                contract_args[total_argc++] = vt;
              }
              proto = {};
              proto.has_args = true;
              proto.has_return = true;
              proto.args = total_argc ? contract_args : nullptr;
              proto.arg_count = total_argc;
              proto.fixed_param_count = -1;
              proto.ret.type_name = "void";
              proto.ret.bits = 0u;
              proto.ret.alignment = proto.ret.bytes = 0u;
              s.proven_sret_x8 = true;
              if (r->proven_sparse_gp_contract) s.proven_sparse_gp_mask = r->proven_gp_mask;
            }
          }
        } else if (!is_self_call && ins.op == OP_CALL &&
                   r->proven_fixed_stack_contract && r->proven_stack_hi > 0u &&
                   r->proven_stack_hi <= 256u && (r->proven_stack_hi % 8u) == 0u &&
                   r->proven_vec_argc == 0u &&
                   !(r->proven_gp_returns_x0 && r->proven_vec_ret != 0u)) {
          const uint32_t stack_slots = r->proven_stack_hi / 8u;
          const uint32_t total_argc = 8u + stack_slots;
          const SsaCallRegSnapshot* fsnap =
              scratch.call_snap_by_inst ? scratch.call_snap_by_inst[i] : find_snapshot(fn, i);
          bool all_bound = (fsnap != nullptr && total_argc <= hex::abi::kMaxClassifierArgs);
          for (uint8_t a = 0u; all_bound && a < 8u; ++a) {
            const uint32_t av = fsnap->gp[a];
            if (av == kNoVal || av >= fn.num_insts || fn.insts[av].dead != 0u ||
                fn.insts[av].op == OP_CALL_CLOBBER) {
              all_bound = false;
            }
          }
          for (uint32_t sl = 0u; all_bound && sl < stack_slots; ++sl) {
            const uint32_t sv = resolve_stack_arg_value(fn, i, fsnap->sp, sl * 8u, 8u, scratch);
            if (sv == kNoVal) all_bound = false;
          }
          bool fixed_passthrough_x0 = false;
          if (all_bound && !r->proven_gp_returns_x0 && r->proven_gp_passthrough_x0) {
            bool any_x0_use = false;
            bool any_v0_use = false;
            for (uint32_t ci = 0u; ci < fn.num_insts && !any_v0_use; ++ci) {
              const IrInst& cins = fn.insts[ci];
              if (cins.dead || cins.op != OP_CALL || cins.imm != s.target) continue;
              if (r->proven_vec_ret != 0u) {
                uint32_t v0_cid = kNoVal;
                for (uint32_t ci2 = ci + 1u; ci2 < fn.num_insts; ++ci2) {
                  const IrInst& c = fn.insts[ci2];
                  if (c.block != cins.block || c.op != OP_CALL_CLOBBER) break;
                  if (c.reg_class == REG_CLASS_VEC && c.imm == 0u) {
                    v0_cid = ci2;
                    break;
                  }
                }
                if (v0_cid != kNoVal && is_call_result_truly_used(
                        fn, out_arena, v0_cid, v0_cid, lookup, callee_reads, callee_reads_count,
                        /*ignore_x0_term_ret=*/false, /*allow_void_caller_term_ret=*/false)) {
                  any_v0_use = true;
                  break;
                }
              }
              if (!any_x0_use && is_call_result_truly_used(
                      fn, out_arena, ci, kNoVal, lookup, callee_reads, callee_reads_count,
                      /*ignore_x0_term_ret=*/false, /*allow_void_caller_term_ret=*/false)) {
                any_x0_use = true;
                if (r->proven_vec_ret == 0u) break;
              }
            }
            if (any_x0_use && !any_v0_use) fixed_passthrough_x0 = true;
          }
          bool fixed_ret_used = false;
          if (all_bound && !r->proven_noreturn && !r->proven_gp_returns_x0 && !fixed_passthrough_x0) {
            const bool allow_void_ret = r->proven_vec_ret == 0u;
            fixed_ret_used = is_call_result_truly_used(
                fn, out_arena, i, kNoVal, lookup, callee_reads, callee_reads_count,
                r->proven_vec_ret != 0u, allow_void_ret, r->proven_vec_ret != 0u);
          }
          if (all_bound &&
              (r->proven_noreturn || r->proven_gp_returns_x0 || fixed_passthrough_x0 || !fixed_ret_used)) {
            word.type_name = "uint64_t";
            word.bits = 64u;
            word.alignment = word.bytes = 8u;
            word.is_signed = hex::abi::TriBool::FALSE_VAL;
            for (uint32_t a = 0u; a < total_argc; ++a) contract_args[a] = word;
            proto = {};
            proto.has_args = true;
            proto.has_return = true;
            proto.args = contract_args;
            proto.arg_count = total_argc;
            proto.fixed_param_count = -1;
            if (r->proven_gp_returns_x0 || fixed_passthrough_x0) {
              proto.ret = word;
            } else if (r->proven_vec_ret == 32u) {
              proto.ret.type_name = "float";
              proto.ret.bits = 32u;
              proto.ret.alignment = proto.ret.bytes = 4u;
            } else if (r->proven_vec_ret == 64u) {
              proto.ret.type_name = "double";
              proto.ret.bits = 64u;
              proto.ret.alignment = proto.ret.bytes = 8u;
            } else {
              proto.ret.type_name = "void";
              proto.ret.bits = 0u;
              proto.ret.alignment = proto.ret.bytes = 0u;
            }
            s.proven_gp_contract = true;
          }
        }
      }
    }
    const bool have = (resolved || s.word_accessor || s.proven_gp_contract || s.proven_sret_x8) && proto.has_args;
    if (!have) {
      // Guard (PR #10016 review thread 4838360598, regression
      // test_ir_decompile_native test_return_only_fp_prototype): `double
      // g()` declared without its parameters already tells SSA that D0 is the
      // 64-bit result. Dropping it here let C lowering infer the call's type
      // from an S0 read and call g as `float (*)()`. Bind the declared scalar
      // FP result; the arguments stay unprototyped.
      // #10016 review 4924150592, test_x8_tail_result_only: B target
      // still needs the declared X8 binding, but defines no local D0.
      // REG-CALLEE-READS (test_callee_reads_resolve_unknown_arguments):
      // `mov x2,x0; bl T` leaves X1 undefined after an earlier call. When the
      // code of T proves that it never reads X1, X8, V0-V7 or its caller's
      // stack, there is nothing unknown to report. Without that proof every
      // gap stays reported. A tail branch also hands over the caller's stack.
      if (ins.op == OP_CALL || (ins.op == OP_TAILCALL && ins.subop != 1u)) {
        if (const Arm64CalleeReads* r = find_callee_reads(callee_reads, callee_reads_count, ins.imm)) {
          s.callee_unread_gp = static_cast<uint8_t>(~r->reads & 0xFFu);
          s.callee_unread_x8 = r->never_reads_gp(8u);
          s.callee_unread_vec = r->never_reads_vec_args();
          s.callee_unread_stack = !r->stack;
        }
      }
      if (resolved && proto.has_return && !proto.caller_inferred) {
        hex::decomp::ir::IrCallSiteMaterialization rm{};
        hex::decomp::ir::materialize_call_abi(variant, s.target, proto, rm);
        // A declared indirect return does not supply the absent input
        // prototype. Report the missing binding without claiming a
        // materialized sret argument on this unprototyped site, unless
        // machine-code analysis proves the direct callee never reads X8.
        if (rm.uses_x8_sret && !s.callee_unread_x8) s.indirect_result_unknown = true;
        // #9993 B8 (test_pr9993_lane_c1_ir_native): a declared GP
        // result binds X0/X1 even without argument types. Keep the site
        // partial and run #10016's unknown-stack checks below. A tail
        // branch defines no local result (test_x8_tail_result_only).
        using ReturnKind = hex::decomp::ir::CallReturnKind;
        if (ins.op != OP_TAILCALL && !rm.ret.partial && !rm.uses_x8_sret &&
            ((rm.ret.kind == ReturnKind::GPR1 && rm.ret.reg_count == 1u) ||
             (rm.ret.kind == ReturnKind::GPR2 && rm.ret.reg_count == 2u))) {
          s.has_proto = true;
          s.gp_return_only = true;
          s.ret_declared = true;
          s.abi = rm;
          s.abi.call_inst_id = i;
          s.abi.partial = true;
          bind_return_pieces(s.partial);
        }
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
      s.partial = true;
      // GP and FP/SIMD banks overflow independently. Aggregates can spill
      // before a bank is full: a two-register GP aggregate with only x7
      // left, or a four-member HFA/HVA with only v5..v7 left.
      // Guessed arguments are emitted as a GP prefix and then an FP prefix.
      const SsaCallRegSnapshot* snap = scratch.call_snap_by_inst ? scratch.call_snap_by_inst[i] : find_snapshot(fn, i);
      if (snap && !(resolved && proto.has_return && !proto.caller_inferred))
        s.indirect_result_unknown = !s.callee_unread_x8 && reads_indirect_result(fn, scratch, *snap, i);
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
      // #10016 (corpus 2146/2317/3577, test_aapcs64_x8_icall_distinct_target_and_sret):
      // On AAPCS64, BLR with a local X8 indirect result uses the register bridge
      // which passes target (x16) and X8 (x8) in separate context slots.
      const auto valid_aapcs64_icall_target = [&](uint32_t src0) {
        if (src0 >= fn.num_insts) return false;
        const auto& t = fn.insts[src0];
        if (t.dead || t.reg_class != REG_CLASS_GP) return false;
        const bool ok_op = (t.op == OP_MEM_LOAD && t.mem_bytes == 8u) ||
                           (t.op == OP_PARAM && t.imm <= 7u);
        return ok_op && !operand_reads_call_clobber(fn, src0) && !inst_operands_read_call_clobber(fn, t);
      };
      const bool allow_ret_only_sret_bridge =
          plan_guard_copy && resolved && proto.has_return && !proto.has_args &&
          !proto.caller_inferred && s.indirect_result_unknown &&
          ins.op == OP_CALL && snap &&
          scratch.sp_table.has_offset(snap->gp[8]) &&
          scratch.sp_table.has_offset(snap->sp) &&
          scratch.sp_table.offset_of(snap->gp[8]) >= scratch.sp_table.offset_of(snap->sp) &&
          scratch.sp_table.offset_of(snap->gp[8]) < 0;
      // PR #10016, test_stack_bridge_more_than_8_mixed_args (corpus 1833: 8 GP
      // + 2 VEC = 10 args -> bridge_gp_prefix == 8 with V0/V1 overrides).
      // Materialized unprototyped call_args hold up to 8 GP + 8 VEC entries;
      // prefix < 8u guards snap->gp[prefix] below so prefix == 8 never reads X8.
      if (valid_args &&
          (ins.op == OP_CALL ||
           (ins.op == OP_ICALL && (!s.indirect_result_unknown ||
                                   (variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
                                    valid_aapcs64_icall_target(ins.src0))))) &&
          (!(resolved && proto.has_return && !proto.caller_inferred) || allow_ret_only_sret_bridge) &&
          ins.call_arg_cnt <= 8u + kCallSnapVecRegs) {
        bool eligible = true, shared = false;
        const auto& sp = scratch.sp_table;
        const uint32_t fallback[] = {ins.src0, ins.src1, ins.src2};
        const uint32_t start = ins.op == OP_ICALL ? 1u : 0u;
        const uint32_t count = ins.call_arg_cnt ? ins.call_arg_cnt : 3u - start;
        uint32_t prefix = 0u;
        for (; prefix < count; ++prefix) {
          const uint32_t id = ins.call_arg_cnt ? fn.call_args[ins.call_arg_off + prefix] : fallback[start + prefix];
          if (!ins.call_arg_cnt && id == kNoVal) break;
          const bool gp_match = prefix < 8u && id == snap->gp[prefix];
          // #10016, test_zero_after_call_join (2555),
          // test_immediate_s0_after_call_and_join (2449),
          // test_loaded_q0_after_call_join (2255, 3332, 4132, 4169).
          // When Q0 is completely overwritten after a call or a conditional
          // call join on AAPCS64, Q1 must still prove every reaching leaf is a
          // full call output so CallBankPeers verifies every forwarded lane
          // against that path's producer. Keep Darwin restricted to direct
          // single-producer clobbers.
          const auto q1_is_call_clobber_peer = [&](const IrInst& peer) {
            return (peer.op == OP_CALL_CLOBBER && peer.subop == CLOBBER_FULL &&
                    peer.reg_class == REG_CLASS_VEC && peer.imm == 1u) ||
                   (variant == hex::abi::Arm64AbiVariant::AAPCS64 && ins.op == OP_CALL &&
                    peer.op == OP_PHI &&
                    all_reaching_leaves(fn, snap->vec[1], scratch.ms, [](const IrInst& x) {
                      return x.op == OP_CALL_CLOBBER && x.reg_class == REG_CLASS_VEC &&
                             x.subop == CLOBBER_FULL && x.imm == 1u;
                    }));
          };
          // #10016, test_x8_zero_q0_after_call. FMOV S0,WZR
          // clears Q0, including its upper bits. #10016, corpus 4069,
          // test_scalar_q0_after_call: this also holds for an ordinary
          // direct call with captured GP lanes and no local result.
          if (((s.indirect_result_unknown && shared && prefix == 1u) ||
               ((!s.indirect_result_unknown || variant == hex::abi::Arm64AbiVariant::AAPCS64) &&
                ins.op == OP_CALL && snap->vec[1] < id)) &&
              prefix + 1u == ins.call_arg_cnt &&
              id < fn.num_insts && id == snap->vec[0] && !gp_match) {
            const auto& v = fn.insts[id];
            const auto word = (v.pc - fn.base_addr) / 4u;
            const auto* d = fn.dec && word < fn.word_count ? &fn.dec[word] : nullptr;
            const bool fmov_zero =
                d && d->pc == v.pc && d->kind == DEC_FP_MOV && d->subop == FP_MOV_FROM_GP &&
                d->rd == 0u && d->rn == 31u && (d->width == 32u || d->width == 64u) &&
                v.op == OP_FP_MOV && v.subop == FP_MOV_IMM && v.width == d->width && v.imm == 0u;
            const bool movi_d_zero =
                d && d->pc == v.pc && d->kind == DEC_SIMD_MOVI && d->rd == 0u &&
                d->aux2 == 0u && d->imm_u == 0u && d->vec_arrangement == ARR_1D &&
                v.op == OP_FP_MOV && v.subop == FP_MOV_IMM && v.width == 64u && v.imm == 0u;
            const bool movi_q_zero =
                d && d->pc == v.pc && d->kind == DEC_SIMD_MOVI && d->rd == 0u &&
                d->aux2 == 0u && d->imm_u == 0u && d->width == 128u &&
                (ins.call_arg_flags & IR_CALL_ARG_UNPROTOTYPED_WIDE) != 0u &&
                v.op == OP_NEON_INTRINSIC && v.subop == IR_NEON_MOVI && v.width == 128u && v.imm == 0u;
            if ((fmov_zero || movi_d_zero || movi_q_zero) &&
                !v.dead && v.reg_class == REG_CLASS_VEC &&
                v.block == ins.block && snap->vec[1] < fn.num_insts &&
                q1_is_call_clobber_peer(fn.insts[snap->vec[1]])) {
              s.q0_input = SsaCallSite::Q0Input::Zero;
              break;
            }
          }
          // #10016, test_loaded_q0_after_call (3954, 4344).
          // A final load after the producer replaces all of Q0.
          // Require Q1 as the unchanged peer for both
          // the omitted GP arguments and the remaining vector lanes.
          if (ins.op == OP_CALL && prefix + 1u == ins.call_arg_cnt &&
              id < i && id == snap->vec[0] && !gp_match &&
              snap->vec[1] < id) {
            const auto& v = fn.insts[id];
            const auto& peer = fn.insts[snap->vec[1]];
            // #10016, test_scalar_q0_after_call (2451, 2592, 3627).
            // LDR D0 clears the upper half. Require a decoded scalar
            // load into D0, never a partial lane write or a GP load.
            const auto word = (v.pc - fn.base_addr) / 4u;
            const auto* d = fn.dec && word < fn.word_count ? &fn.dec[word] : nullptr;
            const bool wide = ins.call_arg_flags & IR_CALL_ARG_UNPROTOTYPED_WIDE;
            // #10016, test_immediate_s0_after_call (4181),
            // test_immediate_s0_after_call_and_join (2449). FMOV
            // S0,#imm after BL (or a BL join) overwrites Q0 and clears bits
            // 32..127 on any direct AAPCS64 call. Require the decoded literal
            // and matching SSA value. Keep Darwin rejected because unknown
            // Darwin variadic arguments can occupy a different stack slot.
            if (!wide && variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
                d && d->pc == v.pc &&
                d->kind == DEC_FP_MOV && d->subop == FP_MOV_IMM && d->rd == 0u &&
                (d->width == 32u || d->width == 64u) &&
                d->imm_u == v.imm && (d->width == 64u || v.imm <= UINT32_MAX) &&
                !v.dead && v.op == OP_FP_MOV && v.subop == FP_MOV_IMM && v.width == d->width &&
                v.reg_class == REG_CLASS_VEC && v.block == ins.block &&
                q1_is_call_clobber_peer(peer)) {
              s.q0_input = SsaCallSite::Q0Input::Immediate;
              break;
            }
            const bool load_d0 =
                v.mem_bytes == 8u && v.width == 64u && d && d->pc == v.pc &&
                d->kind == DEC_MEM_LOAD && (d->flags & DEC_FLAG_FP_SIMD) &&
                d->rd == 0u && d->aux == 8u && d->width == 64u;
            const bool load_s0 =
                variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
                v.mem_bytes == 4u && v.width == 32u && d && d->pc == v.pc &&
                d->kind == DEC_MEM_LOAD && (d->flags & DEC_FLAG_FP_SIMD) &&
                d->rd == 0u && d->aux == 4u && d->width == 32u;
            const bool full = wide ? v.mem_bytes == 16u && v.width == 128u : (load_d0 || load_s0);
            const bool skip_wide_q0_for_bridge =
                wide && plan_guard_copy && variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
                !s.indirect_result_unknown && !shared;
            if (!skip_wide_q0_for_bridge && !v.dead && v.op == OP_MEM_LOAD && full &&
                v.reg_class == REG_CLASS_VEC && v.block == ins.block &&
                (q1_is_call_clobber_peer(peer) ||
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
          // #10016, test_terminal_frame_prepared_vectors (corpus 1725, 1723, 1532):
          // On a single-call terminal frame with a shared stack pointer in the GP
          // prefix, allow 1..4 prepared 128-bit Q0..Q{k-1} vector loads while
          // Q{k}..Q7 remain untouched entry vectors.
          if (n == 1u && ins.op == OP_CALL && ins.call_arg_cnt > 0u && shared &&
              !s.indirect_result_unknown && id < fn.num_insts &&
              !gp_match && id == snap->vec[0]) {
            const uint32_t rem = count - prefix;
            if (rem >= 1u && rem <= 4u && entry_vectors_from(*snap, rem)) {
              bool all_q128 = true;
              for (uint32_t v = 0u; v < rem; ++v) {
                const uint32_t vid = fn.call_args[ins.call_arg_off + prefix + v];
                if (vid >= i || vid != snap->vec[v]) { all_q128 = false; break; }
                const auto& vi = fn.insts[vid];
                if (vi.dead || vi.block != ins.block || vi.op != OP_MEM_LOAD ||
                    vi.reg_class != REG_CLASS_VEC || vi.mem_bytes != 16u || vi.width != 128u) {
                  all_q128 = false;
                  break;
                }
              }
              if (all_q128) {
                s.frame_vec_prefix = static_cast<uint8_t>(rem);
                break;
              }
            }
          }
          if (id >= fn.num_insts || !gp_match) {
            // #10016: On AAPCS64 direct calls, trailing vector args V0..V{rem-1}
            // in call_args (or inline fallback src0..src2) are handled via explicit
            // bridge vector lane overrides.
            if (variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
                (ins.op == OP_CALL || ins.op == OP_ICALL) &&
                id < fn.num_insts &&
                (id == snap->vec[0] || (plan_guard_copy && fn.insts[id].reg_class == REG_CLASS_VEC))) {
              // PR #10016 (Round 5 Agent D, test_aapcs64_combined_stack_and_local_x8_with_inline_vecs):
              // When ins.call_arg_cnt == 0, inline fallback {src0, src1, src2} may have
              // trailing kNoVal slots (e.g. corpus 1542: src0=v7, src1=v15, src2=kNoVal).
              // Trim only trailing kNoVal slots so middle holes still fail closed.
              uint32_t eff_count = count;
              if (!ins.call_arg_cnt) {
                while (eff_count > prefix && fallback[start + eff_count - 1u] == kNoVal) --eff_count;
              }
              const uint32_t rem = eff_count - prefix;
              if (rem >= 1u && rem <= 8u) {
                bool all_full_vec = true;
                bool has_overwrite = false;
                uint32_t next_lane = 0u;
                for (uint32_t v = 0u; v < rem; ++v) {
                  const uint32_t vid = ins.call_arg_cnt
                      ? fn.call_args[ins.call_arg_off + prefix + v]
                      : fallback[start + prefix + v];
                  uint32_t lane = 8u;
                  if (!plan_guard_copy) {
                    if (vid == snap->vec[v]) lane = v;
                  } else {
                    for (uint32_t r = next_lane; r < 8u; ++r) {
                      if (vid == snap->vec[r]) { lane = r; break; }
                    }
                  }
                  if (lane >= 8u) { all_full_vec = false; break; }
                  next_lane = lane + 1u;
                  if (is_full_vec_overwrite(fn, vid, i, !s.indirect_result_unknown, plan_guard_copy, lane)) {
                    has_overwrite = true;
                  } else if (!(plan_guard_copy && vid < fn.num_insts &&
                               fn.insts[vid].op == OP_PARAM &&
                               fn.insts[vid].reg_class == REG_CLASS_VEC &&
                               fn.insts[vid].imm == lane)) {
                    all_full_vec = false;
                    break;
                  }
                }
                if (all_full_vec && has_overwrite) break;
              }
            }
            eligible = false;
            break;
          }
          // #10016, test_unprototyped_indirect_result. A write to
          // X0+16 with X0=SP+8 can update X8+24 at X8=SP. Preserve
          // both addresses in the same frame via the register bridge,
          // including interior aliases. Never bind a caller-frame
          // pointer or dynamic SP expression as a local offset.
          if (sp.has_offset(id) && sp.has_offset(snap->sp) &&
              sp.offset_of(id) >= sp.offset_of(snap->sp) && sp.offset_of(id) < 0) {
            shared = true;
          } else if (sp.is_derived(id) || sp.has_offset(id)) {
            if (variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
                is_safe_inframe_sp_expr(fn, sp, snap->sp, id)) {
              shared = true;
            } else {
              eligible = false;
              break;
            }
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
          s.vector_bank_inout = (shared || ins.op == OP_ICALL) && s.indirect_result_unknown;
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
          s.callee_unread_stack ||
          (!plan_guard_copy && ins.op == OP_ICALL && (ins.subop == BLR_CHKSTK_DARWIN || ins.subop == BLR_TLV_BOOTSTRAP || ins.subop == BLR_SWIFT_VWT)) ||
          (self_reads_no_caller_stack_args && ins.op == OP_CALL && ins.imm == fn.base_addr);
      uint32_t frame_bytes = 0u;
      bool mirror_guard = false;
      bool used_d1 = false;
      s.unprototyped_stack_args_unknown =
          !proven_zero_stack_self_call &&
          ((has_stack_store && check_all_stores) || darwin_cold_has_sp_store) &&
          unknown_stack_args_may_read_store(fn, i, snap, check_all_stores, variant, fp_bank_pressure,
                                            scratch, frame_bytes, mirror_guard, plan_guard_copy, s.indirect_result_unknown,
                                            !has_any_sp_x8, &used_d1);
      if (used_d1 && k > 0u) d1_site[k - 1u] = 1u;
      if (snap) bind_stack(s, *snap, frame_bytes, mirror_guard);
      continue;
    }

    s.has_proto = true;
    s.library_proto = proto.library_proto;
    s.proto_inferred = proto.caller_inferred;
    s.callee_inferred = proto.callee_inferred && !s.word_accessor && !s.proven_gp_contract &&
                        !s.proven_sret_x8 && !s.proven_leaf;
    s.leaf_gp_defined = proto.leaf_gp_defined;
    s.ret_declared = proto.has_return;
    hex::decomp::ir::materialize_call_abi(variant, s.target, proto, s.abi);
    if (s.proven_sret_x8) {
      s.abi.ret.kind = hex::decomp::ir::CallReturnKind::SRET_X8;
      s.abi.uses_x8_sret = true;
      s.abi.gp_arg_mask |= (1u << 8);
    }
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

    // Return-only declarations already took the partial path above.
    s.arg_count = s.abi.arg_count;
    const bool printf_slots = !plan_guard_copy && ins.op == OP_CALL &&
        variant == hex::abi::Arm64AbiVariant::DARWIN_ARM64 && verified_darwin_printf_slots(proto, s);
    for (uint32_t a = 0u; a < s.arg_count; ++a) {
      const hex::decomp::ir::IrCallArgBinding& b = s.abi.args[a];
      using Kind = hex::decomp::ir::CallArgBindingKind;
      const bool reg_kind = (b.kind == Kind::REG || b.kind == Kind::REG_PAIR || b.kind == Kind::REG_MULTI ||
                             b.kind == Kind::INDIRECT_REG || b.kind == Kind::SWIFT_DEDICATED);
      if (b.kind == Kind::STACK || b.kind == Kind::INDIRECT_STACK) {
        const uint32_t expected_bytes = (b.kind == Kind::INDIRECT_STACK)
                                            ? 8u
                                            : (b.bytes > 0u ? b.bytes : ((b.bits + 7u) / 8u));
        const uint32_t scalar_bytes = (b.kind == Kind::STACK && !b.is_aggregate &&
                                       !b.is_hfa && !b.is_hva && !b.is_fp)
                                          ? ((b.bits + 7u) / 8u)
                                          : 0u;
        const bool allow_narrow_scalar =
            (scalar_bytes == 1u || scalar_bytes == 2u || scalar_bytes == 4u);
        uint32_t sv =
            snap ? resolve_stack_arg_value(fn, i, snap->sp, b.stack_offset, expected_bytes, scratch,
                                           allow_narrow_scalar, scalar_bytes)
                 : kNoVal;
        // STP X8,X1,[SP] stores all eight bytes. The Darwin little-endian
        // %d consumes the low word. Require the full slot to reach this
        // call unchanged and a GP source. The C backend narrows it to int.
        if (printf_slots && snap && a >= 1u && expected_bytes == 4u && sv == kNoVal) {
          const uint32_t wide = resolve_stack_arg_value(fn, i, snap->sp, b.stack_offset, 8u, scratch);
          if (wide < fn.num_insts && fn.insts[wide].reg_class == REG_CLASS_GP && (fn.insts[wide].width == 64u || fn.insts[wide].width == 32u))
            sv = wide;
        }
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
      const bool sparse_gp_gap =
          s.proven_sparse_gp_mask != 0u && b.reg_count == 1u &&
          b.regs[0].bank == hex::abi::RegBank::GP && b.regs[0].index < 8u &&
          ((s.proven_sparse_gp_mask >> b.regs[0].index) & 1u) == 0u;
      if (sparse_gp_gap) {
        s.arg_piece_value_ids[a][0] = kNoVal;
        s.arg_value_ids[a] = kNoVal;
        s.abi.args[a].ir_value_id = kNoVal;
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
        s.variadic_extent_unknown = !printf_slots && (!explicit_tail || adjacent_store);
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

    bind_return_pieces(partial);
    s.partial = partial;
  }

  // #10016, test_reused_stack_arguments / test_stack_bridge_and_direct_call /
  // test_display_mode_skips_recompile_stack_bridge_recheck.
  // SP+0 can reach another target after BL clobbers the register banks.
  // Recheck incoming memory, not target equality. Keep disjoint paths
  // and proven register-only recursion out of the bridge.
  // Guard with plan_guard_copy (Recompile only): in Display mode
  // (plan_guard_copy == false), no stack bridge is emitted (ir_c_backend checks
  // !display_abi_gaps). Failing input: AAPCS64 function with [sp,#0] before BL1
  // followed by BL2 after BL1 clobbers x1..x7/v0..v7; expected: BL1 keeps its
  // unresolved stack-arg note while BL2 omits it. Without plan_guard_copy,
  // check_all_stores=true here leaked spurious unprototyped_stack_args_unknown
  // markers onto BL2 after capture_predecessors cleared outgoing_frame_bytes.
  auto recheck_stack_bridge_sites = [&]() {
    for (uint32_t j = 0; j < k; ++j) {
      auto& site = sites[j];
      const auto& ins = fn.insts[site.call_inst_id];
      if (site.has_proto || site.unprototyped_stack_args_unknown || site.outgoing_frame_bytes ||
          (ins.op != OP_CALL && ins.op != OP_ICALL) ||
          (!plan_guard_copy && ins.op == OP_ICALL && (ins.subop == BLR_CHKSTK_DARWIN || ins.subop == BLR_TLV_BOOTSTRAP || ins.subop == BLR_SWIFT_VWT)) ||
          site.callee_unread_stack ||
          (self_reads_no_caller_stack_args && ins.op == OP_CALL && ins.imm == fn.base_addr)) continue;
      const auto id = site.call_inst_id;
      const auto* snap = scratch.call_snap_by_inst ? scratch.call_snap_by_inst[id] : find_snapshot(fn, id);
      uint32_t frame_bytes = 0u;
      bool mirror_guard = false;
      bool used_d1 = false;
      site.unprototyped_stack_args_unknown = unknown_stack_args_may_read_store(
          fn, id, snap, true, variant, false, scratch, frame_bytes, mirror_guard, plan_guard_copy, site.indirect_result_unknown,
          !has_any_sp_x8, &used_d1);
      if (used_d1) d1_site[j] = 1u;
      if (snap) bind_stack(site, *snap, frame_bytes, mirror_guard);
    }
  };
  if (plan_guard_copy && has_stack_bridge && k > 1u && variant == hex::abi::Arm64AbiVariant::AAPCS64) {
    recheck_stack_bridge_sites();
  }

  // #10016, test_frame_step_execution (759, 1704, 1555, 1427, 1708, 1428).
  // When sites[0] binds as an entry frame transfer in a single-block function,
  // bind each subsequent direct BL at the same SP (or final restored tailcall)
  // as a frame step so the entry shim preserves SP and X0..X8/Q0..Q7 across all calls.
  const bool three_block_skip = fn.num_blocks == 3u && fn.terms != nullptr &&
      fn.terms[0].op == TERM_COND_ZERO &&
      ((fn.terms[0].succ_true == 2 && fn.terms[0].succ_false == 1) ||
       (fn.terms[0].succ_true == 1 && fn.terms[0].succ_false == 2)) &&
      fn.terms[1].op == TERM_BR && fn.terms[1].succ_true == 2 &&
      fn.terms[2].op == TERM_RET;
  if (plan_guard_copy && (fn.num_blocks == 1u || three_block_skip) && k > 1u &&
      sites[0].frame_gp_mask != 0u && !sites[0].frame_tail && sites[0].outgoing_frame_bytes != 0u) {
    const int64_t expected_sp = -static_cast<int64_t>(sites[0].outgoing_frame_bytes);
    auto follow_cp = [&](uint32_t v) {
      for (uint32_t st = 0u; st < 32u && v < fn.num_insts && fn.insts[v].op == OP_COPY; ++st)
        v = fn.insts[v].src0;
      return v;
    };
    auto is_entry_callee_saved = [&](uint32_t v, uint32_t r) {
      const uint32_t u = follow_cp(v);
      if (u >= fn.num_insts) return false;
      const auto& inst = fn.insts[u];
      if (inst.op == OP_CALLEE_SAVED && inst.slot == kSlotX0 + r) return true;
      if (inst.op == OP_PARAM && inst.reg_class == REG_CLASS_GP && inst.imm == r) return true;
      return false;
    };
    // PR #10016 (Round 8 Agent B, corpus 2828, test_frame_step_callee_saved_carry):
    // Identify callee-saved GP registers X19..X28 provably saved in the prologue
    // to unoverwritten stack_frame slots; the frame-step shim can carry cross-step
    // GP values in those registers and restore their originals from stack_frame.
    uint16_t prologue_saved_mask = 0u;
    int64_t prologue_save_off[10]{};
    for (uint32_t i = 0u; i < sites[0].call_inst_id; ++i) {
      const auto& v = fn.insts[i];
      if (v.dead || v.block != 0u || v.op != OP_MEM_STORE || v.mem_bytes != 8u ||
          !(v.call_arg_flags & (IR_MEM_PROLOGUE_CALLEE_SAVE | IR_MEM_PRE_ESCAPE_SAVE)) ||
          !scratch.sp_table.has_offset(v.src0)) continue;
      const uint32_t sv = follow_cp(v.src1);
      if (sv >= fn.num_insts || fn.insts[sv].op != OP_CALLEE_SAVED) continue;
      const uint32_t sl = fn.insts[sv].slot;
      if (sl < kSlotX0 + 19u || sl > kSlotX0 + 28u) continue;
      const int64_t off = scratch.sp_table.offset_of(v.src0);
      if (off < expected_sp || off > -24 || (off % 8) != 0) continue;
      const uint32_t idx = sl - (kSlotX0 + 19u);
      prologue_saved_mask |= static_cast<uint16_t>(1u << idx);
      prologue_save_off[idx] = off;
    }
    if (prologue_saved_mask) {
      for (uint32_t i = 0u; i < fn.num_insts; ++i) {
        const auto& v = fn.insts[i];
        if (v.dead || v.op != OP_MEM_STORE || (v.call_arg_flags & (IR_MEM_PROLOGUE_CALLEE_SAVE | IR_MEM_PRE_ESCAPE_SAVE))) continue;
        if (scratch.sp_table.has_offset(v.src0)) {
          const int64_t off = scratch.sp_table.offset_of(v.src0);
          const int64_t sz = v.mem_bytes ? static_cast<int64_t>(v.mem_bytes) : 8;
          for (uint32_t idx = 0u; idx < 10u; ++idx) {
            if (!(prologue_saved_mask & (1u << idx))) continue;
            if (off < prologue_save_off[idx] + 8 && off + sz > prologue_save_off[idx]) {
              prologue_saved_mask &= static_cast<uint16_t>(~(1u << idx));
            }
          }
        }
      }
    }
    auto callee_saved_ok = [&](uint32_t v, uint32_t r) {
      return is_entry_callee_saved(v, r) ||
             ((prologue_saved_mask & (1u << (r - 19u))) != 0u);
    };
    // #10016 (R16 Role D): entry_frame_steps cannot carry OP_CALLEE_SAVED(x19..x28)
    // values across step 0 (ir_c_backend::record_carry rejects OP_CALLEE_SAVED).
    // Leave sites unbound so resumable_frame_general can handle saved-reg inputs.
    bool uses_callee_saved_post_s0 = false;
    auto is_saved_gp_x19_28 = [&](uint32_t v) -> bool {
      const uint32_t u = follow_cp(v);
      return u < fn.num_insts && fn.insts[u].op == OP_CALLEE_SAVED &&
             fn.insts[u].slot >= kSlotX0 + 19u && fn.insts[u].slot <= kSlotX0 + 28u;
    };
    for (uint32_t i = sites[0].call_inst_id + 1u; !uses_callee_saved_post_s0 && i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (v.dead) continue;
      if (v.op == OP_MEM_STORE && (v.call_arg_flags & (IR_MEM_PROLOGUE_CALLEE_SAVE | IR_MEM_PRE_ESCAPE_SAVE))) continue;
      if (is_saved_gp_x19_28(v.src0) || is_saved_gp_x19_28(v.src1) || is_saved_gp_x19_28(v.src2)) {
        uses_callee_saved_post_s0 = true;
        break;
      }
      if (v.op == OP_PHI && fn.phi_args && v.phi_off <= fn.num_phi_args &&
          v.phi_cnt <= fn.num_phi_args - v.phi_off) {
        for (uint32_t p = 0u; p < v.phi_cnt; ++p)
          if (is_saved_gp_x19_28(fn.phi_args[v.phi_off + p].val)) { uses_callee_saved_post_s0 = true; break; }
      }
      if (!uses_callee_saved_post_s0 && fn.call_args && v.call_arg_cnt && v.call_arg_off <= fn.num_call_args &&
          v.call_arg_cnt <= fn.num_call_args - v.call_arg_off) {
        for (uint32_t a = 0u; a < v.call_arg_cnt; ++a)
          if (is_saved_gp_x19_28(fn.call_args[v.call_arg_off + a])) { uses_callee_saved_post_s0 = true; break; }
      }
    }
    if (!uses_callee_saved_post_s0 && fn.terms) {
      for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
        if (fn.terms[b].op == TERM_RET && is_saved_gp_x19_28(fn.terms[b].val)) {
          uses_callee_saved_post_s0 = true;
          break;
        }
      }
    }
    bool all_steps_ok = !uses_callee_saved_post_s0;
    uint32_t split_step = 0u;
    uint32_t join_step = k;
    if (three_block_skip) {
      uint32_t prev_blk = 0u;
      for (uint32_t j = 0u; j < k; ++j) {
        const uint32_t b = fn.insts[sites[j].call_inst_id].block;
        if (b < prev_blk || b >= 3u) { all_steps_ok = false; break; }
        if (b == 1u && split_step == 0u) split_step = j;
        if (b == 2u && join_step == k) join_step = j;
        prev_blk = b;
      }
      if (split_step == 0u || split_step >= join_step) all_steps_ok = false;
    }
    if (all_steps_ok) {
      if (const auto* s0_snap = scratch.call_snap_by_inst ? scratch.call_snap_by_inst[sites[0].call_inst_id]
                                                          : find_snapshot(fn, sites[0].call_inst_id)) {
        for (uint32_t r = 19u; r <= 28u; ++r) {
          if (!callee_saved_ok(s0_snap->gp[r], r)) { all_steps_ok = false; break; }
        }
      } else {
        all_steps_ok = false;
      }
    }
    auto is_prev_clobber = [&](uint32_t u, uint32_t j) -> bool {
      if (u >= fn.num_insts) return false;
      const uint32_t prev_id = sites[j - 1u].call_inst_id;
      if (fn.insts[u].op == OP_CALL_CLOBBER && fn.insts[u].src0 == prev_id) return true;
      if (three_block_skip && j == join_step && fn.insts[u].op == OP_PHI &&
          fn.insts[u].block == 2u && fn.insts[u].phi_cnt == 2u && fn.phi_args) {
        const uint32_t c0 = sites[split_step - 1u].call_inst_id;
        const uint32_t c1 = sites[join_step - 1u].call_inst_id;
        bool saw0 = false, saw1 = false;
        for (uint32_t p = 0u; p < 2u; ++p) {
          const uint32_t pv = follow_cp(fn.phi_args[fn.insts[u].phi_off + p].val);
          if (pv < fn.num_insts && fn.insts[pv].op == OP_CALL_CLOBBER) {
            if (fn.insts[pv].src0 == c0) saw0 = true;
            else if (fn.insts[pv].src0 == c1) saw1 = true;
          }
        }
        return saw0 && saw1;
      }
      return false;
    };
    for (uint32_t j = 1u; all_steps_ok && j < k; ++j) {
      auto& site = sites[j];
      const uint32_t id = site.call_inst_id;
      const auto& ins = fn.insts[id];
      const auto* snap = scratch.call_snap_by_inst ? scratch.call_snap_by_inst[id] : find_snapshot(fn, id);
      auto step_restores_before_tail = [&]() {
        if (fn.num_blocks != 1u || !fn.terms || !fn.dec || fn.word_count < 3u ||
            ins.op != OP_TAILCALL || ins.subop || ins.dead ||
            ins.imm == fn.base_addr || expected_sp > -32 || expected_sp < -4096 ||
            fn.terms[0].op != TERM_TAILCALL || fn.terms[0].val != id ||
            !snap || !scratch.sp_table.has_offset(snap->sp) || scratch.sp_table.offset_of(snap->sp) != 0)
          return false;
        const auto* d = fn.dec + fn.word_count - 3u;
        return d[0].kind == DEC_LDP && !d[0].subop && !d[0].flags && d[0].width == 64u &&
               d[0].rn == 31u && d[0].rd == 29u && d[0].rm == 30u && d[0].imm_s == -expected_sp - 16 &&
               d[1].kind == DEC_SP_ADD_IMM && d[1].imm_s == -expected_sp &&
               d[2].kind == DEC_B_TAIL && d[2].pc == ins.pc && d[2].target_addr == ins.imm &&
               d[1].pc == d[0].pc + 4u && d[2].pc == d[1].pc + 4u;
      };
      const bool is_last_tail = (j + 1u == k) && step_restores_before_tail();
      const bool is_call = ins.op == OP_CALL && snap &&
          scratch.sp_table.has_offset(snap->sp) && scratch.sp_table.offset_of(snap->sp) == expected_sp;
      if ((!is_call && !is_last_tail) || !snap || site.has_proto ||
          (ins.call_arg_flags & IR_CALL_ARG_MISSING_WIDE) ||
          (ins.op == OP_CALL && ins.imm == fn.base_addr)) {
        all_steps_ok = false;
        break;
      }
      for (uint32_t r = 19u; r <= 28u; ++r) {
        if (!callee_saved_ok(snap->gp[r], r)) { all_steps_ok = false; break; }
      }
      if (!all_steps_ok) break;
      uint8_t vec_mask = 0u;
      for (uint32_t r = 0u; r < 8u; ++r) {
        const uint32_t uv = follow_cp(snap->vec[r]);
        if (is_prev_clobber(uv, j)) {
          site.frame_step_vec_vals[r] = kNoVal;
        } else if (uv < fn.num_insts && !fn.insts[uv].dead && fn.insts[uv].reg_class == REG_CLASS_VEC &&
                   (fn.insts[uv].width == 32u || fn.insts[uv].width == 64u || fn.insts[uv].width == 128u)) {
          vec_mask |= static_cast<uint8_t>(1u << r);
          site.frame_step_vec_vals[r] = snap->vec[r];
        } else {
          all_steps_ok = false;
          break;
        }
      }
      if (!all_steps_ok) break;
      uint8_t gp_mask = 0u;
      for (uint32_t r = 0u; r < 8u; ++r) {
        const uint32_t u = follow_cp(snap->gp[r]);
        if (is_prev_clobber(u, j)) {
          site.frame_step_gp_vals[r] = kNoVal;
        } else if (u < fn.num_insts && !fn.insts[u].dead && fn.insts[u].reg_class == REG_CLASS_GP) {
          gp_mask |= static_cast<uint8_t>(1u << r);
          site.frame_step_gp_vals[r] = snap->gp[r];
        } else {
          all_steps_ok = false;
          break;
        }
      }
      if (!all_steps_ok) break;
      const uint32_t u8 = follow_cp(snap->gp[8]);
      if (is_prev_clobber(u8, j)) {
        site.frame_step_x8_val = kNoVal;
      } else if (u8 < fn.num_insts && !fn.insts[u8].dead && fn.insts[u8].reg_class == REG_CLASS_GP) {
        site.frame_step_x8_val = snap->gp[8];
      } else {
        all_steps_ok = false;
        break;
      }
      site.frame_step_gp_mask = gp_mask;
      site.frame_step_vec_mask = vec_mask;
    }
    if (all_steps_ok) {
      for (uint32_t j = 1u; j < k; ++j) {
        sites[j].frame_step = true;
        sites[j].indirect_result_unknown = false;
        if (fn.insts[sites[j].call_inst_id].op == OP_CALL) {
          sites[j].outgoing_frame_bytes = sites[0].outgoing_frame_bytes;
          sites[j].capture_call_outputs = true;
        }
      }
    }
  }

  // #10016 / 4924499392, test_x8_repeated_target_vectors. After a
  // conditional BL, V0 may be either the entry D0 (3.5) or the first
  // callee's updated D0 (7.0). Share the signature, not the entry value.
  uint32_t result_count = 0u;
  bool stacked_consumer = false;
  for (uint32_t j = 0u; j < k; ++j) {
    sites[j].pass_entry_vectors = (sites[j].indirect_result_unknown || sites[j].capture_call_outputs) &&
                                  (sites[j].forwards_entry_vectors || sites[j].frame_tail ||
                                   (sites[j].frame_gp_mask != 0u && sites[j].frame_vec_prefix > 0u));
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
        const auto lo = site_index(source);
        if (lo == k) return false;
        if (call.op == OP_ICALL) {
          // #10016, test_x8_capture_loaded_target. LDR X8,[X0]
          // followed by BLR X8 supplies the same full-width SSA value
          // for the branch and X8. Reuse that load for both operands.
          // Keep the separate stack-consumer proof for stack-transferring
          // BLR sites (consumer or predecessor).
          if (!sites[lo].outgoing_frame_bytes) {
            const auto* before = snapshot(source);
            if (!before || call.src0 >= fn.num_insts) return false;
            const auto& target = fn.insts[call.src0];
            if (target.dead || target.reg_class != REG_CLASS_GP) return false;
            if (variant == hex::abi::Arm64AbiVariant::AAPCS64) {
              // #10016 (corpus 2146/2317/3577/3435/3895/3904/3957,
              // test_aapcs64_x8_icall_distinct_target_and_sret,
              // test_aapcs64_x8_icall_pred_distinct_target):
              // On AAPCS64, the bridge passes target (x16) and X8 (x8) independently
              // for both X8-consumer and ordinary predecessor BLR sites. Require an
              // 8-byte loaded target or a GP parameter X0..X7 (rejecting unbound
              // scratch registers like BLR X9 in test_immediate_s0_after_call and
              // 4-byte loads), and reject targets reading unmaterialized call clobbers.
              const bool valid_target =
                  (target.op == OP_MEM_LOAD && target.mem_bytes == 8u) ||
                  (target.op == OP_PARAM && target.imm <= 7u);
              const bool entry_x8_mismatch =
                  !sites[lo].indirect_result_unknown && before->gp[8] != call.src0 &&
                  before->gp[8] < fn.num_insts &&
                  fn.insts[before->gp[8]].op == OP_PARAM &&
                  fn.insts[before->gp[8]].reg_class == REG_CLASS_GP &&
                  fn.insts[before->gp[8]].imm == 8u;
              if (!valid_target || entry_x8_mismatch ||
                  operand_reads_call_clobber(fn, call.src0) ||
                  inst_operands_read_call_clobber(fn, target)) return false;
            } else {
              if (before->gp[8] != call.src0 || target.op != OP_MEM_LOAD ||
                  target.mem_bytes != 8u) return false;
            }
          }
        } else if (call.op != OP_CALL) return false;
        if (walk.stamp[source] == stamp) return true;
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
        // #10016 (corpus 4070/3891/3987, test_aapcs64_x8_phi_inframe_and_clobber_source):
        // On AAPCS64, a predecessor call's X8 may be a PHI/SELECT combining an
        // in-frame SP offset [sp_off, 0) on one branch with a captured predecessor
        // call's post-call X8 clobber on another branch. Enqueue every X8 clobber
        // producer so the backend can materialize hex_gp[8] on that edge, while
        // rejecting caller-frame offsets (>= 0) or non-X8/uncapturable clobbers.
        auto check_pred_x8 = [&](auto& self, uint32_t val, uint32_t depth) -> bool {
          if (val >= fn.num_insts || depth >= 4u) return false;
          const auto& v = fn.insts[val];
          if (v.op == OP_CALL_CLOBBER) {
            return v.subop == CLOBBER_FULL && v.reg_class == REG_CLASS_GP &&
                   v.imm == 8u && v.width == 64u && enqueue(v.src0);
          }
          if (!scratch.sp_table.is_derived(val) && !scratch.sp_table.has_offset(val)) {
            return !operand_reads_call_clobber(fn, val);
          }
          if (scratch.sp_table.has_offset(val)) {
            return scratch.sp_table.has_offset(snap->sp) &&
                   scratch.sp_table.offset_of(val) >= scratch.sp_table.offset_of(snap->sp) &&
                   scratch.sp_table.offset_of(val) < 0;
          }
          if (v.op == OP_COPY) return self(self, v.src0, depth + 1u);
          if (v.op == OP_SELECT) {
            return self(self, v.src1, depth + 1u) && self(self, v.src2, depth + 1u);
          }
          if (v.op == OP_PHI) {
            if (!fn.phi_args || v.phi_off > fn.num_phi_args || v.phi_cnt == 0u ||
                v.phi_cnt > fn.num_phi_args - v.phi_off) return false;
            for (uint32_t m = 0u; m < v.phi_cnt; ++m) {
              if (!self(self, fn.phi_args[v.phi_off + m].val, depth + 1u)) return false;
            }
            return true;
          }
          return false;
        };
        const bool pred_local_x8 = !site.indirect_result_unknown &&
            variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
            (fn.insts[id].op == OP_CALL || fn.insts[id].op == OP_ICALL) &&
            check_pred_x8(check_pred_x8, snap->gp[8], 0u);
        if (site.indirect_result_unknown ? site.indirect_result_offset >= 0 :
            (scratch.sp_table.is_derived(snap->gp[8]) && !pred_local_x8)) return false;
        if (site.capture_call_outputs || (site.forwards_entry_vectors && site.forward_entry_gp_tail)) {
          has_input = true;
          continue;
        }
        // PR #10016 (Round 4 Agent B): On AAPCS64 direct/indirect calls (including
        // stack-bridged calls with outgoing_frame_bytes != 0, e.g. corpus 3518/1186
        // vector overrides and 3388 omitted-lane GP overrides;
        // test_stack_bridge_vector_and_gp_overrides), identify explicit full-Q vector
        // overwrites and explicit omitted-lane GP overrides so capture_predecessors
        // only traces actually forwarded lanes. Stack-bridged calls reject SP-derived
        // omitted GP lanes so no caller-frame pointer leaks into the copied frame.
        uint8_t vec_ov_mask = 0u;
        uint8_t gp_ov_mask = 0u;
        if (variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
            (fn.insts[id].op == OP_CALL || (fn.insts[id].op == OP_ICALL && !site.indirect_result_unknown))) {
          const bool reject_sp_derived = site.outgoing_frame_bytes != 0u;
          if (site.q0_input == SsaCallSite::Q0Input::Forward) {
            for (uint32_t r = 0u; r < 8u; ++r) {
              if (is_full_vec_overwrite(fn, snap->vec[r], id, !site.indirect_result_unknown, plan_guard_copy, r,
                                        0u, reject_sp_derived ? &scratch.sp_table : nullptr)) {
                vec_ov_mask |= static_cast<uint8_t>(1u << r);
              } else if (!plan_guard_copy) {
                break;
              }
            }
          }
          for (uint32_t r = site.bridge_gp_prefix; r < 8u; ++r) {
            if (is_explicit_gp_override(fn, scratch.sp_table, *snap, snap->gp[r], r, id, reject_sp_derived,
                                        plan_guard_copy && reject_sp_derived)) {
              gp_ov_mask |= static_cast<uint8_t>(1u << r);
            }
          }
          if (vec_ov_mask || gp_ov_mask) {
            walk.stack_child[i] |= (static_cast<uint32_t>(vec_ov_mask) << 16u) |
                                   (static_cast<uint32_t>(gp_ov_mask) << 24u);
            has_input = true;
          }
        }
        uint32_t peer_v = 8u;
        if (plan_guard_copy && site.outgoing_frame_bytes != 0u && !site.indirect_result_unknown &&
            variant == hex::abi::Arm64AbiVariant::AAPCS64) {
          for (uint32_t r = 0u; r < 8u; ++r) {
            if (r == 0u && site.q0_input != SsaCallSite::Q0Input::Forward) continue;
            if (vec_ov_mask & (1u << r)) continue;
            if (all_reaching_leaves(fn, snap->vec[r], scratch.ms, [r](const IrInst& v) {
                  return (v.op == OP_PARAM && v.reg_class == REG_CLASS_VEC && v.imm == r) ||
                         (v.op == OP_CALL_CLOBBER && v.subop == CLOBBER_FULL &&
                          v.reg_class == REG_CLASS_VEC && v.imm == r);
                })) {
              peer_v = r;
              break;
            }
          }
        }
        if (peer_v >= 8u) {
          for (uint32_t r = 0u; r < 8u; ++r) {
            if (r == 0u && site.q0_input != SsaCallSite::Q0Input::Forward) continue;
            if (vec_ov_mask & (1u << r)) continue;
            peer_v = r;
            break;
          }
        }
        auto trace = [&](uint32_t value, uint32_t r, bool gp) {
          if (value >= fn.num_insts) return false;
          CallBankPeers peers{scratch.ms_kill.worklist, true};
          // #10016, test_x8_zero_q0_after_call. When Q0 (or Q0..Qk) is
          // replaced, the first forwarded vector lane must agree with every forwarded lane.
          if (peer_v < 8u) peers.ids[value] = snap->vec[peer_v];
          bool has_param = false;
          bool has_clobber = false;
          const bool walked = all_reaching_leaves(fn, value, scratch.ms, [&](const IrInst& v) {
            // #10016, test_stack_entry_join (1913). CBZ can skip
            // the first BL. Seed untouched GP lanes from entry on
            // that edge. The peer check also requires Q0 (or Q1)
            // to reach this edge from entry, never from a later BL.
            if (v.op == OP_PARAM && v.reg_class == (gp ? REG_CLASS_GP : REG_CLASS_VEC) &&
                v.imm == r) {
              has_input = true;
              has_param = true;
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
            if (v.op == OP_CALL_CLOBBER && v.subop == CLOBBER_FULL &&
                v.reg_class == (gp ? REG_CLASS_GP : REG_CLASS_VEC) && (v.imm == r || copied) &&
                enqueue(v.src0)) {
              has_clobber = true;
              return true;
            }
            return false;
          }, nullptr, peer_v < 8u ? &peers : nullptr);
          if (!walked) return false;
          // #10016: MOV Xr, Xsaved restores entry Xr after an earlier call
          // clobbered the GP/vector bank (corpus 3388, 3678). When every
          // reaching leaf of an omitted GP lane is OP_PARAM(r), restore
          // gp_bank[r] from the entry parameter before this call.
          if (gp && has_param && !has_clobber) {
            if (peer_v < 8u && !peers.agree) walk.stack_child[i] |= 1u << (r + 8u);
            return true;
          }
          // PR #10016 (Round 5 Agent B, corpus 3683, 3684, 3268;
          // test_stack_bridge_vec_override_cfg_merge_and_loop): In Recompile mode
          // (plan_guard_copy) on a capturing call (!site.indirect_result_unknown),
          // in_q0_q3/in_q4_q7 are updated in place by every captured call and
          // overridden right before this call via bridge_overrides. When peers.agree
          // proves all non-overridden vector and GP lanes share the exact same producer
          // on every path (entry vs loop back-edge / diamond), mixed entry+clobber is
          // sound. Keep Display mode (plan_guard_copy==false) unchanged (3268=30, 3684=55).
          if (vec_ov_mask && !gp && has_param && has_clobber &&
              (!plan_guard_copy || !site.outgoing_frame_bytes || site.indirect_result_unknown))
            return false;
          if (peer_v >= 8u && has_clobber) return false;
          return peers.agree;
        };
        auto trace_mixed_vec_phi = [&](uint32_t val, uint32_t r) -> bool {
          if (!plan_guard_copy || !site.outgoing_frame_bytes || site.indirect_result_unknown ||
              variant != hex::abi::Arm64AbiVariant::AAPCS64 || peer_v >= 8u || r == peer_v)
            return false;
          if (val >= fn.num_insts || fn.insts[val].op != OP_PHI || fn.insts[val].dead) return false;
          if (fn.insts[val].block != fn.insts[id].block &&
              (!fn.cfg.dom_tin || !fn.cfg.dom_tout || !fn.dominates(fn.insts[val].block, fn.insts[id].block)))
            return false;
          if (!scratch.ms.stamp || !scratch.ms.worklist || scratch.ms.cap < fn.num_insts) return false;
          const uint32_t st = scratch.ms.next_stamp();
          uint32_t np = 0u;
          scratch.ms.stamp[val] = st;
          scratch.ms.worklist[np++] = val;
          uint32_t* peer_ids = scratch.ms_kill.worklist;
          peer_ids[val] = snap->vec[peer_v];
          bool has_clobber = false;
          bool has_override = false;
          auto pair_peer = [&](uint32_t cur_id, uint32_t p_id) -> bool {
            const auto op = fn.insts[cur_id].op;
            if (scratch.ms.stamp[cur_id] == st && peer_ids[cur_id] != p_id &&
                (op == OP_PHI || op == OP_COPY || op == OP_PARAM || op == OP_CALL_CLOBBER))
              return false;
            peer_ids[cur_id] = p_id;
            return true;
          };
          while (np != 0u) {
            const uint32_t cur = scratch.ms.worklist[--np];
            if (cur >= fn.num_insts) return false;
            const IrInst& ins = fn.insts[cur];
            const uint32_t other = peer_ids[cur];
            const IrInst* peer = (other < fn.num_insts) ? &fn.insts[other] : nullptr;
            if (ins.op == OP_COPY) {
              if (ins.src0 >= fn.num_insts || !pair_peer(ins.src0, other)) return false;
              if (scratch.ms.stamp[ins.src0] != st) {
                scratch.ms.stamp[ins.src0] = st;
                scratch.ms.worklist[np++] = ins.src0;
              }
              continue;
            }
            if (ins.op == OP_PHI) {
              if (!fn.phi_args || !ins.phi_cnt || ins.phi_off > fn.num_phi_args ||
                  ins.phi_cnt > fn.num_phi_args - ins.phi_off) return false;
              const bool aligned_peer = peer && peer->op == OP_PHI && peer->block == ins.block &&
                  peer->phi_cnt == ins.phi_cnt && peer->phi_off <= fn.num_phi_args - peer->phi_cnt;
              for (uint32_t m = 0u; m < ins.phi_cnt; ++m) {
                const uint32_t pv = fn.phi_args[ins.phi_off + m].val;
                if (pv >= fn.num_insts) return false;
                const uint32_t pp = (aligned_peer &&
                    fn.phi_args[peer->phi_off + m].pred_blk == fn.phi_args[ins.phi_off + m].pred_blk)
                    ? fn.phi_args[peer->phi_off + m].val : other;
                if (!pair_peer(pv, pp)) return false;
                if (scratch.ms.stamp[pv] != st) {
                  scratch.ms.stamp[pv] = st;
                  scratch.ms.worklist[np++] = pv;
                }
              }
              continue;
            }
            if (ins.op == OP_PARAM && ins.reg_class == REG_CLASS_VEC && ins.imm == r) {
              if (!peer || peer->op != OP_PARAM || peer->reg_class != REG_CLASS_VEC ||
                  peer->imm != peer_v) return false;
              continue;
            }
            if (ins.op == OP_CALL_CLOBBER && ins.subop == CLOBBER_FULL &&
                ins.reg_class == REG_CLASS_VEC && ins.imm == r && ins.width == 128u) {
              if (ins.src0 == id || !peer || peer->op != OP_CALL_CLOBBER ||
                  peer->src0 != ins.src0 || !enqueue(ins.src0)) return false;
              has_clobber = true;
              continue;
            }
            if (is_full_vec_overwrite(fn, cur, id, true, true, r, 1u, &scratch.sp_table)) {
              has_override = true;
              continue;
            }
            return false;
          }
          if (!has_clobber || !has_override) return false;
          vec_ov_mask |= static_cast<uint8_t>(1u << r);
          walk.stack_child[i] |= (static_cast<uint32_t>(1u << r) << 16u);
          has_input = true;
          return true;
        };
        for (uint32_t r = 0u; r < 8u; ++r) {
          const bool skip_v = (r == 0u && site.q0_input != SsaCallSite::Q0Input::Forward) ||
                              ((vec_ov_mask & (1u << r)) != 0u);
          const bool skip_g = (r < site.bridge_gp_prefix) || ((gp_ov_mask & (1u << r)) != 0u);
          if ((!skip_v && !trace(snap->vec[r], r, false) && !trace_mixed_vec_phi(snap->vec[r], r)) ||
              (!skip_g && !trace(snap->gp[r], r, true))) return false;
        }
      }
      if (!has_input) return false;
      for (uint32_t i = 0u; i < count; ++i) {
        auto& producer = sites[walk.stack_node[i]];
        const auto* before = snapshot(producer.call_inst_id);
        for (uint32_t r = 0u; r < 8u; ++r) producer.arg_value_ids[r] = before->gp[r];
        producer.bridge_gp_inputs |= static_cast<uint8_t>(walk.stack_child[i] & 0xffu);
        producer.restore_entry_gp |= static_cast<uint8_t>((walk.stack_child[i] >> 8u) & 0xffu);
        const uint8_t vec_ov = static_cast<uint8_t>((walk.stack_child[i] >> 16u) & 0xffu);
        const uint8_t gp_ov = static_cast<uint8_t>((walk.stack_child[i] >> 24u) & 0xffu);
        // All consumers see the same pre-call snapshot. Keep the union
        // of proven overrides if more than one path visits this producer.
        producer.bridge_vec_mask |= vec_ov;
        producer.bridge_gp_override_mask |= gp_ov;
        if (gp_ov) {
          auto revive_gp_phi = [&](auto& self, uint32_t vid, uint32_t depth) -> void {
            if (vid >= fn.num_insts || depth >= 8u) return;
            auto& ins = fn.insts[vid];
            if (ins.dead && (ins.op == OP_PHI || ins.op == OP_COPY || ins.op == OP_CONST || ins.op == OP_PARAM)) {
              ins.dead = 0u;
              if (ins.use_count < 0xffffu) ++ins.use_count;
            }
            if (ins.op == OP_COPY && ins.src0 != kNoVal) {
              self(self, ins.src0, depth + 1u);
            } else if (ins.op == OP_PHI && fn.phi_args &&
                       ins.phi_off <= fn.num_phi_args &&
                       ins.phi_cnt <= fn.num_phi_args - ins.phi_off) {
              for (uint32_t m = 0u; m < ins.phi_cnt; ++m)
                self(self, fn.phi_args[ins.phi_off + m].val, depth + 1u);
            }
          };
          for (uint32_t r = 0u; r < 8u; ++r) {
            if (gp_ov & (1u << r)) revive_gp_phi(revive_gp_phi, before->gp[r], 0u);
          }
        }
        // PR #10016 (Round 5 Agent D, test_aapcs64_combined_stack_and_local_x8_with_inline_vecs):
        // Combined stack-arg + local-X8 sites (outgoing_frame_bytes != 0 && indirect_result_unknown)
        // require capture_call_outputs=true so ir_c_backend lowers them to hex_call_stack_gp8.
        producer.capture_call_outputs = !producer.indirect_result_unknown || producer.outgoing_frame_bytes != 0u;
        if (producer.capture_call_outputs) {
          if (variant == hex::abi::Arm64AbiVariant::AAPCS64 &&
              scratch.sp_table.has_offset(before->gp[8]) &&
              scratch.sp_table.has_offset(before->sp) &&
              scratch.sp_table.offset_of(before->gp[8]) >= scratch.sp_table.offset_of(before->sp) &&
              scratch.sp_table.offset_of(before->gp[8]) < 0) {
            producer.indirect_result_offset = scratch.sp_table.offset_of(before->gp[8]);
          } else {
            bind_prepared_x8(fn, producer, *before);
          }
        }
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
        if (variant != hex::abi::Arm64AbiVariant::AAPCS64 &&
            bank.entry && bank.updated && bank.untracked) site.indirect_result_offset = 0;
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
      // #10016, test_immediate_s0_after_call_and_join (2449): a local X8 call
      // whose GP prefix does not alias SP still needs the predecessor bank
      // captured whenever Q0 is explicitly overwritten before the call.
      const bool aapcs_capture = variant == hex::abi::Arm64AbiVariant::AAPCS64;
      if ((aapcs_capture || !bank.entry) && bank.untracked &&
          (aapcs_capture || site.vector_bank_inout || flow[j].uses_x0 ||
           site.q0_input != SsaCallSite::Q0Input::Forward) &&
          !site.pass_entry_vectors && !site.unprototyped_stack_args_unknown)
        capture_predecessors(site);
    }
    // PR #10016, test_opaque_stack_chain. The second BL reads both
    // the first BL's modified SP+8 and its returned X1/Q0. Require a
    // complete bank on every incoming path, just as for X8 consumers.
    if (stacked_consumer) {
      bool promoted_bridge = false;
      for (uint32_t j = 0u; j < k; ++j) {
        auto& site = sites[j];
        if (site.outgoing_frame_bytes && !site.capture_call_outputs) {
          if (capture_predecessors(site)) {
            promoted_bridge = true;
          } else {
            site.unprototyped_stack_args_unknown = true;
            site.outgoing_frame_bytes = 0u;
          }
        }
      }
      // PR #10016 (Round 4 Agent B): If a root stack bridge was promoted via
      // capture_predecessors (e.g. Q0 overwritten on site[0] in corpus 1186),
      // Pass 2 had not run yet because has_stack_bridge was false. Re-run the
      // Pass-2 store check on remaining sites so downstream BLs reusing the frame
      // are either bridged or rejected cleanly.
      if (promoted_bridge && !has_stack_bridge && plan_guard_copy && k > 1u &&
          variant == hex::abi::Arm64AbiVariant::AAPCS64) {
        has_stack_bridge = true;
        recheck_stack_bridge_sites();
        for (uint32_t j = 0u; j < k; ++j) {
          auto& site = sites[j];
          if (site.outgoing_frame_bytes && !site.capture_call_outputs && !capture_predecessors(site)) {
            site.unprototyped_stack_args_unknown = true;
            site.outgoing_frame_bytes = 0u;
          }
        }
      }
    }
    // #10016 (corpus 2991/3030/4121, test_aapcs64_x8_mixed_entry_and_captured_bank):
    // If capture_predecessors failed on a mixed entry+updated component on AAPCS64,
    // fail closed by zeroing indirect_result_offset so no partial bank is emitted.
    if (variant == hex::abi::Arm64AbiVariant::AAPCS64) {
      for (uint32_t j = 0u; j < result_count; ++j) {
        const auto& bank = flow[root(j)];
        auto& site = *flow[j].site;
        if (bank.entry && bank.updated && bank.untracked && !site.pass_entry_vectors)
          site.indirect_result_offset = 0;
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
  // #10016 (R15 Wave 2A Role X, X-C: 4139): Reject any bound sret_value_id that
  // transitively reads an unmaterialized OP_CALL_CLOBBER (or cycles through a
  // loop PHI). Clobbers from captured X8 producers (hex_gp[8]) remain valid.
  auto sret_reads_unmaterialized_clobber = [&](auto& self, uint32_t id, uint32_t depth,
                                               uint32_t* visited) -> bool {
    if (id >= fn.num_insts) return false;
    for (uint32_t vi = 0u; vi < depth; ++vi) {
      if (visited[vi] == id) return false;
    }
    if (depth >= 16u) return true;
    visited[depth] = id;
    const auto& v = fn.insts[id];
    if (v.op == OP_CALL_CLOBBER) {
      if ((v.call_arg_flags & IR_CALL_CLOBBER_RET_VAL) != 0u) return false;
      if (v.subop == CLOBBER_FULL && v.reg_class == REG_CLASS_GP &&
          v.imm <= 8u && v.width == 64u) {
        const auto lo = site_index(v.src0);
        if (lo < k) {
          const auto& prod = sites[lo];
          const auto& pins = fn.insts[v.src0];
          const bool prod_reg_gp_bank =
              (pins.op == OP_CALL || pins.op == OP_ICALL) && !prod.outgoing_frame_bytes &&
              !prod.unprototyped_stack_args_unknown && !prod.forward_entry_gp_tail &&
              prod.bridge_gp_prefix < 8u;
          if (prod.capture_call_outputs ||
              (prod.pass_entry_vectors && prod.indirect_result_unknown &&
               prod.indirect_result_offset < 0 && prod.vector_bank_inout && prod_reg_gp_bank)) {
            return false;
          }
        }
      }
      return true;
    }
    if (v.op == OP_PHI) {
      if (!fn.phi_args || v.phi_off > fn.num_phi_args || v.phi_cnt > fn.num_phi_args - v.phi_off)
        return true;
      for (uint32_t m = 0u; m < v.phi_cnt; ++m) {
        if (self(self, fn.phi_args[v.phi_off + m].val, depth + 1u, visited)) return true;
      }
      return false;
    }
    if (v.op == OP_COPY || v.op == OP_ZEXT || v.op == OP_SEXT) {
      return self(self, v.src0, depth + 1u, visited);
    }
    return false;
  };
  for (uint32_t j = 0u; j < k; ++j) {
    auto& site = sites[j];
    if (!site.capture_call_outputs || !site.pass_entry_vectors || site.forwards_entry_x8 ||
        site.sret_value_id != kNoVal || site.indirect_result_offset < 0) continue;
    site.captured_x8 = CapturedX8::Unresolved;
    if (!scratch.call_snap_by_inst) continue;
    const auto* before = scratch.call_snap_by_inst[site.call_inst_id];
    uint32_t peer_v = 1u;
    if (variant == hex::abi::Arm64AbiVariant::AAPCS64 && site.bridge_vec_mask) {
      // #10016 (test_aapcs64_x8_fmov_vec_override): when V0..Vk are explicitly
      // overridden (e.g. FMOV S0/S1,#imm), check the first non-overridden
      // forwarded vector lane instead of hardcoded V1 to verify the X8 producer.
      peer_v = 8u;
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (r == 0u && site.q0_input != SsaCallSite::Q0Input::Forward) continue;
        if (site.bridge_vec_mask & (1u << r)) continue;
        peer_v = r;
        break;
      }
    }
    if (!before || before->gp[8] >= fn.num_insts || peer_v >= 8u || before->vec[peer_v] >= fn.num_insts) continue;
    const auto& x = fn.insts[before->gp[8]];
    const auto& q = fn.insts[before->vec[peer_v]];
    if (x.op != OP_CALL_CLOBBER || x.subop != CLOBBER_FULL || x.reg_class != REG_CLASS_GP ||
        x.imm > 8u || x.width != 64u || x.src0 >= fn.num_insts ||
        q.op != OP_CALL_CLOBBER || q.subop != CLOBBER_FULL || q.reg_class != REG_CLASS_VEC ||
        q.imm != peer_v || q.src0 != x.src0) continue;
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
    const bool loaded = (prev.capture_call_outputs ||
        (variant == hex::abi::Arm64AbiVariant::AAPCS64 && prev.indirect_result_unknown &&
         prev.indirect_result_offset < 0 && prev.vector_bank_inout)) &&
        call.op == OP_ICALL && call.src0 < fn.num_insts && !fn.insts[call.src0].dead &&
        (variant == hex::abi::Arm64AbiVariant::AAPCS64 ||
         (call.src0 == prev.sret_value_id &&
          fn.insts[call.src0].op == OP_MEM_LOAD && fn.insts[call.src0].mem_bytes == 8u));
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
  for (uint32_t j = 0u; j < k; ++j) {
    auto& site = sites[j];
    uint32_t visited[16]{};
    if (site.captured_x8 == CapturedX8::None && site.sret_value_id != kNoVal &&
        sret_reads_unmaterialized_clobber(sret_reads_unmaterialized_clobber, site.sret_value_id, 0u, visited)) {
      site.sret_value_id = kNoVal;
      site.captured_x8 = CapturedX8::Unresolved;
    }
  }

  // #10016, test_resumable_frame. A call with X0 = SP+8 can retain
  // this address across a later X8 result in the same frame (2368).
  // Prove a fixed frame and a register bank carried by the *actual*
  // calling edge. This plan never copies caller stack arguments.
  auto resumable_frame = [&]() -> uint32_t {
    if (!plan_guard_copy || variant != hex::abi::Arm64AbiVariant::AAPCS64 ||
        k < 2u || k > 32u || !sites[0].unprototyped_stack_args_unknown ||
        sites[0].outgoing_frame_bytes || !scratch.call_snap_by_inst || !fn.dec ||
        fn.word_count < 8u || fn.num_blocks < 2u) return 0u;
    const auto& sp = scratch.sp_table;
    const auto* first = scratch.call_snap_by_inst[sites[0].call_inst_id];
    if (!first || !sp.has_offset(first->sp) || !sp.has_offset(first->gp[0])) return 0u;
    const auto base = sp.offset_of(first->sp);
    if (base > -48 || base < -512 || base % 16 ||
        sp.offset_of(first->gp[0]) < base || sp.offset_of(first->gp[0]) >= -32) return 0u;
    // Save X19/X20 below FP/LR. Those are the only two preserved
    // words available to carry C locals between calls. Never move the
    // frame record across a possible preceding read or a conditional.
    auto pair = [&](uint32_t i, uint32_t a, uint32_t b, int64_t off) {
      const auto& d = fn.dec[i];
      return d.kind == DEC_STP && !d.subop && !d.flags && d.width == 64u &&
             d.rn == 31u && d.rd == a && d.rm == b && d.imm_s == off;
    };
    if (fn.dec[0].kind != DEC_SP_ADD_IMM || fn.dec[0].imm_s != base ||
        !pair(1u, 20u, 19u, -base - 32) || !pair(2u, 29u, 30u, -base - 16)) return 0u;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (v.dead || v.op != OP_MEM_STORE || !sp.is_derived(v.src0) ||
          (v.call_arg_flags & IR_MEM_PROLOGUE_CALLEE_SAVE)) continue;
      if (!sp.has_offset(v.src0) || !v.mem_bytes || sp.offset_of(v.src0) < base ||
          sp.offset_of(v.src0) > -32 - static_cast<int64_t>(v.mem_bytes)) return 0u;
    }
    // Only a complete epilogue can return through the common shim.
    for (uint32_t i = 0u; i < fn.word_count; ++i) {
      if (fn.dec[i].kind != DEC_RET) continue;
      if (i < 3u) return 0u;
      const auto& fp = fn.dec[i - 3u];
      const auto& gp = fn.dec[i - 2u];
      const auto& add = fn.dec[i - 1u];
      if (fp.kind != DEC_LDP || fp.subop || fp.flags || fp.width != 64u || fp.rn != 31u ||
          fp.rd != 29u || fp.rm != 30u || fp.imm_s != -base - 16 ||
          gp.kind != DEC_LDP || gp.subop || gp.flags || gp.width != 64u || gp.rn != 31u ||
          gp.rd != 20u || gp.rm != 19u || gp.imm_s != -base - 32 ||
          add.kind != DEC_SP_ADD_IMM || add.imm_s != -base) return 0u;
    }
    // #10016, test_resumable_frame. X8 can be a load on one path and
    // a post-BL value on the other. Track actual assignments, including
    // the zero upper half of W8. X20 can hold a receiver even on the
    // edge which skips BLR. A moved or eliminated producer is not proof.
    auto track = [&](uint32_t val, uint32_t reg) {
      return all_reaching_leaves(fn, val, scratch.ms, [&](const IrInst& t) {
        if (t.reg_class != REG_CLASS_GP) return false;
        if (reg == 8u && t.imm == 8u && (t.op == OP_PARAM ||
            (t.op == OP_CALL_CLOBBER && t.subop == CLOBBER_FULL))) return true;
        if (reg == 20u && t.op == OP_CALLEE_SAVED && t.slot == kSlotX0 + 20u) return true;
        const auto pc = t.pc - fn.base_addr;
        if (t.dead || pc % 4u || pc / 4u >= fn.word_count ||
            (t.width != 64u && !(reg == 8u && t.width == 32u))) return false;
        const auto& d = fn.dec[pc / 4u];
        if (d.rd != reg || d.width != t.width ||
            !((d.kind == DEC_MEM_LOAD && t.op == OP_MEM_LOAD) ||
              (d.kind == DEC_ADD_IMM && t.op == OP_ADD))) return false;
        const auto index = static_cast<uint32_t>(&t - fn.insts);
        for (uint32_t j = 0; j < write_count; ++j)
          if (saved_write_ids[j] == index) return true;
        if (write_count == 64u) return false;
        saved_write_ids[write_count] = index;
        saved_write_regs[write_count++] = t.width == 32u ? 32u : reg;
        return true;
      });
    };
    bool shared_result = false;
    for (uint32_t c = 0u; c < k; ++c) {
      const auto& site = sites[c];
      const auto id = site.call_inst_id;
      const auto& v = fn.insts[id];
      const auto* snap = scratch.call_snap_by_inst[id];
      if (!snap || site.has_proto || site.ret_only_bound || site.capture_call_outputs ||
          (v.op != OP_CALL && v.op != OP_ICALL) || (v.op == OP_CALL && v.imm == fn.base_addr) ||
          !sp.has_offset(snap->sp) || sp.offset_of(snap->sp) != base ||
          !sp.has_offset(snap->gp[29]) || sp.offset_of(snap->gp[29]) != -16 ||
          (v.call_arg_flags & IR_CALL_ARG_MISSING_WIDE) || site.bridge_gp_prefix > 8u ||
          site.q0_input != SsaCallSite::Q0Input::Forward) return 0u;
      if (snap->gp[19] >= fn.num_insts || fn.insts[snap->gp[19]].op != OP_PARAM ||
          fn.insts[snap->gp[19]].imm != 0u) return 0u;
      if (site.indirect_result_unknown) {
        if (!sp.has_offset(snap->gp[8]) || site.indirect_result_offset != sp.offset_of(snap->gp[8]) ||
            site.indirect_result_offset <= base || site.indirect_result_offset >= -32) return 0u;
        shared_result |= c > 0u && sp.has_offset(snap->gp[0]);
      } else if (sp.is_derived(snap->gp[8]) || sp.has_offset(snap->gp[8]) ||
                 !track(snap->gp[8], 8u)) return 0u;
      if (!track(snap->gp[20], 20u)) return 0u;
      if (v.op == OP_ICALL && (snap->gp[8] != v.src0 || snap->gp[20] != snap->gp[0])) return 0u;
      for (uint32_t r = 0u; r < 8u; ++r) {
        auto unchanged = [&](uint32_t val, uint8_t cls) {
          return all_reaching_leaves(fn, val, scratch.ms, [&](const IrInst& leaf) {
            return leaf.reg_class == cls && leaf.imm == r &&
                (leaf.op == OP_PARAM || (leaf.op == OP_CALL_CLOBBER && leaf.subop == CLOBBER_FULL));
          });
        };
        if (!unchanged(snap->vec[r], REG_CLASS_VEC)) return 0u;
        if (r >= site.bridge_gp_prefix) {
          if (!unchanged(snap->gp[r], REG_CLASS_GP)) return 0u;
        } else {
          const auto arg = snap->gp[r];
          if (arg >= fn.num_insts || fn.insts[arg].width != 64u) return 0u;
          if (v.call_arg_cnt) {
            if (v.call_arg_cnt != site.bridge_gp_prefix || !fn.call_args ||
                v.call_arg_off > fn.num_call_args || v.call_arg_cnt > fn.num_call_args - v.call_arg_off ||
                fn.call_args[v.call_arg_off + r] != arg) return 0u;
          } else {
            const uint32_t inline_args[] = {v.src0, v.src1, v.src2};
            const auto j = r + (v.op == OP_ICALL ? 1u : 0u);
            if (j >= 3u || inline_args[j] != arg) return 0u;
          }
        }
      }
    }
    return shared_result ? static_cast<uint32_t>(-base) : 0u;
  };
  out->resume_bytes = resumable_frame();
  // #10016 (Round 8 Agent D, test_resumable_stack_frame):
  // Generalized stack-only AAPCS64 resumable frame for multi-call/single-call
  // fixed-frame functions with stack-derived pointers or pre-escape stack stores.
  // Preserves R7 shared_result path untouched above; rejects any X8 indirect result,
  // caller-stack [entry_sp+0..) access, unverified epilogue, or untracked lane.
  auto resumable_stack_frame = [&](bool allow_b_extensions, bool defer_fp_to_general = false) -> uint32_t {
    const bool darwin = variant == hex::abi::Arm64AbiVariant::DARWIN_ARM64;
    if (out->resume_bytes || !plan_guard_copy || (!darwin && variant != hex::abi::Arm64AbiVariant::AAPCS64) ||
        k < 1u || k > 32u || !scratch.call_snap_by_inst || !fn.dec || fn.word_count < 5u)
      return 0u;
    // REG-DARWIN-LIVE-FRAME (test_darwin_live_frame, corpus 1586).
    // STR W8,[SP] and ADD X1,SP,#8 before a second BL can expose both a
    // variadic word and a pointer into the same frame. Preserve the unknown
    // extent and replay both calls on that frame with their register banks.
    // Only use the basic planner for returning Darwin C calls. No Swift
    // channels, X8 locals, tails, mixed returns or cold spill exclusions.
    if (darwin && (allow_b_extensions || k < 2u || has_any_tailcall || has_any_self_call ||
                   has_any_sp_x8 || fn.ret_abi_ambiguous || fn.ret_is_fp || fn.ret_v0_computed ||
                   fn.hfa_count || fn.ret_gp_x1 != kNoVal || !scratch.can_reach_return ||
                   fn.dec[0].kind != DEC_SP_ADD_IMM || fn.dec[fn.word_count - 1u].kind != DEC_RET))
      return 0u;
    // #10016, test_opaque_joined_result. A full-frame dispatch
    // already captures both banks on every BL. For an opaque join
    // validate every argument against its snapshot, including X8.
    // #10016, test_stack_receiver_copy (593). A single terminal call can
    // consume a local copy of the incoming X20 object. Prove the whole
    // copy sequence before allowing X20 as an input or passing SP in X20.
    const auto stack_receiver_copy = [&]() -> bool {
      if (!fn.ret_abi_ambiguous || fn.num_blocks != 1u || k != 1u ||
          fn.word_count < 12u || fn.dec[0].kind != DEC_SP_ADD_IMM ||
          fn.dec[0].imm_s < -512 || fn.dec[0].imm_s > -32) return false;
      const auto& save = fn.dec[1];
      if (save.rn != 31u || save.width != 64u || save.flags || save.subop ||
          !((save.kind == DEC_MEM_STORE && save.rd == 20u) ||
            (save.kind == DEC_STP && (save.rd == 20u || save.rm == 20u)))) return false;
      const auto& fp = fn.dec[3];
      if (fn.dec[2].kind != DEC_STP || fp.kind != DEC_FP_FROM_SP ||
          fp.imm_s != -fn.dec[0].imm_s - 16) return false;
      const uint32_t call = fn.word_count - 5u;
      const auto& arg = fn.dec[call - 1u];
      if (fn.dec[call].kind != DEC_BL || arg.kind != DEC_ADD_IMM ||
          arg.rd != 20u || arg.rn != 31u || arg.width != 64u || arg.imm_u ||
          arg.flags != DEC_FLAG_USES_SP || (call & 1u) == 0u) return false;
      // Only offset loads from X20 immediately stored to the same offset
      // in the private frame. No writeback, register indexing or shuffles.
      bool copied_base = false;
      for (uint32_t j = 4u; j < call - 1u; j += 2u) {
        const auto& ld = fn.dec[j];
        const auto& st = fn.dec[j + 1u];
        if (ld.rn != 20u || st.rn != 31u || ld.rd != st.rd ||
            ld.width != st.width || ld.flags != st.flags || ld.subop || st.subop ||
            ld.imm_s < 0 || ld.imm_s != st.imm_s || ld.addr_mode != st.addr_mode)
          return false;
        const bool vec = ld.flags == DEC_FLAG_FP_SIMD && ld.width == 128u && ld.rd < 8u;
        if (ld.kind == DEC_LDP) {
          if (!vec || st.kind != DEC_STP || ld.addr_mode != ADDR_SIGNED_OFFSET ||
              ld.rm != st.rm || ld.rm >= 8u || ld.rm == ld.rd) return false;
        } else if (ld.kind != DEC_MEM_LOAD || st.kind != DEC_MEM_STORE ||
                   (ld.addr_mode != ADDR_UNSIGNED_OFFSET && ld.addr_mode != ADDR_UNSCALED) ||
                   (!vec && (ld.flags || ld.width != 64u || ld.rd != 8u || (ld.imm_s & 7)))) return false;
        const int64_t size = ld.kind == DEC_LDP ? 32 : (vec ? 16 : 8);
        if (ld.imm_s > save.imm_s - size) return false;
        copied_base |= ld.imm_s == 0;
      }
      return copied_base;
    };
    const bool stack_receiver = stack_receiver_copy();
    const bool joined = fn.ret_abi_ambiguous && (fn.num_blocks > 1u || k > 1u || stack_receiver);
    bool any_stack_unknown = false;
    for (uint32_t c = 0u; c < k; ++c) {
      const auto& site = sites[c];
      if (site.has_proto || site.ret_only_bound) return 0u;
      if (darwin) {
        const auto& call = fn.insts[site.call_inst_id];
        if (call.op != OP_CALL || site.frame_step || call.block >= fn.num_blocks ||
            !scratch.can_reach_return[call.block]) return 0u;
      }
      const bool d1 = d1_site[c];
      if (!joined && (site.indirect_result_unknown ||
          (!allow_b_extensions && ((site.capture_call_outputs && !d1) || (site.outgoing_frame_bytes && !d1)))))
        return 0u;
      if (site.unprototyped_stack_args_unknown &&
          (!allow_b_extensions || ((!site.outgoing_frame_bytes || d1) && !site.frame_step)))
        any_stack_unknown = true;
    }
    if (!joined && !any_stack_unknown) return 0u;
    const auto& sp = scratch.sp_table;
    // #10016 (R11 A2): Allow a shrink-wrapped single-branch early-return guard
    // (cbz/cbnz on GP arg x0..x7 at dec[0]) before the fixed-frame prologue when
    // the taken target is an isolated unframed return sequence (pure x0/w0
    // immediate setup + RET, no SP/memory/callee-save effects, no fallthrough
    // or other branch into [eidx, early_ret_idx]).
    uint32_t prol_start = 0u;
    bool has_early_ret = false;
    uint32_t early_ret_idx = 0u;
    if ((fn.dec[0].kind == DEC_CBZ || fn.dec[0].kind == DEC_CBNZ) &&
        fn.dec[0].rd < 8u && fn.dec[0].target_idx > 1u &&
        fn.dec[0].target_idx < fn.word_count) {
      const uint32_t eidx = fn.dec[0].target_idx;
      const auto prev_k = fn.dec[eidx - 1u].kind;
      const bool no_fallthrough =
          prev_k == DEC_B || prev_k == DEC_B_TAIL || prev_k == DEC_RET ||
          prev_k == DEC_BR;
      if (no_fallthrough) {
        uint32_t eret = fn.word_count;
        for (uint32_t j = eidx; j < fn.word_count && j <= eidx + 4u; ++j) {
          const auto& ed = fn.dec[j];
          if (ed.kind == DEC_RET && ed.rn == 30u) {
            eret = j;
            break;
          }
          if (!((ed.kind == DEC_MOVZ || ed.kind == DEC_MOVN || ed.kind == DEC_MOVK) &&
                ed.rd == 0u)) break;
        }
        if (eret < fn.word_count) {
          bool isolated = true;
          for (uint32_t j = 1u; j < fn.word_count; ++j) {
            const auto& jd = fn.dec[j];
            if (jd.kind == DEC_B || jd.kind == DEC_B_COND || jd.kind == DEC_CBZ ||
                jd.kind == DEC_CBNZ || jd.kind == DEC_TBZ || jd.kind == DEC_TBNZ) {
              if (jd.target_idx >= eidx && jd.target_idx <= eret) {
                isolated = false;
                break;
              }
            }
          }
          if (isolated) {
            prol_start = 1u;
            has_early_ret = true;
            early_ret_idx = eret;
          }
        }
      }
    }
    const bool guarded_fcvt = joined && guarded_fcvt_result(fn);
    const bool record_only = guarded_fcvt || (joined && guarded_gp_tags(fn));
    if (guarded_fcvt) {
      prol_start = fn.word_count - 8u;
      has_early_ret = true;
      early_ret_idx = fn.word_count - 1u;
    }
    if (prol_start >= fn.word_count) return 0u;
    bool is_preindex = false;
    uint8_t pre_rd = 0u, pre_rm = 0u;
    bool pre_is_fp = false;
    int64_t base = 0;
    uint32_t saved_mask = 0u;
    uint16_t saved_off[10] = {};
    uint32_t saved_fp_mask = 0u;
    uint16_t saved_fp_off[8] = {};
    uint32_t prol_store_count = 0u;
    uint32_t prol_store_start = prol_start + 1u;
    if (record_only) {
      // The only frame storage is the verified pre/post-index FP/LR pair.
      is_preindex = true;
      base = -16;
      prol_store_start = prol_start;
      prol_store_count = 1u;
      pre_rd = 29u;
      pre_rm = 30u;
    } else if (fn.dec[prol_start].kind == DEC_SP_ADD_IMM &&
        fn.dec[prol_start].imm_s <= -32 && fn.dec[prol_start].imm_s >= -512 &&
        (fn.dec[prol_start].imm_s % 16) == 0) {
      base = fn.dec[prol_start].imm_s;
    } else if (fn.dec[prol_start].kind == DEC_STP && fn.dec[prol_start].subop == 1u &&
               fn.dec[prol_start].addr_mode == ADDR_PRE_INDEX &&
               fn.dec[prol_start].width == 64u && fn.dec[prol_start].rn == 31u &&
               fn.dec[prol_start].imm_s <= -32 && fn.dec[prol_start].imm_s >= -512 &&
               (fn.dec[prol_start].imm_s % 16) == 0) {
      const auto& d0 = fn.dec[prol_start];
      const bool gp_pair = !d0.flags && d0.rd >= 19u && d0.rd <= 28u &&
                           d0.rm >= 19u && d0.rm <= 28u && d0.rd != d0.rm;
      const bool fp_pair = d0.flags == DEC_FLAG_FP_SIMD && d0.rd >= 8u && d0.rd <= 15u &&
                           d0.rm >= 8u && d0.rm <= 15u && d0.rd != d0.rm;
      if (!gp_pair && !fp_pair) return 0u;
      is_preindex = true;
      pre_rd = d0.rd;
      pre_rm = d0.rm;
      pre_is_fp = fp_pair;
      base = d0.imm_s;
      prol_store_start = prol_start;
      const int64_t F0 = -base;
      if (gp_pair) {
        saved_mask |= (1u << d0.rd) | (1u << d0.rm);
        saved_off[d0.rd - 19u] = static_cast<uint16_t>(F0);
        saved_off[d0.rm - 19u] = static_cast<uint16_t>(F0 - 8);
      } else {
        saved_fp_mask |= (1u << (d0.rd - 8u)) | (1u << (d0.rm - 8u));
        saved_fp_off[d0.rd - 8u] = static_cast<uint16_t>(F0);
        saved_fp_off[d0.rm - 8u] = static_cast<uint16_t>(F0 - 8);
      }
      prol_store_count = 1u;
    } else {
      return 0u;
    }
    const int64_t F = -base;
    bool found_fp_lr = record_only;
    // #10016, test_resume_low_frame_record (1010). Clang may place
    // X29/X30 first, followed by ascending GP pairs. Require a contiguous
    // save area ending at the incoming SP, with a matching FP definition.
    int64_t fp_depth = 16;
    const auto& record = fn.dec[1];
    if (!prol_start && !is_preindex && record.kind == DEC_STP && !record.flags &&
        !record.subop && record.width == 64u && record.rn == 31u && record.rd == 29u &&
        record.rm == 30u && record.imm_s >= 16 && record.imm_s <= F - 32 &&
        record.imm_s % 16 == 0 && fn.dec[2].kind == DEC_FP_FROM_SP &&
        fn.dec[2].imm_s == record.imm_s) {
      fp_depth = F - record.imm_s;
      if (k != 2u || joined || fp_depth > 96 || !fn.terms || !fn.phi_args ||
          !fn.blk_end || !fn.num_blocks || fn.blk_end[0] < 2u + static_cast<uint32_t>(fp_depth / 16) ||
          !fn.pred_off || !fn.pred_src || !fn.cfg.dom_tin || !fn.cfg.dom_tout)
        return 0u;
      found_fp_lr = true;
      prol_store_count = 1u;
      for (int64_t off = record.imm_s + 16; off < F; off += 16) {
        if (2u + prol_store_count >= fn.word_count) return 0u;
        const auto& gp = fn.dec[2u + prol_store_count];
        if (gp.kind != DEC_STP || gp.flags || gp.subop || gp.rn != 31u || gp.width != 64u ||
            gp.imm_s != off || gp.rd < 19u || gp.rd > 28u || gp.rm < 19u || gp.rm > 28u ||
            gp.rd == gp.rm) return 0u;
        const uint32_t bits = (1u << gp.rd) | (1u << gp.rm);
        if (saved_mask & bits) return 0u;
        saved_mask |= bits;
        saved_off[gp.rd - 19u] = static_cast<uint16_t>(F - off);
        saved_off[gp.rm - 19u] = static_cast<uint16_t>(F - off - 8);
        ++prol_store_count;
      }
    }
    const bool low_record = fp_depth != 16;
    for (uint32_t i = prol_start + 1u; !found_fp_lr && i < fn.word_count && i < prol_start + 12u; ++i) {
      const auto& d = fn.dec[i];
      if (d.kind == DEC_STP && !d.subop && d.width == 64u && d.rn == 31u) {
        if (!d.flags && d.rd == 29u && d.rm == 30u && d.imm_s == F - 16) {
          ++prol_store_count;
          found_fp_lr = true;
          break;
        }
        if (!d.flags && d.rd >= 19u && d.rd <= 28u && d.rm >= 19u && d.rm <= 28u && d.rd != d.rm &&
            d.imm_s >= 0 && d.imm_s <= F - 32 && (d.imm_s % 8) == 0) {
          if ((saved_mask & ((1u << d.rd) | (1u << d.rm))) != 0u) return 0u;
          saved_mask |= (1u << d.rd) | (1u << d.rm);
          saved_off[d.rd - 19u] = static_cast<uint16_t>(F - d.imm_s);
          saved_off[d.rm - 19u] = static_cast<uint16_t>(F - (d.imm_s + 8));
          ++prol_store_count;
          continue;
        }
        if (d.flags == DEC_FLAG_FP_SIMD && d.rd >= 8u && d.rd <= 15u &&
            d.rm >= 8u && d.rm <= 15u && d.rd != d.rm &&
            d.imm_s >= 0 && d.imm_s <= F - 32 && (d.imm_s % 8) == 0) {
          const uint32_t fbits = (1u << (d.rd - 8u)) | (1u << (d.rm - 8u));
          if ((saved_fp_mask & fbits) != 0u) return 0u;
          saved_fp_mask |= fbits;
          saved_fp_off[d.rd - 8u] = static_cast<uint16_t>(F - d.imm_s);
          saved_fp_off[d.rm - 8u] = static_cast<uint16_t>(F - (d.imm_s + 8));
          ++prol_store_count;
          continue;
        }
        return 0u;
      } else if (d.kind == DEC_MEM_STORE && !d.subop && !d.flags && d.width == 64u &&
                 d.rn == 31u && d.rd >= 19u && d.rd <= 28u &&
                 d.imm_s >= 0 && d.imm_s <= F - 24 && (d.imm_s % 8) == 0) {
        if ((saved_mask & (1u << d.rd)) != 0u) return 0u;
        saved_mask |= (1u << d.rd);
        saved_off[d.rd - 19u] = static_cast<uint16_t>(F - d.imm_s);
        ++prol_store_count;
        continue;
      }
      return 0u;
    }
    if (!found_fp_lr) return 0u;
    // #10016 (R15 Wave 2A Role X, P-2758): resumable_stack_frame does not
    // populate resume_fp_pairs; route ret_abi_ambiguous functions with saved
    // FP callee-save pairs into resumable_frame_general(true).
    if (defer_fp_to_general && fn.ret_abi_ambiguous && saved_fp_mask != 0u) return 0u;
    int64_t saved_top = -fp_depth;
    uint16_t all_saved_offs[18] = {};
    uint32_t all_saved_cnt = 0u;
    for (uint32_t r = 0u; r < 10u; ++r) {
      if (saved_off[r]) all_saved_offs[all_saved_cnt++] = saved_off[r];
    }
    for (uint32_t r = 0u; r < 8u; ++r) {
      if (saved_fp_off[r]) all_saved_offs[all_saved_cnt++] = saved_fp_off[r];
    }
    for (uint32_t r = 0u; r < all_saved_cnt; ++r) {
      for (uint32_t r2 = r + 1u; r2 < all_saved_cnt; ++r2) {
        if (all_saved_offs[r2] == all_saved_offs[r]) return 0u;
      }
      const int64_t neg_off = -static_cast<int64_t>(all_saved_offs[r]);
      if (neg_off < saved_top) saved_top = neg_off;
    }
    if (saved_top < base) return 0u;
    auto verify_epilogue_before = [&](uint32_t end_idx) -> bool {
      const uint32_t epil_len = is_preindex ? prol_store_count : (prol_store_count + 1u);
      if (end_idx < prol_store_start + prol_store_count + low_record + epil_len) return false;
      uint32_t restored_mask = 0u;
      uint32_t restored_fp_mask = 0u;
      bool restored_fp_lr = false;
      uint32_t non_wb_count = prol_store_count;
      if (!is_preindex) {
        const auto& add = fn.dec[end_idx - 1u];
        if (add.kind != DEC_SP_ADD_IMM || add.imm_s != F) return false;
      } else {
        const auto& post = fn.dec[end_idx - 1u];
        if (post.kind != DEC_LDP || post.subop != 2u || post.addr_mode != ADDR_POST_INDEX ||
            post.width != 64u || post.rn != 31u || post.imm_s != F ||
            post.rd != pre_rd || post.rm != pre_rm ||
            post.flags != (pre_is_fp ? DEC_FLAG_FP_SIMD : 0u))
          return false;
        if (record_only) restored_fp_lr = true;
        else if (pre_is_fp) restored_fp_mask |= (1u << (pre_rd - 8u)) | (1u << (pre_rm - 8u));
        else restored_mask |= (1u << pre_rd) | (1u << pre_rm);
        --non_wb_count;
      }
      for (uint32_t j = 0u; j < non_wb_count; ++j) {
        const auto& d = fn.dec[end_idx - 2u - j];
        if (d.kind == DEC_LDP && !d.subop && d.width == 64u && d.rn == 31u) {
          if (!d.flags && d.rd == 29u && d.rm == 30u && d.imm_s == F - fp_depth) {
            if (restored_fp_lr) return false;
            restored_fp_lr = true;
            continue;
          }
          if (!d.flags && d.rd >= 19u && d.rd <= 28u && d.rm >= 19u && d.rm <= 28u && d.rd != d.rm &&
              saved_off[d.rd - 19u] == F - d.imm_s &&
              saved_off[d.rm - 19u] == F - (d.imm_s + 8)) {
            if ((restored_mask & ((1u << d.rd) | (1u << d.rm))) != 0u) return false;
            restored_mask |= (1u << d.rd) | (1u << d.rm);
            continue;
          }
          if (d.flags == DEC_FLAG_FP_SIMD && d.rd >= 8u && d.rd <= 15u &&
              d.rm >= 8u && d.rm <= 15u && d.rd != d.rm &&
              saved_fp_off[d.rd - 8u] == F - d.imm_s &&
              saved_fp_off[d.rm - 8u] == F - (d.imm_s + 8)) {
            const uint32_t fbits = (1u << (d.rd - 8u)) | (1u << (d.rm - 8u));
            if ((restored_fp_mask & fbits) != 0u) return false;
            restored_fp_mask |= fbits;
            continue;
          }
          return false;
        } else if (d.kind == DEC_MEM_LOAD && !d.subop && !d.flags && d.width == 64u &&
                   d.rn == 31u && d.rd >= 19u && d.rd <= 28u &&
                   saved_off[d.rd - 19u] == F - d.imm_s) {
          if ((restored_mask & (1u << d.rd)) != 0u) return false;
          restored_mask |= (1u << d.rd);
          continue;
        }
        return false;
      }
      return restored_fp_lr && restored_mask == saved_mask && restored_fp_mask == saved_fp_mask;
    };
    bool has_verified_epilogue = false;
    for (uint32_t i = 0u; i < fn.word_count; ++i) {
      if (darwin) {
        const auto& d = fn.dec[i];
        // REG-DARWIN-LIVE-FRAME: the shim preserves the platform's X18
        // and enters at a single fixed SP. Exclude ambiguous uses of 18
        // and intermediate adjustments even if dead in the optimized IR.
        if (d.rd == 18u || d.rn == 18u || d.rm == 18u || d.ra == 18u ||
            d.kind == DEC_SP_FROM_FP ||
            (d.rn == 31u && (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX)) ||
            (d.rd == 31u && (d.flags & DEC_FLAG_USES_SP) && !(d.flags & DEC_FLAG_SETS_FLAGS) &&
             d.kind != DEC_SP_ADD_IMM) ||
            (d.kind == DEC_SP_ADD_IMM && i && i != fn.word_count - 2u) ||
            (d.kind == DEC_RET && (d.rn != 30u || i != fn.word_count - 1u))) return 0u;
      }
      if (fn.dec[i].kind == DEC_RET) {
        if (has_early_ret && i == early_ret_idx) continue;
        if (!verify_epilogue_before(i)) return 0u;
        has_verified_epilogue = true;
      } else if (fn.dec[i].kind == DEC_B_TAIL && verify_epilogue_before(i)) {
        has_verified_epilogue = true;
      }
    }
    // #10016 (R11 D2): Exempt only stores verified in the contiguous prologue
    // save window [pro_start_pc, pro_end_pc) when the function has a verified
    // matching epilogue and Memory SSA could not tag IR_MEM_PROLOGUE_CALLEE_SAVE.
    const uint64_t pro_start_pc = fn.base_addr + static_cast<uint64_t>(prol_store_start) * 4ULL;
    const uint64_t pro_end_pc =
        fn.base_addr + static_cast<uint64_t>(prol_store_start + prol_store_count + low_record) * 4ULL;
    // #10016 (R11 A/D2): Under AAPCS64, x19..x28 are callee-saved and never
    // incoming arguments. Reject any function whose live body reads an incoming
    // OP_CALLEE_SAVED(x19..x28) outside the verified prologue save stores (e.g.
    // Swift swiftself x20 / swifterror x21).
    auto is_saved_gp_in = [&](uint32_t id) -> bool {
      return id < fn.num_insts && fn.insts[id].op == OP_CALLEE_SAVED &&
             !(stack_receiver && fn.insts[id].slot == kSlotX0 + 20u) &&
             fn.insts[id].slot >= kSlotX0 + 19u && fn.insts[id].slot <= kSlotX0 + 28u;
    };
    // #10016, test_resume_low_frame_record. The two-block loop
    // header/latch pair has an exact trip bound from a zero-based
    // counter incremented before CMP and B.NE. Reject a non-dividing
    // stride or any wrap, arbitrary offset, or access into GP/FP saves.
    auto bounded_array = [&](uint32_t address, uint32_t bytes, uint32_t use_block) {
      if (!low_record || !bytes || address >= fn.num_insts) return false;
      const auto& addr = fn.insts[address];
      const bool indexed = addr.op == OP_ADD && addr.width == 64u && sp.has_offset(addr.src0);
      const uint32_t pid = indexed ? addr.src1 : address;
      if (pid >= fn.num_insts) return false;
      const auto& phi = fn.insts[pid];
      const uint32_t head = phi.block;
      if (phi.op != OP_PHI || phi.width != 64u || head >= fn.num_blocks ||
          phi.phi_cnt != 2u || phi.phi_off > fn.num_phi_args ||
          phi.phi_cnt > fn.num_phi_args - phi.phi_off) return false;
      auto recurrence = [&](uint32_t id, uint32_t latch, uint32_t& seed,
                            uint32_t& next, uint64_t& stride) {
        if (id >= fn.num_insts) return false;
        const auto& p = fn.insts[id];
        if (p.op != OP_PHI || p.width != 64u || p.block != head || p.phi_cnt != 2u ||
            p.phi_off > fn.num_phi_args || p.phi_cnt > fn.num_phi_args - p.phi_off)
          return false;
        const auto& a = fn.phi_args[p.phi_off];
        const auto& b = fn.phi_args[p.phi_off + 1u];
        if ((a.pred_blk == latch) == (b.pred_blk == latch)) return false;
        const auto& in = a.pred_blk == latch ? b : a;
        if (in.pred_blk >= fn.num_blocks || fn.dominates(head, in.pred_blk)) return false;
        seed = in.val;
        next = a.pred_blk == latch ? a.val : b.val;
        if (seed >= fn.num_insts || next >= fn.num_insts) return false;
        const auto& add = fn.insts[next];
        if (add.op != OP_ADD || add.block != latch || add.width != 64u ||
            add.src0 != id || add.src1 >= fn.num_insts || fn.insts[add.src1].op != OP_CONST)
          return false;
        stride = fn.insts[add.src1].imm;
        return stride && stride <= 512u;
      };
      const uint32_t latch = fn.terms[head].succ_false;
      if (use_block != head && use_block != latch) return false;
      if (latch >= fn.num_blocks || latch == head || fn.pred_off[latch + 1u] != fn.pred_off[latch] + 1u ||
          fn.pred_src[fn.pred_off[latch]] != head) return false;
      const auto& t = fn.terms[latch];
      if (t.op != TERM_COND_FLAG || t.cond != 1u || t.succ_true != head ||
          t.succ_false == head || t.val >= fn.num_insts) return false;
      const auto& cmp = fn.insts[t.val];
      if (cmp.op != OP_FLAG_SUB || cmp.width != 64u || cmp.src0 >= fn.num_insts ||
          cmp.src1 >= fn.num_insts || fn.insts[cmp.src1].op != OP_CONST) return false;
      uint32_t seed, next;
      uint64_t stride;
      const uint64_t limit = fn.insts[cmp.src1].imm;
      if (!limit || limit > 512u ||
          !recurrence(fn.insts[cmp.src0].src0, latch, seed, next, stride) ||
          next != cmp.src0 || fn.insts[seed].op != OP_CONST || fn.insts[seed].imm ||
          limit % stride) return false;
      const uint64_t trips = limit / stride;
      if (!recurrence(pid, latch, seed, next, stride)) return false;
      if (indexed && (fn.insts[seed].op != OP_CONST || fn.insts[seed].imm)) return false;
      const uint32_t local = indexed ? addr.src0 : seed;
      return sp.has_offset(local) && sp.offset_of(local) >= base &&
             sp.offset_of(local) <= saved_top - static_cast<int64_t>((trips - 1u) * stride + bytes);
    };
    // #10016 (R13 Agent C): Prove no live instruction accesses or leaks a
    // caller-stack address (sp_off >= 0) so plan_resumes_general may allocate
    // extra spill slots above [x29,x30] when resume_saved_gp == 0.
    // The low-record variant must always preserve the exact entry SP.
    bool no_caller_stack = !low_record;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (v.dead) continue;
      const bool is_prol_store = v.op == OP_MEM_STORE && sp.is_derived(v.src0) &&
          ((v.call_arg_flags & IR_MEM_PROLOGUE_CALLEE_SAVE) ||
           (has_verified_epilogue && v.pc >= pro_start_pc && v.pc < pro_end_pc));
      if (!is_prol_store) {
        if (is_saved_gp_in(v.src0) || is_saved_gp_in(v.src1) || is_saved_gp_in(v.src2))
          return 0u;
        if (v.op == OP_PHI && fn.phi_args && v.phi_off <= fn.num_phi_args &&
            v.phi_cnt <= fn.num_phi_args - v.phi_off) {
          for (uint32_t p = 0u; p < v.phi_cnt; ++p)
            if (is_saved_gp_in(fn.phi_args[v.phi_off + p].val)) return 0u;
        }
        if (fn.call_args && v.call_arg_cnt && v.call_arg_off <= fn.num_call_args &&
            v.call_arg_cnt <= fn.num_call_args - v.call_arg_off) {
          for (uint32_t a = 0u; a < v.call_arg_cnt; ++a)
            if (is_saved_gp_in(fn.call_args[v.call_arg_off + a])) return 0u;
        }
      }
      if (v.op == OP_MEM_STORE && sp.is_derived(v.src1) &&
          (!sp.has_offset(v.src1) || sp.offset_of(v.src1) >= 0))
        no_caller_stack = false;
      if (v.op == OP_MEM_STORE && sp.is_derived(v.src0)) {
        if (is_prol_store) continue;
        if (!sp.has_offset(v.src0) || !v.mem_bytes || sp.offset_of(v.src0) < base ||
            sp.offset_of(v.src0) > saved_top - static_cast<int64_t>(v.mem_bytes)) return 0u;
      } else if (v.op == OP_MEM_LOAD && sp.is_derived(v.src0)) {
        if (!sp.has_offset(v.src0) || !v.mem_bytes || sp.offset_of(v.src0) >= 0 ||
            sp.offset_of(v.src0) + static_cast<int64_t>(v.mem_bytes) > 0)
          no_caller_stack = false;
        if (!sp.has_offset(v.src0) && bounded_array(v.src0, v.mem_bytes, v.block)) continue;
        if ((v.mem_flags & (IR_MEM_FRAME_RECORD | IR_MEM_CALLEE_SPILL)) ||
            (v.call_arg_flags & IR_MEM_PROLOGUE_CALLEE_SAVE)) continue;
        if (!sp.has_offset(v.src0) || !v.mem_bytes || sp.offset_of(v.src0) < base ||
            sp.offset_of(v.src0) > saved_top - static_cast<int64_t>(v.mem_bytes)) return 0u;
      }
    }
    if (fn.terms) {
      for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
        if (is_saved_gp_in(fn.terms[b].val)) return 0u;
        if (fn.terms[b].op == TERM_RET && fn.terms[b].val != kNoVal &&
            sp.is_derived(fn.terms[b].val) &&
            (!sp.has_offset(fn.terms[b].val) || sp.offset_of(fn.terms[b].val) >= 0))
          no_caller_stack = false;
      }
    }
    write_count = 0u;
    auto track_x8 = [&](uint32_t val) {
      const uint32_t saved_wc = write_count;
      const bool ok = all_reaching_leaves(fn, val, scratch.ms, [&](const IrInst& t) {
        if (t.reg_class != REG_CLASS_GP) return false;
        if (t.imm == 8u && (t.op == OP_PARAM ||
            (t.op == OP_CALL_CLOBBER && t.subop == CLOBBER_FULL))) return true;
        const auto pc = t.pc - fn.base_addr;
        if (t.dead || pc % 4u || pc / 4u >= fn.word_count ||
            (t.width != 64u && t.width != 32u)) return false;
        const auto& d = fn.dec[pc / 4u];
        const bool writes_x8 = (d.rd == 8u) || (d.kind == DEC_LDP && !d.subop && d.rm == 8u);
        if (!writes_x8 || d.width != t.width) return false;
        const auto index = static_cast<uint32_t>(&t - fn.insts);
        for (uint32_t j = 0u; j < write_count; ++j)
          if (saved_write_ids[j] == index) return true;
        if (write_count == kMaxResumeWrites) return false;
        saved_write_ids[write_count] = index;
        saved_write_regs[write_count++] = t.width == 32u ? 32u : 8u;
        return true;
      });
      if (!ok) write_count = saved_wc;
      return ok;
    };
    auto has_call_clobber_dep_sf = [&](uint32_t root) {
      return stack_frame_may_depend_on_clobber(fn, root, sp, base, saved_top, darwin);
    };
    // #10016 (R13 Agent C, test_stack_capture_restored_entry_gp): Track
    // whether any OP_CALL/OP_ICALL can execute before each block so an
    // entry OP_PARAM(reg) restored after a call (e.g. mov x19,x3; bl; mov x3,x19)
    // is never misclassified as unchanged in hex_bank[reg].
    if (fn.num_blocks > 512u) return 0u;
    uint8_t blk_has_call[512] = {};
    uint8_t call_reaches_entry[512] = {};
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      const auto& ins = fn.insts[i];
      if (!ins.dead && (ins.op == OP_CALL || ins.op == OP_ICALL) && ins.block < fn.num_blocks)
        blk_has_call[ins.block] = 1u;
    }
    if (fn.pred_off && fn.pred_src) {
      bool changed = true;
      while (changed) {
        changed = false;
        for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
          if (call_reaches_entry[b]) continue;
          const uint32_t p0 = fn.pred_off[b], p1 = fn.pred_off[b + 1u];
          for (uint32_t pi = p0; pi < p1; ++pi) {
            const uint32_t pb = fn.pred_src[pi];
            if (pb < fn.num_blocks && (call_reaches_entry[pb] || blk_has_call[pb])) {
              call_reaches_entry[b] = 1u;
              changed = true;
              break;
            }
          }
        }
      }
    }
    bool saved_has_x8[32] = {};
    uint8_t u32_args[32] = {};
    int64_t saved_x8_offsets[32] = {};
    uint32_t saved_x8_vals[32] = {};
    uint8_t saved_vec_mask[32] = {};
    uint32_t saved_vec_vals[32][8] = {};
    uint8_t saved_extra_gp_mask[32] = {};
    uint32_t saved_extra_gp_vals[32][8] = {};
    // REG-DARWIN-LIVE-FRAME: a signed LDRSB W8 result could be widened
    // to 0xffffffffffffffff by the plain C cast instead of 0xffffffff.
    // Replay full X values or nonnegative word constants only.
    const auto nonnegative_word = [](const IrInst& arg) {
      return arg.op == OP_CONST && arg.width == 32u && arg.imm <= INT32_MAX;
    };
    const auto whole_gp = [&](const IrInst& arg) {
      return arg.width == 64u || nonnegative_word(arg);
    };
    // REG-DARWIN-WORD-PHI (test_darwin_word_phi, corpus 3825). Three
    // paths set W3 to 2, 1508 or 1509 before the same BL. A PHI only
    // selects an input, so widening preserves X3 on every edge if each
    // direct input is itself a safe word constant. Do not follow copies
    // across widths or extend this to hidden registers.
    const auto safe_word_phi = [&](const IrInst& arg) {
      if (arg.op != OP_PHI || arg.reg_class != REG_CLASS_GP || arg.width != 32u ||
          !fn.phi_args || !arg.phi_cnt || arg.phi_off > fn.num_phi_args ||
          arg.phi_cnt > fn.num_phi_args - arg.phi_off) return false;
      for (uint32_t p = 0u; p < arg.phi_cnt; ++p) {
        const uint32_t id = fn.phi_args[arg.phi_off + p].val;
        if (id >= fn.num_insts) return false;
        const auto& input = fn.insts[id];
        if (input.dead || input.reg_class != REG_CLASS_GP || !nonnegative_word(input)) return false;
      }
      return true;
    };
    // REG-DARWIN-LOADED-D0 (test_darwin_loaded_d0, corpus 1418).
    // LDR D0,[X8,#off]; STR D0,[SP,#8]; BL exposes the same bits in
    // two places. The scalar bank writer copies eight bytes and clears
    // V0.high, exactly as LDR D0 does. Require one live definition for
    // the frame store and the BL snapshot. No variadic extent is inferred.
    const auto darwin_loaded_d0 = [&](uint32_t arg, uint32_t call) {
      const auto& load = fn.insts[arg];
      const auto& bl = fn.insts[call];
      const uint64_t pc = load.pc - fn.base_addr;
      if (load.op != OP_MEM_LOAD || load.width != 64u || load.mem_bytes != 8u ||
          load.block != bl.block || load.pc >= bl.pc || pc % 4u || pc / 4u >= fn.word_count)
        return false;
      const auto& ld = fn.dec[pc / 4u];
      if (ld.kind != DEC_MEM_LOAD || ld.flags != DEC_FLAG_FP_SIMD || ld.subop ||
          ld.width != 64u || ld.rd != 0u || ld.addr_mode != ADDR_UNSIGNED_OFFSET)
        return false;
      bool stored = false;
      for (uint32_t j = arg + 1u; j < call; ++j) {
        const auto& st = fn.insts[j];
        if (st.dead || st.block != bl.block) continue;
        if (st.op == OP_CALL || st.op == OP_ICALL) return false;
        if (st.op == OP_MEM_STORE && st.src1 == arg && st.mem_bytes == 8u &&
            st.pc > load.pc && st.pc < bl.pc && sp.has_offset(st.src0) &&
            sp.offset_of(st.src0) >= base && sp.offset_of(st.src0) <= saved_top - 8)
          stored = true;
      }
      return stored;
    };
    for (uint32_t c = 0u; c < k; ++c) {
      const auto& site = sites[c];
      const auto id = site.call_inst_id;
      const auto& v = fn.insts[id];
      const auto* snap = scratch.call_snap_by_inst[id];
      if (!snap || (v.call_arg_flags & IR_CALL_ARG_MISSING_WIDE))
        return 0u;
      // Reject Swift swiftself callers passing an SP-derived pointer in x20 that is
      // dead/unused in AAPCS64 SSA (the resumable wrapper cannot synthesize x20).
      // Walk dead OP_ADD/OP_SUB/OP_COPY chains too since compute_sp_offsets skips dead defs.
      if (!stack_receiver) {
        uint32_t x20v = snap->gp[20];
        if (x20v < fn.num_insts &&
            (fn.insts[x20v].dead || fn.insts[x20v].use_count == 0u)) {
          uint32_t cur = x20v;
          for (uint32_t hops = 0u; hops < 8u && cur < fn.num_insts; ++hops) {
            if (sp.is_derived(cur)) return 0u;
            const auto& xi = fn.insts[cur];
            if (xi.op == OP_PARAM && xi.reg_class == REG_CLASS_SP) return 0u;
            if (xi.op == OP_COPY || xi.op == OP_ADD || xi.op == OP_SUB) cur = xi.src0;
            else break;
          }
        }
      }
      if (low_record && (v.op != OP_CALL || v.block >= fn.num_blocks ||
          fn.terms[v.block].op != TERM_COND_ZERO || fn.terms[v.block].val != id))
        return 0u;
      if (v.op == OP_CALL) {
        // #10016 (R11 B2): Allow a final-word OP_CALL only when it is in a verified
        // guard_failure_block or TERM_TRAP block (e.g. __stack_chk_fail) with exact
        // SP == base and FP == -16; stay fail-closed for non-trap final-word calls.
        const auto cpc = v.pc - fn.base_addr;
        const bool in_func = v.imm >= fn.base_addr &&
            v.imm < fn.base_addr + static_cast<uint64_t>(fn.word_count) * 4ULL;
        const bool is_trap_call = allow_b_extensions && (
            (scratch.guard_failure_block != UINT32_MAX && v.block == scratch.guard_failure_block) ||
            (v.block < fn.num_blocks && fn.terms && fn.terms[v.block].op == TERM_TRAP));
        if (in_func || v.pc < fn.base_addr || (cpc % 4u) != 0u ||
            (cpc / 4u + 1u >= fn.word_count && !is_trap_call) ||
            !sp.has_offset(snap->sp) ||
            sp.offset_of(snap->sp) != base || !sp.has_offset(snap->gp[29]) ||
            sp.offset_of(snap->gp[29]) != -fp_depth) return 0u;
      } else if (v.op == OP_TAILCALL) {
        const auto pc = v.pc - fn.base_addr;
        const bool in_func = v.imm >= fn.base_addr &&
            v.imm < fn.base_addr + static_cast<uint64_t>(fn.word_count) * 4ULL;
        if (v.subop || in_func || !sp.has_offset(snap->sp) || sp.offset_of(snap->sp) != 0 ||
            (pc % 4u) != 0u || pc / 4u >= fn.word_count || fn.dec[pc / 4u].kind != DEC_B_TAIL ||
            !verify_epilogue_before(static_cast<uint32_t>(pc / 4u))) return 0u;
      } else {
        return 0u;
      }
      bool has_earlier_call_in_blk = false;
      for (uint32_t ei = 0u; ei < id; ++ei) {
        const auto& eins = fn.insts[ei];
        if (!eins.dead && eins.block == v.block && (eins.op == OP_CALL || eins.op == OP_ICALL)) {
          has_earlier_call_in_blk = true;
          break;
        }
      }
      auto unchanged = [&](uint32_t val, uint8_t cls, uint32_t reg) -> bool {
        if (!all_reaching_leaves(fn, val, scratch.ms, [&](const IrInst& leaf) {
              return leaf.reg_class == cls && leaf.imm == reg &&
                  (leaf.op == OP_PARAM || (leaf.op == OP_CALL_CLOBBER && leaf.subop == CLOBBER_FULL));
            })) return false;
        auto peel = [&](uint32_t cur) -> uint32_t {
          for (uint32_t h = 0u; h < 16u && cur < fn.num_insts && fn.insts[cur].op == OP_COPY; ++h)
            cur = fn.insts[cur].src0;
          return cur;
        };
        const uint32_t root = peel(val);
        if (root >= fn.num_insts) return false;
        if (fn.insts[root].op == OP_PARAM) {
          return !(v.block < fn.num_blocks && (call_reaches_entry[v.block] || has_earlier_call_in_blk));
        }
        if (fn.insts[root].op == OP_PHI) {
          uint32_t q[64];
          uint32_t qn = 0u, qi = 0u;
          q[qn++] = root;
          while (qi < qn) {
            const uint32_t pid = q[qi++];
            const auto& pi = fn.insts[pid];
            if (!fn.phi_args || static_cast<uint64_t>(pi.phi_off) + pi.phi_cnt > fn.num_phi_args) return false;
            for (uint32_t a = 0u; a < pi.phi_cnt; ++a) {
              const auto& pa = fn.phi_args[pi.phi_off + a];
              const uint32_t av = peel(pa.val);
              if (av >= fn.num_insts) return false;
              if (fn.insts[av].op == OP_PARAM) {
                if (pa.pred_blk < fn.num_blocks &&
                    (call_reaches_entry[pa.pred_blk] || blk_has_call[pa.pred_blk]))
                  return false;
              } else if (fn.insts[av].op == OP_PHI) {
                bool dup = false;
                for (uint32_t kq = 0u; kq < qn; ++kq) if (q[kq] == av) { dup = true; break; }
                if (!dup) {
                  if (qn >= 64u) return false;
                  q[qn++] = av;
                }
              }
            }
          }
        }
        return true;
      };
      // #10016 (R11 A1): Materialize any known local SP-offset x8 in [base, saved_top)
      // on non-tail calls (whether joined or non-joined, e.g. scratch mov x8, sp).
      if (sp.has_offset(snap->gp[8])) {
        const auto off = sp.offset_of(snap->gp[8]);
        if (off < base || off >= saved_top || v.op == OP_TAILCALL ||
            (site.indirect_result_unknown && site.indirect_result_offset != off)) return 0u;
        saved_x8_offsets[c] = off;
      } else if (site.indirect_result_unknown) return 0u;
      else if (sp.is_derived(snap->gp[8])) {
        // #10016, test_resume_low_frame_record. X8 starts at local SP
        // and the loop then replaces it with a zero-extended W8 load.
        const uint32_t x8 = snap->gp[8];
        if (!low_record || x8 >= fn.num_insts || fn.insts[x8].op != OP_PHI ||
            fn.insts[x8].block != v.block || fn.insts[x8].width != 64u ||
            !all_reaching_leaves(fn, x8, scratch.ms, [&](const IrInst& leaf) {
              const uint32_t a = static_cast<uint32_t>(&leaf - fn.insts);
              return !leaf.dead && ((sp.has_offset(a) && sp.offset_of(a) == base) ||
                  (leaf.op == OP_MEM_LOAD && leaf.width == 32u &&
                   leaf.mem_bytes == 4u && bounded_array(leaf.src0, 4u, leaf.block)));
            })) return 0u;
        saved_has_x8[c] = true;
        saved_x8_vals[c] = x8;
      } else if (!unchanged(snap->gp[8], REG_CLASS_GP, 8u)) {
        // #10016 (R11 B1): Prefer direct live GP/SP or pure OP_CONST mirroring at the call site;
        // fall back to track_x8 for dead PHIs joining live x8 writes with OP_CALL_CLOBBER(8).
        const uint32_t x8v = snap->gp[8];
        const bool ok_direct = x8v < fn.num_insts &&
            (fn.insts[x8v].width == 64u || fn.insts[x8v].width == 32u ||
             (fn.insts[x8v].op == OP_CONST && fn.insts[x8v].width <= 64u)) &&
            (fn.insts[x8v].reg_class == REG_CLASS_GP ||
             fn.insts[x8v].reg_class == REG_CLASS_SP ||
             fn.insts[x8v].op == OP_CONST) &&
            !has_call_clobber_dep_sf(x8v);
        if (ok_direct) {
          if (darwin && !whole_gp(fn.insts[x8v])) return 0u;
          if (sp.is_derived(x8v) && (!sp.has_offset(x8v) || sp.offset_of(x8v) >= 0))
            no_caller_stack = false;
          saved_has_x8[c] = true;
          saved_x8_vals[c] = x8v;
        } else if (!allow_b_extensions || !track_x8(snap->gp[8])) {
          return 0u;
        }
      }
      uint32_t args_buf[16];
      uint32_t total_args = 0u;
      if (v.call_arg_cnt) {
        if (v.call_arg_cnt > 16u || !fn.call_args || v.call_arg_off > fn.num_call_args ||
            v.call_arg_cnt > fn.num_call_args - v.call_arg_off) return 0u;
        for (uint32_t a = 0u; a < v.call_arg_cnt; ++a)
          args_buf[total_args++] = fn.call_args[v.call_arg_off + a];
      } else {
        const uint32_t inline_args[] = {v.src0, v.src1, v.src2};
        for (uint32_t a = 0u; a < 3u; ++a)
          if (inline_args[a] != kNoVal) args_buf[total_args++] = inline_args[a];
      }
      uint32_t gp_cnt = 0u, fp_cnt = 0u;
      bool seen_fp = false;
      for (uint32_t a = 0u; a < total_args; ++a) {
        const uint32_t arg = args_buf[a];
        if (arg >= fn.num_insts || fn.insts[arg].dead) return 0u;
        if (fn.insts[arg].reg_class == REG_CLASS_GP || fn.insts[arg].reg_class == REG_CLASS_SP) {
          if (darwin && !whole_gp(fn.insts[arg]) && !safe_word_phi(fn.insts[arg])) return 0u;
          if (seen_fp || gp_cnt >= 8u || fn.insts[arg].width > 64u || snap->gp[gp_cnt] != arg)
            return 0u;
          if (sp.is_derived(arg)) {
            if (low_record && !sp.has_offset(arg) && !bounded_array(arg, 1u, v.block)) return 0u;
            if (low_record && sp.has_offset(arg) && sp.offset_of(arg) >= 0) return 0u;
            if (!sp.has_offset(arg) || sp.offset_of(arg) >= 0)
              no_caller_stack = false;
            else if (sp.offset_of(arg) < base || sp.offset_of(arg) >= saved_top)
              return 0u;
          }
          if (fn.insts[arg].width == 32u) u32_args[c] |= 1u << gp_cnt;
          ++gp_cnt;
        } else if (fn.insts[arg].reg_class == REG_CLASS_VEC) {
          if (darwin && (fp_cnt || !darwin_loaded_d0(arg, id))) return 0u;
          seen_fp = true;
          const uint32_t w = fn.insts[arg].width;
          if (fp_cnt >= 8u || (w != 32u && w != 64u && w != 128u) || snap->vec[fp_cnt] != arg)
            return 0u;
          ++fp_cnt;
        } else {
          return 0u;
        }
      }
      // #10016 (R13 Agent C, test_resumable_stack_frame_r13_c_fixes):
      // Mirror proven modified extra GP lanes (r in [gp_cnt, 8)) when they are
      // clobber-free constants or live GP/SP values (with in-frame SP on non-tail
      // calls only); fail closed on OP_CALL_CLOBBER, out-of-frame SP, or tailcall SP.
      for (uint32_t r = gp_cnt; r < 8u; ++r) {
        if (unchanged(snap->gp[r], REG_CLASS_GP, r)) continue;
        const uint32_t gv = snap->gp[r];
        if (gv >= fn.num_insts || has_call_clobber_dep_sf(gv)) return 0u;
        const auto& gi = fn.insts[gv];
        if (darwin && !whole_gp(gi)) return 0u;
        const bool is_const = (gi.op == OP_CONST && gi.width <= 64u);
        const bool is_live_gp = !gi.dead &&
            (gi.reg_class == REG_CLASS_GP || gi.reg_class == REG_CLASS_SP) &&
            (gi.width == 32u || gi.width == 64u);
        if (!is_const && !is_live_gp) return 0u;
        if (sp.is_derived(gv)) {
          if (!sp.has_offset(gv) || sp.offset_of(gv) < base ||
              sp.offset_of(gv) >= saved_top || v.op == OP_TAILCALL)
            return 0u;
        }
        saved_extra_gp_mask[c] |= static_cast<uint8_t>(1u << r);
        saved_extra_gp_vals[c][r] = gv;
        if (gi.width == 32u) u32_args[c] |= static_cast<uint8_t>(1u << r);
      }
      for (uint32_t r = fp_cnt; r < 8u; ++r) {
        if (unchanged(snap->vec[r], REG_CLASS_VEC, r)) continue;
        // #10016, test_resume_low_frame_record. A pre-loop LDR Dn
        // must reach the first BL. Later iterations see its clobbered
        // value from the bank. Mirror the load once, never replay it.
        if (low_record) {
          if (!all_reaching_leaves(fn, snap->vec[r], scratch.ms, [&](const IrInst& leaf) {
                if (leaf.reg_class != REG_CLASS_VEC) return false;
                if (leaf.op == OP_CALL_CLOBBER && leaf.subop == CLOBBER_FULL && leaf.imm == r)
                  return true;
                const uint64_t pc = leaf.pc - fn.base_addr;
                if (leaf.dead || leaf.op != OP_MEM_LOAD || leaf.width != 64u ||
                    leaf.mem_bytes != 8u || leaf.block != 0u || pc % 4u ||
                    pc / 4u >= fn.word_count) return false;
                const auto& ld = fn.dec[pc / 4u];
                if (ld.kind != DEC_MEM_LOAD || ld.flags != DEC_FLAG_FP_SIMD || ld.rd != r ||
                    ld.width != 64u) return false;
                const uint32_t a = static_cast<uint32_t>(&leaf - fn.insts);
                for (uint32_t j = 0; j < write_count; ++j)
                  if (saved_write_ids[j] == a) return saved_write_regs[j] == 0x50u + r;
                if (write_count == kMaxResumeWrites) return false;
                saved_write_ids[write_count] = a;
                saved_write_regs[write_count++] = static_cast<uint8_t>(0x50u + r);
                return true;
              })) return 0u;
          continue;
        }
        if (!joined) return 0u;
        const uint32_t vv = snap->vec[r];
        if (vv >= fn.num_insts) return 0u;
        const auto& vi = fn.insts[vv];
        const bool ok_w = (vi.width == 32u || vi.width == 64u || vi.width == 128u);
        if (vi.dead || vi.reg_class != REG_CLASS_VEC || !ok_w || has_call_clobber_dep_sf(vv))
          return 0u;
        saved_vec_mask[c] |= static_cast<uint8_t>(1u << r);
        saved_vec_vals[c][r] = vv;
      }
    }
    // REG-DARWIN-LIVE-FRAME: keep every exposed byte below the verified
    // saves. A pointer to SP+48 in a 48-byte frame reaches caller memory.
    if (darwin && (!has_verified_epilogue || !no_caller_stack || saved_fp_mask || saved_top <= base))
      return 0u;
    for (uint32_t c = 0u; c < k; ++c) {
      sites[c].outgoing_frame_bytes = 0u;
      sites[c].guard_before_escape = false;
      sites[c].capture_call_outputs = false;
      sites[c].pass_entry_vectors = false;
      sites[c].vector_bank_inout = false;
      sites[c].frame_step = false;
      sites[c].bridge_overrides = nullptr;
      sites[c].bridge_vec_mask = 0u;
      sites[c].bridge_gp_override_mask = 0u;
      sites[c].resume_arg_u32_mask = u32_args[c];
      sites[c].resume_extra_gp_mask = saved_extra_gp_mask[c];
      for (uint32_t r = 0u; r < 8u; ++r) sites[c].resume_extra_gp_vals[r] = saved_extra_gp_vals[c][r];
      if (joined) {
        sites[c].resume_vec_mask = saved_vec_mask[c];
        for (uint32_t r = 0u; r < 8u; ++r) sites[c].resume_vec_vals[r] = saved_vec_vals[c][r];
      }
      sites[c].resume_has_x8_offset = saved_x8_offsets[c] != 0;
      sites[c].resume_x8_offset = saved_x8_offsets[c];
      sites[c].has_resume_x8 = saved_has_x8[c];
      sites[c].resume_x8_val = saved_x8_vals[c];
    }
    out->resume_fp_depth = low_record ? static_cast<uint16_t>(fp_depth) : 0u;
    out->resume_general = true;
    out->resume_stack_receiver = stack_receiver;
    out->resume_saved_gp = saved_mask;
    // REG-DARWIN-LIVE-FRAME: pin SP even across the conditional first BL.
    // Otherwise the printer may shift the entire frame to spill more locals.
    out->resume_no_caller_stack = no_caller_stack && !record_only && !darwin;
    for (uint32_t r = 0u; r < 10u; ++r) out->resume_saved_off[r] = saved_off[r];
    return static_cast<uint32_t>(F);
  };
  // #10016, test_resumable_frame_general. Generalized multi-pair resumable frame
  // for fixed-frame GP-only AAPCS64 functions (0..5 callee-saved GP pairs below
  // x29,x30, X8 at SP+0..<(frame-saved), 32/64-bit GP args, up to 64 call sites).
  // Activates only when R7's strict 2-reg shared_result path did not apply (and not
  // on R7's 2-reg shared_result shape where R7's strict negative controls govern)
  // and at least one call site has an unresolved stack/X8 ABI gap.
  auto resumable_frame_general = [&](bool allow_joined_without_gap, bool cursor_loop = false) -> uint32_t {
    if (!plan_guard_copy || variant != hex::abi::Arm64AbiVariant::AAPCS64 ||
        k < 1u || k > 1024u || !scratch.call_snap_by_inst || !fn.dec ||
        fn.word_count < 6u) return 0u;
    // #10016, test_stack_arg_and_x8_cooccurrence_boundaries (Case 2, guard_x8_cooccur):
    // Noreturn trap blocks (e.g. __stack_chk_fail) must not inflate a 2-call function
    // past the 3-call resumable-frame threshold. Require >= 3 calls in returning/continuing blocks.
    uint32_t non_trap_calls = 0u;
    for (uint32_t c = 0u; c < k; ++c) {
      const uint32_t blk_id = fn.insts[sites[c].call_inst_id].block;
      const bool is_guard_fail = (scratch.guard_failure_block != UINT32_MAX &&
          (blk_id == scratch.guard_failure_block ||
           (fn.cfg.dom_tin && fn.cfg.dom_tout && fn.dominates(scratch.guard_failure_block, blk_id))));
      const bool is_trap = is_guard_fail ||
          (blk_id < fn.num_blocks && fn.terms && fn.terms[blk_id].op == TERM_TRAP);
      if (!is_trap) ++non_trap_calls;
    }
    // #10016 (2962), test_resume_outgoing_error. A Swift function may
    // publish an error instead of testing one. Prove the two incoming
    // paths to the common return. The success path preserves entry X21 in
    // X19, while the notify BL receives the preceding BL's X0 in both
    // X19 and X21. X20 is the unchanged receiver on every edge.
    const uint32_t outgoing_error_id = [&]() -> uint32_t {
      if (!transfer || !plan_guard_copy || lookup || variant != hex::abi::Arm64AbiVariant::AAPCS64 ||
          k != 4u || non_trap_calls != k || has_any_self_call || has_any_tailcall ||
          fn.hfa_count || fn.ret_abi_ambiguous || fn.ret_is_fp || !fn.has_ret_val ||
          fn.ret_width != 64u || !fn.insn_to_blk || !fn.blk_start || !fn.cfg.dom_tin ||
          !fn.cfg.dom_tout || fn.word_count < 16u) return kNoVal;
      const auto* d = fn.dec;
      if (d[0].kind != DEC_STP || d[0].addr_mode != ADDR_PRE_INDEX ||
          d[0].imm_s != -32 || d[0].rd < 22u || d[0].rd > 28u || d[0].rm != 19u ||
          d[1].kind != DEC_STP || d[2].kind != DEC_FP_FROM_SP) return kNoVal;
      auto mov = [&](uint32_t i, uint32_t dst, uint32_t src) {
        return d[i].kind == DEC_LOGIC_REG && d[i].width == 64u && !d[i].flags &&
               d[i].subop == 4u && !d[i].aux && d[i].rn == 31u &&
               d[i].rd == dst && d[i].rm == src;
      };
      uint32_t save = kNoVal, notify = kNoVal, alloc = kNoVal;
      for (uint32_t c = 0u; c < k; ++c) {
        const uint32_t id = sites[c].call_inst_id;
        const auto& call = fn.insts[id];
        const auto* snap = scratch.call_snap_by_inst[id];
        if (call.op != OP_CALL || !snap || snap->gp[20] >= fn.num_insts ||
            fn.insts[snap->gp[20]].op != OP_CALLEE_SAVED ||
            fn.insts[snap->gp[20]].slot != kSlotX0 + 20u) return kNoVal;
        if (snap->gp[0] == snap->gp[21] && snap->gp[19] == snap->gp[21]) {
          alloc = snap->gp[0];
          if (notify != kNoVal || alloc >= fn.num_insts || fn.insts[alloc].op != OP_CALL ||
              fn.insts[alloc].block != call.block || fn.insts[alloc].pc >= call.pc)
            return kNoVal;
          notify = id;
        } else if (snap->gp[21] >= fn.num_insts ||
                   fn.insts[snap->gp[21]].op != OP_CALLEE_SAVED ||
                   fn.insts[snap->gp[21]].slot != kSlotX0 + 21u) return kNoVal;
      }
      if (notify == kNoVal) return kNoVal;
      const uint32_t signal = static_cast<uint32_t>((fn.insts[notify].pc - fn.base_addr) / 4u);
      const uint32_t producer = static_cast<uint32_t>((fn.insts[alloc].pc - fn.base_addr) / 4u);
      if (signal >= fn.word_count - 1u || producer >= signal || !mov(producer + 1u, 19u, 0u) ||
          !mov(signal - 1u, 21u, 0u) || d[signal + 1u].kind != DEC_B) return kNoVal;
      const uint32_t restore = d[signal + 1u].target_idx;
      if (!restore || restore > fn.word_count - 5u || d[restore - 1u].kind != DEC_BL ||
          !mov(restore, 0u, d[0].rd) || !mov(restore + 1u, 21u, 19u) ||
          d[restore + 4u].kind != DEC_RET || d[restore + 4u].rn != 30u) return kNoVal;
      uint32_t setup_calls = 0u;
      for (uint32_t i = 3u; i < fn.word_count; ++i) {
        const auto& op = d[i];
        if (i != signal + 1u && op.target_idx >= restore && op.target_idx <= restore + 4u) {
          // A direct success edge may omit the final BL. It must cross
          // the X19 save and enter at the start of the common restore.
          if (op.kind != DEC_B || op.target_idx != restore || save >= i ||
              fn.insn_to_blk[save] >= fn.num_blocks || fn.insn_to_blk[i] >= fn.num_blocks ||
              !fn.dominates(fn.insn_to_blk[save], fn.insn_to_blk[i])) return kNoVal;
        }
        if (i >= restore && i <= restore + 4u) continue;
        if (i == producer + 1u || i == signal - 1u) continue;
        if (mov(i, 19u, 21u)) {
          if (save != kNoVal) return kNoVal;
          save = i;
          continue;
        }
        if (op.kind == DEC_BL) {
          if (i != restore - 1u) {
            if (i > signal) return kNoVal;
            if (fn.insn_to_blk[i] != fn.insts[notify].block) return kNoVal;
            ++setup_calls;
          }
          continue;
        }
        switch (op.kind) {
          case DEC_B: case DEC_B_COND: case DEC_CBZ: case DEC_CBNZ: case DEC_TRAP:
          case DEC_ADD_IMM: case DEC_ADD_REG: case DEC_ADD_EXT: case DEC_SUB_IMM:
          case DEC_SUB_REG: case DEC_LOGIC_IMM: case DEC_LOGIC_REG: case DEC_UBFM:
          case DEC_MOVZ: case DEC_MOVK: case DEC_ADRP: case DEC_LDP:
          case DEC_MEM_STORE: case DEC_MEM_LOAD: break;
          default: return kNoVal;
        }
        const bool writeback = op.addr_mode == ADDR_PRE_INDEX || op.addr_mode == ADDR_POST_INDEX;
        if ((op.rd >= 19u && op.rd <= 21u) || op.rm == 19u || op.rm == 21u ||
            (op.kind == DEC_LDP && op.rm == 20u) || op.rn == 19u || op.rn == 21u ||
            (op.rn == 20u && writeback)) return kNoVal;
      }
      if (transfer->save != save || transfer->allocation != producer ||
          transfer->notification != signal || transfer->restore != restore ||
          setup_calls != 3u || save == kNoVal || save >= restore - 1u ||
          fn.insn_to_blk[save] >= fn.num_blocks || fn.insn_to_blk[restore - 1u] >= fn.num_blocks ||
          !fn.dominates(fn.insn_to_blk[save], fn.insn_to_blk[restore - 1u])) return kNoVal;
      return notify;
    }();
    const bool outgoing_error = outgoing_error_id != kNoVal;
    // #10016, test_nullable_receiver_dispatch (72). A null member
    // returns X0=0 before frame allocation. Otherwise the sole BLR supplies
    // both result banks. The SSA result selects X0, while the entry/call
    // snapshots retain X1 and Q0..Q3. Require a single conditional split,
    // an indirect call immediately before teardown, and a common RET.
    const auto nullable_dispatch_start = [&]() -> uint32_t {
      if (!allow_joined_without_gap || k != 1u || non_trap_calls != 1u ||
          fn.num_blocks != 3u || !fn.blk_end || fn.blk_end[0] < 2u ||
          fn.blk_end[0] + 7u >= fn.word_count) return 0u;
      const uint32_t end = fn.blk_end[0];
      const auto& test = fn.dec[end - 1u];
      const auto& field = fn.dec[end - 2u];
      const auto& call = fn.dec[fn.word_count - 4u];
      if (test.kind != DEC_CBZ || test.rd || test.width != 64u ||
          test.target_idx != fn.word_count - 1u ||
          fn.dec[test.target_idx].kind != DEC_RET || fn.dec[test.target_idx].rn != 30u ||
          field.kind != DEC_MEM_LOAD || field.rn || field.rd || field.flags ||
          field.width != 64u || field.addr_mode != ADDR_UNSIGNED_OFFSET ||
          fn.dec[end].kind != DEC_SP_ADD_IMM || fn.dec[end].imm_s >= 0 ||
          call.kind != DEC_BLR || call.rn != 8u ||
          fn.insts[sites[0].call_inst_id].op != OP_ICALL ||
          fn.insts[sites[0].call_inst_id].pc != call.pc) return 0u;
      // The prefix may clear an object flag but may not alter argument
      // registers, access the stack or change control flow before the test.
      uint32_t defined = 1u;
      for (uint32_t i = 0; i + 2u < end; ++i) {
        const auto& d = fn.dec[i];
        if (d.flags || d.addr_mode != ADDR_UNSIGNED_OFFSET || d.rn >= 16u ||
            !(defined & (1u << d.rn))) return 0u;
        if (d.kind == DEC_MEM_LOAD && d.width == 64u && d.rd >= 8u && d.rd <= 15u)
          defined |= 1u << d.rd;
        else if (d.kind != DEC_MEM_STORE || d.rd != 31u || d.aux != 1u)
          return 0u;
      }
      return end;
    }();
    // #10016 (1520), test_receiver_record_tail. A Swift partial-apply
    // thunk copies a non-vector-sized record before BLR. Recognize a
    // complete sequence of aligned pairs plus a final overlapping Q copy.
    // Match sources to destinations even when the pairs are reordered.
    // The overlap proves the extent of the last partial vector. A bare
    // aligned pair does not establish this calling pattern.
    const bool receiver_copy = [&]() {
      if (!allow_joined_without_gap || k != 1u || non_trap_calls != 1u ||
          fn.num_blocks != 1u || fn.word_count < 15u || fn.ret_is_fp || fn.hfa_count)
        return false;
      const auto* d = fn.dec;
      const uint32_t call_idx = fn.word_count - 5u;
      const uint32_t id = sites[0].call_inst_id;
      const auto* snap = scratch.call_snap_by_inst[id];
      if (!snap || fn.insts[id].op != OP_ICALL || d[call_idx].kind != DEC_BLR ||
          d[call_idx].rn != 8u || d[call_idx].pc != fn.insts[id].pc ||
          d[call_idx - 1u].kind != DEC_ADD_IMM || d[call_idx - 1u].width != 64u ||
          d[call_idx - 1u].rd || d[call_idx - 1u].rn != 31u || d[call_idx - 1u].imm_u ||
          d[fn.word_count - 1u].kind != DEC_RET || d[fn.word_count - 1u].rn != 30u ||
          d[0].kind != DEC_SP_ADD_IMM || d[0].imm_s >= 0 ||
          d[1].kind != DEC_STP || d[1].rd != 20u || d[1].rm != 19u ||
          d[2].kind != DEC_STP || d[3].kind != DEC_FP_FROM_SP ||
          d[4].kind != DEC_LDP || d[4].width != 64u || d[4].flags || d[4].subop ||
          d[4].rn != 20u || d[4].rd != 8u || d[4].rm != 20u || d[4].imm_s < 0 ||
          d[4].addr_mode != ADDR_SIGNED_OFFSET)
        return false;
      // LDUR has a signed nine-bit offset. The final Q ends within
      // the last aligned slot below the saved GP pair.
      const int64_t bytes = -d[0].imm_s - 32;
      if (bytes < 48 || bytes > 272 || bytes % 32 != 16 || d[1].imm_s != bytes ||
          (call_idx - 6u) % 2u) return false;
      const uint32_t pairs = static_cast<uint32_t>(bytes / 32);
      uint32_t covered = 0u;
      bool tail = false;
      for (uint32_t i = 5u; i < call_idx - 1u; i += 2u) {
        const auto& ld = d[i];
        const auto& st = d[i + 1u];
        if (ld.width != 128u || st.width != 128u || ld.flags != DEC_FLAG_FP_SIMD ||
            st.flags != DEC_FLAG_FP_SIMD || ld.rn != 0u || st.rn != 31u ||
            ld.rd > 1u || ld.rd != st.rd || ld.imm_s != st.imm_s) return false;
        if (ld.kind == DEC_LDP && st.kind == DEC_STP && !ld.subop && !st.subop &&
            ld.addr_mode == ADDR_SIGNED_OFFSET && st.addr_mode == ADDR_SIGNED_OFFSET &&
            ld.rm == 1u - ld.rd && st.rm == ld.rm && ld.imm_s >= 0 &&
            ld.imm_s % 32 == 0 && ld.imm_s / 32 < pairs) {
          const uint32_t bit = 1u << (ld.imm_s / 32);
          if (covered & bit) return false;
          covered |= bit;
        } else if (!tail && ld.kind == DEC_MEM_LOAD && st.kind == DEC_MEM_STORE &&
                   ld.addr_mode == ADDR_UNSCALED && st.addr_mode == ADDR_UNSCALED &&
                   ld.imm_s > bytes - 32 && ld.imm_s < bytes - 16) {
          tail = true;
        } else return false;
      }
      if (!tail || covered != (1u << pairs) - 1u || snap->gp[0] != snap->sp ||
          snap->gp[8] >= id || snap->gp[20] >= id || fn.insts[id].src0 != snap->gp[8])
        return false;
      // Both halves are the same LDP, not a receiver computed from
      // scratch values at the BLR. DCE must keep the second load too.
      auto paired_load = [&](uint32_t reg) {
        const auto& load = fn.insts[snap->gp[reg]];
        return load.op == OP_MEM_LOAD && load.pc == d[4].pc && load.width == 64u &&
               load.mem_bytes == 8u && load.reg_class == REG_CLASS_GP;
      };
      return snap->gp[8] != snap->gp[20] && paired_load(8u) && paired_load(20u);
    }();
    if (non_trap_calls < (cursor_loop ? 1u : 2u) && !nullable_dispatch_start && !receiver_copy) return 0u;
    const auto& sp = scratch.sp_table;
    bool has_unresolved_gap = false;
    for (uint32_t c = 0u; c < k; ++c) {
      const auto& st = sites[c];
      bool has_vec_call_arg = false;
      if (st.indirect_result_unknown && !st.capture_call_outputs && !st.frame_step &&
          st.indirect_result_offset < 0 && st.call_inst_id < fn.num_insts) {
        const auto& ci = fn.insts[st.call_inst_id];
        if (ci.call_arg_cnt && fn.call_args &&
            ci.call_arg_off <= fn.num_call_args &&
            ci.call_arg_cnt <= fn.num_call_args - ci.call_arg_off) {
          for (uint32_t a = 0u; a < ci.call_arg_cnt; ++a) {
            const uint32_t aid = fn.call_args[ci.call_arg_off + a];
            if (aid < fn.num_insts && fn.insts[aid].reg_class == REG_CLASS_VEC) {
              has_vec_call_arg = true;
              break;
            }
          }
        } else {
          const uint32_t inline_args[] = {ci.src0, ci.src1, ci.src2};
          const uint32_t start = (ci.op == OP_ICALL || (ci.op == OP_TAILCALL && ci.subop == 1u)) ? 1u : 0u;
          for (uint32_t a = start; a < 3u; ++a) {
            const uint32_t aid = inline_args[a];
            if (aid != kNoVal && aid < fn.num_insts && fn.insts[aid].reg_class == REG_CLASS_VEC) {
              has_vec_call_arg = true;
              break;
            }
          }
        }
      }
      if ((st.unprototyped_stack_args_unknown && (!st.outgoing_frame_bytes || d1_site[c]) && !st.frame_step) ||
          (st.capture_call_outputs && st.captured_x8 == SsaCallSite::CapturedX8::Unresolved) ||
          (st.indirect_result_unknown && !st.capture_call_outputs && !st.frame_step &&
           ((has_vec_call_arg && !st.vector_bank_inout) ||
            (!st.pass_entry_vectors &&
             (st.vector_bank_inout || st.indirect_result_offset >= 0 ||
              (st.call_inst_id < fn.num_insts && fn.insts[st.call_inst_id].use_count > 0u)))))) {
        has_unresolved_gap = true;
        break;
      }
    }
    // #10016 (R13 Agent F): Support both single-step `sub sp, sp, #fsize` and
    // canonical Clang split pre-indexed large-frame prologues:
    //   stp rA, rB, [sp, #-save_bytes]!
    //   stp ..., [sp, #16..#(save_bytes-16)]  (ending in x29, x30)
    //   [add x29, sp, #(save_bytes-16)]
    //   sub sp, sp, #local_bytes
    // with fsize = save_bytes + local_bytes <= 4080 (16-byte aligned).
    // #10016 (R16 Role R, test_joined_call_results_r16_r_early_ret):
    // For post-join fallback, admit a shrink-wrapped pre-prologue guard prefix
    // of read-only scratch loads (x8..x15 from x0..x15, non-FP, non-SP) and
    // conditional branches targeting a bare DEC_RET directly (no SP/memory/reg
    // side effects).
    uint32_t prol_start = 0u;
    if (nullable_dispatch_start) {
      prol_start = nullable_dispatch_start;
    } else if (allow_joined_without_gap &&
        !(fn.dec[0].kind == DEC_SP_ADD_IMM && fn.dec[0].imm_s < 0) &&
        !(fn.dec[0].kind == DEC_STP && fn.dec[0].subop == 1u && fn.dec[0].rn == 31u)) {
      bool saw_early_br = false;
      while (prol_start < fn.word_count && prol_start < 32u) {
        const auto& d = fn.dec[prol_start];
        if (d.kind == DEC_MEM_LOAD) {
          const bool ok_mode = (d.addr_mode == ADDR_UNSIGNED_OFFSET || d.addr_mode == ADDR_UNSCALED);
          if (d.flags || !ok_mode || d.rn >= 16u || d.rd < 8u || d.rd > 15u) break;
          ++prol_start;
          continue;
        }
        if (d.kind == DEC_CBZ || d.kind == DEC_CBNZ || d.kind == DEC_TBZ || d.kind == DEC_TBNZ) {
          if (d.rd >= 16u || d.target_idx >= fn.word_count ||
              fn.dec[d.target_idx].kind != DEC_RET || fn.dec[d.target_idx].rn != 30u) break;
          saw_early_br = true;
          ++prol_start;
          continue;
        }
        break;
      }
      if (!saw_early_br || prol_start >= fn.word_count) prol_start = 0u;
    }
    bool is_split_prol = false;
    int64_t base = 0;
    int64_t fsize = 0;
    int64_t local_bytes = 0;
    uint8_t all_pairs[10][2]{};
    uint16_t all_pair_offs[10]{};
    bool all_pair_is_fp[10]{};
    uint32_t total_pairs = 0u;
    // #10016 (R16 Role D): Apple/LLVM odd-GP + swifterror split-pair prologue:
    //   str xA, [sp, #off] (or pre-indexed [sp, #-split_save]!) + stp ... + stp x29, x30
    //   + add x29, sp, #... [+ sub sp, sp, #...] + stur xB, [x29, #-(save_bytes - 24)]
    // which occupies the exact same 16-byte slot as `stp xA, xB, [x29, #-(save_bytes - 16)]`.
    bool has_split_str_stur = false;
    bool split_base_save = false;
    bool odd_error_frame = false;
    bool dual_error = false;
    bool mixed_receiver = false;
    uint64_t mixed_reload_pc = 0u;
    auto mixed_slot = [](const DecInsn& d, DecKind kind, uint32_t reg, int64_t off, bool fp) {
      return d.kind == kind && d.width == 64u && d.rd == reg && d.rn == 31u &&
          d.addr_mode == ADDR_UNSIGNED_OFFSET && d.flags == (fp ? DEC_FLAG_FP_SIMD : 0u) &&
          d.imm_s == off;
    };
    uint32_t dual_exit = 0u;
    auto is_gp_move = [](const auto& d, uint32_t dst, uint32_t src) {
      return d.kind == DEC_LOGIC_REG && d.width == 64u && !d.flags &&
          d.subop == 4u && !d.aux && d.rn == 31u && d.rd == dst && d.rm == src;
    };
    uint64_t notify_pc = 0u;
    uint64_t split_stur_pc = 0ULL;
    int64_t split_stur_fp_off = 0;
    uint8_t split_str_reg = 0u, split_stur_reg = 0u;
    // #10016, test_preserved_error_carrier (1530). Some two-BL adapters
    // park incoming X21 in a saved GP and a scalar argument in a saved D.
    // There is no local/outgoing stack data. Save the carrier and X21
    // directly as a GP pair instead, using the carrier as the scalar spill.
    // Never touch D8..D15. X21 must remain live between calls and be
    // restored from its private slot on return. Prove both halves of the
    // frame and forbid all body memory accesses and unmodelled transfers.
    const auto context_carrier = [&]() -> uint8_t {
      if (!allow_joined_without_gap || fn.num_blocks != 1u || k != 2u ||
          non_trap_calls != 2u || fn.word_count < 14u || prol_start) return 0u;
      const auto* d = fn.dec;
      const uint32_t end = fn.word_count;
      const uint8_t gp = d[1].rd, fp = d[0].rd;
      if (gp < 19u || gp > 28u || gp == 20u || gp == 21u || gp == 22u ||
          fp < 8u || fp > 15u) return 0u;
      auto slot = [](const DecInsn& x, DecKind kind, unsigned flags, uint8_t reg,
                     unsigned mode, int off) {
        return x.kind == kind && x.width == 64u && x.flags == flags && !x.subop &&
            x.rn == 31u && x.rd == reg && x.addr_mode == mode && x.imm_s == off;
      };
      auto move = [](const DecInsn& x, uint8_t dst, uint8_t src) {
        return x.kind == DEC_LOGIC_REG && x.subop == (1u << 2) && !x.flags &&
            x.width == 64u && x.rd == dst && x.rn == 31u && x.rm == src && !x.aux;
      };
      auto scalar = [](const DecInsn& x, uint8_t dst, uint8_t src) {
        return x.kind == DEC_FP_MOV && x.flags == DEC_FLAG_FP_SIMD && !x.subop &&
            x.width == 32u && x.rd == dst && x.rn == src;
      };
      if (!slot(d[0], DEC_MEM_STORE, DEC_FLAG_FP_SIMD, fp, ADDR_PRE_INDEX, -32) ||
          !slot(d[1], DEC_MEM_STORE, 0u, gp, ADDR_UNSIGNED_OFFSET, 8) ||
          !slot(d[2], DEC_STP, 0u, 29u, ADDR_SIGNED_OFFSET, 16) || d[2].rm != 30u ||
          d[3].kind != DEC_FP_FROM_SP || d[3].imm_s != 16 ||
          !move(d[4], gp, 21u) || !scalar(d[5], fp, 0u) ||
          d[end - 8u].kind != DEC_BL || !scalar(d[end - 7u], 0u, fp) ||
          d[end - 6u].kind != DEC_BL || !move(d[end - 5u], 21u, gp) ||
          !slot(d[end - 4u], DEC_LDP, 0u, 29u, ADDR_SIGNED_OFFSET, 16) ||
          d[end - 4u].rm != 30u ||
          !slot(d[end - 3u], DEC_MEM_LOAD, 0u, gp, ADDR_UNSIGNED_OFFSET, 8) ||
          !slot(d[end - 2u], DEC_MEM_LOAD, DEC_FLAG_FP_SIMD, fp, ADDR_POST_INDEX, 32) ||
          d[end - 1u].kind != DEC_RET || d[end - 1u].rn != 30u) return 0u;
      bool have_tmp = false;
      for (uint32_t j = 6u; j < end - 8u; ++j) {
        const auto& x = d[j];
        if (x.kind == DEC_MOVZ && x.width == 32u && x.rd == 8u) {
          have_tmp = true;
          continue;
        }
        if (!have_tmp) return 0u;
        if (x.kind == DEC_BFM && x.width == 32u && x.rd == 8u && x.rn == 0u) continue;
        if (!move(x, 0u, 8u)) return 0u;
      }
      return gp;
    }();
    if (context_carrier) {
      is_split_prol = true;
      base = -32; fsize = 32; total_pairs = 2u;
      all_pairs[0][0] = context_carrier; all_pairs[0][1] = 21u;
      all_pairs[1][0] = 29u; all_pairs[1][1] = 30u;
      all_pair_offs[1] = 16u;
    } else if (fn.dec[prol_start].kind == DEC_SP_ADD_IMM && fn.dec[prol_start].imm_s < 0) {
      base = fn.dec[prol_start].imm_s;
      fsize = -base;
      if (fsize < 32 || fsize > 4080 || (fsize % 16) != 0) return 0u;
      uint32_t stp_start = prol_start + 1u;
      // #10016, test_resume_two_error_checks. STP XZR,Xn,[SP,#8]
      // zeros a local output and saves Xn at +16. Reserve a bank lane
      // beside Xn without touching the padding at +24. Accept only after
      // the paired error transfers and lone LDR restore are proven below.
      const auto& first_save = fn.dec[stp_start];
      // #10016, test_resume_mixed_receiver. Two STRs fill a full save
      // pair. The register bank uses X28 and X21 for the entry and
      // current error respectively. The physical save stays D8/X28.
      if (!prol_start && k >= 3u && fn.word_count > 3u &&
          first_save.imm_s >= 96 && first_save.imm_s <= fsize - 32 &&
          mixed_slot(first_save, DEC_MEM_STORE, 8u, first_save.imm_s, true) &&
          mixed_slot(fn.dec[2], DEC_MEM_STORE, 28u, first_save.imm_s + 8, false)) {
        mixed_receiver = true;
        all_pairs[0][0] = 28u;
        all_pairs[0][1] = 21u;
        all_pair_offs[0] = static_cast<uint16_t>(first_save.imm_s);
        total_pairs = 1u;
        stp_start = 3u;
      }
      if (!prol_start && k >= 3u && first_save.kind == DEC_STP &&
          !first_save.subop && !first_save.flags && first_save.width == 64u &&
          first_save.addr_mode == ADDR_SIGNED_OFFSET && first_save.rn == 31u &&
          first_save.rd == 31u && first_save.rm >= 22u && first_save.rm < 28u &&
          first_save.imm_s == 8) {
        dual_error = true;
        all_pairs[0][0] = first_save.rm;
        all_pairs[0][1] = 28u;
        all_pair_offs[0] = 16u;
        total_pairs = 1u;
        ++stp_start;
      }
      if (prol_start + 4u <= fn.word_count && fn.dec[prol_start + 1u].kind == DEC_MEM_STORE &&
          !fn.dec[prol_start + 1u].flags && fn.dec[prol_start + 1u].width == 64u &&
          fn.dec[prol_start + 1u].rn == 31u &&
          fn.dec[prol_start + 1u].addr_mode == ADDR_UNSIGNED_OFFSET &&
          fn.dec[prol_start + 1u].rd >= 19u && fn.dec[prol_start + 1u].rd <= 28u &&
          fn.dec[prol_start + 1u].imm_s >= 0 && fn.dec[prol_start + 1u].imm_s <= fsize - 32 &&
          (fn.dec[prol_start + 1u].imm_s % 16) == 0) {
        has_split_str_stur = true;
        split_str_reg = static_cast<uint8_t>(fn.dec[prol_start + 1u].rd);
        all_pairs[0][0] = split_str_reg;
        all_pair_offs[0] = static_cast<uint16_t>(fn.dec[prol_start + 1u].imm_s);
        all_pair_is_fp[0] = false;
        total_pairs = 1u;
        stp_start = prol_start + 2u;
      }
      // Parse contiguous 64-bit FP (d8..d15) + GP (x19..x28) STP prologue ending with stp x29, x30, [sp, #(fsize-16)].
      for (uint32_t i = stp_start; i < fn.word_count && total_pairs < 10u; ++i) {
        const auto& d = fn.dec[i];
        // #10016, test_resume_split_base_save. A D-register pair
        // precedes an odd GP save. Its partner is parked at SP+0 after
        // the frame record. Pair them in the bank only, keeping both
        // physical saves and unwind offsets at their original locations.
        if (!prol_start && total_pairs == 1u && all_pair_is_fp[0] &&
            all_pair_offs[0] == 16u && d.kind == DEC_MEM_STORE && !d.flags &&
            d.width == 64u && d.rn == 31u && d.addr_mode == ADDR_UNSIGNED_OFFSET &&
            d.imm_s == 32 && d.rd >= 19u && d.rd <= 28u && d.rd != 21u) {
          split_base_save = true;
          all_pairs[1][0] = static_cast<uint8_t>(d.rd);
          all_pairs[1][1] = 21u;
          all_pair_offs[1] = 32u;
          ++total_pairs;
          continue;
        }
        if (d.kind == DEC_STP && !d.subop && d.rn == 31u &&
            d.addr_mode != ADDR_PRE_INDEX && d.addr_mode != ADDR_POST_INDEX) {
          const bool is_fp = (d.flags & DEC_FLAG_FP_SIMD) != 0u;
          if ((!is_fp && d.flags != 0u) || (is_fp && d.flags != DEC_FLAG_FP_SIMD)) return 0u;
          if (d.width != 64u || d.imm_s < 0 || d.imm_s > fsize - 16) return 0u;
          all_pairs[total_pairs][0] = static_cast<uint8_t>(d.rd);
          all_pairs[total_pairs][1] = static_cast<uint8_t>(d.rm);
          all_pair_offs[total_pairs] = static_cast<uint16_t>(d.imm_s);
          all_pair_is_fp[total_pairs] = is_fp;
          ++total_pairs;
          continue;
        }
        break;
      }
      if (total_pairs == 0u || all_pair_is_fp[total_pairs - 1u] ||
          all_pairs[total_pairs - 1u][0] != 29u ||
          all_pairs[total_pairs - 1u][1] != 30u ||
          all_pair_offs[total_pairs - 1u] != static_cast<uint16_t>(fsize - 16)) return 0u;
      if (split_base_save) {
        const uint32_t fp = total_pairs + 1u;
        if (fp + 1u >= fn.word_count || fn.dec[fp].kind != DEC_FP_FROM_SP ||
            fn.dec[fp].imm_s != fsize - 16 || !fn.blk_start || !fn.num_blocks ||
            fsize != (total_pairs + 1u) * 16 || scratch.guard_store >= fn.num_insts)
          return 0u;
        const auto& guard = fn.insts[scratch.guard_store];
        if (!sp.has_offset(guard.src0) || sp.offset_of(guard.src0) != base + 8 ||
            guard.mem_bytes != 8u) return 0u;
        const auto& save = fn.dec[fp + 1u];
        if (save.kind != DEC_MEM_STORE || save.flags || save.width != 64u ||
            save.addr_mode != ADDR_UNSIGNED_OFFSET || save.rn != 31u || save.rd != 21u ||
            save.imm_s) return 0u;
        for (uint32_t b = 1u; b < fn.num_blocks; ++b)
          if (fn.blk_start[b] <= fp + 1u) return 0u;
        // X21 must only be saved and restored here. A physical Swift
        // error channel requires a separate proof. Reserve SP+0 even
        // when an intervening write looks like another prologue spill.
        uint32_t ret = 0u;
        for (uint32_t i = fp + 2u; i < fn.word_count; ++i) {
          if (fn.dec[i].kind != DEC_RET) continue;
          if (ret || i <= fp + total_pairs + 3u || fn.dec[i].rn != 30u) return 0u;
          ret = i;
        }
        if (!ret) return 0u;
        for (uint32_t i = fp + 2u; i < fn.word_count; ++i) {
          if (i == ret - total_pairs - 2u) { i = ret; continue; }
          const auto& x = fn.dec[i];
          if (x.rd == 21u || x.rn == 21u || x.rm == 21u ||
              x.kind == DEC_SP_ADD_IMM || x.kind == DEC_FP_FROM_SP ||
              (x.flags & DEC_FLAG_USES_SP)) return 0u;
        }
        split_stur_pc = save.pc;
      }
      if (has_split_str_stur) {
        const uint32_t fp_idx = prol_start + 1u + total_pairs;
        const uint32_t stur_idx = fp_idx + 1u;
        const int64_t exp_stur_off = -(static_cast<int64_t>(total_pairs) * 16 - 24);
        if (total_pairs < 2u || stur_idx >= fn.word_count ||
            fn.dec[fp_idx].kind != DEC_FP_FROM_SP || fn.dec[fp_idx].imm_s != fsize - 16) return 0u;
        const auto& st = fn.dec[stur_idx];
        if (st.kind != DEC_MEM_STORE || st.flags != 0u || st.width != 64u || st.rn != 29u ||
            st.addr_mode != ADDR_UNSCALED || st.rd < 19u || st.rd > 28u ||
            st.rd == split_str_reg || st.imm_s != exp_stur_off) return 0u;
        split_stur_reg = static_cast<uint8_t>(st.rd);
        split_stur_pc = st.pc;
        split_stur_fp_off = st.imm_s;
        all_pairs[0][1] = split_stur_reg;
      }
    } else if ((fn.dec[prol_start].kind == DEC_STP && fn.dec[prol_start].subop == 1u &&
                fn.dec[prol_start].rn == 31u &&
                fn.dec[prol_start].addr_mode == ADDR_PRE_INDEX && fn.dec[prol_start].width == 64u &&
                fn.dec[prol_start].imm_s < 0 && (-fn.dec[prol_start].imm_s) <= 160 &&
                ((-fn.dec[prol_start].imm_s) % 16) == 0) ||
               (fn.dec[prol_start].kind == DEC_MEM_STORE && !fn.dec[prol_start].flags &&
                fn.dec[prol_start].width == 64u && fn.dec[prol_start].rn == 31u &&
                fn.dec[prol_start].addr_mode == ADDR_PRE_INDEX &&
                fn.dec[prol_start].rd >= 19u && fn.dec[prol_start].rd <= 28u &&
                fn.dec[prol_start].imm_s < 0 && (-fn.dec[prol_start].imm_s) >= 32 &&
                (-fn.dec[prol_start].imm_s) <= 160 && ((-fn.dec[prol_start].imm_s) % 16) == 0)) {
      is_split_prol = true;
      const int64_t split_save = -fn.dec[prol_start].imm_s;
      if (fn.dec[prol_start].kind == DEC_MEM_STORE) {
        has_split_str_stur = true;
        split_str_reg = static_cast<uint8_t>(fn.dec[prol_start].rd);
        all_pairs[0][0] = split_str_reg;
        all_pair_offs[0] = 0u;
        all_pair_is_fp[0] = false;
      } else {
        const bool is_fp0 = (fn.dec[prol_start].flags & DEC_FLAG_FP_SIMD) != 0u;
        if ((!is_fp0 && fn.dec[prol_start].flags != 0u) ||
            (is_fp0 && fn.dec[prol_start].flags != DEC_FLAG_FP_SIMD)) return 0u;
        all_pairs[0][0] = static_cast<uint8_t>(fn.dec[prol_start].rd);
        all_pairs[0][1] = static_cast<uint8_t>(fn.dec[prol_start].rm);
        all_pair_offs[0] = 0u;
        all_pair_is_fp[0] = is_fp0;
      }
      total_pairs = 1u;
      for (uint32_t i = prol_start + 1u; i < fn.word_count && total_pairs < 10u; ++i) {
        const auto& d = fn.dec[i];
        if (d.kind == DEC_STP && !d.subop && d.rn == 31u &&
            d.addr_mode != ADDR_PRE_INDEX && d.addr_mode != ADDR_POST_INDEX) {
          const bool is_fp = (d.flags & DEC_FLAG_FP_SIMD) != 0u;
          if ((!is_fp && d.flags != 0u) || (is_fp && d.flags != DEC_FLAG_FP_SIMD)) return 0u;
          if (d.width != 64u || d.imm_s < 0 || d.imm_s > split_save - 16) return 0u;
          all_pairs[total_pairs][0] = static_cast<uint8_t>(d.rd);
          all_pairs[total_pairs][1] = static_cast<uint8_t>(d.rm);
          all_pair_offs[total_pairs] = static_cast<uint16_t>(d.imm_s);
          all_pair_is_fp[total_pairs] = is_fp;
          ++total_pairs;
          continue;
        }
        break;
      }
      if (static_cast<int64_t>(total_pairs) * 16 != split_save ||
          all_pair_is_fp[total_pairs - 1u] ||
          all_pairs[total_pairs - 1u][0] != 29u ||
          all_pairs[total_pairs - 1u][1] != 30u ||
          all_pair_offs[total_pairs - 1u] != static_cast<uint16_t>(split_save - 16)) return 0u;
      uint32_t next_idx = prol_start + total_pairs;
      bool saw_fp_from_sp = false;
      if (next_idx < fn.word_count && fn.dec[next_idx].kind == DEC_FP_FROM_SP &&
          fn.dec[next_idx].imm_s == split_save - 16) {
        saw_fp_from_sp = true;
        ++next_idx;
      }
      // #10016 (R14 Agent H4 / R16 Role D): Support save-only pre-indexed prologues
      // (local_bytes == 0 for post-join fallback), 1-insn sub sp, and canonical 2-insn
      // large-frame sub sp (lsl #12 + low imm) up to 65520 bytes (uint16_t offset limit).
      bool is_two_insn_sub_sp = false;
      if (next_idx < fn.word_count && fn.dec[next_idx].kind == DEC_SP_ADD_IMM &&
          fn.dec[next_idx].imm_s < 0) {
        const int64_t sub1 = -fn.dec[next_idx].imm_s;
        local_bytes = sub1;
        ++next_idx;
        if (next_idx < fn.word_count && fn.dec[next_idx].kind == DEC_SP_ADD_IMM &&
            fn.dec[next_idx].imm_s < 0) {
          const int64_t sub2 = -fn.dec[next_idx].imm_s;
          if (sub1 >= 4096 && (sub1 % 4096) == 0 && sub2 > 0 && sub2 < 4096) {
            local_bytes += sub2;
            is_two_insn_sub_sp = true;
            ++next_idx;
          }
        }
        if (local_bytes <= 0 || (local_bytes % 16) != 0) return 0u;
      } else if (allow_joined_without_gap || outgoing_error) {
        local_bytes = 0;
      } else {
        return 0u;
      }
      // #10016, test_resume_swift_error_carrier. An unpaired X19
      // protects the incoming error, and SP+8 is a real local. One arm
      // allocates an error in X0, stores a Q payload through X1, then
      // passes the error in X19 and X21 to a final notification call.
      // X20 must stay a read-only incoming receiver on every path.
      auto verify_allocated_error = [&]() -> uint64_t {
        if (!has_split_str_stur || !allow_joined_without_gap || prol_start || local_bytes ||
            !saw_fp_from_sp || total_pairs != 2u || split_str_reg != 19u ||
            fn.word_count <= next_idx + 7u || fn.dec[fn.word_count - 1u].kind != DEC_RET) return 0u;
        const uint32_t restore = fn.word_count - 4u;
        const auto& store = fn.dec[restore - 3u];
        const auto& arg = fn.dec[restore - 2u];
        if (!is_gp_move(fn.dec[next_idx], 19u, 21u) || !is_gp_move(fn.dec[restore], 21u, 19u) ||
            store.kind != DEC_MEM_STORE || store.flags || store.width != 64u ||
            store.addr_mode != ADDR_UNSIGNED_OFFSET || store.rn != 31u || store.imm_s != 8 ||
            store.rd >= 16u || arg.kind != DEC_ADD_IMM || arg.rn != 31u ||
            arg.rd != 0u || arg.width != 64u || arg.imm_u != 8u ||
            fn.dec[restore - 1u].kind != DEC_BL) return 0u;
        uint32_t notify = 0u;
        bool receiver = false;
        for (uint32_t i = next_idx + 1u; i < restore - 3u; ++i) {
          const auto& d = fn.dec[i];
          if (is_gp_move(d, 19u, 0u)) {
            if (notify || i + 6u >= restore - 3u || fn.dec[i - 1u].kind != DEC_BL) return 0u;
            const auto& page = fn.dec[i + 1u];
            const auto& load = fn.dec[i + 2u];
            const auto& copy = fn.dec[i + 3u];
            if (page.kind != DEC_ADRP || page.rd < 8u || page.rd >= 16u ||
                load.kind != DEC_MEM_LOAD || load.flags != DEC_FLAG_FP_SIMD ||
                load.width != 128u || load.addr_mode != ADDR_UNSIGNED_OFFSET ||
                load.rd != 0u || load.rn != page.rd ||
                copy.kind != DEC_MEM_STORE || copy.flags != DEC_FLAG_FP_SIMD ||
                copy.width != 128u || copy.addr_mode != ADDR_UNSIGNED_OFFSET ||
                copy.rn != 1u || copy.rd != 0u || copy.imm_s ||
                !is_gp_move(fn.dec[i + 4u], 21u, 0u) || fn.dec[i + 5u].kind != DEC_BL ||
                fn.dec[i + 6u].kind != DEC_B || fn.dec[i + 6u].target_idx != restore) return 0u;
            notify = i + 5u;
            i += 6u;
            continue;
          }
          if ((d.flags & DEC_FLAG_USES_SP) || d.addr_mode == ADDR_PRE_INDEX ||
              d.addr_mode == ADDR_POST_INDEX || d.rd == 29u || d.rn == 29u || d.rm == 29u ||
              (d.rd >= 19u && d.rd <= 28u) || (d.rm >= 19u && d.rm <= 28u)) return 0u;
          if (d.rn == 20u && d.kind == DEC_MEM_LOAD) receiver = true;
          else if (d.rn >= 19u && d.rn <= 28u) return 0u;
          switch (d.kind) {
            case DEC_CBZ: case DEC_CBNZ: case DEC_B_COND:
              if (d.target_idx <= next_idx || d.target_idx > restore - 3u) return 0u;
              break;
            case DEC_MEM_LOAD:
              if (d.rn == 31u) return 0u;
              break;
            case DEC_BL: case DEC_ADRP: case DEC_ADD_IMM: case DEC_ADD_REG:
            case DEC_ADD_EXT: case DEC_SUB_REG: case DEC_MOVZ: case DEC_MOVN:
            case DEC_MOVK: case DEC_LOGIC_REG: case DEC_LOGIC_IMM: case DEC_UBFM:
            case DEC_BFM: case DEC_BITOP: case DEC_COND_SEL: case DEC_SHIFTV:
              break;
            default: return 0u;
          }
        }
        if (!notify || !receiver || !fn.blk_start) return 0u;
        for (uint32_t b = 0; b < fn.num_blocks; ++b)
          if (fn.blk_start[b] >= notify - 5u && fn.blk_start[b] <= notify + 1u) return 0u;
        return fn.dec[notify].pc;
      };
      notify_pc = verify_allocated_error();
      if (notify_pc) {
        has_split_str_stur = false;
        // This is a bank pair only. The entry/exit assembly transfers
        // X19 alone to the frame and the C body reads X20 from the bank.
        all_pairs[0][1] = 20u;
      }
      // #10016, test_resume_swift_error_carrier. A save-only frame
      // starting with STR can have an unused half-slot at SP+8. Pair it
      // with X28 only when the later carrier proof excludes every use
      // of SP, FP and X28 in the body. The printer reserves this lane.
      if (has_split_str_stur && allow_joined_without_gap && k == 2u &&
          !local_bytes && saw_fp_from_sp && next_idx < fn.word_count &&
          fn.dec[next_idx].kind == DEC_LOGIC_REG && fn.dec[next_idx].rm == 21u &&
          split_str_reg != 20u && split_str_reg != 21u && split_str_reg != 28u) {
        odd_error_frame = true;
        has_split_str_stur = false;
        all_pairs[0][1] = 28u;
      }
      if (has_split_str_stur) {
        const int64_t exp_stur_off = -(split_save - 24);
        if (!saw_fp_from_sp || total_pairs < 2u || next_idx >= fn.word_count) return 0u;
        const auto& st = fn.dec[next_idx];
        if (st.kind != DEC_MEM_STORE || st.flags != 0u || st.width != 64u || st.rn != 29u ||
            st.addr_mode != ADDR_UNSCALED || st.rd < 19u || st.rd > 28u ||
            st.rd == split_str_reg || st.imm_s != exp_stur_off) return 0u;
        split_stur_reg = static_cast<uint8_t>(st.rd);
        split_stur_pc = st.pc;
        split_stur_fp_off = st.imm_s;
        all_pairs[0][1] = split_stur_reg;
      }
      fsize = split_save + local_bytes;
      const int64_t max_fsize = is_two_insn_sub_sp ? 65520 : 4080;
      if (fsize < 32 || fsize > max_fsize || (fsize % 16) != 0) return 0u;
      base = -fsize;
      for (uint32_t p = 0u; p < total_pairs; ++p) {
        all_pair_offs[p] = static_cast<uint16_t>(all_pair_offs[p] + local_bytes);
      }
    } else {
      return 0u;
    }
    const int64_t save_bytes = static_cast<int64_t>(total_pairs) * 16;
    if (fsize < save_bytes || (!allow_joined_without_gap && !outgoing_error && fsize == save_bytes)) return 0u;
    uint8_t pairs[5][2]{};
    uint16_t pair_offs[5]{};
    uint32_t gp_pairs = 0u;
    uint8_t fp_pairs[4][2]{};
    uint16_t fp_pair_offs[4]{};
    uint32_t fp_pair_count = 0u;
    uint32_t seen_saved_regs = 0u;
    uint32_t seen_saved_fp_regs = 0u;
    for (uint32_t p = 0u; p < total_pairs; ++p) {
      if (static_cast<int64_t>(all_pair_offs[p]) != fsize - save_bytes + static_cast<int64_t>(p) * 16)
        return 0u;
      if (p + 1u == total_pairs) continue;
      const uint8_t a = all_pairs[p][0], b = all_pairs[p][1];
      if (all_pair_is_fp[p]) {
        if (fp_pair_count >= 4u || a < 8u || a > 15u || b < 8u || b > 15u || a == b) return 0u;
        const uint32_t bits = (1u << a) | (1u << b);
        if (seen_saved_fp_regs & bits) return 0u;
        seen_saved_fp_regs |= bits;
        fp_pairs[fp_pair_count][0] = a;
        fp_pairs[fp_pair_count][1] = b;
        fp_pair_offs[fp_pair_count] = all_pair_offs[p];
        ++fp_pair_count;
      } else {
        if (gp_pairs >= 5u || a < 19u || a > 28u || b < 19u || b > 28u || a == b) return 0u;
        const uint32_t bits = (1u << a) | (1u << b);
        if (seen_saved_regs & bits) return 0u;
        seen_saved_regs |= bits;
        pairs[gp_pairs][0] = a;
        pairs[gp_pairs][1] = b;
        pair_offs[gp_pairs] = all_pair_offs[p];
        ++gp_pairs;
      }
    }
    // #10016, test_resume_direct_cursor_loop (3046). A direct BL in a
    // one-block list walk executes repeatedly despite a single static site.
    // The stack-only planner rejects mixed local/node addresses and gotos.
    // Use the full bank and CFG liveness only for a proven X0 recurrence:
    // load the successor into a preserved register before BL, then feed that
    // exact value to the next iteration. Never replay a clobbered X0.
    if (cursor_loop) {
      if (k != 1u || allow_joined_without_gap || !has_unresolved_gap ||
          !sites[0].unprototyped_stack_args_unknown || sites[0].indirect_result_unknown ||
          sites[0].outgoing_frame_bytes || sites[0].frame_step || fn.ret_abi_ambiguous ||
          fn.ret_is_fp || fn.hfa_count || fp_pair_count || !fn.blk_start || !fn.phi_args)
        return 0u;
      const auto id = sites[0].call_inst_id;
      if (id >= fn.num_insts) return 0u;
      const auto& call = fn.insts[id];
      const auto* snap = scratch.call_snap_by_inst[id];
      if (!snap || call.op != OP_CALL || call.block >= fn.num_blocks ||
          snap->gp[0] >= fn.num_insts || call.imm - fn.base_addr < fn.word_count * 4ULL) return 0u;
      const auto& arg = fn.insts[snap->gp[0]];
      const uint32_t first = fn.blk_start[call.block];
      if (first >= fn.word_count - 1u || call.pc != fn.base_addr + (first + 1ULL) * 4ULL ||
          arg.op != OP_PHI || arg.block != call.block || arg.width != 64u ||
          arg.phi_cnt != 2u || arg.phi_off > fn.num_phi_args ||
          arg.phi_cnt > fn.num_phi_args - arg.phi_off) return 0u;
      const auto& ld = fn.dec[first];
      if (ld.kind != DEC_MEM_LOAD || ld.addr_mode != ADDR_UNSIGNED_OFFSET ||
          ld.flags || ld.rn != 0u || ld.rd < 19u || ld.rd > 28u ||
          ld.width != 64u || !(seen_saved_regs & (1u << ld.rd))) return 0u;
      bool follows_next = false;
      for (uint32_t i = 0; i < arg.phi_cnt; ++i) {
        const auto& edge = fn.phi_args[arg.phi_off + i];
        if (edge.pred_blk != call.block) continue;
        if (follows_next || edge.val >= fn.num_insts || edge.val != snap->gp[ld.rd]) return 0u;
        const auto& next = fn.insts[edge.val];
        if (next.dead || next.op != OP_MEM_LOAD || next.pc != ld.pc ||
            next.block != call.block || next.mem_bytes != 8u) return 0u;
        follows_next = true;
      }
      if (!follows_next) return 0u;
    }
    // Preserve R7's strict negative controls on R7's exact 2-reg (x20,x19) shared_result shape.
    if (fp_pair_count == 0u && gp_pairs == 1u && pairs[0][0] == 20u && pairs[0][1] == 19u &&
        sites[0].unprototyped_stack_args_unknown && !sites[0].outgoing_frame_bytes &&
        !sites[0].indirect_result_unknown) {
      const auto* first = scratch.call_snap_by_inst[sites[0].call_inst_id];
      if (first && sp.has_offset(first->gp[0])) {
        bool has_shared = false;
        for (uint32_t c = 1u; c < k; ++c) {
          const auto* sn = scratch.call_snap_by_inst[sites[c].call_inst_id];
          if (sites[c].indirect_result_unknown && sn && sp.has_offset(sn->gp[0])) {
            has_shared = true;
            break;
          }
        }
        if (has_shared) return 0u;
      }
    }
    // Verify all non-prologue SP-derived body stores stay strictly below the saved-register area,
    // and check whether any live instruction accesses or leaks a caller-stack address (sp_off >= 0).
    const uint64_t pro_start_pc = fn.base_addr + static_cast<uint64_t>(prol_start + (is_split_prol ? 0u : 1u)) * 4ULL;
    const uint64_t pro_end_pc = fn.base_addr + static_cast<uint64_t>(prol_start + (mixed_receiver ? 1u : 0u) + (is_split_prol && !context_carrier ? total_pairs : (1u + total_pairs))) * 4ULL;
    // #10016 (R13 Agent F): Close latent OP_CALLEE_SAVED(x19..x28) soundness hole.
    // Under AAPCS64, x19..x28 are never incoming arguments outside prologue saves,
    // except x20 when saved/restored in prologue/epilogue and verified by the
    // generalized x20 frame-receiver transfer verifier (or error_test).
    const bool x20_saved = (seen_saved_regs & (1u << 20u)) != 0u;
    bool reads_entry_x20 = false;
    bool unsaved_receiver = false;
    // #10016 (4373/4377/4889), test_resume_recursive_public_entry.
    // Re-entry through the public stub creates a fresh frame. Its incoming
    // registers must be the explicit GP prefix, since the outer continuation
    // is free to use the saved registers as spill slots between calls.
    uint32_t self_gp_count = 0u;
    auto check_saved_gp_in = [&](uint32_t id) -> bool {
      if (id >= fn.num_insts || fn.insts[id].op != OP_CALLEE_SAVED) return true;
      if (has_any_self_call) return false;
      if (fn.insts[id].slot < kSlotX0 + 19u || fn.insts[id].slot > kSlotX0 + 28u) return true;
      const uint32_t reg = fn.insts[id].slot - kSlotX0;
      if (outgoing_error && reg == 20u) return true;
      if ((seen_saved_regs & (1u << reg)) == 0u) {
        if (reg != 20u || !is_split_prol || local_bytes || !allow_joined_without_gap) return false;
        unsaved_receiver = true;  // Requires the interior error proof below.
      }
      if (reg == 20u) reads_entry_x20 = true;
      return true;
    };
    // #10016 (4426), test_resume_local_or_loaded_pointer. A short object
    // can use inline storage or a pointer loaded from the same field. The
    // PHI has no single SP offset. Prove the extent of its local arm and
    // require an ordinary non-SP pointer load for the other arm. Preserve
    // the original PHI for lowering, including a bounded constant suffix.
    auto local_or_loaded_store = [&](uint32_t id, uint32_t bytes) -> bool {
      if (!bytes || id >= fn.num_insts || bytes > 8u) return false;
      const auto& addr = fn.insts[id];
      uint64_t suffix = 0u;
      if (addr.op == OP_ADD) {
        if (addr.width != 64u || addr.src0 >= fn.num_insts || addr.src1 >= fn.num_insts ||
            fn.insts[addr.src1].op != OP_CONST) return false;
        suffix = fn.insts[addr.src1].imm;
        if (suffix > 8u - bytes) return false;
        id = addr.src0;
      }
      const auto& phi = fn.insts[id];
      if (phi.op != OP_PHI || phi.width != 64u || phi.phi_cnt != 2u || !fn.phi_args ||
          phi.phi_off > fn.num_phi_args || phi.phi_cnt > fn.num_phi_args - phi.phi_off)
        return false;
      uint32_t local = fn.phi_args[phi.phi_off].val;
      uint32_t other = fn.phi_args[phi.phi_off + 1u].val;
      if (local >= fn.num_insts || other >= fn.num_insts) return false;
      if (!sp.has_offset(local)) {
        const uint32_t tmp = local;
        local = other;
        other = tmp;
      }
      const auto& load = fn.insts[other];
      if (!sp.has_offset(local) || fn.insts[local].width != 64u ||
          load.op != OP_MEM_LOAD || load.width != 64u || load.mem_bytes != 8u ||
          load.reg_class != REG_CLASS_GP || sp.is_derived(other) || !sp.has_offset(load.src0))
        return false;
      const int64_t off = sp.offset_of(local);
      return off == sp.offset_of(load.src0) && off >= base && off <= -save_bytes - 8;
    };
    // #10016 (2536), test_shared_byte_cursor. A byte is read, passed
    // to BL, and replaced at exactly the address just read. The pointer
    // and the limit are selected together from an inline or indirect
    // descriptor. Prove the zero-trip check, byte step and both PHI
    // edges. Do not infer a string capacity from the sign of its tag.
    auto shared_byte_cursor = [&](const IrInst& store) {
      if (!allow_joined_without_gap || !fn.ret_abi_ambiguous || !fn.terms ||
          !fn.blk_start || !fn.blk_end || !fn.phi_args || fp_pair_count || is_split_prol ||
          has_any_tailcall || has_any_self_call || store.block >= fn.num_blocks ||
          store.mem_bytes != 1u || store.src0 >= fn.num_insts || store.src1 >= fn.num_insts ||
          fn.word_count < 5u || !fn.dec || fsize - save_bytes < 24) return false;
      const auto& ptr = fn.insts[store.src0];
      const auto& call = fn.insts[store.src1];
      const uint32_t b = store.block, first = fn.blk_start[b];
      const auto* snap = scratch.call_snap_by_inst
          ? scratch.call_snap_by_inst[store.src1] : find_snapshot(fn, store.src1);
      if (ptr.op != OP_PHI || ptr.width != 64u || ptr.block != b || ptr.phi_cnt != 2u ||
          ptr.phi_off > fn.num_phi_args || ptr.phi_cnt > fn.num_phi_args - ptr.phi_off ||
          call.op != OP_CALL || call.block != b || !snap || snap->gp[0] >= fn.num_insts ||
          first > fn.word_count - 5u || fn.blk_end[b] != first + 5u ||
          call.pc != fn.dec[first + 1u].pc || store.pc != fn.dec[first + 2u].pc)
        return false;
      const auto& load = fn.insts[snap->gp[0]];
      const auto& st = fn.dec[first + 2u];
      if (load.op != OP_MEM_LOAD || load.block != b || load.pc != fn.dec[first].pc ||
          load.mem_bytes != 1u || load.src0 != store.src0 ||
          st.kind != DEC_MEM_STORE || st.addr_mode != ADDR_POST_INDEX ||
          st.width != 8u || st.rd != 0u || st.imm_s != 1 || st.rn < 19u || st.rn > 28u ||
          !(seen_saved_regs & (1u << st.rn)) || snap->gp[st.rn] != store.src0) return false;
      const auto& a = fn.phi_args[ptr.phi_off];
      const auto& z = fn.phi_args[ptr.phi_off + 1u];
      const auto& init = a.pred_blk == b ? z : a;
      const auto& back = a.pred_blk == b ? a : z;
      if (init.pred_blk >= fn.num_blocks || init.pred_blk == b || back.pred_blk != b ||
          init.val >= fn.num_insts || back.val >= fn.num_insts) return false;
      const auto& next = fn.insts[back.val];
      if (next.op != OP_ADD || next.width != 64u || next.pc != store.pc ||
          next.src0 != store.src0 || next.src1 >= fn.num_insts ||
          fn.insts[next.src1].op != OP_CONST || fn.insts[next.src1].imm != 1u) return false;
      const auto& pre = fn.terms[init.pred_blk];
      const auto& loop = fn.terms[b];
      if (pre.op != TERM_COND_FLAG || pre.cond != 0u || pre.succ_false != static_cast<int32_t>(b) ||
          loop.op != TERM_COND_FLAG || loop.cond != 1u || loop.succ_true != static_cast<int32_t>(b) ||
          pre.succ_true == static_cast<int32_t>(b) || loop.succ_false == static_cast<int32_t>(b) ||
          pre.val >= fn.num_insts || loop.val >= fn.num_insts)
        return false;
      const auto& entry = fn.insts[pre.val];
      const auto& again = fn.insts[loop.val];
      if (entry.op != OP_FLAG_SUB || entry.width != 64u || entry.src0 != init.val ||
          again.op != OP_FLAG_SUB || again.width != 64u || again.src0 != back.val ||
          entry.src1 != again.src1 || entry.src1 >= fn.num_insts) return false;
      const auto& begin = fn.insts[init.val];
      const auto& end = fn.insts[entry.src1];
      if (begin.op != OP_SELECT || end.op != OP_SELECT || begin.subop != 11u ||
          end.subop != begin.subop || end.src0 != begin.src0 ||
          begin.src0 >= fn.num_insts || begin.src1 >= fn.num_insts ||
          begin.src2 >= fn.num_insts || !sp.has_offset(begin.src2) || sp.offset_of(begin.src2) != base ||
          end.src1 >= fn.num_insts || end.src2 >= fn.num_insts) return false;
      const auto& tag = fn.insts[begin.src0];
      const auto& indirect_end = fn.insts[end.src1];
      const auto& local_end = fn.insts[end.src2];
      if (tag.op != OP_FLAG_SUB || tag.width != 32u || tag.src0 >= fn.num_insts ||
          tag.src1 >= fn.num_insts || fn.insts[tag.src1].op != OP_CONST || fn.insts[tag.src1].imm ||
          indirect_end.op != OP_ADD || indirect_end.width != 64u || indirect_end.src0 != begin.src1 ||
          local_end.op != OP_ADD || local_end.width != 64u || local_end.src0 != begin.src2)
        return false;
      const auto& sign = fn.insts[tag.src0];
      auto field = [&](uint32_t id, int64_t off, uint32_t bytes) {
        if (id >= fn.num_insts) return false;
        const auto& v = fn.insts[id];
        return v.op == OP_MEM_LOAD && v.mem_bytes == bytes && !v.mem_flags &&
               v.src0 < fn.num_insts && sp.has_offset(v.src0) && sp.offset_of(v.src0) == base + off;
      };
      return sign.op == OP_SEXT && sign.imm == 8u && sign.src0 == local_end.src1 &&
             field(sign.src0, 23, 1u) && field(begin.src1, 0, 8u) && field(indirect_end.src1, 8, 8u);
    };
    bool has_shared_byte_cursor = false;
    bool stores_frame_pointer = false;
    bool uses_loaded_pointer = false;
    // #10016, test_joined_byte_loop. A single-block counting loop
    // writes one byte at a time below the save area. Check the actual
    // SSA inputs to the store and B.NE, including the zero seed from
    // outside the loop. The increment cannot wrap before the bound.
    bool byte_loop = false;
    auto bounded_byte_store = [&](const IrInst& store) {
      if (!fn.ret_abi_ambiguous || !has_any_tailcall || !fn.terms || !fn.phi_args ||
          store.mem_bytes != 1u || store.src0 >= fn.num_insts ||
          store.block >= fn.num_blocks) return false;
      const auto& addr = fn.insts[store.src0];
      if (addr.op != OP_ADD || addr.width != 64u || !sp.has_offset(addr.src0) ||
          addr.src1 >= fn.num_insts) return false;
      const auto& index = fn.insts[addr.src1];
      if (index.op != OP_PHI || index.width != 64u || index.block != store.block ||
          index.phi_cnt != 2u || index.phi_off > fn.num_phi_args ||
          index.phi_cnt > fn.num_phi_args - index.phi_off) return false;
      const auto& a = fn.phi_args[index.phi_off];
      const auto& b = fn.phi_args[index.phi_off + 1u];
      const auto& seed = a.pred_blk == store.block ? b : a;
      const auto& step = a.pred_blk == store.block ? a : b;
      if (seed.pred_blk >= fn.num_blocks || seed.pred_blk == store.block ||
          seed.val >= fn.num_insts || fn.insts[seed.val].op != OP_CONST ||
          fn.insts[seed.val].imm || step.pred_blk != store.block ||
          step.val >= fn.num_insts) return false;
      const auto& add = fn.insts[step.val];
      if (add.op != OP_ADD || add.block != store.block || add.width != 64u ||
          add.src0 != addr.src1 || add.src1 >= fn.num_insts ||
          fn.insts[add.src1].op != OP_CONST || fn.insts[add.src1].imm != 1u) return false;
      const auto& t = fn.terms[store.block];
      if (t.op != TERM_COND_FLAG || t.cond != 1u || t.succ_true != store.block ||
          t.succ_false == store.block || t.val >= fn.num_insts) return false;
      const auto& cmp = fn.insts[t.val];
      if (cmp.op != OP_FLAG_SUB || cmp.width != 64u || cmp.src0 != step.val ||
          cmp.src1 >= fn.num_insts || fn.insts[cmp.src1].op != OP_CONST) return false;
      const uint64_t limit = fn.insts[cmp.src1].imm;
      const int64_t off = sp.offset_of(addr.src0);
      return limit && limit <= static_cast<uint64_t>(fsize) && off >= base &&
          off <= -save_bytes - static_cast<int64_t>(limit);
    };
    bool no_caller_stack = true;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      const auto& v = fn.insts[i];
      if (v.dead) continue;
      if (split_base_save && v.op == OP_MEM_STORE && sp.is_derived(v.src0) &&
          v.pc > split_stur_pc && i != scratch.guard_store) return 0u;
      const bool is_prol_store = v.op == OP_MEM_STORE && sp.is_derived(v.src0) &&
          ((v.call_arg_flags & IR_MEM_PROLOGUE_CALLEE_SAVE) ||
           (v.pc >= pro_start_pc && v.pc < pro_end_pc) ||
           ((has_split_str_stur || split_base_save) && v.pc == split_stur_pc));
      if (has_any_self_call && v.op == OP_PARAM && v.slot != kSlotSP && v.slot != kSlotMemToken) {
        if (v.slot > kSlotX0 + 7u) return 0u;
        const uint32_t count = v.slot - kSlotX0 + 1u;
        if (count > self_gp_count) self_gp_count = count;
      }
      if (!is_prol_store) {
        if (!check_saved_gp_in(v.src0) || !check_saved_gp_in(v.src1) || !check_saved_gp_in(v.src2))
          return 0u;
        if (v.op == OP_PHI && fn.phi_args && v.phi_off <= fn.num_phi_args &&
            v.phi_cnt <= fn.num_phi_args - v.phi_off) {
          for (uint32_t p = 0u; p < v.phi_cnt; ++p)
            if (!check_saved_gp_in(fn.phi_args[v.phi_off + p].val)) return 0u;
        }
        if (fn.call_args && v.call_arg_cnt && v.call_arg_off <= fn.num_call_args &&
            v.call_arg_cnt <= fn.num_call_args - v.call_arg_off) {
          for (uint32_t a = 0u; a < v.call_arg_cnt; ++a)
            if (!check_saved_gp_in(fn.call_args[v.call_arg_off + a])) return 0u;
        }
      }
      if (v.op == OP_MEM_STORE) {
        stores_frame_pointer |= sp.is_derived(v.src1);
        if (sp.is_derived(v.src1) && (!sp.has_offset(v.src1) || sp.offset_of(v.src1) >= 0))
          no_caller_stack = false;
        if (!sp.is_derived(v.src0) || is_prol_store) continue;
        if (!sp.has_offset(v.src0) && !has_shared_byte_cursor && shared_byte_cursor(v)) {
          // Keep the original SP and the actual save area. Even a large
          // tag must address the same byte as the input machine code.
          // This disables every additional stack spill in the printer.
          no_caller_stack = false;
          has_shared_byte_cursor = true;
          continue;
        }
        if (!sp.has_offset(v.src0) && bounded_byte_store(v)) {
          byte_loop = true;
          continue;
        }
        if (!sp.has_offset(v.src0) && local_or_loaded_store(v.src0, v.mem_bytes)) {
          uses_loaded_pointer = true;
          continue;
        }
        if (notify_pc && v.pc == fn.dec[fn.word_count - 7u].pc &&
            sp.has_offset(v.src0) && sp.offset_of(v.src0) == base + 8 && v.mem_bytes == 8u)
          continue;
        if (!sp.has_offset(v.src0) || !v.mem_bytes || sp.offset_of(v.src0) < base ||
            sp.offset_of(v.src0) > -save_bytes - static_cast<int64_t>(v.mem_bytes)) return 0u;
      } else if (v.op == OP_MEM_LOAD) {
        if (sp.is_derived(v.src0)) {
          // #10016, test_resume_direct_cursor_loop. A list field
          // can come from a local sentinel or a loaded node. Prove the
          // local alternative stays below every save, including the field
          // displacement. Keep the original SP for this mixed address.
          if (cursor_loop && !sp.has_offset(v.src0)) {
            const auto& addr = fn.insts[v.src0];
            if (addr.op != OP_ADD || addr.width != 64u || addr.src1 >= fn.num_insts ||
                fn.insts[addr.src1].op != OP_CONST || !v.mem_bytes ||
                fn.insts[addr.src1].imm > static_cast<uint64_t>(fsize)) return 0u;
            const int64_t disp = static_cast<int64_t>(fn.insts[addr.src1].imm);
            if (!all_reaching_leaves(fn, addr.src0, scratch.ms, [&](const IrInst& leaf) {
                  const uint32_t value = static_cast<uint32_t>(&leaf - fn.insts);
                  if (leaf.dead || leaf.width != 64u) return false;
                  if (!sp.is_derived(value)) return leaf.op == OP_MEM_LOAD;
                  return sp.has_offset(value) && sp.offset_of(value) >= base &&
                      sp.offset_of(value) <= -save_bytes - disp - static_cast<int64_t>(v.mem_bytes);
                })) return 0u;
          }
          if (!sp.has_offset(v.src0) || !v.mem_bytes ||
              sp.offset_of(v.src0) >= 0 ||
              sp.offset_of(v.src0) + static_cast<int64_t>(v.mem_bytes) > 0)
            no_caller_stack = false;
        }
      }
    }
    // Reject frame addresses smuggled into the pointer arm by a spill,
    // including stores outside the immediate predecessor blocks.
    if ((uses_loaded_pointer || has_shared_byte_cursor) && stores_frame_pointer) return 0u;
    if (no_caller_stack && fn.terms) {
      for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
        if (fn.terms[b].op == TERM_RET && fn.terms[b].val != kNoVal &&
            sp.is_derived(fn.terms[b].val) &&
            (!sp.has_offset(fn.terms[b].val) || sp.offset_of(fn.terms[b].val) >= 0)) {
          no_caller_stack = false;
          break;
        }
      }
    }
    // Verify every RET has a complete matching epilogue (all FP + GP + x29,x30 pairs + SP restore).
    auto verify_general_epilogue = [&](uint32_t end_idx) -> bool {
      if (context_carrier) return end_idx == fn.word_count - 1u;
      if (is_split_prol) {
        if (end_idx < total_pairs) return false;
        uint32_t before_ldps = end_idx - total_pairs;
        if (local_bytes > 0) {
          if (before_ldps < 1u) return false;
          const auto& add1 = fn.dec[before_ldps - 1u];
          if (add1.kind == DEC_SP_ADD_IMM && add1.imm_s == local_bytes) {
            --before_ldps;
          } else if (before_ldps >= 2u && add1.kind == DEC_SP_ADD_IMM && add1.imm_s > 0 &&
                     fn.dec[before_ldps - 2u].kind == DEC_SP_ADD_IMM &&
                     fn.dec[before_ldps - 2u].imm_s > 0 &&
                     add1.imm_s + fn.dec[before_ldps - 2u].imm_s == local_bytes) {
            before_ldps -= 2u;
          } else {
            return false;
          }
        }
        const auto& post = fn.dec[end_idx - 1u];
        if (odd_error_frame || notify_pc) {
          if (post.kind != DEC_MEM_LOAD || post.flags || post.width != 64u ||
              post.rn != 31u || post.addr_mode != ADDR_POST_INDEX ||
              post.rd != split_str_reg || post.imm_s != save_bytes) return false;
        } else if (has_split_str_stur) {
          if (before_ldps < 1u) return false;
          const auto& ldur = fn.dec[before_ldps - 1u];
          if (ldur.kind != DEC_MEM_LOAD || ldur.flags != 0u || ldur.width != 64u ||
              ldur.rn != 29u || ldur.addr_mode != ADDR_UNSCALED ||
              ldur.rd != split_stur_reg || ldur.imm_s != split_stur_fp_off)
            return false;
          if (post.kind != DEC_MEM_LOAD || post.flags != 0u || post.width != 64u ||
              post.rn != 31u || post.addr_mode != ADDR_POST_INDEX ||
              post.rd != split_str_reg || post.imm_s != save_bytes)
            return false;
        } else {
          if (post.kind != DEC_LDP || post.subop != 2u || post.width != 64u || post.rn != 31u ||
              post.addr_mode != ADDR_POST_INDEX || post.imm_s != save_bytes) return false;
          const bool post_fp = (post.flags & DEC_FLAG_FP_SIMD) != 0u;
          if ((!post_fp && post.flags != 0u) || (post_fp && post.flags != DEC_FLAG_FP_SIMD)) return false;
          if (post_fp != all_pair_is_fp[0] || post.rd != all_pairs[0][0] || post.rm != all_pairs[0][1])
            return false;
        }
        uint32_t matched = 1u;
        for (uint32_t j = 0u; j + 1u < total_pairs; ++j) {
          const auto& d = fn.dec[end_idx - total_pairs + j];
          if (d.kind != DEC_LDP || d.subop || d.width != 64u || d.rn != 31u ||
              d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) return false;
          const bool is_fp = (d.flags & DEC_FLAG_FP_SIMD) != 0u;
          if ((!is_fp && d.flags != 0u) || (is_fp && d.flags != DEC_FLAG_FP_SIMD)) return false;
          for (uint32_t p = 1u; p < total_pairs; ++p) {
            if (all_pair_is_fp[p] == is_fp &&
                d.rd == all_pairs[p][0] && d.rm == all_pairs[p][1] &&
                d.imm_s == static_cast<int64_t>(all_pair_offs[p]) - local_bytes) {
              matched |= (1u << p);
            }
          }
        }
        return matched == ((1u << total_pairs) - 1u);
      }
      if (split_base_save) {
        if (end_idx < total_pairs + 2u) return false;
        const uint32_t start = end_idx - total_pairs - 2u;
        for (uint32_t b = 1u; b < fn.num_blocks; ++b)
          if (fn.blk_start[b] > start && fn.blk_start[b] <= end_idx) return false;
        auto restore_single = [](const auto& d, uint32_t reg, int64_t off) {
          return d.kind == DEC_MEM_LOAD && !d.flags && d.width == 64u &&
              d.rn == 31u && d.addr_mode == ADDR_UNSIGNED_OFFSET &&
              d.rd == reg && d.imm_s == off;
        };
        if (!restore_single(fn.dec[start], 21u, 0) ||
            !restore_single(fn.dec[end_idx - 3u], all_pairs[1][0], 32)) return false;
        for (uint32_t p = 0u; p < total_pairs; ++p) {
          if (p == 1u) continue;
          const auto& ld = fn.dec[end_idx - 2u - p];
          if (ld.kind != DEC_LDP || ld.subop || ld.rn != 31u || ld.width != 64u ||
              ld.addr_mode != ADDR_SIGNED_OFFSET || ld.imm_s != all_pair_offs[p] ||
              ld.flags != (all_pair_is_fp[p] ? DEC_FLAG_FP_SIMD : 0u) ||
              ld.rd != all_pairs[p][0] || ld.rm != all_pairs[p][1]) return false;
        }
        const auto& add = fn.dec[end_idx - 1u];
        return add.kind == DEC_SP_ADD_IMM && add.imm_s == fsize;
      }
      const uint32_t need = has_split_str_stur ? (total_pairs + 2u) : (total_pairs + 1u);
      if (end_idx < need) return false;
      const auto& add = fn.dec[end_idx - 1u];
      if (add.kind != DEC_SP_ADD_IMM || add.imm_s != fsize) return false;
      uint32_t matched = 0u;
      if (has_split_str_stur) {
        const auto& ldur = fn.dec[end_idx - 2u - total_pairs];
        const auto& ldr = fn.dec[end_idx - 2u];
        if (ldur.kind != DEC_MEM_LOAD || ldur.flags != 0u || ldur.width != 64u ||
            ldur.rn != 29u || ldur.addr_mode != ADDR_UNSCALED ||
            ldur.rd != split_stur_reg || ldur.imm_s != split_stur_fp_off)
          return false;
        if (ldr.kind != DEC_MEM_LOAD || ldr.flags != 0u || ldr.width != 64u ||
            ldr.rn != 31u || ldr.addr_mode != ADDR_UNSIGNED_OFFSET ||
            ldr.rd != split_str_reg || ldr.imm_s != static_cast<int64_t>(all_pair_offs[0]))
          return false;
        matched = 1u;
        for (uint32_t j = 0u; j + 1u < total_pairs; ++j) {
          const auto& d = fn.dec[end_idx - 1u - total_pairs + j];
          if (d.kind != DEC_LDP || d.subop || d.width != 64u || d.rn != 31u ||
              d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) return false;
          const bool is_fp = (d.flags & DEC_FLAG_FP_SIMD) != 0u;
          if ((!is_fp && d.flags != 0u) || (is_fp && d.flags != DEC_FLAG_FP_SIMD)) return false;
          for (uint32_t p = 1u; p < total_pairs; ++p) {
            if (all_pair_is_fp[p] == is_fp &&
                d.rd == all_pairs[p][0] && d.rm == all_pairs[p][1] &&
                d.imm_s == static_cast<int64_t>(all_pair_offs[p])) {
              matched |= (1u << p);
            }
          }
        }
        return matched == ((1u << total_pairs) - 1u);
      }
      if (dual_error) {
        if (dual_exit || end_idx <= total_pairs + 2u || !fn.insn_to_blk ||
            fn.insn_to_blk[end_idx - total_pairs - 2u] != fn.insn_to_blk[end_idx] ||
            fn.dec[end_idx].rn != 30u) return false;
        const auto& lone = fn.dec[end_idx - 2u];
        if (lone.kind != DEC_MEM_LOAD || lone.width != 64u || lone.flags ||
            lone.addr_mode != ADDR_UNSIGNED_OFFSET || lone.rn != 31u ||
            lone.rd != all_pairs[0][0] || lone.imm_s != 16) return false;
        dual_exit = end_idx - total_pairs - 2u;
        matched = 1u;
      }
      if (mixed_receiver) {
        if (end_idx + 1u != fn.word_count || end_idx <= total_pairs + 2u || !fn.insn_to_blk ||
            fn.insn_to_blk[end_idx - total_pairs - 2u] != fn.insn_to_blk[end_idx] ||
            fn.dec[end_idx].rn != 30u ||
            !mixed_slot(fn.dec[end_idx - 2u], DEC_MEM_LOAD, 8u, all_pair_offs[0], true) ||
            !mixed_slot(fn.dec[end_idx - 3u], DEC_MEM_LOAD, 28u, all_pair_offs[0] + 8, false))
          return false;
        matched = 1u;
      }
      for (uint32_t j = 0u; j < total_pairs - ((dual_error || mixed_receiver) ? 1u : 0u); ++j) {
        const auto& d = fn.dec[end_idx - 1u - total_pairs + j - (mixed_receiver ? 1u : 0u)];
        if (d.kind != DEC_LDP || d.subop || d.width != 64u || d.rn != 31u ||
            d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) return false;
        const bool is_fp = (d.flags & DEC_FLAG_FP_SIMD) != 0u;
        if ((!is_fp && d.flags != 0u) || (is_fp && d.flags != DEC_FLAG_FP_SIMD)) return false;
        for (uint32_t p = 0u; p < total_pairs; ++p) {
          if (all_pair_is_fp[p] == is_fp &&
              d.rd == all_pairs[p][0] && d.rm == all_pairs[p][1] &&
              d.imm_s == static_cast<int64_t>(all_pair_offs[p])) {
            matched |= (1u << p);
          }
        }
      }
      return matched == ((1u << total_pairs) - 1u);
    };
    for (uint32_t i = 0u; i < fn.word_count; ++i) {
      if (fn.dec[i].kind == DEC_RET && !verify_general_epilogue(i)) return 0u;
    }
    // #10016, test_resumed_error_channel (1726). Ordinary AAPCS64 treats
    // X21 as callee-saved and would fold its post-call test to true.
    // Recognize a guarded error consumer and a final cleanup call.
    // Keep both physical channels live in the saved-register bank.
    uint32_t error_test = 0u, cleanup = 0u;
    uint16_t receiver_offset = 0u, cleanup_offset = 0u;
    for (uint32_t i = 1u; !is_split_prol && prol_start == 0u && i < fn.word_count; ++i) {
      const auto& test = fn.dec[i];
      if ((test.kind != DEC_CBZ && test.kind != DEC_CBNZ) || test.rd != 21u ||
          fn.dec[i - 1u].kind != DEC_BL || i < 2u) continue;
      const auto& zero = fn.dec[i - 2u];
      if (zero.kind != DEC_MOVZ || zero.rd != 21u || zero.imm_u) continue;
      if (!fn.ret_abi_ambiguous || error_test || i < 3u || i + 4u >= fn.word_count ||
          zero.width != 64u || !test.pc || fn.dec[1u + total_pairs].kind != DEC_FP_FROM_SP ||
          fn.num_blocks != 3u || !fn.terms || !fn.blk_start || !fn.blk_end ||
          fn.terms[0].op != TERM_COND_ZERO || fn.terms[0].pc != test.pc ||
          fn.blk_start[1] != i + 1u || fn.blk_start[2] != i + 3u ||
          test.kind != DEC_CBZ || test.width != 64u || test.target_idx != i + 3u ||
          fn.word_count < total_pairs + 4u || fn.dec[fn.word_count - 1u].kind != DEC_RET ||
          !(seen_saved_regs & (1u << 20u)) || !(seen_saved_regs & (1u << 21u))) return 0u;
      const auto& pass = fn.dec[i + 1u];
      if (pass.kind != DEC_LOGIC_REG || pass.width != 64u || pass.flags ||
          pass.subop != 4u || pass.aux || pass.rd != 0u || pass.rn != 31u ||
          pass.rm != 21u || fn.dec[i + 2u].kind != DEC_BL) return 0u;
      cleanup = fn.word_count - total_pairs - 3u;
      if (cleanup < i + 4u || fn.dec[cleanup].kind != DEC_BL) return 0u;
      auto frame_receiver = [&](const DecInsn& d, uint16_t& off) {
        if (d.width != 64u || d.rd != 20u || d.imm_u > static_cast<uint64_t>(fsize))
          return false;
        int64_t value;
        if (d.kind == DEC_SUB_IMM && d.rn == 29u && !d.flags)
          value = fsize - 16 - static_cast<int64_t>(d.imm_u);
        else if (d.kind == DEC_ADD_IMM && d.rn == 31u && d.flags == DEC_FLAG_USES_SP)
          value = static_cast<int64_t>(d.imm_u);
        else return false;
        if (value < 0 || value >= fsize - save_bytes) return false;
        off = static_cast<uint16_t>(value);
        return true;
      };
      if (!frame_receiver(fn.dec[i - 3u], receiver_offset) ||
          !frame_receiver(fn.dec[cleanup - 1u], cleanup_offset)) return 0u;
      // No unrelated consumer or write of X20/X21. The first receiver
      // may be read while constructing the local copies.
      for (uint32_t j = 1u + total_pairs; j < cleanup; ++j) {
        if ((j >= i - 3u && j <= i + 2u) || j == cleanup - 1u) continue;
        const auto& d = fn.dec[j];
        if (d.kind == DEC_BL && j < i - 3u) continue;
        if (d.kind == DEC_FP_FROM_SP && j == 1u + total_pairs && d.imm_s == fsize - 16)
          continue;
        if (d.rn == 21u || (d.rn == 20u && (j >= i - 3u ||
            (d.kind != DEC_LDP && d.kind != DEC_MEM_LOAD))) ||
            d.rd == 20u || d.rd == 21u || d.rm == 20u || d.rm == 21u ||
            d.addr_mode == ADDR_POST_INDEX || d.addr_mode == ADDR_PRE_INDEX) return 0u;
        if (d.kind != DEC_LDP && d.kind != DEC_STP && d.kind != DEC_MEM_LOAD &&
            d.kind != DEC_MEM_STORE && d.kind != DEC_MOVZ && d.kind != DEC_ADD_IMM)
          return 0u;
      }
      error_test = i;
    }
    // #10016 (R11 G2): Per-site plan allocated in scratch ArenaScope so up to 512
    // call sites are supported without stack bloat, with direct X8/VEC mirroring.
    struct GeneralSitePlan {
      bool capture_error = false;
      bool checked_error = false;
      bool publish_error = false;
      bool receiver_written = false;
      bool keep_receiver = false;
      bool has_temp_x21 = false;
      uint32_t temp_x21 = 0u;
      uint8_t gp_cnt = 0u;
      uint8_t u32_mask = 0u;
      bool has_x8_off = false;
      int64_t x8_off = 0;
      bool has_x20_off = false;
      int64_t x20_off = 0;
      bool has_x20_val = false;
      uint32_t x20_val = 0u;
      bool has_x8_val = false;
      uint32_t x8_val = 0u;
      bool icall_x8 = false;
      uint8_t vec_mask = 0u;
      uint32_t vec_vals[8]{};
      uint8_t extra_gp_mask = 0u;
      uint32_t extra_gp_vals[8]{};
    };
    auto* plan = hex::arena_alloc_zeroed<GeneralSitePlan>(out_arena, k);
    if (!plan) return 0u;
    write_count = 0u;
    // #10016 (R13 G2 / R15 W2C): Precompute live PHIs and live uses matching
    // ir_c_backend.cpp so has_call_clobber_dep accurately recognizes materialized
    // unprototyped v0 FP returns (!x0_live && gp_mask == 0) and x1..x3 GP multi-ret
    // pieces (live_used && fp_mask == 0) without being fooled by dead PHIs.
    auto* phi_live = hex::arena_alloc_zeroed<uint8_t>(out_arena, fn.num_insts ? fn.num_insts : 1u);
    auto* live_used = hex::arena_alloc_zeroed<uint8_t>(out_arena, fn.num_insts ? fn.num_insts : 1u);
    auto* phi_work = out_arena.alloc<uint32_t>(fn.num_insts ? fn.num_insts : 1u);
    if (!phi_live || !live_used || !phi_work) return 0u;
    auto follow_copy_id = [&](uint32_t id) -> uint32_t {
      for (uint32_t step = 0u; step < 32u && id < fn.num_insts && fn.insts[id].op == OP_COPY; ++step) {
        if (fn.insts[id].src0 == kNoVal || fn.insts[id].src0 == id) break;
        id = fn.insts[id].src0;
      }
      return id;
    };
    uint32_t phi_wt = 0u;
    auto seed_phi_live = [&](uint32_t raw_id) {
      const uint32_t id = follow_copy_id(raw_id);
      if (id < fn.num_insts && !fn.insts[id].dead && fn.insts[id].op == OP_PHI && !phi_live[id]) {
        phi_live[id] = 1u;
        phi_work[phi_wt++] = id;
      }
    };
    for (uint32_t ui = 0u; ui < fn.num_insts; ++ui) {
      const auto& u = fn.insts[ui];
      if (u.dead || u.op == OP_NOP || u.op == OP_PHI) continue;
      if (u.op == OP_CALL_CLOBBER) {
        if (u.subop == CLOBBER_KEEP_LO64) seed_phi_live(u.src1);
        continue;
      }
      if ((u.op == OP_CALL || u.op == OP_ICALL || u.op == OP_TAILCALL) &&
          u.call_arg_cnt && fn.call_args &&
          u.call_arg_off <= fn.num_call_args && u.call_arg_cnt <= fn.num_call_args - u.call_arg_off) {
        if (u.op == OP_ICALL || (u.op == OP_TAILCALL && u.subop == 1u)) seed_phi_live(u.src0);
        for (uint32_t ai = 0u; ai < u.call_arg_cnt; ++ai) seed_phi_live(fn.call_args[u.call_arg_off + ai]);
      } else {
        seed_phi_live(u.src0);
        seed_phi_live(u.src1);
        seed_phi_live(u.src2);
      }
    }
    if (fn.terms) {
      for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
        if (fn.terms[b].val != kNoVal) seed_phi_live(fn.terms[b].val);
      }
    }
    for (uint32_t wh = 0u; wh < phi_wt; ++wh) {
      const auto& ph = fn.insts[phi_work[wh]];
      if (!fn.phi_args || ph.phi_off > fn.num_phi_args || ph.phi_cnt > fn.num_phi_args - ph.phi_off) continue;
      for (uint32_t pi = 0u; pi < ph.phi_cnt; ++pi) seed_phi_live(fn.phi_args[ph.phi_off + pi].val);
    }
    auto mark_live_use = [&](uint32_t raw_id) {
      const uint32_t id = follow_copy_id(raw_id);
      if (id < fn.num_insts) live_used[id] = 1u;
    };
    for (uint32_t ui = 0u; ui < fn.num_insts; ++ui) {
      const auto& u = fn.insts[ui];
      if (u.dead || u.op == OP_NOP || (u.op == OP_PHI && !phi_live[ui])) continue;
      if (u.op == OP_CALL_CLOBBER) {
        if (u.subop == CLOBBER_KEEP_LO64) mark_live_use(u.src1);
        continue;
      }
      if ((u.op == OP_CALL || u.op == OP_ICALL || u.op == OP_TAILCALL) &&
          u.call_arg_cnt && fn.call_args &&
          u.call_arg_off <= fn.num_call_args && u.call_arg_cnt <= fn.num_call_args - u.call_arg_off) {
        if (u.op == OP_ICALL || (u.op == OP_TAILCALL && u.subop == 1u)) mark_live_use(u.src0);
        for (uint32_t ai = 0u; ai < u.call_arg_cnt; ++ai) mark_live_use(fn.call_args[u.call_arg_off + ai]);
      } else {
        mark_live_use(u.src0);
        mark_live_use(u.src1);
        mark_live_use(u.src2);
        if (u.op == OP_PHI && fn.phi_args &&
            u.phi_off <= fn.num_phi_args && u.phi_cnt <= fn.num_phi_args - u.phi_off) {
          for (uint32_t pi = 0u; pi < u.phi_cnt; ++pi) mark_live_use(fn.phi_args[u.phi_off + pi].val);
        }
      }
    }
    if (fn.terms) {
      for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
        if (fn.terms[b].val != kNoVal) mark_live_use(fn.terms[b].val);
      }
    }
    auto call_has_live_clobber = [&](uint32_t call_id, uint8_t reg_cls, uint32_t lo_reg, uint32_t hi_reg) -> bool {
      for (uint32_t ci_idx = call_id + 1u; ci_idx < fn.num_insts; ++ci_idx) {
        const auto& cl = fn.insts[ci_idx];
        if (cl.dead || cl.op != OP_CALL_CLOBBER || cl.src0 != call_id ||
            cl.subop != CLOBBER_FULL || !live_used[ci_idx]) continue;
        if (cl.reg_class == reg_cls && cl.imm >= lo_reg && cl.imm <= hi_reg) return true;
      }
      return false;
    };
    // #10016 (4616, test_resume_pair_scalar_fp_dependency): BL followed by
    // FCVTZS W2,S0 and FCVTZS W3,S1 consumes both low words. In an untyped
    // resume frame the backend materializes this pair from hex_bank[22,24]
    // as hex_ret_f32x2_t. Require both scalar pieces from the same call and
    // reject wide, mixed-bank or otherwise unaccounted-for consumers.
    auto captured_scalar_pair = [&](uint32_t call_id, uint32_t v1) {
      if (fn.insts[call_id].op != OP_CALL || fn.insts[v1].dead) return false;
      uint32_t v0 = kNoVal;
      for (uint32_t i = call_id + 1u; i < fn.num_insts; ++i) {
        const auto& cl = fn.insts[i];
        if (cl.dead || cl.op != OP_CALL_CLOBBER || cl.src0 != call_id ||
            cl.subop != CLOBBER_FULL || cl.reg_class != REG_CLASS_VEC || !live_used[i])
          continue;
        if (cl.imm == 0u && v0 == kNoVal) v0 = i;
        else if (i != v1) return false;
      }
      if (v0 == kNoVal) return false;
      auto piece = [&](uint32_t id) { return id == v0 || id == v1; };
      uint32_t converted = 0u;
      for (uint32_t i = 0u; i < fn.num_insts; ++i) {
        const auto& u = fn.insts[i];
        if (u.dead || u.op == OP_NOP || (u.op == OP_PHI && !phi_live[i])) continue;
        if (piece(u.src1) || piece(u.src2)) return false;
        if ((u.op == OP_CALL || u.op == OP_ICALL || u.op == OP_TAILCALL) && u.call_arg_cnt) {
          if (!fn.call_args || u.call_arg_off > fn.num_call_args ||
              u.call_arg_cnt > fn.num_call_args - u.call_arg_off) return false;
          for (uint32_t j = 0u; j < u.call_arg_cnt; ++j)
            if (piece(fn.call_args[u.call_arg_off + j])) return false;
        }
        if (u.op == OP_PHI) {
          if (!fn.phi_args || u.phi_off > fn.num_phi_args ||
              u.phi_cnt > fn.num_phi_args - u.phi_off) return false;
          for (uint32_t j = 0u; j < u.phi_cnt; ++j)
            if (piece(fn.phi_args[u.phi_off + j].val)) return false;
        }
        if (!piece(u.src0)) continue;
        if (u.op == OP_FP_MOV && u.subop == FP_MOV_REG && u.width == 32u) continue;
        if ((u.op != OP_FP_FCVTZS && u.op != OP_FP_FCVTZU) || u.imm != 32u) return false;
        converted |= u.src0 == v0 ? 1u : 2u;
      }
      return converted == 3u;
    };
    // #10016 (4470), test_resume_saved_triples. Use the FP bank only
    // when both doubles are copied immediately out of the same BLR into
    // saved D registers. No GP result, wide or mixed precision consumer.
    auto saved_doubles = [&](uint32_t producer) {
      const auto& call = fn.insts[producer];
      if (call.op != OP_ICALL || live_used[producer] || call.pc < fn.base_addr ||
          call_has_live_clobber(producer, REG_CLASS_GP, 1u, 3u) || fn.word_count < 3u ||
          (call.pc - fn.base_addr) / 4u > fn.word_count - 3u) return false;
      const auto* seq = fn.dec + (call.pc - fn.base_addr) / 4u;
      if (seq[0].kind != DEC_BLR || seq[1].rd == seq[2].rd) return false;
      uint32_t mask = 0u;
      for (uint32_t i = producer + 1u; i < fn.num_insts; ++i) {
        const auto& cl = fn.insts[i];
        if (cl.op != OP_CALL_CLOBBER || cl.src0 != producer || cl.dead ||
            cl.subop != CLOBBER_FULL || cl.reg_class != REG_CLASS_VEC || !live_used[i]) continue;
        if (cl.imm > 1u) return false;
        const auto& d = seq[1u + cl.imm];
        if (d.kind != DEC_FP_MOV || d.flags != DEC_FLAG_FP_SIMD || d.subop ||
            d.rn != cl.imm || d.width != 64u || d.rd > 15u ||
            !(seen_saved_fp_regs & (1u << d.rd))) return false;
        for (uint32_t j = i + 1u; j < fn.num_insts; ++j) {
          const auto& u = fn.insts[j];
          if (u.dead || u.op == OP_NOP || (u.op == OP_PHI && !phi_live[j])) continue;
          if (u.src1 == i || u.src2 == i) return false;
          if (u.op == OP_PHI) {
            if (!fn.phi_args || u.phi_off > fn.num_phi_args ||
                u.phi_cnt > fn.num_phi_args - u.phi_off) return false;
            for (uint32_t t = 0u; t < u.phi_cnt; ++t)
              if (fn.phi_args[u.phi_off + t].val == i) return false;
          }
          if ((u.op == OP_CALL || u.op == OP_ICALL || u.op == OP_TAILCALL) && u.call_arg_cnt) {
            if (!fn.call_args || u.call_arg_off > fn.num_call_args ||
                u.call_arg_cnt > fn.num_call_args - u.call_arg_off) return false;
            for (uint32_t t = 0u; t < u.call_arg_cnt; ++t)
              if (fn.call_args[u.call_arg_off + t] == i) return false;
          }
          if (u.src0 != i) continue;
          if (u.op != OP_FP_MOV || u.subop != FP_MOV_REG || u.width != 64u ||
              u.pc != d.pc || u.block != call.block) return false;
          mask |= 1u << cl.imm;
        }
      }
      return mask == 3u;
    };
    uint32_t double_source = kNoVal;
    uint32_t saved_triple_mask = 0u;
    if (has_any_tailcall && !allow_joined_without_gap && fp_pair_count && reads_entry_x20) {
      for (uint32_t c = 0u; c < k; ++c) {
        const auto id = sites[c].call_inst_id;
        if (saved_doubles(id)) {
          if (double_source != kNoVal) return 0u;
          double_source = id;
        }
      }
    }
    // #10016 (R13 G2 / R15 W2C, test_resumable_frame_general_r13_g2_vec_tracking):
    // Track need_hi64 so callee-saved CLOBBER_KEEP_LO64 (v8..v15) is traversed only
    // for <=64-bit consumers (failing closed on 128-bit consumers), allow materialized
    // scalar v0 FP call returns when x0 and x1..x3 are unused (ignoring dead PHIs),
    // and allow materialized x1..x3 GP multi-ret pieces when live-used and v0..v3 unused.
    auto has_call_clobber_dep = [&](uint32_t root) -> bool {
      constexpr uint32_t kMaxDepNodes = 1024u;
      struct DepNode { uint32_t id; bool need_hi64; };
      DepNode stack[kMaxDepNodes]{};
      uint32_t seen_ids[kMaxDepNodes]{};
      uint8_t seen_hi[kMaxDepNodes]{};
      uint32_t sp_top = 0u, seen_cnt = 0u;
      bool overflow = false;
      auto push = [&](uint32_t vid, bool need_hi) {
        if (vid >= fn.num_insts) return;
        const uint8_t bit = need_hi ? 2u : 1u;
        for (uint32_t j = 0u; j < seen_cnt; ++j) {
          if (seen_ids[j] == vid) {
            if (seen_hi[j] & bit) return;
            seen_hi[j] |= bit;
            if (sp_top < kMaxDepNodes) stack[sp_top++] = {vid, need_hi};
            else overflow = true;
            return;
          }
        }
        if (seen_cnt < kMaxDepNodes && sp_top < kMaxDepNodes) {
          seen_ids[seen_cnt] = vid;
          seen_hi[seen_cnt++] = bit;
          stack[sp_top++] = {vid, need_hi};
        } else {
          overflow = true;
        }
      };
      const bool root_hi = (root < fn.num_insts && fn.insts[root].width > 64u);
      push(root, root_hi);
      while (sp_top) {
        if (overflow) return true;
        const DepNode cur_n = stack[--sp_top];
        const auto& ci = fn.insts[cur_n.id];
        if (ci.op == OP_CALL_CLOBBER) {
          if (ci.subop == CLOBBER_KEEP_LO64 && ci.reg_class == REG_CLASS_VEC &&
              ci.imm >= 8u && ci.imm <= 15u && ci.src1 != kNoVal && !cur_n.need_hi64) {
            push(ci.src1, false);
            continue;
          }
          if (ci.subop == CLOBBER_FULL && !cur_n.need_hi64 && ci.src0 < fn.num_insts) {
            const auto& call_ins = fn.insts[ci.src0];
            const bool valid_call = !call_ins.dead &&
                (call_ins.op == OP_CALL || call_ins.op == OP_ICALL) &&
                !(call_ins.op == OP_CALL && call_ins.imm == fn.base_addr) &&
                call_ins.block == ci.block;
            if (valid_call && ci.reg_class == REG_CLASS_VEC && ci.imm <= 1u &&
                live_used[cur_n.id] && !live_used[ci.src0] &&
                !call_has_live_clobber(ci.src0, REG_CLASS_GP, 1u, 3u) &&
                (ci.imm == 0u || ci.src0 == double_source || captured_scalar_pair(ci.src0, cur_n.id))) {
              continue;
            }
            if (valid_call && ci.reg_class == REG_CLASS_GP && ci.imm >= 1u && ci.imm <= 3u &&
                live_used[cur_n.id] && live_used[ci.src0] &&
                !call_has_live_clobber(ci.src0, REG_CLASS_VEC, 0u, 3u)) {
              continue;
            }
          }
          return true;
        }
        if (ci.dead && ci.op == OP_MEM_LOAD && sp.is_derived(ci.src0) &&
            (!sp.has_offset(ci.src0) || !ci.mem_bytes || sp.offset_of(ci.src0) < base ||
             sp.offset_of(ci.src0) > -save_bytes - static_cast<int64_t>(ci.mem_bytes)))
          return true;
        if (ci.op == OP_PHI) {
          if (!fn.phi_args || static_cast<uint64_t>(ci.phi_off) + ci.phi_cnt > fn.num_phi_args) return true;
          for (uint32_t pi = 0u; pi < ci.phi_cnt; ++pi)
            push(fn.phi_args[ci.phi_off + pi].val, cur_n.need_hi64);
        } else if (ci.op == OP_COPY) {
          if (ci.src0 != kNoVal) push(ci.src0, cur_n.need_hi64);
        } else if (ci.op != OP_CALL && ci.op != OP_ICALL && ci.op != OP_PARAM && ci.op != OP_CONST) {
          const bool child_hi = (ci.width > 64u) || (ci.op == OP_NEON_INTRINSIC);
          if (ci.src0 != kNoVal) push(ci.src0, child_hi);
          if (ci.src1 != kNoVal) push(ci.src1, child_hi);
          if (ci.src2 != kNoVal) push(ci.src2, child_hi);
        }
      }
      return overflow;
    };
    auto sp_in_frame = [&](uint32_t vid) -> bool {
      if (!sp.has_offset(vid)) return false;
      const int64_t off = sp.offset_of(vid);
      return off >= base && off < -save_bytes;
    };
    auto track_x8 = [&](uint32_t val, bool after_call) {
      const uint32_t saved_wc = write_count;
      const uint32_t ni = fn.num_insts;
      if (val == kNoVal || val >= ni || !scratch.ms.stamp || !scratch.ms.worklist ||
          scratch.ms.cap < ni)
        return false;
      auto record_x8_write = [&](uint32_t index, uint8_t tag) -> bool {
        for (uint32_t j = 0u; j < write_count; ++j) {
          if (saved_write_ids[j] == index) return saved_write_regs[j] == tag;
          if (fn.insts[saved_write_ids[j]].pc == fn.insts[index].pc &&
              saved_write_regs[j] == tag)
            return false;
        }
        if (write_count == kMaxResumeWrites) return false;
        saved_write_ids[write_count] = index;
        saved_write_regs[write_count++] = tag;
        return true;
      };
      const uint32_t st = scratch.ms.next_stamp();
      uint32_t np = 0u;
      scratch.ms.stamp[val] = st;
      scratch.ms.worklist[np++] = val;
      bool saw_leaf = false;
      bool ok = true;
      while (np != 0u && ok) {
        const uint32_t cur = scratch.ms.worklist[--np];
        if (cur >= ni) { ok = false; break; }
        const IrInst& t = fn.insts[cur];
        if (t.op == OP_COPY) {
          if (t.src0 >= ni) { ok = false; break; }
          if (scratch.ms.stamp[t.src0] != st) {
            scratch.ms.stamp[t.src0] = st;
            scratch.ms.worklist[np++] = t.src0;
          }
          continue;
        }
        if (t.op == OP_PHI) {
          // #10016 (R16 Role X): A live, clobber-free, non-SP-derived OP_PHI for x8
          // can be mirrored directly on its Stage-4b incoming edge copies without
          // walking past it into loop-modified scratch registers (e.g. `mov x8, x9; ldr x9, [x9]`).
          if (cur != val && !t.dead && t.slot == kSlotX0 + 8u &&
              (t.reg_class == REG_CLASS_GP || t.reg_class == REG_CLASS_SP) &&
              (t.width == 64u || t.width == 32u) &&
              !sp.is_derived(cur) && !has_call_clobber_dep(cur)) {
            if (!record_x8_write(cur, t.width == 32u ? 32u : 8u)) { ok = false; break; }
            saw_leaf = true;
            continue;
          }
          if (!fn.phi_args || t.phi_cnt == 0u || t.phi_off > fn.num_phi_args ||
              t.phi_cnt > fn.num_phi_args - t.phi_off) {
            ok = false;
            break;
          }
          for (uint32_t k_phi = 0u; k_phi < t.phi_cnt; ++k_phi) {
            const uint32_t av = fn.phi_args[t.phi_off + k_phi].val;
            if (av >= ni) { ok = false; break; }
            // #10016, test_resume_x8_sp_copy_on_one_edge. A dead MOV X8,SP
            // can reach the join beside a BL clobber. Peeling this OP_COPY
            // would mirror the prologue's SUB SP instead of the actual MOV,
            // losing the address across an intervening call. Keep the copy
            // at its own PC only for a proven local frame and X8 PHI edge.
            const auto& copy = fn.insts[av];
            if (cur == val && t.slot == kSlotX0 + 8u && t.width == 64u &&
                copy.op == OP_COPY && copy.reg_class == REG_CLASS_GP &&
                copy.width == 64u && copy.src0 < ni && !fn.insts[copy.src0].dead &&
                fn.insts[copy.src0].reg_class == REG_CLASS_SP &&
                sp_in_frame(copy.src0) && !has_call_clobber_dep(copy.src0)) {
              const uint64_t delta = copy.pc - fn.base_addr;
              if (delta % 4u || delta / 4u >= fn.word_count) { ok = false; break; }
              const auto& mov = fn.dec[delta / 4u];
              if (mov.kind != DEC_ADD_IMM || mov.width != 64u || mov.rd != 8u ||
                  mov.rn != 31u || mov.imm_s != 0 || mov.flags != DEC_FLAG_USES_SP ||
                  !record_x8_write(av, 8u)) { ok = false; break; }
              saw_leaf = true;
              continue;
            }
            // #10016, test_joined_nullable_global. A skipped call may
            // leave a saved address in X8. Copy propagation substitutes
            // the earlier ADD into the PHI, but only the predecessor's
            // MOV writes X8. Rematerialize that copy at its actual PC.
            if (fn.ret_abi_ambiguous && t.slot == kSlotX0 + 8u &&
                t.width == 64u && copy.op == OP_ADD && !copy.dead &&
                copy.reg_class == REG_CLASS_GP && copy.width == 64u &&
                copy.src0 < ni && fn.insts[copy.src0].op == OP_PARAM &&
                fn.insts[copy.src0].reg_class == REG_CLASS_GP &&
                fn.insts[copy.src0].imm <= 7u &&
                copy.src1 < ni && fn.insts[copy.src1].op == OP_CONST &&
                fn.cfg.dom_tin && fn.cfg.dom_tout && fn.blk_start && fn.blk_end && !sp.is_derived(av) &&
                !has_call_clobber_dep(av)) {
              const auto pred = fn.phi_args[t.phi_off + k_phi].pred_blk;
              if (pred >= fn.num_blocks) { ok = false; break; }
              const auto start = fn.blk_start[pred], end = fn.blk_end[pred];
              if (start < end && end <= fn.word_count && end - start == 4u &&
                  copy.block < fn.num_blocks && copy.block != pred && fn.dominates(copy.block, pred)) {
                const auto& mov = fn.dec[start];
                const auto& peer = fn.dec[start + 1u];
                const auto& cmp = fn.dec[start + 2u];
                if (mov.kind == DEC_LOGIC_REG && !mov.flags && mov.subop == 4u &&
                    mov.width == 64u && !mov.aux && mov.rd == 8u && mov.rn == 31u &&
                    mov.rm >= 19u && mov.rm <= 28u && peer.kind == DEC_LOGIC_REG &&
                    !peer.flags && peer.rd >= 19u && peer.rd <= 28u &&
                    cmp.kind == DEC_SUB_IMM && cmp.rd == 31u &&
                    cmp.flags == DEC_FLAG_SETS_FLAGS && fn.dec[start + 3u].kind == DEC_B_COND) {
                  uint32_t id = kNoVal;
                  for (uint32_t z = av + 1u; z < fn.num_insts; ++z) {
                    const auto& v = fn.insts[z];
                    if (v.dead && v.block == pred && v.pc == mov.pc && v.op == OP_COPY &&
                        v.width == 64u && v.src0 == av && v.reg_class == REG_CLASS_GP) {
                      id = z;
                      break;
                    }
                  }
                  if (id == kNoVal || !record_x8_write(id, 8u)) { ok = false; break; }
                  saw_leaf = true;
                  continue;
                }
              }
            }
            if (scratch.ms.stamp[av] != st) {
              scratch.ms.stamp[av] = st;
              scratch.ms.worklist[np++] = av;
            }
          }
          continue;
        }
        if (t.reg_class != REG_CLASS_GP && t.reg_class != REG_CLASS_SP) { ok = false; break; }
        if (t.reg_class == REG_CLASS_GP && t.imm == 8u && ((!after_call && t.op == OP_PARAM) ||
            (t.op == OP_CALL_CLOBBER && t.subop == CLOBBER_FULL))) {
          saw_leaf = true;
          continue;
        }
        const auto pc = t.pc - fn.base_addr;
        if (t.dead || pc % 4u || pc / 4u >= fn.word_count ||
            (t.width != 64u && t.width != 32u)) {
          ok = false;
          break;
        }
        const uint32_t wi = static_cast<uint32_t>(pc / 4u);
        const auto& d = fn.dec[wi];
        const bool writes_x8 = ((d.rd == 8u) || (d.kind == DEC_LDP && !d.subop && d.rm == 8u)) &&
                               d.width == t.width;
        // #10016 (R16 Role X): Direct/indirect call immediately followed in the same basic block
        // by `mov x8, x0` / `mov w8, w0` (ORR x8/w8, xzr/wzr, x0/w0) mirrors hex_bank[8] from hex_bank[0].
        bool call_mov_x8_x0 = false;
        if (!writes_x8 && (t.op == OP_CALL || t.op == OP_ICALL) && t.use_count > 0u &&
            wi + 1u < fn.word_count && fn.insn_to_blk && fn.insn_to_blk[wi + 1u] == t.block) {
          const auto& dn = fn.dec[wi + 1u];
          if (dn.kind == DEC_LOGIC_REG && dn.subop == (1u << 2) &&
              !(dn.flags & DEC_FLAG_INVERT_RM) && dn.aux == 0u &&
              dn.rn == 31u && dn.rm == 0u && dn.rd == 8u && dn.width == t.width) {
            call_mov_x8_x0 = true;
          }
        }
        if (!writes_x8 && !call_mov_x8_x0) { ok = false; break; }
        if (has_call_clobber_dep(cur)) { ok = false; break; }
        if (sp.is_derived(cur)) {
          if (sp.has_offset(cur)) {
            if (!sp_in_frame(cur)) { ok = false; break; }
          } else if (t.op == OP_SELECT) {
            if (sp.is_derived(t.src0) ||
                (sp.is_derived(t.src1) && !sp_in_frame(t.src1)) ||
                (sp.is_derived(t.src2) && !sp_in_frame(t.src2))) {
              ok = false;
              break;
            }
          } else {
            ok = false;
            break;
          }
        }
        if (!record_x8_write(cur, t.width == 32u ? 32u : 8u)) { ok = false; break; }
        saw_leaf = true;
      }
      if (!ok || !saw_leaf) {
        write_count = saved_wc;
        return false;
      }
      return true;
    };
    // #10016 (R13 G2, test_resumable_frame_general_r13_g2_vec_tracking):
    // Write-site mirroring for Q0..Q7 symmetric with track_x8. Rejects partial-lane
    // writes (INS/LD1/opaque NEON), dead writes, and cross-lane clobbers.
    auto track_vec = [&](uint32_t val, uint32_t reg, bool after_call) {
      const uint32_t saved_wc = write_count;
      const bool ok = all_reaching_leaves(fn, val, scratch.ms, [&](const IrInst& t) {
        if (t.reg_class != REG_CLASS_VEC) return false;
        if (t.imm == reg && ((!after_call && t.op == OP_PARAM) ||
            (t.op == OP_CALL_CLOBBER && t.subop == CLOBBER_FULL))) return true;
        const auto pc = t.pc - fn.base_addr;
        if (t.dead || pc % 4u || pc / 4u >= fn.word_count ||
            (t.width != 128u && t.width != 64u && t.width != 32u)) return false;
        const auto& d = fn.dec[pc / 4u];
        if (!(d.flags & DEC_FLAG_FP_SIMD)) return false;
        switch (d.kind) {
          case DEC_MEM_LOAD:
          case DEC_LDP:
          case DEC_LDR_LIT:
          case DEC_FP_BINOP:
          case DEC_FP_MADD:
          case DEC_FP_UNOP:
          case DEC_FP_CVT:
          case DEC_FP_CVT_INT:
          case DEC_FP_MOV:
          case DEC_FP_CSEL:
          case DEC_SIMD_BINOP:
          case DEC_SIMD_DUP:
          case DEC_SIMD_MOVI:
          case DEC_SIMD_FP_UNOP:
          case DEC_SIMD_FP_ELEM:
          case DEC_SIMD_UNOP:
          case DEC_SIMD_LANE:
          case DEC_SIMD_TBL:
            break;
          // #10016 (4426). Across-lane min/max writes a zero-extended
          // scalar to D and clears the high half of Q. The 64-bit resume
          // tag below mirrors both halves. Other tail forms may read Vd.
          case DEC_SIMD_TAIL:
            if (d.subop < TAIL_SMAXV || d.subop > TAIL_UMINV || t.width != 64u ||
                t.op != OP_NEON_INTRINSIC || t.subop != IR_NEON_TAIL_UNOP ||
                (t.imm & 0xffu) != d.subop) return false;
            break;
          default:
            return false;
        }
        const bool writes_reg = (d.rd == reg) || (d.kind == DEC_LDP && d.rm == reg);
        if (!writes_reg || d.width != t.width) return false;
        const uint8_t tag = static_cast<uint8_t>(
            (t.width == 128u ? 0x40u : (t.width == 64u ? 0x50u : 0x60u)) | reg);
        const auto index = static_cast<uint32_t>(&t - fn.insts);
        if (has_call_clobber_dep(index)) return false;
        for (uint32_t j = 0u; j < write_count; ++j)
          if (saved_write_ids[j] == index) return saved_write_regs[j] == tag;
        if (write_count == kMaxResumeWrites) return false;
        saved_write_ids[write_count] = index;
        saved_write_regs[write_count++] = tag;
        return true;
      });
      if (!ok) write_count = saved_wc;
      return ok;
    };
    // #10016 (R13 Agent F): Detect whether x20 acts as a frame-receiver channel
    // (either entry x20 is read in the body, or any call snapshot has a dead SP-derived x20).
    bool has_dead_sp_x20 = false;
    for (uint32_t c = 0u; c < k; ++c) {
      const auto* snap = scratch.call_snap_by_inst[sites[c].call_inst_id];
      if (!snap) return 0u;
      const uint32_t x20v = snap->gp[20];
      if (x20v < fn.num_insts && fn.insts[x20v].dead &&
          (sp.is_derived(x20v) || sp.has_offset(x20v))) {
        has_dead_sp_x20 = true;
        break;
      }
    }
    // #10016, test_forwarded_receiver_result (2108). In a two-call
    // receiver thunk, the first BL receives the incoming X20 in X0.
    // Its X0 result becomes X20 at the terminal BL. Prove both snapshots
    // and a straight-line return, with the saved X20 slot reserved for
    // this transfer. An extra call could consume another receiver.
    const bool forwarded_receiver = [&] {
      if (!allow_joined_without_gap || !x20_saved || !reads_entry_x20 ||
          error_test || k != 2u || non_trap_calls != 2u || fn.num_blocks != 1u ||
          !is_split_prol || local_bytes || !fp_pair_count || !fn.terms ||
          fn.terms[0].op != TERM_RET || fn.word_count < total_pairs + 2u)
        return false;
      const uint32_t first = sites[0].call_inst_id, last = sites[1].call_inst_id;
      const auto* a = scratch.call_snap_by_inst[first];
      const auto* b = scratch.call_snap_by_inst[last];
      const uint32_t x20 = a->gp[20];
      return x20 < first && first < last && fn.insts[first].op == OP_CALL &&
          fn.insts[last].op == OP_CALL && !fn.insts[first].dead &&
          fn.insts[first].width == 64u && fn.insts[x20].op == OP_CALLEE_SAVED &&
          fn.insts[x20].slot == kSlotX0 + 20u && a->gp[0] == x20 &&
          b->gp[20] == first && b->gp[0] != first &&
          fn.dec[fn.word_count - total_pairs - 2u].pc == fn.insts[last].pc;
    }();
    // #10016, test_resume_swift_error_carrier. Swift may save X21 in
    // another nonvolatile GP instead of the frame. Only a matched
    // restore/call/capture can update that GP. A plain AAPCS64 call can
    // occur before the error check, so test the captured value, not X21.
    uint8_t carrier_slot = 0u;
    uint32_t carrier_test = 0u;
    bool has_error_capture = false;
    // #10016, test_resume_swift_error_carrier. A shared epilogue can
    // precede the remaining calls. Each throwing call restores X21 from
    // the same saved GP, captures X21 immediately, and either tests it
    // or branches directly to the common restore. No edge may enter the
    // middle of a transfer. A first unconditional BL may seed the GP.
    auto interior_errors = [&]() -> bool {
      if (prol_start || has_split_str_stur || error_test || notify_pc || fp_pair_count ||
          (seen_saved_regs & (1u << 21u)) || !fn.blk_start || !fn.num_blocks ||
          fn.dec[fn.word_count - 1u].kind == DEC_RET || (is_split_prol && local_bytes))
        return false;
      const uint32_t fp = total_pairs + (is_split_prol ? 0u : 1u);
      uint32_t ret = 0u;
      for (uint32_t i = 0u; i < fn.word_count; ++i) {
        if (fn.dec[i].kind != DEC_RET) continue;
        if (ret) return false;
        ret = i;
      }
      if (ret <= 2u * fp + 2u || fn.dec[fp].kind != DEC_FP_FROM_SP) return false;
      const uint32_t restore = ret - fp - 1u;
      const uint32_t reg = fn.dec[restore].rm;
      if (!is_gp_move(fn.dec[restore], 21u, reg) || reg == 20u) return false;
      uint8_t slot = 0u;
      for (uint32_t j = 0u; j < gp_pairs * 2u; ++j)
        if (pairs[j / 2u][j % 2u] == reg) slot = static_cast<uint8_t>(12u + j);
      if (!slot) return false;
      const bool entry = is_gp_move(fn.dec[fp + 1u], reg, 21u);
      auto protected_gp = [&](uint32_t r) { return r == reg || r == 21u; };
      auto site_at = [&](uint64_t pc) {
        for (uint32_t c = 0u; c < k; ++c)
          if (fn.insts[sites[c].call_inst_id].pc == pc) return c;
        return k;
      };
      auto interior_label = [&](uint32_t begin, uint32_t end) {
        for (uint32_t b = 1u; b < fn.num_blocks; ++b)
          if (fn.blk_start[b] > begin && fn.blk_start[b] <= end) return true;
        return false;
      };
      if (interior_label(restore, ret)) return false;
      uint32_t checked = 0u, calls = 0u, first_test = 0u;
      bool notified = false;
      for (uint32_t i = fp + (entry ? 2u : 1u); i < fn.word_count; ++i) {
        if (i == restore) { i = ret; continue; }
        const auto& d = fn.dec[i];
        const bool seed = !entry && calls == 0u && d.kind == DEC_BL;
        if (seed || is_gp_move(d, 21u, reg)) {
          uint32_t call = i;
          if (!seed) {
            ++call;
            while (call < fn.word_count && fn.dec[call].rd < 8u &&
                   !protected_gp(fn.dec[call].rm) &&
                   is_gp_move(fn.dec[call], fn.dec[call].rd, fn.dec[call].rm)) ++call;
          }
          if (call + 2u >= fn.word_count || interior_label(i, call + 2u) ||
              (seed && interior_label(0u, i))) return false;
          const auto& invoke = fn.dec[call];
          const auto& branch = fn.dec[call + 2u];
          if ((invoke.kind != DEC_BL && invoke.kind != DEC_BLR) ||
              (invoke.kind == DEC_BLR && (invoke.flags || protected_gp(invoke.rn))) ||
              !is_gp_move(fn.dec[call + 1u], reg, 21u)) return false;
          const uint32_t c = site_at(invoke.pc);
          if (c == k) return false;
          if ((branch.kind == DEC_CBZ || branch.kind == DEC_CBNZ) && branch.rd == 21u &&
              branch.width == 64u && (call + 3u == restore || branch.target_idx == restore)) {
            if (!first_test) first_test = call + 2u;
            plan[c].checked_error = true;
            ++checked;
          } else if (branch.kind != DEC_B || branch.target_idx != restore) return false;
          plan[c].capture_error = true;
          ++calls;
          i = call + 2u;
          continue;
        }
        // The allocation arm publishes X0, not the post-notification X21.
        if (is_gp_move(d, reg, 0u)) {
          if (!entry || reg != 19u || notified || i + 6u >= fn.word_count ||
              fn.dec[i - 1u].kind != DEC_BL || interior_label(i - 1u, i + 6u)) return false;
          const auto& page = fn.dec[i + 1u];
          const auto& load = fn.dec[i + 2u];
          const auto& copy = fn.dec[i + 3u];
          if (page.kind != DEC_ADRP || page.rd < 8u || page.rd >= 16u ||
              load.kind != DEC_MEM_LOAD || load.flags != DEC_FLAG_FP_SIMD ||
              load.width != 128u || load.addr_mode != ADDR_UNSIGNED_OFFSET ||
              load.rd != 0u || load.rn != page.rd || copy.kind != DEC_MEM_STORE ||
              copy.flags != DEC_FLAG_FP_SIMD || copy.width != 128u ||
              copy.addr_mode != ADDR_UNSIGNED_OFFSET || copy.rn != 1u || copy.rd ||
              copy.imm_s || !is_gp_move(fn.dec[i + 4u], 21u, 0u) ||
              fn.dec[i + 5u].kind != DEC_BL || fn.dec[i + 6u].kind != DEC_B ||
              fn.dec[i + 6u].target_idx != restore) return false;
          const uint32_t c = site_at(fn.dec[i + 5u].pc);
          if (c == k) return false;
          const auto* sn = scratch.call_snap_by_inst[sites[c].call_inst_id];
          if (!sn || sn->gp[0] >= fn.num_insts || fn.insts[sn->gp[0]].pc != fn.dec[i - 1u].pc ||
              sn->gp[19] != sn->gp[0] || sn->gp[21] != sn->gp[0]) return false;
          notified = true;
          plan[c].publish_error = true;
          ++calls;
          i += 6u;
          continue;
        }
        if (protected_gp(d.rd) || protected_gp(d.rn) || protected_gp(d.rm) ||
            d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) return false;
        if (!x20_saved && (d.rd == 20u || d.rm == 20u ||
            (d.rn == 20u && d.kind != DEC_MEM_LOAD && d.kind != DEC_MEM_STORE &&
             d.kind != DEC_LDP))) return false;
        switch (d.kind) {
          case DEC_BL: ++calls; break;
          case DEC_CBZ: case DEC_CBNZ: case DEC_B_COND: case DEC_B:
          case DEC_TBZ: case DEC_TBNZ:
            if (d.target_idx <= fp + (entry ? 1u : 0u) || d.target_idx >= fn.word_count ||
                (d.target_idx > restore && d.target_idx <= ret)) return false;
            break;
          case DEC_ADD_IMM: case DEC_SUB_IMM: case DEC_ADD_REG: case DEC_SUB_REG:
          case DEC_SUB_EXT: case DEC_LOGIC_REG: case DEC_MOVZ: case DEC_MOVN:
          case DEC_ADRP: case DEC_LDP: case DEC_STP: case DEC_MEM_LOAD:
          case DEC_MEM_STORE: case DEC_COND_SEL: case DEC_TRAP:
            break;
          default: return false;
        }
      }
      if (calls != k || checked < 2u || checked > 16u || !fn.dec[first_test].pc) return false;
      carrier_slot = slot;
      carrier_test = first_test;
      for (uint32_t c = 0u; c < k; ++c) plan[c].receiver_written = x20_saved;
      return true;
    };
    const bool interior = interior_errors();
    if (unsaved_receiver && !interior) return 0u;
    auto verify_error_carrier = [&]() -> bool {
      const uint32_t fp = total_pairs + (is_split_prol ? 0u : 1u);
      if (prol_start || error_test || has_split_str_stur || !fn.blk_start ||
          (seen_saved_regs & (1u << 21u)) || (is_split_prol && local_bytes) ||
          fn.word_count <= fp + total_pairs + 5u || fn.dec[fp].kind != DEC_FP_FROM_SP ||
          fn.dec[fn.word_count - 1u].kind != DEC_RET) return false;
      const auto& save = fn.dec[fp + 1u];
      const auto carrier = save.rd;
      const uint32_t restore = fn.word_count - total_pairs - (is_split_prol ? 2u : 3u);
      if (!is_gp_move(save, carrier, 21u) || carrier == 20u ||
          !is_gp_move(fn.dec[restore], 21u, carrier)) return false;
      uint8_t slot = 0u;
      for (uint32_t j = 0u; j < 2u * gp_pairs; ++j)
        if (pairs[j / 2u][j % 2u] == carrier) slot = static_cast<uint8_t>(12u + j);
      if (!slot || !fn.num_blocks || fn.blk_start[0] != 0u) return false;
      if (odd_error_frame && (!x20_saved || !no_caller_stack || slot < 14u ||
                              fp_pair_count || fn.num_blocks != 3u)) return false;
      bool bypass = false;
      // A malformed transfer can hide every remaining reference to the
      // incoming X21 in SSA, e.g. MOV X21,X20 before a throwing BL.
      // Do not fall back to ordinary saved-register spills in that case.
      for (uint32_t i = fp + 2u; i < restore; ++i) {
        const auto prev = fn.dec[i - 1u].kind;
        if ((prev == DEC_BL || prev == DEC_BLR) && is_gp_move(fn.dec[i], carrier, 21u)) {
          has_error_capture = true;
          break;
        }
      }
      if (!has_error_capture) return false;
      for (uint32_t b = 1u; b < fn.num_blocks; ++b)
        if (fn.blk_start[b] <= fn.blk_start[b - 1u]) return false;
      uint32_t next_block = 1u;
      auto protected_reg = [&](uint32_t r) { return r == carrier || r == 21u; };
      bool restoring = false, capturing = false, captured = false, pending_receiver = false;
      bool temporary = false;
      uint32_t call_count = 0u, test = 0u, temp_pc_idx = 0u;
      for (uint32_t i = fp + 2u; i < restore; ++i) {
        const auto& d = fn.dec[i];
        while (next_block < fn.num_blocks && fn.blk_start[next_block] < i) ++next_block;
        if ((restoring || capturing || pending_receiver || captured) &&
            next_block < fn.num_blocks && fn.blk_start[next_block] == i) return false;
        if (odd_error_frame) {
          if ((d.flags & DEC_FLAG_USES_SP) || d.rd == 28u || d.rn == 28u || d.rm == 28u ||
              d.rd == 29u || d.rn == 29u || d.rm == 29u ||
              (d.kind == DEC_MEM_LOAD && d.rn == 31u) || d.kind == DEC_STP ||
              d.kind == DEC_MEM_STORE || d.kind == DEC_BLR || d.kind == DEC_CBZ ||
              d.kind == DEC_CBNZ || d.kind == DEC_B_COND) return false;
          if (d.kind == DEC_TBZ || d.kind == DEC_TBNZ) {
            if (bypass || restoring || capturing || pending_receiver || captured || call_count != 1u ||
                d.target_idx != restore || protected_reg(d.rd)) return false;
            bypass = true;
            continue;
          }
        }
        if (capturing) {
          if (!is_gp_move(d, carrier, 21u)) return false;
          capturing = false;
          captured = true;
          continue;
        }
        if (d.kind == DEC_BL || d.kind == DEC_BLR) {
          if ((d.kind == DEC_BLR && protected_reg(d.rn)) || call_count >= k) return false;
          if (odd_error_frame && (call_count == 0u ? (restoring || !pending_receiver)
                                                    : (!bypass || !restoring || i + 2u != restore)))
            return false;
          uint32_t c = 0u;
          while (c < k && fn.insts[sites[c].call_inst_id].pc != d.pc) ++c;
          if (c == k) return false;
          if (temporary) {
            const auto* snap = scratch.call_snap_by_inst[sites[c].call_inst_id];
            if (call_count || !snap || snap->gp[21] >= fn.num_insts) return false;
            const auto& val = fn.insts[snap->gp[21]];
            if (val.dead || val.op != OP_MEM_LOAD || val.width != 64u ||
                val.pc != fn.dec[temp_pc_idx].pc || val.mem_bytes != 8u) return false;
            plan[c].temp_x21 = snap->gp[21];
            plan[c].has_temp_x21 = true;
          }
          plan[c].capture_error = restoring;
          plan[c].receiver_written = pending_receiver;
          ++call_count;
          capturing = restoring;
          restoring = pending_receiver = false;
          continue;
        }
        if (is_gp_move(d, 21u, carrier)) {
          if (restoring || (temporary && !call_count)) return false;
          temporary = false;
          restoring = true;
          continue;
        }
        if (restoring && !(d.rd < 8u && is_gp_move(d, d.rd, d.rm))) return false;
        if (d.kind == DEC_CBZ || d.kind == DEC_CBNZ || d.kind == DEC_B_COND) {
          if (pending_receiver || d.target_idx <= fp + 1u || d.target_idx > restore) return false;
          if (protected_reg(d.rd)) {
            if (temporary) {
              if (d.kind != DEC_CBZ || d.rd != 21u || d.width != 64u ||
                  d.target_idx != restore || i != temp_pc_idx + 1u) return false;
            } else {
              if (!captured || test || d.kind != DEC_CBNZ || d.width != 64u || !d.pc ||
                  (d.rd == 21u && !is_gp_move(fn.dec[i - 1u], carrier, 21u))) return false;
              test = i;
            }
          } else if (temporary) return false;
          captured = false;
          continue;
        }
        // A count may occupy X21 before the first throwing call. Mirror
        // that same live load at the intervening ordinary call.
        if (!x20_saved && i == fp + 2u && d.kind == DEC_MEM_LOAD && d.rd == 21u &&
            d.addr_mode == ADDR_UNSIGNED_OFFSET && d.width == 64u && !d.flags && d.rn < 8u) {
          temporary = true;
          temp_pc_idx = i;
          continue;
        }
        if (temporary && d.kind == DEC_SUB_IMM && d.rn == 21u && d.width == 64u &&
            !protected_reg(d.rd) && d.rd != 20u && d.rd != 31u && !d.flags) continue;
        switch (d.kind) {
          case DEC_ADD_IMM: case DEC_ADD_REG: case DEC_SUB_REG: case DEC_LOGIC_REG:
          case DEC_LOGIC_IMM: case DEC_MOVZ: case DEC_ADRP: case DEC_STP:
          case DEC_MEM_LOAD: case DEC_MEM_STORE:
            break;
          default: return false;
        }
        if (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX ||
            protected_reg(d.rd) || protected_reg(d.rn) || protected_reg(d.rm)) return false;
        if (d.rd == 20u && d.kind != DEC_MEM_STORE && d.kind != DEC_STP) {
          if (!x20_saved || pending_receiver || d.width != 64u ||
              !(is_gp_move(d, 20u, d.rm) || d.kind == DEC_ADD_REG)) return false;
          pending_receiver = true;
        }
      }
      if (!(test || (odd_error_frame && bypass)) || call_count != k ||
          temporary || pending_receiver || restoring || capturing)
        return false;
      carrier_slot = slot;
      carrier_test = test;
      return true;
    };
    // #10016, test_resume_two_error_checks. Both BLs publish Swift
    // errors into X19 with MOV X19,X21 and immediately test X21. An
    // intervening cleanup BL may destroy X21. The common epilogue must
    // restore it from X19, and no edge may enter a partial transfer.
    uint32_t second_test = 0u;
    auto verify_two_checks = [&]() -> bool {
      const uint32_t fp = total_pairs + 1u;
      if (!dual_exit || !fn.insn_to_blk || !x20_saved || fp_pair_count ||
          fp >= dual_exit || fn.dec[fp].kind != DEC_FP_FROM_SP || fn.dec[fp].imm_s != fsize - 16 ||
          !no_caller_stack || has_any_self_call || has_any_tailcall || fn.ret_abi_ambiguous ||
          error_test || !fn.has_ret_val || fn.ret_width != 64u || fn.ret_is_fp || fn.hfa_count ||
          fn.ret_gp_x1 != kNoVal ||
          (seen_saved_regs & (1u << 21u)) || !has_unresolved_gap) return false;
      for (uint32_t j = 2u; j < 2u * gp_pairs; ++j)
        if (pairs[j / 2u][j % 2u] == 19u) carrier_slot = static_cast<uint8_t>(12u + j);
      if (!carrier_slot) return false;
      auto mov = [](const DecInsn& d, uint32_t dst, uint32_t src) {
        return d.kind == DEC_LOGIC_REG && d.width == 64u && !d.flags &&
            d.subop == 4u && !d.aux && d.rn == 31u && d.rd == dst && d.rm == src;
      };
      auto protected_reg = [](uint32_t r) {
        return r == 19u || r == 20u || r == 21u || r == 28u || r == 29u || r == 30u;
      };
      if (!mov(fn.dec[dual_exit], 21u, 19u)) return false;
      bool receiver = false;
      uint32_t restore = 0u, calls = 0u;
      for (uint32_t i = fp + 1u; i < fn.word_count; ++i) {
        const auto& d = fn.dec[i];
        if (i == dual_exit) {
          if (restore || !carrier_test) return false;
          i += total_pairs + 2u;  // separately verified through RET
          continue;
        }
        if (mov(d, 20u, 0u)) {
          if (calls || receiver || fn.insn_to_blk[i]) return false;
          receiver = true;
          continue;
        }
        if (mov(d, 21u, 19u)) {
          if (restore || !carrier_test || second_test) return false;
          restore = i;
          continue;
        }
        if (d.kind == DEC_BL) {
          uint32_t c = 0u;
          while (c < k && fn.insts[sites[c].call_inst_id].pc != d.pc) ++c;
          if (c == k || !receiver || i + 1u >= fn.word_count) return false;
          const auto id = sites[c].call_inst_id;
          const auto* snap = scratch.call_snap_by_inst[id];
          if (!snap || fn.insts[id].op != OP_CALL || snap->gp[20] >= id) return false;
          const auto& ctx = fn.insts[snap->gp[20]];
          if (ctx.op != OP_PARAM || ctx.slot != kSlotX0 || ctx.width != 64u) return false;
          plan[c].receiver_written = !calls;
          if (!calls || restore) {
            if ((!calls && fn.insn_to_blk[i]) ||
                (restore && fn.insn_to_blk[restore] != fn.insn_to_blk[i]) ||
                i + 2u >= fn.word_count || fn.insn_to_blk[i] != fn.insn_to_blk[i + 2u] ||
                !mov(fn.dec[i + 1u], 19u, 21u)) return false;
            const auto& check = fn.dec[i + 2u];
            if (check.kind != DEC_CBZ || check.width != 64u || check.rd != 21u ||
                check.target_idx >= fn.word_count || check.target_idx <= (restore ? carrier_test : i + 2u) ||
                !check.pc) return false;
            plan[c].capture_error = true;
            if (!calls) carrier_test = i + 2u;
            else second_test = i + 2u;
            restore = 0u;
            i += 2u;
          } else if (i + 1u != dual_exit &&
                     (fn.dec[i + 1u].kind != DEC_B || fn.dec[i + 1u].target_idx != dual_exit)) {
            return false;
          }
          ++calls;
          continue;
        }
        if (restore && !(d.rd < 8u && mov(d, d.rd, d.rm))) return false;
        if (d.kind == DEC_B || d.kind == DEC_CBZ || d.kind == DEC_CBNZ || d.kind == DEC_B_COND) {
          if (!carrier_test || d.target_idx <= carrier_test || d.target_idx >= fn.word_count ||
              protected_reg(d.rd)) return false;
          continue;
        }
        switch (d.kind) {
          case DEC_MEM_LOAD: case DEC_MEM_STORE: case DEC_STP: case DEC_LDP:
          case DEC_SUB_IMM: case DEC_ADD_IMM: case DEC_LOGIC_REG: case DEC_MOVZ:
            break;
          default: return false;
        }
        if (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX ||
            (d.flags & DEC_FLAG_FP_SIMD) || protected_reg(d.rd) ||
            protected_reg(d.rn) || protected_reg(d.rm)) return false;
      }
      return calls == k && second_test && !restore;
    };
    if (dual_error && !verify_two_checks()) return 0u;
    // #10016, test_resume_mixed_receiver. Before any BL capture the
    // incoming X21 in a preserved GP. Only the zero-count edge may
    // bypass its stack spill. Require both restores to dominate RET
    // on their own paths, with no alternate entries into either path.
    auto verify_mixed_receiver = [&]() -> bool {
      if (!fn.insn_to_blk || fp_pair_count || !x20_saved || !reads_entry_x20 ||
          has_any_self_call || has_any_tailcall || error_test || fn.ret_abi_ambiguous ||
          !fn.has_ret_val || fn.ret_width != 64u || fn.ret_is_fp || fn.hfa_count ||
          fn.ret_gp_x1 != kNoVal || fn.word_count <= 2u * total_pairs + 14u) return false;
      const auto* d = fn.dec;
      const uint32_t fp = total_pairs + 2u, epi = fn.word_count - total_pairs - 3u;
      auto mov = [](const DecInsn& ins, uint32_t dst, uint32_t src) {
        return ins.kind == DEC_LOGIC_REG && ins.width == 64u && !ins.flags &&
            ins.subop == 4u && !ins.aux && ins.rn == 31u && ins.rd == dst && ins.rm == src;
      };
      const uint32_t saved = d[fp + 1u].rd;
      if (saved < 22u || saved >= 28u || !(seen_saved_regs & (1u << saved)) ||
          d[fp].kind != DEC_FP_FROM_SP || d[fp].imm_s != fsize - 16 ||
          !mov(d[fp + 1u], saved, 21u) || d[epi - 6u].kind != DEC_BL ||
          d[epi - 4u].kind != DEC_B ||
          !((mixed_slot(d[epi - 5u], DEC_MEM_LOAD, 21u, 8, false) && d[epi - 4u].target_idx == epi) ||
            (mixed_slot(d[epi - 5u], DEC_MEM_LOAD, saved, 8, false) && d[epi - 4u].target_idx == epi - 1u)) ||
          !mov(d[epi - 3u], 0u, d[epi - 3u].rm) || d[epi - 3u].rm == 21u ||
          d[epi - 2u].kind != DEC_BL || !mov(d[epi - 1u], 21u, saved) ||
          d[fn.word_count - 1u].kind != DEC_RET) return false;
      uint32_t spill = 0u, calls = 0u;
      for (uint32_t i = fp + 2u; i <= epi - 6u; ++i) {
        const auto& ins = d[i];
        if (ins.kind == DEC_BL) {
          if (!calls++) {
            uint32_t c = 0u;
            while (c < k && fn.insts[sites[c].call_inst_id].pc != ins.pc) ++c;
            if (c == k || !sites[c].capture_call_outputs ||
                sites[c].outgoing_frame_bytes != static_cast<uint32_t>(fsize)) return false;
            const auto* snap = scratch.call_snap_by_inst[sites[c].call_inst_id];
            if (!snap || snap->gp[20] >= fn.num_insts || !sp.has_offset(snap->gp[20]) ||
                sp.offset_of(snap->gp[20]) != base + 16) return false;
          }
          continue;
        }
        if (ins.rd == 21u || ins.rn == 21u || ins.rm == 21u) return false;
        if (!spill && ins.kind == DEC_CBZ) {
          if (calls != 1u || ins.width != 64u || ins.target_idx != epi - 3u ||
              i + 1u >= epi - 6u || !mixed_slot(d[i + 1u], DEC_MEM_STORE, saved, 8, false))
            return false;
          spill = ++i;
          continue;
        }
        if (!spill && (ins.rd == saved || ins.rm == saved)) return false;
        switch (ins.kind) {
          case DEC_B: case DEC_B_COND: case DEC_CBZ: case DEC_CBNZ: case DEC_TBZ: case DEC_TBNZ:
            if (!spill || ins.target_idx <= spill || ins.target_idx > epi - 6u) return false;
            break;
          case DEC_LDP: case DEC_STP: case DEC_MEM_LOAD: case DEC_MEM_STORE:
            if (ins.addr_mode == ADDR_PRE_INDEX || ins.addr_mode == ADDR_POST_INDEX ||
                (ins.rn == 31u && ins.imm_s < 16)) return false;
            break;
          case DEC_ADD_IMM: case DEC_ADD_REG: case DEC_SUB_REG: case DEC_SUB_IMM:
          case DEC_LOGIC_REG: case DEC_LOGIC_IMM: case DEC_ADRP: case DEC_MOVZ:
          case DEC_COND_SEL: case DEC_FP_MOV: case DEC_FP_CMP: break;
          default: return false;
        }
      }
      if (!spill || calls + 1u != k) return false;
      mixed_reload_pc = d[epi - 6u].pc;
      return true;
    };
    if (mixed_receiver) {
      if (!verify_mixed_receiver()) return 0u;
      // A stack-mode call alone cannot transport the stack receiver
      // and the post-call error across the two alternative exits.
      has_unresolved_gap = true;
    }
    const bool unverified_carrier = !dual_error && !interior && !notify_pc && !verify_error_carrier() && has_error_capture;
    if (notify_pc) {
      if (!no_caller_stack || !reads_entry_x20) return 0u;
      carrier_slot = 12u;
      bool found = false;
      for (uint32_t c = 0u; c < k; ++c) {
        const auto id = sites[c].call_inst_id;
        if (fn.insts[id].pc != notify_pc) continue;
        const auto* snap = scratch.call_snap_by_inst[id];
        if (found || !snap || snap->gp[0] >= id || fn.insts[snap->gp[0]].op != OP_CALL ||
            fn.insts[snap->gp[0]].pc + 24u != notify_pc ||
            snap->gp[19] != snap->gp[0] || snap->gp[21] != snap->gp[0]) return 0u;
        plan[c].capture_error = true;
        found = true;
      }
      if (!found) return 0u;
    }
    bool x20_receiver_mode = !error_test && x20_saved &&
        (has_dead_sp_x20 || carrier_slot || forwarded_receiver || receiver_copy);
    if (odd_error_frame && !carrier_slot) return 0u;
    // #10016, test_resume_saved_second_result. Preserve both words of a
    // final LDP X0,X1,[SP,#off] immediately after the last BL. The verified
    // epilogue below that load only restores saved registers and SP. The
    // resumption body returns X0 in C; its ABI would otherwise lose X1.
    uint32_t result_x1_offset = 0u;
    if (fn.num_blocks == 1u && !is_split_prol && !has_split_str_stur &&
        !fn.ret_abi_ambiguous && !fn.ret_is_fp && !fn.hfa_count &&
        fn.has_ret_val && fn.ret_width == 64u && fn.word_count >= total_pairs + 4u &&
        fn.dec[fn.word_count - 1u].kind == DEC_RET) {
      const uint32_t last = fn.word_count - total_pairs - 4u;
      const auto& load = fn.dec[last + 1u];
      if (fn.dec[last].kind == DEC_BL &&
          fn.insts[sites[k - 1u].call_inst_id].pc == fn.base_addr + last * 4ull &&
          load.kind == DEC_LDP && !load.flags && !load.subop && load.width == 64u &&
          load.rn == 31u && load.rd == 0u && load.rm == 1u &&
          load.addr_mode != ADDR_PRE_INDEX && load.addr_mode != ADDR_POST_INDEX &&
          load.imm_s >= 0 && load.imm_s + 16 <= fsize - save_bytes)
        result_x1_offset = static_cast<uint32_t>(load.imm_s) + 8u;
    }
    bool restore_saved_result = false;
    bool has_any_x20_off = false;

    // #10016 (4485), test_resume_saved_triple. Fill an interior X2 hole
    // for a *single* direct call with a proven X0:X1:X2 result forwarded
    // across nested calls. Verify the full-width saves and reloads as well
    // as SSA identity, so merely finding an older clobber is insufficient.
    uint32_t triple_site = kNoVal, triple_x2 = kNoVal;
    if (x20_receiver_mode && reads_entry_x20 && no_caller_stack && has_dead_sp_x20 &&
        !carrier_slot && fn.call_args && fn.cfg.dom_tin && fn.cfg.dom_tout) {
      for (uint32_t c = 0; c < k; ++c) {
        const auto id = sites[c].call_inst_id;
        const auto& call = fn.insts[id];
        if (call.op != OP_CALL || call.imm == fn.base_addr || call.call_arg_cnt != 4u ||
            call.call_arg_off > fn.num_call_args || fn.num_call_args - call.call_arg_off < 4u)
          continue;
        const auto* args = fn.call_args + call.call_arg_off;
        if (args[2] != kNoVal) continue;
        const auto* snap = scratch.call_snap_by_inst[id];
        if (triple_site != kNoVal || !snap || args[0] >= id || args[1] >= id ||
            snap->gp[2] >= id || args[3] >= id || fn.insts[args[3]].op != OP_CONST ||
            fn.insts[args[3]].width != 32u) return 0u;
        const auto& producer = fn.insts[args[0]];
        if (producer.op != OP_CALL || producer.imm == fn.base_addr || producer.dead ||
            call_has_live_clobber(args[0], REG_CLASS_VEC, 0u, 7u) ||
            call_has_live_clobber(args[0], REG_CLASS_GP, 3u, 7u) ||
            producer.block >= fn.num_blocks || call.block >= fn.num_blocks ||
            !fn.dominates(producer.block, call.block) || producer.pc < fn.base_addr ||
            ((call.pc - fn.base_addr) & 3u) || ((producer.pc - fn.base_addr) & 3u) ||
            call.pc < producer.pc || call.pc - producer.pc < 9u * 4u ||
            call.pc - fn.base_addr >= fn.word_count * 4ull) return 0u;
        const auto start = (producer.pc - fn.base_addr) / 4u;
        const auto end = (call.pc - fn.base_addr) / 4u;
        uint32_t saved_mask = 0u;
        for (uint32_t r = 0; r < 3u; ++r) {
          const auto val = snap->gp[r];
          if (val >= id || (r != 2u && val != args[r])) return 0u;
          const auto& g = fn.insts[val];
          const auto saved = fn.dec[start + 1u + r].rd;
          if (saved < 19u || saved > 28u || !(seen_saved_regs & (1u << saved)) ||
              (saved_mask & (1u << saved)) || !is_gp_move(fn.dec[start + 1u + r], saved, r) ||
              !is_gp_move(fn.dec[end - 5u + r], r, saved) ||
              g.width != 64u || g.dead || g.reg_class != REG_CLASS_GP ||
              (r && (g.op != OP_CALL_CLOBBER || g.src0 != args[0] ||
                     g.imm != r || g.subop != CLOBBER_FULL))) return 0u;
          saved_mask |= 1u << saved;
        }
        triple_site = c;
        triple_x2 = snap->gp[2];
      }
    }
    // A receiver PHI can join a stack address and an object pointer.
    // Keep the bank's physical X20 only when each incoming path has the
    // very same SSA value at its last call (or at function entry). Stop at
    // each call, since its receiver is checked independently below.
    auto receiver_in_bank = [&](uint32_t b, uint32_t id, uint32_t val) {
      if (!fn.pred_off || !fn.pred_src || !fn.phi_args) return false;
      uint32_t budget = 128u;
      auto check = [&](auto&& self, uint32_t block, uint32_t before,
                       uint32_t expected, uint32_t depth) -> bool {
        if (!budget || depth >= 16u || block >= fn.num_blocks || expected >= fn.num_insts)
          return false;
        --budget;
        uint32_t last = kNoVal;
        for (uint32_t i = 0; i < k; ++i) {
          const auto candidate = sites[i].call_inst_id;
          if (candidate < before && fn.insts[candidate].block == block &&
              (last == kNoVal || candidate > last)) last = candidate;
        }
        if (last != kNoVal) {
          const auto* snap = scratch.call_snap_by_inst[last];
          return snap && snap->gp[20] == expected;
        }
        const auto& p = fn.insts[expected];
        if (!block) return p.op == OP_CALLEE_SAVED && p.slot == kSlotX0 + 20u;
        const bool join = p.op == OP_PHI && p.block == block;
        const auto begin = fn.pred_off[block], end = fn.pred_off[block + 1u];
        if (begin >= end || (join && (p.phi_cnt != end - begin ||
            p.phi_off > fn.num_phi_args || p.phi_cnt > fn.num_phi_args - p.phi_off))) return false;
        for (uint32_t i = begin; i < end; ++i) {
          const auto pred = fn.pred_src[i];
          uint32_t incoming = expected;
          if (join) {
            incoming = kNoVal;
            for (uint32_t j = 0; j < p.phi_cnt; ++j) {
              const auto& edge = fn.phi_args[p.phi_off + j];
              if (edge.pred_blk == pred) incoming = edge.val;
            }
          }
          if (!self(self, pred, kNoVal, incoming, depth + 1u)) return false;
        }
        return true;
      };
      return check(check, b, id, val, 0u);
    };
    for (uint32_t c = 0u; c < k; ++c) {
      const auto& site = sites[c];
      const auto id = site.call_inst_id;
      const auto& v = fn.insts[id];
      const auto* snap = scratch.call_snap_by_inst[id];
      if (!snap) return 0u;
      // #10016: If another call strictly dominates this call (earlier in the same block
      // or in a strictly dominating block), hardware caller-saved GP registers in hex_bank
      // were definitely clobbered by a prior call, so a bare OP_PARAM(r) in snap->gp[r]
      // means the binary explicitly reloaded entry x_r from a callee-saved copy (e.g. mov x1, x19).
      bool call_dominates = false;
      for (uint32_t c2 = 0u; c2 < k; ++c2) {
        const uint32_t id2 = sites[c2].call_inst_id;
        if (id2 == id) continue;
        const uint32_t b2 = fn.insts[id2].block;
        if ((b2 == v.block && id2 < id) ||
            (b2 != v.block && fn.cfg.dom_tin && fn.cfg.dom_tout && fn.dominates(b2, v.block))) {
          call_dominates = true;
          break;
        }
      }
      const bool is_tail = (v.op == OP_TAILCALL);
      if (!snap || site.has_proto || site.ret_only_bound ||
          (v.op != OP_CALL && v.op != OP_ICALL && !is_tail) ||
          (v.call_arg_flags & IR_CALL_ARG_MISSING_WIDE)) return 0u;
      if (is_tail) {
        // #10016 (R11 G1-C5, R13 Agent F): Allow direct (subop==0, DEC_B_TAIL) and
        // indirect (subop==1, DEC_BR) OP_TAILCALL when SP is restored to 0 and the
        // immediately preceding epilogue matches the prologue save/restore layout.
        const uint64_t tpc = v.pc - fn.base_addr;
        if (!sp.has_offset(snap->sp) || sp.offset_of(snap->sp) != 0 ||
            (tpc % 4u) != 0u || tpc / 4u >= fn.word_count ||
            !verify_general_epilogue(static_cast<uint32_t>(tpc / 4u)))
          return 0u;
        if (v.subop == 0u) {
          if ((v.imm >= fn.base_addr && v.imm < fn.base_addr + static_cast<uint64_t>(fn.word_count) * 4ULL) ||
              fn.dec[tpc / 4u].kind != DEC_B_TAIL)
            return 0u;
        } else if (v.subop == 1u) {
          if (fn.dec[tpc / 4u].kind != DEC_BR ||
              v.src0 >= fn.num_insts || fn.insts[v.src0].dead ||
              fn.insts[v.src0].reg_class != REG_CLASS_GP ||
              fn.insts[v.src0].width != 64u ||
              sp.is_derived(v.src0) || sp.has_offset(v.src0))
            return 0u;
        } else {
          return 0u;
        }
      } else {
        if (!sp.has_offset(snap->sp) || sp.offset_of(snap->sp) != base ||
            !sp.has_offset(snap->gp[29]) || sp.offset_of(snap->gp[29]) != -16)
          return 0u;
      }
      if (x20_receiver_mode) {
        const uint32_t x20v = snap->gp[20];
        const bool x20_is_entry = x20v < fn.num_insts &&
            all_reaching_leaves(fn, x20v, scratch.ms, [&](const IrInst& leaf) {
              return leaf.op == OP_CALLEE_SAVED && leaf.slot == kSlotX0 + 20u;
            });
        if (carrier_slot && !plan[c].receiver_written) {
          // Every X20 assignment reaches its next call without a branch.
          // At a later join keep the physical receiver on each incoming path.
          plan[c].keep_receiver = true;
        } else if (sp.has_offset(x20v)) {
          const int64_t off = sp.offset_of(x20v);
          // An interior error join may finish by forwarding a local
          // receiver at the exact frame base to the last throwing call.
          if (carrier_slot && !(interior && off == base && plan[c].capture_error &&
                                !plan[c].checked_error && v.op == OP_CALL)) return 0u;
          if (mixed_receiver && off != base + 16) return 0u;
          if (is_tail || off < base || off >= -save_bytes) {
            if (triple_site != kNoVal) return 0u;
            if (x20v < fn.num_insts && fn.insts[x20v].dead) return 0u;
            x20_receiver_mode = false;
            has_any_x20_off = false;
            for (uint32_t j = 0u; j <= c; ++j) {
              plan[j].has_x20_off = false;
              plan[j].x20_off = 0;
            }
          } else {
            plan[c].has_x20_off = true;
            plan[c].x20_off = off;
            has_any_x20_off = true;
          }
        } else if (triple_site != kNoVal && !is_tail && x20v < fn.num_insts &&
                   fn.insts[x20v].dead && fn.insts[x20v].op == OP_PHI) {
          if (!receiver_in_bank(v.block, id, x20v)) return 0u;
          plan[c].keep_receiver = true;
        } else if (!x20_is_entry) {
          // #10016 (R16 Role D): When x20_receiver_mode is active (e.g. mixed Swift
          // stack-derived and heap/pointer self receivers), forward live clobber-free
          // 64-bit GP x20 values into hex_bank[receiver_slot] instead of silently
          // wiping earlier has_x20_off sites (which drops x20 = sp + off at runtime).
          const bool ok_live_x20 = !is_tail && x20v < fn.num_insts && !fn.insts[x20v].dead &&
              (fn.insts[x20v].reg_class == REG_CLASS_GP || fn.insts[x20v].reg_class == REG_CLASS_SP) &&
              fn.insts[x20v].width == 64u && !sp.is_derived(x20v) && !has_call_clobber_dep(x20v);
          bool ok_dead_x20_load = false;
          if (!ok_live_x20 && !is_tail && x20v < id && x20v < fn.num_insts && fn.insts[x20v].dead &&
              fn.insts[x20v].op == OP_MEM_LOAD && fn.insts[x20v].block == v.block &&
              fn.insts[x20v].width == 64u && fn.insts[x20v].mem_bytes == 8u &&
              fn.insts[x20v].src0 < fn.num_insts && !fn.insts[fn.insts[x20v].src0].dead &&
              !sp.is_derived(fn.insts[x20v].src0) && !has_call_clobber_dep(fn.insts[x20v].src0)) {
            ok_dead_x20_load = true;
            for (uint32_t k_i = x20v + 1u; k_i < id; ++k_i) {
              if (fn.insts[k_i].dead) continue;
              const auto op_k = fn.insts[k_i].op;
              if (op_k == OP_MEM_STORE || op_k == OP_CALL || op_k == OP_ICALL ||
                  op_k == OP_TAILCALL || op_k == OP_ATOMIC_STORE || op_k == OP_ATOMIC_CAS ||
                  op_k == OP_ATOMIC_RMW) {
                ok_dead_x20_load = false;
                break;
              }
            }
          }
          // A dead ADD of the entry receiver and the same load already
          // mirrored into X8 is safe to reconstruct at the call. No second
          // memory read is allowed between the load and its use.
          bool receiver_add = false;
          if (carrier_slot && x20v < id && x20v < fn.num_insts) {
            const auto& add = fn.insts[x20v];
            if (add.dead && add.op == OP_ADD && add.width == 64u && add.block == v.block &&
                add.src0 < x20v && fn.insts[add.src0].op == OP_CALLEE_SAVED &&
                fn.insts[add.src0].slot == kSlotX0 + 20u && !fn.insts[add.src0].dead &&
                add.src1 < x20v &&
                add.src1 == snap->gp[8] && fn.insts[add.src1].op == OP_MEM_LOAD &&
                fn.insts[add.src1].width == 64u && fn.insts[add.src1].block == v.block &&
                !has_call_clobber_dep(add.src1)) {
              receiver_add = true;
              for (uint32_t t = add.src1 + 1u; t < id; ++t)
                if (!fn.insts[t].dead) receiver_add = false;
            }
          }
          // #10016, test_resume_mixed_receiver. Permit an otherwise
          // dead receiver PHI only for a verified stack record joined
          // with live pointer values. Never revive a memory read.
          const bool mixed_phi = mixed_receiver && x20v < fn.num_insts &&
              fn.insts[x20v].dead && fn.insts[x20v].op == OP_PHI &&
              fn.insts[x20v].width == 64u && !has_call_clobber_dep(x20v) &&
              all_reaching_leaves(fn, x20v, scratch.ms, [&](const IrInst& t) {
                const auto n = static_cast<uint32_t>(&t - fn.insts);
                if (t.width != 64u) return false;
                if (sp.is_derived(n))
                  return t.op == OP_ADD && sp.has_offset(n) && sp.offset_of(n) == base + 16;
                return !t.dead && t.reg_class == REG_CLASS_GP &&
                    (t.op == OP_CALL || (t.op == OP_MEM_LOAD && t.mem_bytes == 8u));
              });
          if (ok_live_x20 || ok_dead_x20_load || receiver_add || dual_error || receiver_copy || mixed_phi) {
            plan[c].has_x20_val = true;
            plan[c].x20_val = x20v;
          } else if (double_source != kNoVal && !is_tail && x20v < id) {
            // #10016, test_resume_saved_triples. Reuse physical X20 only
            // when the last call of every incoming edge already bound it.
            auto bound = [&](uint32_t b, uint32_t val) {
              for (uint32_t j = c; j > 0u; --j) {
                const auto prev = sites[j - 1u].call_inst_id;
                if (fn.insts[prev].block != b) continue;
                return scratch.call_snap_by_inst[prev]->gp[20] == val &&
                    (plan[j - 1u].has_x20_val || plan[j - 1u].keep_receiver);
              }
              return false;
            };
            if (!bound(v.block, x20v)) {
              const auto& phi = fn.insts[x20v];
              if (phi.op != OP_PHI || phi.slot != kSlotX0 + 20u ||
                  !fn.phi_args || phi.phi_cnt != 2u || phi.phi_off > fn.num_phi_args ||
                  phi.phi_cnt > fn.num_phi_args - phi.phi_off) return 0u;
              for (uint32_t j = 0u; j < phi.phi_cnt; ++j) {
                const auto& arm = fn.phi_args[phi.phi_off + j];
                if (!bound(arm.pred_blk, arm.val)) return 0u;
              }
            }
            plan[c].keep_receiver = true;
          } else if (double_source != kNoVal && is_tail) {
            // The verified epilogue restores entry X20 before this branch.
            if (x20v >= id || fn.insts[x20v].op != OP_MEM_LOAD) return 0u;
          } else {
            if (carrier_slot || mixed_receiver) return 0u;
            if (triple_site != kNoVal && !is_tail) return 0u;
            bool x20_dead_derived = false;
            if (reads_entry_x20 && x20v < fn.num_insts && fn.insts[x20v].dead) {
              if (sp.is_derived(x20v)) {
                x20_dead_derived = true;
              } else {
                const auto& xi = fn.insts[x20v];
                auto is_in_x20 = [&](uint32_t id) -> bool {
                  return id != kNoVal && id < fn.num_insts &&
                      all_reaching_leaves(fn, id, scratch.ms, [&](const IrInst& leaf) {
                        return leaf.op == OP_CALLEE_SAVED && leaf.slot == kSlotX0 + 20u;
                      });
                };
                if (is_in_x20(xi.src0) || is_in_x20(xi.src1) || is_in_x20(xi.src2))
                  x20_dead_derived = true;
              }
            }
            if (x20_dead_derived) return 0u;
            // If an earlier call already bound a provable stack x20 receiver (has_any_x20_off),
            // keep x20_receiver_mode active for provable sites instead of wiping earlier x20 bindings.
            if (!has_any_x20_off) {
              x20_receiver_mode = false;
              for (uint32_t j = 0u; j <= c; ++j) {
                plan[j].has_x20_off = false;
                plan[j].x20_off = 0;
                plan[j].has_x20_val = false;
                plan[j].x20_val = 0u;
              }
            }
          }
        }
      }
      if (v.op == OP_ICALL) {
        // #10016 (R11 G2 Fix B): Validate live 64-bit GP/SP indirect target in v.src0,
        // rejecting any dependency on an uncaptured OP_CALL_CLOBBER.
        if (v.src0 >= fn.num_insts || fn.insts[v.src0].dead ||
            (fn.insts[v.src0].reg_class != REG_CLASS_GP &&
             fn.insts[v.src0].reg_class != REG_CLASS_SP) ||
            fn.insts[v.src0].width != 64u || has_call_clobber_dep(v.src0))
          return 0u;
      }
      auto unchanged = [&](uint32_t val, uint8_t cls, uint32_t reg) {
        const bool materialized_clobber =
            (val < fn.num_insts && !fn.insts[val].dead && !has_call_clobber_dep(val));
        return all_reaching_leaves(fn, val, scratch.ms, [&](const IrInst& leaf) {
          return leaf.reg_class == cls && leaf.imm == reg &&
              (((!call_dominates || cls != REG_CLASS_GP) && leaf.op == OP_PARAM) ||
               (!materialized_clobber && leaf.op == OP_CALL_CLOBBER && leaf.subop == CLOBBER_FULL));
        });
      };
      if ((v.op == OP_ICALL || (is_tail && v.subop == 1u)) && snap->gp[8] == v.src0) {
        // Indirect call target in X8 (BLR X8): emit_resume_call mirrors hex_bank[8] = hex_bank[9].
        if (site.indirect_result_unknown) return 0u;
        plan[c].icall_x8 = true;
      } else if (sp.has_offset(snap->gp[8])) {
        // #10016 (R11 G2 Fix A): Validate snap->gp[8] directly against [base, -save_bytes)
        // independent of non-resumable bank fail-closed zeroing of site.indirect_result_offset.
        // Tailcalls tear down the frame before branching, so X8 cannot point into stack_frame.
        if (is_tail) return 0u;
        const int64_t off = sp.offset_of(snap->gp[8]);
        // #10016 (2079, test_resume_spilled_entry_sp_x8): a live
        // add x8, x29, #16 saved to a local slot before the first BL
        // passes entry SP itself. Mirror its SSA value, never classify
        // caller memory as a local result buffer. The verified spill sets
        // no_caller_stack=false, so plan_resumes_x8_general forbids extra
        // spill space and stack_frame + fsize remains exactly entry SP.
        const uint32_t x8 = snap->gp[8];
        if (off == 0 && !no_caller_stack && c == 0u && v.block == 0u &&
            v.op == OP_CALL && x8 < id && fn.insts[x8].block == v.block &&
            !fn.insts[x8].dead && fn.insts[x8].op == OP_ADD &&
            fn.insts[x8].width == 64u && !has_call_clobber_dep(x8)) {
          bool local_spill = false;
          for (uint32_t j = x8 + 1u; j < id; ++j) {
            const auto& store = fn.insts[j];
            if (store.block == v.block && !store.dead && store.op == OP_MEM_STORE &&
                store.src1 == x8 && store.mem_bytes == 8u && sp.has_offset(store.src0) &&
                sp.offset_of(store.src0) >= base && sp.offset_of(store.src0) <= -save_bytes - 8) {
              local_spill = true;
              break;
            }
          }
          if (!local_spill) return 0u;
          plan[c].has_x8_val = true;
          plan[c].x8_val = x8;
        } else {
          if (off < base || off >= -save_bytes) return 0u;
          plan[c].has_x8_off = true;
          plan[c].x8_off = off;
        }
      } else if (site.indirect_result_unknown &&
                 (is_tail || sp.is_derived(snap->gp[8]) || has_call_clobber_dep(snap->gp[8]))) {
        // Fail closed on tailcall, SP-derived, or clobber-dependent unknown indirect result.
        return 0u;
      } else if (is_tail && sp.is_derived(snap->gp[8])) {
        // Fail closed on tailcall SP-derived X8.
        return 0u;
      } else if (!track_x8(snap->gp[8], call_dominates)) {
        // #10016 (R11 G2 Fix C / R13 W3 Agent B / R14 W2B Fix X-A): When track_x8 cannot track
        // all reaching x8 writes (including non-SP site.indirect_result_unknown such as x8 = a1 + off),
        // mirror snap->gp[8] directly via site.x8_expr, rejecting SP-derived X8, dead non-const/non-param
        // values, or any dependency on OP_CALL_CLOBBER.
        const uint32_t x8v = snap->gp[8];
        if (sp.is_derived(x8v) || x8v >= fn.num_insts || has_call_clobber_dep(x8v))
          return 0u;
        const auto& xi = fn.insts[x8v];
        const bool ok_const = xi.op == OP_CONST && xi.width <= 64u;
        const bool ok_gp =
            (!site.indirect_result_unknown || !xi.dead || xi.op == OP_PARAM) &&
            (xi.reg_class == REG_CLASS_GP || xi.reg_class == REG_CLASS_SP) &&
            (xi.width == 64u || xi.width == 32u);
        if (!ok_const && !ok_gp) return 0u;
        plan[c].has_x8_val = true;
        plan[c].x8_val = x8v;
      }
      uint32_t args_buf[16]{};
      uint32_t total_args = 0u;
      if (v.call_arg_cnt) {
        if (v.call_arg_cnt > 16u || !fn.call_args || v.call_arg_off > fn.num_call_args ||
            v.call_arg_cnt > fn.num_call_args - v.call_arg_off) return 0u;
        for (uint32_t a = 0u; a < v.call_arg_cnt; ++a)
          args_buf[total_args++] = fn.call_args[v.call_arg_off + a];
      } else {
        const uint32_t inline_args[] = {v.src0, v.src1, v.src2};
        const uint32_t start = (v.op == OP_ICALL || (is_tail && v.subop == 1u)) ? 1u : 0u;
        for (uint32_t a = start; a < 3u; ++a)
          if (inline_args[a] != kNoVal) args_buf[total_args++] = inline_args[a];
      }
      if (c == triple_site) args_buf[2] = triple_x2;
      uint32_t gp_cnt = 0u;
      bool seen_fp = false;
      for (uint32_t a = 0u; a < total_args; ++a) {
        const uint32_t arg = args_buf[a];
        if (arg >= fn.num_insts || fn.insts[arg].dead) return 0u;
        if (fn.insts[arg].reg_class == REG_CLASS_GP || fn.insts[arg].reg_class == REG_CLASS_SP) {
          if (seen_fp || gp_cnt >= 8u ||
              (fn.insts[arg].width != 64u && fn.insts[arg].width != 32u) ||
              snap->gp[gp_cnt] != arg)
            return 0u;
          if (sp.has_offset(arg)) {
            if (is_tail) return 0u;
            const int64_t off = sp.offset_of(arg);
            const bool local_word = notify_pc && v.pc == fn.dec[fn.word_count - 5u].pc &&
                gp_cnt == 0u && off == base + 8;
            if (!local_word && (off < base || off >= -save_bytes)) return 0u;
          }
          if (fn.insts[arg].width == 32u) plan[c].u32_mask |= static_cast<uint8_t>(1u << gp_cnt);
          ++gp_cnt;
        } else if (fn.insts[arg].reg_class == REG_CLASS_VEC) {
          seen_fp = true;
          const uint32_t w = fn.insts[arg].width;
          if (w != 32u && w != 64u && w != 128u) return 0u;
          bool matched_vec = false;
          for (uint32_t r = 0u; r < 8u; ++r) {
            if (snap->vec[r] == arg) { matched_vec = true; break; }
          }
          if (!matched_vec) return 0u;
        } else {
          return 0u;
        }
      }
      // No inferred stack arguments, extra lanes, or implicit passthrough
      // on a self edge. The snapshot equality check above covers every GP.
      if (v.op == OP_CALL && v.imm == fn.base_addr &&
          (!has_any_self_call || !no_caller_stack || !self_gp_count ||
           gp_cnt != self_gp_count || seen_fp || site.indirect_result_unknown))
        return 0u;
      if (outgoing_error && id == outgoing_error_id && !gp_cnt) return 0u;
      plan[c].gp_cnt = static_cast<uint8_t>(gp_cnt);
      // #10016 (R13 Wave 3 G2, test_resumable_frame_general_r13_g2_extra_gp):
      // Mirror omitted GP lanes (gp[gp_cnt..7]) for reloaded entry params, pure
      // constants (even if dead), or live clobber-free GP/SP values (strictly
      // bounded inside the local frame below saved regs when SP-derived).
      for (uint32_t r = gp_cnt; r < 8u; ++r) {
        const uint32_t gv = snap->gp[r];
        if (gv >= fn.num_insts) return 0u;
        // A cleanup BL may take the saved third word in X0.
        if (triple_site != kNoVal && gv == triple_x2 && r == 0u && v.op == OP_CALL) {
          plan[c].extra_gp_mask |= 1u;
          plan[c].extra_gp_vals[0] = gv;
          continue;
        }
        // #10016, 1550/3844, test_resume_saved_second_result. A BL result
        // saved from X1 and copied back after another BL can be dead until
        // the call snapshots are consumed. Even X1 -> X1 needs a reload:
        // the intervening call replaced the register bank. Only capture a
        // full GP pair from an earlier direct producer in straight-line code.
        const auto& saved = fn.insts[gv];
        // #10016, test_resume_saved_triples. A prior BL returned X0..X2.
        // Consecutive copies into distinct preserved registers and the
        // snapshot at this call prove the value even after another BL.
        // X1 -> X1 needs the same reload as X2 -> X0.
        if (double_source != kNoVal && r <= 2u && saved.op == OP_CALL_CLOBBER &&
            saved.subop == CLOBBER_FULL && saved.reg_class == REG_CLASS_GP &&
            saved.imm >= 1u && saved.imm <= 2u && saved.width == 64u &&
            saved.src0 < gv && c && gv < sites[c - 1u].call_inst_id &&
            fn.insts[sites[c - 1u].call_inst_id].block == v.block) {
          const auto& prod = fn.insts[saved.src0];
          const auto& mid = fn.insts[sites[c - 1u].call_inst_id];
          if (prod.op != OP_CALL || prod.dead || prod.imm == fn.base_addr ||
              mid.op != OP_CALL || mid.pc >= v.pc ||
              (prod.block != v.block && (!fn.cfg.dom_tin || !fn.cfg.dom_tout ||
                                         !fn.dominates(prod.block, v.block))) ||
              prod.pc < fn.base_addr || fn.word_count < 4u ||
              (prod.pc - fn.base_addr) / 4u > fn.word_count - 4u ||
              call_has_live_clobber(saved.src0, REG_CLASS_VEC, 0u, 3u)) return 0u;
          const auto* copy = fn.dec + (prod.pc - fn.base_addr) / 4u + 1u;
          if (copy[0].kind == DEC_CBZ && copy[0].rd == 2u &&
              (prod.pc - fn.base_addr) / 4u + 4u < fn.word_count) ++copy;
          uint32_t used = 0u;
          for (uint32_t j = 0u; j < 3u; ++j) {
            const auto reg = copy[j].rd;
            if (reg > 28u || !(seen_saved_regs & (1u << reg)) ||
                !is_gp_move(copy[j], reg, j) || (used & (1u << reg))) return 0u;
            used |= 1u << reg;
          }
          saved_triple_mask |= 1u << saved.imm;
          plan[c].extra_gp_mask |= static_cast<uint8_t>(1u << r);
          plan[c].extra_gp_vals[r] = gv;
          continue;
        }
        if (result_x1_offset && saved.dead && saved.op == OP_CALL_CLOBBER && saved.subop == CLOBBER_FULL &&
            saved.reg_class == REG_CLASS_GP && saved.imm == 1u && saved.width == 64u &&
            r <= 1u && fn.num_blocks == 1u && c >= 2u && v.op == OP_CALL &&
            saved.src0 < gv && gv < sites[c - 1u].call_inst_id &&
            sites[c - 1u].call_inst_id < id) {
          const auto& producer = fn.insts[saved.src0];
          if (producer.op != OP_CALL || producer.dead || producer.imm == fn.base_addr ||
              !live_used[saved.src0] || call_has_live_clobber(saved.src0, REG_CLASS_VEC, 0u, 3u))
            return 0u;
          plan[c].extra_gp_mask |= static_cast<uint8_t>(1u << r);
          plan[c].extra_gp_vals[r] = gv;
          restore_saved_result = true;
          continue;
        }
        // #10016, test_resume_conditional_self_bank. BL self can return
        // on just one incoming edge. An omitted GP entry argument still
        // needs a reload if the snapshot proves the original OP_PARAM on
        // every edge. Mixed PARAM/clobber PHIs retain their bank value.
        const bool recursive_param = has_any_self_call && r < self_gp_count &&
            !saved.dead && saved.op == OP_PARAM;
        // #10016, test_resume_swift_error_carrier. A guarded indirect
        // call can replace the bank on just one edge to a frame receiver.
        // Reload omitted entry lanes proven unchanged by SSA on both edges.
        const bool joined_param = !call_dominates && k == 2u && c == 1u &&
            v.op == OP_CALL && plan[c].has_x20_off && plan[0].has_x20_val &&
            fn.insts[sites[0].call_inst_id].op == OP_ICALL &&
            !saved.dead && saved.op == OP_PARAM && saved.imm == r;
        if (!recursive_param && !joined_param && unchanged(gv, REG_CLASS_GP, r)) continue;
        if ((call_dominates || recursive_param || joined_param) &&
            all_reaching_leaves(fn, gv, scratch.ms, [&](const IrInst& leaf) {
              return leaf.reg_class == REG_CLASS_GP && leaf.imm == r && leaf.op == OP_PARAM;
            })) {
          plan[c].extra_gp_mask |= static_cast<uint8_t>(1u << r);
          plan[c].extra_gp_vals[r] = gv;
          if (fn.insts[gv].width <= 32u) plan[c].u32_mask |= static_cast<uint8_t>(1u << r);
          continue;
        }
        const auto& gi = fn.insts[gv];
        const bool ok_const = (gi.op == OP_CONST && gi.width <= 64u &&
                               (gi.reg_class == REG_CLASS_GP || gi.reg_class == REG_CLASS_SP));
        const bool ok_gp_shape =
            (gi.reg_class == REG_CLASS_GP || gi.reg_class == REG_CLASS_SP) &&
            (gi.width == 32u || gi.width == 64u) &&
            (!sp.is_derived(gv) ||
             (!is_tail && sp.has_offset(gv) &&
              sp.offset_of(gv) >= base && sp.offset_of(gv) < -save_bytes));
        // #10016 (R16 Role R, 3584, test_resumable_frame_general_r16_r_dead_extra_gp):
        // Pre-call-ABI SSA DCE may kill pure GP arithmetic/select/shift args in
        // x3..x7 before attach_call_args_to_ssa runs. Allow reviving a dead GP
        // value into extra_gp_vals (restored by sweep_dead_ssa_after_callargs)
        // strictly when its entire dead dependency DAG consists of pure,
        // side-effect-free, clobber-free, non-callee-saved ops in reachable blocks.
        auto is_revivable_dead_gp = [&](uint32_t root) -> bool {
          if (!gi.dead || !ok_gp_shape) return false;
          uint32_t q[64]{};
          uint32_t vis[64]{};
          uint32_t qt = 0u, vc = 0u;
          auto push = [&](uint32_t id) -> bool {
            if (id == kNoVal) return true;
            if (id >= fn.num_insts) return false;
            if (!fn.insts[id].dead) return true;  // Already live & verified.
            for (uint32_t j = 0u; j < vc; ++j) if (vis[j] == id) return true;
            if (vc >= 64u || qt >= 64u) return false;
            vis[vc++] = id;
            q[qt++] = id;
            return true;
          };
          if (!push(root)) return false;
          for (uint32_t qh = 0u; qh < qt; ++qh) {
            const uint32_t id = q[qh];
            const auto& d = fn.insts[id];
            if (d.block >= fn.num_blocks || !fn.cfg.reachable_mask[d.block]) return false;
            if (sp.is_derived(id) &&
                (is_tail || !sp.has_offset(id) ||
                 sp.offset_of(id) < base || sp.offset_of(id) >= -save_bytes))
              return false;
            switch (d.op) {
              case OP_CONST:
              case OP_PARAM:
              case OP_COPY:
              case OP_PHI:
              case OP_ADDR_GLOBAL:
              case OP_ADD:
              case OP_SUB:
              case OP_MUL:
              case OP_AND:
              case OP_OR:
              case OP_XOR:
              case OP_SHL:
              case OP_LSR:
              case OP_ASR:
              case OP_ROR:
              case OP_NEG:
              case OP_NOT:
              case OP_SEXT:
              case OP_ZEXT:
              case OP_CLZ:
              case OP_RBIT:
              case OP_REV:
              case OP_EXTR:
              case OP_BFM:
              case OP_FLAG_SUB:
              case OP_FLAG_ADD:
              case OP_FLAG_TST:
              case OP_SELECT:
                break;
              default:
                return false;
            }
            if (!push(d.src0) || !push(d.src1) || !push(d.src2)) return false;
            if (d.op == OP_PHI) {
              if (!fn.phi_args || d.phi_off > fn.num_phi_args ||
                  d.phi_cnt > fn.num_phi_args - d.phi_off)
                return false;
              for (uint32_t pi = 0u; pi < d.phi_cnt; ++pi) {
                if (!push(fn.phi_args[d.phi_off + pi].val)) return false;
              }
            }
          }
          return true;
        };
        const bool ok_live_gp = !gi.dead && ok_gp_shape;
        if ((ok_const || ok_live_gp || is_revivable_dead_gp(gv)) && !has_call_clobber_dep(gv)) {
          plan[c].extra_gp_mask |= static_cast<uint8_t>(1u << r);
          plan[c].extra_gp_vals[r] = gv;
          if (gi.width <= 32u) plan[c].u32_mask |= static_cast<uint8_t>(1u << r);
          continue;
        }
        return 0u;
      }
      // #10016 (R11 G2 Fix D + R13 G2): Mirror modified Q0..Q7 lanes into hex_bank[22..37]
      // via call-site mirroring when clobber-free, or write-site tracking (track_vec) when
      // a CFG join merges direct writes with OP_CALL_CLOBBER(v_r). Live-across-call vector
      // locals remain fail-closed in plan_resumes_x8_general.
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (unchanged(snap->vec[r], REG_CLASS_VEC, r)) continue;
        const uint32_t vv = snap->vec[r];
        if (vv >= fn.num_insts) return 0u;
        const auto& vi = fn.insts[vv];
        // #10016 (test_q0_zero_movi_and_scalar_q0_after_call / R16 Role X): preserve
        // gp_pairs == 0u fail-closed boundary on movi/mvni and non-load Q0..Q7 writes,
        // while allowing live OP_MEM_LOAD (e.g. 16-byte struct copy ldr q0; str q0).
        if (gp_pairs == 0u && !(vi.op == OP_MEM_LOAD && vi.width == 128u && sp.is_derived(vi.src0))) return 0u;
        const bool ok_w = (vi.width == 32u || vi.width == 64u || vi.width == 128u);
        if ((!vi.dead || vi.op == OP_PARAM) && vi.reg_class == REG_CLASS_VEC && ok_w && !has_call_clobber_dep(vv)) {
          plan[c].vec_mask |= static_cast<uint8_t>(1u << r);
          plan[c].vec_vals[r] = vv;
          continue;
        }
        if (track_vec(vv, r, call_dominates)) continue;
        return 0u;
      }
    }
    // #10016 (R17 Role D, corpus 1281/1308): A 2-non-trap-call function whose
    // stack-allocated object (has_unresolved_gap) is passed to a direct call and
    // later dispatched through an indirect call (OP_ICALL, e.g. virtual dtor)
    // cannot use entry_frame_steps, yet passes every resumable_frame_general
    // invariant. Keep the 3-call floor whenever any site has
    // indirect_result_unknown (preserving test_stack_arg_and_x8_cooccurrence_boundaries
    // Cases 1 & 2) or when allow_joined_without_gap is set.
    bool any_indirect_result_unknown = false;
    bool has_icall_site = false;
    for (uint32_t c = 0u; c < k; ++c) {
      if (sites[c].indirect_result_unknown) any_indirect_result_unknown = true;
      if (fn.insts[sites[c].call_inst_id].op == OP_ICALL) has_icall_site = true;
    }
    const bool allow_two_call_icall_gap =
        non_trap_calls == 2u && !allow_joined_without_gap &&
        has_unresolved_gap && has_icall_site && !any_indirect_result_unknown;
    if (double_source != kNoVal && (saved_triple_mask != 6u || !x20_receiver_mode ||
        !has_any_x20_off || carrier_slot)) return 0u;
    if (receiver_copy && (!no_caller_stack || !x20_receiver_mode || !plan[0].has_x20_val ||
        !plan[0].icall_x8 || plan[0].gp_cnt != 1u || plan[0].vec_mask != 3u)) return 0u;
    // #10016, test_joined_cursor_store (3009). Two direct sites
    // suffice when the second repeats with a proven cursor. Never count
    // the optional trap BL or combine this with an unknown X8 result.
    const bool direct_copy_loop = allow_joined_without_gap && non_trap_calls == 2u &&
        !has_icall_site && !any_indirect_result_unknown && no_caller_stack &&
        has_unresolved_gap && joined_copy_cursor(fn) != kNoVal;
    if (!direct_copy_loop && non_trap_calls < 3u && !has_any_x20_off && !allow_two_call_icall_gap &&
        !odd_error_frame && !context_carrier && !nullable_dispatch_start && !forwarded_receiver && !cursor_loop && !receiver_copy) return 0u;
    if (forwarded_receiver && (!plan[1].has_x20_val ||
        plan[1].x20_val != sites[0].call_inst_id)) return 0u;
    if (odd_error_frame && (non_trap_calls != 2u || has_icall_site || has_unresolved_gap ||
                            any_indirect_result_unknown)) return 0u;
    if (allow_joined_without_gap && reads_entry_x20 && !error_test && !x20_receiver_mode &&
        !(unsaved_receiver && interior))
      return 0u;
    if (!has_unresolved_gap && !no_caller_stack) {
      bool any_outgoing = false;
      bool any_needs_frame = false;
      for (uint32_t c = 0u; c < k; ++c) {
        if (sites[c].outgoing_frame_bytes != 0u) any_outgoing = true;
        if (!sites[c].frame_step &&
            (sites[c].capture_call_outputs || sites[c].indirect_result_unknown))
          any_needs_frame = true;
      }
      if (any_needs_frame && !any_outgoing) has_unresolved_gap = true;
    }
    if (outgoing_error && (!is_split_prol || gp_pairs != 1u || fp_pair_count || local_bytes ||
                           !no_caller_stack || carrier_slot || error_test)) return 0u;
    if (!has_unresolved_gap && !allow_joined_without_gap && !outgoing_error) return 0u;
    if (unverified_carrier) {
      out->unverified_error_carrier = true;
      return 0u;
    }
    if (split_base_save) {
      if (!no_caller_stack || stores_frame_pointer || fp_pair_count != 1u || error_test ||
          carrier_slot || !gp_pairs) return 0u;
      for (uint32_t c = 0u; c < k; ++c) {
        const auto& site = sites[c];
        if (fn.insts[site.call_inst_id].op != OP_CALL || site.outgoing_frame_bytes ||
            plan[c].has_x8_off || plan[c].has_x20_off) return 0u;
      }
    }
    out->split_base_save = split_base_save;
    // Commit generalized resumable frame and clear any partial bridge flags.
    if (triple_site != kNoVal) {
      const auto& consumer = fn.insts[sites[triple_site].call_inst_id];
      fn.call_args[consumer.call_arg_off + 2u] = triple_x2;
    }
    for (uint32_t c = 0u; c < k; ++c) {
      sites[c].outgoing_frame_bytes = 0u;
      sites[c].guard_before_escape = false;
      sites[c].capture_call_outputs = false;
      sites[c].pass_entry_vectors = false;
      sites[c].vector_bank_inout = false;
      sites[c].frame_step = false;
      sites[c].bridge_overrides = nullptr;
      sites[c].bridge_vec_mask = 0u;
      sites[c].bridge_gp_override_mask = 0u;
      sites[c].bridge_gp_prefix = plan[c].gp_cnt;
      sites[c].resume_arg_u32_mask = plan[c].u32_mask;
      sites[c].resume_has_x8_offset = plan[c].has_x8_off;
      sites[c].resume_x8_offset = plan[c].x8_off;
      sites[c].resume_capture_error = outgoing_error ? sites[c].call_inst_id == outgoing_error_id
                                                      : (carrier_slot && plan[c].capture_error) ||
              (mixed_receiver && fn.insts[sites[c].call_inst_id].pc == mixed_reload_pc);
      sites[c].resume_error_checked = interior && plan[c].checked_error;
      sites[c].resume_publish_error = interior && plan[c].publish_error;
      sites[c].resume_keep_receiver = plan[c].keep_receiver;
      sites[c].resume_has_temp_x21 = carrier_slot && plan[c].has_temp_x21;
      sites[c].resume_temp_x21 = plan[c].temp_x21;
      sites[c].resume_has_x20_offset = plan[c].has_x20_off;
      sites[c].resume_x20_offset = plan[c].x20_off;
      sites[c].has_resume_x20_val = plan[c].has_x20_val;
      sites[c].resume_x20_val = plan[c].x20_val;
      sites[c].has_resume_x8 = plan[c].has_x8_val;
      sites[c].resume_x8_val = plan[c].x8_val;
      sites[c].resume_icall_target_is_x8 = plan[c].icall_x8;
      sites[c].resume_vec_mask = plan[c].vec_mask;
      for (uint32_t r = 0u; r < 8u; ++r) sites[c].resume_vec_vals[r] = plan[c].vec_vals[r];
      sites[c].resume_extra_gp_mask = plan[c].extra_gp_mask;
      for (uint32_t r = 0u; r < 8u; ++r) sites[c].resume_extra_gp_vals[r] = plan[c].extra_gp_vals[r];
      // #10016 (R13 Wave 3 G2, test_resumable_frame_general_r13_g2_extra_gp):
      // Revive dead OP_PARAMs referenced by resume_extra_gp_vals / resume_x8_val so
      // ir_naming declares them and undeclared_ref_count stays 0.
      auto revive_dead_param = [&](uint32_t root) {
        uint32_t q[64]{};
        uint32_t seen[64]{};
        uint32_t qt = 0u, sc = 0u;
        auto push = [&](uint32_t id) {
          if (id >= fn.num_insts || sc >= 64u || qt >= 64u) return;
          for (uint32_t j = 0u; j < sc; ++j) if (seen[j] == id) return;
          seen[sc++] = id;
          q[qt++] = id;
        };
        push(root);
        for (uint32_t qh = 0u; qh < qt; ++qh) {
          auto& ins = fn.insts[q[qh]];
          if (ins.op == OP_PARAM && ins.dead) {
            ins.dead = 0u;
            if (ins.use_count < 0xffffu) ++ins.use_count;
          } else if (ins.op == OP_COPY && ins.src0 != kNoVal) {
            push(ins.src0);
          } else if (ins.op == OP_PHI && fn.phi_args &&
                     static_cast<uint64_t>(ins.phi_off) + ins.phi_cnt <= fn.num_phi_args) {
            for (uint32_t pi = 0u; pi < ins.phi_cnt; ++pi)
              push(fn.phi_args[ins.phi_off + pi].val);
          }
        }
      };
      // X0 may have no explicit users except the physical X20 transfer.
      if (dual_error && plan[c].has_x20_val) revive_dead_param(plan[c].x20_val);
      if (plan[c].has_x8_val) revive_dead_param(plan[c].x8_val);
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (plan[c].extra_gp_mask & (1u << r)) revive_dead_param(plan[c].extra_gp_vals[r]);
        if (plan[c].vec_mask & (1u << r)) revive_dead_param(plan[c].vec_vals[r]);
      }
    }
    if (outgoing_error) {
      out->resume_outgoing_error = true;
      out->error_carrier_slot = 13u;
    }
    if (carrier_slot) {
      out->bank_receiver = unsaved_receiver;
      out->allocated_error = notify_pc != 0u;
      out->error_carrier_slot = carrier_slot;
      out->error_test_pc = carrier_test ? fn.dec[carrier_test].pc : 0u;
      out->second_error_test_pc = second_test ? fn.dec[second_test].pc : 0u;
    }
    if (error_test) {
      out->error_test_pc = fn.dec[error_test].pc;
      out->cleanup_pc = fn.dec[cleanup].pc;
      out->receiver_offset = receiver_offset;
      out->cleanup_offset = cleanup_offset;
      for (uint32_t j = 0u; j < 2u * gp_pairs; ++j) {
        const auto reg = pairs[j / 2u][j % 2u];
        if (reg == 20u) out->receiver_slot = static_cast<uint8_t>(12u + j);
        if (reg == 21u) out->error_slot = static_cast<uint8_t>(12u + j);
      }
    } else if (x20_receiver_mode) {
      for (uint32_t j = 0u; j < 2u * gp_pairs; ++j) {
        if (pairs[j / 2u][j % 2u] == 20u) {
          out->receiver_slot = static_cast<uint8_t>(12u + j);
          break;
        }
      }
    }
    out->resume_x8_general = true;
    out->resume_byte_loop = byte_loop;
    out->mixed_receiver = mixed_receiver;
    out->resume_saved_doubles = double_source != kNoVal;
    out->resume_preserve_x21 = context_carrier != 0u;
    if (restore_saved_result) out->resume_result_x1_offset = result_x1_offset;
    out->resume_no_caller_stack = no_caller_stack;
    out->resume_pair_count = static_cast<uint8_t>(gp_pairs);
    for (uint32_t p = 0u; p < gp_pairs; ++p) {
      out->resume_pairs[p][0] = pairs[p][0];
      out->resume_pairs[p][1] = pairs[p][1];
      out->resume_pair_offs[p] = pair_offs[p];
    }
    out->resume_fp_pair_count = static_cast<uint8_t>(fp_pair_count);
    for (uint32_t p = 0u; p < fp_pair_count; ++p) {
      out->resume_fp_pairs[p][0] = fp_pairs[p][0];
      out->resume_fp_pairs[p][1] = fp_pairs[p][1];
      out->resume_fp_pair_offs[p] = fp_pair_offs[p];
    }
    return static_cast<uint32_t>(fsize);
  };
  // #10016, test_resume_receiver_record. A single BL passes a local
  // record in X0 and leaves X20 unchanged. CBNZ X21 skips the success
  // copy. A normal callee-saved input for X21 would test the entry value
  // instead of the error returned by BL. Prove the complete record transfer,
  // including the common epilogue and the actual SSA argument order.
  auto resume_receiver_record = [&]() -> uint32_t {
    if (!plan_guard_copy || variant != hex::abi::Arm64AbiVariant::AAPCS64 ||
        k != 1u || fn.num_blocks != 3u || !fn.terms || !fn.blk_start ||
        !fn.dec || fn.word_count != 20u || !scratch.call_snap_by_inst ||
        fn.ret_abi_ambiguous || fn.ret_is_fp || fn.hfa_count || !fn.has_ret_val ||
        fn.ret_width != 64u || fn.ret_gp_x1 != kNoVal) return 0u;
    auto& site = sites[0];
    const uint32_t id = site.call_inst_id;
    if (id >= fn.num_insts || !site.unprototyped_stack_args_unknown ||
        site.has_proto || site.ret_only_bound || site.outgoing_frame_bytes ||
        site.capture_call_outputs || site.frame_step || site.indirect_result_unknown ||
        site.pass_entry_vectors || site.abi.uses_x8_sret) return 0u;
    const auto& call = fn.insts[id];
    const auto* snap = scratch.call_snap_by_inst[id];
    const auto* d = fn.dec;
    if (!snap || call.op != OP_CALL || call.block || call.pc != d[11].pc ||
        call.imm - fn.base_addr < fn.word_count * 4ULL ||
        (call.call_arg_flags & IR_CALL_ARG_MISSING_WIDE) ||
        !fn.call_args || call.call_arg_cnt != 5u || call.call_arg_off > fn.num_call_args ||
        fn.num_call_args - call.call_arg_off < 5u ||
        fn.blk_start[1] != 13u || fn.blk_start[2] != 17u ||
        fn.terms[0].op != TERM_COND_ZERO || fn.terms[0].val != snap->gp[21] ||
        fn.terms[2].op != TERM_RET || fn.terms[2].val != id) return 0u;
    const auto* args = fn.call_args + call.call_arg_off;
    for (uint32_t r = 0u; r < 4u; ++r)
      if (args[r] >= id || args[r] != snap->gp[r] || fn.insts[args[r]].dead) return 0u;
    if (args[4] >= id || args[4] != snap->vec[0] || fn.insts[args[4]].dead ||
        snap->gp[8] >= id || fn.insts[snap->gp[8]].dead) return 0u;
    const auto& sp = scratch.sp_table;
    if (d[0].kind != DEC_SP_ADD_IMM || d[0].imm_s > -48 || d[0].imm_s < -512 ||
        d[0].imm_s % 16 || !sp.has_offset(args[0]) || sp.offset_of(args[0]) != d[0].imm_s ||
        !sp.has_offset(snap->sp) || sp.offset_of(snap->sp) != d[0].imm_s) return 0u;
    const int64_t frame = -d[0].imm_s;
    auto frame_pair = [&](const DecInsn& x, DecKind kind) {
      return x.kind == kind && x.addr_mode == ADDR_SIGNED_OFFSET && !x.flags &&
          x.width == 64u && !x.subop && x.rn == 31u && x.rd == 29u && x.rm == 30u &&
          x.imm_s == frame - 16;
    };
    if (!frame_pair(d[1], DEC_STP) || d[2].kind != DEC_FP_FROM_SP ||
        d[2].imm_s != frame - 16 || d[10].kind != DEC_ADD_IMM || d[10].rd != 0u ||
        d[10].rn != 31u || d[10].width != 64u || d[10].flags != DEC_FLAG_USES_SP ||
        d[10].imm_s || d[11].kind != DEC_BL || d[12].kind != DEC_CBNZ ||
        d[12].width != 64u || d[12].rd != 21u || d[12].target_idx != 17u ||
        !frame_pair(d[17], DEC_LDP) || d[18].kind != DEC_SP_ADD_IMM ||
        d[18].imm_s != frame || d[19].kind != DEC_RET || d[19].rn != 30u) return 0u;
    auto access = [](const DecInsn& x, DecKind kind, uint8_t reg, uint8_t base_reg,
                     int64_t off, uint8_t size) {
      return x.kind == kind && x.addr_mode == ADDR_UNSIGNED_OFFSET && !x.subop &&
          x.flags == (size == 16u ? DEC_FLAG_FP_SIMD : 0u) && x.aux == size &&
          x.rn == base_reg && x.rd == reg && x.imm_s == off;
    };
    const int64_t start = d[5].imm_s;
    const int64_t q = d[9].imm_s;
    if (q < 16 || q > frame - 32 || start < 0 || start > 65504 ||
        !access(d[3], DEC_MEM_LOAD, 3u, 0u, d[3].imm_s, 8u) ||
        !access(d[4], DEC_MEM_LOAD, 8u, 20u, start + 8, 8u) ||
        d[5].rd < 9u || d[5].rd > 15u ||
        !access(d[5], DEC_MEM_LOAD, d[5].rd, 20u, start, 1u) ||
        !access(d[6], DEC_MEM_STORE, d[5].rd, 31u, q - 16, 1u) ||
        !access(d[7], DEC_MEM_STORE, 8u, 31u, q - 8, 8u) ||
        !access(d[8], DEC_MEM_LOAD, 0u, 20u, start + 16, 16u) ||
        !access(d[9], DEC_MEM_STORE, 0u, 31u, q, 16u) ||
        !access(d[13], DEC_MEM_LOAD, 8u, 31u, q - 8, 8u) ||
        !access(d[14], DEC_MEM_STORE, 8u, 20u, start + 8, 8u) ||
        !access(d[15], DEC_MEM_LOAD, 0u, 31u, q, 16u) ||
        !access(d[16], DEC_MEM_STORE, 0u, 20u, start + 16, 16u)) return 0u;
    site.bridge_gp_prefix = 4u;
    site.has_resume_x8 = true;
    site.resume_x8_val = snap->gp[8];
    site.resume_vec_mask = 1u;
    site.resume_vec_vals[0] = args[4];
    out->resume_record_q_offset = static_cast<uint16_t>(q);
    out->resume_x8_general = true;
    return static_cast<uint32_t>(frame);
  };
  if (!out->resume_bytes) out->resume_bytes = resume_receiver_record();
  if (!out->resume_bytes) out->resume_bytes = resumable_frame_general(false);
  if (!out->resume_bytes) out->resume_bytes = resumable_stack_frame(false, true);
  if (!out->resume_bytes) out->resume_bytes = resumable_stack_frame(true, true);
  if (!out->resume_bytes && k == 1u && sites[0].unprototyped_stack_args_unknown &&
      !fn.ret_abi_ambiguous && fn.num_blocks > 1u)
    out->resume_bytes = resumable_frame_general(false, true);
  // #10016 (R14 Agent H4, test_resumable_frame_general_r14_h4_joined_and_frame_cap):
  // Post-join fallback for ambiguous-return functions that have no unresolved X8/stack
  // gap (e.g. OP_ICALL, loop FP PHIs, or save-only pre-index frames), only after all
  // existing planners fail so passing non-joined functions are untouched.
  if (!out->resume_bytes && fn.ret_abi_ambiguous)
    out->resume_bytes = resumable_frame_general(true);
  if (!out->resume_bytes && fn.ret_abi_ambiguous)
    out->resume_bytes = resumable_stack_frame(false, false);
  if (!out->resume_bytes && fn.ret_abi_ambiguous)
    out->resume_bytes = resumable_stack_frame(true, false);
  if (out->resume_bytes) {
    for (uint32_t c = 0u; c < k; ++c) {
      if (d1_site[c]) sites[c].outgoing_frame_bytes = 0u;
    }
  }
  }  // end ArenaScope sc

  if (out->resume_bytes) {
    auto* writes = hex::arena_alloc_zeroed<uint8_t>(out_arena, fn.num_insts);
    if (!writes) return HEX_ERR_OOM;
    for (uint32_t i = 0; i < write_count; ++i) writes[saved_write_ids[i]] = saved_write_regs[i];
    out->resume_inst_count = fn.num_insts;
    out->resume_writes = writes;
  }
  // Materialize directly in permanent storage after scratch has been
  // released. The snapshot belongs to fn, and alternative resume plans
  // have already cleared the masks for any bridges they replaced.
  for (uint32_t j = 0u; j < k; ++j) {
    auto& site = sites[j];
    if (!site.bridge_vec_mask && !site.bridge_gp_override_mask) continue;
    const auto* snap = fn.call_snaps && j < fn.num_call_snaps && fn.call_snaps[j].call_inst == site.call_inst_id
                           ? &fn.call_snaps[j] : find_snapshot(fn, site.call_inst_id);
    if (!snap) return HEX_ERR_INVALID_ARG;
    auto* ov = out_arena.alloc<SsaCallBridgeOverrides>(1u);
    if (!ov) return HEX_ERR_OOM;
    for (uint32_t r = 0u; r < 8u; ++r) {
      ov->vec_vals[r] = (site.bridge_vec_mask & (1u << r)) ? snap->vec[r] : kNoVal;
      ov->gp_vals[r] = (site.bridge_gp_override_mask & (1u << r)) ? snap->gp[r] : kNoVal;
    }
    site.bridge_overrides = ov;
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
    if (!s.has_arg_proto()) {
      if (table.resume_bytes) continue;
      // #10016 test_x8_local_result_binding. With a 1536-byte local
      // frame Clang's zero-init memset overwrites X1/X2 before BL. Keep
      // the trailing parameters live even when DCE pruned their only use.
      const auto& call = fn.insts[s.call_inst_id];
      const uint32_t vec_tail = (s.frame_tail && s.q0_input == SsaCallSite::Q0Input::Load)
          ? 1u : (s.frame_gp_mask ? static_cast<uint32_t>(s.frame_vec_prefix) : 0u);
      // #10016 (corpus 2991, test_aapcs64_x8_mixed_entry_and_captured_bank):
      // When bridge_vec_mask overrides trailing vector args, call.call_arg_cnt
      // includes those vector args, so resurrect untouched entry GP lanes from
      // s.bridge_gp_prefix rather than call.call_arg_cnt.
      const auto prefix = (vec_tail || s.bridge_vec_mask) ? s.bridge_gp_prefix : call.call_arg_cnt;
      if (!bind_entry_gp || !s.forward_entry_gp_tail || (!s.capture_call_outputs && s.indirect_result_offset >= 0) ||
          (s.unprototyped_stack_args_unknown && !s.outgoing_frame_bytes) || prefix >= 8u) continue;
      // #10016, test_frame_tail_transfer / test_terminal_frame_prepared_vectors.
      // Inserting the untouched GP suffix before prepared vector inputs must keep
      // the original loads live.
      uint32_t args[12]{};
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (s.arg_value_ids[r] >= fn.num_insts) return HEX_ERR_INVALID_ARG;
        args[r] = s.arg_value_ids[r];
      }
      if (vec_tail) {
        if (vec_tail > 4u || call.call_arg_cnt != prefix + vec_tail || !fn.call_args ||
            call.call_arg_off > fn.num_call_args ||
            prefix + vec_tail > fn.num_call_args - call.call_arg_off) return HEX_ERR_INVALID_ARG;
        for (uint32_t v = 0u; v < vec_tail; ++v) {
          args[8u + v] = fn.call_args[call.call_arg_off + prefix + v];
        }
      }
      const auto st = set_ssa_call_args(arena, fn, s.call_inst_id, args, 8u + vec_tail);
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
    const uint32_t cnt = s.has_arg_proto() ? (s.arg_count < HEX_TIL1_MAX_ARITY ? s.arg_count : HEX_TIL1_MAX_ARITY) : 0u;
    m.arg_count = cnt;
    for (uint32_t a = 0u; a < HEX_TIL1_MAX_ARITY; ++a) {
      m.arg_ssa_ids[a] = (a < cnt) ? s.arg_value_ids[a] : kNoVal;
    }
  }
  return w;
}

}  // namespace hex::decompiler::ir
