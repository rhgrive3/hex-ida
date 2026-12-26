#include "arm64_ptr_array_pass.hpp"

namespace hex {
namespace decompiler {

namespace {

static constexpr uint32_t kMaxVars = 128u;
static constexpr uint32_t kMaxEdits = 1024u;
static constexpr uint32_t kMaxAllocRewrites = 128u;
static constexpr uint32_t kMaxFreeRewrites = 64u;

struct Slice {
  uint32_t off;
  uint32_t len;
};

struct OutBuf {
  char* data;
  uint32_t cap;
  uint32_t len;
  bool overflow;

  inline void put_ch(char c) {
    if (overflow || cap == 0u || len >= cap - 1u) {
      overflow = true;
      return;
    }
    data[len++] = c;
  }

  inline void put_bytes(const char* s, uint32_t n) {
    if (overflow || n == 0u) return;
    if (!s || cap == 0u || len >= cap - 1u || n > (cap - 1u) - len) {
      overflow = true;
      return;
    }
    for (uint32_t i = 0u; i < n; ++i) {
      data[len++] = s[i];
    }
  }

  inline void put_cstr(const char* s) {
    if (!s) return;
    uint32_t n = 0u;
    while (s[n] != '\0') ++n;
    put_bytes(s, n);
  }

  inline void put_u64(uint64_t v) {
    char tmp[24];
    uint32_t n = 0u;
    if (v == 0ULL) {
      put_ch('0');
      return;
    }
    while (v > 0ULL) {
      tmp[n++] = static_cast<char>('0' + (v % 10ULL));
      v /= 10ULL;
    }
    while (n > 0u) {
      put_ch(tmp[--n]);
    }
  }
};

static inline bool is_space(char c) {
  return c == ' ' || c == '\t' || c == '\r';
}

static inline bool is_ws(char c) {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

static inline bool is_alpha(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_';
}

static inline bool is_digit(char c) {
  return c >= '0' && c <= '9';
}

static inline bool is_ident_char(char c) {
  return is_alpha(c) || is_digit(c);
}

static inline bool is_hex_digit(char c) {
  return is_digit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

static inline uint32_t hex_val(char c) {
  if (c >= '0' && c <= '9') return static_cast<uint32_t>(c - '0');
  if (c >= 'a' && c <= 'f') return static_cast<uint32_t>(c - 'a' + 10);
  return static_cast<uint32_t>(c - 'A' + 10);
}

static inline bool slice_eq_cstr(const char* src, Slice s, const char* lit) {
  uint32_t i = 0u;
  while (i < s.len && lit[i] != '\0') {
    if (src[s.off + i] != lit[i]) return false;
    ++i;
  }
  return i == s.len && lit[i] == '\0';
}

static inline bool slice_eq(const char* src, Slice a, Slice b) {
  if (a.len != b.len) return false;
  for (uint32_t i = 0u; i < a.len; ++i) {
    if (src[a.off + i] != src[b.off + i]) return false;
  }
  return true;
}

static inline bool slice_starts_with(const char* src, Slice s, const char* prefix) {
  uint32_t i = 0u;
  while (prefix[i] != '\0') {
    if (i >= s.len || src[s.off + i] != prefix[i]) return false;
    ++i;
  }
  return true;
}

static inline Slice trim_slice(const char* src, uint32_t start, uint32_t end) {
  while (start < end && is_ws(src[start])) ++start;
  while (end > start && is_ws(src[end - 1u])) --end;
  return {start, end - start};
}

static inline bool is_keyword(const char* src, Slice s) {
  return slice_eq_cstr(src, s, "if") ||
         slice_eq_cstr(src, s, "else") ||
         slice_eq_cstr(src, s, "for") ||
         slice_eq_cstr(src, s, "while") ||
         slice_eq_cstr(src, s, "do") ||
         slice_eq_cstr(src, s, "switch") ||
         slice_eq_cstr(src, s, "case") ||
         slice_eq_cstr(src, s, "default") ||
         slice_eq_cstr(src, s, "return") ||
         slice_eq_cstr(src, s, "break") ||
         slice_eq_cstr(src, s, "continue") ||
         slice_eq_cstr(src, s, "goto") ||
         slice_eq_cstr(src, s, "sizeof") ||
         slice_eq_cstr(src, s, "typedef") ||
         slice_eq_cstr(src, s, "struct") ||
         slice_eq_cstr(src, s, "union") ||
         slice_eq_cstr(src, s, "enum") ||
         slice_eq_cstr(src, s, "extern") ||
         slice_eq_cstr(src, s, "static");
}

static bool norm_type_eq(const char* src, Slice s, const char* lit) {
  uint32_t i = 0u;
  uint32_t j = 0u;
  while (i < s.len && is_ws(src[s.off + i])) ++i;
  while (lit[j] != '\0') {
    if (lit[j] == ' ') {
      if (i >= s.len || !is_ws(src[s.off + i])) return false;
      while (i < s.len && is_ws(src[s.off + i])) ++i;
      ++j;
    } else {
      if (i >= s.len || src[s.off + i] != lit[j]) return false;
      ++i;
      ++j;
    }
  }
  while (i < s.len && is_ws(src[s.off + i])) ++i;
  return i == s.len;
}

enum class SignKind : uint8_t {
  SIGNED = 0,
  UNSIGNED = 1,
  PLAIN_CHAR = 2,
  FLOAT = 3,
};

struct ElemTypeInfo {
  uint8_t size;
  bool is_float;
  bool is_const;
  SignKind sign_kind;
  Slice base_type;  // without leading const/volatile/static
};

static bool parse_elem_type(const char* src, Slice raw, ElemTypeInfo* out) {
  Slice s = trim_slice(src, raw.off, raw.off + raw.len);
  bool is_const = false;
  for (;;) {
    if (s.len > 6u && slice_starts_with(src, s, "const") && is_ws(src[s.off + 5u])) {
      is_const = true;
      s = trim_slice(src, s.off + 5u, s.off + s.len);
      continue;
    }
    if (s.len > 9u && slice_starts_with(src, s, "volatile") && is_ws(src[s.off + 8u])) {
      s = trim_slice(src, s.off + 8u, s.off + s.len);
      continue;
    }
    if (s.len > 7u && slice_starts_with(src, s, "static") && is_ws(src[s.off + 6u])) {
      s = trim_slice(src, s.off + 6u, s.off + s.len);
      continue;
    }
    if (s.len > 9u && slice_starts_with(src, s, "_Alignas")) {
      uint32_t pos = s.off + 8u;
      const uint32_t send = s.off + s.len;
      while (pos < send && is_ws(src[pos])) ++pos;
      if (pos < send && src[pos] == '(') {
        int32_t depth = 0;
        uint32_t close = send;
        for (uint32_t j = pos; j < send; ++j) {
          if (src[j] == '(') ++depth;
          else if (src[j] == ')') {
            --depth;
            if (depth == 0) { close = j; break; }
          }
        }
        if (close < send && close + 1u < send) {
          s = trim_slice(src, close + 1u, send);
          continue;
        }
      }
    }
    break;
  }
  if (s.len == 0u) return false;

  uint8_t sz = 0u;
  bool is_flt = false;
  SignKind sk = SignKind::UNSIGNED;

  if (norm_type_eq(src, s, "bool") || norm_type_eq(src, s, "_Bool")) {
    sz = 1u;
    sk = SignKind::UNSIGNED;
  } else if (norm_type_eq(src, s, "char")) {
    sz = 1u;
    sk = SignKind::PLAIN_CHAR;
  } else if (norm_type_eq(src, s, "signed char") ||
             norm_type_eq(src, s, "int8_t") ||
             norm_type_eq(src, s, "int8")) {
    sz = 1u;
    sk = SignKind::SIGNED;
  } else if (norm_type_eq(src, s, "unsigned char") ||
             norm_type_eq(src, s, "uint8_t") ||
             norm_type_eq(src, s, "uint8")) {
    sz = 1u;
    sk = SignKind::UNSIGNED;
  } else if (norm_type_eq(src, s, "short") ||
             norm_type_eq(src, s, "signed short") ||
             norm_type_eq(src, s, "int16_t") ||
             norm_type_eq(src, s, "int16")) {
    sz = 2u;
    sk = SignKind::SIGNED;
  } else if (norm_type_eq(src, s, "unsigned short") ||
             norm_type_eq(src, s, "uint16_t") ||
             norm_type_eq(src, s, "uint16")) {
    sz = 2u;
    sk = SignKind::UNSIGNED;
  } else if (norm_type_eq(src, s, "int") ||
             norm_type_eq(src, s, "signed") ||
             norm_type_eq(src, s, "signed int") ||
             norm_type_eq(src, s, "int32_t") ||
             norm_type_eq(src, s, "int32")) {
    sz = 4u;
    sk = SignKind::SIGNED;
  } else if (norm_type_eq(src, s, "unsigned int") ||
             norm_type_eq(src, s, "unsigned") ||
             norm_type_eq(src, s, "uint32_t") ||
             norm_type_eq(src, s, "uint32")) {
    sz = 4u;
    sk = SignKind::UNSIGNED;
  } else if (norm_type_eq(src, s, "float")) {
    sz = 4u;
    is_flt = true;
    sk = SignKind::FLOAT;
  } else if (norm_type_eq(src, s, "long") ||
             norm_type_eq(src, s, "signed long") ||
             norm_type_eq(src, s, "signed long long") ||
             norm_type_eq(src, s, "long long") ||
             norm_type_eq(src, s, "int64_t") ||
             norm_type_eq(src, s, "int64")) {
    sz = 8u;
    sk = SignKind::SIGNED;
  } else if (norm_type_eq(src, s, "unsigned long") ||
             norm_type_eq(src, s, "unsigned long long") ||
             norm_type_eq(src, s, "uint64_t") ||
             norm_type_eq(src, s, "uint64") ||
             norm_type_eq(src, s, "size_t") ||
             norm_type_eq(src, s, "uintptr_t")) {
    sz = 8u;
    sk = SignKind::UNSIGNED;
  } else if (norm_type_eq(src, s, "double")) {
    sz = 8u;
    is_flt = true;
    sk = SignKind::FLOAT;
  } else if (norm_type_eq(src, s, "int128") ||
             norm_type_eq(src, s, "__int128")) {
    sz = 16u;
    sk = SignKind::SIGNED;
  } else if (norm_type_eq(src, s, "uint128") ||
             norm_type_eq(src, s, "unsigned __int128")) {
    sz = 16u;
    sk = SignKind::UNSIGNED;
  } else {
    return false;
  }

  out->size = sz;
  out->is_float = is_flt;
  out->is_const = is_const;
  out->sign_kind = sk;
  out->base_type = s;
  return true;
}

static bool is_u64_int_type(const char* src, Slice raw) {
  Slice s = trim_slice(src, raw.off, raw.off + raw.len);
  return norm_type_eq(src, s, "uint64") ||
         norm_type_eq(src, s, "uint64_t") ||
         norm_type_eq(src, s, "int64_t") ||
         norm_type_eq(src, s, "int64") ||
         norm_type_eq(src, s, "uintptr_t");
}

static bool is_cast_int64_prefix(const char* src, Slice s) {
  return is_u64_int_type(src, s) || norm_type_eq(src, s, "size_t") ||
         norm_type_eq(src, s, "long") || norm_type_eq(src, s, "unsigned long") ||
         norm_type_eq(src, s, "long long") || norm_type_eq(src, s, "unsigned long long") ||
         norm_type_eq(src, s, "intptr_t") || norm_type_eq(src, s, "ptrdiff_t");
}

static bool is_cast_index_int_prefix(const char* src, Slice s) {
  return is_cast_int64_prefix(src, s) ||
         norm_type_eq(src, s, "int") ||
         norm_type_eq(src, s, "unsigned int") ||
         norm_type_eq(src, s, "int32_t") ||
         norm_type_eq(src, s, "uint32_t") ||
         norm_type_eq(src, s, "int32") ||
         norm_type_eq(src, s, "uint32") ||
         norm_type_eq(src, s, "short") ||
         norm_type_eq(src, s, "unsigned short") ||
         norm_type_eq(src, s, "int16_t") ||
         norm_type_eq(src, s, "uint16_t") ||
         norm_type_eq(src, s, "ssize_t");
}

static bool is_byte_ptr_cast(const char* src, Slice s) {
  s = trim_slice(src, s.off, s.off + s.len);
  if (s.len < 2u || src[s.off + s.len - 1u] != '*') return false;
  Slice before = trim_slice(src, s.off, s.off + s.len - 1u);
  if (before.len == 0u || src[before.off + before.len - 1u] == '*') return false;
  ElemTypeInfo et{};
  return parse_elem_type(src, before, &et) && et.size == 1u;
}

static bool is_void_ptr_cast(const char* src, Slice s) {
  s = trim_slice(src, s.off, s.off + s.len);
  if (s.len < 2u || src[s.off + s.len - 1u] != '*') return false;
  Slice before = trim_slice(src, s.off, s.off + s.len - 1u);
  return norm_type_eq(src, before, "void") || norm_type_eq(src, before, "const void");
}

static bool parse_u64_lit(const char* src, Slice raw, uint64_t* out) {
  Slice s = trim_slice(src, raw.off, raw.off + raw.len);
  if (s.len == 0u) return false;
  uint32_t end = s.off + s.len;
  while (end > s.off && (src[end - 1u] == 'u' || src[end - 1u] == 'U' ||
                         src[end - 1u] == 'l' || src[end - 1u] == 'L')) {
    --end;
  }
  uint32_t n = end - s.off;
  if (n == 0u) return false;
  if (n > 2u && src[s.off] == '0' && (src[s.off + 1u] == 'x' || src[s.off + 1u] == 'X')) {
    uint64_t v = 0ULL;
    if (n - 2u > 16u) return false;
    for (uint32_t i = 2u; i < n; ++i) {
      if (!is_hex_digit(src[s.off + i])) return false;
      v = (v << 4u) | static_cast<uint64_t>(hex_val(src[s.off + i]));
    }
    *out = v;
    return true;
  }
  // PR #9993: 0100 * y is 64 * y, not 100 * y (C octal).
  // Regression: test_shift_and_element_provenance; repro-pr-9993-cpp-index.py.
  const uint64_t radix = n > 1u && src[s.off] == '0' ? 8ULL : 10ULL;
  uint64_t v = 0ULL;
  for (uint32_t i = 0u; i < n; ++i) {
    if (!is_digit(src[s.off + i])) return false;
    uint64_t d = static_cast<uint64_t>(src[s.off + i] - '0');
    if (d >= radix || v > (0xFFFFFFFFFFFFFFFFULL - d) / radix) return false;
    v = v * radix + d;
  }
  *out = v;
  return true;
}

static inline bool is_simple_ident(const char* src, Slice s) {
  if (s.len == 0u || !is_alpha(src[s.off])) return false;
  for (uint32_t i = 1u; i < s.len; ++i) {
    if (!is_ident_char(src[s.off + i])) return false;
  }
  return !is_keyword(src, s);
}

static uint32_t match_delim(const char* src, uint32_t len, uint32_t open_pos, char open_ch, char close_ch) {
  if (open_pos >= len || src[open_pos] != open_ch) return len;
  uint32_t depth = 0u;
  for (uint32_t i = open_pos; i < len; ++i) {
    char c = src[i];
    if (c == '"' || c == '\'') {
      char q = c;
      ++i;
      while (i < len) {
        if (src[i] == '\\') {
          i += 2u;
          continue;
        }
        if (src[i] == q) break;
        ++i;
      }
      continue;
    }
    if (c == '/' && i + 1u < len && src[i + 1u] == '/') {
      i += 2u;
      while (i < len && src[i] != '\n') ++i;
      continue;
    }
    if (c == '/' && i + 1u < len && src[i + 1u] == '*') {
      i += 2u;
      while (i + 1u < len && !(src[i] == '*' && src[i + 1u] == '/')) ++i;
      ++i;
      continue;
    }
    if (c == open_ch) {
      ++depth;
    } else if (c == close_ch) {
      --depth;
      if (depth == 0u) return i;
    }
  }
  return len;
}

static Slice strip_outer_parens(const char* src, Slice s) {
  s = trim_slice(src, s.off, s.off + s.len);
  while (s.len >= 2u && src[s.off] == '(') {
    uint32_t close = match_delim(src, s.off + s.len, s.off, '(', ')');
    if (close != s.off + s.len - 1u) break;
    s = trim_slice(src, s.off + 1u, close);
  }
  return s;
}

// Strip leading `(uintptr_t)` / `(uint64)` / `(uint64_t)` / `(char *)` / `(uint8_t *)` casts.
// Sets `*out_had_byte_cast = true` if at least one byte-unit cast was stripped.
static Slice unwrap_int64_casts(const char* src, Slice s, bool* out_had_byte_cast = nullptr) {
  s = strip_outer_parens(src, s);
  bool had_cast = false;
  for (;;) {
    if (s.len < 4u || src[s.off] != '(') break;
    uint32_t close = match_delim(src, s.off + s.len, s.off, '(', ')');
    if (close >= s.off + s.len - 1u) break;
    Slice cast_ty = trim_slice(src, s.off + 1u, close);
    if (!is_cast_int64_prefix(src, cast_ty) && !is_byte_ptr_cast(src, cast_ty)) break;
    Slice rest = trim_slice(src, close + 1u, s.off + s.len);
    if (rest.len == 0u) break;
    if (src[rest.off] == '(') {
      uint32_t rc = match_delim(src, rest.off + rest.len, rest.off, '(', ')');
      if (rc != rest.off + rest.len - 1u) {
        Slice next_cast = trim_slice(src, rest.off + 1u, rc);
        if (is_cast_int64_prefix(src, next_cast) || is_byte_ptr_cast(src, next_cast)) {
          had_cast = true;
          s = rest;
          continue;
        }
        break;
      }
      had_cast = true;
      s = strip_outer_parens(src, rest);
      continue;
    }
    if (is_simple_ident(src, rest)) {
      had_cast = true;
      s = rest;
      continue;
    }
    if (src[rest.off] == '&') {
      Slice after_amp = trim_slice(src, rest.off + 1u, rest.off + rest.len);
      if (is_simple_ident(src, after_amp)) {
        had_cast = true;
        s = rest;
        continue;
      }
    }
    break;
  }
  if (out_had_byte_cast) *out_had_byte_cast = had_cast;
  return s;
}

static Slice unwrap_index_casts(const char* src, Slice s) {
  s = strip_outer_parens(src, s);
  for (;;) {
    if (s.len < 4u || src[s.off] != '(') break;
    uint32_t close = match_delim(src, s.off + s.len, s.off, '(', ')');
    if (close >= s.off + s.len - 1u) break;
    Slice cast_ty = trim_slice(src, s.off + 1u, close);
    if (!is_cast_index_int_prefix(src, cast_ty)) break;
    Slice rest = trim_slice(src, close + 1u, s.off + s.len);
    if (rest.len == 0u) break;
    if (src[rest.off] == '(') {
      uint32_t rc = match_delim(src, rest.off + rest.len, rest.off, '(', ')');
      if (rc != rest.off + rest.len - 1u) {
        Slice next_cast = trim_slice(src, rest.off + 1u, rc);
        if (is_cast_index_int_prefix(src, next_cast)) {
          s = rest;
          continue;
        }
        break;
      }
      s = strip_outer_parens(src, rest);
      continue;
    }
    if (is_simple_ident(src, rest)) {
      s = rest;
      continue;
    }
    break;
  }
  return s;
}

static bool match_alloc_call(const char* src, Slice raw, Slice* out_call) {
  Slice s = strip_outer_parens(src, raw);
  for (;;) {
    if (s.len < 4u || src[s.off] != '(') break;
    uint32_t close = match_delim(src, s.off + s.len, s.off, '(', ')');
    if (close >= s.off + s.len - 1u) break;
    Slice cast_ty = trim_slice(src, s.off + 1u, close);
    if (!is_cast_int64_prefix(src, cast_ty) && !is_void_ptr_cast(src, cast_ty)) break;
    s = strip_outer_parens(src, trim_slice(src, close + 1u, s.off + s.len));
  }
  uint32_t id_end = s.off;
  while (id_end < s.off + s.len && is_ident_char(src[id_end])) ++id_end;
  Slice fn = {s.off, id_end - s.off};
  if (!slice_eq_cstr(src, fn, "malloc") &&
      !slice_eq_cstr(src, fn, "calloc") &&
      !slice_eq_cstr(src, fn, "realloc")) {
    return false;
  }
  uint32_t open = id_end;
  while (open < s.off + s.len && is_ws(src[open])) ++open;
  if (open >= s.off + s.len || src[open] != '(') return false;
  uint32_t close = match_delim(src, s.off + s.len, open, '(', ')');
  if (close != s.off + s.len - 1u) return false;
  if (out_call) *out_call = s;
  return true;
}

static bool split_top_binary(const char* src, Slice s, char op1, char op2, Slice* lhs, Slice* rhs) {
  uint32_t depth = 0u;
  uint32_t end = s.off + s.len;
  for (uint32_t i = s.off; i < end; ++i) {
    char c = src[i];
    if (c == '"' || c == '\'') {
      char q = c;
      ++i;
      while (i < end) {
        if (src[i] == '\\') { i += 2u; continue; }
        if (src[i] == q) break;
        ++i;
      }
      continue;
    }
    if (c == '(' || c == '[' || c == '{') { ++depth; continue; }
    if (c == ')' || c == ']' || c == '}') { if (depth > 0u) --depth; continue; }
    if (depth != 0u) continue;
    if (c == op1) {
      if (op2 != '\0') {
        if (i + 1u < end && src[i + 1u] == op2) {
          if (op1 == '<' && i + 2u < end && src[i + 2u] == '=') { ++i; continue; }
          *lhs = trim_slice(src, s.off, i);
          *rhs = trim_slice(src, i + 2u, end);
          return lhs->len > 0u && rhs->len > 0u;
        }
      } else {
        if (i + 1u < end && (src[i + 1u] == op1 || src[i + 1u] == '=' || (op1 == '-' && src[i + 1u] == '>'))) {
          ++i;
          continue;
        }
        Slice left = trim_slice(src, s.off, i);
        if (left.len == 0u) continue;
        char last = src[left.off + left.len - 1u];
        if (last == '+' || last == '-' || last == '*' || last == '/' || last == '%' ||
            last == '&' || last == '|' || last == '^' || last == '!' || last == '<' ||
            last == '>' || last == '=' || last == '?' || last == ':' || last == ',' || last == '(') {
          continue;
        }
        Slice right = trim_slice(src, i + 1u, end);
        if (right.len == 0u) continue;
        *lhs = left;
        *rhs = right;
        return true;
      }
    }
  }
  return false;
}

static bool has_lower_prec_than_mul(const char* src, Slice s) {
  uint32_t depth = 0u;
  uint32_t end = s.off + s.len;
  for (uint32_t i = s.off; i < end; ++i) {
    char c = src[i];
    if (c == '(' || c == '[' || c == '{') { ++depth; continue; }
    if (c == ')' || c == ']' || c == '}') { if (depth > 0u) --depth; continue; }
    if (depth != 0u) continue;
    if (c == '+' || c == '-' || c == '<' || c == '>' || c == '&' || c == '|' ||
        c == '^' || c == '?' || c == ':' || c == '=' || c == ',') {
      if (i == s.off && (c == '+' || c == '-' || c == '&')) continue;
      if (c == '-' && i + 1u < end && src[i + 1u] == '>') { ++i; continue; }
      return true;
    }
  }
  return false;
}

struct VarEntry {
  Slice name;
  Slice type_span;
  uint32_t decl_line_start;
  uint32_t decl_line_end;
  Slice alloc_init_span;
  Slice alloc_call_span;
  bool is_param;
  bool is_typed_ptr;
  bool is_typed_array;
  bool is_void_ptr;
  bool is_u64_int;
  bool is_u64_candidate;
  bool is_const;
  bool disqualified;
  uint8_t elem_size;
  bool elem_is_float;
  SignKind elem_sign_kind;
  Slice inferred_type;
  uint32_t deref_count;
  bool promoted;
};

struct AllocRewrite {
  uint16_t var_idx;
  Slice rhs_span;
  Slice call_span;
};

struct FreeCastRewrite {
  uint16_t var_idx;
  Slice arg_span;
};

enum class EditKind : uint8_t {
  DEREF_ZERO,      // *p
  DEREF_CONST_IDX, // p[N]
  DEREF_EXPR_IDX,  // p[expr]
  DEREF_SHIFT_IDX, // p[expr << rem]
  DEREF_MUL_IDX,   // p[expr * q]
  RETYPE_VAR,      // replace `uint64` with `T *`
  STRIP_ALLOC_CAST,// replace `(uint64)(uintptr_t)malloc(...)` with `malloc(...)`
  SIMPLIFY_FREE,   // replace `(void *)(uintptr_t)v` inside `free(...)` with `v`
  SIMPLIFY_ZERO_OFF_DEREF, // replace `*(T *)((uint8_t *)p + 0)` with `*(T *)p`
  CAST_PTR_ZERO,           // *(T *)base
  CAST_PTR_CONST_IDX,      // ((T *)base)[N] (supports negative N via is_neg)
  CAST_PTR_EXPR_IDX,       // ((T *)base)[expr]
  CAST_PTR_SHIFT_IDX,      // ((T *)base)[expr << rem]
  CAST_PTR_MUL_IDX,        // ((T *)base)[expr * q]
  CAST_PTR_UNALIGNED_IDX,  // *(T *)&((unsigned char *)base)[off]
};

struct Edit {
  uint32_t start;
  uint32_t end;
  EditKind kind;
  uint16_t var_idx;
  uint64_t num_val;
  Slice expr;
  Slice base_expr;
  Slice cast_type_span;
  Slice var_name;
  Slice inferred_type;
  bool is_neg;
  bool base_is_byte_ptr;
};

static int32_t find_var(const char* src, const VarEntry* vars, uint32_t var_count, Slice name) {
  for (uint32_t i = 0u; i < var_count; ++i) {
    if (slice_eq(src, vars[i].name, name)) return static_cast<int32_t>(i);
  }
  return -1;
}

struct FuncSpan {
  uint32_t sig_start;
  uint32_t sig_open_paren;
  uint32_t sig_close_paren;
  uint32_t body_open_brace;
  uint32_t body_close_brace;
};

static bool find_next_function_span(const char* src, uint32_t len, uint32_t search_from, FuncSpan* out) {
  uint32_t pos = search_from;
  while (pos < len) {
    uint32_t line_start = pos;
    uint32_t line_end = pos;
    while (line_end < len && src[line_end] != '\n') ++line_end;
    pos = (line_end < len) ? (line_end + 1u) : len;

    Slice line = trim_slice(src, line_start, line_end);
    if (line.len == 0u) continue;
    char c0 = src[line.off];
    if (c0 == '#' || c0 == '/' || c0 == '*' || c0 == '{' || c0 == '}') continue;
    if (slice_starts_with(src, line, "typedef") || slice_starts_with(src, line, "extern") ||
        slice_starts_with(src, line, "struct ") || slice_starts_with(src, line, "union ")) {
      continue;
    }
    if (src[line.off + line.len - 1u] == ';') continue;

    uint32_t close_paren = len;
    uint32_t brace_pos = len;
    uint32_t tail = line.off + line.len;
    if (src[tail - 1u] == '{') {
      brace_pos = tail - 1u;
      Slice before_brace = trim_slice(src, line.off, brace_pos);
      if (before_brace.len > 0u && src[before_brace.off + before_brace.len - 1u] == ')') {
        close_paren = before_brace.off + before_brace.len - 1u;
      }
    } else if (src[tail - 1u] == ')') {
      close_paren = tail - 1u;
      uint32_t scan = pos;
      while (scan < len) {
        uint32_t nl = scan;
        while (nl < len && src[nl] != '\n') ++nl;
        Slice next_line = trim_slice(src, scan, nl);
        if (next_line.len > 0u) {
          if (src[next_line.off] == '{') brace_pos = next_line.off;
          break;
        }
        scan = (nl < len) ? (nl + 1u) : len;
      }
    }
    if (close_paren >= len || brace_pos >= len) continue;

    uint32_t depth = 0u;
    uint32_t open_paren = len;
    for (uint32_t i = close_paren + 1u; i > line.off; --i) {
      char ch = src[i - 1u];
      if (ch == ')') ++depth;
      else if (ch == '(') {
        --depth;
        if (depth == 0u) {
          open_paren = i - 1u;
          break;
        }
      }
    }
    if (open_paren >= len || open_paren <= line.off) continue;

    Slice head = trim_slice(src, line.off, open_paren);
    uint32_t id_end = head.off + head.len;
    uint32_t id_start = id_end;
    while (id_start > head.off && is_ident_char(src[id_start - 1u])) --id_start;
    Slice fn_name = {id_start, id_end - id_start};
    if (!is_simple_ident(src, fn_name)) continue;

    uint32_t close_brace = match_delim(src, len, brace_pos, '{', '}');
    if (close_brace >= len) continue;

    if (slice_starts_with(src, fn_name, "__hex_")) {
      pos = close_brace + 1u;
      continue;
    }

    out->sig_start = line.off;
    out->sig_open_paren = open_paren;
    out->sig_close_paren = close_paren;
    out->body_open_brace = brace_pos;
    out->body_close_brace = close_brace;
    return true;
  }
  return false;
}

static void parse_signature_params(
    const char* src,
    const FuncSpan& span,
    bool readable_mode,
    VarEntry* vars,
    uint32_t* var_count) {
  Slice inner = trim_slice(src, span.sig_open_paren + 1u, span.sig_close_paren);
  if (inner.len == 0u || slice_eq_cstr(src, inner, "void")) return;

  uint32_t p = inner.off;
  uint32_t end = inner.off + inner.len;
  while (p < end && *var_count < kMaxVars) {
    uint32_t seg_start = p;
    uint32_t depth = 0u;
    while (p < end) {
      char c = src[p];
      if (c == '(' || c == '[') ++depth;
      else if (c == ')' || c == ']') { if (depth > 0u) --depth; }
      else if (depth == 0u && c == ',') break;
      ++p;
    }
    Slice param = trim_slice(src, seg_start, p);
    if (p < end && src[p] == ',') ++p;
    if (param.len == 0u || slice_eq_cstr(src, param, "...")) continue;

    uint32_t pend = param.off + param.len;
    uint32_t id_start = pend;
    while (id_start > param.off && is_ident_char(src[id_start - 1u])) --id_start;
    Slice name = {id_start, pend - id_start};
    if (!is_simple_ident(src, name)) continue;

    Slice ty = trim_slice(src, param.off, id_start);
    if (ty.len == 0u) continue;

    VarEntry entry{};
    entry.name = name;
    entry.type_span = ty;
    entry.decl_line_start = span.sig_start;
    entry.decl_line_end = span.sig_close_paren + 1u;
    entry.is_param = true;

    if (src[ty.off + ty.len - 1u] == '*') {
      Slice before_star = trim_slice(src, ty.off, ty.off + ty.len - 1u);
      if (before_star.len > 0u && src[before_star.off + before_star.len - 1u] != '*') {
        ElemTypeInfo et{};
        if (parse_elem_type(src, before_star, &et)) {
          entry.is_typed_ptr = true;
          entry.is_const = et.is_const;
          entry.elem_size = et.size;
          entry.elem_is_float = et.is_float;
          entry.elem_sign_kind = et.sign_kind;
          vars[(*var_count)++] = entry;
        } else if (norm_type_eq(src, before_star, "void") || norm_type_eq(src, before_star, "const void")) {
          entry.is_void_ptr = true;
          entry.is_const = norm_type_eq(src, before_star, "const void");
          vars[(*var_count)++] = entry;
        }
      }
    } else if (is_u64_int_type(src, ty)) {
      entry.is_u64_int = true;
      entry.is_u64_candidate = readable_mode &&
                               !slice_eq_cstr(src, name, "sp") &&
                               !slice_eq_cstr(src, name, "stack_ptr");
      vars[(*var_count)++] = entry;
    }
  }
}

static void parse_local_decls(
    const char* src,
    const FuncSpan& span,
    bool readable_mode,
    VarEntry* vars,
    uint32_t* var_count) {
  uint32_t pos = span.body_open_brace + 1u;
  uint32_t end = span.body_close_brace;
  uint32_t brace_depth = 1u;

  while (pos < end && *var_count < kMaxVars) {
    uint32_t line_start = pos;
    uint32_t line_end = pos;
    while (line_end < end && src[line_end] != '\n') ++line_end;
    pos = (line_end < end) ? (line_end + 1u) : end;

    uint32_t code_end = line_end;
    for (uint32_t i = line_start; i < line_end; ++i) {
      if (src[i] == '/' && i + 1u < line_end && src[i + 1u] == '/') {
        code_end = i;
        break;
      }
    }
    Slice line = trim_slice(src, line_start, code_end);
    uint32_t line_depth = brace_depth;
    for (uint32_t i = line.off; i < line.off + line.len; ++i) {
      if (src[i] == '{') ++brace_depth;
      else if (src[i] == '}' && brace_depth > 0u) --brace_depth;
    }
    if (line_depth != 1u || line.len < 4u) continue;
    if (src[line.off + line.len - 1u] != ';') continue;

    Slice stmt = trim_slice(src, line.off, line.off + line.len - 1u);
    if (stmt.len == 0u) continue;

    uint32_t eq_pos = stmt.off + stmt.len;
    bool has_top_comma = false;
    {
      uint32_t d = 0u;
      for (uint32_t i = stmt.off; i < stmt.off + stmt.len; ++i) {
        char c = src[i];
        if (c == '(' || c == '[' || c == '{') ++d;
        else if (c == ')' || c == ']' || c == '}') { if (d > 0u) --d; }
        else if (d == 0u) {
          if (c == '=' && eq_pos == stmt.off + stmt.len) {
            if (i + 1u < stmt.off + stmt.len && src[i + 1u] == '=') { ++i; continue; }
            eq_pos = i;
          } else if (c == ',') {
            has_top_comma = true;
            break;
          }
        }
      }
    }
    if (has_top_comma) {
      // Handle multi-declarator `uint64 var1, var2, var3 = 0;` so all vars are registered as `is_u64_int`.
      uint32_t first_stop = stmt.off + stmt.len;
      {
        uint32_t d = 0u;
        for (uint32_t i = stmt.off; i < stmt.off + stmt.len; ++i) {
          char c = src[i];
          if (c == '(' || c == '[' || c == '{') ++d;
          else if (c == ')' || c == ']' || c == '}') { if (d > 0u) --d; }
          else if (d == 0u && (c == ',' || c == '=')) {
            if (c == '=' && i + 1u < stmt.off + stmt.len && src[i + 1u] == '=') { ++i; continue; }
            first_stop = i;
            break;
          }
        }
      }
      Slice first_lhs = trim_slice(src, stmt.off, first_stop);
      if (first_lhs.len > 0u && src[first_lhs.off + first_lhs.len - 1u] != ']') {
        uint32_t fend = first_lhs.off + first_lhs.len;
        uint32_t fid_start = fend;
        while (fid_start > first_lhs.off && is_ident_char(src[fid_start - 1u])) --fid_start;
        Slice first_name = {fid_start, fend - fid_start};
        Slice base_ty = trim_slice(src, first_lhs.off, fid_start);
        Slice shared_base_ty = base_ty;
        bool first_has_star = false;
        bool multi_ptr_star = false;
        if (base_ty.len >= 2u && src[base_ty.off + base_ty.len - 1u] == '*') {
          Slice before_star = trim_slice(src, base_ty.off, base_ty.off + base_ty.len - 1u);
          if (before_star.len > 0u && src[before_star.off + before_star.len - 1u] != '*') {
            shared_base_ty = before_star;
            first_has_star = true;
          } else {
            multi_ptr_star = true;
          }
        }
        const bool is_u64_base = !first_has_star && !multi_ptr_star && is_u64_int_type(src, shared_base_ty);
        bool can_have_ptr = false;
        bool ptr_is_void = false;
        bool ptr_is_const = false;
        ElemTypeInfo ptr_elem{};
        if (!multi_ptr_star) {
          if (parse_elem_type(src, shared_base_ty, &ptr_elem)) {
            can_have_ptr = true;
            ptr_is_const = ptr_elem.is_const;
          } else if (norm_type_eq(src, shared_base_ty, "void") || norm_type_eq(src, shared_base_ty, "const void")) {
            can_have_ptr = true;
            ptr_is_void = true;
            ptr_is_const = norm_type_eq(src, shared_base_ty, "const void");
          }
        }
        if (is_simple_ident(src, first_name) && (is_u64_base || can_have_ptr)) {
          uint32_t p = first_lhs.off + base_ty.len;
          uint32_t send = stmt.off + stmt.len;
          bool first_item = true;
          while (p < send && *var_count < kMaxVars) {
            uint32_t seg = p;
            uint32_t d = 0u;
            while (p < send) {
              char c = src[p];
              if (c == '(' || c == '[' || c == '{') ++d;
              else if (c == ')' || c == ']' || c == '}') { if (d > 0u) --d; }
              else if (d == 0u && c == ',') break;
              ++p;
            }
            Slice item = trim_slice(src, seg, p);
            if (p < send && src[p] == ',') ++p;
            uint32_t eq = item.off + item.len;
            for (uint32_t j = item.off; j < item.off + item.len; ++j) {
              if (src[j] == '=') { eq = j; break; }
            }
            Slice nm = trim_slice(src, item.off, eq);
            bool item_has_star = first_item ? first_has_star : false;
            first_item = false;
            if (!item_has_star && nm.len > 0u && src[nm.off] == '*') {
              item_has_star = true;
              nm = trim_slice(src, nm.off + 1u, nm.off + nm.len);
              if (nm.len > 0u && src[nm.off] == '*') continue;
            }
            if (item_has_star && !can_have_ptr) continue;
            if (!item_has_star && !is_u64_base) continue;
            if (is_simple_ident(src, nm) && !slice_starts_with(src, nm, "__hex_") &&
                find_var(src, vars, *var_count, nm) < 0) {
              VarEntry entry{};
              entry.name = nm;
              entry.type_span = shared_base_ty;
              entry.decl_line_start = line_start;
              entry.decl_line_end = line_end;
              if (!item_has_star) {
                entry.is_u64_int = true;
                entry.is_u64_candidate = false;
              } else if (ptr_is_void) {
                entry.is_void_ptr = true;
                entry.is_const = ptr_is_const;
              } else {
                entry.is_typed_ptr = true;
                entry.is_const = ptr_is_const;
                entry.elem_size = ptr_elem.size;
                entry.elem_is_float = ptr_elem.is_float;
                entry.elem_sign_kind = ptr_elem.sign_kind;
              }
              vars[(*var_count)++] = entry;
            }
          }
        }
      }
      continue;
    }

    Slice lhs = trim_slice(src, stmt.off, eq_pos);
    Slice init = (eq_pos < stmt.off + stmt.len)
                     ? trim_slice(src, eq_pos + 1u, stmt.off + stmt.len)
                     : Slice{0u, 0u};
    if (lhs.len == 0u) continue;

    // Single-dimension typed array declarations `T arr[N];` or `T arr[N] = ...;`
    if (src[lhs.off + lhs.len - 1u] == ']') {
      uint32_t rbrack = lhs.off + lhs.len - 1u;
      uint32_t lbrack = rbrack;
      while (lbrack > lhs.off && src[lbrack] != '[') --lbrack;
      if (src[lbrack] != '[') continue;
      Slice before_brack = trim_slice(src, lhs.off, lbrack);
      if (before_brack.len == 0u || src[before_brack.off + before_brack.len - 1u] == ']') {
        continue;
      }
      uint32_t id_end = before_brack.off + before_brack.len;
      uint32_t id_start = id_end;
      while (id_start > before_brack.off && is_ident_char(src[id_start - 1u])) --id_start;
      Slice name = {id_start, id_end - id_start};
      if (!is_simple_ident(src, name)) continue;
      if (slice_eq_cstr(src, name, "sp") || slice_starts_with(src, name, "__hex_")) continue;
      if (find_var(src, vars, *var_count, name) >= 0) continue;

      Slice ty = trim_slice(src, before_brack.off, id_start);
      ElemTypeInfo et{};
      if (parse_elem_type(src, ty, &et)) {
        VarEntry entry{};
        entry.name = name;
        entry.type_span = ty;
        entry.decl_line_start = line_start;
        entry.decl_line_end = line_end;
        entry.is_param = false;
        entry.is_typed_ptr = true;
        entry.is_typed_array = true;
        entry.is_const = et.is_const;
        entry.elem_size = et.size;
        entry.elem_is_float = et.is_float;
        entry.elem_sign_kind = et.sign_kind;
        vars[(*var_count)++] = entry;
      }
      continue;
    }

    uint32_t lend = lhs.off + lhs.len;
    uint32_t id_start = lend;
    while (id_start > lhs.off && is_ident_char(src[id_start - 1u])) --id_start;
    Slice name = {id_start, lend - id_start};
    if (!is_simple_ident(src, name)) continue;
    if (slice_starts_with(src, name, "__hex_")) continue;
    if (find_var(src, vars, *var_count, name) >= 0) continue;

    Slice ty = trim_slice(src, lhs.off, id_start);
    if (ty.len == 0u) continue;

    VarEntry entry{};
    entry.name = name;
    entry.type_span = ty;
    entry.decl_line_start = line_start;
    entry.decl_line_end = line_end;
    entry.is_param = false;

    if (src[ty.off + ty.len - 1u] == '*') {
      Slice before_star = trim_slice(src, ty.off, ty.off + ty.len - 1u);
      if (before_star.len > 0u && src[before_star.off + before_star.len - 1u] != '*') {
        ElemTypeInfo et{};
        if (parse_elem_type(src, before_star, &et)) {
          entry.is_typed_ptr = true;
          entry.is_const = et.is_const;
          entry.elem_size = et.size;
          entry.elem_is_float = et.is_float;
          entry.elem_sign_kind = et.sign_kind;
          vars[(*var_count)++] = entry;
        } else if (norm_type_eq(src, before_star, "void") || norm_type_eq(src, before_star, "const void")) {
          entry.is_void_ptr = true;
          entry.is_const = norm_type_eq(src, before_star, "const void");
          vars[(*var_count)++] = entry;
        }
      }
    } else if (is_u64_int_type(src, ty)) {
      entry.is_u64_int = true;
      if (!readable_mode) {
        vars[(*var_count)++] = entry;
        continue;
      }
      bool init_ok = true;
      if (init.len > 0u) {
        uint64_t lit = 0ULL;
        Slice alloc_call{};
        if (slice_eq_cstr(src, init, "NULL") || (parse_u64_lit(src, init, &lit) && lit == 0ULL)) {
          init_ok = true;
        } else if (match_alloc_call(src, init, &alloc_call)) {
          init_ok = true;
          if (alloc_call.off != init.off || alloc_call.len != init.len) {
            entry.alloc_init_span = init;
            entry.alloc_call_span = alloc_call;
          }
        } else {
          // D8-R1-002 (test_arm64_ptr_array_pass_native): q in
          // uint64_t p = q may remain an integer. Only the null and
          // allocation initializers above can survive a pointer retype.
          init_ok = false;
        }
      }
      if (slice_eq_cstr(src, name, "sp") || slice_eq_cstr(src, name, "stack_ptr")) {
        init_ok = false;
      }
      entry.is_u64_candidate = init_ok;
      vars[(*var_count)++] = entry;
    }
  }
}

struct DerefMatch {
  uint32_t span_start;
  uint32_t span_end;
  uint32_t var_pos;
  uint16_t var_idx;
  ElemTypeInfo elem;
  EditKind kind;
  uint64_t num_val;
  Slice expr;
  uint32_t cast_close_pos;
  bool had_byte_cast_zero;
  bool is_neg;
  bool is_cast_ptr;
  bool base_is_byte_ptr;
  Slice base_expr;
  Slice cast_type_span;
};

static inline uint8_t log2_size(uint8_t sz) {
  if (sz == 1u) return 0u;
  if (sz == 2u) return 1u;
  if (sz == 4u) return 2u;
  if (sz == 8u) return 3u;
  if (sz == 16u) return 4u;
  return 255u;
}

// Check if the deref at `[span_start, span_end)` is written to (LHS of assignment or ++/--),
// or immediately preceded by `/` (where `a/*p` would start a C block comment!) or `sizeof`.
static bool is_write_context(const char* src, uint32_t body_start, uint32_t body_end, uint32_t span_start, uint32_t span_end) {
  uint32_t a = span_end;
  while (a < body_end && is_space(src[a])) ++a;
  if (a < body_end) {
    char c = src[a];
    if (c == '=') {
      if (a + 1u >= body_end || src[a + 1u] != '=') return true;
    } else if ((c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == '&' || c == '|' || c == '^') &&
               a + 1u < body_end && src[a + 1u] == '=') {
      return true;
    } else if ((c == '<' || c == '>') && a + 2u < body_end && src[a + 1u] == c && src[a + 2u] == '=') {
      return true;
    } else if ((c == '+' || c == '-') && a + 1u < body_end && src[a + 1u] == c) {
      return true;
    }
  }
  uint32_t b = span_start;
  while (b > body_start && is_space(src[b - 1u])) --b;
  if (b >= body_start + 2u &&
      ((src[b - 1u] == '+' && src[b - 2u] == '+') || (src[b - 1u] == '-' && src[b - 2u] == '-'))) {
    return true;
  }
  return false;
}

static bool has_unsafe_left_context(const char* src, uint32_t body_start, uint32_t span_start) {
  // Prevent `a/` + `*p` -> `a/*p` (block comment start)
  if (span_start > body_start && src[span_start - 1u] == '/') return true;
  // Avoid rewriting inside `sizeof *(T *)p`
  uint32_t b = span_start;
  while (b > body_start && is_space(src[b - 1u])) --b;
  uint32_t kw_end = b;
  uint32_t kw_start = kw_end;
  while (kw_start > body_start && is_ident_char(src[kw_start - 1u])) --kw_start;
  if (kw_end > kw_start) {
    Slice kw = {kw_start, kw_end - kw_start};
    if (slice_eq_cstr(src, kw, "sizeof") || slice_eq_cstr(src, kw, "_Alignof") || slice_eq_cstr(src, kw, "typeof")) {
      return true;
    }
  }
  return false;
}

static bool is_wide_index_operand(
    const char* src,
    Slice raw,
    const VarEntry* vars,
    uint32_t var_count,
    bool require_unsigned = false) {
  auto matches = [&](Slice type) {
    if (!require_unsigned) return is_cast_int64_prefix(src, type);
    ElemTypeInfo et{};
    return parse_elem_type(src, type, &et) && et.size == 8u && et.sign_kind == SignKind::UNSIGNED;
  };
  Slice s = strip_outer_parens(src, raw);
  if (s.len == 0u) return false;
  if (src[s.off] == '(') {
    uint32_t close = match_delim(src, s.off + s.len, s.off, '(', ')');
    if (close < s.off + s.len - 1u) {
      Slice cast_ty = trim_slice(src, s.off + 1u, close);
      // PR #9993: in ((uint64_t)x ? (uint32_t)y : 0) or
      // ((uint64_t)x, (uint32_t)y), only x is widened. Keep the W
      // product/shift intact. See test_shift_and_element_provenance.
      Slice left{}, right{};
      if (split_top_binary(src, s, '?', '\0', &left, &right) ||
          split_top_binary(src, s, ',', '\0', &left, &right)) return false;
      return matches(cast_ty);
    }
  }
  if (is_simple_ident(src, s)) {
    for (uint32_t i = 0u; i < var_count; ++i) {
      if (slice_eq(src, vars[i].name, s)) {
        return (!require_unsigned && vars[i].is_u64_int) || matches(vars[i].type_span);
      }
    }
    return false;
  }
  if (!require_unsigned && is_digit(src[s.off])) {
    for (uint32_t i = s.off + s.len; i > s.off; --i) {
      char c = src[i - 1u];
      if (c == 'l' || c == 'L') return true;
      if (c != 'u' && c != 'U') break;
    }
  }
  return false;
}

static bool is_byte_global_addr(const char* src, uint32_t preamble_end, Slice s) {
  s = strip_outer_parens(src, s);
  if (s.len < 2u || src[s.off] != '&') return false;
  Slice gname = trim_slice(src, s.off + 1u, s.off + s.len);
  if (!is_simple_ident(src, gname)) return false;
  // Look for `uint8_t __hex_<gname>_buf` in the preamble before the function.
  for (uint32_t i = 0u; i + 14u + gname.len + 4u <= preamble_end; ++i) {
    if (src[i] == 'u' && slice_starts_with(src, {i, preamble_end - i}, "uint8_t __hex_")) {
      uint32_t p = i + 14u;
      if (p + gname.len + 4u <= preamble_end &&
          slice_eq(src, {p, gname.len}, gname) &&
          slice_starts_with(src, {p + gname.len, preamble_end - (p + gname.len)}, "_buf")) {
        return true;
      }
    }
  }
  return false;
}

// Check if `s` is a safe byte-unit base expression (e.g. `*(uint64 *)(...)`, `(stack_ptr + 40)`,
// `((uint64 *)stack_ptr)[3]`, `&global_3670`, etc.) when not a simple variable.
static bool is_byte_unit_expr(const char* src, uint32_t preamble_end, Slice s, const VarEntry* vars, uint32_t var_count) {
  s = strip_outer_parens(src, s);
  if (s.len == 0u) return false;
  // `*(uint64 *)...` / `*(uintptr_t *)...` / `*(uint8_t *)...`
  if (s.len > 5u && src[s.off] == '*' && src[s.off + 1u] == '(') {
    uint32_t cl = match_delim(src, s.off + s.len, s.off + 1u, '(', ')');
    if (cl < s.off + s.len) {
      Slice inner = trim_slice(src, s.off + 2u, cl);
      if (inner.len >= 2u && src[inner.off + inner.len - 1u] == '*') {
        Slice ty = trim_slice(src, inner.off, inner.off + inner.len - 1u);
        ElemTypeInfo et{};
        if (is_u64_int_type(src, ty) || (parse_elem_type(src, ty, &et) && et.size == 1u)) {
          return true;
        }
      }
    }
  }
  // `((uint64 *)base)[idx]` or `u64_arr[idx]`
  if (src[s.off + s.len - 1u] == ']') {
    uint32_t lb = s.off + s.len - 1u;
    uint32_t d = 1u;
    while (lb > s.off && d > 0u) {
      --lb;
      if (src[lb] == ']') ++d;
      else if (src[lb] == '[') --d;
    }
    if (d == 0u) {
      Slice base = trim_slice(src, s.off, lb);
      if (is_simple_ident(src, base)) {
        int32_t vi = find_var(src, vars, var_count, base);
        if (vi >= 0 && ((vars[vi].is_typed_ptr && vars[vi].elem_size == 8u && !vars[vi].elem_is_float) ||
                        (vars[vi].is_typed_ptr && vars[vi].elem_size == 1u))) {
          return true;
        }
      } else if (base.len >= 4u && src[base.off] == '(' && src[base.off + base.len - 1u] == ')') {
        Slice inner = strip_outer_parens(src, base);
        if (inner.len >= 4u && src[inner.off] == '(') {
          uint32_t cl = match_delim(src, inner.off + inner.len, inner.off, '(', ')');
          if (cl < inner.off + inner.len) {
            Slice cty = trim_slice(src, inner.off + 1u, cl);
            if (cty.len >= 2u && src[cty.off + cty.len - 1u] == '*') {
              Slice bt = trim_slice(src, cty.off, cty.off + cty.len - 1u);
              ElemTypeInfo et{};
              if (is_u64_int_type(src, bt) || (parse_elem_type(src, bt, &et) && et.size == 1u)) {
                return true;
              }
            }
          }
        }
      }
    }
  }
  // `(base + C)` where `base` is a `uint64` or byte-ptr var (e.g. `stack_ptr + 40`)
  Slice lhs{}, rhs{};
  if (split_top_binary(src, s, '+', '\0', &lhs, &rhs) ||
      split_top_binary(src, s, '-', '\0', &lhs, &rhs)) {
    Slice lb = unwrap_int64_casts(src, lhs);
    if (is_simple_ident(src, lb)) {
      int32_t vi = find_var(src, vars, var_count, lb);
      if (vi >= 0 && (vars[vi].is_u64_int || vars[vi].is_void_ptr || (vars[vi].is_typed_ptr && vars[vi].elem_size == 1u))) {
        return true;
      }
    }
  }
  if (is_byte_global_addr(src, preamble_end, s)) return true;
  return false;
}

// Parse `offset_expr` as a scaled byte offset (`byte_unit == true`) or element offset (`byte_unit == false`).
static bool is_pointer_or_array_ident(
    const char* src,
    Slice s,
    const VarEntry* vars,
    uint32_t var_count) {
  Slice inner = unwrap_index_casts(src, strip_outer_parens(src, s));
  if (!is_simple_ident(src, inner)) return false;
  const int32_t vi = find_var(src, vars, var_count, inner);
  return vi >= 0 && (vars[vi].is_typed_ptr || vars[vi].is_void_ptr || vars[vi].is_typed_array);
}

static bool match_offset_expr(
    const char* src,
    Slice offset_expr,
    uint8_t elem_size,
    bool byte_unit,
    bool allow_var_index,
    bool prefer_array_zero,
    bool is_sub_op,
    const VarEntry* vars,
    uint32_t var_count,
    EditKind* out_kind,
    uint64_t* out_num,
    Slice* out_expr) {
  Slice s = strip_outer_parens(src, offset_expr);
  if (s.len == 0u) return false;

  // 1. Constant offset `C`
  uint64_t lit = 0ULL;
  if (parse_u64_lit(src, s, &lit)) {
    if (lit == 0ULL) {
      *out_kind = prefer_array_zero ? EditKind::DEREF_CONST_IDX : EditKind::DEREF_ZERO;
      *out_num = 0ULL;
      *out_expr = {0u, 0u};
      return true;
    }
    if (!byte_unit) {
      if (is_sub_op) return false;
      *out_kind = EditKind::DEREF_CONST_IDX;
      *out_num = lit;
      *out_expr = {0u, 0u};
      return true;
    }
    if ((lit % static_cast<uint64_t>(elem_size)) != 0ULL) {
      *out_kind = EditKind::CAST_PTR_UNALIGNED_IDX;
      *out_num = lit;
      *out_expr = {0u, 0u};
      return true;
    }
    *out_kind = EditKind::DEREF_CONST_IDX;
    *out_num = lit / static_cast<uint64_t>(elem_size);
    *out_expr = {0u, 0u};
    return true;
  }

  if (is_sub_op) return false;

  // Element-unit simple identifier on already-typed `T *p`: `*(T *)(p + idx)` -> `p[idx]`
  if (!byte_unit) {
    if (is_simple_ident(src, s)) {
      *out_kind = EditKind::DEREF_EXPR_IDX;
      *out_num = 0ULL;
      *out_expr = s;
      return true;
    }
    return false;
  }

  // 2. Byte pointer (elem_size == 1): allow safe non-pointer index expressions even when !allow_var_index
  if (elem_size == 1u) {
    if (!allow_var_index) {
      bool safe = is_simple_ident(src, s);
      if (!safe && s.len >= 4u && src[s.off + s.len - 1u] == ']' &&
          src[s.off] != '&' && src[s.off] != '"' && !has_lower_prec_than_mul(src, s)) {
        safe = true;
      }
      if (!safe) return false;
      *out_kind = EditKind::DEREF_EXPR_IDX;
      *out_num = 0ULL;
      *out_expr = s;
      return true;
    }
    *out_kind = EditKind::DEREF_EXPR_IDX;
    *out_num = 0ULL;
    // PR #9993: p[(uint32_t)y] must select byte 1 for y=0x100000001.
    // See test_shift_and_element_provenance and repro-pr-9993-cpp-index.py.
    // Retain casts until the declaration-aware pass can check their type.
    *out_expr = s;
    return true;
  }

  // 3. Shift: `idx << k` (only when `sh_lhs` is 64-bit so shifting does not lose 32-bit wraparound)
  Slice sh_lhs{}, sh_rhs{};
  if (split_top_binary(src, s, '<', '<', &sh_lhs, &sh_rhs)) {
    uint64_t k = 0ULL;
    uint8_t lg = log2_size(elem_size);
    if (lg != 255u && parse_u64_lit(src, sh_rhs, &k) && k >= static_cast<uint64_t>(lg) && k < 64ULL &&
        is_wide_index_operand(src, sh_lhs, vars, var_count)) {
      uint64_t rem = k - static_cast<uint64_t>(lg);
      // PR #9993 B9/30: keep the shift operand's promotion when the
      // emitted index still shifts. For uint32_t x = 0x40000000, reducing
      // ((uint64_t)x << 4) / 4 to x << 2 gives zero, not 0x100000000.
      // See test_shift_and_element_provenance in test_arm64_ptr_array_pass_native.cpp.
      // Even with no residual shift, peeling the entire chain would
      // discard (uint32_t)y in (uint64_t)(uint32_t)y. Let the ordinary
      // cast pass remove redundant promotions only after forming the index.
      const Slice idx_clean = strip_outer_parens(src, sh_lhs);
      if (rem == 0ULL) {
        *out_kind = EditKind::DEREF_EXPR_IDX;
        *out_num = 0ULL;
        *out_expr = idx_clean;
      } else {
        *out_kind = EditKind::DEREF_SHIFT_IDX;
        *out_num = rem;
        *out_expr = idx_clean;
      }
      return true;
    }
  }

  // 4. Multiply: `idx * S` or `S * idx`
  if (!has_lower_prec_than_mul(src, s)) {
    Slice m_lhs{}, m_rhs{};
    if (split_top_binary(src, s, '*', '\0', &m_lhs, &m_rhs)) {
      uint64_t factor = 0ULL;
      Slice idx_raw{};
      bool ok = false;
      if (parse_u64_lit(src, m_rhs, &factor) && factor > 0ULL && (factor % elem_size) == 0ULL) {
        idx_raw = m_lhs;
        ok = true;
      } else if (parse_u64_lit(src, m_lhs, &factor) && factor > 0ULL && (factor % elem_size) == 0ULL) {
        idx_raw = m_rhs;
        ok = true;
      }
      if (ok) {
        // split_top_binary finds the first '*', not necessarily the
        // root. Multiplication, division and remainder associate left:
        // 8 * (uint64_t)x / 2 is not 8 * ((uint64_t)x / 2) for odd x.
        Slice lhs{}, rhs{};
        if (split_top_binary(src, idx_raw, '/', '\0', &lhs, &rhs) ||
            split_top_binary(src, idx_raw, '%', '\0', &lhs, &rhs) ||
            split_top_binary(src, idx_raw, '*', '\0', &lhs, &rhs)) return false;
        uint64_t q = factor / static_cast<uint64_t>(elem_size);
        // Like a shift, a narrow multiply can wrap before the address
        // addition. Retain the entire operand (including nested casts)
        // and do not rely on a literal suffix to widen a reduced product.
        // See test_shift_and_element_provenance (PR #9993, B9/30).
        // A reduced plain decimal scale must not turn a wide unsigned
        // multiplication (e.g. signed y * 8ULL) into signed overflow.
        const Slice scale = idx_raw.off == m_lhs.off ? m_rhs : m_lhs;
        const bool needs_unsigned = q > 1 &&
            (factor > 0xFFFFFFFFULL || is_wide_index_operand(src, scale, vars, var_count));
        if (!is_wide_index_operand(src, idx_raw, vars, var_count, needs_unsigned)) return false;
        const Slice idx_clean = strip_outer_parens(src, idx_raw);
        if (q == 1ULL) {
          *out_kind = EditKind::DEREF_EXPR_IDX;
          *out_num = 0ULL;
          *out_expr = idx_clean;
        } else {
          *out_kind = EditKind::DEREF_MUL_IDX;
          *out_num = q;
          *out_expr = idx_clean;
        }
        return true;
      }
    }
  }

  return false;
}

static int32_t match_base_var(
    const char* src,
    Slice raw,
    const VarEntry* vars,
    uint32_t var_count,
    uint32_t* out_var_pos,
    bool* out_is_addr_of,
    bool* out_had_byte_cast) {
  bool had_byte_cast = false;
  Slice s = unwrap_int64_casts(src, raw, &had_byte_cast);
  bool is_addr_of = false;
  if (s.len > 1u && src[s.off] == '&') {
    is_addr_of = true;
    s = trim_slice(src, s.off + 1u, s.off + s.len);
  }
  if (!is_simple_ident(src, s)) return -1;
  int32_t vidx = find_var(src, vars, var_count, s);
  if (vidx < 0) return -1;
  if (is_addr_of && !vars[vidx].is_typed_array) return -1;
  if (out_var_pos) *out_var_pos = s.off;
  if (out_is_addr_of) *out_is_addr_of = is_addr_of;
  if (out_had_byte_cast) *out_had_byte_cast = had_byte_cast;
  return vidx;
}

static bool try_parse_deref_at(
    const char* src,
    uint32_t body_start,
    uint32_t end_pos,
    uint32_t star_pos,
    const VarEntry* vars,
    uint32_t var_count,
    bool readable_mode,
    DerefMatch* out) {
  if (star_pos + 5u >= end_pos || src[star_pos] != '*' || src[star_pos + 1u] != '(') return false;
  if (has_unsafe_left_context(src, body_start, star_pos)) return false;

  uint32_t cast_close = match_delim(src, end_pos, star_pos + 1u, '(', ')');
  if (cast_close >= end_pos) return false;

  Slice cast_inner = trim_slice(src, star_pos + 2u, cast_close);
  if (cast_inner.len < 2u || src[cast_inner.off + cast_inner.len - 1u] != '*') return false;
  Slice type_raw = trim_slice(src, cast_inner.off, cast_inner.off + cast_inner.len - 1u);
  if (type_raw.len == 0u || src[type_raw.off + type_raw.len - 1u] == '*') return false;

  ElemTypeInfo elem{};
  if (!parse_elem_type(src, type_raw, &elem)) return false;

  uint32_t op_start = cast_close + 1u;
  while (op_start < end_pos && is_ws(src[op_start])) ++op_start;
  if (op_start >= end_pos) return false;

  // Skip leading `(uintptr_t)` / `(uint64)` / `(char *)` / `(uint8_t *)` casts before operand
  for (;;) {
    if (op_start >= end_pos || src[op_start] != '(') break;
    uint32_t c = match_delim(src, end_pos, op_start, '(', ')');
    if (c >= end_pos) break;
    Slice cty = trim_slice(src, op_start + 1u, c);
    if (!is_cast_int64_prefix(src, cty) && !is_byte_ptr_cast(src, cty)) break;
    uint32_t next = c + 1u;
    while (next < end_pos && is_ws(src[next])) ++next;
    if (next >= end_pos) break;
    op_start = next;
  }

  uint32_t op_end = op_start;
  bool parenthesized = false;
  if (src[op_start] == '(') {
    uint32_t c = match_delim(src, end_pos, op_start, '(', ')');
    if (c >= end_pos) return false;
    uint32_t after = c + 1u;
    while (after < end_pos && is_space(src[after])) ++after;
    if (after < end_pos &&
        (src[after] == '[' || src[after] == '(' || src[after] == '.' ||
         (src[after] == '-' && after + 1u < end_pos && src[after + 1u] == '>') ||
         (src[after] == '+' && after + 1u < end_pos && src[after + 1u] == '+') ||
         (src[after] == '-' && after + 1u < end_pos && src[after + 1u] == '-'))) {
      return false;
    }
    op_end = c + 1u;
    parenthesized = true;
  } else if (src[op_start] == '&') {
    uint32_t p = op_start + 1u;
    while (p < end_pos && is_space(src[p])) ++p;
    if (p >= end_pos || !is_alpha(src[p])) return false;
    op_end = p + 1u;
    while (op_end < end_pos && is_ident_char(src[op_end])) ++op_end;
    uint32_t after = op_end;
    while (after < end_pos && is_space(src[after])) ++after;
    if (after < end_pos &&
        (src[after] == '[' || src[after] == '(' || src[after] == '.' ||
         (src[after] == '-' && after + 1u < end_pos && src[after + 1u] == '>') ||
         (src[after] == '+' && after + 1u < end_pos && src[after + 1u] == '+') ||
         (src[after] == '-' && after + 1u < end_pos && src[after + 1u] == '-'))) {
      return false;
    }
  } else if (is_alpha(src[op_start])) {
    op_end = op_start + 1u;
    while (op_end < end_pos && is_ident_char(src[op_end])) ++op_end;
    uint32_t after = op_end;
    while (after < end_pos && is_space(src[after])) ++after;
    if (after < end_pos &&
        (src[after] == '[' || src[after] == '(' || src[after] == '.' ||
         (src[after] == '-' && after + 1u < end_pos && src[after + 1u] == '>') ||
         (src[after] == '+' && after + 1u < end_pos && src[after + 1u] == '+') ||
         (src[after] == '-' && after + 1u < end_pos && src[after + 1u] == '-'))) {
      return false;
    }
  } else {
    return false;
  }

  Slice operand = unwrap_int64_casts(src, {op_start, op_end - op_start});
  if (operand.len == 0u) return false;

  // Case A: Direct variable `p` or `&arr` (zero offset)
  {
    uint32_t vpos = 0u;
    bool is_addr_of = false;
    bool had_byte_cast = false;
    int32_t vidx = match_base_var(src, operand, vars, var_count, &vpos, &is_addr_of, &had_byte_cast);
    if (vidx >= 0) {
      if (vars[vidx].is_const && is_write_context(src, body_start, end_pos, star_pos, op_end)) {
        return false;
      }
      out->span_start = star_pos;
      out->span_end = op_end;
      out->var_pos = vpos;
      out->var_idx = static_cast<uint16_t>(vidx);
      out->elem = elem;
      out->kind = (vars[vidx].is_typed_array && is_addr_of) ? EditKind::DEREF_CONST_IDX : EditKind::DEREF_ZERO;
      out->num_val = 0ULL;
      out->expr = {0u, 0u};
      return true;
    }
  }

  // Case B: Additive/subtractive expression `base + off`, `off + base`, or `base - C`
  if (!parenthesized) return false;
  Slice add_lhs{}, add_rhs{};
  bool is_sub_op = false;
  if (!split_top_binary(src, operand, '+', '\0', &add_lhs, &add_rhs)) {
    if (!split_top_binary(src, operand, '-', '\0', &add_lhs, &add_rhs)) return false;
    is_sub_op = true;
  }

  uint32_t vpos = 0u;
  bool is_addr_of = false;
  bool had_byte_cast = false;
  Slice off_expr{};
  int32_t vidx = match_base_var(src, add_lhs, vars, var_count, &vpos, &is_addr_of, &had_byte_cast);
  if (vidx >= 0) {
    off_expr = add_rhs;
    if (!is_sub_op && !vars[vidx].is_typed_ptr && !vars[vidx].is_void_ptr && !vars[vidx].is_typed_array) {
      uint32_t rhs_vpos = 0u;
      bool rhs_addr_of = false;
      bool rhs_byte_cast = false;
      const int32_t rhs_vidx = match_base_var(src, add_rhs, vars, var_count, &rhs_vpos, &rhs_addr_of, &rhs_byte_cast);
      if (rhs_vidx >= 0 && (vars[rhs_vidx].is_typed_ptr || vars[rhs_vidx].is_void_ptr || vars[rhs_vidx].is_typed_array)) {
        vidx = rhs_vidx;
        vpos = rhs_vpos;
        is_addr_of = rhs_addr_of;
        had_byte_cast = rhs_byte_cast;
        off_expr = add_lhs;
      }
    }
  } else if (!is_sub_op) {
    vidx = match_base_var(src, add_rhs, vars, var_count, &vpos, &is_addr_of, &had_byte_cast);
    if (vidx >= 0) off_expr = add_lhs;
  }

  if (vidx >= 0) {
    const VarEntry& v = vars[vidx];
    if (v.is_const && is_write_context(src, body_start, end_pos, star_pos, op_end)) {
      return false;
    }
    if (is_addr_of && !had_byte_cast) return false;

    // Treat `void *` pointer arithmetic as byte-unit (GNU extension in decompiled IR)
    // and rewrite it to standard C11 `((T *)v)[idx]` / `*(T *)&((unsigned char *)v)[off]`.
    const bool byte_unit = v.is_u64_int || v.is_void_ptr || had_byte_cast;

    EditKind kind = EditKind::DEREF_ZERO;
    uint64_t num_val = 0ULL;
    Slice idx_expr{0u, 0u};
    if (!match_offset_expr(src, off_expr, elem.size, byte_unit, readable_mode, v.is_typed_array, is_sub_op, vars, var_count, &kind, &num_val, &idx_expr)) {
      return false;
    }
    if ((kind == EditKind::DEREF_EXPR_IDX || kind == EditKind::DEREF_SHIFT_IDX || kind == EditKind::DEREF_MUL_IDX) &&
        is_pointer_or_array_ident(src, idx_expr, vars, var_count)) {
      return false;
    }

    // Determine whether this variable can use bare `v[idx]` or needs `((T *)v)[idx]`
    const bool const_ok = !(v.is_const && !elem.is_const);
    const bool direct_typed = v.is_typed_ptr && const_ok &&
        v.elem_size == elem.size && v.elem_is_float == elem.is_float &&
        v.elem_sign_kind == elem.sign_kind;

    // Local typed array `T stack_buf[N]` indexing across power-of-2 elem_size in {1, 2, 4, 8, 16} (strict C11 safe)
    const uint8_t v_shift = log2_size(v.elem_size);
    const bool is_pow2_local_array = v.is_typed_array && v_shift != 255u && const_ok;
    if (v.is_typed_array && (kind == EditKind::CAST_PTR_UNALIGNED_IDX || is_sub_op)) {
      return false;
    }
    bool can_cast_array = false;
    if (!direct_typed && is_pow2_local_array) {
      const uint8_t t_shift = log2_size(elem.size);
      if (elem.size == 0u || t_shift == 255u) return false;
      if (!byte_unit) {
        // `*(T *)(stack_buf + K)`: non-negative constant literal K only, shift-only overflow/alignment/scaling
        if (kind != EditKind::DEREF_CONST_IDX) return false;
        if (v_shift > 0u && (num_val >> (64u - v_shift)) != 0ULL) return false;
        const uint64_t byte_off = num_val << v_shift;
        if (t_shift > 0u && (byte_off & ((1ULL << t_shift) - 1ULL)) != 0ULL) return false;
        num_val = byte_off >> t_shift;
        can_cast_array = true;
      } else {
        // `*(T *)((uintptr_t)stack_buf + B)` or `+ (idx << S)` / `+ idx * sizeof(T)`
        // Note: `match_offset_expr` already scales `num_val = B / elem.size` for `DEREF_CONST_IDX`.
        // Reject bare narrow (< 64-bit) integer cast on shift/mul index operand to avoid 32-bit wraparound divergence
        if (kind == EditKind::DEREF_EXPR_IDX || kind == EditKind::DEREF_SHIFT_IDX || kind == EditKind::DEREF_MUL_IDX) {
          Slice ix = strip_outer_parens(src, idx_expr);
          if (ix.len >= 3u && src[ix.off] == '(') {
            uint32_t close = ix.off + 1u;
            const uint32_t ix_end = ix.off + ix.len;
            while (close < ix_end && src[close] != ')' && src[close] != '(') ++close;
            if (close < ix_end && src[close] == ')') {
              ElemTypeInfo ct{};
              if (parse_elem_type(src, trim_slice(src, ix.off + 1u, close), &ct) && !ct.is_float && ct.size < 8u) {
                return false;
              }
            }
          }
        }
        can_cast_array = true;
      }
    }

    const bool can_cast_ptr = (!direct_typed && !v.is_typed_array && byte_unit &&
                               (v.is_u64_int || v.is_void_ptr || (v.is_typed_ptr && v.elem_size == 1u))) ||
                              can_cast_array;

    if (!direct_typed && !v.is_u64_candidate && !can_cast_ptr) return false;

    out->span_start = star_pos;
    out->span_end = op_end;
    out->var_pos = vpos;
    out->var_idx = static_cast<uint16_t>(vidx);
    out->elem = elem;
    out->kind = kind;
    out->num_val = num_val;
    out->expr = idx_expr;
    out->cast_close_pos = cast_close;
    out->had_byte_cast_zero = (had_byte_cast && !is_addr_of && kind == EditKind::DEREF_ZERO);
    out->is_neg = is_sub_op;
    out->is_cast_ptr = (kind == EditKind::CAST_PTR_UNALIGNED_IDX) || (!direct_typed && can_cast_ptr);
    // D8-R1-003 (test_arm64_ptr_array_pass_native): use &p[1] for
    // const byte pointers. Never introduce a cast discarding const.
    out->base_is_byte_ptr = v.is_typed_ptr && v.elem_size == 1u;
    if (kind == EditKind::CAST_PTR_UNALIGNED_IDX && v.is_const &&
        (!elem.is_const || !out->base_is_byte_ptr)) return false;
    out->base_expr = v.name;
    out->cast_type_span = trim_slice(src, star_pos + 2u, cast_close);
    return true;
  }

  // Fallback: arbitrary byte-unit base expression (e.g. `*(uint64 *)(stack_ptr + 24)`, `(stack_ptr + 40)`)
  bool expr_byte_cast = false;
  Slice base_unwrapped = unwrap_int64_casts(src, add_lhs, &expr_byte_cast);
  if (expr_byte_cast || is_byte_unit_expr(src, body_start, base_unwrapped, vars, var_count)) {
    EditKind kind = EditKind::DEREF_ZERO;
    uint64_t num_val = 0ULL;
    Slice idx_expr{0u, 0u};
    if (!match_offset_expr(src, add_rhs, elem.size, true, readable_mode, false, is_sub_op, vars, var_count, &kind, &num_val, &idx_expr)) {
      return false;
    }
    if ((kind == EditKind::DEREF_EXPR_IDX || kind == EditKind::DEREF_SHIFT_IDX || kind == EditKind::DEREF_MUL_IDX) &&
        is_pointer_or_array_ident(src, idx_expr, vars, var_count)) {
      return false;
    }
    out->span_start = star_pos;
    out->span_end = op_end;
    out->var_pos = base_unwrapped.off;
    out->var_idx = 0xFFFFu;
    out->elem = elem;
    out->kind = kind;
    out->num_val = num_val;
    out->expr = idx_expr;
    out->cast_close_pos = cast_close;
    out->had_byte_cast_zero = false;
    out->is_neg = is_sub_op;
    out->is_cast_ptr = true;
    out->base_expr = base_unwrapped;
    out->cast_type_span = trim_slice(src, star_pos + 2u, cast_close);
    return true;
  }
  return false;
}

static bool is_null_check_occurrence(const char* src, uint32_t body_start, uint32_t body_end, uint32_t id_start, uint32_t id_end) {
  uint32_t a = id_end;
  while (a < body_end && is_space(src[a])) ++a;
  uint32_t b = id_start;
  while (b > body_start && is_space(src[b - 1u])) --b;

  if (a + 1u < body_end && (src[a] == '=' || src[a] == '!') && src[a + 1u] == '=') {
    uint32_t r = a + 2u;
    while (r < body_end && is_space(src[r])) ++r;
    uint32_t r_end = r;
    while (r_end < body_end && is_ident_char(src[r_end])) ++r_end;
    Slice rhs = {r, r_end - r};
    uint64_t lit = 0ULL;
    if (slice_eq_cstr(src, rhs, "NULL") || (parse_u64_lit(src, rhs, &lit) && lit == 0ULL)) {
      if (b == body_start || src[b - 1u] == '(' || src[b - 1u] == ',' || src[b - 1u] == '&' ||
          src[b - 1u] == '|' || src[b - 1u] == '?' || src[b - 1u] == ':' || src[b - 1u] == '!' ||
          src[b - 1u] == '=' || src[b - 1u] == '\n') {
        return true;
      }
    }
  }

  if (b >= body_start + 2u && src[b - 1u] == '=' && (src[b - 2u] == '=' || src[b - 2u] == '!')) {
    uint32_t l_end = b - 2u;
    while (l_end > body_start && is_space(src[l_end - 1u])) --l_end;
    uint32_t l_start = l_end;
    while (l_start > body_start && is_ident_char(src[l_start - 1u])) --l_start;
    Slice lhs = {l_start, l_end - l_start};
    uint64_t lit = 0ULL;
    if (slice_eq_cstr(src, lhs, "NULL") || (parse_u64_lit(src, lhs, &lit) && lit == 0ULL)) {
      if (a >= body_end || src[a] == ')' || src[a] == ',' || src[a] == '&' || src[a] == '|' ||
          src[a] == ';' || src[a] == '?' || src[a] == ':') {
        return true;
      }
    }
  }

  if (b > body_start && src[b - 1u] == '!' &&
      (a >= body_end || src[a] == ')' || src[a] == ',' || src[a] == '&' || src[a] == '|' ||
       src[a] == '?' || src[a] == ':')) {
    return true;
  }

  if (b > body_start && src[b - 1u] == '(' && a < body_end && src[a] == ')') {
    uint32_t kw_end = b - 1u;
    while (kw_end > body_start && is_space(src[kw_end - 1u])) --kw_end;
    uint32_t kw_start = kw_end;
    while (kw_start > body_start && is_ident_char(src[kw_start - 1u])) --kw_start;
    Slice kw = {kw_start, kw_end - kw_start};
    if (slice_eq_cstr(src, kw, "if") || slice_eq_cstr(src, kw, "while")) {
      return true;
    }
  }

  return false;
}

static bool is_free_arg_occurrence(
    const char* src,
    uint32_t body_start,
    uint32_t body_end,
    uint32_t id_start,
    uint32_t id_end,
    Slice* out_arg_span) {
  uint32_t a = id_end;
  while (a < body_end && is_space(src[a])) ++a;
  if (a >= body_end || src[a] != ')') return false;

  uint32_t b = id_start;
  for (;;) {
    while (b > body_start && is_space(src[b - 1u])) --b;
    if (b > body_start && src[b - 1u] == ')') {
      uint32_t close = b - 1u;
      uint32_t depth = 1u;
      uint32_t open = close;
      while (open > body_start && depth > 0u) {
        --open;
        if (src[open] == ')') ++depth;
        else if (src[open] == '(') --depth;
      }
      if (depth != 0u) return false;
      Slice cast_ty = trim_slice(src, open + 1u, close);
      if (is_void_ptr_cast(src, cast_ty) || is_cast_int64_prefix(src, cast_ty)) {
        b = open;
        continue;
      }
      return false;
    }
    break;
  }

  if (b <= body_start || src[b - 1u] != '(') return false;
  uint32_t fn_end = b - 1u;
  while (fn_end > body_start && is_space(src[fn_end - 1u])) --fn_end;
  uint32_t fn_start = fn_end;
  while (fn_start > body_start && is_ident_char(src[fn_start - 1u])) --fn_start;
  Slice fn = {fn_start, fn_end - fn_start};
  if (!slice_eq_cstr(src, fn, "free")) return false;
  if (out_arg_span) {
    *out_arg_span = trim_slice(src, b, a);
  }
  return true;
}

static bool is_alloc_or_null_assign_lhs(
    const char* src,
    uint32_t body_start,
    uint32_t body_end,
    uint32_t id_start,
    uint32_t id_end,
    Slice* out_rhs,
    Slice* out_call) {
  uint32_t b = id_start;
  while (b > body_start && is_space(src[b - 1u])) --b;
  if (b > body_start && src[b - 1u] != '\n' && src[b - 1u] != '{' && src[b - 1u] != ';') {
    return false;
  }

  uint32_t a = id_end;
  while (a < body_end && is_space(src[a])) ++a;
  if (a >= body_end || src[a] != '=') return false;
  if (a + 1u < body_end && src[a + 1u] == '=') return false;

  uint32_t semi = a + 1u;
  uint32_t depth = 0u;
  while (semi < body_end && src[semi] != '\n') {
    char c = src[semi];
    if (c == '(' || c == '[' || c == '{') ++depth;
    else if (c == ')' || c == ']' || c == '}') { if (depth > 0u) --depth; }
    else if (depth == 0u && c == ';') break;
    ++semi;
  }
  if (semi >= body_end || src[semi] != ';') return false;

  Slice rhs = trim_slice(src, a + 1u, semi);
  if (rhs.len == 0u) return false;
  uint64_t lit = 0ULL;
  if (slice_eq_cstr(src, rhs, "NULL") || (parse_u64_lit(src, rhs, &lit) && lit == 0ULL)) {
    if (out_rhs) *out_rhs = {0u, 0u};
    if (out_call) *out_call = {0u, 0u};
    return true;
  }
  Slice call{};
  if (match_alloc_call(src, rhs, &call)) {
    if (out_rhs) *out_rhs = rhs;
    if (out_call) *out_call = call;
    return true;
  }
  return false;
}

static void sort_edits(Edit* edits, uint32_t count) {
  for (uint32_t i = 1u; i < count; ++i) {
    Edit key = edits[i];
    uint32_t j = i;
    while (j > 0u && edits[j - 1u].start > key.start) {
      edits[j] = edits[j - 1u];
      --j;
    }
    edits[j] = key;
  }
}


// ============================================================================
// Pass B: C11-provably-safe redundant cast elimination (in-place, zero-heap)
// ============================================================================

struct CastType {
  bool valid;
  bool is_ptr;
  bool is_void_ptr;
  bool is_const;
  bool is_float;
  bool is_uintptr;
  uint8_t size;
  SignKind sign_kind;
};

static bool parse_cast_type(const char* src, Slice raw, CastType* out) {
  *out = CastType{};
  Slice s = trim_slice(src, raw.off, raw.off + raw.len);
  if (s.len == 0u) return false;

  // Strip leading storage/qualifier keywords for declaration return/local types
  for (;;) {
    if (s.len > 7u && slice_starts_with(src, s, "static") && is_ws(src[s.off + 6u])) {
      s = trim_slice(src, s.off + 6u, s.off + s.len);
      continue;
    }
    if (s.len > 7u && slice_starts_with(src, s, "inline") && is_ws(src[s.off + 6u])) {
      s = trim_slice(src, s.off + 6u, s.off + s.len);
      continue;
    }
    if (s.len > 7u && slice_starts_with(src, s, "extern") && is_ws(src[s.off + 6u])) {
      s = trim_slice(src, s.off + 6u, s.off + s.len);
      continue;
    }
    break;
  }
  if (s.len == 0u) return false;

  if (src[s.off + s.len - 1u] == '*') {
    Slice before = trim_slice(src, s.off, s.off + s.len - 1u);
    if (before.len == 0u || src[before.off + before.len - 1u] == '*') return false;
    if (norm_type_eq(src, before, "void")) {
      out->valid = true;
      out->is_ptr = true;
      out->is_void_ptr = true;
      out->size = 8u;
      return true;
    }
    if (norm_type_eq(src, before, "const void")) {
      out->valid = true;
      out->is_ptr = true;
      out->is_void_ptr = true;
      out->is_const = true;
      out->size = 8u;
      return true;
    }
    ElemTypeInfo et{};
    if (!parse_elem_type(src, before, &et)) return false;
    out->valid = true;
    out->is_ptr = true;
    out->is_const = et.is_const;
    out->is_float = et.is_float;
    out->size = et.size;
    out->sign_kind = et.sign_kind;
    return true;
  }

  ElemTypeInfo et{};
  if (!parse_elem_type(src, s, &et)) return false;
  out->valid = true;
  out->is_ptr = false;
  out->is_const = et.is_const;
  out->is_float = et.is_float;
  out->is_uintptr = norm_type_eq(src, et.base_type, "uintptr_t") || norm_type_eq(src, et.base_type, "intptr_t");
  out->size = et.size;
  out->sign_kind = et.sign_kind;
  return true;
}

static inline bool same_cast_type(const CastType& a, const CastType& b) {
  if (!a.valid || !b.valid) return false;
  if (a.is_ptr != b.is_ptr) return false;
  if (a.is_ptr) {
    if (a.is_void_ptr != b.is_void_ptr) return false;
    if (a.is_const != b.is_const) return false;
    if (a.is_void_ptr) return true;
  }
  return a.size == b.size && a.is_float == b.is_float && a.sign_kind == b.sign_kind;
}

struct DeclVar {
  Slice name;
  CastType type;
};

static int32_t find_decl_var(const char* src, const DeclVar* vars, uint32_t count, Slice name) {
  for (uint32_t i = 0u; i < count; ++i) {
    if (slice_eq(src, vars[i].name, name)) return static_cast<int32_t>(i);
  }
  return -1;
}

static void collect_all_decl_vars(
    const char* src,
    const FuncSpan& span,
    CastType* out_ret_type,
    DeclVar* vars,
    uint32_t* var_count) {
  *out_ret_type = CastType{};
  *var_count = 0u;

  // 1. Return type from signature head
  {
    Slice head = trim_slice(src, span.sig_start, span.sig_open_paren);
    uint32_t id_end = head.off + head.len;
    uint32_t id_start = id_end;
    while (id_start > head.off && is_ident_char(src[id_start - 1u])) --id_start;
    if (id_start > head.off) {
      Slice ret_s = trim_slice(src, head.off, id_start);
      parse_cast_type(src, ret_s, out_ret_type);
    }
  }

  // 2. Signature parameters
  {
    Slice inner = trim_slice(src, span.sig_open_paren + 1u, span.sig_close_paren);
    if (inner.len > 0u && !slice_eq_cstr(src, inner, "void")) {
      uint32_t p = inner.off;
      uint32_t end = inner.off + inner.len;
      while (p < end && *var_count < kMaxVars) {
        uint32_t seg = p;
        uint32_t d = 0u;
        while (p < end) {
          char c = src[p];
          if (c == '(' || c == '[') ++d;
          else if (c == ')' || c == ']') { if (d > 0u) --d; }
          else if (d == 0u && c == ',') break;
          ++p;
        }
        Slice param = trim_slice(src, seg, p);
        if (p < end && src[p] == ',') ++p;
        if (param.len == 0u || slice_eq_cstr(src, param, "...")) continue;
        uint32_t pend = param.off + param.len;
        uint32_t id_start = pend;
        while (id_start > param.off && is_ident_char(src[id_start - 1u])) --id_start;
        Slice name = {id_start, pend - id_start};
        if (!is_simple_ident(src, name)) continue;
        Slice ty = trim_slice(src, param.off, id_start);
        CastType ct{};
        if (parse_cast_type(src, ty, &ct)) {
          vars[(*var_count)++] = {name, ct};
        }
      }
    }
  }

  // 3. Top-level local declarations (supports both single `T v = ...;` and multi `T v1, v2;`)
  uint32_t pos = span.body_open_brace + 1u;
  uint32_t end = span.body_close_brace;
  uint32_t brace_depth = 1u;
  while (pos < end && *var_count < kMaxVars) {
    uint32_t line_start = pos;
    uint32_t line_end = pos;
    while (line_end < end && src[line_end] != '\n') ++line_end;
    pos = (line_end < end) ? (line_end + 1u) : end;

    uint32_t code_end = line_end;
    for (uint32_t i = line_start; i < line_end; ++i) {
      if (src[i] == '/' && i + 1u < line_end && src[i + 1u] == '/') {
        code_end = i;
        break;
      }
    }
    Slice line = trim_slice(src, line_start, code_end);
    uint32_t ld = brace_depth;
    for (uint32_t i = line.off; i < line.off + line.len; ++i) {
      if (src[i] == '{') ++brace_depth;
      else if (src[i] == '}' && brace_depth > 0u) --brace_depth;
    }
    if (ld < 1u || line.len < 4u || src[line.off + line.len - 1u] != ';') continue;

    Slice stmt = trim_slice(src, line.off, line.off + line.len - 1u);
    if (stmt.len == 0u) continue;

    // Split top-level declarators on ','
    // First find the base type prefix from the first declarator (up to first ident before ',' or '=' or '[')
    uint32_t first_stop = stmt.off + stmt.len;
    {
      uint32_t d = 0u;
      for (uint32_t i = stmt.off; i < stmt.off + stmt.len; ++i) {
        char c = src[i];
        if (c == '(' || c == '[' || c == '{') ++d;
        else if (c == ')' || c == ']' || c == '}') { if (d > 0u) --d; }
        else if (d == 0u && (c == ',' || c == '=')) {
          if (c == '=' && i + 1u < stmt.off + stmt.len && src[i + 1u] == '=') { ++i; continue; }
          first_stop = i;
          break;
        }
      }
    }
    Slice first_lhs = trim_slice(src, stmt.off, first_stop);
    if (first_lhs.len == 0u) continue;
    if (src[first_lhs.off + first_lhs.len - 1u] == ']') {
      // Register local array `T arr[N]` as pointer-typed so pointer-to-int casts on array names are NEVER stripped.
      uint32_t rbr = first_lhs.off + first_lhs.len - 1u;
      uint32_t lbr = rbr;
      while (lbr > first_lhs.off && src[lbr] != '[') --lbr;
      if (src[lbr] == '[') {
        Slice before_br = trim_slice(src, first_lhs.off, lbr);
        uint32_t id_end = before_br.off + before_br.len;
        uint32_t id_start = id_end;
        while (id_start > before_br.off && is_ident_char(src[id_start - 1u])) --id_start;
        Slice arr_name = {id_start, id_end - id_start};
        if (is_simple_ident(src, arr_name)) {
          CastType arr_ct{};
          arr_ct.valid = true;
          arr_ct.is_ptr = true;
          arr_ct.is_void_ptr = true;
          arr_ct.size = 8u;
          Slice arr_ty = trim_slice(src, before_br.off, id_start);
          ElemTypeInfo aet{};
          if (parse_elem_type(src, arr_ty, &aet)) {
            arr_ct.is_void_ptr = false;
            arr_ct.is_const = aet.is_const;
            arr_ct.is_float = aet.is_float;
            arr_ct.size = aet.size;
            arr_ct.sign_kind = aet.sign_kind;
          }
          int32_t existing = find_decl_var(src, vars, *var_count, arr_name);
          if (existing < 0) {
            if (*var_count < kMaxVars) vars[(*var_count)++] = {arr_name, arr_ct};
          } else {
            vars[existing].type.is_ptr = true;
          }
        }
      }
      continue;
    }
    uint32_t fend = first_lhs.off + first_lhs.len;
    uint32_t fid_start = fend;
    while (fid_start > first_lhs.off && is_ident_char(src[fid_start - 1u])) --fid_start;
    Slice first_name = {fid_start, fend - fid_start};
    if (!is_simple_ident(src, first_name)) continue;
    Slice base_ty = trim_slice(src, first_lhs.off, fid_start);
    CastType base_ct{};
    if (!parse_cast_type(src, base_ty, &base_ct)) continue;

    {
      int32_t existing = find_decl_var(src, vars, *var_count, first_name);
      if (existing < 0) {
        if (*var_count < kMaxVars) vars[(*var_count)++] = {first_name, base_ct};
      } else if (!same_cast_type(vars[existing].type, base_ct)) {
        vars[existing].type.valid = false;
      }
    }

    // If multi-declarator (`T v1, v2, v3;` where base_ct is non-pointer), register remaining identifiers
    if (!base_ct.is_ptr && first_stop < stmt.off + stmt.len && src[first_stop] == ',') {
      uint32_t p = first_stop + 1u;
      uint32_t send = stmt.off + stmt.len;
      while (p < send && *var_count < kMaxVars) {
        uint32_t seg = p;
        uint32_t d = 0u;
        while (p < send) {
          char c = src[p];
          if (c == '(' || c == '[' || c == '{') ++d;
          else if (c == ')' || c == ']' || c == '}') { if (d > 0u) --d; }
          else if (d == 0u && c == ',') break;
          ++p;
        }
        Slice item = trim_slice(src, seg, p);
        if (p < send && src[p] == ',') ++p;
        // Strip optional `= init`
        uint32_t eq = item.off + item.len;
        for (uint32_t j = item.off; j < item.off + item.len; ++j) {
          if (src[j] == '=') { eq = j; break; }
        }
        Slice nm = trim_slice(src, item.off, eq);
        if (is_simple_ident(src, nm) && find_decl_var(src, vars, *var_count, nm) < 0) {
          vars[(*var_count)++] = {nm, base_ct};
        }
      }
    }
  }
}

static bool is_varargs_callee(const char* src, Slice fn) {
  return slice_eq_cstr(src, fn, "printf") ||
         slice_eq_cstr(src, fn, "fprintf") ||
         slice_eq_cstr(src, fn, "sprintf") ||
         slice_eq_cstr(src, fn, "snprintf") ||
         slice_eq_cstr(src, fn, "scanf") ||
         slice_eq_cstr(src, fn, "fscanf") ||
         slice_eq_cstr(src, fn, "sscanf") ||
         slice_eq_cstr(src, fn, "__printf_chk") ||
         slice_eq_cstr(src, fn, "__fprintf_chk") ||
         slice_eq_cstr(src, fn, "__sprintf_chk") ||
         slice_eq_cstr(src, fn, "__snprintf_chk") ||
         slice_eq_cstr(src, fn, "open") ||
         slice_eq_cstr(src, fn, "openat") ||
         slice_eq_cstr(src, fn, "ioctl") ||
         slice_eq_cstr(src, fn, "fcntl") ||
         slice_eq_cstr(src, fn, "execl") ||
         slice_eq_cstr(src, fn, "execlp") ||
         slice_eq_cstr(src, fn, "execle");
}

// Check if position `pos` inside the body is directly inside a varargs function call argument list.
static bool inside_varargs_call(const char* src, uint32_t body_start, uint32_t pos) {
  uint32_t depth = 0u;
  for (uint32_t i = pos; i > body_start; --i) {
    char c = src[i - 1u];
    if (c == ';') return false;
    if (c == ')') {
      ++depth;
    } else if (c == '(') {
      if (depth > 0u) {
        --depth;
      } else {
        uint32_t fn_end = i - 1u;
        while (fn_end > body_start && is_space(src[fn_end - 1u])) --fn_end;
        uint32_t fn_start = fn_end;
        while (fn_start > body_start && is_ident_char(src[fn_start - 1u])) --fn_start;
        if (fn_end > fn_start && is_varargs_callee(src, {fn_start, fn_end - fn_start})) {
          return true;
        }
      }
    }
  }
  return false;
}

// Parse the unary/primary operand immediately following a cast `(T)` at `op_start`.
enum class OpKind : uint8_t {
  NONE = 0,
  IDENT,
  INT_LIT,
  PAREN_EXPR,
  CAST_PREFIX,
  SUBSCRIPT,
};

struct CastOperand {
  OpKind kind;
  uint32_t start;
  uint32_t end;
  uint32_t base_end;
  uint64_t lit_val;
  bool has_postfix;
  CastType next_cast;
  Slice ident_slice;
};

static CastOperand inspect_cast_operand(const char* src, uint32_t body_end, uint32_t op_start) {
  CastOperand op{};
  uint32_t p = op_start;
  while (p < body_end && is_ws(src[p])) ++p;
  if (p >= body_end) return op;
  op.start = p;

  if (src[p] == '(') {
    uint32_t close = match_delim(src, body_end, p, '(', ')');
    if (close >= body_end) return op;
    Slice inner = trim_slice(src, p + 1u, close);
    CastType ct{};
    if (parse_cast_type(src, inner, &ct)) {
      // Check that something follows this inner cast (not a parenthesized type without operand)
      uint32_t after = close + 1u;
      while (after < body_end && is_ws(src[after])) ++after;
      if (after < body_end && (is_alpha(src[after]) || is_digit(src[after]) || src[after] == '(' || src[after] == '*')) {
        op.kind = OpKind::CAST_PREFIX;
        op.end = close + 1u;
        op.next_cast = ct;
        return op;
      }
    }
    op.kind = OpKind::PAREN_EXPR;
    op.end = close + 1u;
    uint32_t after = op.end;
    while (after < body_end && is_space(src[after])) ++after;
    if (after < body_end && (src[after] == '[' || src[after] == '(' || src[after] == '.' ||
                             (src[after] == '-' && after + 1u < body_end && src[after + 1u] == '>'))) {
      op.has_postfix = true;
    } else {
      Slice inner_unwrapped = strip_outer_parens(src, {p, op.end - p});
      uint64_t val = 0ULL;
      if (parse_u64_lit(src, inner_unwrapped, &val)) {
        op.kind = OpKind::INT_LIT;
        op.lit_val = val;
      } else if (is_simple_ident(src, inner_unwrapped)) {
        op.kind = OpKind::IDENT;
        op.ident_slice = inner_unwrapped;
      }
    }
    return op;
  }

  if (is_alpha(src[p])) {
    uint32_t q = p + 1u;
    while (q < body_end && is_ident_char(src[q])) ++q;
    Slice id = {p, q - p};
    if (is_keyword(src, id)) return op;
    op.kind = OpKind::IDENT;
    op.end = q;
    op.ident_slice = {p, q - p};
    uint32_t after = q;
    while (after < body_end && is_space(src[after])) ++after;
    if (after < body_end && src[after] == '[') {
      uint32_t close_br = match_delim(src, body_end, after, '[', ']');
      if (close_br < body_end) {
        uint32_t post = close_br + 1u;
        while (post < body_end && is_space(src[post])) ++post;
        bool chained = (post < body_end &&
                        (src[post] == '[' || src[post] == '(' || src[post] == '.' ||
                         (src[post] == '-' && post + 1u < body_end && src[post + 1u] == '>')));
        if (!chained) {
          op.kind = OpKind::SUBSCRIPT;
          op.base_end = q;
          op.end = close_br + 1u;
          return op;
        }
      }
      op.has_postfix = true;
    } else if (after < body_end &&
               (src[after] == '(' || src[after] == '.' ||
                (src[after] == '-' && after + 1u < body_end && src[after + 1u] == '>') ||
                (src[after] == '+' && after + 1u < body_end && src[after + 1u] == '+') ||
                (src[after] == '-' && after + 1u < body_end && src[after + 1u] == '-'))) {
      op.has_postfix = true;
    }
    return op;
  }

  // Scalar dereference `*(T *)operand`
  if (src[p] == '*' && p + 4u < body_end) {
    uint32_t q = p + 1u;
    while (q < body_end && is_ws(src[q])) ++q;
    if (q < body_end && src[q] == '(') {
      uint32_t close = match_delim(src, body_end, q, '(', ')');
      if (close < body_end) {
        CastType dct{};
        if (parse_cast_type(src, trim_slice(src, q + 1u, close), &dct) && dct.is_ptr && !dct.is_void_ptr) {
          uint32_t op_p = close + 1u;
          while (op_p < body_end && is_ws(src[op_p])) ++op_p;
          while (op_p < body_end && src[op_p] == '(') {
            uint32_t oc = match_delim(src, body_end, op_p, '(', ')');
            if (oc >= body_end) break;
            CastType oct{};
            if (!parse_cast_type(src, trim_slice(src, op_p + 1u, oc), &oct)) break;
            op_p = oc + 1u;
            while (op_p < body_end && is_ws(src[op_p])) ++op_p;
          }
          uint32_t op_end = op_p;
          if (op_p < body_end && src[op_p] == '(') {
            uint32_t oc = match_delim(src, body_end, op_p, '(', ')');
            if (oc < body_end) op_end = oc + 1u;
          } else if (op_p < body_end && is_alpha(src[op_p])) {
            op_end = op_p + 1u;
            while (op_end < body_end && is_ident_char(src[op_end])) ++op_end;
          }
          if (op_end > op_p) {
            op.kind = OpKind::PAREN_EXPR;
            op.end = op_end;
            return op;
          }
        }
      }
    }
  }

  if (is_digit(src[p])) {
    uint32_t q = p;
    while (q < body_end && (is_ident_char(src[q]) || src[q] == '.')) ++q;
    uint64_t val = 0ULL;
    if (parse_u64_lit(src, {p, q - p}, &val)) {
      op.kind = OpKind::INT_LIT;
      op.end = q;
      op.lit_val = val;
      return op;
    }
  }
  return op;
}

// Positively prove that `s` is a non-pointer scalar expression (zero `-Wint-conversion` risk).
// Returns false if `s` contains any string literal, unary `&`, bare pointer cast,
// function call, pointer/array variable, or unknown identifier.
static bool is_known_int_ret_func(const char* src, Slice fn) {
  return slice_eq_cstr(src, fn, "strlen") ||
         slice_eq_cstr(src, fn, "strcmp") ||
         slice_eq_cstr(src, fn, "strncmp") ||
         slice_eq_cstr(src, fn, "strcasecmp") ||
         slice_eq_cstr(src, fn, "strncasecmp") ||
         slice_eq_cstr(src, fn, "memcmp") ||
         slice_eq_cstr(src, fn, "atoi") ||
         slice_eq_cstr(src, fn, "atol") ||
         slice_eq_cstr(src, fn, "atoll") ||
         slice_eq_cstr(src, fn, "abs") ||
         slice_eq_cstr(src, fn, "labs") ||
         slice_eq_cstr(src, fn, "llabs") ||
         slice_eq_cstr(src, fn, "printf") ||
         slice_eq_cstr(src, fn, "fprintf") ||
         slice_eq_cstr(src, fn, "sprintf") ||
         slice_eq_cstr(src, fn, "snprintf") ||
         slice_eq_cstr(src, fn, "puts") ||
         slice_eq_cstr(src, fn, "fputs") ||
         slice_eq_cstr(src, fn, "fclose") ||
         slice_eq_cstr(src, fn, "fflush") ||
         slice_eq_cstr(src, fn, "fseek") ||
         slice_eq_cstr(src, fn, "ftell") ||
         slice_eq_cstr(src, fn, "feof") ||
         slice_eq_cstr(src, fn, "ferror") ||
         slice_eq_cstr(src, fn, "isalpha") ||
         slice_eq_cstr(src, fn, "isdigit") ||
         slice_eq_cstr(src, fn, "isalnum") ||
         slice_eq_cstr(src, fn, "isspace") ||
         slice_eq_cstr(src, fn, "tolower") ||
         slice_eq_cstr(src, fn, "toupper") ||
         slice_eq_cstr(src, fn, "rand") ||
         slice_eq_cstr(src, fn, "time") ||
         slice_eq_cstr(src, fn, "getpid");
}

static bool expr_is_provably_non_pointer(const char* src, Slice s, const DeclVar* vars, uint32_t var_count) {
  Slice inner = strip_outer_parens(src, s);
  if (inner.len == 0u) return false;
  uint64_t lit = 0ULL;
  if (parse_u64_lit(src, inner, &lit)) return true;
  if (is_simple_ident(src, inner)) {
    int32_t vi = find_decl_var(src, vars, var_count, inner);
    return vi >= 0 && vars[vi].type.valid && !vars[vi].type.is_ptr;
  }

  uint32_t end = inner.off + inner.len;
  for (uint32_t i = inner.off; i < end; ++i) {
    char c = src[i];
    if (c == '"') return false;
    if (c == '\'') {
      ++i;
      while (i < end) {
        if (src[i] == '\\') { i += 2u; continue; }
        if (src[i] == '\'') break;
        ++i;
      }
      continue;
    }
    if (c == '&') {
      uint32_t b = i;
      while (b > inner.off && is_space(src[b - 1u])) --b;
      if (b == inner.off || src[b - 1u] == '(' || src[b - 1u] == ',' || src[b - 1u] == '?' || src[b - 1u] == ':') {
        return false;
      }
      if (i + 1u < end && src[i + 1u] == '&') ++i;
      continue;
    }
    if (c == '(' && i + 2u < end) {
      uint32_t close = match_delim(src, end, i, '(', ')');
      if (close >= end) return false;
      CastType ct{};
      if (parse_cast_type(src, trim_slice(src, i + 1u, close), &ct)) {
        uint32_t b = i;
        while (b > inner.off && is_space(src[b - 1u])) --b;
        if (ct.is_ptr) {
          if (b == inner.off || src[b - 1u] != '*') return false;
          // Scalar deref `*(T *)operand`: skip `operand` if it is a single parenthesized expr or identifier
          if (!ct.is_void_ptr) {
            uint32_t op = close + 1u;
            while (op < end && is_ws(src[op])) ++op;
            // Skip optional `(uintptr_t)` / `(uint64)` prefix
            while (op < end && src[op] == '(') {
              uint32_t oc = match_delim(src, end, op, '(', ')');
              if (oc >= end) break;
              CastType oct{};
              if (!parse_cast_type(src, trim_slice(src, op + 1u, oc), &oct)) break;
              op = oc + 1u;
              while (op < end && is_ws(src[op])) ++op;
            }
            if (op < end && src[op] == '(') {
              uint32_t oc = match_delim(src, end, op, '(', ')');
              if (oc < end) { i = oc; continue; }
            } else if (op < end && is_alpha(src[op])) {
              uint32_t oq = op + 1u;
              while (oq < end && is_ident_char(src[oq])) ++oq;
              i = oq - 1u;
              continue;
            }
          }
        }
        i = close;
        continue;
      }
      continue;
    }
    if (is_alpha(c)) {
      uint32_t id_start = i;
      while (i < end && is_ident_char(src[i])) ++i;
      uint32_t id_end = i;
      --i;
      Slice id = {id_start, id_end - id_start};
      if (slice_eq_cstr(src, id, "sizeof") || slice_eq_cstr(src, id, "_Alignof")) {
        uint32_t p = id_end;
        while (p < end && is_space(src[p])) ++p;
        if (p < end && src[p] == '(') {
          uint32_t cl = match_delim(src, end, p, '(', ')');
          if (cl < end) i = cl;
        }
        continue;
      }
      if (slice_eq_cstr(src, id, "true") || slice_eq_cstr(src, id, "false")) continue;
      uint32_t after = id_end;
      while (after < end && is_space(src[after])) ++after;
      if (after < end && src[after] == '(') {
        if (is_known_int_ret_func(src, id)) {
          uint32_t cl = match_delim(src, end, after, '(', ')');
          if (cl < end) { i = cl; continue; }
        }
        return false;
      }
      if (after < end && src[after] == '[') {
        int32_t vi = find_decl_var(src, vars, var_count, id);
        if (vi >= 0 && vars[vi].type.valid && vars[vi].type.is_ptr && !vars[vi].type.is_void_ptr) {
          continue;
        }
        return false;
      }
      {
        uint32_t prev = id_start;
        while (prev > inner.off && is_space(src[prev - 1u])) --prev;
        if (prev > inner.off && src[prev - 1u] == '*') {
          int32_t vi = find_decl_var(src, vars, var_count, id);
          if (vi >= 0 && vars[vi].type.valid && vars[vi].type.is_ptr && !vars[vi].type.is_void_ptr) {
            continue;
          }
        }
      }
      int32_t vi = find_decl_var(src, vars, var_count, id);
      if (vi < 0 || !vars[vi].type.valid || vars[vi].type.is_ptr) return false;
    }
  }
  return true;
}

static bool expr_is_provably_non_float_non_ptr(const char* src, Slice s, const DeclVar* vars, uint32_t var_count) {
  if (!expr_is_provably_non_pointer(src, s, vars, var_count)) return false;
  uint32_t end = s.off + s.len;
  for (uint32_t i = s.off; i < end; ++i) {
    char c = src[i];
    if (c == '.') return false;
    if (is_alpha(c)) {
      uint32_t id_start = i;
      while (i < end && is_ident_char(src[i])) ++i;
      uint32_t id_end = i;
      --i;
      Slice id = {id_start, id_end - id_start};
      if (slice_eq_cstr(src, id, "float") || slice_eq_cstr(src, id, "double")) return false;
      int32_t vi = find_decl_var(src, vars, var_count, id);
      if (vi >= 0 && vars[vi].type.is_float) return false;
    }
  }
  return true;
}

// File-scope static BSS working buffers for Pass B (non-reentrant, WASM single-threaded).
// Keeps every function stack frame < 4 KiB (well below the 64 KiB wasm-ld default stack).
struct StripSpan {
  uint32_t start;
  uint32_t end;
  bool insert_space;
};
static StripSpan g_strips[kMaxEdits];
static DeclVar g_dvars[kMaxVars];

// In-place / buffer-to-buffer Pass B: removes C11-provably redundant casts.
// Safe when `in == dst` because every removal strictly shrinks the text (`write_pos <= read_pos`).
static PtrArrayRewriteStatus strip_redundant_casts_pass_b(
    const char* in,
    uint32_t in_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len,
    bool readable_mode) {
  (void)readable_mode;
  if (out_len) *out_len = 0u;
  if (!in || !dst || !out_len || dst_cap == 0u) return PtrArrayRewriteStatus::InvalidArg;
  if (in_len == 0u) return PtrArrayRewriteStatus::Unchanged;

  StripSpan* strips = g_strips;
  uint32_t strip_count = 0u;

  uint32_t search_from = 0u;
  FuncSpan span{};
  while (strip_count < kMaxEdits && find_next_function_span(in, in_len, search_from, &span)) {
    search_from = span.body_close_brace + 1u;

    CastType ret_type{};
    DeclVar* dvars = g_dvars;
    uint32_t dvar_count = 0u;
    collect_all_decl_vars(in, span, &ret_type, dvars, &dvar_count);

    const uint32_t body_start = span.body_open_brace + 1u;
    const uint32_t body_end = span.body_close_brace;

    for (uint32_t i = body_start; i < body_end && strip_count < kMaxEdits; ++i) {
    char c = in[i];
    if (c == '"' || c == '\'') {
      char q = c;
      ++i;
      while (i < body_end) {
        if (in[i] == '\\') { i += 2u; continue; }
        if (in[i] == q) break;
        ++i;
      }
      continue;
    }
    if (c == '/' && i + 1u < body_end && in[i + 1u] == '/') {
      i += 2u;
      while (i < body_end && in[i] != '\n') ++i;
      continue;
    }
    if (c == '/' && i + 1u < body_end && in[i + 1u] == '*') {
      i += 2u;
      while (i + 1u < body_end && !(in[i] == '*' && in[i + 1u] == '/')) ++i;
      ++i;
      continue;
    }
    if (c != '(') continue;

    // Must not be a function call `foo(...)` or deref `*(T *)...`
    if (i > body_start && is_ident_char(in[i - 1u])) continue;
    uint32_t prev_nb = i;
    while (prev_nb > body_start && is_space(in[prev_nb - 1u])) --prev_nb;
    if (prev_nb > body_start && in[prev_nb - 1u] == '*') continue;
    if (has_unsafe_left_context(in, body_start, i)) continue;

    uint32_t close = match_delim(in, body_end, i, '(', ')');
    if (close >= body_end) continue;

    CastType ct{};
    if (!parse_cast_type(in, trim_slice(in, i + 1u, close), &ct)) continue;
    // Never strip any cast inside a varargs call (`printf`, `snprintf`, `open`, etc.)
    if (inside_varargs_call(in, body_start, i)) continue;

    uint32_t after_cast = close + 1u;
    while (after_cast < body_end && is_space(in[after_cast])) ++after_cast;
    if (after_cast >= body_end) continue;

    // IRON RULE: NEVER strip `(uintptr_t)` / `(intptr_t)` when converting pointer->integer!
    // Strip in the pointer round-trip below, or for a proven lossless
    // unsigned integer conversion on a complete, readable subscript.
    if (ct.is_uintptr) {
      bool safe_ptr_ctx = false;
      // PR #9993: double y requires p[(uintptr_t)y], not invalid p[y].
      // Keep signed conversions and promotions inside larger expressions.
      // See test_shift_and_element_provenance and the mixed offset,p case.
      if (readable_mode && prev_nb > body_start && in[prev_nb - 1u] == '[' &&
          ct.sign_kind == SignKind::UNSIGNED) {
        const CastOperand index = inspect_cast_operand(in, body_end, after_cast);
        if (index.kind == OpKind::IDENT && !index.has_postfix) {
          const int32_t vi = find_decl_var(in, dvars, dvar_count, index.ident_slice);
          uint32_t end = index.end;
          while (end < body_end && is_space(in[end])) ++end;
          if (vi >= 0 && end < body_end && in[end] == ']') {
            const auto& type = dvars[vi].type;
            safe_ptr_ctx = type.valid && !type.is_ptr && !type.is_float &&
                type.sign_kind == SignKind::UNSIGNED && type.size <= ct.size;
          }
        }
      }
      if (prev_nb > body_start && in[prev_nb - 1u] == ')') {
        uint32_t d = 1u;
        uint32_t po = prev_nb - 1u;
        while (po > body_start && d > 0u) {
          --po;
          if (in[po] == ')') ++d;
          else if (in[po] == '(') --d;
        }
        if (d == 0u) {
          CastType outer_ct{};
          if (parse_cast_type(in, trim_slice(in, po + 1u, prev_nb - 1u), &outer_ct) && outer_ct.is_ptr) {
            CastOperand u_op = inspect_cast_operand(in, body_end, after_cast);
            if (u_op.kind == OpKind::INT_LIT && u_op.lit_val == 0ULL) {
              safe_ptr_ctx = true;
            } else if (u_op.kind == OpKind::IDENT && !u_op.has_postfix) {
              int32_t vi = find_decl_var(in, dvars, dvar_count, {u_op.start, u_op.end - u_op.start});
              if (vi >= 0 && dvars[vi].type.valid && dvars[vi].type.is_ptr) safe_ptr_ctx = true;
            } else if (after_cast < body_end && (in[after_cast] == '&' || in[after_cast] == '"')) {
              safe_ptr_ctx = true;
            } else if (u_op.kind == OpKind::PAREN_EXPR && !u_op.has_postfix) {
              Slice pu = strip_outer_parens(in, {u_op.start, u_op.end - u_op.start});
              if (pu.len > 0u && (in[pu.off] == '&' || in[pu.off] == '"')) {
                safe_ptr_ctx = true;
              } else if (is_simple_ident(in, pu)) {
                int32_t vi = find_decl_var(in, dvars, dvar_count, pu);
                if (vi >= 0 && dvars[vi].type.valid && dvars[vi].type.is_ptr) safe_ptr_ctx = true;
              }
            }
          }
        }
      }
      if (!safe_ptr_ctx) continue;
      bool need_space = (i > body_start && is_ident_char(in[i - 1u]) && is_ident_char(in[after_cast]));
      strips[strip_count++] = {i, after_cast, need_space};
      i = after_cast - 1u;
      continue;
    }

    // Never turn `a / (int)*p` into `a / *p` if directly after `/` with no space (`a/*p`)
    if (i > body_start && in[i - 1u] == '/' && in[after_cast] == '*') continue;

    CastOperand op = inspect_cast_operand(in, body_end, after_cast);
    if (op.kind == OpKind::NONE) continue;

    bool should_strip = false;

    // Rule B1: Duplicate identical cast `(T)(T)expr` -> `(T)expr`
    if (op.kind == OpKind::CAST_PREFIX && same_cast_type(ct, op.next_cast)) {
      should_strip = true;
    }

    // Rule B1b: Same-width chained integer cast `(T1)(T2)expr` -> `(T1)expr`
    // (strips inner `(T2)` when T1, T2 are same-width non-ptr non-float integers, !T2.is_uintptr,
    // and `expr` is provably non-float/non-pointer).
    if (!should_strip && op.kind == OpKind::CAST_PREFIX &&
        !ct.is_ptr && !ct.is_float &&
        !op.next_cast.is_ptr && !op.next_cast.is_float && !op.next_cast.is_uintptr &&
        ct.size == op.next_cast.size && strip_count < kMaxEdits) {
      uint32_t after_inner = op.end;
      while (after_inner < body_end && is_space(in[after_inner])) ++after_inner;
      CastOperand inner_op = inspect_cast_operand(in, body_end, after_inner);
      uint32_t inner_end = inner_op.end;
      if (inner_op.kind == OpKind::IDENT && inner_op.has_postfix) {
        uint32_t ap = inner_end;
        while (ap < body_end && is_space(in[ap])) ++ap;
        if (ap < body_end && in[ap] == '(') {
          uint32_t cl = match_delim(in, body_end, ap, '(', ')');
          if (cl < body_end) inner_end = cl + 1u;
        }
      }
      if (inner_op.kind != OpKind::NONE && inner_op.kind != OpKind::CAST_PREFIX &&
          expr_is_provably_non_float_non_ptr(in, {inner_op.start, inner_end - inner_op.start}, dvars, dvar_count)) {
        bool need_sp = (is_ident_char(in[close]) && is_ident_char(in[after_inner]));
        strips[strip_count++] = {op.start, after_inner, need_sp};
        i = after_inner - 1u;
        continue;
      }
    }

    // Rule B2: Identity cast on already-typed variable/param `(T)v` -> `v` (and `((T *)p)[idx]` -> `(p)[idx]`)
    if (!should_strip && op.kind == OpKind::IDENT) {
      bool allow_b2 = !op.has_postfix;
      if (!allow_b2 && ct.is_ptr && in[op.start] != '(') {
        uint32_t ap = op.end;
        while (ap < body_end && is_space(in[ap])) ++ap;
        if (ap < body_end && in[ap] == '[') allow_b2 = true;
      }
      if (allow_b2) {
        int32_t vi = find_decl_var(in, dvars, dvar_count, op.ident_slice);
        if (vi >= 0) {
          const CastType& vt = dvars[vi].type;
          if (same_cast_type(ct, vt)) {
            should_strip = true;
          }
        }
      }
    }

    // Rule B2b: Identity cast on typed pointer/array subscript `(T)p[i]` -> `p[i]`
    if (!should_strip && op.kind == OpKind::SUBSCRIPT && !ct.is_ptr) {
      int32_t vi = find_decl_var(in, dvars, dvar_count, {op.start, op.base_end - op.start});
      if (vi >= 0 && dvars[vi].type.is_ptr && !dvars[vi].type.is_void_ptr) {
        const CastType& pt = dvars[vi].type;
        if (pt.size == ct.size && pt.is_float == ct.is_float && pt.sign_kind == ct.sign_kind) {
          should_strip = true;
        }
      }
    }

    // Rule B3: Context-safe integer literal cast `(T)L` -> `L`
    if (!should_strip && op.kind == OpKind::INT_LIT && !ct.is_ptr && !ct.is_float &&
        op.lit_val <= 0x7FFFFFFFULL && !inside_varargs_call(in, body_start, i)) {
      // PR #9993: test_shift_and_element_provenance covers this before
      // and after forming an index.
      // For example (uint8_t)256 denotes byte zero, not byte 256.
      if (ct.size < 4u) {
        if (ct.size == 0u) continue;
        const unsigned bits = ct.size * 8u - (ct.sign_kind == SignKind::UNSIGNED ? 0u : 1u);
        if (op.lit_val >= (1ULL << bits)) continue;
      }
      uint32_t after_lit = op.end;
      while (after_lit < body_end && is_space(in[after_lit])) ++after_lit;
      // NEVER strip cast on LHS of shift (`(uint64_t)1 << n`)!
      bool is_shift_lhs = (after_lit + 1u < body_end &&
                           ((in[after_lit] == '<' && in[after_lit + 1u] == '<') ||
                            (in[after_lit] == '>' && in[after_lit + 1u] == '>')));
      if (!is_shift_lhs) {
        // (a) RHS of shift (`x << (uint32_t)2` / `x >> (int)4`)
        if (op.lit_val < 64ULL && prev_nb >= body_start + 2u &&
            ((in[prev_nb - 1u] == '<' && in[prev_nb - 2u] == '<') ||
             (in[prev_nb - 1u] == '>' && in[prev_nb - 2u] == '>'))) {
          should_strip = true;
        }
        // (b) Standalone array index `arr[(uint64_t)0]`
        if (!should_strip && prev_nb > body_start && in[prev_nb - 1u] == '[' &&
            after_lit < body_end && in[after_lit] == ']') {
          should_strip = true;
        }
        // (c) Standalone RHS of `=` or compound assignment (`+=`, `-=`, `&=`, `|=`, `^=`, `*=`, `<<=`, `>>=`), or `return (T)L;`
        if (!should_strip && after_lit < body_end && in[after_lit] == ';') {
          if (prev_nb > body_start && in[prev_nb - 1u] == '=' &&
              (prev_nb < body_start + 2u || (in[prev_nb - 2u] != '=' && in[prev_nb - 2u] != '!'))) {
            // Allow `=`, `+=`, `-=`, `*=`, `/=`, `%=`, `&=`, `|=`, `^=`, `<<=`, `>>=` (reject `<=`, `>=`)
            bool is_rel_eq = (prev_nb >= body_start + 2u &&
                              (in[prev_nb - 2u] == '<' || in[prev_nb - 2u] == '>') &&
                              (prev_nb < body_start + 3u || in[prev_nb - 3u] != in[prev_nb - 2u]));
            if (!is_rel_eq) should_strip = true;
          } else if (prev_nb >= body_start + 6u) {
            uint32_t kw_start = prev_nb;
            while (kw_start > body_start && is_ident_char(in[kw_start - 1u])) --kw_start;
            if (slice_eq_cstr(in, {kw_start, prev_nb - kw_start}, "return")) {
              should_strip = true;
            }
          }
        }
        // (d) Comparison or arithmetic/bitwise against a declared variable of the exact same type (`x == (uint32_t)0`, `x + (uint32_t)1`)
        if (!should_strip && prev_nb >= body_start + 2u) {
          uint32_t op_start = prev_nb;
          bool is_cmp_or_add = false;
          if ((in[prev_nb - 1u] == '=' && (in[prev_nb - 2u] == '=' || in[prev_nb - 2u] == '!' ||
                                           in[prev_nb - 2u] == '<' || in[prev_nb - 2u] == '>'))) {
            op_start = prev_nb - 2u;
            is_cmp_or_add = true;
          } else if (in[prev_nb - 1u] == '<' || in[prev_nb - 1u] == '>' ||
                     in[prev_nb - 1u] == '+' || in[prev_nb - 1u] == '-' ||
                     in[prev_nb - 1u] == '*' || in[prev_nb - 1u] == '&' ||
                     in[prev_nb - 1u] == '|' || in[prev_nb - 1u] == '^') {
            if (prev_nb < body_start + 2u || in[prev_nb - 2u] != in[prev_nb - 1u]) {
              op_start = prev_nb - 1u;
              is_cmp_or_add = true;
            }
          }
          if (is_cmp_or_add && after_lit < body_end &&
              (in[after_lit] == ')' || in[after_lit] == ';' || in[after_lit] == ',' ||
               in[after_lit] == '&' || in[after_lit] == '|' || in[after_lit] == '^' ||
               in[after_lit] == '+' || in[after_lit] == '-' || in[after_lit] == '*' ||
               in[after_lit] == '=' || in[after_lit] == '!' || in[after_lit] == '<' ||
               in[after_lit] == '>' || in[after_lit] == '?' || in[after_lit] == ':')) {
            uint32_t lhs_end = op_start;
            while (lhs_end > body_start && is_space(in[lhs_end - 1u])) --lhs_end;
            if (lhs_end > body_start && in[lhs_end - 1u] == ')') {
              uint32_t d = 1u;
              uint32_t lo = lhs_end - 1u;
              while (lo > body_start && d > 0u) {
                --lo;
                if (in[lo] == ')') ++d;
                else if (in[lo] == '(') --d;
              }
              if (d == 0u) {
                Slice inner_lhs = trim_slice(in, lo + 1u, lhs_end - 1u);
                if (is_simple_ident(in, inner_lhs)) {
                  lhs_end = inner_lhs.off + inner_lhs.len;
                }
              }
            }
            uint32_t lhs_start = lhs_end;
            while (lhs_start > body_start && is_ident_char(in[lhs_start - 1u])) --lhs_start;
            if (lhs_end > lhs_start) {
              int32_t vi = find_decl_var(in, dvars, dvar_count, {lhs_start, lhs_end - lhs_start});
              if (vi >= 0) {
                const CastType& vt = dvars[vi].type;
                if ((same_cast_type(ct, vt) && vt.size >= 4u) ||
                    (vt.is_ptr && (in[op_start] == '+' || in[op_start] == '-' ||
                                   (op.lit_val == 0ULL && (in[op_start] == '=' || in[op_start] == '!'))))) {
                  should_strip = true;
                }
              }
            }
          }
        }
        // (e) LHS literal comparison/arithmetic against a declared variable of the exact same type (`(uint32_t)0 == x`)
        if (!should_strip && after_lit + 1u < body_end &&
            (prev_nb == body_start || in[prev_nb - 1u] == '(' || in[prev_nb - 1u] == '=' ||
             in[prev_nb - 1u] == ',' || in[prev_nb - 1u] == '&' || in[prev_nb - 1u] == '|' ||
             in[prev_nb - 1u] == '?' || in[prev_nb - 1u] == ':')) {
          uint32_t rhs_start = after_lit;
          bool is_op = false;
          if ((in[after_lit] == '=' || in[after_lit] == '!' || in[after_lit] == '<' || in[after_lit] == '>') &&
              in[after_lit + 1u] == '=') {
            rhs_start = after_lit + 2u;
            is_op = true;
          } else if (in[after_lit] == '<' || in[after_lit] == '>' ||
                     in[after_lit] == '+' || in[after_lit] == '-' ||
                     in[after_lit] == '*' || in[after_lit] == '&' ||
                     in[after_lit] == '|' || in[after_lit] == '^') {
            if (in[after_lit + 1u] != in[after_lit]) {
              rhs_start = after_lit + 1u;
              is_op = true;
            }
          }
          if (is_op) {
            while (rhs_start < body_end && is_space(in[rhs_start])) ++rhs_start;
            // Allow `(T)L <op> (T)var` by skipping a matching `(T)` cast on the RHS
            if (rhs_start < body_end && in[rhs_start] == '(') {
              uint32_t rc = match_delim(in, body_end, rhs_start, '(', ')');
              if (rc < body_end) {
                CastType rct{};
                if (parse_cast_type(in, trim_slice(in, rhs_start + 1u, rc), &rct) && same_cast_type(ct, rct)) {
                  rhs_start = rc + 1u;
                  while (rhs_start < body_end && is_space(in[rhs_start])) ++rhs_start;
                }
              }
            }
            if (rhs_start < body_end && is_alpha(in[rhs_start])) {
              uint32_t rhs_end = rhs_start + 1u;
              while (rhs_end < body_end && is_ident_char(in[rhs_end])) ++rhs_end;
              int32_t vi = find_decl_var(in, dvars, dvar_count, {rhs_start, rhs_end - rhs_start});
              if (vi >= 0) {
                const CastType& vt = dvars[vi].type;
                if ((same_cast_type(ct, vt) && vt.size >= 4u) ||
                    (vt.is_ptr && op.lit_val == 0ULL && (in[after_lit] == '=' || in[after_lit] == '!'))) {
                  should_strip = true;
                }
              }
            }
          }
        }
      }
    }

    // Rule B4 & B6: Outermost redundant cast on `return (R)expr;` or `v = (T)expr;` / `T v = (T)expr;`
    if (!should_strip && !ct.is_ptr && (op.kind == OpKind::IDENT || op.kind == OpKind::PAREN_EXPR) && !op.has_postfix) {
      uint32_t after_op = op.end;
      while (after_op < body_end && is_space(in[after_op])) ++after_op;
      if (after_op < body_end && in[after_op] == ';') {
        // Check `return (R)expr;`
        if (ret_type.valid &&
            (same_cast_type(ct, ret_type) ||
             (!ret_type.is_ptr && !ret_type.is_float && !ct.is_float &&
              ct.size >= ret_type.size && ret_type.size >= 4u)) &&
            prev_nb >= body_start + 6u) {
          uint32_t kw_start = prev_nb;
          while (kw_start > body_start && is_ident_char(in[kw_start - 1u])) --kw_start;
          if (slice_eq_cstr(in, {kw_start, prev_nb - kw_start}, "return")) {
            if (expr_is_provably_non_float_non_ptr(in, {op.start, op.end - op.start}, dvars, dvar_count)) {
              should_strip = true;
            }
          }
        }
        // Check `v = (T)expr;` or `T v = (T)expr;`
        if (!should_strip && prev_nb > body_start && in[prev_nb - 1u] == '=' &&
            (prev_nb < body_start + 2u || (in[prev_nb - 2u] != '=' && in[prev_nb - 2u] != '!' &&
                                           in[prev_nb - 2u] != '<' && in[prev_nb - 2u] != '>' &&
                                           in[prev_nb - 2u] != '+' && in[prev_nb - 2u] != '-' &&
                                           in[prev_nb - 2u] != '*' && in[prev_nb - 2u] != '/' &&
                                           in[prev_nb - 2u] != '&' && in[prev_nb - 2u] != '|' &&
                                           in[prev_nb - 2u] != '^'))) {
          uint32_t lhs_end = prev_nb - 1u;
          while (lhs_end > body_start && is_space(in[lhs_end - 1u])) --lhs_end;
          if (lhs_end > body_start && in[lhs_end - 1u] == ']') {
            uint32_t d_br = 1u;
            uint32_t lb = lhs_end - 1u;
            while (lb > body_start && d_br > 0u) {
              --lb;
              if (in[lb] == ']') ++d_br;
              else if (in[lb] == '[') --d_br;
            }
            if (d_br == 0u) {
              uint32_t base_end = lb;
              while (base_end > body_start && is_space(in[base_end - 1u])) --base_end;
              CastType lhs_ct{};
              bool lhs_ok = false;
              if (base_end > body_start && in[base_end - 1u] == ')') {
                uint32_t d_p = 1u;
                uint32_t lp = base_end - 1u;
                while (lp > body_start && d_p > 0u) {
                  --lp;
                  if (in[lp] == ')') ++d_p;
                  else if (in[lp] == '(') --d_p;
                }
                if (d_p == 0u) {
                  uint32_t inner_p = lp + 1u;
                  while (inner_p < base_end - 1u && is_space(in[inner_p])) ++inner_p;
                  if (inner_p < base_end - 1u && in[inner_p] == '(') {
                    uint32_t cl = match_delim(in, base_end - 1u, inner_p, '(', ')');
                    if (cl < base_end - 1u) {
                      CastType ptr_ct{};
                      if (parse_cast_type(in, trim_slice(in, inner_p + 1u, cl), &ptr_ct) &&
                          ptr_ct.is_ptr && !ptr_ct.is_void_ptr) {
                        lhs_ct = ptr_ct;
                        lhs_ct.is_ptr = false;
                        lhs_ok = true;
                      }
                    }
                  }
                }
              } else {
                uint32_t bs = base_end;
                while (bs > body_start && is_ident_char(in[bs - 1u])) --bs;
                if (base_end > bs) {
                  int32_t vi = find_decl_var(in, dvars, dvar_count, {bs, base_end - bs});
                  if (vi >= 0 && dvars[vi].type.valid && dvars[vi].type.is_ptr && !dvars[vi].type.is_void_ptr) {
                    lhs_ct = dvars[vi].type;
                    lhs_ct.is_ptr = false;
                    lhs_ok = true;
                  }
                }
              }
              if (lhs_ok && same_cast_type(ct, lhs_ct) &&
                  expr_is_provably_non_pointer(in, {op.start, op.end - op.start}, dvars, dvar_count)) {
                should_strip = true;
              }
            }
          } else {
            uint32_t lhs_start = lhs_end;
            while (lhs_start > body_start && is_ident_char(in[lhs_start - 1u])) --lhs_start;
            if (lhs_end > lhs_start) {
              int32_t vi = find_decl_var(in, dvars, dvar_count, {lhs_start, lhs_end - lhs_start});
              if (vi >= 0 && dvars[vi].type.valid &&
                  (same_cast_type(ct, dvars[vi].type) ||
                   (!dvars[vi].type.is_ptr && !dvars[vi].type.is_float && !ct.is_float &&
                    ct.size >= dvars[vi].type.size && dvars[vi].type.size >= 4u)) &&
                  expr_is_provably_non_float_non_ptr(in, {op.start, op.end - op.start}, dvars, dvar_count)) {
                should_strip = true;
              }
            }
          }
        }
      }
    }

    // Rule B7: Strip widening/redundant integer cast at top level inside `[...]` subscript
    if (!should_strip && !ct.is_ptr && !ct.is_float && prev_nb > body_start && in[prev_nb - 1u] == '[') {
      if (op.kind == OpKind::CAST_PREFIX && !op.next_cast.is_ptr && !op.next_cast.is_float &&
          !op.next_cast.is_uintptr && ct.size >= op.next_cast.size &&
          ct.sign_kind == op.next_cast.sign_kind) {
        // PR #9993: keep the promotion in (uint64_t)(uint32_t)y * 4
        // (test_shift_and_element_provenance). It sets the width of the product
        // or shift. Drop it only when the inner cast is the complete index.
        const CastOperand inner = inspect_cast_operand(in, body_end, op.end);
        if (inner.kind != OpKind::NONE && inner.kind != OpKind::CAST_PREFIX && !inner.has_postfix) {
          uint32_t end = inner.end;
          while (end < body_end && is_space(in[end])) ++end;
          should_strip = end < body_end && in[end] == ']';
        }
      } else if (op.kind == OpKind::IDENT && !op.has_postfix) {
        int32_t vi = find_decl_var(in, dvars, dvar_count, op.ident_slice);
        if (vi >= 0 && dvars[vi].type.valid && !dvars[vi].type.is_ptr && !dvars[vi].type.is_float &&
            ct.size >= dvars[vi].type.size && ct.sign_kind == dvars[vi].type.sign_kind) {
          uint32_t after_op = op.end;
          while (after_op < body_end && is_space(in[after_op])) ++after_op;
          if (after_op < body_end && in[after_op] == ']') should_strip = true;
        }
      }
    }

    if (should_strip) {
      bool need_space = (i > body_start && is_ident_char(in[i - 1u]) && is_ident_char(in[after_cast]));
      strips[strip_count++] = {i, after_cast, need_space};
      i = after_cast - 1u;
    }
    }
  }

  if (strip_count == 0u) return PtrArrayRewriteStatus::Unchanged;

  // Pre-compute exact output length so overflow never writes past `dst_cap`.
  uint32_t needed = 0u;
  uint32_t check_cursor = 0u;
  for (uint32_t s = 0u; s < strip_count; ++s) {
    const StripSpan& st = strips[s];
    if (st.start < check_cursor) continue;
    needed += (st.start - check_cursor);
    if (st.insert_space) ++needed;
    check_cursor = st.end;
  }
  if (check_cursor < in_len) {
    needed += (in_len - check_cursor);
  }
  if (needed >= dst_cap) {
    *out_len = 0u;
    return PtrArrayRewriteStatus::Overflow;
  }

  // Single linear emission pass (safe in-place when in == dst since write_pos <= read_pos).
  uint32_t w = 0u;
  uint32_t cursor = 0u;
  for (uint32_t s = 0u; s < strip_count; ++s) {
    const StripSpan& st = strips[s];
    if (st.start < cursor) continue;
    uint32_t copy_len = st.start - cursor;
    if (in != dst || w != cursor) {
      for (uint32_t k = 0u; k < copy_len; ++k) dst[w++] = in[cursor + k];
    } else {
      w += copy_len;
    }
    if (st.insert_space) dst[w++] = ' ';
    cursor = st.end;
  }
  if (cursor < in_len) {
    uint32_t tail_len = in_len - cursor;
    if (in != dst || w != cursor) {
      for (uint32_t k = 0u; k < tail_len; ++k) dst[w++] = in[cursor + k];
    } else {
      w += tail_len;
    }
  }
  dst[w] = '\0';
  *out_len = w;
  return PtrArrayRewriteStatus::Rewritten;
}

// File-scope static BSS working buffers for Pass A (non-reentrant, WASM single-threaded).
// Keeps every function stack frame < 4 KiB (well below the 64 KiB wasm-ld default stack).
static Edit g_edits[kMaxEdits];
static VarEntry g_vars[kMaxVars];
static DerefMatch g_derefs[kMaxEdits];
static AllocRewrite g_alloc_rewrites[kMaxAllocRewrites];
static FreeCastRewrite g_free_rewrites[kMaxFreeRewrites];
static char g_tmp_a[65536];

static PtrArrayRewriteStatus rewrite_ptr_array_pass_a(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len,
    bool readable_mode) {
  if (out_len) *out_len = 0u;
  if (!src || !dst || !out_len || dst_cap == 0u) return PtrArrayRewriteStatus::InvalidArg;
  if (src_len == 0u) return PtrArrayRewriteStatus::Unchanged;

  Edit* edits = g_edits;
  uint32_t edit_count = 0u;

  uint32_t search_from = 0u;
  FuncSpan span{};
  while (edit_count < kMaxEdits && find_next_function_span(src, src_len, search_from, &span)) {
    search_from = span.body_close_brace + 1u;

    VarEntry* vars = g_vars;
    uint32_t var_count = 0u;

    parse_signature_params(src, span, readable_mode, vars, &var_count);
    parse_local_decls(src, span, readable_mode, vars, &var_count);

    DerefMatch* derefs = g_derefs;
    uint32_t deref_count = 0u;

  // Pass 2a: Scan function body for all matching `*(T *)...` dereferences.
  uint32_t body_start = span.body_open_brace + 1u;
  uint32_t body_end = span.body_close_brace;
  for (uint32_t i = body_start; i < body_end; ++i) {
    char c = src[i];
    if (c == '"' || c == '\'') {
      char q = c;
      ++i;
      while (i < body_end) {
        if (src[i] == '\\') { i += 2u; continue; }
        if (src[i] == q) break;
        ++i;
      }
      continue;
    }
    if (c == '/' && i + 1u < body_end && src[i + 1u] == '/') {
      i += 2u;
      while (i < body_end && src[i] != '\n') ++i;
      continue;
    }
    if (c == '/' && i + 1u < body_end && src[i + 1u] == '*') {
      i += 2u;
      while (i + 1u < body_end && !(src[i] == '*' && src[i + 1u] == '/')) ++i;
      ++i;
      continue;
    }
    if (c == '*' && i + 1u < body_end && src[i + 1u] == '(') {
      DerefMatch dm{};
      if (try_parse_deref_at(src, body_start, body_end, i, vars, var_count, readable_mode, &dm)) {
        if (dm.var_idx == 0xFFFFu) {
          if (deref_count < kMaxEdits) derefs[deref_count++] = dm;
          continue;
        }
        VarEntry& v = vars[dm.var_idx];
        if (dm.kind == EditKind::CAST_PTR_UNALIGNED_IDX) {
          if (v.is_u64_candidate) v.disqualified = true;
          if ((v.is_typed_ptr || v.is_void_ptr || v.is_u64_int) && deref_count < kMaxEdits) {
            derefs[deref_count++] = dm;
          }
        } else if (v.is_typed_ptr || v.is_void_ptr) {
          const bool type_matches = v.is_typed_ptr && !(v.is_const && !dm.elem.is_const) &&
              v.elem_size == dm.elem.size && v.elem_is_float == dm.elem.is_float &&
              v.elem_sign_kind == dm.elem.sign_kind;
          if (type_matches && deref_count < kMaxEdits) {
            derefs[deref_count++] = dm;
          } else if (dm.had_byte_cast_zero && !v.is_typed_array && deref_count < kMaxEdits) {
            dm.kind = EditKind::SIMPLIFY_ZERO_OFF_DEREF;
            derefs[deref_count++] = dm;
          } else if (dm.is_cast_ptr && deref_count < kMaxEdits) {
            derefs[deref_count++] = dm;
          }
        } else if (v.is_u64_candidate && !v.disqualified) {
          if (v.deref_count == 0u) {
            v.elem_size = dm.elem.size;
            v.elem_is_float = dm.elem.is_float;
            v.elem_sign_kind = dm.elem.sign_kind;
            v.inferred_type = dm.elem.base_type;
            v.deref_count = 1u;
            if (deref_count < kMaxEdits) derefs[deref_count++] = dm;
          } else if (v.elem_size == dm.elem.size && v.elem_is_float == dm.elem.is_float &&
                     v.elem_sign_kind == dm.elem.sign_kind) {
            // D8-R1-001 (test_arm64_ptr_array_pass_native): signed -1 and
            // UINT32_MAX have different values when added in 64 bits.
            ++v.deref_count;
            if (deref_count < kMaxEdits) derefs[deref_count++] = dm;
          } else {
            v.disqualified = true;
            if (dm.is_cast_ptr && deref_count < kMaxEdits) derefs[deref_count++] = dm;
          }
        } else if (v.is_u64_int && dm.is_cast_ptr && deref_count < kMaxEdits) {
          derefs[deref_count++] = dm;
        }
      }
    }
  }

  AllocRewrite* alloc_rewrites = g_alloc_rewrites;
  uint32_t alloc_rewrite_count = 0u;
  FreeCastRewrite* free_rewrites = g_free_rewrites;
  uint32_t free_rewrite_count = 0u;

  // Pass 2b (readable_mode): Verify every occurrence of each `uint64` candidate in the body
  // and collect redundant `free((void *)(uintptr_t)v)` simplifications.
  if (readable_mode) {
    bool any_candidate = false;
    for (uint32_t i = 0u; i < var_count; ++i) {
      if (vars[i].is_u64_candidate && !vars[i].disqualified && vars[i].deref_count > 0u) {
        any_candidate = true;
        break;
      }
    }
    if (any_candidate) {
      for (uint32_t i = body_start; i < body_end; ++i) {
        char c = src[i];
        if (c == '"' || c == '\'') {
          char q = c;
          ++i;
          while (i < body_end) {
            if (src[i] == '\\') { i += 2u; continue; }
            if (src[i] == q) break;
            ++i;
          }
          continue;
        }
        if (c == '/' && i + 1u < body_end && src[i + 1u] == '/') {
          i += 2u;
          while (i < body_end && src[i] != '\n') ++i;
          continue;
        }
        if (c == '/' && i + 1u < body_end && src[i + 1u] == '*') {
          i += 2u;
          while (i + 1u < body_end && !(src[i] == '*' && src[i + 1u] == '/')) ++i;
          ++i;
          continue;
        }
        if (!is_alpha(c)) continue;
        uint32_t id_start = i;
        while (i < body_end && is_ident_char(src[i])) ++i;
        uint32_t id_end = i;
        --i;

        uint32_t prev = id_start;
        while (prev > body_start && is_space(src[prev - 1u])) --prev;
        if (prev > body_start &&
            (src[prev - 1u] == '.' ||
             (prev >= body_start + 2u && src[prev - 2u] == '-' && src[prev - 1u] == '>'))) {
          continue;
        }

        int32_t vidx = find_var(src, vars, var_count, {id_start, id_end - id_start});
        if (vidx < 0) continue;
        VarEntry& v = vars[vidx];
        if (!v.is_u64_candidate || v.disqualified || v.deref_count == 0u) continue;

        if (!v.is_param && id_start >= v.decl_line_start && id_end <= v.decl_line_end) {
          if (id_start == v.name.off) continue;
        }

        bool in_matched_deref = false;
        for (uint32_t d = 0u; d < deref_count; ++d) {
          if (derefs[d].var_idx == static_cast<uint16_t>(vidx) && derefs[d].var_pos == id_start) {
            in_matched_deref = true;
            break;
          }
        }
        if (in_matched_deref) continue;

        if (is_null_check_occurrence(src, body_start, body_end, id_start, id_end)) continue;

        Slice free_arg{};
        if (is_free_arg_occurrence(src, body_start, body_end, id_start, id_end, &free_arg)) {
          if ((free_arg.off != id_start || free_arg.len != (id_end - id_start)) &&
              free_rewrite_count < kMaxFreeRewrites) {
            free_rewrites[free_rewrite_count++] = {static_cast<uint16_t>(vidx), free_arg};
          }
          continue;
        }

        Slice rhs_span{}, call_span{};
        if (is_alloc_or_null_assign_lhs(src, body_start, body_end, id_start, id_end, &rhs_span, &call_span)) {
          if (rhs_span.len > 0u && call_span.len > 0u &&
              (rhs_span.off != call_span.off || rhs_span.len != call_span.len) &&
              alloc_rewrite_count < kMaxAllocRewrites) {
            alloc_rewrites[alloc_rewrite_count++] = {static_cast<uint16_t>(vidx), rhs_span, call_span};
          }
          continue;
        }

        v.disqualified = true;
      }

      for (uint32_t i = 0u; i < var_count; ++i) {
        if (vars[i].is_u64_candidate && !vars[i].disqualified && vars[i].deref_count > 0u) {
          vars[i].promoted = true;
        }
      }
    }
  }

    // Pass 3: Collect final non-overlapping edits for this function atomically.
    // If kMaxEdits is exceeded mid-function, roll back all edits for this function
    // so partial promotion (e.g. RETYPE_VAR without STRIP_ALLOC_CAST) can never occur.
    const uint32_t fn_start_edits = edit_count;
    bool fn_overflow = false;
    auto push_fn_edit = [&](const Edit& e) {
      if (edit_count < kMaxEdits) {
        edits[edit_count++] = e;
      } else {
        fn_overflow = true;
      }
    };

    for (uint32_t i = 0u; i < var_count && !fn_overflow; ++i) {
      if (!vars[i].promoted) continue;
      Edit e{};
      e.start = vars[i].type_span.off;
      e.end = vars[i].name.off;
      e.kind = EditKind::RETYPE_VAR;
      e.var_idx = static_cast<uint16_t>(i);
      e.var_name = vars[i].name;
      e.inferred_type = vars[i].inferred_type;
      push_fn_edit(e);
      if (vars[i].alloc_init_span.len > 0u && vars[i].alloc_call_span.len > 0u && !fn_overflow) {
        Edit ae{};
        ae.start = vars[i].alloc_init_span.off;
        ae.end = vars[i].alloc_init_span.off + vars[i].alloc_init_span.len;
        ae.kind = EditKind::STRIP_ALLOC_CAST;
        ae.var_idx = static_cast<uint16_t>(i);
        ae.var_name = vars[i].name;
        ae.expr = vars[i].alloc_call_span;
        push_fn_edit(ae);
      }
    }

    for (uint32_t a = 0u; a < alloc_rewrite_count && !fn_overflow; ++a) {
      const AllocRewrite& ar = alloc_rewrites[a];
      if (!vars[ar.var_idx].promoted) continue;
      Edit e{};
      e.start = ar.rhs_span.off;
      e.end = ar.rhs_span.off + ar.rhs_span.len;
      e.kind = EditKind::STRIP_ALLOC_CAST;
      e.var_idx = ar.var_idx;
      e.var_name = vars[ar.var_idx].name;
      e.expr = ar.call_span;
      push_fn_edit(e);
    }

    for (uint32_t f = 0u; f < free_rewrite_count && !fn_overflow; ++f) {
      const FreeCastRewrite& fr = free_rewrites[f];
      if (!vars[fr.var_idx].promoted) continue;
      Edit e{};
      e.start = fr.arg_span.off;
      e.end = fr.arg_span.off + fr.arg_span.len;
      e.kind = EditKind::SIMPLIFY_FREE;
      e.var_idx = fr.var_idx;
      e.var_name = vars[fr.var_idx].name;
      push_fn_edit(e);
    }

    for (uint32_t d = 0u; d < deref_count && !fn_overflow; ++d) {
      const DerefMatch& dm = derefs[d];
      const bool promoted = (dm.var_idx != 0xFFFFu && vars[dm.var_idx].promoted);
      const bool is_cast_ptr = dm.is_cast_ptr && !promoted;
      if (dm.var_idx != 0xFFFFu) {
        const VarEntry& v = vars[dm.var_idx];
        if (!v.is_typed_ptr && !v.is_void_ptr && !v.promoted && !is_cast_ptr) continue;
      }
      Edit e{};
      e.start = dm.span_start;
      e.end = dm.span_end;
      e.kind = dm.kind;
      e.var_idx = dm.var_idx;
      e.var_name = (dm.var_idx != 0xFFFFu) ? vars[dm.var_idx].name : Slice{0u, 0u};
      e.num_val = dm.num_val;
      e.is_neg = dm.is_neg;
      e.base_is_byte_ptr = dm.base_is_byte_ptr;
      e.base_expr = dm.base_expr;
      e.cast_type_span = dm.cast_type_span;
      if (is_cast_ptr) {
        if (dm.kind == EditKind::DEREF_ZERO) e.kind = EditKind::CAST_PTR_ZERO;
        else if (dm.kind == EditKind::DEREF_CONST_IDX) e.kind = EditKind::CAST_PTR_CONST_IDX;
        else if (dm.kind == EditKind::DEREF_EXPR_IDX) e.kind = EditKind::CAST_PTR_EXPR_IDX;
        else if (dm.kind == EditKind::DEREF_SHIFT_IDX) e.kind = EditKind::CAST_PTR_SHIFT_IDX;
        else if (dm.kind == EditKind::DEREF_MUL_IDX) e.kind = EditKind::CAST_PTR_MUL_IDX;
      }
      e.expr = (dm.kind == EditKind::SIMPLIFY_ZERO_OFF_DEREF)
                   ? Slice{dm.span_start, dm.cast_close_pos - dm.span_start + 1u}
                   : dm.expr;
      push_fn_edit(e);
    }

    if (fn_overflow) {
      edit_count = fn_start_edits;
    }
  }

  if (edit_count == 0u) return PtrArrayRewriteStatus::Unchanged;
  sort_edits(edits, edit_count);

  // Single linear emission pass from `src` to `dst`.
  OutBuf out{dst, dst_cap, 0u, false};
  uint32_t cursor = 0u;
  for (uint32_t i = 0u; i < edit_count; ++i) {
    const Edit& e = edits[i];
    if (e.start < cursor) continue;
    out.put_bytes(src + cursor, e.start - cursor);
    // Use e.var_name / e.inferred_type directly (safe across multiple functions).
    auto emit_cast_ptr_base = [&]() {
      out.put_cstr("((");
      out.put_bytes(src + e.cast_type_span.off, e.cast_type_span.len);
      out.put_ch(')');
      if (!is_simple_ident(src, e.base_expr)) {
        out.put_ch('(');
        out.put_bytes(src + e.base_expr.off, e.base_expr.len);
        out.put_ch(')');
      } else {
        out.put_bytes(src + e.base_expr.off, e.base_expr.len);
      }
      out.put_ch(')');
    };
    switch (e.kind) {
      case EditKind::CAST_PTR_ZERO:
        out.put_cstr("*(");
        out.put_bytes(src + e.cast_type_span.off, e.cast_type_span.len);
        out.put_ch(')');
        if (!is_simple_ident(src, e.base_expr)) {
          out.put_ch('(');
          out.put_bytes(src + e.base_expr.off, e.base_expr.len);
          out.put_ch(')');
        } else {
          out.put_bytes(src + e.base_expr.off, e.base_expr.len);
        }
        break;
      case EditKind::CAST_PTR_CONST_IDX:
        emit_cast_ptr_base();
        out.put_ch('[');
        if (e.is_neg && e.num_val > 0ULL) out.put_ch('-');
        out.put_u64(e.num_val);
        out.put_ch(']');
        break;
      case EditKind::CAST_PTR_EXPR_IDX:
        emit_cast_ptr_base();
        out.put_ch('[');
        out.put_bytes(src + e.expr.off, e.expr.len);
        out.put_ch(']');
        break;
      case EditKind::CAST_PTR_SHIFT_IDX:
        emit_cast_ptr_base();
        out.put_ch('[');
        if (!is_simple_ident(src, e.expr)) {
          out.put_ch('(');
          out.put_bytes(src + e.expr.off, e.expr.len);
          out.put_ch(')');
        } else {
          out.put_bytes(src + e.expr.off, e.expr.len);
        }
        out.put_cstr(" << ");
        out.put_u64(e.num_val);
        out.put_ch(']');
        break;
      case EditKind::CAST_PTR_MUL_IDX:
        emit_cast_ptr_base();
        out.put_ch('[');
        if (!is_simple_ident(src, e.expr)) {
          out.put_ch('(');
          out.put_bytes(src + e.expr.off, e.expr.len);
          out.put_ch(')');
        } else {
          out.put_bytes(src + e.expr.off, e.expr.len);
        }
        out.put_cstr(" * ");
        out.put_u64(e.num_val);
        out.put_ch(']');
        break;
      case EditKind::CAST_PTR_UNALIGNED_IDX:
        out.put_cstr("*(");
        out.put_bytes(src + e.cast_type_span.off, e.cast_type_span.len);
        out.put_cstr(")&");
        if (!e.base_is_byte_ptr) {
          out.put_cstr("((unsigned char *)");
          if (!is_simple_ident(src, e.base_expr)) {
            out.put_ch('(');
            out.put_bytes(src + e.base_expr.off, e.base_expr.len);
            out.put_ch(')');
          } else {
            out.put_bytes(src + e.base_expr.off, e.base_expr.len);
          }
          out.put_ch(')');
        } else {
          out.put_bytes(src + e.base_expr.off, e.base_expr.len);
        }
        out.put_ch('[');
        if (e.is_neg && e.num_val > 0ULL) out.put_ch('-');
        out.put_u64(e.num_val);
        out.put_ch(']');
        break;
      case EditKind::RETYPE_VAR:
        out.put_bytes(src + e.inferred_type.off, e.inferred_type.len);
        out.put_cstr(" *");
        break;
      case EditKind::STRIP_ALLOC_CAST:
        out.put_bytes(src + e.expr.off, e.expr.len);
        break;
      case EditKind::SIMPLIFY_FREE:
        out.put_bytes(src + e.var_name.off, e.var_name.len);
        break;
      case EditKind::SIMPLIFY_ZERO_OFF_DEREF:
        out.put_bytes(src + e.expr.off, e.expr.len);
        out.put_bytes(src + e.var_name.off, e.var_name.len);
        break;
      case EditKind::DEREF_ZERO:
        out.put_ch('*');
        out.put_bytes(src + e.var_name.off, e.var_name.len);
        break;
      case EditKind::DEREF_CONST_IDX:
        out.put_bytes(src + e.var_name.off, e.var_name.len);
        out.put_ch('[');
        out.put_u64(e.num_val);
        out.put_ch(']');
        break;
      case EditKind::DEREF_EXPR_IDX:
        out.put_bytes(src + e.var_name.off, e.var_name.len);
        out.put_ch('[');
        out.put_bytes(src + e.expr.off, e.expr.len);
        out.put_ch(']');
        break;
      case EditKind::DEREF_SHIFT_IDX:
        out.put_bytes(src + e.var_name.off, e.var_name.len);
        out.put_ch('[');
        if (!is_simple_ident(src, e.expr)) {
          out.put_ch('(');
          out.put_bytes(src + e.expr.off, e.expr.len);
          out.put_ch(')');
        } else {
          out.put_bytes(src + e.expr.off, e.expr.len);
        }
        out.put_cstr(" << ");
        out.put_u64(e.num_val);
        out.put_ch(']');
        break;
      case EditKind::DEREF_MUL_IDX:
        out.put_bytes(src + e.var_name.off, e.var_name.len);
        out.put_ch('[');
        if (!is_simple_ident(src, e.expr)) {
          out.put_ch('(');
          out.put_bytes(src + e.expr.off, e.expr.len);
          out.put_ch(')');
        } else {
          out.put_bytes(src + e.expr.off, e.expr.len);
        }
        out.put_cstr(" * ");
        out.put_u64(e.num_val);
        out.put_ch(']');
        break;
    }
    cursor = e.end;
  }
  if (cursor < src_len) {
    out.put_bytes(src + cursor, src_len - cursor);
  }
  if (out.overflow) {
    *out_len = 0u;
    return PtrArrayRewriteStatus::Overflow;
  }
  out.data[out.len] = '\0';
  *out_len = out.len;
  return PtrArrayRewriteStatus::Rewritten;
}

}  // namespace

// Non-reentrant (WASM single-threaded execution only). Uses file-scope static BSS
// buffers (`g_tmp_a`, `g_edits`, `g_vars`, `g_derefs`, `g_strips`, `g_dvars`, etc.)
// which never alias caller-supplied scratch-arena `src`/`dst` buffers.
PtrArrayRewriteStatus rewrite_typed_pointers_c_ex(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len,
    bool readable_mode) {
  if (out_len) *out_len = 0u;
  if (!src || !dst || !out_len || dst_cap == 0u) {
    return PtrArrayRewriteStatus::InvalidArg;
  }

  // Reject overlapping [src, src + src_len) and [dst, dst + dst_cap) or address wraparound.
  const uintptr_t s0 = reinterpret_cast<uintptr_t>(src);
  const uintptr_t s1 = s0 + static_cast<uintptr_t>(src_len);
  const uintptr_t d0 = reinterpret_cast<uintptr_t>(dst);
  const uintptr_t d1 = d0 + static_cast<uintptr_t>(dst_cap);
  if (s1 < s0 || d1 < d0) {
    return PtrArrayRewriteStatus::InvalidArg;
  }
  if (src_len > 0u && s0 < d1 && d0 < s1) {
    return PtrArrayRewriteStatus::InvalidArg;
  }
  if (src_len == 0u) {
    return PtrArrayRewriteStatus::Unchanged;
  }

  uint32_t mid_len = 0u;
  const PtrArrayRewriteStatus st_a1 =
      rewrite_ptr_array_pass_a(src, src_len, dst, dst_cap, &mid_len, readable_mode);
  if (st_a1 == PtrArrayRewriteStatus::Overflow || st_a1 == PtrArrayRewriteStatus::InvalidArg) {
    *out_len = 0u;
    return st_a1;
  }

  if (st_a1 == PtrArrayRewriteStatus::Rewritten) {
    // Second Pass A iteration resolves 2-level indirect derefs like `*(T *)(*(U **)base + off)`
    // via file-scope static BSS `g_tmp_a` (non-reentrant, never aliases caller scratch `src`/`dst`).
    if (mid_len < sizeof(g_tmp_a)) {
      uint32_t next_a = 0u;
      for (uint32_t k = 0u; k < mid_len; ++k) g_tmp_a[k] = dst[k];
      const PtrArrayRewriteStatus st_a2 =
          rewrite_ptr_array_pass_a(g_tmp_a, mid_len, dst, dst_cap, &next_a, readable_mode);
      if (st_a2 == PtrArrayRewriteStatus::Overflow) {
        *out_len = 0u;
        return PtrArrayRewriteStatus::Overflow;
      }
      if (st_a2 == PtrArrayRewriteStatus::Rewritten) {
        mid_len = next_a;
      }
    }
    uint32_t cur_len = mid_len;
    for (uint32_t iter = 0u; iter < 3u; ++iter) {
      uint32_t next_len = 0u;
      const PtrArrayRewriteStatus st_b =
          strip_redundant_casts_pass_b(dst, cur_len, dst, dst_cap, &next_len, readable_mode);
      if (st_b == PtrArrayRewriteStatus::Overflow) {
        *out_len = 0u;
        return PtrArrayRewriteStatus::Overflow;
      }
      if (st_b != PtrArrayRewriteStatus::Rewritten) break;
      cur_len = next_len;
    }
    dst[cur_len] = '\0';
    *out_len = cur_len;
    return PtrArrayRewriteStatus::Rewritten;
  }

  uint32_t cur_len = 0u;
  const PtrArrayRewriteStatus st_b1 =
      strip_redundant_casts_pass_b(src, src_len, dst, dst_cap, &cur_len, readable_mode);
  if (st_b1 != PtrArrayRewriteStatus::Rewritten) {
    *out_len = 0u;
    return st_b1;
  }
  for (uint32_t iter = 0u; iter < 2u; ++iter) {
    uint32_t next_len = 0u;
    const PtrArrayRewriteStatus st_b =
        strip_redundant_casts_pass_b(dst, cur_len, dst, dst_cap, &next_len, readable_mode);
    if (st_b == PtrArrayRewriteStatus::Overflow) {
      *out_len = 0u;
      return PtrArrayRewriteStatus::Overflow;
    }
    if (st_b != PtrArrayRewriteStatus::Rewritten) break;
    cur_len = next_len;
  }
  dst[cur_len] = '\0';
  *out_len = cur_len;
  return PtrArrayRewriteStatus::Rewritten;
}

bool rewrite_typed_pointers_c(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len,
    bool readable_mode) {
  return rewrite_typed_pointers_c_ex(src, src_len, dst, dst_cap, out_len, readable_mode) ==
         PtrArrayRewriteStatus::Rewritten;
}

}  // namespace decompiler
}  // namespace hex
