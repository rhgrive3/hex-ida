#include "decompiler/ir/ir_objc_swift.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "../../analysis/objc_selector.hpp"

namespace hex::decompiler::ir {

namespace {

static inline uint32_t cstr_len(const char* s) {
  if (!s) return 0u;
  uint32_t n = 0u;
  while (s[n] != '\0') ++n;
  return n;
}

static inline bool str_eq_c(const char* a, uint32_t alen, const char* b) {
  const uint32_t blen = cstr_len(b);
  if (alen != blen) return false;
  for (uint32_t i = 0u; i < alen; ++i) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

static inline bool starts_with_c(const char* a, uint32_t alen, const char* pfx) {
  const uint32_t plen = cstr_len(pfx);
  if (alen < plen) return false;
  for (uint32_t i = 0u; i < plen; ++i) {
    if (a[i] != pfx[i]) return false;
  }
  return true;
}

// B3-004 (test_objc_snapshot_and_delimiters): _objc_release_x19
// consumes X19, never the default X0. Match only complete Darwin helpers.
static ObjcSwiftCallKind outlined_arc(const char* s, uint32_t n, uint32_t& reg) {
  const bool retain = starts_with_c(s, n, "objc_retain_x");
  if (!retain && !starts_with_c(s, n, "objc_release_x")) return CALL_KIND_NORMAL;
  const uint32_t prefix = retain ? 13 : 14;
  if (n <= prefix || n > prefix + 2 || (n == prefix + 2 && s[prefix] == '0'))
    return CALL_KIND_NORMAL;
  uint32_t r = 0;
  for (uint32_t i = prefix; i < n; ++i) {
    if (s[i] < '0' || s[i] > '9') return CALL_KIND_NORMAL;
    r = 10 * r + (s[i] - '0');
  }
  if (r > 28 || (r >= 16 && r <= 18)) return CALL_KIND_NORMAL;
  reg = r;
  return retain ? CALL_KIND_OBJC_ARC_RETAIN : CALL_KIND_OBJC_ARC_RELEASE;
}

static inline uint32_t copy_str(char* dst, uint32_t cap, const char* src, uint32_t len) {
  if (!dst || cap == 0u) return 0u;
  if (!src) {
    dst[0] = '\0';
    return 0u;
  }
  const uint32_t n = (len >= cap) ? (cap - 1u) : len;
  for (uint32_t i = 0u; i < n; ++i) dst[i] = src[i];
  dst[n] = '\0';
  return n;
}

static inline void append_str(char* dst, uint32_t cap, uint32_t& pos, const char* s, uint32_t len) {
  if (!dst || !s || cap == 0u) return;
  for (uint32_t i = 0u; i < len && pos + 1u < cap; ++i) {
    dst[pos++] = s[i];
  }
  dst[pos] = '\0';
}

static inline void append_cstr(char* dst, uint32_t cap, uint32_t& pos, const char* s) {
  append_str(dst, cap, pos, s, cstr_len(s));
}

static inline void append_char(char* dst, uint32_t cap, uint32_t& pos, char c) {
  if (!dst || cap == 0u || pos + 1u >= cap) return;
  dst[pos++] = c;
  dst[pos] = '\0';
}

static inline void append_u32_dec(char* dst, uint32_t cap, uint32_t& pos, uint32_t val) {
  char tmp[16];
  uint32_t n = 0u;
  if (val == 0u) {
    tmp[n++] = '0';
  } else {
    while (val > 0u && n < sizeof(tmp)) {
      tmp[n++] = static_cast<char>('0' + (val % 10u));
      val /= 10u;
    }
  }
  while (n > 0u) append_char(dst, cap, pos, tmp[--n]);
}

// Strip single leading underscore (Darwin Mach-O C symbol prefix).
static inline void strip_leading_underscore(const char*& s, uint32_t& len) {
  if (s && len > 0u && s[0] == '_') {
    ++s;
    --len;
  }
}

static inline uint32_t resolve_copy_local(const IrInst* insts, uint32_t inst_count, uint32_t id) {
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

static uint32_t collect_call_args(
    const IrInst& call_ins,
    const PhiArg* call_args,
    uint32_t call_arg_count,
    uint32_t out_args[16]) {
  uint32_t n = 0u;
  if (call_args && call_ins.phi_cnt > 0u) {
    const uint32_t end = call_ins.phi_off + static_cast<uint32_t>(call_ins.phi_cnt);
    if (end <= call_arg_count) {
      for (uint32_t k = 0u; k < call_ins.phi_cnt && n < 16u; ++k) {
        out_args[n++] = call_args[call_ins.phi_off + k].val;
      }
      return n;
    }
  }
  // Legacy inline operands are positional too. Preserve internal holes.
  if (call_ins.src0 != kNoVal || call_ins.src1 != kNoVal || call_ins.src2 != kNoVal)
    out_args[n++] = call_ins.src0;
  if (call_ins.src1 != kNoVal || call_ins.src2 != kNoVal) out_args[n++] = call_ins.src1;
  if (call_ins.src2 != kNoVal) out_args[n++] = call_ins.src2;
  return n;
}

static const char* lookup_selector_by_addr(
    const ObjcSelectorTable* sel_table, uint64_t addr, uint32_t* out_len) {
  if (!sel_table || !sel_table->entries || sel_table->entry_count == 0u || addr == 0ULL) {
    return nullptr;
  }
  for (uint32_t i = 0u; i < sel_table->entry_count; ++i) {
    const ObjcSelectorEntry& e = sel_table->entries[i];
    if (e.addr == addr && e.selector && e.selector_len > 0u) {
      if (out_len) *out_len = e.selector_len;
      return e.selector;
    }
  }
  return nullptr;
}

// Trace an IR value (typically x1) back through OP_COPY / OP_MEM_LOAD / OP_LOAD / OP_ADDR_GLOBAL / OP_CONST
// to find a selector address in `sel_table`.
static bool resolve_selector_from_val(
    const IrInst* insts,
    uint32_t inst_count,
    uint32_t sel_val,
    const ObjcSelectorTable* sel_table,
    char* out_sel,
    uint32_t out_cap,
    uint16_t* out_len) {
  if (!insts || !sel_table || sel_val == kNoVal) return false;
  // REG-SELREF: ADRP + LDR X1,[X8,#32] reads the selector at
  // 0x4020. ADD X1,X8,#32, LDR W1 and double loads do not prove it.
  // See test_objc_dispatch_display_native and decompile-engine-field.
  if (sel_table->slots_only) {
    sel_val = resolve_copy_local(insts, inst_count, sel_val);
    if (sel_val >= inst_count) return false;
    const auto& load = insts[sel_val];
    if (load.op != OP_MEM_LOAD || load.mem_bytes != 8u ||
        load.reg_class != REG_CLASS_GP || (load.mem_flags & IR_MEM_VOLATILE)) return false;
    sel_val = load.src0;
  }
  uint32_t cur = sel_val;
  for (uint32_t depth = 0u; depth < 8u; ++depth) {
    cur = resolve_copy_local(insts, inst_count, cur);
    if (cur == kNoVal || cur >= inst_count) return false;
    const IrInst& ins = insts[cur];
    if (ins.op == OP_ADDR_GLOBAL || ins.op == OP_CONST) {
      uint32_t slen = 0u;
      const char* s = lookup_selector_by_addr(sel_table, ins.imm, &slen);
      if (s && slen > 0u) {
        *out_len = static_cast<uint16_t>(copy_str(out_sel, out_cap, s, slen));
        return (*out_len > 0u);
      }
      return false;
    }
    if (ins.op == OP_MEM_LOAD || ins.op == OP_LOAD) {
      if (sel_table->slots_only) return false;
      // Load from selref pointer (e.g. ldr x1, [adrp+off]).
      cur = ins.src0;
      continue;
    }
    if (ins.op == OP_ADD) {
      // Base + const offset (e.g. adrp + lo12)
      uint32_t s0 = resolve_copy_local(insts, inst_count, ins.src0);
      uint32_t s1 = resolve_copy_local(insts, inst_count, ins.src1);
      if (s0 != kNoVal && s1 != kNoVal &&
          (insts[s0].op == OP_ADDR_GLOBAL || insts[s0].op == OP_CONST) &&
          insts[s1].op == OP_CONST) {
        const uint64_t addr = insts[s0].imm + insts[s1].imm;
        uint32_t slen = 0u;
        const char* s = lookup_selector_by_addr(sel_table, addr, &slen);
        if (s && slen > 0u) {
          *out_len = static_cast<uint16_t>(copy_str(out_sel, out_cap, s, slen));
          return (*out_len > 0u);
        }
      }
      return false;
    }
    break;
  }
  return false;
}

static uint8_t count_selector_colons(const char* sel, uint32_t len) {
  uint8_t cnt = 0u;
  for (uint32_t i = 0u; i < len; ++i) {
    if (sel[i] == ':' && cnt < kMaxObjcMsgArgs) ++cnt;
  }
  return cnt;
}

static const char* resolve_call_target_name(
    uint32_t inst_idx,
    uint64_t addr,
    const IrNameTable* name_table,
    const hex::decompiler::UserDecompileContext* user_ctx,
    const TilSymbolTable* til_syms,
    uint32_t* out_len) {
  if (name_table) {
    const IrCallSymbolEntry* ce = name_table->find_call_by_inst(inst_idx);
    if (ce && ce->name_len > 0u) {
      *out_len = ce->name_len;
      return ce->name;
    }
  }
  if (user_ctx && addr != 0ULL) {
    const char* un = user_ctx->lookup_name(addr);
    if (un && un[0] != '\0') {
      *out_len = cstr_len(un);
      return un;
    }
  }
  if (til_syms && til_syms->addr_syms && addr != 0ULL) {
    for (uint32_t i = 0u; i < til_syms->addr_sym_count; ++i) {
      const TilAddrSymbol& e = til_syms->addr_syms[i];
      if (e.addr == addr && e.name && e.name_len > 0u) {
        *out_len = e.name_len;
        return e.name;
      }
    }
  }
  *out_len = 0u;
  return nullptr;
}

static void append_val_name(
    uint32_t val,
    const IrNameTable* name_table,
    char* out_buf,
    uint32_t out_cap,
    uint32_t& pos) {
  if (val == kNoVal) {
    append_cstr(out_buf, out_cap, pos, "?");
    return;
  }
  if (name_table) {
    const IrVarNameEntry* ve = name_table->find_var_by_inst(val);
    if (ve && ve->final_name_len > 0u) {
      append_str(out_buf, out_cap, pos, ve->final_name, ve->final_name_len);
      return;
    }
  }
  append_char(out_buf, out_cap, pos, 'v');
  append_u32_dec(out_buf, out_cap, pos, val);
}

}  // namespace

uint8_t objc_slot_arity(const IrInst* insts, uint32_t count, uint32_t x1, const ObjcSelectorTable* slots) {
  char selector[kObjcSelectorCap];
  uint16_t len = 0;
  if (!slots || !slots->slots_only ||
      !resolve_selector_from_val(insts, count, x1, slots, selector, sizeof(selector), &len)) return 0;
  return count_selector_colons(selector, len);
}

// =============================================================================
// Public API Implementations
// =============================================================================

bool is_swift_mangled_name(const char* name, uint32_t len) {
  if (!name || len < 3u) return false;
  if (name[0] == '$' && (name[1] == 's' || name[1] == 'S')) return true;
  if (len >= 4u && name[0] == '_' && name[1] == '$' && (name[2] == 's' || name[2] == 'S')) return true;
  if (name[0] == '_' && name[1] == 'T' && (name[2] == '0' || name[2] == 'F')) return true;
  return false;
}

// #10201 (tests/decompiler/decompile-engine-field.test.mjs): preserve the
// punctuation in imp___stubs___objc_msgSend$foo: through naming so lowering
// prints [1 foo:3] for X0..X2 = 1,2,3. Only strip the import prefix for this
// exact stub form. Ordinary imports and versioned names still need sanitizing.
static hex::StringView raw_stub_selector(hex::StringView name) {
  constexpr hex::StringView import_prefix("imp___stubs__");
  constexpr hex::StringView send_prefix("objc_msgSend$");
  if (name.starts_with(import_prefix)) name = name.substr(import_prefix.size());
  if (!name.empty() && name[0] == '_') name = name.substr(1u);
  if (!name.starts_with(send_prefix)) return {};
  const auto selector = name.substr(send_prefix.size());
  if (selector.empty() || selector.size() >= kObjcSelectorCap) return {};
  if (!hex::objc::valid_selector(selector.data(), static_cast<uint32_t>(selector.size()))) return {};
  return selector;
}

// REG-OBJC-DISPATCH (test_objc_dispatch_display_native.cpp): preserve
// -[Bag last], but never splice a raw symbol with delimiters into a signature.
hex::StringView objc_method_selector(hex::StringView name) {
  if (name.size() < 6u || (name[0] != '-' && name[0] != '+') ||
      name[1] != '[' || name[name.size() - 1u] != ']') return {};
  const auto space = name.find(' ');
  if (space < 3u || space >= name.size() - 2u) return {};
  for (size_t i = 2; i < space; ++i) {
    const char c = name[i];
    if (!(c == '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
          (i > 2u && c >= '0' && c <= '9'))) return {};
  }
  auto sel = name.substr(space + 1u, name.size() - space - 2u);
  return hex::objc::valid_selector(sel.data(), static_cast<uint32_t>(sel.size())) ? sel : hex::StringView{};
}

// The naming and prototype passes accept only printable ASCII labels.
// Direct lowering can consume the original UTF-8 selector from the TIL.
hex::StringView objc_msgsend_stub_selector(hex::StringView name) {
  const auto selector = raw_stub_selector(name);
  for (size_t i = 0; i < selector.size(); ++i)
    if (static_cast<unsigned char>(selector[i]) >= 0x80u) return {};
  return selector;
}

ObjcSwiftCallKind classify_objc_swift_symbol(
    const char* name,
    uint32_t name_len,
    bool* out_is_super2,
    bool* out_is_stret,
    char* out_stub_sel,
    uint32_t out_stub_sel_cap,
    uint16_t* out_stub_sel_len) {
  if (out_is_super2) *out_is_super2 = false;
  if (out_is_stret) *out_is_stret = false;
  if (out_stub_sel && out_stub_sel_cap > 0u) out_stub_sel[0] = '\0';
  if (out_stub_sel_len) *out_stub_sel_len = 0u;
  if (!name || name_len == 0u) return CALL_KIND_NORMAL;

  const auto selector = raw_stub_selector({name, name_len});
  if (!selector.empty()) {
    if (out_stub_sel && out_stub_sel_cap > 0u) {
      const uint32_t copied = copy_str(out_stub_sel, out_stub_sel_cap, selector.data(),
                                       static_cast<uint32_t>(selector.size()));
      if (out_stub_sel_len) *out_stub_sel_len = static_cast<uint16_t>(copied);
    }
    return CALL_KIND_OBJC_MSG_SEND_STUB;
  }

  const char* s = name;
  uint32_t n = name_len;
  strip_leading_underscore(s, n);

  // objc_msgSendSuper / objc_msgSendSuper2 family
  if (str_eq_c(s, n, "objc_msgSendSuper2")) {
    if (out_is_super2) *out_is_super2 = true;
    return CALL_KIND_OBJC_MSG_SEND_SUPER;
  }
  if (str_eq_c(s, n, "objc_msgSendSuper2_stret")) {
    if (out_is_super2) *out_is_super2 = true;
    if (out_is_stret) *out_is_stret = true;
    return CALL_KIND_OBJC_MSG_SEND_SUPER;
  }
  if (str_eq_c(s, n, "objc_msgSendSuper")) {
    return CALL_KIND_OBJC_MSG_SEND_SUPER;
  }
  if (str_eq_c(s, n, "objc_msgSendSuper_stret")) {
    if (out_is_stret) *out_is_stret = true;
    return CALL_KIND_OBJC_MSG_SEND_SUPER;
  }

  // objc_msgSend family
  if (str_eq_c(s, n, "objc_msgSend") ||
      str_eq_c(s, n, "objc_msgSend_fpret") ||
      str_eq_c(s, n, "objc_msgSend_fp2ret")) {
    return CALL_KIND_OBJC_MSG_SEND;
  }
  if (str_eq_c(s, n, "objc_msgSend_stret")) {
    if (out_is_stret) *out_is_stret = true;
    return CALL_KIND_OBJC_MSG_SEND;
  }

  // ObjC ARC runtime calls
  uint32_t reg;
  const auto outlined = outlined_arc(s, n, reg);
  if (outlined != CALL_KIND_NORMAL) return outlined;
  if (str_eq_c(s, n, "objc_retain") ||
      str_eq_c(s, n, "objc_claimAutoreleasedReturnValue") ||
      str_eq_c(s, n, "objc_retainAutoreleasedReturnValue") ||
      str_eq_c(s, n, "objc_retainAutorelease") ||
      str_eq_c(s, n, "objc_retainAutoreleaseReturnValue") ||
      str_eq_c(s, n, "objc_loadWeakRetained") ||
      str_eq_c(s, n, "objc_unsafeClaimAutoreleasedReturnValue")) {
    return CALL_KIND_OBJC_ARC_RETAIN;
  }
  if (str_eq_c(s, n, "objc_release") ||
      str_eq_c(s, n, "objc_autorelease") ||
      str_eq_c(s, n, "objc_autoreleaseReturnValue") ||
      str_eq_c(s, n, "objc_destroyWeak")) {
    return CALL_KIND_OBJC_ARC_RELEASE;
  }
  if (str_eq_c(s, n, "objc_storeStrong")) {
    return CALL_KIND_OBJC_ARC_STORE_STRONG;
  }

  // Swift ARC retain family
  if (str_eq_c(s, n, "swift_retain") ||
      str_eq_c(s, n, "swift_retain_n") ||
      str_eq_c(s, n, "swift_bridgeObjectRetain") ||
      str_eq_c(s, n, "swift_bridgeObjectRetain_n") ||
      str_eq_c(s, n, "swift_unknownObjectRetain") ||
      str_eq_c(s, n, "swift_unknownObjectRetain_n") ||
      str_eq_c(s, n, "swift_weakRetain") ||
      str_eq_c(s, n, "swift_unownedRetain") ||
      str_eq_c(s, n, "swift_errorRetain")) {
    return CALL_KIND_SWIFT_ARC_RETAIN;
  }

  // Swift ARC release family
  if (str_eq_c(s, n, "swift_release") ||
      str_eq_c(s, n, "swift_release_n") ||
      str_eq_c(s, n, "swift_bridgeObjectRelease") ||
      str_eq_c(s, n, "swift_bridgeObjectRelease_n") ||
      str_eq_c(s, n, "swift_unknownObjectRelease") ||
      str_eq_c(s, n, "swift_unknownObjectRelease_n") ||
      str_eq_c(s, n, "swift_weakRelease") ||
      str_eq_c(s, n, "swift_unownedRelease") ||
      str_eq_c(s, n, "swift_errorRelease")) {
    return CALL_KIND_SWIFT_ARC_RELEASE;
  }

  // Swift object allocation / deallocation & error throwing
  if (str_eq_c(s, n, "swift_allocObject") ||
      str_eq_c(s, n, "swift_deallocObject") ||
      str_eq_c(s, n, "swift_deallocClassInstance")) {
    return CALL_KIND_SWIFT_ALLOC_DEALLOC;
  }
  if (str_eq_c(s, n, "swift_willThrow") ||
      str_eq_c(s, n, "swift_allocError") ||
      str_eq_c(s, n, "swift_errorInMain")) {
    return CALL_KIND_SWIFT_WILL_THROW;
  }

  return CALL_KIND_NORMAL;
}

void lower_objc_swift_ir(
    IrInst* insts,
    uint32_t inst_count,
    const PhiArg* call_args,
    uint32_t call_arg_count,
    const IrNameTable* name_table,
    const hex::decompiler::UserDecompileContext* user_ctx,
    const TilSymbolTable* til_syms,
    const ObjcSelectorTable* sel_table,
    const ObjcSwiftConfig* config,
    LoweredCallInfo* out_calls,
    uint32_t out_call_cap,
    uint32_t* out_call_count,
    SwiftAbiSummary* out_summary) {
  SwiftAbiSummary summary{};
  if (out_call_count) *out_call_count = 0u;
  if (!insts || inst_count == 0u) {
    if (out_summary) *out_summary = summary;
    return;
  }

  const ObjcSwiftConfig cfg = config ? *config : ObjcSwiftConfig{};
  bool is_swift = cfg.force_swift_abi;
  if (!is_swift && cfg.func_name && cfg.func_name_len > 0u) {
    is_swift = is_swift_mangled_name(cfg.func_name, cfg.func_name_len);
  }
  if (!is_swift && name_table && name_table->func_name_len > 0u) {
    is_swift = is_swift_mangled_name(name_table->func_name, name_table->func_name_len);
  }
  summary.is_swift_abi = is_swift;

  // 1. Swift ABI special register recognition & promotion (x20=self, x21=error, x22=async).
  if (is_swift) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      IrInst& ins = insts[i];
      if (ins.dead) continue;
      if (ins.op != OP_PARAM && ins.op != OP_CALLEE_SAVED) continue;
      if (ins.slot == kSlotX0 + 20u) {
        ins.op = OP_PARAM;
        summary.uses_swift_self = true;
        if (summary.swift_self_inst == kNoVal) summary.swift_self_inst = i;
      } else if (ins.slot == kSlotX0 + 21u) {
        ins.op = OP_PARAM;
        summary.uses_swift_error = true;
        if (summary.swift_error_inst == kNoVal) summary.swift_error_inst = i;
      } else if (ins.slot == kSlotX0 + 22u) {
        ins.op = OP_PARAM;
        summary.uses_swift_async = true;
        if (summary.swift_async_inst == kNoVal) summary.swift_async_inst = i;
      }
    }
  }

