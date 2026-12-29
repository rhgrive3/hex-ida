#include "ida_style_common.hpp"

namespace hex_style {

namespace {

// ============================================================================
// Internal Helpers (Zero libc, zero __builtin_memcmp, zero __int128)
// ============================================================================

struct IntTypeMeta {
  const char* name;
  uint32_t    name_len;
  uint8_t     w;
  bool        s;
  const char* mem;
};

// Sorted by name_len descending to match JS INT_TYPE_ALT alternation order.
static const IntTypeMeta kIntTypes[] = {
  {"uintptr_t", 9u, 64u,  false, "_QWORD"},
  {"intptr_t",  8u, 64u,  true,  "__int64"},
  {"uint16_t",  8u, 16u,  false, "_WORD"},
  {"uint32_t",  8u, 32u,  false, "_DWORD"},
  {"uint64_t",  8u, 64u,  false, "_QWORD"},
  {"uint8_t",   7u, 8u,   false, "_BYTE"},
  {"int16_t",   7u, 16u,  true,  "__int16"},
  {"int32_t",   7u, 32u,  true,  "int"},
  {"int64_t",   7u, 64u,  true,  "__int64"},
  {"uint128",   7u, 128u, false, "_OWORD"},
  {"int8_t",    6u, 8u,   true,  "__int8"},
  {"uint16",    6u, 16u,  false, "_WORD"},
  {"uint32",    6u, 32u,  false, "_DWORD"},
  {"uint64",    6u, 64u,  false, "_QWORD"},
  {"size_t",    6u, 64u,  false, "_QWORD"},
  {"int128",    6u, 128u, true,  "_OWORD"},
  {"uint8",     5u, 8u,   false, "_BYTE"},
  {"int16",     5u, 16u,  true,  "__int16"},
  {"int32",     5u, 32u,  true,  "int"},
  {"int64",     5u, 64u,  true,  "__int64"},
  {"int8",      4u, 8u,   true,  "__int8"},
  {"int",       3u, 32u,  true,  "int"},
};

static inline const IntTypeMeta* lookup_int_type(Str s) {
  for (uint32_t i = 0u; i < sizeof(kIntTypes) / sizeof(kIntTypes[0]); ++i) {
    if (s.n == kIntTypes[i].name_len && bytes_eq(s.p, kIntTypes[i].name, s.n)) {
      return &kIntTypes[i];
    }
  }
  return nullptr;
}

static inline const IntTypeMeta* match_int_type_at(Str s, uint32_t pos) {
  for (uint32_t i = 0u; i < sizeof(kIntTypes) / sizeof(kIntTypes[0]); ++i) {
    uint32_t nl = kIntTypes[i].name_len;
    if (pos + nl <= s.n && bytes_eq(s.p + pos, kIntTypes[i].name, nl)) {
      return &kIntTypes[i];
    }
  }
  return nullptr;
}

static inline bool is_literal_str(Str s) {
  if (s.n == 0u) return false;
  uint32_t i = 0u;
  if (s.n >= 3u && s.p[0] == '0' && (s.p[1] == 'x' || s.p[1] == 'X')) {
    i = 2u;
    if (i >= s.n || !is_hex(s.p[i])) return false;
    while (i < s.n && is_hex(s.p[i])) ++i;
  } else {
    if (!is_digit(s.p[0])) return false;
    while (i < s.n && is_digit(s.p[i])) ++i;
  }
  if (i < s.n && (s.p[i] == 'u' || s.p[i] == 'U')) ++i;
  uint32_t lcnt = 0u;
  while (i < s.n && (s.p[i] == 'l' || s.p[i] == 'L') && lcnt < 2u) { ++i; ++lcnt; }
  return i == s.n;
}

static inline bool parse_u64_lit(Str s, uint64_t& out) {
  if (s.n == 0u) return false;
  uint32_t end = s.n;
  while (end > 0u && (s.p[end - 1u] == 'u' || s.p[end - 1u] == 'U' ||
                      s.p[end - 1u] == 'l' || s.p[end - 1u] == 'L')) {
    --end;
  }
  if (end == 0u) return false;
  uint64_t val = 0ULL;
  uint32_t i = 0u;
  if (end >= 3u && s.p[0] == '0' && (s.p[1] == 'x' || s.p[1] == 'X')) {
    i = 2u;
    if (i >= end) return false;
    for (; i < end; ++i) {
      char c = s.p[i];
      uint64_t d = 0ULL;
      if (is_digit(c)) d = static_cast<uint64_t>(c - '0');
      else if (c >= 'a' && c <= 'f') d = static_cast<uint64_t>(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') d = static_cast<uint64_t>(c - 'A' + 10);
      else return false;
      if (val > (0xFFFFFFFFFFFFFFFFULL >> 4)) return false;
      val = (val << 4) | d;
    }
  } else {
    for (; i < end; ++i) {
      if (!is_digit(s.p[i])) return false;
      uint64_t d = static_cast<uint64_t>(s.p[i] - '0');
      if (val > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) return false;
      val = val * 10ULL + d;
    }
  }
  out = val;
  return true;
}

static inline bool push_hex_upper(VolatileArena& a, StrBuf& sb, uint64_t v) {
  static const char kHex[] = "0123456789ABCDEF";
  char tmp[20];
  uint32_t k = 0u;
  if (v == 0ULL) {
    tmp[k++] = '0';
  } else {
    while (v > 0ULL) {
      tmp[k++] = kHex[v & 0xFULL];
      v >>= 4;
    }
    for (uint32_t l = 0u, r = k - 1u; l < r; ++l, --r) {
      char t = tmp[l]; tmp[l] = tmp[r]; tmp[r] = t;
    }
  }
  return sb.push_str(a, {tmp, k});
}

static inline bool match_atom_at(Str s, uint32_t pos, uint32_t& end_out) {
  if (pos >= s.n) return false;
  if (is_ident_start(s.p[pos])) {
    uint32_t i = pos + 1u;
    while (i < s.n && is_word(s.p[i])) ++i;
    end_out = i;
    return true;
  }
  if (pos + 2u < s.n && s.p[pos] == '0' && (s.p[pos + 1u] == 'x' || s.p[pos + 1u] == 'X') &&
      is_hex(s.p[pos + 2u])) {
    uint32_t i = pos + 2u;
    while (i < s.n && is_hex(s.p[i])) ++i;
    if (i < s.n && (s.p[i] == 'u' || s.p[i] == 'U')) ++i;
    uint32_t lcnt = 0u;
    while (i < s.n && (s.p[i] == 'l' || s.p[i] == 'L') && lcnt < 2u) { ++i; ++lcnt; }
    end_out = i;
    return true;
  }
  if (is_digit(s.p[pos])) {
    uint32_t i = pos;
    while (i < s.n && is_digit(s.p[i])) ++i;
    if (i < s.n && (s.p[i] == 'u' || s.p[i] == 'U')) ++i;
    uint32_t lcnt = 0u;
    while (i < s.n && (s.p[i] == 'l' || s.p[i] == 'L') && lcnt < 2u) { ++i; ++lcnt; }
    end_out = i;
    return true;
  }
  return false;
}

static inline bool match_num_lit_at(Str s, uint32_t pos, uint32_t& end_out) {
  if (pos >= s.n) return false;
  if (pos + 2u < s.n && s.p[pos] == '0' && (s.p[pos + 1u] == 'x' || s.p[pos + 1u] == 'X') &&
      is_hex(s.p[pos + 2u])) {
    uint32_t i = pos + 2u;
    while (i < s.n && is_hex(s.p[i])) ++i;
    end_out = i;
    return true;
  }
  if (is_digit(s.p[pos])) {
    uint32_t i = pos;
    while (i < s.n && is_digit(s.p[i])) ++i;
    end_out = i;
    return true;
  }
  return false;
}

static inline bool match_word_at(Str s, uint32_t pos, const char* w, uint32_t wl) {
  if (pos + wl > s.n) return false;
  if (pos > 0u && is_word(s.p[pos - 1u])) return false;
  if (!bytes_eq(s.p + pos, w, wl)) return false;
  if (pos + wl < s.n && is_word(s.p[pos + wl])) return false;
  return true;
}

static inline bool starts_with_word(Str s, const char* w) {
  uint32_t wl = 0u;
  while (w[wl]) ++wl;
  if (s.n < wl || !bytes_eq(s.p, w, wl)) return false;
  return s.n == wl || !is_word(s.p[wl]);
}

static inline Str norm_type_str(VolatileArena& a, Str type) {
  // JS: key.replace(/\s+/g, ' ').replace(/\s*\*/g, ' *').trim()
  StrBuf sb{};
  bool prev_ws = false;
  for (uint32_t i = 0u; i < type.n; ++i) {
    char c = type.p[i];
    if (is_ws(c)) {
      prev_ws = true;
    } else if (c == '*') {
      prev_ws = false;
      if (sb.len > 0u && sb.data[sb.len - 1u] != ' ') {
        if (!sb.push_ch(a, ' ')) return {nullptr, 0u};
      }
      if (!sb.push_ch(a, '*')) return {nullptr, 0u};
    } else {
      if (prev_ws && sb.len > 0u && sb.data[sb.len - 1u] != ' ') {
        if (!sb.push_ch(a, ' ')) return {nullptr, 0u};
      }
      prev_ws = false;
      if (!sb.push_ch(a, c)) return {nullptr, 0u};
    }
  }
  return sb.view().trim();
}

static inline bool is_u64_type_name(Str t) {
  return t.eq_c("uint64") || t.eq_c("uint64_t") || t.eq_c("unsigned __int64");
}

static inline bool is_float_name_env(const SimplifyEnv& env, Str name) {
  if (env.float_names && env.float_names->has(name)) return true;
  if (env.types && is_float_type(env.types->get(name))) return true;
  return false;
}

// REG-FP-ELEMENT-NEGATION (#10223): with "float *a1", !(a1[5] > x) must not
// become a1[5] <= x; the pointer name marks the element as floating.
static inline bool is_fp_operand_env(const SimplifyEnv& env, Str name) {
  return is_float_name_env(env, name) ||
         (env.types && is_fp_operand_type(env.types->get(name)));
}

static inline bool is_integer_atom_env(const SimplifyEnv& env, Str atom) {
  if (is_literal_str(atom)) return true;
  if (env.types && c_int_info(env.types->get(atom)) != 0u) return true;
  return false;
}

static inline uint32_t width_of_env(const SimplifyEnv& env, Str atom) {
  if (!env.types) return 0u;
  return c_int_width(c_int_info(env.types->get(atom)));
}

static inline bool has_mem_syntax(Str s) {
  for (uint32_t i = 0u; i < s.n; ++i) {
    char c = s.p[i];
    if (c == '[') return true;
    if (c == '-' && i + 1u < s.n && s.p[i + 1u] == '>') return true;
    if (c == '*') {
      uint32_t j = i + 1u;
      while (j < s.n && is_ws(s.p[j])) ++j;
      if (j < s.n && s.p[j] == '(') return true;
    }
  }
  return false;
}

static inline bool is_decl_qual_word(Str w) {
  return w.eq_c("const") || w.eq_c("unsigned") || w.eq_c("signed") ||
         w.eq_c("struct") || w.eq_c("union") || w.eq_c("enum");
}

static inline bool is_decl_suffix_word(Str w) {
  if (w.eq_c("int") || w.eq_c("long") || w.eq_c("char") || w.eq_c("short")) return true;
  if (w.n > 5u && bytes_eq(w.p, "__int", 5u)) {
    for (uint32_t i = 5u; i < w.n; ++i) {
      if (!is_digit(w.p[i])) return false;
    }
    return true;
  }
  return false;
}

// ============================================================================
// Signature Head Parsing (shared by find_signature & parse_signature)
// ============================================================================

static inline bool is_cpp_ret_qual(Str w) {
  return w.eq_c("const") || w.eq_c("volatile") || w.eq_c("struct") || w.eq_c("union") ||
         w.eq_c("enum") || w.eq_c("unsigned") || w.eq_c("signed") || w.eq_c("long") || w.eq_c("short");
}

static inline bool is_cpp_ret_suffix(Str w) {
  return w.eq_c("int") || w.eq_c("long") || w.eq_c("char") || w.eq_c("short") || w.eq_c("__int64");
}

static inline bool is_sig_name_char(char c) {
  return is_word(c) || c == ':' || c == '~' || c == '$';
}

static inline uint32_t skip_storage_attr_prefix(Str s, uint32_t pos) {
  uint32_t i = pos;
  for (;;) {
    uint32_t next = i;
    if (s.n >= i + 6u && bytes_eq(s.p + i, "static", 6u) && i + 6u < s.n && is_ws(s.p[i + 6u])) {
      next = i + 6u;
    } else if (s.n >= i + 6u && bytes_eq(s.p + i, "inline", 6u) && i + 6u < s.n && is_ws(s.p[i + 6u])) {
      next = i + 6u;
    } else if (s.n >= i + 6u && bytes_eq(s.p + i, "extern", 6u) && i + 6u < s.n && is_ws(s.p[i + 6u])) {
      next = i + 6u;
    } else if (s.n >= i + 15u && bytes_eq(s.p + i, "__attribute__((", 15u)) {
      uint32_t k = i + 15u;
      while (k < s.n && s.p[k] != ')') ++k;
      if (k + 2u < s.n && s.p[k] == ')' && s.p[k + 1u] == ')' && is_ws(s.p[k + 2u])) {
        next = k + 2u;
      } else {
        break;
      }
    } else {
      break;
    }
    while (next < s.n && is_ws(s.p[next])) ++next;
    i = next;
  }
  return i;
}

struct SigHeadParts {
  Str  ret_raw;
  Str  name;
  Str  inner_params;
  bool valid = false;
};

static bool split_sig_head(Str code, SigHeadParts& out) {
  out = SigHeadParts{};
  Str trimmed = code.trim();
  if (trimmed.n < 3u || trimmed.p[trimmed.n - 1u] != ')') return false;
  uint32_t close = trimmed.n - 1u;
  int32_t open_i = match_paren_backward(trimmed, close);
  if (open_i <= 0) return false;
  uint32_t open = static_cast<uint32_t>(open_i);
  Str head = trimmed.slice(0u, open).trim();
  if (head.n == 0u || head.find_char(';') >= 0 || head.find_char('{') >= 0 || head.find_char('}') >= 0) {
    return false;
  }

  Str ret_raw{nullptr, 0u};
  Str name{nullptr, 0u};

  // 1. Check virtual / non-virtual thunk: /^(.+?)\s+((?:non-)?virtual\s+thunk\s+to\s+.+)$/
  bool matched_thunk = false;
  for (uint32_t i = 1u; i < head.n; ++i) {
    if (!is_ws(head.p[i])) continue;
    uint32_t j = i;
    while (j < head.n && is_ws(head.p[j])) ++j;
    uint32_t ts = j;
    if (j + 4u <= head.n && bytes_eq(head.p + j, "non-", 4u)) j += 4u;
    if (j + 7u <= head.n && bytes_eq(head.p + j, "virtual", 7u)) {
      j += 7u;
      if (j < head.n && is_ws(head.p[j])) {
        while (j < head.n && is_ws(head.p[j])) ++j;
        if (j + 5u <= head.n && bytes_eq(head.p + j, "thunk", 5u) && j + 5u < head.n && is_ws(head.p[j + 5u])) {
          j += 5u;
          while (j < head.n && is_ws(head.p[j])) ++j;
          if (j + 2u <= head.n && bytes_eq(head.p + j, "to", 2u) && j + 2u < head.n && is_ws(head.p[j + 2u])) {
            j += 2u;
            while (j < head.n && is_ws(head.p[j])) ++j;
            if (j < head.n) {
              ret_raw = head.slice(0u, i);
              name = head.slice(ts, head.n).trim();
              matched_thunk = true;
              break;
            }
          }
        }
      }
    }
  }

  if (!matched_thunk) {
    bool has_angle = (head.find_char('<') >= 0);
    bool has_op = false;
    for (uint32_t i = 0u; i + 8u <= head.n; ++i) {
      if (match_word_at(head, i, "operator", 8u)) { has_op = true; break; }
    }
    if (!has_angle && !has_op) {
      // /^(.*?[\s*])([A-Za-z_][A-Za-z0-9_:~$]*)$/
      uint32_t k = head.n;
      while (k > 0u && is_sig_name_char(head.p[k - 1u])) --k;
      if (k == 0u || k >= head.n) return false;
      if (!is_ws(head.p[k - 1u]) && head.p[k - 1u] != '*') return false;
      if (!is_ident_start(head.p[k])) return false;
      ret_raw = head.slice(0u, k);
      name = head.slice(k, head.n);
    } else {
      // Strip leading storage/attribute prefix and match CPP_RET_PREFIX_RE
      uint32_t s0 = skip_storage_attr_prefix(head, 0u);
      Str stripped = head.slice(s0, head.n);
      uint32_t p = 0u;
      uint32_t qual_pos[16];
      uint32_t n_quals = 0u;
      // Optional qualifiers: (?:const|volatile|struct|union|enum|unsigned|signed|long|short)\s+
      for (;;) {
        uint32_t ws = p;
        while (ws < stripped.n && is_alpha(stripped.p[ws])) ++ws;
        Str w = stripped.slice(p, ws);
        if (w.n > 0u && is_cpp_ret_qual(w) && ws < stripped.n && is_ws(stripped.p[ws])) {
          uint32_t after_ws = ws;
          while (after_ws < stripped.n && is_ws(stripped.p[after_ws])) ++after_ws;
          // Make sure there is still a base identifier after this qualifier
          if (after_ws < stripped.n && is_ident_start(stripped.p[after_ws])) {
            if (n_quals < 16u) qual_pos[n_quals++] = p;
            p = after_ws;
            continue;
          }
        }
        break;
      }
      auto try_cpp_ret = [&](uint32_t start_p, Str& out_ret, Str& out_name) -> bool {
        uint32_t q = start_p;
        if (q >= stripped.n || !is_ident_start(stripped.p[q])) return false;
        while (q < stripped.n && is_word(stripped.p[q])) ++q;
        // Optional suffix: (?:\s+(?:int|long|char|short|__int64))?
        {
          uint32_t sp = q;
          while (sp < stripped.n && is_ws(stripped.p[sp])) ++sp;
          if (sp > q && sp < stripped.n) {
            uint32_t we = sp;
            while (we < stripped.n && is_word(stripped.p[we])) ++we;
            if (is_cpp_ret_suffix(stripped.slice(sp, we))) {
              uint32_t after = we;
              uint32_t sp2 = after;
              while (sp2 < stripped.n && is_ws(stripped.p[sp2])) ++sp2;
              if ((sp2 < stripped.n && stripped.p[sp2] == '*') || (sp2 > after && sp2 < stripped.n)) {
                q = we;
              }
            }
          }
        }
        // (?:\s*\*+\s*(?:const\s*)?|\s+)
        uint32_t sp = q;
        while (sp < stripped.n && is_ws(stripped.p[sp])) ++sp;
        if (sp < stripped.n && stripped.p[sp] == '*') {
          while (sp < stripped.n && stripped.p[sp] == '*') ++sp;
          while (sp < stripped.n && is_ws(stripped.p[sp])) ++sp;
          if (sp + 5u <= stripped.n && bytes_eq(stripped.p + sp, "const", 5u) &&
              (sp + 5u == stripped.n || !is_word(stripped.p[sp + 5u]))) {
            sp += 5u;
            while (sp < stripped.n && is_ws(stripped.p[sp])) ++sp;
          }
          q = sp;
        } else if (sp > q) {
          q = sp;
        } else {
          return false;
        }
        if (q >= stripped.n) return false;
        Str nm = stripped.slice(q, stripped.n).trim();
        if (nm.n == 0u || (!is_ident_start(nm.p[0]) && nm.p[0] != '~')) return false;
        out_ret = stripped.slice(0u, q);
        out_name = nm;
        return true;
      };
      bool matched_cpp = try_cpp_ret(p, ret_raw, name);
      for (int32_t qi = static_cast<int32_t>(n_quals) - 1; !matched_cpp && qi >= 0; --qi) {
        matched_cpp = try_cpp_ret(qual_pos[static_cast<uint32_t>(qi)], ret_raw, name);
      }
      if (!matched_cpp) return false;
    }
  }

  if (name.n == 0u || (!is_ident_start(name.p[0]) && name.p[0] != '~')) return false;

  // Check ret is non-empty after stripping storage/attribute tokens
  bool has_ret_nonws = false;
  for (uint32_t i = 0u; i < ret_raw.n; ) {
    if (is_ws(ret_raw.p[i])) { ++i; continue; }
    if (match_word_at(ret_raw, i, "static", 6u) ||
        match_word_at(ret_raw, i, "inline", 6u) ||
        match_word_at(ret_raw, i, "extern", 6u)) {
      i += 6u;
      while (i < ret_raw.n && is_ws(ret_raw.p[i])) ++i;
      continue;
    }
    if (i + 15u <= ret_raw.n && bytes_eq(ret_raw.p + i, "__attribute__((", 15u) &&
        (i == 0u || !is_word(ret_raw.p[i - 1u]))) {
      uint32_t k = i + 15u;
      while (k < ret_raw.n && ret_raw.p[k] != ')') ++k;
      if (k + 1u < ret_raw.n && ret_raw.p[k] == ')' && ret_raw.p[k + 1u] == ')') {
        i = k + 2u;
        while (i < ret_raw.n && is_ws(ret_raw.p[i])) ++i;
        continue;
      }
    }
    has_ret_nonws = true;
    break;
  }
  if (!has_ret_nonws) return false;

  out.ret_raw = ret_raw;
  out.name = name;
  out.inner_params = trimmed.slice(open + 1u, close).trim();
  out.valid = true;
  return true;
}

// ============================================================================
// One-Liner AST Parser (JS L761-820)
// ============================================================================

enum class StmtNodeKind : uint8_t {
  SIMPLE = 0,
  LIST   = 1,
  IF     = 2,
  WHILE  = 3,
};

struct StmtNode {
  StmtNodeKind     kind;
  Str              text;       // code (SIMPLE) or cond (IF / WHILE)
  AVec<StmtNode*>  nodes;      // children (LIST)
  StmtNode*        then_node;  // IF / WHILE
  StmtNode*        else_node;  // IF
};

static bool starts_with_local_decl_type(Str inner) {
  // /^(?:const\s+)?(?:unsigned\s+)?(?:u?int\d*_t|uint\d+|int\d*|__int\d+|double|float|char|long)\s+[A-Za-z_]/
  uint32_t i = 0u;
  if (inner.n >= 6u && bytes_eq(inner.p, "const", 5u) && is_ws(inner.p[5])) {
    i = 5u;
    while (i < inner.n && is_ws(inner.p[i])) ++i;
  }
  if (inner.n >= i + 9u && bytes_eq(inner.p + i, "unsigned", 8u) && is_ws(inner.p[i + 8u])) {
    i += 8u;
    while (i < inner.n && is_ws(inner.p[i])) ++i;
  }
  uint32_t ts = i;
  while (i < inner.n && is_word(inner.p[i])) ++i;
  if (i == ts || i >= inner.n || !is_ws(inner.p[i])) return false;
  Str tw = inner.slice(ts, i);
  bool type_ok = false;
  if (tw.eq_c("double") || tw.eq_c("float") || tw.eq_c("char") || tw.eq_c("long")) {
    type_ok = true;
  } else if (tw.starts_with_c("uint")) {
    uint32_t k = 4u;
    while (k < tw.n && is_digit(tw.p[k])) ++k;
    if (k > 4u && k == tw.n) type_ok = true;
    else if (k + 2u == tw.n && bytes_eq(tw.p + k, "_t", 2u)) type_ok = true;
  } else if (tw.starts_with_c("int")) {
    uint32_t k = 3u;
    while (k < tw.n && is_digit(tw.p[k])) ++k;
    if (k == tw.n) type_ok = true;
    else if (k + 2u == tw.n && bytes_eq(tw.p + k, "_t", 2u)) type_ok = true;
  } else if (tw.starts_with_c("__int") && tw.n > 5u) {
    bool all_d = true;
    for (uint32_t k = 5u; k < tw.n; ++k) if (!is_digit(tw.p[k])) { all_d = false; break; }
    type_ok = all_d;
  }
  if (!type_ok) return false;
  while (i < inner.n && is_ws(inner.p[i])) ++i;
  return i < inner.n && is_ident_start(inner.p[i]);
}

static bool parse_statement_list(VolatileArena& a, Str s, AVec<StmtNode*>& out, uint32_t depth);

static StmtNode* parse_one_statement(VolatileArena& a, Str s, uint32_t i, uint32_t& next_out, uint32_t depth) {
  if (depth > 64u || a.oom) return nullptr;
  while (i < s.n && is_ws(s.p[i])) ++i;
  if (i >= s.n) return nullptr;

  if (s.p[i] == '{') {
    int32_t j = match_brace(s, i);
    if (j < 0) return nullptr;
    uint32_t ju = static_cast<uint32_t>(j);
    Str inner = s.slice(i + 1u, ju).trim();
    if (starts_with_local_decl_type(inner)) {
      StmtNode* n = a.alloc_zero<StmtNode>(1u);
      if (!n) return nullptr;
      n->kind = StmtNodeKind::SIMPLE;
      n->text = s.slice(i, ju + 1u);
      next_out = ju + 1u;
      return n;
    }
    StmtNode* n = a.alloc_zero<StmtNode>(1u);
    if (!n) return nullptr;
    n->kind = StmtNodeKind::LIST;
    if (!parse_statement_list(a, inner, n->nodes, depth + 1u)) return nullptr;
    next_out = ju + 1u;
    return n;
  }

  // Check ^(if|while)\s*\(
  StmtNodeKind kw_kind = StmtNodeKind::SIMPLE;
  uint32_t kw_len = 0u;
  if (s.n >= i + 2u && bytes_eq(s.p + i, "if", 2u)) {
    kw_kind = StmtNodeKind::IF;
    kw_len = 2u;
  } else if (s.n >= i + 5u && bytes_eq(s.p + i, "while", 5u)) {
    kw_kind = StmtNodeKind::WHILE;
    kw_len = 5u;
  }
  if (kw_len > 0u) {
    uint32_t p = i + kw_len;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p < s.n && s.p[p] == '(') {
      int32_t close = match_paren(s, p);
      if (close < 0) return nullptr;
      uint32_t close_u = static_cast<uint32_t>(close);
      uint32_t next_pos = 0u;
      StmtNode* then_part = parse_one_statement(a, s, close_u + 1u, next_pos, depth + 1u);
      if (!then_part) return nullptr;
      StmtNode* node = a.alloc_zero<StmtNode>(1u);
      if (!node) return nullptr;
      node->kind = kw_kind;
      node->text = s.slice(p + 1u, close_u).trim();
      node->then_node = then_part;
      node->else_node = nullptr;
      if (kw_kind == StmtNodeKind::IF) {
        uint32_t k = next_pos;
        while (k < s.n && is_ws(s.p[k])) ++k;
        if (k + 4u <= s.n && bytes_eq(s.p + k, "else", 4u) && (k + 4u == s.n || !is_word(s.p[k + 4u]))) {
          uint32_t else_next = 0u;
          StmtNode* else_part = parse_one_statement(a, s, k + 4u, else_next, depth + 1u);
          if (!else_part) return nullptr;
          node->else_node = else_part;
          next_pos = else_next;
        }
      }
      next_out = next_pos;
      return node;
    }
  }

  // Reject ^(?:do|for|switch|else|case|default)\b
  Str tail = s.slice(i, s.n);
  if (starts_with_word(tail, "do") || starts_with_word(tail, "for") ||
      starts_with_word(tail, "switch") || starts_with_word(tail, "else") ||
      starts_with_word(tail, "case") || starts_with_word(tail, "default")) {
    return nullptr;
  }

  // Simple statement up to next top-level ';'
  int32_t d = 0;
  for (uint32_t k = i; k < s.n; ++k) {
    char c = s.p[k];
    if (c == '(' || c == '[' || c == '{') ++d;
    else if (c == ')' || c == ']' || c == '}') { if (--d < 0) return nullptr; }
    else if (c == ';' && d == 0) {
      StmtNode* node = a.alloc_zero<StmtNode>(1u);
      if (!node) return nullptr;
      node->kind = StmtNodeKind::SIMPLE;
      node->text = s.slice(i, k + 1u).trim();
      next_out = k + 1u;
      return node;
    }
  }
  return nullptr;
}

static bool parse_statement_list(VolatileArena& a, Str s, AVec<StmtNode*>& out, uint32_t depth) {
  if (depth > 64u || a.oom) return false;
  uint32_t i = 0u;
  for (;;) {
    while (i < s.n && is_ws(s.p[i])) ++i;
    if (i >= s.n) return true;
    uint32_t next_pos = 0u;
    StmtNode* part = parse_one_statement(a, s, i, next_pos, depth);
    if (!part) return false;
    if (!out.push(a, part)) return false;
    i = next_pos;
  }
}

static bool emit_stmt_node(StyleCtx& ctx, const StyleRec& src_rec, const StmtNode* node,
                           int32_t indent, AVec<StyleRec>& emitted) {
  if (ctx.check_oom() || !node) return false;
  if (node->kind == StmtNodeKind::SIMPLE) {
    return emitted.push(ctx.a, ctx.make_rec(
        src_rec.src_idx, indent, node->text, src_rec.lit_start, src_rec.lit_count,
        Str{nullptr, 0u}, HEX_STYLE_KIND_STMT, false, false, false));
  }
  if (node->kind == StmtNodeKind::LIST) {
    for (uint32_t i = 0u; i < node->nodes.len; ++i) {
      if (!emit_stmt_node(ctx, src_rec, node->nodes[i], indent, emitted)) return false;
    }
    return true;
  }
  // IF or WHILE
  StrBuf hdr{};
  const char* kw = (node->kind == StmtNodeKind::IF) ? "if (" : "while (";
  if (!hdr.push_c(ctx.a, kw) || !hdr.push_str(ctx.a, node->text) || !hdr.push_c(ctx.a, ") {")) {
    ctx.oom = true;
    return false;
  }
  if (!emitted.push(ctx.a, ctx.make_rec(
          src_rec.src_idx, indent, hdr.view(), src_rec.lit_start, src_rec.lit_count,
          Str{nullptr, 0u}, HEX_STYLE_KIND_NONE, false, false, false))) {
    ctx.oom = true;
    return false;
  }
  if (node->then_node->kind == StmtNodeKind::LIST) {
    for (uint32_t i = 0u; i < node->then_node->nodes.len; ++i) {
      if (!emit_stmt_node(ctx, src_rec, node->then_node->nodes[i], indent + 1, emitted)) return false;
    }
  } else {
    if (!emit_stmt_node(ctx, src_rec, node->then_node, indent + 1, emitted)) return false;
  }
  if (node->else_node) {
    if (!emitted.push(ctx.a, ctx.make_rec(
            src_rec.src_idx, indent, str_c("} else {"), src_rec.lit_start, src_rec.lit_count,
            Str{nullptr, 0u}, HEX_STYLE_KIND_NONE, false, true, false))) {
      ctx.oom = true;
      return false;
    }
    if (node->else_node->kind == StmtNodeKind::LIST) {
      for (uint32_t i = 0u; i < node->else_node->nodes.len; ++i) {
        if (!emit_stmt_node(ctx, src_rec, node->else_node->nodes[i], indent + 1, emitted)) return false;
      }
    } else {
      if (!emit_stmt_node(ctx, src_rec, node->else_node, indent + 1, emitted)) return false;
    }
  }
  if (!emitted.push(ctx.a, ctx.make_rec(
          src_rec.src_idx, indent, str_c("}"), src_rec.lit_start, src_rec.lit_count,
          Str{nullptr, 0u}, HEX_STYLE_KIND_NONE, false, true, false))) {
    ctx.oom = true;
    return false;
  }
  return true;
}

// ============================================================================
// NEON Helpers (JS L874-905)
// ============================================================================

static bool parse_uint_int_t_at(Str s, uint32_t pos, uint32_t& end_out) {
  // u?int\d+_t
  uint32_t i = pos;
  if (i < s.n && s.p[i] == 'u') ++i;
  if (i + 3u > s.n || !bytes_eq(s.p + i, "int", 3u)) return false;
  i += 3u;
  uint32_t ds = i;
  while (i < s.n && is_digit(s.p[i])) ++i;
  if (i == ds) return false;
  if (i + 2u > s.n || !bytes_eq(s.p + i, "_t", 2u)) return false;
  end_out = i + 2u;
  return true;
}

static bool parse_digits_u32(Str s, uint32_t pos, uint32_t& end_out, uint32_t& val_out) {
  uint32_t i = pos;
  uint32_t v = 0u;
  if (i >= s.n || !is_digit(s.p[i])) return false;
  while (i < s.n && is_digit(s.p[i])) {
    uint32_t d = static_cast<uint32_t>(s.p[i] - '0');
    if (v > (0xFFFFFFFFu - d) / 10u) return false;
    v = v * 10u + d;
    ++i;
  }
  end_out = i;
  val_out = v;
  return true;
}

static bool parse_word_at(Str s, uint32_t pos, uint32_t& end_out) {
  if (pos >= s.n || !is_word(s.p[pos])) return false;
  uint32_t i = pos;
  while (i < s.n && is_word(s.p[i])) ++i;
  end_out = i;
  return true;
}

static const char* neon_op_name(char op) {
  switch (op) {
    case '+': return "vadd";
    case '-': return "vsub";
    case '*': return "vmul";
    case '&': return "vand";
    case '|': return "vorr";
    case '^': return "veor";
    default:  return nullptr;
  }
}

// ============================================================================
// simplify_expr Helpers (JS L1026-1185)
// ============================================================================

static bool is_narrow_cast_in(Str s) {
  // /\((?:u?int(?:8|16|32)(?:_t)?|int)\)/
  for (uint32_t i = 0u; i + 4u < s.n; ++i) {
    if (s.p[i] != '(') continue;
    uint32_t p = i + 1u;
    if (p + 4u <= s.n && bytes_eq(s.p + p, "int)", 4u)) return true;
    if (p < s.n && s.p[p] == 'u') ++p;
    if (p + 3u > s.n || !bytes_eq(s.p + p, "int", 3u)) continue;
    p += 3u;
    if (p < s.n && s.p[p] == '8') { ++p; }
    else if (p + 2u <= s.n && (bytes_eq(s.p + p, "16", 2u) || bytes_eq(s.p + p, "32", 2u))) { p += 2u; }
    else continue;
    if (p + 2u <= s.n && bytes_eq(s.p + p, "_t", 2u)) p += 2u;
    if (p < s.n && s.p[p] == ')') return true;
  }
  return false;
}

static bool is_float_math_func_general(Str id) {
  // /^(?:floor|ceil|round|trunc|rint|nearbyint|fabs|sqrt|cbrt|sin|cos|tan|asin|acos|atan|atan2|sinh|cosh|tanh|exp|exp2|log|log2|log10|pow|fmod|remainder|fma|fmin|fmax|atof|strtod|strtof)[fl]?$/
  static const char* const kFuncs[] = {
    "floor", "ceil", "round", "trunc", "rint", "nearbyint", "fabs", "sqrt", "cbrt",
    "sin", "cos", "tan", "asin", "acos", "atan", "atan2", "sinh", "cosh", "tanh",
    "exp", "exp2", "log", "log2", "log10", "pow", "fmod", "remainder", "fma",
    "fmin", "fmax", "atof", "strtod", "strtof",
  };
  for (uint32_t i = 0u; i < sizeof(kFuncs) / sizeof(kFuncs[0]); ++i) {
    Str k = str_c(kFuncs[i]);
    if (id.n == k.n && bytes_eq(id.p, k.p, k.n)) return true;
    if (id.n == k.n + 1u && bytes_eq(id.p, k.p, k.n) && (id.p[k.n] == 'f' || id.p[k.n] == 'l')) return true;
  }
  return false;
}

static bool is_float_math_func_reexec(Str id) {
  // /^(?:ceil|floor|trunc|round|rint|nearbyint|sqrt|fabs|sin|cos|tan|exp|log|pow|fmod|atof|strtod|strtof)f?$/
  static const char* const kFuncs[] = {
    "ceil", "floor", "trunc", "round", "rint", "nearbyint", "sqrt", "fabs",
    "sin", "cos", "tan", "exp", "log", "pow", "fmod", "atof", "strtod", "strtof",
  };
  for (uint32_t i = 0u; i < sizeof(kFuncs) / sizeof(kFuncs[0]); ++i) {
    Str k = str_c(kFuncs[i]);
    if (id.n == k.n && bytes_eq(id.p, k.p, k.n)) return true;
    if (id.n == k.n + 1u && bytes_eq(id.p, k.p, k.n) && id.p[k.n] == 'f') return true;
  }
  return false;
}

static bool match_cast_paren_atom_type(Str s, uint32_t pos, uint32_t& end_out) {
  // (?:INT_TYPE_ALT|double|float|_[A-Z]+WORD|_BYTE)
  if (const IntTypeMeta* m = match_int_type_at(s, pos)) {
    end_out = pos + m->name_len;
    return true;
  }
  if (pos + 6u <= s.n && bytes_eq(s.p + pos, "double", 6u)) { end_out = pos + 6u; return true; }
  if (pos + 5u <= s.n && bytes_eq(s.p + pos, "float", 5u)) { end_out = pos + 5u; return true; }
  if (pos + 5u <= s.n && bytes_eq(s.p + pos, "_BYTE", 5u)) { end_out = pos + 5u; return true; }
  if (pos + 6u <= s.n && s.p[pos] == '_') {
    uint32_t i = pos + 1u;
    while (i < s.n && s.p[i] >= 'A' && s.p[i] <= 'Z') ++i;
    if (i > pos + 5u && bytes_eq(s.p + i - 4u, "WORD", 4u)) {
      end_out = i;
      return true;
    }
  }
  return false;
}

// #10197 C5-001 (tests/decompiler/part3-c5.test.mjs): the final '=' of
// a comparison is not an assignment boundary. In a == 1 | 2 the left
// operand of | is a == 1. Only explicit grouping allows a == (1 | 2).
static bool ends_comparison(Str s, uint32_t eq) {
  if (eq == 0u || s.p[eq] != '=') return false;
  const char prev = s.p[eq - 1u];
  return prev == '=' || prev == '!' || prev == '<' || prev == '>';
}

// #10197 C5-003 (tests/decompiler/part3-c5.test.mjs): preserve the mask
// in a == (x & M) != 0 and 2 * (x & M) != 0. The comparison is left
// associative, and a tighter operator on either side also changes its
// operands. Parenthesizing a replacement cannot repair a partial match.
static bool standalone_sign_test(Str s, uint32_t start, uint32_t end) {
  while (start && is_ws(s.p[start - 1u])) --start;
  if (start) {
    const char prev = s.p[start - 1u];
    if (prev != '(' && prev != '[' && prev != ',' && prev != '?' && prev != ':' &&
        !(prev == '=' && !ends_comparison(s, start - 1u)) &&
        !(start >= 2u && (prev == '&' || prev == '|') && s.p[start - 2u] == prev) &&
        !(start >= 6u && match_word_at(s, start - 6u, "return", 6u))) return false;
  }
  while (end < s.n && is_ws(s.p[end])) ++end;
  if (end == s.n) return true;
  const char next = s.p[end];
  return next == ';' || next == ')' || next == ']' || next == ',' || next == '?' ||
         next == ':' || next == '&' || next == '|' || next == '^' ||
         ((next == '=' || next == '!') && end + 1u < s.n && s.p[end + 1u] == '=');
}

static bool is_add_sub_zero_lookahead(Str s, uint32_t pos) {
  // (?=\s*(?:[;),?:+\-]|==|!=|<=|>=|<|>|&&|\|\||$))
  uint32_t i = pos;
  while (i < s.n && is_ws(s.p[i])) ++i;
  if (i >= s.n) return true;
  char c = s.p[i];
  if (c == ';' || c == ')' || c == ',' || c == '?' || c == ':' || c == '+' || c == '-' || c == '<' || c == '>') {
    return true;
  }
  if (i + 1u < s.n) {
    char c2 = s.p[i + 1u];
    if ((c == '=' && c2 == '=') || (c == '!' && c2 == '=') ||
        (c == '&' && c2 == '&') || (c == '|' && c2 == '|')) return true;
  }
  return false;
}

static bool is_shift_zero_lookahead(Str s, uint32_t pos) {
  // `+` and `-` bind tighter than `<<`/`>>`, so `x << 0 + y` is `x << (0 + y)` and must NOT strip `<< 0`.
  uint32_t i = pos;
  while (i < s.n && is_ws(s.p[i])) ++i;
  if (i >= s.n) return true;
  char c = s.p[i];
  if (c == ';' || c == ')' || c == ',' || c == '?' || c == ':' || c == '&' || c == '|' || c == '^') {
    return true;
  }
  if (c == '<' || c == '>') {
    // Only relational `<`/`>`/`<=`/`>=`, not chained `<<`/`>>`
    if (i + 1u < s.n && s.p[i + 1u] == c) return false;
    return true;
  }
  if (i + 1u < s.n) {
    char c2 = s.p[i + 1u];
    if ((c == '=' && c2 == '=') || (c == '!' && c2 == '=')) return true;
  }
  return false;
}

// ============================================================================
// Condition Flags Helpers (JS L1510-1595)
// ============================================================================

enum class FlagProdKind : uint8_t {
  SUB = 0,
  ADD = 1,
  TST = 2,
};

enum class FlagCC : uint8_t {
  GT = 0, LE = 1, HI = 2, LS = 3, GE = 4, LT = 5,
  EQ = 6, NE = 7, HS = 8, LO = 9, MI = 10, PL = 11, VS = 12, VC = 13,
  COUNT = 14,
};

static bool match_lit_c(Str s, uint32_t& i, const char* lit) {
  uint32_t k = 0u;
  while (lit[k]) {
    if (i + k >= s.n || s.p[i + k] != lit[k]) return false;
    ++k;
  }
  i += k;
  return true;
}

static bool match_bit_test(Str s, uint32_t& i, char bit_ch, const char* cmp_op) {
  // (__hex_nzcv & <bit>u?) <cmp_op> 0u?
  uint32_t p = i;
  if (!match_lit_c(s, p, "(__hex_nzcv & ")) return false;
  if (p >= s.n || s.p[p] != bit_ch) return false;
  ++p;
  if (p < s.n && s.p[p] == 'u') ++p;
  if (!match_lit_c(s, p, ") ")) return false;
  if (!match_lit_c(s, p, cmp_op)) return false;
  if (!match_lit_c(s, p, " 0")) return false;
  if (p < s.n && s.p[p] == 'u') ++p;
  i = p;
  return true;
}

static bool match_nv_cmp(Str s, uint32_t& i, const char* cmp_op) {
  // ((__hex_nzcv >> 3u?) & 1u?) <cmp_op> (__hex_nzcv & 1u?)
  uint32_t p = i;
  if (!match_lit_c(s, p, "((__hex_nzcv >> 3")) return false;
  if (p < s.n && s.p[p] == 'u') ++p;
  if (!match_lit_c(s, p, ") & 1")) return false;
  if (p < s.n && s.p[p] == 'u') ++p;
  if (!match_lit_c(s, p, ") ")) return false;
  if (!match_lit_c(s, p, cmp_op)) return false;
  if (!match_lit_c(s, p, " (__hex_nzcv & 1")) return false;
  if (p < s.n && s.p[p] == 'u') ++p;
  if (p >= s.n || s.p[p] != ')') return false;
  ++p;
  i = p;
  return true;
}

static bool match_flag_cond_at(Str s, uint32_t pos, FlagCC cc, uint32_t& end_out) {
  uint32_t p = pos;
  switch (cc) {
    case FlagCC::GT: {
      // (((Z==0)) && (N==V)) | ((Z==0) && (N==V))
      if (p < s.n && s.p[p] == '(') {
        uint32_t q = p + 1u;
        if (q < s.n && s.p[q] == '(') {
          uint32_t q1 = q + 1u;
          if (match_bit_test(s, q1, '4', "==") && match_lit_c(s, q1, ") && (") &&
              match_nv_cmp(s, q1, "==") && match_lit_c(s, q1, "))")) {
            end_out = q1; return true;
          }
        }
        uint32_t q2 = p + 1u;
        if (match_bit_test(s, q2, '4', "==") && match_lit_c(s, q2, ") && (") &&
            match_nv_cmp(s, q2, "==") && q2 < s.n && s.p[q2] == ')') {
          end_out = q2 + 1u; return true;
        }
      }
      return false;
    }
    case FlagCC::LE: {
      if (p < s.n && s.p[p] == '(') {
        uint32_t q = p + 1u;
        if (q < s.n && s.p[q] == '(') {
          uint32_t q1 = q + 1u;
          if (match_bit_test(s, q1, '4', "!=") && match_lit_c(s, q1, ") || (") &&
              match_nv_cmp(s, q1, "!=") && match_lit_c(s, q1, "))")) {
            end_out = q1; return true;
          }
        }
        uint32_t q2 = p + 1u;
        if (match_bit_test(s, q2, '4', "!=") && match_lit_c(s, q2, ") || (") &&
            match_nv_cmp(s, q2, "!=") && q2 < s.n && s.p[q2] == ')') {
          end_out = q2 + 1u; return true;
        }
      }
      return false;
    }
    case FlagCC::HI: {
      if (p < s.n && s.p[p] == '(') {
        uint32_t q = p + 1u;
        if (q < s.n && s.p[q] == '(') {
          uint32_t q1 = q + 1u;
          if (match_bit_test(s, q1, '2', "!=") && match_lit_c(s, q1, ") && (") &&
              match_bit_test(s, q1, '4', "==") && match_lit_c(s, q1, "))")) {
            end_out = q1; return true;
          }
        }
        uint32_t q2 = p + 1u;
        if (match_bit_test(s, q2, '2', "!=") && match_lit_c(s, q2, ") && (") &&
            match_bit_test(s, q2, '4', "==") && q2 < s.n && s.p[q2] == ')') {
          end_out = q2 + 1u; return true;
        }
      }
      return false;
    }
    case FlagCC::LS: {
      if (p < s.n && s.p[p] == '(') {
        uint32_t q = p + 1u;
        if (q < s.n && s.p[q] == '(') {
          uint32_t q1 = q + 1u;
          if (match_bit_test(s, q1, '2', "==") && match_lit_c(s, q1, ") || (") &&
              match_bit_test(s, q1, '4', "!=") && match_lit_c(s, q1, "))")) {
            end_out = q1; return true;
          }
        }
        uint32_t q2 = p + 1u;
        if (match_bit_test(s, q2, '2', "==") && match_lit_c(s, q2, ") || (") &&
            match_bit_test(s, q2, '4', "!=") && q2 < s.n && s.p[q2] == ')') {
          end_out = q2 + 1u; return true;
        }
      }
      return false;
    }
    case FlagCC::GE:
    case FlagCC::LT: {
      const char* op = (cc == FlagCC::GE) ? "==" : "!=";
      // ((N==V)) | (N==V) | N==V
      if (p + 1u < s.n && s.p[p] == '(' && s.p[p + 1u] == '(') {
        uint32_t q = p + 2u;
        if (match_nv_cmp(s, q, op) && match_lit_c(s, q, "))")) { end_out = q; return true; }
      }
      if (p < s.n && s.p[p] == '(') {
        uint32_t q = p + 1u;
        if (match_nv_cmp(s, q, op) && q < s.n && s.p[q] == ')') { end_out = q + 1u; return true; }
      }
      uint32_t q = p;
      if (match_nv_cmp(s, q, op)) { end_out = q; return true; }
      return false;
    }
    case FlagCC::EQ: case FlagCC::NE:
    case FlagCC::HS: case FlagCC::LO:
    case FlagCC::MI: case FlagCC::PL:
    case FlagCC::VS: case FlagCC::VC: {
      char bit = '4';
      const char* op = "!=";
      switch (cc) {
        case FlagCC::EQ: bit = '4'; op = "!="; break;
        case FlagCC::NE: bit = '4'; op = "=="; break;
        case FlagCC::HS: bit = '2'; op = "!="; break;
        case FlagCC::LO: bit = '2'; op = "=="; break;
        case FlagCC::MI: bit = '8'; op = "!="; break;
        case FlagCC::PL: bit = '8'; op = "=="; break;
        case FlagCC::VS: bit = '1'; op = "!="; break;
        case FlagCC::VC: bit = '1'; op = "=="; break;
        default: break;
      }
      if (p < s.n && s.p[p] == '(') {
        uint32_t q = p + 1u;
        if (match_bit_test(s, q, bit, op) && q < s.n && s.p[q] == ')') { end_out = q + 1u; return true; }
      }
      uint32_t q = p;
      if (match_bit_test(s, q, bit, op)) { end_out = q; return true; }
      return false;
    }
    default: return false;
  }
}

static bool has_flag_cond(Str s, FlagCC cc) {
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (s.p[i] != '(') continue;
    uint32_t end = 0u;
    if (match_flag_cond_at(s, i, cc, end)) return true;
  }
  return false;
}

static Str replace_flag_cond(VolatileArena& a, Str s, FlagCC cc, Str repl) {
  StrBuf sb{};
  bool changed = false;
  uint32_t i = 0u;
  while (i < s.n) {
    uint32_t end = 0u;
    if (s.p[i] == '(' && match_flag_cond_at(s, i, cc, end)) {
      if (!sb.push_str(a, repl)) return s;
      i = end;
      changed = true;
    } else {
      if (!sb.push_ch(a, s.p[i])) return s;
      ++i;
    }
  }
  return changed ? sb.view() : s;
}

static Str flag_comparison(VolatileArena& a, FlagProdKind kind, FlagCC cc, uint32_t w,
                           Str a_expr, Str b_expr, bool is_exact_a, bool is_exact_b) {
  const char* s_t = (w == 32u) ? "int32_t" : "int64_t";
  const char* u_t = (w == 32u) ? "uint32_t" : "uint64_t";
  Str pa = paren_expr(a, a_expr);
  Str pb = b_expr.n > 0u ? paren_expr(a, b_expr) : Str{nullptr, 0u};

  StrBuf sa_b{}, ua_b{}, ub_b{}, sb_b{};
  if (!sa_b.push_ch(a, '(') || !sa_b.push_c(a, s_t) || !sa_b.push_ch(a, ')') || !sa_b.push_str(a, pa)) return {nullptr, 0u};
  if (w == 32u && !is_exact_a) {
    if (!ua_b.push_ch(a, '(') || !ua_b.push_c(a, u_t) || !ua_b.push_ch(a, ')') || !ua_b.push_str(a, pa)) return {nullptr, 0u};
  } else {
    if (!ua_b.push_str(a, pa)) return {nullptr, 0u};
  }
  Str sa = sa_b.view();
  Str ua = ua_b.view();

  Str ub{nullptr, 0u};
  if (b_expr.n > 0u) {
    if (w == 32u && !is_exact_b) {
      if (!ub_b.push_ch(a, '(') || !ub_b.push_c(a, u_t) || !ub_b.push_ch(a, ')') || !ub_b.push_str(a, pb)) return {nullptr, 0u};
    } else {
      if (!ub_b.push_str(a, pb)) return {nullptr, 0u};
    }
    ub = ub_b.view();
  }

  StrBuf out{};
  auto finish = [&]() -> Str { return a.oom ? Str{nullptr, 0u} : out.view(); };
  if (kind == FlagProdKind::SUB) {
    if (!sb_b.push_ch(a, '(') || !sb_b.push_c(a, s_t) || !sb_b.push_ch(a, ')') || !sb_b.push_str(a, pb)) return {nullptr, 0u};
    Str sb = sb_b.view();
    switch (cc) {
      case FlagCC::EQ: out.push_str(a, ua); out.push_c(a, " == "); out.push_str(a, ub); return finish();
      case FlagCC::NE: out.push_str(a, ua); out.push_c(a, " != "); out.push_str(a, ub); return finish();
      case FlagCC::HS: out.push_str(a, ua); out.push_c(a, " >= "); out.push_str(a, ub); return finish();
      case FlagCC::LO: out.push_str(a, ua); out.push_c(a, " < ");  out.push_str(a, ub); return finish();
      case FlagCC::HI: out.push_str(a, ua); out.push_c(a, " > ");  out.push_str(a, ub); return finish();
      case FlagCC::LS: out.push_str(a, ua); out.push_c(a, " <= "); out.push_str(a, ub); return finish();
      case FlagCC::GE: out.push_str(a, sa); out.push_c(a, " >= "); out.push_str(a, sb); return finish();
      case FlagCC::LT: out.push_str(a, sa); out.push_c(a, " < ");  out.push_str(a, sb); return finish();
      case FlagCC::GT: out.push_str(a, sa); out.push_c(a, " > ");  out.push_str(a, sb); return finish();
      case FlagCC::LE: out.push_str(a, sa); out.push_c(a, " <= "); out.push_str(a, sb); return finish();
      case FlagCC::MI:
      case FlagCC::PL:
        out.push_ch(a, '('); out.push_c(a, s_t); out.push_c(a, ")("); out.push_c(a, u_t);
        out.push_c(a, ")("); out.push_str(a, ua); out.push_c(a, " - "); out.push_str(a, ub);
        out.push_c(a, cc == FlagCC::MI ? ") < 0" : ") >= 0");
        return finish();
      default: return {nullptr, 0u};
    }
  }
  if (kind == FlagProdKind::ADD) {
    StrBuf sum{};
    sum.push_ch(a, '('); sum.push_c(a, u_t); sum.push_c(a, ")(");
    sum.push_str(a, ua); sum.push_c(a, " + "); sum.push_str(a, ub); sum.push_ch(a, ')');
    if (a.oom) return {nullptr, 0u};
    Str su = sum.view();
    switch (cc) {
      case FlagCC::EQ: out.push_str(a, su); out.push_c(a, " == 0"); return finish();
      case FlagCC::NE: out.push_str(a, su); out.push_c(a, " != 0"); return finish();
      case FlagCC::MI: out.push_ch(a, '('); out.push_c(a, s_t); out.push_ch(a, ')'); out.push_str(a, su); out.push_c(a, " < 0"); return finish();
      case FlagCC::PL: out.push_ch(a, '('); out.push_c(a, s_t); out.push_ch(a, ')'); out.push_str(a, su); out.push_c(a, " >= 0"); return finish();
      case FlagCC::HS: out.push_str(a, su); out.push_c(a, " < "); out.push_str(a, ua); return finish();
      case FlagCC::LO: out.push_str(a, su); out.push_c(a, " >= "); out.push_str(a, ua); return finish();
      case FlagCC::HI: out.push_str(a, su); out.push_c(a, " < "); out.push_str(a, ua); out.push_c(a, " && "); out.push_str(a, su); out.push_c(a, " != 0"); return finish();
      case FlagCC::LS: out.push_str(a, su); out.push_c(a, " >= "); out.push_str(a, ua); out.push_c(a, " || "); out.push_str(a, su); out.push_c(a, " == 0"); return finish();
      default: return {nullptr, 0u};
    }
  }
  // TST / ANDS
  switch (cc) {
    case FlagCC::EQ: out.push_str(a, ua); out.push_c(a, " == 0"); return finish();
    case FlagCC::NE: out.push_str(a, ua); out.push_c(a, " != 0"); return finish();
    case FlagCC::MI:
    case FlagCC::LT: out.push_str(a, sa); out.push_c(a, " < 0"); return finish();
    case FlagCC::PL:
    case FlagCC::GE: out.push_str(a, sa); out.push_c(a, " >= 0"); return finish();
    case FlagCC::GT: out.push_str(a, sa); out.push_c(a, " > 0"); return finish();
    case FlagCC::LE: out.push_str(a, sa); out.push_c(a, " <= 0"); return finish();
    case FlagCC::VC:
    case FlagCC::LO:
    case FlagCC::LS: return str_c("1");
    case FlagCC::VS:
    case FlagCC::HS:
    case FlagCC::HI: return str_c("0");
    default: return {nullptr, 0u};
  }
}

static int32_t eval_flag_imm(FlagCC cc, uint32_t imm) {
  uint32_t N = (imm >> 3) & 1u;
  uint32_t Z = (imm >> 2) & 1u;
  uint32_t C = (imm >> 1) & 1u;
  uint32_t V = imm & 1u;
  switch (cc) {
    case FlagCC::EQ: return Z == 1u ? 1 : 0;
    case FlagCC::NE: return Z == 0u ? 1 : 0;
    case FlagCC::HS: return C == 1u ? 1 : 0;
    case FlagCC::LO: return C == 0u ? 1 : 0;
    case FlagCC::MI: return N == 1u ? 1 : 0;
    case FlagCC::PL: return N == 0u ? 1 : 0;
    case FlagCC::VS: return V == 1u ? 1 : 0;
    case FlagCC::VC: return V == 0u ? 1 : 0;
    case FlagCC::HI: return (C == 1u && Z == 0u) ? 1 : 0;
    case FlagCC::LS: return (C == 0u || Z == 1u) ? 1 : 0;
    case FlagCC::GE: return (N == V) ? 1 : 0;
    case FlagCC::LT: return (N != V) ? 1 : 0;
    case FlagCC::GT: return (Z == 0u && N == V) ? 1 : 0;
    case FlagCC::LE: return (Z == 1u || N != V) ? 1 : 0;
    default: return -1;
  }
}

struct FlagProd {
  FlagProdKind kind;
  uint32_t     w;
  Str          a;
  Str          b;
  Str          dest;
  char         op;
  bool         has_ccmp;
  Str          ccmp_cond;
  uint32_t     ccmp_imm;
  uint32_t     ccmp_start;
  uint32_t     ccmp_end;
  // commit fields
  AVec<uint32_t> readers_of;
  bool           capture_a;
  bool           capture_b;
  Str            temp_a;
  Str            temp_b;
};

static bool parse_flag_sub(Str code, FlagProd& out) {
  // ^\{ (uint32_t|uint64_t) __ca = (.+?), __cb = (.+?); \1 __cr = __ca ([-+]) __cb; __hex_nzcv = ([^;]+);(?: ([A-Za-z_][A-Za-z0-9_]*) = __cr;)? \}$
  out = FlagProd{};
  uint32_t p = 0u;
  if (!match_lit_c(code, p, "{ ")) return false;
  Str ty{nullptr, 0u};
  if (code.n >= p + 8u && bytes_eq(code.p + p, "uint32_t", 8u)) { ty = code.slice(p, p + 8u); p += 8u; out.w = 32u; }
  else if (code.n >= p + 8u && bytes_eq(code.p + p, "uint64_t", 8u)) { ty = code.slice(p, p + 8u); p += 8u; out.w = 64u; }
  else return false;
  if (!match_lit_c(code, p, " __ca = ")) return false;
  int32_t cb_pos = code.find_c(", __cb = ", p);
  if (cb_pos <= static_cast<int32_t>(p)) return false;
  out.a = code.slice(p, static_cast<uint32_t>(cb_pos)).trim();
  p = static_cast<uint32_t>(cb_pos) + 9u;
  // Find "; <ty> __cr = __ca "
  char pat_buf[40];
  // build "; uintXX_t __cr = __ca " on stack (len = 23)
  const char* s1 = "; ";
  const char* s2 = " __cr = __ca ";
  bytes_copy(pat_buf, s1, 2u);
  bytes_copy(pat_buf + 2u, ty.p, 8u);
  bytes_copy(pat_buf + 10u, s2, 13u);
  pat_buf[23] = '\0';
  int32_t cr_pos = code.find_c(pat_buf, p);
  if (cr_pos <= static_cast<int32_t>(p)) return false;
  out.b = code.slice(p, static_cast<uint32_t>(cr_pos)).trim();
  p = static_cast<uint32_t>(cr_pos) + 23u;
  if (p >= code.n || (code.p[p] != '-' && code.p[p] != '+')) return false;
  out.op = code.p[p];
  out.kind = (out.op == '-') ? FlagProdKind::SUB : FlagProdKind::ADD;
  ++p;
  if (!match_lit_c(code, p, " __cb; __hex_nzcv = ")) return false;
  int32_t semi = code.find_char(';', p);
  if (semi <= static_cast<int32_t>(p)) return false;
  Str nzcv_expr = code.slice(p, static_cast<uint32_t>(semi));
  if (nzcv_expr.find_c("__cin") >= 0) return false;
  if (out.op == '-') {
    if (nzcv_expr.find_c("__ca >= __cb") < 0) return false;
  } else {
    if (nzcv_expr.find_c("__cr < __ca") < 0) return false;
  }
  p = static_cast<uint32_t>(semi) + 1u;
  if (p + 2u == code.n && code.p[p] == ' ' && code.p[p + 1u] == '}') {
    out.dest = {nullptr, 0u};
    return true;
  }
  if (p >= code.n || code.p[p] != ' ') return false;
  ++p;
  uint32_t ds = p;
  if (p >= code.n || !is_ident_start(code.p[p])) return false;
  while (p < code.n && is_word(code.p[p])) ++p;
  out.dest = code.slice(ds, p);
  if (!match_lit_c(code, p, " = __cr; }") || p != code.n) return false;
  return true;
}

static bool parse_flag_tst(Str code, FlagProd& out) {
  // ^\{ (uint32_t|uint64_t) __tr = (.+?); __hex_nzcv = ([^;]+);(?: ([A-Za-z_][A-Za-z0-9_]*) = __tr;)? \}$
  out = FlagProd{};
  uint32_t p = 0u;
  if (!match_lit_c(code, p, "{ ")) return false;
  if (code.n >= p + 8u && bytes_eq(code.p + p, "uint32_t", 8u)) { p += 8u; out.w = 32u; }
  else if (code.n >= p + 8u && bytes_eq(code.p + p, "uint64_t", 8u)) { p += 8u; out.w = 64u; }
  else return false;
  if (!match_lit_c(code, p, " __tr = ")) return false;
  int32_t nz_pos = code.find_c("; __hex_nzcv = ", p);
  if (nz_pos <= static_cast<int32_t>(p)) return false;
  out.a = code.slice(p, static_cast<uint32_t>(nz_pos)).trim();
  out.kind = FlagProdKind::TST;
  p = static_cast<uint32_t>(nz_pos) + 15u;
  int32_t semi = code.find_char(';', p);
  if (semi <= static_cast<int32_t>(p)) return false;
  p = static_cast<uint32_t>(semi) + 1u;
  if (p + 2u == code.n && code.p[p] == ' ' && code.p[p + 1u] == '}') {
    out.dest = {nullptr, 0u};
    return true;
  }
  if (p >= code.n || code.p[p] != ' ') return false;
  ++p;
  uint32_t ds = p;
  if (p >= code.n || !is_ident_start(code.p[p])) return false;
  while (p < code.n && is_word(code.p[p])) ++p;
  out.dest = code.slice(ds, p);
  if (!match_lit_c(code, p, " = __tr; }") || p != code.n) return false;
  return true;
}

static bool is_nzcv_decl(Str code) {
  // /^(?:uint32_t|uint32)\s+__hex_nzcv\s*=\s*0u?;$/
  uint32_t p = 0u;
  if (code.starts_with_c("uint32_t")) p = 8u;
  else if (code.starts_with_c("uint32")) p = 6u;
  else return false;
  if (p >= code.n || !is_ws(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (!match_lit_c(code, p, "__hex_nzcv")) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '0') return false;
  ++p;
  if (p < code.n && code.p[p] == 'u') ++p;
  return p + 1u == code.n && code.p[p] == ';';
}

static bool writes_nzcv(Str code) {
  // /__hex_nzcv\s*(?:<<|>>|[-+*/%&|^])?=(?!=)/
  uint32_t from = 0u;
  for (;;) {
    int32_t at = code.find_c("__hex_nzcv", from);
    if (at < 0) return false;
    uint32_t p = static_cast<uint32_t>(at) + 10u;
    from = p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p + 2u <= code.n && ((code.p[p] == '<' && code.p[p + 1u] == '<') ||
                             (code.p[p] == '>' && code.p[p + 1u] == '>'))) {
      p += 2u;
    } else if (p < code.n && (code.p[p] == '-' || code.p[p] == '+' || code.p[p] == '*' ||
                              code.p[p] == '/' || code.p[p] == '%' || code.p[p] == '&' ||
                              code.p[p] == '|' || code.p[p] == '^')) {
      ++p;
    }
    if (p < code.n && code.p[p] == '=' && (p + 1u >= code.n || code.p[p + 1u] != '=')) {
      return true;
    }
  }
}

static bool has_nzcv_outside_lhs(Str code) {
  // Check if __hex_nzcv appears anywhere NOT immediately followed by \s*=(?!=)
  uint32_t from = 0u;
  for (;;) {
    int32_t at = code.find_c("__hex_nzcv", from);
    if (at < 0) return false;
    uint32_t p = static_cast<uint32_t>(at) + 10u;
    from = p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p < code.n && code.p[p] == '=' && (p + 1u >= code.n || code.p[p + 1u] != '=')) {
      continue; // this occurrence is stripped by /__hex_nzcv\s*=(?!=)/g
    }
    return true;
  }
}

