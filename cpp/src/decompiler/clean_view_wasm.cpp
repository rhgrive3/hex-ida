#include "hex_clean_view.hpp"
#include "hex_demangle.hpp"

#include <stdint.h>
#include <stddef.h>

extern "C" void* hex_engine_scratch_alloc(uint32_t bytes);

namespace hex_cv {

// ============================================================================
// Minimal Freestanding Primitives & Arena Helpers
// ============================================================================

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

static inline bool is_digit(char c) {
  return c >= '0' && c <= '9';
}

static inline bool is_hex(char c) {
  return is_digit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

static inline bool is_word(char c) {
  return is_alpha(c) || is_digit(c) || c == '_';
}

static inline bool is_ident_start(char c) {
  return is_alpha(c) || c == '_';
}

static inline bool is_ident_dollar(char c) {
  return is_word(c) || c == '$';
}

static inline void mem_copy(void* dst, const void* src, uint32_t n) {
  if (n > 0) __builtin_memcpy(dst, src, n);
}

static inline void mem_zero(void* dst, uint32_t n) {
  if (n > 0) __builtin_memset(dst, 0, n);
}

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

static inline bool str_eq_str(Str a, Str b) {
  return str_eq(a, b.p, b.n);
}

__attribute__((noinline)) static bool str_starts(Str a, const char* lit) {
  uint32_t i = 0;
  while (lit[i] != '\0') {
    if (i >= a.n || a.p[i] != lit[i]) return false;
    ++i;
  }
  return true;
}

__attribute__((noinline)) static bool str_ends(Str a, const char* lit) {
  uint32_t ln = 0;
  while (lit[ln] != '\0') ++ln;
  if (a.n < ln) return false;
  for (uint32_t i = 0; i < ln; ++i) {
    if (a.p[a.n - ln + i] != lit[i]) return false;
  }
  return true;
}

__attribute__((noinline)) static int32_t str_find_char(Str a, char c, uint32_t from = 0) {
  for (uint32_t i = from; i < a.n; ++i) {
    if (a.p[i] == c) return static_cast<int32_t>(i);
  }
  return -1;
}

__attribute__((noinline)) static int32_t str_find(Str a, const char* needle, uint32_t nlen, uint32_t from = 0) {
  if (nlen == 0) return static_cast<int32_t>(from <= a.n ? from : a.n);
  if (nlen > a.n || from > a.n - nlen) return -1;
  const char c0 = needle[0];
  const uint32_t limit = a.n - nlen;
  for (uint32_t i = from; i <= limit; ++i) {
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
    bool left_ok = (u == 0) || !is_word(a.p[u - 1]);
    bool right_ok = (u + wn == a.n) || !is_word(a.p[u + wn]);
    if (left_ok && right_ok) return true;
    pos = u + 1;
  }
  return false;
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

template <typename T>
static inline T* salloc(uint32_t count) {
  if (count == 0) count = 1;
  if (count > (0xFFFFFFFFu / sizeof(T))) return nullptr;
  return static_cast<T*>(hex_engine_scratch_alloc(count * static_cast<uint32_t>(sizeof(T))));
}

struct OutBuf {
  char* base;
  uint32_t cap;
  uint32_t len;
  bool oom;

  uint32_t mark() const { return len; }

  void push_char(char c) {
    if (oom || len >= cap) { oom = true; return; }
    base[len++] = c;
  }

  __attribute__((noinline)) void push_str(const char* p, uint32_t n) {
    if (n == 0) return;
    if (oom || n > cap - len) { oom = true; return; }
    mem_copy(base + len, p, n);
    len += n;
  }

  void push_s(Str s) { push_str(s.p, s.n); }

  __attribute__((noinline)) void push_c(const char* lit) {
    uint32_t n = 0;
    while (lit[n] != '\0') ++n;
    push_str(lit, n);
  }

  void push_u32(uint32_t v) {
    char tmp[12];
    uint32_t k = 0;
    do {
      tmp[k++] = static_cast<char>('0' + (v % 10u));
      v /= 10u;
    } while (v != 0u);
    while (k > 0) push_char(tmp[--k]);
  }

  Str slice_from(uint32_t start) const {
    return {base + start, len - start};
  }
};

struct WorkLine {
  const char* ptr;
  uint32_t len;
  int32_t orig_idx;
  int16_t indent;
  uint8_t kind;
  uint8_t flags;  // bit 0: has_indent, bit 1: modified, bit 2: synthetic, bit 3: orig_idx_neg1
};

static const uint8_t WL_HAS_INDENT    = 1u << 0;
static const uint8_t WL_MODIFIED      = 1u << 1;
static const uint8_t WL_SYNTHETIC     = 1u << 2;
static const uint8_t WL_ORIG_IDX_NEG1 = 1u << 3;

static inline Str wl_str(const WorkLine& w) { return {w.ptr, w.len}; }

static inline WorkLine wl_with_text(const WorkLine& orig, Str new_text) {
  if (new_text.n == orig.len && (new_text.p == orig.ptr || str_eq(new_text, orig.ptr, orig.len))) {
    return orig;
  }
  WorkLine w = orig;
  w.ptr = new_text.p;
  w.len = new_text.n;
  w.flags |= WL_MODIFIED;
  return w;
}

// ============================================================================
// Pass 1: Typedef Prelude Detector (`isTypedefPreludeLine`)
// ============================================================================

static bool is_prelude_typedef_alias(Str a) {
  static constexpr const char* kAliases[] = {
    "uint8", "int8", "uint16", "int16", "uint32", "int32", "uint64", "int64",
    "uint8_t", "int8_t", "uint16_t", "int16_t", "uint32_t", "int32_t", "uint64_t", "int64_t",
    "uintptr_t", "intptr_t", "size_t", "ssize_t", "ptrdiff_t",
    "uint128", "int128", "vector128",
    "u8", "u16", "u32", "u64", "s8", "s16", "s32", "s64", "i8", "i16", "i32", "i64",
    "BYTE", "WORD", "DWORD", "QWORD", "BOOL", "_BOOL", "bool",
    "id", "SEL", "Class", "IMP",
  };
  for (uint32_t i = 0; i < sizeof(kAliases) / sizeof(kAliases[0]); ++i) {
    if (str_eq_c(a, kAliases[i])) return true;
  }
  return false;
}

static bool match_primitive_typedef_rhs_tokens(const Str* tok, uint32_t n) {
  if (n == 0) return false;
  if (n == 1 && str_eq_c(tok[0], "void*")) return true;
  if (n == 2 && str_eq_c(tok[0], "void") && str_eq_c(tok[1], "*")) return true;
  uint32_t k = 0;
  if (str_eq_c(tok[0], "signed") || str_eq_c(tok[0], "unsigned")) {
    k = 1;
    if (k == n) return false;
  }
  uint32_t rem = n - k;
  if (rem == 1) {
    Str r = tok[k];
    if (str_eq_c(r, "char") || str_eq_c(r, "short") || str_eq_c(r, "int") ||
        str_eq_c(r, "long") || str_eq_c(r, "__int128") || str_eq_c(r, "float") ||
        str_eq_c(r, "double")) {
      return true;
    }
    if (r.n >= 5 && r.p[0] == '_' && r.p[1] == '_' && r.p[r.n - 2] == '_' && r.p[r.n - 1] == '_') {
      for (uint32_t i = 2; i + 2 < r.n; ++i) {
        if (!is_word(r.p[i])) return false;
      }
      return true;
    }
    return false;
  }
  if (rem == 2) {
    return (str_eq_c(tok[k], "short") && str_eq_c(tok[k + 1], "int")) ||
           (str_eq_c(tok[k], "long") &&
            (str_eq_c(tok[k + 1], "int") || str_eq_c(tok[k + 1], "long") || str_eq_c(tok[k + 1], "double")));
  }
  if (rem == 3) {
    return str_eq_c(tok[k], "long") && str_eq_c(tok[k + 1], "long") && str_eq_c(tok[k + 2], "int");
  }
  return false;
}

static bool is_typedef_prelude_line_impl(Str raw) {
  if (str_find_c(raw, "typedef") < 0) return false;
  Str t = str_trim(raw);
  if (!str_starts(t, "typedef ")) return false;
  if (str_find_char(t, '{') >= 0 || str_find_char(t, '(') >= 0) return false;
  if (str_contains_word(t, "struct") || str_contains_word(t, "union") || str_contains_word(t, "enum")) {
    return false;
  }
  // Must end with ';'
  if (t.n == 0 || t.p[t.n - 1] != ';') return false;
  Str body = str_trim_end({t.p + 7, t.n - 8});  // after "typedef" and before ';'
  body = str_trim_start(body);
  if (body.n == 0) return false;

  // Fast-accept `^typedef\s+void\s*\*\s*id\s*;$`
  {
    uint32_t p = 0;
    if (str_starts(body, "void")) {
      p = 4;
      while (p < body.n && is_ws(body.p[p])) ++p;
      if (p < body.n && body.p[p] == '*') {
        ++p;
        while (p < body.n && is_ws(body.p[p])) ++p;
        if (p + 2 == body.n && body.p[p] == 'i' && body.p[p + 1] == 'd') return true;
      }
    }
  }

  // Match `^typedef\s+(.+?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$`
  uint32_t alias_end = body.n;
  uint32_t alias_start = alias_end;
  while (alias_start > 0 && is_word(body.p[alias_start - 1])) --alias_start;
  if (alias_start == alias_end || !is_ident_start(body.p[alias_start])) return false;
  if (alias_start == 0 || !is_ws(body.p[alias_start - 1])) return false;
  Str alias = {body.p + alias_start, alias_end - alias_start};
  if (!is_prelude_typedef_alias(alias)) return false;

  Str rhs_raw = str_trim_end({body.p, alias_start});
  if (rhs_raw.n == 0) return false;
  Str tok[4]{};
  uint32_t ntok = 0;
  uint32_t i = 0;
  while (i < rhs_raw.n) {
    while (i < rhs_raw.n && is_ws(rhs_raw.p[i])) {
      if (rhs_raw.p[i] == '\n' || rhs_raw.p[i] == '\r') return false;
      ++i;
    }
    if (i >= rhs_raw.n) break;
    uint32_t start = i;
    while (i < rhs_raw.n && !is_ws(rhs_raw.p[i])) ++i;
    if (ntok == 4) return false;
    tok[ntok++] = {rhs_raw.p + start, i - start};
  }
  return match_primitive_typedef_rhs_tokens(tok, ntok);
}

// ============================================================================
// Common C-Line Helpers (Sanitizer, Braceless Ctrl, Decl, Label Guard)
// ============================================================================

static bool match_braceless_ctrl(Str trimmed) {
  // /^\s*(?:(?:\}\s*)?else(?:\s+if\s*\(.+\))?|(?:if|while|for|switch)\s*\(.+\)|do)\s*$/
  if (trimmed.n == 0) return false;
  uint32_t p = 0;
  if (str_eq_c(trimmed, "do")) return true;

  bool starts_else = false;
  if (trimmed.p[0] == '}') {
    p = 1;
    while (p < trimmed.n && is_ws(trimmed.p[p])) ++p;
    if (p + 4 <= trimmed.n && str_eq({trimmed.p + p, 4}, "else", 4) &&
        (p + 4 == trimmed.n || !is_word(trimmed.p[p + 4]))) {
      p += 4;
      starts_else = true;
    } else {
      return false;
    }
  } else if (trimmed.n >= 4 && str_eq({trimmed.p, 4}, "else", 4) &&
             (trimmed.n == 4 || !is_word(trimmed.p[4]))) {
    p = 4;
    starts_else = true;
  }

  if (starts_else) {
    if (p == trimmed.n) return true;
    if (!is_ws(trimmed.p[p])) return false;
    while (p < trimmed.n && is_ws(trimmed.p[p])) ++p;
    if (p + 2 <= trimmed.n && trimmed.p[p] == 'i' && trimmed.p[p + 1] == 'f' &&
        (p + 2 == trimmed.n || !is_word(trimmed.p[p + 2]))) {
      p += 2;
      while (p < trimmed.n && is_ws(trimmed.p[p])) ++p;
      return (p < trimmed.n && trimmed.p[p] == '(' && trimmed.p[trimmed.n - 1] == ')' && trimmed.n - p >= 3);
    }
    return false;
  }

  // (if|while|for|switch)\s*\(.+\)$
  uint32_t kw_len = 0;
  if (str_starts(trimmed, "if")) kw_len = 2;
  else if (str_starts(trimmed, "for")) kw_len = 3;
  else if (str_starts(trimmed, "while")) kw_len = 5;
  else if (str_starts(trimmed, "switch")) kw_len = 6;
  else return false;

  if (kw_len < trimmed.n && is_word(trimmed.p[kw_len])) return false;
  p = kw_len;
  while (p < trimmed.n && is_ws(trimmed.p[p])) ++p;
  return (p < trimmed.n && trimmed.p[p] == '(' && trimmed.p[trimmed.n - 1] == ')' && trimmed.n - p >= 3);
}

static bool match_apple_label_line(Str trimmed) {
  // /^\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*:|case\b[^:]*:|default\s*:)\s*$/
  if (trimmed.n < 2 || trimmed.p[trimmed.n - 1] != ':') return false;
  if (str_starts(trimmed, "case") && (trimmed.n == 4 || !is_word(trimmed.p[4]))) {
    for (uint32_t i = 4; i + 1 < trimmed.n; ++i) {
      if (trimmed.p[i] == ':') return false;
    }
    return true;
  }
  if (str_starts(trimmed, "default")) {
    uint32_t p = 7;
    while (p + 1 < trimmed.n && is_ws(trimmed.p[p])) ++p;
    if (p + 1 == trimmed.n) return true;
  }
  if (!is_ident_start(trimmed.p[0])) return false;
  uint32_t p = 1;
  while (p + 1 < trimmed.n && is_word(trimmed.p[p])) ++p;
  while (p + 1 < trimmed.n && is_ws(trimmed.p[p])) ++p;
  return p + 1 == trimmed.n;
}

static bool is_decl_disallowed_kw(Str w) {
  static constexpr const char* kDisallowed[] = {
    "return", "goto", "break", "continue", "case", "else",
    "typedef", "delete", "struct", "union", "enum",
  };
  for (uint32_t i = 0; i < sizeof(kDisallowed) / sizeof(kDisallowed[0]); ++i) {
    if (str_eq_c(w, kDisallowed[i])) return true;
  }
  return false;
}

static bool is_decl_qual_kw(Str w) {
  static constexpr const char* kQuals[] = {
    "const", "register", "static", "unsigned", "signed", "long", "short",
  };
  for (uint32_t i = 0; i < sizeof(kQuals) / sizeof(kQuals[0]); ++i) {
    if (str_eq_c(w, kQuals[i])) return true;
  }
  return false;
}

// Matches LOCAL_DECL_RE / SIMPLE_LOCAL_DECL_NAME_RE / ANY_LOCAL_DECL_RE.
// If allow_array=true, permits optional `[...]` before `;`.
static bool match_local_decl(Str line, bool allow_array, Str* out_name) {
  Str t = str_trim(line);
  if (t.n < 4 || t.p[t.n - 1] != ';') return false;
  // Check leading negative lookahead keyword
  if (!is_ident_start(t.p[0])) return false;
  uint32_t first_end = 0;
  while (first_end < t.n && is_word(t.p[first_end])) ++first_end;
  if (is_decl_disallowed_kw({t.p, first_end})) return false;

  // Strip trailing `;` and whitespace
  uint32_t end = t.n - 1;
  while (end > 0 && is_ws(t.p[end - 1])) --end;

  // Optional `[[^\]]*]`
  if (allow_array && end > 0 && t.p[end - 1] == ']') {
    uint32_t lb = end - 1;
    while (lb > 0 && t.p[lb - 1] != '[' && t.p[lb - 1] != ']') --lb;
    if (lb == 0 || t.p[lb - 1] != '[') return false;
    end = lb - 1;
    while (end > 0 && is_ws(t.p[end - 1])) --end;
  }

  // Extract trailing identifier (variable name)
  uint32_t name_end = end;
  uint32_t name_start = name_end;
  while (name_start > 0 && is_word(t.p[name_start - 1])) --name_start;
  if (name_start == name_end || !is_ident_start(t.p[name_start])) return false;
  Str var_name = {t.p + name_start, name_end - name_start};

  // Between type ident and var_name: `(?:\s*\*+\s*|\s+)`
  uint32_t sep_end = name_start;
  uint32_t p = sep_end;
  while (p > 0 && is_ws(t.p[p - 1])) --p;
  bool had_star = false;
  while (p > 0 && t.p[p - 1] == '*') { had_star = true; --p; }
  while (p > 0 && is_ws(t.p[p - 1])) --p;
  if (!had_star && p == sep_end) return false;

  // Now t[0..p) must be `(?:(?:const|register|static|unsigned|signed|long|short)\s+)*[A-Za-z_][A-Za-z0-9_]*`
  uint32_t type_end = p;
  uint32_t type_start = type_end;
  while (type_start > 0 && is_word(t.p[type_start - 1])) --type_start;
  if (type_start == type_end || !is_ident_start(t.p[type_start])) return false;

  // Everything before type_start must be qual keywords separated by whitespace
  uint32_t q = 0;
  while (q < type_start) {
    uint32_t qs = q;
    while (q < type_start && is_word(t.p[q])) ++q;
    if (q == qs || !is_decl_qual_kw({t.p + qs, q - qs})) return false;
    if (q >= type_start || !is_ws(t.p[q])) return false;
    while (q < type_start && is_ws(t.p[q])) ++q;
  }

  if (out_name) *out_name = var_name;
  return true;
}

static Str strip_comments_preserving_strings(Str line, char* scratch_buf, uint32_t* scratch_pos, uint32_t scratch_cap) {
  if (str_find_c(line, "//") < 0 && str_find_c(line, "/*") < 0) return line;
  uint32_t start = *scratch_pos;
  char in_quote = 0;
  for (uint32_t i = 0; i < line.n; ++i) {
    char ch = line.p[i];
    if (in_quote) {
      if (*scratch_pos < scratch_cap) scratch_buf[(*scratch_pos)++] = ch;
      if (ch == '\\' && i + 1 < line.n) {
        ++i;
        if (*scratch_pos < scratch_cap) scratch_buf[(*scratch_pos)++] = line.p[i];
      } else if (ch == in_quote) {
        in_quote = 0;
      }
      continue;
    }
    if (ch == '"' || ch == '\'') {
      in_quote = ch;
      if (*scratch_pos < scratch_cap) scratch_buf[(*scratch_pos)++] = ch;
      continue;
    }
    if (ch == '/' && i + 1 < line.n && line.p[i + 1] == '/') break;
    if (ch == '/' && i + 1 < line.n && line.p[i + 1] == '*') {
      int32_t end = str_find_c(line, "*/", i + 2);
      if (end < 0) break;
      if (*scratch_pos < scratch_cap) scratch_buf[(*scratch_pos)++] = ' ';
      i = static_cast<uint32_t>(end) + 1;
      continue;
    }
    if (*scratch_pos < scratch_cap) scratch_buf[(*scratch_pos)++] = ch;
  }
  return {scratch_buf + start, *scratch_pos - start};
}

static bool sanitize_lines_for_analysis(const WorkLine* lines, uint32_t len, Str* out_sanitized) {
  // Compute total bytes needed for sanitized copies
  uint32_t total_bytes = 0;
  for (uint32_t i = 0; i < len; ++i) {
    if (lines[i].len > 0xFFFFFFFEu - total_bytes) return false;
    total_bytes += lines[i].len;
  }
  char* buf = salloc<char>(total_bytes + 1);
  if (!buf) return false;
  uint32_t pos = 0;
  bool in_block = false;

  for (uint32_t idx = 0; idx < len; ++idx) {
    Str line = wl_str(lines[idx]);
    if (!in_block) {
      bool has_dq = str_find_char(line, '"') >= 0;
      bool has_sq = str_find_char(line, '\'') >= 0;
      if (!has_dq && !has_sq) {
        int32_t sl = str_find_c(line, "//");
        int32_t bl = str_find_c(line, "/*");
        if (sl < 0 && bl < 0) {
          out_sanitized[idx] = line;
          continue;
        }
        if (bl < 0) {
          out_sanitized[idx] = {line.p, static_cast<uint32_t>(sl)};
          continue;
        }
      }
    }

    uint32_t start = pos;
    char in_quote = 0;
    for (uint32_t i = 0; i < line.n; ++i) {
      char ch = line.p[i];
      if (in_block) {
        if (ch == '*' && i + 1 < line.n && line.p[i + 1] == '/') {
          in_block = false;
          buf[pos++] = ' ';
          ++i;
        }
        continue;
      }
      if (in_quote) {
        if (ch == '\\' && i + 1 < line.n) {
          ++i;
        } else if (ch == in_quote) {
          buf[pos++] = ch;
          in_quote = 0;
        }
        continue;
      }
      if (ch == '"' || ch == '\'') {
        in_quote = ch;
        buf[pos++] = ch;
        continue;
      }
      if (ch == '/' && i + 1 < line.n && line.p[i + 1] == '/') {
        break;
      }
      if (ch == '/' && i + 1 < line.n && line.p[i + 1] == '*') {
        in_block = true;
        buf[pos++] = ' ';
        ++i;
        continue;
      }
      buf[pos++] = ch;
    }
    out_sanitized[idx] = {buf + start, pos - start};
  }
  return true;
}

// A block comment may be followed by another note *or* by the real
// body of a label. Never skip the latter while looking for the closing brace.
static bool is_comment_only_line(Str s) {
  while (s.n > 0) {
    if (str_starts(s, "//")) return true;
    if (!str_starts(s, "/*")) return false;
    const int32_t end = str_find_c(s, "*/", 2);
    if (end < 0) return false;
    uint32_t next = static_cast<uint32_t>(end) + 2u;
    while (next < s.n && (s.p[next] == ' ' || s.p[next] == '\t' || s.p[next] == '\r')) ++next;
    s = {s.p + next, s.n - next};
  }
  return true;
}

static bool preserve_label_before_closing_brace(
    WorkLine*& lines,
    uint32_t& len,
    bool uses_line_objects,
    OutBuf& out_buf) {
  auto needs_body = [&](uint32_t i) {
    const Str raw = wl_str(lines[i]);
    if (str_find_char(raw, ':') < 0 || !match_apple_label_line(str_trim(raw))) return false;
    for (uint32_t next = i + 1; next < len; ++next) {
      const Str text = str_trim(wl_str(lines[next]));
      if (!is_comment_only_line(text)) return str_eq_c(text, "}");
    }
    return false;
  };

  uint32_t inserts = 0;
  for (uint32_t i = 0; i < len; ++i) {
    if (needs_body(i)) ++inserts;
  }
  if (inserts == 0) return true;

  if (inserts > 0xFFFFFFFFu - len) return false;
  WorkLine* out = salloc<WorkLine>(len + inserts);
  if (!out) return false;
  uint32_t olen = 0;
  for (uint32_t i = 0; i < len; ++i) {
    out[olen++] = lines[i];
    if (needs_body(i)) {
      int16_t ind = (lines[i].flags & WL_HAS_INDENT) ? (lines[i].indent < 32767 ? static_cast<int16_t>(lines[i].indent + 1) : static_cast<int16_t>(32767)) : static_cast<int16_t>(1);
      uint32_t m = out_buf.mark();
      if (uses_line_objects) {
        out_buf.push_char(';');
      } else {
        int32_t rep = ind > 0 ? static_cast<int32_t>(ind) : 0;
        for (int32_t r = 0; r < rep; ++r) out_buf.push_str("  ", 2);
        out_buf.push_char(';');
      }
      if (out_buf.oom) return false;
      Str s = out_buf.slice_from(m);
      WorkLine syn;
      syn.ptr = s.p;
      syn.len = s.n;
      syn.orig_idx = -1;
      syn.indent = ind;
      syn.kind = HEX_CV_KIND_STMT;
      syn.flags = WL_HAS_INDENT | WL_SYNTHETIC;
      out[olen++] = syn;
    }
  }
  lines = out;
  len = olen;
  return true;
}

// ============================================================================
// Pass 2: Dead Stack Spill Elision (`elideDeadStackSpills`)
// ============================================================================

// Shared with ARC folding: an unqualified (name)(item) may be a
// callback. A type-like prefix or suffix alone is not enough to hide it.
static bool is_simple_c_type_cast_inner(Str inner) {
  const Str s = str_trim(inner);
  // As in the JS display pass, collect sign and width independently
  // of the base type. Both "unsigned int" and "int unsigned" are valid.
  Str base{};
  bool seen_star = false, tagged = false, sign = false, is_short = false;
  uint32_t longs = 0;
  uint32_t i = 0;
  while (i < s.n) {
    if (is_ws(s.p[i])) { ++i; continue; }
    if (s.p[i] == '*') {
      if (!base.n && !sign && !is_short && !longs) return false;
      seen_star = true;
      ++i;
      continue;
    }
    if (!is_ident_start(s.p[i])) return false;
    const uint32_t begin = i++;
    while (i < s.n && is_word(s.p[i])) ++i;
    const Str w{s.p + begin, i - begin};
    const bool cv = str_eq_c(w, "const") || str_eq_c(w, "volatile");
    if (seen_star) {
      if (!cv) return false;
      continue;
    }
    if (cv) continue;
    if (str_eq_c(w, "struct") || str_eq_c(w, "union") || str_eq_c(w, "enum")) {
      if (tagged || base.n) return false;
      tagged = true;
    } else if (str_eq_c(w, "signed") || str_eq_c(w, "unsigned")) {
      if (sign) return false;
      sign = true;
    } else if (str_eq_c(w, "short")) {
      if (is_short || longs) return false;
      is_short = true;
    } else if (str_eq_c(w, "long")) {
      if (is_short || ++longs > 2) return false;
    } else {
      if (base.n) return false;
      base = w;
    }
  }
  if (sign || is_short || longs) {
    if (tagged) return false;
    if (!base.n || str_eq_c(base, "int")) return true;
    if (str_eq_c(base, "double")) return !sign && longs == 1;
    return !is_short && !longs && (str_eq_c(base, "char") ||
      str_eq_c(base, "__int8") || str_eq_c(base, "__int16") || str_eq_c(base, "__int32") ||
      str_eq_c(base, "__int64") || str_eq_c(base, "__int128"));
  }
  if (!base.n) return false;
  if (tagged || seen_star) return true;
  static constexpr const char* types[] = {
    "void", "char", "int", "float", "double", "bool", "_Bool", "size_t", "ssize_t",
    "intptr_t", "uintptr_t", "ptrdiff_t", "intmax_t", "uintmax_t", "wchar_t", "char16_t", "char32_t",
    "id", "SEL", "Class", "BOOL", "int8", "int16", "int32", "int64", "int128",
    "uint8", "uint16", "uint32", "uint64", "uint128", "__int8", "__int16", "__int32", "__int64", "__int128",
    "int8_t", "int16_t", "int32_t", "int64_t", "int128_t", "uint8_t", "uint16_t", "uint32_t", "uint64_t", "uint128_t",
  };
  for (const char* type : types) {
    if (str_eq_c(base, type)) return true;
  }
  return false;
}

static bool has_indirect_call_in_expr(Str t) {
  for (uint32_t i = 0; i < t.n; ++i) {
    if (t.p[i] != '(') continue;
    uint32_t p = i;
    while (p > 0 && is_ws(t.p[p - 1])) --p;
    if (p == 0) continue;
    char prev = t.p[p - 1];
    if (prev == ']') return true;
    if (prev == ')') {
      int32_t depth = 0;
      int32_t open = -1;
      for (uint32_t k = p; k > 0; --k) {
        char ch = t.p[k - 1];
        if (ch == ')') ++depth;
        else if (ch == '(' && --depth == 0) { open = static_cast<int32_t>(k - 1); break; }
      }
      if (open >= 0) {
        Str inner = str_trim({t.p + open + 1, (p - 1) - static_cast<uint32_t>(open + 1)});
        if (!is_simple_c_type_cast_inner(inner)) return true;
      }
    }
  }
  return false;
}

static bool is_pure_spill_rhs(Str rhs) {
  Str t = str_trim(rhs);
  if (t.n == 0) return false;
  if (str_find_char(t, '=') >= 0) return false;
  if (str_find_c(t, "++") >= 0 || str_find_c(t, "--") >= 0) return false;
  if (str_contains_word(t, "volatile")) return false;
  // Direct call /[A-Za-z_][\w:.$]*\s*\(/ and indirect call /[)\]]\s*\(/
  for (uint32_t i = 0; i < t.n; ++i) {
    if (t.p[i] == ']') {
      uint32_t k = i + 1;
      while (k < t.n && is_ws(t.p[k])) ++k;
      if (k < t.n && t.p[k] == '(') return false;
    } else if (t.p[i] == ')') {
      uint32_t k = i + 1;
      while (k < t.n && is_ws(t.p[k])) ++k;
      if (k < t.n && t.p[k] == '(') {
        int32_t depth = 1;
        int32_t j = static_cast<int32_t>(i) - 1;
        while (j >= 0 && depth > 0) {
          if (t.p[j] == ')') ++depth;
          else if (t.p[j] == '(') --depth;
          --j;
        }
        if (depth != 0) return false;
        uint32_t inner_start = static_cast<uint32_t>(j + 2);
        if (!is_simple_c_type_cast_inner({t.p + inner_start, i - inner_start})) return false;
      }
    } else if (is_ident_start(t.p[i])) {
      uint32_t j = i + 1;
      while (j < t.n && (is_word(t.p[j]) || t.p[j] == ':' || t.p[j] == '.' || t.p[j] == '$')) ++j;
      uint32_t k = j;
      while (k < t.n && is_ws(t.p[k])) ++k;
      if (k < t.n && t.p[k] == '(') return false;
      i = j - 1;
    }
  }
  return true;
}

static bool is_var_name(Str s) {
  if (s.n < 5 || !str_starts(s, "var_")) return false;
  for (uint32_t i = 4; i < s.n; ++i) {
    if (!is_word(s.p[i])) return false;
  }
  return true;
}

static bool match_spill_assign(Str clean, Str* out_var, Str* out_rhs) {
  // /^\s*(var_[0-9A-Za-z_]+)\s*=(?!=)\s*([^;]+);\s*$/
  Str t = str_trim(clean);
  if (t.n < 7 || t.p[t.n - 1] != ';') return false;
  if (!str_starts(t, "var_")) return false;
  uint32_t p = 4;
  while (p < t.n && is_word(t.p[p])) ++p;
  if (p == 4) return false;
  Str var_name = {t.p, p};
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p >= t.n || t.p[p] != '=') return false;
  if (p + 1 < t.n && t.p[p + 1] == '=') return false;
  ++p;
  while (p < t.n && is_ws(t.p[p])) ++p;
  // RHS is t[p .. t.n - 1), must be non-empty and contain no ';'
  if (p >= t.n - 1) return false;
  for (uint32_t k = p; k < t.n - 1; ++k) {
    if (t.p[k] == ';') return false;
  }
  *out_var = var_name;
  *out_rhs = {t.p + p, (t.n - 1) - p};
  return true;
}

static bool run_elide_dead_stack_spills(
    WorkLine*& lines,
    uint32_t& len,
    bool uses_line_objects,
    OutBuf& out_buf,
    HexCleanViewStats* stats) {
  if (len == 0) return true;
  bool has_var = false;
  for (uint32_t i = 0; i < len; ++i) {
    if (str_find_c(wl_str(lines[i]), "var_") >= 0) { has_var = true; break; }
  }
  if (!has_var) {
    return preserve_label_before_closing_brace(lines, len, uses_line_objects, out_buf);
  }

  Str* sanitized = salloc<Str>(len);
  if (!sanitized || !sanitize_lines_for_analysis(lines, len, sanitized)) return false;

  // The name table can grow in dense expressions. Start with a bounded
  // estimate instead of reserving two entries per source line.
  struct VarEntry {
    Str name;
    bool read_or_addr;
    bool has_impure_assign;
  };
  uint32_t max_vars = 32u;
  while (max_vars < len && max_vars < 65536u) max_vars <<= 1u;
  VarEntry* vars = salloc<VarEntry>(max_vars);
  uint32_t var_count = 0;
  uint32_t ht_cap = max_vars * 2u;
  uint32_t* ht = salloc<uint32_t>(ht_cap);

  // Per-line classification: 0=none, 1=decl, 2=assign
  uint8_t* line_role = salloc<uint8_t>(len);
  uint32_t* line_var_idx = salloc<uint32_t>(len);
  if (!vars || !ht || !line_role || !line_var_idx) return false;
  for (uint32_t i = 0; i < ht_cap; ++i) ht[i] = 0xFFFFFFFFu;
  mem_zero(line_role, len);

  auto hash_var_name = [](Str s) -> uint32_t {
    uint32_t h = 2166136261u;
    for (uint32_t i = 0; i < s.n; ++i) {
      h ^= static_cast<uint8_t>(s.p[i]);
      h *= 16777619u;
    }
    return h;
  };

  auto find_or_add_var = [&](Str name) -> uint32_t {
    uint32_t mask = ht_cap - 1u;
    uint32_t slot = hash_var_name(name) & mask;
    while (ht[slot] != 0xFFFFFFFFu) {
      uint32_t idx = ht[slot];
      if (str_eq_str(vars[idx].name, name)) return idx;
      slot = (slot + 1u) & mask;
    }
    if (var_count >= max_vars) {
      if (max_vars > 0x3FFFFFFFu) return 0xFFFFFFFFu;
      uint32_t new_cap = max_vars * 2u;
      VarEntry* grown = salloc<VarEntry>(new_cap);
      if (!grown) return 0xFFFFFFFFu;
      mem_copy(grown, vars, var_count * static_cast<uint32_t>(sizeof(VarEntry)));
      vars = grown;
      max_vars = new_cap;
    }
    if ((var_count + 1u) * 2u > ht_cap) {
      if (ht_cap >= 0x40000000u) return 0xFFFFFFFFu;
      uint32_t new_ht_cap = ht_cap << 1u;
      uint32_t* new_ht = salloc<uint32_t>(new_ht_cap);
      if (!new_ht) return 0xFFFFFFFFu;
      for (uint32_t i = 0; i < new_ht_cap; ++i) new_ht[i] = 0xFFFFFFFFu;
      uint32_t new_mask = new_ht_cap - 1u;
      for (uint32_t i = 0; i < var_count; ++i) {
        uint32_t s = hash_var_name(vars[i].name) & new_mask;
        while (new_ht[s] != 0xFFFFFFFFu) s = (s + 1u) & new_mask;
        new_ht[s] = i;
      }
      ht = new_ht;
      ht_cap = new_ht_cap;
      mask = new_mask;
      slot = hash_var_name(name) & mask;
      while (ht[slot] != 0xFFFFFFFFu) slot = (slot + 1u) & mask;
    }
    uint32_t idx = var_count++;
    vars[idx] = {name, false, false};
    ht[slot] = idx;
    return idx;
  };

  auto mark_reads = [&](Str code) -> bool {
    if (str_find_c(code, "var_") < 0) return true;
    uint32_t pos = 0;
    while (pos + 4 < code.n) {
      int32_t idx = str_find_c(code, "var_", pos);
      if (idx < 0) break;
      uint32_t u = static_cast<uint32_t>(idx);
      if (u == 0 || !is_word(code.p[u - 1])) {
        uint32_t e = u + 4;
        while (e < code.n && is_word(code.p[e])) ++e;
        if (e > u + 4) {
          uint32_t vi = find_or_add_var({code.p + u, e - u});
          if (vi == 0xFFFFFFFFu) return false;
          vars[vi].read_or_addr = true;
          pos = e;
          continue;
        }
      }
      pos = u + 1;
    }
    return true;
  };

  bool prev_braceless = false;
  bool in_preproc_cont = false;
  for (uint32_t i = 0; i < len; ++i) {
    Str raw = wl_str(lines[i]);
    uint32_t raw_end = raw.n;
    while (raw_end > 0 && (raw.p[raw_end - 1] == ' ' || raw.p[raw_end - 1] == '\t' || raw.p[raw_end - 1] == '\r')) {
      --raw_end;
    }
    bool line_continues = (raw_end > 0 && raw.p[raw_end - 1] == '\\');
    Str clean = sanitized[i];
    Str trimmed = str_trim(clean);
    bool is_preproc = in_preproc_cont || (trimmed.n > 0 && trimmed.p[0] == '#');
    in_preproc_cont = is_preproc && line_continues;
    if (trimmed.n == 0) continue;
    if (is_preproc) {
      if (!mark_reads(clean)) return false;
      continue;
    }

    bool is_after_braceless = prev_braceless;
    if (!(trimmed.n > 0 && trimmed.p[trimmed.n - 1] == ':' && match_apple_label_line(trimmed))) {
      prev_braceless = match_braceless_ctrl(trimmed);
    }

    if (str_find_c(clean, "var_") < 0) continue;

    Str decl_name;
    if (match_local_decl(clean, false, &decl_name) && is_var_name(decl_name)) {
      uint32_t vi = find_or_add_var(decl_name);
      if (vi == 0xFFFFFFFFu) return false;
      line_role[i] = 1;
      line_var_idx[i] = vi;
      continue;
    }

    Str assign_var, rhs;
    if (match_spill_assign(clean, &assign_var, &rhs) && is_var_name(assign_var)) {
      uint32_t vi = find_or_add_var(assign_var);
      if (vi == 0xFFFFFFFFu) return false;
      if (is_after_braceless) {
        vars[vi].read_or_addr = true;
        if (!mark_reads(rhs)) return false;
        continue;
      }
      line_role[i] = 2;
      line_var_idx[i] = vi;
      if (!is_pure_spill_rhs(rhs)) vars[vi].has_impure_assign = true;
      if (!mark_reads(rhs)) return false;
      continue;
    }

    if (!mark_reads(clean)) return false;
  }

  uint8_t* elide = salloc<uint8_t>(len);
  if (!elide) return false;
  mem_zero(elide, len);
  uint32_t elide_count = 0;

  for (uint32_t i = 0; i < len; ++i) {
    if (line_role[i] == 0) continue;
    uint32_t vi = line_var_idx[i];
    if (vars[vi].read_or_addr || vars[vi].has_impure_assign) continue;
    elide[i] = 1;
    ++elide_count;
    if (line_role[i] == 2) stats->dead_spills_elided++;
    else stats->dead_decls_elided++;
  }

  if (elide_count > 0) {
    WorkLine* filtered = salloc<WorkLine>(len - elide_count);
    if (!filtered) return false;
    uint32_t flen = 0;
    for (uint32_t i = 0; i < len; ++i) {
      if (!elide[i]) filtered[flen++] = lines[i];
    }
    lines = filtered;
    len = flen;
  }

  return preserve_label_before_closing_brace(lines, len, uses_line_objects, out_buf);
}

// ============================================================================
// Pass 3: Callee-Saved Stack Spill Folding (`foldCalleeSavedStackSpills`)
// ============================================================================

static bool is_callee_saved_reg(Str r) {
  if (str_eq_c(r, "fp") || str_eq_c(r, "lr")) return true;
  if (r.n == 3 && r.p[0] == 'x') {
    if (r.p[1] == '1' && r.p[2] == '9') return true;
    if (r.p[1] == '2' && is_digit(r.p[2])) return true;
    if (r.p[1] == '3' && r.p[2] == '0') return true;
  }
  if (r.n == 2 && r.p[0] == 'd' && (r.p[1] == '8' || r.p[1] == '9')) return true;
  if (r.n == 3 && r.p[0] == 'd' && r.p[1] == '1' && r.p[2] >= '0' && r.p[2] <= '5') return true;
  return false;
}

static bool is_prologue_only_callee_saved_reg(Str r) {
  if (r.n > 0 && r.p[0] == 'd') return false;
  return is_callee_saved_reg(r);
}

static bool parse_stack_offset(char sign, Str raw_num, int64_t* out_val) {
  if (raw_num.n == 0) { *out_val = 0; return true; }
  uint64_t acc = 0;
  constexpr uint64_t kMaxSafe = 9007199254740991ULL;
  if (raw_num.n >= 2 && raw_num.p[0] == '0' && (raw_num.p[1] == 'x' || raw_num.p[1] == 'X')) {
    if (raw_num.n == 2) return false;
    for (uint32_t i = 2; i < raw_num.n; ++i) {
      char c = raw_num.p[i];
      uint32_t d;
      if (c >= '0' && c <= '9') d = static_cast<uint32_t>(c - '0');
      else if (c >= 'a' && c <= 'f') d = 10u + static_cast<uint32_t>(c - 'a');
      else if (c >= 'A' && c <= 'F') d = 10u + static_cast<uint32_t>(c - 'A');
      else return false;
      if (acc > (kMaxSafe - d) / 16ULL) return false;
      acc = acc * 16ULL + d;
    }
  } else {
    for (uint32_t i = 0; i < raw_num.n; ++i) {
      char c = raw_num.p[i];
      if (!is_digit(c)) return false;
      uint32_t d = static_cast<uint32_t>(c - '0');
      if (acc > (kMaxSafe - d) / 10ULL) return false;
      acc = acc * 10ULL + d;
    }
  }
  *out_val = (sign == '-') ? -static_cast<int64_t>(acc) : static_cast<int64_t>(acc);
  return true;
}

// Check if token `tok` is an alias of `reg`
static bool is_reg_alias(Str tok, Str reg) {
  if (str_eq_str(tok, reg)) return true;
  // fp / x29 / w29
  if (str_eq_c(reg, "fp") || str_eq_c(reg, "x29") || str_eq_c(reg, "w29")) {
    return str_eq_c(tok, "fp") || str_eq_c(tok, "x29") || str_eq_c(tok, "w29");
  }
  // lr / x30 / w30
  if (str_eq_c(reg, "lr") || str_eq_c(reg, "x30") || str_eq_c(reg, "w30")) {
    return str_eq_c(tok, "lr") || str_eq_c(tok, "x30") || str_eq_c(tok, "w30");
  }
  // [xw](19|2[0-8])
  if (reg.n == 3 && (reg.p[0] == 'x' || reg.p[0] == 'w') &&
      ((reg.p[1] == '1' && reg.p[2] == '9') || (reg.p[1] == '2' && reg.p[2] >= '0' && reg.p[2] <= '8'))) {
    return tok.n == 3 && (tok.p[0] == 'x' || tok.p[0] == 'w') && tok.p[1] == reg.p[1] && tok.p[2] == reg.p[2];
  }
  // [dsvqhb](8|9|1[0-5])
  auto is_simd_prefix = [](char c) {
    return c == 'd' || c == 's' || c == 'v' || c == 'q' || c == 'h' || c == 'b';
  };
  if (reg.n >= 2 && is_simd_prefix(reg.p[0])) {
    bool valid_num = (reg.n == 2 && (reg.p[1] == '8' || reg.p[1] == '9')) ||
                     (reg.n == 3 && reg.p[1] == '1' && reg.p[2] >= '0' && reg.p[2] <= '5');
    if (valid_num && tok.n == reg.n && is_simd_prefix(tok.p[0])) {
      return (reg.n == 2) ? (tok.p[1] == reg.p[1]) : (tok.p[1] == reg.p[1] && tok.p[2] == reg.p[2]);
    }
  }
  return false;
}

static bool line_writes_reg(Str clean, Str reg) {
  // Matches: \b(alt)\s*(?:[+\-*/%&|^]|<<|>>)?=(?!=) | (?:\+\+|--)\s*\b(alt)\b | \b(alt)\b\s*(?:\+\+|--) | &\s*\b(alt)\b
  for (uint32_t i = 0; i < clean.n; ++i) {
    if (!is_word(clean.p[i])) continue;
    uint32_t start = i;
    while (i < clean.n && is_word(clean.p[i])) ++i;
    Str tok = {clean.p + start, i - start};
    if (!is_reg_alias(tok, reg)) continue;

    // Check prefix: `++`, `--`, or unary `&` (including `&(reg)` / `&((reg))`, excluding `&&`)
    uint32_t b = start;
    while (b > 0 && is_ws(clean.p[b - 1])) --b;
    if (b >= 2 && ((clean.p[b - 2] == '+' && clean.p[b - 1] == '+') ||
                   (clean.p[b - 2] == '-' && clean.p[b - 1] == '-'))) return true;
    uint32_t ab = start;
    while (ab > 0 && (is_ws(clean.p[ab - 1]) || clean.p[ab - 1] == '(')) --ab;
    if (ab >= 1 && clean.p[ab - 1] == '&' && (ab == 1 || clean.p[ab - 2] != '&')) return true;

    // Check suffix: `++`, `--`, or `[op]?=(?!=)`
    uint32_t f = i;
    while (f < clean.n && is_ws(clean.p[f])) ++f;
    if (f + 1 < clean.n && ((clean.p[f] == '+' && clean.p[f + 1] == '+') ||
                            (clean.p[f] == '-' && clean.p[f + 1] == '-'))) return true;
    if (f < clean.n) {
      char c = clean.p[f];
      if (c == '=' && (f + 1 >= clean.n || clean.p[f + 1] != '=')) return true;
      if ((c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == '&' || c == '|' || c == '^') &&
          f + 1 < clean.n && clean.p[f + 1] == '=' && (f + 2 >= clean.n || clean.p[f + 2] != '=')) {
        return true;
      }
      if ((c == '<' || c == '>') && f + 2 < clean.n && clean.p[f + 1] == c && clean.p[f + 2] == '=' &&
          (f + 3 >= clean.n || clean.p[f + 3] != '=')) {
        return true;
      }
    }
  }
  return false;
}

static bool line_has_reg_token(Str s, Str reg) {
  for (uint32_t i = 0; i < s.n; ++i) {
    if (!is_word(s.p[i])) continue;
    uint32_t start = i;
    while (i < s.n && is_word(s.p[i])) ++i;
    if (is_reg_alias({s.p + start, i - start}, reg)) return true;
  }
  return false;
}

static bool line_reads_reg(Str clean, Str reg) {
  // Check plainAssignRe: /^\s*(?:alt)\s*=(?!=)\s*([\s\S]*)$/
  uint32_t p = 0;
  while (p < clean.n && is_ws(clean.p[p])) ++p;
  if (p < clean.n && is_word(clean.p[p])) {
    uint32_t s = p;
    while (p < clean.n && is_word(clean.p[p])) ++p;
    if (is_reg_alias({clean.p + s, p - s}, reg)) {
      uint32_t q = p;
      while (q < clean.n && is_ws(clean.p[q])) ++q;
      if (q < clean.n && clean.p[q] == '=' && (q + 1 >= clean.n || clean.p[q + 1] != '=')) {
        ++q;
        while (q < clean.n && is_ws(clean.p[q])) ++q;
        return line_has_reg_token({clean.p + q, clean.n - q}, reg);
      }
    }
  }
  return line_has_reg_token(clean, reg);
}

// Parse `*(<STACK_PTR_TYPE>)((uintptr_t)? (sp|(sp)) ([+-] num)?)` starting at `pos`
static bool parse_stack_deref(
    Str s,
    uint32_t pos,
    bool any_scalar_type,
    uint32_t* out_end,
    char* out_sign,
    Str* out_num) {
  uint32_t p = pos;
  if (p >= s.n || s.p[p] != '*') return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != '(') return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;

  // Match type inside `(...)`
  if (!any_scalar_type) {
    // (?:uint64(?:_t)?|int64(?:_t)?|uintptr_t|double)\s*\*
    uint32_t ts = p;
    while (p < s.n && is_word(s.p[p])) ++p;
    Str ty = {s.p + ts, p - ts};
    if (!str_eq_c(ty, "uint64") && !str_eq_c(ty, "uint64_t") &&
        !str_eq_c(ty, "int64") && !str_eq_c(ty, "int64_t") &&
        !str_eq_c(ty, "uintptr_t") && !str_eq_c(ty, "double")) {
      return false;
    }
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || s.p[p] != '*') return false;
    ++p;
  } else {
    // ANY_STACK_PTR_TYPE_SRC: (?:const|volatile)* <known scalar> \*+
    while (p < s.n) {
      uint32_t ws_save = p;
      uint32_t ts = p;
      while (p < s.n && is_word(s.p[p])) ++p;
      Str w = {s.p + ts, p - ts};
      if ((str_eq_c(w, "const") || str_eq_c(w, "volatile")) && p < s.n && is_ws(s.p[p])) {
        while (p < s.n && is_ws(s.p[p])) ++p;
        continue;
      }
      p = ws_save;
      break;
    }
    uint32_t ts = p;
    while (p < s.n && is_word(s.p[p])) ++p;
    Str w1 = {s.p + ts, p - ts};
    bool ok = false;
    if (str_eq_c(w1, "unsigned") || str_eq_c(w1, "signed")) {
      if (p < s.n && is_ws(s.p[p])) {
        while (p < s.n && is_ws(s.p[p])) ++p;
        uint32_t t2 = p;
        while (p < s.n && is_word(s.p[p])) ++p;
        Str w2 = {s.p + t2, p - t2};
        if (str_eq_c(w2, "long")) {
          uint32_t sv = p;
          while (p < s.n && is_ws(s.p[p])) ++p;
          uint32_t t3 = p;
          while (p < s.n && is_word(s.p[p])) ++p;
          if (!str_eq_c({s.p + t3, p - t3}, "long")) p = sv;
          ok = true;
        } else if (str_eq_c(w2, "short") || str_eq_c(w2, "int") || str_eq_c(w2, "char")) {
          ok = true;
        }
      }
    } else if (str_eq_c(w1, "long")) {
      uint32_t sv = p;
      while (p < s.n && is_ws(s.p[p])) ++p;
      uint32_t t2 = p;
      while (p < s.n && is_word(s.p[p])) ++p;
      Str w2 = {s.p + t2, p - t2};
      if (!str_eq_c(w2, "long") && !str_eq_c(w2, "double")) p = sv;
      ok = true;
    } else if (str_eq_c(w1, "void") || str_eq_c(w1, "bool") || str_eq_c(w1, "_Bool") ||
               str_eq_c(w1, "char") || str_eq_c(w1, "short") || str_eq_c(w1, "int") ||
               str_eq_c(w1, "float") || str_eq_c(w1, "double") ||
               str_eq_c(w1, "uintptr_t") || str_eq_c(w1, "intptr_t") ||
               str_eq_c(w1, "size_t") || str_eq_c(w1, "ssize_t") || str_eq_c(w1, "id") ||
               str_eq_c(w1, "uint8") || str_eq_c(w1, "uint8_t") || str_eq_c(w1, "int8") || str_eq_c(w1, "int8_t") ||
               str_eq_c(w1, "uint16") || str_eq_c(w1, "uint16_t") || str_eq_c(w1, "int16") || str_eq_c(w1, "int16_t") ||
               str_eq_c(w1, "uint32") || str_eq_c(w1, "uint32_t") || str_eq_c(w1, "int32") || str_eq_c(w1, "int32_t") ||
               str_eq_c(w1, "uint64") || str_eq_c(w1, "uint64_t") || str_eq_c(w1, "int64") || str_eq_c(w1, "int64_t") ||
               str_eq_c(w1, "uint128") || str_eq_c(w1, "uint128_t") || str_eq_c(w1, "int128") || str_eq_c(w1, "int128_t")) {
      ok = true;
    }
    if (!ok) return false;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || s.p[p] != '*') return false;
    while (p < s.n && s.p[p] == '*') ++p;
  }

  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != ')') return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != '(') return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;

  // Optional `(\s*uintptr_t\s*)\s*`
  if (p < s.n && s.p[p] == '(') {
    uint32_t q = p + 1;
    while (q < s.n && is_ws(s.p[q])) ++q;
    if (q + 9 <= s.n && str_eq({s.p + q, 9}, "uintptr_t", 9)) {
      q += 9;
      while (q < s.n && is_ws(s.p[q])) ++q;
      if (q < s.n && s.p[q] == ')') {
        p = q + 1;
        while (p < s.n && is_ws(s.p[p])) ++p;
      }
    }
  }

  // `(\s*sp\s*)` or `\bsp\b`
  if (p < s.n && s.p[p] == '(') {
    ++p;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p + 2 > s.n || s.p[p] != 's' || s.p[p + 1] != 'p') return false;
    p += 2;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || s.p[p] != ')') return false;
    ++p;
  } else {
    if (p + 2 > s.n || s.p[p] != 's' || s.p[p + 1] != 'p') return false;
    if (p + 2 < s.n && is_word(s.p[p + 2])) return false;
    p += 2;
  }

  while (p < s.n && is_ws(s.p[p])) ++p;
  *out_sign = '+';
  *out_num = {nullptr, 0};
  if (p < s.n && (s.p[p] == '+' || s.p[p] == '-')) {
    *out_sign = s.p[p++];
    while (p < s.n && is_ws(s.p[p])) ++p;
    uint32_t ns = p;
    if (p + 2 <= s.n && s.p[p] == '0' && s.p[p + 1] == 'x') {
      p += 2;
      if (p >= s.n || !is_hex(s.p[p])) return false;
      while (p < s.n && is_hex(s.p[p])) ++p;
    } else {
      if (p >= s.n || !is_digit(s.p[p])) return false;
      while (p < s.n && is_digit(s.p[p])) ++p;
    }
    *out_num = {s.p + ns, p - ns};
    while (p < s.n && is_ws(s.p[p])) ++p;
  }

  if (p >= s.n || s.p[p] != ')') return false;
  ++p;
  *out_end = p;
  return true;
}