  // 2. Classify and lower OP_CALL / OP_TAILCALL instructions.
  uint32_t emitted = 0u;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = insts[i];
    if (ins.dead) continue;
    if (ins.op != OP_CALL && (ins.op != OP_TAILCALL || ins.subop != 0u)) continue;

    uint32_t sym_len = 0u;
    const char* sym_name = resolve_call_target_name(i, ins.imm, name_table, user_ctx, til_syms, &sym_len);
    if (!sym_name || sym_len == 0u) continue;

    bool is_super2 = false;
    bool is_stret = false;
    char stub_sel[kObjcSelectorCap];
    uint16_t stub_sel_len = 0u;
    const ObjcSwiftCallKind kind = classify_objc_swift_symbol(
        sym_name, sym_len, &is_super2, &is_stret, stub_sel, kObjcSelectorCap, &stub_sel_len);
    if (kind == CALL_KIND_NORMAL) continue;

    LoweredCallInfo info{};
    info.inst_idx = i;
    info.kind = kind;
    info.is_super = (kind == CALL_KIND_OBJC_MSG_SEND_SUPER) ? 1u : 0u;
    info.is_super2 = is_super2 ? 1u : 0u;
    info.is_stret = is_stret ? 1u : 0u;
    for (uint32_t k = 0u; k < kMaxObjcMsgArgs; ++k) info.msg_args[k] = kNoVal;
    info.selector[0] = '\0';

