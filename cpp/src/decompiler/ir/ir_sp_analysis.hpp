#pragma once

#include <stddef.h>
#include <stdint.h>

#include <hex_core/hex_core.hpp>

#include "decompiler/ir/ir_core.hpp"

namespace hex::decompiler::ir {

// Three-level Kildall lattice for constant SP-relative offset provenance.
enum SpLatticeState : uint8_t {
  SP_UNDEF = 0u,
  SP_CONST = 1u,
  SP_OVERDEFINED = 2u,
};

struct SpOffsetTable {
  uint32_t inst_count = 0u;
  uint32_t entry_sp_id = kNoVal;
  uint8_t* state = nullptr;       // SpLatticeState per instruction
  int64_t* offset = nullptr;      // offset relative to entry_sp_id when state[id] == SP_CONST
  uint8_t* sp_derived = nullptr;  // 1 if value may depend on entry_sp_id (without reading memory)
  uint8_t* is_const = nullptr;    // 1 if resolved constant integer (including OP_COPY chains)
  uint64_t* const_val = nullptr;  // resolved constant value when is_const[id] == 1

  bool has_offset(uint32_t id) const {
    return state != nullptr && id < inst_count && state[id] == SP_CONST;
  }

  int64_t offset_of(uint32_t id) const {
    return has_offset(id) ? offset[id] : 0LL;
  }

  bool is_derived(uint32_t id) const {
    return sp_derived != nullptr && id < inst_count && sp_derived[id] != 0u;
  }

  bool has_const(uint32_t id, uint64_t* out = nullptr) const {
    if (is_const == nullptr || id >= inst_count || is_const[id] == 0u) return false;
    if (out != nullptr) *out = const_val[id];
    return true;
  }

  // O(1) resolution when both `addr_id` and `ref_sp_id` have entry-SP offsets;
  // falls back to walking full-width COPY/ADD/SUB chains from both values
  // to a common SSA base when the reference SP has no entry-SP offset
  // (e.g. post-VLA or post-join SP). No fixed hop limits.
  bool relative_offset(const IrInst* insts, uint32_t addr_id, uint32_t ref_sp_id,
                       int64_t* out_off) const {
    if (addr_id == kNoVal || ref_sp_id == kNoVal ||
        addr_id >= inst_count || ref_sp_id >= inst_count) {
      return false;
    }
    if (addr_id == ref_sp_id) {
      if (out_off) *out_off = 0LL;
      return true;
    }
    if (has_offset(addr_id) && has_offset(ref_sp_id)) {
      int64_t diff = 0LL;
      if (__builtin_sub_overflow(offset[addr_id], offset[ref_sp_id], &diff)) return false;
      if (out_off) *out_off = diff;
      return true;
    }
    if (!insts || has_offset(ref_sp_id)) return false;

    // Each traversable definition has one non-constant base. Normalize both
    // chains to a shared SSA value, not necessarily the architectural entry SP.
    // A direct ancestor match remains a fast path and needs only one walk.
    auto walk = [&](uint32_t cur, uint32_t stop, uint32_t& root, int64_t& acc) {
      for (uint32_t step = 0u; step < inst_count; ++step) {
        if (cur >= inst_count) return false;
        if (cur == stop) { root = cur; return true; }
        const IrInst& ins = insts[cur];
        const bool full_width = ins.width == 64u;
        if (full_width && ins.op == OP_COPY) {
          cur = ins.src0;
          continue;
        }
        if (full_width && (ins.op == OP_ADD || ins.op == OP_SUB)) {
          uint64_t imm = 0ULL;
          if (has_const(ins.src1, &imm)) {
            const int64_t delta = static_cast<int64_t>(imm);
            const bool ovf = ins.op == OP_ADD
                ? __builtin_add_overflow(acc, delta, &acc)
                : __builtin_sub_overflow(acc, delta, &acc);
            if (ovf) return false;
            cur = ins.src0;
            continue;
          }
          if (ins.op == OP_ADD && has_const(ins.src0, &imm)) {
            if (__builtin_add_overflow(acc, static_cast<int64_t>(imm), &acc)) return false;
            cur = ins.src1;
            continue;
          }
        }
        root = cur;
        return true;
      }
      return false;
    };
    uint32_t addr_root = kNoVal, ref_root = kNoVal;
    int64_t addr_delta = 0LL, ref_delta = 0LL;
    if (!walk(addr_id, ref_sp_id, addr_root, addr_delta)) return false;
    if (addr_root != ref_sp_id) {
      if (!walk(ref_sp_id, addr_root, ref_root, ref_delta) || addr_root != ref_root) return false;
    }
    int64_t diff = 0LL;
    if (__builtin_sub_overflow(addr_delta, ref_delta, &diff)) return false;
    if (out_off) *out_off = diff;
    return true;
  }
};

// Reusable O(1) stamp + worklist buffer for graph / memory-SSA walks.
struct MemSsaScratch {
  uint32_t* stamp = nullptr;
  uint32_t* worklist = nullptr;
  uint32_t cap = 0u;
  uint32_t cur_stamp = 0u;

