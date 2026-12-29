// Phase 10: `ida-structure.js` — `structureLoops` Passes 13-20 + 8-iteration fixpoint driver.
// Freestanding C++20 (zero libc, zero external imports).

#include "ida_structure_common.hpp"

namespace hex_struct {

namespace {

static bool starts_with_kw(Str s, const char* kw) {
  uint32_t k = 0u;
  while (kw[k]) {
    if (k >= s.n || s.p[k] != kw[k]) return false;
    ++k;
  }
  return k == s.n || !is_word(s.p[k]);
}

static bool starts_with_if_paren(Str s) {
  if (s.n < 3u || s.p[0] != 'i' || s.p[1] != 'f') return false;
  uint32_t p = 2u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  return p < s.n && s.p[p] == '(';
}

static bool is_close_else_if_open(Str s) {
  if (s.n < 8u || s.p[0] != '}' || s.p[s.n - 1u] != '{') return false;
  uint32_t p = 1u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (!starts_with_kw(s.slice(p, s.n), "else")) return false;
  p += 4u;
  if (p >= s.n || !is_ws(s.p[p])) return false;
  while (p < s.n && is_ws(s.p[p])) ++p;
  return starts_with_if_paren(s.slice(p, s.n));
}

static bool is_close_else_open(Str s) {
  if (s.n < 6u || s.p[0] != '}' || s.p[s.n - 1u] != '{') return false;
  uint32_t p = 1u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (!starts_with_kw(s.slice(p, s.n), "else")) return false;
  p += 4u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  return p + 1u == s.n && s.p[p] == '{';
}

static bool is_close_else_any(Str s) {
  if (s.n < 5u || s.p[0] != '}') return false;
  uint32_t p = 1u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  return starts_with_kw(s.slice(p, s.n), "else");
}

static Str strip_leading_close_brace(Str s) {
  if (s.n == 0u || s.p[0] != '}') return s;
  uint32_t p = 1u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  return s.slice(p, s.n);
}

static bool is_ctrl_kw_line(Str s) {
  return starts_with_kw(s, "if") || starts_with_kw(s, "else") || starts_with_kw(s, "while") ||
         starts_with_kw(s, "for") || starts_with_kw(s, "do") || starts_with_kw(s, "switch");
}

static bool is_case_or_default_line(Str s) {
  return starts_with_kw(s, "case") || starts_with_kw(s, "default");
}

static bool has_brace_char(Str s) {
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (s.p[i] == '{' || s.p[i] == '}') return true;
  }
  return false;
}

static bool has_semi_or_brace(Str s) {
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (s.p[i] == ';' || s.p[i] == '{' || s.p[i] == '}') return true;
  }
  return false;
}

static bool is_simple_return_line(Str s) {
  // /^return(?:\s+[^;]+)?;$/
  if (!starts_with_kw(s, "return")) return false;
  if (s.n < 7u || s.p[s.n - 1u] != ';') return false;
  if (s.n == 7u) return true; // "return;"
  if (!is_ws(s.p[6])) return false;
  uint32_t p = 6u;
  while (p < s.n - 1u && is_ws(s.p[p])) ++p;
  if (p >= s.n - 1u) return false;
  for (uint32_t i = p; i < s.n - 1u; ++i) {
    if (s.p[i] == ';') return false;
  }
  return true;
}

static Str strip_parens_and_ws(VolatileArena& arena, Str s) {
  StrBuf b;
  for (uint32_t i = 0u; i < s.n; ++i) {
    char c = s.p[i];
    if (c == '(' || c == ')' || is_ws(c)) continue;
    b.push_ch(arena, c);
  }
  return b.view();
}

static bool has_mem_op_after_cast_strip(Str expr) {
  uint32_t i = 0u;
  while (i < expr.n) {
    if (expr.p[i] == '(') {
      uint32_t end = match_cast_strip_at(expr, i);
      if (end > i) {
        i = end;
        continue;
      }
    }
    char c = expr.p[i];
    if (c == '*' || c == '[' || c == ']') return true;
    if (c == '-' && i + 1u < expr.n && expr.p[i + 1u] == '>') return true;
    ++i;
  }
  return false;
}

static Str label_name_of(Str code) {
  if (!is_label_code(code)) return {nullptr, 0u};
  Str t = code.trim();
  if (t.n <= 1u) return {nullptr, 0u};
  return t.slice(0u, t.n - 1u).trim_end();
}

static bool parse_case_goto(Str code, Str* out_prefix, Str* out_label) {
  // /^((?:case\s+-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*|default)\s*:\s*)goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/
  uint32_t p = 0u;
  if (starts_with_kw(code, "case")) {
    p = 4u;
    if (p >= code.n || !is_ws(code.p[p])) return false;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p < code.n && code.p[p] == '-') ++p;
    if (p + 2u <= code.n && code.p[p] == '0' && (code.p[p + 1u] == 'x' || code.p[p + 1u] == 'X')) {
      p += 2u;
      uint32_t hs = p;
      while (p < code.n && is_hex(code.p[p])) ++p;
      if (p == hs) return false;
    } else {
      uint32_t ds = p;
      while (p < code.n && is_digit(code.p[p])) ++p;
      if (p == ds) return false;
    }
    while (p < code.n && (code.p[p] == 'u' || code.p[p] == 'U' || code.p[p] == 'l' || code.p[p] == 'L')) ++p;
  } else if (starts_with_kw(code, "default")) {
    p = 7u;
  } else {
    return false;
  }
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != ':') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  Str prefix = code.slice(0u, p);
  Str rest = code.slice(p, code.n);
  Str lbl;
  if (!match_goto_stmt(rest, &lbl)) return false;
  *out_prefix = prefix;
  *out_label = lbl;
  return true;
}

static bool parse_simple_cast_return_var(Str code, Str* out_cast, Str* out_var) {
  // /^return\s+(\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*;$/
  if (!starts_with_kw(code, "return")) return false;
  uint32_t p = 6u;
  if (p >= code.n || !is_ws(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  Str cast = {nullptr, 0u};
  if (p < code.n && code.p[p] == '(') {
    uint32_t cs = p;
    int32_t cp = code.find_char(')', p + 1u);
    if (cp <= static_cast<int32_t>(p + 1u)) return false;
    p = static_cast<uint32_t>(cp) + 1u;
    while (p < code.n && is_ws(code.p[p])) ++p;
    cast = code.slice(cs, p);
  }
  if (p >= code.n || !is_ident_start(code.p[p])) return false;
  uint32_t vs = p;
  while (p < code.n && is_word(code.p[p])) ++p;
  Str var = code.slice(vs, p);
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 1u != code.n || code.p[p] != ';') return false;
  *out_cast = cast;
  *out_var = var;
  return true;
}

static bool str_set_contains(const AVec<Str>& set, Str s) {
  for (uint32_t i = 0u; i < set.len; ++i) {
    if (set[i].eq(s)) return true;
  }
  return false;
}

static void str_set_add(VolatileArena& arena, AVec<Str>& set, Str s) {
  if (!s.empty() && !str_set_contains(set, s)) set.push(arena, s);
}

static bool is_o0_verbose_cond(Str s) {
  return s.find_c("local_sp_") >= 0 || s.find_c("(int32_t)") >= 0 || s.find_c("(uint32_t)") >= 0;
}


struct LabelRefCount {
  Str      label;
  uint32_t count = 0u;
};

static void collect_goto_ref_counts(VolatileArena& arena, const AVec<WorkRec>& rs, AVec<LabelRefCount>& refs) {
  auto add_ref = [&](Str lb) {
    for (uint32_t k = 0u; k < refs.len; ++k) {
      if (refs[k].label.eq(lb)) { ++refs[k].count; return; }
    }
    refs.push(arena, {lb, 1u});
  };
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank) continue;
    Str c = rs[i].code;
    if (c.find_c("goto") >= 0) {
      uint32_t p = 0u;
      while (p + 4u <= c.n) {
        int32_t at = c.find_c("goto", p);
        if (at < 0) break;
        uint32_t uat = static_cast<uint32_t>(at);
        bool lb_ok = (uat == 0u || !is_word(c.p[uat - 1u]));
        uint32_t q = uat + 4u;
        if (lb_ok && q < c.n && is_ws(c.p[q])) {
          while (q < c.n && is_ws(c.p[q])) ++q;
          if (q < c.n && is_ident_start(c.p[q])) {
            uint32_t ls = q;
            while (q < c.n && is_word(c.p[q])) ++q;
            uint32_t le = q;
            while (q < c.n && is_ws(c.p[q])) ++q;
            if (q < c.n && c.p[q] == ';') add_ref(c.slice(ls, le));
          }
        }
        p = uat + 4u;
      }
    }
    // GNU computed-goto label address reference `&&<ident>`
    if (c.find_c("&&") >= 0) {
      uint32_t p = 0u;
      while (p + 2u < c.n) {
        int32_t at = c.find_c("&&", p);
        if (at < 0) break;
        uint32_t uat = static_cast<uint32_t>(at);
        // Unary `&&label` cannot immediately follow an operand token (`ident`, `)`, `]`)
        int32_t prev = static_cast<int32_t>(uat) - 1;
        while (prev >= 0 && is_ws(c.p[prev])) --prev;
        bool unary_ok = (prev < 0) || (!is_word(c.p[prev]) && c.p[prev] != ')' && c.p[prev] != ']');
        if (unary_ok) {
          uint32_t q = uat + 2u;
          while (q < c.n && is_ws(c.p[q])) ++q;
          if (q < c.n && is_ident_start(c.p[q])) {
            uint32_t ls = q;
            while (q < c.n && is_word(c.p[q])) ++q;
            add_ref(c.slice(ls, q));
          }
        }
        p = uat + 2u;
      }
    }
  }
}

static uint32_t lookup_goto_ref_count(const AVec<LabelRefCount>& refs, Str lb) {
  for (uint32_t k = 0u; k < refs.len; ++k) {
    if (refs[k].label.eq(lb)) return refs[k].count;
  }
  return 0u;
}

static void push_i64_dec(StrBuf& b, VolatileArena& arena, int64_t v) {
  if (v < 0) {
    b.push_ch(arena, '-');
    uint64_t uv = static_cast<uint64_t>(-(v + 1)) + 1ULL;
    char tmp[24];
    uint32_t n = 0u;
    do { tmp[n++] = static_cast<char>('0' + (uv % 10ULL)); uv /= 10ULL; } while (uv > 0ULL);
    while (n > 0u) b.push_ch(arena, tmp[--n]);
  } else {
    uint64_t uv = static_cast<uint64_t>(v);
    char tmp[24];
    uint32_t n = 0u;
    do { tmp[n++] = static_cast<char>('0' + (uv % 10ULL)); uv /= 10ULL; } while (uv > 0ULL);
    while (n > 0u) b.push_ch(arena, tmp[--n]);
  }
}

static bool line_has_kw_token(Str s, const char* kw) {
  uint32_t klen = 0u;
  while (kw[klen]) ++klen;
  if (klen == 0u || s.n < klen) return false;
  uint32_t p = 0u;
  while (p + klen <= s.n) {
    int32_t at = s.find_c(kw, p);
    if (at < 0) return false;
    uint32_t uat = static_cast<uint32_t>(at);
    bool left_ok = (uat == 0u || !is_word(s.p[uat - 1u]));
    bool right_ok = (uat + klen == s.n || !is_word(s.p[uat + klen]));
    if (left_ok && right_ok) return true;
    p = uat + klen;
  }
  return false;
}

static bool line_has_ident_token(Str s, Str ident) {
  if (ident.n == 0u || s.n < ident.n) return false;
  for (uint32_t p = 0u; p + ident.n <= s.n; ++p) {
    if (s.slice(p, p + ident.n).eq(ident)) {
      bool lok = (p == 0u || !is_word(s.p[p - 1u]));
      bool rok = (p + ident.n == s.n || !is_word(s.p[p + ident.n]));
      if (lok && rok) return true;
    }
  }
  return false;
}

static int32_t find_matching_open_for_close(const WorkRec* rs, uint32_t close_idx) {
  if (close_idx == 0u) return -1;
  uint8_t ind = rs[close_idx].indent;
  int32_t depth = 1;
  for (int32_t k = static_cast<int32_t>(close_idx) - 1; k >= 0; --k) {
    if (rs[k].blank) continue;
    Str c = rs[k].code;
    for (int32_t p = static_cast<int32_t>(c.n) - 1; p >= 0; --p) {
      if (c.p[p] == '}') ++depth;
      else if (c.p[p] == '{') {
        --depth;
        if (depth == 0) {
          if (c.eq_c("{") && k > 0) {
            int32_t prev = k - 1;
            while (prev > 0 && rs[prev].blank) --prev;
            if (!rs[prev].blank && rs[prev].indent == ind) return prev;
          }
          return k;
        }
      }
    }
  }
  return -1;
}

// Returns true ONLY when rs[close_idx] is a closing `}` of a non-loop block (if/else/switch/bare)
// with NO trailing `else` clause. Strictly rejects while/for/do closing braces.
static bool is_non_loop_non_else_close(const WorkRec* rs, uint32_t n, uint32_t close_idx) {
  if (close_idx >= n || rs[close_idx].blank || !rs[close_idx].code.eq_c("}")) return false;
  uint32_t nxt = close_idx + 1u;
  while (nxt < n && rs[nxt].blank) ++nxt;
  if (nxt < n && starts_with_kw(rs[nxt].code, "else")) return false;
  int32_t open_idx = find_matching_open_for_close(rs, close_idx);
  if (open_idx < 0) return false;
  Str hdr = rs[open_idx].code;
  if (is_loop_open(hdr) || starts_with_kw(hdr, "while") || starts_with_kw(hdr, "for") || starts_with_kw(hdr, "do")) {
    return false;
  }
  return true;
}

// C7-CAND-001 (test_part3_c7_native): these passes account for one
// leading close and one trailing open per record. A line like "} }" leaves
// a phantom inner loop, allowing an outer break to move past the loop.
// Permit balanced inline blocks but decline unaccounted scope transitions.
static bool has_untracked_braces(Str code) {
  if (code.empty()) return false;
  uint32_t depth = 0;
  const uint32_t end = code.n - (code.p[code.n - 1u] == '{');
  for (uint32_t p = (code.p[0] == '}'); p < end; ++p) {
    if (code.p[p] == '"' || code.p[p] == '\'') {
      const char quote = code.p[p++];
      while (p < end && code.p[p] != quote) {
        if (code.p[p] == '\\' && p + 1u < end) ++p;
        ++p;
      }
      if (p == end) return true;
      continue;
    }
    if (code.p[p] == '{') ++depth;
    if (code.p[p] == '}') {
      if (!depth) return true;
      --depth;
    }
  }
  return depth != 0;
}

static bool has_uncaptured_break_or_continue(
    const WorkRec* rs, uint32_t start, uint32_t end, bool check_break, bool check_continue) {
  int32_t brk_depth = 0;
  int32_t cont_depth = 0;
  int32_t brace_depth = 0;
  int32_t brk_open_depths[32];
  int32_t cont_open_depths[32];
  for (uint32_t k = start; k < end; ++k) {
    if (rs[k].blank) continue;
    Str c = rs[k].code;
    if (has_untracked_braces(c)) return true;
    if (!c.empty() && c.p[0] == '}') {
      if (brace_depth > 0) --brace_depth;
      while (brk_depth > 0 && brk_open_depths[brk_depth - 1] >= brace_depth) --brk_depth;
      while (cont_depth > 0 && cont_open_depths[cont_depth - 1] >= brace_depth) --cont_depth;
    }
    if (check_break && brk_depth == 0 && line_has_kw_token(c, "break")) return true;
    if (check_continue && cont_depth == 0 && line_has_kw_token(c, "continue")) return true;
    if (!c.empty() && c.p[c.n - 1u] == '{') {
      if ((is_loop_open(c) || starts_with_kw(c, "switch")) && brk_depth < 32) brk_open_depths[brk_depth++] = brace_depth;
      if (is_loop_open(c) && cont_depth < 32) cont_open_depths[cont_depth++] = brace_depth;
      ++brace_depth;
      continue;
    }
    bool is_allman_sw = starts_with_kw(c, "switch") && !has_brace_char(c);
    bool is_allman_lp = (starts_with_kw(c, "while") || starts_with_kw(c, "for") || c.eq_c("do")) && !has_brace_char(c);
    if (is_allman_sw || is_allman_lp) {
      uint32_t nb = k + 1u;
      while (nb < end && rs[nb].blank) ++nb;
      if (nb < end && rs[nb].code.eq_c("{")) {
        if (brk_depth < 32) brk_open_depths[brk_depth++] = brace_depth;
        if (!is_allman_sw && cont_depth < 32) cont_open_depths[cont_depth++] = brace_depth;
        ++brace_depth;
        k = nb;
        continue;
      }
    }
  }
  return false;
}

static bool has_external_entry_into_range(
    const WorkRec* rs, uint32_t n, uint32_t range_start, uint32_t range_end) {
  for (uint32_t k = range_start; k < range_end; ++k) {
    if (rs[k].blank) continue;
    Str lb = label_name_of(rs[k].code);
    if (lb.empty()) continue;
    for (uint32_t j = 0u; j < n; ++j) {
      if (j >= range_start && j < range_end) continue;
      if (rs[j].blank || rs[j].code.find_c("goto") < 0) continue;
      Str c = rs[j].code;
      uint32_t p = 0u;
      while (p + 4u <= c.n) {
        int32_t at = c.find_c("goto", p);
        if (at < 0) break;
        uint32_t uat = static_cast<uint32_t>(at);
        bool lb_ok = (uat == 0u || !is_word(c.p[uat - 1u]));
        uint32_t q = uat + 4u;
        if (lb_ok && q < c.n && is_ws(c.p[q])) {
          while (q < c.n && is_ws(c.p[q])) ++q;
          uint32_t ls = q;
          while (q < c.n && is_word(c.p[q])) ++q;
          uint32_t le = q;
          while (q < c.n && is_ws(c.p[q])) ++q;
          if (q < c.n && c.p[q] == ';' && c.slice(ls, le).eq(lb)) return true;
        }
        p = uat + 4u;
      }
    }
  }
  return false;
}

static bool is_decl_ptr_or_float_var(const StructCtx& ctx, const WorkRec* rs, uint32_t n, Str var) {
  if (ctx.is_float_name(var)) return true;
  for (uint32_t i = 0u; i < n; ++i) {
    if (rs[i].blank) continue;
    Str c = rs[i].code;
    if (is_ctrl_kw_line(c)) break;
    if (!is_simple_decl_code(c)) continue;
    if (!line_has_ident_token(c, var)) continue;
    if (starts_with_kw(c, "float") || starts_with_kw(c, "double") || c.find_c("*") >= 0) {
      return true;
    }
  }
  return false;
}

static bool is_decl_32bit_int_var(const WorkRec* rs, uint32_t n, Str var) {
  for (uint32_t i = 0u; i < n; ++i) {
    if (rs[i].blank) continue;
    Str c = rs[i].code;
    if (is_ctrl_kw_line(c)) break;
    if (!is_simple_decl_code(c)) continue;
    if (c.find_c("*") >= 0 || c.find_c("[") >= 0) continue;
    if (!line_has_ident_token(c, var)) continue;
    if (starts_with_kw(c, "uint32_t") || starts_with_kw(c, "uint32") ||
        c.starts_with_c("unsigned int ")) {
      return true;
    }
  }
  return false;
}

static bool is_u32_zero_ext_init_before(const WorkRec* rs, uint32_t idx, Str var) {
  if (idx == 0u || var.empty()) return false;
  int32_t p = static_cast<int32_t>(idx) - 1;
  while (p >= 0 && rs[p].blank) --p;
  if (p < 0) return false;
  Str c = rs[p].code.trim();
  if (c.n <= var.n || !c.slice(0u, var.n).eq(var)) return false;
  uint32_t q = var.n;
  while (q < c.n && is_ws(c.p[q])) ++q;
  if (q >= c.n || c.p[q] != '=' || (q + 1u < c.n && c.p[q + 1u] == '=')) return false;
  ++q;
  while (q < c.n && is_ws(c.p[q])) ++q;
  return c.slice(q, c.n).starts_with_c("(uint32_t)");
}

// Parse single-var integer comparison: `<ctrl_expr> <op> <int_const>`
// Returns op code: 0=invalid, 1=(==), 2=(!=), 3=(>), 4=(>=), 5=(<), 6=(<=)
static uint8_t parse_scalar_int_cmp(
    Str cond, Str* out_ctrl_expr, Str* out_base_var, uint8_t* out_cast_kind, int64_t* out_val) {
  Str s = cond.trim();
  while (s.n >= 2u && s.p[0] == '(' && match_paren(s, 0u) == static_cast<int32_t>(s.n - 1u)) {
    s = s.slice(1u, s.n - 1u).trim();
  }
  int32_t depth = 0;
  int32_t op_pos = -1;
  uint32_t op_len = 0u;
  uint8_t op_kind = 0u;
  for (uint32_t i = 0u; i < s.n; ++i) {
    char ch = s.p[i];
    if (ch == '(') { ++depth; continue; }
    if (ch == ')') { --depth; continue; }
    if (depth != 0) continue;
    if (ch == '&' || ch == '|') return 0u;
    if (i + 1u < s.n && s.p[i + 1u] == '=') {
      if (ch == '=') { op_pos = static_cast<int32_t>(i); op_len = 2u; op_kind = 1u; break; }
      if (ch == '!') { op_pos = static_cast<int32_t>(i); op_len = 2u; op_kind = 2u; break; }
      if (ch == '>') { op_pos = static_cast<int32_t>(i); op_len = 2u; op_kind = 4u; break; }
      if (ch == '<') { op_pos = static_cast<int32_t>(i); op_len = 2u; op_kind = 6u; break; }
    }
    if (ch == '>' && (i == 0u || s.p[i - 1u] != '-') && (i + 1u >= s.n || s.p[i + 1u] != '>')) {
      op_pos = static_cast<int32_t>(i); op_len = 1u; op_kind = 3u; break;
    }
    if (ch == '<' && (i + 1u >= s.n || s.p[i + 1u] != '<')) {
      op_pos = static_cast<int32_t>(i); op_len = 1u; op_kind = 5u; break;
    }
  }
  if (op_pos <= 0 || op_kind == 0u) return 0u;
  Str lhs = s.slice(0u, static_cast<uint32_t>(op_pos)).trim();
  Str rhs = s.slice(static_cast<uint32_t>(op_pos) + op_len, s.n).trim();
  int64_t val = 0LL;
  if (!parse_i64_lit(rhs, &val)) return 0u;
  uint8_t ckind = 0u;
  Str base = lhs;
  if (lhs.n > 3u && lhs.p[0] == '(') {
    int32_t cp = match_paren(lhs, 0u);
    if (cp > 1 && static_cast<uint32_t>(cp) + 1u < lhs.n) {
      Str ty = lhs.slice(1u, static_cast<uint32_t>(cp)).trim();
      if (ty.eq_c("int32_t") || ty.eq_c("int")) ckind = 1u;
      else if (ty.eq_c("uint32_t") || ty.eq_c("uint32") || ty.eq_c("unsigned int")) ckind = 2u;
      else if (ty.eq_c("int64_t")) ckind = 3u;
      else if (ty.eq_c("uint64_t") || ty.eq_c("uint64")) ckind = 4u;
      else return 0u;
      base = lhs.slice(static_cast<uint32_t>(cp) + 1u, lhs.n).trim();
    }
  }
  if (base.empty() || !is_ident_start(base.p[0])) return 0u;
  for (uint32_t bi = 1u; bi < base.n; ++bi) {
    if (!is_word(base.p[bi])) return 0u;
  }
  *out_ctrl_expr = lhs;
  *out_base_var = base;
  *out_cast_kind = ckind;
  *out_val = val;
  return op_kind;
}

static bool eval_range_guard(uint8_t op_kind, uint8_t cast_kind, int64_t case_val, int64_t guard_val) {
  if (cast_kind == 2u) {
    uint32_t a = static_cast<uint32_t>(case_val);
    uint32_t b = static_cast<uint32_t>(guard_val);
    if (op_kind == 3u) return a > b;
    if (op_kind == 4u) return a >= b;
    if (op_kind == 5u) return a < b;
    if (op_kind == 6u) return a <= b;
    return false;
  }
  if (cast_kind == 1u) {
    int32_t a = static_cast<int32_t>(case_val);
    int32_t b = static_cast<int32_t>(guard_val);
    if (op_kind == 3u) return a > b;
    if (op_kind == 4u) return a >= b;
    if (op_kind == 5u) return a < b;
    if (op_kind == 6u) return a <= b;
    return false;
  }
  if (cast_kind == 4u) {
    uint64_t a = static_cast<uint64_t>(case_val);
    uint64_t b = static_cast<uint64_t>(guard_val);
    if (op_kind == 3u) return a > b;
    if (op_kind == 4u) return a >= b;
    if (op_kind == 5u) return a < b;
    if (op_kind == 6u) return a <= b;
    return false;
  }
  if (op_kind == 3u) return case_val > guard_val;
  if (op_kind == 4u) return case_val >= guard_val;
  if (op_kind == 5u) return case_val < guard_val;
  if (op_kind == 6u) return case_val <= guard_val;
  return false;
}