    uint32_t raw_args[16];
    // Method dispatch is a physical-register ABI. The generic call argument
    // list can concatenate GP and FP candidates or flatten aggregate pieces;
    // neither layout is an indexed array of x registers.
    uint32_t raw_argc = 0u;
    uint32_t arc_reg = 0;
    if (kind == CALL_KIND_OBJC_ARC_RETAIN || kind == CALL_KIND_OBJC_ARC_RELEASE) {
      strip_leading_underscore(sym_name, sym_len);
      outlined_arc(sym_name, sym_len, arc_reg);
    }
    if (cfg.call_snaps) {
      for (uint32_t n = 0u; n < cfg.call_snap_count; ++n) {
        if (cfg.call_snaps[n].call_inst != i) continue;
        raw_argc = 8u;  // AAPCS64 x0..x7; later arguments need stack/type evidence.
        for (uint32_t r = 0u; r < raw_argc; ++r) {
          const uint32_t reg = r == 0 ? arc_reg : r;
          const uint32_t v = resolve_copy_local(insts, inst_count, cfg.call_snaps[n].gp[reg]);
          raw_args[r] = v < inst_count && !insts[v].dead && insts[v].op != OP_CALL_CLOBBER
                            ? v : kNoVal;
        }
        break;
      }
      // Unknown without a matching register snapshot; do not guess from a
      // different encoding of call_args.
    } else if (!arc_reg) {
      raw_argc = collect_call_args(ins, call_args, call_arg_count, raw_args);
    }

