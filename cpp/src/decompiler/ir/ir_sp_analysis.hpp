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
  uint32_t entry_fp_id = kNoVal;  // Optional prologue FP (x29) anchor when proved == entry_sp + K
  int64_t entry_fp_offset = 0LL;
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

  bool has_fp_anchor() const {
    return entry_fp_id != kNoVal && has_offset(entry_fp_id);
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

  // ARM64-MEM-005: PHI(store, kNoVal) and PHI() cannot establish a
  // spill or its restore. Both walks must prove every incoming path.
  // See test_memory_inputs in test_ir_status2_memory_native.cpp.
  bool enqueue_memory_inputs(const IrInst& inst, const PhiArg* args, uint32_t count,
                             uint32_t& tail) {
    auto enqueue = [&](uint32_t id) {
      if (id >= cap) return false;
      if (stamp[id] != cur_stamp) {
        stamp[id] = cur_stamp;
        worklist[tail++] = id;
      }
      return true;
    };
    if (inst.op != OP_PHI) return enqueue(inst.op == OP_COPY ? inst.src0 : inst.mem_token);
    if (!args || !inst.phi_cnt || inst.phi_off > count || inst.phi_cnt > count - inst.phi_off)
      return false;
    for (uint32_t k = 0; k < inst.phi_cnt; ++k)
      if (!enqueue(args[inst.phi_off + k].val)) return false;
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
                               SpOffsetTable* out,
                               bool keep_const_table = true) {
  if (!out) return false;
  *out = SpOffsetTable{};
  out->inst_count = inst_count;
  if (inst_count == 0u || !insts) return true;

  const uint32_t alloc_n = inst_count;
  out->state = hex::arena_alloc_zeroed<uint8_t>(out_arena, alloc_n);
  out->offset = hex::arena_alloc_zeroed<int64_t>(out_arena, alloc_n);
  out->sp_derived = hex::arena_alloc_zeroed<uint8_t>(out_arena, alloc_n);
  if (!out->state || !out->offset || !out->sp_derived) {
    return false;
  }
  if (keep_const_table) {
    out->is_const = hex::arena_alloc_zeroed<uint8_t>(out_arena, alloc_n);
    out->const_val = hex::arena_alloc_zeroed<uint64_t>(out_arena, alloc_n);
    if (!out->is_const || !out->const_val) {
      return false;
    }
  }

  // PR #10016 (corpus 4970 OOM regression, test_c_backend_reclaims_stage3_and_sp_scratch):
  // Callers that never query SpOffsetTable::has_const() after compute_sp_offsets()
  // (such as run_ir_c_backend on 6,077-word / 90k-inst functions) pass
  // keep_const_table=false so the 9B/inst constant table is scoped to
  // scratch_arena and released before Stage 4 AST construction.
  hex::ArenaScope sc(scratch_arena);
  struct ClearScopedConsts {
    SpOffsetTable* tbl;
    bool active;
    ~ClearScopedConsts() {
      if (active) {
        tbl->is_const = nullptr;
        tbl->const_val = nullptr;
      }
    }
  } clear_consts{out, !keep_const_table};
  if (!keep_const_table) {
    out->is_const = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, alloc_n);
    out->const_val = hex::arena_alloc_zeroed<uint64_t>(scratch_arena, alloc_n);
    if (!out->is_const || !out->const_val) {
      return false;
    }
  }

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

  // Step 1: Cycle-safe O(N) resolution of constant expressions (including MOVZ+MOVK / ADD / SUB).
  {
    uint8_t* cstate = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, alloc_n);
    uint32_t* dfs_id = scratch_arena.alloc<uint32_t>(alloc_n);
    uint8_t* dfs_child = scratch_arena.alloc<uint8_t>(alloc_n);
    if (!cstate || !dfs_id || !dfs_child) return false;

    auto is_const_foldable = [&](const IrInst& ins) -> uint8_t {
      switch (ins.op) {
        case OP_CONST: return 0u;
        case OP_COPY:
        case OP_NEG:
        case OP_NOT:
        case OP_ZEXT:
        case OP_SEXT:
          return (ins.src0 < inst_count) ? 1u : 255u;
        case OP_ADD:
        case OP_SUB:
        case OP_AND:
        case OP_OR:
        case OP_XOR:
        case OP_SHL:
        case OP_LSR:
          return (ins.src0 < inst_count && ins.src1 < inst_count) ? 2u : 255u;
        default:
          return 255u;
      }
    };

    for (uint32_t start = 0u; start < inst_count; ++start) {
      if (cstate[start] != 0u) continue;
      uint32_t sp = 0u;
      cstate[start] = 1u;
      dfs_id[sp] = start;
      dfs_child[sp] = 0u;
      ++sp;

      while (sp > 0u) {
        const uint32_t top = sp - 1u;
        const uint32_t cur = dfs_id[top];
        const IrInst& ins = insts[cur];
        const uint8_t arity = is_const_foldable(ins);
        if (arity == 255u) {
          cstate[cur] = 2u;
          --sp;
          continue;
        }
        if (arity == 0u) {
          out->is_const[cur] = 1u;
          out->const_val[cur] = detail::mask_bits_u64(ins.imm, ins.width);
          cstate[cur] = 2u;
          --sp;
          continue;
        }
        const uint8_t ch = dfs_child[top];
        if (ch < arity) {
          const uint32_t dep = (ch == 0u) ? ins.src0 : ins.src1;
          dfs_child[top] = ch + 1u;
          if (dep < inst_count && cstate[dep] == 0u) {
            cstate[dep] = 1u;
            dfs_id[sp] = dep;
            dfs_child[sp] = 0u;
            ++sp;
          }
          continue;
        }
        // All children visited (if any child is still cstate==1, it's a cycle -> not const).
        const bool ok0 = (ins.src0 < inst_count && cstate[ins.src0] == 2u && out->is_const[ins.src0] != 0u);
        const bool ok1 = (arity < 2u) ||
                         (ins.src1 < inst_count && cstate[ins.src1] == 2u && out->is_const[ins.src1] != 0u);
        if (ok0 && ok1) {
          const uint64_t a = detail::mask_bits_u64(out->const_val[ins.src0], ins.width);
          const uint64_t b = (arity == 2u) ? detail::mask_bits_u64(out->const_val[ins.src1], ins.width) : 0ULL;
          uint64_t val = 0ULL;
          bool valid = true;
          const uint32_t sh_mask = (ins.width == 32u) ? 31u : 63u;
          switch (ins.op) {
            case OP_COPY: val = a; break;
            case OP_NEG:  val = 0ULL - a; break;
            case OP_NOT:  val = ~a; break;
            case OP_ZEXT:
              if (ins.imm == 8ULL) val = a & 0xFFULL;
              else if (ins.imm == 16ULL) val = a & 0xFFFFULL;
              else if (ins.imm == 32ULL) val = a & 0xFFFFFFFFULL;
              else val = a;
              break;
            case OP_SEXT:
              if (ins.imm == 8ULL) { const uint64_t v = a & 0xFFULL; val = (v & 0x80ULL) ? (v | ~0xFFULL) : v; }
              else if (ins.imm == 16ULL) { const uint64_t v = a & 0xFFFFULL; val = (v & 0x8000ULL) ? (v | ~0xFFFFULL) : v; }
              else if (ins.imm == 32ULL) { const uint64_t v = a & 0xFFFFFFFFULL; val = (v & 0x80000000ULL) ? (v | ~0xFFFFFFFFULL) : v; }
              else val = a;
              break;
            case OP_ADD: val = a + b; break;
            case OP_SUB: val = a - b; break;
            case OP_AND: val = a & b; break;
            case OP_OR:  val = a | b; break;
            case OP_XOR: val = a ^ b; break;
            case OP_SHL: val = a << (static_cast<uint32_t>(b) & sh_mask); break;
            case OP_LSR: val = a >> (static_cast<uint32_t>(b) & sh_mask); break;
            default: valid = false; break;
          }
          if (valid) {
            out->is_const[cur] = 1u;
            out->const_val[cur] = detail::mask_bits_u64(val, ins.width);
          }
        }
        cstate[cur] = 2u;
        --sp;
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

// Sound interval bounds relative to entry_sp_id for dynamic SP-derived addresses.
// Used to prove whether an indexed local-array access or stack-realigned access
// is strictly disjoint from a callee-saved spill slot [slot_lo, slot_hi).
enum SpIntervalState : uint8_t {
  IV_UNDEF = 0u,
  IV_BOUNDED = 1u,
  IV_OVERDEFINED = 2u,
};

struct SpIntervalTable {
  uint32_t inst_count = 0u;
  uint8_t* sp_state = nullptr;
  int64_t* sp_lo = nullptr;
  int64_t* sp_hi = nullptr;

  bool has_bounds(uint32_t id, int64_t* out_lo = nullptr, int64_t* out_hi = nullptr) const {
    if (!sp_state || id >= inst_count || sp_state[id] != IV_BOUNDED) return false;
    if (out_lo) *out_lo = sp_lo[id];
    if (out_hi) *out_hi = sp_hi[id];
    return true;
  }

  // Returns true (conservatively) if [addr_id, addr_id + mem_bytes) may overlap [slot_lo, slot_hi).
  // Returns false ONLY when addr_id has proven finite bounds strictly disjoint from [slot_lo, slot_hi).
  bool may_overlap(uint32_t addr_id, uint32_t mem_bytes, int64_t slot_lo, int64_t slot_hi) const {
    int64_t alo = 0LL, ahi = 0LL;
    if (mem_bytes == 0u || !has_bounds(addr_id, &alo, &ahi)) return true;
    int64_t ahi_end = 0LL;
    if (__builtin_add_overflow(ahi, static_cast<int64_t>(mem_bytes), &ahi_end)) return true;
    return !(ahi_end <= slot_lo || alo >= slot_hi);
  }
};

inline bool compute_sp_intervals(hex::Arena& out_arena,
                                 hex::Arena& scratch_arena,
                                 const IrInst* insts,
                                 uint32_t inst_count,
                                 const PhiArg* phi_args,
                                 uint32_t phi_arg_count,
                                 const SpOffsetTable& sp_table,
                                 SpIntervalTable* out) {
  if (!out) return false;
  *out = SpIntervalTable{};
  out->inst_count = inst_count;
  if (inst_count == 0u || !insts || sp_table.entry_sp_id == kNoVal) return true;

  out->sp_state = hex::arena_alloc_zeroed<uint8_t>(out_arena, inst_count);
  out->sp_lo = hex::arena_alloc_zeroed<int64_t>(out_arena, inst_count);
  out->sp_hi = hex::arena_alloc_zeroed<int64_t>(out_arena, inst_count);
  if (!out->sp_state || !out->sp_lo || !out->sp_hi) return false;

  hex::ArenaScope sc(scratch_arena);
  uint8_t* sc_state = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count);
  int64_t* sc_lo = hex::arena_alloc_zeroed<int64_t>(scratch_arena, inst_count);
  int64_t* sc_hi = hex::arena_alloc_zeroed<int64_t>(scratch_arena, inst_count);
  uint8_t* sc_phi_updates = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count);
  uint8_t* sp_phi_updates = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count);

  uint32_t* use_off = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_count + 1u);
  uint32_t* use_cur = scratch_arena.alloc<uint32_t>(inst_count);
  uint32_t* queue = scratch_arena.alloc<uint32_t>(inst_count + 1u);
  uint8_t* in_q = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count);
  if (!sc_state || !sc_lo || !sc_hi || !sc_phi_updates || !sp_phi_updates ||
      !use_off || !use_cur || !queue || !in_q) {
    return false;
  }

  auto count_edge = [&](uint32_t d, uint32_t u) {
    if (d < inst_count && d != u) ++use_off[d + 1u];
  };
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = insts[i];
    if (ins.op == OP_NOP) continue;
    if (ins.op == OP_PHI) {
      if (phi_args && ins.phi_cnt > 0u && ins.phi_off <= phi_arg_count &&
          ins.phi_cnt <= phi_arg_count - ins.phi_off) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          count_edge(phi_args[ins.phi_off + k].val, i);
        }
      }
    } else {
      count_edge(ins.src0, i);
      if (ins.src1 != ins.src0) count_edge(ins.src1, i);
      if (ins.src2 != ins.src0 && ins.src2 != ins.src1) count_edge(ins.src2, i);
    }
  }
  for (uint32_t i = 0u; i < inst_count; ++i) use_off[i + 1u] += use_off[i];
  const uint32_t edge_total = use_off[inst_count];
  uint32_t* use_dst = scratch_arena.alloc<uint32_t>(edge_total > 0u ? edge_total : 1u);
  if (!use_dst) return false;
  for (uint32_t i = 0u; i < inst_count; ++i) use_cur[i] = use_off[i];
  auto add_edge = [&](uint32_t d, uint32_t u) {
    if (d < inst_count && d != u) use_dst[use_cur[d]++] = u;
  };
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = insts[i];
    if (ins.op == OP_NOP) continue;
    if (ins.op == OP_PHI) {
      if (phi_args && ins.phi_cnt > 0u && ins.phi_off <= phi_arg_count &&
          ins.phi_cnt <= phi_arg_count - ins.phi_off) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          add_edge(phi_args[ins.phi_off + k].val, i);
        }
      }
    } else {
      add_edge(ins.src0, i);
      if (ins.src1 != ins.src0) add_edge(ins.src1, i);
      if (ins.src2 != ins.src0 && ins.src2 != ins.src1) add_edge(ins.src2, i);
    }
  }

  const uint32_t q_cap = inst_count + 1u;
  uint32_t qh = 0u, qt = 0u;
  auto push_q = [&](uint32_t id) {
    if (id < inst_count && in_q[id] == 0u) {
      in_q[id] = 1u;
      queue[qt] = id;
      qt = (qt + 1u == q_cap) ? 0u : (qt + 1u);
    }
  };
  auto push_users = [&](uint32_t d) {
    for (uint32_t e = use_off[d]; e < use_off[d + 1u]; ++e) push_q(use_dst[e]);
  };

  // Phase 1: Non-SP scalar value ranges (for array indices, masked shifts, etc.).
  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (sp_table.is_derived(i)) {
      sc_state[i] = IV_OVERDEFINED;
      continue;
    }
    uint64_t cv = 0ULL;
    if (sp_table.has_const(i, &cv)) {
      sc_state[i] = IV_BOUNDED;
      sc_lo[i] = static_cast<int64_t>(cv);
      sc_hi[i] = static_cast<int64_t>(cv);
      continue;
    }
    const IrInst& ins = insts[i];
    bool elig = false;
    switch (ins.op) {
      case OP_COPY:
      case OP_ADD:
      case OP_SUB:
      case OP_SELECT:
      case OP_PHI:
        elig = (ins.width == 64u);
        break;
      case OP_ZEXT:
        elig = (ins.imm == 8ULL || ins.imm == 16ULL || ins.imm == 32ULL);
        break;
      case OP_AND:
      case OP_LSR:
      case OP_SHL:
        elig = (ins.width == 64u || ins.width == 32u);
        break;
      default:
        break;
    }
    sc_state[i] = elig ? IV_UNDEF : IV_OVERDEFINED;
  }
  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (sc_state[i] == IV_UNDEF) push_q(i);
    else if (use_off[i] < use_off[i + 1u]) push_users(i);
  }

  while (qh != qt) {
    const uint32_t id = queue[qh];
    qh = (qh + 1u == q_cap) ? 0u : (qh + 1u);
    in_q[id] = 0u;
    const uint8_t old_st = sc_state[id];
    const int64_t old_lo = sc_lo[id], old_hi = sc_hi[id];
    if (old_st == IV_OVERDEFINED) continue;

    const IrInst& ins = insts[id];
    uint8_t nst = IV_OVERDEFINED;
    int64_t nlo = 0LL, nhi = 0LL;

    if (ins.op == OP_COPY && ins.src0 < inst_count) {
      nst = sc_state[ins.src0];
      nlo = sc_lo[ins.src0];
      nhi = sc_hi[ins.src0];
    } else if (ins.op == OP_ZEXT && ins.src0 < inst_count) {
      const int64_t max_u = (ins.imm == 8ULL) ? 255LL : (ins.imm == 16ULL ? 65535LL : 0xFFFFFFFFLL);
      nst = IV_BOUNDED;
      nlo = 0LL;
      nhi = max_u;
      if (sc_state[ins.src0] == IV_BOUNDED && sc_lo[ins.src0] >= 0LL && sc_hi[ins.src0] <= max_u) {
        nlo = sc_lo[ins.src0];
        nhi = sc_hi[ins.src0];
      }
    } else if (ins.op == OP_AND) {
      uint64_t mask = 0ULL;
      uint32_t other = kNoVal;
      if (sp_table.has_const(ins.src1, &mask)) other = ins.src0;
      else if (sp_table.has_const(ins.src0, &mask)) other = ins.src1;
      if (other != kNoVal && mask <= static_cast<uint64_t>(INT64_MAX)) {
        nst = IV_BOUNDED;
        nlo = 0LL;
        nhi = static_cast<int64_t>(mask);
        if (other < inst_count && sc_state[other] == IV_BOUNDED &&
            sc_lo[other] >= 0LL && sc_hi[other] < nhi) {
          nhi = sc_hi[other];
        }
      }
    } else if (ins.op == OP_LSR) {
      uint64_t sh = 0ULL;
      if (sp_table.has_const(ins.src1, &sh)) {
        const uint32_t s = static_cast<uint32_t>(sh) & ((ins.width == 32u) ? 31u : 63u);
        if (ins.width == 32u) {
          nst = IV_BOUNDED;
          nlo = 0LL;
          nhi = static_cast<int64_t>(0xFFFFFFFFULL >> s);
        } else if (ins.width == 64u && s >= 1u) {
          nst = IV_BOUNDED;
          nlo = 0LL;
          nhi = static_cast<int64_t>(UINT64_MAX >> s);
        }
      }
    } else if (ins.op == OP_SHL && ins.src0 < inst_count) {
      uint64_t sh = 0ULL;
      if (sp_table.has_const(ins.src1, &sh)) {
        const uint32_t s = static_cast<uint32_t>(sh) & ((ins.width == 32u) ? 31u : 63u);
        const uint8_t sst = sc_state[ins.src0];
        if (sst == IV_UNDEF) {
          nst = IV_UNDEF;
        } else if (sst == IV_BOUNDED && sc_lo[ins.src0] >= 0LL) {
          const int64_t max_in = (ins.width == 32u) ? (0x7FFFFFFFLL >> s) : (INT64_MAX >> s);
          if (s < 63u && sc_hi[ins.src0] <= max_in) {
            nst = IV_BOUNDED;
            nlo = sc_lo[ins.src0] << s;
            nhi = sc_hi[ins.src0] << s;
          }
        }
      }
    } else if ((ins.op == OP_ADD || ins.op == OP_SUB) &&
               ins.src0 < inst_count && ins.src1 < inst_count) {
      const uint8_t st0 = sc_state[ins.src0], st1 = sc_state[ins.src1];
      if (st0 == IV_UNDEF || st1 == IV_UNDEF) {
        if (st0 != IV_OVERDEFINED && st1 != IV_OVERDEFINED) nst = IV_UNDEF;
      } else if (st0 == IV_BOUNDED && st1 == IV_BOUNDED) {
        bool ovf = false;
        if (ins.op == OP_ADD) {
          ovf = __builtin_add_overflow(sc_lo[ins.src0], sc_lo[ins.src1], &nlo) ||
                __builtin_add_overflow(sc_hi[ins.src0], sc_hi[ins.src1], &nhi);
        } else {
          ovf = __builtin_sub_overflow(sc_lo[ins.src0], sc_hi[ins.src1], &nlo) ||
                __builtin_sub_overflow(sc_hi[ins.src0], sc_lo[ins.src1], &nhi);
        }
        if (!ovf) nst = IV_BOUNDED;
      }
    } else if (ins.op == OP_SELECT && ins.src1 < inst_count && ins.src2 < inst_count) {
      const uint8_t st1 = sc_state[ins.src1], st2 = sc_state[ins.src2];
      if (st1 == IV_UNDEF || st2 == IV_UNDEF) {
        if (st1 != IV_OVERDEFINED && st2 != IV_OVERDEFINED) nst = IV_UNDEF;
      } else if (st1 == IV_BOUNDED && st2 == IV_BOUNDED) {
        nst = IV_BOUNDED;
        nlo = (sc_lo[ins.src1] < sc_lo[ins.src2]) ? sc_lo[ins.src1] : sc_lo[ins.src2];
        nhi = (sc_hi[ins.src1] > sc_hi[ins.src2]) ? sc_hi[ins.src1] : sc_hi[ins.src2];
      }
    } else if (ins.op == OP_PHI && phi_args && ins.phi_cnt > 0u &&
               ins.phi_off <= phi_arg_count && ins.phi_cnt <= phi_arg_count - ins.phi_off) {
      nst = IV_UNDEF;
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        const uint32_t pv = phi_args[ins.phi_off + k].val;
        if (pv >= inst_count || sc_state[pv] == IV_OVERDEFINED) {
          nst = IV_OVERDEFINED;
          break;
        }
        if (sc_state[pv] == IV_UNDEF) continue;
        if (nst == IV_UNDEF) {
          nst = IV_BOUNDED;
          nlo = sc_lo[pv];
          nhi = sc_hi[pv];
        } else {
          if (sc_lo[pv] < nlo) nlo = sc_lo[pv];
          if (sc_hi[pv] > nhi) nhi = sc_hi[pv];
        }
      }
      if (nst == IV_BOUNDED && old_st == IV_BOUNDED && (nlo != old_lo || nhi != old_hi)) {
        if (++sc_phi_updates[id] > 1u) nst = IV_OVERDEFINED;
      }
    }

    if (nst != old_st || (nst == IV_BOUNDED && (nlo != old_lo || nhi != old_hi))) {
      sc_state[id] = nst;
      sc_lo[id] = nlo;
      sc_hi[id] = nhi;
      push_users(id);
    }
  }

  // Phase 2: SP-relative address intervals [lo, hi] relative to entry_sp_id.
  qh = qt = 0u;
  hex::mem_set(in_q, 0, inst_count);
  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (sp_table.has_offset(i)) {
      out->sp_state[i] = IV_BOUNDED;
      out->sp_lo[i] = sp_table.offset_of(i);
      out->sp_hi[i] = sp_table.offset_of(i);
      continue;
    }
    if (!sp_table.is_derived(i)) {
      out->sp_state[i] = IV_OVERDEFINED;
      continue;
    }
    const IrInst& ins = insts[i];
    bool elig = false;
    if (detail::is_sp_phi_or_copy_width(ins)) {
      if (ins.op == OP_COPY || ins.op == OP_ADD || ins.op == OP_SUB ||
          ins.op == OP_AND || ins.op == OP_SELECT || ins.op == OP_PHI) {
        elig = true;
      }
    }
    out->sp_state[i] = elig ? IV_UNDEF : IV_OVERDEFINED;
  }
  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (out->sp_state[i] != IV_UNDEF && use_off[i] < use_off[i + 1u]) push_users(i);
  }

  while (qh != qt) {
    const uint32_t id = queue[qh];
    qh = (qh + 1u == q_cap) ? 0u : (qh + 1u);
    in_q[id] = 0u;
    const uint8_t old_st = out->sp_state[id];
    const int64_t old_lo = out->sp_lo[id], old_hi = out->sp_hi[id];
    if (old_st == IV_OVERDEFINED) continue;

    const IrInst& ins = insts[id];
    uint8_t nst = IV_OVERDEFINED;
    int64_t nlo = 0LL, nhi = 0LL;

    if (ins.op == OP_COPY && ins.src0 < inst_count) {
      nst = out->sp_state[ins.src0];
      nlo = out->sp_lo[ins.src0];
      nhi = out->sp_hi[ins.src0];
    } else if (ins.op == OP_ADD && ins.src0 < inst_count && ins.src1 < inst_count) {
      uint32_t base = kNoVal, idx = kNoVal;
      if (sp_table.is_derived(ins.src0) && !sp_table.is_derived(ins.src1)) {
        base = ins.src0; idx = ins.src1;
      } else if (sp_table.is_derived(ins.src1) && !sp_table.is_derived(ins.src0)) {
        base = ins.src1; idx = ins.src0;
      }
      if (base != kNoVal) {
        if (out->sp_state[base] == IV_UNDEF || sc_state[idx] == IV_UNDEF) {
          if (out->sp_state[base] != IV_OVERDEFINED && sc_state[idx] != IV_OVERDEFINED) nst = IV_UNDEF;
        } else if (out->sp_state[base] == IV_BOUNDED && sc_state[idx] == IV_BOUNDED) {
          if (!__builtin_add_overflow(out->sp_lo[base], sc_lo[idx], &nlo) &&
              !__builtin_add_overflow(out->sp_hi[base], sc_hi[idx], &nhi)) {
            nst = IV_BOUNDED;
          }
        }
      }
    } else if (ins.op == OP_SUB && ins.src0 < inst_count && ins.src1 < inst_count) {
      if (sp_table.is_derived(ins.src0) && !sp_table.is_derived(ins.src1)) {
        const uint8_t bst = out->sp_state[ins.src0];
        const uint8_t ist = sc_state[ins.src1];
        if (bst == IV_UNDEF || ist == IV_UNDEF) {
          if (bst != IV_OVERDEFINED && ist != IV_OVERDEFINED) nst = IV_UNDEF;
        } else if (bst == IV_BOUNDED && ist == IV_BOUNDED) {
          if (!__builtin_sub_overflow(out->sp_lo[ins.src0], sc_hi[ins.src1], &nlo) &&
              !__builtin_sub_overflow(out->sp_hi[ins.src0], sc_lo[ins.src1], &nhi)) {
            nst = IV_BOUNDED;
          }
        }
      }
    } else if (ins.op == OP_AND && ins.src0 < inst_count) {
      uint64_t mask = 0ULL;
      uint32_t base = kNoVal;
      if (sp_table.is_derived(ins.src0) && sp_table.has_const(ins.src1, &mask)) base = ins.src0;
      else if (sp_table.is_derived(ins.src1) && sp_table.has_const(ins.src0, &mask)) base = ins.src1;
      if (base != kNoVal) {
        // Sound alignment mask: ~((1<<k)-1) reduces value by at most (1<<k)-1.
        const uint64_t low_bits = ~mask;
        if (low_bits != 0ULL && low_bits <= 4095ULL && (low_bits & (low_bits + 1ULL)) == 0ULL) {
          if (out->sp_state[base] == IV_UNDEF) {
            nst = IV_UNDEF;
          } else if (out->sp_state[base] == IV_BOUNDED) {
            if (!__builtin_sub_overflow(out->sp_lo[base], static_cast<int64_t>(low_bits), &nlo)) {
              nhi = out->sp_hi[base];
              nst = IV_BOUNDED;
            }
          }
        }
      }
    } else if (ins.op == OP_SELECT && ins.src1 < inst_count && ins.src2 < inst_count) {
      const uint8_t st1 = out->sp_state[ins.src1], st2 = out->sp_state[ins.src2];
      if (st1 == IV_UNDEF || st2 == IV_UNDEF) {
        if (st1 != IV_OVERDEFINED && st2 != IV_OVERDEFINED) nst = IV_UNDEF;
      } else if (st1 == IV_BOUNDED && st2 == IV_BOUNDED) {
        nst = IV_BOUNDED;
        nlo = (out->sp_lo[ins.src1] < out->sp_lo[ins.src2]) ? out->sp_lo[ins.src1] : out->sp_lo[ins.src2];
        nhi = (out->sp_hi[ins.src1] > out->sp_hi[ins.src2]) ? out->sp_hi[ins.src1] : out->sp_hi[ins.src2];
      }
    } else if (ins.op == OP_PHI && phi_args && ins.phi_cnt > 0u &&
               ins.phi_off <= phi_arg_count && ins.phi_cnt <= phi_arg_count - ins.phi_off) {
      nst = IV_UNDEF;
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        const uint32_t pv = phi_args[ins.phi_off + k].val;
        if (pv >= inst_count || out->sp_state[pv] == IV_OVERDEFINED) {
          nst = IV_OVERDEFINED;
          break;
        }
        if (out->sp_state[pv] == IV_UNDEF) continue;
        if (nst == IV_UNDEF) {
          nst = IV_BOUNDED;
          nlo = out->sp_lo[pv];
          nhi = out->sp_hi[pv];
        } else {
          if (out->sp_lo[pv] < nlo) nlo = out->sp_lo[pv];
          if (out->sp_hi[pv] > nhi) nhi = out->sp_hi[pv];
        }
      }
      if (nst == IV_BOUNDED && old_st == IV_BOUNDED && (nlo != old_lo || nhi != old_hi)) {
        if (++sp_phi_updates[id] > 1u) nst = IV_OVERDEFINED;
      }
    }

    if (nst != old_st || (nst == IV_BOUNDED && (nlo != old_lo || nhi != old_hi))) {
      out->sp_state[id] = nst;
      out->sp_lo[id] = nlo;
      out->sp_hi[id] = nhi;
      push_users(id);
    }
  }

  return true;
}

}  // namespace hex::decompiler::ir
