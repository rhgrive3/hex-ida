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

bool eval_const_u64(const SsaFunction& fn, uint32_t id, uint64_t* out) {
  for (uint32_t step = 0u; step < 8u && id != kNoVal && id < fn.num_insts; ++step) {
    const IrInst& ins = fn.insts[id];
    if (ins.op == OP_CONST) {
      *out = ins.imm;
      return true;
    }
    if (ins.op == OP_COPY) {
      id = ins.src0;
      continue;
    }
    return false;
  }
  return false;
}

bool decompose_sp_base_offset(const SsaFunction& fn, uint32_t id, uint32_t* out_base, int64_t* out_off) {
  int64_t acc = 0;
  for (uint32_t step = 0u; step < 16u && id != kNoVal && id < fn.num_insts; ++step) {
    const IrInst& ins = fn.insts[id];
    if (ins.op == OP_COPY) {
      id = ins.src0;
      continue;
    }
    if ((ins.op == OP_ADD || ins.op == OP_SUB) && ins.width == 64u) {
      uint64_t imm = 0ULL;
      if (eval_const_u64(fn, ins.src1, &imm)) {
        const int64_t delta = static_cast<int64_t>(imm);
        const bool ovf = (ins.op == OP_ADD) ? __builtin_add_overflow(acc, delta, &acc)
                                            : __builtin_sub_overflow(acc, delta, &acc);
        if (ovf) return false;
        id = ins.src0;
        continue;
      }
      if (ins.op == OP_ADD && eval_const_u64(fn, ins.src0, &imm)) {
        if (__builtin_add_overflow(acc, static_cast<int64_t>(imm), &acc)) return false;
        id = ins.src1;
        continue;
      }
    }
    *out_base = id;
    *out_off = acc;
    return true;
  }
  return false;
}

// Only the outgoing-argument screen needs to compare an independently
// computed SP at a join. Accept identical entry-relative locations on all
// incoming edges; a disagreement or an incomplete proof stays unknown.
bool decompose_equal_sp_phi(const SsaFunction& fn, uint32_t id,
                            uint32_t* out_base, int64_t* out_off) {
  constexpr uint32_t kMaxDepth = 8u;
  constexpr uint32_t kMaxVisits = 64u;
  uint32_t active[kMaxDepth];
  uint32_t visits = 0u;
  auto walk = [&](auto&& self, uint32_t value, uint32_t depth, uint32_t* base, int64_t* off) -> bool {
    if (depth >= kMaxDepth || visits == kMaxVisits ||
        value >= fn.num_insts) return false;
    ++visits;
    uint32_t root = kNoVal;
    int64_t delta = 0;
    // The optimizer can mark provenance referenced only by sn.sp dead.
    // Its immutable definition is still needed for this analysis.
    if (!decompose_sp_base_offset(fn, value, &root, &delta) ||
        root >= fn.num_insts) return false;
    const IrInst& v = fn.insts[root];
    if (v.reg_class != REG_CLASS_SP || v.slot != kSlotSP || v.width != 64u) return false;
    if (v.op == OP_PARAM) { *base = root; *off = delta; return true; }
    if (v.op != OP_PHI || !fn.phi_args || !v.phi_cnt ||
        v.phi_off > fn.num_phi_args || v.phi_cnt > fn.num_phi_args - v.phi_off) return false;
    for (uint32_t k = 0u; k < depth; ++k) if (active[k] == root) return false;
    active[depth] = root;
    uint32_t merged_base = kNoVal;
    int64_t merged_off = 0;
    for (uint32_t k = 0u; k < v.phi_cnt; ++k) {
      uint32_t arm_base = kNoVal;
      int64_t arm_off = 0;
      if (!self(self, fn.phi_args[v.phi_off + k].val, depth + 1u, &arm_base, &arm_off)) return false;
      if (k == 0u) { merged_base = arm_base; merged_off = arm_off; }
      else if (arm_base != merged_base || arm_off != merged_off) return false;
    }
    if (__builtin_add_overflow(merged_off, delta, off)) return false;
    *base = merged_base;
    return true;
  };
  return walk(walk, id, 0u, out_base, out_off);
}