static bool match_callee_save(Str clean, char* out_sign, Str* out_num, Str* out_reg) {
  Str t = str_trim(clean);
  if (t.n < 10 || t.p[0] != '*' || t.p[t.n - 1] != ';') return false;
  uint32_t end = 0;
  if (!parse_stack_deref(t, 0, false, &end, out_sign, out_num)) return false;
  uint32_t p = end;
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p >= t.n || t.p[p] != '=' || (p + 1 < t.n && t.p[p + 1] == '=')) return false;
  ++p;
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p >= t.n || !is_ident_start(t.p[p])) return false;
  uint32_t rs = p;
  while (p < t.n && is_word(t.p[p])) ++p;
  *out_reg = {t.p + rs, p - rs};
  while (p < t.n && is_ws(t.p[p])) ++p;
  return p == t.n - 1 && t.p[p] == ';';
}

static bool match_callee_restore(Str clean, Str* out_reg, char* out_sign, Str* out_num) {
  Str t = str_trim(clean);
  if (t.n < 10 || !is_ident_start(t.p[0]) || t.p[t.n - 1] != ';') return false;
  uint32_t p = 0;
  while (p < t.n && is_word(t.p[p])) ++p;
  *out_reg = {t.p, p};
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p >= t.n || t.p[p] != '=' || (p + 1 < t.n && t.p[p + 1] == '=')) return false;
  ++p;
  while (p < t.n && is_ws(t.p[p])) ++p;
  uint32_t end = 0;
  if (!parse_stack_deref(t, p, false, &end, out_sign, out_num)) return false;
  p = end;
  while (p < t.n && is_ws(t.p[p])) ++p;
  return p == t.n - 1 && t.p[p] == ';';
}

