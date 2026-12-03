#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/ir_ctype_bridge.hpp"

namespace hex::decompiler::ir {

namespace {

static constexpr uint32_t kMaxExprBuildDepth = 48u;

static inline uint32_t cstr_len_bounded(const char* s, uint32_t cap) {
  if (!s) return 0u;
  uint32_t n = 0u;
  while (n < cap && s[n] != '\0') ++n;
  return n;
}

static inline uint32_t format_hex_u64(uint64_t v, char* dst, uint32_t cap) {
  static constexpr char kHex[] = "0123456789abcdef";
  if (!dst || cap == 0u) return 0u;
  char tmp[16];
  uint32_t n = 0u;
  do {
    tmp[n++] = kHex[v & 0xFu];
    v >>= 4u;
  } while (v != 0ULL && n < 16u);
  uint32_t out = 0u;
  while (n > 0u && out + 1u < cap) {
    dst[out++] = tmp[--n];
  }
  dst[out] = '\0';
  return out;
}

static inline uint32_t format_prefixed_hex(const char* prefix, uint64_t v, char* dst, uint32_t cap) {
  if (!dst || cap == 0u) return 0u;
  uint32_t out = 0u;
  if (prefix) {
    for (uint32_t i = 0u; prefix[i] != '\0' && out + 1u < cap; ++i) {
      dst[out++] = prefix[i];
    }
  }
  out += format_hex_u64(v, dst + out, cap - out);
  return out;
}

static inline uint32_t follow_copies(const IrInst* insts, uint32_t inst_count, uint32_t id) {
  for (uint32_t step = 0u; step < 16u; ++step) {
    if (id == kNoVal || id >= inst_count) return kNoVal;
    const IrInst& ins = insts[id];
    if (ins.op == OP_COPY && ins.src0 != kNoVal && ins.src0 < inst_count && ins.src0 != id) {
      id = ins.src0;
      continue;
    }
    break;
  }
  return id;
}

static inline CType ctype_from_ir_inst(const IrInst& ins) {
  const uint8_t bits = (ins.width == 8u || ins.width == 16u || ins.width == 32u || ins.width == 64u)
                           ? ins.width
                           : 64u;
  if (ins.reg_class == REG_CLASS_VEC ||
      (ins.op >= OP_FP_ADD && ins.op <= OP_FP_SELECT &&
       ins.op != OP_FP_FCVTZS && ins.op != OP_FP_FCVTZU && ins.op != OP_FP_CMP)) {
    return CType::f(bits == 32u ? 32u : 64u);
  }
  if (ins.is_signed_hint != 0u || (ins.mem_flags & IR_MEM_SIGNED) != 0u) {
    return CType::i(bits);
  }
  if (ins.op == OP_SDIV || ins.op == OP_ASR || ins.op == OP_SEXT || ins.op == OP_NEG ||
      ins.op == OP_FP_FCVTZS) {
    return CType::i(bits);
  }
  return CType::u(bits);
}

static inline const SsaCallSite* find_call_site(const SsaCallAbiTable* call_abi, uint32_t inst_idx) {
  if (!call_abi || !call_abi->sites || call_abi->count == 0u) return nullptr;
  uint32_t lo = 0u;
  uint32_t hi = call_abi->count;
  while (lo < hi) {
    const uint32_t mid = lo + (hi - lo) / 2u;
    const uint32_t cid = call_abi->sites[mid].call_inst_id;
    if (cid == inst_idx) return &call_abi->sites[mid];
    if (cid < inst_idx) lo = mid + 1u;
    else hi = mid;
  }
  return nullptr;
}

static inline CType ctype_from_call_abi_ret(const IrInst& ins, const SsaCallSite& site) {
  if (!site.has_proto) return CType::unknown();
  using Kind = hex::decomp::ir::CallReturnKind;
  switch (site.abi.ret.kind) {
    case Kind::VOID:
    case Kind::SRET_X8:
      return CType::void_t();
    case Kind::FP_SCALAR:
    case Kind::HFA_HVA:
      return CType::f(site.abi.ret.bits == 32u ? 32u : 64u);
    case Kind::GPR1: {
      const uint32_t b = site.abi.ret.bits;
      const uint8_t bits = (b == 8u || b == 16u || b == 32u || b == 64u)
                               ? static_cast<uint8_t>(b)
                               : 64u;
      return (ins.is_signed_hint != 0u) ? CType::i(bits) : CType::u(bits);
    }
    default:
      return CType::unknown();
  }
}

static inline CType resolve_inst_ctype(CAstBuilder& builder,
                                       const IrInst* insts,
                                       uint32_t inst_count,
                                       uint32_t idx,
                                       const IrTypeMap* types,
                                       const SsaCallAbiTable* call_abi,
                                       bool allow_void_ret = false) {
  if (idx == kNoVal || idx >= inst_count) {
    return CType::u(64u);
  }
  if (types != nullptr) {
    const IrType it = types->type_of(idx);
    if (!it.is_unknown()) {
      const CType ct = ctype_from_ir_type(builder, it);
      if (ct.is_known()) {
        return ct;
      }
    }
  }
  if (call_abi != nullptr &&
      (insts[idx].op == OP_CALL || insts[idx].op == OP_ICALL || insts[idx].op == OP_TAILCALL)) {
    const SsaCallSite* site = find_call_site(call_abi, idx);
    if (site && site->has_proto) {
      const CType rty = ctype_from_call_abi_ret(insts[idx], *site);
      if (rty.is_known() && (allow_void_ret || rty.kind != CTYPE_VOID)) {
        return rty;
      }
    }
  }
  return ctype_from_ir_inst(insts[idx]);
}

static inline CType ctype_for_mem_bytes(uint8_t bytes, bool is_signed, bool is_fp) {
  if (is_fp) {
    return CType::f(bytes <= 4u ? 32u : 64u);
  }
  uint8_t bits = 64u;
  if (bytes == 1u) bits = 8u;
  else if (bytes == 2u) bits = 16u;
  else if (bytes == 4u) bits = 32u;
  else bits = 64u;
  return is_signed ? CType::i(bits) : CType::u(bits);
}

static inline bool ir_op_has_side_effect(IrOp op) {
  switch (op) {
    case OP_MEM_LOAD:
    case OP_MEM_STORE:
    case OP_LOAD:
    case OP_ATOMIC_LOAD:
    case OP_ATOMIC_STORE:
    case OP_ATOMIC_RMW:
    case OP_ATOMIC_CAS:
    case OP_CALL:
    case OP_TAILCALL:
    case OP_ICALL:
    case OP_SYS_INTRINSIC:
    case OP_TRAP:
      return true;
    default:
      return false;
  }
}

static inline bool ir_op_produces_value(IrOp op) {
  switch (op) {
    case OP_NOP:
    case OP_MEM_STORE:
    case OP_ATOMIC_STORE:
    case OP_FLAG_SUB:
    case OP_FLAG_ADD:
    case OP_FLAG_TST:
    case OP_FP_CMP:
    case OP_SWITCH:
    case OP_TRAP:
      return false;
    default:
      return true;
  }
}

struct LoweringCtx {
  CAstBuilder* builder = nullptr;
  const IrInst* insts = nullptr;
  uint32_t inst_count = 0u;
  const PhiArg* phi_args = nullptr;
  uint32_t phi_arg_count = 0u;
  const FoldedCmp* select_cmps = nullptr;
  const PtrAccessInfo* ptr_accesses = nullptr;
  const MagicDivMatch* magic_divs = nullptr;
  const IrNameTable* name_table = nullptr;
  const hex::decompiler::UserDecompileContext* user_ctx = nullptr;
  const LoweredCallInfo* lowered_calls = nullptr;
  uint32_t lowered_call_count = 0u;
  const uint8_t* materialized = nullptr;
  const IrTypeMap* types = nullptr;
  const SsaCallAbiTable* call_abi = nullptr;
  uint32_t* partial_call_count = nullptr;
  uint32_t* guessed_call_count = nullptr;
  uint32_t* unhandled_op_count = nullptr;
  bool objc_c_syntax = false;
  bool promote_sp = false;
  const uint8_t* has_sp_off = nullptr;
  const int64_t* sp_off = nullptr;
  struct PromotedStackSlot {
    int64_t offset;
    uint8_t mem_bytes;
    CType type;
    char name[24];
    uint16_t name_len;
  };
  const PromotedStackSlot* stack_slots = nullptr;
  uint32_t stack_slot_count = 0u;
  uint8_t* referenced_unnamed = nullptr;

  const PromotedStackSlot* find_stack_slot(uint32_t raw_addr) const {
    if (!promote_sp || !has_sp_off || !sp_off || !stack_slots || stack_slot_count == 0u) return nullptr;
    const uint32_t id = follow_copies(insts, inst_count, raw_addr);
    if (id == kNoVal || id >= inst_count || has_sp_off[id] == 0u) return nullptr;
    const int64_t off = sp_off[id];
    for (uint32_t i = 0u; i < stack_slot_count; ++i) {
      if (stack_slots[i].offset == off) return &stack_slots[i];
    }
    return nullptr;
  }

  const LoweredCallInfo* find_lowered_call(uint32_t inst_idx) const {
    if (!lowered_calls) return nullptr;
    for (uint32_t i = 0u; i < lowered_call_count; ++i) {
      if (lowered_calls[i].inst_idx == inst_idx) return &lowered_calls[i];
    }
    return nullptr;
  }

  CExpr* make_var_for_inst(uint32_t idx, uint64_t addr, uint32_t blk) const {
    if (idx == kNoVal || idx >= inst_count) {
      return builder->make_const_int(0ULL, CType::u(64u), false, false, addr, blk);
    }
    const CType ty = resolve_inst_ctype(*builder, insts, inst_count, idx, types, call_abi, false);
    if (name_table) {
      const IrVarNameEntry* ve = name_table->find_var_by_inst(idx);
      if (ve && ve->final_name_len > 0u) {
        return builder->make_var(hex::StringView(ve->final_name, ve->final_name_len), ty, addr, blk);
      }
    }
    if (referenced_unnamed && idx < inst_count) {
      referenced_unnamed[idx] = 1u;
    }
    char buf[32];
    const uint32_t n = format_prefixed_hex("t_", idx, buf, sizeof(buf));
    return builder->make_var(hex::StringView(buf, n), ty, addr, blk);
  }

