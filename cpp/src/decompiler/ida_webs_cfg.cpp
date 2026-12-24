#include "ida_webs_common.hpp"
#include "ida_message_send.hpp"

namespace hex_webs {

namespace {

static inline uint32_t fnv1a(Str s) {
  uint32_t h = 2166136261u;
  for (uint32_t i = 0u; i < s.n; ++i) {
    h ^= static_cast<uint8_t>(s.p[i]);
    h *= 16777619u;
  }
  return h ? h : 1u;
}

static inline char to_lower_ascii(char c) {
  return (c >= 'A' && c <= 'Z') ? static_cast<char>(c + ('a' - 'A')) : c;
}

static inline bool is_word_or_dot(char c) {
  return is_ident_char(c) || c == '.';
}

static bool parse_u64_lit_val(Str s, uint64_t* out_val, bool* out_has_l, bool* out_has_u, bool strict_suffix = false) {
  if (out_has_l) *out_has_l = false;
  if (out_has_u) *out_has_u = false;
  s = s.trim();
  if (s.empty()) return false;
  uint32_t end = s.n;
  if (strict_suffix) {
    uint32_t l_cnt = 0u;
    while (end > 0u && (s.p[end - 1u] == 'l' || s.p[end - 1u] == 'L')) {
      if (out_has_l) *out_has_l = true;
      ++l_cnt;
      --end;
    }
    if (l_cnt > 2u) return false;
    if (end > 0u && (s.p[end - 1u] == 'u' || s.p[end - 1u] == 'U')) {
      if (out_has_u) *out_has_u = true;
      --end;
    }
  } else {
    while (end > 0u) {
      char c = s.p[end - 1u];
      if (c == 'u' || c == 'U') { if (out_has_u) *out_has_u = true; --end; }
      else if (c == 'l' || c == 'L') { if (out_has_l) *out_has_l = true; --end; }
      else break;
    }
  }
  if (end == 0u) return false;
  uint64_t v = 0u;
  if (end >= 3u && s.p[0] == '0' && (s.p[1] == 'x' || s.p[1] == 'X')) {
    for (uint32_t i = 2u; i < end; ++i) {
      char c = s.p[i];
      uint32_t d = 0u;
      if (c >= '0' && c <= '9') d = static_cast<uint32_t>(c - '0');
      else if (c >= 'a' && c <= 'f') d = static_cast<uint32_t>(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') d = static_cast<uint32_t>(c - 'A' + 10);
      else return false;
      if (v > (0xFFFFFFFFFFFFFFFFULL >> 4)) return false;
      v = (v << 4) | d;
    }
  } else {
    for (uint32_t i = 0u; i < end; ++i) {
      if (!is_digit(s.p[i])) return false;
      uint32_t d = static_cast<uint32_t>(s.p[i] - '0');
      if (v > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) return false;
      v = v * 10ULL + d;
    }
  }
  *out_val = v;
  return true;
}

static bool is_closed_paren(Str s, uint32_t open_idx) {
  if (open_idx >= s.n || s.p[open_idx] != '(') return false;
  int32_t depth = 0;
  for (uint32_t i = open_idx; i < s.n; ++i) {
    if (s.p[i] == '(') ++depth;
    else if (s.p[i] == ')') {
      --depth;
      if (depth == 0) return i == s.n - 1u;
    }
  }
  return false;
}

static bool is_decl_base_type(Str s, uint32_t pos, uint32_t* out_end) {
  // Match base types from SCALAR_DECL_RE / ARRAY_DECL_RE / CPP_SCOPED_DECL_RE
  uint32_t p = pos;
  while (p < s.n && is_ident_char(s.p[p])) ++p;
  Str w = s.slice(pos, p);
  if (w.empty()) return false;
  if (w.eq_c("long")) {
    uint32_t q = p;
    while (q < s.n && is_ws(s.p[q])) ++q;
    if (q > p && q + 4u <= s.n && bytes_eq(s.p + q, "long", 4u) &&
        (q + 4u == s.n || !is_ident_char(s.p[q + 4u]))) {
      *out_end = q + 4u;
      return true;
    }
    *out_end = p;
    return true;
  }
  static constexpr const char* kBaseTypes[] = {
    "uint8", "uint8_t", "uint16", "uint16_t", "uint32", "uint32_t",
    "uint64", "uint64_t", "uint128", "uint128_t",
    "int8", "int8_t", "int16", "int16_t", "int32", "int32_t",
    "int64", "int64_t", "int128", "int128_t",
    "__int8", "__int16", "__int32", "__int64", "__int128",
    "_DWORD", "_QWORD", "_WORD", "_BYTE", "_OWORD",
    "float", "double", "size_t", "uintptr_t", "intptr_t",
    "bool", "_Bool", "int", "short", "char",
  };
  for (uint32_t i = 0u; i < sizeof(kBaseTypes) / sizeof(kBaseTypes[0]); ++i) {
    if (w.eq_c(kBaseTypes[i])) {
      *out_end = p;
      return true;
    }
  }
  return false;
}

static bool parse_decl_type_prefix(Str code, bool allow_static_vol, uint32_t* out_type_end, uint32_t* out_after_ws) {
  uint32_t p = 0u;
  // Consume optional qualifiers: (unsigned|signed|const[|static|volatile])\s+
  for (;;) {
    uint32_t ws = p;
    while (ws < code.n && is_ident_char(code.p[ws])) ++ws;
    Str w = code.slice(p, ws);
    bool is_q = w.eq_c("unsigned") || w.eq_c("signed") || w.eq_c("const") ||
                (allow_static_vol && (w.eq_c("static") || w.eq_c("volatile")));
    if (!is_q) break;
    uint32_t q = ws;
    while (q < code.n && is_ws(code.p[q])) ++q;
    if (q == ws) break;
    p = q;
  }
  uint32_t base_end = 0u;
  if (!is_decl_base_type(code, p, &base_end)) return false;
  p = base_end;
  // Optional pointer stars: (?:\s*\*+)?
  uint32_t save = p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p < code.n && code.p[p] == '*') {
    while (p < code.n && code.p[p] == '*') ++p;
  } else {
    p = save;
  }
  *out_type_end = p;
  uint32_t q = p;
  while (q < code.n && is_ws(code.p[q])) ++q;
  if (q == p) return false;
  *out_after_ws = q;
  return true;
}

static bool is_u32_cast_type_str(Str t) {
  // uint32_t | uint32 | unsigned\s+int
  t = t.trim();
  if (t.eq_c("uint32_t") || t.eq_c("uint32")) return true;
  if (t.starts_with_c("unsigned")) {
    uint32_t p = 8u;
    if (p < t.n && is_ws(t.p[p])) {
      while (p < t.n && is_ws(t.p[p])) ++p;
      if (t.slice(p, t.n).eq_c("int")) return true;
    }
  }
  return false;
}

static bool is_u32_narrow_cast_type(Str t) {
  // (?:(?:unsigned\s+)?(?:uint(?:32|16|8)(?:_t)?|int|short|char)|_DWORD|_WORD|_BYTE)
  // Wait: in isU32Rhs: (?:uint32_t|uint32|unsigned\s+int|_DWORD|uint16_t|uint16|unsigned\s+short|_WORD|uint8_t|uint8|unsigned\s+char|_BYTE)
  t = t.trim();
  if (t.eq_c("uint32_t") || t.eq_c("uint32") || t.eq_c("_DWORD") ||
      t.eq_c("uint16_t") || t.eq_c("uint16") || t.eq_c("_WORD") ||
      t.eq_c("uint8_t") || t.eq_c("uint8") || t.eq_c("_BYTE")) return true;
  if (t.starts_with_c("unsigned")) {
    uint32_t p = 8u;
    if (p < t.n && is_ws(t.p[p])) {
      while (p < t.n && is_ws(t.p[p])) ++p;
      Str rest = t.slice(p, t.n);
      if (rest.eq_c("int")) return true;
    }
  }
  return false;
}

static bool match_case_prefix(Str code, uint32_t* out_after_colon) {
  // ^case\s+(?:-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*|'[^']+')\s*:
  if (!code.starts_with_c("case")) return false;
  uint32_t p = 4u;
  if (p >= code.n || !is_ws(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n) return false;
  if (code.p[p] == '\'') {
    ++p;
    uint32_t st = p;
    while (p < code.n && code.p[p] != '\'') ++p;
    if (p == st || p >= code.n || code.p[p] != '\'') return false;
    ++p;
  } else {
    if (code.p[p] == '-') ++p;
    if (p >= code.n) return false;
    if (p + 2u <= code.n && code.p[p] == '0' && (code.p[p + 1u] == 'x' || code.p[p + 1u] == 'X')) {
      p += 2u;
      uint32_t st = p;
      while (p < code.n && is_hex(code.p[p])) ++p;
      if (p == st) return false;
    } else if (is_digit(code.p[p])) {
      while (p < code.n && is_digit(code.p[p])) ++p;
    } else {
      return false;
    }
    while (p < code.n && (code.p[p] == 'u' || code.p[p] == 'U' || code.p[p] == 'l' || code.p[p] == 'L')) ++p;
  }
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != ':') return false;
  *out_after_colon = p + 1u;
  return true;
}

static bool match_if_paren_prefix(Str code, uint32_t* out_after_paren) {
  // ^if\s*\(.+\)\s+
  if (!code.starts_with_c("if")) return false;
  uint32_t p = 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  // JS regex ^if\s*\(.+\)\s+ is greedy to last ')' before \s+keyword
  // We scan for the matching ')' for safety or greedy match - note in C single-line `if (cond) goto L;`,
  // matching ')' from '(' is exact because goto/break/continue/return don't have unmatched ')'.
  int32_t d = 0;
  uint32_t close = 0u;
  char quote = '\0';
  for (uint32_t i = p; i < code.n; ++i) {
    const char ch = code.p[i];
    if (quote != '\0') {
      if (ch == '\\' && i + 1u < code.n) {
        ++i;
        continue;
      }
      if (ch == quote) quote = '\0';
      continue;
    }
    if (ch == '/' && i + 1u < code.n && code.p[i + 1u] == '*') {
      i += 2u;
      while (i + 1u < code.n && !(code.p[i] == '*' && code.p[i + 1u] == '/')) ++i;
      if (i + 1u < code.n) {
        ++i;
      } else {
        break;
      }
      continue;
    }
    if (ch == '/' && i + 1u < code.n && code.p[i + 1u] == '/') {
      break;
    }
    if (ch == '"' || ch == '\'') {
      quote = ch;
      continue;
    }
    if (ch == '(') ++d;
    else if (ch == ')') {
      --d;
      if (d == 0) { close = i; break; }
    }
  }
  if (close <= p + 1u) return false;
  uint32_t q = close + 1u;
  if (q >= code.n || !is_ws(code.p[q])) return false;
  while (q < code.n && is_ws(code.p[q])) ++q;
  *out_after_paren = q;
  return true;
}

static bool is_if_head_brace(Str code) {
  // ^if\s*\(.*\)\s*\{$
  if (!code.starts_with_c("if")) return false;
  uint32_t p = 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  if (code.n == 0u || code.p[code.n - 1u] != '{') return false;
  uint32_t q = code.n - 1u;
  while (q > p && is_ws(code.p[q - 1u])) --q;
  return q > p + 1u && code.p[q - 1u] == ')';
}

static bool is_else_if_head_brace(Str code) {
  // ^\}\s*else\s+if\s*\(.*\)\s*\{$
  if (code.empty() || code.p[0] != '}') return false;
  uint32_t p = 1u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (!code.slice(p, code.n).starts_with_c("else")) return false;
  p += 4u;
  if (p >= code.n || !is_ws(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return is_if_head_brace(code.slice(p, code.n));
}

static bool is_else_open_brace(Str code) {
  // ^\}\s*else\s*\{$
  if (code.empty() || code.p[0] != '}') return false;
  uint32_t p = 1u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (!code.slice(p, code.n).starts_with_c("else")) return false;
  p += 4u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p + 1u == code.n && code.p[p] == '{';
}

static bool is_while_head_brace(Str code) {
  // ^while\s*\(.*\)\s*\{$
  if (!code.starts_with_c("while")) return false;
  uint32_t p = 5u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  if (code.p[code.n - 1u] != '{') return false;
  uint32_t q = code.n - 1u;
  while (q > p && is_ws(code.p[q - 1u])) --q;
  return q > p + 1u && code.p[q - 1u] == ')';
}

static bool is_while_one_head(Str code) {
  // ^while\s*\(\s*1\s*\)
  if (!code.starts_with_c("while")) return false;
  uint32_t p = 5u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '1') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p < code.n && code.p[p] == ')';
}

static bool is_do_open_brace(Str code) {
  // ^do\s*\{$
  if (!code.starts_with_c("do")) return false;
  uint32_t p = 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p + 1u == code.n && code.p[p] == '{';
}

static bool is_do_while_close(Str code) {
  // ^\}\s*while\s*\(.*\);$
  if (code.empty() || code.p[0] != '}') return false;
  uint32_t p = 1u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (!code.slice(p, code.n).starts_with_c("while")) return false;
  p += 5u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  return code.n >= p + 3u && code.p[code.n - 1u] == ';' && code.p[code.n - 2u] == ')';
}

}  // namespace

// --- Hash containers ---

void StrHashSet::init(VolatileArena& arena, uint32_t init_cap) {
  if (init_cap > 0x80000000u) {
    arena.oom = true;
    keys = nullptr;
    cap = 0u;
    len = 0u;
    return;
  }
  uint32_t c = 16u;
  while (c < init_cap) c <<= 1;
  keys = arena.alloc_n<Str>(c);
  cap = keys ? c : 0u;
  len = 0u;
  if (keys) {
    for (uint32_t i = 0u; i < cap; ++i) keys[i] = {nullptr, 0u};
  }
}

bool StrHashSet::has(Str s) const {
  if (!keys || cap == 0u || s.empty()) return false;
  uint32_t mask = cap - 1u;
  uint32_t idx = fnv1a(s) & mask;
  for (uint32_t probe = 0u; probe < cap; ++probe) {
    Str k = keys[idx];
    if (!k.p) return false;
    if (k.eq(s)) return true;
    idx = (idx + 1u) & mask;
  }
  return false;
}

bool StrHashSet::insert(VolatileArena& arena, Str s) {
  if (s.empty()) return true;
  if (!keys || cap == 0u) {
    init(arena, 32u);
    if (!keys) return false;
  }
  if ((len + 1u) * 2u >= cap) {
    uint32_t ncap = cap << 1;
    Str* nkeys = arena.alloc_n<Str>(ncap);
    if (!nkeys) return false;
    for (uint32_t i = 0u; i < ncap; ++i) nkeys[i] = {nullptr, 0u};
    uint32_t nmask = ncap - 1u;
    for (uint32_t i = 0u; i < cap; ++i) {
      if (!keys[i].p) continue;
      uint32_t ni = fnv1a(keys[i]) & nmask;
      while (nkeys[ni].p) ni = (ni + 1u) & nmask;
      nkeys[ni] = keys[i];
    }
    keys = nkeys;
    cap = ncap;
  }
  uint32_t mask = cap - 1u;
  uint32_t idx = fnv1a(s) & mask;
  for (;;) {
    if (!keys[idx].p) {
      keys[idx] = s;
      ++len;
      return true;
    }
    if (keys[idx].eq(s)) return true;
    idx = (idx + 1u) & mask;
  }
}

void StrIdMap::init(VolatileArena& arena, uint32_t init_cap) {
  if (init_cap > 0x80000000u) {
    arena.oom = true;
    keys = nullptr;
    vals = nullptr;
    cap = 0u;
    len = 0u;
    return;
  }
  uint32_t c = 16u;
  while (c < init_cap) c <<= 1;
  keys = arena.alloc_n<Str>(c);
  vals = arena.alloc_n<uint32_t>(c);
  cap = (keys && vals) ? c : 0u;
  len = 0u;
  if (cap) {
    for (uint32_t i = 0u; i < cap; ++i) {
      keys[i] = {nullptr, 0u};
      vals[i] = kNoId;
    }
  }
}

uint32_t StrIdMap::find(Str s) const {
  if (!keys || cap == 0u || s.empty()) return kNoId;
  uint32_t mask = cap - 1u;
  uint32_t idx = fnv1a(s) & mask;
  for (uint32_t probe = 0u; probe < cap; ++probe) {
    Str k = keys[idx];
    if (!k.p) return kNoId;
    if (k.eq(s)) return vals[idx];
    idx = (idx + 1u) & mask;
  }
  return kNoId;
}

bool StrIdMap::insert(VolatileArena& arena, Str s, uint32_t val) {
  if (s.empty()) return false;
  if (!keys || cap == 0u) {
    init(arena, 32u);
    if (!keys) return false;
  }
  if ((len + 1u) * 2u >= cap) {
    uint32_t ncap = cap << 1;
    Str* nkeys = arena.alloc_n<Str>(ncap);
    uint32_t* nvals = arena.alloc_n<uint32_t>(ncap);
    if (!nkeys || !nvals) return false;
    for (uint32_t i = 0u; i < ncap; ++i) {
      nkeys[i] = {nullptr, 0u};
      nvals[i] = kNoId;
    }
    uint32_t nmask = ncap - 1u;
    for (uint32_t i = 0u; i < cap; ++i) {
      if (!keys[i].p) continue;
      uint32_t ni = fnv1a(keys[i]) & nmask;
      while (nkeys[ni].p) ni = (ni + 1u) & nmask;
      nkeys[ni] = keys[i];
      nvals[ni] = vals[i];
    }
    keys = nkeys;
    vals = nvals;
    cap = ncap;
  }
  uint32_t mask = cap - 1u;
  uint32_t idx = fnv1a(s) & mask;
  for (;;) {
    if (!keys[idx].p) {
      keys[idx] = s;
      vals[idx] = val;
      ++len;
      return true;
    }
    if (keys[idx].eq(s)) {
      vals[idx] = val;
      return true;
    }
    idx = (idx + 1u) & mask;
  }
}

uint32_t WebsCtx::add_var(Str name) {
  uint32_t existing = var_map.find(name);
  if (existing != kNoId) return existing;
  uint32_t id = vars.len;
  VarInfo vi{};
  vi.name = name;
  vi.decl_live_idx = -1;
  if (!vars.push(arena, vi)) return kNoId;
  if (!var_map.insert(arena, name, id)) return kNoId;
  return id;
}

// --- Type normalization & canonicalization ---

Str norm_type(VolatileArena& arena, Str t) {
  t = t.trim();
  if (t.empty()) return {nullptr, 0u};
  // Step 1: collapse whitespace to single ' '
  StrBuf s1;
  bool prev_ws = false;
  for (uint32_t i = 0u; i < t.n; ++i) {
    if (is_ws(t.p[i])) {
      if (!prev_ws) s1.push_ch(arena, ' ');
      prev_ws = true;
    } else {
      s1.push_ch(arena, t.p[i]);
      prev_ws = false;
    }
  }
  Str v1 = s1.view();
  // Step 2: replace /\s*\*\s*/g with " *"
  StrBuf s2;
  for (uint32_t i = 0u; i < v1.n; ) {
    uint32_t q = i;
    while (q < v1.n && is_ws(v1.p[q])) ++q;
    if (q < v1.n && v1.p[q] == '*') {
      s2.push_c(arena, " *");
      ++q;
      while (q < v1.n && is_ws(v1.p[q])) ++q;
      i = q;
    } else {
      s2.push_ch(arena, v1.p[i++]);
    }
  }
  return s2.view();
}

Str canon_type(VolatileArena& arena, Str t) {
  if (t.empty()) return {nullptr, 0u};
  Str n = norm_type(arena, t);
  struct Entry { const char* k; const char* v; };
  static constexpr Entry kMap[] = {
    {"uint64", "u64"}, {"uint64_t", "u64"}, {"unsigned __int64", "u64"}, {"unsigned long long", "u64"},
    {"_QWORD", "u64"}, {"uintptr_t", "u64"}, {"size_t", "u64"},
    {"int64", "i64"}, {"int64_t", "i64"}, {"__int64", "i64"}, {"signed __int64", "i64"},
    {"long long", "i64"}, {"signed long long", "i64"}, {"intptr_t", "i64"},
    {"uint32", "u32"}, {"uint32_t", "u32"}, {"unsigned int", "u32"}, {"unsigned __int32", "u32"}, {"_DWORD", "u32"},
    {"int32", "i32"}, {"int32_t", "i32"}, {"int", "i32"}, {"signed int", "i32"}, {"__int32", "i32"},
    {"uint16", "u16"}, {"uint16_t", "u16"}, {"unsigned short", "u16"}, {"unsigned __int16", "u16"}, {"_WORD", "u16"},
    {"int16", "i16"}, {"int16_t", "i16"}, {"short", "i16"}, {"signed short", "i16"}, {"__int16", "i16"},
    {"uint8", "u8"}, {"uint8_t", "u8"}, {"unsigned char", "u8"}, {"unsigned __int8", "u8"}, {"_BYTE", "u8"},
    {"int8", "i8"}, {"int8_t", "i8"}, {"signed char", "i8"}, {"__int8", "i8"},
    {"uint128", "u128"}, {"uint128_t", "u128"}, {"unsigned __int128", "u128"}, {"_OWORD", "u128"},
    {"int128", "i128"}, {"int128_t", "i128"}, {"__int128", "i128"},
    {"bool", "bool"}, {"_Bool", "bool"},
  };
  for (uint32_t i = 0u; i < sizeof(kMap) / sizeof(kMap[0]); ++i) {
    if (n.eq_c(kMap[i].k)) return str_c(kMap[i].v);
  }
  return n;
}

bool is_narrow_int_canon(Str ct) {
  return ct.eq_c("u32") || ct.eq_c("i32") || ct.eq_c("u16") || ct.eq_c("i16") ||
         ct.eq_c("u8") || ct.eq_c("i8") || ct.eq_c("bool");
}

uint8_t int_width_of_canon(Str ct) {
  if (ct.eq_c("u64") || ct.eq_c("i64")) return 64u;
  if (ct.eq_c("u32") || ct.eq_c("i32")) return 32u;
  if (ct.eq_c("u16") || ct.eq_c("i16")) return 16u;
  if (ct.eq_c("u8") || ct.eq_c("i8")) return 8u;
  return 0u;
}

bool is_u32_or_narrow_type_str(Str t) {
  return t.eq_c("uint32_t") || t.eq_c("uint32") || t.eq_c("unsigned int") || t.eq_c("_DWORD") ||
         t.eq_c("uint16_t") || t.eq_c("uint16") || t.eq_c("unsigned short") || t.eq_c("_WORD") ||
         t.eq_c("uint8_t") || t.eq_c("uint8") || t.eq_c("unsigned char") || t.eq_c("_BYTE");
}

bool is_c_non_var_ident(Str s) {
  static constexpr const char* kKw[] = {
    "true", "false", "NULL", "nullptr", "sizeof", "return", "if", "else",
    "while", "do", "for", "switch", "case", "default", "break", "continue", "goto",
  };
  for (uint32_t i = 0u; i < sizeof(kKw) / sizeof(kKw[0]); ++i) {
    if (s.eq_c(kKw[i])) return true;
  }
  return false;
}

bool is_plain_ident(Str s) {
  if (s.empty() || !is_ident_start(s.p[0])) return false;
  for (uint32_t i = 1u; i < s.n; ++i) {
    if (!is_ident_char(s.p[i])) return false;
  }
  return true;
}

bool is_stack_local_name(Str s, Str* out_hex) {
  // ^local_(?:sp|frame)_([0-9A-Fa-f]+)_*$
  uint32_t p = 0u;
  if (s.starts_with_c("local_sp_")) p = 9u;
  else if (s.starts_with_c("local_frame_")) p = 12u;
  else return false;
  uint32_t hs = p;
  while (p < s.n && is_hex(s.p[p])) ++p;
  if (p == hs) return false;
  uint32_t he = p;
  while (p < s.n && s.p[p] == '_') ++p;
  if (p != s.n) return false;
  if (out_hex) *out_hex = s.slice(hs, he);
  return true;
}

bool is_pure_simd_call(Str name) {
  if (name.n < 3u || to_lower_ascii(name.p[0]) != 'v') return false;
  // All chars must be [A-Za-z0-9_]
  for (uint32_t i = 1u; i < name.n; ++i) {
    if (!is_ident_char(name.p[i])) return false;
  }
  static constexpr const char* kPfx[] = {
    "add", "sub", "mul", "mla", "mls", "and", "orr", "eor", "bic", "orn", "neg", "abs",
    "min", "max", "ceq", "cgt", "cge", "clt", "cle", "tst", "shl", "shr", "ext", "dup",
    "zip", "uzp", "trn", "rev", "cnt", "clz", "cls", "rbit", "bsl", "bit", "bif", "mov",
    "get", "set", "combine", "copy", "cvt", "recpe", "rsqrte", "sqrt", "div", "fma", "fms",
    "ld", "st",
  };
  for (uint32_t i = 0u; i < sizeof(kPfx) / sizeof(kPfx[0]); ++i) {
    const char* pf = kPfx[i];
    uint32_t pn = 0u;
    while (pf[pn]) ++pn;
    if (1u + pn <= name.n) {
      bool ok = true;
      for (uint32_t j = 0u; j < pn; ++j) {
        if (to_lower_ascii(name.p[1u + j]) != pf[j]) { ok = false; break; }
      }
      if (ok) return true;
    }
  }
  return false;
}

bool has_general_call(Str rhs) {
  // REG-IDA-MESSAGE-SEND-IS-CALL
  if (hex_ida_msg::has_message_send(rhs.p, rhs.n)) return true;
  if (rhs.empty() || rhs.find_char('(') < 0) return false;
  for (uint32_t i = 0u; i < rhs.n; ++i) {
    if (!is_ident_start(rhs.p[i])) continue;
    if (i > 0u && is_ident_char(rhs.p[i - 1u])) continue;
    uint32_t st = i;
    while (i < rhs.n && is_ident_char(rhs.p[i])) ++i;
    Str nm = rhs.slice(st, i);
    uint32_t q = i;
    while (q < rhs.n && is_ws(rhs.p[q])) ++q;
    if (q < rhs.n && rhs.p[q] == '(') {
      bool kw = nm.eq_c("if") || nm.eq_c("while") || nm.eq_c("for") ||
                nm.eq_c("switch") || nm.eq_c("return") || nm.eq_c("sizeof");
      if (!kw && !is_pure_simd_call(nm)) return true;
    }
  }
  return false;
}

// --- Statement & declaration matchers ---

bool match_scalar_decl(Str code, Str* out_type, Str* out_name, Str* out_init) {
  if (code.n < 4u || code.p[code.n - 1u] != ';') return false;
  uint32_t type_end = 0u, p = 0u;
  if (!parse_decl_type_prefix(code, false, &type_end, &p)) return false;
  if (p >= code.n || !is_ident_start(code.p[p])) return false;
  uint32_t ns = p;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  Str nm = code.slice(ns, p);
  while (p < code.n && is_ws(code.p[p])) ++p;
  Str init = {nullptr, 0u};
  if (p < code.n && code.p[p] == '=') {
    ++p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    uint32_t is = p;
    while (p < code.n && code.p[p] != ';') ++p;
    if (p == is || p != code.n - 1u) return false;
    init = code.slice(is, p);
  } else {
    if (p != code.n - 1u || code.p[p] != ';') return false;
  }
  if (out_type) *out_type = code.slice(0u, type_end);
  if (out_name) *out_name = nm;
  if (out_init) *out_init = init;
  return true;
}

bool match_array_decl(Str code) {
  if (code.n < 6u || code.p[code.n - 1u] != ';') return false;
  uint32_t type_end = 0u, p = 0u;
  if (!parse_decl_type_prefix(code, true, &type_end, &p)) return false;
  if (p >= code.n || !is_ident_start(code.p[p])) return false;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '[') return false;
  ++p;
  while (p < code.n && code.p[p] != ']') ++p;
  if (p >= code.n || code.p[p] != ']') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p < code.n && code.p[p] == '=') {
    ++p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    uint32_t is = p;
    while (p < code.n && code.p[p] != ';') ++p;
    return p > is && p == code.n - 1u;
  }
  return p == code.n - 1u && code.p[p] == ';';
}