static bool is_recognized_sp_adj_or_decl(Str clean) {
  Str t = str_trim(clean);
  if (t.n < 4 || t.p[t.n - 1] != ';') return false;
  // SP_SELF_ADJUST_RE: /^\s*sp\s*(?:=\s*sp\s*[+-]|[+-]=)\s*([^;]+);\s*$/
  if (t.n >= 2 && t.p[0] == 's' && t.p[1] == 'p' && (t.n == 2 || !is_word(t.p[2]))) {
    uint32_t p = 2;
    while (p < t.n && is_ws(t.p[p])) ++p;
    bool matched = false;
    if (p + 1 < t.n && (t.p[p] == '+' || t.p[p] == '-') && t.p[p + 1] == '=') {
      p += 2;
      matched = true;
    } else if (p < t.n && t.p[p] == '=') {
      ++p;
      while (p < t.n && is_ws(t.p[p])) ++p;
      if (p + 2 <= t.n && t.p[p] == 's' && t.p[p + 1] == 'p' && (p + 2 == t.n || !is_word(t.p[p + 2]))) {
        p += 2;
        while (p < t.n && is_ws(t.p[p])) ++p;
        if (p < t.n && (t.p[p] == '+' || t.p[p] == '-')) {
          ++p;
          matched = true;
        }
      }
    }
    if (matched) {
      while (p < t.n && is_ws(t.p[p])) ++p;
      if (p < t.n - 1) {
        Str rhs = {t.p + p, (t.n - 1) - p};
        if (str_find_char(rhs, ';') < 0) return !str_contains_word(rhs, "sp");
      }
    }
  }

  // SP_DECL_INIT_RE: (qual )* type (*+ | ws) sp (= rhs)? ;
  uint32_t end = t.n - 1;
  while (end > 0 && is_ws(t.p[end - 1])) --end;
  // Find '=' if present (not '==')
  int32_t eq_pos = -1;
  for (uint32_t i = 0; i < end; ++i) {
    if (t.p[i] == '=') {
      if (i + 1 < end && t.p[i + 1] == '=') return false;
      eq_pos = static_cast<int32_t>(i);
      break;
    }
  }
  uint32_t decl_end = (eq_pos >= 0) ? static_cast<uint32_t>(eq_pos) : end;
  while (decl_end > 0 && is_ws(t.p[decl_end - 1])) --decl_end;
  // Must end with "sp"
  if (decl_end < 3 || t.p[decl_end - 2] != 's' || t.p[decl_end - 1] != 'p') return false;
  uint32_t sp_start = decl_end - 2;
  if (sp_start > 0 && is_word(t.p[sp_start - 1])) return false;

  // Verify prefix before sp_start is `(qual )* ident (ws* *+ ws* | ws+)`
  uint32_t p = sp_start;
  while (p > 0 && is_ws(t.p[p - 1])) --p;
  bool had_star = false;
  while (p > 0 && t.p[p - 1] == '*') { had_star = true; --p; }
  while (p > 0 && is_ws(t.p[p - 1])) --p;
  if (!had_star && p == sp_start) return false;
  uint32_t type_end = p;
  uint32_t type_start = type_end;
  while (type_start > 0 && is_word(t.p[type_start - 1])) --type_start;
  if (type_start == type_end || !is_ident_start(t.p[type_start])) return false;
  uint32_t q = 0;
  while (q < type_start) {
    uint32_t qs = q;
    while (q < type_start && is_word(t.p[q])) ++q;
    if (q == qs || !is_decl_qual_kw({t.p + qs, q - qs})) return false;
    if (q >= type_start || !is_ws(t.p[q])) return false;
    while (q < type_start && is_ws(t.p[q])) ++q;
  }

  if (eq_pos >= 0) {
    Str rhs = {t.p + eq_pos + 1, end - static_cast<uint32_t>(eq_pos + 1)};
    if (rhs.n == 0 || str_find_char(rhs, ';') >= 0) return false;
    return !str_contains_word(rhs, "sp");
  }
  return true;
}

static bool is_ssa_slot_var(Str s) {
  if (s.n < 8 || !str_starts(s, "local_")) return false;
  if (s.p[6] != 'm' && s.p[6] != 'p') return false;
  for (uint32_t i = 7; i < s.n; ++i) {
    if (!is_hex(s.p[i])) return false;
  }
  return true;
}

static bool is_ssa_reg_var(Str s) {
  if (s.n < 8 || !str_starts(s, "local_")) return false;
  return is_callee_saved_reg({s.p + 6, s.n - 6});
}

static bool match_ssa_callee_save(Str clean, Str* out_slot, Str* out_reg) {
  Str t = str_trim(clean);
  if (t.n < 18 || t.p[t.n - 1] != ';') return false;
  uint32_t p = 0;
  while (p < t.n && is_word(t.p[p])) ++p;
  Str lhs = {t.p, p};
  if (!is_ssa_slot_var(lhs)) return false;
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p >= t.n || t.p[p] != '=' || (p + 1 < t.n && t.p[p + 1] == '=')) return false;
  ++p;
  while (p < t.n && is_ws(t.p[p])) ++p;
  uint32_t rs = p;
  while (p < t.n && is_word(t.p[p])) ++p;
  Str rhs = {t.p + rs, p - rs};
  if (!is_ssa_reg_var(rhs)) return false;
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p != t.n - 1 || t.p[p] != ';') return false;
  *out_slot = lhs;
  *out_reg = rhs;
  return true;
}

