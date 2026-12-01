#include "arm64_readable_emitter.hpp"

namespace hex {
namespace decompiler {

namespace {

enum class VarTypeKind : uint8_t {
  kUnknown = 0,
  kU32 = 1,
  kS32 = 2,
  kU64 = 3,
  kS64 = 4,
};

struct VarTypeEntry {
  static constexpr uint32_t kMaxNameLen = 48u;
  char name[kMaxNameLen];
  uint8_t name_len;
  VarTypeKind kind;
};

struct VarTypeTable {
  static constexpr uint32_t kMaxEntries = 64u;
  VarTypeEntry entries[kMaxEntries];
  uint32_t count = 0u;

  inline void clear() { count = 0u; }

  void record(const char* name, uint32_t len, VarTypeKind kind) {
    if (kind == VarTypeKind::kUnknown || len == 0u || len >= VarTypeEntry::kMaxNameLen) return;
    for (uint32_t i = 0; i < count; ++i) {
      if (entries[i].name_len == len) {
        bool eq = true;
        for (uint32_t j = 0; j < len; ++j) {
          if (entries[i].name[j] != name[j]) {
            eq = false;
            break;
          }
        }
        if (eq) {
          entries[i].kind = kind;
          return;
        }
      }
    }
    if (count >= kMaxEntries) return;
    VarTypeEntry& e = entries[count++];
    for (uint32_t j = 0; j < len; ++j) e.name[j] = name[j];
    e.name[len] = '\0';
    e.name_len = static_cast<uint8_t>(len);
    e.kind = kind;
  }