static bool is_pure_trampoline_stmt(Str code) {
  if (code.empty() || code.p[code.n - 1u] != ';') return false;
  if (has_brace_char(code) || is_ctrl_kw_line(code) || is_case_or_default_line(code) ||
      is_label_code(code) || is_simple_decl_code(code)) return false;
  if (code.find_c("goto") >= 0 || code.find_c("return") >= 0 ||
      code.find_c("break") >= 0 || code.find_c("continue") >= 0) return false;
  if (code.find_c("++") >= 0 || code.find_c("--") >= 0 ||
      code.find_c("[") >= 0 || code.find_c("]") >= 0 ||
      code.find_c("->") >= 0 || code.find_c("(") >= 0) return false;
  int32_t eq = code.find_c("=");
  if (eq <= 0 || static_cast<uint32_t>(eq) + 1u >= code.n) return false;
  if (code.p[eq + 1] == '=' || code.p[eq - 1] == '!' || code.p[eq - 1] == '<' || code.p[eq - 1] == '>') return false;
  if (code.find_c("*") >= 0) return false;
  return true;
}

} // namespace

// ============================================================================
// Pass 13 (3a-2): push trailing `return (cast)?v;` into closed if/else
// ============================================================================
bool pass_push_return_into_closed_if_else(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  struct Arm { uint32_t start; uint32_t end; };
  struct Rewrite { uint32_t idx; Str code; };

  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'i' || !starts_with_if_paren(r.code) || !r.code.ends_with_c("{")) {
      continue;
    }
    if (is_preceded_by_braceless_parent(rs.data, i)) continue;
    uint8_t ind = r.indent;

    AVec<Arm> arms;
    int32_t cur = static_cast<int32_t>(i);
    bool closed = false;
    bool has_terminal_else = false;
    while (cur >= 0) {
      int32_t close = find_block_close(rs.data, rs.len, static_cast<uint32_t>(cur));
      if (close < 0) break;
      arms.push(ctx.arena, {static_cast<uint32_t>(cur) + 1u, static_cast<uint32_t>(close)});
      Str cc = rs[static_cast<uint32_t>(close)].code;
      if (cc.eq_c("}")) {
        closed = true;
        break;
      }
      if (is_close_else_if_open(cc)) {
        cur = close;
        continue;
      }
      if (is_close_else_open(cc)) {
        has_terminal_else = true;
        cur = close;
        continue;
      }
      break;
    }
    if (!closed || !has_terminal_else || arms.len < 2u) continue;

    uint32_t end_brace = arms[arms.len - 1u].end;
    uint32_t ret_idx = end_brace + 1u;
    while (ret_idx < rs.len && rs[ret_idx].blank) ++ret_idx;
    if (ret_idx >= rs.len || rs[ret_idx].indent != ind || rs[ret_idx].has_lits) continue;

    Str ret_cast = {nullptr, 0u};
    Str ret_var = {nullptr, 0u};
    uint32_t drop0 = ret_idx;
    int32_t drop1 = -1;

    if (parse_o0_ret_reg(rs[ret_idx].code, &ret_cast, &ret_var)) {
      // direct return (cast)?v;
    } else {
      // O0 2-line tail: `x0 = local_sp_X; return (cast)?x0;`
      Str lhs, rhs;
      if (!parse_simple_assign_expr(rs[ret_idx].code, &lhs, &rhs)) continue;
      Str rhs_t = rhs.trim();
      if (!is_o0_scratch_reg(lhs) || !is_o0_local_slot_name(rhs_t)) continue;
      uint32_t ret2_idx = ret_idx + 1u;
      while (ret2_idx < rs.len && rs[ret2_idx].blank) ++ret2_idx;
      if (ret2_idx >= rs.len || rs[ret2_idx].indent != ind || rs[ret2_idx].has_lits) continue;
      Str c2, r2;
      if (!parse_o0_ret_reg(rs[ret2_idx].code, &c2, &r2) || !r2.eq(lhs)) continue;
      ret_cast = c2;
      ret_var = rhs_t;
      drop1 = static_cast<int32_t>(ret2_idx);
    }

    const IdentStats& stats = ctx.get_ident_stats(rs.data, rs.len);
    if (stats.is_addr_taken(ret_var)) continue;

    AVec<Rewrite> rewrites;
    bool ok = true;
    for (uint32_t a = 0u; a < arms.len; ++a) {
      uint32_t s = arms[a].start;
      uint32_t e = arms[a].end;
      int32_t last_idx = -1;
      for (uint32_t k = s; k < e; ++k) {
        if (rs[k].blank) continue;
        Str gl;
        if (match_goto_stmt(rs[k].code, &gl) || has_break_or_cont(rs[k].code)) {
          ok = false;
          break;
        }
        last_idx = static_cast<int32_t>(k);
      }
      if (!ok || last_idx < 0 || rs[static_cast<uint32_t>(last_idx)].indent != ind + 1u) {
        ok = false;
        break;
      }
      uint32_t li = static_cast<uint32_t>(last_idx);
      if (is_return_stmt(rs[li].code)) continue;
      if (rs[li].has_lits) { ok = false; break; }
      int32_t prev_idx = last_idx - 1;
      while (prev_idx >= static_cast<int32_t>(s) && rs[static_cast<uint32_t>(prev_idx)].blank) --prev_idx;
      if (prev_idx >= static_cast<int32_t>(s) && is_label_code(rs[static_cast<uint32_t>(prev_idx)].code)) {
        ok = false;
        break;
      }
      Str alhs, arhs;
      if (!parse_simple_assign_expr(rs[li].code, &alhs, &arhs) || !alhs.eq(ret_var)) {
        ok = false;
        break;
      }
      Str rhs = arhs.trim();
      if (rhs.empty() || has_semi_or_brace(rhs) || rhs.find_c("__hexlit") >= 0) {
        ok = false;
        break;
      }
      if (!ret_cast.empty()) {
        Str icast, iinner;
        if (parse_o0_cast_prefix(rhs, &icast, &iinner)) {
          uint8_t ib = type_bits(strip_parens_and_ws(ctx.arena, icast));
          uint8_t ob = type_bits(strip_parens_and_ws(ctx.arena, ret_cast));
          if (ib > 0u && ib == ob) rhs = iinner.trim();
        }
      }
      rewrites.push(ctx.arena, {li, format_cast_return(ctx.arena, ret_cast, rhs)});
    }
    if (!ok || rewrites.len == 0u) continue;

    out.reserve(ctx.arena, rs.len);
    for (uint32_t k = 0u; k < rs.len; ++k) {
      if (k == drop0 || (drop1 >= 0 && k == static_cast<uint32_t>(drop1))) continue;
      WorkRec w = rs[k];
      for (uint32_t rw = 0u; rw < rewrites.len; ++rw) {
        if (rewrites[rw].idx == k) {
          w = clone_rec_code(w, rewrites[rw].code);
          break;
        }
      }
      out.push(ctx.arena, w);
    }
    return true;
  }
  return false;
}

// ============================================================================
// Pass 14 (3a-3): invert `if (c) { <multi-stmt ending in jump>; } <short>;`
// ============================================================================
bool pass_invert_early_exit(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'i' || !starts_with_if_paren(r.code) || !r.code.ends_with_c("{")) {
      continue;
    }
    if (is_preceded_by_braceless_parent(rs.data, i) || r.has_lits) continue;
    Str cond = if_head(r.code);
    if (cond.empty()) continue;
    uint8_t ind = r.indent;
    int32_t close = find_block_close(rs.data, rs.len, i);
    if (close < 0 || !rs[static_cast<uint32_t>(close)].code.eq_c("}")) continue;
    uint32_t uclose = static_cast<uint32_t>(close);

    uint32_t body_count = 0u;
    bool body_has_ctrl = false;
    uint32_t body_eff_stmts = 0u;
    int32_t last_body_idx = -1;
    bool has_decl_or_label = false;
    for (uint32_t k = i + 1u; k < uclose; ++k) {
      if (rs[k].blank) continue;
      Str kc = rs[k].code;
      if (is_label_code(kc) || is_simple_decl_code(kc)) { has_decl_or_label = true; break; }
      ++body_count;
      if (!is_callee_restore(kc)) ++body_eff_stmts;
      if (is_ctrl_kw_line(kc)) body_has_ctrl = true;
      if (rs[k].indent == ind + 1u) last_body_idx = static_cast<int32_t>(k);
    }
    if (has_decl_or_label || body_count < 2u || last_body_idx < 0) continue;
    if (!is_jump_code(rs[static_cast<uint32_t>(last_body_idx)].code)) continue;

    uint32_t tail_idxs[12];
    uint32_t tail_len = 0u;
    uint32_t tail_eff_stmts = 0u;
    bool tail_ok = true;
    for (uint32_t k = uclose + 1u; k < rs.len; ++k) {
      if (rs[k].blank) continue;
      if (rs[k].indent < ind) {
        if (!rs[k].code.eq_c("}")) tail_ok = false;
        break;
      }
      if (rs[k].indent != ind) { tail_ok = false; break; }
      Str kc = rs[k].code;
      if (is_label_code(kc) || is_simple_decl_code(kc) || has_brace_char(kc) || is_ctrl_kw_line(kc)) {
        tail_ok = false;
        break;
      }
      if (tail_len >= 10u) { tail_ok = false; break; }
      tail_idxs[tail_len++] = k;
      if (!is_callee_restore(kc)) ++tail_eff_stmts;
      if (tail_eff_stmts > 5u) { tail_ok = false; break; }
      if (is_jump_code(kc)) {
        uint32_t after_j = k + 1u;
        while (after_j < rs.len && rs[after_j].blank) ++after_j;
        if (after_j < rs.len && !(rs[after_j].indent < ind && rs[after_j].code.eq_c("}"))) {
          tail_ok = false;
        }
        break;
      }
    }
    if (!tail_ok || tail_len == 0u) continue;
    uint32_t last_tail_idx = tail_idxs[tail_len - 1u];
    if (!is_jump_code(rs[last_tail_idx].code)) continue;
    if (!body_has_ctrl && body_eff_stmts <= tail_eff_stmts) continue;
    if (tail_eff_stmts > 1u && !body_has_ctrl && body_count <= tail_len + 1u) continue;

    Str neg_cond = cond.find_c("__hex_nzcv") >= 0
                       ? negate_o0_flag_cond(ctx.arena, cond)
                       : ctx.negate(cond);
    if (neg_cond.empty() || neg_cond.starts_with_c("!(")) continue;

    StrBuf hdr;
    hdr.push_c(ctx.arena, "if (");
    hdr.push_str(ctx.arena, neg_cond);
    hdr.push_c(ctx.arena, ") {");

    out.reserve(ctx.arena, rs.len);
    for (uint32_t k = 0u; k < i; ++k) out.push(ctx.arena, rs[k]);
    out.push(ctx.arena, clone_rec_code(r, hdr.view()));
    for (uint32_t t = 0u; t < tail_len; ++t) {
      out.push(ctx.arena, clone_rec_indent(rs[tail_idxs[t]], static_cast<uint8_t>(ind + 1u)));
    }
    out.push(ctx.arena, clone_rec_code(rs[uclose], str_c("}")));
    for (uint32_t k = i + 1u; k < uclose; ++k) {
      const WorkRec& x = rs[k];
      out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, x.indent > 0u ? static_cast<uint8_t>(x.indent - 1u) : 0u));
    }
    for (uint32_t k = last_tail_idx + 1u; k < rs.len; ++k) out.push(ctx.arena, rs[k]);
    return true;
  }
  return false;
}

// ============================================================================
// Pass 15 (4): flatten `else` after `if (c) { ... return/jump; } else { ... }`
// ============================================================================
bool pass_flatten_early_return_else(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'i' || !starts_with_if_paren(r.code)) continue;
    if (is_preceded_by_braceless_parent(rs.data, i)) continue;
    uint8_t ind = r.indent;
    int32_t open = r.code.find_char('(');
    if (open < 0) continue;
    int32_t close_paren = match_paren(r.code, static_cast<uint32_t>(open));
    if (close_paren < 0) continue;
    Str after_paren = r.code.slice(static_cast<uint32_t>(close_paren) + 1u, r.code.n).trim();

    int32_t else_idx = -1;
    bool then_ends_jump = false;
    bool braced_then = false;

    if (after_paren.eq_c("{")) {
      braced_then = true;
      int32_t close = find_block_close(rs.data, rs.len, i);
      if (close < 0) continue;
      if (!is_close_else_any(rs[static_cast<uint32_t>(close)].code)) continue;
      int32_t last_then = close - 1;
      while (last_then > static_cast<int32_t>(i) && rs[static_cast<uint32_t>(last_then)].blank) --last_then;
      if (last_then <= static_cast<int32_t>(i) ||
          rs[static_cast<uint32_t>(last_then)].indent != ind + 1u ||
          !is_jump_code(rs[static_cast<uint32_t>(last_then)].code)) {
        continue;
      }
      then_ends_jump = true;
      else_idx = close;
    } else if (after_paren.empty()) {
      if (i + 2u < rs.len && !rs[i + 1u].blank && rs[i + 1u].indent == ind + 1u &&
          is_jump_code(rs[i + 1u].code) && !rs[i + 2u].blank && rs[i + 2u].indent == ind &&
          starts_with_kw(rs[i + 2u].code, "else")) {
        then_ends_jump = true;
        else_idx = static_cast<int32_t>(i + 2u);
      }
    }
    if (!then_ends_jump || else_idx < 0) continue;

    uint32_t ue = static_cast<uint32_t>(else_idx);
    const WorkRec& else_rec = rs[ue];
    Str else_code = strip_leading_close_brace(else_rec.code);

    // Case A: `} else if (...) {` or `else if (...)` -> split into separate `if`
    if (starts_with_kw(else_code, "else") && else_code.n > 5u && is_ws(else_code.p[4])) {
      uint32_t p = 4u;
      while (p < else_code.n && is_ws(else_code.p[p])) ++p;
      Str after_else = else_code.slice(p, else_code.n);
      if (starts_with_if_paren(after_else)) {
        out.reserve(ctx.arena, rs.len + 1u);
        for (uint32_t k = 0u; k < ue; ++k) out.push(ctx.arena, rs[k]);
        if (braced_then) {
          WorkRec cb = else_rec;
          cb.code = str_c("}");
          cb.cmt = {nullptr, 0u};
          cb.lits_idx = -1;
          cb.has_lits = 0u;
          cb.code_modified = 1u;
          cb.clear_cmt = 1u;
          cb.synth_prop = 1u;
          cb.passthrough = 0u;
          out.push(ctx.arena, cb);
        }
        out.push(ctx.arena, clone_rec_code(else_rec, after_else));
        for (uint32_t k = ue + 1u; k < rs.len; ++k) out.push(ctx.arena, rs[k]);
        return true;
      }
    }

    // Case B: `} else {` or `else {` -> unwrap block and unindent by 1
    if (starts_with_kw(else_code, "else")) {
      uint32_t p = 4u;
      while (p < else_code.n && is_ws(else_code.p[p])) ++p;
      if (p + 1u == else_code.n && else_code.p[p] == '{') {
        int32_t else_close = find_block_close(rs.data, rs.len, ue);
        if (else_close < 0 || !rs[static_cast<uint32_t>(else_close)].code.eq_c("}")) continue;
        uint32_t uec = static_cast<uint32_t>(else_close);
        bool has_decl = false;
        for (uint32_t k = ue + 1u; k < uec; ++k) {
          if (!rs[k].blank && rs[k].indent == ind + 1u && is_simple_decl_code(rs[k].code)) {
            has_decl = true;
            break;
          }
        }
        if (has_decl) continue;
        out.reserve(ctx.arena, rs.len);
        for (uint32_t k = 0u; k < ue; ++k) out.push(ctx.arena, rs[k]);
        if (braced_then) {
          WorkRec cb = else_rec;
          cb.code = str_c("}");
          cb.cmt = {nullptr, 0u};
          cb.lits_idx = -1;
          cb.has_lits = 0u;
          cb.code_modified = 1u;
          cb.clear_cmt = 1u;
          cb.synth_prop = 1u;
          cb.passthrough = 0u;
          out.push(ctx.arena, cb);
        }
        for (uint32_t k = ue + 1u; k < uec; ++k) {
          const WorkRec& x = rs[k];
          out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, x.indent > 0u ? static_cast<uint8_t>(x.indent - 1u) : 0u));
        }
        for (uint32_t k = uec + 1u; k < rs.len; ++k) out.push(ctx.arena, rs[k]);
        return true;
      }
    }

    // Case C: brace-less `else\n  stmt;`
    if (else_code.eq_c("else") && ue + 1u < rs.len && !rs[ue + 1u].blank && rs[ue + 1u].indent == ind + 1u) {
      const WorkRec& stmt = rs[ue + 1u];
      if (has_brace_char(stmt.code) || is_simple_decl_code(stmt.code) || is_braceless_ctrl(stmt.code)) continue;
      out.reserve(ctx.arena, rs.len);
      for (uint32_t k = 0u; k < ue; ++k) out.push(ctx.arena, rs[k]);
      if (braced_then) {
        WorkRec cb = else_rec;
        cb.code = str_c("}");
        cb.cmt = {nullptr, 0u};
        cb.lits_idx = -1;
        cb.has_lits = 0u;
        cb.code_modified = 1u;
        cb.clear_cmt = 1u;
        cb.synth_prop = 1u;
        cb.passthrough = 0u;
        out.push(ctx.arena, cb);
      }
      out.push(ctx.arena, clone_rec_indent(stmt, ind));
      for (uint32_t k = ue + 2u; k < rs.len; ++k) out.push(ctx.arena, rs[k]);
      return true;
    }
  }
  return false;
}

// ============================================================================
// Pass 15b: bare backward-goto loop structurer (`do-while`, `while(1)`, `while(c)`)
// ============================================================================
bool pass_backward_goto_to_loop(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  // REG-LOOP-BRACELESS (wasm-refine-metrics.test.mjs, Lane 3): in
  // "if (flag)\nif (x < 10) goto L;" the first if owns the second
  // regardless of indentation. Moving it to a loop test leaves a dangling if.
  const auto has_parent = [&](uint32_t idx) {
    while (idx && rs[idx - 1u].blank) --idx;
    return idx && is_braceless_ctrl(rs[idx - 1u].code);
  };
  AVec<LabelRefCount> refs;
  collect_goto_ref_counts(ctx.arena, rs, refs);

  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank) continue;
    Str lbl = label_name_of(rs[i].code);
    if (lbl.empty() || lookup_goto_ref_count(refs, lbl) != 1u) continue;

    uint32_t body_start = i + 1u;
    while (body_start < rs.len && rs[body_start].blank) ++body_start;
    if (body_start >= rs.len) continue;
    const WorkRec& first = rs[body_start];
    if (first.code.empty() || first.code.p[0] == '}' || is_case_or_default_line(first.code)) continue;
    uint8_t ind = first.indent;
    uint8_t lbl_ind = rs[i].indent;
    if (!(lbl_ind == ind || (lbl_ind == 0u && ind == ctx.min_ind))) continue;
    if (has_parent(i)) continue;

    // Pattern C: `L: if (c) { <body> goto L; }` (NO trailing else) -> `while (c) { <body> }`
    if (starts_with_if_paren(first.code) && first.code.p[first.code.n - 1u] == '{' &&
        !has_parent(body_start)) {
      int32_t close = find_block_close(rs.data, rs.len, body_start);
      if (close > static_cast<int32_t>(body_start) + 1) {
        uint32_t uclose = static_cast<uint32_t>(close);
        uint32_t after_close = uclose + 1u;
        while (after_close < rs.len && rs[after_close].blank) ++after_close;
        bool no_else = rs[uclose].code.eq_c("}") &&
                       (after_close >= rs.len || !starts_with_kw(rs[after_close].code, "else"));
        if (no_else) {
          int32_t last_stmt = static_cast<int32_t>(uclose) - 1;
          while (last_stmt > static_cast<int32_t>(body_start) && rs[last_stmt].blank) --last_stmt;
          Str gl;
          if (last_stmt > static_cast<int32_t>(body_start) &&
              rs[last_stmt].indent == static_cast<uint8_t>(ind + 1u) &&
              match_goto_stmt(rs[last_stmt].code, &gl) && gl.eq(lbl) &&
              !has_parent(static_cast<uint32_t>(last_stmt))) {
            uint32_t ulast = static_cast<uint32_t>(last_stmt);
            bool safe = !has_uncaptured_break_or_continue(rs.data, body_start + 1u, ulast, true, true) &&
                        !has_external_entry_into_range(rs.data, rs.len, body_start + 1u, ulast);
            int32_t bd = 0;
            for (uint32_t k = body_start + 1u; safe && k < ulast; ++k) {
              if (rs[k].blank) continue;
              if (bd == 0 && (is_simple_decl_code(rs[k].code) || is_case_or_default_line(rs[k].code))) {
                safe = false;
                break;
              }
              for (uint32_t p = 0u; p < rs[k].code.n; ++p) {
                if (rs[k].code.p[p] == '{') ++bd;
                else if (rs[k].code.p[p] == '}') --bd;
              }
              if (bd < 0) safe = false;
            }
            if (safe && bd == 0) {
              int32_t op = first.code.find_c("(");
              int32_t cp = (op >= 0) ? match_paren(first.code, static_cast<uint32_t>(op)) : -1;
              if (cp > op) {
                StrBuf wb;
                wb.push_c(ctx.arena, "while ");
                wb.push_str(ctx.arena, first.code.slice(static_cast<uint32_t>(op), static_cast<uint32_t>(cp) + 1u));
                wb.push_c(ctx.arena, " {");
                out.reserve(ctx.arena, rs.len);
                for (uint32_t t = 0u; t < i; ++t) out.push(ctx.arena, rs[t]);
                for (uint32_t t = i + 1u; t < body_start; ++t) out.push(ctx.arena, rs[t]);
                out.push(ctx.arena, clone_rec_code(first, wb.view()));
                for (uint32_t t = body_start + 1u; t < ulast; ++t) out.push(ctx.arena, rs[t]);
                for (uint32_t t = ulast + 1u; t < rs.len; ++t) out.push(ctx.arena, rs[t]);
                return true;
              }
            }
          }
        }
      }
    }

    // Pattern A (`L: <body> if (c) goto L;` -> `do { <body> } while (c);`)
    // Pattern B (`L: <body> goto L;` -> `while (1) { <body> }`)
    int32_t bd = 0;
    bool safe_body = true;
    int32_t match_idx = -1;
    uint32_t match_end = 0u;
    bool is_do_while = false;
    Str do_cond;

    for (uint32_t j = body_start; j < rs.len; ++j) {
      if (rs[j].blank) continue;
      Str c = rs[j].code;
      if (!is_label_code(c) && rs[j].indent < ind) { safe_body = false; break; }
      if (bd == 0 && rs[j].indent == ind && j > body_start) {
        IfJumpMatch ij;
        if (match_if_goto(rs.data, rs.len, j, ind, &ij) && ij.target.eq(lbl) &&
            !has_parent(j)) {
          uint32_t after_ij = ij.end_idx + 1u;
          while (after_ij < rs.len && rs[after_ij].blank) ++after_ij;
          if (after_ij < rs.len && starts_with_kw(rs[after_ij].code, "else")) {
            safe_body = false;
            break;
          }
          match_idx = static_cast<int32_t>(j);
          match_end = ij.end_idx;
          is_do_while = true;
          do_cond = ij.cond;
          break;
        }
        Str gl;
        if (match_goto_stmt(c, &gl) && gl.eq(lbl) && !has_parent(j)) {
          match_idx = static_cast<int32_t>(j);
          match_end = j;
          is_do_while = false;
          break;
        }
      }
      if (bd == 0 && !is_label_code(c) && rs[j].indent == ind) {
        if ((!c.empty() && c.p[0] == '}') || is_case_or_default_line(c) || is_simple_decl_code(c)) {
          safe_body = false;
          break;
        }
      }
      for (uint32_t p = 0u; p < c.n; ++p) {
        if (c.p[p] == '{') ++bd;
        else if (c.p[p] == '}') --bd;
      }
      if (bd < 0) { safe_body = false; break; }
    }
    if (!safe_body || match_idx < 0 || bd != 0) continue;
    uint32_t umatch = static_cast<uint32_t>(match_idx);
    if (has_uncaptured_break_or_continue(rs.data, body_start, umatch, true, true)) continue;
    if (has_external_entry_into_range(rs.data, rs.len, body_start, umatch)) continue;

    out.reserve(ctx.arena, rs.len + 2u);
    for (uint32_t t = 0u; t < i; ++t) out.push(ctx.arena, rs[t]);
    out.push(ctx.arena, make_synth_rec(first.orig_idx, ind, is_do_while ? str_c("do {") : str_c("while ( 1 ) {"), -1, HEX_STRUCT_KIND_CTRL, false));
    for (uint32_t t = body_start; t < umatch; ++t) {
      const WorkRec& r = rs[t];
      if (r.blank || is_label_code(r.code)) out.push(ctx.arena, r);
      else out.push(ctx.arena, clone_rec_indent(r, r.indent < 255u ? static_cast<uint8_t>(r.indent + 1u) : 255u));
    }
    if (is_do_while) {
      StrBuf cb;
      cb.push_c(ctx.arena, "} while (");
      cb.push_str(ctx.arena, do_cond.trim());
      cb.push_c(ctx.arena, ");");
      out.push(ctx.arena, make_synth_rec(rs[umatch].orig_idx, ind, cb.view(), -1, HEX_STRUCT_KIND_CTRL, false));
    } else {
      out.push(ctx.arena, make_synth_rec(rs[umatch].orig_idx, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, true));
    }
    for (uint32_t t = match_end + 1u; t < rs.len; ++t) out.push(ctx.arena, rs[t]);
    return true;
  }
  return false;
}