static bool match_ssa_callee_restore(Str clean, Str* out_reg, Str* out_slot) {
  Str t = str_trim(clean);
  if (t.n < 18 || t.p[t.n - 1] != ';') return false;
  uint32_t p = 0;
  while (p < t.n && is_word(t.p[p])) ++p;
  Str lhs = {t.p, p};
  if (!is_ssa_reg_var(lhs)) return false;
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p >= t.n || t.p[p] != '=' || (p + 1 < t.n && t.p[p + 1] == '=')) return false;
  ++p;
  while (p < t.n && is_ws(t.p[p])) ++p;
  uint32_t rs = p;
  while (p < t.n && is_word(t.p[p])) ++p;
  Str rhs = {t.p + rs, p - rs};
  if (!is_ssa_slot_var(rhs)) return false;
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p != t.n - 1 || t.p[p] != ';') return false;
  *out_reg = lhs;
  *out_slot = rhs;
  return true;
}

static bool match_return_stmt(Str trimmed) {
  // /^\s*return(?:\s+[^;]+)?;\s*$/
  if (trimmed.n < 7 || !str_starts(trimmed, "return") || trimmed.p[trimmed.n - 1] != ';') return false;
  if (trimmed.n == 7) return true;
  if (!is_ws(trimmed.p[6])) return false;
  uint32_t p = 6;
  while (p < trimmed.n - 1 && is_ws(trimmed.p[p])) ++p;
  if (p >= trimmed.n - 1) return false;
  for (uint32_t i = p; i < trimmed.n - 1; ++i) {
    if (trimmed.p[i] == ';') return false;
  }
  return true;
}

static bool is_early_return_restore(const Str* sanitized, uint32_t len, uint32_t restore_idx) {
  bool seen_return = false;
  for (uint32_t k = restore_idx + 1; k < len; ++k) {
    Str trimmed = str_trim(sanitized[k]);
    if (trimmed.n == 0) continue;
    if (str_eq_c(trimmed, "}")) return seen_return;
    if (seen_return) return false;
    if (match_return_stmt(trimmed)) {
      seen_return = true;
      continue;
    }
    Str reg, num;
    char sign;
    if (match_callee_restore(trimmed, &reg, &sign, &num) && is_callee_saved_reg(reg)) continue;
    Str sreg, sslot;
    if (match_ssa_callee_restore(trimmed, &sreg, &sslot)) continue;
    return false;
  }
  return seen_return;
}

static bool ends_with_addr_prefix(Str prefix) {
  // /&\s*(?:\(\s*)*$/
  uint32_t p = prefix.n;
  while (p > 0) {
    while (p > 0 && is_ws(prefix.p[p - 1])) --p;
    if (p > 0 && prefix.p[p - 1] == '(') { --p; continue; }
    break;
  }
  return p > 0 && prefix.p[p - 1] == '&' && (p == 1 || prefix.p[p - 2] != '&');
}

static bool match_type_block_head(Str s) {
  Str t = str_trim_start(s);
  auto check = [&](const char* kw, uint32_t kn) {
    return t.n >= kn && str_eq({t.p, kn}, kw, kn) && (t.n == kn || !is_word(t.p[kn]));
  };
  return check("typedef", 7) || check("struct", 6) || check("union", 5) || check("enum", 4);
}

static bool has_word_exact(Str clean, Str var_name, bool* out_addr_taken) {
  bool found = false;
  uint32_t pos = 0;
  while (pos + var_name.n <= clean.n) {
    int32_t idx = str_find(clean, var_name.p, var_name.n, pos);
    if (idx < 0) break;
    uint32_t u = static_cast<uint32_t>(idx);
    bool left_ok = (u == 0) || !is_word(clean.p[u - 1]);
    bool right_ok = (u + var_name.n == clean.n) || !is_word(clean.p[u + var_name.n]);
    if (left_ok && right_ok) {
      found = true;
      if (out_addr_taken) {
        uint32_t b = u;
        while (b > 0 && (is_ws(clean.p[b - 1]) || clean.p[b - 1] == '(')) --b;
        if (b > 0 && clean.p[b - 1] == '&' && (b == 1 || clean.p[b - 2] != '&')) *out_addr_taken = true;
      }
    }
    pos = u + 1;
  }
  return found;
}

static bool run_fold_callee_saved_stack_spills(
    WorkLine*& lines,
    uint32_t& len,
    bool uses_line_objects,
    OutBuf& out_buf,
    HexCleanViewStats* stats) {
  if (len == 0) return true;
  bool has_sp = false, has_local = false;
  for (uint32_t i = 0; i < len; ++i) {
    Str t = wl_str(lines[i]);
    if (!has_sp && str_find_c(t, "sp") >= 0) has_sp = true;
    if (!has_local && str_find_c(t, "local_") >= 0) has_local = true;
    if (has_sp && has_local) break;
  }
  if (!has_sp && !has_local) return true;

  Str* sanitized = salloc<Str>(len);
  int32_t* line_depth = salloc<int32_t>(len);
  int32_t* line_func_ob = salloc<int32_t>(len);
  uint8_t* line_after_bc = salloc<uint8_t>(len);
  if (!sanitized || !line_depth || !line_func_ob || !line_after_bc) return false;
  if (!sanitize_lines_for_analysis(lines, len, sanitized)) return false;

  int32_t depth = 0;
  bool in_type_block = false;
  int32_t cur_func_ob = -1;
  uint8_t prev_bc = 0;

  uint32_t func_count = 0;
  int32_t* func_obs = salloc<int32_t>(len);
  if (!func_obs) return false;

  for (uint32_t i = 0; i < len; ++i) {
    Str s = sanitized[i];
    line_depth[i] = depth;
    line_func_ob[i] = cur_func_ob;
    line_after_bc[i] = prev_bc;

    if (depth == 0 && match_type_block_head(s)) in_type_block = true;

    for (uint32_t c = 0; c < s.n; ++c) {
      if (s.p[c] == '{') {
        if (depth == 0 && !in_type_block) {
          cur_func_ob = static_cast<int32_t>(i);
        }
        ++depth;
      } else if (s.p[c] == '}') {
        if (depth > 0) --depth;
        if (depth == 0) {
          in_type_block = false;
          cur_func_ob = -1;
        }
      }
    }

    if (depth == 0 && in_type_block && str_find_char(s, ';') >= 0) {
      in_type_block = false;
    }

    Str trimmed = str_trim(s);
    if (trimmed.n > 0) {
      prev_bc = match_braceless_ctrl(trimmed) ? 1u : 0u;
    }
  }

  // Build unique list of funcOpenBraces in order of first appearance
  for (uint32_t i = 0; i < len; ++i) {
    int32_t ob = line_func_ob[i];
    if (ob == -1) continue;
    bool seen = false;
    for (uint32_t f = 0; f < func_count; ++f) {
      if (func_obs[f] == ob) { seen = true; break; }
    }
    if (!seen) func_obs[func_count++] = ob;
  }

  uint8_t* fold_flags = salloc<uint8_t>(len);
  uint8_t* elide_decl_flags = salloc<uint8_t>(len);
  uint32_t* func_fold_counts = salloc<uint32_t>(func_count + 1);
  int32_t* func_first_fold = salloc<int32_t>(func_count + 1);
  if (!fold_flags || !elide_decl_flags || !func_fold_counts || !func_first_fold) return false;
  mem_zero(fold_flags, len);
  mem_zero(elide_decl_flags, len);
  for (uint32_t f = 0; f < func_count; ++f) {
    func_fold_counts[f] = 0;
    func_first_fold[f] = -1;
  }

  auto record_fold = [&](uint32_t fidx, uint32_t line_idx) {
    if (!fold_flags[line_idx]) {
      fold_flags[line_idx] = 1;
      func_fold_counts[fidx]++;
      if (func_first_fold[fidx] == -1 || static_cast<int32_t>(line_idx) < func_first_fold[fidx]) {
        func_first_fold[fidx] = static_cast<int32_t>(line_idx);
      }
    }
  };

  // Sub-pass 3A: Non-SSA sp spills
  if (has_sp) {
    struct SlotOp {
      int64_t offset;
      uint32_t index;
      Str reg;
      uint8_t kind;  // 0=save, 1=restore
    };
    const uint32_t ext_cap = len * 4u + 16u;
    SlotOp* ops = salloc<SlotOp>(len);
    int64_t* ext_offs = salloc<int64_t>(ext_cap);
    uint32_t* sp_writes = salloc<uint32_t>(len);
    if (!ops || !ext_offs || !sp_writes) return false;

    for (uint32_t f = 0; f < func_count; ++f) {
      int32_t ob = func_obs[f];
      uint32_t func_end_idx = static_cast<uint32_t>(ob);
      uint32_t op_count = 0;
      uint32_t ext_count = 0;
      uint32_t sp_wcount = 0;
      bool sp_escaped = false;

      for (uint32_t i = 0; i < len; ++i) {
        if (line_func_ob[i] != ob) continue;
        func_end_idx = i;
        Str clean = sanitized[i];
        if (str_find_c(clean, "sp") < 0) continue;
        if (str_trim(clean).n == 0) continue;

        if (line_writes_reg(clean, {"sp", 2})) {
          sp_writes[sp_wcount++] = i;
        }

        char sign;
        Str num, reg;
        int64_t off;
        if (match_callee_save(clean, &sign, &num, &reg)) {
          if (parse_stack_offset(sign, num, &off)) {
            if (str_eq_c(reg, "sp")) sp_escaped = true;
            else if (is_callee_saved_reg(reg)) ops[op_count++] = {off, i, reg, 0};
            else if (ext_count < ext_cap) ext_offs[ext_count++] = off;
            else sp_escaped = true;
            continue;
          }
        }
        if (match_callee_restore(clean, &reg, &sign, &num)) {
          if (parse_stack_offset(sign, num, &off)) {
            if (str_eq_c(reg, "sp")) sp_escaped = true;
            else if (is_callee_saved_reg(reg)) ops[op_count++] = {off, i, reg, 1};
            else if (ext_count < ext_cap) ext_offs[ext_count++] = off;
            else sp_escaped = true;
            continue;
          }
        }

        if (!str_contains_word(clean, "sp")) continue;
        if (is_recognized_sp_adj_or_decl(clean)) continue;

        // Scan all STACK_SLOT_REF_RE matches directly without truncation
        uint32_t last_pos = 0;
        uint32_t p = 0;
        while (p < clean.n) {
          if (clean.p[p] == '*') {
            uint32_t mend = 0;
            char msign;
            Str mnum;
            if (parse_stack_deref(clean, p, true, &mend, &msign, &mnum)) {
              if (ends_with_addr_prefix({clean.p, p})) sp_escaped = true;
              int64_t moff = 0;
              if (parse_stack_offset(msign, mnum, &moff)) {
                if (ext_count < ext_cap) ext_offs[ext_count++] = moff;
                else sp_escaped = true;
              } else {
                sp_escaped = true;
              }
              if (str_contains_word({clean.p + last_pos, p - last_pos}, "sp")) sp_escaped = true;
              last_pos = mend;
              p = mend;
              continue;
            }
          }
          ++p;
        }
        if (str_contains_word({clean.p + last_pos, clean.n - last_pos}, "sp")) {
          sp_escaped = true;
        }
      }

      if (!sp_escaped && op_count > 0) {
        // Process each unique offset
        for (uint32_t o = 0; o < op_count; ++o) {
          int64_t off = ops[o].offset;
          bool already = false;
          for (uint32_t prev = 0; prev < o; ++prev) {
            if (ops[prev].offset == off) { already = true; break; }
          }
          if (already) continue;

          // Overlap check
          bool overlap = false;
          for (uint32_t j = 0; j < ext_count; ++j) {
            if (ext_offs[j] >= off - 15 && ext_offs[j] <= off + 7) { overlap = true; break; }
          }
          if (!overlap) {
            for (uint32_t j = 0; j < op_count; ++j) {
              if (ops[j].offset != off && ops[j].offset >= off - 7 && ops[j].offset <= off + 7) {
                overlap = true;
                break;
              }
            }
          }
          if (overlap) continue;

          Str reg = ops[o].reg;
          bool single_reg = true;
          uint32_t save_count = 0, restore_count = 0;
          uint32_t save_idx = 0, first_restore = 0, last_restore = 0;
          for (uint32_t j = 0; j < op_count; ++j) {
            if (ops[j].offset != off) continue;
            if (!str_eq_str(ops[j].reg, reg)) { single_reg = false; break; }
            if (ops[j].kind == 0) {
              save_idx = ops[j].index;
              ++save_count;
            } else {
              if (restore_count == 0) first_restore = ops[j].index;
              last_restore = ops[j].index;
              ++restore_count;
            }
          }
          if (!single_reg || !is_callee_saved_reg(reg) || save_count != 1) continue;
          if (line_depth[save_idx] != 1 || line_func_ob[save_idx] != ob || line_after_bc[save_idx]) continue;

          bool written_before = false;
          for (uint32_t j = static_cast<uint32_t>(ob) + 1; j < save_idx; ++j) {
            if (line_func_ob[j] != ob) continue;
            Str sj = str_trim(sanitized[j]);
            if ((sj.n > 0 && sj.p[sj.n - 1] == ':' && match_apple_label_line(sj)) ||
                line_writes_reg(sanitized[j], reg)) {
              written_before = true;
              break;
            }
          }
          if (written_before) continue;

          if (restore_count > 0) {
            if (save_idx >= first_restore) continue;
            bool sp_mut = false;
            for (uint32_t j = 0; j < sp_wcount; ++j) {
              if (sp_writes[j] > save_idx && sp_writes[j] < last_restore) { sp_mut = true; break; }
            }
            if (sp_mut) continue;

            bool all_sound = true;
            for (uint32_t j = 0; j < op_count; ++j) {
              if (ops[j].offset != off || ops[j].kind != 1) continue;
              uint32_t ridx = ops[j].index;
              bool is_top = (line_depth[ridx] == 1 && line_func_ob[ridx] == ob && !line_after_bc[ridx]);
              bool is_early = (!is_top && line_depth[ridx] >= 2 && line_func_ob[ridx] == ob &&
                               !line_after_bc[ridx] && is_early_return_restore(sanitized, len, ridx));
              if (!is_top && !is_early) { all_sound = false; break; }
              for (uint32_t k = ridx + 1; k <= func_end_idx; ++k) {
                if (line_func_ob[k] != ob) continue;
                if (line_reads_reg(sanitized[k], reg)) { all_sound = false; break; }
                if (is_top && str_contains_word(sanitized[k], "goto")) {
                  Str sk = sanitized[k];
                  uint32_t search_pos = 0;
                  while (search_pos < sk.n && all_sound) {
                    int32_t gp = str_find_c(sk, "goto", search_pos);
                    if (gp < 0) break;
                    uint32_t ugp = static_cast<uint32_t>(gp);
                    search_pos = ugp + 4;
                    if ((ugp > 0 && is_word(sk.p[ugp - 1])) ||
                        search_pos == sk.n || !is_ws(sk.p[search_pos])) continue;
                    uint32_t p = search_pos;
                    while (p < sk.n && is_ws(sk.p[p])) ++p;
                    if (p == sk.n || !is_ident_start(sk.p[p])) continue;
                    const uint32_t ls = p++;
                    while (p < sk.n && is_word(sk.p[p])) ++p;
                    const Str target{sk.p + ls, p - ls};
                    while (p < sk.n && is_ws(sk.p[p])) ++p;
                    if (p == sk.n || sk.p[p] != ';') continue;
                    for (uint32_t lj = static_cast<uint32_t>(ob) + 1; lj < ridx; ++lj) {
                      if (line_func_ob[lj] != ob) continue;
                      const Str lt = str_trim(sanitized[lj]);
                      if (lt.n <= target.n || !str_eq_str({lt.p, target.n}, target)) continue;
                      uint32_t cp = target.n;
                      while (cp < lt.n && is_ws(lt.p[cp])) ++cp;
                      // Allow a statement after the colon, but not a scoped name.
                      if (cp < lt.n && lt.p[cp] == ':' && (cp + 1 == lt.n || lt.p[cp + 1] != ':')) {
                        all_sound = false;
                        break;
                      }
                    }
                  }
                  if (!all_sound) break;
                }
              }
              if (!all_sound) break;
            }
            if (!all_sound) continue;

            for (uint32_t j = 0; j < op_count; ++j) {
              if (ops[j].offset == off) record_fold(f, ops[j].index);
            }
          } else if (is_prologue_only_callee_saved_reg(reg)) {
            bool sp_mut_after = false;
            for (uint32_t j = 0; j < sp_wcount; ++j) {
              if (sp_writes[j] > save_idx) { sp_mut_after = true; break; }
            }
            if (sp_mut_after) continue;
            record_fold(f, save_idx);
          }
        }
      }
    }
  }

  // Sub-pass 3B: SSA callee-saved spill folding
  if (has_local) {
    struct SsaCand {
      uint32_t save_idx;
      uint32_t func_idx;
      Str slot_var;
      Str reg_var;
    };
    SsaCand* cands = salloc<SsaCand>(len);
    uint8_t* matched_restores = salloc<uint8_t>(len);
    if (!cands || !matched_restores) return false;
    uint32_t cand_count = 0;

    for (uint32_t f = 0; f < func_count; ++f) {
      int32_t ob = func_obs[f];
      for (uint32_t i = static_cast<uint32_t>(ob) + 1; i < len; ++i) {
        if (line_func_ob[i] != ob || line_depth[i] == 0) break;
        if (line_depth[i] != 1 || line_after_bc[i]) break;
        Str clean = sanitized[i];
        if (str_trim(clean).n == 0) continue;
        char dummy_s;
        Str dummy_n, dummy_r;
        if (str_find_c(clean, "sp") >= 0 &&
            (is_recognized_sp_adj_or_decl(clean) || match_callee_save(clean, &dummy_s, &dummy_n, &dummy_r))) {
          continue;
        }
        if (str_find_c(clean, "local_") >= 0) {
          Str sv, rv;
          if (match_ssa_callee_save(clean, &sv, &rv)) {
            cands[cand_count++] = {i, f, sv, rv};
            continue;
          }
        }
        bool is_decl_obj = uses_line_objects && lines[i].kind == HEX_CV_KIND_DECL;
        if (is_decl_obj || match_local_decl(clean, true, nullptr)) continue;
        break;
      }
    }

    for (uint32_t c = 0; c < cand_count; ++c) {
      uint32_t save_idx = cands[c].save_idx;
      uint32_t f = cands[c].func_idx;
      int32_t ob = func_obs[f];
      Str slot_var = cands[c].slot_var;
      Str reg_var = cands[c].reg_var;

      mem_zero(matched_restores, len);
      for (uint32_t r = save_idx + 1; r < len; ++r) {
        if (line_func_ob[r] != ob || line_after_bc[r]) continue;
        Str clean = sanitized[r];
        if (str_find(clean, reg_var.p, reg_var.n) < 0 || str_find(clean, slot_var.p, slot_var.n) < 0) continue;
        Str rm_r, rm_s;
        if (!match_ssa_callee_restore(clean, &rm_r, &rm_s)) continue;
        if (!str_eq_str(rm_r, reg_var) || !str_eq_str(rm_s, slot_var)) continue;
        bool is_top = (line_depth[r] == 1);
        bool is_early = (!is_top && line_depth[r] >= 2 && is_early_return_restore(sanitized, len, r));
        if (is_top || is_early) matched_restores[r] = 1;
      }

      auto verify_ssa_var = [&](Str vname, int32_t* out_decl) -> bool {
        *out_decl = -1;
        uint32_t decl_count = 0;
        for (uint32_t k = 0; k < len; ++k) {
          Str clean = sanitized[k];
          bool addr_taken = false;
          if (!has_word_exact(clean, vname, &addr_taken)) continue;
          if (addr_taken) return false;
          if (k == save_idx || matched_restores[k]) continue;
          Str dn;
          if (match_local_decl(clean, false, &dn) && str_eq_str(dn, vname) &&
              line_depth[k] == 1 && line_func_ob[k] == ob && !line_after_bc[k]) {
            ++decl_count;
            *out_decl = static_cast<int32_t>(k);
            if (decl_count > 1) return false;
            continue;
          }
          return false;
        }
        return true;
      };

      int32_t slot_decl = -1, reg_decl = -1;
      if (!verify_ssa_var(slot_var, &slot_decl)) continue;
      if (!verify_ssa_var(reg_var, &reg_decl)) continue;

      record_fold(f, save_idx);
      for (uint32_t r = save_idx + 1; r < len; ++r) {
        if (matched_restores[r]) record_fold(f, r);
      }
      if (slot_decl != -1) elide_decl_flags[slot_decl] = 1;
      if (reg_decl != -1) elide_decl_flags[reg_decl] = 1;
    }
  }

  uint32_t total_folded = 0;
  uint32_t total_decl_elided = 0;
  uint32_t funcs_with_folds = 0;
  for (uint32_t i = 0; i < len; ++i) {
    if (fold_flags[i]) ++total_folded;
    if (elide_decl_flags[i]) ++total_decl_elided;
  }
  if (total_folded == 0) return true;
  for (uint32_t f = 0; f < func_count; ++f) {
    if (func_fold_counts[f] > 0) ++funcs_with_folds;
  }

  stats->callee_saved_spills_folded += total_folded;
  stats->dead_decls_elided += total_decl_elided;

  // Build filtered output + track open brace positions
  uint32_t max_line_len = 1;
  for (uint32_t i = 0; i < len; ++i) {
    if (lines[i].len > max_line_len) max_line_len = lines[i].len;
  }
  WorkLine* out = salloc<WorkLine>(len + funcs_with_folds);
  int32_t* ob_out_idx = salloc<int32_t>(func_count + 1);
  char* tmp_strip = salloc<char>(max_line_len);
  if (!out || !ob_out_idx || !tmp_strip) return false;
  for (uint32_t f = 0; f < func_count; ++f) ob_out_idx[f] = -1;

  uint32_t olen = 0;
  for (uint32_t i = 0; i < len; ++i) {
    if (fold_flags[i] || elide_decl_flags[i]) continue;
    for (uint32_t f = 0; f < func_count; ++f) {
      if (func_obs[f] == static_cast<int32_t>(i) && func_fold_counts[f] > 0) {
        ob_out_idx[f] = static_cast<int32_t>(olen);
      }
    }
    out[olen++] = lines[i];
  }

  // Insert one summary comment per function in descending order of func_obs[f]
  // Since func_obs is already in ascending order (first appearance), iterate backwards!
  for (int32_t f = static_cast<int32_t>(func_count) - 1; f >= 0; --f) {
    uint32_t fc = func_fold_counts[f];
    if (fc == 0) continue;
    const WorkLine& first_folded = lines[func_first_fold[f]];

    uint32_t m = out_buf.mark();
    int16_t ind = 1;
    if (uses_line_objects) {
      ind = (first_folded.flags & WL_HAS_INDENT) ? first_folded.indent : 1;
    } else {
      uint32_t ws = 0;
      while (ws < first_folded.len && is_ws(first_folded.ptr[ws])) ++ws;
      if (ws > 0) out_buf.push_str(first_folded.ptr, ws);
      else out_buf.push_str("  ", 2);
    }
    out_buf.push_c("/* [Clean View: folded ");
    out_buf.push_u32(fc);
    out_buf.push_c(" callee-saved prologue/epilogue spill ops] */");
    if (out_buf.oom) return false;

    WorkLine summary;
    summary.ptr = out_buf.base + m;
    summary.len = out_buf.len - m;
    summary.orig_idx = -1;
    summary.indent = ind;
    summary.kind = HEX_CV_KIND_COMMENT;
    summary.flags = WL_HAS_INDENT | WL_SYNTHETIC | WL_ORIG_IDX_NEG1;

    uint32_t insert_idx = 0;
    if (ob_out_idx[f] != -1) {
      uint32_t idx = static_cast<uint32_t>(ob_out_idx[f]) + 1;
      while (idx < olen) {
        Str text = wl_str(out[idx]);
        Str trimmed = str_trim(text);
        bool is_decl_obj = uses_line_objects && out[idx].kind == HEX_CV_KIND_DECL;
        if (trimmed.n == 0 || is_decl_obj) {
          ++idx;
          continue;
        }
        uint32_t sp = 0;
        Str stripped = strip_comments_preserving_strings(text, tmp_strip, &sp, max_line_len);
        if (match_local_decl(stripped, true, nullptr)) {
          ++idx;
          continue;
        }
        break;
      }
      insert_idx = idx;
    }

    for (uint32_t k = olen; k > insert_idx; --k) out[k] = out[k - 1];
    out[insert_idx] = summary;
    ++olen;
  }

  lines = out;
  len = olen;
  return preserve_label_before_closing_brace(lines, len, uses_line_objects, out_buf);
}