  VarTypeKind lookup(const char* name, uint32_t len) const {
    if (len == 0u || len >= VarTypeEntry::kMaxNameLen) return VarTypeKind::kUnknown;
    for (uint32_t i = 0; i < count; ++i) {
      if (entries[i].name_len != len) continue;
      bool eq = true;
      for (uint32_t j = 0; j < len; ++j) {
        if (entries[i].name[j] != name[j]) {
          eq = false;
          break;
        }
      }
      if (eq) return entries[i].kind;
    }
    return VarTypeKind::kUnknown;
  }
};

inline bool is_space(char c) {
  return c == ' ' || c == '\t';
}

inline bool is_ident_start(char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_';
}

inline bool is_ident_char(char c) {
  return is_ident_start(c) || (c >= '0' && c <= '9');
}

inline bool is_hex_char(char c) {
  return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

inline bool is_digit(char c) {
  return c >= '0' && c <= '9';
}

inline char to_lower(char c) {
  return (c >= 'A' && c <= 'Z') ? static_cast<char>(c + ('a' - 'A')) : c;
}

inline uint32_t cstr_len(const char* s) {
  uint32_t n = 0;
  while (s[n] != '\0') ++n;
  return n;
}

inline bool slice_starts_with(const char* s, uint32_t len, const char* prefix) {
  const uint32_t plen = cstr_len(prefix);
  if (len < plen) return false;
  for (uint32_t i = 0; i < plen; ++i) {
    if (s[i] != prefix[i]) return false;
  }
  return true;
}

inline bool slice_ends_with(const char* s, uint32_t len, const char* suffix) {
  const uint32_t slen = cstr_len(suffix);
  if (len < slen) return false;
  const uint32_t off = len - slen;
  for (uint32_t i = 0; i < slen; ++i) {
    if (s[off + i] != suffix[i]) return false;
  }
  return true;
}

inline bool slice_equals(const char* s, uint32_t len, const char* lit) {
  const uint32_t llen = cstr_len(lit);
  if (len != llen) return false;
  for (uint32_t i = 0; i < llen; ++i) {
    if (s[i] != lit[i]) return false;
  }
  return true;
}

inline bool slice_equals_ci(const char* s, uint32_t len, const char* lit) {
  const uint32_t llen = cstr_len(lit);
  if (len != llen) return false;
  for (uint32_t i = 0; i < llen; ++i) {
    if (to_lower(s[i]) != to_lower(lit[i])) return false;
  }
  return true;
}

inline bool slice_contains(const char* s, uint32_t len, const char* needle) {
  const uint32_t nlen = cstr_len(needle);
  if (nlen == 0u || len < nlen) return false;
  const uint32_t limit = len - nlen;
  for (uint32_t i = 0; i <= limit; ++i) {
    bool ok = true;
    for (uint32_t j = 0; j < nlen; ++j) {
      if (s[i + j] != needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

// Trim leading/trailing horizontal spaces (and trailing '\r').
inline void trim_line(const char* line, uint32_t len, uint32_t* out_start, uint32_t* out_len) {
  uint32_t a = 0;
  uint32_t b = len;
  while (b > a && (line[b - 1] == '\r' || is_space(line[b - 1]))) --b;
  while (a < b && is_space(line[a])) ++a;
  *out_start = a;
  *out_len = b - a;
}

// Classifies a normalized scalar C integer type spelling into VarTypeKind.
VarTypeKind classify_scalar_type(const char* s, uint32_t len) {
  uint32_t a = 0;
  uint32_t b = len;
  while (a < b && is_space(s[a])) ++a;
  while (b > a && is_space(s[b - 1])) --b;
  // Strip leading qualifiers (`const`, `volatile`, `register`).
  while (a < b) {
    const uint32_t rem = b - a;
    if (slice_starts_with(s + a, rem, "const") && rem > 5u && is_space(s[a + 5])) {
      a += 5;
      while (a < b && is_space(s[a])) ++a;
    } else if (slice_starts_with(s + a, rem, "volatile") && rem > 8u && is_space(s[a + 8])) {
      a += 8;
      while (a < b && is_space(s[a])) ++a;
    } else if (slice_starts_with(s + a, rem, "register") && rem > 8u && is_space(s[a + 8])) {
      a += 8;
      while (a < b && is_space(s[a])) ++a;
    } else {
      break;
    }
  }
  const char* t = s + a;
  const uint32_t tl = b - a;
  if (tl == 0u) return VarTypeKind::kUnknown;
  // Pointers are never scalar integer types.
  for (uint32_t i = 0; i < tl; ++i) {
    if (t[i] == '*') return VarTypeKind::kUnknown;
  }
  if (slice_equals(t, tl, "uint32_t") || slice_equals(t, tl, "uint32") ||
      slice_equals(t, tl, "unsigned int") || slice_equals(t, tl, "unsigned") ||
      slice_equals(t, tl, "_DWORD") || slice_equals(t, tl, "DWORD") ||
      slice_equals(t, tl, "unsigned __int32")) {
    return VarTypeKind::kU32;
  }
  if (slice_equals(t, tl, "int") || slice_equals(t, tl, "int32_t") ||
      slice_equals(t, tl, "int32") || slice_equals(t, tl, "signed int") ||
      slice_equals(t, tl, "signed") || slice_equals(t, tl, "__int32")) {
    return VarTypeKind::kS32;
  }
  if (slice_equals(t, tl, "uint64_t") || slice_equals(t, tl, "uint64") ||
      slice_equals(t, tl, "unsigned __int64") || slice_equals(t, tl, "_QWORD") ||
      slice_equals(t, tl, "QWORD") || slice_equals(t, tl, "size_t") ||
      slice_equals(t, tl, "uintptr_t") || slice_equals(t, tl, "unsigned long long")) {
    return VarTypeKind::kU64;
  }
  if (slice_equals(t, tl, "int64_t") || slice_equals(t, tl, "int64") ||
      slice_equals(t, tl, "__int64") || slice_equals(t, tl, "long long") ||
      slice_equals(t, tl, "ssize_t") || slice_equals(t, tl, "intptr_t")) {
    return VarTypeKind::kS64;
  }
  return VarTypeKind::kUnknown;
}

// Parses a leading scalar type specifier at s[0..len), returning the kind and
// setting *out_after to the index immediately past the type specifier (before
// whitespace + declarator). Returns kUnknown if not a recognized scalar type.
VarTypeKind parse_leading_scalar_type(const char* s, uint32_t len, uint32_t* out_after) {
  static constexpr const char* kSpecs[] = {
      "unsigned long long",
      "unsigned __int64",
      "unsigned __int32",
      "unsigned int",
      "signed int",
      "long long",
      "uintptr_t",
      "intptr_t",
      "uint64_t",
      "uint32_t",
      "int64_t",
      "int32_t",
      "__int64",
      "__int32",
      "ssize_t",
      "uint64",
      "uint32",
      "size_t",
      "_QWORD",
      "_DWORD",
      "int64",
      "int32",
      "QWORD",
      "DWORD",
      "int",
  };
  uint32_t i = 0;
  while (i < len && is_space(s[i])) ++i;
  // Skip optional leading `const` / `volatile` / `register`.
  while (i < len) {
    const uint32_t rem = len - i;
    if (slice_starts_with(s + i, rem, "const") && rem > 5u && is_space(s[i + 5])) {
      i += 5;
      while (i < len && is_space(s[i])) ++i;
    } else if (slice_starts_with(s + i, rem, "volatile") && rem > 8u && is_space(s[i + 8])) {
      i += 8;
      while (i < len && is_space(s[i])) ++i;
    } else if (slice_starts_with(s + i, rem, "register") && rem > 8u && is_space(s[i + 8])) {
      i += 8;
      while (i < len && is_space(s[i])) ++i;
    } else {
      break;
    }
  }
  const uint32_t rem = len - i;
  for (uint32_t k = 0; k < sizeof(kSpecs) / sizeof(kSpecs[0]); ++k) {
    const uint32_t slen = cstr_len(kSpecs[k]);
    if (rem > slen && slice_starts_with(s + i, rem, kSpecs[k]) && is_space(s[i + slen])) {
      *out_after = i + slen;
      return classify_scalar_type(kSpecs[k], slen);
    }
  }
  return VarTypeKind::kUnknown;
}

// Attempts to parse a function signature header and record its scalar parameters
// into `var_types` (clearing prior function entries first).
// Returns true if this line looks like a function definition header.
bool try_record_signature_params(const char* line, uint32_t code_end, VarTypeTable& var_types) {
  // Function definitions are unindented (column 0).
  if (code_end == 0u || is_space(line[0])) return false;
  if (line[0] == '#' || line[0] == '{' || line[0] == '}' || line[0] == '/') return false;
  uint32_t trim_s = 0;
  uint32_t trim_l = 0;
  trim_line(line, code_end, &trim_s, &trim_l);
  if (trim_l == 0u || line[trim_s + trim_l - 1] == ';') return false;
  if (slice_starts_with(line + trim_s, trim_l, "typedef ")) return false;

  // Must contain `name(params)` with optional trailing `{`.
  uint32_t open = code_end;
  uint32_t close = code_end;
  for (uint32_t i = trim_s; i < trim_s + trim_l; ++i) {
    if (line[i] == '(' && open == code_end) open = i;
    if (line[i] == ')') close = i;
  }
  if (open >= close || close >= trim_s + trim_l) return false;
  // Trailing text after `)` must be empty or `{`.
  for (uint32_t i = close + 1; i < trim_s + trim_l; ++i) {
    if (!is_space(line[i]) && line[i] != '{') return false;
  }

  var_types.clear();

  // Parse comma-separated parameters inside (open, close).
  uint32_t p = open + 1;
  while (p < close) {
    uint32_t q = p;
    uint32_t depth = 0;
    while (q < close) {
      if (line[q] == '(') ++depth;
      else if (line[q] == ')' && depth > 0u) --depth;
      else if (line[q] == ',' && depth == 0u) break;
      ++q;
    }
    uint32_t ps = p;
    uint32_t pe = q;
    while (ps < pe && is_space(line[ps])) ++ps;
    while (pe > ps && is_space(line[pe - 1])) --pe;
    if (pe > ps && !slice_equals(line + ps, pe - ps, "void")) {
      // Extract trailing parameter name (skip if array `[]` or pointer `*`).
      bool has_ptr_or_arr = false;
      for (uint32_t k = ps; k < pe; ++k) {
        if (line[k] == '*' || line[k] == '[' || line[k] == '(') {
          has_ptr_or_arr = true;
          break;
        }
      }
      if (!has_ptr_or_arr) {
        uint32_t id_end = pe;
        uint32_t id_start = pe;
        while (id_start > ps && is_ident_char(line[id_start - 1])) --id_start;
        if (id_start > ps && id_start < id_end && is_ident_start(line[id_start])) {
          const VarTypeKind kind = classify_scalar_type(line + ps, id_start - ps);
          if (kind != VarTypeKind::kUnknown) {
            var_types.record(line + id_start, id_end - id_start, kind);
          }
        }
      }
    }
    p = (q < close) ? (q + 1) : close;
  }
  return true;
}

// Attempts to parse a local scalar variable declaration line (e.g.
// `    uint32_t v1 = 0, v2;`) and record each declared identifier in `var_types`.
void try_record_local_decls(const char* line, uint32_t code_end, VarTypeTable& var_types) {
  uint32_t trim_s = 0;
  uint32_t trim_l = 0;
  trim_line(line, code_end, &trim_s, &trim_l);
  if (trim_l < 4u || line[trim_s + trim_l - 1] != ';') return;
  const char* s = line + trim_s;
  const uint32_t slen = trim_l - 1;  // exclude trailing ';'

  uint32_t after_type = 0;
  const VarTypeKind kind = parse_leading_scalar_type(s, slen, &after_type);
  if (kind == VarTypeKind::kUnknown) return;

  // Walk comma-separated declarators at depth 0.
  uint32_t i = after_type;
  while (i < slen) {
    while (i < slen && is_space(s[i])) ++i;
    bool is_ptr_or_arr = false;
    if (i < slen && s[i] == '*') {
      is_ptr_or_arr = true;
    }
    uint32_t id_start = i;
    while (i < slen && is_ident_char(s[i])) ++i;
    const uint32_t id_len = i - id_start;
    // Skip spaces to check for `[` (array) or `(` (prototype).
    uint32_t j = i;
    while (j < slen && is_space(s[j])) ++j;
    if (j < slen && (s[j] == '[' || s[j] == '(')) is_ptr_or_arr = true;

    if (!is_ptr_or_arr && id_len > 0u && is_ident_start(s[id_start])) {
      var_types.record(s + id_start, id_len, kind);
    }

    // Advance to the next top-level ',' (respecting parens/brackets/strings).
    uint32_t depth = 0;
    bool in_str = false;
    bool in_chr = false;
    while (i < slen) {
      const char ch = s[i];
      if (in_str) {
        if (ch == '\\' && i + 1u < slen) { i += 2; continue; }
        if (ch == '"') in_str = false;
      } else if (in_chr) {
        if (ch == '\\' && i + 1u < slen) { i += 2; continue; }
        if (ch == '\'') in_chr = false;
      } else if (ch == '"') {
        in_str = true;
      } else if (ch == '\'') {
        in_chr = true;
      } else if (ch == '(' || ch == '[' || ch == '{') {
        ++depth;
      } else if ((ch == ')' || ch == ']' || ch == '}') && depth > 0u) {
        --depth;
      } else if (ch == ',' && depth == 0u) {
        ++i;
        break;
      }
      ++i;
    }
  }
}

// Returns true if a trimmed line opens a compile-only #if/#ifndef block to skip.
bool is_skippable_if_open(const char* s, uint32_t len) {
  if (slice_starts_with(s, len, "#if defined(__GNUC__)")) return true;
  if (slice_starts_with(s, len, "#ifndef __HEX_UNUSED")) return true;
  if (slice_starts_with(s, len, "#ifndef __HEX_ANY_ARGS")) return true;
  if (slice_starts_with(s, len, "#ifndef __HEX_FP_BITCAST_HELPERS")) return true;
  return false;
}

// Returns true if a trimmed line is a single-line compile-only boilerplate line.
bool is_skippable_single_line(const char* s, uint32_t len) {
  if (slice_starts_with(s, len, "#pragma GCC optimize(\"no-strict-aliasing\")")) return true;
  if (slice_starts_with(s, len, "/* hex:") && slice_ends_with(s, len, "*/")) return true;
  if (slice_starts_with(s, len, "typedef ")) {
    if (slice_contains(s, len, "__UINT") || slice_contains(s, len, "__INT")) return true;
  }
  return false;
}

// Checks whether a token is a single redundant register or stack-slot tag
// (e.g. "x0", "w19", "q0", "d1", "sp", "lr", "fp", "[sp+0x10]", "[sp-0x8]", "[sp]").
bool is_redundant_reg_token(const char* s, uint32_t len) {
  if (len == 0u) return false;
  if (slice_equals(s, len, "sp") || slice_equals(s, len, "lr") ||
      slice_equals(s, len, "fp") || slice_equals(s, len, "xzr") ||
      slice_equals(s, len, "wzr")) {
    return true;
  }
  if (len >= 2u && (s[0] == 'x' || s[0] == 'w' || s[0] == 'q' ||
                    s[0] == 'd' || s[0] == 's' || s[0] == 'v' ||
                    s[0] == 'h' || s[0] == 'b')) {
    for (uint32_t i = 1; i < len; ++i) {
      if (!is_digit(s[i])) return false;
    }
    return true;
  }
  // Stack slot tag: [sp], [sp+0x...], [sp-0x...], [sp+16], [sp-16]
  if (len >= 4u && s[0] == '[' && s[len - 1] == ']') {
    const char* inner = s + 1;
    const uint32_t ilen = len - 2;
    if (slice_equals(inner, ilen, "sp") || slice_equals(inner, ilen, "xsp")) return true;
    uint32_t off = 0;
    if (slice_starts_with(inner, ilen, "sp")) {
      off = 2;
    } else if (slice_starts_with(inner, ilen, "xsp")) {
      off = 3;
    } else {
      return false;
    }
    if (off >= ilen || (inner[off] != '+' && inner[off] != '-')) return false;
    ++off;
    if (off >= ilen) return false;
    if (off + 2u <= ilen && inner[off] == '0' && (inner[off + 1] == 'x' || inner[off + 1] == 'X')) {
      off += 2;
      if (off >= ilen) return false;
      for (uint32_t i = off; i < ilen; ++i) {
        if (!is_hex_char(inner[i])) return false;
      }
      return true;
    }
    for (uint32_t i = off; i < ilen; ++i) {
      if (!is_digit(inner[i])) return false;
    }
    return true;
  }
  return false;
}

// Returns true if comment body (after "//") is solely a comma-separated list of
// redundant register/stack-slot annotations (e.g. " x0", " x0, x1", " [sp+0x10]").
bool is_redundant_reg_comment(const char* cmt, uint32_t len) {
  uint32_t i = 0;
  uint32_t count = 0;
  while (i < len) {
    while (i < len && is_space(cmt[i])) ++i;
    const uint32_t tok_start = i;
    while (i < len && cmt[i] != ',' && !is_space(cmt[i])) ++i;
    const uint32_t tok_len = i - tok_start;
    if (tok_len == 0u || !is_redundant_reg_token(cmt + tok_start, tok_len)) return false;
    ++count;
    while (i < len && is_space(cmt[i])) ++i;
    if (i < len) {
      if (cmt[i] != ',') return false;
      ++i;
    }
  }
  return count > 0u;
}

// Finds a trailing "// ..." comment outside strings/chars/block-comments on a single line.
// Returns the index of "//", or len if none.
uint32_t find_line_comment(const char* line, uint32_t len) {
  bool in_str = false;
  bool in_chr = false;
  bool in_blk = false;
  for (uint32_t i = 0; i < len; ++i) {
    const char c = line[i];
    if (in_blk) {
      if (c == '*' && i + 1u < len && line[i + 1] == '/') {
        in_blk = false;
        ++i;
      }
      continue;
    }
    if (in_str) {
      if (c == '\\' && i + 1u < len) {
        ++i;
      } else if (c == '"') {
        in_str = false;
      }
      continue;
    }
    if (in_chr) {
      if (c == '\\' && i + 1u < len) {
        ++i;
      } else if (c == '\'') {
        in_chr = false;
      }
      continue;
    }
    if (c == '"') {
      in_str = true;
    } else if (c == '\'') {
      in_chr = true;
    } else if (c == '/' && i + 1u < len) {
      if (line[i + 1] == '/') return i;
      if (line[i + 1] == '*') {
        in_blk = true;
        ++i;
      }
    }
  }
  return len;
}

// Returns true if identifier `ident[0..len)` is a C keyword that takes `(...)`
// without being a function call.
bool is_non_call_keyword(const char* ident, uint32_t len) {
  return slice_equals(ident, len, "if") ||
         slice_equals(ident, len, "while") ||
         slice_equals(ident, len, "for") ||
         slice_equals(ident, len, "switch") ||
         slice_equals(ident, len, "return") ||
         slice_equals(ident, len, "sizeof") ||
         slice_equals(ident, len, "typeof") ||
         slice_equals(ident, len, "_Alignas") ||
         slice_equals(ident, len, "_Alignof") ||
         slice_equals(ident, len, "defined");
}

// Matches a parenthesized cast starting at line[pos] == '(' and returns the
// index immediately after the closing ')', or 0 if not matched.
uint32_t match_paren_cast(const char* line, uint32_t len, uint32_t pos, const char* type_name) {
  if (pos >= len || line[pos] != '(') return 0;
  uint32_t i = pos + 1;
  while (i < len && is_space(line[i])) ++i;
  const uint32_t tlen = cstr_len(type_name);
  if (i + tlen > len) return 0;
  for (uint32_t k = 0; k < tlen; ++k) {
    if (line[i + k] != type_name[k]) return 0;
  }
  i += tlen;
  while (i < len && is_space(line[i])) ++i;
  if (i >= len || line[i] != ')') return 0;
  return i + 1;
}

// Matches `(const void *)`, `(void *)`, `(size_t)`, `(off_t)`, or
// `(uint64)(void *)` / `(uint64_t)(void *)` at `pos`.
// Returns end index (past closing ')'), or 0 if no match.
uint32_t match_call_arg_cast(const char* line, uint32_t len, uint32_t pos) {
  // Compound: (uint64)(void *) or (uint64_t)(void *)
  uint32_t end = match_paren_cast(line, len, pos, "uint64");
  if (end == 0u) end = match_paren_cast(line, len, pos, "uint64_t");
  if (end > 0u) {
    uint32_t j = end;
    while (j < len && is_space(line[j])) ++j;
    uint32_t end2 = match_paren_cast(line, len, j, "void *");
    if (end2 == 0u) end2 = match_paren_cast(line, len, j, "void*");
    if (end2 == 0u) end2 = match_paren_cast(line, len, j, "const void *");
    if (end2 == 0u) end2 = match_paren_cast(line, len, j, "const void*");
    if (end2 > 0u) return end2;
  }
  if ((end = match_paren_cast(line, len, pos, "const void *")) > 0u) return end;
  if ((end = match_paren_cast(line, len, pos, "const void*")) > 0u) return end;
  if ((end = match_paren_cast(line, len, pos, "void *")) > 0u) return end;
  if ((end = match_paren_cast(line, len, pos, "void*")) > 0u) return end;
  if ((end = match_paren_cast(line, len, pos, "size_t")) > 0u) return end;
  if ((end = match_paren_cast(line, len, pos, "off_t")) > 0u) return end;
  return 0;
}

// Matches a parenthesized scalar integer cast `(T)` at `pos`, setting *out_kind
// and returning the index immediately past `)`, or 0 if not a scalar cast.
uint32_t match_scalar_cast(const char* line, uint32_t len, uint32_t pos, VarTypeKind* out_kind) {
  if (pos >= len || line[pos] != '(') return 0;
  uint32_t close = pos + 1;
  while (close < len && line[close] != ')' && line[close] != '(') ++close;
  if (close >= len || line[close] != ')') return 0;
  const VarTypeKind kind = classify_scalar_type(line + pos + 1, close - (pos + 1));
  if (kind == VarTypeKind::kUnknown) return 0;
  *out_kind = kind;
  return close + 1;
}

// Matches `(const char *)` / `(const char*)` / `(char *)` / `(char*)` when
// immediately followed by a string literal `"..."`. Returns end index past `)`.
uint32_t match_cstr_literal_cast(const char* line, uint32_t len, uint32_t pos) {
  uint32_t end = match_paren_cast(line, len, pos, "const char *");
  if (end == 0u) end = match_paren_cast(line, len, pos, "const char*");
  if (end == 0u) end = match_paren_cast(line, len, pos, "char *");
  if (end == 0u) end = match_paren_cast(line, len, pos, "char*");
  if (end == 0u) return 0;
  uint32_t j = end;
  while (j < len && is_space(line[j])) ++j;
  if (j < len && line[j] == '"') return j;
  return 0;
}

struct OutWriter {
  char* dst;
  uint32_t cap;
  uint32_t pos;
  bool overflow;

  inline void put(char c) {
    if (pos < cap) {
      dst[pos++] = c;
    } else {
      overflow = true;
    }
  }

  inline void write(const char* s, uint32_t n) {
    if (pos + n <= cap) {
      for (uint32_t i = 0; i < n; ++i) dst[pos + i] = s[i];
      pos += n;
    } else {
      overflow = true;
    }
  }

  inline void write_cstr(const char* s) {
    write(s, cstr_len(s));
  }
};

// Rewrites sign-bit extraction comparisons:
//   (((uint32)x >> 31) & 1) != 0   ->  x < 0
//   (((uint32_t)x >> 31) & 1) == 0 ->  x >= 0
//   (((x >> 31) & 1) != 0)         ->  x < 0   (when outer parens wrap the cmp)
//   ((x >> 31) & 1) != 0           ->  x < 0
//   (((uint64)x >> 63) & 1) != 0   ->  x < 0
// Returns index past the matched expression, or 0 if not matched.
uint32_t try_rewrite_sign_bit_idiom(
    const char* line,
    uint32_t len,
    uint32_t pos,
    bool allow_outer_wrap,
    OutWriter& out) {
  if (pos >= len || line[pos] != '(') return 0;

  // Inner helper that matches `((<opt-cast><ident> >> 31|63) & 1[u|ULL]) (!=|==) 0[u|ULL]`
  // starting at `start` (which must be '('). Returns index past the trailing `0[u|ULL]`, or 0.
  auto match_core = [&](uint32_t start,
                        uint32_t* out_id_s,
                        uint32_t* out_id_l,
                        bool* out_is_eq) -> uint32_t {
    uint32_t i = start;
    if (i >= len || line[i] != '(') return 0;
    ++i;
    while (i < len && is_space(line[i])) ++i;
    if (i >= len || line[i] != '(') return 0;
    ++i;
    while (i < len && is_space(line[i])) ++i;

    // Optional scalar cast before identifier: `(uint32)`, `(uint32_t)`, `(int32_t)`, `(uint64)`, etc.
    if (i < len && line[i] == '(') {
      VarTypeKind ck = VarTypeKind::kUnknown;
      const uint32_t after_cast = match_scalar_cast(line, len, i, &ck);
      if (after_cast == 0u) return 0;
      i = after_cast;
      while (i < len && is_space(line[i])) ++i;
    }

    if (i >= len || !is_ident_start(line[i])) return 0;
    const uint32_t id_s = i;
    while (i < len && is_ident_char(line[i])) ++i;
    const uint32_t id_l = i - id_s;

    while (i < len && is_space(line[i])) ++i;
    if (i + 2u > len || line[i] != '>' || line[i + 1] != '>') return 0;
    i += 2;
    while (i < len && is_space(line[i])) ++i;

    const uint32_t sh_s = i;
    while (i < len && is_ident_char(line[i])) ++i;
    const uint32_t sh_l = i - sh_s;
    if (!slice_equals(line + sh_s, sh_l, "31") && !slice_equals(line + sh_s, sh_l, "63")) {
      return 0;
    }

    while (i < len && is_space(line[i])) ++i;
    if (i >= len || line[i] != ')') return 0;
    ++i;
    while (i < len && is_space(line[i])) ++i;

    if (i >= len || line[i] != '&') return 0;
    if (i + 1u < len && line[i + 1] == '&') return 0;
    ++i;
    while (i < len && is_space(line[i])) ++i;

    const uint32_t mask_s = i;
    while (i < len && is_ident_char(line[i])) ++i;
    const uint32_t mask_l = i - mask_s;
    if (!slice_equals(line + mask_s, mask_l, "1") &&
        !slice_equals_ci(line + mask_s, mask_l, "1U") &&
        !slice_equals_ci(line + mask_s, mask_l, "1ULL")) {
      return 0;
    }

    while (i < len && is_space(line[i])) ++i;
    if (i >= len || line[i] != ')') return 0;
    ++i;
    while (i < len && is_space(line[i])) ++i;

    bool is_eq = false;
    if (i + 2u <= len && line[i] == '!' && line[i + 1] == '=') {
      is_eq = false;
    } else if (i + 2u <= len && line[i] == '=' && line[i + 1] == '=') {
      is_eq = true;
    } else {
      return 0;
    }
    i += 2;
    while (i < len && is_space(line[i])) ++i;

    const uint32_t z_s = i;
    while (i < len && is_ident_char(line[i])) ++i;
    const uint32_t z_l = i - z_s;
    if (!slice_equals(line + z_s, z_l, "0") &&
        !slice_equals_ci(line + z_s, z_l, "0U") &&
        !slice_equals_ci(line + z_s, z_l, "0ULL")) {
      return 0;
    }

    *out_id_s = id_s;
    *out_id_l = id_l;
    *out_is_eq = is_eq;
    return i;
  };

  uint32_t id_s = 0;
  uint32_t id_l = 0;
  bool is_eq = false;

  // Case A: direct `(((uint32)x >> 31) & 1) != 0` or `((x >> 31) & 1) != 0`
  uint32_t end = match_core(pos, &id_s, &id_l, &is_eq);
  if (end > 0u) {
    out.write(line + id_s, id_l);
    out.write_cstr(is_eq ? " >= 0" : " < 0");
    return end;
  }

  // Case B: outer-parenthesized `(((x >> 31) & 1) != 0)` (not immediately after `if`/`while`)
  if (allow_outer_wrap) {
    uint32_t inner = pos + 1;
    while (inner < len && is_space(line[inner])) ++inner;
    end = match_core(inner, &id_s, &id_l, &is_eq);
    if (end > 0u) {
      uint32_t j = end;
      while (j < len && is_space(line[j])) ++j;
      if (j < len && line[j] == ')') {
        out.write(line + id_s, id_l);
        out.write_cstr(is_eq ? " >= 0" : " < 0");
        return j + 1;
      }
    }
  }
  return 0;
}

// Returns true if the token spanning [tok_start, tok_end) is in a comparison
// or ternary arm context (so 0xFFFFFFFF / ~0ULL can be safely cleaned to -1).
bool is_cmp_or_ternary_context(const char* line, uint32_t code_end, uint32_t tok_start, uint32_t tok_end) {
  // Check preceding non-space operator.
  uint32_t p = tok_start;
  while (p > 0u && is_space(line[p - 1])) --p;
  if (p > 0u) {
    const char prev = line[p - 1];
    if (prev == '?' || prev == ':') return true;
    if (prev == '<' || prev == '>') {
      // Exclude bit-shift `<<` and `>>` (and `->`).
      if (p < 2u || (line[p - 2] != prev && !(prev == '>' && line[p - 2] == '-'))) return true;
    }
    if (prev == '=' && p >= 2u) {
      const char prev2 = line[p - 2];
      if (prev2 == '=' || prev2 == '!' || prev2 == '<' || prev2 == '>') return true;
    }
  }
  // Check following non-space operator.
  uint32_t q = tok_end;
  while (q < code_end && is_space(line[q])) ++q;
  if (q < code_end) {
    const char next = line[q];
    if (next == ':') return true;
    if ((next == '=' || next == '!') && q + 1u < code_end && line[q + 1] == '=') return true;
    if (next == '<' || next == '>') {
      if (q + 1u >= code_end || line[q + 1] != next) return true;
    }
  }
  return false;
}

// Rewrites `if ( v != 0 )` -> `if ( v )` and `if ( v == 0 )` -> `if ( !v )`
// when `line[open_paren]` is the `(` of an `if` / `else if` condition.
// Returns index past the closing `)` if rewritten, or 0 if not matched.
uint32_t try_rewrite_if_zero_cmp(const char* line, uint32_t len, uint32_t open_paren, OutWriter& out) {
  if (open_paren >= len || line[open_paren] != '(') return 0;
  // Find matching ')' on this line (must have depth 0, no nested parens/ops).
  uint32_t close_paren = 0;
  for (uint32_t k = open_paren + 1; k < len; ++k) {
    if (line[k] == '(') return 0;
    if (line[k] == ')') {
      close_paren = k;
      break;
    }
  }
  if (close_paren == 0u) return 0;

  const uint32_t inner_start = open_paren + 1;
  const uint32_t inner_end = close_paren;
  uint32_t a = inner_start;
  uint32_t b = inner_end;
  while (a < b && is_space(line[a])) ++a;
  while (b > a && is_space(line[b - 1])) --b;
  if (a >= b || !is_ident_start(line[a])) return 0;

  // Preserve leading/trailing inner spacing style (e.g. `if ( v )` vs `if (v)`).
  const bool has_pad = (a > inner_start && b < inner_end);

  const uint32_t id_start = a;
  while (a < b && is_ident_char(line[a])) ++a;
  const uint32_t id_len = a - id_start;
  if (id_len == 0u) return 0;

  while (a < b && is_space(line[a])) ++a;
  if (a + 2u > b) return 0;
  bool is_eq = false;
  if (line[a] == '=' && line[a + 1] == '=') {
    is_eq = true;
  } else if (line[a] == '!' && line[a + 1] == '=') {
    is_eq = false;
  } else {
    return 0;
  }
  a += 2;
  while (a < b && is_space(line[a])) ++a;
  const uint32_t rhs_len = b - a;
  const bool is_zero_rhs =
      slice_equals(line + a, rhs_len, "0") ||
      slice_equals_ci(line + a, rhs_len, "0ULL") ||
      slice_equals_ci(line + a, rhs_len, "0LL") ||
      slice_equals_ci(line + a, rhs_len, "0U") ||
      slice_equals(line + a, rhs_len, "NULL");
  if (!is_zero_rhs) return 0;

  out.put('(');
  if (has_pad) out.put(' ');
  if (is_eq) out.put('!');
  out.write(line + id_start, id_len);
  if (has_pad) out.put(' ');
  out.put(')');
  return close_paren + 1;
}

// Rewrites a single non-boilerplate line into `out`.
void polish_line(const char* line, uint32_t raw_len, VarTypeTable& var_types, OutWriter& out) {
  // Trim trailing '\r'.
  uint32_t len = raw_len;
  while (len > 0u && line[len - 1] == '\r') --len;

  // Strip redundant trailing register/stack-slot comment (e.g. ` // x0`, ` // [sp+0x10]`).
  const uint32_t cmt_pos = find_line_comment(line, len);
  uint32_t code_end = cmt_pos;
  bool keep_comment = (cmt_pos < len);
  if (cmt_pos < len) {
    if (is_redundant_reg_comment(line + cmt_pos + 2, len - (cmt_pos + 2))) {
      keep_comment = false;
      while (code_end > 0u && is_space(line[code_end - 1])) --code_end;
      len = code_end;
    }
  }

  // Update lightweight local/parameter type table before rewriting expressions.
  const bool is_sig_line = try_record_signature_params(line, code_end, var_types);
  if (!is_sig_line) {
    try_record_local_decls(line, code_end, var_types);
  }

  // Check if this line is a `return ...;` statement (for 0xFFFFFFFF / ~0ULL -> -1).
  uint32_t trim_s = 0;
  uint32_t trim_l = 0;
  trim_line(line, code_end, &trim_s, &trim_l);
  const bool is_return_line =
      slice_starts_with(line + trim_s, trim_l, "return ") ||
      slice_starts_with(line + trim_s, trim_l, "return(");

  // Track parenthesis stack to know when we are inside a function call's arguments.
  static constexpr uint32_t kMaxParenDepth = 64u;
  bool paren_is_call[kMaxParenDepth];
  uint32_t paren_depth = 0;
  uint32_t call_depth = 0;

  bool in_str = false;
  bool in_chr = false;
  bool in_blk = false;

  // Track last emitted identifier for call-paren and `if (...)` detection.
  uint32_t last_ident_start = 0;
  uint32_t last_ident_len = 0;
  bool prev_was_ident = false;

  uint32_t i = 0;
  while (i < code_end) {
    const char c = line[i];

    // Pass through string literals, char literals, and inline /* ... */ comments verbatim.
    if (in_blk) {
      out.put(c);
      if (c == '*' && i + 1u < code_end && line[i + 1] == '/') {
        out.put('/');
        in_blk = false;
        i += 2;
      } else {
        ++i;
      }
      continue;
    }
    if (in_str) {
      out.put(c);
      if (c == '\\' && i + 1u < code_end) {
        out.put(line[i + 1]);
        i += 2;
      } else {
        if (c == '"') in_str = false;
        ++i;
      }
      continue;
    }
    if (in_chr) {
      out.put(c);
      if (c == '\\' && i + 1u < code_end) {
        out.put(line[i + 1]);
        i += 2;
      } else {
        if (c == '\'') in_chr = false;
        ++i;
      }
      continue;
    }

    if (c == '"') {
      in_str = true;
      prev_was_ident = false;
      out.put(c);
      ++i;
      continue;
    }
    if (c == '\'') {
      in_chr = true;
      prev_was_ident = false;
      out.put(c);
      ++i;
      continue;
    }
    if (c == '/' && i + 1u < code_end && line[i + 1] == '*') {
      in_blk = true;
      out.put('/');
      out.put('*');
      i += 2;
      continue;
    }

    // 1. Simplify `if ( v != 0 )` -> `if ( v )` and `if ( v == 0 )` -> `if ( !v )`.
    if (c == '(' && prev_was_ident && slice_equals(line + last_ident_start, last_ident_len, "if")) {
      const uint32_t next_i = try_rewrite_if_zero_cmp(line, code_end, i, out);
      if (next_i > 0u) {
        prev_was_ident = false;
        i = next_i;
        continue;
      }
    }

    if (c == '(') {
      const bool prev_is_ctrl_kw =
          prev_was_ident &&
          (slice_equals(line + last_ident_start, last_ident_len, "if") ||
           slice_equals(line + last_ident_start, last_ident_len, "while") ||
           slice_equals(line + last_ident_start, last_ident_len, "for") ||
           slice_equals(line + last_ident_start, last_ident_len, "switch"));
      const bool prev_is_sizeof =
          prev_was_ident &&
          (slice_equals(line + last_ident_start, last_ident_len, "sizeof") ||
           slice_equals(line + last_ident_start, last_ident_len, "_Alignof"));

      // 2. Clean sign-bit idioms: `(((uint32)x >> 31) & 1) != 0` -> `x < 0` (`== 0` -> `x >= 0`).
      if (!prev_is_ctrl_kw && !prev_is_sizeof) {
        const uint32_t end_sb = try_rewrite_sign_bit_idiom(line, code_end, i, true, out);
        if (end_sb > 0u) {
          prev_was_ident = false;
          i = end_sb;
          continue;
        }
      }

      // 3. Strip `(uintptr_t)` casts everywhere (also handles chained `(uintptr_t)(uintptr_t)`).
      if (!prev_is_sizeof) {
        const uint32_t end_uptr = match_paren_cast(line, code_end, i, "uintptr_t");
        if (end_uptr > 0u) {
          uint32_t next_i = end_uptr;
          while (next_i < code_end && is_space(line[next_i])) ++next_i;
          if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1]) &&
              next_i < code_end && is_ident_char(line[next_i])) {
            out.put(' ');
          }
          i = next_i;
          continue;
        }

        // 4. Elide `(const char *)"..."` / `(char *)"..."` -> `"..."`.
        const uint32_t quote_pos = match_cstr_literal_cast(line, code_end, i);
        if (quote_pos > 0u) {
          if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1])) out.put(' ');
          i = quote_pos;
          continue;
        }

        // 5. Elide redundant same-type scalar casts `(T)v` when `v` is already declared as `T`.
        if (!is_sig_line && var_types.count > 0u) {
          VarTypeKind cast_kind = VarTypeKind::kUnknown;
          const uint32_t after_cast = match_scalar_cast(line, code_end, i, &cast_kind);
          if (after_cast > 0u) {
            uint32_t id_s = after_cast;
            while (id_s < code_end && is_space(line[id_s])) ++id_s;
            if (id_s < code_end && is_ident_start(line[id_s])) {
              uint32_t id_e = id_s;
              while (id_e < code_end && is_ident_char(line[id_e])) ++id_e;
              // Ensure `v` is not followed by postfix `(`, `[`, `.`, or `->`
              // (which would mean `(T)` casts the call/element/member result, not `v`).
              uint32_t aft = id_e;
              while (aft < code_end && is_space(line[aft])) ++aft;
              const bool has_postfix =
                  (aft < code_end) &&
                  (line[aft] == '(' || line[aft] == '[' || line[aft] == '.' ||
                   (line[aft] == '-' && aft + 1u < code_end && line[aft + 1] == '>'));
              if (!has_postfix && var_types.lookup(line + id_s, id_e - id_s) == cast_kind) {
                if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1])) out.put(' ');
                i = id_s;
                continue;
              }
            }
          }
        }

