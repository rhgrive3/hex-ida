#ifndef HEX_IDA_STYLE_COMMON_HPP
#define HEX_IDA_STYLE_COMMON_HPP

#include <stddef.h>
#include <stdint.h>
#include "hex_abi.hpp"
#include "hex_ida_passes.hpp"
#include "hex_ida_style.hpp"
#include "decomp_arena.hpp"

namespace hex_style {

using hex_decomp::AVec;
using hex_decomp::BitSet;
using hex_decomp::Str;
using hex_decomp::StrBuf;
using hex_decomp::VolatileArena;
using hex_decomp::bytes_copy;
using hex_decomp::bytes_eq;
using hex_decomp::bytes_zero;
using hex_decomp::is_alpha;
using hex_decomp::is_digit;
using hex_decomp::is_hex;
using hex_decomp::is_ident_start;
using hex_decomp::is_word;
using hex_decomp::is_ws;

// OUT-R8-001: address-of or member access does not prove storage duration.
// Restrict the exception to direct stores into generated stack slots.
inline bool is_stack_buf_store_only(Str code) {
  const int32_t eq = code.find_char('=');
  if (eq < 0) return false;
  const Str lhs = code.slice(0u, static_cast<uint32_t>(eq)).trim();
  if (lhs.starts_with_c("stack_buf[") && lhs.n > 11u && lhs.p[lhs.n - 1u] == ']') {
    for (uint32_t i = 10u; i + 1u < lhs.n; ++i) {
      if (!is_digit(lhs.p[i])) return false;
    }
    return true;
  }
  if (!lhs.starts_with_c("local_sp_") || lhs.n <= 9u) return false;
  for (uint32_t i = 9u; i < lhs.n; ++i) {
    if (!is_hex(lhs.p[i])) return false;
  }
  return true;
}
using hex_decomp::str_c;

// ============================================================================
// Core Data Structures (all POD / trivially copyable, arena-backed in VOLATILE_B)
// ============================================================================

struct StrKV {
  Str key;
  Str val;
};

struct StrSet {
  AVec<Str> items;

  bool has(Str s) const {
    for (uint32_t i = 0u; i < items.len; ++i) {
      if (items[i].eq(s)) return true;
    }
    return false;
  }
  bool add(VolatileArena& a, Str s) {
    if (s.n == 0u || has(s)) return true;
    return items.push(a, s);
  }
  void remove(Str s) {
    for (uint32_t i = 0u; i < items.len; ++i) {
      if (items[i].eq(s)) {
        items[i] = items[items.len - 1u];
        items.len--;
        return;
      }
    }
  }
  void clear() { items.len = 0u; }
};

struct StrMap {
  AVec<StrKV> items;

  int32_t find(Str key) const {
    for (uint32_t i = 0u; i < items.len; ++i) {
      if (items[i].key.eq(key)) return static_cast<int32_t>(i);
    }
    return -1;
  }
  bool has(Str key) const { return find(key) >= 0; }
  Str get(Str key) const {
    int32_t idx = find(key);
    return idx >= 0 ? items[static_cast<uint32_t>(idx)].val : Str{nullptr, 0u};
  }
  bool set(VolatileArena& a, Str key, Str val) {
    int32_t idx = find(key);
    if (idx >= 0) {
      items[static_cast<uint32_t>(idx)].val = val;
      return true;
    }
    return items.push(a, StrKV{key, val});
  }
  void remove(Str key) {
    int32_t idx = find(key);
    if (idx >= 0) {
      uint32_t u = static_cast<uint32_t>(idx);
      for (uint32_t i = u + 1u; i < items.len; ++i) items[i - 1u] = items[i];
      items.len--;
    }
  }
  void clear() { items.len = 0u; }
};

struct StyleRec {
  int32_t  src_idx;    // index into input recs (-1 = synthetic / new)
  int32_t  indent;
  Str      code;
  Str      cmt;
  uint32_t lit_start;  // offset into StyleCtx::lits_pool
  uint16_t lit_count;
  uint8_t  kind;       // HEX_STYLE_KIND_*
  uint8_t  flags;      // bit 0=blank, 1=removed, 2=synthetic, 3=is_decl
  uint32_t rec_id;

  bool blank() const { return (flags & 1u) != 0u; }
  bool removed() const { return (flags & 2u) != 0u; }
  bool synthetic() const { return (flags & 4u) != 0u; }
  bool is_decl() const { return (flags & 8u) != 0u; }

  void set_blank(bool v) { if (v) flags |= 1u; else flags &= static_cast<uint8_t>(~1u); }
  void set_removed(bool v) { if (v) flags |= 2u; else flags &= static_cast<uint8_t>(~2u); }
  void set_synthetic(bool v) { if (v) flags |= 4u; else flags &= static_cast<uint8_t>(~4u); }
  void set_is_decl(bool v) { if (v) flags |= 8u; else flags &= static_cast<uint8_t>(~8u); }
};

struct SigInfo {
  Str    ret;
  Str    name;
  StrMap params;  // param name -> param type (insertion-ordered)
  bool   valid = false;
};

struct ParsedDecl {
  Str  type;
  Str  name;
  Str  init;
  bool has_init = false;
  bool is_array = false;
  bool valid = false;
};

struct DeclEntry {
  Str      name;
  Str      type;
  Str      init;
  uint32_t rec_id;
  bool     has_init;
  bool     is_array;
  bool     removed;
};

struct SimplifyEnv {
  const StrMap* types = nullptr;
  Str           ret = {nullptr, 0u};
  bool          reexecutable = false;
  const StrSet* float_names = nullptr;
};

struct StyleCtx {
  VolatileArena& a;
  AVec<Str>      lits_pool;
  uint32_t       next_rec_id;
  uint32_t       work;
  uint32_t       work_limit;
  uint32_t       opt_flags;
  uint32_t       max_vars_per_line;
  int32_t        body_indent;
  bool           oom;
  StrMap         global_types;
  int8_t         hidden_entry = -1;  // -1: not looked up yet; see style_hidden_entry
  const char*    dwarf_str_buf;
  uint32_t       dwarf_str_len;
  const HexFrameDwarfVar* dwarf_vars;
  uint32_t       dwarf_var_count;
  char*          out_typedef_buf;
  uint32_t       out_typedef_cap;
  uint32_t*      out_typedef_len;

  explicit StyleCtx(VolatileArena& arena, uint32_t flags, uint32_t budget,
                    uint32_t init_work, uint32_t max_vars, int32_t b_indent)
      : a(arena),
        next_rec_id(1u),
        work(init_work),
        work_limit(budget),
        opt_flags(flags),
        max_vars_per_line(max_vars),
        body_indent(b_indent),
        oom(false),
        dwarf_str_buf(nullptr),
        dwarf_str_len(0u),
        dwarf_vars(nullptr),
        dwarf_var_count(0u),
        out_typedef_buf(nullptr),
        out_typedef_cap(0u),
        out_typedef_len(nullptr) {}

  bool check_oom() {
    if (a.oom) oom = true;
    return oom;
  }

  bool reexecutable() const { return (opt_flags & HEX_STYLE_OPT_REEXECUTABLE) != 0u; }
  bool opt_hide_prelude() const { return (opt_flags & HEX_STYLE_OPT_HIDE_PRELUDE) != 0u; }
  bool opt_structure() const { return (opt_flags & HEX_STYLE_OPT_STRUCTURE) != 0u; }
  bool opt_promote_frame() const { return (opt_flags & HEX_STYLE_OPT_PROMOTE_FRAME) != 0u; }
  bool opt_split_vars() const { return (opt_flags & HEX_STYLE_OPT_SPLIT_VARS) != 0u; }
  bool opt_tidy_expr() const { return (opt_flags & HEX_STYLE_OPT_TIDY_EXPR) != 0u; }
  bool opt_allman_braces() const { return (opt_flags & HEX_STYLE_OPT_ALLMAN_BRACES) != 0u; }
  bool opt_neon_dup() const { return (opt_flags & HEX_STYLE_OPT_NEON_DUP) != 0u; }
  bool opt_skip_flatten_else() const { return (opt_flags & HEX_STYLE_OPT_SKIP_FLATTEN_ELSE) != 0u; }
  bool opt_infer_structs() const { return (opt_flags & HEX_STYLE_OPT_INFER_STRUCTS) != 0u; }

