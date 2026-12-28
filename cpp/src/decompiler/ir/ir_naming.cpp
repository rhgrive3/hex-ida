#include "decompiler/ir/ir_naming.hpp"
#include "decompiler/ir/ir_objc_swift.hpp"
#include "decompiler/ir/c_ast.hpp"

namespace hex::decompiler::ir {

namespace {

static inline bool is_alpha(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
}

static inline bool is_digit(char c) {
  return c >= '0' && c <= '9';
}

static inline bool is_ident_start(char c) {
  return is_alpha(c) || c == '_';
}

static inline bool is_ident_char(char c) {
  return is_ident_start(c) || is_digit(c);
}

static inline bool is_valid_c_ident(const char* s, uint32_t len) {
  if (!s || len == 0u) return false;
  if (!is_ident_start(s[0])) return false;
  for (uint32_t i = 1u; i < len; ++i) {
    if (!is_ident_char(s[i])) return false;
  }
  return !is_reserved_c_cpp_keyword(s, len);
}

static inline uint32_t cstr_len(const char* s) {
  if (!s) return 0u;
  uint32_t n = 0u;
  while (s[n] != '\0') ++n;
  return n;
}

static inline bool str_eq(const char* a, uint32_t alen, const char* b, uint32_t blen) {
  if (alen != blen) return false;
  for (uint32_t i = 0u; i < alen; ++i) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

static inline bool str_eq_c(const char* a, uint32_t alen, const char* b) {
  const uint32_t blen = cstr_len(b);
  return str_eq(a, alen, b, blen);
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

static inline uint32_t format_u32_dec(char* dst, uint32_t cap, uint32_t val) {
  if (!dst || cap == 0u) return 0u;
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
  uint32_t out = 0u;
  while (n > 0u && out + 1u < cap) {
    dst[out++] = tmp[--n];
  }
  dst[out] = '\0';
  return out;
}

static inline uint32_t format_prefixed_u32(char* dst, uint32_t cap, char prefix, uint32_t num) {
  if (!dst || cap < 2u) {
    if (dst && cap > 0u) dst[0] = '\0';
    return 0u;
  }
  dst[0] = prefix;
  const uint32_t dlen = format_u32_dec(dst + 1u, cap - 1u, num);
  return 1u + dlen;
}

static inline uint32_t format_addr_fallback(
    char* dst, uint32_t cap, const char* prefix, uint64_t addr) {
  if (!dst || cap == 0u) return 0u;
  uint32_t pos = copy_str(dst, cap, prefix, cstr_len(prefix));
  static constexpr char kHex[] = "0123456789ABCDEF";
  char tmp[16];
  uint32_t n = 0u;
  if (addr == 0ULL) {
    tmp[n++] = '0';
  } else {
    while (addr > 0ULL && n < 16u) {
      tmp[n++] = kHex[addr & 0xFu];
      addr >>= 4u;
    }
  }
  while (n > 0u && pos + 1u < cap) {
    dst[pos++] = tmp[--n];
  }
  dst[pos] = '\0';
  return pos;
}

static const char* kReservedKeywords[] = {
    // C keywords
    "auto", "break", "case", "char", "const", "continue", "default", "do",
    "double", "else", "enum", "extern", "float", "for", "goto", "if",
    "inline", "int", "long", "register", "restrict", "return", "short",
    "signed", "sizeof", "static", "struct", "switch", "typedef", "union",
    "unsigned", "void", "volatile", "while", "_Alignas", "_Alignof", "_Atomic",
    "_Bool", "_Complex", "_Generic", "_Imaginary", "_Noreturn", "_Static_assert",
    "_Thread_local",
    // C++ keywords
    "alignas", "alignof", "asm", "bool", "catch", "class", "const_cast",
    "constexpr", "decltype", "delete", "dynamic_cast", "explicit", "export",
    "false", "friend", "mutable", "namespace", "new", "noexcept", "nullptr",
    "operator", "private", "protected", "public", "reinterpret_cast",
    "static_assert", "static_cast", "template", "this", "thread_local",
    "throw", "true", "try", "typeid", "typename", "using", "virtual",
    "wchar_t",
    // Common fixed-width C/IDA type identifiers
    "int8_t", "int16_t", "int32_t", "int64_t",
    "uint8_t", "uint16_t", "uint32_t", "uint64_t",
    "intptr_t", "uintptr_t", "size_t", "ssize_t", "ptrdiff_t",
    "int8", "int16", "int32", "int64",
    "uint8", "uint16", "uint32", "uint64",
};

static inline bool is_v_digit_name(const char* s, uint32_t len) {
  return s && len >= 2u && s[0] == 'v' && s[1] >= '0' && s[1] <= '9';
}

static bool is_name_used_in_scope(
    const IrNameTable& table, const char* cand, uint32_t cand_len,
    const IrVarNameEntry* exclude = nullptr) {
  if (table.func_name_len > 0u && str_eq(table.func_name, table.func_name_len, cand, cand_len)) {
    return true;
  }
  for (uint32_t i = 0u; i < table.var_count; ++i) {
    if (&table.vars[i] == exclude) continue;
    if (str_eq(table.vars[i].final_name, table.vars[i].final_name_len, cand, cand_len)) {
      return true;
    }
  }
  return false;
}

static bool inst_produces_local_var(const IrInst& ins) {
  if (ins.dead || ins.inlined) return false;
  switch (ins.op) {
    case OP_ATOMIC_STORE:
      return ins.reg_class == REG_CLASS_GP;
    case OP_NOP:
    case OP_PARAM:
    case OP_CALLEE_SAVED:
    case OP_CONST:
    case OP_FLAG_SUB:
    case OP_FLAG_ADD:
    case OP_FLAG_TST:
    case OP_FLAG_CCMP:
    case OP_FP_CMP:
    case OP_MEM_STORE:
    case OP_EXCLUSIVE_CLEAR:
    case OP_TAILCALL:
    case OP_SWITCH:
    case OP_TRAP:
      return false;
    default:
      return true;
  }
}

static const char* lookup_til_addr_sym(const TilSymbolTable* til, uint64_t addr, uint32_t* out_len) {
  if (!til || !til->addr_syms || til->addr_sym_count == 0u) return nullptr;
  for (uint32_t i = 0u; i < til->addr_sym_count; ++i) {
    const TilAddrSymbol& e = til->addr_syms[i];
    if (e.addr == addr && e.name && e.name_len > 0u) {
      if (out_len) *out_len = e.name_len;
      return e.name;
    }
  }
  return nullptr;
}

static const char* lookup_til_param_name(
    const TilSymbolTable* til, uint32_t ordinal, uint32_t* out_len) {
  if (!til || !til->param_names || til->param_name_count == 0u) return nullptr;
  for (uint32_t i = 0u; i < til->param_name_count; ++i) {
    const TilParamName& e = til->param_names[i];
    if (e.param_ordinal == ordinal && e.name && e.name_len > 0u) {
      if (out_len) *out_len = e.name_len;
      return e.name;
    }
  }
  return nullptr;
}

static const char* lookup_til_local_name(
    const TilSymbolTable* til, uint32_t slot, uint32_t* out_len) {
  if (!til || !til->local_names || til->local_name_count == 0u || slot == kNoVal) return nullptr;
  for (uint32_t i = 0u; i < til->local_name_count; ++i) {
    const TilLocalName& e = til->local_names[i];
    if (e.slot == slot && e.name && e.name_len > 0u) {
      if (out_len) *out_len = e.name_len;
      return e.name;
    }
  }
  return nullptr;
}

// Compute deterministic ABI ordering key for OP_PARAM instructions:
// GP x0..x7 first, then VEC v0..v7, then Swift x20/x21/x22, then other slots/stack args.
static uint32_t param_sort_key(const IrInst& ins) {
  const uint32_t s = ins.slot;
  if (s <= kSlotX0 + 7u) return s;                        // 0..7   : x0..x7
  if (s >= kSlotV0 && s <= kSlotV0 + 7u) return 16u + (s - kSlotV0);  // 16..23 : v0..v7
  if (s == kSlotX0 + 20u) return 32u;                     // swift_self
  if (s == kSlotX0 + 21u) return 33u;                     // swift_error
  if (s == kSlotX0 + 22u) return 34u;                     // swift_async
  if (s < kNoVal) return 64u + s;
  return 0xFFFFFF00u;
}

// Resolve a candidate identifier against reserved keywords and existing scope names,
// appending `_1`, `_2`, ... deterministically on any conflict.
static uint32_t resolve_unique_ident(
    const IrNameTable& table,
    const char* raw_cand,
    uint32_t raw_len,
    char* out_buf,
    uint32_t out_cap,
    bool* out_had_collision,
    const char* reserved_type = nullptr,
    const IrVarNameEntry* exclude = nullptr) {
  if (out_had_collision) *out_had_collision = false;
  char clean[kIrNameCap];
  uint32_t clean_len = sanitize_identifier(raw_cand, raw_len, clean, kIrNameCap);
  if (clean_len == 0u) {
    clean[0] = 'v';
    clean[1] = '\0';
    clean_len = 1u;
  }

  if (!(reserved_type && str_eq_c(clean, clean_len, reserved_type)) &&
      !is_reserved_c_cpp_keyword(clean, clean_len) &&
      !is_name_used_in_scope(table, clean, clean_len, exclude)) {
    return copy_str(out_buf, out_cap, clean, clean_len);
  }

  if (out_had_collision) *out_had_collision = true;
  for (uint32_t suffix = 1u; suffix < 10000u; ++suffix) {
    char num_buf[16];
    const uint32_t num_len = format_u32_dec(num_buf, sizeof(num_buf), suffix);
    const uint32_t max_base = (out_cap > num_len + 2u) ? (out_cap - num_len - 2u) : 1u;
    const uint32_t kept = (clean_len > max_base) ? max_base : clean_len;

    char trial[kIrNameCap];
    uint32_t pos = 0u;
    for (uint32_t i = 0u; i < kept && pos + 1u < kIrNameCap; ++i) trial[pos++] = clean[i];
    if (pos + 1u < kIrNameCap) trial[pos++] = '_';
    for (uint32_t i = 0u; i < num_len && pos + 1u < kIrNameCap; ++i) trial[pos++] = num_buf[i];
    trial[pos] = '\0';

    if (!is_reserved_c_cpp_keyword(trial, pos) &&
        !is_name_used_in_scope(table, trial, pos, exclude)) {
      return copy_str(out_buf, out_cap, trial, pos);
    }
  }
  return copy_str(out_buf, out_cap, clean, clean_len);
}

}  // namespace

// =============================================================================
// Public API Implementations
// =============================================================================

// HEX-AUD-025: assign_ir_names stores parameters in [0, param_count) (<=64)
// and locals in [param_count, var_count) in strictly ascending inst_idx order;
// binary-search the local range to avoid O(V) per-lookup scans in ir_c_backend.
const IrVarNameEntry* IrNameTable::find_var_by_inst(uint32_t inst_idx) const {
  if (!vars || var_count == 0u) return nullptr;
  const uint32_t p_end = (param_count <= var_count) ? param_count : var_count;
  for (uint32_t i = 0u; i < p_end; ++i) {
    if (vars[i].inst_idx == inst_idx) return &vars[i];
  }
  uint32_t lo = p_end;
  uint32_t hi = var_count;
  while (lo < hi) {
    const uint32_t mid = lo + ((hi - lo) >> 1u);
    const uint32_t mv = vars[mid].inst_idx;
    if (mv == inst_idx) return &vars[mid];
    if (mv < inst_idx) lo = mid + 1u;
    else hi = mid;
  }
  return nullptr;
}

// HEX-AUD-025: calls[0..call_count) are populated in strictly ascending inst_idx order.
const IrCallSymbolEntry* IrNameTable::find_call_by_inst(uint32_t inst_idx) const {
  if (!calls || call_count == 0u) return nullptr;
  uint32_t lo = 0u;
  uint32_t hi = call_count;
  while (lo < hi) {
    const uint32_t mid = lo + ((hi - lo) >> 1u);
    const uint32_t mv = calls[mid].inst_idx;
    if (mv == inst_idx) return &calls[mid];
    if (mv < inst_idx) lo = mid + 1u;
    else hi = mid;
  }
  return nullptr;
}

bool is_reserved_c_cpp_keyword(const char* name, uint32_t len) {
  if (!name || len == 0u) return false;
  const uint32_t count = static_cast<uint32_t>(sizeof(kReservedKeywords) / sizeof(kReservedKeywords[0]));
  for (uint32_t i = 0u; i < count; ++i) {
    if (str_eq_c(name, len, kReservedKeywords[i])) return true;
  }
  return false;
}

uint32_t sanitize_identifier(const char* src, uint32_t src_len, char* dst, uint32_t dst_cap) {
  if (!dst || dst_cap == 0u) return 0u;
  dst[0] = '\0';
  if (!src || src_len == 0u) return 0u;

  uint32_t pos = 0u;
  if (!is_ident_start(src[0]) && is_digit(src[0])) {
    if (pos + 1u < dst_cap) dst[pos++] = '_';
  }
  for (uint32_t i = 0u; i < src_len && pos + 1u < dst_cap; ++i) {
    const char c = src[i];
    if (is_ident_char(c)) {
      dst[pos++] = c;
    } else {
      dst[pos++] = '_';
    }
  }
  dst[pos] = '\0';
  return pos;
}

uint32_t resolve_void_imp_names(IrNameTable& table, IrVarNameEntry& receiver,
    const hex::decompiler::UserDecompileContext& ctx, char (&selector)[kIrNameCap]) {
  // #10212 (test_objc_dispatch_display_native, void_aliases): X1 has no
  // SSA entry for "ldr x0, [x0, #8]; ret". Resolve its explicit a2 name
  // before _cmd, just as the existing physical a1 name wins over self.
  const char* cmd = ctx.lookup_var_rename("a2");
  if (!cmd) cmd = ctx.lookup_var_rename("_cmd");
  if (receiver.renamed_by_user && !cmd) return 0u;

  const char* self = receiver.renamed_by_user ? receiver.final_name : ctx.lookup_var_rename("self");
  // Leave the default receiver as a1 if the selector explicitly owns self.
  if (!self) self = cmd && str_eq_c(cmd, cstr_len(cmd), "self") ? "a1" : "self";
  // #10212 (void_aliases): self -> a1 may reuse the receiver's own
  // binding. Still reserve every other variable and the selector type.
  receiver.final_name_len = static_cast<uint16_t>(resolve_unique_ident(
      table, self, cstr_len(self), receiver.final_name, kIrNameCap, nullptr, "SEL", &receiver));
  if (!cmd) cmd = "_cmd";
  return resolve_unique_ident(table, cmd, cstr_len(cmd), selector, kIrNameCap, nullptr);
}

void assign_ir_names(
    IrInst* insts,
    uint32_t inst_count,
    const hex::decompiler::UserDecompileContext* user_ctx,
    const TilSymbolTable* til_syms,
    const IrNamingConfig* config,
    IrNameTable* out_table) {
  if (!out_table) return;
  const IrNamingConfig cfg = config ? *config : IrNamingConfig{};

  out_table->var_count = 0u;
  out_table->call_count = 0u;
  out_table->func_name_len = 0u;
  out_table->func_renamed_by_user = 0u;
  out_table->func_named_by_til = 0u;
  out_table->func_name[0] = '\0';
  out_table->param_count = 0u;
  out_table->local_count = 0u;
  out_table->user_rename_count = 0u;
  out_table->til_name_count = 0u;
  out_table->collision_count = 0u;

  // B6-008 (test_sanitized_symbol_collisions): switch and switch_1
  // must not both call switch_1. Reserve original identifiers even if
  // their calls occur later. Repeated uses of one spelling share a label.
  hex::StringView function_source;
  auto sanitize_sym = [&](const char* raw, uint32_t raw_len, char* dst, uint32_t cap) -> uint16_t {
    const hex::StringView source(raw, raw_len);
    if (dst == out_table->func_name) function_source = source;
    uint32_t len = sanitize_identifier(raw, raw_len, dst, cap);
    if (len == 0u) len = copy_str(dst, cap, "sym", 3u);
    const bool keyword = is_reserved_c_cpp_keyword(dst, len);
    if (!keyword && str_eq(raw, raw_len, dst, len)) return static_cast<uint16_t>(len);

    auto taken = [&]() {
      if (user_ctx && user_ctx->names) {
        for (uint32_t i = 0; i < user_ctx->name_count; ++i) {
          const auto& s = user_ctx->names[i];
          if (str_eq(s.name, s.name_len, dst, len)) return true;
        }
      }
      if (til_syms && til_syms->addr_syms) {
        for (uint32_t i = 0; i < til_syms->addr_sym_count; ++i) {
          const auto& s = til_syms->addr_syms[i];
          if (s.name && str_eq(s.name, s.name_len, dst, len)) return true;
        }
      }
      // B6-008: sub-ABC preceding a call to unnamed 0xABC must not
      // consume its sub_ABC fallback. Check possible address names before
      // assigning aliases, independent of call order (test_sanitized_symbol_collisions).
      if (insts && len >= 5u && len <= 20u &&
          (str_eq(dst, 4u, "sub_", 4u) || str_eq(dst, 4u, "unk_", 4u))) {
        for (uint32_t i = 0; i < inst_count; ++i) {
          const IrInst& ins = insts[i];
          if (ins.dead || (ins.op != OP_CALL && ins.op != OP_TAILCALL && ins.op != OP_ADDR_GLOBAL))
            continue;
          char label[21];
          const auto n = format_addr_fallback(label, sizeof(label),
              ins.op == OP_ADDR_GLOBAL ? "unk_" : "sub_", ins.imm);
          if (str_eq(label, n, dst, len)) return true;
        }
      }
      if (source != function_source && is_name_used_in_scope(*out_table, dst, len)) return true;
      for (uint32_t i = 0; i < out_table->call_count; ++i) {
        const auto& c = out_table->calls[i];
        if (!str_eq(c.name, c.name_len, dst, len)) continue;
        uint32_t n = 0u;
        const char* prev = c.from_user_ctx ? user_ctx->lookup_name(c.target_addr)
                                         : lookup_til_addr_sym(til_syms, c.target_addr, &n);
        if (c.from_user_ctx) n = cstr_len(prev);
        if (!prev || !str_eq(prev, n, raw, raw_len)) return true;
      }
      return false;
    };
    // Truncate only the stem. Both symbol buffers fit '_' plus any
    // decimal uint32_t suffix and its terminator.
    const uint32_t stem = len;
    for (uint32_t suffix = 1u; (suffix == 1u && keyword) || taken(); ++suffix) {
      char digits[11];
      const uint32_t n = format_u32_dec(digits, sizeof(digits), suffix);
      len = stem < cap - n - 2u ? stem : cap - n - 2u;
      dst[len++] = '_';
      len += copy_str(dst + len, cap - len, digits, n);
    }
    return static_cast<uint16_t>(len);
  };

  // 1. Resolve function name (UserDecompileContext -> TIL -> default_func_name -> sub_<addr>).
  // A self-call reuses the function name only when the source name was already
  // a valid C identifier; a sanitized display name is not a callable symbol.
  bool func_name_is_c_ident = false;
  if (user_ctx && user_ctx->has_func_name()) {
    func_name_is_c_ident = is_valid_c_ident(user_ctx->func_name, user_ctx->func_name_len);
    out_table->func_name_len =
        sanitize_sym(user_ctx->func_name, user_ctx->func_name_len, out_table->func_name, kIrSymbolCap);
    out_table->func_renamed_by_user = 1u;
  } else {
    uint32_t til_len = 0u;
    const char* til_fn = (cfg.func_addr != 0ULL) ? lookup_til_addr_sym(til_syms, cfg.func_addr, &til_len) : nullptr;
    if (til_fn && til_len > 0u) {
      func_name_is_c_ident = is_valid_c_ident(til_fn, til_len);
      out_table->func_name_len =
          sanitize_sym(til_fn, til_len, out_table->func_name, kIrSymbolCap);
      out_table->func_named_by_til = 1u;
      out_table->til_name_count++;
    } else if (cfg.default_func_name && cfg.default_func_name_len > 0u) {
      func_name_is_c_ident = is_valid_c_ident(cfg.default_func_name, cfg.default_func_name_len);
      out_table->func_name_len =
          sanitize_sym(cfg.default_func_name, cfg.default_func_name_len, out_table->func_name, kIrSymbolCap);
    } else {
      out_table->func_name_len = static_cast<uint16_t>(
          format_addr_fallback(out_table->func_name, kIrSymbolCap, "sub_", cfg.func_addr));
    }
  }

  if (!insts || inst_count == 0u) return;

  // Reset var_idx on all instructions before naming.
  for (uint32_t i = 0u; i < inst_count; ++i) {
    insts[i].var_idx = -1;
  }

  // 2. Collect OP_PARAM instructions and sort deterministically by ABI slot order.
  static constexpr uint32_t kMaxParams = 64u;
  uint32_t param_insts[kMaxParams];
  uint32_t n_params = 0u;
  for (uint32_t i = 0u; i < inst_count && n_params < kMaxParams; ++i) {
    if (!insts[i].dead && insts[i].op == OP_PARAM &&
        insts[i].reg_class != REG_CLASS_MEM &&
        insts[i].reg_class != REG_CLASS_FLAGS) {
      param_insts[n_params++] = i;
    }
  }
  // Insertion sort (deterministic, stable on ties by inst_idx).
  for (uint32_t i = 1u; i < n_params; ++i) {
    const uint32_t cur = param_insts[i];
    const uint32_t cur_key = param_sort_key(insts[cur]);
    uint32_t j = i;
    while (j > 0u) {
      const uint32_t prev = param_insts[j - 1u];
      const uint32_t prev_key = param_sort_key(insts[prev]);
      if (prev_key < cur_key || (prev_key == cur_key && prev < cur)) break;
      param_insts[j] = prev;
      --j;
    }
    param_insts[j] = cur;
  }

  // #10212 (test_objc_alias_priority): a later explicit a3 -> self
  // or a local -> _cmd wins over synthesis. Compare sanitized spellings
  // before assigning the first parameter, independent of definition order.
  auto reserved_alias = [&](const char* alias) {
    auto matches = [&](const char* name, uint32_t len) {
      char clean[kIrNameCap];
      return len == 4u && sanitize_identifier(name, len, clean, kIrNameCap) == 4u &&
          str_eq(clean, 4u, alias, 4u);
    };
    if (user_ctx && user_ctx->var_renames)
      for (uint32_t i = 0; i < user_ctx->var_rename_count; ++i) {
        const auto& v = user_ctx->var_renames[i];
        if (matches(v.new_name, v.new_len)) return true;
      }
    if (til_syms && til_syms->param_names)
      for (uint32_t i = 0; i < til_syms->param_name_count; ++i) {
        const auto& v = til_syms->param_names[i];
        if (matches(v.name, v.name_len)) return true;
      }
    if (til_syms && til_syms->local_names)
      for (uint32_t i = 0; i < til_syms->local_name_count; ++i) {
        const auto& v = til_syms->local_names[i];
        if (matches(v.name, v.name_len)) return true;
      }
    return false;
  };

  // 3. Name parameters (a1..aN or swift_self/swift_error/swift_async).
  // HEX-AUD-025: Track whether any non-default name starts with "v<digit>".
  // When false, monotonically increasing default local names v1..vN cannot
  // collide with reserved keywords, func_name, params, or earlier locals,
  // avoiding the O(V^2) full-table scan in resolve_unique_ident.
  bool any_v_digit_name = is_v_digit_name(out_table->func_name, out_table->func_name_len);
  uint32_t a_ordinal = 0u;
  for (uint32_t p = 0u; p < n_params; ++p) {
    if (!out_table->vars || out_table->var_count >= out_table->var_cap) break;
    const uint32_t idx = param_insts[p];
    IrInst& ins = insts[idx];

    IrVarNameEntry entry{};
    entry.inst_idx = idx;
    entry.slot = ins.slot;

    bool is_swift_special = false;
    if (cfg.is_swift_abi && (ins.slot == kSlotX0 + 20u || ins.slot == kSlotX0 + 21u || ins.slot == kSlotX0 + 22u)) {
      is_swift_special = true;
      entry.kind = IR_VAR_SWIFT_SPECIAL;
      const char* sname = (ins.slot == kSlotX0 + 20u)
                              ? "swift_self"
                              : (ins.slot == kSlotX0 + 21u ? "swift_error" : "swift_async");
      entry.base_name_len = static_cast<uint16_t>(copy_str(entry.base_name, kIrNameCap, sname, cstr_len(sname)));
    } else {
      // Name by ABI position, not by order of use: x0..x7 -> a1..a8,
      // v0..v7 -> fa1..fa8. Any other register read before it is written is
      // not an argument; it is named after the register (in_x9, in_sp, ...).
      entry.kind = IR_VAR_PARAM;
      const uint32_t sl = ins.slot;
      if (sl <= kSlotX0 + 7u) {
        a_ordinal = sl - kSlotX0 + 1u;
        entry.base_name_len = static_cast<uint16_t>(format_prefixed_u32(entry.base_name, kIrNameCap, 'a', a_ordinal));
      } else if (sl >= kSlotV0 && sl <= kSlotV0 + 7u) {
        a_ordinal = 0u;  // no TIL lookup for FP positions
        char tmp[kIrNameCap];
        const uint32_t n = format_prefixed_u32(tmp, kIrNameCap, 'a', sl - kSlotV0 + 1u);
        entry.base_name[0] = 'f';
        uint32_t k = 0u;
        for (; k < n && k + 2u < kIrNameCap; ++k) entry.base_name[1u + k] = tmp[k];
        entry.base_name[1u + k] = '\0';
        entry.base_name_len = static_cast<uint16_t>(1u + k);
      } else {
        a_ordinal = 0u;
        const char* pre = (sl == kSlotSP) ? "in_sp" : (reg_slot_is_vec(sl) ? "in_v" : "in_x");
        uint32_t k = 0u;
        while (pre[k] != '\0' && k + 1u < kIrNameCap) { entry.base_name[k] = pre[k]; ++k; }
        if (sl != kSlotSP) {
          uint32_t num = reg_slot_is_vec(sl) ? (sl - kSlotV0) : (sl - kSlotX0);
          char d[4]; uint32_t nd = 0u;
          do { d[nd++] = static_cast<char>('0' + num % 10u); num /= 10u; } while (num != 0u && nd < 3u);
          while (nd > 0u && k + 1u < kIrNameCap) entry.base_name[k++] = d[--nd];
        }
        entry.base_name[k] = '\0';
        entry.base_name_len = static_cast<uint16_t>(k);
      }
    }

    // Priority: UserDecompileContext rename > TIL parameter name > base IDA/Swift name.
    const char* cand = entry.base_name;
    uint32_t cand_len = entry.base_name_len;

    const char* user_ren = user_ctx ? user_ctx->lookup_var_rename(entry.base_name, entry.base_name_len) : nullptr;
    if (user_ren && user_ren[0] != '\0') {
      cand = user_ren;
      cand_len = cstr_len(user_ren);
      entry.renamed_by_user = 1u;
      out_table->user_rename_count++;
    } else if (!is_swift_special) {
      uint32_t til_plen = 0u;
      const char* til_p = (a_ordinal > 0u) ? lookup_til_param_name(til_syms, a_ordinal, &til_plen) : nullptr;
      if (til_p && til_plen > 0u) {
        cand = til_p;
        cand_len = til_plen;
        entry.named_by_til = 1u;
        out_table->til_name_count++;
      }
    }

    // REG-OBJC-DISPATCH: use the ABI slot before bracket expressions are
    // rendered. Explicit names still win (test_objc_dispatch_display_native).
    if (cfg.objc_method && !user_ren && !entry.named_by_til && ins.slot <= kSlotX0 + 1u) {
      const char* alias = ins.slot == kSlotX0 ? "self" : "_cmd";
      if (!reserved_alias(alias)) {
        cand = alias;
        cand_len = 4u;
      }
    }
    // #10090: only a proven receiver may be spelled 'this' in the
    // display. A user rename takes precedence and ordinary C++ keywords
    // remain reserved. See test_ir_decompile_e2e_native.cpp.
    const bool receiver = cfg.display_receiver && !user_ren && user_ctx &&
        user_ctx->is_arm64_receiver(entry.base_name, entry.base_name_len) &&
        !is_name_used_in_scope(*out_table, "this", 4u);
    bool collided = false;
    entry.final_name_len = static_cast<uint16_t>(receiver
        ? copy_str(entry.final_name, kIrNameCap, "this", 4u)
        : resolve_unique_ident(*out_table, cand, cand_len, entry.final_name, kIrNameCap, &collided));
    if (collided) {
      entry.collision_resolved = 1u;
      out_table->collision_count++;
    }
    if (is_v_digit_name(entry.final_name, entry.final_name_len)) {
      any_v_digit_name = true;
    }

    const uint32_t var_idx = out_table->var_count++;
    out_table->vars[var_idx] = entry;
    ins.var_idx = static_cast<int32_t>(var_idx);
    out_table->param_count++;
  }

  // 4. Name local variables (v1..vN) in deterministic IR definition order.
  uint32_t v_ordinal = 0u;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (!out_table->vars || out_table->var_count >= out_table->var_cap) break;
    IrInst& ins = insts[i];
    if (!inst_produces_local_var(ins)) continue;

    ++v_ordinal;
    IrVarNameEntry entry{};
    entry.inst_idx = i;
    entry.slot = ins.slot;
    entry.kind = IR_VAR_LOCAL;
    entry.base_name_len = static_cast<uint16_t>(format_prefixed_u32(entry.base_name, kIrNameCap, 'v', v_ordinal));

    const char* cand = entry.base_name;
    uint32_t cand_len = entry.base_name_len;

    const char* user_ren = user_ctx ? user_ctx->lookup_var_rename(entry.base_name, entry.base_name_len) : nullptr;
    if (user_ren && user_ren[0] != '\0') {
      cand = user_ren;
      cand_len = cstr_len(user_ren);
      entry.renamed_by_user = 1u;
      out_table->user_rename_count++;
    } else {
      uint32_t til_llen = 0u;
      const char* til_l = lookup_til_local_name(til_syms, ins.slot, &til_llen);
      if (til_l && til_llen > 0u) {
        cand = til_l;
        cand_len = til_llen;
        entry.named_by_til = 1u;
        out_table->til_name_count++;
      }
    }

    if (!any_v_digit_name && !entry.renamed_by_user && !entry.named_by_til) {
      entry.final_name_len = static_cast<uint16_t>(
          copy_str(entry.final_name, kIrNameCap, entry.base_name, entry.base_name_len));
    } else {
      bool collided = false;
      entry.final_name_len = static_cast<uint16_t>(
          resolve_unique_ident(*out_table, cand, cand_len, entry.final_name, kIrNameCap, &collided));
      if (collided) {
        entry.collision_resolved = 1u;
        out_table->collision_count++;
      }
      if (is_v_digit_name(entry.final_name, entry.final_name_len)) {
        any_v_digit_name = true;
      }
    }

    const uint32_t var_idx = out_table->var_count++;
    out_table->vars[var_idx] = entry;
    ins.var_idx = static_cast<int32_t>(var_idx);
    out_table->local_count++;
  }

  // 5. Resolve call target and global address symbol names directly on IR instructions.
  if (out_table->calls && out_table->call_cap > 0u) {
    for (uint32_t i = 0u; i < inst_count && out_table->call_count < out_table->call_cap; ++i) {
      const IrInst& ins = insts[i];
      if (ins.dead) continue;
      if (ins.op != OP_CALL && ins.op != OP_TAILCALL && ins.op != OP_ADDR_GLOBAL) continue;

      const uint64_t addr = ins.imm;
      IrCallSymbolEntry cent{};
      cent.inst_idx = i;
      cent.target_addr = addr;

      const char* user_sym = (user_ctx && addr != 0ULL) ? user_ctx->lookup_name(addr) : nullptr;
      if (user_sym && user_sym[0] != '\0') {
        const uint32_t ulen = cstr_len(user_sym);
        cent.name_len = !objc_msgsend_stub_selector({user_sym, ulen}).empty()
            ? static_cast<uint16_t>(copy_str(cent.name, kIrCallSymbolCap, user_sym, ulen))
            : sanitize_sym(user_sym, ulen, cent.name, kIrCallSymbolCap);
        cent.from_user_ctx = 1u;
        cent.exact_identifier = is_valid_c_ident(user_sym, ulen) &&
            str_eq(user_sym, ulen, cent.name, cent.name_len);
      } else {
        uint32_t til_slen = 0u;
        const char* til_sym = (addr != 0ULL) ? lookup_til_addr_sym(til_syms, addr, &til_slen) : nullptr;
        if (til_sym && til_slen > 0u) {
          cent.name_len = !objc_msgsend_stub_selector({til_sym, til_slen}).empty()
              ? static_cast<uint16_t>(copy_str(cent.name, kIrCallSymbolCap, til_sym, til_slen))
              : sanitize_sym(til_sym, til_slen, cent.name, kIrCallSymbolCap);
          cent.from_til = 1u;
          cent.exact_identifier = is_valid_c_ident(til_sym, til_slen) &&
              str_eq(til_sym, til_slen, cent.name, cent.name_len);
          out_table->til_name_count++;
        } else if (ins.op != OP_ADDR_GLOBAL && cfg.func_addr != 0ULL && addr == cfg.func_addr &&
                   // B6-008: recursive calls use the same bounded spelling as the
                   // definition, including long valid identifiers.
                   out_table->func_name_len > 0u && func_name_is_c_ident &&
                   is_valid_c_ident(out_table->func_name, out_table->func_name_len)) {
          cent.name_len = static_cast<uint16_t>(
              copy_str(cent.name, kIrCallSymbolCap, out_table->func_name, out_table->func_name_len));
        } else {
          const char* pfx = (ins.op == OP_ADDR_GLOBAL) ? "unk_" : "sub_";
          cent.name_len = static_cast<uint16_t>(format_addr_fallback(cent.name, kIrCallSymbolCap, pfx, addr));
        }
      }
      out_table->calls[out_table->call_count++] = cent;
    }
  }
}

const char* resolve_ir_til_field_name(const hex::til::TilView& til, const IrType& base,
                                      const CType& emitted_base, uint32_t offset,
                                      const CType& element, uint64_t stride) {
  if (emitted_base.ptr_depth != 1u || element.ptr_depth != 0u ||
      (emitted_base.kind != CTYPE_CUSTOM && emitted_base.kind != CTYPE_STRUCT) ||
      base.name_len >= sizeof(base.name) ||
      emitted_base.custom_name != hex::StringView(base.name, base.name_len)) return nullptr;
  hex::til::TilField field{};
  const IrType ty = resolve_til_struct_field(til, base, offset, &field);
  if (ty.is_unknown() || ty.bit_width != element.width_bits ||
      (stride && field.struct_size != stride) ||
      field.name_len >= kIrNameCap || !is_valid_c_ident(field.name, field.name_len)) return nullptr;
  if ((ty.kind == TypeKind::INT_N && element.kind == CTYPE_INT) ||
      (ty.kind == TypeKind::UINT_N && element.kind == CTYPE_UINT) ||
      ((ty.kind == TypeKind::FLOAT || ty.kind == TypeKind::DOUBLE) && element.kind == CTYPE_FLOAT))
    return field.name;
  return nullptr;
}

const char* resolve_ir_struct_field_name(
    const hex::decompiler::UserDecompileContext* user_ctx,
    const IrNameTable* table,
    uint32_t base_inst_idx,
    uint32_t offset,
    const StructFieldEntry** field) {
  if (field) *field = nullptr;
  if (!user_ctx || !table) return nullptr;
  const IrVarNameEntry* var = table->find_var_by_inst(base_inst_idx);
  if (!var) return nullptr;
  // #10090: a local renamed "a2" is not the X1 receiver.
  const StructFieldEntry* fe = user_ctx->is_arm64_receiver(var->final_name, var->final_name_len)
      ? nullptr : user_ctx->lookup_struct_field(var->final_name, var->final_name_len, offset);
  if (!fe) {
    fe = user_ctx->lookup_struct_field(var->base_name, var->base_name_len, offset);
  }
  if (field) *field = fe;
  return (fe && fe->field_len > 0u) ? fe->field_name : nullptr;
}

}  // namespace hex::decompiler::ir
