#include "ida_structure_common.hpp"
#include "ida_message_send.hpp"

namespace hex_struct {

namespace {

static inline bool is_float_reg_name(Str s) {
  // /^(?:[dsqhb]\d+|[xyz]mm\d+)$/
  if (s.n < 2u) return false;
  char c0 = s.p[0];
  if (c0 == 'd' || c0 == 's' || c0 == 'q' || c0 == 'h' || c0 == 'b') {
    for (uint32_t i = 1u; i < s.n; ++i) if (!is_digit(s.p[i])) return false;
    return true;
  }
  if (s.n >= 4u && (c0 == 'x' || c0 == 'y' || c0 == 'z') && s.p[1] == 'm' && s.p[2] == 'm') {
    for (uint32_t i = 3u; i < s.n; ++i) if (!is_digit(s.p[i])) return false;
    return true;
  }
  return false;
}

static bool has_top_level_op2(Str s, char c0, char c1) {
  int32_t depth = 0;
  for (uint32_t i = 0u; i + 1u < s.n; ++i) {
    char c = s.p[i];
    if (c == '(' || c == '[') ++depth;
    else if (c == ')' || c == ']') { if (depth > 0) --depth; }
    else if (depth == 0 && c == c0 && s.p[i + 1u] == c1) return true;
  }
  return false;
}

static bool is_paren_balanced(Str s) {
  int32_t d = 0;
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (s.p[i] == '(') ++d;
    else if (s.p[i] == ')') { if (--d < 0) return false; }
  }
  return d == 0;
}

static bool has_inc_dec_or_hexlit(Str s) {
  return s.find_c("++") >= 0 || s.find_c("--") >= 0 || s.find_c("__hexlit") >= 0;
}

static bool is_c_cast_type_word(Str t) {
  static constexpr const char* kTypes[] = {
    "int8_t", "uint8_t", "int16_t", "uint16_t", "int32_t", "uint32_t",
    "int64_t", "uint64_t", "uint8", "uint16", "uint32", "uint64",
    "int8", "int16", "int32", "int64", "int",
    "__int8", "__int16", "__int32", "__int64",
    "char", "short", "long", "unsigned",
    "_BYTE", "_WORD", "_DWORD", "_QWORD",
  };
  for (uint32_t i = 0u; i < sizeof(kTypes) / sizeof(kTypes[0]); ++i) {
    if (t.eq_c(kTypes[i])) return true;
  }
  return false;
}

}  // namespace

// Match CAST_STRIP_RE at position `pos` (starts at '('). Returns end index after ')' or 0.
uint32_t match_cast_strip_at(Str s, uint32_t pos) {
  if (pos >= s.n || s.p[pos] != '(') return 0u;
  uint32_t p = pos + 1u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  uint32_t w1s = p;
  while (p < s.n && is_word(s.p[p])) ++p;
  Str w1 = s.slice(w1s, p);
  if (w1.empty()) return 0u;
  if (w1.eq_c("unsigned") || w1.eq_c("signed")) {
    uint32_t save = p;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p > save && p < s.n && is_ident_start(s.p[p])) {
      uint32_t w2s = p;
      while (p < s.n && is_word(s.p[p])) ++p;
      Str w2 = s.slice(w2s, p);
      if (!is_c_cast_type_word(w2)) {
        if (!w1.eq_c("unsigned")) return 0u;
        p = save;
      }
    } else {
      if (!w1.eq_c("unsigned")) return 0u;
      p = save;
    }
  } else if (!is_c_cast_type_word(w1)) {
    return 0u;
  }
  while (p < s.n && is_ws(s.p[p])) ++p;
  while (p < s.n && s.p[p] == '*') ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p < s.n && s.p[p] == ')') return p + 1u;
  return 0u;
}

namespace {

static Str strip_casts_to_buf(VolatileArena& arena, Str s) {
  StrBuf sb;
  for (uint32_t i = 0u; i < s.n; ) {
    if (s.p[i] == '(') {
      uint32_t end = match_cast_strip_at(s, i);
      if (end > i) { i = end; continue; }
    }
    sb.push_ch(arena, s.p[i++]);
  }
  return sb.view();
}

static bool has_mem_ops_after_cast_strip(Str s) {
  // After stripping CAST_STRIP_RE, check for [*[\]]|->
  for (uint32_t i = 0u; i < s.n; ) {
    if (s.p[i] == '(') {
      uint32_t end = match_cast_strip_at(s, i);
      if (end > i) { i = end; continue; }
    }
    char c = s.p[i];
    if (c == '*' || c == '[' || c == ']') return true;
    if (c == '-' && i + 1u < s.n && s.p[i + 1u] == '>') return true;
    ++i;
  }
  return false;
}

static bool is_ctrl_kw_word(Str w) {
  return w.eq_c("if") || w.eq_c("else") || w.eq_c("while") || w.eq_c("for") ||
         w.eq_c("do") || w.eq_c("switch") || w.eq_c("case") || w.eq_c("default") ||
         w.eq_c("return") || w.eq_c("goto") || w.eq_c("break") || w.eq_c("continue");
}

static uint8_t flip_cmp_op(uint8_t op) {
  switch (op) {
    case HEX_STRUCT_CMP_LT: return HEX_STRUCT_CMP_GT;
    case HEX_STRUCT_CMP_LE: return HEX_STRUCT_CMP_GE;
    case HEX_STRUCT_CMP_GT: return HEX_STRUCT_CMP_LT;
    case HEX_STRUCT_CMP_GE: return HEX_STRUCT_CMP_LE;
    default: return op;
  }
}

static bool is_int_lit_token(Str s) {
  // /^-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/
  if (s.empty()) return false;
  uint32_t p = 0u;
  if (s.p[p] == '-') ++p;
  if (p >= s.n) return false;
  if (p + 2u < s.n && s.p[p] == '0' && (s.p[p + 1u] == 'x' || s.p[p + 1u] == 'X') && is_hex(s.p[p + 2u])) {
    p += 2u;
    while (p < s.n && is_hex(s.p[p])) ++p;
  } else if (is_digit(s.p[p])) {
    while (p < s.n && is_digit(s.p[p])) ++p;
  } else {
    return false;
  }
  while (p < s.n && (s.p[p] == 'u' || s.p[p] == 'U' || s.p[p] == 'l' || s.p[p] == 'L')) ++p;
  return p == s.n;
}

} // namespace

// ----------------------------------------------------------------------------
// StructCtx
// ----------------------------------------------------------------------------
bool StructCtx::init_base(const HexStructFuncArgs* a) {
  args = a;
  text_buf = {a->text_buf, a->text_len};
  is_void = (a->flags & HEX_STRUCT_FN_IS_VOID) != 0u;
  skip_flatten_else = (a->flags & HEX_STRUCT_FN_SKIP_FLATTEN_ELSE) != 0u;
  use_simplify_neg = (a->flags & HEX_STRUCT_FN_USE_SIMPLIFY_NEG) != 0u;
  // Load initial float_names from NUL-separated float_names_buf
  if (a->float_names_buf && a->float_names_len > 0u) {
    uint32_t pos = 0u;
    while (pos < a->float_names_len) {
      uint32_t s = pos;
      while (pos < a->float_names_len && a->float_names_buf[pos] != '\0') ++pos;
      if (pos > s) {
        Str fn{a->float_names_buf + s, pos - s};
        if (!is_float_name(fn)) {
          if (!float_names.push(arena, fn)) return false;
        }
      }
      ++pos;
    }
  }
  return !arena.oom;
}

void StructCtx::collect_float_names(const WorkRec* recs, uint32_t count) {
  // Scan recs for float/double/long double declarations
  for (uint32_t i = 0u; i < count; ++i) {
    if (recs[i].blank || recs[i].removed) continue;
    Str c = recs[i].code;
    if (c.n < 7u) continue;
    char c0 = c.p[0];
    if (c0 != 'f' && c0 != 'd' && c0 != 'l' && c0 != 'c' && c0 != 'v' && c0 != 's') continue;
    uint32_t p = 0u;
    uint32_t ws = p;
    while (p < c.n && is_word(c.p[p])) ++p;
    Str w = c.slice(ws, p);
    if (w.eq_c("const") || w.eq_c("volatile") || w.eq_c("static")) {
      while (p < c.n && is_ws(c.p[p])) ++p;
      ws = p;
      while (p < c.n && is_word(c.p[p])) ++p;
      w = c.slice(ws, p);
    }
    bool is_flt = false;
    if (w.eq_c("float") || w.eq_c("double")) {
      is_flt = true;
    } else if (w.eq_c("long")) {
      while (p < c.n && is_ws(c.p[p])) ++p;
      uint32_t w2s = p;
      while (p < c.n && is_word(c.p[p])) ++p;
      if (c.slice(w2s, p).eq_c("double")) is_flt = true;
    }
    if (!is_flt) continue;
    uint32_t sp = p;
    while (p < c.n && is_ws(c.p[p])) ++p;
    if (p == sp || p >= c.n || !is_ident_start(c.p[p])) continue;
    uint32_t ns = p;
    while (p < c.n && is_word(c.p[p])) ++p;
    Str name = c.slice(ns, p);
    if (!is_float_name(name)) float_names.push(arena, name);
  }
  // Build NUL-separated float_blob
  StrBuf fb;
  for (uint32_t i = 0u; i < float_names.len; ++i) {
    fb.push_str(arena, float_names[i]);
    fb.push_ch(arena, '\0');
  }
  float_blob = fb.view();
}

bool StructCtx::is_float_name(Str name) const {
  if (is_float_reg_name(name)) return true;
  for (uint32_t i = 0u; i < float_names.len; ++i) {
    if (float_names[i].eq(name)) return true;
  }
  return false;
}

Str StructCtx::negate(Str cond) {
  for (uint32_t i = 0u; i < neg_cache.len; ++i) {
    if (neg_cache[i].key.eq(cond)) return neg_cache[i].val;
  }
  uint32_t cap = cond.n + 64u;
  char* buf = arena.alloc_n<char>(cap);
  if (!buf) return cond;
  uint32_t out_len = 0u;
  uint32_t nflags = use_simplify_neg ? HEX_STRUCT_NEG_HAS_CUSTOM_CB : 0u;
  int32_t rc = hex_struct_negate_cond(
      cond.p, cond.n, float_blob.p, float_blob.n, nflags, buf, cap, &out_len);
  Str res;
  if (rc == HEX_STRUCT_NEG_OK) {
    res = {buf, out_len};
  } else if (rc == HEX_STRUCT_NEG_NEEDS_CUSTOM && use_simplify_neg) {
    // Wrap as "!(s)" and run hex_ida_simplify_negations with has_float_var = 0
    Str s = strip_outer_parens(cond);
    StrBuf wrapped;
    wrapped.push_c(arena, "!(");
    wrapped.push_str(arena, s);
    wrapped.push_ch(arena, ')');
    Str wv = wrapped.view();
    uint32_t scap = wv.n + 64u;
    char* sbuf = arena.alloc_n<char>(scap);
    uint32_t slen = 0u;
    if (sbuf && hex_ida_simplify_negations(wv.p, wv.n, 0u, sbuf, scap, &slen) == 1 && slen > 0u) {
      res = {sbuf, slen};
    } else {
      res = wv;
    }
  } else if (rc == 0) {
    res = arena.dup_str(cond);
  } else {
    Str s = strip_outer_parens(cond);
    StrBuf wrapped;
    wrapped.push_c(arena, "!(");
    wrapped.push_str(arena, s);
    wrapped.push_ch(arena, ')');
    res = wrapped.view();
  }
  neg_cache.push(arena, {arena.dup_str(cond), res});
  return res;
}

// ----------------------------------------------------------------------------
// Core helpers
// ----------------------------------------------------------------------------
int32_t match_paren(Str s, uint32_t open_pos) {
  if (open_pos >= s.n || s.p[open_pos] != '(') return -1;
  int32_t d = 0;
  bool in_str = false;
  char quote = 0;
  for (uint32_t i = open_pos; i < s.n; ++i) {
    char c = s.p[i];
    if (in_str) {
      if (c == '\\') { ++i; continue; }
      if (c == quote) in_str = false;
      continue;
    }
    if (c == '"' || c == '\'') { in_str = true; quote = c; continue; }
    if (c == '(') ++d;
    else if (c == ')') {
      if (--d == 0) return static_cast<int32_t>(i);
    }
  }
  return -1;
}

Str strip_outer_parens(Str s) {
  s = s.trim();
  while (s.n >= 2u && s.p[0] == '(' && s.p[s.n - 1u] == ')' &&
         match_paren(s, 0u) == static_cast<int32_t>(s.n - 1u)) {
    s = s.slice(1u, s.n - 1u).trim();
  }
  return s;
}

bool parse_i64_lit(Str s, int64_t* out) {
  s = s.trim();
  if (s.empty()) return false;
  bool neg = false;
  uint32_t p = 0u;
  if (s.p[p] == '-') { neg = true; ++p; }
  uint32_t end = s.n;
  while (end > p && (s.p[end - 1u] == 'u' || s.p[end - 1u] == 'U' ||
                     s.p[end - 1u] == 'l' || s.p[end - 1u] == 'L')) --end;
  if (p >= end) return false;
  uint64_t v = 0ULL;
  if (p + 2u < end && s.p[p] == '0' && (s.p[p + 1u] == 'x' || s.p[p + 1u] == 'X')) {
    p += 2u;
    if (p >= end) return false;
    while (p < end) {
      char c = s.p[p++];
      if (!is_hex(c)) return false;
      uint64_t d = (c >= '0' && c <= '9') ? (c - '0') : ((c >= 'a' && c <= 'f') ? (c - 'a' + 10) : (c - 'A' + 10));
      if (v > (0xFFFFFFFFFFFFFFFFULL >> 4)) return false;
      v = (v << 4) | d;
    }
  } else {
    while (p < end) {
      if (!is_digit(s.p[p])) return false;
      uint64_t d = static_cast<uint64_t>(s.p[p++] - '0');
      if (v > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) return false;
      v = v * 10ULL + d;
    }
  }
  if (neg) {
    if (v > 0x8000000000000000ULL) return false;
    *out = static_cast<int64_t>(0ULL - v);
  } else {
    if (v > 0x7FFFFFFFFFFFFFFFULL) return false;
    *out = static_cast<int64_t>(v);
  }
  return true;
}