// ============================================================================
// Pass 16 (5): `if (c) goto L; <middle>; L:` & redundant `goto L; L:`
// ============================================================================
bool pass_structure_if_goto(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  // 5a. Drop ALL redundant `goto L;` separated from `L:` only by blank lines or non-loop/non-else closing `}`
  uint8_t* drop_goto = ctx.arena.alloc_zero<uint8_t>(rs.len ? rs.len : 1u);
  if (!drop_goto) return false;
  bool any_drop = false;
  for (uint32_t i = 0u; i + 1u < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'g') continue;
    Str gl;
    if (!match_goto_stmt(r.code, &gl) || is_preceded_by_braceless_parent(rs.data, i)) continue;
    uint32_t next = i + 1u;
    while (next < rs.len) {
      if (rs[next].blank) { ++next; continue; }
      if (is_non_loop_non_else_close(rs.data, rs.len, next)) { ++next; continue; }
      break;
    }
    if (next < rs.len && label_name_of(rs[next].code).eq(gl)) {
      drop_goto[i] = 1u;
      any_drop = true;
    }
  }
  if (any_drop) {
    out.reserve(ctx.arena, rs.len);
    for (uint32_t i = 0u; i < rs.len; ++i) {
      if (!drop_goto[i]) out.push(ctx.arena, rs[i]);
    }
    return true;
  }

  // Collect goto + `&&label` reference counts once for 5b/5c internal-label safety checks
  AVec<LabelRefCount> refs;
  collect_goto_ref_counts(ctx.arena, rs, refs);

  auto is_internal_label_safe = [&](Str lb, uint32_t region_start, uint32_t region_end) -> bool {
    uint32_t total_refs = lookup_goto_ref_count(refs, lb);
    if (total_refs == 0u) return true;
    uint32_t inner_gotos = 0u;
    for (uint32_t m = region_start; m < region_end; ++m) {
      if (rs[m].blank) continue;
      Str mc = rs[m].code;
      if (mc.find_c("goto") < 0) continue;
      uint32_t p = 0u;
      while (p + 4u <= mc.n) {
        int32_t at = mc.find_c("goto", p);
        if (at < 0) break;
        uint32_t uat = static_cast<uint32_t>(at);
        bool lb_ok = (uat == 0u || !is_word(mc.p[uat - 1u]));
        uint32_t q = uat + 4u;
        if (lb_ok && q < mc.n && is_ws(mc.p[q])) {
          while (q < mc.n && is_ws(mc.p[q])) ++q;
          if (q < mc.n && is_ident_start(mc.p[q])) {
            uint32_t ls = q;
            while (q < mc.n && is_word(mc.p[q])) ++q;
            uint32_t le = q;
            while (q < mc.n && is_ws(mc.p[q])) ++q;
            if (q < mc.n && mc.p[q] == ';' && mc.slice(ls, le).eq(lb)) ++inner_gotos;
          }
        }
        p = uat + 4u;
      }
    }
    return inner_gotos == total_refs;
  };

  // 5b. Invert `if (c) goto L; <middle>; L:` (including consecutive guards to same L & balanced nested blocks up to 160 lines)
  static constexpr uint32_t kMaxForwardSkipLines = 160u;
  for (uint32_t i = 0u; i < rs.len; ++i) {
    IfJumpMatch first;
    if (!match_if_goto(rs.data, rs.len, i, rs[i].indent, &first)) continue;
    if (is_preceded_by_braceless_parent(rs.data, i)) continue;
    uint8_t ind = rs[i].indent;
    Str target_label = first.target;

    AVec<IfJumpMatch> guards;
    guards.push(ctx.arena, first);
    uint32_t cursor = first.end_idx + 1u;
    while (cursor < rs.len) {
      if (rs[cursor].blank) { ++cursor; continue; }
      if (rs[cursor].indent != ind) break;
      IfJumpMatch nxt;
      if (!match_if_goto(rs.data, rs.len, cursor, ind, &nxt) || !nxt.target.eq(target_label)) break;
      guards.push(ctx.arena, nxt);
      cursor = nxt.end_idx + 1u;
    }

    int32_t label_idx = -1;
    bool safe_middle = true;
    int32_t brace_depth = 0;
    uint32_t non_blank_mid = 0u;
    AVec<Str> inner_labels;
    for (uint32_t j = cursor; j < rs.len; ++j) {
      if (rs[j].blank) continue;
      Str lb = label_name_of(rs[j].code);
      if (!lb.empty()) {
        if (lb.eq(target_label) && brace_depth == 0) { label_idx = static_cast<int32_t>(j); break; }
        inner_labels.push(ctx.arena, lb);
        ++non_blank_mid;
        if (non_blank_mid > kMaxForwardSkipLines) { safe_middle = false; break; }
        continue;
      }
      ++non_blank_mid;
      if (non_blank_mid > kMaxForwardSkipLines) { safe_middle = false; break; }
      if (rs[j].indent < ind) { safe_middle = false; break; }
      if (brace_depth == 0) {
        if ((!rs[j].code.empty() && rs[j].code.p[0] == '}') ||
            starts_with_kw(rs[j].code, "else") ||
            is_case_or_default_line(rs[j].code) ||
            is_simple_decl_code(rs[j].code)) {
          safe_middle = false;
          break;
        }
      }
      for (uint32_t k = 0u; k < rs[j].code.n; ++k) {
        if (rs[j].code.p[k] == '{') ++brace_depth;
        else if (rs[j].code.p[k] == '}') --brace_depth;
      }
      if (brace_depth < 0) { safe_middle = false; break; }
    }
    if (!safe_middle || label_idx < 0 || brace_depth != 0) continue;
    uint32_t uli = static_cast<uint32_t>(label_idx);
    if (non_blank_mid == 0u) continue;
    bool inner_ok = true;
    for (uint32_t li = 0u; li < inner_labels.len; ++li) {
      if (!is_internal_label_safe(inner_labels[li], cursor, uli)) { inner_ok = false; break; }
    }
    if (!inner_ok) continue;
    if (guards.len > 1u) {
      bool any_lit = false;
      for (uint32_t g = 0u; g < guards.len; ++g) {
        if (guards[g].lits_idx >= 0) { any_lit = true; break; }
      }
      if (any_lit) continue;
    }

    StrBuf combined;
    if (guards.len == 1u) {
      combined.push_str(ctx.arena, ctx.negate(guards[0].cond));
    } else {
      for (uint32_t g = 0u; g < guards.len; ++g) {
        if (g > 0u) combined.push_c(ctx.arena, " && ");
        Str np = ctx.negate(guards[g].cond);
        bool wrap = needs_logical_group(np) || (np.find_c("||") >= 0 || np.find_c("&&") >= 0);
        if (wrap) combined.push_ch(ctx.arena, '(');
        combined.push_str(ctx.arena, np);
        if (wrap) combined.push_ch(ctx.arena, ')');
      }
    }

    StrBuf hdr;
    hdr.push_c(ctx.arena, "if (");
    hdr.push_str(ctx.arena, combined.view());
    hdr.push_c(ctx.arena, ") {");

    WorkRec header = make_synth_rec(rs[i].orig_idx, ind, hdr.view(), first.lits_idx, HEX_STRUCT_KIND_CTRL, false);
    WorkRec closer = make_synth_rec(rs[i].orig_idx, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, true);

    out.reserve(ctx.arena, rs.len + 2u);
    for (uint32_t k = 0u; k < i; ++k) out.push(ctx.arena, rs[k]);
    out.push(ctx.arena, header);
    for (uint32_t j = cursor; j < uli; ++j) {
      const WorkRec& x = rs[j];
      out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, static_cast<uint8_t>(x.indent + 1u)));
    }
    out.push(ctx.arena, closer);
    for (uint32_t j = uli; j < rs.len; ++j) out.push(ctx.arena, rs[j]);
    return true;
  }

  // 5c. Fold `if (c) { <stmts>; goto L; } <middle>; L:` -> `if (c) { <stmts>; } else { <middle>; } L:`
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'i' || !starts_with_if_paren(r.code)) continue;
    if (is_preceded_by_braceless_parent(rs.data, i)) continue;
    Str cond = if_head(r.code);
    if (cond.empty()) continue;
    uint8_t ind = r.indent;
    int32_t close = find_block_close(rs.data, rs.len, i);
    if (close < 0 || !rs[static_cast<uint32_t>(close)].code.eq_c("}")) continue;
    uint32_t uclose = static_cast<uint32_t>(close);
    int32_t last_in_then = close - 1;
    while (last_in_then > static_cast<int32_t>(i) && rs[static_cast<uint32_t>(last_in_then)].blank) --last_in_then;
    if (last_in_then <= static_cast<int32_t>(i + 1u) || rs[static_cast<uint32_t>(last_in_then)].indent != ind + 1u) {
      continue;
    }
    Str target_label;
    if (!match_goto_stmt(rs[static_cast<uint32_t>(last_in_then)].code, &target_label)) continue;
    int32_t prev_in_then = last_in_then - 1;
    while (prev_in_then > static_cast<int32_t>(i) && rs[static_cast<uint32_t>(prev_in_then)].blank) --prev_in_then;
    if (prev_in_then > static_cast<int32_t>(i)) {
      Str pc = rs[static_cast<uint32_t>(prev_in_then)].code;
      if (is_label_code(pc) || is_braceless_ctrl(pc)) continue;
    }

    int32_t label_idx = -1;
    bool safe_middle = true;
    int32_t brace_depth = 0;
    uint32_t non_blank_mid = 0u;
    AVec<Str> inner_labels;
    for (uint32_t j = uclose + 1u; j < rs.len; ++j) {
      if (rs[j].blank) continue;
      Str lb = label_name_of(rs[j].code);
      if (!lb.empty()) {
        if (lb.eq(target_label) && brace_depth == 0) { label_idx = static_cast<int32_t>(j); break; }
        inner_labels.push(ctx.arena, lb);
        ++non_blank_mid;
        if (non_blank_mid > kMaxForwardSkipLines) { safe_middle = false; break; }
        continue;
      }
      ++non_blank_mid;
      if (non_blank_mid > kMaxForwardSkipLines) { safe_middle = false; break; }
      if (rs[j].indent < ind) { safe_middle = false; break; }
      if (brace_depth == 0) {
        if ((!rs[j].code.empty() && rs[j].code.p[0] == '}') ||
            starts_with_kw(rs[j].code, "else") ||
            is_case_or_default_line(rs[j].code) ||
            is_simple_decl_code(rs[j].code)) {
          safe_middle = false;
          break;
        }
      }
      for (uint32_t k = 0u; k < rs[j].code.n; ++k) {
        if (rs[j].code.p[k] == '{') ++brace_depth;
        else if (rs[j].code.p[k] == '}') --brace_depth;
      }
      if (brace_depth < 0) { safe_middle = false; break; }
    }
    if (!safe_middle || label_idx < 0 || brace_depth != 0) continue;
    uint32_t uli = static_cast<uint32_t>(label_idx);
    if (non_blank_mid == 0u) continue;
    bool inner_ok = true;
    for (uint32_t li = 0u; li < inner_labels.len; ++li) {
      if (!is_internal_label_safe(inner_labels[li], uclose + 1u, uli)) { inner_ok = false; break; }
    }
    if (!inner_ok) continue;

    out.reserve(ctx.arena, rs.len + 2u);
    for (uint32_t k = 0u; k < static_cast<uint32_t>(last_in_then); ++k) out.push(ctx.arena, rs[k]);
    for (uint32_t j = static_cast<uint32_t>(last_in_then) + 1u; j < uclose; ++j) out.push(ctx.arena, rs[j]);
    out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, str_c("} else {"), -1, HEX_STRUCT_KIND_CTRL, true));
    for (uint32_t j = uclose + 1u; j < uli; ++j) {
      const WorkRec& x = rs[j];
      out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, static_cast<uint8_t>(x.indent + 1u)));
    }
    out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, true));
    for (uint32_t j = uli; j < rs.len; ++j) out.push(ctx.arena, rs[j]);
    return true;
  }

  // 5d. Same-target merge: `if (c) { <stmts>; goto L; } <middle>; goto L;`
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'i' || !starts_with_if_paren(r.code)) continue;
    if (is_preceded_by_braceless_parent(rs.data, i)) continue;
    Str cond = if_head(r.code);
    if (cond.empty()) continue;
    uint8_t ind = r.indent;
    int32_t close = find_block_close(rs.data, rs.len, i);
    if (close < 0 || !rs[static_cast<uint32_t>(close)].code.eq_c("}")) continue;
    uint32_t uclose = static_cast<uint32_t>(close);
    int32_t last_in_then = close - 1;
    while (last_in_then > static_cast<int32_t>(i) && rs[static_cast<uint32_t>(last_in_then)].blank) --last_in_then;
    if (last_in_then <= static_cast<int32_t>(i) || rs[static_cast<uint32_t>(last_in_then)].indent != ind + 1u) {
      continue;
    }
    Str target_label;
    if (!match_goto_stmt(rs[static_cast<uint32_t>(last_in_then)].code, &target_label)) continue;
    int32_t prev_in_then = last_in_then - 1;
    while (prev_in_then > static_cast<int32_t>(i) && rs[static_cast<uint32_t>(prev_in_then)].blank) --prev_in_then;
    if (prev_in_then > static_cast<int32_t>(i)) {
      Str pc = rs[static_cast<uint32_t>(prev_in_then)].code;
      if (is_label_code(pc) || is_braceless_ctrl(pc)) continue;
    }

    int32_t same_goto_idx = -1;
    bool safe_middle = true;
    for (uint32_t j = uclose + 1u; j < rs.len; ++j) {
      if (rs[j].blank) continue;
      if (is_label_code(rs[j].code)) { safe_middle = false; break; }
      if (rs[j].indent < ind) { safe_middle = false; break; }
      if (rs[j].indent == ind) {
        Str gm2;
        if (match_goto_stmt(rs[j].code, &gm2)) {
          if (gm2.eq(target_label)) same_goto_idx = static_cast<int32_t>(j);
          break;
        }
        if ((!rs[j].code.empty() && rs[j].code.p[0] == '}') ||
            is_case_or_default_line(rs[j].code) ||
            is_simple_decl_code(rs[j].code)) {
          safe_middle = false;
          break;
        }
      }
    }
    if (!safe_middle || same_goto_idx < 0) continue;
    uint32_t usg = static_cast<uint32_t>(same_goto_idx);
    bool has_mid = false;
    for (uint32_t j = uclose + 1u; j < usg; ++j) {
      if (!rs[j].blank) { has_mid = true; break; }
    }
    if (!has_mid) continue;

    bool then_only_goto = (prev_in_then <= static_cast<int32_t>(i));
    out.reserve(ctx.arena, rs.len + 2u);
    for (uint32_t k = 0u; k < i; ++k) out.push(ctx.arena, rs[k]);
    if (then_only_goto) {
      StrBuf hdr;
      hdr.push_c(ctx.arena, "if (");
      hdr.push_str(ctx.arena, ctx.negate(cond));
      hdr.push_c(ctx.arena, ") {");
      out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, hdr.view(), r.lits_idx, HEX_STRUCT_KIND_CTRL, false));
      for (uint32_t j = uclose + 1u; j < usg; ++j) {
        const WorkRec& x = rs[j];
        out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, static_cast<uint8_t>(x.indent + 1u)));
      }
      out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, true));
    } else {
      for (uint32_t j = i; j < static_cast<uint32_t>(last_in_then); ++j) out.push(ctx.arena, rs[j]);
      for (uint32_t j = static_cast<uint32_t>(last_in_then) + 1u; j < uclose; ++j) out.push(ctx.arena, rs[j]);
      out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, str_c("} else {"), -1, HEX_STRUCT_KIND_CTRL, true));
      for (uint32_t j = uclose + 1u; j < usg; ++j) {
        const WorkRec& x = rs[j];
        out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, static_cast<uint8_t>(x.indent + 1u)));
      }
      out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, true));
    }
    for (uint32_t j = usg; j < rs.len; ++j) out.push(ctx.arena, rs[j]);
    return true;
  }

  return false;
}

// ============================================================================
// Pass 16b (Pattern A3): unconditional back-edge `L: <body> goto L;` -> `while (1) { <body> }`
// ============================================================================
static bool line_has_kw_semi(Str c, const char* kw, uint32_t kw_len) {
  uint32_t p = 0u;
  while (p + kw_len <= c.n) {
    int32_t at = c.find_c(kw, p);
    if (at < 0) return false;
    uint32_t uat = static_cast<uint32_t>(at);
    bool lb_ok = (uat == 0u || !is_word(c.p[uat - 1u]));
    uint32_t q = uat + kw_len;
    bool rb_ok = (q >= c.n || !is_word(c.p[q]));
    if (lb_ok && rb_ok) {
      while (q < c.n && is_ws(c.p[q])) ++q;
      if (q < c.n && c.p[q] == ';') return true;
    }
    p = uat + kw_len;
  }
  return false;
}

static bool has_unscoped_break_or_continue(const WorkRec* rs, uint32_t start, uint32_t end) {
  struct ScopeFrame {
    uint8_t indent;
    bool is_switch;
  };
  ScopeFrame stack[128];
  uint32_t sp = 0u;
  uint32_t loop_depth = 0u;
  uint32_t switch_depth = 0u;

  for (uint32_t k = start; k < end; ++k) {
    if (rs[k].blank) continue;
    uint8_t ind = rs[k].indent;
    Str c = rs[k].code;
    while (sp > 0u && ind <= stack[sp - 1u].indent) {
      if (ind == stack[sp - 1u].indent && !c.empty() && c.p[0] == '}') {
        if (stack[sp - 1u].is_switch) --switch_depth;
        else --loop_depth;
        --sp;
        break;
      }
      if (is_label_code(c) || is_case_or_default_line(c)) break;
      if (stack[sp - 1u].is_switch) --switch_depth;
      else --loop_depth;
      --sp;
    }
    if (loop_depth == 0u && switch_depth == 0u && line_has_kw_semi(c, "break", 5u)) {
      return true;
    }
    if (loop_depth == 0u && line_has_kw_semi(c, "continue", 8u)) {
      return true;
    }
    bool opens_loop = is_loop_open(c);
    bool opens_switch = !opens_loop && starts_with_kw(c, "switch") && c.ends_with_c("{");
    if (!opens_loop && !opens_switch) {
      bool is_allman_sw = false;
      bool is_allman_hdr = false;
      if (starts_with_kw(c, "while") || starts_with_kw(c, "for") || c.eq_c("do")) {
        is_allman_hdr = !c.ends_with_c("{") && !c.ends_with_c(";");
      } else if (starts_with_kw(c, "switch")) {
        is_allman_hdr = !c.ends_with_c("{") && !c.ends_with_c(";");
        is_allman_sw = true;
      }
      uint32_t allman_brace_idx = 0u;
      if (is_allman_hdr) {
        uint32_t nk = k + 1u;
        while (nk < end && rs[nk].blank) ++nk;
        if (nk < end && rs[nk].indent == ind && rs[nk].code.eq_c("{")) {
          opens_loop = !is_allman_sw;
          opens_switch = is_allman_sw;
          allman_brace_idx = nk;
        }
      }
      if (opens_loop || opens_switch) {
        if (sp >= 128u) return true; // conservative bail
        stack[sp++] = {ind, opens_switch};
        if (opens_switch) ++switch_depth;
        else ++loop_depth;
        if (allman_brace_idx > k) k = allman_brace_idx;
        continue;
      }
    }
    if (opens_loop || opens_switch) {
      if (sp >= 128u) return true; // conservative bail
      stack[sp++] = {ind, opens_switch};
      if (opens_switch) ++switch_depth;
      else ++loop_depth;
    }
  }
  return false;
}

bool pass_structure_backedge_while_one(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  struct RefInfo {
    Str label;
    uint32_t count = 0u;
    uint32_t pos = 0u;
  };
  AVec<RefInfo> refs;

  auto add_ref = [&](Str lb, uint32_t idx, uint32_t inc) {
    for (uint32_t k = 0u; k < refs.len; ++k) {
      if (refs[k].label.eq(lb)) {
        refs[k].count += inc;
        refs[k].pos = idx;
        return;
      }
    }
    refs.push(ctx.arena, {lb, inc, idx});
  };

  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank) continue;
    Str c = rs[i].code;
    if (is_label_code(c)) continue;
    if (c.find_c("goto") >= 0) {
      uint32_t p = 0u;
      while (p + 4u <= c.n) {
        int32_t at = c.find_c("goto", p);
        if (at < 0) break;
        uint32_t uat = static_cast<uint32_t>(at);
        bool lb_ok = (uat == 0u || !is_word(c.p[uat - 1u]));
        uint32_t q = uat + 4u;
        if (lb_ok && q < c.n && is_ws(c.p[q])) {
          while (q < c.n && is_ws(c.p[q])) ++q;
          if (q < c.n && is_ident_start(c.p[q])) {
            uint32_t ls = q;
            while (q < c.n && is_word(c.p[q])) ++q;
            uint32_t le = q;
            while (q < c.n && is_ws(c.p[q])) ++q;
            if (q < c.n && c.p[q] == ';') {
              add_ref(c.slice(ls, le), i, 1u);
            }
          }
        }
        p = uat + 4u;
      }
    }
    if (c.find_c("&&") >= 0) {
      uint32_t p = 0u;
      while (p + 2u <= c.n) {
        int32_t at = c.find_c("&&", p);
        if (at < 0) break;
        uint32_t q = static_cast<uint32_t>(at) + 2u;
        while (q < c.n && is_ws(c.p[q])) ++q;
        if (q < c.n && is_ident_start(c.p[q])) {
          uint32_t ls = q;
          while (q < c.n && is_word(c.p[q])) ++q;
          add_ref(c.slice(ls, q), i, 2u);
        }
        p = static_cast<uint32_t>(at) + 2u;
      }
    }
  }

  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank) continue;
    Str lb = label_name_of(rs[i].code);
    if (lb.empty()) continue;

    // (a) Strictly single reference (`ref_count == 1`)
    const RefInfo* ri = nullptr;
    for (uint32_t k = 0u; k < refs.len; ++k) {
      if (refs[k].label.eq(lb)) { ri = &refs[k]; break; }
    }
    if (!ri || ri->count != 1u || ri->pos <= i) continue;
    uint32_t g_idx = ri->pos;

    Str gt_lbl;
    if (!match_goto_stmt(rs[g_idx].code, &gt_lbl) || !gt_lbl.eq(lb)) continue;

    // (b) Exact indent match between label and `goto lbl;` (also allowing top-level flush-left label at indent 0 with `goto` at `ctx.min_ind`)
    uint8_t lbl_ind = rs[i].indent;
    uint8_t goto_ind = rs[g_idx].indent;
    if (!(lbl_ind == goto_ind || (lbl_ind == 0u && goto_ind == ctx.min_ind))) continue;
    uint8_t loop_ind = goto_ind;

    // (c) Neither the label `i` nor `goto lbl;` (`g_idx`) may be preceded by a braceless control statement
    if (is_preceded_by_braceless_parent(rs.data, i)) continue;
    {
      int32_t prev_lbl = static_cast<int32_t>(i) - 1;
      while (prev_lbl >= 0 && rs[static_cast<uint32_t>(prev_lbl)].blank) --prev_lbl;
      if (prev_lbl >= 0 && is_braceless_ctrl(rs[static_cast<uint32_t>(prev_lbl)].code)) continue;
    }
    if (is_preceded_by_braceless_parent(rs.data, g_idx)) continue;
    int32_t prev_nb = static_cast<int32_t>(g_idx) - 1;
    while (prev_nb > static_cast<int32_t>(i) && rs[static_cast<uint32_t>(prev_nb)].blank) --prev_nb;
    if (prev_nb <= static_cast<int32_t>(i)) continue; // empty body
    if (is_braceless_ctrl(rs[static_cast<uint32_t>(prev_nb)].code)) continue;

    // Verify intermediate lines: indent >= loop_ind, balanced braces (never negative even mid-line), no top-level `}` / `case` / `default` / decl
    bool ok = true;
    int32_t brace_depth = 0;
    for (uint32_t k = i + 1u; k < g_idx; ++k) {
      if (rs[k].blank) continue;
      if (rs[k].indent < loop_ind) { ok = false; break; }
      Str kc = rs[k].code;
      if (rs[k].indent == loop_ind && brace_depth == 0) {
        if ((!kc.empty() && kc.p[0] == '}') ||
            is_case_or_default_line(kc) ||
            is_simple_decl_code(kc)) {
          ok = false;
          break;
        }
      }
      for (uint32_t ci = 0u; ci < kc.n; ++ci) {
        if (kc.p[ci] == '{') {
          ++brace_depth;
        } else if (kc.p[ci] == '}') {
          --brace_depth;
          if (brace_depth < 0) { ok = false; break; }
        }
      }
      if (!ok) break;
    }
    if (!ok || brace_depth != 0) continue;

    // (d) No raw `break;` / `continue;` outside inner loop / switch
    if (has_unscoped_break_or_continue(rs.data, i + 1u, g_idx)) continue;

    out.reserve(ctx.arena, rs.len + 1u);
    for (uint32_t k = 0u; k < i; ++k) out.push(ctx.arena, rs[k]);
    out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, loop_ind, str_c("while (1) {"), -1, HEX_STRUCT_KIND_CTRL, false));
    for (uint32_t k = i + 1u; k < g_idx; ++k) {
      const WorkRec& x = rs[k];
      out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, static_cast<uint8_t>(x.indent + 1u)));
    }
    out.push(ctx.arena, make_synth_rec(rs[g_idx].orig_idx, loop_ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, true));
    for (uint32_t k = g_idx + 1u; k < rs.len; ++k) out.push(ctx.arena, rs[k]);
    return true;
  }

  return false;
}

