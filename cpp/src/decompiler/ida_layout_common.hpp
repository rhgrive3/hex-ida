#pragma once

#include <stddef.h>
#include <stdint.h>

#include "decomp_arena.hpp"
#include "hex_ida_layout.hpp"

namespace hex_layout {

using hex_decomp::AVec;
using hex_decomp::Str;
using hex_decomp::StrBuf;
using hex_decomp::VolatileArena;

static constexpr uint32_t DECL_MAX_LINE_LEN = 80u;

struct Rec {
  int32_t  src_idx = -1;       // original index in input recs[], or -1 for synthetic blank
  int32_t  lits_src_idx = -1;  // original index in input recs[] for lits, or -1 (same as src_idx)
  int32_t  indent = 0;
  Str      code{};
  Str      cmt{};
  uint32_t lit_start = 0;
  uint16_t lit_count = 0;
  uint8_t  kind = HEX_LAYOUT_KIND_NONE;
  bool     blank = false;
  bool     code_modified = false;
  bool     cmt_modified = false;
  bool     set_kind_decl = false;
};

struct Declarator {
  Str stars{};
  Str name{};
  Str array_suffix{};
  Str init{};
  bool has_init = false;
};

struct DeclInfo {
  Str base_type{};
  bool is_protected = false;
  bool is_opaque = false;
  bool has_init = false;
  AVec<Declarator> declarators{};
};

struct TypeSpecStars {
  Str base_type{};
  Str stars{};
};

struct FuncBounds {
  uint32_t sig_idx = 0;
  uint32_t open_idx = 0;
  uint32_t close_idx = 0;
};

struct LayoutCtx {
  VolatileArena* arena = nullptr;
  const uint32_t* lit_utf16_lens = nullptr;
  uint32_t lit_total = 0;
  bool oom = false;

  bool check_oom() {
    if (arena->oom) oom = true;
    return oom;
  }

