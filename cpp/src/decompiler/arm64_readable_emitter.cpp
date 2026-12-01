#include "arm64_readable_emitter.hpp"

namespace hex {
namespace decompiler {

namespace {

enum class VarTypeKind : uint8_t {
  kUnknown = 0,
  kU8 = 1,
  kS8 = 2,
  kU16 = 3,
  kS16 = 4,
  kU32 = 5,
  kS32 = 6,
  kU64 = 7,
  kS64 = 8,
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
  uint32_t count;

  VarTypeTable() : count(0u) {}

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

struct RenameEntry {
  static constexpr uint32_t kMaxNameLen = 24u;
  char from[kMaxNameLen];
  uint8_t from_len;
  char to[kMaxNameLen];
  uint8_t to_len;
};

struct RenameTable {
  static constexpr uint32_t kMaxEntries = 64u;
  RenameEntry entries[kMaxEntries];
  uint32_t count;

  RenameTable() : count(0u) {}

  inline void clear() { count = 0u; }

  const RenameEntry* find(const char* name, uint32_t len) const {
    if (len == 0u || len >= RenameEntry::kMaxNameLen) return nullptr;
    for (uint32_t i = 0; i < count; ++i) {
      if (entries[i].from_len != len) continue;
      bool eq = true;
      for (uint32_t j = 0; j < len; ++j) {
        if (entries[i].from[j] != name[j]) {
          eq = false;
          break;
        }
      }
      if (eq) return &entries[i];
    }
    return nullptr;
  }

  void add(const char* from, uint32_t flen, const char* to, uint32_t tlen) {
    if (flen == 0u || flen >= RenameEntry::kMaxNameLen ||
        tlen == 0u || tlen >= RenameEntry::kMaxNameLen ||
        count >= kMaxEntries) {
      return;
    }
    if (find(from, flen) != nullptr) return;
    RenameEntry& e = entries[count++];
    for (uint32_t j = 0; j < flen; ++j) e.from[j] = from[j];
    e.from[flen] = '\0';
    e.from_len = static_cast<uint8_t>(flen);
    for (uint32_t j = 0; j < tlen; ++j) e.to[j] = to[j];
    e.to[tlen] = '\0';
    e.to_len = static_cast<uint8_t>(tlen);
  }
};

struct GotoLabelTable {
  static constexpr uint32_t kMaxLabels = 128u;
  static constexpr uint32_t kMaxNameLen = 40u;
  struct Entry {
    char name[kMaxNameLen];
    uint8_t name_len;
    uint32_t ref_count;
  };
  Entry entries[kMaxLabels];
  uint32_t count;
  bool saturated;

  GotoLabelTable() : count(0u), saturated(false) {}

  inline void clear() {
    count = 0u;
    saturated = false;
  }

  void add_ref(const char* name, uint32_t len) {
    if (len == 0u || len >= kMaxNameLen) {
      saturated = true;
      return;
    }
    for (uint32_t i = 0; i < count; ++i) {
      if (entries[i].name_len != len) continue;
      bool eq = true;
      for (uint32_t j = 0; j < len; ++j) {
        if (entries[i].name[j] != name[j]) {
          eq = false;
          break;
        }
      }
      if (eq) {
        ++entries[i].ref_count;
        return;
      }
    }
    if (count >= kMaxLabels) {
      saturated = true;
      return;
    }
    Entry& e = entries[count++];
    for (uint32_t j = 0; j < len; ++j) e.name[j] = name[j];
    e.name[len] = '\0';
    e.name_len = static_cast<uint8_t>(len);
    e.ref_count = 1u;
  }

