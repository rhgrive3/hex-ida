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
  if (ins.op == OP_FP_MOV && ins.subop == FP_MOV_TO_GP) return CType::u(bits);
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

static inline bool call_is_indirect(const IrInst& ins) {
  return ins.op == OP_ICALL || (ins.op == OP_TAILCALL && ins.subop == 1u);
}

// Without a prototype the C call passes the instruction's inline x0..x2
// (x0..x1 for a tail call) unless the snapshot guess found more registers
// that the function set up for the call. Returns the guessed list or null.
static inline const uint32_t* guessed_call_args(const IrInst& ins, const SsaCallSite* site,
                                                uint32_t* out_n) {
  *out_n = 0u;
  if (!site || site->has_proto || site->guess_arg_count == 0u) return nullptr;
  const uint32_t first = call_is_indirect(ins) ? 1u : 0u;
  const uint32_t srcs[3] = {ins.src0, ins.src1, ins.src2};
  uint32_t inline_n = 0u;
  for (uint32_t s = first; s < 3u && srcs[s] != kNoVal; ++s) ++inline_n;
  if (site->guess_arg_count <= inline_n) return nullptr;
  *out_n = site->guess_arg_count < 8u ? site->guess_arg_count : 8u;
  return site->guess_arg_ids;
}

// Argument value ids the C call passes: the prototype's, or the guessed list.
static inline const uint32_t* call_site_arg_ids(const IrInst& ins, const SsaCallSite* site, uint32_t* out_n) {
  *out_n = 0u;
  if (!site) return nullptr;
  if (site->has_proto) {
    *out_n = site->arg_count < hex::abi::kMaxClassifierArgs ? site->arg_count : hex::abi::kMaxClassifierArgs;
    return site->arg_value_ids;
  }
  return guessed_call_args(ins, site, out_n);
}

// True when the value is, on some path, a register an earlier call left
// undefined (a full call clobber, directly or through PHIs). Bounded.
static bool value_is_call_clobbered(const IrInst* insts, uint32_t inst_count, const PhiArg* phi_args,
                                    uint32_t phi_arg_count, uint32_t root) {
  uint32_t stack[32];
  uint32_t sp = 0u, seen = 0u;
  if (root == kNoVal || root >= inst_count) return false;
  stack[sp++] = root;
  while (sp > 0u && seen < 64u) {
    const uint32_t v = stack[--sp];
    ++seen;
    const IrInst& x = insts[v];
    if (x.op == OP_COPY && x.src0 != kNoVal && x.src0 < inst_count && sp < 32u) { stack[sp++] = x.src0; continue; }
    if (x.op == OP_CALL_CLOBBER) {
      if (x.subop == CLOBBER_FULL) return true;
      continue;
    }
    if (x.op != OP_PHI || !phi_args) continue;
    for (uint32_t k = 0u; k < x.phi_cnt; ++k) {
      const uint32_t p = x.phi_off + k;
      if (p >= phi_arg_count) break;
      const uint32_t a = phi_args[p].val;
      if (a != kNoVal && a < inst_count && sp < 32u) stack[sp++] = a;
    }
  }
  return false;
}

