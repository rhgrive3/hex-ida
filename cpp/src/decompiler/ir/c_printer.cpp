#include "decompiler/ir/c_printer.hpp"

namespace hex::decompiler::ir {

namespace {

static constexpr uint32_t kMaxPrintDepth = 128u;

// Fallback global names (`unk_<hex>`) referenced by a function, sorted by
// address. Bounded: past the cap the highest addresses stay undeclared.
struct UnkExternSet {
  static constexpr uint32_t kCap = 256u;
  static constexpr uint32_t kMaxDepth = 1024u;
  hex::StringView names[kCap];
  uint64_t addrs[kCap];
  uint32_t count = 0u;
};

static bool parse_prefixed_hex_ident(hex::StringView s, const char* prefix, size_t plen, uint64_t* out_addr) {
  if (s.size() <= plen || s.size() > plen + 16u) return false;
  for (size_t i = 0u; i < plen; ++i) {
    if (s[i] != prefix[i]) return false;
  }
  uint64_t v = 0ULL;
  for (size_t i = plen; i < s.size(); ++i) {
    const char c = s[i];
    uint64_t d;
    if (c >= '0' && c <= '9') d = static_cast<uint64_t>(c - '0');
    else if (c >= 'a' && c <= 'f') d = static_cast<uint64_t>(c - 'a' + 10);
    else if (c >= 'A' && c <= 'F') d = static_cast<uint64_t>(c - 'A' + 10);
    else return false;
    v = (v << 4u) | d;
  }
  *out_addr = v;
  return true;
}

static bool func_declares_name(const CFuncAst& func, hex::StringView name) {
  for (uint32_t i = 0u; func.params && i < func.param_count; ++i) {
    if (func.params[i].name == name) return true;
  }
  for (uint32_t i = 0u; func.locals && i < func.local_count; ++i) {
    if (func.locals[i].name == name) return true;
  }
  return false;
}

static bool is_c11_main_int_type(const CType& t) {
  if (t.ptr_depth != 0u || t.is_const) return false;
  if (t.kind == CTYPE_INT && (t.width_bits == 32u || t.width_bits == 0u)) return true;
  return t.kind == CTYPE_CUSTOM && t.custom_name == hex::StringView("int", 3u);
}

static bool is_c11_main_char_pp(const CType& t) {
  return !t.is_const && t.ptr_depth == 2u && t.kind == CTYPE_CUSTOM &&
         t.custom_name == hex::StringView("char", 4u);
}

static bool is_valid_c11_main_signature(const CFuncAst& func) {
  if (!is_c11_main_int_type(func.ret_type)) return false;
  if (func.param_count == 0u) return true;
  if (!func.params) return false;
  if (func.param_count != 2u && func.param_count != 3u) return false;
  if (!is_c11_main_int_type(func.params[0].type)) return false;
  if (!is_c11_main_char_pp(func.params[1].type)) return false;
  if (func.param_count == 3u && !is_c11_main_char_pp(func.params[2].type)) return false;
  return true;
}

static hex::StringView resolve_emitted_func_name(const CFuncAst& func) {
  if (func.name.empty()) return hex::StringView("sub_func", 8u);
  if (func.name == hex::StringView("main", 4u) && !is_valid_c11_main_signature(func)) {
    const hex::StringView alt("_main", 5u);
    if (!func_declares_name(func, alt)) return alt;
    return hex::StringView("fn_main", 7u);
  }
  return func.name;
}


static void unk_extern_add(UnkExternSet& set, const CFuncAst& func, hex::StringView name,
                           bool allow_unk, bool allow_g) {
  uint64_t addr = 0ULL;
  const bool matched =
      (allow_unk && parse_prefixed_hex_ident(name, "unk_", 4u, &addr)) ||
      (allow_g && parse_prefixed_hex_ident(name, "g_", 2u, &addr));
  if (!matched) return;
  uint32_t pos = 0u;
  while (pos < set.count && (set.addrs[pos] < addr ||
                             (set.addrs[pos] == addr && set.names[pos] < name))) {
    ++pos;
  }
  if (pos < set.count && set.addrs[pos] == addr && set.names[pos] == name) return;
  if (pos >= UnkExternSet::kCap) return;
  if (func_declares_name(func, name)) return;
  const uint32_t last = set.count < UnkExternSet::kCap ? set.count : UnkExternSet::kCap - 1u;
  for (uint32_t i = last; i > pos; --i) {
    set.names[i] = set.names[i - 1u];
    set.addrs[i] = set.addrs[i - 1u];
  }
  set.names[pos] = name;
  set.addrs[pos] = addr;
  if (set.count < UnkExternSet::kCap) ++set.count;
}


struct ExprVisitGuard {
  // Bounded four-way cache. Unlike a permanently saturated visited table,
  // later shared subtrees can still be cached. Evictions only cause rewalks.
  static constexpr uint32_t kCap = 2048u;
  static constexpr uint32_t kWays = 4u;
  static constexpr uint32_t kSets = kCap / kWays;
  static constexpr uint32_t kMaxSteps = 65536u;
  const CExpr* slots[kCap]{};
  uint8_t next[kSets]{};
  uint32_t steps = 0u;

  bool enter(const CExpr* e) {
    if (!e) return false;
    // Leaves must still be examined (e.g. a zero-argument external call).
    // They cannot recursively expand, and must not evict shared subtrees.
    if (!e->lhs && !e->rhs && !e->third && !e->arg_count) return true;
    uintptr_t h = reinterpret_cast<uintptr_t>(e) >> 4u;
    h ^= h >> 16u;
    h ^= h >> 9u;
    const uint32_t set = static_cast<uint32_t>(h) & (kSets - 1u);
    const uint32_t base = set * kWays;
    for (uint32_t w = 0u; w < kWays; ++w) {
      if (slots[base + w] == e) return false;
    }
    if (++steps > kMaxSteps) return false;
    const uint32_t way = next[set];
    slots[base + way] = e;
    next[set] = static_cast<uint8_t>((way + 1u) % kWays);
    return true;
  }
};

static void collect_unk_expr(UnkExternSet& set, ExprVisitGuard& guard, const CFuncAst& func,
                             const CExpr* e, uint32_t depth, bool allow_unk, bool allow_g) {
  if (!e || depth >= UnkExternSet::kMaxDepth || !guard.enter(e)) return;
  if (e->kind == CEXPR_VAR) unk_extern_add(set, func, e->text, allow_unk, allow_g);
  collect_unk_expr(set, guard, func, e->lhs, depth + 1u, allow_unk, allow_g);
  collect_unk_expr(set, guard, func, e->rhs, depth + 1u, allow_unk, allow_g);
  collect_unk_expr(set, guard, func, e->third, depth + 1u, allow_unk, allow_g);
  for (uint32_t i = 0u; e->args && i < e->arg_count; ++i) {
    collect_unk_expr(set, guard, func, e->args[i], depth + 1u, allow_unk, allow_g);
  }
}

enum class CallExternState : uint8_t {
  Empty = 0,
  CastOnly,
  DirectAgreed,
  DirectX0Widened,
  Conflict,
};

struct CallExternSet {
  static constexpr uint32_t kCap = 256u;
  static constexpr uint32_t kMaxDepth = kMaxPrintDepth;
  hex::StringView names[kCap]{};
  // Declared return type for DirectAgreed; unknown for CastOnly / DirectX0Widened.
  CType ret_types[kCap]{};
  // Canonical direct prototype, or an address-only X8 hint until
  // a direct site supplies the declaration.
  const CFuncSig* sigs[kCap]{};
  CallExternState state[kCap]{};
  // At least one unprototyped void direct site was observed (conflicts with
  // any prototyped call_sig on the same symbol, regardless of visit order).
  bool has_unproto_void[kCap]{};
  uint32_t x8_bridges = 0u;
  uint32_t stack_bridges = 0u;

  bool forwards_entry_x8 = false;
  bool reads_gp_results = false;
  bool needs_entry_stub() const { return stack_bridges || forwards_entry_x8; }
  bool needs_gp_bank() const { return reads_gp_results || ((x8_bridges | stack_bridges) & 0xffu) != 0u; }

  uint32_t count = 0u;
  bool incomplete = false;
  bool worklist_oom = false;
};

static CType normalize_decl_type(const CType& t) {
  if (t.kind == CTYPE_PTR && t.ptr_depth == 0u) {
    CType vp = CType::ptr_to(CType::void_t());
    vp.is_const = t.is_const;
    return vp;
  }
  return t;
}

static bool same_decl_type(const CType& a, const CType& b) {
  return normalize_decl_type(a).equals(normalize_decl_type(b));
}

static bool same_func_sig(const CFuncSig* a, const CFuncSig* b) {
  if (a == b) return true;
  if (!a || !b) return false;
  if (a->param_count != b->param_count || a->is_variadic != b->is_variadic ||
      a->indirect_result_x8 != b->indirect_result_x8 || a->x8_vector_inout != b->x8_vector_inout ||
      a->bridge_gp_results != b->bridge_gp_results) return false;
  if (!same_decl_type(a->ret_type, b->ret_type)) return false;
  for (uint32_t i = 0u; i < a->param_count; ++i) {
    if (!a->param_types || !b->param_types) return false;
    if (!same_decl_type(a->param_types[i], b->param_types[i])) return false;
  }
  return true;
}

static bool sig_requires_proto(const CFuncSig* sig) {
  if (!sig) return false;
  if (sig->is_variadic || sig->indirect_result_x8 || sig->x8_vector_inout) return true;
  for (uint32_t i = 0u; sig->param_types && i < sig->param_count; ++i) {
    const CType& pt = sig->param_types[i];
    if (pt.ptr_depth == 0u && pt.kind == CTYPE_FLOAT && pt.width_bits == 32u) return true;
    if (pt.ptr_depth == 0u && (pt.kind == CTYPE_INT || pt.kind == CTYPE_UINT) && pt.width_bits == 128u) return true;
  }
  return false;
}

static bool is_scalar_bool(const CType& t) {
  return t.kind == CTYPE_BOOL && t.ptr_depth == 0u;
}

static bool is_gp_int_type(const CType& t) {
  if (t.ptr_depth != 0u) return false;
  if (t.kind == CTYPE_BOOL) return true;
  return (t.kind == CTYPE_INT || t.kind == CTYPE_UINT) &&
         (t.width_bits == 0u || t.width_bits == 8u || t.width_bits == 16u ||
          t.width_bits == 32u || t.width_bits == 64u);
}

static bool is_data_ptr_type(const CType& t) {
  return (t.ptr_depth > 0u && t.kind != CTYPE_FUNC_PTR && t.kind != CTYPE_ARRAY &&
          t.kind != CTYPE_UNKNOWN) ||
         t.kind == CTYPE_PTR;
}

// A value the callee returns in X0 and that C can convert exactly: a data
// pointer is the 64-bit X value, a narrower integer is its low bits.
static bool is_x0_castable_ret(const CType& t) {
  if (is_data_ptr_type(t)) return true;
  return is_gp_int_type(t);
}

// A return type a site may declare when every site agrees on it.
static bool is_declarable_call_ret(const CType& t, const CFuncAst& func) {
  if (is_x0_castable_ret(t)) return true;
  if (t.ptr_depth == 0u && t.kind == CTYPE_VOID) return true;
  if (t.ptr_depth == 0u && t.kind == CTYPE_FLOAT &&
      (t.width_bits == 16u || t.width_bits == 32u || t.width_bits == 64u)) return true;
  if (t.ptr_depth == 0u && (t.kind == CTYPE_INT || t.kind == CTYPE_UINT) && t.width_bits == 128u) return true;
  if (t.ptr_depth == 0u && t.kind == CTYPE_CUSTOM) {
    // Exact scalar FP spellings supplied by the ARM64 ABI lowering.
    // In particular, never declare an arbitrary custom aggregate as a scalar.
    if (t.width_bits == 16u && t.custom_name == hex::StringView("__fp16", 6u)) return true;
    if (t.width_bits == 128u && t.custom_name == hex::StringView("long double", 11u)) return true;
    if (func.arm64_vec64_typedef && t.width_bits == 64u &&
        t.custom_name == hex::StringView("hex_vec64_t", 11u)) return true;
    if (func.arm64_vec128_typedef && t.width_bits == 128u &&
        t.custom_name == hex::StringView("hex_vec128_t", 12u)) return true;
  }
  return func.arm64_ret_typedef_mask != 0u && t.ptr_depth == 0u && t.kind == CTYPE_CUSTOM &&
         t.custom_name.size() >= 8u &&
         hex::StringView(t.custom_name.data(), 8u) == hex::StringView("hex_ret_", 8u);
}

static bool sv_equals_cstr(hex::StringView sv, const char* s) {
  size_t n = 0u;
  while (s[n] != '\0') ++n;
  return sv == hex::StringView(s, n);
}

static bool sv_starts_with(hex::StringView sv, const char* pfx) {
  size_t n = 0u;
  while (pfx[n] != '\0') ++n;
  return sv.size() >= n && hex::StringView(sv.data(), n) == hex::StringView(pfx, n);
}

// Functions and type-generic macros guaranteed by C99/C11 <math.h>.
static bool is_math_macro_name(hex::StringView name) {
  static constexpr const char* kExact[] = {
      "fpclassify", "isfinite", "isinf", "isnan", "isnormal", "signbit",
      "isgreater", "isgreaterequal", "isless", "islessequal",
      "islessgreater", "isunordered"};
  for (const char* m : kExact) {
    if (sv_equals_cstr(name, m)) return true;
  }
  return false;
}

static bool is_math_header_name(hex::StringView name) {
  if (name.empty()) return false;
  const char last = name[name.size() - 1u];
  const bool has_fl = (name.size() > 1u) && (last == 'f' || last == 'l');
  const hex::StringView trimmed = has_fl ? hex::StringView(name.data(), name.size() - 1u) : name;
  static constexpr const char* kBase[] = {
      "acos", "acosh", "asin", "asinh", "atan", "atan2", "atanh",
      "cbrt", "ceil", "copysign", "cos", "cosh",
      "erf", "erfc", "exp", "exp2", "expm1",
      "fabs", "fdim", "floor", "fma", "fmax", "fmin", "fmod", "frexp",
      "hypot", "ilogb",
      "ldexp", "lgamma", "llrint", "llround", "log", "log10", "log1p", "log2", "logb",
      "lrint", "lround",
      "modf", "nan", "nearbyint", "nextafter", "nexttoward",
      "pow",
      "remainder", "remquo", "rint", "round",
      "scalbln", "scalbn", "sin", "sinh", "sqrt",
      "tan", "tanh", "tgamma", "trunc",
      "__isnan", "__isinf", "__finite", "__signbit", "__fpclassify"};
  for (const char* m : kBase) {
    if (sv_equals_cstr(name, m) || (has_fl && sv_equals_cstr(trimmed, m))) return true;
  }
  return false;
}

enum class MathExtGuard : uint8_t {
  None = 0,
  MiscOnly,
  MiscOrXopen,
  MiscOrXopenPre2k,
  MiscOrXopenExtPre2k8,
  GnuOnly,
  GnuPre227,
};

// Non-standard POSIX/GNU <math.h> extensions whose visibility in glibc depends
// on compiler mode and feature-test macros. Each category matches the exact
// glibc <math.h> / <bits/mathcalls.h> visibility condition, guarded by
// defined(__GLIBC__) so non-glibc targets keep their extern declarations.
static MathExtGuard math_ext_guard(hex::StringView name) {
  if (name.empty()) return MathExtGuard::None;
  static constexpr const char* kMiscOnly[] = {
      "drem", "dremf", "dreml",
      "finite", "finitef", "finitel",
      "isinff", "isinfl",
      "j0f", "j0l", "j1f", "j1l", "jnf", "jnl",
      "lgamma_r", "lgammaf_r", "lgammal_r",
      "scalbf", "scalbl",
      "significand", "significandf", "significandl",
      "y0f", "y0l", "y1f", "y1l", "ynf", "ynl"};
  for (const char* m : kMiscOnly) {
    if (sv_equals_cstr(name, m)) return MathExtGuard::MiscOnly;
  }
  static constexpr const char* kMiscOrXopen[] = {
      "j0", "j1", "jn", "y0", "y1", "yn"};
  for (const char* m : kMiscOrXopen) {
    if (sv_equals_cstr(name, m)) return MathExtGuard::MiscOrXopen;
  }
  static constexpr const char* kMiscOrXopenPre2k[] = {
      "gamma", "gammaf", "gammal", "isnanf", "isnanl"};
  for (const char* m : kMiscOrXopenPre2k) {
    if (sv_equals_cstr(name, m)) return MathExtGuard::MiscOrXopenPre2k;
  }
  if (sv_equals_cstr(name, "scalb")) return MathExtGuard::MiscOrXopenExtPre2k8;
  static constexpr const char* kGnuOnly[] = {
      "sincos", "sincosf", "sincosl", "exp10", "exp10f", "exp10l"};
  for (const char* m : kGnuOnly) {
    if (sv_equals_cstr(name, m)) return MathExtGuard::GnuOnly;
  }
  static constexpr const char* kGnuPre227[] = {
      "pow10", "pow10f", "pow10l"};
  for (const char* m : kGnuPre227) {
    if (sv_equals_cstr(name, m)) return MathExtGuard::GnuPre227;
  }
  return MathExtGuard::None;
}

// Records a callee that needs a declaration using an order-independent state
// machine: Empty -> CastOnly -> DirectAgreed -> DirectX0Widened -> Conflict.
// Once widened or conflicted, a symbol never regresses to DirectAgreed.
static void call_extern_add(CallExternSet& set, const CFuncAst& func, hex::StringView name,
                            const CType* direct_ret = nullptr,
                            const CFuncSig* call_sig = nullptr,
                            bool no_unproto_decl = false, bool stack_bridge = false) {
  if (name.empty()) return;
  uint64_t dummy = 0ULL;
  if (parse_prefixed_hex_ident(name, "unk_", 4u, &dummy) ||
      parse_prefixed_hex_ident(name, "g_", 2u, &dummy)) {
    return;
  }
  if (name == func.name || name == resolve_emitted_func_name(func) || func_declares_name(func, name)) return;
  if (func.arm64_math_header && is_math_macro_name(name)) {
    // Function-like macros do not promise an addressable C identifier.
    if (!direct_ret) set.incomplete = true;
    return;
  }
  if (func.arm64_math_header && is_math_header_name(name)) return;
  if (sv_starts_with(name, "__builtin_") || sv_starts_with(name, "__atomic_") ||
      sv_starts_with(name, "__sync_") || sv_starts_with(name, "__hex_")) {
    return;
  }
  // A direct site without a C type still receives X0.
  const CType site = !direct_ret ? CType::unknown()
                     : (direct_ret->is_known() ? *direct_ret : CType::u(64u));
  // Diagnostic HFA expressions are already marked unsupported by the backend.
  // Retain the diagnostic text without inventing a source-level prototype.
  if (direct_ret && !no_unproto_decl && func.diagnostic_unsupported_calls &&
      site.kind == CTYPE_CUSTOM && site.ptr_depth == 0u &&
      (sv_starts_with(site.custom_name, "hex_hfa_") ||
       site.custom_name == hex::StringView("hex_hfa_t", 9u) ||
       site.custom_name == hex::StringView("hex_hva_t", 9u) ||
       site.custom_name == hex::StringView("hex_pair128_t", 13u))) return;
  const bool is_void_site = direct_ret && site.ptr_depth == 0u && site.kind == CTYPE_VOID;
  uint32_t i = 0u;
  while (i < set.count && set.names[i] != name) ++i;
  if (i == set.count) {
    if (set.count >= CallExternSet::kCap) { set.incomplete = true; return; }
    set.names[i] = name;
    set.ret_types[i] = CType::unknown();
    set.sigs[i] = nullptr;
    set.state[i] = CallExternState::Empty;
    set.has_unproto_void[i] = false;
    ++set.count;
  }
  if (!direct_ret) {
    if (set.state[i] == CallExternState::Empty) {
      set.state[i] = CallExternState::CastOnly;
    }
    return;
  }
  // The emitted prototype uses call_sig->ret_type, not just the site type.
  // Do not publish an undeclared aggregate return even at an X0/void site.
  if (no_unproto_decl || !is_declarable_call_ret(site, func) ||
      (call_sig && !is_declarable_call_ret(call_sig->ret_type, func))) {
    set.state[i] = CallExternState::Conflict;
    set.sigs[i] = nullptr;
    return;
  }
  if (call_sig && call_sig->x8_vector_inout) {
    // #10016, corpus 2291/4199, test_x8_bridge_and_direct_call.
    // Both helpers take the address of the target. Their private HVA
    // operands and X8 binding must never constrain a direct BL to the
    // same address, in either traversal order. Keep the widest X8 hint
    // for address-only symbols (test_x8_repeated_target_vectors).
    if (!stack_bridge && call_sig->indirect_result_x8 && !set.has_unproto_void[i] &&
        (set.state[i] == CallExternState::Empty || set.state[i] == CallExternState::CastOnly) &&
        (!set.sigs[i] || call_sig->param_count > set.sigs[i]->param_count)) {
      set.sigs[i] = call_sig;
    }
    if (!is_void_site && set.state[i] == CallExternState::Empty)
      set.state[i] = CallExternState::CastOnly;
    return;
  }
  if (is_void_site && !call_sig) {
    // Unprototyped void direct site: conflicts if an existing signature requires
    // a prototype, otherwise degrades an optional prototype to unprototyped.
    set.has_unproto_void[i] = true;
    if (set.state[i] == CallExternState::DirectAgreed && set.sigs[i] != nullptr) {
      if (sig_requires_proto(set.sigs[i])) {
        set.state[i] = CallExternState::Conflict;
      }
      set.sigs[i] = nullptr;
    }
    return;
  }
  if (call_sig != nullptr && set.has_unproto_void[i]) {
    if (sig_requires_proto(call_sig)) {
      set.state[i] = CallExternState::Conflict;
      set.sigs[i] = nullptr;
      return;
    }
    call_sig = nullptr;
  }
  switch (set.state[i]) {
    case CallExternState::Conflict:
      return;
    case CallExternState::Empty:
    case CallExternState::CastOnly:
      set.state[i] = CallExternState::DirectAgreed;
      set.ret_types[i] = site;
      set.sigs[i] = call_sig;
      return;
    case CallExternState::DirectAgreed: {
      if (same_decl_type(set.ret_types[i], site)) {
        if (!same_func_sig(set.sigs[i], call_sig)) {
          if (sig_requires_proto(set.sigs[i]) || sig_requires_proto(call_sig)) {
            set.state[i] = CallExternState::Conflict;
            set.sigs[i] = nullptr;
          } else {
            set.sigs[i] = nullptr;
          }
        }
        return;
      }
      // A narrow ABI bool result does not define the whole X0 register.
      if (!is_scalar_bool(set.ret_types[i]) && !is_scalar_bool(site) &&
          is_x0_castable_ret(set.ret_types[i]) && is_x0_castable_ret(site) &&
          !sig_requires_proto(set.sigs[i]) && !sig_requires_proto(call_sig)) {
        set.state[i] = CallExternState::DirectX0Widened;
        set.ret_types[i] = CType::unknown();
        set.sigs[i] = nullptr;
        return;
      }
      set.state[i] = CallExternState::Conflict;
      set.sigs[i] = nullptr;
      return;
    }
    case CallExternState::DirectX0Widened:
      if (is_scalar_bool(site) || !is_x0_castable_ret(site) || sig_requires_proto(call_sig)) {
        set.state[i] = CallExternState::Conflict;
        set.sigs[i] = nullptr;
      }
      return;
  }
}

static void collect_call_extern_expr(CallExternSet& set, ExprVisitGuard& guard,
                                     hex::Vec<const CExpr*>& stack, const CFuncAst& func,
                                     const CExpr* root, uint32_t /*depth*/, bool cast_targets_only) {
  if (!root || set.incomplete) return;
  // Iterative worklist bounded by ExprVisitGuard::kMaxSteps so deep call-free
  // expression chains (e.g. long left-associative arithmetic) do not trip a
  // shallow recursion-depth cap and falsely fail with declaration_conflict.
  // #10014: a single leaf formerly consumed
  // 512 KiB of native stack. Reuse a grow-on-demand, arena-scoped worklist.
  // See test_deep_call_free_and_deep_call_expr_chains.
  stack.clear();
  if (!stack.push_back(root)) { set.worklist_oom = true; set.incomplete = true; return; }
  while (!stack.empty() && !set.incomplete) {
    const CExpr* e = stack.back();
    stack.pop_back();
    if (!e) continue;
    if (!guard.enter(e)) {
      if (guard.steps > ExprVisitGuard::kMaxSteps) set.incomplete = true;
      continue;
    }
    // #10016, test_indirect_stack_window. A BLR needs the same
    // helper as a direct BL, even when no named callee is declared.
    if (!cast_targets_only && e->kind == CEXPR_CALL && e->call_sig && e->call_sig->x8_vector_inout) {
      const uint32_t extra = e->call_sig->indirect_result_x8 ? 3u : 2u;
      if (e->call_sig->param_count < extra || e->call_sig->param_count > 8u + extra) {
        set.incomplete = true;
        return;
      }
      // #10016 / 4936074143, test_vector_entry_x8_execution.
      // BL may store through the original X8 even when there are no
      // stack arguments. The C prologue may overwrite it before BL.
      set.forwards_entry_x8 |= (e->flags & kCExprFlagEntryX8) != 0u;
      set.reads_gp_results |= e->call_sig->bridge_gp_results != 0u;
      auto& bridges = e->outgoing_stack_bytes ? set.stack_bridges : set.x8_bridges;
      bridges |= 1u << (e->call_sig->param_count - extra);
    }
    if (e->kind == CEXPR_CALL && e->lhs && e->lhs->kind == CEXPR_CAST) {
      if (cast_targets_only) {
        const CExpr* c = e->lhs;
        uint32_t cd = 0u;
        while (c && c->kind == CEXPR_CAST && cd < 16u) {
          c = c->lhs;
          ++cd;
        }
        if (c && c->kind == CEXPR_VAR) {
          call_extern_add(set, func, c->text);
        }
      }
    } else if (!cast_targets_only && e->kind == CEXPR_CALL && !e->lhs && !e->text.empty()) {
      call_extern_add(set, func, e->text, &e->type, e->call_sig,
                      (e->flags & kCExprFlagNoUnprotoDecl) != 0u, e->outgoing_stack_bytes != 0u);
    }
    auto push_child = [&](const CExpr* child) {
      if (!child || set.incomplete) return;
      if (stack.size() >= ExprVisitGuard::kMaxSteps) {
        set.incomplete = true;
      } else if (!stack.push_back(child)) {
        set.worklist_oom = true;
        set.incomplete = true;
      }
    };
    for (uint32_t i = e->args ? e->arg_count : 0u; i > 0u; --i) {
      push_child(e->args[i - 1u]);
    }
    push_child(e->third);
    push_child(e->rhs);
    push_child(e->lhs);
  }
}

// A source-level body already owns its braces. Its AST block is a list
// wrapper, not another printed statement. Share this with the body emitter.
template <typename Visit>
static void for_each_printed_body_stmt(const CStmt* body, Visit visit) {
  if (!body) return;
  if (body->kind != CSTMT_BLOCK) {
    visit(body, true);
    return;
  }
  for (uint32_t i = 0u; body->stmts && i < body->stmt_count; ++i) {
    if (!visit(body->stmts[i], i + 1u == body->stmt_count)) break;
  }
}

static void collect_call_extern_stmt(CallExternSet& set, ExprVisitGuard& guard,
                                     hex::Vec<const CExpr*>& stack, const CFuncAst& func,
                                     const CStmt* s, uint32_t depth, bool cast_targets_only) {
  if (!s || set.incomplete) return;
  if (depth >= CallExternSet::kMaxDepth) { set.incomplete = true; return; }
  collect_call_extern_expr(set, guard, stack, func, s->cond, 0u, cast_targets_only);
  collect_call_extern_expr(set, guard, stack, func, s->expr, 0u, cast_targets_only);
  collect_call_extern_expr(set, guard, stack, func, s->rhs, 0u, cast_targets_only);
  const auto visit = [&](const CStmt* child, bool) {
    collect_call_extern_stmt(set, guard, stack, func, child, depth + 1u, cast_targets_only);
    return !set.incomplete && !set.worklist_oom;
  };
  switch (s->kind) {
    case CSTMT_BLOCK:
      // Unlike an implicit body wrapper, a printed standalone block adds depth.
      for_each_printed_body_stmt(s, visit);
      break;
    case CSTMT_IF:
      for_each_printed_body_stmt(s->body, visit);
      for_each_printed_body_stmt(s->else_body, visit);
      break;
    case CSTMT_WHILE:
    case CSTMT_DO_WHILE:
      for_each_printed_body_stmt(s->body, visit);
      break;
    case CSTMT_FOR:
      // The initializer is an inline expression/assignment, not a body list.
      if (const auto* init = s->else_body) {
        if (init->kind == CSTMT_ASSIGN || init->kind == CSTMT_EXPR) {
          collect_call_extern_expr(set, guard, stack, func, init->expr, 0u, cast_targets_only);
          if (init->kind == CSTMT_ASSIGN) {
            collect_call_extern_expr(set, guard, stack, func, init->rhs, 0u, cast_targets_only);
          }
        }
      }
      for_each_printed_body_stmt(s->body, visit);
      break;
    case CSTMT_SWITCH:
      for (uint32_t i = 0u; s->cases && i < s->case_count; ++i) {
        for_each_printed_body_stmt(s->cases[i].body, visit);
      }
      break;
    case CSTMT_LABEL:
      visit(s->body, true);
      break;
    default:
      break;
  }
}

static void collect_unk_stmt(UnkExternSet& set, ExprVisitGuard& guard, const CFuncAst& func,
                             const CStmt* s, uint32_t depth, bool allow_unk, bool allow_g) {
  if (!s || depth >= UnkExternSet::kMaxDepth) return;
  collect_unk_expr(set, guard, func, s->cond, 0u, allow_unk, allow_g);
  collect_unk_expr(set, guard, func, s->expr, 0u, allow_unk, allow_g);
  collect_unk_expr(set, guard, func, s->rhs, 0u, allow_unk, allow_g);
  for (uint32_t i = 0u; s->stmts && i < s->stmt_count; ++i) {
    collect_unk_stmt(set, guard, func, s->stmts[i], depth + 1u, allow_unk, allow_g);
  }
  collect_unk_stmt(set, guard, func, s->body, depth + 1u, allow_unk, allow_g);
  collect_unk_stmt(set, guard, func, s->else_body, depth + 1u, allow_unk, allow_g);
  for (uint32_t i = 0u; s->cases && i < s->case_count; ++i) {
    collect_unk_stmt(set, guard, func, s->cases[i].body, depth + 1u, allow_unk, allow_g);
  }
}

static bool type_uses_bool(const CType& t, uint32_t depth = 0u) {
  if (depth >= kMaxPrintDepth) return false;
  if (t.kind == CTYPE_BOOL) return true;
  if (t.kind == CTYPE_FUNC_PTR && t.func_sig) {
    if (type_uses_bool(t.func_sig->ret_type, depth + 1u)) return true;
    for (uint32_t i = 0u; t.func_sig->param_types && i < t.func_sig->param_count; ++i) {
      if (type_uses_bool(t.func_sig->param_types[i], depth + 1u)) return true;
    }
  }
  return false;
}

static bool expr_uses_bool_type(ExprVisitGuard& guard, const CExpr* e, uint32_t depth) {
  if (!e || depth >= UnkExternSet::kMaxDepth || !guard.enter(e)) return false;
  if ((e->kind == CEXPR_CAST || e->kind == CEXPR_BIT_CAST || e->kind == CEXPR_CALL) &&
      type_uses_bool(e->type)) {
    return true;
  }
  if (e->kind == CEXPR_CALL && e->call_sig) {
    if (type_uses_bool(e->call_sig->ret_type)) return true;
    for (uint32_t i = 0u; e->call_sig->param_types && i < e->call_sig->param_count; ++i) {
      if (type_uses_bool(e->call_sig->param_types[i])) return true;
    }
  }
  if (e->kind == CEXPR_BIT_CAST && e->lhs && type_uses_bool(e->lhs->type)) return true;
  if (expr_uses_bool_type(guard, e->lhs, depth + 1u)) return true;
  if (expr_uses_bool_type(guard, e->rhs, depth + 1u)) return true;
  if (expr_uses_bool_type(guard, e->third, depth + 1u)) return true;
  for (uint32_t i = 0u; e->args && i < e->arg_count; ++i) {
    if (expr_uses_bool_type(guard, e->args[i], depth + 1u)) return true;
  }
  return false;
}

static bool stmt_uses_bool_type(ExprVisitGuard& guard, const CStmt* s, uint32_t depth) {
  if (!s || depth >= UnkExternSet::kMaxDepth) return false;
  if (expr_uses_bool_type(guard, s->cond, 0u) || expr_uses_bool_type(guard, s->expr, 0u) ||
      expr_uses_bool_type(guard, s->rhs, 0u)) {
    return true;
  }
  for (uint32_t i = 0u; s->stmts && i < s->stmt_count; ++i) {
    if (stmt_uses_bool_type(guard, s->stmts[i], depth + 1u)) return true;
  }
  if (stmt_uses_bool_type(guard, s->body, depth + 1u)) return true;
  if (stmt_uses_bool_type(guard, s->else_body, depth + 1u)) return true;
  for (uint32_t i = 0u; s->cases && i < s->case_count; ++i) {
    if (stmt_uses_bool_type(guard, s->cases[i].body, depth + 1u)) return true;
  }
  return false;
}

static bool func_uses_bool_type(const CFuncAst& func, bool include_locals) {
  if (type_uses_bool(func.ret_type)) return true;
  for (uint32_t i = 0u; func.params && i < func.param_count; ++i) {
    if (type_uses_bool(func.params[i].type)) return true;
  }
  ExprVisitGuard guard;
  if (include_locals) {
    for (uint32_t i = 0u; func.locals && i < func.local_count; ++i) {
      if (type_uses_bool(func.locals[i].type)) return true;
      if (expr_uses_bool_type(guard, func.locals[i].init, 0u)) return true;
    }
  }
  return stmt_uses_bool_type(guard, func.body, 0u);
}

// C operator precedence (higher = binds tighter).
static inline uint8_t expr_precedence(const CExpr* e) {
  if (!e) return 15u;
  switch (e->kind) {
    case CEXPR_CONST_INT:
    case CEXPR_CONST_FLOAT:
    case CEXPR_CONST_STR:
    case CEXPR_VAR:
    case CEXPR_CALL:
    case CEXPR_INDEX:
    case CEXPR_FIELD:
    case CEXPR_BIT_CAST:
      return 15u;
    case CEXPR_UNARY: {
      const CUnaryOp op = static_cast<CUnaryOp>(e->op);
      if (op == CUN_POST_INC || op == CUN_POST_DEC) return 15u;
      return 14u;
    }
    case CEXPR_CAST:
    case CEXPR_DEREF:
    case CEXPR_ADDR_OF:
      return 14u;
    case CEXPR_BINARY:
      switch (static_cast<CBinaryOp>(e->op)) {
        case CBIN_MUL:
        case CBIN_DIV:
        case CBIN_MOD:
          return 13u;
        case CBIN_ADD:
        case CBIN_SUB:
          return 12u;
        case CBIN_SHL:
        case CBIN_SHR:
          return 11u;
        case CBIN_BIT_AND:
          return 8u;
        case CBIN_BIT_XOR:
          return 7u;
        case CBIN_BIT_OR:
          return 6u;
        case CBIN_LOG_AND:
          return 5u;
        case CBIN_LOG_OR:
          return 4u;
        case CBIN_COMMA:
          return 1u;
      }
      return 12u;
    case CEXPR_COMPARE:
      switch (static_cast<CCmpOp>(e->op)) {
        case CCMP_LT:
        case CCMP_LE:
        case CCMP_GT:
        case CCMP_GE:
          return 10u;
        case CCMP_EQ:
        case CCMP_NE:
          return 9u;
      }
      return 9u;
    case CEXPR_TERNARY:
      return 3u;
    case CEXPR_ASSIGN:
      return 2u;
  }
  return 15u;
}

static inline bool is_associative_same_binary_op(const CExpr* parent, const CExpr* child) {
  if (!parent || !child || parent->kind != CEXPR_BINARY || child->kind != CEXPR_BINARY) {
    return false;
  }
  if (parent->op != child->op) return false;
  switch (static_cast<CBinaryOp>(parent->op)) {
    case CBIN_ADD:
    case CBIN_MUL:
      // Guard HEX-AUD-001 (regression: test_ir_c_semantics_native aud001_fadd/fmul):
      // IEEE-754 float/double + and * are NOT associative. Dropping right-child
      // parens turns 1.0f + (1e20f + -1e20f) [expected 1.0f] into 0.0f.
      if (parent->type.kind == CTYPE_FLOAT || child->type.kind == CTYPE_FLOAT) {
        return false;
      }
      return true;
    case CBIN_BIT_AND:
    case CBIN_BIT_XOR:
    case CBIN_BIT_OR:
    case CBIN_LOG_AND:
    case CBIN_LOG_OR:
    case CBIN_COMMA:
      return true;
    default:
      return false;
  }
}

static inline const char* assign_op_str(CAssignOp op) {
  switch (op) {
    case CASSIGN_EQ: return " = ";
    case CASSIGN_ADD: return " += ";
    case CASSIGN_SUB: return " -= ";
    case CASSIGN_MUL: return " *= ";
    case CASSIGN_DIV: return " /= ";
    case CASSIGN_MOD: return " %= ";
    case CASSIGN_AND: return " &= ";
    case CASSIGN_OR: return " |= ";
    case CASSIGN_XOR: return " ^= ";
    case CASSIGN_SHL: return " <<= ";
    case CASSIGN_SHR: return " >>= ";
  }
  return " = ";
}

static inline const char* binary_op_str(CBinaryOp op) {
  switch (op) {
    case CBIN_ADD: return " + ";
    case CBIN_SUB: return " - ";
    case CBIN_MUL: return " * ";
    case CBIN_DIV: return " / ";
    case CBIN_MOD: return " % ";
    case CBIN_SHL: return " << ";
    case CBIN_SHR: return " >> ";
    case CBIN_BIT_AND: return " & ";
    case CBIN_BIT_XOR: return " ^ ";
    case CBIN_BIT_OR: return " | ";
    case CBIN_LOG_AND: return " && ";
    case CBIN_LOG_OR: return " || ";
    case CBIN_COMMA: return ", ";
  }
  return " + ";
}

static inline const char* cmp_op_str(CCmpOp op) {
  switch (op) {
    case CCMP_EQ: return " == ";
    case CCMP_NE: return " != ";
    case CCMP_LT: return " < ";
    case CCMP_LE: return " <= ";
    case CCMP_GT: return " > ";
    case CCMP_GE: return " >= ";
  }
  return " == ";
}

// Per-function O(1) name -> CDecl* lookup index (PR #10060 HeyDeer/Cubic review).
// Uses a 2048-slot stack table for <= 1024 decls (zero arena cost) and only
// spills to an arena-allocated power-of-2 table when the arena has sufficient
// headroom beyond the full output text budget so text growth can never OOM.
struct VarDeclIndex {
  static constexpr uint32_t kInlineCap = 2048u;
  static constexpr uint32_t kEmpty = 0xFFFFFFFFu;