static bool is_if_open_line(Str code, Str& cond_out) {
  // /^if\s*\((.+)\)\s*\{$/
  if (!code.starts_with_c("if") || code.n < 6u) return false;
  uint32_t p = 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  uint32_t end = code.n;
  if (code.p[end - 1u] != '{') return false;
  --end;
  while (end > p && is_ws(code.p[end - 1u])) --end;
  if (end <= p + 1u || code.p[end - 1u] != ')') return false;
  cond_out = code.slice(p + 1u, end - 1u).trim();
  return cond_out.n > 0u;
}

static bool is_close_while_line(Str code) {
  // /^\}\s*while\s*\(/
  if (code.n == 0u || code.p[0] != '}') return false;
  uint32_t p = 1u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 5u > code.n || !bytes_eq(code.p + p, "while", 5u)) return false;
  p += 5u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p < code.n && code.p[p] == '(';
}

static bool is_do_open_line(Str code) {
  // /^do\s*\{$/
  if (!code.starts_with_c("do") || code.n < 3u) return false;
  uint32_t p = 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p + 1u == code.n && code.p[p] == '{';
}

static bool is_break_or_continue_semi(Str code) {
  uint32_t p = 0u;
  if (code.starts_with_c("break")) p = 5u;
  else if (code.starts_with_c("continue")) p = 8u;
  else return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p + 1u == code.n && code.p[p] == ';';
}