static inline bool call_is_self(const IrInst& ins, uint64_t self_addr) {
  return self_addr != 0ULL && (ins.op == OP_CALL || (ins.op == OP_TAILCALL && ins.subop == 0u)) &&
         ins.imm == self_addr;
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

// Values that are moved as a whole 128-bit Q register (a 16-byte load or a
// Q-form MOVI whose every use is a 16-byte store). Set only while
// run_ir_c_backend lowers one function; the engine lowers one at a time.
static const uint8_t* g_vec128_wide = nullptr;
static uint32_t g_vec128_wide_count = 0u;

struct Vec128WideScope {
  Vec128WideScope(const uint8_t* m, uint32_t n) { g_vec128_wide = m; g_vec128_wide_count = n; }
  ~Vec128WideScope() { g_vec128_wide = nullptr; g_vec128_wide_count = 0u; }
};

static inline bool is_vec128_wide(uint32_t idx) {
  return g_vec128_wide != nullptr && idx < g_vec128_wide_count && g_vec128_wide[idx] != 0u;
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
  if (is_vec128_wide(idx)) return CType::u(128u);
  // Packed flags and the architectural W status are independent of data and memory widths.
  if (insts[idx].reg_class == REG_CLASS_FLAGS || insts[idx].slot == kSlotFlags ||
      (insts[idx].op == OP_ATOMIC_STORE && insts[idx].reg_class == REG_CLASS_GP)) {
    return CType::u(32u);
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
  // A Q-register (or other 16-byte) access moves all 128 bits.
  if (bytes == 16u) return CType::u(128u);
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
    case OP_EXCLUSIVE_CLEAR:
    case OP_CALL:
    case OP_TAILCALL:
    case OP_ICALL:
    case OP_SYS_INTRINSIC:
    case OP_PAC_INTRINSIC:
    case OP_TRAP:
      return true;
    default:
      return false;
  }
}

static inline bool ir_op_produces_value(const IrInst& ins) {
  switch (ins.op) {
    case OP_ATOMIC_LOAD:
    case OP_ATOMIC_STORE:
      return ins.reg_class == REG_CLASS_GP;
    case OP_NOP:
    case OP_MEM_STORE:
    case OP_EXCLUSIVE_CLEAR:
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

// Exclusive-monitor retry loops (see analyze_llsc_loops).
enum LlscRole : uint8_t { kLlscNone = 0u, kLlscLoad = 1u, kLlscStore = 2u };

static inline bool is_llsc_load_subop(uint8_t subop) {
  return subop == ATOMIC_LDXR || subop == ATOMIC_LDAXR;
}
static inline bool is_llsc_store_subop(uint8_t subop) {
  return subop == ATOMIC_STXR || subop == ATOMIC_STLXR;
}
// Any exclusive access that needs the monitor, including the pair forms.
static inline bool is_exclusive_access(const IrInst& ins) {
  if (ins.op == OP_ATOMIC_LOAD) {
    return ins.subop == ATOMIC_LDXR || ins.subop == ATOMIC_LDAXR ||
           ins.subop == ATOMIC_LDXP || ins.subop == ATOMIC_LDAXP;
  }
  if (ins.op == OP_ATOMIC_STORE) {
    return ins.subop == ATOMIC_STXR || ins.subop == ATOMIC_STLXR ||
           ins.subop == ATOMIC_STXP || ins.subop == ATOMIC_STLXP;
  }
  return false;
}

static inline uint32_t format_llsc_old_name(uint32_t load_idx, char* dst, uint32_t cap) {
  const char* pre = "llsc_old";
  uint32_t n = 0u;
  while (pre[n] != '\0' && n + 1u < cap) { dst[n] = pre[n]; ++n; }
  char d[12];
  uint32_t nd = 0u;
  uint32_t v = load_idx;
  do { d[nd++] = static_cast<char>('0' + (v % 10u)); v /= 10u; } while (v != 0u && nd < 11u);
  while (nd > 0u && n + 1u < cap) dst[n++] = d[--nd];
  dst[n] = '\0';
  return n;
}

struct LoweringCtx {
  CAstBuilder* builder = nullptr;
  const IrInst* insts = nullptr;
  uint32_t inst_count = 0u;
  const PhiArg* phi_args = nullptr;
  uint32_t phi_arg_count = 0u;
  uint64_t self_addr = 0ULL;  // entry address: a direct call to it is a self call
  const FoldedCmp* select_cmps = nullptr;
  const PtrAccessInfo* ptr_accesses = nullptr;
  const MagicDivMatch* magic_divs = nullptr;
  const IrNameTable* name_table = nullptr;
  const hex::decompiler::UserDecompileContext* user_ctx = nullptr;
  const LoweredCallInfo* lowered_calls = nullptr;
  uint32_t lowered_call_count = 0u;
  const uint8_t* materialized = nullptr;
  // pair_ret128[call] != 0: a call without a prototype whose second return
  // register (x1) is read afterwards. AAPCS64 returns a 128-bit integer in
  // x0:x1, so the call is lowered as `ret128_<id> = f(...)` with x0 the low
  // and x1 the high 64 bits.
  const uint8_t* pair_ret128 = nullptr;
  // llsc_role[i]: kLlscNone, kLlscLoad (an LDXR/LDAXR that opens a recognized
  // retry loop) or kLlscStore (the STXR/STLXR that closes it). See
  // analyze_llsc_loops().
  const uint8_t* llsc_role = nullptr;
  const IrTypeMap* types = nullptr;
  const SsaCallAbiTable* call_abi = nullptr;
  uint32_t* partial_call_count = nullptr;
  uint32_t* guessed_call_count = nullptr;
  // Fail-closed validation counters (see IrCBackendResult validate counters).
  uint32_t* unhandled_op_count = nullptr;     // IR op with no C lowering
  uint32_t* undeclared_ref_count = nullptr;   // reference to a variable that has no declaration
  uint32_t* unknown_arg_count = nullptr;      // call argument printed as "?"
  bool* uses_arm64_fp_to_int = nullptr;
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
    char name[32];
    uint16_t name_len;
  };
  const PromotedStackSlot* stack_slots = nullptr;
  uint32_t stack_slot_count = 0u;
  uint8_t* referenced_unnamed = nullptr;
  const CType* upgraded_var_types = nullptr;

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
    const CType ty = (upgraded_var_types && upgraded_var_types[idx].kind != CTYPE_UNKNOWN)
                         ? upgraded_var_types[idx]
                         : resolve_inst_ctype(*builder, insts, inst_count, idx, types, call_abi, false);
    if (name_table) {
      const IrVarNameEntry* ve = name_table->find_var_by_inst(idx);
      if (ve && ve->final_name_len > 0u) {
        bool declared = false;
        if (ve->kind == IR_VAR_PARAM || ve->kind == IR_VAR_SWIFT_SPECIAL) {
          declared = !((promote_sp || frame_size != 0u) && idx == entry_sp_id);
        } else if (ve->kind == IR_VAR_LOCAL) {
          declared = (materialized != nullptr && materialized[idx] != 0u &&
                      insts[idx].dead == 0u &&
                      // Materialized FLAGS PHIs are declared like other PHI locals.
                      !(insts[idx].reg_class == REG_CLASS_FLAGS && insts[idx].op != OP_PHI) &&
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

  // MOVI: the immediate is replicated into every element of the arrangement;
  // a 64-bit (D) form clears the upper half of the Q register.
  static void movi_value(const IrInst& ins, uint64_t* lo, uint64_t* hi) {
    uint64_t v = ins.imm;
    switch (ins.vec_arrangement) {
      case ARR_8B: case ARR_16B: v &= 0xFFull; v |= v << 8; v |= v << 16; v |= v << 32; break;
      case ARR_4H: case ARR_8H: v &= 0xFFFFull; v |= v << 16; v |= v << 32; break;
      case ARR_2S: case ARR_4S: v &= 0xFFFFFFFFull; v |= v << 32; break;
      default: break;
    }
    *lo = v;
    *hi = (ins.width == 128u) ? v : 0u;
  }

  CExpr* build_movi_const(uint32_t idx, const CType& ty, uint64_t pc, uint32_t blk) const {
    const IrInst& ins = insts[idx];
    switch (ins.vec_arrangement) {
      case ARR_8B: case ARR_16B: case ARR_4H: case ARR_8H:
      case ARR_2S: case ARR_4S: case ARR_1D: case ARR_2D: break;
      default: return nullptr;
    }
    uint64_t lo = 0u, hi = 0u;
    movi_value(ins, &lo, &hi);
    if (is_vec128_wide(idx)) {
      const CType u128 = CType::u(128u);
      CExpr* lo_e = builder->make_const_int(lo, CType::u(64u), false, true, pc, blk);
      if (hi == 0u) return builder->make_cast(u128, lo_e, pc, blk);
      CExpr* hi_e = builder->make_cast(u128, builder->make_const_int(hi, CType::u(64u), false, true, pc, blk), pc, blk);
      hi_e->flags |= kCExprFlagKeepCast;
      CExpr* sh = builder->make_binary(CBIN_SHL, hi_e, builder->make_const_int(64u, CType::u(32u), false, false, pc, blk), u128, pc, blk);
      return builder->make_binary(CBIN_BIT_OR, sh, lo_e, u128, pc, blk);
    }
    // Scalar readers see the low lane.
    if (ty.ptr_depth == 0u && ty.kind == CTYPE_FLOAT) {
      if (ty.width_bits == 32u) return builder->make_const_float_bits(lo & 0xFFFFFFFFull, true, pc, blk);
      if (ty.width_bits == 64u) return builder->make_const_float_bits(lo, false, pc, blk);
      return nullptr;
    }
    if (ty.ptr_depth == 0u && (ty.kind == CTYPE_UINT || ty.kind == CTYPE_INT)) {
      const uint32_t w = ty.width_bits;
      if (w == 128u && hi != 0u) return nullptr;
      const uint64_t m = (w >= 64u) ? lo : (lo & ((1ull << w) - 1u));
      return builder->make_const_int(m, ty, false, true, pc, blk);
    }
    return nullptr;
  }

  // A W-register (32-bit) ADD / SUB / MUL / AND / OR / XOR computes modulo
  // 2^32. When an operand's C type is a wider integer (a 64-bit value read
  // through its W view), C computes in 64 bits: truncate the result, or a
  // wider reader of it sees the high bits. The low 32 bits of these
  // operations do not depend on the operands' high bits.
  CExpr* narrow_w_result(const IrInst& ins, CExpr* e) const {
    if (!e || ins.reg_class != REG_CLASS_GP || ins.width != 32u || !e->lhs || !e->rhs) return e;
    auto wide = [](const CType& t) {
      return t.ptr_depth == 0u && (t.kind == CTYPE_INT || t.kind == CTYPE_UINT) && t.width_bits > 32u;
    };
    if (!wide(e->lhs->type) && !wide(e->rhs->type)) return e;
    const CType rt = (e->type.ptr_depth == 0u && (e->type.kind == CTYPE_INT || e->type.kind == CTYPE_UINT) &&
                      e->type.width_bits == 32u)
                         ? e->type
                         : CType::u(32u);
    CExpr* c = builder->make_cast(rt, e, ins.pc, ins.block);
    if (c) c->flags |= kCExprFlagKeepCast;
    return c;
  }

  static bool ptr_needs_cast(const CType& pt, const CType& elem_ty) {
    if (pt.ptr_depth != 1u) return true;
    const CTypeKind pk = pt.kind;
    if (pk == CTYPE_VOID || pk == CTYPE_UNKNOWN || pk == CTYPE_PTR ||
        pk == CTYPE_STRUCT || pk == CTYPE_ARRAY) {
      return true;
    }
    const bool scalar = (pk == CTYPE_INT || pk == CTYPE_UINT || pk == CTYPE_FLOAT || pk == CTYPE_BOOL);
    if (scalar && (pt.width_bits != elem_ty.width_bits || pk != elem_ty.kind)) {
      return true;
    }
    return false;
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
        const bool base_is_ptr = base && (base->type.kind == CTYPE_PTR || base->type.ptr_depth > 0u);
        const bool exact_scale = (pa.scale == 0u || pa.scale == static_cast<uint32_t>(mem_bytes));
        const IrVarNameEntry* base_ve = name_table ? name_table->find_var_by_inst(pa.base_val) : nullptr;
        const bool user_named_exact =
            (!base_is_ptr && exact_scale && base_ve != nullptr && base_ve->renamed_by_user != 0u);
        const bool scale_matches =
            user_named_exact ||
            (base_is_ptr && base->type.ptr_depth == 1u && base->type.kind != CTYPE_VOID &&
             base->type.width_bits == elem_ty.width_bits && exact_scale);
        if (scale_matches) {
          return builder->make_index(base, idx, elem_ty, pc, blk);
        }
        const CType uptr_ty = CType::custom(hex::StringView("uintptr_t", 9u), 64u);
        CExpr* base_uptr = builder->make_cast(uptr_ty, base, pc, blk);
        CExpr* off = idx;
        if (pa.scale > 1u) {
          off = builder->make_binary(
              CBIN_MUL, idx,
              builder->make_const_int(pa.scale, CType::u(64u), false, false, pc, blk),
              CType::u(64u), pc, blk);
        }
        CExpr* addr_expr = builder->make_binary(CBIN_ADD, base_uptr, off, uptr_ty, pc, blk);
        CExpr* typed_ptr = builder->make_cast(CType::ptr_to(elem_ty), addr_expr, pc, blk);
        return builder->make_deref(typed_ptr, elem_ty, pc, blk);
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
    if (ptr && ptr_needs_cast(ptr->type, elem_ty)) {
      ptr = builder->make_cast(CType::ptr_to(elem_ty), ptr, pc, blk);
    }
    return builder->make_deref(ptr, elem_ty, pc, blk);
  }

  CExpr* build_atomic_access(uint32_t idx, uint32_t depth) const {
    const IrInst& ins = insts[idx];
    const uint64_t pc = ins.pc;
    const uint32_t blk = ins.block;
    const uint8_t bytes = ins.mem_bytes;
    const CType elem_ty = ctype_for_mem_bytes(bytes, false, false);
    CExpr* ptr = build_val_expr(ins.src0, depth + 1u);
    const bool load = ins.op == OP_ATOMIC_LOAD;
    if (load && ins.imm != 0ULL) {
      // The second exclusive-pair result is based at base + element bytes.
      // Do not pass this through struct/array recovery or scale it by T.
      const CType byte_ptr = CType::ptr_to(CType::u(8u));
      ptr = builder->make_binary(
          CBIN_ADD, builder->make_cast(byte_ptr, ptr, pc, blk),
          builder->make_const_int(ins.imm, CType::u(64u), false, false, pc, blk),
          byte_ptr, pc, blk);
    }
    ptr = builder->make_cast(CType::ptr_to(elem_ty), ptr, pc, blk);

    if (ins.subop == ATOMIC_LDAR || ins.subop == ATOMIC_STLR) {
      CExpr* args[3] = {ptr, nullptr, nullptr};
      // RCsc LDAR must not become RCpc LDAPR on ARM targets with LRCPC.
      // SC C builtins can strengthen ordering on other targets; this is
      // a conservative projection, not an identical portable memory model.
      const hex::StringView order((load && (ins.mem_flags & IR_MEM_ACQUIRE) == 0u)
                                     ? "__ATOMIC_RELAXED" : "__ATOMIC_SEQ_CST", 16u);
      if (load) {
        args[1] = builder->make_var(order, CType::u(32u), pc, blk);
        return builder->make_call(hex::StringView("__atomic_load_n", 15u), args, 2u, elem_ty, pc, blk);
      }
      args[1] = builder->make_cast(elem_ty, build_val_expr(ins.src1, depth + 1u), pc, blk);
      args[2] = builder->make_var(order, CType::u(32u), pc, blk);
      return builder->make_call(hex::StringView("__atomic_store_n", 16u), args, 3u, CType::void_t(), pc, blk);
    }

    if (llsc_role != nullptr && llsc_role[idx] != kLlscNone) {
      // A recognized LL/SC retry loop (analyze_llsc_loops): the exclusive
      // load is an atomic load that also snapshots the expected value, and
      // the exclusive store is a weak compare-and-swap against that
      // snapshot. A failed store-exclusive and a failed (spurious) weak CAS
      // both report status 1 and retry through the original loop edge.
      const bool acquire = load && (ins.subop == ATOMIC_LDAXR || (ins.mem_flags & IR_MEM_ACQUIRE) != 0u);
      const bool release = !load && (ins.subop == ATOMIC_STLXR || (ins.mem_flags & IR_MEM_RELEASE) != 0u);
      if (load) {
        CExpr* args[2] = {ptr, builder->make_var(hex::StringView(acquire ? "__ATOMIC_ACQUIRE" : "__ATOMIC_RELAXED", 16u),
                                                 CType::u(32u), pc, blk)};
        return builder->make_call(hex::StringView("__atomic_load_n", 15u), args, 2u, elem_ty, pc, blk);
      }
      char nb[24];
      const uint32_t nn = format_llsc_old_name(static_cast<uint32_t>(ins.imm), nb, sizeof(nb));
      CExpr* expected = builder->make_addr_of(
          builder->make_var(hex::StringView(nb, nn), elem_ty, pc, blk), pc, blk);
      CExpr* args[6] = {
          ptr, expected,
          builder->make_cast(elem_ty, build_val_expr(ins.src1, depth + 1u), pc, blk),
          builder->make_const_int(1u, CType::u(32u), false, false, pc, blk),
          builder->make_var(hex::StringView(release ? "__ATOMIC_RELEASE" : "__ATOMIC_RELAXED", 16u),
                            CType::u(32u), pc, blk),
          builder->make_var(hex::StringView("__ATOMIC_RELAXED", 16u), CType::u(32u), pc, blk)};
      CExpr* cas = builder->make_call(hex::StringView("__atomic_compare_exchange_n", 27u), args, 6u,
                                      CType::u(32u), pc, blk);
      return builder->make_unary(CUN_LOG_NOT, cas, CType::u(32u), pc, blk);
    }

    // Diagnostic pseudocode only. C atomics cannot model AArch64 exclusive
    // monitors. A pair's second result denotes a projection of the first
    // transaction, not another load; its address names the second byte lane.
    // Keep the decoder sub-op (including acquire/release), access size and
    // both store values. The validation gate rejects this as executable C.
    if (unhandled_op_count) ++*unhandled_op_count;
    const bool pair_load = ins.subop == ATOMIC_LDXP || ins.subop == ATOMIC_LDAXP;
    const bool pair_store = ins.subop == ATOMIC_STXP || ins.subop == ATOMIC_STLXP;
    // IDs denote static SSA provenance, not synthetic reservations. A load
    // establishes a candidate; it does not guarantee success even if the next
    // store uses the same address and width (external invalidation is possible).
    const uint32_t monitor = !load ? static_cast<uint32_t>(ins.imm)
                                 : (ins.imm != 0ULL ? ins.src1 : idx);
    // A preceding store-exclusive is action provenance, not proof of a
    // clear: mismatched LoadExcl/StoreExcl address or size can leave monitor
    // state architecturally unknown (Arm ARM B2.12.5).
    const bool cleared = !load && monitor < inst_count &&
                         insts[monitor].op == OP_EXCLUSIVE_CLEAR;
    // Known-cleared operations cannot succeed, but keep the store as an
    // explicit diagnostic effect (fault/status and monitor handling are ISA
    // semantics, not an ordinary assignment or a removable C expression).
    const char* name = load ? (pair_load ? (ins.imm != 0ULL ? "__hex_exclusive_pair_second"
                                                          : "__hex_exclusive_pair_load")
                                        : "__hex_exclusive_load")
                            : (cleared ? "__hex_exclusive_store_cleared"
                                       : (pair_store ? "__hex_exclusive_pair_store" : "__hex_exclusive_store"));
    CExpr* args[7] = {
        builder->make_const_int(ins.subop, CType::u(32u), false, false, pc, blk),
        builder->make_const_int(bytes, CType::u(32u), false, false, pc, blk),
        builder->make_const_int(ins.mem_flags, CType::u(32u), false, false, pc, blk),
        builder->make_const_int(monitor, CType::u(32u), false, false, pc, blk),
        ptr, nullptr, nullptr};
    uint32_t argc = 5u;
    if (!load) {
      args[argc++] = builder->make_cast(elem_ty, build_val_expr(ins.src1, depth + 1u), pc, blk);
      if (pair_store) args[argc++] = builder->make_cast(elem_ty, build_val_expr(ins.src2, depth + 1u), pc, blk);
    }
    // Stores return Ws even when the instruction discards it through WZR.
    return builder->make_call(hex::StringView(name, cstr_len_bounded(name, 32u)),
                              args, argc, load ? elem_ty : CType::u(32u), pc, blk);
  }

  static uint32_t format_ret128_name(uint32_t call_idx, char* dst, uint32_t cap) {
    const char* pre = "ret128_";
    uint32_t n = 0u;
    while (pre[n] != '\0' && n + 1u < cap) { dst[n] = pre[n]; ++n; }
    char d[12];
    uint32_t nd = 0u;
    uint32_t v = call_idx;
    do { d[nd++] = static_cast<char>('0' + (v % 10u)); v /= 10u; } while (v != 0u && nd < 11u);
    while (nd > 0u && n + 1u < cap) dst[n++] = d[--nd];
    return n;
  }

  CExpr* make_ret128_var(uint32_t call_idx, uint64_t pc, uint32_t blk) const {
    char nb[24];
    const uint32_t n = format_ret128_name(call_idx, nb, sizeof(nb));
    return builder->make_var(hex::StringView(nb, n), CType::u(128u), pc, blk);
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
      if ((!site || !site->has_proto) && guessed_call_count) {
        ++(*guessed_call_count);
      }
      uint32_t guess_n = 0u;
      const uint32_t* guess_ids = guessed_call_args(ins, site, &guess_n);
      const bool self_call = call_is_self(ins, self_addr);
      for (uint32_t a = 0u; guess_ids && a < guess_n && argc < hex::abi::kMaxClassifierArgs; ++a) {
        if (self_call && value_is_call_clobbered(insts, inst_count, phi_args, phi_arg_count, guess_ids[a])) {
          // The binary passes a register an earlier call left undefined;
          // the parameter list still needs a value. Any value refines it.
          arg_buf[argc++] = builder->make_const_int(0u, CType::u(64u), false, false, ins.pc, ins.block);
          continue;
        }
        arg_buf[argc++] = build_val_expr(guess_ids[a], depth + 1u);
      }
      const uint32_t inline_srcs[3] = {ins.src0, ins.src1, ins.src2};
      const uint32_t start_src = call_is_indirect(ins) ? 1u : 0u;
      for (uint32_t s = start_src; !guess_ids && s < 3u && argc < hex::abi::kMaxClassifierArgs; ++s) {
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

    if (call_is_indirect(ins) && ins.src0 != kNoVal && ins.src0 < inst_count) {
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

  // True when the value belongs to the architectural NZCV SSA slot.
  bool is_flags_value(uint32_t id) const {
    if (id == kNoVal || id >= inst_count) return true;
    const IrInst& f = insts[id];
    switch (f.op) {
      case OP_FLAG_ADD:
      case OP_FLAG_SUB:
      case OP_FLAG_TST:
      case OP_FP_CMP:
      case OP_FLAG_CCMP:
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

  // A condition is a predicate on a flags value, not C truthiness of
  // the value. The packed NZCV encoding is shared by FP, integer and PHI.
  CExpr* build_nzcv_condition(uint32_t raw_id, uint8_t cond, uint64_t pc,
                             uint32_t blk, uint32_t depth) const {
    const CType u32 = CType::u(32u);
    auto constant = [&](uint32_t v) {
      return builder->make_const_int(v, u32, false, false, pc, blk);
    };
    const uint8_t cc = cond & 15u;
    if (cc >= 14u) return constant(1u);
    const uint32_t id = follow_copies(insts, inst_count, raw_id);
    if (id == kNoVal || !is_flags_value(id) || depth >= kMaxExprBuildDepth ||
        insts[id].op == OP_PARAM || insts[id].op == OP_CALLEE_SAVED ||
        insts[id].op == OP_CALL_CLOBBER) {
      if (unhandled_op_count) ++*unhandled_op_count;
      return constant(0u);
    }
    // Bit i describes ConditionHolds(cc) for NZCV word i, for all 16
    // possible flags (including integer overflow and FP unordered).
    static constexpr uint32_t masks[] = {
      0xf0f0u, 0x0f0fu, 0xccccu, 0x3333u, 0xff00u, 0x00ffu, 0xaaaau,
      0x5555u, 0x0c0cu, 0xf3f3u, 0xaa55u, 0x55aau, 0x0a05u, 0xf5fau
    };
    CExpr* flags = build_val_expr(id, depth + 1u);
    CExpr* bit = builder->make_binary(CBIN_SHR, constant(masks[cc]), flags, u32, pc, blk);
    CExpr* low = builder->make_binary(CBIN_BIT_AND, bit, constant(1u), u32, pc, blk);
    return builder->make_compare(CCMP_NE, low, constant(0u), pc, blk);
  }

  CExpr* build_nzcv_rhs(const IrInst& ins, uint32_t depth) const {
    const uint64_t pc = ins.pc;
    const uint32_t blk = ins.block;
    const CType u32 = CType::u(32u);
    auto constant = [&](uint32_t v) {
      return builder->make_const_int(v, u32, false, false, pc, blk);
    };
    if (ins.src0 == kNoVal || ins.src0 >= inst_count ||
        ins.src1 == kNoVal || ins.src1 >= inst_count ||
        (ins.width != 32u && ins.width != 64u)) {
      if (unhandled_op_count) ++*unhandled_op_count;
      return constant(0u);
    }
    CExpr* a = build_val_expr(ins.src0, depth + 1u);
    CExpr* b = build_val_expr(ins.src1, depth + 1u);
    if (ins.op == OP_FP_CMP) {
      const CType fp = CType::f(ins.width);
      if (a && !a->type.equals(fp)) a = builder->make_cast(fp, a, pc, blk);
      if (b && !b->type.equals(fp)) b = builder->make_cast(fp, b, pc, blk);
      // Arm floating comparison: equal 0110, less 1000, greater 0010,
      // unordered 0011. Native comparison neither subtracts (infinity -
      // infinity is NaN) nor compares the integer representations of -0/+0.
      // FCMP and FCMPE share NZCV. The signaling bit stays in IR; this C
      // expression does not emulate FPCR trapping or expose FPSR exceptions.
      CExpr* ge_or_unordered = builder->make_ternary(
          builder->make_compare(CCMP_GT, a, b, pc, blk), constant(2u), constant(3u), u32, pc, blk);
      CExpr* ne = builder->make_ternary(
          builder->make_compare(CCMP_LT, a, b, pc, blk), constant(8u), ge_or_unordered, u32, pc, blk);
      return builder->make_ternary(
          builder->make_compare(CCMP_EQ, a, b, pc, blk), constant(6u), ne, u32, pc, blk);
    }
    const CType word = CType::u(ins.width);
    auto bin = [&](CBinaryOp op, CExpr* lhs, CExpr* rhs) {
      return builder->make_binary(op, lhs, rhs, word, pc, blk);
    };
    auto bits = [&](uint64_t v) {
      return builder->make_const_int(v, word, false, true, pc, blk);
    };
    auto flag = [&](CCmpOp cmp, CExpr* lhs, CExpr* rhs, uint32_t bit) {
      return builder->make_ternary(builder->make_compare(cmp, lhs, rhs, pc, blk),
                                   constant(bit), constant(0u), u32, pc, blk);
    };
    a = builder->make_cast(word, a, pc, blk);
    b = builder->make_cast(word, b, pc, blk);
    const bool add = ins.op == OP_FLAG_ADD;
    const bool tst = ins.op == OP_FLAG_TST;
    CExpr* value = bin(tst ? CBIN_BIT_AND : add ? CBIN_ADD : CBIN_SUB, a, b);
    CExpr* sign = bits(1ULL << (ins.width - 1u));
    CExpr* n = flag(CCMP_NE, bin(CBIN_BIT_AND, value, sign), bits(0u), 8u);
    CExpr* z = flag(CCMP_EQ, value, bits(0u), 4u);
    auto combine = [&](CExpr* lhs, CExpr* rhs) {
      return builder->make_binary(CBIN_BIT_OR, lhs, rhs, u32, pc, blk);
    };
    if (tst) return combine(n, z);
    CExpr* c = add ? flag(CCMP_LT, value, a, 2u) : flag(CCMP_GE, a, b, 2u);
    CExpr* ab = bin(CBIN_BIT_XOR, a, b);
    if (add) ab = builder->make_unary(CUN_BIT_NOT, ab, word, pc, blk);
    CExpr* overflow = bin(CBIN_BIT_AND, bin(CBIN_BIT_AND, ab, bin(CBIN_BIT_XOR, a, value)), sign);
    return combine(combine(n, z), combine(c, flag(CCMP_NE, overflow, bits(0u), 1u)));
  }

  CExpr* build_gp_input_for_fp(uint32_t raw_id, uint8_t read_bits, uint64_t pc,
                              uint32_t blk, uint32_t depth) const {
    CExpr* value = build_val_expr(raw_id, depth);
    const uint32_t id = follow_copies(insts, inst_count, raw_id);
    if (read_bits == 64u && id < inst_count &&
        insts[id].reg_class == REG_CLASS_GP && insts[id].width == 32u) {
      // A write to Wn zeros the upper half of Xn even if the result's
      // recovered C type happens to be signed.
      return builder->make_cast(CType::u(32u), value, pc, blk);
    }
    return value;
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
      // C picks signed or unsigned `%` from the operand type, so the
      // dividend must carry the signedness and width of the recovered
      // operation (an unsigned dividend would make a signed `%` unsigned).
      lhs = builder->make_cast(div_ty, lhs, pc, blk);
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
        const bool prefer_hex = !is_s && (ins.imm >= 0x1000ULL);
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
      case OP_SUB:
      case OP_MUL: {
        const auto op = ins.op == OP_ADD ? CBIN_ADD : (ins.op == OP_SUB ? CBIN_SUB : CBIN_MUL);
        CExpr* lhs = build_val_expr(ins.src0, depth + 1u);
        CExpr* rhs = build_val_expr(ins.src1, depth + 1u);
        auto is_int = [](const CType& t) {
          return t.ptr_depth == 0u && (t.kind == CTYPE_INT || t.kind == CTYPE_UINT);
        };
        if (ins.reg_class == REG_CLASS_GP && ins.width == 64u && lhs && rhs &&
            is_int(ty) && is_int(lhs->type) && is_int(rhs->type) &&
            (lhs->type.width_bits < 64u || rhs->type.width_bits < 64u)) {
          // C evaluates two narrow operands in their promoted type *before*
          // converting the result to the uint64_t context. Force 64-bit
          // arithmetic here, not a cast around its already-truncated result.
          auto widen = [&](CExpr* e, uint32_t id) -> CExpr* {
            const uint32_t value = follow_copies(insts, inst_count, id);
            if (e->type.kind == CTYPE_INT && value < inst_count &&
                insts[value].reg_class == REG_CLASS_GP && insts[value].width == 32u) {
              e = builder->make_cast(CType::u(32u), e, pc, blk);
            }
            return builder->make_cast(CType::u(64u), e, pc, blk);
          };
          return builder->make_binary(op, widen(lhs, ins.src0), widen(rhs, ins.src1), CType::u(64u), pc, blk);
        }
        return narrow_w_result(ins, builder->make_binary(op, lhs, rhs, ty, pc, blk));
      }
      case OP_UDIV: {
        // Unsigned division of the operation width, whatever C type the
        // operands were given (a signed operand would make `/` signed).
        const uint8_t bits =
            (ins.width == 8u || ins.width == 16u || ins.width == 32u || ins.width == 64u)
                ? ins.width
                : 64u;
        const CType uty = CType::u(bits);
        CExpr* lhs = builder->make_cast(uty, build_val_expr(ins.src0, depth + 1u), pc, blk);
        CExpr* rhs = builder->make_cast(uty, build_val_expr(ins.src1, depth + 1u), pc, blk);
        return builder->make_binary(CBIN_DIV, lhs, rhs, uty, pc, blk);
      }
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
        return narrow_w_result(ins, builder->make_binary(CBIN_BIT_AND, build_val_expr(ins.src0, depth + 1u),
                                                         build_val_expr(ins.src1, depth + 1u), ty, pc, blk));
      case OP_OR:
        return narrow_w_result(ins, builder->make_binary(CBIN_BIT_OR, build_val_expr(ins.src0, depth + 1u),
                                                         build_val_expr(ins.src1, depth + 1u), ty, pc, blk));
      case OP_XOR:
        return narrow_w_result(ins, builder->make_binary(CBIN_BIT_XOR, build_val_expr(ins.src0, depth + 1u),
                                                         build_val_expr(ins.src1, depth + 1u), ty, pc, blk));
      case OP_SHL:
      case OP_LSR:
      case OP_ASR: {
        const uint8_t bits =
            (ins.width == 8u || ins.width == 16u || ins.width == 32u || ins.width == 64u)
                ? ins.width
                : 64u;
        const CType uty = CType::u(bits);
        const bool arithmetic = ins.op == OP_ASR;
        const CType operand_ty = arithmetic ? CType::i(bits) : uty;
        // Enforce the operation's width and signedness independently of
        // inferred local types: left shifting signed or right shifting a
        // wider/signed operand does not model the corresponding A64 shift.
        CExpr* lhs = builder->make_cast(operand_ty, build_val_expr(ins.src0, depth + 1u), pc, blk);
        CExpr* rhs = build_val_expr(ins.src1, depth + 1u);
        CExpr* shifted = builder->make_binary(ins.op == OP_SHL ? CBIN_SHL : CBIN_SHR,
                                              lhs, rhs, operand_ty, pc, blk);
        // W writes clear the high 32 bits even if an X read uses the result.
        return arithmetic && bits < 64u ? builder->make_cast(uty, shifted, pc, blk) : shifted;
      }

      case OP_NEG:
      case OP_FP_NEG:
        return builder->make_unary(CUN_NEG, build_val_expr(ins.src0, depth + 1u), ty, pc, blk);

      case OP_NOT: {
        // ~x is evaluated in the promoted type of x: an X-register NOT of a value that
        // was typed as a 32-bit integer must widen first, or the high half is lost.
        CExpr* operand = build_val_expr(ins.src0, depth + 1u);
        if (ins.reg_class == REG_CLASS_GP && (ins.width == 32u || ins.width == 64u)) {
          operand = builder->make_cast(CType::u(ins.width), operand, pc, blk);
        }
        return builder->make_unary(CUN_BIT_NOT, operand, ty, pc, blk);
      }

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
      case OP_FP_SCVTF:
      case OP_FP_UCVTF: {
        const bool is_signed = ins.op == OP_FP_SCVTF;
        const uint8_t gp_bits = static_cast<uint8_t>(ins.imm);
        if ((gp_bits != 32u && gp_bits != 64u) ||
            (ins.width != 32u && ins.width != 64u)) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        CExpr* src = build_gp_input_for_fp(ins.src0, gp_bits, pc, blk, depth + 1u);
        // The opcode fixes the interpretation; type inference is only a hint.
        if (is_signed && gp_bits == 32u) {
          src = builder->make_cast(CType::u(32u), src, pc, blk);
        }
        src = builder->make_cast(is_signed ? CType::i(gp_bits) : CType::u(gp_bits), src, pc, blk);
        return builder->make_cast(CType::f(ins.width), src, pc, blk);
      }

      case OP_FP_CVT:
        if ((ins.imm == 32u || ins.imm == 64u) && (ins.width == 32u || ins.width == 64u)) {
          return builder->make_cast(CType::f(ins.width),
              builder->make_cast(CType::f(static_cast<uint8_t>(ins.imm)),
                                 build_val_expr(ins.src0, depth + 1u), pc, blk), pc, blk);
        }
        if (unhandled_op_count) ++*unhandled_op_count;
        return make_var_for_inst(idx, pc, blk);

      case OP_FP_FCVTZS:
      case OP_FP_FCVTZU: {
        if ((ins.imm != 32u && ins.imm != 64u) ||
            (ins.width != 32u && ins.width != 64u) || ins.subop > 4u) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        if (uses_arm64_fp_to_int) *uses_arm64_fp_to_int = true;
        const bool is_signed = ins.op == OP_FP_FCVTZS;
        CExpr* args[4] = {
            builder->make_cast(CType::f(static_cast<uint8_t>(ins.imm)),
                               build_val_expr(ins.src0, depth + 1u), pc, blk),
            builder->make_const_int(ins.width, CType::u(32u), false, false, pc, blk),
            builder->make_const_int(is_signed, CType::u(32u), false, false, pc, blk),
            builder->make_const_int(ins.subop, CType::u(32u), false, false, pc, blk),
        };
        const CType result_ty = is_signed ? CType::i(ins.width) : CType::u(ins.width);
        CExpr* call = builder->make_call(hex::StringView("__hex_a64_fp_to_int", 19u), args, 4u,
                                        CType::u(64u), pc, blk);
        return builder->make_cast(result_ty, call, pc, blk);
      }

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
        const uint8_t fp_bits = to_fp ? ins.width : static_cast<uint8_t>(ins.imm);
        if ((fp_bits != 32u && fp_bits != 64u) || fp_bits != ins.width) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        CExpr* src = to_fp ? build_gp_input_for_fp(ins.src0, fp_bits, pc, blk, depth + 1u)
                           : build_val_expr(ins.src0, depth + 1u);
        if (!src) return nullptr;
        if (!to_fp && src->type.ptr_depth == 0u && src->type.kind == CTYPE_FLOAT &&
            src->type.width_bits != fp_bits &&
            (src->type.width_bits == 32u || src->type.width_bits == 64u)) {
          // The register lane holds the other width's bits: a scalar FP
          // write of S zeroes bits 32..63 of D, and reading S of a D value
          // takes its low 32 bits. Move the source's own bits, then
          // zero-extend or truncate them; never convert the number.
          const uint32_t sb = src->type.width_bits;
          CExpr* bits = builder->make_bit_cast(CType::u(sb), builder->make_cast(CType::f(sb), src, pc, blk), pc, blk);
          CExpr* r = builder->make_cast(CType::u(fp_bits), bits, pc, blk);
          if (r) r->flags |= kCExprFlagKeepCast;
          return r;
        }
        const CType from = to_fp ? CType::u(fp_bits) : CType::f(fp_bits);
        const CType to = to_fp ? CType::f(fp_bits) : CType::u(fp_bits);
        return builder->make_bit_cast(to, builder->make_cast(from, src, pc, blk), pc, blk);
      }

      case OP_FLAG_ADD:
      case OP_FLAG_SUB:
      case OP_FLAG_TST:
      case OP_FP_CMP:
        return build_nzcv_rhs(ins, depth);

      case OP_SELECT:
      case OP_FP_SELECT: {
        CExpr* cond = nullptr;
        if (select_cmps && select_cmps[idx].op != CMP_NONE) {
          cond = build_folded_cmp_expr(select_cmps[idx], pc, blk, depth + 1u);
        }
        if (!cond) {
          const uint32_t cid = follow_copies(insts, inst_count, ins.src0);
          if (is_flags_value(cid)) {
            cond = build_nzcv_condition(cid, ins.subop, pc, blk, depth);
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

      case OP_ATOMIC_LOAD:
      case OP_ATOMIC_STORE:
        return build_atomic_access(idx, depth);

      case OP_FLAG_CCMP: {
        // CCMP / CCMN / FCCMP: cond(src0) ? nzcv(compare = src1) : #nzcv (src2).
        const CType u32 = CType::u(32u);
        const uint32_t prev = follow_copies(insts, inst_count, ins.src0);
        const uint32_t cmp = follow_copies(insts, inst_count, ins.src1);
        const uint32_t imm = follow_copies(insts, inst_count, ins.src2);
        if (!is_flags_value(prev) || !is_flags_value(cmp) || imm == kNoVal || imm >= inst_count ||
            insts[imm].op != OP_CONST) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return builder->make_const_int(0ULL, u32, false, false, pc, blk);
        }
        CExpr* cond = build_nzcv_condition(prev, ins.subop, pc, blk, depth + 1u);
        CExpr* hit = build_val_expr(cmp, depth + 1u);
        CExpr* miss = builder->make_const_int(insts[imm].imm & 15u, u32, false, false, pc, blk);
        return builder->make_ternary(cond, hit, miss, u32, pc, blk);
      }

      case OP_MULH: {
        // UMULH / SMULH: high 64 bits of the 128-bit product.
        const bool is_s = ins.subop == 2u;
        const CType wide = is_s ? CType::i(128u) : CType::u(128u);
        // Sign- or zero-extend from exactly 64 bits, whatever C type the operand has.
        const CType w64 = is_s ? CType::i(64u) : CType::u(64u);
        CExpr* a = builder->make_cast(wide, builder->make_cast(w64, build_val_expr(ins.src0, depth + 1u), pc, blk), pc, blk);
        CExpr* b = builder->make_cast(wide, builder->make_cast(w64, build_val_expr(ins.src1, depth + 1u), pc, blk), pc, blk);
        if (a && a->lhs) a->lhs->flags |= kCExprFlagKeepCast;
        if (b && b->lhs) b->lhs->flags |= kCExprFlagKeepCast;
        CExpr* prod = builder->make_binary(CBIN_MUL, a, b, wide, pc, blk);
        CExpr* hi = builder->make_binary(CBIN_SHR, prod,
                                         builder->make_const_int(64u, CType::u(32u), false, false, pc, blk),
                                         wide, pc, blk);
        return builder->make_cast(CType::u(64u), hi, pc, blk);
      }

      case OP_MEM_LOAD:
      case OP_LOAD: {
        const uint8_t bytes = ins.mem_bytes ? ins.mem_bytes : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
        const bool is_s = ((ins.mem_flags & IR_MEM_SIGNED) != 0u) || (ins.is_signed_hint != 0u);
        const bool is_fp = ((ins.mem_flags & IR_MEM_FP_SIMD) != 0u) || (ins.reg_class == REG_CLASS_VEC);
        // A Q load whose value is used only as a scalar: the scalar readers
        // see the low 64-bit lane (little-endian), so read just those bytes.
        const uint8_t eff = (bytes == 16u && !is_vec128_wide(idx)) ? 8u : bytes;
        return build_mem_lvalue(idx, ins.src0, eff, is_s, is_fp, pc, blk, depth + 1u);
      }

      case OP_ATOMIC_RMW:
      case OP_ATOMIC_CAS:
      case OP_PAC_INTRINSIC: {
        // Diagnostic only. The ISA's key and feature state, authenticated
        // target, and failure behavior are deliberately not simulated.
        // LSE atomics have no lowering here either: reject executable C.
        if (ins.op != OP_PAC_INTRINSIC && unhandled_op_count) ++*unhandled_op_count;
        CExpr* args[3];
        uint32_t argc = 0u;
        args[argc++] = builder->make_const_int(ins.imm, CType::u(32u), false, true, pc, blk);
        if (ins.src0 != kNoVal) args[argc++] = build_val_expr(ins.src0, depth + 1u);
        if (ins.src1 != kNoVal) args[argc++] = build_val_expr(ins.src1, depth + 1u);
        return builder->make_call(hex::StringView("__hex_pac_op", 12u), args, argc, ty, pc, blk);
      }

      case OP_NEON_INTRINSIC:
      case OP_SYS_INTRINSIC: {
        if (ins.op == OP_NEON_INTRINSIC && ins.subop == IR_NEON_MOVI) {
          if (CExpr* k = build_movi_const(idx, ty, pc, blk)) return k;
        }
        // A vector operation has no scalar C model. The intrinsic name keeps
        // the text readable, but the result is not executable C.
        if (ins.op == OP_NEON_INTRINSIC && unhandled_op_count) ++*unhandled_op_count;
        // No portable C operator: emit a named intrinsic. The first argument is the
        // decoder sub-op so the exact instruction stays recoverable from the text.
        const char* fn = (ins.op == OP_ATOMIC_RMW) ? "__hex_atomic_rmw"
                       : (ins.op == OP_ATOMIC_CAS) ? "__hex_atomic_cas"
                       : (ins.op == OP_NEON_INTRINSIC) ? "__hex_neon_op"
                       : "__hex_sys_op";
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

      case OP_CALL_CLOBBER:
        if (pair_ret128 && ins.reg_class == REG_CLASS_GP && ins.imm == 1ULL && ins.subop == CLOBBER_FULL &&
            ins.src0 != kNoVal && ins.src0 < inst_count && pair_ret128[ins.src0] != 0u) {
          CExpr* whole = make_ret128_var(ins.src0, pc, blk);
          CExpr* hi = builder->make_binary(CBIN_SHR, whole,
                                           builder->make_const_int(64u, CType::u(32u), false, false, pc, blk),
                                           CType::u(128u), pc, blk);
          return builder->make_cast(CType::u(64u), hi, pc, blk);
        }
        if (unhandled_op_count) ++*unhandled_op_count;
        return make_var_for_inst(idx, pc, blk);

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
    return lctx.build_nzcv_condition(term.val, term.cond, pc, blk_id, 0u);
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

// -----------------------------------------------------------------------------
// C type coherence (post-lowering, pre-print)
// -----------------------------------------------------------------------------
// The lowering picks a C type per SSA value from type inference, but a use
// can see a value with another pointer-ness than its destination (a 64-bit
// load assigned to a `void*` local, a `void*` value returned as `int64_t`,
// a `void*` value called as a function). C rejects these implicit
// conversions, so the printed function would not compile. This pass computes
// the C type each expression really has (locals and parameters by their
// declaration) and adds an explicit, value-preserving cast where C needs one.
// It also keeps the machine meaning of raw address arithmetic: IR ADD/SUB
// add bytes, while C scales `T* + n` by sizeof(T), so a typed pointer operand
// of +/- is first converted to `uint8_t*`.
// All casts are between 64-bit pointers and integers, or wrap a pointer as
// a byte pointer, so they do not change the value.

static constexpr uint32_t kMaxCoerceDepth = 256u;

struct CoerceDeclMap {
  const CDecl** slots = nullptr;
  uint32_t mask = 0u;

  static uint32_t hash(hex::StringView sv) {
    uint32_t h = 2166136261u;
    for (size_t i = 0u; i < sv.size(); ++i) {
      h ^= static_cast<uint8_t>(sv[i]);
      h *= 16777619u;
    }
    return h;
  }

  bool init(CAstBuilder& b, const CFuncAst& f) {
    const uint32_t n = f.param_count + f.local_count;
    uint32_t cap = 16u;
    while (cap < n * 2u + 2u && cap < (1u << 30)) cap <<= 1u;
    slots = b.alloc_zero<const CDecl*>(cap);
    if (!slots) return false;
    mask = cap - 1u;
    for (uint32_t i = 0u; i < f.param_count; ++i) insert(&f.params[i]);
    for (uint32_t i = 0u; i < f.local_count; ++i) insert(&f.locals[i]);
    return true;
  }

  void insert(const CDecl* d) {
    if (!d || d->name.empty()) return;
    uint32_t h = hash(d->name) & mask;
    while (slots[h] != nullptr) {
      if (slots[h]->name == d->name) return;  // first declaration wins
      h = (h + 1u) & mask;
    }
    slots[h] = d;
  }

  const CDecl* find(hex::StringView name) const {
    if (!slots || name.empty()) return nullptr;
    uint32_t h = hash(name) & mask;
    while (slots[h] != nullptr) {
      if (slots[h]->name == name) return slots[h];
      h = (h + 1u) & mask;
    }
    return nullptr;
  }
};

static inline bool coerce_is_ptr(const CType& t) {
  return t.ptr_depth > 0u || t.kind == CTYPE_PTR || t.kind == CTYPE_ARRAY;
}

static inline bool coerce_is_int(const CType& t) {
  if (t.ptr_depth > 0u) return false;
  if (t.kind == CTYPE_INT || t.kind == CTYPE_UINT || t.kind == CTYPE_BOOL) return true;
  // Integer typedef names used by the lowering.
  if (t.kind == CTYPE_CUSTOM) {
    const hex::StringView n = t.custom_name;
    return n == hex::StringView("uintptr_t", 9u) || n == hex::StringView("intptr_t", 8u) ||
           n == hex::StringView("size_t", 6u) || n == hex::StringView("ssize_t", 7u) ||
           n == hex::StringView("ptrdiff_t", 9u);
  }
  return false;
}

// Pointer whose pointee has size 1 (or GNU void), so `p + n` adds n bytes.
static inline bool coerce_is_byte_ptr(const CType& t) {
  if (t.ptr_depth != 1u) return false;
  if (t.kind == CTYPE_VOID) return true;
  return (t.kind == CTYPE_INT || t.kind == CTYPE_UINT || t.kind == CTYPE_BOOL) && t.width_bits == 8u;
}

struct CTypeCoercer {
  CAstBuilder& b;
  const CoerceDeclMap& decls;
  CType ret_type;
  const CoerceDeclMap* externs = nullptr;
  const CFuncAst* self = nullptr;  // calls to the function itself see its prototype

  CExpr* cast_to(const CType& t, CExpr* e) const {
    if (!e) return e;
    CExpr* c = b.make_cast(t, e, e->source_addr, e->source_block);
    if (!c) return e;
    c->flags |= kCExprFlagKeepCast;
    return c;
  }

  // Make `*slot` (whose C type is `have`) usable where a value of type
  // `want` is needed. Only pointer <-> integer mismatches are coerced.
  CType fit(CExpr** slot, const CType& have, const CType& want) const {
    if (!slot || !*slot) return have;
    const bool hp = coerce_is_ptr(have), wp = coerce_is_ptr(want);
    const bool hi = coerce_is_int(have), wi = coerce_is_int(want);
    if ((hp && wi) || (hi && wp)) {
      *slot = cast_to(want, *slot);
      return want;
    }
    return have;
  }

  static CType u64() { return CType::u(64u); }

  // The C type of an unsuffixed integer literal as the printer writes it.
  static CType literal_type(const CExpr* e) {
    const uint64_t v = e->int_val;
    if ((e->flags & kCExprFlagPreferHex) != 0u) {
      if (v <= 0x7fffffffULL) return CType::i(32u);
      if (v <= 0xffffffffULL) return CType::u(32u);
      if (v <= 0x7fffffffffffffffULL) return CType::i(64u);
      return CType::u(64u);
    }
    if ((e->flags & kCExprFlagSigned) != 0u) {
      const int64_t sv = static_cast<int64_t>(v);
      return (sv >= -2147483647LL - 1LL && sv <= 2147483647LL) ? CType::i(32u) : CType::i(64u);
    }
    if (v <= 0x7fffffffULL) return CType::i(32u);
    if (v <= 0x7fffffffffffffffULL) return CType::i(64u);
    return CType::u(64u);
  }

  static bool is_wide_int(const CType& t) {
    return t.ptr_depth == 0u && (t.kind == CTYPE_INT || t.kind == CTYPE_UINT) && t.width_bits == 64u;
  }

  // A literal operand whose C type is narrower than the 64-bit operation
  // (`1 << n`, `~0x80000000`) would be evaluated in 32 bits.
  CType widen_literal(CExpr** slot, const CType& have, const CType& op_type) const {
    if (!slot || !*slot) return have;
    CExpr* c = *slot;
    if (c->kind == CEXPR_CAST && c->lhs && c->lhs->kind == CEXPR_CONST_INT && is_wide_int(c->type) &&
        literal_type(c->lhs).width_bits < 64u) {
      // The printer drops a cast whose type equals the literal node's
      // recorded type, but the literal's C type is narrower: keep it.
      c->flags |= kCExprFlagKeepCast;
      return c->type;
    }
    if (c->kind != CEXPR_CONST_INT) return have;
    if (!is_wide_int(op_type) || have.width_bits >= 64u) return have;
    *slot = cast_to(op_type, *slot);
    return op_type;
  }

  CType pointee_of(const CType& t) const {
    CType r = t;
    if (r.ptr_depth > 0u) --r.ptr_depth;
    if (r.ptr_depth == 0u && r.kind == CTYPE_PTR) r.kind = CTYPE_UNKNOWN;
    return r;
  }

  // Coerce the operands of e and return the C type of e.
  CType expr(CExpr* e, uint32_t depth) {
    if (!e) return CType::unknown();
    if (depth >= kMaxCoerceDepth) return e->type;
    switch (e->kind) {
      case CEXPR_CONST_INT:
        return literal_type(e);
      case CEXPR_CONST_FLOAT:
      case CEXPR_CONST_STR:
        return e->type;
      case CEXPR_VAR: {
        const CDecl* d = decls.find(e->text);
        return d ? d->type : e->type;
      }
      case CEXPR_CAST:
      case CEXPR_BIT_CAST:
        (void)expr(e->lhs, depth + 1u);
        return e->type;
      case CEXPR_UNARY: {
        const CType t = expr(e->lhs, depth + 1u);
        const CUnaryOp op = static_cast<CUnaryOp>(e->op);
        if (op == CUN_LOG_NOT) return CType::i(32u);
        if ((op == CUN_NEG || op == CUN_BIT_NOT) && coerce_is_ptr(t)) {
          e->lhs = cast_to(u64(), e->lhs);
          return u64();
        }
        if (op == CUN_NEG || op == CUN_BIT_NOT) return widen_literal(&e->lhs, t, e->type);
        return t.is_known() ? t : e->type;
      }
      case CEXPR_BINARY: {
        CType lt = expr(e->lhs, depth + 1u);
        CType rt = expr(e->rhs, depth + 1u);
        const CBinaryOp op = static_cast<CBinaryOp>(e->op);
        if (op == CBIN_LOG_AND || op == CBIN_LOG_OR) return CType::i(32u);
        if (op == CBIN_COMMA) return rt;
        const bool lp = coerce_is_ptr(lt), rp = coerce_is_ptr(rt);
        if (!lp && !rp && (op == CBIN_SHL || op == CBIN_SHR)) {
          // The type of a shift is its promoted left operand's type.
          lt = widen_literal(&e->lhs, lt, e->type);
        }
        if (!lp && !rp) return e->type.is_known() && !coerce_is_ptr(e->type) ? e->type : lt;
        if ((op == CBIN_ADD || op == CBIN_SUB) && (lp != rp) && (lp || op == CBIN_ADD)) {
          // pointer +/- integer (or integer + pointer): byte arithmetic.
          CExpr** pslot = lp ? &e->lhs : &e->rhs;
          const CType pt = lp ? lt : rt;
          if (!coerce_is_byte_ptr(pt)) {
            const CType bp = CType::ptr_to(CType::u(8u));
            *pslot = cast_to(bp, *pslot);
            return bp;
          }
          return pt;
        }
        // pointer op pointer, integer - pointer, or a non-additive operator on
        // a pointer: compute on the 64-bit address value.
        if (lp) e->lhs = cast_to(u64(), e->lhs);
        if (rp) e->rhs = cast_to(u64(), e->rhs);
        return u64();
      }
      case CEXPR_COMPARE:
        (void)expr(e->lhs, depth + 1u);
        (void)expr(e->rhs, depth + 1u);
        return CType::i(32u);
      case CEXPR_CALL: {
        if (e->lhs) {
          (void)expr(e->lhs, depth + 1u);
          if (!(e->lhs->kind == CEXPR_CAST && e->lhs->type.kind == CTYPE_CUSTOM)) {
            // Call through a data pointer or integer: convert it to a
            // function pointer returning the call's result type.
            const char* fp = "uint64_t (*)()";
            const CType rt = e->type;
            if (rt.kind == CTYPE_VOID && rt.ptr_depth == 0u) fp = "void (*)()";
            else if (coerce_is_ptr(rt)) fp = "void* (*)()";
            else if (rt.kind == CTYPE_INT && rt.width_bits == 32u) fp = "int32_t (*)()";
            else if (rt.kind == CTYPE_UINT && rt.width_bits == 32u) fp = "uint32_t (*)()";
            else if (rt.kind == CTYPE_INT && rt.width_bits == 64u) fp = "int64_t (*)()";
            else if (rt.kind == CTYPE_FLOAT && rt.width_bits == 64u) fp = "double (*)()";
            else if (rt.kind == CTYPE_FLOAT && rt.width_bits == 32u) fp = "float (*)()";
            else if (rt.kind == CTYPE_UINT && rt.width_bits == 128u) fp = "unsigned __int128 (*)()";
            CType fpt = CType::custom(hex::StringView(fp, cstr_len_bounded(fp, 32u)), 64u);
            e->lhs = cast_to(fpt, e->lhs);
            if (!(rt.kind == CTYPE_VOID && rt.ptr_depth == 0u) && !coerce_is_ptr(rt) &&
                !(rt.kind == CTYPE_INT && (rt.width_bits == 32u || rt.width_bits == 64u)) &&
                !(rt.kind == CTYPE_UINT && (rt.width_bits == 32u || rt.width_bits == 128u)) &&
                rt.kind != CTYPE_FLOAT) {
              for (uint32_t i = 0u; i < e->arg_count; ++i) (void)expr(e->args[i], depth + 1u);
              return u64();
            }
          }
        }
        const bool self_call = !e->lhs && self && e->text.size() > 0u &&
                               hex::StringView(e->text.data(), e->text.size()) ==
                                   hex::StringView(self->name.data(), self->name.size());
        for (uint32_t i = 0u; i < e->arg_count; ++i) {
          const CType at = expr(e->args[i], depth + 1u);
          // The function's own prototype is in scope: convert each
          // argument to its parameter type like an assignment.
          if (self_call && i < self->param_count) (void)fit(&e->args[i], at, self->params[i].type);
        }
        if (self_call) return self->ret_type;
        if (!e->lhs && externs) {
          if (const CDecl* d = externs->find(e->text)) return d->type;
        }
        return e->type;
      }
      case CEXPR_INDEX: {
        const CType bt = expr(e->lhs, depth + 1u);
        (void)expr(e->rhs, depth + 1u);
        if (coerce_is_int(bt) && e->type.is_known()) {
          e->lhs = cast_to(CType::ptr_to(e->type), e->lhs);
          return e->type;
        }
        if (coerce_is_ptr(bt) && bt.ptr_depth > 0u && !(bt.ptr_depth == 1u && bt.kind == CTYPE_VOID)) {
          return pointee_of(bt);
        }
        return e->type;
      }
      case CEXPR_FIELD:
        (void)expr(e->lhs, depth + 1u);
        return e->type;
      case CEXPR_DEREF: {
        const CType pt = expr(e->lhs, depth + 1u);
        const bool void_ptr = pt.ptr_depth == 1u && pt.kind == CTYPE_VOID;
        if ((coerce_is_int(pt) || void_ptr) && e->type.is_known() && e->type.kind != CTYPE_VOID) {
          e->lhs = cast_to(CType::ptr_to(e->type), e->lhs);
          return e->type;
        }
        if (coerce_is_ptr(pt) && pt.ptr_depth > 0u && !void_ptr) return pointee_of(pt);
        return e->type;
      }
      case CEXPR_ADDR_OF: {
        const CType t = expr(e->lhs, depth + 1u);
        return t.is_known() ? CType::ptr_to(t) : e->type;
      }
      case CEXPR_TERNARY: {
        (void)expr(e->lhs, depth + 1u);
        const CType a = expr(e->rhs, depth + 1u);
        const CType c = expr(e->third, depth + 1u);
        if (coerce_is_ptr(a) && coerce_is_int(c)) {
          e->third = cast_to(a, e->third);
          return a;
        }
        if (coerce_is_int(a) && coerce_is_ptr(c)) {
          e->rhs = cast_to(c, e->rhs);
          return c;
        }
        return a.is_known() ? a : e->type;
      }
      case CEXPR_ASSIGN: {
        const CType lt = expr(e->lhs, depth + 1u);
        const CType rt = expr(e->rhs, depth + 1u);
        if (static_cast<CAssignOp>(e->op) == CASSIGN_EQ) (void)fit(&e->rhs, rt, lt);
        return lt;
      }
    }
    return e->type;
  }

  void stmt(CStmt* s, uint32_t depth) {
    if (!s || depth >= kMaxCoerceDepth) return;
    switch (s->kind) {
      case CSTMT_BLOCK:
        for (uint32_t i = 0u; i < s->stmt_count; ++i) stmt(s->stmts[i], depth + 1u);
        return;
      case CSTMT_IF:
      case CSTMT_WHILE:
      case CSTMT_DO_WHILE:
        (void)expr(s->cond, 0u);
        stmt(s->body, depth + 1u);
        stmt(s->else_body, depth + 1u);
        return;
      case CSTMT_FOR:
        stmt(s->else_body, depth + 1u);  // init
        (void)expr(s->cond, 0u);
        (void)expr(s->expr, 0u);         // step
        stmt(s->body, depth + 1u);
        return;
      case CSTMT_SWITCH: {
        const CType t = expr(s->cond, 0u);
        if (coerce_is_ptr(t)) s->cond = cast_to(u64(), s->cond);
        for (uint32_t i = 0u; i < s->case_count; ++i) stmt(s->cases[i].body, depth + 1u);
        return;
      }
      case CSTMT_RETURN:
        if (s->expr) {
          const CType t = expr(s->expr, 0u);
          (void)fit(&s->expr, t, ret_type);
        }
        return;
      case CSTMT_LABEL:
        stmt(s->body, depth + 1u);
        return;
      case CSTMT_ASSIGN: {
        const CType lt = expr(s->expr, 0u);
        const CType rt = expr(s->rhs, 0u);
        if (static_cast<CAssignOp>(s->assign_op) == CASSIGN_EQ) {
          (void)fit(&s->rhs, rt, lt);
        } else if (coerce_is_ptr(lt) &&
                   !(static_cast<CAssignOp>(s->assign_op) == CASSIGN_ADD ||
                     static_cast<CAssignOp>(s->assign_op) == CASSIGN_SUB)) {
          // `p op= x` is not defined for pointers other than += / -=.
          (void)fit(&s->rhs, rt, lt);
        } else if (coerce_is_ptr(lt) && coerce_is_ptr(rt)) {
          s->rhs = cast_to(u64(), s->rhs);
        }
        return;
      }
      case CSTMT_EXPR:
        (void)expr(s->expr, 0u);
        return;
      case CSTMT_BREAK:
      case CSTMT_CONTINUE:
      case CSTMT_GOTO:
      case CSTMT_COMMENT:
        return;
    }
  }
};

// Collect block-scope declarations for the fallback-named globals (unk_*)
// and callees (sub_*) that the body references. Names from the user context
// or a type library are not declared here: their real declarations come
// from headers, and a guessed `T name();` could conflict with them.
struct ExternCollector {
  CAstBuilder& b;
  const CoerceDeclMap& locals;
  const IrNameTable& names;
  hex::StringView self_name;
  CDecl* out = nullptr;
  uint32_t cap = 0u;
  uint32_t count = 0u;

  bool is_fallback_symbol(hex::StringView n, bool want_data) const {
    for (uint32_t i = 0u; i < names.call_count; ++i) {
      const IrCallSymbolEntry& c = names.calls[i];
      if (c.from_user_ctx != 0u || c.from_til != 0u || c.name_len == 0u) continue;
      if (hex::StringView(c.name, c.name_len) != n) continue;
      const bool data = n.size() > 4u && n[0] == 'u' && n[1] == 'n' && n[2] == 'k' && n[3] == '_';
      const bool func = n.size() > 4u && n[0] == 's' && n[1] == 'u' && n[2] == 'b' && n[3] == '_';
      return want_data ? data : func;
    }
    return false;
  }

  CDecl* find(hex::StringView n) {
    for (uint32_t i = 0u; i < count; ++i) {
      if (out[i].name == n) return &out[i];
    }
    return nullptr;
  }

  static CType func_ret_type(const CType& t) {
    if (t.kind == CTYPE_VOID && t.ptr_depth == 0u) return t;
    if (coerce_is_ptr(t)) return CType::ptr_to(CType::void_t());
    if (t.ptr_depth == 0u && (t.kind == CTYPE_INT || t.kind == CTYPE_UINT || t.kind == CTYPE_FLOAT ||
                              t.kind == CTYPE_BOOL)) {
      return t;
    }
    return CType::u(64u);
  }

  void add(hex::StringView n, uint8_t storage, const CType& t, const CExpr* at) {
    if (n.empty() || n == self_name || locals.find(n) != nullptr) return;
    if (CDecl* d = find(n)) {
      // Prefer a value-returning type over void when call sites differ,
      // and a 128-bit pair return over a 64-bit one (x0 is its low half).
      if (d->storage == kCDeclStorageFuncDecl && d->type.kind == CTYPE_VOID && d->type.ptr_depth == 0u &&
          !(t.kind == CTYPE_VOID && t.ptr_depth == 0u)) {
        d->type = func_ret_type(t);
      }
      if (d->storage == kCDeclStorageFuncDecl && t.kind == CTYPE_UINT && t.width_bits == 128u &&
          t.ptr_depth == 0u) {
        d->type = t;
      }
      return;
    }
    if (count >= cap) return;
    CDecl d = b.make_decl(n, storage == kCDeclStorageFuncDecl ? func_ret_type(t) : CType::u(8u),
                          nullptr, {}, at ? at->source_addr : 0ULL, at ? at->source_block : kNoVal);
    d.storage = storage;
    out[count++] = d;
  }

  void expr(const CExpr* e, uint32_t depth) {
    if (!e || depth >= kMaxCoerceDepth) return;
    if (e->kind == CEXPR_VAR) {
      if (is_fallback_symbol(e->text, true)) add(e->text, kCDeclStorageExternData, CType::u(8u), e);
      return;
    }
    if (e->kind == CEXPR_CALL && !e->lhs && is_fallback_symbol(e->text, false)) {
      add(e->text, kCDeclStorageFuncDecl, e->type, e);
    }
    expr(e->lhs, depth + 1u);
    expr(e->rhs, depth + 1u);
    expr(e->third, depth + 1u);
    for (uint32_t i = 0u; e->args && i < e->arg_count; ++i) expr(e->args[i], depth + 1u);
  }

  void stmt(const CStmt* s, uint32_t depth) {
    if (!s || depth >= kMaxCoerceDepth) return;
    expr(s->cond, 0u);
    expr(s->expr, 0u);
    expr(s->rhs, 0u);
    for (uint32_t i = 0u; s->stmts && i < s->stmt_count; ++i) stmt(s->stmts[i], depth + 1u);
    stmt(s->body, depth + 1u);
    stmt(s->else_body, depth + 1u);
    for (uint32_t i = 0u; s->cases && i < s->case_count; ++i) stmt(s->cases[i].body, depth + 1u);
  }
};

// A call to the function itself whose guessed list is longer than the
// function's parameter list: the extra registers are never read by the
// callee (no parameter exists for them), so dropping them is exact.
struct SelfCallTrimmer {
  hex::StringView self;
  uint32_t param_count;
  static bool same(hex::StringView a, hex::StringView b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0u; i < a.size(); ++i) if (a.data()[i] != b.data()[i]) return false;
    return true;
  }
  void expr(CExpr* e, uint32_t depth) {
    if (!e || depth > 256u) return;
    if (e->kind == CEXPR_CALL && e->arg_count > param_count && same(e->text, self)) e->arg_count = param_count;
    expr(e->lhs, depth + 1u);
    expr(e->rhs, depth + 1u);
    expr(e->third, depth + 1u);
    for (uint32_t i = 0u; e->args && i < e->arg_count; ++i) expr(e->args[i], depth + 1u);
  }
  void stmt(CStmt* s, uint32_t depth) {
    if (!s || depth > 256u) return;
    expr(s->cond, 0u);
    expr(s->expr, 0u);
    expr(s->rhs, 0u);
    stmt(s->body, depth + 1u);
    stmt(s->else_body, depth + 1u);
    for (uint32_t i = 0u; s->stmts && i < s->stmt_count; ++i) stmt(s->stmts[i], depth + 1u);
    for (uint32_t i = 0u; s->cases && i < s->case_count; ++i) stmt(s->cases[i].body, depth + 1u);
  }
};

static bool coerce_c_ast_types(CAstBuilder& b, CFuncAst& f, const IrNameTable* names) {
  CoerceDeclMap decls{};
  if (!decls.init(b, f)) return false;
  CoerceDeclMap extern_map{};
  if (names && names->call_count > 0u) {
    ExternCollector col{b, decls, *names, f.name};
    col.cap = names->call_count;
    col.out = b.alloc_zero<CDecl>(col.cap);
    if (!col.out) return false;
    for (uint32_t i = 0u; i < f.local_count; ++i) col.expr(f.locals[i].init, 0u);
    col.stmt(f.body, 0u);
    if (col.count > 0u) {
      f.extern_decls = col.out;
      f.extern_decl_count = col.count;
      CFuncAst ext{};
      ext.locals = col.out;
      ext.local_count = col.count;
      if (!extern_map.init(b, ext)) return false;
    }
  }
  CTypeCoercer c{b, decls, f.ret_type, f.extern_decl_count > 0u ? &extern_map : nullptr, &f};
  for (uint32_t i = 0u; i < f.local_count; ++i) {
    CDecl& d = f.locals[i];
    if (d.init) {
      const CType t = c.expr(d.init, 0u);
      (void)c.fit(&d.init, t, d.type);
    }
  }
  c.stmt(f.body, 0u);
  return !b.oom();
}

// Uses of `id` as an incoming value of a memory-token or monitor PHI. The
// token chain makes every atomic the back-edge value of such a PHI; these are
// ordering edges, not reads of the value.
static uint32_t llsc_token_phi_uses(const IrInst* insts, uint32_t inst_count, const PhiArg* phi_args,
                                    uint32_t phi_arg_count, uint32_t id) {
  uint32_t n = 0u;
  if (!phi_args) return 0u;
  for (uint32_t j = 0u; j < inst_count; ++j) {
    const IrInst& q = insts[j];
    if (q.dead != 0u || q.op != OP_PHI) continue;
    if (q.reg_class != REG_CLASS_MEM && q.slot != kSlotMemToken && q.slot != kSlotExclusiveMonitor) continue;
    for (uint32_t k = 0u; k < q.phi_cnt; ++k) {
      const uint32_t p = q.phi_off + k;
      if (p < phi_arg_count && follow_copies(insts, inst_count, phi_args[p].val) == id) ++n;
    }
  }
  return n;
}

// -----------------------------------------------------------------------------
// Exclusive-monitor (LL/SC) retry loops
// -----------------------------------------------------------------------------
// C has no load-exclusive / store-exclusive. The one shape that has a faithful
// C form is the retry loop every compiler emits for an atomic read-modify-write
// or compare-and-swap:
//
//   head: ldxr/ldaxr  xN, [addr]          ; value `old`
//         <any code that does not touch memory through the token chain>
//         stxr/stlxr  ws, xM, [addr]      ; same address, width and monitor
//         cbnz ws, head                   ; ws is only read by this branch
//
// (the CAS form splits head into two blocks around a `b.ne fail`). Replacing
// the pair by `old = load(addr)` and `ws = !cas_weak(addr, &old, new)` keeps
// every outcome the hardware could produce: the store-exclusive may fail
// spuriously, and when the memory value changed and then changed back (ABA)
// the loop recomputes the same `new` from the same `old`, so the update is
// indistinguishable from a successful LL/SC on the latest value.
//
// Recognition is fail-closed. A store-exclusive is paired only when ALL hold:
//   - single-register STXR/STLXR with a status register;
//   - its monitor provenance (imm) is a single-register LDXR/LDAXR, with the
//     same access size and the same address SSA value;
//   - the store's memory token is that load, so no store, call, barrier or
//     other atomic sits between them on any path;
//   - the status is read by exactly one use: the condition of the block's own
//     terminator (CBNZ/CBZ, or TBNZ/TBZ on bit 0);
//   - the edge taken on status != 0 goes to the block that holds the load, so
//     a failed attempt always re-executes the load.
// Every other exclusive access keeps its diagnostic lowering, which the
// validator rejects. A CLREX has no C meaning; it is dropped only when every
// exclusive access in the function is a recognized pair (a mixed function is
// rejected anyway), because then no store can depend on the monitor it clears.
static void analyze_llsc_loops(const IrInst* insts,
                               uint32_t inst_count,
                               const PhiArg* phi_args,
                               uint32_t phi_arg_count,
                               const BlockTerm* terms,
                               uint32_t block_count,
                               const uint32_t* use_counts,
                               uint8_t* role,
                               uint32_t* out_pair_count,
                               bool* out_drop_clrex) {
  uint32_t pairs = 0u;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& st = insts[i];
    if (st.dead != 0u || st.op != OP_ATOMIC_STORE || !is_llsc_store_subop(st.subop) ||
        st.reg_class != REG_CLASS_GP || st.block >= block_count) continue;
    if (st.imm >= inst_count || st.mem_token != static_cast<uint32_t>(st.imm)) continue;
    const uint32_t l = static_cast<uint32_t>(st.imm);
    const IrInst& ld = insts[l];
    if (ld.dead != 0u || ld.op != OP_ATOMIC_LOAD || !is_llsc_load_subop(ld.subop) || ld.imm != 0ULL) continue;
    const uint8_t bytes = st.mem_bytes;
    if (bytes != ld.mem_bytes || (bytes != 1u && bytes != 2u && bytes != 4u && bytes != 8u)) continue;
    const uint32_t a_st = follow_copies(insts, inst_count, st.src0);
    const uint32_t a_ld = follow_copies(insts, inst_count, ld.src0);
    if (a_st == kNoVal || a_st != a_ld || st.src1 == kNoVal || st.src2 != kNoVal) continue;
    if (use_counts[i] - llsc_token_phi_uses(insts, inst_count, phi_args, phi_arg_count, i) != 1u) continue;
    const BlockTerm& t = terms[st.block];
    int32_t fail_edge = -1;
    if (t.op == TERM_COND_ZERO) {
      fail_edge = t.cond != 0u ? t.succ_true : t.succ_false;
    } else if (t.op == TERM_COND_BIT && t.bit_pos == 0u) {
      fail_edge = t.cond != 0u ? t.succ_true : t.succ_false;
    } else {
      continue;
    }
    if (follow_copies(insts, inst_count, t.val) != i) continue;
    if (fail_edge < 0 || static_cast<uint32_t>(fail_edge) != ld.block) continue;
    role[i] = kLlscStore;
    role[l] = kLlscLoad;
    ++pairs;
  }
  bool all = pairs != 0u;
  for (uint32_t i = 0u; i < inst_count && all; ++i) {
    if (insts[i].dead == 0u && is_exclusive_access(insts[i]) && role[i] == kLlscNone) all = false;
  }
  *out_pair_count = pairs;
  *out_drop_clrex = all;
}

}  // namespace

// True when the value feeding an indirect branch is built from an address in
// this function's own code (bounded search through the operand tree).
static bool indirect_branch_targets_own_code(const IrCBackendInput& input, uint32_t inst_count,
                                             uint32_t root) {
  uint64_t lo = ~0ULL, hi = 0ULL;
  if (input.code_end > input.code_begin) {
    lo = input.code_begin;
    hi = input.code_end - 4u;
  } else {
    if (!input.block_addrs || input.block_count == 0u) return false;
    for (uint32_t b = 0u; b < input.block_count; ++b) {
      const uint64_t a = input.block_addrs[b];
      if (a == 0ULL) continue;
      if (a < lo) lo = a;
      if (a > hi) hi = a;
    }
  }
  if (lo > hi) return false;
  uint32_t stack[64];
  uint32_t sp = 0u, seen = 0u;
  if (root != kNoVal && root < inst_count) stack[sp++] = root;
  while (sp > 0u && seen < 128u) {
    const uint32_t v = stack[--sp];
    ++seen;
    const IrInst& x = input.insts[v];
    if (x.op == OP_ADDR_GLOBAL && x.imm >= lo && x.imm <= hi + 4u) return true;
    if (x.op == OP_PARAM || x.op == OP_CALLEE_SAVED || x.op == OP_PHI || x.op == OP_CALL ||
        x.op == OP_ICALL || x.op == OP_CALL_CLOBBER) {
      continue;
    }
    const uint32_t srcs[3] = {x.src0, x.src1, x.src2};
    for (uint32_t k = 0u; k < 3u; ++k) {
      if (srcs[k] != kNoVal && srcs[k] < inst_count && sp < 64u) stack[sp++] = srcs[k];
    }
  }
  return false;
}

IrCBackendResult run_ir_c_backend(hex::Arena& out_arena,
                                  hex::Arena& scratch_arena,
                                  const IrCBackendInput& input,
                                  const IrCBackendConfig& config) {
  IrCBackendResult res{};
  const size_t arena_start = out_arena.used();

  if (!input.insts || !input.io_inst_count || !input.block_terms ||
      input.block_count == 0u || input.inst_cap == 0u) {
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  uint32_t inst_count = *input.io_inst_count;
  if (inst_count > input.inst_cap) {
    inst_count = input.inst_cap;
  }

  // ---------------------------------------------------------------------------
  // Stage 1: Freestanding IR Expression Simplification (single Arena buffers)
  // ---------------------------------------------------------------------------
  const uint32_t simp_cap =
      (inst_count + 256u < input.inst_cap) ? (inst_count + 256u) : input.inst_cap;
  FoldedCmp* block_cmps = hex::arena_alloc_zeroed<FoldedCmp>(scratch_arena, input.block_count);
  FoldedCmp* select_cmps = hex::arena_alloc_zeroed<FoldedCmp>(scratch_arena, simp_cap);
  PtrAccessInfo* ptr_accesses = hex::arena_alloc_zeroed<PtrAccessInfo>(scratch_arena, simp_cap);
  MagicDivMatch* magic_divs = hex::arena_alloc_zeroed<MagicDivMatch>(scratch_arena, simp_cap);
  if (!block_cmps || !select_cmps || !ptr_accesses || !magic_divs) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  ExprSimplifyOutputs simp_out{};
  simp_out.block_cmps = block_cmps;
  simp_out.block_cmp_cap = input.block_count;
  simp_out.select_cmps = select_cmps;
  simp_out.select_cmp_cap = simp_cap;
  simp_out.ptr_accesses = ptr_accesses;
  simp_out.ptr_access_cap = simp_cap;
  simp_out.magic_divs = magic_divs;
  simp_out.magic_div_cap = simp_cap;

  simplify_ir_expressions(input.insts, &inst_count, input.inst_cap,
                          input.block_terms, input.block_count,
                          &config.simplify, &simp_out, &res.simplify_stats);
  *input.io_inst_count = inst_count;

  // ---------------------------------------------------------------------------
  // Stage 2: IDA Naming + ObjC/Swift Lowering (single Arena tables)
  // ---------------------------------------------------------------------------
  uint32_t live_val_count = 0u;
  uint32_t live_call_count = 0u;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u) continue;
    if (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL || ins.op == OP_ADDR_GLOBAL) {
      ++live_call_count;
    }
    if (ins.op == OP_PARAM || ins.op == OP_CALLEE_SAVED || ins.op == OP_PHI ||
        ir_op_produces_value(ins)) {
      ++live_val_count;
    }
  }
  const uint32_t var_cap = live_val_count + 16u;
  const uint32_t call_cap = live_call_count + 16u;
  IrVarNameEntry* var_entries = hex::arena_alloc_zeroed<IrVarNameEntry>(scratch_arena, var_cap);
  IrCallSymbolEntry* call_entries = hex::arena_alloc_zeroed<IrCallSymbolEntry>(scratch_arena, call_cap);
  LoweredCallInfo* lowered_calls = hex::arena_alloc_zeroed<LoweredCallInfo>(scratch_arena, call_cap);
  if (!var_entries || !call_entries || !lowered_calls) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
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
  uint32_t* use_counts = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_count > 0u ? inst_count : 1u);
  uint8_t* materialized = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count > 0u ? inst_count : 1u);
  if (!use_counts || !materialized) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  const uint64_t self_addr = (input.block_addrs && input.entry_block < input.block_count)
                                ? input.block_addrs[input.entry_block]
                                : 0ULL;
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
    } else if (uint32_t gn = 0u; const uint32_t* gids = guessed_call_args(ins, call_site, &gn)) {
      if (call_is_indirect(ins)) bump_use(ins.src0);
      const bool self_call = call_is_self(ins, self_addr);
      for (uint32_t a = 0u; a < gn; ++a) {
        if (self_call && value_is_call_clobbered(input.insts, inst_count, input.phi_args, input.phi_arg_count, gids[a])) {
          continue;
        }
        bump_use(gids[a]);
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
    if (ins.dead != 0u || !ir_op_produces_value(ins)) continue;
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
           ins.reg_class != REG_CLASS_MEM && ins.reg_class != REG_CLASS_SP;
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
      if (vi.dead != 0u || !ir_op_produces_value(vi) || vi.var_idx < 0 ||
          vi.reg_class == REG_CLASS_MEM || vi.reg_class == REG_CLASS_FLAGS) continue;
      if (vi.op == OP_CONST || vi.op == OP_ADDR_GLOBAL || vi.op == OP_COPY) continue;
      materialized[v] = 1u;
    }
  }

  // Cut long straight-line expression chains at actual SSA definitions,
  // rather than inventing an undeclared variable at the recursion limit.
  // Earlier definitions are processed in emission order. PHIs are already
  // materialized; unusual forward dependencies still go through validation.
  uint8_t* expr_depth = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count > 0u ? inst_count : 1u);
  if (!expr_depth) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  static constexpr uint8_t kMaterializeDepth = 12u;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || materialized[i] != 0u || !ir_op_produces_value(ins) ||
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

  // Calls without a prototype whose x1 result is read: 128-bit pair return.
  uint8_t* pair_ret128 = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count + 1u);
  if (!pair_ret128) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  uint32_t pair_ret128_count = 0u;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.op != OP_CALL_CLOBBER || use_counts[i] == 0u) continue;
    if (ins.reg_class != REG_CLASS_GP || ins.imm != 1ULL || ins.subop != CLOBBER_FULL) continue;
    const uint32_t c = ins.src0;
    if (c == kNoVal || c >= inst_count || input.insts[c].dead != 0u) continue;
    if (input.insts[c].op != OP_CALL && input.insts[c].op != OP_ICALL) continue;
    const SsaCallSite* site = find_call_site(input.call_abi, c);
    if (site && site->has_proto) continue;  // the prototype decides the return registers
    if (pair_ret128[c] == 0u) ++pair_ret128_count;
    pair_ret128[c] = 1u;
    materialized[i] = 1u;
  }

  // Q-register moves. A 16-byte load or a Q-form MOVI is lowered as one
  // `unsigned __int128` value only when every use is the stored value of a
  // 16-byte store (memcpy / memset idioms). Any other 16-byte store would
  // need a 128-bit vector value the scalar model does not keep: reject it.
  uint8_t* vec128_wide = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count + 1u);
  uint32_t* vec128_store_uses = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_count + 1u);
  if (!vec128_wide || !vec128_store_uses) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  auto mem_bytes_of = [](const IrInst& x) -> uint32_t {
    return x.mem_bytes ? x.mem_bytes : static_cast<uint32_t>((x.width ? x.width : 64u) / 8u);
  };
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.op != OP_MEM_STORE || mem_bytes_of(ins) != 16u) continue;
    const uint32_t r = follow_copies(input.insts, inst_count, ins.src1);
    if (r != kNoVal && r < inst_count) ++vec128_store_uses[r];
  }
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || use_counts[i] == 0u || vec128_store_uses[i] != use_counts[i]) continue;
    const bool q_load = (ins.op == OP_MEM_LOAD || ins.op == OP_LOAD) && mem_bytes_of(ins) == 16u;
    const bool q_movi = ins.op == OP_NEON_INTRINSIC && ins.subop == IR_NEON_MOVI;
    if (q_load || q_movi) vec128_wide[i] = 1u;
  }
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.op != OP_MEM_STORE || mem_bytes_of(ins) != 16u) continue;
    const uint32_t r = follow_copies(input.insts, inst_count, ins.src1);
    bool ok = r != kNoVal && r < inst_count && vec128_wide[r] != 0u;
    if (!ok && r != kNoVal && r < inst_count) {
      // A MOVI #0 shared with scalar readers still stores sixteen zero bytes.
      const IrInst& v = input.insts[r];
      ok = v.op == OP_NEON_INTRINSIC && v.subop == IR_NEON_MOVI && v.imm == 0u && v.width == 128u;
    }
    if (!ok) ++res.unhandled_op_count;
  }
  Vec128WideScope vec128_scope(vec128_wide, inst_count);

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
    has_sp_off = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count > 0u ? inst_count : 1u);
    sp_off = hex::arena_alloc_zeroed<int64_t>(scratch_arena, inst_count > 0u ? inst_count : 1u);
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
                sp_off[i] = static_cast<int64_t>(static_cast<uint64_t>(sp_off[s0]) + input.insts[s1].imm);
                changed = true;
              } else if (has_sp_off[s1] != 0u && input.insts[s0].op == OP_CONST) {
                has_sp_off[i] = 1u;
                sp_off[i] = static_cast<int64_t>(static_cast<uint64_t>(sp_off[s1]) + input.insts[s0].imm);
                changed = true;
              }
            }
          } else if (ins.op == OP_SUB) {
            const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
            const uint32_t s1 = follow_copies(input.insts, inst_count, ins.src1);
            if (s0 != kNoVal && s0 < inst_count && s1 != kNoVal && s1 < inst_count &&
                has_sp_off[s0] != 0u && input.insts[s1].op == OP_CONST) {
              has_sp_off[i] = 1u;
              sp_off[i] = static_cast<int64_t>(static_cast<uint64_t>(sp_off[s0]) - input.insts[s1].imm);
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
        // An atomic address must stay a real byte address, never a
        // promoted C local detached from the underlying memory.
        if ((ins.op == OP_ATOMIC_LOAD || ins.op == OP_ATOMIC_STORE) && is_sp_val(ins.src0)) {
          sp_escaped = true;
          break;
        }
        if (ins.op == OP_LOAD || ins.op == OP_MEM_LOAD || ins.op == OP_ATOMIC_LOAD) {
          if (is_sp_val(ins.src0)) {
            const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
            const uint8_t bytes = ins.mem_bytes
                                      ? ins.mem_bytes
                                      : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
            if (bytes == 0u || bytes > 8u || sp_off[s0] > -static_cast<int64_t>(bytes)) {
              sp_escaped = true;
            }
          }
          if (is_sp_val(ins.src1) || is_sp_val(ins.src2)) sp_escaped = true;
          continue;
        }
        if (ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE) {
          if (is_sp_val(ins.src0)) {
            const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
            const uint8_t bytes = ins.mem_bytes
                                      ? ins.mem_bytes
                                      : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
            if (bytes == 0u || bytes > 8u || sp_off[s0] > -static_cast<int64_t>(bytes)) {
              sp_escaped = true;
            }
          }
          if (is_sp_val(ins.src1) || is_sp_val(ins.src2)) sp_escaped = true;
          continue;
        }
        if (is_sp_val(ins.src0) || is_sp_val(ins.src1) || is_sp_val(ins.src2)) {
          sp_escaped = true;
        }
        if (input.call_abi && (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL)) {
          if (const SsaCallSite* cs = find_call_site(input.call_abi, i)) {
            uint32_t ma = 0u;
            const uint32_t* ids = call_site_arg_ids(ins, cs, &ma);
            for (uint32_t a = 0u; ids && a < ma; ++a) {
              if (is_sp_val(ids[a])) sp_escaped = true;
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
        stack_slots = hex::arena_alloc_zeroed<LoweringCtx::PromotedStackSlot>(scratch_arena, kMaxPromotedStackSlots);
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
          if (bytes == 0u || bytes > 8u || off > -static_cast<int64_t>(bytes)) { ok_slots = false; break; }
          const bool is_s = ((ins.mem_flags & IR_MEM_SIGNED) != 0u) || (ins.is_signed_hint != 0u);
          const bool is_fp = ((ins.mem_flags & IR_MEM_FP_SIMD) != 0u) || (ins.reg_class == REG_CLASS_VEC);
          const CType slot_ty = ctype_for_mem_bytes(bytes, is_s, is_fp);
          bool found = false;
          for (uint32_t k = 0u; k < stack_slot_count; ++k) {
            const int64_t a0 = stack_slots[k].offset;
            const int64_t a1 = a0 + static_cast<int64_t>(stack_slots[k].mem_bytes);
            const int64_t b0 = off;
            const int64_t b1 = off + static_cast<int64_t>(bytes);
            if (a0 == b0 && stack_slots[k].mem_bytes == bytes) {
              if (stack_slots[k].type.kind != slot_ty.kind ||
                  stack_slots[k].type.width_bits != slot_ty.width_bits) {
                ok_slots = false;
              } else {
                found = true;
              }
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
            auto slot_name_taken = [&](const char* cand, uint32_t cand_len) -> bool {
              const hex::StringView cv(cand, cand_len);
              for (uint32_t m = 0u; m < name_table.var_count; ++m) {
                const IrVarNameEntry& ve = name_table.vars[m];
                if (hex::StringView(ve.final_name, ve.final_name_len) == cv) return true;
              }
              for (uint32_t m = 0u; m < stack_slot_count; ++m) {
                if (hex::StringView(stack_slots[m].name, stack_slots[m].name_len) == cv) return true;
              }
              return false;
            };
            auto& sl = stack_slots[stack_slot_count];
            sl.offset = off;
            sl.mem_bytes = bytes;
            sl.type = slot_ty;
            // Unsigned negation avoids signed overflow UB when off == INT64_MIN.
            const uint64_t abs_off = 0ULL - static_cast<uint64_t>(off);
            char num[20];
            uint32_t nd = 0u;
            uint64_t v = abs_off;
            do { num[nd++] = static_cast<char>('0' + (v % 10ULL)); v /= 10ULL; } while (v != 0ULL && nd < 20u);
            sl.name[0] = 's'; sl.name[1] = 'v'; sl.name[2] = '_';
            for (uint32_t d = 0u; d < nd; ++d) sl.name[3u + d] = num[nd - 1u - d];
            const uint32_t base_len = 3u + nd;
            uint32_t final_len = base_len;
            sl.name[final_len] = '\0';
            if (slot_name_taken(sl.name, final_len)) {
              for (uint32_t sfx = 1u; sfx < 1000u; ++sfx) {
                char sdigits[12];
                uint32_t sd = 0u;
                uint32_t sv = sfx;
                do { sdigits[sd++] = static_cast<char>('0' + (sv % 10u)); sv /= 10u; } while (sv != 0u && sd < 10u);
                if (base_len + 1u + sd + 1u <= sizeof(sl.name)) {
                  uint32_t pos = base_len;
                  sl.name[pos++] = '_';
                  while (sd > 0u) sl.name[pos++] = sdigits[--sd];
                  sl.name[pos] = '\0';
                  final_len = pos;
                  if (!slot_name_taken(sl.name, final_len)) break;
                }
              }
            }
            sl.name_len = static_cast<uint16_t>(final_len);
            ++stack_slot_count;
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
            if (a != kNoVal && a < inst_count && has_sp_off[a] != 0u) {
              const uint8_t bytes = ins.mem_bytes
                                        ? ins.mem_bytes
                                        : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
              if (bytes == 0u || sp_off[a] > -static_cast<int64_t>(bytes)) reads_incoming = true;
            }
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
  CAstBuilder builder(&scratch_arena);

  auto is_int_only_op = [](IrOp op) -> bool {
    switch (op) {
      case OP_AND: case OP_OR: case OP_XOR: case OP_NOT:
      case OP_SHL: case OP_LSR: case OP_ASR: case OP_ROR:
      case OP_MUL: case OP_SDIV: case OP_UDIV: case OP_NEG:
      case OP_SEXT: case OP_ZEXT: case OP_CLZ: case OP_RBIT: case OP_REV: case OP_EXTR: case OP_BFM:
        return true;
      default:
        return false;
    }
  };

  auto add_sub_only_for_array_or_field = [&](uint32_t add_idx, uint32_t base_idx) -> bool {
    if (materialized[add_idx] != 0u) return false;
    for (uint32_t u = 0u; u < inst_count; ++u) {
      const IrInst& ui = input.insts[u];
      if (ui.dead != 0u || ui.op == OP_NOP || ui.op == OP_COPY) continue;
      const bool u0 = (follow_copies(input.insts, inst_count, ui.src0) == add_idx);
      const bool u1 = (follow_copies(input.insts, inst_count, ui.src1) == add_idx);
      const bool u2 = (follow_copies(input.insts, inst_count, ui.src2) == add_idx);
      if (u1 || u2) return false;
      if (u0) {
        const bool is_mem = (ui.op == OP_LOAD || ui.op == OP_MEM_LOAD || ui.op == OP_ATOMIC_LOAD ||
                             ui.op == OP_MEM_STORE || ui.op == OP_ATOMIC_STORE);
        if (!is_mem || !ptr_accesses) return false;
        const PtrAccessInfo& pa = ptr_accesses[u];
        const bool ok_kind = (pa.kind == PTR_EXPR_ARRAY_INDEX || pa.kind == PTR_EXPR_STRUCT_FIELD);
        if (!ok_kind || follow_copies(input.insts, inst_count, pa.base_val) != base_idx) return false;
      }
      if (input.call_abi && (ui.op == OP_CALL || ui.op == OP_ICALL || ui.op == OP_TAILCALL)) {
        if (const SsaCallSite* cs = find_call_site(input.call_abi, u)) {
          uint32_t ma = 0u;
          const uint32_t* ids = call_site_arg_ids(ui, cs, &ma);
          for (uint32_t a = 0u; ids && a < ma; ++a) {
            if (follow_copies(input.insts, inst_count, ids[a]) == add_idx) return false;
          }
        }
      }
      if (input.phi_args && ui.phi_cnt > 0u) {
        for (uint32_t k = 0u; k < ui.phi_cnt; ++k) {
          const uint32_t p = ui.phi_off + k;
          if (p < input.phi_arg_count &&
              follow_copies(input.insts, inst_count, input.phi_args[p].val) == add_idx) {
            return false;
          }
        }
      }
    }
    for (uint32_t b = 0u; b < input.block_count; ++b) {
      const BlockTerm& t = input.block_terms[b];
      if (follow_copies(input.insts, inst_count, t.val) == add_idx) return false;
      if (t.op == TERM_COND_FLAG && block_cmps[b].op != CMP_NONE && block_cmps[b].is_const == 0u) {
        if (follow_copies(input.insts, inst_count, block_cmps[b].lhs) == add_idx ||
            follow_copies(input.insts, inst_count, block_cmps[b].rhs) == add_idx) {
          return false;
        }
      }
    }
    return true;
  };

  auto upgrade_array_base_type = [&](uint32_t idx, CType ty) -> CType {
    if (ty.ptr_depth > 0u || ty.kind == CTYPE_PTR || !ptr_accesses) return ty;
    bool found_arr = false;
    CType cand_elem = CType::unknown();
    for (uint32_t k = 0u; k < inst_count; ++k) {
      if (input.insts[k].dead != 0u) continue;
      if (ptr_accesses[k].kind == PTR_EXPR_ARRAY_INDEX &&
          follow_copies(input.insts, inst_count, ptr_accesses[k].base_val) == idx) {
        const IrInst& ai = input.insts[k];
        const uint8_t bytes = ai.mem_bytes
                                  ? ai.mem_bytes
                                  : static_cast<uint8_t>((ai.width ? ai.width : 64u) / 8u);
        const bool is_s = ((ai.mem_flags & IR_MEM_SIGNED) != 0u) || (ai.is_signed_hint != 0u);
        const bool is_fp = ((ai.mem_flags & IR_MEM_FP_SIMD) != 0u) || (ai.reg_class == REG_CLASS_VEC);
        const CType et = ctype_for_mem_bytes(bytes, is_s, is_fp);
        if (!found_arr) {
          cand_elem = et;
          found_arr = true;
        } else if (cand_elem.kind != et.kind || cand_elem.width_bits != et.width_bits) {
          return ty;
        }
      }
    }
    if (!found_arr) return ty;
    // Guard against non-array byte addition/subtraction and integer-only operations
    // so upgrading to T* never introduces unintended C pointer scaling.
    for (uint32_t j = 0u; j < inst_count; ++j) {
      const IrInst& ji = input.insts[j];
      if (ji.dead != 0u || ji.op == OP_NOP || ji.op == OP_COPY) continue;
      const bool uses_idx = (follow_copies(input.insts, inst_count, ji.src0) == idx ||
                             follow_copies(input.insts, inst_count, ji.src1) == idx ||
                             follow_copies(input.insts, inst_count, ji.src2) == idx);
      if (!uses_idx) continue;
      if (ji.op == OP_ADD || ji.op == OP_SUB) {
        if (!add_sub_only_for_array_or_field(j, idx)) return ty;
      } else if (is_int_only_op(ji.op)) {
        return ty;
      }
    }
    return CType::ptr_to(cand_elem);
  };

  CType* upgraded_var_types = hex::arena_alloc_zeroed<CType>(scratch_arena, inst_count > 0u ? inst_count : 1u);
  if (upgraded_var_types) {
    for (uint32_t i = 0u; i < name_table.var_count; ++i) {
      const IrVarNameEntry& ve = name_table.vars[i];
      if (ve.inst_idx < inst_count) {
        const CType base_ty = resolve_inst_ctype(builder, input.insts, inst_count, ve.inst_idx,
                                                 input.types, input.call_abi, false);
        upgraded_var_types[ve.inst_idx] = upgrade_array_base_type(ve.inst_idx, base_ty);
      }
    }
  }
  uint8_t* llsc_role = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count + 1u);
  if (!llsc_role) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  uint32_t llsc_pair_count = 0u;
  bool llsc_drop_clrex = false;
  analyze_llsc_loops(input.insts, inst_count, input.phi_args, input.phi_arg_count, input.block_terms,
                     input.block_count, use_counts, llsc_role, &llsc_pair_count, &llsc_drop_clrex);
  LoweringCtx lctx{};
  lctx.builder = &builder;
  lctx.insts = input.insts;
  lctx.inst_count = inst_count;
  lctx.phi_args = input.phi_args;
  lctx.phi_arg_count = input.phi_arg_count;
  lctx.self_addr = self_addr;
  lctx.select_cmps = select_cmps;
  lctx.ptr_accesses = ptr_accesses;
  lctx.magic_divs = magic_divs;
  lctx.name_table = &name_table;
  lctx.user_ctx = input.user_ctx;
  lctx.lowered_calls = lowered_calls;
  lctx.lowered_call_count = lowered_count;
  lctx.materialized = materialized;
  lctx.pair_ret128 = pair_ret128;
  lctx.llsc_role = llsc_role;
  lctx.types = input.types;
  lctx.call_abi = input.call_abi;
  lctx.partial_call_count = &res.partial_call_count;
  lctx.guessed_call_count = &res.guessed_call_count;
  lctx.unhandled_op_count = &res.unhandled_op_count;
  lctx.undeclared_ref_count = &res.undeclared_ref_count;
  lctx.unknown_arg_count = &res.unknown_arg_count;
  bool uses_arm64_fp_to_int = false;
  lctx.uses_arm64_fp_to_int = &uses_arm64_fp_to_int;
  lctx.entry_sp_id = entry_sp_id;
  lctx.frame_size = frame_size;
  uint8_t* callee_in_used = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, kSlotV0 + 32u);
  if (!callee_in_used) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  lctx.callee_in_used = callee_in_used;
  lctx.objc_c_syntax = config.objc_c_syntax || (input.user_ctx && input.user_ctx->objc_c_syntax);
  lctx.promote_sp = promote_sp;
  lctx.upgraded_var_types = upgraded_var_types;
  lctx.has_sp_off = has_sp_off;
  lctx.sp_off = sp_off;
  lctx.stack_slots = stack_slots;
  lctx.stack_slot_count = stack_slot_count;
  uint8_t* referenced_unnamed = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count > 0u ? inst_count : 1u);
  if (!referenced_unnamed) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  lctx.referenced_unnamed = referenced_unnamed;

  StructurerBlock* sblocks = hex::arena_alloc_zeroed<StructurerBlock>(scratch_arena, input.block_count);
  uint32_t* blk_stmt_counts = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, input.block_count);
  if (!sblocks || !blk_stmt_counts) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  // Count upper bound of statements per block.
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.block >= input.block_count) continue;
    ++blk_stmt_counts[ins.block];
    if (llsc_role[i] == kLlscLoad) ++blk_stmt_counts[ins.block];  // snapshot + copy
  }

  CStmt*** blk_stmts = hex::arena_alloc_zeroed<CStmt**>(scratch_arena, input.block_count);
  uint32_t* blk_stmt_written = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, input.block_count);
  if (!blk_stmts || !blk_stmt_written) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  for (uint32_t b = 0u; b < input.block_count; ++b) {
    sblocks[b].id = b;
    sblocks[b].addr = input.block_addrs ? input.block_addrs[b] : 0ULL;
    sblocks[b].term_addr = input.block_terms[b].pc;
    if (blk_stmt_counts[b] > 0u) {
      blk_stmts[b] = hex::arena_alloc_zeroed<CStmt*>(scratch_arena, blk_stmt_counts[b] + 2u);
      if (!blk_stmts[b]) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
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
    if (ins.op == OP_EXCLUSIVE_CLEAR && llsc_drop_clrex) {
      // Every exclusive access here is a recognized LL/SC retry pair, which
      // lowers to atomics with no monitor state: nothing depends on this clear.
      continue;
    }
    if (llsc_role[i] == kLlscLoad) {
      // `llsc_old<i> = load(addr); v<i> = llsc_old<i>;` The snapshot is the
      // CAS "expected" operand; the SSA value stays separate because a failed
      // CAS overwrites the snapshot.
      char nb[24];
      const uint32_t nn = format_llsc_old_name(i, nb, sizeof(nb));
      const hex::StringView old_name(nb, nn);
      const CType old_ty = ctype_for_mem_bytes(ins.mem_bytes, false, false);
      CExpr* load_e = lctx.build_atomic_access(i, 0u);
      blk_stmts[b][blk_stmt_written[b]++] =
          builder.make_assign(builder.make_var(old_name, old_ty, ins.pc, b), load_e, CASSIGN_EQ, ins.pc, b);
      if (use_counts[i] != 0u) {
        if (materialized[i] != 0u) {
          stmt = builder.make_assign(lctx.make_var_for_inst(i, ins.pc, b),
                                     builder.make_var(old_name, old_ty, ins.pc, b), CASSIGN_EQ, ins.pc, b);
        } else {
          ++res.unhandled_op_count;  // its value would be re-read at each use
        }
      }
    } else if (ins.op == OP_EXCLUSIVE_CLEAR) {
      // CLREX is an observable monitor effect, not a NOP or a portable C
      // fence. Keep it explicit in diagnostic text and reject executable C.
      ++res.unhandled_op_count;
      CExpr* args[2] = {
          builder.make_const_int(ins.imm, CType::u(32u), false, false, ins.pc, b),
          builder.make_const_int(i, CType::u(32u), false, false, ins.pc, b)};
      CExpr* expr = builder.make_call(hex::StringView("__hex_clrex", 11u),
                                     args, 2u, CType::void_t(), ins.pc, b);
      stmt = builder.make_expr_stmt(expr, ins.pc, b);
    } else if (ins.op == OP_ATOMIC_STORE || ins.op == OP_ATOMIC_LOAD) {
      // Emit the transaction exactly once even when its result is discarded.
      // A pair's unused second value has no additional side effect.
      if (ins.op == OP_ATOMIC_LOAD && ins.imm != 0ULL && use_counts[i] == 0u) continue;
      CExpr* expr = lctx.build_atomic_access(i, 0u);
      if (materialized[i] != 0u && use_counts[i] != 0u) {
        stmt = builder.make_assign(lctx.make_var_for_inst(i, ins.pc, b), expr, CASSIGN_EQ, ins.pc, b);
      } else {
        // If a value-producing atom could not be materialized, its use
        // would inline and re-execute the access. Reject that output.
        if (ir_op_produces_value(ins) && use_counts[i] != 0u) ++res.unhandled_op_count;
        stmt = builder.make_expr_stmt(expr, ins.pc, b);
      }
    } else if (ins.op == OP_MEM_STORE) {
      const uint8_t bytes = ins.mem_bytes ? ins.mem_bytes : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
      const bool is_s = ((ins.mem_flags & IR_MEM_SIGNED) != 0u) || (ins.is_signed_hint != 0u);
      const bool is_fp = ((ins.mem_flags & IR_MEM_FP_SIMD) != 0u) || (ins.reg_class == REG_CLASS_VEC);
      CExpr* lhs = lctx.build_mem_lvalue(i, ins.src0, bytes, is_s, is_fp, ins.pc, b, 0u);
      CExpr* rhs = lctx.build_val_expr(ins.src1, 0u);
      stmt = builder.make_assign(lhs, rhs, CASSIGN_EQ, ins.pc, b);
    } else if (ins.op == OP_TAILCALL) {
      if (ins.subop == 1u && indirect_branch_targets_own_code(input, inst_count, ins.src0)) {
        // `br xN` to an address computed from a label inside this function
        // is an unrecovered jump table, not a call: C has no form for it.
        ++res.unhandled_op_count;
      }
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
    } else if ((ins.op == OP_CALL || ins.op == OP_ICALL) && pair_ret128[i] != 0u) {
      CExpr* call_e = lctx.build_call_expr(i, 0u);
      if (call_e) call_e->type = CType::u(128u);
      CStmt* parts[2] = {builder.make_assign(lctx.make_ret128_var(i, ins.pc, b), call_e, CASSIGN_EQ, ins.pc, b),
                         nullptr};
      uint32_t np = 1u;
      if (materialized[i] != 0u && use_counts[i] > 0u) {
        CExpr* lo = builder.make_cast(CType::u(64u), lctx.make_ret128_var(i, ins.pc, b), ins.pc, b);
        parts[np++] = builder.make_assign(lctx.make_var_for_inst(i, ins.pc, b), lo, CASSIGN_EQ, ins.pc, b);
      }
      stmt = (np == 1u) ? parts[0] : builder.make_block(parts, np, ins.pc, b);
    } else if (ins.op == OP_CALL || ins.op == OP_ICALL) {
      CExpr* call_e = lctx.build_call_expr(i, 0u);
      if (materialized[i] != 0u && use_counts[i] > 0u) {
        CExpr* lhs = lctx.make_var_for_inst(i, ins.pc, b);
        stmt = builder.make_assign(lhs, call_e, CASSIGN_EQ, ins.pc, b);
      } else {
        stmt = builder.make_expr_stmt(call_e, ins.pc, b);
      }
    } else if (ins.op == OP_PAC_INTRINSIC) {
      // Opaque operations must not disappear when their result is unused.
      // Reject the complete C result even for an otherwise dead output,
      // such as a standalone authenticate+return or an LR signing hint.
      ++res.unhandled_op_count;
      CExpr* effect = lctx.build_inst_rhs(i, 0u);
      if (materialized[i] != 0u && use_counts[i] != 0u) {
        stmt = builder.make_assign(lctx.make_var_for_inst(i, ins.pc, b), effect, CASSIGN_EQ, ins.pc, b);
      } else {
        stmt = builder.make_expr_stmt(effect, ins.pc, b);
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
    res.arena_bytes_used = out_arena.used() - arena_start;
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
    uint8_t* blk_has_phi = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, bc > 0u ? bc : 1u);
    if (!blk_has_phi) {
      res.arena_oom = true;
      res.arena_bytes_used = out_arena.used() - arena_start;
      return res;
    }
    uint32_t phi_total = 0u;
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (phi_copyable(input.insts[i])) {
        const IrInst& phi = input.insts[i];
        if (phi.slot == kSlotFlags) {
          for (uint32_t k = 0u; k < phi.phi_cnt; ++k) {
            const uint32_t arg = phi.phi_off + k;
            if (!input.phi_args || arg >= input.phi_arg_count ||
                input.phi_args[arg].val >= inst_count) {
              ++res.unassigned_phi_count;
            }
          }
        }
        blk_has_phi[phi.block] = 1u;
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
      phi_head = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, bc);
      phi_next = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_count);
      pred_count = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, bc);
      seen = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, bc);
      if (!phi_head || !phi_next || !pred_count || !seen) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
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
      StructurerBlock* nb = hex::arena_alloc_zeroed<StructurerBlock>(scratch_arena, bc + split_needed);
      phi_temp_cap = phi_total;
      phi_temps = hex::arena_alloc_zeroed<PhiTemp>(scratch_arena, phi_temp_cap);
      uint32_t* phi_temp_for_inst = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_count > 0u ? inst_count : 1u);
      uint32_t* batch_dst = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, phi_total);
      uint32_t* batch_val = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, phi_total);
      uint32_t* batch_tmp = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, phi_total);
      if (!nb || !phi_temps || !phi_temp_for_inst || !batch_dst || !batch_val || !batch_tmp) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
      for (uint32_t i = 0u; i < inst_count; ++i) phi_temp_for_inst[i] = kNoVal;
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
              const IrInst& source = input.insts[v];
              if (ph.slot == kSlotFlags &&
                  (source.op == OP_PARAM || source.op == OP_CALLEE_SAVED ||
                   source.op == OP_CALL_CLOBBER)) {
                ++res.unhandled_op_count;
              }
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
        CStmt** arr = hex::arena_alloc_zeroed<CStmt*>(scratch_arena, prefix_count + extra + 1u);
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
          for (uint32_t k = 0u; k < n; ++k) {
            const uint32_t dst_id = batch_dst[k];
            uint32_t ti = phi_temp_for_inst[dst_id];
            if (ti == kNoVal) {
              if (res.phi_temp_count >= phi_temp_cap) {
                batch_tmp[k] = kNoVal;
                ++res.unassigned_phi_count;
                continue;
              }
              ti = res.phi_temp_count++;
              PhiTemp& t = phi_temps[ti];
              const char* pre = "__phi_tmp";
              uint32_t len = 0u;
              while (pre[len] != '\0') { t.name[len] = pre[len]; ++len; }
              uint32_t num = ti + 1u;
              char digits[12];
              uint32_t nd = 0u;
              do { digits[nd++] = static_cast<char>('0' + (num % 10u)); num /= 10u; } while (num != 0u && nd < 10u);
              while (nd > 0u && len + 1u < sizeof(t.name)) t.name[len++] = digits[--nd];
              t.name[len] = '\0';
              t.name_len = static_cast<uint16_t>(len);
              t.type = resolve_inst_ctype(builder, input.insts, inst_count, dst_id, input.types, input.call_abi, false);
              phi_temp_for_inst[dst_id] = ti;
            }
            batch_tmp[k] = ti;
            const PhiTemp& t = phi_temps[ti];
            CExpr* tv = builder.make_var(hex::StringView(t.name, t.name_len), t.type, pc, stmt_blk);
            arr[w++] = builder.make_assign(tv, lctx.build_val_expr(batch_val[k], 0u), CASSIGN_EQ, pc, stmt_blk);
          }
          for (uint32_t k = 0u; k < n; ++k) {
            if (batch_tmp[k] == kNoVal) continue;
            const PhiTemp& t = phi_temps[batch_tmp[k]];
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
              scratch_arena, sb.switch_target_count > 0u ? sb.switch_target_count : 1u);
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
        res.arena_bytes_used = out_arena.used() - arena_start;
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
    res.arena_bytes_used = out_arena.used() - arena_start;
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
  uint32_t llsc_old_count = 0u;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (llsc_role[i] == kLlscLoad && input.insts[i].dead == 0u) ++llsc_old_count;
  }
  uint32_t local_count = (promote_sp ? stack_slot_count : 0u) +
                         res.phi_temp_count + (frame_size != 0u ? 1u : 0u) + unnamed_local_count +
                         pair_ret128_count + llsc_old_count;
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
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  uint32_t pi = 0u;
  uint32_t li = 0u;
  for (uint32_t i = 0u; i < name_table.var_count; ++i) {
    const IrVarNameEntry& ve = name_table.vars[i];
    const uint32_t idx = ve.inst_idx;
    if ((promote_sp || frame_size != 0u) && (ve.kind == IR_VAR_PARAM || ve.kind == IR_VAR_SWIFT_SPECIAL) &&
        idx == entry_sp_id) {
      continue;
    }
    const CType ty = (upgraded_var_types && idx < inst_count && upgraded_var_types[idx].kind != CTYPE_UNKNOWN)
                         ? upgraded_var_types[idx]
                         : resolve_inst_ctype(builder, input.insts, inst_count, idx, input.types, input.call_abi, false);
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
  for (uint32_t i = 0u; i < inst_count && pair_ret128_count > 0u; ++i) {
    if (pair_ret128[i] == 0u) continue;
    char nb[24];
    const uint32_t n = LoweringCtx::format_ret128_name(i, nb, sizeof(nb));
    locals[li++] = builder.make_decl(builder.clone_str(hex::StringView(nb, n)), CType::u(128u), nullptr, {},
                                     input.insts[i].pc, input.insts[i].block, false);
  }
  for (uint32_t i = 0u; i < inst_count && llsc_old_count > 0u; ++i) {
    if (llsc_role[i] != kLlscLoad || input.insts[i].dead != 0u) continue;
    char nb[24];
    const uint32_t n = format_llsc_old_name(i, nb, sizeof(nb));
    locals[li++] = builder.make_decl(builder.clone_str(hex::StringView(nb, n)),
                                     ctype_for_mem_bytes(input.insts[i].mem_bytes, false, false), nullptr, {},
                                     input.insts[i].pc, input.insts[i].block, false);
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
        res.arena_bytes_used = out_arena.used() - arena_start;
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
        res.arena_bytes_used = out_arena.used() - arena_start;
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
  func_ast.arm64_fp_to_int_helper = uses_arm64_fp_to_int;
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
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  if (input.types != nullptr) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (input.insts[i].dead == 0u && !input.types->type_of(i).is_unknown()) {
        ++res.typed_value_count;
      }
    }
  }

  {
    // Parameters x0..x{n-1} in order (no gaps): self calls can be trimmed.
    uint32_t gp_params = 0u;
    uint32_t mask = 0u;
    bool simple = true;
    for (uint32_t i = 0u; i < name_table.var_count; ++i) {
      const IrVarNameEntry& ve = name_table.vars[i];
      if (ve.kind == IR_VAR_SWIFT_SPECIAL) simple = false;
      if (ve.kind != IR_VAR_PARAM) continue;
      if ((promote_sp || frame_size != 0u) && ve.inst_idx == entry_sp_id) continue;
      const IrInst& pi_ins = input.insts[ve.inst_idx];
      if (pi_ins.reg_class != REG_CLASS_GP || pi_ins.imm >= 8u) { simple = false; continue; }
      mask |= 1u << pi_ins.imm;
      ++gp_params;
    }
    if (simple && mask == ((1u << gp_params) - 1u) && func_ast.param_count == gp_params) {
      SelfCallTrimmer t{func_ast.name, gp_params};
      t.stmt(func_ast.body, 0u);
    }
  }

  if (!coerce_c_ast_types(builder, func_ast, &name_table)) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  res.func_ast = func_ast;
  res.printed = print_c_function(out_arena, func_ast, config.printer);
  res.ok = res.printed.ok;
  res.arena_oom = !res.printed.ok;
  res.arena_bytes_used = out_arena.used() - arena_start;
  return res;
}

}  // namespace hex::decompiler::ir