  uint32_t inline_slots[kInlineCap]{};
  uint32_t* slots = nullptr;
  uint32_t mask = 0u;
  const CFuncAst* func = nullptr;
  bool ready = false;

  static uint32_t fnv1a(hex::StringView sv) {
    uint32_t h = 2166136261u;
    for (size_t i = 0u; i < sv.size(); ++i) {
      h ^= static_cast<uint8_t>(sv[i]);
      h *= 16777619u;
    }
    return h;
  }

  const CDecl* decl_at(uint32_t idx) const {
    if (!func) return nullptr;
    if (func->params && idx < func->param_count) return &func->params[idx];
    const uint32_t li = idx - func->param_count;
    if (func->locals && li < func->local_count) return &func->locals[li];
    return nullptr;
  }

  void insert(uint32_t idx, hex::StringView name) {
    if (name.empty() || !slots) return;
    uint32_t pos = fnv1a(name) & mask;
    for (uint32_t probe = 0u; probe <= mask; ++probe) {
      const uint32_t cur = slots[pos];
      if (cur == kEmpty) {
        slots[pos] = idx;
        return;
      }
      const CDecl* existing = decl_at(cur);
      if (existing && existing->name == name) {
        // Preserve first-match precedence (params before locals, earlier before later).
        return;
      }
      pos = (pos + 1u) & mask;
    }
  }

  void build(const CFuncAst& f, hex::Arena& arena, size_t reserve_text_bytes, uint32_t max_linemap_entries,
             hex::Arena* work_arena = nullptr) {
    func = &f;
    ready = false;
    slots = nullptr;
    mask = 0u;
    const uint64_t pcnt = f.params ? static_cast<uint64_t>(f.param_count) : 0ULL;
    const uint64_t lcnt = f.locals ? static_cast<uint64_t>(f.local_count) : 0ULL;
    const uint64_t total = pcnt + lcnt;
    if (total == 0ULL) {
      ready = true;
      return;
    }
    uint32_t cap = kInlineCap;
    if (total * 2ULL <= kInlineCap) {
      slots = inline_slots;
    } else {
      uint64_t needed = kInlineCap;
      while (needed < total * 2ULL && needed < (1ULL << 22u)) {
        needed <<= 1u;
      }
      if (needed < total * 2ULL) return;
      cap = static_cast<uint32_t>(needed);
      // PR #10060 review 4905366231: with more than 1,024 declarations the
      // output-arena headroom rule below can refuse the table, and every
      // variable lookup then scans all declarations (quadratic in the number
      // of locals). A separate work arena carries the table without touching
      // the output budget; the caller releases it after printing.
      if (work_arena && work_arena != &arena) {
        slots = work_arena->alloc<uint32_t>(cap);
      }
    }
    if (!slots) {
    // Guard PR1-VARINDEX-HEADROOM (PR #10060 HeyDeer & Cubic review):
    // Never starve CPrinter's arena output buffer or line map.
    // Text buffer doubling (256 -> ... -> 2^k) plus final (max_text_bytes + 1)
    // consumes strictly < 3 * max_text_bytes + 4096 bytes. Line-map Vec doubling
    // (retained power-of-two generations up to next pow2 >= max_linemap_entries)
    // consumes strictly < 4 * max_linemap_entries * sizeof(HexLineMapEntry) + 4096.
    const size_t table_bytes = static_cast<size_t>(cap) * sizeof(uint32_t);
    const size_t avail = (arena.capacity() > arena.used()) ? (arena.capacity() - arena.used()) : 0u;
    if (reserve_text_bytes > (SIZE_MAX - 4096u) / 3u) return;
    const size_t text_reserve = reserve_text_bytes * 3u + 4096u;
    size_t lm_reserve = 0u;
    if (max_linemap_entries > 0u) {
      const size_t lm_mult = 4u * sizeof(HexLineMapEntry);
      if (static_cast<size_t>(max_linemap_entries) > (SIZE_MAX - 4096u) / lm_mult) return;
      lm_reserve = static_cast<size_t>(max_linemap_entries) * lm_mult + 4096u;
    }
    if (lm_reserve > SIZE_MAX - text_reserve) return;
    const size_t headroom = text_reserve + lm_reserve;
    if (headroom > SIZE_MAX - table_bytes || avail < table_bytes + headroom) return;
    slots = arena.alloc<uint32_t>(cap);
    if (!slots) return;
    }
    for (uint32_t i = 0u; i < cap; ++i) slots[i] = kEmpty;
    mask = cap - 1u;
    if (f.params) {
      for (uint32_t i = 0u; i < f.param_count; ++i) insert(i, f.params[i].name);
    }
    if (f.locals) {
      for (uint32_t i = 0u; i < f.local_count; ++i) {
        insert(f.param_count + i, f.locals[i].name);
      }
    }
    ready = true;
  }

  bool find(hex::StringView name, CType* out) const {
    if (!func || name.empty() || !ready || !slots) return false;
    uint32_t pos = fnv1a(name) & mask;
    for (uint32_t probe = 0u; probe <= mask; ++probe) {
      const uint32_t cur = slots[pos];
      if (cur == kEmpty) return false;
      const CDecl* d = decl_at(cur);
      if (d && d->name == name) {
        if (out) *out = d->type;
        return true;
      }
      pos = (pos + 1u) & mask;
    }
    return false;
  }
};

class CPrinter {
 public:
  CPrinter(hex::Arena& arena, const CPrinterOptions& opts, hex::Arena* work_arena = nullptr)
      : arena_(arena), work_arena_(work_arena), opts_(opts), linemap_(&arena) {
    const size_t raw_max = static_cast<size_t>(opts.max_text_bytes);
    const size_t max_safe = (SIZE_MAX - 1u) < static_cast<size_t>(UINT32_MAX)
                                ? (SIZE_MAX - 1u)
                                : static_cast<size_t>(UINT32_MAX);
    max_text_bytes_ = (raw_max <= max_safe) ? raw_max : max_safe;
  }

  CPrintResult finish() {
    CPrintResult res{};
    res.decl_index_ready = decl_index_ready_;
    if (declaration_conflict_) {
      res.declaration_conflict = true;
      return res;
    }
    if (oom_) {
      res.ok = false;
      return res;
    }
    if (!buf_) {
      buf_ = arena_.alloc<char>(1u);
      if (!buf_) {
        oom_ = true;
        res.ok = false;
        return res;
      }
      cap_ = 1u;
    }
    // Capacity always includes the trailing NUL byte (len_ < cap_),
    // so NUL-termination writes in-place with zero reallocation.
    buf_[len_] = '\0';
    res.text = buf_;
    res.text_len = static_cast<uint32_t>(len_);
    res.linemap = linemap_.empty() ? nullptr : linemap_.data();
    res.linemap_count = static_cast<uint32_t>(linemap_.size());
    res.line_count = (res.text_len > 0u && res.text[res.text_len - 1u] == '\n')
                         ? (current_line_ - 1u)
                         : current_line_;
    res.ok = true;
    res.truncated = truncated_;
    return res;
  }

  // #10016 / 4936351945, test_entry_symbol_collisions. A callee
  // named hex_entry_x8 must remain the branch target, not the buffer.
  // Pick once after collecting externs so C and assembly agree.
  hex::StringView private_name(hex::StringView base, hex::StringView tail = {}) {
    const auto taken = [&](hex::StringView name) {
      // #10016 / 4939159354, test_frame_tail_transfer. A tail label
      // like hex_body_frame_entry has no ordinary C call declaration.
      if (name == cur_func_->arm64_frame_tail || name == cur_func_->name ||
          name == resolve_emitted_func_name(*cur_func_) ||
          func_declares_name(*cur_func_, name)) return true;
      for (uint32_t i = 0u; i < call_decls_->count; ++i)
        if (name == call_decls_->names[i]) return true;
      return false;
    };
    if (tail.empty() && !taken(base)) return base;
    if (tail.size() > max_text_bytes_ || tail.size() > UINT32_MAX - base.size() - 11u) {
      declaration_conflict_ = true;
      return {};
    }
    const auto n = base.size() + tail.size();
    auto* buf = arena_.alloc<char>(n + 11u);
    if (!buf) { oom_ = true; return {}; }
    for (size_t i = 0u; i < base.size(); ++i) buf[i] = base[i];
    for (size_t i = 0u; i < tail.size(); ++i) buf[base.size() + i] = tail[i];
    hex::StringView candidate(buf, n);
    for (uint32_t suffix = 1u; taken(candidate); ++suffix) {
      buf[n] = '_';
      uint32_t v = suffix;
      char digits[10];
      uint32_t count = 0u;
      do { digits[count++] = static_cast<char>('0' + v % 10u); v /= 10u; } while (v);
      for (uint32_t j = 0u; j < count; ++j) buf[n + 1u + j] = digits[count - j - 1u];
      candidate = hex::StringView(buf, n + 1u + count);
    }
    return candidate;
  }