  Str dup_str(Str s) {
    if (s.n == 0) return {nullptr, 0};
    char* p = arena->alloc_n<char>(s.n);
    if (!p) { oom = true; return {nullptr, 0}; }
    for (uint32_t i = 0; i < s.n; ++i) p[i] = s.p[i];
    return {p, s.n};
  }
};

// ---------------------------------------------------------------------------
// Character & Token Helpers (ASCII, freestanding, no libc)
// ---------------------------------------------------------------------------

inline bool is_ws(char c) {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\f' || c == '\v';
}

inline bool is_alpha(char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

inline bool is_digit(char c) {
  return c >= '0' && c <= '9';
}

inline bool is_hex(char c) {
  return is_digit(c) || (c >= 'A' && c <= 'F') || (c >= 'a' && c <= 'f');
}

inline bool is_ident_start(char c) {
  return is_alpha(c) || c == '_';
}

inline bool is_ident_char(char c) {
  return is_alpha(c) || is_digit(c) || c == '_';
}

inline char to_lower_ascii(char c) {
  return (c >= 'A' && c <= 'Z') ? static_cast<char>(c + ('a' - 'A')) : c;
}

inline bool bytes_eq(const char* a, const char* b, uint32_t n) {
  for (uint32_t i = 0; i < n; ++i) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

inline bool str_eq(Str a, Str b) {
  return a.n == b.n && (a.n == 0 || bytes_eq(a.p, b.p, a.n));
}

inline bool str_eq_c(Str a, const char* cstr) {
  uint32_t i = 0;
  while (cstr[i] != '\0') {
    if (i >= a.n || a.p[i] != cstr[i]) return false;
    ++i;
  }
  return i == a.n;
}

inline bool str_starts_with_c(Str a, const char* prefix) {
  uint32_t i = 0;
  while (prefix[i] != '\0') {
    if (i >= a.n || a.p[i] != prefix[i]) return false;
    ++i;
  }
  return true;
}

inline bool str_ends_with_c(Str a, const char* suffix) {
  uint32_t slen = 0;
  while (suffix[slen] != '\0') ++slen;
  if (a.n < slen) return false;
  return bytes_eq(a.p + (a.n - slen), suffix, slen);
}

inline bool str_contains_char(Str s, char c) {
  for (uint32_t i = 0; i < s.n; ++i) {
    if (s.p[i] == c) return true;
  }
  return false;
}

inline int32_t str_find_char(Str s, char c, uint32_t from = 0) {
  for (uint32_t i = from; i < s.n; ++i) {
    if (s.p[i] == c) return static_cast<int32_t>(i);
  }
  return -1;
}

inline int32_t str_rfind_char(Str s, char c) {
  for (int32_t i = static_cast<int32_t>(s.n) - 1; i >= 0; --i) {
    if (s.p[i] == c) return i;
  }
  return -1;
}

inline bool str_contains_sub(Str s, Str needle) {
  if (needle.n == 0) return true;
  if (needle.n > s.n) return false;
  uint32_t lim = s.n - needle.n;
  for (uint32_t i = 0; i <= lim; ++i) {
    if (s.p[i] == needle.p[0] && bytes_eq(s.p + i, needle.p, needle.n)) return true;
  }
  return false;
}

inline bool str_contains_c(Str s, const char* needle) {
  uint32_t n = 0;
  while (needle[n] != '\0') ++n;
  return str_contains_sub(s, {needle, n});
}

inline Str str_trim(Str s) {
  uint32_t lo = 0;
  while (lo < s.n && is_ws(s.p[lo])) ++lo;
  uint32_t hi = s.n;
  while (hi > lo && is_ws(s.p[hi - 1])) --hi;
  return s.slice(lo, hi);
}

// Compute UTF-16 code unit length of a UTF-8 string (exact match with JS String.length)
inline uint32_t utf8_utf16_len(Str s) {
  uint32_t u16 = 0;
  uint32_t i = 0;
  while (i < s.n) {
    uint8_t b = static_cast<uint8_t>(s.p[i]);
    if (b < 0x80u) {
      u16 += 1u;
      i += 1u;
    } else if ((b & 0xE0u) == 0xC0u) {
      u16 += 1u;
      i += 2u;
    } else if ((b & 0xF0u) == 0xE0u) {
      u16 += 1u;
      i += 3u;
    } else if ((b & 0xF8u) == 0xF0u) {
      u16 += 2u; // surrogate pair in UTF-16
      i += 4u;
    } else {
      u16 += 1u;
      i += 1u;
    }
  }
  return u16;
}

// Exact JS unmask(code, lits).length
inline uint32_t sat_add_u32(uint32_t a, uint32_t b) {
  static constexpr uint32_t kMax = 0x3FFFFFFFu;
  if (a >= kMax || b >= kMax - a) return kMax;
  return a + b;
}

inline uint32_t unmasked_utf16_len(const LayoutCtx& ctx, const Rec& r) {
  if (r.lit_count == 0 || !str_contains_c(r.code, "__hexlit")) return utf8_utf16_len(r.code);
  uint32_t total = 0;
  const char* p = r.code.p;
  uint32_t n = r.code.n;
  uint32_t i = 0;
  while (i < n) {
    // Check "__hexlit" + digits + "__"
    if (p[i] == '_' && (n - i) > 10u &&
        bytes_eq(p + i, "__hexlit", 8u) && is_digit(p[i + 8])) {
      uint32_t j = i + 8;
      uint32_t idx = 0;
      bool overflow = false;
      while (j < n && is_digit(p[j])) {
        uint32_t d = static_cast<uint32_t>(p[j] - '0');
        if (idx > 1000000u) overflow = true;
        else idx = idx * 10u + d;
        ++j;
      }
      if ((n - j) >= 2u && p[j] == '_' && p[j + 1] == '_') {
        if (!overflow && idx < r.lit_count && (r.lit_start + idx) < ctx.lit_total) {
          total = sat_add_u32(total, ctx.lit_utf16_lens[r.lit_start + idx]);
        }
        i = j + 2;
        continue;
      }
    }
    uint8_t b = static_cast<uint8_t>(p[i]);
    if (b < 0x80u) { total = sat_add_u32(total, 1u); i += 1u; }
    else if ((b & 0xE0u) == 0xC0u) { total = sat_add_u32(total, 1u); i += 2u; }
    else if ((b & 0xF0u) == 0xE0u) { total = sat_add_u32(total, 1u); i += 3u; }
    else if ((b & 0xF8u) == 0xF0u) { total = sat_add_u32(total, 2u); i += 4u; }
    else { total = sat_add_u32(total, 1u); i += 1u; }
  }
  return total;
}

// Simple unique Str set backed by AVec
struct StrSet {
  AVec<Str> items;
  bool has(Str s) const {
    for (uint32_t i = 0; i < items.len; ++i) {
      if (str_eq(items[i], s)) return true;
    }
    return false;
  }
  void add(VolatileArena& a, Str s) {
    if (!has(s)) items.push(a, s);
  }
  void erase(Str s) {
    for (uint32_t i = 0; i < items.len; ++i) {
      if (str_eq(items[i], s)) {
        items[i] = items[items.len - 1];
        items.len--;
        return;
      }
    }
  }
  bool empty() const { return items.len == 0; }
};

// ---------------------------------------------------------------------------
// Static Keyword / Type / Modifier Tables (1:1 with ida-layout.js L32-53)
// ---------------------------------------------------------------------------

inline bool is_keyword(Str s) {
  static constexpr const char* kWords[] = {
    "if", "else", "for", "while", "do", "switch", "case", "default",
    "return", "goto", "break", "continue", "sizeof", "typeof", "typedef",
    "asm", "__asm", "__asm__"
  };
  for (const char* w : kWords) {
    if (str_eq_c(s, w)) return true;
  }
  return false;
}

inline bool is_known_type(Str s) {
  static constexpr const char* kTypes[] = {
    "void", "bool", "_Bool", "char", "short", "int", "long", "float", "double",
    "size_t", "ssize_t", "ptrdiff_t", "intptr_t", "uintptr_t",
    "int8_t", "uint8_t", "int16_t", "uint16_t", "int32_t", "uint32_t",
    "int64_t", "uint64_t",
    "__int8", "__int16", "__int32", "__int64", "__int128",
    "int8", "uint8", "int16", "uint16", "int32", "uint32", "int64", "uint64",
    "_BYTE", "_WORD", "_DWORD", "_QWORD", "_OWORD", "_UNKNOWN",
    "BYTE", "WORD", "DWORD", "QWORD", "BOOL", "HANDLE", "PVOID", "LPVOID",
    "FILE", "va_list", "id", "SEL", "IMP", "Class"
  };
  for (const char* t : kTypes) {
    if (str_eq_c(s, t)) return true;
  }
  return false;
}

inline bool is_type_spec_modifier(Str s) {
  static constexpr const char* kMods[] = {
    "const", "volatile", "restrict", "__restrict", "__restrict__",
    "static", "extern", "register", "auto",
    "unsigned", "signed", "short", "long"
  };
  for (const char* m : kMods) {
    if (str_eq_c(s, m)) return true;
  }
  return false;
}

inline bool is_protected_storage_word(Str s) {
  return str_eq_c(s, "static") || str_eq_c(s, "extern") ||
         str_eq_c(s, "volatile") || str_eq_c(s, "register") ||
         str_eq_c(s, "typedef");
}

inline bool is_post_star_qual_word(Str s) {
  return str_eq_c(s, "const") || str_eq_c(s, "volatile") || str_eq_c(s, "restrict");
}

// ---------------------------------------------------------------------------
// Declarations of functions implemented in ida_layout_decls.cpp & ida_layout_ctrl.cpp
// ---------------------------------------------------------------------------

Str norm_spaces(VolatileArena& a, Str s);
bool code_contains_ident(Str code, Str name);
void split_top(VolatileArena& a, Str str, char sep, AVec<Str>& out);

bool is_reg_comment(Str cmt);
bool is_stack_comment(Str cmt);
bool is_auto_loc_comment(Str cmt);
Str merge_auto_comments(VolatileArena& a, const AVec<Str>& cmts);

bool is_preproc_line(Str trimmed);
bool has_inline_asm(Str code);
bool is_label_line(Str trimmed);
bool is_braceless_ctrl_line(Str trimmed);
bool is_ident_only(Str s);
bool is_pure_literal_init(Str init);
bool is_pure_literal_str(Str trimmed);
bool has_word_in_code(Str code, const char* word);
bool has_call_in_code(Str code);
bool has_fn_ptr_call_init(Str code);
bool has_mutating_op(Str code);
bool has_side_effect_or_deref(Str code);
bool is_control_flow_start(Str trimmed);
bool is_term_stmt(Str trimmed);
bool is_else_lead(Str trimmed);
bool is_else_kr(Str trimmed);
bool is_do_kr(Str trimmed);
bool is_do_close_while(Str trimmed);
bool is_case_or_default(Str trimmed);
bool is_ctrl_header(Str trimmed);
bool is_nested_or_unsafe_stmt(Str trimmed);
bool is_if_hdr(Str trimmed);
bool is_else_if_hdr(Str trimmed);
bool is_loop_hdr(Str trimmed);
bool is_switch_hdr(Str trimmed);
bool is_do_while_tail(Str trimmed);

bool match_simple_assign(Str trimmed, Str& out_lhs, Str& out_rhs);
bool match_lhs_assign(Str trimmed, Str& out_lhs);
void collect_addr_of_idents(VolatileArena& a, Str code, StrSet& out);
void collect_mut_idents(VolatileArena& a, Str code, StrSet& out);

bool parse_local_decl(LayoutCtx& ctx, const Rec& rec, DeclInfo& out);
Str format_decl(VolatileArena& a, Str base_type, const AVec<Declarator>& declarators);
int32_t count_braces(Str code);
bool find_function_bounds(const AVec<Rec>& recs, FuncBounds& out);

bool can_remove_declarator(const DeclInfo& info, const Declarator& d);
bool is_simple_groupable_decl(const DeclInfo& info);
bool is_simple_const_init_decl(const Rec& rec, const DeclInfo& info);
bool is_simple_short_init_decl(const Rec& rec, const DeclInfo& info);
int32_t decl_category(const DeclInfo& info);
int32_t scalar_width_rank(Str base_type);

// Passes 1-5 (ida_layout_decls.cpp)
void remove_redundant_empty_statements(LayoutCtx& ctx, const AVec<Rec>& body, AVec<Rec>& out);
void remove_unused_declarations(LayoutCtx& ctx, const AVec<Rec>& body, int32_t body_indent, AVec<Rec>& out);
void partition_and_hoist_decls(LayoutCtx& ctx, const AVec<Rec>& body, int32_t body_indent,
                               AVec<Rec>& top_decls, AVec<Rec>& exec_body);
void fold_leading_decl_inits(LayoutCtx& ctx, const AVec<Rec>& top_decls, const AVec<Rec>& exec_body,
                             int32_t body_indent, const Rec& sig_rec, uint32_t max_vars_per_line,
                             AVec<Rec>& out_decls, AVec<Rec>& out_exec);
void strip_redundant_decl_init_casts(LayoutCtx& ctx, const AVec<Rec>& decls, const Rec& sig_rec, AVec<Rec>& out);
void group_declarations(LayoutCtx& ctx, const AVec<Rec>& top_decls, uint32_t max_vars_per_line,
                        bool do_group_init, AVec<Rec>& out);
void sort_decl_block(LayoutCtx& ctx, const AVec<Rec>& decls, const Rec* sig_rec, AVec<Rec>& out);
void merge_compatible_decls(LayoutCtx& ctx, const AVec<Rec>& decls, uint32_t max_vars_per_line,
                            const Rec* sig_rec, AVec<Rec>& out);
void align_decl_comments(LayoutCtx& ctx, AVec<Rec>& decls, bool align_comments);

// Pass 6 (ida_layout_ctrl.cpp)
void remove_empty_else_blocks(LayoutCtx& ctx, const AVec<Rec>& body, AVec<Rec>& out);
void elide_single_stmt_braces(LayoutCtx& ctx, const AVec<Rec>& body, AVec<Rec>& out);
void fold_else_if_chains(LayoutCtx& ctx, const AVec<Rec>& body, AVec<Rec>& out);
void drop_redundant_else_after_terminator(LayoutCtx& ctx, const AVec<Rec>& body, AVec<Rec>& out);
void normalize_blank_lines(LayoutCtx& ctx, const AVec<Rec>& body, AVec<Rec>& out);

} // namespace hex_layout