  bool init(hex::Arena& arena, uint32_t inst_count) {
    const uint32_t alloc_n = (inst_count > 0u) ? inst_count : 1u;
    stamp = hex::arena_alloc_zeroed<uint32_t>(arena, alloc_n);
    worklist = arena.alloc<uint32_t>(alloc_n + 1u);
    if (!stamp || !worklist) {
      stamp = nullptr;
      worklist = nullptr;
      cap = 0u;
      cur_stamp = 0u;
      return false;
    }
    cap = inst_count;
    cur_stamp = 0u;
    return true;
  }

  uint32_t next_stamp() {
    if (cur_stamp == UINT32_MAX) {
      if (stamp && cap > 0u) hex::mem_set(stamp, 0, sizeof(uint32_t) * cap);
      cur_stamp = 0u;
    }
    return ++cur_stamp;
  }
};

namespace detail {

inline uint64_t mask_bits_u64(uint64_t v, uint8_t width) {
  if (width == 0u || width >= 64u) return v;
  return v & ((1ULL << width) - 1ULL);
}

inline bool is_sp_phi_or_copy_width(const IrInst& ins) {
  // WSP zero-extends the 32-bit result and cannot preserve an affine
  // relationship to the 64-bit entry SP, even for a zero immediate.
  return ins.width == 64u;
}

inline bool sp_addsub_shape(const IrInst& ins,
                            const SpOffsetTable& tbl,
                            uint32_t* out_base,
                            int64_t* out_delta) {
  if (!is_sp_phi_or_copy_width(ins)) return false;
  if (ins.op == OP_ADD) {
    uint64_t c = 0ULL;
    const bool c1 = tbl.has_const(ins.src1, &c);
    const bool c0 = tbl.has_const(ins.src0, nullptr);
    if (c1 && !c0) {
      *out_base = ins.src0;
      *out_delta = static_cast<int64_t>(c);
      return true;
    }
    if (c0 && !c1 && tbl.has_const(ins.src0, &c)) {
      *out_base = ins.src1;
      *out_delta = static_cast<int64_t>(c);
      return true;
    }
    return false;
  }
  if (ins.op == OP_SUB) {
    uint64_t c = 0ULL;
    if (tbl.has_const(ins.src1, &c) && !tbl.has_const(ins.src0, nullptr)) {
      const int64_t raw = static_cast<int64_t>(c);
      if (raw == INT64_MIN) return false;
      *out_base = ins.src0;
      *out_delta = -raw;
      return true;
    }
    return false;
  }
  return false;
}

}  // namespace detail

// Computes entry-SP offsets, lattice states, constant values, and SP-derived
// reachability across the full IR in O(V + E) time and O(V + E) temporary
// scratch memory. Never skips dead instructions (SsaCallRegSnapshot::sp can
// reference instructions marked dead by DCE while retaining immutable inputs).
inline bool compute_sp_offsets(hex::Arena& out_arena,
                               hex::Arena& scratch_arena,
                               const IrInst* insts,
                               uint32_t inst_count,
                               const PhiArg* phi_args,
                               uint32_t phi_arg_count,
                               SpOffsetTable* out) {
  if (!out) return false;
  *out = SpOffsetTable{};
  out->inst_count = inst_count;
  if (inst_count == 0u || !insts) return true;

  const uint32_t alloc_n = inst_count;
  out->state = hex::arena_alloc_zeroed<uint8_t>(out_arena, alloc_n);
  out->offset = hex::arena_alloc_zeroed<int64_t>(out_arena, alloc_n);
  out->sp_derived = hex::arena_alloc_zeroed<uint8_t>(out_arena, alloc_n);
  out->is_const = hex::arena_alloc_zeroed<uint8_t>(out_arena, alloc_n);
  out->const_val = hex::arena_alloc_zeroed<uint64_t>(out_arena, alloc_n);
  if (!out->state || !out->offset || !out->sp_derived || !out->is_const || !out->const_val) {
    return false;
  }

  hex::ArenaScope sc(scratch_arena);

  // Find architectural entry SP parameter.
  uint32_t entry_sp = kNoVal;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (insts[i].op == OP_PARAM && insts[i].reg_class == REG_CLASS_SP &&
        insts[i].slot == kSlotSP) {
      entry_sp = i;
      break;
    }
  }
  if (entry_sp == kNoVal) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (insts[i].op == OP_PARAM && insts[i].reg_class == REG_CLASS_SP) {
        entry_sp = i;
        break;
      }
    }
  }
  out->entry_sp_id = entry_sp;

  // Step 1: Cycle-safe O(N) resolution of OP_CONST / OP_COPY constant chains.
  {
    uint8_t* cstate = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, alloc_n);
    uint32_t* stack_id = scratch_arena.alloc<uint32_t>(alloc_n);
    uint32_t* stack_next = scratch_arena.alloc<uint32_t>(alloc_n);
    if (!cstate || !stack_id || !stack_next) return false;

    for (uint32_t start = 0u; start < inst_count; ++start) {
      if (cstate[start] != 0u) continue;
      uint32_t sp = 0u;
      uint32_t cur = start;
      while (cur < inst_count && cstate[cur] == 0u) {
        const IrInst& ins = insts[cur];
        if (ins.op == OP_CONST) {
          cstate[cur] = 2u;
          out->is_const[cur] = 1u;
          out->const_val[cur] = detail::mask_bits_u64(ins.imm, ins.width);
          break;
        }
        if (ins.op == OP_COPY && ins.src0 < inst_count) {
          cstate[cur] = 1u;
          stack_id[sp] = cur;
          stack_next[sp] = ins.src0;
          ++sp;
          cur = ins.src0;
          continue;
        }
        cstate[cur] = 2u;
        break;
      }
      while (sp > 0u) {
        --sp;
        const uint32_t node = stack_id[sp];
        const uint32_t dep = stack_next[sp];
        if (dep < inst_count && cstate[dep] == 2u && out->is_const[dep] != 0u) {
          out->is_const[node] = 1u;
          out->const_val[node] =
              detail::mask_bits_u64(out->const_val[dep], insts[node].width);
        }
        cstate[node] = 2u;
      }
    }
  }

  if (entry_sp == kNoVal) return true;

  // Step 2: Build reverse def -> user CSR over value-carrying operands (once, O(V + E)).
  uint32_t* use_off = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, alloc_n + 1u);
  uint32_t* use_cur = scratch_arena.alloc<uint32_t>(alloc_n);
  if (!use_off || !use_cur) return false;

  auto count_edge = [&](uint32_t def_id) {
    if (def_id < inst_count) ++use_off[def_id + 1u];
  };

  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = insts[i];
    if (ins.op == OP_NOP) continue;
    if (ins.op == OP_PHI) {
      if (phi_args && ins.phi_cnt > 0u && ins.phi_off <= phi_arg_count &&
          ins.phi_cnt <= phi_arg_count - ins.phi_off) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          const uint32_t pv = phi_args[ins.phi_off + k].val;
          if (pv != i) count_edge(pv);
        }
      }
    } else {
      if (ins.src0 != i) count_edge(ins.src0);
      if (ins.src1 != i && ins.src1 != ins.src0) count_edge(ins.src1);
      if (ins.src2 != i && ins.src2 != ins.src0 && ins.src2 != ins.src1) count_edge(ins.src2);
    }
  }
  for (uint32_t i = 0u; i < inst_count; ++i) use_off[i + 1u] += use_off[i];
  const uint32_t edge_total = use_off[inst_count];
  uint32_t* use_dst = scratch_arena.alloc<uint32_t>(edge_total > 0u ? edge_total : 1u);
  if (!use_dst) return false;
  for (uint32_t i = 0u; i < inst_count; ++i) use_cur[i] = use_off[i];

  auto add_edge = [&](uint32_t def_id, uint32_t user_id) {
    if (def_id < inst_count) use_dst[use_cur[def_id]++] = user_id;
  };
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = insts[i];
    if (ins.op == OP_NOP) continue;
    if (ins.op == OP_PHI) {
      if (phi_args && ins.phi_cnt > 0u && ins.phi_off <= phi_arg_count &&
          ins.phi_cnt <= phi_arg_count - ins.phi_off) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          const uint32_t pv = phi_args[ins.phi_off + k].val;
          if (pv != i) add_edge(pv, i);
        }
      }
    } else {
      if (ins.src0 != i) add_edge(ins.src0, i);
      if (ins.src1 != i && ins.src1 != ins.src0) add_edge(ins.src1, i);
      if (ins.src2 != i && ins.src2 != ins.src0 && ins.src2 != ins.src1) add_edge(ins.src2, i);
    }
  }

  // Step 3: Kildall lattice propagation (O(V + E), bounded ring buffer).
  const uint32_t q_cap = inst_count + 1u;
  uint32_t* queue = scratch_arena.alloc<uint32_t>(q_cap);
  uint8_t* in_q = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, alloc_n);
  if (!queue || !in_q) return false;
  uint32_t qh = 0u, qt = 0u;
  auto push_q = [&](uint32_t id) {
    if (id < inst_count && in_q[id] == 0u) {
      in_q[id] = 1u;
      queue[qt] = id;
      qt = (qt + 1u == q_cap) ? 0u : (qt + 1u);
    }
  };
  auto push_users = [&](uint32_t def_id) {
    for (uint32_t e = use_off[def_id]; e < use_off[def_id + 1u]; ++e) {
      push_q(use_dst[e]);
    }
  };

  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (i == entry_sp) {
      out->state[i] = SP_CONST;
      out->offset[i] = 0LL;
      continue;
    }
    const IrInst& ins = insts[i];
    bool eligible = false;
    if (ins.op == OP_COPY && detail::is_sp_phi_or_copy_width(ins) && ins.src0 < inst_count) {
      eligible = true;
    } else if (ins.op == OP_ADD || ins.op == OP_SUB) {
      uint32_t base = kNoVal;
      int64_t delta = 0LL;
      eligible = detail::sp_addsub_shape(ins, *out, &base, &delta) && base < inst_count;
    } else if (ins.op == OP_PHI && detail::is_sp_phi_or_copy_width(ins) &&
               phi_args && ins.phi_cnt > 0u && ins.phi_off <= phi_arg_count &&
               ins.phi_cnt <= phi_arg_count - ins.phi_off) {
      eligible = true;
    }
    out->state[i] = eligible ? SP_UNDEF : SP_OVERDEFINED;
  }

  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (out->state[i] != SP_UNDEF && use_off[i] < use_off[i + 1u]) {
      push_users(i);
    }
  }

  while (qh != qt) {
    const uint32_t id = queue[qh];
    qh = (qh + 1u == q_cap) ? 0u : (qh + 1u);
    in_q[id] = 0u;

    const uint8_t old_st = out->state[id];
    const int64_t old_off = out->offset[id];
    if (old_st == SP_OVERDEFINED) continue;

    const IrInst& ins = insts[id];
    uint8_t new_st = SP_OVERDEFINED;
    int64_t new_off = 0LL;

    if (ins.op == OP_COPY) {
      const uint32_t s0 = ins.src0;
      if (s0 < inst_count) {
        new_st = out->state[s0];
        new_off = out->offset[s0];
      }
    } else if (ins.op == OP_ADD || ins.op == OP_SUB) {
      uint32_t base = kNoVal;
      int64_t delta = 0LL;
      if (detail::sp_addsub_shape(ins, *out, &base, &delta) && base < inst_count) {
        if (out->state[base] == SP_UNDEF) {
          new_st = SP_UNDEF;
        } else if (out->state[base] == SP_CONST) {
          int64_t sum = 0LL;
          if (!__builtin_add_overflow(out->offset[base], delta, &sum)) {
            new_st = SP_CONST;
            new_off = sum;
          }
        }
      }
    } else if (ins.op == OP_PHI) {
      new_st = SP_UNDEF;
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        const uint32_t pv = phi_args[ins.phi_off + k].val;
        if (pv >= inst_count) {
          new_st = SP_OVERDEFINED;
          break;
        }
        const uint8_t ast = out->state[pv];
        if (ast == SP_OVERDEFINED) {
          new_st = SP_OVERDEFINED;
          break;
        }
        if (ast == SP_UNDEF) continue;
        if (new_st == SP_UNDEF) {
          new_st = SP_CONST;
          new_off = out->offset[pv];
        } else if (out->offset[pv] != new_off) {
          new_st = SP_OVERDEFINED;
          break;
        }
      }
    }

    if (new_st != old_st || (new_st == SP_CONST && new_off != old_off)) {
      out->state[id] = new_st;
      out->offset[id] = new_off;
      push_users(id);
    }
  }

  // Step 4: Forward BFS of sp_derived from entry_sp (does not traverse loads/calls).
  qh = qt = 0u;
  hex::mem_set(in_q, 0, alloc_n);
  auto push_derived = [&](uint32_t id) {
    if (id < inst_count && out->sp_derived[id] == 0u) {
      out->sp_derived[id] = 1u;
      queue[qt++] = id;
    }
  };
  push_derived(entry_sp);

  while (qh < qt) {
    const uint32_t def_id = queue[qh++];
    for (uint32_t e = use_off[def_id]; e < use_off[def_id + 1u]; ++e) {
      const uint32_t u = use_dst[e];
      if (out->sp_derived[u] != 0u) continue;
      const IrInst& ui = insts[u];
      bool propagates = false;
      switch (ui.op) {
        case OP_COPY:
        case OP_ADD:
        case OP_SUB:
        case OP_AND:
        case OP_OR:
        case OP_XOR:
        case OP_ZEXT:
        case OP_SEXT:
        case OP_PHI:
          propagates = true;
          break;
        case OP_SELECT:
          if (ui.reg_class != REG_CLASS_FLAGS &&
              (ui.src1 == def_id || ui.src2 == def_id)) {
            propagates = true;
          }
          break;
        default:
          break;
      }
      if (propagates) push_derived(u);
    }
  }

  return true;
}

