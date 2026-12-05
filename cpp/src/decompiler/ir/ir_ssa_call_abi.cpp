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

void clear_site(SsaCallSite& s) {
  __builtin_memset(&s, 0, sizeof(s));
  s.call_inst_id = kNoVal;
  s.sret_value_id = kNoVal;
  for (uint32_t i = 0u; i < 8u; ++i) s.guess_arg_ids[i] = kNoVal;
  for (uint32_t i = 0u; i < hex::abi::kMaxClassifierArgs; ++i) {
    s.arg_value_ids[i] = kNoVal;
    for (uint32_t p = 0u; p < hex::abi::kMaxClassifierPieces; ++p) s.arg_piece_value_ids[i][p] = kNoVal;
  }
  for (uint32_t p = 0u; p < hex::abi::kMaxClassifierPieces; ++p) s.ret_value_ids[p] = kNoVal;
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
  uint8_t* guess = out_arena.alloc<uint8_t>(fn.num_call_snaps + 1u);
  if (!guess) return HEX_ERR_OOM;
  ssa_guess_call_gp_arg_counts(fn, guess);

  uint32_t k = 0u;
  for (uint32_t i = 0u; i < fn.num_insts && k < n; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead || (ins.op != OP_CALL && ins.op != OP_ICALL && ins.op != OP_TAILCALL)) continue;
    SsaCallSite& s = sites[k++];
    clear_site(s);
    s.call_inst_id = i;
    s.target = (ins.op == OP_CALL || (ins.op == OP_TAILCALL && ins.subop == 0u)) ? ins.imm : 0ULL;
    for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
      if (fn.call_snaps[c].call_inst != i) continue;
      s.guess_arg_count = guess[c];
      for (uint32_t a = 0u; a < guess[c] && a < 8u; ++a) s.guess_arg_ids[a] = fn.call_snaps[c].gp[a];
      break;
    }

    hex::abi::CallPrototype proto{};
    const bool have = ins.op != OP_TAILCALL && lookup && lookup->resolve &&
                      lookup->resolve(lookup->user, s.target, i, &proto) && proto.has_args;
    if (!have) {
      // G9: do not invent an argument count or return shape.
      s.has_proto = false;
      s.partial = true;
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
      if (!reg_kind || b.reg_count == 0u) {
        // Stack / indirect-stack / unknown: not resolved here.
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

    // Indirect result pointer (x8).
    if (s.abi.uses_x8_sret) {
      s.sret_value_id = snapshot_value(snap, hex::abi::RegRef{hex::abi::RegBank::GP, 8u});
      if (s.sret_value_id == kNoVal) partial = true;
    }

    // Return pieces.
    s.ret_value_count = 0u;
    if (s.abi.ret.kind != hex::decomp::ir::CallReturnKind::VOID &&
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
