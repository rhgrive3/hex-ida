#include "arm64_ptr_array_pass.hpp"

namespace hex {
namespace decompiler {

namespace {

static constexpr uint32_t kMaxVars = 128u;
static constexpr uint32_t kMaxEdits = 512u;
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
    break;
  }
  if (s.len == 0u) return false;

  uint8_t sz = 0u;
  bool is_flt = false;
  SignKind sk = SignKind::UNSIGNED;

  if (norm_type_eq(src, s, "char")) {
    sz = 1u;
    sk = SignKind::PLAIN_CHAR;
  } else if (norm_type_eq(src, s, "signed char") ||
             norm_type_eq(src, s, "int8_t") ||
             norm_type_eq(src, s, "int8") ||
             norm_type_eq(src, s, "__int8")) {
    sz = 1u;
    sk = SignKind::SIGNED;
  } else if (norm_type_eq(src, s, "unsigned char") ||
             norm_type_eq(src, s, "uint8_t") ||
             norm_type_eq(src, s, "uint8") ||
             norm_type_eq(src, s, "_BYTE") ||
             norm_type_eq(src, s, "unsigned __int8")) {
    sz = 1u;
    sk = SignKind::UNSIGNED;
  } else if (norm_type_eq(src, s, "short") ||
             norm_type_eq(src, s, "int16_t") ||
             norm_type_eq(src, s, "int16") ||
             norm_type_eq(src, s, "__int16")) {
    sz = 2u;
    sk = SignKind::SIGNED;
  } else if (norm_type_eq(src, s, "unsigned short") ||
             norm_type_eq(src, s, "uint16_t") ||
             norm_type_eq(src, s, "uint16") ||
             norm_type_eq(src, s, "_WORD") ||
             norm_type_eq(src, s, "unsigned __int16")) {
    sz = 2u;
    sk = SignKind::UNSIGNED;
  } else if (norm_type_eq(src, s, "int") ||
             norm_type_eq(src, s, "int32_t") ||
             norm_type_eq(src, s, "int32") ||
             norm_type_eq(src, s, "__int32")) {
    sz = 4u;
    sk = SignKind::SIGNED;
  } else if (norm_type_eq(src, s, "unsigned int") ||
             norm_type_eq(src, s, "uint32_t") ||
             norm_type_eq(src, s, "uint32") ||
             norm_type_eq(src, s, "_DWORD") ||
             norm_type_eq(src, s, "unsigned __int32")) {
    sz = 4u;
    sk = SignKind::UNSIGNED;
  } else if (norm_type_eq(src, s, "float")) {
    sz = 4u;
    is_flt = true;
    sk = SignKind::FLOAT;
  } else if (norm_type_eq(src, s, "long") ||
             norm_type_eq(src, s, "long long") ||
             norm_type_eq(src, s, "int64_t") ||
             norm_type_eq(src, s, "int64") ||
             norm_type_eq(src, s, "__int64")) {
    sz = 8u;
    sk = SignKind::SIGNED;
  } else if (norm_type_eq(src, s, "unsigned long") ||
             norm_type_eq(src, s, "unsigned long long") ||
             norm_type_eq(src, s, "uint64_t") ||
             norm_type_eq(src, s, "uint64") ||
             norm_type_eq(src, s, "_QWORD") ||
             norm_type_eq(src, s, "unsigned __int64") ||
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
             norm_type_eq(src, s, "unsigned __int128") ||
             norm_type_eq(src, s, "_OWORD")) {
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
         norm_type_eq(src, s, "uintptr_t") ||
         norm_type_eq(src, s, "__int64") ||
         norm_type_eq(src, s, "unsigned __int64");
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
         norm_type_eq(src, s, "__int32") ||
         norm_type_eq(src, s, "unsigned __int32") ||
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
  uint64_t v = 0ULL;
  for (uint32_t i = 0u; i < n; ++i) {
    if (!is_digit(src[s.off + i])) return false;
    uint64_t d = static_cast<uint64_t>(src[s.off + i] - '0');
    if (v > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) return false;
    v = v * 10ULL + d;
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
};

struct Edit {
  uint32_t start;
  uint32_t end;
  EditKind kind;
  uint16_t var_idx;
  uint64_t num_val;
  Slice expr;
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

static bool find_function_span(const char* src, uint32_t len, FuncSpan* out) {
  uint32_t pos = 0u;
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
        }
      }
    } else if (readable_mode && is_u64_int_type(src, ty)) {
      entry.is_u64_candidate = true;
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
          } else if (c == ',' && eq_pos == stmt.off + stmt.len) {
            has_top_comma = true;
            break;
          }
        }
      }
    }
    if (has_top_comma) continue;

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
    if (slice_eq_cstr(src, name, "sp") || slice_starts_with(src, name, "__hex_")) continue;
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
        }
      }
    } else if (readable_mode && is_u64_int_type(src, ty)) {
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
          Slice unwrapped = unwrap_int64_casts(src, init);
          if (is_simple_ident(src, unwrapped) && find_var(src, vars, *var_count, unwrapped) >= 0) {
            init_ok = true;
          } else {
            init_ok = false;
          }
        }
      }
      if (init_ok) {
        entry.is_u64_candidate = true;
        vars[(*var_count)++] = entry;
      }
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