// Only the unknown-call memory scan owns this cache. A failed deep proof
// does not prevent using the original comparisons of identical shallow roots.
class CachedCallSpProof {
 public:
  CachedCallSpProof(const SsaFunction& fn, uint32_t snap_sp) : fn_(fn), snap_sp_(snap_sp) {}

  bool get(const SsaFunction& fn, uint32_t snap_sp, uint32_t* base, int64_t* off) {
    if (&fn != &fn_ || snap_sp != snap_sp_) return false;
    if (state_ == State::UNCHECKED) {
      state_ = decompose_equal_sp_phi(fn_, snap_sp_, &base_, &off_)
                   ? State::PROVEN : State::UNPROVABLE;
    }
    if (state_ != State::PROVEN) return false;
    *base = base_;
    *off = off_;
    return true;
  }

 private:
  enum class State : uint8_t { UNCHECKED, PROVEN, UNPROVABLE };
  const SsaFunction& fn_;
  const uint32_t snap_sp_;
  State state_ = State::UNCHECKED;
  uint32_t base_ = kNoVal;
  int64_t off_ = 0;
};

bool resolve_sp_relative_offset(const SsaFunction& fn, uint32_t addr_id, uint32_t snap_sp,
                                int64_t* out_off, CachedCallSpProof* call_sp_proof = nullptr) {
  uint32_t addr_base = kNoVal;
  int64_t addr_off = 0;
  if (!decompose_sp_base_offset(fn, addr_id, &addr_base, &addr_off)) return false;
  if (addr_base == snap_sp) {
    *out_off = addr_off;
    return true;
  }
  uint32_t sp_base = kNoVal;
  int64_t sp_off = 0;
  if (!decompose_sp_base_offset(fn, snap_sp, &sp_base, &sp_off)) return false;
  if (addr_base != sp_base) {
    if (!call_sp_proof || !call_sp_proof->get(fn, snap_sp, &sp_base, &sp_off)) return false;
    if (addr_base != sp_base &&
        (!decompose_equal_sp_phi(fn, addr_id, &addr_base, &addr_off) ||
         addr_base != sp_base)) return false;
  }
  if (__builtin_sub_overflow(addr_off, sp_off, out_off)) return false;
  return true;
}

// A saved register's entry value is not necessarily a prologue-only spill:
// it may be passed as an outgoing stack argument to an untyped call.
bool is_stack_store(const SsaFunction& fn, const IrInst& ins) {
  if (ins.op != OP_MEM_STORE || ins.dead || (ins.mem_flags & IR_MEM_FRAME_RECORD)) return false;
  uint32_t base = kNoVal;
  int64_t offset = 0;
  return decompose_sp_base_offset(fn, ins.src0, &base, &offset) &&
         base < fn.num_insts && fn.insts[base].reg_class == REG_CLASS_SP;
}

bool stores_saved_value(const SsaFunction& fn, const IrInst& ins) {
  uint32_t src = ins.src1;
  for (uint32_t hop = 0u; hop < 16u && src < fn.num_insts; ++hop) {
    const IrInst& v = fn.insts[src];
    if (v.op == OP_CALLEE_SAVED) return true;
    if (v.op != OP_COPY) break;
    src = v.src0;
  }
  return false;
}