// ============================================================================
// Pass 4: Apple ObjC / Swift / ARC / 4-ABI Demangle Pass
// ============================================================================

static bool scan_line_code_state(
    Str str,
    bool init_block,
    uint8_t* mask_out,
    OutBuf* code_buf,
    Str* code_only_out,
    bool* next_block_out, bool* open_quote = nullptr) {
  uint32_t m = code_buf ? code_buf->mark() : 0;
  bool in_block = init_block;
  char in_quote = 0;
  for (uint32_t i = 0; i < str.n; ++i) {
    if (mask_out) mask_out[i] = 0;
    char ch = str.p[i];
    if (in_block) {
      if (ch == '*' && i + 1 < str.n && str.p[i + 1] == '/') {
        in_block = false;
        if (code_buf) code_buf->push_char(' ');
        ++i;
        if (mask_out && i < str.n) mask_out[i] = 0;
      }
      continue;
    }
    if (in_quote) {
      if (code_buf) code_buf->push_char(ch);
      if (ch == '\\' && i + 1 < str.n) {
        ++i;
        if (mask_out) mask_out[i] = 0;
        if (code_buf) code_buf->push_char(str.p[i]);
      } else if (ch == in_quote) {
        in_quote = 0;
      }
      continue;
    }
    if (ch == '"' || ch == '\'') {
      in_quote = ch;
      if (code_buf) code_buf->push_char(ch);
      continue;
    }
    if (ch == '/' && i + 1 < str.n && str.p[i + 1] == '/') {
      for (uint32_t j = i; mask_out && j < str.n; ++j) mask_out[j] = 0;
      break;
    }
    if (ch == '/' && i + 1 < str.n && str.p[i + 1] == '*') {
      in_block = true;
      if (code_buf) code_buf->push_char(' ');
      ++i;
      if (mask_out && i < str.n) mask_out[i] = 0;
      continue;
    }
    if (mask_out) mask_out[i] = 1;
    if (code_buf) code_buf->push_char(ch);
  }
  if (code_buf && code_buf->oom) return false;
  if (code_only_out && code_buf) *code_only_out = code_buf->slice_from(m);
  if (next_block_out) *next_block_out = in_block;
  if (open_quote) *open_quote = in_quote != 0;
  return true;
}

static bool has_arc_arg_side_effects(Str arg) {
  Str s = str_trim(arg);
  if (s.n == 0) return false;
  if (str_find_c(s, "++") >= 0 || str_find_c(s, "--") >= 0) return true;
  if (has_indirect_call_in_expr(s)) return true;
  // Call check: /[A-Za-z_][\w:.$]*\s*\(/
  for (uint32_t i = 0; i < s.n; ++i) {
    if (is_ident_start(s.p[i])) {
      uint32_t j = i + 1;
      while (j < s.n && (is_word(s.p[j]) || s.p[j] == ':' || s.p[j] == '.' || s.p[j] == '$')) ++j;
      uint32_t k = j;
      while (k < s.n && is_ws(s.p[k])) ++k;
      if (k < s.n && s.p[k] == '(') return true;
      i = j - 1;
    }
  }
  // Assign check: /(?:(?<![=!<>])=(?!=)|(?:[+\-*/%&|^]|<<|>>)=)/
  for (uint32_t i = 0; i < s.n; ++i) {
    if (s.p[i] != '=') continue;
    const char prev = (i > 0) ? s.p[i - 1] : '\0';
    if (prev == '+' || prev == '-' || prev == '*' || prev == '/' ||
        prev == '%' || prev == '&' || prev == '|' || prev == '^') return true;
    if ((prev == '<' || prev == '>') && i >= 2 && s.p[i - 2] == prev) return true;
    const bool next_eq = (i + 1 < s.n && s.p[i + 1] == '=');
    if (!next_eq && prev != '=' && prev != '!' && prev != '<' && prev != '>') return true;
  }
  return false;
}

static bool match_arc_drop_stmt(Str code_only, Str* out_arg) {
  Str t = str_trim(code_only);
  if (t.n < 12 || t.p[t.n - 1] != ';') return false;
  uint32_t p = 0;
  if (t.p[p] == '_') ++p;
  uint32_t ns = p;
  while (p < t.n && is_word(t.p[p])) ++p;
  Str fn = {t.p + ns, p - ns};
  if (!str_eq_c(fn, "objc_release") && !str_eq_c(fn, "objc_destroyWeak") &&
      !str_eq_c(fn, "swift_release") && !str_eq_c(fn, "swift_bridgeObjectRelease") &&
      !str_eq_c(fn, "swift_unknownObjectRelease") && !str_eq_c(fn, "swift_errorRelease")) {
    return false;
  }
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p >= t.n || t.p[p] != '(') return false;
  // Match balanced parentheses so `objc_release(a) + (b);` cannot match the outer `)`.
  int32_t depth = 0;
  char in_q = 0;
  int32_t close_idx = -1;
  for (uint32_t ci = p; ci < t.n; ++ci) {
    char ch = t.p[ci];
    if (in_q) {
      if (ch == '\\' && ci + 1 < t.n) ++ci;
      else if (ch == in_q) in_q = 0;
      continue;
    }
    if (ch == '"' || ch == '\'') { in_q = ch; continue; }
    if (ch == '(') ++depth;
    else if (ch == ')') {
      --depth;
      if (depth == 0) { close_idx = static_cast<int32_t>(ci); break; }
    }
  }
  if (close_idx < 0) return false;
  uint32_t end = t.n - 1;
  while (end > static_cast<uint32_t>(close_idx + 1) && is_ws(t.p[end - 1])) --end;
  if (end != static_cast<uint32_t>(close_idx + 1)) return false;
  uint32_t arg_start = p + 1;
  Str arg = {t.p + arg_start, static_cast<uint32_t>(close_idx) - arg_start};
  if (str_find_char(arg, ';') >= 0) return false;
  *out_arg = arg;
  return true;
}

static bool match_arc_store_null(Str code_only, Str* out_arg) {
  Str t = str_trim(code_only);
  if (t.n < 20 || t.p[t.n - 1] != ';') return false;
  uint32_t p = 0;
  if (t.p[p] == '_') ++p;
  if (!str_starts({t.p + p, t.n - p}, "objc_storeStrong")) return false;
  p += 16;
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p >= t.n || t.p[p] != '(') return false;
  ++p;
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p >= t.n || t.p[p] != '&') return false;
  ++p;
  uint32_t as = p;
  int32_t comma = str_find_char(t, ',', p);
  if (comma < 0 || static_cast<uint32_t>(comma) == as) return false;
  Str arg = {t.p + as, static_cast<uint32_t>(comma) - as};
  p = static_cast<uint32_t>(comma) + 1;
  while (p < t.n && is_ws(t.p[p])) ++p;
  uint32_t vs = p;
  while (p < t.n && is_word(t.p[p])) ++p;
  Str val = {t.p + vs, p - vs};
  if (!str_eq_c(val, "0") && !str_eq_c(val, "0LL") && !str_eq_c(val, "0ULL") &&
      !str_eq_c(val, "NULL") && !str_eq_c(val, "nil")) {
    return false;
  }
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p >= t.n || t.p[p] != ')') return false;
  ++p;
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p != t.n - 1 || t.p[p] != ';') return false;
  *out_arg = arg;
  return true;
}

static bool is_arc_passthrough_fn(Str fn) {
  if (fn.n > 0 && fn.p[0] == '_') fn = {fn.p + 1, fn.n - 1};
  static constexpr const char* kFns[] = {
    "objc_retain",
    "objc_retainAutoreleasedReturnValue",
    "objc_claimAutoreleasedReturnValue",
    "objc_autoreleaseReturnValue",
    "objc_retainAutoreleaseReturnValue",
    "objc_retainAutorelease",
    "objc_unsafeClaimAutoreleasedReturnValue",
    "swift_retain",
    "swift_bridgeObjectRetain",
    "swift_unknownObjectRetain",
  };
  for (uint32_t i = 0; i < sizeof(kFns) / sizeof(kFns[0]); ++i) {
    if (str_eq_c(fn, kFns[i])) return true;
  }
  return false;
}

static int32_t find_matching_paren(Str s, uint32_t open_idx) {
  int32_t depth = 0;
  char in_quote = 0;
  for (uint32_t i = open_idx; i < s.n; ++i) {
    char ch = s.p[i];
    if (in_quote) {
      if (ch == '\\' && i + 1 < s.n) ++i;
      else if (ch == in_quote) in_quote = 0;
      continue;
    }
    if (ch == '"' || ch == '\'') { in_quote = ch; continue; }
    if (ch == '/' && i + 1 < s.n && s.p[i + 1] == '/') break;
    if (ch == '/' && i + 1 < s.n && s.p[i + 1] == '*') {
      int32_t end = str_find_c(s, "*/", i + 2);
      if (end < 0) break;
      i = static_cast<uint32_t>(end) + 1;
      continue;
    }
    if (ch == '(') ++depth;
    else if (ch == ')') {
      --depth;
      if (depth == 0) return static_cast<int32_t>(i);
    }
  }
  return -1;
}

static uint32_t split_top_level_args(Str arg_str, Str* out_args, uint32_t max_args, OutBuf& tmp_buf, bool native_holes = false) {
  uint32_t count = 0;
  uint32_t cur_mark = tmp_buf.mark();
  int32_t dp = 0, db = 0, dc = 0;
  char in_quote = 0;
  for (uint32_t i = 0; i < arg_str.n; ++i) {
    char ch = arg_str.p[i];
    if (in_quote) {
      tmp_buf.push_char(ch);
      if (ch == '\\' && i + 1 < arg_str.n) tmp_buf.push_char(arg_str.p[++i]);
      else if (ch == in_quote) in_quote = 0;
      continue;
    }
    if (ch == '"' || ch == '\'') { in_quote = ch; tmp_buf.push_char(ch); continue; }
    if (ch == '/' && i + 1 < arg_str.n && arg_str.p[i + 1] == '/') break;
    if (ch == '/' && i + 1 < arg_str.n && arg_str.p[i + 1] == '*') {
      int32_t end = str_find_c(arg_str, "*/", i + 2);
      if (end < 0) break;
      // An inner send owns its diagnostics. Let its own pass read them.
      if (native_holes && dp > 0) tmp_buf.push_str(arg_str.p + i, static_cast<uint32_t>(end) + 2u - i);
      else tmp_buf.push_char(' ');
      i = static_cast<uint32_t>(end) + 1;
      continue;
    }
    if (ch == '(') ++dp;
    else if (ch == ')') { if (dp > 0) --dp; }
    else if (ch == '[') ++db;
    else if (ch == ']') { if (db > 0) --db; }
    else if (ch == '{') ++dc;
    else if (ch == '}') { if (dc > 0) --dc; }
    else if (ch == ',' && dp == 0 && db == 0 && dc == 0) {
      if (count < max_args) out_args[count] = str_trim(tmp_buf.slice_from(cur_mark));
      ++count;
      cur_mark = tmp_buf.mark();
      continue;
    }
    tmp_buf.push_char(ch);
  }
  Str last = str_trim(tmp_buf.slice_from(cur_mark));
  if (last.n > 0) {
    if (count < max_args) out_args[count] = last;
    ++count;
  }
  return count;
}

static Str format_objc_bracket_call(Str receiver, Str selector, const Str* call_args, uint32_t call_argc, OutBuf& out) {
  uint32_t m = out.mark();
  uint32_t colon_count = 0;
  for (uint32_t i = 0; i < selector.n; ++i) {
    if (selector.p[i] == ':') ++colon_count;
  }
  out.push_char('[');
  out.push_s(receiver);
  out.push_char(' ');
  if (colon_count == 0) {
    out.push_s(selector);
    if (call_argc > 0) {
      out.push_c(" /* args: ");
      for (uint32_t i = 0; i < call_argc; ++i) {
        if (i > 0) out.push_str(", ", 2);
        out.push_s(call_args[i]);
      }
      out.push_c(" */");
    }
    out.push_char(']');
    return out.slice_from(m);
  }

  uint32_t seg_start = 0;
  uint32_t seg_idx = 0;
  for (uint32_t i = 0; i < selector.n; ++i) {
    if (selector.p[i] == ':') {
      if (seg_idx > 0) out.push_char(' ');
      out.push_str(selector.p + seg_start, i - seg_start);
      out.push_char(':');
      if (seg_idx < call_argc) out.push_s(call_args[seg_idx]);
      else out.push_str("nil", 3);
      ++seg_idx;
      seg_start = i + 1;
    }
  }
  if (call_argc > colon_count) {
    out.push_str(" , ", 3);
    for (uint32_t i = colon_count; i < call_argc; ++i) {
      if (i > colon_count) out.push_str(", ", 2);
      out.push_s(call_args[i]);
    }
  }
  out.push_char(']');
  return out.slice_from(m);
}

static Str rewrite_objc_stubs_in_line(Str line, HexCleanViewStats* stats, uint32_t depth, bool init_block, OutBuf& out, OutBuf& tmp, bool native_holes);
static Str rewrite_objc_direct_in_line(Str line, HexCleanViewStats* stats, uint32_t depth, bool init_block, OutBuf& out, OutBuf& tmp, bool native_holes);

static Str rewrite_nested_objc_arg(Str arg, HexCleanViewStats* stats, uint32_t depth, OutBuf& out, OutBuf& tmp, bool native_holes) {
  if (depth >= 8u) return arg;
  Str cur = rewrite_objc_stubs_in_line(arg, stats, depth, false, out, tmp, native_holes);
  cur = rewrite_objc_direct_in_line(cur, stats, depth, false, out, tmp, native_holes);
  return cur;
}

struct ObjcReplSpan {
  uint32_t start;
  uint32_t end;
  Str repl;
};

