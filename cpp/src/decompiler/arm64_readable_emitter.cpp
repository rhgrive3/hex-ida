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
  kPointer = 9,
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

struct LabelTargetInfo {
  static constexpr uint32_t kMaxEntries = 64u;
  static constexpr uint32_t kMaxNameLen = 40u;
  enum class Kind : uint8_t { kReturn = 1, kCanaryTrap = 2 };
  struct Entry {
    char name[kMaxNameLen];
    uint8_t name_len;
    Kind kind;
    uint32_t stmt_start;
    uint32_t stmt_len;
  };
  Entry entries[kMaxEntries];
  uint32_t count;

  LabelTargetInfo() : count(0u) {}
  inline void clear() { count = 0u; }

  void add(const char* name, uint32_t len, Kind kind, uint32_t stmt_start, uint32_t stmt_len) {
    if (len == 0u || len >= kMaxNameLen || count >= kMaxEntries) return;
    Entry& e = entries[count++];
    for (uint32_t j = 0; j < len; ++j) e.name[j] = name[j];
    e.name[len] = '\0';
    e.name_len = static_cast<uint8_t>(len);
    e.kind = kind;
    e.stmt_start = stmt_start;
    e.stmt_len = stmt_len;
  }

  const Entry* find(const char* name, uint32_t len) const {
    if (len == 0u || len >= kMaxNameLen) return nullptr;
    for (uint32_t i = 0; i < count; ++i) {
      if (entries[i].name_len != len) continue;
      bool eq = true;
      for (uint32_t j = 0; j < len; ++j) {
        if (entries[i].name[j] != name[j]) { eq = false; break; }
      }
      if (eq) return &entries[i];
    }
    return nullptr;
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

bool is_register_leak_name(const char* s, uint32_t len) {
  if (len < 2u || len > 3u) return false;
  if (slice_equals(s, len, "sp") || slice_equals(s, len, "lr") ||
      slice_equals(s, len, "fp") || slice_equals(s, len, "xzr") ||
      slice_equals(s, len, "wzr")) {
    return true;
  }
  if (s[0] == 'x' || s[0] == 'w' || s[0] == 'v' || s[0] == 'q' ||
      s[0] == 'd' || s[0] == 's') {
    const uint32_t max_n = (s[0] == 'x' || s[0] == 'w') ? 30u : 31u;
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


// Returns true for ARM64 ABI argument/return registers `x0..x7`, `w0..w7`,
// `d0..d7`, `s0..s7`. Preserved in functions that contain `sub_XXXX()` calls
// so downstream `postprocessWasmGeneralC` patterns match cleanly.
bool is_abi_arg_ret_reg(const char* s, uint32_t len) {
  return len == 2u &&
         (s[0] == 'x' || s[0] == 'w' || s[0] == 'd' || s[0] == 's') &&
         (s[1] >= '0' && s[1] <= '7');
}

// Returns true if [start, end) contains a `sub_<hex>(` call outside strings/comments.
bool body_has_sub_call(const char* src, uint32_t start, uint32_t end) {
  bool in_str = false, in_chr = false, in_blk = false, in_lcmt = false;
  for (uint32_t i = start; i < end; ++i) {
    const char c = src[i];
    if (in_lcmt) { if (c == '\n') in_lcmt = false; continue; }
    if (in_blk) { if (c == '*' && i + 1u < end && src[i + 1] == '/') { in_blk = false; ++i; } continue; }
    if (in_str) { if (c == '\\' && i + 1u < end) ++i; else if (c == '"') in_str = false; continue; }
    if (in_chr) { if (c == '\\' && i + 1u < end) ++i; else if (c == '\'') in_chr = false; continue; }
    if (c == '"') { in_str = true; continue; }
    if (c == '\'') { in_chr = true; continue; }
    if (c == '/' && i + 1u < end) {
      if (src[i + 1] == '/') { in_lcmt = true; ++i; continue; }
      if (src[i + 1] == '*') { in_blk = true; ++i; continue; }
    }
    if (c == 's' && (i == start || !is_ident_char(src[i - 1])) &&
        i + 5u < end && src[i + 1] == 'u' && src[i + 2] == 'b' && src[i + 3] == '_') {
      uint32_t j = i + 4u;
      uint32_t hex_cnt = 0u;
      while (j < end && is_hex_char(src[j])) { ++j; ++hex_cnt; }
      if (hex_cnt > 0u) {
        while (j < end && is_space(src[j])) ++j;
        if (j < end && src[j] == '(') return true;
      }
    }
  }
  return false;
}

bool is_redundant_reg_token(const char* s, uint32_t len) {
  if (len == 0u) return false;
  if (is_register_leak_name(s, len)) return true;
  if (len >= 2u && (s[0] == 'h' || s[0] == 'b')) {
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
      if (line[i + 1] == '/') return i;
      if (line[i + 1] == '*') { in_blk = true; ++i; }
    }
  }
  return len;
}

bool is_protected_prelude_line(const char* trimmed, uint32_t len) {
  if (len == 0u) return false;
  if (trimmed[0] == '#') return true;
  if (slice_starts_with(trimmed, len, "typedef ")) return true;
  if (slice_starts_with(trimmed, len, "extern ")) return true;
  if (slice_starts_with(trimmed, len, "static _Alignas")) return true;
  return false;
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
  if (slice_equals(t, tl, "uintptr_t") || slice_equals(t, tl, "intptr_t")) {
    return VarTypeKind::kUnknown;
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
      slice_equals(t, tl, "unsigned long long")) {
    return VarTypeKind::kU64;
  }
  if (slice_equals(t, tl, "int64_t") || slice_equals(t, tl, "int64") ||
      slice_equals(t, tl, "__int64") || slice_equals(t, tl, "long long") ||
      slice_equals(t, tl, "ssize_t")) {
    return VarTypeKind::kS64;
  }
  return VarTypeKind::kUnknown;
}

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
      "FILE",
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
  // Also support `struct Name *` / `struct Name` declarations.
  if (rem > 7u && slice_starts_with(s + i, rem, "struct") && is_space(s[i + 6])) {
    uint32_t j = i + 6u;
    while (j < len && is_space(s[j])) ++j;
    if (j < len && is_ident_start(s[j])) {
      while (j < len && is_ident_char(s[j])) ++j;
      if (j < len && (is_space(s[j]) || s[j] == '*')) {
        *out_after = j;
        *out_scalar_kind = VarTypeKind::kUnknown;
        return true;
      }
    }
  }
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

// Checks whether a trimmed line contains an inline label `loc_...:` before a statement
// (conservative check so we never move a block with an inline jump target).
bool has_inline_label_prefix(const char* trimmed, uint32_t len) {
  if (len < 5u) return false;
  uint32_t i = 0u;
  if (!is_ident_start(trimmed[i])) return false;
  while (i < len && is_ident_char(trimmed[i])) ++i;
  if (i == 0u || i >= len) return false;
  if (slice_equals(trimmed, i, "default") || slice_equals(trimmed, i, "case")) return false;
  while (i < len && is_space(trimmed[i])) ++i;
  return (i < len && trimmed[i] == ':' && (i + 1u >= len || trimmed[i + 1u] != ':'));
}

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

bool is_braceless_ctrl_header(const char* trimmed, uint32_t len) {
  if (len == 0u) return false;
  if (slice_equals(trimmed, len, "else") || slice_equals(trimmed, len, "do")) return true;
  if (trimmed[len - 1] == ')') {
    if (slice_starts_with(trimmed, len, "if") ||
        slice_starts_with(trimmed, len, "else if") ||
        slice_starts_with(trimmed, len, "while") ||
        slice_starts_with(trimmed, len, "for")) {
      return true;
    }
  }
  return false;
}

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
  if (is_protected_prelude_line(line + trim_s, trim_l)) return false;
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
  uint32_t name_s = open;
  while (name_s > 0u && is_space(s[name_s - 1])) --name_s;
  while (name_s > 0u && is_ident_char(s[name_s - 1])) --name_s;
  uint32_t ret_e = name_s;
  while (ret_e > 0u && is_space(s[ret_e - 1])) --ret_e;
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
      bool has_ptr = false;
      bool has_arr_or_fn = false;
      for (uint32_t k = ps; k < pe; ++k) {
        if (line[k] == '*') has_ptr = true;
        if (line[k] == '[' || line[k] == '(') has_arr_or_fn = true;
      }
      if (!has_arr_or_fn) {
        uint32_t id_end = pe;
        uint32_t id_start = pe;
        while (id_start > ps && is_ident_char(line[id_start - 1])) --id_start;
        if (id_start > ps && id_start < id_end && is_ident_start(line[id_start])) {
          const VarTypeKind kind = has_ptr
              ? VarTypeKind::kPointer
              : classify_scalar_type(line + ps, id_start - ps);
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
  VarTypeKind base_kind = VarTypeKind::kUnknown;
  if (!parse_leading_decl_type(s, slen, &after_type, &base_kind)) {
    return;
  }

  uint32_t i = after_type;
  while (i < slen) {
    while (i < slen && is_space(s[i])) ++i;
    bool is_ptr = false;
    bool is_arr_or_fn = false;
    while (i < slen && s[i] == '*') {
      is_ptr = true;
      ++i;
      while (i < slen && is_space(s[i])) ++i;
    }
    const uint32_t id_start = i;
    while (i < slen && is_ident_char(s[i])) ++i;
    const uint32_t id_len = i - id_start;
    uint32_t j = i;
    while (j < slen && is_space(s[j])) ++j;
    if (j < slen && (s[j] == '[' || s[j] == '(')) is_arr_or_fn = true;

    if (!is_arr_or_fn && id_len > 0u && is_ident_start(s[id_start])) {
      const VarTypeKind rec_kind = is_ptr ? VarTypeKind::kPointer : base_kind;
      if (rec_kind != VarTypeKind::kUnknown) {
        var_types.record(s + id_start, id_len, rec_kind);
      }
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


bool is_pure_rhs(const char* line, uint32_t s, uint32_t e);

struct DeadVarTable {
  static constexpr uint32_t kMaxEntries = 32u;
  static constexpr uint32_t kMaxNameLen = 32u;
  struct Entry {
    char name[kMaxNameLen];
    uint8_t len;
  };
  Entry entries[kMaxEntries];
  uint32_t count;

  DeadVarTable() : count(0u) {}
  inline void clear() { count = 0u; }

  void add(const char* name, uint32_t len) {
    if (len == 0u || len >= kMaxNameLen || count >= kMaxEntries) return;
    Entry& e = entries[count++];
    for (uint32_t j = 0; j < len; ++j) e.name[j] = name[j];
    e.name[len] = '\0';
    e.len = static_cast<uint8_t>(len);
  }

  bool contains(const char* name, uint32_t len) const {
    if (len == 0u || len >= kMaxNameLen) return false;
    for (uint32_t i = 0; i < count; ++i) {
      if (entries[i].len == len && slice_equals_slices(entries[i].name, len, name, len)) return true;
    }
    return false;
  }
};

uint32_t count_ident_occurrences(const char* src, uint32_t start, uint32_t end, const char* name, uint32_t nlen) {
  uint32_t hits = 0u;
  bool in_str = false, in_chr = false, in_blk = false, in_lcmt = false;
  for (uint32_t i = start; i < end; ++i) {
    const char c = src[i];
    if (in_lcmt) { if (c == '\n') in_lcmt = false; continue; }
    if (in_blk) { if (c == '*' && i + 1u < end && src[i + 1] == '/') { in_blk = false; ++i; } continue; }
    if (in_str) { if (c == '\\' && i + 1u < end) ++i; else if (c == '"') in_str = false; continue; }
    if (in_chr) { if (c == '\\' && i + 1u < end) ++i; else if (c == '\'') in_chr = false; continue; }
    if (c == '"') { in_str = true; continue; }
    if (c == '\'') { in_chr = true; continue; }
    if (c == '/' && i + 1u < end) {
      if (src[i + 1] == '/') { in_lcmt = true; ++i; continue; }
      if (src[i + 1] == '*') { in_blk = true; ++i; continue; }
    }
    if (is_ident_start(c) && (i == start || !is_ident_char(src[i - 1]))) {
      uint32_t j = i;
      while (j < end && is_ident_char(src[j])) ++j;
      if (j - i == nlen && slice_equals_slices(src + i, nlen, name, nlen)) {
        ++hits;
        if (hits >= 2u) return hits;
      }
      i = j - 1u;
    }
  }
  return hits;
}

bool is_dead_nzcv_decl_or_stmt(const char* line, uint32_t code_end) {
  uint32_t ts = 0u, tl = 0u;
  trim_line(line, code_end, &ts, &tl);
  if (tl < 18u) return false;
  const char* tr = line + ts;
  if (slice_equals(tr, tl, "unsigned int __hex_nzcv = 0;") ||
      slice_equals(tr, tl, "uint32_t __hex_nzcv = 0;")) {
    return true;
  }
  if (tr[0] == '{' && tr[tl - 1u] == '}' &&
      (slice_starts_with(tr, tl, "{ unsigned int __ca =") ||
       slice_starts_with(tr, tl, "{ uint32_t __ca ="))) {
    // Only drop if __hex_nzcv = ...; is the LAST statement in the block (no `varX = __cr;`).
    uint32_t last_semi = tl;
    for (uint32_t k = tl - 1u; k > 0u; --k) {
      if (tr[k] == ';') { last_semi = k; break; }
    }
    if (last_semi < tl && last_semi > 15u) {
      uint32_t prev_semi = 0u;
      for (uint32_t k = last_semi; k > 0u; --k) {
        if (tr[k - 1u] == ';') { prev_semi = k; break; }
      }
      uint32_t st = prev_semi;
      while (st < last_semi && is_space(tr[st])) ++st;
      if (st + 10u < last_semi && slice_equals(tr + st, 10u, "__hex_nzcv")) {
        return true;
      }
    }
  }
  return false;
}

bool is_nzcv_never_read(const char* src, uint32_t body_start, uint32_t body_end) {
  bool saw_any = false;
  uint32_t cur = body_start;
  bool in_blk = false;
  while (cur < body_end) {
    uint32_t nl = cur;
    while (nl < body_end && src[nl] != '\n') ++nl;
    const uint32_t line_len = nl - cur;
    const char* line = src + cur;
    cur = (nl < body_end) ? (nl + 1u) : body_end;
    const uint32_t cmt = find_line_comment(line, line_len, in_blk);
    // Update block comment state
    {
      bool ins = false, inc = false;
      for (uint32_t k = 0u; k < cmt; ++k) {
        const char ch = line[k];
        if (in_blk) {
          if (ch == '*' && k + 1u < cmt && line[k + 1] == '/') { in_blk = false; ++k; }
          continue;
        }
        if (ins) { if (ch == '\\' && k + 1u < cmt) ++k; else if (ch == '"') ins = false; continue; }
        if (inc) { if (ch == '\\' && k + 1u < cmt) ++k; else if (ch == '\'') inc = false; continue; }
        if (ch == '"') ins = true;
        else if (ch == '\'') inc = true;
        else if (ch == '/' && k + 1u < cmt && line[k + 1] == '*') { in_blk = true; ++k; }
      }
    }
    if (text_contains_ident(line, 0u, cmt, "__hex_nzcv", 10u)) {
      saw_any = true;
      if (!is_dead_nzcv_decl_or_stmt(line, cmt)) return false;
    }
  }
  return saw_any;
}

bool is_dead_single_local_decl(
    const char* line,
    uint32_t code_end,
    const DeadVarTable& dead_vars) {
  if (dead_vars.count == 0u) return false;
  uint32_t ts = 0u, tl = 0u;
  trim_line(line, code_end, &ts, &tl);
  if (tl < 4u || line[ts + tl - 1u] != ';') return false;
  const char* s = line + ts;
  const uint32_t slen = tl - 1u;
  uint32_t after_t = 0u;
  VarTypeKind sk = VarTypeKind::kUnknown;
  if (!parse_leading_decl_type(s, slen, &after_t, &sk) || sk == VarTypeKind::kUnknown) return false;
  uint32_t i = after_t;
  while (i < slen && is_space(s[i])) ++i;
  if (i >= slen || !is_ident_start(s[i])) return false;
  const uint32_t id_s = i;
  while (i < slen && is_ident_char(s[i])) ++i;
  const uint32_t id_l = i - id_s;
  while (i < slen && is_space(s[i])) ++i;
  if (i < slen) {
    if (s[i] != '=') return false;  // skip multi-decls or arrays
    if (!is_pure_rhs(s, i + 1u, slen)) return false;
    // Also ensure no comma at top-level
    for (uint32_t k = i + 1u; k < slen; ++k) {
      if (s[k] == ',') return false;
    }
  }
  return dead_vars.contains(s + id_s, id_l);
}

void build_function_reg_rename_table(
    const char* src,
    uint32_t sig_start,
    uint32_t body_start,
    uint32_t body_end,
    RenameTable& renames,
    DeadVarTable& dead_vars) {
  renames.clear();
  dead_vars.clear();
  const bool keep_abi_regs = body_has_sub_call(src, body_start, body_end);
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
          !(keep_abi_regs && is_abi_arg_ret_reg(s + id_s, id_l)) &&
          !text_contains_ident(src, sig_start, body_start, s + id_s, id_l) &&
          renames.find(s + id_s, id_l) == nullptr) {
        char cand[RenameEntry::kMaxNameLen];
        uint32_t clen = 0u;
        if (slice_equals(s + id_s, id_l, "sp")) {
          const char* base = "stack_ptr";
          clen = cstr_len(base);
          for (uint32_t k = 0; k < clen; ++k) cand[k] = base[k];
          uint32_t suf = 1u;
          while (text_contains_ident(src, sig_start, body_end, cand, clen)) {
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
            if (!text_contains_ident(src, sig_start, body_end, cand, clen)) break;
          }
        }
        renames.add(s + id_s, id_l, cand, clen);
      }
      if (!is_fn_proto && sk != VarTypeKind::kUnknown && id_l > 0u && is_ident_start(s[id_s]) &&
          !(keep_abi_regs && is_abi_arg_ret_reg(s + id_s, id_l)) &&
          !text_contains_ident(src, sig_start, body_start, s + id_s, id_l) &&
          count_ident_occurrences(src, body_start, body_end, s + id_s, id_l) == 1u) {
        dead_vars.add(s + id_s, id_l);
      }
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
  if (kind == VarTypeKind::kUnknown || kind == VarTypeKind::kPointer) return 0;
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

bool is_small_nonneg_int_for_type(const char* s, uint32_t len, VarTypeKind kind) {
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

void write_negated_cond(const char* cond, uint32_t len, OutWriter& out) {
  uint32_t s = 0u;
  uint32_t e = len;
  while (s < e && is_space(cond[s])) ++s;
  while (e > s && is_space(cond[e - 1])) --e;
  if (e - s >= 3u && cond[s] == '!' && cond[s + 1] == '(' &&
      find_matching_paren(cond, e, s + 1u) == e - 1u) {
    out.write(cond + s + 2u, (e - s) - 3u);
    return;
  }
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
                        bool* out_is_eq) -> uint32_t {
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
    return i;
  };

  uint32_t id_s = 0, id_l = 0;
  bool is_eq = false;
  auto emit_id = [&](uint32_t s, uint32_t l) {
    const RenameEntry* re = renames.find(line + s, l);
    if (re) out.write(re->to, re->to_len);
    else out.write(line + s, l);
  };

  uint32_t end = match_core(pos, &id_s, &id_l, &is_eq);
  if (end > 0u) {
    emit_id(id_s, id_l);
    out.write_cstr(is_eq ? " >= 0" : " < 0");
    return end;
  }
  if (allow_outer_wrap) {
    uint32_t inner = pos + 1;
    while (inner < len && is_space(line[inner])) ++inner;
    end = match_core(inner, &id_s, &id_l, &is_eq);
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

bool parse_simple_return_var(
    const char* line,
    uint32_t code_end,
    uint32_t* out_indent,
    uint32_t* out_cast_s,
    uint32_t* out_cast_l,
    VarTypeKind* out_cast_kind,
    uint32_t* out_id_s,
    uint32_t* out_id_l) {
  uint32_t s = 0, l = 0;
  trim_line(line, code_end, &s, &l);
  if (l < 9u || line[s + l - 1] != ';' || !slice_starts_with(line + s, l, "return")) return false;
  uint32_t i = s + 6u;
  if (i >= s + l - 1u || !is_space(line[i])) return false;
  while (i < s + l - 1u && is_space(line[i])) ++i;
  const uint32_t end = s + l - 1u;

  uint32_t cs = i, cl = 0u;
  VarTypeKind ckind = VarTypeKind::kUnknown;
  if (i < end && line[i] == '(') {
    const uint32_t close = find_matching_paren(line, end, i);
    if (close >= end) return false;
    if (match_scalar_cast(line, end, i, &ckind) == 0u) return false;
    cs = i;
    cl = (close + 1u) - i;
    i = close + 1u;
    while (i < end && is_space(line[i])) ++i;
  }
  if (i >= end || !is_ident_start(line[i])) return false;
  const uint32_t id_s = i;
  while (i < end && is_ident_char(line[i])) ++i;
  const uint32_t id_l = i - id_s;
  while (i < end && is_space(line[i])) ++i;
  if (i != end) return false;
  *out_indent = s;
  *out_cast_s = cs;
  *out_cast_l = cl;
  *out_cast_kind = ckind;
  *out_id_s = id_s;
  *out_id_l = id_l;
  return true;
}

bool is_pure_rhs(const char* line, uint32_t s, uint32_t e) {
  bool in_str = false, in_chr = false;
  for (uint32_t i = s; i < e; ++i) {
    const char c = line[i];
    if (in_str) { if (c == '\\' && i + 1u < e) ++i; else if (c == '"') in_str = false; continue; }
    if (in_chr) { if (c == '\\' && i + 1u < e) ++i; else if (c == '\'') in_chr = false; continue; }
    if (c == '"') { in_str = true; continue; }
    if (c == '\'') { in_chr = true; continue; }
    if (c == '*' || c == '[' || c == '/' || c == '%') return false;
    if (c == '=' && (i + 1u >= e || line[i + 1] != '=') &&
        (i == s || (line[i - 1] != '!' && line[i - 1] != '<' && line[i - 1] != '>' && line[i - 1] != '='))) {
      return false;
    }
    if ((c == '+' && i + 1u < e && line[i + 1] == '+') ||
        (c == '-' && i + 1u < e && line[i + 1] == '-')) {
      return false;
    }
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

// Rewrites `var = __stack_chk_fail();` -> `__stack_chk_fail();` (void call assignment).
bool try_emit_void_canary_call(const char* line, uint32_t code_end, OutWriter& out) {
  uint32_t ts = 0, tl = 0;
  trim_line(line, code_end, &ts, &tl);
  if (tl < 20u) return false;
  uint32_t i = ts;
  const uint32_t te = ts + tl;
  if (!is_ident_start(line[i])) return false;
  while (i < te && is_ident_char(line[i])) ++i;
  while (i < te && is_space(line[i])) ++i;
  if (i >= te || line[i] != '=') return false;
  ++i;
  while (i < te && is_space(line[i])) ++i;
  while (i < te && line[i] == '(') {
    const uint32_t close = find_matching_paren(line, te, i);
    if (close >= te) break;
    i = close + 1u;
    while (i < te && is_space(line[i])) ++i;
  }
  if (slice_equals(line + i, te - i, "__stack_chk_fail();") ||
      slice_equals(line + i, te - i, "__stack_chk_fail()")) {
    for (uint32_t s = 0u; s < ts; ++s) out.put(line[s]);
    out.write_cstr("__stack_chk_fail();");
    return true;
  }
  return false;
}

// Rewrites a single line (GCC-14 & C11 safe — NEVER strips `(uintptr_t)`!).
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

  uint32_t trim_s = 0, trim_l = 0;
  trim_line(line, code_end, &trim_s, &trim_l);

  if (!in_block_comment) {
    if (is_protected_prelude_line(line + trim_s, trim_l) ||
        is_function_sig_line(line, code_end)) {
      out.write(line, code_end);
      if (keep_comment && cmt_pos < len) out.write(line + cmt_pos, len - cmt_pos);
      return;
    }
    try_record_local_decls(line, code_end, var_types);
    if (try_emit_void_canary_call(line, code_end, out)) {
      if (keep_comment && cmt_pos < len) out.write(line + cmt_pos, len - cmt_pos);
      return;
    }
  }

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

  // Also detect pointer declaration initializer `FILE *v = (uint64)...;`
  bool decl_is_ptr_init = false;
  uint32_t decl_init_rhs_start = code_end;
  if (!in_block_comment && trim_l > 4u && line[trim_s + trim_l - 1] == ';') {
    uint32_t after_t = 0u;
    VarTypeKind bk = VarTypeKind::kUnknown;
    if (parse_leading_decl_type(line + trim_s, trim_l - 1u, &after_t, &bk)) {
      uint32_t p = trim_s + after_t;
      while (p < trim_s + trim_l && is_space(line[p])) ++p;
      if (p < trim_s + trim_l && line[p] == '*') {
        for (uint32_t eq = p + 1u; eq < trim_s + trim_l - 1u; ++eq) {
          if (line[eq] == '=' && (eq + 1u >= trim_s + trim_l - 1u || line[eq + 1] != '=')) {
            uint32_t rs = eq + 1u;
            while (rs < trim_s + trim_l - 1u && is_space(line[rs])) ++rs;
            decl_is_ptr_init = true;
            decl_init_rhs_start = rs;
            break;
          }
        }
      }
    }
  }

  static constexpr uint32_t kMaxParenDepth = 64u;
  bool paren_is_call[kMaxParenDepth];
  uint32_t paren_depth = 0;
  uint32_t call_depth = 0;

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

      // NOTE: `(uintptr_t)` is NEVER stripped (GCC-14 -Werror=int-conversion safety).
      if (!prev_is_sizeof) {
        // 3. Elide `(const char *)"..."` / `(char *)"..."` -> `"..."`.
        const uint32_t quote_pos = match_cstr_literal_cast(line, code_end, i);
        if (quote_pos > 0u) {
          if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1])) out.put(' ');
          i = quote_pos;
          continue;
        }

        // 4. Strip `(uint64)` / `(uint64_t)` when initializing or assigning to a pointer variable
        //    (e.g. `FILE *v = (uint64)fopen(...);` or `ptr = (uint64)realloc(...);`).
        if ((decl_is_ptr_init && i == decl_init_rhs_start) ||
            (assign_lhs_kind == VarTypeKind::kPointer && i == assign_rhs_start)) {
          uint32_t end_u64 = match_paren_cast(line, code_end, i, "uint64");
          if (end_u64 == 0u) end_u64 = match_paren_cast(line, code_end, i, "uint64_t");
          if (end_u64 > 0u) {
            uint32_t next_i = end_u64;
            while (next_i < code_end && is_space(line[next_i])) ++next_i;
            // Only strip if followed by a call or pointer expression (not an integer literal).
            if (next_i < code_end && !is_digit(line[next_i])) {
              if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1]) &&
                  is_ident_char(line[next_i])) {
                out.put(' ');
              }
              i = next_i;
              continue;
            }
          }
        }

        // 5. Unwrap redundant outer parens around a single same-type cast on same-type var:
        //    `((uint64)v)` -> `v` when `v` is `uint64`.
        if (!prev_is_ctrl_kw && !prev_was_ident) {
          const uint32_t outer_cl = find_matching_paren(line, code_end, i);
          if (outer_cl < code_end) {
            uint32_t inner_s = i + 1u;
            while (inner_s < outer_cl && is_space(line[inner_s])) ++inner_s;
            VarTypeKind ck = VarTypeKind::kUnknown;
            const uint32_t aft_cast = match_scalar_cast(line, outer_cl, inner_s, &ck);
            if (aft_cast > 0u) {
              uint32_t op_s = aft_cast;
              while (op_s < outer_cl && is_space(line[op_s])) ++op_s;
              if (op_s < outer_cl && is_ident_start(line[op_s])) {
                uint32_t op_e = op_s;
                while (op_e < outer_cl && is_ident_char(line[op_e])) ++op_e;
                uint32_t trail = op_e;
                while (trail < outer_cl && is_space(line[trail])) ++trail;
                if (trail == outer_cl && var_types.lookup(line + op_s, op_e - op_s) == ck) {
                  if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1])) out.put(' ');
                  const RenameEntry* re = renames.find(line + op_s, op_e - op_s);
                  if (re) out.write(re->to, re->to_len);
                  else out.write(line + op_s, op_e - op_s);
                  last_ident_start = op_s;
                  last_ident_len = op_e - op_s;
                  prev_was_ident = true;
                  i = outer_cl + 1u;
                  continue;
                }
              }
            }
          }
        }

        // 6. Redundant scalar integer casts:
        VarTypeKind cast_kind = VarTypeKind::kUnknown;
        const uint32_t after_cast = match_scalar_cast(line, code_end, i, &cast_kind);
        if (after_cast > 0u) {
          uint32_t op_s = after_cast;
          while (op_s < code_end && is_space(line[op_s])) ++op_s;

          // (a0) `(uint64)(uintptr_t)x` / `(uint64_t)(uintptr_t)x` -> `(uintptr_t)x`
          if ((cast_kind == VarTypeKind::kU64 || cast_kind == VarTypeKind::kS64) &&
              op_s < code_end && line[op_s] == '(' &&
              match_paren_cast(line, code_end, op_s, "uintptr_t") > 0u) {
            if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1])) out.put(' ');
            i = op_s;
            continue;
          }

