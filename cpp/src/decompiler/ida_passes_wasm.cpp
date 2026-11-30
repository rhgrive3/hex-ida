#include "hex_ida_passes.hpp"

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

__attribute__((noinline)) static int32_t match_paren(Str s, uint32_t open) {
  int32_t depth = 0;
  for (uint32_t i = open; i < s.n; ++i) {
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
  if (has_indirect_call(e)) return false;
  for (uint32_t i = 0; i < e.n; ) {
    if (!is_ident_start(e.p[i])) { ++i; continue; }
    uint32_t s = i;
    while (i < e.n && is_word(e.p[i])) ++i;
    Str name = {e.p + s, i - s};
    uint32_t j = i;
    while (j < e.n && is_ws(e.p[j])) ++j;
    if (j < e.n && e.p[j] == '(') {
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
  if (expanded.n == 0 || expanded.n > 1024u || depth > 2u) return 0;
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

static bool has_top_level_comma(Str inner) {
  int32_t d = 0;
  for (uint32_t i = 0; i < inner.n; ++i) {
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
    for (uint32_t i = 0; i < s.n; ++i) {
      if (s.p[i] != '(') continue;
      int32_t close = match_paren(s, i);
      if (close < 0) break;
      Str inner = str_trim({s.p + i + 1, static_cast<uint32_t>(close) - (i + 1)});
      if (inner.n == 0 || is_type_name(inner)) continue;

      bool wraps_group = (inner.p[0] == '(' && match_paren(inner, 0) == static_cast<int32_t>(inner.n - 1));
      Str before = str_trim_end({s.p, i});
      char prev = before.n > 0 ? before.p[before.n - 1] : '\0';
      Str after = str_trim_start({s.p + close + 1, s.n - static_cast<uint32_t>(close + 1)});

      bool unwrap = false;
      // 1. Delimited by (/, and ,/)
      if ((prev == ',' || prev == '(') && after.n > 0 && (after.p[0] == ',' || after.p[0] == ')') &&
          !has_top_level_comma(inner) && inner.p[0] != '{') {
        unwrap = true;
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
  for (uint32_t i = 1; i + 1 < inner.n; ++i) {
    if (inner.p[i] == '.' && is_digit(inner.p[i - 1]) && is_digit(inner.p[i + 1])) return true;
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
    int32_t pos = str_find_c(s, "!(");
    while (pos >= 0) {
      uint32_t i = static_cast<uint32_t>(pos);
      if (i > 0 && s.p[i - 1] == '!') { pos = str_find_c(s, "!(", i + 1); continue; }
      int32_t close = match_paren(s, i + 1);
      if (close < 0) { pos = str_find_c(s, "!(", i + 1); continue; }
      Str inner{s.p + i + 2, static_cast<uint32_t>(close) - (i + 2)};
      if (str_find_c(inner, "&&") >= 0 || str_find_c(inner, "||") >= 0 || str_find(inner, "?", 1) >= 0) {
        pos = str_find_c(s, "!(", i + 1);
        continue;
      }

      uint32_t op_count = 0;
      uint32_t op_k = 0;
      uint32_t op_len = 0;
      const char* inv_op = nullptr;
      int32_t depth = 0;
      for (uint32_t k = 0; k < inner.n; ++k) {
        char c = inner.p[k];
        if (c == '(' || c == '[') ++depth;
        else if (c == ')' || c == ']') --depth;
        else if (depth == 0) {
          if (k + 1 < inner.n && inner.p[k + 1] == '=' && (c == '>' || c == '<' || c == '=' || c == '!')) {
            op_k = k; op_len = 2; ++op_count;
            inv_op = (c == '>') ? "<" : (c == '<') ? ">" : (c == '=') ? "!=" : "==";
            ++k;
          } else if ((c == '<' || c == '>') && (k + 1 >= inner.n || inner.p[k + 1] != c) && (k == 0 || inner.p[k - 1] != c)) {
            op_k = k; op_len = 1; ++op_count;
            inv_op = (c == '>') ? "<=" : ">=";
          }
        }
      }

      if (op_count != 1 || inner_has_float_literal_or_type(inner)) {
        pos = str_find_c(s, "!(", i + 1);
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

  while (i < code_len) {
    if (is_ident_start(code[i]) && (i == 0 || !is_word(code[i - 1]))) {
      uint32_t s = i;
      while (i < code_len && is_word(code[i])) ++i;
      Str tok{code + s, i - s};
      bool is_member = skip_member &&
                       ((s >= 1 && code[s - 1] == '.') || (s >= 2 && code[s - 2] == '-' && code[s - 1] == '>'));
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

}  // extern "C"
