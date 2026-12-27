#include "ida_frame_common.hpp"

namespace hex_frame {

namespace {

static inline bool contains_substr(Str hay, Str needle) {
  if (needle.n == 0u) return true;
  if (needle.n > hay.n) return false;
  for (uint32_t i = 0u; i + needle.n <= hay.n; ++i) {
    if (bytes_eq(hay.p + i, needle.p, needle.n)) return true;
  }
  return false;
}

static inline bool contains_cstr(Str hay, const char* lit, uint32_t n) {
  return contains_substr(hay, Str{lit, n});
}

static inline bool starts_with_cstr(Str s, const char* lit, uint32_t n) {
  return s.n >= n && bytes_eq(s.p, lit, n);
}

static Str copy_str_arena(VolatileArena& a, Str s) {
  if (s.n == 0u) return {nullptr, 0u};
  char* p = a.alloc_n<char>(s.n);
  if (!p) return {nullptr, 0u};
  for (uint32_t i = 0u; i < s.n; ++i) p[i] = s.p[i];
  return {p, s.n};
}

static Str str_trim(Str s) {
  uint32_t l = 0u;
  uint32_t r = s.n;
  while (l < r && is_ws(s.p[l])) ++l;
  while (r > l && is_ws(s.p[r - 1u])) --r;
  return {s.p + l, r - l};
}

static Str strip_outer_parens(Str s) {
  Str t = str_trim(s);
  while (t.n >= 2u && t.p[0] == '(' && t.p[t.n - 1u] == ')') {
    int32_t depth = 0;
    bool wraps = true;
    for (uint32_t i = 0u; i + 1u < t.n; ++i) {
      if (t.p[i] == '(') ++depth;
      else if (t.p[i] == ')') {
        --depth;
        if (depth == 0) { wraps = false; break; }
      }
    }
    if (!wraps) break;
    t = str_trim(Str{t.p + 1u, t.n - 2u});
  }
  return t;
}

// Strip leading `(\s*(?:uint64_t|uint64|uintptr_t|size_t)\s*)\s*` casts
static Str strip_u64_casts(Str s) {
  Str t = str_trim(s);
  for (;;) {
    if (t.n < 8u || t.p[0] != '(') break;
    uint32_t i = 1u;
    while (i < t.n && is_ws(t.p[i])) ++i;
    uint32_t ts = i;
    while (i < t.n && is_ident_char(t.p[i])) ++i;
    Str ty{t.p + ts, i - ts};
    if (!ty.eq_c("uint64_t") && !ty.eq_c("uint64") && !ty.eq_c("uintptr_t") && !ty.eq_c("size_t")) break;
    while (i < t.n && is_ws(t.p[i])) ++i;
    if (i >= t.n || t.p[i] != ')') break;
    ++i;
    while (i < t.n && is_ws(t.p[i])) ++i;
    t = Str{t.p + i, t.n - i};
  }
  return t;
}

// Match leading `(?:\(\s*(?:uint64_t|uint64|int64_t|int64|uint32_t|int32_t|size_t|uintptr_t)\s*\)\s*)*[A-Za-z_][A-Za-z0-9_]*`
static bool parse_cast_ident(Str s, uint32_t* pos_io, Str* out_expr) {
  uint32_t n = s.n;
  uint32_t p = *pos_io;
  uint32_t start = p;
  for (;;) {
    uint32_t save = p;
    if (p < n && s.p[p] == '(') {
      ++p;
      while (p < n && is_ws(s.p[p])) ++p;
      uint32_t ts = p;
      while (p < n && is_ident_char(s.p[p])) ++p;
      Str ty{s.p + ts, p - ts};
      bool ok_ty = ty.eq_c("uint64_t") || ty.eq_c("uint64") || ty.eq_c("int64_t") || ty.eq_c("int64") ||
                   ty.eq_c("uint32_t") || ty.eq_c("int32_t") || ty.eq_c("size_t") || ty.eq_c("uintptr_t");
      while (p < n && is_ws(s.p[p])) ++p;
      if (ok_ty && p < n && s.p[p] == ')') {
        ++p;
        while (p < n && is_ws(s.p[p])) ++p;
        continue;
      }
    }
    p = save;
    break;
  }
  if (p >= n || !is_ident_start(s.p[p])) return false;
  while (p < n && is_ident_char(s.p[p])) ++p;
  *out_expr = Str{s.p + start, p - start};
  *pos_io = p;
  return true;
}

static bool parse_dec_u64(Str s, uint64_t* out_v) {
  if (s.n == 0u) return false;
  uint64_t v = 0u;
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (!is_digit(s.p[i])) return false;
    uint64_t d = static_cast<uint64_t>(s.p[i] - '0');
    if (v > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) return false;
    v = v * 10ULL + d;
  }
  *out_v = v;
  return true;
}

static bool match_switch_hex_state(Str code) {
  uint32_t p = 0u;
  uint32_t n = code.n;
  if (!starts_with_cstr(code, "switch", 6u)) return false;
  p = 6u;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != '(') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p + 11u > n || !bytes_eq(code.p + p, "__hex_state", 11u)) return false;
  p += 11u;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != ')') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  return p == n || (p + 1u == n && code.p[p] == '{');
}

static bool match_case0(Str code) {
  uint32_t p = 0u;
  uint32_t n = code.n;
  if (!starts_with_cstr(code, "case", 4u)) return false;
  p = 4u;
  if (p >= n || !is_ws(code.p[p])) return false;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != '0') return false;
  ++p;
  if (p < n && code.p[p] == 'u') ++p;
  if (p >= n || code.p[p] != ':') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p == n) return true;
  if (p + 4u <= n && code.p[p] == '/' && code.p[p + 1u] == '*' &&
      code.p[n - 2u] == '*' && code.p[n - 1u] == '/') {
    return true;
  }
  // Tokenized comment placeholder `__hexlit<digits>__`
  if (p + 11u <= n && bytes_eq(code.p + p, "__hexlit", 8u) &&
      code.p[n - 2u] == '_' && code.p[n - 1u] == '_') {
    uint32_t d = p + 8u;
    if (d < n - 2u) {
      bool all_digits = true;
      for (; d < n - 2u; ++d) {
        if (code.p[d] < '0' || code.p[d] > '9') { all_digits = false; break; }
      }
      if (all_digits) return true;
    }
  }
  return false;
}

static bool is_fp_reg_name(Str reg) {
  return reg.eq_c("x29") || reg.eq_c("fp");
}

static bool is_reg_mutated_or_addr_taken(Str code, Str reg) {
  if (reg.empty() || code.n < reg.n + 1u) return false;
  for (uint32_t p = 0u; p + reg.n <= code.n; ++p) {
    if (!bytes_eq(code.p + p, reg.p, reg.n)) continue;
    bool lb = (p == 0u || !is_ident_char(code.p[p - 1u]));
    bool rb = (p + reg.n == code.n || !is_ident_char(code.p[p + reg.n]));
    if (!lb || !rb) continue;
    // Preceding `&` (not `&&`), `++`, `--`
    uint32_t b = p;
    while (b > 0u && is_ws(code.p[b - 1u])) --b;
    if (b > 0u) {
      if (code.p[b - 1u] == '&' && (b < 2u || code.p[b - 2u] != '&')) return true;
      if (b >= 2u && ((code.p[b - 2u] == '+' && code.p[b - 1u] == '+') ||
                      (code.p[b - 2u] == '-' && code.p[b - 1u] == '-'))) return true;
    }
    // Following `=` (not `==`), `++`, `--`, `[+-*/%&|^]=`, `<<=`, `>>=`
    uint32_t a = p + reg.n;
    while (a < code.n && is_ws(code.p[a])) ++a;
    if (a < code.n) {
      char ch = code.p[a];
      if (ch == '=' && (a + 1u >= code.n || code.p[a + 1u] != '=')) return true;
      if (a + 1u < code.n) {
        char ch2 = code.p[a + 1u];
        if ((ch == '+' && ch2 == '+') || (ch == '-' && ch2 == '-')) return true;
        if ((ch == '+' || ch == '-' || ch == '*' || ch == '/' ||
             ch == '%' || ch == '&' || ch == '|' || ch == '^') && ch2 == '=') return true;
      }
      if (a + 2u < code.n && (ch == '<' || ch == '>') &&
          code.p[a + 1u] == ch && code.p[a + 2u] == '=') return true;
    }
  }
  return false;
}

static bool match_sp_restore_reg_stmt(Str code, Str* out_reg) {
  Str dst{}, rhs{};
  if (!match_assign_stmt(code, &dst, &rhs)) return false;
  if (!dst.eq_c("sp")) return false;
  Str rt = str_trim(rhs);
  if (rt.n >= 8u && bytes_eq(rt.p, "(uint64)", 8u)) {
    rt = str_trim(Str{rt.p + 8u, rt.n - 8u});
  }
  if (rt.empty() || rt.eq_c("sp") || !is_ident_start(rt.p[0])) return false;
  for (uint32_t k = 1u; k < rt.n; ++k) if (!is_ident_char(rt.p[k])) return false;
  *out_reg = rt;
  return true;
}

static bool has_bitwise_ptr_op_on(Str code, Str var) {
  if (var.empty() || code.n < var.n + 2u) return false;
  for (uint32_t p = 0u; p + var.n <= code.n; ++p) {
    if (!bytes_eq(code.p + p, var.p, var.n)) continue;
    bool lb = (p == 0u || !is_ident_char(code.p[p - 1u]));
    bool rb = (p + var.n == code.n || !is_ident_char(code.p[p + var.n]));
    if (!lb || !rb) continue;
    // Check after var: `var | ...` or `var & ...` (not `||` / `&&`)
    uint32_t a = p + var.n;
    while (a < code.n && is_ws(code.p[a])) ++a;
    if (a < code.n && (code.p[a] == '|' || code.p[a] == '&')) {
      if (a + 1u >= code.n || code.p[a + 1u] != code.p[a]) return true;
    }
    // Check before var: `... | var` or `... & var` (not `||` / `&&`)
    if (p > 0u) {
      uint32_t b = p;
      while (b > 0u && is_ws(code.p[b - 1u])) --b;
      if (b > 0u && (code.p[b - 1u] == '|' || code.p[b - 1u] == '&')) {
        if (b < 2u || code.p[b - 2u] != code.p[b - 1u]) return true;
      }
    }
  }
  return false;
}

static bool match_case_or_default(Str code) {
  if (starts_with_cstr(code, "case", 4u) && code.n > 4u && is_ws(code.p[4])) return true;
  if (starts_with_cstr(code, "default:", 8u)) return true;
  return false;
}

static bool has_hex_state_zero_assign(Str code) {
  const char* k = "__hex_state";
  uint32_t n = code.n;
  for (uint32_t i = 0u; i + 11u <= n; ++i) {
    if (!bytes_eq(code.p + i, k, 11u)) continue;
    if (i > 0u && is_ident_char(code.p[i - 1u])) continue;
    uint32_t p = i + 11u;
    if (p < n && is_ident_char(code.p[p])) continue;
    while (p < n && is_ws(code.p[p])) ++p;
    if (p >= n || code.p[p] != '=') continue;
    ++p;
    if (p < n && code.p[p] == '=') continue;
    while (p < n && is_ws(code.p[p])) ++p;
    if (p >= n || code.p[p] != '0') continue;
    ++p;
    if (p < n && code.p[p] == 'u') ++p;
    while (p < n && is_ws(code.p[p])) ++p;
    if (p < n && code.p[p] == ';') return true;
  }
  return false;
}

static bool is_label_or_case_or_goto(Str code) {
  uint32_t n = code.n;
  if (starts_with_cstr(code, "case", 4u) && (n == 4u || !is_ident_char(code.p[4]))) return true;
  if (starts_with_cstr(code, "default:", 8u)) return true;
  if (starts_with_cstr(code, "goto", 4u) && (n == 4u || !is_ident_char(code.p[4]))) return true;
  if (n >= 2u && is_ident_start(code.p[0]) && code.p[n - 1u] == ':') {
    bool all_id = true;
    for (uint32_t i = 1u; i + 1u < n; ++i) {
      if (!is_ident_char(code.p[i])) { all_id = false; break; }
    }
    if (all_id) return true;
  }
  return false;
}

static bool has_brace(Str code) {
  for (uint32_t i = 0u; i < code.n; ++i) {
    if (code.p[i] == '{' || code.p[i] == '}') return true;
  }
  return false;
}

// True for a self-contained single-line scoped temp block like
// `{ uint32_t __acc = __hex_vaddv(q0, 4, 32); q0 = __acc; }` with balanced braces
// closing only at the end and no control-flow keywords inside.
static bool is_inline_scoped_stmt(Str code) {
  Str tr = str_trim(code);
  if (tr.n < 2u || tr.p[0] != '{' || tr.p[tr.n - 1u] != '}') return false;
  int32_t depth = 0;
  for (uint32_t p = 0u; p < tr.n; ++p) {
    if (tr.p[p] == '{') {
      ++depth;
    } else if (tr.p[p] == '}') {
      --depth;
      if (depth < 0) return false;
      if (depth == 0 && p + 1u < tr.n) return false;
    }
  }
  if (depth != 0) return false;
  static const char* const kCtrlKw[] = {
    "if", "else", "for", "while", "do", "switch", "case", "default", "goto", "break", "continue", "return"
  };
  for (uint32_t k = 0u; k < sizeof(kCtrlKw) / sizeof(kCtrlKw[0]); ++k) {
    if (has_ident_word(tr, str_c(kCtrlKw[k]))) return false;
  }
  return true;
}

static bool ends_with_return(const AVec<WorkRec>& recs, uint32_t from) {
  uint16_t ind = recs[from].indent;
  for (uint32_t j = from + 1u; j < recs.len; ++j) {
    const WorkRec& nr = recs[j];
    if (nr.indent != ind) return false;
    if (is_label_or_case_or_goto(nr.code)) return false;
    if (contains_cstr(nr.code, "sp", 2u) && has_ident_word(nr.code, str_c("sp")) &&
        !is_reload_re(nr.code) && !is_pop_re(nr.code)) {
      char ks = 0;
      int64_t kc = 0;
      if (!(match_sp_adj(nr.code, &ks, &kc) && ks == '+')) return false;
    }
    if (has_return_stmt(nr.code)) return true;
    if (has_brace(nr.code) && !is_inline_scoped_stmt(nr.code)) return false;
  }
  return false;
}

// Clean straight-line epilogue tail (for `void` functions without explicit `return`):
// enforces the same structural guards as `ends_with_return` (same indent, no labels/gotos,
// no braces except balanced inline scoped blocks) plus non-underflow `rem_d >= 0`, allowing
// callee-saved reloads (`is_reload_re`) and 2-stage pops (`is_pop_re`).
static bool is_clean_tail_epilogue(const AVec<WorkRec>& recs, uint32_t from, uint32_t body_indent, int64_t rem_d) {
  if (rem_d < 0) return false;
  const uint16_t ind = recs[from].indent;
  if (ind != body_indent) return false;
  for (uint32_t k = from + 1u; k < recs.len; ++k) {
    const WorkRec& nr = recs[k];
    if (nr.indent != ind) return false;
    if (is_label_or_case_or_goto(nr.code)) return false;
    if (has_brace(nr.code) && !is_inline_scoped_stmt(nr.code)) return false;
    if (contains_cstr(nr.code, "sp", 2u) && has_ident_word(nr.code, str_c("sp"))) {
      if (!is_reload_re(nr.code) && !is_pop_re(nr.code)) return false;
    }
  }
  return true;
}

// Match single-line or 2-line inline `if (...) { ... sp = sp + C; <tail_call/return>; }` epilogue.
// In 2-line form, line 1 ends after `;` with brace depth 1 and `next_code` closes it (`return ...; }` or `}`).
// Verifies balanced braces, exact `C == expected_d` (when expected_d >= 0), no other `sp`
// mutation, no `sp` reference after `sp = sp + C;`, and a terminating return/call tail.
// When `out_stripped` is non-null, writes the line with ONLY the `sp = sp + C;` substring removed.
static bool match_inline_sp_epilogue(VolatileArena& a, Str code, Str next_code, int64_t expected_d,
                                     int64_t* out_c, Str* out_stripped, uint32_t* out_stmt_idx,
                                     Str* out_sp_stmt, bool* out_consumed_next, bool* out_oom) {
  if (out_consumed_next) *out_consumed_next = false;
  Str tr = str_trim(code);
  if (tr.n < 12u) return false;
  // Must start with `if` (optionally after `} else `)
  uint32_t scan = 0u;
  if (tr.p[0] == '}') {
    ++scan;
    while (scan < tr.n && is_ws(tr.p[scan])) ++scan;
    if (scan + 4u <= tr.n && bytes_eq(tr.p + scan, "else", 4u) &&
        (scan + 4u == tr.n || !is_ident_char(tr.p[scan + 4u]))) {
      scan += 4u;
      while (scan < tr.n && is_ws(tr.p[scan])) ++scan;
    }
  }
  const bool starts_if = (scan + 2u <= tr.n && tr.p[scan] == 'i' && tr.p[scan + 1u] == 'f' &&
                          (scan + 2u == tr.n || is_ws(tr.p[scan + 2u]) || tr.p[scan + 2u] == '('));
  if (!starts_if) return false;

  // Verify balanced braces after optional leading `}` (1-line or 2-line)
  int32_t depth = 0;
  int32_t open_pos = -1;
  int32_t close_pos = -1;
  for (uint32_t p = scan; p < tr.n; ++p) {
    if (tr.p[p] == '{') {
      if (depth == 0 && open_pos < 0) open_pos = static_cast<int32_t>(p);
      ++depth;
    } else if (tr.p[p] == '}') {
      --depth;
      if (depth < 0) return false;
      if (depth == 0) close_pos = static_cast<int32_t>(p);
    }
  }

  bool two_line = false;
  Str next_tr{};
  if (tr.p[tr.n - 1u] == '}') {
    if (depth != 0 || open_pos < 0 || close_pos != static_cast<int32_t>(tr.n - 1u)) return false;
  } else {
    if (depth != 1 || open_pos < 0 || close_pos >= 0 || next_code.empty()) return false;
    next_tr = str_trim(next_code);
    if (next_tr.empty() || next_tr.p[next_tr.n - 1u] != '}') return false;
    int32_t nd = 1;
    for (uint32_t p = 0u; p < next_tr.n; ++p) {
      if (next_tr.p[p] == '{') {
        ++nd;
      } else if (next_tr.p[p] == '}') {
        --nd;
        if (nd < 0) return false;
        if (nd == 0 && p + 1u < next_tr.n) return false;
      }
    }
    if (nd != 0) return false;
    two_line = true;
  }

  // Scan top-level semicolon-delimited statements inside `{ ... }` on line 1
  uint32_t body_lo = static_cast<uint32_t>(open_pos) + 1u;
  uint32_t body_hi = two_line ? tr.n : static_cast<uint32_t>(close_pos);
  int32_t sp_stmt_lo = -1;
  int32_t sp_stmt_hi = -1;
  uint32_t sp_stmt_idx = 0u;
  uint32_t semi_count = 0u;
  int64_t sp_c = 0;
  uint32_t st_start = body_lo;
  int32_t pdepth = 0;
  int32_t bdepth = 0;
  bool has_tail_after = false;
  Str last_after{};

  for (uint32_t p = body_lo; p <= body_hi; ++p) {
    if (p < body_hi) {
      if (tr.p[p] == '(') { ++pdepth; continue; }
      if (tr.p[p] == ')') { --pdepth; if (pdepth < 0) return false; continue; }
      if (tr.p[p] == '{') { ++bdepth; continue; }
      if (tr.p[p] == '}') { --bdepth; if (bdepth < 0) return false; continue; }
      if (tr.p[p] != ';' || pdepth != 0 || bdepth != 0) continue;
    } else {
      Str rem = str_trim(tr.slice(st_start, body_hi));
      if (!rem.empty()) return false; // non-semicolon trailing fragment
      break;
    }
    uint32_t st_end = p + 1u;
    Str stmt = str_trim(tr.slice(st_start, st_end));
    if (!stmt.empty()) {
      char sign = 0;
      int64_t c = 0;
      if (contains_cstr(stmt, "sp", 2u) && match_sp_adj(stmt, &sign, &c)) {
        if (sign != '+' || c <= 0 || sp_stmt_lo >= 0) return false;
        if (expected_d >= 0 && c != expected_d) return false;
        sp_stmt_lo = static_cast<int32_t>(st_start);
        sp_stmt_hi = static_cast<int32_t>(st_end);
        sp_stmt_idx = semi_count;
        sp_c = c;
      } else {
        if (sp_stmt_lo >= 0) {
          // No `sp` reference allowed after `sp = sp + C;`
          if (contains_cstr(stmt, "sp", 2u) && has_ident_word(stmt, str_c("sp"))) return false;
          has_tail_after = true;
          last_after = stmt;
        } else {
          // Before `sp = sp + C;`: no other `sp` mutation allowed
          if (contains_cstr(stmt, "sp", 2u) && has_sp_mut_outside_deref(a, stmt)) return false;
        }
      }
    }
    ++semi_count;
    st_start = st_end;
  }

  if (sp_stmt_lo < 0) return false;
  if (two_line) {
    // Scan statements before closing `}` on line 2: must not reference `sp`
    uint32_t n_hi = next_tr.n - 1u;
    uint32_t n_start = 0u;
    int32_t npd = 0;
    int32_t nbd = 0;
    for (uint32_t p = 0u; p <= n_hi; ++p) {
      if (p < n_hi) {
        if (next_tr.p[p] == '(') { ++npd; continue; }
        if (next_tr.p[p] == ')') { --npd; if (npd < 0) return false; continue; }
        if (next_tr.p[p] == '{') { ++nbd; continue; }
        if (next_tr.p[p] == '}') { --nbd; if (nbd < 0) return false; continue; }
        if (next_tr.p[p] != ';' || npd != 0 || nbd != 0) continue;
      } else {
        Str rem = str_trim(next_tr.slice(n_start, n_hi));
        if (!rem.empty()) return false;
        break;
      }
      uint32_t n_end = p + 1u;
      Str stmt = str_trim(next_tr.slice(n_start, n_end));
      if (!stmt.empty()) {
        if (contains_cstr(stmt, "sp", 2u) && has_ident_word(stmt, str_c("sp"))) return false;
        has_tail_after = true;
        last_after = stmt;
      }
      n_start = n_end;
    }
  }
  if (!has_tail_after) return false;
  if (!has_return_stmt(last_after) && !has_call_expr(last_after)) return false;
  if (out_consumed_next) *out_consumed_next = two_line;
  if (out_c) *out_c = sp_c;
  if (out_stmt_idx) *out_stmt_idx = sp_stmt_idx;
  if (out_sp_stmt) *out_sp_stmt = tr.slice(static_cast<uint32_t>(sp_stmt_lo), static_cast<uint32_t>(sp_stmt_hi));
  if (out_stripped) {
    // Remove ONLY the `sp = sp + C;` substring (keeping `if (...) { ... <tail_call>; }`)
    StrBuf sb{};
    uint32_t cut_lo = static_cast<uint32_t>(sp_stmt_lo);
    uint32_t cut_hi = static_cast<uint32_t>(sp_stmt_hi);
    // Preserve leading whitespace before `tr` in original `code`
    uint32_t lead = static_cast<uint32_t>(tr.p - code.p);
    if (!sb.push_str(a, Str{code.p, lead + cut_lo}) ||
        !sb.push_str(a, Str{code.p + lead + cut_hi, code.n - (lead + cut_hi)})) {
      if (out_oom) *out_oom = true;
      return false;
    }
    *out_stripped = sb.view();
  }
  return true;
}

// Validate that all downward subtractions on `var` in `code` are in-frame constant negative
// offsets `var - K` (with `key - K >= -main_d` and no higher-precedence operator after `K`).
// Updates `*out_max_k` to the maximum `K` seen so the escape base can be shifted down to `key - max_k`.
static bool check_inframe_const_neg_offsets(Str code, Str var, int64_t key, int64_t main_d, int64_t* out_max_k) {
  if (var.empty() || code.n < var.n) return false;
  uint32_t limit = code.n - var.n;
  for (uint32_t i = 0u; i <= limit; ++i) {
    if (code.p[i] != var.p[0] || !bytes_eq(code.p + i, var.p, var.n)) continue;
    bool left_ok = (i == 0u) || !is_ident_char(code.p[i - 1u]);
    uint32_t p = i + var.n;
    bool right_ok = (p == code.n) || !is_ident_char(code.p[p]);
    if (!left_ok || !right_ok) continue;

    uint32_t q = p;
    while (q < code.n && is_ws(code.p[q])) ++q;
    uint32_t minus_pos = code.n;
    if (q < code.n && code.p[q] == '-') {
      if (q + 1u < code.n && code.p[q + 1u] == '=') return false; // `var -= ...`
      if (q + 1u < code.n && code.p[q + 1u] == '>') continue;      // `var->field`
      if (q + 1u < code.n && code.p[q + 1u] == '-') return false;  // `var--`
      minus_pos = q;
    } else if (q < code.n && code.p[q] == ')') {
      uint32_t r = q + 1u;
      while (r < code.n && is_ws(code.p[r])) ++r;
      if (r < code.n && code.p[r] == '-') {
        if (r + 1u < code.n && (code.p[r + 1u] == '=' || code.p[r + 1u] == '-')) return false;
        if (r + 1u < code.n && code.p[r + 1u] == '>') continue;
        minus_pos = r;
      }
    }
    if (minus_pos >= code.n) continue;

    uint32_t lit_s = minus_pos + 1u;
    while (lit_s < code.n && is_ws(code.p[lit_s])) ++lit_s;
    if (lit_s >= code.n) return false;
    uint32_t lit_e = lit_s;
    if (lit_e + 2u <= code.n && code.p[lit_e] == '0' && (code.p[lit_e + 1u] == 'x' || code.p[lit_e + 1u] == 'X')) {
      lit_e += 2u;
      while (lit_e < code.n && ((code.p[lit_e] >= '0' && code.p[lit_e] <= '9') ||
                                (code.p[lit_e] >= 'a' && code.p[lit_e] <= 'f') ||
                                (code.p[lit_e] >= 'A' && code.p[lit_e] <= 'F'))) ++lit_e;
    } else {
      while (lit_e < code.n && code.p[lit_e] >= '0' && code.p[lit_e] <= '9') ++lit_e;
    }
    if (lit_e == lit_s) return false;
    int64_t k_val = 0;
    if (!parse_frame_num(code.slice(lit_s, lit_e), &k_val) || k_val <= 0) return false;
    // Skip optional integer suffixes (u/U/l/L)
    while (lit_e < code.n && (code.p[lit_e] == 'u' || code.p[lit_e] == 'U' ||
                              code.p[lit_e] == 'l' || code.p[lit_e] == 'L')) ++lit_e;
    // Reject if followed by ident char, chained `-`, or higher-precedence operator (`*`, `/`, `%`, `<<`, `>>`)
    if (lit_e < code.n && is_ident_char(code.p[lit_e])) return false;
    uint32_t aft = lit_e;
    while (aft < code.n && is_ws(code.p[aft])) ++aft;
    if (aft < code.n && (code.p[aft] == '*' || code.p[aft] == '/' || code.p[aft] == '%' ||
                         code.p[aft] == '<' || code.p[aft] == '>' || code.p[aft] == '-')) {
      return false;
    }
    // Also reject `)` followed by `-` (e.g. `(v - 8) - x`, `((uintptr_t)(v) - 8) - 16`)
    while (aft < code.n && (code.p[aft] == ')' || is_ws(code.p[aft]))) ++aft;
    if (aft < code.n && code.p[aft] == '-' && !(aft + 1u < code.n && code.p[aft + 1u] == '>')) {
      return false;
    }
    if (key - k_val < -main_d) return false;
    if (k_val > *out_max_k) *out_max_k = k_val;
  }
  return true;
}