static Str rewrite_objc_stubs_in_line(Str line, HexCleanViewStats* stats, uint32_t depth, bool init_block, OutBuf& out, OutBuf& tmp, bool native_holes) {
  if (str_find_c(line, "objc_msgSend$") < 0) return line;
  uint8_t* mask = salloc<uint8_t>(line.n + 1);
  if (!mask) { out.oom = true; return line; }
  scan_line_code_state(line, init_block, mask, nullptr, nullptr, nullptr);

  ObjcReplSpan spans[32];
  uint32_t span_count = 0;
  uint32_t p = 0;
  while (p + 14 <= line.n) {
    int32_t idx = str_find_c(line, "objc_msgSend$", p);
    if (idx < 0) break;
    uint32_t start = static_cast<uint32_t>(idx);
    if (start > 0 && line.p[start - 1] == '_') --start;
    if (start > 0 && is_word(line.p[start - 1])) { p = static_cast<uint32_t>(idx) + 1; continue; }
    if (mask[start] != 1) { p = static_cast<uint32_t>(idx) + 1; continue; }

    uint32_t sel_start = static_cast<uint32_t>(idx) + 13;
    uint32_t sel_end = sel_start;
    while (sel_end < line.n && (is_word(line.p[sel_end]) || line.p[sel_end] == ':')) ++sel_end;
    if (sel_end == sel_start) { p = sel_start; continue; }
    uint32_t q = sel_end;
    while (q < line.n && is_ws(line.p[q])) ++q;
    if (q >= line.n || line.p[q] != '(') { p = sel_end; continue; }
    int32_t close_idx = find_matching_paren(line, q);
    if (close_idx < 0) break;

    Str inner = {line.p + q + 1, static_cast<uint32_t>(close_idx) - (q + 1)};
    Str args[32];
    uint32_t argc = split_top_level_args(inner, args, 32, tmp, native_holes);
    if (tmp.oom || argc > 32) { out.oom = true; return line; }
    if (argc >= 1) {
      if (span_count >= 32) { out.oom = true; return line; }
      Str rargs[32];
      for (uint32_t a = 0; a < argc; ++a) {
        rargs[a] = rewrite_nested_objc_arg(args[a], stats, depth + 1, tmp, tmp, native_holes);
        if (tmp.oom) { out.oom = true; return line; }
      }
      // REG-OBJC-STUB-HOLES (clean-view.test.mjs): X1 in
      // parse:(obj, __unknown_gp, x2) is the selector slot. Remove only
      // this extra placeholder. With incomplete arguments retain the
      // positions as unknowns, never synthesize a null Objective-C object.
      uint32_t first = 1;
      if (native_holes) {
        uint32_t arity = 0;
        for (uint32_t i = sel_start; i < sel_end; ++i) arity += line.p[i] == ':';
        if (arity >= 32u) { p = static_cast<uint32_t>(close_idx) + 1; continue; }
        if (argc == arity + 2u && str_eq_c(rargs[1], "__unknown_gp")) first = 2;
        for (uint32_t a = first; a < argc; ++a)
          if (str_eq_c(rargs[a], "__unknown_gp")) rargs[a] = {"?", 1};
        while (argc < arity + first) rargs[argc++] = {"?", 1};
      }
      uint32_t mark = tmp.mark();
      Str formatted = format_objc_bracket_call(rargs[0], {line.p + sel_start, sel_end - sel_start}, rargs + first, argc - first, tmp);
      if (native_holes) {
        // PR10228 (clean-view.test.mjs): c_printer emits three independent
        // flags in order. Recover the entire suffix, including SIMD alone.
        Str prefix = inner;
        if (str_ends(prefix, " /* unresolved stack arguments */")) prefix.n -= sizeof(" /* unresolved stack arguments */") - 1u;
        if (str_ends(prefix, " /* unresolved SIMD argument */")) prefix.n -= sizeof(" /* unresolved SIMD argument */") - 1u;
        if (str_ends(prefix, " /* unresolved X8 indirect result */")) prefix.n -= sizeof(" /* unresolved X8 indirect result */") - 1u;
        tmp.push_str(inner.p + prefix.n, inner.n - prefix.n);
        formatted = tmp.slice_from(mark);
      }
      if (tmp.oom) { out.oom = true; return line; }
      spans[span_count++] = {start, static_cast<uint32_t>(close_idx) + 1, formatted};
      stats->objc_stubs_rewritten++;
      p = static_cast<uint32_t>(close_idx) + 1;
      continue;
    }
    p = q + 1;
  }
  if (span_count == 0) return line;
  uint32_t m = out.mark();
  uint32_t last = 0;
  for (uint32_t s = 0; s < span_count; ++s) {
    out.push_str(line.p + last, spans[s].start - last);
    out.push_s(spans[s].repl);
    last = spans[s].end;
  }
  out.push_str(line.p + last, line.n - last);
  return out.slice_from(m);
}

static Str rewrite_objc_direct_in_line(Str line, HexCleanViewStats* stats, uint32_t depth, bool init_block, OutBuf& out, OutBuf& tmp, bool native_holes) {
  if (str_find_c(line, "objc_msgSend") < 0) return line;
  uint8_t* mask = salloc<uint8_t>(line.n + 1);
  if (!mask) { out.oom = true; return line; }
  scan_line_code_state(line, init_block, mask, nullptr, nullptr, nullptr);

  ObjcReplSpan spans[32];
  uint32_t span_count = 0;
  uint32_t p = 0;
  while (p + 12 <= line.n) {
    int32_t idx = str_find_c(line, "objc_msgSend", p);
    if (idx < 0) break;
    uint32_t start = static_cast<uint32_t>(idx);
    if (start > 0 && line.p[start - 1] == '_') --start;
    if (start > 0 && is_word(line.p[start - 1])) { p = static_cast<uint32_t>(idx) + 1; continue; }
    if (mask[start] != 1) { p = static_cast<uint32_t>(idx) + 1; continue; }

    uint32_t q = static_cast<uint32_t>(idx) + 12;
    if (q + 6 <= line.n && str_eq({line.p + q, 6}, "Super2", 6)) q += 6;
    while (q < line.n && is_ws(line.p[q])) ++q;
    if (q >= line.n || line.p[q] != '(') { p = static_cast<uint32_t>(idx) + 12; continue; }
    int32_t close_idx = find_matching_paren(line, q);
    if (close_idx < 0) break;

    Str inner = {line.p + q + 1, static_cast<uint32_t>(close_idx) - (q + 1)};
    Str args[32];
    uint32_t argc = split_top_level_args(inner, args, 32, tmp, native_holes);
    if (tmp.oom || argc > 32) { out.oom = true; return line; }
    if (argc >= 2) {
      Str s1 = args[1];
      if (s1.n >= 3 && s1.p[0] == '"' && s1.p[s1.n - 1] == '"') {
        uint32_t ss = (s1.p[1] == '@') ? 2u : 1u;
        uint32_t se = s1.n - 1;
        bool sel_ok = (se > ss);
        for (uint32_t k = ss; k < se; ++k) {
          if (!is_word(s1.p[k]) && s1.p[k] != ':') { sel_ok = false; break; }
        }
        if (sel_ok) {
          if (span_count >= 32) { out.oom = true; return line; }
          Str recv = rewrite_nested_objc_arg(args[0], stats, depth + 1, tmp, tmp, native_holes);
          if (tmp.oom) { out.oom = true; return line; }
          Str cargs[32];
          for (uint32_t a = 2; a < argc; ++a) {
            cargs[a - 2] = rewrite_nested_objc_arg(args[a], stats, depth + 1, tmp, tmp, native_holes);
            if (tmp.oom) { out.oom = true; return line; }
          }
          Str formatted = format_objc_bracket_call(recv, {s1.p + ss, se - ss}, cargs, argc - 2, tmp);
          if (tmp.oom) { out.oom = true; return line; }
          spans[span_count++] = {start, static_cast<uint32_t>(close_idx) + 1, formatted};
          stats->objc_direct_rewritten++;
          p = static_cast<uint32_t>(close_idx) + 1;
          continue;
        }
      }
    }
    p = q + 1;
  }
  if (span_count == 0) return line;
  uint32_t m = out.mark();
  uint32_t last = 0;
  for (uint32_t s = 0; s < span_count; ++s) {
    out.push_str(line.p + last, spans[s].start - last);
    out.push_s(spans[s].repl);
    last = spans[s].end;
  }
  out.push_str(line.p + last, line.n - last);
  return out.slice_from(m);
}

static Str fold_arc_passthrough_in_line(Str line, HexCleanViewStats* stats, bool init_block, OutBuf& out, OutBuf& tmp) {
  Str t = str_trim_start(line);
  if (str_starts(t, "extern") && (t.n == 6 || !is_word(t.p[6]))) return line;
  if (str_find_c(line, "objc_") < 0 && str_find_c(line, "swift_") < 0) return line;
  // REG-CLEAN-ARC-PROTOTYPE: `uint64 objc_retain (__HEX_ANY_ARGS);` is a
  // declaration; see apple-arc-swift-pass.js.
  if (str_find_c(line, "(__HEX_ANY_ARGS)") >= 0) return line;

  Str cur = line;
  bool changed = true;
  uint32_t guard = 0;
  while (changed && guard < 8u) {
    changed = false;
    ++guard;
    uint8_t* mask = salloc<uint8_t>(cur.n + 1);
    if (!mask) { out.oom = true; return cur; }
    scan_line_code_state(cur, init_block, mask, nullptr, nullptr, nullptr);

    for (uint32_t i = 0; i < cur.n; ++i) {
      if (mask[i] != 1) continue;
      if (!is_word(cur.p[i])) continue;
      if (i > 0 && is_word(cur.p[i - 1])) continue;
      uint32_t e = i;
      while (e < cur.n && is_word(cur.p[e])) ++e;
      Str fn = {cur.p + i, e - i};
      if (!is_arc_passthrough_fn(fn)) { i = e - 1; continue; }
      uint32_t q = e;
      while (q < cur.n && is_ws(cur.p[q])) ++q;
      if (q >= cur.n || cur.p[q] != '(') { i = e - 1; continue; }
      int32_t close_idx = find_matching_paren(cur, q);
      if (close_idx < 0) { i = e - 1; continue; }
      Str inner = str_trim({cur.p + q + 1, static_cast<uint32_t>(close_idx) - (q + 1)});
      Str args[8];
      tmp.len = 0;
      uint32_t argc = split_top_level_args(inner, args, 8, tmp);
      if (tmp.oom) { out.oom = true; return cur; }
      if (argc == 1) {
        Str inner_arg = str_trim(args[0]);
        uint32_t prev = i;
        while (prev && is_ws(cur.p[prev - 1])) --prev;
        const char prev_ch = prev ? cur.p[prev - 1] : '\0';
        char next_ch = '\0';
        for (uint32_t k = static_cast<uint32_t>(close_idx) + 1; k < cur.n; ++k) {
          if (!is_ws(cur.p[k])) { next_ch = cur.p[k]; break; }
        }
        bool already_wrapped = inner_arg.n >= 2 && inner_arg.p[0] == '('
            && find_matching_paren(inner_arg, 0) == static_cast<int32_t>(inner_arg.n - 1);
        auto char_in = [](char c, const char* set) -> bool {
          if (c == '\0') return false;
          for (const char* s = set; *s; ++s) if (*s == c) return true;
          return false;
        };
        // #10197 C5-002 (tests/decompiler/part3-c5.test.mjs): preserve
        // (a | b) != 0 and ((id)x)[1] when removing objc_retain. Casts
        // and unary expressions also need grouping before postfix operators.
        bool atomic = true;
        for (uint32_t k = 0; k < inner_arg.n; ++k) {
          if (!is_ident_dollar(inner_arg.p[k])) { atomic = false; break; }
        }
        const bool comparison = prev_ch == '=' && prev >= 2 && char_in(cur.p[prev - 2], "=!<>");
        const bool tight_prev = comparison || char_in(prev_ch, "!~+-*/%&|^<>.)");
        const bool tight_next = char_in(next_ch, "-.([*/%+&|^<>?:=!");
        const bool needs_wrap = !atomic && !already_wrapped && (tight_prev || tight_next);
        uint32_t m = out.mark();
        out.push_str(cur.p, i);
        if (needs_wrap) out.push_str("(", 1);
        out.push_s(inner_arg);
        if (needs_wrap) out.push_str(")", 1);
        out.push_str(cur.p + close_idx + 1, cur.n - static_cast<uint32_t>(close_idx + 1));
        if (out.oom) return cur;
        cur = out.slice_from(m);
        stats->arc_ops_folded++;
        changed = true;
        break;
      }
      i = e - 1;
    }
  }
  return cur;
}

// ============================================================================
// Swift ABI Signature Annotator (`annotateSwiftAbiSignatureLine`)
// ============================================================================

static Str annotate_swift_abi_sig_line(Str line, HexCleanViewStats* stats, bool in_block, OutBuf& out) {
  if (in_block || str_find_c(line, "swift_") < 0) return line;
  Str trimmed = str_trim(line);
  if (str_starts(trimmed, "//") || str_starts(trimmed, "/*")) return line;

  // Strip trailing // or /* ... */ comment to check `;`
  Str code_no_trail = trimmed;
  {
    int32_t sl = str_find_c(trimmed, "//");
    int32_t bl = str_find_c(trimmed, "/*");
    int32_t cut = -1;
    if (sl >= 0) cut = sl;
    if (bl >= 0 && str_ends(trimmed, "*/") && (cut < 0 || bl < cut)) cut = bl;
    if (cut >= 0) code_no_trail = str_trim_end({trimmed.p, static_cast<uint32_t>(cut)});
  }
  if (code_no_trail.n > 0 && code_no_trail.p[code_no_trail.n - 1] == ';') return line;
  if (!str_contains_word(line, "swift_self") && !str_contains_word(line, "swift_error") && !str_contains_word(line, "swift_async")) {
    return line;
  }

  // Match SWIFT_SIG_LINE_RE:
  // /^(\s*(?:[A-Za-z_][\w\s*]*?))(\s+|\*+)([A-Za-z_$][\w.:$<>~-]*)\s*\(([^)]*)\)(\s*\{?\s*(?:\/\/.*|\/\*.*\*\/)?)$/
  int32_t lp = str_find_char(line, '(');
  if (lp < 0) return line;
  int32_t rp = str_find_char(line, ')', static_cast<uint32_t>(lp + 1));
  if (rp < 0) return line;

  Str trail = {line.p + rp + 1, line.n - static_cast<uint32_t>(rp + 1)};
  // Validate trail: `\s*\{?\s*(?:\/\/.*|\/\*.*\*\/)?$`
  {
    uint32_t tp = 0;
    while (tp < trail.n && is_ws(trail.p[tp])) ++tp;
    if (tp < trail.n && trail.p[tp] == '{') ++tp;
    while (tp < trail.n && is_ws(trail.p[tp])) ++tp;
    if (tp < trail.n) {
      Str rem = {trail.p + tp, trail.n - tp};
      if (!str_starts(rem, "//") && !(rem.n >= 4 && str_starts(rem, "/*") && str_ends(rem, "*/"))) return line;
    }
  }

  // Scan backwards from lp for fnName
  uint32_t fn_end = static_cast<uint32_t>(lp);
  while (fn_end > 0 && is_ws(line.p[fn_end - 1])) --fn_end;
  auto is_fn_char = [](char c) {
    return is_word(c) || c == '.' || c == ':' || c == '$' || c == '<' || c == '>' || c == '~' || c == '-';
  };
  uint32_t fn_start = fn_end;
  while (fn_start > 0 && is_fn_char(line.p[fn_start - 1])) --fn_start;
  // Ensure fn_start starts with [A-Za-z_$]
  while (fn_start < fn_end && !(is_ident_start(line.p[fn_start]) || line.p[fn_start] == '$')) ++fn_start;
  if (fn_start >= fn_end) return line;
  Str fn_name = {line.p + fn_start, fn_end - fn_start};

  if (str_eq_c(fn_name, "if") || str_eq_c(fn_name, "while") || str_eq_c(fn_name, "for") ||
      str_eq_c(fn_name, "switch") || str_eq_c(fn_name, "return") || str_eq_c(fn_name, "else") ||
      str_eq_c(fn_name, "do") || str_eq_c(fn_name, "sizeof")) {
    return line;
  }

  // retSep before fn_start: `\s+` or `\*+`
  uint32_t sep_end = fn_start;
  uint32_t sep_start = sep_end;
  if (sep_start > 0 && line.p[sep_start - 1] == '*') {
    while (sep_start > 0 && line.p[sep_start - 1] == '*') --sep_start;
  } else if (sep_start > 0 && is_ws(line.p[sep_start - 1])) {
    while (sep_start > 0 && is_ws(line.p[sep_start - 1])) --sep_start;
  } else {
    return line;
  }
  Str ret_sep = {line.p + sep_start, sep_end - sep_start};
  Str ret_prefix = {line.p, sep_start};
  // Validate ret_prefix: `\s*[A-Za-z_][\w\s*]*`
  {
    Str rpt = str_trim_start(ret_prefix);
    if (rpt.n == 0 || !is_ident_start(rpt.p[0])) return line;
    for (uint32_t i = 0; i < rpt.n; ++i) {
      if (!is_word(rpt.p[i]) && !is_ws(rpt.p[i]) && rpt.p[i] != '*') return line;
    }
  }
  if (str_contains_word(ret_prefix, "else")) return line;

  Str params = {line.p + lp + 1, static_cast<uint32_t>(rp - lp - 1)};
  uint32_t pm = out.mark();
  bool changed = false;
  bool has_throws = false;

  // Iterate comma-separated parameters
  uint32_t p = 0;
  bool first = true;
  while (p <= params.n) {
    uint32_t sep_s = p;
    if (!first) {
      // p points right after ','
      while (p < params.n && is_ws(params.p[p])) ++p;
    }
    uint32_t item_start = p;
    int32_t comma = str_find_char(params, ',', item_start);
    uint32_t item_end = (comma < 0) ? params.n : static_cast<uint32_t>(comma);
    Str sep_str = {params.p + sep_s, item_start - sep_s};
    Str item = {params.p + item_start, item_end - item_start};

    bool rewrote = false;
    // Check if item ends with swift_self|swift_error|swift_async (with optional trailing ws)
    Str item_te = str_trim_end(item);
    const char* annot = nullptr;
    uint32_t pname_len = 0;
    if (str_ends(item_te, "swift_self") && (item_te.n == 10 || !is_word(item_te.p[item_te.n - 11]))) {
      annot = "__swiftself "; pname_len = 10;
    } else if (str_ends(item_te, "swift_error") && (item_te.n == 11 || !is_word(item_te.p[item_te.n - 12]))) {
      annot = "__swifterror "; pname_len = 11;
    } else if (str_ends(item_te, "swift_async") && (item_te.n == 11 || !is_word(item_te.p[item_te.n - 12]))) {
      annot = "__swiftasync "; pname_len = 11;
    }

    if (annot && item_te.n > pname_len) {
      uint32_t before_pn = item_te.n - pname_len;
      // Extract trailing stars or ws between type and paramName
      uint32_t ps_end = before_pn;
      uint32_t ps_start = ps_end;
      bool has_stars = false;
      if (ps_start > 0 && item_te.p[ps_start - 1] == '*') {
        has_stars = true;
        while (ps_start > 0 && item_te.p[ps_start - 1] == '*') --ps_start;
      } else if (ps_start > 0 && is_ws(item_te.p[ps_start - 1])) {
        while (ps_start > 0 && is_ws(item_te.p[ps_start - 1])) --ps_start;
      }
      Str type_part = {item_te.p, ps_start};
      Str stars = has_stars ? Str{item_te.p + ps_start, ps_end - ps_start} : Str{nullptr, 0};
      bool type_ok = type_part.n > 0 && is_ident_start(type_part.p[0]);
      for (uint32_t ti = 1; type_ok && ti < type_part.n; ++ti) {
        char tc = type_part.p[ti];
        if (!is_word(tc) && !is_ws(tc) && tc != '*' && tc != ':' && tc != '<' && tc != '>') type_ok = false;
      }
      if ((has_stars || ps_start < ps_end) && type_ok &&
          !str_contains_word(type_part, "__swiftself") &&
          !str_contains_word(type_part, "__swifterror") &&
          !str_contains_word(type_part, "__swiftasync")) {
        out.push_s(sep_str);
        out.push_s(str_trim(type_part));
        if (has_stars) {
          out.push_char(' ');
          out.push_s(stars);
          out.push_char(' ');
        } else {
          out.push_char(' ');
        }
        out.push_c(annot);
        out.push_str(item_te.p + before_pn, pname_len);
        out.push_str(item.p + item_te.n, item.n - item_te.n);
        if (pname_len == 11 && item_te.p[before_pn + 6] == 'e') has_throws = true;
        changed = true;
        rewrote = true;
      }
    }

    if (!rewrote) {
      out.push_s(sep_str);
      out.push_s(item);
    }

    if (comma < 0) break;
    out.push_char(',');
    p = static_cast<uint32_t>(comma) + 1;
    first = false;
  }

  if (!changed) { out.len = pm; return line; }
  Str new_params = out.slice_from(pm);

  uint32_t fm = out.mark();
  out.push_s(ret_prefix);
  if (str_find_char(ret_sep, '*') >= 0) {
    out.push_s(ret_sep);
    out.push_char(' ');
  } else {
    out.push_char(' ');
  }
  if (!str_contains_word(ret_prefix, "__swiftcall")) out.push_c("__swiftcall ");
  if (has_throws && !str_contains_word(ret_prefix, "__swiftthrows")) out.push_c("__swiftthrows ");
  out.push_s(fn_name);
  out.push_char('(');
  out.push_s(new_params);
  out.push_char(')');
  out.push_s(trail);
  if (out.oom) return line;
  stats->swift_abi_signatures_annotated++;
  return out.slice_from(fm);
}

// ============================================================================
// Inline 4-ABI Symbol Demangler (calls hex_demangle_* directly in-WASM!)
// ============================================================================