bool match_cpp_scoped_decl(Str code) {
  if (code.n < 8u || code.p[code.n - 1u] != ';') return false;
  uint32_t type_end = 0u, p = 0u;
  if (!parse_decl_type_prefix(code, true, &type_end, &p)) return false;
  uint32_t scopes = 0u;
  for (;;) {
    if (p >= code.n || !is_ident_start(code.p[p])) return false;
    while (p < code.n && is_ident_char(code.p[p])) ++p;
    if (p + 2u <= code.n && code.p[p] == ':' && code.p[p + 1u] == ':') {
      p += 2u;
      ++scopes;
    } else {
      break;
    }
  }
  if (scopes == 0u) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p < code.n && code.p[p] == '=') {
    ++p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    uint32_t is = p;
    while (p < code.n && code.p[p] != ';') ++p;
    return p > is && p == code.n - 1u;
  }
  return p == code.n - 1u && code.p[p] == ';';
}

bool match_plain_copy(Str code, Str* out_dst, Str* out_src) {
  // ^ID\s*=\s*ID;$
  if (code.n < 4u || code.p[code.n - 1u] != ';') return false;
  uint32_t p = 0u;
  if (!is_ident_start(code.p[p])) return false;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  Str dst = code.slice(0u, p);
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || !is_ident_start(code.p[p])) return false;
  uint32_t ss = p;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  if (p != code.n - 1u || code.p[p] != ';') return false;
  if (out_dst) *out_dst = dst;
  if (out_src) *out_src = code.slice(ss, p);
  return true;
}

bool match_cast_copy(Str code, Str* out_dst, Str* out_cast, Str* out_src) {
  // ^ID\s*=\s*\(([^()]+)\)\s*\(?ID\)?;$
  if (code.n < 7u || code.p[code.n - 1u] != ';') return false;
  uint32_t p = 0u;
  if (!is_ident_start(code.p[p])) return false;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  Str dst = code.slice(0u, p);
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  ++p;
  uint32_t cs = p;
  while (p < code.n && code.p[p] != '(' && code.p[p] != ')') ++p;
  if (p == cs || p >= code.n || code.p[p] != ')') return false;
  Str cast_t = code.slice(cs, p);
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p < code.n && code.p[p] == '(') ++p;
  if (p >= code.n || !is_ident_start(code.p[p])) return false;
  uint32_t ss = p;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  Str src = code.slice(ss, p);
  if (p < code.n && code.p[p] == ')') ++p;
  if (p != code.n - 1u || code.p[p] != ';') return false;
  if (out_dst) *out_dst = dst;
  if (out_cast) *out_cast = cast_t;
  if (out_src) *out_src = src;
  return true;
}