static bool has_trailing_else_after(const WorkRec* rs, uint32_t len, uint32_t end_idx, uint8_t ind) {
  uint32_t j = end_idx + 1u;
  while (j < len && rs[j].blank) ++j;
  if (j >= len || rs[j].indent != ind) return false;
  Str c = rs[j].code;
  if (c.starts_with_c("else") && (c.n == 4u || !is_word(c.p[4]))) return true;
  if (c.starts_with_c("}")) {
    Str rest = c.slice(1u, c.n).trim();
    if (rest.starts_with_c("else") && (rest.n == 4u || !is_word(rest.p[4]))) return true;
  }
  return false;
}

// Pass 16c: Conditional back-edge `L: <body> if (cond) goto L;` (Form 1/2/3) -> `do { <body> } while (cond);`
static bool pass_structure_backedge_do_while(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  static constexpr uint32_t kMaxLoopSpan = 256u;
  struct RefInfo {
    Str label;
    uint32_t count = 0u;
    uint32_t min_pos = 0u;
    uint32_t max_pos = 0u;
    bool has_addr = false;
  };
  AVec<RefInfo> refs;

  auto add_ref = [&](Str lb, uint32_t idx, uint32_t inc, bool is_addr) -> bool {
    for (uint32_t k = 0u; k < refs.len; ++k) {
      if (refs[k].label.eq(lb)) {
        refs[k].count += inc;
        if (idx < refs[k].min_pos) refs[k].min_pos = idx;
        if (idx > refs[k].max_pos) refs[k].max_pos = idx;
        if (is_addr) refs[k].has_addr = true;
        return true;
      }
    }
    return refs.push(ctx.arena, {lb, inc, idx, idx, is_addr});
  };

  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank) continue;
    Str c = rs[i].code;
    if (is_label_code(c)) continue;
    if (c.find_c("goto") >= 0) {
      uint32_t p = 0u;
      while (p + 4u <= c.n) {
        int32_t at = c.find_c("goto", p);
        if (at < 0) break;
        uint32_t uat = static_cast<uint32_t>(at);
        bool lb_ok = (uat == 0u || !is_word(c.p[uat - 1u]));
        uint32_t q = uat + 4u;
        if (lb_ok && q < c.n && is_ws(c.p[q])) {
          while (q < c.n && is_ws(c.p[q])) ++q;
          if (q < c.n && is_ident_start(c.p[q])) {
            uint32_t ls = q;
            while (q < c.n && is_word(c.p[q])) ++q;
            uint32_t le = q;
            while (q < c.n && is_ws(c.p[q])) ++q;
            if (q < c.n && c.p[q] == ';') {
              if (!add_ref(c.slice(ls, le), i, 1u, false)) return false;
            }
          }
        }
        p = uat + 4u;
      }
    }
    if (c.find_c("&&") >= 0) {
      uint32_t p = 0u;
      while (p + 2u <= c.n) {
        int32_t at = c.find_c("&&", p);
        if (at < 0) break;
        uint32_t q = static_cast<uint32_t>(at) + 2u;
        while (q < c.n && is_ws(c.p[q])) ++q;
        if (q < c.n && is_ident_start(c.p[q])) {
          uint32_t ls = q;
          while (q < c.n && is_word(c.p[q])) ++q;
          if (!add_ref(c.slice(ls, q), i, 2u, true)) return false;
        }
        p = static_cast<uint32_t>(at) + 2u;
      }
    }
  }
  if (ctx.arena.oom) return false;

  auto find_ref = [&](Str lb) -> const RefInfo* {
    for (uint32_t k = 0u; k < refs.len; ++k) {
      if (refs[k].label.eq(lb)) return &refs[k];
    }
    return nullptr;
  };

  for (uint32_t i = 0u; i + 1u < rs.len; ++i) {
    if (rs[i].blank) continue;
    Str lb = label_name_of(rs[i].code);
    if (lb.empty()) continue;

    // Strictly single reference (`refs[L].count == 1`), zero `&&L` computed-goto refs
    const RefInfo* ri = find_ref(lb);
    if (!ri || ri->count != 1u || ri->has_addr || ri->max_pos <= i) continue;
    uint32_t g_idx = ri->max_pos;

    // Match Form 1 (`if (cond) goto L;`), Form 2 (`if (cond)\n goto L;`), or Form 3 (`if (cond) {\n goto L;\n}`)
    uint32_t if_idx = 0u;
    uint32_t end_idx = 0u;
    IfJumpMatch m{};
    bool matched = false;
    if (match_if_goto(rs.data, rs.len, g_idx, rs[g_idx].indent, &m) &&
        m.target.eq(lb) && m.end_idx == g_idx) {
      if_idx = g_idx;
      end_idx = m.end_idx;
      matched = true;
    } else {
      Str gt_lbl;
      if (match_goto_stmt(rs[g_idx].code, &gt_lbl) && gt_lbl.eq(lb)) {
        int32_t cand = static_cast<int32_t>(g_idx) - 1;
        while (cand > static_cast<int32_t>(i) && rs[static_cast<uint32_t>(cand)].blank) --cand;
        if (cand > static_cast<int32_t>(i)) {
          uint32_t ucand = static_cast<uint32_t>(cand);
          if (match_if_goto(rs.data, rs.len, ucand, rs[ucand].indent, &m) &&
              m.target.eq(lb) && m.end_idx >= g_idx && m.end_idx < rs.len) {
            if_idx = ucand;
            end_idx = m.end_idx;
            matched = true;
          }
        }
      }
    }
    if (!matched || if_idx <= i || end_idx - i > kMaxLoopSpan) continue;

    // Reject `if_idx` starting with `else` / `} else`
    Str if_code = rs[if_idx].code;
    if (if_code.starts_with_c("else") || if_code.starts_with_c("}")) continue;

    // Exact indent match (also allowing flush-left label at indent 0 with `if` at `ctx.min_ind`)
    uint8_t lbl_ind = rs[i].indent;
    uint8_t loop_ind = rs[if_idx].indent;
    if (!(lbl_ind == loop_ind || (lbl_ind == 0u && loop_ind == ctx.min_ind))) continue;

    // Reject trailing `else` / `} else` after `end_idx` on ALL 3 forms (explicitly including Form 3)
    if (has_trailing_else_after(rs.data, rs.len, end_idx, loop_ind)) continue;

    // Reject braceless control parent on BOTH `label_idx` (`i`) and `if_idx`, and reject empty body
    if (is_preceded_by_braceless_parent(rs.data, i)) continue;
    {
      int32_t prev_lbl = static_cast<int32_t>(i) - 1;
      while (prev_lbl >= 0 && rs[static_cast<uint32_t>(prev_lbl)].blank) --prev_lbl;
      if (prev_lbl >= 0 && is_braceless_ctrl(rs[static_cast<uint32_t>(prev_lbl)].code)) continue;
    }
    if (is_preceded_by_braceless_parent(rs.data, if_idx)) continue;
    int32_t prev_nb = static_cast<int32_t>(if_idx) - 1;
    while (prev_nb > static_cast<int32_t>(i) && rs[static_cast<uint32_t>(prev_nb)].blank) --prev_nb;
    if (prev_nb <= static_cast<int32_t>(i)) continue; // empty body
    if (is_braceless_ctrl(rs[static_cast<uint32_t>(prev_nb)].code)) continue;

    // Verify body [i + 1, if_idx): indent >= loop_ind, mid-line brace_depth >= 0, final == 0,
    // no top-level `}` / `case` / `default` / decl, no inner label referenced from outside [i, end_idx]
    bool ok = true;
    int32_t brace_depth = 0;
    for (uint32_t k = i + 1u; k < if_idx; ++k) {
      if (rs[k].blank) continue;
      if (rs[k].indent < loop_ind) { ok = false; break; }
      Str kc = rs[k].code;
      if (rs[k].indent == loop_ind && brace_depth == 0) {
        if ((!kc.empty() && kc.p[0] == '}') ||
            is_case_or_default_line(kc) ||
            is_simple_decl_code(kc)) {
          ok = false;
          break;
        }
      }
      Str inner_lb = label_name_of(kc);
      if (!inner_lb.empty()) {
        const RefInfo* iri = find_ref(inner_lb);
        if (iri && (iri->has_addr || iri->min_pos < i || iri->max_pos > end_idx)) {
          ok = false;
          break;
        }
      }
      for (uint32_t ci = 0u; ci < kc.n; ++ci) {
        if (kc.p[ci] == '{') {
          ++brace_depth;
        } else if (kc.p[ci] == '}') {
          --brace_depth;
          if (brace_depth < 0) { ok = false; break; }
        }
      }
      if (!ok) break;
    }
    if (!ok || brace_depth != 0) continue;

    // No raw `break;` / `continue;` outside inner loop / switch
    if (has_unscoped_break_or_continue(rs.data, i + 1u, if_idx)) continue;

    StrBuf tail_buf;
    tail_buf.push_c(ctx.arena, "} while (");
    tail_buf.push_str(ctx.arena, m.cond);
    tail_buf.push_c(ctx.arena, ");");
    if (ctx.arena.oom) return false;

    if (!out.reserve(ctx.arena, rs.len + 1u)) return false;
    for (uint32_t k = 0u; k < i; ++k) {
      if (!out.push(ctx.arena, rs[k])) return false;
    }
    if (!out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, loop_ind, str_c("do {"), -1, HEX_STRUCT_KIND_CTRL, false))) {
      return false;
    }
    for (uint32_t k = i + 1u; k < if_idx; ++k) {
      const WorkRec& x = rs[k];
      if (!out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, static_cast<uint8_t>(x.indent + 1u)))) {
        return false;
      }
    }
    if (!out.push(ctx.arena, make_synth_rec(rs[if_idx].orig_idx, loop_ind, tail_buf.view(), m.lits_idx, HEX_STRUCT_KIND_CTRL, false))) {
      return false;
    }
    for (uint32_t k = end_idx + 1u; k < rs.len; ++k) {
      if (!out.push(ctx.arena, rs[k])) return false;
    }
    return !ctx.arena.oom;
  }

  return false;
}

// ============================================================================
// Pass 17 (3e-1): merge consecutive `if (c1) { J; } if (c2) { J; }`
// ============================================================================
bool pass_merge_consecutive_if_jump(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'i' || !starts_with_if_paren(r.code)) continue;
    if (is_preceded_by_braceless_parent(rs.data, i) || r.has_lits) continue;
    Str cond1 = if_head(r.code);
    if (cond1.empty()) continue;
    uint8_t ind = r.indent;
    int32_t close1 = find_block_close(rs.data, rs.len, i);
    if (close1 < 0 || !rs[static_cast<uint32_t>(close1)].code.eq_c("}")) continue;
    uint32_t uclose1 = static_cast<uint32_t>(close1);

    const WorkRec* b1[3];
    uint32_t b1_len = 0u;
    for (uint32_t k = i + 1u; k < uclose1; ++k) {
      if (rs[k].blank) continue;
      if (b1_len < 3u) b1[b1_len] = &rs[k];
      ++b1_len;
    }
    bool body1_ok = false;
    if (b1_len == 1u && b1[0]->indent == ind + 1u && !b1[0]->has_lits) {
      Str gl;
      body1_ok = match_goto_stmt(b1[0]->code, &gl) || is_break_stmt(b1[0]->code) || is_return_stmt(b1[0]->code);
    } else if (b1_len == 2u && b1[0]->indent == ind + 1u && b1[1]->indent == ind + 1u &&
               !b1[0]->has_lits && !b1[1]->has_lits) {
      Str a0_lhs, a0_rhs, rc, rr;
      if (parse_simple_assign_expr(b1[0]->code, &a0_lhs, &a0_rhs) &&
          parse_o0_ret_reg(b1[1]->code, &rc, &rr) &&
          a0_lhs.eq(rr) && is_o0_scratch_reg(a0_lhs) && !has_side_effect_cond(a0_rhs)) {
        body1_ok = true;
      }
    }
    if (!body1_ok) continue;

    uint32_t nxt = uclose1 + 1u;
    while (nxt < rs.len && rs[nxt].blank) ++nxt;
    if (nxt >= rs.len || rs[nxt].indent != ind) continue;

    uint32_t if2_idx = nxt;
    Str cond2 = {nullptr, 0u};
    AVec<Str> dead_regs;
    bool has_dead_regs = false;

    if (!rs[nxt].code.empty() && rs[nxt].code.p[0] == 'i' && starts_with_if_paren(rs[nxt].code)) {
      if (rs[nxt].has_lits) continue;
      cond2 = if_head(rs[nxt].code);
    } else if (cond1.find_c("__hex_nzcv") < 0) {
      O0LoadHead o0;
      uint32_t lim = (nxt + 6u < rs.len) ? (nxt + 6u) : rs.len;
      if (parse_o0_load_head(ctx.arena, rs.data, nxt, lim, ind, &o0) && !rs[o0.if_idx].has_lits) {
        Str raw_c2 = if_head(rs[o0.if_idx].code);
        if (!raw_c2.empty()) {
          Str dec_c2 = raw_c2;
          has_dead_regs = true;
          for (uint32_t w = 0u; w < o0.written_len; ++w) {
            str_set_add(ctx.arena, dead_regs, o0.written_regs[w]);
          }
          bool ok = true;
          if (o0.has_flag_prod) {
            DecodedO0Cond dec;
            if (!decode_o0_flag_sub_cond(ctx.arena, o0.flag_prod_code, raw_c2, &dec)) {
              ok = false;
            } else {
              dec_c2 = dec.cond;
              str_set_add(ctx.arena, dead_regs, str_c("__hex_nzcv"));
              if (!dec.dest.empty()) str_set_add(ctx.arena, dead_regs, dec.dest);
            }
          } else if (raw_c2.find_c("__hex_nzcv") >= 0) {
            ok = false;
          }
          if (ok) {
            if2_idx = o0.if_idx;
            cond2 = subst_regs_in_expr(ctx.arena, dec_c2, o0.reg_map, o0.reg_map_len);
          }
        }
      }
    }
    if (cond2.empty() || has_side_effect_cond(cond2) || has_cond_ternary_disallow(cond2)) continue;
    int32_t close2 = find_block_close(rs.data, rs.len, if2_idx);
    if (close2 < 0 || !rs[static_cast<uint32_t>(close2)].code.eq_c("}")) continue;
    uint32_t uclose2 = static_cast<uint32_t>(close2);

    const WorkRec* b2[3];
    uint32_t b2_len = 0u;
    for (uint32_t k = if2_idx + 1u; k < uclose2; ++k) {
      if (rs[k].blank) continue;
      if (b2_len < 3u) b2[b2_len] = &rs[k];
      ++b2_len;
    }
    if (b2_len != b1_len) continue;
    bool same_body = true;
    for (uint32_t b = 0u; b < b1_len; ++b) {
      if (b2[b]->indent != ind + 1u || !b2[b]->code.eq(b1[b]->code) || b2[b]->has_lits) {
        same_body = false;
        break;
      }
    }
    if (!same_body) continue;

    if (has_dead_regs) {
      bool all_dead = true;
      for (uint32_t d = 0u; d < dead_regs.len; ++d) {
        if (!is_reg_dead_from(rs.data, rs.len, if2_idx + 1u, static_cast<uint8_t>(ind + 1u), dead_regs[d], ctx.min_ind) ||
            !is_reg_dead_from(rs.data, rs.len, uclose2 + 1u, ind, dead_regs[d], ctx.min_ind)) {
          all_dead = false;
          break;
        }
      }
      if (!all_dead) continue;
    }

    // Also absorb preceding 1-line O0 load `reg = local_sp_X;` before first `if` when dead
    uint32_t first_start = i;
    Str eff_cond1 = cond1;
    if (cond1.find_c("__hex_nzcv") < 0 && i > 0u) {
      int32_t prev = static_cast<int32_t>(i) - 1;
      while (prev >= 0 && rs[static_cast<uint32_t>(prev)].blank) --prev;
      if (prev >= 0 && rs[static_cast<uint32_t>(prev)].indent == ind &&
          !is_preceded_by_braceless_parent(rs.data, static_cast<uint32_t>(prev)) &&
          !rs[static_cast<uint32_t>(prev)].has_lits) {
        Str lreg, lrhs;
        if (parse_simple_assign_expr(rs[static_cast<uint32_t>(prev)].code, &lreg, &lrhs)) {
          Str lslot = lrhs.trim();
          if (is_o0_scratch_reg(lreg) && is_o0_local_slot_name(lslot) &&
              expr_has_ident(cond1, lreg) &&
              is_reg_dead_from(rs.data, rs.len, i + 1u, static_cast<uint8_t>(ind + 1u), lreg, ctx.min_ind) &&
              is_reg_dead_from(rs.data, rs.len, uclose2 + 1u, ind, lreg, ctx.min_ind)) {
            RegSubEntry sub{lreg, lslot};
            eff_cond1 = subst_regs_in_expr(ctx.arena, cond1, &sub, 1u);
            first_start = static_cast<uint32_t>(prev);
          }
        }
      }
    }

    StrBuf p1b, p2b;
    if (needs_logical_group(eff_cond1) || eff_cond1.find_c("&&") >= 0) {
      p1b.push_ch(ctx.arena, '('); p1b.push_str(ctx.arena, eff_cond1); p1b.push_ch(ctx.arena, ')');
    } else {
      p1b.push_str(ctx.arena, eff_cond1);
    }
    if (needs_logical_group(cond2) || cond2.find_c("&&") >= 0) {
      p2b.push_ch(ctx.arena, '('); p2b.push_str(ctx.arena, cond2); p2b.push_ch(ctx.arena, ')');
    } else {
      p2b.push_str(ctx.arena, cond2);
    }
    Str p1 = p1b.view();
    Str p2 = p2b.view();
    uint32_t max_len = (is_o0_verbose_cond(p1) || is_o0_verbose_cond(p2)) ? 220u : 104u;
    if (p1.n + p2.n + 4u > max_len) continue;

    StrBuf hdr;
    hdr.push_c(ctx.arena, "if (");
    hdr.push_str(ctx.arena, p1);
    hdr.push_c(ctx.arena, " || ");
    hdr.push_str(ctx.arena, p2);
    hdr.push_c(ctx.arena, ") {");

    out.reserve(ctx.arena, rs.len);
    for (uint32_t k = 0u; k < first_start; ++k) out.push(ctx.arena, rs[k]);
    out.push(ctx.arena, clone_rec_code(r, hdr.view()));
    for (uint32_t k = i + 1u; k <= uclose1; ++k) out.push(ctx.arena, rs[k]);
    for (uint32_t k = uclose2 + 1u; k < rs.len; ++k) out.push(ctx.arena, rs[k]);
    return true;
  }
  return false;
}

// ============================================================================
// Pass 18 (5a): inline `goto L;` targeting simple `L: [epilogue;] return ...;`
// ============================================================================
bool pass_inline_return_goto(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  struct RetTarget {
    Str      label;
    Str      codes[9];
    uint32_t count = 0u;
    bool     deleted = false;
  };
  AVec<RetTarget> targets;
  AVec<Str> inner_decls;

  uint8_t min_indent = 255u;
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (!rs[i].blank && !is_label_code(rs[i].code) && rs[i].indent < min_indent) {
      min_indent = rs[i].indent;
    }
  }

  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank) continue;
    if (r.indent > min_indent && is_simple_decl_code(r.code)) {
      AVec<Str> ids;
      collect_idents(ctx.arena, r.code, ids);
      for (uint32_t j = 0u; j < ids.len; ++j) str_set_add(ctx.arena, inner_decls, ids[j]);
    }
    Str lb = label_name_of(r.code);
    if (lb.empty()) continue;

    uint32_t nxt = i + 1u;
    Str epilogue[8];
    uint32_t ep_len = 0u;
    uint32_t non_restore = 0u;
    int32_t last_non_blank_ind = -1;
    while (nxt < rs.len && ep_len < 8u) {
      if (rs[nxt].blank || is_label_code(rs[nxt].code)) { ++nxt; continue; }
      const WorkRec& nr = rs[nxt];
      if (last_non_blank_ind < 0) last_non_blank_ind = static_cast<int32_t>(nr.indent);
      else if (static_cast<int32_t>(nr.indent) != last_non_blank_ind) break;
      if (nr.has_lits) break;
      if (is_simple_return_line(nr.code)) break;
      if (is_callee_restore(nr.code) || (is_void_cast_stmt(nr.code) && !has_side_effect_cond(nr.code))) {
        epilogue[ep_len++] = nr.code;
        ++nxt;
        continue;
      }
      Str alhs, arhs;
      if (parse_simple_assign_expr(nr.code, &alhs, &arhs) && non_restore == 0u &&
          !has_side_effect_cond(arhs) && !has_mem_op_after_cast_strip(arhs)) {
        epilogue[ep_len++] = nr.code;
        ++non_restore;
        ++nxt;
        continue;
      }
      break;
    }
    while (nxt < rs.len && (rs[nxt].blank || is_label_code(rs[nxt].code))) ++nxt;
    if (nxt < rs.len) {
      const WorkRec& nr = rs[nxt];
      if (!nr.has_lits && nr.code.n <= 240u && is_simple_return_line(nr.code)) {
        RetTarget rt;
        rt.label = lb;
        for (uint32_t e = 0u; e < ep_len; ++e) rt.codes[rt.count++] = epilogue[e];
        rt.codes[rt.count++] = nr.code;
        // Overwrite if duplicate label (Map.set semantics)
        bool found = false;
        for (uint32_t t = 0u; t < targets.len; ++t) {
          if (targets[t].label.eq(lb)) { targets[t] = rt; found = true; break; }
        }
        if (!found) targets.push(ctx.arena, rt);
      }
    }
  }
  if (targets.len == 0u) return false;

  if (inner_decls.len > 0u) {
    uint32_t alive = 0u;
    for (uint32_t t = 0u; t < targets.len; ++t) {
      bool conflict = false;
      for (uint32_t c = 0u; c < targets[t].count && !conflict; ++c) {
        AVec<Str> ids;
        collect_idents(ctx.arena, targets[t].codes[c], ids);
        for (uint32_t j = 0u; j < ids.len; ++j) {
          if (str_set_contains(inner_decls, ids[j])) { conflict = true; break; }
        }
      }
      if (conflict) targets[t].deleted = true;
      else ++alive;
    }
    if (alive == 0u) return false;
  }

  auto find_target = [&](Str lb) -> const RetTarget* {
    for (uint32_t t = 0u; t < targets.len; ++t) {
      if (!targets[t].deleted && targets[t].label.eq(lb)) return &targets[t];
    }
    return nullptr;
  };

  bool changed = false;
  out.reserve(ctx.arena, rs.len);
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (!r.blank && r.code.find_c("goto") >= 0) {
      Str cprefix, clbl;
      if (parse_case_goto(r.code, &cprefix, &clbl)) {
        const RetTarget* rt = find_target(clbl);
        if (rt && rt->count == 1u) {
          StrBuf b;
          b.push_str(ctx.arena, cprefix);
          b.push_str(ctx.arena, rt->codes[0]);
          out.push(ctx.arena, clone_rec_code(r, b.view()));
          changed = true;
          continue;
        }
        if (rt && rt->count == 2u) {
          Str alhs, arhs, rcast, rvar;
          if (parse_simple_assign_expr(rt->codes[0], &alhs, &arhs) &&
              parse_simple_cast_return_var(rt->codes[1], &rcast, &rvar) &&
              alhs.eq(rvar)) {
            StrBuf b;
            b.push_str(ctx.arena, cprefix);
            b.push_c(ctx.arena, "return ");
            if (!rcast.empty()) b.push_str(ctx.arena, rcast);
            b.push_ch(ctx.arena, '(');
            b.push_str(ctx.arena, arhs.trim());
            b.push_c(ctx.arena, ");");
            out.push(ctx.arena, clone_rec_code(r, b.view()));
            changed = true;
            continue;
          }
        }
        if (rt && rt->count >= 2u) {
          out.push(ctx.arena, clone_rec_code(r, cprefix.trim()));
          for (uint32_t c = 0u; c < rt->count; ++c) {
            out.push(ctx.arena, make_synth_rec(r.orig_idx, static_cast<uint8_t>(r.indent + 1u), rt->codes[c], -1, HEX_STRUCT_KIND_STMT, false));
          }
          changed = true;
          continue;
        }
      }
      Str gl;
      if (match_goto_stmt(r.code, &gl)) {
        const RetTarget* rt = find_target(gl);
        if (rt) {
          const WorkRec* prev = i > 0u ? &rs[i - 1u] : nullptr;
          const WorkRec* next = (i + 1u < rs.len) ? &rs[i + 1u] : nullptr;
          if (prev && !prev->blank && prev->indent + 1u == r.indent && prev->indent == min_indent &&
              starts_with_if_paren(prev->code) && prev->code.ends_with_c("{") &&
              next && !next->blank && next->indent == prev->indent && next->code.eq_c("}")) {
            out.push(ctx.arena, r);
            continue;
          }
          if (rt->count > 1u && is_preceded_by_braceless_parent(rs.data, i)) {
            out.push(ctx.arena, r);
            continue;
          }
          for (uint32_t k = 0u; k < rt->count; ++k) {
            WorkRec w = clone_rec_code(r, rt->codes[k]);
            if (k > 0u) {
              w.cmt = {nullptr, 0u};
              w.clear_cmt = 1u;
            }
            out.push(ctx.arena, w);
          }
          changed = true;
          continue;
        }
      }
    }
    out.push(ctx.arena, r);
  }
  return changed;
}