// Parse `offset_expr` as a scaled byte offset (`byte_unit == true`) or element offset (`byte_unit == false`).
static bool match_offset_expr(
    const char* src,
    Slice offset_expr,
    uint8_t elem_size,
    bool byte_unit,
    bool allow_var_index,
    bool prefer_array_zero,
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
      // C pointer arithmetic on an already-typed `T *p`: `p + K` is ALREADY element-scaled -> `p[K]`.
      *out_kind = EditKind::DEREF_CONST_IDX;
      *out_num = lit;
      *out_expr = {0u, 0u};
      return true;
    }
    if ((lit % static_cast<uint64_t>(elem_size)) != 0ULL) return false;
    *out_kind = EditKind::DEREF_CONST_IDX;
    *out_num = lit / static_cast<uint64_t>(elem_size);
    *out_expr = {0u, 0u};
    return true;
  }

  // Element-unit simple identifier on already-typed `T *p`: `*(T *)(p + idx)` -> `p[idx]` (100% C11 exact!)
  if (!byte_unit) {
    if (is_simple_ident(src, s)) {
      *out_kind = EditKind::DEREF_EXPR_IDX;
      *out_num = 0ULL;
      *out_expr = s;
      return true;
    }
    return false;
  }

  // Variable byte-offset indexing is gated on `allow_var_index` (`readable_mode == true`)
  // so recompilable mode never alters 32-bit wrap / signedness semantics.
  if (!allow_var_index) return false;

  // 2. Byte pointer (elem_size == 1): any offset expression is directly `p[expr]`
  if (elem_size == 1u) {
    *out_kind = EditKind::DEREF_EXPR_IDX;
    *out_num = 0ULL;
    *out_expr = unwrap_index_casts(src, s);
    return true;
  }

  // 3. Shift: `idx << k` (including casted `(int32_t)idx << k`, `(uint64_t)idx << k`)
  Slice sh_lhs{}, sh_rhs{};
  if (split_top_binary(src, s, '<', '<', &sh_lhs, &sh_rhs)) {
    uint64_t k = 0ULL;
    uint8_t lg = log2_size(elem_size);
    if (lg != 255u && parse_u64_lit(src, sh_rhs, &k) && k >= static_cast<uint64_t>(lg) && k < 64ULL) {
      uint64_t rem = k - static_cast<uint64_t>(lg);
      Slice idx_clean = unwrap_index_casts(src, sh_lhs);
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

  // 4. Multiply: `idx * S` or `S * idx` (including `(int32_t)idx * S`, `(int64_t)idx * S`)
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
        uint64_t q = factor / static_cast<uint64_t>(elem_size);
        Slice idx_clean = unwrap_index_casts(src, idx_raw);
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
         (src[after] == '-' && after + 1u < end_pos && src[after + 1u] == '>'))) {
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
         (src[after] == '-' && after + 1u < end_pos && src[after + 1u] == '>'))) {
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

  // Case B: Additive expression `base + off` or `off + base`
  if (!parenthesized) return false;
  Slice add_lhs{}, add_rhs{};
  if (!split_top_binary(src, operand, '+', '\0', &add_lhs, &add_rhs)) return false;

  uint32_t vpos = 0u;
  bool is_addr_of = false;
  bool had_byte_cast = false;
  Slice off_expr{};
  int32_t vidx = match_base_var(src, add_lhs, vars, var_count, &vpos, &is_addr_of, &had_byte_cast);
  if (vidx >= 0) {
    off_expr = add_rhs;
  } else {
    vidx = match_base_var(src, add_rhs, vars, var_count, &vpos, &is_addr_of, &had_byte_cast);
    if (vidx >= 0) off_expr = add_lhs;
  }
  if (vidx < 0) return false;

  const VarEntry& v = vars[vidx];
  if (v.is_const && is_write_context(src, body_start, end_pos, star_pos, op_end)) {
    return false;
  }

  // CRITICAL C11 pointer arithmetic semantics:
  // - For `&arr + off` WITHOUT a byte-unit cast (`(uintptr_t)&arr`, `(char *)&arr`, etc.),
  //   C11 scales by `sizeof(arr)`, NOT by bytes or `sizeof(T)` -> MUST NOT rewrite!
  if (is_addr_of && !had_byte_cast) return false;

  // - For an already-typed `T *p` or `T arr[N]`:
  //   - With a byte-unit cast (`(uintptr_t)p + C`, `(char *)p + C`, `(uint8_t *)p + C`),
  //     addition is in BYTES (`byte_unit = true`) -> divide by `sizeof(T)`.
  //   - Without a byte-unit cast (`p + K`, `arr + K`), C11 addition is ALREADY in ELEMENTS
  //     (`byte_unit = false`) -> `p[K]`, NEVER divide by `sizeof(T)`!
  // - For a `uint64` integer candidate (`readable_mode == true`):
  //   - Addition is ALWAYS in BYTES (`byte_unit = true`).
  const bool byte_unit = v.is_u64_candidate || had_byte_cast;

  EditKind kind = EditKind::DEREF_ZERO;
  uint64_t num_val = 0ULL;
  Slice idx_expr{0u, 0u};
  if (!match_offset_expr(src, off_expr, elem.size, byte_unit, readable_mode, v.is_typed_array && is_addr_of, &kind, &num_val, &idx_expr)) {
    return false;
  }

  out->span_start = star_pos;
  out->span_end = op_end;
  out->var_pos = vpos;
  out->var_idx = static_cast<uint16_t>(vidx);
  out->elem = elem;
  out->kind = kind;
  out->num_val = num_val;
  out->expr = idx_expr;
  return true;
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

}  // namespace

