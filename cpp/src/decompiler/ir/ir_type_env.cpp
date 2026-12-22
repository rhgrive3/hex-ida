#include "ir_type_env.hpp"

#include "../../../include/hex_core/types.hpp"

namespace hex {
namespace decompiler {
namespace ir {

namespace {

inline uint32_t cstr_len_bounded(const char* s, uint32_t max_len) {
  if (s == nullptr) return 0u;
  uint32_t n = 0u;
  while (n < max_len && s[n] != '\0') {
    ++n;
  }
  return n;
}

inline uint32_t cstr_len(const char* s) {
  if (s == nullptr) return 0u;
  uint32_t n = 0u;
  while (s[n] != '\0') {
    ++n;
  }
  return n;
}

inline bool ascii_is_space(char c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f';
}

inline bool str_eq_n(const char* a, uint32_t a_len, const char* b, uint32_t b_len) {
  if (a_len != b_len) return false;
  if (a_len == 0u) return true;
  return hex::mem_cmp(a, b, a_len) == 0;
}

inline bool str_eq_lit(const char* a, uint32_t a_len, const char* lit) {
  const uint32_t b_len = cstr_len(lit);
  return str_eq_n(a, a_len, lit, b_len);
}

inline bool starts_with_lit(const char* s, uint32_t len, const char* lit) {
  const uint32_t l = cstr_len(lit);
  if (len < l) return false;
  return hex::mem_cmp(s, lit, l) == 0;
}

inline void copy_bounded(
    char* dst,
    uint32_t dst_cap,
    uint16_t* out_len,
    const char* src,
    uint32_t src_len) {
  if (dst == nullptr || dst_cap == 0u) {
    if (out_len != nullptr) *out_len = 0u;
    return;
  }
  hex::mem_set(dst, 0, dst_cap);
  if (src == nullptr || src_len == 0u) {
    if (out_len != nullptr) *out_len = 0u;
    return;
  }
  const uint32_t max_copy = dst_cap - 1u;
  const uint32_t copy_n = src_len < max_copy ? src_len : max_copy;
  hex::mem_copy(dst, src, copy_n);
  dst[copy_n] = '\0';
  if (out_len != nullptr) *out_len = static_cast<uint16_t>(copy_n);
}

// Trim leading and trailing ASCII whitespace.
inline void trim_span(const char*& p, uint32_t& len) {
  while (len > 0u && ascii_is_space(p[0])) {
    ++p;
    --len;
  }
  while (len > 0u && ascii_is_space(p[len - 1u])) {
    --len;
  }
}

inline uint16_t bytes_to_bits_clamped(uint32_t bytes) {
  if (bytes >= 8192u) return 0xFFFFu;
  return static_cast<uint16_t>(bytes * 8u);
}

// Format unsigned integer into decimal ASCII (returns digit count).
inline uint32_t format_u32(uint32_t v, char* buf, uint32_t cap) {
  if (cap == 0u) return 0u;
  char tmp[12];
  uint32_t n = 0u;
  do {
    tmp[n++] = static_cast<char>('0' + (v % 10u));
    v /= 10u;
  } while (v > 0u && n < sizeof(tmp));
  const uint32_t out_n = n < cap ? n : cap;
  for (uint32_t i = 0u; i < out_n; ++i) {
    buf[i] = tmp[n - 1u - i];
  }
  return out_n;
}

// C & C++ reserved keywords (sorted/checked deterministically).
const char* const kReservedKeywords[] = {
    "alignas",   "alignof",   "and",       "and_eq",   "asm",
    "auto",      "bitand",    "bitor",     "bool",     "break",
    "case",      "catch",     "char",      "char8_t",  "char16_t",
    "char32_t",  "class",     "compl",     "concept",  "const",
    "consteval", "constexpr", "constinit", "const_cast", "continue",
    "co_await",  "co_return", "co_yield",  "decltype", "default",
    "delete",    "do",        "double",    "dynamic_cast", "else",
    "enum",      "explicit",  "export",    "extern",   "false",
    "final",     "float",     "for",       "friend",   "goto",
    "if",        "inline",    "int",       "long",     "mutable",
    "namespace", "new",       "noexcept",  "not",      "not_eq",
    "nullptr",   "operator",  "or",        "or_eq",    "override",
    "private",   "protected", "public",    "register", "reinterpret_cast",
    "requires",  "restrict",  "return",    "short",    "signed",
    "sizeof",    "static",    "static_assert", "static_cast", "struct",
    "switch",    "template",  "this",      "thread_local", "throw",
    "true",      "try",       "typedef",   "typeid",   "typename",
    "union",     "unsigned",  "using",     "virtual",  "void",
    "volatile",  "wchar_t",   "while",     "xor",      "xor_eq",
    "_Alignas",  "_Alignof",  "_Atomic",   "_Bool",    "_Complex",
    "_Generic",  "_Imaginary", "_Noreturn", "_Static_assert", "_Thread_local",
};

}  // namespace

// ============================================================================
// IrType Factories & Equality / Compatibility
// ============================================================================

IrType IrType::unknown() {
  IrType t = {};
  t.kind = TypeKind::UNKNOWN;
  t.til_tid = TIL_TYPE_UNKNOWN;
  return t;
}

IrType IrType::int_n(uint16_t bits) {
  IrType t = {};
  if (bits == 0u) return unknown();
  t.kind = TypeKind::INT_N;
  t.bit_width = bits;
  t.til_tid = TIL_TYPE_UNKNOWN;
  return t;
}

IrType IrType::uint_n(uint16_t bits) {
  IrType t = {};
  if (bits == 0u) return unknown();
  t.kind = TypeKind::UINT_N;
  t.bit_width = bits;
  t.til_tid = TIL_TYPE_UNKNOWN;
  return t;
}

IrType IrType::ptr(
    uint8_t depth,
    const char* type_name,
    uint32_t type_name_len,
    TilTypeId tid,
    uint8_t is_const_flag) {
  IrType t = {};
  t.kind = TypeKind::PTR;
  t.ptr_depth = depth == 0u ? 1u : (depth > 7u ? 7u : depth);
  t.is_const = is_const_flag ? 1u : 0u;
  t.bit_width = 64u;
  t.til_tid = tid;
  if (type_name != nullptr && type_name_len > 0u) {
    copy_bounded(t.name, HEX_USER_CTX_TYPE_CAP, &t.name_len, type_name, type_name_len);
  }
  return t;
}

IrType IrType::struct_offset_type(
    const char* struct_name,
    uint32_t struct_name_len,
    int32_t offset,
    uint16_t field_bits,
    TilTypeId tid,
    uint8_t ptr_depth) {
  IrType t = {};
  t.kind = TypeKind::STRUCT_OFFSET;
  t.ptr_depth = ptr_depth;
  t.bit_width = field_bits;
  t.til_tid = tid;
  t.struct_offset = offset;
  if (struct_name != nullptr && struct_name_len > 0u) {
    copy_bounded(t.name, HEX_USER_CTX_TYPE_CAP, &t.name_len, struct_name, struct_name_len);
  }
  return t;
}

IrType IrType::float32(uint16_t bits) {
  IrType t = {};
  t.kind = TypeKind::FLOAT;
  t.bit_width = bits == 0u ? 32u : bits;
  t.til_tid = (t.bit_width == 16u) ? TIL_TYPE_F16 : TIL_TYPE_F32;
  return t;
}

IrType IrType::float64() {
  IrType t = {};
  t.kind = TypeKind::DOUBLE;
  t.bit_width = 64u;
  t.til_tid = TIL_TYPE_F64;
  return t;
}

IrType IrType::vec(uint16_t bits) {
  IrType t = {};
  t.kind = TypeKind::VEC;
  t.bit_width = bits == 0u ? 128u : bits;
  t.til_tid = TIL_TYPE_V128;
  return t;
}

IrType IrType::func(const char* func_name, uint32_t func_name_len) {
  IrType t = {};
  t.kind = TypeKind::FUNC;
  t.bit_width = 64u;
  t.til_tid = TIL_TYPE_UNKNOWN;
  if (func_name != nullptr && func_name_len > 0u) {
    copy_bounded(t.name, HEX_USER_CTX_TYPE_CAP, &t.name_len, func_name, func_name_len);
  }
  return t;
}

bool IrType::equals(const IrType& other) const {
  if (kind != other.kind) return false;
  if (ptr_depth != other.ptr_depth) return false;
  if (is_const != other.is_const) return false;
  if (bit_width != other.bit_width) return false;
  if (til_tid != other.til_tid) return false;
  if (struct_offset != other.struct_offset) return false;
  return str_eq_n(name, name_len, other.name, other.name_len);
}

bool IrType::compatible_with(const IrType& other) const {
  if (kind == TypeKind::UNKNOWN || other.kind == TypeKind::UNKNOWN) return true;
  if (kind != other.kind) return false;
  switch (kind) {
    case TypeKind::INT_N:
    case TypeKind::UINT_N:
    case TypeKind::FLOAT:
    case TypeKind::DOUBLE:
    case TypeKind::VEC:
      return bit_width == other.bit_width;
    case TypeKind::PTR:
      if (ptr_depth != other.ptr_depth) return false;
      if (name_len > 0u && other.name_len > 0u &&
          !str_eq_n(name, name_len, other.name, other.name_len)) {
        return false;
      }
      if (til_tid != TIL_TYPE_UNKNOWN && other.til_tid != TIL_TYPE_UNKNOWN &&
          til_tid != other.til_tid) {
        return false;
      }
      return true;
    case TypeKind::STRUCT_OFFSET:
      if (ptr_depth != other.ptr_depth) return false;
      if (struct_offset != other.struct_offset) return false;
      if (name_len > 0u && other.name_len > 0u &&
          !str_eq_n(name, name_len, other.name, other.name_len)) {
        return false;
      }
      if (bit_width != 0u && other.bit_width != 0u && bit_width != other.bit_width) {
        return false;
      }
      return true;
    case TypeKind::FUNC:
      if (name_len > 0u && other.name_len > 0u &&
          !str_eq_n(name, name_len, other.name, other.name_len)) {
        return false;
      }
      return true;
    case TypeKind::UNKNOWN:
      return true;
  }
  return false;
}

// ============================================================================
// Converters: C Type String / HexTypeId / HexArgClass -> IrType
// ============================================================================

namespace {

bool is_ident_char(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
         (c >= '0' && c <= '9') || c == '_';
}

// Match both unnamed `ret (*)(args)` and named `ret (*cb)(args)` function pointers.
uint32_t func_ptr_syntax_depth(const char* p, uint32_t n) {
  // Skip whitespace and C/C++ comments (returns false on unterminated /* comment).
  auto skip_ws_and_comments = [&](uint32_t& pos) -> bool {
    while (pos < n) {
      if (ascii_is_space(p[pos])) {
        ++pos;
        continue;
      }
      if (p[pos] == '/' && pos + 1u < n && p[pos + 1u] == '*') {
        pos += 2u;
        while (pos + 1u < n && !(p[pos] == '*' && p[pos + 1u] == '/')) ++pos;
        if (pos + 1u >= n) return false;
        pos += 2u;
        continue;
      }
      if (p[pos] == '/' && pos + 1u < n && p[pos + 1u] == '/') {
        pos += 2u;
        while (pos < n && p[pos] != '\n') ++pos;
        continue;
      }
      break;
    }
    return true;
  };
  // Skip complete lexical tokens before balancing parentheses. A quote or
  // comment containing ')' is not a declarator delimiter.
  auto skip_token = [&](uint32_t& pos) -> bool {
    if (p[pos] == '\'' || p[pos] == '"') {
      const char quote = p[pos++];
      while (pos < n) {
        const char c = p[pos++];
        if (c == quote) return true;
        if (c == '\\') {
          if (pos == n) return false;
          ++pos;
        }
      }
      return false;
    }
    if (p[pos] == '/' && pos + 1u < n && (p[pos + 1u] == '*' || p[pos + 1u] == '/')) {
      return skip_ws_and_comments(pos);
    }
    ++pos;
    return true;
  };
  auto skip_group = [&](uint32_t& pos) -> bool {
    uint32_t depth = 1u;
    ++pos;
    while (pos < n && depth != 0u) {
      if (p[pos] == '(') { ++depth; ++pos; }
      else if (p[pos] == ')') { --depth; ++pos; }
      else if (!skip_token(pos)) return false;
    }
    return depth == 0u;
  };
  auto is_paren_type_specifier = [&](uint32_t start, uint32_t len) -> bool {
    return str_eq_lit(p + start, len, "_Atomic") ||
           str_eq_lit(p + start, len, "typeof") ||
           str_eq_lit(p + start, len, "__typeof__") ||
           str_eq_lit(p + start, len, "__typeof") ||
           str_eq_lit(p + start, len, "typeof_unqual");
  };
  auto is_paren_attr_specifier = [&](uint32_t start, uint32_t len) -> bool {
    return str_eq_lit(p + start, len, "__attribute__") ||
           str_eq_lit(p + start, len, "__attribute") ||
           str_eq_lit(p + start, len, "_Alignas") ||
           str_eq_lit(p + start, len, "alignas");
  };

  // Scan forward to the outer declarator '(', skipping parenthesized type
  // specifiers/attributes (e.g. _Atomic(...), typeof(...), __attribute__((...)), _Alignas(...))
  // and any intervening whitespace or comments.
  uint32_t i = 0u;
  bool seen_non_attr_prefix = false;
  uint32_t last_ident_start = 0u;
  uint32_t last_ident_len = 0u;
  while (i < n) {
    if (!skip_ws_and_comments(i)) return 2u;
    if (i >= n) return 0u;
    if (p[i] == '(') {
      if (last_ident_len > 0u &&
          (is_paren_type_specifier(last_ident_start, last_ident_len) ||
           is_paren_attr_specifier(last_ident_start, last_ident_len))) {
        if (!skip_group(i)) return 2u;
        last_ident_len = 0u;
        continue;
      }
      break;
    }
    if (is_ident_char(p[i])) {
      last_ident_start = i;
      while (i < n && is_ident_char(p[i])) ++i;
      last_ident_len = i - last_ident_start;
      if (!is_paren_attr_specifier(last_ident_start, last_ident_len)) {
        seen_non_attr_prefix = true;
      }
    } else {
      last_ident_len = 0u;
      seen_non_attr_prefix = true;
      if (!skip_token(i)) return 2u;
    }
  }
  if (i >= n) return 0u;
  // Never search inside a rejected outer declarator for a nested callback.
  // A nonzero unsupported depth forces the caller to keep UNKNOWN.
  if (i == 0u || !seen_non_attr_prefix) return 2u;
  uint32_t j = i + 1u;
  if (!skip_ws_and_comments(j)) return 2u;
  if (j >= n || p[j] != '*') return 2u;
  ++j;
  uint32_t depth = 1u;
  while (j < n) {
    if (!skip_ws_and_comments(j)) return 2u;
    if (j >= n || p[j] == ')') break;
    if (p[j] == '*') {
      ++depth;
      ++j;
    } else if (is_ident_char(p[j])) {
      ++j;
    } else {
      return 2u;
    }
  }
  if (j >= n || p[j] != ')') return 2u;
  ++j;
  if (!skip_ws_and_comments(j)) return 2u;
  if (j >= n || p[j] != '(') return 2u;
  if (!skip_group(j)) return 2u;
  // Allow trailing whitespace, comments, and trailing __attribute__((...)).
  for (;;) {
    if (!skip_ws_and_comments(j)) return 2u;
    if (j >= n) break;
    if (is_ident_char(p[j])) {
      const uint32_t tok_s = j;
      while (j < n && is_ident_char(p[j])) ++j;
      const uint32_t tok_len = j - tok_s;
      if (str_eq_lit(p + tok_s, tok_len, "__attribute__") ||
          str_eq_lit(p + tok_s, tok_len, "__attribute")) {
        if (!skip_ws_and_comments(j)) return 2u;
        if (j >= n || p[j] != '(' || !skip_group(j)) return 2u;
        continue;
      }
    }
    return 2u;
  }
  return depth;
}

const char* builtin_til_c_name(TilTypeId tid, uint32_t* out_len) {
  switch (tid) {
    case TIL_TYPE_BOOL:     *out_len = 4u;  return "bool";
    case TIL_TYPE_I8:       *out_len = 6u;  return "int8_t";
    case TIL_TYPE_U8:       *out_len = 7u;  return "uint8_t";
    case TIL_TYPE_I16:      *out_len = 7u;  return "int16_t";
    case TIL_TYPE_U16:      *out_len = 8u;  return "uint16_t";
    case TIL_TYPE_I32:      *out_len = 7u;  return "int32_t";
    case TIL_TYPE_U32:      *out_len = 8u;  return "uint32_t";
    case TIL_TYPE_I64:      *out_len = 7u;  return "int64_t";
    case TIL_TYPE_U64:      *out_len = 8u;  return "uint64_t";
    case TIL_TYPE_I128:     *out_len = 10u; return "__int128_t";
    case TIL_TYPE_U128:     *out_len = 11u; return "__uint128_t";
    case TIL_TYPE_F16:      *out_len = 8u;  return "_Float16";
    case TIL_TYPE_F32:      *out_len = 5u;  return "float";
    case TIL_TYPE_F64:      *out_len = 6u;  return "double";
    case TIL_TYPE_V128:     *out_len = 6u;  return "v128_t";
    case TIL_TYPE_OBJC_ID:  *out_len = 2u;  return "id";
    case TIL_TYPE_OBJC_SEL: *out_len = 3u;  return "SEL";
    default:                *out_len = 0u;  return nullptr;
  }
}

}  // namespace

IrType parse_c_type(const char* type_str, uint32_t len, uint16_t long_double_bits) {
  if (type_str == nullptr || len == 0u) return IrType::unknown();
  const char* p = type_str;
  uint32_t n = len;
  trim_span(p, n);
  if (n == 0u) return IrType::unknown();

  // Function pointer syntax: `...(*)...` or `...(*name)(...)`
  const uint32_t function_pointer_depth = func_ptr_syntax_depth(p, n);
  if (function_pointer_depth > 1u) return IrType::unknown();
  if (function_pointer_depth == 1u) return IrType::func(p, n);

  // Strip leading `const ` / `volatile ` qualifiers while tracking constness.
  uint8_t is_const_flag = 0u;
  for (;;) {
    if (n > 5u && starts_with_lit(p, n, "const") && ascii_is_space(p[5])) {
      is_const_flag = 1u;
      p += 5u;
      n -= 5u;
      trim_span(p, n);
    } else if (n > 8u && starts_with_lit(p, n, "volatile") && ascii_is_space(p[8])) {
      p += 8u;
      n -= 8u;
      trim_span(p, n);
    } else {
      break;
    }
  }
  if (n == 0u) return IrType::unknown();

  // Count trailing pointer stars (allowing spaces / trailing `const`).
  uint8_t ptr_depth = 0u;
  const char* base_p = p;
  uint32_t base_n = n;
  // Tracks whether `const` was stripped to the left of all `*` (qualifying the
  // pointee or non-pointer base type). Reset whenever another `*` is stripped,
  // avoiding any bitmask saturation collision at 8+ pointer levels.
  bool const_after_last_star = false;
  for (;;) {
    trim_span(base_p, base_n);
    for (;;) {
      if (base_n >= 5u &&
          hex::mem_cmp(base_p + base_n - 5u, "const", 5u) == 0 &&
          (base_n == 5u || ascii_is_space(base_p[base_n - 6u]) || base_p[base_n - 6u] == '*')) {
        const_after_last_star = true;
        base_n -= 5u;
        trim_span(base_p, base_n);
        continue;
      }
      if (base_n >= 8u &&
          hex::mem_cmp(base_p + base_n - 8u, "volatile", 8u) == 0 &&
          (base_n == 8u || ascii_is_space(base_p[base_n - 9u]) || base_p[base_n - 9u] == '*')) {
        base_n -= 8u;
        trim_span(base_p, base_n);
        continue;
      }
      if (base_n >= 8u &&
          hex::mem_cmp(base_p + base_n - 8u, "restrict", 8u) == 0 &&
          (base_n == 8u || ascii_is_space(base_p[base_n - 9u]) || base_p[base_n - 9u] == '*')) {
        base_n -= 8u;
        trim_span(base_p, base_n);
        continue;
      }
      break;
    }
    if (base_n > 0u && base_p[base_n - 1u] == '*') {
      if (ptr_depth < 7u) ++ptr_depth;
      const_after_last_star = false;
      --base_n;
      continue;
    }
    break;
  }

  if (const_after_last_star) is_const_flag = 1u;
  if (base_n == 0u) return IrType::unknown();

  if (ptr_depth > 0u) {
    return IrType::ptr(ptr_depth, base_p, base_n, TIL_TYPE_UNKNOWN, is_const_flag);
  }

  p = base_p;
  n = base_n;
  auto with_const = [&is_const_flag](IrType t) -> IrType {
    if (!t.is_unknown() && is_const_flag != 0u) {
      t.is_const = 1u;
    }
    return t;
  };

  // Floating-point types. `long` and `double` may be separated by any
  // whitespace, as in the ABI classifier's has_long_double_spelling (PR
  // #10016 review thread 4838360687: `long\tdouble` stayed UNKNOWN and so
  // escaped the return-bank check; regression test_ir_decompile_native
  // test_declared_fp_return_spellings).
  // Exactly one long and one double token, in either order. Interior
  // const/volatile qualifiers do not change the scalar return ABI.
  bool long_double = false;
  {
    bool saw_long = false, saw_double = false, valid = true;
    uint32_t k = 0u;
    while (k < n) {
      while (k < n && ascii_is_space(p[k])) ++k;
      if (k == n) break;
      const uint32_t begin = k;
      while (k < n && !ascii_is_space(p[k])) ++k;
      const uint32_t len = k - begin;
      if (str_eq_lit(p + begin, len, "long") && !saw_long) saw_long = true;
      else if (str_eq_lit(p + begin, len, "double") && !saw_double) saw_double = true;
      else if (str_eq_lit(p + begin, len, "const")) is_const_flag = 1u;
      else if (!str_eq_lit(p + begin, len, "volatile")) {
        valid = false;
        break;
      }
    }
    long_double = valid && saw_long && saw_double;
  }
  if (long_double) {
    if (long_double_bits == 64u) return with_const(IrType::float64());
    if (long_double_bits == 128u) {
      IrType t = IrType::float64();
      t.bit_width = 128u;
      return with_const(t);
    }
  }
  if (str_eq_lit(p, n, "float") || str_eq_lit(p, n, "float32_t")) {
    return with_const(IrType::float32(32u));
  }
  if (str_eq_lit(p, n, "_Float16") || str_eq_lit(p, n, "__fp16") || str_eq_lit(p, n, "float16_t")) {
    return with_const(IrType::float32(16u));
  }
  if (str_eq_lit(p, n, "double") || str_eq_lit(p, n, "float64_t")) {
    return with_const(IrType::float64());
  }

  // SIMD vector types.
  if (str_eq_lit(p, n, "__m128") || str_eq_lit(p, n, "__m128i") || str_eq_lit(p, n, "__m128d") ||
      str_eq_lit(p, n, "uint8x16_t") || str_eq_lit(p, n, "int32x4_t") ||
      str_eq_lit(p, n, "float32x4_t") || str_eq_lit(p, n, "v128_t")) {
    return with_const(IrType::vec(128u));
  }
  if (str_eq_lit(p, n, "__m256") || str_eq_lit(p, n, "__m256i") || str_eq_lit(p, n, "__m256d")) {
    return with_const(IrType::vec(256u));
  }
  if (str_eq_lit(p, n, "uint8x8_t") || str_eq_lit(p, n, "int32x2_t") ||
      str_eq_lit(p, n, "float32x2_t")) {
    return with_const(IrType::vec(64u));
  }

  // Unsigned integers.
  if (str_eq_lit(p, n, "bool") || str_eq_lit(p, n, "_Bool")) return with_const(IrType::uint_n(8u));
  if (str_eq_lit(p, n, "uint8_t") || str_eq_lit(p, n, "uint8") ||
      str_eq_lit(p, n, "unsigned char") || str_eq_lit(p, n, "unsigned __int8")) {
    return with_const(IrType::uint_n(8u));
  }
  if (str_eq_lit(p, n, "uint16_t") || str_eq_lit(p, n, "uint16") ||
      str_eq_lit(p, n, "unsigned short") || str_eq_lit(p, n, "unsigned short int") ||
      str_eq_lit(p, n, "short unsigned int") || str_eq_lit(p, n, "unsigned __int16")) {
    return with_const(IrType::uint_n(16u));
  }
  if (str_eq_lit(p, n, "uint32_t") || str_eq_lit(p, n, "uint32") ||
      str_eq_lit(p, n, "unsigned int") || str_eq_lit(p, n, "unsigned") ||
      str_eq_lit(p, n, "unsigned __int32")) {
    return with_const(IrType::uint_n(32u));
  }
  if (str_eq_lit(p, n, "uint64_t") || str_eq_lit(p, n, "uint64") ||
      str_eq_lit(p, n, "size_t") || str_eq_lit(p, n, "uintptr_t") ||
      str_eq_lit(p, n, "unsigned long") || str_eq_lit(p, n, "unsigned long int") ||
      str_eq_lit(p, n, "long unsigned int") || str_eq_lit(p, n, "long unsigned") ||
      str_eq_lit(p, n, "unsigned long long") || str_eq_lit(p, n, "unsigned long long int") ||
      str_eq_lit(p, n, "long long unsigned int") || str_eq_lit(p, n, "long long unsigned") ||
      str_eq_lit(p, n, "unsigned __int64")) {
    return with_const(IrType::uint_n(64u));
  }
  if (str_eq_lit(p, n, "__uint128_t") || str_eq_lit(p, n, "uint128_t") ||
      str_eq_lit(p, n, "unsigned __int128")) {
    return with_const(IrType::uint_n(128u));
  }

  // Signed integers.
  if (str_eq_lit(p, n, "int8_t") || str_eq_lit(p, n, "int8") ||
      str_eq_lit(p, n, "char") || str_eq_lit(p, n, "signed char") ||
      str_eq_lit(p, n, "__int8")) {
    return with_const(IrType::int_n(8u));
  }
  if (str_eq_lit(p, n, "int16_t") || str_eq_lit(p, n, "int16") ||
      str_eq_lit(p, n, "short") || str_eq_lit(p, n, "short int") ||
      str_eq_lit(p, n, "signed short") || str_eq_lit(p, n, "signed short int") ||
      str_eq_lit(p, n, "__int16")) {
    return with_const(IrType::int_n(16u));
  }
  if (str_eq_lit(p, n, "int32_t") || str_eq_lit(p, n, "int32") ||
      str_eq_lit(p, n, "int") || str_eq_lit(p, n, "signed int") ||
      str_eq_lit(p, n, "signed") || str_eq_lit(p, n, "__int32")) {
    return with_const(IrType::int_n(32u));
  }
  if (str_eq_lit(p, n, "int64_t") || str_eq_lit(p, n, "int64") ||
      str_eq_lit(p, n, "ssize_t") || str_eq_lit(p, n, "intptr_t") ||
      str_eq_lit(p, n, "ptrdiff_t") || str_eq_lit(p, n, "long") ||
      str_eq_lit(p, n, "long int") || str_eq_lit(p, n, "signed long") ||
      str_eq_lit(p, n, "signed long int") || str_eq_lit(p, n, "long long") ||
      str_eq_lit(p, n, "long long int") || str_eq_lit(p, n, "signed long long") ||
      str_eq_lit(p, n, "signed long long int") || str_eq_lit(p, n, "__int64")) {
    return with_const(IrType::int_n(64u));
  }
  if (str_eq_lit(p, n, "__int128_t") || str_eq_lit(p, n, "int128_t") ||
      str_eq_lit(p, n, "__int128")) {
    return with_const(IrType::int_n(128u));
  }

  // Explicit struct value / nominal type (e.g. `struct Foo`).
  if (starts_with_lit(p, n, "struct ") && n > 7u) {
    const char* sn = p + 7u;
    uint32_t sn_len = n - 7u;
    trim_span(sn, sn_len);
    if (sn_len > 0u) {
      return with_const(IrType::struct_offset_type(sn, sn_len, 0, 0u, TIL_TYPE_UNKNOWN, 0u));
    }
  }

  // Any other valid ISO C spelling of a standard integer type, in any keyword
  // order ("long int", "long unsigned int", "short int"). An unresolved
  // spelling must not hide a GP/FP return-bank mismatch. Both ARM64 ABIs are
  // LP64, so long and long long are 64 bits.
  {
    uint32_t n_signed = 0u, n_unsigned = 0u, n_int = 0u, n_long = 0u, n_short = 0u, n_char = 0u;
    bool all_keywords = true;
    uint32_t i = 0u;
    while (i < n && all_keywords) {
      while (i < n && ascii_is_space(p[i])) ++i;
      const uint32_t s = i;
      while (i < n && !ascii_is_space(p[i])) ++i;
      const char* w = p + s;
      const uint32_t wl = i - s;
      if (wl == 0u) break;
      if (str_eq_lit(w, wl, "signed")) ++n_signed;
      else if (str_eq_lit(w, wl, "unsigned")) ++n_unsigned;
      else if (str_eq_lit(w, wl, "int")) ++n_int;
      else if (str_eq_lit(w, wl, "long")) ++n_long;
      else if (str_eq_lit(w, wl, "short")) ++n_short;
      else if (str_eq_lit(w, wl, "char")) ++n_char;
      else all_keywords = false;
    }
    const bool valid = all_keywords && n_signed + n_unsigned <= 1u && n_int <= 1u && n_long <= 2u &&
                       n_short <= 1u && n_char <= 1u && !(n_short && n_long) &&
                       !(n_char && (n_int || n_short || n_long));
    if (valid && n_signed + n_unsigned + n_int + n_long + n_short + n_char > 0u) {
      const uint8_t bits = n_char ? 8u : n_short ? 16u : n_long ? 64u : 32u;
      // #9993 + #10016: "const int unsigned short" takes this path
      // rather than the common aliases (test_type_lattice_and_c_parsing).
      return with_const(n_unsigned ? IrType::uint_n(bits) : IrType::int_n(bits));
    }
  }

  // G9: Unrecognized string without evidence stays UNKNOWN.
  return IrType::unknown();
}

IrType parse_c_type(const char* type_str, uint32_t len) {
  return parse_c_type(type_str, len, 0u);
}

IrType parse_c_type(const char* type_cstr) {
  if (type_cstr == nullptr) return IrType::unknown();
  return parse_c_type(type_cstr, cstr_len(type_cstr));
}

IrType from_hex_type_id(HexTypeId id, const hex::til::TilView& til) {
  if (hex_type_is_none(id) || id == 0u) return IrType::unknown();

  const TilTypeId base_tid = hex_type_base_til(id);
  const uint8_t ptr_depth = hex_type_ptr_depth(id);
  const uint8_t is_const = hex_type_is_const(id);
  const uint8_t kind = hex_type_kind(id);

  if (kind == HEX_TYPE_KIND_FUNC_PTR) {
    char name_buf[HEX_USER_CTX_TYPE_CAP];
    uint32_t name_len = 0u;
    if (!til.is_empty() && til.get_type_name(base_tid, name_buf, HEX_USER_CTX_TYPE_CAP - 1u, &name_len)) {
      return IrType::func(name_buf, name_len);
    }
    return IrType::func();
  }

  if (ptr_depth > 0u) {
    char name_buf[HEX_USER_CTX_TYPE_CAP];
    uint32_t name_len = 0u;
    if (!til.is_empty() && til.get_type_name(base_tid, name_buf, HEX_USER_CTX_TYPE_CAP - 1u, &name_len)) {
      return IrType::ptr(ptr_depth, name_buf, name_len, base_tid, is_const);
    }
    uint32_t builtin_len = 0u;
    const char* builtin_name = builtin_til_c_name(base_tid, &builtin_len);
    if (builtin_name != nullptr && builtin_len > 0u) {
      return IrType::ptr(ptr_depth, builtin_name, builtin_len, base_tid, is_const);
    }
    return IrType::ptr(ptr_depth, nullptr, 0u, base_tid, is_const);
  }

  // Builtin TilTypeIds.
  switch (base_tid) {
    case TIL_TYPE_UNKNOWN:
    case TIL_TYPE_VOID:
      return IrType::unknown();
    case TIL_TYPE_BOOL:
    case TIL_TYPE_U8:
      return IrType::uint_n(8u);
    case TIL_TYPE_I8:
      return IrType::int_n(8u);
    case TIL_TYPE_I16:
      return IrType::int_n(16u);
    case TIL_TYPE_U16:
      return IrType::uint_n(16u);
    case TIL_TYPE_I32:
      return IrType::int_n(32u);
    case TIL_TYPE_U32:
      return IrType::uint_n(32u);
    case TIL_TYPE_I64:
      return IrType::int_n(64u);
    case TIL_TYPE_U64:
      return IrType::uint_n(64u);
    case TIL_TYPE_I128:
      return IrType::int_n(128u);
    case TIL_TYPE_U128:
      return IrType::uint_n(128u);
    case TIL_TYPE_F16:
      return IrType::float32(16u);
    case TIL_TYPE_F32:
      return IrType::float32(32u);
    case TIL_TYPE_F64:
      return IrType::float64();
    case TIL_TYPE_V128:
      return IrType::vec(128u);
    case TIL_TYPE_OBJC_ID:
      return IrType::ptr(1u, "id", 2u, TIL_TYPE_OBJC_ID, is_const);
    case TIL_TYPE_OBJC_SEL:
      return IrType::ptr(1u, "SEL", 3u, TIL_TYPE_OBJC_SEL, is_const);
    default:
      break;
  }

  // Consult mounted TIL if available; degrades safely to UNKNOWN when unmounted.
  if (!til.is_empty()) {
    HexTypeRecord rec = {};
    if (til.lookup_type(base_tid, &rec)) {
      char name_buf[HEX_USER_CTX_TYPE_CAP];
      uint32_t name_len = 0u;
      const bool has_name =
          til.get_type_name(base_tid, name_buf, HEX_USER_CTX_TYPE_CAP - 1u, &name_len);
      if (rec.kind == HEX_TYPE_KIND_STRUCT || rec.kind == HEX_TYPE_KIND_UNION) {
        return IrType::struct_offset_type(
            has_name ? name_buf : nullptr,
            has_name ? name_len : 0u,
            0,
            bytes_to_bits_clamped(rec.byte_size),
            base_tid,
            0u);
      }
      if (rec.kind == HEX_TYPE_KIND_FUNC_PTR) {
        return IrType::func(has_name ? name_buf : nullptr, has_name ? name_len : 0u);
      }
      if (rec.kind == HEX_TYPE_KIND_OBJC_OBJ) {
        return IrType::ptr(1u, has_name ? name_buf : nullptr, has_name ? name_len : 0u, base_tid, is_const);
      }
      if (rec.kind == HEX_TYPE_KIND_SCALAR && rec.byte_size > 0u) {
        const uint16_t bits = bytes_to_bits_clamped(rec.byte_size);
        const bool is_signed = (rec.qualifiers & (1u << 1u)) != 0u;
        return is_signed ? IrType::int_n(bits) : IrType::uint_n(bits);
      }
    }
  }

  return IrType::unknown();
}

IrType from_abi_arg_class(uint8_t arg_class) {
  switch (arg_class) {
    case HEX_ARG_CLASS_UNKNOWN:
      return IrType::unknown();
    case HEX_ARG_CLASS_INT:
    case HEX_ARG_CLASS_I32:
    case HEX_ARG_CLASS_ENUM:
      return IrType::int_n(32u);
    case HEX_ARG_CLASS_UINT:
    case HEX_ARG_CLASS_U32:
      return IrType::uint_n(32u);
    case HEX_ARG_CLASS_I64:
      return IrType::int_n(64u);
    case HEX_ARG_CLASS_U64:
      return IrType::uint_n(64u);
    case HEX_ARG_CLASS_F32:
      return IrType::float32(32u);
    case HEX_ARG_CLASS_F64:
      return IrType::float64();
    case HEX_ARG_CLASS_PTR:
    case HEX_ARG_CLASS_STRUCT_PTR:
    case HEX_ARG_CLASS_VTABLE_PTR:
      return IrType::ptr(1u);
    default:
      return IrType::unknown();
  }
}

// ============================================================================
// TypeEnv Implementation
// ============================================================================

namespace {

void record_conflict_dedup(
    TypeEnv& env,
    uint32_t var_id,
    const char* sym,
    uint32_t sym_len,
    TypeSource winner_src,
    const IrType& winner_type,
    TypeSource loser_src,
    const IrType& loser_type) {
  if (env.conflict_count >= kTypeEnvMaxConflicts) return;

  // Deduplicate identical conflict records deterministically.
  for (uint32_t i = 0u; i < env.conflict_count; ++i) {
    const TypeConflict& c = env.conflicts[i];
    if (c.var_id == var_id &&
        c.winner_source == winner_src &&
        c.loser_source == loser_src &&
        str_eq_n(c.symbol, c.symbol_len, sym, sym_len) &&
        c.winner_type.equals(winner_type) &&
        c.loser_type.equals(loser_type)) {
      return;
    }
  }

  TypeConflict& dst = env.conflicts[env.conflict_count++];
  hex::mem_set(&dst, 0, sizeof(dst));
  dst.var_id = var_id;
  dst.winner_source = winner_src;
  dst.loser_source = loser_src;
  copy_bounded(dst.symbol, HEX_USER_CTX_IDENT_CAP, &dst.symbol_len, sym, sym_len);
  dst.winner_type = winner_type;
  dst.loser_type = loser_type;
}

void merge_candidate(
    TypeEnv& env,
    uint32_t var_id,
    const char* sym,
    uint32_t sym_len,
    IrType& cur_type,
    TypeSource& cur_src,
    const IrType& cand_type,
    TypeSource cand_src) {
  if (cand_type.is_unknown() || cand_src == TypeSource::NONE) return;
  if (cur_type.is_unknown() || cur_src == TypeSource::NONE) {
    cur_type = cand_type;
    cur_src = cand_src;
    return;
  }

  const bool compatible = cur_type.compatible_with(cand_type);
  const uint8_t cur_rank = static_cast<uint8_t>(cur_src);
  const uint8_t cand_rank = static_cast<uint8_t>(cand_src);

  if (cand_rank > cur_rank) {
    if (!compatible) {
      record_conflict_dedup(
          env, var_id, sym, sym_len, cand_src, cand_type, cur_src, cur_type);
    }
    cur_type = cand_type;
    cur_src = cand_src;
  } else if (cand_rank < cur_rank) {
    if (!compatible) {
      record_conflict_dedup(
          env, var_id, sym, sym_len, cur_src, cur_type, cand_src, cand_type);
    }
  } else {
    // Same precedence: keep existing deterministically; record conflict if incompatible.
    if (!compatible) {
      record_conflict_dedup(
          env, var_id, sym, sym_len, cur_src, cur_type, cand_src, cand_type);
    }
  }
}

}  // namespace

void TypeEnv::reset() {
  hex::mem_set(this, 0, sizeof(*this));
  til_view = hex::til::TilView::empty();
  user_ctx = nullptr;
}

void TypeEnv::attach_til(const hex::til::TilView& view) {
  til_view = view;
}

void TypeEnv::attach_active_til() {
  til_view = hex::til::current_view();
}

void TypeEnv::attach_user_context(const UserDecompileContext* ctx) {
  user_ctx = ctx;
}

bool TypeEnv::add_dwarf_hint(
    const char* var_name,
    uint32_t var_len,
    const IrType& type,
    int32_t stack_offset) {
  if (var_name == nullptr || var_len == 0u || var_len >= HEX_USER_CTX_IDENT_CAP) return false;
  if (type.is_unknown()) return false;

  // Update existing DWARF hint for the same variable if present.
  for (uint32_t i = 0u; i < dwarf_hint_count; ++i) {
    if (str_eq_n(dwarf_hints[i].var_name, dwarf_hints[i].var_len, var_name, var_len)) {
      dwarf_hints[i].type = type;
      dwarf_hints[i].stack_offset = stack_offset;
      return true;
    }
  }
  if (dwarf_hint_count >= kTypeEnvMaxDwarfHints) return false;
  DwarfTypeHint& h = dwarf_hints[dwarf_hint_count++];
  hex::mem_set(&h, 0, sizeof(h));
  copy_bounded(h.var_name, HEX_USER_CTX_IDENT_CAP, &h.var_len, var_name, var_len);
  h.stack_offset = stack_offset;
  h.type = type;
  return true;
}

bool TypeEnv::add_dwarf_hint_cstr(
    const char* var_name,
    const char* type_cstr,
    int32_t stack_offset) {
  if (var_name == nullptr || type_cstr == nullptr) return false;
  const IrType parsed = parse_c_type(type_cstr);
  return add_dwarf_hint(var_name, cstr_len(var_name), parsed, stack_offset);
}

bool TypeEnv::add_abi_hint(
    const char* var_name,
    uint32_t var_len,
    const IrType& type,
    uint8_t reg_index,
    bool is_return) {
  if (var_name == nullptr || var_len == 0u || var_len >= HEX_USER_CTX_IDENT_CAP) return false;
  if (type.is_unknown()) return false;

  for (uint32_t i = 0u; i < abi_hint_count; ++i) {
    if (str_eq_n(abi_hints[i].var_name, abi_hints[i].var_len, var_name, var_len)) {
      abi_hints[i].type = type;
      abi_hints[i].reg_index = reg_index;
      abi_hints[i].is_return = is_return ? 1u : 0u;
      return true;
    }
  }
  if (abi_hint_count >= kTypeEnvMaxAbiHints) return false;
  AbiTypeHint& h = abi_hints[abi_hint_count++];
  hex::mem_set(&h, 0, sizeof(h));
  copy_bounded(h.var_name, HEX_USER_CTX_IDENT_CAP, &h.var_len, var_name, var_len);
  h.reg_index = reg_index;
  h.is_return = is_return ? 1u : 0u;
  h.type = type;
  return true;
}

bool TypeEnv::add_abi_func_sig(const HexFuncSig& sig) {
  bool added_any = false;
  for (uint8_t i = 0u; i < 8u; ++i) {
    if ((sig.gp_arg_mask & (1u << i)) == 0u) continue;
    char pname[4] = {'a', static_cast<char>('1' + i), '\0', '\0'};
    IrType ty = IrType::unknown();
    if ((sig.ptr_arg_mask & (1u << i)) != 0u) {
      ty = IrType::ptr(1u);
    } else if (i < 4u) {
      const uint8_t cls = static_cast<uint8_t>((sig.arg_class_packed >> (i * 4u)) & 0x0Fu);
      ty = from_abi_arg_class(cls);
    }
    if (ty.is_unknown()) {
      if ((sig.signed_arg_mask & (1u << i)) != 0u) {
        ty = IrType::int_n(64u);
      } else if ((sig.signed_arg_mask & (1u << (8u + i))) != 0u) {
        ty = IrType::uint_n(64u);
      }
    }
    if (!ty.is_unknown()) {
      if (add_abi_hint(pname, 2u, ty, i, false)) added_any = true;
    }
  }

  // Return type from ret_til_id if present.
  if (sig.ret_til_id != TIL_TYPE_UNKNOWN && sig.ret_til_id != TIL_TYPE_VOID) {
    const HexTypeId ret_hid = hex_type_make(sig.ret_til_id, 0u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
    const IrType ret_ty = from_hex_type_id(ret_hid, til_view);
    if (!ret_ty.is_unknown()) {
      if (add_abi_hint("return", 6u, ret_ty, 0u, true)) added_any = true;
    }
  }
  return added_any;
}

bool TypeEnv::add_constraint(
    const char* var_name,
    uint32_t var_len,
    const IrType& type,
    TypeSource source,
    uint32_t var_id) {
  if (var_name == nullptr || var_len == 0u || var_len >= HEX_USER_CTX_IDENT_CAP) return false;
  // G9: Never materialize a binding from UNKNOWN / NONE.
  if (type.is_unknown() || source == TypeSource::NONE) return true;

  for (uint32_t i = 0u; i < binding_count; ++i) {
    TypeBinding& b = bindings[i];
    const bool name_match = str_eq_n(b.var_name, b.var_len, var_name, var_len);
    const bool id_match = (var_id != kTypeEnvNoVarId && b.var_id == var_id);
    if (name_match || id_match) {
      if (id_match && !name_match) {
        copy_bounded(b.var_name, HEX_USER_CTX_IDENT_CAP, &b.var_len, var_name, var_len);
      } else if (name_match && b.var_id == kTypeEnvNoVarId && var_id != kTypeEnvNoVarId) {
        b.var_id = var_id;
      }
      merge_candidate(*this, b.var_id, b.var_name, b.var_len, b.type, b.source, type, source);
      return true;
    }
  }

  if (binding_count >= kTypeEnvMaxBindings) return false;
  TypeBinding& b = bindings[binding_count++];
  hex::mem_set(&b, 0, sizeof(b));
  b.var_id = var_id;
  copy_bounded(b.var_name, HEX_USER_CTX_IDENT_CAP, &b.var_len, var_name, var_len);
  b.type = type;
  b.source = source;
  return true;
}

bool TypeEnv::add_constraint(
    const char* var_cstr,
    const IrType& type,
    TypeSource source,
    uint32_t var_id) {
  if (var_cstr == nullptr) return false;
  return add_constraint(var_cstr, cstr_len(var_cstr), type, source, var_id);
}

IrType TypeEnv::resolve(
    const char* var_name,
    uint32_t var_len,
    TypeSource* out_source) {
  if (out_source != nullptr) *out_source = TypeSource::NONE;
  if (var_name == nullptr || var_len == 0u || var_len >= HEX_USER_CTX_IDENT_CAP) {
    return IrType::unknown();
  }

  IrType best_type = IrType::unknown();
  TypeSource best_src = TypeSource::NONE;
  uint32_t var_id = kTypeEnvNoVarId;

  // 1. Existing constraint binding (may come from any source: inferred, ABI, TIL, DWARF, user).
  for (uint32_t i = 0u; i < binding_count; ++i) {
    if (str_eq_n(bindings[i].var_name, bindings[i].var_len, var_name, var_len)) {
      var_id = bindings[i].var_id;
      merge_candidate(
          *this, var_id, var_name, var_len, best_type, best_src,
          bindings[i].type, bindings[i].source);
      break;
    }
  }

  // 2. ABI hint (precedence: ABI).
  for (uint32_t i = 0u; i < abi_hint_count; ++i) {
    if (str_eq_n(abi_hints[i].var_name, abi_hints[i].var_len, var_name, var_len)) {
      merge_candidate(
          *this, var_id, var_name, var_len, best_type, best_src,
          abi_hints[i].type, TypeSource::ABI);
      break;
    }
  }

  // 3. TIL symbol lookup (precedence: TIL) — safe no-op if TIL is unmounted.
  if (!til_view.is_empty()) {
    HexTilSigRecord64 sig_rec = {};
    if (til_view.lookup_symbol(var_name, var_len, &sig_rec)) {
      const IrType til_ty = IrType::func(var_name, var_len);
      merge_candidate(
          *this, var_id, var_name, var_len, best_type, best_src,
          til_ty, TypeSource::TIL);
    }
  }

  // 4. DWARF hint (precedence: DWARF).
  for (uint32_t i = 0u; i < dwarf_hint_count; ++i) {
    if (str_eq_n(dwarf_hints[i].var_name, dwarf_hints[i].var_len, var_name, var_len)) {
      merge_candidate(
          *this, var_id, var_name, var_len, best_type, best_src,
          dwarf_hints[i].type, TypeSource::DWARF);
      break;
    }
  }

  // 5. UserDecompileContext (highest precedence: USER_CONTEXT).
  if (user_ctx != nullptr) {
    IrType u_resolved = IrType::unknown();
    const char* u_type = user_ctx->lookup_var_type(var_name, var_len);
    if (u_type != nullptr) {
      u_resolved = parse_c_type(u_type);
    }
    if (u_resolved.is_unknown()) {
      const char* u_struct = user_ctx->lookup_var_struct(var_name, var_len);
      if (u_struct != nullptr) {
        u_resolved = IrType::struct_offset_type(u_struct, cstr_len(u_struct), 0);
      }
    }
    if (!u_resolved.is_unknown()) {
      merge_candidate(
          *this, var_id, var_name, var_len, best_type, best_src,
          u_resolved, TypeSource::USER_CONTEXT);
    }
  }

  if (out_source != nullptr) *out_source = best_src;
  return best_type;
}

IrType TypeEnv::resolve(const char* var_cstr, TypeSource* out_source) {
  if (var_cstr == nullptr) {
    if (out_source != nullptr) *out_source = TypeSource::NONE;
    return IrType::unknown();
  }
  return resolve(var_cstr, cstr_len(var_cstr), out_source);
}

IrType resolve_til_struct_field(const hex::til::TilView& til, const IrType& base,
                                uint32_t offset, hex::til::TilField* out) {
  hex::til::TilField field{};
  if (base.kind != TypeKind::PTR || base.ptr_depth != 1u || base.name_len >= sizeof(base.name) ||
      !til.lookup_struct_field(base.til_tid, base.name, base.name_len, offset, &field))
    return IrType::unknown();
  // REG-TIL-FIELD: do not erase pointer, bitfield, enum, bool or const semantics.
  if (field.type < TIL_TYPE_I8 || field.type > TIL_TYPE_F64) return IrType::unknown();
  const IrType ty = from_hex_type_id(field.type, til);
  if (ty.is_unknown() || ty.bit_width != field.size * 8u) return IrType::unknown();
  if (out) *out = field;
  return ty;
}

IrType TypeEnv::resolve_struct_field(
    const char* var_name,
    uint32_t var_len,
    int32_t byte_offset,
    TypeSource* out_source) {
  if (out_source != nullptr) *out_source = TypeSource::NONE;
  if (var_name == nullptr || var_len == 0u || var_len >= HEX_USER_CTX_IDENT_CAP) {
    return IrType::unknown();
  }

  // 1. UserDecompileContext struct field override (non-negative offsets).
  if (user_ctx != nullptr && byte_offset >= 0) {
    const StructFieldEntry* sf =
        user_ctx->lookup_struct_field(var_name, var_len, static_cast<uint32_t>(byte_offset));
    if (sf != nullptr) {
      if (sf->type_len > 0u) {
        const IrType parsed = parse_c_type(sf->field_type, sf->type_len);
        if (!parsed.is_unknown()) {
          if (out_source != nullptr) *out_source = TypeSource::USER_CONTEXT;
          return parsed;
        }
      }
      if (out_source != nullptr) *out_source = TypeSource::USER_CONTEXT;
      return IrType::struct_offset_type(
          sf->struct_name,
          sf->struct_len,
          byte_offset,
          bytes_to_bits_clamped(sf->size_bytes),
          TIL_TYPE_UNKNOWN);
    }
  }

  // 2. Resolve the base with the normal precedence before consulting its layout.
  TypeSource base_src = TypeSource::NONE;
  const IrType base_ty = resolve(var_name, var_len, &base_src);
  if (byte_offset >= 0 && has_til()) {
    const IrType member = resolve_til_struct_field(til_view, base_ty, static_cast<uint32_t>(byte_offset));
    if (!member.is_unknown()) {
      if (out_source) *out_source = TypeSource::TIL;
      return member;
    }
  }
  if (base_ty.kind == TypeKind::STRUCT_OFFSET && base_ty.struct_offset == byte_offset) {
    if (out_source != nullptr) *out_source = base_src;
    return base_ty;
  }

  return IrType::unknown();
}

bool TypeEnv::resolve_call_symbol(
    const char* sym_name,
    uint32_t sym_len,
    HexTilSigRecord64* out_sig,
    IrType* out_ret_type) const {
  if (out_ret_type != nullptr) *out_ret_type = IrType::unknown();
  if (til_view.is_empty() || sym_name == nullptr || sym_len == 0u || out_sig == nullptr) {
    return false;
  }
  if (!til_view.lookup_symbol(sym_name, sym_len, out_sig)) {
    return false;
  }
  if (out_ret_type != nullptr) {
    *out_ret_type = from_hex_type_id(out_sig->ret_hex_type, til_view);
  }
  return true;
}

// ============================================================================
// NameTable & Deterministic `_1` Suffix Resolver
// ============================================================================

void NameTable::reset() {
  hex::mem_set(this, 0, sizeof(*this));
}

bool NameTable::contains(const char* name, uint32_t len) const {
  if (name == nullptr || len == 0u) return false;
  for (uint32_t i = 0u; i < count; ++i) {
    if (str_eq_n(entries[i].name, entries[i].len, name, len)) return true;
  }
  return false;
}

bool NameTable::contains(const char* name_cstr) const {
  if (name_cstr == nullptr) return false;
  return contains(name_cstr, cstr_len(name_cstr));
}

bool NameTable::insert(const char* name, uint32_t len) {
  if (name == nullptr || len == 0u || len >= HEX_USER_CTX_IDENT_CAP) return false;
  if (contains(name, len)) return true;
  if (count >= kNameTableMaxEntries) return false;
  NameEntry& e = entries[count++];
  copy_bounded(e.name, HEX_USER_CTX_IDENT_CAP, &e.len, name, len);
  return true;
}

bool NameTable::insert(const char* name_cstr) {
  if (name_cstr == nullptr) return false;
  return insert(name_cstr, cstr_len(name_cstr));
}

bool is_c_reserved_keyword(const char* name, uint32_t len) {
  if (name == nullptr || len == 0u) return false;
  const uint32_t kw_count =
      static_cast<uint32_t>(sizeof(kReservedKeywords) / sizeof(kReservedKeywords[0]));
  for (uint32_t i = 0u; i < kw_count; ++i) {
    if (str_eq_lit(name, len, kReservedKeywords[i])) return true;
  }
  return false;
}

bool is_c_reserved_keyword(const char* name_cstr) {
  if (name_cstr == nullptr) return false;
  return is_c_reserved_keyword(name_cstr, cstr_len(name_cstr));
}

uint32_t resolve_unique_name(
    const char* base_name,
    uint32_t base_len,
    const NameTable& existing,
    char* out_buf,
    uint32_t out_cap) {
  if (out_buf == nullptr || out_cap == 0u) return 0u;

  // Enforce HEX_USER_CTX_IDENT_CAP (64B) ceiling.
  const uint32_t eff_cap =
      out_cap < HEX_USER_CTX_IDENT_CAP ? out_cap : HEX_USER_CTX_IDENT_CAP;
  const uint32_t max_len = eff_cap - 1u;
  if (max_len == 0u) {
    out_buf[0] = '\0';
    return 0u;
  }

  const char* src = base_name;
  uint32_t src_len = base_len;
  if (src == nullptr || src_len == 0u) {
    src = "v";
    src_len = 1u;
  }
  if (src_len > max_len) {
    src_len = max_len;
  }

  // Fast path: no keyword collision and no existing-name collision.
  if (!is_c_reserved_keyword(src, src_len) && !existing.contains(src, src_len)) {
    hex::mem_copy(out_buf, src, src_len);
    out_buf[src_len] = '\0';
    return src_len;
  }

  // Deterministic `_1`, `_2`, ... suffix resolution.
  char cand[HEX_USER_CTX_IDENT_CAP];
  char digits[12];
  for (uint32_t suffix = 1u; suffix <= 999999u; ++suffix) {
    const uint32_t dlen = format_u32(suffix, digits, sizeof(digits));
    const uint32_t suffix_len = 1u + dlen;  // '_' + digits
    if (suffix_len > max_len) break;
    const uint32_t prefix_max = max_len - suffix_len;
    const uint32_t prefix_len = src_len < prefix_max ? src_len : prefix_max;

    if (prefix_len > 0u) {
      hex::mem_copy(cand, src, prefix_len);
    }
    cand[prefix_len] = '_';
    hex::mem_copy(cand + prefix_len + 1u, digits, dlen);
    const uint32_t total_len = prefix_len + suffix_len;
    cand[total_len] = '\0';

    if (!is_c_reserved_keyword(cand, total_len) && !existing.contains(cand, total_len)) {
      hex::mem_copy(out_buf, cand, total_len + 1u);
      return total_len;
    }
  }

  // Fallback (only reachable if NameTable is somehow saturated across 999,999 suffixes).
  hex::mem_copy(out_buf, src, src_len);
  out_buf[src_len] = '\0';
  return src_len;
}

uint32_t resolve_unique_name(
    const char* base_cstr,
    const NameTable& existing,
    char* out_buf,
    uint32_t out_cap) {
  const uint32_t len = base_cstr != nullptr ? cstr_len_bounded(base_cstr, HEX_USER_CTX_IDENT_CAP) : 0u;
  return resolve_unique_name(base_cstr, len, existing, out_buf, out_cap);
}

}  // namespace ir
}  // namespace decompiler
}  // namespace hex
