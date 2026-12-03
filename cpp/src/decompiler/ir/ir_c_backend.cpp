#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/ir_ctype_bridge.hpp"
#include "decompiler/ir/arm64_decode.hpp"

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

static inline bool name_table_has_name(const IrNameTable* table, const char* name, uint32_t len) {
  if (!table || !name || len == 0u) return false;
  if (table->func_name_len == len) {
    bool eq = true;
    for (uint32_t i = 0u; i < len; ++i) {
      if (table->func_name[i] != name[i]) {
        eq = false;
        break;
      }
    }
    if (eq) return true;
  }
  for (uint32_t v = 0u; v < table->var_count; ++v) {
    if (table->vars[v].final_name_len != len) continue;
    bool eq = true;
    for (uint32_t i = 0u; i < len; ++i) {
      if (table->vars[v].final_name[i] != name[i]) {
        eq = false;
        break;
      }
    }
    if (eq) return true;
  }
  return false;
}

static inline uint32_t format_unique_temp_name(const IrNameTable* table, uint32_t idx, char* dst, uint32_t cap) {
  const uint32_t n = format_prefixed_hex("t_", idx, dst, cap);
  if (!name_table_has_name(table, dst, n)) return n;
  for (uint32_t suffix = 1u; suffix < 1000u; ++suffix) {
    char base[32];
    const uint32_t bn = format_prefixed_hex("t_", idx, base, sizeof(base));
    uint32_t pos = 0u;
    for (uint32_t i = 0u; i < bn && pos + 1u < cap; ++i) dst[pos++] = base[i];
    if (pos + 1u < cap) dst[pos++] = '_';
    char dbuf[12];
    uint32_t nd = 0u;
    uint32_t v = suffix;
    do {
      dbuf[nd++] = static_cast<char>('0' + (v % 10u));
      v /= 10u;
    } while (v != 0u && nd < 10u);
    while (nd > 0u && pos + 1u < cap) dst[pos++] = dbuf[--nd];
    dst[pos] = '\0';
    if (!name_table_has_name(table, dst, pos)) return pos;
  }
  return n;
}

