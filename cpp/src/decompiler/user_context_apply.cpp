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
  uint16_t var_len;
  uint16_t struct_len;
};

struct LocalStructBindings {
  static constexpr uint32_t kMax = 32u;
  LocalStructBinding entries[kMax];
  uint32_t count = 0u;

  const char* lookup(const char* var, uint32_t vlen, uint32_t* out_slen) const {
    if (!var || vlen == 0u) return nullptr;
    for (uint32_t i = 0u; i < count; ++i) {
      if (entries[i].var_len == vlen) {
        bool eq = true;
        for (uint32_t k = 0u; k < vlen; ++k) {
          if (entries[i].var_name[k] != var[k]) { eq = false; break; }
        }
        if (eq) {
          if (out_slen) *out_slen = entries[i].struct_len;
          return entries[i].struct_name;
        }
      }
    }
    return nullptr;
  }

  void bind(const char* var, uint32_t vlen, const char* st, uint32_t slen) {
    if (!var || vlen == 0u || vlen >= HEX_USER_CTX_IDENT_CAP) return;
    if (!st || slen == 0u || slen >= HEX_USER_CTX_SYMBOL_CAP) return;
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
  for (uint32_t k = a; k < b; ++k) {
    if (!is_ident_char(ty[k]) && ty[k] != ':') return false;
  }
  *out_ptr = ty + a;
  *out_len = b - a;
  return true;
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

// Try to parse a struct field dereference starting at `line[pos] == '*'`:
//   *(type *)((uintptr_t)(var) + offset)
//   *(const type *)((const uint8_t *)(var) + offset)
//   *(type *)(uintptr_t)(var + offset)
//   *(type *)(var + offset)
//   *(type *)(var)
static uint32_t try_rewrite_struct_deref(
    const UserDecompileContext& ctx,
    const LocalStructBindings* local_structs,
    const char* line,
    uint32_t len,
    uint32_t pos,
    bool cxx_rename_a1,
    bool cxx_rename_x0,
    OutBuf& out) {
  if (ctx.struct_field_count == 0u || pos >= len || line[pos] != '*') return 0u;
  uint32_t p = pos + 1u;
  while (p < len && is_space(line[p])) ++p;
  if (p >= len || line[p] != '(') return 0u;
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

  // Allow chained intermediate cast(s) such as `*(uint64*)(uintptr_t)(rdi + 16)` or `*(uint32_t*)(uintptr_t)x0`.
  uint32_t expr_open = 0u;
  uint32_t expr_close = 0u;
  bool bare_zero_ident = false;
  uint32_t bare_a = 0u;
  uint32_t bare_b = 0u;
  for (uint32_t step = 0u; step < 3u; ++step) {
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
          if (fc == '(' || fc == '[' || fc == '.' || fc == '+' || fc == '-' ||
              fc == '*' || fc == '/' || fc == '%' || fc == '&' || fc == '|' || fc == '^') {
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
    // If the captured group is a cast like `(uintptr_t)` and followed by `(` or a bare identifier, keep advancing.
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
  while (a < b && is_space(line[a])) ++a;
  while (b > a && is_space(line[b - 1u])) --b;

  while (a < b && line[a] == '(' && line[b - 1u] == ')') {
    uint32_t d = 0u;
    bool wraps = true;
    for (uint32_t k = a; k < b; ++k) {
      if (line[k] == '(') ++d;
      else if (line[k] == ')') {
        --d;
        if (d == 0u && k + 1u < b) {
          wraps = false;
          break;
        }
      }
    }
    if (!wraps) break;
    ++a;
    --b;
    while (a < b && is_space(line[a])) ++a;
    while (b > a && is_space(line[b - 1u])) --b;
  }

  uint32_t plus_pos = b;
  {
    uint32_t d = 0u;
    for (uint32_t k = a; k < b; ++k) {
      if (line[k] == '(') ++d;
      else if (line[k] == ')') {
        if (d > 0u) --d;
      } else if (d == 0u && line[k] == '+') {
        plus_pos = k;
        break;
      }
    }
  }

  uint32_t offset = 0u;
  uint32_t base_end = b;
  if (plus_pos < b) {
    base_end = plus_pos;
    uint32_t oa = plus_pos + 1u;
    uint32_t ob = b;
    while (oa < ob && is_space(line[oa])) ++oa;
    while (ob > oa && is_space(line[ob - 1u])) --ob;
    while (ob > oa && (line[ob - 1u] == 'U' || line[ob - 1u] == 'u' ||
                       line[ob - 1u] == 'L' || line[ob - 1u] == 'l')) {
      --ob;
    }
    if (!parse_u32_num(line + oa, ob - oa, &offset)) return 0u;
  }

  uint32_t va = a;
  uint32_t vb = base_end;
  while (va < vb && is_space(line[va])) ++va;
  while (vb > va && is_space(line[vb - 1u])) --vb;

  for (uint32_t iter = 0u; iter < 3u && va < vb && line[va] == '('; ++iter) {
    uint32_t d = 1u;
    uint32_t close = va + 1u;
    while (close < vb && d > 0u) {
      if (line[close] == '(') ++d;
      else if (line[close] == ')') --d;
      ++close;
    }
    if (d != 0u) return 0u;
    if (close < vb) {
      const char* cast_ptr = line + va + 1u;
      const uint32_t cast_len = (close - 1u) - (va + 1u);
      if (plus_pos < b) {
        if (!is_byte_stride_cast_token(cast_ptr, cast_len)) return 0u;
      } else {
        if (!looks_like_cast_token(cast_ptr, cast_len)) return 0u;
      }
      va = close;
      while (va < vb && is_space(line[va])) ++va;
    } else {
      ++va;
      --vb;
      while (va < vb && is_space(line[va])) ++va;
      while (vb > va && is_space(line[vb - 1u])) --vb;
    }
  }

  if (va >= vb || !is_alpha(line[va])) return 0u;
  for (uint32_t k = va; k < vb; ++k) {
    if (!is_ident_char(line[k])) return 0u;
  }
  const uint32_t vlen = vb - va;

  const StructFieldEntry* field = ctx.lookup_struct_field(line + va, vlen, offset);
  const char* renamed = resolve_var_rename_with_cxx(ctx, line + va, vlen, cxx_rename_a1, cxx_rename_x0);
  if (!field && renamed) {
    field = ctx.lookup_struct_field(renamed, cstr_len(renamed), offset);
  }
  if (!field && local_structs) {
    uint32_t slen = 0u;
    const char* st = local_structs->lookup(line + va, vlen, &slen);
    if (!st && renamed) st = local_structs->lookup(renamed, cstr_len(renamed), &slen);
    if (st) field = ctx.lookup_struct_field_by_struct(st, slen, offset);
  }
  if (!field && ctx.has_cxx_this_class() &&
      (str_eq(line + va, vlen, "a1") || str_eq(line + va, vlen, "x0") ||
       str_eq(line + va, vlen, "rdi") || str_eq(line + va, vlen, "rcx") ||
       str_eq(line + va, vlen, "this"))) {
    field = ctx.lookup_struct_field_by_struct(ctx.cxx_this_class, ctx.cxx_this_class_len, offset);
  }
  if (!field) return 0u;

  if (renamed) {
    out.put_cstr(renamed);
  } else {
    out.put_bytes(line + va, vlen);
  }
  out.put_bytes("->", 2u);
  out.put_bytes(field->field_name, field->field_len);
  return q - pos;
}

static void transform_code_line_depth(
    const UserDecompileContext& ctx,
    const LocalStructBindings* local_structs,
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
      ctx, local_structs, line + recv_start, recv_end - recv_start,
      cxx_rename_a1, cxx_rename_x0, &inner_bc, rec_depth + 1u, out);
  out.put_cstr(", \"");
  out.put_bytes(sel_buf, sel_len);
  out.put_ch('"');
  for (uint32_t i = 0u; i < argc; ++i) {
    out.put_cstr(", ");
    bool arg_bc = false;
    transform_code_line_depth(
        ctx, local_structs, line + args[i].s, args[i].e - args[i].s,
        cxx_rename_a1, cxx_rename_x0, &arg_bc, rec_depth + 1u, out);
  }
  out.put_ch(')');
  return q - pos;
}

static void transform_code_line_depth(
    const UserDecompileContext& ctx,
    const LocalStructBindings* local_structs,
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
    if (c == '*' && ctx.struct_field_count > 0u) {
      const uint32_t consumed = try_rewrite_struct_deref(
          ctx, local_structs, line, len, i, cxx_rename_a1, cxx_rename_x0, out);
      if (consumed > 0u) {
        i += consumed;
        continue;
      }
    }
    if (c == '[' && ctx.objc_c_syntax) {
      const uint32_t consumed = try_rewrite_objc_bracket(
          ctx, local_structs, line, len, i, cxx_rename_a1, cxx_rename_x0, rec_depth, out);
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

static bool try_transform_signature_line(
    const UserDecompileContext& ctx,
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
    while (ia < ib && is_space(init_str[ia])) ++ia;
    while (ib > ia && is_space(init_str[ib - 1u])) --ib;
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
    const char* line,
    uint32_t len,
    bool cxx_rename_a1,
    bool cxx_rename_x0,
    bool* in_block_comment,
    OutBuf& out) {
  if (*in_block_comment) return false;
  if (ctx.var_type_count == 0u && ctx.struct_field_count == 0u) return false;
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

    if (!ty_ov) return false;
    out.put_bytes(line, i);
    out.put_cstr(ty_ov);
    const uint32_t tl = cstr_len(ty_ov);
    if (tl > 0u && ty_ov[tl - 1u] != '*') out.put_ch(' ');
    if (renamed) out.put_cstr(renamed);
    else out.put_bytes(vname, vlen);
    transform_code_line_depth(
        ctx, local_structs, line + name_end, len - name_end, cxx_rename_a1, cxx_rename_x0, in_block_comment, 0u, out);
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
        ctx, local_structs, line + items[idx].name_e, items[idx].item_e - items[idx].name_e,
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
          ctx, local_structs, line + items[idx].item_s, items[idx].item_e - items[idx].item_s,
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

}  // namespace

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
      if (try_transform_signature_line(ctx, line, llen, &cxx_rename_a1, &cxx_rename_x0, out)) {
        sig_done = true;
        is_sig_line = true;
      }
    }
    if (!is_sig_line) {
      if (!try_transform_local_decl_type(
              ctx, &local_structs, line, llen, cxx_rename_a1, cxx_rename_x0, &in_block_comment, out)) {
        transform_code_line_depth(
            ctx, &local_structs, line, llen, cxx_rename_a1, cxx_rename_x0, &in_block_comment, 0u, out);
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