  bool is_protected_dwarf_name(Str name) const {
    if (!dwarf_vars || !dwarf_str_buf || dwarf_var_count == 0u || name.n == 0u) return false;
    for (uint32_t i = 0u; i < dwarf_var_count; ++i) {
      const HexFrameDwarfVar& dv = dwarf_vars[i];
      if (dv.name_len == name.n && dv.name_off <= dwarf_str_len &&
          dv.name_len <= dwarf_str_len - dv.name_off &&
          bytes_eq(dwarf_str_buf + dv.name_off, name.p, name.n)) {
        return true;
      }
    }
    return false;
  }

  bool over_budget(uint32_t body_len) {
    if (work <= 0xFFFFFFFFu - body_len) work += body_len;
    else work = 0xFFFFFFFFu;
    return work > work_limit;
  }

  bool over_budget_step(uint32_t body_len) {
    uint32_t step = body_len >> 5;
    if (step < 8u) step = 8u;
    if (work <= 0xFFFFFFFFu - step) work += step;
    else work = 0xFFFFFFFFu;
    return work > work_limit;
  }

  StyleRec make_rec(int32_t src_idx, int32_t indent, Str code,
                    uint32_t lit_start, uint16_t lit_count, Str cmt,
                    uint8_t kind = HEX_STYLE_KIND_NONE,
                    bool is_blank = false, bool is_synth = false, bool is_decl = false) {
    StyleRec r{};
    r.src_idx = src_idx;
    r.indent = indent;
    r.code = code;
    r.cmt = cmt;
    r.lit_start = lit_start;
    r.lit_count = lit_count;
    r.kind = kind;
    r.flags = (is_blank ? 1u : 0u) | (is_synth ? 4u : 0u) | (is_decl ? 8u : 0u);
    r.rec_id = next_rec_id++;
    return r;
  }

  uint32_t push_lits_copy(const Str* src, uint16_t cnt) {
    uint32_t start = lits_pool.len;
    for (uint16_t i = 0u; i < cnt; ++i) {
      if (!lits_pool.push(a, src[i])) { oom = true; return start; }
    }
    return start;
  }

  uint32_t append_lit_to_rec(StyleRec& r, Str lit) {
    if (r.lit_count == 0xFFFFu) { oom = true; return 0u; }
    uint32_t new_start = lits_pool.len;
    for (uint16_t i = 0u; i < r.lit_count; ++i) {
      if (!lits_pool.push(a, lits_pool[r.lit_start + i])) { oom = true; return 0u; }
    }
    if (!lits_pool.push(a, lit)) { oom = true; return 0u; }
    r.lit_start = new_start;
    uint32_t idx = r.lit_count;
    r.lit_count = static_cast<uint16_t>(r.lit_count + 1u);
    return idx;
  }