bool find_top_cmp(Str expr, HexStructTopCmp* out) {
  return hex_struct_find_top_cmp(expr.p, expr.n, out) > 0;
}

bool could_be_float_expr(const StructCtx& ctx, Str expr) {
  for (uint32_t i = 0u; i < expr.n; ++i) {
    char c = expr.p[i];
    // Leading-dot float literal `.5`
    if (c == '.' && i + 1u < expr.n && is_digit(expr.p[i + 1u]) && (i == 0u || !is_word(expr.p[i - 1u]))) {
      return true;
    }
    // Numeric literals: 1.0, 1., 1e+5, 0x1.8p+1
    if (is_digit(c) && (i == 0u || !is_word(expr.p[i - 1u]))) {
      if (c == '0' && i + 2u < expr.n && (expr.p[i + 1u] == 'x' || expr.p[i + 1u] == 'X')) {
        uint32_t j = i + 2u;
        while (j < expr.n && (is_hex(expr.p[j]) || expr.p[j] == '.')) ++j;
        if (j < expr.n && (expr.p[j] == 'p' || expr.p[j] == 'P')) {
          uint32_t k = j + 1u;
          if (k < expr.n && (expr.p[k] == '+' || expr.p[k] == '-')) ++k;
          if (k < expr.n && is_digit(expr.p[k])) return true;
        }
        i = j > i ? j - 1u : i;
        continue;
      }
      uint32_t j = i;
      while (j < expr.n && is_digit(expr.p[j])) ++j;
      if (j < expr.n && expr.p[j] == '.') return true;
      if (j < expr.n && (expr.p[j] == 'e' || expr.p[j] == 'E')) {
        uint32_t k = j + 1u;
        if (k < expr.n && (expr.p[k] == '+' || expr.p[k] == '-')) ++k;
        if (k < expr.n && is_digit(expr.p[k])) return true;
      }
      i = j > i ? j - 1u : i;
      continue;
    }
    // Cast `(float)` / `(double)` / `(long double)`
    if (c == '(') {
      int32_t cp = match_paren(expr, i);
      if (cp > static_cast<int32_t>(i)) {
        Str in = expr.slice(i + 1u, static_cast<uint32_t>(cp)).trim();
        if (in.eq_c("float") || in.eq_c("double") || in.eq_c("long double")) return true;
      }
    }
    if (is_ident_start(c) && (i == 0u || !is_word(expr.p[i - 1u]))) {
      uint32_t j = i + 1u;
      while (j < expr.n && is_word(expr.p[j])) ++j;
      Str w = expr.slice(i, j);
      if (w.eq_c("NAN") || w.eq_c("INFINITY") || w.eq_c("HUGE_VAL") ||
          w.eq_c("HUGE_VALF") || w.eq_c("HUGE_VALL")) {
        return true;
      }
      uint32_t q = j;
      while (q < expr.n && is_ws(expr.p[q])) ++q;
      if (q < expr.n && expr.p[q] == '(') {
        if (w.eq_c("fabs") || w.eq_c("fabsf") || w.eq_c("fabsl") ||
            w.eq_c("sqrt") || w.eq_c("sqrtf") ||
            w.eq_c("sin") || w.eq_c("cos") || w.eq_c("tan") ||
            w.eq_c("asin") || w.eq_c("acos") || w.eq_c("atan") || w.eq_c("atan2") ||
            w.eq_c("floor") || w.eq_c("ceil") || w.eq_c("round") || w.eq_c("trunc") ||
            w.eq_c("fma") || w.eq_c("fmin") || w.eq_c("fmax") ||
            w.eq_c("pow") || w.eq_c("exp") || w.eq_c("log") || w.eq_c("log2") || w.eq_c("log10") ||
            w.eq_c("copysign") || w.eq_c("isnan") || w.eq_c("isinf") || w.eq_c("isfinite")) {
          return true;
        }
      }
      if (ctx.is_float_name(w)) return true;
      i = j - 1u;
    }
  }
  return false;
}

Str if_head(Str code) {
  uint32_t p = 0u;
  if (p < code.n && code.p[p] == '}') {
    ++p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p + 4u > code.n || !bytes_eq(code.p + p, "else", 4u)) return {nullptr, 0u};
    p += 4u;
    uint32_t sp = p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p == sp) return {nullptr, 0u};
  }
  if (p + 2u > code.n || code.p[p] != 'i' || code.p[p + 1u] != 'f') return {nullptr, 0u};
  p += 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return {nullptr, 0u};
  int32_t close = match_paren(code, p);
  if (close < 0) return {nullptr, 0u};
  Str tail = code.slice(static_cast<uint32_t>(close + 1), code.n).trim();
  if (!tail.eq_c("{")) return {nullptr, 0u};
  return code.slice(p + 1u, static_cast<uint32_t>(close)).trim();
}

bool is_return_stmt(Str code) {
  if (code.starts_with_c("return") && (code.n == 6u || !is_word(code.p[6]))) return true;
  // /;\s*return\b[^;]*;$/
  if (code.n < 9u || code.p[code.n - 1u] != ';') return false;
  int32_t semi = -1;
  for (int32_t i = static_cast<int32_t>(code.n) - 2; i >= 0; --i) {
    if (code.p[i] == ';') { semi = i; break; }
  }
  if (semi < 0) return false;
  Str after = code.slice(static_cast<uint32_t>(semi + 1), code.n).trim_start();
  return after.starts_with_c("return") && (after.n == 6u || !is_word(after.p[6]));
}

bool has_call_side_effect(Str cond) {
  // REG-IDA-MESSAGE-SEND-IS-CALL
  if (hex_ida_msg::has_message_send(cond.p, cond.n)) return true;
  if (cond.find_char('(') < 0) return false;
  for (uint32_t i = 0u; i < cond.n; ) {
    char c = cond.p[i];
    if (c == '"' || c == '\'') {
      ++i;
      while (i < cond.n && cond.p[i] != c) {
        if (cond.p[i] == '\\' && i + 1u < cond.n) ++i;
        ++i;
      }
      if (i < cond.n) ++i;
      continue;
    }
    if (c == '(') {
      uint32_t end = match_cast_strip_at(cond, i);
      if (end > i) { i = end; continue; }
      ++i;
      continue;
    }
    if (is_ident_start(c) && (i == 0u || !is_word(cond.p[i - 1u]))) {
      uint32_t j = i + 1u;
      while (j < cond.n && is_word(cond.p[j])) ++j;
      Str w = cond.slice(i, j);
      uint32_t k = j;
      while (k < cond.n && is_ws(cond.p[k])) ++k;
      if (k < cond.n && cond.p[k] == '(' && !w.eq_c("sizeof")) {
        if (match_cast_strip_at(cond, k) == 0u) return true;
      }
      i = j;
      continue;
    }
    ++i;
  }
  return false;
}

bool has_side_effect_cond(Str cond) {
  // Check for ++, --, assignment (=, +=, ...), and function calls (stripping casts)
  for (uint32_t i = 0u; i < cond.n; ) {
    char c = cond.p[i];
    if (c == '"' || c == '\'') {
      ++i;
      while (i < cond.n && cond.p[i] != c) {
        if (cond.p[i] == '\\' && i + 1u < cond.n) ++i;
        ++i;
      }
      if (i < cond.n) ++i;
      continue;
    }
    if ((c == '+' && i + 1u < cond.n && cond.p[i + 1u] == '+') ||
        (c == '-' && i + 1u < cond.n && cond.p[i + 1u] == '-')) {
      return true;
    }
    if (c == '=') {
      char prev = (i > 0u) ? cond.p[i - 1u] : '\0';
      char prev2 = (i > 1u) ? cond.p[i - 2u] : '\0';
      char nxt = (i + 1u < cond.n) ? cond.p[i + 1u] : '\0';
      if (nxt == '=') { i += 2u; continue; }
      if ((prev == '<' && prev2 == '<') || (prev == '>' && prev2 == '>')) return true;
      if (prev == '!' || prev == '<' || prev == '>' || prev == '=') { ++i; continue; }
      return true;
    }
    if (c == '(') {
      uint32_t end = match_cast_strip_at(cond, i);
      if (end > i) { i = end; continue; }
      ++i;
      continue;
    }
    if (is_ident_start(c) && (i == 0u || !is_word(cond.p[i - 1u]))) {
      uint32_t j = i + 1u;
      while (j < cond.n && is_word(cond.p[j])) ++j;
      Str w = cond.slice(i, j);
      uint32_t k = j;
      while (k < cond.n && is_ws(cond.p[k])) ++k;
      if (k < cond.n && cond.p[k] == '(' && !w.eq_c("sizeof")) {
        // Check it's not a cast we didn't skip
        if (match_cast_strip_at(cond, k) == 0u) return true;
      }
      i = j;
      continue;
    }
    ++i;
  }
  return false;
}

bool is_verbose_o0_expr(Str s) {
  return s.find_c("local_sp_") >= 0 || s.find_c("(int32_t)") >= 0 ||
         s.find_c("(uint32_t)") >= 0 || s.find_c("__hex_nzcv") >= 0;
}

bool is_pure_comparison(const StructCtx& ctx, Str cond) {
  Str s = strip_outer_parens(cond);
  if (s.empty() || has_side_effect_cond(s) || has_cond_ternary_disallow(s)) return false;
  HexStructTopCmp cmp{};
  if (!find_top_cmp(s, &cmp)) return false;
  if (cmp.op_code != HEX_STRUCT_CMP_EQ && cmp.op_code != HEX_STRUCT_CMP_NE &&
      could_be_float_expr(ctx, s)) {
    return false;
  }
  return true;
}

bool is_label_code(Str code) {
  if (code.n < 2u || code.p[code.n - 1u] != ':') return false;
  Str body = code.slice(0u, code.n - 1u).trim_end();
  if (body.empty() || !is_ident_start(body.p[0])) return false;
  for (uint32_t i = 1u; i < body.n; ++i) if (!is_word(body.p[i])) return false;
  return !body.eq_c("default");
}

bool is_simple_decl_code(Str code) {
  if (code.n < 4u || code.p[code.n - 1u] != ';') return false;
  if (!is_ident_start(code.p[0])) return false;
  if (code.find_char(' ') < 0 && code.find_char('\t') < 0) return false;
  uint32_t p = 0u;
  while (p < code.n && is_word(code.p[p])) ++p;
  Str w = code.slice(0u, p);
  if (w.eq_c("return") || w.eq_c("goto") || w.eq_c("break") || w.eq_c("continue")) return false;
  if (w.eq_c("const") || w.eq_c("volatile") || w.eq_c("static") || w.eq_c("register")) {
    while (p < code.n && is_ws(code.p[p])) ++p;
    uint32_t s = p;
    while (p < code.n && is_word(code.p[p])) ++p;
    w = code.slice(s, p);
  }
  static constexpr const char* kDeclStarts[] = {
    "void", "char", "short", "int", "long", "float", "double", "bool", "_Bool",
    "unsigned", "signed", "struct", "union", "enum", "size_t", "ssize_t",
    "intptr_t", "uintptr_t", "ptrdiff_t", "int8_t", "int16_t", "int32_t", "int64_t",
    "uint8_t", "uint16_t", "uint32_t", "uint64_t", "__int8", "__int16", "__int32",
    "__int64", "__int128", "uint8", "uint16", "uint32", "uint64", "int8", "int16",
    "int32", "int64", "_BYTE", "_WORD", "_DWORD", "_QWORD", "_OWORD", "FILE", "id",
  };
  for (uint32_t i = 0u; i < sizeof(kDeclStarts) / sizeof(kDeclStarts[0]); ++i) {
    if (w.eq_c(kDeclStarts[i])) return true;
  }
  return false;
}

bool is_break_stmt(Str code) {
  if (!code.starts_with_c("break")) return false;
  uint32_t p = 5u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p + 1u == code.n && code.p[p] == ';';
}

bool is_continue_stmt(Str code) {
  if (!code.starts_with_c("continue")) return false;
  uint32_t p = 8u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p + 1u == code.n && code.p[p] == ';';
}

bool has_break_or_cont(Str code) {
  for (uint32_t i = 0u; i < code.n; ++i) {
    if (i > 0u && is_word(code.p[i - 1u])) continue;
    uint32_t klen = 0u;
    if (i + 5u <= code.n && bytes_eq(code.p + i, "break", 5u)) klen = 5u;
    else if (i + 8u <= code.n && bytes_eq(code.p + i, "continue", 8u)) klen = 8u;
    if (klen > 0u) {
      uint32_t p = i + klen;
      while (p < code.n && is_ws(code.p[p])) ++p;
      if (p < code.n && code.p[p] == ';') return true;
    }
  }
  return false;
}

bool match_goto_stmt(Str code, Str* out_label) {
  if (!code.starts_with_c("goto") || code.n < 7u || !is_ws(code.p[4])) return false;
  uint32_t p = 4u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || !is_ident_start(code.p[p])) return false;
  uint32_t s = p;
  while (p < code.n && is_word(code.p[p])) ++p;
  uint32_t e = p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 1u != code.n || code.p[p] != ';') return false;
  if (out_label) *out_label = code.slice(s, e);
  return true;
}

bool is_jump_code(Str code) {
  return is_return_stmt(code) || is_break_stmt(code) || is_continue_stmt(code) ||
         match_goto_stmt(code, nullptr);
}

bool is_callee_restore(Str code) {
  // sp = sp + INT; OR [xdqwsv](19|2[0-9]|30) = (local_sp_HEX | *(<T>)(?(uintptr_t)(?sp)? (+ INT)?)?) ;
  if (code.n < 8u || code.p[code.n - 1u] != ';') return false;
  Str body = code.slice(0u, code.n - 1u).trim();
  if (body.empty()) return false;
  if (body.starts_with_c("sp")) {
    uint32_t p = 2u;
    while (p < body.n && is_ws(body.p[p])) ++p;
    if (p < body.n && body.p[p] == '=') {
      ++p;
      while (p < body.n && is_ws(body.p[p])) ++p;
      if (p + 2u < body.n && bytes_eq(body.p + p, "sp", 2u)) {
        p += 2u;
        while (p < body.n && is_ws(body.p[p])) ++p;
        if (p < body.n && body.p[p] == '+') {
          ++p;
          while (p < body.n && is_ws(body.p[p])) ++p;
          if (is_int_lit_token(body.slice(p, body.n))) return true;
        }
      }
    }
  }
  char c0 = body.p[0];
  if (c0 != 'x' && c0 != 'd' && c0 != 'q' && c0 != 'w' && c0 != 's' && c0 != 'v') return false;
  if (body.n < 6u) return false;
  if (!((body.p[1] == '1' && body.p[2] == '9') ||
        (body.p[1] == '2' && is_digit(body.p[2])) ||
        (body.p[1] == '3' && body.p[2] == '0'))) return false;
  uint32_t p = 3u;
  while (p < body.n && is_ws(body.p[p])) ++p;
  if (p >= body.n || body.p[p] != '=') return false;
  ++p;
  while (p < body.n && is_ws(body.p[p])) ++p;
  Str rhs = body.slice(p, body.n);
  if (is_o0_local_slot_name(rhs)) return true;
  if (rhs.starts_with_c("*(") && rhs.find_c("(uintptr_t)") >= 0 && expr_has_ident(rhs, str_c("sp"))) return true;
  return false;
}