// ============================================================================
// Helpers for Passes 5e / 5f / 5g / 5h / Duff's device
// ============================================================================
static bool is_noreturn_stmt(Str s) {
  static const char* const kNoRet[] = {
    "__stack_chk_fail", "abort", "exit", "_exit", "_Exit",
    "__assert_fail", "__cxa_throw", "longjmp", "siglongjmp",
    "pthread_exit", "err", "errx", "verr", "verrx", "_Unwind_Resume"
  };
  Str t = s.trim();
  if (t.n < 4u || t.p[t.n - 1u] != ';') return false;
  for (uint32_t i = 0u; i < sizeof(kNoRet) / sizeof(kNoRet[0]); ++i) {
    uint32_t klen = 0u;
    while (kNoRet[i][klen] != '\0') ++klen;
    if (t.n > klen && t.starts_with_c(kNoRet[i])) {
      uint32_t p = klen;
      while (p < t.n && is_ws(t.p[p])) ++p;
      if (p < t.n && t.p[p] == '(') {
        int32_t cp = match_paren(t, p);
        if (cp > static_cast<int32_t>(p)) {
          uint32_t q = static_cast<uint32_t>(cp) + 1u;
          while (q < t.n && is_ws(t.p[q])) ++q;
          if (q + 1u == t.n && t.p[q] == ';') return true;
        }
      }
    }
  }
  return false;
}

static bool is_balanced_single_line_block(Str s) {
  if (s.n < 2u || s.p[0] != '{' || s.p[s.n - 1u] != '}') return false;
  int32_t depth = 0;
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (s.p[i] == '{') ++depth;
    else if (s.p[i] == '}') {
      --depth;
      if (depth < 0) return false;
      if (depth == 0 && i + 1u < s.n) return false;
    }
  }
  return depth == 0;
}

static bool parse_int64_lit(Str s, int64_t* out_val) {
  Str t = s.trim();
  if (t.empty()) return false;
  uint32_t p = 0u;
  bool neg = false;
  if (t.p[p] == '-') { neg = true; ++p; }
  if (p >= t.n) return false;
  uint64_t v = 0ULL;
  if (p + 2u <= t.n && t.p[p] == '0' && (t.p[p + 1u] == 'x' || t.p[p + 1u] == 'X')) {
    p += 2u;
    uint32_t hs = p;
    while (p < t.n && is_hex(t.p[p])) {
      char c = t.p[p++];
      uint64_t d = (c >= '0' && c <= '9') ? static_cast<uint64_t>(c - '0')
                 : (c >= 'a' && c <= 'f') ? static_cast<uint64_t>(10 + (c - 'a'))
                                          : static_cast<uint64_t>(10 + (c - 'A'));
      if (v > (0x7FFFFFFFFFFFFFFFULL >> 4)) return false;
      v = (v << 4) | d;
    }
    if (p == hs) return false;
  } else {
    uint32_t ds = p;
    while (p < t.n && is_digit(t.p[p])) {
      uint64_t d = static_cast<uint64_t>(t.p[p++] - '0');
      if (v > (0x7FFFFFFFFFFFFFFFULL - d) / 10ULL) return false;
      v = v * 10ULL + d;
    }
    if (p == ds) return false;
  }
  while (p < t.n && (t.p[p] == 'u' || t.p[p] == 'U' || t.p[p] == 'l' || t.p[p] == 'L')) ++p;
  if (p != t.n) return false;
  *out_val = neg ? -static_cast<int64_t>(v) : static_cast<int64_t>(v);
  return true;
}

static bool parse_one_line_case(Str code, Str* out_label_code, Str* out_num_str, int64_t* out_val, Str* out_body) {
  if (!starts_with_kw(code, "case")) return false;
  uint32_t p = 4u;
  if (p >= code.n || !is_ws(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  uint32_t ns = p;
  if (p < code.n && code.p[p] == '-') ++p;
  if (p + 2u <= code.n && code.p[p] == '0' && (code.p[p + 1u] == 'x' || code.p[p + 1u] == 'X')) {
    p += 2u;
    uint32_t hs = p;
    while (p < code.n && is_hex(code.p[p])) ++p;
    if (p == hs) return false;
  } else {
    uint32_t ds = p;
    while (p < code.n && is_digit(code.p[p])) ++p;
    if (p == ds) return false;
  }
  uint32_t ne = p;
  while (p < code.n && (code.p[p] == 'u' || code.p[p] == 'U' || code.p[p] == 'l' || code.p[p] == 'L')) ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != ':') return false;
  uint32_t colon = p;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n) return false;
  int64_t val = 0LL;
  if (!parse_int64_lit(code.slice(ns, ne), &val)) return false;
  if (out_label_code) *out_label_code = code.slice(0u, colon + 1u);
  if (out_num_str) *out_num_str = code.slice(ns, ne);
  if (out_val) *out_val = val;
  if (out_body) *out_body = code.slice(p, code.n).trim();
  return true;
}

static bool parse_one_line_default(Str code, Str* out_label_code, Str* out_body) {
  if (!starts_with_kw(code, "default")) return false;
  uint32_t p = 7u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != ':') return false;
  uint32_t colon = p;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n) return false;
  if (out_label_code) *out_label_code = code.slice(0u, colon + 1u);
  if (out_body) *out_body = code.slice(p, code.n).trim();
  return true;
}

static bool parse_switch_open(Str code, Str* out_expr, bool* out_has_brace) {
  if (!starts_with_kw(code, "switch")) return false;
  uint32_t p = 6u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  int32_t cp = match_paren(code, p);
  if (cp <= static_cast<int32_t>(p)) return false;
  uint32_t q = static_cast<uint32_t>(cp) + 1u;
  while (q < code.n && is_ws(code.p[q])) ++q;
  bool has_b = false;
  if (q < code.n) {
    if (code.p[q] == '{' && q + 1u == code.n) has_b = true;
    else return false;
  }
  if (out_expr) *out_expr = code.slice(p + 1u, static_cast<uint32_t>(cp)).trim();
  if (out_has_brace) *out_has_brace = has_b;
  return true;
}

static bool is_plain_ident(Str s) {
  if (s.empty() || !is_ident_start(s.p[0])) return false;
  for (uint32_t i = 1u; i < s.n; ++i) {
    if (!is_word(s.p[i])) return false;
  }
  return true;
}

static Str strip_leading_casts_and_parens(Str s) {
  Str cur = s.trim();
  for (uint32_t guard = 0u; guard < 8u; ++guard) {
    Str next = strip_outer_parens(cur).trim();
    if (!next.empty() && next.p[0] == '(') {
      uint32_t end = match_cast_strip_at(next, 0u);
      if (end > 0u && end < next.n) {
        next = next.slice(end, next.n).trim();
      }
    }
    if (next.eq(cur)) break;
    cur = next;
  }
  return cur;
}

static bool is_loop_or_switch_open(Str code) {
  return is_loop_open(code) || (starts_with_kw(code, "switch") && code.ends_with_c("{"));
}

static bool is_allman_loop_or_switch_hdr(Str code, bool* out_is_switch) {
  if (code.eq_c("do")) {
    if (out_is_switch) *out_is_switch = false;
    return true;
  }
  bool sw = false;
  uint32_t p = 0u;
  if (starts_with_kw(code, "while")) p = 5u;
  else if (starts_with_kw(code, "for")) p = 3u;
  else if (starts_with_kw(code, "switch")) { p = 6u; sw = true; }
  else return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  int32_t cp = match_paren(code, p);
  if (cp <= static_cast<int32_t>(p)) return false;
  if (static_cast<uint32_t>(cp) + 1u != code.n) return false;
  if (out_is_switch) *out_is_switch = sw;
  return true;
}

// ============================================================================
// Pass 19 (5e): move single-ref non-fallthrough return-terminated label block
// (supports both plain `goto L;` and `case N: goto L;` / `default: goto L;`)
// ============================================================================
bool pass_move_single_ref_return_block(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  struct GotoInfo {
    Str      label;
    uint32_t count = 0u;
    uint32_t pos = 0u;
  };
  AVec<GotoInfo> gmap;

  auto add_goto = [&](Str lb, uint32_t idx) {
    for (uint32_t k = 0u; k < gmap.len; ++k) {
      if (gmap[k].label.eq(lb)) {
        ++gmap[k].count;
        gmap[k].pos = idx;
        return;
      }
    }
    gmap.push(ctx.arena, {lb, 1u, idx});
  };

  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank || rs[i].code.find_c("goto") < 0) continue;
    Str c = rs[i].code;
    uint32_t p = 0u;
    while (p + 4u <= c.n) {
      int32_t at = c.find_c("goto", p);
      if (at < 0) break;
      uint32_t uat = static_cast<uint32_t>(at);
      bool lb_ok = (uat == 0u || !is_word(c.p[uat - 1u]));
      uint32_t q = uat + 4u;
      if (lb_ok && q < c.n && is_ws(c.p[q])) {
        while (q < c.n && is_ws(c.p[q])) ++q;
        if (q < c.n && is_ident_start(c.p[q])) {
          uint32_t ls = q;
          while (q < c.n && is_word(c.p[q])) ++q;
          uint32_t le = q;
          while (q < c.n && is_ws(c.p[q])) ++q;
          if (q < c.n && c.p[q] == ';') {
            add_goto(c.slice(ls, le), i);
          }
        }
      }
      p = uat + 4u;
    }
  }

  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank) continue;
    Str lb = label_name_of(rs[i].code);
    if (lb.empty()) continue;
    const GotoInfo* gi = nullptr;
    for (uint32_t k = 0u; k < gmap.len; ++k) {
      if (gmap[k].label.eq(lb)) { gi = &gmap[k]; break; }
    }
    if (!gi || gi->count != 1u) continue;
    uint32_t g_idx = gi->pos;
    Str gl{nullptr, 0u};
    Str case_prefix{nullptr, 0u};
    Str case_lbl{nullptr, 0u};
    bool is_plain_goto = match_goto_stmt(rs[g_idx].code, &gl);
    bool is_case_goto = (!is_plain_goto && parse_case_goto(rs[g_idx].code, &case_prefix, &case_lbl) && case_lbl.eq(lb));
    if (!is_plain_goto && !is_case_goto) continue;
    if (is_plain_goto && is_preceded_by_braceless_parent(rs.data, g_idx)) continue;

    int32_t prev = static_cast<int32_t>(i) - 1;
    while (prev >= 0 && rs[static_cast<uint32_t>(prev)].blank) --prev;
    if (prev < 0 || !is_jump_code(rs[static_cast<uint32_t>(prev)].code)) continue;

    uint32_t first_stmt = i + 1u;
    while (first_stmt < rs.len && rs[first_stmt].blank) ++first_stmt;
    if (first_stmt >= rs.len) continue;
    uint8_t block_ind = rs[first_stmt].indent;
    const WorkRec* block[26];
    uint32_t block_len = 0u;
    uint32_t end = first_stmt;
    bool valid = true;
    while (end < rs.len) {
      const WorkRec& cur = rs[end];
      if (cur.blank) { ++end; continue; }
      if (is_label_code(cur.code)) break;
      if (cur.indent < block_ind || (cur.indent == block_ind && !cur.code.empty() && cur.code.p[0] == '}')) break;
      if (cur.indent != block_ind) { valid = false; break; }
      if (is_simple_decl_code(cur.code) || has_break_or_cont(cur.code)) { valid = false; break; }

      // Allow balanced `if`/`else` sub-blocks or simple `if (c) return ...;`
      if (starts_with_if_paren(cur.code)) {
        if (cur.code.ends_with_c("{")) {
          int32_t chain_close = find_block_close(rs.data, rs.len, end);
          bool chain_ok = (chain_close > static_cast<int32_t>(end));
          while (chain_ok && rs[static_cast<uint32_t>(chain_close)].code.starts_with_c("}") &&
                 rs[static_cast<uint32_t>(chain_close)].code.find_c("else") >= 0) {
            if (!rs[static_cast<uint32_t>(chain_close)].code.ends_with_c("{")) { chain_ok = false; break; }
            chain_close = find_block_close(rs.data, rs.len, static_cast<uint32_t>(chain_close));
            if (chain_close < 0) { chain_ok = false; break; }
          }
          if (chain_ok && rs[static_cast<uint32_t>(chain_close)].code.eq_c("}")) {
            uint32_t uc = static_cast<uint32_t>(chain_close);
            for (uint32_t m = end; m <= uc; ++m) {
              Str mc = rs[m].code;
              if (!rs[m].blank && (is_label_code(mc) || is_simple_decl_code(mc) || has_break_or_cont(mc) ||
                  starts_with_kw(mc, "while") || starts_with_kw(mc, "for") || starts_with_kw(mc, "do") ||
                  starts_with_kw(mc, "switch") || starts_with_kw(mc, "case") || starts_with_kw(mc, "default"))) {
                chain_ok = false;
                break;
              }
            }
            if (chain_ok && block_len + (uc - end + 1u) <= 24u) {
              for (uint32_t m = end; m <= uc; ++m) block[block_len++] = &rs[m];
              end = uc + 1u;
              continue;
            }
          }
        }
        int32_t open = cur.code.find_c("(");
        int32_t close = (open >= 0) ? match_paren(cur.code, static_cast<uint32_t>(open)) : -1;
        if (close > open) {
          Str rest = cur.code.slice(static_cast<uint32_t>(close) + 1u, cur.code.n).trim();
          if (rest.empty() && end + 1u < rs.len && !rs[end + 1u].blank &&
              rs[end + 1u].indent == block_ind + 1u && is_return_stmt(rs[end + 1u].code) &&
              !has_brace_char(rs[end + 1u].code)) {
            bool followed_by_else = (end + 2u < rs.len && !rs[end + 2u].blank &&
                                     rs[end + 2u].indent == block_ind && starts_with_kw(rs[end + 2u].code, "else"));
            if (!followed_by_else && block_len + 2u <= 24u) {
              block[block_len++] = &cur;
              block[block_len++] = &rs[end + 1u];
              end += 2u;
              continue;
            }
          } else if (is_return_stmt(rest) && !has_brace_char(rest)) {
            bool followed_by_else = (end + 1u < rs.len && !rs[end + 1u].blank &&
                                     rs[end + 1u].indent == block_ind && starts_with_kw(rs[end + 1u].code, "else"));
            if (!followed_by_else && block_len + 1u <= 24u) {
              block[block_len++] = &cur;
              ++end;
              continue;
            }
          }
        }
        valid = false;
        break;
      }

      if (!cur.code.empty() && cur.code.p[0] == '{' && is_balanced_single_line_block(cur.code) &&
          cur.code.find_c("goto") < 0) {
        if (block_len >= 24u) { valid = false; break; }
        block[block_len++] = &cur;
        ++end;
        continue;
      }
      if (has_brace_char(cur.code) || starts_with_kw(cur.code, "else") ||
          starts_with_kw(cur.code, "while") || starts_with_kw(cur.code, "for") ||
          starts_with_kw(cur.code, "do") || starts_with_kw(cur.code, "switch") ||
          is_case_or_default_line(cur.code)) {
        valid = false;
        break;
      }
      if (block_len >= 24u) { valid = false; break; }
      block[block_len++] = &cur;
      ++end;
      if (is_return_stmt(cur.code) || is_noreturn_stmt(cur.code)) break;
    }
    if (!valid || block_len == 0u ||
        block[block_len - 1u]->indent != block_ind ||
        !(is_return_stmt(block[block_len - 1u]->code) || is_noreturn_stmt(block[block_len - 1u]->code))) {
      continue;
    }
    if (g_idx >= i && g_idx < end) continue;

    uint8_t g_ind = rs[g_idx].indent;
    Str case_hdr = is_case_goto ? case_prefix.trim() : Str{nullptr, 0u};
    out.reserve(ctx.arena, rs.len + 1u);
    for (uint32_t k = 0u; k < rs.len; ++k) {
      if (k >= i && k < end) continue;
      if (k == g_idx) {
        if (is_case_goto) {
          out.push(ctx.arena, clone_rec_code(rs[g_idx], case_hdr));
          for (uint32_t b = 0u; b < block_len; ++b) {
            uint8_t rel = (block[b]->indent >= block_ind) ? static_cast<uint8_t>(block[b]->indent - block_ind) : 0u;
            out.push(ctx.arena, clone_rec_indent(*block[b], static_cast<uint8_t>(g_ind + 1u + rel)));
          }
        } else {
          for (uint32_t b = 0u; b < block_len; ++b) {
            uint8_t rel = (block[b]->indent >= block_ind) ? static_cast<uint8_t>(block[b]->indent - block_ind) : 0u;
            out.push(ctx.arena, clone_rec_indent(*block[b], static_cast<uint8_t>(g_ind + rel)));
          }
        }
        continue;
      }
      out.push(ctx.arena, rs[k]);
    }
    return true;
  }
  return false;
}

