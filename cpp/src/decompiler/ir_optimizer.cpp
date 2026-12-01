#include "ir_optimizer.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex {
namespace runtime {
hex::Arena* shared_scratch_arena();
}  // namespace runtime
}  // namespace hex
#endif

namespace hex {
namespace decomp {

namespace {

using hex::ir::IrBlock;
using hex::ir::IrFunction;
using hex::ir::IrInst;
using hex::ir::IrPhi;
using hex::ir::IrPhiIncoming;
using hex::ir::IrUse;
using hex::ir::kNone;

constexpr uint64_t kFnvOffsetLo = 0xcbf29ce484222325ULL;
constexpr uint64_t kFnvOffsetHi = 0x84222325cbf29ce4ULL;
constexpr uint64_t kFnvPrime = 0x100000001b3ULL;

inline void hash_u32_pair(uint64_t& lo, uint64_t& hi, uint32_t v) {
  for (uint32_t i = 0; i < 4; ++i) {
    const uint8_t b = static_cast<uint8_t>((v >> (i * 8u)) & 0xffu);
    lo ^= static_cast<uint64_t>(b);
    lo *= kFnvPrime;
    hi ^= static_cast<uint64_t>(b) ^ static_cast<uint64_t>(i * 0x9du);
    hi *= kFnvPrime;
  }
}

inline void hash_u64_pair(uint64_t& lo, uint64_t& hi, uint64_t v) {
  hash_u32_pair(lo, hi, static_cast<uint32_t>(v & 0xffffffffULL));
  hash_u32_pair(lo, hi, static_cast<uint32_t>((v >> 32) & 0xffffffffULL));
}

void recompute_digest(IrFunction& fn) {
  uint64_t lo = kFnvOffsetLo;
  uint64_t hi = kFnvOffsetHi;

  hash_u32_pair(lo, hi, fn.header.entry_block);
  hash_u32_pair(lo, hi, fn.header.block_count);
  hash_u32_pair(lo, hi, fn.header.inst_count);
  hash_u32_pair(lo, hi, fn.header.value_count);
  hash_u32_pair(lo, hi, fn.reachable_count);
  hash_u32_pair(lo, hi, fn.scc_count);

  const uint32_t n = fn.header.block_count;
  for (uint32_t b = 0; b < n; ++b) {
    const IrBlock& blk = fn.blocks[b];
    hash_u32_pair(lo, hi, blk.first_inst);
    hash_u32_pair(lo, hi, blk.inst_count);
    hash_u32_pair(lo, hi, blk.succ_count);
    hash_u32_pair(lo, hi, blk.pred_count);
    hash_u32_pair(lo, hi, blk.idom);
    hash_u32_pair(lo, hi, blk.ipdom);
    hash_u32_pair(lo, hi, blk.scc_id);
    hash_u32_pair(lo, hi, blk.loop_header);
  }

  const uint32_t m = fn.header.inst_count;
  for (uint32_t i = 0; i < m; ++i) {
    const IrInst& ins = fn.insts[i];
    hash_u32_pair(lo, hi, (static_cast<uint32_t>(ins.op) << 16) | ins.flags);
    hash_u32_pair(lo, hi, fn.inst_block[i]);
    hash_u32_pair(lo, hi, fn.inst_ssa_dst[i]);
    hash_u32_pair(lo, hi, fn.inst_ssa_arg0[i]);
    hash_u32_pair(lo, hi, fn.inst_ssa_arg1[i]);
    hash_u32_pair(lo, hi, fn.inst_ssa_arg2[i]);
    hash_u64_pair(lo, hi, ins.imm64_or_sym);
  }

  for (size_t p = 0; p < fn.phis.size(); ++p) {
    const IrPhi& phi = fn.phis[p];
    hash_u32_pair(lo, hi, phi.block_id);
    hash_u32_pair(lo, hi, phi.var_id);
    hash_u32_pair(lo, hi, phi.ssa_value_id);
    hash_u32_pair(lo, hi, phi.incoming_count);
    for (uint32_t k = 0; k < phi.incoming_count; ++k) {
      const IrPhiIncoming& inc = fn.phi_incoming[phi.incoming_offset + k];
      hash_u32_pair(lo, hi, inc.pred_block_id);
      hash_u32_pair(lo, hi, inc.ssa_value_id);
    }
  }

  fn.header.digest_lo64 = js::mix64(lo);
  fn.header.digest_hi64 = js::mix64(hi ^ lo);
}

inline uint64_t mask_width(uint64_t v, bool width32) {
  return width32 ? (v & 0xffffffffULL) : v;
}

inline uint64_t all_ones_for(bool width32) {
  return width32 ? 0xffffffffULL : 0xffffffffffffffffULL;
}

// UB-free arithmetic right shift for 64-bit unsigned representation.
inline uint64_t asr64(uint64_t v, uint32_t sh) {
  sh &= 63u;
  if (sh == 0u) return v;
  if ((v & (1ULL << 63)) == 0ULL) return v >> sh;
  const uint64_t fill = ~0ULL << (64u - sh);
  return (v >> sh) | fill;
}

// UB-free arithmetic right shift for 32-bit unsigned representation.
inline uint64_t asr32(uint64_t v, uint32_t sh) {
  const int32_t s = static_cast<int32_t>(static_cast<uint32_t>(v & 0xffffffffULL));
  const int32_t r = js::sar32(s, static_cast<int32_t>(sh & 31u));
  return static_cast<uint64_t>(static_cast<uint32_t>(r));
}

// Evaluate binary operation using wrapping unsigned arithmetic and masked shift widths (UB-free).
bool fold_bin(uint16_t flags, uint64_t lhs, uint64_t rhs, uint64_t* out) {
  const bool w32 = (flags & HEX_IR_FLAG_WIDTH32) != 0u;
  const uint16_t sub = static_cast<uint16_t>(flags & 0x0fu);
  const uint64_t a = mask_width(lhs, w32);
  const uint64_t b = mask_width(rhs, w32);

  switch (sub) {
    case HEX_IR_BIN_ADD:
      *out = mask_width(a + b, w32);
      return true;
    case HEX_IR_BIN_SUB:
      *out = mask_width(a - b, w32);
      return true;
    case HEX_IR_BIN_MUL:
      *out = w32
                 ? static_cast<uint64_t>(static_cast<uint32_t>(
                       js::imul(static_cast<int32_t>(static_cast<uint32_t>(a)),
                                static_cast<int32_t>(static_cast<uint32_t>(b)))))
                 : (a * b);
      return true;
    case HEX_IR_BIN_AND:
      *out = mask_width(a & b, w32);
      return true;
    case HEX_IR_BIN_OR:
      *out = mask_width(a | b, w32);
      return true;
    case HEX_IR_BIN_XOR:
      *out = mask_width(a ^ b, w32);
      return true;
    case HEX_IR_BIN_SHL:
      *out = w32
                 ? static_cast<uint64_t>(static_cast<uint32_t>(
                       js::shl32(static_cast<int32_t>(static_cast<uint32_t>(a)),
                                 static_cast<int32_t>(static_cast<uint32_t>(b)))))
                 : (a << (static_cast<uint32_t>(b) & 63u));
      return true;
    case HEX_IR_BIN_LSR:
      *out = w32
                 ? static_cast<uint64_t>(
                       js::ushr32(static_cast<int32_t>(static_cast<uint32_t>(a)),
                                  static_cast<int32_t>(static_cast<uint32_t>(b))))
                 : (a >> (static_cast<uint32_t>(b) & 63u));
      return true;
    case HEX_IR_BIN_ASR:
      *out = w32 ? asr32(a, static_cast<uint32_t>(b)) : asr64(a, static_cast<uint32_t>(b));
      return true;
    case HEX_IR_BIN_UDIV:
      if (b == 0ULL) return false;
      *out = mask_width(a / b, w32);
      return true;
    case HEX_IR_BIN_UREM:
      if (b == 0ULL) return false;
      *out = mask_width(a % b, w32);
      return true;
    default:
      return false;
  }
}

// Evaluate unary operation (UB-free).
bool fold_un(uint16_t flags, uint64_t val, uint64_t* out) {
  const bool w32 = (flags & HEX_IR_FLAG_WIDTH32) != 0u;
  const uint16_t sub = static_cast<uint16_t>(flags & 0x0fu);
  const uint64_t a = mask_width(val, w32);

  switch (sub) {
    case HEX_IR_UN_NEG:
      *out = mask_width(0ULL - a, w32);
      return true;
    case HEX_IR_UN_NOT:
      *out = mask_width(~a, w32);
      return true;
    case HEX_IR_UN_ZEXT32:
      *out = val & 0xffffffffULL;
      return true;
    case HEX_IR_UN_SEXT32: {
      const uint64_t low = val & 0xffffffffULL;
      *out = (low & 0x80000000ULL) ? (low | 0xffffffff00000000ULL) : low;
      return true;
    }
    default:
      return false;
  }
}

inline bool is_commutative_bin(uint16_t flags) {
  const uint16_t sub = static_cast<uint16_t>(flags & 0x0fu);
  return sub == HEX_IR_BIN_ADD || sub == HEX_IR_BIN_MUL ||
         sub == HEX_IR_BIN_AND || sub == HEX_IR_BIN_OR || sub == HEX_IR_BIN_XOR;
}

inline bool has_side_effects(uint16_t op) {
  switch (op) {
    case HEX_IR_OP_STORE:
    case HEX_IR_OP_LOAD:
    case HEX_IR_OP_CALL:
    case HEX_IR_OP_BR:
    case HEX_IR_OP_CBR:
    case HEX_IR_OP_RET:
    case HEX_IR_OP_STATE_WRITE:
    case HEX_IR_OP_UNKNOWN:
      return true;
    default:
      return false;
  }
}

inline bool is_cse_eligible(uint16_t op) {
  return op == HEX_IR_OP_CONST || op == HEX_IR_OP_BIN ||
         op == HEX_IR_OP_UN || op == HEX_IR_OP_CMP;
}

struct CseKey {
  uint16_t op;
  uint16_t flags;
  uint32_t a0;
  uint32_t a1;
  uint32_t a2;
  uint64_t imm;
};

struct CseKeyTraits {
  static uint64_t hash(const CseKey& k) {
    uint64_t h = js::mix64((static_cast<uint64_t>(k.op) << 16) | k.flags);
    h = js::mix64(h ^ (static_cast<uint64_t>(k.a0) << 32) ^ k.a1);
    h = js::mix64(h ^ (static_cast<uint64_t>(k.a2) << 17) ^ k.imm);
    return h;
  }
  static bool equal(const CseKey& a, const CseKey& b) {
    return a.op == b.op && a.flags == b.flags &&
           a.a0 == b.a0 && a.a1 == b.a1 && a.a2 == b.a2 && a.imm == b.imm;
  }
};

struct CseFrame {
  uint32_t block_id;
  uint32_t child_idx;
  uint32_t undo_start;
  uint8_t entered;
  uint8_t pad0;
  uint16_t pad1;
};

struct RawUse {
  uint32_t ssa_val;
  uint32_t user_index;
  uint8_t user_kind;
  uint8_t operand_slot;
  uint16_t pad;
};

inline void rewrite_to_const(IrFunction& fn, uint32_t inst_id, uint64_t value) {
  IrInst& ins = fn.insts[inst_id];
  ins.op = HEX_IR_OP_CONST;
  ins.flags = 0u;
  ins.arg0 = kNone;
  ins.arg1 = kNone;
  ins.arg2 = kNone;
  ins.imm64_or_sym = value;
  fn.inst_ssa_arg0[inst_id] = kNone;
  fn.inst_ssa_arg1[inst_id] = kNone;
  fn.inst_ssa_arg2[inst_id] = kNone;
}

inline void rewrite_to_mov(IrFunction& fn, uint32_t inst_id, uint32_t src_ssa) {
  IrInst& ins = fn.insts[inst_id];
  ins.op = HEX_IR_OP_MOV;
  ins.flags = 0u;
  ins.arg1 = kNone;
  ins.arg2 = kNone;
  ins.imm64_or_sym = 0ULL;
  fn.inst_ssa_arg0[inst_id] = src_ssa;
  fn.inst_ssa_arg1[inst_id] = kNone;
  fn.inst_ssa_arg2[inst_id] = kNone;
}

// Preserve upper 32-bit zero-extension semantics when simplifying 32-bit identity ops.
inline void rewrite_to_zext32(IrFunction& fn, uint32_t inst_id, uint32_t src_ssa) {
  IrInst& ins = fn.insts[inst_id];
  ins.op = HEX_IR_OP_UN;
  ins.flags = HEX_IR_UN_ZEXT32;
  ins.arg1 = kNone;
  ins.arg2 = kNone;
  ins.imm64_or_sym = 0ULL;
  fn.inst_ssa_arg0[inst_id] = src_ssa;
  fn.inst_ssa_arg1[inst_id] = kNone;
  fn.inst_ssa_arg2[inst_id] = kNone;
}

inline void rewrite_to_nop(IrFunction& fn, uint32_t inst_id) {
  IrInst& ins = fn.insts[inst_id];
  ins.op = HEX_IR_OP_NOP;
  ins.flags = 0u;
  ins.dst_val = kNone;
  ins.arg0 = kNone;
  ins.arg1 = kNone;
  ins.arg2 = kNone;
  ins.imm64_or_sym = 0ULL;
  fn.inst_ssa_dst[inst_id] = kNone;
  fn.inst_ssa_arg0[inst_id] = kNone;
  fn.inst_ssa_arg1[inst_id] = kNone;
  fn.inst_ssa_arg2[inst_id] = kNone;
}

// Rebuild CSR Def-Use chains on fn.use_off / fn.uses after optimization.
HexStatus rebuild_def_use(IrFunction& fn, Arena& scratch) {
  ArenaScope scope(scratch);
  const uint32_t val_count = fn.header.value_count;
  const uint32_t inst_count = fn.header.inst_count;
  const uint32_t phi_count = static_cast<uint32_t>(fn.phis.size());

  Vec<RawUse> raw_uses(&scratch);
  auto add_use = [&](uint32_t val, uint32_t user_idx, HexIrUserKind kind, uint8_t slot) -> HexStatus {
    if (val == kNone || val >= val_count) return HEX_OK;
    if (raw_uses.size() >= hex::ir::kMaxUses) return HEX_ERR_RESOURCE_LIMIT;
    return raw_uses.push_back(RawUse{val, user_idx, static_cast<uint8_t>(kind), slot, 0u})
               ? HEX_OK
               : HEX_ERR_OOM;
  };

  for (uint32_t i = 0; i < inst_count; ++i) {
    if (fn.insts[i].op == HEX_IR_OP_NOP) continue;
    HexStatus st = add_use(fn.inst_ssa_arg0[i], i, HEX_IR_USER_INST, 0u);
    if (st != HEX_OK) return st;
    st = add_use(fn.inst_ssa_arg1[i], i, HEX_IR_USER_INST, 1u);
    if (st != HEX_OK) return st;
    st = add_use(fn.inst_ssa_arg2[i], i, HEX_IR_USER_INST, 2u);
    if (st != HEX_OK) return st;
  }

  for (uint32_t p = 0; p < phi_count; ++p) {
    const IrPhi& phi = fn.phis[p];
    if (phi.ssa_value_id == kNone || phi.incoming_count == 0u) continue;
    for (uint32_t k = 0; k < phi.incoming_count; ++k) {
      const uint32_t v = fn.phi_incoming[phi.incoming_offset + k].ssa_value_id;
      const HexStatus st = add_use(v, p, HEX_IR_USER_PHI, static_cast<uint8_t>(k & 0xffu));
      if (st != HEX_OK) return st;
    }
  }

  fn.use_off.clear();
  if (!fn.use_off.resize(static_cast<size_t>(val_count) + 1u, 0u)) return HEX_ERR_OOM;
  for (size_t i = 0; i < raw_uses.size(); ++i) {
    fn.use_off[raw_uses[i].ssa_val + 1u]++;
  }
  for (uint32_t v = 0; v < val_count; ++v) {
    fn.use_off[v + 1u] += fn.use_off[v];
  }

  const uint32_t total_uses = fn.use_off[val_count];
  fn.uses.clear();
  if (total_uses > 0u) {
    if (!fn.uses.resize(total_uses, IrUse{})) return HEX_ERR_OOM;
    uint32_t* cur = scratch.alloc<uint32_t>(val_count);
    if (!cur) return HEX_ERR_OOM;
    for (uint32_t v = 0; v < val_count; ++v) cur[v] = fn.use_off[v];
    for (size_t i = 0; i < raw_uses.size(); ++i) {
      const RawUse& ru = raw_uses[i];
      fn.uses[cur[ru.ssa_val]++] = IrUse{ru.user_index, ru.user_kind, ru.operand_slot, 0u};
    }
  }
  return HEX_OK;
}

}  // namespace

HexStatus optimize_ir(
    IrFunction& fn,
    Arena& scratch,
    uint32_t max_iters,
    OptStats* out_stats) {
  if (out_stats) mem_set(out_stats, 0, sizeof(OptStats));
  if (fn.header.ssa_ready == 0u) return HEX_ERR_INVALID_ARG;
  if (max_iters == 0u || max_iters > kMaxOptIters) return HEX_ERR_INVALID_ARG;

  const uint32_t n = fn.header.block_count;
  const uint32_t inst_count = fn.header.inst_count;
  const uint32_t val_count = fn.header.value_count;
  const uint32_t phi_count = static_cast<uint32_t>(fn.phis.size());

  if (n == 0u || (inst_count == 0u && phi_count == 0u)) {
    if (out_stats) out_stats->iterations = 1u;
    return HEX_OK;
  }

  if (fn.header.entry_block >= n ||
      fn.blocks.size() < n ||
      fn.reachable_mask.size() < n ||
      fn.block_inst_off.size() < static_cast<size_t>(n) + 1u ||
      fn.insts.size() < inst_count ||
      fn.inst_block.size() < inst_count ||
      fn.inst_ssa_dst.size() < inst_count ||
      fn.inst_ssa_arg0.size() < inst_count ||
      fn.inst_ssa_arg1.size() < inst_count ||
      fn.inst_ssa_arg2.size() < inst_count) {
    return HEX_ERR_INVALID_ARG;
  }

  ArenaScope top_scope(scratch);

  // Pre-build dominator tree children CSR on scratch (constant across optimization iterations).
  uint32_t* dom_child_off = arena_alloc_zeroed<uint32_t>(scratch, static_cast<size_t>(n) + 1u);
  uint32_t* dom_child_list = scratch.alloc<uint32_t>(n);
  uint32_t* dom_child_cur = scratch.alloc<uint32_t>(n);
  if (!dom_child_off || !dom_child_list || !dom_child_cur) return HEX_ERR_OOM;
  for (uint32_t b = 0; b < n; ++b) {
    if (!fn.reachable_mask[b]) continue;
    const uint32_t idom = fn.blocks[b].idom;
    if (idom != kNone && idom < n) dom_child_off[idom + 1u]++;
  }
  for (uint32_t b = 0; b < n; ++b) dom_child_off[b + 1u] += dom_child_off[b];
  for (uint32_t b = 0; b < n; ++b) dom_child_cur[b] = dom_child_off[b];
  for (uint32_t b = 0; b < n; ++b) {
    if (!fn.reachable_mask[b]) continue;
    const uint32_t idom = fn.blocks[b].idom;
    if (idom != kNone && idom < n) dom_child_list[dom_child_cur[idom]++] = b;
  }

  // Reusable per-iteration work arrays on scratch.
  uint8_t* is_const = val_count > 0u ? scratch.alloc<uint8_t>(val_count) : nullptr;
  uint64_t* const_val = val_count > 0u ? scratch.alloc<uint64_t>(val_count) : nullptr;
  uint32_t* rep = val_count > 0u ? scratch.alloc<uint32_t>(val_count) : nullptr;
  uint32_t* def_inst = val_count > 0u ? scratch.alloc<uint32_t>(val_count) : nullptr;
  uint32_t* def_phi = val_count > 0u ? scratch.alloc<uint32_t>(val_count) : nullptr;
  uint8_t* live_val = val_count > 0u ? scratch.alloc<uint8_t>(val_count) : nullptr;
  uint8_t* bitmask_use = val_count > 0u ? scratch.alloc<uint8_t>(val_count) : nullptr;
  uint32_t* def_count = val_count > 0u ? scratch.alloc<uint32_t>(val_count) : nullptr;
  uint8_t* live_inst = inst_count > 0u ? scratch.alloc<uint8_t>(inst_count) : nullptr;
  uint8_t* live_phi = phi_count > 0u ? scratch.alloc<uint8_t>(phi_count) : nullptr;
  if ((val_count > 0u && (!is_const || !const_val || !rep || !def_inst || !def_phi || !live_val || !bitmask_use || !def_count)) ||
      (inst_count > 0u && !live_inst) ||
      (phi_count > 0u && !live_phi)) {
    return HEX_ERR_OOM;
  }

  OptStats stats{};
  bool converged = false;

  for (uint32_t iter = 0; iter < max_iters; ++iter) {
    ArenaScope iter_scope(scratch);
    uint32_t iter_changes = 0u;
    ++stats.iterations;

    // -----------------------------------------------------------------------
    // Pass 1: Copy Propagation & Redundant PHI Simplification
    // -----------------------------------------------------------------------
    if (val_count > 0u) {
      for (uint32_t v = 0; v < val_count; ++v) {
        rep[v] = v;
        def_count[v] = 0u;
      }

      bool has_call = false;
      for (uint32_t i = 0; i < inst_count; ++i) {
        const IrInst& ins = fn.insts[i];
        if (ins.op == HEX_IR_OP_NOP) continue;
        if (ins.op == HEX_IR_OP_CALL) has_call = true;
        const uint32_t dst = fn.inst_ssa_dst[i];
        if (dst != kNone && dst < val_count) ++def_count[dst];
      }
      for (uint32_t p = 0; p < phi_count; ++p) {
        const IrPhi& phi = fn.phis[p];
        if (phi.ssa_value_id != kNone && phi.ssa_value_id < val_count && phi.incoming_count > 0u) {
          ++def_count[phi.ssa_value_id];
        }
      }

      // Deduplicate unmodified single-def parameter/state reads when no CALL or STATE_WRITE
      // reassigns that state slot AND dominance is guaranteed (same block or entry block).
      if (!has_call) {
        OrderedMap<uint64_t, uint32_t> state_read_first_inst(&scratch);
        for (uint32_t i = 0; i < inst_count; ++i) {
          const IrInst& ins = fn.insts[i];
          if (ins.op != HEX_IR_OP_STATE_READ) continue;
          const uint32_t dst = fn.inst_ssa_dst[i];
          if (dst == kNone || dst >= val_count || def_count[dst] != 1u) continue;
          const uint64_t slot = ins.imm64_or_sym;
          bool slot_written = false;
          for (uint32_t j = 0; j < inst_count; ++j) {
            if (fn.insts[j].op == HEX_IR_OP_STATE_WRITE && fn.insts[j].imm64_or_sym == slot) {
              slot_written = true;
              break;
            }
          }
          if (slot_written) continue;
          if (const uint32_t* first_idx = state_read_first_inst.find(slot)) {
            const uint32_t f_blk = fn.inst_block[*first_idx];
            const uint32_t cur_blk = fn.inst_block[i];
            const uint32_t first_val = fn.inst_ssa_dst[*first_idx];
            if ((f_blk == cur_blk || f_blk == fn.header.entry_block) &&
                first_val != kNone && first_val < val_count &&
                first_val != dst && def_count[first_val] <= 1u) {
              rep[dst] = first_val;
            }
          } else {
            if (!state_read_first_inst.set(slot, i)) return HEX_ERR_OOM;
          }
        }
      } else {
        // Even when the function contains CALLs, deduplicate consecutive STATE_READs
        // of the same slot within the same basic block as long as no CALL or STATE_WRITE intervenes.
        for (uint32_t b = 0; b < n; ++b) {
          if (!fn.reachable_mask[b]) continue;
          const uint32_t ib = fn.block_inst_off[b];
          const uint32_t ie = fn.block_inst_off[b + 1u];
          OrderedMap<uint64_t, uint32_t> blk_reads(&scratch);
          for (uint32_t idx = ib; idx < ie; ++idx) {
            const uint32_t id = fn.block_inst_ids[idx];
            const IrInst& ins = fn.insts[id];
            if (ins.op == HEX_IR_OP_NOP) continue;
            if (ins.op == HEX_IR_OP_CALL || ins.op == HEX_IR_OP_UNKNOWN) {
              blk_reads.clear();
              continue;
            }
            if (ins.op == HEX_IR_OP_STATE_WRITE) {
              blk_reads.erase(ins.imm64_or_sym);
              continue;
            }
            if (ins.op != HEX_IR_OP_STATE_READ) continue;
            const uint32_t dst = fn.inst_ssa_dst[id];
            if (dst == kNone || dst >= val_count || def_count[dst] != 1u) continue;
            const uint64_t slot = ins.imm64_or_sym;
            if (const uint32_t* first_val = blk_reads.find(slot)) {
              if (*first_val != dst && def_count[*first_val] <= 1u) {
                rep[dst] = *first_val;
              }
            } else {
              if (!blk_reads.set(slot, dst)) return HEX_ERR_OOM;
            }
          }
        }
      }

      // Collect copies from 64-bit HEX_IR_OP_MOV (single-def parameter/local copies);
      // normalize 32-bit MOV to ZEXT32.
      for (uint32_t i = 0; i < inst_count; ++i) {
        if (fn.insts[i].op != HEX_IR_OP_MOV) continue;
        const uint32_t dst = fn.inst_ssa_dst[i];
        const uint32_t src = fn.inst_ssa_arg0[i];
        if ((fn.insts[i].flags & HEX_IR_FLAG_WIDTH32) != 0u) {
          if (src != kNone) {
            rewrite_to_zext32(fn, i, src);
            ++iter_changes;
          }
          continue;
        }
        if (dst != kNone && src != kNone && dst < val_count && src < val_count) {
          if (dst == src) {
            rewrite_to_nop(fn, i);
            ++iter_changes;
            ++stats.dce_eliminations;
          } else if (def_count[dst] == 1u && def_count[src] <= 1u) {
            rep[dst] = src;
          }
        }
      }

      // Collect redundant PHIs (all non-self incoming values identical).
      for (uint32_t p = 0; p < phi_count; ++p) {
        const IrPhi& phi = fn.phis[p];
        if (phi.ssa_value_id == kNone || phi.incoming_count == 0u) continue;
        uint32_t unique_val = kNone;
        bool redundant = true;
        for (uint32_t k = 0; k < phi.incoming_count; ++k) {
          const uint32_t inc = fn.phi_incoming[phi.incoming_offset + k].ssa_value_id;
          if (inc == phi.ssa_value_id) continue;  // self-reference
          if (inc == kNone || inc >= val_count) {
            redundant = false;
            break;
          }
          if (unique_val == kNone) {
            unique_val = inc;
          } else if (unique_val != inc) {
            redundant = false;
            break;
          }
        }
        if (redundant && unique_val != kNone) {
          rep[phi.ssa_value_id] = unique_val;
        }
      }

      // Iterative path compression with cycle guard.
      for (uint32_t v = 0; v < val_count; ++v) {
        uint32_t cur = rep[v];
        uint32_t steps = 0u;
        while (cur < val_count && rep[cur] != cur && steps < val_count) {
          cur = rep[cur];
          ++steps;
        }
        rep[v] = (steps < val_count) ? cur : v;
      }

      // Rewrite instruction operands.
      for (uint32_t i = 0; i < inst_count; ++i) {
        if (fn.insts[i].op == HEX_IR_OP_NOP) continue;
        auto rewrite_op = [&](uint32_t& slot) {
          if (slot != kNone && slot < val_count && rep[slot] != slot) {
            slot = rep[slot];
            ++iter_changes;
            ++stats.copy_propagations;
          }
        };
        rewrite_op(fn.inst_ssa_arg0[i]);
        rewrite_op(fn.inst_ssa_arg1[i]);
        rewrite_op(fn.inst_ssa_arg2[i]);
      }

      // Rewrite PHI incoming operands & eliminate simplified PHIs.
      for (uint32_t p = 0; p < phi_count; ++p) {
        IrPhi& phi = fn.phis[p];
        if (phi.ssa_value_id == kNone || phi.incoming_count == 0u) continue;
        if (phi.ssa_value_id < val_count && rep[phi.ssa_value_id] != phi.ssa_value_id) {
          phi.ssa_value_id = kNone;
          phi.incoming_count = 0u;
          ++iter_changes;
          ++stats.phi_simplifications;
          continue;
        }
        for (uint32_t k = 0; k < phi.incoming_count; ++k) {
          uint32_t& inc = fn.phi_incoming[phi.incoming_offset + k].ssa_value_id;
          if (inc != kNone && inc < val_count && rep[inc] != inc) {
            inc = rep[inc];
            ++iter_changes;
            ++stats.copy_propagations;
          }
        }
      }

      // Immediately eliminate dead copy temporaries whose uses were all rewritten to rep[dst].
      for (uint32_t i = 0; i < inst_count; ++i) {
        const uint16_t op = fn.insts[i].op;
        const bool is_plain_mov = (op == HEX_IR_OP_MOV && (fn.insts[i].flags & HEX_IR_FLAG_WIDTH32) == 0u);
        if (!is_plain_mov && op != HEX_IR_OP_STATE_READ) continue;
        const uint32_t dst = fn.inst_ssa_dst[i];
        if (dst != kNone && dst < val_count && rep[dst] != dst) {
          rewrite_to_nop(fn, i);
          ++iter_changes;
          ++stats.dce_eliminations;
        }
      }
    }

    // -----------------------------------------------------------------------
    // Pass 2: Constant Folding & Algebraic Simplification
    // -----------------------------------------------------------------------
    if (val_count > 0u) {
      mem_set(is_const, 0, val_count);
      mem_set(bitmask_use, 0, val_count);
      for (uint32_t v = 0; v < val_count; ++v) def_inst[v] = kNone;
      for (uint32_t i = 0; i < inst_count; ++i) {
        const IrInst& ins = fn.insts[i];
        if (ins.op == HEX_IR_OP_NOP) continue;
        const uint32_t dst = fn.inst_ssa_dst[i];
        if (dst != kNone && dst < val_count) {
          def_inst[dst] = i;
          if (ins.op == HEX_IR_OP_CONST) {
            is_const[dst] = 1u;
            const_val[dst] = ins.imm64_or_sym;
          }
        }
        // Track values consumed in bitmask/bitfield/shift contexts so shl(x, 1) -> mul(x, 2) stays safe.
        if (ins.op == HEX_IR_OP_BIN) {
          const uint16_t sub = static_cast<uint16_t>(ins.flags & 0x0fu);
          if (sub == HEX_IR_BIN_AND || sub == HEX_IR_BIN_OR || sub == HEX_IR_BIN_XOR ||
              sub == HEX_IR_BIN_SHL || sub == HEX_IR_BIN_LSR || sub == HEX_IR_BIN_ASR) {
            const uint32_t u0 = fn.inst_ssa_arg0[i];
            const uint32_t u1 = fn.inst_ssa_arg1[i];
            if (u0 != kNone && u0 < val_count) bitmask_use[u0] = 1u;
            if (u1 != kNone && u1 < val_count) bitmask_use[u1] = 1u;
          }
        } else if (ins.op == HEX_IR_OP_UN && (ins.flags & 0x0fu) == HEX_IR_UN_NOT) {
          const uint32_t u0 = fn.inst_ssa_arg0[i];
          if (u0 != kNone && u0 < val_count) bitmask_use[u0] = 1u;
        }
      }

      for (uint32_t i = 0; i < inst_count; ++i) {
        const IrInst& ins = fn.insts[i];
        const uint32_t dst = fn.inst_ssa_dst[i];
        if (dst == kNone || dst >= val_count) continue;

        if (ins.op == HEX_IR_OP_UN) {
          const uint32_t a0 = fn.inst_ssa_arg0[i];
          if (a0 != kNone && a0 < val_count && is_const[a0]) {
            uint64_t folded = 0ULL;
            if (fold_un(ins.flags, const_val[a0], &folded)) {
              rewrite_to_const(fn, i, folded);
              is_const[dst] = 1u;
              const_val[dst] = folded;
              ++iter_changes;
              ++stats.const_folds;
              continue;
            }
          }
          // Fold redundant width-preserving cast chains & double unary identities.
          uint32_t resolved_a0 = a0;
          for (uint32_t step = 0u; step < 4u && resolved_a0 != kNone && resolved_a0 < val_count && def_inst[resolved_a0] != kNone; ++step) {
            const IrInst& md = fn.insts[def_inst[resolved_a0]];
            if (md.op == HEX_IR_OP_MOV && (md.flags & HEX_IR_FLAG_WIDTH32) == 0u &&
                fn.inst_ssa_arg0[def_inst[resolved_a0]] != kNone) {
              resolved_a0 = fn.inst_ssa_arg0[def_inst[resolved_a0]];
            } else {
              break;
            }
          }
          if (resolved_a0 != kNone && resolved_a0 < val_count && def_inst[resolved_a0] != kNone) {
            const uint32_t di = def_inst[resolved_a0];
            const IrInst& def = fn.insts[di];
            const uint16_t sub = static_cast<uint16_t>(ins.flags & 0x0fu);
            const bool w32 = (ins.flags & HEX_IR_FLAG_WIDTH32) != 0u;
            if (sub == HEX_IR_UN_ZEXT32) {
              // zext32(zext32(x)) -> mov(zext32(x)); zext32(op_w32) -> mov(op_w32);
              // zext32(cmp) -> mov(cmp); zext32(and(x, mask<=0xffffffff)) -> mov(and);
              // zext32(lsr64(x, sh>=32)) -> mov(lsr64).
              // Never treat SEXT32 as already zero-extended even if WIDTH32 flag is set.
              const bool def_is_sext32 = (def.op == HEX_IR_OP_UN && (def.flags & 0x0fu) == HEX_IR_UN_SEXT32);
              bool def_bin_upper_zero = false;
              if (def.op == HEX_IR_OP_BIN) {
                const uint16_t dsub = static_cast<uint16_t>(def.flags & 0x0fu);
                const bool dw32 = (def.flags & HEX_IR_FLAG_WIDTH32) != 0u;
                const uint32_t da0 = fn.inst_ssa_arg0[di];
                const uint32_t da1 = fn.inst_ssa_arg1[di];
                const bool dlhs_c = (da0 != kNone && da0 < val_count && is_const[da0]);
                const bool drhs_c = (da1 != kNone && da1 < val_count && is_const[da1]) || (da1 == kNone);
                const uint64_t dlv = dlhs_c ? const_val[da0] : 0ULL;
                const uint64_t drv = (da1 != kNone && da1 < val_count && is_const[da1])
                                         ? const_val[da1]
                                         : def.imm64_or_sym;
                auto val_upper_zero = [&](uint32_t v) -> bool {
                  if (v == kNone || v >= val_count) return false;
                  if (is_const[v]) return const_val[v] <= 0xffffffffULL;
                  if (def_inst[v] == kNone) return false;
                  const IrInst& vd = fn.insts[def_inst[v]];
                  if (vd.op == HEX_IR_OP_CMP) return true;
                  if (vd.op == HEX_IR_OP_UN && (vd.flags & 0x0fu) == HEX_IR_UN_ZEXT32) return true;
                  if ((vd.op == HEX_IR_OP_BIN || vd.op == HEX_IR_OP_UN) &&
                      (vd.flags & HEX_IR_FLAG_WIDTH32) != 0u &&
                      !(vd.op == HEX_IR_OP_UN && (vd.flags & 0x0fu) == HEX_IR_UN_SEXT32)) {
                    return true;
                  }
                  return false;
                };
                if (dsub == HEX_IR_BIN_AND &&
                    ((drhs_c && drv <= 0xffffffffULL) || (dlhs_c && dlv <= 0xffffffffULL) ||
                     val_upper_zero(da0) || val_upper_zero(da1))) {
                  def_bin_upper_zero = true;
                } else if ((dsub == HEX_IR_BIN_OR || dsub == HEX_IR_BIN_XOR) &&
                           val_upper_zero(da0) &&
                           ((da1 == kNone) ? (drv <= 0xffffffffULL) : val_upper_zero(da1))) {
                  def_bin_upper_zero = true;
                } else if (!dw32 && dsub == HEX_IR_BIN_LSR && drhs_c &&
                           (static_cast<uint32_t>(drv) & 63u) >= 32u) {
                  def_bin_upper_zero = true;
                }
              }
              const bool already_zext32 = !def_is_sext32 && (
                  def.op == HEX_IR_OP_CMP ||
                  def_bin_upper_zero ||
                  (def.op == HEX_IR_OP_UN && (def.flags & 0x0fu) == HEX_IR_UN_ZEXT32) ||
                  ((def.op == HEX_IR_OP_BIN || def.op == HEX_IR_OP_UN) &&
                   (def.flags & HEX_IR_FLAG_WIDTH32) != 0u));
              if (already_zext32) {
                rewrite_to_mov(fn, i, resolved_a0);
                ++iter_changes;
                ++stats.algebraic_simplifications;
                continue;
              }
              // zext32(sext32(x)) -> zext32(x)
              if (def_is_sext32) {
                const uint32_t inner_x = fn.inst_ssa_arg0[di];
                if (inner_x != kNone && inner_x < val_count) {
                  fn.inst_ssa_arg0[i] = inner_x;
                  ++iter_changes;
                  ++stats.algebraic_simplifications;
                  continue;
                }
              }
            } else if (sub == HEX_IR_UN_SEXT32) {
              // sext32(sext32(x)) -> mov(sext32(x))
              // sext32(cmp) -> mov(cmp), sext32(and(x, mask<=0x7fffffff)) -> mov(and),
              // sext32(lsr64(x, sh>=33)) -> mov(lsr64) (bit 31 is guaranteed 0).
              bool already_sext32 = (def.op == HEX_IR_OP_UN && (def.flags & 0x0fu) == HEX_IR_UN_SEXT32) ||
                                    (def.op == HEX_IR_OP_CMP);
              if (!already_sext32 && def.op == HEX_IR_OP_BIN) {
                const uint16_t dsub = static_cast<uint16_t>(def.flags & 0x0fu);
                const bool dw32 = (def.flags & HEX_IR_FLAG_WIDTH32) != 0u;
                const uint32_t da0 = fn.inst_ssa_arg0[di];
                const uint32_t da1 = fn.inst_ssa_arg1[di];
                const bool dlhs_c = (da0 != kNone && da0 < val_count && is_const[da0]);
                const bool drhs_c = (da1 != kNone && da1 < val_count && is_const[da1]) || (da1 == kNone);
                const uint64_t dlv = dlhs_c ? const_val[da0] : 0ULL;
                const uint64_t drv = (da1 != kNone && da1 < val_count && is_const[da1])
                                         ? const_val[da1]
                                         : def.imm64_or_sym;
                if (dsub == HEX_IR_BIN_AND &&
                    ((drhs_c && drv <= 0x7fffffffULL) || (dlhs_c && dlv <= 0x7fffffffULL))) {
                  already_sext32 = true;
                } else if (!dw32 && dsub == HEX_IR_BIN_LSR && drhs_c &&
                           (static_cast<uint32_t>(drv) & 63u) >= 33u) {
                  already_sext32 = true;
                }
              }
              if (already_sext32) {
                rewrite_to_mov(fn, i, resolved_a0);
                ++iter_changes;
                ++stats.algebraic_simplifications;
                continue;
              }
              // sext32(zext32(x)) -> sext32(x)
              if (def.op == HEX_IR_OP_UN && (def.flags & 0x0fu) == HEX_IR_UN_ZEXT32) {
                const uint32_t inner_x = fn.inst_ssa_arg0[di];
                if (inner_x != kNone && inner_x < val_count) {
                  fn.inst_ssa_arg0[i] = inner_x;
                  ++iter_changes;
                  ++stats.algebraic_simplifications;
                  continue;
                }
              }
            } else if ((sub == HEX_IR_UN_NEG || sub == HEX_IR_UN_NOT) &&
                       def.op == HEX_IR_OP_UN && (def.flags & 0x0fu) == sub &&
                       (((def.flags & HEX_IR_FLAG_WIDTH32) != 0u) == w32)) {
              const uint32_t inner_x = fn.inst_ssa_arg0[di];
              if (inner_x != kNone && inner_x < val_count) {
                if (w32) rewrite_to_zext32(fn, i, inner_x);
                else rewrite_to_mov(fn, i, inner_x);
                ++iter_changes;
                ++stats.algebraic_simplifications;
                continue;
              }
            }
          }
        } else if (ins.op == HEX_IR_OP_BIN) {
          const uint32_t a0 = fn.inst_ssa_arg0[i];
          const uint32_t a1 = fn.inst_ssa_arg1[i];
          const bool w32 = (ins.flags & HEX_IR_FLAG_WIDTH32) != 0u;
          const uint16_t sub = static_cast<uint16_t>(ins.flags & 0x0fu);
          const uint64_t ones = all_ones_for(w32);

          const bool lhs_c = (a0 != kNone && a0 < val_count && is_const[a0]);
          const bool rhs_c = (a1 != kNone && a1 < val_count && is_const[a1]) || (a1 == kNone);
          const uint64_t lv = lhs_c ? mask_width(const_val[a0], w32) : 0ULL;
          const uint64_t rv = (a1 != kNone && a1 < val_count && is_const[a1])
                                  ? mask_width(const_val[a1], w32)
                                  : mask_width(ins.imm64_or_sym, w32);

          if (lhs_c && rhs_c) {
            uint64_t folded = 0ULL;
            if (fold_bin(ins.flags, lv, rv, &folded)) {
              rewrite_to_const(fn, i, folded);
              is_const[dst] = 1u;
              const_val[dst] = folded;
              ++iter_changes;
              ++stats.const_folds;
              continue;
            }
          }

          // Algebraic identities
          uint32_t ident_src = kNone;
          bool to_const = false;
          uint64_t c_out = 0ULL;
          const bool same_ops = (a0 != kNone && a0 == a1);

          switch (sub) {
            case HEX_IR_BIN_ADD:
              if (rhs_c && rv == 0ULL && a0 != kNone) ident_src = a0;
              else if (lhs_c && lv == 0ULL && a1 != kNone) ident_src = a1;
              else if (a1 != kNone && a1 < val_count && def_inst[a1] != kNone &&
                       fn.insts[def_inst[a1]].op == HEX_IR_OP_UN &&
                       (fn.insts[def_inst[a1]].flags & 0x0fu) == HEX_IR_UN_NEG &&
                       (((fn.insts[def_inst[a1]].flags & HEX_IR_FLAG_WIDTH32) != 0u) == w32) &&
                       fn.inst_ssa_arg0[def_inst[a1]] == a0) {
                to_const = true; c_out = 0ULL;
              } else if (a0 != kNone && a0 < val_count && def_inst[a0] != kNone &&
                         fn.insts[def_inst[a0]].op == HEX_IR_OP_UN &&
                         (fn.insts[def_inst[a0]].flags & 0x0fu) == HEX_IR_UN_NEG &&
                         (((fn.insts[def_inst[a0]].flags & HEX_IR_FLAG_WIDTH32) != 0u) == w32) &&
                         fn.inst_ssa_arg0[def_inst[a0]] == a1) {
                to_const = true; c_out = 0ULL;
              }
              break;
            case HEX_IR_BIN_SUB:
              if (rhs_c && rv == 0ULL && a0 != kNone) ident_src = a0;
              else if (same_ops) { to_const = true; c_out = 0ULL; }
              else if (lhs_c && lv == 0ULL && a1 != kNone && a1 < val_count && def_inst[a1] != kNone &&
                       fn.insts[def_inst[a1]].op == HEX_IR_OP_UN &&
                       (fn.insts[def_inst[a1]].flags & 0x0fu) == HEX_IR_UN_NEG &&
                       (((fn.insts[def_inst[a1]].flags & HEX_IR_FLAG_WIDTH32) != 0u) == w32) &&
                       fn.inst_ssa_arg0[def_inst[a1]] != kNone) {
                ident_src = fn.inst_ssa_arg0[def_inst[a1]];
              }
              break;
            case HEX_IR_BIN_MUL:
              if ((rhs_c && rv == 0ULL) || (lhs_c && lv == 0ULL)) { to_const = true; c_out = 0ULL; }
              else if (rhs_c && rv == 1ULL && a0 != kNone) ident_src = a0;
              else if (lhs_c && lv == 1ULL && a1 != kNone) ident_src = a1;
              break;
            case HEX_IR_BIN_AND:
              if ((rhs_c && rv == 0ULL) || (lhs_c && lv == 0ULL)) { to_const = true; c_out = 0ULL; }
              else if (rhs_c && rv == ones && a0 != kNone) ident_src = a0;
              else if (lhs_c && lv == ones && a1 != kNone) ident_src = a1;
              else if (same_ops) ident_src = a0;
              break;
            case HEX_IR_BIN_OR:
              if ((rhs_c && rv == ones) || (lhs_c && lv == ones)) { to_const = true; c_out = ones; }
              else if (rhs_c && rv == 0ULL && a0 != kNone) ident_src = a0;
              else if (lhs_c && lv == 0ULL && a1 != kNone) ident_src = a1;
              else if (same_ops) ident_src = a0;
              break;
            case HEX_IR_BIN_XOR:
              if (rhs_c && rv == 0ULL && a0 != kNone) ident_src = a0;
              else if (lhs_c && lv == 0ULL && a1 != kNone) ident_src = a1;
              else if (same_ops) { to_const = true; c_out = 0ULL; }
              break;
            case HEX_IR_BIN_SHL:
            case HEX_IR_BIN_LSR:
            case HEX_IR_BIN_ASR: {
              const uint32_t sh_mask = w32 ? 31u : 63u;
              if (rhs_c && (static_cast<uint32_t>(rv) & sh_mask) == 0u && a0 != kNone) ident_src = a0;
              else if (lhs_c && lv == 0ULL) { to_const = true; c_out = 0ULL; }
              break;
            }
            case HEX_IR_BIN_UDIV:
              if (rhs_c && rv == 1ULL && a0 != kNone) ident_src = a0;
              break;
            case HEX_IR_BIN_UREM:
              if (rhs_c && rv == 1ULL) { to_const = true; c_out = 0ULL; }
              break;
            default:
              break;
          }

          if (to_const) {
            rewrite_to_const(fn, i, c_out);
            is_const[dst] = 1u;
            const_val[dst] = c_out;
            ++iter_changes;
            ++stats.algebraic_simplifications;
          } else if (ident_src != kNone) {
            bool already_zext32 = false;
            if (w32 && ident_src < val_count && def_inst[ident_src] != kNone) {
              const IrInst& id_def = fn.insts[def_inst[ident_src]];
              const bool id_is_sext32 = (id_def.op == HEX_IR_OP_UN && (id_def.flags & 0x0fu) == HEX_IR_UN_SEXT32);
              already_zext32 = !id_is_sext32 && (
                  (id_def.op == HEX_IR_OP_UN && (id_def.flags & 0x0fu) == HEX_IR_UN_ZEXT32) ||
                  ((id_def.op == HEX_IR_OP_BIN || id_def.op == HEX_IR_OP_UN) &&
                   (id_def.flags & HEX_IR_FLAG_WIDTH32) != 0u));
            }
            if (w32 && !already_zext32) {
              rewrite_to_zext32(fn, i, ident_src);
            } else {
              rewrite_to_mov(fn, i, ident_src);
            }
            ++iter_changes;
            ++stats.algebraic_simplifications;
          } else if (!w32 && sub == HEX_IR_BIN_AND &&
                     ((rhs_c && rv == 0xffffffffULL && a0 != kNone) ||
                      (lhs_c && lv == 0xffffffffULL && a1 != kNone))) {
            // Canonicalize 64-bit `x & 0xFFFFFFFFULL` -> `zext32(x)` (or `mov(x)` if already zero-extended).
            const uint32_t mask_src = (rhs_c && rv == 0xffffffffULL && a0 != kNone) ? a0 : a1;
            bool src_zext32 = false;
            if (mask_src < val_count && def_inst[mask_src] != kNone) {
              const IrInst& sdef = fn.insts[def_inst[mask_src]];
              const bool s_is_sext32 = (sdef.op == HEX_IR_OP_UN && (sdef.flags & 0x0fu) == HEX_IR_UN_SEXT32);
              src_zext32 = !s_is_sext32 && (
                  sdef.op == HEX_IR_OP_CMP ||
                  (sdef.op == HEX_IR_OP_UN && (sdef.flags & 0x0fu) == HEX_IR_UN_ZEXT32) ||
                  ((sdef.op == HEX_IR_OP_BIN || sdef.op == HEX_IR_OP_UN) &&
                   (sdef.flags & HEX_IR_FLAG_WIDTH32) != 0u));
            }
            if (src_zext32) rewrite_to_mov(fn, i, mask_src);
            else rewrite_to_zext32(fn, i, mask_src);
            ++iter_changes;
            ++stats.algebraic_simplifications;
          } else if (sub == HEX_IR_BIN_SHL && rhs_c && a0 != kNone && !bitmask_use[dst]) {
            // Fold shift-by-1 multiply idiom: shl(x, 1) -> mul(x, 2) outside bitmask/bitfield contexts.
            const uint32_t sh_mask = w32 ? 31u : 63u;
            if ((static_cast<uint32_t>(rv) & sh_mask) == 1u) {
              IrInst& mut_ins = fn.insts[i];
              mut_ins.flags = static_cast<uint16_t>((mut_ins.flags & static_cast<uint16_t>(~0x0fu)) | HEX_IR_BIN_MUL);
              mut_ins.arg1 = kNone;
              fn.inst_ssa_arg1[i] = kNone;
              mut_ins.imm64_or_sym = 2ULL;
              ++iter_changes;
              ++stats.algebraic_simplifications;
            }
          } else if (rhs_c && !lhs_c && a0 != kNone && a0 < val_count && def_inst[a0] != kNone) {
            // Associative constant folding: (x op c1) op c2 -> x op (c1 op' c2)
            const uint32_t di = def_inst[a0];
            const IrInst& def = fn.insts[di];
            if (def.op == HEX_IR_OP_BIN && (((def.flags & HEX_IR_FLAG_WIDTH32) != 0u) == w32)) {
              const uint16_t dsub = static_cast<uint16_t>(def.flags & 0x0fu);
              const uint32_t da0 = fn.inst_ssa_arg0[di];
              const uint32_t da1 = fn.inst_ssa_arg1[di];
              const bool d_rhs_c = (da1 != kNone && da1 < val_count && is_const[da1]) || (da1 == kNone);
              if (d_rhs_c && da0 != kNone && da0 < val_count) {
                const uint64_t drv = (da1 != kNone && da1 < val_count && is_const[da1])
                                         ? mask_width(const_val[da1], w32)
                                         : mask_width(def.imm64_or_sym, w32);
                bool can_assoc = false;
                uint64_t new_imm = 0ULL;
                if (dsub == sub && (sub == HEX_IR_BIN_ADD || sub == HEX_IR_BIN_SUB)) {
                  new_imm = mask_width(drv + rv, w32);
                  can_assoc = true;
                } else if (dsub == HEX_IR_BIN_ADD && sub == HEX_IR_BIN_SUB && drv == rv) {
                  if (w32) rewrite_to_zext32(fn, i, da0);
                  else rewrite_to_mov(fn, i, da0);
                  ++iter_changes;
                  ++stats.algebraic_simplifications;
                  continue;
                } else if (dsub == HEX_IR_BIN_SUB && sub == HEX_IR_BIN_ADD && drv == rv) {
                  if (w32) rewrite_to_zext32(fn, i, da0);
                  else rewrite_to_mov(fn, i, da0);
                  ++iter_changes;
                  ++stats.algebraic_simplifications;
                  continue;
                } else if (dsub == sub && sub == HEX_IR_BIN_MUL) {
                  uint64_t prod = 0ULL;
                  if (fold_bin(ins.flags, drv, rv, &prod)) {
                    new_imm = prod;
                    can_assoc = true;
                  }
                } else if (dsub == sub && (sub == HEX_IR_BIN_AND || sub == HEX_IR_BIN_OR || sub == HEX_IR_BIN_XOR)) {
                  uint64_t comb = 0ULL;
                  if (fold_bin(ins.flags, drv, rv, &comb)) {
                    new_imm = comb;
                    can_assoc = true;
                  }
                } else if (dsub == sub && (sub == HEX_IR_BIN_SHL || sub == HEX_IR_BIN_LSR)) {
                  const uint32_t width_bits = w32 ? 32u : 64u;
                  const uint32_t sh_mask = width_bits - 1u;
                  const uint32_t s1 = static_cast<uint32_t>(drv) & sh_mask;
                  const uint32_t s2 = static_cast<uint32_t>(rv) & sh_mask;
                  if (s1 + s2 >= width_bits) {
                    rewrite_to_const(fn, i, 0ULL);
                    is_const[dst] = 1u;
                    const_val[dst] = 0ULL;
                    ++iter_changes;
                    ++stats.const_folds;
                    continue;
                  }
                  new_imm = static_cast<uint64_t>(s1 + s2);
                  can_assoc = true;
                }
                if (can_assoc) {
                  IrInst& mut_ins = fn.insts[i];
                  fn.inst_ssa_arg0[i] = da0;
                  mut_ins.arg1 = kNone;
                  fn.inst_ssa_arg1[i] = kNone;
                  mut_ins.imm64_or_sym = new_imm;
                  ++iter_changes;
                  ++stats.const_folds;
                }
              }
            }
          }
        }
      }
    }

    // Propagate any 64-bit MOVs created during Pass 2 before running CSE.
    if (val_count > 0u) {
      bool any_mov = false;
      for (uint32_t v = 0; v < val_count; ++v) rep[v] = v;
      for (uint32_t i = 0; i < inst_count; ++i) {
        if (fn.insts[i].op == HEX_IR_OP_MOV && (fn.insts[i].flags & HEX_IR_FLAG_WIDTH32) == 0u) {
          const uint32_t dst = fn.inst_ssa_dst[i];
          const uint32_t src = fn.inst_ssa_arg0[i];
          if (dst != kNone && src != kNone && dst < val_count && src < val_count &&
              dst != src && def_count[dst] == 1u && def_count[src] <= 1u) {
            rep[dst] = src;
            any_mov = true;
          }
        }
      }
      if (any_mov) {
        for (uint32_t v = 0; v < val_count; ++v) {
          uint32_t cur = rep[v];
          uint32_t steps = 0u;
          while (cur < val_count && rep[cur] != cur && steps < val_count) {
            cur = rep[cur];
            ++steps;
          }
          rep[v] = (steps < val_count) ? cur : v;
        }
        for (uint32_t i = 0; i < inst_count; ++i) {
          if (fn.insts[i].op == HEX_IR_OP_NOP) continue;
          auto rw = [&](uint32_t& slot) {
            if (slot != kNone && slot < val_count && rep[slot] != slot) {
              slot = rep[slot];
              ++iter_changes;
              ++stats.copy_propagations;
            }
          };
          rw(fn.inst_ssa_arg0[i]);
          rw(fn.inst_ssa_arg1[i]);
          rw(fn.inst_ssa_arg2[i]);
        }
      }
    }

    // -----------------------------------------------------------------------
    // Pass 3: Deterministic Dominator-Tree CSE (Scoped OrderedMap, Non-Recursive)
    // -----------------------------------------------------------------------
    if (fn.reachable_mask[fn.header.entry_block]) {
      OrderedMap<CseKey, uint32_t, CseKeyTraits> cse_table(&scratch);
      Vec<CseKey> undo_keys(&scratch);
      Vec<CseFrame> frames(&scratch);
      if (!frames.push_back(CseFrame{fn.header.entry_block, dom_child_off[fn.header.entry_block], 0u, 0u, 0u, 0u})) {
        return HEX_ERR_OOM;
      }

      while (!frames.empty()) {
        CseFrame& frame = frames.back();
        const uint32_t b = frame.block_id;
        if (!frame.entered) {
          frame.entered = 1u;
          frame.undo_start = static_cast<uint32_t>(undo_keys.size());

          const uint32_t ib = fn.block_inst_off[b];
          const uint32_t ie = fn.block_inst_off[b + 1u];
          for (uint32_t idx = ib; idx < ie; ++idx) {
            const uint32_t inst_id = fn.block_inst_ids[idx];
            const IrInst& ins = fn.insts[inst_id];
            const uint32_t dst = fn.inst_ssa_dst[inst_id];
            if (dst == kNone || !is_cse_eligible(ins.op)) continue;

            uint32_t a0 = fn.inst_ssa_arg0[inst_id];
            uint32_t a1 = fn.inst_ssa_arg1[inst_id];
            const uint32_t a2 = fn.inst_ssa_arg2[inst_id];
            if (ins.op == HEX_IR_OP_BIN && is_commutative_bin(ins.flags) &&
                a0 != kNone && a1 != kNone && a1 < a0) {
              swap_val(a0, a1);
            }

            const uint64_t imm = (ins.op == HEX_IR_OP_CONST ||
                                  ins.op == HEX_IR_OP_CMP ||
                                  (ins.op == HEX_IR_OP_BIN && a1 == kNone))
                                     ? ins.imm64_or_sym
                                     : 0ULL;
            const CseKey key{ins.op, ins.flags, a0, a1, a2, imm};
            if (const uint32_t* prev_val = cse_table.find(key)) {
              if (*prev_val != dst) {
                rewrite_to_mov(fn, inst_id, *prev_val);
                ++iter_changes;
                ++stats.cse_eliminations;
              }
            } else {
              if (!cse_table.set(key, dst)) return HEX_ERR_OOM;
              if (!undo_keys.push_back(key)) return HEX_ERR_OOM;
            }
          }
        }

        const uint32_t child_end = dom_child_off[b + 1u];
        if (frame.child_idx < child_end) {
          const uint32_t child = dom_child_list[frame.child_idx++];
          if (!frames.push_back(CseFrame{child, dom_child_off[child], 0u, 0u, 0u, 0u})) {
            return HEX_ERR_OOM;
          }
          continue;
        }

        // Backtrack: remove CSE entries added in this dominator subtree.
        while (undo_keys.size() > frame.undo_start) {
          cse_table.erase(undo_keys.back());
          undo_keys.pop_back();
        }
        frames.pop_back();
      }
    }

    // -----------------------------------------------------------------------
    // Pass 4: Side-Effect-Preserving Dead Code Elimination (Non-Recursive Worklist)
    // -----------------------------------------------------------------------
    if (val_count > 0u) {
      for (uint32_t v = 0; v < val_count; ++v) {
        def_inst[v] = kNone;
        def_phi[v] = kNone;
        live_val[v] = 0u;
      }
      if (inst_count > 0u) mem_set(live_inst, 0, inst_count);
      if (phi_count > 0u) mem_set(live_phi, 0, phi_count);

      for (uint32_t i = 0; i < inst_count; ++i) {
        if (fn.insts[i].op == HEX_IR_OP_NOP) continue;
        const uint32_t dst = fn.inst_ssa_dst[i];
        if (dst != kNone && dst < val_count) def_inst[dst] = i;
      }
      for (uint32_t p = 0; p < phi_count; ++p) {
        const uint32_t dst = fn.phis[p].ssa_value_id;
        if (dst != kNone && dst < val_count && fn.phis[p].incoming_count > 0u) {
          def_phi[dst] = p;
        }
      }

      Vec<uint32_t> work_vals(&scratch);
      auto push_live_val = [&](uint32_t v) -> bool {
        if (v == kNone || v >= val_count || live_val[v]) return true;
        live_val[v] = 1u;
        return work_vals.push_back(v);
      };

      // Eliminate intra-block dead stores unconditionally overwritten before any observable read/call.
      for (uint32_t b = 0; b < n; ++b) {
        if (!fn.reachable_mask[b]) continue;
        const uint32_t ib = fn.block_inst_off[b];
        const uint32_t ie = fn.block_inst_off[b + 1u];
        for (uint32_t idx = ib; idx < ie; ++idx) {
          const uint32_t id = fn.block_inst_ids[idx];
          const IrInst& ins = fn.insts[id];
          if (ins.op == HEX_IR_OP_STATE_WRITE) {
            const uint64_t slot = ins.imm64_or_sym;
            bool overwritten = false;
            for (uint32_t nxt = idx + 1u; nxt < ie; ++nxt) {
              const uint32_t nid = fn.block_inst_ids[nxt];
              const IrInst& nins = fn.insts[nid];
              if (nins.op == HEX_IR_OP_NOP) continue;
              if (nins.op == HEX_IR_OP_STATE_WRITE && nins.imm64_or_sym == slot) {
                overwritten = true;
                break;
              }
              if ((nins.op == HEX_IR_OP_STATE_READ && nins.imm64_or_sym == slot) ||
                  nins.op == HEX_IR_OP_CALL || nins.op == HEX_IR_OP_UNKNOWN ||
                  nins.op == HEX_IR_OP_BR || nins.op == HEX_IR_OP_CBR || nins.op == HEX_IR_OP_RET) {
                break;
              }
            }
            if (overwritten) {
              rewrite_to_nop(fn, id);
              ++iter_changes;
              ++stats.dce_eliminations;
            }
          } else if (ins.op == HEX_IR_OP_STORE && fn.inst_ssa_arg0[id] != kNone) {
            const uint32_t addr_val = fn.inst_ssa_arg0[id];
            const uint16_t st_flags = ins.flags;
            const uint64_t st_imm = ins.imm64_or_sym;
            bool overwritten = false;
            for (uint32_t nxt = idx + 1u; nxt < ie; ++nxt) {
              const uint32_t nid = fn.block_inst_ids[nxt];
              const IrInst& nins = fn.insts[nid];
              if (nins.op == HEX_IR_OP_NOP) continue;
              if (nins.op == HEX_IR_OP_STORE) {
                if (fn.inst_ssa_arg0[nid] == addr_val && nins.flags == st_flags && nins.imm64_or_sym == st_imm) {
                  overwritten = true;
                }
                break;
              }
              if (nins.op == HEX_IR_OP_LOAD || nins.op == HEX_IR_OP_CALL || nins.op == HEX_IR_OP_UNKNOWN ||
                  nins.op == HEX_IR_OP_BR || nins.op == HEX_IR_OP_CBR || nins.op == HEX_IR_OP_RET) {
                break;
              }
            }
            if (overwritten) {
              rewrite_to_nop(fn, id);
              ++iter_changes;
              ++stats.dce_eliminations;
            }
          }
        }
      }

      // Seed roots: all side-effecting instructions in REACHABLE blocks only
      // (unreachable blocks are swept cleanly by DCE).
      for (uint32_t i = 0; i < inst_count; ++i) {
        if (fn.insts[i].op == HEX_IR_OP_NOP) continue;
        const uint32_t blk_id = fn.inst_block[i];
        if (blk_id < n && !fn.reachable_mask[blk_id]) continue;
        if (!has_side_effects(fn.insts[i].op)) continue;
        live_inst[i] = 1u;
        if (!push_live_val(fn.inst_ssa_arg0[i])) return HEX_ERR_OOM;
        if (!push_live_val(fn.inst_ssa_arg1[i])) return HEX_ERR_OOM;
        if (!push_live_val(fn.inst_ssa_arg2[i])) return HEX_ERR_OOM;
      }

      while (!work_vals.empty()) {
        const uint32_t v = work_vals.back();
        work_vals.pop_back();
        const uint32_t di = def_inst[v];
        if (di != kNone && !live_inst[di]) {
          live_inst[di] = 1u;
          if (!push_live_val(fn.inst_ssa_arg0[di])) return HEX_ERR_OOM;
          if (!push_live_val(fn.inst_ssa_arg1[di])) return HEX_ERR_OOM;
          if (!push_live_val(fn.inst_ssa_arg2[di])) return HEX_ERR_OOM;
        }
        const uint32_t dp = def_phi[v];
        if (dp != kNone && !live_phi[dp]) {
          live_phi[dp] = 1u;
          const IrPhi& phi = fn.phis[dp];
          for (uint32_t k = 0; k < phi.incoming_count; ++k) {
            if (!push_live_val(fn.phi_incoming[phi.incoming_offset + k].ssa_value_id)) {
              return HEX_ERR_OOM;
            }
          }
        }
      }

      // Sweep dead instructions and dead PHIs.
      for (uint32_t i = 0; i < inst_count; ++i) {
        if (fn.insts[i].op == HEX_IR_OP_NOP) continue;
        if (!live_inst[i]) {
          rewrite_to_nop(fn, i);
          ++iter_changes;
          ++stats.dce_eliminations;
        }
      }
      for (uint32_t p = 0; p < phi_count; ++p) {
        if (fn.phis[p].ssa_value_id == kNone || fn.phis[p].incoming_count == 0u) continue;
        if (!live_phi[p]) {
          fn.phis[p].ssa_value_id = kNone;
          fn.phis[p].incoming_count = 0u;
          ++iter_changes;
          ++stats.dce_eliminations;
        }
      }
    }

    stats.total_changes += iter_changes;
    if (iter_changes == 0u) {
      converged = true;
      break;
    }
  }

  const HexStatus du_st = rebuild_def_use(fn, scratch);
  if (du_st != HEX_OK) return du_st;
  recompute_digest(fn);

  if (out_stats) *out_stats = stats;
  return converged ? HEX_OK : HEX_ERR_RESOURCE_LIMIT;
}

namespace {

#if defined(HEX_UNIFIED_WASM)
// optimize_ir() uses ArenaScope without reset(), so sub-allocating from
// shared_scratch_arena() preserves any live caller scratch allocations.
Arena& default_opt_scratch() {
  return *hex::runtime::shared_scratch_arena();
}
#else
alignas(8) uint8_t g_opt_scratch_buf[256u * 1024u];
Arena g_opt_scratch_arena;
bool g_opt_scratch_ready = false;

Arena& default_opt_scratch() {
  if (!g_opt_scratch_ready) {
    g_opt_scratch_arena.init_fixed(g_opt_scratch_buf, sizeof(g_opt_scratch_buf));
    g_opt_scratch_ready = true;
  }
  return g_opt_scratch_arena;
}
#endif

}  // namespace

}  // namespace decomp
}  // namespace hex

extern "C" {

HexStatus hex_decomp_optimize_ir(
    uint32_t ir_handle,
    uint32_t max_iters,
    uint32_t* out_changed_count) {
  if (out_changed_count) *out_changed_count = 0u;
#if HEX_DECOMP_HAS_RESIDENT_IR
  hex::ir::IrFunction* fn = hex::ir::default_store().lookup_mut(ir_handle);
  if (!fn) return HEX_ERR_INVALID_ARG;
  hex::decomp::OptStats stats{};
  const HexStatus st = hex::decomp::optimize_ir(*fn, hex::decomp::default_opt_scratch(), max_iters, &stats);
  if (out_changed_count) *out_changed_count = stats.total_changes;
  return st;
#else
  (void)ir_handle;
  (void)max_iters;
  (void)hex::decomp::default_opt_scratch();
  return HEX_ERR_INVALID_ARG;
#endif
}

}  // extern "C"
