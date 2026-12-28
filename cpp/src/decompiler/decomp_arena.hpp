#ifndef HEX_DECOMP_ARENA_HPP
#define HEX_DECOMP_ARENA_HPP

#include <stddef.h>
#include <stdint.h>
#include "hex_type_system.hpp"

namespace hex_decomp {

// Freestanding byte/char utilities (zero libc, zero __builtin_memcmp)
static inline bool is_ws(char c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v';
}
static inline bool is_digit(char c) { return c >= '0' && c <= '9'; }
static inline bool is_alpha(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
static inline bool is_ident_start(char c) { return is_alpha(c) || c == '_'; }
static inline bool is_word(char c) { return is_ident_start(c) || is_digit(c); }
static inline bool is_hex(char c) {
  return is_digit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

static inline bool bytes_eq(const char* a, const char* b, uint32_t n) {
  for (uint32_t i = 0; i < n; ++i) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

static inline void bytes_copy(void* dst, const void* src, uint32_t n) {
  uint8_t* d = static_cast<uint8_t*>(dst);
  const uint8_t* s = static_cast<const uint8_t*>(src);
  for (uint32_t i = 0; i < n; ++i) d[i] = s[i];
}

static inline void bytes_zero(void* dst, uint32_t n) {
  uint8_t* d = static_cast<uint8_t*>(dst);
  for (uint32_t i = 0; i < n; ++i) d[i] = 0u;
}

struct Str {
  const char* p = nullptr;
  uint32_t n = 0u;

  bool empty() const { return n == 0u; }
  bool eq(Str o) const { return n == o.n && (n == 0u || bytes_eq(p, o.p, n)); }
  bool eq_c(const char* s) const {
    uint32_t k = 0;
    while (s[k]) ++k;
    return n == k && (n == 0u || bytes_eq(p, s, n));
  }
  bool starts_with_c(const char* s) const {
    uint32_t k = 0;
    while (s[k]) {
      if (k >= n || p[k] != s[k]) return false;
      ++k;
    }
    return true;
  }
  bool ends_with_c(const char* s) const {
    uint32_t k = 0;
    while (s[k]) ++k;
    return k <= n && bytes_eq(p + (n - k), s, k);
  }
  Str slice(uint32_t s, uint32_t e) const {
    if (s > n) s = n;
    if (e > n) e = n;
    if (e < s) e = s;
    return {p + s, e - s};
  }
  Str trim() const {
    uint32_t s = 0, e = n;
    while (s < e && is_ws(p[s])) ++s;
    while (e > s && is_ws(p[e - 1u])) --e;
    return {p + s, e - s};
  }
  Str trim_start() const {
    uint32_t s = 0;
    while (s < n && is_ws(p[s])) ++s;
    return {p + s, n - s};
  }
  Str trim_end() const {
    uint32_t e = n;
    while (e > 0u && is_ws(p[e - 1u])) --e;
    return {p, e};
  }
  int32_t find_char(char c, uint32_t from = 0u) const {
    for (uint32_t i = from; i < n; ++i) {
      if (p[i] == c) return static_cast<int32_t>(i);
    }
    return -1;
  }
  int32_t find_c(const char* sub, uint32_t from = 0u) const {
    uint32_t sl = 0;
    while (sub[sl]) ++sl;
    if (sl == 0u) return static_cast<int32_t>(from <= n ? from : n);
    if (sl > n || from > n - sl) return -1;
    for (uint32_t i = from; i <= n - sl; ++i) {
      if (bytes_eq(p + i, sub, sl)) return static_cast<int32_t>(i);
    }
    return -1;
  }
  bool has_word(Str ident) const {
    if (ident.n == 0u || ident.n > n) return false;
    for (uint32_t i = 0u; i + ident.n <= n; ++i) {
      if (p[i] == ident.p[0] && bytes_eq(p + i, ident.p, ident.n)) {
        bool lb = (i == 0u || !is_word(p[i - 1u]));
        bool rb = (i + ident.n == n || !is_word(p[i + ident.n]));
        if (lb && rb) return true;
      }
    }
    return false;
  }
};

// CV-qualified pointees and qualified pointers both occur in user-applied
// prototypes. Qualifications do not make comparisons of their elements ordered.
static inline bool fp_decl_qualifier(Str t) {
  return t.eq_c("const") || t.eq_c("volatile") || t.eq_c("restrict") ||
         t.eq_c("__restrict") || t.eq_c("__restrict__") || t.eq_c("_Atomic");
}

// Read the built-in FP base (possibly qualified), not an identifier that
// merely contains "float". Stop before the first star or declarator.
static inline bool fp_base_prefix(Str code, uint32_t& p) {
  bool single = false, dbl = false, lng = false;
  while (p < code.n) {
    while (p < code.n && is_ws(code.p[p])) ++p;
    const uint32_t s = p;
    while (p < code.n && is_word(code.p[p])) ++p;
    if (s == p) break;
    const Str w = code.slice(s, p);
    if (fp_decl_qualifier(w)) continue;
    if (w.eq_c("float") && !single && !dbl && !lng) single = true;
    else if (w.eq_c("double") && !single && !dbl) dbl = true;
    else if (w.eq_c("long") && !single && !lng) lng = true;
    else { p = s; break; }
  }
  return single || dbl;
}

static inline void skip_fp_pointer_qualifiers(Str code, uint32_t& p) {
  while (p < code.n) {
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p < code.n && code.p[p] == '*') { ++p; continue; }
    const uint32_t s = p;
    while (p < code.n && is_word(code.p[p])) ++p;
    if (p == s || !fp_decl_qualifier(code.slice(s, p))) { p = s; break; }
  }
}

// REG-FP-DECL-LIST (#10223): visit every floating declarator of a local
// declaration. "float a, b;" used to register only a, so a later inversion
// rewrote !(b > x) as b <= x, which is false for NaN. Pointers and arrays
// count as well: the compared operand is then an element such as p[1].
template<class Visit> inline bool visit_fp_declarators(Str code, Visit&& visit) {
  uint32_t p = 0u;
  auto word = [&]() -> Str {
    while (p < code.n && is_ws(code.p[p])) ++p;
    const uint32_t s = p;
    while (p < code.n && is_word(code.p[p])) ++p;
    return code.slice(s, p);
  };
  for (;;) {
    const uint32_t start = p;
    const Str w = word();
    if (fp_decl_qualifier(w) || w.eq_c("static") || w.eq_c("register") ||
        w.eq_c("auto") || w.eq_c("extern")) continue;
    p = start;
    break;
  }
  if (!fp_base_prefix(code, p)) return true;
  while (p < code.n) {
    skip_fp_pointer_qualifiers(code, p);
    int32_t open_parens = 0;
    uint32_t np = p;
    while (np < code.n && code.p[np] == '(') {
      ++np;
      ++open_parens;
      skip_fp_pointer_qualifiers(code, np);
    }
    p = np;
    const Str name = word();
    if (name.n && is_ident_start(name.p[0]) && !visit(name)) return false;
    int32_t depth = open_parens;
    for (; p < code.n; ++p) {
      const char c = code.p[p];
      if (c == '(' || c == '[' || c == '{') ++depth;
      else if (c == ')' || c == ']' || c == '}') --depth;
      else if (depth == 0 && (c == ',' || c == ';')) break;
    }
    if (p >= code.n || code.p[p] == ';') break;
    ++p;
  }
  return true;
}

// REG-FP-ELEMENT-NEGATION (#10223): "float" / "double", or a pointer to one.
// Only for deciding whether a relational comparison may be inverted.
static inline bool is_fp_operand_type(Str t) {
  uint32_t p = 0;
  if (!fp_base_prefix(t, p)) return false;
  skip_fp_pointer_qualifiers(t, p);
  while (p < t.n) {
    while (p < t.n && is_ws(t.p[p])) ++p;
    if (p >= t.n) break;
    if (t.p[p] == '[' || t.p[p] == '(') {
      const char open = t.p[p], close = open == '[' ? ']' : ')';
      int32_t d = 1;
      ++p;
      while (p < t.n && d > 0) {
        if (t.p[p] == open) ++d;
        else if (t.p[p] == close) --d;
        ++p;
      }
      if (d != 0) return false;
      continue;
    }
    return false;
  }
  return true;
}

static inline Str str_c(const char* s) {
  uint32_t k = 0;
  while (s[k]) ++k;
  return {s, k};
}

// Volatile arena backed by HEX_ARENA_SLOT_VOLATILE_A (4 MiB Mobile / 24 MiB Desktop)
struct VolatileArena {
  uint32_t slot_id;
  bool oom;

  explicit VolatileArena(uint32_t slot = HEX_ARENA_SLOT_VOLATILE_A)
      : slot_id(slot), oom(false) {
    if (slot_id >= HEX_ARENA_SLOT_COUNT) {
      oom = true;
      return;
    }
    if (hex_type_arena_slot_cap(slot_id) == 0u) {
      if (hex_type_arena_init() != HEX_OK) {
        oom = true;
        return;
      }
    }
    if (hex_type_arena_reset_slot(slot_id) != HEX_OK) {
      oom = true;
    }
  }
  VolatileArena(const VolatileArena&) = delete;
  VolatileArena& operator=(const VolatileArena&) = delete;
  ~VolatileArena() {
    if (slot_id < HEX_ARENA_SLOT_COUNT) {
      (void)hex_type_arena_reset_slot(slot_id);
    }
  }

  uint32_t mark() const {
    if (slot_id >= HEX_ARENA_SLOT_COUNT) return 0u;
    return hex_type_arena_slot_used(slot_id);
  }

  void rewind(uint32_t m) {
    if (slot_id >= HEX_ARENA_SLOT_COUNT) return;
    hex_type_arena_rewind_slot(slot_id, m);
    oom = false;
  }

  void* alloc_raw(uint32_t bytes, uint32_t align = 8u) {
    if (oom || bytes == 0u) return nullptr;
    uint8_t* p = hex_type_arena_bump_alloc(slot_id, bytes, align);
    if (!p) oom = true;
    return p;
  }

  template <typename T>
  T* alloc_n(uint32_t count) {
    if (count == 0u) return nullptr;
    if (count > (0x3FFFFFFFu / static_cast<uint32_t>(sizeof(T)))) {
      oom = true;
      return nullptr;
    }
    return static_cast<T*>(alloc_raw(count * static_cast<uint32_t>(sizeof(T)),
                                     static_cast<uint32_t>(alignof(T))));
  }

  template <typename T>
  T* alloc_zero(uint32_t count) {
    T* p = alloc_n<T>(count);
    if (p) bytes_zero(p, count * static_cast<uint32_t>(sizeof(T)));
    return p;
  }

  Str dup_str(Str s) {
    if (s.n == 0u) return {nullptr, 0u};
    char* p = alloc_n<char>(s.n + 1u);
    if (!p) return {nullptr, 0u};
    bytes_copy(p, s.p, s.n);
    p[s.n] = '\0';
    return {p, s.n};
  }
};

// Arena-backed growable vector (re-allocates in bump arena on growth)
template <typename T>
struct AVec {
  T* data = nullptr;
  uint32_t len = 0u;
  uint32_t cap = 0u;

  bool reserve(VolatileArena& a, uint32_t need) {
    if (need <= cap) return true;
    uint32_t ncap = cap ? cap : 8u;
    while (ncap < need) {
      if (ncap > 0x1FFFFFFFu) { a.oom = true; return false; }
      ncap <<= 1;
    }
    T* nd = a.alloc_n<T>(ncap);
    if (!nd) return false;
    if (len > 0u && data) {
      bytes_copy(nd, data, len * static_cast<uint32_t>(sizeof(T)));
    }
    data = nd;
    cap = ncap;
    return true;
  }

  bool push(VolatileArena& a, const T& v) {
    if (len >= cap && !reserve(a, len + 1u)) return false;
    data[len++] = v;
    return true;
  }

  T& operator[](uint32_t i) { return data[i]; }
  const T& operator[](uint32_t i) const { return data[i]; }
};

// Arena-backed string builder
struct StrBuf {
  char* data = nullptr;
  uint32_t len = 0u;
  uint32_t cap = 0u;

  bool ensure(VolatileArena& a, uint32_t extra) {
    if (extra > 0x3FFFFFFFu - len) { a.oom = true; return false; }
    uint32_t need = len + extra + 1u;
    if (need <= cap) return true;
    uint32_t ncap = cap ? cap : 64u;
    while (ncap < need) {
      if (ncap > 0x1FFFFFFFu) { a.oom = true; return false; }
      ncap <<= 1;
    }
    char* nd = a.alloc_n<char>(ncap);
    if (!nd) return false;
    if (len > 0u && data) bytes_copy(nd, data, len);
    data = nd;
    cap = ncap;
    return true;
  }

  bool push_ch(VolatileArena& a, char c) {
    if (!ensure(a, 1u)) return false;
    data[len++] = c;
    data[len] = '\0';
    return true;
  }

  bool push_str(VolatileArena& a, Str s) {
    if (s.n == 0u) return true;
    if (!ensure(a, s.n)) return false;
    bytes_copy(data + len, s.p, s.n);
    len += s.n;
    data[len] = '\0';
    return true;
  }

  bool push_c(VolatileArena& a, const char* s) {
    return push_str(a, str_c(s));
  }

  bool push_u64(VolatileArena& a, uint64_t v) {
    char tmp[24];
    uint32_t k = 0u;
    if (v == 0ULL) {
      tmp[k++] = '0';
    } else {
      while (v > 0ULL) {
        tmp[k++] = static_cast<char>('0' + (v % 10ULL));
        v /= 10ULL;
      }
      for (uint32_t l = 0u, r = k - 1u; l < r; ++l, --r) {
        char t = tmp[l]; tmp[l] = tmp[r]; tmp[r] = t;
      }
    }
    return push_str(a, {tmp, k});
  }

  Str view() const { return {data, len}; }
};

// Fixed-size bitset over 0..N-1
struct BitSet {
  uint64_t* words = nullptr;
  uint32_t nwords = 0u;

  bool init(VolatileArena& a, uint32_t bits) {
    if (bits > 0xFFFFFFFFu - 63u) {
      words = nullptr;
      nwords = 0u;
      return false;
    }
    nwords = (bits + 63u) >> 6;
    if (nwords == 0u) nwords = 1u;
    words = a.alloc_zero<uint64_t>(nwords);
    if (!words) { nwords = 0u; return false; }
    return true;
  }
  void clear() {
    for (uint32_t i = 0u; i < nwords; ++i) words[i] = 0ULL;
  }
  void set(uint32_t idx) {
    uint32_t w = idx >> 6;
    if (w < nwords) words[w] |= (1ULL << (idx & 63u));
  }
  void reset(uint32_t idx) {
    uint32_t w = idx >> 6;
    if (w < nwords) words[w] &= ~(1ULL << (idx & 63u));
  }
  bool has(uint32_t idx) const {
    uint32_t w = idx >> 6;
    return w < nwords && ((words[w] >> (idx & 63u)) & 1ULL) != 0ULL;
  }
};

} // namespace hex_decomp

#endif // HEX_DECOMP_ARENA_HPP