// ============================================================================
// Pass 5f: simplify jump-table `switch` blocks with excess `goto` arms
// ============================================================================
bool pass_simplify_switch_gotos(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  struct SwitchArm {
    bool     is_default = false;
    bool     single_line = false;
    bool     terminates = false;
    bool     has_val = false;
    int64_t  val = 0LL;
    Str      label_code;
    Str      body_code;
    uint32_t rec_start = 0u;
    uint32_t rec_end = 0u; // exclusive
  };

  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 's') continue;
    Str raw_sw_expr;
    bool has_brace = false;
    if (!parse_switch_open(r.code, &raw_sw_expr, &has_brace)) continue;
    uint8_t ind = r.indent;
    uint32_t open_idx = i;
    if (!has_brace) {
      uint32_t next_nb = i + 1u;
      while (next_nb < rs.len && rs[next_nb].blank) ++next_nb;
      if (next_nb >= rs.len || rs[next_nb].indent != ind || !rs[next_nb].code.eq_c("{")) continue;
      open_idx = next_nb;
    }
    int32_t close = find_block_close(rs.data, rs.len, open_idx);
    if (close < 0 || !rs[static_cast<uint32_t>(close)].code.eq_c("}")) continue;
    uint32_t uclose = static_cast<uint32_t>(close);

    // Bail if any label appears inside the switch body
    bool has_inner_label = false;
    for (uint32_t k = open_idx + 1u; k < uclose; ++k) {
      if (!rs[k].blank && is_label_code(rs[k].code)) { has_inner_label = true; break; }
    }
    if (has_inner_label) continue;

    // Check if the first non-blank line after `}` is a label `L_exit:`
    uint32_t after_close = uclose + 1u;
    while (after_close < rs.len && rs[after_close].blank) ++after_close;
    Str exit_label = (after_close < rs.len) ? label_name_of(rs[after_close].code) : Str{nullptr, 0u};

    // Extract switch variable name and check preceding `& mask` or enclosing unsigned bound guard
    Str sw_expr = strip_leading_casts_and_parens(raw_sw_expr);
    bool has_bit_mask = false;
    int64_t bit_mask = 0LL;
    bool has_max_bound = false;
    int64_t max_bound = 0LL;
    bool is_unsigned_bound = false;

    if (is_plain_ident(sw_expr)) {
      Str tracked_var = sw_expr;
      int32_t enclosing_if_idx = -1;
      int32_t p_lim = (i > 10u) ? static_cast<int32_t>(i - 10u) : 0;
      for (int32_t p = static_cast<int32_t>(i) - 1; p >= p_lim; --p) {
        const WorkRec& pr = rs[static_cast<uint32_t>(p)];
        if (pr.blank) continue;
        if (ind > 0u && pr.indent == ind - 1u && starts_with_if_paren(pr.code) && pr.code.ends_with_c("{")) {
          enclosing_if_idx = p;
          break;
        }
        if (pr.indent != ind) break;
        if (is_label_code(pr.code) || has_brace_char(pr.code) || is_ctrl_kw_line(pr.code) ||
            is_return_stmt(pr.code) || starts_with_kw(pr.code, "goto") || is_break_stmt(pr.code) ||
            starts_with_kw(pr.code, "continue")) break;
        Str alhs, arhs;
        if (parse_simple_assign_expr(pr.code, &alhs, &arhs) && alhs.eq(tracked_var)) {
          Str rhs = strip_leading_casts_and_parens(arhs);
          // Check `... & <int>`
          int32_t amp = -1;
          for (int32_t ai = static_cast<int32_t>(rhs.n) - 1; ai >= 0; --ai) {
            if (rhs.p[ai] == '&') { amp = ai; break; }
          }
          if (amp > 0 && amp + 1 < static_cast<int32_t>(rhs.n) &&
              rhs.p[amp - 1] != '&' && rhs.p[amp + 1] != '&') {
            int64_t mv = 0LL;
            if (parse_int64_lit(rhs.slice(static_cast<uint32_t>(amp) + 1u, rhs.n), &mv) &&
                mv >= 0LL && mv <= 0x7FFFFFFFLL) {
              has_bit_mask = true;
              bit_mask = mv;
              break;
            }
          }
          if (is_plain_ident(rhs)) {
            tracked_var = rhs;
            continue;
          }
          break;
        }
        // Compound assignment to tracked_var stops tracking
        if (pr.code.n > tracked_var.n && pr.code.slice(0u, tracked_var.n).eq(tracked_var) &&
            !is_word(pr.code.p[tracked_var.n])) {
          uint32_t q = tracked_var.n;
          while (q < pr.code.n && is_ws(pr.code.p[q])) ++q;
          if (q < pr.code.n && (pr.code.p[q] == '=' || (q + 1u < pr.code.n && pr.code.p[q + 1u] == '='))) break;
        }
      }

      if (enclosing_if_idx >= 0) {
        Str if_cond = if_head(rs[static_cast<uint32_t>(enclosing_if_idx)].code);
        if (!if_cond.empty()) {
          Str sc = strip_outer_parens(if_cond).trim();
          // Direct `(unsigned/uint32_t/uint64_t/uint64)v <= MAX` or `v < MAX`
          {
            Str lhs_part = sc;
            bool ucast = false;
            if (!lhs_part.empty() && lhs_part.p[0] == '(') {
              uint32_t ce = match_cast_strip_at(lhs_part, 0u);
              if (ce > 0u) {
                Str ctxt = lhs_part.slice(0u, ce);
                if (ctxt.find_c("unsigned") >= 0 || ctxt.find_c("uint") >= 0) ucast = true;
                lhs_part = lhs_part.slice(ce, lhs_part.n).trim();
              }
            }
            if (lhs_part.n > tracked_var.n && lhs_part.slice(0u, tracked_var.n).eq(tracked_var) &&
                !is_word(lhs_part.p[tracked_var.n])) {
              uint32_t q = tracked_var.n;
              while (q < lhs_part.n && is_ws(lhs_part.p[q])) ++q;
              bool is_le = (q + 1u < lhs_part.n && lhs_part.p[q] == '<' && lhs_part.p[q + 1u] == '=');
              bool is_lt = (!is_le && q < lhs_part.n && lhs_part.p[q] == '<');
              if (is_le || is_lt) {
                q += is_le ? 2u : 1u;
                int64_t mv = 0LL;
                if (parse_int64_lit(lhs_part.slice(q, lhs_part.n), &mv)) {
                  if (is_lt) mv -= 1LL;
                  if (mv >= 0LL && mv <= 0x7FFFFFFFLL) {
                    has_max_bound = true;
                    max_bound = mv;
                    is_unsigned_bound = ucast;
                  }
                }
              }
            }
          }
          // ARM64 CMP + B.HI pattern: `!((__hex_nzcv & 2u) != 0u && (__hex_nzcv & 4u) == 0u)`
          if (!has_max_bound && sc.find_c("__hex_nzcv") >= 0 &&
              sc.find_c("2u") >= 0 && sc.find_c("4u") >= 0 && !sc.empty() && sc.p[0] == '!') {
            Str cmp_var = tracked_var;
            int32_t q_lim = (enclosing_if_idx > 6) ? (enclosing_if_idx - 6) : 0;
            uint8_t if_ind = rs[static_cast<uint32_t>(enclosing_if_idx)].indent;
            for (int32_t q = enclosing_if_idx - 1; q >= q_lim; --q) {
              const WorkRec& qr = rs[static_cast<uint32_t>(q)];
              if (qr.blank) continue;
              if (qr.indent != if_ind) break;
              if (qr.code.find_c("__hex_nzcv") >= 0) {
                // `{ uint32_t __ca = (cast)var, __cb = (cast)MAX; ... __hex_nzcv = ...; }`
                int32_t ca_pos = qr.code.find_c("__ca");
                int32_t cb_pos = qr.code.find_c("__cb");
                if (ca_pos >= 0 && cb_pos > ca_pos) {
                  int32_t eq1 = qr.code.find_c("=", static_cast<uint32_t>(ca_pos));
                  int32_t comma = qr.code.find_c(",", static_cast<uint32_t>(ca_pos));
                  int32_t eq2 = qr.code.find_c("=", static_cast<uint32_t>(cb_pos));
                  int32_t semi = qr.code.find_c(";", static_cast<uint32_t>(cb_pos));
                  if (eq1 >= 0 && comma > eq1 && eq2 > cb_pos && semi > eq2) {
                    Str v1 = strip_leading_casts_and_parens(qr.code.slice(static_cast<uint32_t>(eq1) + 1u, static_cast<uint32_t>(comma)));
                    Str v2 = strip_leading_casts_and_parens(qr.code.slice(static_cast<uint32_t>(eq2) + 1u, static_cast<uint32_t>(semi)));
                    int64_t mv = 0LL;
                    if (v1.eq(cmp_var) && parse_int64_lit(v2, &mv) && mv >= 0LL && mv <= 0x7FFFFFFFLL) {
                      has_max_bound = true;
                      max_bound = mv;
                      is_unsigned_bound = true;
                    }
                  }
                }
                break;
              }
              Str alhs, arhs;
              if (parse_simple_assign_expr(qr.code, &alhs, &arhs) && alhs.eq(cmp_var)) {
                Str rhs = strip_leading_casts_and_parens(arhs);
                if (is_plain_ident(rhs)) { cmp_var = rhs; continue; }
              }
            }
          }
        }
      }
    }

    // Parse switch body into arms
    AVec<SwitchArm> arms;
    uint32_t k = open_idx + 1u;
    bool parse_ok = true;
    int32_t case_ind = -1;
    while (k < uclose) {
      if (rs[k].blank) { ++k; continue; }
      const WorkRec& cur = rs[k];
      if (case_ind < 0) {
        if (cur.indent != ind && cur.indent != ind + 1u) { parse_ok = false; break; }
        case_ind = static_cast<int32_t>(cur.indent);
      }
      if (static_cast<int32_t>(cur.indent) != case_ind) { parse_ok = false; break; }
      Str lbl_code, num_str, body_code;
      int64_t val = 0LL;
      if (parse_one_line_case(cur.code, &lbl_code, &num_str, &val, &body_code)) {
        Str gl;
        bool term = match_goto_stmt(body_code, &gl) || is_break_stmt(body_code) ||
                    is_return_stmt(body_code) || is_noreturn_stmt(body_code);
        arms.push(ctx.arena, {false, true, term, true, val, lbl_code, body_code, k, k + 1u});
        ++k;
        continue;
      }
      if (parse_one_line_default(cur.code, &lbl_code, &body_code)) {
        Str gl;
        bool term = match_goto_stmt(body_code, &gl) || is_break_stmt(body_code) ||
                    is_return_stmt(body_code) || is_noreturn_stmt(body_code);
        arms.push(ctx.arena, {true, true, term, false, 0LL, lbl_code, body_code, k, k + 1u});
        ++k;
        continue;
      }
      if (is_case_or_default_line(cur.code)) {
        uint32_t start = k;
        ++k;
        while (k < uclose && (rs[k].blank || static_cast<int32_t>(rs[k].indent) > case_ind)) ++k;
        uint32_t last_nb = k - 1u;
        while (last_nb > start && rs[last_nb].blank) --last_nb;
        Str gl;
        bool term = (last_nb > start) &&
                    (match_goto_stmt(rs[last_nb].code, &gl) || is_break_stmt(rs[last_nb].code) ||
                     is_return_stmt(rs[last_nb].code) || is_noreturn_stmt(rs[last_nb].code));
        arms.push(ctx.arena, {starts_with_kw(cur.code, "default"), false, term, false, 0LL, cur.code, {nullptr, 0u}, start, k});
        continue;
      }
      parse_ok = false;
      break;
    }
    if (!parse_ok || arms.len < 2u) continue;

    bool changed = false;
    AVec<uint8_t> ft_in;
    ft_in.reserve(ctx.arena, arms.len);
    for (uint32_t a = 0u; a < arms.len; ++a) {
      ft_in.push(ctx.arena, (a > 0u && !arms[a - 1u].terminates) ? 1u : 0u);
    }

    // Track per-arm rewritten single-line record code (if modified)
    AVec<Str> rewritten_code;
    rewritten_code.reserve(ctx.arena, arms.len);
    for (uint32_t a = 0u; a < arms.len; ++a) rewritten_code.push(ctx.arena, {nullptr, 0u});

    // 1. Rewrite `goto exit_label;` -> `break;` inside single-line arms
    if (!exit_label.empty()) {
      for (uint32_t a = 0u; a < arms.len; ++a) {
        Str gl;
        if (arms[a].single_line && match_goto_stmt(arms[a].body_code, &gl) && gl.eq(exit_label)) {
          arms[a].body_code = str_c("break;");
          arms[a].terminates = true;
          StrBuf b;
          b.push_str(ctx.arena, arms[a].label_code);
          b.push_c(ctx.arena, " break;");
          rewritten_code[a] = b.view();
          changed = true;
        }
      }
    }

    // 2. Prune provably unreachable single-line `case K:` arms under `& bit_mask` or `<= max_bound`
    AVec<uint32_t> kept;
    kept.reserve(ctx.arena, arms.len);
    for (uint32_t a = 0u; a < arms.len; ++a) {
      const SwitchArm& arm = arms[a];
      bool out_of_mask = has_bit_mask && arm.has_val && (arm.val < 0LL || (arm.val & ~bit_mask) != 0LL);
      bool out_of_bound = has_max_bound && arm.has_val && ((is_unsigned_bound && arm.val < 0LL) || arm.val > max_bound);
      if ((out_of_mask || out_of_bound) && !arm.is_default && arm.single_line && ft_in[a] == 0u && arm.terminates) {
        changed = true;
        continue;
      }
      kept.push(ctx.arena, a);
    }

    // 3. Drop single-line terminating `case` arms identical to single-line terminating `default:`
    int32_t def_idx = -1;
    for (uint32_t ki = 0u; ki < kept.len; ++ki) {
      uint32_t a = kept[ki];
      if (arms[a].is_default && arms[a].single_line && arms[a].terminates && ft_in[a] == 0u) {
        def_idx = static_cast<int32_t>(a);
        break;
      }
    }
    if (def_idx >= 0) {
      Str def_body = arms[static_cast<uint32_t>(def_idx)].body_code;
      AVec<uint32_t> next_kept;
      next_kept.reserve(ctx.arena, kept.len);
      for (uint32_t ki = 0u; ki < kept.len; ++ki) {
        uint32_t a = kept[ki];
        if (!arms[a].is_default && arms[a].single_line && arms[a].terminates && ft_in[a] == 0u &&
            arms[a].body_code.eq(def_body)) {
          changed = true;
          continue;
        }
        next_kept.push(ctx.arena, a);
      }
      kept = next_kept;
    }

    // 4. Group duplicate single-line terminating `case` arms sharing identical `goto L;` (2+) or `return`/`break` (3+)
    auto body_count = [&](Str bc) -> uint32_t {
      uint32_t cnt = 0u;
      for (uint32_t ki = 0u; ki < kept.len; ++ki) {
        uint32_t a = kept[ki];
        if (!arms[a].is_default && arms[a].single_line && arms[a].terminates && ft_in[a] == 0u &&
            arms[a].body_code.eq(bc)) {
          ++cnt;
        }
      }
      return cnt;
    };
    auto should_group = [&](Str bc) -> bool {
      uint32_t cnt = body_count(bc);
      if (cnt < 2u) return false;
      Str gl;
      if (match_goto_stmt(bc, &gl)) return true;
      return cnt >= 3u;
    };

    AVec<WorkRec> grouped;
    grouped.reserve(ctx.arena, uclose - open_idx);
    AVec<Str> emitted_groups;
    uint8_t ucase_ind = static_cast<uint8_t>(case_ind);
    for (uint32_t ki = 0u; ki < kept.len; ++ki) {
      uint32_t a = kept[ki];
      const SwitchArm& arm = arms[a];
      if (!arm.is_default && arm.single_line && arm.terminates && ft_in[a] == 0u && should_group(arm.body_code)) {
        if (str_set_contains(emitted_groups, arm.body_code)) {
          changed = true;
          continue;
        }
        str_set_add(ctx.arena, emitted_groups, arm.body_code);
        for (uint32_t kj = 0u; kj < kept.len; ++kj) {
          uint32_t m = kept[kj];
          if (!arms[m].is_default && arms[m].single_line && arms[m].terminates && ft_in[m] == 0u &&
              arms[m].body_code.eq(arm.body_code)) {
            WorkRec w = clone_rec_code(rs[arms[m].rec_start], arms[m].label_code);
            w.indent = ucase_ind;
            grouped.push(ctx.arena, w);
          }
        }
        const WorkRec& base_r = rs[arm.rec_start];
        grouped.push(ctx.arena, make_synth_rec(base_r.orig_idx, static_cast<uint8_t>(ucase_ind + 1u),
                                               arm.body_code, base_r.lits_idx, HEX_STRUCT_KIND_STMT, false));
        changed = true;
        continue;
      }
      if (!rewritten_code[a].empty()) {
        grouped.push(ctx.arena, clone_rec_code(rs[arm.rec_start], rewritten_code[a]));
      } else {
        for (uint32_t ri = arm.rec_start; ri < arm.rec_end; ++ri) grouped.push(ctx.arena, rs[ri]);
      }
    }

    if (!changed) continue;
    out.reserve(ctx.arena, rs.len + grouped.len);
    for (uint32_t t = 0u; t <= open_idx; ++t) out.push(ctx.arena, rs[t]);
    for (uint32_t g = 0u; g < grouped.len; ++g) out.push(ctx.arena, grouped[g]);
    for (uint32_t t = uclose; t < rs.len; ++t) out.push(ctx.arena, rs[t]);
    return true;
  }
  return false;
}

// ============================================================================
// Pass 5f-1b: convert single-scalar-integer-var `if (v == K) goto/return` chains to `switch`
// ============================================================================
bool pass_if_chain_to_switch(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  AVec<LabelRefCount> refs;
  collect_goto_ref_counts(ctx.arena, rs, refs);

  struct CaseArm {
    int64_t val = 0LL;
    Str     stmt;
  };
  struct RangeGuard {
    uint8_t op_kind = 0u;
    uint8_t cast_kind = 0u;
    int64_t val = 0LL;
  };

  auto try_match_chain = [&](uint32_t start, uint32_t limit, uint8_t ind, bool wrapped, uint32_t entry_idx,
                             Str outer_base, int64_t outer_val, uint8_t outer_cast_kind, bool outer_has_u32_init,
                             Str* out_ctrl, AVec<CaseArm>& out_cases, Str* out_default, uint32_t* out_end) -> bool {
    Str ctrl_expr;
    Str base_var = outer_base;
    uint8_t eq_cast_kind = 0u;
    bool var_is_u32_safe = outer_has_u32_init;
    AVec<RangeGuard> rguards;
    Str range_stmt;
    uint32_t k = start;

    while (k < limit) {
      if (rs[k].blank) { ++k; continue; }
      if (rs[k].indent != ind) break;
      if (!starts_with_if_paren(rs[k].code) || has_brace_char(rs[k].code)) break;
      int32_t op = rs[k].code.find_c("(");
      int32_t cp = (op >= 0) ? match_paren(rs[k].code, static_cast<uint32_t>(op)) : -1;
      if (cp <= op) break;
      Str cond = rs[k].code.slice(static_cast<uint32_t>(op) + 1u, static_cast<uint32_t>(cp)).trim();
      Str tail = rs[k].code.slice(static_cast<uint32_t>(cp) + 1u, rs[k].code.n).trim();
      uint32_t stmt_end = k;
      if (tail.empty()) {
        uint32_t nxt = k + 1u;
        while (nxt < limit && rs[nxt].blank) ++nxt;
        if (nxt >= limit || rs[nxt].indent <= ind) break;
        tail = rs[nxt].code.trim();
        stmt_end = nxt;
      }
      uint32_t after_stmt = stmt_end + 1u;
      while (after_stmt < limit && rs[after_stmt].blank) ++after_stmt;
      if (after_stmt < limit && starts_with_kw(rs[after_stmt].code, "else")) break;

      Str gl;
      bool is_goto_ok = match_goto_stmt(tail, &gl) && lookup_goto_ref_count(refs, gl) == 1u;
      bool is_ret_ok = is_return_stmt(tail) || is_noreturn_stmt(tail);
      if (!is_goto_ok && !is_ret_ok) break;

      Str ce, bv;
      uint8_t ckind = 0u;
      int64_t val = 0LL;
      uint8_t opk = parse_scalar_int_cmp(cond, &ce, &bv, &ckind, &val);
      if (opk == 0u || opk == 2u) break;
      if (is_decl_ptr_or_float_var(ctx, rs.data, rs.len, bv)) break;
      if (base_var.empty()) {
        base_var = bv;
        if (!var_is_u32_safe) {
          var_is_u32_safe = is_u32_zero_ext_init_before(rs.data, entry_idx, bv) ||
                            is_decl_32bit_int_var(rs.data, rs.len, bv);
        }
      } else if (!base_var.eq(bv)) {
        break;
      }

      if (opk == 1u) {
        if (ctrl_expr.empty()) {
          ctrl_expr = ce;
          eq_cast_kind = ckind;
        } else if (!ctrl_expr.eq(ce)) {
          if (var_is_u32_safe &&
              ((eq_cast_kind == 0u && ckind == 2u) || (eq_cast_kind == 2u && ckind == 0u))) {
            if (ckind == 2u) {
              ctrl_expr = ce;
              eq_cast_kind = 2u;
            }
          } else {
            break;
          }
        }
        bool dup = (wrapped && val == outer_val);
        for (uint32_t c = 0u; !dup && c < out_cases.len; ++c) {
          if (out_cases[c].val == val) dup = true;
        }
        if (dup) return false;
        for (uint32_t rg = 0u; rg < rguards.len; ++rg) {
          if (eval_range_guard(rguards[rg].op_kind, rguards[rg].cast_kind, val, rguards[rg].val)) {
            return false;
          }
        }
        out_cases.push(ctx.arena, {val, tail});
      } else {
        if (!is_ret_ok) break;
        if (range_stmt.empty()) range_stmt = tail;
        else if (!range_stmt.eq(tail)) return false;
        rguards.push(ctx.arena, {opk, ckind, val});
      }
      k = stmt_end + 1u;
    }

    uint32_t min_cases = wrapped ? 2u : 3u;
    if (out_cases.len < min_cases || ctrl_expr.empty()) return false;
    if (wrapped) {
      const bool exact_width_match = (outer_cast_kind == eq_cast_kind);
      const bool u32_init_ok = var_is_u32_safe &&
                               ((outer_cast_kind == 0u && eq_cast_kind == 2u) ||
                                (outer_cast_kind == 2u && eq_cast_kind == 0u));
      if (!exact_width_match && !u32_init_ok) return false;
    }

    while (k < limit && rs[k].blank) ++k;
    if (k >= limit || rs[k].indent != ind) return false;
    Str fb = rs[k].code.trim();
    Str fb_gl;
    bool fb_ok = is_return_stmt(fb) || is_noreturn_stmt(fb) ||
                 (match_goto_stmt(fb, &fb_gl) && lookup_goto_ref_count(refs, fb_gl) == 1u);
    if (!fb_ok) return false;
    if (!range_stmt.empty() && !range_stmt.eq(fb)) return false;
    if (wrapped) {
      uint32_t rem = k + 1u;
      while (rem < limit && rs[rem].blank) ++rem;
      if (rem != limit) return false;
    }
    *out_ctrl = ctrl_expr;
    *out_default = fb;
    *out_end = k;
    return true;
  };

  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank || !starts_with_if_paren(rs[i].code)) continue;
    uint8_t ind = rs[i].indent;
    if (is_preceded_by_braceless_parent(rs.data, i)) continue;

    // Form 1: Wrapped `if (v != K0) { <chain> <fallback> }` (no else)
    if (rs[i].code.p[rs[i].code.n - 1u] == '{') {
      int32_t op = rs[i].code.find_c("(");
      int32_t cp = (op >= 0) ? match_paren(rs[i].code, static_cast<uint32_t>(op)) : -1;
      if (cp > op) {
        Str cond = rs[i].code.slice(static_cast<uint32_t>(op) + 1u, static_cast<uint32_t>(cp)).trim();
        Str oce, obv;
        uint8_t ock = 0u;
        int64_t oval = 0LL;
        if (parse_scalar_int_cmp(cond, &oce, &obv, &ock, &oval) == 2u &&
            !is_decl_ptr_or_float_var(ctx, rs.data, rs.len, obv)) {
          int32_t close = find_block_close(rs.data, rs.len, i);
          if (close > static_cast<int32_t>(i) + 2) {
            uint32_t uclose = static_cast<uint32_t>(close);
            uint32_t after_close = uclose + 1u;
            while (after_close < rs.len && rs[after_close].blank) ++after_close;
            if (rs[uclose].code.eq_c("}") &&
                (after_close >= rs.len || !starts_with_kw(rs[after_close].code, "else"))) {
              bool has_u32_init = is_u32_zero_ext_init_before(rs.data, i, obv) ||
                                  is_decl_32bit_int_var(rs.data, rs.len, obv);
              Str ctrl_expr, def_stmt;
              AVec<CaseArm> cases;
              uint32_t end_k = 0u;
              if (try_match_chain(i + 1u, uclose, static_cast<uint8_t>(ind + 1u), true, i,
                                  obv, oval, ock, has_u32_init, &ctrl_expr, cases, &def_stmt, &end_k)) {
                out.reserve(ctx.arena, rs.len + cases.len + 4u);
                for (uint32_t t = 0u; t < i; ++t) out.push(ctx.arena, rs[t]);
                StrBuf sh;
                sh.push_c(ctx.arena, "switch ( ");
                sh.push_str(ctx.arena, ctrl_expr);
                sh.push_c(ctx.arena, " ) {");
                out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, ind, sh.view(), -1, HEX_STRUCT_KIND_CTRL, false));
                {
                  StrBuf cb;
                  cb.push_c(ctx.arena, "case ");
                  push_i64_dec(cb, ctx.arena, oval);
                  cb.push_c(ctx.arena, ": break;");
                  out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, static_cast<uint8_t>(ind + 1u), cb.view(), -1, HEX_STRUCT_KIND_CTRL, false));
                }
                for (uint32_t c = 0u; c < cases.len; ++c) {
                  StrBuf cb;
                  cb.push_c(ctx.arena, "case ");
                  push_i64_dec(cb, ctx.arena, cases[c].val);
                  cb.push_c(ctx.arena, ": ");
                  cb.push_str(ctx.arena, cases[c].stmt);
                  out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, static_cast<uint8_t>(ind + 1u), cb.view(), -1, HEX_STRUCT_KIND_CTRL, false));
                }
                {
                  StrBuf db;
                  db.push_c(ctx.arena, "default: ");
                  db.push_str(ctx.arena, def_stmt);
                  out.push(ctx.arena, make_synth_rec(rs[end_k].orig_idx, static_cast<uint8_t>(ind + 1u), db.view(), -1, HEX_STRUCT_KIND_CTRL, false));
                }
                out.push(ctx.arena, make_synth_rec(rs[uclose].orig_idx, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, false));
                for (uint32_t t = uclose + 1u; t < rs.len; ++t) out.push(ctx.arena, rs[t]);
                return true;
              }
            }
          }
        }
      }
      continue;
    }

    // Form 2: Flat `if (v == K) goto/ret; ... <fallback>`
    Str ctrl_expr, def_stmt;
    AVec<CaseArm> cases;
    uint32_t end_k = 0u;
    if (try_match_chain(i, rs.len, ind, false, i, {nullptr, 0u}, 0LL, 0u, false, &ctrl_expr, cases, &def_stmt, &end_k)) {
      out.reserve(ctx.arena, rs.len + cases.len + 4u);
      for (uint32_t t = 0u; t < i; ++t) out.push(ctx.arena, rs[t]);
      StrBuf sh;
      sh.push_c(ctx.arena, "switch ( ");
      sh.push_str(ctx.arena, ctrl_expr);
      sh.push_c(ctx.arena, " ) {");
      out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, ind, sh.view(), -1, HEX_STRUCT_KIND_CTRL, false));
      for (uint32_t c = 0u; c < cases.len; ++c) {
        StrBuf cb;
        cb.push_c(ctx.arena, "case ");
        push_i64_dec(cb, ctx.arena, cases[c].val);
        cb.push_c(ctx.arena, ": ");
        cb.push_str(ctx.arena, cases[c].stmt);
        out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, static_cast<uint8_t>(ind + 1u), cb.view(), -1, HEX_STRUCT_KIND_CTRL, false));
      }
      {
        StrBuf db;
        db.push_c(ctx.arena, "default: ");
        db.push_str(ctx.arena, def_stmt);
        out.push(ctx.arena, make_synth_rec(rs[end_k].orig_idx, static_cast<uint8_t>(ind + 1u), db.view(), -1, HEX_STRUCT_KIND_CTRL, false));
      }
      out.push(ctx.arena, make_synth_rec(rs[end_k].orig_idx, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, false));
      for (uint32_t t = end_k + 1u; t < rs.len; ++t) out.push(ctx.arena, rs[t]);
      return true;
    }
  }
  return false;
}