    if (kind == CALL_KIND_OBJC_MSG_SEND ||
        kind == CALL_KIND_OBJC_MSG_SEND_SUPER ||
        kind == CALL_KIND_OBJC_MSG_SEND_STUB) {
      summary.objc_msgsend_count++;

      // For `_stret`, x0 is the hidden return buffer, so receiver starts at arg 1 (on x86/old ABI);
      // on ARM64 AAPCS64 indirect return uses x8 so x0 is still receiver, unless stret shifted.
      const uint32_t recv_pos = 0u;
      if (raw_argc > recv_pos) info.receiver_val = raw_args[recv_pos];

      uint32_t first_msg_arg = 2u;
      if (kind == CALL_KIND_OBJC_MSG_SEND_STUB) {
        info.selector_len = static_cast<uint16_t>(
            copy_str(info.selector, kObjcSelectorCap, stub_sel, stub_sel_len));
        info.selector_resolved = (info.selector_len > 0u) ? 1u : 0u;
        info.selector_val = kNoVal;
        // Darwin arm64 selector stubs overwrite x1 with the selector and
        // preserve x2 onward; they do not shift source arguments down.
        first_msg_arg = 2u;
      } else {
        if (raw_argc > 1u) {
          info.selector_val = raw_args[1u];
          if (resolve_selector_from_val(
                  insts, inst_count, info.selector_val, sel_table,
                  info.selector, kObjcSelectorCap, &info.selector_len)) {
            info.selector_resolved = 1u;
            info.initial_selector = sel_table->slots_only;
          }
        }
        first_msg_arg = 2u;
      }

      uint8_t expected_args = 0u;
      if (info.selector_resolved) {
        expected_args = count_selector_colons(info.selector, info.selector_len);
      } else if (raw_argc > first_msg_arg) {
        // B3-002: an unresolved selector and only X0/X1 cannot imply
        // six extra arguments. Preserve positions up to the first gap
        // (test_objc_snapshot_and_delimiters).
        while (expected_args < kMaxObjcMsgArgs && first_msg_arg + expected_args < raw_argc &&
               raw_args[first_msg_arg + expected_args] != kNoVal) ++expected_args;
      }

      uint8_t bound = 0u;
      for (uint8_t a = 0u; a < expected_args && (first_msg_arg + a) < raw_argc && bound < kMaxObjcMsgArgs; ++a) {
        info.msg_args[bound++] = raw_args[first_msg_arg + a];
      }
      info.msg_arg_count = bound;
      info.expected_arg_count = expected_args;
    } else if (kind == CALL_KIND_OBJC_ARC_RETAIN ||
               kind == CALL_KIND_OBJC_ARC_RELEASE ||
               kind == CALL_KIND_OBJC_ARC_STORE_STRONG) {
      info.is_arc_op = 1u;
      summary.objc_arc_count++;
      if (raw_argc > 0u) info.receiver_val = raw_args[0u];
      if (kind == CALL_KIND_OBJC_ARC_STORE_STRONG && raw_argc > 1u) {
        info.msg_args[0] = raw_args[1u];
        info.msg_arg_count = 1u;
      }
    } else if (kind == CALL_KIND_SWIFT_ARC_RETAIN) {
      info.is_arc_op = 1u;
      summary.swift_retain_count++;
      if (raw_argc > 0u) info.receiver_val = raw_args[0u];
    } else if (kind == CALL_KIND_SWIFT_ARC_RELEASE) {
      info.is_arc_op = 1u;
      summary.swift_release_count++;
      if (raw_argc > 0u) info.receiver_val = raw_args[0u];
    } else {
      if (raw_argc > 0u) info.receiver_val = raw_args[0u];
    }