          // (a) Duplicate or same-bitwidth nested cast:
          //     `(T)(T)x` -> `(T)x` and `(uint32_t)(int32_t)x` -> `(uint32_t)x`
          if (op_s < code_end && line[op_s] == '(') {
            VarTypeKind cast_kind2 = VarTypeKind::kUnknown;
            const uint32_t after_cast2 = match_scalar_cast(line, code_end, op_s, &cast_kind2);
            if (after_cast2 > 0u) {
              if (cast_kind2 == cast_kind) {
                if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1])) out.put(' ');
                i = op_s;
                continue;
              }
              const bool both_32 = (cast_kind == VarTypeKind::kU32 || cast_kind == VarTypeKind::kS32) &&
                                   (cast_kind2 == VarTypeKind::kU32 || cast_kind2 == VarTypeKind::kS32);
              const bool both_64 = (cast_kind == VarTypeKind::kU64 || cast_kind == VarTypeKind::kS64) &&
                                   (cast_kind2 == VarTypeKind::kU64 || cast_kind2 == VarTypeKind::kS64);
              if (both_32 || both_64) {
                // Keep outer cast `(T1)` and skip inner same-width cast `(T2)`.
                out.write(line + i, after_cast - i);
                uint32_t rest = after_cast2;
                while (rest < code_end && is_space(line[rest])) ++rest;
                i = rest;
                continue;
              }
            }
          }

          // (b0) Top-level 32-bit return cast: `return (uint32_t)(expr);` or `return (uint32_t)expr;` -> `return expr;`
          if (is_return_line && is_32bit_ret && skip_close_paren_idx == code_end &&
              (cast_kind == VarTypeKind::kU32 || cast_kind == VarTypeKind::kS32) &&
              op_s < code_end) {
            uint32_t ret_kw = trim_s + 6u;
            while (ret_kw < code_end && is_space(line[ret_kw])) ++ret_kw;
            if (i == ret_kw) {
              if (line[op_s] == '(') {
                const uint32_t match_cl = find_matching_paren(line, code_end, op_s);
                if (match_cl < code_end) {
                  uint32_t tail = match_cl + 1u;
                  while (tail < code_end && is_space(line[tail])) ++tail;
                  if (tail < code_end && line[tail] == ';') {
                    bool has_fp = false;
                    for (uint32_t f = op_s + 1u; f + 5u <= match_cl; ++f) {
                      if (slice_equals(line + f, 5u, "float") ||
                          (f + 6u <= match_cl && slice_equals(line + f, 6u, "double"))) {
                        has_fp = true;
                        break;
                      }
                    }
                    if (!has_fp) {
                      skip_close_paren_idx = match_cl;
                      i = op_s + 1u;
                      continue;
                    }
                  }
                }
              } else if (is_ident_start(line[op_s]) || is_digit(line[op_s])) {
                // `return (uint32_t)var;` or `return (uint32_t)fn(...);` (no binary op / float)
                bool has_fp_or_bin = false;
                uint32_t pdepth = 0u;
                for (uint32_t f = op_s; f < code_end && line[f] != ';'; ++f) {
                  const char fc = line[f];
                  if (fc == '(' || fc == '[') ++pdepth;
                  else if (fc == ')' || fc == ']') { if (pdepth > 0u) --pdepth; }
                  else if (pdepth == 0u && (fc == '+' || fc == '-' || fc == '*' || fc == '/' ||
                                            fc == '%' || fc == '<' || fc == '>' || fc == '&' ||
                                            fc == '|' || fc == '^' || fc == '?' || fc == ':')) {
                    has_fp_or_bin = true;
                    break;
                  }
                  if (f + 5u <= code_end && (slice_equals(line + f, 5u, "float") ||
                      (f + 6u <= code_end && slice_equals(line + f, 6u, "double")))) {
                    has_fp_or_bin = true;
                    break;
                  }
                }
                if (!has_fp_or_bin) {
                  if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1])) out.put(' ');
                  i = op_s;
                  continue;
                }
              }
            }
          }

          // (b) Top-level same-width assignment RHS cast: `v = (T)(expr);` or `v32 = (uint32_t)expr;` -> `v = expr;`
          const bool same_width_32_assign =
              (assign_lhs_kind == VarTypeKind::kU32 || assign_lhs_kind == VarTypeKind::kS32) &&
              (cast_kind == VarTypeKind::kU32 || cast_kind == VarTypeKind::kS32);
          if (i == assign_rhs_start && (assign_lhs_kind == cast_kind || same_width_32_assign) &&
              skip_close_paren_idx == code_end) {
            if (op_s < code_end && line[op_s] == '(') {
              const uint32_t match_cl = find_matching_paren(line, code_end, op_s);
              if (match_cl < code_end) {
                uint32_t tail = match_cl + 1u;
                while (tail < code_end && is_space(line[tail])) ++tail;
                if (tail < code_end && line[tail] == ';') {
                  bool has_fp = false;
                  for (uint32_t f = op_s + 1u; f + 5u <= match_cl; ++f) {
                    if (slice_equals(line + f, 5u, "float") ||
                        (f + 6u <= match_cl && slice_equals(line + f, 6u, "double"))) {
                      has_fp = true;
                      break;
                    }
                  }
                  if (!has_fp) {
                    skip_close_paren_idx = match_cl;
                    i = op_s + 1u;
                    continue;
                  }
                }
              }
            } else if (op_s < code_end && (is_ident_start(line[op_s]) || is_digit(line[op_s]))) {
              // `v32 = (uint32_t)x;` or `v32 = (uint32_t)fn(...);` (single primary expr)
              bool simple_primary = true;
              uint32_t pdepth = 0u;
              for (uint32_t f = op_s; f < code_end && line[f] != ';'; ++f) {
                const char fc = line[f];
                if (fc == '(' || fc == '[') ++pdepth;
                else if (fc == ')' || fc == ']') { if (pdepth > 0u) --pdepth; }
                else if (pdepth == 0u && (fc == '+' || fc == '-' || fc == '*' || fc == '/' ||
                                          fc == '%' || fc == '<' || fc == '>' || fc == '&' ||
                                          fc == '|' || fc == '^' || fc == '?' || fc == ':' || fc == ',')) {
                  simple_primary = false;
                  break;
                }
              }
              if (simple_primary) {
                if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1])) out.put(' ');
                i = op_s;
                continue;
              }
            }
          }

          // (c) Same-type variable cast: `(T)v` or `(T)(v)`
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

          // (d) Safe small-literal cast removal: NEVER inside function call args (varargs ABI!),
          //     and NEVER adjacent to unary ~/-/! or binary arithmetic/shift/cmp/ternary ops.
          if (call_depth == 0u && op_s < code_end && is_digit(line[op_s])) {
            uint32_t pre = i;
            while (pre > 0u && is_space(line[pre - 1])) --pre;
            const bool risky_prev =
                (pre > 0u) &&
                (line[pre - 1] == '~' || line[pre - 1] == '-' || line[pre - 1] == '!' ||
                 line[pre - 1] == '*' || line[pre - 1] == '/');
            uint32_t lit_e = op_s;
            while (lit_e < code_end && is_ident_char(line[lit_e])) ++lit_e;
            if (!risky_prev && is_small_nonneg_int_for_type(line + op_s, lit_e - op_s, cast_kind)) {
              uint32_t aft = lit_e;
              while (aft < code_end && is_space(line[aft])) ++aft;
              const bool safe_after =
                  (aft < code_end) && (line[aft] == ';' || line[aft] == ',' || line[aft] == ')');
              if (safe_after) {
                if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1])) out.put(' ');
                i = op_s;
                continue;
              }
            }
          }
        }
      }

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

    // 7. Clean `~0ULL` / `~0UL` in `return` -> `-1`.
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

    // 8. Clean integer literals (never inside variadic/call args where ULL width may matter).
    if (is_digit(c) && (i == 0u || !is_ident_char(line[i - 1]))) {
      uint32_t j = i;
      while (j < code_end && is_ident_char(line[j])) ++j;
      const uint32_t tok_len = j - i;
      if (call_depth == 0u && slice_equals_ci(line + i, tok_len, "0ULL")) {
        out.put('0');
        prev_was_ident = false;
        i = j;
        continue;
      }
      if (call_depth == 0u && slice_equals_ci(line + i, tok_len, "1ULL")) {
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

    // 9. Identifiers — safe local register-leak renaming.
    if (is_ident_start(c)) {
      const uint32_t id_start = i;
      while (i < code_end && is_ident_char(line[i])) ++i;
      const uint32_t id_len = i - id_start;
      uint32_t p = id_start;
      while (p > 0u && is_space(line[p - 1])) --p;
      const bool is_member =
          (p > 0u && line[p - 1] == '.') ||
          (p >= 2u && line[p - 2] == '-' && line[p - 1] == '>');
      uint32_t q = i;
      while (q < code_end && is_space(line[q])) ++q;
      const bool is_call = (q < code_end && line[q] == '(' && !is_non_call_keyword(line + id_start, id_len));
      bool at_stmt_start = true;
      for (uint32_t b = 0u; b < id_start; ++b) {
        if (!is_space(line[b]) && line[b] != '{' && line[b] != '}' && line[b] != ';') {
          at_stmt_start = false;
          break;
        }
      }
      const bool is_label_def = (q < code_end && line[q] == ':' && at_stmt_start);

      const RenameEntry* re =
          (!is_member && !is_call && !is_label_def) ? renames.find(line + id_start, id_len) : nullptr;
      if (re) {
        out.write(re->to, re->to_len);
      } else if (at_stmt_start && id_len == 8u && slice_equals(line + id_start, 8u, "uint32_t") &&
                 q < code_end && is_ident_start(line[q])) {
        out.write_cstr("unsigned int");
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
// Structured Control-Flow & Single-Stmt Brace Elision Passes
// ============================================================================

struct LineSlice {
  uint32_t start;
  uint32_t len;
};

static constexpr uint32_t kMaxStructLines = 4096u;
static LineSlice g_lines[kMaxStructLines];
static bool g_skip_line[kMaxStructLines];
static constexpr uint32_t kStructScratchCap = 262144u;
static char g_struct_buf[kStructScratchCap];

uint32_t split_lines(const char* src, uint32_t src_len, LineSlice* out_lines, uint32_t max_lines) {
  uint32_t count = 0u;
  uint32_t cur = 0u;
  while (cur < src_len) {
    if (count >= max_lines) return max_lines + 1u;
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

bool is_canary_trap_stmt(const char* trimmed, uint32_t len) {
  if (slice_equals(trimmed, len, "__stack_chk_fail();") ||
      slice_equals(trimmed, len, "__stack_chk_fail( );")) {
    return true;
  }
  if (len >= 21u && slice_equals(trimmed + (len - 19u), 19u, "__stack_chk_fail();")) {
    uint32_t k = 0u;
    if (is_ident_start(trimmed[k])) {
      while (k < len - 19u && is_ident_char(trimmed[k])) ++k;
      while (k < len - 19u && is_space(trimmed[k])) ++k;
      if (k < len - 19u && trimmed[k] == '=') return true;
    }
  }
  return false;
}

void collect_special_labels(
    const char* src,
    const LineSlice* lines,
    uint32_t nlines,
    LabelTargetInfo& info) {
  info.clear();
  for (uint32_t i = 0u; i + 1u < nlines; ++i) {
    uint32_t ts = 0u, tl = 0u;
    trim_line(src + lines[i].start, lines[i].len, &ts, &tl);
    const char* lbl = nullptr;
    uint32_t lbl_len = 0u;
    if (!is_standalone_label_line(src + lines[i].start + ts, tl, &lbl, &lbl_len)) continue;
    uint32_t next = i + 1u;
    while (next < nlines) {
      uint32_t nts = 0u, ntl = 0u;
      trim_line(src + lines[next].start, lines[next].len, &nts, &ntl);
      if (ntl > 0u) break;
      ++next;
    }
    if (next >= nlines) continue;
    uint32_t nts = 0u, ntl = 0u;
    const uint32_t ncmt = find_line_comment(src + lines[next].start, lines[next].len, false);
    trim_line(src + lines[next].start, ncmt, &nts, &ntl);
    const char* ntr = src + lines[next].start + nts;
    if (slice_starts_with(ntr, ntl, "return ") || slice_equals(ntr, ntl, "return;")) {
      if (ntr[ntl - 1] == ';') {
        info.add(lbl, lbl_len, LabelTargetInfo::Kind::kReturn, lines[next].start + nts, ntl);
      }
    } else if (slice_equals(ntr, ntl, "{") && next + 2u < nlines) {
      uint32_t rts = 0u, rtl = 0u, cts = 0u, ctl = 0u;
      trim_line(src + lines[next + 1u].start, lines[next + 1u].len, &rts, &rtl);
      trim_line(src + lines[next + 2u].start, lines[next + 2u].len, &cts, &ctl);
      const char* rtr = src + lines[next + 1u].start + rts;
      if (rtl > 0u && rtr[rtl - 1u] == ';' &&
          (slice_starts_with(rtr, rtl, "return ") || slice_equals(rtr, rtl, "return;")) &&
          slice_equals(src + lines[next + 2u].start + cts, ctl, "}")) {
        info.add(lbl, lbl_len, LabelTargetInfo::Kind::kReturn, lines[next + 1u].start + rts, rtl);
      }
    } else if (is_canary_trap_stmt(ntr, ntl)) {
      info.add(lbl, lbl_len, LabelTargetInfo::Kind::kCanaryTrap, lines[next].start + nts, ntl);
    }
  }
}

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
    if (has_inline_label_prefix(tr, tl)) return false;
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

bool is_single_simple_stmt_body(const char* src, const LineSlice* lines, uint32_t from, uint32_t to) {
  if (from + 1u != to) return false;
  uint32_t ts = 0u, tl = 0u;
  trim_line(src + lines[from].start, lines[from].len, &ts, &tl);
  if (tl < 2u || src[lines[from].start + ts + tl - 1u] != ';') return false;
  const char* tr = src + lines[from].start + ts;
  if (slice_starts_with(tr, tl, "if") || slice_starts_with(tr, tl, "else") ||
      slice_starts_with(tr, tl, "for") || slice_starts_with(tr, tl, "while") ||
      slice_starts_with(tr, tl, "do") || slice_starts_with(tr, tl, "switch")) {
    return false;
  }
  for (uint32_t k = 0u; k < tl; ++k) {
    if (tr[k] == '{' || tr[k] == '}') return false;
  }
  return true;
}

bool prev_nonblank_is_braceless_ctrl(const char* src, const LineSlice* lines, uint32_t idx) {
  for (uint32_t k = idx; k > 0u; --k) {
    uint32_t ts = 0u, tl = 0u;
    trim_line(src + lines[k - 1u].start, lines[k - 1u].len, &ts, &tl);
    if (tl == 0u) continue;
    return is_braceless_ctrl_header(src + lines[k - 1u].start + ts, tl);
  }
  return false;
}

bool body_has_no_nested_break_target(const char* src, const LineSlice* lines, uint32_t from, uint32_t to) {
  for (uint32_t k = from; k < to; ++k) {
    uint32_t ts = 0, tl = 0;
    trim_line(src + lines[k].start, lines[k].len, &ts, &tl);
    const char* tr = src + lines[k].start + ts;
    if (slice_starts_with(tr, tl, "while") || slice_starts_with(tr, tl, "for") ||
        slice_starts_with(tr, tl, "do ") || slice_equals(tr, tl, "do") ||
        slice_starts_with(tr, tl, "do{") || slice_starts_with(tr, tl, "switch")) {
      return false;
    }
  }
  return true;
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

void emit_loop_body_with_breaks(
    const char* src,
    const LineSlice* lines,
    uint32_t from,
    uint32_t to,
    uint32_t extra_spaces,
    const char* exit_lbl,
    uint32_t exit_lbl_len,
    const char* cont_lbl,
    uint32_t cont_lbl_len,
    OutWriter& out) {
  uint32_t k = from;
  while (k < to) {
    if (exit_lbl != nullptr || cont_lbl != nullptr) {
      const char* c_ptr = nullptr;
      uint32_t c_len = 0u;
      const char* g_lbl = nullptr;
      uint32_t g_len = 0u;
      uint32_t g_ind = 0u;
      const uint32_t span = match_if_goto_at(src, lines, to, k, &c_ptr, &c_len, &g_lbl, &g_len, &g_ind);
      if (span > 0u) {
        if (exit_lbl != nullptr && slice_equals_slices(g_lbl, g_len, exit_lbl, exit_lbl_len)) {
          emit_indent(out, g_ind + extra_spaces);
          out.write_cstr("if (");
          out.write(c_ptr, c_len);
          out.write_cstr(") break;\n");
          k += span;
          continue;
        }
        if (cont_lbl != nullptr && slice_equals_slices(g_lbl, g_len, cont_lbl, cont_lbl_len)) {
          emit_indent(out, g_ind + extra_spaces);
          out.write_cstr("if (");
          out.write(c_ptr, c_len);
          out.write_cstr(") continue;\n");
          k += span;
          continue;
        }
      }
      uint32_t ts = 0u, tl = 0u;
      trim_line(src + lines[k].start, lines[k].len, &ts, &tl);
      if (parse_goto_stmt(src + lines[k].start + ts, tl, &g_lbl, &g_len)) {
        if (exit_lbl != nullptr && slice_equals_slices(g_lbl, g_len, exit_lbl, exit_lbl_len)) {
          emit_indent(out, ts + extra_spaces);
          out.write_cstr("break;\n");
          ++k;
          continue;
        }
        if (cont_lbl != nullptr && slice_equals_slices(g_lbl, g_len, cont_lbl, cont_lbl_len)) {
          emit_indent(out, ts + extra_spaces);
          out.write_cstr("continue;\n");
          ++k;
          continue;
        }
      }
    }
    const char* line = src + lines[k].start;
    const uint32_t len = lines[k].len;
    uint32_t ts = 0, tl = 0;
    trim_line(line, len, &ts, &tl);
    if (tl > 0u) emit_indent(out, extra_spaces);
    out.write(line, len);
    out.put('\n');
    ++k;
  }
}


// Parses a single-line `case <int>: <stmt>;` (no fallthrough, no multi-line).
bool parse_single_line_case(
    const char* trimmed,
    uint32_t len,
    int64_t* out_val,
    const char** out_stmt,
    uint32_t* out_stmt_len) {
  if (!slice_starts_with(trimmed, len, "case") || len < 8u || !is_space(trimmed[4])) return false;
  uint32_t i = 4u;
  while (i < len && is_space(trimmed[i])) ++i;
  bool neg = false;
  if (i < len && trimmed[i] == '-') { neg = true; ++i; }
  if (i >= len || !is_digit(trimmed[i])) return false;
  uint64_t uval = 0u;
  if (i + 2u < len && trimmed[i] == '0' && (trimmed[i + 1] == 'x' || trimmed[i + 1] == 'X')) {
    i += 2u;
    if (i >= len || !is_hex_char(trimmed[i])) return false;
    while (i < len && is_hex_char(trimmed[i])) {
      const char c = trimmed[i++];
      uint64_t d = 0u;
      if (c >= '0' && c <= '9') d = static_cast<uint64_t>(c - '0');
      else if (c >= 'a' && c <= 'f') d = static_cast<uint64_t>(10 + (c - 'a'));
      else d = static_cast<uint64_t>(10 + (c - 'A'));
      if (uval > 0x0FFFFFFFFFFFFFFFULL) return false;
      uval = (uval << 4u) | d;
    }
  } else {
    while (i < len && is_digit(trimmed[i])) {
      if (uval > 0x0FFFFFFFFFFFFFFFULL) return false;
      uval = uval * 10u + static_cast<uint64_t>(trimmed[i++] - '0');
    }
  }
  while (i < len && is_space(trimmed[i])) ++i;
  if (i >= len || trimmed[i] != ':') return false;
  ++i;
  while (i < len && is_space(trimmed[i])) ++i;
  if (i >= len || trimmed[len - 1u] != ';') return false;
  // Must be a single statement (no extra `;` or `{` / `}`).
  for (uint32_t k = i; k + 1u < len; ++k) {
    if (trimmed[k] == ';' || trimmed[k] == '{' || trimmed[k] == '}') return false;
  }
  *out_val = neg ? -static_cast<int64_t>(uval) : static_cast<int64_t>(uval);
  *out_stmt = trimmed + i;
  *out_stmt_len = len - i;
  return true;
}

bool parse_single_line_default(
    const char* trimmed,
    uint32_t len,
    const char** out_stmt,
    uint32_t* out_stmt_len) {
  if (!slice_starts_with(trimmed, len, "default")) return false;
  uint32_t i = 7u;
  while (i < len && is_space(trimmed[i])) ++i;
  if (i >= len || trimmed[i] != ':') return false;
  ++i;
  while (i < len && is_space(trimmed[i])) ++i;
  if (i >= len || trimmed[len - 1u] != ';') return false;
  for (uint32_t k = i; k + 1u < len; ++k) {
    if (trimmed[k] == ';' || trimmed[k] == '{' || trimmed[k] == '}') return false;
  }
  *out_stmt = trimmed + i;
  *out_stmt_len = len - i;
  return true;
}

bool parse_dec_or_hex_u64(const char* s, uint32_t len, uint64_t* out_val) {
  if (len == 0u) return false;
  // Strip trailing U/L suffixes
  while (len > 0u && (s[len - 1u] == 'u' || s[len - 1u] == 'U' ||
                      s[len - 1u] == 'l' || s[len - 1u] == 'L')) {
    --len;
  }
  if (len == 0u) return false;
  uint64_t v = 0u;
  if (len >= 3u && s[0] == '0' && (s[1] == 'x' || s[1] == 'X')) {
    for (uint32_t i = 2u; i < len; ++i) {
      const char c = s[i];
      uint64_t d = 0u;
      if (c >= '0' && c <= '9') d = static_cast<uint64_t>(c - '0');
      else if (c >= 'a' && c <= 'f') d = static_cast<uint64_t>(10 + (c - 'a'));
      else if (c >= 'A' && c <= 'F') d = static_cast<uint64_t>(10 + (c - 'A'));
      else return false;
      if (v > 0x0FFFFFFFFFFFFFFFULL) return false;
      v = (v << 4u) | d;
    }
    *out_val = v;
    return true;
  }
  for (uint32_t i = 0u; i < len; ++i) {
    if (!is_digit(s[i])) return false;
    if (v > 0x0FFFFFFFFFFFFFFFULL) return false;
    v = v * 10u + static_cast<uint64_t>(s[i] - '0');
  }
  *out_val = v;
  return true;
}

// Checks if `switch (<var>)` has a proven upper bound [0, *out_max] from a
// preceding bitmask assignment `<var> = ... & (2^k - 1);` or unsigned guard
// `if (<var> > N) return/goto ...;`.
bool infer_switch_var_upper_bound(
    const char* src,
    const LineSlice* lines,
    uint32_t sw_idx,
    const char* sw_var,
    uint32_t sw_var_len,
    uint64_t* out_max) {
  if (sw_var_len == 0u) return false;
  const uint32_t min_k = (sw_idx > 10u) ? (sw_idx - 10u) : 0u;
  for (uint32_t k = sw_idx; k > min_k; --k) {
    const char* line = src + lines[k - 1u].start;
    const uint32_t len = lines[k - 1u].len;
    uint32_t ts = 0u, tl = 0u;
    trim_line(line, len, &ts, &tl);
    if (tl == 0u) continue;
    const char* tr = line + ts;
    if (tr[0] == '{' || tr[0] == '}') break;
    const char* lbl = nullptr;
    uint32_t ll = 0u;
    if (is_standalone_label_line(tr, tl, &lbl, &ll)) break;

    // 1. `<sw_var> = ... & <MASK>;` (with optional outer cast/parens)
    uint32_t ls = 0u, l_len = 0u, rs = 0u, re = 0u;
    if (parse_simple_assign(line, len, &ls, &l_len, &rs, &re) &&
        slice_equals_slices(line + ls, l_len, sw_var, sw_var_len)) {
      // Find top-level `& <MASK>` at the tail of RHS (unwrapping outer cast/parens)
      uint32_t s = rs;
      uint32_t e = re;
      while (e > s && is_space(line[e - 1u])) --e;
      // Strip leading `(type)` cast if present
      if (s < e && line[s] == '(') {
        VarTypeKind ck = VarTypeKind::kUnknown;
        const uint32_t ac = match_scalar_cast(line, e, s, &ck);
        if (ac > 0u) {
          s = ac;
          while (s < e && is_space(line[s])) ++s;
        }
      }
      while (e > s + 1u && line[s] == '(' && find_matching_paren(line, e, s) == e - 1u) {
        ++s; --e;
        while (s < e && is_space(line[s])) ++s;
        while (e > s && is_space(line[e - 1u])) --e;
      }
      // Look for `& <MASK>` at depth 0
      uint32_t depth = 0u;
      for (uint32_t p = e; p > s; --p) {
        const char ch = line[p - 1u];
        if (ch == ')') { ++depth; continue; }
        if (ch == '(' && depth > 0u) { --depth; continue; }
        if (depth == 0u && ch == '&' && (p < 2u || line[p - 2u] != '&')) {
          uint32_t ms = p;
          while (ms < e && is_space(line[ms])) ++ms;
          uint64_t mask = 0u;
          if (parse_dec_or_hex_u64(line + ms, e - ms, &mask) &&
              mask > 0u && mask <= 255u && ((mask & (mask + 1u)) == 0u)) {
            *out_max = mask;
            return true;
          }
          break;
        }
      }
      // Variable was reassigned without a bitmask -> stop searching further back.
      break;
    }

    // 2. `if ( <sw_var> > N ) return ...;` (when unsigned/non-negative)
    if (slice_starts_with(tr, tl, "if") && tl > 6u) {
      uint32_t p = 2u;
      while (p < tl && is_space(tr[p])) ++p;
      if (p < tl && tr[p] == '(') {
        const uint32_t cl = find_matching_paren(tr, tl, p);
        if (cl < tl) {
          uint32_t cs = p + 1u, ce = cl;
          while (cs < ce && is_space(tr[cs])) ++cs;
          while (ce > cs && is_space(tr[ce - 1u])) --ce;
          if (slice_starts_with(tr + cs, ce - cs, "(")) {
            VarTypeKind ck = VarTypeKind::kUnknown;
            const uint32_t ac = match_scalar_cast(tr, ce, cs, &ck);
            if (ac > 0u && (ck == VarTypeKind::kU32 || ck == VarTypeKind::kU64)) {
              cs = ac;
              while (cs < ce && is_space(tr[cs])) ++cs;
            }
          }
          if (slice_starts_with(tr + cs, ce - cs, "") &&
              ce - cs > sw_var_len &&
              slice_equals_slices(tr + cs, sw_var_len, sw_var, sw_var_len)) {
            uint32_t op = cs + sw_var_len;
            while (op < ce && is_space(tr[op])) ++op;
            if (op < ce && tr[op] == '>' && (op + 1u >= ce || tr[op + 1u] != '>')) {
              const bool is_ge = (op + 1u < ce && tr[op + 1u] == '=');
              uint32_t ns = op + (is_ge ? 2u : 1u);
              while (ns < ce && is_space(tr[ns])) ++ns;
              uint64_t bound = 0u;
              if (parse_dec_or_hex_u64(tr + ns, ce - ns, &bound)) {
                const uint64_t maxv = is_ge ? (bound > 0u ? bound - 1u : 0u) : bound;
                if (maxv <= 255u) {
                  // Check if followed on same line or next line by return/goto
                  uint32_t rest = cl + 1u;
                  while (rest < tl && is_space(tr[rest])) ++rest;
                  bool exits = slice_starts_with(tr + rest, tl - rest, "return") ||
                               slice_starts_with(tr + rest, tl - rest, "goto ");
                  if (!exits && rest == tl && k < sw_idx) {
                    uint32_t nts = 0u, ntl = 0u;
                    trim_line(src + lines[k].start, lines[k].len, &nts, &ntl);
                    const char* ntr = src + lines[k].start + nts;
                    exits = slice_starts_with(ntr, ntl, "return") ||
                            slice_starts_with(ntr, ntl, "goto ");
                  }
                  if (exits) {
                    *out_max = maxv;
                    return true;
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  return false;
}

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

  LabelTargetInfo special;
  collect_special_labels(src, g_lines, nlines, special);

  for (uint32_t k = 0u; k < nlines; ++k) g_skip_line[k] = false;

  OutWriter out{out_buf, out_cap > 0u ? (out_cap - 1u) : 0u, 0u, false};
  bool changed = false;

  uint32_t i = 0u;
  while (i < nlines) {
    if (g_skip_line[i]) { ++i; continue; }
    const char* line = src + g_lines[i].start;
    const uint32_t len = g_lines[i].len;
    uint32_t ts = 0, tl = 0;
    trim_line(line, len, &ts, &tl);
    const char* tr = line + ts;

    const char* lbl = nullptr;
    uint32_t lbl_len = 0u;
    if (is_standalone_label_line(tr, tl, &lbl, &lbl_len)) {
      const uint32_t rcnt = refs.ref_count(lbl, lbl_len);
      if (rcnt == 0u) {
        if (i + 1u < nlines) {
          uint32_t nts = 0u, ntl = 0u;
          trim_line(src + g_lines[i + 1u].start, g_lines[i + 1u].len, &nts, &ntl);
          if (is_canary_trap_stmt(src + g_lines[i + 1u].start + nts, ntl) && i > 0u) {
            uint32_t pts = 0u, ptl = 0u;
            trim_line(src + g_lines[i - 1u].start, g_lines[i - 1u].len, &pts, &ptl);
            const char* ptr = src + g_lines[i - 1u].start + pts;
            if (slice_starts_with(ptr, ptl, "return") || slice_starts_with(ptr, ptl, "goto ")) {
              changed = true;
              i += 2u;
              continue;
            }
          }
        }
        changed = true;
        ++i;
        continue;
      }

      // Pattern A3 (unconditional back-edge loop): `loc_L: <body> goto loc_L;` (single-ref, same brace depth)
      if (refs.ref_count(lbl, lbl_len) == 1u) {
        int32_t bal3 = 0;
        uint32_t match_end3 = nlines;
        const uint32_t max_k3 = (i + 120u < nlines) ? (i + 120u) : nlines;
        for (uint32_t k = i + 1u; k < max_k3; ++k) {
          if (g_skip_line[k]) continue;
          const char* kl = src + g_lines[k].start;
          const uint32_t klen = g_lines[k].len;
          uint32_t kts = 0u, ktl = 0u;
          const uint32_t kcmt = find_line_comment(kl, klen, false);
          trim_line(kl, kcmt, &kts, &ktl);
          const char* ktr = kl + kts;
          if (bal3 == 0 && ktl > 0u) {
            const char* gt_lbl = nullptr;
            uint32_t gt_len = 0u;
            if (parse_goto_stmt(ktr, ktl, &gt_lbl, &gt_len) &&
                slice_equals_slices(gt_lbl, gt_len, lbl, lbl_len) &&
                !prev_nonblank_is_braceless_ctrl(src, g_lines, k)) {
              match_end3 = k;
              break;
            }
          }
          int32_t kd = 0, km = 0;
          scan_brace_delta(kl, klen, &kd, &km);
          if (bal3 + km < 0) break;
          bal3 += kd;
        }
        if (match_end3 < nlines && match_end3 > i + 1u) {
          uint32_t body_ind = 4u;
          for (uint32_t k = i + 1u; k < match_end3; ++k) {
            uint32_t kts = 0u, ktl = 0u;
            trim_line(src + g_lines[k].start, g_lines[k].len, &kts, &ktl);
            if (ktl > 0u) { body_ind = kts; break; }
          }
          emit_indent(out, body_ind);
          out.write_cstr("while (1) {\n");
          for (uint32_t k = i + 1u; k < match_end3; ++k) {
            if (g_skip_line[k]) continue;
            const char* kl = src + g_lines[k].start;
            const uint32_t klen = g_lines[k].len;
            uint32_t kts = 0u, ktl = 0u;
            trim_line(kl, klen, &kts, &ktl);
            if (ktl == 0u) { out.put('\n'); continue; }
            out.write_cstr("    ");
            out.write(kl, klen);
            out.put('\n');
          }
          emit_indent(out, body_ind);
          out.write_cstr("}\n");
          changed = true;
          i = match_end3 + 1u;
          continue;
        }
      }

      // Pattern A (do-while): `loc_L: <body> if (cond) goto loc_L;`
      const uint32_t max_j = (i + 250u < nlines) ? (i + 250u) : nlines;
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
          if (!prev_nonblank_is_braceless_ctrl(src, g_lines, j) &&
              is_safe_structured_body(src, g_lines, i + 1u, j, true)) {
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
        const char* exit_lbl = nullptr;
        uint32_t exit_lbl_len = 0u;
        const uint32_t after_loop = found_j + found_span;
        if (after_loop < nlines &&
            body_has_no_nested_break_target(src, g_lines, i + 1u, found_j)) {
          uint32_t ats = 0u, atl = 0u;
          trim_line(src + g_lines[after_loop].start, g_lines[after_loop].len, &ats, &atl);
          is_standalone_label_line(src + g_lines[after_loop].start + ats, atl, &exit_lbl, &exit_lbl_len);
        }
        if (rcnt > 1u) {
          out.write(line, len);
          out.put('\n');
        }
        emit_indent(out, f_ind);
        out.write_cstr("do {\n");
        const char* cont_lbl = (rcnt > 1u && body_has_no_nested_break_target(src, g_lines, i + 1u, found_j)) ? lbl : nullptr;
        const uint32_t cont_len = cont_lbl ? lbl_len : 0u;
        emit_loop_body_with_breaks(src, g_lines, i + 1u, found_j, 4u, exit_lbl, exit_lbl_len, cont_lbl, cont_len, out);
        emit_indent(out, f_ind);
        out.write_cstr("} while (");
        out.write(f_cond, f_cond_len);
        out.write_cstr(");\n");
        changed = true;
        i = after_loop;
        continue;
      }
    }

    // Check `if (cond) goto <target>;` (never rewrite if preceded by a braceless if/else/while/for).
    const char* cond_ptr = nullptr;
    uint32_t cond_len = 0u;
    const char* target_lbl = nullptr;
    uint32_t target_len = 0u;
    uint32_t if_ind = 0u;
    const uint32_t if_span = !prev_nonblank_is_braceless_ctrl(src, g_lines, i)
        ? match_if_goto_at(src, g_lines, nlines, i, &cond_ptr, &cond_len, &target_lbl, &target_len, &if_ind)
        : 0u;
    if (if_span > 0u) {
      const LabelTargetInfo::Entry* sp = special.find(target_lbl, target_len);
      if (sp != nullptr && sp->kind == LabelTargetInfo::Kind::kCanaryTrap &&
          is_pure_rhs(cond_ptr, 0u, cond_len)) {
        changed = true;
        i += if_span;
        continue;
      }

      // Pattern C & B (forward single-reference `loc_Y:`)
      if (refs.ref_count(target_lbl, target_len) == 1u) {
        const uint32_t body_start = i + if_span;
        const uint32_t max_k = (body_start + 250u < nlines) ? (body_start + 250u) : nlines;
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
          // Pattern C (if-else diamond)
          uint32_t gts = 0, gtl = 0;
          trim_line(src + g_lines[lbl_idx - 1u].start, g_lines[lbl_idx - 1u].len, &gts, &gtl);
          const char* end_lbl = nullptr;
          uint32_t end_len = 0u;
          bool did_diamond = false;
          if (lbl_idx >= body_start + 2u &&
              !prev_nonblank_is_braceless_ctrl(src, g_lines, lbl_idx - 1u) &&
              parse_goto_stmt(src + g_lines[lbl_idx - 1u].start + gts, gtl, &end_lbl, &end_len) &&
              is_safe_structured_body(src, g_lines, body_start, lbl_idx - 1u, true)) {
            const uint32_t else_start = lbl_idx + 1u;
            const uint32_t max_e = (else_start + 250u < nlines) ? (else_start + 250u) : nlines;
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

          // Pattern B (forward single jump -> `if (!cond) { <body> }` or braceless 1-stmt)
          if (is_safe_structured_body(src, g_lines, body_start, lbl_idx, true)) {
            if (is_single_simple_stmt_body(src, g_lines, body_start, lbl_idx)) {
              emit_indent(out, if_ind);
              out.write_cstr("if (");
              write_negated_cond(cond_ptr, cond_len, out);
              out.write_cstr(")\n");
              emit_indented_body(src, g_lines, body_start, lbl_idx, 4u, out);
            } else {
              emit_indent(out, if_ind);
              out.write_cstr("if (");
              write_negated_cond(cond_ptr, cond_len, out);
              out.write_cstr(") {\n");
              emit_indented_body(src, g_lines, body_start, lbl_idx, 4u, out);
              emit_indent(out, if_ind);
              out.write_cstr("}\n");
            }
            changed = true;
            i = lbl_idx + 1u;
            continue;
          }
        }
      }

      // Pattern B2: inline single-ref unreachable-from-above short block `if (cond) goto loc_T;`
      if (refs.ref_count(target_lbl, target_len) == 1u &&
          (sp == nullptr || sp->kind != LabelTargetInfo::Kind::kReturn)) {
        uint32_t t_idx = nlines;
        int32_t rel_depth = 0;
        const uint32_t max_t = (i + 300u < nlines) ? (i + 300u) : nlines;
        for (uint32_t k = i + if_span; k < max_t; ++k) {
          if (g_skip_line[k]) continue;
          uint32_t kts = 0u, ktl = 0u;
          trim_line(src + g_lines[k].start, g_lines[k].len, &kts, &ktl);
          const char* kl = nullptr;
          uint32_t kll = 0u;
          if (rel_depth == 0 &&
              is_standalone_label_line(src + g_lines[k].start + kts, ktl, &kl, &kll) &&
              slice_equals_slices(kl, kll, target_lbl, target_len)) {
            t_idx = k;
            break;
          }
          int32_t kd = 0, km = 0;
          scan_brace_delta(src + g_lines[k].start, g_lines[k].len, &kd, &km);
          if (rel_depth + km < 0) break;
          rel_depth += kd;
        }
        if (t_idx < nlines && t_idx + 1u < nlines) {
          bool t_unreach = false;
          for (uint32_t p = t_idx; p > i; --p) {
            if (g_skip_line[p - 1u]) continue;
            uint32_t pts = 0u, ptl = 0u;
            const uint32_t pcmt = find_line_comment(src + g_lines[p - 1u].start, g_lines[p - 1u].len, false);
            trim_line(src + g_lines[p - 1u].start, pcmt, &pts, &ptl);
            if (ptl == 0u) continue;
            const char* ptr = src + g_lines[p - 1u].start + pts;
            if ((slice_starts_with(ptr, ptl, "return ") || slice_equals(ptr, ptl, "return;") ||
                 slice_starts_with(ptr, ptl, "goto ") || is_canary_trap_stmt(ptr, ptl) ||
                 slice_starts_with(ptr, ptl, "exit(")) &&
                !prev_nonblank_is_braceless_ctrl(src, g_lines, p - 1u)) {
              t_unreach = true;
            }
            break;
          }
          if (t_unreach) {
            uint32_t t_end = nlines;
            int32_t tbal = 0;
            const uint32_t t_lim = (t_idx + 1u + 6u < nlines) ? (t_idx + 1u + 6u) : nlines;
            for (uint32_t k = t_idx + 1u; k < t_lim; ++k) {
              if (g_skip_line[k]) break;
              const char* bl = src + g_lines[k].start;
              const uint32_t blen = g_lines[k].len;
              uint32_t bts = 0u, btl = 0u;
              const uint32_t bcmt = find_line_comment(bl, blen, false);
              trim_line(bl, bcmt, &bts, &btl);
              const char* btr = bl + bts;
              if (btl == 0u) continue;
              if (tbal == 0) {
                const char* ilbl = nullptr;
                uint32_t ill = 0u;
                if (is_standalone_label_line(btr, btl, &ilbl, &ill) ||
                    has_inline_label_prefix(btr, btl) ||
                    slice_starts_with(btr, btl, "case ") ||
                    slice_starts_with(btr, btl, "default:") ||
                    slice_starts_with(btr, btl, "switch") ||
                    slice_starts_with(btr, btl, "} while") ||
                    slice_starts_with(btr, btl, "}while") ||
                    slice_starts_with(btr, btl, "do {") ||
                    slice_equals(btr, btl, "do")) {
                  break;
                }
              }
              int32_t bd = 0, bm = 0;
              scan_brace_delta(bl, blen, &bd, &bm);
              if (tbal + bm < 0) break;
              tbal += bd;
              if (tbal == 0 && !prev_nonblank_is_braceless_ctrl(src, g_lines, k)) {
                const char* bgl = nullptr;
                uint32_t bgll = 0u;
                if (slice_starts_with(btr, btl, "return ") || slice_equals(btr, btl, "return;") ||
                    parse_goto_stmt(btr, btl, &bgl, &bgll) ||
                    is_canary_trap_stmt(btr, btl) || slice_starts_with(btr, btl, "exit(")) {
                  t_end = k + 1u;
                  break;
                }
              }
            }
            if (t_end <= t_lim && t_end > t_idx + 1u) {
              emit_indent(out, if_ind);
              out.write_cstr("if (");
              out.write(cond_ptr, cond_len);
              out.write_cstr(") {\n");
              for (uint32_t b = t_idx + 1u; b < t_end; ++b) {
                uint32_t bts = 0u, btl = 0u;
                trim_line(src + g_lines[b].start, g_lines[b].len, &bts, &btl);
                if (btl == 0u) continue;
                emit_indent(out, if_ind + 4u);
                out.write(src + g_lines[b].start + bts, btl);
                out.put('\n');
              }
              emit_indent(out, if_ind);
              out.write_cstr("}\n");
              for (uint32_t s = t_idx; s < t_end; ++s) g_skip_line[s] = true;
              changed = true;
              i += if_span;
              continue;
            }
          }
        }
      }

      // Pattern D (early return)
      if (sp != nullptr && sp->kind == LabelTargetInfo::Kind::kReturn) {
        emit_indent(out, if_ind);
        out.write_cstr("if (");
        out.write(cond_ptr, cond_len);
        out.write_cstr(") ");
        out.write(src + sp->stmt_start, sp->stmt_len);
        out.put('\n');
        changed = true;
        i += if_span;
        continue;
      }
    }


    // Pattern A2 (bottom-tested while):
    //   goto loc_hdr;
    //   loc_body:
    //       <body>
    //   loc_hdr:
    //   if (cond) goto loc_body;
    // -> while (cond) { <body> }
    {
      const char* hdr_lbl = nullptr;
      uint32_t hdr_len = 0u;
      if (i + 3u < nlines &&
          !prev_nonblank_is_braceless_ctrl(src, g_lines, i) &&
          parse_goto_stmt(tr, tl, &hdr_lbl, &hdr_len) &&
          refs.ref_count(hdr_lbl, hdr_len) == 1u) {
        uint32_t bts = 0u, btl = 0u;
        trim_line(src + g_lines[i + 1u].start, g_lines[i + 1u].len, &bts, &btl);
        const char* body_lbl = nullptr;
        uint32_t body_len = 0u;
        if (is_standalone_label_line(src + g_lines[i + 1u].start + bts, btl, &body_lbl, &body_len) &&
            refs.ref_count(body_lbl, body_len) == 1u) {
          const uint32_t max_h = (i + 252u < nlines) ? (i + 252u) : nlines;
          uint32_t hdr_idx = nlines;
          for (uint32_t h = i + 2u; h < max_h; ++h) {
            uint32_t hts = 0u, htl = 0u;
            trim_line(src + g_lines[h].start, g_lines[h].len, &hts, &htl);
            const char* hl = nullptr;
            uint32_t hll = 0u;
            if (is_standalone_label_line(src + g_lines[h].start + hts, htl, &hl, &hll) &&
                slice_equals_slices(hl, hll, hdr_lbl, hdr_len)) {
              hdr_idx = h;
              break;
            }
          }
          if (hdr_idx + 1u < nlines && hdr_idx > i + 2u) {
            const char* wcond = nullptr;
            uint32_t wcond_len = 0u;
            const char* back_lbl = nullptr;
            uint32_t back_len = 0u;
            uint32_t wind = 0u;
            const uint32_t span = match_if_goto_at(
                src, g_lines, nlines, hdr_idx + 1u, &wcond, &wcond_len, &back_lbl, &back_len, &wind);
            if (span > 0u &&
                slice_equals_slices(back_lbl, back_len, body_lbl, body_len) &&
                is_safe_structured_body(src, g_lines, i + 2u, hdr_idx, true)) {
              const char* exit_lbl = nullptr;
              uint32_t exit_lbl_len = 0u;
              const uint32_t after_while = hdr_idx + 1u + span;
              if (after_while < nlines &&
                  body_has_no_nested_break_target(src, g_lines, i + 2u, hdr_idx)) {
                uint32_t ats = 0u, atl = 0u;
                trim_line(src + g_lines[after_while].start, g_lines[after_while].len, &ats, &atl);
                is_standalone_label_line(
                    src + g_lines[after_while].start + ats, atl, &exit_lbl, &exit_lbl_len);
              }
              emit_indent(out, ts);
              out.write_cstr("while (");
              out.write(wcond, wcond_len);
              out.write_cstr(") {\n");
              emit_loop_body_with_breaks(src, g_lines, i + 2u, hdr_idx, 4u, exit_lbl, exit_lbl_len, nullptr, 0u, out);
              emit_indent(out, ts);
              out.write_cstr("}\n");
              changed = true;
              i = after_while;
              continue;
            }
          }
        }
      }
    }

    // Switch optimization (Wave 9):
    //  1. Prune unreachable `case K: <stmt>;` when switch var has proven bound [0, max_val].
    //  2. Prune redundant `case K: <stmt>;` identical to `default: <stmt>;`.
    //  3. Inline `case K: goto loc_R;` / `default: goto loc_R;` when `loc_R` is `Kind::kReturn`.
    //  4. Inline/group `case K: goto loc_XXX;` when all refs to `loc_XXX` are cases in this switch
    //     and `loc_XXX:` is a short linear block after `sw_end`.
    //  5. Rewrite switch exit `goto loc_end;` -> `break;` when `loc_end:` follows `switch`.
    if (slice_starts_with(tr, tl, "switch") && (tl == 6u || is_space(tr[6]) || tr[6] == '(')) {
      int32_t bal = 0;
      bool saw_open = false;
      uint32_t sw_end = nlines;
      const uint32_t max_s = (i + 320u < nlines) ? (i + 320u) : nlines;
      for (uint32_t s = i; s < max_s; ++s) {
        int32_t d = 0, m = 0;
        scan_brace_delta(src + g_lines[s].start, g_lines[s].len, &d, &m);
        if (d > 0) saw_open = true;
        bal += d;
        if (saw_open && bal == 0) {
          sw_end = s;
          break;
        }
      }
      if (sw_end < nlines) {
        const char* sw_var = nullptr;
        uint32_t sw_var_len = 0u;
        {
          uint32_t p = 6u;
          while (p < tl && is_space(tr[p])) ++p;
          if (p < tl && tr[p] == '(') {
            const uint32_t cl = find_matching_paren(tr, tl, p);
            if (cl < tl) {
              uint32_t vs = p + 1u, ve = cl;
              while (vs < ve && is_space(tr[vs])) ++vs;
              while (ve > vs && is_space(tr[ve - 1u])) --ve;
              if (vs < ve && is_ident_start(tr[vs])) {
                uint32_t k = vs;
                while (k < ve && is_ident_char(tr[k])) ++k;
                if (k == ve) { sw_var = tr + vs; sw_var_len = ve - vs; }
              }
            }
          }
        }
        uint64_t sw_max = 0u;
        const bool has_bound = (sw_var != nullptr) &&
            infer_switch_var_upper_bound(src, g_lines, i, sw_var, sw_var_len, &sw_max);

        const char* def_stmt = nullptr;
        uint32_t def_stmt_len = 0u;
        {
          int32_t sw_depth = 0;
          {
            int32_t d0 = 0, m0 = 0;
            scan_brace_delta(line, len, &d0, &m0);
            sw_depth += d0;
          }
          for (uint32_t k = i + 1u; k < sw_end; ++k) {
            int32_t d = 0, m = 0;
            scan_brace_delta(src + g_lines[k].start, g_lines[k].len, &d, &m);
            if (sw_depth == 1) {
              uint32_t kts = 0u, ktl = 0u;
              const uint32_t kcmt = find_line_comment(src + g_lines[k].start, g_lines[k].len, false);
              trim_line(src + g_lines[k].start, kcmt, &kts, &ktl);
              if (parse_single_line_default(src + g_lines[k].start + kts, ktl, &def_stmt, &def_stmt_len)) {
                const char* dgl = nullptr;
                uint32_t dgll = 0u;
                if (parse_goto_stmt(def_stmt, def_stmt_len, &dgl, &dgll)) {
                  const LabelTargetInfo::Entry* dsp = special.find(dgl, dgll);
                  if (dsp != nullptr && dsp->kind == LabelTargetInfo::Kind::kReturn) {
                    def_stmt = src + dsp->stmt_start;
                    def_stmt_len = dsp->stmt_len;
                  }
                }
                break;
              }
            }
            sw_depth += d;
          }
        }

        const char* exit_lbl = nullptr;
        uint32_t exit_len = 0u;
        if (sw_end + 1u < nlines) {
          uint32_t ets = 0u, etl = 0u;
          trim_line(src + g_lines[sw_end + 1u].start, g_lines[sw_end + 1u].len, &ets, &etl);
          is_standalone_label_line(src + g_lines[sw_end + 1u].start + ets, etl, &exit_lbl, &exit_len);
        }

        // Helper to extract an inlineable linear block for `loc_lbl` after `sw_end`.
        struct InlineSwitchBlock {
          bool valid;
          bool unreachable_above;
          uint32_t loc_idx;
          uint32_t body_start;
          uint32_t body_end;
          uint32_t del_end;
          const char* tail_ret;
          uint32_t tail_ret_len;
        };
        auto try_find_inline_block = [&](const char* gl, uint32_t gll) -> InlineSwitchBlock {
          InlineSwitchBlock res{false, false, 0u, 0u, 0u, 0u, nullptr, 0u};
          uint32_t sw_case_hits = 0u;
          {
            int32_t sd = 0;
            for (uint32_t k = i; k < sw_end; ++k) {
              uint32_t kts = 0u, ktl = 0u;
              const uint32_t kcmt = find_line_comment(src + g_lines[k].start, g_lines[k].len, false);
              trim_line(src + g_lines[k].start, kcmt, &kts, &ktl);
              if (sd == 1) {
                int64_t cv = 0;
                const char* cs = nullptr;
                uint32_t cl = 0u;
                const char* cgl = nullptr;
                uint32_t cgll = 0u;
                if (parse_single_line_case(src + g_lines[k].start + kts, ktl, &cv, &cs, &cl) &&
                    parse_goto_stmt(cs, cl, &cgl, &cgll) &&
                    slice_equals_slices(cgl, cgll, gl, gll)) {
                  ++sw_case_hits;
                }
              }
              int32_t d = 0, m = 0;
              scan_brace_delta(src + g_lines[k].start, g_lines[k].len, &d, &m);
              sd += d;
            }
          }
          if (sw_case_hits == 0u) return res;
          const bool exclusive_to_switch = (sw_case_hits == refs.ref_count(gl, gll));

          const uint32_t max_loc = (sw_end + 400u < nlines) ? (sw_end + 400u) : nlines;
          uint32_t loc_idx = nlines;
          for (uint32_t k = sw_end + 1u; k < max_loc; ++k) {
            if (g_skip_line[k]) continue;
            uint32_t kts = 0u, ktl = 0u;
            trim_line(src + g_lines[k].start, g_lines[k].len, &kts, &ktl);
            const char* kl = nullptr;
            uint32_t kll = 0u;
            if (is_standalone_label_line(src + g_lines[k].start + kts, ktl, &kl, &kll) &&
                slice_equals_slices(kl, kll, gl, gll)) {
              loc_idx = k;
              break;
            }
          }
          if (loc_idx >= nlines || loc_idx + 1u >= nlines) return res;

          // Check if unreachable from above (preceded by unconditional return/goto).
          bool unreach = false;
          for (uint32_t p = loc_idx; p > sw_end; --p) {
            if (g_skip_line[p - 1u]) continue;
            uint32_t pts = 0u, ptl = 0u;
            trim_line(src + g_lines[p - 1u].start, g_lines[p - 1u].len, &pts, &ptl);
            if (ptl == 0u) continue;
            const char* ptr = src + g_lines[p - 1u].start + pts;
            if ((slice_starts_with(ptr, ptl, "return ") || slice_equals(ptr, ptl, "return;") ||
                 slice_starts_with(ptr, ptl, "goto ")) &&
                !prev_nonblank_is_braceless_ctrl(src, g_lines, p - 1u)) {
              unreach = true;
            }
            break;
          }

          const bool can_delete = (unreach && exclusive_to_switch);
          const uint32_t max_len = can_delete ? 16u : (exclusive_to_switch ? 12u : 8u);
          const uint32_t limit = (loc_idx + 1u + max_len < nlines) ? (loc_idx + 1u + max_len) : nlines;
          int32_t bbal = 0;
          for (uint32_t k = loc_idx + 1u; k < limit; ++k) {
            if (g_skip_line[k]) return res;
            const char* bl = src + g_lines[k].start;
            const uint32_t blen = g_lines[k].len;
            uint32_t bts = 0u, btl = 0u;
            const uint32_t bcmt = find_line_comment(bl, blen, false);
            trim_line(bl, bcmt, &bts, &btl);
            const char* btr = bl + bts;
            if (btl == 0u) continue;
            if (bbal == 0) {
              const char* ilbl = nullptr;
              uint32_t ill = 0u;
              if (is_standalone_label_line(btr, btl, &ilbl, &ill)) {
                const LabelTargetInfo::Entry* isp = special.find(ilbl, ill);
                if (isp != nullptr && isp->kind == LabelTargetInfo::Kind::kReturn) {
                  res.valid = true;
                  res.unreachable_above = can_delete;
                  res.loc_idx = loc_idx;
                  res.body_start = loc_idx + 1u;
                  res.body_end = k;
                  res.del_end = k;
                  res.tail_ret = src + isp->stmt_start;
                  res.tail_ret_len = isp->stmt_len;
                  return res;
                }
                // Allow falling through intermediate labels; the emission loop skips label lines
                // and `g_skip_line` stops before deleting any label still referenced elsewhere.
                continue;
              }
              if (has_inline_label_prefix(btr, btl)) return res;
              if (slice_starts_with(btr, btl, "case ") || slice_starts_with(btr, btl, "default:") ||
                  slice_starts_with(btr, btl, "switch")) {
                return res;
              }
            }
            int32_t bd = 0, bm = 0;
            scan_brace_delta(bl, blen, &bd, &bm);
            if (bbal + bm < 0) return res;
            bbal += bd;
            if (bbal == 0 && !prev_nonblank_is_braceless_ctrl(src, g_lines, k)) {
              const char* bgl = nullptr;
              uint32_t bgll = 0u;
              if (slice_starts_with(btr, btl, "return ") || slice_equals(btr, btl, "return;") ||
                  slice_equals(btr, btl, "break;") || parse_goto_stmt(btr, btl, &bgl, &bgll)) {
                res.valid = true;
                res.unreachable_above = can_delete;
                res.loc_idx = loc_idx;
                res.body_start = loc_idx + 1u;
                res.body_end = k + 1u;
                res.del_end = k + 1u;
                return res;
              }
            }
          }
          return res;
        };

        bool will_modify = false;
        {
          int32_t sw_depth = 0;
          for (uint32_t k = i; k < sw_end; ++k) {
            uint32_t kts = 0u, ktl = 0u;
            const uint32_t kcmt = find_line_comment(src + g_lines[k].start, g_lines[k].len, false);
            trim_line(src + g_lines[k].start, kcmt, &kts, &ktl);
            const char* ktr = src + g_lines[k].start + kts;
            if (sw_depth == 1) {
              int64_t cval = 0;
              const char* cstmt = nullptr;
              uint32_t clen = 0u;
              if (parse_single_line_case(ktr, ktl, &cval, &cstmt, &clen)) {
                const char* cgl = nullptr;
                uint32_t cgll = 0u;
                if (parse_goto_stmt(cstmt, clen, &cgl, &cgll)) {
                  const LabelTargetInfo::Entry* csp = special.find(cgl, cgll);
                  if ((csp != nullptr && csp->kind == LabelTargetInfo::Kind::kReturn) ||
                      try_find_inline_block(cgl, cgll).valid) {
                    will_modify = true;
                    break;
                  }
                }
                if ((has_bound && (cval < 0 || static_cast<uint64_t>(cval) > sw_max)) ||
                    (def_stmt != nullptr && slice_equals_slices(cstmt, clen, def_stmt, def_stmt_len))) {
                  will_modify = true;
                  break;
                }
              } else if (parse_single_line_default(ktr, ktl, &cstmt, &clen)) {
                const char* dgl = nullptr;
                uint32_t dgll = 0u;
                if (parse_goto_stmt(cstmt, clen, &dgl, &dgll)) {
                  const LabelTargetInfo::Entry* dsp = special.find(dgl, dgll);
                  if (dsp != nullptr && dsp->kind == LabelTargetInfo::Kind::kReturn) {
                    will_modify = true;
                    break;
                  }
                }
              }
              const char* gl = nullptr;
              uint32_t gll = 0u;
              if (exit_lbl != nullptr && parse_goto_stmt(ktr, ktl, &gl, &gll) &&
                  slice_equals_slices(gl, gll, exit_lbl, exit_len)) {
                will_modify = true;
                break;
              }
            }
            int32_t d = 0, m = 0;
            scan_brace_delta(src + g_lines[k].start, g_lines[k].len, &d, &m);
            sw_depth += d;
          }
        }

        if (will_modify) {
          bool case_handled[320];
          const uint32_t sw_span = sw_end - i;
          for (uint32_t c = 0u; c < 320u; ++c) case_handled[c] = false;

          out.write(line, len);
          out.put('\n');
          int32_t sw_depth = 0;
          {
            int32_t d = 0, m = 0;
            scan_brace_delta(line, len, &d, &m);
            sw_depth += d;
          }
          for (uint32_t k = i + 1u; k < sw_end; ++k) {
            if ((k - i) < sw_span && (k - i) < 320u && case_handled[k - i]) continue;
            const char* kl = src + g_lines[k].start;
            const uint32_t klen = g_lines[k].len;
            uint32_t kts = 0u, ktl = 0u;
            const uint32_t kcmt = find_line_comment(kl, klen, false);
            trim_line(kl, kcmt, &kts, &ktl);
            const char* ktr = kl + kts;
            if (sw_depth == 1) {
              int64_t cval = 0;
              const char* cstmt = nullptr;
              uint32_t clen = 0u;
              if (parse_single_line_case(ktr, ktl, &cval, &cstmt, &clen)) {
                if (has_bound && (cval < 0 || static_cast<uint64_t>(cval) > sw_max)) {
                  continue;
                }
                const char* cgl = nullptr;
                uint32_t cgll = 0u;
                if (parse_goto_stmt(cstmt, clen, &cgl, &cgll)) {
                  const LabelTargetInfo::Entry* csp = special.find(cgl, cgll);
                  if (csp != nullptr && csp->kind == LabelTargetInfo::Kind::kReturn) {
                    if (def_stmt != nullptr &&
                        slice_equals_slices(src + csp->stmt_start, csp->stmt_len, def_stmt, def_stmt_len)) {
                      continue;
                    }
                    const uint32_t prefix_len = static_cast<uint32_t>(cstmt - kl);
                    out.write(kl, prefix_len);
                    out.write(src + csp->stmt_start, csp->stmt_len);
                    out.put('\n');
                    continue;
                  }
                  if (def_stmt != nullptr && slice_equals_slices(cstmt, clen, def_stmt, def_stmt_len)) {
                    continue;
                  }
                  const InlineSwitchBlock blk = try_find_inline_block(cgl, cgll);
                  if (blk.valid) {
                    // Emit this case label and group any other cases jumping to the same label.
                    const uint32_t prefix_len = static_cast<uint32_t>(cstmt - kl);
                    out.write(kl, prefix_len);
                    out.put('\n');
                    for (uint32_t m = k + 1u; m < sw_end; ++m) {
                      if ((m - i) >= 320u) break;
                      uint32_t mts = 0u, mtl = 0u;
                      trim_line(src + g_lines[m].start, g_lines[m].len, &mts, &mtl);
                      int64_t mval = 0;
                      const char* mstmt = nullptr;
                      uint32_t mlen = 0u;
                      const char* mgl = nullptr;
                      uint32_t mgll = 0u;
                      if (parse_single_line_case(src + g_lines[m].start + mts, mtl, &mval, &mstmt, &mlen) &&
                          parse_goto_stmt(mstmt, mlen, &mgl, &mgll) &&
                          slice_equals_slices(mgl, mgll, cgl, cgll)) {
                        case_handled[m - i] = true;
                        out.write(src + g_lines[m].start, static_cast<uint32_t>(mstmt - (src + g_lines[m].start)));
                        out.put('\n');
                      }
                    }
                    emit_indent(out, kts);
                    out.write_cstr("{\n");
                    for (uint32_t b = blk.body_start; b < blk.body_end; ++b) {
                      const char* bl = src + g_lines[b].start;
                      const uint32_t blen = g_lines[b].len;
                      uint32_t bts = 0u, btl = 0u;
                      trim_line(bl, blen, &bts, &btl);
                      if (btl == 0u) continue;
                      const char* blbl = nullptr;
                      uint32_t blbl_len = 0u;
                      if (is_standalone_label_line(bl + bts, btl, &blbl, &blbl_len)) continue;
                      const char* bgl = nullptr;
                      uint32_t bgll = 0u;
                      if (exit_lbl != nullptr && parse_goto_stmt(bl + bts, btl, &bgl, &bgll) &&
                          slice_equals_slices(bgl, bgll, exit_lbl, exit_len)) {
                        emit_indent(out, kts + 4u);
                        out.write_cstr("break;\n");
                        continue;
                      }
                      emit_indent(out, kts + 4u);
                      out.write(bl + bts, btl);
                      out.put('\n');
                    }
                    if (blk.tail_ret != nullptr) {
                      emit_indent(out, kts + 4u);
                      out.write(blk.tail_ret, blk.tail_ret_len);
                      out.put('\n');
                    }
                    emit_indent(out, kts);
                    out.write_cstr("}\n");
                    if (blk.unreachable_above) {
                      for (uint32_t s = blk.loc_idx; s < blk.del_end; ++s) {
                        if (s > blk.loc_idx) {
                          uint32_t sts = 0u, stl = 0u;
                          trim_line(src + g_lines[s].start, g_lines[s].len, &sts, &stl);
                          const char* slbl = nullptr;
                          uint32_t slbl_len = 0u;
                          if (is_standalone_label_line(src + g_lines[s].start + sts, stl, &slbl, &slbl_len) &&
                              refs.ref_count(slbl, slbl_len) > 0u) {
                            break;
                          }
                        }
                        g_skip_line[s] = true;
                      }
                    }
                    continue;
                  }
                }
                if (def_stmt != nullptr && slice_equals_slices(cstmt, clen, def_stmt, def_stmt_len)) {
                  continue;
                }
              } else if (parse_single_line_default(ktr, ktl, &cstmt, &clen)) {
                const char* dgl = nullptr;
                uint32_t dgll = 0u;
                if (parse_goto_stmt(cstmt, clen, &dgl, &dgll)) {
                  const LabelTargetInfo::Entry* dsp = special.find(dgl, dgll);
                  if (dsp != nullptr && dsp->kind == LabelTargetInfo::Kind::kReturn) {
                    const uint32_t prefix_len = static_cast<uint32_t>(cstmt - kl);
                    out.write(kl, prefix_len);
                    out.write(src + dsp->stmt_start, dsp->stmt_len);
                    out.put('\n');
                    continue;
                  }
                }
              }
              const char* gl = nullptr;
              uint32_t gll = 0u;
              if (exit_lbl != nullptr && parse_goto_stmt(ktr, ktl, &gl, &gll) &&
                  slice_equals_slices(gl, gll, exit_lbl, exit_len)) {
                emit_indent(out, kts);
                out.write_cstr("break;\n");
                continue;
              }
            }
            out.write(kl, klen);
            out.put('\n');
            int32_t d = 0, m = 0;
            scan_brace_delta(kl, klen, &d, &m);
            sw_depth += d;
          }
          out.write(src + g_lines[sw_end].start, g_lines[sw_end].len);
          out.put('\n');
          changed = true;
          i = sw_end + 1u;
          continue;
        }
      }
    }

    // Pattern D0: fallthrough `goto loc_X;` immediately followed by `loc_X:` -> elide goto
    const char* unc_lbl = nullptr;
    uint32_t unc_len = 0u;
    if (!prev_nonblank_is_braceless_ctrl(src, g_lines, i) &&
        parse_goto_stmt(tr, tl, &unc_lbl, &unc_len)) {
      uint32_t nxt = i + 1u;
      while (nxt < nlines) {
        if (!g_skip_line[nxt]) {
          uint32_t nts = 0u, ntl = 0u;
          trim_line(src + g_lines[nxt].start, g_lines[nxt].len, &nts, &ntl);
          if (ntl > 0u) break;
        }
        ++nxt;
      }
      if (nxt < nlines) {
        uint32_t nts = 0u, ntl = 0u;
        trim_line(src + g_lines[nxt].start, g_lines[nxt].len, &nts, &ntl);
        const char* nl_lbl = nullptr;
        uint32_t nl_len = 0u;
        if (is_standalone_label_line(src + g_lines[nxt].start + nts, ntl, &nl_lbl, &nl_len) &&
            slice_equals_slices(unc_lbl, unc_len, nl_lbl, nl_len)) {
          changed = true;
          ++i;
          continue;
        }
      }
    }

    // Pattern D (unconditional `goto loc_R;` -> `return expr;`)
    unc_lbl = nullptr;
    unc_len = 0u;
    if (parse_goto_stmt(tr, tl, &unc_lbl, &unc_len)) {
      const LabelTargetInfo::Entry* sp = special.find(unc_lbl, unc_len);
      if (sp != nullptr && sp->kind == LabelTargetInfo::Kind::kReturn) {
        emit_indent(out, ts);
        out.write(src + sp->stmt_start, sp->stmt_len);
        out.put('\n');
        changed = true;
        ++i;
        continue;
      }
    }

    // Standalone `if (pure_cond) __stack_chk_fail();` -> elide
    if (slice_starts_with(tr, tl, "if") && tl >= 20u &&
        slice_equals(tr + (tl - 19u), 19u, "__stack_chk_fail();")) {
      uint32_t p = 2u;
      while (p < tl && is_space(tr[p])) ++p;
      if (p < tl && tr[p] == '(') {
        const uint32_t cl = find_matching_paren(tr, tl, p);
        if (cl < tl && is_pure_rhs(tr, p + 1u, cl)) {
          changed = true;
          ++i;
          continue;
        }
      }
    }

    out.write(line, len);
    out.put('\n');
    ++i;
  }

  if (out.overflow || !changed) return false;
  out_buf[out.pos] = '\0';

  // Safety invariant 0: verify brace balance in out_buf never goes negative and ends at 0.
  {
    int32_t obal = 0;
    bool in_str = false, in_chr = false, in_blk = false, in_lcmt = false;
    for (uint32_t p = 0u; p < out.pos; ++p) {
      const char ch = out_buf[p];
      if (in_lcmt) { if (ch == '\n') in_lcmt = false; continue; }
      if (in_blk) { if (ch == '*' && p + 1u < out.pos && out_buf[p + 1u] == '/') { in_blk = false; ++p; } continue; }
      if (in_str) { if (ch == '\\' && p + 1u < out.pos) ++p; else if (ch == '"') in_str = false; continue; }
      if (in_chr) { if (ch == '\\' && p + 1u < out.pos) ++p; else if (ch == '\'') in_chr = false; continue; }
      if (ch == '"') { in_str = true; continue; }
      if (ch == '\'') { in_chr = true; continue; }
      if (ch == '/' && p + 1u < out.pos) {
        if (out_buf[p + 1u] == '/') { in_lcmt = true; ++p; continue; }
        if (out_buf[p + 1u] == '*') { in_blk = true; ++p; continue; }
      }
      if (ch == '{') ++obal;
      else if (ch == '}') {
        --obal;
        if (obal < 0) return false;
      }
    }
    if (obal != 0) return false;
  }

  // Safety invariant: verify no `goto L;` in out_buf lost its label definition `L:`.
  {
    const uint32_t out_nlines = split_lines(out_buf, out.pos, g_lines, kMaxStructLines);
    if (out_nlines > kMaxStructLines) return false;
    GotoLabelTable out_gotos;
    collect_goto_refs_from_lines(out_buf, g_lines, out_nlines, out_gotos);
    if (out_gotos.saturated) return false;
    for (uint32_t gi = 0u; gi < out_gotos.count; ++gi) {
      const char* gname = out_gotos.entries[gi].name;
      const uint32_t glen = out_gotos.entries[gi].name_len;
      bool found_def = false;
      for (uint32_t li = 0u; li < out_nlines; ++li) {
        uint32_t lts = 0u, ltl = 0u;
        trim_line(out_buf + g_lines[li].start, g_lines[li].len, &lts, &ltl);
        const char* ltr = out_buf + g_lines[li].start + lts;
        const char* dname = nullptr;
        uint32_t dlen = 0u;
        if (is_standalone_label_line(ltr, ltl, &dname, &dlen) &&
            slice_equals_slices(dname, dlen, gname, glen)) {
          found_def = true;
          break;
        }
        if (ltl > glen && slice_equals_slices(ltr, glen, gname, glen)) {
          uint32_t q = glen;
          while (q < ltl && is_space(ltr[q])) ++q;
          if (q < ltl && ltr[q] == ':' && (q + 1u >= ltl || ltr[q + 1u] != ':')) {
            found_def = true;
            break;
          }
        }
      }
      if (!found_def) return false;
    }
  }

  *out_len = out.pos;
  return true;
}

// Elides `{` and `}` around single-statement `if (...)`, `else if (...)`, and `else` blocks
// (saves 2 bodyLines per occurrence; never touches `do` or nested `if`/`for`/`while`/`switch`).
bool elide_single_stmt_braces(
    const char* src,
    uint32_t src_len,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  const uint32_t nlines = split_lines(src, src_len, g_lines, kMaxStructLines);
  if (nlines < 3u || nlines > kMaxStructLines) return false;

  OutWriter out{out_buf, out_cap > 0u ? (out_cap - 1u) : 0u, 0u, false};
  bool changed = false;

  uint32_t i = 0u;
  while (i < nlines) {
    const char* line = src + g_lines[i].start;
    const uint32_t len = g_lines[i].len;
    uint32_t ts = 0u, tl = 0u;
    trim_line(line, len, &ts, &tl);
    const char* tr = line + ts;

    // Form 1 (3 lines): `if (cond) {\n    stmt;\n}` or `else {\n    stmt;\n}`
    if (i + 2u < nlines && tl >= 2u && tr[tl - 1u] == '{') {
      const bool is_if_or_else =
          slice_starts_with(tr, tl, "if") ||
          slice_starts_with(tr, tl, "else if") ||
          slice_starts_with(tr, tl, "while") ||
          (slice_starts_with(tr, tl, "else") && (tl == 5u || is_space(tr[4]) || tr[4] == '{'));
      if (is_if_or_else && is_single_simple_stmt_body(src, g_lines, i + 1u, i + 2u)) {
        uint32_t cts = 0u, ctl = 0u;
        trim_line(src + g_lines[i + 2u].start, g_lines[i + 2u].len, &cts, &ctl);
        if (ctl == 1u && src[g_lines[i + 2u].start + cts] == '}') {
          uint32_t head_end = tl - 1u;
          while (head_end > 0u && is_space(tr[head_end - 1u])) --head_end;
          out.write(line, ts + head_end);
          out.put('\n');
          out.write(src + g_lines[i + 1u].start, g_lines[i + 1u].len);
          out.put('\n');
          changed = true;
          i += 3u;
          continue;
        }
      }
    }

    // Form 2 (4 lines): `if (cond)\n{\n    stmt;\n}` or `else\n{\n    stmt;\n}`
    if (i + 3u < nlines && tl >= 2u && tr[tl - 1u] != '{' && tr[tl - 1u] != ';') {
      const bool is_if_or_else =
          slice_equals(tr, tl, "else") ||
          ((slice_starts_with(tr, tl, "if") || slice_starts_with(tr, tl, "else if") ||
            slice_starts_with(tr, tl, "while")) &&
           tr[tl - 1u] == ')');
      if (is_if_or_else) {
        uint32_t ots = 0u, otl = 0u, cts = 0u, ctl = 0u;
        trim_line(src + g_lines[i + 1u].start, g_lines[i + 1u].len, &ots, &otl);
        trim_line(src + g_lines[i + 3u].start, g_lines[i + 3u].len, &cts, &ctl);
        if (otl == 1u && src[g_lines[i + 1u].start + ots] == '{' &&
            ctl == 1u && src[g_lines[i + 3u].start + cts] == '}' &&
            is_single_simple_stmt_body(src, g_lines, i + 2u, i + 3u)) {
          out.write(line, len);
          out.put('\n');
          out.write(src + g_lines[i + 2u].start, g_lines[i + 2u].len);
          out.put('\n');
          changed = true;
          i += 4u;
          continue;
        }
      }
    }

    out.write(line, len);
    out.put('\n');
    ++i;
  }

  if (out.overflow || !changed) return false;
  out_buf[out.pos] = '\0';
  *out_len = out.pos;
  return true;
}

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


static bool parse_mergeable_local_decl(
    const char* line,
    uint32_t len,
    uint32_t* out_indent,
    uint32_t* out_type_s,
    uint32_t* out_type_l,
    uint32_t* out_decl_s,
    uint32_t* out_decl_l) {
  uint32_t ts = 0u, tl = 0u;
  trim_line(line, len, &ts, &tl);
  if (tl < 5u || line[ts + tl - 1u] != ';') return false;
  for (uint32_t k = ts; k < ts + tl; ++k) {
    const char ch = line[k];
    if (ch == '*' || ch == '[' || ch == ']' || ch == ',' || ch == '(' || ch == ')' ||
        ch == '/' || ch == '"' || ch == '\'' || ch == '{' || ch == '}' || ch == '#') {
      return false;
    }
  }
  const char* p = line + ts;
  if (slice_starts_with(p, tl, "return ") || slice_starts_with(p, tl, "goto ") ||
      slice_starts_with(p, tl, "extern ") || slice_starts_with(p, tl, "static ") ||
      slice_starts_with(p, tl, "typedef ") || slice_starts_with(p, tl, "const ") ||
      slice_starts_with(p, tl, "struct ") || slice_starts_with(p, tl, "enum ") ||
      slice_starts_with(p, tl, "union ")) {
    return false;
  }
  VarTypeKind kind = VarTypeKind::kUnknown;
  uint32_t type_end = 0u;
  uint32_t rel_type_end = 0u;
  if (!parse_leading_decl_type(line + ts, tl - 1u, &rel_type_end, &kind)) return false;
  type_end = ts + rel_type_end;
  if (kind == VarTypeKind::kPointer || kind == VarTypeKind::kUnknown) return false;
  uint32_t ns = type_end;
  while (ns < ts + tl - 1u && is_space(line[ns])) ++ns;
  if (ns >= ts + tl - 1u || !is_ident_start(line[ns])) return false;
  uint32_t ne = ns;
  while (ne < ts + tl - 1u && is_ident_char(line[ne])) ++ne;
  uint32_t rest = ne;
  while (rest < ts + tl - 1u && is_space(line[rest])) ++rest;
  if (rest < ts + tl - 1u) {
    if (line[rest] != '=') return false;
    uint32_t vs = rest + 1u;
    while (vs < ts + tl - 1u && is_space(line[vs])) ++vs;
    if (vs >= ts + tl - 1u) return false;
    if (line[vs] == '-') ++vs;
    if (vs >= ts + tl - 1u || !is_digit(line[vs])) return false;
    while (vs < ts + tl - 1u && (is_ident_char(line[vs]) || line[vs] == '.')) ++vs;
    while (vs < ts + tl - 1u && is_space(line[vs])) ++vs;
    if (vs != ts + tl - 1u) return false;
  }
  *out_indent = ts;
  *out_type_s = ts;
  *out_type_l = type_end - ts;
  *out_decl_s = ns;
  *out_decl_l = (ts + tl - 1u) - ns;
  return true;
}


static bool parse_simple_var_copy(const char* line, uint32_t len,
                                  uint32_t* ind, uint32_t* ls, uint32_t* ll,
                                  uint32_t* rs, uint32_t* rl) {
  uint32_t ts = 0u, tl = 0u;
  trim_line(line, len, &ts, &tl);
  if (tl < 5u || line[ts + tl - 1u] != ';') return false;
  uint32_t p = ts;
  if (!is_ident_start(line[p])) return false;
  const uint32_t lhs_s = p;
  while (p < ts + tl - 1u && is_ident_char(line[p])) ++p;
  const uint32_t lhs_l = p - lhs_s;
  while (p < ts + tl - 1u && is_space(line[p])) ++p;
  if (p >= ts + tl - 1u || line[p] != '=' || (p + 1u < ts + tl - 1u && line[p + 1u] == '=')) return false;
  ++p;
  while (p < ts + tl - 1u && is_space(line[p])) ++p;
  if (p >= ts + tl - 1u || !is_ident_start(line[p])) return false;
  const uint32_t rhs_s = p;
  while (p < ts + tl - 1u && is_ident_char(line[p])) ++p;
  const uint32_t rhs_l = p - rhs_s;
  while (p < ts + tl - 1u && is_space(line[p])) ++p;
  if (p != ts + tl - 1u) return false;
  *ind = ts; *ls = lhs_s; *ll = lhs_l; *rs = rhs_s; *rl = rhs_l;
  return true;
}

static bool ident_in_slice(const char* s, uint32_t len, const char* id, uint32_t id_len) {
  if (id_len == 0u || len < id_len) return false;
  for (uint32_t k = 0u; k + id_len <= len; ++k) {
    if (slice_equals_slices(s + k, id_len, id, id_len)) {
      const bool lb = (k == 0u || !is_ident_char(s[k - 1u]));
      const bool rb = (k + id_len == len || !is_ident_char(s[k + id_len]));
      if (lb && rb) return true;
    }
  }
  return false;
}

static bool compact_decls_and_trailing_continue(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len) {
  const uint32_t nlines = split_lines(src, src_len, g_lines, kMaxStructLines);
  if (nlines == 0u) return false;
  OutWriter out{dst, dst_cap - 1u, 0u, false};
  bool any_changed = false;

  for (uint32_t i = 0u; i < nlines; ++i) {
    const char* line = src + g_lines[i].start;
    const uint32_t len = g_lines[i].len;
    const bool has_nl = (g_lines[i].start + g_lines[i].len < src_len && src[g_lines[i].start + g_lines[i].len] == '\n');
    uint32_t ts = 0u, tl = 0u;
    trim_line(line, len, &ts, &tl);

    if (slice_equals(line + ts, tl, "continue;") &&
        !prev_nonblank_is_braceless_ctrl(src, g_lines, i)) {
      uint32_t nxt = i + 1u;
      while (nxt < nlines) {
        uint32_t nts = 0u, ntl = 0u;
        trim_line(src + g_lines[nxt].start, g_lines[nxt].len, &nts, &ntl);
        if (ntl > 0u) {
          if (slice_equals(src + g_lines[nxt].start + nts, ntl, "}") && nts < ts) {
            any_changed = true;
            goto skip_this_line;
          }
          break;
        }
        ++nxt;
      }
    }



    // 2. Fold 4-line do-while parallel copy:
    //    t1 = expr1; t2 = expr2; a = t1; b = t2; } while (... t2 ...);
    if (i + 5u < nlines) {
      uint32_t l1s = 0u, l1l = 0u, r1s = 0u, r1e = 0u;
      uint32_t l2s = 0u, l2l = 0u, r2s = 0u, r2e = 0u;
      uint32_t c1ind = 0u, a_s = 0u, a_l = 0u, ct1_s = 0u, ct1_l = 0u;
      uint32_t c2ind = 0u, b_s = 0u, b_l = 0u, ct2_s = 0u, ct2_l = 0u;
      const char* l2 = src + g_lines[i + 1u].start;
      const uint32_t l2len = g_lines[i + 1u].len;
      const char* l3 = src + g_lines[i + 2u].start;
      const uint32_t l3len = g_lines[i + 2u].len;
      const char* l4 = src + g_lines[i + 3u].start;
      const uint32_t l4len = g_lines[i + 3u].len;
      const char* l5 = src + g_lines[i + 4u].start;
      const uint32_t l5len = g_lines[i + 4u].len;
      const char* l6 = src + g_lines[i + 5u].start;
      const uint32_t l6len = g_lines[i + 5u].len;
      uint32_t l5ts = 0u, l5tl = 0u, l6ts = 0u, l6tl = 0u;
      trim_line(l5, l5len, &l5ts, &l5tl);
      trim_line(l6, l6len, &l6ts, &l6tl);
      if (slice_equals(l5 + l5ts, l5tl, "}") &&
          slice_starts_with(l6 + l6ts, l6tl, "while (") &&
          parse_simple_assign(line, len, &l1s, &l1l, &r1s, &r1e) &&
          parse_simple_assign(l2, l2len, &l2s, &l2l, &r2s, &r2e) &&
          parse_simple_var_copy(l3, l3len, &c1ind, &a_s, &a_l, &ct1_s, &ct1_l) &&
          parse_simple_var_copy(l4, l4len, &c2ind, &b_s, &b_l, &ct2_s, &ct2_l) &&
          l1s == c1ind && l2s == c1ind && c2ind == c1ind &&
          slice_equals_slices(line + l1s, l1l, l3 + ct1_s, ct1_l) &&
          slice_equals_slices(l2 + l2s, l2l, l4 + ct2_s, ct2_l) &&
          !slice_equals_slices(line + l1s, l1l, l3 + a_s, a_l) &&
          !slice_equals_slices(l2 + l2s, l2l, l4 + b_s, b_l) &&
          !slice_equals_slices(l3 + a_s, a_l, l4 + b_s, b_l) &&
          !ident_in_slice(l2 + r2s, r2e - r2s, l3 + a_s, a_l) &&
          !ident_in_slice(l2 + r2s, r2e - r2s, line + l1s, l1l) &&
          !ident_in_slice(l6 + l6ts, l6tl, line + l1s, l1l) &&
          is_pure_rhs(line, r1s, r1e) && is_pure_rhs(l2, r2s, r2e)) {
        // Ensure t1 and t2 are not used anywhere after line i+5 except possibly `x = t1;` right after while!
        bool t2_used_after = false;
        bool t1_used_after = false;
        for (uint32_t k = i + 6u; k < nlines; ++k) {
          const char* kl = src + g_lines[k].start;
          const uint32_t klen = g_lines[k].len;
          if (ident_in_slice(kl, klen, l2 + l2s, l2l)) { t2_used_after = true; break; }
          if (ident_in_slice(kl, klen, line + l1s, l1l)) { t1_used_after = true; }
        }
        // Only fold if t2 is never used after while, and t1 is either never used after while or only in next line `ret = t1;`
        bool t1_ok = !t1_used_after;
        if (t1_used_after && i + 6u < nlines) {
          bool used_later = false;
          for (uint32_t k = i + 7u; k < nlines; ++k) {
            if (ident_in_slice(src + g_lines[k].start, g_lines[k].len, line + l1s, l1l)) {
              used_later = true;
              break;
            }
          }
          if (!used_later) t1_ok = true;
        }
        if (!t2_used_after && t1_ok) {
          any_changed = true;
          emit_indent(out, c1ind);
          out.write(l3 + a_s, a_l);
          out.write_cstr(" = ");
          out.write(line + r1s, r1e - r1s);
          out.write_cstr(";\n");
          emit_indent(out, c1ind);
          out.write(l4 + b_s, b_l);
          out.write_cstr(" = ");
          out.write(l2 + r2s, r2e - r2s);
          out.write_cstr(";\n");
          out.write(l5, l5len);
          out.put('\n');
          // Emit while line replacing t2 -> b
          for (uint32_t p = 0u; p < l6len; ) {
            if (p + l2l <= l6len && slice_equals_slices(l6 + p, l2l, l2 + l2s, l2l) &&
                (p == 0u || !is_ident_char(l6[p - 1u])) &&
                (p + l2l == l6len || !is_ident_char(l6[p + l2l]))) {
              out.write(l4 + b_s, b_l);
              p += l2l;
            } else {
              out.put(l6[p++]);
            }
          }
          if (g_lines[i + 5u].start + g_lines[i + 5u].len < src_len && src[g_lines[i + 5u].start + g_lines[i + 5u].len] == '\n') out.put('\n');
          if (t1_used_after && i + 6u < nlines) {
            const char* l7 = src + g_lines[i + 6u].start;
            const uint32_t l7len = g_lines[i + 6u].len;
            for (uint32_t p = 0u; p < l7len; ) {
              if (p + l1l <= l7len && slice_equals_slices(l7 + p, l1l, line + l1s, l1l) &&
                  (p == 0u || !is_ident_char(l7[p - 1u])) &&
                  (p + l1l == l7len || !is_ident_char(l7[p + l1l]))) {
                out.write(l3 + a_s, a_l);
                p += l1l;
              } else {
                out.put(l7[p++]);
              }
            }
            if (g_lines[i + 6u].start + g_lines[i + 6u].len < src_len && src[g_lines[i + 6u].start + g_lines[i + 6u].len] == '\n') out.put('\n');
            i += 6u;
          } else {
            i += 5u;
          }
          continue;
        }
      }
    }

    out.write(line, len);
    if (has_nl) out.put('\n');
    continue;

  skip_this_line:
    continue;
  }

  if (!any_changed || out.overflow) return false;
  out.dst[out.pos] = '\0';
  *out_len = out.pos;
  return true;
}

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

  // Stage 1: Up to 5 rounds of C11-safe structured CFG recovery + 1-stmt brace elision.
  const char* cur_src = src;
  uint32_t cur_len = src_len;
  if (src_len < kStructScratchCap - 1024u) {
    for (uint32_t round = 0u; round < 8u; ++round) {
      char* target_buf = (cur_src == g_struct_buf) ? dst : g_struct_buf;
      const uint32_t target_cap = (target_buf == dst) ? dst_cap : kStructScratchCap;
      uint32_t next_len = 0u;
      if (!structure_cfg_one_pass(cur_src, cur_len, target_buf, target_cap, &next_len)) {
        break;
      }
      cur_src = target_buf;
      cur_len = next_len;
    }
    // Single-statement brace elision pass.
    {
      char* target_buf = (cur_src == g_struct_buf) ? dst : g_struct_buf;
      const uint32_t target_cap = (target_buf == dst) ? dst_cap : kStructScratchCap;
      uint32_t next_len = 0u;
      if (elide_single_stmt_braces(cur_src, cur_len, target_buf, target_cap, &next_len)) {
        cur_src = target_buf;
        cur_len = next_len;
      }
    }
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

  // Stage 2: Line-by-line GCC-14 & C11-safe polishing.
  OutWriter out{dst, dst_cap - 1u, 0u, false};
  VarTypeTable var_types;
  RenameTable renames;
  DeadVarTable dead_vars;
  bool is_32bit_ret = false;
  bool nzcv_unused = false;
  bool in_block_comment = false;
  bool prev_was_blank = false;

  const uint32_t nlines = split_lines(cur_src, cur_len, g_lines, kMaxStructLines);
  const bool have_lines = (nlines <= kMaxStructLines);

  if (have_lines) {
    GotoLabelTable final_refs;
    collect_goto_refs_from_lines(cur_src, g_lines, nlines, final_refs);

    for (uint32_t idx = 0u; idx < nlines; ++idx) {
      const char* line = cur_src + g_lines[idx].start;
      const uint32_t line_len = g_lines[idx].len;
      const bool has_nl = (g_lines[idx].start + line_len < cur_len &&
                           cur_src[g_lines[idx].start + line_len] == '\n');

      uint32_t trim_s = 0u, trim_l = 0u;
      trim_line(line, line_len, &trim_s, &trim_l);
      const char* trimmed = line + trim_s;

      if (!in_block_comment && trim_l == 0u) {
        if (prev_was_blank) continue;
        prev_was_blank = true;
        if (has_nl) out.put('\n');
        if (out.overflow) return fallback_copy_original(src, src_len, dst, dst_cap, out_len);
        continue;
      }
      prev_was_blank = false;

      if (!in_block_comment && !final_refs.saturated) {
        const char* lbl_n = nullptr;
        uint32_t lbl_l = 0u;
        if (is_standalone_label_line(trimmed, trim_l, &lbl_n, &lbl_l) &&
            final_refs.ref_count(lbl_n, lbl_l) == 0u) {
          continue;
        }
      }

      if (!in_block_comment && idx > 0u &&
          (slice_starts_with(trimmed, trim_l, "return ") || slice_equals(trimmed, trim_l, "return;"))) {
        uint32_t pts = 0u, ptl = 0u;
        trim_line(cur_src + g_lines[idx - 1u].start, g_lines[idx - 1u].len, &pts, &ptl);
        const char* ptr = cur_src + g_lines[idx - 1u].start + pts;
        if (pts == trim_s &&
            (slice_starts_with(ptr, ptl, "return ") || slice_equals(ptr, ptl, "return;"))) {
          continue;
        }
      }

      if (!in_block_comment &&
          try_record_signature_params(line, find_line_comment(line, line_len, false), var_types, &is_32bit_ret)) {
        uint32_t fn_end = cur_len;
        for (uint32_t k = idx + 1u; k < nlines; ++k) {
          if (g_lines[k].len >= 1u && cur_src[g_lines[k].start] == '}') {
            fn_end = g_lines[k].start + g_lines[k].len;
            break;
          }
        }
        const uint32_t fn_sig_start = g_lines[idx].start;
        const uint32_t fn_body_start = g_lines[idx].start + line_len;
        build_function_reg_rename_table(cur_src, fn_sig_start, fn_body_start, fn_end, renames, dead_vars);
        nzcv_unused = is_nzcv_never_read(cur_src, fn_body_start, fn_end);
      }

      if (!in_block_comment) {
        const uint32_t cmt = find_line_comment(line, line_len, false);

        // Drop self-assignments (`v = v;`). (Speculative 2-line dead-store removal is
        // intentionally disabled for 100% differential equivalence.)
        if (is_self_assignment_line(line, cmt) ||
            is_dead_single_local_decl(line, cmt, dead_vars) ||
            (nzcv_unused && is_dead_nzcv_decl_or_stmt(line, cmt))) {
          continue;
        }

        // Width-safe `v = expr; return v;` folding (only when `v` is local, not preceded
        // by a braceless control-flow header, and `v`'s width matches the return).
        uint32_t ls1 = 0, ll1 = 0, rs1 = 0, re1 = 0;
        if (idx + 1u < nlines &&
            !prev_nonblank_is_braceless_ctrl(cur_src, g_lines, idx) &&
            parse_simple_assign(line, cmt, &ls1, &ll1, &rs1, &re1)) {
          const char* nline = cur_src + g_lines[idx + 1u].start;
          const uint32_t nlen = g_lines[idx + 1u].len;
          const uint32_t ncmt = find_line_comment(nline, nlen, false);
          uint32_t ret_ind = 0, ret_cs = 0, ret_cl = 0, ret_ids = 0, ret_idl = 0;
          VarTypeKind ret_ckind = VarTypeKind::kUnknown;
          if (!slice_starts_with(line + ls1, ll1, "global_") &&
              parse_simple_return_var(nline, ncmt, &ret_ind, &ret_cs, &ret_cl, &ret_ckind, &ret_ids, &ret_idl) &&
              ls1 == ret_ind &&
              slice_equals_slices(line + ls1, ll1, nline + ret_ids, ret_idl)) {
            const VarTypeKind lhs_k = var_types.lookup(line + ls1, ll1);
            const bool width_safe =
                (ret_cl > 0u && lhs_k == ret_ckind) ||
                (ret_cl == 0u && (lhs_k == VarTypeKind::kU64 || lhs_k == VarTypeKind::kS64 ||
                                  (is_32bit_ret && (lhs_k == VarTypeKind::kU32 || lhs_k == VarTypeKind::kS32))));
            if (width_safe) {
              char fold_buf[512];
              const uint32_t rhs_len = re1 - rs1;
              const uint32_t needed = ret_ind + 7u + ret_cl + rhs_len + 4u;
              if (needed < sizeof(fold_buf)) {
                OutWriter fw{fold_buf, static_cast<uint32_t>(sizeof(fold_buf) - 1u), 0u, false};
                emit_indent(fw, ret_ind);
                fw.write_cstr("return ");
                if (ret_cl > 0u) {
                  fw.write(nline + ret_cs, ret_cl);
                  fw.put('(');
                  fw.write(line + rs1, rhs_len);
                  fw.put(')');
                } else {
                  fw.write(line + rs1, rhs_len);
                }
                fw.put(';');
                if (!fw.overflow) {
                  polish_line(fold_buf, fw.pos, var_types, renames, is_32bit_ret, in_block_comment, out);
                  if (has_nl) out.put('\n');
                  if (out.overflow) return fallback_copy_original(src, src_len, dst, dst_cap, out_len);
                  ++idx;
                  continue;
                }
              }
            }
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

  if (out.pos > 0u && out.pos < kStructScratchCap) {
    uint32_t comp_len = 0u;
    if (compact_decls_and_trailing_continue(dst, out.pos, g_struct_buf, kStructScratchCap, &comp_len) &&
        comp_len > 0u && comp_len < dst_cap) {
      for (uint32_t ci = 0u; ci < comp_len; ++ci) dst[ci] = g_struct_buf[ci];
      dst[comp_len] = '\0';
      *out_len = comp_len;
      return HEX_OK;
    }
  }
  *out_len = out.pos;
  dst[out.pos] = '\0';
  return HEX_OK;
}

}  // namespace decompiler
}  // namespace hex