bool is_void_cast_stmt(Str code) {
  if (!code.starts_with_c("(void)")) return false;
  uint32_t p = 6u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  int32_t close = match_paren(code, p);
  if (close < 0) return false;
  Str inner = code.slice(p + 1u, static_cast<uint32_t>(close));
  if (inner.find_char(';') >= 0 || inner.find_char('{') >= 0 || inner.find_char('}') >= 0) return false;
  uint32_t q = static_cast<uint32_t>(close + 1);
  while (q < code.n && is_ws(code.p[q])) ++q;
  return q + 1u == code.n && code.p[q] == ';';
}

bool is_braceless_ctrl(Str code) {
  if (code.empty() || code.ends_with_c("{") || code.ends_with_c(";")) return false;
  Str s = code;
  if (s.starts_with_c("else")) {
    Str rest = s.slice(4u, s.n).trim();
    if (rest.empty()) return true;
    if (rest.starts_with_c("if")) s = rest;
    else return false;
  }
  if (s.starts_with_c("if") || s.starts_with_c("while") || s.starts_with_c("for")) {
    uint32_t kl = s.starts_with_c("if") ? 2u : (s.starts_with_c("for") ? 3u : 5u);
    uint32_t p = kl;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p < s.n && s.p[p] == '(') {
      int32_t close = match_paren(s, p);
      return close >= 0 && static_cast<uint32_t>(close + 1) == s.n;
    }
  }
  return false;
}

bool is_loop_open(Str code) {
  if (!code.ends_with_c("{")) return false;
  if (code.starts_with_c("do") && (code.n == 3u || is_ws(code.p[2]))) {
    return code.slice(2u, code.n - 1u).trim().empty();
  }
  if ((code.starts_with_c("while") && code.n > 6u && (is_ws(code.p[5]) || code.p[5] == '(')) ||
      (code.starts_with_c("for") && code.n > 4u && (is_ws(code.p[3]) || code.p[3] == '('))) {
    return true;
  }
  return false;
}

bool is_while_one(Str code) {
  if (!code.starts_with_c("while") || !code.ends_with_c("{")) return false;
  uint32_t p = 5u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  int32_t close = match_paren(code, p);
  if (close < 0) return false;
  Str inner = code.slice(p + 1u, static_cast<uint32_t>(close)).trim();
  if (!inner.eq_c("1") && !inner.eq_c("true")) return false;
  return code.slice(static_cast<uint32_t>(close + 1), code.n).trim().eq_c("{");
}

bool is_disallowed_sm_stmt(Str code) {
  if (is_label_code(code) || is_continue_stmt(code) || match_goto_stmt(code, nullptr)) return true;
  uint32_t p = 0u;
  while (p < code.n && is_word(code.p[p])) ++p;
  Str w = code.slice(0u, p);
  return w.eq_c("if") || w.eq_c("while") || w.eq_c("for") || w.eq_c("else") ||
         w.eq_c("do") || w.eq_c("case") || w.eq_c("default") || w.eq_c("goto");
}

bool is_group_open(Str code) {
  if (code.eq_c("{")) return true;
  if (!code.ends_with_c("{")) return false;
  if (is_loop_open(code)) return true;
  if (code.starts_with_c("switch") && code.n > 7u && (is_ws(code.p[6]) || code.p[6] == '(')) return true;
  return false;
}

bool is_group_close(Str code) {
  if (code.eq_c("}")) return true;
  if (!code.starts_with_c("}") || !code.ends_with_c(";")) return false;
  uint32_t p = 1u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 5u > code.n || !bytes_eq(code.p + p, "while", 5u)) return false;
  p += 5u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  int32_t close = match_paren(code, p);
  if (close < 0) return false;
  return code.slice(static_cast<uint32_t>(close + 1), code.n).trim().eq_c(";");
}

bool parse_simple_ret_expr(Str code, Str* out_expr) {
  if (!code.starts_with_c("return") || code.n < 9u || !is_ws(code.p[6]) || code.p[code.n - 1u] != ';') {
    return false;
  }
  Str e = code.slice(6u, code.n - 1u).trim();
  if (e.empty()) return false;
  if (out_expr) *out_expr = e;
  return true;
}

bool parse_simple_assign_expr(Str code, Str* out_lhs, Str* out_rhs) {
  if (code.n < 4u || code.p[code.n - 1u] != ';' || !is_ident_start(code.p[0])) return false;
  uint32_t p = 1u;
  while (p < code.n && is_word(code.p[p])) ++p;
  Str lhs = code.slice(0u, p);
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n - 1u || code.p[p] == '=') return false;
  Str rhs = code.slice(p, code.n - 1u).trim();
  if (rhs.empty()) return false;
  if (out_lhs) *out_lhs = lhs;
  if (out_rhs) *out_rhs = rhs;
  return true;
}

bool is_short_pure_return_expr(Str expr) {
  Str s = expr.trim();
  if (s.empty()) return false;
  uint32_t lim = is_verbose_o0_expr(s) ? 64u : 32u;
  if (s.n > lim) return false;
  for (uint32_t i = 0u; i < s.n; ++i) {
    char c = s.p[i];
    if (c == ';' || c == '{' || c == '}' || c == '?' || c == ':' || c == ',') return false;
  }
  if (has_single_eq(s) || has_inc_dec_or_hexlit(s) || has_side_effect_cond(s)) return false;
  return is_paren_balanced(s);
}

bool is_short_pure_ternary_val(Str expr, bool allow_o0_cast) {
  (void)allow_o0_cast;
  Str s = expr.trim();
  if (s.empty()) return false;
  bool o0v = is_verbose_o0_expr(s);
  bool has_q = (s.find_char('?') >= 0);
  uint32_t lim = has_q ? (o0v ? 88u : 52u) : (o0v ? 64u : 48u);
  if (s.n > lim) return false;
  uint32_t qcnt = 0u;
  for (uint32_t i = 0u; i < s.n; ++i) {
    char c = s.p[i];
    if (c == ';' || c == '{' || c == '}' || c == ',') return false;
    if (c == '?') ++qcnt;
  }
  if (qcnt > 1u) return false;
  if (has_single_eq(s) || has_inc_dec_or_hexlit(s) || has_side_effect_cond(s)) return false;
  return is_paren_balanced(s);
}

bool has_cond_ternary_disallow(Str cond) {
  for (uint32_t i = 0u; i < cond.n; ++i) {
    char c = cond.p[i];
    if (c == '?' || c == ':' || c == ',' || c == ';') return true;
  }
  return has_single_eq(cond) || has_inc_dec_or_hexlit(cond);
}

bool can_fold_return_ternary(Str cond, Str a, Str b, uint32_t lits_len) {
  if (lits_len > 0u || cond.empty()) return false;
  bool a_q = a.find_char('?') >= 0;
  bool b_q = b.find_char('?') >= 0;
  if (a_q && b_q) return false;
  bool has_nested_q = (a_q || b_q);
  if (has_nested_q) {
    if (!is_short_pure_ternary_val(a, true) || !is_short_pure_ternary_val(b, true)) return false;
    if (has_side_effect_cond(cond)) return false;
  } else {
    if (!is_short_pure_return_expr(a) || !is_short_pure_return_expr(b)) return false;
  }
  if (has_cond_ternary_disallow(cond)) return false;
  bool is_o0 = is_verbose_o0_expr(cond) || is_verbose_o0_expr(a) || is_verbose_o0_expr(b);
  uint32_t max_cond = is_o0 ? 110u : 48u;
  uint32_t max_total = is_o0 ? 168u : (has_nested_q ? 88u : 76u);
  if (cond.n > max_cond) return false;
  return cond.n + a.n + b.n + 14u <= max_total;
}

Str format_return_ternary(StructCtx& ctx, Str cond, Str a, Str b) {
  Str c = strip_outer_parens(cond);
  Str at = a.trim(), bt = b.trim();
  StrBuf sb;
  if (is_pure_comparison(ctx, c)) {
    if (at.eq_c("1") && bt.eq_c("0")) {
      sb.push_c(ctx.arena, "return ");
      sb.push_str(ctx.arena, c);
      sb.push_ch(ctx.arena, ';');
      return sb.view();
    }
    if (at.eq_c("0") && bt.eq_c("1")) {
      Str neg = ctx.negate(c);
      if (!neg.starts_with_c("!(")) {
        sb.push_c(ctx.arena, "return ");
        sb.push_str(ctx.arena, neg);
        sb.push_ch(ctx.arena, ';');
        return sb.view();
      }
    }
  }
  bool wrap_c = has_top_level_op2(c, '|', '|') || has_top_level_op2(c, '&', '&');
  sb.push_c(ctx.arena, "return ");
  if (wrap_c) sb.push_ch(ctx.arena, '(');
  sb.push_str(ctx.arena, c);
  if (wrap_c) sb.push_ch(ctx.arena, ')');
  sb.push_c(ctx.arena, " ? ");
  bool wrap_a = at.find_char('?') >= 0;
  bool wrap_b = bt.find_char('?') >= 0;
  if (wrap_a) sb.push_ch(ctx.arena, '(');
  sb.push_str(ctx.arena, at);
  if (wrap_a) sb.push_ch(ctx.arena, ')');
  sb.push_c(ctx.arena, " : ");
  if (wrap_b) sb.push_ch(ctx.arena, '(');
  sb.push_str(ctx.arena, bt);
  if (wrap_b) sb.push_ch(ctx.arena, ')');
  sb.push_ch(ctx.arena, ';');
  return sb.view();
}

bool can_fold_assign_ternary(Str lhs, Str cond, Str x, Str y, uint32_t lits_len) {
  if (lits_len > 0u || lhs.empty() || cond.empty()) return false;
  bool x_q = x.find_char('?') >= 0;
  bool y_q = y.find_char('?') >= 0;
  if (x_q && y_q) return false;
  if (!is_short_pure_ternary_val(x, true) || !is_short_pure_ternary_val(y, true)) return false;
  if (has_side_effect_cond(cond) || has_cond_ternary_disallow(cond)) return false;
  bool is_o0 = is_verbose_o0_expr(lhs) || is_verbose_o0_expr(cond) || is_verbose_o0_expr(x) || is_verbose_o0_expr(y);
  uint32_t max_cond = is_o0 ? 110u : 48u;
  uint32_t max_total = is_o0 ? 152u : 64u;
  if (cond.n > max_cond) return false;
  Str cs = strip_outer_parens(cond);
  uint32_t c_len = cs.n + ((has_top_level_op2(cs, '|', '|') || has_top_level_op2(cs, '&', '&')) ? 2u : 0u);
  return lhs.n + c_len + x.n + y.n + 10u <= max_total;
}

Str format_assign_ternary(StructCtx& ctx, Str lhs, Str cond, Str x, Str y) {
  Str c = strip_outer_parens(cond);
  Str xt = x.trim(), yt = y.trim();
  StrBuf sb;
  if (is_pure_comparison(ctx, c)) {
    if (xt.eq_c("1") && yt.eq_c("0")) {
      sb.push_str(ctx.arena, lhs); sb.push_c(ctx.arena, " = ");
      sb.push_str(ctx.arena, c); sb.push_ch(ctx.arena, ';');
      return sb.view();
    }
    if (xt.eq_c("0") && yt.eq_c("1")) {
      Str neg = ctx.negate(c);
      if (!neg.starts_with_c("!(")) {
        sb.push_str(ctx.arena, lhs); sb.push_c(ctx.arena, " = ");
        sb.push_str(ctx.arena, neg); sb.push_ch(ctx.arena, ';');
        return sb.view();
      }
    }
    if (yt.eq_c("0") && is_pure_comparison(ctx, xt)) {
      Str xs = strip_outer_parens(xt);
      bool w1 = needs_logical_group(c) || has_top_level_op2(c, '|', '|');
      bool w2 = needs_logical_group(xs) || has_top_level_op2(xs, '|', '|');
      sb.push_str(ctx.arena, lhs); sb.push_c(ctx.arena, " = ");
      if (w1) sb.push_ch(ctx.arena, '(');
      sb.push_str(ctx.arena, c);
      if (w1) sb.push_ch(ctx.arena, ')');
      sb.push_c(ctx.arena, " && ");
      if (w2) sb.push_ch(ctx.arena, '(');
      sb.push_str(ctx.arena, xs);
      if (w2) sb.push_ch(ctx.arena, ')');
      sb.push_ch(ctx.arena, ';');
      return sb.view();
    }
  }
  bool wrap_c = has_top_level_op2(c, '|', '|') || has_top_level_op2(c, '&', '&');
  sb.push_str(ctx.arena, lhs); sb.push_c(ctx.arena, " = ");
  if (wrap_c) sb.push_ch(ctx.arena, '(');
  sb.push_str(ctx.arena, c);
  if (wrap_c) sb.push_ch(ctx.arena, ')');
  sb.push_c(ctx.arena, " ? ");
  bool wx = xt.find_char('?') >= 0;
  bool wy = yt.find_char('?') >= 0;
  if (wx) sb.push_ch(ctx.arena, '(');
  sb.push_str(ctx.arena, xt);
  if (wx) sb.push_ch(ctx.arena, ')');
  sb.push_c(ctx.arena, " : ");
  if (wy) sb.push_ch(ctx.arena, '(');
  sb.push_str(ctx.arena, yt);
  if (wy) sb.push_ch(ctx.arena, ')');
  sb.push_ch(ctx.arena, ';');
  return sb.view();
}