  CExpr* build_folded_cmp_expr(const FoldedCmp& fc, uint64_t addr, uint32_t blk, uint32_t depth) const {
    if (fc.op == CMP_NONE) return nullptr;
    if (fc.is_const != 0u || fc.op == CMP_ALWAYS_TRUE || fc.op == CMP_ALWAYS_FALSE) {
      const bool truth = (fc.op == CMP_ALWAYS_TRUE) || (fc.is_const != 0u && fc.const_val != 0u);
      return builder->make_const_int(truth ? 1ULL : 0ULL, CType::bool_t(), false, false, addr, blk);
    }

    CExpr* lhs = build_val_expr(fc.lhs, depth + 1u);
    CExpr* rhs = (fc.rhs != kNoVal)
                     ? build_val_expr(fc.rhs, depth + 1u)
                     : builder->make_const_int(0ULL, CType::i(fc.width ? fc.width : 64u),
                                               fc.is_signed != 0u, false, addr, blk);
    CExpr* zero = builder->make_const_int(0ULL,
                                          fc.is_signed ? CType::i(fc.width ? fc.width : 64u)
                                                       : CType::u(fc.width ? fc.width : 64u),
                                          fc.is_signed != 0u, false, addr, blk);
    const CType arith_ty = fc.is_signed ? CType::i(fc.width ? fc.width : 64u)
                                        : CType::u(fc.width ? fc.width : 64u);

    const uint8_t cmp_w = (fc.width == 8u || fc.width == 16u || fc.width == 32u || fc.width == 64u)
                              ? fc.width
                              : 64u;
    auto coerce_cmp = [&](CExpr* e, bool want_signed) -> CExpr* {
      if (!e) return e;
      if (e->kind == CEXPR_CONST_INT) return e;
      if (want_signed) {
        if (e->type.kind == CTYPE_INT && e->type.ptr_depth == 0u && e->type.width_bits == cmp_w) return e;
        return builder->make_cast(CType::i(cmp_w), e, addr, blk);
      } else {
        if (e->type.kind == CTYPE_UINT && e->type.ptr_depth == 0u && e->type.width_bits == cmp_w) return e;
        if (e->type.kind == CTYPE_INT && e->type.ptr_depth == 0u) {
          return builder->make_cast(CType::u(cmp_w), e, addr, blk);
        }
        return e;
      }
    };
    switch (fc.op) {
      case CMP_EQ: return builder->make_compare(CCMP_EQ, lhs, rhs, addr, blk);
      case CMP_NE: return builder->make_compare(CCMP_NE, lhs, rhs, addr, blk);
      case CMP_ULT: return builder->make_compare(CCMP_LT, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_SLT: return builder->make_compare(CCMP_LT, coerce_cmp(lhs, true), coerce_cmp(rhs, true), addr, blk);
      case CMP_ULE: return builder->make_compare(CCMP_LE, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_SLE: return builder->make_compare(CCMP_LE, coerce_cmp(lhs, true), coerce_cmp(rhs, true), addr, blk);
      case CMP_UGT: return builder->make_compare(CCMP_GT, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_SGT: return builder->make_compare(CCMP_GT, coerce_cmp(lhs, true), coerce_cmp(rhs, true), addr, blk);
      case CMP_UGE: return builder->make_compare(CCMP_GE, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_SGE: return builder->make_compare(CCMP_GE, coerce_cmp(lhs, true), coerce_cmp(rhs, true), addr, blk);

      case CMP_TST_EQ_ZERO:
        return builder->make_compare(CCMP_EQ, builder->make_binary(CBIN_BIT_AND, lhs, rhs, arith_ty, addr, blk), zero, addr, blk);
      case CMP_TST_NE_ZERO:
        return builder->make_compare(CCMP_NE, builder->make_binary(CBIN_BIT_AND, lhs, rhs, arith_ty, addr, blk), zero, addr, blk);
      case CMP_TST_LT_ZERO:
        return builder->make_compare(CCMP_LT, builder->make_binary(CBIN_BIT_AND, lhs, rhs, arith_ty, addr, blk), zero, addr, blk);
      case CMP_TST_GE_ZERO:
        return builder->make_compare(CCMP_GE, builder->make_binary(CBIN_BIT_AND, lhs, rhs, arith_ty, addr, blk), zero, addr, blk);
      case CMP_TST_GT_ZERO:
        return builder->make_compare(CCMP_GT, builder->make_binary(CBIN_BIT_AND, lhs, rhs, arith_ty, addr, blk), zero, addr, blk);
      case CMP_TST_LE_ZERO:
        return builder->make_compare(CCMP_LE, builder->make_binary(CBIN_BIT_AND, lhs, rhs, arith_ty, addr, blk), zero, addr, blk);

      case CMP_ADD_EQ_ZERO:
        return builder->make_compare(CCMP_EQ, builder->make_binary(CBIN_ADD, lhs, rhs, arith_ty, addr, blk), zero, addr, blk);
      case CMP_ADD_NE_ZERO:
        return builder->make_compare(CCMP_NE, builder->make_binary(CBIN_ADD, lhs, rhs, arith_ty, addr, blk), zero, addr, blk);
      case CMP_ADD_CARRY:
        return builder->make_compare(CCMP_LT, builder->make_binary(CBIN_ADD, lhs, rhs, arith_ty, addr, blk), lhs, addr, blk);
      case CMP_ADD_NOCARRY:
        return builder->make_compare(CCMP_GE, builder->make_binary(CBIN_ADD, lhs, rhs, arith_ty, addr, blk), lhs, addr, blk);
      case CMP_ADD_LT_ZERO:
        return builder->make_compare(CCMP_LT, builder->make_binary(CBIN_ADD, lhs, rhs, arith_ty, addr, blk), zero, addr, blk);
      case CMP_ADD_GE_ZERO:
        return builder->make_compare(CCMP_GE, builder->make_binary(CBIN_ADD, lhs, rhs, arith_ty, addr, blk), zero, addr, blk);

      case CMP_SUB_LT_ZERO:
        return builder->make_compare(CCMP_LT, builder->make_binary(CBIN_SUB, lhs, rhs, arith_ty, addr, blk), zero, addr, blk);
      case CMP_SUB_GE_ZERO:
        return builder->make_compare(CCMP_GE, builder->make_binary(CBIN_SUB, lhs, rhs, arith_ty, addr, blk), zero, addr, blk);

      default:
        return nullptr;
    }
  }

  CExpr* build_mem_lvalue(uint32_t inst_idx, uint32_t addr_val, uint8_t mem_bytes,
                          bool is_signed, bool is_fp, uint64_t pc, uint32_t blk,
                          uint32_t depth) const {
    const CType elem_ty = ctype_for_mem_bytes(mem_bytes, is_signed, is_fp);
    if (const PromotedStackSlot* slot = find_stack_slot(addr_val)) {
      return builder->make_var(hex::StringView(slot->name, slot->name_len), slot->type, pc, blk);
    }
    if (ptr_accesses && inst_idx < inst_count) {
      const PtrAccessInfo& pa = ptr_accesses[inst_idx];
      if (pa.kind == PTR_EXPR_ARRAY_INDEX && pa.base_val != kNoVal && pa.index_val != kNoVal) {
        CExpr* base = build_val_expr(pa.base_val, depth + 1u);
        CExpr* idx = build_val_expr(pa.index_val, depth + 1u);
        return builder->make_index(base, idx, elem_ty, pc, blk);
      }
      if (pa.kind == PTR_EXPR_STRUCT_FIELD && pa.base_val != kNoVal && pa.field_offset >= 0LL) {
        const uint32_t off32 = static_cast<uint32_t>(pa.field_offset);
        const char* fname = resolve_ir_struct_field_name(user_ctx, name_table, pa.base_val, off32);
        const IrVarNameEntry* base_ve = name_table ? name_table->find_var_by_inst(pa.base_val) : nullptr;
        const bool is_swift_self = (base_ve && base_ve->kind == IR_VAR_SWIFT_SPECIAL);
        if (fname && fname[0] != '\0') {
          CExpr* base = build_val_expr(pa.base_val, depth + 1u);
          return builder->make_field(base, hex::StringView(fname, cstr_len_bounded(fname, kIrNameCap)),
                                     true, elem_ty, pc, blk);
        }
        if (is_swift_self) {
          CExpr* base = build_val_expr(pa.base_val, depth + 1u);
          char fbuf[32];
          const uint32_t fn = format_prefixed_hex("field_0x", static_cast<uint64_t>(pa.field_offset), fbuf, sizeof(fbuf));
          return builder->make_field(base, hex::StringView(fbuf, fn), true, elem_ty, pc, blk);
        }
      }
      if (pa.kind == PTR_EXPR_ARRAY_STRUCT_FIELD && pa.base_val != kNoVal && pa.index_val != kNoVal) {
        const char* fname = (pa.field_offset >= 0LL)
                                ? resolve_ir_struct_field_name(user_ctx, name_table, pa.base_val,
                                                               static_cast<uint32_t>(pa.field_offset))
                                : nullptr;
        if (fname && fname[0] != '\0') {
          CExpr* base = build_val_expr(pa.base_val, depth + 1u);
          CExpr* idx = build_val_expr(pa.index_val, depth + 1u);
          CExpr* elem = builder->make_index(base, idx, CType::unknown(), pc, blk);
          return builder->make_field(elem, hex::StringView(fname, cstr_len_bounded(fname, kIrNameCap)),
                                     false, elem_ty, pc, blk);
        }
      }
    }
    CExpr* ptr = build_val_expr(addr_val, depth + 1u);
    if (ptr && ptr->type.ptr_depth == 0u && ptr->type.kind != CTYPE_PTR) {
      ptr = builder->make_cast(CType::ptr_to(elem_ty), ptr, pc, blk);
    }
    return builder->make_deref(ptr, elem_ty, pc, blk);
  }

  CExpr* build_call_expr(uint32_t idx, uint32_t depth) const {
    const IrInst& ins = insts[idx];
    const CType ret_ty = resolve_inst_ctype(*builder, insts, inst_count, idx, types, call_abi, true);
    const LoweredCallInfo* lc = find_lowered_call(idx);
    if (lc && lc->selector_resolved != 0u &&
        (lc->kind == CALL_KIND_OBJC_MSG_SEND ||
         lc->kind == CALL_KIND_OBJC_MSG_SEND_SUPER ||
         lc->kind == CALL_KIND_OBJC_MSG_SEND_STUB)) {
      if (!objc_c_syntax) {
        char fmt_buf[256];
        const uint32_t len = format_lowered_objc_call(*lc, name_table, false, fmt_buf, sizeof(fmt_buf));
        if (len > 0u) {
          return builder->make_var(hex::StringView(fmt_buf, len), ret_ty, ins.pc, ins.block);
        }
      } else {
        const char* callee = (lc->kind == CALL_KIND_OBJC_MSG_SEND_SUPER)
                                 ? (lc->is_super2 ? "objc_msgSendSuper2" : "objc_msgSendSuper")
                                 : "objc_msgSend";
        CExpr* arg_buf[2u + kMaxObjcMsgArgs];
        uint32_t argc = 0u;
        arg_buf[argc++] = (lc->receiver_val != kNoVal)
                              ? build_val_expr(lc->receiver_val, depth + 1u)
                              : builder->make_var(hex::StringView("self", 4u), CType::ptr_to(CType::void_t()), ins.pc, ins.block);
        arg_buf[argc++] = builder->make_const_str(hex::StringView(lc->selector, lc->selector_len), ins.pc, ins.block);
        for (uint32_t a = 0u; a < lc->msg_arg_count && a < kMaxObjcMsgArgs; ++a) {
          arg_buf[argc++] = build_val_expr(lc->msg_args[a], depth + 1u);
        }
        return builder->make_call(hex::StringView(callee, cstr_len_bounded(callee, 32u)),
                                  arg_buf, argc, ret_ty, ins.pc, ins.block);
      }
    }

    // Collect arguments for normal / indirect calls.
    CExpr* arg_buf[hex::abi::kMaxClassifierArgs];
    uint32_t argc = 0u;
    const SsaCallSite* site = find_call_site(call_abi, idx);
    if (site && site->has_proto) {
      bool saw_partial = false;
      const uint32_t max_args = (site->arg_count < hex::abi::kMaxClassifierArgs)
                                    ? site->arg_count
                                    : hex::abi::kMaxClassifierArgs;
      for (uint32_t a = 0u; a < max_args; ++a) {
        const uint32_t val_id = site->arg_value_ids[a];
        if (val_id == kNoVal || val_id >= inst_count) {
          arg_buf[argc++] = builder->make_var(hex::StringView("?", 1u), CType::unknown(), ins.pc, ins.block);
          saw_partial = true;
        } else {
          arg_buf[argc++] = build_val_expr(val_id, depth + 1u);
        }
      }
      if (saw_partial && partial_call_count) {
        ++(*partial_call_count);
      }
    } else {
      if (site && !site->has_proto && guessed_call_count) {
        ++(*guessed_call_count);
      }
      const uint32_t inline_srcs[3] = {ins.src0, ins.src1, ins.src2};
      const uint32_t start_src = (ins.op == OP_ICALL) ? 1u : 0u;
      for (uint32_t s = start_src; s < 3u && argc < hex::abi::kMaxClassifierArgs; ++s) {
        if (inline_srcs[s] != kNoVal && inline_srcs[s] < inst_count) {
          arg_buf[argc++] = build_val_expr(inline_srcs[s], depth + 1u);
        }
      }
      if (phi_args && ins.phi_cnt > 0u) {
        for (uint32_t k = 0u; k < ins.phi_cnt && argc < hex::abi::kMaxClassifierArgs; ++k) {
          const uint32_t p = ins.phi_off + k;
          if (p >= phi_arg_count) break;
          if (phi_args[p].val != kNoVal && phi_args[p].val < inst_count) {
            arg_buf[argc++] = build_val_expr(phi_args[p].val, depth + 1u);
          }
        }
      }
    }

    if (ins.op == OP_ICALL && ins.src0 != kNoVal && ins.src0 < inst_count) {
      CExpr* callee = build_val_expr(ins.src0, depth + 1u);
      return builder->make_indirect_call(callee, arg_buf, argc, ret_ty, ins.pc, ins.block);
    }

    if (name_table) {
      const IrCallSymbolEntry* cs = name_table->find_call_by_inst(idx);
      if (cs && cs->name_len > 0u) {
        return builder->make_call(hex::StringView(cs->name, cs->name_len), arg_buf, argc, ret_ty, ins.pc, ins.block);
      }
    }
    char fbuf[40];
    const uint32_t fn = format_prefixed_hex("sub_", ins.imm, fbuf, sizeof(fbuf));
    return builder->make_call(hex::StringView(fbuf, fn), arg_buf, argc, ret_ty, ins.pc, ins.block);
  }

  CExpr* build_inst_rhs(uint32_t idx, uint32_t depth) const {
    if (idx == kNoVal || idx >= inst_count) {
      return builder->make_const_int(0ULL, CType::u(64u), false, false, 0ULL, kNoVal);
    }
    if (depth >= kMaxExprBuildDepth) {
      return make_var_for_inst(idx, insts[idx].pc, insts[idx].block);
    }

    const IrInst& ins = insts[idx];
    const CType ty = resolve_inst_ctype(*builder, insts, inst_count, idx, types, call_abi, false);
    const uint64_t pc = ins.pc;
    const uint32_t blk = ins.block;

    // Recovered magic modulo (`x % C`) overrides the raw subtraction pattern.
    if (magic_divs && magic_divs[idx].matched != 0u && magic_divs[idx].is_modulo != 0u &&
        magic_divs[idx].dividend != kNoVal && magic_divs[idx].divisor >= 2ULL) {
      CExpr* lhs = build_val_expr(magic_divs[idx].dividend, depth + 1u);
      const bool is_s = magic_divs[idx].is_signed != 0u;
      const uint8_t w = magic_divs[idx].width ? magic_divs[idx].width : 64u;
      const CType div_ty = is_s ? CType::i(w) : CType::u(w);
      CExpr* rhs = builder->make_const_int(magic_divs[idx].divisor, div_ty, is_s, false, pc, blk);
      return builder->make_binary(CBIN_MOD, lhs, rhs, div_ty, pc, blk);
    }

    switch (ins.op) {
      case OP_PARAM:
      case OP_CALLEE_SAVED:
      case OP_PHI:
        return make_var_for_inst(idx, pc, blk);

      case OP_COPY:
        return build_val_expr(ins.src0, depth + 1u);

      case OP_CONST: {
        const bool is_s = (ins.is_signed_hint != 0u);
        const bool prefer_hex = (ins.imm >= 0x1000ULL);
        return builder->make_const_int(ins.imm, ty, is_s, prefer_hex, pc, blk);
      }

      case OP_ADDR_GLOBAL: {
        if (name_table) {
          for (uint32_t c = 0u; c < name_table->call_count; ++c) {
            if (name_table->calls[c].target_addr == ins.imm && name_table->calls[c].name_len > 0u) {
              return builder->make_var(hex::StringView(name_table->calls[c].name, name_table->calls[c].name_len),
                                       CType::ptr_to(CType::void_t()), pc, blk);
            }
          }
        }
        char gbuf[40];
        const uint32_t gn = format_prefixed_hex("g_", ins.imm, gbuf, sizeof(gbuf));
        return builder->make_var(hex::StringView(gbuf, gn), CType::ptr_to(CType::void_t()), pc, blk);
      }

      case OP_ADD:
        return builder->make_binary(CBIN_ADD, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      case OP_SUB:
        return builder->make_binary(CBIN_SUB, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      case OP_MUL:
        return builder->make_binary(CBIN_MUL, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      case OP_UDIV:
        return builder->make_binary(CBIN_DIV, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      case OP_SDIV: {
        const uint8_t bits =
            (ins.width == 8u || ins.width == 16u || ins.width == 32u || ins.width == 64u)
                ? ins.width
                : 64u;
        const CType sty = CType::i(bits);
        CExpr* lhs = builder->make_cast(sty, build_val_expr(ins.src0, depth + 1u), pc, blk);
        CExpr* rhs = builder->make_cast(sty, build_val_expr(ins.src1, depth + 1u), pc, blk);
        return builder->make_binary(CBIN_DIV, lhs, rhs, sty, pc, blk);
      }
      case OP_AND:
        return builder->make_binary(CBIN_BIT_AND, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      case OP_OR:
        return builder->make_binary(CBIN_BIT_OR, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      case OP_XOR:
        return builder->make_binary(CBIN_BIT_XOR, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      case OP_SHL:
        return builder->make_binary(CBIN_SHL, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      case OP_LSR:
        return builder->make_binary(CBIN_SHR, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      case OP_ASR: {
        const uint8_t bits =
            (ins.width == 8u || ins.width == 16u || ins.width == 32u || ins.width == 64u)
                ? ins.width
                : 64u;
        const CType sty = CType::i(bits);
        CExpr* lhs = builder->make_cast(sty, build_val_expr(ins.src0, depth + 1u), pc, blk);
        CExpr* rhs = build_val_expr(ins.src1, depth + 1u);
        return builder->make_binary(CBIN_SHR, lhs, rhs, sty, pc, blk);
      }

      case OP_NEG:
      case OP_FP_NEG:
        return builder->make_unary(CUN_NEG, build_val_expr(ins.src0, depth + 1u), ty, pc, blk);

      case OP_NOT:
        return builder->make_unary(CUN_BIT_NOT, build_val_expr(ins.src0, depth + 1u), ty, pc, blk);

      case OP_SEXT: {
        CExpr* src = build_val_expr(ins.src0, depth + 1u);
        const uint8_t dst_bits =
            (ins.width == 8u || ins.width == 16u || ins.width == 32u || ins.width == 64u)
                ? ins.width
                : 64u;
        const uint8_t src_bits =
            (ins.imm == 8ULL || ins.imm == 16ULL || ins.imm == 32ULL)
                ? static_cast<uint8_t>(ins.imm)
                : 0u;
        if (src_bits > 0u && src_bits < dst_bits) {
          src = builder->make_cast(CType::i(src_bits), src, pc, blk);
        }
        return builder->make_cast(CType::i(dst_bits), src, pc, blk);
      }
      case OP_ZEXT: {
        CExpr* src = build_val_expr(ins.src0, depth + 1u);
        const uint8_t src_bits =
            (ins.imm == 8ULL || ins.imm == 16ULL || ins.imm == 32ULL)
                ? static_cast<uint8_t>(ins.imm)
                : 0u;
        if (src_bits > 0u) {
          return builder->make_cast(CType::u(src_bits), src, pc, blk);
        }
        return builder->make_cast(ty, src, pc, blk);
      }
      case OP_FP_CVT:
      case OP_FP_SCVTF:
      case OP_FP_UCVTF:
      case OP_FP_FCVTZS:
      case OP_FP_FCVTZU:
        return builder->make_cast(ty, build_val_expr(ins.src0, depth + 1u), pc, blk);

      case OP_FP_ADD:
        return builder->make_binary(CBIN_ADD, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      case OP_FP_SUB:
        return builder->make_binary(CBIN_SUB, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      case OP_FP_MUL:
        return builder->make_binary(CBIN_MUL, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      case OP_FP_DIV:
        return builder->make_binary(CBIN_DIV, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      case OP_FP_MOV: {
        if (ins.src0 == kNoVal) {
          return builder->make_const_float_bits(ins.imm, ins.width == 32u, pc, blk);
        }
        return build_val_expr(ins.src0, depth + 1u);
      }

      case OP_FP_ABS: {
        CExpr* arg = build_val_expr(ins.src0, depth + 1u);
        CExpr** args = builder->alloc_zero<CExpr*>(1u);
        if (args) args[0] = arg;
        return builder->make_call(hex::StringView("__hex_fabs", 10u), args, args ? 1u : 0u, ty, pc, blk);
      }
      case OP_FP_SQRT: {
        CExpr* arg = build_val_expr(ins.src0, depth + 1u);
        CExpr** args = builder->alloc_zero<CExpr*>(1u);
        if (args) args[0] = arg;
        return builder->make_call(hex::StringView("__hex_fsqrt", 11u), args, args ? 1u : 0u, ty, pc, blk);
      }
      case OP_FP_MADD: {
        CExpr* mul = builder->make_binary(CBIN_MUL, build_val_expr(ins.src0, depth + 1u),
                                          build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
        return builder->make_binary(CBIN_ADD, mul, build_val_expr(ins.src2, depth + 1u), ty, pc, blk);
      }
      case OP_FP_MSUB: {
        CExpr* mul = builder->make_binary(CBIN_MUL, build_val_expr(ins.src0, depth + 1u),
                                          build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
        return builder->make_binary(CBIN_SUB, build_val_expr(ins.src2, depth + 1u), mul, ty, pc, blk);
      }

      case OP_ROR: {
        CExpr** args = builder->alloc_zero<CExpr*>(2u);
        if (args) {
          args[0] = build_val_expr(ins.src0, depth + 1u);
          args[1] = build_val_expr(ins.src1, depth + 1u);
        }
        return builder->make_call(hex::StringView("__hex_ror", 9u), args, args ? 2u : 0u, ty, pc, blk);
      }
      case OP_CLZ: {
        CExpr** args = builder->alloc_zero<CExpr*>(1u);
        if (args) args[0] = build_val_expr(ins.src0, depth + 1u);
        const char* fn = (ins.width <= 32u) ? "__builtin_clz" : "__builtin_clzll";
        const size_t fn_len = (ins.width <= 32u) ? 13u : 15u;
        return builder->make_call(hex::StringView(fn, fn_len), args, args ? 1u : 0u, ty, pc, blk);
      }
      case OP_RBIT: {
        CExpr** args = builder->alloc_zero<CExpr*>(1u);
        if (args) args[0] = build_val_expr(ins.src0, depth + 1u);
        return builder->make_call(hex::StringView("__hex_rbit", 10u), args, args ? 1u : 0u, ty, pc, blk);
      }
      case OP_REV: {
        CExpr** args = builder->alloc_zero<CExpr*>(1u);
        if (args) args[0] = build_val_expr(ins.src0, depth + 1u);
        const char* fn = (ins.width <= 16u) ? "__builtin_bswap16"
                         : ((ins.width <= 32u) ? "__builtin_bswap32" : "__builtin_bswap64");
        return builder->make_call(hex::StringView(fn, 17u), args, args ? 1u : 0u, ty, pc, blk);
      }
      case OP_EXTR: {
        CExpr** args = builder->alloc_zero<CExpr*>(3u);
        if (args) {
          args[0] = build_val_expr(ins.src0, depth + 1u);
          args[1] = build_val_expr(ins.src1, depth + 1u);
          args[2] = builder->make_const_int(ins.imm, CType::u(32u), false, false, pc, blk);
        }
        return builder->make_call(hex::StringView("__hex_extr", 10u), args, args ? 3u : 0u, ty, pc, blk);
      }
      case OP_BFM: {
        CExpr** args = builder->alloc_zero<CExpr*>(3u);
        if (args) {
          args[0] = build_val_expr(ins.src0, depth + 1u);
          args[1] = build_val_expr(ins.src1, depth + 1u);
          args[2] = builder->make_const_int(ins.imm, CType::u(64u), false, true, pc, blk);
        }
        return builder->make_call(hex::StringView("__hex_bfm", 9u), args, args ? 3u : 0u, ty, pc, blk);
      }
      case OP_ATOMIC_RMW: {
        CExpr** args = builder->alloc_zero<CExpr*>(2u);
        if (args) {
          args[0] = build_val_expr(ins.src0, depth + 1u);
          args[1] = build_val_expr(ins.src1, depth + 1u);
        }
        return builder->make_call(hex::StringView("__atomic_rmw", 12u), args, args ? 2u : 0u, ty, pc, blk);
      }
      case OP_ATOMIC_CAS: {
        CExpr** args = builder->alloc_zero<CExpr*>(3u);
        if (args) {
          args[0] = build_val_expr(ins.src0, depth + 1u);
          args[1] = build_val_expr(ins.src1, depth + 1u);
          args[2] = build_val_expr(ins.src2, depth + 1u);
        }
        return builder->make_call(hex::StringView("__atomic_cas", 12u), args, args ? 3u : 0u, ty, pc, blk);
      }
      case OP_NEON_INTRINSIC: {
        const uint32_t argc = (ins.src1 != kNoVal) ? 2u : ((ins.src0 != kNoVal) ? 1u : 0u);
        CExpr** args = argc ? builder->alloc_zero<CExpr*>(argc) : nullptr;
        if (args && argc >= 1u) args[0] = build_val_expr(ins.src0, depth + 1u);
        if (args && argc >= 2u) args[1] = build_val_expr(ins.src1, depth + 1u);
        return builder->make_call(hex::StringView("__hex_neon_op", 13u), args, args ? argc : 0u, ty, pc, blk);
      }
      case OP_SYS_INTRINSIC: {
        CExpr** args = builder->alloc_zero<CExpr*>(1u);
        if (args) args[0] = builder->make_const_int(ins.imm, CType::u(64u), false, true, pc, blk);
        return builder->make_call(hex::StringView("__hex_sys_op", 12u), args, args ? 1u : 0u, ty, pc, blk);
      }
      case OP_PAC_INTRINSIC: {
        const uint32_t argc = (ins.src1 != kNoVal) ? 2u : ((ins.src0 != kNoVal) ? 1u : 0u);
        CExpr** args = argc ? builder->alloc_zero<CExpr*>(argc) : nullptr;
        if (args && argc >= 1u) args[0] = build_val_expr(ins.src0, depth + 1u);
        if (args && argc >= 2u) args[1] = build_val_expr(ins.src1, depth + 1u);
        return builder->make_call(hex::StringView("__hex_pac_op", 12u), args, args ? argc : 0u, ty, pc, blk);
      }
      case OP_CALL_CLOBBER: {
        CExpr** args = builder->alloc_zero<CExpr*>(1u);
        if (args) args[0] = builder->make_const_int(ins.imm, CType::u(32u), false, false, pc, blk);
        return builder->make_call(hex::StringView("__hex_clobber", 13u), args, args ? 1u : 0u, ty, pc, blk);
      }

      case OP_SELECT:
      case OP_FP_SELECT: {
        // SSA contract (ir_ssa.cpp:1756): src0 = cond/flags, src1 = true val, src2 = false val.
        CExpr* cond = nullptr;
        if (select_cmps && select_cmps[idx].op != CMP_NONE) {
          cond = build_folded_cmp_expr(select_cmps[idx], pc, blk, depth + 1u);
        }
        if (!cond) {
          cond = build_val_expr(ins.src0, depth + 1u);
        }
        CExpr* t_expr = build_val_expr(ins.src1, depth + 1u);
        CExpr* f_expr = build_val_expr(ins.src2, depth + 1u);
        return builder->make_ternary(cond, t_expr, f_expr, ty, pc, blk);
      }

      case OP_MEM_LOAD:
      case OP_LOAD:
      case OP_ATOMIC_LOAD: {
        const uint8_t bytes = ins.mem_bytes ? ins.mem_bytes : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
        const bool is_s = ((ins.mem_flags & IR_MEM_SIGNED) != 0u) || (ins.is_signed_hint != 0u);
        const bool is_fp = ((ins.mem_flags & IR_MEM_FP_SIMD) != 0u) || (ins.reg_class == REG_CLASS_VEC);
        return build_mem_lvalue(idx, ins.src0, bytes, is_s, is_fp, pc, blk, depth + 1u);
      }

      case OP_CALL:
      case OP_ICALL:
      case OP_TAILCALL:
        return build_call_expr(idx, depth + 1u);

      default:
        if (unhandled_op_count) ++(*unhandled_op_count);
        return make_var_for_inst(idx, pc, blk);
    }
  }

  CExpr* build_val_expr(uint32_t raw_id, uint32_t depth = 0u) const {
    const uint32_t id = follow_copies(insts, inst_count, raw_id);
    if (id == kNoVal || id >= inst_count) {
      return builder->make_const_int(0ULL, CType::u(64u), false, false, 0ULL, kNoVal);
    }
    if (materialized && materialized[id] != 0u) {
      return make_var_for_inst(id, insts[id].pc, insts[id].block);
    }
    return build_inst_rhs(id, depth);
  }
};

static inline CExpr* build_term_cond(const LoweringCtx& lctx,
                                     const BlockTerm& term,
                                     const FoldedCmp* folded_cmp,
                                     uint32_t blk_id) {
  const uint64_t pc = term.pc;
  if (term.op == TERM_COND_FLAG) {
    if (folded_cmp && folded_cmp->op != CMP_NONE) {
      CExpr* e = lctx.build_folded_cmp_expr(*folded_cmp, pc, blk_id, 0u);
      if (e) return e;
    }
    return lctx.build_val_expr(term.val, 0u);
  }
  if (term.op == TERM_COND_ZERO) {
    CExpr* v = lctx.build_val_expr(term.val, 0u);
    const uint8_t w = term.width ? term.width : 64u;
    CExpr* z = lctx.builder->make_const_int(0ULL, CType::u(w), false, false, pc, blk_id);
    return lctx.builder->make_compare(term.cond != 0u ? CCMP_NE : CCMP_EQ, v, z, pc, blk_id);
  }
  if (term.op == TERM_COND_BIT) {
    CExpr* v = lctx.build_val_expr(term.val, 0u);
    const uint8_t w = term.width ? term.width : 64u;
    const CType uty = CType::u(w);
    CExpr* shifted = v;
    if (term.bit_pos != 0u) {
      CExpr* sh = lctx.builder->make_const_int(term.bit_pos, CType::u(32u), false, false, pc, blk_id);
      shifted = lctx.builder->make_binary(CBIN_SHR, v, sh, uty, pc, blk_id);
    }
    CExpr* one = lctx.builder->make_const_int(1ULL, uty, false, false, pc, blk_id);
    CExpr* masked = lctx.builder->make_binary(CBIN_BIT_AND, shifted, one, uty, pc, blk_id);
    CExpr* zero = lctx.builder->make_const_int(0ULL, uty, false, false, pc, blk_id);
    return lctx.builder->make_compare(term.cond != 0u ? CCMP_NE : CCMP_EQ, masked, zero, pc, blk_id);
  }
  if (term.op == TERM_SWITCH) {
    return lctx.build_val_expr(term.val, 0u);
  }
  return nullptr;
}

}  // namespace

IrCBackendResult run_ir_c_backend(hex::Arena& arena,
                                  const IrCBackendInput& input,
                                  const IrCBackendConfig& config) {
  IrCBackendResult res{};
  const size_t arena_start = arena.used();

  if (!input.insts || !input.io_inst_count || !input.block_terms ||
      input.block_count == 0u || input.inst_cap == 0u) {
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }

  uint32_t inst_count = *input.io_inst_count;
  if (inst_count > input.inst_cap) {
    inst_count = input.inst_cap;
  }

  // ---------------------------------------------------------------------------
  // Stage 1: Freestanding IR Expression Simplification (single Arena buffers)
  // ---------------------------------------------------------------------------
  FoldedCmp* block_cmps = hex::arena_alloc_zeroed<FoldedCmp>(arena, input.block_count);
  FoldedCmp* select_cmps = hex::arena_alloc_zeroed<FoldedCmp>(arena, input.inst_cap);
  PtrAccessInfo* ptr_accesses = hex::arena_alloc_zeroed<PtrAccessInfo>(arena, input.inst_cap);
  MagicDivMatch* magic_divs = hex::arena_alloc_zeroed<MagicDivMatch>(arena, input.inst_cap);
  if (!block_cmps || !select_cmps || !ptr_accesses || !magic_divs) {
    res.arena_oom = true;
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }

  ExprSimplifyOutputs simp_out{};
  simp_out.block_cmps = block_cmps;
  simp_out.block_cmp_cap = input.block_count;
  simp_out.select_cmps = select_cmps;
  simp_out.select_cmp_cap = input.inst_cap;
  simp_out.ptr_accesses = ptr_accesses;
  simp_out.ptr_access_cap = input.inst_cap;
  simp_out.magic_divs = magic_divs;
  simp_out.magic_div_cap = input.inst_cap;

  simplify_ir_expressions(input.insts, &inst_count, input.inst_cap,
                          input.block_terms, input.block_count,
                          &config.simplify, &simp_out, &res.simplify_stats);
  *input.io_inst_count = inst_count;

  // ---------------------------------------------------------------------------
  // Stage 2: IDA Naming + ObjC/Swift Lowering (single Arena tables)
  // ---------------------------------------------------------------------------
  const uint32_t var_cap = inst_count + 16u;
  const uint32_t call_cap = inst_count + 16u;
  IrVarNameEntry* var_entries = hex::arena_alloc_zeroed<IrVarNameEntry>(arena, var_cap);
  IrCallSymbolEntry* call_entries = hex::arena_alloc_zeroed<IrCallSymbolEntry>(arena, call_cap);
  LoweredCallInfo* lowered_calls = hex::arena_alloc_zeroed<LoweredCallInfo>(arena, call_cap);
  if (!var_entries || !call_entries || !lowered_calls) {
    res.arena_oom = true;
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }

  IrNamingConfig naming_cfg = config.naming;
  ObjcSwiftConfig objc_cfg = config.objc_swift;
  if (!objc_cfg.func_name && naming_cfg.default_func_name) {
    objc_cfg.func_name = naming_cfg.default_func_name;
    objc_cfg.func_name_len = naming_cfg.default_func_name_len;
  }
  if (!naming_cfg.is_swift_abi && objc_cfg.func_name &&
      is_swift_mangled_name(objc_cfg.func_name, objc_cfg.func_name_len)) {
    naming_cfg.is_swift_abi = true;
  }

  IrNameTable name_table{};
  name_table.vars = var_entries;
  name_table.var_cap = var_cap;
  name_table.calls = call_entries;
  name_table.call_cap = call_cap;

  assign_ir_names(input.insts, inst_count, input.user_ctx, input.til_syms, &naming_cfg, &name_table);

  uint32_t lowered_count = 0u;
  lower_objc_swift_ir(input.insts, inst_count,
                      input.phi_args, input.phi_arg_count,
                      &name_table, input.user_ctx, input.til_syms, input.sel_table,
                      &objc_cfg, lowered_calls, call_cap, &lowered_count, &res.swift_abi);

  // If Swift ABI was newly discovered (promoting x20/x21/x22 OP_CALLEE_SAVED -> OP_PARAM),
  // re-run naming once so swift_self / swift_error / swift_async receive canonical names.
  if (res.swift_abi.is_swift_abi) {
    naming_cfg.is_swift_abi = true;
    assign_ir_names(input.insts, inst_count, input.user_ctx, input.til_syms, &naming_cfg, &name_table);
  }

  res.var_count = name_table.var_count;
  res.call_count = name_table.call_count;
  res.lowered_objc_swift_count = lowered_count;

  // ---------------------------------------------------------------------------
  // Stage 3: Recompute exact use counts & decide materialized SSA variables
  // ---------------------------------------------------------------------------
  uint32_t* use_counts = hex::arena_alloc_zeroed<uint32_t>(arena, inst_count > 0u ? inst_count : 1u);
  uint8_t* materialized = hex::arena_alloc_zeroed<uint8_t>(arena, inst_count > 0u ? inst_count : 1u);
  if (!use_counts || !materialized) {
    res.arena_oom = true;
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }

  auto bump_use = [&](uint32_t raw_id) {
    const uint32_t id = follow_copies(input.insts, inst_count, raw_id);
    if (id != kNoVal && id < inst_count) {
      ++use_counts[id];
    }
  };

  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.op == OP_NOP) continue;
    const SsaCallSite* call_site =
        (input.call_abi != nullptr &&
         (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL))
            ? find_call_site(input.call_abi, i)
            : nullptr;
    if (call_site && call_site->has_proto) {
      if (ins.op == OP_ICALL) bump_use(ins.src0);
      const uint32_t max_args = (call_site->arg_count < hex::abi::kMaxClassifierArgs)
                                    ? call_site->arg_count
                                    : hex::abi::kMaxClassifierArgs;
      for (uint32_t a = 0u; a < max_args; ++a) {
        bump_use(call_site->arg_value_ids[a]);
      }
    } else {
      bump_use(ins.src0);
      bump_use(ins.src1);
      bump_use(ins.src2);
      if (input.phi_args && ins.phi_cnt > 0u) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          const uint32_t p = ins.phi_off + k;
          if (p < input.phi_arg_count) bump_use(input.phi_args[p].val);
        }
      }
    }
    if (magic_divs[i].matched != 0u && magic_divs[i].is_modulo != 0u) {
      bump_use(magic_divs[i].dividend);
    }
  }
  for (uint32_t b = 0u; b < input.block_count; ++b) {
    const BlockTerm& t = input.block_terms[b];
    if (t.op == TERM_COND_FLAG && block_cmps[b].op != CMP_NONE && block_cmps[b].is_const == 0u) {
      bump_use(block_cmps[b].lhs);
      bump_use(block_cmps[b].rhs);
    } else if (t.val != kNoVal) {
      bump_use(t.val);
    }
  }

  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || !ir_op_produces_value(ins.op)) continue;
    if (ins.op == OP_PARAM || ins.op == OP_CALLEE_SAVED || ins.op == OP_PHI) {
      materialized[i] = 1u;
      continue;
    }
    if (ins.op == OP_CONST || ins.op == OP_ADDR_GLOBAL || ins.op == OP_COPY) {
      continue;
    }
    if (ins.var_idx >= 0) {
      const bool multi_use = use_counts[i] > 1u;
      const bool side_eff = ir_op_has_side_effect(ins.op);
      const bool is_user_renamed =
          (static_cast<uint32_t>(ins.var_idx) < name_table.var_count &&
           (name_table.vars[ins.var_idx].renamed_by_user != 0u ||
            name_table.vars[ins.var_idx].named_by_til != 0u));
      if (multi_use || side_eff || is_user_renamed) {
        materialized[i] = 1u;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Stage 3b: Non-escaped constant-offset [sp + off] stack-slot promotion
  // ---------------------------------------------------------------------------
  uint32_t entry_sp_id = kNoVal;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (!input.insts[i].dead && input.insts[i].op == OP_PARAM &&
        input.insts[i].reg_class == REG_CLASS_SP) {
      entry_sp_id = i;
      break;
    }
  }
  uint8_t* has_sp_off = nullptr;
  int64_t* sp_off = nullptr;
  static constexpr uint32_t kMaxPromotedStackSlots = 64u;
  LoweringCtx::PromotedStackSlot* stack_slots = nullptr;
  uint32_t stack_slot_count = 0u;
  bool promote_sp = false;

  if (entry_sp_id != kNoVal) {
    has_sp_off = hex::arena_alloc_zeroed<uint8_t>(arena, inst_count > 0u ? inst_count : 1u);
    sp_off = hex::arena_alloc_zeroed<int64_t>(arena, inst_count > 0u ? inst_count : 1u);
    if (has_sp_off && sp_off) {
      has_sp_off[entry_sp_id] = 1u;
      sp_off[entry_sp_id] = 0LL;
      for (uint32_t pass = 0u; pass < 3u; ++pass) {
        bool changed = false;
        for (uint32_t i = 0u; i < inst_count; ++i) {
          if (has_sp_off[i] != 0u || input.insts[i].dead != 0u) continue;
          const IrInst& ins = input.insts[i];
          if (ins.op == OP_COPY) {
            const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
            if (s0 != kNoVal && s0 < inst_count && has_sp_off[s0] != 0u) {
              has_sp_off[i] = 1u;
              sp_off[i] = sp_off[s0];
              changed = true;
            }
          } else if (ins.op == OP_ADD) {
            const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
            const uint32_t s1 = follow_copies(input.insts, inst_count, ins.src1);
            if (s0 != kNoVal && s0 < inst_count && s1 != kNoVal && s1 < inst_count) {
              if (has_sp_off[s0] != 0u && input.insts[s1].op == OP_CONST) {
                has_sp_off[i] = 1u;
                sp_off[i] = sp_off[s0] + static_cast<int64_t>(input.insts[s1].imm);
                changed = true;
              } else if (has_sp_off[s1] != 0u && input.insts[s0].op == OP_CONST) {
                has_sp_off[i] = 1u;
                sp_off[i] = sp_off[s1] + static_cast<int64_t>(input.insts[s0].imm);
                changed = true;
              }
            }
          } else if (ins.op == OP_SUB) {
            const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
            const uint32_t s1 = follow_copies(input.insts, inst_count, ins.src1);
            if (s0 != kNoVal && s0 < inst_count && s1 != kNoVal && s1 < inst_count &&
                has_sp_off[s0] != 0u && input.insts[s1].op == OP_CONST) {
              has_sp_off[i] = 1u;
              sp_off[i] = sp_off[s0] - static_cast<int64_t>(input.insts[s1].imm);
              changed = true;
            }
          }
        }
        if (!changed) break;
      }

      auto is_sp_val = [&](uint32_t raw) -> bool {
        const uint32_t id = follow_copies(input.insts, inst_count, raw);
        return (id != kNoVal && id < inst_count && has_sp_off[id] != 0u);
      };

      bool sp_escaped = false;
      for (uint32_t i = 0u; i < inst_count && !sp_escaped; ++i) {
        const IrInst& ins = input.insts[i];
        if (ins.dead != 0u || ins.op == OP_NOP || ins.op == OP_PARAM) continue;
        if (ins.op == OP_COPY) continue;
        if ((ins.op == OP_ADD || ins.op == OP_SUB) && has_sp_off[i] != 0u) continue;
        if (ins.op == OP_LOAD || ins.op == OP_MEM_LOAD || ins.op == OP_ATOMIC_LOAD) {
          if (is_sp_val(ins.src0)) {
            const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
            if (sp_off[s0] >= 0LL) sp_escaped = true;
          }
          if (is_sp_val(ins.src1) || is_sp_val(ins.src2)) sp_escaped = true;
          continue;
        }
        if (ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE) {
          if (is_sp_val(ins.src0)) {
            const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
            if (sp_off[s0] >= 0LL) sp_escaped = true;
          }
          if (is_sp_val(ins.src1) || is_sp_val(ins.src2)) sp_escaped = true;
          continue;
        }
        if (is_sp_val(ins.src0) || is_sp_val(ins.src1) || is_sp_val(ins.src2)) {
          sp_escaped = true;
        }
        if (input.call_abi && (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL)) {
          if (const SsaCallSite* cs = find_call_site(input.call_abi, i)) {
            const uint32_t ma = (cs->arg_count < hex::abi::kMaxClassifierArgs)
                                    ? cs->arg_count
                                    : hex::abi::kMaxClassifierArgs;
            for (uint32_t a = 0u; a < ma; ++a) {
              if (is_sp_val(cs->arg_value_ids[a])) sp_escaped = true;
            }
          }
        }
        if (input.phi_args && ins.phi_cnt > 0u) {
          for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
            const uint32_t p = ins.phi_off + k;
            if (p < input.phi_arg_count && is_sp_val(input.phi_args[p].val)) sp_escaped = true;
          }
        }
      }
      for (uint32_t b = 0u; b < input.block_count && !sp_escaped; ++b) {
        const BlockTerm& t = input.block_terms[b];
        if (is_sp_val(t.val)) sp_escaped = true;
        if (t.op == TERM_COND_FLAG && block_cmps[b].op != CMP_NONE && block_cmps[b].is_const == 0u) {
          if (is_sp_val(block_cmps[b].lhs) || is_sp_val(block_cmps[b].rhs)) sp_escaped = true;
        }
      }

      if (!sp_escaped) {
        stack_slots = hex::arena_alloc_zeroed<LoweringCtx::PromotedStackSlot>(arena, kMaxPromotedStackSlots);
        bool ok_slots = (stack_slots != nullptr);
        for (uint32_t i = 0u; i < inst_count && ok_slots; ++i) {
          const IrInst& ins = input.insts[i];
          if (ins.dead != 0u) continue;
          const bool is_ld = (ins.op == OP_LOAD || ins.op == OP_MEM_LOAD || ins.op == OP_ATOMIC_LOAD);
          const bool is_st = (ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE);
          if (!is_ld && !is_st) continue;
          const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
          if (s0 == kNoVal || s0 >= inst_count || has_sp_off[s0] == 0u) continue;
          const int64_t off = sp_off[s0];
          const uint8_t bytes = ins.mem_bytes
                                    ? ins.mem_bytes
                                    : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
          if (bytes == 0u || bytes > 8u) { ok_slots = false; break; }
          const bool is_s = ((ins.mem_flags & IR_MEM_SIGNED) != 0u) || (ins.is_signed_hint != 0u);
          const bool is_fp = ((ins.mem_flags & IR_MEM_FP_SIMD) != 0u) || (ins.reg_class == REG_CLASS_VEC);
          bool found = false;
          for (uint32_t k = 0u; k < stack_slot_count; ++k) {
            const int64_t a0 = stack_slots[k].offset;
            const int64_t a1 = a0 + static_cast<int64_t>(stack_slots[k].mem_bytes);
            const int64_t b0 = off;
            const int64_t b1 = off + static_cast<int64_t>(bytes);
            if (a0 == b0 && stack_slots[k].mem_bytes == bytes) {
              found = true;
              break;
            }
            if (a0 < b1 && b0 < a1) {
              ok_slots = false;
              break;
            }
          }
          if (!ok_slots) break;
          if (!found) {
            if (stack_slot_count >= kMaxPromotedStackSlots) { ok_slots = false; break; }
            auto& sl = stack_slots[stack_slot_count++];
            sl.offset = off;
            sl.mem_bytes = bytes;
            sl.type = ctype_for_mem_bytes(bytes, is_s, is_fp);
            const uint64_t abs_off = static_cast<uint64_t>(-off);
            char num[20];
            uint32_t nd = 0u;
            uint64_t v = abs_off;
            do { num[nd++] = static_cast<char>('0' + (v % 10ULL)); v /= 10ULL; } while (v != 0ULL && nd < 20u);
            sl.name[0] = 's'; sl.name[1] = 'v'; sl.name[2] = '_';
            for (uint32_t d = 0u; d < nd; ++d) sl.name[3u + d] = num[nd - 1u - d];
            sl.name_len = static_cast<uint16_t>(3u + nd);
            sl.name[sl.name_len] = '\0';
          }
        }
        if (ok_slots) {
          promote_sp = true;
          // Sort slots by descending offset (smallest abs offset first) for deterministic decl order.
          for (uint32_t i = 1u; i < stack_slot_count; ++i) {
            auto cur = stack_slots[i];
            uint32_t j = i;
            while (j > 0u && stack_slots[j - 1u].offset < cur.offset) {
              stack_slots[j] = stack_slots[j - 1u];
              --j;
            }
            stack_slots[j] = cur;
          }
          // Do not materialize dead SP-arithmetic temps once all SP accesses are promoted.
          for (uint32_t i = 0u; i < inst_count; ++i) {
            if (has_sp_off[i] != 0u) materialized[i] = 0u;
          }
        } else {
          stack_slot_count = 0u;
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Stage 4: Build C AST statements & StructurerBlock CFG on the same Arena
  // ---------------------------------------------------------------------------
  CAstBuilder builder(&arena);
  LoweringCtx lctx{};
  lctx.builder = &builder;
  lctx.insts = input.insts;
  lctx.inst_count = inst_count;
  lctx.phi_args = input.phi_args;
  lctx.phi_arg_count = input.phi_arg_count;
  lctx.select_cmps = select_cmps;
  lctx.ptr_accesses = ptr_accesses;
  lctx.magic_divs = magic_divs;
  lctx.name_table = &name_table;
  lctx.user_ctx = input.user_ctx;
  lctx.lowered_calls = lowered_calls;
  lctx.lowered_call_count = lowered_count;
  lctx.materialized = materialized;
  lctx.types = input.types;
  lctx.call_abi = input.call_abi;
  lctx.partial_call_count = &res.partial_call_count;
  lctx.guessed_call_count = &res.guessed_call_count;
  lctx.unhandled_op_count = &res.unhandled_op_count;
  lctx.objc_c_syntax = config.objc_c_syntax || (input.user_ctx && input.user_ctx->objc_c_syntax);
  lctx.promote_sp = promote_sp;
  lctx.has_sp_off = has_sp_off;
  lctx.sp_off = sp_off;
  lctx.stack_slots = stack_slots;
  lctx.stack_slot_count = stack_slot_count;
  uint8_t* referenced_unnamed = hex::arena_alloc_zeroed<uint8_t>(arena, inst_count > 0u ? inst_count : 1u);
  lctx.referenced_unnamed = referenced_unnamed;

  StructurerBlock* sblocks = hex::arena_alloc_zeroed<StructurerBlock>(arena, input.block_count);
  uint32_t* blk_stmt_counts = hex::arena_alloc_zeroed<uint32_t>(arena, input.block_count);
  if (!sblocks || !blk_stmt_counts) {
    res.arena_oom = true;
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }

  // Count upper bound of statements per block (including out-of-SSA PHI copies).
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.block >= input.block_count) continue;
    ++blk_stmt_counts[ins.block];
    if (ins.op == OP_PHI && input.phi_args && ins.phi_cnt > 0u) {
      const uint32_t end = ins.phi_off + ins.phi_cnt;
      if (end <= input.phi_arg_count) {
        for (uint32_t k = ins.phi_off; k < end; ++k) {
          const uint32_t pblk = input.phi_args[k].pred_blk;
          if (pblk < input.block_count) {
            // Reserve 2 slots per incoming PHI arg to accommodate cycle-breaking temp copies.
            blk_stmt_counts[pblk] += 2u;
          }
        }
      }
    }
  }

  CStmt*** blk_stmts = hex::arena_alloc_zeroed<CStmt**>(arena, input.block_count);
  uint32_t* blk_stmt_written = hex::arena_alloc_zeroed<uint32_t>(arena, input.block_count);
  if (!blk_stmts || !blk_stmt_written) {
    res.arena_oom = true;
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }

  for (uint32_t b = 0u; b < input.block_count; ++b) {
    sblocks[b].id = b;
    sblocks[b].addr = input.block_addrs ? input.block_addrs[b] : 0ULL;
    sblocks[b].term_addr = input.block_terms[b].pc;
    if (blk_stmt_counts[b] > 0u) {
      blk_stmts[b] = hex::arena_alloc_zeroed<CStmt*>(arena, blk_stmt_counts[b] + 2u);
      if (!blk_stmts[b]) {
        res.arena_oom = true;
        res.arena_bytes_used = arena.used() - arena_start;
        return res;
      }
    }
  }

  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.block >= input.block_count) continue;
    const uint32_t b = ins.block;
    if (sblocks[b].addr == 0ULL && ins.pc != 0ULL) {
      sblocks[b].addr = ins.pc;
    }

    CStmt* stmt = nullptr;
    if (ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE) {
      const uint8_t bytes = ins.mem_bytes ? ins.mem_bytes : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
      const bool is_s = ((ins.mem_flags & IR_MEM_SIGNED) != 0u) || (ins.is_signed_hint != 0u);
      const bool is_fp = ((ins.mem_flags & IR_MEM_FP_SIMD) != 0u) || (ins.reg_class == REG_CLASS_VEC);
      CExpr* lhs = lctx.build_mem_lvalue(i, ins.src0, bytes, is_s, is_fp, ins.pc, b, 0u);
      CExpr* rhs = lctx.build_val_expr(ins.src1, 0u);
      stmt = builder.make_assign(lhs, rhs, CASSIGN_EQ, ins.pc, b);
    } else if (ins.op == OP_TAILCALL) {
      CExpr* call_e = lctx.build_call_expr(i, 0u);
      const bool void_fn = (config.ret_type.kind == CTYPE_VOID && config.ret_type.ptr_depth == 0u);
      stmt = void_fn ? builder.make_expr_stmt(call_e, ins.pc, b)
                     : builder.make_return(call_e, ins.pc, b);
    } else if (ins.op == OP_CALL || ins.op == OP_ICALL) {
      CExpr* call_e = lctx.build_call_expr(i, 0u);
      if (materialized[i] != 0u && use_counts[i] > 0u) {
        CExpr* lhs = lctx.make_var_for_inst(i, ins.pc, b);
        stmt = builder.make_assign(lhs, call_e, CASSIGN_EQ, ins.pc, b);
      } else {
        stmt = builder.make_expr_stmt(call_e, ins.pc, b);
      }
    } else if (ins.op == OP_TRAP) {
      CExpr* trap_call = builder.make_call(hex::StringView("__builtin_trap", 14u),
                                           nullptr, 0u, CType::void_t(), ins.pc, b);
      stmt = builder.make_expr_stmt(trap_call, ins.pc, b);
    } else if (materialized[i] != 0u && ins.op != OP_PARAM && ins.op != OP_CALLEE_SAVED && ins.op != OP_PHI) {
      CExpr* lhs = lctx.make_var_for_inst(i, ins.pc, b);
      CExpr* rhs = lctx.build_inst_rhs(i, 0u);
      stmt = builder.make_assign(lhs, rhs, CASSIGN_EQ, ins.pc, b);
    }

    if (stmt && blk_stmts[b]) {
      blk_stmts[b][blk_stmt_written[b]++] = stmt;
    }
  }

  // Stage 4b (E1): Out-of-SSA PHI parallel copy materialization at predecessor ends.
  bool used_phi_tmp = false;
  if (input.phi_args && input.phi_arg_count > 0u) {
    struct PendingPhiCopy {
      uint32_t dst;
      uint32_t src;
      uint64_t pc;
      bool done;
    };
    uint32_t* phi_emitted = hex::arena_alloc_zeroed<uint32_t>(arena, inst_count);
    for (uint32_t pblk = 0u; pblk < input.block_count; ++pblk) {
      if (!blk_stmts[pblk]) continue;
      // Gather all non-trivial PHI copies outgoing from pblk.
      uint32_t copy_cnt = 0u;
      for (uint32_t i = 0u; i < inst_count; ++i) {
        const IrInst& ins = input.insts[i];
        if (ins.dead != 0u || ins.op != OP_PHI || materialized[i] == 0u || use_counts[i] == 0u) continue;
        const uint32_t end = ins.phi_off + ins.phi_cnt;
        if (end > input.phi_arg_count) continue;
        for (uint32_t k = ins.phi_off; k < end; ++k) {
          if (input.phi_args[k].pred_blk == pblk) {
            const uint32_t sv = follow_copies(input.insts, inst_count, input.phi_args[k].val);
            if (sv != kNoVal && sv < inst_count && sv != i) ++copy_cnt;
          }
        }
      }
      if (copy_cnt == 0u) continue;
      PendingPhiCopy* copies = hex::arena_alloc_zeroed<PendingPhiCopy>(arena, copy_cnt);
      if (!copies) {
        res.arena_oom = true;
        res.arena_bytes_used = arena.used() - arena_start;
        return res;
      }
      uint32_t ci = 0u;
      for (uint32_t i = 0u; i < inst_count; ++i) {
        const IrInst& ins = input.insts[i];
        if (ins.dead != 0u || ins.op != OP_PHI || materialized[i] == 0u || use_counts[i] == 0u) continue;
        const uint32_t end = ins.phi_off + ins.phi_cnt;
        if (end > input.phi_arg_count) continue;
        for (uint32_t k = ins.phi_off; k < end; ++k) {
          if (input.phi_args[k].pred_blk == pblk) {
            const uint32_t sv = follow_copies(input.insts, inst_count, input.phi_args[k].val);
            if (sv != kNoVal && sv < inst_count && sv != i) {
              copies[ci++] = PendingPhiCopy{i, sv, ins.pc, false};
            }
          }
        }
      }
      // Sequentialize parallel copies; break cycles (e.g. a, b = b, a) with __phi_tmp.
      uint32_t remaining = copy_cnt;
      while (remaining > 0u) {
        bool progressed = false;
        for (uint32_t j = 0u; j < copy_cnt; ++j) {
          if (copies[j].done) continue;
          bool dst_used_as_src = false;
          for (uint32_t m = 0u; m < copy_cnt; ++m) {
            if (!copies[m].done && m != j && copies[m].src == copies[j].dst) {
              dst_used_as_src = true;
              break;
            }
          }
          if (!dst_used_as_src) {
            CExpr* lhs = lctx.make_var_for_inst(copies[j].dst, copies[j].pc, pblk);
            CExpr* rhs = lctx.build_val_expr(copies[j].src, 0u);
            CStmt* st = builder.make_assign(lhs, rhs, CASSIGN_EQ, copies[j].pc, pblk);
            if (st) {
              blk_stmts[pblk][blk_stmt_written[pblk]++] = st;
              ++res.phi_copy_count;
              if (phi_emitted) ++phi_emitted[copies[j].dst];
            }
            copies[j].done = true;
            --remaining;
            progressed = true;
          }
        }
        if (!progressed) {
          // Cycle detected: pick first pending copy, save its dst to __phi_tmp, rewrite uses.
          uint32_t cyc = 0u;
          while (cyc < copy_cnt && copies[cyc].done) ++cyc;
          if (cyc >= copy_cnt) break;
          used_phi_tmp = true;
          const uint32_t saved_id = copies[cyc].dst;
          CExpr* tmp_lhs = builder.make_var(hex::StringView("__phi_tmp", 9u), CType::u(64u), copies[cyc].pc, pblk);
          CExpr* saved_var = lctx.make_var_for_inst(saved_id, copies[cyc].pc, pblk);
          CStmt* save_st = builder.make_assign(tmp_lhs, saved_var, CASSIGN_EQ, copies[cyc].pc, pblk);
          if (save_st) blk_stmts[pblk][blk_stmt_written[pblk]++] = save_st;
          // Emit saved_id = copies[cyc].src
          CExpr* cyc_lhs = lctx.make_var_for_inst(saved_id, copies[cyc].pc, pblk);
          CExpr* cyc_rhs = lctx.build_val_expr(copies[cyc].src, 0u);
          CStmt* cyc_st = builder.make_assign(cyc_lhs, cyc_rhs, CASSIGN_EQ, copies[cyc].pc, pblk);
          if (cyc_st) {
            blk_stmts[pblk][blk_stmt_written[pblk]++] = cyc_st;
            ++res.phi_copy_count;
            if (phi_emitted) ++phi_emitted[saved_id];
          }
          copies[cyc].done = true;
          --remaining;
          // Any remaining copy reading saved_id now reads __phi_tmp directly.
          for (uint32_t m = 0u; m < copy_cnt; ++m) {
            if (!copies[m].done && copies[m].src == saved_id) {
              CExpr* mlhs = lctx.make_var_for_inst(copies[m].dst, copies[m].pc, pblk);
              CExpr* mrhs = builder.make_var(hex::StringView("__phi_tmp", 9u), CType::u(64u), copies[m].pc, pblk);
              CStmt* mst = builder.make_assign(mlhs, mrhs, CASSIGN_EQ, copies[m].pc, pblk);
              if (mst) {
                blk_stmts[pblk][blk_stmt_written[pblk]++] = mst;
                ++res.phi_copy_count;
                if (phi_emitted) ++phi_emitted[copies[m].dst];
              }
              copies[m].done = true;
              --remaining;
            }
          }
        }
      }
    }
    if (phi_emitted) {
      for (uint32_t i = 0u; i < inst_count; ++i) {
        const IrInst& ins = input.insts[i];
        if (ins.dead == 0u && ins.op == OP_PHI && materialized[i] != 0u && use_counts[i] > 0u &&
            ins.phi_cnt > 0u && phi_emitted[i] == 0u) {
          ++res.unassigned_phi_count;
        }
      }
    }
  }

  const bool is_void_ret = (config.ret_type.kind == CTYPE_VOID && config.ret_type.ptr_depth == 0u);
  for (uint32_t b = 0u; b < input.block_count; ++b) {
    const BlockTerm& term = input.block_terms[b];
    if (sblocks[b].addr == 0ULL) sblocks[b].addr = term.pc;
    sblocks[b].stmts = blk_stmts[b];
    sblocks[b].stmt_count = blk_stmt_written[b];
    sblocks[b].term_op = term.op;
    sblocks[b].succ_true = term.succ_true;
    sblocks[b].succ_false = term.succ_false;

    if (term.op == TERM_COND_FLAG || term.op == TERM_COND_ZERO ||
        term.op == TERM_COND_BIT || term.op == TERM_SWITCH) {
      sblocks[b].cond = build_term_cond(lctx, term, &block_cmps[b], b);
    } else if (term.op == TERM_RET && term.val != kNoVal && !is_void_ret) {
      sblocks[b].ret_expr = lctx.build_val_expr(term.val, 0u);
    }

    if (term.op == TERM_SWITCH && input.switch_targets && input.switch_target_counts) {
      sblocks[b].switch_targets = input.switch_targets[b];
      sblocks[b].switch_target_count = input.switch_target_counts[b];
      sblocks[b].switch_default = input.switch_defaults ? input.switch_defaults[b] : -1;
    }
  }

  if (builder.oom()) {
    res.arena_oom = true;
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }

  // ---------------------------------------------------------------------------
  // Stage 5: Region-Based CFG Structuring
  // ---------------------------------------------------------------------------
  StructurerCfg scfg{};
  scfg.blocks = sblocks;
  scfg.block_count = input.block_count;
  scfg.entry_block = input.entry_block;

  res.structurer = structure_cfg(builder, scfg, config.structurer);
  if (builder.oom() || !res.structurer.ok) {
    res.arena_oom = builder.oom() || (res.structurer.degrade_reason == STRUCT_DEGRADE_ARENA_OOM);
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }

  // ---------------------------------------------------------------------------
  // Stage 6: Assemble CFuncAst (header + params + materialized locals) & Print
  // ---------------------------------------------------------------------------
  uint32_t unnamed_local_count = 0u;
  if (referenced_unnamed) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (referenced_unnamed[i] != 0u) ++unnamed_local_count;
    }
  }
  uint32_t param_count = 0u;
  uint32_t local_count = (promote_sp ? stack_slot_count : 0u) + (used_phi_tmp ? 1u : 0u) + unnamed_local_count;
  for (uint32_t i = 0u; i < name_table.var_count; ++i) {
    const IrVarNameEntry& ve = name_table.vars[i];
    if (ve.kind == IR_VAR_PARAM || ve.kind == IR_VAR_SWIFT_SPECIAL) {
      if (promote_sp && ve.inst_idx == entry_sp_id) continue;
      ++param_count;
    } else if (ve.kind == IR_VAR_LOCAL && ve.inst_idx < inst_count && materialized[ve.inst_idx] != 0u) {
      ++local_count;
    }
  }

  CDecl* params = (param_count > 0u) ? builder.alloc_zero<CDecl>(param_count) : nullptr;
  CDecl* locals = (local_count > 0u) ? builder.alloc_zero<CDecl>(local_count) : nullptr;
  if ((param_count > 0u && !params) || (local_count > 0u && !locals)) {
    res.arena_oom = true;
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }

  auto upgrade_array_base_type = [&](uint32_t idx, CType ty) -> CType {
    if (ty.ptr_depth > 0u || ty.kind == CTYPE_PTR || !ptr_accesses) return ty;
    for (uint32_t k = 0u; k < inst_count; ++k) {
      if (ptr_accesses[k].kind == PTR_EXPR_ARRAY_INDEX &&
          follow_copies(input.insts, inst_count, ptr_accesses[k].base_val) == idx) {
        const IrInst& ai = input.insts[k];
        const uint8_t bytes = ai.mem_bytes
                                  ? ai.mem_bytes
                                  : static_cast<uint8_t>((ai.width ? ai.width : 64u) / 8u);
        const bool is_s = ((ai.mem_flags & IR_MEM_SIGNED) != 0u) || (ai.is_signed_hint != 0u);
        const bool is_fp = ((ai.mem_flags & IR_MEM_FP_SIMD) != 0u) || (ai.reg_class == REG_CLASS_VEC);
        return CType::ptr_to(ctype_for_mem_bytes(bytes, is_s, is_fp));
      }
    }
    return ty;
  };

  uint32_t pi = 0u;
  uint32_t li = 0u;
  for (uint32_t i = 0u; i < name_table.var_count; ++i) {
    const IrVarNameEntry& ve = name_table.vars[i];
    const uint32_t idx = ve.inst_idx;
    if (promote_sp && (ve.kind == IR_VAR_PARAM || ve.kind == IR_VAR_SWIFT_SPECIAL) && idx == entry_sp_id) {
      continue;
    }
    const CType ty = upgrade_array_base_type(
        idx, resolve_inst_ctype(builder, input.insts, inst_count, idx, input.types, input.call_abi, false));
    const uint64_t pc = (idx < inst_count) ? input.insts[idx].pc : 0ULL;
    const uint32_t blk = (idx < inst_count) ? input.insts[idx].block : kNoVal;
    const hex::StringView nm(ve.final_name, ve.final_name_len);

    if (ve.kind == IR_VAR_PARAM || ve.kind == IR_VAR_SWIFT_SPECIAL) {
      params[pi++] = builder.make_decl(nm, ty, nullptr, {}, pc, blk, true);
    } else if (ve.kind == IR_VAR_LOCAL && idx < inst_count && materialized[idx] != 0u) {
      locals[li++] = builder.make_decl(nm, ty, nullptr, {}, pc, blk, false);
    }
  }
  if (promote_sp && stack_slots) {
    for (uint32_t s = 0u; s < stack_slot_count; ++s) {
      const hex::StringView nm(stack_slots[s].name, stack_slots[s].name_len);
      locals[li++] = builder.make_decl(nm, stack_slots[s].type, nullptr, {}, 0ULL, input.entry_block, false);
    }
  }
  if (used_phi_tmp) {
    locals[li++] = builder.make_decl(hex::StringView("__phi_tmp", 9u), CType::u(64u), nullptr, {}, 0ULL, input.entry_block, false);
  }
  if (referenced_unnamed) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (referenced_unnamed[i] == 0u) continue;
      char ubuf[32];
      const uint32_t un = format_prefixed_hex("t_", i, ubuf, sizeof(ubuf));
      const CType uty = resolve_inst_ctype(builder, input.insts, inst_count, i, input.types, input.call_abi, false);
      locals[li++] = builder.make_decl(builder.clone_str(hex::StringView(ubuf, un)), uty, nullptr, {}, input.insts[i].pc, input.insts[i].block, false);
    }
  }

  CFuncAst func_ast{};
  func_ast.name = builder.clone_str(hex::StringView(name_table.func_name, name_table.func_name_len));
  if (input.user_ctx && input.user_ctx->has_ret_type()) {
    func_ast.ret_type = CType::custom(
        builder.clone_str(hex::StringView(input.user_ctx->ret_type, input.user_ctx->ret_type_len)));
  } else {
    func_ast.ret_type = config.ret_type;
  }
  func_ast.params = params;
  func_ast.param_count = pi;
  if (used_phi_tmp && locals && li < local_count) {
    locals[li++] = builder.make_decl(hex::StringView("__phi_tmp", 9u), CType::u(64u));
  }
  func_ast.locals = locals;
  func_ast.local_count = li;
  func_ast.body = res.structurer.root_block;
  func_ast.entry_addr = (input.entry_block < input.block_count) ? sblocks[input.entry_block].addr : 0ULL;
  func_ast.entry_block = input.entry_block;
  func_ast.degraded_to_goto = res.structurer.degraded_to_goto ? 1u : 0u;
  func_ast.degrade_reason = static_cast<uint8_t>(res.structurer.degrade_reason);

  if (builder.oom()) {
    res.arena_oom = true;
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }

  if (input.types != nullptr) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (input.insts[i].dead == 0u && !input.types->type_of(i).is_unknown()) {
        ++res.typed_value_count;
      }
    }
  }

  res.func_ast = func_ast;
  res.printed = print_c_function(arena, func_ast, config.printer);
  res.ok = res.printed.ok;
  res.arena_oom = !res.printed.ok;
  res.arena_bytes_used = arena.used() - arena_start;
  return res;
}

}  // namespace hex::decompiler::ir