// Inspect the actual incoming memory SSA graph, not instruction order.
// Missing snapshots, malformed tokens, or an exhausted bounded walk cannot
// prove that a potentially observable stack argument is absent.
bool unknown_stack_args_may_read_store(const SsaFunction& fn, const IrInst& call,
                                        const SsaCallRegSnapshot* snap, bool check_all_stores) {
  if (!snap || snap->sp >= fn.num_insts) return true;
  CachedCallSpProof call_sp_proof(fn, snap->sp);
  constexpr uint32_t cap = 256u;
  uint32_t pending[cap], seen[cap], np = 1u, ns = 0u;
  pending[0] = call.mem_token;
  while (np != 0u) {
    const uint32_t id = pending[--np];
    if (id >= fn.num_insts) return true;
    bool visited = false;
    for (uint32_t k = 0u; k < ns; ++k) if (seen[k] == id) { visited = true; break; }
    if (visited) continue;
    if (ns == cap) return true;
    seen[ns++] = id;
    const IrInst& v = fn.insts[id];
    if (v.dead) return true;
    if (v.op == OP_PARAM && v.reg_class == REG_CLASS_MEM) continue;
    if (is_stack_store(fn, v) && (check_all_stores || stores_saved_value(fn, v))) {
      int64_t off = 0, end = 0;
      if (!v.mem_bytes || !resolve_sp_relative_offset(fn, v.src0, snap->sp, &off, &call_sp_proof) ||
          __builtin_add_overflow(off, static_cast<int64_t>(v.mem_bytes), &end)) return true;
      if (end > 0 && memory_store_may_reach(
              fn.insts, fn.num_insts, fn.phi_args, fn.num_phi_args, call.mem_token, id,
              off < 0 ? 0 : off, end,
              [&](uint32_t addr, int64_t* offset) {
                return resolve_sp_relative_offset(fn, addr, snap->sp, offset, &call_sp_proof);
              })) return true;
    }
    if (v.op == OP_PHI) {
      if (!fn.phi_args || !v.phi_cnt || v.phi_off > fn.num_phi_args ||
          v.phi_cnt > fn.num_phi_args - v.phi_off || v.phi_cnt > cap - np) return true;
      for (uint32_t k = 0u; k < v.phi_cnt; ++k) pending[np++] = fn.phi_args[v.phi_off + k].val;
    } else {
      if (np == cap) return true;
      pending[np++] = (v.op == OP_COPY) ? v.src0 : v.mem_token;
    }
  }
  return false;
}

struct StackArgWalkState {
  static constexpr uint32_t kMaxNodes = 128u;
  static constexpr uint32_t kMaxPhiDepth = 16u;
  uint32_t tok_ids[kMaxNodes];
  uint8_t state[kMaxNodes];  // 1 = VISITING, 2 = DONE
  uint32_t cached_val[kMaxNodes];
  uint32_t count;
  uint32_t steps;

  int32_t find(uint32_t tok) const {
    for (uint32_t i = 0u; i < count; ++i) {
      if (tok_ids[i] == tok) return static_cast<int32_t>(i);
    }
    return -1;
  }
};

uint32_t resolve_stack_arg_from_token(const SsaFunction& fn, uint32_t start_tok, uint32_t snap_sp,
                                      int64_t arg_lo, int64_t arg_hi, uint32_t expected_bytes,
                                      uint32_t depth, StackArgWalkState& ws) {
  if (depth > StackArgWalkState::kMaxPhiDepth) return kNoVal;
  uint32_t tok = start_tok;
  while (tok != kNoVal && tok < fn.num_insts) {
    if (ws.steps >= StackArgWalkState::kMaxNodes) return kNoVal;
    ++ws.steps;

    const IrInst& ins = fn.insts[tok];
    if (ins.dead != 0u) return kNoVal;

    if (ins.op == OP_PARAM) {
      // Entry memory token: no store reached on this path.
      return kNoVal;
    }

    if (ins.op == OP_PHI) {
      const int32_t existing = ws.find(tok);
      if (existing >= 0) {
        if (ws.state[existing] == 1u) return kNoVal;  // Cycle / loop back-edge: fail closed.
        return ws.cached_val[existing];
      }
      if (ws.count >= StackArgWalkState::kMaxNodes) return kNoVal;
      const uint32_t slot = ws.count++;
      ws.tok_ids[slot] = tok;
      ws.state[slot] = 1u;  // VISITING
      ws.cached_val[slot] = kNoVal;

      if (ins.phi_cnt == 0u || fn.phi_args == nullptr ||
          ins.phi_off + ins.phi_cnt < ins.phi_off ||
          ins.phi_off + ins.phi_cnt > fn.num_phi_args) {
        ws.state[slot] = 2u;
        return kNoVal;
      }

      uint32_t merged = kNoVal;
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        const uint32_t branch_val = resolve_stack_arg_from_token(
            fn, fn.phi_args[ins.phi_off + k].val, snap_sp, arg_lo, arg_hi, expected_bytes, depth + 1u, ws);
        if (branch_val == kNoVal) {
          ws.state[slot] = 2u;
          return kNoVal;
        }
        if (k == 0u) {
          merged = branch_val;
        } else if (branch_val != merged) {
          ws.state[slot] = 2u;
          return kNoVal;
        }
      }
      ws.state[slot] = 2u;
      ws.cached_val[slot] = merged;
      return merged;
    }

    if (ins.op == OP_ATOMIC_LOAD || ins.op == OP_EXCLUSIVE_CLEAR ||
        (ins.op == OP_SYS_INTRINSIC && ins.subop == IR_SYS_MRS)) {
      tok = ins.mem_token;
      continue;
    }

    if (ins.op == OP_ATOMIC_STORE || ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS) {
      const uint32_t abytes = ins.mem_bytes;
      int64_t alo = 0, ahi = 0;
      if (abytes == 0u || !resolve_sp_relative_offset(fn, ins.src0, snap_sp, &alo) ||
          __builtin_add_overflow(alo, static_cast<int64_t>(abytes), &ahi)) {
        return kNoVal;
      }
      if (ahi <= arg_lo || alo >= arg_hi) {
        tok = ins.mem_token;
        continue;
      }
      return kNoVal;
    }

    if (ins.op == OP_MEM_STORE) {
      const uint32_t store_bytes = ins.mem_bytes;
      if (store_bytes == 0u) return kNoVal;
      int64_t store_lo = 0, store_hi = 0;
      if (!resolve_sp_relative_offset(fn, ins.src0, snap_sp, &store_lo) ||
          __builtin_add_overflow(store_lo, static_cast<int64_t>(store_bytes), &store_hi)) {
        return kNoVal;
      }
      if (store_hi <= arg_lo || store_lo >= arg_hi) {
        tok = ins.mem_token;
        continue;
      }
      if (store_lo == arg_lo && store_bytes == expected_bytes) {
        return ins.src1;
      }
      // Partial overwrite, narrow store, wide store, or straddling overlap: fail closed.
      return kNoVal;
    }

    // OP_CALL, OP_ICALL, OP_TAILCALL, OP_NEON_INTRINSIC stores, OP_SYS_INTRINSIC MSR, etc.
    return kNoVal;
  }
  return kNoVal;
}