int32_t find_block_close(const WorkRec* rs, uint32_t len, uint32_t open_idx) {
  uint8_t ind = rs[open_idx].indent;
  for (uint32_t k = open_idx + 1u; k < len; ++k) {
    if (rs[k].blank) continue;
    if (rs[k].indent < ind) {
      if (is_label_code(rs[k].code)) continue;
      return -1;
    }
    if (rs[k].indent == ind) {
      if (rs[k].code.n > 0u && rs[k].code.p[0] == '}') return static_cast<int32_t>(k);
      if (is_label_code(rs[k].code)) continue;
      return -1;
    }
  }
  return -1;
}

static bool has_loop_level_jump_impl(const WorkRec* rs, uint32_t start, uint32_t end, bool is_break) {
  uint8_t stack[128];
  uint32_t sp = 0u;
  for (uint32_t k = start; k < end; ++k) {
    if (rs[k].blank) continue;
    uint8_t ind = rs[k].indent;
    Str c = rs[k].code;
    while (sp > 0u && ind <= stack[sp - 1u]) {
      if (ind == stack[sp - 1u] && c.n > 0u && c.p[0] == '}') { --sp; break; }
      if (is_label_code(c)) break;
      --sp;
    }
    if (sp == 0u) {
      if (is_break ? is_break_stmt(c) : is_continue_stmt(c)) return true;
    }
    bool opens = is_loop_open(c) || (is_break && c.starts_with_c("switch") && c.ends_with_c("{"));
    if (opens) {
      if (sp >= 128u) return true; // conservative bail
      stack[sp++] = ind;
    }
  }
  return false;
}

bool has_loop_level_continue(const WorkRec* rs, uint32_t start, uint32_t end) {
  return has_loop_level_jump_impl(rs, start, end, false);
}
bool has_loop_level_break(const WorkRec* rs, uint32_t start, uint32_t end) {
  return has_loop_level_jump_impl(rs, start, end, true);
}

bool is_preceded_by_braceless_parent(const WorkRec* rs, uint32_t idx) {
  uint8_t ind = rs[idx].indent;
  if (ind == 0u) return false;
  for (int32_t k = static_cast<int32_t>(idx) - 1; k >= 0; --k) {
    if (rs[k].blank) continue;
    return rs[k].indent == ind - 1u && is_braceless_ctrl(rs[k].code);
  }
  return false;
}

static bool next_non_blank_is_else(const WorkRec* rs, uint32_t len, uint32_t after_idx, uint8_t ind) {
  for (uint32_t k = after_idx + 1u; k < len; ++k) {
    if (rs[k].blank) continue;
    if (rs[k].indent != ind) return false;
    Str c = rs[k].code;
    if (c.starts_with_c("}")) c = c.slice(1u, c.n).trim_start();
    return c.starts_with_c("else") && (c.n == 4u || !is_word(c.p[4]));
  }
  return false;
}

static bool match_if_jump_impl(const WorkRec* rs, uint32_t len, uint32_t i, uint8_t ind,
                               bool want_goto, IfJumpMatch* out) {
  if (i >= len || rs[i].blank || rs[i].indent != ind) return false;
  Str c = rs[i].code;
  if (!c.starts_with_c("if")) return false;
  uint32_t p = 2u;
  while (p < c.n && is_ws(c.p[p])) ++p;
  if (p >= c.n || c.p[p] != '(') return false;
  int32_t cp = match_paren(c, p);
  if (cp < 0) return false;
  Str cond = c.slice(p + 1u, static_cast<uint32_t>(cp)).trim();
  if (cond.empty()) return false;
  Str rest = c.slice(static_cast<uint32_t>(cp + 1), c.n).trim();
  Str tgt{nullptr, 0u};

  auto check_stmt = [&](Str s) -> bool {
    return want_goto ? match_goto_stmt(s, &tgt) : is_break_stmt(s);
  };

  // Form 1: 1-line `if (c) break;` or `if (c) { break; }`
  if (!rest.empty() && !rest.eq_c("{")) {
    Str inner = rest;
    if (inner.starts_with_c("{") && inner.ends_with_c("}")) {
      inner = inner.slice(1u, inner.n - 1u).trim();
    }
    if (check_stmt(inner) && !next_non_blank_is_else(rs, len, i, ind)) {
      out->cond = cond;
      out->target = tgt;
      out->end_idx = i;
      out->lits_idx = rs[i].lits_idx;
      return true;
    }
    return false;
  }
  // Form 2: braceless 2-line `if (c)\n  break;`
  if (rest.empty()) {
    uint32_t j = i + 1u;
    while (j < len && rs[j].blank) ++j;
    if (j < len && rs[j].indent == ind + 1u && check_stmt(rs[j].code) &&
        !next_non_blank_is_else(rs, len, j, ind)) {
      out->cond = cond;
      out->target = tgt;
      out->end_idx = j;
      out->lits_idx = rs[i].lits_idx;
      return true;
    }
    return false;
  }
  // Form 3: braced 3-line `if (c) {\n  break;\n}`
  if (rest.eq_c("{")) {
    uint32_t j = i + 1u;
    while (j < len && rs[j].blank) ++j;
    if (j >= len || rs[j].indent != ind + 1u || !check_stmt(rs[j].code)) return false;
    uint32_t k = j + 1u;
    while (k < len && rs[k].blank) ++k;
    if (k < len && rs[k].indent == ind && rs[k].code.eq_c("}")) {
      out->cond = cond;
      out->target = tgt;
      out->end_idx = k;
      out->lits_idx = rs[i].lits_idx;
      return true;
    }
  }
  return false;
}

bool match_if_break(const WorkRec* rs, uint32_t len, uint32_t i, uint8_t ind, IfJumpMatch* out) {
  return match_if_jump_impl(rs, len, i, ind, false, out);
}
bool match_if_goto(const WorkRec* rs, uint32_t len, uint32_t i, uint8_t ind, IfJumpMatch* out) {
  return match_if_jump_impl(rs, len, i, ind, true, out);
}

bool match_if_return_block(const WorkRec* rs, uint32_t len, uint32_t i, uint8_t ind, IfReturnBlockMatch* out) {
  if (i >= len || rs[i].blank || rs[i].indent != ind) return false;
  if (!rs[i].code.starts_with_c("if")) return false;
  Str cond = if_head(rs[i].code);
  if (cond.empty()) return false;
  int32_t close = find_block_close(rs, len, i);
  if (close < 0 || !rs[close].code.eq_c("}")) return false;
  uint32_t stmts = 0u, non_restore = 0u;
  int32_t last_stmt = -1;
  for (uint32_t k = i + 1u; k < static_cast<uint32_t>(close); ++k) {
    if (rs[k].blank) continue;
    if (rs[k].indent != ind + 1u) return false;
    Str c = rs[k].code;
    if (is_label_code(c) || is_simple_decl_code(c) || c.find_char('{') >= 0 || c.find_char('}') >= 0 ||
        has_break_or_cont(c) || match_goto_stmt(c, nullptr)) return false;
    uint32_t w0 = 0u;
    while (w0 < c.n && is_word(c.p[w0])) ++w0;
    Str kw = c.slice(0u, w0);
    if (kw.eq_c("if") || kw.eq_c("else") || kw.eq_c("while") || kw.eq_c("for") ||
        kw.eq_c("do") || kw.eq_c("switch") || kw.eq_c("case") || kw.eq_c("default")) return false;
    ++stmts;
    if (!is_callee_restore(c)) ++non_restore;
    last_stmt = static_cast<int32_t>(k);
  }
  if (stmts == 0u || stmts > 12u || non_restore > 4u || last_stmt < 0) return false;
  if (!is_return_stmt(rs[last_stmt].code)) return false;
  out->cond = cond;
  out->end_idx = static_cast<uint32_t>(close);
  out->stmt_start = i + 1u;
  out->stmt_end = static_cast<uint32_t>(close);
  return true;
}

bool is_single_ident(Str s) {
  if (s.empty() || !is_ident_start(s.p[0])) return false;
  for (uint32_t i = 1u; i < s.n; ++i) if (!is_word(s.p[i])) return false;
  return true;
}

bool expr_has_ident(Str expr, Str name) {
  if (name.empty() || expr.n < name.n) return false;
  for (uint32_t i = 0u; i + name.n <= expr.n; ++i) {
    if (bytes_eq(expr.p + i, name.p, name.n) &&
        (i == 0u || !is_word(expr.p[i - 1u])) &&
        (i + name.n == expr.n || !is_word(expr.p[i + name.n]))) {
      return true;
    }
  }
  return false;
}

void collect_idents(VolatileArena& arena, Str expr, AVec<Str>& out) {
  for (uint32_t i = 0u; i < expr.n; ) {
    if (is_ident_start(expr.p[i])) {
      uint32_t s = i++;
      while (i < expr.n && is_word(expr.p[i])) ++i;
      out.push(arena, expr.slice(s, i));
    } else {
      ++i;
    }
  }
}

bool parse_simple_step(Str code, SimpleStep* out) {
  if (code.n < 3u || code.p[code.n - 1u] != ';') return false;
  Str body = code.slice(0u, code.n - 1u).trim();
  if (body.empty() || body.n > 56u) return false;
  if (body.find_char('{') >= 0 || body.find_char('}') >= 0 || body.find_char(';') >= 0 ||
      body.find_c("__hexlit") >= 0) return false;
  if (has_call_side_effect(body)) return false;
  // Reject leading control keywords
  uint32_t w0 = 0u;
  while (w0 < body.n && is_word(body.p[w0])) ++w0;
  if (is_ctrl_kw_word(body.slice(0u, w0))) return false;

  // Form 1: ++v, --v, v++, v--
  if (body.starts_with_c("++") || body.starts_with_c("--")) {
    Str v = body.slice(2u, body.n).trim();
    if (is_single_ident(v)) { out->var_name = v; out->expr = body; return true; }
    return false;
  }
  if (body.ends_with_c("++") || body.ends_with_c("--")) {
    Str v = body.slice(0u, body.n - 2u).trim();
    if (is_single_ident(v)) { out->var_name = v; out->expr = body; return true; }
    return false;
  }
  if (!is_ident_start(body.p[0])) return false;
  Str v = body.slice(0u, w0);
  uint32_t p = w0;
  while (p < body.n && is_ws(body.p[p])) ++p;
  // Form 2: v (+=|-=|*=|<<=|>>=) rhs
  bool is_comp = false;
  if (p + 2u <= body.n && body.p[p + 1u] == '=' &&
      (body.p[p] == '+' || body.p[p] == '-' || body.p[p] == '*')) {
    p += 2u; is_comp = true;
  } else if (p + 3u <= body.n && body.p[p + 2u] == '=' &&
             ((body.p[p] == '<' && body.p[p + 1u] == '<') ||
              (body.p[p] == '>' && body.p[p + 1u] == '>'))) {
    p += 3u; is_comp = true;
  }
  if (is_comp) {
    Str rhs = body.slice(p, body.n).trim();
    if (rhs.empty() || has_mem_ops_after_cast_strip(rhs)) return false;
    out->var_name = v;
    out->expr = body;
    return true;
  }
  // Form 3: v = rhs (rhs references v, no ==/!=/<=/ >= /[]/->/?, no unary deref * after cast strip)
  if (p < body.n && body.p[p] == '=' && (p + 1u >= body.n || body.p[p + 1u] != '=')) {
    Str rhs = body.slice(p + 1u, body.n).trim();
    if (rhs.empty() || !expr_has_ident(rhs, v)) return false;
    if (rhs.find_char('[') >= 0 || rhs.find_char(']') >= 0 || rhs.find_char('?') >= 0 ||
        rhs.find_c("->") >= 0 || rhs.find_c("==") >= 0 || rhs.find_c("!=") >= 0 ||
        rhs.find_c("<=") >= 0 || rhs.find_c(">=") >= 0) return false;
    // Check unary deref `*` after cast strip: (^|[(,=+-*/&|^!~]\s*)\*
    char prev_non_ws = '\0';
    for (uint32_t k = 0u; k < rhs.n; ) {
      if (rhs.p[k] == '(') {
        uint32_t end = match_cast_strip_at(rhs, k);
        if (end > k) { k = end; continue; }
      }
      char c = rhs.p[k++];
      if (is_ws(c)) continue;
      if (c == '*') {
        if (prev_non_ws == '\0' || prev_non_ws == '(' || prev_non_ws == ',' ||
            prev_non_ws == '=' || prev_non_ws == '+' || prev_non_ws == '-' ||
            prev_non_ws == '*' || prev_non_ws == '/' || prev_non_ws == '&' ||
            prev_non_ws == '|' || prev_non_ws == '^' || prev_non_ws == '!' || prev_non_ws == '~') {
          return false;
        }
      }
      prev_non_ws = c;
    }
    out->var_name = v;
    out->expr = body;
    return true;
  }
  return false;
}

bool parse_simple_init(Str code, SimpleInit* out) {
  if (code.n < 4u || code.p[code.n - 1u] != ';') return false;
  if (is_simple_decl_code(code)) return false;
  Str body = code.slice(0u, code.n - 1u).trim();
  if (body.find_char('{') >= 0 || body.find_char('}') >= 0 || body.find_char(';') >= 0 ||
      body.find_c("__hexlit") >= 0) return false;
  Str lhs, rhs;
  if (!parse_simple_assign_expr(code, &lhs, &rhs)) return false;
  if (is_ctrl_kw_word(lhs)) return false;
  out->var_name = lhs;
  out->rhs = rhs;
  out->expr = body;
  return true;
}

bool is_pure_scalar_assign(const SimpleInit& si) {
  Str rhs = si.rhs;
  // C7-008 (test_part3_c7_native): k = n = 0 writes n too. The loop
  // dependency checks account only for the outer assignment's destination.
  if (has_single_eq(rhs) || rhs.find_char(',') >= 0) return false;
  if (rhs.find_c("++") >= 0 || rhs.find_c("--") >= 0 || rhs.find_c("->") >= 0) return false;
  for (uint32_t i = 0u; i < rhs.n; ) {
    if (rhs.p[i] == '(') {
      uint32_t end = match_cast_strip_at(rhs, i);
      if (end > i) { i = end; continue; }
    }
    char c = rhs.p[i++];
    if (c == '*' || c == '(' || c == ')' || c == '[' || c == ']') return false;
  }
  return true;
}

