#include "hex_ida_expr.hpp"

extern "C" void* hex_engine_scratch_alloc(uint32_t bytes);

namespace {

static inline bool is_ws(char c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v';
}
static inline bool is_non_ascii_ws_at(const char* p, uint32_t n, uint32_t i) {
  if (i >= n) return false;
  uint8_t b0 = static_cast<uint8_t>(p[i]);
  if (b0 < 0x80u) return false;
  if (b0 == 0xC2u && i + 1u < n && static_cast<uint8_t>(p[i + 1u]) == 0xA0u) return true;
  if (b0 == 0xE1u && i + 2u < n && static_cast<uint8_t>(p[i + 1u]) == 0x9Au && static_cast<uint8_t>(p[i + 2u]) == 0x80u) return true;
  if (b0 == 0xE2u && i + 2u < n) {
    uint8_t b1 = static_cast<uint8_t>(p[i + 1u]);
    uint8_t b2 = static_cast<uint8_t>(p[i + 2u]);
    if (b1 == 0x80u && ((b2 >= 0x80u && b2 <= 0x8Au) || b2 == 0xA8u || b2 == 0xA9u || b2 == 0xAFu)) return true;
    if (b1 == 0x81u && b2 == 0x9Fu) return true;
  }
  if (b0 == 0xE3u && i + 2u < n && static_cast<uint8_t>(p[i + 1u]) == 0x80u && static_cast<uint8_t>(p[i + 2u]) == 0x80u) return true;
  if (b0 == 0xEFu && i + 2u < n && static_cast<uint8_t>(p[i + 1u]) == 0xBBu && static_cast<uint8_t>(p[i + 2u]) == 0xBFu) return true;
  return false;
}
static inline bool has_non_ascii_ws(const char* p, uint32_t n) {
  for (uint32_t i = 0; i < n; ++i) {
    if (is_non_ascii_ws_at(p, n, i)) return true;
  }
  return false;
}
static inline bool is_digit(char c) { return c >= '0' && c <= '9'; }
static inline bool is_alpha(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
static inline bool is_ident_start(char c) { return is_alpha(c) || c == '_'; }
static inline bool is_word(char c) { return is_ident_start(c) || is_digit(c); }
static inline bool is_hex(char c) {
  return is_digit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}
static inline bool is_int_suf(char c) {
  return c == 'u' || c == 'U' || c == 'l' || c == 'L';
}

static inline bool bytes_eq(const char* a, const char* b, uint32_t n) {
  for (uint32_t i = 0; i < n; ++i) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

static inline bool str_eq_lit(const char* s, uint32_t n, const char* lit, uint32_t ln) {
  return n == ln && bytes_eq(s, lit, ln);
}

// All 48 INT_SPELL entries from js/decompiler/ida-expr.js L23-35
struct IntSpellEntry {
  const char* name;
  uint8_t len;
  uint8_t width;
  uint8_t is_signed;
};

static constexpr IntSpellEntry kIntSpell[] = {
  {"unsigned __int64", 16, 64, 0},
  {"unsigned long long", 18, 64, 0},
  {"unsigned long", 13, 64, 0},
  {"uint64", 6, 64, 0},
  {"uint64_t", 8, 64, 0},
  {"size_t", 6, 64, 0},
  {"uintptr_t", 9, 64, 0},
  {"_QWORD", 6, 64, 0},
  {"pthread_t", 9, 64, 0},
  {"__int64", 7, 64, 1},
  {"long long", 9, 64, 1},
  {"long", 4, 64, 1},
  {"int64_t", 7, 64, 1},
  {"int64", 5, 64, 1},
  {"ssize_t", 7, 64, 1},
  {"intptr_t", 8, 64, 1},
  {"ptrdiff_t", 9, 64, 1},
  {"unsigned int", 12, 32, 0},
  {"unsigned", 8, 32, 0},
  {"uint32_t", 8, 32, 0},
  {"uint32", 6, 32, 0},
  {"_DWORD", 6, 32, 0},
  {"int", 3, 32, 1},
  {"signed int", 10, 32, 1},
  {"int32_t", 7, 32, 1},
  {"int32", 5, 32, 1},
  {"unsigned __int16", 16, 16, 0},
  {"unsigned short", 14, 16, 0},
  {"uint16_t", 8, 16, 0},
  {"uint16", 6, 16, 0},
  {"_WORD", 5, 16, 0},
  {"__int16", 7, 16, 1},
  {"short", 5, 16, 1},
  {"int16_t", 7, 16, 1},
  {"int16", 5, 16, 1},
  {"unsigned __int8", 15, 8, 0},
  {"unsigned char", 13, 8, 0},
  {"uint8_t", 7, 8, 0},
  {"uint8", 5, 8, 0},
  {"_BYTE", 5, 8, 0},
  {"__int8", 6, 8, 1},
  {"signed char", 11, 8, 1},
  {"int8_t", 6, 8, 1},
  {"int8", 4, 8, 1},
  {"unsigned __int128", 17, 128, 0},
  {"uint128", 7, 128, 0},
  {"_OWORD", 6, 128, 0},
  {"__int128", 8, 128, 1},
};

static inline bool has_fn_ptr_pattern(const char* s, uint32_t n) {
  // FN_PTR_TYPE_RE = /\(\s*\*\s*\)\s*\(/
  for (uint32_t i = 0; i < n; ++i) {
    if (s[i] != '(') continue;
    uint32_t p = i + 1u;
    while (p < n && is_ws(s[p])) ++p;
    if (p >= n || s[p] != '*') continue;
    ++p;
    while (p < n && is_ws(s[p])) ++p;
    if (p >= n || s[p] != ')') continue;
    ++p;
    while (p < n && is_ws(s[p])) ++p;
    if (p < n && s[p] == '(') return true;
  }
  return false;
}

// Mirrors JS:
// key.replace(/\bconst\b|\bvolatile\b/g, ' ').replace(/\s+/g, ' ').replace(/\s*\*/g, '*').trim()
__attribute__((noinline)) static int32_t parse_type_impl(
    const char* text, uint32_t text_len,
    char* out_buf, uint32_t out_cap,
    HexExprTypeOut* out_type) {
  // Normalize directly into out_buf (length never increases: stripping const/volatile,
  // collapsing ws, and stripping ws before '*').
  if (text_len > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
  uint32_t n = 0u;
  bool pending_ws = false;
  uint32_t i = 0u;
  while (i < text_len) {
    char c = text[i];
    if (is_ws(c)) {
      pending_ws = true;
      ++i;
      continue;
    }
    if (is_word(c)) {
      uint32_t s = i;
      while (i < text_len && is_word(text[i])) ++i;
      uint32_t wlen = i - s;
      // Check word-bounded const / volatile
      if ((wlen == 5u && bytes_eq(text + s, "const", 5u)) ||
          (wlen == 8u && bytes_eq(text + s, "volatile", 8u))) {
        pending_ws = true;
        continue;
      }
      if (pending_ws && n > 0u) out_buf[n++] = ' ';
      pending_ws = false;
      for (uint32_t k = 0u; k < wlen; ++k) out_buf[n++] = text[s + k];
      continue;
    }
    if (c == '*') {
      // `.replace(/\s*\*/g, '*')` removes spaces immediately before '*'
      pending_ws = false;
      while (n > 0u && out_buf[n - 1u] == ' ') --n;
      out_buf[n++] = '*';
      ++i;
      continue;
    }
    if (pending_ws && n > 0u) out_buf[n++] = ' ';
    pending_ws = false;
    out_buf[n++] = c;
    ++i;
  }
  while (n > 0u && out_buf[n - 1u] == ' ') --n;

  out_type->reserved = 0u;
  out_type->flags = 0u;
  out_type->width = 0u;
  out_type->str_len = 0u;

  if (has_fn_ptr_pattern(out_buf, n)) {
    out_type->kind = HEX_EXPR_TYPE_PTR;
    out_type->flags = HEX_EXPR_TF_PTR_FN;
    return 1;
  }
  if (n > 0u && out_buf[n - 1u] == '*') {
    uint32_t to_len = n - 1u;
    while (to_len > 0u && is_ws(out_buf[to_len - 1u])) --to_len;
    out_type->kind = HEX_EXPR_TYPE_PTR;
    out_type->str_len = to_len;
    return 1;
  }
  if (str_eq_lit(out_buf, n, "float", 5u)) {
    out_type->kind = HEX_EXPR_TYPE_FLOAT;
    out_type->width = 32u;
    return 1;
  }
  if (str_eq_lit(out_buf, n, "double", 6u)) {
    out_type->kind = HEX_EXPR_TYPE_FLOAT;
    out_type->width = 64u;
    return 1;
  }
  if (n >= 3u && n <= 18u) {
    for (uint32_t k = 0u; k < sizeof(kIntSpell) / sizeof(kIntSpell[0]); ++k) {
      if (kIntSpell[k].len == n && bytes_eq(out_buf, kIntSpell[k].name, n)) {
        out_type->kind = HEX_EXPR_TYPE_INT;
        out_type->width = kIntSpell[k].width;
        out_type->flags = kIntSpell[k].is_signed ? HEX_EXPR_TF_SIGNED : 0u;
        return 1;
      }
    }
  }
  out_type->kind = HEX_EXPR_TYPE_OTHER;
  out_type->str_len = n;
  return 1;
}

// Mirrors JS `literalType(text)` (ida-expr.js L177-194)
__attribute__((noinline)) static uint32_t literal_type_impl(const char* text, uint32_t len) {
  if (len == 0u) return HEX_EXPR_LIT_UNKNOWN;
  uint32_t i = 0u;
  bool hex = false;
  uint64_t val = 0ULL;
  bool overflow = false;

  if (len >= 2u && text[0] == '0' && (text[1] == 'x' || text[1] == 'X')) {
    hex = true;
    i = 2u;
    if (i >= len || !is_hex(text[i])) return HEX_EXPR_LIT_UNKNOWN;
    while (i < len && is_hex(text[i])) {
      char c = text[i++];
      uint64_t d = is_digit(c) ? static_cast<uint64_t>(c - '0')
                 : (c >= 'a' && c <= 'f') ? static_cast<uint64_t>(10 + c - 'a')
                 : static_cast<uint64_t>(10 + c - 'A');
      if (val > (0xFFFFFFFFFFFFFFFFULL >> 4)) overflow = true;
      else val = (val << 4) | d;
    }
  } else {
    if (!is_digit(text[0])) return HEX_EXPR_LIT_UNKNOWN;
    while (i < len && is_digit(text[i])) {
      uint64_t d = static_cast<uint64_t>(text[i++] - '0');
      if (val > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) overflow = true;
      else val = val * 10ULL + d;
    }
  }

  bool has_u = false;
  bool has_l = false;
  while (i < len) {
    char c = text[i++];
    if (c == 'u' || c == 'U') has_u = true;
    else if (c == 'l' || c == 'L') has_l = true;
    else return HEX_EXPR_LIT_UNKNOWN;
  }

  if (!overflow) {
    if (!has_l && !has_u && val < (1ULL << 31)) return HEX_EXPR_LIT_I32;
    if (!has_l && (has_u || hex) && val < (1ULL << 32)) return HEX_EXPR_LIT_U32;
    if (!has_u && val < (1ULL << 63)) return HEX_EXPR_LIT_I64;
  }
  return HEX_EXPR_LIT_U64;
}

// Mirrors JS `TOKEN_RE` + `tokenize(s)` (ida-expr.js L21, L201-219)
__attribute__((noinline)) static int32_t tokenize_impl(
    const char* s, uint32_t len,
    HexExprToken* out_toks, uint32_t out_cap) {
  uint32_t count = 0u;
  uint32_t at = 0u;
  while (at < len) {
    // JS L206: while (at < len && s.charCodeAt(at) <= 32) at++;
    while (at < len && static_cast<uint8_t>(s[at]) <= 32u) ++at;
    if (at >= len) break;
    if (is_non_ascii_ws_at(s, len, at)) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);

    uint32_t start = at;
    uint32_t kind = 0u;
    char c = s[at];

    // Preserve a whole C99 hex FLOAT token, including p/P and the sign.
    // Treating it as a hex integer plus member name lets the printer insert
    // spaces inside literals such as 0x1.p+2 and 0xabc.defp-3.
    if (c == '0' && at + 1u < len && (s[at + 1u] == 'x' || s[at + 1u] == 'X')) {
      at += 2u;
      const uint32_t mantissa_start = at;
      while (at < len && is_hex(s[at])) ++at;
      bool has_digits = at > mantissa_start;
      const bool has_point = at < len && s[at] == '.';
      if (has_point) {
        ++at;
        const uint32_t fractional_start = at;
        while (at < len && is_hex(s[at])) ++at;
        has_digits = has_digits || at > fractional_start;
      }
      if (!has_digits) return HEX_EXPR_ERR_PARSE;
      if (at < len && (s[at] == 'p' || s[at] == 'P')) {
        ++at;
        if (at < len && (s[at] == '+' || s[at] == '-')) ++at;
        const uint32_t exponent_start = at;
        while (at < len && is_digit(s[at])) ++at;
        if (at == exponent_start) return HEX_EXPR_ERR_PARSE;
        if (at < len && (s[at] == 'f' || s[at] == 'F' || s[at] == 'l' || s[at] == 'L')) ++at;
        kind = HEX_EXPR_TOK_FNUM;
      } else {
        if (has_point) return HEX_EXPR_ERR_PARSE;
        while (at < len && is_int_suf(s[at])) ++at;
        kind = HEX_EXPR_TOK_NUM;
      }
      if (at < len && (s[at] == '.' || is_word(s[at]))) return HEX_EXPR_ERR_PARSE;
    } else if (is_digit(c)) {
      // Try decimal int first: \d+[uUlL]*(?![.eE\w])
      uint32_t p = at + 1u;
      while (p < len && is_digit(s[p])) ++p;
      uint32_t digits_end = p;
      while (p < len && is_int_suf(s[p])) ++p;
      bool int_ok = (p >= len) || (s[p] != '.' && s[p] != 'e' && s[p] != 'E' && !is_word(s[p]));
      if (int_ok) {
        at = p;
        kind = HEX_EXPR_TOK_NUM;
      } else {
        // 2. Float literal: \d+\.\d*(?:[eE][-+]?\d+)?[fFlL]? | \d+[eE][-+]?\d+[fFlL]?
        uint32_t fp = digits_end;
        bool matched_fnum = false;
        if (fp < len && s[fp] == '.') {
          ++fp;
          while (fp < len && is_digit(s[fp])) ++fp;
          if (fp < len && (s[fp] == 'e' || s[fp] == 'E')) {
            uint32_t ep = fp + 1u;
            if (ep < len && (s[ep] == '+' || s[ep] == '-')) ++ep;
            if (ep < len && is_digit(s[ep])) {
              while (ep < len && is_digit(s[ep])) ++ep;
              fp = ep;
            }
          }
          if (fp < len && (s[fp] == 'f' || s[fp] == 'F' || s[fp] == 'l' || s[fp] == 'L')) ++fp;
          matched_fnum = true;
        } else if (fp < len && (s[fp] == 'e' || s[fp] == 'E')) {
          uint32_t ep = fp + 1u;
          if (ep < len && (s[ep] == '+' || s[ep] == '-')) ++ep;
          if (ep < len && is_digit(s[ep])) {
            while (ep < len && is_digit(s[ep])) ++ep;
            fp = ep;
            if (fp < len && (s[fp] == 'f' || s[fp] == 'F' || s[fp] == 'l' || s[fp] == 'L')) ++fp;
            matched_fnum = true;
          }
        }
        if (!matched_fnum) return HEX_EXPR_ERR_PARSE;
        at = fp;
        kind = HEX_EXPR_TOK_FNUM;
      }
    } else if (c == '"') {
      // 3. String literal: "(?:\\.|[^"\\])*" (JS '.' does not match \n or \r)
      uint32_t p = at + 1u;
      bool closed = false;
      while (p < len) {
        char sc = s[p];
        if (sc == '"') {
          ++p;
          closed = true;
          break;
        }
        if (sc == '\\') {
          if (p + 1u >= len) break;
          char esc = s[p + 1u];
          if (esc == '\n' || esc == '\r') break;
          if (static_cast<uint8_t>(esc) == 0xE2u && p + 3u < len &&
              static_cast<uint8_t>(s[p + 2u]) == 0x80u &&
              (static_cast<uint8_t>(s[p + 3u]) == 0xA8u || static_cast<uint8_t>(s[p + 3u]) == 0xA9u)) {
            break;
          }
          p += 2u;
        } else {
          ++p;
        }
      }
      if (!closed) return HEX_EXPR_ERR_PARSE;
      at = p;
      kind = HEX_EXPR_TOK_STR;
    } else if (is_ident_start(c)) {
      // 4. Identifier with optional C++ :: / ::~ segments
      uint32_t p = at + 1u;
      while (p < len && is_word(s[p])) ++p;
      for (;;) {
        if (p + 2u < len && s[p] == ':' && s[p + 1u] == ':') {
          uint32_t q = p + 2u;
          if (q < len && s[q] == '~') ++q;
          if (q < len && is_ident_start(s[q])) {
            ++q;
            while (q < len && is_word(s[q])) ++q;
            p = q;
            continue;
          }
        }
        break;
      }
      at = p;
      kind = HEX_EXPR_TOK_ID;
    } else {
      // 5. Operators (longest match):
      // <<= >>= | -> ++ -- << >> <= >= == != && || [-+*/%&|^]= | [-+*/%&|^~!<>=?:,.()[\]]
      uint32_t op_len = 0u;
      char c1 = (at + 1u < len) ? s[at + 1u] : '\0';
      char c2 = (at + 2u < len) ? s[at + 2u] : '\0';
      if ((c == '<' && c1 == '<' && c2 == '=') || (c == '>' && c1 == '>' && c2 == '=')) {
        op_len = 3u;
      } else if ((c == '-' && c1 == '>') ||
                 (c == '+' && c1 == '+') || (c == '-' && c1 == '-') ||
                 (c == '<' && c1 == '<') || (c == '>' && c1 == '>') ||
                 (c == '<' && c1 == '=') || (c == '>' && c1 == '=') ||
                 (c == '=' && c1 == '=') || (c == '!' && c1 == '=') ||
                 (c == '&' && c1 == '&') || (c == '|' && c1 == '|') ||
                 (c1 == '=' && (c == '-' || c == '+' || c == '*' || c == '/' ||
                                c == '%' || c == '&' || c == '|' || c == '^'))) {
        op_len = 2u;
      } else if (c == '-' || c == '+' || c == '*' || c == '/' || c == '%' ||
                 c == '&' || c == '|' || c == '^' || c == '~' || c == '!' ||
                 c == '<' || c == '>' || c == '=' || c == '?' || c == ':' ||
                 c == ',' || c == '.' || c == '(' || c == ')' || c == '[' || c == ']') {
        op_len = 1u;
      }
      if (op_len == 0u) return HEX_EXPR_ERR_PARSE;
      at += op_len;
      kind = HEX_EXPR_TOK_OP;
    }

    if (count >= out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
    out_toks[count++] = {start, at - start, kind};
  }
  return static_cast<int32_t>(count);
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_expr_parse_type")
int32_t hex_expr_parse_type(
    const char* text,
    uint32_t text_len,
    char* out_buf,
    uint32_t out_cap,
    struct HexExprTypeOut* out_type) {
  if ((!text && text_len > 0u) || (!out_buf && out_cap > 0u) || !out_type) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  if (text && has_non_ascii_ws(text, text_len)) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  return parse_type_impl(text ? text : "", text_len, out_buf, out_cap, out_type);
}

HEX_WASM_EXPORT("hex_expr_literal_type")
uint32_t hex_expr_literal_type(
    const char* text,
    uint32_t text_len) {
  if (!text && text_len > 0u) return HEX_EXPR_LIT_UNKNOWN;
  return literal_type_impl(text ? text : "", text_len);
}

HEX_WASM_EXPORT("hex_expr_tokenize")
int32_t hex_expr_tokenize(
    const char* expr,
    uint32_t expr_len,
    struct HexExprToken* out_toks,
    uint32_t out_toks_cap) {
  if ((!expr && expr_len > 0u) || (!out_toks && out_toks_cap > 0u)) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  return tokenize_impl(expr ? expr : "", expr_len, out_toks, out_toks_cap);
}

HEX_WASM_EXPORT("hex_expr_tokenize_batch")
int32_t hex_expr_tokenize_batch(
    const char* exprs_buf,
    uint32_t exprs_buf_len,
    const struct HexExprSpan* expr_spans,
    uint32_t expr_count,
    struct HexExprToken* out_toks,
    uint32_t out_toks_cap,
    struct HexExprBatchResult* out_results) {
  if ((!exprs_buf && exprs_buf_len > 0u) ||
      (!expr_spans && expr_count > 0u) ||
      (!out_toks && out_toks_cap > 0u) ||
      (!out_results && expr_count > 0u)) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  uint32_t total = 0u;
  for (uint32_t i = 0u; i < expr_count; ++i) {
    uint32_t off = expr_spans[i].off;
    uint32_t len = expr_spans[i].len;
    if (off > exprs_buf_len || len > exprs_buf_len - off) {
      return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
    }
    int32_t rc = tokenize_impl(
        (exprs_buf ? exprs_buf : "") + off,
        len,
        out_toks ? (out_toks + total) : nullptr,
        out_toks_cap - total);
    if (rc == HEX_EXPR_ERR_PARSE) {
      out_results[i] = {total, 0u, HEX_EXPR_BATCH_PARSE};
    } else if (rc < 0) {
      out_results[i] = {total, 0u, HEX_EXPR_BATCH_OOM};
      return rc;
    } else {
      uint32_t cnt = static_cast<uint32_t>(rc);
      out_results[i] = {total, cnt, HEX_EXPR_BATCH_OK};
      total += cnt;
    }
  }
  return static_cast<int32_t>(total);
}

}  // extern "C"