// Check that `rhs` is a single pure memory dereference `*(T *)(...)` (so assigning `x_dst = rhs`
// produces a loaded value, never a negative-offset derived pointer `w = v - K`).
static bool is_pure_deref_expr(Str rhs) {
  Str r = str_trim(rhs);
  if (r.n < 6u || r.p[0] != '*' || r.p[1] != '(') return false;
  uint32_t p = 2u;
  int32_t depth = 1;
  while (p < r.n && depth > 0) {
    if (r.p[p] == '(') ++depth;
    else if (r.p[p] == ')') --depth;
    ++p;
  }
  if (depth != 0) return false;
  while (p < r.n && is_ws(r.p[p])) ++p;
  if (p >= r.n || r.p[p] != '(') return false;
  depth = 0;
  for (uint32_t k = p; k < r.n; ++k) {
    if (r.p[k] == '(') ++depth;
    else if (r.p[k] == ')') {
      --depth;
      if (depth == 0) return k == r.n - 1u;
      if (depth < 0) return false;
    }
  }
  return false;
}

struct InlineSpStrip {
  uint32_t rec_idx;
  uint32_t stmt_idx;
  Str sp_stmt;
};

// Re-insert the exact stripped `sp = sp + C;` statement at `stmt_idx` inside `{ ... }`
// without clobbering Step 5 slot/buffer rewrites performed on the same line.
static bool reinsert_inline_sp_stmt(VolatileArena& a, Str code, uint32_t stmt_idx, Str sp_stmt,
                                    Str* out_code) {
  uint32_t scan = 0u;
  while (scan < code.n && is_ws(code.p[scan])) ++scan;
  if (scan < code.n && code.p[scan] == '}') ++scan;
  uint32_t open_pos = code.n;
  for (uint32_t p = scan; p < code.n; ++p) {
    if (code.p[p] == '{') { open_pos = p; break; }
  }
  if (open_pos >= code.n) return false;
  uint32_t ins_pos = open_pos + 1u;
  if (stmt_idx > 0u) {
    uint32_t seen = 0u;
    int32_t pdepth = 0;
    int32_t bdepth = 0;
    bool found = false;
    for (uint32_t p = open_pos + 1u; p < code.n; ++p) {
      if (code.p[p] == '(') ++pdepth;
      else if (code.p[p] == ')') --pdepth;
      else if (code.p[p] == '{') ++bdepth;
      else if (code.p[p] == '}') { if (bdepth == 0) break; --bdepth; }
      else if (code.p[p] == ';' && pdepth == 0 && bdepth == 0) {
        ++seen;
        if (seen == stmt_idx) { ins_pos = p + 1u; found = true; break; }
      }
    }
    if (!found) return false;
  }
  StrBuf sb{};
  if (!sb.push_str(a, Str{code.p, ins_pos}) ||
      !sb.push_str(a, sp_stmt) ||
      !sb.push_str(a, Str{code.p + ins_pos, code.n - ins_pos})) {
    return false;
  }
  *out_code = sb.view();
  return true;
}

static bool compute_constant_frame_deltas(VolatileArena& a, AVec<WorkRec>& recs, uint32_t body_indent,
                                          AVec<int64_t>* out_delta, int64_t* out_main_d,
                                          AVec<InlineSpStrip>* out_inline_strips, bool* out_oom) {
  struct SubIdx { uint32_t i; int64_t c; };
  AVec<SubIdx> subs{};
  for (uint32_t i = 0u; i < recs.len; ++i) {
    Str code = recs[i].code;
    if (!contains_cstr(code, "sp", 2u)) continue;
    char sign = 0;
    int64_t c = 0;
    if (match_sp_adj(code, &sign, &c)) {
      if (sign == '-') {
        if (!subs.push(a, SubIdx{i, c})) { *out_oom = true; return false; }
      }
      continue;
    }
    Str rreg{};
    if (match_sp_restore_reg_stmt(code, &rreg) && is_fp_reg_name(rreg) && ends_with_return(recs, i)) {
      continue;
    }
    if (has_sp_mut_outside_deref(a, code)) {
      Str next_c = (i + 1u < recs.len) ? recs[i + 1u].code : Str{};
      bool consumed_next = false;
      if (!match_inline_sp_epilogue(a, code, next_c, -1, nullptr, nullptr, nullptr, nullptr, &consumed_next, out_oom)) return false;
      if (*out_oom) return false;
      if (consumed_next) ++i;
    }
  }
  if (!out_delta->reserve(a, recs.len)) { *out_oom = true; return false; }
  out_delta->len = recs.len;

  if (subs.len == 0u) {
    for (uint32_t i = 0u; i < recs.len; ++i) (*out_delta)[i] = 0;
    *out_main_d = 0;
    return true;
  }

  uint32_t first_sub = subs[0].i;
  uint32_t last_sub = subs[subs.len - 1u].i;
  int mode = 0; // 1 = top, 2 = state0

  bool all_top = true;
  for (uint32_t k = 0u; k < subs.len; ++k) {
    if (recs[subs[k].i].indent != body_indent) { all_top = false; break; }
  }
  bool no_ctrl_before = all_top;
  if (no_ctrl_before) {
    int32_t pdepth = 0;
    for (uint32_t k = 0u; k < last_sub; ++k) {
      Str c = recs[k].code;
      if (k >= first_sub) {
        if (is_ctrl_or_label(c)) { no_ctrl_before = false; break; }
        continue;
      }
      auto starts_kw = [](Str s, const char* kw, uint32_t kn) -> bool {
        return starts_with_cstr(s, kw, kn) && (s.n == kn || !is_ident_char(s.p[kn]));
      };
      if (is_label_or_case_or_goto(c) ||
          starts_kw(c, "while", 5u) || starts_kw(c, "for", 3u) ||
          starts_kw(c, "do", 2u) || starts_kw(c, "switch", 6u)) {
        no_ctrl_before = false;
        break;
      }
      if (contains_cstr(c, "sp", 2u) && has_ident_word(c, str_c("sp"))) {
        no_ctrl_before = false;
        break;
      }
      if (c.n > 0u && c.p[0] == '}') {
        --pdepth;
        if (pdepth < 0) { no_ctrl_before = false; break; }
      }
      if (c.n > 0u && c.p[c.n - 1u] == '{') ++pdepth;
    }
    if (pdepth != 0) no_ctrl_before = false;
  }
  if (no_ctrl_before) {
    mode = 1;
  } else {
    int32_t sw_idx = -1;
    for (uint32_t i = 0u; i < recs.len; ++i) {
      if (match_switch_hex_state(recs[i].code)) { sw_idx = static_cast<int32_t>(i); break; }
    }
    if (sw_idx >= 0 && static_cast<uint32_t>(sw_idx) < first_sub) {
      int32_t case0_idx = -1;
      for (uint32_t i = static_cast<uint32_t>(sw_idx) + 1u; i < recs.len; ++i) {
        if (match_case0(recs[i].code)) { case0_idx = static_cast<int32_t>(i); break; }
      }
      if (case0_idx >= 0 && static_cast<uint32_t>(case0_idx) < first_sub) {
        uint32_t end_case0 = recs.len;
        for (uint32_t i = static_cast<uint32_t>(case0_idx) + 1u; i < recs.len; ++i) {
          if (match_case_or_default(recs[i].code)) { end_case0 = i; break; }
        }
        uint16_t case_indent = static_cast<uint16_t>(recs[static_cast<uint32_t>(case0_idx)].indent + 1u);
        bool all_in_case0 = true;
        for (uint32_t k = 0u; k < subs.len; ++k) {
          uint32_t si = subs[k].i;
          if (!(si > static_cast<uint32_t>(case0_idx) && si < end_case0 && recs[si].indent == case_indent)) {
            all_in_case0 = false;
            break;
          }
        }
        bool no_ctrl_in_case0 = all_in_case0;
        for (uint32_t k = static_cast<uint32_t>(case0_idx) + 1u; k < last_sub && no_ctrl_in_case0; ++k) {
          if (is_ctrl_or_label(recs[k].code)) no_ctrl_in_case0 = false;
        }
        bool no_reenter0 = true;
        for (uint32_t i = static_cast<uint32_t>(sw_idx) + 1u; i < recs.len; ++i) {
          if (has_hex_state_zero_assign(recs[i].code)) { no_reenter0 = false; break; }
        }
        if (no_ctrl_in_case0 && no_reenter0) mode = 2;
      }
    }
  }
  if (mode == 0) return false;

  int64_t main_d = 0;
  for (uint32_t k = 0u; k < subs.len; ++k) main_d += subs[k].c;

  int64_t cur_d = 0;
  bool has_fp_delta = false;
  int64_t fp_x29_delta = 0;
  for (uint32_t i = 0u; i < recs.len; ++i) {
    WorkRec& r = recs[i];
    if (i <= last_sub) {
      (*out_delta)[i] = cur_d;
      char sign = 0;
      int64_t c = 0;
      if (match_sp_adj(r.code, &sign, &c) && sign == '-') {
        cur_d += c;
        r.frame_adjust = 1u;
      } else if (contains_cstr(r.code, "sp", 2u)) {
        Str fn{};
        int64_t foff = 0;
        if (match_fp_def(r.code, &fn, &foff) && is_fp_reg_name(fn)) {
          has_fp_delta = true;
          fp_x29_delta = cur_d - foff;
        }
      }
      continue;
    }
    char sign = 0;
    int64_t c = 0;
    if (contains_cstr(r.code, "sp", 2u) && match_sp_adj(r.code, &sign, &c)) {
      if (sign != '+' || cur_d - c < 0) return false;
      bool tail_clean = is_clean_tail_epilogue(recs, i, body_indent, cur_d - c);
      if (!ends_with_return(recs, i) && !tail_clean) return false;
      (*out_delta)[i] = cur_d;
      cur_d -= c;
      r.frame_adjust = 1u;
      continue;
    }
    Str rreg{};
    if (contains_cstr(r.code, "sp", 2u) && match_sp_restore_reg_stmt(r.code, &rreg)) {
      if (!has_fp_delta || !is_fp_reg_name(rreg) || !ends_with_return(recs, i)) return false;
      (*out_delta)[i] = cur_d;
      cur_d = fp_x29_delta;
      r.frame_adjust = 1u;
      continue;
    }
    if (contains_cstr(r.code, "sp", 2u) && has_sp_mut_outside_deref(a, r.code)) {
      Str next_c = (i + 1u < recs.len) ? recs[i + 1u].code : Str{};
      Str stripped{}, sp_stmt{};
      uint32_t stmt_idx = 0u;
      bool consumed_next = false;
      if (!match_inline_sp_epilogue(a, r.code, next_c, cur_d, nullptr, &stripped, &stmt_idx, &sp_stmt, &consumed_next, out_oom)) return false;
      if (*out_oom) return false;
      if (out_inline_strips && !out_inline_strips->push(a, InlineSpStrip{i, stmt_idx, sp_stmt})) { *out_oom = true; return false; }
      r.code = stripped;
      if (consumed_next) {
        (*out_delta)[i] = cur_d;
        (*out_delta)[i + 1u] = cur_d;
        ++i;
        continue;
      }
    }
    if (contains_cstr(r.code, "sp", 2u) && !has_fp_delta) {
      Str fn{};
      int64_t foff = 0;
      if (match_fp_def(r.code, &fn, &foff) && is_fp_reg_name(fn)) {
        has_fp_delta = true;
        fp_x29_delta = cur_d - foff;
      }
    }
    (*out_delta)[i] = cur_d;
    if (has_return_stmt(r.code)) cur_d = main_d;
  }
  *out_main_d = main_d;
  return true;
}

static bool is_fp_full_restore(Str code, Str fp_name) {
  if (code.n < fp_name.n + 2u) return false;
  if (!bytes_eq(code.p, fp_name.p, fp_name.n)) return false;
  uint32_t p = fp_name.n;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (code.p[code.n - 1u] != ';') return false;
  for (uint32_t i = p; i + 1u < code.n; ++i) {
    if (code.p[i] == ';') return false;
  }
  return true;
}

static bool is_fp_save_before_def(Str code, Str fp_name) {
  // ^\*[^=]*=\s*${name};$|^local_sp_[0-9A-Fa-f]+\s*=\s*${name};$
  if (code.n < fp_name.n + 3u || code.p[code.n - 1u] != ';') return false;
  uint32_t end = code.n - 1u;
  if (end < fp_name.n || !bytes_eq(code.p + end - fp_name.n, fp_name.p, fp_name.n)) return false;
  uint32_t q = end - fp_name.n;
  while (q > 0u && is_ws(code.p[q - 1u])) --q;
  if (q == 0u || code.p[q - 1u] != '=') return false;
  uint32_t eq_pos = q - 1u;
  if (code.p[0] == '*') {
    for (uint32_t i = 1u; i < eq_pos; ++i) {
      if (code.p[i] == '=') return false;
    }
    return true;
  }
  if (starts_with_cstr(code, "local_sp_", 9u)) {
    uint32_t p = 9u;
    uint32_t hs = p;
    while (p < eq_pos && is_hex(code.p[p])) ++p;
    if (p == hs) return false;
    while (p < eq_pos && is_ws(code.p[p])) ++p;
    return p == eq_pos;
  }
  return false;
}

static bool rewrite_derefs_for_alias(VolatileArena& a, Str code, Str reg, Str base, int64_t base_off,
                                     Str* out_code, uint32_t* out_hits, bool* out_bad, bool* out_oom) {
  StrBuf sb{};
  uint32_t cursor = 0u;
  uint32_t hits = 0u;
  bool bad = false;
  for (uint32_t pos = 0u; pos < code.n; ) {
    DerefMatch dm{};
    if (match_deref_at(code, pos, reg, &dm)) {
      if (dm.has_amp || type_width_of(dm.type) == 0u) { bad = true; break; }
      Str before{code.p, dm.start};
      Str after{code.p + dm.end, code.n - dm.end};
      if (has_compound_after(after) || has_inc_before(before) || dm.off < 0) { bad = true; break; }
      if (!sb.push_str(a, Str{code.p + cursor, dm.start - cursor})) { *out_oom = true; return false; }
      Str repl = format_deref(a, dm.type, base, base_off + dm.off);
      if (repl.empty()) { *out_oom = true; return false; }
      if (!sb.push_str(a, repl)) { *out_oom = true; return false; }
      ++hits;
      cursor = dm.end;
      pos = dm.end;
    } else {
      ++pos;
    }
  }
  *out_bad = bad;
  *out_hits = hits;
  if (bad || hits == 0u) {
    *out_code = code;
    return true;
  }
  if (!sb.push_str(a, Str{code.p + cursor, code.n - cursor})) { *out_oom = true; return false; }
  *out_code = sb.view();
  return true;
}

static bool is_loop_header_code(Str code) {
  Str tr = str_trim(code);
  if (tr.n >= 5u && bytes_eq(tr.p, "while", 5u) && (tr.n == 5u || is_ws(tr.p[5]) || tr.p[5] == '(')) return true;
  if (tr.n >= 3u && bytes_eq(tr.p, "for", 3u) && (tr.n == 3u || is_ws(tr.p[3]) || tr.p[3] == '(')) return true;
  if (tr.n >= 2u && bytes_eq(tr.p, "do", 2u) && (tr.n == 2u || is_ws(tr.p[2]) || tr.p[2] == '{')) return true;
  return false;
}

// Pre-scan a loop header + body (up to matching closing `}` at loop_ind) to see if `var`
// is mutated (`=`, `+=`, `-=`, `*=`, `++`, `--`, etc.) anywhere in the loop.
static bool loop_body_mutates_var(const AVec<WorkRec>& recs, uint32_t loop_idx, Str var) {
  const WorkRec& hdr = recs[loop_idx];
  if (contains_substr(hdr.code, var) && (is_def_re(hdr.code, var) || has_mut_re(hdr.code, var))) {
    return true;
  }
  const uint16_t loop_ind = hdr.indent;
  for (uint32_t k = loop_idx + 1u; k < recs.len; ++k) {
    const WorkRec& x = recs[k];
    if (x.removed) continue;
    if (x.indent < loop_ind) break;
    if (x.indent == loop_ind) {
      if (x.code.n > 0u && x.code.p[0] == '}') {
        if (contains_substr(x.code, var) && (is_def_re(x.code, var) || has_mut_re(x.code, var))) {
          return true;
        }
      }
      break;
    }
    if (contains_substr(x.code, var) && (is_def_re(x.code, var) || has_mut_re(x.code, var))) {
      return true;
    }
  }
  return false;
}

static bool resolve_local_frame_aliases(VolatileArena& a, AVec<WorkRec>& recs, const FpInfo& fp_x29,
                                        const AVec<int64_t>& delta, uint32_t body_indent, bool* out_oom) {
  auto is_decl = [&](const WorkRec& r) { return r.is_decl_flag != 0u && r.indent == body_indent; };
  struct PendingEdit { uint32_t idx; Str new_code; };
  AVec<PendingEdit> edits{};
  AVec<PendingEdit> partial_edits{};

  for (uint32_t i = 0u; i < recs.len; ++i) {
    WorkRec& r = recs[i];
    if (r.removed || is_decl(r) || r.frame_adjust) continue;
    if (!contains_cstr(r.code, "=", 1u)) continue;
    if (!fp_x29.valid && !contains_cstr(r.code, "sp", 2u)) continue;
    Str reg{}, base{};
    int64_t base_off = 0;
    if (!match_reg_eq_base_chain(r.code, fp_x29.valid, &reg, &base, &base_off)) continue;
    if (reg.eq_c("sp") || (fp_x29.valid && reg.eq_c("x29"))) continue;

    bool ok = true;
    bool killed = false;
    bool allow_partial = true;
    uint32_t end_idx = recs.len;
    edits.len = 0u;
    partial_edits.len = 0u;
    bool is_sp_base = base.eq_c("sp");

    for (uint32_t j = i + 1u; j < recs.len; ++j) {
      WorkRec& x = recs[j];
      if (x.removed) continue;
      if (x.indent < r.indent) { end_idx = j; break; }
      if (x.frame_adjust || is_def_re(x.code, base)) {
        allow_partial = false;
        if (x.indent == r.indent && !has_ident_word(x.code, reg)) { end_idx = j; break; }
        ok = false;
        break;
      }
      if (is_unstructured(x.code)) { allow_partial = false; ok = false; break; }
      if (is_loop_header_code(x.code) && loop_body_mutates_var(recs, j, reg)) {
        allow_partial = false;
        ok = false;
        break;
      }
      if (is_sp_base && delta[j] != delta[i]) { allow_partial = false; }
      if (x.indent == r.indent && is_return_prefix(x.code)) {
        if (!has_ident_word(x.code, reg)) { killed = true; break; }
        Str rewritten{};
        uint32_t hit_count = 0u;
        bool bad_deref = false;
        if (!rewrite_derefs_for_alias(a, x.code, reg, base, base_off, &rewritten, &hit_count, &bad_deref, out_oom)) {
          return false;
        }
        if (hit_count > 0u && !bad_deref && allow_partial) {
          if (!partial_edits.push(a, PendingEdit{j, rewritten})) { *out_oom = true; return false; }
        }
        if (bad_deref || has_ident_word(rewritten, reg)) { ok = false; break; }
        if (hit_count > 0u) {
          if (!edits.push(a, PendingEdit{j, rewritten})) { *out_oom = true; return false; }
        }
        killed = true;
        break;
      }
      if (x.indent == r.indent &&
          ((starts_with_cstr(x.code, "break", 5u) && (x.code.n == 5u || !is_ident_char(x.code.p[5]))) ||
           (starts_with_cstr(x.code, "continue", 8u) && (x.code.n == 8u || !is_ident_char(x.code.p[8]))))) {
        ok = false;
        break;
      }
      if (!contains_substr(x.code, reg) || !has_ident_word(x.code, reg)) continue;

      Str rewritten{};
      uint32_t hit_count = 0u;
      bool bad_deref = false;
      if (!rewrite_derefs_for_alias(a, x.code, reg, base, base_off, &rewritten, &hit_count, &bad_deref, out_oom)) {
        return false;
      }
      if (bad_deref) { allow_partial = false; ok = false; break; }

      if (is_def_re(rewritten, reg)) {
        uint32_t eq_at = 0u;
        while (eq_at < rewritten.n && rewritten.p[eq_at] != '=') ++eq_at;
        Str rhs{rewritten.p + eq_at + 1u, rewritten.n - eq_at - 1u};
        if (hit_count > 0u && allow_partial && x.indent == r.indent) {
          if (!partial_edits.push(a, PendingEdit{j, rewritten})) { *out_oom = true; return false; }
        }
        allow_partial = false;
        if (has_ident_word(rhs, reg)) { ok = false; break; }
        if (x.indent == r.indent) {
          if (hit_count > 0u) {
            if (!edits.push(a, PendingEdit{j, rewritten})) { *out_oom = true; return false; }
          }
          killed = true;
          break;
        }
        if (hit_count == 0u && edits.len > 0u &&
            is_reg_dead_after_in_block(recs, j, reg, r.indent, body_indent, static_cast<int32_t>(i))) {
          killed = true;
          break;
        }
        ok = false;
        break;
      }
      if (hit_count > 0u && allow_partial) {
        if (!partial_edits.push(a, PendingEdit{j, rewritten})) { *out_oom = true; return false; }
      }
      if (has_ident_word(rewritten, reg)) {
        // Alias still used (e.g. passed to a call): cannot kill `r`, but keep folding
        // constant-offset derefs on `reg` while `reg` is not mutated.
        ok = false;
        if (has_mut_re(rewritten, reg)) { allow_partial = false; break; }
        continue;
      }
      if (hit_count > 0u) {
        if (!edits.push(a, PendingEdit{j, rewritten})) { *out_oom = true; return false; }
      }
    }

    if (ok && !killed && edits.len > 0u) {
      bool read_earlier = false;
      if (r.indent > body_indent) {
        for (int32_t k = static_cast<int32_t>(i) - 1; k >= 0; --k) {
          const WorkRec& prev = recs[static_cast<uint32_t>(k)];
          if (prev.removed) continue;
          if (prev.indent < r.indent) break;
          if (has_ident_word(prev.code, reg)) { read_earlier = true; break; }
        }
      }
      if (!read_earlier && !is_reg_live_after_work(recs, end_idx, reg)) {
        killed = true;
      }
    }

    if (ok && killed && edits.len > 0u) {
      for (uint32_t e = 0u; e < edits.len; ++e) {
        recs[edits[e].idx].code = edits[e].new_code;
      }
      r.folded_removed = 1u;
      r.removed = 1u;
    } else if (partial_edits.len > 0u) {
      // Partial-deref folding: rewrite constant-offset derefs while keeping `r` alive.
      for (uint32_t e = 0u; e < partial_edits.len; ++e) {
        recs[partial_edits[e].idx].code = partial_edits[e].new_code;
      }
    }
  }
  return true;
}

// --- rewriteTypedDynamicAccesses helpers ---
struct ScaledMatch {
  uint32_t start;
  uint32_t end;
  bool     has_amp;
  Str      type;
  uint64_t off_val;
  Str      raw_idx;
  uint64_t mul_const;
};

