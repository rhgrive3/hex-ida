#include "decompiler/ir/c_printer.hpp"
#include "decompiler/user_context.hpp"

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
  // Eight steps for each word of the longest function (kMaxSsaWords). At
  // 65536 a function of 9,000 words was refused: REG-LARGE-FUNCTION-LINEAR
  // (test_ir_large_function_native).
  static constexpr uint32_t kMaxSteps = 262144u;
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

// REG-WORD-ALIAS, test_word_alias_access. A recovered uint64_t* can
// describe other eight-byte objects (including pointers). Keep prototypes
// and value types unchanged and qualify only the actual word access.
static constexpr hex::StringView kAliasWord("__hex_alias_u64");
struct VarDeclIndex;
static bool raw_word_access(const CExpr*, const VarDeclIndex*);
static void record_frame_use(VarDeclIndex*, const CExpr*, const CExpr*, bool);

struct CallExternSet {
  bool uses_frame = false;
  VarDeclIndex* vars = nullptr;
  bool uses_word_access = false;
  // Share a compact byte-copy spelling across repeated raw word accesses.
  static constexpr unsigned kCompactWordMin = 16;
  unsigned raw_word_candidates = 0;
  // REG-RAW-WORD-VISITS (test_distinct_raw_words). At 0x1019f61bc
  // ExprVisitGuard could evict one of 15 nodes and count it twice,
  // selecting a different copy spelling depending on the arena address.
  // Keep exact identity only until the compact threshold is reached.
  const CExpr* raw_words[kCompactWordMin]{};
  void record_raw_word(const CExpr* e) {
    for (unsigned i = 0; i < raw_word_candidates; ++i) {
      if (raw_words[i] == e) return;
    }
    if (raw_word_candidates < kCompactWordMin) raw_words[raw_word_candidates++] = e;
  }
  bool alias_conflict = false;
  uint32_t alias_type_budget = 4096u;
  static constexpr uint32_t kCap = 256u;
  static constexpr uint32_t kArenaCap = 1024u;
  static constexpr uint32_t kMaxDepth = kMaxPrintDepth;
  hex::StringView inline_names[kCap]{};
  CType inline_ret_types[kCap]{};
  const CFuncSig* inline_sigs[kCap]{};
  CallExternState inline_state[kCap]{};
  const CFuncSig* inline_direct_shapes[kCap]{};
  bool inline_has_unproto_void[kCap]{};
  bool inline_indirect_x8_cast[kCap]{};
  hex::StringView* names = inline_names;
  // Declared return type for DirectAgreed; unknown for CastOnly / DirectX0Widened.
  CType* ret_types = inline_ret_types;
  // Canonical direct prototype, or an address-only X8 hint until
  // a direct site supplies the declaration.
  const CFuncSig** sigs = inline_sigs;
  CallExternState* state = inline_state;
  const CFuncSig** direct_shapes = inline_direct_shapes;
  // At least one unprototyped void direct site was observed (conflicts with
  // any prototyped call_sig on the same symbol, regardless of visit order).
  bool* has_unproto_void = inline_has_unproto_void;
  // #10016, corpus 2983/3029/3729: direct swiftcall X8 indirect-result calls
  // to a symbol that also has other direct sites (different arity/types or
  // non-X8 calls) are emitted via a swiftcall function-pointer cast so the
  // single extern declaration stays conflict-free.
  bool* indirect_x8_cast = inline_indirect_x8_cast;
  uint32_t cap = kCap;
  hex::Arena* work_arena = nullptr;

  // #10016 (Agent I, corpus 4939): large functions can call >256 distinct
  // externs. Grow lazily into work_arena only if count hits kCap, so ordinary
  // functions consume zero work_arena headroom (preserving VarDeclIndex).
  bool grow_from_arena() {
    if (!work_arena || cap >= kArenaCap) return false;
    const size_t mark = work_arena->used();
    auto* n = work_arena->alloc<hex::StringView>(kArenaCap);
    auto* r = work_arena->alloc<CType>(kArenaCap);
    auto* sg = work_arena->alloc<const CFuncSig*>(kArenaCap);
    auto* st = work_arena->alloc<CallExternState>(kArenaCap);
    auto* shapes = work_arena->alloc<const CFuncSig*>(kArenaCap);
    auto* uv = work_arena->alloc<bool>(kArenaCap);
    auto* ix = work_arena->alloc<bool>(kArenaCap);
    if (!n || !r || !sg || !st || !shapes || !uv || !ix) {
      work_arena->restore(mark);
      return false;
    }
    for (uint32_t j = 0u; j < count; ++j) {
      n[j] = names[j];
      r[j] = ret_types[j];
      sg[j] = sigs[j];
      st[j] = state[j];
      shapes[j] = direct_shapes[j];
      uv[j] = has_unproto_void[j];
      ix[j] = indirect_x8_cast[j];
    }
    names = n;
    ret_types = r;
    sigs = sg;
    state = st;
    direct_shapes = shapes;
    has_unproto_void = uv;
    indirect_x8_cast = ix;
    cap = kArenaCap;
    return true;
  }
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

static bool same_func_sig_params(const CFuncSig* a, const CFuncSig* b) {
  if (!a || !b) return false;
  if (a->param_count != b->param_count || a->is_variadic != b->is_variadic ||
      a->indirect_result_x8 != b->indirect_result_x8 || a->x8_vector_inout != b->x8_vector_inout ||
      a->swift_context_last != b->swift_context_last ||
      a->bridge_gp_results != b->bridge_gp_results) return false;
  for (uint32_t i = 0u; i < a->param_count; ++i) {
    if (!a->param_types || !b->param_types) return false;
    if (!same_decl_type(a->param_types[i], b->param_types[i])) return false;
  }
  return true;
}

static bool same_func_sig(const CFuncSig* a, const CFuncSig* b) {
  if (a == b) return true;
  if (!a || !b) return false;
  if (a->param_count != b->param_count || a->is_variadic != b->is_variadic ||
      a->indirect_result_x8 != b->indirect_result_x8 || a->x8_vector_inout != b->x8_vector_inout ||
      a->swift_context_last != b->swift_context_last ||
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
  if (sig->is_variadic || sig->indirect_result_x8 || sig->x8_vector_inout || sig->swift_context_last) return true;
  for (uint32_t i = 0u; sig->param_types && i < sig->param_count; ++i) {
    const CType& pt = sig->param_types[i];
    if (pt.ptr_depth == 0u && pt.kind == CTYPE_FLOAT && pt.width_bits == 32u) return true;
    if (pt.ptr_depth == 0u && (pt.kind == CTYPE_INT || pt.kind == CTYPE_UINT) && pt.width_bits == 128u) return true;
  }
  return false;
}

static bool is_direct_indirect_x8_sig(const CFuncSig* sig) {
  return sig && sig->indirect_result_x8 && !sig->x8_vector_inout &&
         !sig->is_variadic && sig->param_count > 0u && sig->param_types != nullptr;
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

// C11 7.1.4 lets <ctype.h> define each of these functions as a macro too.
static bool is_ctype_macro_name(hex::StringView name) {
  static constexpr const char* kNames[] = {
      "isalnum", "isalpha", "isblank", "iscntrl", "isdigit", "isgraph", "islower", "isprint",
      "ispunct", "isspace", "isupper", "isxdigit", "tolower", "toupper"};
  for (const char* n : kNames) if (sv_equals_cstr(name, n)) return true;
  return false;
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
      "remainder", "remquo", "rint", "round", "roundeven",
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
    if (set.count >= set.cap && !set.grow_from_arena()) { set.incomplete = true; return; }
    set.names[i] = name;
    set.ret_types[i] = CType::unknown();
    set.sigs[i] = nullptr;
    set.state[i] = CallExternState::Empty;
    set.has_unproto_void[i] = false;
    set.direct_shapes[i] = nullptr;
    set.indirect_x8_cast[i] = false;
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
  // #10016, corpus 2983/3029/3729: a direct swiftcall X8 indirect-result site
  // can coexist with other sites to the same symbol by emitting the swiftcall
  // site through a typed function-pointer cast via `(void*)callee`.
  const bool cur_x8_direct = is_direct_indirect_x8_sig(call_sig);
  if (set.indirect_x8_cast[i] && cur_x8_direct) {
    return;
  }
  if (set.state[i] == CallExternState::DirectAgreed &&
      is_direct_indirect_x8_sig(set.sigs[i])) {
    if (!cur_x8_direct || !same_func_sig(set.sigs[i], call_sig)) {
      set.indirect_x8_cast[i] = true;
      set.state[i] = CallExternState::Empty;
      set.ret_types[i] = CType::unknown();
      set.sigs[i] = nullptr;
      if (cur_x8_direct) return;
    }
  } else if (cur_x8_direct &&
             (set.has_unproto_void[i] ||
              set.state[i] == CallExternState::CastOnly ||
              set.state[i] == CallExternState::DirectAgreed ||
              set.state[i] == CallExternState::DirectX0Widened)) {
    set.indirect_x8_cast[i] = true;
    return;
  }
  // #10312 test_display_arity_permutations: widening void(T) and T(T)
  // must not hide a later incompatible T(T,T) declaration, in any order.
  if (func.display_abi_gaps && call_sig && !cur_x8_direct) {
    const auto* prior = set.direct_shapes[i];
    if (prior && (prior->param_count != call_sig->param_count ||
                  prior->is_variadic != call_sig->is_variadic)) {
      set.state[i] = CallExternState::Conflict;
      set.sigs[i] = nullptr;
      return;
    }
    set.direct_shapes[i] = call_sig;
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
      // REG-IR-LIBC-PROTOTYPES: two pointer views of malloc share the same
      // prototype. Preserve it; declared_call_type casts each use separately.
      if (call_sig && call_sig == set.sigs[i] && is_x0_castable_ret(call_sig->ret_type) &&
          is_x0_castable_ret(site) && is_x0_castable_ret(set.ret_types[i]) &&
          !is_scalar_bool(site) && !is_scalar_bool(set.ret_types[i])) return;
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
      // Optional-proto void vs non-void GP sites (e.g. BL discarding X0 vs
      // tailcall B or pointer view): widen to DirectX0Widened (or keep shared
      // optional prototype when parameter types match) instead of conflicting.
      if (func.display_abi_gaps && !sig_requires_proto(set.sigs[i]) && !sig_requires_proto(call_sig)) {
        const bool prev_is_void =
            set.ret_types[i].kind == CTYPE_VOID && set.ret_types[i].ptr_depth == 0u;
        const bool cur_is_void = site.kind == CTYPE_VOID && site.ptr_depth == 0u;
        if (prev_is_void != cur_is_void) {
          const CType keep = prev_is_void ? site : set.ret_types[i];
          const bool same_arity =
              !set.sigs[i] || !call_sig ||
              (set.sigs[i]->param_count == call_sig->param_count &&
               set.sigs[i]->is_variadic == call_sig->is_variadic);
          if (same_arity && is_x0_castable_ret(keep) && !is_scalar_bool(keep)) {
            if (set.sigs[i] && call_sig && same_func_sig_params(set.sigs[i], call_sig)) {
              set.ret_types[i] = keep;
              set.sigs[i] = prev_is_void ? call_sig : set.sigs[i];
            } else {
              set.state[i] = CallExternState::DirectX0Widened;
              set.ret_types[i] = CType::unknown();
              set.sigs[i] = nullptr;
            }
            return;
          }
        }
      }
      set.state[i] = CallExternState::Conflict;
      set.sigs[i] = nullptr;
      return;
    }
    case CallExternState::DirectX0Widened:
      if (is_scalar_bool(site) ||
          (!is_x0_castable_ret(site) && !(site.kind == CTYPE_VOID && site.ptr_depth == 0u)) ||
          sig_requires_proto(call_sig)) {
        set.state[i] = CallExternState::Conflict;
        set.sigs[i] = nullptr;
      }
      return;
  }
}

// A callback parameter or return type may name a user typedef even
// when the enclosing declaration does not. Bound shared and cyclic
// signatures across the function and decline the alias on exhaustion.
static bool word_type_conflict(const CType& type, uint32_t& budget, uint32_t depth = 0u);

static bool word_signature_conflict(const CFuncSig* sig, uint32_t& budget, uint32_t depth = 0u) {
  if (!sig) return false;
  if (!budget || depth >= 16u) return true;
  --budget;
  if (word_type_conflict(sig->ret_type, budget, depth + 1u)) return true;
  if (sig->param_count > budget) return true;
  for (uint32_t i = 0; sig->param_types && i < sig->param_count; ++i) {
    --budget;
    if (word_type_conflict(sig->param_types[i], budget, depth + 1u) || !budget) return true;
  }
  return false;
}

static bool word_type_conflict(const CType& type, uint32_t& budget, uint32_t depth) {
  return type.custom_name == kAliasWord ||
         (type.kind == CTYPE_FUNC_PTR && word_signature_conflict(type.func_sig, budget, depth));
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
    if (e->kind == CEXPR_ASSIGN) record_frame_use(set.vars, e->lhs, e->rhs, cast_targets_only);
    if (e->kind == CEXPR_VAR && e->text == "stack_frame") set.uses_frame = true;
    if (!cast_targets_only) {
      if (!set.uses_word_access && raw_word_access(e, set.vars)) set.uses_word_access = true;
      if (set.raw_word_candidates < CallExternSet::kCompactWordMin &&
          (e->kind == CEXPR_DEREF || e->kind == CEXPR_INDEX) && e->type.equals(CType::u(64)) &&
          e->lhs && e->lhs->kind == CEXPR_CAST && e->lhs->type.equals(CType::ptr_to(e->type)))
        set.record_raw_word(e);
      if (!set.alias_conflict &&
          (e->text == kAliasWord || word_type_conflict(e->type, set.alias_type_budget) ||
           (e->kind == CEXPR_CALL && word_signature_conflict(e->call_sig, set.alias_type_budget))))
        set.alias_conflict = true;
    }
    // #10016, test_indirect_stack_window. A BLR needs the same
    // helper as a direct BL, even when no named callee is declared.
    if (!cast_targets_only && (e->flags & kCExprFlagEntryX8) != 0u) {
      set.forwards_entry_x8 = true;
    }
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
      if (set.uses_frame && !cast_targets_only) record_frame_use(set.vars, nullptr, e->args[i - 1u], false);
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
  if (s->kind == CSTMT_ASSIGN) record_frame_use(set.vars, s->expr, s->rhs, cast_targets_only);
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
            record_frame_use(set.vars, init->expr, init->rhs, cast_targets_only);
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
  if (stmt_uses_bool_type(guard, func.body, 0u)) return true;
  for (const CBridgeOverrideNode* ov = func.arm64_bridge_overrides; ov; ov = ov->next) {
    for (uint32_t r = 0u; r < 8u; ++r) {
      if ((ov->vec_mask & (1u << r)) && expr_uses_bool_type(guard, ov->vec_exprs[r], 0u)) return true;
      if ((ov->gp_mask & (1u << r)) && expr_uses_bool_type(guard, ov->gp_exprs[r], 0u)) return true;
    }
  }
  return false;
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
    case CEXPR_RESUME_ERROR:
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
      // B6-005 (test_integer_grouping_and_literals): INT_MAX + (1 + -1)
      // is defined, but (INT_MAX + 1) + -1 overflows. Result annotations
      // alone cannot prove the promotions of the regrouped operands.
      return false;
    case CBIN_BIT_AND:
    case CBIN_BIT_XOR:
    case CBIN_BIT_OR:
      // REG-PRINT-BIT-GROUP (test_integer_grouping_and_literals):
      // 0ULL ^ (-1 ^ 0U) is UINT32_MAX. Flattening widens -1 before
      // the inner unsigned conversion and yields UINT64_MAX.
      return false;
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

// REG-FRAME-LVALUE (test_frame_lvalues). For p->hi and (*p).hi,
// copy only hi. A whole-struct temporary loses writes and can read
// bytes outside the accessed member.
static const CExpr* member_pointer(const CExpr* field) {
  const auto* base = field->lhs;
  if (!base || (field->flags & kCExprFlagArrow)) return base;
  return base->kind == CEXPR_DEREF ? base->lhs : nullptr;
}

// p->s in p->s.hi, or p[i].hi itself. At most 16 levels: a deeper
// chain yields no root and keeps the ordinary lvalue spelling.
static const CExpr* outer_member(const CExpr* e) {
  for (unsigned i = 0; e && i < 16u && e->kind == CEXPR_FIELD; ++i) {
    if ((e->flags & kCExprFlagArrow) || !e->lhs || e->lhs->kind != CEXPR_FIELD) return e;
    e = e->lhs;
  }
  return nullptr;
}

static const CExpr* indexed_element(const CExpr* field) {
  return !(field->flags & kCExprFlagArrow) && field->lhs->kind == CEXPR_INDEX ? field->lhs : nullptr;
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

  bool find(hex::StringView name, CType* out, uint32_t* index = nullptr) const {
    if (!func || name.empty() || !ready || !slots) return false;
    uint32_t pos = fnv1a(name) & mask;
    for (uint32_t probe = 0u; probe <= mask; ++probe) {
      const uint32_t cur = slots[pos];
      if (cur == kEmpty) return false;
      const CDecl* d = decl_at(cur);
      if (d && d->name == name) {
        if (index) *index = cur;
        if (out) *out = d->type;
        return true;
      }
      pos = (pos + 1u) & mask;
    }
    return false;
  }

  // REG-SPILL-BYTES, test_byte_frame_accesses. ADD X8,SP,#24 can be
  // materialized as a local before a store through X8. Keep its definition
  // during the existing declaration walk, independent of block print order.
  const CExpr** frame_defs = nullptr;
  bool frame_defs_oom = false;

  void prepare_frame_defs(hex::Arena& arena) {
    if (!slots || !func->locals) return;
    for (uint32_t i = 0; i < func->local_count; ++i) {
      if (!func->locals[i].name.starts_with("stack_frame[")) continue;
      frame_defs = arena.alloc<const CExpr*>(func->param_count + func->local_count);
      frame_defs_oom = !frame_defs;
      if (frame_defs) {
        for (uint32_t j = 0; j < func->param_count; ++j) frame_defs[j] = nullptr;
        for (uint32_t j = 0; j < func->local_count; ++j) frame_defs[func->param_count + j] = func->locals[j].init;
      }
      return;
    }
  }

  bool frame_escapes = false;

  // REG-SPILL-BYTES (test_byte_frame_accesses, test_byte_frame_expressions).
  // STR X0,[SP,#24]; STR WZR,[SP,#28] must clear the upper half. The
  // address may survive casts, arithmetic, copies or a spill/reload (DUP
  // V0.2D,X9; STR Q0,[SP,#16]; LDR X9,[SP,#24]). Follow definitions with
  // one shared budget per access. Cycles, missing scratch and exhausted
  // budgets conservatively select a byte transfer, never a typed access.
  bool may_address_frame(const CExpr* e, unsigned& budget) const {
    if (!e) return false;
    // REG-FRAME-LVALUE (test_frame_lvalues). Even a parameter can
    // have been reassigned to SP+4 when frame_defs did not fit.
    if (!ready || frame_defs_oom || !budget) return true;
    --budget;
    if (e->kind == CEXPR_VAR) {
      if (e->text == "stack_frame") return true;
      uint32_t index;
      // #10016, test_vector_entry_x8_local_view and test_x8_capture_join.
      // Incoming X8 and the private GP bank are separate from this frame.
      if (!find(e->text, nullptr, &index))
        return frame_escapes && !(e->flags & kCExprFlagEntryX8) && e->text != func->arm64_x8_gp_name;
      // test_r16_role_d_fixes: resume bridges can pass the frame as
      // a parameter, with no local byte array or definition table.
      if (!frame_defs) return index >= func->param_count;
      const auto* def = frame_defs[index];
      return (def && def->kind == CEXPR_VAR && def->text == e->text) || may_address_frame(def, budget);
    }
    // REG-FRAME-ADDRESS (test_frame_lvalues). &*p, &p[i] and &p->hi
    // retain the base address without loading the stored value.
    if (e->kind == CEXPR_ADDR_OF && e->lhs) {
      const auto* target = e->lhs;
      if (target->kind == CEXPR_DEREF || target->kind == CEXPR_INDEX)
        return may_address_frame(target->lhs, budget);
      if (target->kind == CEXPR_FIELD) {
        // &p->s.hi and &p[i].hi address the object p points to. Looking
        // at the inner lvalue alone would classify them as plain loads.
        const auto* root = outer_member(target);
        if (!root || !root->lhs) return true;
        if (const auto* element = indexed_element(root)) return may_address_frame(element->lhs, budget);
        const auto* base = member_pointer(root);
        return may_address_frame(base ? base : root->lhs, budget);
      }
    }
    // REG-FRAME-ESCAPE (test_escaped_frame_accesses). After *heap = SP
    // or publish(SP), a reload or getter() can recover SP independently
    // of the heap address or call arguments. Without publication keep
    // malloc reloads independent (REG-SPILL-RESIZE).
    // h->p = stack_frame; q = h->p also reloads a published address.
    if (e->kind == CEXPR_DEREF || e->kind == CEXPR_INDEX || e->kind == CEXPR_FIELD)
      return frame_escapes;
    if (e->kind == CEXPR_CALL) {
      // #10016, test_x8_store_only_status. X8 can point at the frame
      // while X0 returns an independent address for STR X19,[X0].
      const uint32_t first = e->call_sig && e->call_sig->indirect_result_x8 ? 1u : 0u;
      if (frame_escapes && !first && !(e->flags & kCExprFlagEntryX8)) return true;
      for (uint32_t i = first; e->args && i < e->arg_count; ++i) {
        if (!budget || !e->args[i] || may_address_frame(e->args[i], budget)) return true;
      }
      return false;
    }
    return may_address_frame(e->lhs, budget) || may_address_frame(e->rhs, budget) ||
           may_address_frame(e->third, budget);
  }
};

// The two existing declaration passes collect definitions first and check
// escaping values second. A call argument or non-local store can publish a
// frame address even when the corresponding reload uses a different type.
static void record_frame_use(VarDeclIndex* vars, const CExpr* lhs, const CExpr* rhs, bool definitions) {
  if (!vars || !vars->frame_defs) return;
  // REG-FRAME-ESCAPE (test_escaped_frame_accesses). A store such as
  // gp = stack_frame publishes SP when gp has no local declaration.
  uint32_t index;
  if (!lhs || lhs->kind != CEXPR_VAR || !vars->find(lhs->text, nullptr, &index)) {
    if (!definitions && !vars->frame_escapes) {
      unsigned budget = 32;
      vars->frame_escapes = vars->may_address_frame(rhs, budget);
    }
    return;
  }
  if (!definitions) return;
  auto& def = vars->frame_defs[index];
  // Mark multiple definitions with the variable itself. Even one arm of
  // a conditional assignment can carry the frame address.
  def = def ? lhs : rhs;
}

static bool raw_word_access(const CExpr* e, const VarDeclIndex* vars) {
  if (!e || (e->kind != CEXPR_DEREF && e->kind != CEXPR_INDEX) || !e->lhs) return false;
  const CType& t = e->type;
  CType p = e->lhs->type;
  if (e->lhs->kind == CEXPR_VAR && (!vars || !vars->find(e->lhs->text, &p))) return false;
  return t.kind == CTYPE_UINT && t.width_bits == 64u && !t.ptr_depth && t.custom_name.empty() &&
         p.kind == CTYPE_UINT && p.width_bits == 64u && p.ptr_depth == 1u && p.custom_name.empty() &&
         (e->lhs->kind == CEXPR_VAR ||
          (e->lhs->kind == CEXPR_FIELD && (e->lhs->flags & kCExprFlagFrameMember)) ||
          (e->kind == CEXPR_INDEX && e->lhs->kind == CEXPR_CAST));
}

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

  // #10016, test_guarded_continuation. Between original calls the C
  // preparation helper runs below SP. Discard its scratch area before
  // every BL so calls can access the two escaped stack slots in place.
  void emit_guarded_steps(const GuardedContinuation& g) {
    auto target = [&](uint64_t pc) {
      emit_c("\" HEX_A64_SYMBOL(sub_");
      for (int j = 60; j >= 0; j -= 4) {
        if ((pc >> j) || !j) emit_ch("0123456789ABCDEF"[(pc >> j) & 15u]);
      }
      emit_c(") \"\\n");
    };
    emit_c("sub sp,sp,#80\\nstp x22,x21,[sp,#32]\\nstp x20,x19,[sp,#48]\\n"
           "stp x29,x30,[sp,#64]\\nadd x29,sp,#64\\n\"\n");
    for (uint32_t j = 0u; j <= g.calls; ++j) {
      if (g.prepare[j]) {
        emit_c("        \"stp x16,x30,[sp,#-16]!\\nmov x16,#"); emit_u64_dec(j);
        emit_c("\\nbl 7f\\nldp x16,x30,[sp],#16\\n\"\n");
      }
      if (j < g.calls) {
        emit_c("        \"bl "); target(g.targets[j]);
        if (g.marker[j]) emit_c("mov x29,x29\\n");
        emit_c("\"\n");
      }
    }
    emit_c("        \"cmp x9,x8\\nb.ne 6f\\nmov x0,x19\\nldp x29,x30,[sp,#64]\\n"
           "ldp x20,x19,[sp,#48]\\nldp x22,x21,[sp,#32]\\nb ");
    target(g.transfer);
    emit_c("6:\\nbl "); target(g.failure);
    emit_c("b "); target(g.fallthrough);
    emit_c("7:\\nsub sp,sp,#768\\n\"\n");
  }

  // #10016, test_live_frame_dispatch. All 32 Q registers and volatile
  // X0..X18 plus LR occupy 672 bytes below the live application frame.
  // The C helper updates only slots it proves to be defined at the branch.
  void emit_dispatch(const CFuncAst& f) {
    const auto name = f.name;
    if (name.empty() || !f.body || opts_.dispatch_bytes > 128u || opts_.dispatch_bytes % 16u ||
        f.resume_sites || f.param_count || f.local_count) {
      declaration_conflict_ = true;
      return;
    }
    emit_c("#include <stdint.h>\n");
    emit_unk_extern_decls(f);
    emit_c("__attribute__((used,noinline)) static void ");
    emit_sv(name); emit_c("_prepare(uint64_t *bank)\n");
    emit_stmt(f.body, 0u, 0u);
    emit_c("\n#ifndef HEX_A64_SYMBOL\n#ifdef __APPLE__\n#define HEX_A64_SYMBOL(x) \"_\" #x\n"
           "#else\n#define HEX_A64_SYMBOL(x) #x\n#endif\n#endif\n");
    emit_c("__asm__(\".text\\n.p2align 2\\n.globl \" HEX_A64_SYMBOL(");
    emit_sv(name); emit_c(") \"\\n\"\n        HEX_A64_SYMBOL("); emit_sv(name);
    emit_c(") \":\\n");
    if (opts_.guarded) {
      if (opts_.guarded->calls > 12u) { declaration_conflict_ = true; return; }
      emit_guarded_steps(*opts_.guarded);
    } else {
      emit_c("sub sp,sp,#"); emit_u64_dec(672u + opts_.dispatch_bytes); emit_c("\\n\"\n");
    }
    auto pairs = [&](bool save, char cls, uint32_t last, uint32_t start, uint32_t stride) {
      for (uint32_t i = 0u; i < last; i += 2u) {
        emit_c(save ? "        \"stp " : "        \"ldp ");
        emit_ch(cls); emit_u64_dec(i); emit_ch(','); emit_ch(cls);
        emit_u64_dec(cls == 'x' && last == 20u && i == 18u ? 30u : i + 1u);
        emit_c(",[sp,#"); emit_u64_dec(start + stride * i); emit_c("]\\n\"\n");
      }
    };
    const auto gp = opts_.guarded ? 30u : 20u;
    const auto qbase = opts_.guarded ? 256u : 160u;
    pairs(true, 'x', gp, 0u, 8u);
    if (opts_.guarded) emit_c("        \"mrs x9,nzcv\\nstp x30,x9,[sp,#240]\\n\"\n");
    pairs(true, 'q', 32u, qbase, 16u);
    emit_c("        \"mov x0,sp\\nbl \" HEX_A64_SYMBOL("); emit_sv(name);
    emit_c("_prepare) \"\\n\"\n");
    pairs(false, 'q', 32u, qbase, 16u);
    if (opts_.guarded) emit_c("        \"ldp x30,x9,[sp,#240]\\nmsr nzcv,x9\\n\"\n");
    pairs(false, 'x', gp, 0u, 8u);
    if (opts_.guarded) {
      emit_c("        \"add sp,sp,#768\\nret\\n\");\n");
      return;
    }
    emit_c("        \"add sp,sp,#672\\n");
    emit_c(opts_.dispatch_fp ? "fcmp d1,#0.0\\n" : "cmp x0,#0\\n");
    emit_c(opts_.dispatch_x9_on_equal ? "csel x8,x9,x8,eq\\n" : "csel x8,x8,x9,eq\\n");
    emit_c("br x8\\n\");\n");
  }

  void print_function(const CFuncAst& func) {
    // Kept on the stack, not in the output arena, so declaring callees never
    // consumes the arena budget of a large function's text.
    CallExternSet call_decls;
    call_decls.work_arena = work_arena_;
    VarDeclIndex var_index;
    var_index.build(func, arena_, max_text_bytes_, opts_.max_linemap_entries, work_arena_);
    decl_index_ready_ = var_index.ready && var_index.slots != nullptr;
    call_decls_ = nullptr;
    cur_func_ = &func;
    if (opts_.dispatch_bytes) { emit_dispatch(func); return; }
    resume_error_reads_ = 0u;
    const bool keep_x0_ret_ok =
        func.ret_type.ptr_depth > 0u ||
        ((func.ret_type.kind == CTYPE_INT || func.ret_type.kind == CTYPE_UINT) &&
         func.ret_type.width_bits == 64u);
    if (opts_.joined_s_pair_offset &&
        (!opts_.forward_joined_result || !func.resume_x8_general ||
         opts_.joined_s_pair_offset % 8u || opts_.joined_s_pair_offset > 252u ||
         opts_.joined_s_pair_offset + 24u > func.resume_bytes)) {
      declaration_conflict_ = true;
      return;
    }
    if (opts_.forward_joined_result_keep_x0 &&
        (!opts_.forward_joined_result || (!func.resume_x8_general && !func.resume_general) ||
         !keep_x0_ret_ok)) {
      declaration_conflict_ = true;
      return;
    }
    if (opts_.joined_d_count &&
        (!opts_.forward_joined_result || !func.resume_x8_general || !func.resume_fp_pair_count ||
         (opts_.joined_d_count != 2u && opts_.joined_d_count != 4u) ||
         opts_.forward_joined_result_keep_s0 || opts_.forward_joined_result_keep_x0 ||
         opts_.joined_s_pair_offset || opts_.joined_gp_tags)) {
      declaration_conflict_ = true;
      return;
    }
    if (opts_.joined_gp_tags &&
        (!opts_.forward_joined_result || !func.resume_general || func.resume_bytes != 16u ||
         func.resume_saved_gp || func.resume_count > 8u || opts_.forward_joined_result_keep_s0 ||
         opts_.forward_joined_result_keep_x0)) {
      declaration_conflict_ = true;
      return;
    }
    if (opts_.forward_joined_result_keep_s0 &&
        (!opts_.forward_joined_result || opts_.forward_joined_result_keep_x0 ||
         (func.resume_x8_general
              ? (!func.resume_fp_pair_count || func.resume_count < 2u || opts_.joined_s_pair_offset)
              : (!func.resume_general || func.resume_bytes != 16u || func.resume_count != 1u)) ||
         func.ret_type.kind != CTYPE_FLOAT || func.ret_type.ptr_depth ||
         func.ret_type.width_bits != 32u)) {
      declaration_conflict_ = true;
      return;
    }
    if (opts_.forward_joined_result && ((!func.resume_general && !func.resume_x8_general) ||
        !func.resume_sites || func.resume_count < 1u || opts_.forward_opaque_result ||
        (!opts_.forward_joined_result_keep_x0 && !opts_.forward_joined_result_keep_s0 &&
         (func.ret_type.kind != CTYPE_VOID || func.ret_type.ptr_depth)))) {
      declaration_conflict_ = true;
      return;
    }
    if (opts_.forward_opaque_result && (!func.resume_general || !func.resume_sites ||
        func.resume_count != 1u || func.resume_sites[0].is_tail ||
        (opts_.forward_stack_receiver ? !(func.resume_saved_gp & (1u << 20u)) : func.resume_saved_gp != 0u) ||
        func.ret_type.kind != CTYPE_VOID || func.ret_type.ptr_depth)) {
      declaration_conflict_ = true;
      return;
    }
    if (func.resume_sites && !opts_.emit_function_header) {
      declaration_conflict_ = true;
      return;
    }
    step_base_name_ = {};
    epilogue_name_ = {};
    epilogue_x0_name_ = {};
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
      if (func.arm64_post_call_q_helper) {
        emit_c("extern unsigned __int128 __hex_unknown_post_call_q(uint64_t call_pc, uint32_t reg); // unresolved 128-bit vector lane\n");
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
      if (func.arm64_unmodeled_notes) {
        // Block comments: hex-engine-bridge.js reads a leading // line as the signature
        // and the IDA style pass then skips the function (REG-DISPLAY-NOTE-FORM).
        static constexpr const char* kNotes[] = {
            "/* unresolved: __hex_ldxr/stxr/clrex... are exclusive (LL/SC) memory accesses with no C equivalent; a store returns 0 on success */\n",
            "/* unresolved: __hex_dmb_..., dsb_... and isb_... are CPU memory barriers with no exact C equivalent */\n",
            "/* unresolved: __hex_pac..., aut..., xpac... and ret..._check(pointer[, modifier]) sign, check or strip a pointer authentication code */\n",
            "/* unresolved: __hex_read/write_fpcr/fpsr access the CPU floating-point mode and status; effects between them and other FP operations are not shown */\n",
            "/* unresolved: __hex_svc(imm, number, ...) is a system call; its arguments and result are guessed from the registers */\n",
            "extern __attribute__((noreturn)) void __hex_undecoded(uint64_t address, uint32_t word); // unresolved: not a known instruction, the code after it on that path is omitted\n",
            "/* unresolved: __hex_sys_op(1, register, value) writes a CPU system register */\n"};
        for (uint32_t k = 0u; k < sizeof(kNotes) / sizeof(kNotes[0]); ++k)
          if (func.arm64_unmodeled_notes & (1u << k)) emit_c(kNotes[k]);
      }
      if (func.arm64_entry_fp_register_helper) {
        emit_c("extern double __hex_entry_fp_register(uint32_t); // implicit register value at entry\n");
      }
      if (func.arm64_save_registers_helper) {
        emit_c("extern void __hex_save_entry_registers(uint64_t *slots, const char *registers); "
               "// stores the listed registers' values at entry\n");
      }
      // REG-TPIDR-EL0 (test_ir_c_semantics_native). Read this exact
      // register even with a different compiler TLS model. A foreign
      // host's thread pointer cannot supply the program's TLS layout.
      // REG-TPIDR-C-BODY (test_display_unmodeled_effects_native).
      // A statement expression scopes the temporary to each read without
      // putting another function definition ahead of the recovered one.
      if (func.arm64_tpidr_el0_helper) {
        emit_c(
            "#ifndef HEX_A64_TPIDR_EL0\n"
            "#define HEX_A64_TPIDR_EL0\n"
            "#if defined(__aarch64__)\n"
            "#define __hex_read_tpidr_el0() __extension__ ({ uint64_t __hex_tp; "
            "__asm__ volatile(\"mrs %0, tpidr_el0\" : \"=r\"(__hex_tp) :: \"memory\"); __hex_tp; })\n"
            "#else\n"
            "/* Supply this thread's AArch64 TLS image base, with the original layout. */\n"
            "extern uint64_t __hex_read_tpidr_el0(void);\n"
            "#endif\n"
            "#endif\n");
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
      // REG-NEON-SCALAR-COPY (test_arm64_neon_fp_struct_ldst_native).
      // Keep standalone C a single function definition. A typed C99 compound
      // literal gives memcpy aligned private storage without a guest lvalue
      // of the wrong effective type. Evaluate the address and value once.
      if (func.arm64_neon_helper_mask & kNeonLoadS) {
        emit_c("#ifndef HEX_A64_LOAD_S\n#define HEX_A64_LOAD_S\n"
               "#define __hex_a64_load_s(p) (*(float *)__builtin_memcpy(&(float){0}, (p), 4))\n#endif\n");
      }
      if (func.arm64_neon_helper_mask & kNeonStoreS) emit_scalar_store_prelude(false);
      if (func.arm64_neon_helper_mask & kNeonLoadD) {
        emit_c("#ifndef HEX_A64_LOAD_D\n#define HEX_A64_LOAD_D\n"
               "#define __hex_a64_load_d(p) (*(double *)__builtin_memcpy(&(double){0}, (p), 8))\n#endif\n");
      }
      if (func.arm64_neon_helper_mask & kNeonStoreD) emit_scalar_store_prelude(true);
      // REG-NEON-FRINT-SNAN (test_neon_frint_nan_bits): for 0ea18800 GCC
      // -O2 can leave 0x7f800001 signaling instead of 0x7fc00001. Only NaNs
      // have magnitude above infinity. #10308: a signaling input must also
      // set FE_INVALID. Evaluate one volatile FP addition for that effect,
      // but use the original bits for the sign and payload, even on hosts
      // that canonicalize NaNs. Quiet inputs must not raise invalid.
      // REG-NEON-FRINT-SCALAR (emit_repeated_frint): bind the lane once
      // per statement expression. The rounding argument reads its local view.
      if (func.arm64_neon_helper_mask & kNeonFrintS) {
        emit_c("#ifndef HEX_A64_FRINT_S\n#define HEX_A64_FRINT_S\n"
               "#define __hex_frint_arg_s() (__hex_lane_s.f)\n"
               "#define __hex_frint_s(x, r) __extension__ ({ union { uint32_t u; float f; } __hex_lane_s = { .u = (x) }; "
               "if ((__hex_lane_s.u & 0x7FFFFFFFu) > 0x7F800000u) { "
               "if (!(__hex_lane_s.u & 0x00400000u)) { volatile float __hex_snan = __hex_lane_s.f; __hex_snan += 1; } "
               "__hex_lane_s.u |= 0x00400000u; } "
               "else __hex_lane_s.f = (r); __hex_lane_s.u; })\n#endif\n");
      }
      if (func.arm64_neon_helper_mask & kNeonFrintD) {
        emit_c("#ifndef HEX_A64_FRINT_D\n#define HEX_A64_FRINT_D\n"
               "#define __hex_frint_arg_d() (__hex_lane_d.f)\n"
               "#define __hex_frint_d(x, r) __extension__ ({ union { uint64_t u; double f; } __hex_lane_d = { .u = (x) }; "
               "if ((__hex_lane_d.u & 0x7FFFFFFFFFFFFFFFULL) > 0x7FF0000000000000ULL) { "
               "if (!(__hex_lane_d.u & 0x0008000000000000ULL)) { volatile double __hex_snan = __hex_lane_d.f; __hex_snan += 1; } "
               "__hex_lane_d.u |= 0x0008000000000000ULL; } "
               "else __hex_lane_d.f = (r); __hex_lane_d.u; })\n#endif\n");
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
      // REG-NEON-HELPER-SUBSETS (test_ir_emit_dependencies_native):
      // a preceding UMOV must not suppress DUP in the next function.
      // Honor a pre-existing complete family, but guard each new definition
      // separately so overlapping subsets compose in either order.
      auto neon_definition = [&](const NeonHelper& h, const char* body) {
        if (!(func.arm64_neon_helper_mask & h.bit)) return;
        // REG-NEON-GUARD-NAME (test_ir_emit_dependencies_native):
        // #ifndef only needs a definition. A self-reference preserves
        // the identifier in unrelated declarations later in this unit.
        emit_c("#ifndef "); emit_sv(h.guard); emit_c("\n#define "); emit_sv(h.guard);
        emit_ch(' '); emit_sv(h.guard); emit_ch('\n');
        emit_c(body);
        emit_c("#endif\n");
      };
      if (func.arm64_neon_helper_mask & (kNeonDup.bit | kNeonLaneGet.bit | kNeonLaneSet.bit)) {
        emit_c("#ifndef HEX_A64_NEON_LANE\n");
        neon_definition(kNeonDup,
            "static inline unsigned __int128 __hex_a64_neon_dup(unsigned esize, unsigned w, uint64_t val) {\n"
            "    unsigned __int128 out = 0;\n"
            "    uint64_t mask = (esize == 64u) ? ~0ULL : ((1ULL << esize) - 1ULL);\n"
            "    uint64_t v = val & mask;\n"
            "    unsigned lanes = w / esize;\n"
            "    for (unsigned i = 0u; i < lanes; ++i) out |= ((unsigned __int128)v) << (i * esize);\n"
            "    return out;\n"
            "}\n");
        neon_definition(kNeonLaneGet,
            "static inline uint64_t __hex_a64_neon_lane_get(unsigned esize, unsigned idx, unsigned __int128 a) {\n"
            "    uint64_t mask = (esize == 64u) ? ~0ULL : ((1ULL << esize) - 1ULL);\n"
            "    return (uint64_t)(a >> (idx * esize)) & mask;\n"
            "}\n");
        neon_definition(kNeonLaneSet,
            "static inline unsigned __int128 __hex_a64_neon_lane_set(unsigned esize, unsigned idx, unsigned __int128 d, uint64_t val) {\n"
            "    unsigned __int128 mask = (esize == 64u) ? (unsigned __int128)~0ULL : (((unsigned __int128)1 << esize) - 1);\n"
            "    unsigned sh = idx * esize;\n"
            "    return (d & ~(mask << sh)) | (((unsigned __int128)val & mask) << sh);\n"
            "}\n");
        emit_c("#endif\n");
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
      // REG-NEON-FABD (test_ir_c_semantics_native). For default FPCR, a
      // signaling NaN takes precedence even over a left quiet NaN. Host
      // subtraction can choose the other payload. Keep the lane-width
      // subtraction observable even if its result bits are replaced. The
      // caller can see invalid from signaling NaNs and same-sign infinities.
      if (func.arm64_neon_helper_mask & kNeonHelperFabd) {
        emit_c(
            "#ifndef HEX_A64_NEON_FABD\n"
            "#define HEX_A64_NEON_FABD\n"
            "static inline unsigned __int128 __hex_neon_fabd(unsigned sz, unsigned lanes, unsigned __int128 a, unsigned __int128 b) {\n"
            "    const uint64_t mag = sz == 32u ? 0x7FFFFFFFu : 0x7FFFFFFFFFFFFFFFULL;\n"
            "    const uint64_t inf = sz == 32u ? 0x7F800000u : 0x7FF0000000000000ULL;\n"
            "    const uint64_t quiet = sz == 32u ? 0x00400000u : 0x0008000000000000ULL;\n"
            "    unsigned __int128 out = 0;\n"
            "    for (unsigned i = 0; i < lanes; ++i) {\n"
            "        uint64_t ua = (uint64_t)(a >> (i * sz)), ub = (uint64_t)(b >> (i * sz));\n"
            "        if (sz == 32u) { ua = (uint32_t)ua; ub = (uint32_t)ub; }\n"
            "        uint64_t ma = ua & mag, mb = ub & mag, r;\n"
            "        if (sz == 32u) {\n"
            "            uint32_t x = (uint32_t)ua, y = (uint32_t)ub;\n"
            "            float fa, fb, fr;\n"
            "            __builtin_memcpy(&fa, &x, 4); __builtin_memcpy(&fb, &y, 4);\n"
            "            volatile float lhs = fa, rhs = fb, diff = lhs - rhs;\n"
            "            fr = diff; __builtin_memcpy(&x, &fr, 4); r = x;\n"
            "        } else {\n"
            "            double da, db, dr;\n"
            "            __builtin_memcpy(&da, &ua, 8); __builtin_memcpy(&db, &ub, 8);\n"
            "            volatile double lhs = da, rhs = db, diff = lhs - rhs;\n"
            "            dr = diff; __builtin_memcpy(&r, &dr, 8);\n"
            "        }\n"
            "        if (ma > inf && !(ma & quiet)) r = ma | quiet;\n"
            "        else if (mb > inf && !(mb & quiet)) r = mb | quiet;\n"
            "        else if (ma > inf) r = ma;\n"
            "        else if (mb > inf) r = mb;\n"
            "        else if (ma == inf && ua == ub) r = inf | quiet;\n"
            "        out |= ((unsigned __int128)(r & mag)) << (i * sz);\n"
            "    }\n"
            "    return out;\n"
            "}\n"
            "#endif\n");
      }
      if (func.arm64_neon_helper_mask & kNeonFpUnop.bit) {
        // The NEON FP helper calls __hex_a64_fp_to_int, which is defined below.
        emit_c("static inline uint64_t __hex_a64_fp_to_int(double x, unsigned bits, unsigned sign, unsigned mode);\n");
      }
      if (func.arm64_neon_helper_mask & (kNeonFpBinop.bit | kNeonFpElem.bit | kNeonFpUnop.bit)) {
        // C10-004, test_ir_c_semantics_native.cpp. FMAXNM/FMINNM ignore
        // a lone quiet NaN, but must quiet the first signaling NaN (e.g.
        // 0xFF800011 -> 0xFFC00011) before selecting a numeric operand.
        emit_c("#ifndef HEX_A64_NEON_FP_HELPERS\n");
        neon_definition(kNeonFpBinop,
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
            "            else if (op >= 9u && op <= 12u) {\n"
            "                unsigned a_nan = (ua & 0x7FFFFFFFu) > 0x7F800000u, b_nan = (ub & 0x7FFFFFFFu) > 0x7F800000u;\n"
            "                unsigned max_op = op == 9u || op == 11u;\n"
            "                if (a_nan && !(ua & 0x00400000u)) ur = ua | 0x00400000u;\n"
            "                else if (b_nan && !(ub & 0x00400000u)) ur = ub | 0x00400000u;\n"
            "                else if (a_nan) ur = (op >= 11u && !b_nan) ? ub : ua;\n"
            "                else if (b_nan) ur = op >= 11u ? ua : ub;\n"
            "                else if (fa == 0.0f && fb == 0.0f) ur = max_op ? (ua & ub) : (ua | ub);\n"
            "                else ur = (max_op ? fa > fb : fa < fb) ? ua : ub;\n"
            "            }\n"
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
            "            else if (op >= 9u && op <= 12u) {\n"
            "                unsigned a_nan = (ua & 0x7FFFFFFFFFFFFFFFULL) > 0x7FF0000000000000ULL, b_nan = (ub & 0x7FFFFFFFFFFFFFFFULL) > 0x7FF0000000000000ULL;\n"
            "                unsigned max_op = op == 9u || op == 11u;\n"
            "                if (a_nan && !(ua & 0x0008000000000000ULL)) ur = ua | 0x0008000000000000ULL;\n"
            "                else if (b_nan && !(ub & 0x0008000000000000ULL)) ur = ub | 0x0008000000000000ULL;\n"
            "                else if (a_nan) ur = (op >= 11u && !b_nan) ? ub : ua;\n"
            "                else if (b_nan) ur = op >= 11u ? ua : ub;\n"
            "                else if (fa == 0.0 && fb == 0.0) ur = max_op ? (ua & ub) : (ua | ub);\n"
            "                else ur = (max_op ? fa > fb : fa < fb) ? ua : ub;\n"
            "            }\n"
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
            "}\n");
        neon_definition(kNeonFpElem,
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
            "}\n");
        neon_definition(kNeonFpUnop,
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
            "}\n");
        emit_c("#endif\n");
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
      if (func.arm64_neon_helper_mask & (kNeonWiden.bit | kNeonXtn.bit)) {
        emit_c("#ifndef HEX_A64_NEON_WIDEN\n");
        neon_definition(kNeonWiden,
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
            "}\n");
        neon_definition(kNeonXtn,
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
            "}\n");
        emit_c("#endif\n");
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
      if (func.arm64_neon_helper_mask & (kNeonTbl.bit | kNeonTblStep.bit)) {
        emit_c("#ifndef HEX_A64_NEON_TBL\n");
        neon_definition(kNeonTbl,
            "static inline unsigned __int128 __hex_a64_neon_tbl1(unsigned w, unsigned __int128 tbl, unsigned __int128 idx) {\n"
            "    unsigned __int128 out = 0;\n"
            "    unsigned bytes = w / 8u;\n"
            "    for (unsigned i = 0u; i < bytes; ++i) {\n"
            "        unsigned k = (unsigned)((idx >> (i * 8u)) & 0xFFu);\n"
            "        if (k < 16u) out |= ((tbl >> (k * 8u)) & (unsigned __int128)0xFFu) << (i * 8u);\n"
            "    }\n"
            "    return out;\n"
            "}\n");
        neon_definition(kNeonTblStep,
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
            "}\n");
        emit_c("#endif\n");
      }
      if (func.arm64_neon_helper_mask & (kNeonLd1r.bit | kNeonLdLane.bit | kNeonStLane.bit | kNeonLdStruct.bit | kNeonStStruct.bit)) {
        emit_c("#ifndef HEX_A64_NEON_STRUCT_HELPERS\n");
        neon_definition(kNeonLd1r,
            "static inline unsigned __int128 __hex_neon_ld1r(const void* p, unsigned esize, unsigned lanes) {\n"
            "    uint64_t elem = 0; __builtin_memcpy(&elem, p, esize);\n"
            "    unsigned __int128 out = 0;\n"
            "    for (unsigned i = 0; i < lanes; ++i) out |= ((unsigned __int128)elem) << (i * esize * 8u);\n"
            "    return out;\n"
            "}\n");
        neon_definition(kNeonLdLane,
            "static inline unsigned __int128 __hex_neon_ld_lane(const void* p, unsigned __int128 v, unsigned esize, unsigned lane) {\n"
            "    uint64_t elem = 0; __builtin_memcpy(&elem, p, esize);\n"
            "    unsigned sh = lane * esize * 8u;\n"
            "    unsigned __int128 mask = (esize == 8u) ? (unsigned __int128)0xFFFFFFFFFFFFFFFFULL : (((unsigned __int128)1 << (esize * 8u)) - 1u);\n"
            "    return (v & ~(mask << sh)) | (((unsigned __int128)elem) << sh);\n"
            "}\n");
        neon_definition(kNeonStLane,
            "static inline void __hex_neon_st_lane(void* p, unsigned __int128 v, unsigned esize, unsigned lane) {\n"
            "    uint64_t elem = (uint64_t)(v >> (lane * esize * 8u));\n"
            "    __builtin_memcpy(p, &elem, esize);\n"
            "}\n");
        neon_definition(kNeonLdStruct,
            "static inline unsigned __int128 __hex_neon_ld_struct_reg(const void* p, unsigned k, unsigned r, unsigned esize, unsigned lanes) {\n"
            "    const unsigned char* bp = (const unsigned char*)p;\n"
            "    unsigned __int128 out = 0;\n"
            "    for (unsigned i = 0; i < lanes; ++i) {\n"
            "        uint64_t elem = 0; __builtin_memcpy(&elem, bp + (i * k + r) * esize, esize);\n"
            "        out |= ((unsigned __int128)elem) << (i * esize * 8u);\n"
            "    }\n"
            "    return out;\n"
            "}\n");
        neon_definition(kNeonStStruct,
            "static inline void __hex_neon_st_struct_reg(void* p, unsigned __int128 v, unsigned k, unsigned r, unsigned esize, unsigned lanes) {\n"
            "    unsigned char* bp = (unsigned char*)p;\n"
            "    for (unsigned i = 0; i < lanes; ++i) {\n"
            "        uint64_t elem = (uint64_t)(v >> (i * esize * 8u));\n"
            "        __builtin_memcpy(bp + (i * k + r) * esize, &elem, esize);\n"
            "    }\n"
            "}\n");
        emit_c("#endif\n");
      }
      if (func.arm64_neon_helper_mask & (kNeonTailBits.bit | kNeonTailBinop.bit | kNeonTailUnop.bit | kNeonTailShift.bit)) {
        emit_c("#ifndef HEX_A64_NEON_TAIL_HELPERS\n");
        neon_definition(kNeonTailBits,
            "static inline int64_t __hex_sext_u64(uint64_t v, unsigned bits) {\n"
            "    if (bits >= 64u) return (int64_t)v;\n"
            "    uint64_t m = 1ULL << (bits - 1u);\n"
            "    return (int64_t)((v ^ m) - m);\n"
            "}\n"
            "static inline uint64_t __hex_mask_u64(unsigned bits) {\n"
            "    return (bits >= 64u) ? 0xFFFFFFFFFFFFFFFFULL : ((1ULL << bits) - 1ULL);\n"
            "}\n");
        neon_definition(kNeonTailBinop,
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
            "}\n");
        neon_definition(kNeonTailUnop,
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
            "}\n");
        neon_definition(kNeonTailShift,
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
            "}\n");
        emit_c("#endif\n");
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
      if (func.arm64_fp_to_int_helper) {
        // Value semantics only: FPSR/FPCR exception side effects are not
        // represented by this C backend. Never execute an out-of-range cast.
        emit_c(
            "#ifndef HEX_A64_FP_TO_INT_VALUE\n"
            "#define HEX_A64_FP_TO_INT_VALUE HEX_A64_FP_TO_INT_VALUE\n"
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
      var_index.prepare_frame_defs(work_arena_ ? *work_arena_ : arena_);
      call_decls.vars = &var_index;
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
      // Reuse the translation-unit packager's fixed-width alias contract.
      // Do not shadow a user type, external object or call target. Headerless
      // snippets use the embedding application's type environment.
      // #10308 / test_ir_large_function_native: spelling 8,000 raw
      // byte-safe loads/stores as nested memcpy/memmove exhausted the fixed
      // output arena. Emit 8-byte memmoves for same-width raw transfers,
      // without dereferencing a misaligned pointer or overlapping scalar
      // assignments. Frame/qualifiers/pointer slots keep their own paths.
      const bool repeated_words = call_decls.raw_word_candidates >= CallExternSet::kCompactWordMin &&
                                  !call_decls.uses_frame && !func.arm64_frame_steps && !func.resume_sites;
      if (((opts_.emit_stdint_header && call_decls.uses_word_access) || repeated_words) &&
          !call_decls.alias_conflict &&
          func.name != kAliasWord &&
          !func_declares_name(func, kAliasWord)) {
        uint32_t budget = call_decls.alias_type_budget;
        bool conflict = word_type_conflict(func.ret_type, budget);
        for (uint32_t i = 0; func.locals && i < func.local_count; ++i)
          conflict |= word_type_conflict(func.locals[i].type, budget);
        for (uint32_t i = 0; func.params && i < func.param_count; ++i)
          conflict |= word_type_conflict(func.params[i].type, budget);
        if (!conflict) {
          compact_words_ = repeated_words;
          if (opts_.emit_stdint_header) {
            word_alias_ = kAliasWord;
            emit_c("typedef uint64_t __attribute__((aligned(1), may_alias)) __hex_alias_u64;\n");
          }
        }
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
      // REG-FP-REDUCTION-VIEWS (test_fp_reduction_views). Neither interface
      // establishes a prototype for callers. Keep the unresolved prefix on
      // both declarations and expose the two views of one body.
      if (opts_.reduction_display_width) {
        // REG-DECLARED-FP-EFFECTS (test_fp_reduction_views). Ordered
        // arithmetic is shared. Only an unresolved return has two views.
        if (opts_.ambiguous_return) reduction_value_ = private_name("hex_fp_result");
        // REG-FP-REDUCTION-VIEWS. FADD is commutative for finite operands
        // but swapping 0x7fc00202 and 0x7fc00101 changes the NaN payload.
        // Keep the machine's operand order, including inside an add tree.
        // Constant 0/0 otherwise loses FE_INVALID under Clang -O2.
        const bool single = opts_.reduction_display_width == 32u;
        auto ordered = [&](hex::StringView prefix, const char* opcode, char symbol) {
          const auto name = private_name(prefix, emitted_name);
          emit_c(single ? "static inline float " : "static inline double ");
          emit_sv(name);
          emit_c(single ? "(float a, float b) {\n" : "(double a, double b) {\n");
          emit_c("#if defined(__aarch64__)\n");
          emit_c(single ? "    float r;\n" : "    double r;\n");
          emit_c("    __asm__ volatile(\""); emit_c(opcode);
          emit_c(single ? " %s0, %s1, %s2\"" : " %d0, %d1, %d2\"");
          emit_c(" : \"=w\"(r) : \"w\"(a), \"w\"(b));\n"
                 "    return r;\n#else\n");
          emit_c(single ? "    volatile float " : "    volatile double ");
          emit_c(opts_.ambiguous_return ? "x = a, y = b;\n    return x " : "x = a, y = b, r = x ");
          emit_ch(symbol);
          emit_c(opts_.ambiguous_return ? " y;" : " y;\n    return r;");
          emit_c(" /* Host NaN priority is target-specific. */\n#endif\n}\n");
          return name;
        };
        // REG-FP-REDUCTION-VIEWS. Folding (float)-16777217 would drop
        // FE_INEXACT. The SSA guard requires an unscaled signed W input.
        reduction_cvt_ = private_name("hex_ordered_scvtf_", emitted_name);
        emit_c(single ? "static inline float " : "static inline double ");
        emit_sv(reduction_cvt_);
        emit_c("(int32_t a) {\n#if defined(__aarch64__)\n");
        emit_c(single ? "    float r;\n" : "    double r;\n");
        emit_c(single ? "    __asm__ volatile(\"scvtf %s0, %w1\"" :
                        "    __asm__ volatile(\"scvtf %d0, %w1\"");
        emit_c(" : \"=w\"(r) : \"r\"(a));\n    return r;\n#else\n    volatile int32_t x = a;\n");
        // REG-DECLARED-FP-EFFECTS (test_fp_reduction_views). A discarded
        // SCVTF S31,W0 of 16777217 must still raise FE_INEXACT. Protect
        // the conversion itself in the host fallback, even at -O2.
        if (opts_.ambiguous_return) emit_c(single ? "    return (float)x;\n" : "    return (double)x;\n");
        else emit_c(single ? "    volatile float r = (float)x;\n    return r;\n"
                           : "    volatile double r = (double)x;\n    return r;\n");
        emit_c("#endif\n}\n");
        reduction_add_ = ordered("hex_ordered_fadd_", "fadd", '+');
        reduction_sub_ = ordered("hex_ordered_fsub_", "fsub", '-');
        reduction_div_ = ordered("hex_ordered_fdiv_", "fdiv", '/');
        if (!opts_.ambiguous_return) reduction_mul_ = ordered("hex_ordered_fmul_", "fmul", '*');
      }
      if (!reduction_value_.empty()) {
        emit_c("/* Select HEX_A64_RETURN_FP or HEX_A64_RETURN_X0 to export a result. */\n"
               "#if defined(HEX_A64_RETURN_FP) && defined(HEX_A64_RETURN_X0)\n"
               "#error Select only one return bank\n#endif\n"
               "#ifdef HEX_A64_RETURN_X0\n");
      }
      if (opts_.ambiguous_return) emit_c("/* unresolved GP/FP return */ ");
      const bool entry_stub = call_decls.needs_entry_stub() || func.arm64_stack_saved_gp ||
                              func.arm64_stack_saved_fp || func.resume_sites;
      if (func.arm64_hfa_prefix || entry_stub)
        body_name_ = private_name("hex_body_", emitted_name);
      if (func.resume_sites && (!entry_stub ||
          !(func.resume_general ? plan_resumes_general(func) : plan_resumes(func)))) {
        declaration_conflict_ = true;
        return;
      }
      if (entry_stub && func.resume_sites) {
        resume_pc_ = private_name("hex_resume_pc");
        resume_gp0_ = private_name("hex_entry_gp0");
        resume_tmp_ = private_name("hex_rtmp");
        frame_out_ = private_name("hex_bank");
      } else if (entry_stub) {
        entry_x8_ = private_name("hex_entry_x8");
        entry_x20_ = private_name("hex_entry_x20");
        if (func.arm64_frame_bytes) {
          frame_out_ = private_name("hex_frame_out");
          if (func.arm64_frame_carry_count) frame_carry_ = private_name("hex_carry");
        }
      }
      const uint32_t saved_count = __builtin_popcount(func.arm64_stack_saved_gp) +
                                   __builtin_popcount(func.arm64_stack_saved_fp);
      auto signature = [&](bool body, bool fp_view = false) {
        if (fp_view) emit_c(opts_.reduction_display_width == 32u ? "float" : "double");
        else if (body && func.arm64_frame_bytes) emit_c("void");
        else emit_type(func.ret_type);
        emit_ch(' ');
        emit_sv(body ? body_name_ : emitted_name);
        emit_ch('(');
        const uint32_t count = (entry_stub && func.param_count >= saved_count)
                                   ? (func.param_count - saved_count)
                                   : func.param_count;
        if (count == 0u || !func.params) {
          if (!body || !entry_stub) emit_c("void");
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
          if (count > 0u && func.params) emit_c(", ");
          emit_c("void *");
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
            if (func.arm64_frame_carry_count) {
              emit_c(", uint64_t *");
              emit_sv(frame_carry_);
            }
          } else if (func.arm64_guard_frame_bytes) emit_c(", unsigned char *stack_frame");
          else if (func.arm64_caller_stack_in_sp) emit_c(", const unsigned char *in_sp");
        }
      };
      if (func.arm64_hfa_prefix) {
        // No shorter public prototype: only the private implementation
        // returns a statically known prefix of the register result.
        if (entry_stub) { declaration_conflict_ = true; return; }
        emit_hfa_entry(func, emitted_name);
        emit_c("__attribute__((__used__, __noinline__)) static ");
      }
      // #10016, test_opaque_terminal_result. An X0 declaration would
      // misdescribe possible vector and aggregate returns to a C caller.
      if (!opts_.forward_opaque_result && !opts_.forward_joined_result) signature(func.arm64_hfa_prefix != 0u);
      if (entry_stub) {
        if (!opts_.forward_opaque_result && !opts_.forward_joined_result) emit_c(");\n");
        if (func.arm64_frame_steps > 1u) {
          step_base_name_ = private_name("hex_step_", emitted_name);
          for (uint32_t k = 1u; k < func.arm64_frame_steps; ++k) {
            emit_c("__attribute__((__used__, __noinline__)) static void ");
            emit_step_name(k);
            emit_c("(unsigned char *stack_frame, hex_frame_call *");
            emit_sv(frame_out_);
            if (func.arm64_frame_carry_count) {
              emit_c(", uint64_t *");
              emit_sv(frame_carry_);
            }
            emit_c(");\n");
          }
        } else if (func.arm64_frame_epilogue) {
          epilogue_name_ = private_name("hex_epilogue_", emitted_name);
          epilogue_x0_name_ = private_name("hex_call_x0");
          emit_c("__attribute__((__used__, __noinline__)) static ");
          emit_type(func.ret_type);
          emit_ch(' ');
          emit_sv(epilogue_name_);
          emit_c("(uint64_t ");
          emit_sv(epilogue_x0_name_);
          emit_c(", unsigned char *stack_frame);\n");
        }
        if (func.resume_sites) {
          if (func.resume_general) emit_resume_entry_general(func, emitted_name);
          else emit_resume_entry(func, emitted_name);
        } else emit_stack_entry(func, emitted_name);
        emit_c("__attribute__((__used__, __noinline__)) static ");
        if (func.resume_sites) {
          emit_type(func.ret_type); emit_ch(' '); emit_sv(body_name_);
          emit_c("(uint64_t *"); emit_sv(frame_out_); emit_c(", unsigned char *stack_frame, uint64_t ");
          emit_sv(resume_pc_);
          if (!func.resume_general && !func.resume_x8_general) {
            emit_c(", uint64_t "); emit_sv(resume_gp0_);
          }
        } else signature(true);
      }
      if (!reduction_value_.empty()) {
        emit_c(")\n#else\n#ifndef HEX_A64_RETURN_FP\n"
               "#pragma message(\"Unresolved GP/FP return. Using a file-local FP projection.\")\n"
               "static\n#endif\n/* unresolved GP/FP return */ ");
        signature(false, true);
        emit_c(")\n#endif\n{\n");
        emit_indent(1u);
        emit_c(opts_.reduction_display_width == 32u ? "volatile float " : "volatile double ");
        emit_sv(reduction_value_);
        emit_c(";\n");
      } else emit_c(")\n{\n");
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
    auto emit_step_locals = [&]() {
      bool any = false;
      if (opts_.emit_decls_at_top && func.local_count > 0u && func.locals) {
        // #10016: in resume_x8_general, visible params (e.g. hex_vec128_t a1_q) are
        // declared in emit_resume_locals() after emit_step_locals(). Defer pure local
        // initializers until after switch(hex_resume_pc) so initial entry reads the
        // initialized param and resumes jump past them.
        const bool defer_init = func.resume_sites && func.resume_x8_general;
        for (uint32_t i = 0u; i < func.local_count; ++i) {
          // REG-SSA-LOCALS (test_c_printer_native): group e.g. phi_1,
          // phi_2 in large lists. Each source PC still maps to the row.
          // Pointers, arrays and initialized declarations need own declarators.
          if (opts_.group_scalar_locals && func.local_count >= 12u && !defer_init) {
            const auto& first = func.locals[i];
            uint32_t end = i;
            size_t width = 0;
            while (end < func.local_count && end - i < 5u) {
              const auto& d = func.locals[end];
              const auto& t = d.type;
              if (d.init || !d.comment.empty() || t.is_const || !t.custom_name.empty() ||
                  t.ptr_depth || t.kind != first.type.kind || t.width_bits != first.type.width_bits ||
                  (t.kind != CTYPE_INT && t.kind != CTYPE_UINT && t.kind != CTYPE_FLOAT) ||
                  width + d.name.size() > 64u) break;
              width += d.name.size() + 2u;
              ++end;
            }
            if (end - i > 1u) {
              emit_indent(body_indent);
              emit_type(first.type);
              emit_ch(' ');
              for (uint32_t j = i; j < end; ++j) {
                record_line(func.locals[j].source_addr, func.locals[j].source_block);
                if (j != i) emit_c(", ");
                emit_sv(func.locals[j].name);
              }
              emit_c(";\n");
              i = end - 1u;
              any = true;
              continue;
            }
          }
          if (defer_init && func.locals[i].init) {
            CDecl d = func.locals[i];
            d.init = nullptr;
            emit_decl(d, body_indent);
          } else {
            emit_decl(func.locals[i], body_indent);
          }
          any = true;
        }
      }
      return any;
    };
    if (emit_step_locals()) emitted_decls = true;
    if (func.resume_sites) {
      if (func.resume_general) emit_resume_locals_general(func);
      else emit_resume_locals(func);
    }

    const bool has_body_stmts =
        func.body && (func.body->kind != CSTMT_BLOCK || func.body->stmt_count > 0u);
    if (emitted_decls && has_body_stmts) {
      emit_ch('\n');
    }

    if (func.arm64_frame_steps > 1u && opts_.emit_function_header) {
      auto extract_frame_call = [&](const CStmt* s, const CExpr*& out_lhs) -> const CExpr* {
        out_lhs = nullptr;
        if (!s) return nullptr;
        const CExpr* e = nullptr;
        if (s->kind == CSTMT_ASSIGN && s->assign_op == CASSIGN_EQ && s->rhs) {
          out_lhs = s->expr;
          e = s->rhs;
        } else if (s->kind == CSTMT_EXPR && s->expr) {
          e = s->expr;
          if (e->kind == CEXPR_ASSIGN && static_cast<CAssignOp>(e->op) == CASSIGN_EQ && e->rhs) {
            out_lhs = e->lhs;
            e = e->rhs;
          }
        }
        if (e && e->kind == CEXPR_CAST && e->lhs) e = e->lhs;
        if (e && e->kind == CEXPR_CALL && e->outgoing_stack_bytes == func.arm64_frame_bytes &&
            ((e->flags & kCExprFlagFrameStep) || (e->call_sig && e->call_sig->x8_vector_inout)))
          return e;
        return nullptr;
      };
      auto emit_carry_store = [&](uint32_t c) {
        emit_indent(body_indent);
        emit_sv(frame_carry_);
        emit_c("[");
        emit_u64_dec(func.arm64_frame_carries[c].slot_idx);
        emit_c("] = (uint64_t)(");
        emit_sv(func.arm64_frame_carries[c].var_name);
        emit_c(");\n");
      };
      for (uint32_t c = 0u; c < func.arm64_frame_carry_count; ++c) {
        if (func.arm64_frame_carries[c].is_param) emit_carry_store(c);
      }
      uint32_t step = 0u;
      for_each_printed_body_stmt(func.body, [&](const CStmt* stmt, bool last) {
        if (step >= func.arm64_frame_steps) {
          if (stmt && stmt->kind == CSTMT_RETURN) return true;
          declaration_conflict_ = true;
          return false;
        }
        const CExpr* lhs = nullptr;
        const CExpr* fcall = extract_frame_call(stmt, lhs);
        if (fcall) {
          record_line(stmt->source_addr, stmt->source_block);
          emit_indent(body_indent);
          if (fcall->flags & kCExprFlagFrameStep) emit_frame_step_arguments(fcall, body_indent, 1u);
          else emit_frame_arguments(fcall, body_indent, 1u);
          emit_c(";\n}\n");
          ++step;
          if (step < func.arm64_frame_steps) {
            emit_c("__attribute__((__used__, __noinline__)) static void ");
            emit_step_name(step);
            emit_c("(unsigned char *stack_frame, hex_frame_call *");
            emit_sv(frame_out_);
            if (func.arm64_frame_carry_count) {
              emit_c(", uint64_t *");
              emit_sv(frame_carry_);
            }
            emit_c(")\n{\n");
            bool had_p = false;
            for (uint32_t c = 0u; c < func.arm64_frame_carry_count; ++c) {
              const auto& fc = func.arm64_frame_carries[c];
              if (!fc.is_param || step > fc.last_use_step) continue;
              emit_indent(body_indent);
              emit_type(fc.type);
              emit_ch(' ');
              emit_sv(fc.var_name);
              emit_c(" = (");
              emit_type(fc.type);
              emit_c(")");
              emit_sv(frame_carry_);
              emit_c("[");
              emit_u64_dec(fc.slot_idx);
              emit_c("];\n");
              had_p = true;
            }
            const bool had_l = emit_step_locals();
            if (had_p || had_l) emit_ch('\n');
            for (uint32_t c = 0u; c < func.arm64_frame_carry_count; ++c) {
              const auto& fc = func.arm64_frame_carries[c];
              if (fc.is_param || fc.def_step >= step || step > fc.last_use_step) continue;
              emit_indent(body_indent);
              emit_sv(fc.var_name);
              emit_c(" = (");
              emit_type(fc.type);
              emit_c(")");
              emit_sv(frame_carry_);
              emit_c("[");
              emit_u64_dec(fc.slot_idx);
              emit_c("];\n");
            }
            if (lhs) {
              uint32_t gp_tuple_n = 0u;
              if (lhs->type.kind == CTYPE_CUSTOM && lhs->type.ptr_depth == 0u) {
                if (lhs->type.custom_name == hex::StringView("hex_ret_gp2_t", 13u)) gp_tuple_n = 2u;
                else if (lhs->type.custom_name == hex::StringView("hex_ret_gp3_t", 13u)) gp_tuple_n = 3u;
                else if (lhs->type.custom_name == hex::StringView("hex_ret_gp4_t", 13u)) gp_tuple_n = 4u;
              }
              if (gp_tuple_n > 0u) {
                for (uint32_t gi = 0u; gi < gp_tuple_n; ++gi) {
                  emit_indent(body_indent);
                  emit_expr(lhs, 1u);
                  emit_c(".r");
                  emit_u64_dec(gi);
                  emit_c(" = ");
                  emit_sv(frame_out_);
                  emit_c("->gp[");
                  emit_u64_dec(gi);
                  emit_c("];\n");
                }
              } else {
                emit_indent(body_indent);
                emit_expr(lhs, 1u);
                emit_c(" = (");
                emit_type(lhs->type);
                emit_c(")");
                emit_sv(frame_out_);
                emit_c("->gp[0];\n");
                if (lhs->kind == CEXPR_VAR) {
                  for (uint32_t c = 0u; c < func.arm64_frame_carry_count; ++c) {
                    const auto& fc = func.arm64_frame_carries[c];
                    if (!fc.is_param && fc.def_step == step && fc.var_name == lhs->text) {
                      emit_carry_store(c);
                    }
                  }
                }
              }
            }
          }
          return !oom_ && !truncated_;
        }
        emit_stmt(stmt, body_indent, 0u, last);
        if (func.arm64_frame_carry_count && stmt) {
          const CExpr* assigned = nullptr;
          if (stmt->kind == CSTMT_ASSIGN && stmt->assign_op == CASSIGN_EQ) assigned = stmt->expr;
          else if (stmt->kind == CSTMT_EXPR && stmt->expr && stmt->expr->kind == CEXPR_ASSIGN &&
                   static_cast<CAssignOp>(stmt->expr->op) == CASSIGN_EQ) assigned = stmt->expr->lhs;
          if (assigned && assigned->kind == CEXPR_VAR) {
            for (uint32_t c = 0u; c < func.arm64_frame_carry_count; ++c) {
              const auto& fc = func.arm64_frame_carries[c];
              if (!fc.is_param && fc.def_step == step && fc.var_name == assigned->text) {
                emit_carry_store(c);
              }
            }
          }
        }
        return !oom_ && !truncated_;
      });
      if (step != func.arm64_frame_steps) declaration_conflict_ = true;
    } else if (func.arm64_frame_epilogue && opts_.emit_function_header) {
      auto extract_epilogue_call = [&](const CStmt* s, const CExpr*& out_lhs) -> const CExpr* {
        out_lhs = nullptr;
        if (!s) return nullptr;
        const CExpr* e = nullptr;
        if (s->kind == CSTMT_ASSIGN && s->assign_op == CASSIGN_EQ && s->rhs) {
          out_lhs = s->expr;
          e = s->rhs;
        } else if (s->kind == CSTMT_EXPR && s->expr) {
          e = s->expr;
          if (e->kind == CEXPR_ASSIGN && static_cast<CAssignOp>(e->op) == CASSIGN_EQ && e->rhs) {
            out_lhs = e->lhs;
            e = e->rhs;
          }
        }
        if (e && e->kind == CEXPR_CALL && e->outgoing_stack_bytes == func.arm64_frame_bytes &&
            e->call_sig && e->call_sig->x8_vector_inout)
          return e;
        return nullptr;
      };
      bool split_done = false;
      for_each_printed_body_stmt(func.body, [&](const CStmt* stmt, bool last) {
        const CExpr* lhs = nullptr;
        const CExpr* fcall = extract_epilogue_call(stmt, lhs);
        if (fcall) {
          if (split_done) {
            declaration_conflict_ = true;
            return false;
          }
          record_line(stmt->source_addr, stmt->source_block);
          emit_indent(body_indent);
          emit_frame_arguments(fcall, body_indent, 1u);
          emit_c(";\n}\n");
          emit_c("__attribute__((__used__, __noinline__)) static ");
          emit_type(func.ret_type);
          emit_ch(' ');
          emit_sv(epilogue_name_);
          emit_c("(uint64_t ");
          emit_sv(epilogue_x0_name_);
          emit_c(", unsigned char *stack_frame)\n{\n");
          const bool had_l = emit_step_locals();
          if (had_l) emit_ch('\n');
          if (lhs) {
            emit_indent(body_indent);
            emit_expr(lhs, 1u);
            emit_c(" = (");
            emit_type(lhs->type);
            emit_c(")");
            emit_sv(epilogue_x0_name_);
            emit_c(";\n");
          } else {
            emit_indent(body_indent);
            emit_c("(void)");
            emit_sv(epilogue_x0_name_);
            emit_c(";\n");
          }
          split_done = true;
          return !oom_ && !truncated_;
        }
        emit_stmt(stmt, body_indent, 0u, last);
        return !oom_ && !truncated_;
      });
      if (!split_done) declaration_conflict_ = true;
      emit_c("}\n");
    } else {
      for_each_printed_body_stmt(func.body, [&](const CStmt* stmt, bool last) {
        emit_stmt(stmt, body_indent, 0u, last);
        return !oom_ && !truncated_;
      });
      if ((func.resume_error_slot || func.resume_error_carrier_slot || func.resume_physical_error) &&
          resume_error_reads_ != (func.resume_test_count ? func.resume_test_count :
              ((func.resume_odd_error_frame || func.resume_outgoing_error || func.resume_allocated_error) ? 0u :
               (func.resume_dual_error ? 2u : 1u))))
        declaration_conflict_ = true;
      if (func.resume_sites && func.resume_general && resume_emit_seq_ != resume_emit_total_) {
        declaration_conflict_ = true;
      }

      if (opts_.emit_function_header) {
        emit_c("}\n");
      }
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
    for (const CBridgeOverrideNode* ov = func.arm64_bridge_overrides; ov; ov = ov->next) {
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (ov->vec_mask & (1u << r)) collect_unk_expr(set, unk_guard, func, ov->vec_exprs[r], 0u, allow_unk, allow_g);
        if (ov->gp_mask & (1u << r)) collect_unk_expr(set, unk_guard, func, ov->gp_exprs[r], 0u, allow_unk, allow_g);
      }
    }
    for (uint32_t i = 0u; i < set.count; ++i) {
      emit_c("extern unsigned char ");
      emit_sv(set.names[i]);
      emit_c("[];\n");
    }
  }

  bool needs_indirect_x8_cast(const CExpr* e) const {
    if (!call_decls_ || !e || e->kind != CEXPR_CALL || e->lhs || e->text.empty() ||
        !is_direct_indirect_x8_sig(e->call_sig)) return false;
    for (uint32_t i = 0u; i < call_decls_->count; ++i) {
      if (call_decls_->names[i] == e->text) return call_decls_->indirect_x8_cast[i];
    }
    return false;
  }

  // The declaration emitted for a direct callee, or false when none was
  // emitted (no header, a reserved name, or a non-cast signature conflict).
  bool declared_call_type(const CExpr* e, CType* out) const {
    if (!call_decls_ || !e || e->kind != CEXPR_CALL || e->lhs || e->text.empty()) return false;
    if (needs_indirect_x8_cast(e)) return false;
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
    if (needs_indirect_x8_cast(e)) {
      *out = e->call_sig->ret_type;
      return true;
    }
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

  // #10308 / REG-NEON-SCALAR-COPY. memcpy from a float into malloc
  // storage establishes float effective type (C11 6.5p6). A later
  // integer access would then be undefined. Snapshot the local FP
  // representation, but write the guest as independently computed octets
  // through character lvalues, not a typed object copied as an array.
  void emit_scalar_store_prelude(bool wide) {
    emit_c(wide ? "#ifndef HEX_A64_STORE_D\n#define HEX_A64_STORE_D\n#define __hex_a64_store_d(p, v) "
                : "#ifndef HEX_A64_STORE_S\n#define HEX_A64_STORE_S\n#define __hex_a64_store_s(p, v) ");
    emit_c("__extension__ ({ __auto_type __hex_args = (struct { unsigned char *out; ");
    emit_c(wide ? "double" : "float");
    emit_c(" value; }){(unsigned char *)(p), (v)}; ");
    emit_c(wide ? "uint64_t" : "uint32_t");
    emit_c(" __hex_bits; __builtin_memcpy(&__hex_bits, &__hex_args.value, sizeof(__hex_bits)); "
           "for (unsigned __hex_i = 0; __hex_i < sizeof(__hex_bits); ++__hex_i) "
           "__hex_args.out[__hex_i] = (unsigned char)(__hex_bits >> (8u * "
           "(__BYTE_ORDER__ == __ORDER_BIG_ENDIAN__ ? sizeof(__hex_bits) - 1u - __hex_i : __hex_i))); "
           "(void)0; })\n#endif\n");
  }

  CType word_access_pointer(const CExpr* e, const CExpr* base) const {
    if (word_alias_.empty() || !raw_word_access(e, var_decl_index_)) return {};
    // A foreign struct member or external declaration can have qualifiers
    // absent from the inferred CType. Only known local declarations qualify.
    CType p{};
    if (base && base->kind == CEXPR_VAR) {
      if (!var_decl_index_ || !var_decl_index_->find(base->text, &p)) return {};
    } else if (base && ((base->kind == CEXPR_FIELD && (base->flags & kCExprFlagFrameMember)) ||
                        base->kind == CEXPR_CAST)) {
      p = base->type;
    } else return {};
    if (p.kind != CTYPE_UINT || p.width_bits != 64u || p.ptr_depth != 1u || !p.custom_name.empty()) return {};
    return p;
  }

  // A mutation yields the same word value but must still operate on the
  // original storage. Recognize only the alias path used for that lvalue.
  bool alias_word_lvalue(const CExpr* e, uint32_t depth) const {
    if (!e || byte_frame_address(e)) return false;
    const auto* base = e->kind == CEXPR_INDEX ? unwrap_base_cast(e->lhs, depth + 1u) :
                       e->kind == CEXPR_DEREF ? unwrap_cast(e->lhs, depth + 1u) : nullptr;
    return base && word_access_pointer(e, base).is_known();
  }

  void emit_word_access_cast(const CExpr* e, const CType& p) {
    if (!p.is_known()) return;
    if (e->kind == CEXPR_INDEX) emit_c("(*");
    emit_c(p.is_const ? "(const " : "(");
    emit_sv(word_alias_); emit_c("*)");
    if (e->kind == CEXPR_INDEX) emit_ch('&');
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
    CType src = printed_type(rhs);
    // REG-NOT-ADDRESS (test_complement_address, corpus v1 #4606): uses of
    // v562 as a pointer do not change the type of ~(uint64_t)v553. Recover
    // the integer type before applying the existing LP64 assignment rule.
    if (rhs && rhs->kind == CEXPR_UNARY && rhs->op == CUN_BIT_NOT &&
        is_data_ptr(dst) && is_data_ptr(src)) {
      const CType actual = exact_emitted_c_type(rhs, depth);
      if (is_gp_int(actual) && actual.width_bits == 64u) src = actual;
    }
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
        (reload != UINT32_MAX && (reload % 8u || reload > bytes - 24u)) ||
        (func.arm64_frame_mask_bool && (reload != UINT32_MAX || !func.arm64_frame_tail.empty()))) {
      declaration_conflict_ = true;
      return;
    }
    const uint32_t carry_cnt = func.arm64_frame_carry_slots;
    const uint32_t carry_bytes = carry_cnt ? ((carry_cnt * 8u + 15u) & ~15u) : 0u;
    const uint32_t args = ((carry_cnt ? 40u : 32u) + 8u * count + 15u) & ~15u;
    const uint32_t scratch = args + 208u + carry_bytes;  // target + X8, X0..X7, Q0..Q7 (+ carry).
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
    emit_c("]");
    if (carry_cnt) {
      emit_c("\\nadd x11, x10, #208\\nstr x11, [sp, #");
      emit_u64_dec(32u + count * 8u);
      emit_c("]");
    }
    emit_c("\\nadd x29, x9, #");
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
        "ldp q4, q5, [x9, #144]\nldp q6, q7, [x9, #176]\n")entry");
    for (uint32_t c = 0u; c < carry_cnt; ++c) {
      emit_c("        \"ldr x");
      emit_u64_dec(func.arm64_frame_carry_slot_regs[c]);
      emit_c(", [x9, #");
      emit_u64_dec(208u + c * 8u);
      emit_c("]\\n\"\n");
    }
    auto emit_skip_branch = [&](uint32_t next_step) {
      if (!func.arm64_frame_skip_begin || next_step != func.arm64_frame_skip_begin) return;
      for (uint32_t c = 0u; c < func.arm64_frame_carry_count; ++c) {
        const auto& fc = func.arm64_frame_carries[c];
        if (fc.is_call_ret && fc.def_step == func.arm64_frame_skip_begin) {
          emit_c("        \"mov x");
          emit_u64_dec(fc.phys_reg);
          emit_c(", x0\\n\"\n");
        }
      }
      emit_c(func.arm64_frame_skip_nz ? "        \"cbnz x" : "        \"cbz x");
      emit_u64_dec(func.arm64_frame_skip_cond_reg);
      emit_c(", .L_hex_join_");
      emit_sv(func.name);
      emit_c("\\n\"\n");
    };
    auto emit_skip_label = [&](uint32_t cur_step) {
      if (func.arm64_frame_skip_begin && cur_step == func.arm64_frame_skip_end) {
        emit_c("        \".L_hex_join_");
        emit_sv(func.name);
        emit_c(":\\n\"\n");
      }
    };
    emit_c("        \"add sp, sp, #");
    emit_u64_dec(scratch);
    emit_c("\\nblr x16\\n\"\n");
    emit_skip_branch(1u);
    if (func.arm64_frame_steps > 1u) {
      if (reload != UINT32_MAX || !func.arm64_frame_tail.empty() || step_base_name_.empty()) {
        declaration_conflict_ = true;
        return;
      }
      const uint32_t step_scratch = 208u + carry_bytes;
      for (uint32_t k = 1u; k < func.arm64_frame_steps; ++k) {
        emit_skip_label(k);
        emit_c("        \"mov x9, sp\\nsub sp, sp, #");
        emit_u64_dec(step_scratch);
        emit_c(R"step(\n"
        "str x8, [sp, #8]\n"
        "stp x0, x1, [sp, #16]\nstp x2, x3, [sp, #32]\n"
        "stp x4, x5, [sp, #48]\nstp x6, x7, [sp, #64]\n"
        "stp q0, q1, [sp, #80]\nstp q2, q3, [sp, #112]\n"
        "stp q4, q5, [sp, #144]\nstp q6, q7, [sp, #176]\n")step");
        for (uint32_t c = 0u; c < carry_cnt; ++c) {
          emit_c("        \"str x");
          emit_u64_dec(func.arm64_frame_carry_slot_regs[c]);
          emit_c(", [sp, #");
          emit_u64_dec(208u + c * 8u);
          emit_c("]\\n\"\n");
        }
        emit_c("        \"mov x0, x9\\nmov x1, sp\\n");
        if (carry_cnt) emit_c("add x2, sp, #208\\n");
        emit_c("bl \" HEX_A64_SYMBOL(");
        emit_step_name(k);
        emit_c(R"step() "\n"
        "ldp x16, x8, [sp]\n"
        "ldp x0, x1, [sp, #16]\nldp x2, x3, [sp, #32]\n"
        "ldp x4, x5, [sp, #48]\nldp x6, x7, [sp, #64]\n"
        "ldp q0, q1, [sp, #80]\nldp q2, q3, [sp, #112]\n"
        "ldp q4, q5, [sp, #144]\nldp q6, q7, [sp, #176]\n"
)step");
        if (k + 1u == func.arm64_frame_steps && func.arm64_frame_tail_step) {
          if (carry_cnt) {
            emit_c("        \"add x9, sp, #");
            emit_u64_dec(step_scratch);
            emit_c("\\n\"\n");
            for (uint32_t c = 0u; c < carry_cnt; ++c) {
              emit_c("        \"ldr x");
              emit_u64_dec(func.arm64_frame_carry_slot_regs[c]);
              emit_c(", [x9, #");
              emit_u64_dec(func.arm64_frame_carry_slot_offs[c]);
              emit_c("]\\n\"\n");
            }
          }
          emit_c(R"entry(        "mov sp, x29\n.cfi_def_cfa_register sp\n"
        "ldp x29, x30, [sp], #16\n.cfi_def_cfa_offset 0\n.cfi_restore x29\n.cfi_restore x30\n"
        "br x16\n.cfi_endproc\n");
)entry");
          return;
        }
        for (uint32_t c = 0u; c < carry_cnt; ++c) {
          emit_c("        \"ldr x");
          emit_u64_dec(func.arm64_frame_carry_slot_regs[c]);
          emit_c(", [sp, #");
          emit_u64_dec(208u + c * 8u);
          emit_c("]\\n\"\n");
        }
        emit_c("        \"add sp, sp, #");
        emit_u64_dec(step_scratch);
        emit_c("\\nblr x16\\n\"\n");
        emit_skip_branch(k + 1u);
      }
      emit_skip_label(func.arm64_frame_steps);
    }
    if (reload != UINT32_MAX) {
      emit_c("        \"ldr x0, [sp, #");
      emit_u64_dec(reload);
      emit_c("]\\n\"\n");
    } else if (func.arm64_frame_mask_bool) {
      emit_c("        \"and w0, w0, #1\\n\"\n");
    } else if (func.arm64_frame_epilogue) {
      const bool epilogue_gp2_ret =
          !func.ret_type.ptr_depth && func.ret_type.kind == CTYPE_CUSTOM &&
          func.ret_type.width_bits == 128u &&
          func.ret_type.custom_name == hex::StringView("hex_ret_gp2_t", 13u) &&
          (func.arm64_ret_typedef_mask & kRetTypedefGp2) != 0u;
      const bool epilogue_scalar_gp_ret =
          func.ret_type.kind != CTYPE_VOID &&
          (func.ret_type.ptr_depth > 0u || func.ret_type.kind == CTYPE_PTR ||
           ((func.ret_type.kind == CTYPE_INT || func.ret_type.kind == CTYPE_UINT) &&
            func.ret_type.width_bits <= 64u));
      if (func.arm64_frame_steps > 1u || !func.arm64_frame_tail.empty() || epilogue_name_.empty() ||
          (!epilogue_scalar_gp_ret && !epilogue_gp2_ret)) {
        declaration_conflict_ = true;
        return;
      }
      emit_c("        \"mov x1, sp\\nbl \" HEX_A64_SYMBOL(");
      emit_sv(epilogue_name_);
      emit_c(") \"\\n\"\n");
    }
    if (func.arm64_frame_ret_carry_reg) {
      emit_c("        \"mov x0, x");
      emit_u64_dec(func.arm64_frame_ret_carry_reg);
      emit_c("\\n\"\n");
    }
    for (uint32_t c = 0u; c < carry_cnt; ++c) {
      emit_c("        \"ldr x");
      emit_u64_dec(func.arm64_frame_carry_slot_regs[c]);
      emit_c(", [sp, #");
      emit_u64_dec(func.arm64_frame_carry_slot_offs[c]);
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

  // #10016, test_resumable_frame. The C activation must return before
  // BL: a callee can use all bytes below its SP. Only X19 (entry X0)
  // and X20 (a retained receiver) can outlive the register record.
  // Do a backwards liveness pass on the actual structured body. Loops
  // may perform atomics but cannot suspend. Unknown control flow,
  // nested calls and a third live value are deliberately unsupported.
  bool plan_resumes_x8_general(const CFuncAst& f) {
    resume_use_fp_spills_ = false;
    resume_u128_narrow_ = nullptr;
    constexpr uint32_t kMaxSites = 1024u;
    constexpr uint32_t kMaxVars = 8192u;
    constexpr uint32_t kMaxOccs = 1024u;
    constexpr uint32_t kMaxAstDepth = 256u;
    if (!f.resume_count || f.resume_count > kMaxSites || f.local_count + f.param_count > kMaxVars ||
        f.resume_bytes < 32u || f.resume_bytes > 65520u || f.resume_bytes % 16u ||
        f.resume_pair_count > 5u || f.resume_fp_pair_count > 4u || !opts_.emit_decls_at_top)
      return false;
    uint32_t pro_mask = (3u << 29);
    for (uint32_t p = 0u; p < f.resume_pair_count; ++p) {
      if (f.resume_pair_offs[p] >= f.resume_bytes - 16u) return false;
      const uint32_t fp_neg = (f.resume_bytes - 16u) - f.resume_pair_offs[p];
      if (fp_neg < 16u || fp_neg > 512u || (fp_neg % 8u) != 0u) return false;
      pro_mask |= (1u << f.resume_pairs[p][0]) | (1u << f.resume_pairs[p][1]);
    }
    uint32_t pro_fp_mask = 0u;
    for (uint32_t p = 0u; p < f.resume_fp_pair_count; ++p) {
      const uint8_t a = f.resume_fp_pairs[p][0], b = f.resume_fp_pairs[p][1];
      if (a < 8u || a > 15u || b < 8u || b > 15u || a == b) return false;
      if (f.resume_fp_pair_offs[p] >= f.resume_bytes - 16u) return false;
      const uint32_t fp_neg = (f.resume_bytes - 16u) - f.resume_fp_pair_offs[p];
      if (fp_neg < 16u || fp_neg > 512u || (fp_neg % 8u) != 0u) return false;
      const uint32_t fp_bits = (1u << (a - 8u)) | (1u << (b - 8u));
      if ((pro_fp_mask & fp_bits) != 0u) return false;
      pro_fp_mask |= fp_bits;
    }
    if (f.resume_split_base_save) {
      if (!f.resume_pair_count || f.resume_pair_offs[0] != 32u ||
          f.resume_pairs[0][1] != 21u || f.resume_fp_pair_count != 1u ||
          f.resume_fp_pair_offs[0] != 16u || f.resume_bytes > 256u ||
          f.resume_allocated_error || f.resume_error_carrier_slot) return false;
      for (uint32_t j = 0u; j < f.resume_count; ++j)
        if (f.resume_sites[j].is_tail) return false;
    }
    // #10016, test_resume_swift_error_carrier. X21 is backed by a
    // verified nonvolatile GP, never a fabricated stack offset.
    const uint32_t carrier = f.resume_error_carrier_slot;
    if (f.resume_bank_receiver) {
      if (!carrier || f.resume_test_count < 2u || f.resume_receiver_slot ||
          (pro_mask & (1u << 20u))) return false;
      pro_mask |= 1u << 20u;
    }
    if (f.resume_physical_error && (carrier || f.resume_error_slot || f.resume_count != 2u ||
        !f.resume_receiver_slot || (pro_mask & (1u << 21u)))) return false;
    if (f.resume_allocated_error &&
        (carrier != 12u || f.resume_receiver_slot != 13u || f.resume_pair_count != 1u ||
         f.resume_bytes != 32u || f.resume_pair_offs[0] || f.resume_pairs[0][0] != 19u ||
         f.resume_pairs[0][1] != 20u || f.resume_fp_pair_count || !f.resume_no_caller_stack))
      return false;
    // #10016, test_resume_two_error_checks. X28 is a bank-only
    // placeholder for the padding next to the lone save. Never spill
    // into it or expose the padding as an incoming register.
    // #10016, test_resume_mixed_receiver. The first two bank lanes
    // hold entry/current X21. The real frame saves D8 followed by X28.
    if (f.resume_mixed_receiver) {
      if (carrier || f.resume_error_slot || f.resume_receiver_slot < 14u ||
          f.resume_fp_pair_count || f.resume_pair_count < 3u || f.resume_pair_offs[0] < 96u ||
          f.resume_pairs[0][0] != 28u || f.resume_pairs[0][1] != 21u ||
          f.resume_bytes - 16u - f.resume_pair_offs[0] > 256u) return false;
      uint32_t reloads = 0u;
      for (uint32_t i = 0u; i < f.resume_count; ++i) {
        if (f.resume_sites[i].is_tail || f.resume_sites[i].indirect) return false;
        if (f.resume_sites[i].capture_error) ++reloads;
      }
      if (reloads != 1u) return false;
      pro_fp_mask |= 1u;
    }
    if (f.resume_dual_error) {
      if (carrier < 14u || f.resume_receiver_slot < 14u || f.resume_count < 3u ||
          !f.resume_pair_count || f.resume_pairs[0][1] != 28u || f.resume_pair_offs[0] != 16u ||
          (f.arm64_stack_saved_gp & (1u << 28u))) return false;
      uint32_t captures = 0u;
      for (uint32_t i = 0u; i < f.resume_count; ++i)
        if (f.resume_sites[i].capture_error) ++captures;
      if (captures != 2u) return false;
    }
    if (f.resume_odd_error_frame &&
        (carrier < 14u || f.resume_receiver_slot < 14u || f.resume_count != 2u ||
         f.resume_pair_count < 2u || f.resume_pair_offs[0] || f.resume_pairs[0][1] != 28u ||
         !f.resume_no_caller_stack)) return false;
    if (carrier) {
      if (f.resume_error_slot || carrier == f.resume_receiver_slot ||
          carrier < 12u || carrier >= 12u + 2u * f.resume_pair_count ||
          (pro_mask & (1u << 21u))) return false;
      const uint32_t reg = f.resume_pairs[(carrier - 12u) / 2u][carrier % 2u];
      if (reg < 19u || reg > 28u || reg == 20u || reg == 21u) return false;
      bool capture = false;
      for (uint32_t i = 0u; i < f.resume_count; ++i) {
        const auto& site = f.resume_sites[i];
        if (site.is_tail || site.clear_error_slot || site.error_arg_slot ||
            (site.keep_receiver && (!f.resume_receiver_slot || site.receiver_slot)) ||
            (site.temp_x21 && (site.capture_error || f.resume_receiver_slot))) return false;
        if (f.resume_allocated_error && (!site.keep_receiver || site.indirect ||
            (site.capture_error && capture))) return false;
        if (site.publish_error && (reg != 19u || site.indirect || site.capture_error))
          return false;
        if (f.resume_bank_receiver && site.temp_x21) return false;
        capture |= site.capture_error;
      }
      if (!capture) return false;
    }
    // #10016, test_resume_receiver_record. The two unsaved registers
    // are read from the physical bank, never from caller stack slots.
    if (f.resume_record_q_offset) {
      constexpr uint32_t context = (1u << 20u) | (1u << 21u);
      if (f.resume_record_q_offset < 16u || f.resume_record_q_offset > f.resume_bytes - 32u ||
          f.resume_record_q_offset % 16u || f.resume_count != 1u || f.resume_pair_count ||
          f.resume_fp_pair_count || f.resume_error_slot || f.resume_error_carrier_slot ||
          f.resume_receiver_slot || f.resume_no_caller_stack || (f.arm64_stack_saved_gp & context) != context)
        return false;
      pro_mask |= context;
    }
    // #10016, test_resume_outgoing_error. The single saved pair
    // occupies bank[12..13]. X20 is read from a separate snapshot.
    if (f.resume_outgoing_error) {
      if (carrier != 13u || f.resume_pair_count != 1u || f.resume_pairs[0][1] != 19u ||
          f.resume_pairs[0][0] < 22u || f.resume_count != 4u || f.resume_receiver_slot ||
          f.resume_bytes != 32u || f.resume_fp_pair_count || !f.resume_no_caller_stack) return false;
      uint32_t publishers = 0u;
      for (uint32_t i = 0u; i < f.resume_count; ++i) {
        const auto& site = f.resume_sites[i];
        if (site.indirect || site.temp_x21) return false;
        if (site.capture_error) {
          if (!site.gp_arg_count) return false;
          ++publishers;
        }
      }
      if (publishers != 1u) return false;
      pro_mask |= 1u << 20u;
    }
    if ((f.arm64_stack_saved_gp & ~pro_mask) || (f.arm64_stack_saved_fp & ~pro_fp_mask)) return false;
    const uint32_t gp_count = static_cast<uint32_t>(__builtin_popcount(f.arm64_stack_saved_gp));
    const uint32_t fp_count = static_cast<uint32_t>(__builtin_popcount(f.arm64_stack_saved_fp));
    if (f.param_count < gp_count + fp_count) return false;
    const uint32_t vis = f.param_count - gp_count - fp_count;
    auto is_fp_scalar = [&](const CType& t) {
      return !t.ptr_depth && t.kind == CTYPE_FLOAT && (t.width_bits == 32u || t.width_bits == 64u);
    };
    auto is_spillable = [&](const CType& t) {
      return is_data_ptr(t) || (is_gp_int(t) && t.width_bits <= 64u) ||
             (!t.ptr_depth && t.kind == CTYPE_BOOL) || is_fp_scalar(t);
    };
    auto is_gp2_ret = [&](const CType& t) {
      return !t.ptr_depth && t.kind == CTYPE_CUSTOM &&
             (t.custom_name == hex::StringView("hex_ret_gp2_t", 13u) ||
              t.custom_name == hex::StringView("hex_ret_gp3_t", 13u) ||
              t.custom_name == hex::StringView("hex_ret_gp4_t", 13u));
    };
    auto is_fp_pair_ret = [&](const CType& t) {
      return !t.ptr_depth && t.kind == CTYPE_CUSTOM &&
             (t.custom_name == hex::StringView("hex_ret_f32x2_t", 15u) ||
              t.custom_name == hex::StringView("hex_ret_f64x2_t", 15u));
    };
    if ((f.ret_type.kind != CTYPE_VOID || f.ret_type.ptr_depth != 0u) && !is_spillable(f.ret_type)) return false;
    uint32_t vis_gp_cnt = 0u, vis_fp_cnt = 0u;
    for (uint32_t j = 0u; j < vis; ++j) {
      const auto& t = f.params[j].type;
      if (f.params[j].name == hex::StringView("in_x8", 5u)) {
        if (!is_data_ptr(t) && (!is_gp_int(t) || t.width_bits > 64u)) return false;
      } else if (is_fp_scalar(t) || is_resume_vec64_type(t) || is_resume_vec128_type(t)) {
        ++vis_fp_cnt;
      } else if (is_spillable(t)) {
        ++vis_gp_cnt;
      } else {
        return false;
      }
    }
    if (vis_gp_cnt > 8u || vis_fp_cnt > 8u) return false;
    for (uint32_t j = vis; j < vis + gp_count; ++j) {
      const auto& t = f.params[j].type;
      if ((!is_gp_int(t) || t.width_bits != 64u) && !is_data_ptr(t)) return false;
    }
    for (uint32_t j = vis + gp_count; j < f.param_count; ++j) {
      const auto& t = f.params[j].type;
      if (t.ptr_depth || t.kind != CTYPE_FLOAT || t.width_bits != 64u) return false;
    }
    // #10016: Allow pure CEXPR_BIT_CAST local initializers of a constant or visible
    // hex_vec128_t parameter (emitted at ir_c_backend.cpp for Q-register parameter aliases).
    // Emission defers these assignments until after switch(hex_resume_pc); liveness still
    // fails closed if a non-spillable (e.g. 128-bit) local is live across any resume call.
    for (uint32_t j = 0u; j < f.local_count; ++j) {
      const CExpr* init = f.locals[j].init;
      if (!init) continue;
      if (init->kind != CEXPR_BIT_CAST || !init->lhs) return false;
      const CExpr* inner = init->lhs;
      bool ok_init = (inner->kind == CEXPR_CONST_INT || inner->kind == CEXPR_CONST_FLOAT);
      if (!ok_init && inner->kind == CEXPR_VAR) {
        for (uint32_t p = 0u; p < vis; ++p) {
          if (inner->text == f.params[p].name && is_resume_vec128_type(f.params[p].type)) {
            ok_init = true;
            break;
          }
        }
      }
      if (!ok_init) return false;
    }
    const uint32_t total_vars = f.param_count + f.local_count;
    const uint32_t live_words = total_vars ? ((total_vars + 63u) >> 6) : 1u;
    hex::Arena& scratch = work_arena_ ? *work_arena_ : arena_;
    // #10016: Arena-backed LiveSet view keeps recursive scan() stack frames small even at
    // kMaxVars = 2048 and kMaxAstDepth = 256 (avoiding 256-byte LiveSet arrays on the stack).
    struct LiveSet {
      uint64_t* w = nullptr;
      uint32_t n = 0u;
      void set(uint32_t i) { w[i >> 6] |= 1ULL << (i & 63u); }
      void clear(uint32_t i) { w[i >> 6] &= ~(1ULL << (i & 63u)); }
      bool test(uint32_t i) const { return (w[i >> 6] & (1ULL << (i & 63u))) != 0ULL; }
      void copy_from(const LiveSet& o) {
        for (uint32_t k = 0u; k < n; ++k) w[k] = o.w[k];
      }
      bool merge(const LiveSet& o) {
        bool ch = false;
        for (uint32_t k = 0u; k < n; ++k) {
          const uint64_t nv = w[k] | o.w[k];
          if (nv != w[k]) { w[k] = nv; ch = true; }
        }
        return ch;
      }
      void zero() { for (uint32_t k = 0u; k < n; ++k) w[k] = 0ULL; }
    };
    auto var_idx = [&](const CExpr* e) -> int32_t {
      if (!e || e->kind != CEXPR_VAR) return -1;
      for (uint32_t j = 0u; j < f.param_count; ++j)
        if (e->text == f.params[j].name) return static_cast<int32_t>(j);
      for (uint32_t j = 0u; j < f.local_count; ++j)
        if (e->text == f.locals[j].name) return static_cast<int32_t>(f.param_count + j);
      return -1;
    };
    // #10016 (4889). Keep small CFGs inline and expand in the scratch
    // arena for large functions. Each label retains its own live set.
    hex::StringView inline_labels[128]{};
    auto* labels = inline_labels;
    uint32_t label_count = 0u;
    bool has_goto_or_label = false;
    auto collect_labels = [&](auto& self, const CStmt* s, uint32_t depth, uint32_t& need_slots) -> bool {
      need_slots = 0u;
      if (!s) return true;
      if (depth > kMaxAstDepth) return false;
      switch (s->kind) {
        case CSTMT_BLOCK:
          for (uint32_t i = 0u; i < s->stmt_count; ++i) {
            uint32_t c = 0u;
            if (!self(self, s->stmts[i], depth + 1u, c)) return false;
            if (c > need_slots) need_slots = c;
          }
          return true;
        case CSTMT_IF: {
          uint32_t a = 0u, b = 0u;
          if (!self(self, s->body, depth + 1u, a) || !self(self, s->else_body, depth + 1u, b))
            return false;
          need_slots = 1u + (a > b ? a : b);
          return true;
        }
        case CSTMT_DO_WHILE: {
          uint32_t c = 0u;
          if (!self(self, s->body, depth + 1u, c)) return false;
          need_slots = 4u + c;
          return true;
        }
        case CSTMT_WHILE: {
          uint32_t c = 0u;
          if (!self(self, s->body, depth + 1u, c)) return false;
          need_slots = 3u + c;
          return true;
        }
        case CSTMT_FOR: {
          if (s->else_body && s->else_body->kind != CSTMT_ASSIGN && s->else_body->kind != CSTMT_EXPR)
            return false;
          uint32_t c = 0u;
          if (!self(self, s->body, depth + 1u, c)) return false;
          need_slots = 4u + c;
          return true;
        }
        case CSTMT_LABEL:
          has_goto_or_label = true;
          if (label_count >= kMaxSites) return false;
          if (label_count == 128u) {
            labels = scratch.alloc<hex::StringView>(kMaxSites);
            if (!labels) return false;
            for (uint32_t i = 0u; i < label_count; ++i) labels[i] = inline_labels[i];
          }
          labels[label_count++] = s->text;
          return self(self, s->body, depth + 1u, need_slots);
        case CSTMT_GOTO:
          has_goto_or_label = true;
          return true;
        default:
          return true;
      }
    };
    uint32_t max_live_slots = 0u;
    if (!collect_labels(collect_labels, f.body, 0u, max_live_slots)) return false;
    const uint32_t pool_slots = max_live_slots + 4u;
    auto* live_pool_mem = hex::arena_alloc_zeroed<uint64_t>(scratch, pool_slots * live_words);
    if (!live_pool_mem) return false;
    uint32_t live_pool_top = 0u;
    struct LiveGuard {
      uint32_t& top;
      uint32_t saved;
      LiveSet set;
      LiveGuard(uint64_t* base, uint32_t words, uint32_t& t)
          : top(t), saved(t), set{base + static_cast<size_t>(t) * words, words} {
        ++top;
      }
      ~LiveGuard() { top = saved; }
    };
    uint64_t* label_live_mem = label_count
        ? hex::arena_alloc_zeroed<uint64_t>(scratch, label_count * live_words)
        : nullptr;
    if (label_count && !label_live_mem) return false;
    auto label_live_at = [&](uint32_t li) -> LiveSet {
      return LiveSet{label_live_mem + static_cast<size_t>(li) * live_words, live_words};
    };
    auto find_label = [&](hex::StringView name) -> int32_t {
      for (uint32_t i = 0u; i < label_count; ++i)
        if (labels[i] == name) return static_cast<int32_t>(i);
      return -1;
    };
    // Identify single-definition locals whose RHS is a pure expression of stack_frame,
    // external symbols (unk_*), and constants so they can be rematerialized after resume
    // without consuming a callee-saved GP spill slot.
    const uint32_t alloc_vars = total_vars ? total_vars : 1u;
    resume_remat_expr_ = hex::arena_alloc_zeroed<const CExpr*>(scratch, alloc_vars);
    auto* def_cnt = hex::arena_alloc_zeroed<uint32_t>(scratch, alloc_vars);
    auto* def_rhs = hex::arena_alloc_zeroed<const CExpr*>(scratch, alloc_vars);
    auto* addr_taken = hex::arena_alloc_zeroed<uint8_t>(scratch, alloc_vars);
    auto* u128_narrow = hex::arena_alloc_zeroed<uint8_t>(scratch, alloc_vars);
    if (!resume_remat_expr_ || !def_cnt || !def_rhs || !addr_taken || !u128_narrow) return false;
    for (uint32_t j = 0u; j < f.local_count; ++j) {
      if (f.locals[j].init) {
        ++def_cnt[f.param_count + j];
        def_rhs[f.param_count + j] = nullptr;
      }
    }
    auto is_pure_remat = [&](auto& self, const CExpr* e, uint32_t depth) -> bool {
      if (!e || depth > 24u) return false;
      switch (e->kind) {
        case CEXPR_CONST_INT:
          return true;
        case CEXPR_VAR:
          return e->text == hex::StringView("stack_frame", 11u) ||
                 (e->text.size() >= 4u && e->text.data()[0] == 'u' && e->text.data()[1] == 'n' &&
                  e->text.data()[2] == 'k' && e->text.data()[3] == '_');
        case CEXPR_CAST:
          return self(self, e->lhs, depth + 1u);
        case CEXPR_BINARY:
          return (e->op == CBIN_ADD || e->op == CBIN_SUB) &&
                 self(self, e->lhs, depth + 1u) && self(self, e->rhs, depth + 1u);
        default:
          return false;
      }
    };
    auto scan_expr_defs = [&](auto& self, const CExpr* e, uint32_t depth) -> void {
      if (!e || depth > kMaxAstDepth) return;
      if (e->kind == CEXPR_ASSIGN) {
        const int32_t vi = var_idx(e->lhs);
        if (vi >= 0) {
          ++def_cnt[vi];
          def_rhs[vi] = nullptr;
          addr_taken[vi] = 1u;
        }
      } else if (e->kind == CEXPR_ADDR_OF) {
        const int32_t vi = var_idx(e->lhs);
        if (vi >= 0) addr_taken[vi] = 1u;
      } else if (e->kind == CEXPR_UNARY) {
        const auto uop = static_cast<CUnaryOp>(e->op);
        if (uop == CUN_PRE_INC || uop == CUN_POST_INC || uop == CUN_PRE_DEC || uop == CUN_POST_DEC) {
          const int32_t vi = var_idx(e->lhs);
          if (vi >= 0) {
            ++def_cnt[vi];
            def_rhs[vi] = nullptr;
            addr_taken[vi] = 1u;
          }
        }
      }
      self(self, e->lhs, depth + 1u);
      self(self, e->rhs, depth + 1u);
      self(self, e->third, depth + 1u);
      for (uint32_t i = 0u; i < e->arg_count; ++i) self(self, e->args[i], depth + 1u);
    };
    auto scan_defs = [&](auto& self, const CStmt* st, uint32_t depth) -> void {
      if (!st || depth > kMaxAstDepth) return;
      switch (st->kind) {
        case CSTMT_BLOCK:
          for (uint32_t i = 0u; i < st->stmt_count; ++i) self(self, st->stmts[i], depth + 1u);
          break;
        case CSTMT_IF:
          scan_expr_defs(scan_expr_defs, st->cond, 0u);
          self(self, st->body, depth + 1u);
          self(self, st->else_body, depth + 1u);
          break;
        case CSTMT_DO_WHILE:
        case CSTMT_WHILE:
          scan_expr_defs(scan_expr_defs, st->cond, 0u);
          self(self, st->body, depth + 1u);
          break;
        case CSTMT_LABEL:
          self(self, st->body, depth + 1u);
          break;
        case CSTMT_FOR:
          self(self, st->else_body, depth + 1u);
          scan_expr_defs(scan_expr_defs, st->cond, 0u);
          scan_expr_defs(scan_expr_defs, st->expr, 0u);
          self(self, st->body, depth + 1u);
          break;
        case CSTMT_ASSIGN: {
          scan_expr_defs(scan_expr_defs, st->expr, 0u);
          scan_expr_defs(scan_expr_defs, st->rhs, 0u);
          const int32_t vi = var_idx(st->expr);
          if (vi >= 0) {
            ++def_cnt[vi];
            if (st->assign_op == CASSIGN_EQ && def_cnt[vi] == 1u &&
                static_cast<uint32_t>(vi) >= f.param_count) {
              def_rhs[vi] = st->rhs;
            } else {
              def_rhs[vi] = nullptr;
            }
          }
          break;
        }
        case CSTMT_EXPR:
        case CSTMT_RETURN:
          scan_expr_defs(scan_expr_defs, st->expr, 0u);
          break;
        default:
          break;
      }
    };
    scan_defs(scan_defs, f.body, 0u);
    for (uint32_t v = f.param_count; v < total_vars; ++v) {
      if (def_cnt[v] == 1u && def_rhs[v] && is_pure_remat(is_pure_remat, def_rhs[v], 0u)) {
        resume_remat_expr_[v] = def_rhs[v];
      }
      const CType& lt = f.locals[v - f.param_count].type;
      if (def_cnt[v] > 0u && !f.locals[v - f.param_count].init && !addr_taken[v] &&
          !lt.ptr_depth && lt.kind == CTYPE_UINT && lt.width_bits == 128u) {
        u128_narrow[v] = 1u;
      }
    }
    // #10016 (R16 Role P, test_r16_agent_p_fixes): Prove which unsigned __int128 locals
    // have upper 64 bits identically zero across all definitions (widening from <=32-bit
    // unsigned/bool, <=32-bit constants, or copies of other proven-narrow u128 locals).
    // Preserves 64-bit widening negative control (r14_p_u128_ncs0_reject) and address-taken vars.
    bool narrow_changed = true;
    for (uint32_t np = 0u; np < 16u && narrow_changed; ++np) {
      narrow_changed = false;
      auto check_u128_defs = [&](auto& self, const CStmt* st, uint32_t depth) -> void {
        if (!st || depth > kMaxAstDepth) return;
        switch (st->kind) {
          case CSTMT_BLOCK:
            for (uint32_t i = 0u; i < st->stmt_count; ++i) self(self, st->stmts[i], depth + 1u);
            break;
          case CSTMT_IF:
            self(self, st->body, depth + 1u);
            self(self, st->else_body, depth + 1u);
            break;
          case CSTMT_DO_WHILE:
          case CSTMT_WHILE:
          case CSTMT_LABEL:
            self(self, st->body, depth + 1u);
            break;
          case CSTMT_FOR:
            self(self, st->else_body, depth + 1u);
            self(self, st->body, depth + 1u);
            break;
          case CSTMT_ASSIGN: {
            const int32_t vi = var_idx(st->expr);
            if (vi >= static_cast<int32_t>(f.param_count) && u128_narrow[vi]) {
              bool ok = false;
              if (st->assign_op == CASSIGN_EQ && !st->resume_write && st->rhs) {
                const CExpr* r = st->rhs;
                for (uint32_t cd = 0u; cd < 8u && r->kind == CEXPR_CAST && r->lhs &&
                     !r->type.ptr_depth && r->type.kind == CTYPE_UINT && r->type.width_bits == 128u &&
                     !r->lhs->type.ptr_depth && r->lhs->type.kind == CTYPE_UINT &&
                     r->lhs->type.width_bits == 128u; ++cd) {
                  r = r->lhs;
                }
                if (r->kind == CEXPR_CAST && r->lhs) {
                  const CType& it = r->lhs->type;
                  if (!it.ptr_depth && ((it.kind == CTYPE_UINT && it.width_bits <= 32u) ||
                                        it.kind == CTYPE_BOOL)) {
                    ok = true;
                  }
                } else if (r->kind == CEXPR_VAR) {
                  const int32_t svi = var_idx(r);
                  if (svi >= static_cast<int32_t>(f.param_count) && u128_narrow[svi]) ok = true;
                } else if (r->kind == CEXPR_CONST_INT && r->int_val <= 0xFFFFFFFFULL) {
                  ok = true;
                }
              }
              if (!ok) {
                u128_narrow[vi] = 0u;
                narrow_changed = true;
              }
            }
            break;
          }
          default:
            break;
        }
      };
      check_u128_defs(check_u128_defs, f.body, 0u);
    }
    if (narrow_changed) {
      for (uint32_t v = 0u; v < total_vars; ++v) u128_narrow[v] = 0u;
    }
    resume_u128_narrow_ = u128_narrow;
    const uint32_t save_bytes =
        (static_cast<uint32_t>(f.resume_pair_count) + static_cast<uint32_t>(f.resume_fp_pair_count) + 1u) * 16u;
    resume_occs_ = hex::arena_alloc_zeroed<ResumeOcc>(scratch, kMaxOccs);
    auto* occ_live_mem = hex::arena_alloc_zeroed<uint64_t>(scratch, kMaxOccs * live_words);
    if (!resume_occs_ || !occ_live_mem) return false;
    auto occ_live_at = [&](uint32_t oi) -> LiveSet {
      return LiveSet{occ_live_mem + static_cast<size_t>(oi) * live_words, live_words};
    };
    resume_occ_count_ = 0u;
    uint64_t seen[16]{};
    uint64_t seen_write_pcs[512]{};
    uint8_t seen_write_tags[512]{};
    uint32_t seen_write_cnt = 0u;
    auto find_or_add_occ = [&](const CStmt* st, uint32_t site_idx) -> int32_t {
      for (uint32_t i = 0u; i < resume_occ_count_; ++i)
        if (resume_occs_[i].stmt == st) return static_cast<int32_t>(i);
      if (resume_occ_count_ >= kMaxOccs) return -1;
      const uint32_t idx = resume_occ_count_++;
      resume_occs_[idx].stmt = st;
      const auto& site = f.resume_sites[site_idx];
      if (f.resume_test_count && site.x20_expr && site.receiver_slot == f.resume_receiver_slot &&
          site.receiver_slot && site.x20_expr->kind == CEXPR_VAR) {
        const int32_t v = var_idx(site.x20_expr);
        if (v >= 0) resume_occs_[idx].receiver_var_plus_one = static_cast<uint16_t>(v + 1);
      }
      return static_cast<int32_t>(idx);
    };
    bool changed = true;
    const uint32_t max_iters = has_goto_or_label ? 32u : 1u;
    for (uint32_t iter = 0u; iter < max_iters && changed; ++iter) {
      changed = false;
      for (uint32_t sw = 0u; sw < 16u; ++sw) seen[sw] = 0ULL;
      seen_write_cnt = 0u;
      uint32_t budget = 262144u;
      auto reads = [&](auto& self, const CExpr* e, LiveSet& live, uint32_t depth) -> bool {
        if (!e) return true;
        if (!budget || depth > kMaxAstDepth || resume_id(e)) return false;
        --budget;
        const int32_t vi = var_idx(e);
        if (vi >= 0) live.set(static_cast<uint32_t>(vi));
        if (!self(self, e->lhs, live, depth + 1u) || !self(self, e->rhs, live, depth + 1u) ||
            !self(self, e->third, live, depth + 1u)) return false;
        for (uint32_t i = 0u; i < e->arg_count; ++i)
          if (!self(self, e->args[i], live, depth + 1u)) return false;
        return true;
      };
      auto scan = [&](auto& self, const CStmt* s, LiveSet& live, uint32_t depth,
                      const LiveSet* brk_live, const LiveSet* cont_live) -> bool {
        if (!s) return true;
        if (!budget || depth > kMaxAstDepth) return false;
        --budget;
        switch (s->kind) {
          case CSTMT_COMMENT:
            return true;
          case CSTMT_BLOCK:
            for (uint32_t i = s->stmt_count; i; --i)
              if (!self(self, s->stmts[i - 1u], live, depth + 1u, brk_live, cont_live)) return false;
            return true;
          case CSTMT_IF: {
            LiveGuard alt_g(live_pool_mem, live_words, live_pool_top);
            alt_g.set.copy_from(live);
            if (!self(self, s->body, live, depth + 1u, brk_live, cont_live) ||
                !self(self, s->else_body, alt_g.set, depth + 1u, brk_live, cont_live)) return false;
            live.merge(alt_g.set);
            return reads(reads, s->cond, live, 0u);
          }
          case CSTMT_DO_WHILE: {
            LiveGuard after_g(live_pool_mem, live_words, live_pool_top);
            after_g.set.copy_from(live);
            LiveGuard head_g(live_pool_mem, live_words, live_pool_top);
            head_g.set.zero();
            LiveGuard cond_g(live_pool_mem, live_words, live_pool_top);
            LiveGuard cur_g(live_pool_mem, live_words, live_pool_top);
            for (uint32_t it = 0u; it < 16u; ++it) {
              cond_g.set.copy_from(after_g.set);
              cond_g.set.merge(head_g.set);
              if (!reads(reads, s->cond, cond_g.set, 0u)) return false;
              cur_g.set.copy_from(cond_g.set);
              if (!self(self, s->body, cur_g.set, depth + 1u, &after_g.set, &cond_g.set)) return false;
              if (!head_g.set.merge(cur_g.set)) break;
            }
            live.copy_from(head_g.set);
            return true;
          }
          case CSTMT_WHILE: {
            LiveGuard after_g(live_pool_mem, live_words, live_pool_top);
            after_g.set.copy_from(live);
            LiveGuard head_g(live_pool_mem, live_words, live_pool_top);
            // #10016 (R16 Role P, test_r16_agent_p_fixes): while(1) always enters its body
            // (matching plan_resumes_general); break edges still carry after_g via brk_live.
            const bool always_true =
                s->cond && s->cond->kind == CEXPR_CONST_INT && s->cond->int_val != 0ULL;
            if (always_true) head_g.set.zero();
            else head_g.set.copy_from(after_g.set);
            if (!reads(reads, s->cond, head_g.set, 0u)) return false;
            LiveGuard cur_g(live_pool_mem, live_words, live_pool_top);
            for (uint32_t it = 0u; it < 16u; ++it) {
              cur_g.set.copy_from(head_g.set);
              if (!self(self, s->body, cur_g.set, depth + 1u, &after_g.set, &head_g.set)) return false;
              if (!reads(reads, s->cond, cur_g.set, 0u)) return false;
              if (!head_g.set.merge(cur_g.set)) break;
            }
            live.copy_from(head_g.set);
            return true;
          }
          case CSTMT_FOR: {
            // #10016: emit_for_init/cond/step cannot suspend; reads() rejects any resume_id()
            // in init, cond, or step while body resume calls jump back into the loop body.
            LiveGuard after_g(live_pool_mem, live_words, live_pool_top);
            after_g.set.copy_from(live);
            LiveGuard head_g(live_pool_mem, live_words, live_pool_top);
            const bool always_true =
                !s->cond || (s->cond->kind == CEXPR_CONST_INT && s->cond->int_val != 0ULL);
            if (always_true) head_g.set.zero();
            else head_g.set.copy_from(after_g.set);
            if (!reads(reads, s->cond, head_g.set, 0u)) return false;
            LiveGuard step_g(live_pool_mem, live_words, live_pool_top);
            LiveGuard cur_g(live_pool_mem, live_words, live_pool_top);
            for (uint32_t it = 0u; it < 16u; ++it) {
              step_g.set.copy_from(head_g.set);
              if (s->expr && s->expr->kind == CEXPR_ASSIGN && s->expr->op == CASSIGN_EQ) {
                const int32_t svi = var_idx(s->expr->lhs);
                if (svi >= 0) step_g.set.clear(static_cast<uint32_t>(svi));
                else if (!reads(reads, s->expr->lhs, step_g.set, 0u)) return false;
                if (!reads(reads, s->expr->rhs, step_g.set, 0u)) return false;
              } else {
                if (!reads(reads, s->expr, step_g.set, 0u)) return false;
              }
              cur_g.set.copy_from(step_g.set);
              if (!self(self, s->body, cur_g.set, depth + 1u, &after_g.set, &step_g.set)) return false;
              if (!reads(reads, s->cond, cur_g.set, 0u)) return false;
              if (!head_g.set.merge(cur_g.set)) break;
            }
            live.copy_from(head_g.set);
            if (s->else_body) {
              if (s->else_body->resume_write) return false;
              if (s->else_body->kind == CSTMT_ASSIGN) {
                const int32_t init_vi =
                    (s->else_body->assign_op == CASSIGN_EQ) ? var_idx(s->else_body->expr) : -1;
                if (init_vi >= 0) live.clear(static_cast<uint32_t>(init_vi));
                else if (!reads(reads, s->else_body->expr, live, 0u)) return false;
                if (!reads(reads, s->else_body->rhs, live, 0u)) return false;
              } else if (s->else_body->kind == CSTMT_EXPR) {
                if (!reads(reads, s->else_body->expr, live, 0u)) return false;
              } else {
                return false;
              }
            }
            return true;
          }
          case CSTMT_BREAK:
            if (!brk_live) return false;
            live.copy_from(*brk_live);
            return true;
          case CSTMT_CONTINUE:
            if (!cont_live) return false;
            live.copy_from(*cont_live);
            return true;
          case CSTMT_LABEL: {
            if (!self(self, s->body, live, depth + 1u, brk_live, cont_live)) return false;
            const int32_t li = find_label(s->text);
            if (li < 0) return false;
            if (label_live_at(static_cast<uint32_t>(li)).merge(live)) changed = true;
            return true;
          }
          case CSTMT_GOTO: {
            const int32_t li = find_label(s->text);
            if (li < 0) return false;
            live.copy_from(label_live_at(static_cast<uint32_t>(li)));
            return true;
          }
          case CSTMT_RETURN: {
            live.zero();
            const auto* ret_unwrapped = unwrap_resume_call(s->expr);
            const auto* ret_call = ret_unwrapped ? ret_unwrapped : s->expr;
            if (const auto ret_id = resume_id(ret_call)) {
              if (f.resume_sites[ret_id - 1u].is_tail) break;
            }
            return s->expr ? reads(reads, s->expr, live, 0u) : (f.ret_type.kind == CTYPE_VOID && f.ret_type.ptr_depth == 0u);
          }
          case CSTMT_EXPR:
          case CSTMT_ASSIGN:
            break;
          default:
            return false;
        }
        const auto* lhs = s->kind == CSTMT_ASSIGN ? s->expr : nullptr;
        const auto* raw_rhs = lhs ? s->rhs : s->expr;
        const auto* unwrapped = unwrap_resume_call(raw_rhs);
        if (unwrapped) {
          for (const CExpr* c = raw_rhs; c != unwrapped; c = c->lhs) {
            if (!is_spillable(c->type)) return false;
          }
        }
        const auto* rhs = unwrapped ? unwrapped : raw_rhs;
        const int32_t lhs_vi = (lhs && s->assign_op == CASSIGN_EQ) ? var_idx(lhs) : -1;
        if (lhs_vi >= 0) live.clear(static_cast<uint32_t>(lhs_vi));
        else if (!reads(reads, lhs, live, 0u)) return false;
        if (s->resume_write) {
          const uint8_t rw = s->resume_write;
          const bool is_vec_rw = (rw >= 0x40u && rw <= 0x67u && (rw & 0x0Fu) < 8u &&
              ((rw & 0xF0u) == 0x40u || (rw & 0xF0u) == 0x50u || (rw & 0xF0u) == 0x60u));
          bool type_ok = false;
          if (rw == 0x71u || rw == 0x70u) {
            // #10016, test_joined_checked_x1_pair. No truncating stores.
            type_ok = opts_.forward_joined_result && lhs &&
                (lhs->type.ptr_depth || (lhs->type.width_bits == 64u &&
                 (lhs->type.kind == CTYPE_INT || lhs->type.kind == CTYPE_UINT)));
          } else if (is_vec_rw) {
            const auto& lt = lhs->type;
            type_ok = is_resume_vec128_type(lt) || is_resume_vec64_type(lt) ||
                (lt.ptr_depth == 0u && lt.kind == CTYPE_FLOAT &&
                 (lt.width_bits == 32u || lt.width_bits == 64u)) ||
                (lt.ptr_depth == 0u && (lt.kind == CTYPE_INT || lt.kind == CTYPE_UINT) &&
                 (lt.width_bits == 32u || lt.width_bits == 64u || lt.width_bits == 128u));
          } else {
            type_ok = is_spillable(lhs->type);
          }
          const auto call_rw_id = resume_id(rhs);
          const bool call_x8_ok = call_rw_id && !is_vec_rw && (rw == 8u || rw == 32u) &&
                                  !f.resume_sites[call_rw_id - 1u].is_tail &&
                                  lhs && !is_fp_scalar(lhs->type);
          if (lhs_vi < 0 || s->assign_op != CASSIGN_EQ || (call_rw_id && !call_x8_ok) || !type_ok)
            return false;
          bool dup = false;
          for (uint32_t w = 0u; w < seen_write_cnt; ++w)
            if (seen_write_pcs[w] == s->source_addr && seen_write_tags[w] == rw) { dup = true; break; }
          if (!dup) {
            if (seen_write_cnt >= 512u) return false;
            seen_write_pcs[seen_write_cnt] = s->source_addr;
            seen_write_tags[seen_write_cnt++] = rw;
          }
        }
        const auto id = resume_id(rhs);
        // #10016, test_resume_split_base_save. A trap terminates the
        // branch. Propagating loop-exit liveness through it can spill the
        // final call result before the first iteration has defined it.
        if (!id && !lhs && rhs && rhs->kind == CEXPR_CALL && !rhs->lhs &&
            !rhs->arg_count && rhs->text == hex::StringView("__builtin_trap", 14u))
          live.zero();
        if (!id) return reads(reads, rhs, live, 0u);
        if (lhs && (lhs_vi < 0 || (!is_spillable(lhs->type) && !is_gp2_ret(lhs->type) &&
                                   !is_fp_pair_ret(lhs->type))))
          return false;
        const auto& site = f.resume_sites[id - 1u];
        if (site.is_tail) {
          if (lhs) return false;
          live.zero();
        }
        const bool direct_cast_callee = !site.indirect && rhs->lhs && rhs->lhs->kind == CEXPR_CAST &&
            rhs->lhs->lhs && rhs->lhs->lhs->kind == CEXPR_VAR && !rhs->lhs->lhs->text.empty();
        if ((!direct_cast_callee && site.indirect != (rhs->lhs != nullptr)) ||
            (!site.indirect && !direct_cast_callee && rhs->text.empty()) ||
            site.gp_arg_count > 8u || rhs->arg_count < site.gp_arg_count ||
            (site.has_result_offset && site.result_offset >= f.resume_bytes - save_bytes))
          return false;
        // #10016, test_saved_double_results. These four locals are
        // defined at the resume label. Never spill them as live inputs.
        if (site.saved_d) {
          if (opts_.joined_d_count != 4u || !lhs || site.is_tail || site.indirect) return false;
          for (uint32_t k = 0; k < 4u; ++k) {
            if (!site.saved_d[k]) return false;
            const int32_t v = var_idx(site.saved_d[k]);
            if (v < 0 || site.saved_d[k]->type.ptr_depth ||
                site.saved_d[k]->type.kind != CTYPE_FLOAT ||
                site.saved_d[k]->type.width_bits != 64u) return false;
            live.clear(static_cast<uint32_t>(v));
          }
        }
        const int32_t occ = find_or_add_occ(s, id - 1u);
        if (occ < 0) return false;
        const uint32_t sidx = id - 1u;
        seen[sidx >> 6] |= 1ULL << (sidx & 63u);
        occ_live_at(static_cast<uint32_t>(occ)).merge(live);
        for (uint32_t i = 0u; i < site.gp_arg_count; ++i) {
          const auto* arg = rhs->args[i];
          if (!arg || !is_spillable(arg->type) || !reads(reads, arg, live, 0u)) return false;
        }
        if (site.x8_expr) {
          if (!is_data_ptr(site.x8_expr->type) &&
              (!is_gp_int(site.x8_expr->type) || site.x8_expr->type.width_bits > 64u))
            return false;
          if (!reads(reads, site.x8_expr, live, 0u)) return false;
        }
        if (site.temp_x21 && (!carrier || !is_gp_int(site.temp_x21->type) ||
                              site.temp_x21->type.width_bits != 64u ||
                              !reads(reads, site.temp_x21, live, 0u))) return false;
        if (site.x20_expr) {
          if (!is_data_ptr(site.x20_expr->type) &&
              (!is_gp_int(site.x20_expr->type) || site.x20_expr->type.width_bits > 64u))
            return false;
          if (!reads(reads, site.x20_expr, live, 0u)) return false;
        }
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (!(site.extra_gp_mask & (1u << r))) continue;
          const auto* ge = site.extra_gp_exprs[r];
          if (!ge || (!is_data_ptr(ge->type) && (!is_gp_int(ge->type) || ge->type.width_bits > 64u)))
            return false;
          if (!reads(reads, ge, live, 0u)) return false;
        }
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (!(site.vec_mask & (1u << r))) continue;
          const auto* ve = site.vec_exprs[r];
          if (!ve) return false;
          const auto& vt = ve->type;
          const bool ok_vec = is_resume_vec128_type(vt) || is_resume_vec64_type(vt) ||
              (vt.ptr_depth == 0u && vt.kind == CTYPE_FLOAT &&
               (vt.width_bits == 32u || vt.width_bits == 64u)) ||
              (vt.ptr_depth == 0u && (vt.kind == CTYPE_INT || vt.kind == CTYPE_UINT) && (vt.width_bits == 32u || vt.width_bits == 64u || vt.width_bits == 128u));
          if (!ok_vec || !reads(reads, ve, live, 0u)) return false;
        }
        return reads(reads, rhs->lhs, live, 0u);
      };
      LiveGuard root_g(live_pool_mem, live_words, live_pool_top);
      root_g.set.zero();
      if (!scan(scan, f.body, root_g.set, 0u, nullptr, nullptr)) return false;
    }
    if (changed) return false;
    bool all_seen = true;
    for (uint32_t j = 0u; j < f.resume_count; ++j) {
      if ((seen[j >> 6] & (1ULL << (j & 63u))) == 0ULL) { all_seen = false; break; }
    }
    if (seen_write_cnt != f.resume_write_count || !all_seen || !resume_occ_count_) return false;
    const uint32_t reg_spills = static_cast<uint32_t>(f.resume_pair_count) * 2u;
    resume_x20_reserved_slot_ = (!f.resume_error_slot && f.resume_receiver_slot >= 12u &&
                                 f.resume_receiver_slot < 12u + reg_spills)
                                    ? f.resume_receiver_slot
                                    : 0u;
    resume_x20_saved_off_ = 0u;
    if (resume_x20_reserved_slot_) {
      for (uint32_t p = 0u; p < f.resume_pair_count; ++p) {
        if (f.resume_pairs[p][0] == 20u) resume_x20_saved_off_ = f.resume_pair_offs[p];
        else if (f.resume_pairs[p][1] == 20u) resume_x20_saved_off_ = f.resume_pair_offs[p] + 8u;
      }
    }
    auto is_spillable_128_int = [&](const CType& t) {
      return !t.ptr_depth && (t.kind == CTYPE_UINT || t.kind == CTYPE_INT) && t.width_bits == 128u;
    };
    const uint32_t usable_gp_spills = reg_spills - (resume_x20_reserved_slot_ ? 1u : 0u) -
        (f.resume_mixed_receiver ? 2u : 0u) - (carrier ? 1u : 0u) - ((f.resume_odd_error_frame || f.resume_dual_error) ? 1u : 0u);
    const uint32_t usable_fp_spills = static_cast<uint32_t>(f.resume_fp_pair_count) * 2u;
    const uint32_t usable_reg_spills = usable_gp_spills + usable_fp_spills;
    const uint32_t frame_headroom_slots = f.resume_bytes <= 4080u ? (4080u - f.resume_bytes) / 8u : 128u;
    const uint32_t max_spill_slots =
        f.resume_no_caller_stack
            ? (usable_reg_spills + frame_headroom_slots < 128u
                   ? usable_reg_spills + frame_headroom_slots
                   : 128u)
            : usable_reg_spills;
    uint32_t peak_spills = 0u;
    uint16_t tmp_spills[128]{};
    for (uint32_t occ = 0u; occ < resume_occ_count_; ++occ) {
      uint32_t cnt = 0u;
      uint32_t slots = 0u;
      uint32_t rcnt = 0u;
      const LiveSet cur_occ_live = occ_live_at(occ);
      for (uint32_t v = 0u; v < total_vars; ++v) {
        if (!cur_occ_live.test(v)) continue;
        // Immutable entry callee-saved register params (in_x19..in_x30, in_v8..in_v15) are
        // reloaded from the read-only saved-register area on every resume before switch(resume_pc).
        if (v >= vis && v < f.param_count) {
          if (def_cnt[v] != 0u) return false;
          continue;
        }
        const CType& vt = (v < f.param_count) ? f.params[v].type : f.locals[v - f.param_count].type;
        const bool is_128 = is_spillable_128_int(vt);
        if (!is_spillable(vt) && !is_128) return false;
        if (resume_remat_expr_[v]) {
          if (rcnt >= 16u) return false;
          resume_occs_[occ].remat_vars[rcnt++] = static_cast<uint16_t>(v);
          continue;
        }
        const uint32_t sw = (is_128 && !(resume_u128_narrow_ && resume_u128_narrow_[v])) ? 2u : 1u;
        if (slots + sw > max_spill_slots || cnt >= 128u) return false;
        tmp_spills[cnt++] = static_cast<uint16_t>(v);
        // X20 already carries this exact GP value across the call.
        if (resume_occs_[occ].receiver_var_plus_one != v + 1u) slots += sw;
      }
      if (cnt) {
        resume_occs_[occ].spill_vars = hex::arena_alloc_zeroed<uint16_t>(scratch, cnt);
        if (!resume_occs_[occ].spill_vars) return false;
        for (uint32_t si = 0u; si < cnt; ++si) resume_occs_[occ].spill_vars[si] = tmp_spills[si];
      }
      if (slots > peak_spills) peak_spills = slots;
      resume_occs_[occ].spill_cnt = static_cast<uint8_t>(cnt);
      resume_occs_[occ].remat_cnt = static_cast<uint8_t>(rcnt);
    }
    if (f.resume_allocated_error && peak_spills) return false;
    resume_extra_spill_bytes_ = 0u;
    // These registers belong to the machine call, not to C temporaries.
    if (f.resume_error_slot) {
      if (peak_spills || !opts_.forward_joined_result) return false;
      uint32_t clears = 0u, handlers = 0u, receivers = 0u;
      for (uint32_t i = 0u; i < f.resume_count; ++i) {
        const auto& site = f.resume_sites[i];
        if (site.clear_error_slot) ++clears;
        if (site.error_arg_slot) {
          if (site.extra_gp_mask & 1u) return false;
          ++handlers;
        }
        if (site.receiver_slot) ++receivers;
      }
      if (clears != 1u || handlers != 1u || receivers != 2u) return false;
    }
    // #10016, test_preserved_error_carrier. The second GP slot holds
    // the live error register between the two callbacks. A second spill
    // would overwrite X21 before the next call.
    if (f.resume_preserve_x21 &&
        (peak_spills > 1u || f.resume_pair_count != 1u || f.resume_pairs[0][1] != 21u ||
         f.resume_error_slot || f.resume_receiver_slot || f.resume_fp_pair_count ||
         f.arm64_stack_saved_gp || f.arm64_stack_saved_fp)) return false;
    resume_use_fp_spills_ = (usable_fp_spills > 0u && peak_spills > usable_gp_spills);
    const uint32_t active_reg_spills = resume_use_fp_spills_ ? usable_reg_spills : usable_gp_spills;
    if (peak_spills > active_reg_spills) {
      const uint32_t extra_slots = peak_spills - active_reg_spills;
      resume_extra_spill_bytes_ = ((extra_slots + 1u) / 2u) * 16u;
    }
    if (f.resume_bytes <= 4080u) {
      if (f.resume_bytes + resume_extra_spill_bytes_ > 4080u) return false;
    } else if (f.resume_bytes + resume_extra_spill_bytes_ > 65520u) {
      return false;
    }
    // #10016: DAG-shared CStmt* nodes (from structural tail-duplication) can be
    // emitted more than once. Count every emitted occurrence in forward order so
    // each emitted call gets a strictly unique hex_resume_<id> continuation label.
    constexpr uint32_t kMaxResumeEmits = 2048u;
    resume_emit_is_tail_ = hex::arena_alloc_zeroed<bool>(scratch, kMaxResumeEmits);
    if (!resume_emit_is_tail_) return false;
    if (carrier || f.resume_mixed_receiver) {
      resume_emit_capture_ = hex::arena_alloc_zeroed<uint8_t>(scratch, kMaxResumeEmits);
      if (!resume_emit_capture_) return false;
    }
    resume_emit_total_ = 0u;
    resume_emit_seq_ = 0u;
    uint32_t count_budget = 65536u;
    auto count_emits = [&](auto& self, const CStmt* s, uint32_t depth) -> bool {
      if (!s) return true;
      if (!count_budget || depth > kMaxAstDepth) return false;
      --count_budget;
      switch (s->kind) {
        case CSTMT_BLOCK:
          for (uint32_t i = 0u; i < s->stmt_count; ++i)
            if (!self(self, s->stmts[i], depth + 1u)) return false;
          return true;
        case CSTMT_IF:
          return self(self, s->body, depth + 1u) && self(self, s->else_body, depth + 1u);
        case CSTMT_DO_WHILE:
        case CSTMT_WHILE:
        case CSTMT_FOR:
        case CSTMT_LABEL:
          return self(self, s->body, depth + 1u);
        case CSTMT_RETURN:
        case CSTMT_EXPR:
        case CSTMT_ASSIGN: {
          const auto* rhs = (s->kind == CSTMT_ASSIGN) ? s->rhs : s->expr;
          if (const auto* call = unwrap_resume_call(rhs)) {
            const auto id = resume_id(call);
            if (s->kind == CSTMT_RETURN && (!id || !f.resume_sites[id - 1u].is_tail)) return true;
            if (resume_emit_total_ >= kMaxResumeEmits) return false;
            resume_emit_is_tail_[resume_emit_total_] = id && f.resume_sites[id - 1u].is_tail;
            if ((carrier || f.resume_mixed_receiver) && id) {
              const auto& site = f.resume_sites[id - 1u];
              resume_emit_capture_[resume_emit_total_] = site.publish_error ? 2u :
                  (site.capture_error ? 1u : 0u);
            }
            ++resume_emit_total_;
          }
          return true;
        }
        default:
          return true;
      }
    };
    if (!count_emits(count_emits, f.body, 0u) || !resume_emit_total_) return false;
    return true;
  }

  bool plan_resumes(const CFuncAst& f) {
    if (f.resume_x8_general) return plan_resumes_x8_general(f);
    if (!f.resume_count || f.resume_count > 32u || f.local_count + f.param_count > 64u ||
        f.resume_bytes < 48u || f.resume_bytes > 512u || f.resume_bytes % 16u ||
        f.arm64_stack_saved_gp != ((3u << 19) | (3u << 29)) || f.arm64_stack_saved_fp ||
        f.param_count < 5u || f.param_count > 12u || !opts_.emit_decls_at_top ||
        !is_gp_int(f.ret_type) || f.ret_type.width_bits != 64u || f.degraded_to_goto)
      return false;
    for (uint32_t j = 0; j < f.param_count; ++j) {
      const auto& t = f.params[j].type;
      if ((!is_gp_int(t) || t.width_bits != 64u) && !is_data_ptr(t)) return false;
    }
    for (uint32_t j = 0; j < f.local_count; ++j)
      if (f.locals[j].init) return false;
    auto bit = [&](const CExpr* e) -> uint64_t {
      if (!e || e->kind != CEXPR_VAR) return 0;
      for (uint32_t j = 0; j < f.param_count; ++j)
        if (e->text == f.params[j].name) return 1ULL << j;
      for (uint32_t j = 0; j < f.local_count; ++j)
        if (e->text == f.locals[j].name) return 1ULL << (f.param_count + j);
      return 0;
    };
    uint32_t budget = 65536u;
    auto reads = [&](auto& self, const CExpr* e, uint64_t& live, uint32_t depth) -> bool {
      if (!e) return true;
      if (!budget || depth > 96u || resume_id(e)) return false;
      --budget;
      live |= bit(e);
      if (!self(self, e->lhs, live, depth + 1u) || !self(self, e->rhs, live, depth + 1u) ||
          !self(self, e->third, live, depth + 1u)) return false;
      for (uint32_t i = 0u; i < e->arg_count; ++i)
        if (!self(self, e->args[i], live, depth + 1u)) return false;
      return true;
    };
    uint32_t seen = 0u, writes = 0u;
    auto scan = [&](auto& self, const CStmt* s, uint64_t& live, uint32_t depth, bool loop) -> bool {
      if (!s) return true;
      if (!budget || depth > 96u) return false;
      --budget;
      switch (s->kind) {
        case CSTMT_BLOCK:
          for (uint32_t i = s->stmt_count; i; --i)
            if (!self(self, s->stmts[i-1u], live, depth + 1u, loop)) return false;
          return true;
        case CSTMT_IF: {
          uint64_t alt = live;
          if (!self(self, s->body, live, depth + 1u, loop) ||
              !self(self, s->else_body, alt, depth + 1u, loop)) return false;
          live |= alt;
          return reads(reads, s->cond, live, 0u);
        }
        case CSTMT_DO_WHILE:
          return reads(reads, s->cond, live, 0u) && self(self, s->body, live, depth + 1u, true);
        case CSTMT_RETURN:
          live = 0u;
          return s->expr && reads(reads, s->expr, live, 0u);
        case CSTMT_EXPR:
        case CSTMT_ASSIGN: break;
        default: return false;
      }
      const auto* lhs = s->kind == CSTMT_ASSIGN ? s->expr : nullptr;
      const auto* rhs = lhs ? s->rhs : s->expr;
      if (lhs && s->assign_op == CASSIGN_EQ && bit(lhs)) live &= ~bit(lhs);
      else if (!reads(reads, lhs, live, 0u)) return false;
      if (s->resume_write) {
        if (!bit(lhs) || s->assign_op != CASSIGN_EQ || resume_id(rhs) ||
            (!is_data_ptr(lhs->type) && !is_gp_int(lhs->type))) return false;
        ++writes;
      }
      const auto id = resume_id(rhs);
      if (!id) return reads(reads, rhs, live, 0u);
      const auto mask = 1u << (id - 1u);
      if (loop || (seen & mask) || (lhs && (!bit(lhs) || s->assign_op != CASSIGN_EQ)) ||
          (lhs && !is_data_ptr(lhs->type) && !is_gp_int(lhs->type))) return false;
      seen |= mask;
      const auto& site = f.resume_sites[id - 1u];
      if (site.indirect != (rhs->lhs != nullptr) || (!site.indirect && rhs->text.empty()) ||
          rhs->arg_count > 8u || site.result_offset >= f.resume_bytes - 32u) return false;
      if (live & ~1ULL) {
        if (!site.indirect || !rhs->arg_count || (live & ~1ULL) != bit(rhs->args[0])) return false;
        resume_local_[id - 1u] = rhs->args[0];
      }
      for (uint32_t i = 0u; i < rhs->arg_count; ++i) {
        const auto* arg = rhs->args[i];
        if (!arg || (!is_data_ptr(arg->type) && (!is_gp_int(arg->type) || arg->type.width_bits != 64u)) ||
            !reads(reads, arg, live, 0u)) return false;
      }
      return reads(reads, rhs->lhs, live, 0u);
    };
    uint64_t live = 0u;
    return scan(scan, f.body, live, 0u, false) && writes == f.resume_write_count &&
           seen == (0xffffffffu >> (32u - f.resume_count));
  }

  uint32_t resume_id(const CExpr* e) const {
    if (e && e->kind == CEXPR_CALL && cur_func_ && cur_func_->resume_sites)
      for (uint32_t j = 0; j < cur_func_->resume_count; ++j)
        if (cur_func_->resume_sites[j].call == e) return j + 1u;
    return 0u;
  }

  // #10016, test_resumable_frame_cast_call. Unwrap one or more scalar/pointer
  // CEXPR_CAST nodes directly wrapping a resumable CEXPR_CALL (e.g.
  // `v125 = ((void*)sub_...(v124));`), returning the inner CEXPR_CALL or nullptr.
  const CExpr* unwrap_resume_call(const CExpr* e) const {
    uint32_t depth = 0u;
    while (e && e->kind == CEXPR_CAST && depth < 8u) {
      if (!e->lhs) return nullptr;
      e = e->lhs;
      ++depth;
    }
    return resume_id(e) ? e : nullptr;
  }

  // X0..X7, X8, target, continuation, X20 and Q0..Q7 occupy 224
  // bytes only while the private C body is active. The selected BLR
  // runs at the original SP. Its return PC encodes the continuation.
  void emit_resume_entry(const CFuncAst& f, hex::StringView name) {
    if (f.resume_x8_general) {
      const uint32_t extra = resume_extra_spill_bytes_;
      emit_c("#ifndef HEX_A64_SYMBOL\n#ifdef __APPLE__\n#define HEX_A64_SYMBOL(x) \"_\" #x\n"
             "#else\n#define HEX_A64_SYMBOL(x) #x\n#endif\n#endif\n");
      // #10016 (2029, 3654), test_saved_double_results. Host Clang
      // rejects ARM-only inline constraints. Use the same external C
      // ABI as the resume thunk. The ABI fixes the operand order in
      // D0/D1, including the priority of distinct NaN payloads.
      if (opts_.joined_d_count) {
        ordered_add_name_ = private_name("hex_ordered_add_", name);
        emit_c("extern double "); emit_sv(ordered_add_name_); emit_c("(double, double);\n");
        emit_c("__asm__(\".text\\n.p2align 2\\n\" HEX_A64_SYMBOL(");
        emit_sv(ordered_add_name_);
        emit_c(") \":\\nfadd d0,d0,d1\\nret\\n\");\n");
      }
      emit_c("__asm__(\".text\\n.p2align 2\\n.globl \" HEX_A64_SYMBOL(");
      emit_sv(name);
      emit_c(") \"\\n\"\n        HEX_A64_SYMBOL(");
      emit_sv(name);
      emit_c(") \":\\n.cfi_startproc\\n\"\n");
      if (extra > 0u) {
        emit_c("        \"sub sp, sp, #"); emit_u64_dec(extra);
        emit_c("\\n.cfi_def_cfa_offset "); emit_u64_dec(extra); emit_c("\\n\"\n");
      }
      emit_c("        \"stp x29, x30, [sp,#-16]!\\n.cfi_def_cfa_offset ");
      emit_u64_dec(extra + 16u);
      emit_c("\\n.cfi_offset x29, -"); emit_u64_dec(extra + 16u);
      emit_c("\\n.cfi_offset x30, -"); emit_u64_dec(extra + 8u);
      emit_c("\\n\"\n        \"mov x29, sp\\n.cfi_def_cfa_register x29\\n");
      const uint32_t body_sub = f.resume_bytes - 16u;
      if (body_sub <= 4080u) {
        emit_c("sub sp, sp, #"); emit_u64_dec(body_sub); emit_c("\\n\"\n");
      } else {
        const uint32_t hi = body_sub & ~0xfffu;
        const uint32_t lo = body_sub & 0xfffu;
        emit_c("sub sp, sp, #"); emit_u64_dec(hi); emit_c("\\n");
        if (lo) { emit_c("sub sp, sp, #"); emit_u64_dec(lo); emit_c("\\n"); }
        emit_c("\"\n");
      }
      for (uint32_t p = 0u; p < f.resume_fp_pair_count; ++p) {
        const uint32_t a = f.resume_fp_pairs[p][0], b = f.resume_fp_pairs[p][1];
        const uint32_t fp_neg = (f.resume_bytes - 16u) - f.resume_fp_pair_offs[p];
        emit_c("        \"stp d"); emit_u64_dec(a); emit_c(", d"); emit_u64_dec(b);
        emit_c(", [x29,#-"); emit_u64_dec(fp_neg); emit_c("]\\n.cfi_offset d");
        emit_u64_dec(a); emit_c(", -"); emit_u64_dec(extra + fp_neg + 16u);
        emit_c("\\n.cfi_offset d"); emit_u64_dec(b); emit_c(", -"); emit_u64_dec(extra + fp_neg + 8u);
        emit_c("\\n\"\n");
      }
      for (uint32_t p = 0u; p < f.resume_pair_count; ++p) {
        const uint32_t a = f.resume_pairs[p][0], b = f.resume_pairs[p][1];
        const uint32_t fp_neg = (f.resume_bytes - 16u) - f.resume_pair_offs[p];
        if (f.resume_mixed_receiver && !p) {
          emit_c("        \"str d8,[x29,#-"); emit_u64_dec(fp_neg);
          emit_c("]\\n.cfi_offset d8, -"); emit_u64_dec(extra + fp_neg + 16u);
          emit_c("\\nstr x28,[x29,#-"); emit_u64_dec(fp_neg - 8u);
          emit_c("]\\n.cfi_offset x28, -"); emit_u64_dec(extra + fp_neg + 8u);
          emit_c("\\nmov x28,x21\\n\"\n");
          continue;
        }
        if (f.resume_dual_error && !p) {
          emit_c("        \"str x"); emit_u64_dec(a); emit_c(",[x29,#-"); emit_u64_dec(fp_neg);
          emit_c("]\\n.cfi_offset x"); emit_u64_dec(a); emit_c(", -");
          emit_u64_dec(extra + fp_neg + 16u); emit_c("\\n\"\n");
          continue;
        }
        if (f.resume_split_base_save && !p) {
          emit_c("        \"str x"); emit_u64_dec(a); emit_c(",[x29,#-");
          emit_u64_dec(fp_neg); emit_c("]\\n.cfi_offset x");
          emit_u64_dec(a); emit_c(", -"); emit_u64_dec(extra + fp_neg + 16u);
          emit_c("\\nstr x21,[sp]\\n.cfi_offset x21, -");
          emit_u64_dec(extra + f.resume_bytes); emit_c("\\n\"\n");
          continue;
        }
        if (f.resume_allocated_error) {
          emit_c("        \"str x19,[x29,#-16]\\n.cfi_offset x19, -32\\n\"\n");
          continue;
        }
        emit_c("        \"stp x"); emit_u64_dec(a); emit_c(", x"); emit_u64_dec(b);
        emit_c(", [x29,#-"); emit_u64_dec(fp_neg); emit_c("]\\n.cfi_offset x");
        emit_u64_dec(a); emit_c(", -"); emit_u64_dec(extra + fp_neg + 16u);
        emit_c("\\n.cfi_offset x"); emit_u64_dec(b); emit_c(", -"); emit_u64_dec(extra + fp_neg + 8u);
        emit_c("\\n\"\n");
      }
      const uint32_t slot = f.resume_error_carrier_slot;
      const uint32_t carrier = slot ? f.resume_pairs[(slot - 12u) / 2u][slot % 2u] : 0u;
      if (carrier) {
        emit_c("        \"mov x"); emit_u64_dec(carrier); emit_c(",x21\\n\"\n");
      }
      const uint32_t bank_bytes =
          304u + (resume_use_fp_spills_ ? static_cast<uint32_t>(f.resume_fp_pair_count) * 16u : 0u);
      emit_c("        \"mov x9, #0\\n\"\n        \"1: sub sp, sp, #");
      emit_u64_dec(bank_bytes);
      emit_c("\\nstp x0,x1,[sp]\\nstp x2,x3,[sp,#16]\\n\"\n"
             "        \"stp x4,x5,[sp,#32]\\nstp x6,x7,[sp,#48]\\nstp x8,xzr,[sp,#64]\\n\"\n");
      if (f.resume_record_q_offset) emit_c("        \"stp x20,x21,[sp,#96]\\n\"\n");
      if (f.resume_outgoing_error) emit_c("        \"str x20,[sp,#112]\\n\"\n");
      if (f.resume_bank_receiver) emit_c("        \"stp xzr,x20,[sp,#80]\\n\"\n");
      else emit_c((carrier || f.resume_physical_error) ? "        \"stp xzr,x21,[sp,#80]\\n\"\n"
                     : "        \"stp xzr,xzr,[sp,#80]\\n\"\n");
      for (uint32_t p = 0u; p < f.resume_pair_count; ++p) {
        emit_c("        \"stp x"); emit_u64_dec(f.resume_pairs[p][0]);
        emit_c(",x"); emit_u64_dec(f.resume_pairs[p][1]);
        emit_c(",[sp,#"); emit_u64_dec(96u + p * 16u); emit_c("]\\n\"\n");
      }
      if (resume_use_fp_spills_) {
        emit_c(R"asm(        "stp q0,q1,[sp,#176]\nstp q2,q3,[sp,#208]\n"
        "stp q4,q5,[sp,#240]\nstp q6,q7,[sp,#272]\n"
)asm");
        for (uint32_t p = 0u; p < f.resume_fp_pair_count; ++p) {
          emit_c("        \"stp d"); emit_u64_dec(f.resume_fp_pairs[p][0]);
          emit_c(",d"); emit_u64_dec(f.resume_fp_pairs[p][1]);
          emit_c(",[sp,#"); emit_u64_dec(304u + p * 16u); emit_c("]\\n\"\n");
        }
        emit_c("        \"mov x0,sp\\nadd x1,sp,#");
        emit_u64_dec(bank_bytes);
        emit_c("\\nmov x2,x9\\nbl \" HEX_A64_SYMBOL(");
      } else {
        emit_c(R"asm(        "stp q0,q1,[sp,#176]\nstp q2,q3,[sp,#208]\n"
        "stp q4,q5,[sp,#240]\nstp q6,q7,[sp,#272]\n"
        "mov x0,sp\nadd x1,sp,#304\nmov x2,x9\nbl " HEX_A64_SYMBOL()asm");
      }
      emit_sv(body_name_);
      emit_c(R"asm() "\n"
        "ldr x12,[sp,#80]\ncbz x12,2f\nldp x0,x1,[sp]\nldp x2,x3,[sp,#16]\n"
        "ldp x4,x5,[sp,#32]\nldp x6,x7,[sp,#48]\nldp x8,x16,[sp,#64]\n"
)asm");
      if (carrier && !f.resume_bank_receiver) emit_c("        \"ldr x21,[sp,#88]\\n\"\n");
      for (uint32_t p = 0u; p < f.resume_pair_count; ++p) {
        emit_c("        \"ldp x"); emit_u64_dec(f.resume_pairs[p][0]);
        emit_c(",x"); emit_u64_dec(f.resume_pairs[p][1]);
        emit_c(",[sp,#"); emit_u64_dec(96u + p * 16u); emit_c("]\\n\"\n");
      }
      if (resume_use_fp_spills_) {
        emit_c(R"asm(        "ldp q0,q1,[sp,#176]\nldp q2,q3,[sp,#208]\n"
        "ldp q4,q5,[sp,#240]\nldp q6,q7,[sp,#272]\n"
)asm");
        for (uint32_t p = 0u; p < f.resume_fp_pair_count; ++p) {
          emit_c("        \"ldp d"); emit_u64_dec(f.resume_fp_pairs[p][0]);
          emit_c(",d"); emit_u64_dec(f.resume_fp_pairs[p][1]);
          emit_c(",[sp,#"); emit_u64_dec(304u + p * 16u); emit_c("]\\n\"\n");
        }
        emit_c("        \"add sp,sp,#");
        emit_u64_dec(bank_bytes);
        emit_c("\\n\"\n");
      } else {
        emit_c(R"asm(        "ldp q0,q1,[sp,#176]\nldp q2,q3,[sp,#208]\n"
        "ldp q4,q5,[sp,#240]\nldp q6,q7,[sp,#272]\nadd sp,sp,#304\n"
)asm");
      }
      for (uint32_t j = 1u; j <= resume_emit_total_; ++j) {
        emit_c("        \"cmp x12,#"); emit_u64_dec(j);
        if (resume_emit_is_tail_[j - 1u]) {
          emit_c("\\nb.ne 3f\\n\"\n");
          for (uint32_t p = 0u; p < f.resume_fp_pair_count; ++p) {
            const uint32_t a = f.resume_fp_pairs[p][0], b = f.resume_fp_pairs[p][1];
            const uint32_t fp_neg = (f.resume_bytes - 16u) - f.resume_fp_pair_offs[p];
            emit_c("        \"ldp d"); emit_u64_dec(a); emit_c(",d"); emit_u64_dec(b);
            emit_c(",[x29,#-"); emit_u64_dec(fp_neg); emit_c("]\\n\"\n");
          }
          for (uint32_t p = 0u; p < f.resume_pair_count; ++p) {
            const uint32_t a = f.resume_pairs[p][0], b = f.resume_pairs[p][1];
            const uint32_t fp_neg = (f.resume_bytes - 16u) - f.resume_pair_offs[p];
            emit_c("        \"ldp x"); emit_u64_dec(a); emit_c(",x"); emit_u64_dec(b);
            emit_c(",[x29,#-"); emit_u64_dec(fp_neg); emit_c("]\\n\"\n");
          }
          if (extra > 0u) {
            emit_c("        \"mov sp,x29\\nldp x29,x30,[sp],#16\\nadd sp, sp, #");
            emit_u64_dec(extra);
            emit_c("\\nbr x16\\n3:\\n\"\n");
          } else {
            emit_c("        \"mov sp,x29\\nldp x29,x30,[sp],#16\\nbr x16\\n3:\\n\"\n");
          }
        } else {
          emit_c("\\nb.ne 3f\\n");
          if (f.resume_mixed_receiver && resume_emit_capture_[j - 1u]) {
            emit_c("blr x16\\nldr x28,[sp,#8]\\n");
          } else if ((f.resume_outgoing_error && resume_emit_capture_[j - 1u]) ||
                     (carrier && (resume_emit_capture_[j - 1u] == 2u ||
                         (f.resume_allocated_error && resume_emit_capture_[j - 1u])))) {
            emit_c("mov x19,x0\\nmov x21,x0\\nblr x16\\n");
          } else if (carrier && resume_emit_capture_[j - 1u]) {
            emit_c("mov x21,x"); emit_u64_dec(carrier);
            emit_c("\\nblr x16\\nmov x"); emit_u64_dec(carrier); emit_c(",x21\\n");
          } else {
            emit_c("blr x16\\n");
          }
          emit_c("mov x9,#"); emit_u64_dec(j);
          emit_c("\\nb 1b\\n3:\\n\"\n");
        }
      }
      if (opts_.forward_joined_result) {
        // #10016, test_scaled_call_result. Keep only the helper's
        // computed S0. Restore all other results from the final BL.
        if (opts_.forward_joined_result_keep_s0) {
          emit_c("        \"brk #0\\n2: ldp x0,x1,[sp]\\nldr q1,[sp,#192]\\n"
                 "ldp q2,q3,[sp,#208]\\nfmov s0,s0\\n\"\n");
        } else if (opts_.forward_joined_result_keep_x0) {
          emit_c("        \"brk #0\\n2: ldr x1,[sp,#8]\\nldp q0,q1,[sp,#176]\\n"
                 "ldp q2,q3,[sp,#208]\\n\"\n");
        } else {
          emit_c("        \"brk #0\\n2: ldp x0,x1,[sp]\\nldp q0,q1,[sp,#176]\\n"
                 "ldp q2,q3,[sp,#208]\\n\"\n");
        }
      } else {
        emit_c("        \"brk #0\\n2:\\n\"\n");
      }
      // #10016, test_receiver_record_tail. The indirect receiver
      // thunk has no computation after BLR. Also preserve the wider Swift
      // result lanes across the final private-body invocation.
      if (opts_.forward_joined_result && f.resume_count == 1u &&
          f.resume_sites[0].indirect_target_is_x8 && f.resume_sites[0].x20_expr) {
        emit_c("        \"ldp x2,x3,[sp,#16]\\nldp x4,x5,[sp,#32]\\nldp x6,x7,[sp,#48]\\n"
               "ldr x8,[sp,#64]\\nldp q4,q5,[sp,#240]\\nldp q6,q7,[sp,#272]\\n\"\n");
      }
      // #10016, test_joined_stack_s_pair. LDP S has a signed scaled
      // offset too short to span the bank. Use two zero-extending LDRs.
      if (opts_.joined_s_pair_offset) {
        emit_c("        \"ldr s0,[sp,#");
        emit_u64_dec(bank_bytes + opts_.joined_s_pair_offset);
        emit_c("]\\nldr s1,[sp,#");
        emit_u64_dec(bank_bytes + opts_.joined_s_pair_offset + 4u);
        emit_c("]\\n\"\n");
      }
      // #10016, test_resume_conditional_self_bank. After BL self the
      // outer stub will save these registers again. Keep the scalar GP
      // result in X0 and restore the inner bank before releasing it,
      // otherwise the private C body's arguments leak into later calls.
      if ((f.resume_recursive_gp || f.resume_record_q_offset || f.resume_dual_error || f.resume_mixed_receiver) && !opts_.forward_joined_result) {
        emit_c("        \"ldr x1,[sp,#8]\\nldp x2,x3,[sp,#16]\\nldp x4,x5,[sp,#32]\\n"
               "ldp x6,x7,[sp,#48]\\nldr x8,[sp,#64]\\n\"\n"
               "        \"ldp q0,q1,[sp,#176]\\nldp q2,q3,[sp,#208]\\n"
               "ldp q4,q5,[sp,#240]\\nldp q6,q7,[sp,#272]\\n\"\n");
      }
      if (carrier) {
        emit_c("        \"mov x21,x"); emit_u64_dec(carrier); emit_c("\\n\"\n");
      }
      if (f.resume_record_q_offset) {
        // Preserve the BL result on error. On success X8 and Q0 hold the
        // same local fields that the C body just copied to the receiver.
        emit_c("        \"cbnz x21,4f\\nldr x8,[sp,#");
        emit_u64_dec(bank_bytes + f.resume_record_q_offset - 8u);
        emit_c("]\\nldr q0,[sp,#");
        emit_u64_dec(bank_bytes + f.resume_record_q_offset);
        emit_c("]\\n4:\\n\"\n");
      }
      // #10016, test_resume_saved_second_result. The stack here still
      // includes the register bank. Reload only on the final return path.
      if (f.resume_result_x1_offset) {
        emit_c("        \"ldr x1,[sp,#");
        emit_u64_dec(bank_bytes + f.resume_result_x1_offset);
        emit_c("]\\n\"\n");
      }
      for (uint32_t p = 0u; p < f.resume_fp_pair_count; ++p) {
        const uint32_t a = f.resume_fp_pairs[p][0], b = f.resume_fp_pairs[p][1];
        const uint32_t fp_neg = (f.resume_bytes - 16u) - f.resume_fp_pair_offs[p];
        emit_c("        \"ldp d"); emit_u64_dec(a); emit_c(",d"); emit_u64_dec(b);
        emit_c(",[x29,#-"); emit_u64_dec(fp_neg); emit_c("]\\n.cfi_restore d");
        emit_u64_dec(a); emit_c("\\n.cfi_restore d"); emit_u64_dec(b); emit_c("\\n\"\n");
      }
      for (uint32_t p = 0u; p < f.resume_pair_count; ++p) {
        const uint32_t a = f.resume_pairs[p][0], b = f.resume_pairs[p][1];
        const uint32_t fp_neg = (f.resume_bytes - 16u) - f.resume_pair_offs[p];
        if (f.resume_mixed_receiver && !p) {
          emit_c("        \"mov x21,x28\\nldr x28,[x29,#-"); emit_u64_dec(fp_neg - 8u);
          emit_c("]\\n.cfi_restore x28\\nldr d8,[x29,#-"); emit_u64_dec(fp_neg);
          emit_c("]\\n.cfi_restore d8\\n\"\n");
          continue;
        }
        if (f.resume_dual_error && !p) {
          emit_c("        \"ldr x"); emit_u64_dec(a); emit_c(",[x29,#-"); emit_u64_dec(fp_neg);
          emit_c("]\\n.cfi_restore x"); emit_u64_dec(a); emit_c("\\n\"\n");
          continue;
        }
        if (f.resume_split_base_save && !p) {
          emit_c("        \"ldr x"); emit_u64_dec(a); emit_c(",[x29,#-");
          emit_u64_dec(fp_neg); emit_c("]\\n.cfi_restore x");
          emit_u64_dec(a); emit_c("\\nldr x21,[x29,#-"); emit_u64_dec(f.resume_bytes - 16u);
          emit_c("]\\n.cfi_restore x21\\n\"\n");
          continue;
        }
        if (f.resume_allocated_error) {
          emit_c("        \"ldr x19,[x29,#-16]\\n.cfi_restore x19\\n\"\n");
          continue;
        }
        emit_c("        \"ldp x"); emit_u64_dec(a); emit_c(",x"); emit_u64_dec(b);
        emit_c(",[x29,#-"); emit_u64_dec(fp_neg); emit_c("]\\n.cfi_restore x");
        emit_u64_dec(a); emit_c("\\n.cfi_restore x"); emit_u64_dec(b); emit_c("\\n\"\n");
      }
      if (extra > 0u) {
        emit_c("        \"mov sp,x29\\n.cfi_def_cfa_register sp\\nldp x29,x30,[sp],#16\\n.cfi_def_cfa_offset ");
        emit_u64_dec(extra);
        emit_c("\\n.cfi_restore x29\\n.cfi_restore x30\\nadd sp, sp, #");
        emit_u64_dec(extra);
        emit_c("\\n.cfi_def_cfa_offset 0\\nret\\n.cfi_endproc\\n\");\n");
      } else {
        emit_c(R"asm(        "mov sp,x29\n.cfi_def_cfa_register sp\nldp x29,x30,[sp],#16\n.cfi_def_cfa_offset 0\n"
        ".cfi_restore x29\n.cfi_restore x30\nret\n.cfi_endproc\n");
)asm");
      }
      return;
    }
    emit_c("#ifndef HEX_A64_SYMBOL\n#ifdef __APPLE__\n#define HEX_A64_SYMBOL(x) \"_\" #x\n"
           "#else\n#define HEX_A64_SYMBOL(x) #x\n#endif\n#endif\n");
    emit_c("__asm__(\".text\\n.p2align 2\\n.globl \" HEX_A64_SYMBOL(");
    emit_sv(name);
    emit_c(") \"\\n\"\n        HEX_A64_SYMBOL(");
    emit_sv(name);
    emit_c(R"asm() ":\n.cfi_startproc\n"
        "stp x29, x30, [sp,#-16]!\n.cfi_def_cfa_offset 16\n.cfi_offset x29, -16\n.cfi_offset x30, -8\n"
        "mov x29, sp\n.cfi_def_cfa_register x29\nsub sp, sp, #)asm");
    emit_u64_dec(f.resume_bytes - 16u);
    emit_c(R"asm(\n"
        "stp x20, x19, [x29,#-16]\n.cfi_offset x20, -32\n.cfi_offset x19, -24\n"
        "mov x19, x0\nmov x9, #0\n"
        "1: sub sp, sp, #224\nstp x0,x1,[sp]\nstp x2,x3,[sp,#16]\n"
        "stp x4,x5,[sp,#32]\nstp x6,x7,[sp,#48]\nstp x8,xzr,[sp,#64]\n"
        "stp xzr,x20,[sp,#80]\nstp q0,q1,[sp,#96]\nstp q2,q3,[sp,#128]\n"
        "stp q4,q5,[sp,#160]\nstp q6,q7,[sp,#192]\n"
        "mov x0,sp\nadd x1,sp,#224\nmov x2,x9\nmov x3,x19\nbl " HEX_A64_SYMBOL()asm");
    emit_sv(body_name_);
    emit_c(R"asm() "\n"
        "ldr x12,[sp,#80]\ncbz x12,2f\nldp x0,x1,[sp]\nldp x2,x3,[sp,#16]\n"
        "ldp x4,x5,[sp,#32]\nldp x6,x7,[sp,#48]\nldp x8,x16,[sp,#64]\nldr x20,[sp,#88]\n"
        "ldp q0,q1,[sp,#96]\nldp q2,q3,[sp,#128]\nldp q4,q5,[sp,#160]\nldp q6,q7,[sp,#192]\n"
        "add sp,sp,#224\n"
)asm");
    for (uint32_t j = 1u; j <= f.resume_count; ++j) {
      emit_c("        \"cmp x12,#"); emit_u64_dec(j);
      emit_c("\\nb.ne 3f\\nblr x16\\nmov x9,#"); emit_u64_dec(j);
      emit_c("\\nb 1b\\n3:\\n\"\n");
    }
    emit_c(R"asm(        "brk #0\n2: ldp x20,x19,[x29,#-16]\n.cfi_restore x19\n.cfi_restore x20\n"
        "mov sp,x29\n.cfi_def_cfa_register sp\nldp x29,x30,[sp],#16\n.cfi_def_cfa_offset 0\n"
        ".cfi_restore x29\n.cfi_restore x30\nret\n.cfi_endproc\n");
)asm");
  }

  void emit_resume_locals(const CFuncAst& f) {
    if (f.resume_x8_general) {
      uint32_t saved_off[31]{};
      saved_off[29] = f.resume_bytes - 16u;
      saved_off[30] = f.resume_bytes - 8u;
      for (uint32_t p = 0u; p < f.resume_pair_count; ++p) {
        saved_off[f.resume_pairs[p][0]] = f.resume_pair_offs[p];
        saved_off[f.resume_pairs[p][1]] =
            f.resume_split_base_save && !p ? 0u : f.resume_pair_offs[p] + 8u;
      }
      uint32_t saved_fp_off[8]{};
      if (f.resume_mixed_receiver) {
        saved_off[28] = f.resume_pair_offs[0] + 8u;
        saved_fp_off[0] = f.resume_pair_offs[0];
      }
      for (uint32_t p = 0u; p < f.resume_fp_pair_count; ++p) {
        saved_fp_off[f.resume_fp_pairs[p][0] - 8u] = f.resume_fp_pair_offs[p];
        saved_fp_off[f.resume_fp_pairs[p][1] - 8u] = f.resume_fp_pair_offs[p] + 8u;
      }
      const uint32_t gp_count = static_cast<uint32_t>(__builtin_popcount(f.arm64_stack_saved_gp));
      const uint32_t fp_count = static_cast<uint32_t>(__builtin_popcount(f.arm64_stack_saved_fp));
      const uint32_t vis = f.param_count - gp_count - fp_count;
      uint32_t reg_order[12]{};
      uint32_t rc = 0u;
      for (uint32_t r = 19u; r <= 30u; ++r)
        if (f.arm64_stack_saved_gp & (1u << r)) reg_order[rc++] = r;
      uint32_t fp_reg_order[8]{};
      uint32_t frc = 0u;
      for (uint32_t r = 8u; r <= 15u; ++r)
        if (f.arm64_stack_saved_fp & (1u << (r - 8u))) fp_reg_order[frc++] = r;
      uint32_t vis_gp_idx = 0u, vis_fp_idx = 0u;
      for (uint32_t j = 0u; j < f.param_count; ++j) {
        const auto& param = f.params[j];
        if (j < vis) {
          const bool is_fp = !param.type.ptr_depth &&
              ((param.type.kind == CTYPE_FLOAT && (param.type.width_bits == 32u || param.type.width_bits == 64u)) ||
               is_resume_vec64_type(param.type) || is_resume_vec128_type(param.type));
          if (param.name == hex::StringView("in_x8", 5u)) {
            emit_c("    "); emit_type(param.type); emit_ch(' '); emit_sv(param.name);
            emit_c(" = ("); emit_type(param.type); emit_ch(')');
            emit_sv(frame_out_); emit_c("[8];\n");
          } else if (is_fp) {
            const uint32_t bytes = is_resume_vec128_type(param.type) ? 16u
                : (is_resume_vec64_type(param.type) ? 8u : (param.type.width_bits == 32u ? 4u : 8u));
            emit_c("    "); emit_type(param.type); emit_ch(' '); emit_sv(param.name);
            emit_c("; __builtin_memcpy(&"); emit_sv(param.name); emit_c(", &");
            emit_sv(frame_out_); emit_ch('['); emit_u64_dec(22u + 2u * vis_fp_idx++); emit_c("], ");
            emit_u64_dec(bytes); emit_c(");\n");
          } else {
            emit_c("    "); emit_type(param.type); emit_ch(' '); emit_sv(param.name);
            emit_c(" = ("); emit_type(param.type); emit_ch(')');
            emit_sv(frame_out_); emit_ch('['); emit_u64_dec(vis_gp_idx++); emit_c("];\n");
          }
        } else if (f.resume_outgoing_error && j < vis + gp_count && reg_order[j - vis] == 20u) {
          emit_c("    "); emit_type(param.type); emit_ch(' '); emit_sv(param.name);
          emit_c(" = ("); emit_type(param.type); emit_ch(')'); emit_sv(frame_out_); emit_c("[14];\n");
        } else if (j < vis + gp_count) {
          emit_c("    "); emit_type(param.type); emit_ch(' '); emit_sv(param.name);
          const uint32_t reg = reg_order[j - vis];
          emit_c(" = ("); emit_type(param.type);
          if (f.resume_mixed_receiver && reg == 21u) {
            emit_ch(')'); emit_sv(frame_out_); emit_c("[12];\n");
          } else if (f.resume_record_q_offset && (reg == 20u || reg == 21u)) {
            emit_ch(')'); emit_sv(frame_out_); emit_ch('['); emit_u64_dec(reg - 8u); emit_c("];\n");
          } else if (f.resume_bank_receiver && reg == 20u) {
            emit_ch(')'); emit_sv(frame_out_); emit_c("[11];\n");
          } else if (f.resume_allocated_error && reg == 20u) {
            emit_ch(')'); emit_sv(frame_out_); emit_c("[13];\n");
          } else {
            emit_c(")*(uint64_t *)(stack_frame + ");
            emit_u64_dec(saved_off[reg]); emit_c(");\n");
          }
        } else {
          emit_c("    "); emit_type(param.type); emit_ch(' '); emit_sv(param.name);
          emit_c(" = *(double *)(stack_frame + ");
          emit_u64_dec(saved_fp_off[fp_reg_order[j - vis - gp_count] - 8u]); emit_c(");\n");
        }
      }
      resume_emit_seq_ = 0u;
      emit_c("    switch ("); emit_sv(resume_pc_); emit_c(") {\n");
      for (uint32_t j = 1u; j <= resume_emit_total_; ++j) {
        if (resume_emit_is_tail_[j - 1u]) continue;
        emit_c("    case "); emit_u64_dec(j);
        emit_c(": goto hex_resume_"); emit_u64_dec(j); emit_c(";\n");
      }
      emit_c("    }\n");
      for (uint32_t j = 0u; j < f.local_count; ++j) {
        if (!f.locals[j].init) continue;
        emit_c("    ");
        emit_sv(f.locals[j].name);
        emit_c(" = ");
        const CExpr* init_e = unwrap_cast(f.locals[j].init, 0u);
        emit_assigned_value(f.locals[j].type, init_e, 0u);
        emit_c(";\n");
      }
      return;
    }
    const auto count = f.param_count - 4u;
    const uint32_t saved[] = {24u, 32u, 16u, 8u};
    for (uint32_t j = 0u; j < f.param_count; ++j) {
      const auto& param = f.params[j];
      emit_c("    "); emit_type(param.type); emit_ch(' '); emit_sv(param.name);
      emit_c(" = ("); emit_type(param.type); emit_ch(')');
      if (!j) emit_sv(resume_gp0_);
      else if (j < count) {
        emit_sv(frame_out_); emit_ch('['); emit_u64_dec(j); emit_ch(']');
      } else {
        emit_c("*(uint64_t *)(stack_frame + ");
        emit_u64_dec(f.resume_bytes - saved[j - count]); emit_ch(')');
      }
      emit_c(";\n");
    }
    emit_c("    switch ("); emit_sv(resume_pc_); emit_c(") {\n");
    for (uint32_t j = 1; j <= f.resume_count; ++j) {
      emit_c("    case "); emit_u64_dec(j);
      emit_c(": goto hex_resume_"); emit_u64_dec(j); emit_c(";\n");
    }
    emit_c("    }\n");
  }

  void emit_resume_call(const CStmt* stmt, const CExpr* e, const CExpr* raw_e, const CExpr* lhs, uint32_t id, uint32_t indent, uint32_t depth) {
    const auto& site = cur_func_->resume_sites[id - 1u];
    if (cur_func_->resume_x8_general) {
      auto field = [&](uint32_t index) {
        emit_sv(frame_out_); emit_ch('['); emit_u64_dec(index); emit_ch(']');
      };
      auto store = [&](uint32_t index) {
        emit_indent(indent); field(index); emit_c(" = ");
      };
      if (site.receiver_slot) {
        store(site.receiver_slot);
        if (site.x20_expr) {
          emit_c("(uint64_t)("); emit_expr(site.x20_expr, depth + 1u); emit_c(");\n");
        } else {
          emit_c("(uint64_t)(stack_frame + "); emit_u64_dec(site.receiver_offset); emit_c(");\n");
        }
      } else if (resume_x20_reserved_slot_ && !cur_func_->resume_error_slot && !site.keep_receiver) {
        store(resume_x20_reserved_slot_);
        emit_c("*(uint64_t *)(stack_frame + "); emit_u64_dec(resume_x20_saved_off_); emit_c(");\n");
      }
      if (site.temp_x21) {
        store(11u); emit_c("(uint64_t)("); emit_expr(site.temp_x21, depth + 1u); emit_c(");\n");
      }
      if (site.clear_error_slot) { store(site.clear_error_slot); emit_c("0;\n"); }
      if (site.error_arg_slot) { store(0u); field(site.error_arg_slot); emit_c(";\n"); }
      const uint32_t gp_limit = site.gp_arg_count < e->arg_count ? site.gp_arg_count : e->arg_count;
      for (uint32_t j = site.error_arg_slot ? 1u : 0u; j < gp_limit; ++j) {
        store(j);
        if (site.arg_u32_mask & (1u << j)) emit_c("(uint64_t)(uint32_t)(");
        else emit_c("(uint64_t)(");
        emit_expr(e->args[j], depth + 1u); emit_c(");\n");
      }
      for (uint32_t r = gp_limit; r < 8u; ++r) {
        if (!(site.extra_gp_mask & (1u << r))) continue;
        store(r);
        if ((site.arg_u32_mask & (1u << r)) && site.extra_gp_exprs[r]->type.ptr_depth == 0u)
          emit_c("(uint64_t)(uint32_t)(");
        else emit_c("(uint64_t)(");
        emit_expr(site.extra_gp_exprs[r], depth + 1u); emit_c(");\n");
      }
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (!(site.vec_mask & (1u << r))) continue;
        const auto* ve = site.vec_exprs[r];
        const uint32_t bank_idx = 22u + 2u * r;
        if (is_resume_vec128_type(ve->type)) {
          emit_indent(indent); emit_c("{\n");
          emit_indent(indent + 1u); emit_c("hex_vec128_t "); emit_sv(resume_tmp_);
          emit_c(" = "); emit_expr(ve, depth + 1u); emit_c(";\n");
          emit_indent(indent + 1u); emit_c("__builtin_memcpy(&"); field(bank_idx);
          emit_c(", &"); emit_sv(resume_tmp_); emit_c(", 16);\n");
          emit_indent(indent); emit_c("}\n");
        } else if (is_resume_vec64_type(ve->type)) {
          emit_indent(indent); emit_c("{\n");
          emit_indent(indent + 1u); emit_c("hex_vec64_t "); emit_sv(resume_tmp_);
          emit_c(" = "); emit_expr(ve, depth + 1u); emit_c(";\n");
          emit_indent(indent + 1u); emit_c("__builtin_memcpy(&"); field(bank_idx);
          emit_c(", &"); emit_sv(resume_tmp_); emit_c(", 8);\n");
          emit_indent(indent + 1u); field(bank_idx + 1u); emit_c(" = 0;\n");
          emit_indent(indent); emit_c("}\n");
        } else if (ve->type.ptr_depth == 0u && ve->type.kind == CTYPE_FLOAT) {
          const bool is_f32 = ve->type.width_bits == 32u;
          emit_indent(indent); emit_c("{\n");
          emit_indent(indent + 1u); emit_c(is_f32 ? "float " : "double ");
          emit_sv(resume_tmp_); emit_c(" = "); emit_expr(ve, depth + 1u); emit_c(";\n");
          emit_indent(indent + 1u); field(bank_idx); emit_c(" = 0;\n");
          emit_indent(indent + 1u); field(bank_idx + 1u); emit_c(" = 0;\n");
          emit_indent(indent + 1u); emit_c("__builtin_memcpy(&"); field(bank_idx);
          emit_c(", &"); emit_sv(resume_tmp_); emit_c(is_f32 ? ", 4);\n" : ", 8);\n");
          emit_indent(indent); emit_c("}\n");
        } else if (ve->type.width_bits == 128u) {
          emit_indent(indent); emit_c("{\n");
          emit_indent(indent + 1u); emit_c("unsigned __int128 "); emit_sv(resume_tmp_);
          emit_c(" = (unsigned __int128)("); emit_expr(ve, depth + 1u); emit_c(");\n");
          emit_indent(indent + 1u); emit_c("__builtin_memcpy(&"); field(bank_idx);
          emit_c(", &"); emit_sv(resume_tmp_); emit_c(", 16);\n");
          emit_indent(indent); emit_c("}\n");
        } else {
          store(bank_idx);
          if (ve->type.width_bits == 32u) emit_c("(uint64_t)(uint32_t)(");
          else emit_c("(uint64_t)(");
          emit_expr(ve, depth + 1u); emit_c(");\n");
          store(bank_idx + 1u); emit_c("0;\n");
        }
      }
      store(9u); emit_c("(uint64_t)(");
      if (site.indirect) emit_expr(e->lhs, depth + 1u);
      else if (e->lhs && e->lhs->kind == CEXPR_CAST && e->lhs->lhs && e->lhs->lhs->kind == CEXPR_VAR)
        emit_sv(e->lhs->lhs->text);
      else emit_sv(e->text);
      emit_c(");\n");
      if (site.has_result_offset) {
        store(8u); emit_c("(uint64_t)(stack_frame + "); emit_u64_dec(site.result_offset); emit_c(");\n");
      } else if (site.x8_expr) {
        store(8u); emit_c("(uint64_t)("); emit_expr(site.x8_expr, depth + 1u); emit_c(");\n");
      } else if (site.indirect && site.indirect_target_is_x8) {
        store(8u); field(9u); emit_c(";\n");
      }
      uint32_t occ = 0u;
      for (uint32_t oi = 0u; oi < resume_occ_count_; ++oi) {
        if (resume_occs_[oi].stmt == stmt) { occ = oi; break; }
      }
      const uint32_t emit_id = ++resume_emit_seq_;
      if (site.is_tail) {
        store(10u); emit_u64_dec(emit_id); emit_c(";\n");
        emit_indent(indent);
        if (cur_func_->ret_type.kind == CTYPE_VOID && cur_func_->ret_type.ptr_depth == 0u) emit_c("return;\n");
        else emit_c("return 0;\n");
        return;
      }
      const uint32_t reg_spills = static_cast<uint32_t>(cur_func_->resume_pair_count) * 2u;
      const uint32_t usable_gp_spills = reg_spills - (resume_x20_reserved_slot_ ? 1u : 0u) -
          (cur_func_->resume_mixed_receiver ? 2u : 0u) -
          (cur_func_->resume_error_carrier_slot ? 1u : 0u) - ((cur_func_->resume_odd_error_frame || cur_func_->resume_dual_error) ? 1u : 0u);
      const uint32_t usable_fp_spills =
          resume_use_fp_spills_ ? static_cast<uint32_t>(cur_func_->resume_fp_pair_count) * 2u : 0u;
      const uint32_t usable_reg_spills = usable_gp_spills + usable_fp_spills;
      auto spill_bank_slot = [&](uint32_t k) -> uint32_t {
        if (k < usable_gp_spills) {
          uint32_t slot = 12u + k + (cur_func_->resume_mixed_receiver ? 2u : 0u);
          if ((cur_func_->resume_odd_error_frame || cur_func_->resume_dual_error) && slot >= 13u) ++slot;
          const uint32_t carrier = cur_func_->resume_error_carrier_slot;
          if (carrier && carrier < resume_x20_reserved_slot_ && slot >= carrier) ++slot;
          if (resume_x20_reserved_slot_ && slot >= resume_x20_reserved_slot_) ++slot;
          if (carrier && carrier > resume_x20_reserved_slot_ && slot >= carrier) ++slot;
          return slot;
        }
        return 38u + (k - usable_gp_spills);
      };
      auto emit_slot_lval = [&](uint32_t s) {
        if (s < usable_reg_spills) {
          field(spill_bank_slot(s));
        } else {
          const uint32_t off = cur_func_->resume_bytes + (s - usable_reg_spills) * 8u;
          emit_c("*(uint64_t*)(stack_frame + "); emit_u64_dec(off); emit_ch(')');
        }
      };
      auto emit_slot_rval = [&](uint32_t s) {
        if (s < usable_reg_spills) {
          field(spill_bank_slot(s));
        } else {
          const uint32_t off = cur_func_->resume_bytes + (s - usable_reg_spills) * 8u;
          emit_c("(*(uint64_t*)(stack_frame + "); emit_u64_dec(off); emit_c("))");
        }
      };
      const uint32_t scnt = resume_occs_[occ].spill_cnt;
      uint32_t save_slot = 0u;
      for (uint32_t k = 0u; k < scnt; ++k) {
        const uint32_t v = resume_occs_[occ].spill_vars[k];
        if (resume_occs_[occ].receiver_var_plus_one == v + 1u) continue;
        const auto& decl = (v < cur_func_->param_count)
                               ? cur_func_->params[v]
                               : cur_func_->locals[v - cur_func_->param_count];
        const bool is_int128 = !decl.type.ptr_depth &&
                               (decl.type.kind == CTYPE_UINT || decl.type.kind == CTYPE_INT) &&
                               decl.type.width_bits == 128u;
        const bool is_fp_spill = !decl.type.ptr_depth && decl.type.kind == CTYPE_FLOAT;
        if (is_int128 && resume_u128_narrow_ && resume_u128_narrow_[v]) {
          emit_indent(indent); emit_slot_lval(save_slot);
          emit_c(" = (uint64_t)(unsigned __int128)("); emit_sv(decl.name); emit_c(");\n");
          ++save_slot;
        } else if (is_int128) {
          emit_indent(indent); emit_slot_lval(save_slot);
          emit_c(" = (uint64_t)(unsigned __int128)("); emit_sv(decl.name); emit_c(");\n");
          emit_indent(indent); emit_slot_lval(save_slot + 1u);
          emit_c(" = (uint64_t)((unsigned __int128)("); emit_sv(decl.name); emit_c(") >> 64);\n");
          save_slot += 2u;
        } else if (save_slot < usable_reg_spills) {
          const uint32_t bslot = spill_bank_slot(save_slot);
          if (is_fp_spill) {
            const uint32_t bytes = decl.type.width_bits == 32u ? 4u : 8u;
            emit_indent(indent);
            if (bytes == 4u) { field(bslot); emit_c(" = 0ULL; "); }
            emit_c("__builtin_memcpy(&"); field(bslot); emit_c(", &");
            emit_sv(decl.name); emit_c(", "); emit_u64_dec(bytes); emit_c(");\n");
          } else {
            store(bslot); emit_c("(uint64_t)("); emit_sv(decl.name); emit_c(");\n");
          }
          ++save_slot;
        } else {
          const uint32_t off = cur_func_->resume_bytes + (save_slot - usable_reg_spills) * 8u;
          emit_indent(indent);
          if (is_fp_spill) {
            const uint32_t bytes = decl.type.width_bits == 32u ? 4u : 8u;
            if (bytes == 4u) { emit_c("*(uint64_t*)(stack_frame + "); emit_u64_dec(off); emit_c(") = 0ULL; "); }
            emit_c("__builtin_memcpy(stack_frame + "); emit_u64_dec(off); emit_c(", &");
            emit_sv(decl.name); emit_c(", "); emit_u64_dec(bytes); emit_c(");\n");
          } else {
            emit_c("*(uint64_t*)(stack_frame + ");
            emit_u64_dec(off); emit_c(") = (uint64_t)("); emit_sv(decl.name); emit_c(");\n");
          }
          ++save_slot;
        }
      }
      store(10u); emit_u64_dec(emit_id); emit_c(";\n");
      emit_indent(indent);
      if (cur_func_->ret_type.kind == CTYPE_VOID && cur_func_->ret_type.ptr_depth == 0u) emit_c("return;\n");
      else emit_c("return 0;\n");
      emit_indent(indent); emit_c("hex_resume_"); emit_u64_dec(emit_id); emit_c(": ;\n");
      uint32_t load_slot = 0u;
      for (uint32_t k = 0u; k < scnt; ++k) {
        const uint32_t v = resume_occs_[occ].spill_vars[k];
        const auto& decl = (v < cur_func_->param_count)
                               ? cur_func_->params[v]
                               : cur_func_->locals[v - cur_func_->param_count];
        const bool is_int128 = !decl.type.ptr_depth &&
                               (decl.type.kind == CTYPE_UINT || decl.type.kind == CTYPE_INT) &&
                               decl.type.width_bits == 128u;
        const bool is_fp_spill = !decl.type.ptr_depth && decl.type.kind == CTYPE_FLOAT;
        if (is_int128 && resume_u128_narrow_ && resume_u128_narrow_[v]) {
          emit_indent(indent); emit_sv(decl.name); emit_c(" = (unsigned __int128)(");
          emit_slot_rval(load_slot); emit_c(");\n");
          ++load_slot;
        } else if (is_int128) {
          emit_indent(indent); emit_sv(decl.name); emit_c(" = ("); emit_type(decl.type);
          emit_c(")(((unsigned __int128)("); emit_slot_rval(load_slot + 1u);
          emit_c(") << 64) | (unsigned __int128)("); emit_slot_rval(load_slot); emit_c("));\n");
          load_slot += 2u;
        } else if (is_fp_spill) {
          const uint32_t bytes = decl.type.width_bits == 32u ? 4u : 8u;
          emit_indent(indent); emit_c("__builtin_memcpy(&"); emit_sv(decl.name); emit_c(", ");
          if (load_slot < usable_reg_spills) { emit_ch('&'); field(spill_bank_slot(load_slot)); }
          else { emit_c("stack_frame + "); emit_u64_dec(cur_func_->resume_bytes + (load_slot - usable_reg_spills) * 8u); }
          emit_c(", "); emit_u64_dec(bytes); emit_c(");\n");
          ++load_slot;
        } else {
          emit_indent(indent); emit_sv(decl.name); emit_c(" = (");
          emit_type(decl.type); emit_ch(')');
          if (resume_occs_[occ].receiver_var_plus_one == v + 1u)
            field(resume_x20_reserved_slot_);
          else
            emit_slot_rval(load_slot++);
          emit_c(";\n");
        }
      }
      // #10016 (3040), test_joined_double_copy. The only accepted
      // restoration is the second visible GP pointer, saved across this
      // call by the normal spill planner. Never reuse the callee's X1.
      if (opts_.restore_entry_x1_site == id) {
        bool reloaded = false;
        for (uint32_t k = 0u; k < scnt; ++k)
          reloaded |= resume_occs_[occ].spill_vars[k] == 1u;
        if (!reloaded || cur_func_->param_count < 2u ||
            !cur_func_->params[0].type.ptr_depth || !cur_func_->params[1].type.ptr_depth ||
            !opts_.forward_joined_result_keep_x0) {
          declaration_conflict_ = true;
          return;
        }
        store(1u); emit_c("(uint64_t)"); emit_sv(cur_func_->params[1].name); emit_c(";\n");
      }
      const uint32_t rcnt = resume_occs_[occ].remat_cnt;
      for (uint32_t k = 0u; k < rcnt; ++k) {
        const uint32_t v = resume_occs_[occ].remat_vars[k];
        const auto& decl = cur_func_->locals[v - cur_func_->param_count];
        emit_indent(indent); emit_sv(decl.name); emit_c(" = ");
        emit_expr(resume_remat_expr_[v], depth + 1u); emit_c(";\n");
      }
      if (site.saved_d) {
        for (uint32_t k = 0; k < 4u; ++k) {
          emit_indent(indent);
          emit_c("__builtin_memcpy(&"); emit_expr(site.saved_d[k], depth + 1u);
          emit_c(", &"); field(22u + k * 2u); emit_c(", 8);\n");
        }
      }
      if (lhs) {
        emit_indent(indent);
        if (!lhs->type.ptr_depth && lhs->type.kind == CTYPE_CUSTOM &&
            lhs->type.custom_name == hex::StringView("hex_ret_gp2_t", 13u)) {
          emit_expr(lhs, depth + 1u);
          emit_c(" = (hex_ret_gp2_t){ "); field(0u); emit_c(", "); field(1u); emit_c(" };\n");
        } else if (!lhs->type.ptr_depth && lhs->type.kind == CTYPE_CUSTOM &&
                   lhs->type.custom_name == hex::StringView("hex_ret_gp3_t", 13u)) {
          emit_expr(lhs, depth + 1u);
          emit_c(" = (hex_ret_gp3_t){ "); field(0u); emit_c(", "); field(1u); emit_c(", ");
          field(2u); emit_c(" };\n");
        } else if (!lhs->type.ptr_depth && lhs->type.kind == CTYPE_CUSTOM &&
                   lhs->type.custom_name == hex::StringView("hex_ret_gp4_t", 13u)) {
          emit_expr(lhs, depth + 1u);
          emit_c(" = (hex_ret_gp4_t){ "); field(0u); emit_c(", "); field(1u); emit_c(", ");
          field(2u); emit_c(", "); field(3u); emit_c(" };\n");
        } else if (raw_e == e && !lhs->type.ptr_depth && lhs->type.kind == CTYPE_CUSTOM &&
                   (lhs->type.custom_name == hex::StringView("hex_ret_f32x2_t", 15u) ||
                    lhs->type.custom_name == hex::StringView("hex_ret_f64x2_t", 15u))) {
          // #10016, test_resume_saved_triples. Both HFAs use the low
          // part of Q0 and Q1. Preserve the scalar bit pattern.
          const auto bytes = lhs->type.custom_name == hex::StringView("hex_ret_f32x2_t", 15u) ? 4u : 8u;
          emit_c("__builtin_memcpy(&"); emit_expr(lhs, depth + 1u); emit_c(".f0, &");
          field(22u); emit_c(", "); emit_u64_dec(bytes); emit_c(");\n");
          emit_indent(indent);
          emit_c("__builtin_memcpy(&"); emit_expr(lhs, depth + 1u); emit_c(".f1, &");
          field(24u); emit_c(", "); emit_u64_dec(bytes); emit_c(");\n");
        } else if (raw_e == e && !lhs->type.ptr_depth && lhs->type.kind == CTYPE_FLOAT) {
          const uint32_t bytes = lhs->type.width_bits == 32u ? 4u : 8u;
          emit_c("__builtin_memcpy(&"); emit_expr(lhs, depth + 1u); emit_c(", &");
          field(22u); emit_c(", "); emit_u64_dec(bytes); emit_c(");\n");
        } else {
          emit_expr(lhs, depth + 1u);
          emit_c(" = ("); emit_type(lhs->type); emit_ch(')');
          for (const CExpr* c = raw_e; c && c != e; c = c->lhs) {
            emit_ch('('); emit_type(c->type); emit_ch(')');
          }
          field(0u); emit_c(";\n");
        }
      }
      if (stmt && (stmt->resume_write == 8u || stmt->resume_write == 32u)) {
        emit_indent(indent);
        field(8u);
        emit_c(stmt->resume_write == 32u ? " = (uint32_t)" : " = ");
        field(0u);
        emit_c(";\n");
      }
      return;
    }
    auto field = [&](uint32_t index) {
      emit_sv(frame_out_); emit_ch('['); emit_u64_dec(index); emit_ch(']');
    };
    auto store = [&](uint32_t index) {
      emit_indent(indent); field(index); emit_c(" = ");
    };
    for (uint32_t j = 0u; j < e->arg_count; ++j) {
      store(j); emit_c("(uint64_t)("); emit_expr(e->args[j], depth + 1u); emit_c(");\n");
    }
    store(9u); emit_c("(uint64_t)(");
    if (site.indirect) emit_expr(e->lhs, depth + 1u);
    else emit_sv(e->text);
    emit_c(");\n");
    if (site.indirect) {
      store(8u); field(9u); emit_c(";\n");
      store(11u); field(0u); emit_c(";\n");
    } else if (site.result_offset) {
      store(8u); emit_c("(uint64_t)(stack_frame + "); emit_u64_dec(site.result_offset); emit_c(");\n");
    }
    store(10u); emit_u64_dec(id); emit_c(";\n");
    emit_indent(indent); emit_c("return 0;\n");
    emit_indent(indent); emit_c("hex_resume_"); emit_u64_dec(id); emit_c(": ;\n");
    auto restore = [&](const CExpr* var, uint32_t index) {
      if (!var) return;
      emit_indent(indent); emit_expr(var, depth + 1u); emit_c(" = ("); emit_type(var->type);
      emit_ch(')'); field(index); emit_c(";\n");
    };
    restore(resume_local_[id - 1u], 11u);
    restore(lhs, 0u);
  }

  static bool is_resume_scalar_type(const CType& t) {
    if (is_data_ptr(t)) return true;
    if (is_gp_int(t) && t.width_bits <= 64u) return true;
    if (t.ptr_depth == 0u && t.kind == CTYPE_FLOAT &&
        (t.width_bits == 32u || t.width_bits == 64u)) return true;
    return false;
  }

  static bool is_resume_vec128_type(const CType& t) {
    return t.ptr_depth == 0u && t.kind == CTYPE_CUSTOM && t.width_bits == 128u &&
           t.custom_name == hex::StringView("hex_vec128_t", 12u);
  }

  static bool is_resume_vec64_type(const CType& t) {
    return t.ptr_depth == 0u && t.kind == CTYPE_CUSTOM && t.width_bits == 64u &&
           t.custom_name == hex::StringView("hex_vec64_t", 11u);
  }

  static bool is_resume_ret_gp2_type(const CType& t) {
    return t.ptr_depth == 0u && t.kind == CTYPE_CUSTOM &&
           t.custom_name == hex::StringView("hex_ret_gp2_t", 13u);
  }
  static bool resume_ret_hfa_hva_info(const CType& t, uint32_t& count, uint32_t& elem_bytes,
                                      char& field_prefix) {
    if (t.ptr_depth != 0u || t.kind != CTYPE_CUSTOM) return false;
    const auto n = t.custom_name;
    if (n == hex::StringView("hex_ret_f32x2_t", 15u)) { count = 2u; elem_bytes = 4u; field_prefix = 'f'; return true; }
    if (n == hex::StringView("hex_ret_f32x3_t", 15u)) { count = 3u; elem_bytes = 4u; field_prefix = 'f'; return true; }
    if (n == hex::StringView("hex_ret_f32x4_t", 15u)) { count = 4u; elem_bytes = 4u; field_prefix = 'f'; return true; }
    if (n == hex::StringView("hex_ret_f64x2_t", 15u)) { count = 2u; elem_bytes = 8u; field_prefix = 'f'; return true; }
    if (n == hex::StringView("hex_ret_f64x3_t", 15u)) { count = 3u; elem_bytes = 8u; field_prefix = 'f'; return true; }
    if (n == hex::StringView("hex_ret_f64x4_t", 15u)) { count = 4u; elem_bytes = 8u; field_prefix = 'f'; return true; }
    if (n == hex::StringView("hex_ret_v128x2_t", 16u)) { count = 2u; elem_bytes = 16u; field_prefix = 'v'; return true; }
    if (n == hex::StringView("hex_ret_v128x3_t", 16u)) { count = 3u; elem_bytes = 16u; field_prefix = 'v'; return true; }
    if (n == hex::StringView("hex_ret_v128x4_t", 16u)) { count = 4u; elem_bytes = 16u; field_prefix = 'v'; return true; }
    return false;
  }

  // #10016 (Round 8 Agent D, test_resumable_stack_frame):
  // Generalized resumable stack frame planner. Live variables across each
  // non-tail call are carried in the function's own saved callee-saved GP
  // registers (x19..x28) so the call executes at the exact original SP.
  bool plan_resumes_general(const CFuncAst& f) {
    // #10016 (R13 Agent C): Widen liveness bitset to 512 vars while keeping
    // param_count <= 64u explicitly checked for resume_param_kind_/slot_[64].
    if (!f.resume_count || f.resume_count > 32u || f.param_count > 64u ||
        f.local_count + f.param_count > 512u ||
        f.resume_bytes < (opts_.forward_joined_result_keep_s0 || opts_.joined_gp_tags ? 16u : 32u) ||
        f.resume_bytes > 512u || f.resume_bytes % 16u || f.arm64_stack_saved_fp ||
        !opts_.emit_decls_at_top || f.degraded_to_goto)
      return false;
    resume_extra_spill_bytes_ = 0u;
    resume_stack_alias_mask_ = GeneralLiveSet{};
    const bool ret_void = f.ret_type.kind == CTYPE_VOID && f.ret_type.ptr_depth == 0u;
    if (!ret_void && !is_resume_scalar_type(f.ret_type)) return false;

    const uint32_t saved_allowed = f.resume_saved_gp | (3u << 29);
    if ((f.arm64_stack_saved_gp & ~saved_allowed) != 0u) return false;
    const uint32_t saved_gp_cnt = static_cast<uint32_t>(__builtin_popcount(f.arm64_stack_saved_gp));
    if (f.param_count < saved_gp_cnt) return false;
    const uint32_t abi_count = f.param_count - saved_gp_cnt;

    uint64_t saved_stack_param_mask = 0u;
    uint8_t gp_idx = 0u, fp_idx = 0u;
    bool seen_fp_param = false;
    for (uint32_t j = 0u; j < abi_count; ++j) {
      const auto& p = f.params[j];
      const auto& t = p.type;
      if (p.name == hex::StringView("in_x8", 5u)) {
        if (!is_data_ptr(t) && (!is_gp_int(t) || t.width_bits > 64u)) return false;
        resume_param_kind_[j] = 2u;
        resume_param_slot_[j] = 8u;
      } else if ((t.ptr_depth == 0u && t.kind == CTYPE_FLOAT &&
                  (t.width_bits == 32u || t.width_bits == 64u)) ||
                 is_resume_vec128_type(t) || is_resume_vec64_type(t)) {
        if (fp_idx >= 8u) return false;
        seen_fp_param = true;
        resume_param_kind_[j] = 1u;
        resume_param_slot_[j] = fp_idx++;
      } else if (is_data_ptr(t) || (is_gp_int(t) && t.width_bits <= 64u)) {
        if (seen_fp_param || gp_idx >= 8u) return false;
        resume_param_kind_[j] = 0u;
        resume_param_slot_[j] = gp_idx++;
      } else {
        return false;
      }
    }
    uint32_t sp_j = abi_count;
    for (uint32_t r = 19u; r <= 30u; ++r) {
      if (!(f.arm64_stack_saved_gp & (1u << r))) continue;
      if (sp_j >= f.param_count) return false;
      const auto& p = f.params[sp_j];
      if (!is_data_ptr(p.type) && (!is_gp_int(p.type) || p.type.width_bits > 64u)) return false;
      char expected[8];
      expected[0] = 'i'; expected[1] = 'n'; expected[2] = '_'; expected[3] = 'x';
      expected[4] = static_cast<char>('0' + r / 10u);
      expected[5] = static_cast<char>('0' + r % 10u);
      if (p.name != hex::StringView(expected, 6u)) return false;
      resume_param_kind_[sp_j] = 3u;
      resume_param_slot_[sp_j] = static_cast<uint8_t>(r);
      saved_stack_param_mask |= (1ULL << sp_j);
      ++sp_j;
    }
    if (sp_j != f.param_count) return false;

    for (uint32_t j = 0u; j < f.local_count; ++j)
      if (f.locals[j].init) return false;

    const uint32_t total_vars = f.param_count + f.local_count;
    const uint32_t max_live_slots = static_cast<uint32_t>(__builtin_popcount(f.resume_saved_gp));
    // #10016 (R13 Agent C): Mirror plan_resumes extra-spill budget when the
    // function never touches caller stack (sp_off >= 0), allowing e.g.
    // resume_saved_gp == 0 functions to spill live locals above [x29,x30].
    const uint32_t max_total_spills = f.resume_no_caller_stack ? 32u : max_live_slots;
    static constexpr uint32_t kMaxGeneralOccs = 256u;
    static constexpr uint32_t kMaxGeneralEmits = 256u;
    hex::Arena& scratch = work_arena_ ? *work_arena_ : arena_;
    resume_general_occs_ = hex::arena_alloc_zeroed<GeneralResumeOcc>(scratch, kMaxGeneralOccs);
    resume_emit_site_ = hex::arena_alloc_zeroed<uint8_t>(scratch, kMaxGeneralEmits);
    if (!resume_general_occs_ || !resume_emit_site_) return false;
    resume_general_occ_count_ = 0u;
    resume_emit_total_ = 0u;
    resume_emit_seq_ = 0u;

    auto var_type = [&](uint32_t idx) -> const CType& {
      return idx < f.param_count ? f.params[idx].type : f.locals[idx - f.param_count].type;
    };
    auto var_idx = [&](const CExpr* e) -> int32_t {
      if (!e || e->kind != CEXPR_VAR) return -1;
      for (uint32_t j = 0u; j < f.param_count; ++j)
        if (e->text == f.params[j].name) return static_cast<int32_t>(j);
      for (uint32_t j = 0u; j < f.local_count; ++j)
        if (e->text == f.locals[j].name) return static_cast<int32_t>(f.param_count + j);
      return -1;
    };

    uint32_t budget = 65536u;
    auto reads = [&](auto& self, const CExpr* e, GeneralLiveSet& live, uint32_t depth) -> bool {
      if (!e) return true;
      if (!budget || depth > 96u || resume_id(e)) return false;
      --budget;
      const int32_t vi = var_idx(e);
      if (vi >= 0) live.set(static_cast<uint32_t>(vi));
      if (!self(self, e->lhs, live, depth + 1u) || !self(self, e->rhs, live, depth + 1u) ||
          !self(self, e->third, live, depth + 1u)) return false;
      for (uint32_t i = 0u; i < e->arg_count; ++i)
        if (!self(self, e->args[i], live, depth + 1u)) return false;
      return true;
    };

    // First pass: check if any saved-stack param is ever written in body.
    GeneralLiveSet written_vars{};
    GeneralLiveSet written_multi{};
    GeneralLiveSet stack_alias_vars{};
    auto mark_writes = [&](auto& self, const CStmt* s, uint32_t depth, bool top_level) -> bool {
      if (!s) return true;
      if (!budget || depth > 96u) return false;
      --budget;
      switch (s->kind) {
        case CSTMT_BLOCK:
          for (uint32_t i = 0u; i < s->stmt_count; ++i)
            if (!self(self, s->stmts[i], depth + 1u, top_level && depth == 0u)) return false;
          return true;
        case CSTMT_IF:
          return self(self, s->body, depth + 1u, false) && self(self, s->else_body, depth + 1u, false);
        case CSTMT_DO_WHILE:
        case CSTMT_WHILE:
          return self(self, s->body, depth + 1u, false);
        case CSTMT_FOR:
          if (s->expr && s->expr->kind == CEXPR_ASSIGN) {
            const int32_t vi = var_idx(s->expr->lhs);
            if (vi >= 0) {
              const uint32_t u = static_cast<uint32_t>(vi);
              if (written_vars.test(u)) written_multi.set(u);
              written_vars.set(u);
            }
          }
          return self(self, s->else_body, depth + 1u, false) && self(self, s->body, depth + 1u, false);
        case CSTMT_ASSIGN: {
          const int32_t vi = var_idx(s->expr);
          if (vi >= 0) {
            const uint32_t u = static_cast<uint32_t>(vi);
            if (written_vars.test(u)) written_multi.set(u);
            written_vars.set(u);
            if (top_level && s->assign_op == CASSIGN_EQ && s->rhs &&
                s->rhs->kind == CEXPR_VAR && s->rhs->text == hex::StringView("stack_frame", 11u)) {
              stack_alias_vars.set(u);
            }
          }
          return true;
        }
        case CSTMT_EXPR:
        case CSTMT_RETURN:
        case CSTMT_BREAK:
        case CSTMT_CONTINUE:
          return true;
        default:
          return false;
      }
    };
    if (!mark_writes(mark_writes, f.body, 0u, true)) return false;
    for (uint32_t v = f.param_count; v < total_vars; ++v) {
      if (stack_alias_vars.test(v) && !written_multi.test(v)) resume_stack_alias_mask_.set(v);
    }
    GeneralLiveSet const_stack_params = resume_stack_alias_mask_;
    for (uint32_t j = 0u; j < f.param_count; ++j) {
      if ((saved_stack_param_mask & (1ULL << j)) && !written_vars.test(j))
        const_stack_params.set(j);
    }

    uint32_t seen = 0u, writes = 0u;
    uint64_t seen_write_pcs[128]{};
    uint32_t seen_write_n = 0u;
    auto find_or_add_occ = [&](const CStmt* stmt) -> GeneralResumeOcc* {
      for (uint32_t i = 0u; i < resume_general_occ_count_; ++i)
        if (resume_general_occs_[i].stmt == stmt) return &resume_general_occs_[i];
      if (resume_general_occ_count_ >= kMaxGeneralOccs) return nullptr;
      GeneralResumeOcc* occ = &resume_general_occs_[resume_general_occ_count_++];
      occ->stmt = stmt;
      occ->live_mask = GeneralLiveSet{};
      return occ;
    };
    auto check_call_args = [&](const CExpr* rhs, const CResumeSite& site, GeneralLiveSet& live) -> bool {
      if (site.indirect || (rhs->text.empty() && !rhs->lhs) ||
          rhs->arg_count != static_cast<uint32_t>(site.gp_arg_count) + site.fp_arg_count)
        return false;
      if (rhs->lhs && !reads(reads, rhs->lhs, live, 0u)) return false;
      for (uint32_t i = 0u; i < rhs->arg_count; ++i) {
        const auto* arg = rhs->args[i];
        if (!arg) return false;
        if (i < site.gp_arg_count) {
          if (!is_data_ptr(arg->type) && (!is_gp_int(arg->type) || arg->type.width_bits > 64u))
            return false;
        } else {
          const bool ok_fp = arg->type.ptr_depth == 0u &&
              ((arg->type.kind == CTYPE_FLOAT &&
                (arg->type.width_bits == 32u || arg->type.width_bits == 64u)) ||
               is_resume_vec128_type(arg->type));
          if (!ok_fp) return false;
        }
        if (!reads(reads, arg, live, 0u)) return false;
      }
      if (site.x8_expr) {
        if (!is_data_ptr(site.x8_expr->type) &&
            (!is_gp_int(site.x8_expr->type) || site.x8_expr->type.width_bits > 64u))
          return false;
        if (!reads(reads, site.x8_expr, live, 0u)) return false;
      }
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (!(site.extra_gp_mask & (1u << r))) continue;
        const auto* ee = site.extra_gp_exprs[r];
        if (r < site.gp_arg_count || !ee) return false;
        if (!is_data_ptr(ee->type) && (!is_gp_int(ee->type) || ee->type.width_bits > 64u))
          return false;
        if (!reads(reads, ee, live, 0u)) return false;
      }
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (!(site.vec_mask & (1u << r))) continue;
        const auto* ve = site.vec_exprs[r];
        if (!ve) return false;
        const auto& vt = ve->type;
        const bool ok_vec = is_resume_vec128_type(vt) || is_resume_vec64_type(vt) ||
            (vt.ptr_depth == 0u && vt.kind == CTYPE_FLOAT &&
             (vt.width_bits == 32u || vt.width_bits == 64u)) ||
            (vt.ptr_depth == 0u && (vt.kind == CTYPE_INT || vt.kind == CTYPE_UINT) &&
             (vt.width_bits == 32u || vt.width_bits == 64u || vt.width_bits == 128u));
        if (!ok_vec || !reads(reads, ve, live, 0u)) return false;
      }
      return true;
    };

    auto scan = [&](auto& self, const CStmt* s, GeneralLiveSet& live, uint32_t depth, bool loop,
                    bool rescan, const GeneralLiveSet& loop_exit,
                    const GeneralLiveSet& loop_head) -> bool {
      if (!s) return true;
      if (!budget || depth > 96u) return false;
      --budget;
      switch (s->kind) {
        case CSTMT_BLOCK:
          for (uint32_t i = s->stmt_count; i; --i)
            if (!self(self, s->stmts[i - 1u], live, depth + 1u, loop, rescan, loop_exit, loop_head))
              return false;
          return true;
        case CSTMT_IF: {
          GeneralLiveSet alt = live;
          if (!self(self, s->body, live, depth + 1u, loop, rescan, loop_exit, loop_head) ||
              !self(self, s->else_body, alt, depth + 1u, loop, rescan, loop_exit, loop_head))
            return false;
          live.or_with(alt);
          return reads(reads, s->cond, live, 0u);
        }
        case CSTMT_DO_WHILE:
        case CSTMT_WHILE: {
          const GeneralLiveSet exit_live = live;
          const bool always_enters = s->kind == CSTMT_DO_WHILE ||
              (s->cond && s->cond->kind == CEXPR_CONST_INT && s->cond->int_val != 0);
          GeneralLiveSet head_live = always_enters ? GeneralLiveSet{} : exit_live;
          for (uint32_t pass = 0u; pass < 3u; ++pass) {
            GeneralLiveSet body_live = head_live;
            if (!always_enters) body_live.or_with(exit_live);
            if (!reads(reads, s->cond, body_live, 0u) ||
                !self(self, s->body, body_live, depth + 1u, true, rescan || pass > 0u,
                      exit_live, head_live)) return false;
            GeneralLiveSet next_head = body_live;
            if (!always_enters) next_head.or_with(exit_live);
            if (pass > 0u && next_head.eq(head_live)) { head_live = next_head; break; }
            head_live = next_head;
          }
          live = head_live;
          return reads(reads, s->cond, live, 0u);
        }
        case CSTMT_FOR: {
          const GeneralLiveSet exit_live = live;
          const bool always_enters = !s->cond ||
              (s->cond->kind == CEXPR_CONST_INT && s->cond->int_val != 0);
          GeneralLiveSet head_live = always_enters ? GeneralLiveSet{} : exit_live;
          for (uint32_t pass = 0u; pass < 3u; ++pass) {
            GeneralLiveSet body_live = head_live;
            if (!always_enters) body_live.or_with(exit_live);
            if (!reads(reads, s->expr, body_live, 0u) ||
                !self(self, s->body, body_live, depth + 1u, true, rescan || pass > 0u,
                      exit_live, head_live) ||
                !reads(reads, s->cond, body_live, 0u)) return false;
            GeneralLiveSet next_head = body_live;
            if (!always_enters) next_head.or_with(exit_live);
            if (pass > 0u && next_head.eq(head_live)) { head_live = next_head; break; }
            head_live = next_head;
          }
          live = head_live;
          return reads(reads, s->cond, live, 0u) &&
                 self(self, s->else_body, live, depth + 1u, loop, rescan, loop_exit, loop_head);
        }
        case CSTMT_BREAK:
          if (!loop) return false;
          live = loop_exit;
          return true;
        case CSTMT_CONTINUE:
          if (!loop) return false;
          live = loop_head;
          return true;
        case CSTMT_RETURN: {
          live = GeneralLiveSet{};
          if (!s->expr) return ret_void;
          if (const auto id = resume_id(s->expr)) {
            const auto mask = 1u << (id - 1u);
            const auto& site = f.resume_sites[id - 1u];
            if (!site.is_tail) return false;
            seen |= mask;
            return check_call_args(s->expr, site, live);
          }
          return reads(reads, s->expr, live, 0u);
        }
        case CSTMT_EXPR:
        case CSTMT_ASSIGN: break;
        default: return false;
      }
      const auto* lhs = s->kind == CSTMT_ASSIGN ? s->expr : nullptr;
      const auto* rhs = lhs ? s->rhs : s->expr;
      const int32_t lhs_vi = var_idx(lhs);
      if (lhs && s->assign_op == CASSIGN_EQ && lhs_vi >= 0) live.clear(static_cast<uint32_t>(lhs_vi));
      else if (!reads(reads, lhs, live, 0u)) return false;
      if (s->resume_write) {
        // #10016, test_resume_low_frame_record. LDR Dn writes the
        // low 64 bits of Qn, clearing the high half.
        const bool write_d = f.resume_fp_depth && s->resume_write >= 0x50u &&
                             s->resume_write < 0x58u;
        if (lhs_vi < 0 || s->assign_op != CASSIGN_EQ || resume_id(rhs) ||
            (write_d ? (lhs->type.ptr_depth || lhs->type.kind != CTYPE_FLOAT ||
                         lhs->type.width_bits != 64u)
                     : (!is_data_ptr(lhs->type) && !is_gp_int(lhs->type)))) return false;
        if (s->source_addr != 0u) {
          bool dup_write = false;
          for (uint32_t w = 0u; w < seen_write_n; ++w)
            if (seen_write_pcs[w] == s->source_addr) { dup_write = true; break; }
          if (!dup_write) {
            if (seen_write_n >= 128u) return false;
            seen_write_pcs[seen_write_n++] = s->source_addr;
            ++writes;
          }
        } else if (!rescan) {
          ++writes;
        }
      }
      const auto id = resume_id(rhs);
      if (!id) return reads(reads, rhs, live, 0u);
      const auto mask = 1u << (id - 1u);
      const auto& site = f.resume_sites[id - 1u];
      if (site.is_tail) {
        if (lhs) return false;
        seen |= mask;
        live = GeneralLiveSet{};
        return check_call_args(rhs, site, live);
      }
      if (lhs) {
        if (lhs_vi < 0 || s->assign_op != CASSIGN_EQ) return false;
        uint32_t hfa_cnt = 0u, hfa_bytes = 0u;
        char hfa_pfx = 0;
        if (!is_resume_scalar_type(lhs->type) && !is_resume_ret_gp2_type(lhs->type) &&
            !is_resume_vec128_type(lhs->type) &&
            !resume_ret_hfa_hva_info(lhs->type, hfa_cnt, hfa_bytes, hfa_pfx)) return false;
      }
      seen |= mask;
      GeneralResumeOcc* occ = find_or_add_occ(s);
      if (!occ) return false;
      GeneralLiveSet eff_live = occ->live_mask;
      for (uint32_t wi = 0u; wi < 8u; ++wi)
        eff_live.w[wi] |= (live.w[wi] & ~const_stack_params.w[wi]);
      if (eff_live.count() > max_total_spills) return false;
      for (uint32_t v = 0u; v < total_vars; ++v) {
        if (!eff_live.test(v)) continue;
        if (!is_resume_scalar_type(var_type(v))) return false;
      }
      occ->live_mask = eff_live;
      return check_call_args(rhs, site, live);
    };

    GeneralLiveSet live{};
    const GeneralLiveSet empty_live{};
    if (!scan(scan, f.body, live, 0u, false, false, empty_live, empty_live) ||
        writes != f.resume_write_count ||
        seen != (0xffffffffu >> (32u - f.resume_count)))
      return false;

    uint32_t peak_live = 0u;
    for (uint32_t i = 0u; i < resume_general_occ_count_; ++i) {
      const uint32_t cnt = resume_general_occs_[i].live_mask.count();
      if (cnt > peak_live) peak_live = cnt;
    }
    if (peak_live > max_live_slots) {
      if (!f.resume_no_caller_stack || opts_.forward_opaque_result) return false;
      const uint32_t extra_slots = peak_live - max_live_slots;
      const uint32_t extra_bytes = ((extra_slots + 1u) / 2u) * 16u;
      if (extra_bytes > 256u) return false;
      resume_extra_spill_bytes_ = extra_bytes;
    }

    uint32_t count_budget = 65536u;
    auto has_no_resume_call = [&](auto& self, const CStmt* s, uint32_t depth) -> bool {
      if (!s) return true;
      if (!count_budget || depth > 96u) return false;
      --count_budget;
      switch (s->kind) {
        case CSTMT_BLOCK:
          for (uint32_t i = 0u; i < s->stmt_count; ++i)
            if (!self(self, s->stmts[i], depth + 1u)) return false;
          return true;
        case CSTMT_IF:
          return self(self, s->body, depth + 1u) && self(self, s->else_body, depth + 1u);
        case CSTMT_DO_WHILE:
        case CSTMT_WHILE:
          return self(self, s->body, depth + 1u);
        case CSTMT_FOR:
          return self(self, s->else_body, depth + 1u) && self(self, s->body, depth + 1u);
        case CSTMT_BREAK:
        case CSTMT_CONTINUE:
          return true;
        case CSTMT_RETURN:
        case CSTMT_EXPR:
        case CSTMT_ASSIGN: {
          const CExpr* e = s->kind == CSTMT_ASSIGN ? s->rhs : s->expr;
          return !resume_id(e);
        }
        default:
          return false;
      }
    };
    auto count_emits = [&](auto& self, const CStmt* s, uint32_t depth) -> bool {
      if (!s) return true;
      if (!count_budget || depth > 96u) return false;
      --count_budget;
      switch (s->kind) {
        case CSTMT_BLOCK:
          for (uint32_t i = 0u; i < s->stmt_count; ++i)
            if (!self(self, s->stmts[i], depth + 1u)) return false;
          return true;
        case CSTMT_IF:
          return self(self, s->body, depth + 1u) && self(self, s->else_body, depth + 1u);
        case CSTMT_DO_WHILE:
        case CSTMT_WHILE:
          return self(self, s->body, depth + 1u);
        case CSTMT_FOR:
          return has_no_resume_call(has_no_resume_call, s->else_body, depth + 1u) &&
                 self(self, s->body, depth + 1u);
        case CSTMT_BREAK:
        case CSTMT_CONTINUE:
          return true;
        case CSTMT_RETURN:
        case CSTMT_EXPR:
        case CSTMT_ASSIGN: {
          const CExpr* e = s->kind == CSTMT_ASSIGN ? s->rhs : s->expr;
          if (const uint32_t id = resume_id(e)) {
            if (resume_emit_total_ >= kMaxGeneralEmits) return false;
            resume_emit_site_[resume_emit_total_++] = static_cast<uint8_t>(id - 1u);
          }
          return true;
        }
        default:
          return false;
      }
    };
    if (!count_emits(count_emits, f.body, 0u) || !resume_emit_total_) return false;
    if (opts_.forward_opaque_result && resume_emit_total_ != 1u) return false;
    resume_emit_seq_ = 0u;
    return true;
  }

  void emit_resume_entry_general(const CFuncAst& f, hex::StringView name) {
    // #10016, test_resume_low_frame_record. Reserve the entire save
    // area at once and keep the CFA relative to the real frame record.
    const uint32_t depth = f.resume_fp_depth ? f.resume_fp_depth : 16u;
    const uint32_t F = f.resume_bytes;
    const uint32_t S = static_cast<uint32_t>(__builtin_popcount(f.resume_saved_gp));
    const uint32_t extra = resume_extra_spill_bytes_;
    const uint32_t bank_bytes = 224u + ((S + 1u) / 2u) * 16u;
    uint32_t saved_regs[10];
    uint32_t ns = 0u;
    for (uint32_t r = 19u; r <= 28u; ++r)
      if (f.resume_saved_gp & (1u << r)) saved_regs[ns++] = r;

    auto emit_restore_saved = [&](bool with_cfi) {
      for (uint32_t i = 0u; i < ns; ++i) {
        const uint32_t r = saved_regs[i];
        const uint32_t sp_off = F - f.resume_saved_off[r - 19u];
        emit_c("        \"ldr x"); emit_u64_dec(r);
        emit_c(",[sp,#"); emit_u64_dec(sp_off); emit_c("]\\n");
        if (with_cfi) {
          emit_c(".cfi_restore x"); emit_u64_dec(r); emit_c("\\n");
        }
        emit_c("\"\n");
      }
    };

    emit_c("#ifndef HEX_A64_SYMBOL\n#ifdef __APPLE__\n#define HEX_A64_SYMBOL(x) \"_\" #x\n"
           "#else\n#define HEX_A64_SYMBOL(x) #x\n#endif\n#endif\n");
    emit_c("__asm__(\".text\\n.p2align 2\\n.globl \" HEX_A64_SYMBOL(");
    emit_sv(name);
    emit_c(") \"\\n\"\n        HEX_A64_SYMBOL(");
    emit_sv(name);
    emit_c(") \":\\n.cfi_startproc\\n\"\n");
    if (extra > 0u) {
      emit_c("        \"sub sp, sp, #"); emit_u64_dec(extra);
      emit_c("\\n.cfi_def_cfa_offset "); emit_u64_dec(extra); emit_c("\\n\"\n");
    }
    emit_c("        \"stp x29, x30, [sp,#-"); emit_u64_dec(depth); emit_c("]!\\n.cfi_def_cfa_offset ");
    emit_u64_dec(extra + depth);
    emit_c("\\n.cfi_offset x29, -"); emit_u64_dec(extra + depth);
    emit_c("\\n.cfi_offset x30, -"); emit_u64_dec(extra + depth - 8u);
    emit_c("\\n\"\n        \"mov x29, sp\\n.cfi_def_cfa_register x29\\nsub sp, sp, #");
    emit_u64_dec(F - depth);
    emit_c("\\n\"\n");
    for (uint32_t i = 0u; i < ns; ++i) {
      const uint32_t r = saved_regs[i];
      const uint32_t sp_off = F - f.resume_saved_off[r - 19u];
      emit_c("        \"str x"); emit_u64_dec(r);
      emit_c(",[sp,#"); emit_u64_dec(sp_off); emit_c("]\\n.cfi_offset x");
      emit_u64_dec(r); emit_c(", -"); emit_u64_dec(extra + f.resume_saved_off[r - 19u]);
      emit_c("\\n\"\n");
    }
    emit_c("        \"mov x9, #0\\n1: sub sp, sp, #");
    emit_u64_dec(bank_bytes);
    emit_c(R"asm(\nstp x0,x1,[sp]\nstp x2,x3,[sp,#16]\n"
        "stp x4,x5,[sp,#32]\nstp x6,x7,[sp,#48]\nstp x8,xzr,[sp,#64]\n"
        "stp xzr,xzr,[sp,#80]\nstp q0,q1,[sp,#96]\nstp q2,q3,[sp,#128]\n"
        "stp q4,q5,[sp,#160]\nstp q6,q7,[sp,#192]\n")asm");
    emit_c("\n");
    for (uint32_t i = 0u; i < ns; ++i) {
      emit_c("        \"str x"); emit_u64_dec(saved_regs[i]);
      emit_c(",[sp,#"); emit_u64_dec(224u + i * 8u); emit_c("]\\n\"\n");
    }
    // Keep the continuation number across the private C body. Slot 11
    // is unused in this GP-only frame with no saved registers.
    if (opts_.joined_gp_tags) emit_c("        \"str x9,[sp,#88]\\n\"\n");
    emit_c("        \"mov x0,sp\\nadd x1,sp,#");
    emit_u64_dec(bank_bytes);
    emit_c("\\nmov x2,x9\\nbl \" HEX_A64_SYMBOL(");
    emit_sv(body_name_);
    emit_c(R"asm() "\n"
        "ldr x12,[sp,#80]\ncbz x12,2f\nldp x0,x1,[sp]\nldp x2,x3,[sp,#16]\n"
        "ldp x4,x5,[sp,#32]\nldp x6,x7,[sp,#48]\nldp x8,x16,[sp,#64]\n"
        "ldp q0,q1,[sp,#96]\nldp q2,q3,[sp,#128]\nldp q4,q5,[sp,#160]\nldp q6,q7,[sp,#192]\n")asm");
    emit_c("\n");
    for (uint32_t i = 0u; i < ns; ++i) {
      emit_c("        \"ldr x"); emit_u64_dec(saved_regs[i]);
      emit_c(",[sp,#"); emit_u64_dec(224u + i * 8u); emit_c("]\\n\"\n");
    }
    emit_c("        \"add sp,sp,#");
    emit_u64_dec(bank_bytes);
    emit_c("\\n\"\n");
    if (opts_.forward_opaque_result) {
      if (opts_.forward_stack_receiver) emit_c("        \"mov x20,sp\\n\"\n");
      // #10016, test_opaque_terminal_result. Do not reenter C after
      // BLR: even a void C helper can clobber X0/X1 and Q0..Q3.
      emit_c("        \"blr x16\\nb 3f\\n2: brk #0\\n3:\\n\"\n");
    } else {
      for (uint32_t j = 1u; j <= resume_emit_total_; ++j) {
        const uint32_t site_idx = resume_emit_site_[j - 1u];
        emit_c("        \"cmp x12,#"); emit_u64_dec(j); emit_c("\\nb.ne 3f\\n\"\n");
        if (f.resume_sites[site_idx].is_tail) {
          emit_restore_saved(false);
          if (extra > 0u) {
            emit_c("        \"mov sp,x29\\nldp x29,x30,[sp],#16\\nadd sp, sp, #");
            emit_u64_dec(extra);
            emit_c("\\nbr x16\\n3:\\n\"\n");
          } else {
            emit_c("        \"mov sp,x29\\nldp x29,x30,[sp],#16\\nbr x16\\n3:\\n\"\n");
          }
        } else {
          emit_c("        \"blr x16\\n");
          if (const auto* tags = opts_.joined_gp_tags) {
            emit_c(tags->or_mask & (1u << site_idx) ? "orr x1,x1,#" : "and x1,x1,#");
            emit_u64_hex(tags->masks[site_idx]);
            emit_c("\\n");
          }
          emit_c("mov x9,#"); emit_u64_dec(j);
          emit_c("\\nb 1b\\n3:\\n\"\n");
        }
      }
      // #10016, test_opaque_joined_result. On the final C return,
      // the bank holds the last BLR on this path. The helper has
      // no right to overwrite a possible GP pair or HVA result.
      if (opts_.forward_joined_result_keep_s0) {
        // #10016, test_guarded_fcvt_result. S0 comes from the C float
        // expression. Clear its upper lanes and restore the other results.
        emit_c("        \"brk #0\\n2: ldp x0,x1,[sp]\\nldr q1,[sp,#112]\\n"
               "ldp q2,q3,[sp,#128]\\nfmov s0,s0\\nadd sp,sp,#");
      } else if (opts_.forward_joined_result) {
        // #10016 (1566/1668, test_joined_call_results_direct_guarded_field):
        // the helper returns the selected field in X0. Replaying the last
        // call's X0 would discard the null reload or the entry comparison.
        emit_c("        \"brk #0\\n2: ");
        emit_c(opts_.forward_joined_result_keep_x0 ? "ldr x1,[sp,#8]" : "ldp x0,x1,[sp]");
        if (const auto* tags = opts_.joined_gp_tags) {
          // #10016, test_guarded_gp_tags. Only the non-call exit writes
          // the literal pair. The call exits have already transformed X1.
          emit_c("\\nldr x10,[sp,#88]\\ncbnz x10,4f\\nmov x0,#");
          emit_u64_hex(tags->literals[0]);
          emit_c("\\nmov x1,#"); emit_u64_hex(tags->literals[1]);
          emit_c("\\n4:");
        }
        emit_c("\\nldp q0,q1,[sp,#96]\\nldp q2,q3,[sp,#128]\\nadd sp,sp,#");
      } else emit_c("        \"brk #0\\n2: add sp,sp,#");
      emit_u64_dec(bank_bytes);
      emit_c("\\n\"\n");
    }
    emit_restore_saved(true);
    if (extra > 0u) {
      emit_c("        \"mov sp,x29\\n.cfi_def_cfa_register sp\\nldp x29,x30,[sp],#16\\n.cfi_def_cfa_offset ");
      emit_u64_dec(extra);
      emit_c("\\n.cfi_restore x29\\n.cfi_restore x30\\nadd sp, sp, #");
      emit_u64_dec(extra);
      emit_c("\\n.cfi_def_cfa_offset 0\\nret\\n.cfi_endproc\\n\");\n");
    } else {
      emit_c(R"asm(        "mov sp,x29\n.cfi_def_cfa_register sp\nldp x29,x30,[sp],#)asm");
      emit_u64_dec(depth);
      emit_c(R"asm(\n.cfi_def_cfa_offset 0\n"
        ".cfi_restore x29\n.cfi_restore x30\nret\n.cfi_endproc\n");
)asm");
    }
  }

  void emit_resume_locals_general(const CFuncAst& f) {
    const uint32_t F = f.resume_bytes;
    for (uint32_t j = 0u; j < f.param_count; ++j) {
      const auto& p = f.params[j];
      const uint8_t kind = resume_param_kind_[j];
      const uint8_t slot = resume_param_slot_[j];
      if (kind == 1u) {
        const uint32_t bytes = is_resume_vec128_type(p.type) ? 16u
                             : (p.type.width_bits == 32u ? 4u : 8u);
        emit_c("    "); emit_type(p.type); emit_ch(' '); emit_sv(p.name);
        emit_c("; __builtin_memcpy(&"); emit_sv(p.name);
        emit_c(", &"); emit_sv(frame_out_); emit_ch('[');
        emit_u64_dec(12u + 2u * slot); emit_c("], "); emit_u64_dec(bytes); emit_c(");\n");
      } else if (kind == 0u || kind == 2u) {
        emit_c("    "); emit_type(p.type); emit_ch(' '); emit_sv(p.name);
        emit_c(" = ("); emit_type(p.type); emit_ch(')');
        emit_sv(frame_out_); emit_ch('['); emit_u64_dec(slot); emit_c("];\n");
      } else {
        const uint32_t depth = f.resume_fp_depth ? f.resume_fp_depth : 16u;
        const uint32_t off = (slot == 29u) ? depth
                           : (slot == 30u) ? depth - 8u
                                           : f.resume_saved_off[slot - 19u];
        emit_c("    "); emit_type(p.type); emit_ch(' '); emit_sv(p.name);
        emit_c(" = ("); emit_type(p.type);
        emit_c(")*(uint64_t *)(stack_frame + ");
        emit_u64_dec(F - off); emit_c(");\n");
      }
    }
    for (uint32_t j = 0u; j < f.local_count; ++j) {
      if (!resume_stack_alias_mask_.test(f.param_count + j)) continue;
      emit_c("    "); emit_sv(f.locals[j].name); emit_c(" = (");
      emit_type(f.locals[j].type); emit_c(")stack_frame;\n");
    }
    resume_emit_seq_ = 0u;
    bool any_non_tail = false;
    for (uint32_t j = 0u; j < resume_emit_total_; ++j)
      if (!f.resume_sites[resume_emit_site_[j]].is_tail) any_non_tail = true;
    if (any_non_tail && !opts_.forward_opaque_result) {
      emit_c("    switch ("); emit_sv(resume_pc_); emit_c(") {\n");
      for (uint32_t j = 1u; j <= resume_emit_total_; ++j) {
        if (f.resume_sites[resume_emit_site_[j - 1u]].is_tail) continue;
        emit_c("    case "); emit_u64_dec(j);
        emit_c(": goto hex_resume_"); emit_u64_dec(j); emit_c(";\n");
      }
      emit_c("    }\n");
    } else {
      emit_c("    (void)"); emit_sv(resume_pc_); emit_c(";\n");
    }
  }

  void emit_resume_call_general(const CStmt* s, const CExpr* e, const CExpr* lhs, uint32_t id, uint32_t indent, uint32_t depth) {
    const auto& f = *cur_func_;
    const auto& site = f.resume_sites[id - 1u];
    const uint32_t emit_id = ++resume_emit_seq_;
    if (emit_id > resume_emit_total_ || resume_emit_site_[emit_id - 1u] != id - 1u) {
      declaration_conflict_ = true;
      return;
    }
    GeneralLiveSet live_mask{};
    if (!site.is_tail) {
      bool found_occ = false;
      for (uint32_t i = 0u; i < resume_general_occ_count_; ++i) {
        if (resume_general_occs_[i].stmt == s) {
          live_mask = resume_general_occs_[i].live_mask;
          found_occ = true;
          break;
        }
      }
      if (!found_occ) {
        declaration_conflict_ = true;
        return;
      }
    }
    auto field = [&](uint32_t index) {
      emit_sv(frame_out_); emit_ch('['); emit_u64_dec(index); emit_ch(']');
    };
    auto var_decl = [&](uint32_t idx) -> const CDecl& {
      return idx < f.param_count ? f.params[idx] : f.locals[idx - f.param_count];
    };
    const uint32_t total_vars = f.param_count + f.local_count;
    const uint32_t max_live_slots = static_cast<uint32_t>(__builtin_popcount(f.resume_saved_gp));
    // 1. Save live variables into hex_bank[28 + slot] (carried in x19..x28 across BLR),
    // spilling any excess slots into the dedicated extra stack area at stack_frame + F.
    if (!site.is_tail && live_mask.any()) {
      uint32_t slot = 0u;
      for (uint32_t v = 0u; v < total_vars; ++v) {
        if (!live_mask.test(v)) continue;
        const auto& d = var_decl(v);
        emit_indent(indent);
        const bool is_fp_spill = d.type.ptr_depth == 0u && d.type.kind == CTYPE_FLOAT;
        if (slot < max_live_slots) {
          if (is_fp_spill) {
            const uint32_t bytes = d.type.width_bits == 32u ? 4u : 8u;
            if (bytes == 4u) { field(28u + slot); emit_c(" = 0ULL; "); }
            emit_c("__builtin_memcpy(&"); field(28u + slot);
            emit_c(", &"); emit_sv(d.name); emit_c(", "); emit_u64_dec(bytes); emit_c(");\n");
          } else {
            field(28u + slot); emit_c(" = (uint64_t)("); emit_sv(d.name); emit_c(");\n");
          }
        } else {
          const uint32_t off = f.resume_bytes + (slot - max_live_slots) * 8u;
          if (is_fp_spill) {
            const uint32_t bytes = d.type.width_bits == 32u ? 4u : 8u;
            if (bytes == 4u) { emit_c("*(uint64_t*)(stack_frame + "); emit_u64_dec(off); emit_c(") = 0ULL; "); }
            emit_c("__builtin_memcpy(stack_frame + "); emit_u64_dec(off);
            emit_c(", &"); emit_sv(d.name); emit_c(", "); emit_u64_dec(bytes); emit_c(");\n");
          } else {
            emit_c("*(uint64_t*)(stack_frame + "); emit_u64_dec(off);
            emit_c(") = (uint64_t)("); emit_sv(d.name); emit_c(");\n");
          }
        }
        ++slot;
      }
    }
    // 2. Store explicit GP arguments to hex_bank[0..gp-1], proven modified extra GP
    // lanes to hex_bank[r], and FP/vec arguments to hex_bank[12+2*v].
    for (uint32_t j = 0u; j < site.gp_arg_count; ++j) {
      emit_indent(indent); field(j);
      emit_c(opts_.forward_joined_result && (site.arg_u32_mask & (1u << j))
                 ? " = (uint64_t)(uint32_t)(" : " = (uint64_t)(");
      emit_expr(e->args[j], depth + 1u); emit_c(");\n");
    }
    for (uint32_t r = 0u; r < 8u; ++r) {
      if (!(site.extra_gp_mask & (1u << r))) continue;
      const auto* ee = site.extra_gp_exprs[r];
      emit_indent(indent); field(r);
      emit_c(((site.arg_u32_mask & (1u << r)) || (!is_data_ptr(ee->type) && ee->type.width_bits == 32u))
                 ? " = (uint64_t)(uint32_t)(" : " = (uint64_t)(");
      emit_expr(ee, depth + 1u); emit_c(");\n");
    }
    for (uint32_t v = 0u; v < site.fp_arg_count; ++v) {
      const CExpr* arg = e->args[site.gp_arg_count + v];
      const uint32_t qidx = 12u + 2u * v;
      emit_indent(indent); emit_c("{ "); emit_type(arg->type); emit_ch(' ');
      emit_sv(resume_tmp_); emit_c(" = "); emit_expr(arg, depth + 1u); emit_c("; ");
      if (is_resume_vec128_type(arg->type)) {
        emit_c("__builtin_memcpy(&"); field(qidx); emit_c(", &");
        emit_sv(resume_tmp_); emit_c(", 16); }\n");
      } else if (arg->type.width_bits == 32u) {
        field(qidx); emit_c(" = 0ULL; "); field(qidx + 1u); emit_c(" = 0ULL; __builtin_memcpy(&");
        field(qidx); emit_c(", &"); emit_sv(resume_tmp_); emit_c(", 4); }\n");
      } else {
        field(qidx + 1u); emit_c(" = 0ULL; __builtin_memcpy(&");
        field(qidx); emit_c(", &"); emit_sv(resume_tmp_); emit_c(", 8); }\n");
      }
    }
    for (uint32_t r = 0u; r < 8u; ++r) {
      if (!(site.vec_mask & (1u << r))) continue;
      const auto* ve = site.vec_exprs[r];
      const uint32_t qidx = 12u + 2u * r;
      if (is_resume_vec128_type(ve->type)) {
        emit_indent(indent); emit_c("{ hex_vec128_t "); emit_sv(resume_tmp_);
        emit_c(" = "); emit_expr(ve, depth + 1u); emit_c("; __builtin_memcpy(&");
        field(qidx); emit_c(", &"); emit_sv(resume_tmp_); emit_c(", 16); }\n");
      } else if (is_resume_vec64_type(ve->type)) {
        emit_indent(indent); emit_c("{ hex_vec64_t "); emit_sv(resume_tmp_);
        emit_c(" = "); emit_expr(ve, depth + 1u); emit_c("; __builtin_memcpy(&");
        field(qidx); emit_c(", &"); emit_sv(resume_tmp_); emit_c(", 8); ");
        field(qidx + 1u); emit_c(" = 0ULL; }\n");
      } else if (ve->type.ptr_depth == 0u && ve->type.kind == CTYPE_FLOAT) {
        const bool is_f32 = ve->type.width_bits == 32u;
        emit_indent(indent); emit_c(is_f32 ? "{ float " : "{ double ");
        emit_sv(resume_tmp_); emit_c(" = "); emit_expr(ve, depth + 1u); emit_c("; ");
        field(qidx); emit_c(" = 0ULL; "); field(qidx + 1u); emit_c(" = 0ULL; __builtin_memcpy(&");
        field(qidx); emit_c(", &"); emit_sv(resume_tmp_);
        emit_c(is_f32 ? ", 4); }\n" : ", 8); }\n");
      } else if (ve->type.width_bits == 128u) {
        emit_indent(indent); emit_c("{ unsigned __int128 "); emit_sv(resume_tmp_);
        emit_c(" = (unsigned __int128)("); emit_expr(ve, depth + 1u); emit_c("); __builtin_memcpy(&");
        field(qidx); emit_c(", &"); emit_sv(resume_tmp_); emit_c(", 16); }\n");
      } else {
        emit_indent(indent); field(qidx);
        emit_c(ve->type.width_bits == 32u ? " = (uint64_t)(uint32_t)(" : " = (uint64_t)(");
        emit_expr(ve, depth + 1u); emit_c("); "); field(qidx + 1u); emit_c(" = 0ULL;\n");
      }
    }
    // 3. Mirror non-SP X8 if needed, store target and continuation ID, then return.
    if (site.has_result_offset) {
      emit_indent(indent); field(8u); emit_c(" = (uint64_t)(stack_frame + ");
      emit_u64_dec(site.result_offset); emit_c(");\n");
    } else if (site.x8_expr) {
      emit_indent(indent); field(8u);
      emit_c(opts_.forward_joined_result && site.x8_u32
                 ? " = (uint64_t)(uint32_t)(" : " = (uint64_t)(");
      emit_expr(site.x8_expr, depth + 1u); emit_c(");\n");
    }
    emit_indent(indent); field(9u); emit_c(" = (uint64_t)(");
    if (!e->text.empty()) emit_sv(e->text);
    else emit_expr(e->lhs, depth + 1u);
    emit_c(");\n");
    emit_indent(indent); field(10u); emit_c(" = "); emit_u64_dec(emit_id); emit_c(";\n");
    if (opts_.forward_opaque_result) return;  // End of the private void body.
    emit_indent(indent);
    if (f.ret_type.kind == CTYPE_VOID && f.ret_type.ptr_depth == 0u) emit_c("return;\n");
    else emit_c("return 0;\n");
    if (site.is_tail) return;
    // 4. Resume label: restore live variables and call return value.
    emit_indent(indent); emit_c("hex_resume_"); emit_u64_dec(emit_id); emit_c(": ;\n");
    if (live_mask.any()) {
      uint32_t slot = 0u;
      for (uint32_t v = 0u; v < total_vars; ++v) {
        if (!live_mask.test(v)) continue;
        const auto& d = var_decl(v);
        emit_indent(indent);
        const bool is_fp_spill = d.type.ptr_depth == 0u && d.type.kind == CTYPE_FLOAT;
        if (slot < max_live_slots) {
          if (is_fp_spill) {
            const uint32_t bytes = d.type.width_bits == 32u ? 4u : 8u;
            emit_c("__builtin_memcpy(&"); emit_sv(d.name); emit_c(", &");
            field(28u + slot); emit_c(", "); emit_u64_dec(bytes); emit_c(");\n");
          } else {
            emit_sv(d.name); emit_c(" = ("); emit_type(d.type); emit_ch(')');
            field(28u + slot); emit_c(";\n");
          }
        } else {
          const uint32_t off = f.resume_bytes + (slot - max_live_slots) * 8u;
          if (is_fp_spill) {
            const uint32_t bytes = d.type.width_bits == 32u ? 4u : 8u;
            emit_c("__builtin_memcpy(&"); emit_sv(d.name); emit_c(", stack_frame + ");
            emit_u64_dec(off); emit_c(", "); emit_u64_dec(bytes); emit_c(");\n");
          } else {
            emit_sv(d.name); emit_c(" = ("); emit_type(d.type);
            emit_c(")(*(uint64_t*)(stack_frame + "); emit_u64_dec(off); emit_c("));\n");
          }
        }
        ++slot;
      }
    }
    if (lhs) {
      emit_indent(indent);
      uint32_t hfa_cnt = 0u, hfa_bytes = 0u;
      char hfa_pfx = 0;
      if (is_resume_ret_gp2_type(lhs->type)) {
        emit_expr(lhs, depth + 1u); emit_c(".r0 = "); field(0u); emit_c("; ");
        emit_expr(lhs, depth + 1u); emit_c(".r1 = "); field(1u); emit_c(";\n");
      } else if (is_resume_vec128_type(lhs->type)) {
        emit_c("__builtin_memcpy(&"); emit_expr(lhs, depth + 1u); emit_c(", &");
        field(12u); emit_c(", 16);\n");
      } else if (resume_ret_hfa_hva_info(lhs->type, hfa_cnt, hfa_bytes, hfa_pfx)) {
        for (uint32_t lane = 0u; lane < hfa_cnt; ++lane) {
          if (lane > 0u) emit_indent(indent);
          emit_c("__builtin_memcpy(&"); emit_expr(lhs, depth + 1u);
          emit_ch('.'); emit_ch(hfa_pfx); emit_u64_dec(lane);
          emit_c(", &"); field(12u + 2u * lane); emit_c(", ");
          emit_u64_dec(hfa_bytes); emit_c(");\n");
        }
      } else if (lhs->type.ptr_depth == 0u && lhs->type.kind == CTYPE_FLOAT) {
        const uint32_t bytes = lhs->type.width_bits == 32u ? 4u : 8u;
        emit_c("__builtin_memcpy(&"); emit_expr(lhs, depth + 1u); emit_c(", &");
        field(12u); emit_c(", "); emit_u64_dec(bytes); emit_c(");\n");
      } else {
        emit_expr(lhs, depth + 1u); emit_c(" = ("); emit_type(lhs->type);
        emit_ch(')'); field(0u); emit_c(";\n");
      }
    }
  }

  void emit_stack_entry(const CFuncAst& func, hex::StringView name) {
    const uint32_t saved = func.arm64_stack_saved_gp;
    const uint32_t saved_fp = func.arm64_stack_saved_fp;
    const uint32_t gp_count = __builtin_popcount(saved);
    const uint32_t fp_count = __builtin_popcount(saved_fp);
    const uint32_t count = gp_count + fp_count;
    bool layout = func.param_count >= count && (count == 0u || func.params != nullptr);
    const uint32_t vis = layout ? (func.param_count - count) : 0u;
    for (uint32_t i = vis; layout && i < func.param_count; ++i) {
      const auto& t = func.params[i].type;
      layout = i < vis + gp_count ? is_data_ptr(t) || (is_gp_int(t) && t.width_bits == 64u)
                                  : !t.ptr_depth && t.kind == CTYPE_FLOAT && t.width_bits == 64u;
    }
    uint32_t gp_used = 0u, fp_used = 0u;
    for (uint32_t i = 0u; layout && i < vis; ++i) {
      const CType& t = func.params[i].type;
      if (is_data_ptr(t) || (is_gp_int(t) && t.width_bits <= 64u)) {
        ++gp_used;
      } else if (!t.ptr_depth && t.custom_name == hex::StringView("hex_ret_v128x4_t", 16u)) {
        fp_used += 4u;
      } else if (!t.ptr_depth &&
                 ((t.kind == CTYPE_FLOAT && (t.width_bits == 32u || t.width_bits == 64u)) ||
                  t.custom_name == hex::StringView("hex_vec128_t", 12u) ||
                  t.custom_name == hex::StringView("hex_vec64_t", 11u))) {
        ++fp_used;
      } else {
        layout = false;
      }
    }
    if (!layout || gp_used > 8u || fp_used > 8u) {
      declaration_conflict_ = true;
      return;
    }
    if (gp_used < 8u || fp_used < 8u) {
      if (func.arm64_frame_bytes) {
        declaration_conflict_ = true;
        return;
      }
      const uint32_t frame = func.arm64_guard_frame_bytes;
      const bool pass_in_sp = func.arm64_caller_stack_in_sp;
      if ((frame && (frame < 64u || frame > 4096u || frame % 16u)) ||
          (pass_in_sp && frame)) {
        declaration_conflict_ = true;
        return;
      }
      if (!call_decls_->stack_bridges)
        emit_c("#ifndef HEX_A64_SYMBOL\n#ifdef __APPLE__\n#define HEX_A64_SYMBOL(x) \"_\" #x\n"
             "#else\n#define HEX_A64_SYMBOL(x) #x\n#endif\n#endif\n");
      uint32_t gp_rem = gp_used;
      uint32_t fp_rem = fp_used;
      uint32_t stack_slots = 0u;
      auto count_gp_slot = [&]() { if (gp_rem < 8u) ++gp_rem; else ++stack_slots; };
      auto count_fp_slot = [&]() { if (fp_rem < 8u) ++fp_rem; else ++stack_slots; };
      count_gp_slot(); // x8
      count_gp_slot(); // x20
      for (uint32_t k = 0u; k < gp_count; ++k) count_gp_slot();
      if (frame) count_gp_slot(); // x9
      for (uint32_t k = 0u; k < fp_count; ++k) count_fp_slot();
      if (pass_in_sp) count_gp_slot(); // in_sp (x9)
      const uint32_t bytes = (16u + stack_slots * 8u + 15u) & ~15u;
      emit_c("__asm__(\".text\\n.p2align 2\\n.globl \" HEX_A64_SYMBOL(");
      emit_sv(name);
      emit_c(") \"\\n\"\n        HEX_A64_SYMBOL(");
      emit_sv(name);
      emit_c(") \":\\n.cfi_startproc\\n\"\n");
      if (frame) {
        emit_c("        \"sub sp, sp, #");
        emit_u64_dec(frame);
        emit_c("\\n.cfi_def_cfa_offset ");
        emit_u64_dec(frame);
        emit_c("\\nmov x9, sp\\n\"\n");
      } else if (pass_in_sp) {
        emit_c("        \"mov x9, sp\\n\"\n");
      }
      emit_c("        \"sub sp, sp, #");
      emit_u64_dec(bytes);
      emit_c("\\n.cfi_def_cfa_offset ");
      emit_u64_dec(bytes + frame);
      emit_c("\\nstp x29, x30, [sp, #");
      emit_u64_dec(bytes - 16u);
      emit_c("]\\n.cfi_offset x29, -");
      emit_u64_dec(frame + 16u);
      emit_c("\\n.cfi_offset x30, -");
      emit_u64_dec(frame + 8u);
      emit_c("\\n\"\n");
      uint32_t gp_dst = gp_used;
      uint32_t fp_dst = fp_used;
      uint32_t stack_off = 0u;
      auto pass_gp = [&](uint32_t src_reg) {
        if (gp_dst < 8u) {
          emit_c("        \"mov x");
          emit_u64_dec(gp_dst++);
          emit_c(", x");
          emit_u64_dec(src_reg);
          emit_c("\\n\"\n");
        } else {
          emit_c("        \"str x");
          emit_u64_dec(src_reg);
          emit_c(", [sp, #");
          emit_u64_dec(stack_off);
          emit_c("]\\n\"\n");
          stack_off += 8u;
        }
      };
      auto pass_fp = [&](uint32_t src_reg) {
        if (fp_dst < 8u) {
          emit_c("        \"fmov d");
          emit_u64_dec(fp_dst++);
          emit_c(", d");
          emit_u64_dec(src_reg);
          emit_c("\\n\"\n");
        } else {
          emit_c("        \"str d");
          emit_u64_dec(src_reg);
          emit_c(", [sp, #");
          emit_u64_dec(stack_off);
          emit_c("]\\n\"\n");
          stack_off += 8u;
        }
      };
      pass_gp(8u);
      pass_gp(20u);
      for (uint32_t reg = 19u; reg <= 30u; ++reg) {
        if (saved & (1u << reg)) pass_gp(reg);
      }
      if (frame) pass_gp(9u);
      for (uint32_t reg = 8u; reg <= 15u; ++reg) {
        if (saved_fp & (1u << (reg - 8u))) pass_fp(reg);
      }
      if (pass_in_sp) pass_gp(9u);
      emit_c("        \"add x29, sp, #");
      emit_u64_dec(bytes - 16u);
      emit_c("\\n\"\n        \"bl \" HEX_A64_SYMBOL(");
      emit_sv(body_name_);
      emit_c(") \"\\n\"\n        \"ldp x29, x30, [sp, #");
      emit_u64_dec(bytes - 16u);
      emit_c("]\\nadd sp, sp, #");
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
    const bool pass_in_sp = func.arm64_caller_stack_in_sp;
    if ((frame && (frame < 64u || frame > 4096u || frame % 16u)) ||
        (pass_in_sp && frame)) {
      declaration_conflict_ = true;
      return;
    }
    const uint32_t bytes = (32u + 8u * count + ((frame || pass_in_sp) ? 8u : 0u) + 15u) & ~15u;
    emit_c(R"entry() ":\n.cfi_startproc\n"
)entry");
    if (frame) {
      emit_c("        \"sub sp, sp, #");
      emit_u64_dec(frame);
      emit_c("\\n.cfi_def_cfa_offset ");
      emit_u64_dec(frame);
      emit_c("\\nmov x9, sp\\n\"\n");
    } else if (pass_in_sp) {
      emit_c("        \"mov x9, sp\\n\"\n");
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
    if (frame || pass_in_sp) {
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
      // PR #10016 (Round 5 Agent D, test_aapcs64_combined_stack_and_x8_unaligned_copyback_and_prologue_save):
      // When io->x8 points inside [io->stack, io->stack + io->stack_bytes) (e.g. X8=SP+8 in
      // corpus 2354 or X8=SP+80 in corpus 1542), clamp copy-back to [0, x8 - stack) so
      // restoring outgoing stack args never overwrites the callee's indirect result written
      // directly into stack_frame.
      emit_c(R"bridge("ldr x20, [x29, #16]\n.cfi_restore x20\n"
            "ldp x12, x13, [x20, #40]\n"
            "ldr x14, [x20, #8]\n"
            "sub x15, x14, x12\n"
            "cmp x15, x13\n"
            "csel x13, x15, x13, lo\n"
            "cbz x13, 31f\n"
            "3: cmp x13, #16\n"
            "b.lo 30f\n"
            "ldr q16, [sp], #16\n"
            "str q16, [x12], #16\n"
            "sub x13, x13, #16\n"
            "cbnz x13, 3b\n"
            "b 31f\n"
            "30: mov x15, sp\n"
            "32: ldrb w16, [x15], #1\n"
            "strb w16, [x12], #1\n"
            "subs x13, x13, #1\n"
            "b.ne 32b\n"
            "31: mov sp, x29\n"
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
  void emit_step_name(uint32_t k) {
    emit_sv(step_base_name_);
    emit_ch('_');
    emit_u64_dec(k);
  }

  void emit_frame_step_arguments(const CExpr* e, uint32_t indent, uint32_t depth) {
    if (!e || e->kind != CEXPR_CALL || !(e->flags & kCExprFlagFrameStep) ||
        e->lhs || e->text.empty() || frame_out_.empty()) {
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
    if (e->rhs) {
      field("result = (void*)(uint64_t)(");
      emit_expr(e->rhs, depth);
      emit_ch(')');
    }
    uint32_t ai = 0u;
    for (uint32_t j = 0u; j < 8u; ++j) {
      if (!(e->frame_step_gp_mask & (1u << j))) continue;
      if (!e->args || ai >= e->arg_count || !e->args[ai]) {
        declaration_conflict_ = true;
        return;
      }
      field("gp[");
      emit_u64_dec(j);
      emit_c("] = (uint64_t)(");
      emit_expr(e->args[ai++], depth);
      emit_ch(')');
    }
    for (uint32_t j = 0u; j < 8u; ++j) {
      if (!(e->frame_step_vec_mask & (1u << j))) continue;
      if (!e->args || ai >= e->arg_count || !e->args[ai]) {
        declaration_conflict_ = true;
        return;
      }
      const CExpr* va = e->args[ai++];
      const CType vt = printed_type(va);
      field(j < 4u ? "lo.v" : "hi.v");
      emit_u64_dec(j % 4u);
      if (vt.width_bits == 128u && vt.kind == CTYPE_CUSTOM && vt.custom_name == hex::StringView("hex_vec128_t", 12u)) {
        emit_c(" = ");
        emit_expr(va, depth);
      } else {
        const uint32_t nb = (vt.width_bits == 32u) ? 4u : (vt.width_bits == 64u ? 8u : 16u);
        emit_c(" = (hex_vec128_t){0}; __builtin_memcpy(&");
        emit_sv(frame_out_);
        emit_c(j < 4u ? "->lo.v" : "->hi.v");
        emit_u64_dec(j % 4u);
        emit_c(", &(");
        emit_type(vt);
        emit_c("){");
        emit_expr(va, depth);
        emit_c("}, ");
        emit_u64_dec(nb);
        emit_ch(')');
      }
    }
    if (ai != e->arg_count) declaration_conflict_ = true;
  }

  void emit_frame_arguments(const CExpr* e, uint32_t indent, uint32_t depth) {
    const uint32_t first = e->call_sig->indirect_result_x8 ? 1u : 0u;
    // #10016, test_terminal_frame_bank_join. A conditional producer
    // updates hex_gp on its edge only. Read its untouched suffix here.
    if (!e->args || e->arg_count < first + 2u || e->arg_count > first + 10u ||
        (e->arg_count < first + 10u && (!call_decls_ || !call_decls_->needs_gp_bank() ||
                                        cur_func_->arm64_x8_gp_name.empty())) ||
        e->stack_gp_sources || e->arg_count != e->call_sig->param_count ||
        e->outgoing_stack_bytes != cur_func_->arm64_frame_bytes || e->lhs || e->text.empty() ||
        e->rhs || (e->third && cur_func_->arm64_frame_tail.empty()) ||
        e->restore_entry_gp || (e->call_sig->bridge_gp_results && (!cur_func_ || cur_func_->arm64_frame_steps <= 1u)) ||
        (e->flags & (kCExprFlagZeroQ0 | kCExprFlagCapturedX8)) || frame_out_.empty()) {
      declaration_conflict_ = true;
      return;
    }
    const uint32_t gp = e->arg_count - first - 2u;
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
      if (j >= gp) {
        emit_sv(cur_func_->arm64_x8_gp_name);
        emit_ch('[');
        emit_u64_dec(j);
        emit_ch(']');
        continue;
      }
      const auto* arg = e->args[first + j];
      const auto type = printed_type(arg);
      if (type.ptr_depth || type.kind == CTYPE_PTR) emit_c("(uint64_t)");
      emit_child_expr(arg, expr_precedence(arg) < 14u, depth);
    }
    for (uint32_t j = 0u; j < 8u; ++j) {
      const auto* group = e->args[first + gp + j / 4u];
      if (!group || group->kind != CEXPR_VAR) { declaration_conflict_ = true; return; }
      field(j < 4u ? "lo.v" : "hi.v");
      emit_u64_dec(j % 4u);
      emit_c(" = ");
      const CExpr* vec_override = (cur_func_ && j < cur_func_->arm64_frame_vec_count &&
                                   cur_func_->arm64_frame_vecs && cur_func_->arm64_frame_vecs[j])
          ? cur_func_->arm64_frame_vecs[j] : (!j && e->third ? e->third : nullptr);
      if (vec_override) {
        emit_child_expr(vec_override, expr_precedence(vec_override) < 2u, depth);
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
        // #10016 (test_aapcs64_x8_icall_distinct_target_and_sret): AAPCS64 BLR
        // with local X8 indirect result passes target in e->lhs and X8 in args[0]
        // (first==0) while carrying kCExprFlagEntryX8 or kCExprFlagCapturedX8.
        (e->lhs && !e->outgoing_stack_bytes && !first && !(e->flags & (kCExprFlagEntryX8 | kCExprFlagCapturedX8))) ||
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
    // #10016 (corpus 2146, test_aapcs64_x8_icall_multi_gp_result): captured
    // indirect calls (e->lhs) with a writable GP bank save X0..X7 into hex_gp.
    if (result_count && (!call_decls_ || !call_decls_->needs_gp_bank() ||
                         result_count < 2u || result_count > 4u ||
                         e->type.kind != CTYPE_CUSTOM || e->type.ptr_depth ||
                         e->type.width_bits != result_count * 64u)) {
      declaration_conflict_ = true;
      return;
    }
    if (result_count) emit_ch('(');
    const CBridgeOverrideNode* ov = nullptr;
    if (cur_func_) {
      for (const CBridgeOverrideNode* n = cur_func_->arm64_bridge_overrides; n; n = n->next) {
        if (n->call == e) { ov = n; break; }
      }
    }
    const bool zero_q0 = e->flags & kCExprFlagZeroQ0;
    const bool has_pre = e->restore_entry_gp || zero_q0 || e->third ||
                         (ov && (ov->vec_mask || ov->gp_mask));
    if (has_pre) {
      // Sequence the restores/overrides with this call even inside a conditional.
      emit_ch('(');
      if (zero_q0 || e->third) {
        emit_child_expr(e->args[gp + first], false, depth);
        emit_c(".v0 = ");
        if (zero_q0) emit_c("(hex_vec128_t){0}");
        else emit_child_expr(e->third, expr_precedence(e->third) < 2u, depth);
        emit_c(", ");
      }
      if (ov && ov->vec_mask) {
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (!(ov->vec_mask & (1u << r)) || !ov->vec_exprs[r]) continue;
          emit_child_expr(e->args[gp + first + (r / 4u)], false, depth);
          emit_c(".v");
          emit_u64_dec(r % 4u);
          emit_c(" = ");
          emit_child_expr(ov->vec_exprs[r], expr_precedence(ov->vec_exprs[r]) < 2u, depth);
          emit_c(", ");
        }
      }
      for (uint32_t r = gp; r < 8u; ++r) {
        if (ov && (ov->gp_mask & (1u << r)) && ov->gp_exprs[r]) {
          emit_sv(cur_func_->arm64_x8_gp_name);
          emit_ch('[');
          emit_u64_dec(r);
          emit_c("] = ");
          emit_child_expr(ov->gp_exprs[r], expr_precedence(ov->gp_exprs[r]) < 2u, depth);
          emit_c(", ");
        } else if (e->restore_entry_gp & (1u << r)) {
          emit_entry_gp_assignment(r);
          emit_c(", ");
        }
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
    if (has_pre) emit_ch(')');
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
      if (opts_.reduction_display_width && set.names[i] == "__possible_fp_return") continue;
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
        if (sig->indirect_result_x8 || sig->swift_context_last) emit_c("__attribute__((swiftcall)) ");
        emit_type(sig->ret_type);
        emit_ch(' ');
        // REG-CTYPE-DECL: glibc defines tolower(c) and isalpha(c) as macros.
        // Parentheses keep this declaration valid after <ctype.h>.
        const bool macro_name = is_ctype_macro_name(set.names[i]);
        if (macro_name) emit_ch('(');
        emit_sv(set.names[i]);
        if (macro_name) emit_ch(')');
        emit_ch('(');
        if (sig->param_count == 0u || !sig->param_types) {
          if (!sig->is_variadic) emit_c("void");
        } else {
          for (uint32_t p = 0u; p < sig->param_count; ++p) {
            if (p > 0u) emit_c(", ");
            emit_type(sig->param_types[p]);
            if (!p && sig->indirect_result_x8) emit_c(" __attribute__((swift_indirect_result))");
            if (p + 1u == sig->param_count && sig->swift_context_last)
              emit_c(" __attribute__((swift_context))");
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
        // REG-CTYPE-UNPROTOTYPED (test_ctype_declarations). Even
        // isblank() expands after <ctype.h>. Declare (isblank)() instead.
        const bool macro_name = is_ctype_macro_name(set.names[i]);
        if (macro_name) emit_ch('(');
        emit_sv(set.names[i]);
        if (macro_name) emit_ch(')');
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

  // REG-LINE-MAP-FOLDED-ELSE-IF: `else { v = f(); if (v) ... }` folds into an
  // `else if`, which does not pass emit_stmt: keep the address of `v = f()`.
  void record_else_if_line(const CStmt* s) {
    folded_line_ = s->folded_count ? s : nullptr;
    record_line(s->source_addr, s->source_block);
  }

  void record_line(uint64_t addr, uint32_t block_id) {
    if (const CStmt* s = folded_line_) {
      folded_line_ = nullptr;
      record_line(addr, block_id);
      const uint32_t folded_block = s->folded_block_plus_one ? s->folded_block_plus_one - 1u : block_id;
      for (uint32_t i = 0u; i < s->folded_count; ++i) record_line(s->folded_addrs[i], folded_block);
      return;
    }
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

  // REG-LINE-MAP-OPERANDS: `cmp w8,#0; b.gt L` prints as one `if (v > 0)` with
  // the address of B.GT, and `v = a1[8] - a2 * a1[9]` holds two loads and a MUL.
  // An instruction that is printed inside a line belongs to that line. A name or
  // a constant is not one: its address can be that of an earlier definition.
  // Half of the entries stay reserved for the lines themselves.
  void record_operand(const CExpr* e) {
    if (e->source_addr == 0ULL || e->kind == CEXPR_VAR || e->kind == CEXPR_CONST_INT ||
        e->kind == CEXPR_CONST_FLOAT || e->kind == CEXPR_CONST_STR || e->kind == CEXPR_CAST) return;
    const size_t n = linemap_.size();
    if (n == 0u || n >= opts_.max_linemap_entries / 2u || linemap_.back().line_no != current_line_) return;
    for (size_t i = n; i > 0u && n - i < 32u && linemap_[i - 1u].line_no == current_line_; --i)
      if (linemap_[i - 1u].addr == e->source_addr) return;
    record_line(e->source_addr, e->source_block);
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
          case 64u: emit_c(t.custom_name == hex::StringView("__SIZE_TYPE__") ? "__SIZE_TYPE__" : "uint64_t"); break;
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
    // REG-FRAME-LVALUE, test_frame_lvalues and test_private_gp_save_area.
    // Preserve the AAPCS64 SP alignment for pointers formed by &* and
    // for the GP slots shared with the bridge.
    if (d.name.starts_with("stack_frame[") && d.type.equals(CType::u(8)))
      emit_c("_Alignas(16) ");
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

  // #10016, test_resume_spilled_entry_sp_x8 and test_private_gp_save_area.
  // Bridge code shares aligned, full GP slots with assembly. Preserve those
  // accesses only at known multiples of eight from the bridge frame base.
  bool bridge_word(const CExpr* e) const {
    if (!cur_func_->resume_bytes && !cur_func_->arm64_frame_bytes &&
        !call_decls_->stack_bridges && !call_decls_->x8_bridges) return false;
    for (unsigned n = 0; e && n < 32; ++n) {
      if (e->kind == CEXPR_VAR) return e->text == "stack_frame";
      if (e->kind != CEXPR_CAST &&
          !(e->kind == CEXPR_BINARY && (e->op == CBIN_ADD || e->op == CBIN_SUB) &&
            e->rhs && e->rhs->kind == CEXPR_CONST_INT && !(e->rhs->int_val & 7u))) return false;
      e = e->lhs;
    }
    return false;
  }

  const CExpr* byte_frame_address(const CExpr* e) const {
    if (!call_decls_ || !call_decls_->uses_frame || !e || !e->lhs ||
        !e->type.is_known() || e->type.kind == CTYPE_FUNC_PTR || e->type.kind == CTYPE_ARRAY)
      return nullptr;
    const auto* ptr = e->lhs;
    if (e->kind == CEXPR_FIELD) {
      // #10308 / 5120583437, test_frame_lvalues: p->s.hi and p[i].hi
      // must transfer only the final field, never the containing object.
      if (const auto* root = member_root(e)) {
        const auto* element = indexed_element(root);
        return element ? element->lhs : member_pointer(root);
      }
      ptr = member_pointer(e);
      if (!ptr || ptr->type.ptr_depth != 1u ||
          (ptr->type.kind != CTYPE_STRUCT && ptr->type.kind != CTYPE_CUSTOM)) return nullptr;
    } else {
      if (e->kind != CEXPR_DEREF && e->kind != CEXPR_INDEX) return nullptr;
      // #10016, test_shared_byte_cursor. STRB W0,[X21],#1 already
      // accesses the byte array in its declared type, at alignment one.
      if (e->type.equals(CType::u(8))) return nullptr;
    }
    unsigned budget = 32;
    if (!var_decl_index_->may_address_frame(ptr, budget)) return nullptr;
    if (e->kind == CEXPR_DEREF && e->type.equals(CType::u(64)) && bridge_word(ptr)) return nullptr;
    return ptr->kind == CEXPR_CAST ? ptr->lhs : ptr;
  }

  // REG-TRANSFER-CASTS (test_transfer_address_casts). Every conversion
  // between data pointers, or through a 64-bit integer, is dropped by
  // the final (void*) anyway. Print (void*)(p + 4) instead of
  // (void*)((uint64_t*)(p + 4)). Keep integer casts around integers,
  // since these can truncate or extend the address.
  const CExpr* peel_address_casts(const CExpr* e) const {
    for (unsigned i = 0; i < 32u && e->kind == CEXPR_CAST && e->lhs; ++i) {
      CType inner{};
      const bool from_pointer = (e->lhs->kind == CEXPR_CAST && is_data_ptr(e->lhs->type)) ||
                                (declared_var_type(e->lhs, &inner) && is_data_ptr(inner));
      if (!is_data_ptr(e->type) && !(from_pointer && is_gp_int64_or_intptr(e->type))) break;
      e = e->lhs;
    }
    return e;
  }

  void emit_transfer_address(const CExpr* access, const CExpr* address, uint32_t depth, bool read = false) {
    if (access->kind == CEXPR_FIELD) {
      if (const auto* root = member_root(access)) {
        emit_member_address(access, root, depth);
        return;
      }
      auto object = member_pointer(access)->type;
      --object.ptr_depth;
      emit_c(read ? "(const void*)((uintptr_t)(" : "(void*)((uintptr_t)(");
      emit_expr(address, depth + 1u);
      emit_c(") + __builtin_offsetof("); emit_type(object); emit_c(", ");
      emit_sv(access->text); emit_c("))");
    } else if (access->kind == CEXPR_INDEX) {
      emit_c(read ? "(const void*)((uintptr_t)(" : "(void*)((uintptr_t)(");
      emit_expr(address, depth + 1u);
      emit_c(") + ("); emit_expr(access->rhs, depth + 1u);
      emit_c(") * sizeof("); emit_type(access->type); emit_c("))");
    } else {
      // REG-FRAME-ADDRESS (test_frame_lvalues). q + 4 and c ? q : q
      // can be integers or const pointers despite a mutable pointer annotation.
      address = peel_address_casts(address);
      CType declared{};
      if (declared_var_type(address, &declared) && is_data_ptr(declared) && !declared.is_const) {
        emit_expr(address, depth + 1u);
      } else {
        emit_c(read ? "(const void*)(" : "(void*)(");
        emit_expr(address, depth + 1u);
        emit_ch(')');
      }
    }
  }

  // REG-FRAME-ADDRESS (test_frame_lvalues). &p->s.hi and &p[i].hi
  // name a member behind another member or element. Spelling them as an
  // lvalue takes the address of a packed temporary's member. Add the
  // complete designator to the address of the outermost object instead.
  // Plain &p->hi remains with byte_frame_address.
  const CExpr* member_root(const CExpr* e) const {
    const auto* root = outer_member(e);
    if (!call_decls_ || !call_decls_->uses_frame || !root || !root->lhs) return nullptr;
    const auto* element = indexed_element(root);
    if (root == e && !element) return nullptr;
    const auto* ptr = element ? element->lhs : member_pointer(root);
    unsigned budget = 32;
    return ptr && (element ? record(element->type, 0u) : record(ptr->type, 1u)) &&
           var_decl_index_->may_address_frame(ptr, budget) ? root : nullptr;
  }

  static bool record(const CType& t, uint8_t depth) {
    return t.ptr_depth == depth && (t.kind == CTYPE_STRUCT || t.kind == CTYPE_CUSTOM);
  }

  void emit_designator(const CExpr* e, const CExpr* root) {
    if (e != root) { emit_designator(e->lhs, root); emit_ch('.'); }
    emit_sv(e->text);
  }

  void emit_member_address(const CExpr* e, const CExpr* root, uint32_t depth) {
    const auto* element = indexed_element(root);
    const auto* ptr = element ? element->lhs : member_pointer(root);
    auto object = element ? element->type : ptr->type;
    object.ptr_depth = 0u;
    emit_c("(void*)((uintptr_t)(");
    emit_expr(ptr->kind == CEXPR_CAST ? ptr->lhs : ptr, depth + 1u);
    emit_ch(')');
    if (element) {
      emit_c(" + ("); emit_expr(element->rhs, depth + 1u);
      emit_c(") * sizeof("); emit_type(object); emit_ch(')');
    }
    emit_c(" + __builtin_offsetof("); emit_type(object); emit_c(", ");
    emit_designator(e, root);
    emit_c("))");
  }

  // #10308 / 5120583443, test_external_slot_after_frame_publication:
  // *box->slot may inherit volatile from the external member declaration.
  // The inferred pointer does not carry that information. Do not copy away
  // the access (or lose the byte frame's alignment and alias guarantees).
  static bool external_slot(const CExpr* e) {
    if (!e) return false;
    // PR10308-EXTERNAL-FRAME-MEMBER: after box = (Box*)stack_frame,
    // discarding box->s.hi (volatile uint32_t in the C declaration)
    // must still read those four bytes. Generated frame members have
    // known types; external member declarations may carry qualifiers.
    if (e->kind == CEXPR_FIELD) return !(e->flags & kCExprFlagFrameMember);
    return (e->kind == CEXPR_DEREF || e->kind == CEXPR_INDEX) && e->lhs &&
           e->lhs->kind == CEXPR_FIELD && !(e->lhs->flags & kCExprFlagFrameMember);
  }

  // Use the same complete designator as emit_member_address; the probe
  // names the actual C member without reading the guest or constructing
  // a containing-object value. byte_frame_address proved this root.
  void emit_member_qualifier_operand(const CExpr* e) {
    const auto* root = member_root(e);
    if (!root) root = e;
    const auto* element = indexed_element(root);
    const auto* ptr = element ? element->lhs : member_pointer(root);
    auto object = element ? element->type : ptr->type;
    object.ptr_depth = 0u;
    emit_c("((");
    emit_type(CType::ptr_to(object));
    emit_c(")0)->");
    emit_designator(e, root);
  }

  // Pointer compatibility (unlike scalar compatibility) distinguishes
  // qualifications on its pointee. Select a pointer to the *IR type*
  // carrying just q, never the size or arithmetic of an external char/void
  // pointee. All expressions involving the field are unevaluated.
  void emit_qualified_slot_pointer(const CExpr* e, const char* q, uint32_t depth) {
    emit_c("__builtin_choose_expr(__builtin_types_compatible_p(__typeof__(");
    if (e->kind == CEXPR_FIELD) {
      emit_c("&("); emit_member_qualifier_operand(e); emit_c(")), ");
      emit_c(q); emit_c(" __typeof__("); emit_member_qualifier_operand(e); emit_c(") *), (");
    } else {
      // A field loaded *from* the byte frame may itself be a pointer.
      // The packed value access has the IR pointer type, so its typeof
      // cannot witness the external pointee's qualifiers. The complete
      // member designator still can.
      const bool frame_member = byte_frame_address(e->lhs) != nullptr && e->lhs->kind == CEXPR_FIELD;
      const auto operand = [&]() {
        if (frame_member) emit_member_qualifier_operand(e->lhs);
        else emit_expr(e->lhs, depth + 1u);
      };
      operand(); emit_c("), "); emit_c(q); emit_c(" __typeof__(*(");
      operand(); emit_c(")) *), (");
    }
    emit_c(q);
    emit_c(" __typeof__("); emit_type(e->type); emit_c(")*)0, (");
    emit_type(CType::ptr_to(e->type)); emit_c(")0)");
  }

  // Keep an lvalue for compound assignments and increment/decrement. The
  // single packed member has alignment one and may alias any byte of the
  // frame. Never evaluate a read-modify-write address twice.
  void emit_frame_lvalue(const CExpr* e, const CExpr* addr, uint32_t depth) {
    emit_c("((struct __attribute__((packed, may_alias)) { ");
    if (external_slot(e)) {
      // A struct pointer field is not variably modified: typeof does not
      // evaluate its operand. The runtime address is evaluated exactly once.
      // The conditional combines const and volatile on the pointed-to
      // type (C11 6.5.15p6), without dropping the modeled access width.
      emit_c("__typeof__(*(0 ? "); emit_qualified_slot_pointer(e, "const", depth);
      emit_c(" : "); emit_qualified_slot_pointer(e, "volatile", depth); emit_c("))");
    } else {
      emit_type(e->type);
    }
    emit_c(" value; }*)");
    emit_transfer_address(e, addr, depth);
    emit_c(")->value");
  }

  static bool byte_pointer(const CType& t) {
    return t.ptr_depth == 1u &&
           (((t.kind == CTYPE_INT || t.kind == CTYPE_UINT) && t.width_bits == 8u) ||
            (t.kind == CTYPE_CUSTOM && t.custom_name == "char"));
  }

  static bool integer_word(const CType& t, unsigned pointer_depth) {
    return t.ptr_depth == pointer_depth && t.width_bits == 64u && (t.kind == CTYPE_INT || t.kind == CTYPE_UINT);
  }

  // REG-RAW-SLOTS (test_constant_table_offsets, test_indexed_pointer_alias).
  // LDR X8,[X0,#8] can address the second int* as (uint8_t*)X0 + 8,
  // while indexed loads use (uintptr_t)X0 + i*8. Peel casts only for
  // classification. The transfer evaluates the original address once.
  static const CExpr* peel_slot_casts(const CExpr* base, bool allow_word_pointer) {
    for (unsigned i = 0; i < 8 && base && base->kind == CEXPR_CAST; ++i) {
      const auto& t = base->type;
      if (!is_gp_int64_or_intptr(t) && !byte_pointer(t) && !(t.ptr_depth == 1u && t.kind == CTYPE_VOID) &&
          !(allow_word_pointer && integer_word(t, 1u))) return nullptr;
      base = base->lhs;
    }
    return base;
  }

  bool slot_table_type(const CExpr* base, CType& table) const {
    // REG-SPILL-RESIZE (test_nullable_allocator_returns). A uint64_t*
    // cast on the base itself can type a reloaded allocation (sv_32)
    // receiving char* elements. Do not look through it to the spill word.
    base = peel_slot_casts(base, false);
    return declared_var_type(base, &table) && (is_data_ptr(table) || is_gp_int64_or_intptr(table));
  }

  const CExpr* raw_slot_address(const CExpr* e, const CExpr* stored = nullptr) const {
    if (!e || (e->kind != CEXPR_DEREF && e->kind != CEXPR_INDEX) ||
        !e->lhs || e->lhs->kind != CEXPR_CAST || !e->lhs->lhs ||
        (!is_data_ptr(e->type) && !is_gp_int64_or_intptr(e->type)) ||
        !e->lhs->type.equals(CType::ptr_to(e->type))) return nullptr;
    // REG-UXTW-SLOTS (test_uxtw_slots). (T**)(void*)(base + (i << 3))
    // hides the indexed address behind a second cast. Emit it unchanged.
    const auto* original = e->lhs->lhs;
    const auto* addr = peel_slot_casts(original, true);
    if (!addr) return nullptr;
    CType table{};
    if (addr->kind == CEXPR_BINARY && (addr->op == CBIN_ADD || addr->op == CBIN_SUB) &&
        addr->lhs && addr->rhs && (is_gp_int64_or_intptr(addr->type) || byte_pointer(addr->type))) {
      if (!slot_table_type(addr->lhs, table) &&
          !(addr->op == CBIN_ADD && slot_table_type(addr->rhs, table))) return nullptr;
    } else if (addr->kind != CEXPR_VAR || !slot_table_type(original, table)) {
      return nullptr;
    }
    // REG-INDEXED-POINTER-ALIAS (test_mixed_pointer_table). GCC -O2
    // discards rows[] stores if a void** slot is read through uint32_t**.
    // A matching T** still warrants ordinary T* element accesses.
    if (table.ptr_depth >= 2u) return table.equals(e->lhs->type) ? nullptr : original;
    if (byte_pointer(table) || (table.ptr_depth == 1u && table.kind == CTYPE_VOID)) return original;
    // REG-COMPUTED-WORD-SLOTS (test_computed_word_slots,
    // test_scalar_table_computed_word_slots). Swapping rows[0] and
    // rows[i] (or rows[i] and rows[3-i] when the base is typed as
    // uint64_t) leaves slots typed as words. Plain *rows uses the alias
    // typedef. Computed addresses need byte copies.
    if (!is_data_ptr(e->type))
      return addr->kind == CEXPR_BINARY && integer_word(e->type, 0u) &&
             (integer_word(table, 1u) || is_gp_int64_or_intptr(table))
                 ? original : nullptr;
    if (is_gp_int64_or_intptr(table)) return original;
    // REG-RETURN-POINTER-JOIN (test_joined_library_pointers,
    // test_nullable_allocator_returns). A verified strdup result store
    // has an explicit element conversion and a matching char** return.
    // Preserve that typed assignment into the allocated word buffer.
    if (stored && stored->kind == CEXPR_CAST && (stored->flags & kCExprFlagKeepCast) &&
        stored->type.equals(e->type) && e->type.equals(CType::custom("char", 8u, 1u)) &&
        table.equals(CType::ptr_to(CType::u(64))) && cur_func_ && cur_func_->ret_type.equals(e->lhs->type))
      return nullptr;
    return table.ptr_depth == 1u && (table.kind == CTYPE_INT || table.kind == CTYPE_UINT) &&
           (table.width_bits == 32u || table.width_bits == 64u) ? original : nullptr;
  }

  bool compact_slot(const CExpr* e) const {
    return compact_words_ && e && e->type.equals(CType::u(64)) && !external_slot(e);
  }

  // The exact validated slot address is evaluated once. Do not introduce
  // a naturally aligned word pointer solely to pass a byte address to C.
  void emit_compact_address(const CExpr* e, const CExpr* address, uint32_t depth, bool read) {
    const auto* addr = peel_address_casts(address);
    if (e->kind == CEXPR_INDEX) { emit_transfer_address(e, addr, depth, read); return; }
    const auto printed = printed_type(addr);
    const bool cast = !is_data_ptr(printed) || (!read && printed.is_const);
    if (cast) emit_c(read ? "(const void*)(" : "(void*)(");
    emit_child_expr(addr, !cast && expr_precedence(addr) < 2u, depth);
    if (cast) emit_ch(')');
  }

  // Copy directly to a matching destination or to a typed compound
  // literal at the original evaluation point. memmove returns the aligned
  // destination, so the only typed dereference is of the new object.
  void emit_slot_load(const CExpr* access, const CExpr* address, const CExpr* dst, uint32_t depth) {
    if (dst && compact_slot(access)) {
      emit_c("__builtin_memmove(&"); emit_expr(dst, depth + 1u); emit_c(", ");
      emit_compact_address(access, address, depth, true); emit_c(", 8)");
      return;
    }
    if (dst) {
      emit_c("__builtin_memmove(&"); emit_expr(dst, depth + 1u);
    } else {
      auto value = access->type;
      if (!value.ptr_depth) value.is_const = false;
      emit_c("(*("); emit_type(CType::ptr_to(value));
      emit_c(")__builtin_memmove(&("); emit_type(value); emit_c("){0}");
    }
    emit_c(", ");
    emit_transfer_address(access, address, depth, true);
    emit_c(", sizeof(");
    if (dst) emit_expr(dst, depth + 1u);
    else emit_type(access->type);
    emit_c("))");
    if (!dst) emit_ch(')');
  }

  // REG-PRINT-NEG-MIN (test_integer_grouping_and_literals): NEG X
  // preserves the high bit alone. Hexadecimal spelling must not turn
  // a signed result into unsigned (-0x8000000000000000 < 0 is false).
  static bool signed_min_operand(const CExpr* inner) {
    return inner && inner->kind == CEXPR_CONST_INT &&
           (inner->flags & kCExprFlagSigned) != 0u && inner->int_val == (1ULL << 63u);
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
        if (op == CUN_NEG && signed_min_operand(e->lhs))
          return e->type.kind == CTYPE_UINT ? CType::u(64u) : CType::i(64u);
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
      if (e->kind != CEXPR_CAST || !e->lhs || !e->text.empty()) break;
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

  void emit_child_expr(const CExpr* child, bool need_parens, uint32_t depth, bool lvalue = false) {
    if (!child) {
      emit_ch('0');
      return;
    }
    if (need_parens) emit_ch('(');
    emit_expr(child, depth + 1u, lvalue);
    if (need_parens) emit_ch(')');
  }

  void emit_expr(const CExpr* raw_e, uint32_t depth, bool lvalue = false) {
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

    record_operand(e);
    // REG-INDEXED-POINTER-ALIAS, test_indexed_pointer_alias. For
    // &*p, assignment and ++, a copy would lose the slot's identity.
    if (e->kind == CEXPR_DEREF || e->kind == CEXPR_INDEX || e->kind == CEXPR_FIELD) {
      const auto* address = byte_frame_address(e);
      if (!lvalue && !address) address = raw_slot_address(e);
      if (address) {
        if (lvalue || external_slot(e)) emit_frame_lvalue(e, address, depth);
        else emit_slot_load(e, address, nullptr, depth);
        return;
      }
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
          // B6-003: decimal 2^63 through UINT64_MAX need an unsigned
          // suffix in ISO C. See test_integer_grouping_and_literals.
          if (e->int_val > static_cast<uint64_t>(INT64_MAX)) emit_c("ULL");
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

      case CEXPR_RESUME_ERROR:
        if (!cur_func_ || !cur_func_->resume_x8_general ||
            (!cur_func_->resume_error_slot && !cur_func_->resume_error_carrier_slot &&
             !cur_func_->resume_physical_error)) {
          declaration_conflict_ = true;
          return;
        }
        if (cur_func_->resume_test_count) {
          // Structured code can duplicate a join. Count distinct
          // original tests so a duplicate cannot hide a missing branch.
          uint32_t i = 0u;
          while (i < resume_error_reads_ && resume_error_pcs_[i] != e->source_addr) ++i;
          if (i == resume_error_reads_) {
            if (i >= 16u) { declaration_conflict_ = true; return; }
            resume_error_pcs_[resume_error_reads_++] = e->source_addr;
          }
        } else {
          ++resume_error_reads_;
        }
        emit_sv(frame_out_); emit_ch('[');
        emit_u64_dec(cur_func_->resume_physical_error ? 11u :
                     cur_func_->resume_error_slot ? cur_func_->resume_error_slot
                                                  : cur_func_->resume_error_carrier_slot);
        emit_ch(']');
        break;
      case CEXPR_VAR:
        if (e->flags & kCExprFlagEntryX8) {
          emit_sv(entry_x8_);
        } else if (!renamed_main_.empty() && e->text == hex::StringView("main", 4u)) {
          emit_sv(renamed_main_);
        } else {
          emit_sv(e->text);
          // REG-CFSTRING-OPERAND: sub_10056AB04 passes (void*)unk_102762110.
          // Preserve the address and annotate only its exact CFString object,
          // never a shadowing variable (test_objc_dispatch_display_native).
          const auto* slots = opts_.objc_slots;
          uint64_t addr = 0;
          if (slots && cur_func_ && slots->objc_slot_count <= HEX_MAX_OBJC_SLOTS &&
              parse_prefixed_hex_ident(e->text, "unk_", 4u, &addr) &&
              !func_declares_name(*cur_func_, e->text)) {
            for (uint32_t i = slots->selref_count; i < slots->objc_slot_count; ++i) {
              const auto& obj = slots->objc_slots[i];
              if (obj.address != addr || obj.len >= sizeof(obj.name)) continue;
              emit_c(" /* @\"");
              for (uint32_t j = 0; j < obj.len; ++j) {
                if (obj.name[j] == '"' || obj.name[j] == '\\') emit_ch('\\');
                emit_ch(obj.name[j]);
              }
              emit_c("\" */");
              break;
            }
          }
        }
        break;

      case CEXPR_UNARY: {
        const CUnaryOp uop = static_cast<CUnaryOp>(e->op);
        const CExpr* inner = unwrap_cast(e->lhs, depth + 1u);
        const uint8_t iprec = expr_precedence(inner);
        const bool postfix = (uop == CUN_POST_INC || uop == CUN_POST_DEC);
        bool need_p = opts_.minimal_parens ? (iprec < (postfix ? 15u : 14u)) : (iprec < 15u);
        if (uop == CUN_NEG && inner) {
          // B6-006 (test_integer_grouping_and_literals): NEG X of the
          // signed minimum returns its own bit pattern. Spelling the
          // negation as a signed C operation would overflow.
          if (signed_min_operand(inner)) {
            if (e->type.kind == CTYPE_UINT) emit_c("9223372036854775808ULL");
            else emit_i64_dec(INT64_MIN);
            break;
          }
          if (inner->kind == CEXPR_UNARY &&
              (inner->op == CUN_NEG || inner->op == CUN_PRE_DEC)) {
            need_p = true;
          } else if (inner->kind == CEXPR_CONST_INT &&
                     (inner->flags & kCExprFlagSigned) != 0u &&
                     (inner->flags & kCExprFlagPreferHex) == 0u &&
                     static_cast<int64_t>(inner->int_val) < 0) {
            need_p = true;
          } else if (inner->kind == CEXPR_CONST_FLOAT) {
            const bool is_f32 = (inner->flags & kCExprFlagFloat32) != 0u;
            const bool neg_fp = is_f32 ? (((static_cast<uint32_t>(inner->int_val) >> 31u) & 1u) != 0u)
                                       : (((inner->int_val >> 63u) & 1ULL) != 0ULL);
            if (neg_fp) need_p = true;
          }
        }

        const bool mutates = postfix || uop == CUN_PRE_INC || uop == CUN_PRE_DEC;
        const bool snapshot = in_call_argument_ && !lvalue && mutates &&
            e->type.equals(CType::u(64)) && alias_word_lvalue(inner, depth);
        if (snapshot) emit_c("((uint64_t){");
        if (postfix) {
          emit_child_expr(inner, need_p, depth, true);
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
          emit_child_expr(inner, need_p, depth, uop == CUN_PRE_INC || uop == CUN_PRE_DEC);
        }
        if (snapshot) emit_c("})");
        break;
      }

      case CEXPR_DEREF: {
        const CExpr* inner = unwrap_cast(e->lhs, depth + 1u);
        const uint8_t iprec = expr_precedence(inner);
        const bool need_p = opts_.minimal_parens ? (iprec < 14u) : (iprec < 15u);
        const CType alias = word_access_pointer(e, inner);
        // PR #10308 / REG-ALIAS-ARG-ABI: GCC 14 AArch64 -O0 rejects
        // a function argument carrying the aligned(1) typedef itself
        // (aarch64_function_arg_alignment ICE). An ordinary uint64_t
        // compound literal snapshots the 64-bit value exactly once;
        // preserve the unaligned alias lvalue and all address evaluation.
        const bool snapshot = in_call_argument_ && !lvalue && alias.is_known();
        if (snapshot) emit_c("((uint64_t){");
        emit_ch('*');
        emit_word_access_cast(e, alias);
        emit_child_expr(inner, need_p, depth);
        if (snapshot) emit_c("})");
        if (!e->text.empty()) {
          emit_c(" /* at "); emit_sv(e->text); emit_c(" */");
        }
        break;
      }

      case CEXPR_ADDR_OF: {
        const CExpr* inner = unwrap_cast(e->lhs, depth + 1u);
        // REG-FRAME-ADDRESS (test_frame_lvalues). &*q must have pointer
        // type even for an integer declaration. Compute &p[i] and &p->hi
        // directly to avoid taking the address of a packed member.
        if (const auto* addr = byte_frame_address(inner)) {
          emit_ch('('); emit_type(e->type); emit_ch(')');
          if (inner->kind == CEXPR_DEREF)
            emit_child_expr(inner->lhs, expr_precedence(inner->lhs) < 14u, depth);
          else
            emit_transfer_address(inner, addr, depth);
          break;
        }
        if (const auto* root = inner && inner->kind == CEXPR_FIELD ? member_root(inner) : nullptr) {
          emit_ch('('); emit_type(e->type); emit_ch(')');
          emit_member_address(inner, root, depth);
          break;
        }
        const uint8_t iprec = expr_precedence(inner);
        const bool need_p = opts_.minimal_parens ? (iprec < 14u) : (iprec < 15u);
        emit_ch('&');
        emit_child_expr(inner, need_p, depth, true);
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
        if (!reduction_cvt_.empty() && e->type.kind == CTYPE_FLOAT && !e->type.ptr_depth &&
            e->type.width_bits == opts_.reduction_display_width && e->lhs &&
            e->lhs->type.kind == CTYPE_INT && !e->lhs->type.ptr_depth && e->lhs->type.width_bits == 32u) {
          emit_sv(reduction_cvt_);
          emit_ch('(');
          emit_expr(e->lhs, depth + 1u);
          emit_ch(')');
          break;
        }
        const CExpr* inner = collapse_cast_operand(e->type, e->lhs, depth + 1u);
        const uint8_t iprec = expr_precedence(inner);
        const bool need_p = opts_.minimal_parens ? (iprec < 14u) : (iprec < 15u);
        emit_ch('(');
        emit_type(e->type);
        emit_ch(')');
        emit_child_expr(inner, need_p, depth);
        // REG-ELF-DISPLAY-STRINGS: an address-valued operand retains
        // its identity even when its pointee has a printable prefix.
        if (!e->text.empty()) { emit_c(" /* "); emit_sv(e->text); emit_c(" */"); }
        break;
      }

      case CEXPR_BINARY: {
        if (!reduction_add_.empty() && e->type.kind == CTYPE_FLOAT &&
            !e->type.ptr_depth && e->type.width_bits == opts_.reduction_display_width &&
            (e->op == CBIN_ADD || e->op == CBIN_SUB || e->op == CBIN_DIV ||
             (e->op == CBIN_MUL && !reduction_mul_.empty()))) {
          emit_sv(e->op == CBIN_ADD ? reduction_add_ : e->op == CBIN_SUB ? reduction_sub_ :
                  e->op == CBIN_MUL ? reduction_mul_ : reduction_div_);
          emit_ch('(');
          emit_expr(e->lhs, depth + 1u);
          emit_c(", ");
          emit_expr(e->rhs, depth + 1u);
          emit_ch(')');
          break;
        }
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
        // REG-DISPLAY-ZERO: (uint32_t)byte != 0 tests the byte itself.
        // A 64-bit value of 1 << 32 must still test zero after truncation.
        // Consult the actual declaration, not the expression annotation.
        // See probe_zero_tests in cast-expr-simplify-proof.py.
        if (opts_.compact_zero_tests && opts_.elide_redundant_casts &&
            (e->op == CCMP_EQ || e->op == CCMP_NE) &&
            r && r->kind == CEXPR_CONST_INT && r->int_val == 0u &&
            l && l->kind == CEXPR_CAST && !l->type.ptr_depth && l->type.kind == CTYPE_UINT &&
            (l->type.width_bits == 32u || l->type.width_bits == 64u)) {
          CType declared{};
          uint16_t bits = 0u;
          if (declared_var_type(l->lhs, &declared) && declared.width_bits &&
              (declared.kind == CTYPE_INT || declared.kind == CTYPE_UINT) &&
              gp_int_cast_info(declared, &bits, nullptr) && bits <= l->type.width_bits) {
            l = l->lhs;
          }
        }
        const uint8_t lprec = expr_precedence(l);
        const uint8_t rprec = expr_precedence(r);
        const bool lp = opts_.minimal_parens ? (lprec < pprec) : (lprec < 15u);
        const bool rp = opts_.minimal_parens ? (rprec <= pprec) : (rprec < 15u);
        // REG-PRINT-U64-CMP (test_integer_grouping_and_literals):
        // 17ULL > (int64_t)-1 is false, whereas 17 > -1 is true.
        // Preserve the conversion in ordered comparisons on either side.
        // Check the original operand so an elided signed cast still wins.
        auto emit_operand = [&](const CExpr* raw, const CExpr* operand, const CExpr* other, bool parens) {
          emit_child_expr(operand, parens, depth);
          if (e->op == CCMP_EQ || e->op == CCMP_NE || !raw || !other ||
              raw->kind != CEXPR_CONST_INT || !raw->type.equals(CType::u(64u)) ||
              (raw->flags & (kCExprFlagSigned | kCExprFlagPreferHex)) != 0u ||
              raw->int_val > static_cast<uint64_t>(INT64_MAX)) return;
          CType peer = exact_emitted_c_type(other, depth);
          if (!cur_func_ && other->kind == CEXPR_VAR) peer = other->type;
          if (promoted_gp_int_type(peer).kind == CTYPE_INT) emit_c("ULL");
        };
        emit_operand(e->lhs, l, r, lp);
        emit_c(cmp_op_str(static_cast<CCmpOp>(e->op)));
        emit_operand(e->rhs, r, l, rp);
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
        } else if (needs_indirect_x8_cast(e)) {
          const CFuncSig* sig = e->call_sig;
          emit_c("((__attribute__((swiftcall)) ");
          emit_type(sig->ret_type);
          emit_c(" (*)(");
          for (uint32_t p = 0u; p < sig->param_count; ++p) {
            if (p > 0u) emit_c(", ");
            emit_type(sig->param_types[p]);
            if (p == 0u) emit_c(" __attribute__((swift_indirect_result))");
          }
          emit_c("))(void*)");
          if (!renamed_main_.empty() && e->text == hex::StringView("main", 4u)) {
            emit_sv(renamed_main_);
          } else {
            emit_sv(e->text);
          }
          emit_ch(')');
        } else if (!renamed_main_.empty() && e->text == hex::StringView("main", 4u)) {
          emit_sv(renamed_main_);
        } else {
          emit_sv(e->text);
        }
        emit_ch('(');
        for (uint32_t i = 0u; i < e->arg_count; ++i) {
          if (i > 0u) emit_c(", ");
          const CExpr* arg = unwrap_cast(e->args[i], depth + 1u);
          const bool outer_argument = in_call_argument_;
          in_call_argument_ = true;
          emit_call_arg(e, i, arg, depth);
          in_call_argument_ = outer_argument;
        }
        if (e->printf_inputs_unproven) emit_c(" /* variadic arguments not fully verified */");
        if (e->flags & kCExprFlagUnknownIndirectResult) emit_c(" /* unresolved X8 indirect result */");
        if (e->flags & kCExprFlagUnknownSimdArg) emit_c(" /* unresolved SIMD argument */");
        if (e->flags & kCExprFlagUnknownStackArgs) emit_c(" /* unresolved stack arguments */");
        if (opts_.display_forwarded_tail_inputs && e->lhs)
          emit_c(" /* tail branch forwards X2-X8, V0-V7 and stack unchanged, arity unknown */");
        emit_ch(')');
        if (site_cast) emit_ch(')');
        break;
      }

      case CEXPR_INDEX: {
        const CExpr* base = unwrap_base_cast(e->lhs, depth + 1u);
        const bool need_p = expr_precedence(base) < 15u;
        const CType alias = word_access_pointer(e, base);
        const bool snapshot = in_call_argument_ && !lvalue && alias.is_known();
        if (snapshot) emit_c("((uint64_t){");
        emit_word_access_cast(e, alias);
        emit_child_expr(base, need_p, depth);
        emit_ch('[');
        emit_expr(e->rhs, depth + 1u);
        emit_ch(']');
        if (alias.is_known()) emit_ch(')');
        if (snapshot) emit_c("})");
        break;
      }

      case CEXPR_FIELD: {
        const CExpr* base = unwrap_base_cast(e->lhs, depth + 1u);
        const bool need_p = expr_precedence(base) < 15u;
        const bool arrow = (e->flags & kCExprFlagArrow) != 0u;
        emit_child_expr(base, need_p, depth, lvalue && !arrow);
        emit_c(arrow ? "->" : ".");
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
        // REG-ALIAS-ARG-ABI: assignment results retain the aligned(1)
        // lvalue type on GCC14/AArch64 at -O0 (call(*p += 2) and *p = x).
        // Use a normal uint64_t result only for a proven exact word
        // assignment; never replace its lvalue or guess a different type.
        const bool snapshot = in_call_argument_ && !lvalue &&
            e->type.equals(CType::u(64)) && alias_word_lvalue(l, depth);
        if (snapshot) emit_c("((uint64_t){");
        emit_child_expr(l, expr_precedence(l) < 14u, depth, true);
        emit_c(assign_op_str(static_cast<CAssignOp>(e->op)));
        if (l && e->op == CASSIGN_EQ) {
          emit_assigned_value(printed_type(l), r, depth);
        } else {
          emit_child_expr(r, expr_precedence(r) < 2u, depth);
        }
        if (snapshot) emit_c("})");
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
      return;
    }
    // REG-DISPLAY-WORD-SENTINEL (test_display_word_sentinel). A classifier
    // returning MOVN W0,#0 can mean either UINT32_MAX or -1. Keep the bits,
    // type and user notes intact. X0 = 0xFFFFFFFF is positive as int64_t.
    if (!s || opts_.strict_int_to_ptr || !cur_func_) return;
    const bool ret = s->kind == CSTMT_RETURN;
    if (!ret && (s->kind != CSTMT_ASSIGN || s->assign_op != CASSIGN_EQ)) return;
    const CExpr* value = ret ? s->expr : s->rhs;
    if (!value || value->kind != CEXPR_CONST_INT || value->int_val != UINT32_MAX ||
        !(value->flags & kCExprFlagPreferHex)) return;
    const CType dst = ret ? cur_func_->ret_type : printed_type(s->expr);
    if (!dst.ptr_depth && dst.width_bits == 32u && (dst.kind == CTYPE_INT || dst.kind == CTYPE_UINT))
      emit_c(" // -1 as int32_t");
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
      emit_child_expr(l, expr_precedence(l) < 14u, depth, true);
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
    // Same generated expression must compile with plain or volatile field
    // declarations; explicitly discarding it preserves the volatile load.
    const bool slot = external_slot(e) && byte_frame_address(e);
    if (slot) emit_c("(void)(");
    emit_expr(e, depth);
    if (slot) emit_ch(')');
    suppress_call_site_cast_expr_ = saved;
  }

  void emit_stmt(const CStmt* s, uint32_t indent, uint32_t depth, bool trailing_in_block = true) {
    if (!s || oom_ || truncated_) return;
    if (depth >= kMaxPrintDepth) {
      declaration_conflict_ = true;
      truncated_ = true;
      return;
    }
    folded_line_ = s->folded_count ? s : nullptr;

    if (cur_func_ && cur_func_->resume_sites &&
        (s->kind == CSTMT_ASSIGN || s->kind == CSTMT_EXPR ||
         ((cur_func_->resume_general || cur_func_->resume_x8_general) && s->kind == CSTMT_RETURN))) {
      const auto* raw_e = s->kind == CSTMT_ASSIGN ? s->rhs : s->expr;
      const auto* unwrapped = cur_func_->resume_x8_general ? unwrap_resume_call(raw_e) : nullptr;
      const auto* e = unwrapped ? unwrapped : raw_e;
      if (const auto id = resume_id(e); id &&
          !(cur_func_->resume_x8_general && s->kind == CSTMT_RETURN && !cur_func_->resume_sites[id - 1u].is_tail)) {
        record_line(s->source_addr, s->source_block);
        if (cur_func_->resume_general)
          emit_resume_call_general(s, e, s->kind == CSTMT_ASSIGN ? s->expr : nullptr, id, indent, depth);
        else
          emit_resume_call(s, e, raw_e, s->kind == CSTMT_ASSIGN ? s->expr : nullptr, id, indent, depth);
        return;
      }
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
            record_else_if_line(eb);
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
        if (!reduction_value_.empty()) emit_c("#ifdef HEX_A64_RETURN_X0\n");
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
        if (!reduction_value_.empty()) {
          emit_c("#else\n");
          record_line(s->source_addr, s->source_block);
          emit_indent(indent);
          emit_c("return "); emit_sv(reduction_value_); emit_c(";\n#endif\n");
        }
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
        // #10016, test_resume_low_frame_record. STUR D0,[SP,#12]
        // writes eight bytes at four-byte alignment. Copy the bits of the
        // materialized load without constructing an unaligned double lvalue.
        if (cur_func_ && cur_func_->resume_fp_depth && s->assign_op == CASSIGN_EQ &&
            l && l->kind == CEXPR_DEREF && l->lhs && l->lhs->kind == CEXPR_CAST &&
            l->lhs->lhs && !l->type.ptr_depth && l->type.kind == CTYPE_FLOAT &&
            l->type.width_bits == 64u && r && r->kind == CEXPR_VAR &&
            !r->type.ptr_depth && r->type.kind == CTYPE_FLOAT && r->type.width_bits == 64u) {
          emit_c("__builtin_memcpy((void*)(uintptr_t)(");
          emit_expr(l->lhs->lhs, depth + 1u);
          emit_c("), &");
          emit_expr(r, depth + 1u);
          emit_c(", 8);");
          emit_trailing_comment(s);
          emit_ch('\n');
          break;
        }
        // #10016, test_joined_scratch_comparisons. LDUR Xn can read
        // the last eight bytes of an inline string at an odd offset.
        // Copy into the unsigned destination without an unaligned lvalue.
        const CExpr* addr = opts_.joined_tagged_x0 && r && r->kind == CEXPR_DEREF &&
            r->lhs && r->lhs->kind == CEXPR_CAST ? r->lhs->lhs : nullptr;
        // REG-WORD-ALIAS: a pointer slot reached through an untyped cursor
        // need not be aligned or have the inferred pointee's effective type.
        // Copy its representation once, even when the slot overlaps dst.
        CType dst{};
        const bool plain = s->assign_op == CASSIGN_EQ && l && l == s->expr && r && r == s->rhs;
        // REG-SPILL-BYTES (test_overlapping_spill_bytes). Snapshot the
        // converted RHS before writing, even when the two slots overlap.
        const auto* frame_store = s->assign_op == CASSIGN_EQ && !external_slot(l) ? byte_frame_address(l) : nullptr;
        const auto* store = frame_store;
        if (!store && s->assign_op == CASSIGN_EQ) store = raw_slot_address(l, r);
        const auto* load = plain && !external_slot(r) ? byte_frame_address(r) : nullptr;
        if (plain && !load) load = raw_slot_address(r);
        if (store && !frame_store && compact_slot(l)) {
          // #10308 / test_compact_raw_words: aligned(1),may_alias does not
          // legalize assignment between partly overlapping scalar objects
          // (C11 6.5.16.1p3). Use memmove's as-if temporary for raw-to-raw;
          // all other values are converted into a fresh compound literal.
          const bool transfer = load && compact_slot(r);
          emit_c(transfer ? "__builtin_memmove(" : "__builtin_memcpy(");
          emit_compact_address(l, store, depth, false); emit_c(", ");
          if (transfer) {
            emit_compact_address(r, load, depth, true);
          } else {
            emit_c("&(uint64_t){"); emit_assigned_value(l->type, r, depth); emit_ch('}');
          }
          emit_c(", 8)");
        } else if (store) {
          emit_c("__builtin_memcpy(");
          emit_transfer_address(l, store, depth);
          // REG-RAW-SLOTS (test_raw_table_stores). For rows[i] = rows[0],
          // emit_assigned_value loads the source via emit_slot_load before
          // memcpy writes the destination, including when i == 0.
          emit_c(frame_store ? ", (" : ", &(");
          emit_type(l->type);
          emit_c(frame_store ? "[]){" : "){");
          emit_assigned_value(l->type, r, depth);
          emit_c("}, sizeof("); emit_type(l->type); emit_c("))");
        } else if (addr && addr->kind == CEXPR_BINARY && addr->op == CBIN_ADD &&
            addr->rhs && addr->rhs->kind == CEXPR_CONST_INT && (addr->rhs->int_val & 7u) &&
            s->assign_op == CASSIGN_EQ && l && l->kind == CEXPR_VAR &&
            !l->type.ptr_depth && l->type.kind == CTYPE_UINT && l->type.width_bits == 64u &&
            !r->type.ptr_depth && r->type.kind == CTYPE_UINT && r->type.width_bits == 64u) {
          emit_c("__builtin_memcpy(&");
          emit_expr(l, depth + 1u);
          emit_c(", (const void*)(uintptr_t)(");
          emit_expr(addr, depth + 1u);
          emit_c("), 8)");
        } else if (load && declared_var_type(l, &dst) && dst.equals(r->type)) {
          emit_slot_load(r, load, l, depth);
        // #10016 (3654), test_saved_double_results. At -O2 the compiler
        // can exchange the two FADD operands, changing which NaN payload
        // reaches D0. Keep this final addition in architectural order.
        } else if (opts_.joined_d_count && s->resume_write == 0x50u &&
            r && r->kind == CEXPR_BINARY && r->op == CBIN_ADD && l &&
            !l->type.ptr_depth && l->type.kind == CTYPE_FLOAT && l->type.width_bits == 64u) {
          if (ordered_add_name_.empty()) { declaration_conflict_ = true; return; }
          emit_expr(l, depth + 1u); emit_c(" = "); emit_sv(ordered_add_name_);
          emit_c("((double)("); emit_expr(r->lhs, depth + 1u);
          emit_c("), (double)("); emit_expr(r->rhs, depth + 1u); emit_c("))");
        } else {
          emit_child_expr(l, expr_precedence(l) < 14u, depth, true);
          emit_c(assign_op_str(static_cast<CAssignOp>(s->assign_op)));
          if (l && s->assign_op == CASSIGN_EQ) {
            emit_assigned_value(printed_type(l), r, depth);
          } else {
            emit_child_expr(r, expr_precedence(r) < 2u, depth);
          }
        }
        emit_ch(';');
        emit_trailing_comment(s);
        emit_ch('\n');
        if (cur_func_ && cur_func_->resume_sites && s->resume_write) {
          const uint8_t rw = s->resume_write;
          const bool is_vec_rw = (rw >= 0x40u && rw <= 0x67u && (rw & 0x0Fu) < 8u &&
              ((rw & 0xF0u) == 0x40u || (rw & 0xF0u) == 0x50u || (rw & 0xF0u) == 0x60u));
          if (is_vec_rw) {
            const uint32_t vreg = rw & 0x0Fu;
            const uint32_t bank_idx = (cur_func_->resume_general ? 12u : 22u) + 2u * vreg;
            const uint8_t mode = rw & 0xF0u;
            const auto& lt = s->expr->type;
            if (mode == 0x40u) {
              emit_indent(indent); emit_c("__builtin_memcpy(&");
              emit_sv(frame_out_); emit_ch('['); emit_u64_dec(bank_idx); emit_c("], &");
              emit_expr(s->expr, depth + 1u); emit_c(", 16);\n");
            } else if (mode == 0x50u) {
              if (lt.ptr_depth == 0u && (lt.kind == CTYPE_INT || lt.kind == CTYPE_UINT) && lt.width_bits == 64u) {
                emit_indent(indent); emit_sv(frame_out_); emit_ch('['); emit_u64_dec(bank_idx);
                emit_c("] = (uint64_t)("); emit_expr(s->expr, depth + 1u); emit_c(");\n");
              } else {
                emit_indent(indent); emit_c("__builtin_memcpy(&");
                emit_sv(frame_out_); emit_ch('['); emit_u64_dec(bank_idx); emit_c("], &");
                emit_expr(s->expr, depth + 1u); emit_c(", 8);\n");
              }
              emit_indent(indent); emit_sv(frame_out_); emit_ch('['); emit_u64_dec(bank_idx + 1u);
              emit_c("] = 0;\n");
            } else {
              emit_indent(indent); emit_sv(frame_out_); emit_ch('['); emit_u64_dec(bank_idx);
              emit_c("] = 0;\n");
              emit_indent(indent); emit_sv(frame_out_); emit_ch('['); emit_u64_dec(bank_idx + 1u);
              emit_c("] = 0;\n");
              if (lt.ptr_depth == 0u && (lt.kind == CTYPE_INT || lt.kind == CTYPE_UINT) && lt.width_bits == 32u) {
                emit_indent(indent); emit_sv(frame_out_); emit_ch('['); emit_u64_dec(bank_idx);
                emit_c("] = (uint64_t)(uint32_t)("); emit_expr(s->expr, depth + 1u); emit_c(");\n");
              } else {
                emit_indent(indent); emit_c("__builtin_memcpy(&");
                emit_sv(frame_out_); emit_ch('['); emit_u64_dec(bank_idx); emit_c("], &");
                emit_expr(s->expr, depth + 1u); emit_c(", 4);\n");
              }
            }
          } else {
            emit_indent(indent);
            emit_sv(frame_out_);
            emit_c(rw == 0x70u ? "[0] = " : rw == 0x71u ? "[1] = " : rw == 20u ? "[11] = " : "[8] = ");
            emit_c(rw == 32u ? "(uint32_t)" : "(uint64_t)");
            emit_expr(s->expr, depth + 1u);
            emit_c(";\n");
          }
        }
        break;
      }

      case CSTMT_EXPR:
        record_line(s->source_addr, s->source_block);
        emit_indent(indent);
        if (cur_func_ && cur_func_->arm64_frame_bytes && s->expr && s->expr->kind == CEXPR_CALL &&
            s->expr->call_sig && s->expr->call_sig->x8_vector_inout && s->expr->outgoing_stack_bytes)
          emit_frame_arguments(s->expr, indent, depth + 1u);
        else if (!reduction_value_.empty() && s->expr && s->expr->kind == CEXPR_CALL &&
                 s->expr->text == "__possible_fp_return" && s->expr->arg_count == 1u) {
          // The volatile store evaluates the original division even when
          // the caller requests X0. Never turn the FP path into dead code.
          emit_sv(reduction_value_); emit_c(" = ");
          emit_expr(s->expr->args[0], depth + 1u);
        } else if (s->expr) emit_discarded_expr(s->expr, depth + 1u);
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
        record_else_if_line(eb);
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
  const CStmt* folded_line_ = nullptr;  // statement whose folded addresses are still to be recorded
  hex::StringView renamed_main_{};
  hex::StringView entry_x8_{"hex_entry_x8"};
  hex::StringView entry_x20_{"hex_entry_x20"};
  hex::StringView frame_out_{};
  hex::StringView frame_carry_{};
  hex::StringView resume_pc_{}, resume_gp0_{}, resume_tmp_{};
  const CExpr* resume_local_[32]{};
  struct GeneralLiveSet {
    uint64_t w[8]{};
    bool test(uint32_t i) const { return i < 512u && ((w[i >> 6] & (1ULL << (i & 63u))) != 0ULL); }
    void set(uint32_t i) { if (i < 512u) w[i >> 6] |= (1ULL << (i & 63u)); }
    void clear(uint32_t i) { if (i < 512u) w[i >> 6] &= ~(1ULL << (i & 63u)); }
    bool any() const {
      return (w[0] | w[1] | w[2] | w[3] | w[4] | w[5] | w[6] | w[7]) != 0ULL;
    }
    uint32_t count() const {
      uint32_t c = 0u;
      for (uint32_t i = 0u; i < 8u; ++i) c += static_cast<uint32_t>(__builtin_popcountll(w[i]));
      return c;
    }
    void or_with(const GeneralLiveSet& o) {
      for (uint32_t i = 0u; i < 8u; ++i) w[i] |= o.w[i];
    }
    bool eq(const GeneralLiveSet& o) const {
      for (uint32_t i = 0u; i < 8u; ++i) if (w[i] != o.w[i]) return false;
      return true;
    }
  };
  struct GeneralResumeOcc {
    const CStmt* stmt = nullptr;
    GeneralLiveSet live_mask{};
  };
  GeneralResumeOcc* resume_general_occs_ = nullptr;
  uint32_t resume_general_occ_count_ = 0u;
  uint8_t* resume_emit_site_ = nullptr;
  GeneralLiveSet resume_stack_alias_mask_{};
  uint8_t resume_param_kind_[64]{};
  uint8_t resume_param_slot_[64]{};
  struct ResumeOcc {
    const CStmt* stmt = nullptr;
    uint16_t* spill_vars = nullptr;
    uint16_t receiver_var_plus_one = 0u;
    uint16_t remat_vars[16]{};
    uint8_t spill_cnt = 0u;
    uint8_t remat_cnt = 0u;
  };
  ResumeOcc* resume_occs_ = nullptr;
  uint32_t resume_occ_count_ = 0u;
  uint32_t resume_extra_spill_bytes_ = 0u;
  uint8_t resume_x20_reserved_slot_ = 0u;
  bool resume_use_fp_spills_ = false;
  const uint8_t* resume_u128_narrow_ = nullptr;
  uint32_t resume_x20_saved_off_ = 0u;
  uint32_t resume_emit_total_ = 0u;
  bool* resume_emit_is_tail_ = nullptr;
  uint8_t* resume_emit_capture_ = nullptr;
  uint32_t resume_error_reads_ = 0u;
  uint64_t resume_error_pcs_[16]{};
  uint32_t resume_emit_seq_ = 0u;
  const CExpr** resume_remat_expr_ = nullptr;
  hex::StringView word_alias_{};
  bool compact_words_ = false;
  bool in_call_argument_ = false;
  hex::StringView body_name_{};
  hex::StringView step_base_name_{};
  hex::StringView epilogue_name_{};
  hex::StringView epilogue_x0_name_{};
  hex::StringView ordered_add_name_{};
  hex::StringView reduction_value_{};
  hex::StringView reduction_cvt_{}, reduction_add_{}, reduction_sub_{}, reduction_mul_{}, reduction_div_{};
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