bool is_o0_scratch_reg(Str s) {
  // /^[xwdshq](?:[0-9]|1[0-8])$/
  if (s.n < 2u || s.n > 3u) return false;
  char c0 = s.p[0];
  if (c0 != 'x' && c0 != 'w' && c0 != 'd' && c0 != 's' && c0 != 'h' && c0 != 'q') return false;
  if (s.n == 2u) return is_digit(s.p[1]);
  return s.p[1] == '1' && s.p[2] >= '0' && s.p[2] <= '8';
}

bool is_o0_local_slot_name(Str s) {
  if (s.n <= 9u || !s.starts_with_c("local_sp_")) return false;
  for (uint32_t i = 9u; i < s.n; ++i) if (!is_hex(s.p[i])) return false;
  return true;
}

bool parse_o0_ret_reg(Str code, Str* out_cast, Str* out_reg) {
  Str expr;
  if (!parse_simple_ret_expr(code, &expr)) return false;
  Str cast{nullptr, 0u};
  Str rest = expr;
  if (rest.starts_with_c("(")) {
    uint32_t end = match_cast_strip_at(rest, 0u);
    if (end > 0u) {
      cast = rest.slice(0u, end);
      rest = rest.slice(end, rest.n).trim_start();
    } else {
      // Also allow (float) / (double)
      int32_t cp = match_paren(rest, 0u);
      if (cp > 0) {
        Str inner = rest.slice(1u, static_cast<uint32_t>(cp)).trim();
        if (inner.eq_c("float") || inner.eq_c("double") || inner.eq_c("float *") || inner.eq_c("double *")) {
          cast = rest.slice(0u, static_cast<uint32_t>(cp + 1));
          rest = rest.slice(static_cast<uint32_t>(cp + 1), rest.n).trim_start();
        }
      }
    }
  }
  if (!is_single_ident(rest)) return false;
  if (out_cast) *out_cast = cast;
  if (out_reg) *out_reg = rest;
  return true;
}

bool parse_o0_cast_prefix(Str expr, Str* out_cast, Str* out_inner) {
  Str s = expr.trim();
  if (!s.starts_with_c("(")) return false;
  uint32_t end = match_cast_strip_at(s, 0u);
  if (end == 0u || end >= s.n) return false;
  // Reject pointer casts here (O0_CAST_PREFIX_RE is scalar int only)
  if (s.slice(0u, end).find_char('*') >= 0) return false;
  Str inner = s.slice(end, s.n).trim_start();
  if (inner.empty()) return false;
  if (out_cast) *out_cast = s.slice(0u, end);
  if (out_inner) *out_inner = inner;
  return true;
}

Str format_cast_return(VolatileArena& arena, Str cast, Str expr) {
  Str c = cast.trim();
  Str e = expr.trim();
  StrBuf sb;
  sb.push_c(arena, "return ");
  if (c.empty()) {
    sb.push_str(arena, e);
    sb.push_ch(arena, ';');
    return sb.view();
  }
  sb.push_str(arena, c);
  bool simple = is_single_ident(e) || is_int_lit_token(e) ||
                (e.n >= 2u && e.p[0] == '(' && match_paren(e, 0u) == static_cast<int32_t>(e.n - 1u));
  if (!simple) sb.push_ch(arena, '(');
  sb.push_str(arena, e);
  if (!simple) sb.push_ch(arena, ')');
  sb.push_ch(arena, ';');
  return sb.view();
}

Str strip_cast_and_parens(Str expr) {
  Str s = strip_outer_parens(expr);
  for (int iter = 0; iter < 4; ++iter) {
    Str cast, inner;
    if (!parse_o0_cast_prefix(s, &cast, &inner)) break;
    s = strip_outer_parens(inner);
  }
  return s;
}

// #10201 (test_part3_c7_native, part3-c6.test.mjs): the general IDA
// spelling table includes aliases such as uint32. A file-scope typedef can
// make that unsigned char (256 stores zero) or float (16777217 rounds down).
// Accept only unqualified integer keywords and standard fixed-width types.
// Plain char has unknown sign and long can be 32 bits even on LLP64.
uint32_t do_integer_info(Str type) {
  type = type.trim();
  if (!(type.eq_c("signed char") || type.eq_c("unsigned char") ||
        type.eq_c("short") || type.eq_c("unsigned short") ||
        type.eq_c("int") || type.eq_c("unsigned int") ||
        type.eq_c("long long") || type.eq_c("unsigned long long") ||
        type.eq_c("__int128") || type.eq_c("unsigned __int128") ||
        type.eq_c("int8_t") || type.eq_c("uint8_t") ||
        type.eq_c("int16_t") || type.eq_c("uint16_t") ||
        type.eq_c("int32_t") || type.eq_c("uint32_t") ||
        type.eq_c("int64_t") || type.eq_c("uint64_t"))) return 0u;
  return hex_ida_int_info(type.p, type.n);
}

// C7-002/003/004 (test_part3_c7_native): only parentheses are transparent
// throughout the first-iteration proof. (int8_t)255 is negative, (uint8_t)256
// is zero, and (int32_t)0x80000000u reverses the sign of the bound. Leave
// casts intact so neither the literal nor identifier matchers accept them.
BigConst parse_const_big(Str expr) {
  BigConst out;
  Str s = strip_outer_parens(expr);
  // #10201: -1U denotes UINT_MAX, and 010 denotes eight. Neither may be
  // treated as a signed decimal by the do-loop proof (test_part3_c7_native).
  out.unsigned_suffix = s.find_char('u') >= 0 || s.find_char('U') >= 0;
  if (s.starts_with_c("-") && out.unsigned_suffix) return out;
  while (s.n > 0u && (s.p[s.n - 1u] == 'u' || s.p[s.n - 1u] == 'U' ||
                      s.p[s.n - 1u] == 'l' || s.p[s.n - 1u] == 'L')) --s.n;
  if (s.empty()) return out;
  bool neg = false;
  uint32_t p = 0u;
  if (s.p[p] == '-') { neg = true; ++p; }
  if (p >= s.n) return out;
  uint64_t mag = 0ULL;
  bool ovf_u64 = false;
  if (p + 2u < s.n && s.p[p] == '0' && (s.p[p + 1u] == 'x' || s.p[p + 1u] == 'X')) {
    p += 2u;
    if (p >= s.n) return out;
    while (p < s.n) {
      char c = s.p[p++];
      if (!is_hex(c)) return out;
      uint64_t d = (c >= '0' && c <= '9') ? (c - '0') : ((c >= 'a' && c <= 'f') ? (c - 'a' + 10) : (c - 'A' + 10));
      if (mag > (0xFFFFFFFFFFFFFFFFULL >> 4)) ovf_u64 = true;
      else mag = (mag << 4) | d;
    }
    if (neg && mag > 0x7fffffffULL) return out; // Unsuffixed hex may have unsigned type.
  } else {
    if (s.p[p] == '0' && p + 1u < s.n) return out;
    while (p < s.n) {
      if (!is_digit(s.p[p])) return out;
      uint64_t d = static_cast<uint64_t>(s.p[p++] - '0');
      if (mag > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) ovf_u64 = true;
      else mag = mag * 10ULL + d;
    }
  }
  out.valid = true;
  out.neg = neg && mag != 0ULL;
  out.mag = mag;
  out.overflow_u64 = ovf_u64;
  out.overflow_i64 = ovf_u64 || (out.neg ? (mag > 0x8000000000000000ULL) : (mag > 0x7FFFFFFFFFFFFFFFULL));
  out.val = out.overflow_i64 ? 0 : (out.neg ? static_cast<int64_t>(0ULL - mag) : static_cast<int64_t>(mag));
  out.norm = s;
  return out;
}

bool eval_safe_int_cmp(const BigConst& a, uint8_t op_code, const BigConst& b) {
  if (!a.valid || !b.valid) return false;
  // #10201: -1 and 0xffffffffU can compare equal after the usual C
  // conversions. Without a common signed type, keep the do loop.
  if (a.neg != b.neg && (a.neg ? b.mag : a.mag) > 0x7fffffffULL) return false;
  if (op_code == HEX_STRUCT_CMP_EQ) {
    if (a.overflow_u64 || b.overflow_u64) return false;
    return a.neg == b.neg && a.mag == b.mag;
  }
  if (op_code == HEX_STRUCT_CMP_NE) {
    if (a.overflow_u64 || b.overflow_u64) return false;
    return a.neg != b.neg || a.mag != b.mag;
  }
  if (a.overflow_i64 || b.overflow_i64) return false;
  if (a.val < 0 || a.val > 0x7FFFFFFFLL || b.val < 0 || b.val > 0x7FFFFFFFLL) return false;
  switch (op_code) {
    case HEX_STRUCT_CMP_LT: return a.val < b.val;
    case HEX_STRUCT_CMP_LE: return a.val <= b.val;
    case HEX_STRUCT_CMP_GT: return a.val > b.val;
    case HEX_STRUCT_CMP_GE: return a.val >= b.val;
    default: return false;
  }
}

bool do_cond_statically_true(const StructCtx& ctx, Str var_name, const BigConst& init_val, Str cond) {
  if (!init_val.valid || could_be_float_expr(ctx, cond)) return false;
  Str cs = strip_outer_parens(cond);
  HexStructTopCmp cmp{};
  if (!find_top_cmp(cs, &cmp)) return false;
  Str lhs = strip_outer_parens(cs.slice(0u, cmp.op_off));
  Str rhs = strip_outer_parens(cs.slice(cmp.op_off + cmp.op_len, cs.n));
  if (lhs.eq(var_name)) {
    BigConst rv = parse_const_big(rhs);
    return eval_safe_int_cmp(init_val, cmp.op_code, rv);
  }
  if (rhs.eq(var_name)) {
    BigConst lv = parse_const_big(lhs);
    return eval_safe_int_cmp(lv, cmp.op_code, init_val);
  }
  return false;
}

void split_top_logical_and(VolatileArena& arena, Str expr, AVec<Str>& out) {
  int32_t d = 0;
  uint32_t start = 0u;
  for (uint32_t i = 0u; i + 1u < expr.n; ++i) {
    char c = expr.p[i];
    if (c == '(' || c == '[') ++d;
    else if (c == ')' || c == ']') { if (d > 0) --d; }
    else if (d == 0 && c == '&' && expr.p[i + 1u] == '&') {
      out.push(arena, expr.slice(start, i).trim());
      start = i + 2u;
      ++i;
    }
  }
  out.push(arena, expr.slice(start, expr.n).trim());
}

// #10201 (test_part3_c7_native): n = -1 satisfies n > 256U but fails
// 256 < n. Require signed constants in the nonnegative int range, including
// for hex literals (0x80000000 is unsigned even without a U suffix).
static bool safe_do_guard_imm(const BigConst& imm) {
  return imm.valid && !imm.unsigned_suffix && !imm.overflow_i64 && imm.val >= 0 && imm.val <= 0x7fffffffLL;
}

GuardProof guard_proves_do_cond(const StructCtx& ctx, Str live_guard, Str var_name,
                                const BigConst& init_val, Str init_rhs, Str cond, uint32_t depth) {
  GuardProof none{};
  // MEM-R6-002: a && (b && (...)) must not exhaust the WASM stack.
  if (depth >= 64u) return none;
  if (live_guard.empty() || could_be_float_expr(ctx, cond) || could_be_float_expr(ctx, live_guard)) {
    return none;
  }
  Str gs = strip_outer_parens(live_guard);
  if (has_top_level_op2(gs, '&', '&')) {
    // C7-008: n > 0 && (n = 0, ok) can invalidate an earlier conjunct.
    // In a || b && c, reaching the loop does not even imply c.
    if (has_top_level_op2(gs, '|', '|') || needs_logical_group(gs) ||
        has_side_effect_cond(gs) || gs.find_char('"') >= 0 || gs.find_char('\'') >= 0) return none;
    AVec<Str> parts;
    split_top_logical_and(const_cast<VolatileArena&>(ctx.arena), gs, parts);
    for (uint32_t i = 0u; i < parts.len; ++i) {
      GuardProof gp = guard_proves_do_cond(ctx, parts[i], var_name, init_val, init_rhs, cond, depth + 1u);
      if (gp.kind != GuardProofKind::None) return gp;
    }
    return none;
  }
  Str cs = strip_outer_parens(cond);
  if (cs.eq(gs)) return {GuardProofKind::DirectTrue, {nullptr, 0u}};
  HexStructTopCmp c_cmp{}, g_cmp{};
  if (!find_top_cmp(cs, &c_cmp) || !find_top_cmp(gs, &g_cmp)) return none;
  Str cL = strip_outer_parens(cs.slice(0u, c_cmp.op_off));
  Str cR = strip_outer_parens(cs.slice(c_cmp.op_off + c_cmp.op_len, cs.n));
  Str gL = strip_outer_parens(gs.slice(0u, g_cmp.op_off));
  Str gR = strip_outer_parens(gs.slice(g_cmp.op_off + g_cmp.op_len, gs.n));

  // Case 1: initVal in [0, 0x7FFFFFFF], cond is `var < bound` / `var != bound` / `bound > var` / `bound != var`
  if (init_val.valid && !init_val.overflow_i64 && init_val.val >= 0 && init_val.val <= 0x7FFFFFFFLL) {
    Str bound{nullptr, 0u};
    if (cL.eq(var_name) && (c_cmp.op_code == HEX_STRUCT_CMP_LT || c_cmp.op_code == HEX_STRUCT_CMP_NE)) {
      bound = cR;
    } else if (cR.eq(var_name) && (c_cmp.op_code == HEX_STRUCT_CMP_GT || c_cmp.op_code == HEX_STRUCT_CMP_NE)) {
      bound = cL;
    }
    if (!bound.empty() && is_single_ident(bound)) {
      auto check_bound = [&](uint8_t op, const BigConst& imm) -> bool {
        if (!safe_do_guard_imm(imm)) return false;
        if (op == HEX_STRUCT_CMP_GT && imm.val >= init_val.val) return true;
        if (op == HEX_STRUCT_CMP_GE && imm.val >= init_val.val + 1LL) return true;
        if (c_cmp.op_code == HEX_STRUCT_CMP_NE && op == HEX_STRUCT_CMP_NE && imm.val == init_val.val) return true;
        return false;
      };
      if (gL.eq(bound) && check_bound(g_cmp.op_code, parse_const_big(gR))) {
        return {GuardProofKind::BoundVar, bound};
      }
      if (gR.eq(bound) && check_bound(flip_cmp_op(g_cmp.op_code), parse_const_big(gL))) {
        return {GuardProofKind::BoundVar, bound};
      }
    }
  }
  // Case 2: cleanInitRhs is single ident, cond is `var != 0` / `var > 0`
  Str clean_init = strip_outer_parens(init_rhs);
  if (!clean_init.empty() && is_single_ident(clean_init)) {
    BigConst zR = parse_const_big(cR);
    BigConst zL = parse_const_big(cL);
    bool r_is_0 = zR.valid && !zR.overflow_u64 && zR.mag == 0ULL;
    bool l_is_0 = zL.valid && !zL.overflow_u64 && zL.mag == 0ULL;
    bool cond_nz =
        (cL.eq(var_name) && (c_cmp.op_code == HEX_STRUCT_CMP_NE || c_cmp.op_code == HEX_STRUCT_CMP_GT) && r_is_0) ||
        (cR.eq(var_name) && (c_cmp.op_code == HEX_STRUCT_CMP_NE || c_cmp.op_code == HEX_STRUCT_CMP_LT) && l_is_0);
    if (cond_nz && gL.eq(clean_init)) {
      BigConst imm = parse_const_big(gR);
      if (safe_do_guard_imm(imm)) {
        if ((g_cmp.op_code == HEX_STRUCT_CMP_NE && imm.val == 0 && c_cmp.op_code == HEX_STRUCT_CMP_NE) ||
            (g_cmp.op_code == HEX_STRUCT_CMP_GT && imm.val >= 0) ||
            (g_cmp.op_code == HEX_STRUCT_CMP_GE && imm.val >= 1)) {
          return {GuardProofKind::InitVar, clean_init};
        }
      }
    }
  }
  return none;
}