static bool match_scaled_at(Str code, uint32_t pos, Str ptr_name, uint32_t shift, uint32_t w, ScaledMatch* out) {
  uint32_t n = code.n;
  uint32_t p = pos;
  bool has_amp = false;
  if (p < n && code.p[p] == '&') {
    has_amp = true;
    ++p;
    while (p < n && is_ws(code.p[p])) ++p;
  }
  if (p + 2u >= n || code.p[p] != '*' || code.p[p + 1u] != '(') return false;
  p += 2u;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || !is_ident_start(code.p[p])) return false;
  uint32_t ts = p;
  while (p < n && is_ident_char(code.p[p])) ++p;
  Str type{code.p + ts, p - ts};
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != '*') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != ')') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != '(') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p + 11u > n || !bytes_eq(code.p + p, "(uintptr_t)", 11u)) return false;
  p += 11u;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != '(') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  // (?:\(\s*)*
  while (p < n && code.p[p] == '(') {
    uint32_t save = p;
    if (p + 11u <= n && bytes_eq(code.p + p, "(uintptr_t)", 11u)) {
      p = save;
      break;
    }
    ++p;
    while (p < n && is_ws(code.p[p])) ++p;
  }
  // (?:\(uintptr_t\)\s*\(\s*)?
  if (p + 11u <= n && bytes_eq(code.p + p, "(uintptr_t)", 11u)) {
    p += 11u;
    while (p < n && is_ws(code.p[p])) ++p;
    if (p >= n || code.p[p] != '(') return false;
    ++p;
    while (p < n && is_ws(code.p[p])) ++p;
  }
  // ptr_name
  if (p + ptr_name.n > n || !bytes_eq(code.p + p, ptr_name.p, ptr_name.n)) return false;
  p += ptr_name.n;
  if (p < n && is_ident_char(code.p[p])) return false;
  // (?:\s*\+\s*(\d+))?
  uint64_t off_val = 0u;
  {
    uint32_t save = p;
    while (p < n && is_ws(code.p[p])) ++p;
    if (p < n && code.p[p] == '+') {
      ++p;
      while (p < n && is_ws(code.p[p])) ++p;
      uint32_t ds = p;
      while (p < n && is_digit(code.p[p])) ++p;
      if (p > ds && parse_dec_u64(Str{code.p + ds, p - ds}, &off_val)) {
        // ok
      } else {
        p = save;
        off_val = 0u;
      }
    } else {
      p = save;
    }
  }
  // (?:\s*\))*\s*\)\s*\+\s*\(?\s*
  // Notice: at least one `)` must appear before `+`
  uint32_t close_cnt = 0u;
  for (;;) {
    uint32_t save = p;
    while (p < n && is_ws(code.p[p])) ++p;
    if (p < n && code.p[p] == ')') {
      ++p;
      ++close_cnt;
    } else {
      p = save;
      break;
    }
  }
  if (close_cnt == 0u) return false;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != '+') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  bool had_inner_open = false;
  if (p < n && code.p[p] == '(') {
    // Could be optional `(` around scaled expr OR a cast `(uint64_t)...`
    // Try treating as optional `(` first only if it's NOT a cast, or backtrack.
    // Easier: try both with and without consuming `(`.
    uint32_t save = p;
    ++p;
    while (p < n && is_ws(code.p[p])) ++p;
    // Check if `(type)` starts here: if `save` itself starts a cast_ident, don't consume as outer `(`
    Str dummy{};
    uint32_t test_p = save;
    bool is_cast = parse_cast_ident(code, &test_p, &dummy);
    if (is_cast) {
      p = save;
    } else {
      had_inner_open = true;
    }
  }

  Str raw_idx{};
  uint64_t mul_const = w;
  bool matched_idx = false;

  // Alt 1 & 2: cast_ident << shift | cast_ident * digits
  {
    uint32_t q = p;
    Str ci{};
    if (parse_cast_ident(code, &q, &ci)) {
      while (q < n && is_ws(code.p[q])) ++q;
      // B7-003 (test_frame_offset_grouping): base + a << 2 shifts
      // the whole address. Only base + (a << 2) scales the offset.
      if (had_inner_open && q + 2u <= n && code.p[q] == '<' && code.p[q + 1u] == '<') {
        q += 2u;
        while (q < n && is_ws(code.p[q])) ++q;
        uint32_t ds = q;
        while (q < n && is_digit(code.p[q])) ++q;
        uint64_t sv = 0u;
        if (q > ds && parse_dec_u64(Str{code.p + ds, q - ds}, &sv) && sv == shift) {
          while (q < n && (code.p[q] == 'u' || code.p[q] == 'U' || code.p[q] == 'l' || code.p[q] == 'L')) ++q;
          raw_idx = ci;
          mul_const = w;
          p = q;
          matched_idx = true;
        }
      } else if (q < n && code.p[q] == '*') {
        ++q;
        while (q < n && is_ws(code.p[q])) ++q;
        uint32_t ds = q;
        while (q < n && is_digit(code.p[q])) ++q;
        uint64_t mv = 0u;
        if (q > ds && parse_dec_u64(Str{code.p + ds, q - ds}, &mv)) {
          while (q < n && (code.p[q] == 'u' || code.p[q] == 'U' || code.p[q] == 'l' || code.p[q] == 'L')) ++q;
          raw_idx = ci;
          mul_const = mv;
          p = q;
          matched_idx = true;
        }
      }
    }
  }
  // Alt 3: digits * cast_ident
  if (!matched_idx) {
    uint32_t q = p;
    uint32_t ds = q;
    while (q < n && is_digit(code.p[q])) ++q;
    uint64_t mv = 0u;
    if (q > ds && parse_dec_u64(Str{code.p + ds, q - ds}, &mv)) {
      while (q < n && (code.p[q] == 'u' || code.p[q] == 'U' || code.p[q] == 'l' || code.p[q] == 'L')) ++q;
      while (q < n && is_ws(code.p[q])) ++q;
      if (q < n && code.p[q] == '*') {
        ++q;
        while (q < n && is_ws(code.p[q])) ++q;
        Str ci{};
        if (parse_cast_ident(code, &q, &ci)) {
          raw_idx = ci;
          mul_const = mv;
          p = q;
          matched_idx = true;
        }
      }
    }
  }
  if (!matched_idx) return false;

  while (p < n && is_ws(code.p[p])) ++p;
  if (had_inner_open) {
    if (p >= n || code.p[p] != ')') return false;
    ++p;
    while (p < n && is_ws(code.p[p])) ++p;
  } else if (p < n && code.p[p] == ')') {
    // Check if there is ANOTHER ')' after this one (since regex had `\)?\s*\)`)
    uint32_t q = p + 1u;
    while (q < n && is_ws(code.p[q])) ++q;
    if (q < n && code.p[q] == ')') {
      p = q;
    }
  }
  if (p >= n || code.p[p] != ')') return false;
  ++p;

  out->start = pos;
  out->end = p;
  out->has_amp = has_amp;
  out->type = type;
  out->off_val = off_val;
  out->raw_idx = raw_idx;
  out->mul_const = mul_const;
  return true;
}

static Str format_scaled_idx(VolatileArena& a, uint64_t base_off, Str raw_idx, uint64_t scale) {
  Str clean = strip_u64_casts(raw_idx);
  StrBuf sb{};
  if (!sb.push_str(a, clean)) return {nullptr, 0u};
  if (scale > 1u) {
    if (!sb.push_c(a, " * ")) return {nullptr, 0u};
    Str sc = format_i64_dec(a, static_cast<int64_t>(scale));
    if (sc.empty() || !sb.push_str(a, sc)) return {nullptr, 0u};
  }
  if (base_off != 0u) {
    if (!sb.push_c(a, " + ")) return {nullptr, 0u};
    Str bo = format_i64_dec(a, static_cast<int64_t>(base_off));
    if (bo.empty() || !sb.push_str(a, bo)) return {nullptr, 0u};
  }
  return sb.view();
}

static bool split_top_plus(VolatileArena& a, Str expr, AVec<Str>* out_terms, bool* out_oom) {
  out_terms->len = 0u;
  int32_t depth = 0;
  uint32_t start = 0u;
  for (uint32_t i = 0u; i < expr.n; ++i) {
    char ch = expr.p[i];
    if (ch == '(' || ch == '[') ++depth;
    else if (ch == ')' || ch == ']') {
      if (depth == 0) return false;
      --depth;
    } else if (depth == 0 && (ch == '<' || ch == '>')) {
      // B7-003: the general matcher must also leave base + a << 2
      // intact. See test_frame_offset_grouping.
      return false;
    } else if (ch == '+' && depth == 0) {
      Str part = str_trim(Str{expr.p + start, i - start});
      if (part.empty()) return false;
      if (!out_terms->push(a, part)) { *out_oom = true; return false; }
      start = i + 1u;
    }
  }
  if (depth != 0) return false;
  Str tail = str_trim(Str{expr.p + start, expr.n - start});
  if (tail.empty()) return false;
  if (!out_terms->push(a, tail)) { *out_oom = true; return false; }
  return true;
}

static bool parse_num_with_suffix(Str t, int64_t* out_v) {
  uint32_t n = t.n;
  while (n > 0u && (t.p[n - 1u] == 'u' || t.p[n - 1u] == 'U' || t.p[n - 1u] == 'l' || t.p[n - 1u] == 'L')) --n;
  if (n == 0u) return false;
  return parse_frame_num(Str{t.p, n}, out_v);
}

static bool divide_scaled_term(VolatileArena& a, Str raw_term, uint32_t w, uint32_t shift,
                               Str* out_str, bool* out_empty_zero, bool* out_oom) {
  *out_empty_zero = false;
  Str t = strip_outer_parens(raw_term);
  int64_t cv = 0;
  if (parse_num_with_suffix(t, &cv)) {
    if (cv >= 0 && (cv % static_cast<int64_t>(w)) == 0) {
      if (cv == 0) { *out_empty_zero = true; *out_str = {nullptr, 0u}; return true; }
      *out_str = format_i64_dec(a, cv / static_cast<int64_t>(w));
      if (out_str->empty()) { *out_oom = true; return false; }
      return true;
    }
    return false;
  }
  int32_t depth = 0;
  int32_t shift_at = -1;
  int32_t mul_at = -1;
  for (uint32_t i = 0u; i < t.n; ++i) {
    char ch = t.p[i];
    if (ch == '(' || ch == '[') ++depth;
    else if (ch == ')' || ch == ']') --depth;
    else if (depth == 0) {
      if (ch == '<' && i + 1u < t.n && t.p[i + 1u] == '<') { shift_at = static_cast<int32_t>(i); ++i; }
      else if (ch == '*') { mul_at = static_cast<int32_t>(i); }
    }
  }
  // B7-003 (test_frame_offset_grouping): for 8 * a - b or a | b << 2
  // the operator scales only part of the offset. Require one complete
  // index operand, as in the direct matcher, or keep the byte address.
  auto is_index = [](Str operand) {
    uint32_t end = 0u;
    Str index{};
    return parse_cast_ident(operand, &end, &index) && end == operand.n;
  };
  if (shift_at > 0) {
    Str lhs = str_trim(Str{t.p, static_cast<uint32_t>(shift_at)});
    Str rhs = str_trim(Str{t.p + shift_at + 2, t.n - static_cast<uint32_t>(shift_at) - 2u});
    uint32_t rn = rhs.n;
    while (rn > 0u && (rhs.p[rn - 1u] == 'u' || rhs.p[rn - 1u] == 'U' || rhs.p[rn - 1u] == 'l' || rhs.p[rn - 1u] == 'L')) --rn;
    uint64_t kv = 0u;
    if (!parse_dec_u64(Str{rhs.p, rn}, &kv) || kv < shift) return false;
    if (!is_index(lhs)) return false;
    Str clean = strip_u64_casts(lhs);
    if (kv == shift) { *out_str = clean; return true; }
    StrBuf sb{};
    if (!sb.push_ch(a, '(') || !sb.push_str(a, clean) || !sb.push_c(a, " << ")) { *out_oom = true; return false; }
    Str d = format_i64_dec(a, static_cast<int64_t>(kv - shift));
    if (d.empty() || !sb.push_str(a, d) || !sb.push_ch(a, ')')) { *out_oom = true; return false; }
    *out_str = sb.view();
    return true;
  }
  if (mul_at > 0) {
    Str lhs = str_trim(Str{t.p, static_cast<uint32_t>(mul_at)});
    Str rhs = str_trim(Str{t.p + mul_at + 1, t.n - static_cast<uint32_t>(mul_at) - 1u});
    int64_t c = 0;
    if (parse_num_with_suffix(rhs, &c) && c >= static_cast<int64_t>(w) && (c % static_cast<int64_t>(w)) == 0) {
      if (!is_index(lhs)) return false;
      Str clean = strip_u64_casts(lhs);
      if (c == static_cast<int64_t>(w)) { *out_str = clean; return true; }
      StrBuf sb{};
      if (!sb.push_str(a, clean) || !sb.push_c(a, " * ")) { *out_oom = true; return false; }
      Str q = format_i64_dec(a, c / static_cast<int64_t>(w));
      if (q.empty() || !sb.push_str(a, q)) { *out_oom = true; return false; }
      *out_str = sb.view();
      return true;
    }
    if (parse_num_with_suffix(lhs, &c) && c >= static_cast<int64_t>(w) && (c % static_cast<int64_t>(w)) == 0) {
      if (!is_index(rhs)) return false;
      Str clean = strip_u64_casts(rhs);
      if (c == static_cast<int64_t>(w)) { *out_str = clean; return true; }
      StrBuf sb{};
      if (!sb.push_str(a, clean) || !sb.push_c(a, " * ")) { *out_oom = true; return false; }
      Str q = format_i64_dec(a, c / static_cast<int64_t>(w));
      if (q.empty() || !sb.push_str(a, q)) { *out_oom = true; return false; }
      *out_str = sb.view();
      return true;
    }
  }
  return false;
}

static bool match_base_ptr_term(Str t, Str buf_name, uint64_t* out_off) {
  // ^\(uintptr_t\)\s*\(?\s*${bufName}(?:\s*\+\s*(\d+))?\s*\)?$
  uint32_t n = t.n;
  if (n < 11u || !bytes_eq(t.p, "(uintptr_t)", 11u)) return false;
  uint32_t p = 11u;
  while (p < n && is_ws(t.p[p])) ++p;
  if (p < n && t.p[p] == '(') {
    ++p;
    while (p < n && is_ws(t.p[p])) ++p;
  }
  if (p + buf_name.n > n || !bytes_eq(t.p + p, buf_name.p, buf_name.n)) return false;
  p += buf_name.n;
  if (p < n && is_ident_char(t.p[p])) return false;
  uint64_t off = 0u;
  while (p < n && is_ws(t.p[p])) ++p;
  if (p < n && t.p[p] == '+') {
    ++p;
    while (p < n && is_ws(t.p[p])) ++p;
    uint32_t ds = p;
    while (p < n && is_digit(t.p[p])) ++p;
    if (p == ds || !parse_dec_u64(Str{t.p + ds, p - ds}, &off)) return false;
    while (p < n && is_ws(t.p[p])) ++p;
  }
  if (p < n && t.p[p] == ')') ++p;
  if (p != n) return false;
  *out_off = off;
  return true;
}

static bool match_alias_assign_buf(Str code, Str buf_name, Str* out_reg, uint64_t* out_off) {
  // ^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\(uintptr_t\)\s*\(\s*${bufName}(?:\s*\+\s*(\d+))?\s*\);$
  uint32_t n = code.n;
  if (n == 0u || !is_ident_start(code.p[0])) return false;
  uint32_t p = 0u;
  while (p < n && is_ident_char(code.p[p])) ++p;
  Str reg{code.p, p};
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != '=') return false;
  ++p;
  if (p < n && code.p[p] == '=') return false;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p + 11u > n || !bytes_eq(code.p + p, "(uintptr_t)", 11u)) return false;
  p += 11u;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != '(') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p + buf_name.n > n || !bytes_eq(code.p + p, buf_name.p, buf_name.n)) return false;
  p += buf_name.n;
  if (p < n && is_ident_char(code.p[p])) return false;
  uint64_t off = 0u;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p < n && code.p[p] == '+') {
    ++p;
    while (p < n && is_ws(code.p[p])) ++p;
    uint32_t ds = p;
    while (p < n && is_digit(code.p[p])) ++p;
    if (p == ds || !parse_dec_u64(Str{code.p + ds, p - ds}, &off)) return false;
    while (p < n && is_ws(code.p[p])) ++p;
  }
  if (p + 2u != n || code.p[p] != ')' || code.p[p + 1u] != ';') return false;
  *out_reg = reg;
  *out_off = off;
  return true;
}

static bool match_simple_var_deref_at(Str code, uint32_t pos, Str reg,
                                      bool* out_amp, Str* out_type, Str* out_idx_var, uint32_t* out_end) {
  // (&\\s*)?\\*\\(\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*\\*\\s*\\)\\s*\\(\\s*\\(uintptr_t\\)\\s*\\(\\s*${reg}\\s*\\)\\s*\\+\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*\\)
  uint32_t n = code.n;
  uint32_t p = pos;
  bool amp = false;
  if (p < n && code.p[p] == '&') {
    amp = true;
    ++p;
    while (p < n && is_ws(code.p[p])) ++p;
  }
  if (p + 2u >= n || code.p[p] != '*' || code.p[p + 1u] != '(') return false;
  p += 2u;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || !is_ident_start(code.p[p])) return false;
  uint32_t ts = p;
  while (p < n && is_ident_char(code.p[p])) ++p;
  Str type{code.p + ts, p - ts};
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != '*') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != ')') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != '(') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p + 11u > n || !bytes_eq(code.p + p, "(uintptr_t)", 11u)) return false;
  p += 11u;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != '(') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p + reg.n > n || !bytes_eq(code.p + p, reg.p, reg.n)) return false;
  p += reg.n;
  if (p < n && is_ident_char(code.p[p])) return false;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != ')') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != '+') return false;
  ++p;
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || !is_ident_start(code.p[p])) return false;
  uint32_t is = p;
  while (p < n && is_ident_char(code.p[p])) ++p;
  Str iv{code.p + is, p - is};
  while (p < n && is_ws(code.p[p])) ++p;
  if (p >= n || code.p[p] != ')') return false;
  ++p;
  *out_amp = amp;
  *out_type = type;
  *out_idx_var = iv;
  *out_end = p;
  return true;
}

static Str strip_one_leading_paren_group(Str s) {
  if (s.n < 3u || s.p[0] != '(') return s;
  uint32_t p = 1u;
  while (p < s.n && s.p[p] != '(' && s.p[p] != ')') ++p;
  if (p >= s.n || s.p[p] != ')') return s;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  return Str{s.p + p, s.n - p};
}

static bool match_preshifted_rhs(Str rhs, uint32_t shift, uint32_t w,
                                 const AVec<WorkRec>& recs, uint32_t k, uint16_t stop_indent,
                                 Str* out_src_var, uint64_t* out_scale) {
  Str t = str_trim(rhs);
  // Skip leading (?:\([^()]*\)\s*)*
  for (;;) {
    uint32_t save = 0u;
    if (t.n >= 2u && t.p[0] == '(') {
      uint32_t p = 1u;
      while (p < t.n && t.p[p] != '(' && t.p[p] != ')') ++p;
      if (p < t.n && t.p[p] == ')') {
        uint32_t q = p + 1u;
        while (q < t.n && is_ws(t.p[q])) ++q;
        if (q < t.n) {
          t = Str{t.p + q, t.n - q};
          continue;
        }
      }
    }
    (void)save;
    break;
  }
  bool had_open = false;
  if (t.n >= 2u && t.p[0] == '(') {
    // Only strip outer `(` if matching `)` is at end and not a cast prefix
    uint32_t test_p = 0u;
    Str dummy{};
    if (!parse_cast_ident(t, &test_p, &dummy)) {
      if (t.p[t.n - 1u] == ')') {
        t = str_trim(Str{t.p + 1u, t.n - 2u});
        had_open = true;
      }
    }
  }
  (void)had_open;
  uint32_t p = 0u;
  Str ci{};
  if (!parse_cast_ident(t, &p, &ci)) return false;
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p + 2u <= t.n && t.p[p] == '<' && t.p[p + 1u] == '<') {
    p += 2u;
    while (p < t.n && is_ws(t.p[p])) ++p;
    uint32_t ds = p;
    while (p < t.n && is_digit(t.p[p])) ++p;
    uint64_t sv = 0u;
    if (p == ds || !parse_dec_u64(Str{t.p + ds, p - ds}, &sv) || sv != shift) return false;
    while (p < t.n && (t.p[p] == 'u' || t.p[p] == 'U' || t.p[p] == 'l' || t.p[p] == 'L')) ++p;
    while (p < t.n && is_ws(t.p[p])) ++p;
    if (p != t.n) return false;
    *out_src_var = strip_u64_casts(ci);
    *out_scale = 1u;
    return true;
  }
  if (p < t.n && t.p[p] == '*') {
    ++p;
    while (p < t.n && is_ws(t.p[p])) ++p;
    // digits or ident
    if (p < t.n && is_digit(t.p[p])) {
      uint32_t ds = p;
      while (p < t.n && is_digit(t.p[p])) ++p;
      uint64_t mv = 0u;
      if (!parse_dec_u64(Str{t.p + ds, p - ds}, &mv)) return false;
      while (p < t.n && (t.p[p] == 'u' || t.p[p] == 'U' || t.p[p] == 'l' || t.p[p] == 'L')) ++p;
      while (p < t.n && is_ws(t.p[p])) ++p;
      if (p != t.n) return false;
      if (mv < w || (mv % w) != 0u) return false;
      *out_src_var = strip_u64_casts(ci);
      *out_scale = mv / w;
      return true;
    }
    if (p < t.n && is_ident_start(t.p[p])) {
      uint32_t is = p;
      while (p < t.n && is_ident_char(t.p[p])) ++p;
      Str cname{t.p + is, p - is};
      while (p < t.n && is_ws(t.p[p])) ++p;
      if (p != t.n) return false;
      uint32_t csz = 0u;
      if (!resolve_const_size(cname, recs, k, stop_indent, &csz)) return false;
      if (csz < w || (csz % w) != 0u) return false;
      *out_src_var = strip_u64_casts(ci);
      *out_scale = csz / w;
      return true;
    }
  }
  return false;
}