  uint32_t ref_count(const char* name, uint32_t len) const {
    if (saturated || len == 0u || len >= kMaxNameLen) return 2u;  // conservative
    for (uint32_t i = 0; i < count; ++i) {
      if (entries[i].name_len != len) continue;
      bool eq = true;
      for (uint32_t j = 0; j < len; ++j) {
        if (entries[i].name[j] != name[j]) {
          eq = false;
          break;
        }
      }
      if (eq) return entries[i].ref_count;
    }
    return 0u;
  }
};

inline bool is_space(char c) { return c == ' ' || c == '\t'; }

inline bool is_ident_start(char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_';
}

inline bool is_ident_char(char c) {
  return is_ident_start(c) || (c >= '0' && c <= '9');
}

inline bool is_hex_char(char c) {
  return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

inline bool is_digit(char c) { return c >= '0' && c <= '9'; }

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

inline bool slice_equals(const char* s, uint32_t len, const char* lit) {
  const uint32_t llen = cstr_len(lit);
  if (len != llen) return false;
  for (uint32_t i = 0; i < llen; ++i) {
    if (s[i] != lit[i]) return false;
  }
  return true;
}

inline bool slice_equals_slices(const char* a, uint32_t alen, const char* b, uint32_t blen) {
  if (alen != blen) return false;
  for (uint32_t i = 0; i < alen; ++i) {
    if (a[i] != b[i]) return false;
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

inline void trim_line(const char* line, uint32_t len, uint32_t* out_start, uint32_t* out_len) {
  uint32_t a = 0;
  uint32_t b = len;
  while (b > a && (line[b - 1] == '\r' || is_space(line[b - 1]))) --b;
  while (a < b && is_space(line[a])) ++a;
  *out_start = a;
  *out_len = b - a;
}

inline uint32_t format_uint_dec(uint32_t v, char* buf) {
  char tmp[12];
  uint32_t n = 0;
  if (v == 0u) {
    buf[0] = '0';
    return 1u;
  }
  while (v > 0u) {
    tmp[n++] = static_cast<char>('0' + (v % 10u));
    v /= 10u;
  }
  for (uint32_t i = 0; i < n; ++i) buf[i] = tmp[n - 1u - i];
  return n;
}

// Matches metrics.mjs REGISTER_LEAK_RE:
//   x0..x30, w0..w30, sp, lr, fp, xzr, wzr, v0..v31, q0..q31,
//   rax/rbx/rcx/rdx/rsp/rbp/rsi/rdi, r8..r15, eax/ebx/ecx/edx/esp/ebp/esi/edi
bool is_register_leak_name(const char* s, uint32_t len) {
  if (len < 2u || len > 3u) return false;
  if (slice_equals(s, len, "sp") || slice_equals(s, len, "lr") ||
      slice_equals(s, len, "fp") || slice_equals(s, len, "xzr") ||
      slice_equals(s, len, "wzr")) {
    return true;
  }
  if (s[0] == 'x' || s[0] == 'w' || s[0] == 'v' || s[0] == 'q') {
    const uint32_t max_n = (s[0] == 'v' || s[0] == 'q') ? 31u : 30u;
    if (len == 2u && is_digit(s[1])) return true;
    if (len == 3u && is_digit(s[1]) && is_digit(s[2]) && s[1] != '0') {
      const uint32_t num = static_cast<uint32_t>((s[1] - '0') * 10 + (s[2] - '0'));
      return num <= max_n;
    }
    return false;
  }
  if (s[0] == 'r') {
    if (len == 2u && (s[1] == '8' || s[1] == '9')) return true;
    if (len == 3u && s[1] == '1' && s[2] >= '0' && s[2] <= '5') return true;
    if (len == 3u) {
      return slice_equals(s, 3u, "rax") || slice_equals(s, 3u, "rbx") ||
             slice_equals(s, 3u, "rcx") || slice_equals(s, 3u, "rdx") ||
             slice_equals(s, 3u, "rsp") || slice_equals(s, 3u, "rbp") ||
             slice_equals(s, 3u, "rsi") || slice_equals(s, 3u, "rdi");
    }
    return false;
  }
  if (s[0] == 'e' && len == 3u) {
    return slice_equals(s, 3u, "eax") || slice_equals(s, 3u, "ebx") ||
           slice_equals(s, 3u, "ecx") || slice_equals(s, 3u, "edx") ||
           slice_equals(s, 3u, "esp") || slice_equals(s, 3u, "ebp") ||
           slice_equals(s, 3u, "esi") || slice_equals(s, 3u, "edi");
  }
  return false;
}

// Checks whether a token is a single redundant register or stack-slot tag for `// ...` comments.
bool is_redundant_reg_token(const char* s, uint32_t len) {
  if (len == 0u) return false;
  if (is_register_leak_name(s, len)) return true;
  if (len >= 2u && (s[0] == 'd' || s[0] == 's' || s[0] == 'h' || s[0] == 'b')) {
    for (uint32_t i = 1; i < len; ++i) {
      if (!is_digit(s[i])) return false;
    }
    return true;
  }
  if (len >= 4u && s[0] == '[' && s[len - 1] == ']') {
    const char* inner = s + 1;
    const uint32_t ilen = len - 2;
    if (slice_equals(inner, ilen, "sp") || slice_equals(inner, ilen, "xsp")) return true;
    uint32_t off = 0;
    if (slice_starts_with(inner, ilen, "sp")) off = 2;
    else if (slice_starts_with(inner, ilen, "xsp")) off = 3;
    else return false;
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

uint32_t find_line_comment(const char* line, uint32_t len, bool initial_in_blk) {
  bool in_str = false;
  bool in_chr = false;
  bool in_blk = initial_in_blk;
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
      if (c == '\\' && i + 1u < len) ++i;
      else if (c == '"') in_str = false;
      continue;
    }
    if (in_chr) {
      if (c == '\\' && i + 1u < len) ++i;
      else if (c == '\'') in_chr = false;
      continue;
    }
    if (c == '"') in_str = true;
    else if (c == '\'') in_chr = true;
    else if (c == '/' && i + 1u < len) {
      if (line[i + 1] == '/') return i;
      if (line[i + 1] == '*') {
        in_blk = true;
        ++i;
      }
    }
  }
  return len;
}

VarTypeKind classify_scalar_type(const char* s, uint32_t len) {
  uint32_t a = 0;
  uint32_t b = len;
  while (a < b && is_space(s[a])) ++a;
  while (b > a && is_space(s[b - 1])) --b;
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
  for (uint32_t i = 0; i < tl; ++i) {
    if (t[i] == '*') return VarTypeKind::kUnknown;
  }
  if (slice_equals(t, tl, "uint8_t") || slice_equals(t, tl, "uint8") ||
      slice_equals(t, tl, "unsigned char") || slice_equals(t, tl, "_BYTE") ||
      slice_equals(t, tl, "BYTE") || slice_equals(t, tl, "unsigned __int8")) {
    return VarTypeKind::kU8;
  }
  if (slice_equals(t, tl, "int8_t") || slice_equals(t, tl, "int8") ||
      slice_equals(t, tl, "signed char") || slice_equals(t, tl, "__int8")) {
    return VarTypeKind::kS8;
  }
  if (slice_equals(t, tl, "uint16_t") || slice_equals(t, tl, "uint16") ||
      slice_equals(t, tl, "unsigned short") || slice_equals(t, tl, "_WORD") ||
      slice_equals(t, tl, "WORD") || slice_equals(t, tl, "unsigned __int16")) {
    return VarTypeKind::kU16;
  }
  if (slice_equals(t, tl, "int16_t") || slice_equals(t, tl, "int16") ||
      slice_equals(t, tl, "short") || slice_equals(t, tl, "signed short") ||
      slice_equals(t, tl, "__int16")) {
    return VarTypeKind::kS16;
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

// Parses any leading local variable type (scalar integer, float/double/uint128, or pointer).
// Returns true if a local declaration type prefix is recognized, setting *out_after and *out_scalar_kind.
bool parse_leading_decl_type(
    const char* s,
    uint32_t len,
    uint32_t* out_after,
    VarTypeKind* out_scalar_kind) {
  static constexpr const char* kSpecs[] = {
      "unsigned long long",
      "unsigned __int128",
      "unsigned __int64",
      "unsigned __int32",
      "unsigned __int16",
      "unsigned __int8",
      "unsigned short",
      "unsigned char",
      "unsigned int",
      "signed short",
      "signed char",
      "signed int",
      "long long",
      "uintptr_t",
      "intptr_t",
      "uint128_t",
      "uint64_t",
      "uint32_t",
      "uint16_t",
      "uint8_t",
      "int64_t",
      "int32_t",
      "int16_t",
      "int8_t",
      "__int64",
      "__int32",
      "__int16",
      "__int8",
      "uint128",
      "ssize_t",
      "uint64",
      "uint32",
      "uint16",
      "uint8",
      "size_t",
      "_OWORD",
      "_QWORD",
      "_DWORD",
      "_WORD",
      "_BYTE",
      "double",
      "int64",
      "int32",
      "int16",
      "int8",
      "float",
      "short",
      "QWORD",
      "DWORD",
      "WORD",
      "BYTE",
      "char",
      "bool",
      "_Bool",
      "void",
      "int",
  };
  uint32_t i = 0;
  while (i < len && is_space(s[i])) ++i;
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
    if (rem > slen && slice_starts_with(s + i, rem, kSpecs[k]) &&
        (is_space(s[i + slen]) || s[i + slen] == '*')) {
      *out_after = i + slen;
      *out_scalar_kind = classify_scalar_type(kSpecs[k], slen);
      return true;
    }
  }
  return false;
}

bool is_standalone_label_line(const char* trimmed, uint32_t len, const char** out_name, uint32_t* out_len) {
  if (len < 2u || trimmed[len - 1] != ':') return false;
  uint32_t name_len = len - 1u;
  while (name_len > 0u && is_space(trimmed[name_len - 1])) --name_len;
  if (name_len == 0u || !is_ident_start(trimmed[0])) return false;
  for (uint32_t i = 1u; i < name_len; ++i) {
    if (!is_ident_char(trimmed[i])) return false;
  }
  if (slice_equals(trimmed, name_len, "default")) return false;
  *out_name = trimmed;
  *out_len = name_len;
  return true;
}

// Checks whether a trimmed line is a `goto <label>;` statement.
bool parse_goto_stmt(const char* trimmed, uint32_t len, const char** out_lbl, uint32_t* out_len) {
  if (!slice_starts_with(trimmed, len, "goto") || len < 7u || !is_space(trimmed[4])) return false;
  uint32_t i = 4u;
  while (i < len && is_space(trimmed[i])) ++i;
  if (i >= len || !is_ident_start(trimmed[i])) return false;
  const uint32_t s = i;
  while (i < len && is_ident_char(trimmed[i])) ++i;
  const uint32_t l = i - s;
  while (i < len && is_space(trimmed[i])) ++i;
  if (i + 1u != len || trimmed[i] != ';') return false;
  *out_lbl = trimmed + s;
  *out_len = l;
  return true;
}

// Finds matching ')' for line[open] == '(', respecting strings/chars/nesting.
uint32_t find_matching_paren(const char* line, uint32_t len, uint32_t open) {
  if (open >= len || line[open] != '(') return len;
  uint32_t depth = 1u;
  bool in_str = false;
  bool in_chr = false;
  for (uint32_t i = open + 1u; i < len; ++i) {
    const char c = line[i];
    if (in_str) {
      if (c == '\\' && i + 1u < len) { ++i; continue; }
      if (c == '"') in_str = false;
      continue;
    }
    if (in_chr) {
      if (c == '\\' && i + 1u < len) { ++i; continue; }
      if (c == '\'') in_chr = false;
      continue;
    }
    if (c == '"') { in_str = true; continue; }
    if (c == '\'') { in_chr = true; continue; }
    if (c == '(') ++depth;
    else if (c == ')') {
      --depth;
      if (depth == 0u) return i;
    }
  }
  return len;
}

// Checks whether a trimmed line is `if (<cond>) goto <label>;` (single-line form).
bool parse_if_goto_single(
    const char* trimmed,
    uint32_t len,
    const char** out_cond,
    uint32_t* out_cond_len,
    const char** out_lbl,
    uint32_t* out_lbl_len) {
  if (!slice_starts_with(trimmed, len, "if")) return false;
  uint32_t i = 2u;
  while (i < len && is_space(trimmed[i])) ++i;
  if (i >= len || trimmed[i] != '(') return false;
  const uint32_t cl = find_matching_paren(trimmed, len, i);
  if (cl >= len) return false;
  uint32_t cs = i + 1u;
  uint32_t ce = cl;
  while (cs < ce && is_space(trimmed[cs])) ++cs;
  while (ce > cs && is_space(trimmed[ce - 1])) --ce;
  if (cs >= ce) return false;

  uint32_t rest_s = cl + 1u;
  while (rest_s < len && is_space(trimmed[rest_s])) ++rest_s;
  // Also allow `if (cond) { goto lbl; }` on a single line.
  uint32_t rest_e = len;
  if (rest_s < rest_e && trimmed[rest_s] == '{' && trimmed[rest_e - 1] == '}') {
    ++rest_s;
    --rest_e;
    while (rest_s < rest_e && is_space(trimmed[rest_s])) ++rest_s;
    while (rest_e > rest_s && is_space(trimmed[rest_e - 1])) --rest_e;
  }
  if (!parse_goto_stmt(trimmed + rest_s, rest_e - rest_s, out_lbl, out_lbl_len)) return false;
  *out_cond = trimmed + cs;
  *out_cond_len = ce - cs;
  return true;
}

// Checks whether a trimmed line is `if (<cond>)` (header for 2-line braceless `if (cond)\n goto L;`)
// or `if (<cond>) {` (header for 3-line `if (cond) {\n goto L;\n }`).
bool parse_if_head(
    const char* trimmed,
    uint32_t len,
    const char** out_cond,
    uint32_t* out_cond_len,
    bool* out_has_brace) {
  if (!slice_starts_with(trimmed, len, "if")) return false;
  uint32_t i = 2u;
  while (i < len && is_space(trimmed[i])) ++i;
  if (i >= len || trimmed[i] != '(') return false;
  const uint32_t cl = find_matching_paren(trimmed, len, i);
  if (cl >= len) return false;
  uint32_t cs = i + 1u;
  uint32_t ce = cl;
  while (cs < ce && is_space(trimmed[cs])) ++cs;
  while (ce > cs && is_space(trimmed[ce - 1])) --ce;
  if (cs >= ce) return false;

  uint32_t j = cl + 1u;
  while (j < len && is_space(trimmed[j])) ++j;
  if (j == len) {
    *out_cond = trimmed + cs;
    *out_cond_len = ce - cs;
    *out_has_brace = false;
    return true;
  }
  if (j + 1u == len && trimmed[j] == '{') {
    *out_cond = trimmed + cs;
    *out_cond_len = ce - cs;
    *out_has_brace = true;
    return true;
  }
  return false;
}

// Scans a line outside strings/comments to compute net brace delta and minimum running delta.
void scan_brace_delta(const char* line, uint32_t len, int32_t* out_delta, int32_t* out_min) {
  int32_t d = 0;
  int32_t m = 0;
  bool in_str = false;
  bool in_chr = false;
  bool in_blk = false;
  for (uint32_t i = 0; i < len; ++i) {
    const char c = line[i];
    if (in_blk) {
      if (c == '*' && i + 1u < len && line[i + 1] == '/') { in_blk = false; ++i; }
      continue;
    }
    if (in_str) {
      if (c == '\\' && i + 1u < len) ++i;
      else if (c == '"') in_str = false;
      continue;
    }
    if (in_chr) {
      if (c == '\\' && i + 1u < len) ++i;
      else if (c == '\'') in_chr = false;
      continue;
    }
    if (c == '"') in_str = true;
    else if (c == '\'') in_chr = true;
    else if (c == '/' && i + 1u < len) {
      if (line[i + 1] == '/') break;
      if (line[i + 1] == '*') { in_blk = true; ++i; }
    } else if (c == '{') {
      ++d;
    } else if (c == '}') {
      --d;
      if (d < m) m = d;
    }
  }
  *out_delta = d;
  *out_min = m;
}

bool is_function_sig_line(const char* line, uint32_t code_end) {
  if (code_end == 0u || is_space(line[0])) return false;
  if (line[0] == '#' || line[0] == '{' || line[0] == '}' || line[0] == '/') return false;
  uint32_t trim_s = 0;
  uint32_t trim_l = 0;
  trim_line(line, code_end, &trim_s, &trim_l);
  if (trim_l == 0u || line[trim_s + trim_l - 1] == ';') return false;
  if (slice_starts_with(line + trim_s, trim_l, "typedef ")) return false;
  uint32_t open = code_end;
  uint32_t close = code_end;
  for (uint32_t i = trim_s; i < trim_s + trim_l; ++i) {
    if (line[i] == '(' && open == code_end) open = i;
    if (line[i] == ')') close = i;
  }
  if (open >= close || close >= trim_s + trim_l) return false;
  for (uint32_t i = close + 1; i < trim_s + trim_l; ++i) {
    if (!is_space(line[i]) && line[i] != '{') return false;
  }
  return true;
}

bool is_32bit_return_signature(const char* line, uint32_t code_end) {
  uint32_t trim_s = 0;
  uint32_t trim_l = 0;
  trim_line(line, code_end, &trim_s, &trim_l);
  const char* s = line + trim_s;
  uint32_t open = trim_l;
  for (uint32_t i = 0; i < trim_l; ++i) {
    if (s[i] == '(') { open = i; break; }
  }
  if (open == trim_l) return false;
  // Strip function name before '('.
  uint32_t name_s = open;
  while (name_s > 0u && is_space(s[name_s - 1])) --name_s;
  while (name_s > 0u && is_ident_char(s[name_s - 1])) --name_s;
  uint32_t ret_e = name_s;
  while (ret_e > 0u && is_space(s[ret_e - 1])) --ret_e;
  // Strip leading `static ` / `inline `.
  uint32_t ret_s = 0u;
  while (ret_s < ret_e) {
    const uint32_t rem = ret_e - ret_s;
    if (slice_starts_with(s + ret_s, rem, "static") && rem > 6u && is_space(s[ret_s + 6])) {
      ret_s += 6;
      while (ret_s < ret_e && is_space(s[ret_s])) ++ret_s;
    } else if (slice_starts_with(s + ret_s, rem, "inline") && rem > 6u && is_space(s[ret_s + 6])) {
      ret_s += 6;
      while (ret_s < ret_e && is_space(s[ret_s])) ++ret_s;
    } else {
      break;
    }
  }
  const VarTypeKind rk = classify_scalar_type(s + ret_s, ret_e - ret_s);
  return rk == VarTypeKind::kS32 || rk == VarTypeKind::kU32;
}

bool try_record_signature_params(
    const char* line,
    uint32_t code_end,
    VarTypeTable& var_types,
    bool* out_is_32bit_ret) {
  if (!is_function_sig_line(line, code_end)) return false;
  *out_is_32bit_ret = is_32bit_return_signature(line, code_end);
  uint32_t trim_s = 0;
  uint32_t trim_l = 0;
  trim_line(line, code_end, &trim_s, &trim_l);
  uint32_t open = code_end;
  uint32_t close = code_end;
  for (uint32_t i = trim_s; i < trim_s + trim_l; ++i) {
    if (line[i] == '(' && open == code_end) open = i;
    if (line[i] == ')') close = i;
  }
  var_types.clear();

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

void try_record_local_decls(const char* line, uint32_t code_end, VarTypeTable& var_types) {
  uint32_t trim_s = 0;
  uint32_t trim_l = 0;
  trim_line(line, code_end, &trim_s, &trim_l);
  if (trim_l < 4u || line[trim_s + trim_l - 1] != ';') return;
  const char* s = line + trim_s;
  const uint32_t slen = trim_l - 1;

  uint32_t after_type = 0;
  VarTypeKind kind = VarTypeKind::kUnknown;
  if (!parse_leading_decl_type(s, slen, &after_type, &kind) || kind == VarTypeKind::kUnknown) {
    return;
  }

  uint32_t i = after_type;
  while (i < slen) {
    while (i < slen && is_space(s[i])) ++i;
    bool is_ptr_or_arr = false;
    while (i < slen && s[i] == '*') {
      is_ptr_or_arr = true;
      ++i;
      while (i < slen && is_space(s[i])) ++i;
    }
    const uint32_t id_start = i;
    while (i < slen && is_ident_char(s[i])) ++i;
    const uint32_t id_len = i - id_start;
    uint32_t j = i;
    while (j < slen && is_space(s[j])) ++j;
    if (j < slen && (s[j] == '[' || s[j] == '(')) is_ptr_or_arr = true;

    if (!is_ptr_or_arr && id_len > 0u && is_ident_start(s[id_start])) {
      var_types.record(s + id_start, id_len, kind);
    }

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

// Collects all declared local variable names in a function body [fn_start, fn_end)
// that match REGISTER_LEAK_RE and assigns collision-free replacement names
// (`stack_ptr` for `sp`, `var1`, `var2`, ... for others).
bool text_contains_ident(const char* src, uint32_t start, uint32_t end, const char* name, uint32_t nlen) {
  bool in_str = false;
  bool in_chr = false;
  bool in_blk = false;
  bool in_lcmt = false;
  for (uint32_t i = start; i < end; ++i) {
    const char c = src[i];
    if (in_lcmt) { if (c == '\n') in_lcmt = false; continue; }
    if (in_blk) {
      if (c == '*' && i + 1u < end && src[i + 1] == '/') { in_blk = false; ++i; }
      continue;
    }
    if (in_str) {
      if (c == '\\' && i + 1u < end) { ++i; continue; }
      if (c == '"') in_str = false;
      continue;
    }
    if (in_chr) {
      if (c == '\\' && i + 1u < end) { ++i; continue; }
      if (c == '\'') in_chr = false;
      continue;
    }
    if (c == '"') { in_str = true; continue; }
    if (c == '\'') { in_chr = true; continue; }
    if (c == '/' && i + 1u < end) {
      if (src[i + 1] == '/') { in_lcmt = true; ++i; continue; }
      if (src[i + 1] == '*') { in_blk = true; ++i; continue; }
    }
    if (is_ident_start(c) && (i == start || !is_ident_char(src[i - 1]))) {
      uint32_t j = i;
      while (j < end && is_ident_char(src[j])) ++j;
      if (j - i == nlen && slice_equals_slices(src + i, nlen, name, nlen)) return true;
      i = j - 1u;
    }
  }
  return false;
}

void build_function_reg_rename_table(
    const char* src,
    uint32_t body_start,
    uint32_t body_end,
    RenameTable& renames) {
  renames.clear();
  uint32_t next_var = 1u;
  uint32_t cur = body_start;
  bool in_blk = false;
  while (cur < body_end) {
    uint32_t nl = cur;
    while (nl < body_end && src[nl] != '\n') ++nl;
    const uint32_t line_len = nl - cur;
    const char* line = src + cur;
    cur = (nl < body_end) ? (nl + 1u) : body_end;

    const uint32_t cmt_pos = find_line_comment(line, line_len, in_blk);
    // Update block-comment state across line.
    {
      bool ins = false, inc = false;
      for (uint32_t k = 0; k < cmt_pos; ++k) {
        const char ch = line[k];
        if (in_blk) {
          if (ch == '*' && k + 1u < cmt_pos && line[k + 1] == '/') { in_blk = false; ++k; }
          continue;
        }
        if (ins) { if (ch == '\\' && k + 1u < cmt_pos) ++k; else if (ch == '"') ins = false; continue; }
        if (inc) { if (ch == '\\' && k + 1u < cmt_pos) ++k; else if (ch == '\'') inc = false; continue; }
        if (ch == '"') ins = true;
        else if (ch == '\'') inc = true;
        else if (ch == '/' && k + 1u < cmt_pos && line[k + 1] == '*') { in_blk = true; ++k; }
      }
    }
    if (in_blk) continue;

    uint32_t ts = 0u, tl = 0u;
    trim_line(line, cmt_pos, &ts, &tl);
    if (tl < 4u || line[ts + tl - 1] != ';') continue;
    const char* s = line + ts;
    const uint32_t slen = tl - 1u;

    uint32_t after_type = 0u;
    VarTypeKind sk = VarTypeKind::kUnknown;
    if (!parse_leading_decl_type(s, slen, &after_type, &sk)) continue;

    uint32_t i = after_type;
    while (i < slen) {
      while (i < slen && (is_space(s[i]) || s[i] == '*')) ++i;
      const uint32_t id_s = i;
      while (i < slen && is_ident_char(s[i])) ++i;
      const uint32_t id_l = i - id_s;
      uint32_t j = i;
      while (j < slen && is_space(s[j])) ++j;
      const bool is_fn_proto = (j < slen && s[j] == '(');
      if (!is_fn_proto && id_l > 0u && is_ident_start(s[id_s]) &&
          is_register_leak_name(s + id_s, id_l) &&
          renames.find(s + id_s, id_l) == nullptr) {
        char cand[RenameEntry::kMaxNameLen];
        uint32_t clen = 0u;
        if (slice_equals(s + id_s, id_l, "sp")) {
          const char* base = "stack_ptr";
          clen = cstr_len(base);
          for (uint32_t k = 0; k < clen; ++k) cand[k] = base[k];
          uint32_t suf = 1u;
          while (text_contains_ident(src, body_start, body_end, cand, clen)) {
            clen = cstr_len(base);
            for (uint32_t k = 0; k < clen; ++k) cand[k] = base[k];
            cand[clen++] = '_';
            clen += format_uint_dec(suf++, cand + clen);
          }
        } else {
          while (true) {
            cand[0] = 'v';
            cand[1] = 'a';
            cand[2] = 'r';
            clen = 3u + format_uint_dec(next_var++, cand + 3u);
            if (!text_contains_ident(src, body_start, body_end, cand, clen)) break;
          }
        }
        renames.add(s + id_s, id_l, cand, clen);
      }
      // Advance to next top-level ','
      uint32_t depth = 0u;
      bool ins = false, inc = false;
      while (i < slen) {
        const char ch = s[i];
        if (ins) { if (ch == '\\' && i + 1u < slen) { i += 2; continue; } if (ch == '"') ins = false; }
        else if (inc) { if (ch == '\\' && i + 1u < slen) { i += 2; continue; } if (ch == '\'') inc = false; }
        else if (ch == '"') ins = true;
        else if (ch == '\'') inc = true;
        else if (ch == '(' || ch == '[' || ch == '{') ++depth;
        else if ((ch == ')' || ch == ']' || ch == '}') && depth > 0u) --depth;
        else if (ch == ',' && depth == 0u) { ++i; break; }
        ++i;
      }
    }
  }
}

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

bool is_small_nonneg_decimal_for_type(const char* s, uint32_t len, VarTypeKind kind) {
  if (len == 0u || len > 10u) return false;
  uint64_t val = 0u;
  if (len >= 3u && s[0] == '0' && (s[1] == 'x' || s[1] == 'X')) {
    for (uint32_t i = 2u; i < len; ++i) {
      const char c = s[i];
      uint64_t d = 0u;
      if (c >= '0' && c <= '9') d = static_cast<uint64_t>(c - '0');
      else if (c >= 'a' && c <= 'f') d = static_cast<uint64_t>(10 + (c - 'a'));
      else if (c >= 'A' && c <= 'F') d = static_cast<uint64_t>(10 + (c - 'A'));
      else return false;
      val = (val << 4u) | d;
    }
  } else {
    for (uint32_t i = 0u; i < len; ++i) {
      if (!is_digit(s[i])) return false;
      val = val * 10u + static_cast<uint64_t>(s[i] - '0');
    }
  }
  switch (kind) {
    case VarTypeKind::kU8: return val <= 255u;
    case VarTypeKind::kS8: return val <= 127u;
    case VarTypeKind::kU16: return val <= 65535u;
    case VarTypeKind::kS16: return val <= 32767u;
    case VarTypeKind::kU32:
    case VarTypeKind::kS32:
    case VarTypeKind::kU64:
    case VarTypeKind::kS64:
      return val <= 2147483647u;
    default:
      return false;
  }
}

struct OutWriter {
  char* dst;
  uint32_t cap;  // max payload bytes (excluding trailing NUL)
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
    if (n <= cap && pos <= cap - n) {
      for (uint32_t i = 0; i < n; ++i) dst[pos + i] = s[i];
      pos += n;
    } else {
      overflow = true;
    }
  }

  inline void write_cstr(const char* s) { write(s, cstr_len(s)); }
};

// Negates a simple comparison condition cleanly (`a == b` -> `a != b`, etc.),
// or wraps in `!(<cond>)` when compound.
void write_negated_cond(const char* cond, uint32_t len, OutWriter& out) {
  uint32_t s = 0u;
  uint32_t e = len;
  while (s < e && is_space(cond[s])) ++s;
  while (e > s && is_space(cond[e - 1])) --e;
  // Unwrap `!(inner)` -> `inner`
  if (e - s >= 3u && cond[s] == '!' && cond[s + 1] == '(' &&
      find_matching_paren(cond, e, s + 1u) == e - 1u) {
    out.write(cond + s + 2u, (e - s) - 3u);
    return;
  }
  // Look for a single top-level relational/equality operator without `&&`/`||`/`?`
  uint32_t depth = 0u;
  uint32_t op_pos = e;
  uint32_t op_len = 0u;
  const char* inv_op = nullptr;
  bool has_logic = false;
  for (uint32_t i = s; i < e; ++i) {
    const char c = cond[i];
    if (c == '(' || c == '[') { ++depth; continue; }
    if ((c == ')' || c == ']') && depth > 0u) { --depth; continue; }
    if (depth != 0u) continue;
    if ((c == '&' && i + 1u < e && cond[i + 1] == '&') ||
        (c == '|' && i + 1u < e && cond[i + 1] == '|') ||
        c == '?') {
      has_logic = true;
      break;
    }
    if (op_pos == e) {
      if (c == '=' && i + 1u < e && cond[i + 1] == '=') { op_pos = i; op_len = 2u; inv_op = "!="; ++i; }
      else if (c == '!' && i + 1u < e && cond[i + 1] == '=') { op_pos = i; op_len = 2u; inv_op = "=="; ++i; }
      else if (c == '<' && i + 1u < e && cond[i + 1] == '=') { op_pos = i; op_len = 2u; inv_op = ">"; ++i; }
      else if (c == '>' && i + 1u < e && cond[i + 1] == '=') { op_pos = i; op_len = 2u; inv_op = "<"; ++i; }
      else if (c == '<' && (i + 1u >= e || cond[i + 1] != '<')) { op_pos = i; op_len = 1u; inv_op = ">="; }
      else if (c == '>' && (i + 1u >= e || cond[i + 1] != '>') && (i == s || cond[i - 1] != '-')) {
        op_pos = i; op_len = 1u; inv_op = "<=";
      }
    }
  }
  if (!has_logic && op_pos < e && inv_op != nullptr) {
    out.write(cond + s, op_pos - s);
    out.write_cstr(inv_op);
    out.write(cond + op_pos + op_len, e - (op_pos + op_len));
    return;
  }
  out.write_cstr("!(");
  out.write(cond + s, e - s);
  out.put(')');
}

// Rewrites sign-bit extraction comparisons ONLY when the variable is proven
// signed (`kS32` for `>> 31`, `kS64` for `>> 63`) so C11 & Differential equivalence is 100% preserved.
uint32_t try_rewrite_sign_bit_idiom(
    const char* line,
    uint32_t len,
    uint32_t pos,
    bool allow_outer_wrap,
    const VarTypeTable& var_types,
    const RenameTable& renames,
    OutWriter& out) {
  if (pos >= len || line[pos] != '(') return 0;

  auto match_core = [&](uint32_t start,
                        uint32_t* out_id_s,
                        uint32_t* out_id_l,
                        bool* out_is_eq,
                        bool* out_is_64) -> uint32_t {
    uint32_t i = start;
    if (i >= len || line[i] != '(') return 0;
    ++i;
    while (i < len && is_space(line[i])) ++i;
    if (i >= len || line[i] != '(') return 0;
    ++i;
    while (i < len && is_space(line[i])) ++i;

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
    const bool is_31 = slice_equals(line + sh_s, sh_l, "31");
    const bool is_63 = slice_equals(line + sh_s, sh_l, "63");
    if (!is_31 && !is_63) return 0;

    // Differential safety: only rewrite to `x < 0` when `x` is a matching signed type.
    const VarTypeKind vk = var_types.lookup(line + id_s, id_l);
    if (is_31 && vk != VarTypeKind::kS32) return 0;
    if (is_63 && vk != VarTypeKind::kS64) return 0;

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
    if (i + 2u <= len && line[i] == '!' && line[i + 1] == '=') is_eq = false;
    else if (i + 2u <= len && line[i] == '=' && line[i + 1] == '=') is_eq = true;
    else return 0;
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
    *out_is_64 = is_63;
    return i;
  };

  uint32_t id_s = 0, id_l = 0;
  bool is_eq = false, is_64 = false;
  auto emit_id = [&](uint32_t s, uint32_t l) {
    const RenameEntry* re = renames.find(line + s, l);
    if (re) out.write(re->to, re->to_len);
    else out.write(line + s, l);
  };

  uint32_t end = match_core(pos, &id_s, &id_l, &is_eq, &is_64);
  if (end > 0u) {
    emit_id(id_s, id_l);
    out.write_cstr(is_eq ? " >= 0" : " < 0");
    return end;
  }
  if (allow_outer_wrap) {
    uint32_t inner = pos + 1;
    while (inner < len && is_space(line[inner])) ++inner;
    end = match_core(inner, &id_s, &id_l, &is_eq, &is_64);
    if (end > 0u) {
      uint32_t j = end;
      while (j < len && is_space(line[j])) ++j;
      if (j < len && line[j] == ')') {
        emit_id(id_s, id_l);
        out.write_cstr(is_eq ? " >= 0" : " < 0");
        return j + 1;
      }
    }
  }
  return 0;
}

// Checks if the comparison partner of [tok_start, tok_end) is a signed 32-bit variable,
// so `v == 0xFFFFFFFFu` -> `v == -1` is 100% semantically equivalent in C11.
bool is_signed32_cmp_context(
    const char* line,
    uint32_t code_end,
    uint32_t tok_start,
    uint32_t tok_end,
    const VarTypeTable& var_types) {
  uint32_t p = tok_start;
  while (p > 0u && is_space(line[p - 1])) --p;
  if (p >= 2u && line[p - 1] == '=' && (line[p - 2] == '=' || line[p - 2] == '!')) {
    uint32_t id_e = p - 2u;
    while (id_e > 0u && is_space(line[id_e - 1])) --id_e;
    uint32_t id_s = id_e;
    while (id_s > 0u && is_ident_char(line[id_s - 1])) --id_s;
    if (id_s < id_e && var_types.lookup(line + id_s, id_e - id_s) == VarTypeKind::kS32) return true;
  }
  uint32_t q = tok_end;
  while (q < code_end && is_space(line[q])) ++q;
  if (q + 2u <= code_end && (line[q] == '=' || line[q] == '!') && line[q + 1] == '=') {
    uint32_t id_s = q + 2u;
    while (id_s < code_end && is_space(line[id_s])) ++id_s;
    uint32_t id_e = id_s;
    while (id_e < code_end && is_ident_char(line[id_e])) ++id_e;
    if (id_s < id_e && var_types.lookup(line + id_s, id_e - id_s) == VarTypeKind::kS32) return true;
  }
  return false;
}

uint32_t try_rewrite_if_zero_cmp(
    const char* line,
    uint32_t len,
    uint32_t open_paren,
    const RenameTable& renames,
    OutWriter& out) {
  if (open_paren >= len || line[open_paren] != '(') return 0;
  uint32_t close_paren = 0;
  for (uint32_t k = open_paren + 1; k < len; ++k) {
    if (line[k] == '(') return 0;
    if (line[k] == ')') { close_paren = k; break; }
  }
  if (close_paren == 0u) return 0;

  const uint32_t inner_start = open_paren + 1;
  const uint32_t inner_end = close_paren;
  uint32_t a = inner_start;
  uint32_t b = inner_end;
  while (a < b && is_space(line[a])) ++a;
  while (b > a && is_space(line[b - 1])) --b;
  if (a >= b || !is_ident_start(line[a])) return 0;

  const bool has_pad = (a > inner_start && b < inner_end);
  const uint32_t id_start = a;
  while (a < b && is_ident_char(line[a])) ++a;
  const uint32_t id_len = a - id_start;
  if (id_len == 0u) return 0;

  while (a < b && is_space(line[a])) ++a;
  if (a + 2u > b) return 0;
  bool is_eq = false;
  if (line[a] == '=' && line[a + 1] == '=') is_eq = true;
  else if (line[a] == '!' && line[a + 1] == '=') is_eq = false;
  else return 0;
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
  const RenameEntry* re = renames.find(line + id_start, id_len);
  if (re) out.write(re->to, re->to_len);
  else out.write(line + id_start, id_len);
  if (has_pad) out.put(' ');
  out.put(')');
  return close_paren + 1;
}

// Parses a simple assignment `<lhs> = <rhs>;` on a trimmed line.
bool parse_simple_assign(
    const char* line,
    uint32_t code_end,
    uint32_t* out_lhs_s,
    uint32_t* out_lhs_l,
    uint32_t* out_rhs_s,
    uint32_t* out_rhs_e) {
  uint32_t s = 0, l = 0;
  trim_line(line, code_end, &s, &l);
  if (l < 4u || line[s + l - 1] != ';') return false;
  const uint32_t end = s + l - 1;
  uint32_t i = s;
  if (!is_ident_start(line[i])) return false;
  const uint32_t id_s = i;
  while (i < end && is_ident_char(line[i])) ++i;
  const uint32_t id_l = i - id_s;
  while (i < end && is_space(line[i])) ++i;
  if (i >= end || line[i] != '=' || (i + 1u < end && line[i + 1] == '=')) return false;
  ++i;
  while (i < end && is_space(line[i])) ++i;
  if (i >= end) return false;
  *out_lhs_s = id_s;
  *out_lhs_l = id_l;
  *out_rhs_s = i;
  *out_rhs_e = end;
  return true;
}

// Returns true if RHS expression [s, e) is pure (no calls, no derefs, no ++/--/=, no volatile effects).
bool is_pure_rhs(const char* line, uint32_t s, uint32_t e) {
  bool in_str = false, in_chr = false;
  for (uint32_t i = s; i < e; ++i) {
    const char c = line[i];
    if (in_str) { if (c == '\\' && i + 1u < e) ++i; else if (c == '"') in_str = false; continue; }
    if (in_chr) { if (c == '\\' && i + 1u < e) ++i; else if (c == '\'') in_chr = false; continue; }
    if (c == '"') { in_str = true; continue; }
    if (c == '\'') { in_chr = true; continue; }
    if (c == '*' || c == '[' || c == '/' || c == '%') return false;  // avoid deref/div-by-zero traps
    if (c == '=' && (i + 1u >= e || line[i + 1] != '=') && (i == s || (line[i - 1] != '!' && line[i - 1] != '<' && line[i - 1] != '>' && line[i - 1] != '='))) {
      return false;
    }
    if ((c == '+' && i + 1u < e && line[i + 1] == '+') ||
        (c == '-' && i + 1u < e && line[i + 1] == '-')) {
      return false;
    }
    // Reject function calls: `ident(`
    if (c == '(' && i > s) {
      uint32_t p = i;
      while (p > s && is_space(line[p - 1])) --p;
      if (p > s && is_ident_char(line[p - 1])) {
        uint32_t q = p;
        while (q > s && is_ident_char(line[q - 1])) --q;
        if (is_ident_start(line[q]) && !slice_equals(line + q, p - q, "sizeof")) {
          return false;
        }
      }
    }
  }
  return true;
}

bool is_self_assignment_line(const char* line, uint32_t code_end) {
  uint32_t ls = 0, ll = 0, rs = 0, re = 0;
  if (!parse_simple_assign(line, code_end, &ls, &ll, &rs, &re)) return false;
  while (re > rs && is_space(line[re - 1])) --re;
  return slice_equals_slices(line + ls, ll, line + rs, re - rs);
}

// Checks whether the preceding emitted text ends with a pointer cast `(T *)`
// (so stripping an immediately following `(uintptr_t)` keeps valid C11).
bool out_ends_with_ptr_cast(const OutWriter& out) {
  uint32_t p = out.pos;
  while (p > 0u && is_space(out.dst[p - 1])) --p;
  if (p < 4u || out.dst[p - 1] != ')') return false;
  uint32_t q = p - 1u;
  while (q > 0u && is_space(out.dst[q - 1])) --q;
  return q > 0u && out.dst[q - 1] == '*';
}

// Rewrites a single line (renaming register locals, eliding C11-safe redundant casts,
// cleaning literals/idioms, stripping redundant register comments).
void polish_line(
    const char* line,
    uint32_t raw_len,
    VarTypeTable& var_types,
    const RenameTable& renames,
    bool is_32bit_ret,
    bool& in_block_comment,
    OutWriter& out) {
  uint32_t len = raw_len;
  while (len > 0u && line[len - 1] == '\r') --len;

  const uint32_t cmt_pos = find_line_comment(line, len, in_block_comment);
  uint32_t code_end = cmt_pos;
  bool keep_comment = (cmt_pos < len);
  if (cmt_pos < len) {
    if (is_redundant_reg_comment(line + cmt_pos + 2, len - (cmt_pos + 2))) {
      keep_comment = false;
      while (code_end > 0u && is_space(line[code_end - 1])) --code_end;
      len = code_end;
    }
  }

  if (!in_block_comment) {
    if (is_function_sig_line(line, code_end)) {
      // Never rewrite function signatures.
      out.write(line, code_end);
      if (keep_comment && cmt_pos < len) out.write(line + cmt_pos, len - cmt_pos);
      return;
    }
    try_record_local_decls(line, code_end, var_types);
  }

  uint32_t trim_s = 0, trim_l = 0;
  trim_line(line, code_end, &trim_s, &trim_l);
  const bool is_return_line =
      !in_block_comment &&
      (slice_starts_with(line + trim_s, trim_l, "return ") ||
       slice_starts_with(line + trim_s, trim_l, "return("));

  uint32_t assign_lhs_s = 0, assign_lhs_l = 0, assign_rhs_start = code_end, assign_rhs_e = code_end;
  VarTypeKind assign_lhs_kind = VarTypeKind::kUnknown;
  if (!in_block_comment &&
      parse_simple_assign(line, code_end, &assign_lhs_s, &assign_lhs_l, &assign_rhs_start, &assign_rhs_e)) {
    assign_lhs_kind = var_types.lookup(line + assign_lhs_s, assign_lhs_l);
  }

  bool in_str = false;
  bool in_chr = false;
  bool in_blk = in_block_comment;

  uint32_t last_ident_start = 0;
  uint32_t last_ident_len = 0;
  bool prev_was_ident = false;

  uint32_t skip_close_paren_idx = code_end;

  uint32_t i = 0;
  while (i < code_end) {
    const char c = line[i];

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
      if (c == '\\' && i + 1u < code_end) { out.put(line[i + 1]); i += 2; }
      else { if (c == '"') in_str = false; ++i; }
      continue;
    }
    if (in_chr) {
      out.put(c);
      if (c == '\\' && i + 1u < code_end) { out.put(line[i + 1]); i += 2; }
      else { if (c == '\'') in_chr = false; ++i; }
      continue;
    }

    if (c == '"') { in_str = true; prev_was_ident = false; out.put(c); ++i; continue; }
    if (c == '\'') { in_chr = true; prev_was_ident = false; out.put(c); ++i; continue; }
    if (c == '/' && i + 1u < code_end && line[i + 1] == '*') {
      in_blk = true;
      out.put('/');
      out.put('*');
      i += 2;
      continue;
    }

    if (i == skip_close_paren_idx && c == ')') {
      skip_close_paren_idx = code_end;
      prev_was_ident = false;
      ++i;
      continue;
    }

    // 1. Simplify `if ( v != 0 )` -> `if ( v )` and `if ( v == 0 )` -> `if ( !v )`.
    if (c == '(' && prev_was_ident && slice_equals(line + last_ident_start, last_ident_len, "if")) {
      const uint32_t next_i = try_rewrite_if_zero_cmp(line, code_end, i, renames, out);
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

      // 2. Signed-only sign-bit idiom cleanup.
      if (!prev_is_ctrl_kw && !prev_is_sizeof) {
        const uint32_t end_sb =
            try_rewrite_sign_bit_idiom(line, code_end, i, true, var_types, renames, out);
        if (end_sb > 0u) {
          prev_was_ident = false;
          i = end_sb;
          continue;
        }
      }

      if (!prev_is_sizeof) {
        // 3. C11-safe `(uintptr_t)` elision:
        //    Safe when immediately after a pointer cast `(T *)` (e.g. `*(uint32_t *)(uintptr_t)v`,
        //    `free((void *)(uintptr_t)v)`) AND not directly before `&` (address-of pointer scaling),
        //    OR when directly before a known `uint64`/`uint64_t` integer variable.
        const uint32_t end_uptr = match_paren_cast(line, code_end, i, "uintptr_t");
        if (end_uptr > 0u) {
          uint32_t next_i = end_uptr;
          while (next_i < code_end && is_space(line[next_i])) ++next_i;
          bool safe_uptr = false;
          if (out_ends_with_ptr_cast(out) && next_i < code_end && line[next_i] != '&') {
            safe_uptr = true;
          } else if (next_i < code_end && is_ident_start(line[next_i])) {
            uint32_t id_e = next_i;
            while (id_e < code_end && is_ident_char(line[id_e])) ++id_e;
            const VarTypeKind vk = var_types.lookup(line + next_i, id_e - next_i);
            if (vk == VarTypeKind::kU64) safe_uptr = true;
          } else if (next_i < code_end && line[next_i] == '(') {
            // Chained `(uintptr_t)(uintptr_t)` or `(uintptr_t)(v)` where `v` is u64
            if (match_paren_cast(line, code_end, next_i, "uintptr_t") > 0u) {
              safe_uptr = true;
            } else {
              uint32_t ins = next_i + 1u;
              while (ins < code_end && is_space(line[ins])) ++ins;
              if (ins < code_end && is_ident_start(line[ins])) {
                uint32_t ine = ins;
                while (ine < code_end && is_ident_char(line[ine])) ++ine;
                uint32_t cl = ine;
                while (cl < code_end && is_space(line[cl])) ++cl;
                if (cl < code_end && line[cl] == ')' &&
                    var_types.lookup(line + ins, ine - ins) == VarTypeKind::kU64) {
                  safe_uptr = true;
                }
              }
            }
          }
          if (safe_uptr) {
            if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1]) &&
                next_i < code_end && is_ident_char(line[next_i])) {
              out.put(' ');
            }
            i = next_i;
            continue;
          }
        }

        // 4. Elide `(const char *)"..."` / `(char *)"..."` -> `"..."`.
        const uint32_t quote_pos = match_cstr_literal_cast(line, code_end, i);
        if (quote_pos > 0u) {
          if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1])) out.put(' ');
          i = quote_pos;
          continue;
        }

        // 5. Redundant scalar integer casts (C11 & Differential safe):
        VarTypeKind cast_kind = VarTypeKind::kUnknown;
        const uint32_t after_cast = match_scalar_cast(line, code_end, i, &cast_kind);
        if (after_cast > 0u) {
          // (a) Top-level same-type assignment RHS cast: `v = (T)(expr);` -> `v = expr;`
          if (i == assign_rhs_start && assign_lhs_kind == cast_kind && skip_close_paren_idx == code_end) {
            uint32_t r = after_cast;
            while (r < code_end && is_space(line[r])) ++r;
            if (r < code_end && line[r] == '(') {
              const uint32_t match_cl = find_matching_paren(line, code_end, r);
              if (match_cl < code_end) {
                uint32_t tail = match_cl + 1u;
                while (tail < code_end && is_space(line[tail])) ++tail;
                if (tail < code_end && line[tail] == ';') {
                  skip_close_paren_idx = match_cl;
                  i = r + 1u;
                  continue;
                }
              }
            }
          }

          uint32_t op_s = after_cast;
          while (op_s < code_end && is_space(line[op_s])) ++op_s;

          // (b) Same-type variable cast: `(T)v` or `(T)(v)`
          if (var_types.count > 0u) {
            if (op_s < code_end && is_ident_start(line[op_s])) {
              uint32_t id_e = op_s;
              while (id_e < code_end && is_ident_char(line[id_e])) ++id_e;
              uint32_t aft = id_e;
              while (aft < code_end && is_space(line[aft])) ++aft;
              const bool has_postfix =
                  (aft < code_end) &&
                  (line[aft] == '(' || line[aft] == '[' || line[aft] == '.' ||
                   (line[aft] == '-' && aft + 1u < code_end && line[aft + 1] == '>'));
              if (!has_postfix && var_types.lookup(line + op_s, id_e - op_s) == cast_kind) {
                if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1])) out.put(' ');
                i = op_s;
                continue;
              }
            }
            if (op_s < code_end && line[op_s] == '(') {
              uint32_t inner_s = op_s + 1u;
              while (inner_s < code_end && is_space(line[inner_s])) ++inner_s;
              if (inner_s < code_end && is_ident_start(line[inner_s])) {
                uint32_t inner_e = inner_s;
                while (inner_e < code_end && is_ident_char(line[inner_e])) ++inner_e;
                uint32_t cl = inner_e;
                while (cl < code_end && is_space(line[cl])) ++cl;
                if (cl < code_end && line[cl] == ')') {
                  uint32_t aft = cl + 1u;
                  while (aft < code_end && is_space(line[aft])) ++aft;
                  const bool has_postfix =
                      (aft < code_end) &&
                      (line[aft] == '(' || line[aft] == '[' || line[aft] == '.' ||
                       (line[aft] == '-' && aft + 1u < code_end && line[aft + 1] == '>'));
                  if (!has_postfix && var_types.lookup(line + inner_s, inner_e - inner_s) == cast_kind) {
                    if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1])) out.put(' ');
                    const RenameEntry* re = renames.find(line + inner_s, inner_e - inner_s);
                    if (re) out.write(re->to, re->to_len);
                    else out.write(line + inner_s, inner_e - inner_s);
                    last_ident_start = inner_s;
                    last_ident_len = inner_e - inner_s;
                    prev_was_ident = true;
                    i = cl + 1u;
                    continue;
                  }
                }
              }
            }
          }