bool is_range_clean_unwritten_from_token(const SsaFunction& fn, uint32_t start_tok,
                                         uint32_t snap_sp, int64_t range_lo, int64_t range_hi,
                                         uint32_t depth, StackArgWalkState& ws) {
  if (depth > StackArgWalkState::kMaxPhiDepth) return false;
  uint32_t tok = start_tok;
  while (tok != kNoVal && tok < fn.num_insts) {
    if (ws.steps >= StackArgWalkState::kMaxNodes) return false;
    ++ws.steps;

    const IrInst& ins = fn.insts[tok];
    if (ins.dead != 0u) return false;
    if (ins.op == OP_PARAM) return true;

    if (ins.op == OP_PHI) {
      const int32_t existing = ws.find(tok);
      if (existing >= 0) {
        if (ws.state[existing] == 1u) return false;  // Cycle / loop back-edge: fail closed.
        return ws.cached_val[existing] != 0u;
      }
      if (ws.count >= StackArgWalkState::kMaxNodes) return false;
      const uint32_t slot = ws.count++;
      ws.tok_ids[slot] = tok;
      ws.state[slot] = 1u;  // VISITING
      ws.cached_val[slot] = 0u;

      if (ins.phi_cnt == 0u || fn.phi_args == nullptr ||
          ins.phi_off + ins.phi_cnt < ins.phi_off ||
          ins.phi_off + ins.phi_cnt > fn.num_phi_args) {
        ws.state[slot] = 2u;
        return false;
      }
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        if (!is_range_clean_unwritten_from_token(fn, fn.phi_args[ins.phi_off + k].val, snap_sp,
                                                 range_lo, range_hi, depth + 1u, ws)) {
          ws.state[slot] = 2u;
          return false;
        }
      }
      ws.state[slot] = 2u;
      ws.cached_val[slot] = 1u;
      return true;
    }

    if (ins.op == OP_ATOMIC_LOAD || ins.op == OP_EXCLUSIVE_CLEAR ||
        (ins.op == OP_SYS_INTRINSIC && ins.subop == IR_SYS_MRS)) {
      tok = ins.mem_token;
      continue;
    }

    if (ins.op == OP_ATOMIC_STORE || ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS) {
      const uint32_t abytes = ins.mem_bytes;
      int64_t alo = 0, ahi = 0;
      if (abytes == 0u || !resolve_sp_relative_offset(fn, ins.src0, snap_sp, &alo) ||
          __builtin_add_overflow(alo, static_cast<int64_t>(abytes), &ahi)) {
        return false;
      }
      if (ahi <= range_lo || alo >= range_hi) {
        tok = ins.mem_token;
        continue;
      }
      return false;
    }

    if (ins.op == OP_MEM_STORE) {
      const uint32_t store_bytes = ins.mem_bytes;
      if (store_bytes == 0u) return false;
      int64_t store_lo = 0, store_hi = 0;
      if (!resolve_sp_relative_offset(fn, ins.src0, snap_sp, &store_lo) ||
          __builtin_add_overflow(store_lo, static_cast<int64_t>(store_bytes), &store_hi)) {
        return false;
      }
      if (store_hi <= range_lo || store_lo >= range_hi) {
        tok = ins.mem_token;
        continue;
      }
      return false;
    }

    return false;
  }
  return false;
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