// ============================================================================
// retype_pointers Helpers (JS L1932-2106)
// ============================================================================

static uint64_t retype_elem_size(Str t) {
  if (t.eq_c("_BYTE") || t.eq_c("char") || t.eq_c("__int8") || t.eq_c("unsigned __int8")) return 1ULL;
  if (t.eq_c("_WORD") || t.eq_c("__int16") || t.eq_c("unsigned __int16") || t.eq_c("short")) return 2ULL;
  if (t.eq_c("_DWORD") || t.eq_c("int") || t.eq_c("unsigned int") || t.eq_c("float")) return 4ULL;
  if (t.eq_c("_QWORD") || t.eq_c("__int64") || t.eq_c("unsigned __int64") || t.eq_c("double")) return 8ULL;
  if (t.eq_c("_OWORD")) return 16ULL;
  return 0ULL;
}

static Str retype_elem_type(VolatileArena& a, Str t) {
  Str s = t.trim();
  if (s.starts_with_c("const") && s.n > 5u && is_ws(s.p[5])) {
    s = s.slice(5u, s.n).trim();
  }
  StrBuf sb{};
  bool prev_ws = false;
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (is_ws(s.p[i])) {
      prev_ws = true;
    } else {
      if (prev_ws && sb.len > 0u) {
        if (!sb.push_ch(a, ' ')) return {nullptr, 0u};
      }
      prev_ws = false;
      if (!sb.push_ch(a, s.p[i])) return {nullptr, 0u};
    }
  }
  return sb.view().trim();
}

static bool match_deref_type_at(Str s, uint32_t pos, uint32_t& end_out) {
  // (?:const\s+)?(?:unsigned\s+__int(?:8|16|64)|unsigned\s+int|__int(?:8|16|64)|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|int|char|short|float|double)
  uint32_t p = pos;
  if (p + 5u <= s.n && bytes_eq(s.p + p, "const", 5u) && p + 5u < s.n && is_ws(s.p[p + 5u])) {
    p += 5u;
    while (p < s.n && is_ws(s.p[p])) ++p;
  }
  if (p + 8u <= s.n && bytes_eq(s.p + p, "unsigned", 8u) && p + 8u < s.n && is_ws(s.p[p + 8u])) {
    uint32_t q = p + 8u;
    while (q < s.n && is_ws(s.p[q])) ++q;
    if (q + 6u <= s.n && bytes_eq(s.p + q, "__int8", 6u)) { end_out = q + 6u; return true; }
    if (q + 7u <= s.n && (bytes_eq(s.p + q, "__int16", 7u) || bytes_eq(s.p + q, "__int64", 7u))) { end_out = q + 7u; return true; }
    if (q + 3u <= s.n && bytes_eq(s.p + q, "int", 3u)) { end_out = q + 3u; return true; }
    return false;
  }
  static const char* const kTypes[] = {
    "__int16", "__int64", "__int8", "_DWORD", "_QWORD", "_OWORD",
    "double", "_BYTE", "_WORD", "short", "float", "char", "int",
  };
  for (uint32_t i = 0u; i < sizeof(kTypes) / sizeof(kTypes[0]); ++i) {
    Str kt = str_c(kTypes[i]);
    if (p + kt.n <= s.n && bytes_eq(s.p + p, kt.p, kt.n)) {
      end_out = p + kt.n;
      return true;
    }
  }
  return false;
}

static bool match_deref_off_at(Str s, uint32_t pos, Str X,
                               Str& t0_out, uint32_t& x_pos_out, char& sign_out, Str& lit_out, uint32_t& end_out) {
  // \*\(\s*(DEREF_TYPE_SRC)\s*\*\s*\)\s*\(\s*X\b\s*([+-])\s*(0[xX][0-9A-Fa-f]+|\d+)\s*\)
  if (pos + 2u > s.n || s.p[pos] != '*' || s.p[pos + 1u] != '(') return false;
  uint32_t p = pos + 2u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  uint32_t t_start = p, t_end = 0u;
  if (!match_deref_type_at(s, p, t_end)) return false;
  p = t_end;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != '*') return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != ')') return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != '(') return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  uint32_t x_pos = p;
  if (p + X.n > s.n || !bytes_eq(s.p + p, X.p, X.n)) return false;
  p += X.n;
  if (p < s.n && is_word(s.p[p])) return false;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || (s.p[p] != '+' && s.p[p] != '-')) return false;
  char sign = s.p[p++];
  while (p < s.n && is_ws(s.p[p])) ++p;
  uint32_t lit_start = p, lit_end = 0u;
  if (!match_num_lit_at(s, p, lit_end)) return false;
  p = lit_end;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != ')') return false;
  t0_out = s.slice(t_start, t_end);
  x_pos_out = x_pos;
  sign_out = sign;
  lit_out = s.slice(lit_start, lit_end);
  end_out = p + 1u;
  return true;
}

static bool match_deref_bare_at(Str s, uint32_t pos, Str X,
                                Str& t0_out, uint32_t& x_pos_out, uint32_t& end_out) {
  // \*\(\s*(DEREF_TYPE_SRC)\s*\*\s*\)\s*X\b(?!\s*(?:[\[(.]|->|\+\+|--))
  if (pos + 2u > s.n || s.p[pos] != '*' || s.p[pos + 1u] != '(') return false;
  uint32_t p = pos + 2u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  uint32_t t_start = p, t_end = 0u;
  if (!match_deref_type_at(s, p, t_end)) return false;
  p = t_end;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != '*') return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != ')') return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  uint32_t x_pos = p;
  if (p + X.n > s.n || !bytes_eq(s.p + p, X.p, X.n)) return false;
  p += X.n;
  if (p < s.n && is_word(s.p[p])) return false;
  uint32_t la = p;
  while (la < s.n && is_ws(s.p[la])) ++la;
  if (la < s.n) {
    char c = s.p[la];
    if (c == '[' || c == '(' || c == '.') return false;
    if (la + 1u < s.n) {
      char c2 = s.p[la + 1u];
      if ((c == '-' && c2 == '>') || (c == '+' && c2 == '+') || (c == '-' && c2 == '-')) return false;
    }
  }
  t0_out = s.slice(t_start, t_end);
  x_pos_out = x_pos;
  end_out = p;
  return true;
}

static bool match_step_stmt(Str code, Str X, char& sign_out, Str& lit_out) {
  // ^X\s*([-+])=\s*(0[xX][0-9A-Fa-f]+|\d+);$
  if (code.n < X.n + 4u || !bytes_eq(code.p, X.p, X.n)) return false;
  uint32_t p = X.n;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 2u > code.n || (code.p[p] != '+' && code.p[p] != '-') || code.p[p + 1u] != '=') return false;
  sign_out = code.p[p];
  p += 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  uint32_t lit_start = p, lit_end = 0u;
  if (!match_num_lit_at(code, p, lit_end)) return false;
  if (lit_end + 1u != code.n || code.p[lit_end] != ';') return false;
  lit_out = code.slice(lit_start, lit_end);
  return true;
}

static bool is_assign_lhs_x(Str code, Str X) {
  if (code.n < X.n + 1u || !bytes_eq(code.p, X.p, X.n)) return false;
  uint32_t p = X.n;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p < code.n && code.p[p] == '=' && (p + 1u >= code.n || code.p[p + 1u] != '=');
}

static bool match_assign_full_x(Str code, Str X, Str& rhs_out) {
  if (!is_assign_lhs_x(code, X) || code.n == 0u || code.p[code.n - 1u] != ';') return false;
  uint32_t p = X.n;
  while (p < code.n && is_ws(code.p[p])) ++p;
  ++p; // skip '='
  while (p < code.n && is_ws(code.p[p])) ++p;
  Str rhs = code.slice(p, code.n - 1u).trim();
  if (rhs.n == 0u) return false;
  rhs_out = rhs;
  return true;
}

static bool add_unique_u32(VolatileArena& a, AVec<uint32_t>& vec, uint32_t v) {
  for (uint32_t i = 0u; i < vec.len; ++i) if (vec[i] == v) return true;
  return vec.push(a, v);
}

static StyleRec* find_rec_by_id(AVec<StyleRec>& body, uint32_t rec_id) {
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (body[i].rec_id == rec_id) return &body[i];
  }
  return nullptr;
}

}  // namespace

// ============================================================================
// 1. find_signature (JS L675-702)
// ============================================================================

int32_t find_signature(const AVec<StyleRec>& recs, uint32_t start, uint32_t end) {
  if (end > recs.len) end = recs.len;
  for (uint32_t i = start; i + 1u < end; ++i) {
    const StyleRec& r = recs[i];
    if (r.blank()) continue;
    bool has_knr = r.code.ends_with_c("{") && !r.code.ends_with_c(";{");
    Str sig_text = has_knr ? r.code.slice(0u, r.code.n - 1u).trim() : r.code;
    uint32_t fw_end = 0u;
    while (fw_end < sig_text.n && !is_ws(sig_text.p[fw_end]) && sig_text.p[fw_end] != '(') ++fw_end;
    Str first_word = sig_text.slice(0u, fw_end);
    bool is_sig = (r.kind == HEX_STYLE_KIND_SIG);
    if (!is_sig && !is_keyword(first_word) && !first_word.eq_c("typedef") &&
        !sig_text.starts_with_c("#") && sig_text.ends_with_c(")") &&
        sig_text.find_char(';') < 0) {
      SigHeadParts shp{};
      is_sig = split_sig_head(sig_text, shp);
    }
    if (!is_sig) continue;
    if (has_knr) {
      for (uint32_t k = i + 1u; k < end; ++k) {
        if (!recs[k].blank() && recs[k].code.eq_c("}") && recs[k].indent == r.indent) {
          return static_cast<int32_t>(i);
        }
      }
      continue;
    }
    uint32_t j = i + 1u;
    while (j < end && recs[j].blank()) ++j;
    if (j < end && recs[j].code.eq_c("{")) return static_cast<int32_t>(i);
    if (r.kind == HEX_STYLE_KIND_SIG) return -1;
  }
  return -1;
}

// ============================================================================
// 2. parse_signature (JS L704-748)
// ============================================================================