static bool rewrite_typed_dynamic_accesses(VolatileArena& a, AVec<WorkRec>& recs, Str buf_name,
                                           const TypedInfo& typed, uint32_t body_indent, bool* out_oom) {
  uint32_t w = typed.w;
  uint32_t shift = (w == 2u) ? 1u : (w == 4u) ? 2u : (w == 8u) ? 3u : (w == 16u) ? 4u : 0u;
  if (shift == 0u) return true;

  auto is_compat = [&](Str ty) {
    if (type_width_of(ty) != w) return false;
    return is_float_type(ty) == is_float_type(typed.elem_type);
  };
  auto same_elem = [&](Str ty) {
    return ty.eq(typed.elem_type) || (ty.eq_c("uint64_t") && typed.elem_type.eq_c("uint64"));
  };

  auto build_elem_repl = [&](Str type, Str idx_str, bool is_store) -> Str {
    StrBuf sb{};
    if (!is_store && !same_elem(type)) {
      if (!sb.push_c(a, "((") || !sb.push_str(a, type) || !sb.push_ch(a, ')')) return {nullptr, 0u};
    }
    if (!sb.push_str(a, buf_name) || !sb.push_ch(a, '[') || !sb.push_str(a, idx_str) || !sb.push_ch(a, ']')) {
      return {nullptr, 0u};
    }
    if (!is_store && !same_elem(type)) {
      if (!sb.push_ch(a, ')')) return {nullptr, 0u};
    }
    return sb.view();
  };

  auto rewrite_general_direct = [&](Str code, Str* out_code) -> bool {
    StrBuf sb{};
    uint32_t cursor = 0u;
    uint32_t n = code.n;
    AVec<Str> flat{};
    AVec<Str> queue{};
    AVec<Str> parts{};
    AVec<Str> idx_parts{};

    for (uint32_t pos = 0u; pos < n; ) {
      uint32_t p = pos;
      bool amp = false;
      if (code.p[p] == '&') {
        amp = true;
        ++p;
        while (p < n && is_ws(code.p[p])) ++p;
      }
      if (p + 2u >= n || code.p[p] != '*' || code.p[p + 1u] != '(') { ++pos; continue; }
      p += 2u;
      while (p < n && is_ws(code.p[p])) ++p;
      if (p >= n || !is_ident_start(code.p[p])) { ++pos; continue; }
      uint32_t ts = p;
      while (p < n && is_ident_char(code.p[p])) ++p;
      Str type{code.p + ts, p - ts};
      while (p < n && is_ws(code.p[p])) ++p;
      if (p >= n || code.p[p] != '*') { ++pos; continue; }
      ++p;
      while (p < n && is_ws(code.p[p])) ++p;
      if (p >= n || code.p[p] != ')') { ++pos; continue; }
      ++p;
      while (p < n && is_ws(code.p[p])) ++p;
      if (p >= n || code.p[p] != '(') { ++pos; continue; }
      if (amp || !is_compat(type)) { pos = p + 1u; continue; }
      uint32_t open_idx = p;
      int32_t depth = 1;
      int32_t close_idx = -1;
      for (uint32_t k = open_idx + 1u; k < n; ++k) {
        if (code.p[k] == '(') ++depth;
        else if (code.p[k] == ')') {
          --depth;
          if (depth == 0) { close_idx = static_cast<int32_t>(k); break; }
        }
      }
      if (close_idx < 0) { ++pos; continue; }
      Str before{code.p, pos};
      Str after{code.p + close_idx + 1, n - static_cast<uint32_t>(close_idx) - 1u};
      if (has_compound_after(after) || has_inc_before(before)) { ++pos; continue; }
      Str inner{code.p + open_idx + 1u, static_cast<uint32_t>(close_idx) - open_idx - 1u};
      if (!contains_substr(inner, buf_name) || !contains_cstr(inner, "(uintptr_t)", 11u)) { ++pos; continue; }

      flat.len = 0u;
      queue.len = 0u;
      if (!queue.push(a, inner)) { *out_oom = true; return false; }
      uint32_t qhead = 0u;
      bool ok_split = true;
      while (qhead < queue.len && ok_split) {
        Str cur = strip_outer_parens(queue[qhead++]);
        if (!split_top_plus(a, cur, &parts, out_oom)) {
          if (*out_oom) return false;
          ok_split = false;
          break;
        }
        if (parts.len == 1u) {
          if (!flat.push(a, parts[0])) { *out_oom = true; return false; }
        } else {
          Str p0 = strip_outer_parens(parts[0]);
          if (contains_substr(p0, buf_name) && contains_cstr(p0, "(uintptr_t)", 11u) && contains_cstr(p0, "+", 1u)) {
            // Unshift p0 and parts[1..]: rebuild small queue from remaining
            AVec<Str> nq{};
            if (!nq.push(a, p0)) { *out_oom = true; return false; }
            for (uint32_t pi = 1u; pi < parts.len; ++pi) {
              if (!nq.push(a, parts[pi])) { *out_oom = true; return false; }
            }
            for (uint32_t qi = qhead; qi < queue.len; ++qi) {
              if (!nq.push(a, queue[qi])) { *out_oom = true; return false; }
            }
            queue = nq;
            qhead = 0u;
          } else {
            for (uint32_t pi = 0u; pi < parts.len; ++pi) {
              if (!flat.push(a, parts[pi])) { *out_oom = true; return false; }
            }
          }
        }
      }
      if (!ok_split || flat.len < 2u) { ++pos; continue; }
      uint64_t base_off = 0u;
      if (!match_base_ptr_term(strip_outer_parens(flat[0]), buf_name, &base_off)) { ++pos; continue; }
      idx_parts.len = 0u;
      bool all_div = true;
      for (uint32_t ti = 1u; ti < flat.len; ++ti) {
        Str d{};
        bool is_zero = false;
        if (!divide_scaled_term(a, flat[ti], w, shift, &d, &is_zero, out_oom)) {
          if (*out_oom) return false;
          all_div = false;
          break;
        }
        if (!is_zero && !d.empty()) {
          if (!idx_parts.push(a, d)) { *out_oom = true; return false; }
        }
      }
      if (!all_div || idx_parts.len == 0u) { ++pos; continue; }
      if (base_off != 0u) {
        Str bo = format_i64_dec(a, static_cast<int64_t>(base_off));
        if (bo.empty() || !idx_parts.push(a, bo)) { *out_oom = true; return false; }
      }
      StrBuf idx_sb{};
      for (uint32_t ii = 0u; ii < idx_parts.len; ++ii) {
        if (ii > 0u && !idx_sb.push_c(a, " + ")) { *out_oom = true; return false; }
        if (!idx_sb.push_str(a, idx_parts[ii])) { *out_oom = true; return false; }
      }
      bool is_store = has_store_after(after);
      Str repl = build_elem_repl(type, idx_sb.view(), is_store);
      if (repl.empty()) { *out_oom = true; return false; }
      if (!sb.push_str(a, Str{code.p + cursor, pos - cursor}) || !sb.push_str(a, repl)) {
        *out_oom = true; return false;
      }
      cursor = static_cast<uint32_t>(close_idx) + 1u;
      pos = cursor;
    }
    if (cursor == 0u) { *out_code = code; return true; }
    if (!sb.push_str(a, Str{code.p + cursor, n - cursor})) { *out_oom = true; return false; }
    *out_code = sb.view();
    return true;
  };

  for (uint32_t i = 0u; i < recs.len; ++i) {
    WorkRec& r = recs[i];
    if (r.removed || !contains_substr(r.code, buf_name)) continue;

    // 1. Direct scaled dereference on stack_buf
    if (contains_cstr(r.code, "*(", 2u) && contains_cstr(r.code, "(uintptr_t)", 11u)) {
      StrBuf sb{};
      uint32_t cursor = 0u;
      for (uint32_t pos = 0u; pos < r.code.n; ) {
        ScaledMatch sm{};
        if (match_scaled_at(r.code, pos, buf_name, shift, w, &sm)) {
          if (!sm.has_amp && is_compat(sm.type) && sm.mul_const >= w && (sm.mul_const % w) == 0u) {
            Str before{r.code.p, sm.start};
            Str after{r.code.p + sm.end, r.code.n - sm.end};
            if (!has_compound_after(after) && !has_inc_before(before)) {
              bool is_store = has_store_after(after);
              Str idx = format_scaled_idx(a, sm.off_val, sm.raw_idx, sm.mul_const / w);
              if (idx.empty()) { *out_oom = true; return false; }
              Str repl = build_elem_repl(sm.type, idx, is_store);
              if (repl.empty()) { *out_oom = true; return false; }
              if (!sb.push_str(a, Str{r.code.p + cursor, sm.start - cursor}) || !sb.push_str(a, repl)) {
                *out_oom = true; return false;
              }
              cursor = sm.end;
              pos = sm.end;
              continue;
            }
          }
          pos = sm.end;
        } else {
          ++pos;
        }
      }
      if (cursor > 0u) {
        if (!sb.push_str(a, Str{r.code.p + cursor, r.code.n - cursor})) { *out_oom = true; return false; }
        r.code = sb.view();
      }
      if (contains_cstr(r.code, "*(", 2u) && contains_cstr(r.code, "(uintptr_t)", 11u)) {
        Str gen_code{};
        if (!rewrite_general_direct(r.code, &gen_code)) return false;
        r.code = gen_code;
      }
    }

    // 2. Local alias: reg = (uintptr_t)(stack_buf [+ K]);
    Str reg{};
    uint64_t base_off = 0u;
    if (!match_alias_assign_buf(r.code, buf_name, &reg, &base_off)) continue;

    int32_t next_idx = -1;
    for (uint32_t j = i + 1u; j < recs.len && j <= i + 4u; ++j) {
      const WorkRec& cand = recs[j];
      if (cand.removed) continue;
      if (cand.indent != r.indent || is_ctrl_or_label(cand.code)) break;
      if (has_ident_word(cand.code, reg)) { next_idx = static_cast<int32_t>(j); break; }
    }
    if (next_idx < 0) continue;
    WorkRec& next = recs[static_cast<uint32_t>(next_idx)];

    uint32_t hits = 0u;
    Str rewritten = next.code;
    {
      StrBuf sb{};
      uint32_t cursor = 0u;
      for (uint32_t pos = 0u; pos < next.code.n; ) {
        ScaledMatch sm{};
        if (match_scaled_at(next.code, pos, reg, shift, w, &sm)) {
          if (!sm.has_amp && is_compat(sm.type) && sm.mul_const >= w && (sm.mul_const % w) == 0u) {
            Str before{next.code.p, sm.start};
            Str after{next.code.p + sm.end, next.code.n - sm.end};
            if (!has_compound_after(after) && !has_inc_before(before)) {
              bool is_store = has_store_after(after);
              Str idx = format_scaled_idx(a, base_off + sm.off_val, sm.raw_idx, sm.mul_const / w);
              if (idx.empty()) { *out_oom = true; return false; }
              Str repl = build_elem_repl(sm.type, idx, is_store);
              if (repl.empty()) { *out_oom = true; return false; }
              if (!sb.push_str(a, Str{next.code.p + cursor, sm.start - cursor}) || !sb.push_str(a, repl)) {
                *out_oom = true; return false;
              }
              ++hits;
              cursor = sm.end;
              pos = sm.end;
              continue;
            }
          }
          pos = sm.end;
        } else {
          ++pos;
        }
      }
      if (hits > 0u) {
        if (!sb.push_str(a, Str{next.code.p + cursor, next.code.n - cursor})) { *out_oom = true; return false; }
        rewritten = sb.view();
      }
    }

    int32_t drop_shift_idx = -1;
    bool used_src_is_reg = false;
    Str rw2_no_self{};

    if (hits == 0u) {
      // 2b. Two-step pre-shifted index
      StrBuf sb{};
      uint32_t cursor = 0u;
      for (uint32_t pos = 0u; pos < next.code.n; ) {
        bool amp = false;
        Str type{}, idx_var{};
        uint32_t end = 0u;
        if (match_simple_var_deref_at(next.code, pos, reg, &amp, &type, &idx_var, &end)) {
          bool ok_sub = false;
          Str repl{};
          if (!amp && is_compat(type) && !idx_var.eq(reg)) {
            Str before{next.code.p, pos};
            Str after{next.code.p + end, next.code.n - end};
            if (!has_compound_after(after) && !has_inc_before(before)) {
              int32_t shift_idx = -1;
              Str src_var{};
              uint64_t scale = 1u;
              uint32_t k_lo = (static_cast<uint32_t>(next_idx) >= 4u) ? (static_cast<uint32_t>(next_idx) - 4u) : 0u;
              for (int32_t k = next_idx - 1; k >= static_cast<int32_t>(k_lo); --k) {
                const WorkRec& x = recs[static_cast<uint32_t>(k)];
                if (x.removed) continue;
                if (x.indent != r.indent || is_ctrl_or_label(x.code)) break;
                Str def_val{};
                if (match_def_val(x.code, idx_var, &def_val)) {
                  if (match_preshifted_rhs(def_val, shift, w, recs, static_cast<uint32_t>(k), r.indent, &src_var, &scale)) {
                    shift_idx = k;
                  }
                  break;
                }
                if (has_ident_word(x.code, idx_var)) break;
              }
              if (shift_idx >= 0 && !src_var.empty()) {
                Str src_ident = strip_one_leading_paren_group(src_var);
                bool safe_src = true;
                if (src_ident.eq(idx_var)) {
                  if (!is_reg_dead_after_in_block(recs, static_cast<uint32_t>(next_idx) + 1u, idx_var, r.indent, body_indent, -1)) {
                    safe_src = false;
                  } else {
                    drop_shift_idx = shift_idx;
                  }
                } else {
                  for (uint32_t k = static_cast<uint32_t>(shift_idx) + 1u; k < static_cast<uint32_t>(next_idx); ++k) {
                    if (k == i) continue;
                    if (!recs[k].removed && is_def_re(recs[k].code, src_ident)) { safe_src = false; break; }
                  }
                }
                if (safe_src) {
                  if (src_ident.eq(reg)) used_src_is_reg = true;
                  bool is_store = has_store_after(after);
                  Str idx = format_scaled_idx(a, base_off, src_var, scale);
                  if (idx.empty()) { *out_oom = true; return false; }
                  repl = build_elem_repl(type, idx, is_store);
                  if (repl.empty()) { *out_oom = true; return false; }
                  ok_sub = true;
                }
              }
            }
          }
          if (ok_sub) {
            if (!sb.push_str(a, Str{next.code.p + cursor, pos - cursor}) || !sb.push_str(a, repl)) {
              *out_oom = true; return false;
            }
            ++hits;
            cursor = end;
            pos = end;
          } else {
            pos = end;
          }
        } else {
          ++pos;
        }
      }
      if (hits > 0u) {
        if (!sb.push_str(a, Str{next.code.p + cursor, next.code.n - cursor})) { *out_oom = true; return false; }
        rewritten = sb.view();
        if (used_src_is_reg) {
          StrBuf noself{};
          uint32_t c2 = 0u;
          for (uint32_t pos = 0u; pos < next.code.n; ) {
            bool amp = false;
            Str ty{}, iv{};
            uint32_t end = 0u;
            if (match_simple_var_deref_at(next.code, pos, reg, &amp, &ty, &iv, &end)) {
              if (!noself.push_str(a, Str{next.code.p + c2, pos - c2}) || !noself.push_ch(a, ' ')) {
                *out_oom = true; return false;
              }
              c2 = end;
              pos = end;
            } else {
              ++pos;
            }
          }
          if (!noself.push_str(a, Str{next.code.p + c2, next.code.n - c2})) { *out_oom = true; return false; }
          rw2_no_self = noself.view();
        }
      }
    }

    if (hits > 0u) {
      Str lhs_rhs{};
      bool overwritten_cleanly = match_def_assign(rewritten, reg, &lhs_rhs) && !has_ident_word(lhs_rhs, reg);
      bool no_other_use = used_src_is_reg ? !has_ident_word(rw2_no_self, reg) : !has_ident_word(rewritten, reg);
      if (overwritten_cleanly ||
          (no_other_use && is_reg_dead_after_in_block(recs, static_cast<uint32_t>(next_idx) + 1u, reg, r.indent, body_indent, -1))) {
        next.code = rewritten;
        r.removed = 1u;
        if (drop_shift_idx >= 0) recs[static_cast<uint32_t>(drop_shift_idx)].removed = 1u;
      }
    }
  }
  return true;
}

// Arg matchers for match_bounded_call
struct DirectBaseArgCtx {
  Str base;
};
static uint8_t match_direct_base_arg_cb(Str arg, void* udata) {
  const DirectBaseArgCtx* ctx = static_cast<const DirectBaseArgCtx*>(udata);
  if (!contains_substr(arg, ctx->base) || !has_ident_word(arg, ctx->base)) return 0u;
  return match_exact_base_arg(strip_casts_and_parens(arg), ctx->base) ? 1u : 2u;
}

struct HoldingArgCtx {
  const AVec<Str>* holding;
};
static uint8_t match_holding_arg_cb(Str arg, void* udata) {
  const HoldingArgCtx* ctx = static_cast<const HoldingArgCtx*>(udata);
  bool any = false;
  for (uint32_t i = 0u; i < ctx->holding->len; ++i) {
    Str v = (*ctx->holding)[i];
    if (contains_substr(arg, v) && has_ident_word(arg, v)) {
      any = true;
      if (strip_casts_and_parens(arg).eq(v)) return 1u;
    }
  }
  return any ? 2u : 0u;
}

static bool vec_has_str(const AVec<Str>& v, Str s) {
  for (uint32_t i = 0u; i < v.len; ++i) if (v[i].eq(s)) return true;
  return false;
}
static bool vec_add_unique_str(VolatileArena& a, AVec<Str>& v, Str s) {
  if (vec_has_str(v, s)) return true;
  return v.push(a, s);
}
static void vec_erase_str(AVec<Str>& v, Str s) {
  for (uint32_t i = 0u; i < v.len; ++i) {
    if (v[i].eq(s)) {
      for (uint32_t j = i + 1u; j < v.len; ++j) v[j - 1u] = v[j];
      --v.len;
      return;
    }
  }
}

static bool vec_has_u32(const AVec<uint32_t>& v, uint32_t x) {
  for (uint32_t i = 0u; i < v.len; ++i) if (v[i] == x) return true;
  return false;
}

static Str pick_elem_type(uint32_t w, const AVec<Str>& types, const AVec<Access>* matching_list,
                          int64_t region_size, VolatileArena& a, bool* out_oom) {
  bool has_float = false;
  for (uint32_t i = 0u; i < types.len; ++i) {
    if (is_float_type(types[i])) { has_float = true; break; }
  }
  if (has_float && types.len > 1u) {
    if (region_size <= static_cast<int64_t>(w) || !matching_list) return {nullptr, 0u};
    struct KeyFlag { int64_t key; bool is_f; };
    AVec<KeyFlag> by_key{};
    uint32_t float_cnt = 0u;
    uint32_t int_cnt = 0u;
    for (uint32_t i = 0u; i < matching_list->len; ++i) {
      const Access& acc = (*matching_list)[i];
      bool is_f = is_float_type(acc.type);
      bool found = false;
      for (uint32_t j = 0u; j < by_key.len; ++j) {
        if (by_key[j].key == acc.key) {
          if (by_key[j].is_f != is_f) return {nullptr, 0u};
          found = true;
          break;
        }
      }
      if (!found) {
        if (!by_key.push(a, KeyFlag{acc.key, is_f})) { *out_oom = true; return {nullptr, 0u}; }
      }
      if (is_f) ++float_cnt; else ++int_cnt;
    }
    if (float_cnt > int_cnt) {
      for (uint32_t i = 0u; i < matching_list->len; ++i) {
        if (is_float_type((*matching_list)[i].type)) return (*matching_list)[i].type;
      }
    }
    if (w == 4u) {
      bool all_i32 = true;
      for (uint32_t i = 0u; i < types.len; ++i) {
        if (is_float_type(types[i])) continue;
        if (!types[i].eq_c("int32_t") && !types[i].eq_c("int32")) { all_i32 = false; break; }
      }
      return all_i32 ? str_c("int32_t") : str_c("uint32_t");
    }
    if (w == 8u) {
      bool all_i64 = true;
      for (uint32_t i = 0u; i < types.len; ++i) {
        if (is_float_type(types[i])) continue;
        if (!types[i].eq_c("int64_t") && !types[i].eq_c("int64")) { all_i64 = false; break; }
      }
      return all_i64 ? str_c("int64_t") : str_c("uint64");
    }
    return {nullptr, 0u};
  }
  if (has_float) return types[0];
  if (w == 2u) {
    bool all_i16 = true;
    for (uint32_t i = 0u; i < types.len; ++i) if (!types[i].eq_c("int16_t")) { all_i16 = false; break; }
    return all_i16 ? str_c("int16_t") : str_c("uint16_t");
  }
  if (w == 4u) {
    bool all_i32 = true;
    for (uint32_t i = 0u; i < types.len; ++i) {
      if (!types[i].eq_c("int32_t") && !types[i].eq_c("int32")) { all_i32 = false; break; }
    }
    return all_i32 ? str_c("int32_t") : str_c("uint32_t");
  }
  if (w == 8u) {
    bool all_i64 = true;
    for (uint32_t i = 0u; i < types.len; ++i) {
      if (!types[i].eq_c("int64_t") && !types[i].eq_c("int64")) { all_i64 = false; break; }
    }
    return all_i64 ? str_c("int64_t") : str_c("uint64");
  }
  if (w == 16u) return str_c("uint128");
  return {nullptr, 0u};
}

static bool write_out_str(char* out_buf, uint32_t out_cap, uint32_t* io_len, Str s,
                          uint32_t* out_off, uint32_t* out_len) {
  if (s.n == 0u) { *out_off = *io_len; *out_len = 0u; return true; }
  if (*io_len > out_cap || s.n > out_cap - *io_len) return false;
  uint32_t off = *io_len;
  for (uint32_t i = 0u; i < s.n; ++i) out_buf[off + i] = s.p[i];
  *io_len = off + s.n;
  *out_off = off;
  *out_len = s.n;
  return true;
}

static Str format_region_at(VolatileArena& a, Str buf_name, int64_t region_lo, const TypedInfo& typed, int64_t key) {
  int64_t byte_off = key - region_lo;
  StrBuf sb{};
  if (typed.valid) {
    int64_t w = static_cast<int64_t>(typed.w);
    if ((byte_off % w) != 0) {
      if (!sb.push_c(a, "(uint8_t *)") || !sb.push_str(a, buf_name) || !sb.push_c(a, " + ")) return {nullptr, 0u};
      Str bo = format_i64_dec(a, byte_off);
      if (bo.empty() || !sb.push_str(a, bo)) return {nullptr, 0u};
      return sb.view();
    }
    int64_t idx = byte_off / w;
    if (idx == 0) return buf_name;
    if (!sb.push_str(a, buf_name) || !sb.push_c(a, " + ")) return {nullptr, 0u};
    Str is = format_i64_dec(a, idx);
    if (is.empty() || !sb.push_str(a, is)) return {nullptr, 0u};
    return sb.view();
  }
  if (byte_off == 0) return buf_name;
  if (!sb.push_str(a, buf_name) || !sb.push_c(a, " + ")) return {nullptr, 0u};
  Str bo = format_i64_dec(a, byte_off);
  if (bo.empty() || !sb.push_str(a, bo)) return {nullptr, 0u};
  return sb.view();
}

static uint32_t c_abi_align_of(uint32_t w) {
  if (w >= 16u) return 16u;
  if (w >= 8u) return 8u;
  if (w >= 4u) return 4u;
  if (w >= 2u) return 2u;
  return 1u;
}

static bool is_known_ptr_arg_call_fn(Str fn) {
  static const char* const kPtrFns[] = {
    "memcpy", "memmove", "memset", "memcmp", "bzero", "bcopy", "memchr",
    "strncpy", "strcpy", "strlen", "strcmp", "strncmp", "strcat", "strncat",
    "strchr", "strrchr", "strstr", "sscanf", "__isoc99_sscanf", "scanf", "__isoc99_scanf",
    "fscanf", "__isoc99_fscanf", "sprintf", "snprintf", "vsprintf", "vsnprintf",
    "fgets", "fputs", "puts", "fread", "fwrite", "read", "write", "pread", "pwrite",
    "pthread_create", "pthread_join", "pthread_mutex_init", "pthread_mutex_lock",
    "pthread_mutex_unlock", "pthread_mutex_destroy", "pthread_mutex_trylock",
    "pthread_attr_init", "pthread_attr_destroy", "pipe", "pipe2", "wait", "waitpid",
    "stat", "lstat", "fstat", "gettimeofday", "clock_gettime", "time", "localtime_r", "gmtime_r",
    "bind", "connect", "accept", "getsockname", "getpeername", "setsockopt", "getsockopt",
    "send", "recv", "sendto", "recvfrom", "strtol", "strtoul", "strtoll", "strtoull",
    "strtod", "strtof", "strtold", "asprintf", "vasprintf", "getline", "getdelim"
  };
  for (uint32_t i = 0u; i < sizeof(kPtrFns) / sizeof(kPtrFns[0]); ++i) {
    if (fn.eq_c(kPtrFns[i])) return true;
  }
  return false;
}

static bool is_void_ptr_call_fn(Str fn) {
  static const char* const kVoidPtrFns[] = {
    "memcpy", "memmove", "memset", "memcmp", "bzero", "bcopy", "memchr",
    "read", "write", "pread", "pwrite", "send", "recv", "sendto", "recvfrom",
    "fread", "fwrite"
  };
  for (uint32_t i = 0u; i < sizeof(kVoidPtrFns) / sizeof(kVoidPtrFns[0]); ++i) {
    if (fn.eq_c(kVoidPtrFns[i])) return true;
  }
  return false;
}

static bool can_omit_uintptr_on_call_arg(Str code, uint32_t am_start, uint32_t am_end, bool is_reexec) {
  Str dst{}, fn{}, raw_args{};
  if (!match_call_stmt(code, &dst, &fn, &raw_args)) return false;
  if (is_reexec) {
    if (!is_void_ptr_call_fn(fn)) return false;
  } else {
    if (!is_known_ptr_arg_call_fn(fn)) return false;
  }
  // Ensure the matched address expression is a standalone argument inside the call's argument list
  const char* raw_lo = raw_args.p;
  const char* raw_hi = raw_args.p + raw_args.n;
  const char* m_lo = code.p + am_start;
  const char* m_hi = code.p + am_end;
  if (m_lo < raw_lo || m_hi > raw_hi) return false;
  // Left boundary must be ',' or '(' (not arithmetic or cast)
  uint32_t q = am_start;
  while (q > 0u && is_ws(code.p[q - 1u])) --q;
  if (q == 0u || (code.p[q - 1u] != ',' && code.p[q - 1u] != '(')) return false;
  // Right boundary must be ',' or ')' (prevents breaking e.g. memcmp(sp + 8 + idx, ...))
  uint32_t r = am_end;
  while (r < code.n && is_ws(code.p[r])) ++r;
  if (r >= code.n || (code.p[r] != ',' && code.p[r] != ')')) return false;
  return true;
}

static Str format_subregion_at(VolatileArena& a, const SubRegion& sr, int64_t key) {
  int64_t byte_off = key - sr.lo;
  if (sr.kind == SubRegionKind::SCALAR) {
    StrBuf sb{};
    if (byte_off == 0) {
      if (!sb.push_ch(a, '&') || !sb.push_str(a, sr.name)) return {nullptr, 0u};
      return sb.view();
    }
    Str bo = format_i64_dec(a, byte_off);
    if (bo.empty() || !sb.push_c(a, "(uint8_t *)&") || !sb.push_str(a, sr.name) ||
        !sb.push_c(a, " + ") || !sb.push_str(a, bo)) return {nullptr, 0u};
    return sb.view();
  }
  if (sr.kind == SubRegionKind::STRUCT) {
    StrBuf sb{};
    if (byte_off == 0) {
      if (!sb.push_ch(a, '&') || !sb.push_str(a, sr.name)) return {nullptr, 0u};
      return sb.view();
    }
    for (uint32_t fi = 0u; fi < sr.fields.len; ++fi) {
      if (sr.fields[fi].rel_off == byte_off) {
        if (!sb.push_ch(a, '&') || !sb.push_str(a, sr.name) ||
            !sb.push_ch(a, '.') || !sb.push_str(a, sr.fields[fi].name)) return {nullptr, 0u};
        return sb.view();
      }
    }
    Str bo = format_i64_dec(a, byte_off);
    if (bo.empty() || !sb.push_c(a, "(uint8_t *)&") || !sb.push_str(a, sr.name) ||
        !sb.push_c(a, " + ") || !sb.push_str(a, bo)) return {nullptr, 0u};
    return sb.view();
  }
  if (sr.kind == SubRegionKind::RAW) {
    if (byte_off == 0) return sr.name;
    StrBuf sb{};
    if (!sb.push_str(a, sr.name) || !sb.push_c(a, " + ")) return {nullptr, 0u};
    Str bo = format_i64_dec(a, byte_off);
    if (bo.empty() || !sb.push_str(a, bo)) return {nullptr, 0u};
    return sb.view();
  }
  if (sr.w > 1u && (byte_off % static_cast<int64_t>(sr.w)) != 0) {
    StrBuf sb{};
    Str bo = format_i64_dec(a, byte_off);
    if (bo.empty() || !sb.push_c(a, "(uint8_t *)") || !sb.push_str(a, sr.name) ||
        !sb.push_c(a, " + ") || !sb.push_str(a, bo)) return {nullptr, 0u};
    return sb.view();
  }
  int64_t idx = byte_off / static_cast<int64_t>(sr.w);
  if (idx == 0) return sr.name;
  StrBuf sb{};
  if (!sb.push_str(a, sr.name) || !sb.push_c(a, " + ")) return {nullptr, 0u};
  Str is = format_i64_dec(a, idx);
  if (is.empty() || !sb.push_str(a, is)) return {nullptr, 0u};
  return sb.view();
}

static bool match_store_rhs_ident(Str code, Str* out_ident) {
  // /=\s*([A-Za-z_][A-Za-z0-9_]*);$/
  if (code.n < 3u || code.p[code.n - 1u] != ';') return false;
  uint32_t end = code.n - 1u;
  uint32_t p = end;
  while (p > 0u && is_ident_char(code.p[p - 1u])) --p;
  if (p == end || !is_ident_start(code.p[p])) return false;
  Str id{code.p + p, end - p};
  uint32_t q = p;
  while (q > 0u && is_ws(code.p[q - 1u])) --q;
  if (q == 0u || code.p[q - 1u] != '=') return false;
  *out_ident = id;
  return true;
}

static bool match_load_deref_of(Str code, Str reg) {
  // ^${reg}\s*=\s*\*
  if (code.n < reg.n + 2u || !bytes_eq(code.p, reg.p, reg.n)) return false;
  uint32_t p = reg.n;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p < code.n && code.p[p] == '*';
}

}  // namespace

}  // namespace hex_frame