DarwinSlotResult resolve_darwin_variadic_slot_from_token(const SsaFunction& fn, uint32_t start_tok,
                                                         uint32_t snap_sp, int64_t slot_lo,
                                                         int64_t slot_hi, uint32_t depth,
                                                         StackArgWalkState& ws) {
  if (depth > StackArgWalkState::kMaxPhiDepth) return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
  uint32_t tok = start_tok;
  while (tok != kNoVal && tok < fn.num_insts) {
    if (ws.steps >= StackArgWalkState::kMaxNodes) return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
    ++ws.steps;

    const IrInst& ins = fn.insts[tok];
    if (ins.dead != 0u) return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};

    if (ins.op == OP_PARAM) {
      return {DarwinSlotStatus::CLEAN_NONE, kNoVal, 0u};
    }

    if (ins.op == OP_PHI) {
      const int32_t existing = ws.find(tok);
      if (existing >= 0) {
        if (ws.state[existing] == 1u) return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
        const uint8_t st = static_cast<uint8_t>((ws.cached_val[existing] >> 28u) & 0x3u);
        const uint8_t wb = static_cast<uint8_t>((ws.cached_val[existing] >> 24u) & 0xFu);
        const uint32_t val = (st == static_cast<uint8_t>(DarwinSlotStatus::VALUE))
                                 ? (ws.cached_val[existing] & 0x00FFFFFFu)
                                 : kNoVal;
        return {static_cast<DarwinSlotStatus>(st), val, wb};
      }
      if (ws.count >= StackArgWalkState::kMaxNodes) return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
      const uint32_t slot = ws.count++;
      ws.tok_ids[slot] = tok;
      ws.state[slot] = 1u;  // VISITING
      ws.cached_val[slot] = static_cast<uint32_t>(DarwinSlotStatus::AMBIGUOUS) << 28u;

      if (ins.phi_cnt == 0u || fn.phi_args == nullptr ||
          ins.phi_off + ins.phi_cnt < ins.phi_off ||
          ins.phi_off + ins.phi_cnt > fn.num_phi_args) {
        ws.state[slot] = 2u;
        return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
      }

      DarwinSlotResult merged{DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        const DarwinSlotResult br = resolve_darwin_variadic_slot_from_token(
            fn, fn.phi_args[ins.phi_off + k].val, snap_sp, slot_lo, slot_hi, depth + 1u, ws);
        if (br.status == DarwinSlotStatus::AMBIGUOUS) {
          ws.state[slot] = 2u;
          return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
        }
        if (k == 0u) {
          merged = br;
        } else if (br.status != merged.status || br.val != merged.val ||
                   br.width_bytes != merged.width_bytes) {
          ws.state[slot] = 2u;
          return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
        }
      }
      ws.state[slot] = 2u;
      if (merged.status == DarwinSlotStatus::VALUE && merged.val < 0x01000000u) {
        ws.cached_val[slot] = (static_cast<uint32_t>(merged.status) << 28u) |
                              (static_cast<uint32_t>(merged.width_bytes & 0xFu) << 24u) |
                              merged.val;
      } else if (merged.status == DarwinSlotStatus::CLEAN_NONE) {
        ws.cached_val[slot] = static_cast<uint32_t>(DarwinSlotStatus::CLEAN_NONE) << 28u;
      } else {
        return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
      }
      return merged;
    }

    if (ins.op == OP_ATOMIC_LOAD || ins.op == OP_EXCLUSIVE_CLEAR ||
        (ins.op == OP_SYS_INTRINSIC && ins.subop == IR_SYS_MRS)) {
      tok = ins.mem_token;
      continue;
    }

    if (ins.op == OP_ATOMIC_STORE || ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS) {
      const uint32_t abytes = ins.mem_bytes;
      int64_t alo = 0, ahi = 0;
      if (abytes == 0u || !resolve_sp_relative_offset(fn, ins.src0, snap_sp, &alo) ||
          __builtin_add_overflow(alo, static_cast<int64_t>(abytes), &ahi)) {
        return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
      }
      if (ahi <= slot_lo || alo >= slot_hi) {
        tok = ins.mem_token;
        continue;
      }
      return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
    }

    if (ins.op == OP_MEM_STORE) {
      const uint32_t store_bytes = ins.mem_bytes;
      if (store_bytes == 0u) return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
      int64_t store_lo = 0, store_hi = 0;
      if (!resolve_sp_relative_offset(fn, ins.src0, snap_sp, &store_lo) ||
          __builtin_add_overflow(store_lo, static_cast<int64_t>(store_bytes), &store_hi)) {
        return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
      }
      if (store_hi <= slot_lo || store_lo >= slot_hi) {
        tok = ins.mem_token;
        continue;
      }
      if (store_lo == slot_lo && store_bytes == 8u) {
        return {DarwinSlotStatus::VALUE, ins.src1, 8u};
      }
      if (store_lo == slot_lo && store_bytes == 4u) {
        StackArgWalkState clean_ws{};
        if (is_range_clean_unwritten_from_token(fn, ins.mem_token, snap_sp, slot_lo + 4, slot_hi,
                                                0u, clean_ws)) {
          return {DarwinSlotStatus::VALUE, ins.src1, 4u};
        }
        return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
      }
      return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
    }

    if (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) {
      return {DarwinSlotStatus::CLEAN_NONE, kNoVal, 0u};
    }

    return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
  }
  return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
}