  bool append_rec_lits_from(StyleRec& dst, const StyleRec& src, bool strip_comments) {
    if (src.lit_count == 0u) return true;
    const uint32_t total = static_cast<uint32_t>(dst.lit_count) + static_cast<uint32_t>(src.lit_count);
    if (total > 0xFFFFu) { oom = true; return false; }
    const uint32_t new_start = lits_pool.len;
    for (uint16_t i = 0u; i < dst.lit_count; ++i) {
      if (!lits_pool.push(a, lits_pool[dst.lit_start + i])) { oom = true; return false; }
    }
    for (uint16_t k = 0u; k < src.lit_count; ++k) {
      Str lit = lits_pool[src.lit_start + k];
      if (strip_comments && (lit.starts_with_c("/*") || lit.starts_with_c("//"))) {
        // REG-IDA-CALL-ARGUMENT-LOSS: these are emitter loss records, not
        // ordinary comments. Folding t=f(/* arguments unknown */); return t;
        // must not display a definite zero-argument f().
        if (!lit.eq_c("/* arguments unknown */") && !lit.eq_c("/* , additional arguments unknown */") &&
            !lit.eq_c("/* varargs unknown */") && !lit.eq_c("/* , varargs unknown */")) {
          lit = Str{"", 0u};
        }
      }
      if (!lits_pool.push(a, lit)) { oom = true; return false; }
    }
    dst.lit_start = new_start;
    dst.lit_count = static_cast<uint16_t>(total);
    return true;
  }
};

// REG-IDA-HIDDEN-ENTRY-CALLS: control can enter where the text shows no edge
// (ida_style_opt.cpp).
bool style_hidden_entry(StyleCtx& ctx, const AVec<StyleRec>& body);
bool may_reach_hidden_entry(Str code);

// ============================================================================
// Constant Tables (exact 1:1 parity with js/decompiler/ida-style.js)
// ============================================================================

static inline bool is_float_type(Str t) {
  Str s = t.trim();
  return s.eq_c("float") || s.eq_c("double");
}

static inline bool is_keyword(Str s) {
  static const char* const kWords[] = {
    "if", "else", "for", "while", "do", "switch", "case", "default",
    "return", "break", "continue", "goto", "sizeof",
  };
  for (uint32_t i = 0u; i < sizeof(kWords) / sizeof(kWords[0]); ++i) {
    if (s.eq_c(kWords[i])) return true;
  }
  return false;
}

static inline bool is_pure_helper(Str s) {
  static const char* const kHelpers[] = {
    "__hex_u32_to_f32", "__hex_u64_to_f64", "__hex_f32_to_u32", "__hex_f64_to_u64",
    "bit_extract", "sizeof",
  };
  for (uint32_t i = 0u; i < sizeof(kHelpers) / sizeof(kHelpers[0]); ++i) {
    if (s.eq_c(kHelpers[i])) return true;
  }
  return false;
}

static inline bool is_int_ret_func(Str s) {
  static const char* const kFuncs[] = {
    "printf", "fprintf", "sprintf", "snprintf", "puts", "putchar", "fputs",
    "strcmp", "strncmp", "memcmp", "atoi", "close", "unlink", "rmdir", "chdir",
    "dup", "dup2", "kill", "raise", "fork", "getpid", "getppid", "getuid",
    "geteuid", "getgid", "getegid", "pthread_mutex_lock", "pthread_mutex_unlock",
    "pthread_join", "pthread_create", "pthread_mutex_init", "pthread_mutex_destroy",
    "sem_wait", "sem_post", "fclose", "fflush", "fseek", "remove", "rename",
  };
  for (uint32_t i = 0u; i < sizeof(kFuncs) / sizeof(kFuncs[0]); ++i) {
    if (s.eq_c(kFuncs[i])) return true;
  }
  return false;
}

static inline bool is_arm64_nop_insn(Str s) {
  static const char* const kInsns[] = {
    "0xD503201F", "0xD503203F", "0xD503205F", "0xD503207F",
    "0xD503209F", "0xD50320BF", "0xD503233F", "0xD50323BF",
    "0xD503241F", "0xD503245F", "0xD503249F", "0xD50324DF",
  };
  for (uint32_t i = 0u; i < sizeof(kInsns) / sizeof(kInsns[0]); ++i) {
    if (s.eq_c(kInsns[i])) return true;
  }
  return false;
}

static inline bool is_type_word(Str s) {
  static const char* const kWords[] = {
    "uint8", "uint8_t", "int8", "int8_t", "uint16", "uint16_t", "int16", "int16_t",
    "uint32", "uint32_t", "int32", "int32_t", "int",
    "uint64", "uint64_t", "int64", "int64_t", "uintptr_t", "intptr_t", "size_t",
    "uint128", "int128",
    "_BYTE", "_WORD", "_DWORD", "_QWORD", "_OWORD",
    "__int8", "__int16", "__int64", "__int128",
    "void", "char", "short", "long", "unsigned", "signed",
    "float", "double", "bool", "_Bool", "const", "volatile",
    "struct", "union", "enum", "id", "SEL", "Class", "BOOL", "vector128",
  };
  for (uint32_t i = 0u; i < sizeof(kWords) / sizeof(kWords[0]); ++i) {
    if (s.eq_c(kWords[i])) return true;
  }
  return false;
}

static inline uint32_t elem_size_of(Str t) {
  Str s = t.trim();
  if (s.starts_with_c("const") && s.n > 5u && is_ws(s.p[5])) {
    s = s.slice(5u, s.n).trim();
  }
  if (s.eq_c("_BYTE") || s.eq_c("char") || s.eq_c("__int8") || s.eq_c("unsigned __int8")) return 1u;
  if (s.eq_c("_WORD") || s.eq_c("__int16") || s.eq_c("unsigned __int16") || s.eq_c("short")) return 2u;
  if (s.eq_c("_DWORD") || s.eq_c("int") || s.eq_c("unsigned int") || s.eq_c("float")) return 4u;
  if (s.eq_c("_QWORD") || s.eq_c("__int64") || s.eq_c("unsigned __int64") || s.eq_c("double")) return 8u;
  if (s.eq_c("_OWORD")) return 16u;
  return 0u;
}

// ============================================================================
// Direct In-WASM Wrappers for hex_ida_passes.hpp (ZERO JS<->WASM overhead!)
// ============================================================================

static inline uint32_t c_classify_expr(Str e, uint32_t mask) {
  if (e.n == 0u) return 0u;
  return hex_ida_classify_expr(e.p, e.n, mask);
}
static inline bool c_is_type_name(Str s) {
  return (c_classify_expr(s, HEX_IDA_EXPR_IS_TYPE_NAME) & HEX_IDA_EXPR_IS_TYPE_NAME) != 0u;
}
static inline bool c_is_func_ptr_type(Str s) {
  return (c_classify_expr(s, HEX_IDA_EXPR_IS_FUNC_PTR_TYPE) & HEX_IDA_EXPR_IS_FUNC_PTR_TYPE) != 0u;
}
static inline bool c_has_indirect_call(Str e) {
  return (c_classify_expr(e, HEX_IDA_EXPR_HAS_INDIRECT_CALL) & HEX_IDA_EXPR_HAS_INDIRECT_CALL) != 0u;
}
static inline bool c_is_pure_expr(Str e) {
  return (c_classify_expr(e, HEX_IDA_EXPR_IS_PURE) & HEX_IDA_EXPR_IS_PURE) != 0u;
}
static inline bool c_is_atom(Str e) {
  return (c_classify_expr(e, HEX_IDA_EXPR_IS_ATOM) & HEX_IDA_EXPR_IS_ATOM) != 0u;
}
static inline bool c_is_postfix_expr(Str e) {
  return (c_classify_expr(e, HEX_IDA_EXPR_IS_POSTFIX) & HEX_IDA_EXPR_IS_POSTFIX) != 0u;
}
static inline bool c_is_unary_expr(Str e) {
  return (c_classify_expr(e, HEX_IDA_EXPR_IS_UNARY) & HEX_IDA_EXPR_IS_UNARY) != 0u;
}
static inline bool c_is_ptr_narrow_guard(Str e) {
  return (c_classify_expr(e, HEX_IDA_EXPR_IS_PTR_NARROW_GUARD) & HEX_IDA_EXPR_IS_PTR_NARROW_GUARD) != 0u;
}
static inline bool c_reads_memory(Str e) {
  return (c_classify_expr(e, HEX_IDA_EXPR_READS_MEMORY) & HEX_IDA_EXPR_READS_MEMORY) != 0u;
}

static inline uint32_t c_int_info(Str t) {
  if (t.n == 0u) return 0u;
  return hex_ida_int_info(t.p, t.n);
}
static inline uint32_t c_int_width(uint32_t info) { return info & 0xFFu; }
static inline bool c_int_signed(uint32_t info) { return (info & HEX_IDA_INT_SIGNED) != 0u; }

static inline bool c_same_type(Str a, Str b) {
  if (a.n == 0u || b.n == 0u) return false;
  return hex_ida_same_type(a.p, a.n, b.p, b.n) != 0u;
}

static inline uint32_t c_count_ident(Str code, Str name) {
  if (code.n == 0u || name.n == 0u) return 0u;
  return hex_ida_count_ident(code.p, code.n, name.p, name.n);
}

static inline bool c_writes_anywhere(Str code, Str name) {
  if (code.n == 0u || name.n == 0u) return false;
  return hex_ida_writes_anywhere(code.p, code.n, name.p, name.n) != 0u;
}

struct AssignPair {
  Str  lhs;
  Str  rhs;
  bool valid = false;
};

static inline AssignPair c_parse_assign(Str code) {
  AssignPair r{};
  if (code.n == 0u) return r;
  HexIdaAssignSpan sp{};
  if (hex_ida_parse_assign(code.p, code.n, &sp) != 0u) {
    r.lhs = code.slice(sp.lhs_off, sp.lhs_off + sp.lhs_len);
    r.rhs = code.slice(sp.rhs_off, sp.rhs_off + sp.rhs_len);
    r.valid = true;
  }
  return r;
}

static inline Str c_bare_call(Str expr) {
  if (expr.n == 0u) return {nullptr, 0u};
  HexIdaSpan sp{};
  if (hex_ida_bare_call(expr.p, expr.n, &sp) != 0u) {
    return expr.slice(sp.off, sp.off + sp.len);
  }
  return {nullptr, 0u};
}

static inline bool style_safe_add(uint32_t a, uint32_t b, uint32_t& out) {
  static const uint32_t kCapLimit = 0x10000000u;
  if (a > kCapLimit || b > kCapLimit - a) return false;
  out = a + b;
  return true;
}

static inline bool style_safe_mul(uint32_t a, uint32_t mult, uint32_t& out) {
  static const uint32_t kCapLimit = 0x10000000u;
  if (mult != 0u && a > kCapLimit / mult) return false;
  out = a * mult;
  return true;
}

static inline Str c_drop_redundant_parens(VolatileArena& a, Str code) {
  if (code.n == 0u || code.find_char('(') < 0) return code;
  if (a.slot_id == HEX_ARENA_SLOT_VOLATILE_A) return code;
  uint32_t cap = 0u;
  if (!style_safe_add(code.n, 64u, cap)) { a.oom = true; return code; }
  VolatileArena tmp(HEX_ARENA_SLOT_VOLATILE_A);
  char* buf = tmp.alloc_n<char>(cap);
  if (!buf || tmp.oom) { a.oom = true; return code; }
  uint32_t out_len = 0u;
  int32_t rc = hex_ida_drop_redundant_parens(code.p, code.n, buf, cap, &out_len);
  if (rc == -HEX_ERR_OOM) {
    uint32_t ncap = 0u;
    if (!style_safe_mul(cap, 4u, ncap) || !style_safe_add(ncap, 1024u, cap)) { a.oom = true; return code; }
    buf = tmp.alloc_n<char>(cap);
    if (!buf || tmp.oom) { a.oom = true; return code; }
    rc = hex_ida_drop_redundant_parens(code.p, code.n, buf, cap, &out_len);
  }
  if (rc > 0 && out_len <= cap) {
    Str dup = a.dup_str({buf, out_len});
    return a.oom ? code : dup;
  }
  return code;
}

static inline Str c_simplify_negations(VolatileArena& a, Str code, bool has_float_var) {
  if (code.n == 0u || code.find_char('!') < 0) return code;
  if (a.slot_id == HEX_ARENA_SLOT_VOLATILE_A) return code;
  uint32_t cap = 0u;
  if (!style_safe_add(code.n, 64u, cap)) { a.oom = true; return code; }
  VolatileArena tmp(HEX_ARENA_SLOT_VOLATILE_A);
  char* buf = tmp.alloc_n<char>(cap);
  if (!buf || tmp.oom) { a.oom = true; return code; }
  uint32_t out_len = 0u;
  int32_t rc = hex_ida_simplify_negations(code.p, code.n, has_float_var ? 1u : 0u, buf, cap, &out_len);
  if (rc == -HEX_ERR_OOM) {
    uint32_t ncap = 0u;
    if (!style_safe_mul(cap, 4u, ncap) || !style_safe_add(ncap, 1024u, cap)) { a.oom = true; return code; }
    buf = tmp.alloc_n<char>(cap);
    if (!buf || tmp.oom) { a.oom = true; return code; }
    rc = hex_ida_simplify_negations(code.p, code.n, has_float_var ? 1u : 0u, buf, cap, &out_len);
  }
  if (rc > 0 && out_len <= cap) {
    Str dup = a.dup_str({buf, out_len});
    return a.oom ? code : dup;
  }
  return code;
}

static inline Str c_fold_const_ternaries(VolatileArena& a, Str code) {
  if (code.n == 0u || code.find_char('?') < 0) return code;
  if (a.slot_id == HEX_ARENA_SLOT_VOLATILE_A) return code;
  uint32_t cap = 0u;
  if (!style_safe_add(code.n, 64u, cap)) { a.oom = true; return code; }
  VolatileArena tmp(HEX_ARENA_SLOT_VOLATILE_A);
  char* buf = tmp.alloc_n<char>(cap);
  if (!buf || tmp.oom) { a.oom = true; return code; }
  uint32_t out_len = 0u;
  int32_t rc = hex_ida_fold_const_ternaries(code.p, code.n, buf, cap, &out_len);
  if (rc == -HEX_ERR_OOM) {
    uint32_t ncap = 0u;
    if (!style_safe_mul(cap, 4u, ncap) || !style_safe_add(ncap, 1024u, cap)) { a.oom = true; return code; }
    buf = tmp.alloc_n<char>(cap);
    if (!buf || tmp.oom) { a.oom = true; return code; }
    rc = hex_ida_fold_const_ternaries(code.p, code.n, buf, cap, &out_len);
  }
  if (rc > 0 && out_len <= cap) {
    Str dup = a.dup_str({buf, out_len});
    return a.oom ? code : dup;
  }
  return code;
}

static inline Str c_match_magic_division(VolatileArena& a, Str expanded) {
  if (expanded.n == 0u) return {nullptr, 0u};
  if (a.slot_id == HEX_ARENA_SLOT_VOLATILE_A) return {nullptr, 0u};
  uint32_t cap = 0u;
  if (!style_safe_add(expanded.n, 128u, cap)) { a.oom = true; return {nullptr, 0u}; }
  VolatileArena tmp(HEX_ARENA_SLOT_VOLATILE_A);
  char* buf = tmp.alloc_n<char>(cap);
  if (!buf || tmp.oom) { a.oom = true; return {nullptr, 0u}; }
  uint32_t out_len = 0u;
  int32_t rc = hex_ida_match_magic_division(expanded.p, expanded.n, buf, cap, &out_len);
  if (rc == -HEX_ERR_OOM) {
    uint32_t ncap = 0u;
    if (!style_safe_mul(cap, 4u, ncap) || !style_safe_add(ncap, 1024u, cap)) { a.oom = true; return {nullptr, 0u}; }
    buf = tmp.alloc_n<char>(cap);
    if (!buf || tmp.oom) { a.oom = true; return {nullptr, 0u}; }
    rc = hex_ida_match_magic_division(expanded.p, expanded.n, buf, cap, &out_len);
  }
  if (rc > 0 && out_len <= cap) {
    Str dup = a.dup_str({buf, out_len});
    return a.oom ? Str{nullptr, 0u} : dup;
  }
  return {nullptr, 0u};
}

static inline Str c_replace_idents(VolatileArena& a, Str code, const StrMap& map, bool skip_member = true) {
  if (code.n == 0u || map.items.len == 0u) return code;
  if (a.slot_id == HEX_ARENA_SLOT_VOLATILE_A) return code;
  uint32_t pairs_bytes = 0u;
  uint32_t max_val = 0u;
  for (uint32_t i = 0u; i < map.items.len; ++i) {
    if (!style_safe_add(pairs_bytes, map.items[i].key.n, pairs_bytes) ||
        !style_safe_add(pairs_bytes, map.items[i].val.n, pairs_bytes)) {
      a.oom = true;
      return code;
    }
    if (map.items[i].val.n > max_val) max_val = map.items[i].val.n;
  }
  uint32_t c2 = 0u, mv8 = 0u, cap = 0u;
  if (!style_safe_mul(code.n, 2u, c2) || !style_safe_mul(max_val, 8u, mv8) ||
      !style_safe_add(c2, mv8, cap) || !style_safe_add(cap, 128u, cap)) {
    a.oom = true;
    return code;
  }
  if (cap < 256u) cap = 256u;
  VolatileArena tmp(HEX_ARENA_SLOT_VOLATILE_A);
  char* pbuf = tmp.alloc_n<char>(pairs_bytes > 0u ? pairs_bytes : 1u);
  HexIdaSubstPair* pairs = tmp.alloc_n<HexIdaSubstPair>(map.items.len);
  if (!pbuf || !pairs || tmp.oom) { a.oom = true; return code; }
  uint32_t pos = 0u;
  for (uint32_t i = 0u; i < map.items.len; ++i) {
    Str k = map.items[i].key;
    Str v = map.items[i].val;
    pairs[i].from_off = pos;
    pairs[i].from_len = k.n;
    if (k.n > 0u) bytes_copy(pbuf + pos, k.p, k.n);
    pos += k.n;
    pairs[i].to_off = pos;
    pairs[i].to_len = v.n;
    if (v.n > 0u) bytes_copy(pbuf + pos, v.p, v.n);
    pos += v.n;
  }
  char* out_buf = tmp.alloc_n<char>(cap);
  if (!out_buf || tmp.oom) { a.oom = true; return code; }
  uint32_t out_len = 0u;
  int32_t rc = hex_ida_subst_ident(
      code.p, code.n, pbuf, pos, pairs, map.items.len,
      skip_member ? HEX_IDA_SUBST_SKIP_MEMBER : 0u, out_buf, cap, &out_len);
  if (rc == -HEX_ERR_OOM) {
    uint32_t ncap = 0u;
    if (!style_safe_mul(cap, 4u, ncap) || !style_safe_add(ncap, 1024u, cap)) { a.oom = true; return code; }
    out_buf = tmp.alloc_n<char>(cap);
    if (!out_buf || tmp.oom) { a.oom = true; return code; }
    rc = hex_ida_subst_ident(
        code.p, code.n, pbuf, pos, pairs, map.items.len,
        skip_member ? HEX_IDA_SUBST_SKIP_MEMBER : 0u, out_buf, cap, &out_len);
  }
  if (rc > 0 && out_len <= cap) {
    Str dup = a.dup_str({out_buf, out_len});
    return a.oom ? code : dup;
  }
  return code;
}

static inline Str c_replace_ident_one(VolatileArena& a, Str code, Str from, Str to, bool skip_member = true) {
  if (code.n == 0u || from.n == 0u || from.eq(to)) return code;
  if (!code.has_word(from)) return code;
  if (a.slot_id == HEX_ARENA_SLOT_VOLATILE_A) return code;
  uint32_t pbytes = 0u, palloc = 0u, c2 = 0u, to8 = 0u, cap = 0u;
  if (!style_safe_add(from.n, to.n, pbytes) || !style_safe_add(pbytes, 1u, palloc) ||
      !style_safe_mul(code.n, 2u, c2) || !style_safe_mul(to.n, 8u, to8) ||
      !style_safe_add(c2, to8, cap) || !style_safe_add(cap, 128u, cap)) {
    a.oom = true;
    return code;
  }
  VolatileArena tmp(HEX_ARENA_SLOT_VOLATILE_A);
  char* pbuf = tmp.alloc_n<char>(palloc);
  if (!pbuf || tmp.oom) { a.oom = true; return code; }
  bytes_copy(pbuf, from.p, from.n);
  if (to.n > 0u) bytes_copy(pbuf + from.n, to.p, to.n);
  HexIdaSubstPair pair{0u, from.n, from.n, to.n};
  char* out_buf = tmp.alloc_n<char>(cap);
  if (!out_buf || tmp.oom) { a.oom = true; return code; }
  uint32_t out_len = 0u;
  int32_t rc = hex_ida_subst_ident(
      code.p, code.n, pbuf, pbytes, &pair, 1u,
      skip_member ? HEX_IDA_SUBST_SKIP_MEMBER : 0u, out_buf, cap, &out_len);
  if (rc == -HEX_ERR_OOM) {
    uint32_t ncap = 0u;
    if (!style_safe_mul(cap, 4u, ncap) || !style_safe_add(ncap, 1024u, cap)) { a.oom = true; return code; }
    out_buf = tmp.alloc_n<char>(cap);
    if (!out_buf || tmp.oom) { a.oom = true; return code; }
    rc = hex_ida_subst_ident(
        code.p, code.n, pbuf, pbytes, &pair, 1u,
        skip_member ? HEX_IDA_SUBST_SKIP_MEMBER : 0u, out_buf, cap, &out_len);
  }
  if (rc > 0 && out_len <= cap) {
    Str dup = a.dup_str({out_buf, out_len});
    return a.oom ? code : dup;
  }
  return code;
}

static inline Str c_simplify_statement(VolatileArena& a, Str code, const SimplifyEnv& env) {
  if (code.n == 0u) return code;
  if (a.slot_id == HEX_ARENA_SLOT_VOLATILE_A) return code;
  uint32_t var_count = env.types ? env.types->items.len : 0u;
  uint32_t names_bytes = 0u;
  if (env.types) {
    for (uint32_t i = 0u; i < var_count; ++i) {
      if (!style_safe_add(names_bytes, env.types->items[i].key.n, names_bytes)) {
        a.oom = true;
        return code;
      }
    }
  }
  uint32_t c2 = 0u, cap = 0u;
  if (!style_safe_mul(code.n, 2u, c2) || !style_safe_add(c2, 128u, cap)) {
    a.oom = true;
    return code;
  }
  VolatileArena tmp(HEX_ARENA_SLOT_VOLATILE_A);
  char* names_buf = var_count > 0u ? tmp.alloc_n<char>(names_bytes > 0u ? names_bytes : 1u) : nullptr;
  HexIdaVarInfo* vars = var_count > 0u ? tmp.alloc_n<HexIdaVarInfo>(var_count) : nullptr;
  if ((var_count > 0u && (!names_buf || !vars)) || tmp.oom) { a.oom = true; return code; }
  uint32_t pos = 0u;
  uint32_t actual = 0u;
  if (env.types) {
    for (uint32_t i = 0u; i < var_count; ++i) {
      Str name = env.types->items[i].key;
      Str type = env.types->items[i].val;
      if (name.n == 0u || name.n > 65535u) continue;
      bytes_copy(names_buf + pos, name.p, name.n);
      uint32_t ii = c_int_info(type);
      uint8_t vf = 0u;
      uint8_t w = 0u;
      if (ii != 0u) {
        vf |= HEX_IDA_VAR_IS_INT;
        if (c_int_signed(ii)) vf |= HEX_IDA_VAR_IS_SIGNED;
        w = static_cast<uint8_t>(c_int_width(ii));
      }
      if (is_float_type(type) || (env.float_names && env.float_names->has(name))) {
        vf |= HEX_IDA_VAR_IS_FLOAT;
      }
      vars[actual].name_off = pos;
      vars[actual].name_len = static_cast<uint16_t>(name.n);
      vars[actual].width = w;
      vars[actual].flags = vf;
      pos += name.n;
      actual++;
    }
  }
  HexIdaSimplifyCtx sctx{};
  sctx.names_buf = names_buf;
  sctx.names_buf_len = pos;
  sctx.vars = vars;
  sctx.var_count = actual;
  sctx.ret_int_info = env.ret.n > 0u ? c_int_info(env.ret) : 0u;
  sctx.flags = (env.reexecutable ? HEX_IDA_SIMPLIFY_REEXECUTABLE : 0u) |
               (env.ret.n > 0u ? HEX_IDA_SIMPLIFY_HAS_RET : 0u);
  char* out_buf = tmp.alloc_n<char>(cap);
  if (!out_buf || tmp.oom) { a.oom = true; return code; }
  uint32_t out_len = 0u;
  int32_t rc = hex_ida_simplify_statement(code.p, code.n, &sctx, out_buf, cap, &out_len);
  if (rc == -HEX_ERR_OOM) {
    uint32_t ncap = 0u;
    if (!style_safe_mul(cap, 4u, ncap) || !style_safe_add(ncap, 1024u, cap)) { a.oom = true; return code; }
    out_buf = tmp.alloc_n<char>(cap);
    if (!out_buf || tmp.oom) { a.oom = true; return code; }
    rc = hex_ida_simplify_statement(code.p, code.n, &sctx, out_buf, cap, &out_len);
  }
  if (rc > 0 && out_len <= cap) {
    Str dup = a.dup_str({out_buf, out_len});
    return a.oom ? code : dup;
  }
  return code;
}

// ============================================================================
// Common String / Paren / Brace / Token Helpers
// ============================================================================

static inline int32_t match_paren(Str s, uint32_t open) {
  if (open >= s.n || s.p[open] != '(') return -1;
  int32_t d = 0;
  for (uint32_t i = open; i < s.n; ++i) {
    if (s.p[i] == '(') ++d;
    else if (s.p[i] == ')') { if (--d == 0) return static_cast<int32_t>(i); }
  }
  return -1;
}

static inline int32_t match_paren_backward(Str s, uint32_t close) {
  if (close >= s.n || s.p[close] != ')') return -1;
  int32_t d = 0;
  for (int32_t i = static_cast<int32_t>(close); i >= 0; --i) {
    if (s.p[i] == ')') ++d;
    else if (s.p[i] == '(') { if (--d == 0) return i; }
  }
  return -1;
}

static inline int32_t match_brace(Str s, uint32_t open) {
  if (open >= s.n || s.p[open] != '{') return -1;
  int32_t d = 0;
  for (uint32_t i = open; i < s.n; ++i) {
    if (s.p[i] == '{') ++d;
    else if (s.p[i] == '}') { if (--d == 0) return static_cast<int32_t>(i); }
  }
  return -1;
}

static inline bool split_top(VolatileArena& a, Str s, char sep, AVec<Str>& out) {
  out.len = 0u;
  int32_t dp = 0, db = 0, dc = 0;
  uint32_t start = 0u;
  for (uint32_t i = 0u; i < s.n; ++i) {
    char ch = s.p[i];
    if (ch == '(') ++dp;
    else if (ch == ')') --dp;
    else if (ch == '[') ++db;
    else if (ch == ']') --db;
    else if (ch == '{') ++dc;
    else if (ch == '}') --dc;
    else if (ch == sep && dp == 0 && db == 0 && dc == 0) {
      if (!out.push(a, s.slice(start, i))) return false;
      start = i + 1u;
    }
  }
  return out.push(a, s.slice(start, s.n));
}

static inline bool collect_idents(VolatileArena& a, Str code, StrSet& out) {
  uint32_t i = 0u;
  while (i < code.n) {
    if (is_ident_start(code.p[i])) {
      uint32_t s = i;
      ++i;
      while (i < code.n && is_word(code.p[i])) ++i;
      if (!out.add(a, code.slice(s, i))) return false;
    } else {
      ++i;
    }
  }
  return true;
}

static inline Str paren_expr(VolatileArena& a, Str e) {
  Str t = e.trim();
  if (c_is_atom(t)) return t;
  if (t.n >= 2u && t.p[0] == '(' && match_paren(t, 0u) == static_cast<int32_t>(t.n - 1u)) return t;
  StrBuf sb{};
  if (!sb.push_ch(a, '(') || !sb.push_str(a, t) || !sb.push_ch(a, ')')) return t;
  return sb.view();
}

struct CompoundPair {
  Str  lhs;
  Str  op;
  Str  rhs;
  bool valid = false;
};

static inline CompoundPair parse_compound(Str code) {
  CompoundPair r{};
  Str t = code.trim();
  if (t.n < 4u || t.p[t.n - 1u] != ';') return r;
  // Prefix ++v; / --v;
  if ((t.p[0] == '+' && t.p[1] == '+') || (t.p[0] == '-' && t.p[1] == '-')) {
    uint32_t i = 2u;
    while (i < t.n && is_ws(t.p[i])) ++i;
    if (i < t.n && is_ident_start(t.p[i])) {
      uint32_t vs = i;
      while (i < t.n && is_word(t.p[i])) ++i;
      if (i + 1u == t.n && t.p[i] == ';') {
        r.lhs = t.slice(vs, i);
        r.op = t.slice(0u, 2u);
        r.rhs = {nullptr, 0u};
        r.valid = true;
        return r;
      }
    }
    return r;
  }
  uint32_t i = 0u;
  if (!is_ident_start(t.p[0])) return r;
  while (i < t.n && is_word(t.p[i])) ++i;
  Str lhs = t.slice(0u, i);
  while (i < t.n && is_ws(t.p[i])) ++i;
  // Postfix v++; / v--;
  if (i + 3u == t.n && ((t.p[i] == '+' && t.p[i + 1u] == '+') || (t.p[i] == '-' && t.p[i + 1u] == '-')) && t.p[i + 2u] == ';') {
    r.lhs = lhs;
    r.op = t.slice(i, i + 2u);
    r.rhs = {nullptr, 0u};
    r.valid = true;
    return r;
  }
  uint32_t op_s = i;
  if (i + 2u < t.n && ((t.p[i] == '<' && t.p[i + 1u] == '<') || (t.p[i] == '>' && t.p[i + 1u] == '>')) && t.p[i + 2u] == '=') {
    i += 2u;
  } else if (i + 1u < t.n && (t.p[i] == '+' || t.p[i] == '-' || t.p[i] == '*' || t.p[i] == '/' || t.p[i] == '%' ||
             t.p[i] == '&' || t.p[i] == '|' || t.p[i] == '^') && t.p[i + 1u] == '=') {
    i += 1u;
  } else {
    return r;
  }
  Str op = t.slice(op_s, i);
  ++i; // skip '='
  while (i < t.n && is_ws(t.p[i])) ++i;
  Str rhs = t.slice(i, t.n - 1u).trim();
  if (rhs.n == 0u || rhs.find_char(';') >= 0) return r;
  r.lhs = lhs;
  r.op = op;
  r.rhs = rhs;
  r.valid = true;
  return r;
}

static inline bool is_braceless_head(Str code) {
  // Matches JS BRACELESS_HEAD_RE: /^(?:\}\s*)?(?:else\s+if|if|while|for)\s*\(.*\)$|^(?:\}\s*)?else$/
  Str t = code.trim();
  if (t.n == 0u) return false;
  uint32_t p = 0u;
  if (t.p[0] == '}') {
    p = 1u;
    while (p < t.n && is_ws(t.p[p])) ++p;
  }
  Str rest = t.slice(p, t.n);
  if (rest.eq_c("else")) return true;
  uint32_t kw_end = 0u;
  if (rest.starts_with_c("else") && rest.n > 4u && is_ws(rest.p[4])) {
    uint32_t q = 4u;
    while (q < rest.n && is_ws(rest.p[q])) ++q;
    if (rest.slice(q, rest.n).starts_with_c("if")) kw_end = q + 2u;
  } else if (rest.starts_with_c("if")) {
    kw_end = 2u;
  } else if (rest.starts_with_c("while")) {
    kw_end = 5u;
  } else if (rest.starts_with_c("for")) {
    kw_end = 3u;
  }
  if (kw_end == 0u || kw_end >= rest.n) return false;
  uint32_t q = kw_end;
  while (q < rest.n && is_ws(rest.p[q])) ++q;
  return q < rest.n && rest.p[q] == '(' && rest.p[rest.n - 1u] == ')';
}

static inline bool is_label_code(Str code) {
  // Matches JS LABEL_RE: /^[A-Za-z_][A-Za-z0-9_]*:$/
  Str t = code.trim();
  if (t.n < 2u || t.p[t.n - 1u] != ':') return false;
  if (!is_ident_start(t.p[0])) return false;
  for (uint32_t i = 1u; i + 1u < t.n; ++i) {
    if (!is_word(t.p[i])) return false;
  }
  return true;
}

static inline bool is_compile_prelude(Str code, Str cmt) {
  Str t = code.n > 0u ? code : cmt;
  if (t.n == 0u) return true;
  // /^#\s*(?:if|ifdef|ifndef|elif|else|endif|pragma|include|define|undef)\b/
  if (t.p[0] == '#') {
    uint32_t i = 1u;
    while (i < t.n && is_ws(t.p[i])) ++i;
    uint32_t s = i;
    while (i < t.n && is_word(t.p[i])) ++i;
    Str kw = t.slice(s, i);
    if (kw.eq_c("if") || kw.eq_c("ifdef") || kw.eq_c("ifndef") || kw.eq_c("elif") ||
        kw.eq_c("else") || kw.eq_c("endif") || kw.eq_c("pragma") || kw.eq_c("include") ||
        kw.eq_c("define") || kw.eq_c("undef")) return true;
  }
  // if (!code && cmt) return /^(?:\/\/|\/\*)\s*hex:/.test(cmt);
  if (code.n == 0u && cmt.n > 0u) {
    if (cmt.n >= 2u && cmt.p[0] == '/' && (cmt.p[1] == '/' || cmt.p[1] == '*')) {
      uint32_t i = 2u;
      while (i < cmt.n && is_ws(cmt.p[i])) ++i;
      if (cmt.slice(i, cmt.n).starts_with_c("hex:")) return true;
    }
    return false;
  }
  // /^__hexlit\d+__$/
  if (code.starts_with_c("__hexlit") && code.ends_with_c("__") && code.n > 10u) {
    bool all_d = true;
    for (uint32_t i = 8u; i + 2u < code.n; ++i) {
      if (!is_digit(code.p[i])) { all_d = false; break; }
    }
    if (all_d) return true;
  }
  // /^extern\s+\w+\s+(?:__)?stack_chk_guard;$/
  if (code.starts_with_c("extern") && code.n > 6u && is_ws(code.p[6]) && code.ends_with_c("stack_chk_guard;")) {
    uint32_t i = 6u;
    while (i < code.n && is_ws(code.p[i])) ++i;
    uint32_t w0 = i;
    while (i < code.n && is_word(code.p[i])) ++i;
    if (i > w0 && i < code.n && is_ws(code.p[i])) {
      while (i < code.n && is_ws(code.p[i])) ++i;
      Str tail = code.slice(i, code.n);
      if (tail.eq_c("__stack_chk_guard;") || tail.eq_c("stack_chk_guard;")) return true;
    }
  }
  // /^typedef\b/ && !/\b(?:struct|union|enum)\b|[{(]/
  if (code.starts_with_c("typedef") && (code.n == 7u || !is_word(code.p[7]))) {
    if (!code.has_word(str_c("struct")) && !code.has_word(str_c("union")) &&
        !code.has_word(str_c("enum")) && code.find_char('{') < 0 && code.find_char('(') < 0) {
      return true;
    }
  }
  // /^static\s+inline\b.*__HEX_UNUSED\b/ && /\}$/
  if (code.starts_with_c("static") && code.n > 6u && is_ws(code.p[6]) && code.p[code.n - 1u] == '}') {
    uint32_t i = 6u;
    while (i < code.n && is_ws(code.p[i])) ++i;
    if (code.slice(i, code.n).starts_with_c("inline") &&
        (i + 6u == code.n || !is_word(code.p[i + 6u])) &&
        code.has_word(str_c("__HEX_UNUSED"))) return true;
  }
  // /^static\b.*\b__hex_[A-Za-z0-9_]+\b.*;$/
  if (code.starts_with_c("static") && (code.n == 6u || !is_word(code.p[6])) && code.p[code.n - 1u] == ';') {
    int32_t pos = code.find_c("__hex_");
    while (pos >= 0) {
      uint32_t u = static_cast<uint32_t>(pos);
      bool lb = (u == 0u || !is_word(code.p[u - 1u]));
      if (lb && u + 6u < code.n && is_word(code.p[u + 6u])) return true;
      pos = code.find_c("__hex_", u + 1u);
    }
  }
  // Prototypes (JS L658-659):
  //   1. /^(?:extern\s+)?[A-Za-z_][\w\s*]*\b[A-Za-z_]\w*\s*\([^{}]*\)\s*;$/ && !/=/
  //   2. /^extern\s+[A-Za-z_][\w\s*]*\s+[A-Za-z_~][^{};=]*\([^{}]*\)\s*;$/
  if (code.p[code.n - 1u] == ';' && code.find_char('=') < 0 &&
      code.find_char('{') < 0 && code.find_char('}') < 0) {
    uint32_t rp = code.n - 1u;
    while (rp > 0u && is_ws(code.p[rp - 1u])) --rp;
    if (rp > 0u && code.p[rp - 1u] == ')') {
      int32_t lp_i = code.find_char('(');
      if (lp_i > 0 && static_cast<uint32_t>(lp_i) < rp - 1u) {
        Str before_raw = code.slice(0u, static_cast<uint32_t>(lp_i));
        Str before = before_raw.trim_end();
        // Prototype 1: strip optional leading extern\s+
        {
          uint32_t s0 = 0u;
          if (before.starts_with_c("extern") && before.n > 6u && is_ws(before.p[6])) {
            s0 = 6u;
            while (s0 < before.n && is_ws(before.p[s0])) ++s0;
          }
          Str b1 = before.slice(s0, before.n);
          if (b1.n >= 2u && is_ident_start(b1.p[0])) {
            bool ok = true;
            for (uint32_t i = 0u; i < b1.n; ++i) {
              char ch = b1.p[i];
              if (!is_word(ch) && !is_ws(ch) && ch != '*') { ok = false; break; }
            }
            if (ok && is_word(b1.p[b1.n - 1u])) {
              uint32_t j = b1.n;
              while (j > 0u && is_word(b1.p[j - 1u])) --j;
              if (j > 0u && j < b1.n && is_ident_start(b1.p[j])) return true;
            }
          }
        }
        // Prototype 2: /^extern\s+[A-Za-z_][\w\s*]*\s+[A-Za-z_~][^{};=]*\([^{}]*\)\s*;$/
        if (before_raw.starts_with_c("extern") && before_raw.n > 6u && is_ws(before_raw.p[6]) &&
            before_raw.find_char(';') < 0) {
          uint32_t p = 6u;
          while (p < before_raw.n && is_ws(before_raw.p[p])) ++p;
          if (p < before_raw.n && is_ident_start(before_raw.p[p])) {
            uint32_t q = p + 1u;
            while (q < before_raw.n && (is_word(before_raw.p[q]) || is_ws(before_raw.p[q]) || before_raw.p[q] == '*')) {
              if (is_ws(before_raw.p[q])) {
                uint32_t ns = q;
                while (ns < before_raw.n && is_ws(before_raw.p[ns])) ++ns;
                if (ns < before_raw.n && (is_ident_start(before_raw.p[ns]) || before_raw.p[ns] == '~')) {
                  return true;
                }
              }
              ++q;
            }
          }
        }
      }
    }
  }
  // /^(?:extern|static)\s+(?:const\s+)?(?:uint64|uint32_t|uint16_t|uint8_t|int64_t|int32_t|unsigned __int64|__int64)\s+(?:global_[0-9A-Fa-f]+|__gmon_start__|_[A-Za-z0-9_]+)(?:\s*=\s*[^;]+)?;/
  if ((code.starts_with_c("extern") && code.n > 6u && is_ws(code.p[6])) ||
      (code.starts_with_c("static") && code.n > 6u && is_ws(code.p[6]))) {
    uint32_t i = 6u;
    while (i < code.n && is_ws(code.p[i])) ++i;
    if (code.slice(i, code.n).starts_with_c("const") && i + 5u < code.n && is_ws(code.p[i + 5u])) {
      i += 5u;
      while (i < code.n && is_ws(code.p[i])) ++i;
    }
    static const char* const kPreTypes[] = {
      "unsigned __int64", "uint64", "uint32_t", "uint16_t", "uint8_t", "int64_t", "int32_t", "__int64"
    };
    bool matched_t = false;
    for (uint32_t ti = 0u; ti < 8u; ++ti) {
      Str pt = str_c(kPreTypes[ti]);
      if (code.slice(i, code.n).starts_with_c(kPreTypes[ti]) && i + pt.n < code.n && is_ws(code.p[i + pt.n])) {
        i += pt.n;
        matched_t = true;
        break;
      }
    }
    if (matched_t) {
      while (i < code.n && is_ws(code.p[i])) ++i;
      uint32_t ns = i;
      while (i < code.n && is_word(code.p[i])) ++i;
      Str nm = code.slice(ns, i);
      bool name_ok = nm.eq_c("__gmon_start__") || (nm.n >= 2u && nm.p[0] == '_');
      if (!name_ok && nm.starts_with_c("global_") && nm.n > 7u) {
        name_ok = true;
        for (uint32_t hi = 7u; hi < nm.n; ++hi) {
          if (!is_hex(nm.p[hi])) { name_ok = false; break; }
        }
      }
      if (name_ok) {
        while (i < code.n && is_ws(code.p[i])) ++i;
        if (i < code.n && code.p[i] == ';') return true;
        if (i < code.n && code.p[i] == '=') {
          ++i;
          while (i < code.n && is_ws(code.p[i])) ++i;
          int32_t semi = code.find_char(';', i);
          if (semi > static_cast<int32_t>(i)) return true;
        }
      }
    }
  }
  return false;
}

static inline bool parse_int_literal(Str s, int64_t& out_val, bool& is_unsigned_out) {
  Str t = s.trim();
  if (t.n == 0u) return false;
  bool neg = false;
  uint32_t i = 0u;
  if (t.p[0] == '-') { neg = true; i = 1u; }
  if (i >= t.n) return false;
  // Strip strictly [uU]?[lL]{0,2} suffix
  uint32_t end = t.n;
  is_unsigned_out = false;
  uint32_t lcnt = 0u;
  while (end > i && lcnt < 2u && (t.p[end - 1u] == 'L' || t.p[end - 1u] == 'l')) {
    --end;
    ++lcnt;
  }
  if (end > i && (t.p[end - 1u] == 'U' || t.p[end - 1u] == 'u')) {
    is_unsigned_out = true;
    --end;
  }
  if (end <= i) return false;
  uint64_t val = 0ULL;
  if (end - i >= 3u && t.p[i] == '0' && (t.p[i + 1u] == 'x' || t.p[i + 1u] == 'X')) {
    i += 2u;
    if (i >= end) return false;
    for (; i < end; ++i) {
      char c = t.p[i];
      uint64_t d = 0ULL;
      if (is_digit(c)) d = static_cast<uint64_t>(c - '0');
      else if (c >= 'a' && c <= 'f') d = static_cast<uint64_t>(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') d = static_cast<uint64_t>(c - 'A' + 10);
      else return false;
      if (val > (0xFFFFFFFFFFFFFFFFULL >> 4)) return false;
      val = (val << 4) | d;
    }
  } else {
    for (; i < end; ++i) {
      if (!is_digit(t.p[i])) return false;
      uint64_t d = static_cast<uint64_t>(t.p[i] - '0');
      if (val > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) return false;
      val = val * 10ULL + d;
    }
  }
  if (neg) {
    out_val = static_cast<int64_t>(0ULL - val);
  } else {
    out_val = static_cast<int64_t>(val);
  }
  return true;
}

// ============================================================================
// Cross-TU Function Declarations
// ============================================================================

// --- ida_style_prep.cpp ---
int32_t find_signature(const AVec<StyleRec>& recs, uint32_t start, uint32_t end);
SigInfo parse_signature(VolatileArena& a, Str code);
ParsedDecl parse_decl(Str code);

// REG-IDA-DECL-INIT-READ: adds every accepted name but `name` that occurs in
// the declaration `T *name = init;`.
template <typename F>
inline bool add_decl_init_reads(StyleCtx& ctx, Str code, Str name, StrSet& out, F accept) {
  for (uint32_t k = 0u; k < code.n;) {
    if (!is_word(code.p[k])) { ++k; continue; }
    const uint32_t s = k;
    while (k < code.n && is_word(code.p[k])) ++k;
    const Str id = code.slice(s, k);
    if (is_ident_start(code.p[s]) && !id.eq(name) && accept(id) && !out.add(ctx.a, id)) { ctx.oom = true; return false; }
  }
  return true;
}
bool is_decl_rec(const StyleRec& r);
bool expand_one_liners(StyleCtx& ctx, const AVec<StyleRec>& body, AVec<StyleRec>& out);
bool split_declarations(StyleCtx& ctx, const AVec<StyleRec>& body, AVec<StyleRec>& out);
Str rewrite_neon(StyleCtx& ctx, Str code);
Str simplify_expr(StyleCtx& ctx, Str code, const SimplifyEnv& env);
void drop_definitely_assigned_inits(StyleCtx& ctx, AVec<StyleRec>& body, AVec<DeclEntry>& decls, bool skip_early_exit);
bool fold_condition_flags(StyleCtx& ctx, AVec<StyleRec>& body, uint32_t& temp_counter);
void retype_pointers(StyleCtx& ctx, StyleRec& sig_rec, AVec<StyleRec>& body, SigInfo& sig);

// --- ida_style_opt.cpp ---
bool eliminate_dead_and_nops(StyleCtx& ctx, AVec<StyleRec>& body, bool strip_void);
bool eliminate_dead_and_nops_indices(StyleCtx& ctx, AVec<StyleRec>& body, const AVec<uint32_t>& idxs, bool strip_void);
bool run_pre_tidy_optimization(
    StyleCtx& ctx,
    StyleRec& sig_rec,
    SigInfo& sig,
    AVec<StyleRec>& body,
    const AVec<StyleRec>& prelude,
    StrSet& renamed_float_names);


// Offset every __hexlit<k>__ placeholder in `expr` by `offset` so literals spliced
// from `src` into `dst` (which already holds `offset` literals) never collide.
inline Str shift_hexlit_indices(VolatileArena& a, Str expr, uint16_t offset) {
  if (offset == 0u || expr.n < 11u) return expr;
  bool found = false;
  for (uint32_t i = 0u; i + 10u < expr.n; ++i) {
    if (expr.p[i] == '_' && expr.p[i + 1u] == '_' &&
        expr.slice(i, i + 8u).eq_c("__hexlit")) {
      found = true;
      break;
    }
  }
  if (!found) return expr;
  StrBuf sb{};
  uint32_t i = 0u;
  while (i < expr.n) {
    if (i + 10u < expr.n && expr.p[i] == '_' && expr.p[i + 1u] == '_' &&
        expr.slice(i, i + 8u).eq_c("__hexlit")) {
      uint32_t j = i + 8u;
      uint32_t val = 0u;
      uint32_t digits = 0u;
      bool ovf = false;
      while (j < expr.n && expr.p[j] >= '0' && expr.p[j] <= '9') {
        uint32_t d = static_cast<uint32_t>(expr.p[j] - '0');
        if (val > (0xFFFFu - d) / 10u) { ovf = true; }
        else { val = val * 10u + d; }
        ++j;
        ++digits;
      }
      if (!ovf && digits > 0u && j + 1u < expr.n && expr.p[j] == '_' && expr.p[j + 1u] == '_' &&
          val <= 0xFFFFu - static_cast<uint32_t>(offset)) {
        uint32_t shifted = val + static_cast<uint32_t>(offset);
        if (!sb.push_c(a, "__hexlit") || !sb.push_u64(a, shifted) || !sb.push_c(a, "__")) {
          return expr;
        }
        i = j + 2u;
        continue;
      }
    }
    if (!sb.push_ch(a, expr.p[i])) return expr;
    ++i;
  }
  return sb.view();
}

// --- ida_style_post.cpp ---
void run_post_tidy_polish(
    StyleCtx& ctx,
    const AVec<StyleRec>& all_input_recs,
    StyleRec& sig_rec,
    SigInfo& sig,
    AVec<StyleRec>& body,
    StrSet& renamed_float_names);

void run_post_ptr_cast_cleanup(
    StyleCtx& ctx,
    const AVec<StyleRec>& all_input_recs,
    StyleRec& sig_rec,
    const SigInfo& sig,
    AVec<StyleRec>& body,
    const StrSet& renamed_float_names);

void run_post_alias_multi_ptr_cast(
    StyleCtx& ctx,
    const StyleRec& sig_rec,
    const SigInfo& sig,
    AVec<StyleRec>& body);

void coalesce_const_mem_stores(
    StyleCtx& ctx,
    const SigInfo& sig,
    AVec<StyleRec>& body);

void strip_redundant_parens_post(
    StyleCtx& ctx,
    AVec<StyleRec>& body);

// --- ida_style_ctrl.cpp ---
void run_post_names_ctrl(
    StyleCtx& ctx,
    const StyleRec& sig_rec,
    const SigInfo& sig,
    AVec<StyleRec>& body,
    const StrSet& renamed_float_names);

// --- ida_style_pipeline.cpp (Direct In-WASM Stage Chaining Adapters) ---
bool call_stage_structure_sm(StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body);
bool call_stage_structure_loops(StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body);
bool call_stage_frame_drop(StyleCtx& ctx, AVec<StyleRec>& body);
bool call_stage_frame_promote(StyleCtx& ctx, AVec<StyleRec>& body);
bool call_stage_webs_split(StyleCtx& ctx, AVec<StyleRec>& body, const StrSet& candidates,
                           const StrSet& taken, StrSet& out_no_entry, AVec<StrKV>& out_new_decls);
bool call_stage_expr_tidy(StyleCtx& ctx, StyleRec& sig_rec, const StyleRec& open_rec,
                          const StyleRec& close_rec, AVec<StyleRec>& body);
bool call_stage_pointers_rewrite(StyleCtx& ctx, StyleRec& sig_rec, const StyleRec& open_rec,
                                 const StyleRec& close_rec, AVec<StyleRec>& body,
                                 bool allow_infer_structs = true);
bool call_stage_layout_polish(StyleCtx& ctx, const StyleRec& sig_rec, const StyleRec& open_rec,
                              const StyleRec& close_rec, AVec<StyleRec>& body);

}  // namespace hex_style

#endif  // HEX_IDA_STYLE_COMMON_HPP