static bool ends_with_operator_kw(Str before) {
  // /(?:^|::|\s)operator$/
  if (before.n < 8 || !str_ends(before, "operator")) return false;
  if (before.n == 8) return true;
  char prev = before.p[before.n - 9];
  if (is_ws(prev)) return true;
  if (before.n >= 10 && before.p[before.n - 10] == ':' && prev == ':') return true;
  return false;
}

static Str strip_itanium_return_type_prefix(Str name) {
  if (name.n == 0) return name;
  static constexpr const char* kSpecial[] = {
    "vtable", "typeinfo", "guard variable", "construction vtable",
    "virtual thunk", "non-virtual thunk",
  };
  for (uint32_t i = 0; i < sizeof(kSpecial) / sizeof(kSpecial[0]); ++i) {
    uint32_t kn = 0;
    while (kSpecial[i][kn] != '\0') ++kn;
    if (name.n >= kn && str_eq({name.p, kn}, kSpecial[i], kn) && (name.n == kn || !is_word(name.p[kn]))) {
      return name;
    }
  }

  int32_t angle_depth = 0;
  int32_t paren_depth = 0;
  int32_t last_split = -1;

  for (uint32_t i = 0; i < name.n; ++i) {
    char ch = name.p[i];
    if (ch == '(') {
      ++paren_depth;
    } else if (ch == ')') {
      if (paren_depth > 0) --paren_depth;
    } else if (ch == '<') {
      Str before = {name.p, i};
      if (before.n > 0 && before.p[before.n - 1] == '<') before.n -= 1;
      before = str_trim_end(before);
      if (!ends_with_operator_kw(before)) ++angle_depth;
    } else if (ch == '>') {
      Str before = {name.p, i};
      if (before.n > 0 && (before.p[before.n - 1] == '-' || before.p[before.n - 1] == '>')) before.n -= 1;
      before = str_trim_end(before);
      if (!ends_with_operator_kw(before) && angle_depth > 0) --angle_depth;
    } else if (ch == ' ' && angle_depth == 0 && paren_depth == 0) {
      Str before = str_trim_end({name.p, i});
      if (ends_with_operator_kw(before)) break;
      last_split = static_cast<int32_t>(i);
    }
  }

  if (last_split >= 0) {
    Str cand = str_trim_start({name.p + last_split + 1, name.n - static_cast<uint32_t>(last_split + 1)});
    if (cand.n > 0 && (is_ident_start(cand.p[0]) || (cand.p[0] == '~' && cand.n > 1 && is_ident_start(cand.p[1])))) {
      return cand;
    }
  }
  return name;
}

static Str format_itanium_callable_name(Str demangled) {
  Str s = str_trim(demangled);
  Str sq = s;
  // Strip trailing cv/ref/noexcept qualifiers
  for (;;) {
    Str prev = sq;
    if (str_ends(sq, "&&")) { sq = str_trim_end({sq.p, sq.n - 2}); continue; }
    if (str_ends(sq, "&")) { sq = str_trim_end({sq.p, sq.n - 1}); continue; }
    if (sq.n >= 6 && str_ends(sq, "const") && is_ws(sq.p[sq.n - 6])) { sq = str_trim_end({sq.p, sq.n - 5}); continue; }
    if (sq.n >= 9 && str_ends(sq, "volatile") && is_ws(sq.p[sq.n - 9])) { sq = str_trim_end({sq.p, sq.n - 8}); continue; }
    if (sq.n >= 9 && str_ends(sq, "restrict") && is_ws(sq.p[sq.n - 9])) { sq = str_trim_end({sq.p, sq.n - 8}); continue; }
    if (sq.n >= 9 && str_ends(sq, "noexcept") && is_ws(sq.p[sq.n - 9])) { sq = str_trim_end({sq.p, sq.n - 8}); continue; }
    if (sq.n >= 11 && sq.p[sq.n - 1] == ')') {
      int32_t lp = -1;
      for (int32_t k = static_cast<int32_t>(sq.n) - 2; k >= 0; --k) {
        if (sq.p[k] == ')') break;
        if (sq.p[k] == '(') { lp = k; break; }
      }
      if (lp >= 9 && str_ends({sq.p, static_cast<uint32_t>(lp)}, "noexcept") && is_ws(sq.p[lp - 9])) {
        sq = str_trim_end({sq.p, static_cast<uint32_t>(lp - 8)});
        continue;
      }
    }
    if (sq.n == prev.n) break;
  }

  if (sq.n > 0 && sq.p[sq.n - 1] == ')') {
    int32_t depth = 0;
    int32_t open_idx = -1;
    for (int32_t k = static_cast<int32_t>(sq.n) - 1; k >= 0; --k) {
      if (sq.p[k] == ')') ++depth;
      else if (sq.p[k] == '(') {
        --depth;
        if (depth == 0) { open_idx = k; break; }
      }
    }
    if (open_idx > 0) {
      Str before = str_trim_end({sq.p, static_cast<uint32_t>(open_idx)});
      s = ends_with_operator_kw(before) ? sq : before;
    }
  }
  return strip_itanium_return_type_prefix(s);
}

// Only at a call site: the original source already supplies the arguments.
// A callback parameter can itself contain an arrow, e.g. ( (Int) -> Int ).
static Str swift_callable_name(Str name) {
  uint32_t parens = 0, angles = 0;
  for (uint32_t i = 0; i + 2 < name.n; ++i) {
    const char c = name.p[i];
    if (c == '(') ++parens;
    else if (c == ')' && parens > 0) --parens;
    else if (c == '<') ++angles;
    else if (c == '>' && angles > 0 && (i == 0 || name.p[i - 1] != '-')) --angles;
    else if (!parens && !angles && c == ' ' && name.p[i + 1] == '-' && name.p[i + 2] == '>') {
      name = str_trim_end({name.p, i});
      break;
    }
  }
  if (str_ends(name, " throws")) name = str_trim_end({name.p, name.n - 7});
  if (str_ends(name, " async")) name = str_trim_end({name.p, name.n - 6});
  return format_itanium_callable_name(name);
}

// Match sticky mangled symbol token starting at line[i].
// Returns end index (> i) if matched, else 0. Also sets `is_stripped_specific` / `is_stripped_generic`.
static uint32_t match_demangle_token(Str line, uint32_t i, bool* is_stripped_specific, bool* is_stripped_generic) {
  *is_stripped_specific = false;
  *is_stripped_generic = false;
  const char c = line.p[i];
  uint32_t rem = line.n - i;

  // 1. `_?$[sSe][A-Za-z0-9_]+`
  if (c == '$' || (c == '_' && rem >= 3 && line.p[i + 1] == '$')) {
    uint32_t p = (c == '_') ? i + 2 : i + 1;
    if (p < line.n && (line.p[p] == 's' || line.p[p] == 'S' || line.p[p] == 'e')) {
      ++p;
      uint32_t s = p;
      while (p < line.n && is_word(line.p[p])) ++p;
      if (p > s && (p == line.n || !is_ident_dollar(line.p[p]))) return p;
    }
  }

  // 2. `__?T0[A-Za-z0-9_]+` or `__?[ZR][A-Za-z0-9_$]+`
  if (c == '_') {
    uint32_t p = i + 1;
    if (p < line.n && line.p[p] == '_') ++p;
    if (p + 2 < line.n && line.p[p] == 'T' && line.p[p + 1] == '0') {
      p += 2;
      uint32_t s = p;
      while (p < line.n && is_word(line.p[p])) ++p;
      if (p > s && (p == line.n || !is_ident_dollar(line.p[p]))) return p;
    }
    p = i + 1;
    if (p < line.n && line.p[p] == '_') ++p;
    if (p < line.n && (line.p[p] == 'Z' || line.p[p] == 'R')) {
      ++p;
      uint32_t s = p;
      while (p < line.n && is_ident_dollar(line.p[p])) ++p;
      if (p > s && (p == line.n || !is_ident_dollar(line.p[p]))) return p;
    }
  }

  // 3. `\?[A-Za-z0-9_@$?]+`
  if (c == '?' && rem >= 2) {
    uint32_t p = i + 1;
    while (p < line.n && (is_ident_dollar(line.p[p]) || line.p[p] == '@' || line.p[p] == '?')) ++p;
    if (p > i + 1 && (p == line.n || !is_ident_dollar(line.p[p]))) return p;
  }

  // 4. Stripped Itanium `Z...`
  if (c == 'Z' && rem >= 4) {
    uint32_t e = i + 1;
    while (e < line.n && is_ident_dollar(line.p[e])) ++e;
    if (e < line.n && is_ident_dollar(line.p[e])) return 0;
    Str tok = {line.p + i, e - i};
    // ZN[rVKRO]*(?:[0-9]+|S[tabisod])[A-Za-z0-9_$]*E[A-Za-z0-9_$]*
    if (tok.n >= 4 && tok.p[1] == 'N') {
      uint32_t q = 2;
      while (q < tok.n && (tok.p[q] == 'r' || tok.p[q] == 'V' || tok.p[q] == 'K' || tok.p[q] == 'R' || tok.p[q] == 'O')) ++q;
      bool head_ok = false;
      if (q < tok.n && is_digit(tok.p[q])) {
        while (q < tok.n && is_digit(tok.p[q])) ++q;
        head_ok = true;
      } else if (q + 1 < tok.n && tok.p[q] == 'S') {
        char sc = tok.p[q + 1];
        if (sc == 't' || sc == 'a' || sc == 'b' || sc == 'i' || sc == 's' || sc == 'o' || sc == 'd') {
          q += 2;
          head_ok = true;
        }
      }
      if (head_ok && str_find_char(tok, 'E', q) >= 0) {
        *is_stripped_specific = true;
        return e;
      }
    }
    // ZL[1-9][0-9]*[A-Za-z_][A-Za-z0-9_$]*
    if (tok.n >= 4 && tok.p[1] == 'L' && tok.p[2] >= '1' && tok.p[2] <= '9') {
      uint32_t q = 3;
      while (q < tok.n && is_digit(tok.p[q])) ++q;
      if (q < tok.n && is_ident_start(tok.p[q])) {
        *is_stripped_specific = true;
        return e;
      }
    }
    // ZT[VISTThv][A-Za-z0-9_$]+
    if (tok.n >= 4 && tok.p[1] == 'T') {
      char tc = tok.p[2];
      if (tc == 'V' || tc == 'I' || tc == 'S' || tc == 'T' || tc == 'h' || tc == 'v') {
        *is_stripped_specific = true;
        return e;
      }
    }
    // ZGV[A-Za-z0-9_$]+
    if (tok.n >= 4 && tok.p[1] == 'G' && tok.p[2] == 'V') {
      *is_stripped_specific = true;
      return e;
    }
    // Z(?:nw|na|dl|da)[A-Za-z0-9_$]+
    if (tok.n >= 4 && ((tok.p[1] == 'n' && (tok.p[2] == 'w' || tok.p[2] == 'a')) ||
                       (tok.p[1] == 'd' && (tok.p[2] == 'l' || tok.p[2] == 'a')))) {
      *is_stripped_specific = true;
      return e;
    }
    // Z[1-9][0-9]*[A-Za-z_][A-Za-z0-9_$]{2,}
    if (tok.n >= 5 && tok.p[1] >= '1' && tok.p[1] <= '9') {
      uint32_t q = 2;
      while (q < tok.n && is_digit(tok.p[q])) ++q;
      if (q < tok.n && is_ident_start(tok.p[q]) && (tok.n - q) >= 3) {
        *is_stripped_generic = true;
        return e;
      }
    }
  }
  return 0;
}

static char next_non_ws_char(Str s, uint32_t start) {
  for (uint32_t i = start; i < s.n; ++i) {
    char c = s.p[i];
    if (c != ' ' && c != '\t' && c != '\r') return c;
  }
  return 0;
}

static Str demangle_symbols_in_line(Str line, HexCleanViewStats* stats, bool init_block, OutBuf& out) {
  uint32_t m = out.mark();
  uint32_t i = 0;
  bool any = false;

  if (init_block) {
    int32_t end = str_find_c(line, "*/");
    if (end < 0) return line;
    out.push_str(line.p, static_cast<uint32_t>(end) + 2);
    i = static_cast<uint32_t>(end) + 2;
  }

  uint8_t* dem_in = hex_demangle_in_buf_ptr();
  uint32_t dem_in_cap = hex_demangle_in_buf_cap();
  uint8_t* dem_out = hex_demangle_out_buf_ptr();
  uint32_t dem_out_cap = hex_demangle_out_buf_cap();
  uint32_t* dem_out_len = hex_demangle_out_len_ptr();

  while (i < line.n) {
    char ch = line.p[i];
    if (ch == '"' || ch == '\'') {
      uint32_t j = i + 1;
      while (j < line.n) {
        if (line.p[j] == '\\' && j + 1 < line.n) { j += 2; continue; }
        if (line.p[j] == ch) { ++j; break; }
        ++j;
      }
      out.push_str(line.p + i, j - i);
      i = j;
      continue;
    }
    if (ch == '/' && i + 1 < line.n && line.p[i + 1] == '/') {
      out.push_str(line.p + i, line.n - i);
      break;
    }
    if (ch == '/' && i + 1 < line.n && line.p[i + 1] == '*') {
      int32_t end = str_find_c(line, "*/", i + 2);
      if (end < 0) { out.push_str(line.p + i, line.n - i); break; }
      uint32_t j = static_cast<uint32_t>(end) + 2;
      out.push_str(line.p + i, j - i);
      i = j;
      continue;
    }

    if (i == 0 || !is_ident_dollar(line.p[i - 1])) {
      bool is_ss = false, is_sg = false;
      uint32_t end_idx = match_demangle_token(line, i, &is_ss, &is_sg);
      if (end_idx > i) {
        Str tok = {line.p + i, end_idx - i};
        bool is_stripped = is_ss || is_sg;
        uint32_t probe_len = tok.n + (is_stripped ? 1u : 0u);
        if (dem_in && dem_out && dem_out_len && dem_out_cap >= 2u && probe_len <= dem_in_cap) {
          if (is_stripped) {
            dem_in[0] = '_';
            mem_copy(dem_in + 1, tok.p, tok.n);
          } else {
            mem_copy(dem_in, tok.p, tok.n);
          }

          uint32_t kind = hex_demangle_detect_kind(dem_in, probe_len);
          if (kind != HEX_DEMANGLE_NONE) {
            *dem_out_len = 0;
            int32_t rc = hex_demangle_symbol(dem_in, probe_len, dem_out, dem_out_cap, dem_out_len);
            uint32_t dlen = *dem_out_len;
            if ((rc == HEX_OK || rc == HEX_ERR_OOM) && dlen > 0u && dlen < dem_out_cap) {
              Str dem = {reinterpret_cast<const char*>(dem_out), dlen};
              Str probe_s = {reinterpret_cast<const char*>(dem_in), probe_len};
              bool valid = !str_eq_str(dem, tok) && !str_eq_str(dem, probe_s);
              bool generic_ok = !is_stripped || is_ss ||
                                (valid && (str_find_char(dem, '(') >= 0 || str_find_c(dem, "::") >= 0));
              if (valid && generic_ok) {
                Str repl = dem;
                if (next_non_ws_char(line, end_idx) == '(') {
                  if (kind == HEX_DEMANGLE_ITANIUM_CPP || kind == HEX_DEMANGLE_MSVC_CPP) {
                    repl = format_itanium_callable_name(dem);
                  } else if (kind == HEX_DEMANGLE_SWIFT) {
                    repl = swift_callable_name(dem);
                  }
                }
                out.push_s(repl);
                stats->symbols_demangled++;
                any = true;
                i = end_idx;
                continue;
              }
            }
          }
        }
        out.push_s(tok);
        i = end_idx;
        continue;
      }
    }

    out.push_char(ch);
    ++i;
  }

  if (!any) { out.len = m; return line; }
  return out.slice_from(m);
}

static bool has_apple_swift_or_mangle_hint(Str text) {
  if (str_find_c(text, "objc_") >= 0 || str_find_c(text, "swift_") >= 0 ||
      str_find_c(text, "_T0") >= 0) return true;
  for (uint32_t i = 0; i < text.n; ++i) {
    char c = text.p[i];
    if (c == '$' && i + 1 < text.n && (text.p[i + 1] == 's' || text.p[i + 1] == 'S' || text.p[i + 1] == 'e')) return true;
    if (c == '_' && i + 2 < text.n && (text.p[i + 1] == 'Z' || text.p[i + 1] == 'R') && is_ident_dollar(text.p[i + 2])) return true;
    if (c == '?' && i + 1 < text.n && (is_ident_dollar(text.p[i + 1]) || text.p[i + 1] == '@' || text.p[i + 1] == '?')) return true;
    if (c == 'Z' && (i == 0 || !is_ident_dollar(text.p[i - 1])) && i + 1 < text.n) {
      char n1 = text.p[i + 1];
      if (n1 == 'N' || n1 == 'L' || n1 == 'T' || (n1 >= '1' && n1 <= '9')) return true;
      if (i + 2 < text.n) {
        char n2 = text.p[i + 2];
        if ((n1 == 'G' && n2 == 'V') || (n1 == 'n' && (n2 == 'w' || n2 == 'a')) || (n1 == 'd' && (n2 == 'l' || n2 == 'a'))) {
          return true;
        }
      }
    }
  }
  return false;
}

static Str strip_line_comment_for_state(Str line) {
  int32_t sl = str_find_c(line, "//");
  if (sl < 0) return str_trim(line);
  int32_t dq = str_find_char(line, '"');
  int32_t sq = str_find_char(line, '\'');
  if ((dq < 0 || dq > sl) && (sq < 0 || sq > sl)) {
    return str_trim({line.p, static_cast<uint32_t>(sl)});
  }
  for (uint32_t i = 0; i < line.n; ++i) {
    char ch = line.p[i];
    if (ch == '"' || ch == '\'') {
      uint32_t j = i + 1;
      while (j < line.n && line.p[j] != ch) j += (line.p[j] == '\\') ? 2u : 1u;
      i = j;
      continue;
    }
    if (ch == '/' && i + 1 < line.n && line.p[i + 1] == '/') {
      return str_trim({line.p, i});
    }
  }
  return str_trim(line);
}