DarwinSlotResult resolve_darwin_variadic_slot(const SsaFunction& fn, uint32_t call_id,
                                              uint32_t snap_sp, uint32_t slot_offset) {
  if (call_id >= fn.num_insts || snap_sp == kNoVal) {
    return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
  }
  const int64_t slot_lo = static_cast<int64_t>(slot_offset);
  int64_t slot_hi = 0;
  if (__builtin_add_overflow(slot_lo, 8, &slot_hi)) {
    return {DarwinSlotStatus::AMBIGUOUS, kNoVal, 0u};
  }
  StackArgWalkState ws{};
  return resolve_darwin_variadic_slot_from_token(fn, fn.insts[call_id].mem_token, snap_sp,
                                                 slot_lo, slot_hi, 0u, ws);
}

uint32_t resolve_stack_arg_value(const SsaFunction& fn, uint32_t call_id, uint32_t snap_sp,
                                 uint32_t stack_offset, uint32_t expected_bytes) {
  if (call_id >= fn.num_insts || snap_sp == kNoVal) return kNoVal;
  if (expected_bytes == 0u || expected_bytes > 16u) return kNoVal;
  const int64_t arg_lo = static_cast<int64_t>(stack_offset);
  int64_t arg_hi = 0;
  if (__builtin_add_overflow(arg_lo, static_cast<int64_t>(expected_bytes), &arg_hi)) return kNoVal;
  StackArgWalkState ws{};
  return resolve_stack_arg_from_token(fn, fn.insts[call_id].mem_token, snap_sp, arg_lo, arg_hi,
                                      expected_bytes, 0u, ws);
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

bool is_written_variadic_arg(const SsaFunction& fn, uint32_t root, uint8_t reg_cls, uint32_t reg_idx) {
  if (root == kNoVal || root >= fn.num_insts || fn.insts[root].dead != 0u) return false;
  uint32_t stack[32];
  uint32_t visited[32];
  uint32_t sp = 0u, nvis = 0u;
  stack[sp++] = root;
  while (sp > 0u) {
    const uint32_t v = stack[--sp];
    if (v == kNoVal || v >= fn.num_insts) continue;
    bool seen = false;
    for (uint32_t j = 0u; j < nvis; ++j) {
      if (visited[j] == v) { seen = true; break; }
    }
    if (seen) continue;
    if (nvis >= 32u) return true;
    visited[nvis++] = v;
    const IrInst& def = fn.insts[v];
    if (def.op == OP_CALL_CLOBBER) continue;
    if (def.op == OP_PARAM && def.reg_class == reg_cls &&
        def.imm == static_cast<uint64_t>(reg_idx)) {
      continue;
    }
    if (def.op == OP_COPY && def.src0 != kNoVal) {
      if (sp >= 32u) return true;
      stack[sp++] = def.src0;
      continue;
    }
    if (def.op == OP_PHI) {
      if (fn.phi_args == nullptr || def.phi_off + def.phi_cnt < def.phi_off ||
          def.phi_off + def.phi_cnt > fn.num_phi_args) {
        return true;
      }
      for (uint32_t k = 0u; k < def.phi_cnt; ++k) {
        const uint32_t pv = fn.phi_args[def.phi_off + k].val;
        if (pv != kNoVal) {
          if (sp >= 32u) return true;
          stack[sp++] = pv;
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
  bool has_stack_store = false;
  bool has_saved_stack_store = false;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& ins = fn.insts[i];
    if (!ins.dead && (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL)) ++n;
    if (!has_saved_stack_store && is_stack_store(fn, ins)) {
      has_stack_store = true;
      has_saved_stack_store = stores_saved_value(fn, ins);
    }
  }
  if (n == 0u) return HEX_OK;

  SsaCallSite* sites = out_arena.alloc<SsaCallSite>(n);
  if (!sites) return HEX_ERR_OOM;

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
      // A full GP argument prefix can spill subsequent arguments to the stack.
      // In that case a replacement store is itself an outgoing candidate.
      const SsaCallRegSnapshot* snap = find_snapshot(fn, i);
      bool full_gp_prefix = snap && fn.call_args && ins.call_arg_cnt >= 8u &&
          ins.call_arg_off <= fn.num_call_args && 8u <= fn.num_call_args - ins.call_arg_off;
      for (uint32_t r = 0u; full_gp_prefix && r < 8u; ++r) {
        const uint32_t value = fn.call_args[ins.call_arg_off + r];
        full_gp_prefix = value < fn.num_insts && value == snap->gp[r];
      }
      s.unprototyped_stack_args_unknown = (has_saved_stack_store || (has_stack_store && full_gp_prefix)) &&
          unknown_stack_args_may_read_store(fn, ins, snap, full_gp_prefix);
      continue;
    }

    s.has_proto = true;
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
            snap ? resolve_stack_arg_value(fn, i, snap->sp, b.stack_offset, expected_bytes) : kNoVal;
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
        const DarwinSlotResult dr = resolve_darwin_variadic_slot(fn, i, snap->sp, slot_off);
        const bool adjacent_store = (dr.status != DarwinSlotStatus::CLEAN_NONE);
        bool explicit_tail = false;
        for (uint32_t a = 0u; a < s.abi.arg_count; ++a)
          if (s.abi.args[a].is_variadic_anonymous) explicit_tail = true;
        s.variadic_extent_unknown = !explicit_tail || adjacent_store;
        if (s.variadic_extent_unknown) partial = true;
      } else {
        for (uint32_t r = 0u; r < 8u && r < kCallSnapGpRegs; ++r) {
          if ((s.abi.gp_arg_mask & (1u << r)) == 0u &&
              is_written_variadic_arg(fn, snap->gp[r], REG_CLASS_GP, r)) {
            if (s.variadic_arg_count < 16u) {
              s.variadic_arg_ids[s.variadic_arg_count++] = snap->gp[r];
            }
          }
        }
        const uint32_t gp_tail_count = s.variadic_arg_count;
        for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) {
          if ((s.abi.fp_arg_mask & (1u << v)) == 0u &&
              is_written_variadic_arg(fn, snap->vec[v], REG_CLASS_VEC, v)) {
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
