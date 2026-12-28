#include "hex_ida_passes.hpp"
#include "ida_message_send.hpp"

#include <stddef.h>
#include <stdint.h>

extern "C" void* hex_engine_scratch_alloc(uint32_t bytes);

namespace hex_ida {

struct Str {
  const char* p;
  uint32_t n;
};

static inline bool is_ws(char c) {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\v' || c == '\f';
}
static inline bool has_non_ascii_ws(const char* p, uint32_t n) {
  for (uint32_t i = 0; i < n; ++i) {
    uint8_t b0 = static_cast<uint8_t>(p[i]);
    if (b0 < 0x80u) continue;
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
  }
  return false;
}
static inline bool is_alpha(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
}
static inline bool is_lower(char c) { return c >= 'a' && c <= 'z'; }
static inline bool is_digit(char c) { return c >= '0' && c <= '9'; }
static inline bool is_hex(char c) {
  return is_digit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}
static inline bool is_ident_start(char c) { return is_alpha(c) || c == '_'; }
static inline bool is_word(char c) { return is_alpha(c) || is_digit(c) || c == '_'; }

__attribute__((noinline)) static bool str_eq(Str a, const char* b, uint32_t bn) {
  if (a.n != bn) return false;
  for (uint32_t i = 0; i < bn; ++i) {
    if (a.p[i] != b[i]) return false;
  }
  return true;
}

__attribute__((noinline)) static bool str_eq_c(Str a, const char* lit) {
  uint32_t i = 0;
  while (lit[i] != '\0') {
    if (i >= a.n || a.p[i] != lit[i]) return false;
    ++i;
  }
  return i == a.n;
}

__attribute__((noinline)) static Str str_trim(Str a) {
  uint32_t s = 0;
  while (s < a.n && is_ws(a.p[s])) ++s;
  uint32_t e = a.n;
  while (e > s && is_ws(a.p[e - 1])) --e;
  return {a.p + s, e - s};
}

__attribute__((noinline)) static Str str_trim_end(Str a) {
  uint32_t e = a.n;
  while (e > 0 && is_ws(a.p[e - 1])) --e;
  return {a.p, e};
}

__attribute__((noinline)) static Str str_trim_start(Str a) {
  uint32_t s = 0;
  while (s < a.n && is_ws(a.p[s])) ++s;
  return {a.p + s, a.n - s};
}

__attribute__((noinline)) static int32_t str_find(Str a, const char* needle, uint32_t nlen, uint32_t from = 0) {
  if (nlen == 0) return static_cast<int32_t>(from <= a.n ? from : a.n);
  if (nlen > a.n || from > a.n - nlen) return -1;
  const char c0 = needle[0];
  const uint32_t lim = a.n - nlen;
  for (uint32_t i = from; i <= lim; ++i) {
    if (a.p[i] == c0) {
      bool ok = true;
      for (uint32_t j = 1; j < nlen; ++j) {
        if (a.p[i + j] != needle[j]) { ok = false; break; }
      }
      if (ok) return static_cast<int32_t>(i);
    }
  }
  return -1;
}

__attribute__((noinline)) static int32_t str_find_c(Str a, const char* lit, uint32_t from = 0) {
  uint32_t ln = 0;
  while (lit[ln] != '\0') ++ln;
  return str_find(a, lit, ln, from);
}

__attribute__((noinline)) static bool str_contains_word(Str a, const char* word) {
  uint32_t wn = 0;
  while (word[wn] != '\0') ++wn;
  uint32_t pos = 0;
  while (pos + wn <= a.n) {
    int32_t idx = str_find(a, word, wn, pos);
    if (idx < 0) return false;
    uint32_t u = static_cast<uint32_t>(idx);
    if ((u == 0 || !is_word(a.p[u - 1])) && (u + wn == a.n || !is_word(a.p[u + wn]))) return true;
    pos = u + 1;
  }
  return false;
}

__attribute__((noinline)) static bool in_nul_list(Str tok, const char* blob) {
  if (tok.n == 0) return false;
  const char* p = blob;
  while (*p != '\0') {
    uint32_t len = 0;
    while (p[len] != '\0') ++len;
    if (len == tok.n && str_eq(tok, p, len)) return true;
    p += len + 1;
  }
  return false;
}

// Compact NUL-delimited tables (zero pointer-relocation overhead)
static constexpr char kTypeWordsBlob[] =
    "uint8\0uint8_t\0int8\0int8_t\0uint16\0uint16_t\0int16\0int16_t\0"
    "uint32\0uint32_t\0int32\0int32_t\0int\0uint64\0uint64_t\0int64\0int64_t\0"
    "uintptr_t\0intptr_t\0size_t\0uint128\0int128\0"
    "_BYTE\0_WORD\0_DWORD\0_QWORD\0_OWORD\0"
    "__int8\0__int16\0__int64\0__int128\0"
    "void\0char\0short\0long\0unsigned\0signed\0float\0double\0"
    "bool\0_Bool\0const\0volatile\0struct\0union\0enum\0"
    "id\0SEL\0Class\0BOOL\0vector128\0";

static constexpr char kKeywordsBlob[] =
    "if\0else\0while\0for\0do\0return\0goto\0switch\0case\0default\0break\0continue\0sizeof\0";

static constexpr char kPureHelpersBlob[] =
    "__hex_u32_to_f32\0__hex_u64_to_f64\0__hex_f32_to_u32\0__hex_f64_to_u64\0bit_extract\0sizeof\0";

static bool is_type_word(Str w) { return in_nul_list(w, kTypeWordsBlob); }
static bool is_keyword(Str w) { return in_nul_list(w, kKeywordsBlob); }
static bool is_pure_helper(Str w) { return in_nul_list(w, kPureHelpersBlob); }

// These text passes also accept unmasked C. A name or delimiter in a
// literal/comment does not belong to the surrounding expression.
static uint32_t literal_or_comment_end(Str s, uint32_t i) {
  const char c = s.p[i];
  if (c == '"' || c == '\'') {
    uint32_t j = i + 1u;
    while (j < s.n) {
      const char b = s.p[j++];
      if (b == c) break;
      if (b == '\\' && j < s.n) ++j;
    }
    return j;
  }
  if (c != '/' || i + 1u >= s.n) return i;
  if (s.p[i + 1u] == '/') {
    uint32_t j = i + 2u;
    while (j < s.n) {
      if ((s.p[j] == '\n' || s.p[j] == '\r') && s.p[j - 1u] != '\\' &&
          !(s.p[j] == '\n' && s.p[j - 1u] == '\r' && s.p[j - 2u] == '\\')) break;
      ++j;
    }
    return j;
  }
  if (s.p[i + 1u] == '*') {
    const int32_t close = str_find_c(s, "*/", i + 2u);
    return close < 0 ? s.n : static_cast<uint32_t>(close) + 2u;
  }
  return i;
}

__attribute__((noinline)) static int32_t match_paren(Str s, uint32_t open, bool raw_text = false) {
  int32_t depth = 0;
  for (uint32_t i = open; i < s.n; ++i) {
    if (raw_text) {
      const uint32_t end = literal_or_comment_end(s, i);
      if (end > i) { i = end - 1u; continue; }
    }
    if (s.p[i] == '(') ++depth;
    else if (s.p[i] == ')') {
      if (--depth == 0) return static_cast<int32_t>(i);
    }
  }
  return -1;
}

__attribute__((noinline)) static bool is_type_name(Str raw) {
  Str t = str_trim(raw);
  uint32_t e = t.n;
  while (e > 0 && t.p[e - 1] == '*') --e;
  t = str_trim({t.p, e});
  if (t.n == 0) return false;
  uint32_t i = 0;
  while (i < t.n) {
    while (i < t.n && is_ws(t.p[i])) ++i;
    uint32_t s = i;
    while (i < t.n && !is_ws(t.p[i])) ++i;
    if (i > s && !is_type_word({t.p + s, i - s})) return false;
  }
  return true;
}

// Guard 1A: isFuncPtrType (`ida-style.js:500-502`)
// /^[A-Za-z_][\w\s*]*\(\s*\*+\s*\)\s*\([^()]*\)$/
__attribute__((noinline)) static bool is_func_ptr_type(Str raw) {
  Str s = str_trim(raw);
  if (s.n < 6 || !is_ident_start(s.p[0])) return false;
  uint32_t i = 1;
  while (i < s.n && (is_word(s.p[i]) || is_ws(s.p[i]) || s.p[i] == '*')) ++i;
  if (i >= s.n || s.p[i] != '(') return false;
  ++i;
  while (i < s.n && is_ws(s.p[i])) ++i;
  uint32_t stars = 0;
  while (i < s.n && s.p[i] == '*') { ++stars; ++i; }
  if (stars == 0) return false;
  while (i < s.n && is_ws(s.p[i])) ++i;
  if (i >= s.n || s.p[i] != ')') return false;
  ++i;
  while (i < s.n && is_ws(s.p[i])) ++i;
  if (i >= s.n || s.p[i] != '(') return false;
  ++i;
  while (i < s.n && s.p[i] != '(' && s.p[i] != ')') ++i;
  return i + 1 == s.n && s.p[i] == ')';
}

// Guard 1B: hasIndirectCall (`ida-style.js:505-531`)
__attribute__((noinline)) static bool has_indirect_call(Str e) {
  for (uint32_t i = 0; i < e.n; ++i) {
    if (e.p[i] != '(') continue;
    uint32_t p = i;
    while (p > 0 && is_ws(e.p[p - 1])) --p;
    if (p == 0) continue;
    char prev = e.p[p - 1];
    if (prev == ']') return true;
    if (prev == ')') {
      int32_t depth = 0;
      int32_t open = -1;
      for (uint32_t k = p; k > 0; --k) {
        char ch = e.p[k - 1];
        if (ch == ')') ++depth;
        else if (ch == '(' && --depth == 0) { open = static_cast<int32_t>(k - 1); break; }
      }
      if (open >= 0) {
        Str inner = str_trim({e.p + open + 1, (p - 1) - static_cast<uint32_t>(open + 1)});
        if (!is_type_name(inner) && !is_func_ptr_type(inner)) return true;
      }
    }
  }
  return false;
}

static bool is_neon_intrinsic_name(Str s) {
  if (s.n < 5 || s.p[0] != 'v') return false;
  uint32_t i = 1;
  while (i < s.n && is_lower(s.p[i])) ++i;
  if (i < 2 || i >= s.n || s.p[i] != '_') return false;
  ++i;
  if (i + 2 <= s.n && s.p[i] == 'n' && s.p[i + 1] == '_') i += 2;
  if (i >= s.n || (s.p[i] != 'u' && s.p[i] != 's')) return false;
  ++i;
  if (i >= s.n) return false;
  while (i < s.n && is_digit(s.p[i])) ++i;
  return i == s.n;
}

// Guard 1C: isPureExpr (`ida-style.js:534-546`)
__attribute__((noinline)) static bool is_pure_expr(Str e) {
  char prev_masked = '\0';
  bool has_prev = false;
  for (uint32_t i = 0; i < e.n; ) {
    char c = e.p[i];
    if ((c == '+' || c == '-') && i + 1 < e.n && e.p[i + 1] == c) return false;
    if (c == 'v' && i + 8 <= e.n && str_eq({e.p + i, 8}, "volatile", 8) &&
        (i == 0 || !is_word(e.p[i - 1])) && (i + 8 == e.n || !is_word(e.p[i + 8]))) {
      return false;
    }
    if ((c == '<' || c == '>' || c == '!' || c == '=') && i + 1 < e.n && e.p[i + 1] == '=') {
      // Compound shift-assignments (`<<=` / `>>=`) have side effects and are NOT relational ops.
      if ((c == '<' || c == '>') && i > 0 && e.p[i - 1] == c) return false;
      prev_masked = ' ';
      has_prev = true;
      i += 2;
      continue;
    }
    if (c == '=') {
      if (has_prev && prev_masked != '=' && prev_masked != '!' && prev_masked != '<' && prev_masked != '>') {
        return false;
      }
    }
    prev_masked = c;
    has_prev = true;
    ++i;
  }
  // REG-IDA-MESSAGE-SEND-IS-CALL
  if (has_indirect_call(e) || hex_ida_msg::has_message_send(e.p, e.n)) return false;
  for (uint32_t i = 0; i < e.n; ) {
    if (!is_ident_start(e.p[i])) { ++i; continue; }
    uint32_t s = i;
    while (i < e.n && is_word(e.p[i])) ++i;
    Str name = {e.p + s, i - s};
    uint32_t j = i;
    while (j < e.n && is_ws(e.p[j])) ++j;
    if (j < e.n && e.p[j] == '(') {
      if (name.n >= 9u && str_eq({name.p, 9u}, "__atomic_", 9u)) return false;
      if (!is_pure_helper(name) && !is_neon_intrinsic_name(name) && !is_type_word(name)) return false;
    }
  }
  return true;
}

// Guard 3: 64-bit pointer local narrowing guard (`ida-style.js:3479-3482`)
// /(?:&global_|^\s*\(uintptr_t\)|^\s*\((?:_QWORD|uint64|void)\s*\*\))/
__attribute__((noinline)) static bool is_ptr_narrow_guard(Str rhs) {
  if (str_find_c(rhs, "&global_") >= 0) return true;
  Str t = str_trim_start(rhs);
  if (t.n == 0 || t.p[0] != '(') return false;
  if (t.n >= 11 && str_eq({t.p, 11}, "(uintptr_t)", 11)) return true;
  uint32_t p = 1;
  if (p + 6 <= t.n && str_eq({t.p + p, 6}, "_QWORD", 6)) p += 6;
  else if (p + 6 <= t.n && str_eq({t.p + p, 6}, "uint64", 6)) p += 6;
  else if (p + 4 <= t.n && str_eq({t.p + p, 4}, "void", 4)) p += 4;
  else return false;
  while (p < t.n && is_ws(t.p[p])) ++p;
  return (p + 2 <= t.n && t.p[p] == '*' && t.p[p + 1] == ')');
}

// ATOM_RE: /^(?:[A-Za-z_][A-Za-z0-9_]*|0[xX][0-9A-Fa-f]+(?:[uU]?[lL]{0,2})|\d+(?:[uU]?[lL]{0,2}))$/
__attribute__((noinline)) static bool is_atom(Str raw) {
  Str s = str_trim(raw);
  if (s.n == 0) return false;
  if (is_ident_start(s.p[0])) {
    for (uint32_t i = 1; i < s.n; ++i) {
      if (!is_word(s.p[i])) return false;
    }
    return true;
  }
  uint32_t i = 0;
  if (s.n >= 2 && s.p[0] == '0' && (s.p[1] == 'x' || s.p[1] == 'X')) {
    i = 2;
    if (i >= s.n || !is_hex(s.p[i])) return false;
    while (i < s.n && is_hex(s.p[i])) ++i;
  } else {
    if (!is_digit(s.p[0])) return false;
    i = 1;
    while (i < s.n && is_digit(s.p[i])) ++i;
  }
  if (i < s.n && (s.p[i] == 'u' || s.p[i] == 'U')) ++i;
  uint32_t l_cnt = 0;
  while (i < s.n && l_cnt < 2u && (s.p[i] == 'l' || s.p[i] == 'L')) {
    ++i;
    ++l_cnt;
  }
  return i == s.n;
}

__attribute__((noinline)) static bool is_postfix_expr(Str raw) {
  Str s = str_trim(raw);
  if (s.n > 0 && s.p[0] == '[') return hex_ida_msg::is_whole_message_send(s.p, s.n);
  if (s.n == 0 || !is_ident_start(s.p[0])) return false;
  uint32_t i = 1;
  while (i < s.n && is_word(s.p[i])) ++i;
  Str head = {s.p, i};
  if (is_keyword(head) || is_type_word(head)) return false;
  while (i < s.n) {
    if (s.p[i] == '(') {
      int32_t close = match_paren(s, i);
      if (close < 0) return false;
      i = static_cast<uint32_t>(close) + 1;
    } else if (s.p[i] == '[') {
      int32_t depth = 0;
      uint32_t k = i;
      for (; k < s.n; ++k) {
        if (s.p[k] == '[') ++depth;
        else if (s.p[k] == ']' && --depth == 0) break;
      }
      if (k >= s.n) return false;
      i = k + 1;
    } else {
      return false;
    }
  }
  return true;
}

__attribute__((noinline)) static bool is_unary_expr(Str raw) {
  Str s = str_trim(raw);
  if (s.n == 0) return false;
  for (uint32_t guard = 0; guard < 16u; ++guard) {
    if (s.n == 0) return false;
    char c = s.p[0];
    if ((c == '*' || c == '-' || c == '~' || c == '!' || c == '&') &&
        !(s.n >= 2 && ((c == '-' && s.p[1] == '-') || (c == '+' && s.p[1] == '+')))) {
      s = str_trim({s.p + 1, s.n - 1});
      continue;
    }
    if (c == '(') {
      int32_t close = match_paren(s, 0);
      if (close < 0) return false;
      Str inner = str_trim({s.p + 1, static_cast<uint32_t>(close) - 1});
      Str rest = str_trim({s.p + close + 1, s.n - static_cast<uint32_t>(close + 1)});
      if (is_type_name(inner) && rest.n > 0) { s = rest; continue; }
      if (rest.n == 0) return true;
      // /^(?:\[[^\]]*\])+$/
      uint32_t p = 0;
      bool any = false;
      while (p < rest.n) {
        if (rest.p[p] != '[') return false;
        ++p;
        while (p < rest.n && rest.p[p] != ']') ++p;
        if (p >= rest.n || rest.p[p] != ']') return false;
        ++p;
        any = true;
      }
      return any;
    }
    uint32_t m_end = 0;
    if (is_ident_start(c)) {
      m_end = 1;
      while (m_end < s.n && is_word(s.p[m_end])) ++m_end;
      Str head = {s.p, m_end};
      if (is_type_word(head) || (is_keyword(head) && !str_eq_c(head, "sizeof"))) return false;
    } else if (is_digit(c)) {
      if (s.n >= 2 && c == '0' && (s.p[1] == 'x' || s.p[1] == 'X')) {
        m_end = 2;
        if (m_end >= s.n || !is_hex(s.p[m_end])) m_end = 1;
        else while (m_end < s.n && is_hex(s.p[m_end])) ++m_end;
      } else {
        m_end = 1;
        while (m_end < s.n && is_digit(s.p[m_end])) ++m_end;
      }
      while (m_end < s.n && (s.p[m_end] == 'u' || s.p[m_end] == 'U' || s.p[m_end] == 'l' || s.p[m_end] == 'L')) ++m_end;
    } else {
      return false;
    }
    Str rest = str_trim({s.p + m_end, s.n - m_end});
    while (rest.n > 0) {
      if (rest.p[0] == '(') {
        int32_t close = match_paren(rest, 0);
        if (close < 0) return false;
        rest = str_trim({rest.p + close + 1, rest.n - static_cast<uint32_t>(close + 1)});
        continue;
      }
      if (rest.p[0] == '[') {
        int32_t close = str_find(rest, "]", 1, 1);
        if (close < 0) return false;
        rest = str_trim({rest.p + close + 1, rest.n - static_cast<uint32_t>(close + 1)});
        continue;
      }
      if (rest.p[0] == '.' || (rest.n >= 2 && rest.p[0] == '-' && rest.p[1] == '>')) {
        uint32_t p = (rest.p[0] == '.') ? 1u : 2u;
        while (p < rest.n && is_ws(rest.p[p])) ++p;
        if (p >= rest.n || !is_ident_start(rest.p[p])) return false;
        while (p < rest.n && is_word(rest.p[p])) ++p;
        rest = str_trim({rest.p + p, rest.n - p});
        continue;
      }
      return false;
    }
    return true;
  }
  return false;
}

// ============================================================================
// 1. Magic Division Recovery (`ida-style.js:1369-1448`)
// ============================================================================

struct U128 {
  uint64_t lo;
  uint64_t hi;
};

static inline U128 mul_u64(uint64_t a, uint64_t b) {
  uint64_t a0 = a & 0xFFFFFFFFULL, a1 = a >> 32;
  uint64_t b0 = b & 0xFFFFFFFFULL, b1 = b >> 32;
  uint64_t p00 = a0 * b0;
  uint64_t p01 = a0 * b1;
  uint64_t p10 = a1 * b0;
  uint64_t p11 = a1 * b1;
  uint64_t mid = (p00 >> 32) + (p01 & 0xFFFFFFFFULL) + (p10 & 0xFFFFFFFFULL);
  uint64_t lo = (p00 & 0xFFFFFFFFULL) | (mid << 32);
  uint64_t hi = p11 + (p01 >> 32) + (p10 >> 32) + (mid >> 32);
  return {lo, hi};
}

static inline U128 add_u128(U128 a, U128 b) {
  uint64_t lo = a.lo + b.lo;
  return {lo, a.hi + b.hi + (lo < a.lo ? 1ULL : 0ULL)};
}

static inline U128 sub_u128(U128 a, U128 b) {
  uint64_t lo = a.lo - b.lo;
  return {lo, a.hi - b.hi - (a.lo < b.lo ? 1ULL : 0ULL)};
}

static inline bool lt_u128(U128 a, U128 b) {
  return (a.hi != b.hi) ? (a.hi < b.hi) : (a.lo < b.lo);
}

static inline bool le_u128(U128 a, U128 b) {
  return (a.hi != b.hi) ? (a.hi < b.hi) : (a.lo <= b.lo);
}

// Shift right by s in [32, 63]
static inline uint64_t shr_u128_32_63(U128 v, uint32_t s) {
  return (v.lo >> s) | (v.hi << (64u - s));
}

static inline bool check_magic_sample(int64_t x, uint64_t M, uint32_t S, uint32_t D, bool is_signed) {
  if (!is_signed) {
    if (x < 0 || x > 0xFFFFFFFFLL) return true;
    U128 prod = mul_u64(static_cast<uint64_t>(x), M);
    // Check high bits above bit S+63 are zero (prod.hi >> s == 0 since x <= 2^32-1, M < 2^64, S >= 32 -> q < 2^64)
    if ((prod.hi >> S) != 0) return false;
    uint64_t q = shr_u128_32_63(prod, S);
    return q == (static_cast<uint64_t>(x) / D);
  }
  if (x < -0x80000000LL || x > 0x7FFFFFFFLL) return true;
  int64_t expected = x / static_cast<int64_t>(D);
  if (x >= 0) {
    U128 prod = mul_u64(static_cast<uint64_t>(x), M);
    if ((prod.hi >> S) != 0) return false;
    uint64_t q = shr_u128_32_63(prod, S);
    return q == static_cast<uint64_t>(expected);
  }
  uint64_t mag_x = static_cast<uint64_t>(-x);
  U128 mag_t = mul_u64(mag_x, M);
  U128 mask = {(1ULL << S) - 1ULL, 0ULL};
  U128 rounded = add_u128(mag_t, mask);
  if ((rounded.hi >> S) != 0) return false;
  uint64_t mag_q = shr_u128_32_63(rounded, S);
  int64_t q = -static_cast<int64_t>(mag_q) + 1LL;
  return q == expected;
}

__attribute__((noinline)) static uint32_t magic_divisor_impl(uint64_t M, uint32_t S, bool is_signed) {
  if (S < 32u || S > 63u || M <= 1u) return 0u;
  // PR #10027: uint64_t(3074457345618258603 * 6) is 2, not
  // an unbounded product. Share the JS no-wrap bound for all u32 inputs.
  if (M > (is_signed ? 0x100000000ULL : 0x100000001ULL)) return 0u;
  const uint64_t pow_u64 = 1ULL << S;
  const U128 pow{pow_u64, 0ULL};
  const uint64_t base = pow_u64 / M;
  const uint64_t cands[3] = {base, base + 1ULL, base > 0 ? base - 1ULL : 0ULL};

  for (uint32_t ci = 0; ci < 3u; ++ci) {
    const uint64_t Dc = cands[ci];
    if (Dc < 2ULL || Dc > 0x7FFFFFFFULL) continue;
    const U128 prod = mul_u64(M, Dc);
    if (le_u128(prod, pow)) continue;
    const U128 e = sub_u128(prod, pow);
    if (e.hi != 0) continue;  // e >= 2^64 cannot satisfy e * 2^31 <= 2^63
    // #10026: the same all-input error bound as magicDivisor in JS.
    // e=39702 for M=1083612994,S=46,D=64939 exceeds the safe
    // unsigned error: x=4294935581 yields 66138, not 66137.
    // Positive residual requires [0,P); negative magnitude (0,P].
    if (!is_signed) {
      if (!lt_u128(mul_u64(e.lo, 0xFFFFFFFFULL), pow)) continue;
    } else {
      if (!le_u128(mul_u64(e.lo, 0x80000000ULL), pow)) continue;
    }
    const uint32_t D = static_cast<uint32_t>(Dc);
    const int64_t edges[15] = {
      0, 1, 2, 3,
      static_cast<int64_t>(D) - 1, static_cast<int64_t>(D), static_cast<int64_t>(D) + 1,
      2 * static_cast<int64_t>(D) - 1, 2 * static_cast<int64_t>(D),
      0x7FFFFFFFLL, 0x7FFFFFFELL, 12345, 99999, 0x40000000LL, 0x3FFFFFFFLL
    };
    bool ok = true;
    for (uint32_t i = 0; i < 15u && ok; ++i) {
      ok = check_magic_sample(edges[i], M, S, D, is_signed);
      if (ok && is_signed) ok = check_magic_sample(-edges[i], M, S, D, true);
    }
    if (ok) {
      if (is_signed) {
        ok = check_magic_sample(-0x80000000LL, M, S, D, true) &&
             check_magic_sample(-0x7FFFFFFFLL, M, S, D, true);
      } else {
        ok = check_magic_sample(0xFFFFFFFFLL, M, S, D, false) &&
             check_magic_sample(0xFFFFFFFELL, M, S, D, false) &&
             check_magic_sample(0x80000000LL, M, S, D, false) &&
             check_magic_sample(0x80000001LL, M, S, D, false);
      }
    }
    uint64_t seed = 0x2545F491ULL;
    for (uint32_t i = 0; i < 400u && ok; ++i) {
      seed = seed * 6364136223846793005ULL + 1442695040888963407ULL;
      int64_t v = static_cast<int64_t>(seed >> 32);
      if (is_signed) v -= 0x80000000LL;
      ok = check_magic_sample(v, M, S, D, is_signed);
    }
    if (ok) return D;
  }
  return 0u;
}

static bool parse_u64_lit(Str s, uint64_t* out) {
  if (s.n == 0) return false;
  uint64_t v = 0;
  if (s.n >= 2 && s.p[0] == '0' && (s.p[1] == 'x' || s.p[1] == 'X')) {
    if (s.n == 2) return false;
    for (uint32_t i = 2; i < s.n; ++i) {
      char c = s.p[i];
      uint32_t d = is_digit(c) ? static_cast<uint32_t>(c - '0')
                 : (c >= 'a' && c <= 'f') ? 10u + static_cast<uint32_t>(c - 'a')
                 : (c >= 'A' && c <= 'F') ? 10u + static_cast<uint32_t>(c - 'A') : 16u;
      if (d >= 16u || v > (0xFFFFFFFFFFFFFFFFULL - d) / 16ULL) return false;
      v = v * 16ULL + d;
    }
  } else {
    for (uint32_t i = 0; i < s.n; ++i) {
      if (!is_digit(s.p[i])) return false;
      uint32_t d = static_cast<uint32_t>(s.p[i] - '0');
      if (v > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) return false;
      v = v * 10ULL + d;
    }
  }
  *out = v;
  return true;
}

static bool match_div_cast_at(Str s, uint32_t pos, uint32_t* out_end) {
  // /\((?:unsigned\s+)?(?:__int64|__int32|int64_t|int64|uint64_t|uint64|int32_t|int32|uint32_t|uint32|int|unsigned int)\)/
  if (pos >= s.n || s.p[pos] != '(') return false;
  uint32_t p = pos + 1;
  if (p + 9 <= s.n && str_eq({s.p + p, 8}, "unsigned", 8) && is_ws(s.p[p + 8])) {
    p += 8;
    while (p < s.n && is_ws(s.p[p])) ++p;
  }
  uint32_t ts = p;
  while (p < s.n && is_word(s.p[p])) ++p;
  Str ty = {s.p + ts, p - ts};
  if (p >= s.n || s.p[p] != ')') return false;
  static constexpr char kDivTypes[] =
      "__int64\0__int32\0int64_t\0int64\0uint64_t\0uint64\0"
      "int32_t\0int32\0uint32_t\0uint32\0int\0";
  if (!in_nul_list(ty, kDivTypes)) return false;
  *out_end = p + 1;
  return true;
}

static uint32_t strip_for_division(Str e, char* dst, uint32_t cap) {
  uint32_t n = 0;
  for (uint32_t i = 0; i < e.n; ) {
    uint32_t ce = 0;
    if (e.p[i] == '(' && match_div_cast_at(e, i, &ce)) { i = ce; continue; }
    char c = e.p[i];
    if (is_ws(c) || c == '(' || c == ')') { ++i; continue; }
    // Strip integer literal suffixes (ULL/LL/UL/U/L)
    if (is_digit(c)) {
      uint32_t ls = i;
      if (i + 2 < e.n && c == '0' && (e.p[i + 1] == 'x' || e.p[i + 1] == 'X') && is_hex(e.p[i + 2])) {
        i += 2;
        while (i < e.n && is_hex(e.p[i])) ++i;
      } else {
        while (i < e.n && is_digit(e.p[i])) ++i;
      }
      uint32_t le = i;
      uint32_t se = i;
      if (se + 3 <= e.n && ((e.p[se] == 'U' && e.p[se + 1] == 'L' && e.p[se + 2] == 'L') ||
                            (e.p[se] == 'u' && e.p[se + 1] == 'l' && e.p[se + 2] == 'l'))) se += 3;
      else if (se + 2 <= e.n && ((e.p[se] == 'L' && e.p[se + 1] == 'L') || (e.p[se] == 'l' && e.p[se + 1] == 'l') ||
                                 (e.p[se] == 'U' && e.p[se + 1] == 'L') || (e.p[se] == 'u' && e.p[se + 1] == 'l'))) se += 2;
      else if (se < e.n && (e.p[se] == 'U' || e.p[se] == 'u' || e.p[se] == 'L' || e.p[se] == 'l')) se += 1;
      if (se > le && (se == e.n || !is_word(e.p[se]))) i = se;
      else le = i;
      for (uint32_t k = ls; k < le && n < cap; ++k) dst[n++] = e.p[k];
      continue;
    }
    if (n < cap) dst[n++] = c;
    ++i;
  }
  return n;
}

static bool has_cast_of_var(Str expanded, Str var, bool is_signed_cast) {
  for (uint32_t i = 0; i < expanded.n; ++i) {
    if (expanded.p[i] != '(') continue;
    uint32_t p = i + 1;
    bool ok = false;
    if (is_signed_cast) {
      if (p + 8 <= expanded.n && str_eq({expanded.p + p, 8}, "int32_t)", 8)) { p += 8; ok = true; }
      else if (p + 6 <= expanded.n && str_eq({expanded.p + p, 6}, "int32)", 6)) { p += 6; ok = true; }
      else if (p + 4 <= expanded.n && str_eq({expanded.p + p, 4}, "int)", 4)) { p += 4; ok = true; }
    } else {
      if (p + 9 <= expanded.n && str_eq({expanded.p + p, 9}, "uint32_t)", 9)) { p += 9; ok = true; }
      else if (p + 7 <= expanded.n && str_eq({expanded.p + p, 7}, "uint32)", 7)) { p += 7; ok = true; }
      else if (p + 13 <= expanded.n && str_eq({expanded.p + p, 13}, "unsigned int)", 13)) { p += 13; ok = true; }
    }
    if (!ok) continue;
    while (p < expanded.n && is_ws(expanded.p[p])) ++p;
    if (p < expanded.n && expanded.p[p] == '(') { ++p; while (p < expanded.n && is_ws(expanded.p[p])) ++p; }
    if (p + var.n <= expanded.n && str_eq({expanded.p + p, var.n}, var.p, var.n) &&
        (p + var.n == expanded.n || !is_word(expanded.p[p + var.n]))) {
      return true;
    }
  }
  return false;
}

static bool has_int64_cast(Str expanded) {
  for (uint32_t i = 0; i < expanded.n; ++i) {
    if (expanded.p[i] != '(') continue;
    uint32_t p = i + 1;
    while (p < expanded.n && is_ws(expanded.p[p])) ++p;
    uint32_t ts = p;
    while (p < expanded.n && is_word(expanded.p[p])) ++p;
    Str ty = {expanded.p + ts, p - ts};
    while (p < expanded.n && is_ws(expanded.p[p])) ++p;
    if (p < expanded.n && expanded.p[p] == ')' &&
        (str_eq_c(ty, "int64_t") || str_eq_c(ty, "int64") || str_eq_c(ty, "__int64"))) {
      return true;
    }
  }
  return false;
}

static bool has_i32_of_u64_cast(Str expanded) {
  for (uint32_t i = 0; i < expanded.n; ++i) {
    if (expanded.p[i] != '(') continue;
    uint32_t p = i + 1;
    if (p + 4 <= expanded.n && str_eq({expanded.p + p, 4}, "int)", 4)) p += 4;
    else if (p + 8 <= expanded.n && str_eq({expanded.p + p, 8}, "int32_t)", 8)) p += 8;
    else if (p + 6 <= expanded.n && str_eq({expanded.p + p, 6}, "int32)", 6)) p += 6;
    else continue;
    while (p < expanded.n && is_ws(expanded.p[p])) ++p;
    if (p >= expanded.n || expanded.p[p] != '(') continue;
    ++p;
    while (p < expanded.n && is_ws(expanded.p[p])) ++p;
    if (p >= expanded.n || expanded.p[p] != '(') continue;
    ++p;
    if ((p + 17 <= expanded.n && str_eq({expanded.p + p, 17}, "unsigned __int64)", 17)) ||
        (p + 9 <= expanded.n && str_eq({expanded.p + p, 9}, "uint64_t)", 9)) ||
        (p + 7 <= expanded.n && str_eq({expanded.p + p, 7}, "uint64)", 7))) {
      return true;
    }
  }
  return false;
}

static int32_t match_magic_division_impl(Str expanded, char* out_buf, uint32_t out_cap, uint32_t* out_len, uint32_t depth) {
  if (expanded.n == 0 || depth > 2u) return 0;
  if (expanded.n > 1024u) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  char flat_buf[1024];
  uint32_t fn = strip_for_division(expanded, flat_buf, sizeof(flat_buf));
  Str flat{flat_buf, fn};

  // Two-shift collapse: `>>32>>(\d+)`
  int32_t ts = str_find_c(flat, ">>32>>");
  if (ts >= 0 && str_find_c(flat, ">>32>>", static_cast<uint32_t>(ts) + 6) < 0 && has_i32_of_u64_cast(expanded)) {
    // Collapse first `>>\s*32\s*\)\s*>>\s*(\d+)` in expanded
    char col_buf[1024];
    for (uint32_t i = 0; i + 4 < expanded.n; ++i) {
      if (expanded.p[i] == '>' && expanded.p[i + 1] == '>') {
        uint32_t p = i + 2;
        while (p < expanded.n && is_ws(expanded.p[p])) ++p;
        if (p + 2 <= expanded.n && expanded.p[p] == '3' && expanded.p[p + 1] == '2') {
          p += 2;
          while (p < expanded.n && is_ws(expanded.p[p])) ++p;
          if (p < expanded.n && expanded.p[p] == ')') {
            ++p;
            while (p < expanded.n && is_ws(expanded.p[p])) ++p;
            if (p + 2 <= expanded.n && expanded.p[p] == '>' && expanded.p[p + 1] == '>') {
              p += 2;
              while (p < expanded.n && is_ws(expanded.p[p])) ++p;
              uint32_t ks = p;
              while (p < expanded.n && is_digit(expanded.p[p])) ++p;
              if (p > ks) {
                uint64_t k = 0;
                if (parse_u64_lit({expanded.p + ks, p - ks}, &k) && k <= 31ULL) {
                  uint32_t cn = 0;
                  auto push = [&](const char* s, uint32_t l) {
                    for (uint32_t q = 0; q < l && cn < sizeof(col_buf); ++q) col_buf[cn++] = s[q];
                  };
                  push(expanded.p, i);
                  push(">> ", 3);
                  uint32_t sum = 32u + static_cast<uint32_t>(k);
                  char tmp[4];
                  tmp[0] = static_cast<char>('0' + (sum / 10u));
                  tmp[1] = static_cast<char>('0' + (sum % 10u));
                  push(tmp, 2);
                  push(")", 1);
                  push(expanded.p + p, expanded.n - p);
                  if (cn < sizeof(col_buf)) {
                    return match_magic_division_impl({col_buf, cn}, out_buf, out_cap, out_len, depth + 1);
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  // Parse `A*B>>S` + optional (`+A*B>>63` or `-A>>31`)
  int32_t star = str_find(flat, "*", 1);
  if (star <= 0) return 0;
  int32_t shr = str_find_c(flat, ">>", static_cast<uint32_t>(star) + 1);
  if (shr <= star + 1) return 0;

  Str a{flat.p, static_cast<uint32_t>(star)};
  Str b{flat.p + star + 1, static_cast<uint32_t>(shr - star - 1)};
  uint32_t sp = static_cast<uint32_t>(shr) + 2;
  uint32_t ss = sp;
  while (sp < flat.n && is_digit(flat.p[sp])) ++sp;
  if (sp == ss) return 0;
  Str s_str{flat.p + ss, sp - ss};

  bool is_signed = false;
  bool a_is_id = is_ident_start(a.p[0]);
  if (a_is_id) { for (uint32_t k = 1; k < a.n; ++k) if (!is_word(a.p[k])) a_is_id = false; }
  bool b_is_id = is_ident_start(b.p[0]);
  if (b_is_id) { for (uint32_t k = 1; k < b.n; ++k) if (!is_word(b.p[k])) b_is_id = false; }
  if (a_is_id == b_is_id) return 0;

  Str X = a_is_id ? a : b;
  Str Mtxt = a_is_id ? b : a;

  if (sp == flat.n) {
    if (!a_is_id) return 0;  // unsigned form requires ID*LIT>>S
    is_signed = false;
  } else if (flat.p[sp] == '+') {
    // `+a*b>>63`
    Str rest{flat.p + sp + 1, flat.n - sp - 1};
    if (rest.n != a.n + 1 + b.n + 4) return 0;
    if (!str_eq({rest.p, a.n}, a.p, a.n) || rest.p[a.n] != '*' ||
        !str_eq({rest.p + a.n + 1, b.n}, b.p, b.n) ||
        !str_eq({rest.p + a.n + 1 + b.n, 4}, ">>63", 4)) return 0;
    is_signed = true;
  } else if (flat.p[sp] == '-') {
    if (!a_is_id) return 0;
    Str rest{flat.p + sp + 1, flat.n - sp - 1};
    if (rest.n != a.n + 4 || !str_eq({rest.p, a.n}, a.p, a.n) ||
        !str_eq({rest.p + a.n, 4}, ">>31", 4)) return 0;
    is_signed = true;
  } else {
    return 0;
  }

  if (is_signed) {
    if (!has_cast_of_var(expanded, X, true) || !has_int64_cast(expanded)) return 0;
  } else {
    if (!has_cast_of_var(expanded, X, false) || has_cast_of_var(expanded, X, true)) return 0;
  }

  uint64_t M = 0, S = 0;
  if (!parse_u64_lit(Mtxt, &M) || !parse_u64_lit(s_str, &S) || S > 63ULL) return 0;
  uint32_t D = magic_divisor_impl(M, static_cast<uint32_t>(S), is_signed);
  if (D == 0u) return 0;

  // Format `(uint32_t)((int32_t)X / D)` or `(uint32_t)((uint32_t)X / D)`
  const char* pfx = is_signed ? "(uint32_t)((int32_t)" : "(uint32_t)((uint32_t)";
  uint32_t pfx_len = is_signed ? 20u : 21u;
  char dbuf[12];
  uint32_t dlen = 0;
  uint32_t dv = D;
  do { dbuf[dlen++] = static_cast<char>('0' + (dv % 10u)); dv /= 10u; } while (dv);
  uint32_t need = pfx_len + X.n + 3u + dlen + 1u;
  if (need > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
  uint32_t pos = 0;
  __builtin_memcpy(out_buf + pos, pfx, pfx_len); pos += pfx_len;
  __builtin_memcpy(out_buf + pos, X.p, X.n); pos += X.n;
  out_buf[pos++] = ' '; out_buf[pos++] = '/'; out_buf[pos++] = ' ';
  while (dlen > 0) out_buf[pos++] = dbuf[--dlen];
  out_buf[pos++] = ')';
  *out_len = pos;
  return 1;
}

// ============================================================================
// 2. Identifier Count, Write Detection & Substitution
// ============================================================================

__attribute__((noinline)) static uint32_t count_ident_impl(Str code, Str name) {
  if (name.n == 0 || name.n > code.n) return 0u;
  uint32_t count = 0;
  uint32_t pos = 0;
  while (pos + name.n <= code.n) {
    int32_t idx = str_find(code, name.p, name.n, pos);
    if (idx < 0) break;
    uint32_t u = static_cast<uint32_t>(idx);
    bool bef = (u == 0) || !is_word(code.p[u - 1]);
    bool aft = (u + name.n >= code.n) || !is_word(code.p[u + name.n]);
    if (bef && aft) ++count;
    pos = u + name.n;
  }
  return count;
}

__attribute__((noinline)) static bool writes_anywhere_impl(Str code, Str name) {
  if (name.n == 0 || name.n > code.n) return false;
  if (str_find(code, name.p, name.n) < 0) return false;
  if (str_find(code, "=", 1) < 0 && str_find_c(code, "++") < 0 &&
      str_find_c(code, "--") < 0 && str_find(code, "&", 1) < 0) {
    return false;
  }
  uint32_t pos = 0;
  while (pos + name.n <= code.n) {
    int32_t idx = str_find(code, name.p, name.n, pos);
    if (idx < 0) break;
    uint32_t u = static_cast<uint32_t>(idx);
    uint32_t end = u + name.n;
    bool left_word = (u > 0 && is_word(code.p[u - 1]));
    bool right_word = (end < code.n && is_word(code.p[end]));

    if (!left_word && !right_word) {
      // 1. Prefix ++/--
      uint32_t b = u;
      while (b > 0 && is_ws(code.p[b - 1])) --b;
      if (b >= 2 && ((code.p[b - 2] == '+' && code.p[b - 1] == '+') ||
                     (code.p[b - 2] == '-' && code.p[b - 1] == '-'))) return true;
      // 2. Addr-of `&\s*name\b(?!\s*[&=])` (ignoring `&&` pairs on both sides)
      uint32_t amp_run = 0;
      while (b > amp_run && code.p[b - 1 - amp_run] == '&') ++amp_run;
      if ((amp_run & 1u) == 1u) {
        uint32_t f = end;
        while (f < code.n) {
          if (is_ws(code.p[f])) { ++f; continue; }
          if (code.p[f] == '&' && f + 1 < code.n && code.p[f + 1] == '&') { f += 2; continue; }
          break;
        }
        if (f >= code.n || (code.p[f] != '&' && code.p[f] != '=')) return true;
      }
    }

    // 3. LHS assignment or postfix ++/--: (?<![0-9A-Za-z_.>])name\s*(op?=|++|--)
    bool left_member_or_word = (u > 0 && (is_word(code.p[u - 1]) || code.p[u - 1] == '.' || code.p[u - 1] == '>'));
    if (!left_member_or_word && !right_word) {
      uint32_t f = end;
      while (f < code.n && is_ws(code.p[f])) ++f;
      if (f + 1 < code.n && ((code.p[f] == '+' && code.p[f + 1] == '+') ||
                             (code.p[f] == '-' && code.p[f + 1] == '-'))) return true;
      if (f < code.n) {
        char c = code.p[f];
        if (c == '=' && (f + 1 >= code.n || code.p[f + 1] != '=')) return true;
        if ((c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == '&' || c == '|' || c == '^') &&
            f + 1 < code.n && code.p[f + 1] == '=' && (f + 2 >= code.n || code.p[f + 2] != '=')) return true;
        if ((c == '<' || c == '>') && f + 2 < code.n && code.p[f + 1] == c && code.p[f + 2] == '=' &&
            (f + 3 >= code.n || code.p[f + 3] != '=')) return true;
      }
    }
    pos = u + 1;
  }
  return false;
}

// ============================================================================
// 3. Redundant Parenthesis Stripper (`ida-style.js:296-371`)
// ============================================================================

static bool ends_with_kw(Str before, const char* kw) {
  uint32_t kn = 0;
  while (kw[kn] != '\0') ++kn;
  if (before.n < kn) return false;
  if (!str_eq({before.p + before.n - kn, kn}, kw, kn)) return false;
  return before.n == kn || !is_word(before.p[before.n - kn - 1]);
}

// Trimming a newline after a line comment can hide a following delimiter.
static bool has_line_comment(Str s) {
  if (str_find_c(s, "//") < 0) return false;
  for (uint32_t i = 0; i < s.n; ++i) {
    const uint32_t end = literal_or_comment_end(s, i);
    if (end <= i) continue;
    if (s.p[i] == '/' && s.p[i + 1u] == '/') return true;
    i = end - 1u;
  }
  return false;
}

static bool has_top_level_comma(Str inner) {
  int32_t d = 0;
  for (uint32_t i = 0; i < inner.n; ++i) {
    const uint32_t end = literal_or_comment_end(inner, i);
    if (end > i) { i = end - 1u; continue; }
    char c = inner.p[i];
    if (c == '(' || c == '[' || c == '{') ++d;
    else if (c == ')' || c == ']' || c == '}') --d;
    else if (c == ',' && d == 0) return true;
  }
  return false;
}

static bool has_ternary_unsafe_char(Str inner) {
  for (uint32_t i = 0; i < inner.n; ) {
    char c = inner.p[i];
    if (c == '?' || c == ',') return true;
    if ((c == '<' || c == '>' || c == '!' || c == '=') && i + 1 < inner.n && inner.p[i + 1] == '=') {
      i += 2;
      continue;
    }
    if (c == '=') return true;
    ++i;
  }
  return false;
}

static bool is_postfix_after(Str after) {
  if (after.n == 0) return false;
  // An inline raw or masked comment can precede a call, subscript, or
  // another postfix token. Leave the group intact when its suffix is opaque.
  if (after.n >= 2u && after.p[0] == '/' && (after.p[1] == '*' || after.p[1] == '/')) return true;
  if (after.n >= 11u && str_find_c({after.p, 8u}, "__hexlit") == 0 && is_digit(after.p[8])) return true;
  char c = after.p[0];
  if (c == '(' || c == '[' || c == '.') return true;
  if (after.n >= 2 && ((c == '-' && after.p[1] == '>') || (c == '+' && after.p[1] == '+') || (c == '-' && after.p[1] == '-'))) return true;
  return false;
}

static bool is_cast_before(Str before) {
  if (before.n < 3 || before.p[before.n - 1] != ')') return false;
  int32_t open = -1;
  for (int32_t k = static_cast<int32_t>(before.n) - 1; k >= 0; --k) {
    if (before.p[k] == '(') { open = k; break; }
  }
  if (open < 0) return false;
  return is_type_name({before.p + open + 1, before.n - static_cast<uint32_t>(open) - 2}) &&
         match_paren(before, static_cast<uint32_t>(open)) == static_cast<int32_t>(before.n - 1);
}

// REG-IDA-FNPTR-CAST-PARENS: `(hex_ret_gp2_t (*)(uint64_t))v22` names a type that
// is_type_name does not know, and its text looks like two calls. An abstract
// declarator `(*)` cannot occur in an expression, so the group is a cast:
// dropping it printed `__ret_1 = (hex_ret_gp2_t (*)(uint64_t)v22)(a1);`.
static bool is_function_pointer_type(Str s) {
  uint32_t i = 0u;
  while (i < s.n && s.p[i] != '(') ++i;
  if (i == 0u || ++i >= s.n || s.p[i] != '*') return false;
  while (i < s.n && s.p[i] == '*') ++i;
  return i < s.n && s.p[i] == ')';
}

static int32_t drop_redundant_parens_impl(Str code, char* out_buf, uint32_t out_cap, uint32_t* out_len) {
  if (str_find(code, "(", 1) < 0) return 0;
  if (code.n > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
  char* tmp = static_cast<char*>(hex_engine_scratch_alloc(code.n));
  if (!tmp) return -static_cast<int32_t>(HEX_ERR_OOM);

  char* cur_buf = out_buf;
  char* nxt_buf = tmp;
  __builtin_memcpy(cur_buf, code.p, code.n);
  uint32_t cur_len = code.n;
  bool ever_changed = false;

  for (uint32_t guard = 0; guard < 32u; ++guard) {
    Str s{cur_buf, cur_len};
    bool changed = false;
    bool after_comment = false;
    for (uint32_t i = 0; i < s.n; ++i) {
      const uint32_t end = literal_or_comment_end(s, i);
      if (end > i) {
        after_comment = s.p[i] == '/';
        i = end - 1u;
        continue;
      }
      if (is_ws(s.p[i])) continue;
      const bool follows_comment = after_comment;
      after_comment = false;
      if (s.p[i] != '(' || follows_comment) continue;
      int32_t close = match_paren(s, i, true);
      if (close < 0) break;
      Str inner = str_trim({s.p + i + 1, static_cast<uint32_t>(close) - (i + 1)});
      if (inner.n == 0 || is_type_name(inner) || is_function_pointer_type(inner)) continue;

      bool wraps_group = (inner.p[0] == '(' && match_paren(inner, 0, true) == static_cast<int32_t>(inner.n - 1));
      Str before = str_trim_end({s.p, i});
      char prev = before.n > 0 ? before.p[before.n - 1] : '\0';
      Str after = str_trim_start({s.p + close + 1, s.n - static_cast<uint32_t>(close + 1)});

      // #10212 (test_wasm_batch_native, decompile-engine-field): in
      // _objc_msgSend$update:(a1[1]) the colon ends a selector. Its
      // argument list is mandatory even for a single postfix operand.
      if (prev == ':') {
        uint32_t start = before.n;
        while (start && (is_word(before.p[start - 1u]) || before.p[start - 1u] == ':' ||
                         before.p[start - 1u] == '$')) --start;
        if (str_find_c({before.p + start, before.n - start}, "objc_msgSend$") >= 0) continue;
      }

      // Across comments the apparent neighbour can be part of a call or a postfix.
      if ((after.n > 0 && after.p[0] == '/' && literal_or_comment_end(after, 0u) > 0u) ||
          has_line_comment(inner)) continue;

      bool unwrap = false;
      // 1. Delimited by (/, and ,/)
      if ((prev == ',' || prev == '(') && after.n > 0 && (after.p[0] == ',' || after.p[0] == ')') &&
          !has_top_level_comma(inner) && inner.p[0] != '{') {
        unwrap = true;
      }
      // 1b. Whole RHS of assignment `x = (expr);` or `return (expr);`
      if (!unwrap && after.n > 0 && after.p[0] == ';' && !has_top_level_comma(inner) && inner.p[0] != '{') {
        bool rhs_eq = (prev == '=' && !(before.n >= 2 && (before.p[before.n - 2] == '=' || before.p[before.n - 2] == '!' || before.p[before.n - 2] == '<' || before.p[before.n - 2] == '>')));
        if (rhs_eq || ends_with_kw(before, "return")) {
          unwrap = true;
        }
      }
      // 2. Ternary condition `(cmp) ? a : b`
      if (!unwrap && after.n > 0 && after.p[0] == '?' && !has_ternary_unsafe_char(inner)) {
        bool p_ok = (prev == '\0') || prev == '(' || prev == ',' || prev == ':' || prev == '?' ||
                    (prev == '=' && !(before.n >= 2 && (before.p[before.n - 2] == '=' || before.p[before.n - 2] == '!' || before.p[before.n - 2] == '<' || before.p[before.n - 2] == '>'))) ||
                    ends_with_kw(before, "return");
        if (p_ok) unwrap = true;
      }
      // 3. Cast operand `(T)((U)e)`
      if (!unwrap && is_cast_before(before) && is_unary_expr(inner) &&
          inner.p[0] != '-' && inner.p[0] != '+' && !is_postfix_after(after)) {
        unwrap = true;
      }
      // 4. Unary inner
      if (!unwrap) {
        bool atom_i = is_atom(inner);
        bool post_i = !atom_i && is_postfix_expr(inner);
        if (!atom_i && !post_i && !wraps_group && is_unary_expr(inner)) {
          bool prev_in_ops = (prev == '=' || prev == ',' || prev == '(' || prev == '!' || prev == '~' ||
                              prev == '*' || prev == '+' || prev == '-' || prev == '/' || prev == '%' ||
                              prev == '&' || prev == '|' || prev == '^' || prev == '<' || prev == '>' ||
                              prev == '?' || prev == ':' || prev == '[');
          bool prev_ok = (prev == '\0') ||
                         (prev_in_ops && !((prev == '-' || prev == '+') && (inner.p[0] == '-' || inner.p[0] == '+')) &&
                          !(prev == '/' && inner.p[0] == '*') &&
                          !(prev == '&' && !(before.n >= 2 && before.p[before.n - 2] == '&'))) ||
                         ends_with_kw(before, "return");
          if (prev_ok && !is_postfix_after(after)) unwrap = true;
          else continue;
        } else if (atom_i || post_i || wraps_group) {
          // 5. Atom / postfix / double group
          if (atom_i && is_ident_start(inner.p[0]) && after.n > 0 && (after.p[0] == '(' || is_word(after.p[0]))) {
            continue;
          }
          bool ok = false;
          if (prev == '\0') ok = true;
          else if (is_word(prev)) ok = ends_with_kw(before, "return");
          else if (prev == ')') ok = is_cast_before(before);
          else if (prev == ']') ok = false;
          else ok = true;
          if (ok) unwrap = true;
        }
      }

      if (unwrap && i > 0u) {
        char raw_prev = s.p[i - 1u];
        char first_in = inner.p[0];
        if ((is_word(raw_prev) && is_word(first_in)) ||
            (raw_prev == '/' && (first_in == '*' || first_in == '/')) ||
            (raw_prev == '+' && first_in == '+') ||
            (raw_prev == '-' && first_in == '-')) {
          unwrap = false;
        }
      }

      if (unwrap) {
        uint32_t tail_len = s.n - static_cast<uint32_t>(close + 1);
        uint32_t new_len = i + inner.n + tail_len;
        __builtin_memcpy(nxt_buf, s.p, i);
        __builtin_memcpy(nxt_buf + i, inner.p, inner.n);
        __builtin_memcpy(nxt_buf + i + inner.n, s.p + close + 1, tail_len);
        char* sw = cur_buf; cur_buf = nxt_buf; nxt_buf = sw;
        cur_len = new_len;
        changed = true;
        ever_changed = true;
        break;
      }
    }
    if (!changed) break;
  }

  if (!ever_changed) return 0;
  if (cur_buf != out_buf) __builtin_memcpy(out_buf, cur_buf, cur_len);
  *out_len = cur_len;
  return 1;
}

// ============================================================================
// 4. NaN-Safe Negation Simplifier (`ida-style.js:870-907`)
// ============================================================================

static bool inner_has_float_literal_or_type(Str inner) {
  if (str_contains_word(inner, "double") || str_contains_word(inner, "float")) return true;
  for (uint32_t i = 0; i < inner.n; ++i) {
    char c = inner.p[i];
    if (c == '"' || c == '\'') {
      ++i;
      while (i < inner.n && inner.p[i] != c) {
        if (inner.p[i] == '\\' && i + 1 < inner.n) ++i;
        ++i;
      }
      continue;
    }
    if (c == '.') {
      if (i + 1 < inner.n && is_digit(inner.p[i + 1]) && (i == 0 || !is_word(inner.p[i - 1]))) {
        return true;
      }
      if (i > 0 && is_digit(inner.p[i - 1])) {
        uint32_t s = i;
        while (s > 0 && is_word(inner.p[s - 1])) --s;
        if (is_digit(inner.p[s])) return true;
      }
    } else if (is_digit(c) && (i == 0 || !is_word(inner.p[i - 1]))) {
      bool is_hex = (c == '0' && i + 1 < inner.n && (inner.p[i + 1] == 'x' || inner.p[i + 1] == 'X'));
      uint32_t j = i + (is_hex ? 2u : 1u);
      while (j < inner.n && (is_word(inner.p[j]) || inner.p[j] == '.')) {
        char cj = inner.p[j];
        if (cj == '.') return true;
        if ((!is_hex && (cj == 'e' || cj == 'E')) || (is_hex && (cj == 'p' || cj == 'P'))) {
          uint32_t k = j + 1u;
          if (k < inner.n && (inner.p[k] == '+' || inner.p[k] == '-')) ++k;
          if (k < inner.n && is_digit(inner.p[k])) return true;
        }
        ++j;
      }
      i = j - 1u;
    }
  }
  return false;
}

static int32_t simplify_negations_impl(Str code, bool has_float_var, char* out_buf, uint32_t out_cap, uint32_t* out_len) {
  if (has_float_var || str_find_c(code, "!(") < 0) return 0;
  uint32_t buf_cap = out_cap;
  if (code.n > buf_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
  char* tmp = static_cast<char*>(hex_engine_scratch_alloc(buf_cap));
  if (!tmp) return -static_cast<int32_t>(HEX_ERR_OOM);

  char* cur_buf = out_buf;
  char* nxt_buf = tmp;
  __builtin_memcpy(cur_buf, code.p, code.n);
  uint32_t cur_len = code.n;
  bool ever_changed = false;

  for (uint32_t guard = 0; guard < 8u; ++guard) {
    Str s{cur_buf, cur_len};
    bool changed = false;
    for (uint32_t i = 0; i + 1u < s.n; ++i) {
      const uint32_t end = literal_or_comment_end(s, i);
      if (end > i) { i = end - 1u; continue; }
      if (s.p[i] != '!' || s.p[i + 1u] != '(' || (i > 0 && s.p[i - 1] == '!')) continue;
      const int32_t close = match_paren(s, i + 1u, true);
      if (close < 0) continue;
      Str inner{s.p + i + 2, static_cast<uint32_t>(close) - (i + 2)};
      if (str_find_c(inner, "&&") >= 0 || str_find_c(inner, "||") >= 0 || str_find(inner, "?", 1) >= 0) {
        continue;
      }

      uint32_t op_count = 0;
      uint32_t op_k = 0;
      uint32_t op_len = 0;
      const char* inv_op = nullptr;
      bool lower_prec = false;
      int32_t depth = 0;
      for (uint32_t k = 0; k < inner.n; ++k) {
        const char c = inner.p[k];
        const uint32_t span_end = literal_or_comment_end(inner, k);
        if (span_end > k) {
          // Keep comments in their original position relative to operators.
          if (c == '/') { lower_prec = true; break; }
          k = span_end - 1u;
          continue;
        }
        if (c == '(' || c == '[') ++depth;
        else if (c == ')' || c == ']') --depth;
        else if (depth == 0) {
          char nxt = (k + 1 < inner.n) ? inner.p[k + 1] : '\0';
          if (c == ',' || c == '?' || c == ':' || c == '|' || c == '^') {
            lower_prec = true;
            break;
          }
          if (c == '&') {
            if (nxt == '&' || nxt == '=') { lower_prec = true; break; }
            int32_t p = static_cast<int32_t>(k) - 1;
            while (p >= 0 && is_ws(inner.p[p])) --p;
            const bool postfix = p >= 1 && (inner.p[p] == '+' || inner.p[p] == '-') &&
                                 inner.p[p - 1] == inner.p[p];
            if (postfix || (p >= 0 && (is_word(inner.p[p]) || inner.p[p] == ')' || inner.p[p] == ']' || inner.p[p] == '"' || inner.p[p] == '\''))) {
              lower_prec = true;
              break;
            }
          } else if (k + 1 < inner.n && nxt == '=' && (c == '>' || c == '<' || c == '=' || c == '!') &&
              !((c == '<' || c == '>') && k > 0 && inner.p[k - 1] == c)) {
            op_k = k; op_len = 2; ++op_count;
            inv_op = (c == '>') ? "<" : (c == '<') ? ">" : (c == '=') ? "!=" : "==";
            ++k;
          } else if (c == '=' && nxt != '=') {
            lower_prec = true;
            break;
          } else if ((c == '+' || c == '-' || c == '*' || c == '/' || c == '%') && nxt == '=') {
            lower_prec = true;
            break;
          } else if ((c == '<' && nxt == '<') || (c == '>' && nxt == '>')) {
            if (k + 2 < inner.n && inner.p[k + 2] == '=') { lower_prec = true; break; }
            ++k;
          } else if (c == '-' && nxt == '>') {
            ++k;
          } else if (c == '<' || c == '>') {
            op_k = k; op_len = 1; ++op_count;
            inv_op = (c == '>') ? "<=" : ">=";
          }
        }
      }

      if (lower_prec || op_count != 1 || inner_has_float_literal_or_type(inner)) {
        continue;
      }

      Str lhs = str_trim({inner.p, op_k});
      Str rhs = str_trim({inner.p + op_k + op_len, inner.n - (op_k + op_len)});
      uint32_t inv_len = (inv_op[1] != '\0') ? 2u : 1u;

      Str left_t = str_trim_end({s.p, i});
      Str right_t = str_trim_start({s.p + close + 1, s.n - static_cast<uint32_t>(close + 1)});
      bool left_ok = (left_t.n == 0) || left_t.p[left_t.n - 1] == '(' ||
                     (left_t.n >= 2 && ((left_t.p[left_t.n - 2] == '&' && left_t.p[left_t.n - 1] == '&') ||
                                        (left_t.p[left_t.n - 2] == '|' && left_t.p[left_t.n - 1] == '|')));
      bool right_ok = (right_t.n == 0) || right_t.p[0] == ')' ||
                      (right_t.n >= 2 && ((right_t.p[0] == '&' && right_t.p[1] == '&') ||
                                          (right_t.p[0] == '|' && right_t.p[1] == '|')));
      bool need_paren = !(left_ok && right_ok);

      uint32_t tail_len = s.n - static_cast<uint32_t>(close + 1);
      uint32_t new_len = i + (need_paren ? 2u : 0u) + lhs.n + 2u + inv_len + rhs.n + tail_len;
      if (new_len > buf_cap) return -static_cast<int32_t>(HEX_ERR_OOM);

      uint32_t wp = 0;
      __builtin_memcpy(nxt_buf + wp, s.p, i); wp += i;
      if (need_paren) nxt_buf[wp++] = '(';
      __builtin_memcpy(nxt_buf + wp, lhs.p, lhs.n); wp += lhs.n;
      nxt_buf[wp++] = ' ';
      __builtin_memcpy(nxt_buf + wp, inv_op, inv_len); wp += inv_len;
      nxt_buf[wp++] = ' ';
      __builtin_memcpy(nxt_buf + wp, rhs.p, rhs.n); wp += rhs.n;
      if (need_paren) nxt_buf[wp++] = ')';
      __builtin_memcpy(nxt_buf + wp, s.p + close + 1, tail_len); wp += tail_len;

      char* sw = cur_buf; cur_buf = nxt_buf; nxt_buf = sw;
      cur_len = wp;
      changed = true;
      ever_changed = true;
      break;
    }
    if (!changed) break;
  }

  if (!ever_changed) return 0;
  if (cur_buf != out_buf) __builtin_memcpy(out_buf, cur_buf, cur_len);
  *out_len = cur_len;
  return 1;
}


// ============================================================================
// Phase 5: readsMemory, intInfo, sameType, parseAssign, bareCall, mask/unmask,
//          foldConstantTernaries, isIntegerValued, simplifyStatement
// ============================================================================

static bool bytes_eq(const char* a, const char* b, uint32_t n) {
  for (uint32_t i = 0; i < n; ++i) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

static int32_t str_find_char(Str s, char ch, uint32_t from = 0u) {
  for (uint32_t i = from; i < s.n; ++i) {
    if (s.p[i] == ch) return static_cast<int32_t>(i);
  }
  return -1;
}

static bool str_starts_c(Str s, const char* lit) {
  uint32_t n = 0;
  while (lit[n]) ++n;
  return s.n >= n && bytes_eq(s.p, lit, n);
}

static bool is_unary_star_prev(char c) {
  switch (c) {
    case '(': case '{': case '[': case '+': case '-': case '*':
    case '&': case '|': case '^': case '~': case '=': case ',':
    case '!': case '?': case ':':
      return true;
    default:
      return false;
  }
}

__attribute__((noinline)) static bool reads_memory_impl(Str e) {
  for (uint32_t i = 0; i < e.n; ++i) {
    char c = e.p[i];
    if (c == '[') return true;
    if (c == '-' && i + 1 < e.n && e.p[i + 1] == '>') return true;
    if (c == '*') {
      uint32_t j = i + 1;
      while (j < e.n && is_ws(e.p[j])) ++j;
      if (j < e.n && e.p[j] == '(') return true;
      if (j < e.n && is_ident_start(e.p[j])) {
        if (i == 0) return true;
        uint32_t p = i;
        while (p > 0 && is_ws(e.p[p - 1])) --p;
        if (p > 0 && is_unary_star_prev(e.p[p - 1])) return true;
        if (p < i && p >= 6 && str_eq({e.p + p - 6, 6}, "return", 6) &&
            (p == 6 || !is_word(e.p[p - 7]))) {
          return true;
        }
      }
    }
  }
  uint32_t pos = 0;
  while (pos + 8 <= e.n) {
    int32_t idx = str_find_c(e, "global_", pos);
    if (idx < 0) break;
    uint32_t u = static_cast<uint32_t>(idx);
    uint32_t p = u + 7;
    if ((u == 0 || !is_word(e.p[u - 1])) && p < e.n && is_hex(e.p[p])) {
      while (p < e.n && is_hex(e.p[p])) ++p;
      if (p == e.n || !is_word(e.p[p])) {
        uint32_t b = u;
        while (b > 0 && is_ws(e.p[b - 1])) --b;
        while (b > 0 && e.p[b - 1] == '(') --b;
        while (b > 0 && is_ws(e.p[b - 1])) --b;
        if (b == 0 || e.p[b - 1] != '&') return true;
      }
    }
    pos = u + 7;
  }
  return false;
}

struct IntTypeEntry {
  const char* key;
  uint8_t klen;
  uint8_t width;
  uint8_t is_signed;
};

static constexpr IntTypeEntry kIntTypesAll[] = {
  {"uint8", 5, 8, 0}, {"uint8_t", 7, 8, 0},
  {"int8", 4, 8, 1}, {"int8_t", 6, 8, 1},
  {"uint16", 6, 16, 0}, {"uint16_t", 8, 16, 0},
  {"int16", 5, 16, 1}, {"int16_t", 7, 16, 1},
  {"uint32", 6, 32, 0}, {"uint32_t", 8, 32, 0},
  {"int32", 5, 32, 1}, {"int32_t", 7, 32, 1}, {"int", 3, 32, 1},
  {"uint64", 6, 64, 0}, {"uint64_t", 8, 64, 0}, {"uintptr_t", 9, 64, 0}, {"size_t", 6, 64, 0},
  {"int64", 5, 64, 1}, {"int64_t", 7, 64, 1}, {"intptr_t", 8, 64, 1},
  {"uint128", 7, 128, 0}, {"int128", 6, 128, 1},
  {"unsigned __int8", 15, 8, 0}, {"_BYTE", 5, 8, 0}, {"unsigned char", 13, 8, 0},
  {"__int8", 6, 8, 1}, {"signed char", 11, 8, 1}, {"char", 4, 8, 1},
  {"unsigned __int16", 16, 16, 0}, {"_WORD", 5, 16, 0}, {"unsigned short", 14, 16, 0},
  {"__int16", 7, 16, 1}, {"short", 5, 16, 1},
  {"unsigned int", 12, 32, 0}, {"_DWORD", 6, 32, 0}, {"unsigned __int32", 16, 32, 0},
  {"__int32", 7, 32, 1},
  {"unsigned __int64", 16, 64, 0}, {"_QWORD", 6, 64, 0},
  {"unsigned long", 13, 64, 0}, {"unsigned long long", 18, 64, 0},
  {"__int64", 7, 64, 1}, {"long", 4, 64, 1}, {"long long", 9, 64, 1},
  {"unsigned __int128", 17, 128, 0}, {"_OWORD", 6, 128, 0},
  {"__int128", 8, 128, 1},
};

__attribute__((noinline)) static uint32_t int_info_impl(Str raw) {
  char buf[24];
  uint32_t n = 0;
  bool pending_ws = false;
  uint32_t i = 0;
  while (i < raw.n && is_ws(raw.p[i])) ++i;
  for (; i < raw.n; ++i) {
    if (is_ws(raw.p[i])) {
      pending_ws = true;
    } else {
      if (pending_ws && n > 0) {
        if (n >= 20) return 0u;
        buf[n++] = ' ';
      }
      pending_ws = false;
      if (n >= 20) return 0u;
      buf[n++] = raw.p[i];
    }
  }
  if (n == 0 || n > 18) return 0u;
  for (uint32_t k = 0; k < sizeof(kIntTypesAll) / sizeof(kIntTypesAll[0]); ++k) {
    if (kIntTypesAll[k].klen == n && bytes_eq(buf, kIntTypesAll[k].key, n)) {
      return static_cast<uint32_t>(kIntTypesAll[k].width) |
             (kIntTypesAll[k].is_signed ? HEX_IDA_INT_SIGNED : 0u);
    }
  }
  return 0u;
}

static uint32_t norm_type_to_buf(Str raw, char* out, uint32_t cap) {
  uint32_t n = 0;
  bool pending_ws = false;
  uint32_t i = 0;
  while (i < raw.n && is_ws(raw.p[i])) ++i;
  for (; i < raw.n; ++i) {
    char c = raw.p[i];
    if (is_ws(c)) {
      pending_ws = true;
    } else if (c == '*') {
      pending_ws = false;
      if (n > 0) {
        if (n < cap) out[n] = ' ';
        ++n;
      }
      if (n < cap) out[n] = '*';
      ++n;
    } else {
      if (pending_ws && n > 0) {
        if (n < cap) out[n] = ' ';
        ++n;
      }
      pending_ws = false;
      if (n < cap) out[n] = c;
      ++n;
    }
  }
  return n;
}

__attribute__((noinline)) static bool same_type_impl(Str a, Str b) {
  char na[128], nb[128];
  uint32_t la = norm_type_to_buf(a, na, sizeof(na));
  uint32_t lb = norm_type_to_buf(b, nb, sizeof(nb));
  if (la <= sizeof(na) && lb <= sizeof(nb)) {
    if (la == lb && (la == 0 || bytes_eq(na, nb, la))) return true;
  } else if (la == lb && la > sizeof(na)) {
    char* ba = static_cast<char*>(hex_engine_scratch_alloc(la));
    char* bb = static_cast<char*>(hex_engine_scratch_alloc(lb));
    if (ba && bb) {
      norm_type_to_buf(a, ba, la);
      norm_type_to_buf(b, bb, lb);
      if (bytes_eq(ba, bb, la)) return true;
    }
  }
  uint32_t ia = int_info_impl(a);
  uint32_t ib = int_info_impl(b);
  return ia != 0u && ia == ib;
}

struct AssignSplit {
  Str lhs;
  Str rhs;
  uint32_t lhs_off;
  uint32_t rhs_off;
};

__attribute__((noinline)) static bool parse_assign_impl(Str code, AssignSplit* out) {
  if (code.n < 4u || code.p[code.n - 1u] != ';' || !is_ident_start(code.p[0])) return false;
  uint32_t p = 1u;
  while (p < code.n && is_word(code.p[p])) ++p;
  Str lhs{code.p, p};
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 2u > code.n || code.p[p] != '=' || code.p[p + 1u] == '=') return false;
  uint32_t after_eq = p + 1u;
  uint32_t end = code.n - 1u;
  if (after_eq >= end) return false;
  for (uint32_t k = after_eq; k < end; ++k) {
    if (code.p[k] == ';') return false;
  }
  Str rhs = str_trim({code.p + after_eq, end - after_eq});
  out->lhs = lhs;
  out->rhs = rhs;
  out->lhs_off = 0u;
  out->rhs_off = rhs.n > 0 ? static_cast<uint32_t>(rhs.p - code.p) : after_eq;
  return true;
}

__attribute__((noinline)) static bool bare_call_impl(Str e, Str* out) {
  Str s = str_trim(e);
  for (uint32_t guard = 0; guard < 8u && s.n > 0 && s.p[0] == '('; ++guard) {
    int32_t close = match_paren(s, 0u);
    if (close < 0 || !is_type_name({s.p + 1u, static_cast<uint32_t>(close) - 1u})) break;
    s = str_trim({s.p + close + 1u, s.n - static_cast<uint32_t>(close) - 1u});
  }
  if (s.n == 0) return false;

  // REG-IDA-MESSAGE-SEND-IS-CALL
  if (s.p[0] == '[') {
    if (!hex_ida_msg::is_whole_message_send(s.p, s.n)) return false;
    *out = s;
    return true;
  }

  if (is_ident_start(s.p[0])) {
    uint32_t p = 1u;
    while (p < s.n && is_word(s.p[p])) ++p;
    Str name{s.p, p};
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p < s.n && s.p[p] == '(' && !is_keyword(name) && !is_type_word(name)) {
      if (match_paren(s, p) == static_cast<int32_t>(s.n - 1u)) {
        *out = s;
        return true;
      }
      return false;
    }
  }

  if (s.p[0] == '(') {
    int32_t close = match_paren(s, 0u);
    if (close > 0 && static_cast<uint32_t>(close) + 1u < s.n) {
      Str callee = str_trim({s.p + 1u, static_cast<uint32_t>(close) - 1u});
      if (!is_type_name(callee) && !is_func_ptr_type(callee)) {
        Str rest = str_trim_start({s.p + close + 1u, s.n - static_cast<uint32_t>(close) - 1u});
        if (rest.n > 0 && rest.p[0] == '(' &&
            match_paren(rest, 0u) == static_cast<int32_t>(rest.n - 1u)) {
          *out = s;
          return true;
        }
      }
    }
  }
  return false;
}

static bool push_u32_to_buf(char* buf, uint32_t cap, uint32_t& n, uint32_t v) {
  char tmp[10];
  uint32_t k = 0;
  do { tmp[k++] = static_cast<char>('0' + (v % 10u)); v /= 10u; } while (v);
  if (k > cap - n) return false;
  while (k) buf[n++] = tmp[--k];
  return true;
}

__attribute__((noinline)) static int32_t mask_impl(
    Str text,
    char* out_code,
    uint32_t out_code_cap,
    HexIdaSpan* out_lits,
    uint32_t out_lits_cap,
    HexIdaMaskOut* out_meta) {
  bool special = false;
  for (uint32_t i = 0; i < text.n; ++i) {
    char c = text.p[i];
    if (c == '"' || c == '\'' ||
        (c == '/' && i + 1u < text.n && (text.p[i + 1u] == '/' || text.p[i + 1u] == '*'))) {
      special = true;
      break;
    }
  }
  if (!special) {
    if (has_non_ascii_ws(text.p, text.n)) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
    return 0;
  }

  uint32_t cn = 0;
  uint32_t lit_cnt = 0;
  uint32_t cmt_off = 0;
  uint32_t cmt_len = 0;
  bool has_hexlit = str_find_c(text, "__hexlit") >= 0;

  auto emit_lit = [&](uint32_t i, uint32_t j) -> bool {
    if (has_hexlit) {
      for (;;) {
        char probe[32];
        uint32_t plen = 8u;
        __builtin_memcpy(probe, "__hexlit", 8u);
        if (!push_u32_to_buf(probe, 30u, plen, lit_cnt)) break;
        probe[plen++] = '_';
        probe[plen++] = '_';
        probe[plen] = '\0';
        int32_t hit = str_find_c(text, probe);
        if (hit < 0) break;
        if (lit_cnt >= out_lits_cap) return false;
        out_lits[lit_cnt++] = {static_cast<uint32_t>(hit), plen};
      }
    }
    if (lit_cnt >= out_lits_cap) return false;
    uint32_t idx = lit_cnt++;
    out_lits[idx] = {i, j - i};
    if (8u > out_code_cap - cn) return false;
    __builtin_memcpy(out_code + cn, "__hexlit", 8u);
    cn += 8u;
    if (!push_u32_to_buf(out_code, out_code_cap, cn, idx)) return false;
    if (2u > out_code_cap - cn) return false;
    out_code[cn++] = '_';
    out_code[cn++] = '_';
    return true;
  };

  for (uint32_t i = 0; i < text.n; ) {
    char c = text.p[i];
    if (c == '"' || c == '\'') {
      uint32_t j = i + 1u;
      while (j < text.n && text.p[j] != c) j += (text.p[j] == '\\') ? 2u : 1u;
      j = (j < text.n) ? (j + 1u) : text.n;
      if (!emit_lit(i, j)) return -static_cast<int32_t>(HEX_ERR_OOM);
      i = j;
      continue;
    }
    if (c == '/' && i + 1u < text.n && text.p[i + 1u] == '/') {
      Str cm = str_trim({text.p + i, text.n - i});
      cmt_off = cm.n > 0 ? static_cast<uint32_t>(cm.p - text.p) : i;
      cmt_len = cm.n;
      break;
    }
    if (c == '/' && i + 1u < text.n && text.p[i + 1u] == '*') {
      int32_t end = str_find_c(text, "*/", i + 2u);
      uint32_t j = (end < 0) ? text.n : static_cast<uint32_t>(end) + 2u;
      if (!emit_lit(i, j)) return -static_cast<int32_t>(HEX_ERR_OOM);
      i = j;
      continue;
    }
    if (cn >= out_code_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
    out_code[cn++] = c;
    ++i;
  }

  if (has_non_ascii_ws(out_code, cn)) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);

  uint32_t s = 0;
  while (s < cn && is_ws(out_code[s])) ++s;
  uint32_t e = cn;
  while (e > s && is_ws(out_code[e - 1u])) --e;
  uint32_t final_len = e - s;
  if (s > 0 && final_len > 0) __builtin_memmove(out_code, out_code + s, final_len);

  out_meta->code_len = final_len;
  out_meta->lit_count = lit_cnt;
  out_meta->cmt_off = cmt_off;
  out_meta->cmt_len = cmt_len;
  return 1;
}

__attribute__((noinline)) static int32_t unmask_impl(
    Str code,
    const char* lits_buf,
    uint32_t lits_buf_len,
    const HexIdaSpan* lit_spans,
    uint32_t lit_count,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  if (lit_count == 0u || str_find_c(code, "__hexlit") < 0) return 0;
  for (uint32_t k = 0; k < lit_count; ++k) {
    if (lit_spans[k].off > lits_buf_len || lit_spans[k].len > lits_buf_len - lit_spans[k].off) {
      return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
    }
  }
  uint32_t wp = 0;
  bool changed = false;
  for (uint32_t i = 0; i < code.n; ) {
    if (i + 11u <= code.n && bytes_eq(code.p + i, "__hexlit", 8u) && is_digit(code.p[i + 8u])) {
      uint32_t p = i + 8u;
      uint32_t idx = 0;
      bool ovf = false;
      while (p < code.n && is_digit(code.p[p])) {
        uint32_t d = static_cast<uint32_t>(code.p[p++] - '0');
        if (idx > (0xFFFFFFFFu - d) / 10u) ovf = true;
        else idx = idx * 10u + d;
      }
      if (p + 2u <= code.n && code.p[p] == '_' && code.p[p + 1u] == '_') {
        if (!ovf && idx < lit_count) {
          changed = true;
          uint32_t rlen = lit_spans[idx].len;
          if (rlen > out_cap - wp) return -static_cast<int32_t>(HEX_ERR_OOM);
          if (rlen > 0) __builtin_memcpy(out_buf + wp, lits_buf + lit_spans[idx].off, rlen);
          wp += rlen;
          i = p + 2u;
          continue;
        }
      }
    }
    if (wp >= out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
    out_buf[wp++] = code.p[i++];
  }
  if (!changed) return 0;
  *out_len = wp;
  return 1;
}

static bool literal_nonzero_masked(Str lit, uint32_t width_bits) {
  if (lit.n >= 2u && lit.p[0] == '0' && (lit.p[1] == 'x' || lit.p[1] == 'X')) {
    uint32_t digits = lit.n - 2u;
    if (width_bits == 0u) {
      for (uint32_t i = 2u; i < lit.n; ++i) {
        if (lit.p[i] != '0') return true;
      }
      return false;
    }
    uint32_t hex_nibbles = width_bits / 4u;
    uint32_t start = (digits > hex_nibbles) ? (lit.n - hex_nibbles) : 2u;
    for (uint32_t i = start; i < lit.n; ++i) {
      if (lit.p[i] != '0') return true;
    }
    return false;
  }
  if (width_bits == 0u) {
    for (uint32_t i = 0; i < lit.n; ++i) {
      if (lit.p[i] != '0') return true;
    }
    return false;
  }
  uint64_t val = 0;
  for (uint32_t i = 0; i < lit.n; ++i) {
    val = val * 10ULL + static_cast<uint64_t>(lit.p[i] - '0');
  }
  if (width_bits == 32u) return (val & 0xFFFFFFFFULL) != 0ULL;
  return val != 0ULL;
}

__attribute__((noinline)) static int32_t fold_const_ternaries_impl(
    Str code, char* out_buf, uint32_t out_cap, uint32_t* out_len) {
  if (str_find_char(code, '?') < 0) return 0;
  if (code.n > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
  char* tmp = static_cast<char*>(hex_engine_scratch_alloc(out_cap));
  if (!tmp) return -static_cast<int32_t>(HEX_ERR_OOM);

  __builtin_memcpy(out_buf, code.p, code.n);
  char* cur_buf = out_buf;
  char* nxt_buf = tmp;
  uint32_t cur_len = code.n;
  bool any_changed = false;

  for (uint32_t guard = 0; guard < 16u; ++guard) {
    Str s{cur_buf, cur_len};
    bool hit = false;
    for (uint32_t i = 0; i < s.n; ++i) {
      if (s.p[i] != '(') continue;
      int32_t close = match_paren(s, i);
      if (close < 0) break;
      Str inner{s.p + i + 1u, static_cast<uint32_t>(close) - (i + 1u)};
      uint32_t p = 0;
      while (p < inner.n && is_ws(inner.p[p])) ++p;

      uint32_t cast_width = 0u;
      if (p < inner.n && inner.p[p] == '(') {
        int32_t cend = str_find_char(inner, ')', p + 1u);
        if (cend > static_cast<int32_t>(p + 1u)) {
          Str ct{inner.p + p + 1u, static_cast<uint32_t>(cend) - (p + 1u)};
          if (str_eq_c(ct, "unsigned int") || str_eq_c(ct, "uint32_t") || str_eq_c(ct, "uint32") ||
              str_eq_c(ct, "int") || str_eq_c(ct, "int32_t") || str_eq_c(ct, "int32")) {
            cast_width = 32u;
            p = static_cast<uint32_t>(cend) + 1u;
            while (p < inner.n && is_ws(inner.p[p])) ++p;
          } else if (str_eq_c(ct, "uint64") || str_eq_c(ct, "uint64_t") || str_eq_c(ct, "unsigned __int64")) {
            cast_width = 64u;
            p = static_cast<uint32_t>(cend) + 1u;
            while (p < inner.n && is_ws(inner.p[p])) ++p;
          }
        }
      }

      uint32_t ls = p;
      if (p + 2u < inner.n && inner.p[p] == '0' && (inner.p[p + 1u] == 'x' || inner.p[p + 1u] == 'X') &&
          is_hex(inner.p[p + 2u])) {
        p += 2u;
        while (p < inner.n && is_hex(inner.p[p])) ++p;
      } else if (p < inner.n && is_digit(inner.p[p])) {
        while (p < inner.n && is_digit(inner.p[p])) ++p;
      } else {
        continue;
      }
      Str lit{inner.p + ls, p - ls};
      while (p < inner.n && (inner.p[p] == 'u' || inner.p[p] == 'U' || inner.p[p] == 'l' || inner.p[p] == 'L')) ++p;
      while (p < inner.n && is_ws(inner.p[p])) ++p;

      if (p + 2u > inner.n || inner.p[p + 1u] != '=') continue;
      bool is_neq = false;
      if (inner.p[p] == '!') is_neq = true;
      else if (inner.p[p] == '=') is_neq = false;
      else continue;
      p += 2u;
      while (p < inner.n && is_ws(inner.p[p])) ++p;
      if (p >= inner.n || inner.p[p] != '0') continue;
      ++p;
      while (p < inner.n && is_ws(inner.p[p])) ++p;
      if (p >= inner.n || inner.p[p] != '?') continue;
      ++p;

      Str rest{inner.p + p, inner.n - p};
      int32_t depth = 0;
      int32_t nested = 0;
      int32_t colon = -1;
      for (uint32_t k = 0; k < rest.n; ++k) {
        char ch = rest.p[k];
        if (ch == '(' || ch == '[') ++depth;
        else if (ch == ')' || ch == ']') --depth;
        else if (depth == 0) {
          if (ch == '?') ++nested;
          else if (ch == ':') {
            if (nested == 0) { colon = static_cast<int32_t>(k); break; }
            --nested;
          }
        }
      }
      if (colon < 0) continue;

      bool nonzero = literal_nonzero_masked(lit, cast_width);
      Str take = (is_neq == nonzero)
                     ? str_trim({rest.p, static_cast<uint32_t>(colon)})
                     : str_trim({rest.p + colon + 1u, rest.n - static_cast<uint32_t>(colon) - 1u});
      uint32_t tail_off = static_cast<uint32_t>(close) + 1u;
      uint32_t tail_len = s.n - tail_off;
      uint32_t new_len = i + 1u + take.n + 1u + tail_len;
      if (new_len > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
      if (i > 0) __builtin_memcpy(nxt_buf, s.p, i);
      nxt_buf[i] = '(';
      if (take.n > 0) __builtin_memcpy(nxt_buf + i + 1u, take.p, take.n);
      nxt_buf[i + 1u + take.n] = ')';
      if (tail_len > 0) __builtin_memcpy(nxt_buf + i + 2u + take.n, s.p + tail_off, tail_len);

      char* sw = cur_buf; cur_buf = nxt_buf; nxt_buf = sw;
      cur_len = new_len;
      hit = true;
      any_changed = true;
      break;
    }
    if (!hit) break;
  }

  if (!any_changed) return 0;
  if (cur_buf != out_buf) __builtin_memcpy(out_buf, cur_buf, cur_len);
  *out_len = cur_len;
  return 1;
}

static constexpr char kIntRetFuncsBlob[] =
  "printf\0fprintf\0sprintf\0snprintf\0puts\0putchar\0fputs\0strcmp\0strncmp\0memcmp\0"
  "atoi\0close\0unlink\0rmdir\0chdir\0dup\0dup2\0kill\0raise\0fork\0getpid\0getppid\0"
  "getuid\0geteuid\0getgid\0getegid\0pthread_mutex_lock\0pthread_mutex_unlock\0"
  "pthread_join\0pthread_create\0pthread_mutex_init\0pthread_mutex_destroy\0"
  "sem_wait\0sem_post\0fclose\0fflush\0fseek\0remove\0rename\0";

static bool is_int_ret_func(Str name) {
  return in_nul_list(name, kIntRetFuncsBlob);
}

static bool is_c_int_literal(Str s) {
  if (s.n == 0) return false;
  uint32_t i = 0;
  if (s.n >= 2u && s.p[0] == '0' && (s.p[1] == 'x' || s.p[1] == 'X')) {
    i = 2u;
    if (i >= s.n || !is_hex(s.p[i])) return false;
    while (i < s.n && is_hex(s.p[i])) ++i;
  } else {
    if (!is_digit(s.p[0])) return false;
    i = 1u;
    while (i < s.n && is_digit(s.p[i])) ++i;
  }
  if (i < s.n && (s.p[i] == 'u' || s.p[i] == 'U')) ++i;
  uint32_t l_cnt = 0;
  while (i < s.n && l_cnt < 2u && (s.p[i] == 'l' || s.p[i] == 'L')) { ++i; ++l_cnt; }
  return i == s.n;
}

static bool is_intptr_type(Str t) {
  Str tr = str_trim(t);
  return str_eq_c(tr, "uintptr_t") || str_eq_c(tr, "intptr_t");
}

static bool is_ident_only(Str s) {
  if (s.n == 0 || !is_ident_start(s.p[0])) return false;
  for (uint32_t i = 1u; i < s.n; ++i) if (!is_word(s.p[i])) return false;
  return true;
}

static uint32_t lookup_var_int_info(const HexIdaSimplifyCtx* ctx, Str name, bool* found) {
  *found = false;
  if (!ctx || !ctx->vars || !ctx->names_buf) return 0u;
  for (uint32_t i = 0; i < ctx->var_count; ++i) {
    const HexIdaVarInfo& v = ctx->vars[i];
    if (v.name_len == name.n && v.name_off <= ctx->names_buf_len &&
        v.name_len <= ctx->names_buf_len - v.name_off &&
        bytes_eq(ctx->names_buf + v.name_off, name.p, name.n)) {
      *found = true;
      if (v.flags & HEX_IDA_VAR_IS_INT) {
        return static_cast<uint32_t>(v.width) |
               ((v.flags & HEX_IDA_VAR_IS_SIGNED) ? HEX_IDA_INT_SIGNED : 0u);
      }
      return 0u;
    }
  }
  return 0u;
}

static bool is_int_ptr_deref_prefix(Str t) {
  if (t.n < 6u || t.p[0] != '*') return false;
  uint32_t p = 1u;
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p >= t.n || t.p[p] != '(') return false;
  ++p;
  while (p < t.n && is_ws(t.p[p])) ++p;
  uint32_t ts = p;
  while (p < t.n && is_word(t.p[p])) ++p;
  Str ty{t.p + ts, p - ts};
  bool ok = false;
  if (str_eq_c(ty, "_BYTE")) {
    ok = true;
  } else if (ty.n >= 5u && ty.p[0] == '_' && str_eq({ty.p + ty.n - 4u, 4u}, "WORD", 4u)) {
    ok = true;
    for (uint32_t k = 1u; k + 4u < ty.n; ++k) {
      if (!(ty.p[k] >= 'A' && ty.p[k] <= 'Z')) { ok = false; break; }
    }
  } else {
    uint32_t k = (ty.n > 0 && ty.p[0] == 'u') ? 1u : 0u;
    if (k + 3u < ty.n && str_eq({ty.p + k, 3u}, "int", 3u)) {
      Str rest{ty.p + k + 3u, ty.n - (k + 3u)};
      if (rest.n >= 2u && rest.p[rest.n - 2u] == '_' && rest.p[rest.n - 1u] == 't') rest.n -= 2u;
      ok = str_eq_c(rest, "8") || str_eq_c(rest, "16") || str_eq_c(rest, "32") ||
           str_eq_c(rest, "64") || str_eq_c(rest, "128");
    }
  }
  if (!ok) return false;
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p >= t.n || t.p[p] != '*') return false;
  ++p;
  while (p < t.n && is_ws(t.p[p])) ++p;
  return p < t.n && t.p[p] == ')';
}

__attribute__((noinline)) static bool is_integer_valued_impl(Str e, const HexIdaSimplifyCtx* ctx) {
  Str t = str_trim(e);
  if (t.n == 0) return false;
  if (is_c_int_literal(t)) return true;
  if (is_ident_only(t)) {
    bool found = false;
    return lookup_var_int_info(ctx, t, &found) != 0u;
  }
  if (t.p[0] == '(') {
    uint32_t p = 1u;
    while (p < t.n && t.p[p] != '(' && t.p[p] != ')') ++p;
    if (p < t.n && t.p[p] == ')' && p > 1u) {
      Str ct{t.p + 1u, p - 1u};
      if (int_info_impl(ct) != 0u && !is_intptr_type(ct)) return true;
    }
  }
  if (is_int_ptr_deref_prefix(t)) return true;
  if (t.p[0] == '(' && match_paren(t, 0u, true) == static_cast<int32_t>(t.n - 1u)) {
    if (inner_has_float_literal_or_type(t)) return false;
    auto next_non_cast = [&](uint32_t pos) -> uint32_t {
      while (pos < t.n) {
        if (is_ws(t.p[pos])) { ++pos; continue; }
        if (t.p[pos] == '(') {
          uint32_t j = pos + 1u;
          while (j < t.n && t.p[j] != '(' && t.p[j] != ')') ++j;
          if (j < t.n && t.p[j] == ')' && is_type_name({t.p + pos + 1u, j - (pos + 1u)})) {
            pos = j + 1u;
            continue;
          }
        }
        break;
      }
      return pos;
    };
    bool prev_is_word = false;
    bool after_int_cast = false;
    for (uint32_t i = 0; i < t.n; ) {
      if (t.p[i] == '(') {
        uint32_t j = i + 1u;
        while (j < t.n && t.p[j] != '(' && t.p[j] != ')') ++j;
        if (j < t.n && t.p[j] == ')' && is_type_name({t.p + i + 1u, j - (i + 1u)})) {
          Str ct{t.p + i + 1u, j - (i + 1u)};
          if (int_info_impl(ct) == 0u) return false;
          after_int_cast = true;
          prev_is_word = false;
          i = j + 1u;
          continue;
        }
      }
      if (t.p[i] == '&') {
        uint32_t k = next_non_cast(i + 1u);
        if (k < t.n && is_ident_start(t.p[k])) return false;
        after_int_cast = false;
        prev_is_word = false;
        ++i;
        continue;
      }
      if (is_ident_start(t.p[i]) && !prev_is_word) {
        uint32_t j = i + 1u;
        while (j < t.n && is_word(t.p[j])) ++j;
        Str ident{t.p + i, j - i};
        uint32_t k = next_non_cast(j);
        if (k < t.n && t.p[k] == '(') return false;
        if (!after_int_cast && !str_eq_c(ident, "sizeof")) {
          bool f = false;
          uint32_t ii = lookup_var_int_info(ctx, ident, &f);
          if (!f || ii == 0u) return false;
        }
        after_int_cast = false;
        prev_is_word = true;
        i = j;
        continue;
      }
      if (!is_ws(t.p[i])) after_int_cast = false;
      prev_is_word = is_word(t.p[i]);
      ++i;
    }
    return true;
  }
  if (t.n >= 6u && t.p[0] == 'v') {
    uint32_t i = 1u;
    while (i < t.n && t.p[i] >= 'a' && t.p[i] <= 'z') ++i;
    if (i >= 2u && i + 3u < t.n && t.p[i] == '_' && (t.p[i + 1u] == 'u' || t.p[i + 1u] == 's') &&
        is_digit(t.p[i + 2u])) {
      i += 2u;
      while (i < t.n && is_digit(t.p[i])) ++i;
      if (i < t.n && t.p[i] == '(') return true;
    }
  }
  return false;
}

__attribute__((noinline)) static int32_t simplify_statement_impl(
    Str code,
    const HexIdaSimplifyCtx* ctx,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  auto emit_if_changed = [&](const char* src, uint32_t slen) -> int32_t {
    if (slen == code.n && (slen == 0 || bytes_eq(src, code.p, slen))) return 0;
    if (slen > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
    if (src != out_buf && slen > 0) __builtin_memcpy(out_buf, src, slen);
    *out_len = slen;
    return 1;
  };

  if (has_line_comment(code)) return 0;
  AssignSplit asg{};
  if (parse_assign_impl(code, &asg)) {
    bool found = false;
    uint32_t lhs_ii = lookup_var_int_info(ctx, asg.lhs, &found);
    if (found) {
      Str rhs = asg.rhs;
      if (lhs_ii != 0u && rhs.n > 2u && rhs.p[0] == '(') {
        uint32_t p = 1u;
        while (p < rhs.n && rhs.p[p] != '(' && rhs.p[p] != ')') ++p;
        if (p < rhs.n && rhs.p[p] == ')' && p > 1u) {
          Str ct{rhs.p + 1u, p - 1u};
          uint32_t ct_ii = int_info_impl(ct);
          if (ct_ii == lhs_ii && !is_intptr_type(ct)) {
            Str rest = str_trim({rhs.p + p + 1u, rhs.n - (p + 1u)});
            Str unwrapped = rest;
            if (rest.n >= 2u && rest.p[0] == '(' && match_paren(rest, 0u, true) == static_cast<int32_t>(rest.n - 1u)) {
              Str inner = str_trim({rest.p + 1u, rest.n - 2u});
              if (!has_top_level_comma(inner)) unwrapped = inner;
            }
            bool is_known_int_call = false;
            if (rest.n > 2u && is_ident_start(rest.p[0])) {
              uint32_t k = 1u;
              while (k < rest.n && is_word(rest.p[k])) ++k;
              Str fn{rest.p, k};
              while (k < rest.n && is_ws(rest.p[k])) ++k;
              if (k < rest.n && rest.p[k] == '(' && is_int_ret_func(fn) &&
                  match_paren(rest, k, true) == static_cast<int32_t>(rest.n - 1u)) {
                is_known_int_call = true;
              }
            }
            if ((is_unary_expr(rest) && is_integer_valued_impl(rest, ctx)) || is_known_int_call) {
              rhs = unwrapped;
            }
          }
        }
      }

      if (lhs_ii != 0u && rhs.n > asg.lhs.n &&
          bytes_eq(rhs.p, asg.lhs.p, asg.lhs.n) && !is_word(rhs.p[asg.lhs.n])) {
        uint32_t p = asg.lhs.n;
        while (p < rhs.n && is_ws(rhs.p[p])) ++p;
        Str op{nullptr, 0};
        if (p + 2u <= rhs.n && ((rhs.p[p] == '<' && rhs.p[p + 1u] == '<') ||
                                (rhs.p[p] == '>' && rhs.p[p + 1u] == '>'))) {
          op = {rhs.p + p, 2u};
          p += 2u;
        } else if (p < rhs.n && (rhs.p[p] == '-' || rhs.p[p] == '+' || rhs.p[p] == '*' ||
                                 rhs.p[p] == '&' || rhs.p[p] == '|' || rhs.p[p] == '^')) {
          char c0 = rhs.p[p];
          char c1 = (p + 1u < rhs.n) ? rhs.p[p + 1u] : '\0';
          if (c1 != '=' && !(c0 == '&' && c1 == '&') && !(c0 == '|' && c1 == '|') &&
              !(c0 == '+' && c1 == '+') && !(c0 == '-' && c1 == '-') &&
              !(c0 == '-' && c1 == '>')) {
            op = {rhs.p + p, 1u};
            ++p;
          }
        }
        if (op.n > 0) {
          Str e = str_trim({rhs.p + p, rhs.n - p});
          if (e.n > 0 && is_unary_expr(e) && str_find_char(e, '?') < 0 && str_find_char(e, ':') < 0) {
            if (e.n == 1u && e.p[0] == '1' && op.n == 1u && (op.p[0] == '+' || op.p[0] == '-')) {
              uint32_t need = 2u + asg.lhs.n + 1u;
              if (need > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
              out_buf[0] = op.p[0]; out_buf[1] = op.p[0];
              __builtin_memcpy(out_buf + 2u, asg.lhs.p, asg.lhs.n);
              out_buf[2u + asg.lhs.n] = ';';
              return emit_if_changed(out_buf, need);
            }
            uint32_t need = asg.lhs.n + 1u + op.n + 2u + e.n + 1u;
            if (need > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
            uint32_t wp = 0;
            __builtin_memcpy(out_buf + wp, asg.lhs.p, asg.lhs.n); wp += asg.lhs.n;
            out_buf[wp++] = ' ';
            __builtin_memcpy(out_buf + wp, op.p, op.n); wp += op.n;
            out_buf[wp++] = '='; out_buf[wp++] = ' ';
            __builtin_memcpy(out_buf + wp, e.p, e.n); wp += e.n;
            out_buf[wp++] = ';';
            return emit_if_changed(out_buf, wp);
          }
        }
      }

      if (lhs_ii != 0u && rhs.n > asg.lhs.n &&
          bytes_eq(rhs.p + rhs.n - asg.lhs.n, asg.lhs.p, asg.lhs.n) &&
          !is_word(rhs.p[rhs.n - asg.lhs.n - 1u])) {
        uint32_t p = rhs.n - asg.lhs.n;
        while (p > 0 && is_ws(rhs.p[p - 1u])) --p;
        if (p > 0 && (rhs.p[p - 1u] == '+' || rhs.p[p - 1u] == '*' || rhs.p[p - 1u] == '&' ||
                      rhs.p[p - 1u] == '|' || rhs.p[p - 1u] == '^')) {
          char op = rhs.p[p - 1u];
          Str e = str_trim({rhs.p, p - 1u});
          if (e.n > 0 && is_unary_expr(e) && is_pure_expr(e) &&
              str_find_char(e, '[') < 0 && str_find_char(e, '?') < 0 && str_find_char(e, ':') < 0 &&
              str_find_c(e, "->") < 0) {
            bool has_star_paren = false;
            for (uint32_t k = 0; k < e.n; ++k) {
              if (e.p[k] == '*') {
                uint32_t q = k + 1u;
                while (q < e.n && is_ws(e.p[q])) ++q;
                if (q < e.n && e.p[q] == '(') { has_star_paren = true; break; }
              }
            }
            if (!has_star_paren) {
              if (e.n == 1u && e.p[0] == '1' && op == '+') {
                uint32_t need = 2u + asg.lhs.n + 1u;
                if (need > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
                out_buf[0] = '+'; out_buf[1] = '+';
                __builtin_memcpy(out_buf + 2u, asg.lhs.p, asg.lhs.n);
                out_buf[2u + asg.lhs.n] = ';';
                return emit_if_changed(out_buf, need);
              }
              uint32_t need = asg.lhs.n + 4u + e.n + 1u;
              if (need > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
              uint32_t wp = 0;
              __builtin_memcpy(out_buf + wp, asg.lhs.p, asg.lhs.n); wp += asg.lhs.n;
              out_buf[wp++] = ' '; out_buf[wp++] = op; out_buf[wp++] = '='; out_buf[wp++] = ' ';
              __builtin_memcpy(out_buf + wp, e.p, e.n); wp += e.n;
              out_buf[wp++] = ';';
              return emit_if_changed(out_buf, wp);
            }
          }
        }
      }

      uint32_t need = asg.lhs.n + 3u + rhs.n + 1u;
      if (need > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
      uint32_t wp = 0;
      __builtin_memcpy(out_buf + wp, asg.lhs.p, asg.lhs.n); wp += asg.lhs.n;
      out_buf[wp++] = ' '; out_buf[wp++] = '='; out_buf[wp++] = ' ';
      if (rhs.n > 0) __builtin_memcpy(out_buf + wp, rhs.p, rhs.n);
      wp += rhs.n;
      out_buf[wp++] = ';';
      return emit_if_changed(out_buf, wp);
    }
  }

  const bool has_ret = ctx && (ctx->ret_int_info != 0u || (ctx->flags & HEX_IDA_SIMPLIFY_HAS_RET) != 0u);
  if (has_ret && code.n >= 9u && code.p[code.n - 1u] == ';') {
    uint32_t p = 0;
    uint32_t prefix_len = 0;
    if (str_starts_c(code, "case") && code.n > 4u && is_ws(code.p[4u])) {
      int32_t col = str_find_char(code, ':', 5u);
      if (col > 5) {
        p = static_cast<uint32_t>(col) + 1u;
        while (p < code.n && is_ws(code.p[p])) ++p;
        prefix_len = p;
      }
    } else if (str_starts_c(code, "default")) {
      uint32_t q = 7u;
      while (q < code.n && is_ws(code.p[q])) ++q;
      if (q < code.n && code.p[q] == ':') {
        p = q + 1u;
        while (p < code.n && is_ws(code.p[p])) ++p;
        prefix_len = p;
      }
    }
    Str tail{code.p + p, code.n - p};
    if (tail.n >= 9u && str_starts_c(tail, "return") && is_ws(tail.p[6u])) {
      uint32_t q = 6u;
      while (q < tail.n - 1u && is_ws(tail.p[q])) ++q;
      if (q < tail.n - 1u) {
        Str e = str_trim({tail.p + q, (tail.n - 1u) - q});
        if (e.n > 2u && e.p[0] == '(') {
          uint32_t c = 1u;
          while (c < e.n && e.p[c] != '(' && e.p[c] != ')') ++c;
          if (c < e.n && e.p[c] == ')' && c > 1u) {
            Str ct{e.p + 1u, c - 1u};
            if (ctx->ret_int_info != 0u && int_info_impl(ct) == ctx->ret_int_info && !is_intptr_type(ct)) {
              Str rest = str_trim({e.p + c + 1u, e.n - (c + 1u)});
              if (is_unary_expr(rest) && is_integer_valued_impl(rest, ctx)) {
                e = rest;
              }
            }
          }
        }
        if (e.n >= 2u && e.p[0] == '(' && match_paren(e, 0u, true) == static_cast<int32_t>(e.n - 1u)) {
          e = str_trim({e.p + 1u, e.n - 2u});
        }
        char neg_buf[16];
        if (ctx->ret_int_info == (32u | HEX_IDA_INT_SIGNED) && is_c_int_literal(e)) {
          Str num_part = e;
          while (num_part.n > 0 && (num_part.p[num_part.n - 1u] == 'u' || num_part.p[num_part.n - 1u] == 'U' ||
                                    num_part.p[num_part.n - 1u] == 'l' || num_part.p[num_part.n - 1u] == 'L')) {
            --num_part.n;
          }
          uint64_t val = 0;
          if (parse_u64_lit(num_part, &val) && val >= 0x80000000ULL && val <= 0xFFFFFFFFULL) {
            uint64_t mag = 0x100000000ULL - val;
            neg_buf[0] = '-';
            uint32_t nl = 1u;
            push_u32_to_buf(neg_buf, sizeof(neg_buf), nl, static_cast<uint32_t>(mag));
            e = {neg_buf, nl};
          }
        }
        uint32_t need = prefix_len + 7u + e.n + 1u;
        if (need > out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
        uint32_t wp = 0;
        if (prefix_len > 0) { __builtin_memcpy(out_buf + wp, code.p, prefix_len); wp += prefix_len; }
        __builtin_memcpy(out_buf + wp, "return ", 7u); wp += 7u;
        if (e.n > 0) { __builtin_memcpy(out_buf + wp, e.p, e.n); wp += e.n; }
        out_buf[wp++] = ';';
        return emit_if_changed(out_buf, wp);
      }
    }
  }
  return 0;
}

}  // namespace hex_ida

// ============================================================================
// Exported C ABI Entrypoints
// ============================================================================

extern "C" {

HEX_WASM_EXPORT("hex_ida_magic_divisor")
uint32_t hex_ida_magic_divisor(uint64_t magic_m, uint32_t shift_s, uint32_t is_unsigned) {
  return hex_ida::magic_divisor_impl(magic_m, shift_s, is_unsigned == 0u);
}

HEX_WASM_EXPORT("hex_ida_match_magic_division")
int32_t hex_ida_match_magic_division(
    const char* expr,
    uint32_t expr_len,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  if ((!expr && expr_len > 0) || !out_buf || !out_len) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  *out_len = 0;
  return hex_ida::match_magic_division_impl({expr ? expr : "", expr_len}, out_buf, out_cap, out_len, 0u);
}

HEX_WASM_EXPORT("hex_ida_classify_expr")
uint32_t hex_ida_classify_expr(const char* expr, uint32_t expr_len, uint32_t query_mask) {
  if (!expr && expr_len > 0) return 0u;
  hex_ida::Str s{expr ? expr : "", expr_len};
  uint32_t out = 0u;
  if ((query_mask & HEX_IDA_EXPR_IS_TYPE_NAME) && hex_ida::is_type_name(s)) out |= HEX_IDA_EXPR_IS_TYPE_NAME;
  if ((query_mask & HEX_IDA_EXPR_IS_FUNC_PTR_TYPE) && hex_ida::is_func_ptr_type(s)) out |= HEX_IDA_EXPR_IS_FUNC_PTR_TYPE;
  if ((query_mask & HEX_IDA_EXPR_HAS_INDIRECT_CALL) && hex_ida::has_indirect_call(s)) out |= HEX_IDA_EXPR_HAS_INDIRECT_CALL;
  if ((query_mask & HEX_IDA_EXPR_IS_PURE) && hex_ida::is_pure_expr(s)) out |= HEX_IDA_EXPR_IS_PURE;
  if ((query_mask & HEX_IDA_EXPR_IS_ATOM) && hex_ida::is_atom(s)) out |= HEX_IDA_EXPR_IS_ATOM;
  if ((query_mask & HEX_IDA_EXPR_IS_POSTFIX) && hex_ida::is_postfix_expr(s)) out |= HEX_IDA_EXPR_IS_POSTFIX;
  if ((query_mask & HEX_IDA_EXPR_IS_UNARY) && hex_ida::is_unary_expr(s)) out |= HEX_IDA_EXPR_IS_UNARY;
  if ((query_mask & HEX_IDA_EXPR_IS_PTR_NARROW_GUARD) && hex_ida::is_ptr_narrow_guard(s)) out |= HEX_IDA_EXPR_IS_PTR_NARROW_GUARD;
  if ((query_mask & HEX_IDA_EXPR_READS_MEMORY) && hex_ida::reads_memory_impl(s)) out |= HEX_IDA_EXPR_READS_MEMORY;
  return out;
}

HEX_WASM_EXPORT("hex_ida_count_ident")
uint32_t hex_ida_count_ident(const char* code, uint32_t code_len, const char* name, uint32_t name_len) {
  if ((!code && code_len > 0) || (!name && name_len > 0)) return 0u;
  return hex_ida::count_ident_impl({code ? code : "", code_len}, {name ? name : "", name_len});
}

HEX_WASM_EXPORT("hex_ida_writes_anywhere")
uint32_t hex_ida_writes_anywhere(const char* code, uint32_t code_len, const char* name, uint32_t name_len) {
  if ((!code && code_len > 0) || (!name && name_len > 0)) return 0u;
  return hex_ida::writes_anywhere_impl({code ? code : "", code_len}, {name ? name : "", name_len}) ? 1u : 0u;
}

HEX_WASM_EXPORT("hex_ida_subst_ident")
int32_t hex_ida_subst_ident(
    const char* code,
    uint32_t code_len,
    const char* pairs_buf,
    uint32_t pairs_buf_len,
    const struct HexIdaSubstPair* pairs,
    uint32_t pair_count,
    uint32_t flags,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  using namespace hex_ida;
  if ((!code && code_len > 0) || !out_buf || !out_len) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  *out_len = 0;
  if (code_len == 0 || pair_count == 0) return 0;
  if (!pairs || (!pairs_buf && pairs_buf_len > 0)) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);

  for (uint32_t p = 0; p < pair_count; ++p) {
    if (pairs[p].from_off > pairs_buf_len || pairs[p].from_len > pairs_buf_len - pairs[p].from_off ||
        pairs[p].to_off > pairs_buf_len || pairs[p].to_len > pairs_buf_len - pairs[p].to_off) {
      return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
    }
  }

  const bool skip_member = (flags & HEX_IDA_SUBST_SKIP_MEMBER) != 0;
  bool changed = false;
  uint32_t wp = 0;
  uint32_t i = 0;

  bool member_next = false;
  while (i < code_len) {
    const uint32_t end = literal_or_comment_end({code, code_len}, i);
    if (end > i) {
      const uint32_t span = end - i;
      if (span > out_cap - wp) return -static_cast<int32_t>(HEX_ERR_OOM);
      __builtin_memcpy(out_buf + wp, code + i, span);
      if (code[i] != '/') member_next = false;
      wp += span;
      i = end;
      continue;
    }
    if (is_ident_start(code[i]) && (i == 0 || !is_word(code[i - 1]))) {
      uint32_t s = i;
      while (i < code_len && is_word(code[i])) ++i;
      Str tok{code + s, i - s};
      const bool is_member = skip_member && member_next;
      member_next = false;
      Str repl = tok;
      if (!is_member) {
        for (uint32_t p = 0; p < pair_count; ++p) {
          if (pairs[p].from_len == tok.n && str_eq(tok, pairs_buf + pairs[p].from_off, pairs[p].from_len)) {
            repl = {pairs_buf + pairs[p].to_off, pairs[p].to_len};
            changed = true;
            break;
          }
        }
      }
      if (repl.n > out_cap - wp) return -static_cast<int32_t>(HEX_ERR_OOM);
      if (repl.n > 0) __builtin_memcpy(out_buf + wp, repl.p, repl.n);
      wp += repl.n;
      continue;
    }
    if (wp >= out_cap) return -static_cast<int32_t>(HEX_ERR_OOM);
    if (!is_ws(code[i])) member_next = code[i] == '.' || (code[i] == '>' && i > 0 && code[i - 1u] == '-');
    out_buf[wp++] = code[i++];
  }

  if (!changed) return 0;
  *out_len = wp;
  return 1;
}

HEX_WASM_EXPORT("hex_ida_drop_redundant_parens")
int32_t hex_ida_drop_redundant_parens(
    const char* code,
    uint32_t code_len,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  if ((!code && code_len > 0) || !out_buf || !out_len) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  *out_len = 0;
  return hex_ida::drop_redundant_parens_impl({code ? code : "", code_len}, out_buf, out_cap, out_len);
}

HEX_WASM_EXPORT("hex_ida_simplify_negations")
int32_t hex_ida_simplify_negations(
    const char* code,
    uint32_t code_len,
    uint32_t has_float_var,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  if ((!code && code_len > 0) || !out_buf || !out_len) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  *out_len = 0;
  return hex_ida::simplify_negations_impl({code ? code : "", code_len}, has_float_var != 0u, out_buf, out_cap, out_len);
}


HEX_WASM_EXPORT("hex_ida_int_info")
uint32_t hex_ida_int_info(const char* type, uint32_t type_len) {
  if (!type && type_len > 0) return 0u;
  return hex_ida::int_info_impl({type ? type : "", type_len});
}

HEX_WASM_EXPORT("hex_ida_same_type")
uint32_t hex_ida_same_type(const char* a, uint32_t a_len, const char* b, uint32_t b_len) {
  if ((!a && a_len > 0) || (!b && b_len > 0)) return 0u;
  return hex_ida::same_type_impl({a ? a : "", a_len}, {b ? b : "", b_len}) ? 1u : 0u;
}

HEX_WASM_EXPORT("hex_ida_parse_assign")
uint32_t hex_ida_parse_assign(const char* code, uint32_t code_len, struct HexIdaAssignSpan* out_span) {
  if ((!code && code_len > 0) || !out_span) return 0u;
  hex_ida::AssignSplit asg{};
  if (!hex_ida::parse_assign_impl({code ? code : "", code_len}, &asg)) return 0u;
  out_span->lhs_off = asg.lhs_off;
  out_span->lhs_len = asg.lhs.n;
  out_span->rhs_off = asg.rhs_off;
  out_span->rhs_len = asg.rhs.n;
  return 1u;
}

HEX_WASM_EXPORT("hex_ida_bare_call")
uint32_t hex_ida_bare_call(const char* expr, uint32_t expr_len, struct HexIdaSpan* out_span) {
  if ((!expr && expr_len > 0) || !out_span) return 0u;
  hex_ida::Str s{expr ? expr : "", expr_len};
  hex_ida::Str res{};
  if (!hex_ida::bare_call_impl(s, &res)) return 0u;
  out_span->off = static_cast<uint32_t>(res.p - s.p);
  out_span->len = res.n;
  return 1u;
}

HEX_WASM_EXPORT("hex_ida_mask")
int32_t hex_ida_mask(
    const char* text,
    uint32_t text_len,
    char* out_code_buf,
    uint32_t out_code_cap,
    struct HexIdaSpan* out_lits,
    uint32_t out_lits_cap,
    struct HexIdaMaskOut* out_meta) {
  if ((!text && text_len > 0) || !out_code_buf || (!out_lits && out_lits_cap > 0) || !out_meta) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  return hex_ida::mask_impl({text ? text : "", text_len}, out_code_buf, out_code_cap, out_lits, out_lits_cap, out_meta);
}

HEX_WASM_EXPORT("hex_ida_unmask")
int32_t hex_ida_unmask(
    const char* code,
    uint32_t code_len,
    const char* lits_buf,
    uint32_t lits_buf_len,
    const struct HexIdaSpan* lit_spans,
    uint32_t lit_count,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  if ((!code && code_len > 0) || (!lits_buf && lits_buf_len > 0) || (!lit_spans && lit_count > 0) || !out_buf || !out_len) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  *out_len = 0;
  return hex_ida::unmask_impl({code ? code : "", code_len}, lits_buf, lits_buf_len, lit_spans, lit_count, out_buf, out_cap, out_len);
}

HEX_WASM_EXPORT("hex_ida_fold_const_ternaries")
int32_t hex_ida_fold_const_ternaries(
    const char* code,
    uint32_t code_len,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  if ((!code && code_len > 0) || !out_buf || !out_len) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  *out_len = 0;
  return hex_ida::fold_const_ternaries_impl({code ? code : "", code_len}, out_buf, out_cap, out_len);
}

HEX_WASM_EXPORT("hex_ida_simplify_statement")
int32_t hex_ida_simplify_statement(
    const char* code,
    uint32_t code_len,
    const struct HexIdaSimplifyCtx* ctx,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  if ((!code && code_len > 0) || !ctx || !out_buf || !out_len) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  *out_len = 0;
  return hex_ida::simplify_statement_impl({code ? code : "", code_len}, ctx, out_buf, out_cap, out_len);
}

}  // extern "C"

// REG-IDA-REFERENCE-BATCH (tests/wasm-pseudoc-batch.test.mjs). Repeatedly
// testing every helper against every line makes a chain of unused helpers
// quadratic or worse. Count incoming references once, then remove only nodes
// with zero external uses. A cycle stays live, just as in the original pass.
#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif
namespace {
struct Definition {
  uint32_t first, last, name, length, uses, edges, queue, drop;
};
struct Reference { uint32_t target, next; };
static_assert(sizeof(Definition)==32 && sizeof(Reference)==8);

uint32_t hash_name(const char* s, uint32_t n) {
  uint32_t h=2166136261u;
  for (uint32_t i=0; i<n; ++i) h=(h^static_cast<uint8_t>(s[i]))*16777619u;
  return h;
}

// Match the old helper occurrence test: preserve quoted text, including
// escaped quotes. Block comments can span lines. Defines count all text.
uint32_t strip_comments(char* s, uint32_t n, bool& block) {
  uint32_t out=0;
  char quote=0;
  for (uint32_t i=0; i<n; ++i) {
    const char c=s[i], next=i+1<n ? s[i+1] : 0;
    if (block) {
      if (c=='*' && next=='/') { block=false; ++i; }
    } else if (quote) {
      s[out++]=c;
      if (c=='\\' && i+1<n) s[out++]=s[++i];
      else if (c==quote) quote=0;
    } else if (c=='/' && next=='/') break;
    // REG-IDA-ONE-LEASE: return/**/__hex_live() references the helper.
    // C translation replaces a comment with a space, never token pasting.
    else if (c=='/' && next=='*') { s[out++]=' '; block=true; ++i; }
    else {
      if (c=='"' || c=='\'') quote=c;
      s[out++]=c;
    }
  }
  return out;
}
}

extern "C" HEX_WASM_EXPORT("hex_ida_references")
int32_t hex_ida_references(uint32_t* buffer, uint32_t bytes, uint32_t count,
                           uint32_t name_bytes, uint32_t text_bytes, uint32_t helpers) {
  if (!buffer || (reinterpret_cast<uintptr_t>(buffer)&7) || !count || count>32768 ||
      helpers>1 || bytes>8*1024*1024 || name_bytes>bytes || text_bytes>bytes) return -1;
#if defined(HEX_UNIFIED_WASM)
  const auto* a=hex::runtime::shared_scratch_arena();
  const auto addr=reinterpret_cast<uintptr_t>(buffer), base=reinterpret_cast<uintptr_t>(a->base());
  if (addr<base || bytes>a->used() || addr-base>a->used()-bytes) return -1;
#endif
  uint32_t slots=2;
  while (slots<2*count) slots*=2;
  const uint32_t offset=32*count+4*slots, end=(offset+name_bytes+text_bytes+7)&~7u;
  if (end>bytes) return -1;
  auto* defs=reinterpret_cast<Definition*>(buffer);
  auto* table=buffer+8*count;
  auto* names=reinterpret_cast<char*>(buffer)+offset;
  auto* text=names+name_bytes;
  auto* edges=reinterpret_cast<Reference*>(reinterpret_cast<char*>(buffer)+end);
  for (uint32_t i=0; i<slots; ++i) table[i]=0;
  auto lookup=[&](const char* s, uint32_t n) -> uint32_t* {
    uint32_t pos=hash_name(s,n)&(slots-1);
    for (uint32_t j=0; j<128; ++j, pos=(pos+1)&(slots-1)) {
      if (!table[pos]) return table+pos;
      const auto& d=defs[table[pos]-1];
      if (hex_ida::str_eq({names+d.name,d.length},s,n)) return table+pos;
    }
    return nullptr;
  };
  for (uint32_t i=0; i<count; ++i) {
    auto& d=defs[i];
    if (d.last<d.first || (i && d.first<=defs[i-1].last) ||
        d.name>name_bytes || d.length<7 || d.length>name_bytes-d.name) return -1;
    auto* slot=lookup(names+d.name,d.length);
    if (!slot || *slot) return -1; // duplicate definitions need the compatibility oracle
    *slot=i+1;
    d.uses=d.edges=d.queue=d.drop=0;
  }
  uint32_t used=0, curr=0, line=0;
  bool block=false;
  for (uint32_t start=0; start<text_bytes; ++line) {
    uint32_t stop=start;
    while (stop<text_bytes && text[stop]) ++stop;
    if (stop==text_bytes) return -1;
    while (curr<count && line>defs[curr].last) ++curr;
    const bool owned=curr<count && line>=defs[curr].first;
    const uint32_t len=helpers ? strip_comments(text+start,stop-start,block) : stop-start;
    for (uint32_t p=start; p<start+len;) {
      if (!hex_ida::is_word(text[p])) { ++p; continue; }
      const uint32_t from=p++;
      while (p<start+len && hex_ida::is_word(text[p])) ++p;
      if (p-from<7 || text[from]!=(helpers ? '_' : 'g')) continue;
      const auto* slot=lookup(text+from,p-from);
      if (!slot) return -2;
      if (!*slot || (owned && *slot==curr+1)) continue;
      ++defs[*slot-1].uses;
      if (helpers && owned) {
        if (used>=(bytes-end)/sizeof(Reference)) return -2;
        edges[used]={*slot-1,defs[curr].edges};
        defs[curr].edges=++used;
      }
    }
    start=stop+1;
  }
  if (line<=defs[count-1].last) return -1;
  uint32_t head=0;
  auto enqueue=[&](uint32_t i) { defs[i].queue=head; head=i+1; };
  for (uint32_t i=0; i<count; ++i) if (!defs[i].uses) enqueue(i);
  while (head) {
    auto& d=defs[head-1];
    head=d.queue;
    d.drop=1;
    for (uint32_t e=d.edges; e; e=edges[e-1].next) {
      const uint32_t i=edges[e-1].target;
      if (!--defs[i].uses) enqueue(i);
    }
  }
  return 0;
}

// REG-IDA-MASK-BATCH: all rows share one scratch lease, each literal table
// is still local to its row. A rejected row invalidates the whole batch.
extern "C" HEX_WASM_EXPORT("hex_ida_mask_lines")
int32_t hex_ida_mask_lines(uint32_t* buffer, uint32_t bytes, uint32_t rows, uint32_t length) {
  if (!buffer || (reinterpret_cast<uintptr_t>(buffer)&7) || !rows || rows>65536 ||
      bytes>8*1024*1024 || length>bytes || 24*rows+length>bytes) return -1;
#if defined(HEX_UNIFIED_WASM)
  const auto* a=hex::runtime::shared_scratch_arena();
  const auto addr=reinterpret_cast<uintptr_t>(buffer), base=reinterpret_cast<uintptr_t>(a->base());
  if (addr<base || bytes>a->used() || addr-base>a->used()-bytes) return -1;
#endif
  auto* data=reinterpret_cast<char*>(buffer);
  const uint32_t end=24*rows+length;
  uint32_t start=24*rows, cursor=(end+7)&~7u;
  for (uint32_t i=0; i<rows; ++i) {
    uint32_t stop=start;
    while (stop<end && data[stop]) ++stop;
    if (stop==end || cursor>bytes) return -1;
    uint32_t* row=buffer+6*i;
    row[0]=start; row[1]=stop-start;
    row[2]=row[3]=row[4]=row[5]=0;
    const uint32_t remaining=bytes-cursor;
    const uint32_t cap=remaining/16<256 ? remaining/16 : 256;
    const uint32_t code=cursor+8*cap;
    auto* spans=reinterpret_cast<HexIdaSpan*>(data+cursor);
    HexIdaMaskOut meta{};
    const auto status=hex_ida_mask(data+start,stop-start,data+code,bytes-code,spans,cap,&meta);
    if (status<0) return status;
    if (status>0) {
      row[0]=code; row[1]=meta.code_len;
      row[2]=cursor; row[3]=meta.lit_count;
      row[4]=start+meta.cmt_off; row[5]=meta.cmt_len;
      for (uint32_t k=0; k<meta.lit_count; ++k) spans[k].off+=start;
      // Pack the output immediately after its actual literal spans.
      row[0]=cursor+8*meta.lit_count;
      __builtin_memmove(data+row[0],data+code,meta.code_len);
      cursor=(row[0]+meta.code_len+7)&~7u;
    }
    start=stop+1;
  }
  return start==end ? 0 : -1;
}
#include "ida_cleanup.hpp"