        // 6. Collapse `(uint64)(void *)`, `(void *)`, `(const void *)`, `(size_t)`, `(off_t)`
        //    inside call arguments.
        if (call_depth > 0u) {
          const uint32_t end_cast = match_call_arg_cast(line, code_end, i);
          if (end_cast > 0u) {
            uint32_t next_i = end_cast;
            while (next_i < code_end && is_space(line[next_i])) ++next_i;
            if (next_i < code_end && line[next_i] != ',' && line[next_i] != ')' && line[next_i] != ';') {
              if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1]) && is_ident_char(line[next_i])) {
                out.put(' ');
              }
              i = next_i;
              continue;
            }
          }
        }
      }

      // Normal '(' — push onto paren/call stack.
      const bool is_call = prev_was_ident && !is_non_call_keyword(line + last_ident_start, last_ident_len);
      if (paren_depth < kMaxParenDepth) {
        paren_is_call[paren_depth] = is_call;
        if (is_call) ++call_depth;
      }
      ++paren_depth;
      prev_was_ident = false;
      out.put('(');
      ++i;
      continue;
    }

    if (c == ')') {
      if (paren_depth > 0u) {
        --paren_depth;
        if (paren_depth < kMaxParenDepth && paren_is_call[paren_depth] && call_depth > 0u) {
          --call_depth;
        }
      }
      prev_was_ident = false;
      out.put(')');
      ++i;
      continue;
    }

    // 7. Clean `~0ULL` / `~0U` in `return`, comparisons, or ternary arms -> `-1`.
    if (c == '~') {
      uint32_t j = i + 1;
      while (j < code_end && is_space(line[j])) ++j;
      const uint32_t lit_start = j;
      while (j < code_end && is_ident_char(line[j])) ++j;
      const uint32_t lit_len = j - lit_start;
      if ((is_return_line || is_cmp_or_ternary_context(line, code_end, i, j)) &&
          (slice_equals_ci(line + lit_start, lit_len, "0ULL") ||
           slice_equals_ci(line + lit_start, lit_len, "0UL") ||
           slice_equals_ci(line + lit_start, lit_len, "0U"))) {
        out.write_cstr("-1");
        prev_was_ident = false;
        i = j;
        continue;
      }
    }

    // 8. Clean integer literals: `0ULL` -> `0`, `1ULL` -> `1`, and in `return`,
    //    comparisons, or ternary arms: `0xFFFFFFFF[u/ULL]` -> `-1`, `0xFFFFFFFE[u/ULL]` -> `-2`.
    if (is_digit(c) && (i == 0u || !is_ident_char(line[i - 1]))) {
      uint32_t j = i;
      while (j < code_end && is_ident_char(line[j])) ++j;
      const uint32_t tok_len = j - i;
      if (slice_equals_ci(line + i, tok_len, "0ULL")) {
        out.put('0');
        prev_was_ident = false;
        i = j;
        continue;
      }
      if (slice_equals_ci(line + i, tok_len, "1ULL")) {
        out.put('1');
        prev_was_ident = false;
        i = j;
        continue;
      }
      if (tok_len >= 10u && line[i] == '0' && (line[i + 1] == 'x' || line[i + 1] == 'X') &&
          (is_return_line || is_cmp_or_ternary_context(line, code_end, i, j))) {
        if (slice_equals_ci(line + i, tok_len, "0xFFFFFFFF") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFu") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFul") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFull") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFll") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFFFFFFFFF") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFFFFFFFFFu") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFFFFFFFFFull")) {
          out.write_cstr("-1");
          prev_was_ident = false;
          i = j;
          continue;
        }
        if (slice_equals_ci(line + i, tok_len, "0xFFFFFFFE") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFEu") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFEul") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFEull")) {
          out.write_cstr("-2");
          prev_was_ident = false;
          i = j;
          continue;
        }
      }
      out.write(line + i, tok_len);
      prev_was_ident = false;
      i = j;
      continue;
    }

    // 9. Identifiers (track for call-paren and `if (...)` detection).
    if (is_ident_start(c)) {
      const uint32_t id_start = i;
      while (i < code_end && is_ident_char(line[i])) ++i;
      const uint32_t id_len = i - id_start;
      out.write(line + id_start, id_len);
      last_ident_start = id_start;
      last_ident_len = id_len;
      prev_was_ident = true;
      continue;
    }

    if (is_space(c)) {
      out.put(c);
      ++i;
      continue;
    }

    prev_was_ident = false;
    out.put(c);
    ++i;
  }

  // Copy non-redundant trailing comment verbatim.
  if (keep_comment && cmt_pos < len) {
    out.write(line + cmt_pos, len - cmt_pos);
  }
}

}  // namespace