// Determines whether bytes `[lo, hi)` written by `store` (or if `store` is
// another memory-SSA node, whether that node is reachable in memory SSA from
// `token` without `[lo, hi)` being completely overwritten on every path).
// Uses O(1) visited timestamps and arena worklist: zero 256-node cap, cycle-safe.
template <typename ResolveOffset>
inline bool memory_store_may_reach_fast(const IrInst* insts,
                                        uint32_t inst_count,
                                        const PhiArg* phi_args,
                                        uint32_t phi_count,
                                        uint32_t token,
                                        uint32_t store,
                                        int64_t lo,
                                        int64_t hi,
                                        ResolveOffset&& resolve_offset,
                                        MemSsaScratch& ms) {
  if (!insts || ms.stamp == nullptr || ms.worklist == nullptr || ms.cap < inst_count) {
    return true;
  }
  if (token == store || token >= inst_count) return true;

  const uint32_t s = ms.next_stamp();
  uint32_t np = 0u;
  ms.stamp[token] = s;
  ms.worklist[np++] = token;

  while (np != 0u) {
    const uint32_t id = ms.worklist[--np];
    if (id == store || id >= inst_count) return true;
    const IrInst& ins = insts[id];
    if (ins.dead) return true;
    if (ins.op == OP_PARAM && ins.reg_class == REG_CLASS_MEM) continue;
    if (ins.op == OP_MEM_STORE && ins.mem_bytes != 0u) {
      int64_t start = 0LL, end = 0LL;
      if (resolve_offset(ins.src0, &start) && start <= lo &&
          !__builtin_add_overflow(start, static_cast<int64_t>(ins.mem_bytes), &end) &&
          end >= hi) {
        continue;
      }
    }
    if (ins.op == OP_PHI) {
      if (!phi_args || !ins.phi_cnt || ins.phi_off > phi_count ||
          ins.phi_cnt > phi_count - ins.phi_off) {
        return true;
      }
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        const uint32_t pv = phi_args[ins.phi_off + k].val;
        if (pv == store || pv >= inst_count) return true;
        if (ms.stamp[pv] != s) {
          ms.stamp[pv] = s;
          ms.worklist[np++] = pv;
        }
      }
    } else {
      const uint32_t next = (ins.op == OP_COPY) ? ins.src0 : ins.mem_token;
      if (next == store || next >= inst_count) return true;
      if (ms.stamp[next] != s) {
        ms.stamp[next] = s;
        ms.worklist[np++] = next;
      }
    }
  }
  return false;
}

}  // namespace hex::decompiler::ir