extern "C" {

HEX_WASM_EXPORT("hex_frame_promote")
int32_t hex_frame_promote(const struct HexFramePromoteArgs* args) {
  using namespace hex_frame;

  if (!args || !args->recs || !args->out_edits || !args->out_decls || !args->out_str_buf ||
      !args->out_edit_count || !args->out_decl_count || !args->out_str_len ||
      !args->out_sp_at || !args->out_sp_left) {
    return -HEX_ERR_INVALID_ARG;
  }
  if (args->text_buf_len > 0u && !args->text_buf) return -HEX_ERR_INVALID_ARG;
  if (args->dwarf_var_count > 0u && !args->dwarf_vars) return -HEX_ERR_INVALID_ARG;
  if (args->dwarf_str_len > 0u && !args->dwarf_str_buf) return -HEX_ERR_INVALID_ARG;
  for (uint32_t di = 0u; di < args->dwarf_var_count; ++di) {
    const HexFrameDwarfVar& dv = args->dwarf_vars[di];
    if (dv.name_off > args->dwarf_str_len || dv.name_len > args->dwarf_str_len - dv.name_off) {
      return -HEX_ERR_INVALID_ARG;
    }
    if (dv.type_off > args->dwarf_str_len || dv.type_len > args->dwarf_str_len - dv.type_off) {
      return -HEX_ERR_INVALID_ARG;
    }
  }

  *args->out_edit_count = 0u;
  *args->out_decl_count = 0u;
  *args->out_str_len = 0u;
  *args->out_sp_at = 0u;
  *args->out_sp_left = 0u;

  uint32_t total = args->rec_count;
  if (total == 0u) return 0;

  // Validate input spans
  for (uint32_t i = 0u; i < total; ++i) {
    const HexFrameInRec& r = args->recs[i];
    if (r.code_off > args->text_buf_len || r.code_len > args->text_buf_len - r.code_off) {
      return -HEX_ERR_INVALID_ARG;
    }
  }

  auto in_code = [&](uint32_t idx) -> Str {
    const HexFrameInRec& r = args->recs[idx];
    return Str{args->text_buf + r.code_off, r.code_len};
  };

  int32_t frame_at = -1;
  int32_t sp_at = -1;
  for (uint32_t i = 0u; i < total; ++i) {
    if (args->recs[i].flags & HEX_FRAME_IN_BLANK) continue;
    Str c = in_code(i);
    if (frame_at < 0 && is_stack_frame_decl(c)) frame_at = static_cast<int32_t>(i);
    if (sp_at < 0 && is_sp_init_decl(c)) sp_at = static_cast<int32_t>(i);
  }
  if (frame_at < 0 || sp_at < 0) return 0;

  VolatileArena a;
  if (a.oom) return -HEX_ERR_OOM;

  AVec<WorkRec> recs{};
  if (!recs.reserve(a, total)) return -HEX_ERR_OOM;
  for (uint32_t i = 0u; i < total; ++i) {
    if ((args->recs[i].flags & (HEX_FRAME_IN_BLANK | HEX_FRAME_IN_REMOVED)) != 0u) continue;
    if (static_cast<int32_t>(i) == frame_at || static_cast<int32_t>(i) == sp_at) continue;
    Str c = in_code(i);
    if (contains_cstr(c, "__hex_stack_frame", 17u)) return 0;
    WorkRec wr{};
    wr.orig_idx = i;
    wr.code = c;
    wr.orig_code = c;
    wr.indent = args->recs[i].indent;
    wr.is_decl_flag = (args->recs[i].flags & HEX_FRAME_IN_IS_DECL) ? 1u : 0u;
    wr.removed = 0u;
    wr.folded_removed = 0u;
    wr.frame_adjust = 0u;
    if (!recs.push(a, wr)) return -HEX_ERR_OOM;
  }

  uint32_t body_indent = args->body_indent;
  auto is_decl = [&](const WorkRec& r) { return r.is_decl_flag != 0u && r.indent == body_indent; };

  bool has_unstructured = false;
  for (uint32_t i = 0u; i < recs.len; ++i) {
    if (is_unstructured(recs[i].code)) { has_unstructured = true; break; }
  }

  // Step 1: stack pointer delta at every record
  AVec<int64_t> delta{};
  int64_t main_d = 0;
  bool oom = false;
  AVec<InlineSpStrip> inline_sp_strips{};
  AVec<uint32_t> noop_sp_restores{};
  AVec<uint32_t> dead_noop_sp_saves{};

  if (has_unstructured) {
    if (!compute_constant_frame_deltas(a, recs, body_indent, &delta, &main_d, &inline_sp_strips, &oom)) {
      return oom ? -HEX_ERR_OOM : 0;
    }
  } else {
    if (!delta.reserve(a, recs.len)) return -HEX_ERR_OOM;
    delta.len = recs.len;
    struct StackEntry { int64_t D; bool returned; };
    struct SpSave { Str reg; int64_t D; uint32_t depth; };
    AVec<StackEntry> stack{};
    AVec<SpSave> sp_saves{};
    auto match_sp_save_reg = [](Str code, Str* out_reg) -> bool {
      Str dst{}, rhs{};
      if (!match_assign_stmt(code, &dst, &rhs)) return false;
      if (dst.eq_c("sp")) return false;
      Str rt = str_trim(rhs);
      if (rt.n >= 8u && bytes_eq(rt.p, "(uint64)", 8u)) {
        rt = str_trim(Str{rt.p + 8u, rt.n - 8u});
      }
      if (!rt.eq_c("sp")) return false;
      *out_reg = dst;
      return true;
    };
    auto match_sp_restore_reg = [](Str code, Str* out_reg) -> bool {
      Str dst{}, rhs{};
      if (!match_assign_stmt(code, &dst, &rhs)) return false;
      if (!dst.eq_c("sp")) return false;
      Str rt = str_trim(rhs);
      if (rt.n >= 8u && bytes_eq(rt.p, "(uint64)", 8u)) {
        rt = str_trim(Str{rt.p + 8u, rt.n - 8u});
      }
      if (rt.empty() || rt.eq_c("sp") || !is_ident_start(rt.p[0])) return false;
      for (uint32_t k = 1u; k < rt.n; ++k) if (!is_ident_char(rt.p[k])) return false;
      *out_reg = rt;
      return true;
    };

    int64_t D = 0;
    for (uint32_t i = 0u; i < recs.len; ++i) {
      WorkRec& r = recs[i];
      if (r.code.n > 0u && r.code.p[0] == '}') {
        if (stack.len == 0u) return 0;
        StackEntry top = stack[stack.len - 1u];
        --stack.len;
        if (D != top.D && !top.returned) return 0;
        D = top.D;
        for (uint32_t si = sp_saves.len; si > 0u; --si) {
          if (sp_saves[si - 1u].depth > stack.len) {
            sp_saves[si - 1u] = sp_saves[sp_saves.len - 1u];
            --sp_saves.len;
          }
        }
        if (r.code.p[r.code.n - 1u] == '{') {
          if (!stack.push(a, StackEntry{D, false})) return -HEX_ERR_OOM;
        }
      }
      delta[i] = D;
      bool is_save_line = false;
      if (contains_cstr(r.code, "sp", 2u)) {
        char sign = 0;
        int64_t c = 0;
        if (match_sp_adj(r.code, &sign, &c)) {
          if (sign == '-') {
            if (r.indent != body_indent || stack.len != 0u) return 0;
            D += c;
            if (D > main_d) main_d = D;
          } else {
            if (D - c < 0) return 0;
            bool tail_no_sp = (stack.len == 0u) && is_clean_tail_epilogue(recs, i, body_indent, D - c);
            if (!ends_with_return(recs, i) && !tail_no_sp) return 0;
            D -= c;
            if (stack.len > 0u) stack[stack.len - 1u].returned = true;
          }
          r.frame_adjust = 1u;
          continue;
        }
        Str restore_reg{};
        if (match_sp_restore_reg(r.code, &restore_reg)) {
          int32_t sidx = -1;
          for (uint32_t si = 0u; si < sp_saves.len; ++si) {
            if (sp_saves[si].reg.eq(restore_reg)) { sidx = static_cast<int32_t>(si); break; }
          }
          if (sidx >= 0 && sp_saves[static_cast<uint32_t>(sidx)].D == D &&
              sp_saves[static_cast<uint32_t>(sidx)].depth == stack.len) {
            r.frame_adjust = 1u;
            if (!noop_sp_restores.push(a, i)) return -HEX_ERR_OOM;
            continue;
          }
          if (sidx >= 0 && sp_saves[static_cast<uint32_t>(sidx)].depth == 0u &&
              is_fp_reg_name(restore_reg) && ends_with_return(recs, i)) {
            D = sp_saves[static_cast<uint32_t>(sidx)].D;
            r.frame_adjust = 1u;
            if (stack.len > 0u) stack[stack.len - 1u].returned = true;
            continue;
          }
        }
        if (has_sp_mut_outside_deref(a, r.code)) {
          Str next_c = (i + 1u < recs.len) ? recs[i + 1u].code : Str{};
          Str stripped{}, sp_stmt{};
          uint32_t stmt_idx = 0u;
          bool consumed_next = false;
          if (!match_inline_sp_epilogue(a, r.code, next_c, D, nullptr, &stripped, &stmt_idx, &sp_stmt, &consumed_next, &oom)) {
            return oom ? -HEX_ERR_OOM : 0;
          }
          if (!inline_sp_strips.push(a, InlineSpStrip{i, stmt_idx, sp_stmt})) return -HEX_ERR_OOM;
          r.code = stripped;
          if (consumed_next) {
            delta[i + 1u] = D;
            ++i;
          }
          continue;
        }
        Str save_reg{};
        if (match_sp_save_reg(r.code, &save_reg)) {
          is_save_line = true;
          bool updated = false;
          for (uint32_t si = 0u; si < sp_saves.len; ++si) {
            if (sp_saves[si].reg.eq(save_reg)) {
              sp_saves[si].D = D;
              sp_saves[si].depth = stack.len;
              updated = true;
              break;
            }
          }
          if (!updated && !sp_saves.push(a, SpSave{save_reg, D, stack.len})) return -HEX_ERR_OOM;
        }
      }
      if (sp_saves.len > 0u && !is_decl(r) && !is_save_line) {
        for (uint32_t si = sp_saves.len; si > 0u; --si) {
          if (is_reg_mutated_or_addr_taken(r.code, sp_saves[si - 1u].reg)) {
            sp_saves[si - 1u] = sp_saves[sp_saves.len - 1u];
            --sp_saves.len;
          }
        }
      }
      if (is_return_prefix(r.code) && stack.len > 0u) {
        stack[stack.len - 1u].returned = true;
      }
      if (r.code.n > 0u && r.code.p[r.code.n - 1u] == '{' && r.code.p[0] != '}') {
        if (!stack.push(a, StackEntry{D, false})) return -HEX_ERR_OOM;
      }
    }
    if (stack.len != 0u) return 0;
  }

  // Step 2: frame pointers (only x29)
  FpInfo fp_x29{};
  bool fp_dup = false;
  for (uint32_t i = 0u; i < recs.len; ++i) {
    const WorkRec& r = recs[i];
    if (!contains_cstr(r.code, "sp", 2u)) continue;
    Str name{};
    int64_t off = 0;
    if (!match_fp_def(r.code, &name, &off)) continue;
    if (name.eq_c("sp")) continue;
    if (!has_unstructured && r.indent != body_indent) continue;
    if (!is_callee_saved_reg(name) || !name.eq_c("x29")) continue;
    if (fp_x29.valid || fp_dup) {
      fp_x29.valid = false;
      fp_dup = true;
      continue;
    }
    fp_x29.valid = true;
    fp_x29.key = off - delta[i];
    fp_x29.def_idx = static_cast<int32_t>(i);
  }

  if (fp_x29.valid) {
    Str fp_name = str_c("x29");
    int32_t def_at = fp_x29.def_idx;
    bool ok = true;
    for (uint32_t i = 0u; i < recs.len && ok; ++i) {
      const WorkRec& r = recs[i];
      if (static_cast<int32_t>(i) == def_at || r.frame_adjust || is_decl(r)) continue;
      if (!contains_cstr(r.code, "x29", 3u) || !has_ident_word(r.code, fp_name)) continue;
      if (is_fp_full_restore(r.code, fp_name)) {
        if (static_cast<int32_t>(i) < def_at) { ok = false; break; }
        for (uint32_t j = i + 1u; j < recs.len; ++j) {
          const WorkRec& nr = recs[j];
          if (nr.indent != r.indent) { ok = false; break; }
          if (contains_cstr(nr.code, "x29", 3u) && has_ident_word(nr.code, fp_name)) { ok = false; break; }
          if (has_return_stmt(nr.code)) break;
        }
        continue;
      }
      if (static_cast<int32_t>(i) < def_at) {
        if (!is_fp_save_before_def(r.code, fp_name)) ok = false;
        continue;
      }
      if (is_fp_entry_save_line(r.code, fp_name)) ok = false;
    }
    if (!ok) return 0;
  }

  // Step 2.4: normalize nested constant base offset chains
  for (uint32_t i = 0u; i < recs.len; ++i) {
    WorkRec& r = recs[i];
    if (is_decl(r) || r.frame_adjust || r.removed) continue;
    if (!contains_cstr(r.code, "(", 1u)) continue;
    bool has_b = contains_cstr(r.code, "sp", 2u) || (fp_x29.valid && contains_cstr(r.code, "x29", 3u));
    if (!has_b) continue;
    for (int pass = 0; pass < 3; ++pass) {
      Str next{};
      if (!match_nested_base_off(a, r.code, fp_x29.valid, &next)) break;
      if (next.empty()) return -HEX_ERR_OOM;
      if (next.eq(r.code)) break;
      r.code = next;
    }
  }

  // Step 2.5: fold adjacent constant base offset pairs
  for (uint32_t i = 0u; i + 1u < recs.len; ++i) {
    WorkRec& r1 = recs[i];
    WorkRec& r2 = recs[i + 1u];
    if (is_decl(r1) || r1.frame_adjust || r1.indent != r2.indent) continue;
    if (!contains_cstr(r1.code, "=", 1u)) continue;
    if (!fp_x29.valid && !contains_cstr(r1.code, "sp", 2u)) continue;
    Str reg{}, base{};
    int64_t off1 = 0;
    if (!match_reg_eq_base_chain(r1.code, fp_x29.valid, &reg, &base, &off1)) continue;
    if (reg.eq_c("sp") || (fp_x29.valid && reg.eq_c("x29"))) continue;
    if (!contains_substr(r2.code, reg)) continue;
    int64_t off2 = 0;
    if (!match_reg_eq_reg_chain(r2.code, reg, &off2)) continue;
    int64_t off = off1 + off2;
    StrBuf sb{};
    if (!sb.push_str(a, reg) || !sb.push_c(a, " = ") || !sb.push_str(a, base)) return -HEX_ERR_OOM;
    if (off > 0) {
      Str os = format_i64_dec(a, off);
      if (os.empty() || !sb.push_c(a, " + ") || !sb.push_str(a, os)) return -HEX_ERR_OOM;
    } else if (off < 0) {
      Str os = format_i64_dec(a, -off);
      if (os.empty() || !sb.push_c(a, " - ") || !sb.push_str(a, os)) return -HEX_ERR_OOM;
    }
    if (!sb.push_ch(a, ';')) return -HEX_ERR_OOM;
    r1.code = sb.view();
    r2.folded_removed = 1u;
    r2.removed = 1u;
    ++i;
  }

  // Step 2.6: resolve local frame offset aliases
  if (!resolve_local_frame_aliases(a, recs, fp_x29, delta, body_indent, &oom)) {
    return oom ? -HEX_ERR_OOM : 0;
  }

  // Step 3: direct slot accesses and escaping addresses
  AVec<Access> accesses{};
  AVec<Escape> escapes{};
  AVec<IndirectAcc> indirect_accesses{};
  AVec<uint32_t> void_mem_sizes{};
  bool has_byte_ptr_use = false;
  bool has_bitwise_ptr_op = false;
  bool has_unscaled_dyn = false;

  struct BaseEntry { Str name; bool is_fp; };
  BaseEntry bases[2];
  uint32_t base_cnt = 0u;
  bases[base_cnt++] = BaseEntry{str_c("sp"), false};
  if (fp_x29.valid) bases[base_cnt++] = BaseEntry{str_c("x29"), true};

  for (uint32_t idx = 0u; idx < recs.len; ++idx) {
    WorkRec& r = recs[idx];
    if (is_decl(r) || r.frame_adjust || r.removed) continue;
    bool has_any_base = false;
    for (uint32_t bi = 0u; bi < base_cnt; ++bi) {
      if (contains_substr(r.code, bases[bi].name)) { has_any_base = true; break; }
    }
    if (!has_any_base) continue;

    Str rest = r.code;
    for (uint32_t bi = 0u; bi < base_cnt; ++bi) {
      Str bname = bases[bi].name;
      if (!contains_substr(r.code, bname)) continue;
      // Scan r.code for derefs AND build stripped rest
      for (uint32_t pos = 0u; pos < r.code.n; ) {
        DerefMatch dm{};
        if (match_deref_at(r.code, pos, bname, &dm)) {
          uint32_t w = type_width_of(dm.type);
          if (w == 0u || dm.has_amp) return 0; // bail
          int64_t key = bases[bi].is_fp ? (fp_x29.key + dm.off) : (dm.off - delta[idx]);
          Str before{r.code.p, dm.start};
          Str after{r.code.p + dm.end, r.code.n - dm.end};
          bool is_store = has_store_after(after);
          if (has_compound_after(after) || has_inc_before(before)) return 0; // bail
          Access acc{};
          acc.rec_idx = idx;
          acc.at = dm.start;
          acc.len = dm.end - dm.start;
          acc.type = dm.type;
          acc.w = w;
          acc.key = key;
          acc.is_store = is_store;
          if (!accesses.push(a, acc)) return -HEX_ERR_OOM;
          pos = dm.end;
        } else {
          ++pos;
        }
      }
      // Strip derefs of bname from `rest`
      if (contains_substr(rest, bname)) {
        StrBuf rsb{};
        uint32_t cur = 0u;
        bool changed = false;
        for (uint32_t pos = 0u; pos < rest.n; ) {
          DerefMatch dm{};
          if (match_deref_at(rest, pos, bname, &dm)) {
            if (!rsb.push_str(a, Str{rest.p + cur, dm.start - cur}) || !rsb.push_ch(a, ' ')) return -HEX_ERR_OOM;
            cur = dm.end;
            pos = dm.end;
            changed = true;
          } else {
            ++pos;
          }
        }
        if (changed) {
          if (!rsb.push_str(a, Str{rest.p + cur, rest.n - cur})) return -HEX_ERR_OOM;
          rest = rsb.view();
        }
      }
    }

    // Remaining occurrences in `rest` are addresses of the frame
    for (uint32_t bi = 0u; bi < base_cnt; ++bi) {
      Str bname = bases[bi].name;
      bool is_fp = bases[bi].is_fp;
      if (!contains_substr(rest, bname)) continue;

      for (uint32_t pos = 0u; pos < rest.n; ) {
        AddrMatch am{};
        if (!match_addr_at(rest, pos, bname, &am)) { ++pos; continue; }
        pos = am.end;

        auto is_inline_epilogue_rec = [&](uint32_t ridx) -> bool {
          for (uint32_t si = 0u; si < inline_sp_strips.len; ++si) {
            if (inline_sp_strips[si].rec_idx == ridx) return true;
          }
          return false;
        };
        if (is_fp && static_cast<int32_t>(idx) == fp_x29.def_idx) continue;
        if (is_fp && is_fp_restore_line(r.code, bname)) continue;
        if (is_fp && is_inline_epilogue_rec(idx) && has_store_after(Str{rest.p + am.end, rest.n - am.end})) continue;
        if (is_fp && is_fp_entry_save_line(r.code, bname)) continue;
        if (!is_fp && fp_x29.valid && static_cast<int32_t>(idx) == fp_x29.def_idx) continue;

        int64_t key = is_fp ? (fp_x29.key + am.off) : (am.off - delta[idx]);
        int64_t neg_shift_k = 0;

        if (has_bitwise_ptr_op_on(r.code, bname)) has_bitwise_ptr_op = true;
        if (has_byte_cast_on(r.code, bname)) has_byte_ptr_use = true;

        // Direct bounded call
        DirectBaseArgCtx dctx{bname};
        BoundedCallResult dcall = match_bounded_call(a, r, idx, recs, body_indent, match_direct_base_arg_cb, &dctx);
        if (dcall.matched) {
          if (dcall.void_mem) {
            if (!void_mem_sizes.push(a, dcall.size)) return -HEX_ERR_OOM;
          } else if (dcall.byte_oriented) {
            has_byte_ptr_use = true;
          }
          Escape esc{};
          esc.key = key;
          esc.hi = key + static_cast<int64_t>(dcall.size);
          esc.bounded = true;
          esc.byte_oriented = dcall.byte_oriented && !dcall.void_mem;
          esc.void_mem_size = dcall.void_mem ? dcall.size : 0u;
          if (!escapes.push(a, esc)) return -HEX_ERR_OOM;
          continue;
        }

        // Direct byte-oriented call
        ByteCallResult db = classify_direct_byte_call_arg(a, r.code, bname);
        if (db.matched) {
          if (db.is_void_mem) {
            uint32_t vsz = 0u;
            if (resolve_const_size(db.size_expr, recs, idx, r.indent, &vsz)) {
              if (!void_mem_sizes.push(a, vsz)) return -HEX_ERR_OOM;
            } else {
              has_byte_ptr_use = true;
            }
          } else {
            has_byte_ptr_use = true;
          }
        }

        // Direct dynamic deref on base
        if (contains_cstr(r.code, "*(", 2u)) {
          Str dtype{}, drest{};
          if (match_dyn_deref(r.code, bname, &dtype, &drest)) {
            uint32_t dw = type_width_of(dtype);
            if (dw > 0u) {
              if (!indirect_accesses.push(a, IndirectAcc{dw, dtype})) return -HEX_ERR_OOM;
              if (!matches_scaled_idx(drest, dw)) has_unscaled_dyn = true;
            } else {
              has_byte_ptr_use = true;
            }
          }
        }

        Str target_reg{};
        if (match_target_assign_base(r.code, bname, &target_reg)) {
          // Dead pure address assignment
          uint32_t eq_at = 0u;
          while (eq_at < r.code.n && r.code.p[eq_at] != '=') ++eq_at;
          if (eq_at < r.code.n && r.code.n > 0u && r.code.p[r.code.n - 1u] == ';') {
            Str rhs_clean = strip_casts_and_parens(Str{r.code.p + eq_at + 1u, r.code.n - eq_at - 2u});
            if (!rhs_clean.empty() && match_exact_base_arg(rhs_clean, bname)) {
              for (uint32_t ni = 0u; ni < noop_sp_restores.len; ++ni) recs[noop_sp_restores[ni]].removed = 1u;
              bool reg_dead = is_reg_dead_after_in_block(recs, idx + 1u, target_reg, r.indent, body_indent, static_cast<int32_t>(idx));
              for (uint32_t ni = 0u; ni < noop_sp_restores.len; ++ni) recs[noop_sp_restores[ni]].removed = 0u;
              if (reg_dead) {
                r.removed = 1u;
                r.folded_removed = 1u;
                if (noop_sp_restores.len > 0u && !dead_noop_sp_saves.push(a, idx)) return -HEX_ERR_OOM;
                continue;
              }
            }
          }

          // Fast path: bounded call arg(s) in same basic block
          bool bounded_ok = false;
          uint32_t max_sz = 0u;
          bool any_strict_byte = false;
          AVec<uint32_t> local_void_sz{};
          bool all_bounded = true;
          int32_t last_use_idx = -1;
          AVec<Str> b_holding{};
          if (!b_holding.push(a, target_reg)) return -HEX_ERR_OOM;

          for (uint32_t j = idx + 1u; j < recs.len; ++j) {
            const WorkRec& x = recs[j];
            if (x.removed) continue;
            if (x.indent != r.indent || x.frame_adjust || is_ctrl_or_label(x.code)) break;
            bool hit_any = false;
            for (uint32_t hi = 0u; hi < b_holding.len; ++hi) {
              if (contains_substr(x.code, b_holding[hi]) && has_ident_word(x.code, b_holding[hi])) {
                hit_any = true;
                break;
              }
            }
            if (!hit_any) continue;
            Str x_dst{}, x_rhs{};
            bool is_x_assign = match_assign_stmt(x.code, &x_dst, &x_rhs);
            if (!is_x_assign) {
              bool mut_held = false;
              for (uint32_t hi = 0u; hi < b_holding.len; ++hi) {
                if (has_mut_re(x.code, b_holding[hi])) { mut_held = true; break; }
              }
              if (mut_held) { all_bounded = false; break; }
            }
            if (is_x_assign) {
              Str rhs_tr = str_trim(x_rhs);
              Str copy_src{};
              if (match_simple_copy(rhs_tr, &copy_src) && vec_has_str(b_holding, copy_src) &&
                  !x_dst.eq_c("sp") && !(fp_x29.valid && x_dst.eq_c("x29"))) {
                if (!vec_add_unique_str(a, b_holding, x_dst)) return -HEX_ERR_OOM;
                continue;
              }
              if (vec_has_str(b_holding, x_dst)) {
                bool rhs_uses_held = false;
                for (uint32_t hi = 0u; hi < b_holding.len; ++hi) {
                  if (contains_substr(rhs_tr, b_holding[hi]) && has_ident_word(rhs_tr, b_holding[hi])) {
                    rhs_uses_held = true;
                    break;
                  }
                }
                if (!rhs_uses_held) {
                  vec_erase_str(b_holding, x_dst);
                  if (b_holding.len == 0u) break;
                  continue;
                }
              }
            }
            HoldingArgCtx hctx{&b_holding};
            BoundedCallResult mcall = match_bounded_call(a, x, j, recs, body_indent, match_holding_arg_cb, &hctx);
            if (mcall.matched) {
              if (mcall.size > max_sz) max_sz = mcall.size;
              if (mcall.void_mem) {
                if (!local_void_sz.push(a, mcall.size)) return -HEX_ERR_OOM;
              } else if (mcall.byte_oriented) {
                any_strict_byte = true;
              }
              last_use_idx = static_cast<int32_t>(j);
              if (is_x_assign && vec_has_str(b_holding, x_dst)) {
                vec_erase_str(b_holding, x_dst);
                if (b_holding.len == 0u) break;
              }
              continue;
            }
            all_bounded = false;
            break;
          }
          if (all_bounded && last_use_idx >= 0) {
            bool all_dead = true;
            for (uint32_t hi = 0u; hi < b_holding.len; ++hi) {
              if (!is_reg_dead_after_in_block(recs, static_cast<uint32_t>(last_use_idx) + 1u,
                                              b_holding[hi], r.indent, body_indent, static_cast<int32_t>(idx))) {
                all_dead = false;
                break;
              }
            }
            if (all_dead) bounded_ok = true;
          }
          if (bounded_ok) {
            if (any_strict_byte) has_byte_ptr_use = true;
            for (uint32_t vi = 0u; vi < local_void_sz.len; ++vi) {
              if (!void_mem_sizes.push(a, local_void_sz[vi])) return -HEX_ERR_OOM;
            }
            Escape esc{};
            esc.key = key;
            esc.hi = key + static_cast<int64_t>(max_sz);
            esc.bounded = true;
            esc.byte_oriented = any_strict_byte;
            esc.void_mem_size = 0u;
            if (!escapes.push(a, esc)) return -HEX_ERR_OOM;
            continue;
          }

          // Full 2-pass tracking
          AVec<Str> holding{};
          AVec<Str> derived{};
          for (int pass = 0; pass < 2; ++pass) {
            uint32_t k_start = (pass != 0) ? 0u : idx;
            for (uint32_t k = k_start; k < recs.len; ++k) {
              const WorkRec& x = recs[k];
              if (x.removed) continue;
              if (k == idx) {
                if (!vec_add_unique_str(a, holding, target_reg)) return -HEX_ERR_OOM;
                continue;
              }
              if (holding.len == 0u && derived.len == 0u) continue;
              Str x_dst{}, x_rhs{};
              bool is_x_assign = contains_cstr(x.code, "=", 1u) && match_assign_stmt(x.code, &x_dst, &x_rhs);
              Str rhs_for_use = is_x_assign ? x_rhs : x.code;
              bool hit_holding = false;
              bool has_deref = contains_cstr(x.code, "*(", 2u);

              for (uint32_t hi = 0u; hi < holding.len; ++hi) {
                Str v = holding[hi];
                Str used_code = (is_x_assign && x_dst.eq(v)) ? rhs_for_use : x.code;
                if (!contains_substr(used_code, v) || !has_ident_word(used_code, v)) continue;
                hit_holding = true;
                if (has_below_expr(used_code, v)) {
                  if (v.eq_c("sp") || (is_x_assign && !is_pure_deref_expr(x_rhs)) ||
                      !check_inframe_const_neg_offsets(used_code, v, key, main_d, &neg_shift_k)) {
                    return 0; // bail
                  }
                }
                if (pass == 0) {
                  if (has_bitwise_ptr_op_on(used_code, v)) has_bitwise_ptr_op = true;
                  if (has_byte_cast_on(used_code, v)) has_byte_ptr_use = true;
                  ByteCallResult xb = classify_direct_byte_call_arg(a, x.code, v);
                  if (xb.matched) {
                    if (xb.is_void_mem) {
                      uint32_t vsz = 0u;
                      if (resolve_const_size(xb.size_expr, recs, k, x.indent, &vsz)) {
                        if (!void_mem_sizes.push(a, vsz)) return -HEX_ERR_OOM;
                      } else {
                        has_byte_ptr_use = true;
                      }
                    } else {
                      has_byte_ptr_use = true;
                    }
                  }
                  if (has_deref) {
                    for (uint32_t dp = 0u; dp < x.code.n; ) {
                      Str dt{}, dr{};
                      uint32_t dend = 0u;
                      if (match_deref_cast_global_at(x.code, dp, &dt, &dr, &dend)) {
                        uint32_t dw = type_width_of(dt);
                        if (dw > 0u && contains_substr(dr, v) && has_ident_word(dr, v)) {
                          if (!indirect_accesses.push(a, IndirectAcc{dw, dt})) return -HEX_ERR_OOM;
                        }
                        dp = dend;
                      } else {
                        ++dp;
                      }
                    }
                  }
                }
              }
              if (pass == 0 && derived.len > 0u && has_deref) {
                for (uint32_t di = 0u; di < derived.len; ++di) {
                  Str dv = derived[di];
                  if (!contains_substr(x.code, dv) || !has_ident_word(x.code, dv)) continue;
                  for (uint32_t dp = 0u; dp < x.code.n; ) {
                    Str dt{}, dr{};
                    uint32_t dend = 0u;
                    if (match_deref_cast_global_at(x.code, dp, &dt, &dr, &dend)) {
                      uint32_t dw = type_width_of(dt);
                      if (dw > 0u && contains_substr(dr, dv) && has_ident_word(dr, dv)) {
                        if (!indirect_accesses.push(a, IndirectAcc{dw, dt})) return -HEX_ERR_OOM;
                      }
                      dp = dend;
                    } else {
                      ++dp;
                    }
                  }
                }
              }
              if (!is_x_assign) {
                // Remove variables mutated via compound assign / ++ / -- (e.g. `sum += 4;`) from `holding`
                for (uint32_t hi = holding.len; hi > 0u; --hi) {
                  Str hv = holding[hi - 1u];
                  if (contains_substr(x.code, hv) && has_mut_re(x.code, hv)) {
                    vec_erase_str(holding, hv);
                    if (pass == 0) {
                      if (!vec_add_unique_str(a, derived, hv)) return -HEX_ERR_OOM;
                    }
                  }
                }
                continue;
              }
              Str rhs_tr = str_trim(x_rhs);
              Str cm_src{};
              if (match_simple_copy(rhs_tr, &cm_src) && vec_has_str(holding, cm_src)) {
                if (!vec_add_unique_str(a, holding, x_dst)) return -HEX_ERR_OOM;
                vec_erase_str(derived, x_dst);
              } else {
                vec_erase_str(holding, x_dst);
                if (pass == 0 && hit_holding) {
                  Str alhs{}, arest{};
                  if (match_add_expr(rhs_tr, &alhs, &arest) &&
                      (vec_has_str(holding, alhs) || vec_has_str(holding, str_trim(arest)))) {
                    if (!vec_add_unique_str(a, derived, x_dst)) return -HEX_ERR_OOM;
                  } else {
                    vec_erase_str(derived, x_dst);
                  }
                } else {
                  vec_erase_str(derived, x_dst);
                }
              }
            }
          }
        }

        if (neg_shift_k > 0) has_byte_ptr_use = true;
        Escape esc{};
        esc.key = key - neg_shift_k;
        esc.hi = kInfPos;
        esc.bounded = false;
        esc.byte_oriented = has_byte_ptr_use;
        esc.void_mem_size = 0u;
        if (!escapes.push(a, esc)) return -HEX_ERR_OOM;
      }
    }
  }

  // Empty frame fast exit (line 2014)
  if (accesses.len == 0u && escapes.len == 0u) {
    uint32_t ec = 0u;
    uint32_t slen = 0u;
    auto push_edit = [&](uint32_t rec_idx, uint8_t flags, Str new_str) -> bool {
      if (ec >= args->out_edits_cap) return false;
      HexFrameRecEdit& ed = args->out_edits[ec++];
      ed.rec_idx = rec_idx;
      ed.edit_flags = flags;
      ed.reserved[0] = ed.reserved[1] = ed.reserved[2] = 0u;
      if (flags & HEX_FRAME_EF_CODE) {
        if (!write_out_str(args->out_str_buf, args->out_str_cap, &slen, new_str, &ed.str_off, &ed.str_len)) {
          return false;
        }
      } else {
        ed.str_off = 0u;
        ed.str_len = 0u;
      }
      return true;
    };
    if (!push_edit(static_cast<uint32_t>(frame_at), HEX_FRAME_EF_OMIT, {})) return -HEX_ERR_OOM;
    if (!push_edit(static_cast<uint32_t>(sp_at), HEX_FRAME_EF_OMIT, {})) return -HEX_ERR_OOM;
    for (uint32_t i = 0u; i < recs.len; ++i) {
      const WorkRec& r = recs[i];
      if (r.removed) {
        if (!push_edit(r.orig_idx, HEX_FRAME_EF_REMOVED, {})) return -HEX_ERR_OOM;
      } else if (r.frame_adjust) {
        if (!push_edit(r.orig_idx, HEX_FRAME_EF_OMIT, {})) return -HEX_ERR_OOM;
      } else if (!r.code.eq(r.orig_code)) {
        if (!push_edit(r.orig_idx, HEX_FRAME_EF_CODE, r.code)) return -HEX_ERR_OOM;
      }
    }
    *args->out_edit_count = ec;
    *args->out_decl_count = 0u;
    *args->out_str_len = slen;
    *args->out_sp_at = static_cast<uint32_t>(sp_at);
    *args->out_sp_left = 0u;
    return 1;
  }

  // Lane 4: main_d == 0 negative-offset (sp - K) frame support.
  // Keep delta[i] == 0 and real main_d == 0 for all key math, fp_x29, and DWARF SP_POST;
  // use separate virtual_d = align16(max_neg) strictly for non-negative naming, frameSlot,
  // DWARF lower-bound filtering, and alignment bounds.
  int64_t virtual_d = main_d;
  if (main_d == 0) {
    constexpr int64_t kMaxNegFrameBytes = 4096;
    int64_t max_neg = 0;
    for (uint32_t ai = 0u; ai < accesses.len; ++ai) {
      const Access& acc = accesses[ai];
      const int64_t w64 = static_cast<int64_t>(acc.w);
      if (acc.key < -kMaxNegFrameBytes || acc.key >= 0 || acc.key + w64 > 0) {
        return 0;
      }
      if (-acc.key > max_neg) max_neg = -acc.key;
    }
    for (uint32_t ei = 0u; ei < escapes.len; ++ei) {
      const Escape& esc = escapes[ei];
      if (esc.key < -kMaxNegFrameBytes || esc.key >= 0) {
        return 0;
      }
      if (esc.bounded && esc.hi > 0) {
        return 0;
      }
      if (-esc.key > max_neg) max_neg = -esc.key;
    }
    if (max_neg <= 0 || max_neg > kMaxNegFrameBytes) return 0;
    virtual_d = (max_neg + 15) & ~int64_t{15};
  }

  // Check negative pointer dereference
  bool has_neg_ptr_deref = false;
  if (escapes.len > 0u) {
    for (uint32_t ri = 0u; ri < recs.len && !has_neg_ptr_deref; ++ri) {
      const WorkRec& r = recs[ri];
      if (r.removed || !contains_cstr(r.code, "(uintptr_t)", 11u)) continue;
      for (uint32_t pos = 0u; pos < r.code.n; ) {
        Str var{};
        int64_t neg_off = -1;
        uint32_t end = 0u;
        if (match_neg_const_deref_at(r.code, pos, &var, &neg_off, &end)) {
          if (!var.eq_c("sp") && !(fp_x29.valid && var.eq_c("x29"))) {
            if (!(neg_off > 0 && is_safe_post_inc_neg_deref(recs, ri, var, neg_off))) {
              has_neg_ptr_deref = true;
              break;
            }
          }
          pos = end;
        } else {
          ++pos;
        }
      }
    }
  }

  // Step 4: which slots become variables
  AVec<SlotInfo> slots{};
  for (uint32_t ai = 0u; ai < accesses.len; ++ai) {
    const Access& acc = accesses[ai];
    int32_t found = -1;
    for (uint32_t si = 0u; si < slots.len; ++si) {
      if (slots[si].key == acc.key) { found = static_cast<int32_t>(si); break; }
    }
    if (found < 0) {
      SlotInfo s{};
      s.key = acc.key;
      s.w = acc.w;
      s.ok = true;
      if (!s.types.push(a, acc.type)) return -HEX_ERR_OOM;
      if (!s.acc_idxs.push(a, ai)) return -HEX_ERR_OOM;
      if (!slots.push(a, s)) return -HEX_ERR_OOM;
    } else {
      SlotInfo& s = slots[static_cast<uint32_t>(found)];
      if (s.w != acc.w) s.ok = false;
      if (!vec_add_unique_str(a, s.types, acc.type)) return -HEX_ERR_OOM;
      if (!s.acc_idxs.push(a, ai)) return -HEX_ERR_OOM;
    }
  }
  // Sort slots by key ascending (insertion sort)
  for (uint32_t i = 1u; i < slots.len; ++i) {
    SlotInfo tmp = slots[i];
    uint32_t j = i;
    while (j > 0u && slots[j - 1u].key > tmp.key) {
      slots[j] = slots[j - 1u];
      --j;
    }
    slots[j] = tmp;
  }
  for (uint32_t i = 0u; i < slots.len; ++i) {
    for (uint32_t j = i + 1u; j < slots.len && slots[j].key < slots[i].key + static_cast<int64_t>(slots[i].w); ++j) {
      slots[i].ok = false;
      slots[j].ok = false;
    }
    if (slots[i].types.len > 1u) {
      for (uint32_t ti = 0u; ti < slots[i].types.len; ++ti) {
        if (is_float_type(slots[i].types[ti])) { slots[i].ok = false; break; }
      }
    }
  }

  AVec<uint32_t> bounded_esc_idxs{};
  AVec<uint32_t> unbounded_esc_idxs{};
  for (uint32_t ei = 0u; ei < escapes.len; ++ei) {
    if (has_neg_ptr_deref || !escapes[ei].bounded) {
      if (!unbounded_esc_idxs.push(a, ei)) return -HEX_ERR_OOM;
    } else {
      if (!bounded_esc_idxs.push(a, ei)) return -HEX_ERR_OOM;
    }
  }
  int64_t unbounded_min = kInfPos;
  if (has_neg_ptr_deref) {
    unbounded_min = kInfNeg;
  } else if (unbounded_esc_idxs.len > 0u) {
    for (uint32_t i = 0u; i < unbounded_esc_idxs.len; ++i) {
      int64_t ek = escapes[unbounded_esc_idxs[i]].key;
      if (ek < unbounded_min) unbounded_min = ek;
    }
  }

  auto is_slot_escaped = [&](const SlotInfo& s) -> bool {
    if (s.key + static_cast<int64_t>(s.w) > unbounded_min) return true;
    for (uint32_t i = 0u; i < bounded_esc_idxs.len; ++i) {
      const Escape& e = escapes[bounded_esc_idxs[i]];
      if (s.key < e.hi && e.key < s.key + static_cast<int64_t>(s.w)) return true;
    }
    return false;
  };

  // Precompute first assignment index for callee-saved registers
  struct FirstWrite { Str reg; uint32_t idx; };
  AVec<FirstWrite> first_writes{};
  for (uint32_t i = 0u; i < recs.len; ++i) {
    const WorkRec& x = recs[i];
    if (is_decl(x) || x.removed) continue;
    uint32_t p = 0u;
    if (x.code.n > 0u && is_ident_start(x.code.p[0])) {
      while (p < x.code.n && is_ident_char(x.code.p[p])) ++p;
      Str wreg{x.code.p, p};
      while (p < x.code.n && is_ws(x.code.p[p])) ++p;
      if (p < x.code.n && x.code.p[p] == '=' && is_callee_saved_reg(wreg)) {
        bool seen = false;
        for (uint32_t fi = 0u; fi < first_writes.len; ++fi) {
          if (first_writes[fi].reg.eq(wreg)) { seen = true; break; }
        }
        if (!seen) {
          if (!first_writes.push(a, FirstWrite{wreg, i})) return -HEX_ERR_OOM;
        }
      }
    }
  }

  auto is_spill = [&](const SlotInfo& s) -> bool {
    uint32_t store_cnt = 0u;
    uint32_t store_ai = 0u;
    for (uint32_t k = 0u; k < s.acc_idxs.len; ++k) {
      if (accesses[s.acc_idxs[k]].is_store) { ++store_cnt; store_ai = s.acc_idxs[k]; }
    }
    if (store_cnt != 1u) return false;
    const Access& st = accesses[store_ai];
    const WorkRec& sr = recs[st.rec_idx];
    Str reg{};
    if (!match_store_rhs_ident(sr.code, &reg) || !is_callee_saved_reg(reg)) return false;
    if (!has_unstructured && sr.indent != body_indent) return false;
    for (uint32_t fi = 0u; fi < first_writes.len; ++fi) {
      if (first_writes[fi].reg.eq(reg)) {
        if (first_writes[fi].idx < st.rec_idx) return false;
        break;
      }
    }
    for (uint32_t k = 0u; k < s.acc_idxs.len; ++k) {
      const Access& acc = accesses[s.acc_idxs[k]];
      if (!acc.is_store && !match_load_deref_of(recs[acc.rec_idx].code, reg)) return false;
    }
    return true;
  };

  AVec<uint32_t> chosen_slot_idxs{};
  for (uint32_t si = 0u; si < slots.len; ++si) {
    if (slots[si].ok && (!is_slot_escaped(slots[si]) || is_spill(slots[si]))) {
      if (!chosen_slot_idxs.push(a, si)) return -HEX_ERR_OOM;
    }
  }
  auto is_chosen_key = [&](int64_t k) -> bool {
    for (uint32_t i = 0u; i < chosen_slot_idxs.len; ++i) {
      if (slots[chosen_slot_idxs[i]].key == k) return true;
    }
    return false;
  };

  AVec<uint32_t> rest_idxs{};
  for (uint32_t ai = 0u; ai < accesses.len; ++ai) {
    if (!is_chosen_key(accesses[ai].key)) {
      if (!rest_idxs.push(a, ai)) return -HEX_ERR_OOM;
    }
  }

  // Step 4.1: Normalize & validate DWARF DW_TAG_variable descriptors (Section 2B / 4 #2)
  struct NormDwarfVar {
    int64_t  lo;
    int64_t  hi;
    uint32_t byte_size;
    uint32_t elem_size;
    Str      name;
    Str      c_type;
    uint8_t  flags;
    bool     valid;
  };
  AVec<NormDwarfVar> dwarf_vars{};
  if (args->dwarf_var_count > 0u && virtual_d > 0) {
    for (uint32_t di = 0u; di < args->dwarf_var_count; ++di) {
      const HexFrameDwarfVar& dv = args->dwarf_vars[di];
      if (dv.byte_size == 0u || dv.byte_size > 65536u || dv.name_len == 0u) continue;
      int64_t dlo = kInfPos;
      if (dv.base_kind == HEX_FRAME_DWARF_BASE_CFA) {
        dlo = static_cast<int64_t>(dv.offset);
      } else if (dv.base_kind == HEX_FRAME_DWARF_BASE_SP_POST) {
        dlo = static_cast<int64_t>(dv.offset) - main_d;
      } else if (dv.base_kind == HEX_FRAME_DWARF_BASE_FP) {
        if (!fp_x29.valid) continue;
        dlo = fp_x29.key + static_cast<int64_t>(dv.offset);
      } else {
        continue;
      }
      int64_t dhi = dlo + static_cast<int64_t>(dv.byte_size);
      if (dlo < -virtual_d || dhi > 0 || dhi <= dlo) continue;
      Str dname{args->dwarf_str_buf + dv.name_off, dv.name_len};
      if (!is_plain_ident(dname)) continue;
      Str dtype = dv.type_len > 0u ? Str{args->dwarf_str_buf + dv.type_off, dv.type_len} : Str{nullptr, 0u};
      NormDwarfVar ndv{dlo, dhi, dv.byte_size, dv.elem_size, dname, dtype, dv.flags, true};
      if (!dwarf_vars.push(a, ndv)) return -HEX_ERR_OOM;
    }
    // Drop overlapping sibling DW_TAG_lexical_block DWARF vars back to heuristic splitting
    for (uint32_t i = 0u; i < dwarf_vars.len; ++i) {
      for (uint32_t j = i + 1u; j < dwarf_vars.len; ++j) {
        if (dwarf_vars[i].lo < dwarf_vars[j].hi && dwarf_vars[j].lo < dwarf_vars[i].hi) {
          dwarf_vars[i].valid = false;
          dwarf_vars[j].valid = false;
        }
      }
    }
    // Attach DWARF names to matching non-escaped chosen scalar slots
    for (uint32_t ci = 0u; ci < chosen_slot_idxs.len; ++ci) {
      SlotInfo& s = slots[chosen_slot_idxs[ci]];
      for (uint32_t di = 0u; di < dwarf_vars.len; ++di) {
        const NormDwarfVar& dv = dwarf_vars[di];
        if (!dv.valid || (dv.flags & (HEX_FRAME_DWARF_IS_ARRAY | HEX_FRAME_DWARF_IS_STRUCT)) != 0u) continue;
        if (dv.lo == s.key && dv.byte_size == s.w) {
          s.dwarf_name = dv.name;
          s.dwarf_type = dv.c_type;
          s.dwarf_is_signed = (dv.flags & HEX_FRAME_DWARF_IS_SIGNED) != 0u;
          break;
        }
      }
    }
  }

  // Step 4.2: Disjoint per-range typed BYREF sub-regions (scalar, array, ABI-aligned struct, localized raw)
  struct SubRegionEx {
    SubRegion      sr;
    AVec<uint32_t> acc_idxs;
  };
  AVec<SubRegionEx> sub_regions{};
  AVec<uint32_t> main_esc_idxs{};
  for (uint32_t ei = 0u; ei < escapes.len; ++ei) {
    if (!main_esc_idxs.push(a, ei)) return -HEX_ERR_OOM;
  }

  if (!has_neg_ptr_deref && escapes.len > 0u) {
    struct Interval {
      int64_t        lo;
      int64_t        hi;
      bool           byte_oriented;
      bool           from_unbounded;
      AVec<uint32_t> escs;
    };
    AVec<Interval> intervals{};

    // (a) Merge overlapping bounded escapes into disjoint intervals
    if (bounded_esc_idxs.len > 0u) {
      AVec<uint32_t> sorted_b{};
      for (uint32_t i = 0u; i < bounded_esc_idxs.len; ++i) {
        if (!sorted_b.push(a, bounded_esc_idxs[i])) return -HEX_ERR_OOM;
      }
      for (uint32_t i = 1u; i < sorted_b.len; ++i) {
        uint32_t tmp = sorted_b[i];
        const Escape& et = escapes[tmp];
        uint32_t j = i;
        while (j > 0u) {
          const Escape& ep = escapes[sorted_b[j - 1u]];
          if (ep.key > et.key || (ep.key == et.key && ep.hi > et.hi)) {
            sorted_b[j] = sorted_b[j - 1u];
            --j;
          } else break;
        }
        sorted_b[j] = tmp;
      }
      for (uint32_t i = 0u; i < sorted_b.len; ++i) {
        uint32_t ei = sorted_b[i];
        const Escape& e = escapes[ei];
        if (intervals.len > 0u && e.key < intervals[intervals.len - 1u].hi) {
          Interval& last = intervals[intervals.len - 1u];
          if (e.hi > last.hi) last.hi = e.hi;
          if (e.byte_oriented) last.byte_oriented = true;
          if (!last.escs.push(a, ei)) return -HEX_ERR_OOM;
        } else {
          Interval iv{};
          iv.lo = e.key;
          iv.hi = e.hi;
          iv.byte_oriented = e.byte_oriented;
          iv.from_unbounded = false;
          if (!iv.escs.push(a, ei)) return -HEX_ERR_OOM;
          if (!intervals.push(a, iv)) return -HEX_ERR_OOM;
        }
      }
    }

    // (b) Isolate disjoint unbounded escapes when there are no dynamic/indirect accesses
    //     that could cross neighbor boundaries (e.g. multiple local structs passed to user callees).
    if (!has_unscaled_dyn && indirect_accesses.len == 0u && unbounded_esc_idxs.len >= 2u) {
      AVec<int64_t> ukeys{};
      for (uint32_t i = 0u; i < unbounded_esc_idxs.len; ++i) {
        int64_t uk = escapes[unbounded_esc_idxs[i]].key;
        if (uk >= 0) continue;
        bool seen = false;
        for (uint32_t k = 0u; k < ukeys.len; ++k) if (ukeys[k] == uk) { seen = true; break; }
        if (!seen) {
          if (!ukeys.push(a, uk)) return -HEX_ERR_OOM;
        }
      }
      for (uint32_t i = 1u; i < ukeys.len; ++i) {
        int64_t tmp = ukeys[i];
        uint32_t j = i;
        while (j > 0u && ukeys[j - 1u] > tmp) { ukeys[j] = ukeys[j - 1u]; --j; }
        ukeys[j] = tmp;
      }
      // Partition [u_i, u_{i+1}) when no access or bounded escape straddles the boundary u_{i+1}
      for (uint32_t i = 0u; i + 1u < ukeys.len; ++i) {
        int64_t lo = ukeys[i];
        int64_t hi = ukeys[i + 1u];
        if (lo >= 0 || hi > 0 || hi <= lo) continue;
        bool straddles = false;
        for (uint32_t ri = 0u; ri < rest_idxs.len && !straddles; ++ri) {
          const Access& acc = accesses[rest_idxs[ri]];
          int64_t a_hi = acc.key + static_cast<int64_t>(acc.w);
          if ((acc.key < lo && a_hi > lo) || (acc.key < hi && a_hi > hi)) straddles = true;
        }
        for (uint32_t bi = 0u; bi < bounded_esc_idxs.len && !straddles; ++bi) {
          const Escape& be = escapes[bounded_esc_idxs[bi]];
          if (be.key < hi && be.hi > lo) straddles = true;
        }
        if (straddles) continue;
        Interval iv{};
        iv.lo = lo;
        iv.hi = hi;
        iv.byte_oriented = false;
        iv.from_unbounded = true;
        for (uint32_t ui = 0u; ui < unbounded_esc_idxs.len; ++ui) {
          uint32_t ei = unbounded_esc_idxs[ui];
          if (escapes[ei].key == lo) {
            if (escapes[ei].byte_oriented) iv.byte_oriented = true;
            if (!iv.escs.push(a, ei)) return -HEX_ERR_OOM;
          }
        }
        if (iv.escs.len > 0u) {
          if (!intervals.push(a, iv)) return -HEX_ERR_OOM;
        }
      }
    }

    auto find_matching_dwarf = [&](int64_t lo, int64_t hi) -> const NormDwarfVar* {
      for (uint32_t di = 0u; di < dwarf_vars.len; ++di) {
        if (dwarf_vars[di].valid && dwarf_vars[di].lo == lo && dwarf_vars[di].hi == hi) {
          return &dwarf_vars[di];
        }
      }
      return nullptr;
    };

    auto pick_scalar_type = [&](uint32_t w, const AVec<Str>& ts, bool has_fl, const NormDwarfVar* dv) -> Str {
      if (has_fl) return ts[0];
      bool prefer_signed = dv && (dv->flags & HEX_FRAME_DWARF_IS_SIGNED) != 0u;
      if (w == 1u) {
        bool all_s = prefer_signed;
        if (!all_s) {
          all_s = true;
          for (uint32_t i = 0u; i < ts.len; ++i) if (!ts[i].eq_c("int8_t")) { all_s = false; break; }
        }
        return all_s ? str_c("int8_t") : str_c("uint8_t");
      }
      if (w == 2u) {
        bool all_s = prefer_signed;
        if (!all_s) {
          all_s = true;
          for (uint32_t i = 0u; i < ts.len; ++i) if (!ts[i].eq_c("int16_t")) { all_s = false; break; }
        }
        return all_s ? str_c("int16_t") : str_c("uint16_t");
      }
      if (w == 4u) {
        bool all_s = prefer_signed;
        if (!all_s) {
          all_s = true;
          for (uint32_t i = 0u; i < ts.len; ++i) if (!ts[i].eq_c("int32_t") && !ts[i].eq_c("int32")) { all_s = false; break; }
        }
        return all_s ? str_c("int32_t") : str_c("uint32_t");
      }
      if (w == 8u) {
        bool all_s = prefer_signed;
        if (!all_s) {
          all_s = true;
          for (uint32_t i = 0u; i < ts.len; ++i) if (!ts[i].eq_c("int64_t") && !ts[i].eq_c("int64")) { all_s = false; break; }
        }
        return all_s ? str_c("int64_t") : str_c("uint64");
      }
      if (w == 16u) return str_c("uint128");
      return {nullptr, 0u};
    };

    AVec<uint32_t> split_esc_set{};
    AVec<uint32_t> split_acc_set{};
    for (uint32_t ivi = 0u; ivi < intervals.len; ++ivi) {
      const Interval& iv = intervals[ivi];
      if (!iv.from_unbounded && iv.hi > unbounded_min) continue;
      if (iv.lo >= 0 || iv.hi > 0 || iv.hi <= iv.lo) continue;
      AVec<uint32_t> touching{};
      for (uint32_t ri = 0u; ri < rest_idxs.len; ++ri) {
        uint32_t ai = rest_idxs[ri];
        if (vec_has_u32(split_acc_set, ai)) continue;
        const Access& acc = accesses[ai];
        if (acc.key < iv.hi && iv.lo < acc.key + static_cast<int64_t>(acc.w)) {
          if (!touching.push(a, ai)) return -HEX_ERR_OOM;
        }
      }
      if (touching.len == 0u) {
        int64_t sz0 = iv.hi - iv.lo;
        bool all_at_lo0 = (!iv.byte_oriented && !iv.from_unbounded && (sz0 == 4 || sz0 == 8));
        for (uint32_t ei = 0u; ei < iv.escs.len && all_at_lo0; ++ei) {
          if (escapes[iv.escs[ei]].key != iv.lo) all_at_lo0 = false;
        }
        if (all_at_lo0) {
          const NormDwarfVar* dv0 = find_matching_dwarf(iv.lo, iv.hi);
          if (!dv0 || (dv0->flags & (HEX_FRAME_DWARF_IS_ARRAY | HEX_FRAME_DWARF_IS_STRUCT)) == 0u) {
            bool sign0 = dv0 && (dv0->flags & HEX_FRAME_DWARF_IS_SIGNED) != 0u;
            SubRegionEx sre0{};
            sre0.sr.lo = iv.lo;
            sre0.sr.hi = iv.hi;
            sre0.sr.size = sz0;
            sre0.sr.w = static_cast<uint32_t>(sz0);
            sre0.sr.count = 1;
            sre0.sr.elem_type = sz0 == 4 ? (sign0 ? str_c("int32_t") : str_c("uint32_t"))
                                         : (sign0 ? str_c("int64_t") : str_c("uint64"));
            sre0.sr.kind = SubRegionKind::SCALAR;
            sre0.sr.is_byref = true;
            if (dv0) { sre0.sr.from_dwarf = true; sre0.sr.dwarf_name = dv0->name; }
            if (!sub_regions.push(a, sre0)) return -HEX_ERR_OOM;
            for (uint32_t ei = 0u; ei < iv.escs.len; ++ei) {
              if (!split_esc_set.push(a, iv.escs[ei])) return -HEX_ERR_OOM;
            }
          }
        }
        continue;
      }

      bool all_inside = true;
      uint32_t w0 = accesses[touching[0]].w;
      bool single_w = true;
      for (uint32_t ti = 0u; ti < touching.len; ++ti) {
        const Access& acc = accesses[touching[ti]];
        if (acc.key < iv.lo || acc.key + static_cast<int64_t>(acc.w) > iv.hi) { all_inside = false; break; }
        if (acc.w != w0) single_w = false;
      }
      if (!all_inside) continue;

      int64_t size = iv.hi - iv.lo;
      const NormDwarfVar* dv = find_matching_dwarf(iv.lo, iv.hi);
      bool has_other_escs_or_rest = (escapes.len > iv.escs.len) || (rest_idxs.len > touching.len);
      SubRegionEx sre{};
      bool accepted = false;

      if (!iv.byte_oriented && single_w && (w0 == 1u || w0 == 2u || w0 == 4u || w0 == 8u || w0 == 16u)) {
        AVec<Str> ts{};
        bool has_fl = false;
        for (uint32_t ti = 0u; ti < touching.len; ++ti) {
          Str ty = accesses[touching[ti]].type;
          if (is_float_type(ty)) has_fl = true;
          if (!vec_add_unique_str(a, ts, ty)) return -HEX_ERR_OOM;
        }
        bool fl_ok = !(has_fl && ts.len > 1u);
        if (fl_ok) {
          Str et = pick_scalar_type(w0, ts, has_fl, dv);
          // Case 1: Scalar BYREF (exact single slot of width w0, all accesses & escapes at iv.lo)
          bool all_at_lo = (size == static_cast<int64_t>(w0));
          for (uint32_t ti = 0u; ti < touching.len && all_at_lo; ++ti) {
            if (accesses[touching[ti]].key != iv.lo) all_at_lo = false;
          }
          for (uint32_t ei = 0u; ei < iv.escs.len && all_at_lo; ++ei) {
            if (escapes[iv.escs[ei]].key != iv.lo) all_at_lo = false;
          }
          if (all_at_lo && !et.empty() && (!dv || (dv->flags & (HEX_FRAME_DWARF_IS_ARRAY | HEX_FRAME_DWARF_IS_STRUCT)) == 0u)) {
            sre.sr.lo = iv.lo;
            sre.sr.hi = iv.hi;
            sre.sr.size = size;
            sre.sr.w = w0;
            sre.sr.count = 1;
            sre.sr.elem_type = et;
            sre.sr.kind = SubRegionKind::SCALAR;
            sre.sr.is_byref = true;
            if (dv) { sre.sr.from_dwarf = true; sre.sr.dwarf_name = dv->name; }
            sre.acc_idxs = touching;
            accepted = true;
          }
          // Case 2: Typed Array BYREF (uniform width w0, aligned accesses & escapes)
          if (!accepted && !et.empty() && size >= static_cast<int64_t>(w0) && (size % static_cast<int64_t>(w0)) == 0) {
            bool all_aligned = true;
            for (uint32_t ti = 0u; ti < touching.len && all_aligned; ++ti) {
              if (((accesses[touching[ti]].key - iv.lo) % static_cast<int64_t>(w0)) != 0) all_aligned = false;
            }
            for (uint32_t ei = 0u; ei < iv.escs.len && all_aligned; ++ei) {
              if (((escapes[iv.escs[ei]].key - iv.lo) % static_cast<int64_t>(w0)) != 0) all_aligned = false;
            }
            if (all_aligned && (w0 >= 2u || has_other_escs_or_rest)) {
              sre.sr.lo = iv.lo;
              sre.sr.hi = iv.hi;
              sre.sr.size = size;
              sre.sr.w = w0;
              sre.sr.count = size / static_cast<int64_t>(w0);
              sre.sr.elem_type = et;
              sre.sr.kind = SubRegionKind::ARRAY;
              sre.sr.is_byref = true;
              if (dv) { sre.sr.from_dwarf = true; sre.sr.dwarf_name = dv->name; }
              sre.acc_idxs = touching;
              accepted = true;
            }
          }
        }
      }

      // Case 3: ABI-aligned Struct BYREF (disjoint non-overlapping mixed-width fields inside iv)
      if (!accepted && !iv.byte_oriented && touching.len >= 2u) {
        struct FieldCand { int64_t rel_off; uint32_t w; bool ok; AVec<Str> types; };
        AVec<FieldCand> fcands{};
        for (uint32_t ti = 0u; ti < touching.len; ++ti) {
          const Access& acc = accesses[touching[ti]];
          int64_t ro = acc.key - iv.lo;
          int32_t fidx = -1;
          for (uint32_t fi = 0u; fi < fcands.len; ++fi) {
            if (fcands[fi].rel_off == ro) { fidx = static_cast<int32_t>(fi); break; }
          }
          if (fidx < 0) {
            FieldCand fc{};
            fc.rel_off = ro;
            fc.w = acc.w;
            fc.ok = true;
            if (!fc.types.push(a, acc.type)) return -HEX_ERR_OOM;
            if (!fcands.push(a, fc)) return -HEX_ERR_OOM;
          } else {
            FieldCand& fc = fcands[static_cast<uint32_t>(fidx)];
            if (fc.w != acc.w) fc.ok = false;
            if (!vec_add_unique_str(a, fc.types, acc.type)) return -HEX_ERR_OOM;
          }
        }
        // Sort fields by rel_off ascending
        for (uint32_t i = 1u; i < fcands.len; ++i) {
          FieldCand tmp = fcands[i];
          uint32_t j = i;
          while (j > 0u && fcands[j - 1u].rel_off > tmp.rel_off) { fcands[j] = fcands[j - 1u]; --j; }
          fcands[j] = tmp;
        }
        bool struct_ok = (fcands.len >= 2u && fcands.len <= 16u);
        for (uint32_t fi = 0u; fi < fcands.len && struct_ok; ++fi) {
          const FieldCand& fc = fcands[fi];
          if (!fc.ok || fc.w == 0u) { struct_ok = false; break; }
          uint32_t al = c_abi_align_of(fc.w);
          if ((fc.rel_off % static_cast<int64_t>(al)) != 0) { struct_ok = false; break; }
          if (fi + 1u < fcands.len && fc.rel_off + static_cast<int64_t>(fc.w) > fcands[fi + 1u].rel_off) {
            struct_ok = false; break;
          }
          bool has_fl = false;
          for (uint32_t k = 0u; k < fc.types.len; ++k) if (is_float_type(fc.types[k])) has_fl = true;
          if (has_fl && fc.types.len > 1u) { struct_ok = false; break; }
        }
        // Every escape in iv must point to offset 0 or an exact field offset
        for (uint32_t ei = 0u; ei < iv.escs.len && struct_ok; ++ei) {
          int64_t erel = escapes[iv.escs[ei]].key - iv.lo;
          if (erel == 0) continue;
          bool hit_f = false;
          for (uint32_t fi = 0u; fi < fcands.len; ++fi) if (fcands[fi].rel_off == erel) { hit_f = true; break; }
          if (!hit_f) struct_ok = false;
        }
        if (struct_ok) {
          AVec<StructField> sfields{};
          for (uint32_t fi = 0u; fi < fcands.len; ++fi) {
            const FieldCand& fc = fcands[fi];
            bool has_fl = false;
            for (uint32_t k = 0u; k < fc.types.len; ++k) if (is_float_type(fc.types[k])) has_fl = true;
            Str ftype = pick_scalar_type(fc.w, fc.types, has_fl, nullptr);
            if (ftype.empty()) { struct_ok = false; break; }
            StrBuf fn_sb{};
            Str off_s = format_i64_dec(a, fc.rel_off);
            if (off_s.empty() || !fn_sb.push_ch(a, 'f') || !fn_sb.push_str(a, off_s)) return -HEX_ERR_OOM;
            StructField sf{fc.rel_off, fc.w, ftype, copy_str_arena(a, fn_sb.view())};
            if (sf.name.empty() || !sfields.push(a, sf)) return -HEX_ERR_OOM;
          }
          if (struct_ok) {
            sre.sr.lo = iv.lo;
            sre.sr.hi = iv.hi;
            sre.sr.size = size;
            sre.sr.w = 1u;
            sre.sr.count = 1;
            sre.sr.kind = SubRegionKind::STRUCT;
            sre.sr.is_byref = true;
            sre.sr.fields = sfields;
            if (dv) { sre.sr.from_dwarf = true; sre.sr.dwarf_name = dv->name; }
            sre.acc_idxs = touching;
            accepted = true;
          }
        }
      }

      // Case 4: Localized raw byte array ONLY for genuinely conflicting/byte-oriented bounded cluster
      // when there are other escapes or accesses outside iv (isolating conflict from neighbors).
      if (!accepted && !iv.from_unbounded && has_other_escs_or_rest && size > 0 && size <= 4096) {
        sre.sr.lo = iv.lo;
        sre.sr.hi = iv.hi;
        sre.sr.size = size;
        sre.sr.w = 1u;
        sre.sr.count = size;
        sre.sr.elem_type = str_c("uint8_t");
        sre.sr.kind = SubRegionKind::RAW;
        sre.sr.is_byref = true;
        if (dv) { sre.sr.from_dwarf = true; sre.sr.dwarf_name = dv->name; }
        sre.acc_idxs = touching;
        accepted = true;
      }

      if (accepted) {
        if (!sub_regions.push(a, sre)) return -HEX_ERR_OOM;
        for (uint32_t ei = 0u; ei < iv.escs.len; ++ei) {
          if (!split_esc_set.push(a, iv.escs[ei])) return -HEX_ERR_OOM;
        }
        for (uint32_t ti = 0u; ti < touching.len; ++ti) {
          if (!split_acc_set.push(a, touching[ti])) return -HEX_ERR_OOM;
        }
      }
    }
    if (sub_regions.len > 0u) {
      AVec<uint32_t> new_rest{};
      for (uint32_t ri = 0u; ri < rest_idxs.len; ++ri) {
        if (!vec_has_u32(split_acc_set, rest_idxs[ri])) {
          if (!new_rest.push(a, rest_idxs[ri])) return -HEX_ERR_OOM;
        }
      }
      rest_idxs = new_rest;
      AVec<uint32_t> new_me{};
      for (uint32_t ei = 0u; ei < main_esc_idxs.len; ++ei) {
        if (!vec_has_u32(split_esc_set, main_esc_idxs[ei])) {
          if (!new_me.push(a, main_esc_idxs[ei])) return -HEX_ERR_OOM;
        }
      }
      main_esc_idxs = new_me;
    }
  }

  bool has_region = false;
  int64_t region_lo = 0;
  int64_t region_size = 0;
  bool region_unbounded = false;
  if (rest_idxs.len > 0u || main_esc_idxs.len > 0u) {
    bool has_unb = has_neg_ptr_deref;
    for (uint32_t i = 0u; i < main_esc_idxs.len && !has_unb; ++i) {
      if (!escapes[main_esc_idxs[i]].bounded) has_unb = true;
    }
    int64_t lo = kInfPos;
    int64_t hi = kInfNeg;
    for (uint32_t i = 0u; i < rest_idxs.len; ++i) {
      const Access& acc = accesses[rest_idxs[i]];
      if (acc.key < lo) lo = acc.key;
      if (acc.key + static_cast<int64_t>(acc.w) > hi) hi = acc.key + static_cast<int64_t>(acc.w);
    }
    for (uint32_t i = 0u; i < main_esc_idxs.len; ++i) {
      const Escape& e = escapes[main_esc_idxs[i]];
      if (e.key < lo) lo = e.key;
      int64_t ehi = e.bounded ? e.hi : e.key;
      if (ehi > hi) hi = ehi;
    }
    if (lo < 0 && hi <= 0) {
      int64_t aligned_lo = has_bitwise_ptr_op ? (((lo - 15) / 16) * 16) : lo;
      int64_t sz = has_unb ? -aligned_lo : (hi - aligned_lo);
      if (sz > 0) {
        has_region = true;
        region_lo = aligned_lo;
        region_size = sz;
        region_unbounded = has_unb;
      }
    }
  }
  if (chosen_slot_idxs.len == 0u && !has_region && sub_regions.len == 0u) return 0;

  // Step 4.5: typed array promotion for stack_buf
  TypedInfo typed{};
  if (has_region && !has_bitwise_ptr_op && !has_byte_ptr_use && !has_unscaled_dyn && (rest_idxs.len > 0u || indirect_accesses.len > 0u)) {
    AVec<uint32_t> all_widths{};
    AVec<Str> all_types{};
    for (uint32_t i = 0u; i < rest_idxs.len; ++i) {
      const Access& acc = accesses[rest_idxs[i]];
      if (!vec_has_u32(all_widths, acc.w)) {
        if (!all_widths.push(a, acc.w)) return -HEX_ERR_OOM;
      }
      if (!vec_add_unique_str(a, all_types, acc.type)) return -HEX_ERR_OOM;
    }
    for (uint32_t i = 0u; i < indirect_accesses.len; ++i) {
      const IndirectAcc& ia = indirect_accesses[i];
      if (!vec_has_u32(all_widths, ia.w)) {
        if (!all_widths.push(a, ia.w)) return -HEX_ERR_OOM;
      }
      if (!vec_add_unique_str(a, all_types, ia.type)) return -HEX_ERR_OOM;
    }
    bool has_void_mem = void_mem_sizes.len > 0u;

    auto can_align_to = [&](uint32_t w) -> bool {
      if (w < 2u || region_size < static_cast<int64_t>(w) || (region_size % static_cast<int64_t>(w)) != 0) return false;
      for (uint32_t i = 0u; i < void_mem_sizes.len; ++i) if ((void_mem_sizes[i] % w) != 0u) return false;
      for (uint32_t i = 0u; i < rest_idxs.len; ++i) {
        if (((accesses[rest_idxs[i]].key - region_lo) % static_cast<int64_t>(w)) != 0) return false;
      }
      for (uint32_t i = 0u; i < main_esc_idxs.len; ++i) {
        const Escape& e = escapes[main_esc_idxs[i]];
        if (((e.key - region_lo) % static_cast<int64_t>(w)) != 0 || e.byte_oriented) return false;
      }
      return true;
    };

    if (all_widths.len == 1u) {
      uint32_t w = all_widths[0];
      if (can_align_to(w) && (!has_void_mem || rest_idxs.len >= 2u)) {
        AVec<Access> rest_accs{};
        if (rest_idxs.len > 0u) {
          for (uint32_t i = 0u; i < rest_idxs.len; ++i) {
            if (!rest_accs.push(a, accesses[rest_idxs[i]])) return -HEX_ERR_OOM;
          }
        }
        Str et = pick_elem_type(w, all_types, rest_idxs.len > 0u ? &rest_accs : nullptr, region_size, a, &oom);
        if (oom) return -HEX_ERR_OOM;
        if (!et.empty()) {
          typed.valid = true;
          typed.elem_type = et;
          typed.w = w;
          typed.count = region_size / static_cast<int64_t>(w);
          typed.lo = region_lo;
          typed.size = region_size;
          typed.mixed = false;
        }
      }
    }

    if (!typed.valid) {
      bool only_wide = true;
      for (uint32_t i = 0u; i < all_widths.len; ++i) if (all_widths[i] < 4u) { only_wide = false; break; }
      int64_t region_end = region_unbounded ? 0 : (region_lo + region_size);
      struct Cand {
        Str      elem_type;
        uint32_t w;
        int64_t  count;
        int64_t  lo;
        int64_t  size;
        int32_t  score;
        int32_t  strict;
        int32_t  padded;
      };
      Cand cands[2];
      uint32_t cand_cnt = 0u;
      const uint32_t ws[2] = {4u, 8u};
      for (uint32_t wi = 0u; wi < 2u; ++wi) {
        uint32_t w = ws[wi];
        int64_t w64 = static_cast<int64_t>(w);
        bool vm_ok = true;
        for (uint32_t i = 0u; i < void_mem_sizes.len; ++i) if ((void_mem_sizes[i] % w) != 0u) { vm_ok = false; break; }
        if (!vm_ok) continue;
        bool esc_ok = true;
        for (uint32_t i = 0u; i < main_esc_idxs.len; ++i) if (escapes[main_esc_idxs[i]].byte_oriented) { esc_ok = false; break; }
        if (!esc_ok) continue;

        int64_t lo_pad = ((region_lo % w64) + w64) % w64;
        int64_t lo_aligned = region_lo - lo_pad;
        if (lo_pad > 0 && (virtual_d == 0 || lo_aligned < -virtual_d)) continue;
        if (lo_pad > 0) {
          bool hit_chosen = false;
          for (uint32_t ci = 0u; ci < chosen_slot_idxs.len; ++ci) {
            const SlotInfo& s = slots[chosen_slot_idxs[ci]];
            if (s.key < region_lo && s.key + static_cast<int64_t>(s.w) > lo_aligned) { hit_chosen = true; break; }
          }
          if (hit_chosen) continue;
        }
        int64_t hi_rem = (region_end - lo_aligned) % w64;
        int64_t hi_pad = (hi_rem == 0) ? 0 : (w64 - hi_rem);
        int64_t hi_aligned = region_end + hi_pad;
        if (hi_aligned > 0) continue;
        if (hi_pad > 0) {
          bool hit_chosen = false;
          for (uint32_t ci = 0u; ci < chosen_slot_idxs.len; ++ci) {
            const SlotInfo& s = slots[chosen_slot_idxs[ci]];
            if (s.key < hi_aligned && s.key + static_cast<int64_t>(s.w) > region_end) { hit_chosen = true; break; }
          }
          if (hit_chosen) continue;
        }
        int64_t size_aligned = hi_aligned - lo_aligned;
        if (size_aligned < w64 || (size_aligned % w64) != 0) continue;

        AVec<Access> matching{};
        AVec<Access> unaligned_rest{};
        for (uint32_t i = 0u; i < rest_idxs.len; ++i) {
          const Access& acc = accesses[rest_idxs[i]];
          if (acc.w == w && ((acc.key - lo_aligned) % w64) == 0) {
            if (!matching.push(a, acc)) return -HEX_ERR_OOM;
          }
          if (((acc.key - lo_aligned) % w64) != 0) {
            if (!unaligned_rest.push(a, acc)) return -HEX_ERR_OOM;
          }
        }
        uint32_t mismatched_ind = 0u;
        for (uint32_t i = 0u; i < indirect_accesses.len; ++i) {
          if (indirect_accesses[i].w != w) ++mismatched_ind;
        }
        uint32_t min_needed = only_wide
          ? ((has_void_mem || mismatched_ind > 0u) ? 2u : 1u)
          : ((rest_idxs.len + 1u) / 2u > 2u ? (rest_idxs.len + 1u) / 2u : 2u);
        if (matching.len < min_needed) continue;

        uint32_t unaligned_esc = 0u;
        for (uint32_t i = 0u; i < main_esc_idxs.len; ++i) {
          if (((escapes[main_esc_idxs[i]].key - lo_aligned) % w64) != 0) ++unaligned_esc;
        }
        bool is_strict = (lo_pad == 0 && hi_pad == 0 && unaligned_rest.len == 0u && unaligned_esc == 0u);

        bool overlaps_matching = false;
        for (uint32_t ui = 0u; ui < unaligned_rest.len && !overlaps_matching; ++ui) {
          const Access& u = unaligned_rest[ui];
          for (uint32_t mi = 0u; mi < matching.len; ++mi) {
            const Access& m = matching[mi];
            if (u.key < m.key + static_cast<int64_t>(m.w) && m.key < u.key + static_cast<int64_t>(u.w)) {
              overlaps_matching = true;
              break;
            }
          }
        }
        if (overlaps_matching) continue;

        AVec<Str> types_at_w{};
        for (uint32_t mi = 0u; mi < matching.len; ++mi) {
          if (!vec_add_unique_str(a, types_at_w, matching[mi].type)) return -HEX_ERR_OOM;
        }
        Str et = pick_elem_type(w, types_at_w, &matching, region_size, a, &oom);
        if (oom) return -HEX_ERR_OOM;
        if (et.empty()) continue;

        int32_t match_score = 0;
        for (uint32_t mi = 0u; mi < matching.len; ++mi) {
          if (is_float_type(matching[mi].type) == is_float_type(et)) ++match_score;
        }
        int32_t hard_unaligned = 0;
        for (uint32_t ui = 0u; ui < unaligned_rest.len; ++ui) {
          const Access& u = unaligned_rest[ui];
          if (((u.key - lo_aligned) % static_cast<int64_t>(u.w)) != 0) ++hard_unaligned;
        }
        int32_t penalty = hard_unaligned + (unaligned_rest.len > 0u ? 1 : 0) +
                          static_cast<int32_t>(unaligned_esc) * 2 + static_cast<int32_t>(mismatched_ind);
        int32_t net_score = match_score - penalty;
        if (!is_strict && net_score < 2) continue;
        cands[cand_cnt++] = Cand{
          et, w, size_aligned / w64, lo_aligned, size_aligned,
          net_score, is_strict ? 0 : 1, (lo_pad > 0 || hi_pad > 0) ? 1 : 0
        };
      }
      if (cand_cnt > 0u) {
        uint32_t best = 0u;
        if (cand_cnt == 2u) {
          const Cand& a0 = cands[0];
          const Cand& b0 = cands[1];
          bool b_better = (b0.score > a0.score) ||
                          (b0.score == a0.score && b0.strict < a0.strict) ||
                          (b0.score == a0.score && b0.strict == a0.strict && b0.padded < a0.padded) ||
                          (b0.score == a0.score && b0.strict == a0.strict && b0.padded == a0.padded && b0.w < a0.w);
          if (b_better) best = 1u;
        }
        typed.valid = true;
        typed.elem_type = cands[best].elem_type;
        typed.w = cands[best].w;
        typed.count = cands[best].count;
        typed.lo = cands[best].lo;
        typed.size = cands[best].size;
        typed.mixed = true;
      }
    }
  }

  // Step 5: rewrite
  StrHashSet used{};
  if (!used.init(a, 128u)) return -HEX_ERR_OOM;
  // Scan ALL body[i].code (including blank/removed) for used identifiers
  for (uint32_t i = 0u; i < total; ++i) {
    Str s = in_code(i);
    uint32_t p = 0u;
    while (p < s.n) {
      if (is_ident_start(s.p[p])) {
        uint32_t ws = p;
        while (p < s.n && is_ident_char(s.p[p])) ++p;
        if (!used.insert(a, Str{s.p + ws, p - ws})) return -HEX_ERR_OOM;
      } else {
        ++p;
      }
    }
  }

  // Allocate names for chosen slots (prefer validated DWARF name when present)
  for (uint32_t ci = 0u; ci < chosen_slot_idxs.len; ++ci) {
    SlotInfo& s = slots[chosen_slot_idxs[ci]];
    StrBuf nb{};
    if (!s.dwarf_name.empty() && !used.has(s.dwarf_name)) {
      if (!nb.push_str(a, s.dwarf_name)) return -HEX_ERR_OOM;
    } else {
      Str hx = format_hex_off(a, s.key + virtual_d);
      if (hx.empty()) return -HEX_ERR_OOM;
      if (!nb.push_c(a, "local_frame_") || !nb.push_str(a, hx)) return -HEX_ERR_OOM;
      while (used.has(nb.view())) {
        if (!nb.push_ch(a, '_')) return -HEX_ERR_OOM;
      }
    }
    Str name = copy_str_arena(a, nb.view());
    if (name.empty() || !used.insert(a, name)) return -HEX_ERR_OOM;
    s.chosen_name = name;
    bool has_fl = false;
    for (uint32_t ti = 0u; ti < s.types.len; ++ti) {
      if (is_float_type(s.types[ti])) { has_fl = true; break; }
    }
    bool want_signed = s.dwarf_is_signed;
    if (!want_signed && !s.dwarf_type.empty()) {
      Str dt = s.dwarf_type;
      if (dt.eq_c("int") || dt.eq_c("signed int") || dt.eq_c("int32_t") ||
          dt.eq_c("long") || dt.eq_c("long long") || dt.eq_c("int64_t") ||
          dt.eq_c("short") || dt.eq_c("int16_t") || dt.eq_c("signed char") || dt.eq_c("int8_t")) {
        want_signed = true;
      }
    }
    if (!has_fl && want_signed) {
      if (s.w == 1u) s.chosen_type = str_c("int8_t");
      else if (s.w == 2u) s.chosen_type = str_c("int16_t");
      else if (s.w == 4u) s.chosen_type = str_c("int32_t");
      else if (s.w == 8u) s.chosen_type = str_c("int64_t");
      else s.chosen_type = s.types[0];
    } else {
      s.chosen_type = s.types[0];
    }
  }

  struct ReplItem {
    uint32_t rec_idx;
    uint32_t at;
    uint32_t len;
    Str      repl;
  };
  AVec<ReplItem> repls{};

  for (uint32_t ci = 0u; ci < chosen_slot_idxs.len; ++ci) {
    const SlotInfo& s = slots[chosen_slot_idxs[ci]];
    for (uint32_t k = 0u; k < s.acc_idxs.len; ++k) {
      const Access& acc = accesses[s.acc_idxs[k]];
      Str rep = s.chosen_name;
      if (!acc.is_store && !acc.type.eq(s.chosen_type)) {
        StrBuf sb{};
        if (!sb.push_c(a, "((") || !sb.push_str(a, acc.type) || !sb.push_ch(a, ')') ||
            !sb.push_str(a, s.chosen_name) || !sb.push_ch(a, ')')) return -HEX_ERR_OOM;
        rep = sb.view();
      }
      if (!repls.push(a, ReplItem{acc.rec_idx, acc.at, acc.len, rep})) return -HEX_ERR_OOM;
    }
  }

  for (uint32_t si = 0u; si < sub_regions.len; ++si) {
    SubRegionEx& sre = sub_regions[si];
    StrBuf nb{};
    if (sre.sr.from_dwarf && !sre.sr.dwarf_name.empty() && !used.has(sre.sr.dwarf_name)) {
      if (!nb.push_str(a, sre.sr.dwarf_name)) return -HEX_ERR_OOM;
    } else if (sre.sr.kind == SubRegionKind::SCALAR) {
      Str hx = format_hex_off(a, sre.sr.lo + virtual_d);
      if (hx.empty() || !nb.push_c(a, "local_var_") || !nb.push_str(a, hx)) return -HEX_ERR_OOM;
      while (used.has(nb.view())) { if (!nb.push_ch(a, '_')) return -HEX_ERR_OOM; }
    } else if (sre.sr.kind == SubRegionKind::STRUCT) {
      Str hx = format_hex_off(a, sre.sr.lo + virtual_d);
      if (hx.empty() || !nb.push_c(a, "local_s_") || !nb.push_str(a, hx)) return -HEX_ERR_OOM;
      while (used.has(nb.view())) { if (!nb.push_ch(a, '_')) return -HEX_ERR_OOM; }
    } else {
      Str idx_s = format_i64_dec(a, static_cast<int64_t>(si + 1u));
      if (idx_s.empty() || !nb.push_c(a, "stack_buf_") || !nb.push_str(a, idx_s)) return -HEX_ERR_OOM;
      while (used.has(nb.view())) { if (!nb.push_ch(a, '_')) return -HEX_ERR_OOM; }
    }
    Str sn = copy_str_arena(a, nb.view());
    if (sn.empty() || !used.insert(a, sn)) return -HEX_ERR_OOM;
    sre.sr.name = sn;

    for (uint32_t k = 0u; k < sre.acc_idxs.len; ++k) {
      const Access& acc = accesses[sre.acc_idxs[k]];
      StrBuf sb{};
      if (sre.sr.kind == SubRegionKind::SCALAR) {
        bool same = acc.is_store || acc.type.eq(sre.sr.elem_type) ||
                    (acc.type.eq_c("uint64_t") && sre.sr.elem_type.eq_c("uint64"));
        if (!same) {
          if (!sb.push_c(a, "((") || !sb.push_str(a, acc.type) || !sb.push_ch(a, ')')) return -HEX_ERR_OOM;
        }
        if (!sb.push_str(a, sn)) return -HEX_ERR_OOM;
        if (!same && !sb.push_ch(a, ')')) return -HEX_ERR_OOM;
      } else if (sre.sr.kind == SubRegionKind::STRUCT) {
        int64_t rel = acc.key - sre.sr.lo;
        const StructField* sf = nullptr;
        for (uint32_t fi = 0u; fi < sre.sr.fields.len; ++fi) {
          if (sre.sr.fields[fi].rel_off == rel) { sf = &sre.sr.fields[fi]; break; }
        }
        if (!sf) {
          if (!sb.push_c(a, "*(") || !sb.push_str(a, acc.type) || !sb.push_c(a, " *)((uint8_t *)&") ||
              !sb.push_str(a, sn)) return -HEX_ERR_OOM;
          if (rel != 0) {
            Str bs = format_i64_dec(a, rel);
            if (bs.empty() || !sb.push_c(a, " + ") || !sb.push_str(a, bs)) return -HEX_ERR_OOM;
          }
          if (!sb.push_ch(a, ')')) return -HEX_ERR_OOM;
        } else {
          bool same = acc.is_store || acc.type.eq(sf->type) ||
                      (acc.type.eq_c("uint64_t") && sf->type.eq_c("uint64"));
          if (!same) {
            if (!sb.push_c(a, "((") || !sb.push_str(a, acc.type) || !sb.push_ch(a, ')')) return -HEX_ERR_OOM;
          }
          if (!sb.push_str(a, sn) || !sb.push_ch(a, '.') || !sb.push_str(a, sf->name)) return -HEX_ERR_OOM;
          if (!same && !sb.push_ch(a, ')')) return -HEX_ERR_OOM;
        }
      } else if (sre.sr.kind == SubRegionKind::RAW) {
        int64_t bo = acc.key - sre.sr.lo;
        if (acc.w == 1u) {
          Str bos = format_i64_dec(a, bo);
          if (bos.empty()) return -HEX_ERR_OOM;
          if (!sb.push_str(a, sn) || !sb.push_ch(a, '[') || !sb.push_str(a, bos) || !sb.push_ch(a, ']')) return -HEX_ERR_OOM;
        } else {
          if (!sb.push_c(a, "*(") || !sb.push_str(a, acc.type) || !sb.push_c(a, " *)(") || !sb.push_str(a, sn)) return -HEX_ERR_OOM;
          if (bo != 0) {
            Str bos = format_i64_dec(a, bo);
            if (bos.empty() || !sb.push_c(a, " + ") || !sb.push_str(a, bos)) return -HEX_ERR_OOM;
          }
          if (!sb.push_ch(a, ')')) return -HEX_ERR_OOM;
        }
      } else {
        int64_t eidx = (acc.key - sre.sr.lo) / static_cast<int64_t>(sre.sr.w);
        Str es = format_i64_dec(a, eidx);
        if (es.empty()) return -HEX_ERR_OOM;
        bool same = acc.is_store || acc.type.eq(sre.sr.elem_type) ||
                    (acc.type.eq_c("uint64_t") && sre.sr.elem_type.eq_c("uint64"));
        if (!same) {
          if (!sb.push_c(a, "((") || !sb.push_str(a, acc.type) || !sb.push_ch(a, ')')) return -HEX_ERR_OOM;
        }
        if (!sb.push_str(a, sn) || !sb.push_ch(a, '[') || !sb.push_str(a, es) || !sb.push_ch(a, ']')) return -HEX_ERR_OOM;
        if (!same && !sb.push_ch(a, ')')) return -HEX_ERR_OOM;
      }
      if (!repls.push(a, ReplItem{acc.rec_idx, acc.at, acc.len, sb.view()})) return -HEX_ERR_OOM;
    }
  }

  Str buf_name{};
  if (has_region) {
    if (typed.valid) {
      region_lo = typed.lo;
      region_size = typed.size;
    }
    StrBuf nb{};
    if (!nb.push_c(a, "stack_buf")) return -HEX_ERR_OOM;
    while (used.has(nb.view())) {
      if (!nb.push_ch(a, '_')) return -HEX_ERR_OOM;
    }
    buf_name = copy_str_arena(a, nb.view());
    if (buf_name.empty() || !used.insert(a, buf_name)) return -HEX_ERR_OOM;

    for (uint32_t ri = 0u; ri < rest_idxs.len; ++ri) {
      const Access& acc = accesses[rest_idxs[ri]];
      int64_t byte_off = acc.key - region_lo;
      StrBuf sb{};
      if (typed.valid && (byte_off % static_cast<int64_t>(typed.w)) == 0 &&
          acc.w == typed.w && is_float_type(acc.type) == is_float_type(typed.elem_type)) {
        int64_t eidx = byte_off / static_cast<int64_t>(typed.w);
        Str es = format_i64_dec(a, eidx);
        if (es.empty()) return -HEX_ERR_OOM;
        bool same = acc.is_store || acc.type.eq(typed.elem_type) ||
                    (acc.type.eq_c("uint64_t") && typed.elem_type.eq_c("uint64"));
        if (!same) {
          if (!sb.push_c(a, "((") || !sb.push_str(a, acc.type) || !sb.push_ch(a, ')')) return -HEX_ERR_OOM;
        }
        if (!sb.push_str(a, buf_name) || !sb.push_ch(a, '[') || !sb.push_str(a, es) || !sb.push_ch(a, ']')) return -HEX_ERR_OOM;
        if (!same && !sb.push_ch(a, ')')) return -HEX_ERR_OOM;
      } else if (typed.valid && (byte_off % static_cast<int64_t>(typed.w)) != 0 &&
                 (byte_off % static_cast<int64_t>(acc.w)) == 0) {
        int64_t sub_idx = byte_off / static_cast<int64_t>(acc.w);
        Str ss = format_i64_dec(a, sub_idx);
        if (ss.empty()) return -HEX_ERR_OOM;
        if (!sb.push_c(a, "((") || !sb.push_str(a, acc.type) || !sb.push_c(a, " *)") ||
            !sb.push_str(a, buf_name) || !sb.push_c(a, ")[") || !sb.push_str(a, ss) || !sb.push_ch(a, ']')) {
          return -HEX_ERR_OOM;
        }
      } else {
        Str at_s = format_region_at(a, buf_name, region_lo, typed, acc.key);
        if (at_s.empty()) return -HEX_ERR_OOM;
        if (!sb.push_c(a, "*(") || !sb.push_str(a, acc.type) || !sb.push_c(a, " *)(") ||
            !sb.push_str(a, at_s) || !sb.push_ch(a, ')')) return -HEX_ERR_OOM;
      }
      if (!repls.push(a, ReplItem{acc.rec_idx, acc.at, acc.len, sb.view()})) return -HEX_ERR_OOM;
    }
  }

  // Group and apply replacements per record (sorted descending by `at`)
  // Sort repls by (rec_idx asc, at desc)
  for (uint32_t i = 1u; i < repls.len; ++i) {
    ReplItem tmp = repls[i];
    uint32_t j = i;
    while (j > 0u) {
      const ReplItem& p = repls[j - 1u];
      if (p.rec_idx > tmp.rec_idx || (p.rec_idx == tmp.rec_idx && p.at < tmp.at)) {
        repls[j] = repls[j - 1u];
        --j;
      } else break;
    }
    repls[j] = tmp;
  }
  for (uint32_t i = 0u; i < repls.len; ) {
    uint32_t ri = repls[i].rec_idx;
    uint32_t j = i;
    while (j < repls.len && repls[j].rec_idx == ri) ++j;
    // Apply from left to right by iterating backwards from j-1 down to i (ascending `at`)
    Str orig = recs[ri].code;
    StrBuf sb{};
    uint32_t cur = 0u;
    for (int32_t k = static_cast<int32_t>(j) - 1; k >= static_cast<int32_t>(i); --k) {
      const ReplItem& it = repls[static_cast<uint32_t>(k)];
      if (it.at < cur || it.at + it.len > orig.n) return 0; // safety guard
      if (!sb.push_str(a, Str{orig.p + cur, it.at - cur}) || !sb.push_str(a, it.repl)) return -HEX_ERR_OOM;
      cur = it.at + it.len;
    }
    if (!sb.push_str(a, Str{orig.p + cur, orig.n - cur})) return -HEX_ERR_OOM;
    recs[ri].code = sb.view();
    i = j;
  }

  // Rewrite addresses inside the array(s)
  if (has_region || sub_regions.len > 0u) {
    bool ok = true;
    int64_t region_end = has_region ? (region_unbounded ? 0 : (region_lo + region_size)) : kInfNeg;
    for (uint32_t ri = 0u; ri < recs.len && ok; ++ri) {
      WorkRec& r = recs[ri];
      if (is_decl(r) || r.frame_adjust || r.removed) continue;
      if (fp_x29.valid && static_cast<int32_t>(ri) == fp_x29.def_idx) continue;
      bool any_b = false;
      for (uint32_t bi = 0u; bi < base_cnt; ++bi) {
        if (contains_substr(r.code, bases[bi].name)) { any_b = true; break; }
      }
      if (!any_b) continue;

      for (uint32_t bi = 0u; bi < base_cnt && ok; ++bi) {
        Str bname = bases[bi].name;
        bool is_fp = bases[bi].is_fp;
        if (!contains_substr(r.code, bname)) continue;
        if (is_fp && (is_fp_restore_line(r.code, bname) || is_fp_entry_save_line(r.code, bname))) continue;

        StrBuf sb{};
        uint32_t cur = 0u;
        bool changed = false;
        bool ri_inline_ep = false;
        if (is_fp) {
          for (uint32_t si = 0u; si < inline_sp_strips.len; ++si) {
            if (inline_sp_strips[si].rec_idx == ri) { ri_inline_ep = true; break; }
          }
        }
        for (uint32_t pos = 0u; pos < r.code.n && ok; ) {
          AddrMatch am{};
          if (match_addr_at(r.code, pos, bname, &am)) {
            if (is_fp && ri_inline_ep && has_store_after(Str{r.code.p + am.end, r.code.n - am.end})) {
              pos = am.end;
              continue;
            }
            int64_t key = is_fp ? (fp_x29.key + am.off) : (am.off - delta[ri]);
            Str repl{};
            bool matched_sr = false;
            for (uint32_t si = 0u; si < sub_regions.len; ++si) {
              const SubRegion& sr = sub_regions[si].sr;
              if (key >= sr.lo && key < sr.hi) {
                matched_sr = true;
                // Unaligned interior offsets are safely emitted as `(uint8_t *)sr.name + byte_off` by format_subregion_at
                Str at_s = format_subregion_at(a, sr, key);
                if (at_s.empty()) { ok = false; break; }
                bool is_reexec = (args->opt_flags & HEX_FRAME_OPT_REEXECUTABLE) != 0u;
                if (can_omit_uintptr_on_call_arg(r.code, am.start, am.end, is_reexec)) {
                  repl = at_s;
                } else {
                  StrBuf tb{};
                  if (!tb.push_c(a, "(uintptr_t)(") || !tb.push_str(a, at_s) || !tb.push_ch(a, ')')) return -HEX_ERR_OOM;
                  repl = tb.view();
                }
                break;
              }
            }
            if (!ok) break;
            if (!matched_sr) {
              if (!has_region || key < region_lo || key > region_end) { ok = false; break; }
              Str at_s = format_region_at(a, buf_name, region_lo, typed, key);
              if (at_s.empty()) return -HEX_ERR_OOM;
              StrBuf tb{};
              if (!tb.push_c(a, "(uintptr_t)(") || !tb.push_str(a, at_s) || !tb.push_ch(a, ')')) return -HEX_ERR_OOM;
              repl = tb.view();
            }
            if (!sb.push_str(a, Str{r.code.p + cur, am.start - cur}) || !sb.push_str(a, repl)) return -HEX_ERR_OOM;
            cur = am.end;
            pos = am.end;
            changed = true;
          } else {
            ++pos;
          }
        }
        if (ok && changed) {
          if (!sb.push_str(a, Str{r.code.p + cur, r.code.n - cur})) return -HEX_ERR_OOM;
          r.code = sb.view();
        }
      }
    }
    if (!ok) return 0; // rollback -> no-op

    if (has_region && typed.valid) {
      if (!rewrite_typed_dynamic_accesses(a, recs, buf_name, typed, body_indent, &oom)) {
        return oom ? -HEX_ERR_OOM : 0;
      }
    }
  }

  bool other_sp_left = false;
  for (uint32_t i = 0u; i < recs.len; ++i) {
    const WorkRec& x = recs[i];
    if (fp_x29.valid && static_cast<int32_t>(i) == fp_x29.def_idx) continue;
    if (!x.removed && !x.frame_adjust && !is_decl(x) &&
        contains_cstr(x.code, "sp", 2u) && has_ident_word(x.code, str_c("sp"))) {
      other_sp_left = true;
      break;
    }
  }

  // fpDead check
  if (fp_x29.valid) {
    Str fp_name = str_c("x29");
    bool dead = true;
    for (uint32_t i = 0u; i < recs.len; ++i) {
      const WorkRec& x = recs[i];
      if (static_cast<int32_t>(i) == fp_x29.def_idx || is_decl(x) || x.removed) continue;
      if (!contains_cstr(x.code, "x29", 3u) || !has_ident_word(x.code, fp_name)) continue;
      if (x.frame_adjust) {
        if (other_sp_left) {
          dead = false;
          break;
        }
        continue;
      }
      if (!is_fp_restore_line(x.code, fp_name) && !is_fp_entry_save_line(x.code, fp_name)) {
        bool only_inline_lhs = false;
        for (uint32_t si = 0u; si < inline_sp_strips.len; ++si) {
          if (inline_sp_strips[si].rec_idx == i) {
            only_inline_lhs = true;
            for (uint32_t p = 0u; p + fp_name.n <= x.code.n; ++p) {
              if (!bytes_eq(x.code.p + p, fp_name.p, fp_name.n)) continue;
              bool lb = (p == 0u || !is_ident_char(x.code.p[p - 1u]));
              bool rb = (p + fp_name.n == x.code.n || !is_ident_char(x.code.p[p + fp_name.n]));
              if (!lb || !rb) continue;
              if (!has_store_after(Str{x.code.p + p + fp_name.n, x.code.n - (p + fp_name.n)})) {
                only_inline_lhs = false;
                break;
              }
            }
            break;
          }
        }
        if (!only_inline_lhs) {
          dead = false;
          break;
        }
      }
    }
    if (dead) recs[static_cast<uint32_t>(fp_x29.def_idx)].removed = 1u;
  }

  bool sp_left = false;
  for (uint32_t i = 0u; i < recs.len; ++i) {
    const WorkRec& x = recs[i];
    if (!x.removed && !x.frame_adjust && !is_decl(x) &&
        contains_cstr(x.code, "sp", 2u) && has_ident_word(x.code, str_c("sp"))) {
      sp_left = true;
      break;
    }
  }
  if (sp_left && dead_noop_sp_saves.len > 0u) {
    for (uint32_t si = 0u; si < dead_noop_sp_saves.len; ++si) {
      recs[dead_noop_sp_saves[si]].removed = 0u;
    }
  }

  // Emit out_edits & out_decls
  uint32_t ec = 0u;
  uint32_t dc = 0u;
  uint32_t slen = 0u;

  auto push_edit = [&](uint32_t rec_idx, uint8_t flags, Str new_str) -> bool {
    if (ec >= args->out_edits_cap) return false;
    HexFrameRecEdit& ed = args->out_edits[ec++];
    ed.rec_idx = rec_idx;
    ed.edit_flags = flags;
    ed.reserved[0] = ed.reserved[1] = ed.reserved[2] = 0u;
    if (flags & HEX_FRAME_EF_CODE) {
      if (!write_out_str(args->out_str_buf, args->out_str_cap, &slen, new_str, &ed.str_off, &ed.str_len)) {
        return false;
      }
    } else {
      ed.str_off = 0u;
      ed.str_len = 0u;
    }
    return true;
  };

  auto push_decl = [&](Str code_s, Str cmt_s, bool has_slot, int32_t slot_val) -> bool {
    if (dc >= args->out_decls_cap) return false;
    HexFrameNewDecl& d = args->out_decls[dc++];
    if (!write_out_str(args->out_str_buf, args->out_str_cap, &slen, code_s, &d.code_off, &d.code_len)) return false;
    if (!write_out_str(args->out_str_buf, args->out_str_cap, &slen, cmt_s, &d.cmt_off, &d.cmt_len)) return false;
    d.frame_slot = slot_val;
    d.decl_flags = has_slot ? HEX_FRAME_DECL_HAS_SLOT : 0u;
    d.reserved[0] = d.reserved[1] = d.reserved[2] = 0u;
    return true;
  };

  if (sp_left) {
    for (uint32_t si = 0u; si < inline_sp_strips.len; ++si) {
      const InlineSpStrip& st = inline_sp_strips[si];
      Str restored{};
      if (!reinsert_inline_sp_stmt(a, recs[st.rec_idx].code, st.stmt_idx, st.sp_stmt, &restored)) {
        return -HEX_ERR_OOM;
      }
      recs[st.rec_idx].code = restored;
    }
  } else {
    if (!push_edit(static_cast<uint32_t>(frame_at), HEX_FRAME_EF_OMIT, {})) return -HEX_ERR_OOM;
  }
  for (uint32_t i = 0u; i < recs.len; ++i) {
    const WorkRec& r = recs[i];
    if (r.removed) {
      uint8_t ef = HEX_FRAME_EF_REMOVED | (!r.code.eq(r.orig_code) ? HEX_FRAME_EF_CODE : 0u);
      if (!push_edit(r.orig_idx, ef, r.code)) return -HEX_ERR_OOM;
    } else if (r.frame_adjust && !sp_left) {
      if (!push_edit(r.orig_idx, HEX_FRAME_EF_OMIT, {})) return -HEX_ERR_OOM;
    } else if (!r.code.eq(r.orig_code)) {
      if (!push_edit(r.orig_idx, HEX_FRAME_EF_CODE, r.code)) return -HEX_ERR_OOM;
    }
  }

  // Final decl order: subRegions[0..M-1] -> region -> chosen[0..K-1]
  for (uint32_t si = 0u; si < sub_regions.len; ++si) {
    const SubRegion& sr = sub_regions[si].sr;
    Str hx_s = format_hex_off(a, sr.lo + virtual_d);
    if (hx_s.empty()) return -HEX_ERR_OOM;
    StrBuf cs{}, cm{};
    if (sr.kind == SubRegionKind::SCALAR) {
      Str decl_ty = sr.elem_type.eq_c("uint64_t") ? str_c("uint64") : sr.elem_type;
      if (!cs.push_str(a, decl_ty) || !cs.push_ch(a, ' ') || !cs.push_str(a, sr.name) ||
          !cs.push_c(a, " = 0;")) return -HEX_ERR_OOM;
    } else if (sr.kind == SubRegionKind::STRUCT) {
      if (!cs.push_c(a, "struct { ")) return -HEX_ERR_OOM;
      int64_t cur_off = 0;
      uint32_t pad_no = 0u;
      for (uint32_t fi = 0u; fi < sr.fields.len; ++fi) {
        const StructField& sf = sr.fields[fi];
        if (sf.rel_off > cur_off) {
          Str ps = format_i64_dec(a, sf.rel_off - cur_off);
          Str pn = format_i64_dec(a, static_cast<int64_t>(pad_no++));
          if (ps.empty() || pn.empty() || !cs.push_c(a, "uint8_t _pad_") || !cs.push_str(a, pn) ||
              !cs.push_ch(a, '[') || !cs.push_str(a, ps) || !cs.push_c(a, "]; ")) return -HEX_ERR_OOM;
        }
        Str fty = sf.type.eq_c("uint64_t") ? str_c("uint64") : sf.type;
        if (!cs.push_str(a, fty) || !cs.push_ch(a, ' ') || !cs.push_str(a, sf.name) ||
            !cs.push_c(a, "; ")) return -HEX_ERR_OOM;
        cur_off = sf.rel_off + static_cast<int64_t>(sf.w);
      }
      if (cur_off < sr.size) {
        Str ps = format_i64_dec(a, sr.size - cur_off);
        if (ps.empty() || !cs.push_c(a, "uint8_t _pad_end[") || !cs.push_str(a, ps) ||
            !cs.push_c(a, "]; ")) return -HEX_ERR_OOM;
      }
      if (!cs.push_c(a, "} ") || !cs.push_str(a, sr.name) || !cs.push_c(a, " = {0};")) return -HEX_ERR_OOM;
    } else if (sr.kind == SubRegionKind::RAW) {
      Str sz_s = format_i64_dec(a, sr.size);
      if (sz_s.empty() || !cs.push_c(a, "_Alignas(16) uint8_t ") || !cs.push_str(a, sr.name) ||
          !cs.push_ch(a, '[') || !cs.push_str(a, sz_s) || !cs.push_c(a, "] = {0};")) return -HEX_ERR_OOM;
    } else {
      Str cnt_s = format_i64_dec(a, sr.count);
      if (cnt_s.empty() || !cs.push_str(a, sr.elem_type) || !cs.push_ch(a, ' ') || !cs.push_str(a, sr.name) ||
          !cs.push_ch(a, '[') || !cs.push_str(a, cnt_s) || !cs.push_c(a, "] = {0};")) return -HEX_ERR_OOM;
    }
    if (!cm.push_c(a, "// [sp+0x") || !cm.push_str(a, hx_s) || !cm.push_ch(a, ']')) return -HEX_ERR_OOM;
    if (sr.is_byref && !cm.push_c(a, " BYREF")) return -HEX_ERR_OOM;
    if (!push_decl(cs.view(), cm.view(), false, 0)) return -HEX_ERR_OOM;
  }
  if (has_region) {
    Str hx_s = format_hex_off(a, region_lo + virtual_d);
    if (hx_s.empty()) return -HEX_ERR_OOM;
    StrBuf cs{}, cm{};
    if (typed.valid) {
      Str cnt_s = format_i64_dec(a, typed.count);
      if (cnt_s.empty()) return -HEX_ERR_OOM;
      if (!cs.push_str(a, typed.elem_type) || !cs.push_ch(a, ' ') || !cs.push_str(a, buf_name) ||
          !cs.push_ch(a, '[') || !cs.push_str(a, cnt_s) || !cs.push_c(a, "] = {0};")) return -HEX_ERR_OOM;
    } else {
      Str sz_s = format_i64_dec(a, region_size);
      if (sz_s.empty()) return -HEX_ERR_OOM;
      if ((has_bitwise_ptr_op && !cs.push_c(a, "_Alignas(16) ")) ||
          !cs.push_c(a, "uint8_t ") || !cs.push_str(a, buf_name) ||
          !cs.push_ch(a, '[') || !cs.push_str(a, sz_s) || !cs.push_c(a, "] = {0};")) return -HEX_ERR_OOM;
    }
    if (!cm.push_c(a, "// [sp+0x") || !cm.push_str(a, hx_s) || !cm.push_ch(a, ']')) return -HEX_ERR_OOM;
    if (!push_decl(cs.view(), cm.view(), false, 0)) return -HEX_ERR_OOM;
  }
  for (uint32_t ci = 0u; ci < chosen_slot_idxs.len; ++ci) {
    const SlotInfo& s = slots[chosen_slot_idxs[ci]];
    Str decl_ty = s.chosen_type.eq_c("uint64_t") ? str_c("uint64") : s.chosen_type;
    StrBuf cs{};
    if (!cs.push_str(a, decl_ty) || !cs.push_ch(a, ' ') || !cs.push_str(a, s.chosen_name) ||
        !cs.push_c(a, " = 0;")) return -HEX_ERR_OOM;
    if (!push_decl(cs.view(), {}, true, static_cast<int32_t>(s.key + virtual_d))) return -HEX_ERR_OOM;
  }

  *args->out_edit_count = ec;
  *args->out_decl_count = dc;
  *args->out_str_len = slen;
  *args->out_sp_at = static_cast<uint32_t>(sp_at);
  *args->out_sp_left = sp_left ? 1u : 0u;
  return 1;
}

}  // extern "C"