bool rewrite_typed_pointers_c(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len,
    bool readable_mode) {
  if (out_len) *out_len = 0u;
  if (!src || src_len == 0u || !dst || dst_cap == 0u || !out_len) return false;

  FuncSpan span{};
  if (!find_function_span(src, src_len, &span)) return false;

  VarEntry vars[kMaxVars];
  uint32_t var_count = 0u;

  parse_signature_params(src, span, readable_mode, vars, &var_count);
  parse_local_decls(src, span, readable_mode, vars, &var_count);
  if (var_count == 0u) return false;

  DerefMatch derefs[kMaxEdits];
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
        VarEntry& v = vars[dm.var_idx];
        if (v.is_typed_ptr) {
          // In recompilable mode (`readable_mode == false`), require EXACT sign_kind match
          // so signed vs unsigned shift, extension, and comparison semantics never change.
          const bool type_matches = readable_mode
              ? (v.elem_size == dm.elem.size && v.elem_is_float == dm.elem.is_float)
              : (v.elem_size == dm.elem.size && v.elem_is_float == dm.elem.is_float &&
                 v.elem_sign_kind == dm.elem.sign_kind);
          if (type_matches && deref_count < kMaxEdits) {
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
          } else if (v.elem_size == dm.elem.size && v.elem_is_float == dm.elem.is_float) {
            ++v.deref_count;
            if (deref_count < kMaxEdits) derefs[deref_count++] = dm;
          } else {
            v.disqualified = true;
          }
        }
      }
    }
  }

  AllocRewrite alloc_rewrites[kMaxAllocRewrites];
  uint32_t alloc_rewrite_count = 0u;
  FreeCastRewrite free_rewrites[kMaxFreeRewrites];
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

  // Pass 3: Collect final non-overlapping edits.
  Edit edits[kMaxEdits];
  uint32_t edit_count = 0u;

  for (uint32_t i = 0u; i < var_count; ++i) {
    if (!vars[i].promoted) continue;
    if (edit_count < kMaxEdits) {
      Edit e{};
      e.start = vars[i].type_span.off;
      e.end = vars[i].name.off;
      e.kind = EditKind::RETYPE_VAR;
      e.var_idx = static_cast<uint16_t>(i);
      edits[edit_count++] = e;
    }
    if (vars[i].alloc_init_span.len > 0u && vars[i].alloc_call_span.len > 0u && edit_count < kMaxEdits) {
      Edit e{};
      e.start = vars[i].alloc_init_span.off;
      e.end = vars[i].alloc_init_span.off + vars[i].alloc_init_span.len;
      e.kind = EditKind::STRIP_ALLOC_CAST;
      e.var_idx = static_cast<uint16_t>(i);
      e.expr = vars[i].alloc_call_span;
      edits[edit_count++] = e;
    }
  }

  for (uint32_t a = 0u; a < alloc_rewrite_count; ++a) {
    const AllocRewrite& ar = alloc_rewrites[a];
    if (!vars[ar.var_idx].promoted) continue;
    if (edit_count < kMaxEdits) {
      Edit e{};
      e.start = ar.rhs_span.off;
      e.end = ar.rhs_span.off + ar.rhs_span.len;
      e.kind = EditKind::STRIP_ALLOC_CAST;
      e.var_idx = ar.var_idx;
      e.expr = ar.call_span;
      edits[edit_count++] = e;
    }
  }

  for (uint32_t f = 0u; f < free_rewrite_count; ++f) {
    const FreeCastRewrite& fr = free_rewrites[f];
    if (!vars[fr.var_idx].promoted) continue;
    if (edit_count < kMaxEdits) {
      Edit e{};
      e.start = fr.arg_span.off;
      e.end = fr.arg_span.off + fr.arg_span.len;
      e.kind = EditKind::SIMPLIFY_FREE;
      e.var_idx = fr.var_idx;
      edits[edit_count++] = e;
    }
  }

  for (uint32_t d = 0u; d < deref_count; ++d) {
    const DerefMatch& dm = derefs[d];
    const VarEntry& v = vars[dm.var_idx];
    if (!v.is_typed_ptr && !v.promoted) continue;
    if (edit_count < kMaxEdits) {
      Edit e{};
      e.start = dm.span_start;
      e.end = dm.span_end;
      e.kind = dm.kind;
      e.var_idx = dm.var_idx;
      e.num_val = dm.num_val;
      e.expr = dm.expr;
      edits[edit_count++] = e;
    }
  }

  if (edit_count == 0u) return false;
  sort_edits(edits, edit_count);

  // Single linear emission pass from `src` to `dst`.
  OutBuf out{dst, dst_cap, 0u, false};
  uint32_t cursor = 0u;
  for (uint32_t i = 0u; i < edit_count; ++i) {
    const Edit& e = edits[i];
    if (e.start < cursor) continue;
    out.put_bytes(src + cursor, e.start - cursor);
    const VarEntry& v = vars[e.var_idx];
    switch (e.kind) {
      case EditKind::RETYPE_VAR:
        out.put_bytes(src + v.inferred_type.off, v.inferred_type.len);
        out.put_cstr(" *");
        break;
      case EditKind::STRIP_ALLOC_CAST:
        out.put_bytes(src + e.expr.off, e.expr.len);
        break;
      case EditKind::SIMPLIFY_FREE:
        out.put_bytes(src + v.name.off, v.name.len);
        break;
      case EditKind::DEREF_ZERO:
        out.put_ch('*');
        out.put_bytes(src + v.name.off, v.name.len);
        break;
      case EditKind::DEREF_CONST_IDX:
        out.put_bytes(src + v.name.off, v.name.len);
        out.put_ch('[');
        out.put_u64(e.num_val);
        out.put_ch(']');
        break;
      case EditKind::DEREF_EXPR_IDX:
        out.put_bytes(src + v.name.off, v.name.len);
        out.put_ch('[');
        out.put_bytes(src + e.expr.off, e.expr.len);
        out.put_ch(']');
        break;
      case EditKind::DEREF_SHIFT_IDX:
        out.put_bytes(src + v.name.off, v.name.len);
        out.put_ch('[');
        out.put_bytes(src + e.expr.off, e.expr.len);
        out.put_cstr(" << ");
        out.put_u64(e.num_val);
        out.put_ch(']');
        break;
      case EditKind::DEREF_MUL_IDX:
        out.put_bytes(src + v.name.off, v.name.len);
        out.put_ch('[');
        out.put_bytes(src + e.expr.off, e.expr.len);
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
    return false;
  }
  out.data[out.len] = '\0';
  *out_len = out.len;
  return true;
}

}  // namespace decompiler
}  // namespace hex
