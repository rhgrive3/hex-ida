#include "ida_style_common.hpp"
#include "ida_message_send.hpp"
#include "ida_expr_ast.hpp"

namespace hex_style {

namespace {

// =====================================================================// Basic String / Type / Literal Helpers (freestanding, zero libc)
// =====================================================================
static bool is_ident_exact(Str s) {
  if (s.n == 0u || !is_ident_start(s.p[0])) return false;
  for (uint32_t i = 1u; i < s.n; ++i) {
    if (!is_word(s.p[i])) return false;
  }
  return true;
}

static bool is_v_num_ident(Str s) {
  if (s.n < 2u || s.p[0] != 'v') return false;
  for (uint32_t i = 1u; i < s.n; ++i) {
    if (!is_digit(s.p[i])) return false;
  }
  return true;
}

static bool is_literal_re(Str s) {
  Str t = s.trim();
  if (t.n == 0u) return false;
  uint32_t i = 0u;
  if (t.n >= 3u && t.p[0] == '0' && (t.p[1] == 'x' || t.p[1] == 'X')) {
    i = 2u;
    if (!is_hex(t.p[i])) return false;
    while (i < t.n && is_hex(t.p[i])) ++i;
  } else {
    if (!is_digit(t.p[0])) return false;
    while (i < t.n && is_digit(t.p[i])) ++i;
  }
  if (i < t.n && (t.p[i] == 'u' || t.p[i] == 'U')) ++i;
  uint32_t lcnt = 0u;
  while (i < t.n && (t.p[i] == 'l' || t.p[i] == 'L') && lcnt < 2u) {
    ++i;
    ++lcnt;
  }
  return i == t.n;
}

static bool parse_u64_lit_token(Str s, uint64_t& out_val) {
  Str t = s.trim();
  if (t.n == 0u) return false;
  uint32_t i = 0u;
  uint64_t val = 0ULL;
  if (t.n >= 3u && t.p[0] == '0' && (t.p[1] == 'x' || t.p[1] == 'X')) {
    i = 2u;
    if (!is_hex(t.p[i])) return false;
    while (i < t.n && is_hex(t.p[i])) {
      char c = t.p[i++];
      uint64_t d = is_digit(c) ? static_cast<uint64_t>(c - '0')
                 : (c >= 'a' && c <= 'f') ? static_cast<uint64_t>(c - 'a' + 10)
                                          : static_cast<uint64_t>(c - 'A' + 10);
      if (val > (0x1FFFFFFFFFFFFFULL >> 4)) return false; // JS Number.isSafeInteger
      val = (val << 4) | d;
    }
  } else {
    if (!is_digit(t.p[0])) return false;
    while (i < t.n && is_digit(t.p[i])) {
      uint64_t d = static_cast<uint64_t>(t.p[i++] - '0');
      if (val > (0x1FFFFFFFFFFFFFULL - d) / 10ULL) return false;
      val = val * 10ULL + d;
    }
  }
  while (i < t.n && (t.p[i] == 'u' || t.p[i] == 'U' || t.p[i] == 'l' || t.p[i] == 'L')) ++i;
  if (i != t.n) return false;
  out_val = val;
  return true;
}

static bool parse_plain_u64_dec_or_hex(Str s, uint64_t& out_val) {
  Str t = s.trim();
  if (t.n == 0u) return false;
  uint32_t i = 0u;
  uint64_t val = 0ULL;
  if (t.n >= 3u && t.p[0] == '0' && (t.p[1] == 'x' || t.p[1] == 'X')) {
    i = 2u;
    if (!is_hex(t.p[i])) return false;
    for (; i < t.n; ++i) {
      char c = t.p[i];
      if (!is_hex(c)) return false;
      uint64_t d = is_digit(c) ? static_cast<uint64_t>(c - '0')
                 : (c >= 'a' && c <= 'f') ? static_cast<uint64_t>(c - 'a' + 10)
                                          : static_cast<uint64_t>(c - 'A' + 10);
      if (val > (0x1FFFFFFFFFFFFFULL >> 4)) return false;
      val = (val << 4) | d;
    }
    out_val = val;
    return true;
  }
  for (; i < t.n; ++i) {
    if (!is_digit(t.p[i])) return false;
    uint64_t d = static_cast<uint64_t>(t.p[i] - '0');
    if (val > (0x1FFFFFFFFFFFFFULL - d) / 10ULL) return false;
    val = val * 10ULL + d;
  }
  out_val = val;
  return true;
}

static int32_t match_bracket(Str s, uint32_t open) {
  if (open >= s.n || s.p[open] != '[') return -1;
  int32_t depth = 0;
  for (uint32_t k = open; k < s.n; ++k) {
    if (s.p[k] == '[') ++depth;
    else if (s.p[k] == ']') {
      --depth;
      if (depth == 0) return static_cast<int32_t>(k);
    }
  }
  return -1;
}

static Str strip_outer_paren_once(Str s) {
  Str t = s.trim();
  if (t.n >= 2u && t.p[0] == '(' && match_paren(t, 0u) == static_cast<int32_t>(t.n - 1u)) {
    return t.slice(1u, t.n - 1u).trim();
  }
  return t;
}

static Str strip_all_outer_parens(Str s) {
  Str t = s.trim();
  while (t.n >= 2u && t.p[0] == '(' && t.p[t.n - 1u] == ')' &&
         match_paren(t, 0u) == static_cast<int32_t>(t.n - 1u)) {
    t = t.slice(1u, t.n - 1u).trim();
  }
  return t;
}

static Str norm_type(VolatileArena& a, Str type) {
  Str t = type.trim();
  if (t.n == 0u) return {nullptr, 0u};
  StrBuf collapsed{};
  bool in_ws = false;
  for (uint32_t i = 0u; i < t.n; ++i) {
    char c = t.p[i];
    if (is_ws(c)) {
      if (!in_ws) {
        if (!collapsed.push_ch(a, ' ')) return {nullptr, 0u};
        in_ws = true;
      }
    } else {
      if (!collapsed.push_ch(a, c)) return {nullptr, 0u};
      in_ws = false;
    }
  }
  Str cs = collapsed.view();
  StrBuf out{};
  for (uint32_t i = 0u; i < cs.n;) {
    if (cs.p[i] == '*' || (cs.p[i] == ' ' && i + 1u < cs.n && cs.p[i + 1u] == '*')) {
      if (cs.p[i] == ' ') ++i;
      if (!out.push_c(a, " *")) return {nullptr, 0u};
      ++i;
      if (i < cs.n && cs.p[i] == ' ') ++i;
    } else {
      if (!out.push_ch(a, cs.p[i])) return {nullptr, 0u};
      ++i;
    }
  }
  return out.view().trim();
}

static Str strip_leading_const(Str s) {
  Str t = s.trim();
  if (t.starts_with_c("const") && t.n > 5u && is_ws(t.p[5])) {
    return t.slice(5u, t.n).trim();
  }
  return t;
}

static Str deref_type(VolatileArena& a, Str pt) {
  Str n = norm_type(a, pt);
  if (n.n == 0u || n.p[n.n - 1u] != '*') return {nullptr, 0u};
  Str inner = norm_type(a, strip_leading_const(n.slice(0u, n.n - 1u)));
  return inner.n > 0u ? inner : Str{nullptr, 0u};
}

static uint32_t type_bytes_of(Str t) {
  Str s = t.trim();
  if (s.eq_c("_BYTE") || s.eq_c("char") || s.eq_c("unsigned char") || s.eq_c("signed char") ||
      s.eq_c("__int8") || s.eq_c("unsigned __int8")) return 1u;
  if (s.eq_c("_WORD") || s.eq_c("short") || s.eq_c("unsigned short") ||
      s.eq_c("__int16") || s.eq_c("unsigned __int16")) return 2u;
  if (s.eq_c("_DWORD") || s.eq_c("int") || s.eq_c("unsigned int") || s.eq_c("float") ||
      s.eq_c("__int32") || s.eq_c("unsigned __int32")) return 4u;
  if (s.eq_c("_QWORD") || s.eq_c("__int64") || s.eq_c("unsigned __int64") || s.eq_c("double")) return 8u;
  if (s.eq_c("_OWORD") || s.eq_c("__int128") || s.eq_c("unsigned __int128")) return 16u;
  return 0u;
}

static Str str_concat2(VolatileArena& a, Str s1, Str s2) {
  StrBuf sb{};
  if (!sb.push_str(a, s1) || !sb.push_str(a, s2)) return {nullptr, 0u};
  return sb.view();
}

static Str str_concat3(VolatileArena& a, Str s1, Str s2, Str s3) {
  StrBuf sb{};
  if (!sb.push_str(a, s1) || !sb.push_str(a, s2) || !sb.push_str(a, s3)) return {nullptr, 0u};
  return sb.view();
}

static bool has_cmp_eq_op(Str s) {
  for (uint32_t i = 0u; i + 1u < s.n; ++i) {
    char c0 = s.p[i];
    char c1 = s.p[i + 1u];
    if (c1 == '=' && (c0 == '<' || c0 == '>' || c0 == '!' || c0 == '=')) return true;
  }
  return false;
}

static bool is_intptr_type_name(Str s) {
  Str t = s.trim();
  return t.eq_c("uintptr_t") || t.eq_c("intptr_t");
}

static bool is_global_ident(Str s) {
  if (!s.starts_with_c("global_") || s.n <= 7u) return false;
  for (uint32_t i = 7u; i < s.n; ++i) {
    if (!is_hex(s.p[i])) return false;
  }
  return true;
}

static bool is_sub_call_expr(Str s) {
  if (!s.starts_with_c("sub_")) return false;
  uint32_t i = 4u;
  uint32_t hstart = i;
  while (i < s.n && is_hex(s.p[i])) ++i;
  if (i == hstart) return false;
  while (i < s.n && is_ws(s.p[i])) ++i;
  if (i >= s.n || s.p[i] != '(') return false;
  return match_paren(s, i) == static_cast<int32_t>(s.n - 1u);
}

static bool is_io_call_name(Str fn) {
  static const char* const kIo[] = {
    "printf", "fprintf", "sprintf", "snprintf", "puts", "putchar",
    "fputs", "fwrite", "write", "perror", "__printf_chk",
  };
  for (uint32_t i = 0u; i < sizeof(kIo) / sizeof(kIo[0]); ++i) {
    if (fn.eq_c(kIo[i])) return true;
  }
  return false;
}

static bool is_variadic_skip_fn(Str fn) {
  static const char* const kVar[] = {
    "printf", "fprintf", "sprintf", "snprintf", "vprintf", "vfprintf",
    "vsprintf", "vsnprintf", "scanf", "fscanf", "sscanf",
  };
  for (uint32_t i = 0u; i < sizeof(kVar) / sizeof(kVar[0]); ++i) {
    if (fn.eq_c(kVar[i])) return true;
  }
  return false;
}

static Str extract_call_callee(Str call_str) {
  if (call_str.n == 0u || !is_ident_start(call_str.p[0])) return {nullptr, 0u};
  uint32_t i = 1u;
  while (i < call_str.n && is_word(call_str.p[i])) ++i;
  uint32_t name_end = i;
  while (i < call_str.n && is_ws(call_str.p[i])) ++i;
  if (i < call_str.n && call_str.p[i] == '(') return call_str.slice(0u, name_end);
  return {nullptr, 0u};
}

static bool starts_with_kw(Str code, const char* kw) {
  uint32_t k = 0u;
  while (kw[k]) ++k;
  if (code.n < k || !bytes_eq(code.p, kw, k)) return false;
  return code.n == k || !is_word(code.p[k]);
}

static bool is_simple_stmt_post(const StyleRec& r) {
  if (r.blank() || r.is_decl()) return false;
  Str c = r.code;
  if (c.n == 0u || c.p[c.n - 1u] != ';') return false;
  if (c.find_char(';') != static_cast<int32_t>(c.n - 1u)) return false;
  if (c.find_char('{') >= 0 || c.find_char('}') >= 0) return false;
  if (is_label_code(c) || is_braceless_head(c)) return false;
  if (starts_with_kw(c, "goto") || starts_with_kw(c, "break") ||
      starts_with_kw(c, "continue") || starts_with_kw(c, "case") ||
      starts_with_kw(c, "default")) return false;
  return true;
}

static Str writes_of_rec(const StyleRec& r) {
  AssignPair a = c_parse_assign(r.code);
  if (a.valid) return a.lhs;
  CompoundPair c = parse_compound(r.code);
  if (c.valid) return c.lhs;
  return {nullptr, 0u};
}

static bool has_mem_write(Str code) {
  bool target = false;
  if (code.n > 0u && code.p[0] == '*') {
    target = true;
  } else if (code.n > 0u && is_ident_start(code.p[0])) {
    uint32_t i = 1u;
    while (i < code.n && is_word(code.p[i])) ++i;
    while (i < code.n && is_ws(code.p[i])) ++i;
    if (i < code.n && code.p[i] == '[') target = true;
  }
  if (!target && (code.find_c("->") >= 0 || code.find_char('.') >= 0)) target = true;
  if (!target) return false;
  for (uint32_t i = 0u; i < code.n; ++i) {
    if (code.p[i] == '=') {
      bool prev_rel = (i > 0u && (code.p[i - 1u] == '<' || code.p[i - 1u] == '>' ||
                                  code.p[i - 1u] == '!' || code.p[i - 1u] == '='));
      bool next_eq = (i + 1u < code.n && code.p[i + 1u] == '=');
      if (!prev_rel && !next_eq) return true;
    }
  }
  return false;
}

static bool is_stack_buf_store_only(Str code) {
  int32_t eq = code.find_char('=');
  Str lhs = (eq >= 0 ? code.slice(0u, static_cast<uint32_t>(eq)) : code).trim();
  if (lhs.find_c("global_") >= 0) {
    int32_t pos = lhs.find_c("global_");
    while (pos >= 0) {
      if (pos == 0 || !is_word(lhs.p[pos - 1])) return false;
      pos = lhs.find_c("global_", static_cast<uint32_t>(pos + 1));
    }
  }
  auto is_stack_base = [](Str s) -> bool {
    if (s.starts_with_c("stack_buf") && (s.n == 9u || !is_word(s.p[9u]))) return true;
    if (s.starts_with_c("local_sp_")) return true;
    if (s.n > 1u && s.p[0] == '&') {
      uint32_t k = 1u;
      while (k < s.n && is_ws(s.p[k])) ++k;
      if (k < s.n && (is_alpha(s.p[k]) || s.p[k] == '_')) return true;
    }
    return false;
  };
  if (lhs.starts_with_c("stack_buf") || lhs.starts_with_c("local_sp_")) {
    uint32_t i = 0u;
    while (i < lhs.n && is_word(lhs.p[i])) ++i;
    while (i < lhs.n && is_ws(lhs.p[i])) ++i;
    if (i < lhs.n && (lhs.p[i] == '[' || lhs.p[i] == '.')) return true;
  } else if (lhs.n > 0u && (is_alpha(lhs.p[0]) || lhs.p[0] == '_')) {
    uint32_t i = 0u;
    while (i < lhs.n && is_word(lhs.p[i])) ++i;
    while (i < lhs.n && is_ws(lhs.p[i])) ++i;
    if (i < lhs.n && lhs.p[i] == '.' && lhs.find_c("->") < 0) return true;
  }
  if (lhs.n > 1u && lhs.p[0] == '*') {
    uint32_t i = 1u;
    if (i < lhs.n && lhs.p[i] == '(') {
      int32_t cl = match_paren(lhs, i);
      if (cl > 0) {
        Str cast_inner = lhs.slice(i + 1u, static_cast<uint32_t>(cl));
        if (cast_inner.find_char(';') < 0) {
          uint32_t j = static_cast<uint32_t>(cl) + 1u;
          while (j < lhs.n && is_ws(lhs.p[j])) ++j;
          if (j < lhs.n && lhs.p[j] == '(') {
            ++j;
            while (j < lhs.n && is_ws(lhs.p[j])) ++j;
          }
          if (is_stack_base(lhs.slice(j, lhs.n))) return true;
        }
      }
      uint32_t j = 2u;
      while (j < lhs.n && is_ws(lhs.p[j])) ++j;
      if (is_stack_base(lhs.slice(j, lhs.n))) return true;
    } else {
      while (i < lhs.n && is_ws(lhs.p[i])) ++i;
      if (is_stack_base(lhs.slice(i, lhs.n))) return true;
    }
  }
  return false;
}

static bool is_global_only_read(Str e) {
  if (e.has_word(str_c("stack_buf"))) return false;
  for (uint32_t i = 0u; i < e.n; ++i) {
    if (e.p[i] == '&') {
      uint32_t j = i + 1u;
      while (j < e.n && is_ws(e.p[j])) ++j;
      if (e.slice(j, e.n).starts_with_c("global_")) {
        uint32_t k = j + 7u;
        uint32_t h0 = k;
        while (k < e.n && is_hex(e.p[k])) ++k;
        if (k > h0 && (k == e.n || !is_word(e.p[k]))) return true;
      }
    }
  }
  return false;
}

static bool mem_write_conflicts(Str rhs, Str stmt_code) {
  bool pure = c_is_pure_expr(stmt_code);
  if (!has_mem_write(stmt_code) && pure) return false;
  if (pure && is_global_only_read(rhs) && is_stack_buf_store_only(stmt_code)) return false;
  return true;
}

static bool append_lits_from(StyleCtx& ctx, StyleRec& dst, const StyleRec& src) {
  return ctx.append_rec_lits_from(dst, src, true);
}

static bool is_if_or_switch_open(Str code, Str& out_kw, Str& out_cond) {
  uint32_t p = 0u;
  if (code.starts_with_c("if") && code.n > 2u && (is_ws(code.p[2]) || code.p[2] == '(')) {
    out_kw = code.slice(0u, 2u);
    p = 2u;
  } else if (code.starts_with_c("switch") && code.n > 6u && (is_ws(code.p[6]) || code.p[6] == '(')) {
    out_kw = code.slice(0u, 6u);
    p = 6u;
  } else {
    return false;
  }
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  if (code.n == 0u || code.p[code.n - 1u] != '{') return false;
  int32_t cl = static_cast<int32_t>(code.n) - 2;
  while (cl > static_cast<int32_t>(p) && is_ws(code.p[cl])) --cl;
  if (cl <= static_cast<int32_t>(p) || code.p[cl] != ')') return false;
  out_cond = code.slice(p + 1u, static_cast<uint32_t>(cl));
  return true;
}

static bool is_close_while_stmt(Str code) {
  if (code.n < 9u || code.p[0] != '}' || code.p[code.n - 1u] != ';') return false;
  uint32_t p = 1u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (!code.slice(p, code.n).starts_with_c("while")) return false;
  p += 5u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  return code.n >= 2u && code.p[code.n - 2u] == ')';
}

static bool match_return_expr(Str code, Str& out_expr) {
  if (!code.starts_with_c("return") || code.n < 8u || !is_ws(code.p[6]) || code.p[code.n - 1u] != ';') {
    return false;
  }
  uint32_t p = 6u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n - 1u) return false;
  out_expr = code.slice(p, code.n - 1u);
  return true;
}

static bool is_integer_valued(VolatileArena& a, Str e, const StrMap& types) {
  Str t = e.trim();
  if (t.n == 0u) return false;
  if (is_literal_re(t)) return true;
  if (is_ident_exact(t)) {
    Str ty = types.get(t);
    return ty.n > 0u && c_int_info(ty) != 0u;
  }
  if (t.p[0] == '(') {
    int32_t cl = t.find_char(')', 1u);
    if (cl > 1) {
      Str inside = t.slice(1u, static_cast<uint32_t>(cl));
      if (inside.find_char('(') < 0 && c_int_info(inside) != 0u && !is_intptr_type_name(inside)) {
        return true;
      }
    }
  }
  if (t.p[0] == '*') {
    uint32_t p = 1u;
    while (p < t.n && is_ws(t.p[p])) ++p;
    if (p < t.n && t.p[p] == '(') {
      int32_t cl = match_paren(t, p);
      if (cl > static_cast<int32_t>(p) + 1) {
        Str inside = t.slice(p + 1u, static_cast<uint32_t>(cl)).trim();
        if (inside.n > 1u && inside.p[inside.n - 1u] == '*') {
          Str base = inside.slice(0u, inside.n - 1u).trim();
          if (base.eq_c("_BYTE") || base.eq_c("_WORD") || base.eq_c("_DWORD") ||
              base.eq_c("_QWORD") || base.eq_c("_OWORD") ||
              base.eq_c("int8") || base.eq_c("int16") || base.eq_c("int32") || base.eq_c("int64") || base.eq_c("int128") ||
              base.eq_c("uint8") || base.eq_c("uint16") || base.eq_c("uint32") || base.eq_c("uint64") || base.eq_c("uint128") ||
              base.eq_c("int8_t") || base.eq_c("int16_t") || base.eq_c("int32_t") || base.eq_c("int64_t") || base.eq_c("int128_t") ||
              base.eq_c("uint8_t") || base.eq_c("uint16_t") || base.eq_c("uint32_t") || base.eq_c("uint64_t") || base.eq_c("uint128_t")) {
            return true;
          }
        }
      }
    }
  }
  if (t.p[0] == '(' && match_paren(t, 0u) == static_cast<int32_t>(t.n - 1u)) {
    // Strip simple type-cast groups `(T)` then check for `&ident` or `ident(`
    StrBuf sb{};
    for (uint32_t i = 0u; i < t.n;) {
      if (t.p[i] == '(') {
        int32_t cl = t.find_char(')', i + 1u);
        if (cl > static_cast<int32_t>(i)) {
          Str inner = t.slice(i + 1u, static_cast<uint32_t>(cl));
          if (inner.find_char('(') < 0 && c_is_type_name(inner)) {
            i = static_cast<uint32_t>(cl) + 1u;
            continue;
          }
        }
      }
      if (!sb.push_ch(a, t.p[i++])) return false;
    }
    Str s = sb.view();
    for (uint32_t i = 0u; i < s.n; ++i) {
      if (s.p[i] == '&') {
        uint32_t j = i + 1u;
        while (j < s.n && is_ws(s.p[j])) ++j;
        if (j < s.n && is_ident_start(s.p[j])) return false;
      } else if (is_ident_start(s.p[i]) && (i == 0u || !is_word(s.p[i - 1u]))) {
        uint32_t j = i + 1u;
        while (j < s.n && is_word(s.p[j])) ++j;
        uint32_t k = j;
        while (k < s.n && is_ws(s.p[k])) ++k;
        if (k < s.n && s.p[k] == '(') return false;
        i = j - 1u;
      }
    }
    return true;
  }
  // ^v[a-z]+q?_[us]\d+\(
  if (t.n >= 6u && t.p[0] == 'v') {
    uint32_t i = 1u;
    while (i < t.n && t.p[i] >= 'a' && t.p[i] <= 'z') ++i;
    if (i > 1u && i + 3u < t.n && t.p[i] == '_' && (t.p[i + 1u] == 'u' || t.p[i + 1u] == 's') && is_digit(t.p[i + 2u])) {
      uint32_t j = i + 2u;
      while (j < t.n && is_digit(t.p[j])) ++j;
      if (j < t.n && t.p[j] == '(') return true;
    }
  }
  return false;
}

// Match (?:(?:const|unsigned|signed)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+__int\d+|\s+int|\s+short|\s+char)?
static bool match_w7_type_prefix(Str s, uint32_t pos, uint32_t& out_end) {
  uint32_t p = pos;
  for (;;) {
    uint32_t save = p;
    const char* qws[3] = {"const", "unsigned", "signed"};
    bool got = false;
    for (uint32_t qi = 0u; qi < 3u; ++qi) {
      Str rem = s.slice(p, s.n);
      uint32_t ql = 0u;
      while (qws[qi][ql]) ++ql;
      if (rem.n > ql && bytes_eq(rem.p, qws[qi], ql) && is_ws(rem.p[ql])) {
        p += ql;
        while (p < s.n && is_ws(s.p[p])) ++p;
        got = true;
        break;
      }
    }
    if (!got) { p = save; break; }
  }
  if (p >= s.n || !is_ident_start(s.p[p])) return false;
  while (p < s.n && is_word(s.p[p])) ++p;
  // Optional (?:\s+__int\d+|\s+int|\s+short|\s+char)
  uint32_t save = p;
  if (p < s.n && is_ws(s.p[p])) {
    while (p < s.n && is_ws(s.p[p])) ++p;
    Str rem = s.slice(p, s.n);
    if (rem.starts_with_c("__int")) {
      uint32_t k = p + 5u;
      if (k < s.n && is_digit(s.p[k])) {
        while (k < s.n && is_digit(s.p[k])) ++k;
        if (k == s.n || !is_word(s.p[k])) { out_end = k; return true; }
      }
    } else if (rem.starts_with_c("int") && (p + 3u == s.n || !is_word(s.p[p + 3u]))) {
      out_end = p + 3u; return true;
    } else if (rem.starts_with_c("short") && (p + 5u == s.n || !is_word(s.p[p + 5u]))) {
      out_end = p + 5u; return true;
    } else if (rem.starts_with_c("char") && (p + 4u == s.n || !is_word(s.p[p + 4u]))) {
      out_end = p + 4u; return true;
    }
  }
  out_end = save;
  return true;
}

// Match array decl: ^((?:(?:const|unsigned|signed)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:int|long|char|short|__int\d+))*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[[^\]]+\]
static bool match_array_decl_line(Str code, Str& out_type, Str& out_name) {
  int32_t lb = code.find_char('[');
  if (lb <= 0) return false;
  int32_t rb = code.find_char(']', static_cast<uint32_t>(lb) + 1u);
  if (rb <= lb + 1) return false;
  Str head = code.slice(0u, static_cast<uint32_t>(lb)).trim_end();
  int32_t ns = static_cast<int32_t>(head.n);
  while (ns > 0 && is_word(head.p[ns - 1])) --ns;
  if (ns <= 0 || ns >= static_cast<int32_t>(head.n) || !is_ident_start(head.p[ns])) return false;
  if (!is_ws(head.p[ns - 1])) return false;
  Str ty = head.slice(0u, static_cast<uint32_t>(ns)).trim_end();
  if (ty.n == 0u || !c_is_type_name(ty)) return false;
  out_type = ty;
  out_name = head.slice(static_cast<uint32_t>(ns), head.n);
  return true;
}

// Match store LHS = RHS; (L4347)
static bool match_store_stmt(Str code, Str& out_lhs, Str& out_rhs) {
  if (code.n < 5u || code.p[code.n - 1u] != ';') return false;
  // Find first top-level `=` (not `==`, `!=`, `<=`, `>=`)
  int32_t eq = -1;
  int32_t dp = 0, db = 0;
  for (uint32_t i = 0u; i + 1u < code.n; ++i) {
    char c = code.p[i];
    if (c == '(') ++dp;
    else if (c == ')') --dp;
    else if (c == '[') ++db;
    else if (c == ']') --db;
    else if (c == '=' && dp == 0 && db == 0) {
      bool prev_rel = (i > 0u && (code.p[i - 1u] == '<' || code.p[i - 1u] == '>' ||
                                  code.p[i - 1u] == '!' || code.p[i - 1u] == '='));
      bool next_eq = (i + 1u < code.n && code.p[i + 1u] == '=');
      if (!prev_rel && !next_eq) { eq = static_cast<int32_t>(i); break; }
    }
  }
  if (eq <= 0) return false;
  Str lhs = code.slice(0u, static_cast<uint32_t>(eq)).trim();
  Str rhs = code.slice(static_cast<uint32_t>(eq) + 1u, code.n - 1u).trim();
  if (lhs.n == 0u || rhs.n == 0u || has_cmp_eq_op(lhs)) return false;
  // Validate LHS shape: *(...)... | *id... | id[...] | id->f | id.f
  bool ok_lhs = false;
  if (lhs.p[0] == '*') {
    ok_lhs = true;
  } else if (is_ident_start(lhs.p[0])) {
    uint32_t i = 1u;
    while (i < lhs.n && is_word(lhs.p[i])) ++i;
    uint32_t after_id = i;
    while (i < lhs.n && is_ws(lhs.p[i])) ++i;
    if (i < lhs.n && lhs.p[i] == '[' && lhs.p[lhs.n - 1u] == ']') {
      ok_lhs = true;
    } else if (after_id + 2u < lhs.n && lhs.p[after_id] == '-' && lhs.p[after_id + 1u] == '>') {
      ok_lhs = is_ident_exact(lhs.slice(after_id + 2u, lhs.n));
    } else if (after_id + 1u < lhs.n && lhs.p[after_id] == '.') {
      ok_lhs = is_ident_exact(lhs.slice(after_id + 1u, lhs.n));
    }
  }
  if (!ok_lhs) return false;
  out_lhs = lhs;
  out_rhs = rhs;
  return true;
}

// =====================================================================// Struct Field Map & Post-Tidy Expression Type Inference
// =====================================================================
struct StructFieldsEntry {
  Str    name;
  StrMap fields;
};

struct PostEnv {
  VolatileArena&           a;
  const StrMap&            post_types;
  const StrMap&            post_array_types;
  const AVec<StructFieldsEntry>& struct_fields;
  Str                      sig_name;
  Str                      sig_ret;

  Str lookup_struct_field(Str sname, Str fname) const {
    for (uint32_t i = 0u; i < struct_fields.len; ++i) {
      if (struct_fields[i].name.eq(sname)) return struct_fields[i].fields.get(fname);
    }
    return {nullptr, 0u};
  }
};

static void parse_struct_fields_from_inputs(VolatileArena& a, const AVec<StyleRec>& all_input_recs,
                                            AVec<StructFieldsEntry>& out) {
  int32_t cur_idx = -1;
  for (uint32_t i = 0u; i < all_input_recs.len; ++i) {
    Str raw = all_input_recs[i].code;
    if (cur_idx < 0 && (raw.n == 0u || raw.find_c("struct ") < 0)) continue;
    Str t = raw.trim();
    if (t.starts_with_c("struct") && t.n > 7u && is_ws(t.p[6])) {
      uint32_t p = 6u;
      while (p < t.n && is_ws(t.p[p])) ++p;
      if (p < t.n && is_ident_start(t.p[p])) {
        uint32_t ns = p;
        while (p < t.n && is_word(t.p[p])) ++p;
        Str sname = t.slice(ns, p);
        while (p < t.n && is_ws(t.p[p])) ++p;
        if (p < t.n && t.p[p] == '{') {
          StructFieldsEntry entry{};
          entry.name = sname;
          int32_t existing = -1;
          for (uint32_t k = 0u; k < out.len; ++k) {
            if (out[k].name.eq(sname)) { existing = static_cast<int32_t>(k); break; }
          }
          if (existing >= 0) {
            out[static_cast<uint32_t>(existing)].fields.clear();
            cur_idx = existing;
          } else {
            if (!out.push(a, entry)) return;
            cur_idx = static_cast<int32_t>(out.len - 1u);
          }
          Str inline_body = t.slice(p + 1u, t.n);
          int32_t end_brace = inline_body.find_char('}');
          Str body_part = end_brace >= 0 ? inline_body.slice(0u, static_cast<uint32_t>(end_brace)) : inline_body;
          uint32_t start = 0u;
          for (uint32_t k = 0u; k <= body_part.n; ++k) {
            if (k == body_part.n || body_part.p[k] == ';') {
              Str part = body_part.slice(start, k).trim();
              if (part.n > 0u) {
                Str with_semi = str_concat2(a, part, str_c(";"));
                ParsedDecl fd = parse_decl(with_semi);
                if (fd.valid) out[static_cast<uint32_t>(cur_idx)].fields.set(a, fd.name, fd.type);
              }
              start = k + 1u;
            }
          }
          if (end_brace >= 0) cur_idx = -1;
          continue;
        }
      }
    }
    if (cur_idx >= 0) {
      if (t.find_char('}') >= 0) { cur_idx = -1; continue; }
      ParsedDecl fd = parse_decl(t);
      if (fd.valid) out[static_cast<uint32_t>(cur_idx)].fields.set(a, fd.name, fd.type);
    }
  }
}

static Str scale_byte_term(VolatileArena& a, Str term, uint32_t sz) {
  Str t = term.trim();
  if (t.n == 0u || sz == 0u) return {nullptr, 0u};
  // 1. Constant literal
  uint64_t val = 0ULL;
  if (parse_u64_lit_token(t, val)) {
    if (val % sz != 0ULL) return {nullptr, 0u};
    StrBuf sb{};
    if (!sb.push_u64(a, val / sz)) return {nullptr, 0u};
    return sb.view();
  }
  // 2. `E * C` (rhs is const)
  int32_t last_star = -1;
  for (int32_t k = static_cast<int32_t>(t.n) - 1; k >= 0; --k) {
    if (t.p[k] == '*') { last_star = k; break; }
  }
  if (last_star > 0) {
    Str lhs = t.slice(0u, static_cast<uint32_t>(last_star)).trim();
    Str rhs = t.slice(static_cast<uint32_t>(last_star) + 1u, t.n).trim();
    uint64_t c = 0ULL;
    if (lhs.n > 0u && c_is_unary_expr(lhs) && parse_u64_lit_token(rhs, c) && c > 0ULL && (c % sz) == 0ULL) {
      uint64_t q = c / sz;
      if (q == 1ULL) return lhs;
      StrBuf sb{};
      if (!sb.push_str(a, lhs) || !sb.push_c(a, " * ") || !sb.push_u64(a, q)) return {nullptr, 0u};
      return sb.view();
    }
  }
  // 3. `C * E` (lhs is const)
  int32_t first_star = t.find_char('*');
  if (first_star > 0) {
    Str lhs = t.slice(0u, static_cast<uint32_t>(first_star)).trim();
    Str rhs = t.slice(static_cast<uint32_t>(first_star) + 1u, t.n).trim();
    uint64_t c = 0ULL;
    if (rhs.n > 0u && c_is_unary_expr(rhs) && parse_u64_lit_token(lhs, c) && c > 0ULL && (c % sz) == 0ULL) {
      uint64_t q = c / sz;
      if (q == 1ULL) return rhs;
      StrBuf sb{};
      if (!sb.push_u64(a, q) || !sb.push_c(a, " * ") || !sb.push_str(a, rhs)) return {nullptr, 0u};
      return sb.view();
    }
  }
  // 4. `(expr << k)` or `expr << k`
  Str unwrapped_sh = strip_outer_paren_once(t);
  int32_t sh_idx = -1;
  for (int32_t k = static_cast<int32_t>(unwrapped_sh.n) - 2; k >= 1; --k) {
    if (unwrapped_sh.p[k] == '<' && unwrapped_sh.p[k + 1] == '<') { sh_idx = k; break; }
  }
  if (sh_idx > 0) {
    Str sh_right = unwrapped_sh.slice(static_cast<uint32_t>(sh_idx) + 2u, unwrapped_sh.n).trim();
    if (sh_right.n > 0u) {
      bool all_d = true;
      uint64_t sh = 0ULL;
      for (uint32_t k = 0u; k < sh_right.n; ++k) {
        if (!is_digit(sh_right.p[k])) { all_d = false; break; }
        if (sh < 100ULL) sh = sh * 10ULL + static_cast<uint64_t>(sh_right.p[k] - '0');
      }
      if (all_d && sh <= 6ULL) {
        Str sh_left = unwrapped_sh.slice(0u, static_cast<uint32_t>(sh_idx)).trim();
        int32_t bal = 0;
        bool bal_ok = true;
        for (uint32_t k = 0u; k < sh_left.n; ++k) {
          if (sh_left.p[k] == '(') ++bal;
          else if (sh_left.p[k] == ')' && --bal < 0) { bal_ok = false; break; }
        }
        uint32_t pow2 = 1u << static_cast<uint32_t>(sh);
        if (bal_ok && bal == 0 && (pow2 % sz) == 0u) {
          uint32_t q = pow2 / sz;
          if (q == 1u) return sh_left;
          if ((q & (q - 1u)) == 0u) {
            uint32_t log2q = 0u;
            while (q > 1u) { q >>= 1; ++log2q; }
            if (log2q > 0u) {
              StrBuf sb{};
              if (!sb.push_ch(a, '(') || !sb.push_str(a, sh_left) || !sb.push_c(a, " << ") ||
                  !sb.push_u64(a, log2q) || !sb.push_ch(a, ')')) return {nullptr, 0u};
              return sb.view();
            }
          }
        }
      }
    }
  }
  return {nullptr, 0u};
}

static Str simplify_addr_deref_casts(VolatileArena& a, Str code,
                                     const StrMap& post_types, const StrMap& post_array_types) {
  if (code.find_c("(unsigned __int64)") < 0 || code.find_c("*(") < 0) return code;
  Str s = code;
  for (uint32_t guard = 0u; guard < 8u; ++guard) {
    bool replaced = false;
    for (uint32_t pos = 0u; pos + 2u < s.n; ++pos) {
      if (s.p[pos] != '*' || s.p[pos + 1u] != '(') continue;
      if (pos > 0u && (is_word(s.p[pos - 1u]) || s.p[pos - 1u] == '&')) continue;
      uint32_t p = pos + 2u;
      while (p < s.n && is_ws(s.p[p])) ++p;
      uint32_t ty_s = p;
      uint32_t ty_e = 0u;
      if (!match_w7_type_prefix(s, p, ty_e)) continue;
      Str raw_t = s.slice(ty_s, ty_e);
      p = ty_e;
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p >= s.n || s.p[p] != '*') continue;
      ++p;
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p >= s.n || s.p[p] != ')') continue;
      ++p;
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p >= s.n || s.p[p] != '(') continue;
      uint32_t expr_open = p;
      int32_t expr_close = match_paren(s, expr_open);
      if (expr_close < 0) continue;
      ++p;
      while (p < s.n && is_ws(s.p[p])) ++p;
      bool had_inner_paren = false;
      if (p < s.n && s.p[p] == '(' && !s.slice(p, s.n).starts_with_c("(unsigned __int64)")) {
        had_inner_paren = true;
        ++p;
        while (p < s.n && is_ws(s.p[p])) ++p;
      }
      if (!s.slice(p, s.n).starts_with_c("(unsigned __int64)")) continue;
      p += 18u;
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p >= static_cast<uint32_t>(expr_close)) continue;

      Str nt = norm_type(a, raw_t);
      uint32_t sz = type_bytes_of(nt);
      if (sz == 0u) sz = type_bytes_of(raw_t.trim());
      if (sz == 0u) continue;

      Str inner = s.slice(p, static_cast<uint32_t>(expr_close)).trim();
      AVec<Str> terms{};
      if (had_inner_paren) {
        int32_t d = 1;
        int32_t inner_end = -1;
        for (uint32_t k = 0u; k < inner.n; ++k) {
          if (inner.p[k] == '(') ++d;
          else if (inner.p[k] == ')') {
            --d;
            if (d == 0) { inner_end = static_cast<int32_t>(k); break; }
          }
        }
        if (inner_end < 0) continue;
        Str left_part = inner.slice(0u, static_cast<uint32_t>(inner_end)).trim();
        Str right_part = inner.slice(static_cast<uint32_t>(inner_end) + 1u, inner.n).trim();
        if (right_part.n == 0u || right_part.p[0] != '+') continue;
        AVec<Str> lterms{};
        AVec<Str> rterms{};
        if (!split_top(a, left_part, '+', lterms)) return s;
        if (!split_top(a, right_part.slice(1u, right_part.n).trim(), '+', rterms)) return s;
        for (uint32_t k = 0u; k < lterms.len; ++k) if (!terms.push(a, lterms[k])) return s;
        for (uint32_t k = 0u; k < rterms.len; ++k) if (!terms.push(a, rterms[k])) return s;
      } else {
        if (!split_top(a, inner, '+', terms)) return s;
      }
      if (terms.len < 2u || terms.len > 4u) continue;

      Str raw_base = terms[0].trim();
      uint64_t base_const_off = 0ULL;
      if (raw_base.n >= 2u && raw_base.p[0] == '(' &&
          match_paren(raw_base, 0u) == static_cast<int32_t>(raw_base.n - 1u)) {
        Str bp = raw_base.slice(1u, raw_base.n - 1u).trim();
        int32_t pl = bp.find_char('+');
        if (pl > 0) {
          Str b_id = bp.slice(0u, static_cast<uint32_t>(pl)).trim();
          Str b_num = bp.slice(static_cast<uint32_t>(pl) + 1u, bp.n).trim();
          uint64_t off_v = 0ULL;
          if (is_ident_exact(b_id) && b_num.n > 0u) {
            bool all_d = true;
            for (uint32_t k = 0u; k < b_num.n; ++k) if (!is_digit(b_num.p[k])) { all_d = false; break; }
            if (all_d && parse_plain_u64_dec_or_hex(b_num, off_v)) {
              raw_base = b_id;
              base_const_off = off_v;
            }
          }
        }
      }
      // Remove all whitespace from raw_base
      StrBuf base_sb{};
      for (uint32_t k = 0u; k < raw_base.n; ++k) {
        if (!is_ws(raw_base.p[k]) && !base_sb.push_ch(a, raw_base.p[k])) return s;
      }
      Str base = base_sb.view();
      bool is_global = (base.n > 8u && base.p[0] == '&' && is_global_ident(base.slice(1u, base.n)));
      bool is_id = is_ident_exact(base);
      if (!is_global && !is_id) continue;

      Str arr_t = is_id ? post_array_types.get(base) : Str{nullptr, 0u};
      Str ptr_t = (is_id && arr_t.n == 0u) ? post_types.get(base) : Str{nullptr, 0u};
      bool is_ptr = (ptr_t.n > 0u && ptr_t.find_char('*') >= 0);
      if (!is_global && arr_t.n == 0u && !is_ptr) continue;

      Str elem_t = arr_t.n > 0u ? arr_t : (is_ptr ? deref_type(a, ptr_t) : Str{nullptr, 0u});
      uint32_t base_sz = 0u;
      if (elem_t.n > 0u) {
        base_sz = type_bytes_of(norm_type(a, elem_t));
        if (base_sz == 0u) base_sz = type_bytes_of(elem_t);
      }

      AVec<Str> scaled{};
      if (base_const_off != 0ULL) {
        if (base_sz == 0u || ((base_const_off * base_sz) % sz) != 0ULL) continue;
        StrBuf ob{};
        if (!ob.push_u64(a, (base_const_off * base_sz) / sz) || !scaled.push(a, ob.view())) return s;
      }
      bool ok = true;
      for (uint32_t ti = 1u; ti < terms.len; ++ti) {
        Str sc = scale_byte_term(a, terms[ti], sz);
        if (sc.n == 0u) { ok = false; break; }
        if (!sc.eq_c("0")) {
          if (!scaled.push(a, sc)) return s;
        }
      }
      if (!ok) continue;

      StrBuf idx_sb{};
      if (scaled.len == 0u) {
        if (!idx_sb.push_ch(a, '0')) return s;
      } else {
        for (uint32_t k = 0u; k < scaled.len; ++k) {
          if (k > 0u && !idx_sb.push_c(a, " + ")) return s;
          if (!idx_sb.push_str(a, scaled[k])) return s;
        }
      }
      Str idx_expr = idx_sb.view();

      StrBuf rep{};
      if (elem_t.n > 0u && c_same_type(elem_t, nt)) {
        if (!rep.push_str(a, base) || !rep.push_ch(a, '[') || !rep.push_str(a, idx_expr) || !rep.push_ch(a, ']')) {
          return s;
        }
      } else {
        if (!rep.push_c(a, "((") || !rep.push_str(a, raw_t.trim()) || !rep.push_c(a, " *)") ||
            !rep.push_str(a, base) || !rep.push_c(a, ")[") || !rep.push_str(a, idx_expr) || !rep.push_ch(a, ']')) {
          return s;
        }
      }
      StrBuf ns{};
      if (!ns.push_str(a, s.slice(0u, pos)) || !ns.push_str(a, rep.view()) ||
          !ns.push_str(a, s.slice(static_cast<uint32_t>(expr_close) + 1u, s.n))) {
        return s;
      }
      s = ns.view();
      replaced = true;
      break;
    }
    if (!replaced) break;
  }
  return s;
}

static Str infer_post_expr_type(const PostEnv& env, Str expr, uint32_t rec_depth = 0u) {
  if (rec_depth > 96u) return {nullptr, 0u};
  VolatileArena& a = env.a;
  Str s = strip_all_outer_parens(expr);
  if (s.n == 0u) return {nullptr, 0u};

  // Leading C cast `(T)unary`
  if (s.p[0] == '(') {
    int32_t close = match_paren(s, 0u);
    if (close > 1 && static_cast<uint32_t>(close) < s.n - 1u) {
      Str cast_t = s.slice(1u, static_cast<uint32_t>(close)).trim();
      Str rest = s.slice(static_cast<uint32_t>(close) + 1u, s.n).trim();
      if ((c_is_type_name(cast_t) || (cast_t.n > 0u && cast_t.p[cast_t.n - 1u] == '*')) && c_is_unary_expr(rest)) {
        return norm_type(a, cast_t);
      }
    }
  }
  // Deref cast `*(T *)unary`
  if (s.p[0] == '*') {
    uint32_t p = 1u;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p < s.n && s.p[p] == '(') {
      int32_t close = s.find_char(')', p + 1u);
      if (close > static_cast<int32_t>(p) + 1) {
        Str inside = s.slice(p + 1u, static_cast<uint32_t>(close));
        if (inside.find_char('(') < 0 && inside.n > 1u && inside.p[inside.n - 1u] == '*') {
          Str rest = s.slice(static_cast<uint32_t>(close) + 1u, s.n).trim();
          if (c_is_unary_expr(rest)) {
            Str base_t = inside.slice(0u, inside.n - 1u).trim();
            if (c_is_type_name(base_t) || (base_t.n > 0u && base_t.p[base_t.n - 1u] == '*')) {
              return norm_type(a, base_t);
            }
          }
        }
      }
    }
  }
  // Identifier
  if (is_ident_exact(s)) {
    Str pt = env.post_types.get(s);
    if (pt.n > 0u) return norm_type(a, pt);
    Str at = env.post_array_types.get(s);
    if (at.n > 0u) return norm_type(a, str_concat2(a, at, str_c(" *")));
    return {nullptr, 0u};
  }
  // Integer literal
  {
    uint32_t i = 0u;
    bool neg = false;
    if (s.p[0] == '-') { neg = true; i = 1u; }
    if (i < s.n) {
      uint32_t num_s = i;
      bool ok_num = false;
      bool is_hex_lit = false;
      if (s.n - i >= 3u && s.p[i] == '0' && (s.p[i + 1u] == 'x' || s.p[i + 1u] == 'X')) {
        is_hex_lit = true;
        i += 2u;
        uint32_t hs = i;
        while (i < s.n && is_hex(s.p[i])) ++i;
        ok_num = (i > hs);
      } else if (is_digit(s.p[i])) {
        while (i < s.n && is_digit(s.p[i])) ++i;
        ok_num = true;
      }
      if (ok_num) {
        uint32_t num_e = i;
        bool is_u = false, is_l = false;
        while (i < s.n && (s.p[i] == 'u' || s.p[i] == 'U' || s.p[i] == 'l' || s.p[i] == 'L')) {
          if (s.p[i] == 'u' || s.p[i] == 'U') is_u = true;
          if (s.p[i] == 'l' || s.p[i] == 'L') is_l = true;
          ++i;
        }
        if (i == s.n) {
          if (is_l) return is_u ? str_c("unsigned __int64") : str_c("__int64");
          if (is_u) return str_c("unsigned int");
          // Parse magnitude
          uint64_t mag = 0ULL;
          bool ovf = false;
          uint32_t k = is_hex_lit ? num_s + 2u : num_s;
          uint64_t base = is_hex_lit ? 16ULL : 10ULL;
          for (; k < num_e; ++k) {
            char c = s.p[k];
            uint64_t d = is_digit(c) ? static_cast<uint64_t>(c - '0')
                       : (c >= 'a' && c <= 'f') ? static_cast<uint64_t>(c - 'a' + 10)
                                                : static_cast<uint64_t>(c - 'A' + 10);
            if (mag > (0xFFFFFFFFFFFFFFFFULL - d) / base) { ovf = true; break; }
            mag = mag * base + d;
          }
          if (!ovf) {
            if (neg) {
              if (mag <= 2147483648ULL) return str_c("int");
              return str_c("__int64");
            }
            if (mag <= 2147483647ULL) return str_c("int");
            if (mag <= 0xFFFFFFFFULL) return str_c("unsigned int");
            return str_c("unsigned __int64");
          }
          return neg ? str_c("__int64") : str_c("unsigned __int64");
        }
      }
    }
  }
  // Float literal: ^-?\d+\.\d*(?:[eE][+-]?\d+)?[fF]?$
  {
    uint32_t i = (s.p[0] == '-') ? 1u : 0u;
    uint32_t ds = i;
    while (i < s.n && is_digit(s.p[i])) ++i;
    if (i > ds && i < s.n && s.p[i] == '.') {
      ++i;
      while (i < s.n && is_digit(s.p[i])) ++i;
      if (i < s.n && (s.p[i] == 'e' || s.p[i] == 'E')) {
        ++i;
        if (i < s.n && (s.p[i] == '+' || s.p[i] == '-')) ++i;
        uint32_t es = i;
        while (i < s.n && is_digit(s.p[i])) ++i;
        if (i == es) i = s.n + 1u; // fail
      }
      bool is_f = false;
      if (i < s.n && (s.p[i] == 'f' || s.p[i] == 'F')) { is_f = true; ++i; }
      if (i == s.n) return is_f ? str_c("float") : str_c("double");
    }
  }
  // Reject ++ / --
  if (s.find_c("++") >= 0 || s.find_c("--") >= 0) return {nullptr, 0u};
  // sizeof
  if (starts_with_kw(s, "sizeof") && c_is_unary_expr(s)) return str_c("unsigned __int64");
  // &id
  if (s.p[0] == '&' && (s.n == 1u || s.p[1] != '&')) {
    Str rest = s.slice(1u, s.n).trim();
    if (is_ident_exact(rest)) {
      Str t = env.post_types.get(rest);
      if (t.n == 0u) t = env.post_array_types.get(rest);
      if (t.n > 0u) return norm_type(a, str_concat2(a, t, str_c(" *")));
      if (is_global_ident(rest)) return str_c("void *");
      return {nullptr, 0u};
    }
    if (c_is_unary_expr(rest)) {
      Str inner = infer_post_expr_type(env, rest, rec_depth + 1u);
      return inner.n > 0u ? norm_type(a, str_concat2(a, inner, str_c(" *"))) : Str{nullptr, 0u};
    }
  }
  // *id / *unary
  if (s.p[0] == '*' && s.n > 1u) {
    Str rest = s.slice(1u, s.n).trim();
    if (is_ident_exact(rest)) {
      Str pt = env.post_types.get(rest);
      if (pt.n > 0u && pt.find_char('*') >= 0) return deref_type(a, pt);
      Str at = env.post_array_types.get(rest);
      return at.n > 0u ? norm_type(a, at) : Str{nullptr, 0u};
    }
    if (c_is_unary_expr(rest)) {
      Str inner_pt = infer_post_expr_type(env, rest, rec_depth + 1u);
      if (inner_pt.n > 0u && inner_pt.find_char('*') >= 0) return deref_type(a, inner_pt);
    }
  }
  // id[...]
  if (is_ident_start(s.p[0])) {
    uint32_t i = 1u;
    while (i < s.n && is_word(s.p[i])) ++i;
    Str base_id = s.slice(0u, i);
    while (i < s.n && is_ws(s.p[i])) ++i;
    if (i < s.n && s.p[i] == '[' && match_bracket(s, i) == static_cast<int32_t>(s.n - 1u)) {
      Str pt = env.post_types.get(base_id);
      if (pt.n > 0u && pt.find_char('*') >= 0) return deref_type(a, pt);
      Str at = env.post_array_types.get(base_id);
      return at.n > 0u ? norm_type(a, at) : Str{nullptr, 0u};
    }
  }
  // ((T *)base)[idx] -> T
  if (s.p[s.n - 1u] == ']') {
    int32_t b_depth = 0;
    int32_t open_b = -1;
    for (int32_t k = static_cast<int32_t>(s.n) - 1; k >= 0; --k) {
      if (s.p[k] == ']') ++b_depth;
      else if (s.p[k] == '[') {
        --b_depth;
        if (b_depth == 0) { open_b = k; break; }
      }
    }
    if (open_b > 0) {
      Str base_t = infer_post_expr_type(env, s.slice(0u, static_cast<uint32_t>(open_b)), rec_depth + 1u);
      if (base_t.n > 0u && base_t.find_char('*') >= 0) return deref_type(a, base_t);
    }
  }
  // p->field / s.field when struct layout is known
  if (env.struct_fields.len > 0u && c_is_unary_expr(s)) {
    int32_t fs = static_cast<int32_t>(s.n);
    while (fs > 0 && is_word(s.p[fs - 1])) --fs;
    if (fs > 1 && fs < static_cast<int32_t>(s.n) && is_ident_start(s.p[fs])) {
      bool is_arrow = (fs >= 2 && s.p[fs - 2] == '-' && s.p[fs - 1] == '>');
      bool is_dot = (!is_arrow && s.p[fs - 1] == '.');
      if (is_arrow || is_dot) {
        Str base_expr = s.slice(0u, static_cast<uint32_t>(is_arrow ? fs - 2 : fs - 1));
        Str fname = s.slice(static_cast<uint32_t>(fs), s.n);
        Str base_t = infer_post_expr_type(env, base_expr, rec_depth + 1u);
        if (base_t.n > 0u) {
          Str struct_t = is_arrow ? deref_type(a, base_t) : norm_type(a, base_t);
          if (struct_t.n > 0u) {
            Str sn = strip_leading_const(struct_t);
            if (sn.starts_with_c("struct") && sn.n > 6u && is_ws(sn.p[6])) sn = sn.slice(6u, sn.n).trim();
            Str ft = env.lookup_struct_field(sn, fname);
            if (ft.n > 0u) return norm_type(a, ft);
          }
        }
      }
    }
  }
  // !unary
  if (s.p[0] == '!' && (s.n == 1u || s.p[1] != '=') && c_is_unary_expr(s.slice(1u, s.n).trim())) {
    return str_c("int");
  }
  // [-+~]unary
  if ((s.p[0] == '-' || s.p[0] == '+' || s.p[0] == '~') &&
      !(s.n >= 2u && (s.p[0] == '-' || s.p[0] == '+') && (s.p[1] == '-' || s.p[1] == '+')) &&
      c_is_unary_expr(s.slice(1u, s.n).trim())) {
    Str inner = infer_post_expr_type(env, s.slice(1u, s.n), rec_depth + 1u);
    if (inner.n == 0u) return {nullptr, 0u};
    uint32_t ii = c_int_info(inner);
    return (ii != 0u && c_int_width(ii) < 32u) ? str_c("int") : inner;
  }
  // Function call
  if (is_ident_start(s.p[0])) {
    uint32_t i = 1u;
    while (i < s.n && is_word(s.p[i])) ++i;
    Str fn = s.slice(0u, i);
    while (i < s.n && is_ws(s.p[i])) ++i;
    if (i < s.n && s.p[i] == '(' && match_paren(s, i) == static_cast<int32_t>(s.n - 1u)) {
      static const char* const kIntFns[] = {
        "strcmp", "strncmp", "memcmp", "strcasecmp", "strncasecmp", "abs",
        "isalpha", "isdigit", "isalnum", "isspace", "isupper", "islower",
        "tolower", "toupper", "atoi", "vaddvq_s32", "vmaxvq_s32", "vminvq_s32",
      };
      for (uint32_t k = 0u; k < sizeof(kIntFns) / sizeof(kIntFns[0]); ++k) {
        if (fn.eq_c(kIntFns[k])) return str_c("int");
      }
      if (fn.eq_c("vaddvq_u32") || fn.eq_c("vmaxvq_u32") || fn.eq_c("vminvq_u32")) return str_c("unsigned int");
      if (fn.eq_c("labs") || fn.eq_c("llabs") || fn.eq_c("strtol") || fn.eq_c("strtoll") ||
          fn.eq_c("atol") || fn.eq_c("atoll") || fn.eq_c("vaddvq_s64")) return str_c("__int64");
      if (fn.eq_c("sizeof") || fn.eq_c("strlen") || fn.eq_c("strnlen") || fn.eq_c("strspn") ||
          fn.eq_c("strcspn") || fn.eq_c("strtoul") || fn.eq_c("strtoull") || fn.eq_c("vaddvq_u64")) {
        return str_c("unsigned __int64");
      }
      static const char* const kDblFns[] = {
        "fabs", "sqrt", "sin", "cos", "tan", "exp", "log", "log10", "pow", "floor", "ceil", "round", "fmod", "atof",
      };
      for (uint32_t k = 0u; k < sizeof(kDblFns) / sizeof(kDblFns[0]); ++k) {
        if (fn.eq_c(kDblFns[k])) return str_c("double");
      }
      static const char* const kFltFns[] = {
        "fabsf", "sqrtf", "sinf", "cosf", "tanf", "expf", "logf", "powf", "floorf", "ceilf", "roundf", "fmodf",
      };
      for (uint32_t k = 0u; k < sizeof(kFltFns) / sizeof(kFltFns[0]); ++k) {
        if (fn.eq_c(kFltFns[k])) return str_c("float");
      }
      if (fn.eq_c("strchr") || fn.eq_c("strrchr") || fn.eq_c("strstr") || fn.eq_c("strdup")) return str_c("char *");
      if (fn.eq_c("malloc") || fn.eq_c("calloc") || fn.eq_c("realloc") ||
          fn.eq_c("memcpy") || fn.eq_c("memmove") || fn.eq_c("memset") || fn.eq_c("memchr")) {
        return str_c("void *");
      }
      if (env.sig_name.n > 0u && fn.eq(env.sig_name) && env.sig_ret.n > 0u && !env.sig_ret.eq_c("void")) {
        return norm_type(a, env.sig_ret);
      }
      return {nullptr, 0u};
    }
  }
  // Top-level ternary `c ? a : b`
  {
    int32_t td = 0;
    int32_t q_idx = -1, colon_idx = -1;
    int32_t q_nested = 0;
    for (uint32_t k = 0u; k < s.n; ++k) {
      char ch = s.p[k];
      if (ch == '(' || ch == '[') { ++td; continue; }
      if (ch == ')' || ch == ']') { --td; continue; }
      if (td != 0) continue;
      if (ch == '?') {
        if (q_idx < 0) q_idx = static_cast<int32_t>(k);
        else ++q_nested;
      } else if (ch == ':' && q_idx >= 0) {
        if (q_nested == 0) { colon_idx = static_cast<int32_t>(k); break; }
        --q_nested;
      }
    }
    if (q_idx > 0 && colon_idx > q_idx) {
      Str ta = infer_post_expr_type(env, s.slice(static_cast<uint32_t>(q_idx) + 1u, static_cast<uint32_t>(colon_idx)), rec_depth + 1u);
      Str tb = infer_post_expr_type(env, s.slice(static_cast<uint32_t>(colon_idx) + 1u, s.n), rec_depth + 1u);
      if (ta.n > 0u && tb.n > 0u && c_same_type(ta, tb)) {
        uint32_t ii = c_int_info(ta);
        return (ii != 0u && c_int_width(ii) < 32u) ? str_c("int") : ta;
      }
      return {nullptr, 0u};
    }
    if (q_idx >= 0) return {nullptr, 0u};
  }
  // Lowest-precedence top-level binary operator
  int32_t depth = 0;
  int32_t best_idx = -1;
  uint32_t best_len = 0u;
  int32_t best_prec = 999;
  char best_op0 = 0, best_op1 = 0; (void)best_op1;
  for (uint32_t k = 0u; k < s.n; ++k) {
    char ch = s.p[k];
    if (ch == '(' || ch == '[') { ++depth; continue; }
    if (ch == ')' || ch == ']') { --depth; continue; }
    if (depth != 0) continue;
    if (ch == '?') return {nullptr, 0u};
    char nx = (k + 1u < s.n) ? s.p[k + 1u] : '\0';
    int32_t prec = 999;
    uint32_t olen = 0u;
    if ((ch == '|' && nx == '|') || (ch == '&' && nx == '&')) {
      olen = 2u; prec = (ch == '|') ? 1 : 2;
    } else if ((ch == '=' && nx == '=') || (ch == '!' && nx == '=') ||
               (ch == '<' && nx == '=') || (ch == '>' && nx == '=')) {
      olen = 2u; prec = (ch == '=' || ch == '!') ? 6 : 7;
    } else if ((ch == '<' && nx == '<') || (ch == '>' && nx == '>')) {
      olen = 2u; prec = 8;
    } else if (ch == '|' && nx != '|') {
      olen = 1u; prec = 3;
    } else if (ch == '^') {
      olen = 1u; prec = 4;
    } else if (ch == '&' && nx != '&') {
      olen = 1u; prec = 5;
    } else if ((ch == '<' || ch == '>') && nx != '=' && nx != ch) {
      olen = 1u; prec = 7;
    } else if ((ch == '+' || ch == '-') && k > 0u && nx != ch) {
      Str prev = s.slice(0u, k).trim();
      char lc = prev.n > 0u ? prev.p[prev.n - 1u] : ' ';
      bool is_unary_prev = (lc == '+' || lc == '-' || lc == '*' || lc == '/' || lc == '%' ||
                            lc == '&' || lc == '|' || lc == '^' || lc == '<' || lc == '>' ||
                            lc == '=' || lc == '(' || lc == ',' || lc == '?' || lc == '!');
      if (!is_unary_prev) { olen = 1u; prec = 9; }
    } else if (ch == '*' || ch == '/' || ch == '%') {
      olen = 1u; prec = 10;
    }
    if (olen > 0u && prec <= best_prec) {
      best_prec = prec;
      best_idx = static_cast<int32_t>(k);
      best_len = olen;
      best_op0 = ch;
      best_op1 = (olen == 2u) ? nx : '\0';
      if (olen == 2u) ++k;
    }
  }
  if (best_idx > 0) {
    if (best_prec <= 2 || best_prec == 6 || best_prec == 7) return str_c("int");
    Str lt = infer_post_expr_type(env, s.slice(0u, static_cast<uint32_t>(best_idx)), rec_depth + 1u);
    Str rt = infer_post_expr_type(env, s.slice(static_cast<uint32_t>(best_idx) + best_len, s.n), rec_depth + 1u);
    if (lt.n == 0u || rt.n == 0u) return {nullptr, 0u};
    if (best_len == 2u && (best_op0 == '<' || best_op0 == '>')) {
      uint32_t li = c_int_info(lt);
      return (li != 0u && c_int_width(li) < 32u) ? str_c("int") : lt;
    }
    bool lt_ptr = lt.find_char('*') >= 0;
    bool rt_ptr = rt.find_char('*') >= 0;
    if (best_len == 1u && (best_op0 == '+' || best_op0 == '-') && lt_ptr && !rt_ptr) return lt;
    if (best_len == 1u && best_op0 == '+' && rt_ptr && !lt_ptr) return rt;
    if (best_len == 1u && best_op0 == '-' && lt_ptr && rt_ptr) return str_c("__int64");
    if (is_float_type(lt) || is_float_type(rt)) {
      return (lt.eq_c("double") || rt.eq_c("double")) ? str_c("double") : str_c("float");
    }
    uint32_t li = c_int_info(lt);
    uint32_t ri = c_int_info(rt);
    if (li == 0u || ri == 0u) return {nullptr, 0u};
    uint32_t lw = c_int_width(li);
    uint32_t rw = c_int_width(ri);
    uint32_t lb = lw < 32u ? 32u : lw;
    uint32_t rb = rw < 32u ? 32u : rw;
    bool ls = (lw < 32u) ? true : c_int_signed(li);
    bool rs = (rw < 32u) ? true : c_int_signed(ri);
    if (lb > rb) return ls ? str_c("__int64") : str_c("unsigned __int64");
    if (rb > lb) return rs ? str_c("__int64") : str_c("unsigned __int64");
    bool is_signed = ls && rs;
    if (lb == 64u) return is_signed ? str_c("__int64") : str_c("unsigned __int64");
    return is_signed ? str_c("int") : str_c("unsigned int");
  }
  return {nullptr, 0u};
}

static bool post_sub_type_safe(const PostEnv& env, Str v, Str rhs) {
  Str vt = env.post_types.get(v);
  if (vt.n == 0u) return false;
  Str rt = infer_post_expr_type(env, rhs);
  if (rt.n == 0u) return false;
  return c_same_type(vt, rt);
}

// =====================================================================// Mention Counts & Fast Dead-After Index
// =====================================================================
struct MentionEntry {
  Str      name;
  uint32_t count;
  int32_t  last_idx;
};

struct MentionTable {
  AVec<MentionEntry> items;

  int32_t find(Str name) const {
    for (uint32_t i = 0u; i < items.len; ++i) {
      if (items[i].name.eq(name)) return static_cast<int32_t>(i);
    }
    return -1;
  }
  uint32_t get_count(Str name) const {
    int32_t i = find(name);
    return i >= 0 ? items[static_cast<uint32_t>(i)].count : 0u;
  }
  int32_t get_last(Str name) const {
    int32_t i = find(name);
    return i >= 0 ? items[static_cast<uint32_t>(i)].last_idx : -1;
  }
  bool bump(VolatileArena& a, Str name, uint32_t delta, int32_t idx) {
    int32_t i = find(name);
    if (i >= 0) {
      MentionEntry& e = items[static_cast<uint32_t>(i)];
      e.count += delta;
      if (e.last_idx < idx) e.last_idx = idx;
      return true;
    }
    return items.push(a, MentionEntry{name, delta, idx});
  }
};

static bool post_dead_after(StyleCtx& ctx, const AVec<StyleRec>& body, const AVec<uint32_t>& cur,
                            uint32_t cur_idx, Str name, int32_t def_body_idx,
                            int32_t body_indent, const MentionTable& mentions,
                            bool has_goto_or_label) {
  const StyleRec& r_idx = body[cur[cur_idx]];
  uint32_t def_cnt = (def_body_idx >= 0) ? c_count_ident(body[static_cast<uint32_t>(def_body_idx)].code, name) : 0u;
  uint32_t idx_cnt = c_count_ident(r_idx.code, name);
  if (mentions.get_count(name) <= def_cnt + idx_cnt) return true;
  if (!has_goto_or_label && r_idx.indent == body_indent &&
      mentions.get_last(name) <= static_cast<int32_t>(cur_idx)) return true;
  int32_t ind = r_idx.indent;
  for (uint32_t k = cur_idx + 1u; k < cur.len; ++k) {
    const StyleRec& n = body[cur[k]];
    if (n.removed() || n.blank()) continue;
    if (n.indent != ind) return false;
    if (is_label_code(n.code)) return false;
    if (style_hidden_entry(ctx, body) && may_reach_hidden_entry(n.code)) return false;
    if (starts_with_kw(n.code, "return")) return c_count_ident(n.code, name) == 0u;
    if (!is_simple_stmt_post(n)) return false;
    AssignPair a = c_parse_assign(n.code);
    if (a.valid && a.lhs.eq(name)) return c_count_ident(a.rhs, name) == 0u;
    if (c_count_ident(n.code, name) > 0u) return false;
  }
  return ind == body_indent;
}

static bool has_cond_branch_op(Str s) {
  return s.find_char('?') >= 0 || s.find_c("&&") >= 0 || s.find_c("||") >= 0;
}

// Check if `x.code` only uses `v` in `v == N` / `v != N` / `N == v` / `N != v` (0 <= N <= max_pos)
static bool check_all_eq_only_line(Str code, Str v, uint64_t max_pos) {
  uint32_t tot = c_count_ident(code, v);
  if (tot == 0u) return true;
  uint32_t hits = 0u;
  for (uint32_t i = 0u; i + v.n <= code.n; ++i) {
    if (!bytes_eq(code.p + i, v.p, v.n)) continue;
    if (i > 0u && is_word(code.p[i - 1u])) continue;
    if (i + v.n < code.n && is_word(code.p[i + v.n])) continue;
    // Pattern 1: <delim> v [!=]= LIT
    bool matched = false;
    {
      uint32_t p = i + v.n;
      while (p < code.n && is_ws(code.p[p])) ++p;
      if (p + 1u < code.n && (code.p[p] == '=' || code.p[p] == '!') && code.p[p + 1u] == '=') {
        p += 2u;
        while (p < code.n && is_ws(code.p[p])) ++p;
        uint32_t ls = p;
        if (p + 2u < code.n && code.p[p] == '0' && (code.p[p + 1u] == 'x' || code.p[p + 1u] == 'X')) {
          p += 2u;
          while (p < code.n && is_hex(code.p[p])) ++p;
        } else {
          while (p < code.n && is_digit(code.p[p])) ++p;
        }
        bool bad_after = (p < code.n && (is_word(code.p[p]) || code.p[p] == '.'));
        uint64_t lv = 0ULL;
        if (p > ls && !bad_after && parse_plain_u64_dec_or_hex(code.slice(ls, p), lv) && lv <= max_pos) {
          // Check delimiter before i
          int32_t b = static_cast<int32_t>(i) - 1;
          while (b >= 0 && is_ws(code.p[b])) --b;
          bool pre_ok = (b < 0);
          if (!pre_ok) {
            char bc = code.p[b];
            if (bc == '(' || bc == '?' || bc == ':' || bc == ',' || bc == '!') pre_ok = true;
            else if (bc == '=' && (b == 0 || (code.p[b - 1] != '=' && code.p[b - 1] != '!' && code.p[b - 1] != '<' && code.p[b - 1] != '>'))) pre_ok = true;
            else if (b >= 1 && ((bc == '&' && code.p[b - 1] == '&') || (bc == '|' && code.p[b - 1] == '|'))) pre_ok = true;
            else if (b >= 5 && bytes_eq(code.p + b - 5, "return", 6u) && (b == 5 || !is_word(code.p[b - 6]))) pre_ok = true;
          }
          if (pre_ok) { matched = true; ++hits; }
        }
      }
    }
    // Pattern 2: <delim> LIT [!=]= v
    if (!matched) {
      int32_t b = static_cast<int32_t>(i) - 1;
      while (b >= 0 && is_ws(code.p[b])) --b;
      if (b >= 1 && code.p[b] == '=' && (code.p[b - 1] == '=' || code.p[b - 1] == '!')) {
        b -= 2;
        while (b >= 0 && is_ws(code.p[b])) --b;
        int32_t le = b + 1;
        while (b >= 0 && is_word(code.p[b])) --b;
        int32_t ls = b + 1;
        uint64_t lv = 0ULL;
        if (le > ls && parse_plain_u64_dec_or_hex(code.slice(static_cast<uint32_t>(ls), static_cast<uint32_t>(le)), lv) && lv <= max_pos) {
          while (b >= 0 && is_ws(code.p[b])) --b;
          bool pre_ok = (b < 0);
          if (!pre_ok) {
            char bc = code.p[b];
            if (bc == '(' || bc == '?' || bc == ':' || bc == ',' || bc == '!') pre_ok = true;
            else if (bc == '=' && (b == 0 || (code.p[b - 1] != '=' && code.p[b - 1] != '!' && code.p[b - 1] != '<' && code.p[b - 1] != '>'))) pre_ok = true;
            else if (b >= 1 && ((bc == '&' && code.p[b - 1] == '&') || (bc == '|' && code.p[b - 1] == '|'))) pre_ok = true;
            else if (b >= 5 && bytes_eq(code.p + b - 5, "return", 6u) && (b == 5 || !is_word(code.p[b - 6]))) pre_ok = true;
          }
          if (pre_ok) ++hits;
        }
      }
    }
    i += v.n - 1u;
  }
  return hits == tot;
}

static int32_t find_decl_by_name(const AVec<DeclEntry>& decls, Str name) {
  for (uint32_t i = 0u; i < decls.len; ++i) {
    if (decls[i].name.eq(name)) return static_cast<int32_t>(i);
  }
  return -1;
}

static int32_t find_body_idx_by_rec_id(const AVec<StyleRec>& body, uint32_t rec_id) {
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (body[i].rec_id == rec_id) return static_cast<int32_t>(i);
  }
  return -1;
}

// =====================================================================// Single-Pass Final Cast Polish Helpers (L4917-5041)
// =====================================================================
static Str infer_final_type(VolatileArena& a, Str expr,
                            const StrMap& post_types, const StrMap& post_array_types) {
  Str s = strip_all_outer_parens(expr);
  if (s.n == 0u) return {nullptr, 0u};
  if (s.p[0] == '&') {
    uint32_t p = 1u;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p < s.n && is_ident_start(s.p[p])) return str_c("void *");
  }
  if (s.p[0] == '(') {
    int32_t cl = s.find_char(')', 1u);
    if (cl > 1) {
      Str inside = s.slice(1u, static_cast<uint32_t>(cl));
      if (inside.find_char('(') < 0 && inside.n > 0u && inside.p[inside.n - 1u] == '*') {
        return str_c("void *");
      }
    }
  }
  if (is_ident_start(s.p[0])) {
    uint32_t i = 1u;
    while (i < s.n && is_word(s.p[i])) ++i;
    Str id = s.slice(0u, i);
    uint32_t j = i;
    while (j < s.n && is_ws(s.p[j])) ++j;
    if (j < s.n && s.p[j] == '(') {
      if (id.eq_c("malloc") || id.eq_c("calloc") || id.eq_c("realloc") ||
          id.eq_c("memcpy") || id.eq_c("memmove") || id.eq_c("memset") || id.eq_c("memchr") ||
          id.eq_c("strchr") || id.eq_c("strrchr") || id.eq_c("strstr") || id.eq_c("strdup")) {
        return str_c("void *");
      }
      return {nullptr, 0u};
    }
    bool id_or_add = (j == s.n);
    if (!id_or_add && (s.p[j] == '+' || s.p[j] == '-')) {
      Str tail = s.slice(j + 1u, s.n).trim();
      if (tail.n > 0u && tail.find_char(',') < 0) id_or_add = true;
    }
    if (id_or_add) {
      Str at = post_array_types.get(id);
      if (at.n > 0u) return str_concat2(a, at, str_c(" *"));
      Str pt = post_types.get(id);
      if (pt.n > 0u) return norm_type(a, pt);
    }
  }
  return {nullptr, 0u};
}

// RE_W7_SAME_TYPE_DEREF
static Str apply_w7_same_type_deref(VolatileArena& a, Str s,
                                    const StrMap& post_types, const StrMap& post_array_types) {
  StrBuf out{};
  bool changed = false;
  uint32_t i = 0u;
  while (i < s.n) {
    if (i + 2u < s.n && s.p[i] == '*' && s.p[i + 1u] == '(' &&
        (i == 0u || (!is_word(s.p[i - 1u]) && s.p[i - 1u] != '&'))) {
      uint32_t p = i + 2u;
      while (p < s.n && is_ws(s.p[p])) ++p;
      uint32_t ts = p, te = 0u;
      if (match_w7_type_prefix(s, p, te)) {
        Str raw_t = s.slice(ts, te);
        p = te;
        while (p < s.n && is_ws(s.p[p])) ++p;
        if (p < s.n && s.p[p] == '*') {
          ++p;
          while (p < s.n && is_ws(s.p[p])) ++p;
          if (p < s.n && s.p[p] == ')') {
            ++p;
            while (p < s.n && is_ws(s.p[p])) ++p;
            bool matched = false;
            Str base{nullptr, 0u}, off{nullptr, 0u};
            bool is_plus = false;
            uint32_t end_pos = p;
            if (p < s.n && s.p[p] == '(') {
              uint32_t q = p + 1u;
              while (q < s.n && is_ws(s.p[q])) ++q;
              if (q < s.n && is_ident_start(s.p[q])) {
                uint32_t bs = q;
                while (q < s.n && is_word(s.p[q])) ++q;
                Str b = s.slice(bs, q);
                while (q < s.n && is_ws(s.p[q])) ++q;
                if (q < s.n && s.p[q] == '+') {
                  ++q;
                  while (q < s.n && is_ws(s.p[q])) ++q;
                  uint32_t os = q;
                  while (q < s.n && s.p[q] != '(' && s.p[q] != ')') ++q;
                  if (q > os && q < s.n && s.p[q] == ')') {
                    base = b;
                    off = s.slice(os, q).trim();
                    is_plus = true;
                    end_pos = q + 1u;
                    matched = (off.n > 0u);
                  }
                }
              }
            } else if (p < s.n && is_ident_start(s.p[p])) {
              uint32_t bs = p;
              while (p < s.n && is_word(s.p[p])) ++p;
              uint32_t after = p;
              while (after < s.n && is_ws(s.p[after])) ++after;
              if (after >= s.n || (s.p[after] != '(' && s.p[after] != '[' && s.p[after] != '.')) {
                base = s.slice(bs, p);
                end_pos = p;
                matched = true;
              }
            }
            if (matched) {
              Str nt = norm_type(a, raw_t);
              Str arr_t = post_array_types.get(base);
              Str ptr_t = arr_t.n == 0u ? post_types.get(base) : Str{nullptr, 0u};
              Str elem_t = arr_t.n > 0u ? arr_t : ((ptr_t.n > 0u && ptr_t.find_char('*') >= 0) ? deref_type(a, ptr_t) : Str{nullptr, 0u});
              if (elem_t.n > 0u && c_same_type(elem_t, nt) &&
                  !(arr_t.n > 0u && base.eq_c("stack_buf") && c_same_type(nt, str_c("_BYTE")))) {
                if (is_plus) {
                  if (!out.push_str(a, base) || !out.push_ch(a, '[') || !out.push_str(a, off) || !out.push_ch(a, ']')) return s;
                } else if (arr_t.n > 0u) {
                  if (!out.push_str(a, base) || !out.push_c(a, "[0]")) return s;
                } else {
                  if (!out.push_ch(a, '*') || !out.push_str(a, base)) return s;
                }
                i = end_pos;
                changed = true;
                continue;
              }
            }
          }
        }
      }
    }
    if (!out.push_ch(a, s.p[i++])) return s;
  }
  return changed ? out.view() : s;
}

// RE_W7_BYTE_PTR_DEREF
static Str apply_w7_byte_ptr_deref(VolatileArena& a, Str s,
                                   const StrMap& post_types, const StrMap& post_array_types) {
  StrBuf out{};
  bool changed = false;
  uint32_t i = 0u;
  while (i < s.n) {
    if (i + 2u < s.n && s.p[i] == '*' && s.p[i + 1u] == '(' &&
        (i == 0u || (!is_word(s.p[i - 1u]) && s.p[i - 1u] != '&'))) {
      uint32_t p = i + 2u;
      while (p < s.n && is_ws(s.p[p])) ++p;
      uint32_t ts = p, te = 0u;
      if (match_w7_type_prefix(s, p, te)) {
        Str raw_t = s.slice(ts, te);
        p = te;
        while (p < s.n && is_ws(s.p[p])) ++p;
        if (p < s.n && s.p[p] == '*') {
          ++p;
          while (p < s.n && is_ws(s.p[p])) ++p;
          if (p < s.n && s.p[p] == ')') {
            ++p;
            while (p < s.n && is_ws(s.p[p])) ++p;
            if (p < s.n && s.p[p] == '(') {
              ++p;
              while (p < s.n && is_ws(s.p[p])) ++p;
              if (p < s.n && s.p[p] == '(') {
                ++p;
                while (p < s.n && is_ws(s.p[p])) ++p;
                if (s.slice(p, s.n).starts_with_c("const") && p + 5u < s.n && is_ws(s.p[p + 5u])) {
                  p += 5u;
                  while (p < s.n && is_ws(s.p[p])) ++p;
                }
                bool byte_ok = false;
                if (s.slice(p, s.n).starts_with_c("unsigned __int8")) { p += 15u; byte_ok = true; }
                else if (s.slice(p, s.n).starts_with_c("_BYTE")) { p += 5u; byte_ok = true; }
                else if (s.slice(p, s.n).starts_with_c("char")) { p += 4u; byte_ok = true; }
                if (byte_ok) {
                  while (p < s.n && is_ws(s.p[p])) ++p;
                  if (p < s.n && s.p[p] == '*') {
                    ++p;
                    while (p < s.n && is_ws(s.p[p])) ++p;
                    if (p < s.n && s.p[p] == ')') {
                      ++p;
                      while (p < s.n && is_ws(s.p[p])) ++p;
                      if (p < s.n && is_ident_start(s.p[p])) {
                        uint32_t bs = p;
                        while (p < s.n && is_word(s.p[p])) ++p;
                        Str base = s.slice(bs, p);
                        while (p < s.n && is_ws(s.p[p])) ++p;
                        if (p < s.n && s.p[p] == '+') {
                          ++p;
                          while (p < s.n && is_ws(s.p[p])) ++p;
                          uint32_t os = p;
                          while (p < s.n && is_digit(s.p[p])) ++p;
                          uint32_t oe = p;
                          while (p < s.n && is_ws(s.p[p])) ++p;
                          if (oe > os && p < s.n && s.p[p] == ')') {
                            uint64_t byte_off = 0ULL;
                            Str nt = norm_type(a, strip_leading_const(raw_t));
                            uint32_t sz = type_bytes_of(nt);
                            if (sz == 0u) sz = type_bytes_of(strip_leading_const(raw_t));
                            if (sz > 0u && parse_plain_u64_dec_or_hex(s.slice(os, oe), byte_off) && (byte_off % sz) == 0ULL) {
                              uint64_t idx = byte_off / sz;
                              Str arr_t = post_array_types.get(base);
                              Str ptr_t = arr_t.n == 0u ? post_types.get(base) : Str{nullptr, 0u};
                              Str elem_t = arr_t.n > 0u ? arr_t : ((ptr_t.n > 0u && ptr_t.find_char('*') >= 0) ? deref_type(a, ptr_t) : Str{nullptr, 0u});
                              if (elem_t.n > 0u && c_same_type(elem_t, nt)) {
                                if (!out.push_str(a, base) || !out.push_ch(a, '[') || !out.push_u64(a, idx) || !out.push_ch(a, ']')) return s;
                              } else {
                                if (!out.push_c(a, "((") || !out.push_str(a, raw_t.trim()) || !out.push_c(a, " *)") ||
                                    !out.push_str(a, base) || !out.push_c(a, ")[") || !out.push_u64(a, idx) || !out.push_ch(a, ']')) return s;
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
                }
              }
            }
          }
        }
      }
    }
    if (!out.push_ch(a, s.p[i++])) return s;
  }
  return changed ? out.view() : s;
}

// RE_W7_DEREF_CAST_ADD
static Str apply_w7_deref_cast_add(VolatileArena& a, Str s,
                                   const StrMap& post_types, const StrMap& post_array_types) {
  StrBuf out{};
  bool changed = false;
  uint32_t i = 0u;
  while (i < s.n) {
    if (i + 2u < s.n && s.p[i] == '*' && s.p[i + 1u] == '(' &&
        (i == 0u || (!is_word(s.p[i - 1u]) && s.p[i - 1u] != '&'))) {
      uint32_t p = i + 2u;
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p < s.n && s.p[p] == '(') {
        ++p;
        while (p < s.n && is_ws(s.p[p])) ++p;
        uint32_t ts = p, te = 0u;
        if (match_w7_type_prefix(s, p, te)) {
          Str raw_t = s.slice(ts, te);
          p = te;
          while (p < s.n && is_ws(s.p[p])) ++p;
          if (p < s.n && s.p[p] == '*') {
            ++p;
            while (p < s.n && is_ws(s.p[p])) ++p;
            if (p < s.n && s.p[p] == ')') {
              ++p;
              while (p < s.n && is_ws(s.p[p])) ++p;
              if (p < s.n && is_ident_start(s.p[p])) {
                uint32_t bs = p;
                while (p < s.n && is_word(s.p[p])) ++p;
                Str base = s.slice(bs, p);
                while (p < s.n && is_ws(s.p[p])) ++p;
                if (p < s.n && s.p[p] == '+') {
                  ++p;
                  while (p < s.n && is_ws(s.p[p])) ++p;
                  uint32_t os = p;
                  while (p < s.n && s.p[p] != '(' && s.p[p] != ')') ++p;
                  if (p > os && p < s.n && s.p[p] == ')') {
                    Str off = s.slice(os, p).trim();
                    Str nt = norm_type(a, raw_t);
                    Str arr_t = post_array_types.get(base);
                    Str ptr_t = arr_t.n == 0u ? post_types.get(base) : Str{nullptr, 0u};
                    Str elem_t = arr_t.n > 0u ? arr_t : ((ptr_t.n > 0u && ptr_t.find_char('*') >= 0) ? deref_type(a, ptr_t) : Str{nullptr, 0u});
                    if (off.n > 0u && elem_t.n > 0u && c_same_type(elem_t, nt)) {
                      if (!out.push_str(a, base) || !out.push_ch(a, '[') || !out.push_str(a, off) || !out.push_ch(a, ']')) return s;
                      i = p + 1u;
                      changed = true;
                      continue;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    if (!out.push_ch(a, s.p[i++])) return s;
  }
  return changed ? out.view() : s;
}

static bool is_64bit_int_type_exact(Str ty) {
  Str t = ty.trim();
  return t.eq_c("uint64") || t.eq_c("uint64_t") ||
         t.eq_c("int64") || t.eq_c("int64_t") ||
         t.eq_c("unsigned __int64") || t.eq_c("__int64") ||
         t.eq_c("uintptr_t") || t.eq_c("intptr_t") ||
         t.eq_c("size_t") || t.eq_c("ssize_t") ||
         t.eq_c("long") || t.eq_c("unsigned long") || t.eq_c("signed long") ||
         t.eq_c("long long") || t.eq_c("unsigned long long") || t.eq_c("signed long long");
}

static bool is_any_known_int_type_exact(Str ty) {
  Str t = ty.trim();
  if (is_64bit_int_type_exact(t)) return true;
  return t.eq_c("int") || t.eq_c("unsigned int") || t.eq_c("signed int") ||
         t.eq_c("int32_t") || t.eq_c("uint32_t") || t.eq_c("int32") || t.eq_c("uint32") ||
         t.eq_c("__int32") || t.eq_c("unsigned __int32") || t.eq_c("_DWORD") ||
         t.eq_c("short") || t.eq_c("unsigned short") || t.eq_c("signed short") ||
         t.eq_c("int16_t") || t.eq_c("uint16_t") || t.eq_c("int16") || t.eq_c("uint16") ||
         t.eq_c("__int16") || t.eq_c("unsigned __int16") || t.eq_c("_WORD") ||
         t.eq_c("char") || t.eq_c("unsigned char") || t.eq_c("signed char") ||
         t.eq_c("int8_t") || t.eq_c("uint8_t") || t.eq_c("int8") || t.eq_c("uint8") ||
         t.eq_c("__int8") || t.eq_c("unsigned __int8") || t.eq_c("_BYTE") ||
         t.eq_c("bool") || t.eq_c("_Bool") || t.eq_c("ptrdiff_t");
}

static bool is_void_ptr_type_exact(Str ty) {
  Str t = ty.trim();
  if (t.find_char('(') >= 0) return false;
  int32_t star = t.find_char('*');
  if (star < 0) return false;
  // Multi-level pointer (void **) has non-void pointee (void *), so only single '*' is void*
  uint32_t stars = 0u;
  for (uint32_t k = static_cast<uint32_t>(star); k < t.n; ++k) {
    if (t.p[k] == '*') ++stars;
  }
  if (stars != 1u) return false;
  Str base = t.slice(0u, static_cast<uint32_t>(star)).trim();
  while (true) {
    if (starts_with_kw(base, "const")) { base = base.slice(5u, base.n).trim(); continue; }
    if (starts_with_kw(base, "volatile")) { base = base.slice(8u, base.n).trim(); continue; }
    if (starts_with_kw(base, "restrict")) { base = base.slice(8u, base.n).trim(); continue; }
    break;
  }
  return base.eq_c("void");
}

static bool is_non_fn_ptr_type_exact(Str ty) {
  Str t = ty.trim();
  return t.n > 1u && t.find_char('(') < 0 && t.find_char('*') >= 0;
}

static bool has_postfix_after(Str s, uint32_t pos) {
  while (pos < s.n && is_ws(s.p[pos])) ++pos;
  if (pos >= s.n) return false;
  char c = s.p[pos];
  if (c == '[' || c == '.' || c == '(') return true;
  if (c == '-' && pos + 1u < s.n && s.p[pos + 1u] == '>') return true;
  return false;
}

static bool is_zero_int_lit_prefix(Str after) {
  if (after.n == 0u || after.p[0] != '0') return false;
  uint32_t k = 1u;
  if (k < after.n && (after.p[k] == 'x' || after.p[k] == 'X')) {
    ++k;
    uint32_t hex_start = k;
    while (k < after.n && after.p[k] == '0') ++k;
    if (k == hex_start) return false;
  }
  while (k < after.n && (after.p[k] == 'u' || after.p[k] == 'U' || after.p[k] == 'l' || after.p[k] == 'L')) ++k;
  if (k < after.n) {
    char nx = after.p[k];
    if (is_word(nx) || nx == '.') return false;
  }
  return true;
}

static bool is_plain_int_lit_exact(Str s) {
  Str t = s.trim();
  if (t.n == 0u) return false;
  uint32_t i = 0u;
  if (t.p[i] == '+' || t.p[i] == '-') {
    ++i;
    while (i < t.n && is_ws(t.p[i])) ++i;
  }
  if (i >= t.n || !is_digit(t.p[i])) return false;
  if (t.p[i] == '0' && i + 1u < t.n && (t.p[i + 1u] == 'x' || t.p[i + 1u] == 'X')) {
    i += 2u;
    uint32_t ds = i;
    while (i < t.n && is_hex(t.p[i])) ++i;
    if (i == ds) return false;
  } else {
    while (i < t.n && is_digit(t.p[i])) ++i;
  }
  while (i < t.n && (t.p[i] == 'u' || t.p[i] == 'U' || t.p[i] == 'l' || t.p[i] == 'L')) ++i;
  return i == t.n;
}

static bool is_safe_uintptr_strip_operand(Str after, const StrMap& post_types) {
  if (after.n == 0u) return false;
  // 1. Integer literal zero: 0, 0U, 0UL, 0ULL, 0x0, 0x0ULL
  if (is_zero_int_lit_prefix(after)) return true;

  // 2. Address-of plain identifier: &ident (not followed by postfix)
  if (after.p[0] == '&' && !(after.n > 1u && after.p[1] == '&')) {
    uint32_t p = 1u;
    while (p < after.n && is_ws(after.p[p])) ++p;
    if (p < after.n && is_ident_start(after.p[p])) {
      uint32_t q = p + 1u;
      while (q < after.n && is_word(after.p[q])) ++q;
      if (!has_postfix_after(after, q)) return true;
    }
    return false;
  }

  // 3. Plain identifier in post_types (64-bit int or ptr), NOT followed by postfix, NOT global_ byte macro
  if (is_ident_start(after.p[0])) {
    uint32_t k = 1u;
    while (k < after.n && is_word(after.p[k])) ++k;
    if (has_postfix_after(after, k)) return false;
    Str id = after.slice(0u, k);
    if (id.starts_with_c("global_")) return false;
    Str ty = post_types.get(id);
    if (ty.n == 0u) return false;
    return is_64bit_int_type_exact(ty) || is_non_fn_ptr_type_exact(ty);
  }

  // 4. Parenthesized additive (lhs + rhs) / (lhs - rhs)
  if (after.p[0] == '(') {
    int32_t acl = match_paren(after, 0u);
    if (acl <= 1) return false;
    if (has_postfix_after(after, static_cast<uint32_t>(acl) + 1u)) return false;
    Str inner = after.slice(1u, static_cast<uint32_t>(acl)).trim();
    if (inner.n == 0u) return false;
    // 4a. Parenthesized single identifier `(ident)` in post_types (64-bit int or non-fn ptr)
    if (is_ident_exact(inner) && !inner.starts_with_c("global_")) {
      Str ty = post_types.get(inner);
      return ty.n > 0u && (is_64bit_int_type_exact(ty) || is_non_fn_ptr_type_exact(ty));
    }
    int32_t depth = 0;
    int32_t op_pos = -1;
    for (uint32_t k = 0u; k < inner.n; ++k) {
      char c = inner.p[k];
      if (c == '(' || c == '[') ++depth;
      else if ((c == ')' || c == ']') && depth > 0) --depth;
      else if (depth == 0 && (c == '+' || c == '-') && k > 0u) {
        if (k + 1u < inner.n && (inner.p[k + 1u] == c || inner.p[k + 1u] == '=' || (c == '-' && inner.p[k + 1u] == '>'))) {
          ++k;
          continue;
        }
        if (op_pos >= 0) return false;  // only single top-level +/-
        op_pos = static_cast<int32_t>(k);
      }
    }
    if (op_pos <= 0) return false;
    Str lhs = inner.slice(0u, static_cast<uint32_t>(op_pos)).trim();
    Str rhs = inner.slice(static_cast<uint32_t>(op_pos + 1), inner.n).trim();
    if (!is_ident_exact(lhs) || lhs.starts_with_c("global_")) return false;
    Str lty = post_types.get(lhs);
    if (lty.n == 0u) return false;
    bool lhs_ok = is_64bit_int_type_exact(lty) ||
                  (is_non_fn_ptr_type_exact(lty) && !is_void_ptr_type_exact(lty));
    if (!lhs_ok) return false;
    if (is_plain_int_lit_exact(rhs)) return true;
    if (is_ident_exact(rhs) && !rhs.starts_with_c("global_")) {
      Str rty = post_types.get(rhs);
      return rty.n > 0u && is_any_known_int_type_exact(rty);
    }
    return false;
  }

  return false;
}

static bool is_fn_ptr_cast_inside(Str inside) {
  int32_t lp = inside.find_char('(');
  if (lp <= 0) return false;
  uint32_t p = static_cast<uint32_t>(lp) + 1u;
  while (p < inside.n && is_ws(inside.p[p])) ++p;
  if (p >= inside.n || inside.p[p] != '*') return false;
  int32_t rp = match_paren(inside, static_cast<uint32_t>(lp));
  if (rp < 0) return false;
  uint32_t q = static_cast<uint32_t>(rp) + 1u;
  while (q < inside.n && is_ws(inside.p[q])) ++q;
  if (q >= inside.n || inside.p[q] != '(') return false;
  int32_t arg_rp = match_paren(inside, q);
  return arg_rp >= 0 && static_cast<uint32_t>(arg_rp) + 1u == inside.n;
}

// RE_W7_CHAINED_PTR_U64 (extended for C11-safe (T *)(uintptr_t)x / fn-ptr 0 / (uint64)(uintptr_t)x)
static Str apply_w7_chained_ptr_u64(VolatileArena& a, Str s, const StrMap& post_types) {
  StrBuf out{};
  bool changed = false;
  uint32_t i = 0u;
  while (i < s.n) {
    if (s.p[i] == '(') {
      int32_t cl = match_paren(s, i);
      if (cl > static_cast<int32_t>(i) + 1) {
        Str inside = s.slice(i + 1u, static_cast<uint32_t>(cl)).trim();
        if (inside.eq_c("uint64") || inside.eq_c("uint64_t")) {
          uint32_t p = static_cast<uint32_t>(cl) + 1u;
          while (p < s.n && is_ws(s.p[p])) ++p;
          if (s.slice(p, s.n).starts_with_c("(uintptr_t)")) {
            i = p;
            changed = true;
            continue;
          }
        }
        if (inside.find_char('(') >= 0 && is_fn_ptr_cast_inside(inside)) {
          uint32_t p = static_cast<uint32_t>(cl) + 1u;
          while (p < s.n && is_ws(s.p[p])) ++p;
          Str tail = s.slice(p, s.n);
          if (tail.starts_with_c("(uintptr_t)") || tail.starts_with_c("(intptr_t)")) {
            uint32_t cast_len = tail.starts_with_c("(uintptr_t)") ? 11u : 10u;
            uint32_t after_pos = p + cast_len;
            while (after_pos < s.n && is_ws(s.p[after_pos])) ++after_pos;
            Str after = s.slice(after_pos, s.n);
            if (is_zero_int_lit_prefix(after)) {
              if (!out.push_str(a, s.slice(i, static_cast<uint32_t>(cl) + 1u))) return s;
              i = after_pos;
              changed = true;
              continue;
            }
          }
        }
        if (inside.find_char('(') < 0 && inside.n > 1u && inside.p[inside.n - 1u] == '*') {
          // Verify qualifiers + ident + optional int/long/char/short/__intN + *+
          uint32_t q = 0u;
          while (q < inside.n && inside.p[inside.n - 1u - q] == '*') ++q;
          Str ty_body = inside.slice(0u, inside.n - q).trim();
          if (ty_body.n > 0u && c_is_type_name(ty_body)) {
            uint32_t p = static_cast<uint32_t>(cl) + 1u;
            while (p < s.n && is_ws(s.p[p])) ++p;
            Str tail = s.slice(p, s.n);
            if (tail.starts_with_c("(unsigned __int64)")) {
              uint32_t after_pos = p + 18u;
              while (after_pos < s.n && is_ws(s.p[after_pos])) ++after_pos;
              Str after = s.slice(after_pos, s.n);
              bool allow = after.n > 0u;
              if (allow && after.p[0] == '(') {
                int32_t acl = match_paren(after, 0u);
                if (acl < 0 || !c_is_unary_expr(after.slice(0u, static_cast<uint32_t>(acl) + 1u))) allow = false;
                if (allow) {
                  Str a_in = after.slice(1u, static_cast<uint32_t>(acl)).trim();
                  if (starts_with_kw(a_in, "float") || starts_with_kw(a_in, "double")) allow = false;
                }
              }
              if (allow && is_ident_start(after.p[0])) {
                uint32_t k = 1u;
                while (k < after.n && is_word(after.p[k])) ++k;
                if (is_float_type(post_types.get(after.slice(0u, k)))) allow = false;
              }
              if (allow) {
                if (!out.push_str(a, s.slice(i, static_cast<uint32_t>(cl) + 1u))) return s;
                i = after_pos;
                changed = true;
                continue;
              }
            } else if (tail.starts_with_c("(uintptr_t)") || tail.starts_with_c("(intptr_t)")) {
              uint32_t cast_len = tail.starts_with_c("(uintptr_t)") ? 11u : 10u;
              uint32_t after_pos = p + cast_len;
              while (after_pos < s.n && is_ws(s.p[after_pos])) ++after_pos;
              Str after = s.slice(after_pos, s.n);
              if (is_safe_uintptr_strip_operand(after, post_types)) {
                if (!out.push_str(a, s.slice(i, static_cast<uint32_t>(cl) + 1u))) return s;
                i = after_pos;
                changed = true;
                continue;
              }
            }
          }
        }
      }
    }
    if (!out.push_ch(a, s.p[i++])) return s;
  }
  return changed ? out.view() : s;
}

// RE_W7_U64_CMP_BINOP
static Str apply_w7_u64_cmp_binop(VolatileArena& a, Str s, const StrMap& post_types) {
  StrBuf out{};
  bool changed = false;
  uint32_t i = 0u;
  while (i < s.n) {
    if (s.slice(i, s.n).starts_with_c("(unsigned __int64)")) {
      uint32_t p = i + 18u;
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p < s.n && s.p[p] == '(') {
        int32_t cl = s.find_char(')', p + 1u);
        if (cl > static_cast<int32_t>(p) + 1) {
          Str grp = s.slice(p, static_cast<uint32_t>(cl) + 1u);
          Str inner = s.slice(p + 1u, static_cast<uint32_t>(cl));
          bool has_cmp = (inner.find_char('(') < 0) &&
                         (inner.find_c("==") >= 0 || inner.find_c("!=") >= 0 ||
                          inner.find_c("<=") >= 0 || inner.find_c(">=") >= 0 ||
                          inner.find_char('<') >= 0 || inner.find_char('>') >= 0);
          if (has_cmp) {
            uint32_t q = static_cast<uint32_t>(cl) + 1u;
            while (q < s.n && is_ws(s.p[q])) ++q;
            if (q < s.n && (s.p[q] == '|' || s.p[q] == '^' || s.p[q] == '&' || s.p[q] == '+')) {
              char op = s.p[q++];
              while (q < s.n && is_ws(s.p[q])) ++q;
              if (q < s.n && is_ident_start(s.p[q])) {
                uint32_t is = q;
                while (q < s.n && is_word(s.p[q])) ++q;
                Str id = s.slice(is, q);
                uint32_t ii = c_int_info(post_types.get(id));
                if (ii != 0u && c_int_width(ii) == 64u && !c_int_signed(ii)) {
                  if (!out.push_str(a, grp) || !out.push_ch(a, ' ') || !out.push_ch(a, op) ||
                      !out.push_ch(a, ' ') || !out.push_str(a, id)) return s;
                  i = q;
                  changed = true;
                  continue;
                }
              }
            }
          }
        }
      }
    }
    if (!out.push_ch(a, s.p[i++])) return s;
  }
  return changed ? out.view() : s;
}

// RE_W7_U8_MASK
static Str apply_w7_u8_mask(VolatileArena& a, Str s) {
  StrBuf out{};
  bool changed = false;
  uint32_t i = 0u;
  while (i < s.n) {
    if (s.slice(i, s.n).starts_with_c("(unsigned __int8)")) {
      uint32_t p = i + 17u;
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p < s.n && s.p[p] == '(') {
        int32_t cl = s.find_char(')', p + 1u);
        if (cl > static_cast<int32_t>(p) + 1) {
          Str inner = s.slice(p + 1u, static_cast<uint32_t>(cl));
          if (inner.find_char('(') < 0) {
            bool has_lower_prec = false;
            int32_t amp = -1;
            for (int32_t k = static_cast<int32_t>(inner.n) - 1; k >= 0; --k) {
              char ic = inner.p[k];
              if (ic == '|' || ic == '^' || ic == '?' || ic == ':' || ic == ',' || ic == '=') {
                has_lower_prec = true;
                break;
              }
              if (ic == '&') {
                if (k > 0 && inner.p[k - 1] == '&') {
                  has_lower_prec = true;
                  break;
                }
                if (amp < 0) amp = k;
              }
            }
            if (!has_lower_prec && amp >= 0) {
              Str mask_s = inner.slice(static_cast<uint32_t>(amp) + 1u, inner.n).trim();
              uint64_t mv = 999ULL;
              if (mask_s.n > 0u && mask_s.n <= 4u && parse_plain_u64_dec_or_hex(mask_s, mv) && mv <= 255ULL) {
                if (!out.push_str(a, s.slice(p, static_cast<uint32_t>(cl) + 1u))) return s;
                i = static_cast<uint32_t>(cl) + 1u;
                changed = true;
                continue;
              }
            }
          }
        }
      }
    }
    if (!out.push_ch(a, s.p[i++])) return s;
  }
  return changed ? out.view() : s;
}

static bool has_const_kw_post(Str t) {
  if (t.empty()) return false;
  uint32_t p = 0u;
  while (p + 5u <= t.n) {
    int32_t at = t.find_c("const", p);
    if (at < 0) return false;
    uint32_t uat = static_cast<uint32_t>(at);
    bool lok = (uat == 0u || !is_word(t.p[uat - 1u]));
    bool rok = (uat + 5u == t.n || !is_word(t.p[uat + 5u]));
    if (lok && rok) return true;
    p = uat + 5u;
  }
  return false;
}

static void collect_const_vars_post(
    VolatileArena& a, Str sig_code, const AVec<StyleRec>& body, StrSet& const_vars) {
  // 1. Collect `const` parameter names from raw function signature
  int32_t lp = sig_code.find_char('(');
  int32_t rp = (lp >= 0) ? match_paren(sig_code, static_cast<uint32_t>(lp)) : -1;
  if (lp >= 0 && rp > lp + 1) {
    AVec<Str> params{};
    if (split_top(a, sig_code.slice(static_cast<uint32_t>(lp) + 1u, static_cast<uint32_t>(rp)), ',', params)) {
      for (uint32_t i = 0u; i < params.len; ++i) {
        Str prm = params[i].trim();
        if (!has_const_kw_post(prm)) continue;
        // Extract trailing identifier (before optional `[...]`)
        int32_t end = static_cast<int32_t>(prm.n);
        int32_t lb = prm.find_char('[');
        if (lb > 0) end = lb;
        while (end > 0 && is_ws(prm.p[end - 1])) --end;
        int32_t st = end;
        while (st > 0 && is_word(prm.p[st - 1])) --st;
        if (end > st && is_ident_start(prm.p[st])) {
          const_vars.add(a, prm.slice(static_cast<uint32_t>(st), static_cast<uint32_t>(end)));
        }
      }
    }
  }
  // 2. Collect `const` local declarations from body
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    if (!has_const_kw_post(r.code)) continue;
    int32_t cmt = r.code.find_c("//");
    Str s = (cmt >= 0) ? r.code.slice(0u, static_cast<uint32_t>(cmt)).trim() : r.code.trim();
    if (s.n < 8u || s.p[s.n - 1u] != ';') continue;
    s = s.slice(0u, s.n - 1u).trim();
    if (starts_with_kw(s, "return") || starts_with_kw(s, "if") || starts_with_kw(s, "while") ||
        starts_with_kw(s, "for") || starts_with_kw(s, "goto")) continue;
    // Split comma-separated declarators
    AVec<Str> parts{};
    if (!split_top(a, s, ',', parts)) continue;
    for (uint32_t k = 0u; k < parts.len; ++k) {
      Str it = parts[k].trim();
      int32_t depth = 0;
      for (uint32_t p = 0u; p < it.n; ++p) {
        char ch = it.p[p];
        if (ch == '(' || ch == '[' || ch == '{') ++depth;
        else if (ch == ')' || ch == ']' || ch == '}') --depth;
        else if (ch == '=' && depth == 0) { it = it.slice(0u, p).trim(); break; }
      }
      int32_t end = static_cast<int32_t>(it.n);
      int32_t lb = it.find_char('[');
      if (lb > 0) end = lb;
      while (end > 0 && is_ws(it.p[end - 1])) --end;
      int32_t st = end;
      while (st > 0 && is_word(it.p[st - 1])) --st;
      if (end > st && is_ident_start(it.p[st])) {
        Str nm = it.slice(static_cast<uint32_t>(st), static_cast<uint32_t>(end));
        if (!is_keyword(nm) && !is_type_word(nm) && !nm.eq_c("const")) {
          const_vars.add(a, nm);
        }
      }
    }
  }
}

static bool expr_uses_const_var_post(Str expr, const StrSet& const_vars) {
  Str e = strip_all_outer_parens(expr).trim();
  if (e.empty()) return false;
  if (e.p[0] == '&' && (e.n < 2u || e.p[1] != '&')) e = e.slice(1u, e.n).trim();
  if (e.empty() || !is_ident_start(e.p[0])) return false;
  uint32_t q = 0u;
  while (q < e.n && is_word(e.p[q])) ++q;
  return const_vars.has(e.slice(0u, q));
}

// Strip (void *) / (pthread_* *) casts on non-variadic call arguments (L5005-5038)
static Str strip_call_void_ptr_casts(VolatileArena& a, Str next,
                                     const StrMap& post_types, const StrMap& post_array_types,
                                     const StrSet& const_vars) {
  Str s = next;
  uint32_t pos = 0u;
  while (pos < s.n) {
    if (is_ident_start(s.p[pos]) && (pos == 0u || !is_word(s.p[pos - 1u]))) {
      uint32_t ns = pos;
      uint32_t p = pos + 1u;
      while (p < s.n && is_word(s.p[p])) ++p;
      Str fn_name = s.slice(ns, p);
      uint32_t q = p;
      while (q < s.n && is_ws(s.p[q])) ++q;
      if (q < s.n && s.p[q] == '(' &&
          !is_keyword(fn_name) && !is_type_word(fn_name) && !is_variadic_skip_fn(fn_name)) {
        int32_t cp = match_paren(s, q);
        if (cp > static_cast<int32_t>(q)) {
          AVec<Str> args_v{};
          if (!split_top(a, s.slice(q + 1u, static_cast<uint32_t>(cp)), ',', args_v)) return s;
          bool changed_v = false;
          bool is_pthread_fn = fn_name.starts_with_c("pthread_");
          for (uint32_t ai = 0u; ai < args_v.len; ++ai) {
            Str a_trim = args_v[ai].trim();
            Str rest_a{nullptr, 0u};
            bool has_rest = false;
            if (a_trim.starts_with_c("(void *)")) {
              rest_a = a_trim.slice(8u, a_trim.n).trim();
              has_rest = true;
            } else if (is_pthread_fn && a_trim.starts_with_c("(pthread_")) {
              uint32_t k = 9u;
              while (k < a_trim.n && ((a_trim.p[k] >= 'a' && a_trim.p[k] <= 'z') || a_trim.p[k] == '_')) ++k;
              if (k > 9u) {
                while (k < a_trim.n && is_ws(a_trim.p[k])) ++k;
                if (k + 1u < a_trim.n && a_trim.p[k] == '*' && a_trim.p[k + 1u] == ')') {
                  rest_a = a_trim.slice(k + 2u, a_trim.n).trim();
                  has_rest = true;
                }
              }
            }
            if (!has_rest) continue;
            Str unw_a = strip_outer_paren_once(rest_a);
            if (expr_uses_const_var_post(unw_a, const_vars)) continue;
            Str arg_t = infer_final_type(a, unw_a, post_types, post_array_types);
            if (has_const_kw_post(arg_t)) continue;
            bool ok_strip = (arg_t.n > 0u && arg_t.find_char('*') >= 0) ||
                            (is_pthread_fn && arg_t.n > 0u && c_int_width(c_int_info(arg_t)) == 64u);
            if (ok_strip) {
              args_v[ai] = ai > 0u ? str_concat2(a, str_c(" "), unw_a) : unw_a;
              changed_v = true;
            }
          }
          if (changed_v) {
            StrBuf sb{};
            if (!sb.push_str(a, s.slice(0u, q + 1u))) return s;
            for (uint32_t ai = 0u; ai < args_v.len; ++ai) {
              if (ai > 0u && !sb.push_ch(a, ',')) return s;
              if (!sb.push_str(a, args_v[ai])) return s;
            }
            if (!sb.push_str(a, s.slice(static_cast<uint32_t>(cp), s.n))) return s;
            s = sb.view();
            pos = q + 1u;
            continue;
          }
        }
      }
      pos = p;
      continue;
    }
    ++pos;
  }
  return s;
}

}  // namespace

// =====================================================================// C11-Safe `(T *)(uintptr_t)expr` -> `(T *)expr` & Immediate Single-Use Sub
// (Runs in BOTH reexecutable and non-reexecutable modes)
// =====================================================================
static Str strip_qual_prefix_post(Str t) {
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

static bool is_64bit_int_type_post(Str t) {
  t = strip_qual_prefix_post(t);
  if (t.n == 0u || is_float_type(t)) return false;
  if (is_intptr_type_name(t) || t.eq_c("size_t") || t.eq_c("ssize_t") ||
      t.eq_c("ptrdiff_t") || t.eq_c("unsigned long") || t.eq_c("long") ||
      t.eq_c("unsigned long long") || t.eq_c("long long")) {
    return true;
  }
  uint32_t info = c_int_info(t);
  return info != 0u && c_int_width(info) == 64u;
}

static bool is_ptr_or_array_type_post(Str t) {
  if (t.n == 0u) return false;
  return t.find_char('*') >= 0 || t.find_char('[') >= 0;
}

static bool is_safe_ptrcast_ident_post(const StrMap& types, const StrMap& arr_types,
                                       const StrSet& floats, Str name) {
  if (name.n == 0u || floats.has(name)) return false;
  if (name.eq_c("stack_ptr") || arr_types.has(name)) return true;
  Str t = types.get(name);
  if (t.n == 0u || is_float_type(t)) return false;
  return is_ptr_or_array_type_post(t) || is_64bit_int_type_post(t);
}

static bool is_any_int_or_ptr_ident_post(const StrMap& types, const StrMap& arr_types,
                                         const StrSet& floats, Str name) {
  if (name.n == 0u || floats.has(name)) return false;
  if (name.eq_c("stack_ptr") || arr_types.has(name)) return true;
  Str t = types.get(name);
  if (t.n == 0u || is_float_type(t)) return false;
  if (is_ptr_or_array_type_post(t) || is_64bit_int_type_post(t)) return true;
  return c_int_info(strip_qual_prefix_post(t)) != 0u;
}

static bool is_c_type_kw_post(Str w) {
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

static bool is_safe_ptrcast_u64_lit_post(Str lit, bool allow_zero) {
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
  for (uint32_t k = 0u; k < suf.n; ++k) {
    char c = suf.p[k];
    if (c != 'u' && c != 'U' && c != 'l' && c != 'L') return false;
  }
  if (suf.find_c("ll") >= 0 || suf.find_c("LL") >= 0) return true;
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

static bool ends_with_ptr_cast_post(Str pre) {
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

static bool match_addr_of_atom_post(Str s, uint32_t pos, uint32_t& end_out) {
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

static bool has_postfix_after_post(Str s, uint32_t pos) {
  while (pos < s.n && is_ws(s.p[pos])) ++pos;
  if (pos >= s.n) return false;
  char c = s.p[pos];
  if (c == '(' || c == '[' || c == '.' || c == '+' || c == '-') return true;
  return false;
}

static bool is_provably_ptr_expr_post(const StrMap& types, const StrMap& arr_types,
                                      const StrSet& floats, Str expr) {
  Str s = expr.trim();
  while (s.n >= 2u && s.p[0] == '(' && s.p[s.n - 1u] == ')') {
    int32_t d = 0;
    bool wraps_all = true;
    for (uint32_t k = 0u; k + 1u < s.n; ++k) {
      if (s.p[k] == '(') ++d;
      else if (s.p[k] == ')') {
        --d;
        if (d == 0) { wraps_all = false; break; }
      }
    }
    if (!wraps_all || d != 1) break;
    s = s.slice(1u, s.n - 1u).trim();
  }
  if (s.n == 0u) return false;

  if (s.starts_with_c("malloc") || s.starts_with_c("calloc") || s.starts_with_c("realloc")) {
    uint32_t fn_len = s.starts_with_c("realloc") ? 7u : 6u;
    uint32_t p = fn_len;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p < s.n && s.p[p] == '(') {
      int32_t cp = match_paren(s, p);
      if (cp >= 0 && static_cast<uint32_t>(cp) + 1u == s.n) return true;
    }
  }

  if (s.p[0] == '&') {
    uint32_t p = 1u;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p < s.n && is_ident_start(s.p[p])) {
      while (p < s.n && is_word(s.p[p])) ++p;
      uint32_t q = p;
      while (q < s.n && is_ws(s.p[q])) ++q;
      if (q < s.n && s.p[q] == '[') {
        uint32_t r = q + 1u;
        while (r < s.n && s.p[r] != ']') ++r;
        if (r > q + 1u && r < s.n && s.p[r] == ']') {
          p = r + 1u;
          while (p < s.n && is_ws(s.p[p])) ++p;
          if (p == s.n) return true;
        }
      } else if (q == s.n) {
        return true;
      }
    }
  }

  if (is_ident_exact(s)) {
    if (floats.has(s)) return false;
    if (arr_types.has(s)) return true;
    Str t = types.get(s);
    return t.n > 0u && !is_float_type(t) && t.find_char('*') >= 0 && t.find_c("(*)") < 0;
  }
  return false;
}

static bool is_safe_ptrcast_paren_expr_post(const StrMap& types, const StrMap& arr_types,
                                            const StrSet& floats, Str inner, uint32_t rec_depth) {
  if (rec_depth > 3u) return false;
  inner = inner.trim();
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
  if (is_provably_ptr_expr_post(types, arr_types, floats, inner)) return true;

  uint32_t addr_e = 0u;
  if (match_addr_of_atom_post(inner, 0u, addr_e) && addr_e == inner.n) return true;

  if (is_ident_start(inner.p[0])) {
    uint32_t k = 0u;
    while (k < inner.n && is_word(inner.p[k])) ++k;
    if (k == inner.n) return is_safe_ptrcast_ident_post(types, arr_types, floats, inner);
  } else if (is_digit(inner.p[0])) {
    uint32_t k = 0u;
    while (k < inner.n && is_word(inner.p[k])) ++k;
    if (k == inner.n) return is_safe_ptrcast_u64_lit_post(inner, true);
  }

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

  bool has_64bit_top = false;
  bool after_top_shift = false;
  int32_t depth = 0;
  uint32_t i = 0u;
  bool expect_operand = true;
  while (i < inner.n) {
    if (is_ws(inner.p[i])) { ++i; continue; }
    char c = inner.p[i];
    if (c == '(') {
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
        if (ends_with_ptr_cast_post(inner.slice(i, static_cast<uint32_t>(cl) + 1u))) {
          is_cast_tok = true;
          cast_is_ptr = true;
        } else {
          Str st = strip_qual_prefix_post(sub);
          if (is_float_type(st)) return false;
          if (is_64bit_int_type_post(st)) {
            is_cast_tok = true;
            cast_is_64 = true;
          } else if (c_int_info(st) != 0u) {
            is_cast_tok = true;
          }
        }
      }
      if (is_cast_tok && expect_operand) {
        if (depth == 0 && !cast_is_64 && !cast_is_ptr && i == 0u) return false;
        if (depth == 0 && !after_top_shift && (cast_is_64 || cast_is_ptr)) has_64bit_top = true;
        i = static_cast<uint32_t>(cl) + 1u;
        expect_operand = true;
        continue;
      }
      if (depth == 0 && !after_top_shift && is_safe_ptrcast_paren_expr_post(types, arr_types, floats, sub, rec_depth + 1u)) {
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
      if (q < inner.n && inner.p[q] == '(') return false;
      if (is_c_type_kw_post(id)) return false;
      if (!is_any_int_or_ptr_ident_post(types, arr_types, floats, id)) return false;
      if (depth == 0 && !after_top_shift && is_safe_ptrcast_ident_post(types, arr_types, floats, id)) has_64bit_top = true;
      expect_operand = false;
      continue;
    }
    if (is_digit(c)) {
      uint32_t s0 = i;
      while (i < inner.n && is_word(inner.p[i])) ++i;
      Str lit = inner.slice(s0, i);
      bool is_hex_l = lit.n >= 2u && lit.p[0] == '0' && (lit.p[1] == 'x' || lit.p[1] == 'X');
      for (uint32_t k = is_hex_l ? 2u : 0u; k < lit.n; ++k) {
        char lc = lit.p[k];
        if (!is_hex_l && (lc == 'e' || lc == 'E' || lc == 'f' || lc == 'F')) return false;
        if (is_hex_l && (lc == 'p' || lc == 'P')) return false;
      }
      if (depth == 0 && !after_top_shift && is_safe_ptrcast_u64_lit_post(lit, false)) has_64bit_top = true;
      expect_operand = false;
      continue;
    }
    if (c == '*' && expect_operand) return false;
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

static bool ends_with_fn_ptr_cast_post(Str pre) {
  uint32_t end = pre.n;
  while (end > 0u && is_ws(pre.p[end - 1u])) --end;
  if (end < 8u || pre.p[end - 1u] != ')') return false;
  int32_t d = 1;
  int32_t open = -1;
  for (int32_t k = static_cast<int32_t>(end) - 2; k >= 0; --k) {
    char c = pre.p[k];
    if (c == ')') ++d;
    else if (c == '(') {
      --d;
      if (d == 0) { open = k; break; }
    }
  }
  if (open < 0) return false;
  uint32_t bef = static_cast<uint32_t>(open);
  while (bef > 0u && is_ws(pre.p[bef - 1u])) --bef;
  if (bef > 0u) {
    char bc = pre.p[bef - 1u];
    if (is_word(bc) || bc == ')' || bc == ']' || bc == '.') return false;
    if (bc == '>' && bef >= 2u && pre.p[bef - 2u] == '-') return false;
  }
  Str inside = pre.slice(static_cast<uint32_t>(open) + 1u, end - 1u).trim();
  if (inside.n < 6u) return false;
  for (uint32_t k = 0u; k < inside.n; ++k) {
    char c = inside.p[k];
    if (c == ';' || c == '=' || c == '{' || c == '}') return false;
  }
  // Match `<ret> (*)(<args>)`
  int32_t star_lp = -1;
  for (uint32_t k = 0u; k < inside.n; ++k) {
    if (inside.p[k] == '(') {
      uint32_t q = k + 1u;
      while (q < inside.n && is_ws(inside.p[q])) ++q;
      if (q < inside.n && inside.p[q] == '*') {
        ++q;
        while (q < inside.n && is_ws(inside.p[q])) ++q;
        if (q < inside.n && is_ident_start(inside.p[q])) {
          while (q < inside.n && is_word(inside.p[q])) ++q;
          while (q < inside.n && is_ws(inside.p[q])) ++q;
        }
        if (q < inside.n && inside.p[q] == ')') {
          uint32_t r = q + 1u;
          while (r < inside.n && is_ws(inside.p[r])) ++r;
          if (r < inside.n && inside.p[r] == '(') {
            int32_t arg_cp = match_paren(inside, r);
            if (arg_cp >= 0 && static_cast<uint32_t>(arg_cp) + 1u == inside.n) {
              star_lp = static_cast<int32_t>(k);
              break;
            }
          }
        }
      }
    }
  }
  if (star_lp <= 0) return false;
  Str ret_ty = inside.slice(0u, static_cast<uint32_t>(star_lp)).trim();
  if (ret_ty.empty() || !is_ident_start(ret_ty.p[0])) return false;
  return true;
}

static bool is_fn_ptr_safe_expr_post(Str expr, const StrMap& types, const StrMap& arr_types,
                                    const StrSet& floats, const StrSet* decl_fn_names) {
  Str s = expr.trim();
  while (s.n >= 2u && s.p[0] == '(' && s.p[s.n - 1u] == ')') {
    int32_t d = 0;
    bool wraps = true;
    for (uint32_t k = 0u; k + 1u < s.n; ++k) {
      if (s.p[k] == '(') ++d;
      else if (s.p[k] == ')') { --d; if (d == 0) { wraps = false; break; } }
    }
    if (!wraps || d != 1) break;
    s = s.slice(1u, s.n - 1u).trim();
  }
  if (s.empty()) return false;
  if (s.eq_c("NULL")) return true;
  if (s.p[0] == '0') {
    bool ok_z = true;
    for (uint32_t k = 1u; k < s.n; ++k) {
      char c = s.p[k];
      if (c != 'u' && c != 'U' && c != 'l' && c != 'L') { ok_z = false; break; }
    }
    if (ok_z) return true;
  }
  if (s.p[0] == '&') {
    uint32_t p = 1u;
    while (p < s.n && is_ws(s.p[p])) ++p;
    Str fn = s.slice(p, s.n).trim();
    if (!is_ident_exact(fn)) return false;
    if (types.has(fn) || arr_types.has(fn) || floats.has(fn)) return false;
    if (fn.starts_with_c("global_") || fn.starts_with_c("g_") || fn.starts_with_c("stack_buf")) {
      return false;
    }
    if (fn.starts_with_c("sub_") && fn.n > 4u) {
      bool all_h = true;
      for (uint32_t k = 4u; k < fn.n; ++k) {
        if (!is_hex(fn.p[k])) { all_h = false; break; }
      }
      if (all_h) return true;
    }
    if (decl_fn_names && decl_fn_names->has(fn)) return true;
  }
  return false;
}

static bool is_known_ptr_ret_fn_r19_post(Str fn) {
  static const char* const kKnownPtrRetFns[] = {
    "malloc", "calloc", "realloc", "mmap", "mmap64", "shmat", "sbrk",
    "dlsym", "dlopen", "fopen", "fdopen", "freopen", "opendir",
    "getenv", "strerror", "__errno_location", "__error"
  };
  for (uint32_t i = 0u; i < 17u; ++i) {
    if (fn.eq_c(kKnownPtrRetFns[i])) return true;
  }
  return false;
}

static bool is_strict_64bit_int_ret_r19_post(Str raw) {
  Str t = raw.trim();
  for (;;) {
    if (starts_with_kw(t, "extern")) { t = t.slice(6u, t.n).trim(); continue; }
    if (starts_with_kw(t, "static")) { t = t.slice(6u, t.n).trim(); continue; }
    if (starts_with_kw(t, "inline")) { t = t.slice(6u, t.n).trim(); continue; }
    if (starts_with_kw(t, "__inline")) { t = t.slice(8u, t.n).trim(); continue; }
    if (starts_with_kw(t, "__inline__")) { t = t.slice(10u, t.n).trim(); continue; }
    if (starts_with_kw(t, "const")) { t = t.slice(5u, t.n).trim(); continue; }
    if (starts_with_kw(t, "volatile")) { t = t.slice(8u, t.n).trim(); continue; }
    if (starts_with_kw(t, "restrict")) { t = t.slice(8u, t.n).trim(); continue; }
    break;
  }
  if (t.empty()) return false;
  if (t.eq_c("uint64") || t.eq_c("uint64_t") || t.eq_c("int64_t") || t.eq_c("int64") ||
      t.eq_c("uintptr_t") || t.eq_c("intptr_t") || t.eq_c("size_t") || t.eq_c("ssize_t") ||
      t.eq_c("long") || t.eq_c("__int64")) {
    return true;
  }
  char buf[32];
  uint32_t bn = 0u;
  bool prev_ws = false;
  for (uint32_t i = 0u; i < t.n; ++i) {
    if (is_ws(t.p[i])) {
      if (!prev_ws && bn > 0u) {
        if (bn >= 31u) return false;
        buf[bn++] = ' ';
      }
      prev_ws = true;
    } else {
      if (bn >= 31u) return false;
      buf[bn++] = t.p[i];
      prev_ws = false;
    }
  }
  Str norm{buf, bn};
  return norm.eq_c("unsigned long") || norm.eq_c("long long") ||
         norm.eq_c("unsigned long long") || norm.eq_c("unsigned __int64");
}

static void collect_decl_fn_ptr_or_u64_ret_r19_post(
    VolatileArena& a, const AVec<StyleRec>& all_input_recs,
    StrSet& out_ptr_or_u64_ret, bool& oom) {
  for (uint32_t ri = 0u; ri < all_input_recs.len; ++ri) {
    const StyleRec& ir = all_input_recs[ri];
    if (ir.removed() || ir.blank() || ir.indent != 0) continue;
    Str tr0 = ir.code.trim();
    if (tr0.empty() || tr0.p[0] == '#' || starts_with_kw(tr0, "typedef")) continue;
    if (tr0.find_c("(*") >= 0 || tr0.find_c("( *") >= 0) continue;
    int32_t lp0 = tr0.find_char('(');
    if (lp0 <= 0) continue;
    uint32_t b0 = static_cast<uint32_t>(lp0);
    while (b0 > 0u && is_ws(tr0.p[b0 - 1u])) --b0;
    if (b0 == 0u || !is_word(tr0.p[b0 - 1u])) continue;
    uint32_t s0 = b0;
    while (s0 > 0u && is_word(tr0.p[s0 - 1u])) --s0;
    Str fn0 = tr0.slice(s0, b0);
    if (fn0.empty() || is_keyword(fn0) || is_type_word(fn0)) continue;
    Str ret_pre = tr0.slice(0u, s0).trim();
    if (ret_pre.empty()) continue;
    bool ok_ret = (ret_pre.p[ret_pre.n - 1u] == '*') || is_strict_64bit_int_ret_r19_post(ret_pre);
    if (ok_ret) {
      if (!out_ptr_or_u64_ret.add(a, fn0)) { oom = true; return; }
    }
  }
}

static Str strip_ptrcast_uintptr_post(VolatileArena& a, Str s,
                                      const StrMap& types, const StrMap& arr_types,
                                      const StrSet& floats,
                                      const StrSet* decl_fn_names = nullptr,
                                      const StrSet* decl_fn_ptr_or_u64_ret = nullptr) {
  if (s.find_c("(uintptr_t)") < 0) return s;
  StrBuf sb{};
  bool changed = false;
  uint32_t i = 0u;
  while (i < s.n) {
    if (i + 11u <= s.n && bytes_eq(s.p + i, "(uintptr_t)", 11u)) {
      bool is_obj_cast = ends_with_ptr_cast_post(sb.view());
      bool is_fn_cast = !is_obj_cast && ends_with_fn_ptr_cast_post(sb.view());
      if (is_obj_cast || is_fn_cast) {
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
          if (depth == 0 && !has_postfix_after_post(s, q)) {
            Str inner = s.slice(p + 1u, q - 1u);
            if (is_obj_cast) {
              if (is_safe_ptrcast_paren_expr_post(types, arr_types, floats, inner, 0u)) {
                can_strip = true;
              }
            } else if (is_fn_ptr_safe_expr_post(inner, types, arr_types, floats, decl_fn_names)) {
              can_strip = true;
            }
          }
        } else if (p < s.n && s.p[p] == '&') {
          uint32_t ae = 0u;
          if (match_addr_of_atom_post(s, p, ae) && !has_postfix_after_post(s, ae)) {
            if (is_obj_cast) {
              can_strip = true;
            } else if (is_fn_ptr_safe_expr_post(s.slice(p, ae), types, arr_types, floats, decl_fn_names)) {
              can_strip = true;
            }
          }
        } else if (p < s.n && is_ident_start(s.p[p])) {
          uint32_t ae = p;
          while (ae < s.n && is_word(s.p[ae])) ++ae;
          Str id_tok = s.slice(p, ae);
          if (!has_postfix_after_post(s, ae)) {
            if (is_obj_cast) {
              if (is_safe_ptrcast_ident_post(types, arr_types, floats, id_tok)) {
                can_strip = true;
              }
            } else if (is_fn_ptr_safe_expr_post(id_tok, types, arr_types, floats, decl_fn_names)) {
              can_strip = true;
            }
          } else if (is_obj_cast) {
            uint32_t call_lp = ae;
            while (call_lp < s.n && is_ws(s.p[call_lp])) ++call_lp;
            if (call_lp < s.n && s.p[call_lp] == '(') {
              int32_t call_rp = match_paren(s, call_lp);
              if (call_rp > static_cast<int32_t>(call_lp) &&
                  !has_postfix_after_post(s, static_cast<uint32_t>(call_rp) + 1u) &&
                  !types.has(id_tok) && !arr_types.has(id_tok) && !floats.has(id_tok) &&
                  (is_known_ptr_ret_fn_r19_post(id_tok) ||
                   (decl_fn_ptr_or_u64_ret && decl_fn_ptr_or_u64_ret->has(id_tok)))) {
                can_strip = true;
              }
            }
          }
        } else if (p < s.n && is_digit(s.p[p])) {
          uint32_t ae = p;
          while (ae < s.n && is_word(s.p[ae])) ++ae;
          if ((ae >= s.n || s.p[ae] != '.') && !has_postfix_after_post(s, ae)) {
            if (is_obj_cast) {
              if (is_safe_ptrcast_u64_lit_post(s.slice(p, ae), true)) {
                can_strip = true;
              }
            } else if (is_fn_ptr_safe_expr_post(s.slice(p, ae), types, arr_types, floats, decl_fn_names)) {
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
    }
    if (!sb.push_ch(a, s.p[i])) return s;
    ++i;
  }
  return changed ? sb.view() : s;
}

static bool match_x_plus_one_expr(Str rhs, Str x) {
  rhs = rhs.trim();
  if (rhs.n < x.n + 2u) return false;
  if (!bytes_eq(rhs.p, x.p, x.n)) return false;
  uint32_t p = x.n;
  while (p < rhs.n && is_ws(rhs.p[p])) ++p;
  if (p >= rhs.n || rhs.p[p] != '+') return false;
  ++p;
  while (p < rhs.n && is_ws(rhs.p[p])) ++p;
  Str one = rhs.slice(p, rhs.n).trim();
  return one.eq_c("1") || one.eq_c("1u") || one.eq_c("1U") ||
         one.eq_c("1ul") || one.eq_c("1UL") || one.eq_c("1ull") || one.eq_c("1ULL");
}

static bool parse_signed_int_imm_fitting_type(Str imm, uint32_t int_info, bool& is_neg_out, uint64_t& mag_out) {
  imm = imm.trim();
  if (imm.n == 0u || int_info == 0u) return false;
  uint32_t width = c_int_width(int_info);
  bool is_signed = c_int_signed(int_info);
  if (width != 8u && width != 16u && width != 32u && width != 64u) return false;

  bool neg = false;
  uint32_t p = 0u;
  if (imm.p[0] == '-') {
    if (!is_signed) return false; // negative literal into unsigned type changes sign/value
    neg = true;
    p = 1u;
    while (p < imm.n && is_ws(imm.p[p])) ++p;
  }
  if (p >= imm.n || !is_digit(imm.p[p])) return false;

  uint32_t num_s = p;
  bool is_hex_l = false;
  if (p + 2u <= imm.n && imm.p[p] == '0' && (imm.p[p + 1u] == 'x' || imm.p[p + 1u] == 'X')) {
    is_hex_l = true;
    p += 2u;
    if (p >= imm.n || !is_hex(imm.p[p])) return false;
    while (p < imm.n && is_hex(imm.p[p])) ++p;
  } else {
    while (p < imm.n && is_digit(imm.p[p])) ++p;
  }
  uint32_t num_e = p;
  Str suf = imm.slice(num_e, imm.n);
  bool suf_unsigned = false;
  for (uint32_t k = 0u; k < suf.n; ++k) {
    char c = suf.p[k];
    if (c == 'u' || c == 'U') suf_unsigned = true;
    else if (c != 'l' && c != 'L') return false;
  }
  if (neg && suf_unsigned) return false;

  uint64_t val = 0ULL;
  uint32_t ds = is_hex_l ? (num_s + 2u) : num_s;
  uint64_t base = is_hex_l ? 16ULL : 10ULL;
  for (uint32_t k = ds; k < num_e; ++k) {
    uint64_t d = 0ULL;
    char c = imm.p[k];
    if (c >= '0' && c <= '9') d = static_cast<uint64_t>(c - '0');
    else if (c >= 'a' && c <= 'f') d = static_cast<uint64_t>(c - 'a' + 10);
    else if (c >= 'A' && c <= 'F') d = static_cast<uint64_t>(c - 'A' + 10);
    else return false;
    if (val > (0xFFFFFFFFFFFFFFFFULL - d) / base) return false;
    val = val * base + d;
  }

  if (!is_signed) {
    if (width == 8u && val > 0xFFULL) return false;
    if (width == 16u && val > 0xFFFFULL) return false;
    if (width == 32u && val > 0xFFFFFFFFULL) return false;
    if (val > 2147483647ULL && !suf_unsigned) return false;
    if (width == 64u && val >= 0x80000000ULL && suf.find_c("ll") < 0 && suf.find_c("LL") < 0) return false;
    if (width == 32u && (suf.find_c("ll") >= 0 || suf.find_c("LL") >= 0)) return false;
  } else {
    if (!neg) {
      if (width == 8u && val > 127ULL) return false;
      if (width == 16u && val > 32767ULL) return false;
      if (width == 32u && val > 2147483647ULL) return false;
      if (width == 64u && val > 9223372036854775807ULL) return false;
    } else {
      if (width == 8u && val > 128ULL) return false;
      if (width == 16u && val > 32768ULL) return false;
      if (width == 32u && val > 2147483648ULL) return false;
      if (width == 64u && val > 9223372036854775807ULL) return false;
    }
  }
  is_neg_out = neg;
  mag_out = val;
  return true;
}

static bool is_dead_after_loop_safe(StyleCtx& ctx, const AVec<StyleRec>& body, const AVec<uint32_t>& cur,
                                    uint32_t def_cur_idx, uint32_t use_cur_idx,
                                    Str name, int32_t body_indent, bool has_goto_or_label) {
  // Check total mentions across ALL live non-decl lines + decl initializers in body
  uint32_t def_bi = cur[def_cur_idx];
  uint32_t use_bi = cur[use_cur_idx];
  bool mentioned_elsewhere = false;
  bool mentioned_after = false;
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    if (bi == def_bi || bi == use_bi) continue;
    if (r.is_decl()) {
      ParsedDecl d = parse_decl(r.code);
      if (d.valid && d.name.eq(name)) {
        if (d.has_init && c_count_ident(d.init, name) > 0u) {
          mentioned_elsewhere = true;
        }
        continue;
      }
      if (c_count_ident(r.code, name) > 0u) mentioned_elsewhere = true;
      continue;
    }
    if (c_count_ident(r.code, name) > 0u) {
      mentioned_elsewhere = true;
      if (bi > use_bi) mentioned_after = true;
    }
  }
  // Case 1: Only mentioned at def and use in entire function -> unconditionally dead even with loops/gotos
  if (!mentioned_elsewhere) return true;

  // Case 2: Top-level straight-line (not inside any loop/block) with no gotos/labels and no mentions after use
  int32_t ind = body[use_bi].indent;
  if (!has_goto_or_label && ind == body_indent && !mentioned_after) return true;

  // Case 3: Unconditional straight-line overwrite or return in the same block before any branch/label/read
  for (uint32_t k = use_cur_idx + 1u; k < cur.len; ++k) {
    const StyleRec& n = body[cur[k]];
    if (n.removed() || n.blank()) continue;
    if (n.indent != ind) return false;
    if (is_label_code(n.code) || starts_with_kw(n.code, "case") || starts_with_kw(n.code, "default")) return false;
    if (n.code.find_char('{') >= 0 || n.code.find_char('}') >= 0) return false;
    if (style_hidden_entry(ctx, body) && may_reach_hidden_entry(n.code)) return false;
    if (starts_with_kw(n.code, "return")) return c_count_ident(n.code, name) == 0u;
    if (!is_simple_stmt_post(n)) return false;
    AssignPair ap = c_parse_assign(n.code);
    if (ap.valid && ap.lhs.eq(name)) return c_count_ident(ap.rhs, name) == 0u;
    if (c_count_ident(n.code, name) > 0u) return false;
  }
  return !has_goto_or_label && ind == body_indent;
}

static bool match_simple_if_eq_v(Str code, Str v, Str& prefix_out, Str& suffix_out) {
  // Match `if (<lhs> == v)` / `if (<lhs> != v)` / `if (v == <rhs>)` / `if (v != <rhs>)`
  // with optional trailing ` {`
  if (!starts_with_kw(code, "if")) return false;
  uint32_t p = 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  int32_t depth = 1;
  uint32_t q = p + 1u;
  while (q < code.n && depth > 0) {
    if (code.p[q] == '(') ++depth;
    else if (code.p[q] == ')') --depth;
    ++q;
  }
  if (depth != 0) return false;
  uint32_t cond_s = p + 1u;
  uint32_t cond_e = q - 1u;
  Str cond = code.slice(cond_s, cond_e);
  if (c_count_ident(cond, v) != 1u) return false;
  if (cond.find_c("&&") >= 0 || cond.find_c("||") >= 0 || cond.find_char('?') >= 0 || cond.find_char(',') >= 0) {
    return false;
  }
  // Find top-level `==` or `!=`
  int32_t op_pos = -1;
  int32_t cd = 0;
  for (uint32_t k = 0u; k + 1u < cond.n; ++k) {
    if (cond.p[k] == '(') ++cd;
    else if (cond.p[k] == ')') --cd;
    else if (cd == 0 && (cond.p[k] == '=' || cond.p[k] == '!') && cond.p[k + 1u] == '=') {
      if (op_pos >= 0) return false; // multiple top-level ==/!=
      op_pos = static_cast<int32_t>(k);
      ++k;
    }
  }
  if (op_pos < 0) return false;
  Str lhs = cond.slice(0u, static_cast<uint32_t>(op_pos)).trim();
  Str rhs = cond.slice(static_cast<uint32_t>(op_pos) + 2u, cond.n).trim();
  if (rhs.eq(v) && lhs.n > 0u) {
    uint32_t rhs_start = cond_s + static_cast<uint32_t>(op_pos) + 2u;
    while (rhs_start < cond_e && is_ws(code.p[rhs_start])) ++rhs_start;
    uint32_t rhs_end = rhs_start + v.n;
    prefix_out = code.slice(0u, rhs_start);
    suffix_out = code.slice(rhs_end, code.n);
    return true;
  }
  if (lhs.eq(v) && rhs.n > 0u) {
    uint32_t lhs_start = cond_s;
    while (lhs_start < cond_e && is_ws(code.p[lhs_start])) ++lhs_start;
    uint32_t lhs_end = lhs_start + v.n;
    prefix_out = code.slice(0u, lhs_start);
    suffix_out = code.slice(lhs_end, code.n);
    return true;
  }
  return false;
}


static bool is_i32_type_post(Str t) {
  Str q = strip_qual_prefix_post(t);
  return q.eq_c("int") || q.eq_c("int32_t") || q.eq_c("signed int");
}

static bool is_any_32bit_int_type_post(Str t) {
  Str q = strip_qual_prefix_post(t);
  return q.eq_c("uint32_t") || q.eq_c("uint32") || q.eq_c("unsigned int") ||
         q.eq_c("int32_t") || q.eq_c("int") || q.eq_c("signed int");
}

static bool is_const_qualified_post(Str t) {
  if (t.empty()) return false;
  uint32_t p = 0u;
  while (p + 5u <= t.n) {
    int32_t at = t.find_c("const", p);
    if (at < 0) return false;
    uint32_t uat = static_cast<uint32_t>(at);
    bool lok = (uat == 0u || !is_word(t.p[uat - 1u]));
    bool rok = (uat + 5u == t.n || !is_word(t.p[uat + 5u]));
    if (lok && rok) return true;
    p = uat + 5u;
  }
  return false;
}

static bool is_nonconst_obj_ptr_type_post(Str t) {
  if (t.empty() || t.find_char('*') < 0) return false;
  if (t.find_c("(*)") >= 0 || t.find_c("(* ") >= 0) return false;
  if (is_const_qualified_post(t)) return false;
  return true;
}

static bool is_variadic_call_name_post(Str fn) {
  return is_variadic_skip_fn(fn) ||
         fn.eq_c("printf") || fn.eq_c("fprintf") || fn.eq_c("sprintf") || fn.eq_c("snprintf") ||
         fn.eq_c("vprintf") || fn.eq_c("vfprintf") || fn.eq_c("vsprintf") || fn.eq_c("vsnprintf") ||
         fn.eq_c("scanf") || fn.eq_c("fscanf") || fn.eq_c("sscanf") ||
         fn.eq_c("open") || fn.eq_c("fcntl") || fn.eq_c("ioctl") || fn.eq_c("syslog") ||
         fn.eq_c("execl") || fn.eq_c("execlp") || fn.eq_c("execle");
}

// Parse multi-declarator declaration lines (e.g. `uint32_t a = 0, b = 1;`, `int *p, *q;`, `uint64 buf[8] = {0};`)
// so types/arr_types/floats are complete even when declarations are grouped on one line.
static void collect_decl_line_types_post(
    VolatileArena& a, Str code, StrMap& types, StrMap& arr_types, StrSet& floats, StrSet& local_vars) {
  // Strip trailing `// ...` comment
  int32_t cmt = code.find_c("//");
  Str s = (cmt >= 0) ? code.slice(0u, static_cast<uint32_t>(cmt)).trim() : code.trim();
  if (s.n < 3u || s.p[s.n - 1u] != ';') return;
  s = s.slice(0u, s.n - 1u).trim();
  // Skip control keywords / statements
  if (starts_with_kw(s, "return") || starts_with_kw(s, "goto") || starts_with_kw(s, "if") ||
      starts_with_kw(s, "while") || starts_with_kw(s, "for") || starts_with_kw(s, "switch") ||
      starts_with_kw(s, "else") || starts_with_kw(s, "do") || starts_with_kw(s, "break") ||
      starts_with_kw(s, "continue") || starts_with_kw(s, "case") || starts_with_kw(s, "default")) {
    return;
  }
  // Parse leading type tokens (qualifiers + base type)
  uint32_t p = 0u;
  uint32_t type_end = 0u;
  uint32_t tok_cnt = 0u;
  bool saw_struct = false;
  while (p < s.n) {
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || !is_ident_start(s.p[p])) break;
    uint32_t ts = p;
    while (p < s.n && is_word(s.p[p])) ++p;
    Str tok = s.slice(ts, p);
    bool is_ty = is_type_word(tok) || tok.eq_c("const") || tok.eq_c("volatile") ||
                 tok.eq_c("static") || tok.eq_c("register") || tok.eq_c("struct") ||
                 tok.eq_c("unsigned") || tok.eq_c("signed") || tok.eq_c("uint64") ||
                 tok.eq_c("uint32") || tok.eq_c("uint128") || tok.eq_c("uintptr_t") ||
                 tok.eq_c("size_t") || tok.eq_c("ssize_t") || tok.eq_c("bool") ||
                 tok.starts_with_c("hex_s_");
    if (saw_struct) {
      is_ty = true;
      saw_struct = false;
    } else if (tok.eq_c("struct")) {
      saw_struct = true;
    }
    if (!is_ty) { p = ts; break; }
    type_end = p;
    ++tok_cnt;
  }
  if (tok_cnt == 0u || type_end >= s.n) return;
  Str base_t = s.slice(0u, type_end).trim();
  Str rest = s.slice(type_end, s.n).trim();
  if (rest.empty()) return;

  AVec<Str> parts{};
  if (!split_top(a, rest, ',', parts)) return;
  for (uint32_t i = 0u; i < parts.len; ++i) {
    Str item = parts[i].trim();
    if (item.empty()) continue;
    // Strip initializer `= ...` at depth 0
    int32_t depth = 0;
    for (uint32_t k = 0u; k < item.n; ++k) {
      char ch = item.p[k];
      if (ch == '(' || ch == '[' || ch == '{') ++depth;
      else if (ch == ')' || ch == ']' || ch == '}') --depth;
      else if (ch == '=' && depth == 0) {
        item = item.slice(0u, k).trim();
        break;
      }
    }
    uint32_t stars = 0u;
    uint32_t q = 0u;
    while (q < item.n) {
      while (q < item.n && is_ws(item.p[q])) ++q;
      if (q < item.n && item.p[q] == '*') { ++stars; ++q; continue; }
      if (q + 5u <= item.n && item.slice(q, q + 5u).eq_c("const") &&
          (q + 5u == item.n || !is_word(item.p[q + 5u]))) {
        q += 5u;
        continue;
      }
      break;
    }
    if (q >= item.n || !is_ident_start(item.p[q])) continue;
    uint32_t ns = q;
    while (q < item.n && is_word(item.p[q])) ++q;
    Str name = item.slice(ns, q);
    while (q < item.n && is_ws(item.p[q])) ++q;
    bool is_arr = (q < item.n && item.p[q] == '[');

    Str full_t = base_t;
    if (stars > 0u) {
      StrBuf tb{};
      if (!tb.push_str(a, base_t)) return;
      if (!tb.push_ch(a, ' ')) return;
      for (uint32_t st = 0u; st < stars; ++st) {
        if (!tb.push_ch(a, '*')) return;
      }
      full_t = tb.view();
    }
    if (is_arr) {
      if (!arr_types.get(name).n) arr_types.set(a, name, full_t);
    } else {
      if (!types.get(name).n) types.set(a, name, full_t);
      local_vars.add(a, name);
      if (stars == 0u && is_float_type(full_t)) floats.add(a, name);
    }
  }
}

// Strict integer-only expression verifier for stripping outer `(uint32_t)(rhs)` on assignment to 32-bit int.
// Rejects float/double, pointers, arrays, string literals, unary `&`, calls, and member accesses.
static bool is_pure_int_rhs_for_u32_assign_post(
    Str expr, const StrMap& types, const StrMap& arr_types, const StrSet& floats) {
  Str s = expr.trim();
  if (s.empty() || s.find_c("__hex_lit_") >= 0) return false;
  // Reject string/char literals, member access, or float literals
  for (uint32_t i = 0u; i < s.n; ++i) {
    char ch = s.p[i];
    if (ch == '"' || ch == '\'') return false;
    if (ch == '-' && i + 1u < s.n && s.p[i + 1u] == '>') return false;
    if (ch == '.') return false;
    if (ch == '&') {
      if (i + 1u < s.n && s.p[i + 1u] == '&') { ++i; continue; }
      // Check if unary address-of `&obj` (prev non-ws is not an operand)
      int32_t prev = static_cast<int32_t>(i) - 1;
      while (prev >= 0 && is_ws(s.p[prev])) --prev;
      if (prev < 0 || (!is_word(s.p[prev]) && s.p[prev] != ')' && s.p[prev] != ']')) return false;
    }
  }
  // Scan tokens: reject float/double casts/vars, pointer casts `*(float *)`/`(T *)`, function calls, and bare ptr/arr vars
  uint32_t p = 0u;
  while (p < s.n) {
    if (s.p[p] == '(') {
      int32_t cp = match_paren(s, p);
      if (cp < 0) return false;
      Str inside = s.slice(p + 1u, static_cast<uint32_t>(cp)).trim();
      if (inside.find_char('*') >= 0) {
        // Only allow integer dereference `*(int_type *)...` (must be preceded by `*`)
        int32_t prev = static_cast<int32_t>(p) - 1;
        while (prev >= 0 && is_ws(s.p[prev])) --prev;
        if (prev < 0 || s.p[prev] != '*') return false;
        // Reject pointer-to-pointer `**`, `float *`, `double *`, `void *`
        if (inside.find_c("**") >= 0 || inside.find_c("float") >= 0 ||
            inside.find_c("double") >= 0 || inside.find_c("void") >= 0) {
          return false;
        }
        // Skip the deref address expression safely (its result is an integer!)
        uint32_t after = static_cast<uint32_t>(cp) + 1u;
        while (after < s.n && is_ws(s.p[after])) ++after;
        if (after < s.n && s.p[after] == '(') {
          int32_t acp = match_paren(s, after);
          if (acp < 0) return false;
          p = static_cast<uint32_t>(acp) + 1u;
          continue;
        }
        while (after < s.n && is_word(s.p[after])) ++after;
        p = after;
        continue;
      }
      if (inside.eq_c("float") || inside.eq_c("double")) return false;
      ++p;
      continue;
    }
    if (is_ident_start(s.p[p])) {
      uint32_t ns = p;
      while (p < s.n && is_word(s.p[p])) ++p;
      Str tok = s.slice(ns, p);
      uint32_t q = p;
      while (q < s.n && is_ws(s.p[q])) ++q;
      // Function call inside RHS -> conservative reject (could return pointer/float)
      if (q < s.n && s.p[q] == '(' && !is_keyword(tok) && !is_type_word(tok)) return false;
      if (tok.eq_c("float") || tok.eq_c("double") || tok.eq_c("NULL") || floats.has(tok)) return false;
      if (is_keyword(tok) || is_type_word(tok) || tok.eq_c("uint64") || tok.eq_c("uint32") ||
          tok.eq_c("uintptr_t") || tok.eq_c("size_t")) {
        continue;
      }
      Str vt = types.get(tok);
      Str at = arr_types.get(tok);
      // If pointer or array var, only allow if subscripted `v[idx]` with integer element type
      if (at.n > 0u) {
        if (q >= s.n || s.p[q] != '[') return false;
        if (is_float_type(at) || at.find_char('*') >= 0) return false;
      } else if (vt.n > 0u) {
        if (is_float_type(vt)) return false;
        if (vt.find_char('*') >= 0) {
          if (q < s.n && s.p[q] == '[') {
            if (vt.find_c("**") >= 0 || vt.find_c("float") >= 0 || vt.find_c("double") >= 0 || vt.find_c("void") >= 0) {
              return false;
            }
          } else {
            return false;
          }
        }
      } else if (!tok.eq_c("stack_ptr")) {
        return false;
      }
      continue;
    }
    ++p;
  }
  return true;
}

// 1. Strip redundant outer `(uint32_t)(rhs)` on assignment to already-declared 32-bit int variable
static Str strip_assign_u32_cast_post(
    VolatileArena& a, Str code, const StrMap& types, const StrMap& arr_types, const StrSet& floats) {
  if (code.find_c("(uint32_t)") < 0) return code;
  Str s = code.trim();
  if (s.n < 14u || s.p[s.n - 1u] != ';') return code;
  // Find plain `lhs = rhs;`
  uint32_t p = 0u;
  if (!is_ident_start(s.p[0])) return code;
  while (p < s.n && is_word(s.p[p])) ++p;
  Str lhs = s.slice(0u, p);
  if (is_keyword(lhs) || is_type_word(lhs)) return code;
  Str lt = types.get(lhs);
  if (!is_any_32bit_int_type_post(lt)) return code;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p + 1u >= s.n || s.p[p] != '=' || s.p[p + 1u] == '=') return code;
  uint32_t rhs_start = p + 1u;
  while (rhs_start < s.n && is_ws(s.p[rhs_start])) ++rhs_start;
  Str rhs = s.slice(rhs_start, s.n - 1u).trim();
  if (!rhs.starts_with_c("(uint32_t)")) return code;
  Str after = rhs.slice(10u, rhs.n).trim();
  if (after.empty()) return code;
  Str inner{nullptr, 0u};
  if (after.p[0] == '(') {
    int32_t cp = match_paren(after, 0u);
    if (cp != static_cast<int32_t>(after.n - 1u)) return code;
    inner = after.slice(1u, after.n - 1u).trim();
  } else if (is_ident_exact(after) || is_literal_re(after)) {
    inner = after;
  } else {
    return code;
  }
  if (!is_pure_int_rhs_for_u32_assign_post(inner, types, arr_types, floats)) return code;
  StrBuf sb{};
  if (!sb.push_str(a, lhs)) return code;
  if (!sb.push_c(a, " = ")) return code;
  if (!sb.push_str(a, inner)) return code;
  if (!sb.push_ch(a, ';')) return code;
  return sb.view();
}

// 2. Strip redundant `(void *)x` in non-variadic function call arguments when `x` is already a non-const
//    object pointer `T *`, non-const local array `T x[N]`, or non-const `&obj`.
static bool is_nonconst_ptr_or_arr_expr_post(
    Str expr, const StrMap& types, const StrMap& arr_types, const StrSet& const_vars) {
  Str e = strip_all_outer_parens(expr).trim();
  if (e.empty() || expr_uses_const_var_post(e, const_vars)) return false;
  // Case A: plain identifier
  if (is_ident_exact(e)) {
    Str at = arr_types.get(e);
    if (at.n > 0u) return !is_const_qualified_post(at);
    Str vt = types.get(e);
    if (vt.n > 0u) return is_nonconst_obj_ptr_type_post(vt);
    return false;
  }
  // Case B: `&obj` or `&obj[idx]`
  if (e.p[0] == '&' && (e.n < 2u || e.p[1] != '&')) {
    Str sub = e.slice(1u, e.n).trim();
    if (sub.empty() || !is_ident_start(sub.p[0])) return false;
    uint32_t q = 0u;
    while (q < sub.n && is_word(sub.p[q])) ++q;
    Str base = sub.slice(0u, q);
    while (q < sub.n && is_ws(sub.p[q])) ++q;
    bool ok_tail = (q == sub.n);
    if (!ok_tail && sub.p[q] == '[') {
      int32_t cb = match_bracket(sub, q);
      ok_tail = (cb == static_cast<int32_t>(sub.n - 1u));
    }
    if (!ok_tail) return false;
    Str at = arr_types.get(base);
    if (at.n > 0u) return !is_const_qualified_post(at);
    Str vt = types.get(base);
    if (vt.n > 0u) return !is_const_qualified_post(vt);
    return false;
  }
  // Case C: `ptr_or_arr + offset` or `ptr_or_arr - int_offset` (reject `ptr - ptr` which is ptrdiff_t)
  if (is_ident_start(e.p[0])) {
    uint32_t q = 0u;
    while (q < e.n && is_word(e.p[q])) ++q;
    Str base = e.slice(0u, q);
    while (q < e.n && is_ws(e.p[q])) ++q;
    if (q < e.n && (e.p[q] == '+' || e.p[q] == '-') && (q + 1u >= e.n || e.p[q + 1u] != e.p[q])) {
      if (e.p[q] == '-') {
        Str rhs = strip_all_outer_parens(e.slice(q + 1u, e.n)).trim();
        if (rhs.empty()) return false;
        bool rhs_int_ok = is_literal_re(rhs);
        if (!rhs_int_ok && is_ident_exact(rhs) && arr_types.get(rhs).n == 0u) {
          Str rt = types.get(rhs);
          if (rt.n > 0u && rt.find_char('*') < 0 && c_int_info(strip_qual_prefix_post(rt)) != 0u) {
            rhs_int_ok = true;
          }
        }
        if (!rhs_int_ok) return false;
      }
      Str at = arr_types.get(base);
      if (at.n > 0u && !is_const_qualified_post(at)) return true;
      Str vt = types.get(base);
      if (vt.n > 0u && is_nonconst_obj_ptr_type_post(vt)) return true;
    }
  }
  return false;
}

static bool is_known_void_ptr_param_pos_post(Str fn_name, uint32_t arg_idx) {
  if (fn_name.eq_c("memcpy") || fn_name.eq_c("memmove") ||
      fn_name.eq_c("memcmp") || fn_name.eq_c("bsearch")) {
    return arg_idx == 0u || arg_idx == 1u;
  }
  if (fn_name.eq_c("memset") || fn_name.eq_c("memchr") || fn_name.eq_c("bzero") ||
      fn_name.eq_c("free") || fn_name.eq_c("realloc") || fn_name.eq_c("qsort") ||
      fn_name.eq_c("fread") || fn_name.eq_c("fwrite") || fn_name.eq_c("pthread_exit") ||
      fn_name.eq_c("munmap") || fn_name.eq_c("mprotect")) {
    return arg_idx == 0u;
  }
  if (fn_name.eq_c("read") || fn_name.eq_c("write") ||
      fn_name.eq_c("pread") || fn_name.eq_c("pwrite") ||
      fn_name.eq_c("send") || fn_name.eq_c("recv")) {
    return arg_idx == 1u;
  }
  if (fn_name.eq_c("pthread_create")) {
    return arg_idx == 3u;
  }
  return false;
}

static Str strip_reexec_call_void_ptr_post(
    VolatileArena& a, Str code, const StrMap& types, const StrMap& arr_types, const StrSet& const_vars) {
  if (code.find_c("(void *)") < 0 && code.find_c("(void*)") < 0) return code;
  Str s = code;
  uint32_t pos = 0u;
  while (pos < s.n) {
    if (s.p[pos] == '"' || s.p[pos] == '\'') {
      char qch = s.p[pos++];
      while (pos < s.n) {
        if (s.p[pos] == '\\') { pos += 2u; continue; }
        if (s.p[pos] == qch) { ++pos; break; }
        ++pos;
      }
      continue;
    }
    if (is_ident_start(s.p[pos]) && (pos == 0u || !is_word(s.p[pos - 1u]))) {
      uint32_t ns = pos;
      uint32_t p = pos + 1u;
      while (p < s.n && is_word(s.p[p])) ++p;
      Str fn_name = s.slice(ns, p);
      uint32_t q = p;
      while (q < s.n && is_ws(s.p[q])) ++q;
      if (q < s.n && s.p[q] == '(' &&
          !is_keyword(fn_name) && !is_type_word(fn_name) && !is_variadic_call_name_post(fn_name)) {
        int32_t cp = match_paren(s, q);
        if (cp > static_cast<int32_t>(q)) {
          AVec<Str> args_v{};
          if (!split_top(a, s.slice(q + 1u, static_cast<uint32_t>(cp)), ',', args_v)) return s;
          bool changed_v = false;
          for (uint32_t ai = 0u; ai < args_v.len; ++ai) {
            if (!is_known_void_ptr_param_pos_post(fn_name, ai)) continue;
            Str a_trim = args_v[ai].trim();
            Str rest_a{nullptr, 0u};
            if (a_trim.starts_with_c("(void *)")) rest_a = a_trim.slice(8u, a_trim.n).trim();
            else if (a_trim.starts_with_c("(void*)")) rest_a = a_trim.slice(7u, a_trim.n).trim();
            else continue;
            Str unw_a = strip_outer_paren_once(rest_a).trim();
            if (is_nonconst_ptr_or_arr_expr_post(unw_a, types, arr_types, const_vars)) {
              args_v[ai] = ai > 0u ? str_concat2(a, str_c(" "), unw_a) : unw_a;
              changed_v = true;
            }
          }
          if (changed_v) {
            StrBuf sb{};
            if (!sb.push_str(a, s.slice(0u, q + 1u))) return s;
            for (uint32_t ai = 0u; ai < args_v.len; ++ai) {
              if (ai > 0u && !sb.push_ch(a, ',')) return s;
              if (!sb.push_str(a, args_v[ai])) return s;
            }
            if (!sb.push_str(a, s.slice(static_cast<uint32_t>(cp), s.n))) return s;
            s = sb.view();
            pos = q + 1u;
            continue;
          }
        }
      }
      pos = p;
      continue;
    }
    ++pos;
  }
  return s;
}

// 3. Strip redundant unary `(int32_t)v` / `(int)v` when `v` is already declared `int` or `int32_t`
//    (excluding `sizeof`, `*`/`&` prefix, and pointer arithmetic contexts).
static Str strip_redundant_i32_var_cast_post(
    VolatileArena& a, Str code, const StrMap& types, const StrMap& arr_types) {
  if (code.find_c("(int32_t)") < 0 && code.find_c("(int)") < 0) return code;
  StrBuf sb{};
  bool any = false;
  uint32_t pos = 0u;
  while (pos < code.n) {
    if (code.p[pos] == '"' || code.p[pos] == '\'') {
      uint32_t st = pos;
      char qch = code.p[pos++];
      while (pos < code.n) {
        if (code.p[pos] == '\\') { pos += 2u; continue; }
        if (code.p[pos] == qch) { ++pos; break; }
        ++pos;
      }
      if (!sb.push_str(a, code.slice(st, pos))) return code;
      continue;
    }
    uint32_t cast_len = 0u;
    if (code.slice(pos, code.n).starts_with_c("(int32_t)")) cast_len = 9u;
    else if (code.slice(pos, code.n).starts_with_c("(int)")) cast_len = 5u;
    if (cast_len > 0u) {
      // Check preceding context: forbid `*`, `&`, `sizeof`, or word char
      int32_t prev = static_cast<int32_t>(pos) - 1;
      while (prev >= 0 && is_ws(code.p[prev])) --prev;
      bool bad_prev = false;
      if (prev >= 0) {
        char pc = code.p[prev];
        if (pc == '*' || pc == '&') bad_prev = true;
        // Check `sizeof(` or `sizeof (`
        int32_t sp = prev;
        if (pc == '(') {
          --sp;
          while (sp >= 0 && is_ws(code.p[sp])) --sp;
        }
        if (sp >= 5 && code.slice(static_cast<uint32_t>(sp - 5), static_cast<uint32_t>(sp + 1)).eq_c("sizeof")) {
          bad_prev = true;
        }
      }
      if (!bad_prev) {
        uint32_t q = pos + cast_len;
        while (q < code.n && is_ws(code.p[q])) ++q;
        if (q < code.n && is_ident_start(code.p[q])) {
          uint32_t ns = q;
          while (q < code.n && is_word(code.p[q])) ++q;
          Str ident = code.slice(ns, q);
          uint32_t after = q;
          while (after < code.n && is_ws(code.p[after])) ++after;
          bool bad_after = (after < code.n &&
                            (code.p[after] == '(' || code.p[after] == '[' || code.p[after] == '.' ||
                             (code.p[after] == '-' && after + 1u < code.n && code.p[after + 1u] == '>')));
          // Also skip if immediately adjacent to `+`/`-` with a pointer/array operand (pointer arithmetic)
          bool ptr_arith = false;
          if (!bad_after && prev >= 0 && (code.p[prev] == '+' || code.p[prev] == '-')) {
            int32_t lp = prev - 1;
            while (lp >= 0 && is_ws(code.p[lp])) --lp;
            if (lp >= 0 && is_word(code.p[lp])) {
              int32_t le = lp + 1;
              while (lp >= 0 && is_word(code.p[lp])) --lp;
              Str ltok = code.slice(static_cast<uint32_t>(lp + 1), static_cast<uint32_t>(le));
              if (arr_types.get(ltok).n > 0u || types.get(ltok).find_char('*') >= 0) ptr_arith = true;
            }
          }
          if (!bad_after && !ptr_arith && is_i32_type_post(types.get(ident))) {
            // Ensure we don't glue ident onto a preceding word (e.g. `return(int)v` -> `return v`)
            if (pos > 0u && is_word(code.p[pos - 1u])) {
              if (!sb.push_ch(a, ' ')) return code;
            }
            if (!sb.push_str(a, ident)) return code;
            pos = q;
            any = true;
            continue;
          }
        }
      }
    }
    if (!sb.push_ch(a, code.p[pos])) return code;
    ++pos;
  }
  return any ? sb.view() : code;
}

static uint64_t known_type_size_post(Str raw_ty) {
  Str t = strip_qual_prefix_post(raw_ty);
  if (t.empty() || t.find_char('*') >= 0) return 0ULL;
  if (t.eq_c("uint8_t") || t.eq_c("int8_t") || t.eq_c("char") ||
      t.eq_c("unsigned char") || t.eq_c("signed char") ||
      t.eq_c("_BYTE") || t.eq_c("unsigned __int8") || t.eq_c("__int8") ||
      t.eq_c("uint8") || t.eq_c("int8")) {
    return 1ULL;
  }
  if (t.eq_c("uint16_t") || t.eq_c("int16_t") || t.eq_c("short") ||
      t.eq_c("unsigned short") || t.eq_c("signed short") ||
      t.eq_c("_WORD") || t.eq_c("unsigned __int16") || t.eq_c("__int16") ||
      t.eq_c("uint16") || t.eq_c("int16")) {
    return 2ULL;
  }
  if (t.eq_c("uint32_t") || t.eq_c("int32_t") || t.eq_c("int") ||
      t.eq_c("unsigned int") || t.eq_c("signed int") || t.eq_c("float") ||
      t.eq_c("_DWORD") || t.eq_c("unsigned __int32") || t.eq_c("__int32") ||
      t.eq_c("uint32") || t.eq_c("int32")) {
    return 4ULL;
  }
  if (t.eq_c("uint64_t") || t.eq_c("int64_t") || t.eq_c("uint64") || t.eq_c("int64") ||
      t.eq_c("long long") || t.eq_c("unsigned long long") || t.eq_c("signed long long") ||
      t.eq_c("long") || t.eq_c("unsigned long") || t.eq_c("uintptr_t") || t.eq_c("intptr_t") ||
      t.eq_c("size_t") || t.eq_c("ssize_t") || t.eq_c("ptrdiff_t") || t.eq_c("double") ||
      t.eq_c("_QWORD") || t.eq_c("unsigned __int64") || t.eq_c("__int64")) {
    return 8ULL;
  }
  if (t.eq_c("uint128") || t.eq_c("uint128_t") || t.eq_c("unsigned __int128") ||
      t.eq_c("__uint128_t") || t.eq_c("__int128") || t.eq_c("int128") || t.eq_c("_OWORD")) {
    return 16ULL;
  }
  return 0ULL;
}

static bool parse_nonneg_u64_lit_post(Str s, uint64_t& out) {
  Str t = s.trim();
  if (t.empty() || t.p[0] == '-') return false;
  uint32_t end = t.n;
  while (end > 0u && (t.p[end - 1u] == 'u' || t.p[end - 1u] == 'U' ||
                      t.p[end - 1u] == 'l' || t.p[end - 1u] == 'L')) {
    --end;
  }
  if (end == 0u) return false;
  uint32_t p = 0u;
  uint64_t base = 10ULL;
  if (end >= 2u && t.p[0] == '0' && (t.p[1] == 'x' || t.p[1] == 'X')) {
    base = 16ULL;
    p = 2u;
    if (p >= end) return false;
  }
  uint64_t val = 0ULL;
  for (; p < end; ++p) {
    char c = t.p[p];
    uint64_t d = 0ULL;
    if (c >= '0' && c <= '9') d = static_cast<uint64_t>(c - '0');
    else if (base == 16ULL && c >= 'a' && c <= 'f') d = static_cast<uint64_t>(c - 'a' + 10);
    else if (base == 16ULL && c >= 'A' && c <= 'F') d = static_cast<uint64_t>(c - 'A' + 10);
    else return false;
    if (val > (0xFFFFFFFFFFFFFFFFULL - d) / base) return false;
    val = val * base + d;
  }
  out = val;
  return true;
}

static bool is_u8_elem_type_post(Str raw_ty) {
  Str t = strip_qual_prefix_post(raw_ty);
  return t.eq_c("uint8_t") || t.eq_c("unsigned char") || t.eq_c("unsigned __int8") || t.eq_c("_BYTE");
}

static bool is_char_elem_type_post(Str raw_ty) {
  Str t = strip_qual_prefix_post(raw_ty);
  return t.eq_c("char");
}

static bool is_lvalue_use_post(Str code, uint32_t start_pos, uint32_t after_pos) {
  // Check preceding `&` (address-of)
  int32_t prev = static_cast<int32_t>(start_pos) - 1;
  while (prev >= 0 && is_ws(code.p[prev])) --prev;
  if (prev >= 0 && code.p[prev] == '&' && (prev == 0 || code.p[prev - 1] != '&')) return true;
  // Check following assignment operator (`=`, `+=`, `-=`, `*=`, `/=`, `%=`, `&=`, `|=`, `^=`, `<<=`, `>>=`)
  uint32_t q = after_pos;
  while (q < code.n && is_ws(code.p[q])) ++q;
  if (q >= code.n) return false;
  char c = code.p[q];
  if (c == '=') {
    return !(q + 1u < code.n && code.p[q + 1u] == '=');
  }
  if ((c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == '&' || c == '|' || c == '^') &&
      q + 1u < code.n && code.p[q + 1u] == '=') {
    return true;
  }
  if ((c == '<' || c == '>') && q + 2u < code.n && code.p[q + 1u] == c && code.p[q + 2u] == '=') {
    return true;
  }
  return false;
}

// Rewrite:
//   1. Aligned heterogeneous local array deref: `*(T *)(arr + K)` (or `*(T *)((uintptr_t)arr + K)`)
//      -> `((T *)arr)[B / sizeof(T)]` when `B % sizeof(T) == 0`.
//   2. Byte-pointer deref: `*(uint8_t *)(p + K)` -> `p[K]` (for uint8_t*/unsigned char*) or
//      `(uint8_t)p[K]` (for char*/const char* rvalue), and `*(char *)(p + K)` -> `p[K]` (for char*/const char*).
static Str rewrite_aligned_arr_and_byte_ptr_derefs_post(
    VolatileArena& a, Str code, const StrMap& types, const StrMap& arr_types) {
  if (code.find_c("*(") < 0 && code.find_c("* (") < 0) return code;
  StrBuf sb{};
  bool any = false;
  uint32_t pos = 0u;
  while (pos < code.n) {
    if (code.p[pos] == '"' || code.p[pos] == '\'') {
      uint32_t st = pos;
      char qch = code.p[pos++];
      while (pos < code.n) {
        if (code.p[pos] == '\\') { pos += 2u; continue; }
        if (code.p[pos] == qch) { ++pos; break; }
        ++pos;
      }
      if (!sb.push_str(a, code.slice(st, pos))) return code;
      continue;
    }
    if (code.p[pos] == '*') {
      // Must be unary dereference `*`, not binary multiply
      int32_t prev = static_cast<int32_t>(pos) - 1;
      while (prev >= 0 && is_ws(code.p[prev])) --prev;
      bool unary_star = (prev < 0) ||
                        (!is_word(code.p[prev]) && code.p[prev] != ')' && code.p[prev] != ']');
      if (unary_star) {
        uint32_t p = pos + 1u;
        while (p < code.n && is_ws(code.p[p])) ++p;
        if (p < code.n && code.p[p] == '(') {
          int32_t cp = match_paren(code, p);
          if (cp > static_cast<int32_t>(p + 2u)) {
            Str raw_cast = code.slice(p + 1u, static_cast<uint32_t>(cp)).trim();
            if (raw_cast.n >= 2u && raw_cast.p[raw_cast.n - 1u] == '*' &&
                raw_cast.find_c("**") < 0 && raw_cast.find_char('(') < 0) {
              Str cast_base = raw_cast.slice(0u, raw_cast.n - 1u).trim();
              uint64_t t_sz = known_type_size_post(cast_base);
              uint32_t ap = static_cast<uint32_t>(cp) + 1u;
              while (ap < code.n && is_ws(code.p[ap])) ++ap;
              if (t_sz > 0ULL && ap < code.n && code.p[ap] == '(') {
                int32_t acp = match_paren(code, ap);
                if (acp > static_cast<int32_t>(ap + 2u)) {
                  uint32_t after = static_cast<uint32_t>(acp) + 1u;
                  uint32_t after_nw = after;
                  while (after_nw < code.n && is_ws(code.p[after_nw])) ++after_nw;
                  bool bad_postfix = false;
                  if (after_nw < code.n) {
                    char ac = code.p[after_nw];
                    if (ac == '[' || ac == '.' ||
                        (ac == '-' && after_nw + 1u < code.n && (code.p[after_nw + 1u] == '>' || code.p[after_nw + 1u] == '-')) ||
                        (ac == '+' && after_nw + 1u < code.n && code.p[after_nw + 1u] == '+')) {
                      bad_postfix = true;
                    }
                  }
                  if (!bad_postfix) {
                    Str addr = code.slice(ap + 1u, static_cast<uint32_t>(acp)).trim();
                    // Find single top-level `+` (not `++`)
                    int32_t plus_pos = -1;
                    int32_t dp = 0;
                    bool multi_plus = false;
                    for (uint32_t k = 0u; k < addr.n; ++k) {
                      char ch = addr.p[k];
                      if (ch == '(' || ch == '[') ++dp;
                      else if (ch == ')' || ch == ']') --dp;
                      else if (dp == 0 && ch == '+') {
                        if (k + 1u < addr.n && addr.p[k + 1u] == '+') { multi_plus = true; break; }
                        if (plus_pos >= 0) { multi_plus = true; break; }
                        plus_pos = static_cast<int32_t>(k);
                      } else if (dp == 0 && (ch == '-' || ch == '?' || ch == ':' || ch == ',')) {
                        multi_plus = true;
                        break;
                      }
                    }
                    if (!multi_plus && plus_pos > 0) {
                      Str base_expr = addr.slice(0u, static_cast<uint32_t>(plus_pos)).trim();
                      Str off_expr = strip_all_outer_parens(
                          addr.slice(static_cast<uint32_t>(plus_pos) + 1u, addr.n)).trim();
                      bool has_uptr = false;
                      if (base_expr.starts_with_c("(uintptr_t)")) {
                        has_uptr = true;
                        base_expr = base_expr.slice(11u, base_expr.n).trim();
                      }
                      Str base = strip_all_outer_parens(base_expr).trim();
                      if (is_ident_exact(base) && !off_expr.empty()) {
                        // Case 1: Aligned local array deref `*(T *)(arr + K)` -> `((T *)arr)[B / sizeof(T)]`
                        Str arr_e = arr_types.get(base);
                        if (arr_e.n > 0u) {
                          uint64_t e_sz = known_type_size_post(arr_e);
                          uint64_t k_val = 0ULL;
                          if (e_sz > 0ULL && parse_nonneg_u64_lit_post(off_expr, k_val)) {
                            bool no_ovf = has_uptr || (k_val <= 0x0FFFFFFFFFFFFFFFULL);
                            if (no_ovf) {
                              uint64_t byte_off = has_uptr ? k_val : (k_val * e_sz);
                              if (byte_off % t_sz == 0ULL) {
                                uint64_t idx = byte_off / t_sz;
                                if (!sb.push_c(a, "((") || !sb.push_str(a, cast_base) ||
                                    !sb.push_c(a, " *)") || !sb.push_str(a, base) ||
                                    !sb.push_c(a, ")[") || !sb.push_u64(a, idx) ||
                                    !sb.push_ch(a, ']')) {
                                  return code;
                                }
                                pos = after;
                                any = true;
                                continue;
                              }
                            }
                          }
                        }
                        // Case 2: Byte pointer deref `*(uint8_t *)(p + K)` / `*(char *)(p + K)`
                        if (!has_uptr && t_sz == 1ULL) {
                          Str pt = types.get(base);
                          if (pt.n >= 5u && pt.p[pt.n - 1u] == '*' && pt.find_c("**") < 0) {
                            Str p_elem = pt.slice(0u, pt.n - 1u).trim();
                            bool p_is_u8 = is_u8_elem_type_post(p_elem);
                            bool p_is_char = is_char_elem_type_post(p_elem);
                            bool c_is_u8 = is_u8_elem_type_post(cast_base);
                            bool c_is_char = is_char_elem_type_post(cast_base);
                            uint64_t k_dummy = 0ULL;
                            bool off_ok = parse_nonneg_u64_lit_post(off_expr, k_dummy);
                            if (!off_ok && is_ident_exact(off_expr) &&
                                !is_keyword(off_expr) && !is_type_word(off_expr) &&
                                arr_types.get(off_expr).n == 0u) {
                              Str ot = types.get(off_expr);
                              if (ot.n > 0u && ot.find_char('*') < 0 &&
                                  c_int_info(strip_qual_prefix_post(ot)) != 0u) {
                                off_ok = true;
                              }
                            }
                            if (off_ok) {
                              bool lval = is_lvalue_use_post(code, pos, after);
                              bool const_mismatch = is_const_qualified_post(pt) && !is_const_qualified_post(cast_base);
                              if ((p_is_u8 && c_is_u8) || (p_is_char && c_is_char)) {
                                if (!lval || !const_mismatch) {
                                  if (!sb.push_str(a, base) || !sb.push_ch(a, '[') ||
                                      !sb.push_str(a, off_expr) || !sb.push_ch(a, ']')) {
                                    return code;
                                  }
                                  pos = after;
                                  any = true;
                                  continue;
                                }
                              } else if (p_is_char && c_is_u8 && !lval) {
                                if (!sb.push_c(a, "(uint8_t)") || !sb.push_str(a, base) ||
                                    !sb.push_ch(a, '[') || !sb.push_str(a, off_expr) ||
                                    !sb.push_ch(a, ']')) {
                                  return code;
                                }
                                pos = after;
                                any = true;
                                continue;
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
    if (!sb.push_ch(a, code.p[pos])) return code;
    ++pos;
  }
  return any ? sb.view() : code;
}

static bool contains_word_post(Str s, Str w) {
  if (w.empty() || s.n < w.n) return false;
  for (uint32_t i = 0u; i + w.n <= s.n; ++i) {
    if (s.p[i] == w.p[0] && bytes_eq(s.p + i, w.p, w.n)) {
      bool lb = (i == 0u || !is_word(s.p[i - 1u]));
      bool rb = (i + w.n == s.n || !is_word(s.p[i + w.n]));
      if (lb && rb) return true;
    }
  }
  return false;
}

static bool is_void_ptr_type_post(Str pt) {
  Str t = strip_qual_prefix_post(pt);
  if (t.n < 5u || t.p[t.n - 1u] != '*') return false;
  Str base = strip_qual_prefix_post(t.slice(0u, t.n - 1u).trim());
  return base.eq_c("void");
}

static bool is_obj_ptr_type_post(Str pt) {
  if (pt.empty() || pt.find_char('*') < 0) return false;
  if (pt.find_c("(*)") >= 0 || pt.find_c("(* ") >= 0) return false;
  return true;
}

static bool is_simple_int_offset_post(Str off, const StrMap& types, const StrMap& arr_types) {
  Str t = strip_all_outer_parens(off).trim();
  if (t.empty()) return false;
  uint64_t dummy = 0ULL;
  if (parse_nonneg_u64_lit_post(t, dummy)) return true;
  if (is_ident_exact(t) && !is_keyword(t) && !is_type_word(t) && arr_types.get(t).n == 0u) {
    Str ot = types.get(t);
    if (ot.n > 0u && ot.find_char('*') < 0 && c_int_info(strip_qual_prefix_post(ot)) != 0u) {
      return true;
    }
  }
  return false;
}

static bool has_call_in_expr_post(Str s) {
  // REG-IDA-MESSAGE-SEND-IS-CALL
  if (hex_ida_msg::has_message_send(s.p, s.n)) return true;
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (s.p[i] == '"' || s.p[i] == '\'') {
      char qch = s.p[i++];
      while (i < s.n) {
        if (s.p[i] == '\\') { i += 2u; continue; }
        if (s.p[i] == qch) { ++i; break; }
        ++i;
      }
      continue;
    }
    if (is_ident_start(s.p[i]) && (i == 0u || !is_word(s.p[i - 1u]))) {
      uint32_t ns = i;
      while (i < s.n && is_word(s.p[i])) ++i;
      Str tok = s.slice(ns, i);
      uint32_t q = i;
      while (q < s.n && is_ws(s.p[q])) ++q;
      if (q < s.n && s.p[q] == '(' && !tok.eq_c("sizeof") && !is_keyword(tok) && !is_type_word(tok)) {
        return true;
      }
      continue;
    }
  }
  return false;
}

// Validate that `src_expr` is a C11-safe pointer expression (never bare int, never `void * + off`,
// never side-effecting) and determine whether it is provably distinct from local array `dst_arr`.
// Safely strips `(uintptr_t)` from `base_part` when `base_part` is a 1-byte-stride pointer
// (e.g. `&global_XXXX`, `uint8_t`/`char` array/ptr) or when there is no offset.
static bool validate_bulk_copy_src_ptr_post(
    VolatileArena& a, Str src_expr, Str dst_arr, const StrMap& types, const StrMap& arr_types,
    bool allow_top_off, bool& out_distinct_obj, Str& out_clean_src) {
  out_distinct_obj = false;
  out_clean_src = src_expr;
  Str s = strip_all_outer_parens(src_expr).trim();
  if (s.empty()) return false;
  if (s.find_c("(intptr_t)") >= 0) return false;
  if (s.find_c("++") >= 0 || s.find_c("--") >= 0 || s.find_char('=') >= 0 ||
      s.find_char('?') >= 0 || s.find_char(',') >= 0 || s.find_char(';') >= 0) {
    return false;
  }
  if (has_call_in_expr_post(s)) return false;

  // Find optional single top-level `+` or `-` (for `base + off` / `base - off`)
  int32_t op_pos = -1;
  int32_t dp = 0;
  for (uint32_t i = 0u; i < s.n; ++i) {
    char ch = s.p[i];
    if (ch == '(' || ch == '[') ++dp;
    else if (ch == ')' || ch == ']') --dp;
    else if (dp == 0 && (ch == '+' || ch == '-')) {
      if (i == 0u) return false;
      if (op_pos >= 0) return false;
      op_pos = static_cast<int32_t>(i);
    }
  }

  Str base_part = (op_pos > 0) ? strip_all_outer_parens(s.slice(0u, static_cast<uint32_t>(op_pos))).trim() : s;
  bool has_off = (op_pos > 0);
  if (has_off && !allow_top_off) return false;
  Str off_part{nullptr, 0u};
  if (has_off) {
    off_part = s.slice(static_cast<uint32_t>(op_pos) + 1u, s.n).trim();
    if (!is_simple_int_offset_post(off_part, types, arr_types)) return false;
  }
  if (base_part.empty()) return false;

  bool had_uptr = false;
  if (base_part.starts_with_c("(uintptr_t)")) {
    had_uptr = true;
    base_part = strip_all_outer_parens(base_part.slice(11u, base_part.n)).trim();
    if (base_part.empty()) return false;
  }
  if (base_part.find_c("(uintptr_t)") >= 0) return false;

  auto finalize_clean = [&]() -> bool {
    if (!had_uptr) {
      out_clean_src = s;
      return true;
    }
    if (!has_off) {
      out_clean_src = base_part;
      return true;
    }
    StrBuf csb{};
    if (!csb.push_str(a, base_part) || !csb.push_ch(a, ' ') ||
        !csb.push_ch(a, s.p[static_cast<uint32_t>(op_pos)]) || !csb.push_ch(a, ' ') ||
        !csb.push_str(a, off_part)) {
      return false;
    }
    out_clean_src = csb.view();
    return true;
  };

  // Case A: `&obj` or `&obj[idx]` (including `&global_XXXX` / `&__hex_global_XXXX`)
  if (base_part.p[0] == '&' && (base_part.n < 2u || base_part.p[1] != '&')) {
    Str sub = base_part.slice(1u, base_part.n).trim();
    if (sub.empty() || !is_ident_start(sub.p[0])) return false;
    uint32_t q = 0u;
    while (q < sub.n && is_word(sub.p[q])) ++q;
    Str sbase = sub.slice(0u, q);
    while (q < sub.n && is_ws(sub.p[q])) ++q;
    bool tail_ok = (q == sub.n);
    bool has_subscript = false;
    if (!tail_ok && sub.p[q] == '[') {
      int32_t cb = match_bracket(sub, q);
      tail_ok = (cb == static_cast<int32_t>(sub.n - 1u));
      has_subscript = tail_ok;
    }
    if (!tail_ok) return false;
    if (sbase.starts_with_c("global_") || sbase.starts_with_c("__hex_global_")) {
      out_distinct_obj = true;
      if (had_uptr && has_off) {
        Str gty = arr_types.get(sbase);
        if (gty.empty()) gty = types.get(sbase);
        bool is_const_g = gty.n > 0u && gty.has_word(str_c("const"));
        base_part = str_concat2(a, str_c(is_const_g ? "(const uint8_t *)" : "(uint8_t *)"), base_part);
        if (base_part.empty()) return false;
      }
      return finalize_clean();
    }
    Str sat = arr_types.get(sbase);
    if (sat.n > 0u) {
      if (had_uptr && has_off && known_type_size_post(sat) != 1ULL) return false;
      out_distinct_obj = !sbase.eq(dst_arr);
      return finalize_clean();
    }
    Str st = types.get(sbase);
    if (st.n > 0u) {
      if (had_uptr && has_off) return false;
      out_distinct_obj = (!has_subscript && !is_obj_ptr_type_post(st) && !sbase.eq(dst_arr));
      return finalize_clean();
    }
    return false;
  }

  // Case B: plain identifier (local array or declared object pointer)
  if (is_ident_exact(base_part)) {
    Str sat = arr_types.get(base_part);
    if (sat.n > 0u) {
      uint64_t sat_sz = known_type_size_post(sat);
      if (had_uptr && has_off && sat_sz != 1ULL) {
        // Convert `(uintptr_t)arr + byte_off` -> `&arr[byte_off / e_sz]` when exact
        uint64_t k_val = 0ULL;
        if (s.p[static_cast<uint32_t>(op_pos)] != '+' || sat_sz == 0ULL ||
            !parse_nonneg_u64_lit_post(off_part, k_val) || (k_val % sat_sz) != 0ULL) {
          return false;
        }
        out_distinct_obj = !base_part.eq(dst_arr);
        StrBuf csb{};
        if (!csb.push_ch(a, '&') || !csb.push_str(a, base_part) || !csb.push_ch(a, '[') ||
            !csb.push_u64(a, k_val / sat_sz) || !csb.push_ch(a, ']')) {
          return false;
        }
        out_clean_src = csb.view();
        return true;
      }
      out_distinct_obj = !base_part.eq(dst_arr);
      return finalize_clean();
    }
    Str spt = types.get(base_part);
    if (is_obj_ptr_type_post(spt)) {
      if (has_off && is_void_ptr_type_post(spt)) return false;
      if (had_uptr && has_off) {
        Str pelem = spt.slice(0u, spt.find_char('*')).trim();
        if (known_type_size_post(pelem) != 1ULL) return false;
      }
      out_distinct_obj = false; // pointer could alias dst_arr -> use memmove
      return finalize_clean();
    }
  }
  return false;
}

// Rewrite standalone aligned bulk-copy assignment into a local non-const array:
//   `((T *)arr)[idx] = *(T *)src;` (or `*(T *)arr = *(T *)src;`)
// -> `memcpy(&arr[byte_off / sizeof(E)], src, <sizeof(T)>);` (or `memmove` if overlap possible).
// Eliminates 2 casts per line and avoids C11 strict-aliasing UB.
static bool is_int_zero_lit_post(Str expr) {
  Str t = strip_all_outer_parens(expr).trim();
  if (t.empty()) return false;
  if (t.p[0] == '(') {
    int32_t cp = match_paren(t, 0u);
    if (cp <= 1 || static_cast<uint32_t>(cp) + 1u >= t.n) return false;
    Str cast_t = strip_qual_prefix_post(t.slice(1u, static_cast<uint32_t>(cp)));
    if (cast_t.empty() || cast_t.find_char('*') >= 0 || cast_t.find_char('(') >= 0 ||
        is_float_type(cast_t)) {
      return false;
    }
    if (known_type_size_post(cast_t) == 0ULL && c_int_info(cast_t) == 0u &&
        !is_64bit_int_type_post(cast_t)) {
      return false;
    }
    t = strip_all_outer_parens(t.slice(static_cast<uint32_t>(cp) + 1u, t.n)).trim();
  }
  uint64_t val = 1ULL;
  return parse_nonneg_u64_lit_post(t, val) && val == 0ULL;
}

static Str rewrite_arr_bulk_copy_to_memcpy_post(
    VolatileArena& a, Str code, const StrMap& types, const StrMap& arr_types,
    const StrMap& arr_counts, const StrSet& const_vars) {
  Str s = code.trim();
  if (s.n < 16u || s.p[s.n - 1u] != ';') return code;
  if (s.find_char('{') >= 0 || s.find_char('}') >= 0) return code;
  if (s.p[0] != '(' && s.p[0] != '*') return code;

  // Reject multi-statement lines and find single top-level `=`
  Str body_s = s.slice(0u, s.n - 1u).trim();
  int32_t dp = 0;
  int32_t eq_pos = -1;
  for (uint32_t i = 0u; i < body_s.n; ++i) {
    char ch = body_s.p[i];
    if (ch == '"' || ch == '\'') {
      char qch = body_s.p[i++];
      while (i < body_s.n) {
        if (body_s.p[i] == '\\') { i += 2u; continue; }
        if (body_s.p[i] == qch) break;
        ++i;
      }
      continue;
    }
    if (ch == '(' || ch == '[') ++dp;
    else if (ch == ')' || ch == ']') --dp;
    else if (dp == 0 && ch == ';') return code;
    else if (dp == 0 && ch == '=') {
      if (i > 0u && (body_s.p[i - 1u] == '=' || body_s.p[i - 1u] == '!' ||
                     body_s.p[i - 1u] == '<' || body_s.p[i - 1u] == '>' ||
                     body_s.p[i - 1u] == '+' || body_s.p[i - 1u] == '-' ||
                     body_s.p[i - 1u] == '*' || body_s.p[i - 1u] == '/' ||
                     body_s.p[i - 1u] == '%' || body_s.p[i - 1u] == '&' ||
                     body_s.p[i - 1u] == '|' || body_s.p[i - 1u] == '^')) {
        return code;
      }
      if (i + 1u < body_s.n && body_s.p[i + 1u] == '=') return code;
      if (eq_pos >= 0) return code;
      eq_pos = static_cast<int32_t>(i);
    }
  }
  if (eq_pos <= 0 || dp != 0) return code;

  Str lhs = body_s.slice(0u, static_cast<uint32_t>(eq_pos)).trim();
  Str rhs = body_s.slice(static_cast<uint32_t>(eq_pos) + 1u, body_s.n).trim();
  if (lhs.n < 8u || rhs.empty()) return code;

  // Parse LHS: `((T *)arr)[idx]` or `*(T *)arr`
  Str lhs_t{nullptr, 0u};
  Str arr_name{nullptr, 0u};
  uint64_t idx_val = 0ULL;
  if (lhs.p[0] == '(') {
    int32_t outer_cp = match_paren(lhs, 0u);
    if (outer_cp <= 2 || static_cast<uint32_t>(outer_cp) + 1u >= lhs.n) return code;
    uint32_t lb = static_cast<uint32_t>(outer_cp) + 1u;
    while (lb < lhs.n && is_ws(lhs.p[lb])) ++lb;
    if (lb >= lhs.n || lhs.p[lb] != '[') return code;
    int32_t rb = match_bracket(lhs, lb);
    if (rb != static_cast<int32_t>(lhs.n - 1u)) return code;
    Str idx_s = lhs.slice(lb + 1u, static_cast<uint32_t>(rb)).trim();
    if (!parse_nonneg_u64_lit_post(idx_s, idx_val)) return code;

    Str inner = lhs.slice(1u, static_cast<uint32_t>(outer_cp)).trim();
    if (inner.n < 6u || inner.p[0] != '(') return code;
    int32_t cast_cp = match_paren(inner, 0u);
    if (cast_cp <= 2 || static_cast<uint32_t>(cast_cp) + 1u >= inner.n) return code;
    Str raw_cast = inner.slice(1u, static_cast<uint32_t>(cast_cp)).trim();
    if (raw_cast.n < 2u || raw_cast.p[raw_cast.n - 1u] != '*' ||
        raw_cast.find_c("**") >= 0 || raw_cast.find_char('(') >= 0) {
      return code;
    }
    lhs_t = raw_cast.slice(0u, raw_cast.n - 1u).trim();
    arr_name = strip_all_outer_parens(inner.slice(static_cast<uint32_t>(cast_cp) + 1u, inner.n)).trim();
  } else if (lhs.p[0] == '*') {
    uint32_t p = 1u;
    while (p < lhs.n && is_ws(lhs.p[p])) ++p;
    if (p >= lhs.n || lhs.p[p] != '(') return code;
    int32_t outer_cp = match_paren(lhs, p);
    if (outer_cp <= static_cast<int32_t>(p + 2u)) return code;
    if (static_cast<uint32_t>(outer_cp) + 1u == lhs.n) {
      // `*((T *)arr + idx)`
      Str inner = lhs.slice(p + 1u, static_cast<uint32_t>(outer_cp)).trim();
      if (inner.n < 6u || inner.p[0] != '(') return code;
      int32_t cast_cp = match_paren(inner, 0u);
      if (cast_cp <= 2 || static_cast<uint32_t>(cast_cp) + 1u >= inner.n) return code;
      Str raw_cast = inner.slice(1u, static_cast<uint32_t>(cast_cp)).trim();
      if (raw_cast.n < 2u || raw_cast.p[raw_cast.n - 1u] != '*' ||
          raw_cast.find_c("**") >= 0 || raw_cast.find_char('(') >= 0) {
        return code;
      }
      lhs_t = raw_cast.slice(0u, raw_cast.n - 1u).trim();
      Str rest = inner.slice(static_cast<uint32_t>(cast_cp) + 1u, inner.n).trim();
      int32_t plus_pos = -1;
      int32_t rdp = 0;
      for (uint32_t k = 0u; k < rest.n; ++k) {
        char ch = rest.p[k];
        if (ch == '(' || ch == '[') ++rdp;
        else if (ch == ')' || ch == ']') --rdp;
        else if (rdp == 0 && ch == '+') {
          if (plus_pos >= 0) return code;
          plus_pos = static_cast<int32_t>(k);
        } else if (rdp == 0 && (ch == '-' || ch == '?' || ch == ',')) {
          return code;
        }
      }
      if (plus_pos <= 0) return code;
      arr_name = strip_all_outer_parens(rest.slice(0u, static_cast<uint32_t>(plus_pos))).trim();
      Str idx_s = strip_all_outer_parens(rest.slice(static_cast<uint32_t>(plus_pos) + 1u, rest.n)).trim();
      if (!parse_nonneg_u64_lit_post(idx_s, idx_val)) return code;
    } else {
      // `*(T *)arr`
      Str raw_cast = lhs.slice(p + 1u, static_cast<uint32_t>(outer_cp)).trim();
      if (raw_cast.n < 2u || raw_cast.p[raw_cast.n - 1u] != '*' ||
          raw_cast.find_c("**") >= 0 || raw_cast.find_char('(') >= 0) {
        return code;
      }
      lhs_t = raw_cast.slice(0u, raw_cast.n - 1u).trim();
      arr_name = strip_all_outer_parens(lhs.slice(static_cast<uint32_t>(outer_cp) + 1u, lhs.n)).trim();
      idx_val = 0ULL;
    }
  } else {
    return code;
  }

  if (!is_ident_exact(arr_name) || is_const_qualified_post(lhs_t) || const_vars.has(arr_name)) return code;
  Str arr_e = arr_types.get(arr_name);
  if (arr_e.empty() || is_const_qualified_post(arr_e)) return code;

  uint64_t e_sz = known_type_size_post(arr_e);
  uint64_t t_sz = known_type_size_post(lhs_t);
  if (e_sz == 0ULL || t_sz < 4ULL) return code;
  // Constant upper-bound guard prevents uint64_t overflow without emitting `__multi3`
  if (idx_val > 0x0FFFFFFFFFFFFFFFULL) return code;
  uint64_t byte_off = idx_val * t_sz;
  if (byte_off % e_sz != 0ULL) return code;
  uint64_t elem_idx = byte_off / e_sz;

  // Zero-literal RHS (`sizeof(T) >= 8`, integer type `T`, `elem_idx < N`) -> `memset(&arr[elem_idx], 0, sizeof(T));`
  if (t_sz >= 8ULL && !strip_qual_prefix_post(lhs_t).eq_c("double") && is_int_zero_lit_post(rhs)) {
    Str cnt_s = arr_counts.get(arr_name);
    uint64_t arr_n_val = 0ULL;
    if (cnt_s.n > 0u && parse_nonneg_u64_lit_post(cnt_s, arr_n_val) && elem_idx < arr_n_val) {
      StrBuf sb{};
      if (!sb.push_c(a, "memset(&") || !sb.push_str(a, arr_name) ||
          !sb.push_ch(a, '[') || !sb.push_u64(a, elem_idx) || !sb.push_c(a, "], 0, ") ||
          !sb.push_u64(a, t_sz) || !sb.push_c(a, ");")) {
        return code;
      }
      return sb.view();
    }
  }

  // Parse RHS: `*(T *)src` or `*(const T *)src`
  if (rhs.p[0] != '*') return code;
  uint32_t rp = 1u;
  while (rp < rhs.n && is_ws(rhs.p[rp])) ++rp;
  if (rp >= rhs.n || rhs.p[rp] != '(') return code;
  int32_t rcp = match_paren(rhs, rp);
  if (rcp <= static_cast<int32_t>(rp + 2u) || static_cast<uint32_t>(rcp) + 1u >= rhs.n) return code;
  Str rhs_cast = rhs.slice(rp + 1u, static_cast<uint32_t>(rcp)).trim();
  if (rhs_cast.n < 2u || rhs_cast.p[rhs_cast.n - 1u] != '*' ||
      rhs_cast.find_c("**") >= 0 || rhs_cast.find_char('(') >= 0) {
    return code;
  }
  Str rhs_t = rhs_cast.slice(0u, rhs_cast.n - 1u).trim();
  if (known_type_size_post(rhs_t) != t_sz) return code;
  {
    Str lt_base = strip_qual_prefix_post(lhs_t);
    Str rt_base = strip_qual_prefix_post(rhs_t);
    const bool lhs_f = lt_base.eq_c("float");
    const bool rhs_f = rt_base.eq_c("float");
    const bool lhs_d = lt_base.eq_c("double");
    const bool rhs_d = rt_base.eq_c("double");
    if (lhs_f != rhs_f || lhs_d != rhs_d) return code;
  }

  Str raw_src = rhs.slice(static_cast<uint32_t>(rcp) + 1u, rhs.n).trim();
  const bool src_wrapped = (!raw_src.empty() && raw_src.p[0] == '(' &&
                            match_paren(raw_src, 0u) == static_cast<int32_t>(raw_src.n - 1u));
  Str src_expr = strip_all_outer_parens(raw_src).trim();
  bool distinct_obj = false;
  Str clean_src{nullptr, 0u};
  if (!validate_bulk_copy_src_ptr_post(a, src_expr, arr_name, types, arr_types, src_wrapped, distinct_obj, clean_src)) return code;

  StrBuf sb{};
  const char* fn = distinct_obj ? "memcpy" : "memmove";
  if (!sb.push_c(a, fn) || !sb.push_c(a, "(&") || !sb.push_str(a, arr_name) ||
      !sb.push_ch(a, '[') || !sb.push_u64(a, elem_idx) || !sb.push_c(a, "], ") ||
      !sb.push_str(a, clean_src) || !sb.push_c(a, ", ") || !sb.push_u64(a, t_sz) ||
      !sb.push_c(a, ");")) {
    return code;
  }
  return sb.view();
}

static Str strip_parens_r11_post(Str s) {
  Str t = s.trim();
  while (t.n >= 2u && t.p[0] == '(' && t.p[t.n - 1u] == ')') {
    int32_t d = 0;
    bool ok = true;
    for (uint32_t i = 0u; i < t.n; ++i) {
      if (t.p[i] == '(') ++d;
      else if (t.p[i] == ')') {
        --d;
        if (d == 0 && i + 1u < t.n) { ok = false; break; }
      }
    }
    if (!ok || d != 0) break;
    t = t.slice(1u, t.n - 1u).trim();
  }
  return t;
}

static uint32_t scalar_elem_size_r11_post(Str ty) {
  Str t = ty.trim();
  while (t.starts_with_c("const ") || t.starts_with_c("register ") ||
         t.starts_with_c("volatile ")) {
    if (t.starts_with_c("const ")) t = t.slice(6u, t.n).trim();
    else if (t.starts_with_c("register ")) t = t.slice(9u, t.n).trim();
    else t = t.slice(9u, t.n).trim();
  }
  if (t.eq_c("uint8_t") || t.eq_c("uint8") || t.eq_c("int8_t") || t.eq_c("int8") ||
      t.eq_c("char") || t.eq_c("unsigned char") || t.eq_c("signed char")) return 1u;
  if (t.eq_c("uint16_t") || t.eq_c("uint16") || t.eq_c("int16_t") || t.eq_c("int16") ||
      t.eq_c("short") || t.eq_c("unsigned short")) return 2u;
  if (t.eq_c("uint32_t") || t.eq_c("uint32") || t.eq_c("int32_t") || t.eq_c("int32") ||
      t.eq_c("int") || t.eq_c("unsigned int") || t.eq_c("signed int")) return 4u;
  if (t.eq_c("uint64") || t.eq_c("uint64_t") || t.eq_c("int64_t") || t.eq_c("int64") ||
      t.eq_c("long") || t.eq_c("unsigned long")) return 8u;
  if (t.eq_c("uint128") || t.eq_c("__uint128_t")) return 16u;
  return 0u;
}

static bool is_u32_exact_type_r11_post(Str ty) {
  Str t = ty.trim();
  while (t.starts_with_c("const ") || t.starts_with_c("register ")) {
    t = t.starts_with_c("const ") ? t.slice(6u, t.n).trim() : t.slice(9u, t.n).trim();
  }
  return t.eq_c("uint32_t") || t.eq_c("uint32") || t.eq_c("unsigned int");
}

static bool is_u64_exact_type_r11_post(Str ty) {
  Str t = ty.trim();
  while (t.starts_with_c("const ") || t.starts_with_c("register ")) {
    t = t.starts_with_c("const ") ? t.slice(6u, t.n).trim() : t.slice(9u, t.n).trim();
  }
  return t.eq_c("uint64") || t.eq_c("uint64_t");
}

static bool is_le32_int_type_r11_post(Str ty) {
  Str t = ty.trim();
  while (t.starts_with_c("const ") || t.starts_with_c("register ")) {
    t = t.starts_with_c("const ") ? t.slice(6u, t.n).trim() : t.slice(9u, t.n).trim();
  }
  return t.eq_c("uint32_t") || t.eq_c("uint32") || t.eq_c("unsigned int") ||
         t.eq_c("int32_t") || t.eq_c("int32") || t.eq_c("int") || t.eq_c("signed int") ||
         t.eq_c("uint16_t") || t.eq_c("int16_t") || t.eq_c("short") || t.eq_c("unsigned short") ||
         t.eq_c("uint8_t") || t.eq_c("int8_t") || t.eq_c("char") ||
         t.eq_c("signed char") || t.eq_c("unsigned char");
}

static bool is_scalar_int_or_bool_r11_post(Str ty) {
  Str t = ty.trim();
  while (t.starts_with_c("const ") || t.starts_with_c("register ")) {
    t = t.starts_with_c("const ") ? t.slice(6u, t.n).trim() : t.slice(9u, t.n).trim();
  }
  return is_le32_int_type_r11_post(t) || t.eq_c("bool") || t.eq_c("_Bool") ||
         t.eq_c("uint64") || t.eq_c("uint64_t") || t.eq_c("int64_t") || t.eq_c("int64") ||
         t.eq_c("long") || t.eq_c("unsigned long") || t.eq_c("uintptr_t") || t.eq_c("intptr_t") ||
         t.eq_c("size_t");
}

struct MultiDeclItemR15 {
  Str name;
  uint32_t stars;
  bool is_arr;
  Str arr_suffix;
  bool has_init;
  Str init;
  Str raw_part;
};

static bool parse_multi_decl_r15_post(
    VolatileArena& a, Str raw_code,
    Str& out_base_ty, AVec<MultiDeclItemR15>& out_items,
    Str& out_cmt, bool& out_has_excl_qual, bool& oom) {
  out_items.len = 0u;
  out_cmt = {};
  out_has_excl_qual = false;

  // Strip trailing // comment outside quotes
  int32_t cmt_pos = -1;
  for (uint32_t i = 0u; i + 1u < raw_code.n; ++i) {
    char c = raw_code.p[i];
    if (c == '"' || c == '\'') {
      char q = c;
      ++i;
      while (i < raw_code.n && raw_code.p[i] != q) {
        if (raw_code.p[i] == '\\' && i + 1u < raw_code.n) ++i;
        ++i;
      }
      continue;
    }
    if (c == '/' && raw_code.p[i + 1u] == '/') {
      cmt_pos = static_cast<int32_t>(i);
      break;
    }
  }
  Str code_no_cmt = (cmt_pos >= 0) ? raw_code.slice(0u, static_cast<uint32_t>(cmt_pos)) : raw_code;
  if (cmt_pos >= 0) out_cmt = raw_code.slice(static_cast<uint32_t>(cmt_pos), raw_code.n);

  Str tr = code_no_cmt.trim();
  if (tr.n < 3u || tr.p[tr.n - 1u] != ';') return false;
  Str body_s = tr.slice(0u, tr.n - 1u).trim();
  if (body_s.empty()) return false;

  static const char* const kBadKw[] = {
      "return", "goto", "if", "while", "for", "switch", "else", "do",
      "break", "continue", "case", "default"
  };
  for (int i = 0; i < 12; ++i) {
    if (starts_with_kw(body_s, kBadKw[i])) return false;
  }

  out_has_excl_qual = body_s.has_word(str_c("static")) ||
                      body_s.has_word(str_c("volatile")) ||
                      body_s.has_word(str_c("const")) ||
                      body_s.has_word(str_c("_Alignas")) ||
                      body_s.starts_with_c("_Alignas(");

  AVec<Str> parts{};
  if (!split_top(a, body_s, ',', parts)) { oom = true; return false; }
  if (parts.len == 0u) return false;

  auto find_top_eq = [](Str s) -> int32_t {
    for (uint32_t k = 0u, dp = 0u, brk = 0u, brc = 0u; k < s.n; ++k) {
      char ch = s.p[k];
      if (ch == '"' || ch == '\'') {
        char q = ch;
        ++k;
        while (k < s.n && s.p[k] != q) {
          if (s.p[k] == '\\' && k + 1u < s.n) ++k;
          ++k;
        }
        continue;
      }
      if (ch == '(') ++dp;
      else if (ch == ')' && dp > 0u) --dp;
      else if (ch == '[') ++brk;
      else if (ch == ']' && brk > 0u) --brk;
      else if (ch == '{') ++brc;
      else if (ch == '}' && brc > 0u) --brc;
      else if (dp == 0u && brk == 0u && brc == 0u && ch == '=') {
        return static_cast<int32_t>(k);
      }
    }
    return -1;
  };

  // Parse first part to extract base_ty and item 0
  Str p0 = parts[0].trim();
  int32_t eq0 = find_top_eq(p0);
  Str lhs0 = (eq0 >= 0 ? p0.slice(0u, static_cast<uint32_t>(eq0)) : p0).trim();
  if (lhs0.find_c("(*)") >= 0 || lhs0.find_c("(* ") >= 0) return false;

  int32_t lb0 = -1;
  for (uint32_t k = 0u; k < lhs0.n; ++k) {
    if (lhs0.p[k] == '[') { lb0 = static_cast<int32_t>(k); break; }
  }
  uint32_t end0 = (lb0 >= 0) ? static_cast<uint32_t>(lb0) : lhs0.n;
  while (end0 > 0u && is_ws(lhs0.p[end0 - 1u])) --end0;
  uint32_t st0 = end0;
  while (st0 > 0u && is_word(lhs0.p[st0 - 1u])) --st0;
  Str name0 = lhs0.slice(st0, end0);
  if (!is_ident_exact(name0) || is_keyword(name0) || is_type_word(name0)) return false;

  uint32_t stars0 = 0u;
  uint32_t base_end = st0;
  while (base_end > 0u) {
    while (base_end > 0u && is_ws(lhs0.p[base_end - 1u])) --base_end;
    if (base_end > 0u && lhs0.p[base_end - 1u] == '*') {
      ++stars0;
      --base_end;
      continue;
    }
    break;
  }
  Str base_ty = lhs0.slice(0u, base_end).trim();
  if (base_ty.empty()) return false;
  // Reject function calls or parenthesized expressions mistaken for decls (unless _Alignas)
  if (!out_has_excl_qual && (base_ty.find_char('(') >= 0 || base_ty.find_char(';') >= 0)) return false;

  MultiDeclItemR15 it0{};
  it0.name = name0;
  it0.stars = stars0;
  it0.is_arr = (lb0 >= 0);
  it0.arr_suffix = (lb0 >= 0) ? lhs0.slice(static_cast<uint32_t>(lb0), lhs0.n).trim() : Str{nullptr, 0u};
  it0.has_init = (eq0 >= 0);
  it0.init = (eq0 >= 0) ? p0.slice(static_cast<uint32_t>(eq0) + 1u, p0.n).trim() : Str{nullptr, 0u};
  it0.raw_part = p0;
  if (!out_items.push(a, it0)) { oom = true; return false; }

  for (uint32_t pi = 1u; pi < parts.len; ++pi) {
    Str part = parts[pi].trim();
    if (part.empty()) return false;
    int32_t eqp = find_top_eq(part);
    Str dl = (eqp >= 0 ? part.slice(0u, static_cast<uint32_t>(eqp)) : part).trim();
    if (dl.find_c("(*)") >= 0 || dl.find_c("(* ") >= 0) return false;
    uint32_t stars = 0u, q = 0u;
    while (q < dl.n) {
      while (q < dl.n && is_ws(dl.p[q])) ++q;
      if (q < dl.n && dl.p[q] == '*') { ++stars; ++q; continue; }
      break;
    }
    while (q < dl.n && is_ws(dl.p[q])) ++q;
    if (q >= dl.n || !is_ident_start(dl.p[q])) return false;
    uint32_t ns = q;
    while (q < dl.n && is_word(dl.p[q])) ++q;
    Str nm = dl.slice(ns, q);
    if (!is_ident_exact(nm) || is_keyword(nm) || is_type_word(nm)) return false;
    while (q < dl.n && is_ws(dl.p[q])) ++q;
    bool is_arr = false;
    Str arr_suf{};
    if (q < dl.n) {
      if (dl.p[q] != '[') return false;
      is_arr = true;
      arr_suf = dl.slice(q, dl.n).trim();
    }
    MultiDeclItemR15 it{};
    it.name = nm;
    it.stars = stars;
    it.is_arr = is_arr;
    it.arr_suffix = arr_suf;
    it.has_init = (eqp >= 0);
    it.init = (eqp >= 0) ? part.slice(static_cast<uint32_t>(eqp) + 1u, part.n).trim() : Str{nullptr, 0u};
    it.raw_part = part;
    if (!out_items.push(a, it)) { oom = true; return false; }
  }

  out_base_ty = base_ty;
  return true;
}

static Str build_multi_decl_without_r15(
    VolatileArena& a, Str base_ty, const AVec<MultiDeclItemR15>& items,
    uint32_t skip_idx, bool& oom) {
  StrBuf sb{};
  sb.push_str(a, base_ty);
  sb.push_ch(a, ' ');
  bool first = true;
  for (uint32_t i = 0u; i < items.len; ++i) {
    if (i == skip_idx) continue;
    if (!first) sb.push_c(a, ", ");
    first = false;
    for (uint32_t s = 0u; s < items[i].stars; ++s) sb.push_ch(a, '*');
    sb.push_str(a, items[i].name);
    if (items[i].is_arr && !items[i].arr_suffix.empty()) {
      sb.push_str(a, items[i].arr_suffix);
    }
    if (items[i].has_init) {
      sb.push_c(a, " = ");
      sb.push_str(a, items[i].init);
    }
  }
  sb.push_ch(a, ';');
  if (a.oom) { oom = true; return {}; }
  return sb.view();
}

static void collect_var_types_r11_post(
    VolatileArena& a, const SigInfo& sig, const AVec<StyleRec>& body,
    StrMap& out_types, StrSet& out_ptr_arr, StrSet& out_const_ptr, StrSet& out_ambiguous, bool& oom) {
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    Str k = sig.params.items[i].key;
    Str v = sig.params.items[i].val.trim();
    if (!out_types.set(a, k, v)) { oom = true; return; }
    if (v.has_word(str_c("const"))) {
      if (!out_const_ptr.add(a, k)) { oom = true; return; }
    }
    if (v.find_char('*') >= 0 && v.find_c("(*)") < 0) {
      if (!out_ptr_arr.add(a, k)) { oom = true; return; }
    }
  }
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank() || !r.is_decl()) continue;
    Str rc = r.code.trim();
    if (rc.empty() || rc.p[rc.n - 1u] != ';') continue;
    AVec<Str> parts{};
    if (!split_top(a, rc.slice(0u, rc.n - 1u).trim(), ',', parts) || parts.len == 0u) {
      oom = true; return;
    }
    Str p0 = parts[0].trim();
    int32_t eq0 = -1;
    for (uint32_t k = 0u, dp = 0u; k < p0.n; ++k) {
      if (p0.p[k] == '(' || p0.p[k] == '[') ++dp;
      else if (p0.p[k] == ')' || p0.p[k] == ']') --dp;
      else if (dp == 0 && p0.p[k] == '=') { eq0 = static_cast<int32_t>(k); break; }
    }
    Str lhs0 = (eq0 >= 0 ? p0.slice(0u, static_cast<uint32_t>(eq0)) : p0).trim();
    int32_t sp = -1;
    for (int64_t k = static_cast<int64_t>(lhs0.n) - 1LL; k >= 0LL; --k) {
      if (is_ws(lhs0.p[static_cast<uint32_t>(k)])) { sp = static_cast<int32_t>(k); break; }
    }
    if (sp <= 0) continue;
    Str base_ty = lhs0.slice(0u, static_cast<uint32_t>(sp)).trim();
    while (!base_ty.empty() && base_ty.p[base_ty.n - 1u] == '*') {
      base_ty = base_ty.slice(0u, base_ty.n - 1u).trim();
    }
    for (uint32_t pi = 0u; pi < parts.len; ++pi) {
      Str part = parts[pi].trim();
      int32_t eqp = -1;
      for (uint32_t k = 0u, dp = 0u; k < part.n; ++k) {
        if (part.p[k] == '(' || part.p[k] == '[') ++dp;
        else if (part.p[k] == ')' || part.p[k] == ']') --dp;
        else if (dp == 0 && part.p[k] == '=') { eqp = static_cast<int32_t>(k); break; }
      }
      Str dl = (eqp >= 0 ? part.slice(0u, static_cast<uint32_t>(eqp)) : part).trim();
      bool is_arr = (dl.find_char('[') >= 0);
      bool is_ptr = (dl.find_char('*') >= 0 || base_ty.find_char('*') >= 0) &&
                    dl.find_c("(*)") < 0 && base_ty.find_c("(*)") < 0;
      uint32_t end = dl.n;
      if (is_arr) {
        int32_t lb = dl.find_char('[');
        if (lb >= 0) end = static_cast<uint32_t>(lb);
      }
      while (end > 0u && is_ws(dl.p[end - 1u])) --end;
      uint32_t st = end;
      while (st > 0u && is_word(dl.p[st - 1u])) --st;
      Str vname = dl.slice(st, end);
      if (!is_ident_exact(vname)) continue;

      Str rec_ty = (is_ptr || is_arr) ? str_c("__ptr_or_arr__") : base_ty;
      if (out_types.has(vname)) {
        if (!out_types.get(vname).eq(rec_ty)) {
          if (!out_ambiguous.add(a, vname)) { oom = true; return; }
        }
      } else {
        if (!out_types.set(a, vname, rec_ty)) { oom = true; return; }
      }
      if (base_ty.has_word(str_c("const"))) {
        if (!out_const_ptr.add(a, vname)) { oom = true; return; }
      }
      if (is_ptr || is_arr) {
        if (!out_ptr_arr.add(a, vname)) { oom = true; return; }
      }
    }
  }
}

static bool is_nonneg_u32_lit_no_long_r11_post(Str tok, uint64_t& out) {
  Str t = tok.trim();
  if (t.empty() || t.find_char('.') >= 0) return false;
  bool is_hex = t.starts_with_c("0x") || t.starts_with_c("0X");
  for (uint32_t i = 0u; i < t.n; ++i) {
    if ((t.p[i] == 'l' || t.p[i] == 'L') && !is_hex) return false;
  }
  if (is_hex && (t.ends_with_c("l") || t.ends_with_c("L"))) return false;
  if (!parse_u64_lit_token(t, out)) return false;
  bool is_oct = (!is_hex && t.n > 1u && t.p[0] == '0' && is_digit(t.p[1]));
  bool has_u = t.ends_with_c("u") || t.ends_with_c("U");
  if (!is_hex && !is_oct && !has_u) return out <= 0x7FFFFFFFULL;
  return out <= 0xFFFFFFFFULL;
}

static bool is_strict_plain_char_base_r19_post(Str raw) {
  Str t = raw.trim();
  for (;;) {
    if (starts_with_kw(t, "const")) { t = t.slice(5u, t.n).trim(); continue; }
    if (starts_with_kw(t, "static")) { t = t.slice(6u, t.n).trim(); continue; }
    if (starts_with_kw(t, "register")) { t = t.slice(8u, t.n).trim(); continue; }
    break;
  }
  return t.eq_c("char");
}

static bool is_strict_char_ptr_param_r19_post(Str raw) {
  Str t = raw.trim();
  if (t.find_c("(*") >= 0 || t.find_c("( *") >= 0) return false;
  uint32_t star_cnt = 0u;
  int32_t star_pos = -1;
  for (uint32_t i = 0u; i < t.n; ++i) {
    if (t.p[i] == '*') { ++star_cnt; star_pos = static_cast<int32_t>(i); }
  }
  if (star_cnt != 1u || star_pos <= 0) return false;
  Str after = t.slice(static_cast<uint32_t>(star_pos) + 1u, t.n).trim();
  while (!after.empty()) {
    if (starts_with_kw(after, "const")) { after = after.slice(5u, after.n).trim(); continue; }
    if (starts_with_kw(after, "restrict")) { after = after.slice(8u, after.n).trim(); continue; }
    if (starts_with_kw(after, "volatile")) { after = after.slice(8u, after.n).trim(); continue; }
    return false;
  }
  return is_strict_plain_char_base_r19_post(t.slice(0u, static_cast<uint32_t>(star_pos)));
}

static void strip_redundant_void_ptr_call_args_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrMap var_types{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  bool oom = false;
  collect_var_types_r11_post(a, sig, body, var_types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  // Round 19 Component 4: collect strictly `char *` / `const char *` / `char[N]` / `const char[N]` variables
  StrSet char_ptr_arr{};
  StrSet non_char_ptr_arr{};
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    Str k = sig.params.items[i].key;
    Str v = sig.params.items[i].val.trim();
    if (is_strict_char_ptr_param_r19_post(v)) {
      if (!char_ptr_arr.add(a, k)) { ctx.oom = true; return; }
    } else {
      if (!non_char_ptr_arr.add(a, k)) { ctx.oom = true; return; }
    }
  }
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    Str rc = r.code.trim();
    bool has_alignas = rc.starts_with_c("_Alignas(");
    if (!r.is_decl() && !has_alignas) continue;
    if (has_alignas) {
      int32_t ac = match_paren(rc, 8u);
      if (ac <= 8 || static_cast<uint32_t>(ac) + 1u >= rc.n) continue;
      rc = rc.slice(static_cast<uint32_t>(ac) + 1u, rc.n).trim();
    }
    if (rc.empty() || rc.p[rc.n - 1u] != ';') continue;
    AVec<Str> parts{};
    if (!split_top(a, rc.slice(0u, rc.n - 1u).trim(), ',', parts) || parts.len == 0u) {
      if (ctx.check_oom()) return;
      continue;
    }
    Str p0 = parts[0].trim();
    int32_t eq0 = -1;
    for (uint32_t k = 0u, dp = 0u; k < p0.n; ++k) {
      if (p0.p[k] == '(' || p0.p[k] == '[') ++dp;
      else if (p0.p[k] == ')' || p0.p[k] == ']') --dp;
      else if (dp == 0u && p0.p[k] == '=') { eq0 = static_cast<int32_t>(k); break; }
    }
    Str lhs0 = (eq0 >= 0 ? p0.slice(0u, static_cast<uint32_t>(eq0)) : p0).trim();
    int32_t sp = -1;
    for (int64_t k = static_cast<int64_t>(lhs0.n) - 1LL; k >= 0LL; --k) {
      if (is_ws(lhs0.p[static_cast<uint32_t>(k)])) { sp = static_cast<int32_t>(k); break; }
    }
    if (sp <= 0) continue;
    Str base_raw = lhs0.slice(0u, static_cast<uint32_t>(sp)).trim();
    uint32_t base_stars = 0u;
    Str base_ty = base_raw;
    while (!base_ty.empty() && base_ty.p[base_ty.n - 1u] == '*') {
      ++base_stars;
      base_ty = base_ty.slice(0u, base_ty.n - 1u).trim();
    }
    bool base_is_char = is_strict_plain_char_base_r19_post(base_ty);
    for (uint32_t pi = 0u; pi < parts.len; ++pi) {
      Str part = parts[pi].trim();
      int32_t eqp = -1;
      for (uint32_t k = 0u, dp = 0u; k < part.n; ++k) {
        if (part.p[k] == '(' || part.p[k] == '[') ++dp;
        else if (part.p[k] == ')' || part.p[k] == ']') --dp;
        else if (dp == 0u && part.p[k] == '=') { eqp = static_cast<int32_t>(k); break; }
      }
      Str dl = (eqp >= 0 ? part.slice(0u, static_cast<uint32_t>(eqp)) : part).trim();
      uint32_t brk_cnt = 0u;
      for (uint32_t k = 0u; k < dl.n; ++k) {
        if (dl.p[k] == '[') ++brk_cnt;
      }
      uint32_t star_cnt = (pi == 0u) ? base_stars : 0u;
      uint32_t scan_end = dl.n;
      int32_t first_lb = dl.find_char('[');
      if (first_lb >= 0) scan_end = static_cast<uint32_t>(first_lb);
      uint32_t dl_stars = 0u;
      for (uint32_t k = (pi == 0u ? static_cast<uint32_t>(sp) : 0u); k < scan_end; ++k) {
        if (dl.p[k] == '*') ++dl_stars;
      }
      star_cnt += dl_stars;
      uint32_t end = scan_end;
      while (end > 0u && is_ws(dl.p[end - 1u])) --end;
      uint32_t st = end;
      while (st > 0u && is_word(dl.p[st - 1u])) --st;
      Str vname = dl.slice(st, end);
      if (!is_ident_exact(vname)) continue;
      bool has_fnptr = (dl.find_c("(*") >= 0 || dl.find_c("( *") >= 0 ||
                        base_raw.find_c("(*") >= 0 || base_raw.find_c("( *") >= 0);
      bool ok_char_pa = base_is_char && !has_fnptr &&
                        ((star_cnt == 1u && brk_cnt == 0u) || (star_cnt == 0u && brk_cnt == 1u));
      if (ok_char_pa) {
        if (!char_ptr_arr.add(a, vname)) { ctx.oom = true; return; }
      } else {
        if (!non_char_ptr_arr.add(a, vname)) { ctx.oom = true; return; }
      }
    }
  }

  // 0..14: void* / const void* fns; 15..28: const char* fns
  static const char* const kFns[] = {
    "memcpy", "memmove", "memset", "memcmp", "free", "bzero", "realloc",
    "munmap", "mprotect", "qsort", "fread", "shmdt", "fwrite", "memchr", "bsearch",
    "strlen", "puts", "strchr", "strrchr", "stat", "open",
    "strcmp", "strncmp", "strstr", "fopen",
    "strcpy", "strncpy", "strcat", "strncat"
  };

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    StyleRec& r = body[bi];
    if (r.removed() || r.blank() ||
        (r.code.find_c("void") < 0 && r.code.find_c("char") < 0)) continue;

    Str s = r.code;
    StrBuf sb{};
    bool any_rep = false;
    uint32_t copied = 0u;

    for (uint32_t pos = 0u; pos < s.n; ++pos) {
      if (s.p[pos] == '"' || s.p[pos] == '\'') {
        char qch = s.p[pos++];
        while (pos < s.n && s.p[pos] != qch) {
          if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos;
          ++pos;
        }
        continue;
      }
      int matched_fn = -1;
      for (int fi = 0; fi < 29; ++fi) {
        Str fn = str_c(kFns[fi]);
        if (pos + fn.n < s.n && bytes_eq(s.p + pos, fn.p, fn.n) &&
            (pos == 0u || (!is_word(s.p[pos - 1u]) && s.p[pos - 1u] != '.' &&
                           !(pos >= 2u && s.p[pos - 2u] == '-' && s.p[pos - 1u] == '>')))) {
          uint32_t lp = pos + fn.n;
          while (lp < s.n && is_ws(s.p[lp])) ++lp;
          if (lp < s.n && s.p[lp] == '(') { matched_fn = fi; break; }
        }
      }
      if (matched_fn < 0) continue;

      uint32_t lp = pos + static_cast<uint32_t>(str_c(kFns[matched_fn]).n);
      while (lp < s.n && is_ws(s.p[lp])) ++lp;
      int32_t d = 0;
      uint32_t rp = lp;
      bool found_rp = false;
      bool in_str = false;
      for (; rp < s.n; ++rp) {
        char ch = s.p[rp];
        if (ch == '"' && (rp == 0u || s.p[rp - 1u] != '\\')) in_str = !in_str;
        if (in_str) continue;
        if (ch == '(') ++d;
        else if (ch == ')') { --d; if (d == 0) { found_rp = true; break; } }
      }
      if (!found_rp) continue;

      // Never strip inside sizeof(...)
      {
        int32_t sz_d = 0;
        bool in_sz = false;
        for (int64_t szp = static_cast<int64_t>(pos) - 1LL; szp >= 0LL; --szp) {
          char c = s.p[static_cast<uint32_t>(szp)];
          if (c == ')') ++sz_d;
          else if (c == '(') {
            if (sz_d > 0) --sz_d;
            else {
              uint32_t sk = static_cast<uint32_t>(szp);
              while (sk > 0u && is_ws(s.p[sk - 1u])) --sk;
              if (sk >= 6u && bytes_eq(s.p + sk - 6u, "sizeof", 6u) &&
                  (sk == 6u || !is_word(s.p[sk - 7u]))) {
                in_sz = true;
                break;
              }
            }
          }
        }
        if (in_sz) { pos = rp; continue; }
      }

      AVec<Str> args{};
      if (!split_top(a, s.slice(lp + 1u, rp), ',', args) || args.len == 0u) {
        if (ctx.check_oom()) return;
        continue;
      }

      bool call_changed = false;
      StrBuf csb{};
      csb.push_str(a, s.slice(pos, lp + 1u));
      for (uint32_t ai = 0u; ai < args.len; ++ai) {
        if (ai > 0u) csb.push_c(a, ", ");
        Str arg = args[ai].trim();
        bool stripped = false;
        if (matched_fn < 15 && arg.n > 0u && arg.p[0] == '(') {
          uint32_t k = 1u;
          while (k < arg.n && is_ws(arg.p[k])) ++k;
          if (k + 6u <= arg.n && bytes_eq(arg.p + k, "const", 5u) && is_ws(arg.p[k + 5u])) {
            k += 5u;
            while (k < arg.n && is_ws(arg.p[k])) ++k;
          }
          if (k + 4u <= arg.n && bytes_eq(arg.p + k, "void", 4u)) {
            k += 4u;
            while (k < arg.n && is_ws(arg.p[k])) ++k;
            if (k < arg.n && arg.p[k] == '*') {
              ++k;
              while (k < arg.n && is_ws(arg.p[k])) ++k;
              if (k < arg.n && arg.p[k] == ')') {
                Str rest = arg.slice(k + 1u, arg.n).trim();
                Str inner = strip_parens_r11_post(rest);
                bool pos_ok = (matched_fn <= 1 || matched_fn == 3 || matched_fn == 14) ? (ai <= 1u) : (ai == 0u);
                if (!pos_ok) { csb.push_str(a, arg); continue; }
                bool allow_const = (matched_fn == 3 || matched_fn >= 11) || (ai == 1u && (matched_fn == 0 || matched_fn == 1));
                bool bad_fn_ptr = false;
                if (is_ident_exact(inner)) {
                  Str ivt = var_types.get(inner);
                  if (ivt.find_c("(*)") >= 0 || ivt.find_c("(* ") >= 0) bad_fn_ptr = true;
                }
                if (bad_fn_ptr) { csb.push_str(a, arg); continue; }
                bool is_addr = false;
                if (inner.n >= 2u && inner.p[0] == '&' && inner.p[1] != '&') {
                  Str tgt = inner.slice(1u, inner.n).trim();
                  if (tgt.n > 0u && is_word(tgt.p[0]) && !is_digit(tgt.p[0])) {
                    uint32_t ti = 0u;
                    while (ti < tgt.n && is_word(tgt.p[ti])) ++ti;
                    Str base_id = tgt.slice(0u, ti);
                    bool ok_tgt = true;
                    while (ti < tgt.n) {
                      while (ti < tgt.n && is_ws(tgt.p[ti])) ++ti;
                      if (ti >= tgt.n) break;
                      if (tgt.p[ti] == '[') {
                        int32_t brk = 1;
                        ++ti;
                        while (ti < tgt.n && brk > 0) {
                          if (tgt.p[ti] == '[') ++brk;
                          else if (tgt.p[ti] == ']') --brk;
                          ++ti;
                        }
                        if (brk != 0) { ok_tgt = false; break; }
                      } else if (tgt.p[ti] == '.') {
                        ++ti;
                        while (ti < tgt.n && is_ws(tgt.p[ti])) ++ti;
                        if (ti >= tgt.n || !is_word(tgt.p[ti]) || is_digit(tgt.p[ti])) { ok_tgt = false; break; }
                        while (ti < tgt.n && is_word(tgt.p[ti])) ++ti;
                      } else {
                        ok_tgt = false; break;
                      }
                    }
                    if (ok_tgt && (allow_const || (!ambiguous.has(base_id) && !const_ptr.has(base_id)))) {
                      is_addr = true;
                    }
                  }
                }
                bool is_str = (inner.n >= 2u && inner.p[0] == '"' && inner.p[inner.n - 1u] == '"');
                bool is_ptr_var = (is_ident_exact(inner) && !ambiguous.has(inner) && ptr_arr.has(inner));
                if (is_ptr_var && !allow_const && const_ptr.has(inner)) is_ptr_var = false;
                if (is_addr || is_str || is_ptr_var) {
                  csb.push_str(a, rest);
                  stripped = true;
                  call_changed = true;
                }
              }
            }
          }
        } else if (matched_fn >= 15 && arg.n > 0u && arg.p[0] == '(') {
          bool pos_ok = (matched_fn <= 20) ? (ai == 0u) : (matched_fn <= 24 ? (ai <= 1u) : (ai == 1u));
          if (pos_ok) {
            uint32_t k = 1u;
            while (k < arg.n && is_ws(arg.p[k])) ++k;
            if (k + 6u <= arg.n && bytes_eq(arg.p + k, "const", 5u) && is_ws(arg.p[k + 5u])) {
              k += 5u;
              while (k < arg.n && is_ws(arg.p[k])) ++k;
              if (k + 4u <= arg.n && bytes_eq(arg.p + k, "char", 4u)) {
                k += 4u;
                while (k < arg.n && is_ws(arg.p[k])) ++k;
                if (k < arg.n && arg.p[k] == '*') {
                  ++k;
                  while (k < arg.n && is_ws(arg.p[k])) ++k;
                  if (k < arg.n && arg.p[k] == ')') {
                    Str rest = arg.slice(k + 1u, arg.n).trim();
                    Str inner = strip_parens_r11_post(rest);
                    bool is_str = (inner.n >= 2u && inner.p[0] == '"' && inner.p[inner.n - 1u] == '"');
                    bool is_char_var = (is_ident_exact(inner) && !ambiguous.has(inner) &&
                                        char_ptr_arr.has(inner) && !non_char_ptr_arr.has(inner));
                    if (is_str || is_char_var) {
                      csb.push_str(a, rest);
                      stripped = true;
                      call_changed = true;
                    }
                  }
                }
              }
            }
          }
        }
        if (!stripped) csb.push_str(a, arg);
      }
      csb.push_ch(a, ')');
      if (call_changed) {
        sb.push_str(a, s.slice(copied, pos));
        sb.push_str(a, csb.view());
        copied = rp + 1u;
        pos = copied - 1u;
        any_rep = true;
      }
    }
    if (any_rep) {
      sb.push_str(a, s.slice(copied, s.n));
      if (ctx.check_oom()) return;
      r.code = sb.view();
    }
  }

  // Also strip `(void *)p` in `return (void *)p;` when active_sig.ret is `void *` or `const void *`
  {
    Str ret_t = sig.ret.trim();
    bool ret_void_ptr = false;
    bool ret_const = false;
    if (ret_t.starts_with_c("const ")) {
      ret_const = true;
      ret_t = ret_t.slice(6u, ret_t.n).trim();
    }
    if (ret_t.starts_with_c("void")) {
      Str rt2 = ret_t.slice(4u, ret_t.n).trim();
      if (rt2.eq_c("*")) ret_void_ptr = true;
    }
    if (ret_void_ptr) {
      for (uint32_t bi = 0u; bi < body.len; ++bi) {
        StyleRec& r = body[bi];
        if (r.removed() || r.blank() || r.is_decl()) continue;
        Str tr = r.code.trim();
        if (!starts_with_kw(tr, "return") || tr.n < 15u || tr.p[tr.n - 1u] != ';') continue;
        Str expr = tr.slice(6u, tr.n - 1u).trim();
        Str rest{nullptr, 0u};
        if (expr.starts_with_c("(void *)")) rest = expr.slice(8u, expr.n).trim();
        else if (expr.starts_with_c("(void*)")) rest = expr.slice(7u, expr.n).trim();
        else continue;
        while (rest.n >= 2u && rest.p[0] == '(' &&
               match_paren(rest, 0u) == static_cast<int32_t>(rest.n - 1u)) {
          rest = rest.slice(1u, rest.n - 1u).trim();
        }
        if (!is_ident_exact(rest) || ambiguous.has(rest) || !ptr_arr.has(rest)) continue;
        if (!ret_const && const_ptr.has(rest)) continue;
        StrBuf rsb{};
        rsb.push_c(a, "return ");
        rsb.push_str(a, rest);
        rsb.push_ch(a, ';');
        if (ctx.check_oom()) return;
        r.code = rsb.view();
      }
    }
  }
}

static bool is_u32_exact_r13_post(Str ty) {
  Str t = strip_qual_prefix_post(ty);
  return t.eq_c("uint32_t") || t.eq_c("uint32") || t.eq_c("unsigned int") || t.eq_c("unsigned __int32");
}

static bool is_i32_exact_r13_post(Str ty) {
  Str t = strip_qual_prefix_post(ty);
  return t.eq_c("int32_t") || t.eq_c("int32") || t.eq_c("int") || t.eq_c("signed int") || t.eq_c("__int32");
}

static bool is_safe_32bit_rhs_expr_r13_post(
    Str expr, const StrMap& var_types, const StrSet& ptr_arr,
    const StrSet& ambiguous, const StrSet& floats) {
  Str e = expr.trim();
  if (e.empty()) return false;
  int32_t dp = 0, brk = 0;
  for (uint32_t i = 0u; i < e.n; ++i) {
    char c = e.p[i];
    if (c == '"') return false;
    if (c == '\'') {
      ++i;
      while (i < e.n && e.p[i] != '\'') {
        if (e.p[i] == '\\' && i + 1u < e.n) ++i;
        ++i;
      }
      continue;
    }
    if (c == '(') ++dp;
    else if (c == ')') { --dp; if (dp < 0) return false; }
    else if (c == '[') ++brk;
    else if (c == ']') { --brk; if (brk < 0) return false; }
    else if (dp == 0 && brk == 0 && (c == ',' || c == '?' || c == ':')) return false;
    if (c == '<' && i + 1u < e.n && e.p[i + 1u] == '<') return false;
    if (c == '&' && (i + 1u >= e.n || e.p[i + 1u] != '&')) {
      uint32_t p = i + 1u;
      while (p < e.n && is_ws(e.p[p])) ++p;
      if (p < e.n && (is_ident_start(e.p[p]) || e.p[p] == '(')) {
        // Reject unary `&obj` if preceded by operator/start (not binary `&`)
        uint32_t b = i;
        while (b > 0u && is_ws(e.p[b - 1u])) --b;
        if (b == 0u || (!is_word(e.p[b - 1u]) && e.p[b - 1u] != ')' && e.p[b - 1u] != ']')) {
          return false;
        }
      }
    }
    if (is_digit(c) && (i == 0u || !is_word(e.p[i - 1u]))) {
      uint32_t st = i;
      bool is_hex_l = (i + 1u < e.n && c == '0' && (e.p[i + 1u] == 'x' || e.p[i + 1u] == 'X'));
      while (i < e.n && (is_word(e.p[i]) || e.p[i] == '.')) {
        if (e.p[i] == '.') return false;
        if ((e.p[i] == 'L' || e.p[i] == 'l') && i + 1u < e.n && (e.p[i + 1u] == 'L' || e.p[i + 1u] == 'l')) return false;
        if (!is_hex_l && (e.p[i] == 'e' || e.p[i] == 'E' || e.p[i] == 'f' || e.p[i] == 'F')) return false;
        if (is_hex_l && (e.p[i] == 'p' || e.p[i] == 'P')) return false;
        ++i;
      }
      (void)st;
      --i;
      continue;
    }
    if (is_ident_start(c)) {
      uint32_t st = i;
      while (i < e.n && is_word(e.p[i])) ++i;
      Str id = e.slice(st, i);
      uint32_t q = i;
      while (q < e.n && is_ws(e.p[q])) ++q;
      if (q < e.n && e.p[q] == '(') return false;
      if (floats.has(id) || ptr_arr.has(id) || ambiguous.has(id)) return false;
      Str vt = var_types.get(id);
      if (!vt.empty() && (vt.find_char('*') >= 0 || vt.eq_c("__ptr_or_arr__") || is_float_type(vt))) {
        return false;
      }
      --i;
    }
  }
  return dp == 0 && brk == 0;
}

static void strip_redundant_u32_i32_casts_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body, const StrSet& floats_in) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrMap var_types{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  bool oom = false;
  collect_var_types_r11_post(a, sig, body, var_types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  StrSet floats{};
  for (uint32_t i = 0u; i < floats_in.items.len; ++i) {
    if (!floats.add(a, floats_in.items[i])) { ctx.oom = true; return; }
  }
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    if (is_float_type(sig.params.items[i].val)) {
      if (!floats.add(a, sig.params.items[i].key)) { ctx.oom = true; return; }
    }
  }
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank() || !r.is_decl()) continue;
    ParsedDecl pd = parse_decl(r.code);
    if (pd.valid && is_float_type(pd.type)) {
      if (!floats.add(a, pd.name)) { ctx.oom = true; return; }
    }
  }

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    StyleRec& r = body[bi];
    if (r.removed() || r.blank() || r.is_decl()) continue;

    // (a) Assignment RHS: `lhs = (T)(inner);`
    {
      AssignPair ap = c_parse_assign(r.code.trim());
      if (ap.valid && is_ident_exact(ap.lhs) && !ambiguous.has(ap.lhs)) {
        Str lvt = var_types.get(ap.lhs);
        bool lu = is_u32_exact_r13_post(lvt);
        bool li = !lu && is_i32_exact_r13_post(lvt);
        if (lu || li) {
          Str rhs = ap.rhs.trim();
          if (rhs.n > 5u && rhs.p[0] == '(') {
            int32_t c_cp = match_paren(rhs, 0u);
            if (c_cp > 1 && static_cast<uint32_t>(c_cp) + 1u < rhs.n) {
              Str cty = rhs.slice(1u, static_cast<uint32_t>(c_cp)).trim();
              bool match_cast = lu ? (cty.eq_c("uint32_t") || cty.eq_c("uint32") || cty.eq_c("unsigned int"))
                                   : (cty.eq_c("int32_t") || cty.eq_c("int32") || cty.eq_c("int"));
              if (match_cast) {
                Str rest = rhs.slice(static_cast<uint32_t>(c_cp) + 1u, rhs.n).trim();
                if (rest.n >= 3u && rest.p[0] == '(' &&
                    match_paren(rest, 0u) == static_cast<int32_t>(rest.n - 1u)) {
                  Str inner = rest.slice(1u, rest.n - 1u).trim();
                  if (is_safe_32bit_rhs_expr_r13_post(inner, var_types, ptr_arr, ambiguous, floats)) {
                    StrBuf nsb{};
                    nsb.push_str(a, ap.lhs);
                    nsb.push_c(a, " = ");
                    nsb.push_str(a, inner);
                    nsb.push_ch(a, ';');
                    if (ctx.check_oom()) return;
                    r.code = nsb.view();
                  }
                }
              }
            }
          }
        }
      }
    }

    // (b) Unary cast `(uint32_t)x` / `(unsigned int)x` / `(int32_t)x` / `(int)x`
    Str s = r.code;
    if (s.find_c("(uint32_t)") < 0 && s.find_c("(uint32)") < 0 && s.find_c("(unsigned int)") < 0 &&
        s.find_c("(int32_t)") < 0 && s.find_c("(int32)") < 0 && s.find_c("(int)") < 0) {
      continue;
    }
    StrBuf sb{};
    bool any = false;
    uint32_t pos = 0u;
    AVec<Str> call_stack{};
    while (pos < s.n) {
      if (s.p[pos] == '"' || s.p[pos] == '\'') {
        uint32_t st = pos;
        char qch = s.p[pos++];
        while (pos < s.n) {
          if (s.p[pos] == '\\' && pos + 1u < s.n) { pos += 2u; continue; }
          if (s.p[pos] == qch) { ++pos; break; }
          ++pos;
        }
        sb.push_str(a, s.slice(st, pos));
        continue;
      }
      if (s.p[pos] == '(') {
        // Check if this '(' opens a function call or a cast
        uint32_t b = pos;
        while (b > 0u && is_ws(s.p[b - 1u])) --b;
        Str fn{};
        if (b > 0u && is_word(s.p[b - 1u])) {
          uint32_t fs = b;
          while (fs > 0u && is_word(s.p[fs - 1u])) --fs;
          Str cand = s.slice(fs, b);
          if (!is_keyword(cand) && !is_type_word(cand)) fn = cand;
        }
        bool in_variadic = false;
        for (uint32_t ci = 0u; ci < call_stack.len; ++ci) {
          if (!call_stack[ci].empty() && is_variadic_call_name_post(call_stack[ci])) {
            in_variadic = true;
            break;
          }
        }
        if (fn.empty() && !in_variadic) {
          int32_t cp = match_paren(s, pos);
          if (cp > static_cast<int32_t>(pos) + 1) {
            Str cty = s.slice(pos + 1u, static_cast<uint32_t>(cp)).trim();
            bool is_u_cast = cty.eq_c("uint32_t") || cty.eq_c("uint32") || cty.eq_c("unsigned int");
            bool is_i_cast = !is_u_cast && (cty.eq_c("int32_t") || cty.eq_c("int32") || cty.eq_c("int"));
            if (is_u_cast || is_i_cast) {
              int32_t prev = static_cast<int32_t>(pos) - 1;
              while (prev >= 0 && is_ws(s.p[static_cast<uint32_t>(prev)])) --prev;
              bool bad_prev = false;
              if (prev >= 0) {
                char pc = s.p[static_cast<uint32_t>(prev)];
                if (pc == '*' || pc == '&' || is_word(pc)) bad_prev = true;
                int32_t sp = prev;
                if (pc == '(') {
                  --sp;
                  while (sp >= 0 && is_ws(s.p[static_cast<uint32_t>(sp)])) --sp;
                }
                if (sp >= 5 && s.slice(static_cast<uint32_t>(sp - 5), static_cast<uint32_t>(sp + 1)).eq_c("sizeof") &&
                    (sp == 5 || !is_word(s.p[static_cast<uint32_t>(sp - 6)]))) {
                  bad_prev = true;
                }
              }
              if (!bad_prev) {
                uint32_t q = static_cast<uint32_t>(cp) + 1u;
                while (q < s.n && is_ws(s.p[q])) ++q;
                if (q < s.n && is_ident_start(s.p[q])) {
                  uint32_t ns = q;
                  while (q < s.n && is_word(s.p[q])) ++q;
                  Str id = s.slice(ns, q);
                  uint32_t aft = q;
                  while (aft < s.n && is_ws(s.p[aft])) ++aft;
                  bool bad_after = (aft < s.n &&
                                    (s.p[aft] == '(' || s.p[aft] == '[' || s.p[aft] == '.' ||
                                     (s.p[aft] == '-' && aft + 1u < s.n && (s.p[aft + 1u] == '>' || s.p[aft + 1u] == '-')) ||
                                     (s.p[aft] == '+' && aft + 1u < s.n && s.p[aft + 1u] == '+') ||
                                     (s.p[aft] == '<' && aft + 1u < s.n && s.p[aft + 1u] == '<') ||
                                     (s.p[aft] == '>' && aft + 1u < s.n && s.p[aft + 1u] == '>')));
                  if (!bad_after && !ambiguous.has(id)) {
                    Str vt = var_types.get(id);
                    bool ok_ty = is_u_cast ? is_u32_exact_r13_post(vt) : is_i32_exact_r13_post(vt);
                    if (ok_ty) {
                      sb.push_str(a, id);
                      pos = q;
                      any = true;
                      continue;
                    }
                  }
                }
              }
            }
          }
        }
        if (!call_stack.push(a, fn)) { ctx.oom = true; return; }
        sb.push_ch(a, '(');
        ++pos;
        continue;
      }
      if (s.p[pos] == ')') {
        if (call_stack.len > 0u) --call_stack.len;
      }
      sb.push_ch(a, s.p[pos]);
      ++pos;
    }
    if (any) {
      if (ctx.check_oom()) return;
      r.code = sb.view();
    }
  }
}

static bool is_expr_u32_guaranteed_r11_post(Str expr, const StrMap& var_types, const StrSet& ambiguous) {
  Str e = strip_parens_r11_post(expr);
  if (e.empty()) return false;
  int32_t dp = 0, brk = 0;
  int32_t op_pos = -1;
  uint32_t op_len = 0u;
  bool is_shift = false;
  for (uint32_t i = 0u; i < e.n; ++i) {
    char c = e.p[i];
    if (c == '(') ++dp;
    else if (c == ')') --dp;
    else if (c == '[') ++brk;
    else if (c == ']') --brk;
    else if (dp == 0 && brk == 0) {
      if (i + 1u < e.n && ((c == '<' && e.p[i + 1u] == '<') || (c == '>' && e.p[i + 1u] == '>'))) {
        op_pos = static_cast<int32_t>(i); op_len = 2u; is_shift = true; break;
      }
      if (c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == '&' || c == '|' || c == '^') {
        if ((c == '+' || c == '-') && i == 0u) continue;
        if (i + 1u < e.n && ((c == '&' && e.p[i + 1u] == '&') || (c == '|' && e.p[i + 1u] == '|'))) return false;
        op_pos = static_cast<int32_t>(i); op_len = 1u; is_shift = false; break;
      }
    }
  }
  if (op_pos <= 0) return false;
  Str lhs = strip_parens_r11_post(e.slice(0u, static_cast<uint32_t>(op_pos)));
  Str rhs = strip_parens_r11_post(e.slice(static_cast<uint32_t>(op_pos) + op_len, e.n));
  if (lhs.empty() || rhs.empty()) return false;
  auto is_u32_id = [&](Str id) {
    return is_ident_exact(id) && !ambiguous.has(id) && is_u32_exact_type_r11_post(var_types.get(id));
  };
  uint64_t llit = 0ULL, rlit = 0ULL;
  bool lu = is_u32_id(lhs), ru = is_u32_id(rhs);
  bool ll = is_nonneg_u32_lit_no_long_r11_post(lhs, llit);
  bool rl = is_nonneg_u32_lit_no_long_r11_post(rhs, rlit);
  if (is_shift) return lu && (ru || rl);
  return (lu && ru) || (lu && rl) || (ll && ru);
}

static bool is_all_le32_tokens_r11_post(Str expr, const StrMap& var_types, const StrSet& ambiguous) {
  Str e = expr.trim();
  if (e.empty()) return false;
  bool in_str = false;
  for (uint32_t i = 0u; i < e.n; ++i) {
    char c = e.p[i];
    if (c == '"' && (i == 0u || e.p[i - 1u] != '\\')) in_str = !in_str;
    if (in_str) return false;
    if (c == '.' || c == '[' || c == ']') return false;
    if (c == '-' && i + 1u < e.n && e.p[i + 1u] == '>') return false;
    if (c == '&') {
      if (i + 1u < e.n && e.p[i + 1u] == '&') { ++i; continue; }
      uint32_t p = i;
      while (p > 0u && is_ws(e.p[p - 1u])) --p;
      if (p == 0u || (!is_word(e.p[p - 1u]) && e.p[p - 1u] != ')')) return false;
    }
    if (is_word(c)) {
      uint32_t st = i;
      while (i < e.n && is_word(e.p[i])) ++i;
      Str tok = e.slice(st, i);
      uint32_t aft = i;
      while (aft < e.n && is_ws(e.p[aft])) ++aft;
      if (aft < e.n && e.p[aft] == '(') return false;
      if (is_digit(tok.p[0])) {
        uint64_t lv = 0ULL;
        if (!is_nonneg_u32_lit_no_long_r11_post(tok, lv)) return false;
      } else {
        if (ambiguous.has(tok) || !is_le32_int_type_r11_post(var_types.get(tok))) return false;
      }
      --i;
    }
  }
  return true;
}

static void strip_redundant_u32_expr_casts_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrMap var_types{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  bool oom = false;
  collect_var_types_r11_post(a, sig, body, var_types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    StyleRec& r = body[bi];
    if (r.removed() || r.blank() || r.code.find_c("uint32_t") < 0) continue;

    if (!r.is_decl()) {
      Str rc = r.code.trim();
      if (rc.n > 1u && rc.p[rc.n - 1u] == ';') {
        Str ws = rc.slice(0u, rc.n - 1u).trim();
        int32_t eqp = -1;
        for (uint32_t k = 0u, dp = 0u; k < ws.n; ++k) {
          if (ws.p[k] == '(' || ws.p[k] == '[') ++dp;
          else if (ws.p[k] == ')' || ws.p[k] == ']') --dp;
          else if (dp == 0 && ws.p[k] == '=') {
            if ((k == 0u || (ws.p[k - 1u] != '!' && ws.p[k - 1u] != '<' && ws.p[k - 1u] != '>')) &&
                (k + 1u >= ws.n || ws.p[k + 1u] != '=')) {
              eqp = static_cast<int32_t>(k); break;
            }
          }
        }
        if (eqp > 0) {
          Str lhs = ws.slice(0u, static_cast<uint32_t>(eqp)).trim();
          Str rhs = ws.slice(static_cast<uint32_t>(eqp) + 1u, ws.n).trim();
          if (is_ident_exact(lhs) && !ambiguous.has(lhs) &&
              is_u32_exact_type_r11_post(var_types.get(lhs)) && rhs.p[0] == '(') {
            int32_t d = 0;
            uint32_t cl = 0u;
            bool found = false;
            for (uint32_t k = 0u; k < rhs.n; ++k) {
              if (rhs.p[k] == '(') ++d;
              else if (rhs.p[k] == ')') { --d; if (d == 0) { cl = k; found = true; break; } }
            }
            if (found && cl > 1u && cl + 1u < rhs.n &&
                rhs.slice(1u, cl).trim().eq_c("uint32_t")) {
              Str rest = rhs.slice(cl + 1u, rhs.n).trim();
              if (rest.p[0] == '(') {
                int32_t rd = 0;
                uint32_t rcl = 0u;
                bool rfound = false;
                for (uint32_t k = 0u; k < rest.n; ++k) {
                  if (rest.p[k] == '(') ++rd;
                  else if (rest.p[k] == ')') { --rd; if (rd == 0) { rcl = k; rfound = true; break; } }
                }
                if (rfound && rcl + 1u == rest.n) {
                  Str inner = strip_parens_r11_post(rest);
                  if (is_all_le32_tokens_r11_post(inner, var_types, ambiguous)) {
                    StrBuf sb{};
                    sb.push_str(a, lhs);
                    sb.push_c(a, " = ");
                    sb.push_str(a, inner);
                    sb.push_ch(a, ';');
                    if (ctx.check_oom()) return;
                    r.code = sb.view();
                    continue;
                  }
                }
              }
            }
          }
        }
      }
    }

    Str s = r.code;
    StrBuf sb{};
    bool any_rep = false;
    uint32_t copied = 0u;
    for (uint32_t pos = 0u; pos + 11u <= s.n; ++pos) {
      if (s.p[pos] != '(') continue;
      uint32_t q = pos;
      while (q > 0u && is_ws(s.p[q - 1u])) --q;
      if (q > 0u && (is_word(s.p[q - 1u]) || s.p[q - 1u] == '*')) continue;

      uint32_t k = pos + 1u;
      while (k < s.n && is_ws(s.p[k])) ++k;
      if (k + 8u > s.n || !bytes_eq(s.p + k, "uint32_t", 8u)) continue;
      k += 8u;
      while (k < s.n && is_ws(s.p[k])) ++k;
      if (k >= s.n || s.p[k] != ')') continue;
      ++k;
      while (k < s.n && is_ws(s.p[k])) ++k;
      if (k >= s.n || s.p[k] != '(') continue;

      int32_t ed = 0;
      uint32_t ecl = k;
      bool found_ecl = false;
      for (; ecl < s.n; ++ecl) {
        if (s.p[ecl] == '(') ++ed;
        else if (s.p[ecl] == ')') { --ed; if (ed == 0) { found_ecl = true; break; } }
      }
      if (!found_ecl) continue;
      uint32_t aft = ecl + 1u;
      while (aft < s.n && is_ws(s.p[aft])) ++aft;
      if (aft < s.n && (s.p[aft] == '[' || s.p[aft] == '(' || s.p[aft] == '.' ||
                        (aft + 1u < s.n && s.p[aft] == '-' && s.p[aft + 1u] == '>'))) {
        continue;
      }

      Str expr = s.slice(k, ecl + 1u);
      if (!is_expr_u32_guaranteed_r11_post(expr, var_types, ambiguous)) continue;

      sb.push_str(a, s.slice(copied, pos));
      sb.push_str(a, expr);
      copied = ecl + 1u;
      pos = copied - 1u;
      any_rep = true;
    }
    if (any_rep) {
      sb.push_str(a, s.slice(copied, s.n));
      if (ctx.check_oom()) return;
      r.code = sb.view();
    }
  }
}

static bool is_expr_u64_guaranteed_r11_post(Str expr, const StrMap& var_types, const StrSet& ambiguous) {
  Str e = strip_parens_r11_post(expr);
  if (e.empty()) return false;
  int32_t dp = 0, brk = 0;
  int32_t op_pos = -1;
  uint32_t op_len = 0u;
  bool is_shift = false;
  for (uint32_t i = 0u; i < e.n; ++i) {
    char c = e.p[i];
    if (c == '(') ++dp;
    else if (c == ')') --dp;
    else if (c == '[') ++brk;
    else if (c == ']') --brk;
    else if (dp == 0 && brk == 0) {
      if (i + 1u < e.n && ((c == '<' && e.p[i + 1u] == '<') || (c == '>' && e.p[i + 1u] == '>'))) {
        op_pos = static_cast<int32_t>(i); op_len = 2u; is_shift = true; break;
      }
      if (c == '+' || c == '-' || c == '*' || c == '/' || c == '%' || c == '&' || c == '|' || c == '^') {
        if ((c == '+' || c == '-') && i == 0u) continue;
        if (i + 1u < e.n && ((c == '&' && e.p[i + 1u] == '&') || (c == '|' && e.p[i + 1u] == '|'))) return false;
        op_pos = static_cast<int32_t>(i); op_len = 1u; is_shift = false; break;
      }
    }
  }
  if (op_pos <= 0) return false;
  Str lhs = strip_parens_r11_post(e.slice(0u, static_cast<uint32_t>(op_pos)));
  Str rhs = strip_parens_r11_post(e.slice(static_cast<uint32_t>(op_pos) + op_len, e.n));
  if (lhs.empty() || rhs.empty()) return false;
  auto is_u64_id = [&](Str id) {
    return is_ident_exact(id) && !ambiguous.has(id) && is_u64_exact_type_r11_post(var_types.get(id));
  };
  uint64_t lv = 0ULL, rv = 0ULL;
  bool lu = is_u64_id(lhs), ru = is_u64_id(rhs);
  bool ll = parse_u64_lit_token(lhs, lv);
  bool rl = parse_u64_lit_token(rhs, rv);
  if (is_shift) return lu && (ru || rl);
  return (lu && ru) || (lu && rl) || (ll && ru);
}

static bool is_pure_cmp_or_bool_expr_post(
    Str expr, const StrMap& var_types, const StrSet& ambiguous) {
  Str e = strip_parens_r11_post(expr);
  if (e.n == 0u) return false;
  if (e.eq_c("true") || e.eq_c("false")) return true;
  if (e.starts_with_c("__cc_") && e.n > 5u) {
    bool all_d = true;
    for (uint32_t k = 5u; k < e.n; ++k) {
      if (!is_digit(e.p[k])) { all_d = false; break; }
    }
    if (all_d) return true;
  }
  if (is_ident_exact(e) && !ambiguous.has(e)) {
    Str vt = var_types.get(e).trim();
    return vt.eq_c("bool") || vt.eq_c("_Bool");
  }
  int32_t dp = 0, brk = 0;
  bool has_cmp = false;
  for (uint32_t i = 0u; i < e.n; ++i) {
    char c = e.p[i];
    if (c == ',' || c == '?' || c == ';' || c == '"' || c == '\'') return false;
    if ((c == '+' || c == '-') && i + 1u < e.n && e.p[i + 1u] == c) return false;
    if (c == '(') ++dp;
    else if (c == ')') --dp;
    else if (c == '[') ++brk;
    else if (c == ']') --brk;
    else if (c == '=' &&
             (i == 0u || (e.p[i - 1u] != '!' && e.p[i - 1u] != '<' &&
                          e.p[i - 1u] != '>' && e.p[i - 1u] != '=')) &&
             (i + 1u >= e.n || e.p[i + 1u] != '=')) {
      return false;
    } else if (dp == 0 && brk == 0) {
      if ((c == '=' || c == '!') && i + 1u < e.n && e.p[i + 1u] == '=') {
        has_cmp = true;
        ++i;
      } else if ((c == '<' || c == '>') && (i + 1u >= e.n || e.p[i + 1u] != c)) {
        has_cmp = true;
      }
    }
    if (is_ident_start(c)) {
      while (i < e.n && is_word(e.p[i])) ++i;
      uint32_t aft = i;
      while (aft < e.n && is_ws(e.p[aft])) ++aft;
      if (aft < e.n && e.p[aft] == '(') return false;
      --i;
    }
  }
  return dp == 0 && brk == 0 && has_cmp;
}

static void strip_redundant_u64_casts_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrMap var_types{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  bool oom = false;
  collect_var_types_r11_post(a, sig, body, var_types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    if (r.code.find_c("uint64") < 0) continue;

    // 3b-multi: `{ uint64_t __ca = ..., __cin = (uint64_t)<expr>; ... }`
    {
      Str trc = r.code.trim();
      if (trc.n > 0u && trc.p[0] == '{' &&
          (contains_word_post(trc, str_c("uint64_t")) || contains_word_post(trc, str_c("uint64")))) {
        Str sc = r.code;
        StrBuf msb{};
        bool changed_m = false;
        uint32_t last_m = 0u;
        uint32_t pos = 0u;
        while (pos < sc.n) {
          if (sc.p[pos] != ',') { ++pos; continue; }
          uint32_t p = pos + 1u;
          while (p < sc.n && is_ws(sc.p[p])) ++p;
          if (p >= sc.n || !is_ident_start(sc.p[p])) { ++pos; continue; }
          while (p < sc.n && is_word(sc.p[p])) ++p;
          while (p < sc.n && is_ws(sc.p[p])) ++p;
          if (p >= sc.n || sc.p[p] != '=' || (p + 1u < sc.n && sc.p[p + 1u] == '=')) { ++pos; continue; }
          uint32_t stmt_st = p;
          while (stmt_st > 0u && sc.p[stmt_st - 1u] != ';' && sc.p[stmt_st - 1u] != '{') --stmt_st;
          Str stmt_head = sc.slice(stmt_st, p).trim();
          if (!stmt_head.has_word(str_c("uint64_t")) && !stmt_head.has_word(str_c("uint64"))) { ++pos; continue; }
          if (stmt_head.find_char('*') >= 0) { ++pos; continue; }
          ++p;
          while (p < sc.n && is_ws(sc.p[p])) ++p;
          if (p >= sc.n || sc.p[p] != '(') { ++pos; continue; }
          uint32_t cp = p + 1u;
          while (cp < sc.n && is_ws(sc.p[cp])) ++cp;
          if (cp + 6u > sc.n || !bytes_eq(sc.p + cp, "uint64", 6u)) { ++pos; continue; }
          cp += 6u;
          if (cp + 2u <= sc.n && sc.p[cp] == '_' && sc.p[cp + 1u] == 't') cp += 2u;
          while (cp < sc.n && is_ws(sc.p[cp])) ++cp;
          if (cp >= sc.n || sc.p[cp] != ')') { ++pos; continue; }
          uint32_t after_cast = cp + 1u;
          while (after_cast < sc.n && is_ws(sc.p[after_cast])) ++after_cast;
          int32_t ed = 0, brk = 0;
          int32_t end_pos = -1;
          for (uint32_t k = after_cast; k < sc.n; ++k) {
            char ch = sc.p[k];
            if (ch == '(') ++ed;
            else if (ch == ')') --ed;
            else if (ch == '[') ++brk;
            else if (ch == ']') --brk;
            else if (ed == 0 && brk == 0 && (ch == ';' || ch == ',')) {
              end_pos = static_cast<int32_t>(k);
              break;
            }
          }
          if (end_pos > static_cast<int32_t>(after_cast)) {
            Str expr = sc.slice(after_cast, static_cast<uint32_t>(end_pos)).trim();
            if (is_pure_cmp_or_bool_expr_post(expr, var_types, ambiguous)) {
              msb.push_str(a, sc.slice(last_m, p));
              msb.push_str(a, strip_parens_r11_post(expr));
              last_m = static_cast<uint32_t>(end_pos);
              pos = static_cast<uint32_t>(end_pos);
              changed_m = true;
              continue;
            }
          }
          ++pos;
        }
        if (changed_m) {
          msb.push_str(a, sc.slice(last_m, sc.n));
          if (ctx.check_oom()) return;
          r.code = msb.view();
        }
      }
    }

    // 3A: `uint64_t x = (uint64_t)<ident_or_bool>;` or `x = (uint64_t)<ident_or_bool>;`
    {
      Str rc = r.code.trim();
      if (rc.n > 1u && rc.p[rc.n - 1u] == ';') {
        Str ws = rc.slice(0u, rc.n - 1u).trim();
        int32_t eqp = -1;
        for (uint32_t k = 0u, dp = 0u; k < ws.n; ++k) {
          if (ws.p[k] == '(' || ws.p[k] == '[') ++dp;
          else if (ws.p[k] == ')' || ws.p[k] == ']') --dp;
          else if (dp == 0 && ws.p[k] == '=') {
            if ((k == 0u || (ws.p[k - 1u] != '!' && ws.p[k - 1u] != '<' && ws.p[k - 1u] != '>')) &&
                (k + 1u >= ws.n || ws.p[k + 1u] != '=')) {
              eqp = static_cast<int32_t>(k); break;
            }
          }
        }
        if (eqp > 0) {
          Str lhs_part = ws.slice(0u, static_cast<uint32_t>(eqp)).trim();
          Str rhs = ws.slice(static_cast<uint32_t>(eqp) + 1u, ws.n).trim();
          bool lhs_is_u64 = false;
          if (r.is_decl()) {
            int32_t sp = -1;
            for (int64_t k = static_cast<int64_t>(lhs_part.n) - 1LL; k >= 0LL; --k) {
              if (is_ws(lhs_part.p[static_cast<uint32_t>(k)])) { sp = static_cast<int32_t>(k); break; }
            }
            if (sp > 0 && lhs_part.find_char('*') < 0 && lhs_part.find_char('[') < 0 &&
                lhs_part.find_char(',') < 0 &&
                is_u64_exact_type_r11_post(lhs_part.slice(0u, static_cast<uint32_t>(sp)))) {
              lhs_is_u64 = true;
            }
          } else if (is_ident_exact(lhs_part) && !ambiguous.has(lhs_part) &&
                     is_u64_exact_type_r11_post(var_types.get(lhs_part))) {
            lhs_is_u64 = true;
          }
          if (lhs_is_u64 && rhs.p[0] == '(') {
            int32_t d = 0;
            uint32_t cl = 0u;
            bool found = false;
            for (uint32_t k = 0u; k < rhs.n; ++k) {
              if (rhs.p[k] == '(') ++d;
              else if (rhs.p[k] == ')') { --d; if (d == 0) { cl = k; found = true; break; } }
            }
            if (found && cl > 1u && cl + 1u < rhs.n) {
              Str cty = rhs.slice(1u, cl).trim();
              if (cty.eq_c("uint64_t") || cty.eq_c("uint64")) {
                Str rest = rhs.slice(cl + 1u, rhs.n).trim();
                Str inner = strip_parens_r11_post(rest);
                bool ok_inner = false;
                if (inner.eq_c("true") || inner.eq_c("false")) {
                  ok_inner = true;
                } else if (is_ident_exact(inner) && !ambiguous.has(inner) &&
                           is_scalar_int_or_bool_r11_post(var_types.get(inner))) {
                  ok_inner = true;
                }
                if (ok_inner) {
                  StrBuf sb{};
                  sb.push_str(a, lhs_part);
                  sb.push_c(a, " = ");
                  sb.push_str(a, inner);
                  sb.push_ch(a, ';');
                  if (ctx.check_oom()) return;
                  r.code = sb.view();
                  continue;
                }
              }
            }
          }
        }
      }
    }

    // 3B: `(uint64_t)(u64_a op u64_b)` / `(uint64)(u64_a op u64_b)`
    Str s = r.code;
    StrBuf sb{};
    bool any_rep = false;
    uint32_t copied = 0u;
    for (uint32_t pos = 0u; pos + 9u <= s.n; ++pos) {
      if (s.p[pos] != '(') continue;
      uint32_t q = pos;
      while (q > 0u && is_ws(s.p[q - 1u])) --q;
      if (q > 0u && (is_word(s.p[q - 1u]) || s.p[q - 1u] == '*')) continue;

      uint32_t k = pos + 1u;
      while (k < s.n && is_ws(s.p[k])) ++k;
      if (k + 6u > s.n || !bytes_eq(s.p + k, "uint64", 6u)) continue;
      k += 6u;
      if (k + 2u <= s.n && s.p[k] == '_' && s.p[k + 1u] == 't') k += 2u;
      while (k < s.n && is_ws(s.p[k])) ++k;
      if (k >= s.n || s.p[k] != ')') continue;
      ++k;
      while (k < s.n && is_ws(s.p[k])) ++k;
      if (k >= s.n || s.p[k] != '(') continue;

      int32_t ed = 0;
      uint32_t ecl = k;
      bool found_ecl = false;
      for (; ecl < s.n; ++ecl) {
        if (s.p[ecl] == '(') ++ed;
        else if (s.p[ecl] == ')') { --ed; if (ed == 0) { found_ecl = true; break; } }
      }
      if (!found_ecl) continue;
      uint32_t aft = ecl + 1u;
      while (aft < s.n && is_ws(s.p[aft])) ++aft;
      if (aft < s.n && (s.p[aft] == '[' || s.p[aft] == '(' || s.p[aft] == '.' ||
                        (aft + 1u < s.n && s.p[aft] == '-' && s.p[aft + 1u] == '>'))) {
        continue;
      }

      Str expr = s.slice(k, ecl + 1u);
      if (!is_expr_u64_guaranteed_r11_post(expr, var_types, ambiguous)) continue;

      sb.push_str(a, s.slice(copied, pos));
      sb.push_str(a, expr);
      copied = ecl + 1u;
      pos = copied - 1u;
      any_rep = true;
    }
    if (any_rep) {
      sb.push_str(a, s.slice(copied, s.n));
      if (ctx.check_oom()) return;
      r.code = sb.view();
    }
  }
}

static Str stack_buf_suffix_r11_post(Str ty) {
  if (ty.eq_c("uint32_t")) return str_c("u32");
  if (ty.eq_c("int32_t")) return str_c("i32");
  if (ty.eq_c("uint64") || ty.eq_c("uint64_t")) return str_c("u64");
  if (ty.eq_c("uint16_t")) return str_c("u16");
  if (ty.eq_c("uint8_t")) return str_c("u8");
  if (ty.eq_c("uint128")) return str_c("u128");
  return Str{nullptr, 0u};
}

static bool is_safe_scaled_idx_r12_post(
    Str idx, Str sb_name, const StrMap& var_types, const StrSet& ptr_arr,
    const StrSet& ambiguous, const StrSet& floats) {
  Str t = idx.trim();
  if (t.empty()) return false;
  if (contains_word_post(t, sb_name)) return false;
  if (t.p[0] == '-') return false;
  int32_t dp = 0;
  for (uint32_t i = 0u; i < t.n; ++i) {
    char c = t.p[i];
    if (c == '"' || c == '\'' || c == '?' || c == ':' || c == ',' || c == ';' ||
        c == '[' || c == ']' || c == '.') {
      return false;
    }
    if (c == '-') return false;
    if (c == '=' && (i == 0u || (t.p[i - 1u] != '=' && t.p[i - 1u] != '!' &&
                                 t.p[i - 1u] != '<' && t.p[i - 1u] != '>')) &&
        (i + 1u >= t.n || t.p[i + 1u] != '=')) {
      return false;
    }
    if ((c == '+' && i + 1u < t.n && t.p[i + 1u] == '+') ||
        (c == '-' && i + 1u < t.n && t.p[i + 1u] == '-')) {
      return false;
    }
    if (c == '(') ++dp;
    else if (c == ')') { --dp; if (dp < 0) return false; }
    if (is_ident_start(c)) {
      uint32_t st = i;
      while (i < t.n && is_word(t.p[i])) ++i;
      Str id = t.slice(st, i);
      uint32_t aft = i;
      while (aft < t.n && is_ws(t.p[aft])) ++aft;
      if (aft < t.n && t.p[aft] == '(') return false;
      if (floats.has(id) || ptr_arr.has(id) || ambiguous.has(id)) return false;
      Str vt = var_types.get(id);
      if (!vt.empty() && (vt.find_char('*') >= 0 || vt.eq_c("__ptr_or_arr__") || is_float_type(vt))) return false;
      --i;
    }
  }
  return dp == 0;
}

static void repromote_stack_buf_typed_access_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrMap var_types{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  StrSet floats{};
  bool oom = false;
  collect_var_types_r11_post(a, sig, body, var_types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  StrSet all_idents{};
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    if (!all_idents.add(a, sig.params.items[i].key)) { ctx.oom = true; return; }
    if (is_float_type(sig.params.items[i].val)) {
      if (!floats.add(a, sig.params.items[i].key)) { ctx.oom = true; return; }
    }
  }
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    for (uint32_t i = 0u; i < r.code.n; ++i) {
      if (is_word(r.code.p[i]) && !is_digit(r.code.p[i])) {
        uint32_t st = i;
        while (i < r.code.n && is_word(r.code.p[i])) ++i;
        if (!all_idents.add(a, r.code.slice(st, i))) { ctx.oom = true; return; }
        --i;
      }
    }
  }

  struct SbInfo {
    Str name;
    Str orig_ty;
    Str align_prefix;
    uint32_t elem_sz;
    uint32_t count;
    uint32_t decl_bi;
  };
  AVec<SbInfo> sbs{};
  StrSet shadowed{};

  // Local array decl parser for `[_Alignas(N)] <type> <name>[<N>] = {0};` (never modifies parse_decl)
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    Str rc = r.code.trim();
    if (rc.n < 8u || rc.p[rc.n - 1u] != ';') continue;
    if (rc.find_char(',') >= 0 || rc.has_word(str_c("const")) ||
        rc.has_word(str_c("volatile")) || rc.has_word(str_c("static"))) {
      continue;
    }
    Str align_prefix{};
    Str rest = rc.slice(0u, rc.n - 1u).trim();
    if (rest.starts_with_c("_Alignas")) {
      uint32_t lp = 8u;
      while (lp < rest.n && is_ws(rest.p[lp])) ++lp;
      if (lp >= rest.n || rest.p[lp] != '(') continue;
      int32_t ad = 1;
      uint32_t ap = lp + 1u;
      while (ap < rest.n && ad > 0) {
        if (rest.p[ap] == '(') ++ad;
        else if (rest.p[ap] == ')') --ad;
        ++ap;
      }
      if (ad != 0) continue;
      align_prefix = rest.slice(0u, ap).trim();
      rest = rest.slice(ap, rest.n).trim();
    }
    int32_t eqp = -1;
    for (uint32_t k = 0u, brk = 0u; k < rest.n; ++k) {
      if (rest.p[k] == '[') ++brk;
      else if (rest.p[k] == ']') --brk;
      else if (brk == 0u && rest.p[k] == '=') { eqp = static_cast<int32_t>(k); break; }
    }
    Str lhs = rest;
    if (eqp > 0) {
      Str init_rhs = rest.slice(static_cast<uint32_t>(eqp) + 1u, rest.n).trim();
      if (!init_rhs.eq_c("{0}") && !init_rhs.eq_c("{ 0 }")) continue;
      lhs = rest.slice(0u, static_cast<uint32_t>(eqp)).trim();
    }
    int32_t lb = lhs.find_char('[');
    int32_t rb = lhs.find_char(']');
    if (lb <= 0 || rb <= lb + 1 || static_cast<uint32_t>(rb + 1) != lhs.n) continue;
    uint64_t cnt = 0ULL;
    if (!parse_u64_lit_token(lhs.slice(static_cast<uint32_t>(lb) + 1u, static_cast<uint32_t>(rb)), cnt) ||
        cnt == 0ULL || cnt > 65536ULL) {
      continue;
    }
    Str before_brk = lhs.slice(0u, static_cast<uint32_t>(lb)).trim();
    if (before_brk.find_char('*') >= 0) continue;
    uint32_t name_end = before_brk.n;
    uint32_t name_st = name_end;
    while (name_st > 0u && is_word(before_brk.p[name_st - 1u])) --name_st;
    Str vname = before_brk.slice(name_st, name_end);
    if (!vname.starts_with_c("stack_buf") || !is_ident_exact(vname)) continue;
    Str ty_str = before_brk.slice(0u, name_st).trim();
    uint32_t esz = scalar_elem_size_r11_post(ty_str);
    if (esz == 0u) continue;

    if (r.indent != ctx.body_indent) {
      if (!shadowed.add(a, vname)) { ctx.oom = true; return; }
      continue;
    }
    for (uint32_t si = 0u; si < sbs.len; ++si) {
      if (sbs[si].name.eq(vname)) {
        if (!shadowed.add(a, vname)) { ctx.oom = true; return; }
      }
    }
    SbInfo info{vname, ty_str, align_prefix, esz, static_cast<uint32_t>(cnt), bi};
    if (!sbs.push(a, info)) { ctx.oom = true; return; }
  }

  for (uint32_t si = 0u; si < sbs.len; ++si) {
    SbInfo sb_info = sbs[si];
    if (shadowed.has(sb_info.name)) continue;

    bool all_typed_idx = true;
    Str single_t{};
    AVec<Str> cast_types{};
    AVec<uint32_t> cast_counts{};
    uint32_t total_hits = 0u;

    auto has_bad_prefix_or_postfix_r12_post = [&](Str s, uint32_t ms, uint32_t me) -> bool {
      uint32_t bef = ms;
      while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
      if (bef > 0u) {
        if (s.p[bef - 1u] == '&' && !(bef >= 2u && s.p[bef - 2u] == '&')) return true;
        if (s.p[bef - 1u] == '(') {
          uint32_t sp = bef - 1u;
          while (sp > 0u && is_ws(s.p[sp - 1u])) --sp;
          if (sp >= 6u && bytes_eq(s.p + sp - 6u, "sizeof", 6u) &&
              (sp == 6u || !is_word(s.p[sp - 7u]))) {
            return true;
          }
        } else if (bef >= 6u && bytes_eq(s.p + bef - 6u, "sizeof", 6u) &&
                   (bef == 6u || !is_word(s.p[bef - 7u]))) {
          return true;
        }
      }
      uint32_t aft = me;
      while (aft < s.n && is_ws(s.p[aft])) ++aft;
      if (aft < s.n && (s.p[aft] == '[' || s.p[aft] == '(' || s.p[aft] == '.' ||
                        (aft + 1u < s.n && s.p[aft] == '-' && s.p[aft + 1u] == '>'))) {
        return true;
      }
      return false;
    };

    uint64_t total_bytes = static_cast<uint64_t>(sb_info.count) * static_cast<uint64_t>(sb_info.elem_sz);

    auto match_typed_sb = [&](Str s, uint32_t pos, uint32_t& out_start, Str& out_ty,
                              Str& out_scaled_idx, uint32_t& out_end, bool& out_is_deref0,
                              bool& out_oob) -> bool {
      out_oob = false;
      out_is_deref0 = false;
      uint32_t rp = pos;
      while (rp > 0u && is_ws(s.p[rp - 1u])) --rp;

      // Form A: ((T *)stack_buf)[idx]
      if (rp > 0u && s.p[rp - 1u] == ')') {
        uint32_t lp = rp - 1u;
        int32_t d = 1;
        while (lp > 0u && d > 0) {
          --lp;
          if (s.p[lp] == ')') ++d;
          else if (s.p[lp] == '(') --d;
        }
        if (d == 0 && lp > 0u) {
          uint32_t outer_lp = lp;
          while (outer_lp > 0u && is_ws(s.p[outer_lp - 1u])) --outer_lp;
          if (outer_lp > 0u && s.p[outer_lp - 1u] == '(') {
            --outer_lp;
            if (outer_lp == 0u || (!is_word(s.p[outer_lp - 1u]) && s.p[outer_lp - 1u] != '*')) {
              Str inner_ty = s.slice(lp + 1u, rp - 1u).trim();
              if (!inner_ty.empty() && inner_ty.p[inner_ty.n - 1u] == '*') {
                Str elem_ty = inner_ty.slice(0u, inner_ty.n - 1u).trim();
                if (!stack_buf_suffix_r11_post(elem_ty).empty()) {
                  uint32_t aft = pos + sb_info.name.n;
                  while (aft < s.n && is_ws(s.p[aft])) ++aft;
                  if (aft < s.n && s.p[aft] == ')') {
                    uint32_t lb = aft + 1u;
                    while (lb < s.n && is_ws(s.p[lb])) ++lb;
                    if (lb < s.n && s.p[lb] == '[') {
                      int32_t brk = 0;
                      uint32_t rb = lb;
                      bool found_rb = false;
                      for (; rb < s.n; ++rb) {
                        if (s.p[rb] == '[') ++brk;
                        else if (s.p[rb] == ']') { --brk; if (brk == 0) { found_rb = true; break; } }
                      }
                      if (found_rb) {
                        if (!has_bad_prefix_or_postfix_r12_post(s, outer_lp, rb + 1u)) {
                          out_start = outer_lp;
                          out_ty = elem_ty;
                          out_scaled_idx = s.slice(lb + 1u, rb).trim();
                          out_end = rb + 1u;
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
      }

      // Form B: *(T *)stack_buf  |  Form C: *(T *)(stack_buf + idx)
      bool is_form_c = (rp > 0u && s.p[rp - 1u] == '(');
      uint32_t cast_rp = rp;
      if (is_form_c) {
        cast_rp = rp - 1u;
        while (cast_rp > 0u && is_ws(s.p[cast_rp - 1u])) --cast_rp;
      }
      if (cast_rp == 0u || s.p[cast_rp - 1u] != ')') return false;
      uint32_t cast_lp = cast_rp - 1u;
      int32_t cd = 1;
      while (cast_lp > 0u && cd > 0) {
        --cast_lp;
        if (s.p[cast_lp] == ')') ++cd;
        else if (s.p[cast_lp] == '(') --cd;
      }
      if (cd != 0 || cast_lp == 0u) return false;
      uint32_t star_pos = cast_lp;
      while (star_pos > 0u && is_ws(s.p[star_pos - 1u])) --star_pos;
      if (star_pos == 0u || s.p[star_pos - 1u] != '*') return false;
      --star_pos;
      if (star_pos > 0u && (is_word(s.p[star_pos - 1u]) || s.p[star_pos - 1u] == ')')) return false;

      Str cty = s.slice(cast_lp + 1u, cast_rp - 1u).trim();
      if (cty.empty() || cty.p[cty.n - 1u] != '*') return false;
      Str elem_ty = cty.slice(0u, cty.n - 1u).trim();
      if (stack_buf_suffix_r11_post(elem_ty).empty()) return false;
      uint32_t t_esz = scalar_elem_size_r11_post(elem_ty);
      if (t_esz == 0u) return false;

      if (!is_form_c) {
        // Form B: *(T *)stack_buf
        if ((total_bytes % t_esz) != 0ULL) return false;
        uint32_t me = pos + sb_info.name.n;
        if (has_bad_prefix_or_postfix_r12_post(s, star_pos, me)) return false;
        out_start = star_pos;
        out_ty = elem_ty;
        out_scaled_idx = str_c("0");
        out_end = me;
        out_is_deref0 = true;
        return true;
      }

      // Form C: *(T *)(stack_buf + idx)
      if (sb_info.elem_sz < t_esz || (sb_info.elem_sz % t_esz) != 0u || (total_bytes % t_esz) != 0ULL) return false;
      uint32_t scale = sb_info.elem_sz / t_esz;
      uint32_t aft = pos + sb_info.name.n;
      while (aft < s.n && is_ws(s.p[aft])) ++aft;
      if (aft >= s.n || s.p[aft] != '+') return false;
      uint32_t idx_st = aft + 1u;
      int32_t pd = 1;
      uint32_t close_p = idx_st;
      while (close_p < s.n && pd > 0) {
        if (s.p[close_p] == '(') ++pd;
        else if (s.p[close_p] == ')') --pd;
        ++close_p;
      }
      if (pd != 0) return false;
      if (has_bad_prefix_or_postfix_r12_post(s, star_pos, close_p)) return false;
      Str raw_idx = s.slice(idx_st, close_p - 1u).trim();
      if (!is_safe_scaled_idx_r12_post(raw_idx, sb_info.name, var_types, ptr_arr, ambiguous, floats)) return false;

      uint64_t new_cnt_t = total_bytes / t_esz;
      uint64_t iv = 0ULL;
      if (parse_u64_lit_token(raw_idx, iv)) {
        if (scale == 0u || new_cnt_t == 0ULL ||
            iv > (new_cnt_t - 1ULL) / static_cast<uint64_t>(scale)) {
          return false;
        }
      }

      if (scale == 1u) {
        out_scaled_idx = raw_idx;
      } else {
        StrBuf isb{};
        isb.push_c(a, "((");
        isb.push_str(a, raw_idx);
        isb.push_c(a, ") * ");
        isb.push_u64(a, scale);
        isb.push_ch(a, ')');
        out_scaled_idx = isb.view();
      }
      out_start = star_pos;
      out_ty = elem_ty;
      out_end = close_p;
      return true;
    };

    bool const_idx_oob = false;

    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank() || bi == sb_info.decl_bi) continue;
      if (!contains_word_post(r.code, sb_info.name)) continue;
      Str s = r.code;
      for (uint32_t pos = 0u; pos + sb_info.name.n <= s.n; ++pos) {
        if (s.p[pos] != sb_info.name.p[0] || !bytes_eq(s.p + pos, sb_info.name.p, sb_info.name.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + sb_info.name.n == s.n || !is_word(s.p[pos + sb_info.name.n]));
        if (!lb || !rb) continue;

        uint32_t ms = 0u, me = 0u;
        Str mty{}, midx{};
        bool is_d0 = false, is_oob = false;
        if (match_typed_sb(s, pos, ms, mty, midx, me, is_d0, is_oob)) {
          ++total_hits;
          if (is_oob) const_idx_oob = true;
          if (single_t.empty()) single_t = mty;
          else if (!single_t.eq(mty)) all_typed_idx = false;

          uint32_t new_esz = scalar_elem_size_r11_post(mty);
          if (new_esz == 0u || (total_bytes % new_esz) != 0ULL) {
            const_idx_oob = true;
          } else {
            uint64_t idx_val = 0ULL;
            if (parse_u64_lit_token(midx, idx_val) && idx_val >= (total_bytes / new_esz)) {
              const_idx_oob = true;
            }
          }

          if (!(is_d0 && mty.eq(sb_info.orig_ty))) {
            int32_t found_ti = -1;
            for (uint32_t ti = 0u; ti < cast_types.len; ++ti) {
              if (cast_types[ti].eq(mty)) { found_ti = static_cast<int32_t>(ti); break; }
            }
            if (found_ti >= 0) {
              ++cast_counts[static_cast<uint32_t>(found_ti)];
            } else {
              if (!cast_types.push(a, mty) || !cast_counts.push(a, 1u)) { ctx.oom = true; return; }
            }
          }
          pos = me - 1u;
        } else {
          all_typed_idx = false;
        }
      }
    }

    if (total_hits == 0u) continue;

    // Tier A: 100% of occurrences are typed accesses for single T, exact byte divisibility, in-bounds const idx
    uint32_t single_esz = single_t.empty() ? 0u : scalar_elem_size_r11_post(single_t);
    if (all_typed_idx && !const_idx_oob && single_esz > 0u && (total_bytes % single_esz) == 0ULL) {
      uint64_t new_cnt = total_bytes / single_esz;
      StyleRec& dr = body[sb_info.decl_bi];
      StrBuf dsb{};
      if (!sb_info.align_prefix.empty()) {
        dsb.push_str(a, sb_info.align_prefix);
        dsb.push_ch(a, ' ');
      }
      dsb.push_str(a, single_t);
      dsb.push_ch(a, ' ');
      dsb.push_str(a, sb_info.name);
      dsb.push_ch(a, '[');
      dsb.push_u64(a, new_cnt);
      dsb.push_c(a, "] = {0};");
      if (ctx.check_oom()) return;
      dr.code = dsb.view();

      for (uint32_t bi = 0u; bi < body.len; ++bi) {
        StyleRec& r = body[bi];
        if (r.removed() || r.blank() || bi == sb_info.decl_bi) continue;
        if (!contains_word_post(r.code, sb_info.name)) continue;
        Str s = r.code;
        StrBuf sb{};
        uint32_t copied = 0u;
        bool any_rep = false;
        for (uint32_t pos = 0u; pos + sb_info.name.n <= s.n; ++pos) {
          if (s.p[pos] != sb_info.name.p[0] || !bytes_eq(s.p + pos, sb_info.name.p, sb_info.name.n)) continue;
          bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
          bool rb = (pos + sb_info.name.n == s.n || !is_word(s.p[pos + sb_info.name.n]));
          if (!lb || !rb) continue;
          uint32_t ms = 0u, me = 0u;
          Str mty{}, midx{};
          bool is_d0 = false, is_oob = false;
          if (match_typed_sb(s, pos, ms, mty, midx, me, is_d0, is_oob)) {
            sb.push_str(a, s.slice(copied, ms));
            sb.push_str(a, sb_info.name);
            sb.push_ch(a, '[');
            sb.push_str(a, midx);
            sb.push_ch(a, ']');
            copied = me;
            pos = me - 1u;
            any_rep = true;
          }
        }
        if (any_rep) {
          sb.push_str(a, s.slice(copied, s.n));
          if (ctx.check_oom()) return;
          r.code = sb.view();
        }
      }
      continue;
    }

    // Tier B: Rewrite same-type accesses directly to *stack_buf / stack_buf[idx], and alias types with >= 2 hits
    AVec<Str> alias_tys{};
    AVec<Str> alias_names{};
    for (uint32_t ti = 0u; ti < cast_types.len; ++ti) {
      if (cast_counts[ti] < 2u) continue;
      uint32_t aesz = scalar_elem_size_r11_post(cast_types[ti]);
      if (aesz == 0u || (total_bytes % aesz) != 0ULL) continue;
      Str suf = stack_buf_suffix_r11_post(cast_types[ti]);
      if (suf.empty()) continue;
      StrBuf anb{};
      anb.push_str(a, sb_info.name);
      anb.push_ch(a, '_');
      anb.push_str(a, suf);
      Str aname = anb.view();
      if (ctx.check_oom()) return;
      if (all_idents.has(aname)) continue;
      if (!all_idents.add(a, aname)) { ctx.oom = true; return; }
      if (!alias_tys.push(a, cast_types[ti]) || !alias_names.push(a, aname)) { ctx.oom = true; return; }
    }

    if (alias_tys.len == 0u) continue;

    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      StyleRec& r = body[bi];
      if (r.removed() || r.blank() || bi == sb_info.decl_bi) continue;
      if (!contains_word_post(r.code, sb_info.name)) continue;
      Str s = r.code;
      StrBuf sb{};
      uint32_t copied = 0u;
      bool any_rep = false;
      for (uint32_t pos = 0u; pos + sb_info.name.n <= s.n; ++pos) {
        if (s.p[pos] != sb_info.name.p[0] || !bytes_eq(s.p + pos, sb_info.name.p, sb_info.name.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + sb_info.name.n == s.n || !is_word(s.p[pos + sb_info.name.n]));
        if (!lb || !rb) continue;
        uint32_t ms = 0u, me = 0u;
        Str mty{}, midx{};
        bool is_d0 = false, is_oob = false;
        if (match_typed_sb(s, pos, ms, mty, midx, me, is_d0, is_oob) && !is_oob) {
          Str aname{};
          for (uint32_t ai = 0u; ai < alias_tys.len; ++ai) {
            if (alias_tys[ai].eq(mty)) { aname = alias_names[ai]; break; }
          }
          if (!aname.empty()) {
            sb.push_str(a, s.slice(copied, ms));
            sb.push_str(a, aname);
            sb.push_ch(a, '[');
            sb.push_str(a, midx);
            sb.push_ch(a, ']');
            copied = me;
            pos = me - 1u;
            any_rep = true;
          }
        }
      }
      if (any_rep) {
        sb.push_str(a, s.slice(copied, s.n));
        if (ctx.check_oom()) return;
        r.code = sb.view();
      }
    }

    if (alias_tys.len > 0u) {
      uint32_t ins_at = sb_info.decl_bi + 1u;
      for (uint32_t ai = 0u; ai < alias_tys.len; ++ai) {
        StrBuf dsb{};
        dsb.push_str(a, alias_tys[ai]);
        dsb.push_c(a, " *");
        dsb.push_str(a, alias_names[ai]);
        dsb.push_c(a, " = (");
        dsb.push_str(a, alias_tys[ai]);
        dsb.push_c(a, " *)");
        dsb.push_str(a, sb_info.name);
        dsb.push_ch(a, ';');
        if (ctx.check_oom()) return;
        StyleRec nr = body[sb_info.decl_bi];
        nr.src_idx = -1;
        nr.code = dsb.view();
        nr.cmt = Str{nullptr, 0u};
        nr.lit_start = 0u;
        nr.lit_count = 0u;
        nr.flags = 4u | 8u;
        nr.rec_id = ctx.next_rec_id++;
        if (!body.push(a, nr)) { ctx.oom = true; return; }
        for (uint32_t k = body.len - 1u; k > ins_at; --k) body[k] = body[k - 1u];
        body[ins_at] = nr;
        ++ins_at;
        for (uint32_t sj = si + 1u; sj < sbs.len; ++sj) {
          if (sbs[sj].decl_bi >= sb_info.decl_bi + 1u) ++sbs[sj].decl_bi;
        }
      }
    }
  }
}

static void add_u64_param_32bit_shadows_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrSet all_idents{};
  StrSet local_decl_names{};
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    if (!all_idents.add(a, sig.params.items[i].key)) { ctx.oom = true; return; }
  }
  uint32_t ins_bi = 0u;
  bool past_top_decls = false;
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    if (!past_top_decls && r.is_decl() && r.indent == ctx.body_indent) {
      ins_bi = bi + 1u;
    } else if (!r.is_decl()) {
      past_top_decls = true;
    }
    if (r.is_decl()) {
      ParsedDecl d = parse_decl(r.code);
      if (d.valid && !d.name.empty()) {
        if (!local_decl_names.add(a, d.name)) { ctx.oom = true; return; }
      }
    }
    for (uint32_t i = 0u; i < r.code.n; ++i) {
      if (is_word(r.code.p[i]) && !is_digit(r.code.p[i])) {
        uint32_t st = i;
        while (i < r.code.n && is_word(r.code.p[i])) ++i;
        if (!all_idents.add(a, r.code.slice(st, i))) { ctx.oom = true; return; }
        --i;
      }
    }
  }

  for (uint32_t pi = 0u; pi < sig.params.items.len; ++pi) {
    Str p = sig.params.items[pi].key;
    Str pty = sig.params.items[pi].val;
    if (!is_u64_exact_type_r11_post(pty) || local_decl_names.has(p)) continue;

    bool mutated = false;
    uint32_t cnt_u32 = 0u;
    uint32_t cnt_i32 = 0u;

    for (uint32_t bi = 0u; bi < body.len && !mutated; ++bi) {
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank()) continue;
      if (!contains_word_post(r.code, p)) continue;
      Str s = r.code;
      for (uint32_t pos = 0u; pos + p.n <= s.n; ++pos) {
        if (s.p[pos] != p.p[0] || !bytes_eq(s.p + pos, p.p, p.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + p.n == s.n || !is_word(s.p[pos + p.n]));
        if (!lb || !rb) continue;

        uint32_t aft = pos + p.n;
        while (aft < s.n && is_ws(s.p[aft])) ++aft;
        uint32_t bef = pos;
        while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;

        // Check mutation / address-taken: &p, ++p, --p, p++, p--, p = / p op=
        if (bef > 0u && (s.p[bef - 1u] == '&' ||
                         (bef >= 2u && s.p[bef - 2u] == '+' && s.p[bef - 1u] == '+') ||
                         (bef >= 2u && s.p[bef - 2u] == '-' && s.p[bef - 1u] == '-'))) {
          if (!(bef >= 2u && s.p[bef - 2u] == '&' && s.p[bef - 1u] == '&')) {
            mutated = true; break;
          }
        }
        if (aft < s.n && ((aft + 1u < s.n && s.p[aft] == '+' && s.p[aft + 1u] == '+') ||
                          (aft + 1u < s.n && s.p[aft] == '-' && s.p[aft + 1u] == '-'))) {
          mutated = true; break;
        }
        if (aft < s.n && s.p[aft] == '=' && (aft + 1u >= s.n || s.p[aft + 1u] != '=')) {
          mutated = true; break;
        }
        if (aft + 1u < s.n && s.p[aft + 1u] == '=' &&
            (s.p[aft] == '+' || s.p[aft] == '-' || s.p[aft] == '*' || s.p[aft] == '/' ||
             s.p[aft] == '%' || s.p[aft] == '&' || s.p[aft] == '|' || s.p[aft] == '^')) {
          mutated = true; break;
        }
        if (aft + 2u < s.n && s.p[aft + 2u] == '=' &&
            ((s.p[aft] == '<' && s.p[aft + 1u] == '<') || (s.p[aft] == '>' && s.p[aft + 1u] == '>'))) {
          mutated = true; break;
        }

        if (r.is_decl() && bi < ins_bi) continue;
        if (aft < s.n && (s.p[aft] == '(' || s.p[aft] == '[' || s.p[aft] == '.' ||
                          (aft + 1u < s.n && s.p[aft] == '-' && s.p[aft + 1u] == '>'))) {
          continue;
        }
        if (bef > 0u && s.p[bef - 1u] == ')') {
          uint32_t lp = bef - 1u;
          int32_t d = 1;
          while (lp > 0u && d > 0) {
            --lp;
            if (s.p[lp] == ')') ++d;
            else if (s.p[lp] == '(') --d;
          }
          if (d == 0) {
            uint32_t q = lp;
            while (q > 0u && is_ws(s.p[q - 1u])) --q;
            if (q == 0u || (!is_word(s.p[q - 1u]) && s.p[q - 1u] != '*')) {
              Str inner = s.slice(lp + 1u, bef - 1u).trim();
              if (inner.eq_c("uint32_t")) ++cnt_u32;
              else if (inner.eq_c("int32_t")) ++cnt_i32;
            }
          }
        }
      }
    }

    if (mutated) continue;
    bool do_u32 = (cnt_u32 >= 2u);
    bool do_i32 = (cnt_i32 >= 2u);
    if (!do_u32 && !do_i32) continue;

    for (uint32_t pass_k = 0u; pass_k < 2u; ++pass_k) {
      if (pass_k == 0u && !do_u32) continue;
      if (pass_k == 1u && !do_i32) continue;
      if (ctx.check_oom()) return;

      StrBuf nb{};
      nb.push_str(a, p);
      nb.push_c(a, pass_k == 0u ? "_u32" : "_i32");
      Str shadow_name = nb.view();
      if (ctx.check_oom()) return;
      if (all_idents.has(shadow_name)) continue;
      if (!all_idents.add(a, shadow_name)) { ctx.oom = true; return; }

      Str target_cast = (pass_k == 0u) ? str_c("uint32_t") : str_c("int32_t");
      for (uint32_t bi = ins_bi; bi < body.len; ++bi) {
        StyleRec& r = body[bi];
        if (r.removed() || r.blank()) continue;
        if (!contains_word_post(r.code, p)) continue;
        Str s = r.code;
        StrBuf sb{};
        bool any_rep = false;
        uint32_t copied = 0u;
        for (uint32_t pos = 0u; pos + p.n <= s.n; ++pos) {
          if (s.p[pos] != p.p[0] || !bytes_eq(s.p + pos, p.p, p.n)) continue;
          bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
          bool rb = (pos + p.n == s.n || !is_word(s.p[pos + p.n]));
          if (!lb || !rb) continue;

          uint32_t aft = pos + p.n;
          while (aft < s.n && is_ws(s.p[aft])) ++aft;
          if (aft < s.n && (s.p[aft] == '(' || s.p[aft] == '[' || s.p[aft] == '.' ||
                            (aft + 1u < s.n && s.p[aft] == '-' && s.p[aft + 1u] == '>') ||
                            (aft + 1u < s.n && s.p[aft] == '+' && s.p[aft + 1u] == '+') ||
                            (aft + 1u < s.n && s.p[aft] == '-' && s.p[aft + 1u] == '-'))) {
            continue;
          }
          uint32_t bef = pos;
          while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
          if (bef > 0u && s.p[bef - 1u] == ')') {
            uint32_t lp = bef - 1u;
            int32_t d = 1;
            while (lp > 0u && d > 0) {
              --lp;
              if (s.p[lp] == ')') ++d;
              else if (s.p[lp] == '(') --d;
            }
            if (d == 0) {
              uint32_t q = lp;
              while (q > 0u && is_ws(s.p[q - 1u])) --q;
              if ((q == 0u || (!is_word(s.p[q - 1u]) && s.p[q - 1u] != '*')) &&
                  s.slice(lp + 1u, bef - 1u).trim().eq(target_cast)) {
                sb.push_str(a, s.slice(copied, lp));
                sb.push_str(a, shadow_name);
                copied = pos + p.n;
                pos = copied - 1u;
                any_rep = true;
              }
            }
          }
        }
        if (any_rep) {
          sb.push_str(a, s.slice(copied, s.n));
          if (ctx.check_oom()) return;
          r.code = sb.view();
        }
      }

      StrBuf dsb{};
      dsb.push_str(a, target_cast);
      dsb.push_ch(a, ' ');
      dsb.push_str(a, shadow_name);
      dsb.push_c(a, " = ");
      dsb.push_str(a, p);
      dsb.push_ch(a, ';');
      if (ctx.check_oom()) return;

      StyleRec nr{};
      nr.src_idx = -1;
      nr.indent = ctx.body_indent;
      nr.code = dsb.view();
      nr.cmt = Str{nullptr, 0u};
      nr.lit_start = 0u;
      nr.lit_count = 0u;
      nr.flags = 4u | 8u;
      nr.rec_id = ctx.next_rec_id++;
      if (!body.push(a, nr)) { ctx.oom = true; return; }
      for (uint32_t k = body.len - 1u; k > ins_bi; --k) body[k] = body[k - 1u];
      body[ins_bi] = nr;
      ++ins_bi;
    }
  }
}


// =====================================================================
// Round 14 Passes C, D, A, B
// =====================================================================

static bool is_uint128_type_r14_post(Str ty) {
  Str t = strip_qual_prefix_post(ty);
  return t.eq_c("uint128") || t.eq_c("uint128_t") || t.eq_c("unsigned __int128") ||
         t.eq_c("__uint128_t") || t.eq_c("__int128") || t.eq_c("int128") || t.eq_c("_OWORD");
}

static bool is_valid_ptr_cast_type_r14_post(Str ty) {
  Str t = ty.trim();
  if (t.n < 2u || t.p[t.n - 1u] != '*') return false;
  if (t.find_char('(') >= 0 || t.find_char(')') >= 0 ||
      t.find_char('[') >= 0 || t.find_char(']') >= 0 ||
      t.find_char(',') >= 0 || t.find_char(';') >= 0) {
    return false;
  }
  uint32_t i = 0u;
  uint32_t words = 0u;
  while (i < t.n) {
    while (i < t.n && is_ws(t.p[i])) ++i;
    if (i >= t.n) break;
    if (t.p[i] == '*') {
      if (words == 0u) return false;
      ++i;
      continue;
    }
    if (!is_ident_start(t.p[i])) return false;
    while (i < t.n && is_word(t.p[i])) ++i;
    ++words;
  }
  return words >= 1u;
}

static int32_t find_matching_rparen_r14_post(Str s, uint32_t lp) {
  if (lp >= s.n || s.p[lp] != '(') return -1;
  int32_t d = 0;
  for (uint32_t i = lp; i < s.n; ++i) {
    char c = s.p[i];
    if (c == '"' || c == '\'') {
      char q = c;
      ++i;
      while (i < s.n && s.p[i] != q) {
        if (s.p[i] == '\\' && i + 1u < s.n) ++i;
        ++i;
      }
      continue;
    }
    if (c == '(') ++d;
    else if (c == ')') {
      --d;
      if (d == 0) return static_cast<int32_t>(i);
    }
  }
  return -1;
}

static int32_t find_matching_lparen_r14_post(Str s, uint32_t rp) {
  if (rp >= s.n || s.p[rp] != ')') return -1;
  int32_t d = 1;
  uint32_t lp = rp;
  while (lp > 0u && d > 0) {
    --lp;
    if (s.p[lp] == ')') ++d;
    else if (s.p[lp] == '(') --d;
  }
  return (d == 0) ? static_cast<int32_t>(lp) : -1;
}

static bool is_in_variadic_call_arg_r14_post(Str s, uint32_t pos) {
  int32_t d = 0;
  for (int64_t i = static_cast<int64_t>(pos) - 1LL; i >= 0LL; --i) {
    char c = s.p[static_cast<uint32_t>(i)];
    if (c == ')') {
      ++d;
    } else if (c == '(') {
      if (d > 0) {
        --d;
      } else {
        uint32_t k = static_cast<uint32_t>(i);
        while (k > 0u && is_ws(s.p[k - 1u])) --k;
        if (k > 0u && is_word(s.p[k - 1u])) {
          uint32_t st = k;
          while (st > 0u && is_word(s.p[st - 1u])) --st;
          Str fn = s.slice(st, k);
          if (is_variadic_call_name_post(fn)) return true;
        }
      }
    }
  }
  return false;
}

static bool is_in_sizeof_r14_post(Str s, uint32_t pos) {
  int32_t d = 0;
  for (int64_t i = static_cast<int64_t>(pos) - 1LL; i >= 0LL; --i) {
    char c = s.p[static_cast<uint32_t>(i)];
    if (c == ')') {
      ++d;
    } else if (c == '(') {
      if (d > 0) {
        --d;
      } else {
        uint32_t k = static_cast<uint32_t>(i);
        while (k > 0u && is_ws(s.p[k - 1u])) --k;
        if (k >= 6u && bytes_eq(s.p + k - 6u, "sizeof", 6u) &&
            (k == 6u || !is_word(s.p[k - 7u]))) {
          return true;
        }
      }
    }
  }
  return false;
}

static bool is_pure_int_expr_r14_post(
    Str expr, const StrMap& var_types, const StrSet& ptr_arr,
    const StrSet& ambiguous, const StrSet& floats) {
  Str e = expr.trim();
  if (e.empty()) return false;
  int32_t dp = 0, brk = 0;
  for (uint32_t i = 0u; i < e.n; ++i) {
    char c = e.p[i];
    if (c == '"' || c == '\'') return false;
    if (c == '.' || c == '&') return false;
    if (c == '*') {
      // Allow binary multiplication ONLY; reject unary deref `*p`, `(T)*p`, `(T *)x`, `a * *p`, `*=`
      uint32_t nx = i + 1u;
      while (nx < e.n && is_ws(e.p[nx])) ++nx;
      if (nx >= e.n || e.p[nx] == ')' || e.p[nx] == '*' || e.p[nx] == ',' ||
          e.p[nx] == ';' || e.p[nx] == '=') {
        return false;
      }
      uint32_t pv = i;
      while (pv > 0u && is_ws(e.p[pv - 1u])) --pv;
      if (pv == 0u) return false;
      char pc = e.p[pv - 1u];
      if (pc == ']') {
        // array element * rhs
      } else if (pc == ')') {
        int32_t md = 0;
        int64_t mp = -1;
        for (int64_t bk = static_cast<int64_t>(pv) - 1LL; bk >= 0LL; --bk) {
          if (e.p[bk] == ')') ++md;
          else if (e.p[bk] == '(') {
            --md;
            if (md == 0) { mp = bk; break; }
          }
        }
        if (mp < 0) return false;
        Str ins = e.slice(static_cast<uint32_t>(mp) + 1u, pv - 1u).trim();
        if (ins.empty()) return false;
        bool all_type_toks = true;
        uint32_t ti = 0u;
        while (ti < ins.n) {
          while (ti < ins.n && is_ws(ins.p[ti])) ++ti;
          if (ti >= ins.n) break;
          if (ins.p[ti] == '*') { ++ti; continue; }
          if (!is_ident_start(ins.p[ti])) { all_type_toks = false; break; }
          uint32_t ts = ti;
          while (ti < ins.n && is_word(ins.p[ti])) ++ti;
          Str tk = ins.slice(ts, ti);
          if (!is_type_word(tk) && !is_keyword(tk) && !tk.starts_with_c("hex_s_")) {
            all_type_toks = false;
            break;
          }
        }
        if (all_type_toks) return false;
      } else if (is_word(pc)) {
        uint32_t ts = pv;
        while (ts > 0u && is_word(e.p[ts - 1u])) --ts;
        Str tk = e.slice(ts, pv);
        if (!is_digit(tk.p[0]) && (is_type_word(tk) || is_keyword(tk) || tk.starts_with_c("hex_s_"))) {
          return false;
        }
      } else {
        return false;
      }
      continue;
    }
    if (c == '-' && i + 1u < e.n && e.p[i + 1u] == '>') return false;
    if (c == '(') {
      ++dp;
    } else if (c == ')') {
      --dp;
      if (dp < 0) return false;
      uint32_t q = i + 1u;
      while (q < e.n && is_ws(e.p[q])) ++q;
      if (q < e.n && e.p[q] == '(') return false;
    } else if (c == '[') {
      ++brk;
    } else if (c == ']') {
      --brk;
      if (brk < 0) return false;
    } else if (c == ',' && dp == 0 && brk == 0) {
      return false;
    } else if (is_digit(c) && (i == 0u || !is_word(e.p[i - 1u]))) {
      bool is_hex_l = (i + 1u < e.n && c == '0' && (e.p[i + 1u] == 'x' || e.p[i + 1u] == 'X'));
      while (i < e.n && (is_word(e.p[i]) || e.p[i] == '.')) {
        if (e.p[i] == '.') return false;
        if (!is_hex_l && (e.p[i] == 'e' || e.p[i] == 'E' || e.p[i] == 'f' || e.p[i] == 'F')) return false;
        if (is_hex_l && (e.p[i] == 'p' || e.p[i] == 'P')) return false;
        ++i;
      }
      --i;
      continue;
    } else if (is_ident_start(c)) {
      uint32_t st = i;
      while (i < e.n && is_word(e.p[i])) ++i;
      Str id = e.slice(st, i);
      uint32_t q = i;
      while (q < e.n && is_ws(e.p[q])) ++q;
      if (q < e.n && e.p[q] == '(') {
        if (!id.eq_c("sizeof")) return false;
        int32_t scp = match_paren(e, q);
        if (scp < 0) return false;
        i = static_cast<uint32_t>(scp);
        continue;
      }
      if (is_uint128_type_r14_post(id) || id.eq_c("float") || id.eq_c("double") || id.eq_c("NULL")) return false;
      if (!id.eq_c("sizeof") && !is_keyword(id) && !is_type_word(id)) {
        if (floats.has(id) || ptr_arr.has(id) || ambiguous.has(id)) return false;
        Str vt = var_types.get(id);
        if (vt.empty() || is_float_type(vt) || is_ptr_or_array_type_post(vt) ||
            vt.eq_c("__ptr_or_arr__") || is_uint128_type_r14_post(vt)) {
          return false;
        }
      }
      --i;
    }
  }
  return dp == 0 && brk == 0;
}

static bool is_single_int_atom_r14_post(
    Str rest, const StrMap& var_types, const StrSet& ptr_arr,
    const StrSet& ambiguous, const StrSet& floats) {
  Str t = rest.trim();
  if (t.empty()) return false;
  if (is_literal_re(t)) return true;
  if (!is_ident_exact(t)) return false;
  if (is_keyword(t) || is_type_word(t)) return false;
  if (ambiguous.has(t) || ptr_arr.has(t) || floats.has(t)) return false;
  Str vt = var_types.get(t);
  if (vt.empty()) return false;
  if (is_float_type(vt) || is_ptr_or_array_type_post(vt) ||
      vt.eq_c("__ptr_or_arr__") || is_uint128_type_r14_post(vt)) {
    return false;
  }
  return is_64bit_int_type_post(vt) || c_int_info(strip_qual_prefix_post(vt)) != 0u;
}

static uint32_t size_t_arg_mask_r14_post(Str fn) {
  if (fn.eq_c("malloc") || fn.eq_c("__builtin_alloca")) return 1u << 0;
  if (fn.eq_c("calloc")) return (1u << 0) | (1u << 1);
  if (fn.eq_c("realloc") || fn.eq_c("snprintf") || fn.eq_c("vsnprintf") ||
      fn.eq_c("mmap") || fn.eq_c("munmap")) {
    return 1u << 1;
  }
  if (fn.eq_c("memcpy") || fn.eq_c("memmove") || fn.eq_c("memset") ||
      fn.eq_c("memcmp") || fn.eq_c("strncpy") || fn.eq_c("strncmp") ||
      fn.eq_c("write") || fn.eq_c("read")) {
    return 1u << 2;
  }
  if (fn.eq_c("fread") || fn.eq_c("fwrite")) return (1u << 1) | (1u << 2);
  return 0u;
}

static bool is_full_strlen_call_r18_post(Str rest) {
  Str t = rest.trim();
  if (!t.starts_with_c("strlen")) return false;
  uint32_t lp = 6u;
  while (lp < t.n && is_ws(t.p[lp])) ++lp;
  if (lp >= t.n || t.p[lp] != '(') return false;
  int32_t rp = find_matching_rparen_r14_post(t, lp);
  return rp >= 0 && static_cast<uint32_t>(rp) == t.n - 1u;
}

// Pass C: Strip redundant `(size_t)` casts on known `size_t` call arguments.
static void strip_redundant_size_t_call_args_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrMap var_types{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  bool oom = false;
  collect_var_types_r11_post(a, sig, body, var_types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  StrSet floats{};
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    if (is_float_type(sig.params.items[i].val)) {
      if (!floats.add(a, sig.params.items[i].key)) { ctx.oom = true; return; }
    }
  }
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank() || !r.is_decl()) continue;
    ParsedDecl pd = parse_decl(r.code);
    if (pd.valid && is_float_type(pd.type)) {
      if (!floats.add(a, pd.name)) { ctx.oom = true; return; }
    }
  }

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    StyleRec& r = body[bi];
    if (r.removed() || r.blank() || r.code.find_c("size_t") < 0) continue;

    for (uint32_t iter = 0u; iter < 8u; ++iter) {
      Str s = r.code;
      StrBuf sb{};
      bool any_rep = false;
      uint32_t copied = 0u;

      for (uint32_t pos = 0u; pos < s.n; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch;
          ++pos;
          while (pos < s.n && s.p[pos] != q) {
            if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos;
            ++pos;
          }
          continue;
        }
        if (!is_ident_start(ch) || (pos > 0u && is_word(s.p[pos - 1u]))) continue;
        uint32_t fn_end = pos;
        while (fn_end < s.n && is_word(s.p[fn_end])) ++fn_end;
        Str fn = s.slice(pos, fn_end);
        if (is_keyword(fn) || is_type_word(fn)) {
          pos = fn_end - 1u;
          continue;
        }
        uint32_t bef = pos;
        while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
        if (bef > 0u && (s.p[bef - 1u] == '.' ||
                         (bef >= 2u && s.p[bef - 2u] == '-' && s.p[bef - 1u] == '>'))) {
          pos = fn_end - 1u;
          continue;
        }
        uint32_t mask = size_t_arg_mask_r14_post(fn);
        if (mask == 0u) {
          pos = fn_end - 1u;
          continue;
        }
        uint32_t lp = fn_end;
        while (lp < s.n && is_ws(s.p[lp])) ++lp;
        if (lp >= s.n || s.p[lp] != '(') {
          pos = fn_end - 1u;
          continue;
        }
        int32_t rp_i = find_matching_rparen_r14_post(s, lp);
        if (rp_i < 0) {
          pos = fn_end - 1u;
          continue;
        }
        uint32_t rp = static_cast<uint32_t>(rp_i);
        AVec<Str> args{};
        if (!split_top(a, s.slice(lp + 1u, rp), ',', args) || args.len == 0u) {
          if (ctx.check_oom()) return;
          pos = fn_end - 1u;
          continue;
        }

        bool call_changed = false;
        StrBuf csb{};
        csb.push_str(a, s.slice(pos, lp + 1u));
        for (uint32_t ai = 0u; ai < args.len; ++ai) {
          if (ai > 0u) csb.push_c(a, ", ");
          Str arg = args[ai].trim();
          Str replacement{};
          if (ai < 32u && (mask & (1u << ai)) != 0u && arg.n > 0u && arg.p[0] == '(') {
            int32_t cp_i = match_paren(arg, 0u);
            if (cp_i > 1 && static_cast<uint32_t>(cp_i) + 1u < arg.n) {
              uint32_t cp = static_cast<uint32_t>(cp_i);
              if (arg.slice(1u, cp).trim().eq_c("size_t")) {
                Str rest = arg.slice(cp + 1u, arg.n).trim();
                if (rest.n >= 3u && rest.p[0] == '(' &&
                    match_paren(rest, 0u) == static_cast<int32_t>(rest.n - 1u)) {
                  Str inner = rest.slice(1u, rest.n - 1u).trim();
                  if (is_pure_int_expr_r14_post(inner, var_types, ptr_arr, ambiguous, floats)) {
                    replacement = inner;
                  }
                } else if (is_single_int_atom_r14_post(rest, var_types, ptr_arr, ambiguous, floats) ||
                           is_full_strlen_call_r18_post(rest)) {
                  replacement = rest;
                }
              }
            }
          }
          if (!replacement.empty()) {
            csb.push_str(a, replacement);
            call_changed = true;
          } else {
            csb.push_str(a, arg);
          }
        }
        csb.push_ch(a, ')');
        if (ctx.check_oom()) return;
        if (call_changed) {
          sb.push_str(a, s.slice(copied, pos));
          sb.push_str(a, csb.view());
          copied = rp + 1u;
          pos = copied - 1u;
          any_rep = true;
        } else {
          pos = fn_end - 1u;
        }
      }
      if (!any_rep) break;
      sb.push_str(a, s.slice(copied, s.n));
      if (ctx.check_oom()) return;
      r.code = sb.view();
    }
  }
}

static bool is_cast32_kw_r14_post(Str ty) {
  Str t = ty.trim();
  return t.eq_c("uint32_t") || t.eq_c("uint32") || t.eq_c("int32_t") || t.eq_c("int32");
}

static bool all_mentions_are_32bit_cast_r14_post(Str s, Str v) {
  for (uint32_t pos = 0u; pos + v.n <= s.n; ++pos) {
    if (s.p[pos] != v.p[0] || !bytes_eq(s.p + pos, v.p, v.n)) continue;
    bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
    bool rb = (pos + v.n == s.n || !is_word(s.p[pos + v.n]));
    if (!lb || !rb) continue;

    uint32_t aft = pos + v.n;
    while (aft < s.n && is_ws(s.p[aft])) ++aft;
    if (aft < s.n) {
      char ac = s.p[aft];
      if (ac == '[' || ac == '(' || ac == '.') return false;
      if (ac == '-' && aft + 1u < s.n && s.p[aft + 1u] == '>') return false;
      if (ac == '+' && aft + 1u < s.n && s.p[aft + 1u] == '+') return false;
      if (ac == '-' && aft + 1u < s.n && s.p[aft + 1u] == '-') return false;
      if (ac == '=' && (aft + 1u >= s.n || s.p[aft + 1u] != '=')) return false;
    }

    uint32_t bef = pos;
    while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
    if (bef == 0u || s.p[bef - 1u] != ')') return false;
    int32_t lp_i = find_matching_lparen_r14_post(s, bef - 1u);
    if (lp_i < 0) return false;
    uint32_t lp = static_cast<uint32_t>(lp_i);
    uint32_t q = lp;
    while (q > 0u && is_ws(s.p[q - 1u])) --q;
    if (q > 0u && (is_word(s.p[q - 1u]) || s.p[q - 1u] == '*')) return false;
    Str cty = s.slice(lp + 1u, bef - 1u).trim();
    if (!is_cast32_kw_r14_post(cty)) return false;
  }
  return true;
}

static bool is_mod32_rhs_r14_post(Str e) {
  if (e.empty()) return false;
  for (uint32_t i = 0u; i < e.n; ++i) {
    char c = e.p[i];
    if (c == '"' || c == '\'') {
      char q = c;
      ++i;
      while (i < e.n && e.p[i] != q) {
        if (e.p[i] == '\\' && i + 1u < e.n) ++i;
        ++i;
      }
      continue;
    }
    if (c == '/' || c == '%' || c == '<' || c == '>' || c == '!' ||
        c == '?' || c == ':' || c == ',') {
      return false;
    }
    if (c == '=' && i + 1u < e.n && e.p[i + 1u] == '=') return false;
    if (c == '&' && i + 1u < e.n && e.p[i + 1u] == '&') return false;
    if (c == '|' && i + 1u < e.n && e.p[i + 1u] == '|') return false;
    if (is_ident_start(c)) {
      uint32_t p = i + 1u;
      while (p < e.n && is_word(e.p[p])) ++p;
      uint32_t q = p;
      while (q < e.n && is_ws(e.p[q])) ++q;
      if (q < e.n && e.p[q] == '(') return false;
      i = p - 1u;
      continue;
    }
  }
  return true;
}

static bool is_ptr32_deref_store_to_v_r14_post(Str lhs, Str v) {
  Str t = lhs.trim();
  if (t.n < 12u || t.p[0] != '*') return false;
  Str after_star = t.slice(1u, t.n).trim();
  if (after_star.n < 10u || after_star.p[0] != '(') return false;
  int32_t cp_i = match_paren(after_star, 0u);
  if (cp_i <= 1 || static_cast<uint32_t>(cp_i) + 1u >= after_star.n) return false;
  Str cty = after_star.slice(1u, static_cast<uint32_t>(cp_i)).trim();
  if (cty.empty() || cty.p[cty.n - 1u] != '*') return false;
  Str base_t = cty.slice(0u, cty.n - 1u).trim();
  if (!base_t.eq_c("uint32_t") && !base_t.eq_c("uint32") && !base_t.eq_c("int32_t") && !base_t.eq_c("int32")) return false;
  Str ptr = after_star.slice(static_cast<uint32_t>(cp_i) + 1u, after_star.n).trim();
  return !ptr.empty() && !contains_word_post(ptr, v);
}

static void collect_addr_taken_and_sv_r14_post(
    VolatileArena& a, const AVec<StyleRec>& body,
    StrSet& out_static_volatile, StrSet& out_addr_taken, bool& oom) {
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    Str s = r.code;
    if (r.is_decl()) {
      if (s.has_word(str_c("static")) || s.has_word(str_c("volatile")) ||
          s.has_word(str_c("_Alignas")) || s.trim().starts_with_c("_Alignas(")) {
        Str base_ty{};
        AVec<MultiDeclItemR15> items{};
        Str cmt{};
        bool has_excl = false;
        if (parse_multi_decl_r15_post(a, s, base_ty, items, cmt, has_excl, oom)) {
          for (uint32_t ii = 0u; ii < items.len; ++ii) {
            if (!out_static_volatile.add(a, items[ii].name)) { oom = true; return; }
          }
        } else {
          if (oom) return;
          ParsedDecl pd = parse_decl(s);
          if (pd.valid && !pd.name.empty()) {
            if (!out_static_volatile.add(a, pd.name)) { oom = true; return; }
          }
        }
      }
    }
    for (uint32_t i = 0u; i < s.n; ++i) {
      char c = s.p[i];
      if (c == '"' || c == '\'') {
        char q = c;
        ++i;
        while (i < s.n && s.p[i] != q) {
          if (s.p[i] == '\\' && i + 1u < s.n) ++i;
          ++i;
        }
        continue;
      }
      if (c == '&' && (i + 1u >= s.n || s.p[i + 1u] != '&')) {
        uint32_t b = i;
        while (b > 0u && is_ws(s.p[b - 1u])) --b;
        if (b == 0u || (!is_word(s.p[b - 1u]) && s.p[b - 1u] != ')' && s.p[b - 1u] != ']')) {
          uint32_t p = i + 1u;
          while (p < s.n && (is_ws(s.p[p]) || s.p[p] == '(')) ++p;
          if (p < s.n && is_ident_start(s.p[p])) {
            uint32_t st = p;
            while (p < s.n && is_word(s.p[p])) ++p;
            if (!out_addr_taken.add(a, s.slice(st, p))) { oom = true; return; }
          }
        }
      }
    }
  }
}

// Round 17 helpers: strict 32-bit int (excluding bool/_Bool/BOOL), strict mod32 sink RHS, +=/-=, dead pure u32 assign strip
static bool is_strict_32bit_int_type_r17_post(Str raw_ty) {
  Str t = strip_qual_prefix_post(raw_ty);
  return t.eq_c("int") || t.eq_c("signed int") || t.eq_c("unsigned int") ||
         t.eq_c("int32_t") || t.eq_c("uint32_t") || t.eq_c("int32") || t.eq_c("uint32");
}

static bool is_strict_mod32_sink_rhs_r17_post(
    Str e, const StrMap& types, const StrSet& ptr_arr,
    const StrSet& ambiguous, const StrSet& floats) {
  if (!is_pure_int_expr_r14_post(e, types, ptr_arr, ambiguous, floats)) return false;
  if (!is_mod32_rhs_r14_post(e)) return false;
  Str s = e.trim();
  for (uint32_t i = 0u; i < s.n; ++i) {
    char c = s.p[i];
    if (c == '[' || c == ']' || c == '.' || c == '=') return false;
    if (i + 1u < s.n && ((c == '+' && s.p[i + 1u] == '+') || (c == '-' && s.p[i + 1u] == '-'))) return false;
    if (is_ident_start(c)) {
      uint32_t st = i;
      while (i < s.n && is_word(s.p[i])) ++i;
      Str id = s.slice(st, i);
      if (id.eq_c("uint64_t") || id.eq_c("int64_t") || id.eq_c("uint64") || id.eq_c("int64") ||
          id.eq_c("size_t") || id.eq_c("uintptr_t") || id.eq_c("intptr_t") || id.eq_c("long") ||
          id.eq_c("bool") || id.eq_c("_Bool") || id.eq_c("BOOL") || id.eq_c("float") || id.eq_c("double")) {
        return false;
      }
      --i;
    }
  }
  return true;
}

static bool parse_add_sub_assign_r17_post(Str stmt, Str& out_lhs, Str& out_rhs) {
  Str c = stmt.trim();
  if (c.n < 5u || c.p[c.n - 1u] != ';') return false;
  int32_t op_pos = -1;
  int32_t dp = 0;
  for (uint32_t k = 0u; k + 2u < c.n; ++k) {
    char ch = c.p[k];
    if (ch == '"' || ch == '\'') {
      char q = ch; ++k;
      while (k < c.n && c.p[k] != q) { if (c.p[k] == '\\' && k + 1u < c.n) ++k; ++k; }
      continue;
    }
    if (ch == '(' || ch == '[') ++dp;
    else if ((ch == ')' || ch == ']') && dp > 0) --dp;
    else if (dp == 0 && (ch == '+' || ch == '-') && c.p[k + 1u] == '=' && c.p[k + 2u] != '=') {
      op_pos = static_cast<int32_t>(k);
      break;
    }
  }
  if (op_pos <= 0) return false;
  Str lhs = c.slice(0u, static_cast<uint32_t>(op_pos)).trim();
  Str rhs = c.slice(static_cast<uint32_t>(op_pos) + 2u, c.n - 1u).trim();
  if (!is_ident_exact(lhs) || rhs.empty()) return false;
  out_lhs = lhs;
  out_rhs = rhs;
  return true;
}

static bool is_pure_no_trap_int_expr_r17_post(
    Str e, const StrMap& types, const StrSet& ptr_arr,
    const StrSet& ambiguous, const StrSet& floats) {
  if (!is_pure_int_expr_r14_post(e, types, ptr_arr, ambiguous, floats)) return false;
  Str s = e.trim();
  for (uint32_t i = 0u; i < s.n; ++i) {
    char c = s.p[i];
    if (c == '/' || c == '%' || c == '*' || c == '[' || c == ']' ||
        c == '&' || c == '.' || c == '=' || c == ',') {
      return false;
    }
    if (i + 1u < s.n && ((c == '+' && s.p[i + 1u] == '+') ||
                         (c == '-' && s.p[i + 1u] == '-') ||
                         (c == '-' && s.p[i + 1u] == '>'))) {
      return false;
    }
    if (is_ident_start(c)) {
      uint32_t st = i;
      while (i < s.n && is_word(s.p[i])) ++i;
      Str id = s.slice(st, i);
      uint32_t q = i;
      while (q < s.n && is_ws(s.p[q])) ++q;
      if (q < s.n && s.p[q] == '(' && !id.eq_c("sizeof")) return false;
      --i;
    }
  }
  return true;
}

// Component 5: Eliminate dead pure `v = (uint32_t|int32_t)(expr);` local assignments.
static void strip_dead_u32_assign_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom() || ctx.over_budget(body.len)) return;

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    Str c = r.code.trim();
    if (is_label_code(c) || starts_with_kw(c, "goto") || starts_with_kw(c, "switch") ||
        starts_with_kw(c, "case") || starts_with_kw(c, "default")) {
      return;
    }
  }

  StrSet params{};
  StrMap types{};
  StrSet floats{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  StrSet local_decl_names{};

  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    Str k = sig.params.items[i].key;
    Str v = sig.params.items[i].val;
    if (!params.add(a, k)) { ctx.oom = true; return; }
    if (is_float_type(v) && !floats.add(a, k)) { ctx.oom = true; return; }
  }

  bool oom = false;
  collect_var_types_r11_post(a, sig, body, types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank() || !r.is_decl()) continue;
    Str base_ty{};
    AVec<MultiDeclItemR15> items{};
    Str cmt{};
    bool has_excl = false;
    if (parse_multi_decl_r15_post(a, r.code, base_ty, items, cmt, has_excl, oom)) {
      if (oom || ctx.check_oom()) { ctx.oom = true; return; }
      for (uint32_t ii = 0u; ii < items.len; ++ii) {
        if (!local_decl_names.add(a, items[ii].name)) { ctx.oom = true; return; }
        if (is_float_type(base_ty) && !floats.add(a, items[ii].name)) { ctx.oom = true; return; }
      }
    } else {
      if (oom || ctx.check_oom()) { ctx.oom = true; return; }
      ParsedDecl pd = parse_decl(r.code);
      if (pd.valid && !pd.name.empty()) {
        if (!local_decl_names.add(a, pd.name)) { ctx.oom = true; return; }
        if (is_float_type(pd.type) && !floats.add(a, pd.name)) { ctx.oom = true; return; }
      }
    }
  }

  StrSet static_volatile{};
  StrSet addr_taken{};
  collect_addr_taken_and_sv_r14_post(a, body, static_volatile, addr_taken, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  auto prev_is_braceless = [&](uint32_t idx) -> bool {
    for (int64_t pb = static_cast<int64_t>(idx) - 1LL; pb >= 0LL; --pb) {
      const StyleRec& pr = body[static_cast<uint32_t>(pb)];
      if (pr.removed() || pr.blank()) continue;
      Str pc = pr.code.trim();
      return is_braceless_head(pc) || starts_with_kw(pc, "case") ||
             starts_with_kw(pc, "default") || is_label_code(pc);
    }
    return false;
  };

  auto is_loop_head_line = [&](uint32_t idx) -> bool {
    Str c = body[idx].code.trim();
    if (starts_with_kw(c, "for") || starts_with_kw(c, "while") || starts_with_kw(c, "do")) return true;
    if (c.eq_c("{")) {
      for (int64_t pb = static_cast<int64_t>(idx) - 1LL; pb >= 0LL; --pb) {
        const StyleRec& pr = body[static_cast<uint32_t>(pb)];
        if (pr.removed() || pr.blank()) continue;
        Str pc = pr.code.trim();
        return starts_with_kw(pc, "for") || starts_with_kw(pc, "while") || starts_with_kw(pc, "do");
      }
    }
    return false;
  };

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    StyleRec& r = body[bi];
    if (r.removed() || r.blank() || r.is_decl()) continue;
    Str rc = r.code.trim();
    AssignPair ap = c_parse_assign(rc);
    if (!ap.valid || !is_ident_exact(ap.lhs)) continue;
    Str v = ap.lhs;
    if (!local_decl_names.has(v) || params.has(v) || static_volatile.has(v) ||
        addr_taken.has(v) || ambiguous.has(v) || ptr_arr.has(v) || floats.has(v) ||
        v.starts_with_c("global_") || v.starts_with_c("g_")) {
      continue;
    }
    Str rhs = ap.rhs.trim();
    if (rhs.n < 8u || rhs.p[0] != '(') continue;
    int32_t cp = match_paren(rhs, 0u);
    if (cp <= 1 || static_cast<uint32_t>(cp) + 1u >= rhs.n) continue;
    Str cty = rhs.slice(1u, static_cast<uint32_t>(cp)).trim();
    if (!cty.eq_c("uint32_t") && !cty.eq_c("uint32") && !cty.eq_c("int32_t") && !cty.eq_c("int32")) continue;
    Str rest = rhs.slice(static_cast<uint32_t>(cp) + 1u, rhs.n).trim();
    if (rest.empty()) continue;
    Str inner{};
    uint64_t lv_dummy = 0ULL;
    if (rest.p[0] == '(' && match_paren(rest, 0u) == static_cast<int32_t>(rest.n - 1u)) {
      inner = rest.slice(1u, rest.n - 1u).trim();
    } else if (is_ident_exact(rest) || parse_nonneg_u64_lit_post(rest, lv_dummy)) {
      inner = rest;
    } else {
      continue;
    }
    if (inner.empty() || !is_pure_no_trap_int_expr_r17_post(inner, types, ptr_arr, ambiguous, floats)) continue;
    if (prev_is_braceless(bi)) continue;

    // Backwards scan: reject if bi is inside any enclosing for/while/do loop (zero arena allocs)
    // Classify enclosing brace stack backwards (stack-allocated, zero arena allocs, kMaxDepth = 64)
    constexpr uint32_t kMaxEncDepth = 64u;
    bool enc_is_loop[kMaxEncDepth];
    uint32_t enc_count = 0u;
    bool enc_overflow = false;
    int32_t enc_d = 0;
    int32_t min_enc_d = 0;
    for (int64_t pbi = static_cast<int64_t>(bi) - 1LL; pbi >= 0LL; --pbi) {
      const StyleRec& pr = body[static_cast<uint32_t>(pbi)];
      if (pr.removed() || pr.blank()) continue;
      Str ps = pr.code;
      int32_t net_open = 0;
      for (uint32_t k = 0u; k < ps.n; ++k) {
        char ch = ps.p[k];
        if (ch == '"' || ch == '\'') {
          char q = ch; ++k;
          while (k < ps.n && ps.p[k] != q) { if (ps.p[k] == '\\' && k + 1u < ps.n) ++k; ++k; }
          continue;
        }
        if (ch == '{') ++net_open;
        else if (ch == '}') --net_open;
      }
      enc_d -= net_open;
      while (enc_d < min_enc_d) {
        --min_enc_d;
        if (enc_count >= kMaxEncDepth) { enc_overflow = true; break; }
        enc_is_loop[enc_count++] = is_loop_head_line(static_cast<uint32_t>(pbi));
      }
      if (enc_overflow) break;
    }
    if (enc_overflow) continue;
    bool in_any_loop = false;
    for (uint32_t ei = 0u; ei < enc_count; ++ei) {
      if (enc_is_loop[ei]) { in_any_loop = true; break; }
    }
    bool direct_in_loop = (enc_count > 0u && enc_is_loop[0]);

    auto next_live_idx = [&](uint32_t from) -> uint32_t {
      for (uint32_t k = from; k < body.len; ++k) {
        if (!body[k].removed() && !body[k].blank() && !body[k].code.trim().empty()) return k;
      }
      return body.len;
    };

    auto is_killed_from = [&](uint32_t start_j, uint32_t enc_idx, bool cur_in_any_loop,
                              bool allow_loop_break, auto&& self) -> bool {
      int32_t d = 0;
      int32_t killed_depth = -1;
      bool dead = false;
      bool aborted = false;
      bool need_post_loop_check = false;
      uint32_t post_loop_start = body.len;

      for (uint32_t j = start_j; j < body.len; ++j) {
        const StyleRec& rj = body[j];
        if (rj.removed() || rj.blank()) continue;
        Str c = rj.code.trim();
        if (c.empty()) continue;

        // Phase 1: leading closing braces
        uint32_t scan_pos = 0u;
        bool exited_nonloop_if = false;
        while (scan_pos < c.n && (is_ws(c.p[scan_pos]) || c.p[scan_pos] == '}')) {
          if (c.p[scan_pos] == '}') {
            --d;
            if (d < 0) {
              if (enc_idx < enc_count && !enc_is_loop[enc_idx]) {
                ++enc_idx;
                d = 0;
                killed_depth = -1;
                exited_nonloop_if = true;
              } else {
                aborted = true;
                break;
              }
            }
            if (killed_depth != -1 && d < killed_depth) killed_depth = -1;
          }
          ++scan_pos;
        }
        if (aborted) break;

        Str c_rem = c.slice(scan_pos, c.n).trim();
        if (exited_nonloop_if) {
          if (c_rem.empty()) {
            uint32_t nxt = next_live_idx(j + 1u);
            if (nxt < body.len && starts_with_kw(body[nxt].code.trim(), "else")) {
              j = nxt;
              c_rem = body[j].code.trim();
            }
          }
          while (starts_with_kw(c_rem, "else")) {
            if (c_rem.find_char('{') < 0) { aborted = true; break; }
            int32_t ed = 0;
            bool closed_else = false;
            uint32_t ej = j;
            Str ec = c_rem;
            for (; ej < body.len; ++ej) {
              if (ej > j) {
                if (body[ej].removed() || body[ej].blank()) continue;
                ec = body[ej].code.trim();
              }
              for (uint32_t k = 0u; k < ec.n; ++k) {
                char ch = ec.p[k];
                if (ch == '"' || ch == '\'') {
                  char q = ch; ++k;
                  while (k < ec.n && ec.p[k] != q) { if (ec.p[k] == '\\' && k + 1u < ec.n) ++k; ++k; }
                  continue;
                }
                if (ch == '{') { ++ed; if (ed > static_cast<int32_t>(kMaxEncDepth)) { aborted = true; break; } }
                else if (ch == '}') {
                  --ed;
                  if (ed == 0) {
                    closed_else = true;
                    c_rem = ec.slice(k + 1u, ec.n).trim();
                    break;
                  }
                }
              }
              if (aborted || closed_else) break;
            }
            if (aborted || !closed_else) { aborted = true; break; }
            j = ej;
            if (c_rem.empty()) {
              uint32_t nxt = next_live_idx(j + 1u);
              if (nxt < body.len && starts_with_kw(body[nxt].code.trim(), "else")) {
                j = nxt;
                c_rem = body[j].code.trim();
                continue;
              }
              break;
            }
          }
          if (aborted) break;
          if (c_rem.empty()) continue;
        }

        if (starts_with_kw(c_rem, "switch") || starts_with_kw(c_rem, "goto") ||
            is_label_code(c_rem) || starts_with_kw(c_rem, "continue")) {
          aborted = true;
          break;
        }

        // (3b) Unconditional entry into `while ( 1 ) {` or `do {` at d == 0
        if (d == 0 && (starts_with_kw(c_rem, "while") || starts_with_kw(c_rem, "do"))) {
          bool is_uncond_loop = false;
          if (starts_with_kw(c_rem, "do") && c_rem.slice(2u, c_rem.n).trim().eq_c("{")) {
            is_uncond_loop = true;
          } else if (starts_with_kw(c_rem, "while")) {
            int32_t lp = c_rem.find_char('(');
            int32_t rp = (lp >= 0) ? match_paren(c_rem, static_cast<uint32_t>(lp)) : -1;
            if (lp >= 0 && rp > lp &&
                c_rem.slice(static_cast<uint32_t>(rp) + 1u, c_rem.n).trim().eq_c("{")) {
              Str wcond = c_rem.slice(static_cast<uint32_t>(lp) + 1u, static_cast<uint32_t>(rp)).trim();
              if (wcond.eq_c("1") || wcond.eq_c("true")) is_uncond_loop = true;
            }
          }
          if (is_uncond_loop) {
            uint32_t nxt = next_live_idx(j + 1u);
            if (nxt < body.len && !body[nxt].is_decl()) {
              Str nt = body[nxt].code.trim();
              AssignPair nap = c_parse_assign(nt);
              if (nap.valid && nap.lhs.eq(v) && !contains_word_post(nap.rhs, v)) {
                dead = true;
                break;
              }
            }
          }
          aborted = true;
          break;
        }
        if (starts_with_kw(c_rem, "for") || starts_with_kw(c_rem, "while") || starts_with_kw(c_rem, "do")) {
          aborted = true;
          break;
        }

        // (3c) `if ( cond ) break;` at d == 0 inside directly-enclosing loop
        if (d == 0 && allow_loop_break &&
            starts_with_kw(c_rem, "if") && !contains_word_post(c_rem, v)) {
          int32_t lp = c_rem.find_char('(');
          int32_t rp = (lp >= 0) ? match_paren(c_rem, static_cast<uint32_t>(lp)) : -1;
          if (lp >= 0 && rp > lp) {
            Str after_if = c_rem.slice(static_cast<uint32_t>(rp) + 1u, c_rem.n).trim();
            uint32_t break_end_j = j;
            bool is_if_break = false;
            if (after_if.eq_c("break;")) {
              is_if_break = true;
            } else if (after_if.empty()) {
              uint32_t nxt = next_live_idx(j + 1u);
              if (nxt < body.len && body[nxt].code.trim().eq_c("break;")) {
                is_if_break = true;
                break_end_j = nxt;
              }
            } else if (after_if.eq_c("{")) {
              uint32_t nxt1 = next_live_idx(j + 1u);
              uint32_t nxt2 = (nxt1 < body.len) ? next_live_idx(nxt1 + 1u) : body.len;
              if (nxt1 < body.len && nxt2 < body.len &&
                  body[nxt1].code.trim().eq_c("break;") && body[nxt2].code.trim().eq_c("}")) {
                is_if_break = true;
                break_end_j = nxt2;
              }
            }
            if (is_if_break) {
              uint32_t aft = next_live_idx(break_end_j + 1u);
              if (aft < body.len && starts_with_kw(body[aft].code.trim(), "else")) {
                aborted = true;
                break;
              }
              int32_t ld = 0;
              uint32_t loop_close_j = body.len;
              uint32_t loop_close_k = 0u;
              for (uint32_t lj = break_end_j + 1u; lj < body.len; ++lj) {
                if (body[lj].removed() || body[lj].blank()) continue;
                Str lc = body[lj].code.trim();
                for (uint32_t lk = 0u; lk < lc.n; ++lk) {
                  char ch = lc.p[lk];
                  if (ch == '"' || ch == '\'') {
                    char q = ch; ++lk;
                    while (lk < lc.n && lc.p[lk] != q) { if (lc.p[lk] == '\\' && lk + 1u < lc.n) ++lk; ++lk; }
                    continue;
                  }
                  if (ch == '{') ++ld;
                  else if (ch == '}') {
                    --ld;
                    if (ld < 0) { loop_close_j = lj; loop_close_k = lk; break; }
                  }
                }
                if (loop_close_j < body.len) break;
              }
              if (loop_close_j < body.len) {
                Str lc_line = body[loop_close_j].code.trim();
                Str after_close = lc_line.slice(loop_close_k + 1u, lc_line.n).trim();
                bool tail_ok = after_close.empty() ||
                    (starts_with_kw(after_close, "while") && after_close.ends_with_c(";") &&
                     after_close.find_char('{') < 0 && after_close.find_char('}') < 0);
                if (!tail_ok || contains_word_post(lc_line, v)) { aborted = true; break; }
                if (need_post_loop_check && post_loop_start != loop_close_j + 1u) { aborted = true; break; }
                need_post_loop_check = true;
                post_loop_start = loop_close_j + 1u;
                j = break_end_j;
                continue;
              }
              aborted = true;
              break;
            }
          }
        }
        if (contains_word_post(c_rem, str_c("break")) ||
            contains_word_post(c_rem, str_c("continue")) ||
            contains_word_post(c_rem, str_c("goto"))) {
          aborted = true;
          break;
        }

        // Phase 2: evaluate statement at current brace depth d
        if (!c_rem.empty()) {
          if (d == 0) {
            if (!rj.is_decl() && !prev_is_braceless(j)) {
              AssignPair ap2 = c_parse_assign(c_rem);
              if (ap2.valid && ap2.lhs.eq(v) && !contains_word_post(ap2.rhs, v)) {
                dead = true;
                break;
              }
              if (starts_with_kw(c_rem, "return") && c_rem.ends_with_c(";")) {
                Str ret_e = c_rem.slice(6u, c_rem.n - 1u).trim();
                if (!contains_word_post(ret_e, v)) {
                  dead = true;
                  break;
                }
              }
            }
            if (contains_word_post(c_rem, v)) {
              aborted = true;
              break;
            }
          } else {
            if (killed_depth == -1) {
              bool is_nested_kill = false;
              if (!rj.is_decl() && !prev_is_braceless(j)) {
                AssignPair ap2 = c_parse_assign(c_rem);
                if (ap2.valid && ap2.lhs.eq(v) && !contains_word_post(ap2.rhs, v)) {
                  killed_depth = d;
                  is_nested_kill = true;
                }
              }
              if (!is_nested_kill && contains_word_post(c_rem, v)) {
                aborted = true;
                break;
              }
            }
          }
        }

        // Phase 3: remaining braces in c_rem (ignoring string/char literals)
        for (uint32_t k = 0u; k < c_rem.n; ++k) {
          char ch = c_rem.p[k];
          if (ch == '"' || ch == '\'') {
            char q = ch; ++k;
            while (k < c_rem.n && c_rem.p[k] != q) { if (c_rem.p[k] == '\\' && k + 1u < c_rem.n) ++k; ++k; }
            continue;
          }
          if (ch == '{') {
            ++d;
            if (d > static_cast<int32_t>(kMaxEncDepth)) { aborted = true; break; }
          } else if (ch == '}') {
            --d;
            if (d < 0) { aborted = true; break; }
            if (killed_depth != -1 && d < killed_depth) killed_depth = -1;
          }
        }
        if (aborted) break;
      }

      if (aborted) return false;
      if (!dead) {
        if (cur_in_any_loop || d != 0) return false;
      }
      if (need_post_loop_check) {
        bool outer_in_loop = false;
        for (uint32_t ei = enc_idx + 1u; ei < enc_count; ++ei) {
          if (enc_is_loop[ei]) { outer_in_loop = true; break; }
        }
        return self(post_loop_start, enc_idx + 1u, outer_in_loop, false, self);
      }
      return true;
    };

    if (is_killed_from(bi + 1u, 0u, in_any_loop, direct_in_loop, is_killed_from)) {
      r.set_removed(true);
    }
  }
}

// Pass D: Strip `(uint32_t)(expr)` on `uint64` locals when all uses before overwrite/return are 32-bit safe.
static void strip_ring_low32_u32_assign_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrSet params{};
  StrMap types{};
  StrMap arr_types{};
  StrSet floats{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  StrSet local_vars{};

  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    Str k = sig.params.items[i].key;
    Str v = sig.params.items[i].val;
    if (!params.add(a, k) || !local_vars.add(a, k)) { ctx.oom = true; return; }
    if (is_float_type(v) && !floats.add(a, k)) { ctx.oom = true; return; }
  }

  bool oom = false;
  collect_var_types_r11_post(a, sig, body, types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    if (r.is_decl()) {
      ParsedDecl pd = parse_decl(r.code);
      if (pd.valid && is_float_type(pd.type)) {
        if (!floats.add(a, pd.name)) { ctx.oom = true; return; }
      }
    }
    Str arr_t{nullptr, 0u}, arr_n{nullptr, 0u};
    Str decl_code = r.code.trim();
    if (decl_code.starts_with_c("_Alignas(")) {
      int32_t ac = match_paren(decl_code, 8u);
      if (ac > 8 && static_cast<uint32_t>(ac) + 1u < decl_code.n) {
        decl_code = decl_code.slice(static_cast<uint32_t>(ac) + 1u, decl_code.n).trim();
      }
    }
    if (match_array_decl_line(decl_code, arr_t, arr_n)) {
      if (!arr_types.set(a, arr_n, norm_type(a, arr_t))) { ctx.oom = true; return; }
    }
  }

  StrSet static_volatile{};
  StrSet addr_taken{};
  collect_addr_taken_and_sv_r14_post(a, body, static_volatile, addr_taken, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  bool ret_is_32bit_int = is_strict_32bit_int_type_r17_post(sig.ret);

  for (uint32_t i = 0u; i < body.len; ++i) {
    StyleRec& r = body[i];
    if (r.removed() || r.blank() || r.is_decl()) continue;
    AssignPair ap = c_parse_assign(r.code.trim());
    if (!ap.valid || !is_ident_exact(ap.lhs)) continue;
    Str v = ap.lhs;
    if (params.has(v) || static_volatile.has(v) || ambiguous.has(v) ||
        addr_taken.has(v) || arr_types.has(v) || ptr_arr.has(v) || floats.has(v) ||
        v.starts_with_c("global_") || v.starts_with_c("g_")) {
      continue;
    }
    if (!is_u64_exact_type_r11_post(types.get(v))) continue;

    Str rhs = ap.rhs.trim();
    if (rhs.n < 12u || rhs.p[0] != '(') continue;
    int32_t cp_i = match_paren(rhs, 0u);
    if (cp_i <= 1 || static_cast<uint32_t>(cp_i) + 1u >= rhs.n) continue;
    Str cty = rhs.slice(1u, static_cast<uint32_t>(cp_i)).trim();
    if (!cty.eq_c("uint32_t") && !cty.eq_c("uint32")) continue;
    Str rest = rhs.slice(static_cast<uint32_t>(cp_i) + 1u, rhs.n).trim();
    if (rest.n < 3u || rest.p[0] != '(' ||
        match_paren(rest, 0u) != static_cast<int32_t>(rest.n - 1u)) {
      continue;
    }
    Str expr = rest.slice(1u, rest.n - 1u).trim();
    if (!is_safe_32bit_rhs_expr_r13_post(expr, types, ptr_arr, ambiguous, floats)) continue;

    bool closed = false;
    for (uint32_t j = i + 1u; j < body.len; ++j) {
      const StyleRec& rj = body[j];
      if (rj.removed() || rj.blank()) continue;
      if (rj.is_decl()) {
        if (contains_word_post(rj.code, v)) {
          ParsedDecl d_chk = parse_decl(rj.code);
          if (d_chk.valid && d_chk.name.eq(v)) break;
          if (!all_mentions_are_32bit_cast_r14_post(rj.code, v)) break;
        }
        continue;
      }
      if (rj.indent != r.indent) break;
      Str c = rj.code.trim();
      if (c.empty()) continue;
      if (c.p[0] == '{' || c.p[0] == '}' || is_label_code(c) ||
          starts_with_kw(c, "if") || starts_with_kw(c, "else") ||
          starts_with_kw(c, "for") || starts_with_kw(c, "while") ||
          starts_with_kw(c, "do") || starts_with_kw(c, "switch") ||
          starts_with_kw(c, "case") || starts_with_kw(c, "default") ||
          starts_with_kw(c, "goto")) {
        break;
      }
      if (starts_with_kw(c, "return") && c.p[c.n - 1u] == ';') {
        Str ret_expr = c.slice(6u, c.n - 1u).trim();
        if (ret_expr.empty() || !contains_word_post(ret_expr, v) ||
            (ret_is_32bit_int && (strip_parens_r11_post(ret_expr).eq(v) ||
                                  is_strict_mod32_sink_rhs_r17_post(ret_expr, types, ptr_arr, ambiguous, floats))) ||
            all_mentions_are_32bit_cast_r14_post(ret_expr, v)) {
          closed = true;
        }
        break;
      }
      {
        int32_t eq_pos = -1;
        int32_t dp_eq = 0;
        for (uint32_t k = 0u; k + 1u < c.n; ++k) {
          char ch = c.p[k];
          if (ch == '(' || ch == '[') ++dp_eq;
          else if ((ch == ')' || ch == ']') && dp_eq > 0) --dp_eq;
          else if (dp_eq == 0 && ch == '=') {
            if (k > 0u && (c.p[k - 1u] == '!' || c.p[k - 1u] == '<' || c.p[k - 1u] == '>' || c.p[k - 1u] == '=' ||
                           c.p[k - 1u] == '+' || c.p[k - 1u] == '-' || c.p[k - 1u] == '*' || c.p[k - 1u] == '/' ||
                           c.p[k - 1u] == '%' || c.p[k - 1u] == '&' || c.p[k - 1u] == '|' || c.p[k - 1u] == '^')) {
              eq_pos = -1; break;
            }
            if (c.p[k + 1u] == '=') { eq_pos = -1; break; }
            eq_pos = static_cast<int32_t>(k);
            break;
          }
        }
        if (eq_pos > 0 && c.p[c.n - 1u] == ';') {
          Str lhs_raw = c.slice(0u, static_cast<uint32_t>(eq_pos)).trim();
          Str rhs_raw = c.slice(static_cast<uint32_t>(eq_pos) + 1u, c.n - 1u).trim();
          if (strip_parens_r11_post(rhs_raw).eq(v) && is_ptr32_deref_store_to_v_r14_post(lhs_raw, v)) {
            continue;
          }
        }
      }
      AssignPair ap2 = c_parse_assign(c);
      if (ap2.valid) {
        if (ap2.lhs.eq(v)) {
          if (!contains_word_post(ap2.rhs, v)) {
            closed = true;
            break;
          }
          Str rhs2 = ap2.rhs.trim();
          if (rhs2.n >= 12u && rhs2.p[0] == '(') {
            int32_t cp2_i = match_paren(rhs2, 0u);
            if (cp2_i > 1 && static_cast<uint32_t>(cp2_i) + 1u < rhs2.n) {
              Str cty2 = rhs2.slice(1u, static_cast<uint32_t>(cp2_i)).trim();
              if (cty2.eq_c("uint32_t") || cty2.eq_c("uint32")) {
                Str rest2 = rhs2.slice(static_cast<uint32_t>(cp2_i) + 1u, rhs2.n).trim();
                if (rest2.n >= 3u && rest2.p[0] == '(' &&
                    match_paren(rest2, 0u) == static_cast<int32_t>(rest2.n - 1u)) {
                  Str mod32_rhs = rest2.slice(1u, rest2.n - 1u).trim();
                  if (is_mod32_rhs_r14_post(mod32_rhs)) continue;
                }
              }
            }
          }
          break;
        }
        if (ap2.rhs.trim().eq(v) && is_ptr32_deref_store_to_v_r14_post(ap2.lhs, v)) {
          continue;
        }
        if (is_ident_exact(ap2.lhs) && !ap2.lhs.eq(v) &&
            !ambiguous.has(ap2.lhs) && !ptr_arr.has(ap2.lhs) && !floats.has(ap2.lhs) &&
            is_strict_32bit_int_type_r17_post(types.get(ap2.lhs))) {
          if (strip_parens_r11_post(ap2.rhs).eq(v) ||
              is_strict_mod32_sink_rhs_r17_post(ap2.rhs, types, ptr_arr, ambiguous, floats)) {
            continue;
          }
        }
      }
      {
        Str as_lhs{}, as_rhs{};
        if (parse_add_sub_assign_r17_post(c, as_lhs, as_rhs) && !as_lhs.eq(v) &&
            !ambiguous.has(as_lhs) && !ptr_arr.has(as_lhs) && !floats.has(as_lhs) &&
            is_strict_32bit_int_type_r17_post(types.get(as_lhs))) {
          if (strip_parens_r11_post(as_rhs).eq(v) ||
              is_strict_mod32_sink_rhs_r17_post(as_rhs, types, ptr_arr, ambiguous, floats)) {
            continue;
          }
        }
      }
      if (contains_word_post(c, v)) {
        if (!all_mentions_are_32bit_cast_r14_post(c, v)) break;
      }
    }

    if (closed) {
      StrBuf sb{};
      sb.push_str(a, v);
      sb.push_c(a, " = ");
      sb.push_str(a, expr);
      sb.push_ch(a, ';');
      if (ctx.check_oom()) return;
      r.code = sb.view();
    }
  }
}

static bool is_void_ptr_call_r14_post(Str expr) {
  static const char* const kFns[] = {
      "malloc", "calloc", "realloc", "memcpy", "memmove", "memset", "mmap",
      "shmat", "__builtin_alloca", "__builtin_thread_pointer"
  };
  Str e = expr.trim();
  for (int i = 0; i < 10; ++i) {
    Str fn = str_c(kFns[i]);
    if (e.n >= fn.n && bytes_eq(e.p, fn.p, fn.n)) {
      uint32_t p = fn.n;
      while (p < e.n && is_ws(e.p[p])) ++p;
      if (p < e.n && e.p[p] == '(' &&
          find_matching_rparen_r14_post(e, p) == static_cast<int32_t>(e.n - 1u)) {
        return true;
      }
    }
  }
  return false;
}

static bool parse_ptr_cast_before_r14_post(
    VolatileArena& a, Str s, uint32_t pos,
    uint32_t& out_lp, Str& out_norm_ty,
    bool& out_is_void, bool& out_is_const, bool& out_is_func_ptr) {
  uint32_t bef = pos;
  while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
  if (bef == 0u || s.p[bef - 1u] != ')') return false;
  int32_t lp_i = find_matching_lparen_r14_post(s, bef - 1u);
  if (lp_i < 0) return false;
  uint32_t lp = static_cast<uint32_t>(lp_i);
  uint32_t q = lp;
  while (q > 0u && is_ws(s.p[q - 1u])) --q;
  if (q > 0u && is_word(s.p[q - 1u])) return false;

  Str raw_cty = s.slice(lp + 1u, bef - 1u).trim();
  if (raw_cty.empty() || raw_cty.p[raw_cty.n - 1u] != '*') {
    if (raw_cty.find_c("(*)") >= 0 || raw_cty.find_c("(* ") >= 0) {
      out_lp = lp;
      out_norm_ty = raw_cty;
      out_is_void = false;
      out_is_const = raw_cty.has_word(str_c("const"));
      out_is_func_ptr = true;
      return true;
    }
    return false;
  }
  if (!is_valid_ptr_cast_type_r14_post(raw_cty)) return false;

  out_lp = lp;
  out_norm_ty = norm_type(a, raw_cty);
  out_is_void = out_norm_ty.eq_c("void *") || out_norm_ty.eq_c("const void *");
  out_is_const = raw_cty.has_word(str_c("const"));
  out_is_func_ptr = false;
  return true;
}

static bool is_null_lit_tok_r14_post(Str tok) {
  return tok.eq_c("0") || tok.eq_c("0ULL") || tok.eq_c("0ull") || tok.eq_c("NULL");
}

static bool is_null_check_occ_r14_post(
    Str s, uint32_t pos, uint32_t len, uint32_t& out_z_start, uint32_t& out_z_end) {
  out_z_start = 0u;
  out_z_end = 0u;
  uint32_t bef = pos;
  while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
  uint32_t aft = pos + len;
  while (aft < s.n && is_ws(s.p[aft])) ++aft;

  if (aft < s.n) {
    char ac = s.p[aft];
    if (ac == '[' || ac == '(' || ac == '.') return false;
    if (ac == '-' && aft + 1u < s.n && s.p[aft + 1u] == '>') return false;
    if (ac == '+' && aft + 1u < s.n && s.p[aft + 1u] == '+') return false;
    if (ac == '-' && aft + 1u < s.n && s.p[aft + 1u] == '-') return false;
  }

  auto valid_lhs_ctx = [&](uint32_t b) -> bool {
    if (b == 0u) return true;
    char bc = s.p[b - 1u];
    if (bc == '(' || bc == '=' || bc == ',' || bc == ';' || bc == '?' || bc == ':' || bc == '!') {
      return true;
    }
    if (b >= 2u && ((s.p[b - 2u] == '&' && s.p[b - 1u] == '&') ||
                    (s.p[b - 2u] == '|' && s.p[b - 1u] == '|'))) {
      return true;
    }
    return false;
  };
  auto valid_rhs_ctx = [&](uint32_t a_idx) -> bool {
    if (a_idx >= s.n) return true;
    char ac = s.p[a_idx];
    if (ac == ')' || ac == ';' || ac == ',' || ac == '?' || ac == ':') return true;
    if (a_idx + 1u < s.n && ((s.p[a_idx] == '&' && s.p[a_idx + 1u] == '&') ||
                             (s.p[a_idx] == '|' && s.p[a_idx + 1u] == '|'))) {
      return true;
    }
    return false;
  };

  // `!v`
  if (bef > 0u && s.p[bef - 1u] == '!' &&
      (bef < 2u || s.p[bef - 2u] != '!') &&
      valid_rhs_ctx(aft)) {
    return true;
  }

  // `v == 0/0ULL/NULL` or `v != 0/0ULL/NULL`
  if (aft + 1u < s.n &&
      ((s.p[aft] == '=' && s.p[aft + 1u] == '=') ||
       (s.p[aft] == '!' && s.p[aft + 1u] == '=')) &&
      valid_lhs_ctx(bef)) {
    uint32_t p = aft + 2u;
    while (p < s.n && is_ws(s.p[p])) ++p;
    uint32_t st = p;
    while (p < s.n && is_word(s.p[p])) ++p;
    Str tok = s.slice(st, p);
    uint32_t p2 = p;
    while (p2 < s.n && is_ws(s.p[p2])) ++p2;
    if (is_null_lit_tok_r14_post(tok) && valid_rhs_ctx(p2)) {
      if (tok.eq_c("0ULL") || tok.eq_c("0ull")) {
        out_z_start = st;
        out_z_end = p;
      }
      return true;
    }
  }

  // `0/0ULL/NULL == v` or `0/0ULL/NULL != v`
  if (bef >= 2u &&
      ((s.p[bef - 2u] == '=' && s.p[bef - 1u] == '=') ||
       (s.p[bef - 2u] == '!' && s.p[bef - 1u] == '=')) &&
      valid_rhs_ctx(aft)) {
    uint32_t p = bef - 2u;
    while (p > 0u && is_ws(s.p[p - 1u])) --p;
    uint32_t end = p;
    while (p > 0u && is_word(s.p[p - 1u])) --p;
    Str tok = s.slice(p, end);
    uint32_t b2 = p;
    while (b2 > 0u && is_ws(s.p[b2 - 1u])) --b2;
    if (is_null_lit_tok_r14_post(tok) && valid_lhs_ctx(b2)) {
      if (tok.eq_c("0ULL") || tok.eq_c("0ull")) {
        out_z_start = p;
        out_z_end = end;
      }
      return true;
    }
  }

  // `if (v)` or `while (v)`
  if (bef > 0u && s.p[bef - 1u] == '(' && aft < s.n && s.p[aft] == ')') {
    uint32_t k = bef - 1u;
    while (k > 0u && is_ws(s.p[k - 1u])) --k;
    if ((k >= 2u && bytes_eq(s.p + k - 2u, "if", 2u) && (k == 2u || !is_word(s.p[k - 3u]))) ||
        (k >= 5u && bytes_eq(s.p + k - 5u, "while", 5u) && (k == 5u || !is_word(s.p[k - 6u])))) {
      return true;
    }
  }
  return false;
}

static bool validate_ptr_src_r14_post(
    VolatileArena& a, Str raw_src,
    const StrMap& types, const StrMap& arr_types, const StrSet& ptr_arr,
    const StrSet& const_ptr, const StrSet& ambiguous, const StrSet& floats,
    Str& out_src_stripped, Str& out_src_ty, bool& out_was_uptr_void_call) {
  Str src = raw_src.trim();
  out_was_uptr_void_call = false;
  if (src.empty()) return false;
  if (is_null_lit_tok_r14_post(src)) {
    out_src_stripped = (src.eq_c("0ULL") || src.eq_c("0ull")) ? str_c("0") : src;
    out_src_ty = str_c("__null__");
    return true;
  }

  bool had_uptr = false;
  if (src.p[0] == '(') {
    int32_t cp_i = match_paren(src, 0u);
    if (cp_i > 1 && static_cast<uint32_t>(cp_i) + 1u < src.n) {
      if (src.slice(1u, static_cast<uint32_t>(cp_i)).trim().eq_c("uintptr_t")) {
        src = src.slice(static_cast<uint32_t>(cp_i) + 1u, src.n).trim();
        had_uptr = true;
      }
    }
  }
  out_src_stripped = src;
  Str check = strip_parens_r11_post(src);
  if (check.empty() || check.has_word(str_c("const")) || check.p[0] == '"') return false;

  if (is_void_ptr_call_r14_post(check)) {
    out_src_ty = str_c("void *");
    out_was_uptr_void_call = had_uptr;
    return true;
  }

  // Reject un-typed `sub_XXXX(...)`
  if (check.starts_with_c("sub_")) {
    uint32_t p = 4u;
    while (p < check.n && is_word(check.p[p])) ++p;
    while (p < check.n && is_ws(check.p[p])) ++p;
    if (p < check.n && check.p[p] == '(') return false;
  }

  // `(T *)expr`
  if (check.p[0] == '(') {
    int32_t cp_i = match_paren(check, 0u);
    if (cp_i > 1 && static_cast<uint32_t>(cp_i) + 1u < check.n) {
      Str cty = check.slice(1u, static_cast<uint32_t>(cp_i)).trim();
      if (is_valid_ptr_cast_type_r14_post(cty) && !cty.has_word(str_c("const"))) {
        Str norm_c = norm_type(a, cty);
        Str rest = check.slice(static_cast<uint32_t>(cp_i) + 1u, check.n).trim();
        if (rest.empty()) return false;
        for (uint32_t k = 0u, dp = 0u, brk = 0u; k < rest.n; ++k) {
          char rk = rest.p[k];
          if (rk == '(') ++dp;
          else if (rk == ')') { if (dp > 0u) --dp; }
          else if (rk == '[') ++brk;
          else if (rk == ']') { if (brk > 0u) --brk; }
          else if (dp == 0u && brk == 0u) {
            if (rk == '+' || rk == '-' || rk == '*' || rk == '/' || rk == '%' ||
                rk == '=' || rk == '<' || rk == '>' || rk == '?' || rk == ':' ||
                rk == ',' || rk == '|') {
              if (!(rk == '-' && k + 1u < rest.n && rest.p[k + 1u] == '>')) return false;
            }
          }
        }
        out_src_ty = norm_c;
        return true;
      }
    }
  }

  // Known non-const pointer/array ident
  if (is_ident_exact(check)) {
    if (const_ptr.has(check) || ambiguous.has(check) || floats.has(check)) return false;
    if (arr_types.has(check)) {
      Str at = arr_types.get(check);
      if (at.has_word(str_c("const"))) return false;
      StrBuf tb{};
      tb.push_str(a, at);
      tb.push_c(a, " *");
      out_src_ty = norm_type(a, tb.view());
      return true;
    }
    if (ptr_arr.has(check)) {
      Str vt = types.get(check);
      if (vt.find_char('*') >= 0 && !vt.has_word(str_c("const")) && vt.find_c("(*)") < 0) {
        out_src_ty = norm_type(a, vt);
        return true;
      }
    }
    return false;
  }

  // `&obj` (non-const, non-global)
  if (check.n >= 2u && check.p[0] == '&' && check.p[1] != '&') {
    Str tgt = check.slice(1u, check.n).trim();
    if (tgt.starts_with_c("global_") || tgt.starts_with_c("g_")) return false;
    if (tgt.empty() || !is_ident_start(tgt.p[0])) return false;
    uint32_t p = 0u;
    while (p < tgt.n && is_word(tgt.p[p])) ++p;
    Str base_id = tgt.slice(0u, p);
    if (const_ptr.has(base_id) || ambiguous.has(base_id) || floats.has(base_id)) return false;
    if (types.get(base_id).has_word(str_c("const"))) return false;
    out_src_ty = str_c("__other_ptr__");
    return true;
  }

  // `ptr_ident +/- int_expr`
  int32_t op_pos = -1;
  for (uint32_t k = 0u, dp = 0u, brk = 0u; k < check.n; ++k) {
    char c = check.p[k];
    if (c == '(') ++dp;
    else if (c == ')') --dp;
    else if (c == '[') ++brk;
    else if (c == ']') --brk;
    else if (dp == 0u && brk == 0u && (c == '+' || c == '-') && k > 0u) {
      op_pos = static_cast<int32_t>(k);
      break;
    }
  }
  if (op_pos > 0 && !had_uptr) {
    Str lhs = check.slice(0u, static_cast<uint32_t>(op_pos)).trim();
    Str rhs = check.slice(static_cast<uint32_t>(op_pos) + 1u, check.n).trim();
    if (is_ident_exact(lhs) && !const_ptr.has(lhs) && !ambiguous.has(lhs) && !floats.has(lhs)) {
      Str pty{};
      if (arr_types.has(lhs)) {
        Str at = arr_types.get(lhs);
        if (!at.has_word(str_c("const"))) {
          StrBuf tb{};
          tb.push_str(a, at);
          tb.push_c(a, " *");
          pty = norm_type(a, tb.view());
        }
      } else if (ptr_arr.has(lhs)) {
        Str vt = types.get(lhs);
        if (vt.find_char('*') >= 0 && !vt.has_word(str_c("const")) && vt.find_c("(*)") < 0) {
          pty = norm_type(a, vt);
        }
      }
      if (!pty.empty() && !pty.eq_c("void *") &&
          is_pure_int_expr_r14_post(rhs, types, ptr_arr, ambiguous, floats)) {
        out_src_ty = pty;
        return true;
      }
    }
  }

  return false;
}

// Pass H: Promote `uint64`/`uint64_t` locals with 32-bit-bounded writes & reads to `uint32_t`.
static bool is_u32_var_type_r15_post(Str raw_ty) {
  Str t = strip_qual_prefix_post(raw_ty);
  return t.eq_c("uint32_t") || t.eq_c("uint32") || t.eq_c("unsigned int");
}

static bool is_32bit_int_ret_r15_post(Str raw_ret) {
  Str t = strip_qual_prefix_post(raw_ret);
  return t.eq_c("int") || t.eq_c("signed int") || t.eq_c("unsigned int") ||
         t.eq_c("int32_t") || t.eq_c("uint32_t") || t.eq_c("int32") || t.eq_c("uint32") ||
         t.eq_c("BOOL") || t.eq_c("bool") || t.eq_c("_Bool");
}

static bool is_pure_u32_self_expr_r15_post(
    VolatileArena& a, Str expr, Str v,
    const StrMap& types, const StrSet& ptr_arr,
    const StrSet& ambiguous, const StrSet& floats, bool& oom) {
  if (!is_pure_int_expr_r14_post(expr, types, ptr_arr, ambiguous, floats)) return false;
  AVec<Str> comma_parts{};
  if (!split_top(a, expr.trim(), ',', comma_parts)) { oom = true; return false; }
  if (comma_parts.len != 1u) return false;
  if (!contains_word_post(expr, v)) return true;

  // When expr reads v, reject shifts, div/mod, comparisons, ULL/LL suffixes, and 64-bit vars
  Str e = expr.trim();
  for (uint32_t i = 0u; i < e.n; ++i) {
    char c = e.p[i];
    if (c == '/' || c == '%' || c == '<' || c == '>' || c == '!' || c == '?') return false;
    if (c == '=' && i + 1u < e.n && e.p[i + 1u] == '=') return false;
    if (is_digit(c) && (i == 0u || !is_word(e.p[i - 1u]))) {
      while (i < e.n && is_word(e.p[i])) {
        if (e.p[i] == 'l' || e.p[i] == 'L') return false;
        ++i;
      }
      --i;
      continue;
    }
    if (is_ident_start(c)) {
      uint32_t st = i;
      while (i < e.n && is_word(e.p[i])) ++i;
      Str id = e.slice(st, i);
      if (!id.eq(v) && !id.eq_c("sizeof") && !is_keyword(id) && !is_type_word(id)) {
        Str vt = types.get(id);
        if (is_64bit_int_type_post(vt)) return false;
      }
      --i;
    }
  }
  return true;
}

static bool validate_u32_write_src_r15_post(
    VolatileArena& a, Str raw_rhs, Str v,
    const StrMap& types, const StrSet& ptr_arr,
    const StrSet& ambiguous, const StrSet& floats,
    Str& out_stripped, bool& out_was_u32_cast, bool& oom) {
  out_was_u32_cast = false;
  Str s = raw_rhs.trim();
  if (s.empty()) return false;
  if (s.eq_c("0") || s.eq_c("0u") || s.eq_c("0U") ||
      s.eq_c("0UL") || s.eq_c("0ul") || s.eq_c("0LL") || s.eq_c("0ll") ||
      s.eq_c("0ULL") || s.eq_c("0ull")) {
    out_stripped = str_c("0");
    return true;
  }
  uint64_t lv = 0ULL;
  if (is_nonneg_u32_lit_no_long_r11_post(s, lv)) {
    out_stripped = s;
    return true;
  }
  if (is_ident_exact(s) && !ambiguous.has(s) && !ptr_arr.has(s) && !floats.has(s) &&
      is_u32_var_type_r15_post(types.get(s))) {
    out_stripped = s;
    return true;
  }
  if (s.p[0] == '(') {
    int32_t cp = match_paren(s, 0u);
    if (cp > 1 && static_cast<uint32_t>(cp) + 1u < s.n) {
      Str cty = s.slice(1u, static_cast<uint32_t>(cp)).trim();
      if (cty.eq_c("uint32_t") || cty.eq_c("uint32")) {
        Str rest = s.slice(static_cast<uint32_t>(cp) + 1u, s.n).trim();
        if (rest.empty()) return false;
        if (rest.p[0] == '(') {
          int32_t rcp = match_paren(rest, 0u);
          if (rcp > 1 && static_cast<uint32_t>(rcp) + 1u == rest.n) {
            Str inner = rest.slice(1u, static_cast<uint32_t>(rcp)).trim();
            if (is_pure_u32_self_expr_r15_post(a, inner, v, types, ptr_arr, ambiguous, floats, oom)) {
              out_stripped = inner;
              out_was_u32_cast = true;
              return true;
            }
          }
        } else if (is_single_int_atom_r14_post(rest, types, ptr_arr, ambiguous, floats) &&
                   is_pure_u32_self_expr_r15_post(a, rest, v, types, ptr_arr, ambiguous, floats, oom)) {
          out_stripped = rest;
          out_was_u32_cast = true;
          return true;
        }
      }
    }
  }
  // Round 17 Component 3: `*(uint32_t *)<expr>` unsigned 32-bit load spanning entire RHS (never `*(int32_t *)`)
  if (s.p[0] == '*') {
    Str after_star = s.slice(1u, s.n).trim();
    if (after_star.n >= 10u && after_star.p[0] == '(') {
      int32_t cp = match_paren(after_star, 0u);
      if (cp > 1 && static_cast<uint32_t>(cp) + 1u < after_star.n) {
        Str raw_cty = after_star.slice(1u, static_cast<uint32_t>(cp)).trim();
        Str nct = norm_type(a, raw_cty);
        if (a.oom) { oom = true; return false; }
        if (nct.eq_c("uint32_t *") || nct.eq_c("uint32 *")) {
          Str ptr_e = after_star.slice(static_cast<uint32_t>(cp) + 1u, after_star.n).trim();
          bool full_atom = is_ident_exact(ptr_e) ||
              (ptr_e.n >= 3u && ptr_e.p[0] == '(' &&
               match_paren(ptr_e, 0u) == static_cast<int32_t>(ptr_e.n - 1u) &&
               !ptr_e.slice(1u, ptr_e.n - 1u).trim().empty());
          if (full_atom && !contains_word_post(ptr_e, v)) {
            out_stripped = s;
            out_was_u32_cast = false;
            return true;
          }
        }
      }
    }
  }
  return false;
}

static bool is_u32_cmp_operand_r15_post(
    Str tok, const StrMap& types, const StrSet& ptr_arr,
    const StrSet& ambiguous, const StrSet& floats) {
  Str t = tok.trim();
  if (t.empty()) return false;
  if (t.eq_c("0") || t.eq_c("0ULL") || t.eq_c("0ull")) return true;
  uint64_t lv = 0ULL;
  if (is_nonneg_u32_lit_no_long_r11_post(t, lv)) return true;
  if (is_ident_exact(t) && !ambiguous.has(t) && !ptr_arr.has(t) && !floats.has(t) &&
      is_u32_var_type_r15_post(types.get(t))) {
    return true;
  }
  return false;
}

static bool is_u32_cast_before_r15_post(Str s, uint32_t pos, uint32_t& out_cast_lp) {
  uint32_t bef = pos;
  while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
  if (bef == 0u || s.p[bef - 1u] != ')') return false;
  int32_t lp = find_matching_lparen_r14_post(s, bef - 1u);
  if (lp < 0) return false;
  uint32_t u_lp = static_cast<uint32_t>(lp);
  uint32_t q = u_lp;
  while (q > 0u && is_ws(s.p[q - 1u])) --q;
  if (q >= 6u && bytes_eq(s.p + q - 6u, "sizeof", 6u) && (q == 6u || !is_word(s.p[q - 7u]))) {
    return false;
  }
  if (q > 0u && is_word(s.p[q - 1u])) return false;
  Str cty = s.slice(u_lp + 1u, bef - 1u).trim();
  if (cty.eq_c("uint32_t") || cty.eq_c("uint32")) {
    out_cast_lp = u_lp;
    return true;
  }
  return false;
}

static bool is_i32_cast_before_r15_post(Str s, uint32_t pos) {
  uint32_t bef = pos;
  while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
  if (bef == 0u || s.p[bef - 1u] != ')') return false;
  int32_t lp = find_matching_lparen_r14_post(s, bef - 1u);
  if (lp < 0) return false;
  uint32_t u_lp = static_cast<uint32_t>(lp);
  uint32_t q = u_lp;
  while (q > 0u && is_ws(s.p[q - 1u])) --q;
  if (q >= 6u && bytes_eq(s.p + q - 6u, "sizeof", 6u) && (q == 6u || !is_word(s.p[q - 7u]))) {
    return false;
  }
  if (q > 0u && is_word(s.p[q - 1u])) return false;
  Str cty = s.slice(u_lp + 1u, bef - 1u).trim();
  return cty.eq_c("int32_t") || cty.eq_c("int32");
}

static bool is_postfix_after_cast_r15_post(Str s, uint32_t cast_lp, uint32_t v_end) {
  uint32_t aft = v_end;
  while (aft < s.n && is_ws(s.p[aft])) ++aft;
  if (aft < s.n && (s.p[aft] == '[' || s.p[aft] == '.' ||
                    (s.p[aft] == '-' && aft + 1u < s.n && s.p[aft + 1u] == '>'))) {
    return true;
  }
  uint32_t b_lp = cast_lp;
  while (b_lp > 0u && is_ws(s.p[b_lp - 1u])) --b_lp;
  if (b_lp > 0u && s.p[b_lp - 1u] == '(' && aft < s.n && s.p[aft] == ')') {
    uint32_t a2 = aft + 1u;
    while (a2 < s.n && is_ws(s.p[a2])) ++a2;
    if (a2 < s.n && (s.p[a2] == '[' || s.p[a2] == '.' ||
                     (s.p[a2] == '-' && a2 + 1u < s.n && s.p[a2 + 1u] == '>'))) {
      return true;
    }
  }
  return false;
}

static bool is_allowed_u32_cmp_occ_r15_post(
    Str s, uint32_t pos, uint32_t vlen,
    const StrMap& types, const StrSet& ptr_arr,
    const StrSet& ambiguous, const StrSet& floats) {
  uint32_t bef = pos;
  while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
  uint32_t aft = pos + vlen;
  while (aft < s.n && is_ws(s.p[aft])) ++aft;

  auto is_delim = [](char ch) {
    return ch == '(' || ch == ')' || ch == '&' || ch == '|' ||
           ch == ';' || ch == ',' || ch == '?' || ch == ':';
  };

  // v <cmp> rhs
  uint32_t cmp_len = 0u;
  if (aft + 1u < s.n &&
      ((s.p[aft] == '=' && s.p[aft + 1u] == '=') ||
       (s.p[aft] == '!' && s.p[aft + 1u] == '=') ||
       (s.p[aft] == '<' && s.p[aft + 1u] == '=') ||
       (s.p[aft] == '>' && s.p[aft + 1u] == '='))) {
    cmp_len = 2u;
  } else if (aft < s.n &&
             ((s.p[aft] == '<' && (aft + 1u >= s.n || s.p[aft + 1u] != '<')) ||
              (s.p[aft] == '>' && (aft + 1u >= s.n || s.p[aft + 1u] != '>')))) {
    cmp_len = 1u;
  }
  if (cmp_len > 0u && (bef == 0u || is_delim(s.p[bef - 1u]))) {
    uint32_t rs = aft + cmp_len;
    while (rs < s.n && is_ws(s.p[rs])) ++rs;
    uint32_t re = rs;
    while (re < s.n && is_word(s.p[re])) ++re;
    if (re > rs) {
      uint32_t ra = re;
      while (ra < s.n && is_ws(s.p[ra])) ++ra;
      if (ra >= s.n || is_delim(s.p[ra])) {
        if (is_u32_cmp_operand_r15_post(s.slice(rs, re), types, ptr_arr, ambiguous, floats)) {
          return true;
        }
      }
    }
  }

  // lhs <cmp> v
  uint32_t lcmp_len = 0u;
  if (bef >= 2u &&
      ((s.p[bef - 2u] == '=' && s.p[bef - 1u] == '=') ||
       (s.p[bef - 2u] == '!' && s.p[bef - 1u] == '=') ||
       (s.p[bef - 2u] == '<' && s.p[bef - 1u] == '=') ||
       (s.p[bef - 2u] == '>' && s.p[bef - 1u] == '='))) {
    lcmp_len = 2u;
  } else if (bef >= 1u &&
             ((s.p[bef - 1u] == '<' && (bef < 2u || s.p[bef - 2u] != '<')) ||
              (s.p[bef - 1u] == '>' && (bef < 2u || s.p[bef - 2u] != '>')))) {
    lcmp_len = 1u;
  }
  if (lcmp_len > 0u && (aft >= s.n || is_delim(s.p[aft]))) {
    uint32_t le = bef - lcmp_len;
    while (le > 0u && is_ws(s.p[le - 1u])) --le;
    uint32_t ls = le;
    while (ls > 0u && is_word(s.p[ls - 1u])) --ls;
    if (le > ls) {
      uint32_t lb = ls;
      while (lb > 0u && is_ws(s.p[lb - 1u])) --lb;
      if (lb == 0u || is_delim(s.p[lb - 1u]) || s.p[lb - 1u] == '!') {
        if (is_u32_cmp_operand_r15_post(s.slice(ls, le), types, ptr_arr, ambiguous, floats)) {
          return true;
        }
      }
    }
  }
  return false;
}


static bool is_exact_same_scalar_int_r16_post(Str ty) {
  return ty.eq_c("uint8_t") || ty.eq_c("int8_t") ||
         ty.eq_c("uint16_t") || ty.eq_c("int16_t") ||
         ty.eq_c("uint32_t") || ty.eq_c("int32_t") ||
         ty.eq_c("uint64_t") || ty.eq_c("int64_t") ||
         ty.eq_c("uint64") || ty.eq_c("int");
}

static void strip_redundant_same_scalar_decl_init_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrMap types{};
  StrSet floats{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    Str k = sig.params.items[i].key;
    Str v = sig.params.items[i].val;
    if (is_float_type(v) && !floats.add(a, k)) { ctx.oom = true; return; }
  }
  bool oom = false;
  collect_var_types_r11_post(a, sig, body, types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    if (r.is_decl()) {
      ParsedDecl pd = parse_decl(r.code);
      if (pd.valid && is_float_type(pd.type)) {
        if (!floats.add(a, pd.name)) { ctx.oom = true; return; }
      }
    }
  }

  for (uint32_t di = 0u; di < body.len; ++di) {
    if (ctx.check_oom()) return;
    StyleRec& r = body[di];
    if (r.removed() || r.blank() || r.indent != ctx.body_indent) continue;
    Str base_ty{};
    AVec<MultiDeclItemR15> items{};
    Str cmt{};
    bool has_excl = false;
    if (!parse_multi_decl_r15_post(a, r.code, base_ty, items, cmt, has_excl, oom)) {
      if (oom || ctx.check_oom()) { ctx.oom = true; return; }
      continue;
    }
    if (oom || ctx.check_oom()) { ctx.oom = true; return; }
    if (has_excl) continue;
    Str norm_base = norm_type(a, base_ty);
    if (ctx.check_oom()) return;
    if (!is_exact_same_scalar_int_r16_post(norm_base)) continue;

    bool changed = false;
    for (uint32_t ii = 0u; ii < items.len; ++ii) {
      MultiDeclItemR15& it = items[ii];
      if (it.stars != 0u || it.is_arr || !it.has_init) continue;
      Str init = it.init.trim();
      if (init.n < 4u || init.p[0] != '(') continue;
      int32_t cp = match_paren(init, 0u);
      if (cp <= 1 || static_cast<uint32_t>(cp) + 1u >= init.n) continue;
      Str cty = norm_type(a, init.slice(1u, static_cast<uint32_t>(cp)).trim());
      if (ctx.check_oom()) return;
      if (!cty.eq(norm_base)) continue;
      Str rest = init.slice(static_cast<uint32_t>(cp) + 1u, init.n).trim();
      if (rest.empty()) continue;

      Str repl{nullptr, 0u};
      uint64_t lv_dummy = 0ULL;
      if (rest.p[0] == '(' && match_paren(rest, 0u) == static_cast<int32_t>(rest.n - 1u)) {
        Str inner = rest.slice(1u, rest.n - 1u).trim();
        if (inner.empty()) continue;
        AVec<Str> commas{};
        split_top(a, inner, ',', commas);
        if (ctx.check_oom()) return;
        if (commas.len != 1u) continue;
        if (!is_pure_int_expr_r14_post(inner, types, ptr_arr, ambiguous, floats)) continue;
        repl = inner;
      } else if (is_ident_exact(rest) || parse_nonneg_u64_lit_post(rest, lv_dummy)) {
        if (!is_pure_int_expr_r14_post(rest, types, ptr_arr, ambiguous, floats)) continue;
        repl = rest;
      } else {
        continue;
      }
      it.init = repl;
      changed = true;
    }

    if (changed) {
      StrBuf sb{};
      if (!sb.push_str(a, base_ty) || !sb.push_ch(a, ' ')) { ctx.oom = true; return; }
      for (uint32_t ii = 0u; ii < items.len; ++ii) {
        if (ii > 0u && !sb.push_c(a, ", ")) { ctx.oom = true; return; }
        const MultiDeclItemR15& it = items[ii];
        for (uint32_t s = 0u; s < it.stars; ++s) {
          if (!sb.push_ch(a, '*')) { ctx.oom = true; return; }
        }
        if (!sb.push_str(a, it.name)) { ctx.oom = true; return; }
        if (it.is_arr && !sb.push_str(a, it.arr_suffix)) { ctx.oom = true; return; }
        if (it.has_init) {
          if (!sb.push_c(a, " = ") || !sb.push_str(a, it.init)) { ctx.oom = true; return; }
        }
      }
      if (!sb.push_ch(a, ';')) { ctx.oom = true; return; }
      if (!cmt.empty()) {
        if (!sb.push_ch(a, ' ') || !sb.push_str(a, cmt)) { ctx.oom = true; return; }
      }
      if (ctx.check_oom()) return;
      r.code = sb.view();
    }
  }

  // Round 17 Component 4: Same-scalar assignment `v = (T)expr;`
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    if (ctx.check_oom()) return;
    StyleRec& r = body[bi];
    if (r.removed() || r.blank() || r.is_decl()) continue;
    AssignPair ap = c_parse_assign(r.code.trim());
    if (!ap.valid || !is_ident_exact(ap.lhs)) continue;
    Str v = ap.lhs;
    if (ambiguous.has(v) || ptr_arr.has(v) || floats.has(v)) continue;
    Str raw_vt = types.get(v);
    if (raw_vt.empty()) continue;
    Str norm_vt = norm_type(a, raw_vt);
    if (ctx.check_oom()) return;
    if (!is_exact_same_scalar_int_r16_post(norm_vt)) continue;

    Str rhs = ap.rhs.trim();
    if (rhs.n < 4u || rhs.p[0] != '(') continue;
    int32_t cp = match_paren(rhs, 0u);
    if (cp <= 1 || static_cast<uint32_t>(cp) + 1u >= rhs.n) continue;
    Str cty = norm_type(a, rhs.slice(1u, static_cast<uint32_t>(cp)).trim());
    if (ctx.check_oom()) return;
    if (!cty.eq(norm_vt)) continue;
    Str rest = rhs.slice(static_cast<uint32_t>(cp) + 1u, rhs.n).trim();
    if (rest.empty()) continue;

    Str repl{nullptr, 0u};
    uint64_t lv_dummy = 0ULL;
    if (rest.p[0] == '(' && match_paren(rest, 0u) == static_cast<int32_t>(rest.n - 1u)) {
      Str inner = rest.slice(1u, rest.n - 1u).trim();
      if (inner.empty()) continue;
      AVec<Str> commas{};
      split_top(a, inner, ',', commas);
      if (ctx.check_oom()) return;
      if (commas.len != 1u) continue;
      if (!is_pure_int_expr_r14_post(inner, types, ptr_arr, ambiguous, floats)) continue;
      repl = inner;
    } else if (is_ident_exact(rest) || parse_nonneg_u64_lit_post(rest, lv_dummy)) {
      if (!is_pure_int_expr_r14_post(rest, types, ptr_arr, ambiguous, floats)) continue;
      repl = rest;
    } else {
      continue;
    }

    StrBuf sb{};
    if (!sb.push_str(a, v) || !sb.push_c(a, " = ") || !sb.push_str(a, repl) || !sb.push_ch(a, ';')) {
      ctx.oom = true; return;
    }
    if (ctx.check_oom()) return;
    r.code = sb.view();
  }
}

static void promote_u64_to_u32_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  bool ret_is_32bit = is_32bit_int_ret_r15_post(sig.ret);

  StrSet params{};
  StrMap types{};
  StrMap arr_types{};
  StrSet floats{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};

  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    Str k = sig.params.items[i].key;
    Str v = sig.params.items[i].val;
    if (!params.add(a, k)) { ctx.oom = true; return; }
    if (is_float_type(v) && !floats.add(a, k)) { ctx.oom = true; return; }
  }

  bool oom = false;
  collect_var_types_r11_post(a, sig, body, types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    if (r.is_decl()) {
      ParsedDecl pd = parse_decl(r.code);
      if (pd.valid && is_float_type(pd.type)) {
        if (!floats.add(a, pd.name)) { ctx.oom = true; return; }
      }
    }
    Str arr_t{nullptr, 0u}, arr_n{nullptr, 0u};
    Str decl_code = r.code.trim();
    if (decl_code.starts_with_c("_Alignas(")) {
      int32_t ac = match_paren(decl_code, 8u);
      if (ac > 8 && static_cast<uint32_t>(ac) + 1u < decl_code.n) {
        decl_code = decl_code.slice(static_cast<uint32_t>(ac) + 1u, decl_code.n).trim();
      }
    }
    if (match_array_decl_line(decl_code, arr_t, arr_n)) {
      if (!arr_types.set(a, arr_n, norm_type(a, arr_t))) { ctx.oom = true; return; }
    }
  }

  StrSet static_volatile{};
  StrSet addr_taken{};
  collect_addr_taken_and_sv_r14_post(a, body, static_volatile, addr_taken, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  struct PassHCandR16 {
    uint32_t decl_idx;
    bool is_multi;
    Str v;
    bool has_init;
    Str init;
  };
  AVec<PassHCandR16> ph_cands{};
  for (uint32_t di = 0u; di < body.len; ++di) {
    const StyleRec& dr = body[di];
    if (dr.removed() || dr.blank() || !dr.is_decl() || dr.indent != ctx.body_indent) continue;
    Str dcode = dr.code.trim();
    if (dcode.has_word(str_c("static")) || dcode.has_word(str_c("volatile")) ||
        dcode.has_word(str_c("const")) || dcode.has_word(str_c("_Alignas")) ||
        dcode.starts_with_c("_Alignas(")) {
      continue;
    }
    bool has_top_comma = false;
    for (uint32_t k = 0u, dp = 0u; k < dcode.n; ++k) {
      if (dcode.p[k] == '(' || dcode.p[k] == '[') ++dp;
      else if (dcode.p[k] == ')' || dcode.p[k] == ']') --dp;
      else if (dp == 0u && dcode.p[k] == ',') { has_top_comma = true; break; }
    }
    if (!has_top_comma) {
      ParsedDecl pd = parse_decl(dcode);
      if (!pd.valid || pd.is_array || !is_ident_exact(pd.name)) continue;
      Str v = pd.name;
      if (!is_u64_exact_type_r11_post(pd.type)) continue;
      if (params.has(v) || static_volatile.has(v) || const_ptr.has(v) || ambiguous.has(v) ||
          addr_taken.has(v) || arr_types.has(v) || floats.has(v) ||
          v.starts_with_c("global_") || v.starts_with_c("g_") ||
          v.starts_with_c("sp") || v.starts_with_c("__")) {
        continue;
      }
      PassHCandR16 c{di, false, v, pd.has_init, pd.init};
      if (!ph_cands.push(a, c)) { ctx.oom = true; return; }
    } else {
      Str base_ty{};
      AVec<MultiDeclItemR15> items{};
      Str cmt{};
      bool has_excl = false;
      if (!parse_multi_decl_r15_post(a, dr.code, base_ty, items, cmt, has_excl, oom)) {
        if (oom || ctx.check_oom()) { ctx.oom = true; return; }
        continue;
      }
      if (has_excl || !is_u64_exact_type_r11_post(base_ty)) continue;
      for (uint32_t ii = 0u; ii < items.len; ++ii) {
        const MultiDeclItemR15& it = items[ii];
        if (it.stars > 0u || it.is_arr || !is_ident_exact(it.name)) continue;
        Str v = it.name;
        if (params.has(v) || static_volatile.has(v) || const_ptr.has(v) || ambiguous.has(v) ||
            addr_taken.has(v) || arr_types.has(v) || floats.has(v) ||
            v.starts_with_c("global_") || v.starts_with_c("g_") ||
            v.starts_with_c("sp") || v.starts_with_c("__")) {
          continue;
        }
        bool sibling_ref = false;
        uint64_t dummy_lit_ph = 0ULL;
        bool it_non_lit = it.has_init && !parse_nonneg_u64_lit_post(it.init.trim(), dummy_lit_ph);
        for (uint32_t oj = 0u; oj < items.len; ++oj) {
          if (oj == ii) continue;
          if (it.has_init && contains_word_post(it.init, items[oj].name)) { sibling_ref = true; break; }
          if (contains_word_post(items[oj].raw_part, v)) { sibling_ref = true; break; }
          if (it_non_lit && oj > ii && items[oj].has_init &&
              (items[oj].init.find_char('(') >= 0 || items[oj].init.find_c("++") >= 0 || items[oj].init.find_c("--") >= 0)) {
            sibling_ref = true; break;
          }
        }
        if (sibling_ref) continue;
        PassHCandR16 c{di, true, v, it.has_init, it.init};
        if (!ph_cands.push(a, c)) { ctx.oom = true; return; }
      }
    }
  }

  for (uint32_t ci = 0u; ci < ph_cands.len; ++ci) {
    if (ctx.check_oom()) return;
    uint32_t di = ph_cands[ci].decl_idx;
    bool is_multi_cand = ph_cands[ci].is_multi;
    Str v = ph_cands[ci].v;
    bool cand_has_init = ph_cands[ci].has_init;
    Str cand_init = ph_cands[ci].init;

    bool ok = true;
    uint32_t evidence_cnt = 0u;
    Str decl_init_stripped{};
    if (cand_has_init) {
      bool was_u32_c = false;
      if (!validate_u32_write_src_r15_post(a, cand_init, v, types, ptr_arr, ambiguous, floats,
                                           decl_init_stripped, was_u32_c, oom)) {
        if (oom) { ctx.oom = true; return; }
        ok = false;
      } else {
        if (oom) { ctx.oom = true; return; }
        if (was_u32_c) ++evidence_cnt;
      }
    }
    if (!ok) continue;

    for (uint32_t bi = 0u; bi < body.len && ok; ++bi) {
      if (bi == di) continue;
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank() || !contains_word_post(r.code, v)) continue;

      Str s = r.code;
      Str tr = s.trim();
      uint32_t assign_lhs_end = 0u;
      bool is_v_assign = false;
      bool is_32_store_line = false;
      bool is_ret_v_line = false;

      if (!r.is_decl()) {
        AssignPair ap = c_parse_assign(tr);
        if (ap.valid && ap.lhs.eq(v)) {
          Str new_rhs{};
          bool was_u32_c = false;
          if (!validate_u32_write_src_r15_post(a, ap.rhs, v, types, ptr_arr, ambiguous, floats,
                                               new_rhs, was_u32_c, oom)) {
            if (oom) { ctx.oom = true; return; }
            ok = false;
            break;
          }
          if (oom) { ctx.oom = true; return; }
          if (was_u32_c) ++evidence_cnt;
          is_v_assign = true;
          int32_t eq_pos = s.find_char('=');
          if (eq_pos >= 0) assign_lhs_end = static_cast<uint32_t>(eq_pos) + 1u;
        } else if (ap.valid && ap.rhs.trim().eq(v)) {
          // Check `*(uint32_t *)p = v;` or `*(int32_t *)p = v;`
          Str lhs_t = ap.lhs.trim();
          if (lhs_t.starts_with_c("*")) {
            Str inner_l = lhs_t.slice(1u, lhs_t.n).trim();
            if (inner_l.starts_with_c("(")) {
              int32_t cp_l = match_paren(inner_l, 0u);
              if (cp_l > 1) {
                Str cty_l = inner_l.slice(1u, static_cast<uint32_t>(cp_l)).trim();
                Str nct = norm_type(a, cty_l);
                if ((nct.eq_c("uint32_t *") || nct.eq_c("uint32 *") ||
                     nct.eq_c("int32_t *") || nct.eq_c("int32 *")) &&
                    !contains_word_post(inner_l.slice(static_cast<uint32_t>(cp_l) + 1u, inner_l.n), v)) {
                  is_32_store_line = true;
                }
              }
            }
          }
        } else if (ret_is_32bit && starts_with_kw(tr, "return") && tr.ends_with_c(";")) {
          Str r_expr = strip_parens_r11_post(tr.slice(6u, tr.n - 1u).trim());
          if (r_expr.eq(v)) is_ret_v_line = true;
        }
        if (!is_v_assign && !is_32_store_line && !is_ret_v_line) {
          if (ap.valid && is_ident_exact(ap.lhs) && !ap.lhs.eq(v) &&
              strip_parens_r11_post(ap.rhs).eq(v) &&
              !ambiguous.has(ap.lhs) && !ptr_arr.has(ap.lhs) && !floats.has(ap.lhs) &&
              is_strict_32bit_int_type_r17_post(types.get(ap.lhs))) {
            is_32_store_line = true;
          } else {
            Str as_lhs{}, as_rhs{};
            if (parse_add_sub_assign_r17_post(tr, as_lhs, as_rhs) && !as_lhs.eq(v) &&
                strip_parens_r11_post(as_rhs).eq(v) &&
                !ambiguous.has(as_lhs) && !ptr_arr.has(as_lhs) && !floats.has(as_lhs) &&
                is_strict_32bit_int_type_r17_post(types.get(as_lhs))) {
              is_32_store_line = true;
            }
          }
        }
      }

      if (is_32_store_line || is_ret_v_line) continue;

      // Scan all occurrences of `v` in `s` (skipping LHS of `v = rhs;`)
      for (uint32_t pos = is_v_assign ? assign_lhs_end : 0u; pos + v.n <= s.n && ok; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch;
          ++pos;
          while (pos < s.n && s.p[pos] != q) {
            if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos;
            ++pos;
          }
          continue;
        }
        if (s.p[pos] != v.p[0] || !bytes_eq(s.p + pos, v.p, v.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + v.n == s.n || !is_word(s.p[pos + v.n]));
        if (!lb || !rb) continue;

        uint32_t bef = pos;
        while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
        uint32_t aft = pos + v.n;
        while (aft < s.n && is_ws(s.p[aft])) ++aft;

        if (bef >= 2u && ((s.p[bef - 2u] == '+' && s.p[bef - 1u] == '+') ||
                          (s.p[bef - 2u] == '-' && s.p[bef - 1u] == '-'))) {
          ok = false; break;
        }
        if (bef > 0u && s.p[bef - 1u] == '&' && (bef < 2u || s.p[bef - 2u] != '&')) {
          ok = false; break;
        }
        if (aft < s.n) {
          char ac = s.p[aft];
          if (ac == '[' || ac == '(' || ac == '.' ||
              (ac == '-' && aft + 1u < s.n && s.p[aft + 1u] == '>') ||
              (aft + 1u < s.n && ((ac == '+' && s.p[aft + 1u] == '+') || (ac == '-' && s.p[aft + 1u] == '-')))) {
            ok = false; break;
          }
          if (ac == '=' && (aft + 1u >= s.n || s.p[aft + 1u] != '=')) { ok = false; break; }
          if (aft + 1u < s.n && s.p[aft + 1u] == '=' &&
              (ac == '+' || ac == '-' || ac == '*' || ac == '/' || ac == '%' ||
               ac == '&' || ac == '|' || ac == '^')) {
            ok = false; break;
          }
          if (aft + 2u < s.n && s.p[aft + 2u] == '=' &&
              ((ac == '<' && s.p[aft + 1u] == '<') || (ac == '>' && s.p[aft + 1u] == '>'))) {
            ok = false; break;
          }
        }

        uint32_t cast_lp = 0u;
        if (is_u32_cast_before_r15_post(s, pos, cast_lp)) {
          if (!is_in_variadic_call_arg_r14_post(s, cast_lp) &&
              !is_postfix_after_cast_r15_post(s, cast_lp, pos + v.n)) {
            ++evidence_cnt;
          }
          continue;
        }
        if (is_i32_cast_before_r15_post(s, pos)) {
          continue;
        }
        // Reject switch(v)
        if (bef > 0u && s.p[bef - 1u] == '(' && aft < s.n && s.p[aft] == ')') {
          uint32_t kw_end = bef - 1u;
          while (kw_end > 0u && is_ws(s.p[kw_end - 1u])) --kw_end;
          uint32_t kw_st = kw_end;
          while (kw_st > 0u && is_word(s.p[kw_st - 1u])) --kw_st;
          Str kw = s.slice(kw_st, kw_end);
          if (kw.eq_c("switch")) { ok = false; break; }
        }
        uint32_t zs = 0u, ze = 0u;
        if (is_null_check_occ_r14_post(s, pos, v.n, zs, ze)) {
          continue;
        }
        if (is_allowed_u32_cmp_occ_r15_post(s, pos, v.n, types, ptr_arr, ambiguous, floats)) {
          continue;
        }
        ok = false;
      }
    }

    if (!ok || evidence_cnt < 2u) continue;

    // Rewrite decl (single or multi-decl split)
    uint32_t skip_decl_bi = di;
    {
      StrBuf dsb{};
      dsb.push_c(a, "uint32_t ");
      dsb.push_str(a, v);
      if (cand_has_init) {
        dsb.push_c(a, " = ");
        dsb.push_str(a, decl_init_stripped);
      }
      dsb.push_ch(a, ';');
      if (ctx.check_oom()) return;
      Str new_decl_code = dsb.view();

      if (!is_multi_cand) {
        body[di].code = new_decl_code;
      } else {
        Str cur_base{};
        AVec<MultiDeclItemR15> cur_items{};
        Str cur_cmt{};
        bool cur_excl = false;
        bool parsed_cur = parse_multi_decl_r15_post(a, body[di].code, cur_base, cur_items, cur_cmt, cur_excl, oom);
        if (oom || ctx.check_oom()) { ctx.oom = true; return; }
        int32_t hit_ii = -1;
        if (parsed_cur) {
          for (uint32_t ii = 0u; ii < cur_items.len; ++ii) {
            if (cur_items[ii].name.eq(v)) { hit_ii = static_cast<int32_t>(ii); break; }
          }
        }
        if (!parsed_cur || hit_ii < 0) continue;
        if (cur_items.len <= 1u) {
          body[di].code = new_decl_code;
        } else {
          Str rem = build_multi_decl_without_r15(a, cur_base, cur_items, static_cast<uint32_t>(hit_ii), oom);
          if (oom || ctx.check_oom()) { ctx.oom = true; return; }
          body[di].code = rem;
          StyleRec ins_rec{};
          ins_rec.src_idx = -1;
          ins_rec.indent = ctx.body_indent;
          ins_rec.code = new_decl_code;
          ins_rec.cmt = Str{nullptr, 0u};
          ins_rec.lit_start = 0u;
          ins_rec.lit_count = 0u;
          ins_rec.kind = HEX_STYLE_KIND_DECL;
          ins_rec.flags = 4u | 8u;
          ins_rec.rec_id = ctx.next_rec_id++;
          if (!body.push(a, ins_rec)) { ctx.oom = true; return; }
          uint32_t ins_pos = di + 1u;
          for (uint32_t k = body.len - 1u; k > ins_pos; --k) body[k] = body[k - 1u];
          body[ins_pos] = ins_rec;
          skip_decl_bi = ins_pos;
          for (uint32_t k = ci + 1u; k < ph_cands.len; ++k) {
            if (ph_cands[k].decl_idx > di) ph_cands[k].decl_idx += 1u;
          }
        }
      }
      if (!types.set(a, v, str_c("uint32_t"))) { ctx.oom = true; return; }
    }

    // Rewrite uses and assignments
    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      if (bi == skip_decl_bi || bi == di) continue;
      StyleRec& r = body[bi];
      if (r.removed() || r.blank() || !contains_word_post(r.code, v)) continue;

      if (!r.is_decl()) {
        AssignPair ap = c_parse_assign(r.code.trim());
        if (ap.valid && ap.lhs.eq(v)) {
          Str new_rhs{};
          bool was_u32_c = false;
          if (validate_u32_write_src_r15_post(a, ap.rhs, v, types, ptr_arr, ambiguous, floats,
                                              new_rhs, was_u32_c, oom)) {
            if (oom) { ctx.oom = true; return; }
            if (!new_rhs.eq(ap.rhs.trim())) {
              StrBuf asb{};
              asb.push_str(a, v);
              asb.push_c(a, " = ");
              asb.push_str(a, new_rhs);
              asb.push_ch(a, ';');
              if (ctx.check_oom()) return;
              r.code = asb.view();
            }
          }
        }
      }

      Str s = r.code;
      StrBuf sb{};
      bool any_rep = false;
      uint32_t copied = 0u;
      for (uint32_t pos = 0u; pos + v.n <= s.n; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch;
          ++pos;
          while (pos < s.n && s.p[pos] != q) {
            if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos;
            ++pos;
          }
          continue;
        }
        if (s.p[pos] != v.p[0] || !bytes_eq(s.p + pos, v.p, v.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + v.n == s.n || !is_word(s.p[pos + v.n]));
        if (!lb || !rb) continue;

        uint32_t cast_lp = 0u;
        if (is_u32_cast_before_r15_post(s, pos, cast_lp) &&
            !is_in_variadic_call_arg_r14_post(s, cast_lp) &&
            !is_postfix_after_cast_r15_post(s, cast_lp, pos + v.n) &&
            cast_lp >= copied) {
          sb.push_str(a, s.slice(copied, cast_lp));
          sb.push_str(a, v);
          copied = pos + v.n;
          pos = copied - 1u;
          any_rep = true;
          continue;
        }
        uint32_t zs = 0u, ze = 0u;
        if (is_null_check_occ_r14_post(s, pos, v.n, zs, ze) && zs < ze) {
          if (ze <= pos && zs >= copied) {
            sb.push_str(a, s.slice(copied, zs));
            sb.push_ch(a, '0');
            copied = ze;
            any_rep = true;
          } else if (zs >= pos + v.n && zs >= copied) {
            sb.push_str(a, s.slice(copied, zs));
            sb.push_ch(a, '0');
            copied = ze;
            pos = copied - 1u;
            any_rep = true;
          }
        }
      }
      if (any_rep) {
        sb.push_str(a, s.slice(copied, s.n));
        if (ctx.check_oom()) return;
        r.code = sb.view();
      }
    }
  }
}


static bool is_masked_str_lit_r16_post(const StyleCtx& ctx, const StyleRec& rec, Str tok) {
  if (tok.n < 11u || !tok.starts_with_c("__hexlit") || !tok.ends_with_c("__")) return false;
  uint32_t idx = 0u;
  for (uint32_t i = 8u; i + 2u < tok.n; ++i) {
    if (!is_digit(tok.p[i])) return false;
    if (idx > 1000000u) return false;
    idx = idx * 10u + static_cast<uint32_t>(tok.p[i] - '0');
  }
  if (idx >= rec.lit_count || idx >= ctx.lits_pool.len) return false;
  if (rec.lit_start > ctx.lits_pool.len - idx) return false;
  uint32_t pool_i = rec.lit_start + idx;
  Str lit = ctx.lits_pool[pool_i];
  return lit.n >= 2u && lit.p[0] == '"';
}

static bool validate_const_char_src_r16_post(
    const StyleCtx& ctx, const StyleRec& rec, VolatileArena& a, Str raw_src,
    const StrMap& types, const StrSet& ambiguous, const StrSet& floats,
    Str& out_stripped) {
  Str src = raw_src.trim();
  if (src.empty()) return false;
  if (src.eq_c("0") || src.eq_c("0ULL") || src.eq_c("0ull") || src.eq_c("NULL")) {
    out_stripped = str_c("0");
    return true;
  }
  if (src.n >= 12u && src.p[0] == '(') {
    int32_t cp_i = match_paren(src, 0u);
    if (cp_i > 1 && static_cast<uint32_t>(cp_i) + 1u < src.n) {
      if (src.slice(1u, static_cast<uint32_t>(cp_i)).trim().eq_c("uintptr_t")) {
        src = src.slice(static_cast<uint32_t>(cp_i) + 1u, src.n).trim();
      }
    }
  }
  Str check = strip_parens_r11_post(src);
  if (check.empty()) return false;
  if (is_masked_str_lit_r16_post(ctx, rec, check)) {
    out_stripped = check;
    return true;
  }
  if (is_ident_exact(check) && !ambiguous.has(check) && !floats.has(check)) {
    Str vt = norm_type(a, types.get(check));
    if (vt.eq_c("char *") || vt.eq_c("const char *")) {
      out_stripped = check;
      return true;
    }
  }
  return false;
}

// Pass A: Promote `uint64` locals used purely as pointers to `T *` or `void *`.
static void promote_u64_ptr_locals_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrSet params{};
  StrMap types{};
  StrMap arr_types{};
  StrSet floats{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};

  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    Str k = sig.params.items[i].key;
    Str v = sig.params.items[i].val;
    if (!params.add(a, k)) { ctx.oom = true; return; }
    if (is_float_type(v) && !floats.add(a, k)) { ctx.oom = true; return; }
  }

  bool oom = false;
  collect_var_types_r11_post(a, sig, body, types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    if (r.is_decl()) {
      ParsedDecl pd = parse_decl(r.code);
      if (pd.valid && is_float_type(pd.type)) {
        if (!floats.add(a, pd.name)) { ctx.oom = true; return; }
      }
    }
    Str arr_t{nullptr, 0u}, arr_n{nullptr, 0u};
    Str decl_code = r.code.trim();
    if (decl_code.starts_with_c("_Alignas(")) {
      int32_t ac = match_paren(decl_code, 8u);
      if (ac > 8 && static_cast<uint32_t>(ac) + 1u < decl_code.n) {
        decl_code = decl_code.slice(static_cast<uint32_t>(ac) + 1u, decl_code.n).trim();
      }
    }
    if (match_array_decl_line(decl_code, arr_t, arr_n)) {
      if (!arr_types.set(a, arr_n, norm_type(a, arr_t))) { ctx.oom = true; return; }
    }
  }

  StrSet static_volatile{};
  StrSet addr_taken{};
  collect_addr_taken_and_sv_r14_post(a, body, static_volatile, addr_taken, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  struct PassACandR15 {
    uint32_t decl_idx;
    bool is_multi;
    Str v;
    bool has_init;
    Str init;
  };
  AVec<PassACandR15> pa_cands{};
  for (uint32_t di = 0u; di < body.len; ++di) {
    const StyleRec& dr = body[di];
    if (dr.removed() || dr.blank() || !dr.is_decl() || dr.indent != ctx.body_indent) continue;
    Str dcode = dr.code.trim();
    if (dcode.has_word(str_c("static")) || dcode.has_word(str_c("volatile")) ||
        dcode.has_word(str_c("const")) || dcode.has_word(str_c("_Alignas")) ||
        dcode.starts_with_c("_Alignas(")) {
      continue;
    }
    bool has_top_comma = false;
    for (uint32_t k = 0u, dp = 0u; k < dcode.n; ++k) {
      if (dcode.p[k] == '(' || dcode.p[k] == '[') ++dp;
      else if (dcode.p[k] == ')' || dcode.p[k] == ']') --dp;
      else if (dp == 0u && dcode.p[k] == ',') { has_top_comma = true; break; }
    }
    if (!has_top_comma) {
      ParsedDecl pd = parse_decl(dcode);
      if (!pd.valid || pd.is_array || !is_ident_exact(pd.name)) continue;
      Str v = pd.name;
      if (!is_u64_exact_type_r11_post(pd.type)) continue;
      if (params.has(v) || static_volatile.has(v) || const_ptr.has(v) || ambiguous.has(v) ||
          addr_taken.has(v) || arr_types.has(v) || floats.has(v) ||
          v.starts_with_c("global_") || v.starts_with_c("g_") ||
          v.starts_with_c("sp") || v.starts_with_c("__")) {
        continue;
      }
      PassACandR15 c{di, false, v, pd.has_init, pd.init};
      if (!pa_cands.push(a, c)) { ctx.oom = true; return; }
    } else {
      Str base_ty{};
      AVec<MultiDeclItemR15> items{};
      Str cmt{};
      bool has_excl = false;
      if (!parse_multi_decl_r15_post(a, dr.code, base_ty, items, cmt, has_excl, oom)) {
        if (oom) { ctx.oom = true; return; }
        continue;
      }
      if (has_excl || !is_u64_exact_type_r11_post(base_ty)) continue;
      for (uint32_t ii = 0u; ii < items.len; ++ii) {
        const MultiDeclItemR15& it = items[ii];
        if (it.stars > 0u || it.is_arr || !is_ident_exact(it.name)) continue;
        Str v = it.name;
        if (params.has(v) || static_volatile.has(v) || const_ptr.has(v) || ambiguous.has(v) ||
            addr_taken.has(v) || arr_types.has(v) || floats.has(v) ||
            v.starts_with_c("global_") || v.starts_with_c("g_") ||
            v.starts_with_c("sp") || v.starts_with_c("__")) {
          continue;
        }
        bool sibling_ref = false;
        for (uint32_t oj = 0u; oj < items.len; ++oj) {
          if (oj == ii) continue;
          if (it.has_init && contains_word_post(it.init, items[oj].name)) { sibling_ref = true; break; }
          if (contains_word_post(items[oj].raw_part, v)) { sibling_ref = true; break; }
        }
        if (sibling_ref) continue;
        PassACandR15 c{di, true, v, it.has_init, it.init};
        if (!pa_cands.push(a, c)) { ctx.oom = true; return; }
      }
    }
  }

  for (uint32_t ci = 0u; ci < pa_cands.len; ++ci) {
    uint32_t di = pa_cands[ci].decl_idx;
    bool is_multi_cand = pa_cands[ci].is_multi;
    Str v = pa_cands[ci].v;
    bool cand_has_init = pa_cands[ci].has_init;
    Str cand_init = pa_cands[ci].init;

    bool ok = true;
    uint32_t evidence_cnt = 0u;
    bool has_void_cast = false;
    Str single_t_ptr{};
    bool has_nonvoid_cast = false;
    bool all_nonvoid_same = true;
    AVec<Str> write_src_tys{};

    Str decl_init_stripped{};
    if (cand_has_init) {
      Str src_ty{};
      bool was_uptr_vc = false;
      if (!validate_ptr_src_r14_post(a, cand_init, types, arr_types, ptr_arr, const_ptr, ambiguous, floats,
                                     decl_init_stripped, src_ty, was_uptr_vc)) {
        ok = false;
      } else {
        if (!write_src_tys.push(a, src_ty)) { ctx.oom = true; return; }
        if (was_uptr_vc) ++evidence_cnt;
      }
    }

    for (uint32_t bi = 0u; bi < body.len && ok; ++bi) {
      if (bi == di) continue;
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank() || !contains_word_post(r.code, v)) continue;

      Str s = r.code;
      // Check if this line is `v = src;`
      uint32_t assign_lhs_end = 0u;
      bool is_v_assign = false;
      if (!r.is_decl()) {
        AssignPair ap = c_parse_assign(s.trim());
        if (ap.valid && ap.lhs.eq(v)) {
          Str new_src{}, src_ty{};
          bool was_uptr_vc = false;
          if (!validate_ptr_src_r14_post(a, ap.rhs, types, arr_types, ptr_arr, const_ptr, ambiguous, floats,
                                         new_src, src_ty, was_uptr_vc)) {
            ok = false;
            break;
          }
          if (!write_src_tys.push(a, src_ty)) { ctx.oom = true; return; }
          if (was_uptr_vc) ++evidence_cnt;
          is_v_assign = true;
          int32_t eq_pos = s.find_char('=');
          if (eq_pos >= 0) assign_lhs_end = static_cast<uint32_t>(eq_pos) + 1u;
        }
      }

      // Scan all occurrences of `v` in `s` (skipping LHS of `v = src;`)
      for (uint32_t pos = is_v_assign ? assign_lhs_end : 0u; pos + v.n <= s.n && ok; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch;
          ++pos;
          while (pos < s.n && s.p[pos] != q) {
            if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos;
            ++pos;
          }
          continue;
        }
        if (s.p[pos] != v.p[0] || !bytes_eq(s.p + pos, v.p, v.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + v.n == s.n || !is_word(s.p[pos + v.n]));
        if (!lb || !rb) continue;

        uint32_t aft = pos + v.n;
        while (aft < s.n && is_ws(s.p[aft])) ++aft;
        if (aft < s.n) {
          char ac = s.p[aft];
          if (ac == '[' || ac == '(' || ac == '.' || ac == '+' || ac == '-') { ok = false; break; }
          if (ac == '=' && (aft + 1u >= s.n || s.p[aft + 1u] != '=')) { ok = false; break; }
          if (aft + 1u < s.n && s.p[aft + 1u] == '=' &&
              (ac == '+' || ac == '-' || ac == '*' || ac == '/' || ac == '%' ||
               ac == '&' || ac == '|' || ac == '^')) {
            ok = false; break;
          }
          if (aft + 2u < s.n && s.p[aft + 2u] == '=' &&
              ((ac == '<' && s.p[aft + 1u] == '<') || (ac == '>' && s.p[aft + 1u] == '>'))) {
            ok = false; break;
          }
        }

        uint32_t cast_lp = 0u;
        Str cast_ty{};
        bool is_void_c = false, is_const_c = false, is_fp_c = false;
        if (parse_ptr_cast_before_r14_post(a, s, pos, cast_lp, cast_ty, is_void_c, is_const_c, is_fp_c)) {
          if (is_void_c && is_in_variadic_call_arg_r14_post(s, cast_lp)) {
            if (!cast_ty.eq_c("void *")) {
              ok = false;
              break;
            }
          }
          ++evidence_cnt;
          if (is_void_c) {
            has_void_cast = true;
          } else {
            has_nonvoid_cast = true;
            if (is_const_c || is_fp_c) {
              all_nonvoid_same = false;
            } else if (single_t_ptr.empty()) {
              single_t_ptr = cast_ty;
            } else if (!single_t_ptr.eq(cast_ty)) {
              all_nonvoid_same = false;
            }
          }
          continue;
        }

        uint32_t zs = 0u, ze = 0u;
        if (is_null_check_occ_r14_post(s, pos, v.n, zs, ze)) {
          continue;
        }

        ok = false;
      }
    }

    bool ok_main = ok && (evidence_cnt >= 2u || (has_void_cast && !has_nonvoid_cast && evidence_cnt >= 1u));
    if (!ok_main) {
      // Component 3b: Try `const char *` promotion
      bool ok_cc = true;
      uint32_t cc_cnt = 0u;
      Str cc_init_stripped{};
      if (cand_has_init) {
        if (!validate_const_char_src_r16_post(ctx, body[di], a, cand_init, types, ambiguous, floats, cc_init_stripped)) {
          ok_cc = false;
        }
      }
      for (uint32_t bi = 0u; bi < body.len && ok_cc; ++bi) {
        if (bi == di) continue;
        const StyleRec& r = body[bi];
        if (r.removed() || r.blank() || !contains_word_post(r.code, v)) continue;
        Str s = r.code;
        uint32_t assign_lhs_end = 0u;
        bool is_v_assign = false;
        if (!r.is_decl()) {
          AssignPair ap = c_parse_assign(s.trim());
          if (ap.valid && ap.lhs.eq(v)) {
            Str tmp_s{};
            if (!validate_const_char_src_r16_post(ctx, r, a, ap.rhs, types, ambiguous, floats, tmp_s)) {
              ok_cc = false;
              break;
            }
            is_v_assign = true;
            int32_t eq_pos = s.find_char('=');
            if (eq_pos >= 0) assign_lhs_end = static_cast<uint32_t>(eq_pos) + 1u;
          }
        }
        for (uint32_t pos = is_v_assign ? assign_lhs_end : 0u; pos + v.n <= s.n && ok_cc; ++pos) {
          char ch = s.p[pos];
          if (ch == '"' || ch == '\'') {
            char q = ch; ++pos;
            while (pos < s.n && s.p[pos] != q) { if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos; ++pos; }
            continue;
          }
          if (s.p[pos] != v.p[0] || !bytes_eq(s.p + pos, v.p, v.n)) continue;
          if ((pos > 0u && is_word(s.p[pos - 1u])) || (pos + v.n < s.n && is_word(s.p[pos + v.n]))) continue;
          uint32_t aft = pos + v.n;
          while (aft < s.n && is_ws(s.p[aft])) ++aft;
          if (aft < s.n) {
            char ac = s.p[aft];
            if (ac == '[' || ac == '(' || ac == '.' || ac == '+' || ac == '-') { ok_cc = false; break; }
            if (ac == '=' && (aft + 1u >= s.n || s.p[aft + 1u] != '=')) { ok_cc = false; break; }
            if (aft + 1u < s.n && s.p[aft + 1u] == '=' &&
                (ac == '+' || ac == '-' || ac == '*' || ac == '/' || ac == '%' || ac == '&' || ac == '|' || ac == '^')) {
              ok_cc = false; break;
            }
            if (aft + 2u < s.n && s.p[aft + 2u] == '=' &&
                ((ac == '<' && s.p[aft + 1u] == '<') || (ac == '>' && s.p[aft + 1u] == '>'))) {
              ok_cc = false; break;
            }
          }
          uint32_t cast_lp = 0u;
          Str cast_ty{};
          bool is_void_c = false, is_const_c = false, is_fp_c = false;
          if (parse_ptr_cast_before_r14_post(a, s, pos, cast_lp, cast_ty, is_void_c, is_const_c, is_fp_c)) {
            if (is_fp_c) { ok_cc = false; break; }
            if (cast_ty.eq_c("const char *")) {
              ++cc_cnt;
              continue;
            }
            if (is_void_c && is_const_c) {
              // Valid read, keep `(const void *)v` intact
              continue;
            }
            ok_cc = false;
            break;
          }
          uint32_t zs = 0u, ze = 0u;
          if (is_null_check_occ_r14_post(s, pos, v.n, zs, ze)) continue;
          ok_cc = false;
        }
      }
      if (!ok_cc || cc_cnt < 1u) continue;

      // Promote to `const char *v`
      uint32_t promoted_decl_bi = di;
      {
        StrBuf dsb{};
        dsb.push_c(a, "const char *");
        dsb.push_str(a, v);
        if (cand_has_init) {
          dsb.push_c(a, " = ");
          dsb.push_str(a, cc_init_stripped);
        }
        dsb.push_ch(a, ';');
        if (ctx.check_oom()) return;
        Str new_decl_code = dsb.view();
        if (!is_multi_cand) {
          body[di].code = new_decl_code;
        } else {
          Str cur_base{};
          AVec<MultiDeclItemR15> cur_items{};
          Str cur_cmt{};
          bool cur_excl = false;
          int32_t match_ii = -1;
          if (parse_multi_decl_r15_post(a, body[di].code, cur_base, cur_items, cur_cmt, cur_excl, oom)) {
            for (uint32_t ii = 0u; ii < cur_items.len; ++ii) {
              if (cur_items[ii].name.eq(v)) { match_ii = static_cast<int32_t>(ii); break; }
            }
          }
          if (oom || ctx.check_oom()) { ctx.oom = true; return; }
          if (match_ii < 0) continue;
          if (cur_items.len <= 1u) {
            body[di].code = new_decl_code;
          } else {
            Str rem_code = build_multi_decl_without_r15(a, cur_base, cur_items, static_cast<uint32_t>(match_ii), oom);
            if (oom || ctx.check_oom()) { ctx.oom = true; return; }
            body[di].code = rem_code;
            StyleRec ins_rec{};
            ins_rec.src_idx = -1;
            ins_rec.indent = ctx.body_indent;
            ins_rec.code = new_decl_code;
            ins_rec.cmt = Str{nullptr, 0u};
            ins_rec.lit_start = body[di].lit_start;
            ins_rec.lit_count = body[di].lit_count;
            ins_rec.kind = HEX_STYLE_KIND_DECL;
            ins_rec.flags = 4u | 8u;
            ins_rec.rec_id = ctx.next_rec_id++;
            uint32_t ins_at = di + 1u;
            if (!body.push(a, ins_rec)) { ctx.oom = true; return; }
            for (uint32_t k = body.len - 1u; k > ins_at; --k) body[k] = body[k - 1u];
            body[ins_at] = ins_rec;
            promoted_decl_bi = ins_at;
            for (uint32_t k = ci + 1u; k < pa_cands.len; ++k) {
              if (pa_cands[k].decl_idx > di) ++pa_cands[k].decl_idx;
            }
          }
        }
        if (!types.set(a, v, str_c("const char *")) || !ptr_arr.add(a, v) || !const_ptr.add(a, v)) {
          ctx.oom = true; return;
        }
      }
      for (uint32_t bi = 0u; bi < body.len; ++bi) {
        if (bi == di || bi == promoted_decl_bi) continue;
        StyleRec& r = body[bi];
        if (r.removed() || r.blank() || !contains_word_post(r.code, v)) continue;
        if (!r.is_decl()) {
          AssignPair ap = c_parse_assign(r.code.trim());
          if (ap.valid && ap.lhs.eq(v)) {
            Str new_src{};
            if (validate_const_char_src_r16_post(ctx, r, a, ap.rhs, types, ambiguous, floats, new_src) &&
                !new_src.eq(ap.rhs.trim())) {
              StrBuf asb{};
              asb.push_str(a, v); asb.push_c(a, " = "); asb.push_str(a, new_src); asb.push_ch(a, ';');
              if (ctx.check_oom()) return;
              r.code = asb.view();
            }
          }
        }
        Str s = r.code;
        StrBuf sb{};
        bool any_rep = false;
        uint32_t copied = 0u;
        for (uint32_t pos = 0u; pos + v.n <= s.n; ++pos) {
          char ch = s.p[pos];
          if (ch == '"' || ch == '\'') {
            char q = ch; ++pos;
            while (pos < s.n && s.p[pos] != q) { if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos; ++pos; }
            continue;
          }
          if (s.p[pos] != v.p[0] || !bytes_eq(s.p + pos, v.p, v.n)) continue;
          if ((pos > 0u && is_word(s.p[pos - 1u])) || (pos + v.n < s.n && is_word(s.p[pos + v.n]))) continue;
          uint32_t cast_lp = 0u;
          Str cast_ty{};
          bool is_void_c = false, is_const_c = false, is_fp_c = false;
          if (parse_ptr_cast_before_r14_post(a, s, pos, cast_lp, cast_ty, is_void_c, is_const_c, is_fp_c) &&
              cast_ty.eq_c("const char *") &&
              cast_lp >= copied) {
            sb.push_str(a, s.slice(copied, cast_lp));
            sb.push_str(a, v);
            copied = pos + v.n;
            pos = copied - 1u;
            any_rep = true;
            continue;
          }
          uint32_t zs = 0u, ze = 0u;
          if (is_null_check_occ_r14_post(s, pos, v.n, zs, ze) && zs < ze) {
            if (ze <= pos && zs >= copied) {
              sb.push_str(a, s.slice(copied, zs));
              sb.push_ch(a, '0');
              copied = ze;
              any_rep = true;
            } else if (zs >= pos + v.n && zs >= copied) {
              sb.push_str(a, s.slice(copied, zs));
              sb.push_ch(a, '0');
              copied = ze;
              pos = copied - 1u;
              any_rep = true;
            }
          }
        }
        if (any_rep) {
          sb.push_str(a, s.slice(copied, s.n));
          if (ctx.check_oom()) return;
          r.code = sb.view();
        }
      }
      continue;
    }

    bool use_t_ptr = has_nonvoid_cast && all_nonvoid_same && !single_t_ptr.empty();
    if (use_t_ptr) {
      for (uint32_t wi = 0u; wi < write_src_tys.len; ++wi) {
        Str wt = write_src_tys[wi];
        if (!wt.eq_c("__null__") && !wt.eq_c("void *") && !wt.eq(single_t_ptr)) {
          use_t_ptr = false;
          break;
        }
      }
    }
    Str target_ty = use_t_ptr ? single_t_ptr : str_c("void *");

    // Rewrite decl (split out if multi-decl)
    uint32_t promoted_decl_bi = di;
    {
      StrBuf dsb{};
      dsb.push_str(a, target_ty);
      dsb.push_str(a, v);
      if (cand_has_init) {
        dsb.push_c(a, " = ");
        dsb.push_str(a, decl_init_stripped);
      }
      dsb.push_ch(a, ';');
      if (ctx.check_oom()) return;
      Str new_decl_code = dsb.view();
      if (!is_multi_cand) {
        body[di].code = new_decl_code;
      } else {
        Str cur_base{};
        AVec<MultiDeclItemR15> cur_items{};
        Str cur_cmt{};
        bool cur_excl = false;
        int32_t match_ii = -1;
        if (parse_multi_decl_r15_post(a, body[di].code, cur_base, cur_items, cur_cmt, cur_excl, oom)) {
          for (uint32_t ii = 0u; ii < cur_items.len; ++ii) {
            if (cur_items[ii].name.eq(v)) { match_ii = static_cast<int32_t>(ii); break; }
          }
        }
        if (oom) { ctx.oom = true; return; }
        if (match_ii < 0) continue;
        if (cur_items.len <= 1u) {
          body[di].code = new_decl_code;
        } else {
          Str rem_code = build_multi_decl_without_r15(a, cur_base, cur_items, static_cast<uint32_t>(match_ii), oom);
          if (oom || ctx.check_oom()) { ctx.oom = true; return; }
          body[di].code = rem_code;
          StyleRec ins_rec{};
          ins_rec.src_idx = -1;
          ins_rec.indent = ctx.body_indent;
          ins_rec.code = new_decl_code;
          ins_rec.cmt = Str{nullptr, 0u};
          ins_rec.lit_start = 0u;
          ins_rec.lit_count = 0u;
          ins_rec.kind = HEX_STYLE_KIND_DECL;
          ins_rec.flags = 4u | 8u;
          ins_rec.rec_id = ctx.next_rec_id++;
          uint32_t ins_at = di + 1u;
          if (ins_at > body.len) ins_at = body.len;
          if (!body.push(a, ins_rec)) { ctx.oom = true; return; }
          for (uint32_t k = body.len - 1u; k > ins_at; --k) body[k] = body[k - 1u];
          body[ins_at] = ins_rec;
          promoted_decl_bi = ins_at;
          for (uint32_t k = ci + 1u; k < pa_cands.len; ++k) {
            if (pa_cands[k].decl_idx > di) ++pa_cands[k].decl_idx;
          }
        }
      }
      if (!types.set(a, v, target_ty) || !ptr_arr.add(a, v)) { ctx.oom = true; return; }
    }

    // Rewrite uses and reassignments
    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      if (bi == di || bi == promoted_decl_bi) continue;
      StyleRec& r = body[bi];
      if (r.removed() || r.blank() || !contains_word_post(r.code, v)) continue;

      if (!r.is_decl()) {
        AssignPair ap = c_parse_assign(r.code.trim());
        if (ap.valid && ap.lhs.eq(v)) {
          Str new_src{}, src_ty{};
          bool was_uptr_vc = false;
          if (validate_ptr_src_r14_post(a, ap.rhs, types, arr_types, ptr_arr, const_ptr, ambiguous, floats,
                                         new_src, src_ty, was_uptr_vc)) {
            if (!new_src.eq(ap.rhs.trim())) {
              StrBuf asb{};
              asb.push_str(a, v);
              asb.push_c(a, " = ");
              asb.push_str(a, new_src);
              asb.push_ch(a, ';');
              if (ctx.check_oom()) return;
              r.code = asb.view();
            }
          }
        }
      }

      Str s = r.code;
      StrBuf sb{};
      bool any_rep = false;
      uint32_t copied = 0u;
      for (uint32_t pos = 0u; pos + v.n <= s.n; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch;
          ++pos;
          while (pos < s.n && s.p[pos] != q) {
            if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos;
            ++pos;
          }
          continue;
        }
        if (s.p[pos] != v.p[0] || !bytes_eq(s.p + pos, v.p, v.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + v.n == s.n || !is_word(s.p[pos + v.n]));
        if (!lb || !rb) continue;

        uint32_t cast_lp = 0u;
        Str cast_ty{};
        bool is_void_c = false, is_const_c = false, is_fp_c = false;
        if (parse_ptr_cast_before_r14_post(a, s, pos, cast_lp, cast_ty, is_void_c, is_const_c, is_fp_c)) {
          bool in_var_c = is_in_variadic_call_arg_r14_post(s, cast_lp);
          bool strip_cast = false;
          if (is_void_c && (!in_var_c || (!use_t_ptr && cast_ty.eq_c("void *")))) {
            strip_cast = true;
          } else if (use_t_ptr && !is_const_c && !is_fp_c && cast_ty.eq(single_t_ptr)) {
            strip_cast = true;
          }
          if (strip_cast) {
            uint32_t rep_start = cast_lp;
            uint32_t rep_end = pos + v.n;
            // Check for `((T *)v)[idx]` -> `v[idx]`
            uint32_t b_lp = cast_lp;
            while (b_lp > 0u && is_ws(s.p[b_lp - 1u])) --b_lp;
            uint32_t a_v = rep_end;
            while (a_v < s.n && is_ws(s.p[a_v])) ++a_v;
            if (b_lp > 0u && s.p[b_lp - 1u] == '(' && a_v < s.n && s.p[a_v] == ')') {
              uint32_t b_outer = b_lp - 1u;
              while (b_outer > 0u && is_ws(s.p[b_outer - 1u])) --b_outer;
              uint32_t a_outer = a_v + 1u;
              while (a_outer < s.n && is_ws(s.p[a_outer])) ++a_outer;
              if ((b_outer == 0u || !is_word(s.p[b_outer - 1u])) &&
                  a_outer < s.n && s.p[a_outer] == '[') {
                rep_start = b_lp - 1u;
                rep_end = a_v + 1u;
              }
            }
            if (rep_start >= copied) {
              sb.push_str(a, s.slice(copied, rep_start));
              sb.push_str(a, v);
              copied = rep_end;
              pos = copied - 1u;
              any_rep = true;
              continue;
            }
          }
        }

        uint32_t zs = 0u, ze = 0u;
        if (is_null_check_occ_r14_post(s, pos, v.n, zs, ze) && zs < ze) {
          if (ze <= pos && zs >= copied) {
            // `0ULL == v`
            sb.push_str(a, s.slice(copied, zs));
            sb.push_ch(a, '0');
            copied = ze;
            any_rep = true;
          } else if (zs >= pos + v.n) {
            // `v == 0ULL`
            sb.push_str(a, s.slice(copied, zs));
            sb.push_ch(a, '0');
            copied = ze;
            pos = copied - 1u;
            any_rep = true;
          }
        }
      }
      if (any_rep) {
        sb.push_str(a, s.slice(copied, s.n));
        if (ctx.check_oom()) return;
        r.code = sb.view();
      }
    }
  }
}

static void push_u32_r14_post(VolatileArena& a, StrBuf& sb, uint32_t n) {
  char buf[16];
  uint32_t len = 0u;
  if (n == 0u) {
    sb.push_ch(a, '0');
    return;
  }
  while (n > 0u && len < 16u) {
    buf[len++] = static_cast<char>('0' + (n % 10u));
    n /= 10u;
  }
  while (len > 0u) sb.push_ch(a, buf[--len]);
}

// Pass B: Alias repeated `(T *)x` casts on stable locals/params to `<x>_p<N>`.

static uint32_t ptr_elem_size_r16_post(Str norm_ptr_ty) {
  if (norm_ptr_ty.eq_c("uint8_t *") || norm_ptr_ty.eq_c("int8_t *") ||
      norm_ptr_ty.eq_c("char *") || norm_ptr_ty.eq_c("unsigned char *") ||
      norm_ptr_ty.eq_c("signed char *")) return 1u;
  if (norm_ptr_ty.eq_c("uint16_t *") || norm_ptr_ty.eq_c("int16_t *")) return 2u;
  if (norm_ptr_ty.eq_c("uint32_t *") || norm_ptr_ty.eq_c("int32_t *") ||
      norm_ptr_ty.eq_c("uint32 *") || norm_ptr_ty.eq_c("int32 *") ||
      norm_ptr_ty.eq_c("float *")) return 4u;
  if (norm_ptr_ty.eq_c("uint64 *") || norm_ptr_ty.eq_c("uint64_t *") ||
      norm_ptr_ty.eq_c("int64_t *") || norm_ptr_ty.eq_c("int64 *") ||
      norm_ptr_ty.eq_c("double *")) return 8u;
  if (norm_ptr_ty.eq_c("uint128 *")) return 16u;
  return 0u;
}

static bool is_byte_stride_type_r16_post(Str norm_ty) {
  if (is_64bit_int_type_post(norm_ty)) return true;
  return ptr_elem_size_r16_post(norm_ty) == 1u;
}

static bool is_simple_idx_expr_r16_post(Str k) {
  k = k.trim();
  if (k.empty()) return false;
  uint64_t dummy = 0ULL;
  if (is_ident_exact(k) || parse_nonneg_u64_lit_post(k, dummy)) return true;
  if (k.p[0] == '(' && match_paren(k, 0u) == static_cast<int32_t>(k.n - 1u)) {
    if (k.slice(1u, k.n - 1u).trim().empty()) return false;
    for (uint32_t i = 1u, dp = 0u; i + 1u < k.n; ++i) {
      char c = k.p[i];
      if (c == '(' || c == '[') ++dp;
      else if ((c == ')' || c == ']') && dp > 0u) --dp;
      else if (dp == 0u && (c == ',' || c == ';' || c == '=')) return false;
    }
    return true;
  }
  return false;
}

static bool parse_scaled_off_r16_post(
    VolatileArena& a, Str off, uint32_t elem_sz, Str& out_idx) {
  off = off.trim();
  if (off.empty() || elem_sz == 0u) return false;
  if (elem_sz == 1u) {
    if (!is_simple_idx_expr_r16_post(off)) return false;
    out_idx = off;
    return true;
  }
  uint64_t cval = 0ULL;
  if (parse_nonneg_u64_lit_post(off, cval)) {
    if (cval % elem_sz != 0ULL) return false;
    uint64_t q = cval / elem_sz;
    if (q > 0xFFFFFFFFULL) return false;
    StrBuf sb{};
    push_u32_r14_post(a, sb, static_cast<uint32_t>(q));
    if (a.oom) return false;
    out_idx = sb.view();
    return !out_idx.empty();
  }
  int32_t mul_pos = -1;
  for (uint32_t i = 0u, dp = 0u, brk = 0u; i < off.n; ++i) {
    char c = off.p[i];
    if (c == '"' || c == '\'') return false;
    if (c == '(') ++dp;
    else if (c == ')' && dp > 0u) --dp;
    else if (c == '[') ++brk;
    else if (c == ']' && brk > 0u) --brk;
    else if (dp == 0u && brk == 0u) {
      if (c == '*') {
        if (mul_pos >= 0) return false;
        mul_pos = static_cast<int32_t>(i);
      } else if (c == '+' || c == '-' || c == '/' || c == '%' || c == ',' ||
                 c == '?' || c == ':' || c == '=' || c == '&' || c == '|' ||
                 c == '^' || c == '<' || c == '>' || c == ';') {
        return false;
      }
    }
  }
  if (mul_pos <= 0 || static_cast<uint32_t>(mul_pos) + 1u >= off.n) return false;
  Str lhs = off.slice(0u, static_cast<uint32_t>(mul_pos)).trim();
  Str rhs = off.slice(static_cast<uint32_t>(mul_pos) + 1u, off.n).trim();
  uint64_t lv = 0ULL, rv = 0ULL;
  if (parse_nonneg_u64_lit_post(rhs, rv) && rv == static_cast<uint64_t>(elem_sz) &&
      is_simple_idx_expr_r16_post(lhs)) {
    out_idx = (lhs.p[0] == '(' && match_paren(lhs, 0u) == static_cast<int32_t>(lhs.n - 1u))
                  ? lhs.slice(1u, lhs.n - 1u).trim()
                  : lhs;
    return !out_idx.empty();
  }
  if (parse_nonneg_u64_lit_post(lhs, lv) && lv == static_cast<uint64_t>(elem_sz) &&
      is_simple_idx_expr_r16_post(rhs)) {
    out_idx = (rhs.p[0] == '(' && match_paren(rhs, 0u) == static_cast<int32_t>(rhs.n - 1u))
                  ? rhs.slice(1u, rhs.n - 1u).trim()
                  : rhs;
    return !out_idx.empty();
  }
  return false;
}

struct PassBOccR16 {
  bool valid;
  uint32_t kind; // 0: direct (T *)x, 1: *((T *)x + k) or *(T *)(x + off) -> alias[idx]
  Str cast_ty;
  uint32_t rep_start;
  uint32_t rep_end;
  Str idx_expr;
};

static PassBOccR16 match_pass_b_occ_r16_post(
    VolatileArena& a, Str s, uint32_t pos, Str x, Str x_norm_ty, bool x_is_byte_stride) {
  PassBOccR16 res{false, 0u, {}, 0u, 0u, {}};
  uint32_t aft = pos + x.n;
  while (aft < s.n && is_ws(s.p[aft])) ++aft;

  // Case 1: `(T *)x` directly before `pos`
  uint32_t cast_lp = 0u;
  Str cast_ty{};
  bool is_void_c = false, is_const_c = false, is_fp_c = false;
  if (parse_ptr_cast_before_r14_post(a, s, pos, cast_lp, cast_ty, is_void_c, is_const_c, is_fp_c)) {
    bool is_cchar_r20 = is_const_c && cast_ty.eq_c("const char *") &&
                        !x_norm_ty.eq_c("char *") && !x_norm_ty.eq_c("const char *");
    if (is_void_c || (is_const_c && !is_cchar_r20) || is_fp_c || cast_ty.eq(x_norm_ty)) return res;
    uint32_t b_lp = cast_lp;
    while (b_lp > 0u && is_ws(s.p[b_lp - 1u])) --b_lp;
    bool is_deref = (b_lp > 0u && s.p[b_lp - 1u] == '*');

    if (is_cchar_r20 && is_deref) return res;
    // Subcase 1b: `*((T *)x + k)`
    if (!is_cchar_r20 && !is_deref && b_lp > 0u && s.p[b_lp - 1u] == '(' &&
        aft < s.n && s.p[aft] == '+' && (aft + 1u >= s.n || s.p[aft + 1u] != '+')) {
      uint32_t outer_lp = b_lp - 1u;
      uint32_t b_outer = outer_lp;
      while (b_outer > 0u && is_ws(s.p[b_outer - 1u])) --b_outer;
      if (b_outer > 0u && s.p[b_outer - 1u] == '*' && ptr_elem_size_r16_post(cast_ty) > 0u) {
        uint32_t star_pos = b_outer - 1u;
        int32_t outer_rp = match_paren(s, outer_lp);
        if (outer_rp > static_cast<int32_t>(aft) &&
            !is_in_sizeof_r14_post(s, star_pos) &&
            !is_in_variadic_call_arg_r14_post(s, star_pos)) {
          Str k_expr = s.slice(aft + 1u, static_cast<uint32_t>(outer_rp)).trim();
          if (is_simple_idx_expr_r16_post(k_expr)) {
            res.valid = true;
            res.kind = 1u;
            res.cast_ty = cast_ty;
            res.rep_start = star_pos;
            res.rep_end = static_cast<uint32_t>(outer_rp) + 1u;
            res.idx_expr = (k_expr.p[0] == '(' && match_paren(k_expr, 0u) == static_cast<int32_t>(k_expr.n - 1u))
                               ? k_expr.slice(1u, k_expr.n - 1u).trim()
                               : k_expr;
            return res;
          }
        }
      }
    }

    // Subcase 1a: standard `(T *)x`, `*(T *)x`, `((T *)x)[i]`
    if (aft < s.n) {
      char ac = s.p[aft];
      if ((!is_deref && (ac == '+' || ac == '-')) ||
          ac == '[' || ac == '(' || ac == '.' ||
          (ac == '-' && aft + 1u < s.n && s.p[aft + 1u] == '>') ||
          (aft + 1u < s.n && ((ac == '+' && s.p[aft + 1u] == '+') || (ac == '-' && s.p[aft + 1u] == '-')))) {
        return res;
      }
    }
    // Subcase 1c: `((T *)x)[k]` -> `alias[k]` (strip enclosing parens around `(T *)x`)
    if (!is_cchar_r20 && !is_deref && b_lp > 0u && s.p[b_lp - 1u] == '(' && aft < s.n && s.p[aft] == ')' &&
        ptr_elem_size_r16_post(cast_ty) > 0u) {
      uint32_t outer_lp = b_lp - 1u;
      uint32_t b_outer = outer_lp;
      while (b_outer > 0u && is_ws(s.p[b_outer - 1u])) --b_outer;
      bool bad_before_outer = b_outer > 0u &&
          (is_word(s.p[b_outer - 1u]) || s.p[b_outer - 1u] == '.' ||
           (b_outer >= 2u && s.p[b_outer - 2u] == '-' && s.p[b_outer - 1u] == '>'));
      uint32_t a_rp = aft + 1u;
      while (a_rp < s.n && is_ws(s.p[a_rp])) ++a_rp;
      if (!bad_before_outer && a_rp < s.n && s.p[a_rp] == '[' &&
          !is_in_sizeof_r14_post(s, outer_lp) &&
          !is_in_variadic_call_arg_r14_post(s, outer_lp)) {
        res.valid = true;
        res.kind = 0u;
        res.cast_ty = cast_ty;
        res.rep_start = outer_lp;
        res.rep_end = aft + 1u;
        return res;
      }
    }
    if (is_in_sizeof_r14_post(s, cast_lp) || is_in_variadic_call_arg_r14_post(s, cast_lp)) return res;
    if (b_lp > 0u && s.p[b_lp - 1u] == '&' && (b_lp < 2u || s.p[b_lp - 2u] != '&')) return res;
    res.valid = true;
    res.kind = 0u;
    res.cast_ty = cast_ty;
    res.rep_start = cast_lp;
    res.rep_end = pos + x.n;
    return res;
  }

  // Case 2: `*(T *)(x + off)` strictly when `x` has 1-byte stride
  if (x_is_byte_stride && aft < s.n && s.p[aft] == '+' && (aft + 1u >= s.n || s.p[aft + 1u] != '+')) {
    uint32_t bef = pos;
    while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
    if (bef > 0u && s.p[bef - 1u] == '(') {
      uint32_t expr_lp = bef - 1u;
      if (parse_ptr_cast_before_r14_post(a, s, expr_lp, cast_lp, cast_ty, is_void_c, is_const_c, is_fp_c)) {
        if (is_void_c || is_const_c || is_fp_c || cast_ty.eq(x_norm_ty)) return res;
        uint32_t elem_sz = ptr_elem_size_r16_post(cast_ty);
        if (elem_sz == 0u) return res;
        uint32_t b_lp = cast_lp;
        while (b_lp > 0u && is_ws(s.p[b_lp - 1u])) --b_lp;
        if (b_lp == 0u || s.p[b_lp - 1u] != '*') return res;
        uint32_t star_pos = b_lp - 1u;
        int32_t expr_rp = match_paren(s, expr_lp);
        if (expr_rp <= static_cast<int32_t>(aft)) return res;
        if (is_in_sizeof_r14_post(s, star_pos) || is_in_variadic_call_arg_r14_post(s, star_pos)) return res;
        Str off_str = s.slice(aft + 1u, static_cast<uint32_t>(expr_rp)).trim();
        Str idx_expr{};
        if (parse_scaled_off_r16_post(a, off_str, elem_sz, idx_expr)) {
          res.valid = true;
          res.kind = 1u;
          res.cast_ty = cast_ty;
          res.rep_start = star_pos;
          res.rep_end = static_cast<uint32_t>(expr_rp) + 1u;
          res.idx_expr = idx_expr;
          return res;
        }
      }
    }
  }
  return res;
}

static void alias_multi_ptr_cast_locals_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrSet params{};
  StrMap types{};
  StrMap arr_types{};
  StrSet floats{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  StrSet all_idents{};

  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    Str k = sig.params.items[i].key;
    Str v = sig.params.items[i].val;
    if (!params.add(a, k) || !all_idents.add(a, k)) { ctx.oom = true; return; }
    if (is_float_type(v) && !floats.add(a, k)) { ctx.oom = true; return; }
  }

  bool oom = false;
  collect_var_types_r11_post(a, sig, body, types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  bool has_goto_or_label = false;
  uint32_t last_top_decl_bi = 0u;
  bool has_top_decl = false;
  bool past_top_decls = false;
  StrSet local_decl_names{};
  StrMap local_decl_bi{};
  StrSet local_decl_has_init{};
  StrSet multi_decl_names{};
  StrSet for_init_names{};

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    Str rc = r.code.trim();
    if (is_label_code(rc) || starts_with_kw(rc, "goto")) has_goto_or_label = true;

    if (!past_top_decls && r.is_decl() && r.indent == ctx.body_indent) {
      last_top_decl_bi = bi;
      has_top_decl = true;
    } else if (!r.is_decl()) {
      past_top_decls = true;
    }

    if (r.is_decl()) {
      bool has_top_comma = false;
      for (uint32_t k = 0u, dp = 0u; k < rc.n; ++k) {
        if (rc.p[k] == '(' || rc.p[k] == '[') ++dp;
        else if (rc.p[k] == ')' || rc.p[k] == ']') --dp;
        else if (dp == 0u && rc.p[k] == ',') { has_top_comma = true; break; }
      }
      if (has_top_comma) {
        Str mbase{};
        AVec<MultiDeclItemR15> mitems{};
        Str mcmt{};
        bool mexcl = false;
        if (parse_multi_decl_r15_post(a, r.code, mbase, mitems, mcmt, mexcl, oom)) {
          for (uint32_t ii = 0u; ii < mitems.len; ++ii) {
            Str mname = mitems[ii].name;
            if (!local_decl_names.add(a, mname)) { ctx.oom = true; return; }
            if (is_float_type(mbase) && !floats.add(a, mname)) { ctx.oom = true; return; }
            if (r.indent == ctx.body_indent && !mexcl && !mitems[ii].is_arr) {
              if (mitems[ii].has_init && !local_decl_has_init.add(a, mname)) { ctx.oom = true; return; }
            } else {
              if (!multi_decl_names.add(a, mname)) { ctx.oom = true; return; }
            }
          }
        } else {
          if (oom) { ctx.oom = true; return; }
          ParsedDecl pd = parse_decl(rc);
          if (pd.valid && !pd.name.empty()) {
            if (!local_decl_names.add(a, pd.name) || !multi_decl_names.add(a, pd.name)) { ctx.oom = true; return; }
          }
        }
      } else {
        ParsedDecl pd = parse_decl(rc);
        if (pd.valid && !pd.name.empty()) {
          if (!local_decl_names.add(a, pd.name)) { ctx.oom = true; return; }
          if (is_float_type(pd.type) && !floats.add(a, pd.name)) { ctx.oom = true; return; }
          if (r.indent == ctx.body_indent && pd.has_init) {
            if (!local_decl_has_init.add(a, pd.name)) { ctx.oom = true; return; }
          }
        }
      }
    }

    if (starts_with_kw(rc, "for")) {
      int32_t lp = rc.find_char('(');
      if (lp >= 0) {
        int32_t rp = find_matching_rparen_r14_post(rc, static_cast<uint32_t>(lp));
        if (rp > lp) {
          Str hdr = rc.slice(static_cast<uint32_t>(lp) + 1u, static_cast<uint32_t>(rp));
          int32_t sc = hdr.find_char(';');
          if (sc > 0) {
            Str init_part = hdr.slice(0u, static_cast<uint32_t>(sc)).trim();
            AssignPair fap = c_parse_assign(init_part);
            if (fap.valid && is_ident_exact(fap.lhs)) {
              if (!for_init_names.add(a, fap.lhs)) { ctx.oom = true; return; }
            }
          }
        }
      }
    }

    Str arr_t{nullptr, 0u}, arr_n{nullptr, 0u};
    Str decl_code = rc;
    if (decl_code.starts_with_c("_Alignas(")) {
      int32_t ac = match_paren(decl_code, 8u);
      if (ac > 8 && static_cast<uint32_t>(ac) + 1u < decl_code.n) {
        decl_code = decl_code.slice(static_cast<uint32_t>(ac) + 1u, decl_code.n).trim();
      }
    }
    if (match_array_decl_line(decl_code, arr_t, arr_n)) {
      if (!arr_types.set(a, arr_n, norm_type(a, arr_t))) { ctx.oom = true; return; }
    }

    for (uint32_t i = 0u; i < rc.n; ++i) {
      if (is_word(rc.p[i]) && !is_digit(rc.p[i])) {
        uint32_t st = i;
        while (i < rc.n && is_word(rc.p[i])) ++i;
        if (!all_idents.add(a, rc.slice(st, i))) { ctx.oom = true; return; }
        --i;
      }
    }
  }

  StrSet static_volatile{};
  StrSet addr_taken{};
  collect_addr_taken_and_sv_r14_post(a, body, static_volatile, addr_taken, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  // Build candidate list from params, arr_types, and types
  AVec<Str> cands{};
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    if (!cands.push(a, sig.params.items[i].key)) { ctx.oom = true; return; }
  }
  for (uint32_t i = 0u; i < types.items.len; ++i) {
    Str k = types.items[i].key;
    if (!params.has(k) && !cands.push(a, k)) { ctx.oom = true; return; }
  }
  for (uint32_t i = 0u; i < arr_types.items.len; ++i) {
    Str k = arr_types.items[i].key;
    if (!params.has(k) && !types.has(k) && !cands.push(a, k)) { ctx.oom = true; return; }
  }

  for (uint32_t ci = 0u; ci < cands.len; ++ci) {
    if (ctx.check_oom()) return;
    Str x = cands[ci];
    if (!is_ident_exact(x)) continue;
    if (static_volatile.has(x) || ambiguous.has(x) ||
        const_ptr.has(x) || floats.has(x) || multi_decl_names.has(x) || for_init_names.has(x) ||
        x.starts_with_c("global_") || x.starts_with_c("g_")) {
      continue;
    }

    bool is_param = params.has(x) && !local_decl_names.has(x);
    bool is_arr = arr_types.has(x);
    if (!is_arr && addr_taken.has(x)) continue;
    Str x_norm_ty{};
    if (is_arr) {
      Str at = arr_types.get(x);
      if (at.has_word(str_c("const"))) continue;
      StrBuf tb{};
      tb.push_str(a, at);
      tb.push_c(a, " *");
      x_norm_ty = norm_type(a, tb.view());
    } else {
      Str vt = types.get(x);
      if (vt.empty() || is_float_type(vt) || vt.has_word(str_c("const")) ||
          vt.find_c("(*)") >= 0 || vt.find_c("(* ") >= 0) {
        continue;
      }
      if (vt.find_char('*') >= 0) {
        x_norm_ty = norm_type(a, vt);
      } else if (is_64bit_int_type_post(vt)) {
        x_norm_ty = norm_type(a, vt);
      } else {
        continue;
      }
    }

    // Round 17 Component 1: Direct same-type `((T *)x)[k]` -> `x[k]` when x already has exact non-const non-void type `T *`
    if (ptr_elem_size_r16_post(x_norm_ty) > 0u) {
      for (uint32_t bi = 0u; bi < body.len; ++bi) {
        StyleRec& r = body[bi];
        if (r.removed() || r.blank() || r.is_decl() || !contains_word_post(r.code, x)) continue;
        Str s = r.code;
        StrBuf sb{};
        bool any_rep = false;
        uint32_t copied = 0u;
        for (uint32_t pos = 0u; pos + x.n <= s.n; ++pos) {
          char ch = s.p[pos];
          if (ch == '"' || ch == '\'') {
            char q = ch; ++pos;
            while (pos < s.n && s.p[pos] != q) { if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos; ++pos; }
            continue;
          }
          if (s.p[pos] != x.p[0] || !bytes_eq(s.p + pos, x.p, x.n)) continue;
          if ((pos > 0u && is_word(s.p[pos - 1u])) || (pos + x.n < s.n && is_word(s.p[pos + x.n]))) continue;
          uint32_t cast_lp = 0u;
          Str cast_ty{};
          bool is_void_c = false, is_const_c = false, is_fp_c = false;
          if (!parse_ptr_cast_before_r14_post(a, s, pos, cast_lp, cast_ty, is_void_c, is_const_c, is_fp_c)) continue;
          if (ctx.check_oom()) return;
          if (is_void_c || is_const_c || is_fp_c || !cast_ty.eq(x_norm_ty)) continue;
          uint32_t b_lp = cast_lp;
          while (b_lp > 0u && is_ws(s.p[b_lp - 1u])) --b_lp;
          uint32_t aft = pos + x.n;
          while (aft < s.n && is_ws(s.p[aft])) ++aft;
          if (b_lp == 0u || s.p[b_lp - 1u] != '(' || aft >= s.n || s.p[aft] != ')') continue;
          uint32_t outer_lp = b_lp - 1u;
          uint32_t b_outer = outer_lp;
          while (b_outer > 0u && is_ws(s.p[b_outer - 1u])) --b_outer;
          if (b_outer > 0u && (is_word(s.p[b_outer - 1u]) || s.p[b_outer - 1u] == '.' ||
                               (b_outer >= 2u && s.p[b_outer - 2u] == '-' && s.p[b_outer - 1u] == '>'))) {
            continue;
          }
          uint32_t a_rp = aft + 1u;
          while (a_rp < s.n && is_ws(s.p[a_rp])) ++a_rp;
          if (a_rp >= s.n || s.p[a_rp] != '[') continue;
          if (is_in_sizeof_r14_post(s, outer_lp) || is_in_variadic_call_arg_r14_post(s, outer_lp)) continue;
          if (outer_lp >= copied) {
            sb.push_str(a, s.slice(copied, outer_lp));
            sb.push_str(a, x);
            copied = aft + 1u;
            pos = copied - 1u;
            any_rep = true;
          }
        }
        if (any_rep) {
          sb.push_str(a, s.slice(copied, s.n));
          if (ctx.check_oom()) return;
          r.code = sb.view();
        }
      }
    }

    // Count writes and check stability
    uint32_t write_cnt = 0u;
    int32_t write_bi = -1;
    uint32_t decl_bi_val = 0u;
    bool has_decl_bi = false;
    uint32_t cur_last_top_decl_bi = 0u;
    bool cur_has_top_decl = false;
    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      const StyleRec& rb = body[bi];
      if (rb.removed() || rb.blank()) continue;
      Str at_tmp{nullptr, 0u}, an_tmp{nullptr, 0u};
      Str dc_top = rb.code.trim();
      if (dc_top.starts_with_c("_Alignas(")) {
        int32_t ac_t = match_paren(dc_top, 8u);
        if (ac_t > 8 && static_cast<uint32_t>(ac_t) + 1u < dc_top.n) {
          dc_top = dc_top.slice(static_cast<uint32_t>(ac_t) + 1u, dc_top.n).trim();
        }
      }
      bool is_arr_top = match_array_decl_line(dc_top, at_tmp, an_tmp);
      if (rb.indent == ctx.body_indent && (rb.is_decl() || is_arr_top)) {
        cur_last_top_decl_bi = bi;
        cur_has_top_decl = true;
      } else {
        break;
      }
    }
    if (!is_param) {
      for (uint32_t bi = 0u; bi < body.len; ++bi) {
        const StyleRec& rb = body[bi];
        if (rb.removed() || rb.blank()) continue;
        if (is_arr) {
          Str at{nullptr, 0u}, an{nullptr, 0u};
          Str dc = rb.code.trim();
          if (dc.starts_with_c("_Alignas(")) {
            int32_t ac = match_paren(dc, 8u);
            if (ac > 8 && static_cast<uint32_t>(ac) + 1u < dc.n) {
              dc = dc.slice(static_cast<uint32_t>(ac) + 1u, dc.n).trim();
            }
          }
          if (match_array_decl_line(dc, at, an) && an.eq(x)) {
            decl_bi_val = bi;
            has_decl_bi = true;
            break;
          }
        } else if (rb.is_decl()) {
          ParsedDecl pd = parse_decl(rb.code);
          if (pd.valid && pd.name.eq(x)) {
            decl_bi_val = bi;
            has_decl_bi = true;
            break;
          }
          Str mbase{};
          AVec<MultiDeclItemR15> mitems{};
          Str mcmt{};
          bool mexcl = false;
          if (parse_multi_decl_r15_post(a, rb.code, mbase, mitems, mcmt, mexcl, oom)) {
            for (uint32_t ii = 0u; ii < mitems.len; ++ii) {
              if (mitems[ii].name.eq(x)) {
                decl_bi_val = bi;
                has_decl_bi = true;
                break;
              }
            }
            if (has_decl_bi) break;
          } else if (oom) { ctx.oom = true; return; }
        }
      }
      if (!has_decl_bi) continue;
      if (is_arr && (!cur_has_top_decl || body[decl_bi_val].indent != ctx.body_indent || decl_bi_val > cur_last_top_decl_bi)) {
        continue;
      }
    }

    bool unsafe_write = false;
    for (uint32_t bi = 0u; bi < body.len && !unsafe_write; ++bi) {
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank() || r.is_decl()) continue;
      if (!contains_word_post(r.code, x)) continue;
      Str s = r.code;
      for (uint32_t pos = 0u; pos + x.n <= s.n; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch;
          ++pos;
          while (pos < s.n && s.p[pos] != q) {
            if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos;
            ++pos;
          }
          continue;
        }
        if (s.p[pos] != x.p[0] || !bytes_eq(s.p + pos, x.p, x.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + x.n == s.n || !is_word(s.p[pos + x.n]));
        if (!lb || !rb) continue;

        uint32_t bef = pos;
        while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
        uint32_t aft = pos + x.n;
        while (aft < s.n && is_ws(s.p[aft])) ++aft;

        if (bef >= 2u && ((s.p[bef - 2u] == '+' && s.p[bef - 1u] == '+') ||
                          (s.p[bef - 2u] == '-' && s.p[bef - 1u] == '-'))) {
          unsafe_write = true; break;
        }
        if (aft + 1u < s.n && ((s.p[aft] == '+' && s.p[aft + 1u] == '+') ||
                               (s.p[aft] == '-' && s.p[aft + 1u] == '-'))) {
          unsafe_write = true; break;
        }
        if (aft + 1u < s.n && s.p[aft + 1u] == '=' &&
            (s.p[aft] == '+' || s.p[aft] == '-' || s.p[aft] == '*' || s.p[aft] == '/' ||
             s.p[aft] == '%' || s.p[aft] == '&' || s.p[aft] == '|' || s.p[aft] == '^')) {
          unsafe_write = true; break;
        }
        if (aft + 2u < s.n && s.p[aft + 2u] == '=' &&
            ((s.p[aft] == '<' && s.p[aft + 1u] == '<') || (s.p[aft] == '>' && s.p[aft + 1u] == '>'))) {
          unsafe_write = true; break;
        }
        if (aft < s.n && s.p[aft] == '=' && (aft + 1u >= s.n || s.p[aft + 1u] != '=')) {
          AssignPair ap = c_parse_assign(s.trim());
          auto is_uptr_call_rhs_r20 = [](Str rhs) -> bool {
            Str t = rhs.trim();
            if (!t.starts_with_c("(uintptr_t)")) return false;
            t = t.slice(11u, t.n).trim();
            uint32_t k = 0u;
            if (k >= t.n || !is_word(t.p[k]) || is_digit(t.p[k])) return false;
            while (k < t.n && is_word(t.p[k])) ++k;
            while (k < t.n && is_ws(t.p[k])) ++k;
            if (k >= t.n || t.p[k] != '(') return false;
            int32_t rp = find_matching_rparen_r14_post(t, k);
            return rp > static_cast<int32_t>(k) && static_cast<uint32_t>(rp) + 1u == t.n;
          };
          if (!ap.valid || !ap.lhs.eq(x) || r.indent != ctx.body_indent ||
              (contains_word_post(ap.rhs, x) && !is_uptr_call_rhs_r20(ap.rhs))) {
            unsafe_write = true; break;
          }
          ++write_cnt;
          write_bi = static_cast<int32_t>(bi);
        }
      }
    }
    if (unsafe_write) continue;

    uint32_t ins_bi = 0u;
    uint32_t cast_min_bi = 0u;
    if (is_param || is_arr) {
      if (write_cnt != 0u) continue;
      ins_bi = cur_has_top_decl ? (cur_last_top_decl_bi + 1u) : 0u;
      cast_min_bi = ins_bi;
    } else if (has_decl_bi && local_decl_has_init.has(x) && write_cnt == 0u) {
      ins_bi = decl_bi_val + 1u;
      cast_min_bi = decl_bi_val + 1u;
    } else {
      if (write_cnt != 1u || write_bi < 0) continue;
      uint32_t wb = static_cast<uint32_t>(write_bi);
      if (has_decl_bi && wb <= decl_bi_val) continue;
      uint32_t first_cf_bi = body.len;
      for (uint32_t cbi = 0u; cbi < body.len; ++cbi) {
        const StyleRec& cr = body[cbi];
        if (cr.removed() || cr.blank()) continue;
        Str crc = cr.code.trim();
        if (is_label_code(crc) || starts_with_kw(crc, "case") ||
            starts_with_kw(crc, "default") || starts_with_kw(crc, "switch") ||
            starts_with_kw(crc, "if") || starts_with_kw(crc, "else") ||
            starts_with_kw(crc, "for") || starts_with_kw(crc, "while") ||
            starts_with_kw(crc, "do") || contains_word_post(cr.code, str_c("goto"))) {
          first_cf_bi = cbi;
          break;
        }
      }
      if (wb >= first_cf_bi) continue;
      // Check previous non-removed/non-blank statement is not braceless head or case:/default:
      bool prev_bad = false;
      for (int64_t pb = static_cast<int64_t>(wb) - 1LL; pb >= 0LL; --pb) {
        const StyleRec& pr = body[static_cast<uint32_t>(pb)];
        if (pr.removed() || pr.blank()) continue;
        Str pc = pr.code.trim();
        if (is_braceless_head(pc) || starts_with_kw(pc, "case") || starts_with_kw(pc, "default")) {
          prev_bad = true;
        }
        break;
      }
      if (prev_bad) continue;
      ins_bi = wb + 1u;
      cast_min_bi = wb + 1u;
    }

    // Collect cast type frequencies for `(T *)x` starting at `cast_min_bi`
    AVec<Str> cast_tys{};
    AVec<uint32_t> cast_cnts{};

    for (uint32_t bi = cast_min_bi; bi < body.len; ++bi) {
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank()) continue;
      if (!contains_word_post(r.code, x)) continue;
      Str s = r.code;
      for (uint32_t pos = 0u; pos + x.n <= s.n; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch;
          ++pos;
          while (pos < s.n && s.p[pos] != q) {
            if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos;
            ++pos;
          }
          continue;
        }
        if (s.p[pos] != x.p[0] || !bytes_eq(s.p + pos, x.p, x.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + x.n == s.n || !is_word(s.p[pos + x.n]));
        if (!lb || !rb) continue;

        bool x_is_byte_stride = is_byte_stride_type_r16_post(x_norm_ty);
        PassBOccR16 occ = match_pass_b_occ_r16_post(a, s, pos, x, x_norm_ty, x_is_byte_stride);
        if (ctx.check_oom()) return;
        if (!occ.valid) continue;

        bool found = false;
        for (uint32_t ti = 0u; ti < cast_tys.len; ++ti) {
          if (cast_tys[ti].eq(occ.cast_ty)) {
            ++cast_cnts[ti];
            found = true;
            break;
          }
        }
        if (!found) {
          if (!cast_tys.push(a, occ.cast_ty) || !cast_cnts.push(a, 1u)) { ctx.oom = true; return; }
        }
      }
    }
    Str best_ty{};
    uint32_t best_cnt = 0u;
    for (uint32_t ti = 0u; ti < cast_tys.len; ++ti) {
      if (cast_cnts[ti] > best_cnt) {
        best_cnt = cast_cnts[ti];
        best_ty = cast_tys[ti];
      }
    }

    // Round 20 Component 1b: Count exact full-arg `(void *)x` / `(const void *)x` in stdlib void* calls
    // for non-array 64-bit integer `x` (`!const_ptr.has(x)`).
    static const char* const kStdlibVoidFnsR20[] = {
        "memcpy", "memmove", "memset", "memcmp", "free", "bzero", "realloc",
        "munmap", "mprotect", "qsort", "fread", "shmdt", "fwrite", "memchr", "bsearch"};
    uint32_t void_call_cnt = 0u;
    if (!is_arr && x_norm_ty.find_char('*') < 0 && !const_ptr.has(x)) {
      for (uint32_t bi = cast_min_bi; bi < body.len; ++bi) {
        const StyleRec& r = body[bi];
        if (r.removed() || r.blank() || !contains_word_post(r.code, x) || r.code.find_c("void") < 0) continue;
        Str s = r.code;
        for (uint32_t pos = 0u; pos < s.n; ++pos) {
          char ch = s.p[pos];
          if (ch == '"' || ch == '\'') {
            char q = ch; ++pos;
            while (pos < s.n && s.p[pos] != q) { if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos; ++pos; }
            continue;
          }
          if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '/') break;
          if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '*') {
            pos += 2u;
            while (pos + 1u < s.n && !(s.p[pos] == '*' && s.p[pos + 1u] == '/')) ++pos;
            ++pos;
            continue;
          }
          int matched_fn = -1;
          for (int fi = 0; fi < 15; ++fi) {
            Str fn = str_c(kStdlibVoidFnsR20[fi]);
            if (pos + fn.n < s.n && bytes_eq(s.p + pos, fn.p, fn.n) &&
                (pos == 0u || !is_word(s.p[pos - 1u]))) {
              uint32_t bp = pos;
              while (bp > 0u && is_ws(s.p[bp - 1u])) --bp;
              if (bp > 0u && (s.p[bp - 1u] == '.' || (bp >= 2u && s.p[bp - 2u] == '-' && s.p[bp - 1u] == '>'))) continue;
              uint32_t lp = pos + fn.n;
              while (lp < s.n && is_ws(s.p[lp])) ++lp;
              if (lp < s.n && s.p[lp] == '(') { matched_fn = fi; break; }
            }
          }
          if (matched_fn < 0) continue;
          uint32_t lp = pos + static_cast<uint32_t>(str_c(kStdlibVoidFnsR20[matched_fn]).n);
          while (lp < s.n && is_ws(s.p[lp])) ++lp;
          int32_t rp_i = find_matching_rparen_r14_post(s, lp);
          if (rp_i < 0) continue;
          uint32_t rp = static_cast<uint32_t>(rp_i);
          if (is_in_sizeof_r14_post(s, pos)) { pos = rp; continue; }
          AVec<Str> args{};
          if (!split_top(a, s.slice(lp + 1u, rp), ',', args) || args.len == 0u) {
            if (ctx.check_oom()) return;
            continue;
          }
          for (uint32_t ai = 0u; ai < args.len; ++ai) {
            Str arg = args[ai].trim();
            bool pos_ok = (matched_fn <= 1 || matched_fn == 3 || matched_fn == 14) ? (ai <= 1u) : (ai == 0u);
            if (!pos_ok || arg.n == 0u || arg.p[0] != '(') continue;
            uint32_t k = 1u;
            while (k < arg.n && is_ws(arg.p[k])) ++k;
            if (k + 6u <= arg.n && bytes_eq(arg.p + k, "const", 5u) && is_ws(arg.p[k + 5u])) {
              k += 5u;
              while (k < arg.n && is_ws(arg.p[k])) ++k;
            }
            if (k + 4u <= arg.n && bytes_eq(arg.p + k, "void", 4u)) {
              k += 4u;
              while (k < arg.n && is_ws(arg.p[k])) ++k;
              if (k < arg.n && arg.p[k] == '*') {
                ++k;
                while (k < arg.n && is_ws(arg.p[k])) ++k;
                if (k < arg.n && arg.p[k] == ')') {
                  Str rest = strip_parens_r11_post(arg.slice(k + 1u, arg.n).trim());
                  if (rest.eq(x)) ++void_call_cnt;
                }
              }
            }
          }
          pos = rp;
        }
      }
    }

    uint32_t total_cnt = best_cnt;
    if (best_cnt >= 1u && !best_ty.has_word(str_c("const")) && (best_cnt + void_call_cnt >= 2u)) {
      total_cnt = best_cnt + void_call_cnt;
    } else if (best_cnt == 0u && void_call_cnt >= 2u) {
      best_ty = str_c("void *");
      total_cnt = void_call_cnt;
    } else if (best_cnt >= 2u && !best_ty.empty()) {
      total_cnt = best_cnt;
    } else {
      continue;
    }

    StrBuf nbuf{};
    nbuf.push_str(a, x);
    nbuf.push_c(a, "_p");
    push_u32_r14_post(a, nbuf, total_cnt);
    if (ctx.check_oom()) return;
    Str alias_name = nbuf.view();
    if (all_idents.has(alias_name) || alias_name.starts_with_c("hex_s_")) continue;
    if (!all_idents.add(a, alias_name)) { ctx.oom = true; return; }

    // Replace the N occurrences of `(T *)x` with `<x>_p<N>`
    for (uint32_t bi = cast_min_bi; best_cnt > 0u && bi < body.len; ++bi) {
      StyleRec& r = body[bi];
      if (r.removed() || r.blank()) continue;
      if (!contains_word_post(r.code, x)) continue;
      Str s = r.code;
      StrBuf sb{};
      bool any_rep = false;
      uint32_t copied = 0u;
      for (uint32_t pos = 0u; pos + x.n <= s.n; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch;
          ++pos;
          while (pos < s.n && s.p[pos] != q) {
            if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos;
            ++pos;
          }
          continue;
        }
        if (s.p[pos] != x.p[0] || !bytes_eq(s.p + pos, x.p, x.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + x.n == s.n || !is_word(s.p[pos + x.n]));
        if (!lb || !rb) continue;

        bool x_is_byte_stride = is_byte_stride_type_r16_post(x_norm_ty);
        PassBOccR16 occ = match_pass_b_occ_r16_post(a, s, pos, x, x_norm_ty, x_is_byte_stride);
        if (ctx.check_oom()) return;
        if (!occ.valid || !occ.cast_ty.eq(best_ty)) continue;

        if (occ.rep_start >= copied) {
          sb.push_str(a, s.slice(copied, occ.rep_start));
          sb.push_str(a, alias_name);
          if (occ.kind == 1u) {
            sb.push_ch(a, '[');
            sb.push_str(a, occ.idx_expr);
            sb.push_ch(a, ']');
          }
          copied = occ.rep_end;
          pos = copied - 1u;
          any_rep = true;
        }
      }
      if (any_rep) {
        sb.push_str(a, s.slice(copied, s.n));
        if (ctx.check_oom()) return;
        r.code = sb.view();
      }
    }

    // Round 18 Component 5a: For 64-bit integer `x` already aliased to non-const `T *alias_name`,
    // also replace full-arg `(void *)x` / `(const void *)x` in exact stdlib mem-call positions.
    if (!is_arr && x_norm_ty.find_char('*') < 0 && !best_ty.has_word(str_c("const"))) {
      static const char* const kStdlibVoidFns[] = {
          "memcpy", "memmove", "memset", "memcmp", "free", "bzero", "realloc",
          "munmap", "mprotect", "qsort", "fread", "shmdt", "fwrite", "memchr", "bsearch"};
      for (uint32_t bi = cast_min_bi; bi < body.len; ++bi) {
        StyleRec& r = body[bi];
        if (r.removed() || r.blank() || !contains_word_post(r.code, x) || r.code.find_c("void") < 0) continue;
        Str s = r.code;
        StrBuf sb{};
        bool any_rep = false;
        uint32_t copied = 0u;
        for (uint32_t pos = 0u; pos < s.n; ++pos) {
          char ch = s.p[pos];
          if (ch == '"' || ch == '\'') {
            char q = ch; ++pos;
            while (pos < s.n && s.p[pos] != q) { if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos; ++pos; }
            continue;
          }
          if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '/') break;
          if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '*') {
            pos += 2u;
            while (pos + 1u < s.n && !(s.p[pos] == '*' && s.p[pos + 1u] == '/')) ++pos;
            ++pos;
            continue;
          }
          int matched_fn = -1;
          for (int fi = 0; fi < 15; ++fi) {
            Str fn = str_c(kStdlibVoidFns[fi]);
            if (pos + fn.n < s.n && bytes_eq(s.p + pos, fn.p, fn.n) &&
                (pos == 0u || !is_word(s.p[pos - 1u]))) {
              uint32_t bp = pos;
              while (bp > 0u && is_ws(s.p[bp - 1u])) --bp;
              if (bp > 0u && (s.p[bp - 1u] == '.' || (bp >= 2u && s.p[bp - 2u] == '-' && s.p[bp - 1u] == '>'))) continue;
              uint32_t lp = pos + fn.n;
              while (lp < s.n && is_ws(s.p[lp])) ++lp;
              if (lp < s.n && s.p[lp] == '(') { matched_fn = fi; break; }
            }
          }
          if (matched_fn < 0) continue;
          uint32_t lp = pos + static_cast<uint32_t>(str_c(kStdlibVoidFns[matched_fn]).n);
          while (lp < s.n && is_ws(s.p[lp])) ++lp;
          int32_t rp_i = find_matching_rparen_r14_post(s, lp);
          if (rp_i < 0) continue;
          uint32_t rp = static_cast<uint32_t>(rp_i);
          if (is_in_sizeof_r14_post(s, pos)) { pos = rp; continue; }
          AVec<Str> args{};
          if (!split_top(a, s.slice(lp + 1u, rp), ',', args) || args.len == 0u) {
            if (ctx.check_oom()) return;
            continue;
          }
          bool call_changed = false;
          StrBuf csb{};
          csb.push_str(a, s.slice(pos, lp + 1u));
          for (uint32_t ai = 0u; ai < args.len; ++ai) {
            if (ai > 0u) csb.push_c(a, ", ");
            Str arg = args[ai].trim();
            bool pos_ok = (matched_fn <= 1 || matched_fn == 3 || matched_fn == 14) ? (ai <= 1u) : (ai == 0u);
            bool replaced_arg = false;
            if (pos_ok && arg.n > 0u && arg.p[0] == '(') {
              uint32_t k = 1u;
              while (k < arg.n && is_ws(arg.p[k])) ++k;
              if (k + 6u <= arg.n && bytes_eq(arg.p + k, "const", 5u) && is_ws(arg.p[k + 5u])) {
                k += 5u;
                while (k < arg.n && is_ws(arg.p[k])) ++k;
              }
              if (k + 4u <= arg.n && bytes_eq(arg.p + k, "void", 4u)) {
                k += 4u;
                while (k < arg.n && is_ws(arg.p[k])) ++k;
                if (k < arg.n && arg.p[k] == '*') {
                  ++k;
                  while (k < arg.n && is_ws(arg.p[k])) ++k;
                  if (k < arg.n && arg.p[k] == ')') {
                    Str rest = strip_parens_r11_post(arg.slice(k + 1u, arg.n).trim());
                    if (rest.eq(x)) {
                      csb.push_str(a, alias_name);
                      call_changed = true;
                      replaced_arg = true;
                    }
                  }
                }
              }
            }
            if (!replaced_arg) csb.push_str(a, arg);
          }
          csb.push_ch(a, ')');
          if (ctx.check_oom()) return;
          if (call_changed) {
            sb.push_str(a, s.slice(copied, pos));
            sb.push_str(a, csb.view());
            copied = rp + 1u;
            pos = rp;
            any_rep = true;
          }
        }
        if (any_rep) {
          sb.push_str(a, s.slice(copied, s.n));
          if (ctx.check_oom()) return;
          r.code = sb.view();
        }
      }
    }

    // Insert `T *<x>_p<N> = (T *)x;` at `ins_bi`
    StrBuf dsb{};
    dsb.push_str(a, best_ty);
    dsb.push_str(a, alias_name);
    dsb.push_c(a, " = (");
    dsb.push_str(a, best_ty);
    dsb.push_ch(a, ')');
    dsb.push_str(a, x);
    dsb.push_ch(a, ';');
    if (ctx.check_oom()) return;

    StyleRec nr{};
    nr.src_idx = -1;
    nr.indent = ctx.body_indent;
    nr.code = dsb.view();
    nr.cmt = Str{nullptr, 0u};
    nr.lit_start = 0u;
    nr.lit_count = 0u;
    nr.kind = HEX_STYLE_KIND_DECL;
    nr.flags = 4u | 8u;
    nr.rec_id = ctx.next_rec_id++;
    if (ins_bi > body.len) ins_bi = body.len;
    if (!body.push(a, nr)) { ctx.oom = true; return; }
    for (uint32_t k = body.len - 1u; k > ins_bi; --k) body[k] = body[k - 1u];
    body[ins_bi] = nr;
    // Update local_decl_bi and last_top_decl_bi for subsequent candidates if needed
    if (ins_bi <= last_top_decl_bi + 1u) ++last_top_decl_bi;
  }
}


// Round 18 Component 5b: Promote copy/load-only `uint32_t` locals whose signedness is only
// observed via `(int32_t)v` to `int32_t`, using a strict read/write whitelist.
static void promote_u32_to_i32_signed_cmp_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom() || ctx.over_budget(body.len)) return;

  StrSet params{};
  StrMap types{};
  StrSet floats{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  StrSet addr_taken{};
  StrSet static_volatile{};
  bool oom = false;
  collect_var_types_r11_post(a, sig, body, types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }
  collect_addr_taken_and_sv_r14_post(a, body, static_volatile, addr_taken, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    Str pk = sig.params.items[i].key;
    if (!params.add(a, pk)) { ctx.oom = true; return; }
    if (is_float_type(sig.params.items[i].val) && !floats.add(a, pk)) { ctx.oom = true; return; }
  }
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank() || !r.is_decl()) continue;
    ParsedDecl pd = parse_decl(r.code);
    if (pd.valid && is_float_type(pd.type)) {
      if (!floats.add(a, pd.name)) { ctx.oom = true; return; }
    }
  }
  bool fn_ret_strict_32 = is_strict_32bit_int_type_r17_post(sig.ret);

  struct U32CandR18 {
    uint32_t decl_idx;
    Str name;
    bool is_multi;
    uint32_t item_idx;
  };
  AVec<U32CandR18> cands{};
  for (uint32_t di = 0u; di < body.len; ++di) {
    const StyleRec& dr = body[di];
    if (dr.removed() || dr.blank() || !dr.is_decl() || dr.indent != ctx.body_indent) continue;
    Str mbase{};
    AVec<MultiDeclItemR15> mitems{};
    Str mcmt{};
    bool mexcl = false;
    if (parse_multi_decl_r15_post(a, dr.code, mbase, mitems, mcmt, mexcl, oom)) {
      if (mexcl) continue;
      Str mb = strip_qual_prefix_post(mbase);
      if (!mb.eq_c("uint32_t") && !mb.eq_c("uint32")) continue;
      for (uint32_t ii = 0u; ii < mitems.len; ++ii) {
        const MultiDeclItemR15& it = mitems[ii];
        if (it.stars > 0u || it.is_arr) continue;
        bool sib_ref = false;
        bool it_non_lit = it.has_init && !it.init.empty();
        if (it_non_lit) {
          uint64_t lv = 0u;
          if (parse_nonneg_u64_lit_post(it.init, lv)) it_non_lit = false;
        }
        for (uint32_t oj = 0u; oj < mitems.len; ++oj) {
          if (oj == ii) continue;
          if ((mitems[oj].has_init && contains_word_post(mitems[oj].init, it.name)) ||
              (it.has_init && contains_word_post(it.init, mitems[oj].name))) {
            sib_ref = true; break;
          }
          if (oj > ii && it_non_lit && mitems[oj].has_init &&
              (mitems[oj].init.find_char('(') >= 0 || mitems[oj].init.find_c("++") >= 0 ||
               mitems[oj].init.find_c("--") >= 0)) {
            sib_ref = true; break;
          }
        }
        if (sib_ref) continue;
        U32CandR18 c{di, it.name, true, ii};
        if (!cands.push(a, c)) { ctx.oom = true; return; }
      }
      continue;
    } else if (oom) { ctx.oom = true; return; }

    ParsedDecl pd = parse_decl(dr.code);
    if (!pd.valid || pd.name.empty()) continue;
    Str pt = strip_qual_prefix_post(pd.type);
    if (!pt.eq_c("uint32_t") && !pt.eq_c("uint32")) continue;
    U32CandR18 c{di, pd.name, false, 0u};
    if (!cands.push(a, c)) { ctx.oom = true; return; }
  }

  auto is_small_signed32_lit = [](Str s) -> bool {
    Str t = s.trim();
    if (t.empty()) return false;
    for (uint32_t i = 0u; i < t.n; ++i) {
      if (t.p[i] == 'u' || t.p[i] == 'U' || t.p[i] == 'l' || t.p[i] == 'L') return false;
    }
    uint64_t val = 0u;
    return parse_nonneg_u64_lit_post(t, val) && val <= 0x7FFFFFFFULL;
  };

  for (uint32_t ci = 0u; ci < cands.len; ++ci) {
    if (ctx.check_oom()) return;
    uint32_t di = cands[ci].decl_idx;
    Str v = cands[ci].name;
    if (!is_ident_exact(v) || params.has(v) || static_volatile.has(v) ||
        addr_taken.has(v) || ambiguous.has(v) || ptr_arr.has(v) || floats.has(v) ||
        v.starts_with_c("global_") || v.starts_with_c("g_") || v.starts_with_c("sp") ||
        v.starts_with_c("__")) {
      continue;
    }

    Str decl_init{};
    bool has_decl_init = false;
    if (cands[ci].is_multi) {
      Str mbase{}; AVec<MultiDeclItemR15> mitems{}; Str mcmt{}; bool mexcl = false;
      if (parse_multi_decl_r15_post(a, body[di].code, mbase, mitems, mcmt, mexcl, oom)) {
        for (uint32_t ii = 0u; ii < mitems.len; ++ii) {
          if (mitems[ii].name.eq(v)) { has_decl_init = mitems[ii].has_init; decl_init = mitems[ii].init; break; }
        }
      } else {
        if (oom) { ctx.oom = true; return; }
        ParsedDecl pd = parse_decl(body[di].code);
        if (pd.valid && pd.name.eq(v)) { has_decl_init = !pd.init.empty(); decl_init = pd.init; }
      }
    } else {
      ParsedDecl pd = parse_decl(body[di].code);
      if (!pd.valid || !pd.name.eq(v)) continue;
      has_decl_init = !pd.init.empty();
      decl_init = pd.init;
    }

    auto valid_write_rhs = [&](Str rhs) -> bool {
      Str rt = rhs.trim();
      if (rt.empty() || contains_word_post(rt, v)) return false;
      if (is_small_signed32_lit(rt)) return true;
      if (is_ident_exact(rt) && !is_keyword(rt) && !is_type_word(rt) &&
          !ambiguous.has(rt) && !ptr_arr.has(rt) && !floats.has(rt)) {
        Str rvt = types.get(rt);
        return is_strict_32bit_int_type_r17_post(rvt);
      }
      if (rt.starts_with_c("*(")) {
        int32_t cp = match_paren(rt, 1u);
        if (cp > 2 && static_cast<uint32_t>(cp) + 1u < rt.n) {
          Str cty = rt.slice(2u, static_cast<uint32_t>(cp)).trim();
          if (cty.eq_c("uint32_t *") || cty.eq_c("uint32 *") || cty.eq_c("int32_t *") || cty.eq_c("int32 *")) {
            Str pe = rt.slice(static_cast<uint32_t>(cp) + 1u, rt.n).trim();
            if (is_ident_exact(pe) || (pe.n >= 3u && pe.p[0] == '(' &&
                match_paren(pe, 0u) == static_cast<int32_t>(pe.n - 1u))) {
              return true;
            }
          }
        }
      }
      return false;
    };

    if (has_decl_init && !valid_write_rhs(decl_init)) continue;

    bool ok = true;
    uint32_t i32_cast_cnt = 0u;
    for (uint32_t bi = 0u; bi < body.len && ok; ++bi) {
      if (bi == di) continue;
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank() || !contains_word_post(r.code, v)) continue;
      if (r.is_decl()) { ok = false; break; }
      Str s = r.code.trim();
      if (s.starts_with_c("switch") || s.starts_with_c("for")) { ok = false; break; }

      AssignPair ap = c_parse_assign(s);
      if (ap.valid && ap.lhs.eq(v)) {
        if (!valid_write_rhs(ap.rhs)) { ok = false; break; }
        continue;
      }
      if (ap.valid && ap.rhs.trim().eq(v) && is_ident_exact(ap.lhs) && !ap.lhs.eq(v) &&
          !ambiguous.has(ap.lhs) && !ptr_arr.has(ap.lhs) && !floats.has(ap.lhs) &&
          is_strict_32bit_int_type_r17_post(types.get(ap.lhs))) {
        continue;
      }
      if (fn_ret_strict_32 && starts_with_kw(s, "return") && s.ends_with_c(";")) {
        Str re = s.slice(6u, s.n - 1u).trim();
        if (re.eq(v)) continue;
      }

      for (uint32_t pos = 0u; pos + v.n <= s.n; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch; ++pos;
          while (pos < s.n && s.p[pos] != q) { if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos; ++pos; }
          continue;
        }
        if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '/') break;
        if (s.p[pos] != v.p[0] || !bytes_eq(s.p + pos, v.p, v.n)) continue;
        if ((pos > 0u && is_word(s.p[pos - 1u])) || (pos + v.n < s.n && is_word(s.p[pos + v.n]))) continue;

        uint32_t bef = pos;
        while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
        if (bef > 0u && s.p[bef - 1u] == '.') continue;
        if (bef >= 2u && s.p[bef - 2u] == '-' && s.p[bef - 1u] == '>') continue;

        if (is_in_sizeof_r14_post(s, pos)) { ok = false; break; }
        uint32_t aft = pos + v.n;
        while (aft < s.n && is_ws(s.p[aft])) ++aft;
        if (aft < s.n && (s.p[aft] == '(' || s.p[aft] == '[' || s.p[aft] == '.' ||
            (aft + 1u < s.n && ((s.p[aft] == '-' && s.p[aft + 1u] == '>') ||
                                (s.p[aft] == '+' && s.p[aft + 1u] == '+') ||
                                (s.p[aft] == '-' && s.p[aft + 1u] == '-'))))) {
          ok = false; break;
        }
        if (bef > 0u && (s.p[bef - 1u] == '&' || s.p[bef - 1u] == '~')) { ok = false; break; }
        if (bef >= 2u && ((s.p[bef - 2u] == '+' && s.p[bef - 1u] == '+') ||
                          (s.p[bef - 2u] == '-' && s.p[bef - 1u] == '-'))) {
          ok = false; break;
        }

        if (bef > 0u && s.p[bef - 1u] == ')') {
          int32_t md = 0;
          int64_t lp = -1;
          for (int64_t bk = static_cast<int64_t>(bef) - 1LL; bk >= 0LL; --bk) {
            if (s.p[bk] == ')') ++md;
            else if (s.p[bk] == '(') { --md; if (md == 0) { lp = bk; break; } }
          }
          if (lp >= 0) {
            Str cty = s.slice(static_cast<uint32_t>(lp) + 1u, bef - 1u).trim();
            if (cty.eq_c("int32_t") || cty.eq_c("int32")) {
              ++i32_cast_cnt;
              continue;
            }
            if (cty.eq_c("uint32_t") || cty.eq_c("uint32")) {
              continue;
            }
          }
        }
        if (bef > 0u && s.p[bef - 1u] == '!' && (bef < 2u || s.p[bef - 2u] != '=')) {
          if (aft >= s.n || s.p[aft] == ')' || s.p[aft] == ';' || s.p[aft] == '&' || s.p[aft] == '|') {
            continue;
          }
        }
        if (aft + 1u < s.n && ((s.p[aft] == '=' && s.p[aft + 1u] == '=') ||
                               (s.p[aft] == '!' && s.p[aft + 1u] == '='))) {
          bool bef_ok = (bef == 0u);
          if (!bef_ok) {
            char bc = s.p[bef - 1u];
            if (bc == '(' || bc == ';' || bc == ',' || bc == '?' || bc == ':' || bc == '!') {
              bef_ok = true;
            } else if (bc == '=' && (bef < 2u || (s.p[bef - 2u] != '=' && s.p[bef - 2u] != '!' &&
                                                  s.p[bef - 2u] != '<' && s.p[bef - 2u] != '>'))) {
              bef_ok = true;
            } else if ((bc == '&' || bc == '|') && bef >= 2u && s.p[bef - 2u] == bc) {
              bef_ok = true;
            }
          }
          if (!bef_ok) { ok = false; break; }
          uint32_t rs = aft + 2u;
          while (rs < s.n && is_ws(s.p[rs])) ++rs;
          uint32_t re = rs;
          while (re < s.n && is_word(s.p[re])) ++re;
          if (re > rs && is_small_signed32_lit(s.slice(rs, re))) {
            uint32_t after_lit = re;
            while (after_lit < s.n && is_ws(s.p[after_lit])) ++after_lit;
            if (after_lit >= s.n || s.p[after_lit] == ')' || s.p[after_lit] == ';' ||
                s.p[after_lit] == '&' || s.p[after_lit] == '|' || s.p[after_lit] == '?') {
              continue;
            }
          }
        }
        ok = false;
        break;
      }
    }
    if (!ok || i32_cast_cnt == 0u) continue;

    if (cands[ci].is_multi) {
      Str mbase{}; AVec<MultiDeclItemR15> mitems{}; Str mcmt{}; bool mexcl = false;
      if (parse_multi_decl_r15_post(a, body[di].code, mbase, mitems, mcmt, mexcl, oom)) {
        uint32_t match_ii = mitems.len;
        for (uint32_t ii = 0u; ii < mitems.len; ++ii) {
          if (mitems[ii].name.eq(v)) { match_ii = ii; break; }
        }
        if (match_ii >= mitems.len) continue;
        StrBuf nb{};
        nb.push_c(a, "int32_t ");
        nb.push_str(a, v);
        if (mitems[match_ii].has_init) { nb.push_c(a, " = "); nb.push_str(a, mitems[match_ii].init); }
        nb.push_ch(a, ';');
        if (ctx.check_oom()) return;
        if (mitems.len <= 1u) {
          body[di].code = nb.view();
        } else {
          Str new_base = build_multi_decl_without_r15(a, mbase, mitems, match_ii, oom); if (oom) { ctx.oom = true; return; }
          if (ctx.check_oom()) return;
          body[di].code = new_base;
          StyleRec ins_rec{};
          ins_rec.code = nb.view();
          ins_rec.indent = body[di].indent;
          ins_rec.kind = HEX_STYLE_KIND_DECL;
          ins_rec.src_idx = -1;
          ins_rec.rec_id = ctx.next_rec_id++;
          ins_rec.flags = 4u | 8u;
          if (!body.push(a, ins_rec)) { ctx.oom = true; return; }
          for (uint32_t sbi = body.len - 1u; sbi > di + 1u; --sbi) body[sbi] = body[sbi - 1u];
          body[di + 1u] = ins_rec;
          for (uint32_t k = ci + 1u; k < cands.len; ++k) {
            if (cands[k].decl_idx > di) ++cands[k].decl_idx;
          }
        }
      } else {
        if (oom) { ctx.oom = true; return; }
        ParsedDecl pd = parse_decl(body[di].code);
        if (!pd.valid || !pd.name.eq(v)) continue;
        StrBuf nb{};
        nb.push_c(a, "int32_t ");
        nb.push_str(a, v);
        if (!pd.init.empty()) { nb.push_c(a, " = "); nb.push_str(a, pd.init); }
        nb.push_ch(a, ';');
        if (ctx.check_oom()) return;
        body[di].code = nb.view();
      }
    } else {
      ParsedDecl pd = parse_decl(body[di].code);
      if (!pd.valid || !pd.name.eq(v)) continue;
      StrBuf nb{};
      nb.push_c(a, "int32_t ");
      nb.push_str(a, v);
      if (!pd.init.empty()) { nb.push_c(a, " = "); nb.push_str(a, pd.init); }
      nb.push_ch(a, ';');
      if (ctx.check_oom()) return;
      body[di].code = nb.view();
    }
    if (!types.set(a, v, str_c("int32_t"))) { ctx.oom = true; return; }

    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      StyleRec& r = body[bi];
      if (r.removed() || r.blank() || r.is_decl() || !contains_word_post(r.code, v)) continue;
      Str s = r.code;
      if (s.find_c("int32") < 0) continue;
      StrBuf sb{};
      bool any_rep = false;
      uint32_t copied = 0u;
      for (uint32_t pos = 0u; pos + v.n <= s.n; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch; ++pos;
          while (pos < s.n && s.p[pos] != q) { if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos; ++pos; }
          continue;
        }
        if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '/') break;
        if (s.p[pos] != v.p[0] || !bytes_eq(s.p + pos, v.p, v.n)) continue;
        if ((pos > 0u && is_word(s.p[pos - 1u])) || (pos + v.n < s.n && is_word(s.p[pos + v.n]))) continue;
        uint32_t bef = pos;
        while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
        if (bef == 0u || s.p[bef - 1u] != ')') continue;
        int32_t md = 0;
        int64_t lp = -1;
        for (int64_t bk = static_cast<int64_t>(bef) - 1LL; bk >= 0LL; --bk) {
          if (s.p[bk] == ')') ++md;
          else if (s.p[bk] == '(') { --md; if (md == 0) { lp = bk; break; } }
        }
        if (lp < 0) continue;
        Str cty = s.slice(static_cast<uint32_t>(lp) + 1u, bef - 1u).trim();
        if (!cty.eq_c("int32_t") && !cty.eq_c("int32")) continue;
        uint32_t u_lp = static_cast<uint32_t>(lp);
        if (u_lp >= copied) {
          sb.push_str(a, s.slice(copied, u_lp));
          if (u_lp > 0u && is_word(s.p[u_lp - 1u])) sb.push_ch(a, ' ');
          sb.push_str(a, v);
          copied = pos + v.n;
          pos = copied - 1u;
          any_rep = true;
        }
      }
      if (any_rep) {
        sb.push_str(a, s.slice(copied, s.n));
        if (ctx.check_oom()) return;
        r.code = sb.view();
      }
    }
  }
}

static void run_reexec_safe_polish(
    StyleCtx& ctx,
    const AVec<StyleRec>& all_input_recs,
    StyleRec& sig_rec,
    const SigInfo& sig,
    AVec<StyleRec>& body,
    const StrSet& renamed_float_names) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  SigInfo cur_sig = parse_signature(a, sig_rec.code);
  const SigInfo& active_sig = cur_sig.valid ? cur_sig : sig;

  StrMap types{};
  StrMap arr_types{};
  StrMap arr_counts{};
  StrSet floats{};
  StrSet local_vars{};
  StrSet const_vars{};
  StrSet param_vars{};
  StrSet static_volatile_vars{};
  collect_const_vars_post(a, sig_rec.code, body, const_vars);

  for (uint32_t i = 0u; i < renamed_float_names.items.len; ++i) {
    if (!floats.add(a, renamed_float_names.items[i])) { ctx.oom = true; return; }
  }
  for (uint32_t i = 0u; i < active_sig.params.items.len; ++i) {
    Str k = active_sig.params.items[i].key;
    Str v = active_sig.params.items[i].val;
    if (!types.set(a, k, v)) { ctx.oom = true; return; }
    if (!local_vars.add(a, k)) { ctx.oom = true; return; }
    if (!param_vars.add(a, k)) { ctx.oom = true; return; }
    if (is_float_type(v)) {
      if (!floats.add(a, k)) { ctx.oom = true; return; }
    }
  }
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    if (r.is_decl()) {
      ParsedDecl d = parse_decl(r.code);
      if (d.valid) {
        if (!types.set(a, d.name, d.type)) { ctx.oom = true; return; }
        if (!local_vars.add(a, d.name)) { ctx.oom = true; return; }
        if (contains_word_post(r.code, str_c("static")) || contains_word_post(r.code, str_c("volatile"))) {
          if (!static_volatile_vars.add(a, d.name)) { ctx.oom = true; return; }
        }
        if (is_float_type(d.type)) {
          if (!floats.add(a, d.name)) { ctx.oom = true; return; }
        }
        continue;
      }
    }
    Str arr_t{nullptr, 0u}, arr_n{nullptr, 0u};
    Str decl_code = r.code.trim();
    if (decl_code.starts_with_c("_Alignas(")) {
      int32_t ac = match_paren(decl_code, 8u);
      if (ac > 8 && static_cast<uint32_t>(ac) + 1u < decl_code.n) {
        decl_code = decl_code.slice(static_cast<uint32_t>(ac) + 1u, decl_code.n).trim();
      }
    }
    if (match_array_decl_line(decl_code, arr_t, arr_n)) {
      if (!arr_types.set(a, arr_n, norm_type(a, arr_t))) { ctx.oom = true; return; }
      int32_t lb = decl_code.find_char('[');
      int32_t rb = (lb >= 0) ? match_bracket(decl_code, static_cast<uint32_t>(lb)) : -1;
      if (lb >= 0 && rb > lb + 1) {
        Str cnt_tok = decl_code.slice(static_cast<uint32_t>(lb) + 1u, static_cast<uint32_t>(rb)).trim();
        uint64_t cnt_val = 0ULL;
        if (parse_nonneg_u64_lit_post(cnt_tok, cnt_val) && cnt_val > 0ULL) {
          if (!arr_counts.set(a, arr_n, cnt_tok)) { ctx.oom = true; return; }
        }
      }
      continue;
    }
    collect_decl_line_types_post(a, r.code, types, arr_types, floats, local_vars);
    if (ctx.check_oom()) return;
  }

  // 1. Strip redundant casts on all live non-decl lines:
  //    (a) `(T *)(uintptr_t)expr` -> `(T *)expr`
  //    (b) `v = (uint32_t)(rhs);` -> `v = rhs;` for declared 32-bit int `v` & pure integer `rhs`
  //    (c) `(void *)x` -> `x` in non-variadic calls for non-const object ptr / local array / `&obj`
  //    (d) `(int32_t)v` / `(int)v` -> `v` for already-declared `int` / `int32_t` `v`
  StrSet decl_fn_names{};
  for (uint32_t ri = 0u; ri < all_input_recs.len; ++ri) {
    const StyleRec& ir = all_input_recs[ri];
    if (ir.removed() || ir.blank() || ir.indent != 0) continue;
    Str tr0 = ir.code.trim();
    int32_t lp0 = tr0.find_char('(');
    if (lp0 > 0) {
      uint32_t b0 = static_cast<uint32_t>(lp0);
      while (b0 > 0u && is_ws(tr0.p[b0 - 1u])) --b0;
      if (b0 > 0u && is_word(tr0.p[b0 - 1u])) {
        uint32_t s0 = b0;
        while (s0 > 0u && is_word(tr0.p[s0 - 1u])) --s0;
        Str fn0 = tr0.slice(s0, b0);
        if (!fn0.empty() && !is_keyword(fn0) && !is_type_word(fn0)) {
          if (!decl_fn_names.add(a, fn0)) { ctx.oom = true; return; }
        }
      }
    }
  }
  StrSet decl_fn_ptr_or_u64_ret{};
  {
    bool ret_oom = false;
    collect_decl_fn_ptr_or_u64_ret_r19_post(a, all_input_recs, decl_fn_ptr_or_u64_ret, ret_oom);
    if (ret_oom || ctx.check_oom()) { ctx.oom = true; return; }
  }
  for (uint32_t i = 0u; i < body.len; ++i) {
    StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    if (r.code.find_c("(uintptr_t)") >= 0) {
      Str next = strip_ptrcast_uintptr_post(a, r.code, types, arr_types, floats, &decl_fn_names, &decl_fn_ptr_or_u64_ret);
      if (ctx.check_oom()) return;
      if (!next.eq(r.code)) r.code = next;
    }
    if (r.is_decl()) continue;
    if (r.code.find_c("*(") >= 0 || r.code.find_c("* (") >= 0) {
      Str next = rewrite_aligned_arr_and_byte_ptr_derefs_post(a, r.code, types, arr_types);
      if (ctx.check_oom()) return;
      if (!next.eq(r.code)) r.code = next;
    }
    if (arr_types.items.len > 0u && (r.code.find_c("*(") >= 0 || r.code.find_c("* (") >= 0 || r.code.find_c("*)") >= 0)) {
      Str next = rewrite_arr_bulk_copy_to_memcpy_post(a, r.code, types, arr_types, arr_counts, const_vars);
      if (ctx.check_oom()) return;
      if (!next.eq(r.code)) r.code = next;
    }
    if (r.code.find_c("(uint32_t)") >= 0) {
      Str next = strip_assign_u32_cast_post(a, r.code, types, arr_types, floats);
      if (ctx.check_oom()) return;
      if (!next.eq(r.code)) r.code = next;
    }
    if (r.code.find_c("(void *)") >= 0 || r.code.find_c("(void*)") >= 0) {
      Str next = strip_reexec_call_void_ptr_post(a, r.code, types, arr_types, const_vars);
      if (ctx.check_oom()) return;
      if (!next.eq(r.code)) r.code = next;
    }
    if (r.code.find_c("(int32_t)") >= 0 || r.code.find_c("(int)") >= 0) {
      Str next = strip_redundant_i32_var_cast_post(a, r.code, types, arr_types);
      if (ctx.check_oom()) return;
      if (!next.eq(r.code)) r.code = next;
    }
  }

  // 2. Collect address-taken variables across body (including `&(v)`)
  StrSet addr_taken{};
  bool has_goto_or_label = false;
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    Str c = r.code;
    if (!r.is_decl() && (is_label_code(c) || starts_with_kw(c, "goto"))) {
      has_goto_or_label = true;
    }
    if (c.find_char('&') < 0) continue;
    for (uint32_t k = 0u; k < c.n; ++k) {
      if (c.p[k] != '&') continue;
      if (k + 1u < c.n && c.p[k + 1u] == '&') { ++k; continue; }
      uint32_t p = k + 1u;
      while (p < c.n && (is_ws(c.p[p]) || c.p[p] == '(')) ++p;
      if (p < c.n && is_ident_start(c.p[p])) {
        uint32_t ns = p;
        while (p < c.n && is_word(c.p[p])) ++p;
        uint32_t q = p;
        while (q < c.n && is_ws(c.p[q])) ++q;
        if (q >= c.n || (c.p[q] != '&' && c.p[q] != '=')) {
          if (!addr_taken.add(a, c.slice(ns, p))) { ctx.oom = true; return; }
        }
      }
    }
  }

  // 2.5. Strip dead return-value assignment on `v = (uintptr_t)(memcpy|memmove|memset)(...);`
  //      when `v` is a non-param, non-static/volatile, non-addr-taken local with 0 reads after line `i`
  //      (and not read earlier in an enclosing loop).
  {
    auto match_mem_call_rhs = [&](Str rhs) -> Str {
      Str t = rhs.trim();
      if (t.starts_with_c("(uintptr_t)")) {
        t = t.slice(11u, t.n).trim();
      }
      if (!(t.starts_with_c("memcpy") || t.starts_with_c("memmove") || t.starts_with_c("memset"))) {
        return Str{nullptr, 0u};
      }
      uint32_t fn_len = t.starts_with_c("memmove") ? 7u : 6u;
      uint32_t p = fn_len;
      while (p < t.n && is_ws(t.p[p])) ++p;
      if (p >= t.n || t.p[p] != '(') return Str{nullptr, 0u};
      int32_t cp = match_paren(t, p);
      if (cp < 0 || static_cast<uint32_t>(cp) + 1u != t.n) return Str{nullptr, 0u};
      return t;
    };

    for (uint32_t i = 0u; i < body.len; ++i) {
      StyleRec& r = body[i];
      if (r.removed() || r.blank() || r.is_decl()) continue;
      Str tr = r.code.trim();
      if (tr.find_char('{') >= 0 || tr.find_char('}') >= 0) continue;
      if (is_label_code(tr) || starts_with_kw(tr, "case") || starts_with_kw(tr, "default")) continue;
      AssignPair ap = c_parse_assign(tr);
      if (!ap.valid) continue;
      Str v = ap.lhs;
      if (!local_vars.has(v) || param_vars.has(v) || static_volatile_vars.has(v) || addr_taken.has(v)) continue;
      if (v.starts_with_c("global_") || v.starts_with_c("g_") || v.eq_c("sp") || v.starts_with_c("__")) continue;
      Str call_expr = match_mem_call_rhs(ap.rhs);
      if (call_expr.empty()) continue;

      // Check enclosing loops: if inside a loop (or any goto/label CFG), `v` must not appear before `i`
      bool read_in_loop = false;
      if (has_goto_or_label) {
        for (uint32_t li = 0u; li < i; ++li) {
          const StyleRec& lr = body[li];
          if (lr.removed() || lr.blank()) continue;
          if (lr.is_decl()) {
            ParsedDecl pd = parse_decl(lr.code);
            if (pd.valid && pd.name.eq(v) && (!pd.has_init || !contains_word_post(pd.init, v))) continue;
          }
          if (contains_word_post(lr.code, v)) {
            read_in_loop = true;
            break;
          }
        }
      } else if (i > 0u) {
        uint8_t cur_ind = r.indent;
        for (int64_t bi = static_cast<int64_t>(i) - 1LL; bi >= 0LL; --bi) {
          const StyleRec& br = body[static_cast<uint32_t>(bi)];
          if (br.removed() || br.blank()) continue;
          if (br.indent < cur_ind) {
            Str btr = br.code.trim();
            if (starts_with_kw(btr, "while") || starts_with_kw(btr, "for") || starts_with_kw(btr, "do")) {
              for (uint32_t li = static_cast<uint32_t>(bi); li < i; ++li) {
                if (!body[li].removed() && !body[li].blank() && contains_word_post(body[li].code, v)) {
                  read_in_loop = true;
                  break;
                }
              }
              if (read_in_loop) break;
            }
            cur_ind = br.indent;
          }
        }
      }
      if (read_in_loop) continue;

      // Check all lines after `i`: `v` must have 0 reads (either never appears, or is
      // unconditionally overwritten at same/outer structured indent before any read).
      bool live_after = false;
      for (uint32_t k = i + 1u; k < body.len; ++k) {
        const StyleRec& kr = body[k];
        if (kr.removed() || kr.blank()) continue;
        if (!contains_word_post(kr.code, v)) continue;
        if (!has_goto_or_label && kr.indent <= r.indent) {
          // Allow unconditional plain overwrite `v = rhs;` when `rhs` does not read `v`
          // and no branch/control flow intervenes in (i, k).
          AssignPair kap = c_parse_assign(kr.code.trim());
          if (kap.valid && kap.lhs.eq(v) && !contains_word_post(kap.rhs, v)) {
            bool ctrl_between = false;
            for (uint32_t m = i + 1u; m < k; ++m) {
              const StyleRec& mr = body[m];
              if (mr.removed() || mr.blank()) continue;
              if (mr.indent < r.indent || mr.code.find_char('{') >= 0 || mr.code.find_char('}') >= 0 ||
                  starts_with_kw(mr.code.trim(), "return") || starts_with_kw(mr.code.trim(), "break") ||
                  starts_with_kw(mr.code.trim(), "continue") || starts_with_kw(mr.code.trim(), "if") ||
                  starts_with_kw(mr.code.trim(), "else")) {
                ctrl_between = true;
                break;
              }
            }
            if (!ctrl_between) break;
          }
        }
        live_after = true;
        break;
      }
      if (live_after) continue;

      StrBuf nsb{};
      if (!nsb.push_str(a, call_expr) || !nsb.push_ch(a, ';')) { ctx.oom = true; return; }
      r.code = nsb.view();
    }
  }

  // 2.6. Dead `(uintptr_t)__hexlitN__` / `(uintptr_t)&global_XXXX` store elimination (reexecutable mode)
  {
    auto is_uptr_const_addr = [&](const StyleRec& rec, Str rhs_t) -> bool {
      if (rhs_t.empty() || rhs_t.p[0] != '(') return false;
      uint32_t p = 1u;
      while (p < rhs_t.n && is_ws(rhs_t.p[p])) ++p;
      if (p + 9u > rhs_t.n || !bytes_eq(rhs_t.p + p, "uintptr_t", 9u)) return false;
      p += 9u;
      while (p < rhs_t.n && is_ws(rhs_t.p[p])) ++p;
      if (p >= rhs_t.n || rhs_t.p[p] != ')') return false;
      ++p;
      while (p < rhs_t.n && is_ws(rhs_t.p[p])) ++p;
      Str rest = rhs_t.slice(p, rhs_t.n);
      if (rest.empty()) return false;
      if (rest.starts_with_c("__hexlit") && rest.n >= 11u &&
          rest.p[rest.n - 2u] == '_' && rest.p[rest.n - 1u] == '_') {
        uint32_t d_st = 8u;
        uint32_t d_end = rest.n - 2u;
        if (d_end > d_st) {
          uint64_t lit_idx = 0ULL;
          for (uint32_t k = d_st; k < d_end; ++k) {
            if (!is_digit(rest.p[k])) return false;
            lit_idx = lit_idx * 10ULL + static_cast<uint64_t>(rest.p[k] - '0');
          }
          if (lit_idx < rec.lit_count &&
              (rec.lit_start + lit_idx) < ctx.lits_pool.len &&
              ctx.lits_pool[rec.lit_start + static_cast<uint32_t>(lit_idx)].starts_with_c("\"")) {
            return true;
          }
        }
      } else if (rest.p[0] == '&') {
        uint32_t gp = 1u;
        while (gp < rest.n && is_ws(rest.p[gp])) ++gp;
        Str g_tok = rest.slice(gp, rest.n);
        if (g_tok.starts_with_c("global_") && g_tok.n > 7u) {
          for (uint32_t k = 7u; k < g_tok.n; ++k) {
            if (!is_hex(g_tok.p[k])) return false;
          }
          return true;
        }
      }
      return false;
    };

    for (uint32_t i = 0u; i < body.len; ++i) {
      StyleRec& r = body[i];
      if (r.removed() || r.blank()) continue;
      Str tr = r.code.trim();
      if (tr.find_c("(uintptr_t)") < 0) continue;

      bool is_decl_start = false;
      Str v{nullptr, 0u};
      Str rhs_t{nullptr, 0u};
      Str decl_ty{nullptr, 0u};

      ParsedDecl pd_try{};
      bool is_decl_rec = r.is_decl();
      if (!is_decl_rec && tr.find_char(',') < 0) {
        pd_try = parse_decl(tr);
        if (pd_try.valid) is_decl_rec = true;
      }
      if (is_decl_rec) {
        if (r.indent != ctx.body_indent || tr.find_char(',') >= 0 ||
            contains_word_post(tr, str_c("const")) ||
            contains_word_post(tr, str_c("static")) ||
            contains_word_post(tr, str_c("volatile"))) {
          continue;
        }
        ParsedDecl pd = pd_try.valid ? pd_try : parse_decl(tr);
        if (!pd.valid || pd.is_array || !pd.has_init || pd.type.find_char('*') >= 0) continue;
        is_decl_start = true;
        v = pd.name;
        rhs_t = pd.init.trim();
        decl_ty = pd.type.trim();
      } else {
        if (starts_with_kw(tr, "for") || tr.find_char('{') >= 0 || tr.find_char('}') >= 0 ||
            is_label_code(tr) || starts_with_kw(tr, "case") || starts_with_kw(tr, "default")) {
          continue;
        }
        AssignPair ap = c_parse_assign(tr);
        if (!ap.valid) continue;
        v = ap.lhs;
        rhs_t = ap.rhs.trim();
      }

      if (!local_vars.has(v) || param_vars.has(v) || static_volatile_vars.has(v) || addr_taken.has(v)) continue;
      if (v.starts_with_c("global_") || v.starts_with_c("g_") || v.eq_c("sp") || v.starts_with_c("__")) continue;
      if (!is_uptr_const_addr(r, rhs_t)) continue;

      if (!is_decl_start) {
        const StyleRec* prev_live = nullptr;
        for (int64_t pi = static_cast<int64_t>(i) - 1LL; pi >= 0LL; --pi) {
          const StyleRec& pr = body[static_cast<uint32_t>(pi)];
          if (!pr.removed() && !pr.blank()) { prev_live = &pr; break; }
        }
        if (prev_live && is_braceless_head(prev_live->code)) continue;

        const StyleRec* next_live = nullptr;
        for (uint32_t ni = i + 1u; ni < body.len; ++ni) {
          if (!body[ni].removed() && !body[ni].blank()) { next_live = &body[ni]; break; }
        }
        if (prev_live && next_live && next_live->code.trim().eq_c("}") &&
            (is_label_code(prev_live->code) || starts_with_kw(prev_live->code, "case") ||
             starts_with_kw(prev_live->code, "default"))) {
          continue;
        }
      }

      bool dead = false;
      for (uint32_t k = i + 1u; k < body.len; ++k) {
        const StyleRec& nr = body[k];
        if (nr.removed() || nr.blank()) continue;
        if (nr.indent != r.indent) break;
        Str nt = nr.code.trim();
        if (nr.is_decl()) {
          if (c_count_ident(nt, v) > 0u) break;
          continue;
        }
        if (starts_with_kw(nt, "for")) {
          uint32_t fp = 3u;
          while (fp < nt.n && is_ws(nt.p[fp])) ++fp;
          if (fp < nt.n && nt.p[fp] == '(') {
            int32_t semi = -1;
            int32_t pd = 0;
            for (uint32_t m = fp + 1u; m < nt.n; ++m) {
              if (nt.p[m] == '(') ++pd;
              else if (nt.p[m] == ')') { if (pd == 0) break; --pd; }
              else if (pd == 0 && nt.p[m] == ';') { semi = static_cast<int32_t>(m); break; }
            }
            if (semi > static_cast<int32_t>(fp + 1u)) {
              Str init_cl = nt.slice(fp + 1u, static_cast<uint32_t>(semi)).trim();
              if (init_cl.find_char(',') < 0 && init_cl.find_c("++") < 0 && init_cl.find_c("--") < 0) {
                int32_t eqp = init_cl.find_char('=');
                if (eqp > 0 && (eqp + 1 >= static_cast<int32_t>(init_cl.n) || init_cl.p[eqp + 1] != '=')) {
                  char prev_c = init_cl.p[static_cast<uint32_t>(eqp) - 1u];
                  bool compound_op = (prev_c == '+' || prev_c == '-' || prev_c == '*' || prev_c == '/' ||
                                      prev_c == '%' || prev_c == '&' || prev_c == '|' || prev_c == '^' ||
                                      prev_c == '!' || prev_c == '<' || prev_c == '>');
                  if (!compound_op) {
                    Str ilhs = init_cl.slice(0u, static_cast<uint32_t>(eqp)).trim();
                    Str irhs = init_cl.slice(static_cast<uint32_t>(eqp) + 1u, init_cl.n).trim();
                    if (ilhs.eq(v) && c_count_ident(irhs, v) == 0u) {
                      dead = true;
                    }
                  }
                }
              }
            }
          }
          break;
        }
        if (nt.find_char('{') >= 0 || nt.find_char('}') >= 0 ||
            is_label_code(nt) || starts_with_kw(nt, "case") || starts_with_kw(nt, "default") ||
            starts_with_kw(nt, "if") || starts_with_kw(nt, "else") ||
            starts_with_kw(nt, "while") || starts_with_kw(nt, "do") || starts_with_kw(nt, "switch") ||
            starts_with_kw(nt, "goto") || starts_with_kw(nt, "return") ||
            starts_with_kw(nt, "break") || starts_with_kw(nt, "continue") ||
            starts_with_kw(nt, "try") || starts_with_kw(nt, "catch") ||
            starts_with_kw(nt, "__try") || starts_with_kw(nt, "__except") ||
            starts_with_kw(nt, "__finally") || starts_with_kw(nt, "setjmp") ||
            starts_with_kw(nt, "longjmp")) {
          break;
        }
        AssignPair nap = c_parse_assign(nt);
        if (nap.valid && nap.lhs.eq(v)) {
          if (nt.find_c("++") < 0 && nt.find_c("--") < 0 && c_count_ident(nap.rhs, v) == 0u) {
            dead = true;
          }
          break;
        }
        if (c_count_ident(nt, v) > 0u) break;
      }
      if (dead) {
        if (is_decl_start) {
          StrBuf dsb{};
          dsb.push_str(a, decl_ty);
          dsb.push_ch(a, ' ');
          dsb.push_str(a, v);
          dsb.push_ch(a, ';');
          if (ctx.check_oom()) return;
          r.code = dsb.view();
          r.lit_start = 0u;
          r.lit_count = 0u;
        } else {
          r.set_removed(true);
        }
      }
    }
  }

  // 3. Safe immediate single-use forward substitution (up to 2 passes)
  Str ret_norm = active_sig.ret.n > 0u ? norm_type(a, active_sig.ret) : Str{nullptr, 0u};
  for (uint32_t pass = 0u; pass < 2u; ++pass) {
    if (ctx.check_oom()) return;
    bool touched = false;
    AVec<uint32_t> cur{};
    for (uint32_t i = 0u; i < body.len; ++i) {
      if (!body[i].removed() && !body[i].blank() && !body[i].is_decl()) {
        if (!cur.push(a, i)) { ctx.oom = true; return; }
      }
    }
    for (uint32_t i = 0u; i + 1u < cur.len; ++i) {
      StyleRec& r1 = body[cur[i]];
      StyleRec& r2 = body[cur[i + 1u]];
      if (r1.removed() || r2.removed()) continue;
      if (r1.indent != r2.indent) continue;
      if (i > 0u && is_braceless_head(body[cur[i - 1u]].code)) continue;
      // No label/case/default/{/} on r1 or between r1 and r2
      if (is_label_code(r1.code) || starts_with_kw(r1.code, "case") || starts_with_kw(r1.code, "default")) continue;
      if (r1.code.find_char('{') >= 0 || r1.code.find_char('}') >= 0) continue;

      AssignPair ap = c_parse_assign(r1.code);
      if (!ap.valid) continue;
      Str v = ap.lhs;
      if (!local_vars.has(v) || addr_taken.has(v)) continue;
      if (v.starts_with_c("global_") || v.starts_with_c("g_") || v.eq_c("sp") || v.starts_with_c("__")) continue;

      // Pattern A: `v = pure_expr; return v;` -> `return pure_expr;`
      Str ret_e{nullptr, 0u};
      if (match_return_expr(r2.code, ret_e) && ret_e.eq(v) && c_is_pure_expr(ap.rhs)) {
        Str vt = types.get(v);
        bool ret_type_ok = (vt.n > 0u && ret_norm.n > 0u && c_same_type(norm_type(a, vt), ret_norm));
        if (ret_type_ok) {
          AVec<Str> parts{};
          if (split_top(a, ap.rhs, ',', parts) && parts.len == 1u) {
            Str rhs_s = (r1.lit_count > 0u && r2.lit_count > 0u)
                            ? shift_hexlit_indices(a, ap.rhs, r2.lit_count)
                            : ap.rhs;
            Str rc = str_concat3(a, str_c("return "), rhs_s, str_c(";"));
            if (ctx.check_oom()) return;
            r2.code = rc;
            if (r1.lit_count > 0u && !append_lits_from(ctx, r2, r1)) return;
            r1.set_removed(true);
            touched = true;
            continue;
          }
        }
      }

      // Pattern B: `t = x + 1u; x = t;` -> `++x;` (same unsigned integer type, t dead after)
      if (r1.lit_count == 0u && is_simple_stmt_post(r2)) {
        AssignPair ap2 = c_parse_assign(r2.code);
        if (ap2.valid && ap2.rhs.eq(v) && !ap2.lhs.eq(v) && match_x_plus_one_expr(ap.rhs, ap2.lhs)) {
          Str vt = types.get(v);
          Str xt = types.get(ap2.lhs);
          uint32_t vi = c_int_info(strip_qual_prefix_post(vt));
          uint32_t xi = c_int_info(strip_qual_prefix_post(xt));
          if (vi != 0u && xi != 0u && !c_int_signed(vi) && !c_int_signed(xi) &&
              c_int_width(vi) == c_int_width(xi) &&
              c_count_ident(ap.rhs, v) == 0u &&
              is_dead_after_loop_safe(ctx, body, cur, i, i + 1u, v, ctx.body_indent, has_goto_or_label)) {
            Str inc = str_concat3(a, str_c("++"), ap2.lhs, str_c(";"));
            if (ctx.check_oom()) return;
            r2.code = inc;
            r1.set_removed(true);
            touched = true;
            continue;
          }
        }
      }

      // Pattern C: `v = IMM; if (a == v)` -> `if (a == IMM)` (IMM fits v's type without truncation/sign change, v dead after)
      if (r1.lit_count == 0u && starts_with_kw(r2.code, "if")) {
        Str vt = types.get(v);
        uint32_t vi = c_int_info(strip_qual_prefix_post(vt));
        bool is_neg = false;
        uint64_t mag = 0ULL;
        Str pref{nullptr, 0u}, suff{nullptr, 0u};
        if (vi != 0u &&
            parse_signed_int_imm_fitting_type(ap.rhs, vi, is_neg, mag) &&
            match_simple_if_eq_v(r2.code, v, pref, suff) &&
            is_dead_after_loop_safe(ctx, body, cur, i, i + 1u, v, ctx.body_indent, has_goto_or_label)) {
          (void)is_neg;
          (void)mag;
          Str new_if = str_concat3(a, pref, ap.rhs.trim(), suff);
          if (ctx.check_oom()) return;
          r2.code = new_if;
          r1.set_removed(true);
          touched = true;
          continue;
        }
      }
    }
    if (!touched) break;
  }

  // 4. Reexecutable C11 guard: `__builtin_alloca(...)` returns `void *`; when assigned
  //    directly to a declared non-pointer integer scalar, restore `(uintptr_t)` cast.
  if (ctx.reexecutable()) {
    for (uint32_t i = 0u; i < body.len; ++i) {
      StyleRec& r = body[i];
      if (r.removed() || r.blank() || r.is_decl()) continue;
      if (r.code.find_c("__builtin_alloca(") < 0) continue;
      AssignPair ap = c_parse_assign(r.code.trim());
      if (!ap.valid || !is_ident_exact(ap.lhs) || arr_types.has(ap.lhs)) continue;
      Str rhs = ap.rhs.trim();
      if (!rhs.starts_with_c("__builtin_alloca(")) continue;
      if (match_paren(rhs, 16u) != static_cast<int32_t>(rhs.n - 1u)) continue;
      Str vt = types.get(ap.lhs);
      if (vt.empty() || vt.find_char('*') >= 0 || vt.find_char('[') >= 0 || is_float_type(vt)) continue;
      Str vtc = strip_qual_prefix_post(vt);
      if (!is_64bit_int_type_post(vtc) && c_int_info(vtc) == 0u) continue;
      StrBuf sb{};
      if (!sb.push_str(a, ap.lhs) || !sb.push_c(a, " = (uintptr_t)") ||
          !sb.push_str(a, rhs) || !sb.push_ch(a, ';')) {
        ctx.oom = true;
        return;
      }
      r.code = sb.view();
    }
  }

  // Round 11 Lane 2 & Round 13: Post-polish cast reductions (after rewritePointers & ida_expr_tidy/narrow)
  strip_redundant_void_ptr_call_args_post(ctx, active_sig, body);
  if (ctx.check_oom()) return;
  strip_redundant_u32_i32_casts_post(ctx, active_sig, body, floats);
  if (ctx.check_oom()) return;
  strip_redundant_u32_expr_casts_post(ctx, active_sig, body);
  if (ctx.check_oom()) return;
  strip_redundant_u64_casts_post(ctx, active_sig, body);
  if (ctx.check_oom()) return;
  repromote_stack_buf_typed_access_post(ctx, active_sig, body);
  if (ctx.check_oom()) return;
  if (ctx.reexecutable()) {
    add_u64_param_32bit_shadows_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    strip_dead_u32_assign_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    strip_redundant_size_t_call_args_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    promote_u64_to_u32_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    promote_u32_to_i32_signed_cmp_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    strip_ring_low32_u32_assign_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    promote_u64_ptr_locals_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    strip_redundant_void_ptr_call_args_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    strip_redundant_same_scalar_decl_init_post(ctx, active_sig, body);
  }
}


// =====================================================================
// Round 20 Components 4, 3, 2:
//   C4: strip_known_u32_cast_post (0 lines added)
//   C3: shadow_rw_u64_param_to_u32_post
//   C2: alias_u64_scalar32_post
// =====================================================================
static bool has_postfix_after_r20_post(Str s, uint32_t pos) {
  while (pos < s.n && is_ws(s.p[pos])) ++pos;
  if (pos >= s.n) return false;
  char c = s.p[pos];
  if (c == '(' || c == '[' || c == '.') return true;
  if (pos + 1u < s.n && ((c == '-' && s.p[pos + 1u] == '>') ||
                         (c == '+' && s.p[pos + 1u] == '+') ||
                         (c == '-' && s.p[pos + 1u] == '-'))) {
    return true;
  }
  return false;
}

static bool is_r20_left_cmp_delim(Str s, uint32_t pos) {
  uint32_t b = pos;
  while (b > 0u && is_ws(s.p[b - 1u])) --b;
  if (b == 0u) return true;
  char c = s.p[b - 1u];
  if (c == '(' || c == '?' || c == ':' || c == ',' || c == ';') return true;
  if (c == '=' && (b < 2u || (s.p[b - 2u] != '=' && s.p[b - 2u] != '!' &&
                               s.p[b - 2u] != '<' && s.p[b - 2u] != '>' &&
                               s.p[b - 2u] != '+' && s.p[b - 2u] != '-' &&
                               s.p[b - 2u] != '*' && s.p[b - 2u] != '/' &&
                               s.p[b - 2u] != '%' && s.p[b - 2u] != '&' &&
                               s.p[b - 2u] != '|' && s.p[b - 2u] != '^'))) {
    return true;
  }
  if (b >= 2u && ((s.p[b - 2u] == '&' && c == '&') || (s.p[b - 2u] == '|' && c == '|'))) return true;
  if (is_word(c)) {
    uint32_t ws = b;
    while (ws > 0u && is_word(s.p[ws - 1u])) --ws;
    Str kw = s.slice(ws, b);
    if (kw.eq_c("return")) return true;
  }
  return false;
}

static bool is_r20_right_cmp_delim(Str s, uint32_t pos) {
  uint32_t a = pos;
  while (a < s.n && is_ws(s.p[a])) ++a;
  if (a >= s.n) return true;
  char c = s.p[a];
  if (c == ')' || c == ';' || c == ',' || c == '?' || c == ':' || c == ']' || c == '}') return true;
  if (a + 1u < s.n && ((c == '&' && s.p[a + 1u] == '&') || (c == '|' && s.p[a + 1u] == '|'))) return true;
  if (c == '/' && a + 1u < s.n && (s.p[a + 1u] == '/' || s.p[a + 1u] == '*')) return true;
  return false;
}

static bool parse_r20_nonneg_int_lit_at(
    Str s, uint32_t start, bool allow_ul_suffix, uint64_t max_val,
    uint32_t& out_end, uint64_t& out_val) {
  uint32_t p = start;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || !is_digit(s.p[p])) return false;
  uint32_t lit_start = p;
  if (s.p[p] == '0' && p + 1u < s.n && (s.p[p + 1u] == 'x' || s.p[p + 1u] == 'X')) {
    p += 2u;
    if (p >= s.n || !is_hex(s.p[p])) return false;
    while (p < s.n && is_hex(s.p[p])) ++p;
  } else {
    while (p < s.n && is_digit(s.p[p])) ++p;
  }
  if (p < s.n && (s.p[p] == '.' || s.p[p] == 'e' || s.p[p] == 'E' || s.p[p] == 'p' || s.p[p] == 'P')) {
    return false;
  }
  uint32_t num_end = p;
  while (p < s.n && (s.p[p] == 'u' || s.p[p] == 'U' || s.p[p] == 'l' || s.p[p] == 'L')) {
    if (!allow_ul_suffix) return false;
    ++p;
  }
  if (p < s.n && (is_word(s.p[p]) || s.p[p] == '.')) return false;
  uint64_t val = 0ULL;
  if (!parse_nonneg_u64_lit_post(s.slice(lit_start, num_end), val)) return false;
  if (val > max_val) return false;
  out_end = p;
  out_val = val;
  return true;
}

static bool is_whole_u32_rhs_r20_post(
    Str rhs, const StrMap& types, const StrSet& floats, const StrSet& ambiguous, const StrSet& ptr_arr) {
  Str t = rhs.trim();
  while (t.n >= 2u && t.p[0] == '(' && find_matching_rparen_r14_post(t, 0u) == static_cast<int32_t>(t.n - 1u)) {
    t = t.slice(1u, t.n - 1u).trim();
  }
  if (t.empty()) return false;
  if (is_ident_exact(t)) {
    if (floats.has(t) || ambiguous.has(t) || ptr_arr.has(t)) return false;
    Str vt = types.get(t);
    Str nvt = strip_qual_prefix_post(vt);
    return nvt.eq_c("uint32_t") || nvt.eq_c("uint32") || nvt.eq_c("unsigned int") ||
           nvt.eq_c("uint16_t") || nvt.eq_c("uint16") || nvt.eq_c("unsigned short") ||
           nvt.eq_c("uint8_t") || nvt.eq_c("uint8") || nvt.eq_c("unsigned char");
  }
  uint64_t lit_v = 0ULL;
  if (parse_nonneg_u64_lit_post(t, lit_v) && lit_v <= 0xFFFFFFFFULL) return true;
  if (t.starts_with_c("(uint32_t)") || t.starts_with_c("(uint32)")) {
    uint32_t off = t.starts_with_c("(uint32_t)") ? 10u : 8u;
    Str rest = t.slice(off, t.n).trim();
    if (rest.empty()) return false;
    if (rest.p[0] == '(') {
      return find_matching_rparen_r14_post(rest, 0u) == static_cast<int32_t>(rest.n - 1u);
    }
    if (is_ident_exact(rest)) return true;
    uint64_t lv2 = 0ULL;
    if (parse_nonneg_u64_lit_post(rest, lv2)) return true;
    return false;
  }
  if (t.starts_with_c("*(uint32_t *)") || t.starts_with_c("*(uint32 *)")) {
    uint32_t off = t.starts_with_c("*(uint32_t *)") ? 13u : 11u;
    Str rest = t.slice(off, t.n).trim();
    if (rest.empty()) return false;
    if (is_ident_exact(rest)) return true;
    if (rest.p[0] == '(' && find_matching_rparen_r14_post(rest, 0u) == static_cast<int32_t>(rest.n - 1u)) return true;
  }
  return false;
}

static bool has_var_mutation_r20_post(Str s, Str v) {
  for (uint32_t pos = 0u; pos + v.n <= s.n; ++pos) {
    char ch = s.p[pos];
    if (ch == '"' || ch == '\'') {
      char q = ch; ++pos;
      while (pos < s.n && s.p[pos] != q) { if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos; ++pos; }
      continue;
    }
    if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '/') break;
    if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '*') {
      pos += 2u;
      while (pos + 1u < s.n && !(s.p[pos] == '*' && s.p[pos + 1u] == '/')) ++pos;
      ++pos;
      continue;
    }
    if (s.p[pos] != v.p[0] || !bytes_eq(s.p + pos, v.p, v.n)) continue;
    if ((pos > 0u && is_word(s.p[pos - 1u])) || (pos + v.n < s.n && is_word(s.p[pos + v.n]))) continue;
    uint32_t bef = pos;
    while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
    if (bef > 0u && (s.p[bef - 1u] == '.' || (bef >= 2u && s.p[bef - 2u] == '-' && s.p[bef - 1u] == '>'))) continue;
    uint32_t aft = pos + v.n;
    while (aft < s.n && is_ws(s.p[aft])) ++aft;
    if (bef >= 2u && ((s.p[bef - 2u] == '+' && s.p[bef - 1u] == '+') || (s.p[bef - 2u] == '-' && s.p[bef - 1u] == '-'))) return true;
    if (aft + 1u < s.n && ((s.p[aft] == '+' && s.p[aft + 1u] == '+') || (s.p[aft] == '-' && s.p[aft + 1u] == '-'))) return true;
    if (aft < s.n && s.p[aft] == '=' && (aft + 1u >= s.n || s.p[aft + 1u] != '=')) return true;
    if (aft + 1u < s.n && s.p[aft + 1u] == '=' &&
        (s.p[aft] == '+' || s.p[aft] == '-' || s.p[aft] == '*' || s.p[aft] == '/' ||
         s.p[aft] == '%' || s.p[aft] == '&' || s.p[aft] == '|' || s.p[aft] == '^')) return true;
    if (aft + 2u < s.n && s.p[aft + 2u] == '=' &&
        ((s.p[aft] == '<' && s.p[aft + 1u] == '<') || (s.p[aft] == '>' && s.p[aft + 1u] == '>'))) return true;
  }
  return false;
}

static void collect_dup_decls_r20_post(
    VolatileArena& a, const SigInfo& sig, const AVec<StyleRec>& body, StrSet& out_seen, StrSet& out_dup, bool& oom) {
  for (uint32_t pi = 0u; pi < sig.params.items.len; ++pi) {
    Str pk = sig.params.items[pi].key;
    if (is_ident_exact(pk) && !out_seen.add(a, pk)) { oom = true; return; }
  }
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    Str rc = r.code.trim();
    Str at_d{nullptr, 0u}, an_d{nullptr, 0u};
    if (match_array_decl_line(rc, at_d, an_d) && is_ident_exact(an_d)) {
      if (out_seen.has(an_d)) { if (!out_dup.add(a, an_d)) { oom = true; return; } }
      else if (!out_seen.add(a, an_d)) { oom = true; return; }
      continue;
    }
    if (!r.is_decl()) continue;
    bool has_top_comma = false;
    for (uint32_t k = 0u, dp = 0u; k < rc.n; ++k) {
      if (rc.p[k] == '(' || rc.p[k] == '[') ++dp;
      else if (rc.p[k] == ')' || rc.p[k] == ']') --dp;
      else if (dp == 0u && rc.p[k] == ',') { has_top_comma = true; break; }
    }
    if (has_top_comma) {
      Str mbase{}, mcmt{};
      AVec<MultiDeclItemR15> mitems{};
      bool mexcl = false;
      if (parse_multi_decl_r15_post(a, r.code, mbase, mitems, mcmt, mexcl, oom)) {
        for (uint32_t ii = 0u; ii < mitems.len; ++ii) {
          Str nm = mitems[ii].name;
          if (out_seen.has(nm)) { if (!out_dup.add(a, nm)) { oom = true; return; } }
          else { if (!out_seen.add(a, nm)) { oom = true; return; } }
        }
      } else if (oom) return;
    } else {
      ParsedDecl pd = parse_decl(rc);
      if (pd.valid && is_ident_exact(pd.name)) {
        if (out_seen.has(pd.name)) { if (!out_dup.add(a, pd.name)) { oom = true; return; } }
        else { if (!out_seen.add(a, pd.name)) { oom = true; return; } }
      }
    }
  }
}

// Round 20 Component 4: Strip redundant `(uint32_t)v <cmp> K` when straight-line dataflow proves
// `v` (uint64/uint64_t) currently holds a value in [0, 0xFFFFFFFF].
static void strip_known_u32_cast_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom() || ctx.over_budget(body.len)) return;

  StrMap types{};
  StrMap arr_types{};
  StrSet floats{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  StrSet static_volatile{};
  StrSet addr_taken{};
  StrSet decl_seen{};
  StrSet dup_decls{};

  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    if (is_float_type(sig.params.items[i].val)) {
      if (!floats.add(a, sig.params.items[i].key)) { ctx.oom = true; return; }
    }
  }
  bool oom = false;
  collect_var_types_r11_post(a, sig, body, types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }
  collect_addr_taken_and_sv_r14_post(a, body, static_volatile, addr_taken, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }
  collect_dup_decls_r20_post(a, sig, body, decl_seen, dup_decls, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    Str arr_t{nullptr, 0u}, arr_n{nullptr, 0u};
    if (match_array_decl_line(r.code.trim(), arr_t, arr_n)) {
      if (!arr_types.set(a, arr_n, norm_type(a, arr_t))) { ctx.oom = true; return; }
    }
  }

  auto is_elig_u64_var = [&](Str v) -> bool {
    if (!is_ident_exact(v)) return false;
    if (addr_taken.has(v) || static_volatile.has(v) || ambiguous.has(v) ||
        ptr_arr.has(v) || arr_types.has(v) || floats.has(v) || dup_decls.has(v) ||
        v.starts_with_c("global_") || v.starts_with_c("g_")) {
      return false;
    }
    return is_u64_exact_type_r11_post(types.get(v));
  };

  AVec<Str> known_u32{};
  auto known_has = [&](Str v) -> bool {
    for (uint32_t i = 0u; i < known_u32.len; ++i) if (known_u32[i].eq(v)) return true;
    return false;
  };
  auto known_add = [&](Str v) -> bool {
    if (known_has(v)) return true;
    if (!known_u32.push(a, v)) { ctx.oom = true; return false; }
    return true;
  };
  auto known_remove = [&](Str v) {
    for (uint32_t i = 0u; i < known_u32.len; ++i) {
      if (known_u32[i].eq(v)) {
        known_u32[i] = known_u32[known_u32.len - 1u];
        --known_u32.len;
        return;
      }
    }
  };

  bool prev_is_braceless = false;
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    if (ctx.check_oom()) return;
    StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    Str rc = r.code.trim();

    bool clears_before = rc.starts_with_c("}") || is_label_code(rc) ||
                         starts_with_kw(rc, "else") || starts_with_kw(rc, "case") ||
                         starts_with_kw(rc, "default") || starts_with_kw(rc, "for") ||
                         starts_with_kw(rc, "while") || starts_with_kw(rc, "do") ||
                         starts_with_kw(rc, "switch") || starts_with_kw(rc, "goto");
    if (clears_before) known_u32.len = 0u;

    if (known_u32.len > 0u && !r.is_decl() && r.code.find_c("(uint32_t)") >= 0) {
      Str s = r.code;
      AssignPair ap_line = c_parse_assign(rc);
      StrBuf sb{};
      bool any_rep = false;
      uint32_t copied = 0u;
      for (uint32_t pos = 0u; pos + 10u < s.n; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch; ++pos;
          while (pos < s.n && s.p[pos] != q) { if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos; ++pos; }
          continue;
        }
        if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '/') break;
        if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '*') {
          pos += 2u;
          while (pos + 1u < s.n && !(s.p[pos] == '*' && s.p[pos + 1u] == '/')) ++pos;
          ++pos;
          continue;
        }
        if (ch != '(' || !bytes_eq(s.p + pos, "(uint32_t)", 10u)) continue;
        if (!is_r20_left_cmp_delim(s, pos)) continue;
        if (is_in_sizeof_r14_post(s, pos) || is_in_variadic_call_arg_r14_post(s, pos)) continue;
        uint32_t vp = pos + 10u;
        while (vp < s.n && is_ws(s.p[vp])) ++vp;
        if (vp >= s.n || !is_word(s.p[vp]) || is_digit(s.p[vp])) continue;
        uint32_t ve = vp;
        while (ve < s.n && is_word(s.p[ve])) ++ve;
        Str vn = s.slice(vp, ve);
        if (!known_has(vn)) continue;
        bool safe_ov = ap_line.valid && ap_line.lhs.eq(vn) && !has_var_mutation_r20_post(ap_line.rhs, vn);
        if (!safe_ov && has_var_mutation_r20_post(s, vn)) continue;
        if (has_postfix_after_r20_post(s, ve)) continue;
        uint32_t op_p = ve;
        while (op_p < s.n && is_ws(s.p[op_p])) ++op_p;
        uint32_t op_end = op_p;
        if (op_p + 1u < s.n && ((s.p[op_p] == '=' && s.p[op_p + 1u] == '=') ||
                                 (s.p[op_p] == '!' && s.p[op_p + 1u] == '=') ||
                                 (s.p[op_p] == '<' && s.p[op_p + 1u] == '=') ||
                                 (s.p[op_p] == '>' && s.p[op_p + 1u] == '='))) {
          op_end = op_p + 2u;
        } else if (op_p < s.n && (s.p[op_p] == '<' || s.p[op_p] == '>') &&
                   (op_p + 1u >= s.n || (s.p[op_p + 1u] != s.p[op_p] && s.p[op_p + 1u] != '='))) {
          op_end = op_p + 1u;
        } else {
          continue;
        }
        uint32_t lit_end = 0u;
        uint64_t lit_val = 0ULL;
        if (!parse_r20_nonneg_int_lit_at(s, op_end, true, 0xFFFFFFFFULL, lit_end, lit_val)) continue;
        if (!is_r20_right_cmp_delim(s, lit_end)) continue;
        if (pos >= copied) {
          sb.push_str(a, s.slice(copied, pos));
          if (pos > 0u && is_word(s.p[pos - 1u])) sb.push_ch(a, ' ');
          sb.push_str(a, vn);
          copied = ve;
          pos = ve - 1u;
          any_rep = true;
        }
      }
      if (any_rep) {
        sb.push_str(a, s.slice(copied, s.n));
        if (ctx.check_oom()) return;
        r.code = sb.view();
        rc = r.code.trim();
      }
    }

    if (r.is_decl()) {
      ParsedDecl pd = parse_decl(rc);
      if (pd.valid && is_ident_exact(pd.name)) {
        known_remove(pd.name);
        if (r.indent == ctx.body_indent && pd.has_init && is_elig_u64_var(pd.name) &&
            is_whole_u32_rhs_r20_post(pd.init, types, floats, ambiguous, ptr_arr)) {
          if (!known_add(pd.name)) return;
        }
      }
    } else {
      for (int64_t ki = static_cast<int64_t>(known_u32.len) - 1LL; ki >= 0LL; --ki) {
        Str kv = known_u32[static_cast<uint32_t>(ki)];
        if (contains_word_post(r.code, kv) && has_var_mutation_r20_post(r.code, kv)) {
          known_remove(kv);
        }
      }
      if (!prev_is_braceless) {
        AssignPair ap = c_parse_assign(rc);
        if (ap.valid && is_elig_u64_var(ap.lhs) &&
            !has_var_mutation_r20_post(ap.rhs, ap.lhs) &&
            is_whole_u32_rhs_r20_post(ap.rhs, types, floats, ambiguous, ptr_arr)) {
          if (!known_add(ap.lhs)) return;
        }
      }
    }

    if (rc.find_char('}') >= 0 || contains_word_post(rc, str_c("goto"))) {
      known_u32.len = 0u;
    }
    prev_is_braceless = is_braceless_head(rc) || (starts_with_kw(rc, "do") && rc.find_char('{') < 0);
  }
}

// Round 20 Component 3: Shadow written pure-32-bit `uint64` param `p` with `uint32_t <p>_u32 = <p>;`
static void shadow_rw_u64_param_to_u32_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom() || ctx.over_budget(body.len)) return;

  bool ret_is_32bit = is_strict_32bit_int_type_r17_post(sig.ret);

  StrMap types{};
  StrSet floats{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  StrSet static_volatile{};
  StrSet addr_taken{};
  StrSet local_decl_names{};
  StrSet all_idents{};

  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    Str k = sig.params.items[i].key;
    Str v = sig.params.items[i].val;
    if (!all_idents.add(a, k)) { ctx.oom = true; return; }
    if (is_float_type(v) && !floats.add(a, k)) { ctx.oom = true; return; }
  }
  bool oom = false;
  collect_var_types_r11_post(a, sig, body, types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }
  collect_addr_taken_and_sv_r14_post(a, body, static_volatile, addr_taken, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  uint32_t last_top_decl_bi = 0u;
  bool has_top_decl = false;
  bool past_top_decls = false;
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    Str rc = r.code.trim();
    Str at_tmp{nullptr, 0u}, an_tmp{nullptr, 0u};
    bool is_arr_line = match_array_decl_line(rc, at_tmp, an_tmp);
    if (!past_top_decls && r.indent == ctx.body_indent && (r.is_decl() || is_arr_line)) {
      last_top_decl_bi = bi;
      has_top_decl = true;
    } else {
      past_top_decls = true;
    }
    if (is_arr_line) {
      if (!local_decl_names.add(a, an_tmp)) { ctx.oom = true; return; }
    } else if (r.is_decl()) {
      bool has_tc = false;
      for (uint32_t k = 0u, dp = 0u; k < rc.n; ++k) {
        if (rc.p[k] == '(' || rc.p[k] == '[') ++dp;
        else if (rc.p[k] == ')' || rc.p[k] == ']') --dp;
        else if (dp == 0u && rc.p[k] == ',') { has_tc = true; break; }
      }
      if (has_tc) {
        Str mbase{}, mcmt{};
        AVec<MultiDeclItemR15> mitems{};
        bool mexcl = false;
        if (parse_multi_decl_r15_post(a, r.code, mbase, mitems, mcmt, mexcl, oom)) {
          for (uint32_t ii = 0u; ii < mitems.len; ++ii) {
            if (!local_decl_names.add(a, mitems[ii].name)) { ctx.oom = true; return; }
          }
        } else if (oom) { ctx.oom = true; return; }
      } else {
        ParsedDecl pd = parse_decl(rc);
        if (pd.valid && is_ident_exact(pd.name)) {
          if (!local_decl_names.add(a, pd.name)) { ctx.oom = true; return; }
        }
      }
    }
    for (uint32_t i = 0u; i < rc.n; ++i) {
      if (is_word(rc.p[i]) && !is_digit(rc.p[i])) {
        uint32_t st = i;
        while (i < rc.n && is_word(rc.p[i])) ++i;
        if (!all_idents.add(a, rc.slice(st, i))) { ctx.oom = true; return; }
        --i;
      }
    }
  }

  for (uint32_t pi = 0u; pi < sig.params.items.len; ++pi) {
    if (ctx.check_oom()) return;
    Str p = sig.params.items[pi].key;
    Str pty = sig.params.items[pi].val;
    if (!is_ident_exact(p) || !is_u64_exact_type_r11_post(pty)) continue;
    if (local_decl_names.has(p) || addr_taken.has(p) || static_volatile.has(p) ||
        ambiguous.has(p) || floats.has(p) || ptr_arr.has(p) ||
        p.starts_with_c("global_") || p.starts_with_c("g_")) {
      continue;
    }

    uint32_t ins_bi = has_top_decl ? (last_top_decl_bi + 1u) : 0u;
    bool pre_mut = false;
    for (uint32_t bi = 0u; bi < ins_bi && bi < body.len; ++bi) {
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank() || !contains_word_post(r.code, p)) continue;
      if (has_var_mutation_r20_post(r.code, p)) { pre_mut = true; break; }
    }
    if (pre_mut) continue;

    bool ok = true;
    uint32_t write_cnt = 0u;
    uint32_t evidence_cnt = 0u;
    for (uint32_t bi = ins_bi; bi < body.len && ok; ++bi) {
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank() || !contains_word_post(r.code, p)) continue;
      Str s = r.code;
      Str tr = s.trim();
      uint32_t assign_lhs_end = 0u;
      bool is_p_assign = false;
      bool is_32_store_line = false;
      bool is_ret_p_line = false;

      if (!r.is_decl()) {
        AssignPair ap = c_parse_assign(tr);
        if (ap.valid && ap.lhs.eq(p)) {
          Str new_rhs{};
          bool was_u32_c = false;
          if (!validate_u32_write_src_r15_post(a, ap.rhs, p, types, ptr_arr, ambiguous, floats,
                                               new_rhs, was_u32_c, oom)) {
            if (oom || ctx.check_oom()) { ctx.oom = true; return; }
            ok = false; break;
          }
          if (was_u32_c) ++evidence_cnt;
          ++write_cnt;
          is_p_assign = true;
          int32_t eqp = s.find_char('=');
          if (eqp > 0) assign_lhs_end = static_cast<uint32_t>(eqp);
        } else if (ap.valid && is_ptr32_deref_store_to_v_r14_post(ap.lhs, p) &&
                   strip_parens_r11_post(ap.rhs).eq(p)) {
          is_32_store_line = true;
        } else if (ap.valid && is_ident_exact(ap.lhs) && !ap.lhs.eq(p) &&
                   strip_parens_r11_post(ap.rhs).eq(p) &&
                   is_strict_32bit_int_type_r17_post(types.get(ap.lhs)) &&
                   !ptr_arr.has(ap.lhs) && !ambiguous.has(ap.lhs) && !floats.has(ap.lhs)) {
          is_32_store_line = true;
        } else {
          Str add_lhs{}, add_rhs{};
          if (parse_add_sub_assign_r17_post(tr, add_lhs, add_rhs) &&
              is_ident_exact(add_lhs) && !add_lhs.eq(p) &&
              strip_parens_r11_post(add_rhs).eq(p) &&
              is_strict_32bit_int_type_r17_post(types.get(add_lhs)) &&
              !ptr_arr.has(add_lhs) && !ambiguous.has(add_lhs) && !floats.has(add_lhs)) {
            is_32_store_line = true;
          }
        }
        if (ret_is_32bit && starts_with_kw(tr, "return") && tr.ends_with_c(";")) {
          Str rv = strip_parens_r11_post(tr.slice(6u, tr.n - 1u).trim());
          if (rv.eq(p)) is_ret_p_line = true;
        }
      }
      if (!ok) break;

      for (uint32_t pos = 0u; pos + p.n <= s.n && ok; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch; ++pos;
          while (pos < s.n && s.p[pos] != q) { if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos; ++pos; }
          continue;
        }
        if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '/') break;
        if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '*') {
          pos += 2u;
          while (pos + 1u < s.n && !(s.p[pos] == '*' && s.p[pos + 1u] == '/')) ++pos;
          ++pos;
          continue;
        }
        if (s.p[pos] != p.p[0] || !bytes_eq(s.p + pos, p.p, p.n)) continue;
        if ((pos > 0u && is_word(s.p[pos - 1u])) || (pos + p.n < s.n && is_word(s.p[pos + p.n]))) continue;
        uint32_t bef = pos;
        while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
        if (bef > 0u && (s.p[bef - 1u] == '.' || (bef >= 2u && s.p[bef - 2u] == '-' && s.p[bef - 1u] == '>'))) continue;
        if (is_p_assign && pos < assign_lhs_end) continue;
        if (is_in_sizeof_r14_post(s, pos) || is_in_variadic_call_arg_r14_post(s, pos)) { ok = false; break; }
        if (bef > 0u && s.p[bef - 1u] == '&' && (bef < 2u || s.p[bef - 2u] != '&')) { ok = false; break; }
        if (has_postfix_after_r20_post(s, pos + p.n)) { ok = false; break; }

        uint32_t cast_lp = 0u;
        if (is_u32_cast_before_r15_post(s, pos, cast_lp)) {
          if (is_postfix_after_cast_r15_post(s, cast_lp, pos + p.n)) { ok = false; break; }
          ++evidence_cnt;
          continue;
        }
        if (is_i32_cast_before_r15_post(s, pos)) {
          continue;
        }
        if (is_32_store_line || is_ret_p_line || is_p_assign) {
          continue;
        }
        ok = false;
        break;
      }
    }

    if (!ok || write_cnt == 0u || evidence_cnt < 2u) continue;

    StrBuf nbuf{};
    nbuf.push_str(a, p);
    nbuf.push_c(a, "_u32");
    if (ctx.check_oom()) return;
    Str sh_name = nbuf.view();
    if (all_idents.has(sh_name) || sh_name.starts_with_c("hex_s_")) continue;
    if (!all_idents.add(a, sh_name)) { ctx.oom = true; return; }

    for (uint32_t bi = ins_bi; bi < body.len; ++bi) {
      StyleRec& r = body[bi];
      if (r.removed() || r.blank() || !contains_word_post(r.code, p)) continue;
      Str s = r.code;
      Str tr = s.trim();
      if (!r.is_decl()) {
        AssignPair ap = c_parse_assign(tr);
        if (ap.valid && ap.lhs.eq(p)) {
          Str new_rhs{};
          bool was_u32_c = false;
          if (validate_u32_write_src_r15_post(a, ap.rhs, p, types, ptr_arr, ambiguous, floats,
                                              new_rhs, was_u32_c, oom)) {
            if (oom || ctx.check_oom()) { ctx.oom = true; return; }
            StrBuf line_sb{};
            line_sb.push_str(a, sh_name);
            line_sb.push_c(a, " = ");
            uint32_t copied = 0u;
            for (uint32_t pos = 0u; pos + p.n <= new_rhs.n; ++pos) {
              char ch = new_rhs.p[pos];
              if (ch == '"' || ch == '\'') {
                char q = ch; ++pos;
                while (pos < new_rhs.n && new_rhs.p[pos] != q) { if (new_rhs.p[pos] == '\\' && pos + 1u < new_rhs.n) ++pos; ++pos; }
                continue;
              }
              if (new_rhs.p[pos] != p.p[0] || !bytes_eq(new_rhs.p + pos, p.p, p.n)) continue;
              if ((pos > 0u && is_word(new_rhs.p[pos - 1u])) || (pos + p.n < new_rhs.n && is_word(new_rhs.p[pos + p.n]))) continue;
              uint32_t bef = pos;
              while (bef > 0u && is_ws(new_rhs.p[bef - 1u])) --bef;
              if (bef > 0u && (new_rhs.p[bef - 1u] == '.' || (bef >= 2u && new_rhs.p[bef - 2u] == '-' && new_rhs.p[bef - 1u] == '>'))) continue;
              uint32_t cast_lp = 0u;
              uint32_t rep_start = pos;
              if (is_u32_cast_before_r15_post(new_rhs, pos, cast_lp) && !is_postfix_after_cast_r15_post(new_rhs, cast_lp, pos + p.n)) {
                rep_start = cast_lp;
              }
              if (rep_start >= copied) {
                line_sb.push_str(a, new_rhs.slice(copied, rep_start));
                if (rep_start > 0u && is_word(new_rhs.p[rep_start - 1u])) line_sb.push_ch(a, ' ');
                line_sb.push_str(a, sh_name);
                copied = pos + p.n;
                pos = copied - 1u;
              }
            }
            line_sb.push_str(a, new_rhs.slice(copied, new_rhs.n));
            line_sb.push_ch(a, ';');
            if (ctx.check_oom()) return;
            r.code = line_sb.view();
            continue;
          } else if (oom) { ctx.oom = true; return; }
        }
      }
      StrBuf sb{};
      uint32_t copied = 0u;
      bool any_rep = false;
      for (uint32_t pos = 0u; pos + p.n <= s.n; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch; ++pos;
          while (pos < s.n && s.p[pos] != q) { if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos; ++pos; }
          continue;
        }
        if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '/') break;
        if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '*') {
          pos += 2u;
          while (pos + 1u < s.n && !(s.p[pos] == '*' && s.p[pos + 1u] == '/')) ++pos;
          ++pos;
          continue;
        }
        if (s.p[pos] != p.p[0] || !bytes_eq(s.p + pos, p.p, p.n)) continue;
        if ((pos > 0u && is_word(s.p[pos - 1u])) || (pos + p.n < s.n && is_word(s.p[pos + p.n]))) continue;
        uint32_t bef = pos;
        while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
        if (bef > 0u && (s.p[bef - 1u] == '.' || (bef >= 2u && s.p[bef - 2u] == '-' && s.p[bef - 1u] == '>'))) continue;
        uint32_t cast_lp = 0u;
        uint32_t rep_start = pos;
        if (is_u32_cast_before_r15_post(s, pos, cast_lp) && !is_postfix_after_cast_r15_post(s, cast_lp, pos + p.n)) {
          rep_start = cast_lp;
        }
        if (rep_start >= copied) {
          sb.push_str(a, s.slice(copied, rep_start));
          if (rep_start > 0u && is_word(s.p[rep_start - 1u])) sb.push_ch(a, ' ');
          sb.push_str(a, sh_name);
          copied = pos + p.n;
          pos = copied - 1u;
          any_rep = true;
        }
      }
      if (any_rep) {
        sb.push_str(a, s.slice(copied, s.n));
        if (ctx.check_oom()) return;
        r.code = sb.view();
      }
    }

    StrBuf dsb{};
    dsb.push_c(a, "uint32_t ");
    dsb.push_str(a, sh_name);
    dsb.push_c(a, " = ");
    dsb.push_str(a, p);
    dsb.push_ch(a, ';');
    if (ctx.check_oom()) return;
    StyleRec nr{};
    nr.src_idx = -1;
    nr.indent = ctx.body_indent;
    nr.code = dsb.view();
    nr.cmt = Str{nullptr, 0u};
    nr.lit_start = 0u;
    nr.lit_count = 0u;
    nr.kind = HEX_STYLE_KIND_DECL;
    nr.flags = 4u | 8u;
    nr.rec_id = ctx.next_rec_id++;
    if (ins_bi > body.len) ins_bi = body.len;
    if (!body.push(a, nr)) { ctx.oom = true; return; }
    for (uint32_t k = body.len - 1u; k > ins_bi; --k) body[k] = body[k - 1u];
    body[ins_bi] = nr;
    if (has_top_decl) ++last_top_decl_bi;
    else { has_top_decl = true; last_top_decl_bi = 0u; }
  }
}

// Round 20 Component 2: Alias read-only (or single entry-block write) `uint64`/`uint32_t` params/locals
// with >= 2 scalar 32-bit casts (`(int32_t)x`, `(int)x`, `(uint32_t)x == K` / `!= K`, or `(uint32_t)x`)
// to `int32_t <x>_i32 = <x>;` or `uint32_t <x>_u32 = <x>;` (0 casts added!).
static void alias_u64_scalar32_post(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom() || ctx.over_budget(body.len)) return;

  StrSet params{};
  StrMap types{};
  StrMap arr_types{};
  StrSet floats{};
  StrSet ptr_arr{};
  StrSet const_ptr{};
  StrSet ambiguous{};
  StrSet static_volatile{};
  StrSet addr_taken{};
  StrSet local_decl_names{};
  StrSet local_decl_has_init{};
  StrSet multi_decl_names{};
  StrSet for_init_names{};
  StrSet decl_seen{};
  StrSet dup_decls{};
  StrSet all_idents{};

  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    Str k = sig.params.items[i].key;
    Str v = sig.params.items[i].val;
    if (!params.add(a, k) || !all_idents.add(a, k)) { ctx.oom = true; return; }
    if (is_float_type(v) && !floats.add(a, k)) { ctx.oom = true; return; }
  }
  bool oom = false;
  collect_var_types_r11_post(a, sig, body, types, ptr_arr, const_ptr, ambiguous, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }
  collect_addr_taken_and_sv_r14_post(a, body, static_volatile, addr_taken, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }
  collect_dup_decls_r20_post(a, sig, body, decl_seen, dup_decls, oom);
  if (oom || ctx.check_oom()) { ctx.oom = true; return; }

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    Str rc = r.code.trim();
    if (r.is_decl()) {
      bool has_tc = false;
      for (uint32_t k = 0u, dp = 0u; k < rc.n; ++k) {
        if (rc.p[k] == '(' || rc.p[k] == '[') ++dp;
        else if (rc.p[k] == ')' || rc.p[k] == ']') --dp;
        else if (dp == 0u && rc.p[k] == ',') { has_tc = true; break; }
      }
      if (has_tc) {
        Str mbase{}, mcmt{};
        AVec<MultiDeclItemR15> mitems{};
        bool mexcl = false;
        if (parse_multi_decl_r15_post(a, r.code, mbase, mitems, mcmt, mexcl, oom)) {
          for (uint32_t ii = 0u; ii < mitems.len; ++ii) {
            Str mn = mitems[ii].name;
            if (!local_decl_names.add(a, mn)) { ctx.oom = true; return; }
            if (is_float_type(mbase) && !floats.add(a, mn)) { ctx.oom = true; return; }
            if (r.indent == ctx.body_indent && !mexcl && !mitems[ii].is_arr) {
              if (mitems[ii].has_init && !local_decl_has_init.add(a, mn)) { ctx.oom = true; return; }
            } else {
              if (!multi_decl_names.add(a, mn)) { ctx.oom = true; return; }
            }
          }
        } else if (oom) { ctx.oom = true; return; }
      } else {
        ParsedDecl pd = parse_decl(rc);
        if (pd.valid && is_ident_exact(pd.name)) {
          if (!local_decl_names.add(a, pd.name)) { ctx.oom = true; return; }
          if (is_float_type(pd.type) && !floats.add(a, pd.name)) { ctx.oom = true; return; }
          if (r.indent == ctx.body_indent && pd.has_init) {
            if (!local_decl_has_init.add(a, pd.name)) { ctx.oom = true; return; }
          }
        }
      }
    }
    if (starts_with_kw(rc, "for")) {
      int32_t lp = rc.find_char('(');
      if (lp >= 0) {
        int32_t rp = find_matching_rparen_r14_post(rc, static_cast<uint32_t>(lp));
        if (rp > lp) {
          Str hdr = rc.slice(static_cast<uint32_t>(lp) + 1u, static_cast<uint32_t>(rp));
          int32_t sc = hdr.find_char(';');
          if (sc > 0) {
            AssignPair fap = c_parse_assign(hdr.slice(0u, static_cast<uint32_t>(sc)).trim());
            if (fap.valid && is_ident_exact(fap.lhs)) {
              if (!for_init_names.add(a, fap.lhs)) { ctx.oom = true; return; }
            }
          }
        }
      }
    }
    Str at{nullptr, 0u}, an{nullptr, 0u};
    if (match_array_decl_line(rc, at, an)) {
      if (!arr_types.set(a, an, norm_type(a, at))) { ctx.oom = true; return; }
    }
    for (uint32_t i = 0u; i < rc.n; ++i) {
      if (is_word(rc.p[i]) && !is_digit(rc.p[i])) {
        uint32_t st = i;
        while (i < rc.n && is_word(rc.p[i])) ++i;
        if (!all_idents.add(a, rc.slice(st, i))) { ctx.oom = true; return; }
        --i;
      }
    }
  }

  AVec<Str> cands{};
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    if (!cands.push(a, sig.params.items[i].key)) { ctx.oom = true; return; }
  }
  for (uint32_t i = 0u; i < types.items.len; ++i) {
    Str k = types.items[i].key;
    if (!params.has(k) && !cands.push(a, k)) { ctx.oom = true; return; }
  }

  auto match_scalar_cast_r20 = [&](Str s, uint32_t pos, Str x, bool is_u64_x, bool want_i32,
                                   uint32_t& out_rep_start, uint32_t& out_rep_end) -> bool {
    if (is_in_sizeof_r14_post(s, pos) || is_in_variadic_call_arg_r14_post(s, pos)) return false;
    if (has_postfix_after_r20_post(s, pos + x.n)) return false;
    uint32_t bef = pos;
    while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
    if (bef == 0u || s.p[bef - 1u] != ')') return false;
    uint32_t rp = bef - 1u;
    int32_t lp_i = -1;
    for (int64_t k = static_cast<int64_t>(rp) - 1LL; k >= 0LL; --k) {
      if (s.p[k] == '(') { lp_i = static_cast<int32_t>(k); break; }
      if (s.p[k] == ')' || s.p[k] == ';' || s.p[k] == ',') break;
    }
    if (lp_i < 0) return false;
    uint32_t lp = static_cast<uint32_t>(lp_i);
    if (is_in_sizeof_r14_post(s, lp) || is_in_variadic_call_arg_r14_post(s, lp)) return false;
    uint32_t blp = lp;
    while (blp > 0u && is_ws(s.p[blp - 1u])) --blp;
    if (blp > 0u && (s.p[blp - 1u] == '*' || s.p[blp - 1u] == '.' ||
                     (s.p[blp - 1u] == '&' && (blp < 2u || s.p[blp - 2u] != '&')) ||
                     (blp >= 2u && s.p[blp - 2u] == '-' && s.p[blp - 1u] == '>'))) {
      return false;
    }
    Str inner = s.slice(lp + 1u, rp).trim();
    if (want_i32) {
      if (inner.eq_c("int32_t") || inner.eq_c("int")) {
        out_rep_start = lp;
        out_rep_end = pos + x.n;
        return true;
      }
      if (is_u64_x && inner.eq_c("uint32_t")) {
        if (!is_r20_left_cmp_delim(s, lp)) return false;
        uint32_t op_p = pos + x.n;
        while (op_p < s.n && is_ws(s.p[op_p])) ++op_p;
        if (op_p + 1u < s.n && ((s.p[op_p] == '=' && s.p[op_p + 1u] == '=') ||
                                 (s.p[op_p] == '!' && s.p[op_p + 1u] == '='))) {
          uint32_t lit_end = 0u;
          uint64_t lit_val = 0ULL;
          if (parse_r20_nonneg_int_lit_at(s, op_p + 2u, false, 0x7FFFFFFFULL, lit_end, lit_val) &&
              is_r20_right_cmp_delim(s, lit_end)) {
            out_rep_start = lp;
            out_rep_end = pos + x.n;
            return true;
          }
        }
      }
      return false;
    } else {
      if (is_u64_x && inner.eq_c("uint32_t")) {
        out_rep_start = lp;
        out_rep_end = pos + x.n;
        return true;
      }
      return false;
    }
  };

  for (uint32_t ci = 0u; ci < cands.len; ++ci) {
    if (ctx.check_oom()) return;
    Str x = cands[ci];
    if (!is_ident_exact(x)) continue;
    if (static_volatile.has(x) || ambiguous.has(x) || floats.has(x) || arr_types.has(x) ||
        addr_taken.has(x) || multi_decl_names.has(x) || for_init_names.has(x) || dup_decls.has(x) ||
        ptr_arr.has(x) || x.starts_with_c("global_") || x.starts_with_c("g_")) {
      continue;
    }
    Str vt = types.get(x);
    bool is_u64_x = is_u64_exact_type_r11_post(vt);
    bool is_u32_x = is_u32_exact_type_r11_post(vt);
    if (!is_u64_x && !is_u32_x) continue;

    bool is_param = params.has(x) && !local_decl_names.has(x);
    uint32_t cur_last_top_decl_bi = 0u;
    bool cur_has_top_decl = false;
    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      const StyleRec& rb = body[bi];
      if (rb.removed() || rb.blank()) continue;
      Str at_t{nullptr, 0u}, an_t{nullptr, 0u};
      bool is_at = match_array_decl_line(rb.code.trim(), at_t, an_t);
      if (rb.indent == ctx.body_indent && (rb.is_decl() || is_at)) {
        cur_last_top_decl_bi = bi;
        cur_has_top_decl = true;
      } else {
        break;
      }
    }

    uint32_t decl_bi_val = 0u;
    bool has_decl_bi = false;
    if (!is_param) {
      for (uint32_t bi = 0u; bi < body.len; ++bi) {
        const StyleRec& rb = body[bi];
        if (rb.removed() || rb.blank() || !rb.is_decl()) continue;
        ParsedDecl pd = parse_decl(rb.code);
        if (pd.valid && pd.name.eq(x)) { decl_bi_val = bi; has_decl_bi = true; break; }
        Str mbase{}, mcmt{};
        AVec<MultiDeclItemR15> mitems{};
        bool mexcl = false;
        if (parse_multi_decl_r15_post(a, rb.code, mbase, mitems, mcmt, mexcl, oom)) {
          for (uint32_t ii = 0u; ii < mitems.len; ++ii) {
            if (mitems[ii].name.eq(x)) { decl_bi_val = bi; has_decl_bi = true; break; }
          }
          if (has_decl_bi) break;
        } else if (oom) { ctx.oom = true; return; }
      }
      if (!has_decl_bi || body[decl_bi_val].indent != ctx.body_indent) continue;
    }

    uint32_t write_cnt = 0u;
    int32_t write_bi = -1;
    bool unsafe_write = false;
    for (uint32_t bi = 0u; bi < body.len && !unsafe_write; ++bi) {
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank() || r.is_decl() || !contains_word_post(r.code, x)) continue;
      if (has_var_mutation_r20_post(r.code, x)) {
        AssignPair ap = c_parse_assign(r.code.trim());
        if (!ap.valid || !ap.lhs.eq(x) || r.indent != ctx.body_indent || has_var_mutation_r20_post(ap.rhs, x)) {
          unsafe_write = true; break;
        }
        ++write_cnt;
        write_bi = static_cast<int32_t>(bi);
      }
    }
    if (unsafe_write) continue;

    uint32_t ins_bi = 0u;
    uint32_t cast_min_bi = 0u;
    if (is_param) {
      if (write_cnt != 0u) continue;
      ins_bi = cur_has_top_decl ? (cur_last_top_decl_bi + 1u) : 0u;
      cast_min_bi = ins_bi;
    } else if (local_decl_has_init.has(x) && write_cnt == 0u) {
      ins_bi = decl_bi_val + 1u;
      cast_min_bi = decl_bi_val + 1u;
    } else if (write_cnt == 1u && write_bi >= 0) {
      uint32_t wb = static_cast<uint32_t>(write_bi);
      if (wb <= decl_bi_val) continue;
      uint32_t first_cf_bi = body.len;
      for (uint32_t cbi = 0u; cbi < body.len; ++cbi) {
        const StyleRec& cr = body[cbi];
        if (cr.removed() || cr.blank()) continue;
        Str crc = cr.code.trim();
        if (is_label_code(crc) || starts_with_kw(crc, "case") ||
            starts_with_kw(crc, "default") || starts_with_kw(crc, "switch") ||
            starts_with_kw(crc, "if") || starts_with_kw(crc, "else") ||
            starts_with_kw(crc, "for") || starts_with_kw(crc, "while") ||
            starts_with_kw(crc, "do") || contains_word_post(cr.code, str_c("goto"))) {
          first_cf_bi = cbi;
          break;
        }
      }
      if (wb >= first_cf_bi) continue;
      bool prev_bad = false;
      for (int64_t pb = static_cast<int64_t>(wb) - 1LL; pb >= 0LL; --pb) {
        const StyleRec& pr = body[static_cast<uint32_t>(pb)];
        if (pr.removed() || pr.blank()) continue;
        Str pc = pr.code.trim();
        if (is_braceless_head(pc) || starts_with_kw(pc, "case") || starts_with_kw(pc, "default")) prev_bad = true;
        break;
      }
      if (prev_bad) continue;
      ins_bi = wb + 1u;
      cast_min_bi = wb + 1u;
    } else {
      continue;
    }

    uint32_t i32_cnt = 0u;
    uint32_t u32_cnt = 0u;
    for (uint32_t bi = cast_min_bi; bi < body.len; ++bi) {
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank() || !contains_word_post(r.code, x)) continue;
      Str s = r.code;
      for (uint32_t pos = 0u; pos + x.n <= s.n; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch; ++pos;
          while (pos < s.n && s.p[pos] != q) { if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos; ++pos; }
          continue;
        }
        if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '/') break;
        if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '*') {
          pos += 2u;
          while (pos + 1u < s.n && !(s.p[pos] == '*' && s.p[pos + 1u] == '/')) ++pos;
          ++pos;
          continue;
        }
        if (s.p[pos] != x.p[0] || !bytes_eq(s.p + pos, x.p, x.n)) continue;
        if ((pos > 0u && is_word(s.p[pos - 1u])) || (pos + x.n < s.n && is_word(s.p[pos + x.n]))) continue;
        uint32_t rs = 0u, re = 0u;
        if (match_scalar_cast_r20(s, pos, x, is_u64_x, true, rs, re)) ++i32_cnt;
        if (is_u64_x && match_scalar_cast_r20(s, pos, x, is_u64_x, false, rs, re)) ++u32_cnt;
      }
    }

    bool use_i32 = false;
    if (i32_cnt >= 2u && i32_cnt >= u32_cnt) use_i32 = true;
    else if (is_u64_x && u32_cnt >= 2u) use_i32 = false;
    else continue;

    StrBuf nbuf{};
    nbuf.push_str(a, x);
    nbuf.push_c(a, use_i32 ? "_i32" : "_u32");
    if (ctx.check_oom()) return;
    Str alias_name = nbuf.view();
    if (all_idents.has(alias_name) || alias_name.starts_with_c("hex_s_")) continue;
    if (!all_idents.add(a, alias_name)) { ctx.oom = true; return; }

    for (uint32_t bi = cast_min_bi; bi < body.len; ++bi) {
      StyleRec& r = body[bi];
      if (r.removed() || r.blank() || !contains_word_post(r.code, x)) continue;
      Str s = r.code;
      StrBuf sb{};
      uint32_t copied = 0u;
      bool any_rep = false;
      for (uint32_t pos = 0u; pos + x.n <= s.n; ++pos) {
        char ch = s.p[pos];
        if (ch == '"' || ch == '\'') {
          char q = ch; ++pos;
          while (pos < s.n && s.p[pos] != q) { if (s.p[pos] == '\\' && pos + 1u < s.n) ++pos; ++pos; }
          continue;
        }
        if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '/') break;
        if (ch == '/' && pos + 1u < s.n && s.p[pos + 1u] == '*') {
          pos += 2u;
          while (pos + 1u < s.n && !(s.p[pos] == '*' && s.p[pos + 1u] == '/')) ++pos;
          ++pos;
          continue;
        }
        if (s.p[pos] != x.p[0] || !bytes_eq(s.p + pos, x.p, x.n)) continue;
        if ((pos > 0u && is_word(s.p[pos - 1u])) || (pos + x.n < s.n && is_word(s.p[pos + x.n]))) continue;
        uint32_t rs = 0u, re = 0u;
        if (match_scalar_cast_r20(s, pos, x, is_u64_x, use_i32, rs, re) && rs >= copied) {
          sb.push_str(a, s.slice(copied, rs));
          if (rs > 0u && is_word(s.p[rs - 1u])) sb.push_ch(a, ' ');
          sb.push_str(a, alias_name);
          copied = re;
          pos = re - 1u;
          any_rep = true;
        }
      }
      if (any_rep) {
        sb.push_str(a, s.slice(copied, s.n));
        if (ctx.check_oom()) return;
        r.code = sb.view();
      }
    }

    StrBuf dsb{};
    dsb.push_c(a, use_i32 ? "int32_t " : "uint32_t ");
    dsb.push_str(a, alias_name);
    dsb.push_c(a, " = ");
    dsb.push_str(a, x);
    dsb.push_ch(a, ';');
    if (ctx.check_oom()) return;
    StyleRec nr{};
    nr.src_idx = -1;
    nr.indent = ctx.body_indent;
    nr.code = dsb.view();
    nr.cmt = Str{nullptr, 0u};
    nr.lit_start = 0u;
    nr.lit_count = 0u;
    nr.kind = HEX_STYLE_KIND_DECL;
    nr.flags = 4u | 8u;
    nr.rec_id = ctx.next_rec_id++;
    if (ins_bi > body.len) ins_bi = body.len;
    if (!body.push(a, nr)) { ctx.oom = true; return; }
    for (uint32_t k = body.len - 1u; k > ins_bi; --k) body[k] = body[k - 1u];
    body[ins_bi] = nr;
  }
}

void run_post_alias_multi_ptr_cast(
    StyleCtx& ctx,
    const StyleRec& sig_rec,
    const SigInfo& sig,
    AVec<StyleRec>& body) {
  if (ctx.check_oom() || ctx.over_budget(body.len)) return;
  SigInfo cur_sig = parse_signature(ctx.a, sig_rec.code);
  const SigInfo& active_sig = cur_sig.valid ? cur_sig : sig;
  strip_known_u32_cast_post(ctx, active_sig, body);
  if (ctx.check_oom()) return;
  shadow_rw_u64_param_to_u32_post(ctx, active_sig, body);
  if (ctx.check_oom()) return;
  alias_u64_scalar32_post(ctx, active_sig, body);
  if (ctx.check_oom()) return;
  alias_multi_ptr_cast_locals_post(ctx, active_sig, body);
}

// =====================================================================// Main Entry: run_post_tidy_polish (js/decompiler/ida-style.js L3744-5105)
// =====================================================================
void run_post_ptr_cast_cleanup(
    StyleCtx& ctx,
    const AVec<StyleRec>& all_input_recs,
    StyleRec& sig_rec,
    const SigInfo& sig,
    AVec<StyleRec>& body,
    const StrSet& renamed_float_names) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  SigInfo cur_sig = parse_signature(a, sig_rec.code);
  const SigInfo& active_sig = cur_sig.valid ? cur_sig : sig;

  StrMap types{};
  StrMap arr_types{};
  StrSet floats{};
  StrSet local_vars{};
  for (uint32_t i = 0u; i < renamed_float_names.items.len; ++i) {
    if (!floats.add(a, renamed_float_names.items[i])) { ctx.oom = true; return; }
  }
  for (uint32_t i = 0u; i < active_sig.params.items.len; ++i) {
    Str k = active_sig.params.items[i].key;
    Str v = active_sig.params.items[i].val;
    if (!types.set(a, k, v) || !local_vars.add(a, k)) { ctx.oom = true; return; }
    if (is_float_type(v) && !floats.add(a, k)) { ctx.oom = true; return; }
  }
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    if (r.is_decl()) {
      ParsedDecl d = parse_decl(r.code);
      if (d.valid) {
        if (!types.set(a, d.name, d.type) || !local_vars.add(a, d.name)) { ctx.oom = true; return; }
        if (is_float_type(d.type) && !floats.add(a, d.name)) { ctx.oom = true; return; }
        continue;
      }
    }
    Str arr_t{nullptr, 0u}, arr_n{nullptr, 0u};
    Str decl_code = r.code.trim();
    if (decl_code.starts_with_c("_Alignas(")) {
      int32_t ac = match_paren(decl_code, 8u);
      if (ac > 8 && static_cast<uint32_t>(ac) + 1u < decl_code.n) {
        decl_code = decl_code.slice(static_cast<uint32_t>(ac) + 1u, decl_code.n).trim();
      }
    }
    if (match_array_decl_line(decl_code, arr_t, arr_n)) {
      if (!arr_types.set(a, arr_n, norm_type(a, arr_t))) { ctx.oom = true; return; }
      continue;
    }
    collect_decl_line_types_post(a, r.code, types, arr_types, floats, local_vars);
    if (ctx.check_oom()) return;
  }

  StrSet decl_fn_names{};
  for (uint32_t ri = 0u; ri < all_input_recs.len; ++ri) {
    const StyleRec& ir = all_input_recs[ri];
    if (ir.removed() || ir.blank() || ir.indent != 0) continue;
    Str tr0 = ir.code.trim();
    int32_t lp0 = tr0.find_char('(');
    if (lp0 > 0) {
      uint32_t b0 = static_cast<uint32_t>(lp0);
      while (b0 > 0u && is_ws(tr0.p[b0 - 1u])) --b0;
      if (b0 > 0u && is_word(tr0.p[b0 - 1u])) {
        uint32_t s0 = b0;
        while (s0 > 0u && is_word(tr0.p[s0 - 1u])) --s0;
        Str fn0 = tr0.slice(s0, b0);
        if (!fn0.empty() && !is_keyword(fn0) && !is_type_word(fn0)) {
          if (!decl_fn_names.add(a, fn0)) { ctx.oom = true; return; }
        }
      }
    }
  }
  StrSet decl_fn_ptr_or_u64_ret{};
  {
    bool ret_oom = false;
    collect_decl_fn_ptr_or_u64_ret_r19_post(a, all_input_recs, decl_fn_ptr_or_u64_ret, ret_oom);
    if (ret_oom || ctx.check_oom()) { ctx.oom = true; return; }
  }
  for (uint32_t i = 0u; i < body.len; ++i) {
    StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    if (r.code.find_c("(uintptr_t)") >= 0) {
      Str next = strip_ptrcast_uintptr_post(a, r.code, types, arr_types, floats, &decl_fn_names, &decl_fn_ptr_or_u64_ret);
      if (ctx.check_oom()) return;
      if (!next.eq(r.code)) r.code = next;
    }
  }
  strip_redundant_u64_casts_post(ctx, active_sig, body);
  if (ctx.check_oom()) return;
  strip_redundant_u32_i32_casts_post(ctx, active_sig, body, floats);
  if (ctx.check_oom()) return;
  strip_redundant_void_ptr_call_args_post(ctx, active_sig, body);
  if (ctx.reexecutable()) {
    if (ctx.check_oom()) return;
    strip_dead_u32_assign_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    strip_redundant_size_t_call_args_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    promote_u64_to_u32_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    promote_u32_to_i32_signed_cmp_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    strip_ring_low32_u32_assign_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    promote_u64_ptr_locals_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    strip_redundant_void_ptr_call_args_post(ctx, active_sig, body);
    if (ctx.check_oom()) return;
    strip_redundant_same_scalar_decl_init_post(ctx, active_sig, body);
  }
}

static bool post_has_atomic_builtin_call(Str expr) {
  int32_t at = expr.find_c("__atomic_");
  if (at < 0) return false;
  uint32_t pos = static_cast<uint32_t>(at);
  while (pos < expr.n) {
    int32_t hit = expr.find_c("__atomic_", pos);
    if (hit < 0) return false;
    uint32_t u = static_cast<uint32_t>(hit);
    if (u == 0u || !is_word(expr.p[u - 1u])) {
      uint32_t q = u + 9u;
      while (q < expr.n && is_word(expr.p[q])) ++q;
      while (q < expr.n && is_ws(expr.p[q])) ++q;
      if (q < expr.n && expr.p[q] == '(') return true;
    }
    pos = u + 9u;
  }
  return false;
}

static bool post_starts_with_ctrl_kw(Str code) {
  return starts_with_kw(code, "if") || starts_with_kw(code, "else") ||
         starts_with_kw(code, "while") || starts_with_kw(code, "for") ||
         starts_with_kw(code, "do") || starts_with_kw(code, "switch") ||
         starts_with_kw(code, "return");
}

static bool post_is_simple_stmt(const StyleRec& r) {
  if (r.removed() || r.blank() || r.is_decl()) return false;
  Str c = r.code;
  if (c.n == 0u || c.p[c.n - 1u] != ';') return false;
  if (c.find_char(';') != static_cast<int32_t>(c.n - 1u)) return false;
  if (c.find_char('{') >= 0 || c.find_char('}') >= 0) return false;
  if (is_label_code(c) || is_braceless_head(c)) return false;
  if (starts_with_kw(c, "goto") || starts_with_kw(c, "break") ||
      starts_with_kw(c, "continue") || starts_with_kw(c, "case") ||
      starts_with_kw(c, "default")) {
    return false;
  }
  return true;
}

static bool post_add_read_idents(VolatileArena& a, Str expr, const StrSet& local_set, StrSet& read_set) {
  uint32_t i = 0u;
  while (i < expr.n) {
    if (is_ident_start(expr.p[i])) {
      uint32_t s = i++;
      while (i < expr.n && is_word(expr.p[i])) ++i;
      Str tok = expr.slice(s, i);
      if (local_set.has(tok)) {
        if (!read_set.add(a, tok)) return false;
      }
    } else {
      ++i;
    }
  }
  return true;
}

// Self-contained O(N) post-tidy zero-read pure local store cleanup (1:1 mirror of JS eliminatePostTidyDeadStores)
static void eliminate_post_tidy_dead_stores(
    StyleCtx& ctx,
    const SigInfo& active_sig,
    AVec<StyleRec>& body,
    const AVec<DeclEntry>& post_decls) {
  if (ctx.over_budget_step(body.len) || ctx.check_oom()) return;
  VolatileArena& a = ctx.a;

  StrSet param_set{};
  for (uint32_t i = 0u; i < active_sig.params.items.len; ++i) {
    if (!param_set.add(a, active_sig.params.items[i].key)) { ctx.oom = true; return; }
  }

  StrSet local_set{};
  for (uint32_t i = 0u; i < post_decls.len; ++i) {
    const DeclEntry& de = post_decls[i];
    if (de.removed || de.name.n == 0u) continue;
    bool rec_removed = false;
    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      if (body[bi].rec_id == de.rec_id) {
        rec_removed = body[bi].removed();
        break;
      }
    }
    if (rec_removed) continue;
    if (de.name.starts_with_c("global_") || param_set.has(de.name)) continue;
    if (de.type.trim().starts_with_c("hex_s_")) continue;
    if (!local_set.add(a, de.name)) { ctx.oom = true; return; }
  }
  if (local_set.items.len == 0u) return;

  // Recompute addr_taken (including &(v)) and read_set over full post-rewritePointers body
  StrSet addr_taken{};
  StrSet read_set{};
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    if (ctx.check_oom()) return;
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank() || r.code.n == 0u) continue;
    Str c = r.code;
    if (c.find_char('&') >= 0) {
      for (uint32_t k = 0u; k < c.n; ++k) {
        if (c.p[k] != '&') continue;
        if (k + 1u < c.n && (c.p[k + 1u] == '&' || c.p[k + 1u] == '=')) { ++k; continue; }
        if (k > 0u && c.p[k - 1u] == '&') continue;
        uint32_t j = k + 1u;
        while (j < c.n && is_ws(c.p[j])) ++j;
        bool had_lp = false;
        if (j < c.n && c.p[j] == '(') {
          had_lp = true;
          ++j;
          while (j < c.n && is_ws(c.p[j])) ++j;
        }
        if (j < c.n && is_ident_start(c.p[j])) {
          uint32_t s = j++;
          while (j < c.n && is_word(c.p[j])) ++j;
          uint32_t after = j;
          while (after < c.n && is_ws(c.p[after])) ++after;
          if (had_lp) {
            if (after >= c.n || c.p[after] != ')') continue;
          }
          if (!addr_taken.add(a, c.slice(s, j))) { ctx.oom = true; return; }
        }
      }
    }
    if (r.is_decl()) {
      int32_t eq = c.find_char('=');
      if (eq >= 0) {
        if (!post_add_read_idents(a, c.slice(static_cast<uint32_t>(eq) + 1u, c.n), local_set, read_set)) {
          ctx.oom = true; return;
        }
      }
      continue;
    }
    if (post_is_simple_stmt(r)) {
      AssignPair ap = c_parse_assign(c);
      if (ap.valid) {
        if (!post_add_read_idents(a, ap.rhs, local_set, read_set)) { ctx.oom = true; return; }
        continue;
      }
    } else if (c.n >= 2u && c.p[0] == '{' && c.p[c.n - 1u] == '}') {
      Str inner = c.slice(1u, c.n - 1u);
      if (inner.find_char('{') < 0 && inner.find_char('}') < 0) {
        uint32_t pos = 0u;
        while (pos < inner.n) {
          uint32_t start = pos;
          int32_t depth = 0;
          while (pos < inner.n) {
            char ch = inner.p[pos];
            if (ch == '"' || ch == '\'') {
              char q = ch;
              ++pos;
              while (pos < inner.n) {
                if (inner.p[pos] == '\\' && pos + 1u < inner.n) { pos += 2u; continue; }
                if (inner.p[pos] == q) { ++pos; break; }
                ++pos;
              }
              continue;
            }
            if (ch == '(' || ch == '[') ++depth;
            else if ((ch == ')' || ch == ']') && depth > 0) --depth;
            else if (ch == ';' && depth == 0) { ++pos; break; }
            ++pos;
          }
          Str sub = inner.slice(start, pos).trim();
          if (sub.n == 0u) continue;
          AssignPair sa = c_parse_assign(sub);
          if (sa.valid && !post_starts_with_ctrl_kw(sub)) {
            if (!post_add_read_idents(a, sa.rhs, local_set, read_set)) { ctx.oom = true; return; }
          } else {
            if (!post_add_read_idents(a, sub, local_set, read_set)) { ctx.oom = true; return; }
          }
        }
        continue;
      }
    }
    if (!post_add_read_idents(a, c, local_set, read_set)) { ctx.oom = true; return; }
  }

  // Single O(N) pass removing zero-read pure local stores
  Str prev_code{nullptr, 0u};
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    if (ctx.check_oom()) return;
    StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    Str cur_code = r.code;
    bool prev_braceless = (prev_code.n > 0u && is_braceless_head(prev_code));
    if (!prev_braceless && post_is_simple_stmt(r) && !post_starts_with_ctrl_kw(cur_code)) {
      AssignPair ap = c_parse_assign(cur_code);
      if (ap.valid &&
          local_set.has(ap.lhs) &&
          !addr_taken.has(ap.lhs) &&
          !read_set.has(ap.lhs) &&
          c_is_pure_expr(ap.rhs) &&
          !post_has_atomic_builtin_call(ap.rhs)) {
        r.set_removed(true);
        continue;
      }
    }
    prev_code = cur_code;
  }
}

void run_post_tidy_polish(
    StyleCtx& ctx,
    const AVec<StyleRec>& all_input_recs,
    StyleRec& sig_rec,
    SigInfo& sig,
    AVec<StyleRec>& body,
    StrSet& renamed_float_names) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  if (!ctx.reexecutable()) {
    SigInfo post_sig = parse_signature(a, sig_rec.code);
    const SigInfo& active_sig = post_sig.valid ? post_sig : sig;

    StrMap post_types{};
    for (uint32_t i = 0u; i < active_sig.params.items.len; ++i) {
      if (!post_types.set(a, active_sig.params.items[i].key, active_sig.params.items[i].val)) {
        ctx.oom = true;
        return;
      }
    }
    StrMap post_array_types{};
    StrSet post_const_vars{};
    collect_const_vars_post(a, sig_rec.code, body, post_const_vars);
    AVec<DeclEntry> post_decls{};

    for (uint32_t i = 0u; i < body.len; ++i) {
      const StyleRec& r = body[i];
      if (r.removed() || r.blank() || r.indent != ctx.body_indent) continue;
      if (r.is_decl()) {
        ParsedDecl d = parse_decl(r.code);
        if (d.valid) {
          if (!post_types.set(a, d.name, d.type)) { ctx.oom = true; return; }
          int32_t ex = find_decl_by_name(post_decls, d.name);
          DeclEntry de{d.name, d.type, d.init, r.rec_id, d.has_init, d.is_array, false};
          if (ex >= 0) post_decls[static_cast<uint32_t>(ex)] = de;
          else if (!post_decls.push(a, de)) { ctx.oom = true; return; }
          continue;
        }
      }
      Str arr_t{nullptr, 0u}, arr_n{nullptr, 0u};
      if (match_array_decl_line(r.code, arr_t, arr_n)) {
        if (!post_array_types.set(a, arr_n, norm_type(a, arr_t))) { ctx.oom = true; return; }
      }
    }

    AVec<StructFieldsEntry> post_struct_fields{};
    parse_struct_fields_from_inputs(a, all_input_recs, post_struct_fields);
    if (ctx.check_oom()) return;

    SimplifyEnv post_ctx{};
    post_ctx.types = &post_types;
    post_ctx.ret = active_sig.ret;
    post_ctx.reexecutable = false;
    post_ctx.float_names = &renamed_float_names;

    PostEnv post_env{
      a,
      post_types,
      post_array_types,
      post_struct_fields,
      post_sig.valid ? post_sig.name : Str{nullptr, 0u},
      post_sig.valid ? post_sig.ret : Str{nullptr, 0u},
    };

    StrSet post_addr_taken{};
    for (uint32_t i = 0u; i < body.len; ++i) {
      const StyleRec& r = body[i];
      if (r.removed() || r.blank() || r.code.find_char('&') < 0) continue;
      Str c = r.code;
      for (uint32_t k = 0u; k < c.n; ++k) {
        if (c.p[k] != '&') continue;
        if (k + 1u < c.n && (c.p[k + 1u] == '&' || c.p[k + 1u] == '=')) { ++k; continue; }
        if (k > 0u && c.p[k - 1u] == '&') continue;
        uint32_t p = k + 1u;
        while (p < c.n && (is_ws(c.p[p]) || c.p[p] == '(')) ++p;
        if (p < c.n && is_ident_start(c.p[p])) {
          uint32_t ns = p;
          while (p < c.n && is_word(c.p[p])) ++p;
          if (!post_addr_taken.add(a, c.slice(ns, p))) { ctx.oom = true; return; }
        }
      }
    }
    // REG-IDA-DECL-INIT-READ: `cur` has no declarations; see refresh_addr_taken.
    for (uint32_t i = 0u; i < post_decls.len; ++i) {
      const int32_t bi = find_body_idx_by_rec_id(body, post_decls[i].rec_id);
      if (!post_decls[i].has_init || bi < 0 || body[static_cast<uint32_t>(bi)].removed()) continue;
      if (!add_decl_init_reads(ctx, body[static_cast<uint32_t>(bi)].code, post_decls[i].name, post_addr_taken,
                               [&](Str id) { return find_decl_by_name(post_decls, id) >= 0; })) return;
    }

    // ------------------------------------------------------------------------
    // Post-tidy fixed-point loop (2 or 3 passes)
    // ------------------------------------------------------------------------
    uint32_t max_passes = (body.len > 400u) ? 2u : 3u;
    for (uint32_t pass = 0u; pass < max_passes; ++pass) {
      if (ctx.over_budget(body.len) || ctx.check_oom()) break;
      bool touched = false;

      // Sync DeclEntry::removed flags with body records
      for (uint32_t di = 0u; di < post_decls.len; ++di) {
        int32_t bi = find_body_idx_by_rec_id(body, post_decls[di].rec_id);
        if (bi < 0 || body[static_cast<uint32_t>(bi)].removed()) post_decls[di].removed = true;
      }

      AVec<uint32_t> cur{};
      for (uint32_t i = 0u; i < body.len; ++i) {
        if (!body[i].removed() && !body[i].blank() && !body[i].is_decl()) {
          if (!cur.push(a, i)) { ctx.oom = true; return; }
        }
      }

      MentionTable mentions{};
      bool has_post_goto_or_label = false;
      for (uint32_t k = 0u; k < cur.len; ++k) {
        Str code = body[cur[k]].code;
        if (!has_post_goto_or_label && (is_label_code(code) || starts_with_kw(code, "goto"))) {
          has_post_goto_or_label = true;
        }
        uint32_t p = 0u;
        while (p < code.n) {
          if (is_ident_start(code.p[p]) && (p == 0u || !is_digit(code.p[p - 1u]))) {
            uint32_t s = p++;
            while (p < code.n && is_word(code.p[p])) ++p;
            if (!mentions.bump(a, code.slice(s, p), 1u, static_cast<int32_t>(k))) { ctx.oom = true; return; }
          } else {
            ++p;
          }
        }
      }

      // 1. eliminateDeadAndNops(cur, { stripVoid: true })
      if (eliminate_dead_and_nops_indices(ctx, body, cur, true)) touched = true;
      if (ctx.check_oom()) return;

      // 2. simplifyAddrDerefCasts
      for (uint32_t i = 0u; i < cur.len; ++i) {
        StyleRec& r = body[cur[i]];
        if (r.removed() || r.blank()) continue;
        Str sc = simplify_addr_deref_casts(a, r.code, post_types, post_array_types);
        if (ctx.check_oom()) return;
        if (!sc.eq(r.code)) { r.code = sc; touched = true; }
      }

      // 3. Consecutive constant arithmetic folding + Straight-line forward subst & dead-store elim
      for (uint32_t i = 0u; i < cur.len; ++i) {
        StyleRec& r = body[cur[i]];
        if (r.removed() || !is_simple_stmt_post(r)) continue;
        if (i > 0u && is_braceless_head(body[cur[i - 1u]].code)) continue;

        // 3a. Consecutive constant arithmetic folding
        if (i + 1u < cur.len) {
          StyleRec& n = body[cur[i + 1u]];
          if (!n.removed() && n.indent == r.indent && is_simple_stmt_post(n)) {
            Str v2{nullptr, 0u};
            char sign2 = 0;
            uint64_t val2 = 0ULL;
            bool got_c2 = false;
            CompoundPair cp2 = parse_compound(n.code);
            if (cp2.valid && (cp2.op.eq_c("+") || cp2.op.eq_c("-")) && parse_plain_u64_dec_or_hex(cp2.rhs, val2)) {
              v2 = cp2.lhs;
              sign2 = cp2.op.p[0];
              got_c2 = true;
            } else {
              AssignPair ap2 = c_parse_assign(n.code);
              if (ap2.valid && ap2.rhs.n > ap2.lhs.n &&
                  bytes_eq(ap2.rhs.p, ap2.lhs.p, ap2.lhs.n) && !is_word(ap2.rhs.p[ap2.lhs.n])) {
                uint32_t p = ap2.lhs.n;
                while (p < ap2.rhs.n && is_ws(ap2.rhs.p[p])) ++p;
                if (p < ap2.rhs.n && (ap2.rhs.p[p] == '+' || ap2.rhs.p[p] == '-')) {
                  sign2 = ap2.rhs.p[p++];
                  if (parse_plain_u64_dec_or_hex(ap2.rhs.slice(p, ap2.rhs.n).trim(), val2)) {
                    v2 = ap2.lhs;
                    got_c2 = true;
                  }
                }
              }
            }
            if (got_c2) {
              Str vt = post_types.get(v2);
              if (vt.n > 0u && !is_float_type(vt) && (c_int_info(vt) != 0u || vt.find_char('*') >= 0)) {
                int64_t d2 = (sign2 == '-') ? -static_cast<int64_t>(val2) : static_cast<int64_t>(val2);
                bool folded_arith = false;
                AssignPair ap1 = c_parse_assign(r.code);
                if (ap1.valid && ap1.lhs.eq(v2)) {
                  // v = atom [+-] C1;
                  int32_t op_pos = -1;
                  for (int32_t k = static_cast<int32_t>(ap1.rhs.n) - 1; k >= 1; --k) {
                    if (ap1.rhs.p[k] == '+' || ap1.rhs.p[k] == '-') { op_pos = k; break; }
                  }
                  if (op_pos > 0) {
                    Str atom_s = ap1.rhs.slice(0u, static_cast<uint32_t>(op_pos)).trim();
                    Str c1_s = ap1.rhs.slice(static_cast<uint32_t>(op_pos) + 1u, ap1.rhs.n).trim();
                    uint64_t val1 = 0ULL;
                    if (c_is_atom(atom_s) && parse_plain_u64_dec_or_hex(c1_s, val1)) {
                      int64_t d1 = (ap1.rhs.p[op_pos] == '-') ? -static_cast<int64_t>(val1) : static_cast<int64_t>(val1);
                      int64_t sum = d1 + d2;
                      int64_t abs_sum = sum < 0 ? -sum : sum;
                      if (abs_sum < 0x7FFFFFFFLL) {
                        StrBuf sb{};
                        if (sum == 0) {
                          if (!sb.push_str(a, v2) || !sb.push_c(a, " = ") || !sb.push_str(a, atom_s) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                        } else {
                          if (!sb.push_str(a, v2) || !sb.push_c(a, " = ") || !sb.push_str(a, atom_s) ||
                              !sb.push_c(a, sum > 0 ? " + " : " - ") || !sb.push_u64(a, static_cast<uint64_t>(abs_sum)) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                        }
                        r.code = sb.view();
                        n.set_removed(true);
                        touched = true;
                        folded_arith = true;
                      }
                    }
                  }
                } else {
                  CompoundPair cp1 = parse_compound(r.code);
                  uint64_t val1 = 0ULL;
                  if (cp1.valid && cp1.lhs.eq(v2) && (cp1.op.eq_c("+") || cp1.op.eq_c("-")) &&
                      parse_plain_u64_dec_or_hex(cp1.rhs, val1)) {
                    int64_t d1 = (cp1.op.p[0] == '-') ? -static_cast<int64_t>(val1) : static_cast<int64_t>(val1);
                    int64_t sum = d1 + d2;
                    int64_t abs_sum = sum < 0 ? -sum : sum;
                    if (abs_sum < 0x7FFFFFFFLL) {
                      if (sum == 0) {
                        r.set_removed(true);
                        n.set_removed(true);
                      } else {
                        StrBuf sb{};
                        if (!sb.push_str(a, v2) || !sb.push_c(a, sum > 0 ? " += " : " -= ") ||
                            !sb.push_u64(a, static_cast<uint64_t>(abs_sum)) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                        r.code = sb.view();
                        n.set_removed(true);
                      }
                      touched = true;
                      folded_arith = true;
                    }
                  }
                }
                if (folded_arith) continue;
              }
            }
          }
        }

        // 3b. Straight-line forward substitution & dead-store elimination
        AssignPair a_rec = c_parse_assign(r.code);
        bool lhs_is_decl = a_rec.valid && find_decl_by_name(post_decls, a_rec.lhs) >= 0;
        bool lhs_is_param = a_rec.valid && post_sig.valid && post_sig.params.has(a_rec.lhs);
        if (!a_rec.valid || !(lhs_is_decl || lhs_is_param) || post_addr_taken.has(a_rec.lhs)) continue;

        Str v = a_rec.lhs;
        bool pure = c_is_pure_expr(a_rec.rhs);
        Str rhs_bc = c_bare_call(a_rec.rhs);

        if (pure && lhs_is_decl && post_dead_after(ctx, body, cur, i, v, -1, ctx.body_indent, mentions, has_post_goto_or_label)) {
          r.set_removed(true);
          touched = true;
          continue;
        }
        if (!pure && rhs_bc.n > 0u && lhs_is_decl && post_dead_after(ctx, body, cur, i, v, -1, ctx.body_indent, mentions, has_post_goto_or_label)) {
          Str sc = str_concat2(a, rhs_bc, str_c(";"));
          if (ctx.check_oom()) return;
          r.code = sc;
          touched = true;
          continue;
        }

        bool type_safe = post_sub_type_safe(post_env, v, a_rec.rhs);
        bool atom = c_is_atom(a_rec.rhs);
        AVec<Str> rhs_comma{};
        split_top(a, a_rec.rhs, ',', rhs_comma);
        bool immediate_next = (i + 1u < cur.len) && !body[cur[i + 1u]].removed() &&
                              body[cur[i + 1u]].indent == r.indent && rhs_comma.len == 1u;
        bool immediate_copy_or_ret = false;
        if (immediate_next) {
          Str nc = body[cur[i + 1u]].code;
          Str ret_e{nullptr, 0u};
          if (match_return_expr(nc, ret_e) && ret_e.eq(v)) {
            immediate_copy_or_ret = true;
          } else if (is_simple_stmt_post(body[cur[i + 1u]])) {
            AssignPair na = c_parse_assign(nc);
            if (na.valid && na.rhs.eq(v)) immediate_copy_or_ret = true;
          }
        }
        if (!(pure || rhs_bc.n > 0u || immediate_copy_or_ret)) continue;

        StrSet deps{};
        if (!collect_idents(a, a_rec.rhs, deps)) { ctx.oom = true; return; }
        uint32_t j = i + 1u;
        bool blocked = false;
        for (; j < cur.len; ++j) {
          const StyleRec& n = body[cur[j]];
          if (n.removed()) continue;
          if (n.indent != r.indent || !is_simple_stmt_post(n)) {
            Str kw_tmp{nullptr, 0u}, cond_tmp{nullptr, 0u};
            if (starts_with_kw(n.code, "return") && n.indent == r.indent) break;
            if (n.indent == r.indent && is_if_or_switch_open(n.code, kw_tmp, cond_tmp) && c_count_ident(n.code, v) > 0u) break;
            if (n.indent == r.indent - 1 && is_close_while_stmt(n.code) && c_count_ident(n.code, v) > 0u) break;
            blocked = true;
            break;
          }
          if (c_count_ident(n.code, v) > 0u) break;
          if (!pure) { blocked = true; break; }
          Str w = writes_of_rec(n);
          if (w.n > 0u && deps.has(w)) { blocked = true; break; }
          if (c_reads_memory(a_rec.rhs)) {
            AssignPair sa = c_parse_assign(n.code);
            CompoundPair sc = !sa.valid ? parse_compound(n.code) : CompoundPair{};
            bool local_pure_write = false;
            if (sa.valid && (find_decl_by_name(post_decls, sa.lhs) >= 0 || (post_sig.valid && post_sig.params.has(sa.lhs))) &&
                !post_addr_taken.has(sa.lhs) && c_is_pure_expr(sa.rhs)) {
              local_pure_write = true;
            } else if (sc.valid && (find_decl_by_name(post_decls, sc.lhs) >= 0 || (post_sig.valid && post_sig.params.has(sc.lhs))) &&
                       !post_addr_taken.has(sc.lhs) && (sc.rhs.n == 0u || c_is_pure_expr(sc.rhs))) {
              local_pure_write = true;
            }
            if (!local_pure_write && mem_write_conflicts(a_rec.rhs, n.code)) { blocked = true; break; }
          }
        }
        if (blocked || j >= cur.len) continue;

        StyleRec& use = body[cur[j]];
        Str if_kw{nullptr, 0u}, if_cond{nullptr, 0u};
        if (is_if_or_switch_open(use.code, if_kw, if_cond)) {
          uint32_t cnt = c_count_ident(if_cond, v);
          bool ok_if = type_safe && (cnt == 1u || (atom && cnt > 1u));
          if (ok_if && !pure) {
            Str rhs_callee = rhs_bc.n > 0u ? extract_call_callee(rhs_bc) : Str{nullptr, 0u};
            bool is_io = rhs_callee.n > 0u && is_io_call_name(rhs_callee);
            if (j != i + 1u || cnt != 1u || rhs_bc.n == 0u || is_io || a_rec.rhs.n > 90u ||
                !c_is_pure_expr(if_cond) || has_cond_branch_op(if_cond)) {
              ok_if = false;
            }
          } else if (ok_if) {
            if (c_reads_memory(a_rec.rhs) && !c_is_pure_expr(if_cond)) ok_if = false;
            if (!atom && a_rec.rhs.n > 90u) ok_if = false;
            if (has_cond_branch_op(if_cond) && !atom) ok_if = false;
          }
          if (ok_if) {
            bool dead_after_if = false;
            if (mentions.get_count(v) <= c_count_ident(r.code, v) + cnt) {
              bool any_other = false;
              for (uint32_t k = 0u; k < cur.len; ++k) {
                if (k == i || k == j || body[cur[k]].removed()) continue;
                if (c_count_ident(body[cur[k]].code, v) > 0u) { any_other = true; break; }
              }
              if (!any_other) dead_after_if = true;
            }
            if (!dead_after_if) {
              int32_t close_idx = -1;
              bool used_in_block = false;
              for (uint32_t k = j + 1u; k < cur.len; ++k) {
                const StyleRec& nk = body[cur[k]];
                if (nk.removed()) continue;
                if (nk.indent == use.indent) { close_idx = static_cast<int32_t>(k); break; }
                if (nk.indent < use.indent) break;
                if (is_label_code(nk.code) || c_count_ident(nk.code, v) > 0u) { used_in_block = true; break; }
              }
              if (!used_in_block && close_idx > static_cast<int32_t>(j) &&
                  body[cur[static_cast<uint32_t>(close_idx)]].code.eq_c("}")) {
                uint32_t next_after = static_cast<uint32_t>(close_idx) + 1u;
                while (next_after < cur.len && body[cur[next_after]].removed()) ++next_after;
                if (next_after >= cur.len || !starts_with_kw(body[cur[next_after]].code, "else")) {
                  if (post_dead_after(ctx, body, cur, static_cast<uint32_t>(close_idx), v, static_cast<int32_t>(cur[i]),
                                      ctx.body_indent, mentions, has_post_goto_or_label)) {
                    dead_after_if = true;
                  }
                }
              }
            }
            if (dead_after_if) {
              Str rhs_s = (r.lit_count > 0u && use.lit_count > 0u) ? shift_hexlit_indices(a, a_rec.rhs, use.lit_count) : a_rec.rhs;
              Str repl = atom ? rhs_s : paren_expr(a, rhs_s);
              for (uint32_t di = 0u; di < deps.items.len; ++di) {
                mentions.bump(a, deps.items[di], cnt > 1u ? (cnt - 1u) : 0u, static_cast<int32_t>(j));
              }
              Str new_cond = c_replace_ident_one(a, if_cond, v, repl);
              StrBuf sb{};
              if (!sb.push_str(a, if_kw) || !sb.push_c(a, " (") || !sb.push_str(a, new_cond) || !sb.push_c(a, ") {")) {
                ctx.oom = true; return;
              }
              use.code = sb.view();
              if (r.lit_count > 0u && !append_lits_from(ctx, use, r)) return;
              r.set_removed(true);
              touched = true;
              continue;
            }
          }
        } else if (!is_close_while_stmt(use.code)) {
          AssignPair ua = c_parse_assign(use.code);
          CompoundPair ucomp = !ua.valid ? parse_compound(use.code) : CompoundPair{};
          Str ustore_lhs{nullptr, 0u}, ustore_rhs{nullptr, 0u};
          bool has_ustore = (!ua.valid && !ucomp.valid) ? match_store_stmt(use.code, ustore_lhs, ustore_rhs) : false;
          uint32_t ustore_lhs_cnt = has_ustore ? c_count_ident(ustore_lhs, v) : 0u;
          uint32_t ustore_rhs_cnt = has_ustore ? c_count_ident(ustore_rhs, v) : 0u;

          if (has_ustore && ustore_lhs_cnt > 0u) {
            uint32_t total = ustore_lhs_cnt + ustore_rhs_cnt;
            if (type_safe && pure && (total == 1u || atom) && (atom || a_rec.rhs.n <= 90u) &&
                post_dead_after(ctx, body, cur, j, v, static_cast<int32_t>(cur[i]), ctx.body_indent, mentions, has_post_goto_or_label) &&
                (!c_reads_memory(a_rec.rhs) || (c_is_pure_expr(ustore_lhs) && c_is_pure_expr(ustore_rhs)))) {
              Str rhs_s = (r.lit_count > 0u && use.lit_count > 0u) ? shift_hexlit_indices(a, a_rec.rhs, use.lit_count) : a_rec.rhs;
              Str repl = atom ? rhs_s : paren_expr(a, rhs_s);
              for (uint32_t di = 0u; di < deps.items.len; ++di) {
                mentions.bump(a, deps.items[di], total > 1u ? (total - 1u) : 0u, static_cast<int32_t>(j));
              }
              Str new_lhs = c_replace_ident_one(a, ustore_lhs, v, repl);
              Str new_rhs = ustore_rhs_cnt > 0u ? c_replace_ident_one(a, ustore_rhs, v, repl) : ustore_rhs;
              StrBuf sb{};
              if (!sb.push_str(a, new_lhs) || !sb.push_c(a, " = ") || !sb.push_str(a, new_rhs) || !sb.push_ch(a, ';')) {
                ctx.oom = true; return;
              }
              use.code = sb.view();
              if (r.lit_count > 0u && !append_lits_from(ctx, use, r)) return;
              r.set_removed(true);
              touched = true;
              continue;
            }
          } else {
            Str target{nullptr, 0u};
            bool has_target = false;
            bool is_ret_use = false;
            if (ua.valid) { target = ua.rhs; has_target = true; }
            else if (ucomp.valid) { target = ucomp.rhs; has_target = true; }
            else if (has_ustore) { target = ustore_rhs; has_target = true; }
            else if (match_return_expr(use.code, target)) { has_target = true; is_ret_use = true; }
            else if (use.code.n > 1u && use.code.p[use.code.n - 1u] == ';') {
              Str no_semi = use.code.slice(0u, use.code.n - 1u);
              if (c_bare_call(no_semi).n > 0u) { target = no_semi; has_target = true; }
            }

            if (has_target && !(ucomp.valid && ucomp.lhs.eq(v))) {
              uint32_t n_cnt = c_count_ident(target, v);
              bool len_ok = atom || is_ret_use || a_rec.rhs.n <= 90u;
              bool dead_ok = (ua.valid && ua.lhs.eq(v)) || is_ret_use ||
                             post_dead_after(ctx, body, cur, j, v, static_cast<int32_t>(cur[i]), ctx.body_indent, mentions, has_post_goto_or_label);
              bool mem_ok = true;
              if (c_reads_memory(a_rec.rhs) && (!c_is_pure_expr(target) || (has_ustore && !c_is_pure_expr(ustore_lhs)))) {
                mem_ok = false;
                if ((pure || (target.n > 0u && target.p[0] == '[')) && !has_ustore) {
                  Str bc = c_bare_call(target);
                  if (bc.n > 0u && bc.p[0] == '[') {
                    // `[recv sel:v]`: the receiver and every argument must be pure; a call
                    // moved here (next line only, see below) must also not cross a load
                    Str inner = c_replace_ident_one(a, bc.slice(1u, bc.n - 1u), v, str_c("0"));
                    if (c_is_pure_expr(inner) && (pure || !c_reads_memory(inner))) mem_ok = true;
                  } else if (bc.n > 0u) {
                    int32_t op = bc.find_char('(');
                    if (op > 0 && bc.n > static_cast<uint32_t>(op) + 1u) {
                      AVec<Str> cargs{};
                      if (split_top(a, bc.slice(static_cast<uint32_t>(op) + 1u, bc.n - 1u), ',', cargs)) {
                        bool all_p = true;
                        for (uint32_t ci = 0u; ci < cargs.len; ++ci) {
                          if (!c_is_pure_expr(cargs[ci].trim())) { all_p = false; break; }
                        }
                        if (all_p) mem_ok = true;
                      }
                    }
                  }
                }
              }
              bool call_ok = true;
              if (!pure) {
                // #10170: preserve unconditional evaluation after renaming too
                // (conditional arguments in ida-call-conservation.test.mjs).
                if (j != i + 1u || target.find_char('?') >= 0 ||
                    target.find_c("&&") >= 0 || target.find_c("||") >= 0) {
                  call_ok = false;
                } else {
                  Str target_no_v = c_replace_ident_one(a, target, v, str_c("0"));
                  if (!c_is_pure_expr(target_no_v)) {
                    call_ok = false;
                    Str rhs_callee = rhs_bc.n > 0u ? extract_call_callee(rhs_bc) : Str{nullptr, 0u};
                    bool is_io = rhs_callee.n > 0u && is_io_call_name(rhs_callee);
                    Str bc = !is_io ? c_bare_call(target) : Str{nullptr, 0u};
                    if (bc.n > 0u && n_cnt == 1u && bc.p[0] == '[') {
                      // `v = f(a); [v sel:b];` -> `[f(a) sel:b];` when nothing else in the send can observe the move
                      Str inner = c_replace_ident_one(a, bc.slice(1u, bc.n - 1u), v, str_c("0"));
                      if (c_is_pure_expr(inner) && !c_reads_memory(inner) && target.n + a_rec.rhs.n <= 120u) {
                        call_ok = true;
                      }
                    } else if (bc.n > 0u && n_cnt == 1u) {
                      int32_t op = bc.find_char('(');
                      if (op > 0 && bc.n > static_cast<uint32_t>(op) + 1u) {
                        AVec<Str> cargs{};
                        if (split_top(a, bc.slice(static_cast<uint32_t>(op) + 1u, bc.n - 1u), ',', cargs)) {
                          uint32_t v_arg_cnt = 0u;
                          Str v_arg_str{nullptr, 0u};
                          bool other_ok = true;
                          for (uint32_t ci = 0u; ci < cargs.len; ++ci) {
                            Str at = cargs[ci].trim();
                            if (c_count_ident(at, v) > 0u) { ++v_arg_cnt; v_arg_str = at; }
                            else if (!c_is_pure_expr(at) || c_reads_memory(at)) { other_ok = false; break; }
                          }
                          if (v_arg_cnt == 1u && (v_arg_str.eq(v) || c_is_pure_expr(v_arg_str)) &&
                              other_ok && target.n + a_rec.rhs.n <= 120u) {
                            call_ok = true;
                          }
                        }
                      }
                    }
                  }
                }
              }
              Str t_trim = target.trim();
              bool pure_copy_same_type = ua.valid && t_trim.eq(v) && post_types.has(ua.lhs) && post_types.has(v) &&
                                         c_same_type(post_types.get(ua.lhs), post_types.get(v));
              bool width_preserving_copy = false;
              if (!type_safe && !pure_copy_same_type && ua.valid && t_trim.eq(v) && post_types.has(ua.lhs) && post_types.has(v)) {
                uint32_t vi = c_int_info(post_types.get(v));
                uint32_t ui = c_int_info(post_types.get(ua.lhs));
                Str rhs_t = infer_post_expr_type(post_env, a_rec.rhs);
                if (vi != 0u && ui != 0u && c_int_width(vi) >= c_int_width(ui) &&
                    rhs_t.n > 0u && c_same_type(post_types.get(ua.lhs), rhs_t)) {
                  width_preserving_copy = true;
                }
              }
              bool ret_same_type = is_ret_use && t_trim.eq(v) && post_sig.valid && post_sig.ret.n > 0u &&
                                   post_types.has(v) && c_same_type(post_types.get(v), post_sig.ret);
              bool store_same_type = false;
              if (!type_safe && has_ustore && t_trim.eq(v) && post_types.has(v)) {
                Str dst_t = infer_post_expr_type(post_env, ustore_lhs);
                Str rhs_t = infer_post_expr_type(post_env, a_rec.rhs);
                uint32_t vi = c_int_info(post_types.get(v));
                uint32_t di = dst_t.n > 0u ? c_int_info(dst_t) : 0u;
                if (dst_t.n > 0u && rhs_t.n > 0u && vi != 0u && di != 0u &&
                    c_int_width(vi) >= c_int_width(di) && c_same_type(dst_t, rhs_t)) {
                  store_same_type = true;
                }
              }
              if ((type_safe || pure_copy_same_type || width_preserving_copy || ret_same_type || store_same_type) &&
                  n_cnt > 0u && (n_cnt == 1u || atom) && len_ok && dead_ok && mem_ok && call_ok) {
                Str repl = (atom || t_trim.eq(v)) ? a_rec.rhs : paren_expr(a, a_rec.rhs);
                for (uint32_t di = 0u; di < deps.items.len; ++di) {
                  mentions.bump(a, deps.items[di], n_cnt > 1u ? (n_cnt - 1u) : 0u, static_cast<int32_t>(j));
                }
                Str repl_s = (r.lit_count > 0u && use.lit_count > 0u) ? shift_hexlit_indices(a, repl, use.lit_count) : repl;
                Str replaced = c_replace_ident_one(a, target, v, repl_s);
                StrBuf sb{};
                if (ua.valid) {
                  if (!sb.push_str(a, ua.lhs) || !sb.push_c(a, " = ") || !sb.push_str(a, replaced) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                } else if (ucomp.valid) {
                  if (!sb.push_str(a, ucomp.lhs) || !sb.push_ch(a, ' ') || !sb.push_str(a, ucomp.op) ||
                      !sb.push_c(a, "= ") || !sb.push_str(a, replaced) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                } else if (has_ustore) {
                  if (!sb.push_str(a, ustore_lhs) || !sb.push_c(a, " = ") || !sb.push_str(a, replaced) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                } else if (is_ret_use) {
                  if (!sb.push_c(a, "return ") || !sb.push_str(a, replaced) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                } else {
                  if (!sb.push_str(a, replaced) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                }
                use.code = sb.view();
                if (r.lit_count > 0u && !append_lits_from(ctx, use, r)) return;
                r.set_removed(true);
                touched = true;
                continue;
              }
            }
          }
        }
      }

      // 4. `v = expr; return v;`, c_simplify_statement, redundant cast stripping
      for (uint32_t i = 0u; i < cur.len; ++i) {
        StyleRec& r = body[cur[i]];
        if (r.removed()) continue;

        if (i + 1u < cur.len && !body[cur[i + 1u]].removed() && body[cur[i + 1u]].indent == r.indent &&
            !(i > 0u && is_braceless_head(body[cur[i - 1u]].code))) {
          AssignPair ap = c_parse_assign(r.code);
          Str ret_e{nullptr, 0u};
          if (ap.valid && match_return_expr(body[cur[i + 1u]].code, ret_e) && ret_e.eq(ap.lhs) &&
              (find_decl_by_name(post_decls, ap.lhs) >= 0 || (post_sig.valid && post_sig.params.has(ap.lhs)))) {
            AVec<Str> parts{};
            if (split_top(a, ap.rhs, ',', parts) && parts.len == 1u) {
              StyleRec& next_r = body[cur[i + 1u]];
              Str rhs_s = (r.lit_count > 0u && next_r.lit_count > 0u) ? shift_hexlit_indices(a, ap.rhs, next_r.lit_count) : ap.rhs;
              Str rc = str_concat3(a, str_c("return "), rhs_s, str_c(";"));
              if (ctx.check_oom()) return;
              next_r.code = rc;
              if (r.lit_count > 0u && !append_lits_from(ctx, next_r, r)) return;
              r.set_removed(true);
              touched = true;
              continue;
            }
          }
        }

        Str next = c_simplify_statement(a, r.code, post_ctx);
        if (ctx.check_oom()) return;

        // Strip redundant pointer / `(unsigned __int64)` cast on assignment/store RHS
        if (next.n > 0u && next.p[next.n - 1u] == ';' && next.find_c(" = (") >= 0) {
          AssignPair asg_p = c_parse_assign(next);
          if (asg_p.valid && post_types.has(asg_p.lhs) && asg_p.rhs.n > 2u && asg_p.rhs.p[0] == '(') {
            int32_t cl = asg_p.rhs.find_char(')', 1u);
            if (cl > 1) {
              Str raw_cast = asg_p.rhs.slice(1u, static_cast<uint32_t>(cl));
              if (raw_cast.find_char('(') < 0 && !is_intptr_type_name(raw_cast)) {
                Str lhs_t = norm_type(a, post_types.get(asg_p.lhs));
                Str cast_t = norm_type(a, strip_leading_const(raw_cast));
                Str rest_p = asg_p.rhs.slice(static_cast<uint32_t>(cl) + 1u, asg_p.rhs.n).trim();
                Str unw_p = strip_outer_paren_once(rest_p);
                Str rhs_t = c_is_unary_expr(rest_p) ? infer_post_expr_type(post_env, unw_p) : Str{nullptr, 0u};
                bool rhs_is_ptr = rhs_t.n > 0u && rhs_t.find_char('*') >= 0;
                bool rhs_is_sub = is_sub_call_expr(unw_p);
                if (!unw_p.starts_with_c("&global_") && ((lhs_t.find_char('*') >= 0 && c_same_type(cast_t, lhs_t) && (rhs_is_ptr || rhs_is_sub)) ||
                    (c_same_type(lhs_t, str_c("unsigned __int64")) && c_same_type(cast_t, str_c("unsigned __int64")) && rhs_is_ptr))) {
                  StrBuf sb{};
                  if (!sb.push_str(a, asg_p.lhs) || !sb.push_c(a, " = ") || !sb.push_str(a, unw_p) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                  next = sb.view();
                }
              }
            }
          }
          // Store RHS: `*p = (T)e;` or `arr[i] = (T)e;`
          Str st_lhs{nullptr, 0u}, st_rhs{nullptr, 0u};
          if (match_store_stmt(next, st_lhs, st_rhs) && st_rhs.n > 2u && st_rhs.p[0] == '(') {
            int32_t cl = st_rhs.find_char(')', 1u);
            if (cl > 1) {
              Str raw_cast = st_rhs.slice(1u, static_cast<uint32_t>(cl));
              if (raw_cast.find_char('(') < 0 && !is_intptr_type_name(raw_cast)) {
                Str lhs_t = infer_post_expr_type(post_env, st_lhs);
                Str rest = st_rhs.slice(static_cast<uint32_t>(cl) + 1u, st_rhs.n).trim();
                if (lhs_t.n > 0u && c_is_unary_expr(rest)) {
                  Str unwrapped = strip_outer_paren_once(rest);
                  if (c_int_info(lhs_t) != 0u && c_same_type(raw_cast, lhs_t) && is_integer_valued(a, rest, post_types)) {
                    StrBuf sb{};
                    if (!sb.push_str(a, st_lhs) || !sb.push_c(a, " = ") || !sb.push_str(a, unwrapped) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                    next = sb.view();
                  } else {
                    Str rhs_t = infer_post_expr_type(post_env, unwrapped);
                    Str cast_nc = norm_type(a, strip_leading_const(raw_cast));
                    if (!unwrapped.starts_with_c("&global_") && rhs_t.n > 0u && rhs_t.find_char('*') >= 0 &&
                        ((lhs_t.find_char('*') >= 0 && c_same_type(cast_nc, lhs_t)) ||
                         (c_same_type(lhs_t, str_c("unsigned __int64")) && c_same_type(raw_cast, str_c("unsigned __int64"))))) {
                      StrBuf sb{};
                      if (!sb.push_str(a, st_lhs) || !sb.push_c(a, " = ") || !sb.push_str(a, unwrapped) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                      next = sb.view();
                    }
                  }
                }
              }
            }
          }
        }
        // Strip redundant pointer / `(unsigned __int64)` cast on `return (T)ptr;`
        if (next.starts_with_c("return (") && post_ctx.ret.n > 0u) {
          Str ret_e{nullptr, 0u};
          if (match_return_expr(next, ret_e) && ret_e.n > 2u && ret_e.p[0] == '(') {
            int32_t cl = ret_e.find_char(')', 1u);
            if (cl > 1) {
              Str raw_cast = ret_e.slice(1u, static_cast<uint32_t>(cl));
              if (raw_cast.find_char('(') < 0 && !is_intptr_type_name(raw_cast)) {
                Str ret_t = norm_type(a, post_ctx.ret);
                Str cast_t = norm_type(a, strip_leading_const(raw_cast));
                Str rest_r = ret_e.slice(static_cast<uint32_t>(cl) + 1u, ret_e.n).trim();
                Str unw_r = strip_outer_paren_once(rest_r);
                Str rhs_t = c_is_unary_expr(rest_r) ? infer_post_expr_type(post_env, unw_r) : Str{nullptr, 0u};
                if (!unw_r.starts_with_c("&global_") && rhs_t.n > 0u && rhs_t.find_char('*') >= 0 &&
                    ((ret_t.find_char('*') >= 0 && c_same_type(cast_t, ret_t)) ||
                     (c_same_type(ret_t, str_c("unsigned __int64")) && c_same_type(cast_t, str_c("unsigned __int64"))))) {
                  next = str_concat3(a, str_c("return "), unw_r, str_c(";"));
                  if (ctx.check_oom()) return;
                }
              }
            }
          }
        }
        if (!next.eq(r.code)) { r.code = next; touched = true; }
      }

      // 5. Post-tidy copy propagation A & B (L4529-4825)
      {
        bool has_goto_or_switch = false;
        for (uint32_t k = 0u; k < cur.len; ++k) {
          Str c = body[cur[k]].code;
          if (is_label_code(c) || starts_with_kw(c, "goto") || c.has_word(str_c("switch"))) {
            has_goto_or_switch = true;
            break;
          }
        }
        uint32_t entry_end = 0u;
        while (entry_end < cur.len) {
          const StyleRec& x = body[cur[entry_end]];
          if (x.removed()) { ++entry_end; continue; }
          if (x.indent != ctx.body_indent || !is_simple_stmt_post(x) ||
              is_label_code(x.code) || is_braceless_head(x.code)) break;
          ++entry_end;
        }

        auto cur_writes_of = [&](Str id, AVec<uint32_t>& out_cur_idxs) -> bool {
          out_cur_idxs.len = 0u;
          for (uint32_t k = 0u; k < cur.len; ++k) {
            const StyleRec& x = body[cur[k]];
            if (!x.removed() && c_writes_anywhere(x.code, id)) {
              if (!out_cur_idxs.push(a, k)) { ctx.oom = true; return false; }
            }
          }
          return true;
        };

        auto decl_init_mentions = [&](Str id, int32_t skip_decl_idx) -> bool {
          for (uint32_t odi = 0u; odi < post_decls.len; ++odi) {
            if (static_cast<int32_t>(odi) == skip_decl_idx || post_decls[odi].removed) continue;
            if (post_decls[odi].has_init && c_count_ident(post_decls[odi].init, id) > 0u) return true;
          }
          return false;
        };

        // A) Declaration-initializer copies (L4580-4741)
        for (uint32_t di = 0u; di < post_decls.len; ++di) {
          DeclEntry& d = post_decls[di];
          if (d.removed) continue;
          int32_t d_bi = find_body_idx_by_rec_id(body, d.rec_id);
          if (d_bi < 0 || body[static_cast<uint32_t>(d_bi)].removed()) { d.removed = true; continue; }
          StyleRec& d_rec = body[static_cast<uint32_t>(d_bi)];
          Str v = d.name;
          if ((post_sig.valid && post_sig.params.has(v)) || post_addr_taken.has(v) || !d.has_init) continue;

          // Strip redundant same-type integer/pointer cast on declaration initializer
          if (d.init.n > 2u && d.init.p[0] == '(') {
            int32_t cl = d.init.find_char(')', 1u);
            if (cl > 1) {
              Str raw_cast = d.init.slice(1u, static_cast<uint32_t>(cl));
              if (raw_cast.find_char('(') < 0 && !is_intptr_type_name(raw_cast)) {
                Str cast_t = norm_type(a, strip_leading_const(raw_cast));
                Str rest = d.init.slice(static_cast<uint32_t>(cl) + 1u, d.init.n).trim();
                if (c_is_unary_expr(rest)) {
                  Str unwrapped = strip_outer_paren_once(rest);
                  bool ok_int = (c_int_info(d.type) != 0u) && c_same_type(cast_t, d.type) && is_integer_valued(a, rest, post_types);
                  Str rhs_t = !ok_int ? infer_post_expr_type(post_env, unwrapped) : Str{nullptr, 0u};
                  bool ok_ptr = !unwrapped.starts_with_c("&global_") && rhs_t.n > 0u && rhs_t.find_char('*') >= 0 &&
                                ((d.type.find_char('*') >= 0 && c_same_type(cast_t, d.type)) ||
                                 (c_same_type(d.type, str_c("unsigned __int64")) && c_same_type(cast_t, str_c("unsigned __int64"))));
                  if (ok_int || ok_ptr) {
                    d.init = unwrapped;
                    StrBuf sb{};
                    if (!sb.push_str(a, d.type) || !sb.push_ch(a, ' ') || !sb.push_str(a, d.name) ||
                        !sb.push_c(a, " = ") || !sb.push_str(a, d.init) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                    d_rec.code = sb.view();
                    touched = true;
                  }
                }
              }
            }
          }

          if (d_rec.cmt.n == 0u && !is_v_num_ident(v)) continue;

          AVec<uint32_t> v_writes{};
          if (!cur_writes_of(v, v_writes) || ctx.check_oom()) return;

          // A0) Parameter copy merge
          if (v_writes.len > 0u && is_ident_exact(d.init) && post_sig.valid && post_sig.params.has(d.init)) {
            Str param = d.init;
            AVec<uint32_t> param_writes{};
            if (!cur_writes_of(param, param_writes) || ctx.check_oom()) return;
            if (!param.eq(v) && !post_addr_taken.has(param) && c_same_type(post_types.get(param), d.type) && param_writes.len == 0u) {
              bool param_in_cur = false;
              for (uint32_t k = 0u; k < cur.len; ++k) {
                if (!body[cur[k]].removed() && c_count_ident(body[cur[k]].code, param) > 0u) { param_in_cur = true; break; }
              }
              bool keeps_meaning = !param_in_cur && !decl_init_mentions(param, static_cast<int32_t>(di));
              for (uint32_t wi = 0u; keeps_meaning && wi < v_writes.len; ++wi) {
                const StyleRec& wr = body[cur[v_writes[wi]]];
                if (!writes_of_rec(wr).eq(v)) { keeps_meaning = false; break; }
                AssignPair wa = c_parse_assign(wr.code);
                if (wa.valid && (is_literal_re(wa.rhs) || c_bare_call(wa.rhs).n > 0u)) { keeps_meaning = false; break; }
              }
              if (keeps_meaning) {
                for (uint32_t k = 0u; k < cur.len; ++k) {
                  StyleRec& x = body[cur[k]];
                  if (!x.removed() && c_count_ident(x.code, v) > 0u) x.code = c_replace_ident_one(a, x.code, v, param);
                }
                for (uint32_t odi = 0u; odi < post_decls.len; ++odi) {
                  if (odi == di || post_decls[odi].removed || !post_decls[odi].has_init) continue;
                  if (c_count_ident(post_decls[odi].init, v) > 0u) {
                    post_decls[odi].init = c_replace_ident_one(a, post_decls[odi].init, v, param);
                    int32_t obi = find_body_idx_by_rec_id(body, post_decls[odi].rec_id);
                    if (obi >= 0) {
                      StrBuf sb{};
                      if (!sb.push_str(a, post_decls[odi].type) || !sb.push_ch(a, ' ') || !sb.push_str(a, post_decls[odi].name) ||
                          !sb.push_c(a, " = ") || !sb.push_str(a, post_decls[odi].init) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                      body[static_cast<uint32_t>(obi)].code = sb.view();
                    }
                  }
                }
                d_rec.set_removed(true);
                d.removed = true;
                touched = true;
                continue;
              }
            }
          }

          if (v_writes.len > 0u) continue;

          if (is_ident_exact(d.init)) {
            Str w = d.init;
            AVec<uint32_t> w_writes{};
            if (!cur_writes_of(w, w_writes) || ctx.check_oom()) return;
            bool w_known = find_decl_by_name(post_decls, w) >= 0 || (post_sig.valid && post_sig.params.has(w));
            if (!w.eq(v) && !post_addr_taken.has(w) && w_known && w_writes.len == 0u) {
              if (c_same_type(post_types.get(w), d.type)) {
                for (uint32_t k = 0u; k < cur.len; ++k) {
                  StyleRec& x = body[cur[k]];
                  if (!x.removed() && c_count_ident(x.code, v) > 0u) x.code = c_replace_ident_one(a, x.code, v, w);
                }
                for (uint32_t odi = 0u; odi < post_decls.len; ++odi) {
                  if (odi == di || post_decls[odi].removed || !post_decls[odi].has_init) continue;
                  if (c_count_ident(post_decls[odi].init, v) > 0u) {
                    post_decls[odi].init = c_replace_ident_one(a, post_decls[odi].init, v, w);
                    int32_t obi = find_body_idx_by_rec_id(body, post_decls[odi].rec_id);
                    if (obi >= 0) {
                      StrBuf sb{};
                      if (!sb.push_str(a, post_decls[odi].type) || !sb.push_ch(a, ' ') || !sb.push_str(a, post_decls[odi].name) ||
                          !sb.push_c(a, " = ") || !sb.push_str(a, post_decls[odi].init) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                      body[static_cast<uint32_t>(obi)].code = sb.view();
                    }
                  }
                }
                d_rec.set_removed(true);
                d.removed = true;
                touched = true;
                continue;
              }
              // A1b) Same-width equality-only copy
              uint32_t eq_vi = c_int_info(d.type);
              uint32_t eq_wi = c_int_info(post_types.get(w));
              if (eq_vi != 0u && eq_wi != 0u && c_int_width(eq_vi) == c_int_width(eq_wi) &&
                  c_int_width(eq_vi) >= 32u && !decl_init_mentions(v, static_cast<int32_t>(di))) {
                uint64_t max_pos = (1ULL << (c_int_width(eq_vi) - 1u)) - 1ULL;
                AVec<uint32_t> v_eq_list{};
                for (uint32_t k = 0u; k < cur.len; ++k) {
                  if (!body[cur[k]].removed() && c_count_ident(body[cur[k]].code, v) > 0u) {
                    if (!v_eq_list.push(a, k)) { ctx.oom = true; return; }
                  }
                }
                if (v_eq_list.len > 0u) {
                  bool all_eq = true;
                  for (uint32_t k = 0u; k < v_eq_list.len; ++k) {
                    if (!check_all_eq_only_line(body[cur[v_eq_list[k]]].code, v, max_pos)) { all_eq = false; break; }
                  }
                  if (all_eq) {
                    for (uint32_t k = 0u; k < v_eq_list.len; ++k) {
                      StyleRec& x = body[cur[v_eq_list[k]]];
                      x.code = c_replace_ident_one(a, x.code, v, w);
                    }
                    d_rec.set_removed(true);
                    d.removed = true;
                    touched = true;
                    continue;
                  }
                }
              }
              // A1) Width-preserving O0 register-spill chain
              bool v_used_in_cur = false;
              for (uint32_t k = 0u; k < cur.len; ++k) {
                if (!body[cur[k]].removed() && c_count_ident(body[cur[k]].code, v) > 0u) { v_used_in_cur = true; break; }
              }
              if (!v_used_in_cur && eq_vi != 0u && eq_wi != 0u && c_int_width(eq_vi) >= c_int_width(eq_wi)) {
                AVec<uint32_t> consumers{};
                bool all_exact = true;
                for (uint32_t odi = 0u; odi < post_decls.len; ++odi) {
                  if (odi == di || post_decls[odi].removed || !post_decls[odi].has_init) continue;
                  if (c_count_ident(post_decls[odi].init, v) == 0u) continue;
                  if (post_decls[odi].init.trim().eq(v) && c_same_type(post_types.get(w), post_decls[odi].type)) {
                    if (!consumers.push(a, odi)) { ctx.oom = true; return; }
                  } else {
                    all_exact = false;
                    break;
                  }
                }
                if (all_exact && consumers.len > 0u) {
                  for (uint32_t ci = 0u; ci < consumers.len; ++ci) {
                    DeclEntry& od = post_decls[consumers[ci]];
                    od.init = w;
                    int32_t obi = find_body_idx_by_rec_id(body, od.rec_id);
                    if (obi >= 0) {
                      StrBuf sb{};
                      if (!sb.push_str(a, od.type) || !sb.push_ch(a, ' ') || !sb.push_str(a, od.name) ||
                          !sb.push_c(a, " = ") || !sb.push_str(a, w) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                      body[static_cast<uint32_t>(obi)].code = sb.view();
                    }
                  }
                  d_rec.set_removed(true);
                  d.removed = true;
                  touched = true;
                  continue;
                }
              }
            }
          }

          // Single-use entry-prefix copy from decl init
          if (c_is_pure_expr(d.init) && !c_reads_memory(d.init) && mentions.get_count(v) == 1u &&
              !decl_init_mentions(v, static_cast<int32_t>(di))) {
            int32_t use_idx = -1;
            for (uint32_t k = 0u; k < cur.len; ++k) {
              if (!body[cur[k]].removed() && c_count_ident(body[cur[k]].code, v) > 0u) {
                use_idx = static_cast<int32_t>(k);
                break;
              }
            }
            if (use_idx >= 0 && static_cast<uint32_t>(use_idx) < entry_end) {
              StyleRec& ur = body[cur[static_cast<uint32_t>(use_idx)]];
              AssignPair ua = c_parse_assign(ur.code);
              if (ua.valid && ua.rhs.eq(v) && post_types.has(ua.lhs)) {
                Str lhs_ty = post_types.get(ua.lhs);
                bool width_safe_init = false;
                if (!c_same_type(lhs_ty, d.type)) {
                  Str init_t = infer_post_expr_type(post_env, d.init);
                  uint32_t di_i = c_int_info(d.type);
                  uint32_t li_i = c_int_info(lhs_ty);
                  if (init_t.n > 0u && di_i != 0u && li_i != 0u &&
                      c_int_width(di_i) >= c_int_width(li_i) && c_same_type(lhs_ty, init_t)) {
                    width_safe_init = true;
                  }
                }
                if (c_same_type(lhs_ty, d.type) || width_safe_init) {
                  StrSet init_deps{};
                  if (!collect_idents(a, d.init, init_deps)) { ctx.oom = true; return; }
                  bool dep_written = false;
                  for (uint32_t k = 0u; k < static_cast<uint32_t>(use_idx); ++k) {
                    if (body[cur[k]].removed()) continue;
                    Str wk = writes_of_rec(body[cur[k]]);
                    if (wk.n > 0u && init_deps.has(wk)) { dep_written = true; break; }
                  }
                  if (!dep_written) {
                    StrBuf sb{};
                    Str init_s = (d_rec.lit_count > 0u && ur.lit_count > 0u) ? shift_hexlit_indices(a, d.init, ur.lit_count) : d.init;
                    if (!sb.push_str(a, ua.lhs) || !sb.push_c(a, " = ") || !sb.push_str(a, init_s) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                    ur.code = sb.view();
                    if (d_rec.lit_count > 0u && !append_lits_from(ctx, ur, d_rec)) return;
                    d_rec.set_removed(true);
                    d.removed = true;
                    touched = true;
                    continue;
                  }
                }
              }
            }
          }
        }

        // B) Statement copies (`v = w;`) (L4743-4824)
        for (uint32_t di = 0u; di < post_decls.len; ++di) {
          DeclEntry& d = post_decls[di];
          if (d.removed) continue;
          int32_t d_bi = find_body_idx_by_rec_id(body, d.rec_id);
          if (d_bi < 0 || body[static_cast<uint32_t>(d_bi)].removed()) { d.removed = true; continue; }
          StyleRec& d_rec = body[static_cast<uint32_t>(d_bi)];
          Str v = d.name;
          if ((post_sig.valid && post_sig.params.has(v)) || post_addr_taken.has(v)) continue;
          if (d_rec.cmt.n == 0u && !is_v_num_ident(v)) continue;
          if (d.has_init && !is_literal_re(d.init)) continue;

          AVec<uint32_t> ws{};
          if (!cur_writes_of(v, ws) || ctx.check_oom()) return;
          if (ws.len == 0u) continue;
          uint32_t w_idx = ws[0];
          StyleRec& first_w = body[cur[w_idx]];
          if (first_w.indent != ctx.body_indent) continue;
          if (has_goto_or_switch && w_idx >= entry_end) continue;
          if (w_idx > 0u && is_braceless_head(body[cur[w_idx - 1u]].code)) continue;

          bool read_before = false;
          for (uint32_t k = 0u; k < w_idx; ++k) {
            if (!body[cur[k]].removed() && c_count_ident(body[cur[k]].code, v) > 0u) { read_before = true; break; }
          }
          if (read_before) continue;

          AssignPair ap = c_parse_assign(first_w.code);
          if (!ap.valid || !ap.lhs.eq(v) || !is_ident_exact(ap.rhs)) continue;
          Str w = ap.rhs;
          bool w_known = find_decl_by_name(post_decls, w) >= 0 || (post_sig.valid && post_sig.params.has(w));
          if (w.eq(v) || post_addr_taken.has(w) || !w_known) continue;

          AVec<uint32_t> wws{};
          if (!cur_writes_of(w, wws) || ctx.check_oom()) return;

          // B0) Entry-prefix parameter copy merge
          if (ws.len > 1u && post_sig.valid && post_sig.params.has(w) && wws.len == 0u &&
              c_same_type(post_types.get(w), d.type) && w_idx < entry_end) {
            bool param_used_elsewhere = false;
            for (uint32_t k = 0u; k < cur.len; ++k) {
              if (k == w_idx || body[cur[k]].removed()) continue;
              if (c_count_ident(body[cur[k]].code, w) > 0u) { param_used_elsewhere = true; break; }
            }
            bool keeps_meaning = !param_used_elsewhere && !decl_init_mentions(w, -1);
            for (uint32_t wi = 1u; keeps_meaning && wi < ws.len; ++wi) {
              const StyleRec& wr = body[cur[ws[wi]]];
              if (!writes_of_rec(wr).eq(v)) { keeps_meaning = false; break; }
              AssignPair ra = c_parse_assign(wr.code);
              if (ra.valid && (is_literal_re(ra.rhs) || c_bare_call(ra.rhs).n > 0u)) { keeps_meaning = false; break; }
            }
            if (keeps_meaning) {
              for (uint32_t k = 0u; k < cur.len; ++k) {
                if (k == w_idx || body[cur[k]].removed()) continue;
                if (c_count_ident(body[cur[k]].code, v) > 0u) body[cur[k]].code = c_replace_ident_one(a, body[cur[k]].code, v, w);
              }
              first_w.set_removed(true);
              d_rec.set_removed(true);
              d.removed = true;
              touched = true;
              continue;
            }
          }

          if (ws.len != 1u) continue;
          bool w_ok = false;
          if (post_sig.valid && post_sig.params.has(w)) {
            w_ok = (wws.len == 0u);
          } else if (wws.len == 0u) {
            int32_t wdi = find_decl_by_name(post_decls, w);
            w_ok = (wdi >= 0 && post_decls[static_cast<uint32_t>(wdi)].has_init);
          } else if (wws.len == 1u) {
            uint32_t ww0 = wws[0];
            AssignPair wwa = c_parse_assign(body[cur[ww0]].code);
            w_ok = (body[cur[ww0]].indent == ctx.body_indent && ww0 <= w_idx &&
                    (!has_goto_or_switch || ww0 < entry_end) && wwa.valid && wwa.lhs.eq(w));
          }
          if (!w_ok) continue;

          if (c_same_type(post_types.get(w), d.type)) {
            for (uint32_t k = 0u; k < cur.len; ++k) {
              if (k == w_idx || body[cur[k]].removed()) continue;
              if (c_count_ident(body[cur[k]].code, v) > 0u) body[cur[k]].code = c_replace_ident_one(a, body[cur[k]].code, v, w);
            }
            first_w.set_removed(true);
            d_rec.set_removed(true);
            d.removed = true;
            touched = true;
            continue;
          }

          // B1) Width-preserving O0 register-spill statement chain
          uint32_t vi = c_int_info(d.type);
          uint32_t wi = c_int_info(post_types.get(w));
          if (vi != 0u && wi != 0u && c_int_width(vi) >= c_int_width(wi)) {
            int32_t only_use = -1;
            uint32_t use_cnt = 0u;
            for (uint32_t k = 0u; k < cur.len; ++k) {
              if (k == w_idx || body[cur[k]].removed()) continue;
              if (c_count_ident(body[cur[k]].code, v) > 0u) { only_use = static_cast<int32_t>(k); ++use_cnt; }
            }
            if (use_cnt == 1u && only_use >= 0) {
              StyleRec& u_rec = body[cur[static_cast<uint32_t>(only_use)]];
              AssignPair ua = c_parse_assign(u_rec.code);
              if (ua.valid && ua.rhs.eq(v) && post_types.has(ua.lhs) && c_same_type(post_types.get(w), post_types.get(ua.lhs))) {
                StrBuf sb{};
                if (!sb.push_str(a, ua.lhs) || !sb.push_c(a, " = ") || !sb.push_str(a, w) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                u_rec.code = sb.view();
                first_w.set_removed(true);
                d_rec.set_removed(true);
                d.removed = true;
                touched = true;
              }
            }
          }
        }
      }

      // 6. Post-tidy straight-line copy propagation (L4827-4872)
      struct CopyEdit { uint32_t cur_idx; Str code; };
      for (uint32_t i = 0u; i < cur.len; ++i) {
        StyleRec& r = body[cur[i]];
        if (r.removed() || !is_simple_stmt_post(r)) continue;
        if (i > 0u && is_braceless_head(body[cur[i - 1u]].code)) continue;
        AssignPair ap = c_parse_assign(r.code);
        if (!ap.valid || find_decl_by_name(post_decls, ap.lhs) < 0 || !is_ident_exact(ap.rhs)) continue;
        Str v = ap.lhs, w = ap.rhs;
        bool w_known = find_decl_by_name(post_decls, w) >= 0 || (post_sig.valid && post_sig.params.has(w));
        if (v.eq(w) || !w_known || post_addr_taken.has(v) || post_addr_taken.has(w)) continue;
        if (!c_same_type(post_types.get(w), post_types.get(v))) continue;

        AVec<CopyEdit> edits{};
        bool overwritten = false;
        uint32_t last = i;
        for (uint32_t j = i + 1u; j < cur.len; ++j) {
          const StyleRec& n = body[cur[j]];
          if (n.removed()) continue;
          if (n.indent != r.indent || !is_simple_stmt_post(n)) break;
          AssignPair na = c_parse_assign(n.code);
          if (na.valid && na.lhs.eq(v)) {
            if (c_count_ident(na.rhs, v) > 0u) {
              Str nr = c_replace_ident_one(a, na.rhs, v, w);
              StrBuf sb{};
              if (!sb.push_str(a, v) || !sb.push_c(a, " = ") || !sb.push_str(a, nr) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
              if (!edits.push(a, CopyEdit{j, sb.view()})) { ctx.oom = true; return; }
            }
            overwritten = true;
            last = j;
            break;
          }
          if (c_writes_anywhere(n.code, v)) break;
          bool writes_w = c_writes_anywhere(n.code, w);
          if (c_count_ident(n.code, v) > 0u) {
            if (writes_w) {
              if (na.valid && na.lhs.eq(w) && !c_writes_anywhere(na.rhs, w)) {
                Str nr = c_replace_ident_one(a, na.rhs, v, w);
                StrBuf sb{};
                if (!sb.push_str(a, w) || !sb.push_c(a, " = ") || !sb.push_str(a, nr) || !sb.push_ch(a, ';')) { ctx.oom = true; return; }
                if (!edits.push(a, CopyEdit{j, sb.view()})) { ctx.oom = true; return; }
                last = j;
              }
              break;
            }
            Str repl = c_replace_ident_one(a, n.code, v, w);
            if (ctx.check_oom()) return;
            if (!edits.push(a, CopyEdit{j, repl})) { ctx.oom = true; return; }
            last = j;
          }
          if (writes_w) break;
        }
        if (edits.len == 0u) continue;
        if (!(overwritten || post_dead_after(ctx, body, cur, last, v, static_cast<int32_t>(cur[i]), ctx.body_indent, mentions, has_post_goto_or_label))) continue;
        for (uint32_t ei = 0u; ei < edits.len; ++ei) body[cur[edits[ei].cur_idx]].code = edits[ei].code;
        r.set_removed(true);
        touched = true;
      }

      // 7. Drop declarations that became completely unused or write-only (L4874-4914)
      {
        AVec<uint32_t> all_live{};
        for (uint32_t i = 0u; i < body.len; ++i) {
          if (!body[i].removed() && !body[i].blank()) {
            if (!all_live.push(a, i)) { ctx.oom = true; return; }
          }
        }
        struct WriteHit { uint32_t live_pos; AssignPair ap; };
        for (uint32_t di = 0u; di < post_decls.len; ++di) {
          DeclEntry& d = post_decls[di];
          if (d.removed || d.name.eq_c("sp") || d.name.starts_with_c("__")) continue;
          int32_t d_bi = find_body_idx_by_rec_id(body, d.rec_id);
          if (d_bi < 0 || body[static_cast<uint32_t>(d_bi)].removed()) { d.removed = true; continue; }
          if (d.has_init && !c_is_pure_expr(d.init)) continue;

          bool ok = true;
          AVec<WriteHit> writes{};
          for (uint32_t li = 0u; li < all_live.len; ++li) {
            uint32_t bi = all_live[li];
            if (bi == static_cast<uint32_t>(d_bi) || body[bi].removed()) continue;
            uint32_t c = c_count_ident(body[bi].code, d.name);
            if (c == 0u) continue;
            AssignPair ap = c_parse_assign(body[bi].code);
            if (ap.valid && ap.lhs.eq(d.name) && c == 1u) {
              if (!writes.push(a, WriteHit{li, ap})) { ctx.oom = true; return; }
              continue;
            }
            ok = false;
            break;
          }
          if (!ok) continue;
          for (uint32_t wi = 0u; wi < writes.len; ++wi) {
            if (writes[wi].live_pos > 0u && is_braceless_head(body[all_live[writes[wi].live_pos - 1u]].code)) {
              ok = false;
              break;
            }
            if (!c_is_pure_expr(writes[wi].ap.rhs) && c_bare_call(writes[wi].ap.rhs).n == 0u) {
              ok = false;
              break;
            }
          }
          if (!ok) continue;
          for (uint32_t wi = 0u; wi < writes.len; ++wi) {
            StyleRec& wr = body[all_live[writes[wi].live_pos]];
            if (c_is_pure_expr(writes[wi].ap.rhs)) {
              wr.set_removed(true);
            } else {
              Str nc = str_concat2(a, c_bare_call(writes[wi].ap.rhs), str_c(";"));
              if (ctx.check_oom()) return;
              wr.code = nc;
            }
          }
          body[static_cast<uint32_t>(d_bi)].set_removed(true);
          d.removed = true;
          touched = true;
        }
      }

      if (!touched || ctx.check_oom()) break;
    }

    // ------------------------------------------------------------------------
    // Single-pass final cast polish (L4917-5041)
    // ------------------------------------------------------------------------
    if (!ctx.check_oom()) {
      bool has_ptr_or_arr = post_array_types.items.len > 0u;
      if (!has_ptr_or_arr) {
        for (uint32_t i = 0u; i < post_types.items.len; ++i) {
          if (post_types.items[i].val.find_char('*') >= 0) { has_ptr_or_arr = true; break; }
        }
      }
      for (uint32_t i = 0u; i < body.len; ++i) {
        StyleRec& r = body[i];
        if (r.blank() || r.removed() || r.is_decl()) continue;
        Str next = r.code;
        if (next.find_c("*(") >= 0) {
          if (has_ptr_or_arr) next = apply_w7_same_type_deref(a, next, post_types, post_array_types);
          if (next.find_c("__int8 *)") >= 0 || next.find_c("_BYTE *)") >= 0) {
            next = apply_w7_byte_ptr_deref(a, next, post_types, post_array_types);
          }
          if (has_ptr_or_arr && next.find_c("*((") >= 0) {
            next = apply_w7_deref_cast_add(a, next, post_types, post_array_types);
          }
        }
        if (next.find_c("(unsigned __int64)") >= 0 ||
            next.find_c("(uintptr_t)") >= 0 ||
            next.find_c("(intptr_t)") >= 0) {
          next = apply_w7_chained_ptr_u64(a, next, post_types);
          if (next.find_c("(unsigned __int64)(") >= 0) {
            next = apply_w7_u64_cmp_binop(a, next, post_types);
          }
        }
        if (next.find_c("(unsigned __int8)") >= 0) {
          next = apply_w7_u8_mask(a, next);
        }
        if (next.find_c("(void *)") >= 0 || next.find_c("(pthread_") >= 0) {
          next = strip_call_void_ptr_casts(a, next, post_types, post_array_types, post_const_vars);
        }
        if (ctx.check_oom()) return;
        if (!next.eq(r.code)) r.code = next;
      }
    }

    // Self-contained post-tidy zero-read pure local store cleanup
    if (!ctx.check_oom()) {
      eliminate_post_tidy_dead_stores(ctx, active_sig, body, post_decls);
    }
    // L5042: dropDefinitelyAssignedInits(live(), postDecls, { skipEarlyExit: true })
    if (!ctx.check_oom()) {
      drop_definitely_assigned_inits(ctx, body, post_decls, true);
    }
  }

  // C11-safe `(T *)(uintptr_t)expr` reduction & immediate single-use forward sub (both modes)
  if (!ctx.check_oom()) {
    run_reexec_safe_polish(ctx, all_input_recs, sig_rec, sig, body, renamed_float_names);
  }

  // --------------------------------------------------------------------------
  // `while (1)` loop polishing (L5045-5105)
  // --------------------------------------------------------------------------
  if (ctx.check_oom()) return;
  {
    (void)renamed_float_names;
    StrSet floats{};
    SigInfo cur_sig = parse_signature(a, sig_rec.code);
    const SigInfo& sf = cur_sig.valid ? cur_sig : sig;
    for (uint32_t i = 0u; i < sf.params.items.len; ++i) {
      if (is_float_type(sf.params.items[i].val)) {
        if (!floats.add(a, sf.params.items[i].key)) { ctx.oom = true; return; }
      }
    }
    for (uint32_t i = 0u; i < body.len; ++i) {
      if (body[i].removed() || body[i].blank()) continue;
      Str c = body[i].code;
      uint32_t p = 0u;
      if (c.starts_with_c("float") && c.n > 6u && is_ws(c.p[5])) p = 5u;
      else if (c.starts_with_c("double") && c.n > 7u && is_ws(c.p[6])) p = 6u;
      if (p > 0u) {
        while (p < c.n && is_ws(c.p[p])) ++p;
        if (p < c.n && is_ident_start(c.p[p])) {
          uint32_t ns = p;
          while (p < c.n && is_word(c.p[p])) ++p;
          if (!floats.add(a, c.slice(ns, p))) { ctx.oom = true; return; }
        }
      }
    }

    auto neg_cond = [&](Str cond) -> Str {
      bool has_flt = false;
      for (uint32_t fi = 0u; fi < floats.items.len; ++fi) {
        if (cond.has_word(floats.items[fi])) { has_flt = true; break; }
      }
      Str wrapped = str_concat3(a, str_c("!("), cond, str_c(")"));
      return c_simplify_negations(a, wrapped, has_flt);
    };

    auto build_live = [&](AVec<uint32_t>& out_rs) -> bool {
      out_rs.len = 0u;
      for (uint32_t i = 0u; i < body.len; ++i) {
        if (!body[i].removed() && !body[i].blank()) {
          if (!out_rs.push(a, i)) { ctx.oom = true; return false; }
        }
      }
      return true;
    };

    AVec<uint32_t> rs{};
    if (!build_live(rs)) return;

    for (uint32_t i = 0u; i < rs.len; ++i) {
      StyleRec& h = body[rs[i]];
      if (!h.code.eq_c("while (1) {")) continue;
      int32_t ind = h.indent;
      int32_t close = -1;
      for (uint32_t k = i + 1u; k < rs.len; ++k) {
        if (body[rs[k]].indent < ind) break;
        if (body[rs[k]].indent == ind) { close = static_cast<int32_t>(k); break; }
      }
      if (close < 0 || !body[rs[static_cast<uint32_t>(close)]].code.eq_c("}")) continue;

      auto match_if_break = [&](uint32_t k, Str& out_c) -> bool {
        if (k + 2u >= rs.len) return false;
        const StyleRec& r0 = body[rs[k]];
        const StyleRec& r1 = body[rs[k + 1u]];
        const StyleRec& r2 = body[rs[k + 2u]];
        if (r0.indent != ind + 1 || r1.indent != ind + 2 || r2.indent != ind + 1) return false;
        if (!r1.code.eq_c("break;") || !r2.code.eq_c("}")) return false;
        Str kw{nullptr, 0u};
        return is_if_or_switch_open(r0.code, kw, out_c) && kw.eq_c("if");
      };

      Str top_cond{nullptr, 0u};
      if (match_if_break(i + 1u, top_cond)) {
        Str nc = neg_cond(top_cond);
        if (ctx.check_oom()) return;
        Str hc = str_concat3(a, str_c("while ("), nc, str_c(") {"));
        if (ctx.check_oom()) return;
        h.code = hc;
        h.lit_start = body[rs[i + 1u]].lit_start;
        h.lit_count = body[rs[i + 1u]].lit_count;
        for (uint32_t k = i + 1u; k <= i + 3u && k < rs.len; ++k) body[rs[k]].set_removed(true);
        if (!build_live(rs)) return;
        continue;
      }

      if (close >= 4 && static_cast<uint32_t>(close - 3) > i) {
        uint32_t tail_k = static_cast<uint32_t>(close - 3);
        Str tail_cond{nullptr, 0u};
        if (match_if_break(tail_k, tail_cond)) {
          uint32_t b_start = i + 1u;
          uint32_t b_end = tail_k;
          if (b_end > b_start) {
            bool loop_level_continue = false;
            for (uint32_t k = b_start; k < b_end; ++k) {
              if (!body[rs[k]].code.eq_c("continue;")) continue;
              bool in_inner_loop = false;
              for (int32_t y = static_cast<int32_t>(k) - 1; y >= static_cast<int32_t>(b_start); --y) {
                const StyleRec& ry = body[rs[static_cast<uint32_t>(y)]];
                if (ry.indent < body[rs[k]].indent && ry.code.n > 0u && ry.code.p[ry.code.n - 1u] == '{' &&
                    (starts_with_kw(ry.code, "while") || starts_with_kw(ry.code, "for") || starts_with_kw(ry.code, "do"))) {
                  int32_t end_y = -1;
                  for (uint32_t q = static_cast<uint32_t>(y) + 1u; q < b_end; ++q) {
                    if (body[rs[q]].indent == ry.indent) { end_y = static_cast<int32_t>(q); break; }
                  }
                  if (end_y < 0 || static_cast<uint32_t>(end_y) > k) { in_inner_loop = true; break; }
                }
              }
              if (!in_inner_loop) { loop_level_continue = true; break; }
            }
            if (!loop_level_continue) {
              Str nc = neg_cond(tail_cond);
              if (ctx.check_oom()) return;
              Str cc = str_concat3(a, str_c("} while ("), nc, str_c(");"));
              if (ctx.check_oom()) return;
              h.code = str_c("do {");
              StyleRec& cl_rec = body[rs[static_cast<uint32_t>(close)]];
              cl_rec.code = cc;
              cl_rec.lit_start = body[rs[tail_k]].lit_start;
              cl_rec.lit_count = body[rs[tail_k]].lit_count;
              for (uint32_t k = tail_k; k < static_cast<uint32_t>(close); ++k) body[rs[k]].set_removed(true);
              if (!build_live(rs)) return;
            }
          }
        }
      }
    }
  }
}


namespace {

static uint32_t sizeof_store_type_str(Str t) {
  Str s = t.trim();
  if (s.eq_c("uint128") || s.eq_c("unsigned __int128") || s.eq_c("__int128") || s.eq_c("_OWORD")) return 16u;
  if (s.eq_c("uint64") || s.eq_c("uint64_t") || s.eq_c("int64_t") || s.eq_c("unsigned __int64") ||
      s.eq_c("__int64") || s.eq_c("_QWORD")) return 8u;
  if (s.eq_c("uint32") || s.eq_c("uint32_t") || s.eq_c("int32_t") || s.eq_c("int") ||
      s.eq_c("unsigned int") || s.eq_c("unsigned __int32") || s.eq_c("__int32") || s.eq_c("_DWORD")) return 4u;
  if (s.eq_c("uint16_t") || s.eq_c("int16_t") || s.eq_c("unsigned __int16") ||
      s.eq_c("__int16") || s.eq_c("_WORD") || s.eq_c("short") || s.eq_c("unsigned short")) return 2u;
  if (s.eq_c("uint8_t") || s.eq_c("int8_t") || s.eq_c("unsigned char") || s.eq_c("char") ||
      s.eq_c("unsigned __int8") || s.eq_c("__int8") || s.eq_c("_BYTE")) return 1u;
  return 0u;
}

static bool parse_u64_lit_strict(Str s, uint64_t& out) {
  Str t = s.trim();
  if (t.n == 0u) return false;
  while (t.n > 0u) {
    char c = t.p[t.n - 1u];
    if (c == 'u' || c == 'U' || c == 'l' || c == 'L') { --t.n; continue; }
    break;
  }
  if (t.n == 0u) return false;
  uint64_t val = 0ULL;
  if (t.n > 2u && t.p[0] == '0' && (t.p[1] == 'x' || t.p[1] == 'X')) {
    for (uint32_t i = 2u; i < t.n; ++i) {
      char c = t.p[i];
      uint64_t d = 0ULL;
      if (c >= '0' && c <= '9') d = static_cast<uint64_t>(c - '0');
      else if (c >= 'a' && c <= 'f') d = static_cast<uint64_t>(10 + c - 'a');
      else if (c >= 'A' && c <= 'F') d = static_cast<uint64_t>(10 + c - 'A');
      else return false;
      if (val > (0xFFFFFFFFFFFFFFFFULL >> 4)) return false;
      val = (val << 4) | d;
    }
    out = val;
    return true;
  }
  if (!is_digit(t.p[0])) return false;
  for (uint32_t i = 0u; i < t.n; ++i) {
    if (!is_digit(t.p[i])) return false;
    uint64_t d = static_cast<uint64_t>(t.p[i] - '0');
    if (val > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) return false;
    val = val * 10ULL + d;
  }
  out = val;
  return true;
}

static bool parse_i64_offset_lit(Str s, int64_t& out) {
  Str t = s.trim();
  bool neg = false;
  if (t.n > 0u && t.p[0] == '-') { neg = true; t = t.slice(1u, t.n).trim(); }
  uint64_t uv = 0ULL;
  if (!parse_u64_lit_strict(t, uv)) return false;
  if (uv > 0x7FFFFFFFFFFFFFFFULL) return false;
  out = neg ? -static_cast<int64_t>(uv) : static_cast<int64_t>(uv);
  return true;
}

static bool is_u128_cast_prefix(Str& s) {
  Str t = s.trim();
  if (t.n < 4u || t.p[0] != '(') return false;
  int32_t cl = match_paren(t, 0u);
  if (cl < 0) return false;
  Str ty = t.slice(1u, static_cast<uint32_t>(cl)).trim();
  if (ty.eq_c("uint128") || ty.eq_c("unsigned __int128") || ty.eq_c("__int128") ||
      ty.eq_c("uint64") || ty.eq_c("uint64_t") || ty.eq_c("unsigned __int64") ||
      ty.eq_c("uint32_t") || ty.eq_c("uint32") || ty.eq_c("unsigned int") ||
      ty.eq_c("uint16_t") || ty.eq_c("uint8_t") || ty.eq_c("int")) {
    s = t.slice(static_cast<uint32_t>(cl + 1), t.n).trim();
    return true;
  }
  return false;
}

static bool eval_uniform_byte_rhs(Str rhs, uint32_t width_bytes, const StrMap& const_vars, uint8_t& out_byte) {
  Str s = rhs.trim();
  while (s.n >= 2u && s.p[0] == '(' && match_paren(s, 0u) == static_cast<int32_t>(s.n - 1u)) {
    s = s.slice(1u, s.n - 1u).trim();
  }
  if (is_ident_exact(s)) {
    Str mapped = const_vars.get(s);
    if (mapped.n == 0u) return false;
    s = mapped.trim();
    while (s.n >= 2u && s.p[0] == '(' && match_paren(s, 0u) == static_cast<int32_t>(s.n - 1u)) {
      s = s.slice(1u, s.n - 1u).trim();
    }
  }
  if (width_bytes == 16u) {
    // Check `((uint128)HI << 64) | LO`
    int32_t bar = s.find_char('|');
    if (bar > 0) {
      Str lhs = s.slice(0u, static_cast<uint32_t>(bar)).trim();
      Str rlo = s.slice(static_cast<uint32_t>(bar + 1), s.n).trim();
      while (lhs.n >= 2u && lhs.p[0] == '(' && match_paren(lhs, 0u) == static_cast<int32_t>(lhs.n - 1u)) {
        lhs = lhs.slice(1u, lhs.n - 1u).trim();
      }
      int32_t sh = lhs.find_c("<<");
      if (sh <= 0) return false;
      Str hi_part = lhs.slice(0u, static_cast<uint32_t>(sh)).trim();
      Str sh_amt = lhs.slice(static_cast<uint32_t>(sh + 2), lhs.n).trim();
      uint64_t shv = 0ULL;
      if (!parse_u64_lit_strict(sh_amt, shv) || shv != 64ULL) return false;
      is_u128_cast_prefix(hi_part);
      uint64_t hi = 0ULL, lo = 0ULL;
      if (!parse_u64_lit_strict(hi_part, hi) || !parse_u64_lit_strict(rlo, lo)) return false;
      if (hi != lo) return false;
      uint8_t b = static_cast<uint8_t>(lo & 0xFFULL);
      if (lo != 0x0101010101010101ULL * static_cast<uint64_t>(b)) return false;
      out_byte = b;
      return true;
    }
    while (is_u128_cast_prefix(s)) {}
    uint64_t v = 0ULL;
    if (!parse_u64_lit_strict(s, v)) return false;
    if (v == 0ULL) { out_byte = 0u; return true; }
    // Non-zero scalar assigned to 128-bit zero-extends upper 64 bits -> not uniform byte!
    return false;
  }

  while (is_u128_cast_prefix(s)) {}
  uint64_t v = 0ULL;
  if (!parse_u64_lit_strict(s, v)) return false;
  uint8_t b = static_cast<uint8_t>(v & 0xFFULL);
  if (width_bytes == 8u) {
    if (v != 0x0101010101010101ULL * static_cast<uint64_t>(b)) return false;
  } else if (width_bytes == 4u) {
    if ((v & 0xFFFFFFFFULL) != 0x01010101ULL * static_cast<uint64_t>(b) || (v >> 32) != 0ULL) return false;
  } else if (width_bytes == 2u) {
    if ((v & 0xFFFFULL) != 0x0101ULL * static_cast<uint64_t>(b) || (v >> 16) != 0ULL) return false;
  } else if (width_bytes == 1u) {
    if (v > 0xFFULL) return false;
  } else {
    return false;
  }
  out_byte = b;
  return true;
}

static bool split_base_and_offset(Str expr, Str& out_base, int64_t& out_off,
                                  bool* out_had_byte_cast = nullptr) {
  if (out_had_byte_cast) *out_had_byte_cast = false;
  Str t = expr.trim();
  while (t.n >= 2u && t.p[0] == '(' && match_paren(t, 0u) == static_cast<int32_t>(t.n - 1u)) {
    t = t.slice(1u, t.n - 1u).trim();
  }
  if (t.n == 0u) return false;
  // Find top-level '+' or '-'
  int32_t depth = 0;
  int32_t split_at = -1;
  char split_op = '+';
  for (uint32_t i = 0u; i < t.n; ++i) {
    char c = t.p[i];
    if (c == '(' || c == '[') ++depth;
    else if ((c == ')' || c == ']') && depth > 0) --depth;
    else if (depth == 0 && i > 0u && (c == '+' || c == '-')) {
      split_at = static_cast<int32_t>(i);
      split_op = c;
    }
  }
  if (split_at < 0) {
    if (t.find_char('(') >= 0 || t.find_char('*') >= 0) return false;
    out_base = t;
    out_off = 0;
    return true;
  }
  Str base = t.slice(0u, static_cast<uint32_t>(split_at)).trim();
  Str off_s = t.slice(static_cast<uint32_t>(split_at + 1), t.n).trim();
  bool had_byte_cast = false;
  for (uint32_t g = 0u; g < 3u; ++g) {
    base = strip_all_outer_parens(base);
    if (base.n < 4u || base.p[0] != '(') break;
    int32_t cl = match_paren(base, 0u);
    if (cl <= 1) break;
    Str ct = base.slice(1u, static_cast<uint32_t>(cl)).trim();
    bool is_byte_cast = ct.eq_c("uintptr_t") || ct.eq_c("intptr_t") || ct.eq_c("uint64") || ct.eq_c("uint64_t") ||
                        ct.eq_c("unsigned __int64") || ct.eq_c("char *") || ct.eq_c("const char *") ||
                        ct.eq_c("unsigned char *") || ct.eq_c("const unsigned char *") ||
                        ct.eq_c("uint8_t *") || ct.eq_c("const uint8_t *") || ct.eq_c("uint8 *") ||
                        ct.eq_c("_BYTE *") || ct.eq_c("void *") || ct.eq_c("const void *");
    if (!is_byte_cast) break;
    had_byte_cast = true;
    base = strip_all_outer_parens(base.slice(static_cast<uint32_t>(cl + 1), base.n).trim());
  }
  if (base.find_char('(') >= 0 || base.find_char('*') >= 0) return false;
  int64_t off = 0;
  if (!parse_i64_offset_lit(off_s, off)) return false;
  out_base = base;
  out_off = (split_op == '-') ? -off : off;
  if (out_had_byte_cast) *out_had_byte_cast = had_byte_cast;
  return true;
}

struct ConstMemStore {
  uint32_t body_idx;
  Str base;
  int64_t byte_off;
  uint32_t width_bytes;
  uint8_t byte_val;
  bool is_array_elem;
};

static bool split_top_level_eq_semi(Str s, Str& out_lhs, Str& out_rhs) {
  if (s.n < 5u || s.p[s.n - 1u] != ';') return false;
  int32_t depth = 0;
  for (uint32_t i = 0u; i + 1u < s.n; ++i) {
    char c = s.p[i];
    if (c == '(' || c == '[') ++depth;
    else if ((c == ')' || c == ']') && depth > 0) --depth;
    else if (depth == 0 && c == '=') {
      if (i + 1u < s.n && s.p[i + 1u] == '=') { ++i; continue; }
      if (i > 0u) {
        char prev = s.p[i - 1u];
        if (prev == '!' || prev == '<' || prev == '>' || prev == '+' || prev == '-' ||
            prev == '*' || prev == '/' || prev == '%' || prev == '&' || prev == '|' || prev == '^') {
          return false;
        }
      }
      out_lhs = s.slice(0u, i).trim();
      out_rhs = s.slice(i + 1u, s.n - 1u).trim();
      return out_lhs.n > 0u && out_rhs.n > 0u;
    }
  }
  return false;
}

static bool parse_const_mem_store(
    Str code,
    uint32_t body_idx,
    const StrMap& array_elem_sizes,
    const StrMap& const_vars,
    ConstMemStore& out) {
  Str s = code.trim();
  Str lhs{}, rhs{};
  if (!split_top_level_eq_semi(s, lhs, rhs)) return false;

  // Case 1: ARR[IDX] = RHS;
  if (lhs.n >= 4u && lhs.p[lhs.n - 1u] == ']') {
    int32_t lb = lhs.find_char('[');
    if (lb > 0) {
      Str arr = lhs.slice(0u, static_cast<uint32_t>(lb)).trim();
      Str idx_s = lhs.slice(static_cast<uint32_t>(lb + 1), lhs.n - 1u).trim();
      Str es_str = array_elem_sizes.get(arr);
      if (is_ident_exact(arr) && es_str.n > 0u) {
        uint64_t elem_sz = 0ULL;
        int64_t idx = 0;
        if (parse_u64_lit_strict(es_str, elem_sz) && elem_sz > 0ULL && parse_i64_offset_lit(idx_s, idx) && idx >= 0) {
          uint8_t bv = 0u;
          if (eval_uniform_byte_rhs(rhs, static_cast<uint32_t>(elem_sz), const_vars, bv)) {
            out = ConstMemStore{body_idx, arr, idx * static_cast<int64_t>(elem_sz),
                                static_cast<uint32_t>(elem_sz), bv, true};
            return true;
          }
        }
      }
    }
    return false;
  }

  // Case 2: *(TYPE *)(...) or *((TYPE *)BASE + IDX) or *(TYPE *)BASE
  if (lhs.n < 5u || lhs.p[0] != '*') return false;
  Str rest = lhs.slice(1u, lhs.n).trim();

  // Check *((TYPE *)BASE + IDX)
  if (rest.p[0] == '(' && match_paren(rest, 0u) == static_cast<int32_t>(rest.n - 1u)) {
    Str inner = rest.slice(1u, rest.n - 1u).trim();
    if (inner.n > 3u && inner.p[0] == '(') {
      int32_t pcl = match_paren(inner, 0u);
      if (pcl > 2) {
        Str pt = inner.slice(1u, static_cast<uint32_t>(pcl)).trim();
        if (pt.n >= 2u && pt.p[pt.n - 1u] == '*') {
          Str base_ty = pt.slice(0u, pt.n - 1u).trim();
          uint32_t w = sizeof_store_type_str(base_ty);
          if (w > 0u) {
            Str tail = inner.slice(static_cast<uint32_t>(pcl + 1), inner.n).trim();
            Str base{};
            int64_t idx = 0;
            if (split_base_and_offset(tail, base, idx)) {
              uint8_t bv = 0u;
              if (eval_uniform_byte_rhs(rhs, w, const_vars, bv)) {
                out = ConstMemStore{body_idx, base, idx * static_cast<int64_t>(w), w, bv, false};
                return true;
              }
            }
          }
        }
      }
    }
    return false;
  }

  // Check *(TYPE *)ADDR_EXPR
  if (rest.p[0] != '(') return false;
  int32_t tcl = match_paren(rest, 0u);
  if (tcl <= 2) return false;
  Str pt = rest.slice(1u, static_cast<uint32_t>(tcl)).trim();
  if (pt.n < 2u || pt.p[pt.n - 1u] != '*') return false;
  Str base_ty = pt.slice(0u, pt.n - 1u).trim();
  uint32_t w = sizeof_store_type_str(base_ty);
  if (w == 0u) return false;

  Str addr_expr = rest.slice(static_cast<uint32_t>(tcl + 1), rest.n).trim();
  Str base{};
  int64_t off = 0;
  if (!split_base_and_offset(addr_expr, base, off)) return false;
  uint8_t bv = 0u;
  if (!eval_uniform_byte_rhs(rhs, w, const_vars, bv)) return false;
  out = ConstMemStore{body_idx, base, off, w, bv, false};
  return true;
}

static bool is_integer_type_str(Str ty) {
  Str s = ty.trim();
  return s.eq_c("uint64") || s.eq_c("uint64_t") || s.eq_c("int64_t") ||
         s.eq_c("unsigned __int64") || s.eq_c("__int64") || s.eq_c("uintptr_t") ||
         s.eq_c("intptr_t") || s.eq_c("size_t") || s.eq_c("uint32_t") ||
         s.eq_c("uint32") || s.eq_c("int") || s.eq_c("unsigned int");
}

static bool is_bb_boundary_rec(const StyleRec& r) {
  if (r.is_decl()) return true;
  Str c = r.code.trim();
  if (c.n == 0u) return false;
  if (c.p[c.n - 1u] == '{' || c.p[c.n - 1u] == '}' || c.p[c.n - 1u] == ':') return true;
  if (starts_with_kw(c, "if") || starts_with_kw(c, "else") || starts_with_kw(c, "for") ||
      starts_with_kw(c, "while") || starts_with_kw(c, "do") || starts_with_kw(c, "switch") ||
      starts_with_kw(c, "case") || starts_with_kw(c, "default") || starts_with_kw(c, "return") ||
      starts_with_kw(c, "goto") || starts_with_kw(c, "break") || starts_with_kw(c, "continue")) {
    return true;
  }
  return false;
}

static void push_i64_str(VolatileArena& a, StrBuf& sb, int64_t v) {
  if (v < 0) {
    sb.push_ch(a, '-');
    uint64_t uv = static_cast<uint64_t>(-v);
    char tmp[24];
    uint32_t k = 0u;
    do { tmp[k++] = static_cast<char>('0' + (uv % 10ULL)); uv /= 10ULL; } while (uv > 0ULL);
    while (k > 0u) sb.push_ch(a, tmp[--k]);
  } else {
    uint64_t uv = static_cast<uint64_t>(v);
    char tmp[24];
    uint32_t k = 0u;
    do { tmp[k++] = static_cast<char>('0' + (uv % 10ULL)); uv /= 10ULL; } while (uv > 0ULL);
    while (k > 0u) sb.push_ch(a, tmp[--k]);
  }
}

struct ArrayDeclInfo {
  uint32_t body_idx;
  Str name;
  Str elem_type;
  uint64_t elem_size;
  uint64_t count;
};

}  // namespace

void coalesce_const_mem_stores(
    StyleCtx& ctx,
    const SigInfo& sig,
    AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrMap var_types{};
  StrMap array_elem_sizes{};
  AVec<ArrayDeclInfo> arrays{};

  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    var_types.set(a, sig.params.items[i].key, sig.params.items[i].val);
  }

  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    Str c = r.code.trim();
    // Check array declaration: `T arr[N];`
    int32_t lb = c.find_char('[');
    int32_t rb = (lb > 0) ? c.find_char(']', static_cast<uint32_t>(lb)) : -1;
    bool arr_tail_ok = false;
    if (lb > 0 && rb > lb && c.ends_with_c(";")) {
      Str after_rb = c.slice(static_cast<uint32_t>(rb + 1), c.n - 1u).trim();
      arr_tail_ok = after_rb.n == 0u ||
                    (after_rb.n >= 3u && after_rb.p[0] == '=' &&
                     after_rb.slice(1u, after_rb.n).trim().starts_with_c("{") &&
                     after_rb.slice(1u, after_rb.n).trim().ends_with_c("}"));
    }
    if (arr_tail_ok) {
      Str head = c.slice(0u, static_cast<uint32_t>(lb)).trim();
      Str cnt_s = c.slice(static_cast<uint32_t>(lb + 1), static_cast<uint32_t>(rb)).trim();
      uint64_t cnt = 0ULL;
      if (parse_u64_lit_strict(cnt_s, cnt) && cnt > 0ULL) {
        int32_t sp = -1;
        for (int32_t k = static_cast<int32_t>(head.n) - 1; k >= 0; --k) {
          if (is_ws(head.p[k])) { sp = k; break; }
        }
        if (sp > 0) {
          Str ety = head.slice(0u, static_cast<uint32_t>(sp)).trim();
          Str aname = head.slice(static_cast<uint32_t>(sp + 1), head.n).trim();
          uint32_t esz = sizeof_store_type_str(ety);
          if (esz > 0u && is_ident_exact(aname)) {
            StrBuf es_buf{};
            push_i64_str(a, es_buf, static_cast<int64_t>(esz));
            array_elem_sizes.set(a, aname, es_buf.view());
            arrays.push(a, ArrayDeclInfo{i, aname, ety, esz, cnt});
          }
        }
      }
    }
    ParsedDecl d = parse_decl(c);
    if (d.valid) {
      var_types.set(a, d.name, d.type);
    }
  }
  if (ctx.check_oom()) return;

  AVec<ConstMemStore> run{};
  StrMap const_vars{};
  int32_t run_indent = -1;

  auto flush_run = [&]() {
    if (run.len < 2u) {
      run.len = 0u;
      return;
    }
    // Check at least 1 16-byte store
    uint32_t u128_cnt = 0u;
    for (uint32_t k = 0u; k < run.len; ++k) {
      if (run[k].width_bytes == 16u) ++u128_cnt;
    }
    if (u128_cnt == 0u) {
      run.len = 0u;
      return;
    }
    // Insertion sort by byte_off
    for (uint32_t i = 1u; i < run.len; ++i) {
      ConstMemStore key = run[i];
      uint32_t j = i;
      while (j > 0u && run[j - 1u].byte_off > key.byte_off) {
        run[j] = run[j - 1u];
        --j;
      }
      run[j] = key;
    }
    int64_t min_off = run[0].byte_off;
    int64_t cur_end = min_off;
    bool contiguous = true;
    for (uint32_t k = 0u; k < run.len; ++k) {
      if (run[k].byte_off != cur_end) { contiguous = false; break; }
      cur_end += static_cast<int64_t>(run[k].width_bytes);
    }
    int64_t total_bytes = cur_end - min_off;
    if (!contiguous || !(total_bytes >= 24 || u128_cnt >= 2u)) {
      run.len = 0u;
      return;
    }

    Str base = run[0].base;
    uint8_t bval = run[0].byte_val;
    uint32_t first_idx = run[0].body_idx;
    for (uint32_t k = 1u; k < run.len; ++k) {
      if (run[k].body_idx < first_idx) first_idx = run[k].body_idx;
    }

    // Check if zeroing an entire unreferenced local array at function start
    bool folded_array_init = false;
    if (bval == 0u && min_off == 0) {
      for (uint32_t ai = 0u; ai < arrays.len; ++ai) {
        const ArrayDeclInfo& ad = arrays[ai];
        if (!ad.name.eq(base)) continue;
        if (static_cast<int64_t>(ad.elem_size * ad.count) != total_bytes) break;
        if (body[ad.body_idx].code.find_char('=') >= 0) break;
        if (body[first_idx].indent != body[ad.body_idx].indent) break;
        bool ref_before = false;
        bool ctrl_before = false;
        for (uint32_t bi = ad.body_idx + 1u; bi < first_idx; ++bi) {
          if (body[bi].removed() || body[bi].blank()) continue;
          Str bc = body[bi].code.trim();
          if (bc.find_char('{') >= 0 || bc.find_char('}') >= 0 ||
              (bc.n > 0u && bc.p[bc.n - 1u] == ':') ||
              starts_with_kw(bc, "while") || starts_with_kw(bc, "for") ||
              starts_with_kw(bc, "do") || starts_with_kw(bc, "if") ||
              starts_with_kw(bc, "else") || starts_with_kw(bc, "switch")) {
            ctrl_before = true;
            break;
          }
          if (c_count_ident(body[bi].code, ad.name) > 0u) { ref_before = true; break; }
        }
        if (!ref_before && !ctrl_before && !body[ad.body_idx].removed()) {
          StrBuf db{};
          db.push_str(a, ad.elem_type);
          db.push_ch(a, ' ');
          db.push_str(a, ad.name);
          db.push_ch(a, '[');
          push_i64_str(a, db, static_cast<int64_t>(ad.count));
          db.push_c(a, "] = {0};");
          if (!a.oom) {
            body[ad.body_idx].code = db.view();
            for (uint32_t k = 0u; k < run.len; ++k) {
              body[run[k].body_idx].set_removed(true);
            }
            folded_array_init = true;
          }
        }
        break;
      }
    }

    if (!folded_array_init) {
      Str btype = var_types.get(base);
      bool base_is_int = base.eq_c("stack_ptr") || is_integer_type_str(btype);
      bool base_is_64 = base.eq_c("stack_ptr") || is_64bit_int_type_post(btype);
      StrBuf sb{};
      sb.push_c(a, "memset(");
      if (base_is_int) {
        sb.push_c(a, base_is_64 ? "(void *)" : "(void *)(uintptr_t)");
        if (min_off == 0) {
          if (is_ident_exact(base)) {
            sb.push_str(a, base);
          } else {
            sb.push_ch(a, '(');
            sb.push_str(a, base);
            sb.push_ch(a, ')');
          }
        } else if (min_off > 0) {
          sb.push_ch(a, '(');
          sb.push_str(a, base);
          sb.push_c(a, " + ");
          push_i64_str(a, sb, min_off);
          sb.push_ch(a, ')');
        } else {
          sb.push_ch(a, '(');
          sb.push_str(a, base);
          sb.push_c(a, " - ");
          push_i64_str(a, sb, -min_off);
          sb.push_ch(a, ')');
        }
      } else {
        if (min_off == 0) {
          sb.push_str(a, base);
        } else if (min_off > 0) {
          sb.push_c(a, "(uint8_t *)");
          sb.push_str(a, base);
          sb.push_c(a, " + ");
          push_i64_str(a, sb, min_off);
        } else {
          sb.push_c(a, "(uint8_t *)");
          sb.push_str(a, base);
          sb.push_c(a, " - ");
          push_i64_str(a, sb, -min_off);
        }
      }
      sb.push_c(a, ", ");
      if (bval == 0u) {
        sb.push_ch(a, '0');
      } else {
        const char* hx = "0123456789ABCDEF";
        sb.push_c(a, "0x");
        sb.push_ch(a, hx[(bval >> 4) & 0xFu]);
        sb.push_ch(a, hx[bval & 0xFu]);
      }
      sb.push_c(a, ", ");
      push_i64_str(a, sb, total_bytes);
      sb.push_c(a, ");");
      if (!a.oom) {
        body[first_idx].code = sb.view();
        for (uint32_t k = 0u; k < run.len; ++k) {
          if (run[k].body_idx != first_idx) body[run[k].body_idx].set_removed(true);
        }
      }
    }
    run.len = 0u;
  };

  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    if (is_bb_boundary_rec(r) || r.indent != run_indent) {
      flush_run();
      const_vars = StrMap{};
      run_indent = r.indent;
      if (is_bb_boundary_rec(r)) continue;
    }

    ConstMemStore cms{};
    if (parse_const_mem_store(r.code, i, array_elem_sizes, const_vars, cms)) {
      if (run.len > 0u && (!run[0].base.eq(cms.base) || run[0].byte_val != cms.byte_val)) {
        flush_run();
      }
      run.push(a, cms);
      continue;
    }

    // Not a matching const mem store: flush active run first
    flush_run();

    // Track straight-line constant local assignment `tN = const;`
    AssignPair ap = c_parse_assign(r.code);
    if (ap.valid && is_ident_exact(ap.lhs)) {
      uint8_t dummy = 0u;
      if (eval_uniform_byte_rhs(ap.rhs, 16u, const_vars, dummy) ||
          eval_uniform_byte_rhs(ap.rhs, 8u, const_vars, dummy)) {
        const_vars.set(a, ap.lhs, ap.rhs);
      } else {
        const_vars.set(a, ap.lhs, Str{nullptr, 0u});
      }
    }
  }
  flush_run();

  // Contiguous struct-copy coalescing: >= 2 consecutive load-store copies (>= 16B total)
  // between provably disjoint bases -> single `memcpy(...)`.
  if (ctx.check_oom() || ctx.over_budget(body.len)) return;

  struct MemRef {
    Str base;
    int64_t byte_off;
    uint32_t width_bytes;
  };
  struct ContigCopy {
    uint32_t body_idx;
    Str dst_base;
    int64_t dst_off;
    Str src_base;
    int64_t src_off;
    uint32_t width_bytes;
  };

  auto lookup_elem_size = [&](Str name) -> uint32_t {
    Str es_str = array_elem_sizes.get(name);
    uint64_t elem_sz = 0ULL;
    if (es_str.n > 0u && parse_u64_lit_strict(es_str, elem_sz) && elem_sz > 0ULL) {
      return static_cast<uint32_t>(elem_sz);
    }
    Str vt = var_types.get(name).trim();
    if (vt.n >= 2u && vt.p[vt.n - 1u] == '*') {
      Str base_ty = strip_leading_const(vt.slice(0u, vt.n - 1u).trim());
      return sizeof_store_type_str(base_ty);
    }
    return 0u;
  };

  auto parse_mem_ref = [&](Str expr, MemRef& out_ref) -> bool {
    Str e = expr.trim();
    // Case 1: ARR[IDX] or PTR[IDX]
    if (e.n >= 4u && e.p[e.n - 1u] == ']') {
      int32_t lb = e.find_char('[');
      if (lb > 0) {
        Str arr = e.slice(0u, static_cast<uint32_t>(lb)).trim();
        Str idx_s = e.slice(static_cast<uint32_t>(lb + 1), e.n - 1u).trim();
        uint32_t elem_sz = is_ident_exact(arr) ? lookup_elem_size(arr) : 0u;
        if (elem_sz > 0u) {
          int64_t idx = 0;
          if (parse_i64_offset_lit(idx_s, idx) && idx >= 0 &&
              static_cast<uint64_t>(idx) <= 0x7FFFFFFFULL / elem_sz) {
            out_ref = MemRef{arr, idx * static_cast<int64_t>(elem_sz), elem_sz};
            return true;
          }
        }
      }
      return false;
    }
    if (e.n < 2u || e.p[0] != '*') return false;
    Str rest = e.slice(1u, e.n).trim();
    // Case 1b: *ARR or *PTR (offset 0)
    if (is_ident_exact(rest)) {
      uint32_t elem_sz = lookup_elem_size(rest);
      if (elem_sz > 0u) {
        out_ref = MemRef{rest, 0, elem_sz};
        return true;
      }
      return false;
    }
    if (e.n < 5u) return false;
    // Case 2: *((TYPE *)BASE + IDX)
    if (rest.p[0] == '(' && match_paren(rest, 0u) == static_cast<int32_t>(rest.n - 1u)) {
      Str inner = rest.slice(1u, rest.n - 1u).trim();
      if (inner.n > 3u && inner.p[0] == '(') {
        int32_t pcl = match_paren(inner, 0u);
        if (pcl > 2) {
          Str pt = inner.slice(1u, static_cast<uint32_t>(pcl)).trim();
          if (pt.n >= 2u && pt.p[pt.n - 1u] == '*') {
            Str base_ty = pt.slice(0u, pt.n - 1u).trim();
            uint32_t w = sizeof_store_type_str(base_ty);
            if (w > 0u) {
              Str tail = inner.slice(static_cast<uint32_t>(pcl + 1), inner.n).trim();
              if (tail.n >= 2u && tail.p[0] == '(' && match_paren(tail, 0u) == static_cast<int32_t>(tail.n - 1u)) {
                return false;
              }
              Str base{};
              int64_t idx = 0;
              bool tail_had_byte_cast = false;
              if (split_base_and_offset(tail, base, idx, &tail_had_byte_cast) && !tail_had_byte_cast) {
                int64_t abs_idx = idx < 0 ? -idx : idx;
                if (static_cast<uint64_t>(abs_idx) <= 0x7FFFFFFFULL / w) {
                  out_ref = MemRef{base, idx * static_cast<int64_t>(w), w};
                  return true;
                }
              }
            }
          }
        }
      }
      return false;
    }
    // Case 3: *(TYPE *)ADDR_EXPR
    if (rest.p[0] != '(') return false;
    int32_t tcl = match_paren(rest, 0u);
    if (tcl <= 2) return false;
    Str pt = rest.slice(1u, static_cast<uint32_t>(tcl)).trim();
    if (pt.n < 2u || pt.p[pt.n - 1u] != '*') return false;
    Str base_ty = pt.slice(0u, pt.n - 1u).trim();
    uint32_t w = sizeof_store_type_str(base_ty);
    if (w == 0u) return false;
    Str addr_expr = rest.slice(static_cast<uint32_t>(tcl + 1), rest.n).trim();
    Str base{};
    int64_t off = 0;
    bool had_byte_cast = false;
    if (!split_base_and_offset(addr_expr, base, off, &had_byte_cast)) return false;
    int64_t byte_off = off;
    if (off != 0 && !had_byte_cast) {
      Str btype = var_types.get(base);
      bool base_is_int = base.eq_c("stack_ptr") || is_integer_type_str(btype);
      if (!base_is_int) {
        if (!is_ident_exact(base)) return false;
        uint32_t esz = lookup_elem_size(base);
        if (esz == 0u) return false;
        int64_t abs_off = off < 0 ? -off : off;
        if (static_cast<uint64_t>(abs_off) > 0x7FFFFFFFULL / esz) return false;
        byte_off = off * static_cast<int64_t>(esz);
      }
    }
    out_ref = MemRef{base, byte_off, w};
    return true;
  };

  StrMap local_decl_set{};
  StrMap param_set{};
  StrMap written_param_set{};
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    param_set.set(a, sig.params.items[i].key, Str{"1", 1u});
  }
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    if (r.is_decl()) {
      ParsedDecl d = parse_decl(r.code.trim());
      if (d.valid) local_decl_set.set(a, d.name, Str{"1", 1u});
      continue;
    }
    Str code = r.code;
    for (uint32_t pi = 0u; pi < sig.params.items.len; ++pi) {
      Str pn = sig.params.items[pi].key;
      if (written_param_set.get(pn).n == 0u && c_writes_anywhere(code, pn)) {
        written_param_set.set(a, pn, Str{"1", 1u});
      }
    }
  }
  if (ctx.check_oom()) return;

  enum class BaseKind : uint8_t { LocalArr, LocalAddr, GlobalAddr, Other };
  auto classify_base = [&](Str base) -> BaseKind {
    if (array_elem_sizes.get(base).n > 0u) return BaseKind::LocalArr;
    if (base.n > 1u && base.p[0] == '&') {
      Str inner = base.slice(1u, base.n).trim();
      if (inner.starts_with_c("global_")) return BaseKind::GlobalAddr;
      if (is_ident_exact(inner) && (array_elem_sizes.get(inner).n > 0u || local_decl_set.get(inner).n > 0u)) {
        return BaseKind::LocalAddr;
      }
    }
    return BaseKind::Other;
  };

  auto base_root_ident = [](Str base) -> Str {
    if (base.n > 1u && base.p[0] == '&') return base.slice(1u, base.n).trim();
    return base;
  };

  auto is_unmodified_param = [&](Str base) -> bool {
    return param_set.get(base).n > 0u && written_param_set.get(base).n == 0u;
  };

  auto emit_memcpy_ptr = [&](StrBuf& sb, Str base, int64_t off, bool is_src) {
    Str btype = var_types.get(base);
    bool base_is_int = base.eq_c("stack_ptr") || is_integer_type_str(btype);
    if (base_is_int) {
      sb.push_c(a, is_src ? "(const void *)(uintptr_t)" : "(void *)(uintptr_t)");
      if (off == 0) {
        if (is_ident_exact(base)) {
          sb.push_str(a, base);
        } else {
          sb.push_ch(a, '(');
          sb.push_str(a, base);
          sb.push_ch(a, ')');
        }
      } else if (off > 0) {
        sb.push_ch(a, '(');
        sb.push_str(a, base);
        sb.push_c(a, " + ");
        push_i64_str(a, sb, off);
        sb.push_ch(a, ')');
      } else {
        sb.push_ch(a, '(');
        sb.push_str(a, base);
        sb.push_c(a, " - ");
        push_i64_str(a, sb, -off);
        sb.push_ch(a, ')');
      }
    } else {
      if (off == 0) {
        sb.push_str(a, base);
      } else if (off > 0) {
        sb.push_c(a, is_src ? "(const uint8_t *)" : "(uint8_t *)");
        sb.push_str(a, base);
        sb.push_c(a, " + ");
        push_i64_str(a, sb, off);
      } else {
        sb.push_c(a, is_src ? "(const uint8_t *)" : "(uint8_t *)");
        sb.push_str(a, base);
        sb.push_c(a, " - ");
        push_i64_str(a, sb, -off);
      }
    }
  };

  AVec<ContigCopy> copy_run{};
  int32_t copy_indent = -1;
  auto flush_copy_run = [&]() {
    if (copy_run.len < 2u) {
      copy_run.len = 0u;
      return;
    }
    uint32_t first_idx = copy_run[0].body_idx;
    for (uint32_t k = 1u; k < copy_run.len; ++k) {
      if (copy_run[k].body_idx < first_idx) first_idx = copy_run[k].body_idx;
    }
    // Insertion sort by dst_off (copy_run.len <= 64)
    for (uint32_t i = 1u; i < copy_run.len; ++i) {
      ContigCopy key = copy_run[i];
      uint32_t j = i;
      while (j > 0u && copy_run[j - 1u].dst_off > key.dst_off) {
        copy_run[j] = copy_run[j - 1u];
        --j;
      }
      copy_run[j] = key;
    }
    int64_t min_dst = copy_run[0].dst_off;
    int64_t min_src = copy_run[0].src_off;
    uint64_t total_bytes = 0ULL;
    bool contiguous = true;
    constexpr int64_t kI64Max = 0x7FFFFFFFFFFFFFFFLL;
    for (uint32_t k = 0u; k < copy_run.len; ++k) {
      if (total_bytes > 0x7FFFFFFFULL) { contiguous = false; break; }
      int64_t tb_i64 = static_cast<int64_t>(total_bytes);
      if (min_dst > kI64Max - tb_i64 || min_src > kI64Max - tb_i64) {
        contiguous = false;
        break;
      }
      if (copy_run[k].dst_off != min_dst + tb_i64 ||
          copy_run[k].src_off != min_src + tb_i64) {
        contiguous = false;
        break;
      }
      total_bytes += static_cast<uint64_t>(copy_run[k].width_bytes);
    }
    if (!contiguous || total_bytes < 16ULL || total_bytes > 0x7FFFFFFFULL) {
      copy_run.len = 0u;
      return;
    }

    Str dst_base = copy_run[0].dst_base;
    Str src_base = copy_run[0].src_base;
    BaseKind dk = classify_base(dst_base);
    BaseKind sk = classify_base(src_base);
    bool provably_disjoint = false;
    if (dst_base.eq(src_base)) {
      int64_t tb_i64 = static_cast<int64_t>(total_bytes);
      if (min_dst <= kI64Max - tb_i64 && min_src <= kI64Max - tb_i64) {
        int64_t dst_end = min_dst + tb_i64;
        int64_t src_end = min_src + tb_i64;
        provably_disjoint = (dst_end <= min_src || src_end <= min_dst);
      }
    } else if (base_root_ident(dst_base).eq(base_root_ident(src_base))) {
      provably_disjoint = false;
    } else if ((dk == BaseKind::LocalArr || dk == BaseKind::LocalAddr) &&
               (sk == BaseKind::LocalArr || sk == BaseKind::LocalAddr || sk == BaseKind::GlobalAddr ||
                is_unmodified_param(src_base))) {
      provably_disjoint = true;
    } else if ((sk == BaseKind::LocalArr || sk == BaseKind::LocalAddr) &&
               (dk == BaseKind::GlobalAddr || is_unmodified_param(dst_base))) {
      provably_disjoint = true;
    } else if (dk == BaseKind::GlobalAddr && sk == BaseKind::GlobalAddr && min_dst == 0 && min_src == 0) {
      provably_disjoint = true;
    }

    if (!provably_disjoint) {
      copy_run.len = 0u;
      return;
    }

    StrBuf sb{};
    sb.push_c(a, "memcpy(");
    emit_memcpy_ptr(sb, dst_base, min_dst, false);
    sb.push_c(a, ", ");
    emit_memcpy_ptr(sb, src_base, min_src, true);
    sb.push_c(a, ", ");
    push_i64_str(a, sb, static_cast<int64_t>(total_bytes));
    sb.push_c(a, ");");
    if (!a.oom) {
      body[first_idx].code = sb.view();
      for (uint32_t k = 0u; k < copy_run.len; ++k) {
        if (copy_run[k].body_idx != first_idx) body[copy_run[k].body_idx].set_removed(true);
      }
    }
    copy_run.len = 0u;
  };

  for (uint32_t i = 0u; i < body.len; ++i) {
    if (ctx.check_oom()) return;
    const StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    if (is_bb_boundary_rec(r) || r.indent != copy_indent) {
      flush_copy_run();
      copy_indent = r.indent;
      if (is_bb_boundary_rec(r)) continue;
    }
    Str lhs{}, rhs{};
    MemRef dst_ref{}, src_ref{};
    if (split_top_level_eq_semi(r.code.trim(), lhs, rhs) &&
        parse_mem_ref(lhs, dst_ref) && parse_mem_ref(rhs, src_ref) &&
        dst_ref.width_bytes == src_ref.width_bytes) {
      if (copy_run.len >= 64u ||
          (copy_run.len > 0u && (!copy_run[0].dst_base.eq(dst_ref.base) || !copy_run[0].src_base.eq(src_ref.base)))) {
        flush_copy_run();
      }
      copy_run.push(a, ContigCopy{i, dst_ref.base, dst_ref.byte_off, src_ref.base, src_ref.byte_off, dst_ref.width_bytes});
      continue;
    }
    flush_copy_run();
  }
  flush_copy_run();
}

static uint32_t count_hexlit_tokens(Str s) {
  uint32_t cnt = 0u;
  for (uint32_t i = 0u; i + 8u < s.n; ++i) {
    if (bytes_eq(s.p + i, "__hexlit", 8u)) ++cnt;
  }
  return cnt;
}

static Str normalize_neon_k_mul_parens(VolatileArena& a, Str code) {
  if (code.find_c("__k *") < 0) return code;
  if (code.find_c("for (int __k") < 0 && code.find_c("__vr") < 0) return code;
  Str cur = code;
  for (uint32_t guard = 0u; guard < 16u; ++guard) {
    bool changed = false;
    for (uint32_t i = 0u; i + 4u < cur.n; ++i) {
      if (cur.p[i] != '(') continue;
      int32_t cl = match_paren(cur, i);
      if (cl < 0) break;
      Str inner = cur.slice(i + 1u, static_cast<uint32_t>(cl)).trim();
      if (inner.find_c("__k *") < 0) continue;
      // Only unwrap pure `(__k * N)` when preceded by `<<` or `>>` and not followed by `*`, `/`, `%`
      if (inner.find_char('+') >= 0 || inner.find_char('-') >= 0 || inner.find_char('(') >= 0) continue;
      Str before = cur.slice(0u, i).trim_end();
      Str after = cur.slice(static_cast<uint32_t>(cl + 1), cur.n).trim_start();
      bool shift_before = (before.n >= 2u && (before.ends_with_c("<<") || before.ends_with_c(">>")));
      bool mul_after = (after.n > 0u && (after.p[0] == '*' || after.p[0] == '/' || after.p[0] == '%'));
      if (shift_before && !mul_after) {
        StrBuf sb{};
        sb.push_str(a, cur.slice(0u, i));
        sb.push_str(a, inner);
        sb.push_str(a, cur.slice(static_cast<uint32_t>(cl + 1), cur.n));
        if (a.oom) return cur;
        cur = sb.view();
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  return cur;
}

static bool always_var_except_type(void* /*ctx*/, hex_expr::Str name) {
  return !c_is_type_name(Str{name.p, name.n});
}

void strip_redundant_parens_post(
    StyleCtx& ctx,
    AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  for (uint32_t i = 0u; i < body.len; ++i) {
    StyleRec& r = body[i];
    if (r.removed() || r.blank() || r.is_decl()) continue;
    if (r.code.find_char('(') < 0) continue;

    // 1. AST re-print for single statements without inline blocks
    Str t = r.code.trim();
    if (!t.starts_with_c("//") && !t.starts_with_c("/*") && !t.ends_with_c(":") &&
        !(t.starts_with_c("{") && t.ends_with_c("}"))) {
      hex_expr::AstPool pool{a};
      hex_expr::Stmt st{};
      if (hex_expr::parse_statement(pool, hex_expr::Str{t.p, t.n}, always_var_except_type, nullptr, &st) &&
          st.kind != hex_expr::SK_NONE) {
        hex_expr::StrBuf sb{};
        if (hex_expr::print_statement(pool, st, sb)) {
          Str printed{sb.view().p, sb.view().n};
          if (printed.n > 0u && !a.oom && count_hexlit_tokens(printed) == count_hexlit_tokens(r.code)) {
            r.code = printed;
          }
        }
      }
    }

    // 2. Outer / arg / RHS redundant paren drop
    r.code = c_drop_redundant_parens(a, r.code);

    // 3. NEON loop `<< (__k * N)` / `>> (__k * N)` normalization
    r.code = normalize_neon_k_mul_parens(a, r.code);
    if (ctx.check_oom()) return;
  }
}

}  // namespace hex_style