// ============================================================================
// Pass 5f-2: fold Duff's-device `switch` + `do`/`while(1)`/`L: ... goto L;`
// ============================================================================
bool pass_fold_switch_into_do_loop(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  AVec<LabelRefCount> refs;
  collect_goto_ref_counts(ctx.arena, rs, refs);

  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& hdr = rs[i];
    if (hdr.blank || hdr.code.empty() || hdr.code.p[0] != 's') continue;
    Str sw_expr;
    bool has_brace = false;
    if (!parse_switch_open(hdr.code, &sw_expr, &has_brace)) continue;
    uint8_t ind = hdr.indent;
    uint32_t body_start = i + 1u;
    bool allman_sw = false;
    if (!has_brace) {
      if (body_start >= rs.len || !rs[body_start].code.eq_c("{") || rs[body_start].indent != ind) continue;
      allman_sw = true;
      ++body_start;
    }
    int32_t sw_end = -1;
    for (uint32_t k = body_start; k < rs.len; ++k) {
      if (rs[k].indent == ind && rs[k].code.eq_c("}")) { sw_end = static_cast<int32_t>(k); break; }
    }
    if (sw_end < 0) continue;
    uint32_t usw_end = static_cast<uint32_t>(sw_end);

    struct GotoCaseGroup {
      Str      label;
      AVec<Str> case_lbls;
      int32_t  found_pos = -1;
    };
    AVec<Str> break_cases;
    AVec<GotoCaseGroup> goto_cases;
    AVec<uint32_t> default_arms;
    Str default_goto_lbl;
    int32_t default_goto_arm = -1;
    bool valid_sw = true;

    for (uint32_t k = body_start; k < usw_end; ++k) {
      const WorkRec& r = rs[k];
      if (r.blank) continue;
      Str lbl_code, num_str, stmt;
      int64_t val = 0LL;
      if (parse_one_line_case(r.code, &lbl_code, &num_str, &val, &stmt)) {
        StrBuf cb;
        cb.push_c(ctx.arena, "case ");
        cb.push_str(ctx.arena, num_str);
        cb.push_ch(ctx.arena, ':');
        Str case_lbl = cb.view();
        if (stmt.eq_c("break;")) {
          break_cases.push(ctx.arena, case_lbl);
          continue;
        }
        Str gl;
        if (match_goto_stmt(stmt, &gl) && lookup_goto_ref_count(refs, gl) == 1u) {
          int32_t gi = -1;
          for (uint32_t g = 0u; g < goto_cases.len; ++g) {
            if (goto_cases[g].label.eq(gl)) { gi = static_cast<int32_t>(g); break; }
          }
          if (gi < 0) {
            GotoCaseGroup grp{};
            grp.label = gl;
            grp.case_lbls.push(ctx.arena, case_lbl);
            goto_cases.push(ctx.arena, grp);
          } else {
            goto_cases[static_cast<uint32_t>(gi)].case_lbls.push(ctx.arena, case_lbl);
          }
          continue;
        }
        valid_sw = false;
        break;
      }
      if (parse_one_line_default(r.code, &lbl_code, &stmt)) {
        if (is_return_stmt(stmt) || is_noreturn_stmt(stmt)) {
          default_arms.push(ctx.arena, k);
          continue;
        }
        Str dgl;
        if (default_goto_arm < 0 && match_goto_stmt(stmt, &dgl)) {
          default_goto_lbl = dgl;
          default_goto_arm = static_cast<int32_t>(k);
          default_arms.push(ctx.arena, k);
          continue;
        }
      }
      valid_sw = false;
      break;
    }
    if (!valid_sw || goto_cases.len < 2u || default_arms.len == 0u) continue;

    auto check_default_goto_exit = [&](uint32_t after_idx) -> bool {
      if (default_goto_arm < 0) return true;
      uint32_t nxt = after_idx;
      while (nxt < rs.len) {
        if (rs[nxt].blank) { ++nxt; continue; }
        if (is_non_loop_non_else_close(rs.data, rs.len, nxt)) { ++nxt; continue; }
        break;
      }
      return nxt < rs.len && label_name_of(rs[nxt].code).eq(default_goto_lbl);
    };

    uint32_t after_sw = usw_end + 1u;
    while (after_sw < rs.len && rs[after_sw].blank) ++after_sw;
    if (after_sw >= rs.len) continue;

    // Shape 1: Direct `do { ... } while (...);` or `while ( 1 ) { ... }`
    uint32_t loop_start = after_sw;
    uint32_t loop_body_start = loop_start + 1u;
    int32_t loop_end = -1;
    bool is_direct_do = false;
    bool is_direct_w1 = false;
    if (rs[loop_start].indent == ind) {
      if (rs[loop_start].code.eq_c("do")) {
        if (loop_body_start < rs.len && rs[loop_body_start].code.eq_c("{") && rs[loop_body_start].indent == ind) {
          ++loop_body_start;
          is_direct_do = true;
        }
      } else if (rs[loop_start].code.eq_c("do {")) {
        is_direct_do = true;
      } else if (is_while_one(rs[loop_start].code) && rs[loop_start].code.p[rs[loop_start].code.n - 1u] == '{') {
        is_direct_w1 = true;
      }
    }

    if (is_direct_do || is_direct_w1) {
      if (is_direct_do) {
        for (uint32_t k = loop_body_start; k < rs.len; ++k) {
          if (rs[k].indent == ind && rs[k].code.starts_with_c("}") && rs[k].code.find_c("while") >= 0) {
            loop_end = static_cast<int32_t>(k);
            break;
          }
        }
      } else {
        loop_end = find_block_close(rs.data, rs.len, loop_start);
      }
      if (loop_end >= 0) {
        uint32_t uloop_end = static_cast<uint32_t>(loop_end);
        if (!check_default_goto_exit(uloop_end + 1u)) continue;
        bool unsafe_body = false;
        uint32_t found_cnt = 0u;
        int32_t body_depth = 0;
        for (uint32_t k = loop_body_start; k < uloop_end; ++k) {
          Str c = rs[k].code;
          if (c.empty()) continue;
          if (starts_with_kw(c, "switch") || has_untracked_braces(c)) { unsafe_body = true; break; }
          if (c.p[0] == '}' && body_depth > 0) --body_depth;
          if (body_depth == 0) {
            Str lb = label_name_of(c);
            if (!lb.empty()) {
              for (uint32_t g = 0u; g < goto_cases.len; ++g) {
                if (goto_cases[g].label.eq(lb)) {
                  if (goto_cases[g].found_pos < 0) ++found_cnt;
                  goto_cases[g].found_pos = static_cast<int32_t>(k);
                }
              }
            }
          }
          if (c.p[c.n - 1u] == '{') ++body_depth;
        }
        if (!unsafe_body && found_cnt == goto_cases.len) {
          out.reserve(ctx.arena, rs.len + break_cases.len + goto_cases.len * 2u);
          for (uint32_t t = 0u; t < i; ++t) out.push(ctx.arena, rs[t]);
          out.push(ctx.arena, hdr);
          if (allman_sw) out.push(ctx.arena, rs[i + 1u]);
          for (uint32_t d = 0u; d < default_arms.len; ++d) {
            if (static_cast<int32_t>(default_arms[d]) == default_goto_arm) {
              out.push(ctx.arena, clone_rec_code(rs[default_arms[d]], str_c("default: break;")));
            } else {
              out.push(ctx.arena, rs[default_arms[d]]);
            }
          }
          for (uint32_t b = 0u; b < break_cases.len; ++b) {
            out.push(ctx.arena, make_synth_rec(hdr.orig_idx, static_cast<uint8_t>(ind + 1u), break_cases[b], -1, HEX_STRUCT_KIND_CTRL, false));
          }
          for (uint32_t k = loop_start; k <= uloop_end; ++k) {
            const WorkRec& r = rs[k];
            Str lb = label_name_of(r.code);
            if (!lb.empty()) {
              int32_t gi = -1;
              for (uint32_t g = 0u; g < goto_cases.len; ++g) {
                if (goto_cases[g].label.eq(lb)) { gi = static_cast<int32_t>(g); break; }
              }
              if (gi >= 0) {
                const GotoCaseGroup& grp = goto_cases[static_cast<uint32_t>(gi)];
                for (uint32_t cl = 0u; cl < grp.case_lbls.len; ++cl) {
                  out.push(ctx.arena, make_synth_rec(r.orig_idx, static_cast<uint8_t>(ind + 1u), grp.case_lbls[cl], -1, HEX_STRUCT_KIND_CTRL, false));
                }
                continue;
              }
            }
            out.push(ctx.arena, r.blank ? r : clone_rec_indent(r, static_cast<uint8_t>(r.indent + 1u)));
          }
          out.push(ctx.arena, rs[usw_end]);
          for (uint32_t t = uloop_end + 1u; t < rs.len; ++t) out.push(ctx.arena, rs[t]);
          return true;
        }
      }
      continue;
    }

    // Shape 1b: Bare backward-goto Duff loop immediately after switch (`L_head: <body> goto L_head;`)
    // where interior labels are exclusively targeted by this switch's goto_cases.
    {
      Str head_lb = label_name_of(rs[after_sw].code);
      if (!head_lb.empty() && lookup_goto_ref_count(refs, head_lb) == 1u) {
        int32_t back_idx = -1;
        int32_t bd = 0;
        bool ok_bare = true;
        uint32_t found_cnt = 0u;
        for (uint32_t k = after_sw + 1u; k < rs.len; ++k) {
          if (rs[k].blank) continue;
          Str c = rs[k].code;
          if (!is_label_code(c) && rs[k].indent < ind) { ok_bare = false; break; }
          if (bd == 0 && rs[k].indent == ind) {
            Str gl;
            if (match_goto_stmt(c, &gl) && gl.eq(head_lb) && !is_preceded_by_braceless_parent(rs.data, k)) {
              back_idx = static_cast<int32_t>(k);
              break;
            }
            if ((!c.empty() && c.p[0] == '}') || is_case_or_default_line(c) || is_simple_decl_code(c) ||
                starts_with_kw(c, "switch")) {
              ok_bare = false;
              break;
            }
          }
          if (bd == 0) {
            Str lb = label_name_of(c);
            if (!lb.empty()) {
              for (uint32_t g = 0u; g < goto_cases.len; ++g) {
                if (goto_cases[g].label.eq(lb)) {
                  if (goto_cases[g].found_pos < 0) ++found_cnt;
                  goto_cases[g].found_pos = static_cast<int32_t>(k);
                }
              }
            }
          }
          for (uint32_t p = 0u; p < c.n; ++p) {
            if (c.p[p] == '{') ++bd;
            else if (c.p[p] == '}') --bd;
          }
          if (bd < 0) { ok_bare = false; break; }
        }
        if (ok_bare && back_idx > static_cast<int32_t>(after_sw) + 1 && bd == 0 &&
            found_cnt == goto_cases.len &&
            check_default_goto_exit(static_cast<uint32_t>(back_idx) + 1u) &&
            !has_uncaptured_break_or_continue(rs.data, after_sw + 1u, static_cast<uint32_t>(back_idx), true, true)) {
          uint32_t uback = static_cast<uint32_t>(back_idx);
          out.reserve(ctx.arena, rs.len + break_cases.len + goto_cases.len * 2u + 4u);
          for (uint32_t t = 0u; t < i; ++t) out.push(ctx.arena, rs[t]);
          out.push(ctx.arena, hdr);
          if (allman_sw) out.push(ctx.arena, rs[i + 1u]);
          for (uint32_t d = 0u; d < default_arms.len; ++d) {
            if (static_cast<int32_t>(default_arms[d]) == default_goto_arm) {
              out.push(ctx.arena, clone_rec_code(rs[default_arms[d]], str_c("default: break;")));
            } else {
              out.push(ctx.arena, rs[default_arms[d]]);
            }
          }
          for (uint32_t b = 0u; b < break_cases.len; ++b) {
            out.push(ctx.arena, make_synth_rec(hdr.orig_idx, static_cast<uint8_t>(ind + 1u), break_cases[b], -1, HEX_STRUCT_KIND_CTRL, false));
          }
          out.push(ctx.arena, make_synth_rec(rs[after_sw].orig_idx, static_cast<uint8_t>(ind + 1u), str_c("while ( 1 ) {"), -1, HEX_STRUCT_KIND_CTRL, false));
          for (uint32_t k = after_sw + 1u; k < uback; ++k) {
            const WorkRec& r = rs[k];
            Str lb = label_name_of(r.code);
            if (!lb.empty()) {
              int32_t gi = -1;
              for (uint32_t g = 0u; g < goto_cases.len; ++g) {
                if (goto_cases[g].label.eq(lb)) { gi = static_cast<int32_t>(g); break; }
              }
              if (gi >= 0) {
                const GotoCaseGroup& grp = goto_cases[static_cast<uint32_t>(gi)];
                for (uint32_t cl = 0u; cl < grp.case_lbls.len; ++cl) {
                  out.push(ctx.arena, make_synth_rec(r.orig_idx, static_cast<uint8_t>(ind + 1u), grp.case_lbls[cl], -1, HEX_STRUCT_KIND_CTRL, false));
                }
                continue;
              }
            }
            out.push(ctx.arena, r.blank ? r : clone_rec_indent(r, static_cast<uint8_t>(r.indent + 2u)));
          }
          out.push(ctx.arena, make_synth_rec(rs[uback].orig_idx, static_cast<uint8_t>(ind + 1u), str_c("}"), -1, HEX_STRUCT_KIND_CTRL, false));
          out.push(ctx.arena, rs[usw_end]);
          for (uint32_t t = uback + 1u; t < rs.len; ++t) out.push(ctx.arena, rs[t]);
          return true;
        }
      }
    }

    // Shape 2: Peeled straight-line statements + guarded `if (cond) { [L_head:] do { ... } while (...); }`
    int32_t guard_if = -1;
    bool peel_ok = true;
    uint32_t peel_stmts = 0u;
    for (uint32_t k = after_sw; k < rs.len && peel_stmts <= 24u; ++k) {
      if (rs[k].blank) continue;
      if (rs[k].indent != ind) { peel_ok = false; break; }
      Str c = rs[k].code;
      if (starts_with_if_paren(c) && c.p[c.n - 1u] == '{') {
        guard_if = static_cast<int32_t>(k);
        break;
      }
      if (has_brace_char(c) || is_ctrl_kw_line(c) || is_case_or_default_line(c) ||
          is_label_code(c) || is_simple_decl_code(c) ||
          line_has_kw_token(c, "break") || line_has_kw_token(c, "continue") || line_has_kw_token(c, "switch")) {
        peel_ok = false;
        break;
      }
      ++peel_stmts;
    }
    if (!peel_ok || guard_if < 0) continue;
    uint32_t uguard_if = static_cast<uint32_t>(guard_if);
    int32_t guard_close = find_block_close(rs.data, rs.len, uguard_if);
    if (guard_close < 0) continue;
    uint32_t uguard_close = static_cast<uint32_t>(guard_close);
    uint32_t after_guard = uguard_close + 1u;
    while (after_guard < rs.len && rs[after_guard].blank) ++after_guard;
    if (!rs[uguard_close].code.eq_c("}") ||
        (after_guard < rs.len && starts_with_kw(rs[after_guard].code, "else"))) continue;
    if (!check_default_goto_exit(uguard_close + 1u)) continue;

    uint32_t cur_k = uguard_if + 1u;
    while (cur_k < uguard_close && rs[cur_k].blank) ++cur_k;
    int32_t head_lbl_idx = -1;
    Str head_lbl;
    if (cur_k < uguard_close) {
      Str lb = label_name_of(rs[cur_k].code);
      if (!lb.empty()) {
        head_lbl_idx = static_cast<int32_t>(cur_k);
        head_lbl = lb;
        ++cur_k;
        while (cur_k < uguard_close && rs[cur_k].blank) ++cur_k;
      }
    }
    if (cur_k >= uguard_close || rs[cur_k].indent != static_cast<uint8_t>(ind + 1u)) continue;
    uint32_t do_start = cur_k;
    uint32_t do_body_start = do_start + 1u;
    if (rs[do_start].code.eq_c("do")) {
      if (do_body_start >= uguard_close || !rs[do_body_start].code.eq_c("{") ||
          rs[do_body_start].indent != static_cast<uint8_t>(ind + 1u)) continue;
      ++do_body_start;
    } else if (!rs[do_start].code.eq_c("do {")) {
      continue;
    }
    int32_t do_end = -1;
    for (uint32_t k = do_body_start; k < uguard_close; ++k) {
      if (rs[k].indent == static_cast<uint8_t>(ind + 1u) &&
          rs[k].code.starts_with_c("}") && rs[k].code.find_c("while") >= 0) {
        do_end = static_cast<int32_t>(k);
        break;
      }
    }
    if (do_end < 0) continue;
    uint32_t udo_end = static_cast<uint32_t>(do_end);
    bool tail_blank = true;
    for (uint32_t k = udo_end + 1u; k < uguard_close; ++k) {
      if (!rs[k].blank) { tail_blank = false; break; }
    }
    if (!tail_blank) continue;

    bool unsafe_body = false;
    uint32_t found_cnt = 0u;
    if (head_lbl_idx >= 0) {
      for (uint32_t g = 0u; g < goto_cases.len; ++g) {
        if (goto_cases[g].label.eq(head_lbl)) {
          if (goto_cases[g].found_pos < 0) ++found_cnt;
          goto_cases[g].found_pos = head_lbl_idx;
        }
      }
    }
    int32_t body_depth = 0;
    for (uint32_t k = do_body_start; k < udo_end; ++k) {
      Str c = rs[k].code;
      if (c.empty()) continue;
      if (starts_with_kw(c, "switch") || has_untracked_braces(c)) { unsafe_body = true; break; }
      if (c.p[0] == '}' && body_depth > 0) --body_depth;
      if (body_depth == 0) {
        Str lb = label_name_of(c);
        if (!lb.empty()) {
          for (uint32_t g = 0u; g < goto_cases.len; ++g) {
            if (goto_cases[g].label.eq(lb)) {
              if (goto_cases[g].found_pos < 0) ++found_cnt;
              goto_cases[g].found_pos = static_cast<int32_t>(k);
            }
          }
        }
      }
      if (c.p[c.n - 1u] == '{') ++body_depth;
    }
    if (unsafe_body || found_cnt != goto_cases.len) continue;

    out.reserve(ctx.arena, rs.len + break_cases.len + goto_cases.len * 2u);
    for (uint32_t t = 0u; t < i; ++t) out.push(ctx.arena, rs[t]);
    out.push(ctx.arena, hdr);
    if (allman_sw) out.push(ctx.arena, rs[i + 1u]);
    for (uint32_t d = 0u; d < default_arms.len; ++d) {
      if (static_cast<int32_t>(default_arms[d]) == default_goto_arm) {
        out.push(ctx.arena, clone_rec_code(rs[default_arms[d]], str_c("default: break;")));
      } else {
        out.push(ctx.arena, rs[default_arms[d]]);
      }
    }
    for (uint32_t b = 0u; b < break_cases.len; ++b) {
      out.push(ctx.arena, make_synth_rec(hdr.orig_idx, static_cast<uint8_t>(ind + 1u), break_cases[b], -1, HEX_STRUCT_KIND_CTRL, false));
    }
    for (uint32_t k = after_sw; k <= uguard_close; ++k) {
      const WorkRec& r = rs[k];
      Str lb = label_name_of(r.code);
      if (!lb.empty()) {
        int32_t gi = -1;
        for (uint32_t g = 0u; g < goto_cases.len; ++g) {
          if (goto_cases[g].label.eq(lb)) { gi = static_cast<int32_t>(g); break; }
        }
        if (gi >= 0) {
          const GotoCaseGroup& grp = goto_cases[static_cast<uint32_t>(gi)];
          for (uint32_t cl = 0u; cl < grp.case_lbls.len; ++cl) {
            out.push(ctx.arena, make_synth_rec(r.orig_idx, static_cast<uint8_t>(ind + 2u), grp.case_lbls[cl], -1, HEX_STRUCT_KIND_CTRL, false));
          }
          continue;
        }
      }
      out.push(ctx.arena, r.blank ? r : clone_rec_indent(r, static_cast<uint8_t>(r.indent + 1u)));
    }
    out.push(ctx.arena, rs[usw_end]);
    for (uint32_t t = uguard_close + 1u; t < rs.len; ++t) out.push(ctx.arena, rs[t]);
    return true;
  }
  return false;
}

// ============================================================================
// Pass 5g: drop unreachable `goto L;` immediately after a noreturn call
// ============================================================================
bool pass_drop_dead_after_noreturn(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  AVec<uint8_t> drop;
  drop.reserve(ctx.arena, rs.len);
  for (uint32_t i = 0u; i < rs.len; ++i) drop.push(ctx.arena, 0u);
  bool any = false;
  for (uint32_t i = 0u; i + 1u < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || !is_noreturn_stmt(r.code) || is_preceded_by_braceless_parent(rs.data, i)) continue;
    uint32_t j = i + 1u;
    while (j < rs.len && rs[j].blank) ++j;
    Str gl;
    if (j < rs.len && rs[j].indent == r.indent && match_goto_stmt(rs[j].code, &gl)) {
      drop[j] = 1u;
      any = true;
    }
  }
  if (!any) return false;
  out.reserve(ctx.arena, rs.len);
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (!drop[i]) out.push(ctx.arena, rs[i]);
  }
  return true;
}

// ============================================================================
// Pass 5g-2: hoist non-loop return tail out of `while ( 1 ) { ... }`
// ============================================================================
bool pass_hoist_loop_return_tail(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& hdr = rs[i];
    if (hdr.blank || hdr.code.empty() || hdr.code.p[hdr.code.n - 1u] != '{' || !is_while_one(hdr.code)) continue;
    int32_t close = find_block_close(rs.data, rs.len, i);
    if (close < 0) continue;
    uint32_t uclose = static_cast<uint32_t>(close);
    uint8_t ind = hdr.indent;

    // Mandatory safety: NO top-level `break;` anywhere in the `while ( 1 )` body.
    if (has_uncaptured_break_or_continue(rs.data, i + 1u, uclose, true, false)) continue;

    int32_t last_k = static_cast<int32_t>(uclose) - 1;
    while (last_k > static_cast<int32_t>(i) && rs[last_k].blank) --last_k;
    if (last_k <= static_cast<int32_t>(i)) continue;
    if (rs[last_k].indent != static_cast<uint8_t>(ind + 1u)) continue;
    if (!is_return_stmt(rs[last_k].code) && !is_noreturn_stmt(rs[last_k].code)) continue;

    int32_t last_cont = -1;
    int32_t bd = 0;
    for (uint32_t k = i + 1u; k < uclose; ++k) {
      if (rs[k].blank) continue;
      Str c = rs[k].code;
      if (!c.empty() && c.p[0] == '}' && bd > 0) --bd;
      if (bd == 0 && line_has_kw_token(c, "continue")) {
        // (b) Exclude braceless inner loop `while (...) continue;` / `for (...) continue;`
        bool braceless_inner_loop =
            starts_with_kw(c, "while") || starts_with_kw(c, "for") || starts_with_kw(c, "do");
        if (!braceless_inner_loop && k > i + 1u) {
          int32_t pk = static_cast<int32_t>(k) - 1;
          while (pk > static_cast<int32_t>(i) && rs[pk].blank) --pk;
          if (pk > static_cast<int32_t>(i)) {
            Str pc = rs[pk].code;
            if (!has_brace_char(pc) &&
                (starts_with_kw(pc, "while") || starts_with_kw(pc, "for") || pc.eq_c("do"))) {
              braceless_inner_loop = true;
            }
          }
        }
        if (!braceless_inner_loop) {
          last_cont = static_cast<int32_t>(k);
        }
      }
      if (!c.empty() && c.p[c.n - 1u] == '{') ++bd;
    }
    if (last_cont < 0 || static_cast<uint32_t>(last_cont) >= static_cast<uint32_t>(last_k)) continue;

    uint32_t after_cont = static_cast<uint32_t>(last_cont) + 1u;
    while (after_cont < uclose && rs[after_cont].blank) ++after_cont;
    if (after_cont >= uclose) continue;

    uint32_t tail_start = after_cont;
    int32_t tbd = 0;
    for (uint32_t k = after_cont; k < uclose; ++k) {
      if (rs[k].blank) continue;
      Str c = rs[k].code;
      if (!c.empty() && c.p[0] == '}' && tbd > 0) --tbd;
      if (tbd == 0 && !label_name_of(c).empty()) {
        tail_start = k;
        break;
      }
      if (!c.empty() && c.p[c.n - 1u] == '{') ++tbd;
    }

    // (a) Reject if tail_start begins with `else` (would create orphaned else after `}`)
    if (starts_with_kw(rs[tail_start].code, "else") || is_close_else_any(rs[tail_start].code)) continue;

    // (c) Abort if any local variable declared in [i + 1, tail_start) is referenced in [tail_start, uclose)
    bool decl_escapes_to_tail = false;
    for (uint32_t m = i + 1u; !decl_escapes_to_tail && m < tail_start; ++m) {
      if (rs[m].blank || !is_simple_decl_code(rs[m].code)) continue;
      Str dc = rs[m].code;
      uint32_t p = 0u;
      while (p < dc.n && !decl_escapes_to_tail) {
        if (!is_ident_start(dc.p[p])) { ++p; continue; }
        uint32_t s = p;
        while (p < dc.n && is_word(dc.p[p])) ++p;
        Str tok = dc.slice(s, p);
        // Skip common C type/qualifier keywords
        if (tok.eq_c("int") || tok.eq_c("uint32_t") || tok.eq_c("int32_t") || tok.eq_c("uint64") ||
            tok.eq_c("uint64_t") || tok.eq_c("int64_t") || tok.eq_c("uint8_t") || tok.eq_c("int8_t") ||
            tok.eq_c("uint16_t") || tok.eq_c("int16_t") || tok.eq_c("uint128") || tok.eq_c("uintptr_t") ||
            tok.eq_c("size_t") || tok.eq_c("char") || tok.eq_c("short") || tok.eq_c("long") ||
            tok.eq_c("unsigned") || tok.eq_c("signed") || tok.eq_c("const") || tok.eq_c("volatile") ||
            tok.eq_c("struct") || tok.eq_c("void") || tok.eq_c("double") || tok.eq_c("float") ||
            tok.eq_c("bool") || tok.eq_c("static")) {
          continue;
        }
        for (uint32_t k = tail_start; k < uclose; ++k) {
          if (!rs[k].blank && line_has_ident_token(rs[k].code, tok)) {
            decl_escapes_to_tail = true;
            break;
          }
        }
      }
    }
    if (decl_escapes_to_tail) continue;

    if (has_uncaptured_break_or_continue(rs.data, tail_start, uclose, true, true)) continue;
    int32_t tail_bd = 0;
    bool tail_safe = true;
    for (uint32_t k = tail_start; k < uclose; ++k) {
      if (rs[k].blank) continue;
      Str c = rs[k].code;
      for (uint32_t p = 0u; p < c.n; ++p) {
        if (c.p[p] == '{') ++tail_bd;
        else if (c.p[p] == '}') --tail_bd;
      }
      if (tail_bd < 0) { tail_safe = false; break; }
      if (c.find_c("goto") >= 0) {
        uint32_t p = 0u;
        while (p + 4u <= c.n) {
          int32_t at = c.find_c("goto", p);
          if (at < 0) break;
          uint32_t uat = static_cast<uint32_t>(at);
          uint32_t q = uat + 4u;
          while (q < c.n && is_ws(c.p[q])) ++q;
          uint32_t ls = q;
          while (q < c.n && is_word(c.p[q])) ++q;
          Str gl = c.slice(ls, q);
          for (uint32_t m = i + 1u; m < tail_start; ++m) {
            if (!rs[m].blank && label_name_of(rs[m].code).eq(gl)) { tail_safe = false; break; }
          }
          if (!tail_safe) break;
          p = uat + 4u;
        }
        if (!tail_safe) break;
      }
    }
    if (!tail_safe || tail_bd != 0) continue;

    out.reserve(ctx.arena, rs.len + 2u);
    for (uint32_t t = 0u; t < tail_start; ++t) out.push(ctx.arena, rs[t]);
    out.push(ctx.arena, make_synth_rec(rs[tail_start].orig_idx, static_cast<uint8_t>(ind + 1u), str_c("break;"), -1, HEX_STRUCT_KIND_CTRL, false));
    out.push(ctx.arena, rs[uclose]);
    for (uint32_t t = tail_start; t < uclose; ++t) {
      const WorkRec& r = rs[t];
      if (r.blank || is_label_code(r.code) || r.indent == 0u) out.push(ctx.arena, r);
      else out.push(ctx.arena, clone_rec_indent(r, static_cast<uint8_t>(r.indent - 1u)));
    }
    for (uint32_t t = uclose + 1u; t < rs.len; ++t) out.push(ctx.arena, rs[t]);
    return true;
  }
  return false;
}