bool match_u32_copy(Str code, Str* out_dst, Str* out_src) {
  Str dst, cast_t, src;
  if (!match_cast_copy(code, &dst, &cast_t, &src)) return false;
  if (!is_u32_cast_type_str(cast_t)) return false;
  if (out_dst) *out_dst = dst;
  if (out_src) *out_src = src;
  return true;
}

bool match_label_stmt(Str code, Str* out_lbl) {
  if (code.n < 2u || code.p[code.n - 1u] != ':') return false;
  Str nm = code.slice(0u, code.n - 1u);
  if (!is_plain_ident(nm)) return false;
  if (out_lbl) *out_lbl = nm;
  return true;
}

bool match_goto_stmt(Str code, Str* out_lbl) {
  if (!code.starts_with_c("goto") || code.p[code.n - 1u] != ';') return false;
  uint32_t p = 4u;
  if (p >= code.n || !is_ws(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  Str nm = code.slice(p, code.n - 1u);
  if (!is_plain_ident(nm)) return false;
  if (out_lbl) *out_lbl = nm;
  return true;
}

bool match_if_goto(Str code, Str* out_lbl) {
  uint32_t p = 0u;
  if (!match_if_paren_prefix(code, &p)) return false;
  return match_goto_stmt(code.slice(p, code.n), out_lbl);
}

bool match_if_break(Str code) {
  uint32_t p = 0u;
  if (!match_if_paren_prefix(code, &p)) return false;
  return code.slice(p, code.n).eq_c("break;");
}

bool match_if_cont(Str code) {
  uint32_t p = 0u;
  if (!match_if_paren_prefix(code, &p)) return false;
  return code.slice(p, code.n).eq_c("continue;");
}

bool match_if_ret(Str code) {
  uint32_t p = 0u;
  if (!match_if_paren_prefix(code, &p)) return false;
  Str rest = code.slice(p, code.n);
  return rest.starts_with_c("return") && (rest.n == 6u || !is_ident_char(rest.p[6]));
}

bool match_switch_head(Str code) {
  if (!code.starts_with_c("switch") || code.p[code.n - 1u] != '{') return false;
  uint32_t p = 6u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  uint32_t q = code.n - 1u;
  while (q > p && is_ws(code.p[q - 1u])) --q;
  return q > p && code.p[q - 1u] == ')';
}

bool match_case_goto(Str code, Str* out_lbl) {
  uint32_t p = 0u;
  if (!match_case_prefix(code, &p)) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return match_goto_stmt(code.slice(p, code.n), out_lbl);
}

bool match_case_ret(Str code) {
  uint32_t p = 0u;
  if (!match_case_prefix(code, &p)) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  Str rest = code.slice(p, code.n);
  return rest.starts_with_c("return") && (rest.n == 6u || !is_ident_char(rest.p[6]));
}

bool match_case_break(Str code) {
  uint32_t p = 0u;
  if (!match_case_prefix(code, &p)) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return code.slice(p, code.n).eq_c("break;");
}

static bool match_default_prefix(Str code, uint32_t* out_after_colon) {
  if (!code.starts_with_c("default")) return false;
  uint32_t p = 7u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != ':') return false;
  *out_after_colon = p + 1u;
  return true;
}

bool match_default_goto(Str code, Str* out_lbl) {
  uint32_t p = 0u;
  if (!match_default_prefix(code, &p)) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return match_goto_stmt(code.slice(p, code.n), out_lbl);
}

bool match_default_ret(Str code) {
  uint32_t p = 0u;
  if (!match_default_prefix(code, &p)) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  Str rest = code.slice(p, code.n);
  return rest.starts_with_c("return") && (rest.n == 6u || !is_ident_char(rest.p[6]));
}

bool match_default_break(Str code) {
  uint32_t p = 0u;
  if (!match_default_prefix(code, &p)) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return code.slice(p, code.n).eq_c("break;");
}

bool match_for_head(Str code, Str* out_inner) {
  if (!code.starts_with_c("for") || code.p[code.n - 1u] != '{') return false;
  uint32_t p = 3u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  uint32_t q = code.n - 1u;
  while (q > p && is_ws(code.p[q - 1u])) --q;
  if (q <= p + 1u || code.p[q - 1u] != ')') return false;
  if (out_inner) *out_inner = code.slice(p + 1u, q - 1u);
  return true;
}

bool match_for_decl_init(Str s) {
  uint32_t p = 0u;
  while (p < s.n && is_ident_char(s.p[p])) ++p;
  Str w = s.slice(0u, p);
  if (w.empty()) return false;
  static constexpr const char* kKw[] = {
    "unsigned", "signed", "const",
    "uint8", "uint8_t", "uint16", "uint16_t", "uint32", "uint32_t", "uint64", "uint64_t",
    "int8", "int8_t", "int16", "int16_t", "int32", "int32_t", "int64", "int64_t",
    "__int8", "__int16", "__int32", "__int64", "_DWORD", "_QWORD",
    "int", "long", "short", "char", "size_t", "uintptr_t", "intptr_t",
  };
  for (uint32_t i = 0u; i < sizeof(kKw) / sizeof(kKw[0]); ++i) {
    if (w.eq_c(kKw[i])) return true;
  }
  return false;
}

bool split_for_header(Str inner, Str out_parts[3]) {
  int32_t depth = 0;
  uint32_t start = 0u;
  uint32_t cnt = 0u;
  for (uint32_t i = 0u; i < inner.n; ++i) {
    char c = inner.p[i];
    if (c == '(') ++depth;
    else if (c == ')') --depth;
    else if (c == ';' && depth == 0) {
      if (cnt >= 2u) return false;
      out_parts[cnt++] = inner.slice(start, i);
      start = i + 1u;
    }
  }
  if (cnt != 2u) return false;
  out_parts[2] = inner.slice(start, inner.n);
  return true;
}

bool match_ptr_param_init(Str expr, Str* out_pid) {
  // ^\(?\s*\(\s*(?:uint64|uint64_t|unsigned\s+__int64)\s*\)\s*\(\s*uintptr_t\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)?$
  uint32_t p = 0u;
  if (p < expr.n && expr.p[p] == '(') {
    // Could be outer '(' or the '(' of '(uint64)'. Check if next non-ws is '('
    uint32_t q = p + 1u;
    while (q < expr.n && is_ws(expr.p[q])) ++q;
    if (q < expr.n && expr.p[q] == '(') p = q;
  }
  if (p >= expr.n || expr.p[p] != '(') return false;
  ++p;
  while (p < expr.n && is_ws(expr.p[p])) ++p;
  int32_t cp1 = expr.find_char(')', p);
  if (cp1 < 0) return false;
  Str t1 = expr.slice(p, static_cast<uint32_t>(cp1)).trim();
  bool t1_ok = t1.eq_c("uint64") || t1.eq_c("uint64_t");
  if (!t1_ok && t1.starts_with_c("unsigned")) {
    uint32_t k = 8u;
    if (k < t1.n && is_ws(t1.p[k])) {
      while (k < t1.n && is_ws(t1.p[k])) ++k;
      t1_ok = t1.slice(k, t1.n).eq_c("__int64");
    }
  }
  if (!t1_ok) return false;
  p = static_cast<uint32_t>(cp1) + 1u;
  while (p < expr.n && is_ws(expr.p[p])) ++p;
  if (p >= expr.n || expr.p[p] != '(') return false;
  ++p;
  int32_t cp2 = expr.find_char(')', p);
  if (cp2 < 0) return false;
  if (!expr.slice(p, static_cast<uint32_t>(cp2)).trim().eq_c("uintptr_t")) return false;
  p = static_cast<uint32_t>(cp2) + 1u;
  while (p < expr.n && is_ws(expr.p[p])) ++p;
  uint32_t id_s = p;
  if (p >= expr.n || !is_ident_start(expr.p[p])) return false;
  while (p < expr.n && is_ident_char(expr.p[p])) ++p;
  Str pid = expr.slice(id_s, p);
  while (p < expr.n && is_ws(expr.p[p])) ++p;
  if (p < expr.n && expr.p[p] == ')') ++p;
  if (p != expr.n) return false;
  if (out_pid) *out_pid = pid;
  return true;
}

bool is_abi_param_or_sp(Str s) {
  // ^(?:a[1-8]|arg\d+|sp|fp|lr)$
  if (s.eq_c("sp") || s.eq_c("fp") || s.eq_c("lr")) return true;
  if (s.n == 2u && s.p[0] == 'a' && s.p[1] >= '1' && s.p[1] <= '8') return true;
  if (s.n >= 4u && s.starts_with_c("arg")) {
    for (uint32_t i = 3u; i < s.n; ++i) if (!is_digit(s.p[i])) return false;
    return true;
  }
  return false;
}

bool is_synth_arg_name(Str s) {
  // ^(?:a[1-8]|arg\d+)$
  if (s.n == 2u && s.p[0] == 'a' && s.p[1] >= '1' && s.p[1] <= '8') return true;
  if (s.n >= 4u && s.starts_with_c("arg")) {
    for (uint32_t i = 3u; i < s.n; ++i) if (!is_digit(s.p[i])) return false;
    return true;
  }
  return false;
}

Str extract_param_init_ident(Str expr) {
  Str s = expr.trim();
  for (uint32_t step = 0u; step < 8u; ++step) {
    if (s.empty()) return {nullptr, 0u};
    if (s.p[0] == '(' && is_closed_paren(s, 0u)) {
      s = s.slice(1u, s.n - 1u).trim();
      continue;
    }
    if (s.p[0] == '(') {
      int32_t cp = s.find_char(')', 1u);
      if (cp > 1) {
        Str inside = s.slice(1u, static_cast<uint32_t>(cp));
        bool ok = true;
        for (uint32_t i = 0u; i < inside.n; ++i) {
          char c = inside.p[i];
          if (!(is_ident_char(c) || c == ' ' || c == '*')) { ok = false; break; }
        }
        if (ok) {
          Str rest = s.slice(static_cast<uint32_t>(cp) + 1u, s.n).trim();
          if (!rest.empty()) {
            s = rest;
            continue;
          }
        }
      }
    }
    break;
  }
  if (!is_plain_ident(s)) return {nullptr, 0u};
  if (is_c_non_var_ident(s) || s.starts_with_c("global_") || s.starts_with_c("__")) return {nullptr, 0u};
  return s;
}

// --- Identifier & opaque write scanning ---

void idents_in(VolatileArena& arena, Str code, AVec<IdentOcc>& out) {
  out.len = 0u;
  for (uint32_t i = 0u; i < code.n; ) {
    if (!is_ident_start(code.p[i])) { ++i; continue; }
    // (?<![0-9A-Za-z_.])(?<!->)
    bool prev_bad = (i > 0u && is_word_or_dot(code.p[i - 1u])) ||
                    (i >= 2u && code.p[i - 2u] == '-' && code.p[i - 1u] == '>');
    uint32_t st = i;
    while (i < code.n && is_ident_char(code.p[i])) ++i;
    if (!prev_bad) {
      out.push(arena, IdentOcc{code.slice(st, i), st});
    }
  }
}

Str mask_logical_and(VolatileArena& arena, Str s) {
  if (s.find_c("&&") < 0) return s;
  char* buf = arena.alloc_n<char>(s.n);
  if (!buf) return s;
  for (uint32_t i = 0u; i < s.n; ++i) buf[i] = s.p[i];
  for (uint32_t i = 0u; i + 1u < s.n; ++i) {
    if (buf[i] == '&' && buf[i + 1u] == '&') {
      buf[i] = ' ';
      buf[i + 1u] = ' ';
      ++i;
    }
  }
  return {buf, s.n};
}

static bool scan_opaque_impl(Str s, Str v, bool check_assign) {
  if (v.empty() || s.n < v.n) return false;
  for (uint32_t i = 0u; i + v.n <= s.n; ++i) {
    if (s.p[i] != v.p[0]) continue;
    if (!bytes_eq(s.p + i, v.p, v.n)) continue;
    // Word boundary on right
    uint32_t end = i + v.n;
    if (end < s.n && is_ident_char(s.p[end])) continue;
    // Word boundary on left (for pre-inc/addr-of, must not be preceded by ident char)
    bool left_id = (i > 0u && is_ident_char(s.p[i - 1u]));
    if (left_id) continue;

    // 1. Pre inc/dec: (?:\+\+|--)\s*v\b
    {
      uint32_t q = i;
      while (q > 0u && is_ws(s.p[q - 1u])) --q;
      if (q >= 2u && ((s.p[q - 2u] == '+' && s.p[q - 1u] == '+') ||
                      (s.p[q - 2u] == '-' && s.p[q - 1u] == '-'))) {
        return true;
      }
    }
    // 2. Addr-of: (?<!&)&(?!&)[\s(]*v\b(?!\s*[&=])
    {
      uint32_t q = i;
      while (q > 0u && (is_ws(s.p[q - 1u]) || s.p[q - 1u] == '(')) --q;
      if (q >= 1u && s.p[q - 1u] == '&' && (q == 1u || s.p[q - 2u] != '&')) {
        uint32_t r = end;
        while (r < s.n && is_ws(s.p[r])) ++r;
        if (r >= s.n || (s.p[r] != '&' && s.p[r] != '=')) {
          return true;
        }
      }
    }
    // 3. Post inc/dec: (?<![0-9A-Za-z_.>])v\s*(?:\+\+|--)
    {
      bool bad_prev = (i > 0u && (is_word_or_dot(s.p[i - 1u]) || s.p[i - 1u] == '>'));
      if (!bad_prev) {
        uint32_t r = end;
        while (r < s.n && is_ws(s.p[r])) ++r;
        if (r + 1u < s.n && ((s.p[r] == '+' && s.p[r + 1u] == '+') ||
                             (s.p[r] == '-' && s.p[r + 1u] == '-'))) {
          return true;
        }
      }
    }
    // 4. Assign (opaqueWriteRe only): (?<![0-9A-Za-z_.>*)])(?<!\*\s)v\s*(?:<<|>>|[-+*/%&|^])?=(?!=)
    if (check_assign) {
      bool bad_prev = (i > 0u && (is_word_or_dot(s.p[i - 1u]) || s.p[i - 1u] == '>' ||
                                  s.p[i - 1u] == '*' || s.p[i - 1u] == ')')) ||
                      (i >= 2u && s.p[i - 2u] == '*' && is_ws(s.p[i - 1u]));
      if (!bad_prev) {
        uint32_t r = end;
        while (r < s.n && is_ws(s.p[r])) ++r;
        if (r < s.n) {
          uint32_t op_end = r;
          if (r + 1u < s.n && ((s.p[r] == '<' && s.p[r + 1u] == '<') ||
                               (s.p[r] == '>' && s.p[r + 1u] == '>'))) {
            op_end = r + 2u;
          } else if (s.p[r] == '-' || s.p[r] == '+' || s.p[r] == '*' || s.p[r] == '/' ||
                     s.p[r] == '%' || s.p[r] == '&' || s.p[r] == '|' || s.p[r] == '^') {
            op_end = r + 1u;
          }
          if (op_end < s.n && s.p[op_end] == '=' &&
              (op_end + 1u >= s.n || s.p[op_end + 1u] != '=')) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

bool has_opaque_write(Str code_no_and, Str v) { return scan_opaque_impl(code_no_and, v, true); }
bool has_non_assign_opaque(Str code_no_and, Str v) { return scan_opaque_impl(code_no_and, v, false); }

bool has_addr_of(Str s, Str v) {
  if (v.empty() || s.n < v.n + 1u) return false;
  for (uint32_t i = 0u; i + v.n <= s.n; ++i) {
    if (s.p[i] != v.p[0] || !bytes_eq(s.p + i, v.p, v.n)) continue;
    uint32_t end = i + v.n;
    if ((i > 0u && is_ident_char(s.p[i - 1u])) || (end < s.n && is_ident_char(s.p[end]))) continue;
    uint32_t q = i;
    while (q > 0u && (is_ws(s.p[q - 1u]) || s.p[q - 1u] == '(')) --q;
    if (q >= 1u && s.p[q - 1u] == '&' && (q == 1u || s.p[q - 2u] != '&')) {
      uint32_t r = end;
      while (r < s.n && is_ws(s.p[r])) ++r;
      if (r >= s.n || (s.p[r] != '&' && s.p[r] != '=')) return true;
    }
  }
  return false;
}

// --- U32 / cast / safety predicates ---

bool is_u32_rhs(Str rhs, uint32_t depth) {
  if (depth > 8u) return false;
  Str s = rhs.trim();
  if (s.empty()) return false;
  // 1 & 2: (u32/u16/u8)(...) or (u32/u16/u8)ID(...) or (u32/u16/u8)(ID|HEX|DEC)
  if (s.p[0] == '(') {
    int32_t cp = s.find_char(')', 1u);
    if (cp > 1) {
      Str ct = s.slice(1u, static_cast<uint32_t>(cp));
      if (is_u32_narrow_cast_type(ct)) {
        uint32_t p = static_cast<uint32_t>(cp) + 1u;
        while (p < s.n && is_ws(s.p[p])) ++p;
        if (p < s.n) {
          if (s.p[p] == '(') return is_closed_paren(s, p);
          if (is_ident_start(s.p[p])) {
            uint32_t id_e = p;
            while (id_e < s.n && is_ident_char(s.p[id_e])) ++id_e;
            if (id_e == s.n) return true;
            uint32_t q = id_e;
            while (q < s.n && is_ws(s.p[q])) ++q;
            if (q < s.n && s.p[q] == '(') return is_closed_paren(s, q);
          }
          // Numeric literal after cast
          uint64_t dummy = 0u;
          if (parse_u64_lit_val(s.slice(p, s.n), &dummy, nullptr, nullptr, true)) return true;
        }
      }
    }
  }
  // 3: *(u32/u16/u8 *)(...) or *(u32/u16/u8 *)ID
  if (s.n >= 5u && s.p[0] == '*' && s.p[1] == '(') {
    int32_t cp = s.find_char(')', 2u);
    if (cp > 2) {
      Str inside = s.slice(2u, static_cast<uint32_t>(cp)).trim();
      if (!inside.empty() && inside.p[inside.n - 1u] == '*') {
        Str base_t = inside.slice(0u, inside.n - 1u).trim();
        if (is_u32_narrow_cast_type(base_t)) {
          uint32_t p = static_cast<uint32_t>(cp) + 1u;
          while (p < s.n && is_ws(s.p[p])) ++p;
          if (p < s.n) {
            if (s.p[p] == '(') return is_closed_paren(s, p);
            if (is_plain_ident(s.slice(p, s.n))) return true;
          }
        }
      }
    }
  }
  // 4: integer literal <= 0xFFFFFFFF
  {
    uint64_t val = 0u;
    if (parse_u64_lit_val(s, &val, nullptr, nullptr, true)) {
      if (val <= 0xFFFFFFFFULL) return true;
    }
  }
  // 5: ((...) | ID) & LIT where LIT <= 0xFFFFFFFF
  {
    uint32_t p = 0u;
    bool lhs_ok = false;
    if (s.p[0] == '(') {
      int32_t cp = s.find_char(')', 1u);
      if (cp > 1) { p = static_cast<uint32_t>(cp) + 1u; lhs_ok = true; }
    } else if (is_ident_start(s.p[0])) {
      while (p < s.n && is_ident_char(s.p[p])) ++p;
      lhs_ok = true;
    }
    if (lhs_ok) {
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p < s.n && s.p[p] == '&' && (p + 1u >= s.n || s.p[p + 1u] != '&')) {
        ++p;
        while (p < s.n && is_ws(s.p[p])) ++p;
        uint64_t mv = 0u;
        if (parse_u64_lit_val(s.slice(p, s.n), &mv, nullptr, nullptr, true) && mv <= 0xFFFFFFFFULL) {
          return true;
        }
      }
    }
  }
  // 6: ternary (depth 0 '?' once, first ':')
  {
    Str inner = s;
    while (inner.n >= 2u && inner.p[0] == '(' && is_closed_paren(inner, 0u)) {
      inner = inner.slice(1u, inner.n - 1u).trim();
    }
    int32_t d = 0, q_idx = -1, c_idx = -1;
    uint32_t q_cnt = 0u;
    for (uint32_t i = 0u; i < inner.n; ++i) {
      char ch = inner.p[i];
      if (ch == '(') ++d;
      else if (ch == ')') --d;
      else if (d == 0) {
        if (ch == '?') { ++q_cnt; q_idx = static_cast<int32_t>(i); }
        else if (ch == ':' && q_idx >= 0 && c_idx < 0) { c_idx = static_cast<int32_t>(i); }
      }
    }
    if (q_cnt == 1u && q_idx > 0 && c_idx > q_idx) {
      if (is_u32_rhs(inner.slice(static_cast<uint32_t>(q_idx) + 1u, static_cast<uint32_t>(c_idx)), depth + 1u) &&
          is_u32_rhs(inner.slice(static_cast<uint32_t>(c_idx) + 1u, inner.n), depth + 1u)) {
        return true;
      }
    }
  }
  return false;
}

static bool extract_trailing_paren_type(Str before, Str* out_type) {
  uint32_t e = before.n;
  while (e > 0u && is_ws(before.p[e - 1u])) --e;
  if (e < 3u || before.p[e - 1u] != ')') return false;
  uint32_t s = e - 1u;
  while (s > 0u && before.p[s - 1u] != '(') --s;
  if (s == 0u || before.p[s - 1u] != '(') return false;
  *out_type = before.slice(s, e - 1u).trim();
  return !out_type->empty();
}

bool is_low32_cast_before(Str before) {
  Str t;
  if (!extract_trailing_paren_type(before, &t)) return false;
  if (t.eq_c("uint32_t") || t.eq_c("int32_t") || t.eq_c("uint32") || t.eq_c("int32") ||
      t.eq_c("int") || t.eq_c("uint16_t") || t.eq_c("int16_t") || t.eq_c("uint16") ||
      t.eq_c("int16") || t.eq_c("uint8_t") || t.eq_c("int8_t") || t.eq_c("uint8") || t.eq_c("int8")) {
    return true;
  }
  if (t.starts_with_c("unsigned")) {
    uint32_t p = 8u;
    if (p < t.n && is_ws(t.p[p])) {
      while (p < t.n && is_ws(t.p[p])) ++p;
      return t.slice(p, t.n).eq_c("int");
    }
  }
  return false;
}

bool is_uintptr_cast_before(Str before) {
  Str t;
  if (!extract_trailing_paren_type(before, &t)) return false;
  return t.eq_c("uintptr_t");
}

bool is_explicit_int_cast_before(Str before) {
  Str t;
  if (!extract_trailing_paren_type(before, &t)) return false;
  uint32_t p = 0u;
  if (t.starts_with_c("unsigned")) {
    uint32_t q = 8u;
    if (q < t.n && is_ws(t.p[q])) { while (q < t.n && is_ws(t.p[q])) ++q; p = q; }
  } else if (t.starts_with_c("signed")) {
    uint32_t q = 6u;
    if (q < t.n && is_ws(t.p[q])) { while (q < t.n && is_ws(t.p[q])) ++q; p = q; }
  }
  Str rest = t.slice(p, t.n);
  if (rest.starts_with_c("long")) {
    if (rest.n == 4u) return true;
    uint32_t q = 4u;
    if (is_ws(rest.p[q])) {
      while (q < rest.n && is_ws(rest.p[q])) ++q;
      return rest.slice(q, rest.n).eq_c("long");
    }
    return false;
  }
  static constexpr const char* kT[] = {
    "uint8", "uint8_t", "uint16", "uint16_t", "uint32", "uint32_t", "uint64", "uint64_t",
    "int8", "int8_t", "int16", "int16_t", "int32", "int32_t", "int64", "int64_t",
    "__int8", "__int16", "__int32", "__int64",
    "uintptr_t", "intptr_t", "size_t", "int", "short", "char",
  };
  for (uint32_t i = 0u; i < sizeof(kT) / sizeof(kT[0]); ++i) {
    if (rest.eq_c(kT[i])) return true;
  }
  return false;
}

bool is_use_wrapped_by_cast(Str code, uint32_t at, uint32_t len, uint8_t cast_kind) {
  uint32_t s = at, e = at + len;
  for (;;) {
    uint32_t ls = s, re = e;
    while (ls > 0u && code.p[ls - 1u] == ' ') --ls;
    while (re < code.n && code.p[re] == ' ') ++re;
    if (ls > 0u && code.p[ls - 1u] == '(' && re < code.n && code.p[re] == ')') {
      s = ls - 1u;
      e = re + 1u;
    } else break;
  }
  Str before = code.slice(0u, s);
  bool cast_ok = false;
  if (cast_kind == 0u) cast_ok = is_low32_cast_before(before);
  else if (cast_kind == 1u) cast_ok = is_uintptr_cast_before(before);
  else cast_ok = is_explicit_int_cast_before(before);
  if (!cast_ok) return false;
  uint32_t q = e;
  while (q < code.n && is_ws(code.p[q])) ++q;
  if (q < code.n) {
    char c = code.p[q];
    if (c == '.' || c == '[' || c == '(') return false;
    if (q + 1u < code.n && ((c == '-' && code.p[q + 1u] == '>') ||
                            (c == '+' && code.p[q + 1u] == '+') ||
                            (c == '-' && code.p[q + 1u] == '-'))) {
      return false;
    }
  }
  return true;
}

bool is_u32_ring_wrapped_use(Str code, uint32_t at) {
  // ^[A-Za-z_]\w*\s*=\s*\((?:uint32_t|uint32|unsigned\s+int)\)\s*\((.+)\);$
  if (code.n < 10u || code.p[code.n - 1u] != ';') return false;
  uint32_t p = 0u;
  if (!is_ident_start(code.p[p])) return false;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=' || (p + 1u < code.n && code.p[p + 1u] == '=')) return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  int32_t cp = code.find_char(')', p + 1u);
  if (cp < 0) return false;
  if (!is_u32_cast_type_str(code.slice(p + 1u, static_cast<uint32_t>(cp)))) return false;
  p = static_cast<uint32_t>(cp) + 1u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  uint32_t open_idx = p;
  if (!is_closed_paren(code.slice(0u, code.n - 1u), open_idx)) return false;
  uint32_t semi_idx = code.n - 2u;
  if (at <= open_idx || at >= semi_idx) return false;
  Str inner = code.slice(open_idx + 1u, semi_idx);
  if (inner.empty() || has_general_call(inner)) return false;
  for (uint32_t i = 0u; i < inner.n; ++i) {
    char c = inner.p[i];
    if (c == '/' || c == '%' || c == '?' || c == '~' || c == '>') return false;
    if (c == '<') {
      if (i + 1u < inner.n && inner.p[i + 1u] == '<') {
        uint32_t q = i + 2u;
        while (q < inner.n && is_ws(inner.p[q])) ++q;
        uint32_t ns = q;
        while (q < inner.n && is_digit(inner.p[q])) ++q;
        uint32_t ds = q;
        while (q < inner.n && (inner.p[q] == 'u' || inner.p[q] == 'U' || inner.p[q] == 'l' || inner.p[q] == 'L')) ++q;
        if (ds == ns || (q < inner.n && is_ident_char(inner.p[q]))) return false;
        uint64_t sh = 0u;
        if (!parse_u64_lit_val(inner.slice(ns, ds), &sh, nullptr, nullptr) || sh >= 32ULL) return false;
        ++i; // skip second '<'
      } else {
        return false;
      }
    }
  }
  return true;
}

bool is_low32_masked_use(Str code, uint32_t at, uint32_t len) {
  uint32_t s = at, e = at + len;
  for (;;) {
    uint32_t ls = s, re = e;
    while (ls > 0u && code.p[ls - 1u] == ' ') --ls;
    while (re < code.n && code.p[re] == ' ') ++re;
    if (ls > 0u && code.p[ls - 1u] == '(' && re < code.n && code.p[re] == ')') {
      s = ls - 1u;
      e = re + 1u;
    } else break;
  }
  Str before = code.slice(0u, s).trim();
  Str after = code.slice(e, code.n).trim();
  auto ends_delim = [](Str b) -> bool {
    if (b.empty()) return true;
    char c = b.p[b.n - 1u];
    return c == '(' || c == ',' || c == '=' || c == '?' || c == ':' || c == '!' || c == '&' || c == '|' || c == '^';
  };
  // Case 1: & MASK (<= 0xFFFFFFFF)
  if (ends_delim(before) && after.n >= 2u && after.p[0] == '&' && after.p[1] != '&') {
    uint32_t q = 1u;
    while (q < after.n && is_ws(after.p[q])) ++q;
    uint32_t ms = q;
    if (q + 2u <= after.n && after.p[q] == '0' && (after.p[q + 1u] == 'x' || after.p[q + 1u] == 'X')) {
      q += 2u;
      while (q < after.n && is_hex(after.p[q])) ++q;
    } else {
      while (q < after.n && is_digit(after.p[q])) ++q;
    }
    while (q < after.n && (after.p[q] == 'u' || after.p[q] == 'U' || after.p[q] == 'l' || after.p[q] == 'L')) ++q;
    uint32_t r = q;
    while (r < after.n && is_ws(after.p[r])) ++r;
    auto rparen_followed_by_widening_op = [&](uint32_t rp_pos) -> bool {
      uint32_t t = rp_pos;
      while (t < after.n && (after.p[t] == ')' || is_ws(after.p[t]))) ++t;
      if (t >= after.n) return false;
      char tc = after.p[t];
      if (tc == '<' && t + 1u < after.n && after.p[t + 1u] == '<') return true;
      if (tc == '+' || tc == '-' || tc == '*' || tc == '/' || tc == '%') return true;
      return false;
    };
    bool mask_end_ok = (r == after.n) ||
                       ((after.p[r] == ')' && !rparen_followed_by_widening_op(r)) ||
                        after.p[r] == '&' || after.p[r] == '|' ||
                        after.p[r] == '^' || after.p[r] == '?' || after.p[r] == ':' ||
                        after.p[r] == ',' || after.p[r] == ';');
    if (q > ms && mask_end_ok) {
      uint64_t mv = 0u;
      if (parse_u64_lit_val(after.slice(ms, q), &mv, nullptr, nullptr) && mv <= 0xFFFFFFFFULL) return true;
    }
  }
  // Case 2: (v >> k) & MASK where k < 32 and (MASK << k) <= 0xFFFFFFFF
  if (!before.empty() && before.p[before.n - 1u] == '(' && after.starts_with_c(">>")) {
    uint32_t q = 2u;
    while (q < after.n && is_ws(after.p[q])) ++q;
    uint32_t ks = q;
    while (q < after.n && is_digit(after.p[q])) ++q;
    uint32_t kd = q;
    while (q < after.n && (after.p[q] == 'u' || after.p[q] == 'U' || after.p[q] == 'l' || after.p[q] == 'L')) ++q;
    if (kd > ks) {
      uint64_t k = 0u;
      if (parse_u64_lit_val(after.slice(ks, kd), &k, nullptr, nullptr) && k < 32ULL) {
        while (q < after.n && is_ws(after.p[q])) ++q;
        if (q < after.n && after.p[q] == ')') {
          ++q;
          while (q < after.n && is_ws(after.p[q])) ++q;
          if (q < after.n && after.p[q] == '&' && (q + 1u >= after.n || after.p[q + 1u] != '&')) {
            ++q;
            while (q < after.n && is_ws(after.p[q])) ++q;
            uint32_t ms = q;
            if (q + 2u <= after.n && after.p[q] == '0' && (after.p[q + 1u] == 'x' || after.p[q + 1u] == 'X')) {
              q += 2u;
              while (q < after.n && is_hex(after.p[q])) ++q;
            } else {
              while (q < after.n && is_digit(after.p[q])) ++q;
            }
            while (q < after.n && (after.p[q] == 'u' || after.p[q] == 'U' || after.p[q] == 'l' || after.p[q] == 'L')) ++q;
            uint32_t r = q;
            while (r < after.n && is_ws(after.p[r])) ++r;
            bool mask_end_ok = (r == after.n) || (after.p[r] == ')' || after.p[r] == '&' || after.p[r] == '|' ||
                                                  after.p[r] == '^' || after.p[r] == '?' || after.p[r] == ':' ||
                                                  after.p[r] == ',' || after.p[r] == ';');
            if (q > ms && mask_end_ok) {
              uint64_t mv = 0u;
              if (parse_u64_lit_val(after.slice(ms, q), &mv, nullptr, nullptr) &&
                  mv <= 0xFFFFFFFFULL && ((mv << k) <= 0xFFFFFFFFULL)) {
                return true;
              }
            }
          }
        }
      }
    }
  }
  return false;
}

bool is_narrow_store_rhs_use(Str code, uint32_t at, uint32_t len) {
  Str after = code.slice(at + len, code.n).trim();
  if (!after.eq_c(";")) return false;
  Str before = code.slice(0u, at).trim();
  // ^\*\((?:(?:unsigned|signed)\s+)?(?:uint(?:8|16|32)(?:_t)?|int(?:8|16|32)(?:_t)?|__int(?:8|16|32)|_DWORD|_WORD|_BYTE|int|short|char)\s*\*\)\s*[^=]+=\s*(?:\([^()]+\)\s*)?$
  if (before.n < 6u || before.p[0] != '*' || before.p[1] != '(') return false;
  int32_t cp = before.find_char(')', 2u);
  if (cp < 3) return false;
  Str inside = before.slice(2u, static_cast<uint32_t>(cp)).trim();
  if (inside.empty() || inside.p[inside.n - 1u] != '*') return false;
  Str bt = inside.slice(0u, inside.n - 1u).trim();
  if (bt.starts_with_c("unsigned")) {
    uint32_t q = 8u;
    if (q < bt.n && is_ws(bt.p[q])) { while (q < bt.n && is_ws(bt.p[q])) ++q; bt = bt.slice(q, bt.n); }
  } else if (bt.starts_with_c("signed")) {
    uint32_t q = 6u;
    if (q < bt.n && is_ws(bt.p[q])) { while (q < bt.n && is_ws(bt.p[q])) ++q; bt = bt.slice(q, bt.n); }
  }
  bool bt_ok = bt.eq_c("uint8") || bt.eq_c("uint8_t") || bt.eq_c("uint16") || bt.eq_c("uint16_t") ||
               bt.eq_c("uint32") || bt.eq_c("uint32_t") || bt.eq_c("int8") || bt.eq_c("int8_t") ||
               bt.eq_c("int16") || bt.eq_c("int16_t") || bt.eq_c("int32") || bt.eq_c("int32_t") ||
               bt.eq_c("__int8") || bt.eq_c("__int16") || bt.eq_c("__int32") ||
               bt.eq_c("_DWORD") || bt.eq_c("_WORD") || bt.eq_c("_BYTE") ||
               bt.eq_c("int") || bt.eq_c("short") || bt.eq_c("char");
  if (!bt_ok) return false;
  uint32_t p = static_cast<uint32_t>(cp) + 1u;
  int32_t eq = before.find_char('=', p);
  if (eq <= static_cast<int32_t>(p)) return false;
  if (static_cast<uint32_t>(eq) + 1u < before.n && before.p[eq + 1] == '=') return false;
  // Check non-empty [^=]+ before '='
  Str lhs_rest = before.slice(p, static_cast<uint32_t>(eq)).trim();
  if (lhs_rest.empty()) return false;
  Str tail = before.slice(static_cast<uint32_t>(eq) + 1u, before.n).trim();
  if (tail.empty()) return true;
  if (tail.p[0] == '(' && tail.p[tail.n - 1u] == ')') {
    for (uint32_t i = 1u; i + 1u < tail.n; ++i) {
      if (tail.p[i] == '(' || tail.p[i] == ')') return false;
    }
    return tail.n > 2u;
  }
  return false;
}

bool is_use_safe_as_u32(Str code, uint32_t at, uint32_t len) {
  if (is_use_wrapped_by_cast(code, at, len, 2u)) return true;
  if (is_narrow_store_rhs_use(code, at, len)) return true;
  Str before = code.slice(0u, at).trim();
  Str after = code.slice(at + len, code.n).trim();
  // Shift right by < 32
  if (after.starts_with_c(">>")) {
    uint32_t q = 2u;
    while (q < after.n && is_ws(after.p[q])) ++q;
    uint32_t ns = q;
    while (q < after.n && is_digit(after.p[q])) ++q;
    uint32_t ds = q;
    while (q < after.n && (after.p[q] == 'u' || after.p[q] == 'U' || after.p[q] == 'l' || after.p[q] == 'L')) ++q;
    uint32_t r = q;
    while (r < after.n && is_ws(after.p[r])) ++r;
    auto rparen_followed_by_widening_op = [&](uint32_t rp_pos) -> bool {
      uint32_t t = rp_pos;
      while (t < after.n && (after.p[t] == ')' || is_ws(after.p[t]))) ++t;
      if (t >= after.n) return false;
      char tc = after.p[t];
      if (tc == '<' && t + 1u < after.n && after.p[t + 1u] == '<') return true;
      if (tc == '+' || tc == '-' || tc == '*' || tc == '/' || tc == '%') return true;
      return false;
    };
    bool sh_end_ok = (r == after.n) ||
                     ((after.p[r] == ')' && !rparen_followed_by_widening_op(r)) ||
                      after.p[r] == '&' || after.p[r] == '|' ||
                      after.p[r] == '^' || after.p[r] == ',' || after.p[r] == ';');
    if (ds > ns && sh_end_ok) {
      uint64_t sh = 0u;
      if (parse_u64_lit_val(after.slice(ns, ds), &sh, nullptr, nullptr) && sh < 32ULL) {
        if (before.empty()) return true;
        char bc = before.p[before.n - 1u];
        if (bc == '(' || bc == '=' || bc == ',' || bc == '&' || bc == '|' || bc == '^' || bc == '?' || bc == ':' || bc == '!') {
          return true;
        }
      }
    }
  }
  // Compare with non-negative 32-bit constant
  {
    bool op_ok = false;
    uint32_t q = 0u;
    if (after.starts_with_c("==") || after.starts_with_c("!=") || after.starts_with_c("<=") || after.starts_with_c(">=")) {
      op_ok = true; q = 2u;
    } else if (!after.empty() && (after.p[0] == '<' || after.p[0] == '>')) {
      if (after.n < 2u || after.p[1] != after.p[0]) { op_ok = true; q = 1u; }
    }
    if (op_ok) {
      while (q < after.n && is_ws(after.p[q])) ++q;
      uint32_t ns = q;
      if (q + 2u <= after.n && after.p[q] == '0' && (after.p[q + 1u] == 'x' || after.p[q + 1u] == 'X')) {
        q += 2u;
        while (q < after.n && is_hex(after.p[q])) ++q;
      } else {
        while (q < after.n && is_digit(after.p[q])) ++q;
      }
      uint32_t suf_s = q;
      while (q < after.n && (after.p[q] == 'u' || after.p[q] == 'U' || after.p[q] == 'l' || after.p[q] == 'L')) ++q;
      if (suf_s > ns) {
        uint32_t r = q;
        while (r < after.n && is_ws(after.p[r])) ++r;
        bool term_ok = (r == after.n) || (after.p[r] == ')' || after.p[r] == '&' || after.p[r] == '|' ||
                                          after.p[r] == '?' || after.p[r] == ':' || after.p[r] == ',' || after.p[r] == ';');
        if (term_ok) {
          uint64_t val = 0u;
          bool has_l = false, has_u = false;
          if (parse_u64_lit_val(after.slice(ns, q), &val, &has_l, &has_u) && !has_l) {
            uint64_t lim = has_u ? 0xFFFFFFFFULL : 0x7FFFFFFFULL;
            if (val <= lim) {
              if (before.empty()) return true;
              char bc = before.p[before.n - 1u];
              if (bc == '(' || bc == '?' || bc == '&' || bc == '|' || bc == '!') {
                return true;
              }
            }
          }
        }
      }
    }
  }
  // Truthiness test: (if|while|switch) ( !? v ) or && / || !? v
  {
    bool after_bool = (!after.empty() && (after.p[0] == ')' ||
                       after.starts_with_c("&&") || after.starts_with_c("||")));
    if (after_bool) {
      Str b = before;
      if (!b.empty() && b.p[b.n - 1u] == '!') {
        b = b.slice(0u, b.n - 1u).trim();
      }
      if (b.ends_with_c("&&") || b.ends_with_c("||")) return true;
      if (!b.empty() && b.p[b.n - 1u] == '(') {
        Str b2 = b.slice(0u, b.n - 1u).trim();
        // ends with word if|while|switch
        auto ends_kw = [](Str s, const char* kw, uint32_t kwn) -> bool {
          return s.n >= kwn && bytes_eq(s.p + s.n - kwn, kw, kwn) &&
                 (s.n == kwn || !is_ident_char(s.p[s.n - kwn - 1u]));
        };
        if (ends_kw(b2, "if", 2u) || ends_kw(b2, "while", 5u) || ends_kw(b2, "switch", 6u)) {
          return true;
        }
      }
    }
  }
  if (is_u32_ring_wrapped_use(code, at)) return true;
  if (is_low32_masked_use(code, at, len)) return true;
  return false;
}

bool is_pure_dead_def(const CfgNode& n) {
  if (n.kind != NK_STMT || n.def_vid == kNoId) return false;
  if (n.def_kind == DK_PLAIN) {
    bool self_ref = false;
    for (uint32_t i = 0u; i < n.uses.len; ++i) {
      if (n.uses[i].vid == n.def_vid) { self_ref = true; break; }
    }
    if (!self_ref) return false;
  } else if (n.def_kind == DK_UPDATE) {
    // Reject /= and %=
    if (n.rhs.p) {
      // Check code in caller? No, JS checks n.r.code for /[/%]=/
      // We handle /= and %= in classify or pass code; wait: check rhs? No, /= is in code before rhs!
      // We'll reject /= and %= in caller using live[n.live_idx].code as well!
    }
  } else {
    return false;
  }
  if (n.rhs.empty()) return n.def_kind == DK_UPDATE;
  Str r = n.rhs;
  if (has_general_call(r)) return false;
  for (uint32_t i = 0u; i < r.n; ++i) {
    char c = r.p[i];
    if (c == '/' || c == '%' || c == '[') return false;
    if (c == '-' && i + 1u < r.n && r.p[i + 1u] == '>') return false;
    if (c == '+' && i + 1u < r.n && r.p[i + 1u] == '+') return false;
    if (c == '-' && i + 1u < r.n && r.p[i + 1u] == '-') return false;
    // Pointer deref or cast: *\s*\( or (\s*[^)]*\*\s*) or ^\s*\* or [(,=?:!&|^~+\-*/%<>]\s*\*
    if (c == '*') {
      uint32_t q = i + 1u;
      while (q < r.n && is_ws(r.p[q])) ++q;
      if (q < r.n && r.p[q] == '(') return false;
      if (q < r.n && r.p[q] == ')') {
        for (int32_t b = static_cast<int32_t>(i) - 1; b >= 0; --b) {
          if (r.p[b] == ')') break;
          if (r.p[b] == '(') return false;
        }
      }
      uint32_t p = i;
      while (p > 0u && is_ws(r.p[p - 1u])) --p;
      if (p == 0u) return false;
      char pc = r.p[p - 1u];
      if (pc == '(' || pc == ',' || pc == '=' || pc == '?' || pc == ':' || pc == '!' ||
          pc == '&' || pc == '|' || pc == '^' || pc == '~' || pc == '+' || pc == '-' ||
          pc == '*' || pc == '/' || pc == '%' || pc == '<' || pc == '>') {
        return false;
      }
    }
    // Assignment including <<= and >>= (exclude ==, !=, single <=, single >=)
    if (c == '=') {
      bool next_eq = (i + 1u < r.n && r.p[i + 1u] == '=');
      bool prev_eq_bang = (i > 0u && (r.p[i - 1u] == '=' || r.p[i - 1u] == '!'));
      bool prev_le_ge = (i > 0u && ((r.p[i - 1u] == '<' && (i < 2u || r.p[i - 2u] != '<')) ||
                                    (r.p[i - 1u] == '>' && (i < 2u || r.p[i - 2u] != '>'))));
      if (!next_eq && !prev_eq_bang && !prev_le_ge) return false;
    }
  }
  // volatile or asm word
  for (uint32_t i = 0u; i < r.n; ++i) {
    if (!is_ident_start(r.p[i]) || (i > 0u && is_ident_char(r.p[i - 1u]))) continue;
    uint32_t st = i;
    while (i < r.n && is_ident_char(r.p[i])) ++i;
    Str w = r.slice(st, i);
    if (w.eq_c("volatile") || w.eq_c("asm") || w.eq_c("__asm__")) return false;
  }
  return true;
}

bool is_narrow_deref_load_rhs(Str rhs) {
  Str s = rhs.trim();
  if (s.n < 6u || s.p[0] != '*' || s.p[1] != '(') return false;
  int32_t cp = s.find_char(')', 2u);
  if (cp < 3) return false;
  Str inside = s.slice(2u, static_cast<uint32_t>(cp)).trim();
  if (inside.empty() || inside.p[inside.n - 1u] != '*') return false;
  Str bt = inside.slice(0u, inside.n - 1u).trim();
  if (bt.starts_with_c("unsigned")) {
    uint32_t q = 8u;
    if (q < bt.n && is_ws(bt.p[q])) { while (q < bt.n && is_ws(bt.p[q])) ++q; bt = bt.slice(q, bt.n); }
  } else if (bt.starts_with_c("signed")) {
    uint32_t q = 6u;
    if (q < bt.n && is_ws(bt.p[q])) { while (q < bt.n && is_ws(bt.p[q])) ++q; bt = bt.slice(q, bt.n); }
  }
  return bt.eq_c("uint8") || bt.eq_c("uint8_t") || bt.eq_c("uint16") || bt.eq_c("uint16_t") ||
         bt.eq_c("uint32") || bt.eq_c("uint32_t") || bt.eq_c("int8") || bt.eq_c("int8_t") ||
         bt.eq_c("int16") || bt.eq_c("int16_t") || bt.eq_c("int32") || bt.eq_c("int32_t") ||
         bt.eq_c("__int8") || bt.eq_c("__int16") || bt.eq_c("__int32") ||
         bt.eq_c("_DWORD") || bt.eq_c("_WORD") || bt.eq_c("_BYTE") ||
         bt.eq_c("int") || bt.eq_c("short") || bt.eq_c("char") || bt.eq_c("float");
}

bool has_uint32_cr_decl(Str rhs) {
  // \buint32_t\s+__cr\b
  int32_t pos = 0;
  while (pos >= 0 && static_cast<uint32_t>(pos) < rhs.n) {
    int32_t f = rhs.slice(static_cast<uint32_t>(pos), rhs.n).find_c("uint32_t");
    if (f < 0) return false;
    uint32_t at = static_cast<uint32_t>(pos + f);
    if (at == 0u || !is_ident_char(rhs.p[at - 1u])) {
      uint32_t q = at + 8u;
      if (q < rhs.n && is_ws(rhs.p[q])) {
        while (q < rhs.n && is_ws(rhs.p[q])) ++q;
        if (q + 4u <= rhs.n && bytes_eq(rhs.p + q, "__cr", 4u) &&
            (q + 4u == rhs.n || !is_ident_char(rhs.p[q + 4u]))) {
          return true;
        }
      }
    }
    pos = static_cast<int32_t>(at + 8u);
  }
  return false;
}

bool has_deref_before_uintptr(Str code, uint32_t at, uint32_t len) {
  uint32_t s = at, e = at + len;
  for (;;) {
    uint32_t ls = s, re = e;
    while (ls > 0u && code.p[ls - 1u] == ' ') --ls;
    while (re < code.n && code.p[re] == ' ') ++re;
    if (ls > 0u && code.p[ls - 1u] == '(' && re < code.n && code.p[re] == ')') {
      s = ls - 1u; e = re + 1u;
    } else break;
  }
  // Check if code[0..s] ends with *\s*(\s*[^()]*\*\s*)\s*(?:\(\s*)*\(\s*uintptr_t\s*\)\s*\(?$
  Str b = code.slice(0u, s).trim();
  if (!b.empty() && b.p[b.n - 1u] == '(') b = b.slice(0u, b.n - 1u).trim();
  if (!is_uintptr_cast_before(b)) return false;
  // Strip (uintptr_t)
  uint32_t p = b.n;
  while (p > 0u && b.p[p - 1u] != '(') --p;
  if (p == 0u) return false;
  b = b.slice(0u, p - 1u).trim();
  // Strip optional '('s
  while (!b.empty() && b.p[b.n - 1u] == '(') b = b.slice(0u, b.n - 1u).trim();
  // Now must end with *( ... * )
  if (b.n < 4u || b.p[b.n - 1u] != ')') return false;
  uint32_t cp = b.n - 1u;
  uint32_t op = cp;
  while (op > 0u && b.p[op - 1u] != '(') {
    if (b.p[op - 1u] == ')') return false;
    --op;
  }
  if (op < 2u || b.p[op - 1u] != '(' || b.p[op - 2u] != '*') return false;
  Str inside = b.slice(op, cp).trim();
  return !inside.empty() && inside.p[inside.n - 1u] == '*';
}

bool is_zero_eq_compare_use(Str code, uint32_t at, uint32_t len) {
  Str before = code.slice(0u, at).trim();
  Str after = code.slice(at + len, code.n).trim();
  if (!before.empty()) {
    char bc = before.p[before.n - 1u];
    if (bc != '(' && bc != '?' && bc != '&' && bc != '|' && bc != '!') return false;
  }
  if (!(after.starts_with_c("==") || after.starts_with_c("!="))) return false;
  uint32_t q = 2u;
  while (q < after.n && is_ws(after.p[q])) ++q;
  if (q >= after.n || after.p[q] != '0') return false;
  ++q;
  while (q < after.n && (after.p[q] == 'u' || after.p[q] == 'U' || after.p[q] == 'l' || after.p[q] == 'L')) ++q;
  while (q < after.n && is_ws(after.p[q])) ++q;
  if (q == after.n) return true;
  char c = after.p[q];
  return c == ')' || c == '&' || c == '|' || c == '?' || c == ':' || c == ',' || c == ';';
}

bool is_bare_call_arg_use(Str code, uint32_t at, uint32_t len) {
  Str after = code.slice(at + len, code.n).trim();
  if (after.empty() || (after.p[0] != ',' && after.p[0] != ')')) return false;
  Str before = code.slice(0u, at).trim();
  if (before.empty() || (before.p[before.n - 1u] != '(' && before.p[before.n - 1u] != ',')) return false;
  // /[A-Za-z0-9_]\s*\([^;]*$/ on before
  int32_t semi = -1;
  for (uint32_t i = before.n; i > 0u; --i) {
    if (before.p[i - 1u] == ';') { semi = static_cast<int32_t>(i - 1u); break; }
  }
  uint32_t start = semi >= 0 ? static_cast<uint32_t>(semi + 1) : 0u;
  for (uint32_t i = start; i < before.n; ++i) {
    if (before.p[i] == '(') {
      uint32_t q = i;
      while (q > start && is_ws(before.p[q - 1u])) --q;
      if (q > start && is_ident_char(before.p[q - 1u])) return true;
    }
  }
  return false;
}

bool is_array_elem_store_stmt(Str code) {
  // ^[A-Za-z_][A-Za-z0-9_]*\s*\[[^\]]+\]\s*=(?!=)
  uint32_t p = 0u;
  if (p >= code.n || !is_ident_start(code.p[p])) return false;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '[') return false;
  ++p;
  uint32_t bs = p;
  while (p < code.n && code.p[p] != ']') ++p;
  if (p == bs || p >= code.n || code.p[p] != ']') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p < code.n && code.p[p] == '=' && (p + 1u >= code.n || code.p[p + 1u] != '=');
}

// --- CFG builder & statement classification ---

namespace {

static uint32_t mk_node(WebsCtx& ctx, int32_t live_idx, NodeKind kind) {
  if (ctx.nodes.len >= kMaxCfgNodes) {
    ctx.bailed = true;
    return kNoId;
  }
  uint32_t id = ctx.nodes.len;
  CfgNode n{};
  n.id = id;
  n.live_idx = live_idx;
  n.kind = kind;
  n.def_kind = DK_NONE;
  n.def_vid = kNoId;
  n.def_at = -1;
  n.copy_src_vid = kNoId;
  if (!ctx.nodes.push(ctx.arena, n)) {
    ctx.bailed = true;
    return kNoId;
  }
  return id;
}

static void classify_node(WebsCtx& ctx, uint32_t nid) {
  CfgNode& n = ctx.nodes[nid];
  if (n.live_idx < 0) return;
  Str code = ctx.live[static_cast<uint32_t>(n.live_idx)].code;
  bool has_eq = (code.find_char('=') >= 0);
  bool has_inc_dec = (code.find_c("++") >= 0 || code.find_c("--") >= 0);

  uint32_t def_vid = kNoId;
  Str def_name = {nullptr, 0u};
  uint32_t rhs_start = 0u;

  if (has_eq) {
    // 1. Simple assign: ^ID\s*=(?!=)\s*(.+);$
    bool matched_simple = false;
    if (code.n >= 4u && is_ident_start(code.p[0]) && code.p[code.n - 1u] == ';') {
      uint32_t p = 0u;
      while (p < code.n && is_ident_char(code.p[p])) ++p;
      Str lhs = code.slice(0u, p);
      uint32_t eqp = p;
      while (eqp < code.n && is_ws(code.p[eqp])) ++eqp;
      if (eqp < code.n && code.p[eqp] == '=' && (eqp + 1u >= code.n || code.p[eqp + 1u] != '=')) {
        uint32_t rs = eqp + 1u;
        while (rs < code.n && is_ws(code.p[rs])) ++rs;
        if (rs < code.n - 1u) {
          matched_simple = true;
          uint32_t vid = ctx.find_var(lhs);
          if (vid != kNoId && ctx.vars[vid].tracked) {
            def_vid = vid;
            def_name = lhs;
            n.def_kind = DK_PLAIN;
            n.rhs = code.slice(rs, code.n - 1u);
            rhs_start = eqp + 1u;
            n.def_at = 0;

            Str cp_d, cp_s, cp_cast;
            if (match_plain_copy(code, &cp_d, &cp_s) && !cp_d.eq(cp_s)) {
              uint32_t sv = ctx.find_var(cp_s);
              if (sv != kNoId && ctx.vars[sv].tracked) {
                n.copy_src_vid = sv;
              } else if (!is_c_non_var_ident(cp_s) && !cp_s.starts_with_c("global_") && !cp_s.starts_with_c("__")) {
                n.copy_extern_src = cp_s;
              }
            } else if (match_u32_copy(code, &cp_d, &cp_s)) {
              uint32_t sv = ctx.find_var(cp_s);
              if (cp_d.eq(cp_s)) {
                if (sv != kNoId && ctx.vars[sv].tracked) {
                  n.copy_flags |= CF_COPY_U32;
                }
              } else if (sv != kNoId && ctx.vars[sv].tracked) {
                n.copy_src_vid = sv;
                n.copy_flags |= CF_COPY_U32;
              } else if (!is_c_non_var_ident(cp_s) && !cp_s.starts_with_c("global_") && !cp_s.starts_with_c("__")) {
                n.copy_extern_src = cp_s;
                n.copy_flags |= CF_COPY_U32;
              }
            } else if (match_cast_copy(code, &cp_d, &cp_cast, &cp_s) && !cp_d.eq(cp_s)) {
              uint32_t sv = ctx.find_var(cp_s);
              if (sv != kNoId && ctx.vars[sv].tracked) {
                Str c_dst = ctx.vars[vid].decl_canon;
                Str c_src = ctx.vars[sv].decl_canon;
                Str c_cast = canon_type(ctx.arena, cp_cast);
                if (!c_dst.empty() && c_dst.eq(c_src) && c_cast.eq(c_dst)) {
                  n.copy_src_vid = sv;
                  n.copy_flags |= CF_COPY_IDENT_CAST;
                } else if (c_dst.eq_c("i32") && c_src.eq_c("u64") && (c_cast.eq_c("i32") || c_cast.eq_c("u32"))) {
                  n.copy_src_vid = sv;
                  n.copy_flags |= CF_COPY_U32;
                } else {
                  uint8_t wd = ctx.vars[vid].int_width;
                  uint8_t ws = ctx.vars[sv].int_width;
                  if (wd > 0u && ws > 0u && wd < ws && c_cast.eq(c_dst)) {
                    n.copy_src_vid = sv;
                    n.copy_flags |= CF_COPY_LOW32_ONLY;
                  }
                }
              }
            }
          }
        }
      }
    }
    // 2. Compound assign: ^ID\s*(?:[-+*/%&|^]|<<|>>)=\s*(.+);$
    if (!matched_simple && code.n >= 5u && is_ident_start(code.p[0]) && code.p[code.n - 1u] == ';') {
      uint32_t p = 0u;
      while (p < code.n && is_ident_char(code.p[p])) ++p;
      Str lhs = code.slice(0u, p);
      uint32_t q = p;
      while (q < code.n && is_ws(code.p[q])) ++q;
      uint32_t op_e = q;
      if (q + 1u < code.n && ((code.p[q] == '<' && code.p[q + 1u] == '<') ||
                              (code.p[q] == '>' && code.p[q + 1u] == '>'))) {
        op_e = q + 2u;
      } else if (q < code.n && (code.p[q] == '-' || code.p[q] == '+' || code.p[q] == '*' ||
                                code.p[q] == '/' || code.p[q] == '%' || code.p[q] == '&' ||
                                code.p[q] == '|' || code.p[q] == '^')) {
        op_e = q + 1u;
      }
      if (op_e > q && op_e < code.n && code.p[op_e] == '=') {
        uint32_t rs = op_e + 1u;
        while (rs < code.n && is_ws(code.p[rs])) ++rs;
        if (rs < code.n - 1u) {
          uint32_t vid = ctx.find_var(lhs);
          if (vid != kNoId && ctx.vars[vid].tracked) {
            def_vid = vid;
            def_name = lhs;
            n.def_kind = DK_UPDATE;
            n.rhs = code.slice(rs, code.n - 1u);
            n.def_at = 0;
          }
        }
      }
    }
    // 3. Block-end assign: ^(\{[\s\S]*;\s*)(ID)\s*=(?!=)\s*(__[A-Za-z0-9_]+);\s*\}$
    if (def_vid == kNoId && code.n >= 10u && code.p[0] == '{' && code.p[code.n - 1u] == '}') {
      uint32_t e = code.n - 1u;
      while (e > 0u && is_ws(code.p[e - 1u])) --e;
      if (e > 0u && code.p[e - 1u] == ';') {
        --e; // before trailing ';'
        uint32_t rhs_e = e;
        while (e > 0u && is_ident_char(code.p[e - 1u])) --e;
        Str brhs = code.slice(e, rhs_e);
        if (brhs.n >= 3u && brhs.starts_with_c("__")) {
          uint32_t eqp = e;
          while (eqp > 0u && is_ws(code.p[eqp - 1u])) --eqp;
          if (eqp > 0u && code.p[eqp - 1u] == '=' && (eqp < 2u || code.p[eqp - 2u] != '=')) {
            uint32_t le = eqp - 1u;
            while (le > 0u && is_ws(code.p[le - 1u])) --le;
            uint32_t ls = le;
            while (ls > 0u && is_ident_char(code.p[ls - 1u])) --ls;
            Str lhs = code.slice(ls, le);
            if (!lhs.empty() && is_ident_start(lhs.p[0])) {
              uint32_t semi = ls;
              while (semi > 0u && is_ws(code.p[semi - 1u])) --semi;
              if (semi > 0u && code.p[semi - 1u] == ';') {
                uint32_t vid = ctx.find_var(lhs);
                if (vid != kNoId && ctx.vars[vid].tracked) {
                  def_vid = vid;
                  def_name = lhs;
                  n.def_kind = DK_BLOCK;
                  n.rhs = code.slice(0u, ls);
                  n.def_at = static_cast<int32_t>(ls);
                }
              }
            }
          }
        }
      }
    }
  } else if (has_inc_dec && code.n >= 4u && code.p[code.n - 1u] == ';') {
    // ^(?:(?:\+\+|--)\s*ID|ID\s*(?:\+\+|--));$
    Str body = code.slice(0u, code.n - 1u);
    Str lhs = {nullptr, 0u};
    int32_t at = -1;
    if (body.starts_with_c("++") || body.starts_with_c("--")) {
      uint32_t p = 2u;
      while (p < body.n && is_ws(body.p[p])) ++p;
      if (is_plain_ident(body.slice(p, body.n))) {
        lhs = body.slice(p, body.n);
        at = static_cast<int32_t>(p);
      }
    } else if (body.ends_with_c("++") || body.ends_with_c("--")) {
      Str t = body.slice(0u, body.n - 2u).trim();
      if (is_plain_ident(t)) {
        lhs = t;
        at = 0;
      }
    }
    if (!lhs.empty()) {
      uint32_t vid = ctx.find_var(lhs);
      if (vid != kNoId && ctx.vars[vid].tracked) {
        def_vid = vid;
        def_name = lhs;
        n.def_kind = DK_UPDATE;
        n.def_at = at;
      }
    }
  }

  // Scan identifiers
  AVec<IdentOcc> occs;
  idents_in(ctx.arena, code, occs);
  AVec<uint32_t> seen_tracked;
  AVec<Str> seen_extern;
  for (uint32_t i = 0u; i < occs.len; ++i) {
    Str nm = occs[i].name;
    uint32_t at = occs[i].at;
    uint32_t vid = ctx.find_var(nm);
    if (vid != kNoId && ctx.vars[vid].tracked) {
      bool dup = false;
      for (uint32_t k = 0u; k < seen_tracked.len; ++k) if (seen_tracked[k] == vid) { dup = true; break; }
      if (!dup) seen_tracked.push(ctx.arena, vid);

      if (vid == def_vid) {
        if (n.def_kind == DK_PLAIN && at < rhs_start) continue;
        if ((n.def_kind == DK_UPDATE || n.def_kind == DK_BLOCK) && static_cast<int32_t>(at) == n.def_at) continue;
      }
      n.uses.push(ctx.arena, UseRef{vid, static_cast<int32_t>(at), -1, 0u});
    } else if (!is_c_non_var_ident(nm) && !nm.starts_with_c("__")) {
      bool dup = false;
      for (uint32_t k = 0u; k < seen_extern.len; ++k) if (seen_extern[k].eq(nm)) { dup = true; break; }
      if (!dup) seen_extern.push(ctx.arena, nm);
    }
  }
  if (def_vid != kNoId) {
    n.def_vid = def_vid;
    if (n.def_kind == DK_UPDATE) {
      n.uses.push(ctx.arena, UseRef{def_vid, -1, -1, 1u});
    }
  }

  if (has_general_call(code) || (def_vid == kNoId && !code.empty() && code.p[0] == '*')) {
    ctx.has_any_call_or_store = true;
  }

  if (has_eq || has_inc_dec || code.find_char('&') >= 0) {
    Str code_no_and = mask_logical_and(ctx.arena, code);
    Str rhs_no_and = n.rhs.empty() ? Str{nullptr, 0u} : mask_logical_and(ctx.arena, n.rhs);
    // Check memStore: !defName && codeNoAnd[0] == '*'
    Str mem_lhs = {nullptr, 0u}, mem_rhs = {nullptr, 0u};
    bool is_mem_store = false;
    if (def_vid == kNoId && !code_no_and.empty() && code_no_and.p[0] == '*' && code_no_and.p[code_no_and.n - 1u] == ';') {
      // Match JS ^([^=]+?)\s*(?:<<|>>|[-+*/%&|^])?=(?!=)\s*(.+);$ — strictly at the FIRST '='
      int32_t eq_pos = code_no_and.find_char('=', 1u);
      if (eq_pos > 0) {
        uint32_t k = static_cast<uint32_t>(eq_pos);
        bool next_eq = (k + 1u < code_no_and.n && code_no_and.p[k + 1u] == '=');
        bool is_le_ge = (code_no_and.p[k - 1u] == '<' && (k < 2u || code_no_and.p[k - 2u] != '<')) ||
                        (code_no_and.p[k - 1u] == '>' && (k < 2u || code_no_and.p[k - 2u] != '>'));
        if (!next_eq && code_no_and.p[k - 1u] != '!' && !is_le_ge) {
          uint32_t le = k;
          if (le >= 2u && ((code_no_and.p[le - 2u] == '<' && code_no_and.p[le - 1u] == '<') ||
                           (code_no_and.p[le - 2u] == '>' && code_no_and.p[le - 1u] == '>'))) {
            le -= 2u;
          } else if (le >= 1u && (code_no_and.p[le - 1u] == '-' || code_no_and.p[le - 1u] == '+' ||
                                  code_no_and.p[le - 1u] == '*' || code_no_and.p[le - 1u] == '/' ||
                                  code_no_and.p[le - 1u] == '%' || code_no_and.p[le - 1u] == '&' ||
                                  code_no_and.p[le - 1u] == '|' || code_no_and.p[le - 1u] == '^')) {
            le -= 1u;
          }
          mem_lhs = code_no_and.slice(0u, le);
          mem_rhs = code_no_and.slice(k + 1u, code_no_and.n - 1u);
          is_mem_store = !mem_lhs.empty() && !mem_rhs.empty();
        }
      }
    }
    for (uint32_t i = 0u; i < seen_tracked.len; ++i) {
      uint32_t vid = seen_tracked[i];
      Str vn = ctx.vars[vid].name;
      bool bad = false;
      if (vid == def_vid) {
        bad = !rhs_no_and.empty() && has_opaque_write(rhs_no_and, vn);
      } else if (is_mem_store) {
        bad = has_non_assign_opaque(mem_lhs, vn) || has_opaque_write(mem_rhs, vn);
      } else {
        bad = has_opaque_write(code_no_and, vn);
      }
      if (bad) {
        ctx.vars[vid].tracked = 0u;
        ctx.vars[vid].split_var = 0u;
      }
    }
    for (uint32_t i = 0u; i < seen_extern.len; ++i) {
      if (has_opaque_write(code_no_and, seen_extern[i])) {
        ctx.extern_writes.insert(ctx.arena, seen_extern[i]);
      }
    }
  }
}

static void classify_for_node(WebsCtx& ctx, uint32_t nid, Str init_s, Str cond_s, Str step_s) {
  CfgNode& n = ctx.nodes[nid];
  Str code = ctx.live[static_cast<uint32_t>(n.live_idx)].code;
  AVec<IdentOcc> occs;
  idents_in(ctx.arena, code, occs);
  AVec<uint32_t> seen_tracked;
  AVec<Str> seen_extern;
  for (uint32_t i = 0u; i < occs.len; ++i) {
    Str nm = occs[i].name;
    uint32_t vid = ctx.find_var(nm);
    if (vid != kNoId && ctx.vars[vid].tracked) {
      bool dup = false;
      for (uint32_t k = 0u; k < seen_tracked.len; ++k) if (seen_tracked[k] == vid) { dup = true; break; }
      if (!dup) seen_tracked.push(ctx.arena, vid);
      n.uses.push(ctx.arena, UseRef{vid, static_cast<int32_t>(occs[i].at), -1, 0u});
    } else if (!is_c_non_var_ident(nm) && !nm.starts_with_c("__")) {
      bool dup = false;
      for (uint32_t k = 0u; k < seen_extern.len; ++k) if (seen_extern[k].eq(nm)) { dup = true; break; }
      if (!dup) seen_extern.push(ctx.arena, nm);
    }
  }
  if (has_general_call(code)) ctx.has_any_call_or_store = true;
  Str init_m = mask_logical_and(ctx.arena, init_s);
  Str cond_m = mask_logical_and(ctx.arena, cond_s);
  Str step_m = mask_logical_and(ctx.arena, step_s);

  AVec<uint32_t> written_in_loop;
  for (uint32_t i = 0u; i < seen_tracked.len; ++i) {
    uint32_t vid = seen_tracked[i];
    Str vn = ctx.vars[vid].name;
    if (has_addr_of(init_m, vn) || has_addr_of(cond_m, vn) || has_addr_of(step_m, vn) ||
        has_opaque_write(cond_m, vn)) {
      ctx.vars[vid].tracked = 0u;
      ctx.vars[vid].split_var = 0u;
      continue;
    }
    if (has_opaque_write(init_m, vn) || has_opaque_write(step_m, vn)) {
      written_in_loop.push(ctx.arena, vid);
      ctx.vars[vid].split_var = 0u;
    }
  }
  if (written_in_loop.len == 1u) {
    uint32_t lv = written_in_loop[0];
    n.def_vid = lv;
    n.def_kind = DK_UPDATE;
    n.def_at = -1;
    n.uses.push(ctx.arena, UseRef{lv, -1, -1, 1u});
  } else if (written_in_loop.len > 1u) {
    for (uint32_t i = 0u; i < written_in_loop.len; ++i) {
      ctx.vars[written_in_loop[i]].tracked = 0u;
      ctx.vars[written_in_loop[i]].split_var = 0u;
    }
  }
  if (seen_extern.len > 0u) {
    Str code_m = mask_logical_and(ctx.arena, code);
    for (uint32_t i = 0u; i < seen_extern.len; ++i) {
      if (has_opaque_write(code_m, seen_extern[i])) {
        ctx.extern_writes.insert(ctx.arena, seen_extern[i]);
      }
    }
  }
}

struct LoopFrame {
  uint32_t test_id;
  AVec<uint32_t> breaks;
  AVec<uint32_t> continues;
};

struct BuildRes {
  uint32_t entry; // kNoId if empty
  AVec<uint32_t> open;
};

static inline bool in_block(const LiveRec& r, uint32_t level) {
  return r.indent > level || match_label_stmt(r.code, nullptr);
}

static void push_unique(VolatileArena& arena, AVec<uint32_t>& vec, uint32_t v) {
  for (uint32_t i = 0u; i < vec.len; ++i) if (vec[i] == v) return;
  vec.push(arena, v);
}

static BuildRes build_region(WebsCtx& ctx, uint32_t from, uint32_t to, uint32_t level,
                             AVec<LoopFrame>& loops, uint32_t depth) {
  BuildRes res{};
  res.entry = kNoId;
  if (depth > kMaxBuildDepth || ctx.bailed || ctx.arena.oom) {
    ctx.bailed = true;
    return res;
  }

  auto link = [&](uint32_t nid) {
    if (res.entry == kNoId) res.entry = nid;
    else if (res.open.len == 0u) ctx.orphans.push(ctx.arena, nid);
    for (uint32_t i = 0u; i < res.open.len; ++i) {
      ctx.nodes[res.open[i]].succ.push(ctx.arena, nid);
    }
    res.open.len = 0u;
  };

  uint32_t k = from;
  while (k < to) {
    if (ctx.bailed || ctx.arena.oom) return res;
    const LiveRec& r = ctx.live[k];
    Str code = r.code;

    // 1. Label
    Str lbl;
    if (match_label_stmt(code, &lbl) && r.indent <= level) {
      if (ctx.label_map.find(lbl) != kNoId) { ctx.bailed = true; return res; }
      uint32_t n = mk_node(ctx, static_cast<int32_t>(k), NK_LABEL);
      if (ctx.bailed) return res;
      ctx.label_map.insert(ctx.arena, lbl, n);
      ctx.labels.push(ctx.arena, LabelEntry{lbl, n});
      link(n);
      res.open.push(ctx.arena, n);
      ++k;
      continue;
    }

    // 2. Indent check
    if (r.indent != level) { ctx.bailed = true; return res; }

    // 3. goto L;
    if (match_goto_stmt(code, &lbl)) {
      uint32_t n = mk_node(ctx, static_cast<int32_t>(k), NK_GOTO);
      if (ctx.bailed) return res;
      link(n);
      ctx.gotos.push(ctx.arena, GotoEdge{n, lbl});
      ++k;
      continue;
    }

    // 4. Jump-table switch
    if (match_switch_head(code)) {
      uint32_t e = k + 1u;
      while (e < to && in_block(ctx.live[e], level)) ++e;
      if (e >= to || ctx.live[e].indent != level || !ctx.live[e].code.eq_c("}") || e <= k + 1u) {
        ctx.bailed = true; return res;
      }
      uint32_t head = mk_node(ctx, static_cast<int32_t>(k), NK_COND);
      if (ctx.bailed) return res;
      classify_node(ctx, head);
      link(head);
      bool has_default = false;
      bool falls_through = false;
      for (uint32_t j = k + 1u; j < e; ++j) {
        const LiveRec& cr = ctx.live[j];
        if (cr.indent != level + 1u) { ctx.bailed = true; return res; }
        Str c = cr.code;
        Str tgt;
        if (match_case_goto(c, &tgt)) {
          ctx.gotos.push(ctx.arena, GotoEdge{head, tgt});
        } else if (match_default_goto(c, &tgt)) {
          has_default = true;
          ctx.gotos.push(ctx.arena, GotoEdge{head, tgt});
        } else if (match_case_ret(c)) {
          uint32_t rn = mk_node(ctx, static_cast<int32_t>(j), NK_STMT);
          if (ctx.bailed) return res;
          classify_node(ctx, rn);
          ctx.nodes[head].succ.push(ctx.arena, rn);
          ctx.nodes[rn].succ.push(ctx.arena, 0u); // EXIT
        } else if (match_default_ret(c)) {
          has_default = true;
          uint32_t rn = mk_node(ctx, static_cast<int32_t>(j), NK_STMT);
          if (ctx.bailed) return res;
          classify_node(ctx, rn);
          ctx.nodes[head].succ.push(ctx.arena, rn);
          ctx.nodes[rn].succ.push(ctx.arena, 0u); // EXIT
        } else if (match_case_break(c)) {
          falls_through = true;
        } else if (match_default_break(c)) {
          has_default = true;
          falls_through = true;
        } else {
          ctx.bailed = true; return res;
        }
      }
      if (!has_default || falls_through) res.open.push(ctx.arena, head);
      k = e + 1u;
      continue;
    }

    // 5. if / else if / else chain
    if (is_if_head_brace(code)) {
      uint32_t head = mk_node(ctx, static_cast<int32_t>(k), NK_COND);
      if (ctx.bailed) return res;
      classify_node(ctx, head);
      link(head);
      AVec<uint32_t> ends;
      uint32_t cur = head;
      uint32_t j = k + 1u;
      for (;;) {
        uint32_t e = j;
        while (e < to && in_block(ctx.live[e], level)) ++e;
        if (e >= to || ctx.live[e].indent != level) { ctx.bailed = true; return res; }
        BuildRes part = build_region(ctx, j, e, level + 1u, loops, depth + 1u);
        if (ctx.bailed) return res;
        if (part.entry == kNoId) {
          ends.push(ctx.arena, cur);
        } else {
          ctx.nodes[cur].succ.push(ctx.arena, part.entry);
          for (uint32_t pi = 0u; pi < part.open.len; ++pi) ends.push(ctx.arena, part.open[pi]);
        }
        Str closer = ctx.live[e].code;
        if (closer.eq_c("}")) {
          ends.push(ctx.arena, cur);
          k = e + 1u;
          break;
        }
        if (is_else_open_brace(closer)) {
          uint32_t ee = e + 1u;
          while (ee < to && in_block(ctx.live[ee], level)) ++ee;
          if (ee >= to || ctx.live[ee].indent != level || !ctx.live[ee].code.eq_c("}")) {
            ctx.bailed = true; return res;
          }
          BuildRes epart = build_region(ctx, e + 1u, ee, level + 1u, loops, depth + 1u);
          if (ctx.bailed) return res;
          if (epart.entry == kNoId) {
            ends.push(ctx.arena, cur);
          } else {
            ctx.nodes[cur].succ.push(ctx.arena, epart.entry);
            for (uint32_t pi = 0u; pi < epart.open.len; ++pi) ends.push(ctx.arena, epart.open[pi]);
          }
          k = ee + 1u;
          break;
        }
        if (is_else_if_head_brace(closer)) {
          uint32_t h2 = mk_node(ctx, static_cast<int32_t>(e), NK_COND);
          if (ctx.bailed) return res;
          classify_node(ctx, h2);
          ctx.nodes[cur].succ.push(ctx.arena, h2);
          cur = h2;
          j = e + 1u;
          continue;
        }
        ctx.bailed = true; return res;
      }
      for (uint32_t ei = 0u; ei < ends.len; ++ei) push_unique(ctx.arena, res.open, ends[ei]);
      continue;
    }

    // 6. for (...) {
    Str for_inner;
    if (match_for_head(code, &for_inner)) {
      uint32_t e = k + 1u;
      while (e < to && in_block(ctx.live[e], level)) ++e;
      if (e >= to || ctx.live[e].indent != level || !ctx.live[e].code.eq_c("}") || e <= k + 1u) {
        ctx.bailed = true; return res;
      }
      Str parts[3];
      if (!split_for_header(for_inner, parts)) { ctx.bailed = true; return res; }
      if (match_for_decl_init(parts[0].trim())) { ctx.bailed = true; return res; }
      uint32_t test = mk_node(ctx, static_cast<int32_t>(k), NK_FOR);
      if (ctx.bailed) return res;
      classify_for_node(ctx, test, parts[0], parts[1], parts[2]);
      LoopFrame lf{};
      lf.test_id = test;
      if (!loops.push(ctx.arena, lf)) { ctx.bailed = true; return res; }
      BuildRes body = build_region(ctx, k + 1u, e, level + 1u, loops, depth + 1u);
      LoopFrame done_lf = loops[loops.len - 1u];
      --loops.len;
      if (ctx.bailed) return res;
      link(test);
      ctx.nodes[test].succ.push(ctx.arena, body.entry != kNoId ? body.entry : test);
      for (uint32_t i = 0u; i < body.open.len; ++i) ctx.nodes[body.open[i]].succ.push(ctx.arena, test);
      for (uint32_t i = 0u; i < done_lf.continues.len; ++i) ctx.nodes[done_lf.continues[i]].succ.push(ctx.arena, test);
      Str cond_t = parts[1].trim();
      if (!cond_t.empty() && !cond_t.eq_c("1")) res.open.push(ctx.arena, test);
      for (uint32_t i = 0u; i < done_lf.breaks.len; ++i) res.open.push(ctx.arena, done_lf.breaks[i]);
      k = e + 1u;
      continue;
    }

    // 7. while / do
    if (is_while_head_brace(code) || is_do_open_brace(code)) {
      bool is_do = is_do_open_brace(code);
      uint32_t e = k + 1u;
      while (e < to && in_block(ctx.live[e], level)) ++e;
      if (e >= to || ctx.live[e].indent != level) { ctx.bailed = true; return res; }
      Str closer = ctx.live[e].code;
      if (is_do ? !is_do_while_close(closer) : !closer.eq_c("}")) {
        ctx.bailed = true; return res;
      }
      uint32_t test = mk_node(ctx, static_cast<int32_t>(is_do ? e : k), NK_COND);
      if (ctx.bailed) return res;
      classify_node(ctx, test);
      LoopFrame lf{};
      lf.test_id = test;
      if (!loops.push(ctx.arena, lf)) { ctx.bailed = true; return res; }
      BuildRes body = build_region(ctx, k + 1u, e, level + 1u, loops, depth + 1u);
      LoopFrame done_lf = loops[loops.len - 1u];
      --loops.len;
      if (ctx.bailed) return res;
      if (is_do) {
        uint32_t start = body.entry != kNoId ? body.entry : test;
        link(start);
        for (uint32_t i = 0u; i < body.open.len; ++i) ctx.nodes[body.open[i]].succ.push(ctx.arena, test);
        for (uint32_t i = 0u; i < done_lf.continues.len; ++i) ctx.nodes[done_lf.continues[i]].succ.push(ctx.arena, test);
        ctx.nodes[test].succ.push(ctx.arena, start);
        res.open.push(ctx.arena, test);
        for (uint32_t i = 0u; i < done_lf.breaks.len; ++i) res.open.push(ctx.arena, done_lf.breaks[i]);
      } else {
        link(test);
        ctx.nodes[test].succ.push(ctx.arena, body.entry != kNoId ? body.entry : test);
        for (uint32_t i = 0u; i < body.open.len; ++i) ctx.nodes[body.open[i]].succ.push(ctx.arena, test);
        for (uint32_t i = 0u; i < done_lf.continues.len; ++i) ctx.nodes[done_lf.continues[i]].succ.push(ctx.arena, test);
        if (!is_while_one_head(code)) res.open.push(ctx.arena, test);
        for (uint32_t i = 0u; i < done_lf.breaks.len; ++i) res.open.push(ctx.arena, done_lf.breaks[i]);
      }
      k = e + 1u;
      continue;
    }

    // 8. Normal statements
    bool is_default_colon = false;
    if (code.starts_with_c("default")) {
      uint32_t dp = 7u;
      while (dp < code.n && is_ws(code.p[dp])) ++dp;
      if (dp < code.n && code.p[dp] == ':') is_default_colon = true;
    }
    if (code.empty() || code.p[code.n - 1u] == '{' || code.p[0] == '}' ||
        (code.starts_with_c("case") && code.n > 4u && !is_ident_char(code.p[4])) ||
        is_default_colon) {
      ctx.bailed = true; return res;
    }
    uint32_t n = mk_node(ctx, static_cast<int32_t>(k), NK_STMT);
    if (ctx.bailed) return res;
    classify_node(ctx, n);
    link(n);
    Str ig_tgt;
    if (match_if_goto(code, &ig_tgt)) {
      ctx.gotos.push(ctx.arena, GotoEdge{n, ig_tgt});
      res.open.push(ctx.arena, n);
    } else if (match_if_break(code)) {
      if (loops.len == 0u) { ctx.bailed = true; return res; }
      loops[loops.len - 1u].breaks.push(ctx.arena, n);
      res.open.push(ctx.arena, n);
    } else if (match_if_cont(code)) {
      if (loops.len == 0u) { ctx.bailed = true; return res; }
      loops[loops.len - 1u].continues.push(ctx.arena, n);
      res.open.push(ctx.arena, n);
    } else if (match_if_ret(code)) {
      ctx.nodes[n].succ.push(ctx.arena, 0u); // EXIT
      res.open.push(ctx.arena, n);
    } else if (code.starts_with_c("return") && (code.n == 6u || !is_ident_char(code.p[6]))) {
      ctx.nodes[n].succ.push(ctx.arena, 0u); // EXIT
    } else if (code.eq_c("break;")) {
      if (loops.len == 0u) { ctx.bailed = true; return res; }
      loops[loops.len - 1u].breaks.push(ctx.arena, n);
    } else if (code.eq_c("continue;")) {
      if (loops.len == 0u) { ctx.bailed = true; return res; }
      loops[loops.len - 1u].continues.push(ctx.arena, n);
    } else {
      res.open.push(ctx.arena, n);
    }
    ++k;
  }
  return res;
}

constexpr uint32_t kMaxHiddenEntryEdges = 200000u;

// Edges into code that no visible jump reaches: the cases of an unresolved
// `br xN` and exception landing pads.
//
// REG-IDA-HIDDEN-ENTRY-CALLS: in `x19 = a1; ... __asm("br x9"); goto L;
// x0 = x19; goto M;` the read of x19 is entered from `br x9`. Without an edge
// it had no reaching definition, so the write was renamed and the read was
// left on a name that nothing sets. With no `br`, any statement may be the
// entry (the unwinder enters at a call), so every reached node gets the edge.
// Mirror: linkHiddenEntries in js/decompiler/ida-webs.js.
bool link_hidden_entries(WebsCtx& ctx) {
  if (ctx.orphans.len == 0u) return true;
  const uint32_t n = ctx.nodes.len;
  uint8_t* seen = ctx.arena.alloc_zero<uint8_t>(n);
  uint32_t* work = ctx.arena.alloc_n<uint32_t>(n);
  if (!seen || !work) return false;
  auto reach = [&](uint32_t from) {
    uint32_t sp = 0u;
    seen[from] = 1u;
    work[sp++] = from;
    while (sp > 0u) {
      const CfgNode& u = ctx.nodes[work[--sp]];
      for (uint32_t i = 0u; i < u.succ.len; ++i) {
        const uint32_t s = u.succ[i];
        if (!seen[s]) { seen[s] = 1u; work[sp++] = s; }
      }
    }
  };
  reach(1u);
  AVec<uint32_t> sources;
  auto collect = [&](bool only_asm) {
    for (uint32_t i = 0u; i < n; ++i) {
      if (!seen[i] || ctx.nodes[i].live_idx < 0) continue;
      Str code = ctx.live[static_cast<uint32_t>(ctx.nodes[i].live_idx)].code;
      const bool is_asm = code.starts_with_c("__asm") && (code.n == 5u || !is_ident_char(code.p[5]));
      if (!only_asm || is_asm) sources.push(ctx.arena, i);
    }
  };
  collect(true);
  if (sources.len == 0u) collect(false);
  for (uint32_t k = 0u; k < ctx.orphans.len; ++k) {
    const uint32_t o = ctx.orphans[k];
    if (seen[o]) continue;
    if (static_cast<uint64_t>(sources.len) * ctx.orphans.len > kMaxHiddenEntryEdges) {
      ctx.bailed = true;
      return false;
    }
    for (uint32_t i = 0u; i < sources.len; ++i) ctx.nodes[sources[i]].succ.push(ctx.arena, o);
    if (ctx.arena.oom) return false;
    reach(o);
  }
  return !ctx.arena.oom;
}

}  // namespace

bool build_webs_cfg(WebsCtx& ctx) {
  // Step 1: find declaration block end
  uint32_t decl_end = 0u;
  while (decl_end < ctx.live.len) {
    const LiveRec& r = ctx.live[decl_end];
    if (r.indent != ctx.body_indent) break;
    if (!(r.is_decl || match_scalar_decl(r.code, nullptr, nullptr, nullptr) ||
          match_array_decl(r.code) || match_cpp_scoped_decl(r.code))) {
      break;
    }
    ++decl_end;
  }
  ctx.decl_end = decl_end;

  // Step 2: seed tracked/splitVars with all candidates, then collect scalar decls
  uint32_t tracked_cnt = 0u;
  for (uint32_t i = 0u; i < ctx.cand_list.len; ++i) {
    Str cn = ctx.cand_list[i];
    uint32_t vid = ctx.add_var(cn);
    if (vid == kNoId) return false;
    VarInfo& vi = ctx.vars[vid];
    if (!vi.tracked) {
      vi.tracked = 1u;
      ++tracked_cnt;
    }
    vi.split_var = 1u;
    vi.is_stack_slot = is_stack_local_name(cn, nullptr) ? 1u : 0u;
  }
  for (uint32_t i = 0u; i < decl_end; ++i) {
    Str ty, nm, init;
    if (!match_scalar_decl(ctx.live[i].code, &ty, &nm, &init)) continue;
    if (nm.starts_with_c("__")) continue;
    uint32_t vid = ctx.add_var(nm);
    if (vid == kNoId) return false;
    VarInfo& vi = ctx.vars[vid];
    Str ty_t = norm_type(ctx.arena, ty);
    if (ctx.arena.oom) return false;
    vi.decl_type = ty_t;
    vi.decl_canon = canon_type(ctx.arena, ty_t);
    vi.decl_live_idx = static_cast<int32_t>(i);
    if (!vi.tracked) {
      vi.tracked = 1u;
      ++tracked_cnt;
    }
    vi.split_var = ctx.cand_set.has(nm) ? 1u : 0u;
    vi.is_u32_or_narrow = is_u32_or_narrow_type_str(ty_t) ? 1u : 0u;
    vi.is_stack_slot = is_stack_local_name(nm, nullptr) ? 1u : 0u;
    vi.canon_is_narrow = is_narrow_int_canon(vi.decl_canon) ? 1u : 0u;
    vi.int_width = int_width_of_canon(vi.decl_canon);

    if (!init.empty()) {
      Str init_t = init.trim();
      Str pid = extract_param_init_ident(init_t);
      uint32_t pvid = pid.empty() ? kNoId : ctx.find_var(pid);
      if (!pid.empty() && (pvid == kNoId || ctx.vars[pvid].decl_type.empty())) {
        vi.decl_is_param_init = 1u;
        ctx.param_names.insert(ctx.arena, pid);
        if (!is_abi_param_or_sp(pid)) {
          if (is_plain_ident(init_t) && vi.int_width > 0u) {
            vi.decl_param_init = pid;
          } else if (vi.decl_canon.eq_c("u64")) {
            Str ppid;
            if (match_ptr_param_init(init_t, &ppid) && ppid.eq(pid)) {
              vi.decl_ptr_param_init = pid;
            }
          }
        }
      }
    }
  }
  if (tracked_cnt == 0u) return false;

  // Step 3: reject variables with opaque writes / addr-of in decl initializers
  AVec<IdentOcc> occs;
  for (uint32_t i = 0u; i < decl_end; ++i) {
    Str c = ctx.live[i].code;
    int32_t eq = c.find_char('=');
    if (eq < 0) continue;
    Str rhs = mask_logical_and(ctx.arena, c.slice(static_cast<uint32_t>(eq) + 1u, c.n));
    idents_in(ctx.arena, rhs, occs);
    for (uint32_t k = 0u; k < occs.len; ++k) {
      uint32_t vid = ctx.find_var(occs[k].name);
      if (vid != kNoId && ctx.vars[vid].tracked && has_opaque_write(rhs, ctx.vars[vid].name)) {
        ctx.vars[vid].tracked = 0u;
        ctx.vars[vid].split_var = 0u;
      }
    }
  }
  bool any_tracked = false;
  for (uint32_t i = 0u; i < ctx.vars.len; ++i) if (ctx.vars[i].tracked) { any_tracked = true; break; }
  if (!any_tracked) return false;

  // Step 4: create EXIT=0 and ENTRY=1
  mk_node(ctx, -1, NK_EXIT);
  mk_node(ctx, -1, NK_ENTRY);
  if (ctx.bailed || ctx.arena.oom) return false;

  // Step 5: build CFG from [decl_end .. live.len)
  AVec<LoopFrame> loops;
  BuildRes top = build_region(ctx, decl_end, ctx.live.len, ctx.body_indent, loops, 0u);
  if (ctx.bailed || ctx.arena.oom) return false;

  // Step 6: resolve gotos
  for (uint32_t i = 0u; i < ctx.gotos.len; ++i) {
    uint32_t tid = ctx.label_map.find(ctx.gotos[i].target);
    if (tid == kNoId) { ctx.bailed = true; return false; }
    ctx.nodes[ctx.gotos[i].node_id].succ.push(ctx.arena, tid);
  }
  ctx.nodes[1u].succ.push(ctx.arena, top.entry != kNoId ? top.entry : 0u);
  for (uint32_t i = 0u; i < top.open.len; ++i) {
    ctx.nodes[top.open[i]].succ.push(ctx.arena, 0u);
  }

  if (!link_hidden_entries(ctx)) return false;

  // Step 7: check tracked non-empty & filter dropped vars from all nodes
  any_tracked = false;
  for (uint32_t i = 0u; i < ctx.vars.len; ++i) if (ctx.vars[i].tracked) { any_tracked = true; break; }
  if (!any_tracked) return false;

  for (uint32_t ni = 0u; ni < ctx.nodes.len; ++ni) {
    CfgNode& n = ctx.nodes[ni];
    if (n.def_vid != kNoId && !ctx.vars[n.def_vid].tracked) {
      n.def_vid = kNoId;
      n.def_kind = DK_NONE;
      n.copy_src_vid = kNoId;
      n.copy_flags = CF_NONE;
      n.copy_extern_src = {nullptr, 0u};
    }
    if (n.copy_src_vid != kNoId && !ctx.vars[n.copy_src_vid].tracked) {
      n.copy_src_vid = kNoId;
      n.copy_flags = CF_NONE;
    }
    uint32_t w = 0u;
    for (uint32_t ui = 0u; ui < n.uses.len; ++ui) {
      if (ctx.vars[n.uses[ui].vid].tracked) n.uses[w++] = n.uses[ui];
    }
    n.uses.len = w;
  }
  return !ctx.arena.oom;
}

}  // namespace hex_webs