uint8_t type_bits(Str t) {
  if (t.find_c("64") >= 0) return 64u;
  int32_t l1 = t.find_c("long");
  if (l1 >= 0 && t.slice(static_cast<uint32_t>(l1 + 4), t.n).find_c("long") >= 0) return 64u;
  return 32u;
}

Str simplify_step_expr(VolatileArena& arena, Str var_name, Str expr, const IdentStats& stats) {
  // Match `var = [(int_cast)] (? var (+|-) imm )?`
  uint32_t p = 0u;
  while (p < expr.n && is_word(expr.p[p])) ++p;
  if (!expr.slice(0u, p).eq(var_name)) return expr;
  while (p < expr.n && is_ws(expr.p[p])) ++p;
  if (p >= expr.n || expr.p[p] != '=') return expr;
  ++p;
  while (p < expr.n && is_ws(expr.p[p])) ++p;
  Str rest = expr.slice(p, expr.n);
  Str cast_type{nullptr, 0u};
  Str cast_pfx, cast_inner;
  if (parse_o0_cast_prefix(rest, &cast_pfx, &cast_inner)) {
    cast_type = cast_pfx.slice(1u, cast_pfx.n - 1u).trim();
    rest = cast_inner;
  }
  rest = strip_outer_parens(rest);
  uint32_t v2e = 0u;
  while (v2e < rest.n && is_word(rest.p[v2e])) ++v2e;
  if (!rest.slice(0u, v2e).eq(var_name)) return expr;
  uint32_t q = v2e;
  while (q < rest.n && is_ws(rest.p[q])) ++q;
  if (q >= rest.n || (rest.p[q] != '+' && rest.p[q] != '-')) return expr;
  char op = rest.p[q++];
  while (q < rest.n && is_ws(rest.p[q])) ++q;
  Str imm_raw = rest.slice(q, rest.n).trim();
  if (!is_int_lit_token(imm_raw) || imm_raw.p[0] == '-') return expr;
  // Strip [uUlL]* suffix
  Str imm = imm_raw;
  while (imm.n > 0u && (imm.p[imm.n - 1u] == 'u' || imm.p[imm.n - 1u] == 'U' ||
                        imm.p[imm.n - 1u] == 'l' || imm.p[imm.n - 1u] == 'L')) --imm.n;
  if (!cast_type.empty()) {
    if (cast_type.find_c("8") >= 0 || cast_type.find_c("16") >= 0 ||
        cast_type.find_c("char") >= 0 || cast_type.find_c("short") >= 0) return expr;
    uint8_t vb = stats.bits_of(var_name);
    if (vb == 0u || vb != type_bits(cast_type)) return expr;
  }
  StrBuf sb;
  if (imm.eq_c("1") || imm.eq_c("0x1") || imm.eq_c("0X1")) {
    sb.push_c(arena, op == '+' ? "++" : "--");
    sb.push_str(arena, var_name);
  } else {
    sb.push_str(arena, var_name);
    sb.push_ch(arena, ' ');
    sb.push_ch(arena, op);
    sb.push_c(arena, "= ");
    sb.push_str(arena, imm);
  }
  return sb.view();
}

const IdentStats& StructCtx::get_ident_stats(const WorkRec* recs, uint32_t count) {
  if (ident_stats.valid) return ident_stats;
  ident_stats.entries.len = 0u;
  auto get_or_add = [&](Str name) -> IdentEntry* {
    int32_t idx = ident_stats.find(name);
    if (idx >= 0) return &ident_stats.entries[static_cast<uint32_t>(idx)];
    IdentEntry ie{name, 0u, 0u, 0u};
    if (!ident_stats.entries.push(arena, ie)) return nullptr;
    return &ident_stats.entries[ident_stats.entries.len - 1u];
  };

  // Seed varBits from sig_params_buf (pairs of name\0type\0)
  if (args && args->sig_params_buf && args->sig_params_len > 0u) {
    uint32_t pos = 0u;
    while (pos < args->sig_params_len) {
      uint32_t ns = pos;
      while (pos < args->sig_params_len && args->sig_params_buf[pos] != '\0') ++pos;
      Str pname{args->sig_params_buf + ns, pos - ns};
      ++pos;
      if (pos >= args->sig_params_len) break;
      uint32_t ts = pos;
      while (pos < args->sig_params_len && args->sig_params_buf[pos] != '\0') ++pos;
      Str ptype{args->sig_params_buf + ts, pos - ts};
      ++pos;
      if (pname.empty() || ptype.find_char('*') >= 0) continue;
      if (IdentEntry* e = get_or_add(pname)) {
        e->param_info = static_cast<uint16_t>(do_integer_info(ptype));
        if (ptype.find_c("int") >= 0 || ptype.find_c("long") >= 0 ||
            ptype.find_c("unsigned") >= 0 || ptype.find_c("signed") >= 0) {
          e->bits = type_bits(ptype);
        }
      }
    }
  }

  for (uint32_t i = 0u; i < count; ++i) {
    if (recs[i].blank) continue;
    Str c = recs[i].code;
    // Scan &ident / & ident / &(ident) (not &&)
    for (uint32_t k = 0u; k + 1u < c.n; ++k) {
      if (c.p[k] == '&' && (k == 0u || c.p[k - 1u] != '&') && c.p[k + 1u] != '&') {
        uint32_t s = k + 1u;
        while (s < c.n && (is_ws(c.p[s]) || c.p[s] == '(')) ++s;
        if (s < c.n && is_ident_start(c.p[s])) {
          uint32_t e = s + 1u;
          while (e < c.n && is_word(c.p[e])) ++e;
          if (IdentEntry* ie = get_or_add(c.slice(s, e))) ie->addr_taken = 1u;
        }
      }
    }
    // Check DECL_WIDTH_RE (non-pointer integer local decl)
    bool is_decl = is_simple_decl_code(c);
    if (is_decl && c.find_char('*') < 0) {
      // Extract var name before ';' or '='
      int32_t eq = c.find_char('=');
      Str lhs = (eq >= 0) ? c.slice(0u, static_cast<uint32_t>(eq)).trim() : c.slice(0u, c.n - 1u).trim();
      uint32_t ne = lhs.n;
      while (ne > 0u && is_word(lhs.p[ne - 1u])) --ne;
      Str vname = lhs.slice(ne, lhs.n);
      Str tpart = lhs.slice(0u, ne).trim();
      if (!vname.empty() && !tpart.empty() &&
          tpart.find_c("8") < 0 && tpart.find_c("16") < 0 &&
          tpart.find_c("char") < 0 && tpart.find_c("short") < 0 &&
          (tpart.find_c("int") >= 0 || tpart.find_c("long") >= 0 ||
           tpart.find_c("unsigned") >= 0 || tpart.find_c("signed") >= 0)) {
        if (IdentEntry* ie = get_or_add(vname)) ie->bits = type_bits(tpart);
      }
    }
    if (is_decl && c.find_char('=') < 0) continue;
    for (uint32_t k = 0u; k < c.n; ) {
      if (is_ident_start(c.p[k]) && (k == 0u || !is_digit(c.p[k - 1u]))) {
        uint32_t s = k++;
        while (k < c.n && is_word(c.p[k])) ++k;
        if (IdentEntry* ie = get_or_add(c.slice(s, k))) ++ie->count;
      } else {
        ++k;
      }
    }
  }
  ident_stats.valid = true;
  return ident_stats;
}

// ----------------------------------------------------------------------------
// O0 ARM64 flag / liveness / slot helpers
// ----------------------------------------------------------------------------
enum O0CC : uint8_t {
  CC_NONE = 0, CC_GT, CC_LE, CC_HI, CC_LS, CC_GE, CC_LT,
  CC_EQ, CC_NE, CC_HS, CC_LO, CC_MI, CC_PL
};

static O0CC invert_o0_cc(O0CC cc) {
  switch (cc) {
    case CC_GT: return CC_LE; case CC_LE: return CC_GT;
    case CC_HI: return CC_LS; case CC_LS: return CC_HI;
    case CC_GE: return CC_LT; case CC_LT: return CC_GE;
    case CC_EQ: return CC_NE; case CC_NE: return CC_EQ;
    case CC_HS: return CC_LO; case CC_LO: return CC_HS;
    case CC_MI: return CC_PL; case CC_PL: return CC_MI;
    default: return CC_NONE;
  }
}

static const char* o0_cc_to_expr(O0CC cc) {
  switch (cc) {
    case CC_GT: return "((__hex_nzcv & 4u) == 0u) && (((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))";
    case CC_LE: return "((__hex_nzcv & 4u) != 0u) || (((__hex_nzcv >> 3u) & 1u) != (__hex_nzcv & 1u))";
    case CC_HI: return "((__hex_nzcv & 2u) != 0u) && ((__hex_nzcv & 4u) == 0u)";
    case CC_LS: return "((__hex_nzcv & 2u) == 0u) || ((__hex_nzcv & 4u) != 0u)";
    case CC_GE: return "(((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))";
    case CC_LT: return "(((__hex_nzcv >> 3u) & 1u) != (__hex_nzcv & 1u))";
    case CC_EQ: return "(__hex_nzcv & 4u) != 0u";
    case CC_NE: return "(__hex_nzcv & 4u) == 0u";
    case CC_HS: return "(__hex_nzcv & 2u) != 0u";
    case CC_LO: return "(__hex_nzcv & 2u) == 0u";
    case CC_MI: return "(__hex_nzcv & 8u) != 0u";
    case CC_PL: return "(__hex_nzcv & 8u) == 0u";
    default: return nullptr;
  }
}

// C7-007 (test_part3_c7_native): at NZCV=8, & 40 is nonzero but & 4
// is zero. Match the entire emitted predicate, including both sides of
// compound tests. The printer also emits the same digits without a u suffix.
static bool matches_flag_expr(Str actual, Str pattern) {
  uint32_t pos = 0u;
  for (uint32_t i = 0u; i < pattern.n; ++i) {
    if (pattern.p[i] == ' ') {
      while (pos < actual.n && is_ws(actual.p[pos])) ++pos;
    } else if (pattern.p[i] == 'u' && i > 0u && is_digit(pattern.p[i - 1u])) {
      if (pos < actual.n && (actual.p[pos] == 'u' || actual.p[pos] == 'U')) ++pos;
    } else if (pos >= actual.n || actual.p[pos++] != pattern.p[i]) {
      return false;
    }
  }
  return pos == actual.n;
}

static O0CC match_o0_flag_cond(Str cond) {
  if (cond.find_c("__hex_nzcv") < 0) return CC_NONE;
  Str s = strip_outer_parens(cond);
  for (uint8_t i = CC_GT; i <= CC_PL; ++i) {
    const auto cc = static_cast<O0CC>(i);
    if (matches_flag_expr(s, strip_outer_parens(str_c(o0_cc_to_expr(cc))))) return cc;
  }
  if (matches_flag_expr(s, str_c("(__hex_nzcv & 6u) == 2u"))) return CC_HI;
  if (matches_flag_expr(s, str_c("(__hex_nzcv & 6u) != 2u"))) return CC_LS;
  return CC_NONE;
}

Str negate_o0_flag_cond(VolatileArena& arena, Str cond) {
  Str s = strip_outer_parens(cond);
  bool flipped = false;
  if (s.starts_with_c("!(") && s.ends_with_c(")") &&
      match_paren(s, 1u) == static_cast<int32_t>(s.n - 1u)) {
    s = strip_outer_parens(s.slice(1u, s.n));
    flipped = true;
  }
  O0CC cc = match_o0_flag_cond(s);
  if (cc == CC_NONE) return {nullptr, 0u};
  O0CC target = flipped ? cc : invert_o0_cc(cc);
  const char* expr = o0_cc_to_expr(target);
  return expr ? arena.dup_str(str_c(expr)) : Str{nullptr, 0u};
}

Str o0_paren(VolatileArena& arena, Str s) {
  s = s.trim();
  if (is_single_ident(s) || is_int_lit_token(s) ||
      (s.n >= 2u && s.p[0] == '(' && match_paren(s, 0u) == static_cast<int32_t>(s.n - 1u))) {
    return s;
  }
  StrBuf sb;
  sb.push_ch(arena, '(');
  sb.push_str(arena, s);
  sb.push_ch(arena, ')');
  return sb.view();
}