// ============================================================================
// Pass 5h: rewrite loop-exit `goto L_after;` -> `break;` and `while` header `goto L_head;` -> `continue;`
// ============================================================================
bool pass_loop_goto_to_break_continue(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  bool modified = false;
  out.reserve(ctx.arena, rs.len);
  for (uint32_t i = 0u; i < rs.len; ++i) out.push(ctx.arena, rs[i]);

  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[r.code.n - 1u] != '{' || !is_loop_open(r.code)) continue;
    int32_t close = find_block_close(rs.data, rs.len, i);
    if (close < 0) continue;
    uint32_t uclose = static_cast<uint32_t>(close);
    bool is_while = starts_with_kw(r.code, "while");
    bool is_while1 = is_while_one(r.code);

    AVec<Str> exit_labels;
    for (uint32_t j = uclose + 1u; j < rs.len; ++j) {
      if (rs[j].blank) continue;
      Str lb = label_name_of(rs[j].code);
      if (lb.empty()) break;
      str_set_add(ctx.arena, exit_labels, lb);
    }

    AVec<Str> head_labels;
    if (is_while) {
      for (int32_t j = static_cast<int32_t>(i) - 1; j >= 0; --j) {
        if (rs[static_cast<uint32_t>(j)].blank) continue;
        Str lb = label_name_of(rs[static_cast<uint32_t>(j)].code);
        if (lb.empty()) break;
        str_set_add(ctx.arena, head_labels, lb);
      }
      if (is_while1) {
        for (uint32_t j = i + 1u; j < uclose; ++j) {
          if (rs[j].blank) continue;
          Str lb = label_name_of(rs[j].code);
          if (lb.empty()) break;
          str_set_add(ctx.arena, head_labels, lb);
        }
      }
    }
    if (exit_labels.len == 0u && head_labels.len == 0u) continue;

    AVec<uint8_t> brk_stack;
    AVec<uint8_t> cont_stack;
    for (uint32_t k = i + 1u; k < uclose; ++k) {
      const WorkRec& cur = rs[k];
      if (cur.blank) continue;
      Str code = cur.code;
      uint8_t ind = cur.indent;
      while (brk_stack.len > 0u && ind <= brk_stack[brk_stack.len - 1u]) {
        if (ind == brk_stack[brk_stack.len - 1u] && !code.empty() && code.p[0] == '}') {
          --brk_stack.len;
          break;
        }
        if (is_label_code(code)) break;
        --brk_stack.len;
      }
      while (cont_stack.len > 0u && ind <= cont_stack[cont_stack.len - 1u]) {
        if (ind == cont_stack[cont_stack.len - 1u] && !code.empty() && code.p[0] == '}') {
          --cont_stack.len;
          break;
        }
        if (is_label_code(code)) break;
        --cont_stack.len;
      }
      if (!code.empty() && code.p[code.n - 1u] == '{') {
        if (is_loop_or_switch_open(code)) brk_stack.push(ctx.arena, ind);
        if (is_loop_open(code)) cont_stack.push(ctx.arena, ind);
        continue;
      }
      bool is_allman_sw = false;
      if (is_allman_loop_or_switch_hdr(code, &is_allman_sw)) {
        uint32_t nb = k + 1u;
        while (nb < uclose && rs[nb].blank) ++nb;
        if (nb < uclose && rs[nb].code.eq_c("{") && rs[nb].indent == ind) {
          brk_stack.push(ctx.arena, ind);
          if (!is_allman_sw) cont_stack.push(ctx.arena, ind);
          k = nb;
          continue;
        }
      }
      if (code.find_c("goto") < 0) continue;
      Str gl;
      if (match_goto_stmt(code, &gl)) {
        if (brk_stack.len == 0u && str_set_contains(exit_labels, gl)) {
          out[k] = clone_rec_code(out[k], str_c("break;"));
          modified = true;
        } else if (cont_stack.len == 0u && str_set_contains(head_labels, gl)) {
          out[k] = clone_rec_code(out[k], str_c("continue;"));
          modified = true;
        }
        continue;
      }
      // Single-line `if (c) goto L;`
      if (starts_with_if_paren(code)) {
        int32_t open = code.find_c("(");
        int32_t cp = (open >= 0) ? match_paren(code, static_cast<uint32_t>(open)) : -1;
        if (cp > open) {
          uint32_t after = static_cast<uint32_t>(cp) + 1u;
          while (after < code.n && is_ws(code.p[after])) ++after;
          Str tail = code.slice(after, code.n);
          if (match_goto_stmt(tail, &gl)) {
            if (brk_stack.len == 0u && str_set_contains(exit_labels, gl)) {
              StrBuf b;
              b.push_str(ctx.arena, code.slice(0u, after));
              b.push_c(ctx.arena, "break;");
              out[k] = clone_rec_code(out[k], b.view());
              modified = true;
            } else if (cont_stack.len == 0u && str_set_contains(head_labels, gl)) {
              StrBuf b;
              b.push_str(ctx.arena, code.slice(0u, after));
              b.push_c(ctx.arena, "continue;");
              out[k] = clone_rec_code(out[k], b.view());
              modified = true;
            }
          }
        }
      }
    }
  }
  return modified;
}

// ============================================================================
// Pass 19b: inline short 1-2 stmt side-effect-free trampoline blocks (`L_t: x = y; goto L_dst;`)
// ============================================================================
bool pass_inline_short_trampoline(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  AVec<LabelRefCount> refs;
  collect_goto_ref_counts(ctx.arena, rs, refs);

  struct TrampInfo {
    Str      lbl;
    Str      dst;
    uint32_t stmts[2];
    uint32_t stmt_cnt = 0u;
  };
  AVec<TrampInfo> tramps;

  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank) continue;
    Str lb = label_name_of(rs[i].code);
    if (lb.empty()) continue;
    uint32_t rc = lookup_goto_ref_count(refs, lb);
    if (rc == 0u || rc > 4u) continue;
    uint32_t k = i + 1u;
    TrampInfo ti{};
    ti.lbl = lb;
    while (k < rs.len && ti.stmt_cnt < 2u) {
      if (rs[k].blank) { ++k; continue; }
      if (!is_pure_trampoline_stmt(rs[k].code)) break;
      ti.stmts[ti.stmt_cnt++] = k;
      ++k;
    }
    while (k < rs.len && rs[k].blank) ++k;
    if (ti.stmt_cnt == 0u || k >= rs.len) continue;
    Str dst;
    if (!match_goto_stmt(rs[k].code, &dst) || dst.eq(lb)) continue;
    tramps.push(ctx.arena, ti);
    tramps[tramps.len - 1u].dst = dst;
  }
  if (tramps.len == 0u) return false;

  for (uint32_t t = 0u; t < tramps.len; ++t) {
    bool dst_is_tramp = false;
    for (uint32_t u = 0u; u < tramps.len; ++u) {
      if (tramps[u].lbl.eq(tramps[t].dst)) { dst_is_tramp = true; break; }
    }
    if (dst_is_tramp) continue;

    const TrampInfo& ti = tramps[t];
    for (uint32_t i = 0u; i < rs.len; ++i) {
      if (rs[i].blank || rs[i].code.find_c("goto") < 0) continue;
      Str gl;
      if (match_goto_stmt(rs[i].code, &gl) && gl.eq(ti.lbl)) {
        bool braceless_parent = is_preceded_by_braceless_parent(rs.data, i);
        if (braceless_parent) {
          int32_t p = static_cast<int32_t>(i) - 1;
          while (p >= 0 && rs[p].blank) --p;
          if (p < 0 || !starts_with_if_paren(rs[p].code) || has_brace_char(rs[p].code)) continue;
          uint32_t up = static_cast<uint32_t>(p);
          out.reserve(ctx.arena, rs.len + ti.stmt_cnt + 3u);
          for (uint32_t m = 0u; m < up; ++m) out.push(ctx.arena, rs[m]);
          StrBuf ih;
          ih.push_str(ctx.arena, rs[up].code);
          ih.push_c(ctx.arena, " {");
          out.push(ctx.arena, clone_rec_code(rs[up], ih.view()));
          for (uint32_t s = 0u; s < ti.stmt_cnt; ++s) {
            out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, rs[i].indent, rs[ti.stmts[s]].code, -1, HEX_STRUCT_KIND_STMT, false));
          }
          StrBuf gb;
          gb.push_c(ctx.arena, "goto ");
          gb.push_str(ctx.arena, ti.dst);
          gb.push_ch(ctx.arena, ';');
          out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, rs[i].indent, gb.view(), -1, HEX_STRUCT_KIND_CTRL, false));
          out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, rs[up].indent, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, false));
          for (uint32_t m = i + 1u; m < rs.len; ++m) out.push(ctx.arena, rs[m]);
          return true;
        } else {
          out.reserve(ctx.arena, rs.len + ti.stmt_cnt + 1u);
          for (uint32_t m = 0u; m < i; ++m) out.push(ctx.arena, rs[m]);
          for (uint32_t s = 0u; s < ti.stmt_cnt; ++s) {
            out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, rs[i].indent, rs[ti.stmts[s]].code, -1, HEX_STRUCT_KIND_STMT, false));
          }
          StrBuf gb;
          gb.push_c(ctx.arena, "goto ");
          gb.push_str(ctx.arena, ti.dst);
          gb.push_ch(ctx.arena, ';');
          out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, rs[i].indent, gb.view(), -1, HEX_STRUCT_KIND_CTRL, false));
          for (uint32_t m = i + 1u; m < rs.len; ++m) out.push(ctx.arena, rs[m]);
          return true;
        }
      }
      if (starts_with_if_paren(rs[i].code) && !has_brace_char(rs[i].code)) {
        int32_t op = rs[i].code.find_c("(");
        int32_t cp = (op >= 0) ? match_paren(rs[i].code, static_cast<uint32_t>(op)) : -1;
        if (cp > op) {
          Str tail = rs[i].code.slice(static_cast<uint32_t>(cp) + 1u, rs[i].code.n).trim();
          if (match_goto_stmt(tail, &gl) && gl.eq(ti.lbl)) {
            out.reserve(ctx.arena, rs.len + ti.stmt_cnt + 3u);
            for (uint32_t m = 0u; m < i; ++m) out.push(ctx.arena, rs[m]);
            StrBuf ih;
            ih.push_str(ctx.arena, rs[i].code.slice(0u, static_cast<uint32_t>(cp) + 1u));
            ih.push_c(ctx.arena, " {");
            out.push(ctx.arena, clone_rec_code(rs[i], ih.view()));
            uint8_t body_ind = static_cast<uint8_t>(rs[i].indent + 1u);
            for (uint32_t s = 0u; s < ti.stmt_cnt; ++s) {
              out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, body_ind, rs[ti.stmts[s]].code, -1, HEX_STRUCT_KIND_STMT, false));
            }
            StrBuf gb;
            gb.push_c(ctx.arena, "goto ");
            gb.push_str(ctx.arena, ti.dst);
            gb.push_ch(ctx.arena, ';');
            out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, body_ind, gb.view(), -1, HEX_STRUCT_KIND_CTRL, false));
            out.push(ctx.arena, make_synth_rec(rs[i].orig_idx, rs[i].indent, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, false));
            for (uint32_t m = i + 1u; m < rs.len; ++m) out.push(ctx.arena, rs[m]);
            return true;
          }
        }
      }
    }
  }
  return false;
}

// ============================================================================
// Pass 20 (6): remove unreferenced labels
// ============================================================================
bool pass_remove_unused_labels(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  AVec<Str> used;
  bool has_any_label = false;
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank) continue;
    Str c = rs[i].code;
    if (is_label_code(c)) {
      has_any_label = true;
      continue;
    }
    if (c.find_c("goto") >= 0) {
      uint32_t p = 0u;
      while (p + 4u <= c.n) {
        int32_t at = c.find_c("goto", p);
        if (at < 0) break;
        uint32_t uat = static_cast<uint32_t>(at);
        bool lb_ok = (uat == 0u || !is_word(c.p[uat - 1u]));
        uint32_t q = uat + 4u;
        if (lb_ok && q < c.n && is_ws(c.p[q])) {
          while (q < c.n && is_ws(c.p[q])) ++q;
          if (q < c.n && is_ident_start(c.p[q])) {
            uint32_t ls = q;
            while (q < c.n && is_word(c.p[q])) ++q;
            uint32_t le = q;
            while (q < c.n && is_ws(c.p[q])) ++q;
            if (q < c.n && c.p[q] == ';') {
              str_set_add(ctx.arena, used, c.slice(ls, le));
            }
          }
        }
        p = uat + 4u;
      }
    }
    if (c.find_c("&&") >= 0) {
      uint32_t p = 0u;
      while (p + 2u <= c.n) {
        int32_t at = c.find_c("&&", p);
        if (at < 0) break;
        uint32_t q = static_cast<uint32_t>(at) + 2u;
        while (q < c.n && is_ws(c.p[q])) ++q;
        if (q < c.n && is_ident_start(c.p[q])) {
          uint32_t ls = q;
          while (q < c.n && is_word(c.p[q])) ++q;
          str_set_add(ctx.arena, used, c.slice(ls, q));
        }
        p = static_cast<uint32_t>(at) + 2u;
      }
    }
  }
  if (!has_any_label) return false;

  bool changed = false;
  out.reserve(ctx.arena, rs.len);
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (!rs[i].blank) {
      Str lb = label_name_of(rs[i].code);
      if (!lb.empty() && !str_set_contains(used, lb)) {
        changed = true;
        continue;
      }
    }
    out.push(ctx.arena, rs[i]);
  }
  return changed;
}

// ============================================================================
// structureLoops main 32-iteration fixpoint driver (1:1 parity with ida-structure.js)
// ============================================================================
struct LoopFlags {
  bool has_if = false;
  bool has_else = false;
  bool has_while = false;
  bool has_while_one = false;
  bool has_do = false;
  bool has_for = false;
  bool has_switch = false;
  bool has_goto = false;
  bool has_label = false;
  bool has_continue = false;
  bool has_return = false;
};

static LoopFlags scan_loop_flags(const AVec<WorkRec>& rs) {
  LoopFlags f;
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank) continue;
    Str c = rs[i].code;
    if (c.empty()) continue;
    char ch = c.p[0];
    if (ch == 'i' && c.n >= 2u && c.p[1] == 'f') {
      f.has_if = true;
    } else if (ch == '}') {
      if (c.find_c("else") >= 0) { f.has_else = true; f.has_if = true; }
      else if (c.find_c("while") >= 0) { f.has_do = true; }
    } else if (ch == 'e' && c.starts_with_c("else")) {
      f.has_else = true;
    } else if (ch == 'w' && c.starts_with_c("while")) {
      f.has_while = true;
      if (!f.has_while_one && is_while_one(c)) f.has_while_one = true;
    } else if (ch == 'd' && (c.eq_c("do {") || c.eq_c("do"))) {
      f.has_do = true;
    } else if (ch == 'f' && starts_with_kw(c, "for")) {
      f.has_for = true;
    } else if (ch == 's' && starts_with_kw(c, "switch")) {
      f.has_switch = true;
    } else if (ch == 'g' && c.starts_with_c("goto")) {
      f.has_goto = true;
    } else if (ch == 'c' && c.eq_c("continue;")) {
      f.has_continue = true;
    } else if (ch == 'r' && c.starts_with_c("return")) {
      f.has_return = true;
    } else if (c.p[c.n - 1u] == ':' && is_label_code(c)) {
      f.has_label = true;
    }
    if (!f.has_goto && c.find_c("goto") >= 0) f.has_goto = true;
    if (!f.has_return && c.find_c("return") >= 0) f.has_return = true;
  }
  return f;
}

// REG-STYLE-RECLAIM (tests/style-engine-only.test.mjs): every pass writes a
// new list of records, and none gives its space back, so a function of 330
// lines used up 8 MiB of garbage. Keep the live records only: copy them with
// their text to the free end, drop everything after `base`, and move the copy
// down. Without room for the copy the arena stays as it is.
static void reclaim_arena(StructCtx& ctx, AVec<WorkRec>& cur, uint32_t base) {
  VolatileArena& a = ctx.arena;
  const uint32_t cap = hex_type_arena_slot_cap(a.slot_id);
  const uint8_t* const slot = hex_type_arena_slot_ptr(a.slot_id);
  if (!slot || a.oom || cur.len == 0u) return;
  auto owned = [&](Str s) {
    return s.n > 0u && reinterpret_cast<const uint8_t*>(s.p) >= slot && reinterpret_cast<const uint8_t*>(s.p) < slot + cap;
  };
  const uint32_t rows = cur.len * static_cast<uint32_t>(sizeof(WorkRec));
  uint32_t size = rows;
  for (uint32_t i = 0u; i < cur.len; ++i) {
    if (owned(cur[i].code)) size += cur[i].code.n;
    if (owned(cur[i].cmt)) size += cur[i].cmt.n;
    if (size > cap) return;
  }
  const uint32_t used = a.mark();
  if (size + 16u > cap - used) return;
  uint8_t* const from = static_cast<uint8_t*>(a.alloc_raw(size, 8u));
  if (!from) return;
  a.rewind(base);
  uint8_t* const to = static_cast<uint8_t*>(a.alloc_raw(size, 8u));
  uint32_t at = rows;
  auto keep = [&](Str& s) {
    if (!owned(s)) return;
    bytes_copy(from + at, s.p, s.n);
    s.p = reinterpret_cast<const char*>(to + at);
    at += s.n;
  };
  WorkRec* const recs = reinterpret_cast<WorkRec*>(from);
  for (uint32_t i = 0u; i < cur.len; ++i) {
    WorkRec w = cur[i];
    keep(w.code);
    keep(w.cmt);
    recs[i] = w;
  }
  // `to` is below `from`, so a forward copy is safe where the two overlap.
  for (uint32_t i = 0u; i < size; ++i) to[i] = from[i];
  cur.data = reinterpret_cast<WorkRec*>(to);
  cur.cap = cur.len;
  ctx.neg_cache = {};
  ctx.ident_stats = {};
}

} // namespace hex_struct

extern "C" {

HEX_WASM_EXPORT("hex_struct_loops")
int32_t hex_struct_loops(struct HexStructFuncArgs* args) {
  if (!args) return -HEX_ERR_INVALID_ARG;
  if (args->in_rec_count == 0u || !args->in_recs) return 0;

  hex_struct::StructCtx ctx;
  if (!ctx.init_base(args)) return -HEX_ERR_OOM;

  hex_struct::AVec<hex_struct::WorkRec> cur;
  cur.reserve(ctx.arena, args->in_rec_count);
  for (uint32_t i = 0u; i < args->in_rec_count; ++i) {
    hex_struct::WorkRec w = hex_struct::make_in_work_rec(args->in_recs[i], i, ctx.text_buf);
    if (!w.removed) cur.push(ctx.arena, w);
  }
  if (ctx.arena.oom) return -HEX_ERR_OOM;
  if (cur.len == 0u) return 0;

  ctx.collect_float_names(cur.data, cur.len);
  uint8_t min_ind = 255u;
  for (uint32_t i = 0u; i < cur.len; ++i) {
    if (!cur[i].blank && !hex_struct::is_label_code(cur[i].code) && cur[i].indent < min_ind) {
      min_ind = cur[i].indent;
    }
  }
  ctx.min_ind = (min_ind == 255u) ? 0u : min_ind;
  if (ctx.arena.oom) return -HEX_ERR_OOM;
  const uint32_t base = ctx.arena.mark();
  const uint32_t half = hex_type_arena_slot_cap(ctx.arena.slot_id) / 2u;

  bool any_changed = false;
  for (uint32_t iter = 0u; iter < 32u; ++iter) {
    bool step_changed = false;
    hex_struct::LoopFlags flags = hex_struct::scan_loop_flags(cur);

    auto run_pass = [&](bool cond, bool (*fn)(hex_struct::StructCtx&, const hex_struct::AVec<hex_struct::WorkRec>&,
                                              hex_struct::AVec<hex_struct::WorkRec>&)) {
      if (!cond || ctx.arena.oom) return;
      if (ctx.arena.mark() > half) hex_struct::reclaim_arena(ctx, cur, base);
      hex_struct::AVec<hex_struct::WorkRec> next;
      if (fn(ctx, cur, next)) {
        if (ctx.arena.oom) return;
        cur = next;
        ctx.invalidate_ident_stats();
        step_changed = true;
        any_changed = true;
        flags = hex_struct::scan_loop_flags(cur);
      }
    };

    run_pass(flags.has_continue && (flags.has_while || flags.has_do), hex_struct::pass_strip_trailing_continue);
    run_pass(ctx.is_void && flags.has_return,                         hex_struct::pass_strip_trailing_void_return);
    run_pass(flags.has_if,                                            hex_struct::pass_clean_empty_branches);
    run_pass(flags.has_else,                                          hex_struct::pass_factor_common_if_else_tail);
    run_pass(flags.has_else,                                          hex_struct::pass_canonicalize_if_else);
    run_pass(flags.has_if,                                            hex_struct::pass_merge_nested_if);
    run_pass(flags.has_goto,                                          hex_struct::pass_drop_dead_after_noreturn);
    run_pass(flags.has_while_one && flags.has_continue && flags.has_return, hex_struct::pass_hoist_loop_return_tail);
    run_pass(flags.has_goto && (flags.has_while || flags.has_do || flags.has_for), hex_struct::pass_loop_goto_to_break_continue);
    run_pass(flags.has_while_one,                                     hex_struct::pass_simplify_while_one);
    run_pass(flags.has_while,                                         hex_struct::pass_while_to_for);
    run_pass(flags.has_do,                                            hex_struct::pass_do_while_to_for);
    run_pass(flags.has_return,                                        hex_struct::pass_collapse_o0_return_epilogue);
    run_pass(flags.has_return,                                        hex_struct::pass_fold_return_ternary);
    run_pass(flags.has_if,                                            hex_struct::pass_fold_assign_ternary);
    run_pass(flags.has_else && flags.has_return,                      hex_struct::pass_push_return_into_closed_if_else);
    run_pass(flags.has_if,                                            hex_struct::pass_invert_early_exit);
    run_pass(!ctx.skip_flatten_else && flags.has_else,                hex_struct::pass_flatten_early_return_else);
    run_pass(flags.has_goto && flags.has_label,                       hex_struct::pass_backward_goto_to_loop);
    run_pass(flags.has_goto && flags.has_label,                       hex_struct::pass_structure_if_goto);
    run_pass(flags.has_goto && flags.has_label,                       hex_struct::pass_structure_backedge_while_one);
    run_pass(flags.has_goto && flags.has_label && flags.has_if,       hex_struct::pass_structure_backedge_do_while);
    run_pass(flags.has_if,                                            hex_struct::pass_merge_consecutive_if_jump);
    run_pass(flags.has_goto && flags.has_label,                       hex_struct::pass_inline_return_goto);
    run_pass(flags.has_goto && flags.has_label,                       hex_struct::pass_move_single_ref_return_block);
    run_pass(flags.has_switch,                                        hex_struct::pass_simplify_switch_gotos);
    run_pass(flags.has_if && flags.has_goto,                          hex_struct::pass_if_chain_to_switch);
    run_pass(flags.has_switch && (flags.has_do || flags.has_while_one || flags.has_label), hex_struct::pass_fold_switch_into_do_loop);
    run_pass(flags.has_goto && flags.has_label,                       hex_struct::pass_inline_short_trampoline);
    run_pass(flags.has_label,                                         hex_struct::pass_remove_unused_labels);

    if (ctx.arena.oom) return -HEX_ERR_OOM;
    if (!step_changed) break;
  }

  if (!any_changed) return 0;
  return hex_struct::write_out_recs(args, cur.data, cur.len);
}

} // extern "C"