  void print_function(const CFuncAst& func) {
    // Kept on the stack, not in the output arena, so declaring callees never
    // consumes the arena budget of a large function's text.
    CallExternSet call_decls;
    VarDeclIndex var_index;
    var_index.build(func, arena_, max_text_bytes_, opts_.max_linemap_entries, work_arena_);
    decl_index_ready_ = var_index.ready && var_index.slots != nullptr;
    call_decls_ = nullptr;
    cur_func_ = &func;
    var_decl_index_ = &var_index;
    if (opts_.emit_function_header) {
      if (opts_.emit_stdint_header) {
        emit_c("#include <stdint.h>\n");
      }
      if (func_uses_bool_type(func, opts_.emit_decls_at_top)) {
        emit_c("#include <stdbool.h>\n");
      }
      if (func.arm64_math_header) {
        emit_c("#include <math.h>\n");
      }
      if (func.arm64_q_helpers) {
        emit_c(
            "#ifndef HEX_A64_Q_COPY\n"
            "#define HEX_A64_Q_COPY\n"
            "static inline unsigned __int128 __hex_a64_load_q(const void* p) {\n"
            "    unsigned __int128 v; __builtin_memcpy(&v, p, 16); return v;\n"
            "}\n"
            "static inline void __hex_a64_store_q(void* p, unsigned __int128 v) {\n"
            "    __builtin_memcpy(p, &v, 16);\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_vec64_typedef) {
        emit_c(
            "#ifndef HEX_A64_VEC64_TYPEDEF\n"
            "#define HEX_A64_VEC64_TYPEDEF\n"
            "typedef unsigned char hex_vec64_t __attribute__((vector_size(8)));\n"
            "#endif\n");
      }
      if (func.arm64_vec128_typedef) {
        emit_c(
            "#ifndef HEX_A64_VEC128_TYPEDEF\n"
            "#define HEX_A64_VEC128_TYPEDEF\n"
            "typedef unsigned char hex_vec128_t __attribute__((vector_size(16)));\n"
            "#endif\n");
      }
      if (func.arm64_ret_typedef_mask & kRetTypedefF32x2) {
        emit_c("#ifndef HEX_A64_RET_F32X2\n#define HEX_A64_RET_F32X2\ntypedef struct { float f0; float f1; } hex_ret_f32x2_t;\n#endif\n");
      }
      if (func.arm64_ret_typedef_mask & kRetTypedefF32x3) {
        emit_c("#ifndef HEX_A64_RET_F32X3\n#define HEX_A64_RET_F32X3\ntypedef struct { float f0; float f1; float f2; } hex_ret_f32x3_t;\n#endif\n");
      }
      if (func.arm64_ret_typedef_mask & kRetTypedefF32x4) {
        emit_c("#ifndef HEX_A64_RET_F32X4\n#define HEX_A64_RET_F32X4\ntypedef struct { float f0; float f1; float f2; float f3; } hex_ret_f32x4_t;\n#endif\n");
      }
      if (func.arm64_ret_typedef_mask & kRetTypedefF64x2) {
        emit_c("#ifndef HEX_A64_RET_F64X2\n#define HEX_A64_RET_F64X2\ntypedef struct { double f0; double f1; } hex_ret_f64x2_t;\n#endif\n");
      }
      if (func.arm64_ret_typedef_mask & kRetTypedefF64x3) {
        emit_c("#ifndef HEX_A64_RET_F64X3\n#define HEX_A64_RET_F64X3\ntypedef struct { double f0; double f1; double f2; } hex_ret_f64x3_t;\n#endif\n");
      }
      if (func.arm64_ret_typedef_mask & kRetTypedefF64x4) {
        emit_c("#ifndef HEX_A64_RET_F64X4\n#define HEX_A64_RET_F64X4\ntypedef struct { double f0; double f1; double f2; double f3; } hex_ret_f64x4_t;\n#endif\n");
      }
      if (func.arm64_ret_typedef_mask & kRetTypedefGp2) {
        emit_c("#ifndef HEX_A64_RET_GP2\n#define HEX_A64_RET_GP2\ntypedef struct { uint64_t r0; uint64_t r1; } hex_ret_gp2_t;\n#endif\n");
      }
      if (func.arm64_ret_typedef_mask & kRetTypedefGp3) {
        emit_c("#ifndef HEX_A64_RET_GP3\n#define HEX_A64_RET_GP3\ntypedef struct { uint64_t r0; uint64_t r1; uint64_t r2; } hex_ret_gp3_t;\n#endif\n");
      }
      if (func.arm64_ret_typedef_mask & kRetTypedefGp4) {
        emit_c("#ifndef HEX_A64_RET_GP4\n#define HEX_A64_RET_GP4\ntypedef struct { uint64_t r0; uint64_t r1; uint64_t r2; uint64_t r3; } hex_ret_gp4_t;\n#endif\n");
      }
      // Display-only holes are distinct unknown reads, never implicit zeros.
      if (func.unknown_gp_arg)
        emit_c("extern volatile uint64_t __unknown_gp; // unresolved argument at each use\n");
      if (func.unknown_fp_arg_bits) {
        const bool single = func.unknown_fp_arg_bits == 32u;
        emit_c(single ? "extern volatile float __unknown_fp;" : "extern volatile double __unknown_fp;");
        emit_c(" // unresolved argument at each use\n");
        if (func.mixed_fp_arg_holes)
          emit_c(single ? "extern volatile double __unknown_fp_alt;\n" : "extern volatile float __unknown_fp_alt;\n");
      }
      if (func.arm64_post_call_s_helper) {
        emit_c("extern float __hex_unknown_post_call_s(uint64_t call_pc, uint32_t reg); // unresolved scalar FP lane\n");
      }
      if (func.arm64_post_call_d_helper) {
        emit_c("extern double __hex_unknown_post_call_d(uint64_t call_pc, uint32_t reg); // unresolved scalar FP lane\n");
      }
      if (func.arm64_post_call_gp_helper) {
        emit_c("extern uint64_t __hex_unknown_post_call_x(uint64_t call_pc, uint32_t reg); // unresolved caller-saved register\n");
      }
      if (func.arm64_jumpout_helper) {
        emit_c("extern __attribute__((noreturn)) void __hex_jumpout(uint64_t target); "
               "// unresolved jump table, destinations omitted\n");
      }
      if (func.arm64_entry_register_helper) {
        emit_c("extern uint64_t __hex_entry_register(uint32_t); // implicit register value at entry\n");
      }
      if (func.arm64_svc_helper) {
        emit_c(
            "#ifndef HEX_A64_SVC_DECL\n"
            "#define HEX_A64_SVC_DECL\n"
            "extern int64_t __hex_a64_svc(uint32_t imm);\n"
            "#endif\n");
      }
      if (func.arm64_fp_minmax_helper) {
        emit_c(
            "#ifndef HEX_A64_FP_MINMAX\n"
            "#define HEX_A64_FP_MINMAX\n"
            "static inline float __hex_a64_fmaxf(float a, float b) { if (a != a || b != b) return a + b; return (a > b || (a == b && !__builtin_signbitf(a))) ? a : b; }\n"
            "static inline double __hex_a64_fmax(double a, double b) { if (a != a || b != b) return a + b; return (a > b || (a == b && !__builtin_signbit(a))) ? a : b; }\n"
            "static inline float __hex_a64_fminf(float a, float b) { if (a != a || b != b) return a + b; return (a < b || (a == b && __builtin_signbitf(a))) ? a : b; }\n"
            "static inline double __hex_a64_fmin(double a, double b) { if (a != a || b != b) return a + b; return (a < b || (a == b && __builtin_signbit(a))) ? a : b; }\n"
            "#endif\n");
      }
      if (func.arm64_neon_helper_mask & kNeonHelperArith) {
        emit_c(
            "#ifndef HEX_A64_NEON_ARITH\n"
            "#define HEX_A64_NEON_ARITH\n"
            "static inline unsigned __int128 __hex_a64_neon_bin(unsigned op, unsigned esize, unsigned w, unsigned __int128 a, unsigned __int128 b) {\n"
            "    unsigned __int128 out = 0;\n"
            "    uint64_t mask = (esize == 64u) ? ~0ULL : ((1ULL << esize) - 1ULL);\n"
            "    uint64_t sign = 1ULL << (esize - 1u);\n"
            "    unsigned lanes = w / esize;\n"
            "    for (unsigned i = 0u; i < lanes; ++i) {\n"
            "        unsigned sh = i * esize;\n"
            "        uint64_t ua = (uint64_t)(a >> sh) & mask;\n"
            "        uint64_t ub = (uint64_t)(b >> sh) & mask;\n"
            "        uint64_t r = 0;\n"
            "        if (op == 0u) r = (ua + ub) & mask;\n"
            "        else if (op == 1u) r = (ua - ub) & mask;\n"
            "        else if (op == 2u) r = (ua == ub) ? mask : 0ULL;\n"
            "        else if (op == 3u) r = (ua > ub) ? mask : 0ULL;\n"
            "        else if (op == 4u) r = (ua >= ub) ? mask : 0ULL;\n"
            "        else if (op == 5u || op == 6u) {\n"
            "            int64_t sa = (int64_t)((ua ^ sign) - sign);\n"
            "            int64_t sb = (int64_t)((ub ^ sign) - sign);\n"
            "            r = ((op == 5u) ? (sa > sb) : (sa >= sb)) ? mask : 0ULL;\n"
            "        } else if (op == 7u) {\n"
            "            int32_t s = (int32_t)(int8_t)(ub & 0xFFu);\n"
            "            if (s >= 0) r = ((unsigned)s < esize) ? ((ua << s) & mask) : 0ULL;\n"
            "            else r = ((unsigned)(-s) < esize) ? (ua >> (-s)) : 0ULL;\n"
            "        }\n"
            "        out |= ((unsigned __int128)r) << sh;\n"
            "    }\n"
            "    return out;\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_neon_helper_mask & kNeonHelperUnary) {
        emit_c(
            "#ifndef HEX_A64_NEON_UNARY\n"
            "#define HEX_A64_NEON_UNARY\n"
            "static inline unsigned __int128 __hex_a64_neon_un(unsigned op, unsigned esize, unsigned w, unsigned __int128 a, unsigned imm) {\n"
            "    unsigned __int128 out = 0;\n"
            "    uint64_t mask = (esize == 64u) ? ~0ULL : ((1ULL << esize) - 1ULL);\n"
            "    uint64_t sign = 1ULL << (esize - 1u);\n"
            "    unsigned lanes = w / esize;\n"
            "    if (op >= 10u && op <= 12u) {\n"
            "        unsigned grp = (op == 10u) ? (64u / esize) : (op == 11u ? (32u / esize) : (16u / esize));\n"
            "        for (unsigned i = 0u; i < lanes; ++i) {\n"
            "            unsigned dst_i = (i / grp) * grp + (grp - 1u - (i % grp));\n"
            "            uint64_t v = (uint64_t)(a >> (i * esize)) & mask;\n"
            "            out |= ((unsigned __int128)v) << (dst_i * esize);\n"
            "        }\n"
            "        return out;\n"
            "    }\n"
            "    for (unsigned i = 0u; i < lanes; ++i) {\n"
            "        unsigned sh = i * esize;\n"
            "        uint64_t ua = (uint64_t)(a >> sh) & mask;\n"
            "        int64_t sa = (int64_t)((ua ^ sign) - sign);\n"
            "        uint64_t r = 0;\n"
            "        if (op == 0u) r = (0ULL - ua) & mask;\n"
            "        else if (op == 1u) r = (sa < 0 ? (0ULL - ua) : ua) & mask;\n"
            "        else if (op == 2u) { for (unsigned b = 0u; b < 8u; ++b) r += (ua >> b) & 1ULL; }\n"
            "        else if (op == 3u) r = (ua == 0ULL) ? mask : 0ULL;\n"
            "        else if (op == 4u) r = (sa < 0) ? mask : 0ULL;\n"
            "        else if (op == 5u) r = (sa > 0) ? mask : 0ULL;\n"
            "        else if (op == 6u) r = (sa >= 0) ? mask : 0ULL;\n"
            "        else if (op == 7u) r = (imm < esize) ? ((ua << imm) & mask) : 0ULL;\n"
            "        else if (op == 8u) r = (imm < esize) ? (ua >> imm) : 0ULL;\n"
            "        else if (op == 9u) {\n"
            "            if (imm >= esize) r = (sa < 0) ? mask : 0ULL;\n"
            "            else r = (sa < 0) ? ((ua >> imm) | (mask & ~(mask >> imm))) : (ua >> imm);\n"
            "        }\n"
            "        out |= ((unsigned __int128)r) << sh;\n"
            "    }\n"
            "    return out;\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_neon_helper_mask & kNeonHelperLane) {
        emit_c(
            "#ifndef HEX_A64_NEON_LANE\n"
            "#define HEX_A64_NEON_LANE\n"
            "static inline unsigned __int128 __hex_a64_neon_dup(unsigned esize, unsigned w, uint64_t val) {\n"
            "    unsigned __int128 out = 0;\n"
            "    uint64_t mask = (esize == 64u) ? ~0ULL : ((1ULL << esize) - 1ULL);\n"
            "    uint64_t v = val & mask;\n"
            "    unsigned lanes = w / esize;\n"
            "    for (unsigned i = 0u; i < lanes; ++i) out |= ((unsigned __int128)v) << (i * esize);\n"
            "    return out;\n"
            "}\n"
            "static inline uint64_t __hex_a64_neon_lane_get(unsigned esize, unsigned idx, unsigned __int128 a) {\n"
            "    uint64_t mask = (esize == 64u) ? ~0ULL : ((1ULL << esize) - 1ULL);\n"
            "    return (uint64_t)(a >> (idx * esize)) & mask;\n"
            "}\n"
            "static inline unsigned __int128 __hex_a64_neon_lane_set(unsigned esize, unsigned idx, unsigned __int128 d, uint64_t val) {\n"
            "    unsigned __int128 mask = (esize == 64u) ? (unsigned __int128)~0ULL : (((unsigned __int128)1 << esize) - 1);\n"
            "    unsigned sh = idx * esize;\n"
            "    return (d & ~(mask << sh)) | (((unsigned __int128)val & mask) << sh);\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_neon_helper_mask & kNeonHelperPerm) {
        emit_c(
            "#ifndef HEX_A64_NEON_PERM\n"
            "#define HEX_A64_NEON_PERM\n"
            "static inline unsigned __int128 __hex_a64_neon_perm(unsigned op, unsigned esize, unsigned w, unsigned __int128 a, unsigned __int128 b) {\n"
            "    unsigned __int128 out = 0;\n"
            "    uint64_t mask = (esize == 64u) ? ~0ULL : ((1ULL << esize) - 1ULL);\n"
            "    unsigned lanes = w / esize;\n"
            "    unsigned half = lanes / 2u;\n"
            "    for (unsigned i = 0u; i < lanes; ++i) {\n"
            "        uint64_t v = 0;\n"
            "        if (op == 0u || op == 1u) {\n"
            "            unsigned idx = 2u * i + (op == 1u ? 1u : 0u);\n"
            "            unsigned __int128 src = (idx < lanes) ? a : b;\n"
            "            unsigned sidx = (idx < lanes) ? idx : (idx - lanes);\n"
            "            v = (uint64_t)(src >> (sidx * esize)) & mask;\n"
            "        } else if (op == 2u || op == 3u) {\n"
            "            unsigned base = (op == 3u) ? half : 0u;\n"
            "            unsigned __int128 src = (i & 1u) ? b : a;\n"
            "            v = (uint64_t)(src >> ((base + (i >> 1u)) * esize)) & mask;\n"
            "        } else {\n"
            "            unsigned idx = (i & ~1u) + (op == 5u ? 1u : 0u);\n"
            "            unsigned __int128 src = (i & 1u) ? b : a;\n"
            "            v = (uint64_t)(src >> (idx * esize)) & mask;\n"
            "        }\n"
            "        out |= ((unsigned __int128)v) << (i * esize);\n"
            "    }\n"
            "    return out;\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_neon_fp_helpers) {
        // The NEON FP helper calls __hex_a64_fp_to_int, which is defined below.
        emit_c("static inline uint64_t __hex_a64_fp_to_int(double x, unsigned bits, unsigned sign, unsigned mode);\n");
      }
      if (func.arm64_neon_fp_helpers) {
        emit_c(
            "#ifndef HEX_A64_NEON_FP_HELPERS\n"
            "#define HEX_A64_NEON_FP_HELPERS\n"
            "static inline unsigned __int128 __hex_neon_fp_binop(unsigned op, unsigned sz, unsigned lanes, unsigned __int128 a, unsigned __int128 b, unsigned __int128 c) {\n"
            "    unsigned __int128 out = 0;\n"
            "    for (unsigned i = 0; i < lanes; ++i) {\n"
            "        if (sz == 32u) {\n"
            "            uint32_t ua = (uint32_t)(a >> (i * 32u)), ub = (uint32_t)(b >> (i * 32u)), uc = (uint32_t)(c >> (i * 32u)), ur = 0;\n"
            "            float fa, fb, fc, fr;\n"
            "            __builtin_memcpy(&fa, &ua, 4); __builtin_memcpy(&fb, &ub, 4); __builtin_memcpy(&fc, &uc, 4);\n"
            "            if (op == 5u) { fr = fa + fb; __builtin_memcpy(&ur, &fr, 4); }\n"
            "            else if (op == 6u) { fr = fa * fb; __builtin_memcpy(&ur, &fr, 4); }\n"
            "            else if (op == 7u) { fr = fa - fb; __builtin_memcpy(&ur, &fr, 4); }\n"
            "            else if (op == 8u) { fr = fa / fb; __builtin_memcpy(&ur, &fr, 4); }\n"
            "            else if (op == 9u) { if ((ua & 0x7FFFFFFFu) > 0x7F800000u && (ua & 0x00400000u) == 0u) ur = ua | 0x00400000u; else if ((ub & 0x7FFFFFFFu) > 0x7F800000u && (ub & 0x00400000u) == 0u) ur = ub | 0x00400000u; else if ((ua & 0x7FFFFFFFu) > 0x7F800000u) ur = ua; else if ((ub & 0x7FFFFFFFu) > 0x7F800000u) ur = ub; else if (fa == 0.0f && fb == 0.0f) ur = (ua & 0x80000000u) == 0 ? ua : ub; else { fr = fa > fb ? fa : fb; __builtin_memcpy(&ur, &fr, 4); } }\n"
            "            else if (op == 10u) { if ((ua & 0x7FFFFFFFu) > 0x7F800000u && (ua & 0x00400000u) == 0u) ur = ua | 0x00400000u; else if ((ub & 0x7FFFFFFFu) > 0x7F800000u && (ub & 0x00400000u) == 0u) ur = ub | 0x00400000u; else if ((ua & 0x7FFFFFFFu) > 0x7F800000u) ur = ua; else if ((ub & 0x7FFFFFFFu) > 0x7F800000u) ur = ub; else if (fa == 0.0f && fb == 0.0f) ur = (ua & 0x80000000u) != 0 ? ua : ub; else { fr = fa < fb ? fa : fb; __builtin_memcpy(&ur, &fr, 4); } }\n"
            "            else if (op == 11u) { fr = __builtin_fmaxf(fa, fb); __builtin_memcpy(&ur, &fr, 4); }\n"
            "            else if (op == 12u) { fr = __builtin_fminf(fa, fb); __builtin_memcpy(&ur, &fr, 4); }\n"
            "            else if (op == 13u) ur = (fa == fb) ? 0xFFFFFFFFu : 0u;\n"
            "            else if (op == 14u) ur = (fa > fb) ? 0xFFFFFFFFu : 0u;\n"
            "            else if (op == 15u) ur = (fa >= fb) ? 0xFFFFFFFFu : 0u;\n"
            "            else if (op == 18u) ur = (__builtin_fabsf(fa) > __builtin_fabsf(fb)) ? 0xFFFFFFFFu : 0u;\n"
            "            else if (op == 19u) ur = (__builtin_fabsf(fa) >= __builtin_fabsf(fb)) ? 0xFFFFFFFFu : 0u;\n"
            "            else if (op == 20u) { fr = __builtin_fmaf(fa, fb, fc); __builtin_memcpy(&ur, &fr, 4); }\n"
            "            else if (op == 21u) { fr = __builtin_fmaf(-fa, fb, fc); __builtin_memcpy(&ur, &fr, 4); }\n"
            "            out |= ((unsigned __int128)ur) << (i * 32u);\n"
            "        } else {\n"
            "            uint64_t ua = (uint64_t)(a >> (i * 64u)), ub = (uint64_t)(b >> (i * 64u)), uc = (uint64_t)(c >> (i * 64u)), ur = 0;\n"
            "            double fa, fb, fc, fr;\n"
            "            __builtin_memcpy(&fa, &ua, 8); __builtin_memcpy(&fb, &ub, 8); __builtin_memcpy(&fc, &uc, 8);\n"
            "            if (op == 5u) { fr = fa + fb; __builtin_memcpy(&ur, &fr, 8); }\n"
            "            else if (op == 6u) { fr = fa * fb; __builtin_memcpy(&ur, &fr, 8); }\n"
            "            else if (op == 7u) { fr = fa - fb; __builtin_memcpy(&ur, &fr, 8); }\n"
            "            else if (op == 8u) { fr = fa / fb; __builtin_memcpy(&ur, &fr, 8); }\n"
            "            else if (op == 9u) { if ((ua & 0x7FFFFFFFFFFFFFFFULL) > 0x7FF0000000000000ULL && (ua & 0x0008000000000000ULL) == 0ULL) ur = ua | 0x0008000000000000ULL; else if ((ub & 0x7FFFFFFFFFFFFFFFULL) > 0x7FF0000000000000ULL && (ub & 0x0008000000000000ULL) == 0ULL) ur = ub | 0x0008000000000000ULL; else if ((ua & 0x7FFFFFFFFFFFFFFFULL) > 0x7FF0000000000000ULL) ur = ua; else if ((ub & 0x7FFFFFFFFFFFFFFFULL) > 0x7FF0000000000000ULL) ur = ub; else if (fa == 0.0 && fb == 0.0) ur = (ua & 0x8000000000000000ULL) == 0 ? ua : ub; else { fr = fa > fb ? fa : fb; __builtin_memcpy(&ur, &fr, 8); } }\n"
            "            else if (op == 10u) { if ((ua & 0x7FFFFFFFFFFFFFFFULL) > 0x7FF0000000000000ULL && (ua & 0x0008000000000000ULL) == 0ULL) ur = ua | 0x0008000000000000ULL; else if ((ub & 0x7FFFFFFFFFFFFFFFULL) > 0x7FF0000000000000ULL && (ub & 0x0008000000000000ULL) == 0ULL) ur = ub | 0x0008000000000000ULL; else if ((ua & 0x7FFFFFFFFFFFFFFFULL) > 0x7FF0000000000000ULL) ur = ua; else if ((ub & 0x7FFFFFFFFFFFFFFFULL) > 0x7FF0000000000000ULL) ur = ub; else if (fa == 0.0 && fb == 0.0) ur = (ua & 0x8000000000000000ULL) != 0 ? ua : ub; else { fr = fa < fb ? fa : fb; __builtin_memcpy(&ur, &fr, 8); } }\n"
            "            else if (op == 11u) { fr = __builtin_fmax(fa, fb); __builtin_memcpy(&ur, &fr, 8); }\n"
            "            else if (op == 12u) { fr = __builtin_fmin(fa, fb); __builtin_memcpy(&ur, &fr, 8); }\n"
            "            else if (op == 13u) ur = (fa == fb) ? 0xFFFFFFFFFFFFFFFFULL : 0ULL;\n"
            "            else if (op == 14u) ur = (fa > fb) ? 0xFFFFFFFFFFFFFFFFULL : 0ULL;\n"
            "            else if (op == 15u) ur = (fa >= fb) ? 0xFFFFFFFFFFFFFFFFULL : 0ULL;\n"
            "            else if (op == 18u) ur = (__builtin_fabs(fa) > __builtin_fabs(fb)) ? 0xFFFFFFFFFFFFFFFFULL : 0ULL;\n"
            "            else if (op == 19u) ur = (__builtin_fabs(fa) >= __builtin_fabs(fb)) ? 0xFFFFFFFFFFFFFFFFULL : 0ULL;\n"
            "            else if (op == 20u) { fr = __builtin_fma(fa, fb, fc); __builtin_memcpy(&ur, &fr, 8); }\n"
            "            else if (op == 21u) { fr = __builtin_fma(-fa, fb, fc); __builtin_memcpy(&ur, &fr, 8); }\n"
            "            out |= ((unsigned __int128)ur) << (i * 64u);\n"
            "        }\n"
            "    }\n"
            "    return out;\n"
            "}\n"
            "static inline unsigned __int128 __hex_neon_fp_elem(unsigned op, unsigned sz, unsigned lanes, unsigned lane, unsigned __int128 a, unsigned __int128 b, unsigned __int128 c) {\n"
            "    unsigned __int128 bcast = 0;\n"
            "    if (sz == 32u) {\n"
            "        uint32_t eb = (uint32_t)(b >> (lane * 32u));\n"
            "        for (unsigned i = 0; i < lanes; ++i) bcast |= ((unsigned __int128)eb) << (i * 32u);\n"
            "    } else {\n"
            "        uint64_t eb = (uint64_t)(b >> (lane * 64u));\n"
            "        for (unsigned i = 0; i < lanes; ++i) bcast |= ((unsigned __int128)eb) << (i * 64u);\n"
            "    }\n"
            "    unsigned bop = (op == 0u) ? 6u : ((op == 1u) ? 20u : 21u);\n"
            "    return __hex_neon_fp_binop(bop, sz, lanes, a, bcast, c);\n"
            "}\n"
            "static inline unsigned __int128 __hex_neon_fp_unop(unsigned op, unsigned sz, unsigned lanes, unsigned __int128 a, unsigned __int128 d) {\n"
            "    if (op == 7u || op == 8u) {\n"
            "        uint64_t lo = 0;\n"
            "        for (unsigned i = 0; i < 2u; ++i) {\n"
            "            uint64_t ua = (uint64_t)(a >> (i * 64u)); double da; __builtin_memcpy(&da, &ua, 8);\n"
            "            float f = (float)da; uint32_t uf; __builtin_memcpy(&uf, &f, 4);\n"
            "            lo |= ((uint64_t)uf) << (i * 32u);\n"
            "        }\n"
            "        return (op == 8u) ? ((((unsigned __int128)lo) << 64u) | (uint64_t)d) : (unsigned __int128)lo;\n"
            "    }\n"
            "    if (op == 9u || op == 10u) {\n"
            "        unsigned __int128 out = 0; unsigned base = (op == 10u) ? 2u : 0u;\n"
            "        for (unsigned i = 0; i < 2u; ++i) {\n"
            "            uint32_t ua = (uint32_t)(a >> ((base + i) * 32u)); float fa; __builtin_memcpy(&fa, &ua, 4);\n"
            "            double dd = (double)fa; uint64_t ud; __builtin_memcpy(&ud, &dd, 8);\n"
            "            out |= ((unsigned __int128)ud) << (i * 64u);\n"
            "        }\n"
            "        return out;\n"
            "    }\n"
            "    unsigned __int128 out = 0;\n"
            "    for (unsigned i = 0; i < lanes; ++i) {\n"
            "        if (sz == 32u) {\n"
            "            uint32_t ua = (uint32_t)(a >> (i * 32u)), ur = 0; float fa, fr;\n"
            "            __builtin_memcpy(&fa, &ua, 4);\n"
            "            if (op == 0u) ur = ua ^ 0x80000000u;\n"
            "            else if (op == 1u) ur = ua & 0x7FFFFFFFu;\n"
            "            else if (op == 2u) { fr = __builtin_sqrtf(fa); __builtin_memcpy(&ur, &fr, 4); }\n"
            "            else if (op == 3u) { fr = (float)(int32_t)ua; __builtin_memcpy(&ur, &fr, 4); }\n"
            "            else if (op == 4u) { fr = (float)ua; __builtin_memcpy(&ur, &fr, 4); }\n"
            "            else if (op == 5u) ur = (uint32_t)__hex_a64_fp_to_int((double)fa, 32u, 1u, 0u);\n"
            "            else if (op == 6u) ur = (uint32_t)__hex_a64_fp_to_int((double)fa, 32u, 0u, 0u);\n"
            "            else if (op == 11u) ur = (fa == 0.0f) ? 0xFFFFFFFFu : 0u;\n"
            "            else if (op == 12u) ur = (fa > 0.0f) ? 0xFFFFFFFFu : 0u;\n"
            "            else if (op == 13u) ur = (fa >= 0.0f) ? 0xFFFFFFFFu : 0u;\n"
            "            else if (op == 14u) ur = (fa <= 0.0f) ? 0xFFFFFFFFu : 0u;\n"
            "            else if (op == 15u) ur = (fa < 0.0f) ? 0xFFFFFFFFu : 0u;\n"
            "            out |= ((unsigned __int128)ur) << (i * 32u);\n"
            "        } else {\n"
            "            uint64_t ua = (uint64_t)(a >> (i * 64u)), ur = 0; double fa, fr;\n"
            "            __builtin_memcpy(&fa, &ua, 8);\n"
            "            if (op == 0u) ur = ua ^ 0x8000000000000000ULL;\n"
            "            else if (op == 1u) ur = ua & 0x7FFFFFFFFFFFFFFFULL;\n"
            "            else if (op == 2u) { fr = __builtin_sqrt(fa); __builtin_memcpy(&ur, &fr, 8); }\n"
            "            else if (op == 3u) { fr = (double)(int64_t)ua; __builtin_memcpy(&ur, &fr, 8); }\n"
            "            else if (op == 4u) { fr = (double)ua; __builtin_memcpy(&ur, &fr, 8); }\n"
            "            else if (op == 5u) ur = __hex_a64_fp_to_int(fa, 64u, 1u, 0u);\n"
            "            else if (op == 6u) ur = __hex_a64_fp_to_int(fa, 64u, 0u, 0u);\n"
            "            else if (op == 11u) ur = (fa == 0.0) ? 0xFFFFFFFFFFFFFFFFULL : 0ULL;\n"
            "            else if (op == 12u) ur = (fa > 0.0) ? 0xFFFFFFFFFFFFFFFFULL : 0ULL;\n"
            "            else if (op == 13u) ur = (fa >= 0.0) ? 0xFFFFFFFFFFFFFFFFULL : 0ULL;\n"
            "            else if (op == 14u) ur = (fa <= 0.0) ? 0xFFFFFFFFFFFFFFFFULL : 0ULL;\n"
            "            else if (op == 15u) ur = (fa < 0.0) ? 0xFFFFFFFFFFFFFFFFULL : 0ULL;\n"
            "            out |= ((unsigned __int128)ur) << (i * 64u);\n"
            "        }\n"
            "    }\n"
            "    return out;\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_neon_helper_mask & kNeonHelperExt) {
        emit_c(
            "#ifndef HEX_A64_NEON_EXT\n"
            "#define HEX_A64_NEON_EXT\n"
            "static inline unsigned __int128 __hex_a64_neon_ext(unsigned w, unsigned imm, unsigned __int128 a, unsigned __int128 b) {\n"
            "    unsigned __int128 out = 0;\n"
            "    unsigned bytes = w / 8u;\n"
            "    for (unsigned i = 0u; i < bytes; ++i) {\n"
            "        unsigned pos = i + imm;\n"
            "        uint64_t byte = (pos < bytes) ? ((uint64_t)(a >> (pos * 8u)) & 0xFFu) : ((uint64_t)(b >> ((pos - bytes) * 8u)) & 0xFFu);\n"
            "        out |= ((unsigned __int128)byte) << (i * 8u);\n"
            "    }\n"
            "    return out;\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_neon_helper_mask & kNeonHelperWiden) {
        emit_c(
            "#ifndef HEX_A64_NEON_WIDEN\n"
            "#define HEX_A64_NEON_WIDEN\n"
            "static inline unsigned __int128 __hex_a64_neon_widen(unsigned is_signed, unsigned is_high, unsigned esize, unsigned sh, unsigned __int128 a) {\n"
            "    unsigned __int128 out = 0;\n"
            "    uint64_t smask = (1ULL << esize) - 1ULL;\n"
            "    uint64_t ssign = 1ULL << (esize - 1u);\n"
            "    unsigned desize = esize * 2u;\n"
            "    uint64_t dmask = (desize == 64u) ? ~0ULL : ((1ULL << desize) - 1ULL);\n"
            "    unsigned lanes = 64u / esize;\n"
            "    unsigned base = is_high ? lanes : 0u;\n"
            "    for (unsigned i = 0u; i < lanes; ++i) {\n"
            "        uint64_t u = (uint64_t)(a >> ((base + i) * esize)) & smask;\n"
            "        uint64_t wide = is_signed ? (uint64_t)((int64_t)((u ^ ssign) - ssign)) : u;\n"
            "        uint64_t r = (wide << sh) & dmask;\n"
            "        out |= ((unsigned __int128)r) << (i * desize);\n"
            "    }\n"
            "    return out;\n"
            "}\n"
            "static inline unsigned __int128 __hex_a64_neon_xtn(unsigned is_high, unsigned esize, unsigned __int128 d, unsigned __int128 a) {\n"
            "    unsigned __int128 out = is_high ? (d & (unsigned __int128)0xFFFFFFFFFFFFFFFFULL) : 0;\n"
            "    uint64_t mask = (1ULL << esize) - 1ULL;\n"
            "    unsigned lanes = 64u / esize;\n"
            "    unsigned base_sh = is_high ? 64u : 0u;\n"
            "    for (unsigned i = 0u; i < lanes; ++i) {\n"
            "        uint64_t v = (uint64_t)(a >> (i * esize * 2u)) & mask;\n"
            "        out |= ((unsigned __int128)v) << (base_sh + i * esize);\n"
            "    }\n"
            "    return out;\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_neon_helper_mask & kNeonHelperReduce) {
        emit_c(
            "#ifndef HEX_A64_NEON_REDUCE\n"
            "#define HEX_A64_NEON_REDUCE\n"
            "static inline unsigned __int128 __hex_a64_neon_reduce(unsigned widen, unsigned esize, unsigned w, unsigned __int128 a) {\n"
            "    uint64_t mask = (1ULL << esize) - 1ULL;\n"
            "    uint64_t sum = 0;\n"
            "    unsigned lanes = w / esize;\n"
            "    for (unsigned i = 0u; i < lanes; ++i) sum += (uint64_t)(a >> (i * esize)) & mask;\n"
            "    if (!widen) sum &= mask;\n"
            "    return (unsigned __int128)sum;\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_neon_helper_mask & kNeonHelperTbl) {
        emit_c(
            "#ifndef HEX_A64_NEON_TBL\n"
            "#define HEX_A64_NEON_TBL\n"
            "static inline unsigned __int128 __hex_a64_neon_tbl1(unsigned w, unsigned __int128 tbl, unsigned __int128 idx) {\n"
            "    unsigned __int128 out = 0;\n"
            "    unsigned bytes = w / 8u;\n"
            "    for (unsigned i = 0u; i < bytes; ++i) {\n"
            "        unsigned k = (unsigned)((idx >> (i * 8u)) & 0xFFu);\n"
            "        if (k < 16u) out |= ((tbl >> (k * 8u)) & (unsigned __int128)0xFFu) << (i * 8u);\n"
            "    }\n"
            "    return out;\n"
            "}\n"
            "static inline unsigned __int128 __hex_a64_neon_tbl_step(unsigned w, unsigned base, unsigned __int128 tbl, unsigned __int128 idx, unsigned __int128 acc) {\n"
            "    unsigned __int128 out = acc;\n"
            "    unsigned bytes = w / 8u;\n"
            "    for (unsigned i = 0u; i < bytes; ++i) {\n"
            "        unsigned k = (unsigned)((idx >> (i * 8u)) & 0xFFu);\n"
            "        if (k >= base && k < base + 16u) {\n"
            "            unsigned __int128 mask = (unsigned __int128)0xFFu << (i * 8u);\n"
            "            out = (out & ~mask) | (((tbl >> ((k - base) * 8u)) & (unsigned __int128)0xFFu) << (i * 8u));\n"
            "        }\n"
            "    }\n"
            "    return (w == 64u) ? (out & (unsigned __int128)0xFFFFFFFFFFFFFFFFULL) : out;\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_neon_struct_helpers) {
        emit_c(
            "#ifndef HEX_A64_NEON_STRUCT_HELPERS\n"
            "#define HEX_A64_NEON_STRUCT_HELPERS\n"
            "static inline unsigned __int128 __hex_neon_ld1r(const void* p, unsigned esize, unsigned lanes) {\n"
            "    uint64_t elem = 0; __builtin_memcpy(&elem, p, esize);\n"
            "    unsigned __int128 out = 0;\n"
            "    for (unsigned i = 0; i < lanes; ++i) out |= ((unsigned __int128)elem) << (i * esize * 8u);\n"
            "    return out;\n"
            "}\n"
            "static inline unsigned __int128 __hex_neon_ld_lane(const void* p, unsigned __int128 v, unsigned esize, unsigned lane) {\n"
            "    uint64_t elem = 0; __builtin_memcpy(&elem, p, esize);\n"
            "    unsigned sh = lane * esize * 8u;\n"
            "    unsigned __int128 mask = (esize == 8u) ? (unsigned __int128)0xFFFFFFFFFFFFFFFFULL : (((unsigned __int128)1 << (esize * 8u)) - 1u);\n"
            "    return (v & ~(mask << sh)) | (((unsigned __int128)elem) << sh);\n"
            "}\n"
            "static inline void __hex_neon_st_lane(void* p, unsigned __int128 v, unsigned esize, unsigned lane) {\n"
            "    uint64_t elem = (uint64_t)(v >> (lane * esize * 8u));\n"
            "    __builtin_memcpy(p, &elem, esize);\n"
            "}\n"
            "static inline unsigned __int128 __hex_neon_ld_struct_reg(const void* p, unsigned k, unsigned r, unsigned esize, unsigned lanes) {\n"
            "    const unsigned char* bp = (const unsigned char*)p;\n"
            "    unsigned __int128 out = 0;\n"
            "    for (unsigned i = 0; i < lanes; ++i) {\n"
            "        uint64_t elem = 0; __builtin_memcpy(&elem, bp + (i * k + r) * esize, esize);\n"
            "        out |= ((unsigned __int128)elem) << (i * esize * 8u);\n"
            "    }\n"
            "    return out;\n"
            "}\n"
            "static inline void __hex_neon_st_struct_reg(void* p, unsigned __int128 v, unsigned k, unsigned r, unsigned esize, unsigned lanes) {\n"
            "    unsigned char* bp = (unsigned char*)p;\n"
            "    for (unsigned i = 0; i < lanes; ++i) {\n"
            "        uint64_t elem = (uint64_t)(v >> (i * esize * 8u));\n"
            "        __builtin_memcpy(bp + (i * k + r) * esize, &elem, esize);\n"
            "    }\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_neon_tail_helpers) {
        emit_c(
            "#ifndef HEX_A64_NEON_TAIL_HELPERS\n"
            "#define HEX_A64_NEON_TAIL_HELPERS\n"
            "static inline int64_t __hex_sext_u64(uint64_t v, unsigned bits) {\n"
            "    if (bits >= 64u) return (int64_t)v;\n"
            "    uint64_t m = 1ULL << (bits - 1u);\n"
            "    return (int64_t)((v ^ m) - m);\n"
            "}\n"
            "static inline uint64_t __hex_mask_u64(unsigned bits) {\n"
            "    return (bits >= 64u) ? 0xFFFFFFFFFFFFFFFFULL : ((1ULL << bits) - 1ULL);\n"
            "}\n"
            "static inline unsigned __int128 __hex_neon_tail_binop(unsigned op, unsigned sz_log2, unsigned q, unsigned __int128 a, unsigned __int128 b, unsigned __int128 c) {\n"
            "    unsigned esize = 8u << sz_log2;\n"
            "    unsigned reg_bits = q ? 128u : 64u;\n"
            "    unsigned lanes = reg_bits / esize;\n"
            "    uint64_t mask = __hex_mask_u64(esize);\n"
            "    if (op == 105u && esize == 64u) {\n"
            "        uint64_t ua = (uint64_t)(q ? (a >> 64u) : a), ub = (uint64_t)(q ? (b >> 64u) : b);\n"
            "        unsigned __int128 r = 0;\n"
            "        for (unsigned k = 0; k < 64u; ++k) if ((ua >> k) & 1ULL) r ^= ((unsigned __int128)ub << k);\n"
            "        return r;\n"
            "    }\n"
            "    if (op == 102u || op == 103u || op == 104u || op == 105u || op == 122u) {\n"
            "        unsigned w2 = esize * 2u;\n"
            "        uint64_t mask2 = __hex_mask_u64(w2);\n"
            "        unsigned nlanes = 64u / esize;\n"
            "        unsigned src_sh = q ? 64u : 0u;\n"
            "        unsigned __int128 out = 0;\n"
            "        for (unsigned i = 0; i < nlanes; ++i) {\n"
            "            uint64_t ua = (uint64_t)(a >> (src_sh + i * esize)) & mask;\n"
            "            uint64_t ub = (uint64_t)(b >> (src_sh + i * esize)) & mask;\n"
            "            uint64_t uc = (uint64_t)(c >> (i * w2)) & mask2;\n"
            "            uint64_t r = 0;\n"
            "            if (op == 102u) r = (ua * ub) & mask2;\n"
            "            else if (op == 103u) r = (uint64_t)(__hex_sext_u64(ua, esize) * __hex_sext_u64(ub, esize)) & mask2;\n"
            "            else if (op == 104u) r = (ua + ub) & mask2;\n"
            "            else if (op == 105u) { for (unsigned k = 0; k < esize; ++k) if ((ua >> k) & 1ULL) r ^= (ub << k); r &= mask2; }\n"
            "            else if (op == 122u) r = (uc + ua * ub) & mask2;\n"
            "            out |= ((unsigned __int128)r) << (i * w2);\n"
            "        }\n"
            "        return out;\n"
            "    }\n"
            "    if (op == 123u) {\n"
            "        unsigned w2 = esize * 2u;\n"
            "        uint64_t mask2 = __hex_mask_u64(w2);\n"
            "        unsigned nlanes = 64u / esize;\n"
            "        uint64_t lo = 0;\n"
            "        for (unsigned i = 0; i < nlanes; ++i) {\n"
            "            uint64_t ua = (uint64_t)(a >> (i * w2)) & mask2;\n"
            "            uint64_t ub = (uint64_t)(b >> (i * w2)) & mask2;\n"
            "            uint64_t r = ((ua + ub) >> esize) & mask;\n"
            "            lo |= r << (i * esize);\n"
            "        }\n"
            "        return q ? ((((unsigned __int128)lo) << 64u) | (uint64_t)c) : (unsigned __int128)lo;\n"
            "    }\n"
            "    if (op == 119u) {\n"
            "        unsigned __int128 out = 0;\n"
            "        unsigned half = lanes / 2u;\n"
            "        for (unsigned i = 0; i < lanes; ++i) {\n"
            "            unsigned __int128 src = (i < half) ? a : b;\n"
            "            unsigned idx = (i < half) ? (i * 2u) : ((i - half) * 2u);\n"
            "            uint64_t u0 = (uint64_t)(src >> (idx * esize)) & mask;\n"
            "            uint64_t u1 = (uint64_t)(src >> ((idx + 1u) * esize)) & mask;\n"
            "            uint64_t r = (u0 + u1) & mask;\n"
            "            out |= ((unsigned __int128)r) << (i * esize);\n"
            "        }\n"
            "        return out;\n"
            "    }\n"
            "    unsigned __int128 out = 0;\n"
            "    for (unsigned i = 0; i < lanes; ++i) {\n"
            "        uint64_t ua = (uint64_t)(a >> (i * esize)) & mask;\n"
            "        uint64_t ub = (uint64_t)(b >> (i * esize)) & mask;\n"
            "        uint64_t uc = (uint64_t)(c >> (i * esize)) & mask;\n"
            "        int64_t sa = __hex_sext_u64(ua, esize), sb = __hex_sext_u64(ub, esize);\n"
            "        uint64_t r = 0;\n"
            "        if (op == 100u) r = (ua * ub) & mask;\n"
            "        else if (op == 120u) r = (uc + ua * ub) & mask;\n"
            "        else if (op == 121u) r = (uc - ua * ub) & mask;\n"
            "        else if (op == 101u) {\n"
            "            __int128 p = ((__int128)sa * (__int128)sb) * 2;\n"
            "            __int128 smin = -((__int128)1 << (esize - 1u)), smax = ((__int128)1 << (esize - 1u)) - 1;\n"
            "            __int128 v = p >> esize;\n"
            "            if (v < smin) v = smin; else if (v > smax) v = smax;\n"
            "            r = (uint64_t)v & mask;\n"
            "        }\n"
            "        else if (op == 106u) r = (uint64_t)((sa + sb) >> 1) & mask;\n"
            "        else if (op == 107u) r = ((ua + ub) >> 1u) & mask;\n"
            "        else if (op == 108u) r = (uint64_t)((sa + sb + 1) >> 1) & mask;\n"
            "        else if (op == 109u) r = ((ua + ub + 1ULL) >> 1u) & mask;\n"
            "        else if (op == 110u || op == 112u) {\n"
            "            __int128 smin = -((__int128)1 << (esize - 1u)), smax = ((__int128)1 << (esize - 1u)) - 1;\n"
            "            __int128 v = (op == 110u) ? ((__int128)sa + (__int128)sb) : ((__int128)sa - (__int128)sb);\n"
            "            if (v < smin) v = smin; else if (v > smax) v = smax;\n"
            "            r = (uint64_t)v & mask;\n"
            "        }\n"
            "        else if (op == 111u) { unsigned __int128 v = (unsigned __int128)ua + ub; r = (v > mask) ? mask : (uint64_t)v; }\n"
            "        else if (op == 113u) { r = (ua < ub) ? 0ULL : (ua - ub); }\n"
            "        else if (op == 114u) r = (uint64_t)(sa > sb ? sa : sb) & mask;\n"
            "        else if (op == 115u) r = (ua > ub ? ua : ub);\n"
            "        else if (op == 116u) r = (uint64_t)(sa < sb ? sa : sb) & mask;\n"
            "        else if (op == 117u) r = (ua < ub ? ua : ub);\n"
            "        else if (op == 118u) r = ((ua & ub) != 0ULL) ? mask : 0ULL;\n"
            "        out |= ((unsigned __int128)r) << (i * esize);\n"
            "    }\n"
            "    return out;\n"
            "}\n"
            "static inline unsigned __int128 __hex_neon_tail_unop(unsigned op, unsigned sz_log2, unsigned q, unsigned __int128 a) {\n"
            "    if (op == 135u) return (unsigned __int128)((uint64_t)a + (uint64_t)(a >> 64u));\n" 
            "    unsigned esize = 8u << sz_log2;\n"
            "    unsigned lanes = (q ? 128u : 64u) / esize;\n"
            "    uint64_t mask = __hex_mask_u64(esize);\n"
            "    uint64_t acc = (uint64_t)a & mask;\n"
            "    for (unsigned i = 1; i < lanes; ++i) {\n"
            "        uint64_t u = (uint64_t)(a >> (i * esize)) & mask;\n"
            "        int64_t su = __hex_sext_u64(u, esize), sa = __hex_sext_u64(acc, esize);\n"
            "        if (op == 124u && su > sa) acc = u;\n"
            "        else if (op == 125u && u > acc) acc = u;\n"
            "        else if (op == 126u && su < sa) acc = u;\n"
            "        else if (op == 127u && u < acc) acc = u;\n"
            "    }\n"
            "    return (unsigned __int128)acc;\n"
            "}\n"
            "static inline unsigned __int128 __hex_neon_tail_shift(unsigned op, unsigned sz_log2, unsigned q, unsigned sh, unsigned __int128 a, unsigned __int128 d) {\n"
            "    unsigned esize = 8u << sz_log2;\n"
            "    uint64_t mask = __hex_mask_u64(esize);\n"
            "    if (op == 128u || op == 129u) {\n"
            "        unsigned w2 = esize * 2u; uint64_t mask2 = __hex_mask_u64(w2);\n"
            "        unsigned nlanes = 64u / esize; uint64_t lo = 0;\n"
            "        for (unsigned i = 0; i < nlanes; ++i) {\n"
            "            uint64_t ua = (uint64_t)(a >> (i * w2)) & mask2;\n"
            "            uint64_t r = 0;\n"
            "            if (op == 128u) r = (ua >> sh) & mask;\n"
            "            else { int64_t v = __hex_sext_u64(ua, w2) >> sh; r = (v < 0) ? 0ULL : ((uint64_t)v > mask ? mask : (uint64_t)v); }\n"
            "            lo |= r << (i * esize);\n"
            "        }\n"
            "        return q ? ((((unsigned __int128)lo) << 64u) | (uint64_t)d) : (unsigned __int128)lo;\n"
            "    }\n"
            "    if (op == 130u || op == 131u) {\n"
            "        unsigned w2 = esize * 2u; uint64_t mask2 = __hex_mask_u64(w2);\n"
            "        unsigned nlanes = 64u / esize; unsigned src_sh = q ? 64u : 0u;\n"
            "        unsigned __int128 out = 0;\n"
            "        for (unsigned i = 0; i < nlanes; ++i) {\n"
            "            uint64_t ua = (uint64_t)(a >> (src_sh + i * esize)) & mask;\n"
            "            uint64_t r = (op == 130u) ? (((uint64_t)__hex_sext_u64(ua, esize) << sh) & mask2) : ((ua << sh) & mask2);\n"
            "            out |= ((unsigned __int128)r) << (i * w2);\n"
            "        }\n"
            "        return out;\n"
            "    }\n"
            "    unsigned lanes = (q ? 128u : 64u) / esize;\n"
            "    unsigned __int128 out = 0;\n"
            "    for (unsigned i = 0; i < lanes; ++i) {\n"
            "        uint64_t ua = (uint64_t)(a >> (i * esize)) & mask;\n"
            "        uint64_t ud = (uint64_t)(d >> (i * esize)) & mask;\n"
            "        uint64_t r = 0;\n"
            "        if (op == 132u) { int64_t sa = __hex_sext_u64(ua, esize); int64_t s = (sh >= esize) ? (sa < 0 ? -1 : 0) : (sa >> sh); r = (ud + (uint64_t)s) & mask; }\n"
            "        else if (op == 133u) { uint64_t s = (sh >= esize) ? 0ULL : (ua >> sh); r = (ud + s) & mask; }\n"
            "        else if (op == 134u) { uint64_t s = (sh >= esize) ? 0ULL : (ua >> sh); uint64_t keep = (sh >= esize) ? 0ULL : (mask >> sh); r = (ud & ~keep) | s; }\n"
            "        out |= ((unsigned __int128)r) << (i * esize);\n"
            "    }\n"
            "    return out;\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_ret_typedef_mask & kRetTypedefV128x2) {
        emit_c("#ifndef HEX_A64_RET_V128X2\n#define HEX_A64_RET_V128X2\ntypedef struct { hex_vec128_t v0; hex_vec128_t v1; } hex_ret_v128x2_t;\n#endif\n");
      }
      if (func.arm64_ret_typedef_mask & kRetTypedefV128x3) {
        emit_c("#ifndef HEX_A64_RET_V128X3\n#define HEX_A64_RET_V128X3\ntypedef struct { hex_vec128_t v0; hex_vec128_t v1; hex_vec128_t v2; } hex_ret_v128x3_t;\n#endif\n");
      }
      if (func.arm64_ret_typedef_mask & kRetTypedefV128x4) {
        emit_c("#ifndef HEX_A64_RET_V128X4\n#define HEX_A64_RET_V128X4\ntypedef struct { hex_vec128_t v0; hex_vec128_t v1; hex_vec128_t v2; hex_vec128_t v3; } hex_ret_v128x4_t;\n#endif\n");
      }
      if (func.arm64_fp_to_int_helper || func.arm64_neon_fp_helpers) {
        // Value semantics only: FPSR/FPCR exception side effects are not
        // represented by this C backend. Never execute an out-of-range cast.
        emit_c(
            "#ifndef HEX_A64_FP_TO_INT_VALUE\n"
            "#define HEX_A64_FP_TO_INT_VALUE\n"
            "static inline uint64_t __hex_a64_fp_to_int(double x, unsigned bits, unsigned sign, unsigned mode)\n"
            "{\n"
            "    if (x != x) return 0;\n"
            "    unsigned negative = x < 0;\n"
            "    if (negative && !sign) return 0;\n"
            "    double mag = negative ? -x : x;\n"
            "    uint64_t high = (uint64_t)1 << (bits - 1);\n"
            "    uint64_t limit = sign ? high - !negative : high | (high - 1);\n"
            "    uint64_t value = limit;\n"
            "    if (mag < 0x1p64) {\n"
            "        value = (uint64_t)mag;\n"
            "        if (value < limit) {\n"
            "            double fraction = mag - (double)value;\n"
            "            if ((mode == 1 && (fraction > 0.5 || (fraction == 0.5 && (value & 1)))) ||\n"
            "                (mode == 4 && fraction >= 0.5) ||\n"
            "                (fraction > 0 && ((mode == 2 && !negative) || (mode == 3 && negative)))) ++value;\n"
            "        } else value = limit;\n"
            "    }\n"
            "    return negative ? (uint64_t)0 - value : value;\n"
            "}\n"
            "#endif\n");
      }
      if (opts_.emit_unk_extern_decls || opts_.emit_g_extern_decls) {
        emit_unk_extern_decls(func);
      }
      emit_call_extern_decls(func, call_decls);
      // #10014: a failed extern worklist allocation must terminate printing
      // before a strict signed-narrow initializer can mask OOM as unsupported.
      // See test_extern_worklist_oom_precedes_initializer_conflict.
      if (oom_ || declaration_conflict_) {
        call_decls_ = nullptr;
        cur_func_ = nullptr;
        var_decl_index_ = nullptr;
        return;
      }
      record_line(func.entry_addr, func.entry_block);
      const hex::StringView emitted_name = resolve_emitted_func_name(func);
      if (emitted_name == func.arm64_frame_tail) declaration_conflict_ = true;
      if (func.name == hex::StringView("main", 4u) && emitted_name != func.name &&
          !func_declares_name(func, func.name)) {
        renamed_main_ = emitted_name;
      } else {
        renamed_main_ = hex::StringView{};
      }
      if (opts_.ambiguous_return) emit_c("/* unresolved GP/FP return */ ");
      const bool entry_stub = call_decls.needs_entry_stub() || func.arm64_stack_saved_gp ||
                              func.arm64_stack_saved_fp;
      if (func.arm64_hfa_prefix || entry_stub)
        body_name_ = private_name("hex_body_", emitted_name);
      if (entry_stub) {
        entry_x8_ = private_name("hex_entry_x8");
        entry_x20_ = private_name("hex_entry_x20");
        if (func.arm64_frame_bytes) frame_out_ = private_name("hex_frame_out");
      }
      auto signature = [&](bool body) {
        if (body && func.arm64_frame_bytes) emit_c("void");
        else emit_type(func.ret_type);
        emit_ch(' ');
        emit_sv(body ? body_name_ : emitted_name);
        emit_ch('(');
        const uint32_t count = entry_stub && func.param_count > 10u ? 10u : func.param_count;
        if (func.param_count == 0u || !func.params) {
          emit_c("void");
        } else {
          for (uint32_t i = 0u; i < count; ++i) {
            if (i > 0u) emit_c(", ");
            emit_type(func.params[i].type);
            if (!func.params[i].name.empty()) {
              emit_ch(' ');
              emit_sv(func.params[i].name);
            }
          }
        }
        if (body && entry_stub) {
          emit_c(", void *");
          emit_sv(entry_x8_);
          emit_c(", uint64_t ");
          emit_sv(entry_x20_);
          for (uint32_t i = count; func.params && i < func.param_count; ++i) {
            emit_c(", ");
            emit_type(func.params[i].type);
            emit_ch(' ');
            emit_sv(func.params[i].name);
          }
          if (func.arm64_frame_bytes) {
            emit_c(", unsigned char *stack_frame, hex_frame_call *");
            emit_sv(frame_out_);
          } else if (func.arm64_guard_frame_bytes) emit_c(", unsigned char *stack_frame");
        }
      };
      if (func.arm64_hfa_prefix) {
        // No shorter public prototype: only the private implementation
        // returns a statically known prefix of the register result.
        if (entry_stub) { declaration_conflict_ = true; return; }
        emit_hfa_entry(func, emitted_name);
        emit_c("__attribute__((used, noinline)) static ");
      }
      signature(func.arm64_hfa_prefix != 0u);
      if (entry_stub) {
        emit_c(");\n");
        emit_stack_entry(func, emitted_name);
        emit_c("__attribute__((used, noinline)) static ");
        signature(true);
      }
      emit_c(")\n{\n");
    }

    const uint32_t body_indent = opts_.emit_function_header ? 1u : 0u;
    bool emitted_decls = false;
    if (call_decls_ && call_decls_->needs_gp_bank()) {
      // #10016 / 4927999910. Only entry leaves need initialization.
      // Other omitted registers are defined by a dominating bridge or
      // by bridges on every incoming edge (test_x8_repeated_target_vectors).
      const auto name = func.arm64_x8_gp_name;
      if (name.empty() || func_declares_name(func, name)) declaration_conflict_ = true;
      emit_c("    uint64_t ");
      emit_sv(name);
      emit_c(func.arm64_capture_x8 ? "[9];\n" : "[8];\n");
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (!(func.arm64_x8_gp_inputs & (1u << r))) continue;
        emit_c("    ");
        emit_entry_gp_assignment(r);
        emit_c(";\n");
      }
      emitted_decls = true;
    }
    if (opts_.emit_decls_at_top && func.local_count > 0u && func.locals) {
      for (uint32_t i = 0u; i < func.local_count; ++i) {
        emit_decl(func.locals[i], body_indent);
        emitted_decls = true;
      }
    }

    const bool has_body_stmts =
        func.body && (func.body->kind != CSTMT_BLOCK || func.body->stmt_count > 0u);
    if (emitted_decls && has_body_stmts) {
      emit_ch('\n');
    }

    for_each_printed_body_stmt(func.body, [&](const CStmt* stmt, bool last) {
      emit_stmt(stmt, body_indent, 0u, last);
      return !oom_ && !truncated_;
    });

    if (opts_.emit_function_header) {
      emit_c("}\n");
    }
    call_decls_ = nullptr;
    cur_func_ = nullptr;
    var_decl_index_ = nullptr;
  }

  void print_standalone_stmt(const CStmt* stmt) {
    if (!stmt) return;
    emit_stmt(stmt, 0u, 0u);
  }

  void print_standalone_expr(const CExpr* expr) {
    if (!expr) return;
    record_line(expr->source_addr, expr->source_block);
    emit_expr(expr, 0u);
  }

 private:
  void emit_unk_extern_decls(const CFuncAst& func) {
    UnkExternSet set;
    const bool allow_unk = opts_.emit_unk_extern_decls;
    const bool allow_g = opts_.emit_g_extern_decls;
    ExprVisitGuard unk_guard;
    for (uint32_t i = 0u; opts_.emit_decls_at_top && func.locals && i < func.local_count; ++i) {
      collect_unk_expr(set, unk_guard, func, func.locals[i].init, 0u, allow_unk, allow_g);
    }
    collect_unk_stmt(set, unk_guard, func, func.body, 0u, allow_unk, allow_g);
    for (uint32_t i = 0u; i < set.count; ++i) {
      emit_c("extern unsigned char ");
      emit_sv(set.names[i]);
      emit_c("[];\n");
    }
  }

  // The declaration emitted for a direct callee, or false when none was
  // emitted (no header, a reserved name, or a non-cast signature conflict).
  bool declared_call_type(const CExpr* e, CType* out) const {
    if (!call_decls_ || !e || e->kind != CEXPR_CALL || e->lhs || e->text.empty()) return false;
    for (uint32_t i = 0u; i < call_decls_->count; ++i) {
      if (call_decls_->names[i] != e->text) continue;
      switch (call_decls_->state[i]) {
        case CallExternState::Conflict:
          return false;
        case CallExternState::Empty:
          *out = CType::void_t();
          return true;
        case CallExternState::CastOnly:
        case CallExternState::DirectX0Widened:
          *out = CType::u(64u);
          return true;
        case CallExternState::DirectAgreed: {
          const CType& t = call_decls_->sigs[i] ? call_decls_->sigs[i]->ret_type : call_decls_->ret_types[i];
          *out = t.is_known() ? t : CType::u(64u);
          return true;
        }
      }
    }
    return false;
  }

  static bool call_site_needs_cast_with_decl(const CExpr* e, const CType& declared) {
    return e && is_x0_castable_ret(e->type) && is_x0_castable_ret(declared) &&
           !same_decl_type(declared, e->type);
  }

  // A site whose X0 type differs from the shared `uint64_t` declaration is
  // converted where it is printed (exact, see is_x0_castable_ret).
  bool call_site_needs_cast(const CExpr* e) const {
    CType declared{};
    return declared_call_type(e, &declared) && call_site_needs_cast_with_decl(e, declared);
  }

  // The C type a direct call has where it is printed.
  bool printed_call_type(const CExpr* e, CType* out) const {
    CType declared{};
    if (!declared_call_type(e, &declared)) return false;
    *out = call_site_needs_cast_with_decl(e, declared) ? e->type : declared;
    return true;
  }

  static bool is_gp_int(const CType& t) { return is_gp_int_type(t); }
  static bool is_data_ptr(const CType& t) { return is_data_ptr_type(t); }

  // ISO C N1570 §6.3.2.3 ¶6: converting a pointer directly to a narrower
  // integer is implementation-defined/UB if the value cannot be represented;
  // route pointer <-> narrow integer through uintptr_t (or uint64_t if
  // <stdint.h> is not emitted).
  bool needs_uintptr_intermediate(const CType& dst, const CType& src, const CExpr* rhs) const {
    if (is_data_ptr(src) && is_gp_int(dst) && dst.width_bits < 64u) {
      return true;
    }
    if (is_data_ptr(dst) && is_gp_int(src) && src.width_bits < 64u &&
        (!rhs || rhs->kind != CEXPR_CONST_INT)) {
      return true;
    }
    return false;
  }

  void emit_uintptr_cast_prefix() {
    emit_c(opts_.emit_stdint_header ? "(uintptr_t)" : "(uint64_t)");
  }

  // The C type `e` has where it is printed. Parameter and local declarations
  // are authoritative; self-recursive calls take the function's return type.
  CType printed_type(const CExpr* e) const {
    if (!e) return CType::unknown();
    if (cur_func_ && e->kind == CEXPR_CALL && !e->lhs &&
        (e->text == cur_func_->name || e->text == resolve_emitted_func_name(*cur_func_))) {
      return cur_func_->ret_type;
    }
    CType printed{};
    if (printed_call_type(e, &printed)) return printed;
    if (e->kind != CEXPR_VAR || !cur_func_) return e->type;
    if (var_decl_index_ && var_decl_index_->ready) {
      CType decl{};
      if (var_decl_index_->find(e->text, &decl)) return decl;
      return e->type;
    }
    const CFuncAst& f = *cur_func_;
    for (uint32_t i = 0u; f.params && i < f.param_count; ++i) {
      if (f.params[i].name == e->text) return f.params[i].type;
    }
    for (uint32_t i = 0u; f.locals && i < f.local_count; ++i) {
      if (f.locals[i].name == e->text) return f.locals[i].type;
    }
    return e->type;
  }

  // Register copies between pointer-typed and integer-typed values. C
  // rejects the implicit conversion, but on LP64 the explicit one is the
  // machine's: a pointer is the 64-bit X value, an unsigned narrower value
  // zero-extends like a W write, and a narrower destination keeps the low
  // bits. A signed narrower source (including negative signed narrow
  // constants) is not converted: its extension is not known.
  static bool assignment_needs_x0_cast_with_src(const CType& dst, const CType& src, const CExpr* rhs) {
    if (!rhs || !dst.is_known() || !src.is_known()) return false;
    if (is_data_ptr(dst) && is_gp_int(src)) {
      if (rhs->kind == CEXPR_CONST_INT) {
        if (src.kind == CTYPE_INT && src.width_bits < 64u) {
          const bool neg_i64 = static_cast<int64_t>(rhs->int_val) < 0;
          const bool neg_narrow =
              (src.width_bits > 0u) && ((rhs->flags & kCExprFlagSigned) != 0u) &&
              (((rhs->int_val >> (src.width_bits - 1u)) & 1ULL) != 0ULL);
          if (neg_i64 || neg_narrow) return false;
        }
        return true;
      }
      return src.kind == CTYPE_UINT || src.kind == CTYPE_BOOL || src.width_bits == 64u;
    }
    return is_gp_int(dst) && is_data_ptr(src);
  }

  // A self-recursive call, cast/indirect function-pointer call, or prototyped
  // direct call is checked against its fixed parameter types.
  void emit_call_arg(const CExpr* call, uint32_t index, const CExpr* arg, uint32_t depth) {
    if (call->lhs) {
      const CExpr* callee = unwrap_cast(call->lhs, depth + 1u);
      const CType callee_ty = callee ? printed_type(callee) : CType::unknown();
      if (callee_ty.kind == CTYPE_FUNC_PTR && callee_ty.func_sig &&
          callee_ty.func_sig->param_types && index < callee_ty.func_sig->param_count) {
        emit_assigned_value(callee_ty.func_sig->param_types[index], arg, depth);
        return;
      }
    }
    if (cur_func_ && !call->lhs && index < cur_func_->param_count && cur_func_->params &&
        (call->text == cur_func_->name || call->text == resolve_emitted_func_name(*cur_func_))) {
      emit_assigned_value(cur_func_->params[index].type, arg, depth);
      return;
    }
    if (call_decls_ && !call->lhs && !call->text.empty()) {
      for (uint32_t i = 0u; i < call_decls_->count; ++i) {
        if (call_decls_->names[i] != call->text) continue;
        if (call_decls_->state[i] == CallExternState::DirectAgreed && call_decls_->sigs[i] &&
            call_decls_->sigs[i]->param_types && index < call_decls_->sigs[i]->param_count) {
          emit_assigned_value(call_decls_->sigs[i]->param_types[index], arg, depth);
          return;
        }
        break;
      }
    }
    emit_child_expr(arg, expr_precedence(arg) < 2u, depth);
  }

  void emit_assigned_value(const CType& dst, const CExpr* rhs, uint32_t depth) {
    // A conditional selecting literal 0/1 is nonnegative regardless of its
    // inferred register type. The printer spells both arms as integer
    // tokens, even if stale AST metadata describes a pointer. On LP64 the
    // extension of 0/1 is uniquely determined. Do not apply this rule to
    // arbitrary signed narrow expressions, pointer-valued arms, or casts
    // that may change their values.
    if (is_data_ptr(dst) && rhs && rhs->kind == CEXPR_TERNARY) {
      const CExpr* t = unwrap_cast(rhs->rhs, depth + 1u);
      const CExpr* f = unwrap_cast(rhs->third, depth + 1u);
      const auto is_literal_bit = [](const CExpr* e) {
        return e && e->kind == CEXPR_CONST_INT && e->int_val <= 1ULL;
      };
      if (is_literal_bit(t) && is_literal_bit(f)) {
        emit_ch('(');
        emit_type(dst);
        emit_ch(')');
        emit_uintptr_cast_prefix();
        emit_child_expr(rhs, true, depth);
        return;
      }
    }
    const CType src = printed_type(rhs);
    if (assignment_needs_x0_cast_with_src(dst, src, rhs)) {
      // Avoid redundant double casts such as `(uint64_t)((uint32_t*)sub_A())`,
      // but never drop narrowing or bool-normalizing site casts (e.g.
      // `((uint32_t)sub_A())` or `((bool)sub_A())` assigned to `void*`).
      CType declared{};
      if (declared_call_type(rhs, &declared) && call_site_needs_cast_with_decl(rhs, declared) &&
          is_x0_castable_ret(declared)) {
        const bool rhs_is_full64 =
            is_data_ptr(rhs->type) ||
            (is_gp_int(rhs->type) && rhs->type.kind != CTYPE_BOOL && rhs->type.width_bits == 64u);
        const bool dst_narrower_non_bool =
            is_gp_int(dst) && dst.kind != CTYPE_BOOL &&
            is_gp_int(rhs->type) && rhs->type.kind != CTYPE_BOOL &&
            rhs->type.width_bits > 0u && dst.width_bits > 0u &&
            dst.width_bits <= rhs->type.width_bits;
        if (rhs_is_full64 || dst_narrower_non_bool) {
          const CExpr* prev_suppress = suppress_call_site_cast_expr_;
          suppress_call_site_cast_expr_ = rhs;
          if (same_decl_type(dst, declared)) {
            emit_child_expr(rhs, expr_precedence(rhs) < 2u, depth);
          } else {
            emit_ch('(');
            emit_type(dst);
            emit_ch(')');
            if (needs_uintptr_intermediate(dst, declared, nullptr)) {
              emit_uintptr_cast_prefix();
            }
            emit_child_expr(rhs, expr_precedence(rhs) < 14u, depth);
          }
          suppress_call_site_cast_expr_ = prev_suppress;
          return;
        }
      }
      emit_ch('(');
      emit_type(dst);
      emit_ch(')');
      if (needs_uintptr_intermediate(dst, src, rhs)) {
        emit_uintptr_cast_prefix();
      }
      emit_child_expr(rhs, expr_precedence(rhs) < 14u, depth);
      return;
    }
    if (opts_.strict_int_to_ptr && rhs && dst.is_known() && src.is_known() &&
        is_data_ptr(dst) && is_gp_int(src)) {
      // Unproven signed narrow integer -> pointer conversion (e.g. signed
      // narrow variable or negative signed narrow constant): fail closed
      // instead of emitting invalid uncast C that fails -Werror=int-conversion.
      declaration_conflict_ = true;
      return;
    }
    emit_child_expr(rhs, expr_precedence(rhs) < 2u, depth);
  }

  // #10016 / 4924831868, test_display_local_hfa_candidates. A leaf
  // writing D0,D1 could return an unchanged D2 or D3 as well. Keep
  // the whole suffix live across the private C body. Its extra D8..D15
  // inputs must come from the actual registers, never from this suffix.
  void emit_hfa_entry(const CFuncAst& func, hex::StringView name) {
    const uint32_t prefix = func.arm64_hfa_prefix;
    const uint32_t saved = func.arm64_hfa_saved_fp;
    const uint32_t extra = __builtin_popcount(saved);
    if (prefix < 2u || prefix > 4u || extra > func.param_count ||
        (func.param_count && !func.params)) {
      declaration_conflict_ = true;
      return;
    }
    uint32_t gp = 0u, fp = 0u;
    for (uint32_t i = 0u; i < func.param_count; ++i) {
      const auto& t = func.params[i].type;
      const bool scalar = !t.ptr_depth && t.kind == CTYPE_FLOAT &&
                          (t.width_bits == 32u || t.width_bits == 64u);
      // #10016 / 4933634791, test_display_local_hfa_candidates.
      // STR Q0,[X0] before an HFA return consumes one SIMD argument.
      // Only the vector typedef emitted by this backend has that ABI.
      const bool vector = func.arm64_vec128_typedef && !t.ptr_depth &&
                          t.kind == CTYPE_CUSTOM && t.width_bits == 128u &&
                          t.custom_name == hex::StringView("hex_vec128_t", 12u);
      if (i >= func.param_count - extra) {
        if (!scalar || t.width_bits != 64u) { declaration_conflict_ = true; return; }
      } else if (scalar || vector) ++fp;
      else if (is_data_ptr(t) || (is_gp_int(t) && t.width_bits <= 64u)) ++gp;
      else { declaration_conflict_ = true; return; }
    }
    if (fp + extra > 8u || gp > 8u) { declaration_conflict_ = true; return; }
    emit_c("#ifndef HEX_A64_SYMBOL\n#ifdef __APPLE__\n#define HEX_A64_SYMBOL(x) \"_\" #x\n"
           "#else\n#define HEX_A64_SYMBOL(x) #x\n#endif\n#endif\n");
    emit_c("__asm__(\".text\\n.p2align 2\\n.globl \" HEX_A64_SYMBOL(");
    emit_sv(name);
    emit_c(") \"\\n\"\n        HEX_A64_SYMBOL(");
    emit_sv(name);
    emit_c(R"hfa() ":\n.cfi_startproc\n"
        "stp x29, x30, [sp, #-48]!\n.cfi_def_cfa_offset 48\n"
        ".cfi_offset x29, -48\n.cfi_offset x30, -40\nmov x29, sp\n"
)hfa");
    if (prefix == 2u) emit_c("        \"str q2, [sp, #16]\\n\"\n");
    if (prefix < 4u) emit_c("        \"str q3, [sp, #32]\\n\"\n");
    for (uint32_t r = 0u; r < 8u; ++r) {
      if (!(saved & (1u << r))) continue;
      emit_c("        \"fmov d");
      emit_u64_dec(fp++);
      emit_c(", d");
      emit_u64_dec(r + 8u);
      emit_c("\\n\"\n");
    }
    emit_c("        \"bl \" HEX_A64_SYMBOL(");
    emit_sv(body_name_);
    emit_c(") \"\\n\"\n");
    if (prefix == 2u) emit_c("        \"ldr q2, [sp, #16]\\n\"\n");
    if (prefix < 4u) emit_c("        \"ldr q3, [sp, #32]\\n\"\n");
    emit_c(R"hfa(        "ldp x29, x30, [sp], #48\n.cfi_def_cfa_offset 0\n.cfi_restore x29\n.cfi_restore x30\n"
        "ret\n.cfi_endproc\n");
)hfa");
  }

  // #10016 / 4929567996, 4929568008, test_stack_entry_context.
  // An ordinary C prologue can overwrite X8 and X20. Capture them
  // before any compiler-generated code, without changing the public
  // prototype or attributing noalias/sret semantics to an opaque X8.
  // Eight GP arguments and two four-vector HVAs exhaust both register
  // banks. Any captured spill inputs follow the private X8/X20 pair.
  void emit_saved_inputs(const CFuncAst& func) {
    const uint32_t saved = func.arm64_stack_saved_gp;
    const uint32_t saved_fp = func.arm64_stack_saved_fp;
    // The private GP slots can include the original frame pointer
    // and link register. Save both before changing X29 or using BL.
    uint32_t off = 16u;
    for (uint32_t reg = 19u; reg <= 30u; ++reg) {
      if (!(saved & (1u << reg))) continue;
      emit_c("        \"str x");
      emit_u64_dec(reg);
      emit_c(", [sp, #");
      emit_u64_dec(off);
      emit_c("]\\n\"\n");
      off += 8u;
    }
    // #10016 / 4937295478, test_x8_memory_address. ST1 {V8.D}[0]
    // needs the caller's low 64 bits. The two HVA groups have
    // exhausted V0..V7, so the private doubles follow the GP saves.
    for (uint32_t reg = 8u; reg <= 15u; ++reg) {
      if (!(saved_fp & (1u << (reg - 8u)))) continue;
      emit_c("        \"str d");
      emit_u64_dec(reg);
      emit_c(", [sp, #");
      emit_u64_dec(off);
      emit_c("]\\n\"\n");
      off += 8u;
    }
  }

  // #10016 / 4938781425, 4938781432, 4938781440, test_frame_gp_alias_execution.
  // X0=SP+8 can observe [X0,-8], [X0,24] and X0+24==incoming X2.
  // Reserve the actual frame before calling C. The private argument slots
  // and register record are below it and dead by the time BLR runs.
  void emit_terminal_frame(const CFuncAst& func, uint32_t count) {
    const auto bytes = func.arm64_frame_bytes;
    const auto reload = func.arm64_frame_reload;
    if (bytes < 32u || bytes > 4096u || bytes % 16u ||
        (reload != UINT32_MAX && (reload % 8u || reload > bytes - 24u))) {
      declaration_conflict_ = true;
      return;
    }
    const uint32_t args = (32u + 8u * count + 15u) & ~15u;
    const uint32_t scratch = args + 208u;  // target + X8, X0..X7, Q0..Q7.
    emit_c(R"entry() ":\n.cfi_startproc\n"
        "stp x29, x30, [sp, #-16]!\n.cfi_def_cfa_offset 16\n.cfi_offset x29, -16\n.cfi_offset x30, -8\n"
        "sub sp, sp, #)entry");
    emit_u64_dec(bytes - 16u);
    emit_c("\\n.cfi_def_cfa_offset ");
    emit_u64_dec(bytes);
    emit_c("\\n\"\n        \"mov x9, sp\\nsub sp, sp, #");
    emit_u64_dec(scratch);
    emit_c("\\n.cfi_def_cfa_offset ");
    emit_u64_dec(bytes + scratch);
    emit_c("\\n\"\n        \"stp x8, x20, [sp]\\n\"\n");
    emit_saved_inputs(func);
    emit_c("        \"add x10, sp, #");
    emit_u64_dec(args);
    emit_c("\\nstp x9, x10, [sp, #");
    emit_u64_dec(16u + count * 8u);
    emit_c("]\\nadd x29, x9, #");
    emit_u64_dec(bytes - 16u);
    emit_c("\\n.cfi_def_cfa x29, 16\\n\"\n        \"bl \" HEX_A64_SYMBOL(");
    emit_sv(body_name_);
    emit_c(") \"\\n\"\n        \"add x9, sp, #");
    emit_u64_dec(args);
    emit_c(R"entry(\n"
        "ldp x16, x8, [x9]\n"
        "ldp x0, x1, [x9, #16]\nldp x2, x3, [x9, #32]\n"
        "ldp x4, x5, [x9, #48]\nldp x6, x7, [x9, #64]\n"
        "ldp q0, q1, [x9, #80]\nldp q2, q3, [x9, #112]\n"
        "ldp q4, q5, [x9, #144]\nldp q6, q7, [x9, #176]\n"
        "add sp, sp, #)entry");
    emit_u64_dec(scratch);
    emit_c("\\nblr x16\\n\"\n");
    if (reload != UINT32_MAX) {
      emit_c("        \"ldr x0, [sp, #");
      emit_u64_dec(reload);
      emit_c("]\\n\"\n");
    }
    emit_c(R"entry(        "mov sp, x29\n.cfi_def_cfa_register sp\n"
        "ldp x29, x30, [sp], #16\n.cfi_def_cfa_offset 0\n.cfi_restore x29\n.cfi_restore x30\n"
)entry");
    // #10016, test_frame_tail_transfer. B preserves the restored LR
    // and forwards all GP and SIMD lanes produced by the previous BL.
    if (!func.arm64_frame_tail.empty()) {
      emit_c("        \"b \" HEX_A64_SYMBOL(");
      emit_sv(func.arm64_frame_tail);
      emit_c(") \"\\n.cfi_endproc\\n\");\n");
    } else emit_c("        \"ret\\n.cfi_endproc\\n\");\n");
  }

  void emit_stack_entry(const CFuncAst& func, hex::StringView name) {
    const uint32_t saved = func.arm64_stack_saved_gp;
    const uint32_t saved_fp = func.arm64_stack_saved_fp;
    const uint32_t gp_count = __builtin_popcount(saved);
    const uint32_t count = gp_count + __builtin_popcount(saved_fp);
    bool layout = func.params && func.param_count == 10u + count;
    for (uint32_t i = 10u; layout && i < func.param_count; ++i) {
      const auto& t = func.params[i].type;
      layout = i < 10u + gp_count ? is_data_ptr(t) || (is_gp_int(t) && t.width_bits == 64u)
                                  : !t.ptr_depth && t.kind == CTYPE_FLOAT && t.width_bits == 64u;
    }
    for (uint32_t i = 0u; layout && i < 10u; ++i) {
      const CType& t = func.params[i].type;
      layout = i < 8u ? is_data_ptr(t) || (is_gp_int(t) && t.width_bits <= 64u)
                      : !t.ptr_depth && t.custom_name == hex::StringView("hex_ret_v128x4_t", 16u);
    }
    if (!layout) {
      declaration_conflict_ = true;
      return;
    }
    if (!call_decls_->stack_bridges)
      emit_c("#ifndef HEX_A64_SYMBOL\n#ifdef __APPLE__\n#define HEX_A64_SYMBOL(x) \"_\" #x\n"
           "#else\n#define HEX_A64_SYMBOL(x) #x\n#endif\n#endif\n");
    emit_c("__asm__(\".text\\n.p2align 2\\n.globl \" HEX_A64_SYMBOL(");
    emit_sv(name);
    emit_c(") \"\\n\"\n        HEX_A64_SYMBOL(");
    emit_sv(name);
    if (func.arm64_frame_bytes) {
      emit_terminal_frame(func, count);
      return;
    }
    // #10016 / 4939459880, test_guard_before_frame_escape. If X0
    // equals entry SP, X1=SP+8 in a 64-byte frame must satisfy X1+56==X0
    // at the later BL. Keep private arguments and unwind slots below it.
    const uint32_t frame = func.arm64_guard_frame_bytes;
    if (frame && (frame < 64u || frame > 4096u || frame % 16u)) {
      declaration_conflict_ = true;
      return;
    }
    const uint32_t bytes = (32u + 8u * count + (frame ? 8u : 0u) + 15u) & ~15u;
    emit_c(R"entry() ":\n.cfi_startproc\n"
)entry");
    if (frame) {
      emit_c("        \"sub sp, sp, #");
      emit_u64_dec(frame);
      emit_c("\\n.cfi_def_cfa_offset ");
      emit_u64_dec(frame);
      emit_c("\\nmov x9, sp\\n\"\n");
    }
    emit_c("        \"stp x8, x20, [sp, #-");
    emit_u64_dec(bytes);
    emit_c("]!\\n.cfi_def_cfa_offset ");
    emit_u64_dec(bytes + frame);
    emit_c("\\n\"\n        \"stp x29, x30, [sp, #");
    emit_u64_dec(bytes - 16u);
    emit_c("]\\n.cfi_offset x29, -");
    emit_u64_dec(frame + 16u);
    emit_c("\\n.cfi_offset x30, -");
    emit_u64_dec(frame + 8u);
    emit_c("\\n\"\n");
    emit_saved_inputs(func);
    if (frame) {
      emit_c("        \"str x9, [sp, #");
      emit_u64_dec(16u + count * 8u);
      emit_c("]\\n\"\n");
    }
    emit_c("        \"add x29, sp, #");
    emit_u64_dec(bytes - 16u);
    emit_c("\\n\"\n");
    emit_c("        \"bl \" HEX_A64_SYMBOL(");
    emit_sv(body_name_);
    emit_c(") \"\\n\"\n        \"ldp x29, x30, [sp, #");
    emit_u64_dec(bytes - 16u);
    emit_c("]\\n\"\n        \"add sp, sp, #");
    emit_u64_dec(bytes);
    if (frame) {
      emit_c("\\n.cfi_def_cfa_offset ");
      emit_u64_dec(frame);
      emit_c("\\n.cfi_restore x29\\n.cfi_restore x30\\nadd sp, sp, #");
      emit_u64_dec(frame);
      emit_c("\\n.cfi_def_cfa_offset 0\\n\"\n");
    } else {
      emit_c("\\n.cfi_def_cfa_offset 0\\n.cfi_restore x29\\n.cfi_restore x30\\n\"\n");
    }
    emit_c(R"entry(        "ret\n.cfi_endproc\n");
)entry");
  }

  // #10016, test_x8_capture_join. A translation unit can contain
  // both eight-word and nine-word banks. Keep the extra store in a
  // distinct helper so inclusion order cannot change the layout.
  const char* vector_helper_name(bool stack) const {
    if (stack) return cur_func_ && cur_func_->arm64_capture_x8 ? "hex_capture_stack_gp" : "hex_call_stack_gp";
    return cur_func_ && cur_func_->arm64_capture_x8 ? "hex_capture_x8_gp" : "hex_call_x8_gp";
  }

  const char* bridge_context_name(bool stack) const {
    if (!stack) return "hex_vector_call";
    return cur_func_ && cur_func_->arm64_capture_x8 ? "hex_capture_stack_call" : "hex_stack_call";
  }

  // #10016 / 4924499392. Clang moves swift_indirect_result from X8
  // to X0 if the function also returns a vector. Keep the void ABI and
  // transfer X8 and Q0..Q7 through the X20 context. Passing X8 as
  // ordinary data also permits an alias with X0 without noalias sret.
  // Only LP64 AArch64 calls are eligible.
  void emit_x8_vector_bridge(const CFuncAst& func, uint32_t gp, bool stack = false) {
    auto name = [&]() {
      emit_c(vector_helper_name(stack));
      emit_u64_dec(gp);
    };
    if (stack && func.arm64_frame_bytes) {
      // #10016, test_frame_gp_alias. Save the arguments by value before
      // leaving C. The target must never see a pointer to this record.
      emit_c(R"frame(#ifndef HEX_A64_FRAME_CALL
#define HEX_A64_FRAME_CALL
#ifdef __APPLE__
#define HEX_A64_SYMBOL(x) "_" #x
#else
#define HEX_A64_SYMBOL(x) #x
#endif
typedef struct {
    void (*target)(void);
    void *result;
    uint64_t gp[8];
    hex_ret_v128x4_t lo, hi;
} hex_frame_call;
#endif
)frame");
      return;
    }
    // #10016, test_stack_x8_capture_join. An eight-word stack
    // helper must coexist with a nine-word helper in either order.
    // The final #endif after .cfi_endproc closes each stack helper.
    if (!stack) emit_c("#ifndef HEX_A64_VECTOR_CALL\n#define HEX_A64_VECTOR_CALL\n");
    else if (func.arm64_capture_x8)
      emit_c("#ifndef HEX_A64_CAPTURE_STACK_CALL\n#define HEX_A64_CAPTURE_STACK_CALL\n");
    else emit_c("#ifndef HEX_A64_STACK_CALL\n#define HEX_A64_STACK_CALL\n");
    emit_c("typedef struct { void (*target)(void); void *result; hex_ret_v128x4_t *lo, *hi; uint64_t *gp; ");
    if (stack) emit_c("unsigned char *area; uint64_t bytes, padding; ");
    emit_c("} ");
    emit_c(bridge_context_name(stack));
    emit_c(";\n");
    if (stack) {
      emit_c("#ifdef __APPLE__\n#define HEX_A64_SYMBOL(x) \"_\" #x\n#else\n#define HEX_A64_SYMBOL(x) #x\n#endif\n");
    } else {
      const char* guard = func.arm64_capture_x8 ? "HEX_A64_CAPTURE_X8_GP" : "HEX_A64_CALL_X8_GP";
      emit_c("#endif\n#ifndef ");
      emit_c(guard);
      emit_u64_dec(gp);
      emit_c("\n#define ");
      emit_c(guard);
      emit_u64_dec(gp);
      emit_ch('\n');
    }
    emit_c("extern __attribute__((swiftcall)) uint64_t ");
    name();
    emit_ch('(');
    for (uint32_t j = 0; j < gp; ++j) {
      emit_c("uint64_t x");
      emit_u64_dec(j);
      emit_c(", ");
    }
    // #10016: a naked BLR without unwind rows loses the caller's LR
    // on throw. Own the complete procedure so the CFA is defined even
    // when the enclosing C function has no compiler-generated CFI.
    emit_c(bridge_context_name(stack));
    emit_c(" *io __attribute__((swift_context))");
    if (stack) emit_c(", uint64_t self");
    emit_c(") __asm__(\"");
    name();
    emit_c("\");\n__asm__(\".text\\n.p2align 2\\n");
    name();
    emit_c(R"bridge(:\n.cfi_startproc\n"
            "stp x29, x30, [sp, #-32]!\n"
            ".cfi_def_cfa_offset 32\n.cfi_offset x29, -32\n.cfi_offset x30, -24\n"
            "mov x29, sp\n"
            "ldp x16, x8, [x20]\n"
            "ldp x9, x10, [x20, #16]\n"
)bridge");
    emit_c(stack ? "\"str x20, [sp, #16]\\n.cfi_offset x20, -16\\n\"\n" :
                   "\"stp x9, x10, [sp, #16]\\n\"\n");
    emit_c(R"bridge("ldp q0, q1, [x9]\n"
            "ldp q2, q3, [x9, #32]\n"
            "ldp q4, q5, [x10]\n"
            "ldp q6, q7, [x10, #32]\n"
)bridge");
    // #10016 / 4927999910: the explicit prefix starts at X0.
    // Restore only its suffix. The stack helper takes the original
    // X20 in its ninth GP slot and saves the descriptor across BLR.
    if (gp < 8u) {
      emit_c("\"ldr x11, [x20, #32]\\n\"\n");
      for (uint32_t r = gp; r < 8u; ++r) {
        emit_c("\"ldr x");
        emit_u64_dec(r);
        emit_c(", [x11, #");
        emit_u64_dec(8u * r);
        emit_c("]\\n\"\n");
      }
    }
    // PR #10016 / 4867976228, test_opaque_stack_window. Copy exactly
    // the caller's padded area in aligned chunks, from high to low.
    // The target may change any of these bytes. Anchor the CFA at
    // X29 across the dynamic allocation and restore SP on copy-back.
    // #10016, test_sparse_stack_window. A caller touching only SP+8
    // does not bound callee writes at SP+16. Reserve the untouched tail
    // first, probing in aligned chunks, then copy the observable prefix.
    if (stack) {
      emit_c(R"bridge(".cfi_def_cfa_register x29\n"
            "ldr x14, [x20, #56]\n"
)bridge");
      emit_c(R"bridge(            "cbz x14, 5f\n"
            "4: stp xzr, xzr, [sp, #-16]!\n"
            "subs x14, x14, #16\n"
            "b.ne 4b\n"
            "5:\n"
)bridge");
      emit_c(R"bridge(            "ldp x12, x13, [x20, #40]\n"
            "add x12, x12, x13\n"
            "2: ldr q16, [x12, #-16]!\n"
            "str q16, [sp, #-16]!\n"
            "subs x13, x13, #16\n"
            "b.ne 2b\n"
)bridge");
      emit_c(R"bridge(            "ldr x20, [x29, #32]\n"
)bridge");
    }
    emit_c("\"blr x16\\n\"\n");
    if (stack) {
      emit_c(R"bridge("ldr x20, [x29, #16]\n.cfi_restore x20\n"
            "ldp x12, x13, [x20, #40]\n"
            "3: ldr q16, [sp], #16\n"
            "str q16, [x12], #16\n"
            "subs x13, x13, #16\n"
            "b.ne 3b\n"
            "mov sp, x29\n"
            ".cfi_def_cfa sp, 32\n"
)bridge");
    }
    emit_c(R"bridge("ldr x11, [x20, #32]\n"
            "cbz x11, 1f\n"
            "stp x0, x1, [x11]\n"
            "stp x2, x3, [x11, #16]\n"
            "stp x4, x5, [x11, #32]\n"
            "stp x6, x7, [x11, #48]\n"
)bridge");
    if (func.arm64_capture_x8) emit_c("\"str x8, [x11, #64]\\n\"\n");
    emit_c(stack ? "\"1: ldp x9, x10, [x20, #16]\\n\"\n" :
                   "\"1: ldp x9, x10, [sp, #16]\\n\"\n");
    emit_c(R"bridge("stp q0, q1, [x9]\n"
            "stp q2, q3, [x9, #32]\n"
            "stp q4, q5, [x10]\n"
            "stp q6, q7, [x10, #32]\n"
            "ldp x29, x30, [sp], #32\n"
            ".cfi_def_cfa_offset 0\n.cfi_restore x29\n.cfi_restore x30\n"
            "ret\n.cfi_endproc\n");
#endif
)bridge");
  }

  void emit_entry_gp_assignment(uint32_t r) {
    if (!cur_func_ || !cur_func_->params || r >= cur_func_->param_count) {
      declaration_conflict_ = true;
      return;
    }
    const auto& p = cur_func_->params[r];
    if (!is_data_ptr(p.type) && (!is_gp_int(p.type) || p.type.width_bits != 64u)) {
      declaration_conflict_ = true;
      return;
    }
    emit_sv(cur_func_->arm64_x8_gp_name);
    emit_ch('[');
    emit_u64_dec(r);
    emit_c("] = (uint64_t)");
    emit_sv(p.name);
  }

  // #10016 / 4938781432, test_frame_gp_alias, corpus 495. A separate
  // inline definition hides the actual C body from single-function
  // consumers. Prepare this terminal BL directly in its private body.
  // Store each vector individually so -O0 needs no external memcpy.
  void emit_frame_arguments(const CExpr* e, uint32_t indent, uint32_t depth) {
    const uint32_t first = e->call_sig->indirect_result_x8 ? 1u : 0u;
    if (!e->args || e->arg_count != first + 10u || e->arg_count != e->call_sig->param_count ||
        e->outgoing_stack_bytes != cur_func_->arm64_frame_bytes || e->lhs || e->text.empty() ||
        e->rhs || (e->third && cur_func_->arm64_frame_tail.empty()) ||
        e->restore_entry_gp || e->call_sig->bridge_gp_results ||
        (e->flags & (kCExprFlagZeroQ0 | kCExprFlagCapturedX8)) || frame_out_.empty()) {
      declaration_conflict_ = true;
      return;
    }
    auto field = [&](const char* member) {
      emit_c(";\n");
      emit_indent(indent);
      emit_sv(frame_out_);
      emit_c("->");
      emit_c(member);
    };
    emit_sv(frame_out_);
    emit_c("->target = (void (*)(void))");
    emit_sv(e->text);
    field("result = ");
    if (first) emit_child_expr(e->args[0], expr_precedence(e->args[0]) < 2u, depth);
    else if (e->flags & kCExprFlagEntryX8) emit_sv(entry_x8_);
    else emit_ch('0');
    for (uint32_t j = 0u; j < 8u; ++j) {
      field("gp[");
      emit_u64_dec(j);
      emit_c("] = ");
      const auto* arg = e->args[first + j];
      const auto type = printed_type(arg);
      if (type.ptr_depth || type.kind == CTYPE_PTR) emit_c("(uint64_t)");
      emit_child_expr(arg, expr_precedence(arg) < 14u, depth);
    }
    for (uint32_t j = 0u; j < 8u; ++j) {
      const auto* group = e->args[first + 8u + j / 4u];
      if (!group || group->kind != CEXPR_VAR) { declaration_conflict_ = true; return; }
      field(j < 4u ? "lo.v" : "hi.v");
      emit_u64_dec(j % 4u);
      emit_c(" = ");
      if (!j && e->third) {
        emit_child_expr(e->third, expr_precedence(e->third) < 2u, depth);
      } else {
        emit_sv(group->text);
        emit_c(".v");
        emit_u64_dec(j % 4u);
      }
    }
  }

  void emit_x8_vector_call(const CExpr* e, uint32_t depth) {
    const uint32_t first = e->call_sig->indirect_result_x8 ? 1u : 0u;
    // #10016 / 4938269480, test_direct_call_extern_decls_and_x0_casts.
    // A standalone GP8 stack call has no function to select its frame
    // layout, even though it needs no additional GP arguments.
    if ((e->outgoing_stack_bytes && (!cur_func_ || cur_func_->arm64_frame_bytes)) ||
        !e->args || e->arg_count < first + 2u || e->arg_count > first + 10u ||
        (e->lhs && !e->outgoing_stack_bytes && !first) ||
        e->arg_count != e->call_sig->param_count) {
      declaration_conflict_ = true;
      return;
    }
    const uint32_t gp = e->arg_count - first - 2u;
    const uint32_t result_count = e->call_sig->bridge_gp_results;
    // #10016, test_register_gp_results. A direct GP1 bridge stores
    // X0..X7 before the tuple is read. Require that bank even for GP2.
    // #10016 / 4938051212, test_eight_gp_results. GP8 also saves
    // post-BL results, independently of the input restore loop.
    if (result_count && ((!e->outgoing_stack_bytes && e->lhs) ||
                         !call_decls_ || !call_decls_->needs_gp_bank() ||
                         result_count < 2u || result_count > 4u ||
                         e->type.kind != CTYPE_CUSTOM || e->type.ptr_depth ||
                         e->type.width_bits != result_count * 64u)) {
      declaration_conflict_ = true;
      return;
    }
    if (result_count) emit_ch('(');
    const bool zero_q0 = e->flags & kCExprFlagZeroQ0;
    if (e->restore_entry_gp || zero_q0 || e->third) {
      // Sequence the restores with this call even inside a conditional.
      emit_ch('(');
      if (zero_q0 || e->third) {
        emit_child_expr(e->args[gp + first], false, depth);
        emit_c(".v0 = ");
        if (zero_q0) emit_c("(hex_vec128_t){0}");
        else emit_child_expr(e->third, expr_precedence(e->third) < 2u, depth);
        emit_c(", ");
      }
      for (uint32_t r = gp; r < 8u; ++r) {
        if (!(e->restore_entry_gp & (1u << r))) continue;
        emit_entry_gp_assignment(r);
        emit_c(", ");
      }
    }
    const bool stack = e->outgoing_stack_bytes != 0u;
    if (stack && (e->outgoing_stack_bytes % 16u ||
                  (gp < 8u && (!call_decls_ || !call_decls_->needs_gp_bank())))) {
      declaration_conflict_ = true;
      return;
    }
    emit_c(vector_helper_name(stack));
    emit_u64_dec(stack ? 8u : gp);
    emit_ch('(');
    for (uint32_t j = first; j < first + gp; ++j) {
      // #10016, test_x8_repeated_target_vectors. The wrapper takes
      // uint64_t regardless of the declaration selected for the target.
      // A sibling pointer argument must not cast this site's integer.
      const auto type = printed_type(e->args[j]);
      const bool pointer = type.ptr_depth || type.kind == CTYPE_PTR;
      if (pointer) emit_c("(uint64_t)(");
      emit_child_expr(e->args[j], expr_precedence(e->args[j]) < 2u, depth);
      if (pointer) emit_ch(')');
      emit_c(", ");
    }
    // PR #10016, test_opaque_stack_chain. The stack helper always
    // receives eight GP lanes. Feed its suffix from the preceding BL,
    // never from stale entry arguments.
    if (stack) {
      for (uint32_t r = gp; r < 8u; ++r) {
        emit_sv(cur_func_->arm64_x8_gp_name);
        emit_ch('[');
        // #10016, test_stack_gp_source_lanes. Read the selected
        // post-BL lane, even when two arguments use the same X2.
        const auto source = (e->stack_gp_sources >> (4u * r)) & 15u;
        if (source >= 8u) { declaration_conflict_ = true; return; }
        emit_u64_dec(source ? source : r);
        emit_c("], ");
      }
    }
    emit_c("&(");
    emit_c(bridge_context_name(stack));
    emit_c("){(void (*)(void))");
    if (e->lhs) emit_child_expr(e->lhs, expr_precedence(e->lhs) < 14u, depth);
    else emit_sv(e->text);
    emit_c(", ");
    if (first) emit_child_expr(e->args[0], expr_precedence(e->args[0]) < 2u, depth);
    else if (e->flags & kCExprFlagEntryX8) emit_sv(entry_x8_);
    else if ((e->flags & kCExprFlagCapturedX8) || (cur_func_ && cur_func_->arm64_capture_x8)) {
      // #10016 / 4937068357, test_direct_x8_chain. Only a proven
      // producer can supply lane 8. A missing edge must not turn
      // a saved register into a null pointer.
      if (!(e->flags & kCExprFlagCapturedX8) || e->captured_x8_lane > 8u ||
          !cur_func_ || !cur_func_->arm64_capture_x8 ||
          !call_decls_ || !call_decls_->needs_gp_bank()) {
        declaration_conflict_ = true;
        return;
      }
      emit_c("(void*)");
      emit_sv(cur_func_->arm64_x8_gp_name);
      emit_ch('[');
      emit_u64_dec(e->captured_x8_lane);
      emit_ch(']');
    } else emit_ch('0');
    for (uint32_t j = gp + first; j < e->arg_count; ++j) {
      emit_c(", &");
      emit_child_expr(e->args[j], expr_precedence(e->args[j]) < 15u, depth);
    }
    if (call_decls_ && call_decls_->needs_gp_bank()) {
      emit_c(", ");
      emit_sv(cur_func_->arm64_x8_gp_name);
    } else if (stack) {
      emit_c(", 0");
    }
    if (stack) {
      emit_c(", stack_frame, ");
      emit_u64_dec(e->outgoing_stack_bytes);
      if (cur_func_->arm64_stack_padding) {
        emit_c(", ");
        emit_u64_dec(cur_func_->arm64_stack_padding);
      }
    }
    if (stack && e->rhs) {
      // #10016, test_single_gp_window. Keep the saved value at SP+0
      // distinct from the loaded receiver in X20 at the call.
      emit_c("}, (uint64_t)(");
      emit_child_expr(e->rhs, false, depth);
      emit_c("))");
    } else if (stack) {
      emit_c("}, ");
      emit_sv(entry_x20_);
      emit_ch(')');
    } else emit_c("})");
    if (e->restore_entry_gp || zero_q0 || e->third) emit_ch(')');
    // The comma operator sequences the single call before reading
    // its saved outputs, even when the GP input bank was full.
    if (result_count) {
      emit_c(", (");
      emit_type(e->type);
      emit_c("){");
      for (uint32_t r = 0u; r < result_count; ++r) {
        if (r) emit_c(", ");
        emit_sv(cur_func_->arm64_x8_gp_name);
        emit_ch('[');
        emit_u64_dec(r);
        emit_ch(']');
      }
      emit_c("})");
    }
  }

  // `set` must outlive printing of the function body (see print_function).
  void emit_call_extern_decls(const CFuncAst& func, CallExternSet& set) {
    // Collect cast-call targets first so many distinct direct callees cannot
    // exhaust CallExternSet::kCap and drop a cast target's declaration.
    {
      // Only the worklist allocates here: declarations refer to the AST.
      // Release scratch space before allocating output text or line maps.
      hex::ArenaScope scratch(arena_);
      hex::Vec<const CExpr*> stack(&arena_);
      {
        ExprVisitGuard cast_guard;
        for (uint32_t i = 0u; opts_.emit_decls_at_top && func.locals && i < func.local_count; ++i) {
          collect_call_extern_expr(set, cast_guard, stack, func, func.locals[i].init, 0u, true);
        }
        for_each_printed_body_stmt(func.body, [&](const CStmt* stmt, bool) {
          collect_call_extern_stmt(set, cast_guard, stack, func, stmt, 0u, true);
          return !set.incomplete && !set.worklist_oom;
        });
      }
      {
        ExprVisitGuard direct_guard;
        for (uint32_t i = 0u; opts_.emit_decls_at_top && func.locals && i < func.local_count; ++i) {
          collect_call_extern_expr(set, direct_guard, stack, func, func.locals[i].init, 0u, false);
        }
        for_each_printed_body_stmt(func.body, [&](const CStmt* stmt, bool) {
          collect_call_extern_stmt(set, direct_guard, stack, func, stmt, 0u, false);
          return !set.incomplete && !set.worklist_oom;
        });
      }
    }
    if (set.worklist_oom) { oom_ = true; return; }
    if (set.incomplete) { declaration_conflict_ = true; return; }
    if (func.arm64_capture_x8) {
      if (!set.x8_bridges && !set.stack_bridges) { declaration_conflict_ = true; return; }
      set.reads_gp_results = true;
    }
    call_decls_ = &set;
    for (uint32_t i = 0u; i < set.count; ++i) {
      if (set.state[i] == CallExternState::Conflict) {
        declaration_conflict_ = true;
        return;
      }
      const MathExtGuard guard = func.arm64_math_header ? math_ext_guard(set.names[i]) : MathExtGuard::None;
      switch (guard) {
        case MathExtGuard::None:
          break;
        case MathExtGuard::MiscOnly:
          emit_c("#if !(defined(__GLIBC__) && (defined(_GNU_SOURCE) || defined(_DEFAULT_SOURCE) || defined(_BSD_SOURCE) || defined(_SVID_SOURCE)))\n");
          break;
        case MathExtGuard::MiscOrXopen:
          emit_c("#if !(defined(__GLIBC__) && (defined(_GNU_SOURCE) || defined(_DEFAULT_SOURCE) || defined(_BSD_SOURCE) || defined(_SVID_SOURCE) || defined(_XOPEN_SOURCE)))\n");
          break;
        case MathExtGuard::MiscOrXopenPre2k:
          emit_c("#if !(defined(__GLIBC__) && (defined(_GNU_SOURCE) || defined(_DEFAULT_SOURCE) || defined(_BSD_SOURCE) || defined(_SVID_SOURCE) || (defined(_XOPEN_SOURCE) && (_XOPEN_SOURCE + 0) < 600)))\n");
          break;
        case MathExtGuard::MiscOrXopenExtPre2k8:
          emit_c("#if !(defined(__GLIBC__) && (defined(_GNU_SOURCE) || defined(_DEFAULT_SOURCE) || defined(_BSD_SOURCE) || defined(_SVID_SOURCE) || (defined(_XOPEN_SOURCE) && ((_XOPEN_SOURCE + 0) >= 500 || defined(_XOPEN_SOURCE_EXTENDED)) && (_XOPEN_SOURCE + 0) < 700)))\n");
          break;
        case MathExtGuard::GnuOnly:
          emit_c("#if !(defined(__GLIBC__) && defined(_GNU_SOURCE))\n");
          break;
        case MathExtGuard::GnuPre227:
          emit_c("#if !(defined(__GLIBC__) && defined(_GNU_SOURCE) && (__GLIBC__ < 2 || (__GLIBC__ == 2 && __GLIBC_MINOR__ < 27)))\n");
          break;
      }
      emit_c("extern ");
      if (set.sigs[i] && (set.state[i] == CallExternState::DirectAgreed ||
                          (!set.has_unproto_void[i] && set.sigs[i]->x8_vector_inout))) {
        const CFuncSig* sig = set.sigs[i];
        if (sig->indirect_result_x8) emit_c("__attribute__((swiftcall)) ");
        emit_type(sig->ret_type);
        emit_ch(' ');
        emit_sv(set.names[i]);
        emit_ch('(');
        if (sig->param_count == 0u || !sig->param_types) {
          if (!sig->is_variadic) emit_c("void");
        } else {
          for (uint32_t p = 0u; p < sig->param_count; ++p) {
            if (p > 0u) emit_c(", ");
            emit_type(sig->param_types[p]);
            if (!p && sig->indirect_result_x8) emit_c(" __attribute__((swift_indirect_result))");
          }
          if (sig->is_variadic) {
            emit_c(", ...");
          }
        }
        emit_c(");\n");
      } else {
        if (set.state[i] == CallExternState::Empty) {
          emit_c("void");
        } else if (set.state[i] == CallExternState::DirectAgreed && set.ret_types[i].is_known()) {
          emit_type(set.ret_types[i]);
        } else {
          emit_c("uint64_t");
        }
        emit_ch(' ');
        emit_sv(set.names[i]);
        emit_c("();\n");
      }
      if (guard != MathExtGuard::None) {
        emit_c("#endif\n");
      }
    }
    for (uint32_t gp = 0u; gp <= 8u; ++gp)
      if (set.x8_bridges & (1u << gp)) emit_x8_vector_bridge(func, gp);
    if (set.stack_bridges) emit_x8_vector_bridge(func, 8u, true);
  }

  bool ensure_capacity_for_text(size_t needed_text_len) {
    if (needed_text_len > max_text_bytes_) {
      oom_ = true;
      return false;
    }
    const size_t needed_total = needed_text_len + 1u;
    if (needed_total <= cap_) return true;
    const size_t max_total = max_text_bytes_ + 1u;
    size_t new_cap = (cap_ == 0u) ? 256u : cap_;
    if (new_cap > max_total) new_cap = max_total;
    while (new_cap < needed_total) {
      if (new_cap >= (max_total >> 1u)) {
        new_cap = max_total;
        break;
      }
      new_cap <<= 1u;
    }
    char* next = arena_.alloc<char>(new_cap);
    if (!next) {
      oom_ = true;
      return false;
    }
    if (len_ > 0u && buf_) {
      hex::mem_copy(next, buf_, len_);
    }
    buf_ = next;
    cap_ = new_cap;
    return true;
  }

  void emit_ch(char c) {
    if (oom_ || truncated_) return;
    if (len_ >= max_text_bytes_) {
      truncated_ = true;
      return;
    }
    if (len_ + 1u >= cap_ && !ensure_capacity_for_text(len_ + 1u)) {
      return;
    }
    buf_[len_++] = c;
    if (c == '\n') {
      ++current_line_;
    }
  }

  void emit_sv(hex::StringView sv) {
    for (size_t i = 0u; i < sv.size(); ++i) {
      emit_ch(sv[i]);
      if (oom_ || truncated_) return;
    }
  }

  void emit_c(const char* s) {
    if (!s) return;
    for (size_t i = 0u; s[i] != '\0'; ++i) {
      emit_ch(s[i]);
      if (oom_ || truncated_) return;
    }
  }

  void emit_indent(uint32_t level) {
    const uint32_t spaces = level * opts_.indent_spaces;
    for (uint32_t i = 0u; i < spaces; ++i) {
      emit_ch(' ');
      if (oom_ || truncated_) return;
    }
  }

  void record_line(uint64_t addr, uint32_t block_id) {
    if (oom_ || truncated_ || addr == 0ULL) return;
    if (linemap_.size() >= opts_.max_linemap_entries) return;
    if (!linemap_.empty()) {
      const HexLineMapEntry& prev = linemap_.back();
      if (prev.line_no == current_line_ && prev.addr == addr) return;
    }
    HexLineMapEntry entry{};
    entry.line_no = current_line_;
    entry.block_id = block_id;
    entry.addr = addr;
    if (!linemap_.push_back(entry)) {
      oom_ = true;
    }
  }

  void emit_u64_dec(uint64_t v) {
    char tmp[24];
    uint32_t n = 0u;
    if (v == 0ULL) {
      emit_ch('0');
      return;
    }
    while (v > 0ULL) {
      tmp[n++] = static_cast<char>('0' + (v % 10ULL));
      v /= 10ULL;
    }
    while (n > 0u) emit_ch(tmp[--n]);
  }

  void emit_i64_dec(int64_t v) {
    if (v == INT64_MIN) {
      emit_c("(-9223372036854775807LL-1)");
      return;
    }
    if (v < 0) {
      emit_ch('-');
      const uint64_t mag = static_cast<uint64_t>(-(v + 1)) + 1ULL;
      emit_u64_dec(mag);
    } else {
      emit_u64_dec(static_cast<uint64_t>(v));
    }
  }

  void emit_u64_hex(uint64_t v) {
    static constexpr char kHex[] = "0123456789ABCDEF";
    emit_c("0x");
    if (v == 0ULL) {
      emit_ch('0');
      return;
    }
    char tmp[16];
    uint32_t n = 0u;
    while (v > 0ULL) {
      tmp[n++] = kHex[v & 0xFu];
      v >>= 4u;
    }
    while (n > 0u) emit_ch(tmp[--n]);
  }

  // Pure freestanding IEEE-754 float/double formatter (zero libm, zero libc).
  void emit_float_bits(uint64_t bits, bool is_f32) {
    uint64_t sign = 0ULL;
    int32_t exp = 0;
    uint64_t mant = 0ULL;
    uint32_t mant_bits = 0u;
    uint32_t exp_mask = 0u;
    int32_t bias = 0;

    if (is_f32) {
      const uint32_t b32 = static_cast<uint32_t>(bits);
      sign = (b32 >> 31u) & 1u;
      exp_mask = 0xFFu;
      bias = 127;
      mant_bits = 23u;
      exp = static_cast<int32_t>((b32 >> 23u) & exp_mask);
      mant = static_cast<uint64_t>(b32 & 0x7FFFFFu);
    } else {
      sign = (bits >> 63u) & 1ULL;
      exp_mask = 0x7FFu;
      bias = 1023;
      mant_bits = 52u;
      exp = static_cast<int32_t>((bits >> 52u) & exp_mask);
      mant = bits & 0x000FFFFFFFFFFFFFULL;
    }

    if (exp == static_cast<int32_t>(exp_mask) && mant != 0ULL) {
      // A NaN keeps its exact bits (sign, quiet bit, payload): no header
      // macro is needed and no payload is lost.
      emit_c(is_f32 ? "((union { uint32_t u; float f; }){ .u = " : "((union { uint64_t u; double f; }){ .u = ");
      emit_u64_hex(is_f32 ? (bits & 0xFFFFFFFFULL) : bits);
      emit_c(is_f32 ? "u }).f" : "ULL }).f");
      return;
    }
    if (sign) emit_ch('-');
    if (exp == static_cast<int32_t>(exp_mask)) {
      emit_c(is_f32 ? "__builtin_inff()" : "__builtin_inf()");
      return;
    }
    if (exp == 0 && mant == 0ULL) {
      emit_c(is_f32 ? "0.0f" : "0.0");
      return;
    }

    const int32_t unbiased = exp - bias;
    // Exact decimal for moderate exponents [-10, 40] when the binary fraction
    // ends within 12 decimal digits (e.g. 0.5, 0.00390625). Every other value takes
    // the lossless hex-float form below: a rounded decimal would change the
    // constant (0.00390625 must not print as 0.003906).
    if (exp != 0 && unbiased >= -10 && unbiased <= 40) {
      const uint64_t sig = (1ULL << mant_bits) | mant;
      uint64_t int_part = 0ULL;
      uint64_t frac_bits = 0ULL;
      uint32_t frac_shift = 0u;

      if (unbiased >= static_cast<int32_t>(mant_bits)) {
        int_part = sig << (unbiased - static_cast<int32_t>(mant_bits));
      } else if (unbiased >= 0) {
        const uint32_t rshift = mant_bits - static_cast<uint32_t>(unbiased);
        int_part = sig >> rshift;
        frac_bits = sig & ((1ULL << rshift) - 1ULL);
        frac_shift = rshift;
      } else {
        int_part = 0ULL;
        frac_bits = sig;
        frac_shift = mant_bits + static_cast<uint32_t>(-unbiased);
      }

      char digs[16];
      uint32_t len = 0u;
      bool exact = true;
      if (frac_bits != 0ULL) {
        uint64_t rem = frac_bits;
        // rem * 10 must not overflow: drop only zero low bits, else give up.
        while (frac_shift > 56u && (rem & 1ULL) == 0ULL) {
          rem >>= 1u;
          --frac_shift;
        }
        if (frac_shift > 56u) {
          exact = false;
        } else {
          const uint64_t denom = 1ULL << frac_shift;
          for (uint32_t d = 0u; d < 12u && rem != 0ULL; ++d) {
            rem *= 10ULL;
            const uint64_t digit = rem / denom;
            rem %= denom;
            digs[len++] = static_cast<char>('0' + digit);
          }
          if (rem != 0ULL) exact = false;
        }
      }
      if (exact) {
        emit_u64_dec(int_part);
        emit_ch('.');
        if (len == 0u) {
          emit_ch('0');
        } else {
          while (len > 1u && digs[len - 1u] == '0') --len;
          for (uint32_t i = 0u; i < len; ++i) emit_ch(digs[i]);
        }
        if (is_f32) emit_ch('f');
        return;
      }
    }

    // Fallback: exact C99 hex-float literal 0x1.<hex>p<+/-exp> (lossless, zero libm).
    static constexpr char kHex[] = "0123456789abcdef";
    emit_c(exp == 0 ? "0x0." : "0x1.");
    const uint32_t hex_nibbles = is_f32 ? 6u : 13u;
    const uint64_t aligned_mant = is_f32 ? (mant << 1u) : mant;
    uint32_t last_nz = 0u;
    for (uint32_t i = 0u; i < hex_nibbles; ++i) {
      const uint32_t shift = (hex_nibbles - 1u - i) * 4u;
      if (((aligned_mant >> shift) & 0xFu) != 0u) last_nz = i;
    }
    for (uint32_t i = 0u; i <= last_nz; ++i) {
      const uint32_t shift = (hex_nibbles - 1u - i) * 4u;
      emit_ch(kHex[(aligned_mant >> shift) & 0xFu]);
    }
    emit_ch('p');
    const int32_t pexp = (exp == 0) ? (1 - bias) : unbiased;
    if (pexp >= 0) emit_ch('+');
    emit_i64_dec(pexp);
    if (is_f32) emit_ch('f');
  }

  void emit_type(const CType& t, uint32_t depth = 0u) {
    if (t.kind == CTYPE_FUNC_PTR) {
      if (t.func_sig && depth < kMaxPrintDepth) {
        emit_type(t.func_sig->ret_type, depth + 1u);
        emit_c(" (*");
        for (uint8_t i = 0u; i < t.ptr_depth; ++i) {
          emit_ch('*');
        }
        if (t.is_const) emit_c(" const");
        emit_c(")(");
        if (t.func_sig->param_count == 0u || !t.func_sig->param_types) {
          if (!t.func_sig->is_variadic) emit_c("void");
        } else {
          for (uint32_t i = 0u; i < t.func_sig->param_count; ++i) {
            if (i > 0u) emit_c(", ");
            emit_type(t.func_sig->param_types[i], depth + 1u);
          }
          if (t.func_sig->is_variadic) {
            emit_c(", ...");
          }
        }
        emit_ch(')');
      } else {
        emit_c("void (*)(void)");
      }
      return;
    }
    if (t.is_const) emit_c("const ");
    switch (t.kind) {
      case CTYPE_VOID:
        emit_c("void");
        break;
      case CTYPE_BOOL:
        emit_c("bool");
        break;
      case CTYPE_INT:
        switch (t.width_bits) {
          case 8u: emit_c("int8_t"); break;
          case 16u: emit_c("int16_t"); break;
          case 32u: emit_c("int32_t"); break;
          case 64u: emit_c("int64_t"); break;
          case 128u: emit_c("__int128"); break;
          default: emit_c("int"); break;
        }
        break;
      case CTYPE_UINT:
        switch (t.width_bits) {
          case 8u: emit_c("uint8_t"); break;
          case 16u: emit_c("uint16_t"); break;
          case 32u: emit_c("uint32_t"); break;
          case 64u: emit_c("uint64_t"); break;
          case 128u: emit_c("unsigned __int128"); break;
          default: emit_c("unsigned int"); break;
        }
        break;
      case CTYPE_FLOAT:
        if (t.width_bits == 32u) emit_c("float");
        else if (t.width_bits == 16u) emit_c("_Float16");
        else emit_c("double");
        break;
      case CTYPE_STRUCT:
        emit_c("struct ");
        emit_sv(t.custom_name.empty() ? hex::StringView("anon") : t.custom_name);
        break;
      case CTYPE_CUSTOM:
        emit_sv(t.custom_name.empty() ? hex::StringView("int64_t") : t.custom_name);
        break;
      case CTYPE_PTR:
        emit_c("void");
        if (t.ptr_depth == 0u) emit_ch('*');
        break;
      case CTYPE_ARRAY:
        if (!t.custom_name.empty()) {
          emit_sv(t.custom_name);
        } else {
          switch (t.width_bits) {
            case 8u: emit_c("uint8_t"); break;
            case 16u: emit_c("uint16_t"); break;
            case 32u: emit_c("uint32_t"); break;
            case 64u: emit_c("uint64_t"); break;
            default: emit_c("int64_t"); break;
          }
        }
        break;
      case CTYPE_UNKNOWN:
      default:
        emit_c("int64_t");
        break;
    }
    for (uint8_t i = 0u; i < t.ptr_depth; ++i) {
      emit_ch('*');
    }
  }

  void emit_decl(const CDecl& d, uint32_t indent) {
    record_line(d.source_addr, d.source_block);
    emit_indent(indent);
    emit_type(d.type);
    emit_ch(' ');
    emit_sv(d.name);
    if (d.type.kind == CTYPE_ARRAY && d.type.array_len > 0u) {
      emit_ch('[');
      emit_u64_dec(d.type.array_len);
      emit_ch(']');
    }
    if (d.init) {
      emit_c(" = ");
      const CExpr* init_e = unwrap_cast(d.init, 0u);
      emit_assigned_value(d.type, init_e, 0u);
    }
    emit_ch(';');
    if (!d.comment.empty()) {
      emit_c(" // ");
      emit_comment_inline(d.comment);
    }
    emit_ch('\n');
  }

  // True when an integer literal prints with the exact value produced by
  // casting it to `dst`, so eliding `(dst)` cannot drop truncation or sign
  // extension.
  static bool const_int_fits_gp_type(const CExpr* c, const CType& dst) {
    if (!c || c->kind != CEXPR_CONST_INT || !is_gp_int(dst)) return false;
    const bool printed_signed =
        (c->flags & kCExprFlagSigned) != 0u && (c->flags & kCExprFlagPreferHex) == 0u;
    if (dst.kind == CTYPE_BOOL) {
      if (printed_signed) {
        const int64_t sv = static_cast<int64_t>(c->int_val);
        return sv == 0 || sv == 1;
      }
      return c->int_val <= 1ULL;
    }
    const uint32_t bits = (dst.width_bits == 0u) ? 32u : dst.width_bits;
    if (dst.kind == CTYPE_UINT) {
      if (printed_signed && static_cast<int64_t>(c->int_val) < 0) return false;
      if (bits >= 64u) return true;
      return (c->int_val >> bits) == 0ULL;
    }
    if (dst.kind == CTYPE_INT) {
      if (bits >= 64u) {
        if (printed_signed) return true;
        return c->int_val <= static_cast<uint64_t>(INT64_MAX);
      }
      const uint64_t max_pos = (1ULL << (bits - 1u)) - 1ULL;
      if (printed_signed) {
        const int64_t sv = static_cast<int64_t>(c->int_val);
        const int64_t min_neg = -static_cast<int64_t>(1ULL << (bits - 1u));
        return sv >= min_neg && sv <= static_cast<int64_t>(max_pos);
      }
      return c->int_val <= max_pos;
    }
    return false;
  }

  // The C11 type of the literal token actually emitted for `c` (assuming
  // 32-bit int and 64-bit long long). Returns unknown when the emitted token
  // has no portable standard C11 type (e.g. unsuffixed decimal > INT64_MAX).
  static CType emitted_const_int_type(const CExpr* c) {
    if (!c || c->kind != CEXPR_CONST_INT) return CType::unknown();
    const bool prefer_hex = (c->flags & kCExprFlagPreferHex) != 0u;
    const bool is_signed = (c->flags & kCExprFlagSigned) != 0u;
    if (prefer_hex) {
      if (c->int_val <= static_cast<uint64_t>(INT32_MAX)) return CType::i(32u);
      if (c->int_val <= static_cast<uint64_t>(UINT32_MAX)) return CType::u(32u);
      if (c->int_val <= static_cast<uint64_t>(INT64_MAX)) return CType::i(64u);
      return CType::u(64u);
    }
    if (is_signed) {
      const int64_t sv = static_cast<int64_t>(c->int_val);
      if (sv == INT64_MIN) return CType::i(64u);
      const uint64_t mag =
          (sv < 0) ? (static_cast<uint64_t>(-(sv + 1)) + 1ULL) : static_cast<uint64_t>(sv);
      return (mag <= static_cast<uint64_t>(INT32_MAX)) ? CType::i(32u) : CType::i(64u);
    }
    if (c->int_val <= static_cast<uint64_t>(INT32_MAX)) return CType::i(32u);
    if (c->int_val <= static_cast<uint64_t>(INT64_MAX)) return CType::i(64u);
    return CType::unknown();
  }

  // The C integer-promoted type of a general-purpose integer type (32-bit int).
  static CType promoted_gp_int_type(const CType& t) {
    if (!is_gp_int(t)) return CType::unknown();
    if (t.kind == CTYPE_BOOL) return CType::i(32u);
    const uint32_t bits = (t.width_bits == 0u) ? 32u : t.width_bits;
    if (bits < 32u) return CType::i(32u);
    if (bits == 32u) return (t.kind == CTYPE_UINT) ? CType::u(32u) : CType::i(32u);
    if (bits == 64u) return (t.kind == CTYPE_UINT) ? CType::u(64u) : CType::i(64u);
    return CType::unknown();
  }

  // True when eliding `(dst)` around integer literal `c` preserves both the
  // value and the C promoted type of the emitted token.
  static bool const_int_matches_cast_type(const CExpr* c, const CType& dst) {
    if (!const_int_fits_gp_type(c, dst)) return false;
    const CType token_ty = emitted_const_int_type(c);
    const CType promoted_dst = promoted_gp_int_type(dst);
    return token_ty.is_known() && promoted_dst.is_known() && token_ty.equals(promoted_dst);
  }

  // Extract width and signedness for GP integer types (including uintptr_t/intptr_t
  // and 128-bit integers, excluding CTYPE_BOOL whose conversion normalizes nonzero->1).
  static bool gp_int_cast_info(const CType& t, uint16_t* out_bits, bool* out_signed) {
    if (t.ptr_depth != 0u) return false;
    if (t.kind == CTYPE_INT || t.kind == CTYPE_UINT) {
      const uint16_t bits = (t.width_bits == 0u) ? 32u : t.width_bits;
      if (bits == 8u || bits == 16u || bits == 32u || bits == 64u || bits == 128u) {
        if (out_bits) *out_bits = bits;
        if (out_signed) *out_signed = (t.kind == CTYPE_INT);
        return true;
      }
      return false;
    }
    if (t.kind == CTYPE_CUSTOM) {
      if (t.custom_name == hex::StringView("uintptr_t", 9u)) {
        if (out_bits) *out_bits = 64u;
        if (out_signed) *out_signed = false;
        return true;
      }
      if (t.custom_name == hex::StringView("intptr_t", 8u)) {
        if (out_bits) *out_bits = 64u;
        if (out_signed) *out_signed = true;
        return true;
      }
    }
    return false;
  }

  static bool is_gp_int64_or_intptr(const CType& t) {
    uint16_t bits = 0u;
    return gp_int_cast_info(t, &bits, nullptr) && bits == 64u;
  }

  static uint16_t bit_cast_scalar_width(const CType& t) {
    if (t.ptr_depth != 0u) return 0u;
    if (t.kind == CTYPE_FLOAT && (t.width_bits == 32u || t.width_bits == 64u)) return t.width_bits;
    uint16_t bits = 0u;
    if (gp_int_cast_info(t, &bits, nullptr) && (bits == 32u || bits == 64u || bits == 128u)) return bits;
    if (t.kind == CTYPE_CUSTOM) {
      if (t.custom_name == hex::StringView("hex_vec64_t", 11u)) return 64u;
      if (t.custom_name == hex::StringView("hex_vec128_t", 12u)) return 128u;
    }
    return 0u;
  }

  // Look up the authoritative declared type of a CEXPR_VAR in cur_func_ (params/locals only).
  // Strictly O(1) via per-function VarDeclIndex (PR #10060 HeyDeer review).
  bool declared_var_type(const CExpr* e, CType* out) const {
    if (!e || e->kind != CEXPR_VAR || !var_decl_index_) return false;
    return var_decl_index_->find(e->text, out);
  }

  // Exact C11 type of an emitted expression when provably identical to its AST type
  // (used to elide redundant kCExprFlagKeepCast wrappers without losing width/signedness).
  // Strictly O(1): bounded by a 16-node visit budget to avoid exponential re-walks on shared DAGs.
  CType exact_emitted_c_type_bounded(const CExpr* e, uint32_t depth, uint32_t& budget) const {
    if (!e || depth >= 8u || budget == 0u) return CType::unknown();
    --budget;
    switch (e->kind) {
      case CEXPR_CONST_INT:
        return emitted_const_int_type(e);
      case CEXPR_CONST_FLOAT:
        return CType::f((e->flags & kCExprFlagFloat32) != 0u ? 32u : 64u);
      case CEXPR_VAR: {
        CType decl{};
        if (declared_var_type(e, &decl)) return normalize_decl_type(decl);
        return CType::unknown();
      }
      case CEXPR_CAST:
        return normalize_decl_type(e->type);
      case CEXPR_BIT_CAST:
        return normalize_decl_type(e->type);
      case CEXPR_CALL: {
        if (cur_func_ && !e->lhs &&
            (e->text == cur_func_->name || e->text == resolve_emitted_func_name(*cur_func_))) {
          return normalize_decl_type(cur_func_->ret_type);
        }
        CType ct{};
        if (printed_call_type(e, &ct)) return normalize_decl_type(ct);
        return CType::unknown();
      }
      case CEXPR_DEREF:
      case CEXPR_INDEX: {
        // Derive the actual C11 result type from the emitted pointer operand rather
        // than trusting e->type, which may carry an unverified IR annotation.
        const CType pt = exact_emitted_c_type_bounded(e->lhs, depth + 1u, budget);
        if (pt.is_known() && pt.ptr_depth > 0u) {
          CType elem = pt;
          elem.ptr_depth = static_cast<uint8_t>(pt.ptr_depth - 1u);
          if (elem.ptr_depth == 0u && elem.kind == CTYPE_VOID) return CType::unknown();
          if (is_data_ptr(elem) || elem.kind == CTYPE_FLOAT) return elem;
          uint16_t bits = 0u;
          if (gp_int_cast_info(elem, &bits, nullptr) && bits >= 32u) return elem;
        }
        return CType::unknown();
      }
      case CEXPR_COMPARE:
        return CType::i(32u);
      case CEXPR_BINARY: {
        const CBinaryOp op = static_cast<CBinaryOp>(e->op);
        // C11 logical operators produce `int` (32-bit signed); only arithmetic/bitwise
        // ops follow usual arithmetic conversions (C11 §6.3.1.8).
        switch (op) {
          case CBIN_LOG_AND:
          case CBIN_LOG_OR:
            return CType::i(32u);
          case CBIN_ADD:
          case CBIN_SUB:
          case CBIN_MUL:
          case CBIN_DIV:
          case CBIN_MOD:
          case CBIN_BIT_AND:
          case CBIN_BIT_OR:
          case CBIN_BIT_XOR:
          case CBIN_SHL:
          case CBIN_SHR:
            break;
          default:
            return CType::unknown();
        }
        const CType lt = exact_emitted_c_type_bounded(e->lhs, depth + 1u, budget);
        if (op == CBIN_SHL || op == CBIN_SHR) {
          uint16_t lbits = 0u;
          if (gp_int_cast_info(lt, &lbits, nullptr) && lbits >= 32u) return lt;
          return CType::unknown();
        }
        const CType rt = exact_emitted_c_type_bounded(e->rhs, depth + 1u, budget);
        uint16_t lb = 0u, rb = 0u;
        bool ls = false, rs = false;
        if (!gp_int_cast_info(lt, &lb, &ls) || !gp_int_cast_info(rt, &rb, &rs)) {
          return CType::unknown();
        }
        if (lb == 128u || rb == 128u) {
          if (lb == 128u && rb == 128u && ls == rs) return lt;
          if ((lb == 128u && !ls && rb <= 128u) || (rb == 128u && !rs && lb <= 128u)) return CType::u(128u);
          return CType::unknown();
        }
        // C11 §6.3.1.8 usual arithmetic conversions on LP64 (int=32, long/long long=64).
        if (lb == 64u && !ls) return CType::u(64u);
        if (rb == 64u && !rs) return CType::u(64u);
        if (lb == 64u && ls) return CType::i(64u);
        if (rb == 64u && rs) return CType::i(64u);
        if (lb == 32u && !ls) return CType::u(32u);
        if (rb == 32u && !rs) return CType::u(32u);
        return CType::i(32u);
      }
      case CEXPR_UNARY: {
        const CUnaryOp op = static_cast<CUnaryOp>(e->op);
        if (op == CUN_NEG || op == CUN_BIT_NOT) {
          const CType lt = exact_emitted_c_type_bounded(e->lhs, depth + 1u, budget);
          uint16_t lb = 0u;
          if (gp_int_cast_info(lt, &lb, nullptr) && lb >= 32u) return lt;
        }
        return CType::unknown();
      }
      default:
        return CType::unknown();
    }
  }

  static constexpr uint32_t kCastSimplifyBudget = 64u;

  // Guard PR1-BITCAST-FROM-BITS (PR #10060 HeyDeer review):
  // Initializing union member `.from` of type `field_from` from an expression of
  // C11 emitted type `emitted_src` performs an implicit C conversion (e.g. int -> float)
  // unless the two types have identical bit representation.
  // Failing input: `v` declared uint32_t (= 1), AST node annotated float,
  // `((union { float from; uint32_t to; }){ .from = v }).to` -> expected 0x3f800000,
  // eliding the bitcast produced 1.
  // Regression: cpp/tests/test_c_printer_native.cpp (test_heydeer_bitcast_from_budget_and_var_index).
  static bool bitcast_from_preserves_bits(const CType& emitted_src, const CType& field_from) {
    if (!emitted_src.is_known() || !field_from.is_known()) return false;
    const CType norm_src = normalize_decl_type(emitted_src);
    const CType norm_from = normalize_decl_type(field_from);
    if (norm_src.equals(norm_from)) return true;
    uint16_t sb = 0u, fb = 0u;
    if (gp_int_cast_info(norm_src, &sb, nullptr) &&
        gp_int_cast_info(norm_from, &fb, nullptr) && sb == fb) {
      return true;
    }
    return false;
  }

  CType exact_emitted_c_type(const CExpr* e, uint32_t /*depth*/) const {
    uint32_t budget = 16u;
    return exact_emitted_c_type_bounded(e, 0u, budget);
  }

  // True when an intermediate cast `(mid_ty)` inside `(outer_ty)(mid_ty)src`
  // can be elided while preserving bit-exact C11 LP64 semantics and warning-free
  // Clang compilation (Z3-proved in tools/validation/cast-expr-simplify-proof.py).
  bool can_collapse_intermediate_cast_bounded(const CType& outer_ty,
                                              const CType& mid_ty,
                                              const CExpr* src,
                                              uint32_t depth,
                                              uint32_t& budget) const {
    if (!outer_ty.is_known() || !mid_ty.is_known() || !src || budget == 0u) return false;
    if (mid_ty.kind == CTYPE_VOID && mid_ty.ptr_depth == 0u) return false;
    if (mid_ty.kind == CTYPE_BOOL && mid_ty.ptr_depth == 0u) return false;

    const CType norm_out = normalize_decl_type(outer_ty);
    const CType norm_mid = normalize_decl_type(mid_ty);

    // 1. Identical cast: `(T)(T)x` == `(T)x`.
    if (norm_out.equals(norm_mid)) return true;

    // Guard PR1-EXACT-SRC-TYPE: use exact_emitted_c_type (declared var type / C11
    // literal/op type) rather than printed_type(src) so a stale AST type annotation
    // (e.g. CEXPR_VAR annotated uint32_t but declared int32_t) can never fool Rule 4b
    // into dropping `(uint32_t)` inside `(uint64_t)(uint32_t)v`.
    uint32_t type_budget = budget < 16u ? budget : 16u;
    const uint32_t before = type_budget;
    const CType src_ty = exact_emitted_c_type_bounded(src, 0u, type_budget);
    budget -= (before - type_budget);
    (void)depth;
    if (!src_ty.is_known()) return false;

    // 2. Data-pointer intermediate into data-pointer: `(T*)(U*)x` == `(T*)x`
    //    when `x` is already a data pointer, 64-bit integer, or null constant 0
    //    (preserves -Wint-to-pointer-cast cleanliness).
    if (is_data_ptr(norm_out) && is_data_ptr(norm_mid)) {
      if (is_data_ptr(src_ty) || is_gp_int64_or_intptr(src_ty)) return true;
      if (src->kind == CEXPR_CONST_INT && src->int_val == 0ULL) return true;
      return false;
    }

    // 3. Data-pointer intermediate into 64-bit integer: `(u64/i64)(U*)x` == `(u64/i64)x`
    //    when `x` is already a data pointer or 64-bit integer (LP64 64-bit identity).
    if (is_gp_int64_or_intptr(norm_out) && is_data_ptr(norm_mid)) {
      if (is_data_ptr(src_ty) || is_gp_int64_or_intptr(src_ty)) return true;
      return false;
    }

    // 4. GP integer -> GP integer -> GP integer (Z3-proved Rules 4a & 4b).
    //    Exclude pointers for `src` when narrowing so `(u32)(uintptr_t)ptr` stays
    //    compliant with -Werror=pointer-to-int-cast.
    uint16_t out_b = 0u, mid_b = 0u, src_b = 0u;
    bool out_s = false, mid_s = false, src_s = false;
    if (gp_int_cast_info(norm_out, &out_b, &out_s) &&
        gp_int_cast_info(norm_mid, &mid_b, &mid_s)) {
      if (gp_int_cast_info(src_ty, &src_b, &src_s)) {
        // Rule 4a (Z3-proved, 300 distinct configs): narrowing or equal outer width.
        if (out_b <= mid_b) return true;
        // Rule 4b (Z3-proved, 50 distinct configs): widening without sign/truncation change at mid.
        if (src_b <= mid_b && (src_s == mid_s || (!src_s && src_b < mid_b))) return true;
        // Constant literal fitting directly into mid_ty without truncation or sign flip.
        if (src->kind == CEXPR_CONST_INT && const_int_fits_gp_type(src, norm_mid)) {
          if (!src_s && !mid_s) return true;
          if (src_s && static_cast<int64_t>(src->int_val) >= 0) return true;
        }
      } else if (is_data_ptr(src_ty) && out_b == 64u && mid_b == 64u) {
        // `(int64_t)(uintptr_t)ptr` / `(uint64_t)(uintptr_t)ptr` on LP64: 64-bit ptr->int64
        // does not trigger -Werror=pointer-to-int-cast (only narrow < 64-bit ints do).
        return true;
      }
    }
    return false;
  }

  // Collapse redundant intermediate casts inside `(outer_ty)<raw_inner>`.
  const CExpr* collapse_cast_operand_bounded(const CType& outer_ty,
                                             const CExpr* raw_inner,
                                             uint32_t depth,
                                             uint32_t& budget) const {
    const CExpr* inner = unwrap_cast_bounded(raw_inner, depth, budget);
    if (!opts_.elide_redundant_casts || !inner) return inner;
    while (inner && inner->kind == CEXPR_CAST && inner->lhs && depth < kMaxPrintDepth && budget > 0u) {
      if (!can_collapse_intermediate_cast_bounded(outer_ty, inner->type, inner->lhs, depth, budget)) break;
      inner = unwrap_cast_bounded(inner->lhs, depth + 1u, budget);
      ++depth;
    }
    return inner;
  }

  const CExpr* collapse_cast_operand(const CType& outer_ty, const CExpr* raw_inner, uint32_t depth) const {
    uint32_t budget = kCastSimplifyBudget;
    return collapse_cast_operand_bounded(outer_ty, raw_inner, depth, budget);
  }

  // Unwrap redundant casts and identity/round-trip bitcasts when minimal cast elision is enabled.
  // Shares `budget` across the entire simplification call tree (PR #10060 HeyDeer review) so
  // nested non-elidable CEXPR_BIT_CAST chains cannot trigger exponential Fibonacci re-walks.
  const CExpr* unwrap_cast_bounded(const CExpr* e, uint32_t depth, uint32_t& budget) const {
    if (!opts_.elide_redundant_casts || !e) return e;
    while (e && depth < kMaxPrintDepth && budget > 0u) {
      --budget;
      if (e->kind == CEXPR_BIT_CAST && e->lhs) {
        const uint16_t out_w = bit_cast_scalar_width(e->type);
        const CExpr* inner = unwrap_cast_bounded(e->lhs, depth + 1u, budget);
        if (inner && out_w != 0u && budget > 0u) {
          uint32_t type_budget = budget < 16u ? budget : 16u;
          const uint32_t tb_before = type_budget;
          const CType inner_ct = (inner->kind == CEXPR_BIT_CAST)
                                     ? normalize_decl_type(inner->type)
                                     : exact_emitted_c_type_bounded(inner, 0u, type_budget);
          budget -= (tb_before - type_budget);
          if (inner_ct.is_known() &&
              bitcast_from_preserves_bits(inner_ct, e->lhs->type) &&
              same_decl_type(e->type, inner_ct)) {
            e = inner;
            ++depth;
            continue;
          }
          // Round-trip identity bitcast: bit_cast<T>(bit_cast<U>(x)) == x when T == typeof(x),
          // sizeof(T) == sizeof(U), and both union `.from` initializers preserve bits.
          if (inner->kind == CEXPR_BIT_CAST && inner->lhs && budget > 0u &&
              bit_cast_scalar_width(inner->type) == out_w &&
              bitcast_from_preserves_bits(inner->type, e->lhs->type)) {
            const CExpr* src = unwrap_cast_bounded(inner->lhs, depth + 2u, budget);
            if (src && budget > 0u) {
              uint32_t src_tb = budget < 16u ? budget : 16u;
              const uint32_t src_tb_before = src_tb;
              const CType src_ct = (src->kind == CEXPR_BIT_CAST)
                                       ? normalize_decl_type(src->type)
                                       : exact_emitted_c_type_bounded(src, 0u, src_tb);
              budget -= (src_tb_before - src_tb);
              if (src_ct.is_known() &&
                  bitcast_from_preserves_bits(src_ct, inner->lhs->type) &&
                  same_decl_type(e->type, src_ct)) {
                e = src;
                depth += 2u;
                continue;
              }
            }
          }
        }
        break;
      }
      if (e->kind != CEXPR_CAST || !e->lhs) break;
      if ((e->flags & kCExprFlagKeepCast) != 0u) {
        // Even for kCExprFlagKeepCast, elide when the collapsed inner expression
        // already has the exact same C11 printed type (e.g. `(void*)v` where v is `void*`,
        // or `(uint64_t)(void*)((uint64_t)p + 8)` -> `(uint64_t)p + 8`).
        const CExpr* collapsed = collapse_cast_operand_bounded(e->type, e->lhs, depth + 1u, budget);
        if (collapsed && collapsed != e && e->type.is_known() && budget > 0u) {
          if (collapsed->kind == CEXPR_CONST_INT) {
            if (const_int_matches_cast_type(collapsed, e->type)) {
              e = collapsed;
              ++depth;
              continue;
            }
          } else {
            uint32_t type_budget = budget < 16u ? budget : 16u;
            const uint32_t tb_before = type_budget;
            const CType exact_ct = exact_emitted_c_type_bounded(collapsed, 0u, type_budget);
            budget -= (tb_before - type_budget);
            if (exact_ct.is_known() && same_decl_type(e->type, exact_ct)) {
              uint16_t bits = 0u;
              const bool safe_kind =
                  is_data_ptr(exact_ct) || exact_ct.kind == CTYPE_FLOAT ||
                  (gp_int_cast_info(exact_ct, &bits, nullptr) && bits >= 32u);
              if (safe_kind) {
                e = collapsed;
                ++depth;
                continue;
              }
            }
          }
        }
        break;
      }
      if (e->lhs->kind == CEXPR_CAST && e->type.equals(e->lhs->type)) {
        e = e->lhs;
        ++depth;
        continue;
      }
      if (e->type.is_known() && e->lhs->type.is_known() && e->type.equals(e->lhs->type)) {
        if (e->lhs->kind == CEXPR_CONST_INT) {
          if (!const_int_matches_cast_type(e->lhs, e->type)) break;
        } else if (is_gp_int(e->type)) {
          const CType printed = printed_type(e->lhs);
          if (printed.is_known()) {
            if (is_gp_int(printed) && !e->type.equals(printed)) break;
            if (is_data_ptr(printed) &&
                (e->type.kind == CTYPE_BOOL || e->type.width_bits < 64u)) {
              break;
            }
          }
        }
        e = e->lhs;
        ++depth;
        continue;
      }
      // If collapsing intermediate casts exposes an inner expression whose exact
      // C type matches e->type, elide the now-redundant cast chain.
      if (e->lhs->kind == CEXPR_CAST && e->type.is_known() && budget > 0u) {
        const CExpr* collapsed = collapse_cast_operand_bounded(e->type, e->lhs, depth + 1u, budget);
        if (collapsed && collapsed != e->lhs && budget > 0u) {
          if (collapsed->kind == CEXPR_CONST_INT) {
            if (const_int_matches_cast_type(collapsed, e->type)) {
              e = collapsed;
              ++depth;
              continue;
            }
          } else {
            uint32_t type_budget = budget < 16u ? budget : 16u;
            const uint32_t tb_before = type_budget;
            const CType exact_ct = exact_emitted_c_type_bounded(collapsed, 0u, type_budget);
            budget -= (tb_before - type_budget);
            if (exact_ct.is_known() && same_decl_type(e->type, exact_ct)) {
              e = collapsed;
              ++depth;
              continue;
            }
          }
        }
      }
      break;
    }
    return e;
  }

  const CExpr* unwrap_cast(const CExpr* e, uint32_t depth) const {
    uint32_t budget = kCastSimplifyBudget;
    return unwrap_cast_bounded(e, depth, budget);
  }

  // Preserve explicit pointer casts on CEXPR_INDEX / CEXPR_FIELD bases unless
  // the inner expression already has a matching non-void pointer/array type.
  const CExpr* unwrap_base_cast(const CExpr* e, uint32_t depth) const {
    if (!opts_.elide_redundant_casts || !e) return e;
    while (e && e->kind == CEXPR_CAST && e->lhs && depth < kMaxPrintDepth) {
      if ((e->flags & kCExprFlagKeepCast) != 0u) break;
      const CType& outer = e->type;
      const CType& inner = e->lhs->type;
      const bool inner_is_nonvoid_ptr =
          inner.is_known() && (inner.ptr_depth > 0u || inner.kind == CTYPE_ARRAY) &&
          inner.kind != CTYPE_VOID;
      if (outer.is_known() && inner_is_nonvoid_ptr && outer.equals(inner)) {
        e = e->lhs;
        ++depth;
        continue;
      }
      if (e->lhs->kind == CEXPR_CAST && outer.equals(e->lhs->type)) {
        e = e->lhs;
        ++depth;
        continue;
      }
      break;
    }
    return e;
  }

  void emit_child_expr(const CExpr* child, bool need_parens, uint32_t depth) {
    if (!child) {
      emit_ch('0');
      return;
    }
    if (need_parens) emit_ch('(');
    emit_expr(child, depth + 1u);
    if (need_parens) emit_ch(')');
  }

  void emit_expr(const CExpr* raw_e, uint32_t depth) {
    if (truncated_) return;
    if (!raw_e) {
      emit_ch('0');
      return;
    }
    if (depth >= kMaxPrintDepth) {
      // #10014: 140 nested additions formerly
      // yielded success with a missing operand. Reject incomplete C.
      // See test_deep_call_free_and_deep_call_expr_chains.
      declaration_conflict_ = true;
      truncated_ = true;
      return;
    }

    const CExpr* e = unwrap_cast(raw_e, depth);
    if (!e) {
      emit_ch('0');
      return;
    }

    switch (e->kind) {
      case CEXPR_CONST_INT: {
        const bool is_signed = (e->flags & kCExprFlagSigned) != 0u;
        const bool prefer_hex = (e->flags & kCExprFlagPreferHex) != 0u;
        if (prefer_hex) {
          emit_u64_hex(e->int_val);
        } else if (is_signed) {
          emit_i64_dec(static_cast<int64_t>(e->int_val));
        } else {
          emit_u64_dec(e->int_val);
        }
        break;
      }

      case CEXPR_CONST_FLOAT:
        emit_float_bits(e->int_val, (e->flags & kCExprFlagFloat32) != 0u);
        break;

      case CEXPR_CONST_STR:
        emit_ch('"');
        for (size_t i = 0u; i < e->text.size(); ++i) {
          const char ch = e->text[i];
          const unsigned char uch = static_cast<unsigned char>(ch);
          if (ch == '"' || ch == '\\') {
            emit_ch('\\');
            emit_ch(ch);
          } else if (ch == '\n') {
            emit_c("\\n");
          } else if (ch == '\r') {
            emit_c("\\r");
          } else if (ch == '\t') {
            emit_c("\\t");
          } else if (uch < 0x20u || uch >= 0x7fu) {
            static constexpr char kHex[] = "0123456789abcdef";
            emit_c("\\x");
            emit_ch(kHex[(uch >> 4u) & 0xFu]);
            emit_ch(kHex[uch & 0xFu]);
            if (i + 1u < e->text.size()) {
              const char nxt = e->text[i + 1u];
              if ((nxt >= '0' && nxt <= '9') || (nxt >= 'a' && nxt <= 'f') ||
                  (nxt >= 'A' && nxt <= 'F')) {
                emit_c("\"\"");
              }
            }
          } else {
            emit_ch(ch);
          }
        }
        emit_ch('"');
        break;

      case CEXPR_VAR:
        if (e->flags & kCExprFlagEntryX8) {
          emit_sv(entry_x8_);
        } else if (!renamed_main_.empty() && e->text == hex::StringView("main", 4u)) {
          emit_sv(renamed_main_);
        } else {
          emit_sv(e->text);
        }
        break;

      case CEXPR_UNARY: {
        const CUnaryOp uop = static_cast<CUnaryOp>(e->op);
        const CExpr* inner = unwrap_cast(e->lhs, depth + 1u);
        const uint8_t iprec = expr_precedence(inner);
        const bool postfix = (uop == CUN_POST_INC || uop == CUN_POST_DEC);
        bool need_p = opts_.minimal_parens ? (iprec < (postfix ? 15u : 14u)) : (iprec < 15u);
        if (uop == CUN_NEG && inner) {
          if (inner->kind == CEXPR_UNARY &&
              (inner->op == CUN_NEG || inner->op == CUN_PRE_DEC)) {
            need_p = true;
          } else if (inner->kind == CEXPR_CONST_INT &&
                     (inner->flags & kCExprFlagSigned) != 0u &&
                     (inner->flags & kCExprFlagPreferHex) == 0u &&
                     static_cast<int64_t>(inner->int_val) < 0 &&
                     static_cast<int64_t>(inner->int_val) != INT64_MIN) {
            need_p = true;
          } else if (inner->kind == CEXPR_CONST_FLOAT) {
            const bool is_f32 = (inner->flags & kCExprFlagFloat32) != 0u;
            const bool neg_fp = is_f32 ? (((static_cast<uint32_t>(inner->int_val) >> 31u) & 1u) != 0u)
                                       : (((inner->int_val >> 63u) & 1ULL) != 0ULL);
            if (neg_fp) need_p = true;
          }
        }

        if (postfix) {
          emit_child_expr(inner, need_p, depth);
          emit_c(uop == CUN_POST_INC ? "++" : "--");
        } else {
          switch (uop) {
            case CUN_NEG: emit_ch('-'); break;
            case CUN_BIT_NOT: emit_ch('~'); break;
            case CUN_LOG_NOT: emit_ch('!'); break;
            case CUN_PRE_INC: emit_c("++"); break;
            case CUN_PRE_DEC: emit_c("--"); break;
            default: break;
          }
          emit_child_expr(inner, need_p, depth);
        }
        break;
      }

      case CEXPR_DEREF: {
        const CExpr* inner = unwrap_cast(e->lhs, depth + 1u);
        const uint8_t iprec = expr_precedence(inner);
        const bool need_p = opts_.minimal_parens ? (iprec < 14u) : (iprec < 15u);
        emit_ch('*');
        emit_child_expr(inner, need_p, depth);
        break;
      }

      case CEXPR_ADDR_OF: {
        const CExpr* inner = unwrap_cast(e->lhs, depth + 1u);
        const uint8_t iprec = expr_precedence(inner);
        const bool need_p = opts_.minimal_parens ? (iprec < 14u) : (iprec < 15u);
        emit_ch('&');
        emit_child_expr(inner, need_p, depth);
        break;
      }

      case CEXPR_BIT_CAST: {
        // C union representation conversion evaluates the source exactly once.
        uint32_t budget = kCastSimplifyBudget;
        const CExpr* src = unwrap_cast_bounded(e->lhs, depth + 1u, budget);
        CType from_ty = e->lhs->type;
        if (opts_.elide_redundant_casts && src && src->kind == CEXPR_BIT_CAST && src->lhs && budget > 0u) {
          const uint16_t out_w = bit_cast_scalar_width(e->type);
          if (out_w != 0u && bit_cast_scalar_width(src->type) == out_w &&
              bitcast_from_preserves_bits(src->type, e->lhs->type)) {
            const CExpr* inner = unwrap_cast_bounded(src->lhs, depth + 2u, budget);
            uint32_t type_budget = budget < 16u ? budget : 16u;
            const CType inner_ty =
                (inner && type_budget > 0u)
                    ? ((inner->kind == CEXPR_BIT_CAST)
                           ? normalize_decl_type(inner->type)
                           : exact_emitted_c_type_bounded(inner, 0u, type_budget))
                    : CType::unknown();
            if (inner && inner_ty.is_known() &&
                bit_cast_scalar_width(inner_ty) == out_w &&
                bitcast_from_preserves_bits(inner_ty, src->lhs->type)) {
              src = inner;
              from_ty = inner_ty;
            }
          }
        }
        emit_c("((union { ");
        emit_type(from_ty);
        emit_c(" from; ");
        emit_type(e->type);
        emit_c(" to; }){ .from = ");
        emit_expr(src ? src : e->lhs, depth + 1u);
        emit_c(" }).to");
        break;
      }

      case CEXPR_CAST: {
        const CExpr* inner = collapse_cast_operand(e->type, e->lhs, depth + 1u);
        const uint8_t iprec = expr_precedence(inner);
        const bool need_p = opts_.minimal_parens ? (iprec < 14u) : (iprec < 15u);
        emit_ch('(');
        emit_type(e->type);
        emit_ch(')');
        emit_child_expr(inner, need_p, depth);
        break;
      }

      case CEXPR_BINARY: {
        const uint8_t pprec = expr_precedence(e);
        // Keep a shift operand's cast only when it is not redundant: it fixes
        // the logical-shift width/signedness. An identity cast is elided.
        const bool keep_shr_cast =
            (static_cast<CBinaryOp>(e->op) == CBIN_SHR && e->lhs && e->lhs->kind == CEXPR_CAST &&
             unwrap_cast(e->lhs, depth + 1u) == e->lhs);
        const CExpr* l = keep_shr_cast ? e->lhs : unwrap_cast(e->lhs, depth + 1u);
        const CExpr* r = unwrap_cast(e->rhs, depth + 1u);
        const uint8_t lprec = expr_precedence(l);
        const uint8_t rprec = expr_precedence(r);

        bool lp = opts_.minimal_parens ? (lprec < pprec) : (lprec < 15u);
        bool rp = opts_.minimal_parens
                      ? (rprec < pprec || (rprec == pprec && !is_associative_same_binary_op(e, r)))
                      : (rprec < 15u);
        if (keep_shr_cast) {
          const CExpr* inner = collapse_cast_operand(l->type, l->lhs, depth + 2u);
          const uint8_t iprec = expr_precedence(inner);
          const bool need_p = opts_.minimal_parens ? (iprec < 14u) : (iprec < 15u);
          if (lp) emit_ch('(');
          emit_ch('(');
          emit_type(l->type);
          emit_ch(')');
          emit_child_expr(inner, need_p, depth + 1u);
          if (lp) emit_ch(')');
        } else {
          emit_child_expr(l, lp, depth);
        }
        emit_c(binary_op_str(static_cast<CBinaryOp>(e->op)));
        emit_child_expr(r, rp, depth);
        break;
      }

      case CEXPR_COMPARE: {
        const uint8_t pprec = expr_precedence(e);
        const CExpr* l = unwrap_cast(e->lhs, depth + 1u);
        const CExpr* r = unwrap_cast(e->rhs, depth + 1u);
        const uint8_t lprec = expr_precedence(l);
        const uint8_t rprec = expr_precedence(r);
        const bool lp = opts_.minimal_parens ? (lprec < pprec) : (lprec < 15u);
        const bool rp = opts_.minimal_parens ? (rprec <= pprec) : (rprec < 15u);
        emit_child_expr(l, lp, depth);
        emit_c(cmp_op_str(static_cast<CCmpOp>(e->op)));
        emit_child_expr(r, rp, depth);
        break;
      }

      case CEXPR_CALL: {
        if (e->call_sig && e->call_sig->x8_vector_inout) {
          emit_x8_vector_call(e, depth);
          break;
        }
        CType declared{};
        const bool has_decl = (e != suppress_call_site_cast_expr_) && declared_call_type(e, &declared);
        const bool site_cast = has_decl && call_site_needs_cast_with_decl(e, declared);
        if (site_cast) {
          emit_c("((");
          emit_type(e->type);
          emit_ch(')');
          if (needs_uintptr_intermediate(e->type, declared, nullptr)) {
            emit_uintptr_cast_prefix();
          }
        }
        if (e->lhs) {
          const CExpr* callee = unwrap_cast(e->lhs, depth + 1u);
          const bool need_p = expr_precedence(callee) < 15u;
          emit_child_expr(callee, need_p, depth);
        } else if (!renamed_main_.empty() && e->text == hex::StringView("main", 4u)) {
          emit_sv(renamed_main_);
        } else {
          emit_sv(e->text);
        }
        emit_ch('(');
        for (uint32_t i = 0u; i < e->arg_count; ++i) {
          if (i > 0u) emit_c(", ");
          const CExpr* arg = unwrap_cast(e->args[i], depth + 1u);
          emit_call_arg(e, i, arg, depth);
        }
        if (e->flags & kCExprFlagUnknownIndirectResult) emit_c(" /* unresolved X8 indirect result */");
        if (e->flags & kCExprFlagUnknownSimdArg) emit_c(" /* unresolved SIMD argument */");
        if (e->flags & kCExprFlagUnknownStackArgs) emit_c(" /* unresolved stack arguments */");
        emit_ch(')');
        if (site_cast) emit_ch(')');
        break;
      }

      case CEXPR_INDEX: {
        const CExpr* base = unwrap_base_cast(e->lhs, depth + 1u);
        const bool need_p = expr_precedence(base) < 15u;
        emit_child_expr(base, need_p, depth);
        emit_ch('[');
        emit_expr(e->rhs, depth + 1u);
        emit_ch(']');
        break;
      }

      case CEXPR_FIELD: {
        const CExpr* base = unwrap_base_cast(e->lhs, depth + 1u);
        const bool need_p = expr_precedence(base) < 15u;
        emit_child_expr(base, need_p, depth);
        emit_c((e->flags & kCExprFlagArrow) != 0u ? "->" : ".");
        emit_sv(e->text);
        break;
      }

      case CEXPR_TERNARY: {
        const CExpr* c = unwrap_cast(e->lhs, depth + 1u);
        const CExpr* t = unwrap_cast(e->rhs, depth + 1u);
        const CExpr* f = unwrap_cast(e->third, depth + 1u);
        const bool cp = opts_.minimal_parens ? (expr_precedence(c) <= 3u) : (expr_precedence(c) < 15u);
        const bool tp = opts_.minimal_parens ? (expr_precedence(t) < 2u) : (expr_precedence(t) < 15u);
        const bool fp = opts_.minimal_parens ? (expr_precedence(f) < 3u) : (expr_precedence(f) < 15u);
        emit_child_expr(c, cp, depth);
        emit_c(" ? ");
        emit_child_expr(t, tp, depth);
        emit_c(" : ");
        emit_child_expr(f, fp, depth);
        break;
      }

      case CEXPR_ASSIGN: {
        const CExpr* l = unwrap_cast(e->lhs, depth + 1u);
        const CExpr* r = unwrap_cast(e->rhs, depth + 1u);
        emit_child_expr(l, expr_precedence(l) < 14u, depth);
        emit_c(assign_op_str(static_cast<CAssignOp>(e->op)));
        if (l && e->op == CASSIGN_EQ) {
          emit_assigned_value(printed_type(l), r, depth);
        } else {
          emit_child_expr(r, expr_precedence(r) < 2u, depth);
        }
        break;
      }
    }
  }

  void emit_comment_inline(hex::StringView sv) {
    for (size_t i = 0u; i < sv.size(); ++i) {
      const char ch = sv[i];
      if (ch == '\n' || ch == '\r') emit_ch(' ');
      else emit_ch(ch);
      if (oom_ || truncated_) return;
    }
  }

  void emit_trailing_comment(const CStmt* s) {
    if (s && !s->comment.empty()) {
      emit_c(" // ");
      emit_comment_inline(s->comment);
    }
  }

  void emit_block_body(const CStmt* body, uint32_t indent, uint32_t depth) {
    for_each_printed_body_stmt(body, [&](const CStmt* stmt, bool last) {
      emit_stmt(stmt, indent, depth + 1u, last);
      return !oom_ && !truncated_;
    });
  }

  void emit_for_init(const CStmt* init, uint32_t depth) {
    if (!init) return;
    if (init->kind == CSTMT_ASSIGN) {
      const CExpr* l = unwrap_cast(init->expr, depth + 1u);
      const CExpr* r = unwrap_cast(init->rhs, depth + 1u);
      emit_child_expr(l, expr_precedence(l) < 14u, depth);
      emit_c(assign_op_str(static_cast<CAssignOp>(init->assign_op)));
      if (l && init->assign_op == CASSIGN_EQ) {
        emit_assigned_value(printed_type(l), r, depth);
      } else {
        emit_child_expr(r, expr_precedence(r) < 2u, depth);
      }
    } else if (init->kind == CSTMT_EXPR && init->expr) {
      emit_discarded_expr(init->expr, depth + 1u);
    }
  }

  // PR #10016, corpus 2422/2515, test_direct_call_extern_decls_and_x0_casts.
  // A discarded ((T*)callee(...)) triggers -Wunused-value. Suppress only
  // the root call's inferred X0 conversion. Its arguments still consume
  // their values, including any nested call-site conversions.
  void emit_discarded_expr(const CExpr* e, uint32_t depth) {
    const auto* saved = suppress_call_site_cast_expr_;
    suppress_call_site_cast_expr_ = e;
    emit_expr(e, depth);
    suppress_call_site_cast_expr_ = saved;
  }

  void emit_stmt(const CStmt* s, uint32_t indent, uint32_t depth, bool trailing_in_block = true) {
    if (!s || oom_ || truncated_) return;
    if (depth >= kMaxPrintDepth) {
      declaration_conflict_ = true;
      truncated_ = true;
      return;
    }

    switch (s->kind) {
      case CSTMT_BLOCK:
        emit_indent(indent);
        emit_c("{\n");
        for (uint32_t i = 0u; i < s->stmt_count; ++i) {
          emit_stmt(s->stmts[i], indent + 1u, depth + 1u, i + 1u == s->stmt_count);
        }
        emit_indent(indent);
        emit_c("}\n");
        break;

      case CSTMT_IF:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("if (");
        emit_expr(s->cond, depth + 1u);
        emit_c(") {\n");
        emit_block_body(s->body, indent + 1u, depth);
        if (s->else_body) {
          // Collapse `else { if (...) ... }` into `else if (...)` when else_body is a single CSTMT_IF.
          const CStmt* eb = s->else_body;
          if (eb->kind == CSTMT_BLOCK && eb->stmt_count == 1u && eb->stmts[0] && eb->stmts[0]->kind == CSTMT_IF) {
            eb = eb->stmts[0];
          }
          if (eb->kind == CSTMT_IF) {
            emit_indent(indent);
            emit_c("} else ");
            record_line(eb->source_addr, eb->source_block);
            emit_else_if_chain(eb, indent, depth + 1u);
            return;
          }
          emit_indent(indent);
          emit_c("} else {\n");
          emit_block_body(s->else_body, indent + 1u, depth);
        }
        emit_indent(indent);
        emit_c("}\n");
        break;

      case CSTMT_WHILE:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("while (");
        emit_expr(s->cond, depth + 1u);
        emit_c(") {\n");
        emit_block_body(s->body, indent + 1u, depth);
        emit_indent(indent);
        emit_c("}\n");
        break;

      case CSTMT_DO_WHILE:
        record_line(s->body ? s->body->source_addr : s->source_addr,
                    s->body ? s->body->source_block : s->source_block);
        emit_indent(indent);
        emit_c("do {\n");
        emit_block_body(s->body, indent + 1u, depth);
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("} while (");
        emit_expr(s->cond, depth + 1u);
        emit_c(");\n");
        break;

      case CSTMT_FOR:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("for (");
        emit_for_init(s->else_body, depth);
        emit_c("; ");
        if (s->cond) emit_expr(s->cond, depth + 1u);
        emit_c("; ");
        if (cur_func_ && cur_func_->arm64_frame_bytes && s->expr && s->expr->kind == CEXPR_CALL &&
            s->expr->call_sig && s->expr->call_sig->x8_vector_inout && s->expr->outgoing_stack_bytes)
          emit_frame_arguments(s->expr, indent, depth + 1u);
        else if (s->expr) emit_discarded_expr(s->expr, depth + 1u);
        emit_c(") {\n");
        emit_block_body(s->body, indent + 1u, depth);
        emit_indent(indent);
        emit_c("}\n");
        break;

      case CSTMT_SWITCH:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("switch (");
        emit_expr(s->cond, depth + 1u);
        emit_c(") {\n");
        if (s->cases) {
          for (uint32_t i = 0u; i < s->case_count; ++i) {
            const CSwitchCase& sc = s->cases[i];
            if (sc.is_default) {
              record_line(sc.source_addr, sc.source_block);
              emit_indent(indent + 1u);
              emit_c("default:\n");
            } else if (sc.values) {
              for (uint32_t v = 0u; v < sc.value_count; ++v) {
                record_line(sc.source_addr, sc.source_block);
                emit_indent(indent + 1u);
                emit_c("case ");
                emit_i64_dec(sc.values[v]);
                emit_c(":\n");
              }
            }
            emit_block_body(sc.body, indent + 2u, depth);
          }
        }
        emit_indent(indent);
        emit_c("}\n");
        break;

      case CSTMT_BREAK:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("break;");
        emit_trailing_comment(s);
        emit_ch('\n');
        break;

      case CSTMT_CONTINUE:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("continue;");
        emit_trailing_comment(s);
        emit_ch('\n');
        break;

      case CSTMT_RETURN:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        if (s->expr) {
          emit_c("return ");
          if (cur_func_) {
            const CExpr* rv = unwrap_cast(s->expr, depth + 1u);
            emit_assigned_value(cur_func_->ret_type, rv, depth + 1u);
          } else {
            emit_expr(s->expr, depth + 1u);
          }
          emit_ch(';');
        } else {
          emit_c("return;");
        }
        emit_trailing_comment(s);
        emit_ch('\n');
        break;

      case CSTMT_GOTO:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("goto ");
        emit_sv(s->text);
        emit_ch(';');
        emit_trailing_comment(s);
        emit_ch('\n');
        break;

      case CSTMT_LABEL:
        record_line(s->source_addr, s->source_block);
        emit_sv(s->text);
        if (s->body) {
          emit_c(":\n");
          emit_stmt(s->body, indent, depth + 1u, trailing_in_block);
        } else if (trailing_in_block) {
          emit_c(": ;\n");
        } else {
          emit_c(":\n");
        }
        break;

      case CSTMT_ASSIGN: {
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        const CExpr* l = unwrap_cast(s->expr, depth + 1u);
        const CExpr* r = unwrap_cast(s->rhs, depth + 1u);
        emit_child_expr(l, expr_precedence(l) < 14u, depth);
        emit_c(assign_op_str(static_cast<CAssignOp>(s->assign_op)));
        if (l && s->assign_op == CASSIGN_EQ) {
          emit_assigned_value(printed_type(l), r, depth);
        } else {
          emit_child_expr(r, expr_precedence(r) < 2u, depth);
        }
        emit_ch(';');
        emit_trailing_comment(s);
        emit_ch('\n');
        break;
      }

      case CSTMT_EXPR:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        if (cur_func_ && cur_func_->arm64_frame_bytes && s->expr && s->expr->kind == CEXPR_CALL &&
            s->expr->call_sig && s->expr->call_sig->x8_vector_inout && s->expr->outgoing_stack_bytes)
          emit_frame_arguments(s->expr, indent, depth + 1u);
        else if (s->expr) emit_discarded_expr(s->expr, depth + 1u);
        emit_ch(';');
        emit_trailing_comment(s);
        emit_ch('\n');
        break;

      case CSTMT_COMMENT:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        emit_c("// ");
        for (size_t i = 0u; i < s->text.size(); ++i) {
          const char ch = s->text[i];
          if (ch == '\r') continue;
          if (ch == '\n') {
            emit_ch('\n');
            emit_indent(indent);
            emit_c("// ");
          } else {
            emit_ch(ch);
          }
          if (oom_ || truncated_) break;
        }
        emit_ch('\n');
        break;
    }
  }

  void emit_else_if_chain(const CStmt* s, uint32_t indent, uint32_t depth) {
    if (!s || oom_ || truncated_) return;
    if (depth >= kMaxPrintDepth) {
      declaration_conflict_ = true;
      truncated_ = true;
      return;
    }
    emit_c("if (");
    emit_expr(s->cond, depth + 1u);
    emit_c(") {\n");
    emit_block_body(s->body, indent + 1u, depth);
    if (s->else_body) {
      const CStmt* eb = s->else_body;
      if (eb->kind == CSTMT_BLOCK && eb->stmt_count == 1u && eb->stmts[0] && eb->stmts[0]->kind == CSTMT_IF) {
        eb = eb->stmts[0];
      }
      if (eb->kind == CSTMT_IF) {
        emit_indent(indent);
        emit_c("} else ");
        record_line(eb->source_addr, eb->source_block);
        emit_else_if_chain(eb, indent, depth + 1u);
        return;
      }
      emit_indent(indent);
      emit_c("} else {\n");
      emit_block_body(s->else_body, indent + 1u, depth);
    }
    emit_indent(indent);
    emit_c("}\n");
  }

  hex::Arena& arena_;
  hex::Arena* work_arena_ = nullptr;
  CPrinterOptions opts_{};
  char* buf_ = nullptr;
  size_t len_ = 0u;
  size_t cap_ = 0u;
  size_t max_text_bytes_ = 0u;
  hex::Vec<HexLineMapEntry> linemap_;
  uint32_t current_line_ = 1u;
  bool oom_ = false;
  bool declaration_conflict_ = false;
  hex::StringView renamed_main_{};
  hex::StringView entry_x8_{"hex_entry_x8"};
  hex::StringView entry_x20_{"hex_entry_x20"};
  hex::StringView frame_out_{};
  hex::StringView body_name_{};
  const CallExternSet* call_decls_ = nullptr;
  const CExpr* suppress_call_site_cast_expr_ = nullptr;
  const CFuncAst* cur_func_ = nullptr;
  const VarDeclIndex* var_decl_index_ = nullptr;
  bool decl_index_ready_ = false;
  bool truncated_ = false;
};

}  // namespace

CPrintResult print_c_function(hex::Arena& arena,
                              const CFuncAst& func,
                              const CPrinterOptions& opts,
                              hex::Arena* work_arena) {
  hex::Arena* work = (work_arena && work_arena != &arena) ? work_arena : nullptr;
  const size_t work_mark = work ? work->used() : 0u;
  CPrinter p(arena, opts, work);
  p.print_function(func);
  CPrintResult res = p.finish();
  // The declaration index is only read while printing.
  if (work) work->restore(work_mark);
  return res;
}

CPrintResult print_c_stmt(hex::Arena& arena,
                          const CStmt* stmt,
                          const CPrinterOptions& opts) {
  CPrinter p(arena, opts);
  p.print_standalone_stmt(stmt);
  return p.finish();
}

CPrintResult print_c_expr(hex::Arena& arena,
                          const CExpr* expr,
                          const CPrinterOptions& opts) {
  CPrinter p(arena, opts);
  p.print_standalone_expr(expr);
  return p.finish();
}

}  // namespace hex::decompiler::ir