bool parse_o0_flag_sub(Str code, O0FlagSub* out) {
  // { (uint32_t|uint64_t) __ca = A, __cb = B; T __cr = __ca - __cb; __hex_nzcv = E;[ D = __cr;] }
  if (!code.starts_with_c("{") || !code.ends_with_c("}")) return false;
  if (code.find_c("__ca =") < 0 || code.find_c("__cb =") < 0 || code.find_c("__hex_nzcv =") < 0) return false;
  Str inner = code.slice(1u, code.n - 1u).trim();
  Str wt;
  uint32_t p = 0u;
  if (inner.starts_with_c("uint32_t")) { wt = str_c("uint32_t"); p = 8u; }
  else if (inner.starts_with_c("uint64_t")) { wt = str_c("uint64_t"); p = 8u; }
  else return false;
  int32_t ca_pos = inner.find_c("__ca =", p);
  int32_t cb_pos = inner.find_c(", __cb =", p);
  int32_t s1 = inner.find_char(';', p);
  if (ca_pos < 0 || cb_pos < 0 || s1 < 0 || cb_pos >= s1) return false;
  Str a = inner.slice(static_cast<uint32_t>(ca_pos + 6), static_cast<uint32_t>(cb_pos)).trim();
  Str b = inner.slice(static_cast<uint32_t>(cb_pos + 8), static_cast<uint32_t>(s1)).trim();
  int32_t s2 = inner.find_char(';', static_cast<uint32_t>(s1 + 1));
  if (s2 < 0) return false;
  Str st2 = inner.slice(static_cast<uint32_t>(s1 + 1), static_cast<uint32_t>(s2)).trim();
  if (st2.find_c("__cr = __ca - __cb") < 0) return false;
  int32_t nz_pos = inner.find_c("__hex_nzcv =", static_cast<uint32_t>(s2 + 1));
  if (nz_pos < 0) return false;
  int32_t s3 = inner.find_char(';', static_cast<uint32_t>(nz_pos + 12));
  if (s3 < 0) return false;
  Str nz = inner.slice(static_cast<uint32_t>(nz_pos + 12), static_cast<uint32_t>(s3)).trim();
  Str rest = inner.slice(static_cast<uint32_t>(s3 + 1), inner.n).trim();
  Str dest{nullptr, 0u};
  if (!rest.empty()) {
    Str dl, dr;
    if (!parse_simple_assign_expr(rest, &dl, &dr) || !dr.eq_c("__cr")) return false;
    dest = dl;
  }
  out->width_type = wt;
  out->a = a;
  out->b = b;
  out->nzcv_expr = nz;
  out->dest = dest;
  return true;
}

bool parse_o0_flag_tst(Str code, O0FlagTst* out) {
  if (!code.starts_with_c("{") || !code.ends_with_c("}")) return false;
  if (code.find_c("__tr =") < 0 || code.find_c("__hex_nzcv =") < 0) return false;
  Str inner = code.slice(1u, code.n - 1u).trim();
  Str wt;
  uint32_t p = 0u;
  if (inner.starts_with_c("uint32_t")) { wt = str_c("uint32_t"); p = 8u; }
  else if (inner.starts_with_c("uint64_t")) { wt = str_c("uint64_t"); p = 8u; }
  else return false;
  int32_t tr_pos = inner.find_c("__tr =", p);
  int32_t s1 = inner.find_char(';', p);
  if (tr_pos < 0 || s1 < 0) return false;
  Str a = inner.slice(static_cast<uint32_t>(tr_pos + 6), static_cast<uint32_t>(s1)).trim();
  int32_t nz_pos = inner.find_c("__hex_nzcv =", static_cast<uint32_t>(s1 + 1));
  if (nz_pos < 0) return false;
  int32_t s2 = inner.find_char(';', static_cast<uint32_t>(nz_pos + 12));
  if (s2 < 0) return false;
  Str nz = inner.slice(static_cast<uint32_t>(nz_pos + 12), static_cast<uint32_t>(s2)).trim();
  Str rest = inner.slice(static_cast<uint32_t>(s2 + 1), inner.n).trim();
  Str dest{nullptr, 0u};
  if (!rest.empty()) {
    Str dl, dr;
    if (!parse_simple_assign_expr(rest, &dl, &dr) || !dr.eq_c("__tr")) return false;
    dest = dl;
  }
  out->width_type = wt;
  out->a = a;
  out->nzcv_expr = nz;
  out->dest = dest;
  return true;
}

bool decode_o0_flag_sub_cond(VolatileArena& arena, Str flag_code, Str if_cond, DecodedO0Cond* out) {
  O0FlagSub sub{};
  if (!parse_o0_flag_sub(flag_code, &sub)) return false;
  if (sub.nzcv_expr.find_c("__cin") >= 0 || sub.nzcv_expr.find_c("__ca >= __cb") < 0) return false;
  Str s = strip_outer_parens(if_cond);
  bool flipped = false;
  if (s.starts_with_c("!(") && s.ends_with_c(")") &&
      match_paren(s, 1u) == static_cast<int32_t>(s.n - 1u)) {
    s = strip_outer_parens(s.slice(1u, s.n));
    flipped = true;
  }
  O0CC cc = match_o0_flag_cond(s);
  if (cc == CC_NONE) return false;
  if (flipped) cc = invert_o0_cc(cc);
  const char* op = nullptr;
  bool is_signed = false;
  switch (cc) {
    case CC_EQ: op = "=="; is_signed = false; break;
    case CC_NE: op = "!="; is_signed = false; break;
    case CC_LT: op = "<";  is_signed = true;  break;
    case CC_LE: op = "<="; is_signed = true;  break;
    case CC_GT: op = ">";  is_signed = true;  break;
    case CC_GE: op = ">="; is_signed = true;  break;
    case CC_LO: op = "<";  is_signed = false; break;
    case CC_LS: op = "<="; is_signed = false; break;
    case CC_HI: op = ">";  is_signed = false; break;
    case CC_HS: op = ">="; is_signed = false; break;
    default: return false; // mi/pl -> null
  }
  bool is32 = sub.width_type.eq_c("uint32_t");
  const char* cast_pfx = is_signed ? (is32 ? "(int32_t)" : "(int64_t)") : (is32 ? "(uint32_t)" : "");
  StrBuf sb;
  Str a_raw = strip_cast_and_parens(sub.a);
  Str b_raw = strip_cast_and_parens(sub.b);
  sb.push_c(arena, cast_pfx);
  sb.push_str(arena, o0_paren(arena, a_raw));
  sb.push_ch(arena, ' ');
  sb.push_c(arena, op);
  sb.push_ch(arena, ' ');
  sb.push_c(arena, cast_pfx);
  sb.push_str(arena, o0_paren(arena, b_raw));
  out->cond = sb.view();
  out->dest = sub.dest;
  return true;
}

Str subst_regs_in_expr(VolatileArena& arena, Str expr, const RegSubEntry* map, uint32_t map_len) {
  if (map_len == 0u) return expr;
  StrBuf sb;
  for (uint32_t i = 0u; i < expr.n; ) {
    if (is_ident_start(expr.p[i])) {
      uint32_t s = i++;
      while (i < expr.n && is_word(expr.p[i])) ++i;
      Str w = expr.slice(s, i);
      bool replaced = false;
      for (uint32_t m = 0u; m < map_len; ++m) {
        if (map[m].reg.eq(w)) {
          Str rep = map[m].expr;
          if (is_single_ident(rep) || is_int_lit_token(rep)) {
            sb.push_str(arena, rep);
          } else {
            sb.push_ch(arena, '(');
            sb.push_str(arena, rep);
            sb.push_ch(arena, ')');
          }
          replaced = true;
          break;
        }
      }
      if (!replaced) sb.push_str(arena, w);
    } else {
      sb.push_ch(arena, expr.p[i++]);
    }
  }
  return sb.view();
}

bool is_reg_dead_from(const WorkRec* rs, uint32_t len, uint32_t start_idx, uint8_t target_ind,
                      Str reg_name, uint8_t min_body_ind, uint32_t depth, int32_t loop_close) {
  if (depth > 2u) return false;
  uint32_t scanned = 0u;
  for (uint32_t k = start_idx; k < len && scanned < 48u; ++k) {
    if (rs[k].blank) continue;
    ++scanned;
    uint8_t r_ind = rs[k].indent;
    Str c = rs[k].code;
    if (r_ind < target_ind) {
      if (static_cast<int32_t>(k) == loop_close || (c.eq_c("}") && r_ind < min_body_ind)) return true;
      if (c.eq_c("}") && target_ind > min_body_ind) {
        int32_t open = -1;
        for (int32_t j = static_cast<int32_t>(k) - 1; j >= 0; --j) {
          if (rs[j].blank) continue;
          if (rs[j].indent == r_ind && rs[j].code.ends_with_c("{")) { open = j; break; }
          if (rs[j].indent < r_ind) break;
        }
        auto sw_kw = [](Str s, const char* kw) -> bool {
          uint32_t n = 0u;
          while (kw[n]) { if (n >= s.n || s.p[n] != kw[n]) return false; ++n; }
          return n == s.n || !is_word(s.p[n]);
        };
        if (open >= 0) {
          Str oc = rs[open].code;
          if (sw_kw(oc, "if") || (oc.p[0] == '}' && oc.find_c("else") >= 0) || sw_kw(oc, "else")) {
            return is_reg_dead_from(rs, len, k + 1u, r_ind, reg_name, min_body_ind, depth + 1u, loop_close);
          }
          if (depth < 2u && (sw_kw(oc, "while") || sw_kw(oc, "for")) &&
              !expr_has_ident(oc, reg_name)) {
            return is_reg_dead_from(rs, len, static_cast<uint32_t>(open + 1), r_ind + 1u, reg_name,
                                    min_body_ind, depth + 1u, static_cast<int32_t>(k)) &&
                   is_reg_dead_from(rs, len, k + 1u, r_ind, reg_name, min_body_ind, depth + 1u, loop_close);
          }
        }
      }
      return false;
    }
    if (r_ind > target_ind) return false;
    auto sw_kw = [](Str s, const char* kw) -> bool {
      uint32_t n = 0u;
      while (kw[n]) { if (n >= s.n || s.p[n] != kw[n]) return false; ++n; }
      return n == s.n || !is_word(s.p[n]);
    };
    if (is_while_one(c)) {
      return is_reg_dead_from(rs, len, k + 1u, target_ind + 1u, reg_name, min_body_ind, depth + 1u, loop_close);
    }
    if (sw_kw(c, "if") && c.ends_with_c("{")) {
      if (depth >= 2u || expr_has_ident(c, reg_name)) return false;
      int32_t blk_close = find_block_close(rs, len, k);
      if (blk_close < 0) return false;
      Str bc = rs[blk_close].code;
      if (bc.eq_c("}")) {
        return is_reg_dead_from(rs, len, k + 1u, target_ind + 1u, reg_name, min_body_ind, depth + 1u, loop_close) &&
               is_reg_dead_from(rs, len, static_cast<uint32_t>(blk_close + 1), target_ind, reg_name, min_body_ind, depth + 1u, loop_close);
      }
      // Strict `} else {` only (NEVER `} else if (...) {`)
      bool is_exact_else_open = false;
      if (bc.n >= 6u && bc.p[0] == '}' && bc.p[bc.n - 1u] == '{') {
        Str mid = bc.slice(1u, bc.n - 1u).trim();
        is_exact_else_open = mid.eq_c("else");
      }
      if (is_exact_else_open) {
        int32_t else_close = find_block_close(rs, len, static_cast<uint32_t>(blk_close));
        if (else_close < 0 || !rs[else_close].code.eq_c("}")) return false;
        return is_reg_dead_from(rs, len, k + 1u, target_ind + 1u, reg_name, min_body_ind, depth + 1u, loop_close) &&
               is_reg_dead_from(rs, len, static_cast<uint32_t>(blk_close + 1), target_ind + 1u, reg_name, min_body_ind, depth + 1u, loop_close);
      }
      return false;
    }
    if ((sw_kw(c, "while") || sw_kw(c, "for")) && c.ends_with_c("{")) {
      if (depth >= 2u || expr_has_ident(c, reg_name)) return false;
      int32_t blk_close = find_block_close(rs, len, k);
      if (blk_close < 0 || !rs[blk_close].code.eq_c("}")) return false;
      return is_reg_dead_from(rs, len, k + 1u, target_ind + 1u, reg_name, min_body_ind, depth + 1u, blk_close) &&
             is_reg_dead_from(rs, len, static_cast<uint32_t>(blk_close + 1), target_ind, reg_name, min_body_ind, depth + 1u, loop_close);
    }
    if (is_label_code(c) || sw_kw(c, "else") || (!c.empty() && c.p[0] == '}' && c.find_c("else") >= 0) ||
        sw_kw(c, "do") || sw_kw(c, "switch") || sw_kw(c, "case") ||
        sw_kw(c, "default") || match_goto_stmt(c, nullptr) || is_break_stmt(c) || is_continue_stmt(c)) {
      return false;
    }
    if (is_return_stmt(c)) return !expr_has_ident(c, reg_name);
    if (reg_name.eq_c("__hex_nzcv")) {
      O0FlagSub fs{}; O0FlagTst ft{};
      if (parse_o0_flag_sub(c, &fs) && fs.nzcv_expr.find_c("__cin") < 0) return true;
      if (parse_o0_flag_tst(c, &ft) && ft.nzcv_expr.find_c("__cin") < 0) return true;
      if (expr_has_ident(c, reg_name)) return false;
      continue;
    }
    if (c.starts_with_c("{")) {
      O0FlagSub fs{}; O0FlagTst ft{};
      if (parse_o0_flag_sub(c, &fs)) {
        if (expr_has_ident(fs.a, reg_name) || expr_has_ident(fs.b, reg_name)) return false;
        if (fs.dest.eq(reg_name)) return true;
        continue;
      }
      if (parse_o0_flag_tst(c, &ft)) {
        if (expr_has_ident(ft.a, reg_name)) return false;
        if (ft.dest.eq(reg_name)) return true;
        continue;
      }
      if (expr_has_ident(c, reg_name)) return false;
      continue;
    }
    Str lhs, rhs;
    if (parse_simple_assign_expr(c, &lhs, &rhs)) {
      if (lhs.eq(reg_name)) return !expr_has_ident(rhs, reg_name);
      if (expr_has_ident(c, reg_name)) return false;
      continue;
    }
    if (expr_has_ident(c, reg_name)) return false;
  }
  return start_idx >= len || scanned == 0u;
}