HexStatus polish_readable_c(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len) {
  if (!dst || !out_len) return HEX_ERR_INVALID_ARG;
  if (src_len > 0u && !src) return HEX_ERR_INVALID_ARG;
  *out_len = 0u;
  if (src_len == 0u) {
    if (dst_cap > 0u) dst[0] = '\0';
    return HEX_OK;
  }

  OutWriter out{dst, dst_cap, 0u, false};
  VarTypeTable var_types{};
  uint32_t skip_if_depth = 0u;
  bool emitted_any_line = false;

  uint32_t cursor = 0u;
  while (cursor < src_len) {
    uint32_t nl = cursor;
    while (nl < src_len && src[nl] != '\n') ++nl;
    const bool has_nl = (nl < src_len && src[nl] == '\n');
    const uint32_t line_len = nl - cursor;
    const char* line = src + cursor;
    cursor = has_nl ? (nl + 1u) : src_len;

    uint32_t trim_s = 0u;
    uint32_t trim_l = 0u;
    trim_line(line, line_len, &trim_s, &trim_l);
    const char* trimmed = line + trim_s;

    // 1. Handle active skipped #if / #ifndef boilerplate blocks.
    if (skip_if_depth > 0u) {
      if (slice_starts_with(trimmed, trim_l, "#if")) {
        ++skip_if_depth;
      } else if (slice_starts_with(trimmed, trim_l, "#endif")) {
        --skip_if_depth;
      }
      continue;
    }

    // 2. Check if this line opens a boilerplate #if / #ifndef block.
    if (is_skippable_if_open(trimmed, trim_l)) {
      skip_if_depth = 1u;
      continue;
    }

    // 3. Check single-line boilerplate (typedef __UINT*/__INT*, /* hex: ... */, pragma).
    if (is_skippable_single_line(trimmed, trim_l)) {
      continue;
    }

    // Drop leading blank lines left behind after stripping the preamble.
    if (!emitted_any_line && trim_l == 0u) {
      continue;
    }

    polish_line(line, line_len, var_types, out);
    if (has_nl) out.put('\n');
    if (out.overflow) {
      *out_len = 0u;
      if (dst_cap > 0u) dst[0] = '\0';
      return HEX_ERR_OOM;
    }
    emitted_any_line = true;
  }

  *out_len = out.pos;
  if (out.pos < dst_cap) dst[out.pos] = '\0';
  return HEX_OK;
}

}  // namespace decompiler
}  // namespace hex
