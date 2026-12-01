#include "user_context_apply.hpp"

namespace hex {
namespace decompiler {

namespace {

static char g_shared_user_ctx_out_buf[kUserContextOutBufCap];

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

  inline void put_u32(uint32_t val) {
    char tmp[10];
    uint32_t n = 0u;
    if (val == 0u) {
      tmp[n++] = '0';
    } else {
      while (val != 0u) {
        tmp[n++] = static_cast<char>('0' + (val % 10u));
        val /= 10u;
      }
    }
    for (uint32_t i = 0u; i < n; ++i) {
      put_ch(tmp[n - 1u - i]);
    }
  }
};

static inline bool is_space(char c) {
  return c == ' ' || c == '\t' || c == '\r';
}

static inline bool is_alpha(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '$';
}

static inline bool is_digit(char c) {
  return c >= '0' && c <= '9';
}

static inline bool is_ident_char(char c) {
  return is_alpha(c) || is_digit(c) || c == '$';
}

static inline bool is_hex_digit(char c) {
  return is_digit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

static inline uint32_t hex_val(char c) {
  if (c >= '0' && c <= '9') return static_cast<uint32_t>(c - '0');
  if (c >= 'a' && c <= 'f') return static_cast<uint32_t>(c - 'a' + 10);
  return static_cast<uint32_t>(c - 'A' + 10);
}

static inline uint32_t cstr_len(const char* s) {
  if (!s) return 0u;
  uint32_t n = 0u;
  while (s[n] != '\0') ++n;
  return n;
}

static inline bool str_eq(const char* a, uint32_t alen, const char* b) {
  uint32_t i = 0u;
  while (i < alen && b[i] != '\0') {
    if (a[i] != b[i]) return false;
    ++i;
  }
  return i == alen && b[i] == '\0';
}

static inline bool starts_with(const char* s, uint32_t len, const char* prefix) {
  uint32_t i = 0u;
  while (prefix[i] != '\0') {
    if (i >= len || s[i] != prefix[i]) return false;
    ++i;
  }
  return true;
}

static inline bool parse_u64_hex(const char* s, uint32_t len, uint64_t* out) {
  if (len == 0u || len > 16u) return false;
  uint64_t v = 0ULL;
  for (uint32_t i = 0u; i < len; ++i) {
    if (!is_hex_digit(s[i])) return false;
    v = (v << 4u) | static_cast<uint64_t>(hex_val(s[i]));
  }
  *out = v;
  return true;
}

static inline bool parse_u32_num(const char* s, uint32_t len, uint32_t* out) {
  if (len == 0u) return false;
  if (len > 2u && s[0] == '0' && (s[1] == 'x' || s[1] == 'X')) {
    uint64_t v = 0ULL;
    if (!parse_u64_hex(s + 2u, len - 2u, &v) || v > 0xFFFFFFFFULL) return false;
    *out = static_cast<uint32_t>(v);
    return true;
  }
  uint64_t v = 0ULL;
  for (uint32_t i = 0u; i < len; ++i) {
    if (!is_digit(s[i])) return false;
    v = v * 10ULL + static_cast<uint64_t>(s[i] - '0');
    if (v > 0xFFFFFFFFULL) return false;
  }
  *out = static_cast<uint32_t>(v);
  return true;
}

static inline bool is_prelude_or_non_sig(const char* line, uint32_t len) {
  uint32_t i = 0u;
  while (i < len && is_space(line[i])) ++i;
  if (i >= len) return true;
  const char* t = line + i;
  const uint32_t tlen = len - i;
  if (t[0] == '#' || t[0] == '{' || t[0] == '}') return true;
  if (starts_with(t, tlen, "//") || starts_with(t, tlen, "/*")) return true;
  if (starts_with(t, tlen, "typedef ") || starts_with(t, tlen, "extern ") ||
      starts_with(t, tlen, "static inline ")) {
    return true;
  }
  uint32_t end = len;
  while (end > i && is_space(line[end - 1u])) --end;
  if (end > i && line[end - 1u] == ';') return true;
  return false;
}

static inline bool is_control_keyword(const char* s, uint32_t len) {
  return str_eq(s, len, "if") || str_eq(s, len, "while") || str_eq(s, len, "for") ||
         str_eq(s, len, "switch") || str_eq(s, len, "return") || str_eq(s, len, "sizeof") ||
         str_eq(s, len, "goto") || str_eq(s, len, "case") || str_eq(s, len, "else");
}

// Only rename the single canonical C++ receiver parameter (`a1` if present in
// signature, otherwise `x0`) so we never emit `uint64 this = this;` or clobber
// the return register `x0` in multi-statement functions.
static inline const char* resolve_var_rename_with_cxx(
    const UserDecompileContext& ctx,
    const char* name,
    uint32_t len,
    bool cxx_rename_a1,
    bool cxx_rename_x0) {
  const char* explicit_rename = ctx.lookup_var_rename(name, len);
  if (explicit_rename) return explicit_rename;
  if (cxx_rename_a1 && str_eq(name, len, "a1")) return "this";
  if (cxx_rename_x0 && str_eq(name, len, "x0")) return "this";
  return nullptr;
}

struct LocalStructBinding {
  char var_name[HEX_USER_CTX_IDENT_CAP];
  char struct_name[HEX_USER_CTX_SYMBOL_CAP];
  char base_var[HEX_USER_CTX_IDENT_CAP];
  uint16_t var_len;
  uint16_t struct_len;
  uint16_t base_var_len;
  int32_t base_offset;
};

struct LocalStructBindings {
  static constexpr uint32_t kMax = 48u;
  LocalStructBinding entries[kMax];
  uint32_t count = 0u;

  const LocalStructBinding* lookup_entry(const char* var, uint32_t vlen) const {
    if (!var || vlen == 0u) return nullptr;
    for (uint32_t i = 0u; i < count; ++i) {
      if (entries[i].var_len == vlen) {
        bool eq = true;
        for (uint32_t k = 0u; k < vlen; ++k) {
          if (entries[i].var_name[k] != var[k]) { eq = false; break; }
        }
        if (eq) return &entries[i];
      }
    }
    return nullptr;
  }

  const char* lookup(const char* var, uint32_t vlen, uint32_t* out_slen) const {
    const LocalStructBinding* e = lookup_entry(var, vlen);
    if (!e || e->base_var_len > 0u) return nullptr;
    if (out_slen) *out_slen = e->struct_len;
    return e->struct_name;
  }

  void invalidate_dependents(const char* var, uint32_t vlen) {
    if (!var || vlen == 0u) return;
    uint32_t dst_i = 0u;
    for (uint32_t i = 0u; i < count; ++i) {
      bool dep = false;
      if (entries[i].base_var_len == vlen) {
        dep = true;
        for (uint32_t k = 0u; k < vlen; ++k) {
          if (entries[i].base_var[k] != var[k]) { dep = false; break; }
        }
      }
      if (!dep) {
        if (dst_i != i) entries[dst_i] = entries[i];
        ++dst_i;
      }
    }
    count = dst_i;
  }

  void bind_shifted(
      const char* var,
      uint32_t vlen,
      const char* st,
      uint32_t slen,
      const char* base_v,
      uint32_t bvlen,
      int32_t base_off) {
    if (!var || vlen == 0u || vlen >= HEX_USER_CTX_IDENT_CAP) return;
    if (!st || slen == 0u || slen >= HEX_USER_CTX_SYMBOL_CAP) return;
    if (bvlen >= HEX_USER_CTX_IDENT_CAP) return;
    for (uint32_t i = 0u; i < count; ++i) {
      if (entries[i].var_len == vlen) {
        bool eq = true;
        for (uint32_t k = 0u; k < vlen; ++k) {
          if (entries[i].var_name[k] != var[k]) { eq = false; break; }
        }
        if (eq) {
          for (uint32_t k = 0u; k < slen; ++k) entries[i].struct_name[k] = st[k];
          entries[i].struct_name[slen] = '\0';
          entries[i].struct_len = static_cast<uint16_t>(slen);
          for (uint32_t k = 0u; k < bvlen; ++k) entries[i].base_var[k] = base_v[k];
          entries[i].base_var[bvlen] = '\0';
          entries[i].base_var_len = static_cast<uint16_t>(bvlen);
          entries[i].base_offset = base_off;
          return;
        }
      }
    }
    if (count >= kMax) return;
    LocalStructBinding& dst = entries[count++];
    for (uint32_t k = 0u; k < vlen; ++k) dst.var_name[k] = var[k];
    dst.var_name[vlen] = '\0';
    dst.var_len = static_cast<uint16_t>(vlen);
    for (uint32_t k = 0u; k < slen; ++k) dst.struct_name[k] = st[k];
    dst.struct_name[slen] = '\0';
    dst.struct_len = static_cast<uint16_t>(slen);
    for (uint32_t k = 0u; k < bvlen; ++k) dst.base_var[k] = base_v[k];
    dst.base_var[bvlen] = '\0';
    dst.base_var_len = static_cast<uint16_t>(bvlen);
    dst.base_offset = base_off;
  }

  void bind(const char* var, uint32_t vlen, const char* st, uint32_t slen) {
    bind_shifted(var, vlen, st, slen, "", 0u, 0);
  }
};

struct LocalArrayBinding {
  char var_name[HEX_USER_CTX_IDENT_CAP];
  char type_str[HEX_USER_CTX_TYPE_CAP];
  char base_var[HEX_USER_CTX_IDENT_CAP];
  uint16_t var_len;
  uint16_t type_len;
  uint16_t base_var_len;
  int32_t base_offset;
};

struct LocalArrayBindings {
  static constexpr uint32_t kMax = 48u;
  LocalArrayBinding entries[kMax];
  uint32_t count = 0u;

  const LocalArrayBinding* lookup(const char* var, uint32_t vlen) const {
    if (!var || vlen == 0u) return nullptr;
    for (uint32_t i = 0u; i < count; ++i) {
      if (entries[i].var_len == vlen) {
        bool eq = true;
        for (uint32_t k = 0u; k < vlen; ++k) {
          if (entries[i].var_name[k] != var[k]) { eq = false; break; }
        }
        if (eq) return &entries[i];
      }
    }
    return nullptr;
  }

  void invalidate_dependents(const char* var, uint32_t vlen) {
    if (!var || vlen == 0u) return;
    uint32_t dst_i = 0u;
    for (uint32_t i = 0u; i < count; ++i) {
      bool dep = false;
      if (entries[i].base_var_len == vlen) {
        dep = true;
        for (uint32_t k = 0u; k < vlen; ++k) {
          if (entries[i].base_var[k] != var[k]) { dep = false; break; }
        }
      }
      if (!dep) {
        if (dst_i != i) entries[dst_i] = entries[i];
        ++dst_i;
      }
    }
    count = dst_i;
  }

  void bind_shifted(
      const char* var,
      uint32_t vlen,
      const char* ty,
      uint32_t tlen,
      const char* base_v,
      uint32_t bvlen,
      int32_t base_off) {
    if (!var || vlen == 0u || vlen >= HEX_USER_CTX_IDENT_CAP) return;
    if (!ty || tlen == 0u || tlen >= HEX_USER_CTX_TYPE_CAP) return;
    if (bvlen >= HEX_USER_CTX_IDENT_CAP) return;
    for (uint32_t i = 0u; i < count; ++i) {
      if (entries[i].var_len == vlen) {
        bool eq = true;
        for (uint32_t k = 0u; k < vlen; ++k) {
          if (entries[i].var_name[k] != var[k]) { eq = false; break; }
        }
        if (eq) {
          for (uint32_t k = 0u; k < tlen; ++k) entries[i].type_str[k] = ty[k];
          entries[i].type_str[tlen] = '\0';
          entries[i].type_len = static_cast<uint16_t>(tlen);
          for (uint32_t k = 0u; k < bvlen; ++k) entries[i].base_var[k] = base_v[k];
          entries[i].base_var[bvlen] = '\0';
          entries[i].base_var_len = static_cast<uint16_t>(bvlen);
          entries[i].base_offset = base_off;
          return;
        }
      }
    }
    if (count >= kMax) return;
    LocalArrayBinding& dst = entries[count++];
    for (uint32_t k = 0u; k < vlen; ++k) dst.var_name[k] = var[k];
    dst.var_name[vlen] = '\0';
    dst.var_len = static_cast<uint16_t>(vlen);
    for (uint32_t k = 0u; k < tlen; ++k) dst.type_str[k] = ty[k];
    dst.type_str[tlen] = '\0';
    dst.type_len = static_cast<uint16_t>(tlen);
    for (uint32_t k = 0u; k < bvlen; ++k) dst.base_var[k] = base_v[k];
    dst.base_var[bvlen] = '\0';
    dst.base_var_len = static_cast<uint16_t>(bvlen);
    dst.base_offset = base_off;
  }

  void bind(const char* var, uint32_t vlen, const char* ty, uint32_t tlen) {
    bind_shifted(var, vlen, ty, tlen, "", 0u, 0);
  }
};

struct StackDerivedVar {
  char var_name[HEX_USER_CTX_IDENT_CAP];
  uint16_t var_len;
  int64_t buf_offset;
};

struct LocalStackFrameTracker {
  static constexpr uint32_t kMaxDerived = 32u;
  char buf_name[HEX_USER_CTX_IDENT_CAP];
  uint16_t buf_len = 0u;
  uint32_t buf_size = 0u;
  char sp_name[HEX_USER_CTX_IDENT_CAP];
  uint16_t sp_len = 0u;
  int64_t sp_offset = 0;
  bool sp_valid = false;
  bool saw_branch = false;
  StackDerivedVar derived[kMaxDerived];
  uint32_t derived_count = 0u;

  void reset() {
    buf_len = 0u;
    buf_size = 0u;
    sp_len = 0u;
    sp_offset = 0;
    sp_valid = false;
    saw_branch = false;
    derived_count = 0u;
  }

  void invalidate_sp() {
    sp_valid = false;
    derived_count = 0u;
  }

  bool is_buf_name(const char* v, uint32_t vl) const {
    if (!v || vl == 0u || vl != buf_len) return false;
    for (uint32_t k = 0u; k < vl; ++k) {
      if (buf_name[k] != v[k]) return false;
    }
    return true;
  }

  bool is_sp_name(const char* v, uint32_t vl) const {
    if (!sp_valid || !v || vl == 0u || vl != sp_len) return false;
    for (uint32_t k = 0u; k < vl; ++k) {
      if (sp_name[k] != v[k]) return false;
    }
    return true;
  }

  bool lookup_derived(const char* v, uint32_t vl, int64_t* out_off) const {
    if (!v || vl == 0u) return false;
    for (uint32_t i = 0u; i < derived_count; ++i) {
      if (derived[i].var_len == vl) {
        bool eq = true;
        for (uint32_t k = 0u; k < vl; ++k) {
          if (derived[i].var_name[k] != v[k]) { eq = false; break; }
        }
        if (eq) {
          *out_off = derived[i].buf_offset;
          return true;
        }
      }
    }
    return false;
  }

  void remove_derived(const char* v, uint32_t vl) {
    if (!v || vl == 0u) return;
    uint32_t dst = 0u;
    for (uint32_t i = 0u; i < derived_count; ++i) {
      bool eq = (derived[i].var_len == vl);
      for (uint32_t k = 0u; eq && k < vl; ++k) {
        if (derived[i].var_name[k] != v[k]) eq = false;
      }
      if (!eq) {
        if (dst != i) derived[dst] = derived[i];
        ++dst;
      }
    }
    derived_count = dst;
  }

  void set_derived(const char* v, uint32_t vl, int64_t off) {
    if (!v || vl == 0u || vl >= HEX_USER_CTX_IDENT_CAP) return;
    for (uint32_t i = 0u; i < derived_count; ++i) {
      if (derived[i].var_len == vl) {
        bool eq = true;
        for (uint32_t k = 0u; k < vl; ++k) {
          if (derived[i].var_name[k] != v[k]) { eq = false; break; }
        }
        if (eq) {
          derived[i].buf_offset = off;
          return;
        }
      }
    }
    if (derived_count >= kMaxDerived) return;
    StackDerivedVar& d = derived[derived_count++];
    for (uint32_t k = 0u; k < vl; ++k) d.var_name[k] = v[k];
    d.var_name[vl] = '\0';
    d.var_len = static_cast<uint16_t>(vl);
    d.buf_offset = off;
  }

  bool lookup_base_offset(const char* v, uint32_t vl, int64_t* out_off) const {
    if (is_sp_name(v, vl)) {
      *out_off = sp_offset;
      return true;
    }
    if (lookup_derived(v, vl, out_off)) {
      return true;
    }
    return false;
  }
};

struct LocalPtrBinding {
  char var_name[HEX_USER_CTX_IDENT_CAP];
  char base_var[HEX_USER_CTX_IDENT_CAP];
  uint16_t var_len;
  uint16_t base_var_len;
  int64_t base_offset;
};

struct LocalPtrBindings {
  static constexpr uint32_t kMax = 48u;
  LocalPtrBinding entries[kMax];
  uint32_t count = 0u;

  const LocalPtrBinding* lookup(const char* var, uint32_t vlen) const {
    if (!var || vlen == 0u) return nullptr;
    for (uint32_t i = 0u; i < count; ++i) {
      if (entries[i].var_len == vlen) {
        bool eq = true;
        for (uint32_t k = 0u; k < vlen; ++k) {
          if (entries[i].var_name[k] != var[k]) { eq = false; break; }
        }
        if (eq) return &entries[i];
      }
    }
    return nullptr;
  }

  void remove_var_and_dependents(const char* var, uint32_t vlen) {
    if (!var || vlen == 0u) return;
    uint32_t dst = 0u;
    for (uint32_t i = 0u; i < count; ++i) {
      bool match = false;
      if (entries[i].var_len == vlen) {
        match = true;
        for (uint32_t k = 0u; k < vlen; ++k) {
          if (entries[i].var_name[k] != var[k]) { match = false; break; }
        }
      }
      if (!match && entries[i].base_var_len == vlen) {
        match = true;
        for (uint32_t k = 0u; k < vlen; ++k) {
          if (entries[i].base_var[k] != var[k]) { match = false; break; }
        }
      }
      if (!match) {
        if (dst != i) entries[dst] = entries[i];
        ++dst;
      }
    }
    count = dst;
  }

  void bind(const char* var, uint32_t vlen, const char* base_v, uint32_t bvlen, int64_t off) {
    if (!var || vlen == 0u || vlen >= HEX_USER_CTX_IDENT_CAP) return;
    if (!base_v || bvlen == 0u || bvlen >= HEX_USER_CTX_IDENT_CAP) return;
    for (uint32_t i = 0u; i < count; ++i) {
      if (entries[i].var_len == vlen) {
        bool eq = true;
        for (uint32_t k = 0u; k < vlen; ++k) {
          if (entries[i].var_name[k] != var[k]) { eq = false; break; }
        }
        if (eq) {
          for (uint32_t k = 0u; k < bvlen; ++k) entries[i].base_var[k] = base_v[k];
          entries[i].base_var[bvlen] = '\0';
          entries[i].base_var_len = static_cast<uint16_t>(bvlen);
          entries[i].base_offset = off;
          return;
        }
      }
    }
    if (count >= kMax) return;
    LocalPtrBinding& dst = entries[count++];
    for (uint32_t k = 0u; k < vlen; ++k) dst.var_name[k] = var[k];
    dst.var_name[vlen] = '\0';
    dst.var_len = static_cast<uint16_t>(vlen);
    for (uint32_t k = 0u; k < bvlen; ++k) dst.base_var[k] = base_v[k];
    dst.base_var[bvlen] = '\0';
    dst.base_var_len = static_cast<uint16_t>(bvlen);
    dst.base_offset = off;
  }
};

// Extract base struct name from a type expression like `const struct Player *` -> `Player`.
static bool extract_struct_name_from_type(
    const char* ty, uint32_t len, const char** out_ptr, uint32_t* out_len) {
  uint32_t a = 0u, b = len;
  while (a < b && is_space(ty[a])) ++a;
  while (b > a && (is_space(ty[b - 1u]) || ty[b - 1u] == '*')) --b;
  for (uint32_t step = 0u; step < 6u && a < b; ++step) {
    uint32_t we = a;
    while (we < b && is_ident_char(ty[we])) ++we;
    if (we == a) break;
    const uint32_t wl = we - a;
    if (str_eq(ty + a, wl, "const") || str_eq(ty + a, wl, "volatile") ||
        str_eq(ty + a, wl, "restrict") || str_eq(ty + a, wl, "struct") ||
        str_eq(ty + a, wl, "class") || str_eq(ty + a, wl, "union") ||
        str_eq(ty + a, wl, "static") || str_eq(ty + a, wl, "register")) {
      a = we;
      while (a < b && is_space(ty[a])) ++a;
      continue;
    }
    break;
  }
  while (b > a && (is_space(ty[b - 1u]) || ty[b - 1u] == '*')) --b;
  if (a >= b || !is_alpha(ty[a])) return false;
  uint32_t angle_depth = 0u;
  for (uint32_t k = a; k < b; ++k) {
    const char c = ty[k];
    if (c == '<') { ++angle_depth; continue; }
    if (c == '>') {
      if (angle_depth == 0u) return false;
      --angle_depth;
      continue;
    }
    if (angle_depth > 0u && (c == ',' || c == ' ' || c == '*')) continue;
    if (!is_ident_char(c) && c != ':') return false;
  }
  if (angle_depth != 0u) return false;
  *out_ptr = ty + a;
  *out_len = b - a;
  return true;
}

static inline uint32_t count_pointer_stars(const char* ty, uint32_t len) {
  uint32_t stars = 0u;
  uint32_t angle_depth = 0u;
  for (uint32_t k = 0u; k < len; ++k) {
    if (ty[k] == '<') ++angle_depth;
    else if (ty[k] == '>' && angle_depth > 0u) --angle_depth;
    else if (angle_depth == 0u && ty[k] == '*') ++stars;
  }
  return stars;
}

static bool ctx_has_struct_name(const UserDecompileContext& ctx, const char* st, uint32_t slen) {
  for (uint32_t i = 0u; i < ctx.struct_field_count; ++i) {
    if (ctx.struct_fields[i].struct_len == slen) {
      bool eq = true;
      for (uint32_t k = 0u; k < slen; ++k) {
        if (ctx.struct_fields[i].struct_name[k] != st[k]) { eq = false; break; }
      }
      if (eq) return true;
    }
  }
  return false;
}

static inline bool looks_like_cast_token(const char* s, uint32_t len) {
  uint32_t a = 0u, b = len;
  while (a < b && is_space(s[a])) ++a;
  while (b > a && is_space(s[b - 1u])) --b;
  if (a >= b || !is_alpha(s[a])) return false;
  for (uint32_t k = a; k < b; ++k) {
    const char c = s[k];
    if (!is_ident_char(c) && !is_space(c) && c != '*') return false;
  }
  if (s[b - 1u] == '*') return true;
  // Strip leading cv/tag qualifiers before checking scalar pointer-sized cast types.
  for (uint32_t step = 0u; step < 4u && a < b; ++step) {
    uint32_t we = a;
    while (we < b && is_ident_char(s[we])) ++we;
    if (we == a) break;
    const uint32_t wl = we - a;
    if (str_eq(s + a, wl, "const") || str_eq(s + a, wl, "volatile") ||
        str_eq(s + a, wl, "restrict") || str_eq(s + a, wl, "unsigned") ||
        str_eq(s + a, wl, "signed")) {
      a = we;
      while (a < b && is_space(s[a])) ++a;
      continue;
    }
    break;
  }
  return str_eq(s + a, b - a, "uintptr_t") || str_eq(s + a, b - a, "intptr_t") ||
         str_eq(s + a, b - a, "uint64") || str_eq(s + a, b - a, "uint64_t") ||
         str_eq(s + a, b - a, "int64_t") || str_eq(s + a, b - a, "size_t");
}

// True only when a cast preserves 1-byte stride for `+ offset` arithmetic:
// pointer-width integer types or single-`*` 1-byte pointer types (rejects uint16/32/64* and **).
static inline bool is_byte_stride_cast_token(const char* s, uint32_t len) {
  uint32_t a = 0u, b = len;
  while (a < b && is_space(s[a])) ++a;
  while (b > a && is_space(s[b - 1u])) --b;
  if (a >= b || !is_alpha(s[a])) return false;
  uint32_t star_count = 0u;
  for (uint32_t k = a; k < b; ++k) {
    const char c = s[k];
    if (c == '*') ++star_count;
    else if (!is_ident_char(c) && !is_space(c)) return false;
  }
  if (star_count > 1u) return false;
  const bool is_ptr = (star_count == 1u);
  if (is_ptr) {
    if (s[b - 1u] != '*') return false;
    --b;
    while (b > a && is_space(s[b - 1u])) --b;
  }
  // Strip leading cv/restrict qualifiers.
  for (uint32_t step = 0u; step < 4u && a < b; ++step) {
    uint32_t we = a;
    while (we < b && is_ident_char(s[we])) ++we;
    if (we == a) break;
    const uint32_t wl = we - a;
    if (str_eq(s + a, wl, "const") || str_eq(s + a, wl, "volatile") ||
        str_eq(s + a, wl, "restrict")) {
      a = we;
      while (a < b && is_space(s[a])) ++a;
      continue;
    }
    break;
  }
  // Strip trailing cv/restrict qualifiers before `*` (e.g. `uint8_t const *`).
  for (uint32_t step = 0u; step < 4u && b > a; ++step) {
    uint32_t ws = b;
    while (ws > a && is_ident_char(s[ws - 1u])) --ws;
    if (ws == b) break;
    const uint32_t wl = b - ws;
    if (str_eq(s + ws, wl, "const") || str_eq(s + ws, wl, "volatile") ||
        str_eq(s + ws, wl, "restrict")) {
      b = ws;
      while (b > a && is_space(s[b - 1u])) --b;
      continue;
    }
    break;
  }
  if (a >= b) return false;
  if (!is_ptr) {
    return str_eq(s + a, b - a, "uintptr_t") || str_eq(s + a, b - a, "intptr_t") ||
           str_eq(s + a, b - a, "uint64") || str_eq(s + a, b - a, "uint64_t") ||
           str_eq(s + a, b - a, "int64_t") || str_eq(s + a, b - a, "size_t");
  }
  // Allow `unsigned char` / `signed char`.
  {
    uint32_t we = a;
    while (we < b && is_ident_char(s[we])) ++we;
    if (we < b && (str_eq(s + a, we - a, "unsigned") || str_eq(s + a, we - a, "signed"))) {
      uint32_t nx = we;
      while (nx < b && is_space(s[nx])) ++nx;
      if (nx > we && str_eq(s + nx, b - nx, "char")) return true;
      return false;
    }
  }
  return str_eq(s + a, b - a, "uint8_t") || str_eq(s + a, b - a, "int8_t") ||
         str_eq(s + a, b - a, "uint8") || str_eq(s + a, b - a, "int8") ||
         str_eq(s + a, b - a, "char") || str_eq(s + a, b - a, "void");
}

// Parse scalar byte width of a C type expression (handling signed/unsigned aliases & pointers).
// Returns 0 when unknown (e.g. struct/union/void/typedef).
static uint32_t parse_scalar_type_width(
    const char* ty, uint32_t len, bool* out_is_float, bool* out_is_ptr) {
  if (out_is_float) *out_is_float = false;
  if (out_is_ptr) *out_is_ptr = false;
  uint32_t a = 0u, b = len;
  while (a < b && is_space(ty[a])) ++a;
  while (b > a && is_space(ty[b - 1u])) --b;
  if (a >= b) return 0u;
  // Array types are not scalar.
  for (uint32_t k = a; k < b; ++k) {
    if (ty[k] == '[') return 0u;
  }
  if (ty[b - 1u] == '*') {
    if (out_is_ptr) *out_is_ptr = true;
    return 8u;
  }
  // Collect tokens after stripping cv/storage qualifiers.
  uint32_t long_count = 0u;
  bool has_short = false;
  bool has_char = false;
  bool has_int = false;
  bool has_unsigned_or_signed = false;
  bool has_double = false;
  bool has_float = false;
  const char* single_tok = nullptr;
  uint32_t single_len = 0u;
  uint32_t tok_count = 0u;
  uint32_t p = a;
  while (p < b) {
    while (p < b && is_space(ty[p])) ++p;
    if (p >= b) break;
    if (ty[p] == '*') {
      if (out_is_ptr) *out_is_ptr = true;
      return 8u;
    }
    uint32_t e = p;
    while (e < b && is_ident_char(ty[e])) ++e;
    if (e == p) return 0u;
    const char* tok = ty + p;
    const uint32_t tl = e - p;
    p = e;
    if (str_eq(tok, tl, "const") || str_eq(tok, tl, "volatile") ||
        str_eq(tok, tl, "restrict") || str_eq(tok, tl, "static") ||
        str_eq(tok, tl, "register")) {
      continue;
    }
    if (str_eq(tok, tl, "struct") || str_eq(tok, tl, "union") ||
        str_eq(tok, tl, "class") || str_eq(tok, tl, "enum")) {
      return 0u;
    }
    if (str_eq(tok, tl, "unsigned") || str_eq(tok, tl, "signed")) {
      has_unsigned_or_signed = true;
      continue;
    }
    if (str_eq(tok, tl, "long")) { ++long_count; continue; }
    if (str_eq(tok, tl, "short")) { has_short = true; continue; }
    if (str_eq(tok, tl, "char")) { has_char = true; continue; }
    if (str_eq(tok, tl, "int")) { has_int = true; continue; }
    if (str_eq(tok, tl, "double")) { has_double = true; continue; }
    if (str_eq(tok, tl, "float")) { has_float = true; continue; }
    single_tok = tok;
    single_len = tl;
    ++tok_count;
  }
  if (tok_count == 0u) {
    if (has_double) {
      if (out_is_float) *out_is_float = true;
      return (long_count > 0u) ? 16u : 8u;
    }
    if (has_float) {
      if (out_is_float) *out_is_float = true;
      return 4u;
    }
    if (has_char) return 1u;
    if (has_short) return 2u;
    if (long_count >= 1u) return 8u;
    if (has_int || has_unsigned_or_signed) return 4u;
    return 0u;
  }
  if (tok_count == 1u && long_count == 0u && !has_short && !has_char && !has_int &&
      !has_double && !has_float) {
    if (str_eq(single_tok, single_len, "int8_t") || str_eq(single_tok, single_len, "uint8_t") ||
        str_eq(single_tok, single_len, "int8") || str_eq(single_tok, single_len, "uint8") ||
        str_eq(single_tok, single_len, "bool") || str_eq(single_tok, single_len, "_Bool") ||
        str_eq(single_tok, single_len, "_BYTE") || str_eq(single_tok, single_len, "BYTE") ||
        str_eq(single_tok, single_len, "__int8")) {
      return 1u;
    }
    if (str_eq(single_tok, single_len, "int16_t") || str_eq(single_tok, single_len, "uint16_t") ||
        str_eq(single_tok, single_len, "int16") || str_eq(single_tok, single_len, "uint16") ||
        str_eq(single_tok, single_len, "_WORD") || str_eq(single_tok, single_len, "WORD") ||
        str_eq(single_tok, single_len, "__int16")) {
      return 2u;
    }
    if (str_eq(single_tok, single_len, "int32_t") || str_eq(single_tok, single_len, "uint32_t") ||
        str_eq(single_tok, single_len, "int32") || str_eq(single_tok, single_len, "uint32") ||
        str_eq(single_tok, single_len, "_DWORD") || str_eq(single_tok, single_len, "DWORD") ||
        str_eq(single_tok, single_len, "__int32")) {
      return 4u;
    }
    if (str_eq(single_tok, single_len, "int64_t") || str_eq(single_tok, single_len, "uint64_t") ||
        str_eq(single_tok, single_len, "int64") || str_eq(single_tok, single_len, "uint64") ||
        str_eq(single_tok, single_len, "_QWORD") || str_eq(single_tok, single_len, "QWORD") ||
        str_eq(single_tok, single_len, "__int64") || str_eq(single_tok, single_len, "size_t") ||
        str_eq(single_tok, single_len, "ssize_t") || str_eq(single_tok, single_len, "uintptr_t") ||
        str_eq(single_tok, single_len, "intptr_t") || str_eq(single_tok, single_len, "ptrdiff_t")) {
      return 8u;
    }
    if (str_eq(single_tok, single_len, "uint128") || str_eq(single_tok, single_len, "int128") ||
        str_eq(single_tok, single_len, "__int128") || str_eq(single_tok, single_len, "uint128_t") ||
        str_eq(single_tok, single_len, "int128_t") || str_eq(single_tok, single_len, "_OWORD")) {
      return 16u;
    }
  }
  return 0u;
}

// Parse pointee scalar width from a dereference cast like `const uint32_t *` or `void **`.
static uint32_t parse_deref_cast_width(
    const char* cast_str, uint32_t len, bool* out_is_float, bool* out_is_ptr) {
  uint32_t a = 0u, b = len;
  while (a < b && is_space(cast_str[a])) ++a;
  while (b > a && is_space(cast_str[b - 1u])) --b;
  if (b <= a || cast_str[b - 1u] != '*') return 0u;
  --b;  // Strip the single dereferenced pointer level.
  while (b > a && is_space(cast_str[b - 1u])) --b;
  return parse_scalar_type_width(cast_str + a, b - a, out_is_float, out_is_ptr);
}

static inline bool is_compatible_scalar_access(
    uint32_t deref_w, bool deref_fp, uint32_t field_w, bool field_fp) {
  if (deref_w == 0u || field_w == 0u) return true;
  if (deref_w != field_w) return false;
  return deref_fp == field_fp;
}

static inline bool type_has_pointer_star(const char* ty, uint32_t len) {
  for (uint32_t k = 0u; k < len; ++k) {
    if (ty[k] == '*') return true;
  }
  return false;
}

// Parse outermost fixed-size array dimension from `elem_type[N]` or `elem_type[N][M]`.
// Writes the inner element type (with outermost `[N]` removed) into `elem_buf`.
static bool parse_array_type(
    const char* ty,
    uint32_t len,
    char* elem_buf,
    uint32_t elem_cap,
    uint32_t* out_elem_len,
    uint32_t* out_count) {
  uint32_t lb = len;
  for (uint32_t k = 0u; k < len; ++k) {
    if (ty[k] == '[') { lb = k; break; }
  }
  if (lb >= len) {
    // Also support `array<T, N>` / `std::array<T, N>` (valid under is_valid_type_slice).
    uint32_t a = 0u, b = len;
    while (a < b && is_space(ty[a])) ++a;
    while (b > a && is_space(ty[b - 1u])) --b;
    uint32_t lt = b;
    for (uint32_t k = a; k < b; ++k) {
      if (ty[k] == '<') { lt = k; break; }
    }
    if (lt >= b || b <= lt + 2u || ty[b - 1u] != '>') return false;
    uint32_t pe = lt;
    while (pe > a && is_space(ty[pe - 1u])) --pe;
    if (!(str_eq(ty + a, pe - a, "array") || str_eq(ty + a, pe - a, "std::array"))) return false;
    // Find top-level `,` inside `<T, N>`.
    uint32_t comma = b;
    uint32_t ad = 0u;
    for (uint32_t k = lt + 1u; k + 1u < b; ++k) {
      if (ty[k] == '<') ++ad;
      else if (ty[k] == '>' && ad > 0u) --ad;
      else if (ad == 0u && ty[k] == ',') { comma = k; break; }
    }
    if (comma >= b - 1u) return false;
    uint32_t ea = lt + 1u, eb = comma;
    while (ea < eb && is_space(ty[ea])) ++ea;
    while (eb > ea && is_space(ty[eb - 1u])) --eb;
    uint32_t na = comma + 1u, nb = b - 1u;
    while (na < nb && is_space(ty[na])) ++na;
    while (nb > na && is_space(ty[nb - 1u])) --nb;
    uint32_t count = 0u;
    if (ea >= eb || !parse_u32_num(ty + na, nb - na, &count) || count == 0u) return false;
    const uint32_t el = eb - ea;
    if (el >= elem_cap) return false;
    for (uint32_t k = 0u; k < el; ++k) elem_buf[k] = ty[ea + k];
    elem_buf[el] = '\0';
    *out_elem_len = el;
    *out_count = count;
    return true;
  }
  uint32_t rb = lb + 1u;
  while (rb < len && ty[rb] != ']') ++rb;
  if (rb >= len || rb <= lb + 1u) return false;
  uint32_t na = lb + 1u, nb = rb;
  while (na < nb && is_space(ty[na])) ++na;
  while (nb > na && is_space(ty[nb - 1u])) --nb;
  uint32_t count = 0u;
  if (!parse_u32_num(ty + na, nb - na, &count) || count == 0u) return false;

  uint32_t prefix_end = lb;
  while (prefix_end > 0u && is_space(ty[prefix_end - 1u])) --prefix_end;
  const uint32_t suffix_start = rb + 1u;
  const uint32_t suffix_len = (suffix_start < len) ? (len - suffix_start) : 0u;
  const uint32_t total = prefix_end + suffix_len;
  if (total == 0u || total >= elem_cap) return false;
  for (uint32_t k = 0u; k < prefix_end; ++k) elem_buf[k] = ty[k];
  for (uint32_t k = 0u; k < suffix_len; ++k) elem_buf[prefix_end + k] = ty[suffix_start + k];
  elem_buf[total] = '\0';
  *out_elem_len = total;
  *out_count = count;
  return true;
}

static bool resolve_struct_field_path(
    const UserDecompileContext& ctx,
    const char* struct_name,
    uint32_t struct_len,
    uint32_t offset,
    uint32_t deref_w,
    bool deref_fp,
    uint32_t depth,
    OutBuf& path_out);

// Resolve `rel_offset` inside a known member type `ty` of total byte size `total_size`.
// Appends `.sub` or `[idx]` suffixes onto `path_out`.
static bool resolve_in_member_type(
    const UserDecompileContext& ctx,
    const char* ty,
    uint32_t ty_len,
    uint32_t total_size,
    uint32_t rel_offset,
    uint32_t deref_w,
    bool deref_fp,
    uint32_t depth,
    OutBuf& path_out) {
  if (depth >= 8u) return false;

  // 1. Fixed-size array member: `elem_type[N]` (including multi-dimensional & array-of-struct).
  char elem_buf[HEX_USER_CTX_TYPE_CAP];
  uint32_t elem_len = 0u;
  uint32_t elem_count = 0u;
  if (parse_array_type(ty, ty_len, elem_buf, sizeof(elem_buf), &elem_len, &elem_count)) {
    uint32_t elem_size = 0u;
    if (total_size > 0u && (total_size % elem_count) == 0u) {
      elem_size = total_size / elem_count;
    } else {
      bool e_fp = false, e_ptr = false;
      elem_size = parse_scalar_type_width(elem_buf, elem_len, &e_fp, &e_ptr);
    }
    if (elem_size == 0u) return false;
    const uint32_t idx = rel_offset / elem_size;
    const uint32_t rem = rel_offset % elem_size;
    if (idx >= elem_count) return false;

    const uint32_t saved_len = path_out.len;
    const bool saved_ov = path_out.overflow;
    path_out.put_ch('[');
    path_out.put_u32(idx);
    path_out.put_ch(']');
    if (!path_out.overflow &&
        resolve_in_member_type(
            ctx, elem_buf, elem_len, elem_size, rem, deref_w, deref_fp, depth + 1u, path_out)) {
      return true;
    }
    path_out.len = saved_len;
    path_out.overflow = saved_ov;
    return false;
  }

  // 2. Embedded (non-pointer) struct member in ctx (or implicit fixed-size array of that struct).
  if (!type_has_pointer_star(ty, ty_len)) {
    const char* sub_st = nullptr;
    uint32_t sub_len = 0u;
    if (extract_struct_name_from_type(ty, ty_len, &sub_st, &sub_len) &&
        ctx_has_struct_name(ctx, sub_st, sub_len)) {
      const uint32_t saved_len = path_out.len;
      const bool saved_ov = path_out.overflow;
      path_out.put_ch('.');
      if (!path_out.overflow &&
          resolve_struct_field_path(
              ctx, sub_st, sub_len, rel_offset, deref_w, deref_fp, depth + 1u, path_out)) {
        return true;
      }
      path_out.len = saved_len;
      path_out.overflow = saved_ov;
      // Check implicit array of embedded structs (`field_type = "Point"`, `size_bytes = 16`).
      uint32_t max_end = 0u;
      for (uint32_t si = 0u; si < ctx.struct_field_count; ++si) {
        const StructFieldEntry& sf = ctx.struct_fields[si];
        if (sf.struct_len != sub_len) continue;
        bool eq = true;
        for (uint32_t k = 0u; k < sub_len; ++k) {
          if (sf.struct_name[k] != sub_st[k]) { eq = false; break; }
        }
        if (!eq) continue;
        const uint32_t end = sf.offset + (sf.size_bytes > 0u ? sf.size_bytes : 1u);
        if (end > max_end) max_end = end;
      }
      uint32_t elem_sz = 0u;
      if (max_end > 0u && total_size > max_end) {
        const uint32_t aligned = (max_end + 7u) & ~7u;
        if ((total_size % max_end) == 0u) elem_sz = max_end;
        else if (aligned > 0u && (total_size % aligned) == 0u) elem_sz = aligned;
      }
      if (elem_sz > 0u && rel_offset < total_size) {
        const uint32_t idx = rel_offset / elem_sz;
        const uint32_t rem = rel_offset % elem_sz;
        path_out.put_ch('[');
        path_out.put_u32(idx);
        path_out.put_bytes("].", 2u);
        if (!path_out.overflow &&
            resolve_struct_field_path(
                ctx, sub_st, sub_len, rem, deref_w, deref_fp, depth + 1u, path_out)) {
          return true;
        }
        path_out.len = saved_len;
        path_out.overflow = saved_ov;
      }
      return false;
    }
  }

  // 3. Leaf scalar/pointer element (or implicit fixed-size scalar array when `total_size > f_w`).
  bool f_fp = false, f_ptr = false;
  uint32_t f_w = parse_scalar_type_width(ty, ty_len, &f_fp, &f_ptr);
  if (f_w > 0u && total_size > f_w && (total_size % f_w) == 0u &&
      rel_offset < total_size && (rel_offset % f_w) == 0u &&
      is_compatible_scalar_access(deref_w, deref_fp, f_w, f_fp)) {
    const uint32_t idx = rel_offset / f_w;
    path_out.put_ch('[');
    path_out.put_u32(idx);
    path_out.put_ch(']');
    return !path_out.overflow;
  }
  if (rel_offset != 0u) return false;
  if (f_w == 0u) f_w = total_size;
  return is_compatible_scalar_access(deref_w, deref_fp, f_w, f_fp);
}

// Resolve `offset` within `struct_name`, descending recursively into embedded structs and
// fixed-size arrays when needed. Appends the resolved field path (e.g. `b.c`, `arr[2].x`).
static bool resolve_struct_field_path(
    const UserDecompileContext& ctx,
    const char* struct_name,
    uint32_t struct_len,
    uint32_t offset,
    uint32_t deref_w,
    bool deref_fp,
    uint32_t depth,
    OutBuf& path_out) {
  if (depth >= 8u || !struct_name || struct_len == 0u) return false;

  // Pass 1: exact offset match.
  for (uint32_t i = 0u; i < ctx.struct_field_count; ++i) {
    const StructFieldEntry& f = ctx.struct_fields[i];
    if (f.struct_len != struct_len || f.offset != offset) continue;
    bool eq = true;
    for (uint32_t k = 0u; k < struct_len; ++k) {
      if (f.struct_name[k] != struct_name[k]) { eq = false; break; }
    }
    if (!eq) continue;

    // If the field at `offset` is a fixed-size array, descend into `[0]` for scalar/sub-struct access.
    char elem_buf[HEX_USER_CTX_TYPE_CAP];
    uint32_t elem_len = 0u, elem_count = 0u;
    if (parse_array_type(f.field_type, f.type_len, elem_buf, sizeof(elem_buf), &elem_len, &elem_count)) {
      const uint32_t saved_len = path_out.len;
      const bool saved_ov = path_out.overflow;
      path_out.put_bytes(f.field_name, f.field_len);
      if (!path_out.overflow &&
          resolve_in_member_type(
              ctx, f.field_type, f.type_len, f.size_bytes, 0u, deref_w, deref_fp, depth + 1u, path_out)) {
        return true;
      }
      path_out.len = saved_len;
      path_out.overflow = saved_ov;
      continue;
    }

    // If the field at `offset` is an embedded struct in ctx, descend to its offset-0 member.
    if (!type_has_pointer_star(f.field_type, f.type_len)) {
      const char* sub_st = nullptr;
      uint32_t sub_len = 0u;
      if (extract_struct_name_from_type(f.field_type, f.type_len, &sub_st, &sub_len) &&
          ctx_has_struct_name(ctx, sub_st, sub_len)) {
        const uint32_t saved_len = path_out.len;
        const bool saved_ov = path_out.overflow;
        path_out.put_bytes(f.field_name, f.field_len);
        path_out.put_ch('.');
        if (!path_out.overflow &&
            resolve_struct_field_path(
                ctx, sub_st, sub_len, 0u, deref_w, deref_fp, depth + 1u, path_out)) {
          return true;
        }
        path_out.len = saved_len;
        path_out.overflow = saved_ov;
        // Do not emit an embedded struct directly as a scalar dereference.
        if (deref_w > 0u) continue;
      }
    }

    // Leaf scalar/pointer field (or implicit fixed-size scalar array at element [0]).
    bool f_fp = false, f_ptr = false;
    uint32_t f_w = parse_scalar_type_width(f.field_type, f.type_len, &f_fp, &f_ptr);
    if (f_w > 0u && f.size_bytes > f_w && (f.size_bytes % f_w) == 0u &&
        is_compatible_scalar_access(deref_w, deref_fp, f_w, f_fp)) {
      path_out.put_bytes(f.field_name, f.field_len);
      path_out.put_bytes("[0]", 3u);
      return !path_out.overflow;
    }
    if (f_w == 0u) f_w = f.size_bytes;
    if (is_compatible_scalar_access(deref_w, deref_fp, f_w, f_fp)) {
      path_out.put_bytes(f.field_name, f.field_len);
      return !path_out.overflow;
    }
  }

  // Pass 2: containing member (`f.offset < offset < f.offset + f.size_bytes`).
  for (uint32_t i = 0u; i < ctx.struct_field_count; ++i) {
    const StructFieldEntry& f = ctx.struct_fields[i];
    if (f.struct_len != struct_len) continue;
    if (f.size_bytes == 0u || offset <= f.offset || offset >= f.offset + f.size_bytes) continue;
    bool eq = true;
    for (uint32_t k = 0u; k < struct_len; ++k) {
      if (f.struct_name[k] != struct_name[k]) { eq = false; break; }
    }
    if (!eq) continue;

    const uint32_t rel = offset - f.offset;
    const uint32_t saved_len = path_out.len;
    const bool saved_ov = path_out.overflow;
    path_out.put_bytes(f.field_name, f.field_len);
    if (!path_out.overflow &&
        resolve_in_member_type(
            ctx, f.field_type, f.type_len, f.size_bytes, rel, deref_w, deref_fp, depth + 1u, path_out)) {
      return true;
    }
    path_out.len = saved_len;
    path_out.overflow = saved_ov;
  }

  return false;
}

// Compute the highest field end byte (`max(f.offset + f.size_bytes)`) for `struct_name`.
static uint32_t struct_max_field_end(
    const UserDecompileContext& ctx, const char* struct_name, uint32_t struct_len) {
  uint32_t max_end = 0u;
  for (uint32_t i = 0u; i < ctx.struct_field_count; ++i) {
    const StructFieldEntry& f = ctx.struct_fields[i];
    if (f.struct_len != struct_len) continue;
    bool eq = true;
    for (uint32_t k = 0u; k < struct_len; ++k) {
      if (f.struct_name[k] != struct_name[k]) { eq = false; break; }
    }
    if (!eq) continue;
    const uint32_t sz = (f.size_bytes > 0u) ? f.size_bytes : 1u;
    const uint32_t end = f.offset + sz;
    if (end > max_end) max_end = end;
  }
  return max_end;
}

// Resolve a dynamic indexed access into an embedded array member of `struct_name`
// (e.g. `*(int *)(p + i * 4 + 16)` -> `p->arr[i]` or `*(int *)(p + i * 16 + 20)` -> `p->items[i].x`).
static bool resolve_dynamic_embedded_array(
    const UserDecompileContext& ctx,
    const char* struct_name,
    uint32_t struct_len,
    uint32_t const_offset,
    uint32_t stride,
    const char* idx_ptr,
    uint32_t idx_len,
    uint32_t deref_w,
    bool deref_fp,
    OutBuf& path_out) {
  if (stride == 0u || !idx_ptr || idx_len == 0u) return false;
  for (uint32_t i = 0u; i < ctx.struct_field_count; ++i) {
    const StructFieldEntry& f = ctx.struct_fields[i];
    if (f.struct_len != struct_len) continue;
    if (const_offset < f.offset) continue;
    if (f.size_bytes > 0u && const_offset >= f.offset + f.size_bytes) continue;
    bool eq = true;
    for (uint32_t k = 0u; k < struct_len; ++k) {
      if (f.struct_name[k] != struct_name[k]) { eq = false; break; }
    }
    if (!eq) continue;

    char elem_buf[HEX_USER_CTX_TYPE_CAP];
    uint32_t elem_len = 0u, elem_count = 0u;
    uint32_t elem_size = 0u;
    if (parse_array_type(f.field_type, f.type_len, elem_buf, sizeof(elem_buf), &elem_len, &elem_count)) {
      if (f.size_bytes > 0u && (f.size_bytes % elem_count) == 0u) {
        elem_size = f.size_bytes / elem_count;
      } else {
        bool e_fp = false, e_ptr = false;
        elem_size = parse_scalar_type_width(elem_buf, elem_len, &e_fp, &e_ptr);
      }
    } else if (f.size_bytes > stride && (f.size_bytes % stride) == 0u) {
      // Implicit fixed-size array where field_type is the element type and size_bytes is total array size.
      bool e_fp = false, e_ptr = false;
      const uint32_t sw = parse_scalar_type_width(f.field_type, f.type_len, &e_fp, &e_ptr);
      if (sw == stride) {
        elem_size = sw;
        elem_len = f.type_len;
        for (uint32_t k = 0u; k < elem_len; ++k) elem_buf[k] = f.field_type[k];
        elem_buf[elem_len] = '\0';
      } else if (!type_has_pointer_star(f.field_type, f.type_len)) {
        const char* sub_st = nullptr;
        uint32_t sub_len = 0u;
        if (extract_struct_name_from_type(f.field_type, f.type_len, &sub_st, &sub_len) &&
            ctx_has_struct_name(ctx, sub_st, sub_len)) {
          const uint32_t max_end = struct_max_field_end(ctx, sub_st, sub_len);
          const uint32_t aligned = (max_end + 7u) & ~7u;
          if (max_end > 0u && stride >= max_end && stride <= aligned) {
            elem_size = stride;
            elem_len = f.type_len;
            for (uint32_t k = 0u; k < elem_len; ++k) elem_buf[k] = f.field_type[k];
            elem_buf[elem_len] = '\0';
          }
        }
      }
    }
    if (elem_size != stride) continue;
    const uint32_t rem = const_offset - f.offset;
    if (rem >= elem_size) continue;

    const uint32_t saved_len = path_out.len;
    const bool saved_ov = path_out.overflow;
    path_out.put_bytes(f.field_name, f.field_len);
    path_out.put_ch('[');
    path_out.put_bytes(idx_ptr, idx_len);
    path_out.put_ch(']');
    if (!path_out.overflow &&
        resolve_in_member_type(
            ctx, elem_buf, elem_len, elem_size, rem, deref_w, deref_fp, 1u, path_out)) {
      return true;
    }
    path_out.len = saved_len;
    path_out.overflow = saved_ov;
  }
  return false;
}

// Strip balanced outer parentheses and surrounding whitespace ONLY (never leading C casts).
// Safe to call before splitting on top-level `+` so `(T)p + off` never loses its cast `(T)`.
static void strip_outer_parens(const char* s, uint32_t* io_a, uint32_t* io_b) {
  uint32_t a = *io_a;
  uint32_t b = *io_b;
  for (uint32_t iter = 0u; iter < 8u; ++iter) {
    while (a < b && is_space(s[a])) ++a;
    while (b > a && is_space(s[b - 1u])) --b;
    if (a >= b || s[a] != '(') break;
    uint32_t d = 1u;
    uint32_t close = a + 1u;
    while (close < b && d > 0u) {
      if (s[close] == '(') ++d;
      else if (s[close] == ')') --d;
      ++close;
    }
    if (d != 0u || close != b) break;
    ++a;
    --b;
  }
  while (a < b && is_space(s[a])) ++a;
  while (b > a && is_space(s[b - 1u])) --b;
  *io_a = a;
  *io_b = b;
}

// Strip balanced outer parentheses and up to 8 leading C cast prefixes like `(uintptr_t)`, `(uint8_t *)`.
// When `require_byte_stride` is true (because `+ offset` arithmetic applies to this span),
// returns false if any cast prefix is NOT a 1-byte-stride cast (e.g. rejects `(uint32_t *)p + 4`).
static bool strip_casts_and_parens(
    const char* s, uint32_t* io_a, uint32_t* io_b, bool require_byte_stride = false) {
  uint32_t a = *io_a;
  uint32_t b = *io_b;
  for (uint32_t iter = 0u; iter < 8u; ++iter) {
    while (a < b && is_space(s[a])) ++a;
    while (b > a && is_space(s[b - 1u])) --b;
    if (a >= b || s[a] != '(') break;
    uint32_t d = 1u;
    uint32_t close = a + 1u;
    while (close < b && d > 0u) {
      if (s[close] == '(') ++d;
      else if (s[close] == ')') --d;
      ++close;
    }
    if (d != 0u) return false;
    if (close == b) {
      // Whole span is wrapped in balanced parens: strip them.
      ++a;
      --b;
      continue;
    }
    // Leading `(type)` cast prefix before the expression.
    const char* cast_ptr = s + a + 1u;
    const uint32_t cast_len = (close - 1u) - (a + 1u);
    if (require_byte_stride) {
      if (!is_byte_stride_cast_token(cast_ptr, cast_len)) return false;
      a = close;
      continue;
    }
    if (looks_like_cast_token(cast_ptr, cast_len)) {
      a = close;
      continue;
    }
    break;
  }
  while (a < b && is_space(s[a])) ++a;
  while (b > a && is_space(s[b - 1u])) --b;
  *io_a = a;
  *io_b = b;
  return true;
}

static bool parse_u32_lit_with_suffix(const char* s, uint32_t a, uint32_t b, uint32_t* out) {
  while (a < b && is_space(s[a])) ++a;
  while (b > a && is_space(s[b - 1u])) --b;
  while (b > a && (s[b - 1u] == 'U' || s[b - 1u] == 'u' ||
                   s[b - 1u] == 'L' || s[b - 1u] == 'l')) {
    --b;
  }
  return parse_u32_num(s + a, b - a, out);
}

// Parse a scaled index term like `i * 16`, `16 * i`, `(int64_t)i * 16`, or `i << 4`.
static bool parse_scaled_index_term(
    const char* s, uint32_t a, uint32_t b,
    uint32_t* out_idx_a, uint32_t* out_idx_b, uint32_t* out_stride) {
  strip_casts_and_parens(s, &a, &b);
  if (a >= b) return false;
  uint32_t d = 0u;
  uint32_t op_pos = b;
  bool is_shift = false;
  for (uint32_t k = a; k < b; ++k) {
    if (s[k] == '(') ++d;
    else if (s[k] == ')' && d > 0u) --d;
    else if (d == 0u) {
      if (s[k] == '*') { op_pos = k; is_shift = false; break; }
      if (s[k] == '<' && k + 1u < b && s[k + 1u] == '<') { op_pos = k; is_shift = true; break; }
    }
  }
  if (op_pos >= b) return false;

  uint32_t la = a, lb = op_pos;
  uint32_t ra = is_shift ? (op_pos + 2u) : (op_pos + 1u);
  uint32_t rb = b;
  strip_casts_and_parens(s, &la, &lb);
  strip_casts_and_parens(s, &ra, &rb);

  auto is_clean_ident = [&](uint32_t ia, uint32_t ib) -> bool {
    if (ia >= ib || !is_alpha(s[ia])) return false;
    for (uint32_t k = ia; k < ib; ++k) {
      if (!is_ident_char(s[k])) return false;
    }
    return true;
  };

  if (is_shift) {
    uint32_t sh = 0u;
    if (!is_clean_ident(la, lb) || !parse_u32_lit_with_suffix(s, ra, rb, &sh) || sh > 20u) {
      return false;
    }
    *out_idx_a = la;
    *out_idx_b = lb;
    *out_stride = 1u << sh;
    return true;
  }

  uint32_t stride = 0u;
  if (is_clean_ident(la, lb) && parse_u32_lit_with_suffix(s, ra, rb, &stride) && stride > 0u) {
    *out_idx_a = la;
    *out_idx_b = lb;
    *out_stride = stride;
    return true;
  }
  if (is_clean_ident(ra, rb) && parse_u32_lit_with_suffix(s, la, lb, &stride) && stride > 0u) {
    *out_idx_a = ra;
    *out_idx_b = rb;
    *out_stride = stride;
    return true;
  }
  return false;
}

// Look up the bound struct name for variable `vname` (checking explicit ctx, rename, local_structs, cxx `this`).
static const char* resolve_var_struct_name(
    const UserDecompileContext& ctx,
    const LocalStructBindings* local_structs,
    const char* vname,
    uint32_t vlen,
    const char* renamed,
    uint32_t* out_slen) {
  auto find_in_ctx = [&](const char* vn, uint32_t vl) -> const char* {
    if (!vn || vl == 0u) return nullptr;
    for (uint32_t j = 0u; j < ctx.var_struct_count; ++j) {
      if (ctx.var_structs[j].var_len == vl) {
        bool eq = true;
        for (uint32_t k = 0u; k < vl; ++k) {
          if (ctx.var_structs[j].var_name[k] != vn[k]) { eq = false; break; }
        }
        if (eq) {
          *out_slen = ctx.var_structs[j].struct_len;
          return ctx.var_structs[j].struct_name;
        }
      }
    }
    return nullptr;
  };
  if (const char* st = find_in_ctx(vname, vlen)) return st;
  if (renamed) {
    if (const char* st = find_in_ctx(renamed, cstr_len(renamed))) return st;
  }
  if (local_structs) {
    if (const char* st = local_structs->lookup(vname, vlen, out_slen)) return st;
    if (renamed) {
      if (const char* st = local_structs->lookup(renamed, cstr_len(renamed), out_slen)) return st;
    }
  }
  // Reverse var_renames lookup: when DWARF param/var name (e.g. `p`, `head`, `s`) was already
  // emitted before user_context_apply, map `new_name -> old_name` (e.g. `p -> a1`) to find its struct.
  for (uint32_t j = 0u; j < ctx.var_rename_count; ++j) {
    if (ctx.var_renames[j].new_len == vlen) {
      bool eq = true;
      for (uint32_t k = 0u; k < vlen; ++k) {
        if (ctx.var_renames[j].new_name[k] != vname[k]) { eq = false; break; }
      }
      if (eq) {
        if (const char* st = find_in_ctx(ctx.var_renames[j].orig_name, ctx.var_renames[j].orig_len)) {
          return st;
        }
        if (local_structs) {
          if (const char* st = local_structs->lookup(
                  ctx.var_renames[j].orig_name, ctx.var_renames[j].orig_len, out_slen)) {
            return st;
          }
        }
      }
    }
  }
  // Check ctx.var_types for `<StructName> *` or `<StructName>` when var_structs wasn't explicitly bound.
  auto find_in_var_types = [&](const char* vn, uint32_t vl) -> const char* {
    if (!vn || vl == 0u) return nullptr;
    const char* ty = ctx.lookup_var_type(vn, vl);
    if (!ty) return nullptr;
    if (count_pointer_stars(ty, cstr_len(ty)) > 1u) return nullptr;
    const char* sub_st = nullptr;
    uint32_t sub_len = 0u;
    if (extract_struct_name_from_type(ty, cstr_len(ty), &sub_st, &sub_len) &&
        ctx_has_struct_name(ctx, sub_st, sub_len)) {
      *out_slen = sub_len;
      return sub_st;
    }
    return nullptr;
  };
  if (const char* st = find_in_var_types(vname, vlen)) return st;
  if (renamed) {
    if (const char* st = find_in_var_types(renamed, cstr_len(renamed))) return st;
  }
  if (str_eq(vname, vlen, "this_val")) {
    if (const char* st = find_in_ctx("this", 4u)) return st;
    if (const char* st = find_in_ctx("a1", 2u)) return st;
  }
  if (ctx.has_cxx_this_class() &&
      (str_eq(vname, vlen, "a1") || str_eq(vname, vlen, "x0") ||
       str_eq(vname, vlen, "rdi") || str_eq(vname, vlen, "rcx") ||
       str_eq(vname, vlen, "this") || str_eq(vname, vlen, "this_val"))) {
    *out_slen = ctx.cxx_this_class_len;
    return ctx.cxx_this_class;
  }
  return nullptr;
}

static const char* resolve_var_array_type(
    const UserDecompileContext& ctx,
    const LocalArrayBindings* local_arrays,
    const char* vname,
    uint32_t vlen,
    const char* renamed,
    uint32_t* out_tlen,
    const char** out_base_var = nullptr,
    uint32_t* out_base_len = nullptr,
    int32_t* out_base_off = nullptr) {
  auto fill_entry = [&](const LocalArrayBinding* e) -> const char* {
    *out_tlen = e->type_len;
    if (e->base_var_len > 0u && out_base_var && out_base_len && out_base_off) {
      *out_base_var = e->base_var;
      *out_base_len = e->base_var_len;
      *out_base_off = e->base_offset;
    }
    return e->type_str;
  };
  if (local_arrays) {
    if (const LocalArrayBinding* e = local_arrays->lookup(vname, vlen)) {
      return fill_entry(e);
    }
    if (renamed) {
      if (const LocalArrayBinding* e = local_arrays->lookup(renamed, cstr_len(renamed))) {
        return fill_entry(e);
      }
    }
  }
  auto check_var_type = [&](const char* vn, uint32_t vl) -> const char* {
    if (!vn || vl == 0u) return nullptr;
    if (const char* ty = ctx.lookup_var_type(vn, vl)) {
      *out_tlen = cstr_len(ty);
      return ty;
    }
    return nullptr;
  };
  if (const char* ty = check_var_type(vname, vlen)) return ty;
  if (renamed) {
    if (const char* ty = check_var_type(renamed, cstr_len(renamed))) return ty;
  }
  for (uint32_t j = 0u; j < ctx.var_rename_count; ++j) {
    if (ctx.var_renames[j].new_len == vlen) {
      bool eq = true;
      for (uint32_t k = 0u; k < vlen; ++k) {
        if (ctx.var_renames[j].new_name[k] != vname[k]) { eq = false; break; }
      }
      if (eq) {
        if (local_arrays) {
          if (const LocalArrayBinding* e = local_arrays->lookup(
                  ctx.var_renames[j].orig_name, ctx.var_renames[j].orig_len)) {
            *out_tlen = e->type_len;
            return e->type_str;
          }
        }
        if (const char* ty = check_var_type(ctx.var_renames[j].orig_name, ctx.var_renames[j].orig_len)) {
          return ty;
        }
      }
    }
  }
  return nullptr;
}

// Compute byte size of a type expression (supports scalars, fixed-size arrays, and structs).
static uint32_t estimate_type_size_bytes(
    const UserDecompileContext& ctx, const char* ty, uint32_t len, uint32_t depth = 0u) {
  if (depth >= 8u || !ty || len == 0u) return 0u;
  char elem_buf[HEX_USER_CTX_TYPE_CAP];
  uint32_t elem_len = 0u, elem_cnt = 0u;
  if (parse_array_type(ty, len, elem_buf, sizeof(elem_buf), &elem_len, &elem_cnt)) {
    const uint32_t esz = estimate_type_size_bytes(ctx, elem_buf, elem_len, depth + 1u);
    if (esz == 0u || elem_cnt > 0xFFFFFFFFu / esz) return 0u;
    return esz * elem_cnt;
  }
  if (type_has_pointer_star(ty, len)) return 8u;
  bool is_fp = false, is_ptr = false;
  const uint32_t sw = parse_scalar_type_width(ty, len, &is_fp, &is_ptr);
  if (sw > 0u) return sw;
  const char* st = nullptr;
  uint32_t slen = 0u;
  if (extract_struct_name_from_type(ty, len, &st, &slen) && ctx_has_struct_name(ctx, st, slen)) {
    const uint32_t mend = struct_max_field_end(ctx, st, slen);
    return (mend > 0u) ? ((mend + 7u) & ~7u) : 0u;
  }
  return 0u;
}

// Resolve `*(T *)(arr + offset)` or `*(T *)(arr + idx * stride + offset)` when `arr` has a known
// array type (`T[N]`, `T[N][M]`) or typed non-void pointer (`T *`).
static bool resolve_local_array_access(
    const UserDecompileContext& ctx,
    const char* arr_ty,
    uint32_t arr_ty_len,
    uint32_t offset,
    bool has_scaled,
    uint32_t stride,
    const char* idx_ptr,
    uint32_t idx_len,
    uint32_t deref_w,
    bool deref_fp,
    OutBuf& path_out) {
  char elem_buf[HEX_USER_CTX_TYPE_CAP];
  uint32_t elem_len = 0u, elem_cnt = 0u;
  if (parse_array_type(arr_ty, arr_ty_len, elem_buf, sizeof(elem_buf), &elem_len, &elem_cnt)) {
    const uint32_t elem_sz = estimate_type_size_bytes(ctx, elem_buf, elem_len);
    if (elem_sz == 0u) return false;
    if (has_scaled) {
      if (stride != elem_sz || offset >= elem_sz) return false;
      path_out.put_ch('[');
      path_out.put_bytes(idx_ptr, idx_len);
      path_out.put_ch(']');
      return !path_out.overflow &&
             resolve_in_member_type(
                 ctx, elem_buf, elem_len, elem_sz, offset, deref_w, deref_fp, 1u, path_out);
    }
    const uint32_t total_sz = (elem_cnt <= 0xFFFFFFFFu / elem_sz) ? (elem_sz * elem_cnt) : 0u;
    if (total_sz == 0u) return false;
    return resolve_in_member_type(
        ctx, arr_ty, arr_ty_len, total_sz, offset, deref_w, deref_fp, 0u, path_out);
  }

  // Pointer-to-array decay: `T (*)[N]` or `T (*)[N][M]` (e.g., `int (*)[3][4]` for `int a[][3][4]`).
  {
    uint32_t ptr_paren = arr_ty_len;
    for (uint32_t k = 0u; k + 2u < arr_ty_len; ++k) {
      if (arr_ty[k] == '(' && arr_ty[k + 1u] == '*' && arr_ty[k + 2u] == ')') {
        ptr_paren = k;
        break;
      }
    }
    if (ptr_paren < arr_ty_len && ptr_paren + 3u < arr_ty_len && arr_ty[ptr_paren + 3u] == '[') {
      uint32_t pe = ptr_paren;
      while (pe > 0u && is_space(arr_ty[pe - 1u])) --pe;
      const uint32_t suf_s = ptr_paren + 3u;
      const uint32_t suf_len = arr_ty_len - suf_s;
      char row_ty[HEX_USER_CTX_TYPE_CAP];
      if (pe > 0u && pe + suf_len < sizeof(row_ty)) {
        for (uint32_t k = 0u; k < pe; ++k) row_ty[k] = arr_ty[k];
        for (uint32_t k = 0u; k < suf_len; ++k) row_ty[pe + k] = arr_ty[suf_s + k];
        const uint32_t row_len = pe + suf_len;
        row_ty[row_len] = '\0';
        const uint32_t row_sz = estimate_type_size_bytes(ctx, row_ty, row_len);
        if (row_sz > 0u) {
          if (has_scaled) {
            if (stride == row_sz && offset < row_sz) {
              path_out.put_ch('[');
              path_out.put_bytes(idx_ptr, idx_len);
              path_out.put_ch(']');
              return !path_out.overflow &&
                     resolve_in_member_type(
                         ctx, row_ty, row_len, row_sz, offset, deref_w, deref_fp, 1u, path_out);
            }
            return false;
          }
          const uint32_t idx0 = offset / row_sz;
          const uint32_t rem0 = offset % row_sz;
          path_out.put_ch('[');
          path_out.put_u32(idx0);
          path_out.put_ch(']');
          return !path_out.overflow &&
                 resolve_in_member_type(
                     ctx, row_ty, row_len, row_sz, rem0, deref_w, deref_fp, 1u, path_out);
        }
      }
      return false;
    }
  }

  // Typed pointer `T *` (exactly one pointer star outside `<...>`).
  if (count_pointer_stars(arr_ty, arr_ty_len) == 1u) {
    uint32_t a = 0u, b = arr_ty_len;
    while (a < b && is_space(arr_ty[a])) ++a;
    while (b > a && (is_space(arr_ty[b - 1u]) || arr_ty[b - 1u] == '*')) --b;
    if (b <= a) return false;
    bool e_fp = false, e_ptr = false;
    const uint32_t elem_sz = parse_scalar_type_width(arr_ty + a, b - a, &e_fp, &e_ptr);
    if (elem_sz == 0u || !is_compatible_scalar_access(deref_w, deref_fp, elem_sz, e_fp)) {
      return false;
    }
    if (has_scaled) {
      if (stride != elem_sz || offset != 0u) return false;
      path_out.put_ch('[');
      path_out.put_bytes(idx_ptr, idx_len);
      path_out.put_ch(']');
      return !path_out.overflow;
    }
    if ((offset % elem_sz) != 0u) return false;
    path_out.put_ch('[');
    path_out.put_u32(offset / elem_sz);
    path_out.put_ch(']');
    return !path_out.overflow;
  }
  return false;
}

// Parse a parenthesized constant/scaled-index sum like `(i * 4 + 16)` or `(16 + 4)`
// so `((uintptr_t)p + (i * 4 + 16))` is flattened cleanly in try_rewrite_struct_deref.
static bool try_parse_const_or_scaled_sum(
    const char* s,
    uint32_t a,
    uint32_t b,
    int64_t* io_signed_off,
    bool* io_has_scaled,
    uint32_t* out_idx_a,
    uint32_t* out_idx_b,
    uint32_t* out_stride) {
  strip_outer_parens(s, &a, &b);
  if (a >= b) return false;
  uint32_t term_s[8], term_e[8];
  bool term_neg[8];
  uint32_t tcnt = 0u;
  uint32_t d = 0u;
  uint32_t ts = a;
  bool cur_neg = false;
  for (uint32_t k = a; k < b; ++k) {
    if (s[k] == '(') ++d;
    else if (s[k] == ')' && d > 0u) --d;
    else if (d == 0u && (s[k] == '+' || s[k] == '-')) {
      if (s[k] == '-' && k + 1u < b && s[k + 1u] == '>') return false;
      uint32_t non_ws = ts;
      while (non_ws < k && is_space(s[non_ws])) ++non_ws;
      if (non_ws >= k) continue;
      if (tcnt >= 7u) return false;
      term_s[tcnt] = ts;
      term_e[tcnt] = k;
      term_neg[tcnt] = cur_neg;
      ++tcnt;
      cur_neg = (s[k] == '-');
      ts = k + 1u;
    }
  }
  term_s[tcnt] = ts;
  term_e[tcnt] = b;
  term_neg[tcnt] = cur_neg;
  ++tcnt;
  if (tcnt <= 1u) return false;

  int64_t add_off = 0;
  bool local_scaled = false;
  uint32_t sia = 0u, sib = 0u, sst = 0u;
  for (uint32_t ti = 0u; ti < tcnt; ++ti) {
    uint32_t cval = 0u;
    if (parse_u32_lit_with_suffix(s, term_s[ti], term_e[ti], &cval)) {
      add_off += term_neg[ti] ? -static_cast<int64_t>(cval) : static_cast<int64_t>(cval);
      continue;
    }
    if (!term_neg[ti] && !*io_has_scaled && !local_scaled &&
        parse_scaled_index_term(s, term_s[ti], term_e[ti], &sia, &sib, &sst)) {
      local_scaled = true;
      continue;
    }
    return false;
  }
  *io_signed_off += add_off;
  if (local_scaled) {
    *io_has_scaled = true;
    *out_idx_a = sia;
    *out_idx_b = sib;
    *out_stride = sst;
  }
  return true;
}

// Try to parse a struct field dereference starting at `line[pos] == '*'`:
//   *(type *)((uintptr_t)(var) + offset)
//   *(const type *)((const uint8_t *)(var) + offset)
//   *(type *)(uintptr_t)(var + offset)
//   *(type *)(var + off1 + off2)
//   *(type *)((uintptr_t)var + idx * stride + offset)
//   *(type *)(uintptr_t)var
static uint32_t try_rewrite_struct_deref(
    const UserDecompileContext& ctx,
    const LocalStructBindings* local_structs,
    const LocalArrayBindings* local_arrays,
    const LocalStackFrameTracker* stack_frame,
    const LocalPtrBindings* local_ptrs,
    const char* line,
    uint32_t len,
    uint32_t pos,
    bool cxx_rename_a1,
    bool cxx_rename_x0,
    OutBuf& out) {
  if (pos >= len || line[pos] != '*') return 0u;
  uint32_t p = pos + 1u;
  while (p < len && is_space(line[p])) ++p;
  if (p >= len || line[p] != '(') return 0u;
  const uint32_t cast_open = p;
  uint32_t depth = 1u;
  uint32_t q = p + 1u;
  bool has_star = false;
  while (q < len && depth > 0u) {
    if (line[q] == '(') ++depth;
    else if (line[q] == ')') --depth;
    else if (line[q] == '*') has_star = true;
    ++q;
  }
  if (depth != 0u || !has_star) return 0u;
  const uint32_t cast_close = q - 1u;

  bool deref_fp = false, deref_ptr = false;
  const uint32_t deref_w = parse_deref_cast_width(
      line + cast_open + 1u, cast_close - (cast_open + 1u), &deref_fp, &deref_ptr);

  // Allow up to 8 chained intermediate cast(s) such as `*(uint32_t*)(uintptr_t)(uint64_t)(p + 16)`.
  uint32_t expr_open = 0u;
  uint32_t expr_close = 0u;
  bool bare_zero_ident = false;
  uint32_t bare_a = 0u;
  uint32_t bare_b = 0u;
  for (uint32_t step = 0u; step < 8u; ++step) {
    while (q < len && is_space(line[q])) ++q;
    if (q >= len) return 0u;
    if (line[q] != '(') {
      if (is_alpha(line[q])) {
        uint32_t id_end = q;
        while (id_end < len && is_ident_char(line[id_end])) ++id_end;
        uint32_t after = id_end;
        while (after < len && is_space(line[after])) ++after;
        bool bad_follow = false;
        if (after < len) {
          const char fc = line[after];
          const char fc2 = (after + 1u < len) ? line[after + 1u] : '\0';
          // Only reject postfix operators that bind tighter than unary `*` / cast in C.
          if (fc == '(' || fc == '[' || fc == '.' ||
              (fc == '-' && fc2 == '>') ||
              (fc == '+' && fc2 == '+') ||
              (fc == '-' && fc2 == '-')) {
            bad_follow = true;
          }
        }
        if (!bad_follow) {
          bare_zero_ident = true;
          bare_a = q;
          bare_b = id_end;
          q = id_end;
          break;
        }
      }
      return 0u;
    }
    expr_open = q;
    depth = 1u;
    ++q;
    while (q < len && depth > 0u) {
      if (line[q] == '(') ++depth;
      else if (line[q] == ')') --depth;
      ++q;
    }
    if (depth != 0u) return 0u;
    expr_close = q - 1u;
    uint32_t next_q = q;
    while (next_q < len && is_space(line[next_q])) ++next_q;
    if (next_q < len && (line[next_q] == '(' || is_alpha(line[next_q])) &&
        looks_like_cast_token(line + expr_open + 1u, expr_close - (expr_open + 1u))) {
      continue;
    }
    break;
  }

  uint32_t a = bare_zero_ident ? bare_a : (expr_open + 1u);
  uint32_t b = bare_zero_ident ? bare_b : expr_close;

  // Decompose additive/subtractive terms: base_var + optional scaled index +/- summed constant offsets.
  // Also handles nested `((uintptr_t)p + c1) - c2` while preserving PR #9857 stride safety:
  // never strip a leading cast `(T)` before splitting on top-level `+`/`-`, because in C `(T)p + off`
  // binds as `((T)p) + off` and non-1-byte-stride pointer casts must be rejected.
  int64_t signed_offset = 0;
  bool has_scaled = false;
  bool has_addition = false;
  uint32_t idx_a = 0u, idx_b = 0u, stride = 0u;
  uint32_t base_a = a, base_b = b;

  for (uint32_t peel = 0u; peel < 8u; ++peel) {
    strip_outer_parens(line, &base_a, &base_b);
    // Split `base_a..base_b` on top-level binary `+` or `-` into up to 8 terms.
    uint32_t term_s[8];
    uint32_t term_e[8];
    bool term_neg[8];
    uint32_t tcnt = 0u;
    {
      uint32_t d = 0u;
      uint32_t ts = base_a;
      bool cur_neg = false;
      for (uint32_t k = base_a; k < base_b; ++k) {
        if (line[k] == '(') ++d;
        else if (line[k] == ')' && d > 0u) --d;
        else if (d == 0u && (line[k] == '+' || line[k] == '-')) {
          if (line[k] == '-' && k + 1u < base_b && line[k + 1u] == '>') continue;  // `->`
          // Ensure non-empty LHS term so unary +/- is not treated as binary.
          uint32_t non_ws = ts;
          while (non_ws < k && is_space(line[non_ws])) ++non_ws;
          if (non_ws >= k) continue;
          if (tcnt >= 7u) return 0u;
          term_s[tcnt] = ts;
          term_e[tcnt] = k;
          term_neg[tcnt] = cur_neg;
          ++tcnt;
          cur_neg = (line[k] == '-');
          ts = k + 1u;
        }
      }
      term_s[tcnt] = ts;
      term_e[tcnt] = base_b;
      term_neg[tcnt] = cur_neg;
      ++tcnt;
    }
    if (tcnt <= 1u) {
      // No top-level `+`/`-`: peel a single leading cast wrapping the entire sub-expression
      // (e.g. `(uintptr_t)(p + 8)` or `(const uint8_t *)p`), enforcing byte-stride if `+`/`-` was seen.
      if (base_a < base_b && line[base_a] == '(') {
        uint32_t d = 1u;
        uint32_t close = base_a + 1u;
        while (close < base_b && d > 0u) {
          if (line[close] == '(') ++d;
          else if (line[close] == ')') --d;
          ++close;
        }
        if (d != 0u) return 0u;
        if (close < base_b) {
          const char* cast_ptr = line + base_a + 1u;
          const uint32_t cast_len = (close - 1u) - (base_a + 1u);
          if (has_addition) {
            if (!is_byte_stride_cast_token(cast_ptr, cast_len)) return 0u;
            base_a = close;
            continue;
          }
          if (looks_like_cast_token(cast_ptr, cast_len)) {
            base_a = close;
            continue;
          }
        }
      }
      break;
    }
    has_addition = true;

    uint32_t rem_idx = 8u;
    for (uint32_t ti = 0u; ti < tcnt; ++ti) {
      uint32_t ta = term_s[ti], tb = term_e[ti];
      uint32_t cval = 0u;
      if (parse_u32_lit_with_suffix(line, ta, tb, &cval)) {
        if (term_neg[ti]) {
          signed_offset -= static_cast<int64_t>(cval);
        } else {
          signed_offset += static_cast<int64_t>(cval);
        }
        continue;
      }
      if (!term_neg[ti]) {
        uint32_t sia = 0u, sib = 0u, sst = 0u;
        if (!has_scaled && parse_scaled_index_term(line, ta, tb, &sia, &sib, &sst)) {
          has_scaled = true;
          idx_a = sia;
          idx_b = sib;
          stride = sst;
          continue;
        }
      }
      if (!term_neg[ti] &&
          try_parse_const_or_scaled_sum(
              line, ta, tb, &signed_offset, &has_scaled, &idx_a, &idx_b, &stride)) {
        continue;
      }
      if (term_neg[ti] || rem_idx < 8u) return 0u;
      rem_idx = ti;
    }
    if (rem_idx >= 8u) return 0u;
    base_a = term_s[rem_idx];
    base_b = term_e[rem_idx];
  }

  uint32_t va = base_a;
  uint32_t vb = base_b;
  if (!strip_casts_and_parens(line, &va, &vb, has_addition)) return 0u;

  bool is_addr_of = false;
  if (va < vb && line[va] == '&') {
    is_addr_of = true;
    ++va;
    strip_outer_parens(line, &va, &vb);
  }
  if (va >= vb || !is_alpha(line[va])) return 0u;
  for (uint32_t k = va; k < vb; ++k) {
    if (!is_ident_char(line[k])) return 0u;
  }
  const uint32_t vlen = vb - va;

  const char* emit_var_ptr = line + va;
  uint32_t emit_var_len = vlen;
  const char* renamed = resolve_var_rename_with_cxx(ctx, line + va, vlen, cxx_rename_a1, cxx_rename_x0);
  uint32_t slen = 0u;
  const char* st = resolve_var_struct_name(ctx, local_structs, line + va, vlen, renamed, &slen);

  // Check shifted-pointer local binding (e.g. `v6 = (uintptr_t)p + 48; ... *(T*)((uintptr_t)v6 - 48)`).
  if ((!st || slen == 0u) && local_structs && !has_scaled) {
    const LocalStructBinding* sh = local_structs->lookup_entry(line + va, vlen);
    if (!sh && renamed) sh = local_structs->lookup_entry(renamed, cstr_len(renamed));
    if (sh && sh->base_var_len > 0u) {
      signed_offset += static_cast<int64_t>(sh->base_offset);
      st = sh->struct_name;
      slen = sh->struct_len;
      emit_var_ptr = sh->base_var;
      emit_var_len = sh->base_var_len;
      renamed = resolve_var_rename_with_cxx(ctx, emit_var_ptr, emit_var_len, cxx_rename_a1, cxx_rename_x0);
    }
  }
  if (signed_offset > 0xFFFFFFFFll) return 0u;
  if (signed_offset < 0) {
    if (!is_addr_of && !has_scaled && stack_frame && stack_frame->sp_valid) {
      int64_t base_buf_off = 0;
      if (stack_frame->lookup_base_offset(emit_var_ptr, emit_var_len, &base_buf_off)) {
        const int64_t final_off = base_buf_off + signed_offset;
        const uint32_t min_access = (deref_w > 0u) ? deref_w : 1u;
        if (final_off >= 0 &&
            final_off + static_cast<int64_t>(min_access) <= static_cast<int64_t>(stack_frame->buf_size)) {
          out.put_cstr("*(");
          out.put_bytes(line + cast_open + 1u, cast_close - (cast_open + 1u));
          out.put_cstr(")&");
          out.put_bytes(stack_frame->buf_name, stack_frame->buf_len);
          out.put_ch('[');
          out.put_u32(static_cast<uint32_t>(final_off));
          out.put_ch(']');
          return q - pos;
        }
      }
    }
    return 0u;
  }
  const uint32_t offset = static_cast<uint32_t>(signed_offset);

  if (!st || slen == 0u) {
    uint32_t arr_ty_len = 0u;
    const char* arr_base = nullptr;
    uint32_t arr_base_len = 0u;
    int32_t arr_base_off = 0;
    const char* arr_ty = resolve_var_array_type(
        ctx, local_arrays, emit_var_ptr, emit_var_len, renamed, &arr_ty_len,
        &arr_base, &arr_base_len, &arr_base_off);
    if (arr_ty && arr_ty_len > 0u) {
      const int64_t eff_arr_off = static_cast<int64_t>(offset) + static_cast<int64_t>(arr_base_off);
      if (eff_arr_off >= 0 && eff_arr_off <= 0xFFFFFFFFll) {
        char apath_buf[256];
        OutBuf apath_out{apath_buf, static_cast<uint32_t>(sizeof(apath_buf)), 0u, false};
        if (resolve_local_array_access(
                ctx, arr_ty, arr_ty_len, static_cast<uint32_t>(eff_arr_off), has_scaled, stride,
                line + idx_a, idx_b - idx_a, deref_w, deref_fp, apath_out)) {
          if (arr_base && arr_base_len > 0u) {
            const char* bren = resolve_var_rename_with_cxx(
                ctx, arr_base, arr_base_len, cxx_rename_a1, cxx_rename_x0);
            if (bren) out.put_cstr(bren);
            else out.put_bytes(arr_base, arr_base_len);
          } else {
            if (renamed) out.put_cstr(renamed);
            else out.put_bytes(emit_var_ptr, emit_var_len);
          }
          out.put_bytes(apath_buf, apath_out.len);
          return q - pos;
        }
      }
    }
    // Local stack_ptr / derived frame pointer -> `*(T *)&local_buf[idx]` (100% C11 safe, zero int-conversion).
    if (!is_addr_of && !has_scaled && stack_frame && stack_frame->sp_valid) {
      int64_t base_buf_off = 0;
      if (stack_frame->lookup_base_offset(emit_var_ptr, emit_var_len, &base_buf_off)) {
        const int64_t final_off = base_buf_off + signed_offset;
        const uint32_t min_access = (deref_w > 0u) ? deref_w : 1u;
        if (final_off >= 0 &&
            final_off + static_cast<int64_t>(min_access) <= static_cast<int64_t>(stack_frame->buf_size)) {
          out.put_cstr("*(");
          out.put_bytes(line + cast_open + 1u, cast_close - (cast_open + 1u));
          out.put_cstr(")&");
          out.put_bytes(stack_frame->buf_name, stack_frame->buf_len);
          out.put_ch('[');
          out.put_u32(static_cast<uint32_t>(final_off));
          out.put_ch(']');
          return q - pos;
        }
      }
    }
    // Pointer-parameter / derived-pointer offset: rewrite `*(T *)(var1 + off)` or `*(T *)(var1 + i * W)`
    // to `((T *)arr)[idx]` (when aligned) or `*(T *)&((uint8_t *)arr)[off]` (unaligned).
    if (!is_addr_of && local_ptrs) {
      const LocalPtrBinding* pb = local_ptrs->lookup(emit_var_ptr, emit_var_len);
      if (!pb && renamed) pb = local_ptrs->lookup(renamed, cstr_len(renamed));
      if (pb) {
        if (!has_scaled && has_addition) {
          const int64_t total_off = pb->base_offset + signed_offset;
          if (total_off >= 0 && total_off <= 0xFFFFFFFFll) {
            const uint32_t uoff = static_cast<uint32_t>(total_off);
            if (deref_w > 0u && (uoff % deref_w) == 0u) {
              out.put_cstr("((");
              out.put_bytes(line + cast_open + 1u, cast_close - (cast_open + 1u));
              out.put_ch(')');
              out.put_bytes(pb->base_var, pb->base_var_len);
              out.put_cstr(")[");
              out.put_u32(uoff / deref_w);
              out.put_ch(']');
              return q - pos;
            }
            out.put_cstr("*(");
            out.put_bytes(line + cast_open + 1u, cast_close - (cast_open + 1u));
            out.put_cstr(")&((uint8_t *)");
            out.put_bytes(pb->base_var, pb->base_var_len);
            out.put_cstr(")[");
            out.put_u32(uoff);
            out.put_ch(']');
            return q - pos;
          }
        } else if (has_scaled && deref_w > 0u && stride == deref_w && pb->base_offset >= 0 &&
                   ((pb->base_offset + static_cast<int64_t>(offset)) % static_cast<int64_t>(deref_w)) == 0) {
          const uint32_t elem_off = static_cast<uint32_t>(
              (pb->base_offset + static_cast<int64_t>(offset)) / static_cast<int64_t>(deref_w));
          out.put_cstr("((");
          out.put_bytes(line + cast_open + 1u, cast_close - (cast_open + 1u));
          out.put_ch(')');
          out.put_bytes(pb->base_var, pb->base_var_len);
          out.put_cstr(")[");
          out.put_bytes(line + idx_a, idx_b - idx_a);
          if (elem_off > 0u) {
            out.put_cstr(" + ");
            out.put_u32(elem_off);
          }
          out.put_ch(']');
          return q - pos;
        }
      }
    }
    // Global byte buffer offset: `*(T *)((uint8_t *)__hex_global_XXXX_buf + off)` -> `*(T *)&((uint8_t *)__hex_global_XXXX_buf)[off]`.
    if (!is_addr_of && !has_scaled && has_addition && signed_offset >= 0 &&
        starts_with(emit_var_ptr, emit_var_len, "__hex_global_")) {
      out.put_cstr("*(");
      out.put_bytes(line + cast_open + 1u, cast_close - (cast_open + 1u));
      out.put_cstr(")&((uint8_t *)");
      out.put_bytes(emit_var_ptr, emit_var_len);
      out.put_cstr(")[");
      out.put_u32(offset);
      out.put_ch(']');
      return q - pos;
    }
    return 0u;
  }

  char path_buf[256];
  OutBuf path_out{path_buf, static_cast<uint32_t>(sizeof(path_buf)), 0u, false};

  const char* op_acc = is_addr_of ? "." : "->";
  const uint32_t op_acc_len = is_addr_of ? 1u : 2u;

  if (has_scaled) {
    // Try embedded array member `p->arr[idx]` / `p->items[idx].field` first.
    if (resolve_dynamic_embedded_array(
            ctx, st, slen, offset, stride, line + idx_a, idx_b - idx_a, deref_w, deref_fp, path_out)) {
      if (renamed) out.put_cstr(renamed);
      else out.put_bytes(emit_var_ptr, emit_var_len);
      out.put_bytes(op_acc, op_acc_len);
      out.put_bytes(path_buf, path_out.len);
      return q - pos;
    }
    // Otherwise try array-of-struct indexing `arr[idx].field` when stride matches struct size.
    const uint32_t max_end = struct_max_field_end(ctx, st, slen);
    const uint32_t aligned_end = (max_end + 7u) & ~7u;
    if (!is_addr_of && max_end > 0u && offset < stride && stride >= max_end && stride <= aligned_end &&
        resolve_struct_field_path(ctx, st, slen, offset, deref_w, deref_fp, 0u, path_out)) {
      if (renamed) out.put_cstr(renamed);
      else out.put_bytes(emit_var_ptr, emit_var_len);
      out.put_ch('[');
      out.put_bytes(line + idx_a, idx_b - idx_a);
      out.put_bytes("].", 2u);
      out.put_bytes(path_buf, path_out.len);
      return q - pos;
    }
    return 0u;
  }

  if (!resolve_struct_field_path(ctx, st, slen, offset, deref_w, deref_fp, 0u, path_out)) {
    return 0u;
  }

  if (renamed) {
    out.put_cstr(renamed);
  } else {
    out.put_bytes(emit_var_ptr, emit_var_len);
  }
  out.put_bytes(op_acc, op_acc_len);
  out.put_bytes(path_buf, path_out.len);
  return q - pos;
}

static void transform_code_line_depth(
    const UserDecompileContext& ctx,
    const LocalStructBindings* local_structs,
    const LocalArrayBindings* local_arrays,
    const LocalStackFrameTracker* stack_frame,
    const LocalPtrBindings* local_ptrs,
    const char* line,
    uint32_t len,
    bool cxx_rename_a1,
    bool cxx_rename_x0,
    bool* in_block_comment,
    uint32_t depth,
    OutBuf& out);

// Recursively rewrite ObjC bracket sends `[recv sel:arg1 key:arg2]` -> `objc_msgSend(...)`.
static uint32_t try_rewrite_objc_bracket(
    const UserDecompileContext& ctx,
    const LocalStructBindings* local_structs,
    const LocalArrayBindings* local_arrays,
    const LocalStackFrameTracker* stack_frame,
    const LocalPtrBindings* local_ptrs,
    const char* line,
    uint32_t len,
    uint32_t pos,
    bool cxx_rename_a1,
    bool cxx_rename_x0,
    uint32_t rec_depth,
    OutBuf& out) {
  if (rec_depth >= 8u || pos >= len || line[pos] != '[') return 0u;
  if (pos > 0u) {
    const char prev = line[pos - 1u];
    if (is_ident_char(prev) || prev == ')' || prev == ']') return 0u;
  }
  uint32_t depth = 1u;
  uint32_t q = pos + 1u;
  bool in_str = false;
  bool in_chr = false;
  while (q < len && depth > 0u) {
    const char c = line[q];
    if (in_str) {
      if (c == '\\' && q + 1u < len) { ++q; }
      else if (c == '"') in_str = false;
    } else if (in_chr) {
      if (c == '\\' && q + 1u < len) { ++q; }
      else if (c == '\'') in_chr = false;
    } else {
      if (c == '"') in_str = true;
      else if (c == '\'') in_chr = true;
      else if (c == '[') ++depth;
      else if (c == ']') --depth;
    }
    ++q;
  }
  if (depth != 0u) return 0u;
  if (pos > 0u && (line[pos - 1u] == '-' || line[pos - 1u] == '+')) {
    uint32_t after_q = q;
    while (after_q < len && is_space(line[after_q])) ++after_q;
    if (after_q < len && line[after_q] == '(') return 0u;
  }
  const uint32_t inner_start = pos + 1u;
  const uint32_t inner_end = q - 1u;
  uint32_t p = inner_start;
  while (p < inner_end && is_space(line[p])) ++p;
  if (p >= inner_end) return 0u;

  const uint32_t recv_start = p;
  uint32_t d_paren = 0u, d_brack = 0u;
  in_str = false;
  in_chr = false;
  while (p < inner_end) {
    const char c = line[p];
    if (in_str) {
      if (c == '\\' && p + 1u < inner_end) { ++p; }
      else if (c == '"') in_str = false;
    } else if (in_chr) {
      if (c == '\\' && p + 1u < inner_end) { ++p; }
      else if (c == '\'') in_chr = false;
    } else {
      if (c == '"') in_str = true;
      else if (c == '\'') in_chr = true;
      else if (c == '(') ++d_paren;
      else if (c == ')' && d_paren > 0u) --d_paren;
      else if (c == '[') ++d_brack;
      else if (c == ']' && d_brack > 0u) --d_brack;
      else if (d_paren == 0u && d_brack == 0u && is_space(c)) break;
    }
    ++p;
  }
  const uint32_t recv_end = p;
  while (p < inner_end && is_space(line[p])) ++p;
  if (recv_end == recv_start || p >= inner_end) return 0u;

  char sel_buf[128];
  uint32_t sel_len = 0u;
  struct ArgSpan { uint32_t s; uint32_t e; };
  ArgSpan args[8];
  uint32_t argc = 0u;

  // Check for top-level ':' (respecting brackets, parens, strings, chars).
  bool has_colon = false;
  {
    uint32_t dp = 0u, db = 0u;
    bool s_in = false, c_in = false;
    for (uint32_t k = p; k < inner_end; ++k) {
      const char ch = line[k];
      if (s_in) {
        if (ch == '\\' && k + 1u < inner_end) ++k;
        else if (ch == '"') s_in = false;
      } else if (c_in) {
        if (ch == '\\' && k + 1u < inner_end) ++k;
        else if (ch == '\'') c_in = false;
      } else {
        if (ch == '"') s_in = true;
        else if (ch == '\'') c_in = true;
        else if (ch == '(') ++dp;
        else if (ch == ')' && dp > 0u) --dp;
        else if (ch == '[') ++db;
        else if (ch == ']' && db > 0u) --db;
        else if (dp == 0u && db == 0u && ch == ':') {
          has_colon = true;
          break;
        }
      }
    }
  }

  if (!has_colon) {
    uint32_t se = inner_end;
    while (se > p && is_space(line[se - 1u])) --se;
    if (se <= p || !is_alpha(line[p])) return 0u;
    for (uint32_t k = p; k < se; ++k) {
      if (!is_ident_char(line[k])) return 0u;
      if (sel_len + 1u >= sizeof(sel_buf)) return 0u;
      sel_buf[sel_len++] = line[k];
    }
  } else {
    while (p < inner_end) {
      while (p < inner_end && is_space(line[p])) ++p;
      if (p >= inner_end) break;
      const uint32_t ks = p;
      while (p < inner_end && is_ident_char(line[p])) ++p;
      if (p >= inner_end || line[p] != ':') return 0u;
      const uint32_t klen = p - ks;
      if (sel_len + klen + 1u >= sizeof(sel_buf)) return 0u;
      for (uint32_t i = 0u; i < klen; ++i) sel_buf[sel_len++] = line[ks + i];
      sel_buf[sel_len++] = ':';
      ++p;
      while (p < inner_end && is_space(line[p])) ++p;
      const uint32_t as = p;
      d_paren = 0u;
      d_brack = 0u;
      in_str = false;
      in_chr = false;
      uint32_t ae = inner_end;
      while (p < inner_end) {
        const char c = line[p];
        if (in_str) {
          if (c == '\\' && p + 1u < inner_end) { ++p; }
          else if (c == '"') in_str = false;
        } else if (in_chr) {
          if (c == '\\' && p + 1u < inner_end) { ++p; }
          else if (c == '\'') in_chr = false;
        } else {
          if (c == '"') in_str = true;
          else if (c == '\'') in_chr = true;
          else if (c == '(') ++d_paren;
          else if (c == ')' && d_paren > 0u) --d_paren;
          else if (c == '[') ++d_brack;
          else if (c == ']' && d_brack > 0u) --d_brack;
          else if (d_paren == 0u && d_brack == 0u && is_space(c)) {
            uint32_t nx = p;
            while (nx < inner_end && is_space(line[nx])) ++nx;
            uint32_t id_end = nx;
            while (id_end < inner_end && is_ident_char(line[id_end])) ++id_end;
            if (id_end > nx && id_end < inner_end && line[id_end] == ':') {
              ae = p;
              p = nx;
              break;
            }
          }
        }
        ++p;
      }
      while (ae > as && is_space(line[ae - 1u])) --ae;
      if (argc >= 8u || ae <= as) return 0u;
      args[argc++] = ArgSpan{as, ae};
    }
  }

  out.put_cstr("objc_msgSend(");
  bool inner_bc = false;
  transform_code_line_depth(
      ctx, local_structs, local_arrays, stack_frame, local_ptrs, line + recv_start, recv_end - recv_start,
      cxx_rename_a1, cxx_rename_x0, &inner_bc, rec_depth + 1u, out);
  out.put_cstr(", \"");
  out.put_bytes(sel_buf, sel_len);
  out.put_ch('"');
  for (uint32_t i = 0u; i < argc; ++i) {
    out.put_cstr(", ");
    bool arg_bc = false;
    transform_code_line_depth(
        ctx, local_structs, local_arrays, stack_frame, local_ptrs, line + args[i].s, args[i].e - args[i].s,
        cxx_rename_a1, cxx_rename_x0, &arg_bc, rec_depth + 1u, out);
  }
  out.put_ch(')');
  return q - pos;
}

static void transform_code_line_depth(
    const UserDecompileContext& ctx,
    const LocalStructBindings* local_structs,
    const LocalArrayBindings* local_arrays,
    const LocalStackFrameTracker* stack_frame,
    const LocalPtrBindings* local_ptrs,
    const char* line,
    uint32_t len,
    bool cxx_rename_a1,
    bool cxx_rename_x0,
    bool* in_block_comment,
    uint32_t rec_depth,
    OutBuf& out) {
  uint32_t i = 0u;
  bool in_str = false;
  bool in_chr = false;
  while (i < len) {
    const char c = line[i];
    if (*in_block_comment) {
      out.put_ch(c);
      if (c == '*' && i + 1u < len && line[i + 1u] == '/') {
        out.put_ch('/');
        i += 2u;
        *in_block_comment = false;
        continue;
      }
      ++i;
      continue;
    }
    if (in_str) {
      out.put_ch(c);
      if (c == '\\' && i + 1u < len) {
        out.put_ch(line[i + 1u]);
        i += 2u;
        continue;
      }
      if (c == '"') in_str = false;
      ++i;
      continue;
    }
    if (in_chr) {
      out.put_ch(c);
      if (c == '\\' && i + 1u < len) {
        out.put_ch(line[i + 1u]);
        i += 2u;
        continue;
      }
      if (c == '\'') in_chr = false;
      ++i;
      continue;
    }
    if (c == '/' && i + 1u < len && line[i + 1u] == '/') {
      out.put_bytes(line + i, len - i);
      return;
    }
    if (c == '/' && i + 1u < len && line[i + 1u] == '*') {
      out.put_bytes("/*", 2u);
      i += 2u;
      *in_block_comment = true;
      continue;
    }
    if (c == '"') {
      in_str = true;
      out.put_ch(c);
      ++i;
      continue;
    }
    if (c == '\'') {
      in_chr = true;
      out.put_ch(c);
      ++i;
      continue;
    }
    if (is_digit(c)) {
      const uint32_t start = i++;
      while (i < len && (is_ident_char(line[i]) || line[i] == '.')) ++i;
      out.put_bytes(line + start, i - start);
      continue;
    }
    if (c == '*') {
      const uint32_t consumed = try_rewrite_struct_deref(
          ctx, local_structs, local_arrays, stack_frame, local_ptrs, line, len, i, cxx_rename_a1, cxx_rename_x0, out);
      if (consumed > 0u) {
        i += consumed;
        continue;
      }
    }
    if (c == '[' && ctx.objc_c_syntax) {
      const uint32_t consumed = try_rewrite_objc_bracket(
          ctx, local_structs, local_arrays, stack_frame, local_ptrs, line, len, i, cxx_rename_a1, cxx_rename_x0, rec_depth, out);
      if (consumed > 0u) {
        i += consumed;
        continue;
      }
    }
    if (is_alpha(c)) {
      const bool after_member =
          (i >= 1u && line[i - 1u] == '.') ||
          (i >= 2u && line[i - 2u] == '-' && line[i - 1u] == '>');
      const uint32_t start = i++;
      while (i < len && is_ident_char(line[i])) ++i;
      const uint32_t tok_len = i - start;

      if (!after_member) {
        if (ctx.name_count > 0u && tok_len > 4u && starts_with(line + start, tok_len, "sub_")) {
          uint64_t addr = 0ULL;
          if (parse_u64_hex(line + start + 4u, tok_len - 4u, &addr)) {
            const char* sym = ctx.lookup_name(addr);
            if (sym) {
              out.put_cstr(sym);
              continue;
            }
          }
        }
        const char* renamed = resolve_var_rename_with_cxx(
            ctx, line + start, tok_len, cxx_rename_a1, cxx_rename_x0);
        if (renamed) {
          out.put_cstr(renamed);
          continue;
        }
      }
      out.put_bytes(line + start, tok_len);
      continue;
    }
    out.put_ch(c);
    ++i;
  }
}

static void record_local_array_binding(
    const UserDecompileContext& ctx,
    LocalArrayBindings* local_arrays,
    const char* vname,
    uint32_t vlen,
    const char* ty_str,
    uint32_t ty_len) {
  if (!local_arrays || !vname || vlen == 0u || !ty_str || ty_len == 0u) return;
  char elem_buf[HEX_USER_CTX_TYPE_CAP];
  uint32_t elem_len = 0u, elem_cnt = 0u;
  bool is_ptr_to_arr = false;
  for (uint32_t k = 0u; k + 3u < ty_len; ++k) {
    if (ty_str[k] == '(' && ty_str[k + 1u] == '*' && ty_str[k + 2u] == ')' && ty_str[k + 3u] == '[') {
      is_ptr_to_arr = true;
      break;
    }
  }
  if (is_ptr_to_arr ||
      parse_array_type(ty_str, ty_len, elem_buf, sizeof(elem_buf), &elem_len, &elem_cnt) ||
      count_pointer_stars(ty_str, ty_len) == 1u) {
    // Only bind if element size is known (excludes `void *`).
    if (estimate_type_size_bytes(ctx, ty_str, ty_len) > 0u) {
      local_arrays->bind(vname, vlen, ty_str, ty_len);
    }
  }
}

static void record_local_struct_binding(
    const UserDecompileContext& ctx,
    LocalStructBindings* local_structs,
    const char* vname,
    uint32_t vlen,
    const char* ty_str,
    uint32_t ty_len,
    const char* init_str,
    uint32_t init_len);

static bool try_transform_signature_line(
    const UserDecompileContext& ctx,
    LocalStructBindings* local_structs,
    LocalArrayBindings* local_arrays,
    LocalPtrBindings* local_ptrs,
    const char* line,
    uint32_t len,
    bool* out_cxx_rename_a1,
    bool* out_cxx_rename_x0,
    OutBuf& out) {
  if (is_prelude_or_non_sig(line, len)) return false;
  uint32_t open = len;
  uint32_t close = len;
  uint32_t bracket_depth = 0u;
  for (uint32_t i = 0u; i < len; ++i) {
    if (line[i] == '/' && i + 1u < len && line[i + 1u] == '/') break;
    if (line[i] == '[') { ++bracket_depth; continue; }
    if (line[i] == ']' && bracket_depth > 0u) { --bracket_depth; continue; }
    if (line[i] == '(' && bracket_depth == 0u) { open = i; break; }
  }
  if (open >= len) return false;
  uint32_t paren_depth = 1u;
  for (uint32_t i = open + 1u; i < len; ++i) {
    if (line[i] == '/' && i + 1u < len && line[i + 1u] == '/') break;
    if (line[i] == '(') { ++paren_depth; continue; }
    if (line[i] == ')') {
      --paren_depth;
      if (paren_depth == 0u) { close = i; break; }
    }
  }
  if (close >= len || close <= open) return false;

  uint32_t head_end = open;
  while (head_end > 0u && is_space(line[head_end - 1u])) --head_end;
  if (head_end == 0u) return false;
  uint32_t name_start = head_end;
  if (head_end > 2u && line[head_end - 1u] == ']') {
    uint32_t open_br = head_end - 1u;
    while (open_br > 0u && line[open_br] != '[') --open_br;
    if (open_br > 0u && line[open_br] == '[' &&
        (line[open_br - 1u] == '-' || line[open_br - 1u] == '+')) {
      name_start = open_br - 1u;
    }
  }
  if (name_start == head_end) {
    while (name_start > 0u && (is_ident_char(line[name_start - 1u]) || line[name_start - 1u] == ':')) {
      --name_start;
    }
  }
  if (name_start == head_end || is_control_keyword(line + name_start, head_end - name_start)) {
    return false;
  }
  uint32_t ret_start = 0u;
  while (ret_start < name_start && is_space(line[ret_start])) ++ret_start;
  uint32_t ret_end = name_start;
  while (ret_end > ret_start && is_space(line[ret_end - 1u])) --ret_end;
  if (ret_end <= ret_start) return false;

  // Determine which single parameter (`a1` or `x0`) is the C++ `this` receiver.
  bool sig_has_a1 = false;
  bool sig_has_x0 = false;
  if (ctx.has_cxx_this_class()) {
    uint32_t sp = open + 1u;
    while (sp < close) {
      uint32_t se = sp;
      uint32_t d = 0u;
      while (se < close) {
        if (line[se] == '(') ++d;
        else if (line[se] == ')' && d > 0u) --d;
        else if (d == 0u && line[se] == ',') break;
        ++se;
      }
      uint32_t b = se;
      while (b > sp && is_space(line[b - 1u])) --b;
      uint32_t id_s = b;
      while (id_s > sp && is_ident_char(line[id_s - 1u])) --id_s;
      if (str_eq(line + id_s, b - id_s, "a1")) sig_has_a1 = true;
      else if (str_eq(line + id_s, b - id_s, "x0")) sig_has_x0 = true;
      sp = (se < close) ? (se + 1u) : close;
    }
  }
  const bool cxx_rename_a1 = ctx.has_cxx_this_class() && sig_has_a1;
  const bool cxx_rename_x0 = ctx.has_cxx_this_class() && !sig_has_a1 && sig_has_x0;
  *out_cxx_rename_a1 = cxx_rename_a1;
  *out_cxx_rename_x0 = cxx_rename_x0;

  out.put_bytes(line, ret_start);
  if (ctx.has_ret_type()) {
    out.put_bytes(ctx.ret_type, ctx.ret_type_len);
  } else {
    out.put_bytes(line + ret_start, ret_end - ret_start);
  }
  out.put_ch(' ');

  if (ctx.has_func_name()) {
    out.put_bytes(ctx.func_name, ctx.func_name_len);
  } else {
    out.put_bytes(line + name_start, head_end - name_start);
  }

  out.put_ch('(');
  uint32_t p = open + 1u;
  uint32_t param_idx = 0u;
  while (p < close) {
    uint32_t seg_end = p;
    uint32_t d = 0u;
    while (seg_end < close) {
      if (line[seg_end] == '(') ++d;
      else if (line[seg_end] == ')' && d > 0u) --d;
      else if (d == 0u && line[seg_end] == ',') break;
      ++seg_end;
    }
    if (param_idx > 0u) out.put_bytes(", ", 2u);
    uint32_t a = p;
    uint32_t b = seg_end;
    while (a < b && is_space(line[a])) ++a;
    while (b > a && is_space(line[b - 1u])) --b;

    if (str_eq(line + a, b - a, "void") || a >= b) {
      out.put_bytes(line + a, b - a);
    } else {
      uint32_t id_s = b;
      while (id_s > a && is_ident_char(line[id_s - 1u])) --id_s;
      uint32_t ty_e = id_s;
      while (ty_e > a && is_space(line[ty_e - 1u])) --ty_e;
      if (id_s < b && ty_e > a) {
        const char* pname = line + id_s;
        const uint32_t plen = b - id_s;
        const char* renamed = resolve_var_rename_with_cxx(
            ctx, pname, plen, cxx_rename_a1, cxx_rename_x0);
        const char* ty_ov = ctx.lookup_var_type(pname, plen);
        if (!ty_ov && renamed) ty_ov = ctx.lookup_var_type(renamed, cstr_len(renamed));
        if (ty_ov) {
          const uint32_t orig_stars = count_pointer_stars(line + a, ty_e - a);
          auto has_void_kw = [](const char* buf, uint32_t blen) -> bool {
            for (uint32_t k = 0u; k + 4u <= blen; ++k) {
              if (buf[k] == 'v' && buf[k + 1u] == 'o' && buf[k + 2u] == 'i' && buf[k + 3u] == 'd' &&
                  (k == 0u || !is_ident_char(buf[k - 1u])) &&
                  (k + 4u == blen || !is_ident_char(buf[k + 4u]))) return true;
            }
            return false;
          };
          const bool orig_is_void_ptr = orig_stars > 0u && has_void_kw(line + a, ty_e - a);
          const uint32_t ov_len = cstr_len(ty_ov);
          const uint32_t ov_stars = count_pointer_stars(ty_ov, ov_len);
          const bool ov_is_void_ptr = ov_stars > 0u && has_void_kw(ty_ov, ov_len);
          if (orig_stars > 0u && !orig_is_void_ptr && (ov_stars == 0u || ov_is_void_ptr)) {
            ty_ov = nullptr;
          }
        }
        if (!ty_ov && ((cxx_rename_a1 && str_eq(pname, plen, "a1")) ||
                       (cxx_rename_x0 && str_eq(pname, plen, "x0")))) {
          out.put_bytes(ctx.cxx_this_class, ctx.cxx_this_class_len);
          out.put_bytes(" *", 2u);
        } else if (ty_ov) {
          out.put_cstr(ty_ov);
          const uint32_t tl = cstr_len(ty_ov);
          if (tl > 0u && ty_ov[tl - 1u] != '*') out.put_ch(' ');
        } else {
          out.put_bytes(line + a, ty_e - a);
          if (line[ty_e - 1u] != '*') out.put_ch(' ');
        }
        const char* eff_ty = ty_ov ? ty_ov : (line + a);
        const uint32_t eff_len = ty_ov ? cstr_len(ty_ov) : (ty_e - a);
        record_local_struct_binding(ctx, local_structs, pname, plen, eff_ty, eff_len, nullptr, 0u);
        record_local_array_binding(ctx, local_arrays, pname, plen, eff_ty, eff_len);
        if (renamed) {
          record_local_struct_binding(ctx, local_structs, renamed, cstr_len(renamed), eff_ty, eff_len, nullptr, 0u);
          record_local_array_binding(ctx, local_arrays, renamed, cstr_len(renamed), eff_ty, eff_len);
        }
        if (local_ptrs && type_has_pointer_star(eff_ty, eff_len)) {
          const char* bname = renamed ? renamed : pname;
          const uint32_t blen = renamed ? cstr_len(renamed) : plen;
          local_ptrs->bind(pname, plen, bname, blen, 0);
          if (renamed) local_ptrs->bind(renamed, cstr_len(renamed), bname, blen, 0);
        }
        if (renamed) out.put_cstr(renamed);
        else out.put_bytes(pname, plen);
      } else {
        out.put_bytes(line + a, b - a);
      }
    }
    ++param_idx;
    p = (seg_end < close) ? (seg_end + 1u) : close;
  }
  out.put_bytes(line + close, len - close);
  return true;
}

static bool is_valid_local_decl_type_prefix(const char* s, uint32_t len) {
  if (len == 0u || !is_alpha(s[0])) return false;
  // Reject control/statement keywords.
  uint32_t first_end = 0u;
  while (first_end < len && is_ident_char(s[first_end])) ++first_end;
  if (is_control_keyword(s, first_end)) return false;
  // Allow only identifier chars, whitespace, and trailing/interleaved pointer '*' after an identifier.
  for (uint32_t k = 0u; k < len; ++k) {
    const char c = s[k];
    if (!is_ident_char(c) && !is_space(c) && c != '*') return false;
  }
  return true;
}

static void record_local_struct_binding(
    const UserDecompileContext& ctx,
    LocalStructBindings* local_structs,
    const char* vname,
    uint32_t vlen,
    const char* ty_str,
    uint32_t ty_len,
    const char* init_str,
    uint32_t init_len) {
  if (!local_structs || ctx.struct_field_count == 0u || !vname || vlen == 0u) return;
  const char* st = nullptr;
  uint32_t slen = 0u;
  if (ty_str && ty_len > 0u && extract_struct_name_from_type(ty_str, ty_len, &st, &slen) &&
      ctx_has_struct_name(ctx, st, slen)) {
    local_structs->bind(vname, vlen, st, slen);
    return;
  }
  if (init_str && init_len > 0u) {
    uint32_t ia = 0u, ib = init_len;
    strip_casts_and_parens(init_str, &ia, &ib);
    if (ia < ib && is_alpha(init_str[ia])) {
      bool all_ident = true;
      for (uint32_t k = ia; k < ib; ++k) {
        if (!is_ident_char(init_str[k])) { all_ident = false; break; }
      }
      if (all_ident) {
        const uint32_t ilen = ib - ia;
        auto try_bind_from_var = [&](const char* src_name, uint32_t src_len) -> bool {
          if (!src_name || src_len == 0u) return false;
          for (uint32_t j = 0u; j < ctx.var_struct_count; ++j) {
            if (ctx.var_structs[j].var_len == src_len) {
              bool eq = true;
              for (uint32_t k = 0u; k < src_len; ++k) {
                if (ctx.var_structs[j].var_name[k] != src_name[k]) { eq = false; break; }
              }
              if (eq) {
                local_structs->bind(vname, vlen, ctx.var_structs[j].struct_name, ctx.var_structs[j].struct_len);
                return true;
              }
            }
          }
          uint32_t lslen = 0u;
          const char* lst = local_structs->lookup(src_name, src_len, &lslen);
          if (lst) {
            local_structs->bind(vname, vlen, lst, lslen);
            return true;
          }
          return false;
        };
        // Check explicit ctx var_struct bindings and local bindings for raw RHS, then renamed RHS.
        if (!try_bind_from_var(init_str + ia, ilen)) {
          const char* rname = ctx.lookup_var_rename(init_str + ia, ilen);
          if (rname && rname[0] != '\0') {
            uint32_t rlen = 0u;
            while (rname[rlen] != '\0') ++rlen;
            try_bind_from_var(rname, rlen);
          }
        }
      }
    }
  }
}

static bool try_transform_local_decl_type(
    const UserDecompileContext& ctx,
    LocalStructBindings* local_structs,
    LocalArrayBindings* local_arrays,
    const LocalStackFrameTracker* stack_frame,
    LocalPtrBindings* local_ptrs,
    const char* line,
    uint32_t len,
    bool cxx_rename_a1,
    bool cxx_rename_x0,
    bool* in_block_comment,
    OutBuf& out) {
  if (*in_block_comment) return false;
  if (ctx.var_type_count == 0u && ctx.struct_field_count == 0u && (!local_ptrs || local_ptrs->count == 0u)) return false;
  uint32_t i = 0u;
  while (i < len && is_space(line[i])) ++i;
  if (i == 0u || i >= len) return false;

  // Find statement terminator `;` outside strings/comments and check for top-level `,`.
  uint32_t semi = len;
  bool has_top_comma = false;
  uint32_t pdepth = 0u;
  uint32_t bdepth = 0u;
  bool in_str = false;
  bool in_chr = false;
  for (uint32_t k = i; k < len; ++k) {
    const char c = line[k];
    if (in_str) {
      if (c == '\\' && k + 1u < len) { ++k; continue; }
      if (c == '"') in_str = false;
      continue;
    }
    if (in_chr) {
      if (c == '\\' && k + 1u < len) { ++k; continue; }
      if (c == '\'') in_chr = false;
      continue;
    }
    if (c == '/' && k + 1u < len && line[k + 1u] == '/') break;
    if (c == '/' && k + 1u < len && line[k + 1u] == '*') return false;
    if (c == '"') { in_str = true; continue; }
    if (c == '\'') { in_chr = true; continue; }
    if (c == '(') { ++pdepth; continue; }
    if (c == ')' && pdepth > 0u) { --pdepth; continue; }
    if (c == '[') { ++bdepth; continue; }
    if (c == ']' && bdepth > 0u) { --bdepth; continue; }
    if (pdepth == 0u && bdepth == 0u) {
      if (c == ',') has_top_comma = true;
      else if (c == ';') { semi = k; break; }
    }
  }
  if (semi >= len || pdepth != 0u || bdepth != 0u) return false;

  // Locate first declarator boundary (before `,`, `=`, `[`, or `;`).
  uint32_t first_end = semi;
  for (uint32_t k = i; k < semi; ++k) {
    const char c = line[k];
    if (c == '(' || c == '.') return false;
    if (c == '-' && k + 1u < semi && line[k + 1u] == '>') return false;
    if (c == ',' || c == '=' || c == '[') { first_end = k; break; }
  }
  uint32_t name_end = first_end;
  while (name_end > i && is_space(line[name_end - 1u])) --name_end;
  uint32_t name_start = name_end;
  while (name_start > i && is_ident_char(line[name_start - 1u])) --name_start;
  if (name_start <= i || name_start == name_end) return false;
  uint32_t ty_end = name_start;
  while (ty_end > i && (is_space(line[ty_end - 1u]) || line[ty_end - 1u] == '*')) {
    --ty_end;
  }
  while (ty_end > i && is_space(line[ty_end - 1u])) --ty_end;
  if (ty_end <= i) return false;
  if (!is_valid_local_decl_type_prefix(line + i, ty_end - i)) return false;

  if (!has_top_comma) {
    // Single declaration: `<base_type> [*]<name>([arr])?(= <init>)?;`
    const char* vname = line + name_start;
    const uint32_t vlen = name_end - name_start;
    const char* renamed = resolve_var_rename_with_cxx(
        ctx, vname, vlen, cxx_rename_a1, cxx_rename_x0);
    const char* ty_ov = ctx.lookup_var_type(vname, vlen);
    if (!ty_ov && renamed) ty_ov = ctx.lookup_var_type(renamed, cstr_len(renamed));

    // Locate optional `= <init>` after name_end (skipping any `[arr]`).
    uint32_t eq_pos = semi;
    for (uint32_t k = name_end; k < semi; ++k) {
      if (line[k] == '=') { eq_pos = k; break; }
    }
    const char* init_ptr = (eq_pos < semi) ? (line + eq_pos + 1u) : nullptr;
    const uint32_t init_len = (eq_pos < semi) ? (semi - (eq_pos + 1u)) : 0u;
    const char* eff_ty = ty_ov ? ty_ov : (line + i);
    const uint32_t eff_ty_len = ty_ov ? cstr_len(ty_ov) : (name_start - i);
    record_local_struct_binding(ctx, local_structs, vname, vlen, eff_ty, eff_ty_len, init_ptr, init_len);
    if (renamed) {
      record_local_struct_binding(ctx, local_structs, renamed, cstr_len(renamed), eff_ty, eff_ty_len, init_ptr, init_len);
    }
    if (init_ptr && init_len > 0u && local_arrays) {
      uint32_t ia = 0u, ib = init_len;
      if (strip_casts_and_parens(init_ptr, &ia, &ib, false) && ia < ib && is_alpha(init_ptr[ia])) {
        bool all_id = true;
        for (uint32_t k = ia; k < ib; ++k) {
          if (!is_ident_char(init_ptr[k])) { all_id = false; break; }
        }
        if (all_id) {
          uint32_t src_alen = 0u;
          const char* src_ab = nullptr;
          uint32_t src_ablen = 0u;
          int32_t src_aboff = 0;
          const char* sren = resolve_var_rename_with_cxx(ctx, init_ptr + ia, ib - ia, cxx_rename_a1, cxx_rename_x0);
          const char* src_aty = resolve_var_array_type(
              ctx, local_arrays, init_ptr + ia, ib - ia, sren, &src_alen, &src_ab, &src_ablen, &src_aboff);
          if (src_aty && src_alen > 0u) {
            const char* bptr = (src_ab && src_ablen > 0u) ? src_ab : (init_ptr + ia);
            const uint32_t blen = (src_ab && src_ablen > 0u) ? src_ablen : (ib - ia);
            local_arrays->bind_shifted(vname, vlen, src_aty, src_alen, bptr, blen, src_aboff);
            if (renamed) local_arrays->bind_shifted(renamed, cstr_len(renamed), src_aty, src_alen, bptr, blen, src_aboff);
          }
        }
      }
    }
    // Also record fixed-size array declarations (`int32_t arr[10];` / `int32_t mat[4][4];` / `std::array<...>`).
    char full_arr_ty[HEX_USER_CTX_TYPE_CAP];
    const char* arr_ty_ptr = eff_ty;
    uint32_t arr_ty_len = eff_ty_len;
    if (!ty_ov && name_end < eq_pos && line[name_end] == '[') {
      uint32_t b_end = eq_pos;
      while (b_end > name_end && is_space(line[b_end - 1u])) --b_end;
      if (eff_ty_len + (b_end - name_end) < sizeof(full_arr_ty)) {
        for (uint32_t k = 0u; k < eff_ty_len; ++k) full_arr_ty[k] = eff_ty[k];
        for (uint32_t k = 0u; k < (b_end - name_end); ++k) full_arr_ty[eff_ty_len + k] = line[name_end + k];
        arr_ty_len = eff_ty_len + (b_end - name_end);
        full_arr_ty[arr_ty_len] = '\0';
        arr_ty_ptr = full_arr_ty;
      }
    }
    record_local_array_binding(ctx, local_arrays, vname, vlen, arr_ty_ptr, arr_ty_len);
    if (renamed) {
      record_local_array_binding(ctx, local_arrays, renamed, cstr_len(renamed), arr_ty_ptr, arr_ty_len);
    }
    // Preserve pointer-width semantics for `uint64 var1 = ((uint64)arr);` (or `+ off`) when `arr` is a known pointer.
    bool rewrite_to_uintptr = false;
    const char* ptr_init_base = nullptr;
    uint32_t ptr_init_blen = 0u;
    int64_t ptr_init_boff = 0;
    if (local_ptrs && init_ptr && init_len > 0u &&
        (str_eq(line + i, ty_end - i, "uint64") || str_eq(line + i, ty_end - i, "uint64_t"))) {
      uint32_t ia = 0u, ib = init_len;
      strip_outer_parens(init_ptr, &ia, &ib);
      int64_t init_add = 0;
      uint32_t op_pos = ib;
      bool is_sub = false;
      {
        uint32_t d = 0u;
        for (uint32_t k = ia; k < ib; ++k) {
          if (init_ptr[k] == '(') ++d;
          else if (init_ptr[k] == ')' && d > 0u) --d;
          else if (d == 0u && (init_ptr[k] == '+' || init_ptr[k] == '-')) {
            if (init_ptr[k] == '-' && k + 1u < ib && init_ptr[k + 1u] == '>') continue;
            uint32_t nw = ia;
            while (nw < k && is_space(init_ptr[nw])) ++nw;
            if (nw >= k) continue;
            op_pos = k;
            is_sub = (init_ptr[k] == '-');
            break;
          }
        }
      }
      bool ok_init = true;
      if (op_pos < ib) {
        uint32_t mag = 0u;
        if (!parse_u32_lit_with_suffix(init_ptr, op_pos + 1u, ib, &mag) || mag > 0x7FFFFFFFu) {
          ok_init = false;
        } else {
          init_add = is_sub ? -static_cast<int64_t>(mag) : static_cast<int64_t>(mag);
          ib = op_pos;
          if (!strip_casts_and_parens(init_ptr, &ia, &ib, true)) ok_init = false;
        }
      } else {
        if (!strip_casts_and_parens(init_ptr, &ia, &ib, false)) ok_init = false;
      }
      if (ok_init && ia < ib && is_alpha(init_ptr[ia])) {
        bool all_id = true;
        for (uint32_t k = ia; k < ib; ++k) {
          if (!is_ident_char(init_ptr[k])) { all_id = false; break; }
        }
        if (all_id) {
          const char* sren = resolve_var_rename_with_cxx(ctx, init_ptr + ia, ib - ia, cxx_rename_a1, cxx_rename_x0);
          const LocalPtrBinding* pb = local_ptrs->lookup(init_ptr + ia, ib - ia);
          if (!pb && sren) pb = local_ptrs->lookup(sren, cstr_len(sren));
          if (pb) {
            ptr_init_base = pb->base_var;
            ptr_init_blen = pb->base_var_len;
            ptr_init_boff = pb->base_offset + init_add;
            local_ptrs->bind(vname, vlen, ptr_init_base, ptr_init_blen, ptr_init_boff);
            if (renamed) local_ptrs->bind(renamed, cstr_len(renamed), ptr_init_base, ptr_init_blen, ptr_init_boff);
            if (!ty_ov) rewrite_to_uintptr = true;
          }
        }
      }
    }
    if (rewrite_to_uintptr) {
      out.put_bytes(line, i);
      out.put_cstr("uintptr_t ");
      if (renamed) out.put_cstr(renamed);
      else out.put_bytes(vname, vlen);
      out.put_cstr(" = (uintptr_t)");
      out.put_bytes(ptr_init_base, ptr_init_blen);
      if (ptr_init_boff != 0) {
        out.put_cstr(ptr_init_boff > 0 ? " + " : " - ");
        out.put_u32(static_cast<uint32_t>(ptr_init_boff > 0 ? ptr_init_boff : -ptr_init_boff));
      }
      out.put_bytes(line + semi, len - semi);
      return true;
    }

    if (!ty_ov) return false;
    const uint32_t tl = cstr_len(ty_ov);
    if (init_ptr && init_len > 0u && type_has_pointer_star(ty_ov, tl)) {
      // Guard against GCC 14 -Wint-conversion when overriding `uint64 v = (uint64)...` to `FILE *` / `T *`.
      uint32_t ia = 0u, ib = init_len;
      while (ia < ib && is_space(init_ptr[ia])) ++ia;
      while (ib > ia && is_space(init_ptr[ib - 1u])) --ib;
      if (ia < ib && !str_eq(init_ptr + ia, ib - ia, "0") &&
          !str_eq(init_ptr + ia, ib - ia, "0U") &&
          !str_eq(init_ptr + ia, ib - ia, "0ULL") &&
          !str_eq(init_ptr + ia, ib - ia, "NULL") &&
          !str_eq(init_ptr + ia, ib - ia, "nullptr")) {
        if (init_ptr[ia] == '(') {
          uint32_t d = 1u, cl = ia + 1u;
          while (cl < ib && d > 0u) {
            if (init_ptr[cl] == '(') ++d;
            else if (init_ptr[cl] == ')') --d;
            ++cl;
          }
          if (d == 0u && cl < ib) {
            bool c_fp = false, c_ptr = false;
            const uint32_t cw = parse_scalar_type_width(init_ptr + ia + 1u, (cl - 1u) - (ia + 1u), &c_fp, &c_ptr);
            if (cw > 0u && !c_ptr) {
              out.put_bytes(line, i);
              out.put_cstr(ty_ov);
              if (tl > 0u && ty_ov[tl - 1u] != '*') out.put_ch(' ');
              if (renamed) out.put_cstr(renamed);
              else out.put_bytes(vname, vlen);
              out.put_bytes(line + name_end, (eq_pos + 1u) - name_end);
              out.put_bytes(" (", 2u);
              out.put_cstr(ty_ov);
              out.put_bytes(")(", 2u);
              transform_code_line_depth(
                  ctx, local_structs, local_arrays, stack_frame, local_ptrs, init_ptr + ia, ib - ia, cxx_rename_a1, cxx_rename_x0, in_block_comment, 0u, out);
              out.put_ch(')');
              out.put_bytes(line + semi, len - semi);
              return true;
            }
          }
        }
      }
    }
    out.put_bytes(line, i);
    out.put_cstr(ty_ov);
    if (tl > 0u && ty_ov[tl - 1u] != '*') out.put_ch(' ');
    if (renamed) out.put_cstr(renamed);
    else out.put_bytes(vname, vlen);
    transform_code_line_depth(
        ctx, local_structs, local_arrays, stack_frame, local_ptrs, line + name_end, len - name_end, cxx_rename_a1, cxx_rename_x0, in_block_comment, 0u, out);
    return true;
  }

  // Multi-variable declaration: `<base_type> d1, d2, ...;` (with optional initializers or array suffixes).
  // Split top-level comma items starting after base type `ty_end`.
  struct DeclItem {
    uint32_t item_s, item_e;
    uint32_t name_s, name_e;
    const char* ty_ov;
    const char* renamed;
  };
  DeclItem items[16];
  uint32_t item_count = 0u;
  bool any_override = false;
  uint32_t cur = ty_end;
  while (cur < semi && is_space(line[cur])) ++cur;
  while (cur < semi && item_count < 16u) {
    uint32_t seg_e = cur;
    uint32_t pd = 0u, bd = 0u;
    bool istr = false, ichr = false;
    while (seg_e < semi) {
      const char c = line[seg_e];
      if (istr) {
        if (c == '\\' && seg_e + 1u < semi) { seg_e += 2u; continue; }
        if (c == '"') istr = false;
      } else if (ichr) {
        if (c == '\\' && seg_e + 1u < semi) { seg_e += 2u; continue; }
        if (c == '\'') ichr = false;
      } else {
        if (c == '"') istr = true;
        else if (c == '\'') ichr = true;
        else if (c == '(') ++pd;
        else if (c == ')' && pd > 0u) --pd;
        else if (c == '[') ++bd;
        else if (c == ']' && bd > 0u) --bd;
        else if (pd == 0u && bd == 0u && c == ',') break;
      }
      ++seg_e;
    }
    uint32_t ia = cur, ib = seg_e;
    while (ia < ib && is_space(line[ia])) ++ia;
    while (ib > ia && is_space(line[ib - 1u])) --ib;
    uint32_t ns = ia;
    while (ns < ib && (line[ns] == '*' || is_space(line[ns]))) ++ns;
    if (ns >= ib || !is_alpha(line[ns])) return false;
    uint32_t ne = ns;
    while (ne < ib && is_ident_char(line[ne])) ++ne;
    const char* vname = line + ns;
    const uint32_t vlen = ne - ns;
    const char* renamed = resolve_var_rename_with_cxx(
        ctx, vname, vlen, cxx_rename_a1, cxx_rename_x0);
    const char* ty_ov = ctx.lookup_var_type(vname, vlen);
    if (!ty_ov && renamed) ty_ov = ctx.lookup_var_type(renamed, cstr_len(renamed));
    if (ty_ov) any_override = true;

    uint32_t eqp = ib;
    for (uint32_t k = ne; k < ib; ++k) {
      if (line[k] == '=') { eqp = k; break; }
    }
    const char* init_ptr = (eqp < ib) ? (line + eqp + 1u) : nullptr;
    const uint32_t init_len = (eqp < ib) ? (ib - (eqp + 1u)) : 0u;
    const char* eff_ty = ty_ov ? ty_ov : (line + i);
    const uint32_t eff_ty_len = ty_ov ? cstr_len(ty_ov) : (ty_end - i);
    record_local_struct_binding(ctx, local_structs, vname, vlen, eff_ty, eff_ty_len, init_ptr, init_len);
    if (renamed) {
      record_local_struct_binding(ctx, local_structs, renamed, cstr_len(renamed), eff_ty, eff_ty_len, init_ptr, init_len);
    }
    items[item_count++] = DeclItem{ia, ib, ns, ne, ty_ov, renamed};
    cur = (seg_e < semi) ? (seg_e + 1u) : semi;
  }
  if (cur < semi || !any_override) return false;

  // Emit overridden declarators as standalone statements, then remaining declarators under base type.
  out.put_bytes(line, i);
  bool emitted_any = false;
  for (uint32_t idx = 0u; idx < item_count; ++idx) {
    if (!items[idx].ty_ov) continue;
    if (emitted_any) out.put_ch(' ');
    out.put_cstr(items[idx].ty_ov);
    const uint32_t tl = cstr_len(items[idx].ty_ov);
    if (tl > 0u && items[idx].ty_ov[tl - 1u] != '*') out.put_ch(' ');
    if (items[idx].renamed) out.put_cstr(items[idx].renamed);
    else out.put_bytes(line + items[idx].name_s, items[idx].name_e - items[idx].name_s);
    transform_code_line_depth(
        ctx, local_structs, local_arrays, stack_frame, local_ptrs, line + items[idx].name_e, items[idx].item_e - items[idx].name_e,
        cxx_rename_a1, cxx_rename_x0, in_block_comment, 0u, out);
    out.put_ch(';');
    emitted_any = true;
  }
  bool has_remaining = false;
  for (uint32_t idx = 0u; idx < item_count; ++idx) {
    if (!items[idx].ty_ov) { has_remaining = true; break; }
  }
  if (has_remaining) {
    if (emitted_any) out.put_ch(' ');
    out.put_bytes(line + i, ty_end - i);
    out.put_ch(' ');
    bool first_rem = true;
    for (uint32_t idx = 0u; idx < item_count; ++idx) {
      if (items[idx].ty_ov) continue;
      if (!first_rem) out.put_bytes(", ", 2u);
      transform_code_line_depth(
          ctx, local_structs, local_arrays, stack_frame, local_ptrs, line + items[idx].item_s, items[idx].item_e - items[idx].item_s,
          cxx_rename_a1, cxx_rename_x0, in_block_comment, 0u, out);
      first_rem = false;
    }
    out.put_ch(';');
  }
  if (semi + 1u < len) {
    out.put_bytes(line + semi + 1u, len - (semi + 1u));
  }
  return true;
}

static bool line_has_code_deref_or_arrow(const char* line, uint32_t start, uint32_t len) {
  bool in_str = false;
  bool in_chr = false;
  bool in_bc = false;
  for (uint32_t k = start; k + 1u < len; ++k) {
    const char c = line[k];
    if (in_bc) {
      if (c == '*' && line[k + 1u] == '/') { in_bc = false; ++k; }
      continue;
    }
    if (in_str) {
      if (c == '\\') { ++k; continue; }
      if (c == '"') in_str = false;
      continue;
    }
    if (in_chr) {
      if (c == '\\') { ++k; continue; }
      if (c == '\'') in_chr = false;
      continue;
    }
    if (c == '/' && line[k + 1u] == '/') return false;
    if (c == '/' && line[k + 1u] == '*') { in_bc = true; ++k; continue; }
    if (c == '"') { in_str = true; continue; }
    if (c == '\'') { in_chr = true; continue; }
    if ((c == '*' && line[k + 1u] == '(') || (c == '-' && line[k + 1u] == '>')) {
      return true;
    }
  }
  return false;
}

static int32_t lookup_comment_index(const UserDecompileContext& ctx, uint64_t addr) {
  for (uint32_t i = 0u; i < ctx.comment_count; ++i) {
    if (ctx.comments[i].addr == addr) return static_cast<int32_t>(i);
  }
  return -1;
}

// Monotonic O(L + M) cursor lookup with out-of-order fallback and per-comment deduplication.
// Emits all unemitted comments mapped to line_no_1based separated by " | ".
static bool emit_linemap_comments_cursor(
    const UserDecompileContext& ctx,
    const HexLineMapEntry* linemap,
    uint32_t linemap_count,
    uint32_t line_no_1based,
    uint32_t* cursor,
    bool is_sorted,
    bool* emitted_flags,
    OutBuf& out) {
  if (ctx.comment_count == 0u || !linemap || linemap_count == 0u) return false;
  bool emitted_any = false;
  if (is_sorted) {
    while (*cursor < linemap_count && linemap[*cursor].line_no < line_no_1based) {
      ++(*cursor);
    }
    while (*cursor < linemap_count && linemap[*cursor].line_no == line_no_1based) {
      const int32_t ci = lookup_comment_index(ctx, linemap[*cursor].addr);
      if (ci >= 0 && !emitted_flags[ci]) {
        emitted_flags[ci] = true;
        out.put_cstr(emitted_any ? " | " : "  // ");
        out.put_cstr(ctx.comments[ci].comment);
        emitted_any = true;
      }
      ++(*cursor);
    }
    return emitted_any;
  }
  for (uint32_t k = 0u; k < linemap_count; ++k) {
    if (linemap[k].line_no == line_no_1based) {
      const int32_t ci = lookup_comment_index(ctx, linemap[k].addr);
      if (ci >= 0 && !emitted_flags[ci]) {
        emitted_flags[ci] = true;
        out.put_cstr(emitted_any ? " | " : "  // ");
        out.put_cstr(ctx.comments[ci].comment);
        emitted_any = true;
      }
    }
  }
  return emitted_any;
}

static void try_propagate_assign_struct_binding(
    const UserDecompileContext& ctx,
    LocalStructBindings* local_structs,
    LocalArrayBindings* local_arrays,
    LocalPtrBindings* local_ptrs,
    const char* line,
    uint32_t len,
    bool cxx_rename_a1,
    bool cxx_rename_x0,
    bool in_block_comment) {
  if (in_block_comment || !local_structs ||
      (ctx.struct_field_count == 0u &&
       (!local_arrays || local_arrays->count == 0u) &&
       (!local_ptrs || local_ptrs->count == 0u))) return;
  uint32_t i = 0u;
  while (i < len && is_space(line[i])) ++i;
  if (i >= len || (!is_alpha(line[i]) && line[i] != '*')) return;

  // Locate first top-level `=` (not `==`, `!=`, `<=`, `>=`) before `;`.
  uint32_t semi = i;
  while (semi < len && line[semi] != ';') ++semi;
  if (semi >= len) return;
  uint32_t eq = semi;
  {
    uint32_t d = 0u;
    for (uint32_t k = i; k < semi; ++k) {
      if (line[k] == '(') ++d;
      else if (line[k] == ')' && d > 0u) --d;
      else if (d == 0u && line[k] == '=') {
        const char prev = (k > i) ? line[k - 1u] : '\0';
        const char next = (k + 1u < semi) ? line[k + 1u] : '\0';
        if (next != '=' && prev != '!' && prev != '<' && prev != '>' &&
            prev != '+' && prev != '-' && prev != '*' && prev != '/' &&
            prev != '&' && prev != '|' && prev != '^') {
          eq = k;
          break;
        }
      }
    }
  }
  if (eq >= semi) return;

  // Case S: Store-to-pointer-field inference: `*(uint64 *)((uint8_t *)v4 + 8) = v1;`
  // When `v4` is a known struct and offset 8 is a single-level pointer `Node *`, bind `v1` -> `Node`.
  if (line[i] == '*') {
    uint32_t p = i + 1u;
    while (p < eq && is_space(line[p])) ++p;
    if (p < eq && line[p] == '(') {
      uint32_t d = 1u, q = p + 1u;
      bool has_star = false;
      while (q < eq && d > 0u) {
        if (line[q] == '(') ++d;
        else if (line[q] == ')') --d;
        else if (line[q] == '*') has_star = true;
        ++q;
      }
      if (d == 0u && has_star) {
        uint32_t ea = q, eb = eq;
        strip_outer_parens(line, &ea, &eb);
        uint32_t deref_off = 0u, plus_pos = eb;
        uint32_t pd = 0u;
        for (uint32_t k = ea; k < eb; ++k) {
          if (line[k] == '(') ++pd;
          else if (line[k] == ')' && pd > 0u) --pd;
          else if (pd == 0u && line[k] == '+') { plus_pos = k; break; }
        }
        bool ok_l = true;
        if (plus_pos < eb) {
          if (!parse_u32_lit_with_suffix(line, plus_pos + 1u, eb, &deref_off)) ok_l = false;
          eb = plus_pos;
          if (ok_l && !strip_casts_and_parens(line, &ea, &eb, true)) ok_l = false;
        } else {
          if (!strip_casts_and_parens(line, &ea, &eb, false)) ok_l = false;
        }
        if (ok_l && ea < eb && is_alpha(line[ea])) {
          bool all_id = true;
          for (uint32_t k = ea; k < eb; ++k) {
            if (!is_ident_char(line[k])) { all_id = false; break; }
          }
          if (all_id) {
            const char* bren = resolve_var_rename_with_cxx(ctx, line + ea, eb - ea, cxx_rename_a1, cxx_rename_x0);
            uint32_t bslen = 0u;
            const char* bst = resolve_var_struct_name(ctx, local_structs, line + ea, eb - ea, bren, &bslen);
            if (bst && bslen > 0u) {
              const StructFieldEntry* f = ctx.lookup_struct_field_by_struct(bst, bslen, deref_off);
              if (f && count_pointer_stars(f->field_type, f->type_len) == 1u) {
                const char* target_st = nullptr;
                uint32_t target_len = 0u;
                if (extract_struct_name_from_type(f->field_type, f->type_len, &target_st, &target_len) &&
                    ctx_has_struct_name(ctx, target_st, target_len)) {
                  uint32_t ra = eq + 1u, rb = semi;
                  if (strip_casts_and_parens(line, &ra, &rb, false) && ra < rb && is_alpha(line[ra])) {
                    bool rhs_id = true;
                    for (uint32_t k = ra; k < rb; ++k) {
                      if (!is_ident_char(line[k])) { rhs_id = false; break; }
                    }
                    if (rhs_id) {
                      const char* rren = resolve_var_rename_with_cxx(ctx, line + ra, rb - ra, cxx_rename_a1, cxx_rename_x0);
                      uint32_t existing_len = 0u;
                      if (!resolve_var_struct_name(ctx, local_structs, line + ra, rb - ra, rren, &existing_len)) {
                        local_structs->bind(line + ra, rb - ra, target_st, target_len);
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    return;
  }

  // Extract LHS identifier immediately before `=`.
  // Supports both bare `lhs = rhs;` and typed decl `uint64 this_val = (uint64)this;`.
  uint32_t lhs_end = eq;
  while (lhs_end > i && is_space(line[lhs_end - 1u])) --lhs_end;
  uint32_t lhs_start = lhs_end;
  while (lhs_start > i && is_ident_char(line[lhs_start - 1u])) --lhs_start;
  if (lhs_start >= lhs_end || !is_alpha(line[lhs_start])) return;
  if (is_control_keyword(line + lhs_start, lhs_end - lhs_start)) return;
  if (lhs_start > i) {
    // Prefix before `lhs_start` must be a clean C type declaration (no `->`, `.`, `[`, `(`).
    uint32_t first_end = i;
    while (first_end < lhs_start && is_ident_char(line[first_end])) ++first_end;
    if (is_control_keyword(line + i, first_end - i)) return;
    for (uint32_t k = i; k < lhs_start; ++k) {
      const char c = line[k];
      if (!is_ident_char(c) && !is_space(c) && c != '*' && c != ':') return;
    }
  }

  const char* lhs_ptr = line + lhs_start;
  const uint32_t lhs_len = lhs_end - lhs_start;
  // Invalidate any shifted-pointer binding whose base_var is being reassigned.
  local_structs->invalidate_dependents(lhs_ptr, lhs_len);
  if (local_arrays) local_arrays->invalidate_dependents(lhs_ptr, lhs_len);

  uint32_t ra = eq + 1u, rb = semi;
  strip_outer_parens(line, &ra, &rb);
  if (ra >= rb) return;

  // Case A: Pointer-field dereference propagation: `v4 = *(const uint64 *)((const uint8_t *)v2 + 8);`
  // or `v4 = *(uint64 *)(v2);` where the accessed field is a single-level pointer to a known struct.
  if (line[ra] == '*') {
    uint32_t p = ra + 1u;
    while (p < rb && is_space(line[p])) ++p;
    if (p < rb && line[p] == '(') {
      uint32_t d = 1u;
      uint32_t q = p + 1u;
      bool has_star = false;
      while (q < rb && d > 0u) {
        if (line[q] == '(') ++d;
        else if (line[q] == ')') --d;
        else if (line[q] == '*') has_star = true;
        ++q;
      }
      if (d == 0u && has_star) {
        uint32_t ea = q, eb = rb;
        strip_outer_parens(line, &ea, &eb);
        uint32_t deref_off = 0u;
        uint32_t plus_pos = eb;
        {
          uint32_t pd = 0u;
          for (uint32_t k = ea; k < eb; ++k) {
            if (line[k] == '(') ++pd;
            else if (line[k] == ')' && pd > 0u) --pd;
            else if (pd == 0u && line[k] == '+') { plus_pos = k; break; }
          }
        }
        bool ok_deref = true;
        if (plus_pos < eb) {
          if (!parse_u32_lit_with_suffix(line, plus_pos + 1u, eb, &deref_off)) ok_deref = false;
          eb = plus_pos;
          if (ok_deref && !strip_casts_and_parens(line, &ea, &eb, true)) ok_deref = false;
        } else {
          if (!strip_casts_and_parens(line, &ea, &eb, false)) ok_deref = false;
        }
        if (ok_deref && ea < eb && is_alpha(line[ea])) {
          bool all_id = true;
          for (uint32_t k = ea; k < eb; ++k) {
            if (!is_ident_char(line[k])) { all_id = false; break; }
          }
          if (all_id) {
            const char* sren = resolve_var_rename_with_cxx(ctx, line + ea, eb - ea, cxx_rename_a1, cxx_rename_x0);
            uint32_t sslen = 0u;
            const char* sst = resolve_var_struct_name(ctx, local_structs, line + ea, eb - ea, sren, &sslen);
            if (sst && sslen > 0u) {
              const StructFieldEntry* f = ctx.lookup_struct_field_by_struct(sst, sslen, deref_off);
              if (f && count_pointer_stars(f->field_type, f->type_len) == 1u) {
                const char* target_st = nullptr;
                uint32_t target_len = 0u;
                if (extract_struct_name_from_type(f->field_type, f->type_len, &target_st, &target_len) &&
                    ctx_has_struct_name(ctx, target_st, target_len)) {
                  local_structs->bind(lhs_ptr, lhs_len, target_st, target_len);
                }
              }
            }
          }
        }
      }
    }
    if (local_ptrs) local_ptrs->remove_var_and_dependents(lhs_ptr, lhs_len);
    return;
  }

  // Case B: Direct copy or shifted pointer derivation (`v3 = (uint8_t *)v1 + 8;` / `v6 = (uintptr_t)p + 48;`).
  // Check top-level `+`/`-` before stripping leading casts so `(uint32_t *)v1 + 8` is rejected.
  int32_t add_off = 0;
  uint32_t op_pos = rb;
  bool is_sub = false;
  {
    uint32_t d = 0u;
    for (uint32_t k = ra; k < rb; ++k) {
      if (line[k] == '(') ++d;
      else if (line[k] == ')' && d > 0u) --d;
      else if (d == 0u && (line[k] == '+' || line[k] == '-')) {
        if (line[k] == '-' && k + 1u < rb && line[k + 1u] == '>') continue;
        uint32_t non_ws = ra;
        while (non_ws < k && is_space(line[non_ws])) ++non_ws;
        if (non_ws >= k) continue;
        op_pos = k;
        is_sub = (line[k] == '-');
        break;
      }
    }
  }
  if (op_pos < rb) {
    uint32_t mag = 0u;
    if (!parse_u32_lit_with_suffix(line, op_pos + 1u, rb, &mag) || mag > 0x7FFFFFFFu) return;
    add_off = is_sub ? -static_cast<int32_t>(mag) : static_cast<int32_t>(mag);
    rb = op_pos;
    if (!strip_casts_and_parens(line, &ra, &rb, true)) return;
  } else {
    if (!strip_casts_and_parens(line, &ra, &rb, false)) return;
  }
  if (ra >= rb || !is_alpha(line[ra])) return;
  for (uint32_t k = ra; k < rb; ++k) {
    if (!is_ident_char(line[k])) return;
  }
  const char* src_ren = resolve_var_rename_with_cxx(ctx, line + ra, rb - ra, cxx_rename_a1, cxx_rename_x0);
  uint32_t slen = 0u;
  const char* st = resolve_var_struct_name(ctx, local_structs, line + ra, rb - ra, src_ren, &slen);
  if (!st || slen == 0u) {
    // Support shifted-pointer chaining: `v7 = (uintptr_t)v6 - 16;` where `v6` is `p + 48`.
    const LocalStructBinding* sh = local_structs->lookup_entry(line + ra, rb - ra);
    if (!sh && src_ren) sh = local_structs->lookup_entry(src_ren, cstr_len(src_ren));
    if (sh && sh->base_var_len > 0u) {
      if (local_ptrs) local_ptrs->remove_var_and_dependents(lhs_ptr, lhs_len);
      const int64_t chained_off = static_cast<int64_t>(sh->base_offset) + static_cast<int64_t>(add_off);
      if (chained_off >= -0x7FFFFFFFll && chained_off <= 0x7FFFFFFFll) {
        if (chained_off == 0) {
          local_structs->bind(lhs_ptr, lhs_len, sh->struct_name, sh->struct_len);
        } else {
          local_structs->bind_shifted(
              lhs_ptr, lhs_len, sh->struct_name, sh->struct_len,
              sh->base_var, sh->base_var_len, static_cast<int32_t>(chained_off));
        }
      }
      return;
    }
    // Also propagate local array / typed-pointer bindings (`var7 = var1; var3 = var1 + 0x130;`).
    if (local_arrays) {
      uint32_t src_alen = 0u;
      const char* src_ab = nullptr;
      uint32_t src_ablen = 0u;
      int32_t src_aboff = 0;
      const char* src_aty = resolve_var_array_type(
          ctx, local_arrays, line + ra, rb - ra, src_ren, &src_alen, &src_ab, &src_ablen, &src_aboff);
      if (src_aty && src_alen > 0u) {
        if (local_ptrs) local_ptrs->remove_var_and_dependents(lhs_ptr, lhs_len);
        const int64_t total_off = static_cast<int64_t>(src_aboff) + static_cast<int64_t>(add_off);
        if (total_off >= -0x7FFFFFFFll && total_off <= 0x7FFFFFFFll) {
          const char* bptr = (src_ab && src_ablen > 0u) ? src_ab : (line + ra);
          const uint32_t blen = (src_ab && src_ablen > 0u) ? src_ablen : (rb - ra);
          local_arrays->bind_shifted(
              lhs_ptr, lhs_len, src_aty, src_alen, bptr, blen, static_cast<int32_t>(total_off));
        }
      }
    }
    if (local_ptrs) {
      const LocalPtrBinding* pb = local_ptrs->lookup(line + ra, rb - ra);
      if (!pb && src_ren) pb = local_ptrs->lookup(src_ren, cstr_len(src_ren));
      if (pb) {
        const LocalPtrBinding pb_copy = *pb;
        local_ptrs->remove_var_and_dependents(lhs_ptr, lhs_len);
        local_ptrs->bind(
            lhs_ptr, lhs_len, pb_copy.base_var, pb_copy.base_var_len,
            pb_copy.base_offset + static_cast<int64_t>(add_off));
      } else {
        local_ptrs->remove_var_and_dependents(lhs_ptr, lhs_len);
      }
    }
    return;
  }
  if (local_ptrs) local_ptrs->remove_var_and_dependents(lhs_ptr, lhs_len);

  if (add_off == 0) {
    local_structs->bind(lhs_ptr, lhs_len, st, slen);
    return;
  }
  if (add_off > 0) {
    // If `add_off` lands directly on an embedded (non-pointer) struct member, bind to that sub-struct.
    const StructFieldEntry* f = ctx.lookup_struct_field_by_struct(st, slen, static_cast<uint32_t>(add_off));
    if (f && !type_has_pointer_star(f->field_type, f->type_len)) {
      const char* sub_st = nullptr;
      uint32_t sub_len = 0u;
      if (extract_struct_name_from_type(f->field_type, f->type_len, &sub_st, &sub_len) &&
          ctx_has_struct_name(ctx, sub_st, sub_len)) {
        local_structs->bind(lhs_ptr, lhs_len, sub_st, sub_len);
        return;
      }
    }
  }
  // Otherwise record a shifted-pointer binding (e.g. `v6 = (uintptr_t)p + 48;`)
  // so subsequent `*(T*)((uintptr_t)v6 - 48)` resolves cleanly to `p->field`.
  bool same_var = (lhs_len == (rb - ra));
  for (uint32_t k = 0u; same_var && k < lhs_len; ++k) {
    if (lhs_ptr[k] != line[ra + k]) same_var = false;
  }
  if (!same_var) {
    local_structs->bind_shifted(lhs_ptr, lhs_len, st, slen, line + ra, rb - ra, add_off);
  }
}

}  // namespace

static bool parse_const_offset_expr(
    const LocalStackFrameTracker& st,
    const char* s,
    uint32_t a,
    uint32_t b,
    char* out_base,
    uint32_t* out_base_len,
    int64_t* out_delta) {
  int64_t delta = 0;
  uint32_t cur_a = a, cur_b = b;
  for (uint32_t peel = 0u; peel < 8u; ++peel) {
    strip_outer_parens(s, &cur_a, &cur_b);
    uint32_t ts[8], te[8];
    bool tneg[8];
    uint32_t tcnt = 0u;
    uint32_t d = 0u;
    uint32_t seg = cur_a;
    bool cneg = false;
    for (uint32_t k = cur_a; k < cur_b; ++k) {
      if (s[k] == '(') ++d;
      else if (s[k] == ')' && d > 0u) --d;
      else if (d == 0u && (s[k] == '+' || s[k] == '-')) {
        if (s[k] == '-' && k + 1u < cur_b && s[k + 1u] == '>') return false;
        uint32_t nw = seg;
        while (nw < k && is_space(s[nw])) ++nw;
        if (nw >= k) continue;
        if (tcnt >= 7u) return false;
        ts[tcnt] = seg;
        te[tcnt] = k;
        tneg[tcnt] = cneg;
        ++tcnt;
        cneg = (s[k] == '-');
        seg = k + 1u;
      }
    }
    ts[tcnt] = seg;
    te[tcnt] = cur_b;
    tneg[tcnt] = cneg;
    ++tcnt;
    if (tcnt <= 1u) {
      if (cur_a < cur_b && s[cur_a] == '(') {
        uint32_t pd = 1u, cl = cur_a + 1u;
        while (cl < cur_b && pd > 0u) {
          if (s[cl] == '(') ++pd;
          else if (s[cl] == ')') --pd;
          ++cl;
        }
        if (pd == 0u && cl < cur_b &&
            is_byte_stride_cast_token(s + cur_a + 1u, (cl - 1u) - (cur_a + 1u))) {
          cur_a = cl;
          continue;
        }
      }
      break;
    }
    uint32_t rem = 8u;
    for (uint32_t ti = 0u; ti < tcnt; ++ti) {
      uint32_t cval = 0u;
      if (parse_u32_lit_with_suffix(s, ts[ti], te[ti], &cval)) {
        delta += tneg[ti] ? -static_cast<int64_t>(cval) : static_cast<int64_t>(cval);
        continue;
      }
      if (tneg[ti] || rem < 8u) return false;
      rem = ti;
    }
    if (rem >= 8u) return false;
    cur_a = ts[rem];
    cur_b = te[rem];
  }
  if (!strip_casts_and_parens(s, &cur_a, &cur_b, delta != 0)) return false;
  if (cur_a >= cur_b || !is_alpha(s[cur_a])) return false;
  for (uint32_t k = cur_a; k < cur_b; ++k) {
    if (!is_ident_char(s[k])) return false;
  }
  const uint32_t bl = cur_b - cur_a;
  if (bl >= HEX_USER_CTX_IDENT_CAP) return false;
  int64_t dummy = 0;
  if (!st.lookup_base_offset(s + cur_a, bl, &dummy)) return false;
  for (uint32_t k = 0u; k < bl; ++k) out_base[k] = s[cur_a + k];
  out_base[bl] = '\0';
  *out_base_len = bl;
  *out_delta = delta;
  return true;
}

static void update_stack_frame_tracker(
    LocalStackFrameTracker* st,
    const char* line,
    uint32_t len,
    uint32_t brace_depth,
    bool in_block_comment) {
  if (!st || in_block_comment || brace_depth == 0u) return;
  uint32_t i = 0u;
  while (i < len && is_space(line[i])) ++i;
  if (i >= len) return;

  // Detect control-flow / label lines after which stack_ptr updates cannot be trusted linearly.
  {
    uint32_t kw_end = i;
    while (kw_end < len && is_ident_char(line[kw_end])) ++kw_end;
    const uint32_t kw_len = kw_end - i;
    if (brace_depth > 1u ||
        str_eq(line + i, kw_len, "if") || str_eq(line + i, kw_len, "else") ||
        str_eq(line + i, kw_len, "while") || str_eq(line + i, kw_len, "for") ||
        str_eq(line + i, kw_len, "do") || str_eq(line + i, kw_len, "switch") ||
        str_eq(line + i, kw_len, "case") || str_eq(line + i, kw_len, "default") ||
        str_eq(line + i, kw_len, "goto") ||
        (kw_end < len && line[kw_end] == ':')) {
      st->saw_branch = true;
    }
  }

  // Locate `;` on this line.
  uint32_t semi = i;
  while (semi < len && line[semi] != ';') ++semi;
  if (semi >= len) return;

  // 1. Detect `_Alignas(...) uint8_t local_buf[4096] = {0};` or `uint8_t <buf>[<N>]`
  if (st->buf_len == 0u) {
    uint32_t lb = i;
    while (lb < semi && line[lb] != '[') ++lb;
    if (lb < semi) {
      uint32_t rb = lb + 1u;
      while (rb < semi && line[rb] != ']') ++rb;
      uint32_t bsz = 0u;
      if (rb < semi && parse_u32_lit_with_suffix(line, lb + 1u, rb, &bsz) && bsz >= 16u && bsz <= 1048576u) {
        uint32_t ne = lb;
        while (ne > i && is_space(line[ne - 1u])) --ne;
        uint32_t ns = ne;
        while (ns > i && is_ident_char(line[ns - 1u])) --ns;
        if (ns > i && ns < ne && is_alpha(line[ns]) && (ne - ns) < HEX_USER_CTX_IDENT_CAP) {
          // Verify `uint8_t` / `uint8` / `unsigned char` precedes the buffer identifier.
          uint32_t te = ns;
          while (te > i && is_space(line[te - 1u])) --te;
          uint32_t ts = te;
          while (ts > i && is_ident_char(line[ts - 1u])) --ts;
          if (ts < te && (str_eq(line + ts, te - ts, "uint8_t") || str_eq(line + ts, te - ts, "uint8") ||
                          str_eq(line + ts, te - ts, "char"))) {
            for (uint32_t k = 0u; k < (ne - ns); ++k) st->buf_name[k] = line[ns + k];
            st->buf_name[ne - ns] = '\0';
            st->buf_len = static_cast<uint16_t>(ne - ns);
            st->buf_size = bsz;
            return;
          }
        }
      }
    }
  }

  // Locate top-level `=`, `+=`, `-=`
  uint32_t eq = semi;
  bool is_pluseq = false;
  bool is_minuseq = false;
  {
    uint32_t d = 0u;
    for (uint32_t k = i; k < semi; ++k) {
      if (line[k] == '(') ++d;
      else if (line[k] == ')' && d > 0u) --d;
      else if (d == 0u && line[k] == '=') {
        const char prev = (k > i) ? line[k - 1u] : '\0';
        const char next = (k + 1u < semi) ? line[k + 1u] : '\0';
        if (next == '=' || prev == '!' || prev == '<' || prev == '>') continue;
        if (prev == '+') is_pluseq = true;
        else if (prev == '-') is_minuseq = true;
        else if (prev == '*' || prev == '/' || prev == '&' || prev == '|' || prev == '^') return;
        eq = k;
        break;
      }
    }
  }
  if (eq >= semi) return;

  uint32_t lhs_end = (is_pluseq || is_minuseq) ? (eq - 1u) : eq;
  while (lhs_end > i && is_space(line[lhs_end - 1u])) --lhs_end;
  uint32_t lhs_start = lhs_end;
  while (lhs_start > i && is_ident_char(line[lhs_start - 1u])) --lhs_start;
  if (lhs_start >= lhs_end || !is_alpha(line[lhs_start])) return;
  const char* lhs_ptr = line + lhs_start;
  const uint32_t lhs_len = lhs_end - lhs_start;
  if (is_control_keyword(lhs_ptr, lhs_len)) return;
  if (lhs_start > i) {
    for (uint32_t k = i; k < lhs_start; ++k) {
      const char c = line[k];
      if (!is_ident_char(c) && !is_space(c) && c != '*') return;
    }
  }

  uint32_t ra = eq + 1u, rb = semi;
  strip_outer_parens(line, &ra, &rb);

  // 2. Detect `uint64 stack_ptr = (uintptr_t)(local_buf + sizeof(local_buf));`
  if (st->buf_len > 0u && !st->sp_valid && !is_pluseq && !is_minuseq && lhs_start > i) {
    uint32_t ea = ra, eb = rb;
    strip_casts_and_parens(line, &ea, &eb, false);
    // Expect `<buf_name> + sizeof(<buf_name>)` or `<buf_name> + <buf_size>`
    uint32_t plus = eb;
    uint32_t pd = 0u;
    for (uint32_t k = ea; k < eb; ++k) {
      if (line[k] == '(') ++pd;
      else if (line[k] == ')' && pd > 0u) --pd;
      else if (pd == 0u && line[k] == '+') { plus = k; break; }
    }
    if (plus < eb) {
      uint32_t ba = ea, bb = plus;
      strip_casts_and_parens(line, &ba, &bb, false);
      uint32_t sa = plus + 1u, sb = eb;
      strip_outer_parens(line, &sa, &sb);
      if (st->is_buf_name(line + ba, bb - ba)) {
        bool ok_sz = false;
        uint32_t lit_sz = 0u;
        if (parse_u32_lit_with_suffix(line, sa, sb, &lit_sz) && lit_sz == st->buf_size) {
          ok_sz = true;
        } else if (starts_with(line + sa, sb - sa, "sizeof")) {
          uint32_t p0 = sa + 6u;
          while (p0 < sb && is_space(line[p0])) ++p0;
          if (p0 < sb && line[p0] == '(' && line[sb - 1u] == ')') {
            uint32_t ia = p0 + 1u, ib = sb - 1u;
            strip_outer_parens(line, &ia, &ib);
            if (st->is_buf_name(line + ia, ib - ia)) ok_sz = true;
          }
        }
        if (ok_sz && lhs_len < HEX_USER_CTX_IDENT_CAP) {
          for (uint32_t k = 0u; k < lhs_len; ++k) st->sp_name[k] = lhs_ptr[k];
          st->sp_name[lhs_len] = '\0';
          st->sp_len = static_cast<uint16_t>(lhs_len);
          st->sp_offset = static_cast<int64_t>(st->buf_size);
          st->sp_valid = true;
          return;
        }
      }
    }
  }

  // 3. Track `stack_ptr` updates in linear prologue code; invalidate if modified after branches.
  if (st->is_sp_name(lhs_ptr, lhs_len)) {
    if (st->saw_branch || brace_depth > 1u) {
      st->invalidate_sp();
      return;
    }
    if (is_minuseq || is_pluseq) {
      uint32_t cval = 0u;
      if (parse_u32_lit_with_suffix(line, ra, rb, &cval)) {
        const int64_t next_off = is_minuseq ? (st->sp_offset - static_cast<int64_t>(cval))
                                            : (st->sp_offset + static_cast<int64_t>(cval));
        if (next_off >= 0 && next_off <= static_cast<int64_t>(st->buf_size)) {
          st->sp_offset = next_off;
          return;
        }
      }
      st->invalidate_sp();
      return;
    }
    char base_buf[HEX_USER_CTX_IDENT_CAP];
    uint32_t base_len = 0u;
    int64_t delta = 0;
    if (parse_const_offset_expr(*st, line, ra, rb, base_buf, &base_len, &delta)) {
      int64_t base_off = 0;
      if (st->lookup_base_offset(base_buf, base_len, &base_off)) {
        const int64_t next_off = base_off + delta;
        if (next_off >= 0 && next_off <= static_cast<int64_t>(st->buf_size)) {
          st->sp_offset = next_off;
          return;
        }
      }
    }
    st->invalidate_sp();
    return;
  }

  // 4. Track derived stack pointer vars (`var7 = stack_ptr + 0x200; var8 = var7 + 0x108;`)
  //    or invalidate if reassigned later/inside branches.
  if (!st->sp_valid) return;
  if (is_pluseq || is_minuseq || st->saw_branch || brace_depth > 1u) {
    st->remove_derived(lhs_ptr, lhs_len);
    return;
  }
  char base_buf[HEX_USER_CTX_IDENT_CAP];
  uint32_t base_len = 0u;
  int64_t delta = 0;
  if (parse_const_offset_expr(*st, line, ra, rb, base_buf, &base_len, &delta)) {
    int64_t base_off = 0;
    if (st->lookup_base_offset(base_buf, base_len, &base_off)) {
      const int64_t next_off = base_off + delta;
      if (next_off >= 0 && next_off <= static_cast<int64_t>(st->buf_size)) {
        st->set_derived(lhs_ptr, lhs_len, next_off);
        return;
      }
    }
  }
  st->remove_derived(lhs_ptr, lhs_len);
}

char* user_context_shared_out_buf() {
  return g_shared_user_ctx_out_buf;
}

HexStatus apply_user_context_to_text(
    const UserDecompileContext& ctx,
    const char* in_text,
    uint32_t in_len,
    const HexLineMapEntry* linemap,
    uint32_t linemap_count,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len) {
  if (!in_text || !out_buf || !out_len || out_cap == 0u) {
    return HEX_ERR_INVALID_ARG;
  }
  OutBuf out{out_buf, out_cap, 0u, false};
  LocalStructBindings local_structs{};
  LocalArrayBindings local_arrays{};
  LocalStackFrameTracker stack_frame{};
  LocalPtrBindings local_ptrs{};
  uint32_t brace_depth = 0u;
  bool cxx_rename_a1 = false;
  bool cxx_rename_x0 = false;

  bool sig_done = false;
  bool in_block_comment = false;
  bool beginner_entry_done = false;
  bool beginner_deref_done = false;
  bool beginner_loop_done = false;
  bool beginner_ret_done = false;
  bool emitted_comments[HEX_USER_CTX_MAX_COMMENTS];
  for (uint32_t i = 0u; i < HEX_USER_CTX_MAX_COMMENTS; ++i) emitted_comments[i] = false;
  uint32_t lm_cursor = 0u;
  bool lm_sorted = true;
  if (ctx.comment_count > 0u && linemap && linemap_count > 1u) {
    for (uint32_t k = 1u; k < linemap_count; ++k) {
      if (linemap[k].line_no < linemap[k - 1u].line_no) {
        lm_sorted = false;
        break;
      }
    }
  }

  uint32_t pos = 0u;
  uint32_t line_no = 1u;
  while (pos < in_len) {
    uint32_t line_end = pos;
    while (line_end < in_len && in_text[line_end] != '\n') ++line_end;
    const char* line = in_text + pos;
    uint32_t llen = line_end - pos;
    // Strip trailing '\r' before appending inline comments so comments stay on the same line.
    const bool has_cr = (llen > 0u && line[llen - 1u] == '\r');
    if (has_cr) --llen;

    bool is_sig_line = false;
    if (!sig_done && !in_block_comment) {
      if (try_transform_signature_line(ctx, &local_structs, &local_arrays, &local_ptrs, line, llen, &cxx_rename_a1, &cxx_rename_x0, out)) {
        sig_done = true;
        is_sig_line = true;
      }
    }
    if (!is_sig_line) {
      update_stack_frame_tracker(&stack_frame, line, llen, brace_depth, in_block_comment);
      if (!try_transform_local_decl_type(
              ctx, &local_structs, &local_arrays, &stack_frame, &local_ptrs, line, llen, cxx_rename_a1, cxx_rename_x0, &in_block_comment, out)) {
        try_propagate_assign_struct_binding(
            ctx, &local_structs, &local_arrays, &local_ptrs, line, llen, cxx_rename_a1, cxx_rename_x0, in_block_comment);
        transform_code_line_depth(
            ctx, &local_structs, &local_arrays, &stack_frame, &local_ptrs, line, llen, cxx_rename_a1, cxx_rename_x0, &in_block_comment, 0u, out);
      }
    }
    // Update brace depth across lines (outside strings/comments) and reset per-function trackers at depth 0.
    {
      bool b_str = false, b_chr = false, b_bc = false;
      for (uint32_t bk = 0u; bk < llen; ++bk) {
        const char ch = line[bk];
        if (b_bc) {
          if (ch == '*' && bk + 1u < llen && line[bk + 1u] == '/') { b_bc = false; ++bk; }
          continue;
        }
        if (b_str) {
          if (ch == '\\' && bk + 1u < llen) { ++bk; continue; }
          if (ch == '"') b_str = false;
          continue;
        }
        if (b_chr) {
          if (ch == '\\' && bk + 1u < llen) { ++bk; continue; }
          if (ch == '\'') b_chr = false;
          continue;
        }
        if (ch == '/' && bk + 1u < llen && line[bk + 1u] == '/') break;
        if (ch == '/' && bk + 1u < llen && line[bk + 1u] == '*') { b_bc = true; ++bk; continue; }
        if (ch == '"') { b_str = true; continue; }
        if (ch == '\'') { b_chr = true; continue; }
        if (ch == '{') ++brace_depth;
        else if (ch == '}' && brace_depth > 0u) {
          --brace_depth;
          if (brace_depth == 0u) {
            stack_frame.reset();
            local_structs.count = 0u;
            local_arrays.count = 0u;
            local_ptrs.count = 0u;
          }
        }
      }
    }

    const bool has_user_comment = sig_done
        && emit_linemap_comments_cursor(
               ctx, linemap, linemap_count, line_no, &lm_cursor, lm_sorted, emitted_comments, out);
    if (!has_user_comment && ctx.beginner_mode && sig_done && !in_block_comment) {
      if (is_sig_line && !beginner_entry_done) {
        beginner_entry_done = true;
        out.put_cstr("  // 関数の入口");
      } else {
        uint32_t t = 0u;
        while (t < llen && is_space(line[t])) ++t;
        const char* tr = line + t;
        const uint32_t trlen = llen - t;
        if (!beginner_loop_done &&
            (starts_with(tr, trlen, "while ") || starts_with(tr, trlen, "while(") ||
             starts_with(tr, trlen, "for ") || starts_with(tr, trlen, "for(") ||
             str_eq(tr, trlen, "do") || starts_with(tr, trlen, "do ") ||
             starts_with(tr, trlen, "do{"))) {
          beginner_loop_done = true;
          out.put_cstr("  // 繰り返し処理");
        } else if (!beginner_ret_done &&
                   (starts_with(tr, trlen, "return ") || str_eq(tr, trlen, "return;"))) {
          beginner_ret_done = true;
          out.put_cstr("  // 呼び出し元へ値を返す");
        } else if (!beginner_deref_done && llen > 2u && line_has_code_deref_or_arrow(line, t, llen)) {
          beginner_deref_done = true;
          out.put_cstr("  // メモリ参照");
        }
      }
    }

    if (has_cr) out.put_ch('\r');
    if (line_end < in_len && in_text[line_end] == '\n') {
      out.put_ch('\n');
      pos = line_end + 1u;
    } else {
      pos = line_end;
    }
    ++line_no;
    if (out.overflow) return HEX_ERR_OOM;
  }

  out_buf[out.len] = '\0';
  *out_len = out.len;
  return HEX_OK;
}

}  // namespace decompiler
}  // namespace hex