bool is_epilogue_restore_before_return(const WorkRec* rs, uint32_t len, uint32_t idx) {
  if (idx >= len || !is_callee_restore(rs[idx].code)) return false;
  uint8_t ind = rs[idx].indent;
  for (uint32_t k = idx + 1u; k < len && k <= idx + 5u; ++k) {
    if (rs[k].blank) continue;
    if (rs[k].indent != ind) return false;
    if (is_return_stmt(rs[k].code)) return true;
    if (!is_callee_restore(rs[k].code)) return false;
  }
  return false;
}

bool is_base_modified_in_range(const WorkRec* rs, uint32_t len, uint32_t start, uint32_t end, Str base) {
  if (end > len) end = len;
  for (uint32_t k = start; k < end; ++k) {
    if (rs[k].blank) continue;
    Str c = rs[k].code;
    if (!expr_has_ident(c, base)) continue;
    for (uint32_t i = 0u; i + base.n <= c.n; ++i) {
      if (bytes_eq(c.p + i, base.p, base.n) &&
          (i == 0u || !is_word(c.p[i - 1u])) &&
          (i + base.n == c.n || !is_word(c.p[i + base.n]))) {
        uint32_t p = i + base.n;
        while (p < c.n && is_ws(c.p[p])) ++p;
        bool mod = false;
        if (p + 1u < c.n && ((c.p[p] == '+' && c.p[p + 1u] == '+') || (c.p[p] == '-' && c.p[p + 1u] == '-'))) {
          mod = true;
        } else if (p < c.n && c.p[p] == '=' && (p + 1u >= c.n || c.p[p + 1u] != '=')) {
          mod = true;
        } else if (p + 1u < c.n && c.p[p + 1u] == '=' &&
                   (c.p[p] == '+' || c.p[p] == '-' || c.p[p] == '*' || c.p[p] == '/' ||
                    c.p[p] == '%' || c.p[p] == '&' || c.p[p] == '|' || c.p[p] == '^')) {
          mod = true;
        }
        if (mod && !is_epilogue_restore_before_return(rs, end, k)) return true;
      }
    }
  }
  return false;
}

static bool parse_o0_stack_slot(Str lhs, Str* out_base, Str* out_type, int64_t* out_off, bool* out_has_off) {
  // *(uint32_t|int32_t|uint64|uint64_t|int64_t|int|unsigned int *)((uintptr_t)(sp|x29) ± off)
  // OR *(... *)(uintptr_t)(sp|x29)
  if (!lhs.starts_with_c("*(")) return false;
  int32_t cp = match_paren(lhs, 1u);
  if (cp < 4) return false;
  Str tp = lhs.slice(2u, static_cast<uint32_t>(cp)).trim();
  if (!tp.ends_with_c("*")) return false;
  Str tbase = tp.slice(0u, tp.n - 1u).trim();
  if (!(tbase.eq_c("uint32_t") || tbase.eq_c("int32_t") || tbase.eq_c("uint64") ||
        tbase.eq_c("uint64_t") || tbase.eq_c("int64_t") || tbase.eq_c("int") ||
        tbase.eq_c("unsigned int"))) return false;
  Str rest = lhs.slice(static_cast<uint32_t>(cp + 1), lhs.n).trim();
  rest = strip_outer_parens(rest);
  if (rest.starts_with_c("(uintptr_t)")) {
    rest = rest.slice(11u, rest.n).trim();
  }
  // Now expect `(sp|x29)` optionally followed by `± off`
  Str base;
  uint32_t p = 0u;
  if (rest.starts_with_c("sp") && (rest.n == 2u || !is_word(rest.p[2]))) {
    base = str_c("sp"); p = 2u;
  } else if (rest.starts_with_c("x29") && (rest.n == 3u || !is_word(rest.p[3]))) {
    base = str_c("x29"); p = 3u;
  } else if (rest.starts_with_c("(sp)")) {
    base = str_c("sp"); p = 4u;
  } else if (rest.starts_with_c("(x29)")) {
    base = str_c("x29"); p = 5u;
  } else {
    return false;
  }
  while (p < rest.n && is_ws(rest.p[p])) ++p;
  if (p == rest.n) {
    *out_base = base; *out_type = tbase; *out_off = 0; *out_has_off = true;
    return true;
  }
  if (rest.p[p] != '+' && rest.p[p] != '-') return false;
  bool neg = (rest.p[p] == '-');
  ++p;
  while (p < rest.n && is_ws(rest.p[p])) ++p;
  int64_t off = 0;
  if (!parse_i64_lit(rest.slice(p, rest.n), &off) || off < 0) return false;
  *out_base = base; *out_type = tbase; *out_off = neg ? -off : off; *out_has_off = true;
  return true;
}

bool parse_o0_slot_assign(Str code, O0SlotAssign* out) {
  if (code.n < 4u || code.p[code.n - 1u] != ';') return false;
  if (is_simple_decl_code(code)) return false;
  Str body = code.slice(0u, code.n - 1u).trim();
  if (body.find_char('{') >= 0 || body.find_char('}') >= 0 || body.find_char(';') >= 0 ||
      body.find_c("__hexlit") >= 0) return false;
  uint32_t w0 = 0u;
  while (w0 < body.n && is_word(body.p[w0])) ++w0;
  if (is_ctrl_kw_word(body.slice(0u, w0))) return false;
  // Find first top-level '=' (not ==, !=, <=, >=, +=, etc.)
  int32_t eq = -1;
  int32_t d = 0;
  for (uint32_t i = 0u; i < body.n; ++i) {
    char c = body.p[i];
    if (c == '(' || c == '[') ++d;
    else if (c == ')' || c == ']') { if (d > 0) --d; }
    else if (d == 0 && c == '=') {
      if (i + 1u < body.n && body.p[i + 1u] == '=') return false;
      if (i > 0u) {
        char pr = body.p[i - 1u];
        if (pr == '!' || pr == '<' || pr == '>' || pr == '+' || pr == '-' ||
            pr == '*' || pr == '/' || pr == '%' || pr == '&' || pr == '|' || pr == '^') return false;
      }
      eq = static_cast<int32_t>(i);
      break;
    }
  }
  if (eq <= 0) return false;
  Str lhs = body.slice(0u, static_cast<uint32_t>(eq)).trim();
  Str rhs = body.slice(static_cast<uint32_t>(eq + 1), body.n).trim();
  if (lhs.empty() || rhs.empty()) return false;
  *out = O0SlotAssign{};
  out->slot = lhs;
  out->rhs = rhs;
  out->expr = body;
  if (is_single_ident(lhs)) {
    out->is_stack = false;
    return true;
  }
  if (parse_o0_stack_slot(lhs, &out->base, &out->slot_type, &out->offset, &out->has_offset)) {
    out->is_stack = true;
    return true;
  }
  return false;
}

static bool is_o0_simple_load_rhs(Str rhs) {
  if (is_single_ident(rhs) || is_int_lit_token(rhs)) return true;
  Str b, t; int64_t off = 0; bool ho = false;
  return parse_o0_stack_slot(rhs, &b, &t, &off, &ho);
}

static bool is_o0_deref_load_rhs(Str rhs) {
  if (!rhs.starts_with_c("*(")) return false;
  int32_t cp = match_paren(rhs, 1u);
  if (cp < 4) return false;
  Str tp = rhs.slice(2u, static_cast<uint32_t>(cp)).trim();
  if (!tp.ends_with_c("*")) return false;
  Str base_t = tp.slice(0u, tp.n - 1u).trim();
  bool ok_t = base_t.eq_c("uint8_t") || base_t.eq_c("int8_t") || base_t.eq_c("uint8") || base_t.eq_c("int8") ||
              base_t.eq_c("uint16_t") || base_t.eq_c("int16_t") || base_t.eq_c("uint16") || base_t.eq_c("int16") ||
              base_t.eq_c("uint32_t") || base_t.eq_c("int32_t") || base_t.eq_c("uint32") || base_t.eq_c("int32") ||
              base_t.eq_c("uint64_t") || base_t.eq_c("int64_t") || base_t.eq_c("uint64") || base_t.eq_c("int64") ||
              base_t.eq_c("int") || base_t.eq_c("unsigned int") || base_t.eq_c("char") || base_t.eq_c("unsigned char") ||
              base_t.eq_c("short") || base_t.eq_c("unsigned short") ||
              base_t.eq_c("_BYTE") || base_t.eq_c("_WORD") || base_t.eq_c("_DWORD") || base_t.eq_c("_QWORD");
  if (!ok_t) return false;
  Str rest = rhs.slice(static_cast<uint32_t>(cp + 1), rhs.n).trim_start();
  return rest.starts_with_c("(");
}

bool parse_o0_load_head(VolatileArena& arena, const WorkRec* rs, uint32_t start, uint32_t limit,
                        uint8_t ind, O0LoadHead* out) {
  *out = O0LoadHead{};
  uint32_t cur = start;
  uint32_t loads = 0u;
  auto add_base = [&](Str b) {
    for (uint32_t i = 0u; i < out->stack_bases_len; ++i) if (out->stack_bases[i].eq(b)) return;
    if (out->stack_bases_len < 6u) out->stack_bases[out->stack_bases_len++] = b;
  };
  while (cur < limit && loads < 3u) {
    if (rs[cur].blank) { ++cur; continue; }
    if (rs[cur].indent != ind) return false;
    Str c = rs[cur].code;
    if (c.starts_with_c("if") && c.n > 2u && (is_ws(c.p[2]) || c.p[2] == '(')) break;
    if (c.starts_with_c("{")) {
      O0FlagSub fs{};
      if (parse_o0_flag_sub(c, &fs)) {
        out->has_flag_prod = true;
        out->flag_prod_idx = cur;
        out->flag_prod_code = c;
        ++cur;
        while (cur < limit && rs[cur].blank) ++cur;
        break;
      }
      return false;
    }
    if (rs[cur].has_lits) return false;
    Str reg, rhs;
    if (!parse_simple_assign_expr(c, &reg, &rhs)) return false;
    bool already_mapped = false;
    for (uint32_t m = 0u; m < out->reg_map_len; ++m) if (out->reg_map[m].reg.eq(reg)) already_mapped = true;
    if (is_o0_simple_load_rhs(rhs) && !already_mapped) {
      for (uint32_t w = 0u; w < out->written_len; ++w) {
        if (expr_has_ident(rhs, out->written_regs[w])) return false;
      }
      Str sb, st; int64_t so = 0; bool sho = false;
      if (parse_o0_stack_slot(rhs, &sb, &st, &so, &sho)) add_base(sb);
      out->reg_map[out->reg_map_len++] = {reg, rhs};
      out->written_regs[out->written_len++] = reg;
      ++loads; ++cur;
      continue;
    }
    if (is_o0_deref_load_rhs(rhs) && rhs.n <= 96u && !has_side_effect_cond(rhs) &&
        rhs.find_char('{') < 0 && rhs.find_char('}') < 0 &&
        rhs.find_char('?') < 0 && rhs.find_char(';') < 0) {
      Str resolved = subst_regs_in_expr(arena, rhs, out->reg_map, out->reg_map_len);
      if (resolved.n > 120u) return false;
      if (expr_has_ident(resolved, str_c("sp"))) add_base(str_c("sp"));
      if (expr_has_ident(resolved, str_c("x29"))) add_base(str_c("x29"));
      bool updated = false;
      for (uint32_t m = 0u; m < out->reg_map_len; ++m) {
        if (out->reg_map[m].reg.eq(reg)) { out->reg_map[m].expr = resolved; updated = true; break; }
      }
      if (!updated && out->reg_map_len < 4u) out->reg_map[out->reg_map_len++] = {reg, resolved};
      bool has_w = false;
      for (uint32_t w = 0u; w < out->written_len; ++w) {
        if (out->written_regs[w].eq(reg)) { has_w = true; break; }
      }
      if (!has_w && out->written_len < 4u) out->written_regs[out->written_len++] = reg;
      ++loads; ++cur;
      continue;
    }
    return false;
  }
  if ((loads == 0u && !out->has_flag_prod) || cur >= limit || rs[cur].indent != ind) return false;
  Str ic = rs[cur].code;
  if (!(ic.starts_with_c("if") && ic.n > 2u && (is_ws(ic.p[2]) || ic.p[2] == '('))) return false;
  out->if_idx = cur;
  return true;
}

// ----------------------------------------------------------------------------
// Output writer
// ----------------------------------------------------------------------------
int32_t write_out_recs(HexStructFuncArgs* args, const WorkRec* recs, uint32_t count) {
  if (count > args->out_rec_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
  uint32_t code_pos = 0u;
  for (uint32_t i = 0u; i < count; ++i) {
    const WorkRec& w = recs[i];
    HexStructOutRec o{};
    o.orig_idx = w.orig_idx;
    o.lits_idx = w.lits_idx;
    o.indent = w.indent;
    o.kind = w.kind;
    uint16_t fl = 0u;
    if (w.passthrough) {
      fl |= HEX_STRUCT_OF_PASSTHROUGH;
    } else if (w.synthetic) {
      fl |= HEX_STRUCT_OF_SYNTHETIC;
    } else if (w.code_modified) {
      fl |= HEX_STRUCT_OF_MODIFIED_CODE;
    } else {
      fl |= HEX_STRUCT_OF_CLONE_ORIG;
    }
    if (w.synth_prop) fl |= HEX_STRUCT_OF_SYNTH_PROP;
    if (w.clear_cmt) fl |= HEX_STRUCT_OF_CLEAR_CMT;
    if (w.drop_blk_cmt) fl |= HEX_STRUCT_OF_DROP_BLK_CMT;
    if (w.blank) fl |= HEX_STRUCT_OF_SET_BLANK;
    o.flags = fl;

    if ((fl & (HEX_STRUCT_OF_MODIFIED_CODE | HEX_STRUCT_OF_SYNTHETIC)) != 0u) {
      if (w.code.n > args->out_code_cap - code_pos) return -static_cast<int32_t>(HEX_ERR_OOM);
      if (w.code.n > 0u) bytes_copy(args->out_code_buf + code_pos, w.code.p, w.code.n);
      o.code_off = code_pos;
      o.code_len = w.code.n;
      code_pos += w.code.n;
    }
    args->out_recs[i] = o;
  }
  args->out_rec_count = count;
  args->out_code_len = code_pos;
  return 1;
}

} // namespace hex_struct