    if (out_calls && emitted < out_call_cap) {
      out_calls[emitted] = info;
    }
    ++emitted;
  }

  if (out_call_count) *out_call_count = (out_calls && emitted > out_call_cap) ? out_call_cap : emitted;
  if (out_summary) *out_summary = summary;
}

uint32_t format_lowered_objc_call(
    const LoweredCallInfo& info,
    const IrNameTable* name_table,
    bool objc_c_syntax,
    char* out_buf,
    uint32_t out_cap,
    const hex::StringView* operand_text) {
  if (!out_buf || out_cap == 0u) return 0u;
  out_buf[0] = '\0';
  if (info.kind != CALL_KIND_OBJC_MSG_SEND &&
      info.kind != CALL_KIND_OBJC_MSG_SEND_SUPER &&
      info.kind != CALL_KIND_OBJC_MSG_SEND_STUB) {
    return 0u;
  }

  uint32_t pos = 0u;
  auto emit_operand = [&](uint32_t id, uint32_t pos_in_call) {
    if (operand_text) {
      const auto text = operand_text[pos_in_call];
      append_str(out_buf, out_cap, pos, text.data(), static_cast<uint32_t>(text.size()));
    } else {
      append_val_name(id, name_table, out_buf, out_cap, pos);
    }
  };

  if (objc_c_syntax || !info.selector_resolved) {
    // #10201 (test_ir_expr_naming_native.cpp): retain _stret in C
    // output for objc_msgSendSuper_stret and its sibling entry points.
    append_cstr(out_buf, out_cap, pos, "objc_msgSend");
    if (info.is_super2) append_cstr(out_buf, out_cap, pos, "Super2");
    else if (info.is_super) append_cstr(out_buf, out_cap, pos, "Super");
    if (info.is_stret) append_cstr(out_buf, out_cap, pos, "_stret");
    append_char(out_buf, out_cap, pos, '(');
    emit_operand(info.receiver_val, 0u);
    append_cstr(out_buf, out_cap, pos, ", ");
    if (info.selector_resolved) {
      append_char(out_buf, out_cap, pos, '"');
      append_str(out_buf, out_cap, pos, info.selector, info.selector_len);
      append_char(out_buf, out_cap, pos, '"');
    } else {
      append_val_name(info.selector_val, name_table, out_buf, out_cap, pos);
    }
    for (uint8_t i = 0u; i < info.msg_arg_count; ++i) {
      append_cstr(out_buf, out_cap, pos, ", ");
      emit_operand(info.msg_args[i], 1u + i);
    }
    append_char(out_buf, out_cap, pos, ')');
    return pos;
  }

  // Objective-C bracket syntax: [receiver sel] or [receiver part0:arg0 part1:arg1]
  append_char(out_buf, out_cap, pos, '[');
  if (info.is_super) {
    append_cstr(out_buf, out_cap, pos, "super");
  } else {
    emit_operand(info.receiver_val, 0u);
  }
  append_char(out_buf, out_cap, pos, ' ');

  const uint8_t colons = count_selector_colons(info.selector, info.selector_len);
  if (colons == 0u) {
    append_str(out_buf, out_cap, pos, info.selector, info.selector_len);
  } else {
    uint32_t part_start = 0u;
    uint8_t arg_idx = 0u;
    for (uint32_t i = 0u; i < info.selector_len; ++i) {
      if (info.selector[i] == ':') {
        if (arg_idx > 0u) append_char(out_buf, out_cap, pos, ' ');
        append_str(out_buf, out_cap, pos, info.selector + part_start, (i - part_start) + 1u);
        if (arg_idx < info.msg_arg_count) {
          emit_operand(info.msg_args[arg_idx], 1u + arg_idx);
        } else {
          append_cstr(out_buf, out_cap, pos, "?");
        }
        ++arg_idx;
        part_start = i + 1u;
      }
    }
    if (part_start < info.selector_len) {
      append_str(out_buf, out_cap, pos, info.selector + part_start, info.selector_len - part_start);
    }
  }

  append_char(out_buf, out_cap, pos, ']');
  // REG-SELREF: a writable slot may change at runtime. Keep the actual
  // load visible and distinguish the initial selector (decompile-engine-field).
  if (info.initial_selector) append_cstr(out_buf, out_cap, pos, " /* initial selector */");
  return pos;
}

}  // namespace hex::decompiler::ir