          // (c) Redundant integer cast on small non-negative decimal literal: `(uint32_t)42` -> `42`
          if (op_s < code_end && is_digit(line[op_s])) {
            uint32_t lit_e = op_s;
            while (lit_e < code_end && is_ident_char(line[lit_e])) ++lit_e;
            if (is_small_nonneg_decimal_for_type(line + op_s, lit_e - op_s, cast_kind)) {
              uint32_t aft = lit_e;
              while (aft < code_end && is_space(line[aft])) ++aft;
              const bool risky_op =
                  (aft < code_end) &&
                  (line[aft] == '*' ||
                   (line[aft] == '<' && aft + 1u < code_end && line[aft + 1] == '<') ||
                   (line[aft] == '>' && aft + 1u < code_end && line[aft + 1] == '>'));
              if (!risky_op) {
                if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1])) out.put(' ');
                i = op_s;
                continue;
              }
            }
          }
        }
      }

      prev_was_ident = false;
      out.put('(');
      ++i;
      continue;
    }

    if (c == ')') {
      prev_was_ident = false;
      out.put(')');
      ++i;
      continue;
    }

    // 6. Clean `~0ULL` / `~0UL` in `return` -> `-1` (all-ones 64-bit is identical to -1).
    if (is_return_line && c == '~') {
      uint32_t j = i + 1;
      while (j < code_end && is_space(line[j])) ++j;
      const uint32_t lit_start = j;
      while (j < code_end && is_ident_char(line[j])) ++j;
      const uint32_t lit_len = j - lit_start;
      if (slice_equals_ci(line + lit_start, lit_len, "0ULL") ||
          slice_equals_ci(line + lit_start, lit_len, "0UL")) {
        out.write_cstr("-1");
        prev_was_ident = false;
        i = j;
        continue;
      }
    }

    // 7. Clean integer literals (never touch hex digits inside `0x...`).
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
        // Keep `1ULL << k` intact to preserve 64-bit shift width in C11.
        uint32_t aft = j;
        while (aft < code_end && is_space(line[aft])) ++aft;
        if (!(aft + 1u < code_end && line[aft] == '<' && line[aft + 1] == '<')) {
          out.put('1');
          prev_was_ident = false;
          i = j;
          continue;
        }
      }
      if (tok_len >= 10u && line[i] == '0' && (line[i + 1] == 'x' || line[i + 1] == 'X')) {
        const bool is_all64 =
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFFFFFFFFF") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFFFFFFFFFu") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFFFFFFFFFull");
        const bool is_all32 =
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFF") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFu") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFul") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFull") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFll");
        const bool is_neg2_32 =
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFE") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFEu") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFEul") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFEull");
        if (is_all64 && is_return_line) {
          out.write_cstr("-1");
          prev_was_ident = false;
          i = j;
          continue;
        }
        if (is_all32 && ((is_return_line && is_32bit_ret) ||
                         is_signed32_cmp_context(line, code_end, i, j, var_types))) {
          out.write_cstr("-1");
          prev_was_ident = false;
          i = j;
          continue;
        }
        if (is_neg2_32 && ((is_return_line && is_32bit_ret) ||
                           is_signed32_cmp_context(line, code_end, i, j, var_types))) {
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

    // 8. Identifiers — apply safe local register-leak renaming (never member access or calls).
    if (is_ident_start(c)) {
      const uint32_t id_start = i;
      while (i < code_end && is_ident_char(line[i])) ++i;
      const uint32_t id_len = i - id_start;
      // Check if preceded by `.` or `->` (struct field) or followed by `(` (function call).
      uint32_t p = id_start;
      while (p > 0u && is_space(line[p - 1])) --p;
      const bool is_member =
          (p > 0u && line[p - 1] == '.') ||
          (p >= 2u && line[p - 2] == '-' && line[p - 1] == '>');
      uint32_t q = i;
      while (q < code_end && is_space(line[q])) ++q;
      const bool is_call = (q < code_end && line[q] == '(' && !is_non_call_keyword(line + id_start, id_len));

      const RenameEntry* re = (!is_member && !is_call) ? renames.find(line + id_start, id_len) : nullptr;
      if (re) {
        out.write(re->to, re->to_len);
      } else {
        out.write(line + id_start, id_len);
      }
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

  in_block_comment = in_blk;
  if (keep_comment && cmt_pos < len) {
    out.write(line + cmt_pos, len - cmt_pos);
  }
}

// ============================================================================
// Structured Control-Flow Pass (goto -> do-while / if / if-else)
// Operates on a bounded line-index table stored in static BSS (zero heap, tiny stack).
// ============================================================================

struct LineSlice {
  uint32_t start;
  uint32_t len;
};

static constexpr uint32_t kMaxStructLines = 4096u;
static LineSlice g_lines[kMaxStructLines];
// Scratch buffer for structured-CFG rewriting (256 KiB BSS, same budget as engine_runtime).
static constexpr uint32_t kStructScratchCap = 262144u;
static char g_struct_buf[kStructScratchCap];

uint32_t split_lines(const char* src, uint32_t src_len, LineSlice* out_lines, uint32_t max_lines) {
  uint32_t count = 0u;
  uint32_t cur = 0u;
  while (cur < src_len) {
    if (count >= max_lines) return max_lines + 1u;  // signal overflow
    uint32_t nl = cur;
    while (nl < src_len && src[nl] != '\n') ++nl;
    out_lines[count++] = {cur, nl - cur};
    cur = (nl < src_len) ? (nl + 1u) : src_len;
  }
  return count;
}

void collect_goto_refs_from_lines(
    const char* src,
    const LineSlice* lines,
    uint32_t nlines,
    GotoLabelTable& table) {
  table.clear();
  bool in_blk = false;
  for (uint32_t idx = 0u; idx < nlines; ++idx) {
    const char* line = src + lines[idx].start;
    const uint32_t len = lines[idx].len;
    bool in_str = false, in_chr = false;
    for (uint32_t i = 0u; i < len; ++i) {
      const char c = line[i];
      if (in_blk) {
        if (c == '*' && i + 1u < len && line[i + 1] == '/') { in_blk = false; ++i; }
        continue;
      }
      if (in_str) { if (c == '\\' && i + 1u < len) ++i; else if (c == '"') in_str = false; continue; }
      if (in_chr) { if (c == '\\' && i + 1u < len) ++i; else if (c == '\'') in_chr = false; continue; }
      if (c == '"') { in_str = true; continue; }
      if (c == '\'') { in_chr = true; continue; }
      if (c == '/' && i + 1u < len) {
        if (line[i + 1] == '/') break;
        if (line[i + 1] == '*') { in_blk = true; ++i; continue; }
      }
      if (c == 'g' && (i == 0u || !is_ident_char(line[i - 1])) &&
          i + 4u < len && line[i + 1] == 'o' && line[i + 2] == 't' && line[i + 3] == 'o' &&
          is_space(line[i + 4])) {
        uint32_t j = i + 4u;
        while (j < len && is_space(line[j])) ++j;
        if (j < len && is_ident_start(line[j])) {
          const uint32_t ls = j;
          while (j < len && is_ident_char(line[j])) ++j;
          const uint32_t ll = j - ls;
          uint32_t k = j;
          while (k < len && is_space(line[k])) ++k;
          if (k < len && line[k] == ';') {
            table.add_ref(line + ls, ll);
            i = k;
          }
        }
      }
    }
  }
}

// Matches `if (cond) goto L;` spanning 1, 2 (braceless), or 3 (braced) lines starting at `idx`.
// Returns number of lines consumed (1, 2, or 3), or 0 if not matched.
uint32_t match_if_goto_at(
    const char* src,
    const LineSlice* lines,
    uint32_t nlines,
    uint32_t idx,
    const char** out_cond,
    uint32_t* out_cond_len,
    const char** out_lbl,
    uint32_t* out_lbl_len,
    uint32_t* out_indent) {
  const char* line = src + lines[idx].start;
  const uint32_t len = lines[idx].len;
  uint32_t ts = 0, tl = 0;
  trim_line(line, len, &ts, &tl);
  if (tl == 0u) return 0u;
  if (parse_if_goto_single(line + ts, tl, out_cond, out_cond_len, out_lbl, out_lbl_len)) {
    *out_indent = ts;
    return 1u;
  }
  bool has_brace = false;
  if (!parse_if_head(line + ts, tl, out_cond, out_cond_len, &has_brace)) return 0u;
  if (!has_brace && idx + 1u < nlines) {
    uint32_t ts1 = 0, tl1 = 0;
    trim_line(src + lines[idx + 1u].start, lines[idx + 1u].len, &ts1, &tl1);
    if (parse_goto_stmt(src + lines[idx + 1u].start + ts1, tl1, out_lbl, out_lbl_len)) {
      *out_indent = ts;
      return 2u;
    }
  }
  if (has_brace && idx + 2u < nlines) {
    uint32_t ts1 = 0, tl1 = 0, ts2 = 0, tl2 = 0;
    trim_line(src + lines[idx + 1u].start, lines[idx + 1u].len, &ts1, &tl1);
    trim_line(src + lines[idx + 2u].start, lines[idx + 2u].len, &ts2, &tl2);
    if (parse_goto_stmt(src + lines[idx + 1u].start + ts1, tl1, out_lbl, out_lbl_len) &&
        slice_equals(src + lines[idx + 2u].start + ts2, tl2, "}")) {
      *out_indent = ts;
      return 3u;
    }
  }
  return 0u;
}

// Verifies a slice of lines [from, to) is a safe structured body:
//  - balanced braces (never dips below 0, ends at 0)
//  - no internal label definitions (`loc_X:`, `case`, `default`)
//  - optionally no local variable declarations (when moving into a new `{ ... }` scope)
bool is_safe_structured_body(
    const char* src,
    const LineSlice* lines,
    uint32_t from,
    uint32_t to,
    bool forbid_decls) {
  if (from >= to) return false;
  int32_t bal = 0;
  for (uint32_t k = from; k < to; ++k) {
    const char* line = src + lines[k].start;
    const uint32_t len = lines[k].len;
    uint32_t ts = 0, tl = 0;
    trim_line(line, len, &ts, &tl);
    if (tl == 0u) continue;
    const char* tr = line + ts;
    const char* ln = nullptr;
    uint32_t ll = 0u;
    if (is_standalone_label_line(tr, tl, &ln, &ll)) return false;
    if (slice_starts_with(tr, tl, "case ") || slice_starts_with(tr, tl, "default:")) return false;
    if (forbid_decls && bal == 0 && tr[tl - 1] == ';') {
      uint32_t after = 0u;
      VarTypeKind sk = VarTypeKind::kUnknown;
      if (parse_leading_decl_type(tr, tl - 1u, &after, &sk)) return false;
    }
    int32_t d = 0, m = 0;
    scan_brace_delta(line, len, &d, &m);
    if (bal + m < 0) return false;
    bal += d;
  }
  return bal == 0;
}

inline void emit_indent(OutWriter& out, uint32_t spaces) {
  for (uint32_t s = 0u; s < spaces; ++s) out.put(' ');
}

inline void emit_indented_body(
    const char* src,
    const LineSlice* lines,
    uint32_t from,
    uint32_t to,
    uint32_t extra_spaces,
    OutWriter& out) {
  for (uint32_t k = from; k < to; ++k) {
    const char* line = src + lines[k].start;
    const uint32_t len = lines[k].len;
    uint32_t ts = 0, tl = 0;
    trim_line(line, len, &ts, &tl);
    if (tl > 0u) emit_indent(out, extra_spaces);
    out.write(line, len);
    out.put('\n');
  }
}

// Single pass of structured CFG rewriting (`src` -> `out_buf`).
// Returns true if any transformation occurred (and sets *out_len).
bool structure_cfg_one_pass(
    const char* src,
    uint32_t src_len,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  const uint32_t nlines = split_lines(src, src_len, g_lines, kMaxStructLines);
  if (nlines == 0u || nlines > kMaxStructLines) return false;

  GotoLabelTable refs;
  collect_goto_refs_from_lines(src, g_lines, nlines, refs);
  if (refs.saturated) return false;

  OutWriter out{out_buf, out_cap > 0u ? (out_cap - 1u) : 0u, 0u, false};
  bool changed = false;

  uint32_t i = 0u;
  while (i < nlines) {
    const char* line = src + g_lines[i].start;
    const uint32_t len = g_lines[i].len;
    uint32_t ts = 0, tl = 0;
    trim_line(line, len, &ts, &tl);
    const char* tr = line + ts;

    // Pattern 1: Backward jump `loc_X: <body> if (cond) goto loc_X;` -> `do { <body> } while (cond);`
    const char* lbl = nullptr;
    uint32_t lbl_len = 0u;
    if (is_standalone_label_line(tr, tl, &lbl, &lbl_len)) {
      const uint32_t rcnt = refs.ref_count(lbl, lbl_len);
      if (rcnt == 0u) {
        // Unused label — drop it directly.
        changed = true;
        ++i;
        continue;
      }
      // Search forward (bounded window of 128 lines for O(N) guaranteed latency) for `if (cond) goto lbl;`.
      const uint32_t max_j = (i + 128u < nlines) ? (i + 128u) : nlines;
      uint32_t found_j = nlines;
      uint32_t found_span = 0u;
      const char* f_cond = nullptr;
      uint32_t f_cond_len = 0u;
      uint32_t f_ind = 4u;
      for (uint32_t j = i + 1u; j < max_j; ++j) {
        const char* c_ptr = nullptr;
        uint32_t c_len = 0u;
        const char* g_lbl = nullptr;
        uint32_t g_len = 0u;
        uint32_t g_ind = 0u;
        const uint32_t span = match_if_goto_at(src, g_lines, nlines, j, &c_ptr, &c_len, &g_lbl, &g_len, &g_ind);
        if (span > 0u && slice_equals_slices(g_lbl, g_len, lbl, lbl_len)) {
          if (is_safe_structured_body(src, g_lines, i + 1u, j, true)) {
            found_j = j;
            found_span = span;
            f_cond = c_ptr;
            f_cond_len = c_len;
            f_ind = g_ind;
          }
          break;
        }
      }
      if (found_j < nlines) {
        // Keep `loc_X:` only if another goto still targets it.
        if (rcnt > 1u) {
          out.write(line, len);
          out.put('\n');
        }
        emit_indent(out, f_ind);
        out.write_cstr("do {\n");
        emit_indented_body(src, g_lines, i + 1u, found_j, 4u, out);
        emit_indent(out, f_ind);
        out.write_cstr("} while (");
        out.write(f_cond, f_cond_len);
        out.write_cstr(");\n");
        changed = true;
        i = found_j + found_span;
        continue;
      }
    }

    // Pattern 2 & 3: Forward `if (cond) goto loc_Y;`
    const char* cond_ptr = nullptr;
    uint32_t cond_len = 0u;
    const char* target_lbl = nullptr;
    uint32_t target_len = 0u;
    uint32_t if_ind = 0u;
    const uint32_t if_span =
        match_if_goto_at(src, g_lines, nlines, i, &cond_ptr, &cond_len, &target_lbl, &target_len, &if_ind);
    if (if_span > 0u && refs.ref_count(target_lbl, target_len) == 1u) {
      const uint32_t body_start = i + if_span;
      const uint32_t max_k = (body_start + 128u < nlines) ? (body_start + 128u) : nlines;
      uint32_t lbl_idx = nlines;
      for (uint32_t k = body_start; k < max_k; ++k) {
        uint32_t kts = 0, ktl = 0;
        trim_line(src + g_lines[k].start, g_lines[k].len, &kts, &ktl);
        const char* kl = nullptr;
        uint32_t kll = 0u;
        if (is_standalone_label_line(src + g_lines[k].start + kts, ktl, &kl, &kll) &&
            slice_equals_slices(kl, kll, target_lbl, target_len)) {
          lbl_idx = k;
          break;
        }
      }
      if (lbl_idx < nlines && lbl_idx > body_start) {
        // Check Pattern 2 (if-else diamond):
        //   if (cond) goto L_else; <then> goto L_end; L_else: <else> L_end:
        uint32_t gts = 0, gtl = 0;
        trim_line(src + g_lines[lbl_idx - 1u].start, g_lines[lbl_idx - 1u].len, &gts, &gtl);
        const char* end_lbl = nullptr;
        uint32_t end_len = 0u;
        bool did_diamond = false;
        if (lbl_idx >= body_start + 2u &&
            parse_goto_stmt(src + g_lines[lbl_idx - 1u].start + gts, gtl, &end_lbl, &end_len) &&
            is_safe_structured_body(src, g_lines, body_start, lbl_idx - 1u, true)) {
          const uint32_t else_start = lbl_idx + 1u;
          const uint32_t max_e = (else_start + 128u < nlines) ? (else_start + 128u) : nlines;
          uint32_t end_idx = nlines;
          for (uint32_t e = else_start; e < max_e; ++e) {
            uint32_t ets = 0, etl = 0;
            trim_line(src + g_lines[e].start, g_lines[e].len, &ets, &etl);
            const char* el = nullptr;
            uint32_t ell = 0u;
            if (is_standalone_label_line(src + g_lines[e].start + ets, etl, &el, &ell) &&
                slice_equals_slices(el, ell, end_lbl, end_len)) {
              end_idx = e;
              break;
            }
          }
          if (end_idx < nlines && end_idx > else_start &&
              is_safe_structured_body(src, g_lines, else_start, end_idx, true)) {
            emit_indent(out, if_ind);
            out.write_cstr("if (");
            out.write(cond_ptr, cond_len);
            out.write_cstr(") {\n");
            emit_indented_body(src, g_lines, else_start, end_idx, 4u, out);
            emit_indent(out, if_ind);
            out.write_cstr("} else {\n");
            emit_indented_body(src, g_lines, body_start, lbl_idx - 1u, 4u, out);
            emit_indent(out, if_ind);
            out.write_cstr("}\n");
            if (refs.ref_count(end_lbl, end_len) > 1u) {
              out.write(src + g_lines[end_idx].start, g_lines[end_idx].len);
              out.put('\n');
            }
            changed = true;
            did_diamond = true;
            i = end_idx + 1u;
          }
        }
        if (did_diamond) continue;

        // Pattern 3 (forward single jump):
        //   if (cond) goto L_end; <then> L_end:  ->  if (!cond) { <then> }
        if (is_safe_structured_body(src, g_lines, body_start, lbl_idx, true)) {
          emit_indent(out, if_ind);
          out.write_cstr("if (");
          write_negated_cond(cond_ptr, cond_len, out);
          out.write_cstr(") {\n");
          emit_indented_body(src, g_lines, body_start, lbl_idx, 4u, out);
          emit_indent(out, if_ind);
          out.write_cstr("}\n");
          changed = true;
          i = lbl_idx + 1u;
          continue;
        }
      }
    }

    // Default: copy line verbatim.
    out.write(line, len);
    out.put('\n');
    ++i;
  }

  if (out.overflow || !changed) return false;
  out_buf[out.pos] = '\0';
  *out_len = out.pos;
  return true;
}

// Safely falls back to returning the original input verbatim when polished output
// overflows dst_cap (or returns HEX_ERR_OOM if even src does not fit with NUL).
HexStatus fallback_copy_original(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len) {
  if (dst_cap > 0u && src_len < dst_cap) {
    if (dst != src) {
      for (uint32_t k = 0u; k < src_len; ++k) dst[k] = src[k];
    }
    dst[src_len] = '\0';
    *out_len = src_len;
    return HEX_OK;
  }
  *out_len = 0u;
  if (dst_cap > 0u) dst[0] = '\0';
  return HEX_ERR_OOM;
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
  if (dst_cap <= 1u) {
    if (dst_cap == 1u) dst[0] = '\0';
    return HEX_ERR_OOM;
  }
  if (src == dst) {
    return fallback_copy_original(src, src_len, dst, dst_cap, out_len);
  }

  // Stage 1: Up to 4 rounds of C11-safe structured CFG recovery (`goto` -> `do-while` / `if` / `if-else`)
  // and unused label removal, ping-ponging between `g_struct_buf` and `dst`.
  const char* cur_src = src;
  uint32_t cur_len = src_len;
  if (src_len < kStructScratchCap - 1024u) {
    for (uint32_t round = 0u; round < 4u; ++round) {
      char* target_buf = (cur_src == g_struct_buf) ? dst : g_struct_buf;
      const uint32_t target_cap = (target_buf == dst) ? dst_cap : kStructScratchCap;
      uint32_t next_len = 0u;
      if (!structure_cfg_one_pass(cur_src, cur_len, target_buf, target_cap, &next_len)) {
        break;
      }
      cur_src = target_buf;
      cur_len = next_len;
    }
    // Ensure cur_src is NOT pointing into `dst` before Stage 2 writes into `dst`.
    if (cur_src == dst) {
      if (cur_len < kStructScratchCap) {
        for (uint32_t k = 0u; k < cur_len; ++k) g_struct_buf[k] = dst[k];
        g_struct_buf[cur_len] = '\0';
        cur_src = g_struct_buf;
      } else {
        cur_src = src;
        cur_len = src_len;
      }
    }
  }

  // Stage 2: Line-by-line C11-safe polishing:
  //  - Per-function register-leak variable renaming (`x0..x30`, `w0..w30`, `v0..v31`, `q0..q31`, `sp`)
  //  - Dead-store / self-assignment removal and consecutive blank line collapsing
  //  - C11-safe same-type cast elision, `(uintptr_t)` cleanup, and IDA-style idioms
  OutWriter out{dst, dst_cap - 1u, 0u, false};
  VarTypeTable var_types;
  RenameTable renames;
  bool is_32bit_ret = false;
  bool in_block_comment = false;
  bool prev_was_blank = false;

  // Pre-split lines of `cur_src` if bounded so we can do 1-line lookahead for dead stores
  // and find function body ranges for per-function register renaming.
  const uint32_t nlines = split_lines(cur_src, cur_len, g_lines, kMaxStructLines);
  const bool have_lines = (nlines <= kMaxStructLines);

  if (have_lines) {
    // Also collect final goto refs so any remaining unreferenced label is stripped.
    GotoLabelTable final_refs;
    collect_goto_refs_from_lines(cur_src, g_lines, nlines, final_refs);

    for (uint32_t idx = 0u; idx < nlines; ++idx) {
      const char* line = cur_src + g_lines[idx].start;
      const uint32_t line_len = g_lines[idx].len;
      const bool has_nl = (g_lines[idx].start + line_len < cur_len && cur_src[g_lines[idx].start + line_len] == '\n');

      uint32_t trim_s = 0u, trim_l = 0u;
      trim_line(line, line_len, &trim_s, &trim_l);
      const char* trimmed = line + trim_s;

      // Collapse consecutive blank lines.
      if (!in_block_comment && trim_l == 0u) {
        if (prev_was_blank) continue;
        prev_was_blank = true;
        if (has_nl) out.put('\n');
        if (out.overflow) return fallback_copy_original(src, src_len, dst, dst_cap, out_len);
        continue;
      }
      prev_was_blank = false;

      // Drop unreferenced standalone labels (`loc_N:`).
      if (!in_block_comment && !final_refs.saturated) {
        const char* lbl_n = nullptr;
        uint32_t lbl_l = 0u;
        if (is_standalone_label_line(trimmed, trim_l, &lbl_n, &lbl_l) &&
            final_refs.ref_count(lbl_n, lbl_l) == 0u) {
          continue;
        }
      }

      // Detect function signature header -> reset type/rename tables & build per-function rename map.
      if (!in_block_comment &&
          try_record_signature_params(line, find_line_comment(line, line_len, false), var_types, &is_32bit_ret)) {
        // Find matching closing `}` of this function at column 0.
        uint32_t fn_end = cur_len;
        for (uint32_t k = idx + 1u; k < nlines; ++k) {
          if (g_lines[k].len >= 1u && cur_src[g_lines[k].start] == '}') {
            fn_end = g_lines[k].start + g_lines[k].len;
            break;
          }
        }
        const uint32_t fn_body_start = g_lines[idx].start + line_len;
        build_function_reg_rename_table(cur_src, fn_body_start, fn_end, renames);
      }

      // Skip self-assignments (`x = x;`) and immediately-overwritten pure dead stores.
      if (!in_block_comment) {
        const uint32_t cmt = find_line_comment(line, line_len, false);
        if (is_self_assignment_line(line, cmt)) continue;

        uint32_t ls1 = 0, ll1 = 0, rs1 = 0, re1 = 0;
        if (idx + 1u < nlines && parse_simple_assign(line, cmt, &ls1, &ll1, &rs1, &re1) &&
            is_pure_rhs(line, rs1, re1)) {
          const char* nline = cur_src + g_lines[idx + 1u].start;
          const uint32_t nlen = g_lines[idx + 1u].len;
          const uint32_t ncmt = find_line_comment(nline, nlen, false);
          uint32_t ls2 = 0, ll2 = 0, rs2 = 0, re2 = 0;
          if (parse_simple_assign(nline, ncmt, &ls2, &ll2, &rs2, &re2) &&
              ls1 == ls2 &&  // same indentation
              slice_equals_slices(line + ls1, ll1, nline + ls2, ll2) &&
              !text_contains_ident(nline, rs2, re2, line + ls1, ll1)) {
            continue;
          }
        }
      }

      polish_line(line, line_len, var_types, renames, is_32bit_ret, in_block_comment, out);
      if (has_nl) out.put('\n');
      if (out.overflow) {
        return fallback_copy_original(src, src_len, dst, dst_cap, out_len);
      }
    }
  } else {
    // Huge file fallback (> 4096 lines): single streaming pass, O(N), zero tables overflow.
    uint32_t cursor = 0u;
    while (cursor < cur_len) {
      uint32_t nl = cursor;
      while (nl < cur_len && cur_src[nl] != '\n') ++nl;
      const bool has_nl = (nl < cur_len && cur_src[nl] == '\n');
      const uint32_t line_len = nl - cursor;
      const char* line = cur_src + cursor;
      cursor = has_nl ? (nl + 1u) : cur_len;

      if (!in_block_comment) {
        const uint32_t cmt = find_line_comment(line, line_len, false);
        try_record_signature_params(line, cmt, var_types, &is_32bit_ret);
        if (is_self_assignment_line(line, cmt)) continue;
      }
      polish_line(line, line_len, var_types, renames, is_32bit_ret, in_block_comment, out);
      if (has_nl) out.put('\n');
      if (out.overflow) {
        return fallback_copy_original(src, src_len, dst, dst_cap, out_len);
      }
    }
  }

  *out_len = out.pos;
  dst[out.pos] = '\0';
  return HEX_OK;
}

}  // namespace decompiler
}  // namespace hex