static inline bool is_struct_ptr_type(const CType& ty) {
  if (ty.ptr_depth != 1u) return false;
  if (ty.kind == CTYPE_STRUCT) return true;
  if (ty.kind == CTYPE_CUSTOM && !ty.custom_name.empty()) {
    const hex::StringView n = ty.custom_name;
    if (n == hex::StringView("void", 4u) || n == hex::StringView("char", 4u) ||
        n == hex::StringView("int", 3u) || n == hex::StringView("uint8_t", 7u) ||
        n == hex::StringView("uint16_t", 8u) || n == hex::StringView("uint32_t", 8u) ||
        n == hex::StringView("uint64_t", 8u) || n == hex::StringView("int8_t", 6u) ||
        n == hex::StringView("int16_t", 7u) || n == hex::StringView("int32_t", 7u) ||
        n == hex::StringView("int64_t", 7u) || n == hex::StringView("float", 5u) ||
        n == hex::StringView("double", 6u)) {
      return false;
    }
    return true;
  }
  return false;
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
  // Fail-closed validation counters (see IrCBackendResult validate counters).
  uint32_t* unhandled_op_count = nullptr;     // IR op with no C lowering
  uint32_t* undeclared_ref_count = nullptr;   // reference to a variable that has no declaration
  uint32_t* unknown_arg_count = nullptr;      // call argument printed as "?"
  uint32_t entry_sp_id = kNoVal;
  uint64_t frame_size = 0u;
  // Callee-saved registers whose entry value is read as data (not only
  // spilled). Indexed by SSA slot; they become `in_x<N>` inputs.
  uint8_t* callee_in_used = nullptr;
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
    if (frame_size != 0u && idx == entry_sp_id) {
      // Entry SP == one past the end of the local frame array.
      CExpr* base = builder->make_var(hex::StringView("stack_frame", 11u), CType::ptr_to(CType::u(8u)), addr, blk);
      CExpr* sz = builder->make_const_int(frame_size, CType::u(64u), false, false, addr, blk);
      return builder->make_binary(CBIN_ADD, base, sz, CType::ptr_to(CType::u(8u)), addr, blk);
    }
    const CType ty = resolve_inst_ctype(*builder, insts, inst_count, idx, types, call_abi, false);
    if (name_table) {
      const IrVarNameEntry* ve = name_table->find_var_by_inst(idx);
      if (ve && ve->final_name_len > 0u) {
        bool declared = false;
        if (ve->kind == IR_VAR_PARAM || ve->kind == IR_VAR_SWIFT_SPECIAL) {
          declared = !((promote_sp || frame_size != 0u) && idx == entry_sp_id);
        } else if (ve->kind == IR_VAR_LOCAL) {
          declared = (materialized != nullptr && materialized[idx] != 0u &&
                      insts[idx].dead == 0u &&
                      insts[idx].reg_class != REG_CLASS_FLAGS &&
                      insts[idx].reg_class != REG_CLASS_MEM &&
                      !(insts[idx].op == OP_PHI && insts[idx].reg_class == REG_CLASS_SP));
        }
        if (!declared && undeclared_ref_count) ++*undeclared_ref_count;
        return builder->make_var(hex::StringView(ve->final_name, ve->final_name_len), ty, addr, blk);
      }
    }
    if (callee_in_used && insts[idx].op == OP_CALLEE_SAVED && insts[idx].slot < kSlotV0 + 32u) {
      const uint32_t sl = insts[idx].slot;
      callee_in_used[sl] = 1u;
      char nb[16];
      uint32_t n = 0u;
      const bool vec = reg_slot_is_vec(sl);
      nb[n++] = 'i'; nb[n++] = 'n'; nb[n++] = '_'; nb[n++] = vec ? 'v' : 'x';
      uint32_t num = vec ? (sl - kSlotV0) : (sl - kSlotX0);
      if (num >= 10u) nb[n++] = static_cast<char>('0' + num / 10u);
      nb[n++] = static_cast<char>('0' + num % 10u);
      return builder->make_var(builder->clone_str(hex::StringView(nb, n)), ty, addr, blk);
    }
    if (insts[idx].reg_class == REG_CLASS_FLAGS || insts[idx].reg_class == REG_CLASS_MEM) {
      if (undeclared_ref_count) ++*undeclared_ref_count;
    } else if (referenced_unnamed && materialized && materialized[idx] != 0u &&
               insts[idx].dead == 0u && insts[idx].op != OP_PARAM &&
               insts[idx].op != OP_CALLEE_SAVED &&
               !(insts[idx].op == OP_PHI && insts[idx].reg_class == REG_CLASS_SP)) {
      // Only declare a temporary when Stage 4 has a definition for it.
      referenced_unnamed[idx] = 1u;
    } else if (undeclared_ref_count) {
      ++*undeclared_ref_count;
    }
    char buf[32];
    const uint32_t n = format_unique_temp_name(name_table, idx, buf, sizeof(buf));
    return builder->make_var(hex::StringView(buf, n), ty, addr, blk);
  }

  CExpr* required_cast(CType target, CExpr* value, uint64_t addr, uint32_t blk) const {
    CExpr* cast = builder->make_cast(target, value, addr, blk);
    if (cast) cast->flags |= kCExprFlagKeepCast;
    return cast;
  }

  CExpr* integer_register_bits(CExpr* e, uint64_t addr, uint32_t blk) const {
    if (!e) return e;
    if (e->type.ptr_depth > 0u || e->type.kind == CTYPE_PTR) {
      return required_cast(CType::u(64u), e, addr, blk);
    }
    if (e->type.kind == CTYPE_FLOAT) {
      const bool f32 = e->type.width_bits == 32u;
      const char* fn = f32 ? "__hex_f32_to_bits" : "__hex_f64_to_bits";
      CExpr* args[1] = {e};
      return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), args, 1u,
                                CType::u(f32 ? 32u : 64u), addr, blk);
    }
    return e;
  }

  CExpr* build_folded_cmp_expr(const FoldedCmp& fc, uint64_t addr, uint32_t blk, uint32_t depth) const {
    if (fc.op == CMP_NONE) return nullptr;
    if (fc.is_const != 0u || fc.op == CMP_ALWAYS_TRUE || fc.op == CMP_ALWAYS_FALSE) {
      const bool truth = (fc.op == CMP_ALWAYS_TRUE) || (fc.is_const != 0u && fc.const_val != 0u);
      return builder->make_const_int(truth ? 1ULL : 0ULL, CType::bool_t(), false, false, addr, blk);
    }

    const uint8_t cmp_w = (fc.width == 8u || fc.width == 16u || fc.width == 32u || fc.width == 64u)
                              ? fc.width
                              : 64u;
    const bool is_fp_cmp = (fc.flag_inst != kNoVal && fc.flag_inst < inst_count &&
                            insts[fc.flag_inst].op == OP_FP_CMP);

    CExpr* lhs = build_val_expr(fc.lhs, depth + 1u);
    CExpr* rhs = (fc.rhs != kNoVal)
                     ? build_val_expr(fc.rhs, depth + 1u)
                     : (is_fp_cmp
                            ? builder->make_const_float_bits(0ULL, cmp_w == 32u, addr, blk)
                            : builder->make_const_int(0ULL, CType::i(cmp_w),
                                                      fc.is_signed != 0u, false, addr, blk));
    CExpr* zero = builder->make_const_int(0ULL,
                                          fc.is_signed ? CType::i(cmp_w)
                                                       : CType::u(cmp_w),
                                          fc.is_signed != 0u, false, addr, blk);
    auto coerce_cmp = [&](CExpr* e, bool want_signed) -> CExpr* {
      if (!e) return e;
      if (is_fp_cmp) return e;
      // Integer NZCV comparisons observe register bits, not a recovered
      // pointer ordering or a numerical float-to-integer conversion.
      e = integer_register_bits(e, addr, blk);
      if (!e) return e;
      if (e->kind == CEXPR_CONST_INT) {
        const uint64_t mask = (cmp_w == 64u) ? ~0ULL : ((1ULL << cmp_w) - 1ULL);
        const uint64_t sign_bit = 1ULL << (cmp_w - 1u);
        const uint64_t trunc = e->int_val & mask;
        if (want_signed) {
          const bool msb_set = (trunc & sign_bit) != 0ULL;
          const bool out_of_width = e->int_val != trunc;
          if (msb_set || out_of_width) {
            return required_cast(CType::i(cmp_w), e, addr, blk);
          }
          return e;
        } else {
          const bool neg_signed =
              ((e->flags & kCExprFlagSigned) != 0u) && (static_cast<int64_t>(e->int_val) < 0);
          if (neg_signed || e->int_val > mask) {
            return required_cast(CType::u(cmp_w), e, addr, blk);
          }
          return e;
        }
      }
      const CType target = want_signed ? CType::i(cmp_w) : CType::u(cmp_w);
      // An operator's inferred IR type does not constrain C's promotions.
      // Only a declared variable or an already explicit register coercion
      // is known to have the requested width in the printed C.
      if (e->type.equals(target) &&
          (e->kind == CEXPR_VAR ||
           (e->kind == CEXPR_CAST && (e->flags & kCExprFlagKeepCast) != 0u))) return e;
      return required_cast(target, e, addr, blk);
    };
    // Perform flag arithmetic in an unsigned type before truncating.
    // C signed overflow and the promotions of uint8_t/uint16_t must not
    // change the modulo-2^width result observed by NZCV.
    auto flag_arith = [&](CBinaryOp op, bool want_signed) -> CExpr* {
      CExpr* a = required_cast(CType::u(64u), coerce_cmp(lhs, false), addr, blk);
      CExpr* b = required_cast(CType::u(64u), coerce_cmp(rhs, false), addr, blk);
      CExpr* value = builder->make_binary(op, a, b, CType::u(64u), addr, blk);
      if (!want_signed && cmp_w == 64u) return value;
      return required_cast(want_signed ? CType::i(cmp_w) : CType::u(cmp_w),
                           value, addr, blk);
    };
    switch (fc.op) {
      case CMP_EQ: return builder->make_compare(CCMP_EQ, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_NE: return builder->make_compare(CCMP_NE, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_ULT: return builder->make_compare(CCMP_LT, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_SLT: return builder->make_compare(CCMP_LT, coerce_cmp(lhs, true), coerce_cmp(rhs, true), addr, blk);
      case CMP_ULE: return builder->make_compare(CCMP_LE, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_SLE: return builder->make_compare(CCMP_LE, coerce_cmp(lhs, true), coerce_cmp(rhs, true), addr, blk);
      case CMP_UGT: return builder->make_compare(CCMP_GT, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_SGT: return builder->make_compare(CCMP_GT, coerce_cmp(lhs, true), coerce_cmp(rhs, true), addr, blk);
      case CMP_UGE: return builder->make_compare(CCMP_GE, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_SGE: return builder->make_compare(CCMP_GE, coerce_cmp(lhs, true), coerce_cmp(rhs, true), addr, blk);

      case CMP_TST_EQ_ZERO:
        return builder->make_compare(CCMP_EQ, flag_arith(CBIN_BIT_AND, false), zero, addr, blk);
      case CMP_TST_NE_ZERO:
        return builder->make_compare(CCMP_NE, flag_arith(CBIN_BIT_AND, false), zero, addr, blk);
      case CMP_TST_LT_ZERO:
        return builder->make_compare(CCMP_LT, flag_arith(CBIN_BIT_AND, true), zero, addr, blk);
      case CMP_TST_GE_ZERO:
        return builder->make_compare(CCMP_GE, flag_arith(CBIN_BIT_AND, true), zero, addr, blk);
      case CMP_TST_GT_ZERO:
        return builder->make_compare(CCMP_GT, flag_arith(CBIN_BIT_AND, true), zero, addr, blk);
      case CMP_TST_LE_ZERO:
        return builder->make_compare(CCMP_LE, flag_arith(CBIN_BIT_AND, true), zero, addr, blk);

      case CMP_ADD_EQ_ZERO:
        return builder->make_compare(CCMP_EQ, flag_arith(CBIN_ADD, false), zero, addr, blk);
      case CMP_ADD_NE_ZERO:
        return builder->make_compare(CCMP_NE, flag_arith(CBIN_ADD, false), zero, addr, blk);
      case CMP_ADD_CARRY:
        return builder->make_compare(CCMP_LT, flag_arith(CBIN_ADD, false), coerce_cmp(lhs, false), addr, blk);
      case CMP_ADD_NOCARRY:
        return builder->make_compare(CCMP_GE, flag_arith(CBIN_ADD, false), coerce_cmp(lhs, false), addr, blk);
      case CMP_ADD_LT_ZERO:
        return builder->make_compare(CCMP_LT, flag_arith(CBIN_ADD, true), zero, addr, blk);
      case CMP_ADD_GE_ZERO:
        return builder->make_compare(CCMP_GE, flag_arith(CBIN_ADD, true), zero, addr, blk);

      case CMP_SUB_LT_ZERO:
        return builder->make_compare(CCMP_LT, flag_arith(CBIN_SUB, true), zero, addr, blk);
      case CMP_SUB_GE_ZERO:
        return builder->make_compare(CCMP_GE, flag_arith(CBIN_SUB, true), zero, addr, blk);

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
        CExpr* base = build_val_expr(pa.base_val, depth + 1u);
        if (fname && fname[0] != '\0') {
          return builder->make_field(base, hex::StringView(fname, cstr_len_bounded(fname, kIrNameCap)),
                                     true, elem_ty, pc, blk);
        }
        if (base != nullptr && is_struct_ptr_type(base->type)) {
          char fbuf[32];
          const uint32_t fn = format_prefixed_hex("field_0x", static_cast<uint64_t>(pa.field_offset), fbuf, sizeof(fbuf));
          return builder->make_field(base, hex::StringView(fbuf, fn), true, elem_ty, pc, blk);
        }
        // No recovered struct pointer type: `base->field_0xNN` would not compile
        // (base is void* or an integer, including untyped swift_self). Emit the
        // typed byte-offset dereference it stands for: *(T*)((uint8_t*)base + off)
        CExpr* p = builder->make_cast(CType::ptr_to(CType::u(8u)), base, pc, blk);
        if (pa.field_offset != 0LL) {
          CExpr* off = builder->make_const_int(static_cast<uint64_t>(pa.field_offset), CType::u(64u), false,
                                               pa.field_offset >= 0x10LL, pc, blk);
          p = builder->make_binary(CBIN_ADD, p, off, CType::ptr_to(CType::u(8u)), pc, blk);
        }
        p = builder->make_cast(CType::ptr_to(elem_ty), p, pc, blk);
        return builder->make_deref(p, elem_ty, pc, blk);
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
    } else if (ptr && ptr->type.ptr_depth == 1u) {
      // `*p` through void* does not compile, and through a pointer to a scalar of
      // another size it loads the wrong width: cast to the accessed type.
      const CTypeKind pk = ptr->type.kind;
      const bool scalar = (pk == CTYPE_INT || pk == CTYPE_UINT || pk == CTYPE_FLOAT || pk == CTYPE_BOOL);
      if (pk == CTYPE_VOID || pk == CTYPE_UNKNOWN ||
          (scalar && (ptr->type.width_bits != elem_ty.width_bits || pk != elem_ty.kind))) {
        ptr = builder->make_cast(CType::ptr_to(elem_ty), ptr, pc, blk);
      }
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
          if (unknown_arg_count) ++*unknown_arg_count;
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
          // Without a prototype the argument count is a guess. A register that
          // still holds a value clobbered by an earlier call was not set up
          // for this call, so the guessed argument list ends before it.
          const uint32_t v = follow_copies(insts, inst_count, inline_srcs[s]);
          if (v != kNoVal && v < inst_count && insts[v].op == OP_CALL_CLOBBER) break;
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

  // True when the value is a raw NZCV flags word (no C expression exists for it).
  bool is_flags_value(uint32_t id) const {
    if (id == kNoVal || id >= inst_count) return true;
    const IrInst& f = insts[id];
    switch (f.op) {
      case OP_FLAG_ADD:
      case OP_FLAG_SUB:
      case OP_FLAG_TST:
      case OP_FP_CMP:
        return true;
      case OP_PHI:
      case OP_PARAM:
      case OP_CALLEE_SAVED:
      case OP_CALL_CLOBBER:
        return f.slot == kSlotFlags;
      default:
        return false;
    }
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
        if (ins.subop == FP_MOV_IMM || ins.src0 == kNoVal) {
          if (ins.width == 32u || ins.width == 64u) {
            return builder->make_const_float_bits(ins.imm, ins.width == 32u, pc, blk);
          }
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        if (ins.subop == FP_MOV_REG) {
          return build_val_expr(ins.src0, depth + 1u);
        }
        // Bit-preserving moves between the GP and FP register files.
        const bool to_fp = (ins.subop == FP_MOV_FROM_GP);
        const bool w32 = (ins.width == 32u);
        const char* fn = to_fp ? (w32 ? "__hex_bits_to_f32" : "__hex_bits_to_f64")
                               : (w32 ? "__hex_f32_to_bits" : "__hex_f64_to_bits");
        CExpr* arg[1] = {build_val_expr(ins.src0, depth + 1u)};
        return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), arg, 1u, ty, pc, blk);
      }

      case OP_SELECT:
      case OP_FP_SELECT: {
        CExpr* cond = nullptr;
        if (select_cmps && select_cmps[idx].op != CMP_NONE) {
          cond = build_folded_cmp_expr(select_cmps[idx], pc, blk, depth + 1u);
        }
        if (!cond) {
          const uint32_t cid = follow_copies(insts, inst_count, ins.src0);
          if (is_flags_value(cid)) {
            // Unfolded NZCV condition: there is no C expression for raw flags.
            if (unhandled_op_count) ++*unhandled_op_count;
            cond = make_var_for_inst(cid, pc, blk);
          } else {
            // A plain value used as the condition (truthiness).
            cond = build_val_expr(ins.src0, depth + 1u);
          }
        }
        // SSA operand order (ir_ssa.cpp DEC_COND_SEL / DEC_FP_CSEL):
        //   src0 = NZCV flags, src1 = value if cond holds, src2 = value otherwise.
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

      case OP_ATOMIC_RMW:
      case OP_ATOMIC_CAS:
      case OP_NEON_INTRINSIC:
      case OP_SYS_INTRINSIC:
      case OP_PAC_INTRINSIC: {
        // No portable C operator: emit a named intrinsic. The first argument is the
        // decoder sub-op so the exact instruction stays recoverable from the text.
        const char* fn = (ins.op == OP_ATOMIC_RMW) ? "__hex_atomic_rmw"
                       : (ins.op == OP_ATOMIC_CAS) ? "__hex_atomic_cas"
                       : (ins.op == OP_NEON_INTRINSIC) ? "__hex_neon_op"
                       : (ins.op == OP_SYS_INTRINSIC) ? "__hex_sys_op" : "__hex_pac_op";
        CExpr* args[4];
        uint32_t argc = 0u;
        args[argc++] = builder->make_const_int(ins.subop, CType::u(32u), false, false, pc, blk);
        if (ins.op == OP_SYS_INTRINSIC) {
          args[argc++] = builder->make_const_int(ins.imm, CType::u(64u), false, true, pc, blk);
        }
        const uint32_t srcs[3] = {ins.src0, ins.src1, ins.src2};
        for (uint32_t k = 0u; k < 3u && argc < 4u; ++k) {
          if (srcs[k] == kNoVal) break;
          args[argc++] = build_val_expr(srcs[k], depth + 1u);
        }
        return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), args, argc, ty, pc, blk);
      }

      case OP_ROR: {
        // ROR x, n == (x >> n) | (x << (w - n)), in the unsigned type of width w.
        const uint8_t w = (ins.width == 32u) ? 32u : 64u;
        const CType uty = CType::u(w);
        const uint32_t sid = follow_copies(insts, inst_count, ins.src1);
        if (sid != kNoVal && sid < inst_count && insts[sid].op == OP_CONST) {
          const uint64_t n = insts[sid].imm & (w - 1u);
          CExpr* x = builder->make_cast(uty, build_val_expr(ins.src0, depth + 1u), pc, blk);
          if (n == 0u) return x;
          CExpr* x2 = builder->make_cast(uty, build_val_expr(ins.src0, depth + 1u), pc, blk);
          CExpr* lo = builder->make_binary(CBIN_SHR, x, builder->make_const_int(n, uty, false, false, pc, blk), uty, pc, blk);
          CExpr* hi = builder->make_binary(CBIN_SHL, x2, builder->make_const_int(w - n, uty, false, false, pc, blk), uty, pc, blk);
          return builder->make_binary(CBIN_BIT_OR, lo, hi, uty, pc, blk);
        }
        const char* fn = (w == 32u) ? "__hex_ror32" : "__hex_ror64";
        CExpr* args[2] = {build_val_expr(ins.src0, depth + 1u), build_val_expr(ins.src1, depth + 1u)};
        return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), args, 2u, uty, pc, blk);
      }

      case OP_CLZ:
      case OP_RBIT:
      case OP_REV: {
        // Bit-count / bit-order ops have no C operator: name a helper per subop and width.
        const bool w32 = (ins.width == 32u);
        const char* fn = nullptr;
        if (ins.op == OP_CLZ) {
          if (ins.subop == BITOP_CLS) fn = w32 ? "__hex_cls32" : "__hex_cls64";
          else fn = w32 ? "__hex_clz32" : "__hex_clz64";
        } else if (ins.op == OP_RBIT) {
          fn = w32 ? "__hex_rbit32" : "__hex_rbit64";
        } else if (ins.subop == BITOP_REV16) {
          fn = w32 ? "__hex_rev16_32" : "__hex_rev16_64";
        } else if (ins.subop == BITOP_REV32) {
          fn = "__hex_rev32_64";
        } else {
          fn = w32 ? "__hex_rev32" : "__hex_rev64";
        }
        CExpr* args[1] = {build_val_expr(ins.src0, depth + 1u)};
        return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), args, 1u,
                                  CType::u(w32 ? 32u : 64u), pc, blk);
      }

      case OP_EXTR: {
        // EXTR rd, rn, rm, #lsb == (rm >> lsb) | (rn << (w - lsb)); src0 = rn, src1 = rm.
        const uint8_t w = (ins.width == 32u) ? 32u : 64u;
        const CType uty = CType::u(w);
        const uint64_t lsb = ins.imm & (w - 1u);
        CExpr* lo_src = builder->make_cast(uty, build_val_expr(ins.src1, depth + 1u), pc, blk);
        if (lsb == 0u) return lo_src;
        CExpr* hi_src = builder->make_cast(uty, build_val_expr(ins.src0, depth + 1u), pc, blk);
        CExpr* lo = builder->make_binary(CBIN_SHR, lo_src, builder->make_const_int(lsb, uty, false, false, pc, blk), uty, pc, blk);
        CExpr* hi = builder->make_binary(CBIN_SHL, hi_src, builder->make_const_int(w - lsb, uty, false, false, pc, blk), uty, pc, blk);
        return builder->make_binary(CBIN_BIT_OR, lo, hi, uty, pc, blk);
      }

      case OP_BFM: {
        // BFM (BFI / BFXIL) merges a bit field into the old destination value:
        // src0 = old rd, src1 = rn, imm = (immr << 8) | imms.
        const uint8_t w = (ins.width == 32u) ? 32u : 64u;
        const CType uty = CType::u(w);
        const char* fn = (w == 32u) ? "__hex_bfm32" : "__hex_bfm64";
        CExpr* args[4] = {build_val_expr(ins.src0, depth + 1u), build_val_expr(ins.src1, depth + 1u),
                          builder->make_const_int((ins.imm >> 8u) & 0xFFu, CType::u(32u), false, false, pc, blk),
                          builder->make_const_int(ins.imm & 0xFFu, CType::u(32u), false, false, pc, blk)};
        return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), args, 4u, uty, pc, blk);
      }

      case OP_FP_ABS:
      case OP_FP_SQRT: {
        const bool f32 = (ins.width == 32u);
        const char* fn = (ins.op == OP_FP_ABS) ? (f32 ? "fabsf" : "fabs") : (f32 ? "sqrtf" : "sqrt");
        CExpr* args[1] = {build_val_expr(ins.src0, depth + 1u)};
        return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), args, 1u, ty, pc, blk);
      }

      case OP_FP_MADD:
      case OP_FP_MSUB: {
        // Fused ops: src0 = n, src1 = m, src2 = a.
        //   FMADD  = fma(n, m, a)     FMSUB  = fma(-n, m, a)
        //   FNMADD = fma(-n, m, -a)   FNMSUB = fma(n, m, -a)
        const bool f32 = (ins.width == 32u);
        const char* fn = f32 ? "fmaf" : "fma";
        const bool neg_n = (ins.subop == FP_MSUB || ins.subop == FP_NMADD);
        const bool neg_a = (ins.subop == FP_NMADD || ins.subop == FP_NMSUB);
        CExpr* n = build_val_expr(ins.src0, depth + 1u);
        CExpr* a = build_val_expr(ins.src2, depth + 1u);
        if (neg_n) n = builder->make_unary(CUN_NEG, n, ty, pc, blk);
        if (neg_a) a = builder->make_unary(CUN_NEG, a, ty, pc, blk);
        CExpr* args[3] = {n, build_val_expr(ins.src1, depth + 1u), a};
        return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), args, 3u, ty, pc, blk);
      }

      case OP_CALL:
      case OP_ICALL:
      case OP_TAILCALL:
        return build_call_expr(idx, depth + 1u);

      default:
        if (unhandled_op_count) ++*unhandled_op_count;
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
    const bool is_ptr = v && (v->type.ptr_depth > 0u || v->type.kind == CTYPE_PTR);
    if (v && !(is_ptr && w == 64u)) {
      v = lctx.integer_register_bits(v, pc, blk_id);
      if (v && w < 64u && (v->kind != CEXPR_VAR || v->type.width_bits != w)) {
        v = lctx.required_cast(CType::u(w), v, pc, blk_id);
      }
    }
    CExpr* z = lctx.builder->make_const_int(0ULL, CType::u(w), false, false, pc, blk_id);
    return lctx.builder->make_compare(term.cond != 0u ? CCMP_NE : CCMP_EQ, v, z, pc, blk_id);
  }
  if (term.op == TERM_COND_BIT) {
    CExpr* v = lctx.build_val_expr(term.val, 0u);
    const uint8_t w = term.width ? term.width : 64u;
    const CType uty = CType::u(w);
    v = lctx.integer_register_bits(v, pc, blk_id);
    if (v && (v->kind != CEXPR_VAR || !v->type.equals(uty))) {
      v = lctx.required_cast(uty, v, pc, blk_id);
    }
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
    if (ins.reg_class == REG_CLASS_MEM || ins.reg_class == REG_CLASS_FLAGS) continue;
    const bool multi_use = use_counts[i] > 1u;
    const bool side_eff = ir_op_has_side_effect(ins.op);
    const bool is_user_renamed =
        (ins.var_idx >= 0 && static_cast<uint32_t>(ins.var_idx) < name_table.var_count &&
         (name_table.vars[ins.var_idx].renamed_by_user != 0u ||
          name_table.vars[ins.var_idx].named_by_til != 0u));
    // Naming is not a prerequisite for a real SSA definition. In particular,
    // an inlined load/call with several users must not be evaluated repeatedly.
    if (multi_use || (side_eff && (ins.var_idx >= 0 || use_counts[i] > 0u)) || is_user_renamed) {
      materialized[i] = 1u;
    }
  }

  // PHI incoming values become named variables so that the out-of-SSA copies
  // (Stage 4b) read a variable, not a re-evaluated expression.
  auto phi_copyable = [&](const IrInst& ins) -> bool {
    return ins.dead == 0u && ins.op == OP_PHI && ins.block < input.block_count &&
           ins.reg_class != REG_CLASS_MEM && ins.reg_class != REG_CLASS_FLAGS &&
           ins.reg_class != REG_CLASS_SP;
  };
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (!phi_copyable(ins) || !input.phi_args) continue;
    for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
      const uint32_t p = ins.phi_off + k;
      if (p >= input.phi_arg_count) break;
      const uint32_t v = follow_copies(input.insts, inst_count, input.phi_args[p].val);
      if (v == kNoVal || v >= inst_count || v == i) continue;
      const IrInst& vi = input.insts[v];
      if (vi.dead != 0u || !ir_op_produces_value(vi.op) ||
          vi.reg_class == REG_CLASS_MEM || vi.reg_class == REG_CLASS_FLAGS) continue;
      if (vi.op == OP_CONST || vi.op == OP_ADDR_GLOBAL || vi.op == OP_COPY) continue;
      materialized[v] = 1u;
    }
  }

  // Cut long straight-line expression chains at actual SSA definitions,
  // rather than inventing an undeclared variable at the recursion limit.
  // Earlier definitions are processed in emission order. PHIs are already
  // materialized; unusual forward dependencies still go through validation.
  uint8_t* expr_depth = hex::arena_alloc_zeroed<uint8_t>(arena, inst_count > 0u ? inst_count : 1u);
  if (!expr_depth) {
    res.arena_oom = true;
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }
  static constexpr uint8_t kMaterializeDepth = 12u;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || materialized[i] != 0u || !ir_op_produces_value(ins.op) ||
        ins.op == OP_CONST || ins.op == OP_ADDR_GLOBAL || ins.op == OP_COPY ||
        ins.reg_class == REG_CLASS_FLAGS || ins.reg_class == REG_CLASS_MEM ||
        ins.block >= input.block_count) continue;
    uint8_t max_depth = 0u;
    auto observe = [&](uint32_t raw_id) {
      const uint32_t v = follow_copies(input.insts, inst_count, raw_id);
      if (v < i && materialized[v] == 0u && expr_depth[v] > max_depth) max_depth = expr_depth[v];
    };
    observe(ins.src0);
    observe(ins.src1);
    observe(ins.src2);
    if (select_cmps[i].op != CMP_NONE && select_cmps[i].is_const == 0u) {
      observe(select_cmps[i].lhs);
      observe(select_cmps[i].rhs);
    }
    if (magic_divs[i].matched != 0u && magic_divs[i].is_modulo != 0u) observe(magic_divs[i].dividend);
    expr_depth[i] = static_cast<uint8_t>(max_depth + 1u);
    if (expr_depth[i] >= kMaterializeDepth) materialized[i] = 1u;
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
  uint64_t frame_size = 0u;  // > 0: escaped frame modelled as `uint8_t stack_frame[frame_size]`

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
          // Callee-saved spills/reloads are not program state (see Stage 4).
          if (is_st && ins.op == OP_MEM_STORE) {
            const uint32_t sv = follow_copies(input.insts, inst_count, ins.src1);
            if (sv != kNoVal && sv < inst_count && input.insts[sv].op == OP_CALLEE_SAVED) continue;
          }
          if (is_ld && use_counts[i] == 0u) continue;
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

      // The frame escapes (its address is passed or stored): model it as one
      // local byte array instead of turning the entry SP into a parameter.
      // Only when every SP-relative access stays below the entry SP (no
      // incoming stack arguments are read).
      if (!promote_sp) {
        int64_t min_off = 0;
        bool reads_incoming = false;
        for (uint32_t i = 0u; i < inst_count; ++i) {
          const IrInst& ins = input.insts[i];
          if (ins.dead != 0u) continue;
          if (has_sp_off[i] != 0u && sp_off[i] < min_off) min_off = sp_off[i];
          const bool mem = (ins.op == OP_LOAD || ins.op == OP_MEM_LOAD || ins.op == OP_ATOMIC_LOAD ||
                            ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE);
          if (mem) {
            const uint32_t a = follow_copies(input.insts, inst_count, ins.src0);
            if (a != kNoVal && a < inst_count && has_sp_off[a] != 0u && sp_off[a] >= 0) reads_incoming = true;
          }
        }
        if (!reads_incoming && min_off < 0 && min_off >= -(1LL << 20)) {
          frame_size = static_cast<uint64_t>((-min_off + 15) & ~static_cast<int64_t>(15));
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
  lctx.undeclared_ref_count = &res.undeclared_ref_count;
  lctx.unknown_arg_count = &res.unknown_arg_count;
  lctx.entry_sp_id = entry_sp_id;
  lctx.frame_size = frame_size;
  uint8_t* callee_in_used = hex::arena_alloc_zeroed<uint8_t>(arena, kSlotV0 + 32u);
  if (!callee_in_used) {
    res.arena_oom = true;
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }
  lctx.callee_in_used = callee_in_used;
  lctx.objc_c_syntax = config.objc_c_syntax || (input.user_ctx && input.user_ctx->objc_c_syntax);
  lctx.promote_sp = promote_sp;
  lctx.has_sp_off = has_sp_off;
  lctx.sp_off = sp_off;
  lctx.stack_slots = stack_slots;
  lctx.stack_slot_count = stack_slot_count;
  uint8_t* referenced_unnamed = hex::arena_alloc_zeroed<uint8_t>(arena, inst_count > 0u ? inst_count : 1u);
  if (!referenced_unnamed) {
    res.arena_oom = true;
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }
  lctx.referenced_unnamed = referenced_unnamed;

  StructurerBlock* sblocks = hex::arena_alloc_zeroed<StructurerBlock>(arena, input.block_count);
  uint32_t* blk_stmt_counts = hex::arena_alloc_zeroed<uint32_t>(arena, input.block_count);
  if (!sblocks || !blk_stmt_counts) {
    res.arena_oom = true;
    res.arena_bytes_used = arena.used() - arena_start;
    return res;
  }

  // Count upper bound of statements per block.
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.block >= input.block_count) continue;
    ++blk_stmt_counts[ins.block];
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
    if (ins.op == OP_MEM_STORE) {
      // Prologue spill of a callee-saved register (stp x29, x30 / x19..x28,
      // d8..d15): it preserves the caller's value and is not program logic.
      const uint32_t sv = follow_copies(input.insts, inst_count, ins.src1);
      if (sv != kNoVal && sv < inst_count && input.insts[sv].op == OP_CALLEE_SAVED) {
        continue;
      }
    }
    if (ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE) {
      const uint8_t bytes = ins.mem_bytes ? ins.mem_bytes : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
      const bool is_s = ((ins.mem_flags & IR_MEM_SIGNED) != 0u) || (ins.is_signed_hint != 0u);
      const bool is_fp = ((ins.mem_flags & IR_MEM_FP_SIMD) != 0u) || (ins.reg_class == REG_CLASS_VEC);
      CExpr* lhs = lctx.build_mem_lvalue(i, ins.src0, bytes, is_s, is_fp, ins.pc, b, 0u);
      CExpr* rhs = lctx.build_val_expr(ins.src1, 0u);
      stmt = builder.make_assign(lhs, rhs, CASSIGN_EQ, ins.pc, b);
    } else if (ins.op == OP_TAILCALL) {
      CExpr* call_e = lctx.build_call_expr(i, 0u);
      const bool void_fn = !(input.user_ctx && input.user_ctx->has_ret_type()) &&
                           config.ret_type.kind == CTYPE_VOID && config.ret_type.ptr_depth == 0u;
      if (void_fn) {
        // `return f(x);` is not valid in a void function: call, then return.
        CStmt* pair[2] = {builder.make_expr_stmt(call_e, ins.pc, b), builder.make_return(nullptr, ins.pc, b)};
        stmt = builder.make_block(pair, 2u, ins.pc, b);
      } else {
        stmt = builder.make_return(call_e, ins.pc, b);
      }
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

  // PHI copies are emitted only by the edge-aware Stage 4b below. Emitting
  // them here would clobber values before conditional branches and duplicate
  // assignments (including cyclic copies).
  
  const bool ret_is_void = !(input.user_ctx && input.user_ctx->has_ret_type()) &&
                           config.ret_type.kind == CTYPE_VOID && config.ret_type.ptr_depth == 0u;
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
    } else if (term.op == TERM_RET && term.val != kNoVal) {
      if (ret_is_void) {
        // The return type was decided as void: x0 at the RET is not a result.
        ++res.void_ret_value_drops;
      } else {
        sblocks[b].ret_expr = lctx.build_val_expr(term.val, 0u);
      }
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
  // Stage 4b: Out-of-SSA. Every PHI becomes assignments on its incoming edges.
  //   - Predecessor with one successor: copies go at the end of that block.
  //   - Predecessor with several successors (critical edge): the edge is split
  //     into a new block that holds the copies, so the branch condition and the
  //     other successors still see the old values.
  //   - Copies on one edge are a parallel copy. If an incoming value reads
  //     another PHI variable of the same batch, all values go through temps.
  // ---------------------------------------------------------------------------
  uint32_t total_blocks = input.block_count;
  struct PhiTemp {
    char name[24];
    uint16_t name_len;
    CType type;
  };
  PhiTemp* phi_temps = nullptr;
  uint32_t phi_temp_cap = 0u;
  {
    const uint32_t bc = input.block_count;
    uint8_t* blk_has_phi = hex::arena_alloc_zeroed<uint8_t>(arena, bc > 0u ? bc : 1u);
    if (!blk_has_phi) {
      res.arena_oom = true;
      res.arena_bytes_used = arena.used() - arena_start;
      return res;
    }
    uint32_t phi_total = 0u;
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (phi_copyable(input.insts[i])) {
        blk_has_phi[input.insts[i].block] = 1u;
        ++phi_total;
      }
    }
    // Index PHIs by destination block: avoid rescanning the entire SSA stream
    // for every CFG edge in a large function. Reverse insertion keeps SSA
    // definition order deterministic within each destination.
    uint32_t* phi_head = nullptr;
    uint32_t* phi_next = nullptr;
    uint32_t* pred_count = nullptr;
    uint32_t* seen = nullptr;
    if (phi_total > 0u) {
      phi_head = hex::arena_alloc_zeroed<uint32_t>(arena, bc);
      phi_next = hex::arena_alloc_zeroed<uint32_t>(arena, inst_count);
      pred_count = hex::arena_alloc_zeroed<uint32_t>(arena, bc);
      seen = hex::arena_alloc_zeroed<uint32_t>(arena, bc);
      if (!phi_head || !phi_next || !pred_count || !seen) {
        res.arena_oom = true;
        res.arena_bytes_used = arena.used() - arena_start;
        return res;
      }
      for (uint32_t b = 0u; b < bc; ++b) phi_head[b] = seen[b] = kNoVal;
      for (uint32_t i = inst_count; i > 0u;) {
        --i;
        if (!phi_copyable(input.insts[i])) continue;
        const uint32_t b = input.insts[i].block;
        phi_next[i] = phi_head[b];
        phi_head[b] = i;
      }
      for (uint32_t p = 0u; p < bc; ++p) {
        const StructurerBlock& sb = sblocks[p];
        auto add_pred = [&](int32_t target) {
          if (target < 0 || static_cast<uint32_t>(target) >= bc || !blk_has_phi[target]) return;
          if (seen[target] == p) return;  // duplicate switch cases, same predecessor
          seen[target] = p;
          ++pred_count[target];
        };
        if (sb.term_op == TERM_BR) {
          add_pred(sb.succ_true);
        } else if (sb.term_op == TERM_COND_FLAG || sb.term_op == TERM_COND_ZERO ||
                   sb.term_op == TERM_COND_BIT) {
          add_pred(sb.succ_true);
          add_pred(sb.succ_false);
        } else if (sb.term_op == TERM_SWITCH) {
          add_pred(sb.switch_default);
          for (uint32_t k = 0u; k < sb.switch_target_count; ++k) {
            add_pred(sb.switch_targets[k].target_block);
          }
        }
      }
      for (uint32_t b = 0u; b < bc; ++b) seen[b] = kNoVal;
    }

    // A missing or invalid incoming argument is not fixed by declaring
    // the PHI local. Validate every live PHI before emitting copies.
    for (uint32_t i = 0u; i < inst_count; ++i) {
      const IrInst& ph = input.insts[i];
      if (!phi_copyable(ph) || use_counts[i] == 0u) continue;
      if (!input.phi_args || ph.phi_cnt == 0u ||
          ph.phi_off > input.phi_arg_count ||
          ph.phi_cnt > input.phi_arg_count - ph.phi_off) {
        ++res.unassigned_phi_count;
        continue;
      }
      bool has_definition = false;
      uint32_t valid_pred_count = 0u;
      for (uint32_t k = 0u; k < ph.phi_cnt; ++k) {
        const PhiArg& arg = input.phi_args[ph.phi_off + k];
        const uint32_t v = follow_copies(input.insts, inst_count, arg.val);
        if (arg.pred_blk >= bc || v == kNoVal || v >= inst_count || input.insts[v].dead != 0u) {
          ++res.unassigned_phi_count;
          continue;
        }
        if (seen[arg.pred_blk] == i) {
          ++res.unassigned_phi_count;
          continue;
        }
        seen[arg.pred_blk] = i;
        const StructurerBlock& pred = sblocks[arg.pred_blk];
        bool is_edge = false;
        if (pred.term_op == TERM_BR) {
          is_edge = pred.succ_true == static_cast<int32_t>(ph.block);
        } else if (pred.term_op == TERM_COND_FLAG || pred.term_op == TERM_COND_ZERO ||
                   pred.term_op == TERM_COND_BIT) {
          is_edge = pred.succ_true == static_cast<int32_t>(ph.block) ||
                    pred.succ_false == static_cast<int32_t>(ph.block);
        } else if (pred.term_op == TERM_SWITCH) {
          is_edge = pred.switch_default == static_cast<int32_t>(ph.block);
          for (uint32_t t = 0u; t < pred.switch_target_count && !is_edge; ++t) {
            is_edge = pred.switch_targets[t].target_block == static_cast<int32_t>(ph.block);
          }
        }
        if (!is_edge) {
          ++res.unassigned_phi_count;
        } else {
          ++valid_pred_count;
          if (v != i) has_definition = true;
        }
      }
      if (!has_definition || valid_pred_count != pred_count[ph.block]) ++res.unassigned_phi_count;
    }

    // Count copies on edge p -> s.
    auto edge_copy_count = [&](uint32_t p, uint32_t s) -> uint32_t {
      uint32_t n = 0u;
      if (!input.phi_args || !phi_head) return 0u;
      for (uint32_t i = phi_head[s]; i != kNoVal; i = phi_next[i]) {
        const IrInst& ph = input.insts[i];
        for (uint32_t k = 0u; k < ph.phi_cnt; ++k) {
          const uint32_t a = ph.phi_off + k;
          if (a >= input.phi_arg_count) break;
          if (input.phi_args[a].pred_blk != p) continue;
          const uint32_t v = follow_copies(input.insts, inst_count, input.phi_args[a].val);
          if (v != kNoVal && v < inst_count && v != i) ++n;
          break;
        }
      }
      return n;
    };

    auto is_multi_succ = [&](const StructurerBlock& sb) -> bool {
      return sb.term_op == TERM_COND_FLAG || sb.term_op == TERM_COND_ZERO ||
             sb.term_op == TERM_COND_BIT || sb.term_op == TERM_SWITCH;
    };

    // Pass A: count split blocks.
    uint32_t split_needed = 0u;
    if (phi_total > 0u) {
      for (uint32_t p = 0u; p < bc; ++p) {
        const StructurerBlock& sb = sblocks[p];
        if (!is_multi_succ(sb)) continue;
        if (sb.term_op == TERM_SWITCH) {
          for (uint32_t t = 0u; t < sb.switch_target_count; ++t) {
            const int32_t tg = sb.switch_targets[t].target_block;
            if (tg >= 0 && static_cast<uint32_t>(tg) < bc && blk_has_phi[tg]) ++split_needed;
          }
          if (sb.switch_default >= 0 && static_cast<uint32_t>(sb.switch_default) < bc &&
              blk_has_phi[sb.switch_default]) {
            ++split_needed;
          }
        } else {
          if (sb.succ_true >= 0 && static_cast<uint32_t>(sb.succ_true) < bc && blk_has_phi[sb.succ_true]) ++split_needed;
          if (sb.succ_false >= 0 && sb.succ_false != sb.succ_true &&
              static_cast<uint32_t>(sb.succ_false) < bc && blk_has_phi[sb.succ_false]) {
            ++split_needed;
          }
        }
      }
    }

    if (phi_total > 0u) {
      StructurerBlock* nb = hex::arena_alloc_zeroed<StructurerBlock>(arena, bc + split_needed);
      phi_temp_cap = phi_total * 2u;
      phi_temps = hex::arena_alloc_zeroed<PhiTemp>(arena, phi_temp_cap);
      uint32_t* batch_dst = hex::arena_alloc_zeroed<uint32_t>(arena, phi_total);
      uint32_t* batch_val = hex::arena_alloc_zeroed<uint32_t>(arena, phi_total);
      if (!nb || !phi_temps || !batch_dst || !batch_val) {
        res.arena_oom = true;
        res.arena_bytes_used = arena.used() - arena_start;
        return res;
      }
      for (uint32_t b = 0u; b < bc; ++b) nb[b] = sblocks[b];
      sblocks = nb;

      // Does the inlined expression of value v read any batch destination
      // other than `self`? Materialized values are plain variables.
      auto reads_batch_dst = [&](auto&& self_fn, uint32_t v, uint32_t n, uint32_t self, uint32_t depth) -> bool {
        const uint32_t id = follow_copies(input.insts, inst_count, v);
        if (id == kNoVal || id >= inst_count) return false;
        for (uint32_t j = 0u; j < n; ++j) {
          if (batch_dst[j] == id && id != self) return true;
        }
        const IrInst& vi = input.insts[id];
        if (materialized[id] != 0u || vi.op == OP_CONST || vi.op == OP_ADDR_GLOBAL ||
            vi.op == OP_PARAM || vi.op == OP_CALLEE_SAVED || vi.op == OP_PHI) {
          return false;
        }
        if (depth >= kMaxExprBuildDepth) return true;  // conservative
        return self_fn(self_fn, vi.src0, n, self, depth + 1u) ||
               self_fn(self_fn, vi.src1, n, self, depth + 1u) ||
               self_fn(self_fn, vi.src2, n, self, depth + 1u);
      };

      // Build the copy statements for edge p -> s into a new array that starts
      // with `prefix` (prefix_count statements). Returns nullptr on OOM.
      auto build_edge_copies = [&](uint32_t p, uint32_t s, uint32_t stmt_blk, uint64_t pc,
                                   CStmt* const* prefix, uint32_t prefix_count,
                                   uint32_t* out_count) -> CStmt** {
        uint32_t n = 0u;
        for (uint32_t i = phi_head[s]; input.phi_args && i != kNoVal; i = phi_next[i]) {
          const IrInst& ph = input.insts[i];
          for (uint32_t k = 0u; k < ph.phi_cnt; ++k) {
            const uint32_t a = ph.phi_off + k;
            if (a >= input.phi_arg_count) break;
            if (input.phi_args[a].pred_blk != p) continue;
            const uint32_t v = follow_copies(input.insts, inst_count, input.phi_args[a].val);
            if (v != kNoVal && v < inst_count && v != i && n < phi_total) {
              batch_dst[n] = i;
              batch_val[n] = v;
              ++n;
            }
            break;
          }
        }
        bool conflict = false;
        for (uint32_t k = 0u; k < n && !conflict; ++k) {
          conflict = reads_batch_dst(reads_batch_dst, batch_val[k], n, batch_dst[k], 0u);
        }
        const uint32_t extra = conflict ? 2u * n : n;
        CStmt** arr = hex::arena_alloc_zeroed<CStmt*>(arena, prefix_count + extra + 1u);
        if (!arr) return nullptr;
        for (uint32_t k = 0u; k < prefix_count; ++k) arr[k] = prefix[k];
        uint32_t w = prefix_count;
        if (!conflict) {
          for (uint32_t k = 0u; k < n; ++k) {
            CExpr* lhs = lctx.make_var_for_inst(batch_dst[k], pc, stmt_blk);
            CExpr* rhs = lctx.build_val_expr(batch_val[k], 0u);
            arr[w++] = builder.make_assign(lhs, rhs, CASSIGN_EQ, pc, stmt_blk);
          }
        } else {
          uint32_t first_tmp = res.phi_temp_count;
          for (uint32_t k = 0u; k < n; ++k) {
            if (res.phi_temp_count >= phi_temp_cap) {
              ++res.unassigned_phi_count;
              continue;
            }
            PhiTemp& t = phi_temps[res.phi_temp_count++];
            const char* pre = "__phi_tmp";
            uint32_t len = 0u;
            while (pre[len] != '\0') { t.name[len] = pre[len]; ++len; }
            uint32_t num = res.phi_temp_count;
            char digits[12];
            uint32_t nd = 0u;
            do { digits[nd++] = static_cast<char>('0' + (num % 10u)); num /= 10u; } while (num != 0u && nd < 10u);
            while (nd > 0u && len + 1u < sizeof(t.name)) t.name[len++] = digits[--nd];
            t.name[len] = '\0';
            t.name_len = static_cast<uint16_t>(len);
            t.type = resolve_inst_ctype(builder, input.insts, inst_count, batch_dst[k], input.types, input.call_abi, false);
            CExpr* tv = builder.make_var(hex::StringView(t.name, t.name_len), t.type, pc, stmt_blk);
            arr[w++] = builder.make_assign(tv, lctx.build_val_expr(batch_val[k], 0u), CASSIGN_EQ, pc, stmt_blk);
          }
          for (uint32_t k = 0u; k < n && first_tmp + k < res.phi_temp_count; ++k) {
            const PhiTemp& t = phi_temps[first_tmp + k];
            CExpr* lhs = lctx.make_var_for_inst(batch_dst[k], pc, stmt_blk);
            CExpr* tv = builder.make_var(hex::StringView(t.name, t.name_len), t.type, pc, stmt_blk);
            arr[w++] = builder.make_assign(lhs, tv, CASSIGN_EQ, pc, stmt_blk);
          }
        }
        res.phi_copy_count += n;
        *out_count = w;
        return arr;
      };

      auto split_edge = [&](uint32_t p, uint32_t s) -> int32_t {
        if (total_blocks >= bc + split_needed) return -1;
        const uint32_t e = total_blocks++;
        StructurerBlock& eb = sblocks[e];
        eb = StructurerBlock{};
        eb.id = e;
        const uint64_t pc = sblocks[p].term_addr != 0ULL ? sblocks[p].term_addr : sblocks[p].addr;
        eb.addr = pc;
        eb.term_addr = pc;
        eb.term_op = TERM_BR;
        eb.succ_true = static_cast<int32_t>(s);
        uint32_t cnt = 0u;
        CStmt** arr = build_edge_copies(p, s, e, pc, nullptr, 0u, &cnt);
        if (!arr) return -2;
        eb.stmts = arr;
        eb.stmt_count = cnt;
        ++res.phi_split_edges;
        return static_cast<int32_t>(e);
      };

      bool oom = false;
      for (uint32_t p = 0u; p < bc && !oom; ++p) {
        StructurerBlock& sb = sblocks[p];
        if (sb.term_op == TERM_BR) {
          if (sb.succ_true < 0 || static_cast<uint32_t>(sb.succ_true) >= bc || !blk_has_phi[sb.succ_true]) continue;
          if (edge_copy_count(p, static_cast<uint32_t>(sb.succ_true)) == 0u) continue;
          const uint64_t pc = sb.term_addr != 0ULL ? sb.term_addr : sb.addr;
          uint32_t cnt = 0u;
          CStmt** arr = build_edge_copies(p, static_cast<uint32_t>(sb.succ_true), p, pc,
                                          sb.stmts, sb.stmt_count, &cnt);
          if (!arr) { oom = true; break; }
          sb.stmts = arr;
          sb.stmt_count = cnt;
        } else if (sb.term_op == TERM_SWITCH) {
          bool any = false;
          for (uint32_t t = 0u; t < sb.switch_target_count; ++t) {
            const int32_t tg = sb.switch_targets[t].target_block;
            if (tg >= 0 && static_cast<uint32_t>(tg) < bc && blk_has_phi[tg] &&
                edge_copy_count(p, static_cast<uint32_t>(tg)) > 0u) any = true;
          }
          if (sb.switch_default >= 0 && static_cast<uint32_t>(sb.switch_default) < bc &&
              blk_has_phi[sb.switch_default] && edge_copy_count(p, static_cast<uint32_t>(sb.switch_default)) > 0u) {
            any = true;
          }
          if (!any) continue;
          StructurerSwitchTarget* nt = hex::arena_alloc_zeroed<StructurerSwitchTarget>(
              arena, sb.switch_target_count > 0u ? sb.switch_target_count : 1u);
          if (!nt) { oom = true; break; }
          for (uint32_t t = 0u; t < sb.switch_target_count; ++t) {
            nt[t] = sb.switch_targets[t];
            const int32_t tg = nt[t].target_block;
            if (tg >= 0 && static_cast<uint32_t>(tg) < bc && blk_has_phi[tg] &&
                edge_copy_count(p, static_cast<uint32_t>(tg)) > 0u) {
              const int32_t e = split_edge(p, static_cast<uint32_t>(tg));
              if (e == -2) { oom = true; break; }
              if (e >= 0) nt[t].target_block = e; else ++res.unassigned_phi_count;
            }
          }
          if (oom) break;
          if (sb.switch_default >= 0 && static_cast<uint32_t>(sb.switch_default) < bc &&
              blk_has_phi[sb.switch_default] && edge_copy_count(p, static_cast<uint32_t>(sb.switch_default)) > 0u) {
            const int32_t e = split_edge(p, static_cast<uint32_t>(sb.switch_default));
            if (e == -2) { oom = true; break; }
            if (e >= 0) sblocks[p].switch_default = e; else ++res.unassigned_phi_count;
          }
          sblocks[p].switch_targets = nt;
        } else if (is_multi_succ(sb)) {
          const int32_t st = sb.succ_true;
          const int32_t sf = sb.succ_false;
          int32_t new_t = st;
          int32_t new_f = sf;
          if (st >= 0 && static_cast<uint32_t>(st) < bc && blk_has_phi[st] &&
              edge_copy_count(p, static_cast<uint32_t>(st)) > 0u) {
            const int32_t e = split_edge(p, static_cast<uint32_t>(st));
            if (e == -2) { oom = true; break; }
            if (e >= 0) new_t = e; else ++res.unassigned_phi_count;
            if (sf == st) new_f = new_t;
          }
          if (sf >= 0 && sf != st && static_cast<uint32_t>(sf) < bc && blk_has_phi[sf] &&
              edge_copy_count(p, static_cast<uint32_t>(sf)) > 0u) {
            const int32_t e = split_edge(p, static_cast<uint32_t>(sf));
            if (e == -2) { oom = true; break; }
            if (e >= 0) new_f = e; else ++res.unassigned_phi_count;
          }
          sblocks[p].succ_true = new_t;
          sblocks[p].succ_false = new_f;
        } else {
          // RET / TAILCALL / TRAP / NONE: no successors. A PHI argument that
          // names such a block as predecessor cannot be honoured.
          for (uint32_t i = 0u; i < inst_count; ++i) {
            const IrInst& ph = input.insts[i];
            if (!phi_copyable(ph) || !input.phi_args) continue;
            for (uint32_t k = 0u; k < ph.phi_cnt; ++k) {
              const uint32_t a = ph.phi_off + k;
              if (a < input.phi_arg_count && input.phi_args[a].pred_blk == p &&
                  input.phi_args[a].val != kNoVal) {
                ++res.unassigned_phi_count;
              }
            }
          }
        }
      }
      if (oom || builder.oom()) {
        res.arena_oom = true;
        res.arena_bytes_used = arena.used() - arena_start;
        return res;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Stage 5: Region-Based CFG Structuring
  // ---------------------------------------------------------------------------
  StructurerCfg scfg{};
  scfg.blocks = sblocks;
  scfg.block_count = total_blocks;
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
  uint32_t local_count = (promote_sp ? stack_slot_count : 0u) +
                         res.phi_temp_count + (frame_size != 0u ? 1u : 0u) + unnamed_local_count;
  for (uint32_t i = 0u; i < name_table.var_count; ++i) {
    const IrVarNameEntry& ve = name_table.vars[i];
    if (ve.kind == IR_VAR_PARAM || ve.kind == IR_VAR_SWIFT_SPECIAL) {
      if ((promote_sp || frame_size != 0u) && ve.inst_idx == entry_sp_id) continue;
      ++param_count;
    } else if (ve.kind == IR_VAR_LOCAL && ve.inst_idx < inst_count &&
               materialized[ve.inst_idx] != 0u) {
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
    if ((promote_sp || frame_size != 0u) && (ve.kind == IR_VAR_PARAM || ve.kind == IR_VAR_SWIFT_SPECIAL) &&
        idx == entry_sp_id) {
      continue;
    }
    const CType ty = upgrade_array_base_type(
        idx, resolve_inst_ctype(builder, input.insts, inst_count, idx, input.types, input.call_abi, false));
    const uint64_t pc = (idx < inst_count) ? input.insts[idx].pc : 0ULL;
    const uint32_t blk = (idx < inst_count) ? input.insts[idx].block : kNoVal;
    const hex::StringView nm(ve.final_name, ve.final_name_len);

    if (ve.kind == IR_VAR_PARAM || ve.kind == IR_VAR_SWIFT_SPECIAL) {
      params[pi++] = builder.make_decl(nm, ty, nullptr, {}, pc, blk, true);
    } else if (ve.kind == IR_VAR_LOCAL && idx < inst_count &&
               materialized[idx] != 0u) {
      locals[li++] = builder.make_decl(nm, ty, nullptr, {}, pc, blk, false);
    }
  }
  if (promote_sp && stack_slots) {
    for (uint32_t s = 0u; s < stack_slot_count; ++s) {
      const hex::StringView nm(stack_slots[s].name, stack_slots[s].name_len);
      locals[li++] = builder.make_decl(nm, stack_slots[s].type, nullptr, {}, 0ULL, input.entry_block, false);
    }
  }
  if (frame_size != 0u) {
    char fbuf[40];
    const char* pre = "stack_frame[";
    uint32_t n = 0u;
    while (pre[n] != '\0') { fbuf[n] = pre[n]; ++n; }
    char d[24]; uint32_t nd = 0u; uint64_t v = frame_size;
    do { d[nd++] = static_cast<char>('0' + (v % 10u)); v /= 10u; } while (v != 0u && nd < 20u);
    while (nd > 0u) fbuf[n++] = d[--nd];
    fbuf[n++] = ']';
    locals[li++] = builder.make_decl(builder.clone_str(hex::StringView(fbuf, n)), CType::u(8u), nullptr, {}, 0ULL,
                                     input.entry_block, false);
  }
  for (uint32_t t = 0u; t < res.phi_temp_count && phi_temps; ++t) {
    const hex::StringView nm(phi_temps[t].name, phi_temps[t].name_len);
    locals[li++] = builder.make_decl(nm, phi_temps[t].type, nullptr, {}, 0ULL, input.entry_block, false);
  }
  if (referenced_unnamed) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (referenced_unnamed[i] == 0u) continue;
      char ubuf[32];
      const uint32_t un = format_unique_temp_name(&name_table, i, ubuf, sizeof(ubuf));
      const CType uty = resolve_inst_ctype(builder, input.insts, inst_count, i, input.types, input.call_abi, false);
      locals[li++] = builder.make_decl(builder.clone_str(hex::StringView(ubuf, un)), uty, nullptr, {}, input.insts[i].pc, input.insts[i].block, false);
    }
  }

  // Keep argument positions: if a1..aN are missing below the highest used
  // GP argument register, add unused placeholders so a2 stays the 2nd param.
  {
    uint32_t max_gp = 0u;   // highest x-register index + 1 among params
    uint32_t have_mask = 0u;
    for (uint32_t i = 0u; i < name_table.var_count; ++i) {
      const IrVarNameEntry& ve = name_table.vars[i];
      if (ve.kind != IR_VAR_PARAM || ve.slot > kSlotX0 + 7u) continue;
      if ((promote_sp || frame_size != 0u) && ve.inst_idx == entry_sp_id) continue;
      const uint32_t r = ve.slot - kSlotX0;
      have_mask |= (1u << r);
      if (r + 1u > max_gp) max_gp = r + 1u;
    }
    uint32_t gaps = 0u;
    for (uint32_t r = 0u; r < max_gp; ++r) {
      if ((have_mask & (1u << r)) == 0u) ++gaps;
    }
    if (gaps > 0u) {
      CDecl* np = builder.alloc_zero<CDecl>(pi + gaps);
      if (!np) {
        res.arena_oom = true;
        res.arena_bytes_used = arena.used() - arena_start;
        return res;
      }
      uint32_t w = 0u;
      uint32_t next_existing = 0u;
      for (uint32_t r = 0u; r < max_gp; ++r) {
        if ((have_mask & (1u << r)) != 0u) {
          np[w++] = params[next_existing++];
        } else {
          char nb[8];
          nb[0] = 'a';
          nb[1] = static_cast<char>('1' + r);
          np[w++] = builder.make_decl(builder.clone_str(hex::StringView(nb, 2u)), CType::u(64u), nullptr, {},
                                      0ULL, input.entry_block, true);
        }
      }
      while (next_existing < pi) np[w++] = params[next_existing++];
      params = np;
      pi = w;
    }
  }

  // Entry values of callee-saved registers that the body reads as data.
  {
    uint32_t extra = 0u;
    for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) extra += callee_in_used[sl] != 0u ? 1u : 0u;
    if (extra > 0u) {
      CDecl* np = builder.alloc_zero<CDecl>(pi + extra);
      if (!np) {
        res.arena_oom = true;
        res.arena_bytes_used = arena.used() - arena_start;
        return res;
      }
      for (uint32_t k = 0u; k < pi; ++k) np[k] = params[k];
      uint32_t w = pi;
      for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) {
        if (callee_in_used[sl] == 0u) continue;
        char nb[16];
        uint32_t n = 0u;
        const bool vec = reg_slot_is_vec(sl);
        nb[n++] = 'i'; nb[n++] = 'n'; nb[n++] = '_'; nb[n++] = vec ? 'v' : 'x';
        uint32_t num = vec ? (sl - kSlotV0) : (sl - kSlotX0);
        if (num >= 10u) nb[n++] = static_cast<char>('0' + num / 10u);
        nb[n++] = static_cast<char>('0' + num % 10u);
        np[w++] = builder.make_decl(builder.clone_str(hex::StringView(nb, n)),
                                    vec ? CType::f(64u) : CType::u(64u), nullptr, {}, 0ULL, input.entry_block, true);
      }
      params = np;
      pi = w;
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