static bool run_apple_swift_pass(
    WorkLine*& lines,
    uint32_t& len,
    uint32_t flags,
    HexApplePassState& state,
    OutBuf& out_buf,
    HexCleanViewStats* stats) {
  if (len == 0) return true;
  bool uses_line_objects = (flags & HEX_CV_FLAG_USES_LINE_OBJECTS) != 0;
  bool line_by_line = (flags & HEX_CV_FLAG_APPLE_LINE_BY_LINE) != 0;
  bool fold_arc = (flags & HEX_CV_FLAG_APPLE_FOLD_ARC) != 0;
  bool rewrite_objc = (flags & HEX_CV_FLAG_APPLE_REWRITE_OBJC) != 0;
  bool demangle = (flags & HEX_CV_FLAG_APPLE_DEMANGLE) != 0;
  bool annotate_swift = (flags & HEX_CV_FLAG_APPLE_ANNOTATE_SWIFT) != 0;
  bool single_line_mode = line_by_line || (len == 1);
  bool native_holes = false;

  uint32_t max_line_len = 0;
  for (uint32_t i = 0; i < len; ++i) {
    uint32_t ln = wl_str(lines[i]).n;
    if (ln > max_line_len) max_line_len = ln;
  }
  uint32_t tmp_cap = 65536u;
  if (max_line_len <= 0xFFFFFF00u && max_line_len + 256u > tmp_cap) {
    tmp_cap = max_line_len + 256u;
  }
  WorkLine* out_lines = salloc<WorkLine>(len + 2);
  char* tmp_mem = salloc<char>(tmp_cap);
  if (!out_lines || !tmp_mem) return false;
  uint32_t olen = 0;

  bool in_block = state.in_block_comment != 0;
  bool prev_bc = state.prev_line_braceless_ctrl != 0;
  bool prev_label = state.prev_line_label != 0;

  auto next_code_starts_with_close_brace = [&](uint32_t from_idx, bool start_bc) -> bool {
    bool bc = start_bc;
    for (uint32_t j = from_idx; j < len; ++j) {
      OutBuf tb{tmp_mem, tmp_cap, 0, false};
      Str co;
      bool nbc;
      if (!scan_line_code_state(wl_str(lines[j]), bc, nullptr, &tb, &co, &nbc)) return true;
      bc = nbc;
      Str t = str_trim(co);
      if (t.n == 0) continue;
      return t.p[0] == '}';
    }
    return true;
  };

  for (uint32_t i = 0; i < len; ++i) {
    Str text = wl_str(lines[i]);
    if (!in_block && str_eq_c(text, "extern volatile uint64_t __unknown_gp; // unresolved argument at each use"))
      native_holes = true;
    if (line_by_line && str_trim(text).n == 0) {
      out_lines[olen++] = lines[i];
      continue;
    }
    if (line_by_line && !in_block && str_find_c(text, "/*") < 0 && !has_apple_swift_or_mangle_hint(text)) {
      Str tc = strip_line_comment_for_state(text);
      if (tc.n > 0) {
        prev_bc = match_braceless_ctrl(tc);
        prev_label = (tc.p[tc.n - 1] == ':') && match_apple_label_line(tc);
      }
      out_lines[olen++] = lines[i];
      continue;
    }

    OutBuf tmp{tmp_mem, tmp_cap, 0, false};
    bool start_bc = in_block;
    Str code_only;
    bool next_bc = false;
    if (!scan_line_code_state(text, start_bc, nullptr, &tmp, &code_only, &next_bc)) return false;
    Str trimmed_code = str_trim(code_only);

    if (trimmed_code.n == 0) {
      in_block = next_bc;
      out_lines[olen++] = lines[i];
      continue;
    }

    if (fold_arc && !start_bc && !next_bc && !prev_bc) {
      Str arg;
      bool is_drop = match_arc_drop_stmt(code_only, &arg);
      if (!is_drop) is_drop = match_arc_store_null(code_only, &arg);
      if (is_drop && !has_arc_arg_side_effects(arg)) {
        if (prev_label) {
          if (single_line_mode) {
            // fail-closed
          } else if (next_code_starts_with_close_brace(i + 1, next_bc)) {
            uint32_t ws = 0;
            while (ws < text.n && is_ws(text.p[ws])) ++ws;
            uint32_t m = out_buf.mark();
            out_buf.push_str(text.p, ws);
            out_buf.push_char(';');
            if (out_buf.oom) return false;
            stats->arc_ops_folded++;
            in_block = next_bc;
            prev_bc = false;
            prev_label = false;
            out_lines[olen++] = wl_with_text(lines[i], out_buf.slice_from(m));
            continue;
          } else {
            stats->arc_lines_removed++;
            stats->arc_ops_folded++;
            in_block = next_bc;
            prev_bc = false;
            continue;
          }
        } else {
          stats->arc_lines_removed++;
          stats->arc_ops_folded++;
          in_block = next_bc;
          prev_bc = false;
          continue;
        }
      }
    }

    Str cur = text;
    if (fold_arc) {
      tmp.len = 0;
      cur = fold_arc_passthrough_in_line(cur, stats, start_bc, out_buf, tmp);
      if (out_buf.oom) return false;
    }
    if (rewrite_objc) {
      tmp.len = 0;
      cur = rewrite_objc_stubs_in_line(cur, stats, 0, start_bc, out_buf, tmp, native_holes);
      if (out_buf.oom || tmp.oom) return false;
      tmp.len = 0;
      cur = rewrite_objc_direct_in_line(cur, stats, 0, start_bc, out_buf, tmp, native_holes);
      if (out_buf.oom || tmp.oom) return false;
    }
    if (annotate_swift) {
      cur = annotate_swift_abi_sig_line(cur, stats, start_bc, out_buf);
      if (out_buf.oom) return false;
    }
    if (demangle) {
      cur = demangle_symbols_in_line(cur, stats, start_bc, out_buf);
      if (out_buf.oom) return false;
    }

    in_block = next_bc;
    prev_bc = match_braceless_ctrl(trimmed_code);
    prev_label = match_apple_label_line(trimmed_code);
    out_lines[olen++] = wl_with_text(lines[i], cur);
  }

  // REG-ARC-EXTERN: sub_10056AB04 loses _objc_release(v1) during ARC
  // folding. Remove only standalone ARC declarations in a complete batch.
  // Any other mention (even an address use) keeps the declaration.
  // See clean-view.test.mjs and test_demangler_engine_native.cpp.
  // Clean View passes the whole function even with APPLE_LINE_BY_LINE.
  // A stream fragment without its closing brace cannot prove non-use.
  uint32_t end = olen;
  while (end && !str_trim(wl_str(out_lines[end - 1u])).n) --end;
  // #10212 (clean-view, test_demangler_engine_native): a final inner
  // brace is not a function boundary. Recognize just the generated
  // preamble and one balanced body. Token pasting or line splicing
  // can refer to an extern without spelling its name on any one row.
  uint32_t preamble_end = 0;
  auto complete_function = [&]() {
    bool block = false;
    uint32_t depth = 0;
    bool signature = false;
    auto* mask = reinterpret_cast<uint8_t*>(tmp_mem);
    for (uint32_t j = 0; j < end; ++j) {
      const Str line = str_trim(wl_str(out_lines[j]));
      if (!line.n) continue;
      if (line.n > tmp_cap || line.p[line.n - 1u] == '\\' ||
          str_find_c(line, "\n") >= 0 || str_find_c(line, "\r") >= 0) return false;
      if (!signature && str_eq_c(line, "#include <stdint.h>")) continue;
      // #10212 (test_demangler_engine_native): trigraph splicing,
      // digraph braces and raw strings can hide a reference or the end
      // of the body from this line lexer. Keep the extern in those cases.
      if (str_find_c(line, "#") >= 0 || str_find_c(line, "%:") >= 0 ||
          str_find_c(line, "??") >= 0 || str_find_c(line, "<%") >= 0 ||
          str_find_c(line, "%>") >= 0 || str_find_c(line, "R\"") >= 0) return false;
      if (!signature) {
        if (str_find_c(line, "/*") >= 0 || str_find_c(line, "//") >= 0) return false;
        if (str_starts(line, "extern ") && str_ends(line, ";") &&
            str_find_c(line, "{") < 0 && str_find_c(line, "}") < 0) continue;
        Str header = line;
        if (str_ends(header, "{")) header = str_trim({header.p, header.n - 1u});
        if (!str_ends(header, ")") || str_find_c(header, "(") <= 0 ||
            str_find_c(header, " ") < 0 || match_braceless_ctrl(header)) return false;
        preamble_end = j;
        signature = true;
      } else if (!depth && line.p[0] != '{') return false;
      bool quote = false;
      if (!scan_line_code_state(line, block, mask, nullptr, nullptr, &block, &quote) || quote) return false;
      for (uint32_t k = 0; k < line.n; ++k) {
        if (!mask[k]) continue;
        if (line.p[k] == '{') ++depth;
        if (line.p[k] == '}') {
          if (!depth) return false;
          if (!--depth) return j + 1u == end && k + 1u == line.n && !block;
        }
      }
    }
    return false;
  };
  if (fold_arc && stats->arc_lines_removed && end && !state.in_block_comment && !in_block &&
      str_eq_c(str_trim(wl_str(out_lines[end - 1u])), "}") && complete_function()) {
    static constexpr const char* names[] = {
      "objc_release", "_objc_release", "objc_destroyWeak", "_objc_destroyWeak",
      "swift_release", "_swift_release", "swift_bridgeObjectRelease", "_swift_bridgeObjectRelease",
      "swift_unknownObjectRelease", "_swift_unknownObjectRelease", "swift_errorRelease", "_swift_errorRelease",
    };
    for (const char* name : names) {
      uint32_t name_len = 0;
      while (name[name_len]) ++name_len;
      uint32_t decl = olen;
      for (uint32_t j = 0; j < olen; ++j) {
        Str line = str_trim(wl_str(out_lines[j]));
        if (!str_contains_word(line, name)) continue;
        if (j >= preamble_end || decl != olen || line.n != name_len + 15u || str_find_c(line, "extern void ") != 0 ||
            str_find_c(line, name) != 12 || str_find_c(line, "();") != static_cast<int32_t>(line.n - 3u)) {
          decl = olen;
          break;
        }
        decl = j;
      }
      if (decl < olen) {
        for (uint32_t j = decl + 1; j < olen; ++j) out_lines[j - 1] = out_lines[j];
        --olen;
        --preamble_end;
      }
    }
  }

  if (fold_arc && !(flags & HEX_CV_FLAG_APPLE_NO_SUMMARY) && stats->arc_lines_removed > 0) {
    uint32_t m = out_buf.mark();
    if (!uses_line_objects) out_buf.push_str("  ", 2);
    out_buf.push_c("/* [ARC/Swift: folded ");
    out_buf.push_u32(stats->arc_ops_folded);
    out_buf.push_c(" retain/release ops (");
    out_buf.push_u32(stats->arc_lines_removed);
    out_buf.push_c(" lines elided)] */");
    if (out_buf.oom) return false;

    WorkLine summary;
    summary.ptr = out_buf.base + m;
    summary.len = out_buf.len - m;
    summary.orig_idx = -1;
    summary.indent = 1;
    summary.kind = HEX_CV_KIND_COMMENT;
    summary.flags = WL_HAS_INDENT | WL_SYNTHETIC | WL_ORIG_IDX_NEG1;

    int32_t last_brace = -1;
    for (int32_t k = static_cast<int32_t>(olen) - 1; k >= 0; --k) {
      if (str_eq_c(str_trim(wl_str(out_lines[k])), "}")) { last_brace = k; break; }
    }
    if (last_brace > 0) {
      uint32_t ins = static_cast<uint32_t>(last_brace);
      for (uint32_t k = olen; k > ins; --k) out_lines[k] = out_lines[k - 1];
      out_lines[ins] = summary;
      ++olen;
    } else {
      out_lines[olen++] = summary;
    }
  }

  state.in_block_comment = in_block ? 1u : 0u;
  state.prev_line_braceless_ctrl = prev_bc ? 1u : 0u;
  state.prev_line_label = prev_label ? 1u : 0u;
  lines = out_lines;
  len = olen;
  return true;
}

// ============================================================================
// Pass 5: Collapse Duplicate __asm("semantic-v2 ...") Lines
// ============================================================================

static bool match_semantic_v2_asm(Str trimmed) {
  // /^__asm\("semantic-v2[^"]*"\);$/
  if (trimmed.n < 21 || !str_starts(trimmed, "__asm(\"semantic-v2") || !str_ends(trimmed, "\");")) {
    return false;
  }
  for (uint32_t i = 18; i < trimmed.n - 3; ++i) {
    if (trimmed.p[i] == '"') return false;
  }
  return true;
}

static bool advance_block_comment_state(Str line, bool in_block) {
  bool in_blk = in_block;
  char in_q = 0;
  for (uint32_t p = 0; p < line.n; ++p) {
    char ch = line.p[p];
    if (in_blk) {
      if (ch == '*' && p + 1 < line.n && line.p[p + 1] == '/') { in_blk = false; ++p; }
      continue;
    }
    if (in_q) {
      if (ch == '\\' && p + 1 < line.n) { ++p; continue; }
      if (ch == in_q) in_q = 0;
      continue;
    }
    if (ch == '"' || ch == '\'') { in_q = ch; continue; }
    if (ch == '/' && p + 1 < line.n && line.p[p + 1] == '/') break;
    if (ch == '/' && p + 1 < line.n && line.p[p + 1] == '*') { in_blk = true; ++p; }
  }
  return in_blk;
}

static bool run_collapse_dup_asm(
    WorkLine*& lines,
    uint32_t& len,
    OutBuf& out_buf,
    HexCleanViewStats* stats) {
  if (len <= 1) return true;
  WorkLine* out = nullptr;
  uint32_t olen = 0;
  bool in_block_cmt = false;
  bool prev_braceless = false;
  uint32_t i = 0;
  while (i < len) {
    Str raw = wl_str(lines[i]);
    bool started_in_cmt = in_block_cmt;
    in_block_cmt = advance_block_comment_state(raw, in_block_cmt);
    bool is_after_braceless = prev_braceless;
    if (!started_in_cmt) {
      Str clean = strip_line_comment_for_state(raw);
      if (clean.n > 0 && !(clean.p[clean.n - 1] == ':' && match_apple_label_line(clean))) {
        prev_braceless = match_braceless_ctrl(clean);
      }
    }
    if (!started_in_cmt && !in_block_cmt && !is_after_braceless &&
        str_find_c(raw, "__asm(\"semantic-v2") >= 0) {
      Str trimmed = str_trim(raw);
      if (match_semantic_v2_asm(trimmed)) {
        uint32_t j = i + 1;
        while (j < len && str_eq_str(str_trim(wl_str(lines[j])), trimmed)) ++j;
        uint32_t count = j - i;
        if (count > 1) {
          if (!out) {
            out = salloc<WorkLine>(len);
            if (!out) return false;
            for (uint32_t k = 0; k < i; ++k) out[olen++] = lines[k];
          }
          stats->duplicate_asm_collapsed += count - 1;
          uint32_t m = out_buf.mark();
          // #10197 C5-006 (tests/decompiler/part3-c5.test.mjs): keep
          // the annotation on the asm line, before any trailing CR/LF.
          const Str code = str_trim_end(raw);
          out_buf.push_s(code);
          out_buf.push_str(" /* \xC3\x97", 6);  // UTF-8 '×' = 0xC3 0x97
          out_buf.push_u32(count);
          out_buf.push_str(" */", 3);
          out_buf.push_str(raw.p + code.n, raw.n - code.n);
          if (out_buf.oom) return false;
          out[olen++] = wl_with_text(lines[i], out_buf.slice_from(m));
          i = j;
          continue;
        }
      }
    }
    if (out) out[olen++] = lines[i];
    ++i;
  }
  if (out) {
    lines = out;
    len = olen;
  }
  return true;
}

}  // namespace hex_cv

// ============================================================================
// Exported C ABI Entrypoints
// ============================================================================

extern "C" {

HEX_WASM_EXPORT("hex_clean_view_is_typedef_prelude")
uint32_t hex_clean_view_is_typedef_prelude(const char* text, uint32_t len) {
  if (!text && len > 0) return 0u;
  return hex_cv::is_typedef_prelude_line_impl({text ? text : "", len}) ? 1u : 0u;
}

HEX_WASM_EXPORT("hex_clean_view_run")
int32_t hex_clean_view_run(struct HexCleanViewIo* io) {
  using namespace hex_cv;
  if (!io || !io->stats) return HEX_ERR_INVALID_ARG;
  mem_zero(io->stats, sizeof(HexCleanViewStats));
  io->out_text_len = 0;
  io->out_line_count = 0;

  if (io->in_line_count == 0) return HEX_OK;
  if (!io->in_lines || (!io->in_text_buf && io->in_text_len > 0) || !io->out_lines || !io->out_text_buf) {
    return HEX_ERR_INVALID_ARG;
  }

  uint32_t len = io->in_line_count;
  WorkLine* cur = salloc<WorkLine>(len);
  if (!cur) return HEX_ERR_OOM;

  for (uint32_t i = 0; i < len; ++i) {
    const HexCleanViewInLine& inl = io->in_lines[i];
    if (inl.text_off > io->in_text_len || inl.text_len > io->in_text_len - inl.text_off) {
      return HEX_ERR_INVALID_ARG;
    }
    cur[i].ptr = io->in_text_buf + inl.text_off;
    cur[i].len = inl.text_len;
    cur[i].orig_idx = static_cast<int32_t>(i);
    cur[i].indent = inl.indent;
    cur[i].kind = inl.kind;
    cur[i].flags = (inl.flags & HEX_CV_IN_HAS_INDENT) ? WL_HAS_INDENT : 0u;
  }

  OutBuf out_buf{io->out_text_buf, io->out_text_cap, 0, false};
  const uint32_t flags = io->flags;
  const bool uses_line_objects = (flags & HEX_CV_FLAG_USES_LINE_OBJECTS) != 0;

  // Pass 1: Hide typedef prelude
  if (flags & HEX_CV_FLAG_HIDE_TYPEDEF_PRELUDE) {
    WorkLine* filt = nullptr;
    uint32_t flen = 0;
    bool in_block_cmt = false;
    for (uint32_t i = 0; i < len; ++i) {
      Str line_s = wl_str(cur[i]);
      bool started_in_cmt = in_block_cmt;
      in_block_cmt = advance_block_comment_state(line_s, in_block_cmt);
      if (!started_in_cmt && is_typedef_prelude_line_impl(line_s)) {
        if (!filt) {
          filt = salloc<WorkLine>(len);
          if (!filt) return HEX_ERR_OOM;
          for (uint32_t k = 0; k < i; ++k) filt[flen++] = cur[k];
        }
        io->stats->typedefs_hidden++;
        continue;
      }
      if (filt) filt[flen++] = cur[i];
    }
    if (io->stats->typedefs_hidden > 0 && filt) {
      uint32_t start = 0;
      while (start < flen && str_trim(wl_str(filt[start])).n == 0) ++start;
      WorkLine* collapsed = salloc<WorkLine>(flen - start + 1);
      if (!collapsed) return HEX_ERR_OOM;
      uint32_t clen = 0;
      bool seen_brace = false;
      bool prev_blank = false;
      for (uint32_t i = start; i < flen; ++i) {
        Str t = str_trim(wl_str(filt[i]));
        if (!seen_brace && str_find_char(t, '{') >= 0) seen_brace = true;
        bool is_blank = (t.n == 0);
        if (!seen_brace && is_blank && prev_blank) continue;
        collapsed[clen++] = filt[i];
        prev_blank = is_blank;
      }
      cur = collapsed;
      len = clen;
    }
  }

  // Pass 2: Dead stack spill elision
  if (flags & HEX_CV_FLAG_ELIDE_DEAD_SPILLS) {
    if (!run_elide_dead_stack_spills(cur, len, uses_line_objects, out_buf, io->stats)) {
      return HEX_ERR_OOM;
    }
  }

  // Pass 3: Callee-saved stack spill folding
  if (flags & HEX_CV_FLAG_FOLD_CALLEE_SAVED) {
    if (!run_fold_callee_saved_stack_spills(cur, len, uses_line_objects, out_buf, io->stats)) {
      return HEX_ERR_OOM;
    }
  }

  // Pass 4: Apple / ObjC / Swift / ARC / 4-ABI Demangle
  if (flags & HEX_CV_FLAG_REFINE_APPLE_SWIFT) {
    if (!run_apple_swift_pass(cur, len, flags, io->apple_state, out_buf, io->stats)) {
      return HEX_ERR_OOM;
    }
  }

  // Pass 5: Collapse consecutive identical __asm("semantic-v2 ...") lines
  if (flags & HEX_CV_FLAG_COLLAPSE_DUP_ASM) {
    if (!run_collapse_dup_asm(cur, len, out_buf, io->stats)) {
      return HEX_ERR_OOM;
    }
  }

  if (out_buf.oom || len > io->out_line_cap) return HEX_ERR_OOM;

  for (uint32_t i = 0; i < len; ++i) {
    HexCleanViewOutLine& o = io->out_lines[i];
    o.orig_idx = cur[i].orig_idx;
    o.indent = cur[i].indent;
    o.kind = cur[i].kind;
    uint8_t oflags = 0;
    if (cur[i].flags & WL_MODIFIED) oflags |= HEX_CV_OUT_MODIFIED;
    if (cur[i].flags & WL_SYNTHETIC) oflags |= HEX_CV_OUT_SYNTHETIC;
    if (cur[i].flags & WL_ORIG_IDX_NEG1) oflags |= HEX_CV_OUT_ORIG_IDX_NEG1;
    o.flags = oflags;
    if (oflags & (HEX_CV_OUT_MODIFIED | HEX_CV_OUT_SYNTHETIC)) {
      o.text_off = static_cast<uint32_t>(cur[i].ptr - io->out_text_buf);
      o.text_len = cur[i].len;
    } else {
      o.text_off = static_cast<uint32_t>(cur[i].ptr - io->in_text_buf);
      o.text_len = cur[i].len;
    }
  }

  io->out_text_len = out_buf.len;
  io->out_line_count = len;
  return HEX_OK;
}

}  // extern "C"