SigInfo parse_signature(VolatileArena& a, Str code) {
  SigInfo out{};
  SigHeadParts shp{};
  if (!split_sig_head(code, shp)) return out;

  // Strip \b(?:static|inline|extern|__attribute__\(\([^)]*\)\))\s* globally from ret_raw
  StrBuf ret_clean{};
  for (uint32_t i = 0u; i < shp.ret_raw.n; ) {
    if (match_word_at(shp.ret_raw, i, "static", 6u) ||
        match_word_at(shp.ret_raw, i, "inline", 6u) ||
        match_word_at(shp.ret_raw, i, "extern", 6u)) {
      i += 6u;
      while (i < shp.ret_raw.n && is_ws(shp.ret_raw.p[i])) ++i;
      continue;
    }
    if (i + 15u <= shp.ret_raw.n && bytes_eq(shp.ret_raw.p + i, "__attribute__((", 15u) &&
        (i == 0u || !is_word(shp.ret_raw.p[i - 1u]))) {
      uint32_t k = i + 15u;
      while (k < shp.ret_raw.n && shp.ret_raw.p[k] != ')') ++k;
      if (k + 1u < shp.ret_raw.n && shp.ret_raw.p[k] == ')' && shp.ret_raw.p[k + 1u] == ')') {
        i = k + 2u;
        while (i < shp.ret_raw.n && is_ws(shp.ret_raw.p[i])) ++i;
        continue;
      }
    }
    if (!ret_clean.push_ch(a, shp.ret_raw.p[i])) return out;
    ++i;
  }
  Str ret = norm_type_str(a, ret_clean.view());
  if (a.oom || ret.n == 0u) return out;

  out.ret = ret;
  out.name = shp.name;

  Str inner = shp.inner_params;
  if (inner.n > 0u && !inner.eq_c("void")) {
    AVec<Str> parts{};
    if (!split_top(a, inner, ',', parts)) return out;
    for (uint32_t i = 0u; i < parts.len; ++i) {
      Str pt = parts[i].trim();
      if (pt.n == 0u) continue;
      // Normal param: /^(.*?[\s*])([A-Za-z_][A-Za-z0-9_]*)$/
      uint32_t k = pt.n;
      while (k > 0u && is_word(pt.p[k - 1u])) --k;
      if (k > 0u && k < pt.n && (is_ws(pt.p[k - 1u]) || pt.p[k - 1u] == '*') && is_ident_start(pt.p[k])) {
        Str ptype = norm_type_str(a, pt.slice(0u, k));
        if (a.oom || !out.params.set(a, pt.slice(k, pt.n), ptype)) return out;
        continue;
      }
      // #10223 (ida-style.test.mjs): keep the declarator suffix of
      // float (*fp)(int) and double (*row)[4]. Dropping their names
      // would turn !(fp(i) > 0) into <= 0, which differs for NaN.
      if (pt.p[pt.n - 1u] == ')' || pt.p[pt.n - 1u] == ']') {
        Str id{};
        if (!visit_fp_declarators(pt, [&](Str name) { id = name; return true; })) return out;
        if (id.n) {
          const auto offset = static_cast<uint32_t>(id.p - pt.p);
          StrBuf type{};
          if (!type.push_str(a, pt.slice(0u, offset)) ||
              !type.push_str(a, pt.slice(offset + id.n, pt.n))) return out;
          const Str ptype = norm_type_str(a, type.view());
          if (a.oom) return out;
          if (is_fp_operand_type(ptype)) {
            if (!out.params.set(a, id, ptype)) return out;
            continue;
          }
        }
      }
      // WRAPPED_PARAM_RE: /^(.*?[\s*])\(\(\s*(?:uint64|uint64_t|unsigned __int64)\s*\)\s*\(\s*uintptr_t\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)$/
      if (pt.p[pt.n - 1u] == ')') {
        int32_t wopen = match_paren_backward(pt, pt.n - 1u);
        if (wopen > 0 && (is_ws(pt.p[wopen - 1]) || pt.p[wopen - 1] == '*')) {
          uint32_t p = static_cast<uint32_t>(wopen) + 1u;
          if (p < pt.n && pt.p[p] == '(') {
            ++p;
            while (p < pt.n && is_ws(pt.p[p])) ++p;
            bool ok_u64 = false;
            if (p + 16u <= pt.n && bytes_eq(pt.p + p, "unsigned __int64", 16u)) { p += 16u; ok_u64 = true; }
            else if (p + 8u <= pt.n && bytes_eq(pt.p + p, "uint64_t", 8u)) { p += 8u; ok_u64 = true; }
            else if (p + 6u <= pt.n && bytes_eq(pt.p + p, "uint64", 6u)) { p += 6u; ok_u64 = true; }
            if (ok_u64) {
              while (p < pt.n && is_ws(pt.p[p])) ++p;
              if (p < pt.n && pt.p[p] == ')') {
                ++p;
                while (p < pt.n && is_ws(pt.p[p])) ++p;
                if (p < pt.n && pt.p[p] == '(') {
                  ++p;
                  while (p < pt.n && is_ws(pt.p[p])) ++p;
                  if (match_lit_c(pt, p, "uintptr_t")) {
                    while (p < pt.n && is_ws(pt.p[p])) ++p;
                    if (p < pt.n && pt.p[p] == ')') {
                      ++p;
                      while (p < pt.n && is_ws(pt.p[p])) ++p;
                      uint32_t ns = p;
                      if (p < pt.n && is_ident_start(pt.p[p])) {
                        while (p < pt.n && is_word(pt.p[p])) ++p;
                        Str pname = pt.slice(ns, p);
                        while (p < pt.n && is_ws(pt.p[p])) ++p;
                        if (p + 1u == pt.n && pt.p[p] == ')') {
                          Str ptype = norm_type_str(a, pt.slice(0u, static_cast<uint32_t>(wopen)));
                          if (a.oom || !out.params.set(a, pname, ptype)) return out;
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
    }
  }
  out.valid = !a.oom;
  return out;
}

// ============================================================================
// 3. parse_decl (JS L866-871) & is_decl_rec
// ============================================================================

ParsedDecl parse_decl(Str code) {
  ParsedDecl out{};
  if (code.n < 4u || code.p[code.n - 1u] != ';' || code.find_char('\n') >= 0) return out;
  uint32_t i = 0u;
  uint32_t qual_pos[16];
  uint32_t n_quals = 0u;
  // Prefix qualifiers: (?:(?:const|unsigned|signed|struct|union|enum)\s+)*
  for (;;) {
    uint32_t ws = i;
    while (ws < code.n && is_alpha(code.p[ws])) ++ws;
    Str w = code.slice(i, ws);
    if (w.n > 0u && is_decl_qual_word(w) && ws < code.n && is_ws(code.p[ws])) {
      uint32_t next = ws;
      while (next < code.n && is_ws(code.p[next])) ++next;
      if (next < code.n && is_ident_start(code.p[next])) {
        if (n_quals < 16u) qual_pos[n_quals++] = i;
        i = next;
        continue;
      }
    }
    break;
  }

  auto try_parse_decl = [&](uint32_t start_i, ParsedDecl& res) -> bool {
    uint32_t cur = start_i;
    // Base type ident
    if (cur >= code.n || !is_ident_start(code.p[cur])) return false;
    while (cur < code.n && is_word(code.p[cur])) ++cur;
    uint32_t type_end = cur;

    // Optional suffixes: (?:\s+(?:int|long|char|short|__int\d+))*
    for (;;) {
      uint32_t sp = type_end;
      while (sp < code.n && is_ws(code.p[sp])) ++sp;
      if (sp == type_end || sp >= code.n) break;
      uint32_t we = sp;
      while (we < code.n && is_word(code.p[we])) ++we;
      if (we == sp || !is_decl_suffix_word(code.slice(sp, we))) break;
      uint32_t la = we;
      while (la < code.n && is_ws(code.p[la])) ++la;
      if (la < code.n && (code.p[la] == '*' || (la > we && is_ident_start(code.p[la])))) {
        type_end = we;
      } else {
        break;
      }
    }

    // Optional stars: (?:\s*\*+)?
    bool had_star = false;
    {
      uint32_t sp = type_end;
      while (sp < code.n && is_ws(code.p[sp])) ++sp;
      if (sp < code.n && code.p[sp] == '*') {
        had_star = true;
        while (sp < code.n && code.p[sp] == '*') ++sp;
        type_end = sp;
      }
    }

    Str type_trim = code.slice(0u, type_end).trim();

    // Separator between type and name: \s*\b
    uint32_t p = type_end;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (!had_star && p == type_end) return false;
    if (p >= code.n || !is_ident_start(code.p[p])) return false;
    uint32_t name_s = p;
    while (p < code.n && is_word(code.p[p])) ++p;
    Str name = code.slice(name_s, p);

    while (p < code.n && is_ws(code.p[p])) ++p;
    Str init{nullptr, 0u};
    bool has_init = false;
    if (p < code.n && code.p[p] == '=') {
      ++p;
      while (p < code.n && is_ws(code.p[p])) ++p;
      if (p + 1u >= code.n) return false;
      init = code.slice(p, code.n - 1u).trim();
      if (init.n == 0u) return false;
      has_init = true;
    } else if (p + 1u != code.n || code.p[p] != ';') {
      return false;
    }

    if (is_keyword(type_trim) || type_trim.eq_c("return")) return false;
    if (!c_is_type_name(type_trim) && !type_trim.ends_with_c("*")) return false;

    res.type = type_trim;
    res.name = name;
    res.init = init;
    res.has_init = has_init;
    res.is_array = false;
    res.valid = true;
    return true;
  };

  if (try_parse_decl(i, out)) return out;
  for (int32_t qi = static_cast<int32_t>(n_quals) - 1; qi >= 0; --qi) {
    if (try_parse_decl(qual_pos[static_cast<uint32_t>(qi)], out)) return out;
  }
  return out;
}

bool is_decl_rec(const StyleRec& r) {
  if (r.blank() || r.removed()) return false;
  if (starts_with_word(r.code, "return")) return false;
  if (r.kind == HEX_STYLE_KIND_DECL || r.is_decl()) return true;
  return parse_decl(r.code).valid;
}

// ============================================================================
// 4. expand_one_liners (JS L751-850)
// ============================================================================

bool expand_one_liners(StyleCtx& ctx, const AVec<StyleRec>& body, AVec<StyleRec>& out) {
  out.len = 0u;
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (ctx.check_oom()) return false;
    const StyleRec& r = body[i];
    if (r.blank()) {
      if (!out.push(ctx.a, r)) { ctx.oom = true; return false; }
      continue;
    }
    Str code = r.code;
    bool is_group = code.n >= 2u && code.p[0] == '{' && code.p[code.n - 1u] == '}';
    bool is_kw = false;
    if (code.starts_with_c("if")) {
      uint32_t p = 2u;
      while (p < code.n && is_ws(code.p[p])) ++p;
      if (p < code.n && code.p[p] == '(') is_kw = true;
    } else if (code.starts_with_c("while")) {
      uint32_t p = 5u;
      while (p < code.n && is_ws(code.p[p])) ++p;
      if (p < code.n && code.p[p] == '(') is_kw = true;
    }
    if (!is_kw && !is_group) {
      if (!out.push(ctx.a, r)) { ctx.oom = true; return false; }
      continue;
    }
    AVec<StmtNode*> parsed{};
    if (!parse_statement_list(ctx.a, code, parsed, 0u) ||
        (parsed.len == 1u && parsed[0]->kind == StmtNodeKind::SIMPLE)) {
      if (ctx.check_oom()) return false;
      if (!out.push(ctx.a, r)) { ctx.oom = true; return false; }
      continue;
    }
    AVec<StyleRec> emitted{};
    for (uint32_t k = 0u; k < parsed.len; ++k) {
      if (!emit_stmt_node(ctx, r, parsed[k], r.indent, emitted)) return false;
    }
    if (emitted.len > 0u && r.cmt.n > 0u) emitted[0].cmt = r.cmt;
    for (uint32_t k = 0u; k < emitted.len; ++k) {
      if (!out.push(ctx.a, emitted[k])) { ctx.oom = true; return false; }
    }
  }
  return !ctx.check_oom();
}

// ============================================================================
// 5. split_declarations (JS L853-864)
// ============================================================================

bool split_declarations(StyleCtx& ctx, const AVec<StyleRec>& body, AVec<StyleRec>& out) {
  out.len = 0u;
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (ctx.check_oom()) return false;
    const StyleRec& r = body[i];
    if (r.indent != ctx.body_indent || r.blank() || r.removed()) {
      if (!out.push(ctx.a, r)) { ctx.oom = true; return false; }
      continue;
    }
    Str code = r.code;
    if (code.n < 5u || code.p[code.n - 1u] != ';') {
      if (!out.push(ctx.a, r)) { ctx.oom = true; return false; }
      continue;
    }
    // /^((?:(?:const|unsigned|signed|struct|union|enum)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:int|long|char|short|__int\d+))*)\s+([^;]+);$/
    uint32_t p = 0u;
    for (;;) {
      uint32_t ws = p;
      while (ws < code.n && is_alpha(code.p[ws])) ++ws;
      Str w = code.slice(p, ws);
      if (w.n > 0u && is_decl_qual_word(w) && ws < code.n && is_ws(code.p[ws])) {
        uint32_t next = ws;
        while (next < code.n && is_ws(code.p[next])) ++next;
        if (next < code.n && is_ident_start(code.p[next])) { p = next; continue; }
      }
      break;
    }
    if (p >= code.n || !is_ident_start(code.p[p])) {
      if (!out.push(ctx.a, r)) { ctx.oom = true; return false; }
      continue;
    }
    while (p < code.n && is_word(code.p[p])) ++p;
    uint32_t type_end = p;
    for (;;) {
      uint32_t sp = type_end;
      while (sp < code.n && is_ws(code.p[sp])) ++sp;
      if (sp == type_end || sp >= code.n) break;
      uint32_t we = sp;
      while (we < code.n && is_word(code.p[we])) ++we;
      if (we == sp || !is_decl_suffix_word(code.slice(sp, we))) break;
      uint32_t la = we;
      while (la < code.n && is_ws(code.p[la])) ++la;
      if (la > we && la < code.n - 1u) type_end = we;
      else break;
    }
    uint32_t sp = type_end;
    while (sp < code.n && is_ws(code.p[sp])) ++sp;
    if (sp == type_end || sp >= code.n - 1u) {
      if (!out.push(ctx.a, r)) { ctx.oom = true; return false; }
      continue;
    }
    Str type_str = code.slice(0u, type_end);
    Str rest = code.slice(sp, code.n - 1u);
    // REG-SPLIT-UNTAGGED-DECL (#10223): plain-text input carries no decl kind and
    // parse_decl accepts one declarator only, so "float v54, v55;" was skipped
    // and neither name was typed. A leading known type name marks it instead.
    if (!is_decl_rec(r) && !c_is_type_name(type_str)) {
      if (!out.push(ctx.a, r)) { ctx.oom = true; return false; }
      continue;
    }
    // REG-SPLIT-INDEXED-INIT (#10223): "float v1 = a1[5], v2 = a1[6];" must be
    // split too. Bailing on an indexed initializer hid both names from the
    // float-type table, and !(v2 > v1) became v2 <= v1 (wrong for NaN). Array
    // declarators are still rejected below: a name must be followed by '='.
    if (rest.find_char(';') >= 0 || rest.find_char('{') >= 0) {
      if (!out.push(ctx.a, r)) { ctx.oom = true; return false; }
      continue;
    }
    AVec<Str> parts{};
    if (!split_top(ctx.a, rest, ',', parts)) { ctx.oom = true; return false; }
    bool all_ok = (parts.len >= 2u);
    for (uint32_t k = 0u; all_ok && k < parts.len; ++k) {
      Str pt = parts[k].trim();
      uint32_t q = 0u;
      if (q < pt.n && pt.p[q] == '*') {
        while (q < pt.n && pt.p[q] == '*') ++q;
        while (q < pt.n && is_ws(pt.p[q])) ++q;
      }
      if (q >= pt.n || !is_ident_start(pt.p[q])) { all_ok = false; break; }
      while (q < pt.n && is_word(pt.p[q])) ++q;
      while (q < pt.n && is_ws(pt.p[q])) ++q;
      if (q < pt.n) {
        if (pt.p[q] != '=') { all_ok = false; break; }
        ++q;
        while (q < pt.n && is_ws(pt.p[q])) ++q;
        if (q >= pt.n) { all_ok = false; break; }
      }
    }
    if (!all_ok) {
      if (!out.push(ctx.a, r)) { ctx.oom = true; return false; }
      continue;
    }
    for (uint32_t k = 0u; k < parts.len; ++k) {
      Str pt = parts[k].trim();
      StrBuf sb{};
      if (!sb.push_str(ctx.a, type_str) || !sb.push_ch(ctx.a, ' ') ||
          !sb.push_str(ctx.a, pt) || !sb.push_ch(ctx.a, ';')) {
        ctx.oom = true;
        return false;
      }
      if (!out.push(ctx.a, ctx.make_rec(
              r.src_idx, r.indent, sb.view(), r.lit_start, r.lit_count,
              Str{nullptr, 0u}, HEX_STYLE_KIND_DECL, false, false, true))) {
        ctx.oom = true;
        return false;
      }
    }
  }
  return !ctx.check_oom();
}

// ============================================================================
// 6. rewrite_neon (JS L874-905)
// ============================================================================

Str rewrite_neon(StyleCtx& ctx, Str code) {
  if (code.n < 20u || code.p[0] != '{' || code.p[code.n - 1u] != '}') return {nullptr, 0u};

  // 1. LANE_DUP_RE (when opt_neon_dup())
  if (ctx.opt_neon_dup()) {
    // ^\{ (u?int\d+_t) __el = (.+?); uint128 __vr = 0; for \(int __k = 0; __k < (\d+); \+\+__k\) __vr \|= \(uint128\)__el << \(__k \* (\d+)\); (\w+) = __vr; \}$
    uint32_t p = 0u;
    uint32_t lt_end = 0u;
    if (match_lit_c(code, p, "{ ") && parse_uint_int_t_at(code, p, lt_end)) {
      Str lt = code.slice(p, lt_end);
      p = lt_end;
      if (match_lit_c(code, p, " __el = ")) {
        int32_t mid = code.find_c("; uint128 __vr = 0; for (int __k = 0; __k < ", p);
        if (mid > static_cast<int32_t>(p)) {
          Str el_expr = code.slice(p, static_cast<uint32_t>(mid)).trim();
          p = static_cast<uint32_t>(mid) + 44u;
          uint32_t lanes_end = 0u, lanes = 0u;
          if (parse_digits_u32(code, p, lanes_end, lanes)) {
            p = lanes_end;
            if (match_lit_c(code, p, "; ++__k) __vr |= (uint128)__el << (__k * ")) {
              uint32_t es_end = 0u, esize = 0u;
              if (parse_digits_u32(code, p, es_end, esize)) {
                Str esize_s = code.slice(p, es_end);
                p = es_end;
                if (match_lit_c(code, p, "); ")) {
                  uint32_t d_end = 0u;
                  if (parse_word_at(code, p, d_end)) {
                    Str d = code.slice(p, d_end);
                    p = d_end;
                    if (match_lit_c(code, p, " = __vr; }") && p == code.n) {
                      uint32_t bits = lanes * esize;
                      char sign = (lt.p[0] == 'u') ? 'u' : 's';
                      StrBuf sb{};
                      if (!sb.push_str(ctx.a, d) || !sb.push_c(ctx.a, " = vdup") ||
                          (bits == 128u && !sb.push_ch(ctx.a, 'q')) ||
                          !sb.push_c(ctx.a, "_n_") || !sb.push_ch(ctx.a, sign) ||
                          !sb.push_str(ctx.a, esize_s) || !sb.push_ch(ctx.a, '(') ||
                          !sb.push_str(ctx.a, el_expr) || !sb.push_c(ctx.a, ");")) {
                        ctx.oom = true;
                        return {nullptr, 0u};
                      }
                      return sb.view();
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

  // 2. LANE_BINOP_RE
  {
    uint32_t p = 0u;
    uint32_t lanes_end = 0u, lanes = 0u;
    if (match_lit_c(code, p, "{ uint128 __vr = 0; for (int __k = 0; __k < ") &&
        parse_digits_u32(code, p, lanes_end, lanes)) {
      p = lanes_end;
      uint32_t lt_end = 0u;
      if (match_lit_c(code, p, "; ++__k) { ") && parse_uint_int_t_at(code, p, lt_end)) {
        Str lt = code.slice(p, lt_end);
        p = lt_end;
        uint32_t a_end = 0u;
        if (match_lit_c(code, p, " __a = (") && p + lt.n <= code.n && bytes_eq(code.p + p, lt.p, lt.n)) {
          p += lt.n;
          if (match_lit_c(code, p, ")(") && parse_word_at(code, p, a_end)) {
            Str a_var = code.slice(p, a_end);
            p = a_end;
            uint32_t es_end = 0u, esize = 0u;
            if (match_lit_c(code, p, " >> (__k * ") && parse_digits_u32(code, p, es_end, esize)) {
              Str esize_s = code.slice(p, es_end);
              p = es_end;
              if (match_lit_c(code, p, ")), __b = (") && p + lt.n <= code.n && bytes_eq(code.p + p, lt.p, lt.n)) {
                p += lt.n;
                uint32_t b_end = 0u;
                if (match_lit_c(code, p, ")(") && parse_word_at(code, p, b_end)) {
                  Str b_var = code.slice(p, b_end);
                  p = b_end;
                  if (match_lit_c(code, p, " >> (__k * ") && p + esize_s.n <= code.n &&
                      bytes_eq(code.p + p, esize_s.p, esize_s.n)) {
                    p += esize_s.n;
                    if (match_lit_c(code, p, ")); __vr |= (uint128)(") && p + lt.n <= code.n &&
                        bytes_eq(code.p + p, lt.p, lt.n)) {
                      p += lt.n;
                      if (match_lit_c(code, p, ")(__a ") && p < code.n) {
                        char op = code.p[p];
                        const char* op_name = neon_op_name(op);
                        if (op_name) {
                          ++p;
                          if (match_lit_c(code, p, " __b) << (__k * ") && p + esize_s.n <= code.n &&
                              bytes_eq(code.p + p, esize_s.p, esize_s.n)) {
                            p += esize_s.n;
                            uint32_t d_end = 0u;
                            if (match_lit_c(code, p, "); } ") && parse_word_at(code, p, d_end)) {
                              Str d = code.slice(p, d_end);
                              p = d_end;
                              if (match_lit_c(code, p, " = __vr; }") && p == code.n) {
                                uint32_t bits = lanes * esize;
                                char sign = (lt.p[0] == 'u') ? 'u' : 's';
                                StrBuf sb{};
                                if (!sb.push_str(ctx.a, d) || !sb.push_c(ctx.a, " = ") ||
                                    !sb.push_c(ctx.a, op_name) ||
                                    (bits == 128u && !sb.push_ch(ctx.a, 'q')) ||
                                    !sb.push_ch(ctx.a, '_') || !sb.push_ch(ctx.a, sign) ||
                                    !sb.push_str(ctx.a, esize_s) || !sb.push_ch(ctx.a, '(') ||
                                    !sb.push_str(ctx.a, a_var) || !sb.push_c(ctx.a, ", ") ||
                                    !sb.push_str(ctx.a, b_var) || !sb.push_c(ctx.a, ");")) {
                                  ctx.oom = true;
                                  return {nullptr, 0u};
                                }
                                return sb.view();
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
          }
        }
      }
    }
  }

  // 3. LANE_REDUCE_RE
  {
    uint32_t p = 0u;
    uint32_t ct_end = 0u;
    if (match_lit_c(code, p, "{ ") && parse_uint_int_t_at(code, p, ct_end)) {
      Str ct = code.slice(p, ct_end);
      p = ct_end;
      if (match_lit_c(code, p, " __acc = (") && p + ct.n <= code.n && bytes_eq(code.p + p, ct.p, ct.n)) {
        p += ct.n;
        if (p < code.n && code.p[p] == ')') {
          ++p;
          // optional (u?int\d+_t)
          if (p < code.n && code.p[p] == '(') {
            uint32_t opt_end = 0u;
            if (parse_uint_int_t_at(code, p + 1u, opt_end) && opt_end < code.n && code.p[opt_end] == ')') {
              p = opt_end + 1u;
            }
          }
          uint32_t src_end = 0u;
          if (parse_word_at(code, p, src_end)) {
            Str src = code.slice(p, src_end);
            p = src_end;
            uint32_t lanes_end = 0u, lanes = 0u;
            if (match_lit_c(code, p, "; for (int __k = 1; __k < ") &&
                parse_digits_u32(code, p, lanes_end, lanes)) {
              p = lanes_end;
              if (match_lit_c(code, p, "; ++__k) { ") && p + ct.n <= code.n && bytes_eq(code.p + p, ct.p, ct.n)) {
                p += ct.n;
                if (match_lit_c(code, p, " __v = (") && p + ct.n <= code.n && bytes_eq(code.p + p, ct.p, ct.n)) {
                  p += ct.n;
                  if (p < code.n && code.p[p] == ')') {
                    ++p;
                    // optional (u?int\d+_t)
                    if (p < code.n && code.p[p] == '(') {
                      uint32_t opt_end = 0u;
                      if (parse_uint_int_t_at(code, p + 1u, opt_end) && opt_end < code.n && code.p[opt_end] == ')') {
                        p = opt_end + 1u;
                      }
                    }
                    if (p < code.n && code.p[p] == '(') {
                      ++p;
                      if (p + src.n <= code.n && bytes_eq(code.p + p, src.p, src.n)) {
                        p += src.n;
                        uint32_t es_end = 0u, esize = 0u;
                        if (match_lit_c(code, p, " >> (__k * ") && parse_digits_u32(code, p, es_end, esize)) {
                          Str esize_s = code.slice(p, es_end);
                          p = es_end;
                          if (match_lit_c(code, p, ")); __acc = (") && p + ct.n <= code.n &&
                              bytes_eq(code.p + p, ct.p, ct.n)) {
                            p += ct.n;
                            uint32_t d_end = 0u;
                            if (match_lit_c(code, p, ")(__acc + __v); } ") && parse_word_at(code, p, d_end)) {
                              Str d = code.slice(p, d_end);
                              p = d_end;
                              uint32_t ut_end = 0u;
                              if (match_lit_c(code, p, " = (uint128)(") && parse_uint_int_t_at(code, p, ut_end)) {
                                Str ut = code.slice(p, ut_end);
                                p = ut_end;
                                if (match_lit_c(code, p, ")__acc; ")) {
                                  Str tail = code.slice(p, code.n - 1u); // up to final '}'
                                  uint32_t bits = lanes * esize;
                                  char sign = (ct.p[0] == 'u') ? 'u' : 's';
                                  StrBuf sb{};
                                  if (!sb.push_str(ctx.a, d) || !sb.push_c(ctx.a, " = (uint128)(") ||
                                      !sb.push_str(ctx.a, ut) || !sb.push_c(ctx.a, ")vaddv") ||
                                      (bits == 128u && !sb.push_ch(ctx.a, 'q')) ||
                                      !sb.push_ch(ctx.a, '_') || !sb.push_ch(ctx.a, sign) ||
                                      !sb.push_str(ctx.a, esize_s) || !sb.push_ch(ctx.a, '(') ||
                                      !sb.push_str(ctx.a, src) || !sb.push_c(ctx.a, ");")) {
                                    ctx.oom = true;
                                    return {nullptr, 0u};
                                  }
                                  AVec<Str> tparts{};
                                  if (!split_top(ctx.a, tail, ';', tparts)) { ctx.oom = true; return {nullptr, 0u}; }
                                  StrBuf acc_repl{};
                                  if (!acc_repl.push_ch(ctx.a, '(') || !acc_repl.push_str(ctx.a, ut) ||
                                      !acc_repl.push_ch(ctx.a, ')') || !acc_repl.push_str(ctx.a, d)) {
                                    ctx.oom = true;
                                    return {nullptr, 0u};
                                  }
                                  for (uint32_t ti = 0u; ti < tparts.len; ++ti) {
                                    Str st = tparts[ti].trim();
                                    if (st.n == 0u) continue;
                                    Str rw = c_replace_ident_one(ctx.a, st, str_c("__acc"), acc_repl.view(), false);
                                    if (!sb.push_ch(ctx.a, '\n') || !sb.push_str(ctx.a, rw) || !sb.push_ch(ctx.a, ';')) {
                                      ctx.oom = true;
                                      return {nullptr, 0u};
                                    }
                                  }
                                  return sb.view();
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
            }
          }
        }
      }
    }
  }

  return {nullptr, 0u};
}

// Strip redundant `(T *)(uintptr_t)expr` -> `(T *)expr` and `(void *)(uintptr_t)expr` -> `(void *)expr`
// Strictly guarded for C11 / GCC 14 safety:
// - Requires immediately preceding pointer cast `(T *)`
// - Requires single unary/parenthesized atom operand
// - Allows only provably 64-bit integer, pointer, array, or `&...` expressions
// - Strictly excludes float/double and narrow <64-bit integer expressions
// - Preserves pointer->integer casts and `((uintptr_t)ptr + off)`
static Str strip_qual_prefix_prep(Str t) {
  t = t.trim();
  for (;;) {
    if (t.starts_with_c("const") && t.n > 5u && is_ws(t.p[5])) {
      t = t.slice(6u, t.n).trim();
    } else if (t.starts_with_c("volatile") && t.n > 8u && is_ws(t.p[8])) {
      t = t.slice(9u, t.n).trim();
    } else if (t.starts_with_c("restrict") && t.n > 8u && is_ws(t.p[8])) {
      t = t.slice(9u, t.n).trim();
    } else {
      break;
    }
  }
  return t;
}

static bool is_64bit_int_type_prep(Str t) {
  t = strip_qual_prefix_prep(t);
  if (t.n == 0u || is_float_type(t)) return false;
  if (t.eq_c("uintptr_t") || t.eq_c("intptr_t") || t.eq_c("size_t") ||
      t.eq_c("ssize_t") || t.eq_c("ptrdiff_t") || t.eq_c("unsigned long") ||
      t.eq_c("long") || t.eq_c("unsigned long long") || t.eq_c("long long")) {
    return true;
  }
  uint32_t info = c_int_info(t);
  return info != 0u && c_int_width(info) == 64u;
}

static bool is_ptr_or_array_type_prep(Str t) {
  if (t.n == 0u) return false;
  return t.find_char('*') >= 0 || t.find_char('[') >= 0;
}

static bool is_safe_ptrcast_ident_prep(const SimplifyEnv& env, Str name) {
  if (name.n == 0u) return false;
  if (is_float_name_env(env, name)) return false;
  if (name.eq_c("stack_ptr")) return true;
  if (!env.types) return false;
  Str t = env.types->get(name);
  if (t.n == 0u || is_float_type(t)) return false;
  return is_ptr_or_array_type_prep(t) || is_64bit_int_type_prep(t);
}

static bool is_any_int_or_ptr_ident_prep(const SimplifyEnv& env, Str name) {
  if (name.n == 0u) return false;
  if (is_float_name_env(env, name)) return false;
  if (name.eq_c("stack_ptr")) return true;
  if (!env.types) return false;
  Str t = env.types->get(name);
  if (t.n == 0u || is_float_type(t)) return false;
  // REG-VOID-OFFSET (wasm-refine-metrics.test.mjs, Lane 1): (vp + 8)
  // on void* has no C11 element size. Keep uintptr_t on compound expressions.
  const Str base = strip_qual_prefix_prep(t);
  if (base.starts_with_c("void") && base.slice(4u, base.n).trim().eq_c("*")) return false;
  if (is_ptr_or_array_type_prep(t) || is_64bit_int_type_prep(t)) return true;
  return c_int_info(strip_qual_prefix_prep(t)) != 0u;
}

static bool is_c_type_kw_prep(Str w) {
  return w.eq_c("const") || w.eq_c("volatile") || w.eq_c("restrict") ||
         w.eq_c("unsigned") || w.eq_c("signed") || w.eq_c("struct") ||
         w.eq_c("union") || w.eq_c("enum") || w.eq_c("void") ||
         w.eq_c("char") || w.eq_c("short") || w.eq_c("int") || w.eq_c("long") ||
         w.eq_c("uintptr_t") || w.eq_c("intptr_t") || w.eq_c("size_t") ||
         w.eq_c("ssize_t") || w.eq_c("ptrdiff_t") || w.eq_c("uint64_t") ||
         w.eq_c("int64_t") || w.eq_c("uint32_t") || w.eq_c("int32_t") ||
         w.eq_c("uint16_t") || w.eq_c("int16_t") || w.eq_c("uint8_t") ||
         w.eq_c("int8_t") || w.eq_c("uint64") || w.eq_c("int64") ||
         w.eq_c("uint32") || w.eq_c("int32") || w.eq_c("__int64") ||
         w.eq_c("__int32") || w.eq_c("__int16") || w.eq_c("__int8") ||
         w.eq_c("_BYTE") || w.eq_c("_WORD") || w.eq_c("_DWORD") || w.eq_c("_QWORD");
}

static bool is_safe_ptrcast_u64_lit_prep(Str lit, bool allow_zero) {
  if (lit.n == 0u || !is_digit(lit.p[0])) return false;
  uint32_t p = 0u;
  bool is_hex_lit = false;
  if (lit.n >= 2u && lit.p[0] == '0' && (lit.p[1] == 'x' || lit.p[1] == 'X')) {
    is_hex_lit = true;
    p = 2u;
    if (p >= lit.n || !is_hex(lit.p[p])) return false;
    while (p < lit.n && is_hex(lit.p[p])) ++p;
  } else {
    while (p < lit.n && is_digit(lit.p[p])) ++p;
  }
  uint32_t num_end = p;
  Str suf = lit.slice(num_end, lit.n);
  bool has_ll = false;
  for (uint32_t k = 0u; k < suf.n; ++k) {
    char c = suf.p[k];
    if (c != 'u' && c != 'U' && c != 'l' && c != 'L') return false;
  }
  if (suf.find_c("ll") >= 0 || suf.find_c("LL") >= 0) has_ll = true;
  if (has_ll) return true;
  uint64_t val = 0ULL;
  uint32_t ds = is_hex_lit ? 2u : 0u;
  for (uint32_t k = ds; k < num_end; ++k) {
    uint64_t d = 0ULL;
    char c = lit.p[k];
    if (c >= '0' && c <= '9') d = static_cast<uint64_t>(c - '0');
    else if (c >= 'a' && c <= 'f') d = static_cast<uint64_t>(c - 'a' + 10);
    else if (c >= 'A' && c <= 'F') d = static_cast<uint64_t>(c - 'A' + 10);
    else return false;
    uint64_t base = is_hex_lit ? 16ULL : 10ULL;
    if (val > (0xFFFFFFFFFFFFFFFFULL - d) / base) return true;
    val = val * base + d;
  }
  return (allow_zero && val == 0ULL) || val > 0xFFFFFFFFULL;
}

static bool ends_with_ptr_cast_prep(Str pre) {
  uint32_t end = pre.n;
  while (end > 0u && is_ws(pre.p[end - 1u])) --end;
  if (end < 4u || pre.p[end - 1u] != ')') return false;
  int32_t open = -1;
  for (int32_t k = static_cast<int32_t>(end) - 2; k >= 0; --k) {
    if (pre.p[k] == ')') return false;
    if (pre.p[k] == '(') { open = k; break; }
  }
  if (open < 0) return false;
  Str inside = pre.slice(static_cast<uint32_t>(open) + 1u, end - 1u).trim();
  if (inside.n < 2u) return false;
  // Strip trailing const/volatile/restrict qualifiers after '*'
  for (;;) {
    if (inside.n > 5u && bytes_eq(inside.p + inside.n - 5u, "const", 5u) &&
        (is_ws(inside.p[inside.n - 6u]) || inside.p[inside.n - 6u] == '*')) {
      inside = inside.slice(0u, inside.n - 5u).trim();
    } else if (inside.n > 8u && bytes_eq(inside.p + inside.n - 8u, "volatile", 8u) &&
               (is_ws(inside.p[inside.n - 9u]) || inside.p[inside.n - 9u] == '*')) {
      inside = inside.slice(0u, inside.n - 8u).trim();
    } else if (inside.n > 8u && bytes_eq(inside.p + inside.n - 8u, "restrict", 8u) &&
               (is_ws(inside.p[inside.n - 9u]) || inside.p[inside.n - 9u] == '*')) {
      inside = inside.slice(0u, inside.n - 8u).trim();
    } else {
      break;
    }
  }
  if (inside.n < 2u || inside.p[inside.n - 1u] != '*') return false;
  while (inside.n > 0u && (inside.p[inside.n - 1u] == '*' || is_ws(inside.p[inside.n - 1u]))) {
    --inside.n;
  }
  if (inside.n == 0u || !is_ident_start(inside.p[0])) return false;
  for (uint32_t k = 0u; k < inside.n; ++k) {
    char c = inside.p[k];
    if (!is_word(c) && !is_ws(c)) return false;
  }
  return true;
}

static bool match_addr_of_atom_prep(Str s, uint32_t pos, uint32_t& end_out) {
  if (pos >= s.n || s.p[pos] != '&') return false;
  if (pos + 1u < s.n && s.p[pos + 1u] == '&') return false;
  uint32_t p = pos + 1u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || !is_ident_start(s.p[p])) return false;
  while (p < s.n && is_word(s.p[p])) ++p;
  for (;;) {
    uint32_t q = p;
    while (q < s.n && is_ws(s.p[q])) ++q;
    if (q < s.n && s.p[q] == '[') {
      int32_t depth = 1;
      uint32_t r = q + 1u;
      while (r < s.n && depth > 0) {
        if (s.p[r] == '[') ++depth;
        else if (s.p[r] == ']') --depth;
        ++r;
      }
      if (depth != 0) return false;
      p = r;
    } else if (q < s.n && s.p[q] == '.') {
      uint32_t r = q + 1u;
      while (r < s.n && is_ws(s.p[r])) ++r;
      if (r >= s.n || !is_ident_start(s.p[r])) return false;
      while (r < s.n && is_word(s.p[r])) ++r;
      p = r;
    } else if (q + 1u < s.n && s.p[q] == '-' && s.p[q + 1u] == '>') {
      uint32_t r = q + 2u;
      while (r < s.n && is_ws(s.p[r])) ++r;
      if (r >= s.n || !is_ident_start(s.p[r])) return false;
      while (r < s.n && is_word(s.p[r])) ++r;
      p = r;
    } else {
      break;
    }
  }
  uint32_t after = p;
  while (after < s.n && is_ws(s.p[after])) ++after;
  if (after < s.n && s.p[after] == '(') return false;
  end_out = p;
  return true;
}

static bool has_postfix_after_prep(Str s, uint32_t pos) {
  while (pos < s.n && is_ws(s.p[pos])) ++pos;
  if (pos >= s.n) return false;
  char c = s.p[pos];
  if (c == '(' || c == '[' || c == '.') return true;
  if (c == '-' && pos + 1u < s.n && (s.p[pos + 1u] == '>' || s.p[pos + 1u] == '-')) return true;
  if (c == '+' && pos + 1u < s.n && s.p[pos + 1u] == '+') return true;
  return false;
}

static bool is_safe_ptrcast_paren_expr_prep(const SimplifyEnv& env, Str inner, uint32_t rec_depth) {
  if (rec_depth > 3u) return false;
  inner = inner.trim();
  // Unwrap matching outer parens
  while (inner.n >= 2u && inner.p[0] == '(' && inner.p[inner.n - 1u] == ')') {
    int32_t d = 0;
    bool wraps_all = true;
    for (uint32_t k = 0u; k + 1u < inner.n; ++k) {
      if (inner.p[k] == '(') ++d;
      else if (inner.p[k] == ')') {
        --d;
        if (d == 0) { wraps_all = false; break; }
      }
    }
    if (!wraps_all || d != 1) break;
    inner = inner.slice(1u, inner.n - 1u).trim();
  }
  if (inner.n == 0u) return false;

  // Pure &lvalue inside parens
  uint32_t addr_e = 0u;
  if (match_addr_of_atom_prep(inner, 0u, addr_e) && addr_e == inner.n) return true;

  // Single identifier or 64-bit literal
  if (is_ident_start(inner.p[0])) {
    uint32_t k = 0u;
    while (k < inner.n && is_word(inner.p[k])) ++k;
    if (k == inner.n) return is_safe_ptrcast_ident_prep(env, inner);
  } else if (is_digit(inner.p[0])) {
    uint32_t k = 0u;
    while (k < inner.n && is_word(inner.p[k])) ++k;
    if (k == inner.n) return is_safe_ptrcast_u64_lit_prep(inner, true);
  }

  // Reject unsafe syntax in compound parenthesized expressions
  for (uint32_t k = 0u; k < inner.n; ++k) {
    char c = inner.p[k];
    if (c == ',' || c == '?' || c == ';' || c == '"' || c == '\'' ||
        c == '[' || c == ']' || c == '.') {
      return false;
    }
    if (c == '=' && (k == 0u || (inner.p[k - 1u] != '=' && inner.p[k - 1u] != '!' &&
                                 inner.p[k - 1u] != '<' && inner.p[k - 1u] != '>')) &&
        (k + 1u >= inner.n || inner.p[k + 1u] != '=')) {
      return false;
    }
    if (c == '-' && k + 1u < inner.n && inner.p[k + 1u] == '>') return false;
  }

  // Walk tokens: reject floats/unknowns/calls/derefs/top-level comparisons/outer narrow casts,
  // and verify at least one top-level 64-bit integer/pointer term.
  bool has_64bit_top = false;
  bool after_top_shift = false;
  int32_t depth = 0;
  uint32_t i = 0u;
  bool expect_operand = true;
  while (i < inner.n) {
    if (is_ws(inner.p[i])) { ++i; continue; }
    char c = inner.p[i];
    if (c == '(') {
      // Check if this is a C cast `(type)`
      int32_t cl = -1;
      int32_t d2 = 1;
      for (uint32_t j = i + 1u; j < inner.n; ++j) {
        if (inner.p[j] == '(') ++d2;
        else if (inner.p[j] == ')') {
          --d2;
          if (d2 == 0) { cl = static_cast<int32_t>(j); break; }
        }
      }
      if (cl < 0) return false;
      Str sub = inner.slice(i + 1u, static_cast<uint32_t>(cl)).trim();
      if (sub.n == 0u) return false;
      bool is_cast_tok = false;
      bool cast_is_64 = false;
      bool cast_is_ptr = false;
      if (sub.find_char('(') < 0 && sub.find_char(')') < 0) {
        if (ends_with_ptr_cast_prep(inner.slice(i, static_cast<uint32_t>(cl) + 1u))) {
          is_cast_tok = true;
          cast_is_ptr = true;
        } else {
          Str st = strip_qual_prefix_prep(sub);
          if (is_float_type(st)) return false;
          if (is_64bit_int_type_prep(st)) {
            is_cast_tok = true;
            cast_is_64 = true;
          } else if (c_int_info(st) != 0u) {
            is_cast_tok = true;
          }
        }
      }
      if (is_cast_tok && expect_operand) {
        // If a narrow cast starts at position 0 and wraps the entire expr (e.g. `(uint32_t)(v1 + 8)`), reject
        if (depth == 0 && !cast_is_64 && !cast_is_ptr && i == 0u) return false;
        if (depth == 0 && !after_top_shift && (cast_is_64 || cast_is_ptr)) has_64bit_top = true;
        i = static_cast<uint32_t>(cl) + 1u;
        expect_operand = true;
        continue;
      }
      // Parenthesized sub-expression
      if (depth == 0 && !after_top_shift && is_safe_ptrcast_paren_expr_prep(env, sub, rec_depth + 1u)) {
        has_64bit_top = true;
      }
      ++depth;
      ++i;
      expect_operand = true;
      continue;
    }
    if (c == ')') {
      if (depth <= 0) return false;
      --depth;
      ++i;
      expect_operand = false;
      continue;
    }
    if (is_ident_start(c)) {
      uint32_t s0 = i;
      while (i < inner.n && is_word(inner.p[i])) ++i;
      Str id = inner.slice(s0, i);
      uint32_t q = i;
      while (q < inner.n && is_ws(inner.p[q])) ++q;
      if (q < inner.n && inner.p[q] == '(') return false; // function call
      if (is_c_type_kw_prep(id)) return false;
      if (!is_any_int_or_ptr_ident_prep(env, id)) return false;
      if (depth == 0 && !after_top_shift && is_safe_ptrcast_ident_prep(env, id)) has_64bit_top = true;
      expect_operand = false;
      continue;
    }
    if (is_digit(c)) {
      uint32_t s0 = i;
      while (i < inner.n && is_word(inner.p[i])) ++i;
      Str lit = inner.slice(s0, i);
      // Reject hex floats (0x...p...) or decimal floats (1e5, 1.0 already rejected by '.')
      bool is_hex_l = lit.n >= 2u && lit.p[0] == '0' && (lit.p[1] == 'x' || lit.p[1] == 'X');
      for (uint32_t k = is_hex_l ? 2u : 0u; k < lit.n; ++k) {
        char lc = lit.p[k];
        if (!is_hex_l && (lc == 'e' || lc == 'E' || lc == 'f' || lc == 'F')) return false;
        if (is_hex_l && (lc == 'p' || lc == 'P')) return false;
      }
      if (depth == 0 && !after_top_shift && is_safe_ptrcast_u64_lit_prep(lit, false)) has_64bit_top = true;
      expect_operand = false;
      continue;
    }
    if (c == '*' && expect_operand) return false; // unary dereference
    if (depth == 0) {
      if ((c == '=' || c == '!') && i + 1u < inner.n && inner.p[i + 1u] == '=') return false;
      if (c == '<' && (i + 1u >= inner.n || inner.p[i + 1u] != '<')) return false;
      if (c == '>' && (i + 1u >= inner.n || inner.p[i + 1u] != '>')) return false;
      if ((c == '&' || c == '|') && i + 1u < inner.n && inner.p[i + 1u] == c) return false;
      if ((c == '<' && i + 1u < inner.n && inner.p[i + 1u] == '<') ||
          (c == '>' && i + 1u < inner.n && inner.p[i + 1u] == '>')) {
        after_top_shift = true;
      } else if (c == '&' || c == '|' || c == '^') {
        after_top_shift = false;
      }
    }
    // Consume multi-char ops
    if (i + 1u < inner.n && ((c == '<' && inner.p[i + 1u] == '<') ||
                             (c == '>' && inner.p[i + 1u] == '>') ||
                             (c == '&' && inner.p[i + 1u] == '&') ||
                             (c == '|' && inner.p[i + 1u] == '|') ||
                             ((c == '=' || c == '!' || c == '<' || c == '>') && inner.p[i + 1u] == '='))) {
      i += 2u;
    } else {
      ++i;
    }
    expect_operand = true;
  }
  return depth == 0 && has_64bit_top;
}

static Str strip_ptrcast_uintptr_prep(VolatileArena& a, Str s, const SimplifyEnv& env) {
  if (s.find_c("(uintptr_t)") < 0) return s;
  StrBuf sb{};
  bool changed = false;
  uint32_t i = 0u;
  while (i < s.n) {
    if (i + 11u <= s.n && bytes_eq(s.p + i, "(uintptr_t)", 11u) &&
        ends_with_ptr_cast_prep(sb.view())) {
      uint32_t p = i + 11u;
      while (p < s.n && is_ws(s.p[p])) ++p;
      bool can_strip = false;
      if (p < s.n && s.p[p] == '(') {
        int32_t depth = 1;
        uint32_t q = p + 1u;
        bool in_str = false;
        char qch = 0;
        while (q < s.n && depth > 0) {
          char ch = s.p[q];
          if (in_str) {
            if (ch == '\\' && q + 1u < s.n) { q += 2u; continue; }
            if (ch == qch) in_str = false;
          } else {
            if (ch == '"' || ch == '\'') { in_str = true; qch = ch; }
            else if (ch == '(') ++depth;
            else if (ch == ')') --depth;
          }
          ++q;
        }
        if (depth == 0 && !has_postfix_after_prep(s, q)) {
          Str inner = s.slice(p + 1u, q - 1u);
          if (is_safe_ptrcast_paren_expr_prep(env, inner, 0u)) {
            can_strip = true;
          }
        }
      } else if (p < s.n && s.p[p] == '&') {
        uint32_t ae = 0u;
        if (match_addr_of_atom_prep(s, p, ae)) {
          can_strip = true;
        }
      } else if (p < s.n && is_ident_start(s.p[p])) {
        uint32_t ae = p;
        while (ae < s.n && is_word(s.p[ae])) ++ae;
        if (!has_postfix_after_prep(s, ae) &&
            is_safe_ptrcast_ident_prep(env, s.slice(p, ae))) {
          can_strip = true;
        }
      } else if (p < s.n && is_digit(s.p[p])) {
        uint32_t ae = p;
        while (ae < s.n && is_word(s.p[ae])) ++ae;
        if (ae >= s.n || s.p[ae] != '.') {
          if (is_safe_ptrcast_u64_lit_prep(s.slice(p, ae), true)) {
            can_strip = true;
          }
        }
      }
      if (can_strip) {
        i = p;
        changed = true;
        continue;
      }
    }
    if (!sb.push_ch(a, s.p[i])) return s;
    ++i;
  }
  return changed ? sb.view() : s;
}

// ============================================================================
// 7. simplify_expr (JS L1026-1185)
// ============================================================================

Str simplify_expr(StyleCtx& ctx, Str code, const SimplifyEnv& env) {
  VolatileArena& a = ctx.a;
  Str s = c_fold_const_ternaries(a, code);
  s = c_drop_redundant_parens(a, s);
  if (ctx.check_oom()) return s;

  if (s.find_c("(uintptr_t)") >= 0) {
    s = strip_ptrcast_uintptr_prep(a, s, env);
    if (ctx.check_oom()) return s;
  }

  if (!env.reexecutable) {
    // 1. (uintptr_t)(x) / (uintptr_t)x on integer operands
    if (s.find_c("uintptr_t") >= 0) {
      StrBuf sb{};
      bool changed = false;
      uint32_t i = 0u;
      while (i < s.n) {
        if (i + 11u <= s.n && bytes_eq(s.p + i, "(uintptr_t)", 11u)) {
          uint32_t p = i + 11u;
          while (p < s.n && is_ws(s.p[p])) ++p;
          uint32_t atom_s = 0u, atom_e = 0u, full_e = 0u;
          bool matched = false;
          if (p < s.n && s.p[p] == '(') {
            uint32_t q = p + 1u;
            while (q < s.n && is_ws(s.p[q])) ++q;
            uint32_t ae = 0u;
            if (match_atom_at(s, q, ae)) {
              uint32_t q2 = ae;
              while (q2 < s.n && is_ws(s.p[q2])) ++q2;
              if (q2 < s.n && s.p[q2] == ')') {
                atom_s = q; atom_e = ae; full_e = q2 + 1u; matched = true;
              }
            }
          } else {
            uint32_t ae = 0u;
            if (match_atom_at(s, p, ae) && (ae == s.n || !is_word(s.p[ae]))) {
              atom_s = p; atom_e = ae; full_e = ae; matched = true;
            }
          }
          if (matched) {
            Str atom = s.slice(atom_s, atom_e);
            if (is_integer_atom_env(env, atom)) {
              if (!sb.push_str(a, atom)) { ctx.oom = true; return s; }
              i = full_e;
              changed = true;
              continue;
            }
          }
        }
        if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
        ++i;
      }
      if (changed) s = sb.view();
    }

    // 2. *(uint32_t *)p -> *(_DWORD *)p
    if (s.find_c("*(") >= 0) {
      StrBuf sb{};
      bool changed = false;
      uint32_t i = 0u;
      while (i < s.n) {
        if (i + 2u <= s.n && s.p[i] == '*' && s.p[i + 1u] == '(') {
          uint32_t p = i + 2u;
          while (p < s.n && is_ws(s.p[p])) ++p;
          const IntTypeMeta* m = match_int_type_at(s, p);
          if (m) {
            uint32_t q = p + m->name_len;
            while (q < s.n && is_ws(s.p[q])) ++q;
            if (q < s.n && s.p[q] == '*') {
              ++q;
              while (q < s.n && is_ws(s.p[q])) ++q;
              if (q < s.n && s.p[q] == ')') {
                if (!sb.push_c(a, "*(") || !sb.push_c(a, m->mem) || !sb.push_c(a, " *)")) {
                  ctx.oom = true; return s;
                }
                i = q + 1u;
                changed = true;
                continue;
              }
            }
          }
        }
        if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
        ++i;
      }
      if (changed) s = sb.view();
    }

    // 3. \b0(?:ULL|ull|LL|ll|UL|ul|U|u)\b -> 0
    if (s.find_char('0') >= 0) {
      StrBuf sb{};
      bool changed = false;
      uint32_t i = 0u;
      while (i < s.n) {
        if (s.p[i] == '0' && (i == 0u || !is_word(s.p[i - 1u]))) {
          uint32_t p = i + 1u;
          uint32_t sl = 0u;
          if (p + 3u <= s.n && (bytes_eq(s.p + p, "ULL", 3u) || bytes_eq(s.p + p, "ull", 3u))) sl = 3u;
          else if (p + 2u <= s.n && (bytes_eq(s.p + p, "LL", 2u) || bytes_eq(s.p + p, "ll", 2u) ||
                                     bytes_eq(s.p + p, "UL", 2u) || bytes_eq(s.p + p, "ul", 2u))) sl = 2u;
          else if (p + 1u <= s.n && (s.p[p] == 'U' || s.p[p] == 'u')) sl = 1u;
          if (sl > 0u && (p + sl == s.n || !is_word(s.p[p + sl]))) {
            if (!sb.push_ch(a, '0')) { ctx.oom = true; return s; }
            i = p + sl;
            changed = true;
            continue;
          }
        }
        if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
        ++i;
      }
      if (changed) s = sb.view();
    }

    // 4. Strip ULL/ull on small literals when no narrow cast and no adjacent arith/shift
    if ((s.find_c("ULL") >= 0 || s.find_c("ull") >= 0) && !is_narrow_cast_in(s)) {
      StrBuf sb{};
      bool changed = false;
      uint32_t i = 0u;
      while (i < s.n) {
        uint32_t le = 0u;
        if ((i == 0u || !is_word(s.p[i - 1u])) && match_num_lit_at(s, i, le) &&
            le + 3u <= s.n && (bytes_eq(s.p + le, "ULL", 3u) || bytes_eq(s.p + le, "ull", 3u)) &&
            (le + 3u == s.n || !is_word(s.p[le + 3u]))) {
          Str before = s.slice(0u, i).trim_end();
          Str after = s.slice(le + 3u, s.n).trim_start();
          bool bad_before = before.n > 0u &&
              (before.p[before.n - 1u] == '*' || before.p[before.n - 1u] == '<' ||
               before.p[before.n - 1u] == '+' || before.p[before.n - 1u] == '/' ||
               before.p[before.n - 1u] == '-');
          bool bad_after = after.n > 0u &&
              (after.p[0] == '*' || after.p[0] == '+' || after.p[0] == '-' || after.p[0] == '/' ||
               (after.n >= 2u && after.p[0] == '<' && after.p[1] == '<'));
          uint64_t val = 0ULL;
          Str v = s.slice(i, le);
          if (!bad_before && !bad_after && parse_u64_lit(v, val) && val < 0x80000000ULL) {
            if (!sb.push_str(a, v)) { ctx.oom = true; return s; }
            i = le + 3u;
            changed = true;
            continue;
          }
        }
        if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
        ++i;
      }
      if (changed) s = sb.view();
    }
  }

  for (int guard = 0; guard < 8; ++guard) {
    if (ctx.check_oom()) return s;
    Str before = s;
    bool has_paren = (s.find_char('(') >= 0);

    if (has_paren) {
      // (T)(atom) -> (T)atom
      {
        StrBuf sb{};
        bool changed = false;
        uint32_t i = 0u;
        while (i < s.n) {
          if (s.p[i] == '(') {
            uint32_t te = 0u;
            if (match_cast_paren_atom_type(s, i + 1u, te)) {
              uint32_t p = te;
              uint32_t sp = p;
              while (sp < s.n && is_ws(s.p[sp])) ++sp;
              if (sp < s.n && s.p[sp] == '*') {
                while (sp < s.n && s.p[sp] == '*') ++sp;
                p = sp;
              }
              if (p < s.n && s.p[p] == ')') {
                ++p;
                while (p < s.n && is_ws(s.p[p])) ++p;
                uint32_t pre_end = p;
                if (p < s.n && s.p[p] == '(') {
                  uint32_t ae = 0u;
                  if (match_atom_at(s, p + 1u, ae) && ae < s.n && s.p[ae] == ')') {
                    uint32_t la = ae + 1u;
                    while (la < s.n && is_ws(s.p[la])) ++la;
                    if (la >= s.n || s.p[la] != '(') {
                      Str atom = s.slice(p + 1u, ae);
                      if (!c_is_type_name(atom)) {
                        if (!sb.push_str(a, s.slice(i, pre_end)) || !sb.push_str(a, atom)) {
                          ctx.oom = true; return s;
                        }
                        i = ae + 1u;
                        changed = true;
                        continue;
                      }
                    }
                  }
                }
              }
            }
          }
          if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
          ++i;
        }
        if (changed) s = sb.view();
      }

      // (T)((U)atom) -> (T)(U)atom
      {
        StrBuf sb{};
        bool changed = false;
        uint32_t i = 0u;
        while (i < s.n) {
          if (s.p[i] == '(') {
            const IntTypeMeta* m1 = match_int_type_at(s, i + 1u);
            if (m1) {
              uint32_t p1 = i + 1u + m1->name_len;
              if (p1 + 2u < s.n && s.p[p1] == ')' && s.p[p1 + 1u] == '(' && s.p[p1 + 2u] == '(') {
                const IntTypeMeta* m2 = match_int_type_at(s, p1 + 3u);
                if (m2) {
                  uint32_t p2 = p1 + 3u + m2->name_len;
                  if (p2 < s.n && s.p[p2] == ')') {
                    uint32_t ae = 0u;
                    if (match_atom_at(s, p2 + 1u, ae) && ae < s.n && s.p[ae] == ')') {
                      if (!sb.push_str(a, s.slice(i, p1 + 1u)) ||
                          !sb.push_str(a, s.slice(p1 + 2u, ae))) {
                        ctx.oom = true; return s;
                      }
                      i = ae + 1u;
                      changed = true;
                      continue;
                    }
                  }
                }
              }
            }
          }
          if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
          ++i;
        }
        if (changed) s = sb.view();
      }

      s = c_drop_redundant_parens(a, s);

      // (LIT op LIT) for small non-negative results
      {
        StrBuf sb{};
        bool changed = false;
        uint32_t i = 0u;
        while (i < s.n) {
          if (s.p[i] == '(' && i + 1u < s.n && is_digit(s.p[i + 1u])) {
            uint32_t p = i + 1u;
            uint32_t a_s = p;
            while (p < s.n && is_digit(s.p[p])) ++p;
            Str a_str = s.slice(a_s, p);
            bool sa = false;
            if (p + 3u <= s.n && (bytes_eq(s.p + p, "ULL", 3u) || bytes_eq(s.p + p, "ull", 3u))) {
              sa = true; p += 3u;
            }
            if (p + 3u < s.n && s.p[p] == ' ' && (s.p[p + 1u] == '+' || s.p[p + 1u] == '-') && s.p[p + 2u] == ' ') {
              char op = s.p[p + 1u];
              p += 3u;
              if (p < s.n && is_digit(s.p[p])) {
                uint32_t b_s = p;
                while (p < s.n && is_digit(s.p[p])) ++p;
                Str b_str = s.slice(b_s, p);
                bool sb_ull = false;
                if (p + 3u <= s.n && (bytes_eq(s.p + p, "ULL", 3u) || bytes_eq(s.p + p, "ull", 3u))) {
                  sb_ull = true; p += 3u;
                }
                if (p < s.n && s.p[p] == ')') {
                  uint64_t av = 0ULL, bv = 0ULL;
                  if (parse_u64_lit(a_str, av) && parse_u64_lit(b_str, bv)) {
                    bool ok_v = false;
                    uint64_t res_v = 0ULL;
                    if (op == '+') {
                      if (av < 0x80000000ULL && bv < 0x80000000ULL && av + bv < 0x80000000ULL) {
                        res_v = av + bv; ok_v = true;
                      }
                    } else {
                      if (av >= bv && (av - bv) < 0x80000000ULL) {
                        res_v = av - bv; ok_v = true;
                      }
                    }
                    if (ok_v) {
                      if (!sb.push_u64(a, res_v) || ((sa || sb_ull) && !sb.push_c(a, "ULL"))) {
                        ctx.oom = true; return s;
                      }
                      i = p + 1u;
                      changed = true;
                      continue;
                    }
                  }
                }
              }
            }
          }
          if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
          ++i;
        }
        if (changed) s = sb.view();
      }
    }

    // Constant bitwise ops: (0x6667 & 0xFFFF) | 0x66660000 -> 0x66666667
    if (s.find_c(" & ") >= 0 || s.find_c(" | ") >= 0 || s.find_c(" ^ ") >= 0) {
      StrBuf sb{};
      bool changed = false;
      uint32_t i = 0u;
      while (i < s.n) {
        // Check prefix (^|[=(,?:)]\s*|\breturn\s+)
        uint32_t pre_end = i;
        bool pre_ok = false;
        bool require_group = false;
        if (match_word_at(s, i, "return", 6u) && i + 6u < s.n && is_ws(s.p[i + 6u])) {
          uint32_t q = i + 6u;
          while (q < s.n && is_ws(s.p[q])) ++q;
          pre_end = q;
          pre_ok = true;
        } else {
          char c = s.p[i];
          if (i > 0u && (c == '=' || c == '(' || c == ',' || c == '?' || c == ':' || c == ')')) {
            require_group = c == ')' || ends_comparison(s, i);
            uint32_t q = i + 1u;
            while (q < s.n && is_ws(s.p[q])) ++q;
            pre_end = q;
            pre_ok = true;
          } else if (i == 0u) {
            pre_ok = true;
          }
        }
        if (pre_ok) {
          uint32_t p = pre_end;
          bool has_open = false;
          if (p < s.n && s.p[p] == '(') { has_open = true; ++p; }
          uint32_t a_s = p, a_e = 0u;
          if (match_num_lit_at(s, p, a_e)) {
            p = a_e;
            bool sa = false;
            if (p + 3u <= s.n && (bytes_eq(s.p + p, "ULL", 3u) || bytes_eq(s.p + p, "ull", 3u))) {
              sa = true; p += 3u;
            }
            if (p + 3u <= s.n && s.p[p] == ' ' &&
                (s.p[p + 1u] == '&' || s.p[p + 1u] == '|' || s.p[p + 1u] == '^') &&
                s.p[p + 2u] == ' ') {
              char op = s.p[p + 1u];
              p += 3u;
              uint32_t b_s = p, b_e = 0u;
              if (match_num_lit_at(s, p, b_e)) {
                p = b_e;
                bool sb_ull = false;
                if (p + 3u <= s.n && (bytes_eq(s.p + p, "ULL", 3u) || bytes_eq(s.p + p, "ull", 3u))) {
                  sb_ull = true; p += 3u;
                }
                bool has_close = false;
                if (p < s.n && s.p[p] == ')') { has_close = true; ++p; }
                if (has_open == has_close && (has_open || !require_group) &&
                    (p == s.n || !is_word(s.p[p]))) {
                  uint32_t la = p;
                  while (la < s.n && is_ws(s.p[la])) ++la;
                  char next = (la < s.n) ? s.p[la] : '\0';
                  uint64_t x = 0ULL, y = 0ULL;
                  Str a_str = s.slice(a_s, a_e);
                  Str b_str = s.slice(b_s, b_e);
                  if (parse_u64_lit(a_str, x) && parse_u64_lit(b_str, y)) {
                    bool do_fold = false;
                    if (sa || sb_ull) {
                      if (has_open || next == '\0' || next == ';' || next == ')' || next == ',' || next == ':' || next == '?') {
                        do_fold = true;
                      }
                    } else {
                      bool next_ok = (next == '\0' || next == ';' || next == ')' || next == ',' || next == ':' || next == '?' ||
                                      (next == '|' && op != '|') || (next == '^' && op == '&') || next == op);
                      if ((has_open || next_ok) && x < 0x80000000ULL && y < 0x80000000ULL) {
                        do_fold = true;
                      }
                    }
                    if (do_fold) {
                      uint64_t v = (op == '&') ? (x & y) : (op == '|') ? (x | y) : (x ^ y);
                      if (!sb.push_str(a, s.slice(i, pre_end))) { ctx.oom = true; return s; }
                      if (sa || sb_ull) {
                        if (!sb.push_c(a, "0x") || !push_hex_upper(a, sb, v) || !sb.push_c(a, "ULL")) {
                          ctx.oom = true; return s;
                        }
                      } else {
                        bool is_hx = (a_str.n >= 2u && a_str.p[0] == '0' && (a_str.p[1] == 'x' || a_str.p[1] == 'X')) ||
                                     (b_str.n >= 2u && b_str.p[0] == '0' && (b_str.p[1] == 'x' || b_str.p[1] == 'X'));
                        if (is_hx) {
                          if (!sb.push_c(a, "0x") || !push_hex_upper(a, sb, v)) { ctx.oom = true; return s; }
                        } else {
                          if (!sb.push_u64(a, v)) { ctx.oom = true; return s; }
                        }
                      }
                      i = p;
                      changed = true;
                      continue;
                    }
                  }
                }
              }
            }
          }
        }
        if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
        ++i;
      }
      if (changed) s = sb.view();
    }

    // Unsigned 64-bit operand makes ULL suffix redundant
    if (!env.reexecutable && (s.find_c("ULL") >= 0 || s.find_c("ull") >= 0)) {
      StrBuf sb{};
      bool changed = false;
      uint32_t i = 0u;
      while (i < s.n) {
        if (is_ident_start(s.p[i]) && (i == 0u || !is_word(s.p[i - 1u]))) {
          uint32_t p = i + 1u;
          while (p < s.n && is_word(s.p[p])) ++p;
          Str id = s.slice(i, p);
          if (p + 3u < s.n && s.p[p] == ' ' &&
              (s.p[p + 1u] == '-' || s.p[p + 1u] == '+' || s.p[p + 1u] == '*' ||
               s.p[p + 1u] == '&' || s.p[p + 1u] == '|' || s.p[p + 1u] == '^') &&
              s.p[p + 2u] == ' ') {
            uint32_t lit_s = p + 3u, lit_e = 0u;
            if (match_num_lit_at(s, lit_s, lit_e) && lit_e + 3u <= s.n &&
                (bytes_eq(s.p + lit_e, "ULL", 3u) || bytes_eq(s.p + lit_e, "ull", 3u)) &&
                (lit_e + 3u == s.n || !is_word(s.p[lit_e + 3u]))) {
              // Guard operator precedence: e.g. `u64_var | 1ULL << 40` must keep `ULL`
              // because `<<` binds tighter than `|`, `&`, `^`, `+`, `-`.
              uint32_t after_ull = lit_e + 3u;
              while (after_ull < s.n && is_ws(s.p[after_ull])) ++after_ull;
              bool safe_after_ull = (after_ull >= s.n) ||
                                    s.p[after_ull] == ';' || s.p[after_ull] == ')' ||
                                    s.p[after_ull] == ',' || s.p[after_ull] == '?' ||
                                    s.p[after_ull] == ':' || s.p[after_ull] == ']';
              uint32_t ii = env.types ? c_int_info(env.types->get(id)) : 0u;
              if (safe_after_ull && ii != 0u && c_int_width(ii) == 64u && !c_int_signed(ii)) {
                if (!sb.push_str(a, s.slice(i, lit_e))) { ctx.oom = true; return s; }
                i = lit_e + 3u;
                changed = true;
                continue;
              }
            }
          }
        }
        if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
        ++i;
      }
      if (changed) s = sb.view();
    }

    // Small hex constants in comparisons -> decimal
    if (s.find_c(" 0x") >= 0 || s.find_c(" 0X") >= 0) {
      StrBuf sb{};
      bool changed = false;
      uint32_t i = 0u;
      while (i < s.n) {
        uint32_t op_len = 0u;
        if (i + 1u < s.n && ((s.p[i] == '<' || s.p[i] == '>' || s.p[i] == '=' || s.p[i] == '!') && s.p[i + 1u] == '=') &&
            !((s.p[i] == '<' || s.p[i] == '>') && i > 0u && s.p[i - 1u] == s.p[i])) {
          op_len = 2u;
        } else if ((s.p[i] == '<' || s.p[i] == '>') &&
                   (i + 1u >= s.n || s.p[i + 1u] != s.p[i]) &&
                   (i == 0u || s.p[i - 1u] != s.p[i]) &&
                   !(s.p[i] == '>' && i > 0u && s.p[i - 1u] == '-')) {
          op_len = 1u;
        }
        if (op_len > 0u && i + op_len + 4u <= s.n && s.p[i + op_len] == ' ' &&
            s.p[i + op_len + 1u] == '0' && (s.p[i + op_len + 2u] == 'x' || s.p[i + op_len + 2u] == 'X')) {
          uint32_t hs = i + op_len + 3u;
          uint32_t he = hs;
          while (he < s.n && he < hs + 2u && is_hex(s.p[he])) ++he;
          // A radix point can continue a hex floating literal. The
          // word guard already covers a no-dot binary exponent and suffixes.
          if (he > hs && (he == s.n || (s.p[he] != '.' && !is_word(s.p[he])))) {
            uint64_t val = 0ULL;
            if (parse_u64_lit(s.slice(i + op_len + 1u, he), val)) {
              if (!sb.push_str(a, s.slice(i, i + op_len)) || !sb.push_ch(a, ' ') || !sb.push_u64(a, val)) {
                ctx.oom = true; return s;
              }
              i = he;
              changed = true;
              continue;
            }
          }
        }
        if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
        ++i;
      }
      if (changed) s = sb.view();
    }

    if (has_paren && s.find_char(')') >= 0) {
      // (A)(B)x with width(A) <= width(B) -> (A)x
      for (int k = 0; k < 8; ++k) {
        bool hit = false;
        for (uint32_t i = 0u; i < s.n; ++i) {
          if (s.p[i] != '(') continue;
          const IntTypeMeta* t1 = match_int_type_at(s, i + 1u);
          if (!t1) continue;
          uint32_t p1 = i + 1u + t1->name_len;
          if (p1 >= s.n || s.p[p1] != ')') continue;
          uint32_t p2 = p1 + 1u;
          while (p2 < s.n && is_ws(s.p[p2])) ++p2;
          if (p2 >= s.n || s.p[p2] != '(') continue;
          const IntTypeMeta* t2 = match_int_type_at(s, p2 + 1u);
          if (!t2) continue;
          uint32_t p3 = p2 + 1u + t2->name_len;
          if (p3 >= s.n || s.p[p3] != ')') continue;
          if (t1->w > t2->w) continue;
          uint32_t match_end = p3 + 1u;
          Str after_s = s.slice(match_end, s.n).trim_start();
          if (!t1->s && t2->s) {
            bool skip = false;
            if (after_s.n > 0u && is_ident_start(after_s.p[0])) {
              uint32_t ie = 1u;
              while (ie < after_s.n && is_word(after_s.p[ie])) ++ie;
              Str id = after_s.slice(0u, ie);
              if (is_float_name_env(env, id) || is_float_math_func_general(id)) skip = true;
            }
            if (!skip) {
              uint32_t q = 0u;
              if (q < after_s.n && after_s.p[q] == '(') ++q;
              while (q < after_s.n && is_ws(after_s.p[q])) ++q;
              if (starts_with_word(after_s.slice(q, after_s.n), "float") ||
                  starts_with_word(after_s.slice(q, after_s.n), "double")) skip = true;
            }
            if (!skip) {
              uint32_t q = 0u;
              if (q < after_s.n && after_s.p[q] == '-') ++q;
              uint32_t ds = q;
              while (q < after_s.n && is_digit(after_s.p[q])) ++q;
              if (q > ds && q + 1u < after_s.n && after_s.p[q] == '.' && is_digit(after_s.p[q + 1u])) skip = true;
            }
            if (skip) continue;
          }
          if (env.reexecutable) {
            if ((t2->name_len == 8u && bytes_eq(t2->name, "intptr_t", 8u)) ||
                (t2->name_len == 9u && bytes_eq(t2->name, "uintptr_t", 9u))) continue;
            Str after_t = s.slice(match_end, s.n).trim();
            uint32_t q = 0u;
            bool had_open = false;
            if (q < after_t.n && after_t.p[q] == '(') { had_open = true; ++q; }
            while (q < after_t.n && is_ws(after_t.p[q])) ++q;
            Str fm_id{nullptr, 0u};
            if (q < after_t.n && is_ident_start(after_t.p[q])) {
              uint32_t ie = q + 1u;
              while (ie < after_t.n && is_word(after_t.p[ie])) ++ie;
              fm_id = after_t.slice(q, ie);
            }
            bool is_fcall = fm_id.n > 0u && is_float_math_func_reexec(fm_id);
            bool after_starts_call = fm_id.n > 0u && after_t.n > fm_id.n &&
                bytes_eq(after_t.p, fm_id.p, fm_id.n) && after_t.p[fm_id.n] == '(';
            bool s2u_nonint = !t1->s && t2->s &&
                (fm_id.n == 0u || !is_integer_atom_env(env, fm_id) || after_starts_call);
            bool cast_flt = had_open && (starts_with_word(after_t.slice(q, after_t.n), "float") ||
                                         starts_with_word(after_t.slice(q, after_t.n), "double"));
            if ((fm_id.n > 0u && is_float_name_env(env, fm_id)) || is_fcall || s2u_nonint || cast_flt) {
              continue;
            }
          }
          StrBuf sb{};
          if (!sb.push_str(a, s.slice(0u, p1 + 1u)) || !sb.push_str(a, s.slice(match_end, s.n))) {
            ctx.oom = true; return s;
          }
          s = sb.view();
          hit = true;
          break;
        }
        if (!hit) break;
      }

      // (int)21 -> 21
      {
        StrBuf sb{};
        bool changed = false;
        uint32_t i = 0u;
        while (i < s.n) {
          uint32_t clen = 0u;
          if (i + 9u <= s.n && bytes_eq(s.p + i, "(int32_t)", 9u)) clen = 9u;
          else if (i + 7u <= s.n && bytes_eq(s.p + i, "(int32)", 7u)) clen = 7u;
          else if (i + 5u <= s.n && bytes_eq(s.p + i, "(int)", 5u)) clen = 5u;
          if (clen > 0u) {
            uint32_t p = i + clen;
            while (p < s.n && is_ws(s.p[p])) ++p;
            uint32_t le = 0u;
            if (match_num_lit_at(s, p, le)) {
              bool bad_next = le < s.n && (is_word(s.p[le]) || s.p[le] == '.');
              uint64_t val = 0ULL;
              Str lit = s.slice(p, le);
              if (!bad_next && parse_u64_lit(lit, val) && val < 0x80000000ULL) {
                if (!sb.push_str(a, lit)) { ctx.oom = true; return s; }
                i = le;
                changed = true;
                continue;
              }
            }
          }
          if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
          ++i;
        }
        if (changed) s = sb.view();
      }

      // #10197 C5-005 (tests/decompiler/part3-c5.test.mjs): preserve
      // printf("%zu", (size_t)40). A small int has the wrong variadic type.
      // Leave argument cast removal to the prototype-aware expression pass.

      // RE_UNSIGNED_CMP_LIT
      if (s.find_c("(uint") >= 0) {
        StrBuf sb{};
        bool changed = false;
        uint32_t i = 0u;
        while (i < s.n) {
          uint32_t p = i;
          bool has_cast = false;
          uint32_t cast_end = i;
          if (s.p[p] == '(') {
            uint32_t cl = 0u;
            if (p + 10u <= s.n && bytes_eq(s.p + p, "(uint32_t)", 10u)) cl = 10u;
            else if (p + 8u <= s.n && bytes_eq(s.p + p, "(uint32)", 8u)) cl = 8u;
            else if (p + 10u <= s.n && bytes_eq(s.p + p, "(uint64_t)", 10u)) cl = 10u;
            else if (p + 8u <= s.n && bytes_eq(s.p + p, "(uint64)", 8u)) cl = 8u;
            else if (p + 11u <= s.n && bytes_eq(s.p + p, "(uintptr_t)", 11u)) cl = 11u;
            if (cl > 0u) {
              p += cl;
              while (p < s.n && is_ws(s.p[p])) ++p;
              has_cast = true;
              cast_end = p;
            }
          }
          if (p < s.n && is_ident_start(s.p[p]) && (has_cast || p == 0u || !is_word(s.p[p - 1u]))) {
            uint32_t id_s = p;
            while (p < s.n && is_word(s.p[p])) ++p;
            Str id = s.slice(id_s, p);
            while (p < s.n && is_ws(s.p[p])) ++p;
            uint32_t op_s = p, op_len = 0u;
            if (p + 1u < s.n && ((s.p[p] == '=' || s.p[p] == '!' || s.p[p] == '<' || s.p[p] == '>') && s.p[p + 1u] == '=')) {
              op_len = 2u;
            } else if (p < s.n && (s.p[p] == '<' || s.p[p] == '>')) {
              op_len = 1u;
            }
            if (op_len > 0u) {
              Str op = s.slice(op_s, op_s + op_len);
              p += op_len;
              while (p < s.n && is_ws(s.p[p])) ++p;
              uint32_t rcl = 0u;
              if (p + 10u <= s.n && (bytes_eq(s.p + p, "(uint32_t)", 10u) || bytes_eq(s.p + p, "(uint64_t)", 10u))) rcl = 10u;
              else if (p + 8u <= s.n && (bytes_eq(s.p + p, "(uint32)", 8u) || bytes_eq(s.p + p, "(uint64)", 8u))) rcl = 8u;
              if (rcl > 0u) {
                p += rcl;
                while (p < s.n && is_ws(s.p[p])) ++p;
                uint32_t le = 0u;
                if (match_num_lit_at(s, p, le)) {
                  bool bad_next = le < s.n && (is_word(s.p[le]) || s.p[le] == '.');
                  uint64_t val = 0ULL;
                  Str lit = s.slice(p, le);
                  uint32_t ii = env.types ? c_int_info(env.types->get(id)) : 0u;
                  if (!bad_next && parse_u64_lit(lit, val) && val < 0x80000000ULL &&
                      (has_cast || (ii != 0u && !c_int_signed(ii)))) {
                    if (has_cast && !sb.push_str(a, s.slice(i, cast_end))) { ctx.oom = true; return s; }
                    if (!sb.push_str(a, id) || !sb.push_ch(a, ' ') || !sb.push_str(a, op) ||
                        !sb.push_ch(a, ' ') || !sb.push_str(a, lit)) {
                      ctx.oom = true; return s;
                    }
                    i = le;
                    changed = true;
                    continue;
                  }
                }
              }
            }
          }
          if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
          ++i;
        }
        if (changed) s = sb.view();
      }

      // (T)0 -> 0
      if (!env.reexecutable && s.find_char('0') >= 0) {
        StrBuf sb{};
        bool changed = false;
        uint32_t i = 0u;
        while (i < s.n) {
          if (s.p[i] == '(') {
            const IntTypeMeta* m = match_int_type_at(s, i + 1u);
            if (m && i + 1u + m->name_len < s.n && s.p[i + 1u + m->name_len] == ')') {
              uint32_t p = i + 2u + m->name_len;
              while (p < s.n && is_ws(s.p[p])) ++p;
              if (p < s.n && s.p[p] == '0' &&
                  (p + 1u == s.n || (!is_word(s.p[p + 1u]) && s.p[p + 1u] != '.'))) {
                if (!sb.push_ch(a, '0')) { ctx.oom = true; return s; }
                i = p + 1u;
                changed = true;
                continue;
              }
            }
          }
          if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
          ++i;
        }
        if (changed) s = sb.view();
      }
    }

    // Identity integer arithmetic: x + 0, x - 0, x << 0, x >> 0
    if (s.find_char('0') >= 0) {
      // ADD/SUB 0
      {
        StrBuf sb{};
        bool changed = false;
        uint32_t i = 0u;
        while (i < s.n) {
          uint32_t ae = 0u;
          if ((i == 0u || !is_word(s.p[i - 1u])) && match_atom_at(s, i, ae)) {
            uint32_t p = ae;
            while (p < s.n && is_ws(s.p[p])) ++p;
            if (p < s.n && (s.p[p] == '+' || s.p[p] == '-')) {
              ++p;
              while (p < s.n && is_ws(s.p[p])) ++p;
              if (p < s.n && s.p[p] == '0' &&
                  (p + 1u == s.n || (!is_word(s.p[p + 1u]) && s.p[p + 1u] != '.')) &&
                  is_add_sub_zero_lookahead(s, p + 1u)) {
                Str atom = s.slice(i, ae);
                if (is_integer_atom_env(env, atom)) {
                  if (!sb.push_str(a, atom)) { ctx.oom = true; return s; }
                  i = p + 1u;
                  changed = true;
                  continue;
                }
              }
            }
          }
          if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
          ++i;
        }
        if (changed) s = sb.view();
      }
      // SHIFT 0
      {
        StrBuf sb{};
        bool changed = false;
        uint32_t i = 0u;
        while (i < s.n) {
          uint32_t ae = 0u;
          if ((i == 0u || !is_word(s.p[i - 1u])) && match_atom_at(s, i, ae)) {
            uint32_t p = ae;
            while (p < s.n && is_ws(s.p[p])) ++p;
            if (p + 1u < s.n && ((s.p[p] == '<' && s.p[p + 1u] == '<') || (s.p[p] == '>' && s.p[p + 1u] == '>'))) {
              p += 2u;
              while (p < s.n && is_ws(s.p[p])) ++p;
              if (p < s.n && s.p[p] == '0' &&
                  (p + 1u == s.n || (!is_word(s.p[p + 1u]) && s.p[p + 1u] != '.')) &&
                  is_shift_zero_lookahead(s, p + 1u)) {
                Str atom = s.slice(i, ae);
                if (is_integer_atom_env(env, atom)) {
                  if (!sb.push_str(a, atom)) { ctx.oom = true; return s; }
                  i = p + 1u;
                  changed = true;
                  continue;
                }
              }
            }
          }
          if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
          ++i;
        }
        if (changed) s = sb.view();
      }
    }

    if (s.eq(before)) break;
  }

  // Sign-bit tests
  if (s.find_c("0x80000000") >= 0) {
    // RE_SIGNBIT_32: \(\((uint32_t|uint32)\)(ATOM) & 0x80000000u?\) (!=|==) 0
    {
      StrBuf sb{};
      bool changed = false;
      uint32_t i = 0u;
      while (i < s.n) {
        if (s.p[i] == '(') {
          uint32_t p = i + 1u;
          uint32_t cl = 0u;
          if (p + 10u <= s.n && bytes_eq(s.p + p, "(uint32_t)", 10u)) cl = 10u;
          else if (p + 8u <= s.n && bytes_eq(s.p + p, "(uint32)", 8u)) cl = 8u;
          if (cl > 0u) {
            p += cl;
            uint32_t ae = 0u;
            if (match_atom_at(s, p, ae)) {
              Str atom = s.slice(p, ae);
              uint32_t q = ae;
              if (match_lit_c(s, q, " & 0x80000000")) {
                if (q < s.n && s.p[q] == 'u') ++q;
                bool is_ne = false, ok_op = false;
                if (match_lit_c(s, q, ") != 0")) { is_ne = true; ok_op = true; }
                else if (match_lit_c(s, q, ") == 0")) { is_ne = false; ok_op = true; }
                if (ok_op) {
                  // Consume any integer suffix (`u`/`U`/`l`/`L`, e.g. `0ULL`) so `< 0` stays signed,
                  // and reject non-zero literals like `0x...` or `0123`.
                  while (q < s.n && (s.p[q] == 'u' || s.p[q] == 'U' || s.p[q] == 'l' || s.p[q] == 'L')) ++q;
                  if (q < s.n && (is_word(s.p[q]) || s.p[q] == '.')) ok_op = false;
                }
                if (ok_op && standalone_sign_test(s, i, q)) {
                  if (!sb.push_c(a, "(int32_t)") || !sb.push_str(a, atom) ||
                      !sb.push_c(a, is_ne ? " < 0" : " >= 0")) {
                    ctx.oom = true; return s;
                  }
                  i = q;
                  changed = true;
                  continue;
                }
              }
            }
          }
        }
        if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
        ++i;
      }
      if (changed) s = sb.view();
    }

    // RE_SIGNBIT_64: \((ATOM) & 0x8000000000000000(?:ULL|ull|uLL)?\) (!=|==) 0
    {
      StrBuf sb{};
      bool changed = false;
      uint32_t i = 0u;
      while (i < s.n) {
        if (s.p[i] == '(') {
          uint32_t ae = 0u;
          if (match_atom_at(s, i + 1u, ae)) {
            Str atom = s.slice(i + 1u, ae);
            uint32_t q = ae;
            if (match_lit_c(s, q, " & 0x8000000000000000")) {
              if (q + 3u <= s.n && (bytes_eq(s.p + q, "ULL", 3u) || bytes_eq(s.p + q, "ull", 3u) || bytes_eq(s.p + q, "uLL", 3u))) {
                q += 3u;
              }
              bool is_ne = false, ok_op = false;
              if (match_lit_c(s, q, ") != 0")) { is_ne = true; ok_op = true; }
              else if (match_lit_c(s, q, ") == 0")) { is_ne = false; ok_op = true; }
              if (ok_op) {
                while (q < s.n && (s.p[q] == 'u' || s.p[q] == 'U' || s.p[q] == 'l' || s.p[q] == 'L')) ++q;
                if (q < s.n && (is_word(s.p[q]) || s.p[q] == '.')) ok_op = false;
              }
              if (ok_op && width_of_env(env, atom) == 64u && standalone_sign_test(s, i, q)) {
                if (!sb.push_c(a, "(int64_t)") || !sb.push_str(a, atom) ||
                    !sb.push_c(a, is_ne ? " < 0" : " >= 0")) {
                  ctx.oom = true; return s;
                }
                i = q;
                changed = true;
                continue;
              }
            }
          }
        }
        if (!sb.push_ch(a, s.p[i])) { ctx.oom = true; return s; }
        ++i;
      }
      if (changed) s = sb.view();
    }
  }

  // simplifyNegations (JS L916-957)
  if (s.find_c("!(") >= 0) {
    StrSet ids{};
    bool has_flt = false;
    if (!collect_idents(a, s, ids)) { ctx.oom = true; return s; }
    for (uint32_t i = 0u; i < ids.items.len; ++i) {
      if (is_fp_operand_env(env, ids.items[i])) { has_flt = true; break; }
    }
    if (!has_flt) {
      s = c_simplify_negations(a, s, false);
    } else {
      for (int guard = 0; guard < 8; ++guard) {
        bool changed = false;
        for (int32_t pos = s.find_c("!("); pos >= 0; pos = s.find_c("!(", static_cast<uint32_t>(pos) + 1u)) {
          uint32_t i = static_cast<uint32_t>(pos);
          if (i > 0u && s.p[i - 1u] == '!') continue;
          int32_t cl = match_paren(s, i + 1u);
          if (cl < 0) continue;
          Str inner = s.slice(i + 2u, static_cast<uint32_t>(cl));
          if (inner.find_c("&&") >= 0 || inner.find_c("||") >= 0 || inner.find_char('?') >= 0) continue;
          uint32_t op_cnt = 0u;
          uint32_t op_k = 0u;
          uint32_t op_len = 0u;
          int32_t depth = 0;
          for (uint32_t k = 0u; k < inner.n; ++k) {
            char c = inner.p[k];
            if (c == '(' || c == '[') ++depth;
            else if (c == ')' || c == ']') --depth;
            else if (depth == 0) {
              if (k + 1u < inner.n && inner.p[k + 1u] == '=' &&
                  (c == '>' || c == '<' || c == '=' || c == '!') &&
                  !((c == '<' || c == '>') && k > 0u && inner.p[k - 1u] == c)) {
                op_k = k; op_len = 2u; ++op_cnt; ++k;
              } else if ((c == '<' || c == '>') &&
                         (k + 1u >= inner.n || inner.p[k + 1u] != c) &&
                         (k == 0u || inner.p[k - 1u] != c) &&
                         !(c == '>' && k > 0u && inner.p[k - 1u] == '-')) {
                op_k = k; op_len = 1u; ++op_cnt;
              }
            }
          }
          if (op_cnt != 1u) continue;
          bool inner_flt = false;
          StrSet iids{};
          if (!collect_idents(a, inner, iids)) { ctx.oom = true; return s; }
          for (uint32_t ii = 0u; ii < iids.items.len; ++ii) {
            if (is_fp_operand_env(env, iids.items[ii])) { inner_flt = true; break; }
          }
          if (!inner_flt && (inner.has_word(str_c("double")) || inner.has_word(str_c("float")))) {
            inner_flt = true;
          }
          if (!inner_flt) {
            for (uint32_t k = 1u; k + 1u < inner.n; ++k) {
              if (inner.p[k] == '.' && is_digit(inner.p[k - 1u]) && is_digit(inner.p[k + 1u])) {
                inner_flt = true; break;
              }
            }
          }
          Str op_s = inner.slice(op_k, op_k + op_len);
          // == and != stay exact complements for NaN; only < <= > >= do not.
          if (inner_flt && !op_s.eq_c("==") && !op_s.eq_c("!=")) continue;
          const char* inv = nullptr;
          if (op_s.eq_c(">=")) inv = "<";
          else if (op_s.eq_c("<=")) inv = ">";
          else if (op_s.eq_c(">")) inv = "<=";
          else if (op_s.eq_c("<")) inv = ">=";
          else if (op_s.eq_c("==")) inv = "!=";
          else if (op_s.eq_c("!=")) inv = "==";
          if (!inv) continue;
          Str lhs = inner.slice(0u, op_k).trim();
          Str rhs = inner.slice(op_k + op_len, inner.n).trim();
          Str pre_t = s.slice(0u, i).trim_end();
          Str post_t = s.slice(static_cast<uint32_t>(cl) + 1u, s.n).trim_start();
          bool left_ok = (pre_t.n == 0u || pre_t.p[pre_t.n - 1u] == '(' ||
                          pre_t.ends_with_c("&&") || pre_t.ends_with_c("||"));
          bool right_ok = (post_t.n == 0u || post_t.p[0] == ')' ||
                           post_t.starts_with_c("&&") || post_t.starts_with_c("||"));
          bool need_paren = !(left_ok && right_ok);
          StrBuf sb{};
          if (!sb.push_str(a, s.slice(0u, i)) ||
              (need_paren && !sb.push_ch(a, '(')) ||
              !sb.push_str(a, lhs) || !sb.push_ch(a, ' ') || !sb.push_c(a, inv) ||
              !sb.push_ch(a, ' ') || !sb.push_str(a, rhs) ||
              (need_paren && !sb.push_ch(a, ')')) ||
              !sb.push_str(a, s.slice(static_cast<uint32_t>(cl) + 1u, s.n))) {
            ctx.oom = true; return s;
          }
          s = sb.view();
          changed = true;
          break;
        }
        if (!changed) break;
      }
    }
  }
  return s;
}

// ============================================================================
// 8. drop_definitely_assigned_inits (JS L1263-1419)
// ============================================================================

void drop_definitely_assigned_inits(StyleCtx& ctx, AVec<StyleRec>& body,
                                    AVec<DeclEntry>& decls, bool skip_early_exit) {
  VolatileArena& a = ctx.a;
  AVec<uint32_t> cand_decl_idx{};
  StrMap cand_to_bit{};

  for (uint32_t i = 0u; i < decls.len; ++i) {
    const DeclEntry& d = decls[i];
    if (!d.has_init || d.removed) continue;
    StyleRec* rec = find_rec_by_id(body, d.rec_id);
    if (rec && rec->removed()) continue;
    if (!is_literal_str(d.init)) continue;
    uint32_t bit = cand_decl_idx.len;
    if (!cand_decl_idx.push(a, i)) { ctx.oom = true; return; }
    // Store index as pointer-free lookup via cand_decl_idx + StrMap
    if (!cand_to_bit.set(a, d.name, Str{reinterpret_cast<const char*>(static_cast<uintptr_t>(bit)), 0u})) {
      ctx.oom = true; return;
    }
  }
  uint32_t num_cands = cand_decl_idx.len;
  if (num_cands == 0u) return;

  auto find_cand_bit = [&](Str name) -> int32_t {
    for (uint32_t i = 0u; i < num_cands; ++i) {
      if (decls[cand_decl_idx[i]].name.eq(name)) return static_cast<int32_t>(i);
    }
    return -1;
  };

  auto has_unstructured = [&]() -> bool {
    for (uint32_t i = 0u; i < body.len; ++i) {
      const StyleRec& r = body[i];
      if (r.blank() || r.removed()) continue;
      if (is_label_code(r.code)) return true;
      if (starts_with_word(r.code, "goto") || starts_with_word(r.code, "case")) return true;
      if (r.code.starts_with_c("default")) {
        uint32_t p = 7u;
        while (p < r.code.n && is_ws(r.code.p[p])) ++p;
        if (p < r.code.n && r.code.p[p] == ':') return true;
      }
      // \bswitch\s*\(
      for (uint32_t k = 0u; k + 6u <= r.code.n; ++k) {
        if (match_word_at(r.code, k, "switch", 6u)) {
          uint32_t p = k + 6u;
          while (p < r.code.n && is_ws(r.code.p[p])) ++p;
          if (p < r.code.n && r.code.p[p] == '(') return true;
        }
      }
    }
    return false;
  };

  auto rewrite_decl_drop_init = [&](uint32_t decl_i) {
    DeclEntry& d = decls[decl_i];
    if (d.removed) return;
    StyleRec* rec = find_rec_by_id(body, d.rec_id);
    if (!rec || rec->removed()) return;
    StrBuf sb{};
    if (!sb.push_str(a, d.type) || !sb.push_ch(a, ' ') || !sb.push_str(a, d.name) || !sb.push_ch(a, ';')) {
      ctx.oom = true; return;
    }
    rec->code = sb.view();
    d.init = {nullptr, 0u};
    d.has_init = false;
  };

  if (has_unstructured()) {
    // Unconditional entry-prefix scan (JS L1268-1329)
    BitSet assigned{}, failed{};
    if (!assigned.init(a, num_cands) || !failed.init(a, num_cands)) { ctx.oom = true; return; }

    auto reads_prefix = [&](Str code) {
      StrSet ids{};
      if (!collect_idents(a, code, ids)) { ctx.oom = true; return; }
      for (uint32_t k = 0u; k < ids.items.len; ++k) {
        int32_t b = find_cand_bit(ids.items[k]);
        if (b >= 0 && !assigned.has(static_cast<uint32_t>(b))) failed.set(static_cast<uint32_t>(b));
      }
    };

    bool has_entry_indent = false;
    int32_t entry_indent = 0;
    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      if (ctx.check_oom()) return;
      const StyleRec& r = body[bi];
      if (r.blank() || r.removed()) continue;
      if (r.kind == HEX_STYLE_KIND_DECL || r.kind == HEX_STYLE_KIND_NONE) {
        ParsedDecl pd = parse_decl(r.code);
        if (pd.valid) {
          if (pd.has_init) reads_prefix(pd.init);
          continue;
        }
      }
      Str code = r.code;
      if (!has_entry_indent) { has_entry_indent = true; entry_indent = r.indent; }
      if (r.indent != entry_indent) break;

      Str cond_unused{};
      if (skip_early_exit && is_if_open_line(code, cond_unused)) {
        int32_t close_idx = -1;
        int32_t last_body_idx = -1;
        bool has_label = false;
        for (uint32_t k = bi + 1u; k < body.len; ++k) {
          const StyleRec& nk = body[k];
          if (nk.blank() || nk.removed()) continue;
          if (nk.indent == entry_indent) { close_idx = static_cast<int32_t>(k); break; }
          if (nk.indent < entry_indent) break;
          if (is_label_code(nk.code)) { has_label = true; break; }
          last_body_idx = static_cast<int32_t>(k);
        }
        if (!has_label && close_idx > static_cast<int32_t>(bi) &&
            body[static_cast<uint32_t>(close_idx)].code.eq_c("}") &&
            last_body_idx > static_cast<int32_t>(bi) &&
            body[static_cast<uint32_t>(last_body_idx)].indent == entry_indent + 1 &&
            starts_with_word(body[static_cast<uint32_t>(last_body_idx)].code, "return")) {
          uint32_t next_live = static_cast<uint32_t>(close_idx) + 1u;
          while (next_live < body.len && (body[next_live].blank() || body[next_live].removed())) ++next_live;
          if (next_live >= body.len || !starts_with_word(body[next_live].code, "else")) {
            for (uint32_t k = bi; k < static_cast<uint32_t>(close_idx); ++k) {
              if (!body[k].blank() && !body[k].removed()) reads_prefix(body[k].code);
            }
            bi = static_cast<uint32_t>(close_idx);
            continue;
          }
        }
      }

      if (is_label_code(code) || is_braceless_head(code) ||
          code.find_char('{') >= 0 || code.find_char('}') >= 0 ||
          starts_with_word(code, "goto") || starts_with_word(code, "switch") ||
          starts_with_word(code, "case") || starts_with_word(code, "if") ||
          starts_with_word(code, "else") || starts_with_word(code, "while") ||
          starts_with_word(code, "for") || starts_with_word(code, "do") ||
          starts_with_word(code, "return") || is_break_or_continue_semi(code)) {
        break;
      }
      if (code.starts_with_c("default")) {
        uint32_t p = 7u;
        while (p < code.n && is_ws(code.p[p])) ++p;
        if (p < code.n && code.p[p] == ':') break;
      }

      AssignPair asg = c_parse_assign(code);
      if (asg.valid) {
        reads_prefix(asg.rhs);
        int32_t b = find_cand_bit(asg.lhs);
        if (b >= 0 && !failed.has(static_cast<uint32_t>(b))) assigned.set(static_cast<uint32_t>(b));
        continue;
      }
      reads_prefix(code);
    }

    for (uint32_t ci = 0u; ci < num_cands; ++ci) {
      if (assigned.has(ci) && !failed.has(ci)) rewrite_decl_drop_init(cand_decl_idx[ci]);
    }
    return;
  }

  // Structured analysis (JS L1330-1419)
  enum class FrameKind : uint8_t { ROOT = 0, IF, ELSEIF, ELSE, DO, LOOP };
  struct BranchOut {
    bool   is_term;
    BitSet set;
  };
  struct Frame {
    FrameKind       kind;
    BitSet          set;
    bool            term;
    bool            jump;
    AVec<BranchOut> branches;
  };

  BitSet failed{};
  if (!failed.init(a, num_cands)) { ctx.oom = true; return; }

  auto make_frame = [&](FrameKind kind) -> Frame {
    Frame f{};
    f.kind = kind;
    f.term = false;
    f.jump = false;
    if (!f.set.init(a, num_cands)) ctx.oom = true;
    return f;
  };

  auto clone_outcome = [&](const Frame& f) -> BranchOut {
    BranchOut bo{};
    bo.is_term = f.term;
    if (!f.term) {
      if (!bo.set.init(a, num_cands)) { ctx.oom = true; return bo; }
      for (uint32_t w = 0u; w < f.set.nwords; ++w) bo.set.words[w] = f.set.words[w];
    }
    return bo;
  };

  AVec<Frame> stack{};
  if (!stack.push(a, make_frame(FrameKind::ROOT)) || ctx.check_oom()) return;

  auto is_assigned = [&](uint32_t bit) -> bool {
    for (uint32_t i = 0u; i < stack.len; ++i) {
      if (stack[i].term || stack[i].set.has(bit)) return true;
    }
    return false;
  };

  auto reads = [&](Str code) {
    StrSet ids{};
    if (!collect_idents(a, code, ids)) { ctx.oom = true; return; }
    for (uint32_t k = 0u; k < ids.items.len; ++k) {
      int32_t b = find_cand_bit(ids.items[k]);
      if (b >= 0 && !is_assigned(static_cast<uint32_t>(b))) failed.set(static_cast<uint32_t>(b));
    }
  };

  auto close_frame = [&](const Frame& f) -> bool {
    if (stack.len == 0u) return false;
    Frame& parent = stack[stack.len - 1u];
    if (f.jump) parent.jump = true;
    if (f.kind == FrameKind::ELSE) {
      // Intersect all non-term branches + outcome(f)
      bool any_real = false;
      BitSet acc{};
      if (!acc.init(a, num_cands)) { ctx.oom = true; return false; }
      auto fold_bo = [&](const BranchOut& bo) {
        if (bo.is_term) return;
        if (!any_real) {
          for (uint32_t w = 0u; w < acc.nwords; ++w) acc.words[w] = bo.set.words[w];
          any_real = true;
        } else {
          for (uint32_t w = 0u; w < acc.nwords; ++w) acc.words[w] &= bo.set.words[w];
        }
      };
      for (uint32_t i = 0u; i < f.branches.len; ++i) fold_bo(f.branches[i]);
      BranchOut self_bo = clone_outcome(f);
      if (ctx.check_oom()) return false;
      fold_bo(self_bo);
      if (!any_real) {
        parent.term = true;
      } else {
        for (uint32_t w = 0u; w < acc.nwords; ++w) parent.set.words[w] |= acc.words[w];
      }
    } else if (f.kind == FrameKind::DO && !f.jump) {
      if (f.term) parent.term = true;
      else for (uint32_t w = 0u; w < f.set.nwords; ++w) parent.set.words[w] |= f.set.words[w];
    }
    return true;
  };

  bool after_braceless = false;
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    if (ctx.check_oom()) return;
    const StyleRec& r = body[bi];
    if (r.blank() || r.removed()) continue;
    if (r.kind == HEX_STYLE_KIND_DECL || r.kind == HEX_STYLE_KIND_NONE) {
      ParsedDecl pd = parse_decl(r.code);
      if (pd.valid) {
        if (pd.has_init) reads(pd.init);
        continue;
      }
    }
    Str code = r.code;
    bool conditional = after_braceless;
    after_braceless = is_braceless_head(code);

    if (is_close_while_line(code)) {
      reads(code);
      if (stack.len == 0u) return;
      Frame f = stack[stack.len - 1u];
      stack.len--;
      if (stack.len == 0u || f.kind != FrameKind::DO || !close_frame(f)) return;
      continue;
    }

    // /^\}\s*else\s+if\b.*\{$/
    if (code.n > 0u && code.p[0] == '}' && code.p[code.n - 1u] == '{') {
      uint32_t p = 1u;
      while (p < code.n && is_ws(code.p[p])) ++p;
      if (p + 4u <= code.n && bytes_eq(code.p + p, "else", 4u)) {
        uint32_t q = p + 4u;
        uint32_t q_ws = q;
        while (q_ws < code.n && is_ws(code.p[q_ws])) ++q_ws;
        if (q_ws > q && starts_with_word(code.slice(q_ws, code.n), "if")) {
          if (stack.len == 0u) return;
          Frame f = stack[stack.len - 1u];
          stack.len--;
          if (stack.len == 0u || (f.kind != FrameKind::IF && f.kind != FrameKind::ELSEIF)) return;
          if (f.jump) stack[stack.len - 1u].jump = true;
          reads(code);
          Frame nf = make_frame(FrameKind::ELSEIF);
          if (ctx.check_oom()) return;
          nf.branches = f.branches;
          BranchOut bo = clone_outcome(f);
          if (ctx.check_oom()) return;
          if (!nf.branches.push(a, bo) || !stack.push(a, nf)) { ctx.oom = true; return; }
          continue;
        }
        if (q_ws + 1u == code.n && code.p[q_ws] == '{') {
          if (stack.len == 0u) return;
          Frame f = stack[stack.len - 1u];
          stack.len--;
          if (stack.len == 0u || (f.kind != FrameKind::IF && f.kind != FrameKind::ELSEIF)) return;
          if (f.jump) stack[stack.len - 1u].jump = true;
          Frame nf = make_frame(FrameKind::ELSE);
          if (ctx.check_oom()) return;
          nf.branches = f.branches;
          BranchOut bo = clone_outcome(f);
          if (ctx.check_oom()) return;
          if (!nf.branches.push(a, bo) || !stack.push(a, nf)) { ctx.oom = true; return; }
          continue;
        }
      }
    }

    if (code.eq_c("}")) {
      if (stack.len == 0u) return;
      Frame f = stack[stack.len - 1u];
      stack.len--;
      if (stack.len == 0u || !close_frame(f)) return;
      continue;
    }

    if (code.n > 0u && code.p[code.n - 1u] == '{') {
      reads(code);
      FrameKind fk = starts_with_word(code, "if") ? FrameKind::IF
                   : starts_with_word(code, "do") ? FrameKind::DO
                                                  : FrameKind::LOOP;
      Frame nf = make_frame(fk);
      if (ctx.check_oom() || !stack.push(a, nf)) { ctx.oom = true; return; }
      continue;
    }

    if (code.find_char('{') >= 0 || code.find_char('}') >= 0) {
      reads(code);
      continue;
    }
    if (starts_with_word(code, "return")) {
      reads(code);
      if (!conditional) stack[stack.len - 1u].term = true;
      continue;
    }
    if (is_break_or_continue_semi(code)) {
      for (uint32_t k = 0u; k < stack.len; ++k) stack[k].jump = true;
      if (!conditional) stack[stack.len - 1u].term = true;
      continue;
    }
    AssignPair asg = c_parse_assign(code);
    if (asg.valid) {
      reads(asg.rhs);
      if (!conditional) {
        int32_t b = find_cand_bit(asg.lhs);
        if (b >= 0) stack[stack.len - 1u].set.set(static_cast<uint32_t>(b));
      }
      continue;
    }
    reads(code);
  }

  if (ctx.check_oom()) return;
  for (uint32_t ci = 0u; ci < num_cands; ++ci) {
    if (!failed.has(ci)) rewrite_decl_drop_init(cand_decl_idx[ci]);
  }
}

// ============================================================================
// 9. fold_condition_flags (JS L1532-1828)
// ============================================================================

bool fold_condition_flags(StyleCtx& ctx, AVec<StyleRec>& body, uint32_t& temp_counter) {
  VolatileArena& a = ctx.a;
  AVec<uint32_t> recs{};
  bool any_nzcv = false;
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (body[i].blank() || body[i].removed()) continue;
    if (!recs.push(a, i)) { ctx.oom = true; return false; }
    if (body[i].code.find_c("__hex_nzcv") >= 0) any_nzcv = true;
  }
  if (!any_nzcv || recs.len == 0u) return false;

  uint32_t N = recs.len;
  // Map rec index -> producer slot index (-1 if not a producer)
  int32_t* prod_idx_of = a.alloc_n<int32_t>(N);
  if (!prod_idx_of) { ctx.oom = true; return false; }
  for (uint32_t i = 0u; i < N; ++i) prod_idx_of[i] = -1;

  AVec<FlagProd> prods{};
  AVec<uint32_t> prod_rec_pos{};
  BitSet opaque_writers{}, opaque_consumers{}, ccmp_skip{};
  if (!opaque_writers.init(a, N) || !opaque_consumers.init(a, N) || !ccmp_skip.init(a, N)) {
    ctx.oom = true; return false;
  }
  AVec<uint32_t> readers{};

  // Pre-pass: ARM64 CCMP blocks (JS L1608-1647)
  for (uint32_t i = 0u; i + 4u < N; ++i) {
    const StyleRec& r0 = body[recs[i]];
    Str cond{};
    if (!is_if_open_line(r0.code, cond)) continue;
    if (cond.find_c("__hex_nzcv") >= 0 || !c_is_pure_expr(cond) || has_mem_syntax(cond)) continue;
    const StyleRec& r1 = body[recs[i + 1u]];
    if (r1.indent != r0.indent + 1) continue;
    FlagProd prod{};
    bool ok_prod = false;
    if (parse_flag_sub(r1.code, prod) && prod.dest.n == 0u) {
      ok_prod = true;
    } else if (parse_flag_tst(r1.code, prod) && prod.dest.n == 0u) {
      ok_prod = true;
    }
    if (!ok_prod) continue;
    int32_t else_body_idx = -1;
    int32_t end_idx = -1;
    if (body[recs[i + 2u]].indent == r0.indent && body[recs[i + 2u]].code.eq_c("} else {") &&
        i + 4u < N && body[recs[i + 3u]].indent == r0.indent + 1 &&
        body[recs[i + 4u]].indent == r0.indent && body[recs[i + 4u]].code.eq_c("}")) {
      else_body_idx = static_cast<int32_t>(i + 3u);
      end_idx = static_cast<int32_t>(i + 4u);
    } else if (body[recs[i + 2u]].indent == r0.indent && body[recs[i + 2u]].code.eq_c("}") &&
               i + 5u < N && body[recs[i + 3u]].indent == r0.indent && body[recs[i + 3u]].code.eq_c("else {") &&
               body[recs[i + 4u]].indent == r0.indent + 1 &&
               body[recs[i + 5u]].indent == r0.indent && body[recs[i + 5u]].code.eq_c("}")) {
      else_body_idx = static_cast<int32_t>(i + 4u);
      end_idx = static_cast<int32_t>(i + 5u);
    }
    if (else_body_idx < 0) continue;
    // Match /^__hex_nzcv\s*=\s*(0[xX][0-9A-Fa-f]+|\d+)u?;$/
    Str ec = body[recs[static_cast<uint32_t>(else_body_idx)]].code;
    uint32_t ep = 0u;
    if (!match_lit_c(ec, ep, "__hex_nzcv")) continue;
    while (ep < ec.n && is_ws(ec.p[ep])) ++ep;
    if (ep >= ec.n || ec.p[ep] != '=') continue;
    ++ep;
    while (ep < ec.n && is_ws(ec.p[ep])) ++ep;
    uint32_t im_s = ep, im_e = 0u;
    if (!match_num_lit_at(ec, ep, im_e)) continue;
    uint32_t ep2 = im_e;
    if (ep2 < ec.n && ec.p[ep2] == 'u') ++ep2;
    if (ep2 + 1u != ec.n || ec.p[ep2] != ';') continue;
    uint64_t imm_val = 0ULL;
    if (!parse_u64_lit(ec.slice(im_s, im_e), imm_val)) continue;
    prod.has_ccmp = true;
    prod.ccmp_cond = cond;
    prod.ccmp_imm = static_cast<uint32_t>(imm_val);
    prod.ccmp_start = i;
    prod.ccmp_end = static_cast<uint32_t>(end_idx);
    uint32_t pid = prods.len;
    if (!prods.push(a, prod) || !prod_rec_pos.push(a, static_cast<uint32_t>(end_idx))) {
      ctx.oom = true; return false;
    }
    prod_idx_of[end_idx] = static_cast<int32_t>(pid);
    for (uint32_t k = i; k <= static_cast<uint32_t>(end_idx); ++k) ccmp_skip.set(k);
    i = static_cast<uint32_t>(end_idx);
  }

  // Main scan (JS L1649-1680)
  for (uint32_t i = 0u; i < N; ++i) {
    if (ccmp_skip.has(i)) continue;
    Str code = body[recs[i]].code;
    if (code.find_c("__hex_nzcv") < 0) continue;
    if (is_nzcv_decl(code)) continue;
    FlagProd prod{};
    if (parse_flag_sub(code, prod)) {
      uint32_t pid = prods.len;
      if (!prods.push(a, prod) || !prod_rec_pos.push(a, i)) { ctx.oom = true; return false; }
      prod_idx_of[i] = static_cast<int32_t>(pid);
      continue;
    }
    if (parse_flag_tst(code, prod)) {
      uint32_t pid = prods.len;
      if (!prods.push(a, prod) || !prod_rec_pos.push(a, i)) { ctx.oom = true; return false; }
      prod_idx_of[i] = static_cast<int32_t>(pid);
      continue;
    }
    if (!writes_nzcv(code)) {
      Str rest = code;
      for (uint32_t c = 0u; c < static_cast<uint32_t>(FlagCC::COUNT); ++c) {
        rest = replace_flag_cond(a, rest, static_cast<FlagCC>(c), Str{nullptr, 0u});
      }
      if (ctx.check_oom()) return false;
      if (rest.find_c("__hex_nzcv") < 0) {
        if (!readers.push(a, i)) { ctx.oom = true; return false; }
      } else {
        opaque_consumers.set(i);
      }
      continue;
    }
    opaque_writers.set(i);
    if (has_nzcv_outside_lhs(code)) opaque_consumers.set(i);
  }
  if (prods.len == 0u) return false;

  auto starts_ctrl_loop = [&](Str code) -> bool {
    // /^(?:\}\s*)?(?:do|while|for|switch)\b/
    uint32_t p = 0u;
    if (p < code.n && code.p[p] == '}') {
      ++p;
      while (p < code.n && is_ws(code.p[p])) ++p;
    }
    Str t = code.slice(p, code.n);
    return starts_with_word(t, "do") || starts_with_word(t, "while") ||
           starts_with_word(t, "for") || starts_with_word(t, "switch");
  };

  auto starts_else_opt_brace = [&](Str code) -> bool {
    uint32_t p = 0u;
    if (p < code.n && code.p[p] == '}') {
      ++p;
      while (p < code.n && is_ws(code.p[p])) ++p;
    }
    return starts_with_word(code.slice(p, code.n), "else");
  };

  auto dominates = [&](uint32_t pi, uint32_t ri) -> bool {
    const StyleRec& p = body[recs[pi]];
    const StyleRec& r = body[recs[ri]];
    bool all_ge = true;
    for (uint32_t k = pi + 1u; k < ri; ++k) {
      if (body[recs[k]].indent < p.indent) { all_ge = false; break; }
    }
    bool loop_closer = is_close_while_line(r.code) && r.indent == p.indent - 1 && all_ge;
    if (is_label_code(r.code)) return false;
    for (uint32_t k = pi + 1u; k < ri; ++k) {
      Str xc = body[recs[k]].code;
      if (is_label_code(xc) || starts_ctrl_loop(xc)) return false;
    }
    if (loop_closer) {
      int32_t k = static_cast<int32_t>(pi) - 1;
      while (k >= 0 && !(body[recs[static_cast<uint32_t>(k)]].indent == r.indent &&
                         is_do_open_line(body[recs[static_cast<uint32_t>(k)]].code))) {
        --k;
      }
      if (k < 0) return false;
      for (uint32_t b = static_cast<uint32_t>(k) + 1u; b < ri; ++b) {
        Str bc = body[recs[b]].code;
        if (is_label_code(bc)) return false;
        if (bc.starts_with_c("continue")) {
          uint32_t q = 8u;
          while (q < bc.n && is_ws(bc.p[q])) ++q;
          if (q + 1u == bc.n && bc.p[q] == ';') return false;
        }
      }
    }
    if (!loop_closer) {
      if (starts_with_word(r.code, "while") || starts_with_word(r.code, "for") ||
          starts_with_word(r.code, "switch") || r.indent < p.indent || !all_ge ||
          starts_else_opt_brace(r.code)) {
        return false;
      }
    }
    return true;
  };

  BitSet unfolded_readers{};
  if (!unfolded_readers.init(a, N)) { ctx.oom = true; return false; }

  for (uint32_t idx = 0u; idx < readers.len; ++idx) {
    uint32_t ri = readers[idx];
    int32_t pi_i = static_cast<int32_t>(ri) - 1;
    while (pi_i >= 0 && prod_idx_of[pi_i] < 0 && !opaque_writers.has(static_cast<uint32_t>(pi_i))) {
      --pi_i;
    }
    if (pi_i < 0 || prod_idx_of[pi_i] < 0 || !dominates(static_cast<uint32_t>(pi_i), ri)) {
      unfolded_readers.set(ri);
      continue;
    }
    uint32_t pi = static_cast<uint32_t>(pi_i);
    FlagProd& prod = prods[static_cast<uint32_t>(prod_idx_of[pi])];
    Str rcode = body[recs[ri]].code;
    if (prod.has_ccmp) {
      StrSet cids{};
      if (!collect_idents(a, prod.ccmp_cond, cids)) { ctx.oom = true; return false; }
      bool cond_written = false;
      for (uint32_t ci = 0u; !cond_written && ci < cids.items.len; ++ci) {
        for (uint32_t k = pi + 1u; k < ri; ++k) {
          if (c_writes_anywhere(body[recs[k]].code, cids.items[ci])) { cond_written = true; break; }
        }
      }
      if (cond_written) { unfolded_readers.set(ri); continue; }
    }
    bool supported = true;
    for (uint32_t c = 0u; c < static_cast<uint32_t>(FlagCC::COUNT); ++c) {
      FlagCC cc = static_cast<FlagCC>(c);
      if (!has_flag_cond(rcode, cc)) continue;
      Str cmp = flag_comparison(a, prod.kind, cc, prod.w, prod.a, prod.b, false, false);
      if (ctx.check_oom()) return false;
      if (cmp.n == 0u) { supported = false; break; }
      if (prod.has_ccmp && eval_flag_imm(cc, prod.ccmp_imm) < 0) { supported = false; break; }
    }
    if (!supported) { unfolded_readers.set(ri); continue; }
    if (!prod.readers_of.push(a, ri)) { ctx.oom = true; return false; }
  }

  BitSet pinned_writers{};
  if (!pinned_writers.init(a, N)) { ctx.oom = true; return false; }
  bool has_wild_consumer = false;
  for (uint32_t u = 0u; u < N; ++u) {
    if (!unfolded_readers.has(u) && !opaque_consumers.has(u)) continue;
    int32_t w = static_cast<int32_t>(u) - 1;
    while (w >= 0 && prod_idx_of[w] < 0 && !opaque_writers.has(static_cast<uint32_t>(w))) --w;
    if (w >= 0 && dominates(static_cast<uint32_t>(w), u)) {
      pinned_writers.set(static_cast<uint32_t>(w));
    } else {
      has_wild_consumer = true;
    }
  }

  auto producer_dead_after = [&](uint32_t pi, const AVec<uint32_t>& readers_of) -> bool {
    if (pinned_writers.has(pi)) return false;
    if (!has_wild_consumer) return true;
    uint32_t last_ri = pi;
    for (uint32_t k = 0u; k < readers_of.len; ++k) {
      if (readers_of[k] > last_ri) last_ri = readers_of[k];
    }
    int32_t p_indent = body[recs[pi]].indent;
    int32_t last_indent = body[recs[last_ri]].indent;
    int32_t base_indent = (p_indent < last_indent) ? p_indent : last_indent;
    if (last_indent < p_indent) {
      int32_t k = static_cast<int32_t>(pi) - 1;
      while (k >= 0 && !(body[recs[static_cast<uint32_t>(k)]].indent == last_indent &&
                         is_do_open_line(body[recs[static_cast<uint32_t>(k)]].code))) {
        --k;
      }
      if (k < 0) return false;
      for (uint32_t b = static_cast<uint32_t>(k) + 1u; b < pi; ++b) {
        if (unfolded_readers.has(b) || opaque_consumers.has(b)) return false;
      }
    }
    for (uint32_t k = last_ri + 1u; k < N; ++k) {
      const StyleRec& x = body[recs[k]];
      if (x.indent < base_indent) return false;
      if (x.indent > base_indent) {
        if (unfolded_readers.has(k) || opaque_consumers.has(k)) return false;
        if (starts_with_word(x.code, "goto") || is_break_or_continue_semi(x.code)) return false;
        continue;
      }
      if (unfolded_readers.has(k) || opaque_consumers.has(k)) return false;
      if (prod_idx_of[k] >= 0 || (opaque_writers.has(k) && !opaque_consumers.has(k))) return true;
      if (starts_with_word(x.code, "return")) return true;
      if (is_label_code(x.code) || starts_with_word(x.code, "goto") ||
          is_break_or_continue_semi(x.code) || is_close_while_line(x.code)) {
        return false;
      }
    }
    return true;
  };

  AVec<uint32_t> commit_pids{};
  for (uint32_t pid = 0u; pid < prods.len; ++pid) {
    uint32_t pi = prod_rec_pos[pid];
    FlagProd& p = prods[pid];
    if (!producer_dead_after(pi, p.readers_of)) continue;
    uint32_t last_reader = pi;
    for (uint32_t k = 0u; k < p.readers_of.len; ++k) {
      if (p.readers_of[k] > last_reader) last_reader = p.readers_of[k];
    }
    auto writes_expr = [&](Str expr) -> bool {
      StrSet ids{};
      if (!collect_idents(a, expr, ids)) { ctx.oom = true; return true; }
      for (uint32_t ii = 0u; ii < ids.items.len; ++ii) {
        Str id = ids.items[ii];
        if (p.dest.n > 0u && p.dest.eq(id)) return true;
        for (uint32_t k = pi + 1u; k < last_reader; ++k) {
          if (c_writes_anywhere(body[recs[k]].code, id)) return true;
        }
      }
      return false;
    };
    bool cap_a = p.readers_of.len > 0u && writes_expr(p.a);
    bool cap_b = p.readers_of.len > 0u && p.b.n > 0u && writes_expr(p.b);
    if (p.has_ccmp && (cap_a || cap_b)) continue;
    p.capture_a = cap_a;
    p.capture_b = cap_b;
    if (!commit_pids.push(a, pid)) { ctx.oom = true; return false; }
  }
  if (commit_pids.len == 0u) return false;

  // Helper to splice a record into `body` at `ins_pos` while keeping `recs` indices in sync
  auto splice_into_body = [&](uint32_t ins_pos, const StyleRec& rec) -> bool {
    if (!body.reserve(a, body.len + 1u)) { ctx.oom = true; return false; }
    for (uint32_t k = body.len; k > ins_pos; --k) body[k] = body[k - 1u];
    body[ins_pos] = rec;
    body.len++;
    for (uint32_t k = 0u; k < recs.len; ++k) {
      if (recs[k] >= ins_pos) recs[k]++;
    }
    return true;
  };

  auto add_temp = [&](uint32_t w) -> Str {
    StrBuf nb{};
    if (!nb.push_ch(a, 'v') || !nb.push_u64(a, static_cast<uint64_t>(temp_counter++))) {
      ctx.oom = true; return {nullptr, 0u};
    }
    Str name = nb.view();
    int32_t at = -1;
    for (uint32_t k = 0u; k < body.len; ++k) {
      if (body[k].indent == ctx.body_indent && is_decl_rec(body[k])) at = static_cast<int32_t>(k);
    }
    int32_t ref_src = (at >= 0) ? body[static_cast<uint32_t>(at)].src_idx
                                : (body.len > 0u ? body[0].src_idx : -1);
    StrBuf db{};
    if (!db.push_c(a, w == 32u ? "uint32_t " : "uint64_t ") || !db.push_str(a, name) || !db.push_ch(a, ';')) {
      ctx.oom = true; return {nullptr, 0u};
    }
    StyleRec drec = ctx.make_rec(ref_src, ctx.body_indent, db.view(), 0u, 0u,
                                 Str{nullptr, 0u}, HEX_STYLE_KIND_DECL, false, false, true);
    if (!splice_into_body(static_cast<uint32_t>(at + 1), drec)) return {nullptr, 0u};
    return name;
  };

  // Rewrite readers first
  for (uint32_t ci = 0u; ci < commit_pids.len; ++ci) {
    if (ctx.check_oom()) return false;
    FlagProd& p = prods[commit_pids[ci]];
    for (uint32_t rj = 0u; rj < p.readers_of.len; ++rj) {
      uint32_t ri = p.readers_of[rj];
      if (p.capture_a && p.temp_a.n == 0u) p.temp_a = add_temp(p.w);
      if (p.capture_b && p.temp_b.n == 0u) p.temp_b = add_temp(p.w);
      if (ctx.check_oom()) return false;
      Str ae = p.temp_a.n > 0u ? p.temp_a : p.a;
      Str be = p.temp_b.n > 0u ? p.temp_b : p.b;
      Str code = body[recs[ri]].code;
      for (uint32_t c = 0u; c < static_cast<uint32_t>(FlagCC::COUNT); ++c) {
        FlagCC cc = static_cast<FlagCC>(c);
        if (!has_flag_cond(code, cc)) continue;
        Str cmp = flag_comparison(a, p.kind, cc, p.w, ae, be, p.temp_a.n > 0u, p.temp_b.n > 0u);
        if (ctx.check_oom()) return false;
        if (cmp.n == 0u) continue;
        StrBuf repl{};
        if (p.has_ccmp) {
          int32_t iv = eval_flag_imm(cc, p.ccmp_imm);
          if (iv > 0) {
            if (!repl.push_c(a, "(!(") || !repl.push_str(a, p.ccmp_cond) || !repl.push_c(a, ") || (") ||
                !repl.push_str(a, cmp) || !repl.push_c(a, "))")) { ctx.oom = true; return false; }
          } else {
            if (!repl.push_c(a, "((") || !repl.push_str(a, p.ccmp_cond) || !repl.push_c(a, ") && (") ||
                !repl.push_str(a, cmp) || !repl.push_c(a, "))")) { ctx.oom = true; return false; }
          }
        } else {
          if (!repl.push_ch(a, '(') || !repl.push_str(a, cmp) || !repl.push_ch(a, ')')) {
            ctx.oom = true; return false;
          }
        }
        code = replace_flag_cond(a, code, cc, repl.view());
      }
      body[recs[ri]].code = code;
    }
  }

  // Rewrite producers
  for (uint32_t ci = 0u; ci < commit_pids.len; ++ci) {
    if (ctx.check_oom()) return false;
    uint32_t pid = commit_pids[ci];
    uint32_t pi = prod_rec_pos[pid];
    const FlagProd& p = prods[pid];
    if (p.has_ccmp) {
      for (uint32_t k = p.ccmp_start; k <= p.ccmp_end; ++k) {
        body[recs[k]].set_removed(true);
      }
      continue;
    }
    AVec<Str> parts{};
    const char* u = (p.w == 32u) ? "uint32_t" : "uint64_t";
    if (p.temp_a.n > 0u) {
      StrBuf sb{};
      if (!sb.push_str(a, p.temp_a) || !sb.push_c(a, " = ") || !sb.push_str(a, p.a) || !sb.push_ch(a, ';') ||
          !parts.push(a, sb.view())) { ctx.oom = true; return false; }
    }
    if (p.temp_b.n > 0u) {
      StrBuf sb{};
      if (!sb.push_str(a, p.temp_b) || !sb.push_c(a, " = ") || !sb.push_str(a, p.b) || !sb.push_ch(a, ';') ||
          !parts.push(a, sb.view())) { ctx.oom = true; return false; }
    }
    if (p.dest.n > 0u) {
      StrBuf sb{};
      if (p.kind == FlagProdKind::TST) {
        if (!sb.push_str(a, p.dest) || !sb.push_c(a, " = ") || !sb.push_str(a, p.a) || !sb.push_ch(a, ';')) {
          ctx.oom = true; return false;
        }
      } else {
        if (!sb.push_str(a, p.dest) || !sb.push_c(a, " = (") || !sb.push_c(a, u) || !sb.push_c(a, ")(") ||
            !sb.push_str(a, p.a) || !sb.push_ch(a, ' ') || !sb.push_ch(a, p.op) || !sb.push_ch(a, ' ') ||
            !sb.push_str(a, p.b) || !sb.push_c(a, ");")) {
          ctx.oom = true; return false;
        }
      }
      if (!parts.push(a, sb.view())) { ctx.oom = true; return false; }
    }
    uint32_t bidx = recs[pi];
    if (parts.len == 0u) {
      body[bidx].set_removed(true);
      continue;
    }
    body[bidx].code = parts[0];
    if (body[bidx].kind == HEX_STYLE_KIND_NONE) body[bidx].kind = HEX_STYLE_KIND_STMT;
    int32_t src_idx = body[bidx].src_idx;
    int32_t ind = body[bidx].indent;
    uint32_t lstart = body[bidx].lit_start;
    uint16_t lcnt = body[bidx].lit_count;
    uint32_t at = bidx;
    for (uint32_t k = 1u; k < parts.len; ++k) {
      ++at;
      StyleRec extra = ctx.make_rec(src_idx, ind, parts[k], lstart, lcnt,
                                    Str{nullptr, 0u}, HEX_STYLE_KIND_STMT, false, false, false);
      if (!splice_into_body(at, extra)) return false;
    }
  }

  // Drop __hex_nzcv declaration if no live line still references it
  bool still_used = false;
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.blank() || r.removed()) continue;
    if (r.code.find_c("__hex_nzcv") >= 0 && !is_nzcv_decl(r.code)) {
      still_used = true;
      break;
    }
  }
  if (!still_used) {
    for (uint32_t i = 0u; i < body.len; ++i) {
      if (body[i].indent == ctx.body_indent && is_nzcv_decl(body[i].code)) {
        body[i].set_removed(true);
      }
    }
  }
  return true;
}

// ============================================================================
// 10. retype_pointers (JS L1951-2106)
// ============================================================================

void retype_pointers(StyleCtx& ctx, StyleRec& sig_rec, AVec<StyleRec>& body, SigInfo& sig) {
  VolatileArena& a = ctx.a;
  struct RetypeCand {
    Str      name;
    uint32_t decl_rec_id; // 0 if param
  };
  AVec<RetypeCand> candidates{};

  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    if (is_u64_type_name(sig.params.items[i].val)) {
      if (!candidates.push(a, RetypeCand{sig.params.items[i].key, 0u})) { ctx.oom = true; return; }
    }
  }
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.blank() || r.removed()) continue;
    if (!(r.is_decl() || (r.indent == ctx.body_indent && is_decl_rec(r)))) continue;
    // /^unsigned __int64 ([A-Za-z_][A-Za-z0-9_]*)(?:\s*=\s*0)?;$/
    if (!r.code.starts_with_c("unsigned __int64 ")) continue;
    uint32_t p = 17u;
    if (p >= r.code.n || !is_ident_start(r.code.p[p])) continue;
    uint32_t ns = p;
    while (p < r.code.n && is_word(r.code.p[p])) ++p;
    Str dname = r.code.slice(ns, p);
    uint32_t q = p;
    while (q < r.code.n && is_ws(r.code.p[q])) ++q;
    bool ok = false;
    if (q + 1u == r.code.n && r.code.p[q] == ';') {
      ok = true;
    } else if (q < r.code.n && r.code.p[q] == '=') {
      ++q;
      while (q < r.code.n && is_ws(r.code.p[q])) ++q;
      if (q + 2u == r.code.n && r.code.p[q] == '0' && r.code.p[q + 1u] == ';') ok = true;
    }
    if (ok) {
      if (!candidates.push(a, RetypeCand{dname, r.rec_id})) { ctx.oom = true; return; }
    }
  }
  if (candidates.len == 0u) return;

  // Collect live record indices
  AVec<uint32_t> live_recs{};
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (!body[i].blank() && !body[i].removed()) {
      if (!live_recs.push(a, i)) { ctx.oom = true; return; }
    }
  }

  // Build per-candidate record lists and derefCands
  uint32_t nc = candidates.len;
  AVec<uint32_t>* recs_by_cand = a.alloc_zero<AVec<uint32_t>>(nc);
  BitSet deref_cands{};
  if (!recs_by_cand || !deref_cands.init(a, nc)) { ctx.oom = true; return; }

  for (uint32_t li = 0u; li < live_recs.len; ++li) {
    uint32_t bi = live_recs[li];
    Str code = body[bi].code;
    bool has_sp = (code.find_c("*(") >= 0);
    for (uint32_t ci = 0u; ci < nc; ++ci) {
      if (code.has_word(candidates[ci].name)) {
        if (!recs_by_cand[ci].push(a, bi)) { ctx.oom = true; return; }
        if (has_sp) deref_cands.set(ci);
      }
    }
  }

  bool ret_is_int = (c_int_info(sig.ret) != 0u) || (lookup_int_type(sig.ret) != nullptr);
  if (!ret_is_int) {
    Str rt = sig.ret.trim();
    if (rt.starts_with_c("unsigned") && rt.n > 8u && is_ws(rt.p[8])) {
      rt = rt.slice(8u, rt.n).trim_start();
    }
    if (rt.starts_with_c("__int") || rt.starts_with_c("int") ||
        rt.starts_with_c("char") || rt.starts_with_c("short") || rt.starts_with_c("long")) {
      ret_is_int = true;
    }
  }

  // Lazy list of return records
  bool returns_built = false;
  AVec<uint32_t> return_recs{};

  for (uint32_t ci = 0u; ci < nc; ++ci) {
    if (ctx.check_oom()) return;
    if (!deref_cands.has(ci)) continue;
    const AVec<uint32_t>& x_recs = recs_by_cand[ci];
    if (x_recs.len == 0u) continue;
    Str X = candidates[ci].name;
    uint32_t decl_id = candidates[ci].decl_rec_id;

    StrBuf ret_var_b{};
    if (!ret_var_b.push_c(a, "return ") || !ret_var_b.push_str(a, X) || !ret_var_b.push_ch(a, ';')) {
      ctx.oom = true; return;
    }
    Str ret_var_str = ret_var_b.view();

    struct TypeCnt { Str t; uint32_t cnt; };
    AVec<TypeCnt> type_counts{};
    auto bump_type = [&](Str t) -> bool {
      for (uint32_t i = 0u; i < type_counts.len; ++i) {
        if (type_counts[i].t.eq(t)) { type_counts[i].cnt++; return true; }
      }
      return type_counts.push(a, TypeCnt{t, 1u});
    };

    uint32_t total = 0u;
    bool ok = true;

    for (uint32_t ri = 0u; ri < x_recs.len; ++ri) {
      const StyleRec& r = body[x_recs[ri]];
      if (decl_id != 0u && r.rec_id == decl_id) continue;
      uint32_t n = c_count_ident(r.code, X);
      if (n == 0u) continue;
      total += n;

      AVec<uint32_t> covered{};
      Str code = r.code;
      bool has_sp = (code.find_c("*(") >= 0);

      if (has_sp) {
        // derefOffIdx
        for (uint32_t pos = 0u; pos < code.n; ) {
          Str t0{}, lit{};
          uint32_t x_pos = 0u, end = 0u;
          char sign = '+';
          if (code.p[pos] == '*' && match_deref_off_at(code, pos, X, t0, x_pos, sign, lit, end)) {
            Str t = retype_elem_type(a, t0);
            if (a.oom) { ctx.oom = true; return; }
            uint64_t lv = 0ULL;
            if (retype_elem_size(t) == 0ULL || !parse_u64_lit(lit, lv)) { ok = false; break; }
            if (!bump_type(t) || !add_unique_u32(a, covered, x_pos)) { ctx.oom = true; return; }
            pos = end;
            continue;
          }
          ++pos;
        }
        if (!ok) break;
        // derefBareIdx
        for (uint32_t pos = 0u; pos < code.n; ) {
          Str t0{};
          uint32_t x_pos = 0u, end = 0u;
          if (code.p[pos] == '*' && match_deref_bare_at(code, pos, X, t0, x_pos, end)) {
            Str t = retype_elem_type(a, t0);
            if (a.oom) { ctx.oom = true; return; }
            if (!bump_type(t) || !add_unique_u32(a, covered, x_pos)) { ctx.oom = true; return; }
            pos = end;
            continue;
          }
          ++pos;
        }
      }

      // cmpZeroIdx: ((?:^|[(?:,!]|(?<![=!<>])=|&&|\|\||\breturn\s)\s*)X\b\s*[!=]=\s*0\b(?![xX.])
      if (code.find_char('0') >= 0 && (code.find_c("==") >= 0 || code.find_c("!=") >= 0)) {
        for (uint32_t pos = 0u; pos + X.n <= code.n; ++pos) {
          if (code.p[pos] != X.p[0] || !bytes_eq(code.p + pos, X.p, X.n)) continue;
          if (pos > 0u && is_word(code.p[pos - 1u])) continue;
          if (pos + X.n < code.n && is_word(code.p[pos + X.n])) continue;
          // Check left context
          uint32_t l = pos;
          while (l > 0u && is_ws(code.p[l - 1u])) --l;
          bool left_ok = (l == 0u);
          if (!left_ok) {
            char lc = code.p[l - 1u];
            if (lc == '(' || lc == '?' || lc == ':' || lc == ',' || lc == '!') left_ok = true;
            else if (lc == '=' && (l < 2u || (code.p[l - 2u] != '=' && code.p[l - 2u] != '!' &&
                                              code.p[l - 2u] != '<' && code.p[l - 2u] != '>'))) left_ok = true;
            else if (l >= 2u && ((lc == '&' && code.p[l - 2u] == '&') || (lc == '|' && code.p[l - 2u] == '|'))) left_ok = true;
            else if (l >= 6u && l < pos && bytes_eq(code.p + l - 6u, "return", 6u) &&
                     (l == 6u || !is_word(code.p[l - 7u]))) left_ok = true;
          }
          if (!left_ok) continue;
          uint32_t p = pos + X.n;
          while (p < code.n && is_ws(code.p[p])) ++p;
          if (p + 2u <= code.n && (code.p[p] == '=' || code.p[p] == '!') && code.p[p + 1u] == '=') {
            p += 2u;
            while (p < code.n && is_ws(code.p[p])) ++p;
            if (p < code.n && code.p[p] == '0' &&
                (p + 1u == code.n || (!is_word(code.p[p + 1u]) && code.p[p + 1u] != '.'))) {
              if (!add_unique_u32(a, covered, pos)) { ctx.oom = true; return; }
            }
          }
        }
      }

      // ptrCastIdx: (\((?:const\s+)?(?:void|char)\s*\*\)\s*)X\b(?!\s*[\[(])
      if (code.find_c("*)") >= 0) {
        for (uint32_t pos = 0u; pos < code.n; ++pos) {
          if (code.p[pos] != '(') continue;
          uint32_t p = pos + 1u;
          if (p + 5u <= code.n && bytes_eq(code.p + p, "const", 5u) && p + 5u < code.n && is_ws(code.p[p + 5u])) {
            p += 5u;
            while (p < code.n && is_ws(code.p[p])) ++p;
          }
          if (p + 4u <= code.n && (bytes_eq(code.p + p, "void", 4u) || bytes_eq(code.p + p, "char", 4u))) {
            p += 4u;
            while (p < code.n && is_ws(code.p[p])) ++p;
            if (p + 2u <= code.n && code.p[p] == '*' && code.p[p + 1u] == ')') {
              p += 2u;
              while (p < code.n && is_ws(code.p[p])) ++p;
              if (p + X.n <= code.n && bytes_eq(code.p + p, X.p, X.n) &&
                  (p + X.n == code.n || !is_word(code.p[p + X.n]))) {
                uint32_t la = p + X.n;
                while (la < code.n && is_ws(code.p[la])) ++la;
                if (la >= code.n || (code.p[la] != '[' && code.p[la] != '(')) {
                  if (!add_unique_u32(a, covered, p)) { ctx.oom = true; return; }
                }
              }
            }
          }
        }
      }

      if (is_assign_lhs_x(code, X)) {
        if (!add_unique_u32(a, covered, 0u)) { ctx.oom = true; return; }
      }
      char st_sign = '+';
      Str st_lit{};
      if (match_step_stmt(code, X, st_sign, st_lit)) {
        if (!add_unique_u32(a, covered, 0u)) { ctx.oom = true; return; }
      }
      if (code.eq(ret_var_str)) {
        if (!add_unique_u32(a, covered, 7u)) { ctx.oom = true; return; }
      }
      if (covered.len != n) { ok = false; break; }
    }

    if (!ok || total == 0u || type_counts.len == 0u) continue;
    Str P = type_counts[0].t;
    uint32_t best = type_counts[0].cnt;
    for (uint32_t i = 1u; i < type_counts.len; ++i) {
      if (type_counts[i].cnt > best) { P = type_counts[i].t; best = type_counts[i].cnt; }
    }
    uint64_t size = retype_elem_size(P);
    if (size == 0ULL) continue;

    if (!returns_built) {
      returns_built = true;
      for (uint32_t li = 0u; li < live_recs.len; ++li) {
        if (starts_with_word(body[live_recs[li]].code, "return")) {
          if (!return_recs.push(a, live_recs[li])) { ctx.oom = true; return; }
        }
      }
    }
    bool ret_pointer = is_u64_type_name(sig.ret) && return_recs.len > 0u;
    if (ret_pointer) {
      for (uint32_t k = 0u; k < return_recs.len; ++k) {
        Str rc = body[return_recs[k]].code;
        if (!rc.eq(ret_var_str) && !rc.eq_c("return 0;")) { ret_pointer = false; break; }
      }
    }

    // Verify all step statements are multiples of `size`
    bool bad_step = false;
    for (uint32_t ri = 0u; ri < x_recs.len; ++ri) {
      char sgn = '+';
      Str lit{};
      if (match_step_stmt(body[x_recs[ri]].code, X, sgn, lit)) {
        uint64_t sv = 0ULL;
        if (!parse_u64_lit(lit, sv) || (sv % size) != 0ULL) { bad_step = true; break; }
      }
    }
    if (bad_step) continue;

    // Build "(P *)" prefix once
    StrBuf p_cast_b{};
    if (!p_cast_b.push_ch(a, '(') || !p_cast_b.push_str(a, P) || !p_cast_b.push_c(a, " *)")) {
      ctx.oom = true; return;
    }
    Str p_cast = p_cast_b.view();

    // Rewrite each rec in x_recs
    for (uint32_t ri = 0u; ri < x_recs.len; ++ri) {
      StyleRec& r = body[x_recs[ri]];
      if (decl_id != 0u && r.rec_id == decl_id) continue;
      if (c_count_ident(r.code, X) == 0u) continue;
      Str code = r.code;

      if (code.find_c("*(") >= 0) {
        // Rewrite derefOff
        {
          StrBuf sb{};
          bool changed = false;
          for (uint32_t pos = 0u; pos < code.n; ) {
            Str t0{}, lit{};
            uint32_t x_pos = 0u, end = 0u;
            char sign = '+';
            if (code.p[pos] == '*' && match_deref_off_at(code, pos, X, t0, x_pos, sign, lit, end)) {
              Str t = retype_elem_type(a, t0);
              if (a.oom) { ctx.oom = true; return; }
              uint64_t ts = retype_elem_size(t);
              uint64_t kv = 0ULL;
              parse_u64_lit(lit, kv);
              if (ts == 0ULL || (kv % ts) != 0ULL) {
                if (!sb.push_c(a, "*(") || !sb.push_str(a, t0) || !sb.push_c(a, " *)((char *)") ||
                    !sb.push_str(a, X) || !sb.push_ch(a, ' ') || !sb.push_ch(a, sign) ||
                    !sb.push_ch(a, ' ') || !sb.push_str(a, lit) || !sb.push_ch(a, ')')) {
                  ctx.oom = true; return;
                }
              } else {
                uint64_t idx = kv / ts;
                if (t.eq(P)) {
                  if (!sb.push_str(a, X) || !sb.push_ch(a, '[') ||
                      (sign == '-' && !sb.push_ch(a, '-')) ||
                      !sb.push_u64(a, idx) || !sb.push_ch(a, ']')) {
                    ctx.oom = true; return;
                  }
                } else {
                  if (!sb.push_c(a, "*((") || !sb.push_str(a, t0) || !sb.push_c(a, " *)") ||
                      !sb.push_str(a, X) || !sb.push_ch(a, ' ') || !sb.push_ch(a, sign) ||
                      !sb.push_ch(a, ' ') || !sb.push_u64(a, idx) || !sb.push_ch(a, ')')) {
                    ctx.oom = true; return;
                  }
                }
              }
              pos = end;
              changed = true;
              continue;
            }
            if (!sb.push_ch(a, code.p[pos])) { ctx.oom = true; return; }
            ++pos;
          }
          if (changed) code = sb.view();
        }
        // Rewrite derefBare
        {
          StrBuf sb{};
          bool changed = false;
          for (uint32_t pos = 0u; pos < code.n; ) {
            Str t0{};
            uint32_t x_pos = 0u, end = 0u;
            if (code.p[pos] == '*' && match_deref_bare_at(code, pos, X, t0, x_pos, end)) {
              Str t = retype_elem_type(a, t0);
              if (a.oom) { ctx.oom = true; return; }
              if (t.eq(P)) {
                if (!sb.push_ch(a, '*') || !sb.push_str(a, X)) { ctx.oom = true; return; }
              } else {
                if (!sb.push_c(a, "*(") || !sb.push_str(a, t0) || !sb.push_c(a, " *)") || !sb.push_str(a, X)) {
                  ctx.oom = true; return;
                }
              }
              pos = end;
              changed = true;
              continue;
            }
            if (!sb.push_ch(a, code.p[pos])) { ctx.oom = true; return; }
            ++pos;
          }
          if (changed) code = sb.view();
        }
      }

      // Rewrite step
      {
        char sgn = '+';
        Str lit{};
        if (match_step_stmt(code, X, sgn, lit)) {
          uint64_t sv = 0ULL;
          parse_u64_lit(lit, sv);
          uint64_t k = sv / size;
          StrBuf sb{};
          if (k == 1ULL) {
            if (!sb.push_ch(a, sgn) || !sb.push_ch(a, sgn) || !sb.push_str(a, X) || !sb.push_ch(a, ';')) {
              ctx.oom = true; return;
            }
          } else {
            if (!sb.push_str(a, X) || !sb.push_ch(a, ' ') || !sb.push_ch(a, sgn) ||
                !sb.push_c(a, "= ") || !sb.push_u64(a, k) || !sb.push_ch(a, ';')) {
              ctx.oom = true; return;
            }
          }
          code = sb.view();
        }
      }

      // Rewrite full assignment
      {
        Str rhs{};
        if (match_assign_full_x(code, X, rhs)) {
          if (!rhs.eq_c("0") && !(rhs.n >= p_cast.n && bytes_eq(rhs.p, p_cast.p, p_cast.n))) {
            // Strip whole (unsigned __int64) or (uintptr_t) if rest is unary
            uint32_t cl = 0u;
            if (rhs.starts_with_c("(unsigned __int64)")) cl = 18u;
            else if (rhs.starts_with_c("(uintptr_t)")) cl = 11u;
            if (cl > 0u) {
              Str after = rhs.slice(cl, rhs.n).trim_start();
              if (c_is_unary_expr(after)) rhs = after;
            }
            StrBuf nb{};
            bool un = c_is_unary_expr(rhs);
            if (!nb.push_str(a, p_cast) || (!un && !nb.push_ch(a, '(')) ||
                !nb.push_str(a, rhs) || (!un && !nb.push_ch(a, ')'))) {
              ctx.oom = true; return;
            }
            rhs = nb.view();
          }
          StrBuf ab{};
          if (!ab.push_str(a, X) || !ab.push_c(a, " = ") || !ab.push_str(a, rhs) || !ab.push_ch(a, ';')) {
            ctx.oom = true; return;
          }
          code = ab.view();
        }
      }

      if (ret_is_int && !ret_pointer && code.eq(ret_var_str)) {
        StrBuf rb{};
        if (!rb.push_c(a, "return (unsigned __int64)") || !rb.push_str(a, X) || !rb.push_ch(a, ';')) {
          ctx.oom = true; return;
        }
        code = rb.view();
      }
      r.code = code;
    }

    StrBuf p_ptr_b{};
    if (!p_ptr_b.push_str(a, P) || !p_ptr_b.push_c(a, " *")) { ctx.oom = true; return; }
    Str p_ptr = p_ptr_b.view();

    if (ret_pointer) {
      // sigRec.code.replace(/^((?:(?:static|inline|extern)\s+)*)unsigned __int64 (?=[A-Za-z_])/, `$1${P} *`)
      Str sc = sig_rec.code;
      uint32_t p = 0u;
      for (;;) {
        if ((sc.n >= p + 7u && (bytes_eq(sc.p + p, "static", 6u) || bytes_eq(sc.p + p, "inline", 6u) ||
                                bytes_eq(sc.p + p, "extern", 6u)) && is_ws(sc.p[p + 6u]))) {
          p += 6u;
          while (p < sc.n && is_ws(sc.p[p])) ++p;
          continue;
        }
        break;
      }
      if (sc.n > p + 17u && bytes_eq(sc.p + p, "unsigned __int64 ", 17u) && is_ident_start(sc.p[p + 17u])) {
        StrBuf sb{};
        if (!sb.push_str(a, sc.slice(0u, p)) || !sb.push_str(a, p_ptr) || !sb.push_str(a, sc.slice(p + 17u, sc.n))) {
          ctx.oom = true; return;
        }
        sig_rec.code = sb.view();
      }
      sig.ret = p_ptr;
    }

    if (decl_id != 0u) {
      StyleRec* drec = find_rec_by_id(body, decl_id);
      if (drec && drec->code.starts_with_c("unsigned __int64 ")) {
        StrBuf sb{};
        if (!sb.push_str(a, p_ptr) || !sb.push_str(a, drec->code.slice(17u, drec->code.n))) {
          ctx.oom = true; return;
        }
        drec->code = sb.view();
      }
    } else {
      // sigRec.code.replace(/([(,]\s*)unsigned __int64 X\b/, `$1${P} *${X}`)
      Str sc = sig_rec.code;
      for (uint32_t i = 0u; i < sc.n; ++i) {
        if (sc.p[i] != '(' && sc.p[i] != ',') continue;
        uint32_t p = i + 1u;
        while (p < sc.n && is_ws(sc.p[p])) ++p;
        if (p + 17u + X.n <= sc.n && bytes_eq(sc.p + p, "unsigned __int64 ", 17u) &&
            bytes_eq(sc.p + p + 17u, X.p, X.n) &&
            (p + 17u + X.n == sc.n || !is_word(sc.p[p + 17u + X.n]))) {
          StrBuf sb{};
          if (!sb.push_str(a, sc.slice(0u, p)) || !sb.push_str(a, p_ptr) || !sb.push_str(a, sc.slice(p + 17u, sc.n))) {
            ctx.oom = true; return;
          }
          sig_rec.code = sb.view();
          break;
        }
      }
    }

    if (!sig.params.set(a, X, p_ptr)) { ctx.oom = true; return; }

    // Recursive calls pass the same parameter slot: keep them type-correct
    int32_t param_index = sig.params.find(X);
    if (decl_id == 0u && param_index >= 0 && sig.name.n > 0u) {
      uint32_t pidx = static_cast<uint32_t>(param_index);
      StrBuf call_pat_b{};
      if (!call_pat_b.push_str(a, sig.name) || !call_pat_b.push_ch(a, '(')) { ctx.oom = true; return; }
      Str call_pat = call_pat_b.view();
      for (uint32_t li = 0u; li < live_recs.len; ++li) {
        StyleRec& r = body[live_recs[li]];
        uint32_t from = 0u;
        for (;;) {
          // find call_pat in r.code starting at from
          int32_t at = -1;
          for (uint32_t pos = from; pos + call_pat.n <= r.code.n; ++pos) {
            if (r.code.p[pos] == call_pat.p[0] && bytes_eq(r.code.p + pos, call_pat.p, call_pat.n)) {
              at = static_cast<int32_t>(pos);
              break;
            }
          }
          if (at < 0) break;
          uint32_t atu = static_cast<uint32_t>(at);
          from = atu + 1u;
          if (atu > 0u && is_word(r.code.p[atu - 1u])) continue;
          uint32_t open = atu + sig.name.n;
          int32_t close_i = match_paren(r.code, open);
          if (close_i < 0) break;
          uint32_t close = static_cast<uint32_t>(close_i);
          AVec<Str> args{};
          if (!split_top(a, r.code.slice(open + 1u, close), ',', args)) { ctx.oom = true; return; }
          if (pidx >= args.len) continue;
          Str arg = args[pidx].trim();
          if (arg.eq_c("0") || arg.eq(X) || (arg.n >= p_cast.n && bytes_eq(arg.p, p_cast.p, p_cast.n))) continue;
          StrBuf new_arg{};
          bool un = c_is_unary_expr(arg);
          if ((pidx > 0u && !new_arg.push_ch(a, ' ')) || !new_arg.push_str(a, p_cast) ||
              (!un && !new_arg.push_ch(a, '(')) || !new_arg.push_str(a, arg) ||
              (!un && !new_arg.push_ch(a, ')'))) {
            ctx.oom = true; return;
          }
          args[pidx] = new_arg.view();
          StrBuf rebuilt{};
          if (!rebuilt.push_str(a, r.code.slice(0u, open + 1u))) { ctx.oom = true; return; }
          for (uint32_t ai = 0u; ai < args.len; ++ai) {
            if (ai > 0u && !rebuilt.push_ch(a, ',')) { ctx.oom = true; return; }
            if (!rebuilt.push_str(a, args[ai])) { ctx.oom = true; return; }
          }
          if (!rebuilt.push_str(a, r.code.slice(close, r.code.n))) { ctx.oom = true; return; }
          r.code = rebuilt.view();
        }
      }
    }
  }
}

}  // namespace hex_style
