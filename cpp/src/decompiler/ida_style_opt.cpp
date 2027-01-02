#include "decompiler/ida_style_common.hpp"
#include "ida_message_send.hpp"
#include "ida_expr_ast.hpp"

namespace hex_style {

namespace {

// ============================================================================
// Low-level Character / Pattern / String Formatting Helpers (freestanding)
// ============================================================================

static inline char to_lower_ch(char c) {
  return (c >= 'A' && c <= 'Z') ? static_cast<char>(c + ('a' - 'A')) : c;
}

static inline char to_upper_ch(char c) {
  return (c >= 'a' && c <= 'z') ? static_cast<char>(c - ('a' - 'A')) : c;
}

static inline bool eq_ci_c(Str s, const char* lit) {
  uint32_t k = 0u;
  while (lit[k]) ++k;
  if (s.n != k) return false;
  for (uint32_t i = 0u; i < k; ++i) {
    if (to_lower_ch(s.p[i]) != to_lower_ch(lit[i])) return false;
  }
  return true;
}

static inline bool starts_with_word_c(Str s, const char* w) {
  uint32_t k = 0u;
  while (w[k]) ++k;
  if (s.n < k || !bytes_eq(s.p, w, k)) return false;
  return s.n == k || !is_word(s.p[k]);
}

static inline bool is_ident_only(Str s) {
  if (s.n == 0u || !is_ident_start(s.p[0])) return false;
  for (uint32_t i = 1u; i < s.n; ++i) {
    if (!is_word(s.p[i])) return false;
  }
  return true;
}

// Exact JS IDENT_RE: /(?<![0-9])[A-Za-z_][A-Za-z0-9_]*/g
static bool collect_idents_js(VolatileArena& a, Str code, StrSet& out) {
  uint32_t i = 0u;
  while (i < code.n) {
    if (is_ident_start(code.p[i]) && (i == 0u || !is_digit(code.p[i - 1u]))) {
      uint32_t s = i;
      ++i;
      while (i < code.n && is_word(code.p[i])) ++i;
      if (!out.add(a, code.slice(s, i))) return false;
    } else {
      ++i;
    }
  }
  return true;
}

// Exact JS LITERAL_RE: /^(?:0[xX][0-9A-Fa-f]+|\d+)(?:[uU]?[lL]{0,2})$/
static bool is_literal_re(Str s) {
  if (s.n == 0u) return false;
  uint32_t i = 0u;
  if (s.n >= 3u && s.p[0] == '0' && (s.p[1] == 'x' || s.p[1] == 'X')) {
    i = 2u;
    if (i >= s.n || !is_hex(s.p[i])) return false;
    while (i < s.n && is_hex(s.p[i])) ++i;
  } else if (is_digit(s.p[0])) {
    while (i < s.n && is_digit(s.p[i])) ++i;
  } else {
    return false;
  }
  if (i < s.n && (s.p[i] == 'u' || s.p[i] == 'U')) ++i;
  uint32_t lcnt = 0u;
  while (i < s.n && (s.p[i] == 'l' || s.p[i] == 'L') && lcnt < 2u) {
    ++i;
    ++lcnt;
  }
  return i == s.n;
}

static bool is_int_type_key(Str t) {
  static const char* const kKeys[] = {
    "uint8", "uint8_t", "int8", "int8_t",
    "uint16", "uint16_t", "int16", "int16_t",
    "uint32", "uint32_t", "int32", "int32_t", "int",
    "uint64", "uint64_t", "int64", "int64_t",
    "uintptr_t", "intptr_t", "size_t",
    "uint128", "int128",
  };
  for (uint32_t i = 0u; i < sizeof(kKeys) / sizeof(kKeys[0]); ++i) {
    if (t.eq_c(kKeys[i])) return true;
  }
  return false;
}

// Match leading `(${INT_TYPE_ALT})\s*` at pos, advancing pos on match.
static bool consume_int_type_cast(Str s, uint32_t& pos) {
  if (pos >= s.n || s.p[pos] != '(') return false;
  int32_t cl = s.find_char(')', pos + 1u);
  if (cl < 0) return false;
  Str inner = s.slice(pos + 1u, static_cast<uint32_t>(cl));
  if (!is_int_type_key(inner)) return false;
  pos = static_cast<uint32_t>(cl) + 1u;
  while (pos < s.n && is_ws(s.p[pos])) ++pos;
  return true;
}

// Exact JS CONST_RHS_RE:
// /^(?:\((?:${INT_TYPE_ALT})\)\s*)?-?(?:0[xX][0-9A-Fa-f]+|\d+)(?:[uU]?[lL]{0,2})$|^(?:\((?:${INT_TYPE_ALT})\)\s*)?&\s*global_[0-9A-Fa-f]+$/
static bool is_const_rhs_re(Str s) {
  uint32_t pos = 0u;
  consume_int_type_cast(s, pos);
  if (pos >= s.n) return false;
  if (s.p[pos] == '&') {
    ++pos;
    while (pos < s.n && is_ws(s.p[pos])) ++pos;
    Str rest = s.slice(pos, s.n);
    if (!rest.starts_with_c("global_") || rest.n <= 7u) return false;
    for (uint32_t i = 7u; i < rest.n; ++i) {
      if (!is_hex(rest.p[i])) return false;
    }
    return true;
  }
  if (s.p[pos] == '-') ++pos;
  return is_literal_re(s.slice(pos, s.n));
}

// /^(?:return\b|break\s*;|continue\s*;|goto\b)/
static bool is_term_code(Str code) {
  if (starts_with_word_c(code, "return") || starts_with_word_c(code, "goto")) return true;
  if (code.starts_with_c("break")) {
    uint32_t i = 5u;
    while (i < code.n && is_ws(code.p[i])) ++i;
    return i < code.n && code.p[i] == ';';
  }
  if (code.starts_with_c("continue")) {
    uint32_t i = 8u;
    while (i < code.n && is_ws(code.p[i])) ++i;
    return i < code.n && code.p[i] == ';';
  }
  return false;
}

// /^(?:case\b|default\s*:)/
static bool is_case_or_default(Str code) {
  if (starts_with_word_c(code, "case")) return true;
  if (code.starts_with_c("default")) {
    uint32_t i = 7u;
    while (i < code.n && is_ws(code.p[i])) ++i;
    return i < code.n && code.p[i] == ':';
  }
  return false;
}

// /^return\s+(.+);$/
static bool match_return_expr(Str code, Str& out_expr) {
  if (code.n < 9u || !code.starts_with_c("return") || !is_ws(code.p[6]) || code.p[code.n - 1u] != ';') {
    return false;
  }
  uint32_t i = 6u;
  while (i < code.n - 1u && is_ws(code.p[i])) ++i;
  if (i >= code.n - 1u) return false;
  out_expr = code.slice(i, code.n - 1u);
  return true;
}

// /^(if|switch)\s*\((.*)\)\s*\{$/
static bool match_if_or_switch_open(Str code, Str& out_kw, Str& out_cond) {
  uint32_t i = 0u;
  if (code.starts_with_c("if")) {
    out_kw = code.slice(0u, 2u);
    i = 2u;
  } else if (code.starts_with_c("switch")) {
    out_kw = code.slice(0u, 6u);
    i = 6u;
  } else {
    return false;
  }
  while (i < code.n && is_ws(code.p[i])) ++i;
  if (i >= code.n || code.p[i] != '(') return false;
  if (code.n < i + 3u || code.p[code.n - 1u] != '{') return false;
  uint32_t j = code.n - 1u;
  while (j > i && is_ws(code.p[j - 1u])) --j;
  if (j <= i + 1u || code.p[j - 1u] != ')') return false;
  out_cond = code.slice(i + 1u, j - 1u);
  return true;
}

// /^\}\s*while\s*\((.*)\);$/
static bool match_do_while_close(Str code, Str& out_cond) {
  if (code.n < 10u || code.p[0] != '}' || code.p[code.n - 1u] != ';') return false;
  uint32_t i = 1u;
  while (i < code.n && is_ws(code.p[i])) ++i;
  if (!code.slice(i, code.n).starts_with_c("while")) return false;
  i += 5u;
  while (i < code.n && is_ws(code.p[i])) ++i;
  if (i >= code.n || code.p[i] != '(') return false;
  if (code.n < i + 3u || code.p[code.n - 2u] != ')') return false;
  out_cond = code.slice(i + 1u, code.n - 2u);
  return true;
}

// /^\}\s*else\b.*\{$/
static bool is_close_else_open(Str code) {
  if (code.n < 6u || code.p[0] != '}' || code.p[code.n - 1u] != '{') return false;
  uint32_t i = 1u;
  while (i < code.n && is_ws(code.p[i])) ++i;
  return starts_with_word_c(code.slice(i, code.n), "else");
}

// /^(?:\}\s*)?(?:else\b|if\b)/
static bool is_opt_close_else_or_if(Str code) {
  uint32_t i = 0u;
  if (code.n > 0u && code.p[0] == '}') {
    i = 1u;
    while (i < code.n && is_ws(code.p[i])) ++i;
  }
  Str rest = code.slice(i, code.n);
  return starts_with_word_c(rest, "else") || starts_with_word_c(rest, "if");
}

// /^while\s*\((.*)\)\s*\{$/
static bool match_while_open(Str code, Str& out_cond) {
  if (code.n < 8u || !code.starts_with_c("while") || code.p[code.n - 1u] != '{') return false;
  uint32_t i = 5u;
  while (i < code.n && is_ws(code.p[i])) ++i;
  if (i >= code.n || code.p[i] != '(') return false;
  uint32_t j = code.n - 1u;
  while (j > i && is_ws(code.p[j - 1u])) --j;
  if (j <= i + 1u || code.p[j - 1u] != ')') return false;
  out_cond = code.slice(i + 1u, j - 1u);
  return true;
}

// /^do\s*\{$/
static bool is_do_open(Str code) {
  if (code.n < 3u || !code.starts_with_c("do") || code.p[code.n - 1u] != '{') return false;
  for (uint32_t i = 2u; i + 1u < code.n; ++i) {
    if (!is_ws(code.p[i])) return false;
  }
  return true;
}

// /^(?:while|for|do)\b.*\{$/
static bool is_loop_open(Str code) {
  if (code.n == 0u || code.p[code.n - 1u] != '{') return false;
  return starts_with_word_c(code, "while") || starts_with_word_c(code, "for") || starts_with_word_c(code, "do");
}

// /^(?:\}\s*)?(?:while|for|do|switch)\b.*\{$/
static bool is_opt_close_loop_or_switch_open(Str code) {
  if (code.n == 0u || code.p[code.n - 1u] != '{') return false;
  uint32_t i = 0u;
  if (code.p[0] == '}') {
    i = 1u;
    while (i < code.n && is_ws(code.p[i])) ++i;
  }
  Str rest = code.slice(i, code.n);
  return starts_with_word_c(rest, "while") || starts_with_word_c(rest, "for") ||
         starts_with_word_c(rest, "do") || starts_with_word_c(rest, "switch");
}

// /^break\s*;$/
static bool is_break_stmt(Str code) {
  if (code.n < 6u || !code.starts_with_c("break") || code.p[code.n - 1u] != ';') return false;
  for (uint32_t i = 5u; i + 1u < code.n; ++i) {
    if (!is_ws(code.p[i])) return false;
  }
  return true;
}

// /^continue\s*;$/
static bool is_continue_stmt(Str code) {
  if (code.n < 9u || !code.starts_with_c("continue") || code.p[code.n - 1u] != ';') return false;
  for (uint32_t i = 8u; i + 1u < code.n; ++i) {
    if (!is_ws(code.p[i])) return false;
  }
  return true;
}

static bool is_io_call_name(Str name) {
  static const char* const kIo[] = {
    "printf", "fprintf", "sprintf", "snprintf", "puts", "putchar",
    "fputs", "fwrite", "write", "perror", "__printf_chk",
  };
  for (uint32_t i = 0u; i < sizeof(kIo) / sizeof(kIo[0]); ++i) {
    if (name.eq_c(kIo[i])) return true;
  }
  return false;
}

static bool is_arm64_nop_opcode_hex(Str hex_digits_no_0x) {
  if (hex_digits_no_0x.n != 8u) return false;
  char up[10];
  up[0] = '0';
  up[1] = 'x';
  for (uint32_t i = 0u; i < 8u; ++i) up[2u + i] = to_upper_ch(hex_digits_no_0x.p[i]);
  Str norm{up, 10u};
  static const char* const kOpcodes[] = {
    "0xD503201F", "0xD503203F", "0xD503205F", "0xD503207F",
    "0xD503209F", "0xD50320BF", "0xD503233F", "0xD50323BF",
    "0xD503241F", "0xD503245F", "0xD503249F", "0xD50324DF",
  };
  for (uint32_t i = 0u; i < sizeof(kOpcodes) / sizeof(kOpcodes[0]); ++i) {
    if (norm.eq_c(kOpcodes[i])) return true;
  }
  return false;
}

// Exact JS: /^local_(?:sp|frame)_m?[0-9A-Fa-f]+_*$/
static bool is_local_slot_name(Str s) {
  uint32_t pos = 0u;
  if (s.starts_with_c("local_sp_")) pos = 9u;
  else if (s.starts_with_c("local_frame_")) pos = 12u;
  else return false;
  if (pos < s.n && s.p[pos] == 'm') ++pos;
  uint32_t hex_start = pos;
  while (pos < s.n && is_hex(s.p[pos])) ++pos;
  if (pos == hex_start) return false;
  while (pos < s.n && s.p[pos] == '_') ++pos;
  return pos == s.n;
}

// Exact JS: /^local_(?:sp|frame)_([0-9A-Fa-f]+)_*$/
static bool match_local_sp_pos(Str s, Str& out_hex) {
  uint32_t pos = 0u;
  if (s.starts_with_c("local_sp_")) pos = 9u;
  else if (s.starts_with_c("local_frame_")) pos = 12u;
  else return false;
  uint32_t hex_start = pos;
  while (pos < s.n && is_hex(s.p[pos])) ++pos;
  if (pos == hex_start) return false;
  out_hex = s.slice(hex_start, pos);
  while (pos < s.n && s.p[pos] == '_') ++pos;
  return pos == s.n;
}

// Exact JS CALLEE_SAVED_RE: /^(?:x(?:19|2[0-9]|30)|fp|lr|d(?:[89]|1[0-5]))$/
static bool is_callee_saved_reg(Str s) {
  if (s.eq_c("fp") || s.eq_c("lr")) return true;
  if (s.n == 3u && s.p[0] == 'x') {
    if (s.p[1] == '1' && s.p[2] == '9') return true;
    if (s.p[1] == '2' && is_digit(s.p[2])) return true;
    if (s.p[1] == '3' && s.p[2] == '0') return true;
  }
  if (s.n == 2u && s.p[0] == 'd' && (s.p[1] == '8' || s.p[1] == '9')) return true;
  if (s.n == 3u && s.p[0] == 'd' && s.p[1] == '1' && s.p[2] >= '0' && s.p[2] <= '5') return true;
  return false;
}

// Exact JS REGISTER_NAME_RE: /^(?:[xwqdsbh]\d{1,2}|fp|lr)$/
static bool is_register_name(Str s) {
  if (s.eq_c("fp") || s.eq_c("lr")) return true;
  if (s.n < 2u || s.n > 3u) return false;
  char c0 = s.p[0];
  if (c0 != 'x' && c0 != 'w' && c0 != 'q' && c0 != 'd' && c0 != 's' && c0 != 'b' && c0 != 'h') {
    return false;
  }
  for (uint32_t i = 1u; i < s.n; ++i) {
    if (!is_digit(s.p[i])) return false;
  }
  return true;
}

// Exact JS: /^(?:[xwqdsbh]\d{1,2}|local_(?:sp|frame)_m?[0-9A-Fa-f]+_*)$/
static bool is_web_split_candidate_name(Str s) {
  if (is_local_slot_name(s)) return true;
  if (s.n >= 2u && s.n <= 3u) {
    char c0 = s.p[0];
    if (c0 == 'x' || c0 == 'w' || c0 == 'q' || c0 == 'd' || c0 == 's' || c0 == 'b' || c0 == 'h') {
      for (uint32_t i = 1u; i < s.n; ++i) {
        if (!is_digit(s.p[i])) return false;
      }
      return true;
    }
  }
  return false;
}

// Exact JS RENAMEABLE_RE:
// /^(?:[xwqdsbh]\d{1,2}(?:_\d+)?|v\d+|phi_\d+|load_\d+|call_\d+|tmp_\d+|local_[A-Za-z0-9_]+)$/
static bool is_renameable_name(Str s) {
  if (s.n < 2u) return false;
  char c0 = s.p[0];
  if (c0 == 'x' || c0 == 'w' || c0 == 'q' || c0 == 'd' || c0 == 's' || c0 == 'b' || c0 == 'h') {
    uint32_t i = 1u;
    while (i < s.n && is_digit(s.p[i]) && i <= 2u) ++i;
    if (i > 1u && i <= 3u) {
      if (i == s.n) return true;
      if (s.p[i] == '_' && i + 1u < s.n) {
        uint32_t j = i + 1u;
        while (j < s.n && is_digit(s.p[j])) ++j;
        if (j == s.n) return true;
      }
    }
  }
  if (c0 == 'v') {
    uint32_t i = 1u;
    while (i < s.n && is_digit(s.p[i])) ++i;
    if (i > 1u && i == s.n) return true;
  }
  const char* prefixes[] = {"phi_", "load_", "call_", "tmp_"};
  for (uint32_t p = 0u; p < 4u; ++p) {
    if (s.starts_with_c(prefixes[p])) {
      uint32_t plen = str_c(prefixes[p]).n;
      if (s.n > plen) {
        bool all_d = true;
        for (uint32_t i = plen; i < s.n; ++i) {
          if (!is_digit(s.p[i])) { all_d = false; break; }
        }
        if (all_d) return true;
      }
    }
  }
  if (s.starts_with_c("local_") && s.n > 6u) {
    for (uint32_t i = 6u; i < s.n; ++i) {
      if (!is_word(s.p[i])) return false;
    }
    return true;
  }
  return false;
}

static Str strip_trailing_underscore_digits(Str s) {
  uint32_t i = s.n;
  while (i > 0u && is_digit(s.p[i - 1u])) --i;
  if (i < s.n && i > 0u && s.p[i - 1u] == '_') {
    return s.slice(0u, i - 1u);
  }
  return s;
}

static Str build_assign(VolatileArena& a, Str lhs, Str rhs) {
  StrBuf sb{};
  if (!sb.push_str(a, lhs) || !sb.push_c(a, " = ") || !sb.push_str(a, rhs) || !sb.push_ch(a, ';')) {
    return {nullptr, 0u};
  }
  return sb.view();
}

static Str build_decl_no_init(VolatileArena& a, Str type, Str name) {
  StrBuf sb{};
  if (!sb.push_str(a, type) || !sb.push_ch(a, ' ') || !sb.push_str(a, name) || !sb.push_ch(a, ';')) {
    return {nullptr, 0u};
  }
  return sb.view();
}

static Str build_stmt_semi(VolatileArena& a, Str expr) {
  StrBuf sb{};
  if (!sb.push_str(a, expr) || !sb.push_ch(a, ';')) return {nullptr, 0u};
  return sb.view();
}

static Str build_return_stmt(VolatileArena& a, Str expr) {
  StrBuf sb{};
  if (!sb.push_c(a, "return ") || !sb.push_str(a, expr) || !sb.push_ch(a, ';')) return {nullptr, 0u};
  return sb.view();
}

// ============================================================================
// 1. eliminate_dead_and_nops (JS L2109-2225)
// ============================================================================

// Match `/^\/\/\s*(?:nop|hint|bti|pac)\b/i` or `/^\/\*\s*(?:nop|hint|bti|pac)\b/i`
static bool is_nop_comment_prefix(Str s, bool block_comment) {
  if (s.n < 5u || s.p[0] != '/') return false;
  if (block_comment) {
    if (s.p[1] != '*') return false;
  } else {
    if (s.p[1] != '/') return false;
  }
  uint32_t i = 2u;
  while (i < s.n && is_ws(s.p[i])) ++i;
  uint32_t start = i;
  while (i < s.n && is_word(s.p[i])) ++i;
  Str w = s.slice(start, i);
  return eq_ci_c(w, "nop") || eq_ci_c(w, "hint") || eq_ci_c(w, "bti") || eq_ci_c(w, "pac");
}

// Match `/^\(void\)0;\s*__hexlit(\d+)__$/`
static bool match_void0_hexlit(Str code, uint32_t& out_idx, Str& out_tok) {
  if (!code.starts_with_c("(void)0;")) return false;
  uint32_t i = 8u;
  while (i < code.n && is_ws(code.p[i])) ++i;
  uint32_t tok_start = i;
  if (!code.slice(i, code.n).starts_with_c("__hexlit")) return false;
  i += 8u;
  uint32_t dstart = i;
  uint32_t val = 0u;
  while (i < code.n && is_digit(code.p[i])) {
    if (val > 1000000u) return false;
    val = val * 10u + static_cast<uint32_t>(code.p[i] - '0');
    ++i;
  }
  if (i == dstart || i + 2u != code.n || code.p[i] != '_' || code.p[i + 1u] != '_') return false;
  out_idx = val;
  out_tok = code.slice(tok_start, code.n);
  return true;
}

// Match `/^\/\*\s*arm64 insn (0x[0-9A-Fa-f]+)\s*\*\/$/`
static bool match_arm64_insn_comment(Str raw, Str& out_hex_no_0x) {
  if (raw.n < 18u || !raw.starts_with_c("/*") || !raw.ends_with_c("*/")) return false;
  uint32_t i = 2u;
  uint32_t end = raw.n - 2u;
  while (i < end && is_ws(raw.p[i])) ++i;
  if (!raw.slice(i, end).starts_with_c("arm64 insn 0x")) return false;
  i += 13u;
  uint32_t hs = i;
  while (i < end && is_hex(raw.p[i])) ++i;
  if (i == hs) return false;
  out_hex_no_0x = raw.slice(hs, i);
  while (i < end && is_ws(raw.p[i])) ++i;
  return i == end;
}

// Exact JS: /\[|->|(?:^|[(+\-*&|^~=,!?:\s])\*/
static bool has_atomic_builtin_call(Str s) {
  return s.find_c("__atomic_") >= 0;
}

static bool has_mem_read_in_void_nop(Str s) {
  for (uint32_t i = 0u; i < s.n; ++i) {
    char c = s.p[i];
    if (c == '[') return true;
    if (c == '-' && i + 1u < s.n && s.p[i + 1u] == '>') return true;
    if (c == '*') {
      if (i == 0u) return true;
      char p = s.p[i - 1u];
      if (is_ws(p) || p == '(' || p == '+' || p == '-' || p == '*' || p == '&' ||
          p == '|' || p == '^' || p == '~' || p == '=' || p == ',' || p == '!' ||
          p == '?' || p == ':') {
        return true;
      }
    }
  }
  return false;
}

static bool is_safe_nop_stmt(const StyleCtx& ctx, const StyleRec& r) {
  if (r.blank() || r.removed()) return false;
  Str code = r.code;
  if (code.eq_c("(void)0;")) {
    if (r.cmt.n == 0u) return true;
    return is_nop_comment_prefix(r.cmt.trim(), false);
  }
  uint32_t lit_idx = 0u;
  Str lit_tok{};
  if (match_void0_hexlit(code, lit_idx, lit_tok)) {
    Str raw{};
    if (lit_idx < r.lit_count && r.lit_start + lit_idx < ctx.lits_pool.len) {
      raw = ctx.lits_pool[r.lit_start + lit_idx].trim();
    }
    if (is_nop_comment_prefix(raw, true)) return true;
    Str hex_no_0x{};
    if (match_arm64_insn_comment(raw, hex_no_0x) && is_arm64_nop_opcode_hex(hex_no_0x)) {
      return true;
    }
    return false;
  }
  if (code.starts_with_c("(void)") && code.n >= 8u && code.p[code.n - 1u] == ';') {
    Str inner = code.slice(6u, code.n - 1u).trim();
    if (inner.n > 0u && c_is_pure_expr(inner) && !inner.has_word(str_c("volatile")) &&
        !has_atomic_builtin_call(inner) && !has_mem_read_in_void_nop(inner)) {
      return true;
    }
  }
  return false;
}

static bool is_strict_pure_dce_rhs(Str rhs) {
  Str t = rhs.trim();
  if (t.n == 0u) return false;
  if (!c_is_pure_expr(t) || has_atomic_builtin_call(t) || c_reads_memory(t)) return false;
  for (uint32_t i = 0u; i < t.n; ++i) {
    char c = t.p[i];
    if (c == '/' || c == '%' || c == '[' || c == ']') return false;
    if (c == '-' && i + 1u < t.n && (t.p[i + 1u] == '>' || t.p[i + 1u] == '-')) return false;
    if (c == '+' && i + 1u < t.n && t.p[i + 1u] == '+') return false;
    if (c == '(' && i > 0u) {
      int32_t j = static_cast<int32_t>(i) - 1;
      while (j >= 0 && (t.p[j] == ' ' || t.p[j] == '\t')) --j;
      if (j >= 0 && is_word(t.p[j])) {
        int32_t end = j + 1;
        while (j >= 0 && is_word(t.p[j])) --j;
        Str kw = t.slice(static_cast<uint32_t>(j + 1), static_cast<uint32_t>(end));
        if (!kw.eq_c("sizeof")) return false;
      }
    }
  }
  return true;
}

static bool is_straight_line_dce_stmt(const StyleRec& r) {
  if (r.removed() || r.blank() || is_decl_rec(r)) return false;
  Str c = r.code;
  if (c.n == 0u || c.p[c.n - 1u] != ';') return false;
  if (c.find_char(';') != static_cast<int32_t>(c.n - 1u)) return false;
  if (c.find_char('{') >= 0 || c.find_char('}') >= 0) return false;
  if (is_label_code(c) || is_case_or_default(c) || is_braceless_head(c)) return false;
  if (starts_with_word_c(c, "goto") || starts_with_word_c(c, "break") ||
      starts_with_word_c(c, "continue") || starts_with_word_c(c, "return") ||
      starts_with_word_c(c, "if") || starts_with_word_c(c, "else") ||
      starts_with_word_c(c, "while") || starts_with_word_c(c, "for") ||
      starts_with_word_c(c, "do") || starts_with_word_c(c, "switch")) {
    return false;
  }
  return true;
}

static bool has_non_sizeof_call_expr(Str s) {
  // REG-IDA-MESSAGE-SEND-IS-CALL
  if (hex_ida_msg::has_message_send(s.p, s.n)) return true;
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (s.p[i] == '(' && i > 0u) {
      int32_t j = static_cast<int32_t>(i) - 1;
      while (j >= 0 && (s.p[j] == ' ' || s.p[j] == '\t')) --j;
      if (j >= 0 && is_word(s.p[j])) {
        int32_t end = j + 1;
        while (j >= 0 && is_word(s.p[j])) --j;
        Str kw = s.slice(static_cast<uint32_t>(j + 1), static_cast<uint32_t>(end));
        if (!kw.eq_c("sizeof")) return true;
      }
    }
  }
  return false;
}

static bool extract_dead_mem_call_rhs(Str rhs, Str& out_call) {
  Str t = rhs.trim();
  for (uint32_t guard = 0u; guard < 6u && t.n > 0u; ++guard) {
    if (t.p[0] == '(') {
      int32_t cl = match_paren(t, 0u);
      if (cl < 0) return false;
      uint32_t ucl = static_cast<uint32_t>(cl);
      if (ucl + 1u == t.n) {
        t = t.slice(1u, ucl).trim();
        continue;
      }
      Str cast_inner = t.slice(1u, ucl).trim();
      if (cast_inner.n > 0u &&
          (cast_inner.eq_c("uintptr_t") || cast_inner.eq_c("uint64") || cast_inner.eq_c("uint64_t") ||
           cast_inner.eq_c("int64_t") || cast_inner.eq_c("size_t") || cast_inner.find_char('*') >= 0)) {
        t = t.slice(ucl + 1u, t.n).trim();
        continue;
      }
    }
    break;
  }
  uint32_t fn_len = 0u;
  if (starts_with_word_c(t, "memcpy")) fn_len = 6u;
  else if (starts_with_word_c(t, "memmove")) fn_len = 7u;
  else if (starts_with_word_c(t, "memset")) fn_len = 6u;
  else return false;
  uint32_t p = fn_len;
  while (p < t.n && (t.p[p] == ' ' || t.p[p] == '\t')) ++p;
  if (p >= t.n || t.p[p] != '(') return false;
  int32_t cl = match_paren(t, p);
  if (cl < 0 || static_cast<uint32_t>(cl) + 1u != t.n) return false;
  out_call = t;
  return true;
}

static bool parse_u128_deref_expr(Str expr, Str& out_ptr) {
  Str t = expr.trim();
  if (t.n < 12u || t.p[0] != '*') return false;
  uint32_t p = 1u;
  while (p < t.n && (t.p[p] == ' ' || t.p[p] == '\t')) ++p;
  if (p >= t.n || t.p[p] != '(') return false;
  int32_t cl = match_paren(t, p);
  if (cl < 0) return false;
  uint32_t ucl = static_cast<uint32_t>(cl);
  Str ty = t.slice(p + 1u, ucl).trim();
  if (ty.starts_with_c("const") && ty.n > 5u && is_ws(ty.p[5])) {
    ty = ty.slice(6u, ty.n).trim();
  }
  if (!ty.ends_with_c("*")) return false;
  Str base_ty = ty.slice(0u, ty.n - 1u).trim();
  if (!base_ty.eq_c("uint128") && !base_ty.eq_c("unsigned __int128") &&
      !base_ty.eq_c("__uint128_t") && !base_ty.eq_c("__int128")) {
    return false;
  }
  Str ptr = t.slice(ucl + 1u, t.n).trim();
  if (ptr.n == 0u) return false;
  out_ptr = ptr;
  return true;
}

static bool is_u128_decl_type(Str ty) {
  Str t = ty.trim();
  return t.eq_c("uint128") || t.eq_c("unsigned __int128") ||
         t.eq_c("__uint128_t") || t.eq_c("__int128");
}

static bool parse_u128_store_stmt(Str code, Str& out_lhs_deref, Str& out_dst_ptr, Str& out_rhs_ident) {
  Str t = code.trim();
  if (t.n < 16u || t.p[0] != '*' || t.p[t.n - 1u] != ';') return false;
  t = t.slice(0u, t.n - 1u).trim();
  int32_t depth = 0;
  int32_t eq_pos = -1;
  for (uint32_t i = 0u; i < t.n; ++i) {
    char c = t.p[i];
    if (c == '(' || c == '[') ++depth;
    else if (c == ')' || c == ']') { if (depth > 0) --depth; }
    else if (c == '=' && depth == 0) {
      if (i > 0u && (t.p[i - 1u] == '=' || t.p[i - 1u] == '!' || t.p[i - 1u] == '<' ||
                     t.p[i - 1u] == '>' || t.p[i - 1u] == '+' || t.p[i - 1u] == '-' ||
                     t.p[i - 1u] == '*' || t.p[i - 1u] == '/' || t.p[i - 1u] == '&' ||
                     t.p[i - 1u] == '|' || t.p[i - 1u] == '^')) {
        return false;
      }
      if (i + 1u < t.n && t.p[i + 1u] == '=') return false;
      eq_pos = static_cast<int32_t>(i);
      break;
    }
  }
  if (eq_pos <= 0) return false;
  Str lhs = t.slice(0u, static_cast<uint32_t>(eq_pos)).trim();
  Str rhs = t.slice(static_cast<uint32_t>(eq_pos) + 1u, t.n).trim();
  if (!is_ident_only(rhs)) return false;
  Str dst_ptr{};
  if (!parse_u128_deref_expr(lhs, dst_ptr)) return false;
  out_lhs_deref = lhs;
  out_dst_ptr = dst_ptr;
  out_rhs_ident = rhs;
  return true;
}

static bool is_dead_in_straight_line_after(StyleCtx& ctx, const AVec<StyleRec>& body,
                                           const AVec<uint32_t>& idxs, uint32_t start_idx,
                                           int32_t indent, Str v) {
  bool dead = false;
  bool stopped = false;
  for (uint32_t k = start_idx + 1u; k < idxs.len; ++k) {
    const StyleRec& n = body[idxs[k]];
    if (n.removed() || n.blank()) continue;
    if (n.indent != indent) { stopped = true; break; }
    if (is_label_code(n.code) || is_case_or_default(n.code) || is_braceless_head(n.code)) {
      stopped = true;
      break;
    }
    if (n.code.find_char('{') >= 0 || n.code.find_char('}') >= 0) {
      stopped = true;
      break;
    }
    if (style_hidden_entry(ctx, body) && may_reach_hidden_entry(n.code)) {
      stopped = true;
      break;
    }
    if (starts_with_word_c(n.code, "return")) {
      dead = (c_count_ident(n.code, v) == 0u);
      stopped = true;
      break;
    }
    if (!is_straight_line_dce_stmt(n)) {
      stopped = true;
      break;
    }
    AssignPair na = c_parse_assign(n.code);
    if (na.valid && na.lhs.eq(v)) {
      dead = (c_count_ident(na.rhs, v) == 0u);
      stopped = true;
      break;
    }
    if (c_count_ident(n.code, v) > 0u) {
      stopped = true;
      break;
    }
  }
  if (!stopped && indent == ctx.body_indent) {
    dead = true;
  }
  return dead;
}

static bool eliminate_straight_line_dead_local_assigns(StyleCtx& ctx, AVec<StyleRec>& body,
                                                       const AVec<uint32_t>& idxs) {
  if (idxs.len < 2u) return false;
  StrSet local_scalars{};
  StrSet u128_locals{};
  StrSet addr_taken_set{};
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    if (r.indent == ctx.body_indent && is_decl_rec(r)) {
      if (!r.code.has_word(str_c("static")) && !r.code.has_word(str_c("extern")) &&
          !r.code.has_word(str_c("volatile"))) {
        ParsedDecl d = parse_decl(r.code);
        if (d.valid && !d.is_array && d.name.n > 0u) {
          if (!local_scalars.add(ctx.a, d.name)) { ctx.oom = true; return false; }
          if (is_u128_decl_type(d.type)) {
            if (!u128_locals.add(ctx.a, d.name)) { ctx.oom = true; return false; }
          }
          // REG-IDA-DECL-INIT-READ: `idxs` has no declarations; see refresh_addr_taken.
          if (d.has_init && !add_decl_init_reads(ctx, r.code, d.name, addr_taken_set, [](Str) { return true; })) {
            return false;
          }
        } else if (r.code.find_char('[') < 0 && r.code.find_char('*') < 0 && r.code.find_char('(') < 0) {
          // Handle comma-separated scalar decls like `uint128 t5 = 0, t6 = 0;`
          Str dc = r.code.trim();
          if (dc.n > 2u && dc.p[dc.n - 1u] == ';') {
            dc = dc.slice(0u, dc.n - 1u).trim();
            Str rest{};
            bool is_u128 = false;
            if (starts_with_word_c(dc, "uint128")) {
              is_u128 = true;
              rest = dc.slice(7u, dc.n).trim();
            } else if (dc.starts_with_c("unsigned __int128") && dc.n > 17u && is_ws(dc.p[17])) {
              is_u128 = true;
              rest = dc.slice(18u, dc.n).trim();
            } else if (starts_with_word_c(dc, "__uint128_t")) {
              is_u128 = true;
              rest = dc.slice(11u, dc.n).trim();
            }
            if (is_u128 && rest.n > 0u) {
              uint32_t pos = 0u;
              while (pos < rest.n) {
                int32_t comma = rest.find_char(',', pos);
                Str seg = (comma >= 0) ? rest.slice(pos, static_cast<uint32_t>(comma)).trim()
                                       : rest.slice(pos, rest.n).trim();
                uint32_t nend = 0u;
                if (seg.n > 0u && is_ident_start(seg.p[0])) {
                  while (nend < seg.n && is_word(seg.p[nend])) ++nend;
                  Str vname = seg.slice(0u, nend);
                  if (!local_scalars.add(ctx.a, vname) || !u128_locals.add(ctx.a, vname)) {
                    ctx.oom = true;
                    return false;
                  }
                }
                if (comma < 0) break;
                pos = static_cast<uint32_t>(comma) + 1u;
              }
            }
          }
        }
      }
    }
    Str c = r.code;
    for (uint32_t p = 0u; p < c.n; ++p) {
      if (c.p[p] != '&') continue;
      if (p + 1u < c.n && c.p[p + 1u] == '&') { ++p; continue; }
      if (p > 0u && c.p[p - 1u] == '&') continue;
      uint32_t q = p + 1u;
      while (q < c.n && (c.p[q] == ' ' || c.p[q] == '\t' || c.p[q] == '(')) ++q;
      if (q < c.n && is_ident_start(c.p[q])) {
        uint32_t st = q;
        while (q < c.n && is_word(c.p[q])) ++q;
        if (!addr_taken_set.add(ctx.a, c.slice(st, q))) { ctx.oom = true; return false; }
      }
    }
  }
  if (local_scalars.items.len == 0u) return false;

  bool changed = false;

  // Pass A: Single-use uint128 temp-copy folding
  // `t = *(uint128 *)src; ... *(uint128 *)dst = t;` -> `*(uint128 *)dst = *(uint128 *)src;`
  if (u128_locals.items.len > 0u) {
    for (uint32_t i = 0u; i + 1u < idxs.len; ++i) {
      if (ctx.check_oom()) return changed;
      StyleRec& r = body[idxs[i]];
      if (!is_straight_line_dce_stmt(r)) continue;

      const StyleRec* prev = nullptr;
      for (int32_t pi = static_cast<int32_t>(i) - 1; pi >= 0; --pi) {
        const StyleRec& cand = body[idxs[static_cast<uint32_t>(pi)]];
        if (!cand.removed() && !cand.blank()) { prev = &cand; break; }
      }
      if (prev && is_braceless_head(prev->code)) continue;
      bool after_label = prev && (is_label_code(prev->code) || is_case_or_default(prev->code));
      if (after_label) {
        const StyleRec* next = nullptr;
        for (uint32_t ni = i + 1u; ni < idxs.len; ++ni) {
          const StyleRec& cand = body[idxs[ni]];
          if (!cand.removed() && !cand.blank()) { next = &cand; break; }
        }
        if (!next || next->code.eq_c("}")) continue;
      }

      AssignPair asg = c_parse_assign(r.code);
      if (!asg.valid || !u128_locals.has(asg.lhs) || addr_taken_set.has(asg.lhs)) continue;
      Str src_ptr{};
      if (!parse_u128_deref_expr(asg.rhs, src_ptr)) continue;
      Str t = asg.lhs;
      if (c_count_ident(src_ptr, t) > 0u || has_non_sizeof_call_expr(src_ptr) ||
          src_ptr.find_c("++") >= 0 || src_ptr.find_c("--") >= 0 || src_ptr.find_char('=') >= 0) {
        continue;
      }

      int32_t store_idx = -1;
      Str store_lhs_deref{};
      bool ok = true;
      for (uint32_t k = i + 1u; k < idxs.len; ++k) {
        const StyleRec& n = body[idxs[k]];
        if (n.removed() || n.blank()) continue;
        if (n.indent != r.indent || !is_straight_line_dce_stmt(n)) { ok = false; break; }
        Str lhs_d{}, dst_p{}, rhs_id{};
        if (parse_u128_store_stmt(n.code, lhs_d, dst_p, rhs_id) && rhs_id.eq(t)) {
          if (c_count_ident(dst_p, t) > 0u) { ok = false; break; }
          store_idx = static_cast<int32_t>(k);
          store_lhs_deref = lhs_d;
          break;
        }
        if (c_count_ident(n.code, t) > 0u) { ok = false; break; }
        if (has_non_sizeof_call_expr(n.code)) { ok = false; break; }
        // Intervening statement must be a pure local assignment or independent *(uint128 *) load
        AssignPair ma = c_parse_assign(n.code);
        if (!ma.valid) { ok = false; break; }
        Str dummy_ptr{};
        bool is_indep_u128_load = parse_u128_deref_expr(ma.rhs, dummy_ptr) &&
                                  !has_non_sizeof_call_expr(dummy_ptr) &&
                                  dummy_ptr.find_c("++") < 0 && dummy_ptr.find_c("--") < 0;
        if (!is_strict_pure_dce_rhs(ma.rhs) && !is_indep_u128_load) { ok = false; break; }
        if (c_count_ident(src_ptr, ma.lhs) > 0u) { ok = false; break; }
      }
      if (!ok || store_idx < 0) continue;
      uint32_t ustore = static_cast<uint32_t>(store_idx);
      if (!is_dead_in_straight_line_after(ctx, body, idxs, ustore, r.indent, t)) continue;

      StrBuf nb{};
      if (!nb.push_str(ctx.a, store_lhs_deref) || !nb.push_c(ctx.a, " = ") ||
          !nb.push_str(ctx.a, asg.rhs.trim()) || !nb.push_ch(ctx.a, ';')) {
        ctx.oom = true;
        return changed;
      }
      body[idxs[ustore]].code = nb.view();
      r.set_removed(true);
      changed = true;
    }
  }

  // Pass B: Straight-line dead local assignment DCE & dead memcpy/memmove/memset return stripping
  for (int32_t ii = static_cast<int32_t>(idxs.len) - 1; ii >= 0; --ii) {
    if (ctx.check_oom()) return changed;
    uint32_t i = static_cast<uint32_t>(ii);
    StyleRec& r = body[idxs[i]];
    if (!is_straight_line_dce_stmt(r)) continue;

    AssignPair asg = c_parse_assign(r.code);
    if (!asg.valid || !local_scalars.has(asg.lhs) || addr_taken_set.has(asg.lhs)) continue;

    Str mem_call{};
    bool is_pure = is_strict_pure_dce_rhs(asg.rhs);
    bool is_mem_call = !is_pure && extract_dead_mem_call_rhs(asg.rhs, mem_call);
    if (!is_pure && !is_mem_call) continue;

    if (is_pure) {
      // Guard !after_braceless and !label_before_end using live neighbors when removing stmt
      const StyleRec* prev = nullptr;
      for (int32_t pi = ii - 1; pi >= 0; --pi) {
        const StyleRec& cand = body[idxs[static_cast<uint32_t>(pi)]];
        if (!cand.removed() && !cand.blank()) { prev = &cand; break; }
      }
      if (prev && is_braceless_head(prev->code)) continue;
      bool after_label = prev && (is_label_code(prev->code) || is_case_or_default(prev->code));
      if (after_label) {
        const StyleRec* next = nullptr;
        for (uint32_t ni = i + 1u; ni < idxs.len; ++ni) {
          const StyleRec& cand = body[idxs[ni]];
          if (!cand.removed() && !cand.blank()) { next = &cand; break; }
        }
        if (!next || next->code.eq_c("}")) continue;
      }
    }

    if (!is_dead_in_straight_line_after(ctx, body, idxs, i, r.indent, asg.lhs)) continue;

    if (is_pure) {
      r.set_removed(true);
      changed = true;
    } else {
      Str nc = build_stmt_semi(ctx.a, mem_call);
      if (nc.n > 0u && !nc.eq(r.code)) {
        r.code = nc;
        changed = true;
      }
    }
  }
  return changed;
}

// True when control can enter the body where the text shows no edge: at an
// unresolved indirect branch (`__asm("br x9");`) or an exception landing pad.
//
// REG-IDA-HIDDEN-ENTRY-CALLS: 0x1012c42e8 of bainary-test reads
//   `__asm("br x9"); goto L; ... x0 = sub_1012C4418(a1, x19, a2, a3); goto M;`
// where the switch cases carry no label because only `br x9` enters them.
// "Unreachable after a jump" removed every case, calls included; they must stay.
// The same happened to landing pads (0x100444f74: `sub_1000916C8(x0_1)`).
// Test: tests/decompiler/ida-call-conservation.test.mjs.
static bool is_indirect_branch_lit(Str lit) {
  Str t = lit.trim();
  if (t.n > 0u && t.p[0] == '"') t = t.slice(1u, t.n);
  static const char* const kBr[] = {"br", "braa", "brab", "braaz", "brabz"};
  for (uint32_t i = 0u; i < sizeof(kBr) / sizeof(kBr[0]); ++i) {
    if (starts_with_word_c(t, kBr[i])) return true;
  }
  return false;
}

static bool has_hidden_entry(const StyleCtx& ctx, const AVec<StyleRec>& body) {
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.removed()) continue;
    if (r.cmt.n > 0u && r.cmt.find_c("Exception landing pads") >= 0) return true;
    const bool is_asm = starts_with_word_c(r.code, "__asm");
    for (uint32_t k = 0u; k < r.lit_count; ++k) {
      Str lit = ctx.lits_pool[r.lit_start + k];
      if (is_asm && is_indirect_branch_lit(lit)) return true;
      if (lit.starts_with_c("/* Exception landing pads")) return true;
    }
  }
  return false;
}

// A call of any form, by the statement's text.
static bool stmt_has_call(Str s) {
  if (hex_ida_msg::has_message_send(s.p, s.n) || c_has_indirect_call(s)) return true;
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (!is_ident_start(s.p[i]) || (i > 0u && is_word(s.p[i - 1u]))) continue;
    uint32_t e = i;
    while (e < s.n && is_word(s.p[e])) ++e;
    uint32_t q = e;
    while (q < s.n && is_ws(s.p[q])) ++q;
    Str w = s.slice(i, e);
    if (q < s.n && s.p[q] == '(' && !is_keyword(w) && !is_pure_helper(w) && !is_type_word(w)) return true;
    i = e - 1u;
  }
  return false;
}

// Value helpers whose bodies the decompiler emits itself (c-output-closure.js).
static bool is_discard_pure_helper(Str s) {
  static const char* const kHelpers[] = {
    "bit_extract", "bit_insert", "sext", "zext", "__arm64_ubfiz", "__arm64_sbfiz", "__arm64_sbfx",
    "__hex_u32_to_f32", "__hex_u64_to_f64", "__hex_f32_to_u32", "__hex_f64_to_u64",
  };
  for (uint32_t i = 0u; i < sizeof(kHelpers) / sizeof(kHelpers[0]); ++i) {
    if (s.eq_c(kHelpers[i])) return true;
  }
  return false;
}

// A statement that computes a value and throws it away, with no side effect.
//
// REG-IDA-DISCARDED-PURE-VALUE: 0x1007e011c of bainary-test showed
//   `bit_extract(~(sext(t17) ^ 0xFFFFFFFF) & (sext(t17) ^ (sext(t17) - 0)), 31, 1);`
// (dead NZCV bits). Only integer operators, literals, plain names and the emitted
// value helpers are admitted: a cast, any other call, a message send, a write, a
// division, or a memory read (it may fault or be volatile) keeps the statement.
// Test: tests/decompiler/ida-call-conservation.test.mjs.
static bool is_discarded_pure_stmt(const StyleRec& r) {
  if (r.removed() || r.blank() || r.cmt.n > 0u || r.lit_count > 0u || is_decl_rec(r)) return false;
  Str c = r.code;
  if (c.n < 4u || c.p[c.n - 1u] != ';' || c.p[c.n - 2u] != ')') return false;
  Str e = c.slice(0u, c.n - 1u);
  uint32_t calls = 0u;
  bool operand = false;  // the previous token was an operand
  for (uint32_t i = 0u; i < e.n;) {
    const char ch = e.p[i];
    if (is_ws(ch)) { ++i; continue; }
    if (is_word(ch)) {
      if (operand) return false;
      uint32_t s = i;
      while (i < e.n && is_word(e.p[i])) ++i;
      Str w = e.slice(s, i);
      operand = true;
      if (!is_ident_start(ch)) continue;
      uint32_t q = i;
      while (q < e.n && is_ws(e.p[q])) ++q;
      const bool call = q < e.n && e.p[q] == '(';
      if (is_keyword(w) || is_type_word(w) || w.eq_c("__asm") || (call && !is_discard_pure_helper(w))) return false;
      if (call) { ++calls; operand = false; }
      continue;
    }
    if (ch == '(') { if (operand) return false; ++i; continue; }
    if (ch == ')') { if (!operand) return false; ++i; continue; }
    if (ch == '~' || ch == '!') {
      if (ch == '!' && i + 1u < e.n && e.p[i + 1u] == '=') {
        if (!operand) return false;
        operand = false; i += 2u; continue;
      }
      if (operand) return false;
      ++i; continue;
    }
    if (ch == '-' || ch == '+') {
      if (i + 1u < e.n && (e.p[i + 1u] == ch || e.p[i + 1u] == '=' || e.p[i + 1u] == '>')) return false;
      operand = false; ++i; continue;
    }
    if (ch == ',' ) { if (!operand) return false; operand = false; ++i; continue; }
    // binary only: a `*` or `&` with no operand on its left reads memory or takes an address
    if (!operand) return false;
    const char nx = i + 1u < e.n ? e.p[i + 1u] : '\0';
    uint32_t len = 0u;
    if (ch == '=' && nx == '=') len = 2u;
    else if (ch == '<' || ch == '>') len = (nx == ch || nx == '=') ? 2u : 1u;
    else if (ch == '&' || ch == '|') len = nx == ch ? 2u : 1u;
    else if (ch == '*' || ch == '^') len = 1u;
    if (len == 0u) return false;
    if (i + len < e.n && e.p[i + len] == '=') return false;
    operand = false;
    i += len;
  }
  return operand && calls > 0u;
}

}  // namespace

// C6-004/006 (tests/decompiler/part3-c6.test.mjs): both sink=42 and
// tmp=sink are observable for volatile int sink, even when tmp is dead.
// The expression classifier has no declaration context. Pin the objects
// and the destinations of their reads before either dataflow pass runs.
bool collect_volatile_dependencies(StyleCtx& ctx, const StyleRec& signature,
                                   const AVec<StyleRec>& body, StrSet& pinned) {
  StrSet objects{};
  const Str qualifier = str_c("volatile");
  if (signature.code.has_word(qualifier) &&
      !collect_idents_js(ctx.a, signature.code, objects)) return false;
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.removed() || !r.code.has_word(qualifier)) continue;
    ParsedDecl d = parse_decl(r.code);
    if (d.valid) {
      if (!objects.add(ctx.a, d.name)) return false;
    } else if (!collect_idents_js(ctx.a, r.code, objects)) return false;
  }
  if (!objects.items.len) return true;
  for (uint32_t i = 0u; i < objects.items.len; ++i) {
    if (!pinned.add(ctx.a, objects.items[i])) return false;
  }
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.removed()) continue;
    AssignPair a = c_parse_assign(r.code);
    if (!a.valid) {
      ParsedDecl d = parse_decl(r.code);
      if (!d.valid || !d.has_init) continue;
      a.lhs = d.name;
      a.rhs = d.init;
    }
    for (uint32_t k = 0u; k < objects.items.len; ++k) {
      if (a.rhs.has_word(objects.items[k]) && !pinned.add(ctx.a, a.lhs)) return false;
    }
  }
  return true;
}

bool style_hidden_entry(StyleCtx& ctx, const AVec<StyleRec>& body) {
  if (ctx.hidden_entry < 0) ctx.hidden_entry = has_hidden_entry(ctx, body) ? 1 : 0;
  return ctx.hidden_entry == 1;
}

// A dead-value scan must stop here with "maybe read": control can leave for a
// hidden entry, whose reads the scan does not see. Mirrors mayReachHiddenEntry.
bool may_reach_hidden_entry(Str code) {
  return starts_with_word_c(code, "return") || starts_with_word_c(code, "__asm") || stmt_has_call(code);
}

static int32_t line_brace_delta(Str s) {
  int32_t d = 0;
  char str_q = 0;
  for (uint32_t k = 0u; k < s.n; ++k) {
    char ch = s.p[k];
    if (str_q) {
      if (ch == '\\' && k + 1u < s.n) { ++k; continue; }
      if (ch == str_q) str_q = 0;
      continue;
    }
    if (ch == '"' || ch == '\'') { str_q = ch; continue; }
    if (ch == '{') ++d;
    else if (ch == '}') --d;
  }
  return d;
}

bool eliminate_dead_and_nops_indices(StyleCtx& ctx, AVec<StyleRec>& body,
                                     const AVec<uint32_t>& idxs, bool strip_void) {
  bool changed = false;
  for (uint32_t i = 0u; i < idxs.len; ++i) {
    if (ctx.check_oom()) return changed;
    StyleRec& r = body[idxs[i]];
    if (r.removed() || r.blank()) continue;
    const StyleRec* prev = (i > 0u) ? &body[idxs[i - 1u]] : nullptr;
    bool after_braceless = prev && !prev->removed() && is_braceless_head(prev->code);
    bool after_label = prev && !prev->removed() &&
                       (is_label_code(prev->code) || is_case_or_default(prev->code));
    const StyleRec* next = (i + 1u < idxs.len) ? &body[idxs[i + 1u]] : nullptr;
    bool label_before_end = after_label && (!next || next->code.eq_c("}"));

    // `v = v;` self-assignment
    AssignPair asg = c_parse_assign(r.code);
    if (asg.valid && asg.lhs.eq(asg.rhs) && !after_braceless && !label_before_end) {
      r.set_removed(true);
      changed = true;
      continue;
    }
    // Safe NOP statement
    if (is_safe_nop_stmt(ctx, r) && !after_braceless && !label_before_end) {
      r.set_removed(true);
      changed = true;
      continue;
    }
    // REG-IDA-DISCARDED-PURE-VALUE (display view only)
    if (strip_void && !after_braceless && !label_before_end && is_discarded_pure_stmt(r)) {
      r.set_removed(true);
      changed = true;
      continue;
    }
    // In non-reexecutable IDA view, strip redundant `(void)` casts on preserved statements
    if (strip_void && r.code.starts_with_c("(void)")) {
      uint32_t lit_idx = 0u;
      Str lit_tok{};
      if (match_void0_hexlit(r.code, lit_idx, lit_tok)) {
        StrBuf sb{};
        if (sb.push_c(ctx.a, "; ") && sb.push_str(ctx.a, lit_tok)) {
          r.code = sb.view();
          changed = true;
        }
        continue;
      }
      if (r.code.eq_c("(void)0;") && r.cmt.n > 0u) {
        r.code = str_c(";");
        changed = true;
        continue;
      }
      if (r.code.n >= 8u && r.code.p[r.code.n - 1u] == ';') {
        Str inner = r.code.slice(6u, r.code.n - 1u).trim();
        while (inner.n >= 2u && inner.p[0] == '(' && inner.p[inner.n - 1u] == ')' &&
               match_paren(inner, 0u) == static_cast<int32_t>(inner.n - 1u)) {
          inner = inner.slice(1u, inner.n - 1u).trim();
        }
        if (inner.n > 0u && inner.p[0] != '{' && inner.p[0] != '}') {
          Str nc = build_stmt_semi(ctx.a, inner);
          if (nc.n > 0u) {
            r.code = nc;
            changed = true;
          }
          continue;
        }
      }
    }
    // Unreachable statements immediately after an unconditional terminator at the same indent.
    // Skip if `r.code` itself closes an enclosing brace (e.g. `return 0; }`) or `prev` opened one.
    const bool closes_enclosing = line_brace_delta(r.code) < 0 ||
                                  (prev && !prev->removed() && line_brace_delta(prev->code) > 0);
    if (is_term_code(r.code) && !after_braceless && !closes_enclosing) {
      uint32_t j = i + 1u;
      AVec<uint32_t> dead{};
      bool has_jump_target = false;
      int32_t depth = 0;
      uint32_t last_balanced_len = 0u;
      while (j < idxs.len) {
        StyleRec& n = body[idxs[j]];
        if (n.removed() || n.blank()) { ++j; continue; }
        if (depth == 0) {
          if (n.indent < r.indent) break;
          if (n.indent == r.indent &&
              ((n.code.n > 0u && n.code.p[0] == '}') ||
               is_label_code(n.code) || is_case_or_default(n.code))) {
            break;
          }
        }
        if (is_label_code(n.code) || is_case_or_default(n.code)) {
          has_jump_target = true;
          break;
        }
        int32_t d = depth;
        bool dipped_below_zero = false;
        for (uint32_t k = 0u; k < n.code.n; ++k) {
          char ch = n.code.p[k];
          if (ch == '{') ++d;
          else if (ch == '}') {
            --d;
            if (d < 0) { dipped_below_zero = true; break; }
          }
        }
        if (dipped_below_zero) break;
        depth = d;
        if (!dead.push(ctx.a, idxs[j])) { ctx.oom = true; return changed; }
        if (depth == 0) last_balanced_len = dead.len;
        ++j;
      }
      if (last_balanced_len > 0u && !has_jump_target) {
        // REG-IDA-HIDDEN-ENTRY-CALLS: see has_hidden_entry. Even without a known
        // hidden entry, a run that calls something is shown, never dropped.
        bool keep = style_hidden_entry(ctx, body);
        for (uint32_t k = 0u; k < last_balanced_len && !keep; ++k) keep = stmt_has_call(body[dead[k]].code);
        if (!keep) {
          for (uint32_t k = 0u; k < last_balanced_len; ++k) {
            body[dead[k]].set_removed(true);
          }
          changed = true;
        }
      }
    }
  }
  if (!ctx.check_oom() && eliminate_straight_line_dead_local_assigns(ctx, body, idxs)) {
    changed = true;
  }
  return changed;
}

namespace {

// ============================================================================
// 2. Pre-tidy Optimization State & Helpers (JS L2538-3705)
// ============================================================================

// Match `^([A-Za-z_][A-Za-z0-9_]*)\s*((?:<<|>>|[-+*/%&|^])=)\s*(.+);$`
static bool match_ucomp(Str code, Str& out_lhs, Str& out_op_eq, Str& out_rhs) {
  CompoundPair cp = parse_compound(code);
  if (!cp.valid) return false;
  out_lhs = cp.lhs;
  // op_eq is cp.op + '=' directly from code slice
  uint32_t op_off = static_cast<uint32_t>(cp.op.p - code.p);
  out_op_eq = code.slice(op_off, op_off + cp.op.n + 1u);
  out_rhs = cp.rhs;
  return true;
}

// Match `^(\*(?:\([^;]+?\)\s*)?[^;=]+?|[A-Za-z_][A-Za-z0-9_]*\s*\[[^;]+\]|[A-Za-z_][A-Za-z0-9_]*(?:->|\.)[A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$`
// plus `!/[<>!=]=|==/.test(lhs)`
static bool match_ustore(Str code, Str& out_lhs, Str& out_rhs) {
  if (code.n < 5u || code.p[code.n - 1u] != ';') return false;
  // Find first `=` that is not `==`, `!=`, `<=`, `>=`
  int32_t eq_pos = -1;
  for (uint32_t i = 0u; i + 1u < code.n; ++i) {
    if (code.p[i] == ';') return false;
    if (code.p[i] == '=') {
      bool prev_rel = (i > 0u && (code.p[i - 1u] == '<' || code.p[i - 1u] == '>' ||
                                  code.p[i - 1u] == '!' || code.p[i - 1u] == '='));
      bool next_eq = (i + 1u < code.n && code.p[i + 1u] == '=');
      if (!prev_rel && !next_eq) { eq_pos = static_cast<int32_t>(i); break; }
    }
  }
  if (eq_pos <= 0) return false;
  Str lhs_raw = code.slice(0u, static_cast<uint32_t>(eq_pos));
  // Reject `[<>!=]=|==` in lhs
  for (uint32_t i = 0u; i + 1u < lhs_raw.n; ++i) {
    char c = lhs_raw.p[i];
    if (lhs_raw.p[i + 1u] == '=' && (c == '<' || c == '>' || c == '!' || c == '=')) return false;
  }
  Str lhs = lhs_raw.trim_end();
  if (lhs.n == 0u) return false;
  bool lhs_ok = false;
  if (lhs.p[0] == '*') {
    lhs_ok = lhs.n >= 2u;
  } else if (is_ident_start(lhs.p[0])) {
    uint32_t i = 1u;
    while (i < lhs.n && is_word(lhs.p[i])) ++i;
    uint32_t after_id = i;
    while (i < lhs.n && is_ws(lhs.p[i])) ++i;
    if (i < lhs.n && lhs.p[i] == '[' && lhs.p[lhs.n - 1u] == ']') {
      lhs_ok = true;
    } else if (after_id < lhs.n && lhs.p[after_id] == '.') {
      Str mem = lhs.slice(after_id + 1u, lhs.n);
      lhs_ok = is_ident_only(mem);
    } else if (after_id + 1u < lhs.n && lhs.p[after_id] == '-' && lhs.p[after_id + 1u] == '>') {
      Str mem = lhs.slice(after_id + 2u, lhs.n);
      lhs_ok = is_ident_only(mem);
    }
  }
  if (!lhs_ok) return false;
  uint32_t rstart = static_cast<uint32_t>(eq_pos) + 1u;
  while (rstart < code.n - 1u && is_ws(code.p[rstart])) ++rstart;
  if (rstart >= code.n - 1u) return false;
  out_lhs = lhs;
  out_rhs = code.slice(rstart, code.n - 1u);
  return true;
}

static bool has_mem_write(Str code) {
  // /^\*|^[A-Za-z_][A-Za-z0-9_]*\s*\[|->|\./
  bool lhs_like = false;
  if (code.n > 0u && code.p[0] == '*') {
    lhs_like = true;
  } else if (code.n > 0u && is_ident_start(code.p[0])) {
    uint32_t i = 1u;
    while (i < code.n && is_word(code.p[i])) ++i;
    while (i < code.n && is_ws(code.p[i])) ++i;
    if (i < code.n && code.p[i] == '[') lhs_like = true;
  }
  if (!lhs_like) {
    if (code.find_c("->") >= 0 || code.find_char('.') >= 0) lhs_like = true;
  }
  if (!lhs_like) return false;
  // /=(?!=)/.test(code.replace(/[<>!=]=|==/g, '  '))
  for (uint32_t i = 0u; i < code.n; ++i) {
    char c = code.p[i];
    if (i + 1u < code.n && code.p[i + 1u] == '=' &&
        (c == '<' || c == '>' || c == '!' || c == '=')) {
      ++i;
      continue;
    }
    if (c == '=') return true;
  }
  return false;
}

static bool is_global_only_read(Str e) {
  if (e.has_word(str_c("stack_buf"))) return false;
  for (uint32_t i = 0u; i < e.n; ++i) {
    if (e.p[i] != '&') continue;
    uint32_t j = i + 1u;
    while (j < e.n && is_ws(e.p[j])) ++j;
    if (e.slice(j, e.n).starts_with_c("global_")) {
      uint32_t k = j + 7u;
      uint32_t hs = k;
      while (k < e.n && is_hex(e.p[k])) ++k;
      if (k > hs && (k == e.n || !is_word(e.p[k]))) return true;
    }
  }
  return false;
}

static bool mem_write_conflicts(Str rhs, Str stmt_code) {
  if (!has_mem_write(stmt_code) && c_is_pure_expr(stmt_code)) return false;
  if (c_is_pure_expr(stmt_code) && is_global_only_read(rhs) && is_stack_buf_store_only(stmt_code)) {
    return false;
  }
  return true;
}

// Helper for 64->32 narrowing: `truncSafe(e)` (JS L3493-3499)
static bool is_trunc_safe(VolatileArena& a, Str e) {
  // Replace `\((?:${INT_TYPE_ALT})\)` with `' '`
  StrBuf sb{};
  for (uint32_t i = 0u; i < e.n; ) {
    if (e.p[i] == '(') {
      int32_t cl = e.find_char(')', i + 1u);
      if (cl > 0 && is_int_type_key(e.slice(i + 1u, static_cast<uint32_t>(cl)))) {
        if (!sb.push_ch(a, ' ')) return false;
        i = static_cast<uint32_t>(cl) + 1u;
        continue;
      }
    }
    if (!sb.push_ch(a, e.p[i])) return false;
    ++i;
  }
  Str t = sb.view();
  for (uint32_t i = 0u; i < t.n; ++i) {
    char c = t.p[i];
    if (c == '<' && i + 1u < t.n && t.p[i + 1u] == '<') {
      ++i; // `<<` is allowed
      continue;
    }
    if (c == '/' || c == '%' || c == '?' || c == '[' || c == '.' ||
        c == '<' || c == '>' || c == '=' || c == '!') {
      return false;
    }
    if (c == '&' && i + 1u < t.n && t.p[i + 1u] == '&') return false;
    if (c == '|' && i + 1u < t.n && t.p[i + 1u] == '|') return false;
    if (c == '-' && i + 1u < t.n && t.p[i + 1u] == '>') return false;
    if (c == '*') {
      int32_t p = static_cast<int32_t>(i) - 1;
      while (p >= 0 && is_ws(t.p[p])) --p;
      if (p < 0) return false;
      char pc = t.p[p];
      if (pc == '(' || pc == '+' || pc == '-' || pc == '*' || pc == '&' ||
          pc == '|' || pc == '^' || pc == '~' || pc == '=' || pc == ',') {
        return false;
      }
    }
    if (is_ident_start(c)) {
      uint32_t j = i + 1u;
      while (j < t.n && is_word(t.p[j])) ++j;
      uint32_t k = j;
      while (k < t.n && is_ws(t.p[k])) ++k;
      if (k < t.n && t.p[k] == '(') return false; // call
      i = j - 1u;
      continue;
    }
    if (!(is_ws(c) || is_word(c) || c == '(' || c == ')' || c == '+' || c == '-' ||
          c == '*' || c == '&' || c == '|' || c == '^' || c == '~' || c == '<')) {
      return false;
    }
  }
  return true;
}

// Match `/^\((?:uint32_t|uint32|int32_t|int32)\)/` and return unary rest
static bool rhs_truncated32(Str rhs, Str& out_rest, bool& out_is_u32) {
  Str t = rhs.trim();
  uint32_t skip = 0u;
  out_is_u32 = false;
  if (t.starts_with_c("(uint32_t)")) { skip = 10u; out_is_u32 = true; }
  else if (t.starts_with_c("(uint32)")) { skip = 8u; out_is_u32 = true; }
  else if (t.starts_with_c("(int32_t)")) { skip = 9u; }
  else if (t.starts_with_c("(int32)")) { skip = 7u; }
  else return false;
  Str rest = t.slice(skip, t.n).trim();
  if (!c_is_unary_expr(rest)) return false;
  out_rest = rest;
  return true;
}

// #10101: keep the original signed-32 assignment for source-text sums
// whose usual arithmetic conversions can make the sum unsigned or wider.
// E.g. int16_t lo = -5; int t2 = lo + 1u; t2 / 2 gives -2, not
// 2147483646. See the signed-assignment test in wasm-phase15-ida-style-full-parity.
static bool sum_needs_signed32_assignment(Str rhs, const StrMap& types) {
  Str expr = rhs.trim();
  if (expr.n > 90u) return false;
  for (uint32_t i = 0u; i < 3u && expr.n >= 2u &&
       match_paren(expr, 0u) == static_cast<int32_t>(expr.n - 1u); ++i) {
    expr = expr.slice(1u, expr.n - 1u).trim();
  }
  int32_t plus = expr.find_char('+');
  if (plus < 0) return false;
  uint32_t split = static_cast<uint32_t>(plus);
  Str left = expr.slice(0u, split).trim();
  Str right = expr.slice(split + 1u, expr.n).trim();
  const auto u32_casted_atom = [](Str operand) {
    Str inner{};
    bool is_u32 = false;
    return rhs_truncated32(operand, inner, is_u32) && is_u32 &&
           (is_ident_only(inner) || is_literal_re(inner));
  };
  const auto unsigned_literal = [](Str operand) {
    if (operand.n < 2u) return false;
    uint32_t end = operand.n;
    const bool u_last = to_lower_ch(operand.p[end - 1u]) == 'u';
    if (u_last) --end;
    // C permits U before or after L/LL, but a doubled L has one case.
    const char last = operand.p[end - 1u];
    if (last == 'l' || last == 'L') {
      --end;
      if (end > 0u && operand.p[end - 1u] == last) --end;
    }
    if (!u_last) {
      if (end == 0u || to_lower_ch(operand.p[end - 1u]) != 'u') return false;
      --end;
    }
    // A remaining suffix (for example, a repeated U) is not a digit.
    return end > 0u && is_hex(operand.p[end - 1u]) &&
           is_literal_re(operand.slice(0u, end));
  };
  // A signed long literal can also widen the expression before assignment.
  // Keep the existing signed-32 assignment before later evaluation.
  const auto signed_long_literal = [](Str operand) {
    if (operand.n < 2u) return false;
    uint32_t end = operand.n;
    const char suffix = operand.p[end - 1u];
    if (suffix != 'L' && suffix != 'l') return false;
    --end;
    if (end > 0u && operand.p[end - 1u] == suffix) --end;
    return end > 0u && is_hex(operand.p[end - 1u]) &&
           is_literal_re(operand.slice(0u, end));
  };
  // The unsuffixed decimal, hexadecimal and octal literal candidate
  // lists diverge above INT32_MAX, but none has signed int as its type.
  // We only need that boundary, not the precise wider type. Stop
  // accumulating once above it, but validate every remaining digit.
  const auto large_unsuffixed_literal = [](Str operand) {
    if (operand.n == 0u || !is_digit(operand.p[0])) return false;
    uint32_t radix = operand.p[0] == '0' ? 8u : 10u;
    uint32_t i = 0u;
    if (operand.starts_with_c("0x") || operand.starts_with_c("0X")) {
      radix = 16u;
      i = 2u;
    }
    if (i >= operand.n) return false;
    constexpr uint32_t limit = 0x7fffffffu;
    uint32_t value = 0u;
    bool above = false;
    for (; i < operand.n; ++i) {
      char c = to_lower_ch(operand.p[i]);
      uint32_t digit = is_digit(c) ? static_cast<uint32_t>(c - '0')
                       : c >= 'a' && c <= 'f' ? static_cast<uint32_t>(c - 'a') + 10u
                       : 16u;
      if (digit >= radix) return false;
      if (!above) {
        above = value > (limit - digit) / radix;
        if (!above) value = value * radix + digit;
      }
    }
    return above;
  };
  const bool left_cast = u32_casted_atom(left);
  const bool right_cast = u32_casted_atom(right);
  const auto sensitive_literal = [&](Str operand) {
    return unsigned_literal(operand) || signed_long_literal(operand) ||
           large_unsuffixed_literal(operand);
  };
  const bool left_literal = sensitive_literal(left);
  const bool right_literal = sensitive_literal(right);
  if ((left_cast && (right_cast || right_literal || is_literal_re(right))) ||
      (right_cast && (left_literal || is_literal_re(left)))) {
    return true;
  }
  // #10101: uint32_t lo=4294967290 or int64_t lo=2147483647
  // makes even "lo + 1" require the intermediate signed conversion.
  // Untyped or promoted narrow inputs alone do not prove a wide sum.
  const auto changes_domain = [&](Str operand) {
    if (!is_ident_only(operand)) return false;
    const uint32_t info = c_int_info(types.get(operand));
    return c_int_width(info) > 32u || (c_int_width(info) == 32u && !c_int_signed(info));
  };
  if (changes_domain(left) || changes_domain(right)) return true;
  Str plain{};
  if (left_cast || left_literal) plain = right;
  else if (right_cast || right_literal) plain = left;
  if (!is_ident_only(plain)) return false;
  // The decl map can omit an identifier in a grouped declaration. Do not
  // assume its type or substitute away the known signed assignment in that case.
  Str type = types.get(plain);
  // Sub-int integer types promote, and a wider integer still needs the
  // signed-32 assignment's narrowing. Do not admit known non-integers.
  return type.empty() || c_int_width(c_int_info(type)) != 0u;
}

// Count occurrences of `(<cast_list>)\s*<name>\b`
static uint32_t count_casted_ident(Str code, Str name, bool allow_signed, bool allow_unsigned, bool allow_int) {
  uint32_t cnt = 0u;
  for (uint32_t i = 0u; i < code.n; ++i) {
    if (code.p[i] != '(') continue;
    int32_t cl = code.find_char(')', i + 1u);
    if (cl < 0) continue;
    Str ty = code.slice(i + 1u, static_cast<uint32_t>(cl));
    bool ok = false;
    if (allow_unsigned && (ty.eq_c("uint32_t") || ty.eq_c("uint32"))) ok = true;
    if (allow_signed && (ty.eq_c("int32_t") || ty.eq_c("int32"))) ok = true;
    if (allow_int && ty.eq_c("int")) ok = true;
    if (!ok) continue;
    uint32_t j = static_cast<uint32_t>(cl) + 1u;
    while (j < code.n && is_ws(code.p[j])) ++j;
    if (j + name.n <= code.n && bytes_eq(code.p + j, name.p, name.n) &&
        (j + name.n == code.n || !is_word(code.p[j + name.n]))) {
      ++cnt;
      i = j + name.n - 1u;
    }
  }
  return cnt;
}

// Strip `(<cast_list>)\s*<name>\b` -> `<name>`
static Str strip_casted_ident(VolatileArena& a, Str code, Str name, bool allow_signed, bool allow_unsigned, bool allow_int) {
  StrBuf sb{};
  bool changed = false;
  for (uint32_t i = 0u; i < code.n; ) {
    if (code.p[i] == '(') {
      int32_t cl = code.find_char(')', i + 1u);
      if (cl > 0) {
        Str ty = code.slice(i + 1u, static_cast<uint32_t>(cl));
        bool ok = false;
        if (allow_unsigned && (ty.eq_c("uint32_t") || ty.eq_c("uint32"))) ok = true;
        if (allow_signed && (ty.eq_c("int32_t") || ty.eq_c("int32"))) ok = true;
        if (allow_int && ty.eq_c("int")) ok = true;
        if (ok) {
          uint32_t j = static_cast<uint32_t>(cl) + 1u;
          while (j < code.n && is_ws(code.p[j])) ++j;
          if (j + name.n <= code.n && bytes_eq(code.p + j, name.p, name.n) &&
              (j + name.n == code.n || !is_word(code.p[j + name.n]))) {
            if (!sb.push_str(a, name)) return code;
            i = j + name.n;
            changed = true;
            continue;
          }
        }
      }
    }
    if (!sb.push_ch(a, code.p[i])) return code;
    ++i;
  }
  return changed ? sb.view() : code;
}

// Replace `([(,]\s*)[^,()]*?\b${param}\s*(?=[,)])` -> `$1${narrow} ${param}`
static Str rewrite_sig_param_type(VolatileArena& a, Str sig_code, Str param, Str narrow) {
  for (uint32_t i = 0u; i < sig_code.n; ++i) {
    if (sig_code.p[i] != '(' && sig_code.p[i] != ',') continue;
    uint32_t pre_end = i + 1u;
    while (pre_end < sig_code.n && is_ws(sig_code.p[pre_end])) ++pre_end;
    // Scan until next ',' or ')' or '('
    uint32_t seg_end = pre_end;
    while (seg_end < sig_code.n && sig_code.p[seg_end] != ',' &&
           sig_code.p[seg_end] != ')' && sig_code.p[seg_end] != '(') {
      ++seg_end;
    }
    if (seg_end >= sig_code.n || (sig_code.p[seg_end] != ',' && sig_code.p[seg_end] != ')')) continue;
    uint32_t t_end = seg_end;
    while (t_end > pre_end && is_ws(sig_code.p[t_end - 1u])) --t_end;
    if (t_end >= pre_end + param.n &&
        bytes_eq(sig_code.p + (t_end - param.n), param.p, param.n) &&
        (t_end - param.n == pre_end || !is_word(sig_code.p[t_end - param.n - 1u]))) {
      StrBuf sb{};
      if (!sb.push_str(a, sig_code.slice(0u, pre_end)) ||
          !sb.push_str(a, narrow) || !sb.push_ch(a, ' ') ||
          !sb.push_str(a, param) ||
          !sb.push_str(a, sig_code.slice(seg_end, sig_code.n))) {
        return sig_code;
      }
      return sb.view();
    }
  }
  return sig_code;
}

// Inverted index: ident -> list of indices into `rs`
struct IdIndex {
  struct Entry {
    Str key;
    AVec<uint32_t> list;
  };
  AVec<Entry> entries;

  int32_t find(Str key) const {
    for (uint32_t i = 0u; i < entries.len; ++i) {
      if (entries[i].key.eq(key)) return static_cast<int32_t>(i);
    }
    return -1;
  }

  bool add_hit(VolatileArena& a, Str key, uint32_t idx) {
    int32_t pos = find(key);
    if (pos < 0) {
      Entry e{};
      e.key = key;
      if (!e.list.push(a, idx)) return false;
      return entries.push(a, e);
    }
    AVec<uint32_t>& lst = entries[static_cast<uint32_t>(pos)].list;
    for (uint32_t i = 0u; i < lst.len; ++i) {
      if (lst[i] == idx) return true;
    }
    return lst.push(a, idx);
  }
};

struct OptState {
  StyleCtx& ctx;
  StyleRec& sig_rec;
  SigInfo& sig;
  AVec<StyleRec>& body;
  AVec<DeclEntry> decls;
  AVec<Str> decl_reg_cmt;
  StrMap types;
  StrMap forward_returns;
  StrMap forward_arrays;
  bool guarded_forward_scope = false;
  StrSet float_names;
  StrSet addr_taken_set;
  StrSet pinned;
  StrSet no_entry_vars;

  OptState(StyleCtx& c, StyleRec& sr, SigInfo& s, AVec<StyleRec>& b)
      : ctx(c), sig_rec(sr), sig(s), body(b) {}

  int32_t find_decl(Str name) const {
    for (uint32_t i = 0u; i < decls.len; ++i) {
      if (decls[i].name.eq(name)) return static_cast<int32_t>(i);
    }
    return -1;
  }

  bool is_decl_rec_id(uint32_t rec_id) const {
    for (uint32_t i = 0u; i < decls.len; ++i) {
      if (decls[i].rec_id == rec_id) return true;
    }
    return false;
  }

  int32_t find_body_by_rec_id(uint32_t rec_id) const {
    for (uint32_t i = 0u; i < body.len; ++i) {
      if (body[i].rec_id == rec_id) return static_cast<int32_t>(i);
    }
    return -1;
  }

  bool is_local(Str name) const {
    int32_t di = find_decl(name);
    return di >= 0 && !decls[static_cast<uint32_t>(di)].removed;
  }

  bool set_type(Str name, Str ty) {
    if (!types.set(ctx.a, name, ty)) { ctx.oom = true; return false; }
    if (is_float_type(ty)) {
      if (!float_names.add(ctx.a, name)) { ctx.oom = true; return false; }
    } else {
      float_names.remove(name);
    }
    return true;
  }

  void collect_live_idxs(AVec<uint32_t>& out) {
    out.len = 0u;
    for (uint32_t i = 0u; i < body.len; ++i) {
      if (!body[i].removed() && !body[i].blank()) {
        if (!out.push(ctx.a, i)) { ctx.oom = true; return; }
      }
    }
  }

  void collect_stmt_idxs(AVec<uint32_t>& out) {
    out.len = 0u;
    for (uint32_t i = 0u; i < body.len; ++i) {
      if (!body[i].removed() && !body[i].blank() && !is_decl_rec_id(body[i].rec_id)) {
        if (!out.push(ctx.a, i)) { ctx.oom = true; return; }
      }
    }
  }

  uint32_t occurrences(Str name, uint32_t except_rec_id = 0u) const {
    uint32_t n = 0u;
    for (uint32_t i = 0u; i < body.len; ++i) {
      const StyleRec& r = body[i];
      if (r.removed() || r.blank() || r.rec_id == except_rec_id) continue;
      n += c_count_ident(r.code, name);
    }
    return n;
  }

  bool is_written(Str name) const {
    for (uint32_t i = 0u; i < body.len; ++i) {
      const StyleRec& r = body[i];
      if (r.removed() || r.blank() || is_decl_rec_id(r.rec_id)) continue;
      if (c_writes_anywhere(r.code, name)) return true;
    }
    return false;
  }

  void remove_decl(Str name) {
    int32_t di = find_decl(name);
    if (di < 0) return;
    DeclEntry& d = decls[static_cast<uint32_t>(di)];
    if (d.removed) return;
    d.removed = true;
    int32_t bi = find_body_by_rec_id(d.rec_id);
    if (bi >= 0) body[static_cast<uint32_t>(bi)].set_removed(true);
  }

  void refresh_addr_taken() {
    addr_taken_set.clear();
    for (uint32_t i = 0u; i < body.len; ++i) {
      const StyleRec& r = body[i];
      if (r.removed() || r.blank() || r.code.find_char('&') < 0) continue;
      Str c = r.code;
      for (uint32_t k = 0u; k < c.n; ++k) {
        if (c.p[k] != '&') continue;
        if (k + 1u < c.n && (c.p[k + 1u] == '&' || c.p[k + 1u] == '=')) { ++k; continue; }
        if (k > 0u && c.p[k - 1u] == '&') continue;
        uint32_t j = k + 1u;
        while (j < c.n && (is_ws(c.p[j]) || c.p[j] == '(')) ++j;
        if (j < c.n && is_ident_start(c.p[j])) {
          uint32_t s = j;
          ++j;
          while (j < c.n && is_word(c.p[j])) ++j;
          if (!addr_taken_set.add(ctx.a, c.slice(s, j))) { ctx.oom = true; return; }
        }
      }
    }
    // REG-IDA-DECL-INIT-READ: `t2 = frame.x; hex_s *s_t2 = t2; f(t2);` became
    // `hex_s *s_t2 = t2; f(frame.x);` with t2 never set. The statement passes
    // do not see a declaration's initializer, so a local that one reads must
    // keep its assignments.
    for (uint32_t i = 0u; i < decls.len; ++i) {
      if (decls[i].removed || decls[i].init.n == 0u) continue;
      const int32_t bi = find_body_by_rec_id(decls[i].rec_id);
      if (bi < 0) continue;
      if (!add_decl_init_reads(ctx, body[static_cast<uint32_t>(bi)].code, decls[i].name, addr_taken_set,
                               [&](Str id) { return find_decl(id) >= 0; })) return;
    }
  }

  // C6-006: the same barrier applies to copy propagation, both pre-call
  // store passes and narrowing. No one of them may consume a volatile read.
  bool protected_local(Str name) const { return addr_taken_set.has(name) || pinned.has(name); }

  // C6-003 (tests/decompiler/part3-c6.test.mjs): v=1; v<<40 needs
  // uint64_t before the shift. Apply the assignment's exact conversion
  // before substitution, including truncation for uint8_t v=300.
  Str typed_constant(Str name, Str rhs) {
    Str type = types.get(name);
    if (!c_int_info(type)) return {};
    if (rhs.n <= 9u) {
      bool decimal = true;
      for (uint32_t i = 0u; i < rhs.n; ++i) decimal &= is_digit(rhs.p[i]);
      if (decimal && c_same_type(type, str_c("int"))) return rhs;
    }
    uint32_t pos = 0;
    if (consume_int_type_cast(rhs, pos) &&
        type.eq(rhs.slice(1u, static_cast<uint32_t>(rhs.find_char(')'))))) return rhs;
    StrBuf out{};
    if (!out.push_c(ctx.a, "((") || !out.push_str(ctx.a, type) ||
        !out.push_ch(ctx.a, ')') || !out.push_str(ctx.a, rhs) || !out.push_ch(ctx.a, ')')) {
      ctx.oom = true;
      return {};
    }
    return out.view();
  }

  // C6-003 (tests/decompiler/ida-style.test.mjs, classify and loop_while):
  // expose (1 + 1ULL) and (0x6667 & 0xFFFFULL) to the existing folder.
  // Inside this complete pair the ULL operand already converts a positive
  // int literal to the same unsigned 64-bit value. A shift would not.
  Str expose_literal_pairs(Str code) {
    if (code.find_c("ULL)") < 0) return code;
    auto small_literal = [&](uint32_t& pos) {
      bool hex = code.slice(pos, code.n).starts_with_c("0x");
      if (hex) pos += 2u;
      else if (pos >= code.n || code.p[pos] == '0') return false;
      uint32_t start = pos;
      while (pos < code.n && (hex ? is_hex(code.p[pos]) : is_digit(code.p[pos]))) ++pos;
      return pos > start && pos - start <= (hex ? 7u : 9u);
    };
    StrBuf out{};
    uint32_t start = 0u;
    for (uint32_t i = 0u; i + 3u < code.n; ++i) {
      if (code.p[i] != '(') continue;
      Str tail = code.slice(i, code.n);
      uint32_t p = i;
      if (tail.starts_with_c("(((uint64)")) p += 10u;
      else if (tail.starts_with_c("(((uint64_t)")) p += 12u;
      else continue;
      uint32_t digits = p;
      if (!small_literal(p) || p + 4u >= code.n || code.p[p] != ')' ||
          code.p[p + 1u] != ' ' || code.p[p + 3u] != ' ') continue;
      char op = code.p[p + 2u];
      if (op != '+' && op != '-' && op != '&' && op != '|' && op != '^') continue;
      uint32_t q = p + 4u;
      if (!small_literal(q) || !code.slice(q, code.n).starts_with_c("ULL)")) continue;
      if (!out.push_str(ctx.a, code.slice(start, i + 1u)) ||
          !out.push_str(ctx.a, code.slice(digits, p))) { ctx.oom = true; return code; }
      start = p + 1u;
      i = q;
    }
    if (!start || !out.push_str(ctx.a, code.slice(start, code.n))) return code;
    return out.view();
  }

  bool is_simple_stmt(const StyleRec& r) const {
    if (r.blank()) return false;
    Str c = r.code;
    if (c.n == 0u || c.p[c.n - 1u] != ';') return false;
    if (c.find_char(';') != static_cast<int32_t>(c.n - 1u)) return false;
    if (c.find_char('{') >= 0 || c.find_char('}') >= 0) return false;
    if (is_decl_rec_id(r.rec_id)) return false;
    if (is_label_code(c) || is_braceless_head(c)) return false;
    if (starts_with_word_c(c, "goto") || starts_with_word_c(c, "break") ||
        starts_with_word_c(c, "continue") || starts_with_word_c(c, "case") ||
        starts_with_word_c(c, "default")) {
      return false;
    }
    return true;
  }

  Str writes_of(const StyleRec& r) const {
    AssignPair a = c_parse_assign(r.code);
    if (a.valid) return a.lhs;
    CompoundPair cp = parse_compound(r.code);
    if (cp.valid) return cp.lhs;
    return {nullptr, 0u};
  }

  // ---- Liveness / dead analysis (JS L2711-2885) ----

  int32_t skip_block(const AVec<uint32_t>& rs, uint32_t h) const {
    int32_t ind = body[rs[h]].indent;
    for (uint32_t k = h + 1u; k < rs.len; ++k) {
      const StyleRec& n = body[rs[k]];
      if (n.indent > ind) continue;
      if (n.indent < ind) return -1;
      if (is_close_else_open(n.code)) continue;
      if (n.code.n > 0u && n.code.p[0] == '}') return static_cast<int32_t>(k + 1u);
      return -1;
    }
    return -1;
  }

  int32_t opener_of(const AVec<uint32_t>& rs, uint32_t c) const {
    int32_t target_ind = body[rs[c]].indent;
    for (int32_t k = static_cast<int32_t>(c) - 1; k >= 0; --k) {
      const StyleRec& rk = body[rs[static_cast<uint32_t>(k)]];
      if (rk.indent == target_ind && rk.code.n > 0u && rk.code.p[rk.code.n - 1u] == '{') {
        return k;
      }
    }
    return -1;
  }

  bool mentions(const AVec<uint32_t>& rs, uint32_t from, uint32_t to, Str name) const {
    for (uint32_t k = from; k < to; ++k) {
      if (c_count_ident(body[rs[k]].code, name) > 0u) return true;
    }
    return false;
  }

  bool has_control_flow(const AVec<uint32_t>& rs) const {
    for (uint32_t k = 0u; k < rs.len; ++k) {
      Str c = body[rs[k]].code;
      if (is_label_code(c) || starts_with_word_c(c, "goto") || c.has_word(str_c("switch"))) {
        return true;
      }
    }
    return false;
  }

  bool dead_in_straight_line(const AVec<uint32_t>& rs, uint32_t idx, Str name) const {
    int32_t ind = body[rs[idx]].indent;
    for (uint32_t k = idx + 1u; k < rs.len; ++k) {
      const StyleRec& n = body[rs[k]];
      if (n.removed() || n.blank()) continue;
      if (n.indent != ind) return false;
      if (is_label_code(n.code) || is_case_or_default(n.code)) return false;
      if (style_hidden_entry(ctx, body) && may_reach_hidden_entry(n.code)) return false;
      if (starts_with_word_c(n.code, "return")) return c_count_ident(n.code, name) == 0u;
      if (!is_simple_stmt(n)) return false;
      AssignPair a = c_parse_assign(n.code);
      if (a.valid && a.lhs.eq(name)) return c_count_ident(a.rhs, name) == 0u;
      if (c_count_ident(n.code, name) > 0u) return false;
    }
    return ind == ctx.body_indent;
  }

  struct VisSet {
    uint32_t items[16];
    uint32_t len = 0u;
    bool has(uint32_t v) const {
      for (uint32_t i = 0u; i < len; ++i) if (items[i] == v) return true;
      return false;
    }
    void add(uint32_t v) {
      if (!has(v) && len < 16u) items[len++] = v;
    }
  };

  bool dead_at_loop_exit(const AVec<uint32_t>& rs, uint32_t idx, Str name,
                         uint32_t depth, const VisSet& visiting) const {
    if (ctx.reexecutable() || depth > 8u) return false;
    int32_t ind = body[rs[idx]].indent;
    for (int32_t k = static_cast<int32_t>(idx) - 1; k >= 0; --k) {
      const StyleRec& h = body[rs[static_cast<uint32_t>(k)]];
      if (h.indent >= ind) continue;
      ind = h.indent;
      if (is_opt_close_else_or_if(h.code)) continue;
      if (!is_loop_open(h.code)) return false;
      int32_t end = skip_block(rs, static_cast<uint32_t>(k));
      if (end < 0) return false;
      return scan_dead(rs, static_cast<uint32_t>(end), h.indent, name, depth + 1u, visiting);
    }
    return false;
  }

  bool block_leaves_dead(const AVec<uint32_t>& rs, uint32_t j, uint32_t end,
                         Str name, uint32_t depth, const VisSet& visiting) const {
    if (ctx.reexecutable()) {
      for (uint32_t b = j; b < end; ++b) {
        Str c = body[rs[b]].code;
        if (c.has_word(str_c("continue")) || c.has_word(str_c("break")) || c.has_word(str_c("goto"))) {
          return false;
        }
      }
      return true;
    }
    for (uint32_t b = j + 1u; b < end; ++b) {
      Str bc = body[rs[b]].code;
      if (is_continue_stmt(bc) || starts_with_word_c(bc, "goto")) return false;
      if (!is_break_stmt(bc)) continue;
      bool inner = false;
      for (int32_t k = static_cast<int32_t>(b) - 1; k >= static_cast<int32_t>(j); --k) {
        uint32_t uk = static_cast<uint32_t>(k);
        if (body[rs[uk]].indent < body[rs[b]].indent &&
            is_opt_close_loop_or_switch_open(body[rs[uk]].code) &&
            skip_block(rs, uk) > static_cast<int32_t>(b)) {
          inner = true;
          break;
        }
      }
      if (inner) continue;
      if (!dead_at_loop_exit(rs, j, name, depth, visiting)) return false;
    }
    return true;
  }

  bool scan_dead(const AVec<uint32_t>& rs, uint32_t j, int32_t ind,
                 Str name, uint32_t depth, const VisSet& visiting) const {
    if (depth > 12u || style_hidden_entry(ctx, body)) return false;
    while (j < rs.len) {
      const StyleRec& n = body[rs[j]];
      if (n.indent < ind) {
        if (n.code.eq_c("}")) {
          int32_t op_idx = opener_of(rs, j);
          if (op_idx >= 0 && is_opt_close_else_or_if(body[rs[static_cast<uint32_t>(op_idx)]].code)) {
            ind = n.indent;
            ++j;
            continue;
          }
          Str wm_cond{};
          if (op_idx < 0 || !match_while_open(body[rs[static_cast<uint32_t>(op_idx)]].code, wm_cond) ||
              c_count_ident(wm_cond, name) > 0u) {
            return false;
          }
          uint32_t h = static_cast<uint32_t>(op_idx);
          if (visiting.has(h)) return true;
          VisSet seen = visiting;
          seen.add(h);
          if (!scan_dead(rs, h + 1u, body[rs[h]].indent + 1, name, depth + 1u, seen)) return false;
          if (wm_cond.trim().eq_c("1")) return true;
          ind = n.indent;
          ++j;
          continue;
        }
        if (is_close_else_open(n.code)) {
          int32_t end = skip_block(rs, j);
          if (end < 0) return false;
          ind = n.indent;
          j = static_cast<uint32_t>(end);
          continue;
        }
        Str dw_cond{};
        if (match_do_while_close(n.code, dw_cond) && c_count_ident(dw_cond, name) == 0u) {
          int32_t k = static_cast<int32_t>(j) - 1;
          while (k >= 0 && !(body[rs[static_cast<uint32_t>(k)]].indent == n.indent &&
                             is_do_open(body[rs[static_cast<uint32_t>(k)]].code))) {
            --k;
          }
          if (k < 0) return false;
          bool fresh = false;
          for (uint32_t b = static_cast<uint32_t>(k) + 1u; b < j; ++b) {
            const StyleRec& x = body[rs[b]];
            if (c_count_ident(x.code, name) == 0u) continue;
            AssignPair xa = c_parse_assign(x.code);
            fresh = (x.indent == n.indent + 1 && is_simple_stmt(x) &&
                     xa.valid && xa.lhs.eq(name) && c_count_ident(xa.rhs, name) == 0u);
            break;
          }
          if (!fresh) return false;
          ind = n.indent;
          ++j;
          continue;
        }
        return false;
      }
      if (n.indent > ind) return false;
      if (starts_with_word_c(n.code, "return")) return c_count_ident(n.code, name) == 0u;
      if (is_break_stmt(n.code)) return dead_at_loop_exit(rs, j, name, depth, visiting);
      if (n.code.n > 0u && n.code.p[n.code.n - 1u] == '{') {
        int32_t end = skip_block(rs, j);
        if (end < 0 || mentions(rs, j, static_cast<uint32_t>(end), name)) return false;
        if (!block_leaves_dead(rs, j, static_cast<uint32_t>(end), name, depth, visiting)) return false;
        j = static_cast<uint32_t>(end);
        continue;
      }
      if (!is_simple_stmt(n)) return false;
      AssignPair a = c_parse_assign(n.code);
      if (a.valid && a.lhs.eq(name)) return c_count_ident(a.rhs, name) == 0u;
      if (c_count_ident(n.code, name) > 0u) return false;
      ++j;
    }
    return true;
  }

  bool dead_after(const AVec<uint32_t>& rs, uint32_t idx, Str name,
                  uint32_t def_rec_id = 0u, uint32_t depth = 0u,
                  int8_t cached_cf = -1) const {
    if (dead_in_straight_line(rs, idx, name)) return true;
    uint32_t cur_rec_id = body[rs[idx]].rec_id;
    bool any_other = false;
    for (uint32_t k = 0u; k < rs.len; ++k) {
      const StyleRec& x = body[rs[k]];
      if (x.removed() || x.rec_id == cur_rec_id || (def_rec_id != 0u && x.rec_id == def_rec_id)) continue;
      if (c_count_ident(x.code, name) > 0u) { any_other = true; break; }
    }
    if (!any_other) return true;
    bool cf = (cached_cf >= 0) ? (cached_cf != 0) : has_control_flow(rs);
    if (cf || style_hidden_entry(ctx, body)) return false;
    VisSet empty{};
    return scan_dead(rs, idx + 1u, body[rs[idx]].indent, name, depth, empty);
  }

  // ---- Pass 4: mergeParameterCopies (JS L2620-2663) ----

  bool merge_parameter_copies() {
    bool changed = false;
    AVec<uint32_t> rs{};
    for (uint32_t di = 0u; di < decls.len; ++di) {
      if (ctx.check_oom()) return changed;
      DeclEntry& d = decls[di];
      if (d.removed || !d.has_init || !sig.params.has(d.init)) continue;
      Str name = d.name;
      Str param = d.init;
      if (!c_same_type(sig.params.get(param), d.type) || is_written(param) || protected_local(name)) continue;
      uint32_t others = occurrences(param, d.rec_id);

      collect_stmt_idxs(rs);
      if (ctx.check_oom()) return changed;
      bool keeps_meaning = true;
      for (uint32_t ri = 0u; ri < rs.len; ++ri) {
        const StyleRec& r = body[rs[ri]];
        if (!c_writes_anywhere(r.code, name)) continue;
        if (!writes_of(r).eq(name)) { keeps_meaning = false; break; }
        AssignPair a = c_parse_assign(r.code);
        if (a.valid && (is_literal_re(a.rhs) || c_bare_call(a.rhs).n > 0u)) {
          keeps_meaning = false;
          break;
        }
      }
      if (others == 0u && keeps_meaning) {
        for (uint32_t bi = 0u; bi < body.len; ++bi) {
          StyleRec& r = body[bi];
          if (r.removed() || r.blank() || r.rec_id == d.rec_id) continue;
          r.code = c_replace_ident_one(ctx.a, r.code, name, param);
        }
        remove_decl(name);
        changed = true;
        continue;
      }

      bool written = false;
      for (uint32_t ri = 0u; ri < rs.len; ++ri) {
        StyleRec& r = body[rs[ri]];
        if (is_label_code(r.code) || starts_with_word_c(r.code, "goto")) break;
        // /^(?:\}\s*)?(?:do|while|for|switch)\b/
        uint32_t off = 0u;
        if (r.code.n > 0u && r.code.p[0] == '}') {
          off = 1u;
          while (off < r.code.n && is_ws(r.code.p[off])) ++off;
        }
        Str rest = r.code.slice(off, r.code.n);
        if (starts_with_word_c(rest, "do") || starts_with_word_c(rest, "while") ||
            starts_with_word_c(rest, "for") || starts_with_word_c(rest, "switch")) {
          break;
        }
        AssignPair a = c_parse_assign(r.code);
        if (a.valid) {
          Str nrhs = c_replace_ident_one(ctx.a, a.rhs, name, param);
          Str next = build_assign(ctx.a, a.lhs, nrhs);
          if (next.n > 0u && !next.eq(r.code)) { r.code = next; changed = true; }
          if (a.lhs.eq(name)) { written = (r.indent == ctx.body_indent); break; }
        } else {
          // Check `parseCompound(r.code) || writesAnywhere(r.code, name) || /[{}]/.test(r.code.replace(/^\}\s*|\s*\{$/g, ''))`
          Str mid = r.code;
          if (mid.n > 0u && mid.p[0] == '}') {
            mid = mid.slice(1u, mid.n).trim_start();
          }
          if (mid.n > 0u && mid.p[mid.n - 1u] == '{') {
            mid = mid.slice(0u, mid.n - 1u).trim_end();
          }
          if (parse_compound(r.code).valid || c_writes_anywhere(r.code, name) ||
              mid.find_char('{') >= 0 || mid.find_char('}') >= 0) {
            break;
          }
          Str next = c_replace_ident_one(ctx.a, r.code, name, param);
          if (!next.eq(r.code)) { r.code = next; changed = true; }
        }
      }
      if (written) {
        d.has_init = false;
        d.init = {nullptr, 0u};
        int32_t bi = find_body_by_rec_id(d.rec_id);
        if (bi >= 0) {
          Str dc = build_decl_no_init(ctx.a, d.type, name);
          if (dc.n > 0u) body[static_cast<uint32_t>(bi)].code = dc;
        }
        changed = true;
      }
    }
    return changed;
  }

  // ---- foldCalleeSaved (JS L2666-2708) ----

  bool fold_callee_saved() {
    bool has_cand = false;
    for (uint32_t di = 0u; di < decls.len; ++di) {
      if (!decls[di].removed && is_local_slot_name(decls[di].name)) { has_cand = true; break; }
    }
    if (!has_cand) return false;
    AVec<uint32_t> rs{};
    collect_stmt_idxs(rs);
    if (ctx.check_oom()) return false;
    for (uint32_t i = 0u; i < rs.len; ++i) {
      if (is_label_code(body[rs[i]].code)) return false;
    }
    bool changed = false;
    for (uint32_t di = 0u; di < decls.len; ++di) {
      if (ctx.check_oom()) return changed;
      DeclEntry& d = decls[di];
      if (d.removed || pinned.has(d.name) || !is_local_slot_name(d.name)) continue;
      Str slot = d.name;
      AVec<uint32_t> uses{};
      int32_t save_rs_idx = -1;
      uint32_t save_cnt = 0u;
      for (uint32_t ri = 0u; ri < rs.len; ++ri) {
        const StyleRec& r = body[rs[ri]];
        if (c_count_ident(r.code, slot) > 0u) {
          if (!uses.push(ctx.a, ri)) { ctx.oom = true; return changed; }
          AssignPair a = c_parse_assign(r.code);
          if (a.valid && a.lhs.eq(slot)) {
            save_rs_idx = static_cast<int32_t>(ri);
            ++save_cnt;
          }
        }
      }
      if (save_cnt != 1u || save_rs_idx < 0) continue;
      uint32_t save_idx = static_cast<uint32_t>(save_rs_idx);
      AssignPair save_a = c_parse_assign(body[rs[save_idx]].code);
      Str reg = save_a.rhs;
      if (!is_callee_saved_reg(reg) || !is_local(reg) || pinned.has(reg)) continue;

      bool all_restores = true;
      for (uint32_t ui = 0u; ui < uses.len; ++ui) {
        if (uses[ui] == save_idx) continue;
        AssignPair ra = c_parse_assign(body[rs[uses[ui]]].code);
        if (!ra.valid || !ra.lhs.eq(reg) || !ra.rhs.eq(slot)) { all_restores = false; break; }
      }
      if (!all_restores) continue;
      if (body[rs[save_idx]].indent != ctx.body_indent) continue;

      bool reg_written_before = false;
      for (uint32_t k = 0u; k < save_idx; ++k) {
        if (c_writes_anywhere(body[rs[k]].code, reg)) { reg_written_before = true; break; }
      }
      if (reg_written_before) continue;

      bool safe = true;
      for (uint32_t ui = 0u; ui < uses.len; ++ui) {
        if (uses[ui] == save_idx) continue;
        uint32_t r_idx = uses[ui];
        int32_t r_ind = body[rs[r_idx]].indent;
        bool reached_ret = false;
        for (uint32_t j = r_idx + 1u; j < rs.len; ++j) {
          const StyleRec& n = body[rs[j]];
          if (n.indent != r_ind) { safe = false; break; }
          if (starts_with_word_c(n.code, "return")) {
            if (c_count_ident(n.code, reg) != 0u) safe = false;
            reached_ret = true;
            break;
          }
          if (!is_simple_stmt(n)) { safe = false; break; }
          AssignPair na = c_parse_assign(n.code);
          Str check_str = na.valid ? na.rhs : n.code;
          if (c_count_ident(check_str, reg) > 0u) { safe = false; break; }
        }
        if (!safe || !reached_ret) { safe = false; break; }
      }
      if (!safe) continue;

      body[rs[save_idx]].set_removed(true);
      for (uint32_t ui = 0u; ui < uses.len; ++ui) {
        if (uses[ui] != save_idx) body[rs[uses[ui]]].set_removed(true);
      }
      remove_decl(slot);
      changed = true;
    }
    return changed;
  }

  // ---- propagateConstants (JS L2890-2939) ----

  bool propagate_constants() {
    bool changed = false;
    AVec<uint32_t> rs{};
    collect_stmt_idxs(rs);
    if (ctx.check_oom()) return false;
    int8_t cf_cache = has_control_flow(rs) ? 1 : 0;

    for (uint32_t i = 0u; i < rs.len; ++i) {
      if (ctx.over_budget_step(body.len) || ctx.check_oom()) break;
      StyleRec& r = body[rs[i]];
      if (r.removed() || !is_simple_stmt(r)) continue;
      if (i > 0u && is_braceless_head(body[rs[i - 1u]].code)) continue;
      AssignPair a = c_parse_assign(r.code);
      if (!a.valid || !is_local(a.lhs) || !is_const_rhs_re(a.rhs) || protected_local(a.lhs)) continue;
      Str v = a.lhs;
      Str value = typed_constant(v, a.rhs);
      if (!value.n) continue;
      Str repl = paren_expr(ctx.a, value);
      if (ctx.check_oom()) return changed;
      bool replaced = false;
      bool overwritten = false;
      uint32_t last = i;
      for (uint32_t j = i + 1u; j < rs.len; ++j) {
        StyleRec& n = body[rs[j]];
        if (n.removed()) continue;
        if (n.indent != r.indent || !is_simple_stmt(n)) {
          Str kw{}, cond{};
          if (!ctx.reexecutable() && n.indent == r.indent && match_if_or_switch_open(n.code, kw, cond) &&
              c_count_ident(n.code, v) > 0u && !c_writes_anywhere(n.code, v)) {
            Str ncond = c_replace_ident_one(ctx.a, cond, v, repl);
            if (ctx.check_oom()) return changed;
            StrBuf sb{};
            if (sb.push_str(ctx.a, kw) && sb.push_c(ctx.a, " (") &&
                sb.push_str(ctx.a, ncond) && sb.push_c(ctx.a, ") {")) {
              n.code = sb.view();
              replaced = true;
              last = j;
              int32_t end = skip_block(rs, j);
              VisSet empty{};
              if (end >= 0 && !mentions(rs, j + 1u, static_cast<uint32_t>(end), v) &&
                  block_leaves_dead(rs, j, static_cast<uint32_t>(end), v, 0u, empty) &&
                  scan_dead(rs, static_cast<uint32_t>(end), n.indent, v, 0u, empty)) {
                overwritten = true;
              }
            }
          }
          break;
        }
        AssignPair na = c_parse_assign(n.code);
        if (na.valid && na.lhs.eq(v)) {
          if (c_count_ident(na.rhs, v) > 0u) {
            Str nrhs = c_replace_ident_one(ctx.a, na.rhs, v, repl);
            if (ctx.check_oom()) return changed;
            Str nc = build_assign(ctx.a, v, nrhs);
            if (ctx.check_oom()) return changed;
            if (nc.n > 0u) { n.code = nc; replaced = true; }
          }
          overwritten = true;
          last = j;
          break;
        }
        if (c_writes_anywhere(n.code, v)) break;
        if (c_count_ident(n.code, v) > 0u) {
          n.code = c_replace_ident_one(ctx.a, n.code, v, repl);
          if (ctx.check_oom()) return changed;
          replaced = true;
          last = j;
        }
      }
      if (!replaced) continue;
      if (ctx.check_oom()) return changed;
      changed = true;
      if (overwritten || dead_after(rs, last, v, r.rec_id, 0u, cf_cache)) {
        if (ctx.check_oom()) return changed;
        r.set_removed(true);
      }
    }
    return changed;
  }

  // ---- propagateStraightLineCopies (JS L2944-3006) ----

  bool propagate_straight_line_copies() {
    if (ctx.over_budget(body.len)) return false;
    bool changed = false;
    AVec<uint32_t> rs{};
    collect_stmt_idxs(rs);
    if (ctx.check_oom()) return false;
    int8_t cf_cache = has_control_flow(rs) ? 1 : 0;

    struct PendingEdit {
      uint32_t body_idx;
      Str code;
    };

    for (uint32_t i = 0u; i < rs.len; ++i) {
      if (ctx.check_oom()) break;
      StyleRec& r = body[rs[i]];
      if (r.removed() || !is_simple_stmt(r)) continue;
      if (i > 0u && is_braceless_head(body[rs[i - 1u]].code)) continue;
      AssignPair a = c_parse_assign(r.code);
      if (!a.valid || !is_local(a.lhs) || !is_ident_only(a.rhs)) continue;
      Str v = a.lhs;
      Str w = a.rhs;
      if (v.eq(w) || !(is_local(w) || sig.params.has(w)) || protected_local(v) || protected_local(w)) continue;
      if (!c_same_type(types.get(w), types.get(v))) continue;

      AVec<PendingEdit> edits{};
      bool overwritten = false;
      uint32_t last = i;
      for (uint32_t j = i + 1u; j < rs.len; ++j) {
        const StyleRec& n = body[rs[j]];
        if (n.removed()) continue;
        if (n.indent != r.indent || !is_simple_stmt(n)) {
          Str kw{}, cond{};
          if (!ctx.reexecutable() && n.indent == r.indent && match_if_or_switch_open(n.code, kw, cond) &&
              c_count_ident(n.code, v) > 0u && !c_writes_anywhere(n.code, v) && !c_writes_anywhere(n.code, w)) {
            Str ncond = c_replace_ident_one(ctx.a, cond, v, w);
            StrBuf sb{};
            if (sb.push_str(ctx.a, kw) && sb.push_c(ctx.a, " (") &&
                sb.push_str(ctx.a, ncond) && sb.push_c(ctx.a, ") {")) {
              if (!edits.push(ctx.a, PendingEdit{rs[j], sb.view()})) { ctx.oom = true; return changed; }
              last = j;
              int32_t end = skip_block(rs, j);
              VisSet empty{};
              if (end >= 0 && !mentions(rs, j + 1u, static_cast<uint32_t>(end), v) &&
                  block_leaves_dead(rs, j, static_cast<uint32_t>(end), v, 0u, empty) &&
                  scan_dead(rs, static_cast<uint32_t>(end), n.indent, v, 0u, empty)) {
                overwritten = true;
              }
            }
          }
          break;
        }
        AssignPair na = c_parse_assign(n.code);
        if (na.valid && na.lhs.eq(v)) {
          if (c_count_ident(na.rhs, v) > 0u) {
            Str nrhs = c_replace_ident_one(ctx.a, na.rhs, v, w);
            Str nc = build_assign(ctx.a, v, nrhs);
            if (nc.n > 0u && !edits.push(ctx.a, PendingEdit{rs[j], nc})) { ctx.oom = true; return changed; }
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
              Str nrhs = c_replace_ident_one(ctx.a, na.rhs, v, w);
              Str nc = build_assign(ctx.a, w, nrhs);
              if (nc.n > 0u && !edits.push(ctx.a, PendingEdit{rs[j], nc})) { ctx.oom = true; return changed; }
              last = j;
            }
            break;
          }
          Str nc = c_replace_ident_one(ctx.a, n.code, v, w);
          if (!edits.push(ctx.a, PendingEdit{rs[j], nc})) { ctx.oom = true; return changed; }
          last = j;
        }
        if (writes_w) break;
      }
      if (edits.len == 0u) continue;
      if (!(overwritten || dead_after(rs, last, v, r.rec_id, 0u, cf_cache))) continue;
      for (uint32_t ei = 0u; ei < edits.len; ++ei) {
        body[edits[ei].body_idx].code = edits[ei].code;
      }
      r.set_removed(true);
      changed = true;
    }
    return changed;
  }

  // ---- recoverDivisions (JS L3010-3075) ----

  bool recover_divisions() {
    bool changed = false;
    AVec<uint32_t> rs{};
    collect_stmt_idxs(rs);
    if (ctx.check_oom()) return false;

    for (uint32_t i = 0u; i < rs.len; ++i) {
      if (ctx.over_budget_step(body.len) || ctx.check_oom()) break;
      StyleRec& b = body[rs[i]];
      if (b.removed() || !is_simple_stmt(b)) continue;
      AssignPair ba = c_parse_assign(b.code);
      bool is_ret = false;
      Str ret_rhs{};
      if (!ba.valid) {
        if (!match_return_expr(b.code, ret_rhs)) continue;
        is_ret = true;
      }
      Str expr = is_ret ? ret_rhs : ba.rhs;

      uint32_t start = i;
      while (start > 0u && body[rs[start - 1u]].indent == b.indent &&
             is_simple_stmt(body[rs[start - 1u]])) {
        --start;
      }
      bool has_mul = (expr.find_char('*') >= 0);
      bool has_shr = (expr.find_c(">>") >= 0);
      if (!has_mul || !has_shr) {
        for (uint32_t k = start; k < i; ++k) {
          if (body[rs[k]].removed()) continue;
          if (!has_mul && body[rs[k]].code.find_char('*') >= 0) has_mul = true;
          if (!has_shr && body[rs[k]].code.find_c(">>") >= 0) has_shr = true;
          if (has_mul && has_shr) break;
        }
        if (!has_mul || !has_shr) continue;
      }

      if (expr.find_char('*') >= 0 && expr.find_c(">>") >= 0) {
        Str direct = c_match_magic_division(ctx.a, expr);
        if (direct.n > 0u) {
          Str nc = is_ret ? build_return_stmt(ctx.a, direct) : build_assign(ctx.a, ba.lhs, direct);
          if (nc.n > 0u) { b.code = nc; changed = true; }
          continue;
        }
      }

      uint32_t depth = 0u;
      bool progress = true;
      while (progress && depth < 4u && expr.n < 600u) {
        if (ctx.check_oom()) return changed;
        progress = false;
        StrSet expr_ids{};
        if (!collect_idents_js(ctx.a, expr, expr_ids)) { ctx.oom = true; return changed; }
        for (uint32_t ii = 0u; ii < expr_ids.items.len; ++ii) {
          Str id = expr_ids.items[ii];
          if (!is_local(id) && !sig.params.has(id)) continue;
          int32_t k = static_cast<int32_t>(i) - 1;
          for (; k >= static_cast<int32_t>(start); --k) {
            const StyleRec& rk = body[rs[static_cast<uint32_t>(k)]];
            if (!rk.removed() && c_writes_anywhere(rk.code, id)) break;
          }
          if (k < static_cast<int32_t>(start)) continue;
          AssignPair da = c_parse_assign(body[rs[static_cast<uint32_t>(k)]].code);
          if (!da.valid || !da.lhs.eq(id) || !c_is_pure_expr(da.rhs)) continue;
          StrSet deps{};
          if (!collect_idents_js(ctx.a, da.rhs, deps)) { ctx.oom = true; return changed; }
          bool clean = true;
          for (uint32_t j = static_cast<uint32_t>(k) + 1u; j < i; ++j) {
            if (body[rs[j]].removed()) continue;
            for (uint32_t di = 0u; di < deps.items.len; ++di) {
              if (c_writes_anywhere(body[rs[j]].code, deps.items[di])) { clean = false; break; }
            }
            if (!clean) break;
          }
          if (!clean) continue;
          Str repl = paren_expr(ctx.a, da.rhs);
          expr = c_replace_ident_one(ctx.a, expr, id, repl);
          progress = true;
          ++depth;
          break;
        }
        if (expr.find_char('*') >= 0 && expr.find_c(">>") >= 0) {
          Str div = c_match_magic_division(ctx.a, expr);
          if (div.n > 0u) {
            Str nc = is_ret ? build_return_stmt(ctx.a, div) : build_assign(ctx.a, ba.lhs, div);
            if (nc.n > 0u) { b.code = nc; changed = true; }
            break;
          }
        }
      }
    }
    return changed;
  }

  // REG-IDA-FORWARD-CONVERSION (#10314): exact parsed expression types,
  // matching the JS proof in ida-expr.js. No display heuristics or guessed
  // call result. *p and int si + 1 may replace a same-type assignment;
  // uint32_t -> uint64_t must still preserve the widening before a shift.
  uint8_t same_forward_integer_type(Str dst, Str rhs) {
    using namespace hex_expr;
    if (rhs.n > 1024u || ctx.a.oom || dst.eq_c("char") || rhs.has_word(str_c("volatile"))) return false;
    const StrMap* maps[] = {&types,&forward_arrays};
    for (const auto* map : maps) {
      for (uint32_t i=0u; i<map->items.len; ++i) {
        const auto& item = map->items[i];
        if (item.val.has_word(str_c("volatile")) && rhs.has_word(item.key)) return false;
      }
    }
    const uint32_t mark = ctx.a.mark();
    AstPool pool(ctx.a);
    const uint32_t node = parse_expr(pool, rhs, [](void* self, Str name) {
      auto* st = static_cast<OptState*>(self);
      return st->types.has(name) || st->forward_arrays.has(name);
    }, this);
    const auto declared = [&](Str text) -> Type {
      if (!text.n || text.has_word(str_c("volatile")) || text.eq_c("char")) return kUnknown;
      Type t = parse_type_arena(ctx.a, text);
      if (!is_int(t) || t.w != 64u) return t;
      Str family = text.trim();
      if (family.eq_c("long") || family.eq_c("unsigned long") || family.eq_c("long int") || family.eq_c("unsigned long int")) family = str_c("long");
      else if (family.eq_c("long long") || family.eq_c("unsigned long long") || family.eq_c("long long int") || family.eq_c("unsigned long long int")) family = str_c("long-long");
      else if (family.eq_c("uint64_t") || family.eq_c("int64_t") || family.eq_c("uint64") || family.eq_c("int64")) family = str_c("fixed64");
      else if (family.eq_c("__int64") || family.eq_c("unsigned __int64") || family.eq_c("_QWORD")) family = str_c("ida64");
      t.str = family;
      return t;
    };
    const auto computation = [](Type a, Type b) -> Type {
      Type t = arith_type(a,b);
      if (!is_int(t) || t.w != 64u) return t;
      if (a.w == 64u && b.w == 64u && !a.str.eq(b.str)) return kUnknown;
      t.str = a.w == 64u ? a.str : b.str;
      return t.str.n ? t : kUnknown;
    };
    const auto infer = [&](auto&& self, uint32_t id, uint32_t depth) -> Type {
      if (id >= pool.nodes.len || depth > 24u) return kUnknown;
      const auto& n = pool.nodes[id];
      auto get = [&](uint32_t j) { return self(self, j, depth + 1u); };
      switch (n.kind) {
        case NK_NUM: {
          const Str lit = n.text;
          if (lit.n > 1u && lit.p[0] == '0' && is_digit(lit.p[1])) return kUnknown;
          NumVal v = parse_num_val(lit);
          if (!v.valid || v.overflow_u64 ||
              (!lit.starts_with_c("0x") && !lit.starts_with_c("0X") &&
               v.suf.find_char('u') < 0 && v.suf.find_char('U') < 0 && v.val > 0x7FFFFFFFFFFFFFFFULL)) return kUnknown;
          Type t = literal_type_str(lit);
          if (is_int(t) && t.w == 64u) t.str = v.suf.find_c("ll") >= 0 || v.suf.find_c("LL") >= 0 ? str_c("long-long") : str_c("long");
          return t;
        }
        case NK_ID: {
          const Str elem = forward_arrays.get(n.text);
          if (elem.n) return !elem.has_word(str_c("volatile")) ? make_ptr(elem) : kUnknown;
          return declared(types.get(n.text));
        }
        case NK_CAST: return declared(n.text);
        case NK_IDX: {
          const Type t = get(n.a);
          return t.k == TK_PTR ? declared(t.str) : kUnknown;
        }
        case NK_UN: {
          const Type t = get(n.a);
          if (n.text.eq_c("*")) return t.k == TK_PTR ? declared(t.str) : kUnknown;
          if (n.text.eq_c("!")) return t.k == TK_UNKNOWN || t.k == TK_OTHER ? kUnknown : kI32;
          return (n.text.eq_c("+") || n.text.eq_c("-") || n.text.eq_c("~")) && is_int(t) ? promote(t) : kUnknown;
        }
        case NK_BIN: {
          const Type l = get(n.a), r = get(n.b);
          if (is_cmp_logic_op(n.text)) return l.k != TK_UNKNOWN && l.k != TK_OTHER && r.k != TK_UNKNOWN && r.k != TK_OTHER ? kI32 : kUnknown;
          if (!is_int(l) || !is_int(r)) return kUnknown;
          return n.text.eq_c("<<") || n.text.eq_c(">>") ? promote(l) : computation(l,r);
        }
        case NK_TERN: return computation(get(n.b),get(n.c));
        case NK_CALL: {
          if (n.a >= pool.nodes.len) return kUnknown;
          const auto& fn = pool.nodes[n.a];
          return fn.kind == NK_ID && !types.has(fn.text) && !forward_arrays.has(fn.text) ? declared(forward_returns.get(fn.text)) : kUnknown;
        }
        default: return kUnknown;
      }
    };
    const Type d = declared(dst), r = infer(infer, node, 0u);
    const bool value_same = !ctx.a.oom && is_int(d) && is_int(r) && d.w == r.w && d.s == r.s;
    const uint8_t proof = !value_same ? 0u : (d.w != 64u || d.str.eq(r.str)) ? 2u : 1u;
    ctx.a.rewind(mark);
    return proof;
  }

  // REG-IDA-FORWARD-EVALUATION (#10314): prove a read-only unconditional
  // use and non-observing sibling operands before moving a value. Calls
  // can change global/state observations, so their siblings must be literal;
  // a pure memory read may also cross a local nonvolatile scalar read.
  bool proven_evaluated_forward_use(Str expr, Str name, uint8_t ordering) {
    using namespace hex_expr;
    if (expr.n > 1024u || ctx.a.oom) return false;
    const uint32_t mark=ctx.a.mark();
    AstPool pool(ctx.a);
    const uint32_t node=parse_expr(pool,expr,[](void* self,Str n){return static_cast<OptState*>(self)->types.has(n);},this);
    const auto local_scalar=[&](uint32_t id)->bool {
      if(id>=pool.nodes.len || pool.nodes[id].kind!=NK_ID) return false;
      const Str local=pool.nodes[id].text;
      const Str text=types.get(local);
      if(protected_local(local)||!text.n || text.has_word(str_c("volatile"))) return false;
      const Type t=parse_type_arena(ctx.a,text);
      return is_int(t)||t.k==TK_PTR||t.k==TK_FLOAT;
    };
    const auto literal=[&](auto&& self,uint32_t id,uint32_t depth)->bool {
      if(id>=pool.nodes.len||depth>24u) return false;
      const auto& n=pool.nodes[id];
      if(n.kind==NK_NUM||n.kind==NK_FNUM||n.kind==NK_STR) return true;
      return (n.kind==NK_CAST||(n.kind==NK_UN&&(n.text.eq_c("+")||n.text.eq_c("-")||n.text.eq_c("~")||n.text.eq_c("!"))))&&self(self,n.a,depth+1u);
    };
    const auto pure_value=[&](auto&& self,uint32_t id,uint32_t depth)->bool {
      if(id>=pool.nodes.len||depth>24u) return false;
      if(literal(literal,id,0u)||local_scalar(id)) return true;
      const auto& n=pool.nodes[id];
      if(n.kind==NK_BIN) return !n.text.eq_c("&&")&&!n.text.eq_c("||")&&self(self,n.a,depth+1u)&&self(self,n.b,depth+1u);
      return (n.kind==NK_CAST||(n.kind==NK_UN&&(n.text.eq_c("+")||n.text.eq_c("-")||n.text.eq_c("~")||n.text.eq_c("!"))))&&self(self,n.a,depth+1u);
    };
    const auto other=[&](uint32_t id){return literal(literal,id,0u)||(ordering!=2u&&local_scalar(id))||(ordering==0u&&pure_value(pure_value,id,0u));};
    const auto find=[&](auto&& self,uint32_t id,uint32_t depth)->bool {
      if(id>=pool.nodes.len||depth>24u) return false;
      const auto& n=pool.nodes[id];
      auto child=[&](uint32_t k){return self(self,k,depth+1u);};
      switch(n.kind) {
        case NK_ID: return n.text.eq(name);
        case NK_CAST: return child(n.a);
        case NK_UN: return (n.text.eq_c("+")||n.text.eq_c("-")||n.text.eq_c("~")||n.text.eq_c("!")||n.text.eq_c("*"))&&child(n.a);
        case NK_BIN: return !n.text.eq_c("&&")&&!n.text.eq_c("||")&&((child(n.a)&&other(n.b))||(child(n.b)&&other(n.a)));
        case NK_ASG: return n.a<pool.nodes.len&&pool.nodes[n.a].kind==NK_ID&&!pool.nodes[n.a].text.eq(name)&&child(n.b)&&(n.text.eq_c("=")||other(n.a));
        case NK_IDX: return (child(n.a)&&other(n.b))||(child(n.b)&&other(n.a));
        case NK_CALL: {
          if(n.a>=pool.nodes.len||n.b>pool.call_args.len||n.c>pool.call_args.len-n.b) return false;
          const auto& fn=pool.nodes[n.a];
          if(fn.kind!=NK_ID||fn.text.starts_with_c("__builtin_")||types.has(fn.text)||!forward_returns.get(fn.text).n) return false;
          for(uint32_t j=0u;j<n.c;++j) if(child(pool.call_args[n.b+j])) {
            bool safe=true;
            for(uint32_t k=0u;k<n.c;++k) if(k!=j&&!other(pool.call_args[n.b+k])) safe=false;
            if(safe) return true;
          }
          return false;
        }
        default: return false;
      }
    };
    const bool ok=find(find,node,0u)&&!ctx.a.oom;
    ctx.a.rewind(mark);
    return ok;
  }

  // ---- forwardSubstitute (JS L3078-3236) ----

  bool forward_substitute() {
    // REG-IDA-FORWARD-SCOPE (#10314): a uint32_t inner a1 shadows an
    // outer uint64_t a1. The flat map cannot establish the RHS type;
    // preserve its assignment conversion instead of guessing bindings.
    if (ctx.reexecutable() && guarded_forward_scope) return false;
    bool changed = false;
    AVec<uint32_t> rs{};
    collect_stmt_idxs(rs);
    if (ctx.check_oom()) return false;
    int8_t cf_cache = has_control_flow(rs) ? 1 : 0;

    for (uint32_t i = 0u; i < rs.len; ++i) {
      if (ctx.over_budget_step(body.len) || ctx.check_oom()) break;
      StyleRec& r = body[rs[i]];
      if (r.removed() || !is_simple_stmt(r)) continue;
      if (i > 0u && is_braceless_head(body[rs[i - 1u]].code)) continue;
      AssignPair a = c_parse_assign(r.code);
      if (!a.valid || !(is_local(a.lhs) || sig.params.has(a.lhs)) || protected_local(a.lhs)) continue;
      Str v = a.lhs;
      // REG-IDA-FORWARD-CONVERSION (ida-style.test.mjs), extends
      // REG-SIGN-PROMOTE-WRAP. For uint8_t x = a1 + 1, a1 == 255,
      // a later read must see 0, not 256. Even an exact widening (u32
      // to u64) before x << 34 changes the operator's type and definedness.
      // Only substitute integer expressions with a proved matching type;
      // literal copies are separately converted by typed_constant below.
      uint8_t type_proof = 2u;
      if (ctx.reexecutable() && c_int_info(types.get(v)) && !is_const_rhs_re(a.rhs)) {
        type_proof = same_forward_integer_type(types.get(v), a.rhs);
        if (!type_proof) continue;
      }
      if (is_const_rhs_re(a.rhs)) {
        a.rhs = typed_constant(v, a.rhs);
        if (!a.rhs.n) continue;
      }
      if (!ctx.reexecutable()) {
        uint32_t type = c_int_info(types.get(v));
        if (c_int_width(type) == 32u && c_int_signed(type) &&
            sum_needs_signed32_assignment(a.rhs, types)) {
          continue;
        }
      }
      bool pure = c_is_pure_expr(a.rhs);
      bool atom = c_is_atom(a.rhs);
      Str rhs_call = pure ? Str{nullptr, 0u} : c_bare_call(a.rhs);
      if (!pure && rhs_call.n == 0u) continue;
      StrSet deps{};
      if (!collect_idents_js(ctx.a, a.rhs, deps)) { ctx.oom = true; return changed; }

      uint32_t j = i + 1u;
      bool blocked = false;
      for (; j < rs.len; ++j) {
        const StyleRec& n = body[rs[j]];
        if (n.removed()) continue;
        if (n.indent != r.indent || !is_simple_stmt(n)) {
          if (starts_with_word_c(n.code, "return") && n.indent == r.indent) break;
          Str kw{}, cond{};
          if (!ctx.reexecutable() && n.indent == r.indent && match_if_or_switch_open(n.code, kw, cond) &&
              c_count_ident(n.code, v) > 0u) {
            break;
          }
          Str dwc{};
          if (!ctx.reexecutable() && n.indent == r.indent - 1 && match_do_while_close(n.code, dwc) &&
              c_count_ident(n.code, v) > 0u) {
            break;
          }
          blocked = true;
          break;
        }
        if (c_count_ident(n.code, v) > 0u) break;
        if (!pure) { blocked = true; break; }
        Str w = writes_of(n);
        if (w.n > 0u && deps.has(w)) { blocked = true; break; }
        if (c_reads_memory(a.rhs) && mem_write_conflicts(a.rhs, n.code)) { blocked = true; break; }
      }
      if (blocked || j >= rs.len) continue;
      StyleRec& use = body[rs[j]];
      // REG-IDA-FORWARD-ADJACENT (#10314): hidden alias writes in an
      // intervening call/store are not syntactic writes to dependencies.
      // Never cross any intervening live record or address-taken input.
      if (ctx.reexecutable() && (c_int_info(types.get(v)) || !pure || c_reads_memory(a.rhs))) {
        bool safe=true;
        for(uint32_t k=rs[i]+1u;k<rs[j];++k) if(!body[k].removed()&&!body[k].blank()) {safe=false;break;}
        if(!safe) continue;
        for(uint32_t k=0u;k<deps.items.len;++k) {
          const Str dep=deps.items[k];
          if ((types.has(dep)||forward_arrays.has(dep))&&protected_local(dep)) {safe=false;break;}
        }
        if(!safe) continue;
      }
      // REG-IDA-OWN-PROTOTYPE-VOID-PTR: uintptr_t -> uint64_t ->
      // uint64_t. A plain receiving assignment re-establishes its type;
      // a distinct rank must not be forwarded into an operator or call.
      if (type_proof == 1u) {
        const AssignPair copy = c_parse_assign(use.code);
        if (!copy.valid || !copy.rhs.eq(v) || !c_same_type(types.get(copy.lhs), types.get(v))) continue;
      }
      // Type observers and short-circuit reads cannot consume a forwarded
      // expression in place of an already evaluated local value.
      if (ctx.reexecutable() && (use.code.has_word(str_c("_Generic")) || use.code.has_word(str_c("sizeof")) ||
          use.code.has_word(str_c("typeof")) || use.code.has_word(str_c("__typeof__")) || use.code.has_word(str_c("__typeof")) ||
          use.code.has_word(str_c("_Alignof")) || use.code.has_word(str_c("__alignof__")) ||
          (c_reads_memory(a.rhs) && (use.code.find_char('?') >= 0 || use.code.find_c("&&") >= 0 || use.code.find_c("||") >= 0)))) continue;

      if (ctx.reexecutable() && (c_writes_anywhere(use.code,v) || c_int_info(types.get(v)) || !pure || c_reads_memory(a.rhs))) {
        Str expr=use.code.trim();
        if (starts_with_word_c(expr,"return")) expr=expr.slice(6u,expr.n).trim();
        if (expr.ends_with_c(";")) expr=expr.slice(0u,expr.n-1u).trim();
        const uint8_t order=!pure?2u:c_reads_memory(a.rhs)?1u:0u;
        if (!proven_evaluated_forward_use(expr,v,order)) continue;
      }

      // Case A: `if (...) {` or `switch (...) {`
      Str kw{}, cond{};
      if (match_if_or_switch_open(use.code, kw, cond)) {
        uint32_t cnt = c_count_ident(cond, v);
        if (cnt != 1u && !(atom && cnt > 1u)) continue;
        bool has_short_circuit = (cond.find_char('?') >= 0 || cond.find_c("&&") >= 0 || cond.find_c("||") >= 0);
        if (!pure) {
          Str callee{};
          if (rhs_call.n > 0u) {
            int32_t op = rhs_call.find_char('(');
            if (op > 0) callee = rhs_call.slice(0u, static_cast<uint32_t>(op)).trim();
          }
          bool is_io = callee.n > 0u && is_io_call_name(callee);
          if (j != i + 1u || cnt != 1u || rhs_call.n == 0u || is_io || a.rhs.n > 90u ||
              !c_is_pure_expr(cond) || has_short_circuit) {
            continue;
          }
        } else {
          if (c_reads_memory(a.rhs) && !c_is_pure_expr(cond)) continue;
          if (!atom && a.rhs.n > 90u) continue;
          if (has_short_circuit && !atom) continue;
        }
        int32_t end = skip_block(rs, j);
        if (end < 0 || mentions(rs, j + 1u, static_cast<uint32_t>(end), v)) continue;
        VisSet empty{};
        if (!block_leaves_dead(rs, j, static_cast<uint32_t>(end), v, 0u, empty)) continue;
        bool dead_ok = scan_dead(rs, static_cast<uint32_t>(end), use.indent, v, 0u, empty);
        if (!dead_ok && end > 0) {
          dead_ok = dead_after(rs, static_cast<uint32_t>(end - 1), v, r.rec_id, 0u, cf_cache);
        }
        if (!dead_ok) continue;
        Str rhs_shifted = (r.lit_count > 0u) ? shift_hexlit_indices(ctx.a, a.rhs, use.lit_count) : a.rhs;
        Str repl = atom ? rhs_shifted : paren_expr(ctx.a, rhs_shifted);
        if (ctx.check_oom()) return changed;
        Str ncond = c_replace_ident_one(ctx.a, cond, v, repl);
        if (ctx.check_oom()) return changed;
        StrBuf sb{};
        if (sb.push_str(ctx.a, kw) && sb.push_c(ctx.a, " (") &&
            sb.push_str(ctx.a, ncond) && sb.push_c(ctx.a, ") {")) {
          if (ctx.check_oom()) return changed;
          if (!ctx.append_rec_lits_from(use, r, true)) return changed;
          use.code = sb.view();
          r.set_removed(true);
          changed = true;
        }
        continue;
      }

      // Case B: `} while (...);`
      Str dw_cond{};
      if (match_do_while_close(use.code, dw_cond)) {
        uint32_t cnt = c_count_ident(dw_cond, v);
        if (c_count_ident(a.rhs, v) > 0u) continue;
        if (!pure || (cnt != 1u && !(atom && cnt > 1u)) || (!atom && a.rhs.n > 80u)) continue;
        if (c_reads_memory(a.rhs) && !c_is_pure_expr(dw_cond)) continue;
        uint32_t decl_occ = is_local(v) ? 1u : 0u;
        if (occurrences(v, r.rec_id) != cnt + decl_occ) continue;
        Str rhs_shifted = (r.lit_count > 0u) ? shift_hexlit_indices(ctx.a, a.rhs, use.lit_count) : a.rhs;
        Str repl = atom ? rhs_shifted : paren_expr(ctx.a, rhs_shifted);
        if (ctx.check_oom()) return changed;
        Str ncond = c_replace_ident_one(ctx.a, dw_cond, v, repl);
        if (ctx.check_oom()) return changed;
        StrBuf sb{};
        if (sb.push_c(ctx.a, "} while (") && sb.push_str(ctx.a, ncond) && sb.push_c(ctx.a, ");")) {
          if (ctx.check_oom()) return changed;
          if (!ctx.append_rec_lits_from(use, r, true)) return changed;
          use.code = sb.view();
          r.set_removed(true);
          changed = true;
        }
        continue;
      }

      // Case C: assign / compound / store / return / bareCall
      AssignPair ua = c_parse_assign(use.code);
      Str ucomp_lhs{}, ucomp_op{}, ucomp_rhs{};
      bool has_ucomp = !ua.valid && match_ucomp(use.code, ucomp_lhs, ucomp_op, ucomp_rhs);
      Str ustore_lhs{}, ustore_rhs{};
      bool has_ustore = !ua.valid && !has_ucomp && match_ustore(use.code, ustore_lhs, ustore_rhs);

      if (has_ustore) {
        uint32_t lcnt = c_count_ident(ustore_lhs, v);
        uint32_t rcnt = c_count_ident(ustore_rhs, v);
        if (lcnt > 0u) {
          uint32_t total = lcnt + rcnt;
          if (!pure || (total > 1u && !atom) || (!atom && a.rhs.n > 90u)) continue;
          if (!dead_after(rs, j, v, r.rec_id, 0u, cf_cache)) continue;
          if (c_reads_memory(a.rhs) && (!c_is_pure_expr(ustore_lhs) || !c_is_pure_expr(ustore_rhs))) continue;
          Str rhs_shifted = (r.lit_count > 0u) ? shift_hexlit_indices(ctx.a, a.rhs, use.lit_count) : a.rhs;
          Str repl = atom ? rhs_shifted : paren_expr(ctx.a, rhs_shifted);
          if (ctx.check_oom()) return changed;
          Str nlhs = c_replace_ident_one(ctx.a, ustore_lhs.trim(), v, repl);
          if (ctx.check_oom()) return changed;
          Str nrhs = (rcnt > 0u) ? c_replace_ident_one(ctx.a, ustore_rhs.trim(), v, repl) : ustore_rhs.trim();
          if (ctx.check_oom()) return changed;
          Str nc = build_assign(ctx.a, nlhs, nrhs);
          if (ctx.check_oom()) return changed;
          if (nc.n > 0u) {
            if (!ctx.append_rec_lits_from(use, r, true)) return changed;
            use.code = nc;
            r.set_removed(true);
            changed = true;
          }
          continue;
        }
      }

      bool is_ret_use = false;
      Str target{};
      if (ua.valid) {
        target = ua.rhs;
      } else if (has_ucomp) {
        target = ucomp_rhs.trim();
      } else if (has_ustore) {
        target = ustore_rhs.trim();
      } else if (match_return_expr(use.code, target)) {
        is_ret_use = true;
      } else if (use.code.n > 1u && use.code.p[use.code.n - 1u] == ';' &&
                 c_bare_call(use.code.slice(0u, use.code.n - 1u)).n > 0u) {
        target = use.code.slice(0u, use.code.n - 1u);
      } else {
        continue;
      }

      if (has_ucomp && ucomp_lhs.eq(v)) continue;
      uint32_t ncnt = c_count_ident(target, v);
      if (ncnt == 0u || (ncnt > 1u && !atom)) continue;
      if (!atom && !is_ret_use && a.rhs.n > 90u) continue;
      if (ua.valid && !ua.lhs.eq(v) && !dead_after(rs, j, v, r.rec_id, 0u, cf_cache)) continue;
      if (!ua.valid && !is_ret_use && !dead_after(rs, j, v, r.rec_id, 0u, cf_cache)) continue;

      if (c_reads_memory(a.rhs) && (!c_is_pure_expr(target) || (has_ustore && !c_is_pure_expr(ustore_lhs)))) {
        bool mem_into_call_ok = false;
        if ((pure || (target.n > 0u && target.p[0] == '[')) && !has_ustore) {
          Str bc = c_bare_call(target);
          if (bc.n > 0u && bc.p[0] == '[') {
            // `[recv sel:v]`: the receiver and every argument must be pure; a call
            // moved here (next line only, see below) must also not cross a load
            Str inner = c_replace_ident_one(ctx.a, bc.slice(1u, bc.n - 1u), v, str_c("0"), false);
            if (c_is_pure_expr(inner) && (pure || !c_reads_memory(inner))) mem_into_call_ok = true;
          } else if (bc.n > 0u) {
            int32_t open_p = bc.find_char('(');
            if (open_p >= 0 && static_cast<uint32_t>(open_p) + 1u < bc.n) {
              AVec<Str> cargs{};
              if (split_top(ctx.a, bc.slice(static_cast<uint32_t>(open_p) + 1u, bc.n - 1u), ',', cargs)) {
                bool all_pure = true;
                for (uint32_t ai = 0u; ai < cargs.len; ++ai) {
                  if (!c_is_pure_expr(cargs[ai].trim())) { all_pure = false; break; }
                }
                if (all_pure) mem_into_call_ok = true;
              }
            }
          }
        }
        if (!mem_into_call_ok) continue;
      }

      if (!pure) {
        // #10170: never sink an unconditional f() into [a set:b ? v : c].
        // See ida-call-conservation.test.mjs for short-circuit arguments too.
        if (j != i + 1u || target.find_char('?') >= 0 ||
            target.find_c("&&") >= 0 || target.find_c("||") >= 0) continue;
        Str target_no_v = c_replace_ident_one(ctx.a, target, v, str_c("0"), false);
        bool call_into_call_ok = false;
        if (!c_is_pure_expr(target_no_v)) {
          Str callee{};
          if (rhs_call.n > 0u) {
            int32_t op = rhs_call.find_char('(');
            if (op > 0) callee = rhs_call.slice(0u, static_cast<uint32_t>(op)).trim();
          }
          bool is_io = callee.n > 0u && is_io_call_name(callee);
          Str bc = !is_io ? c_bare_call(target) : Str{nullptr, 0u};
          if (bc.n > 0u && ncnt == 1u && bc.p[0] == '[') {
            // `v = f(a); [v sel:b];` -> `[f(a) sel:b];` when nothing else in the send can observe the move
            Str inner = c_replace_ident_one(ctx.a, bc.slice(1u, bc.n - 1u), v, str_c("0"), false);
            if (c_is_pure_expr(inner) && !c_reads_memory(inner) && target.n + a.rhs.n <= 120u) {
              call_into_call_ok = true;
            }
          } else if (bc.n > 0u && ncnt == 1u) {
            int32_t open_p = bc.find_char('(');
            if (open_p >= 0 && static_cast<uint32_t>(open_p) + 1u < bc.n) {
              AVec<Str> cargs{};
              if (split_top(ctx.a, bc.slice(static_cast<uint32_t>(open_p) + 1u, bc.n - 1u), ',', cargs)) {
                uint32_t v_arg_cnt = 0u;
                bool v_arg_ok = false;
                bool others_ok = true;
                for (uint32_t ai = 0u; ai < cargs.len; ++ai) {
                  Str arg = cargs[ai].trim();
                  if (c_count_ident(arg, v) > 0u) {
                    ++v_arg_cnt;
                    v_arg_ok = (arg.eq(v) || c_is_pure_expr(arg));
                  } else {
                    if (!c_is_pure_expr(arg) || c_reads_memory(arg)) others_ok = false;
                  }
                }
                if (v_arg_cnt == 1u && v_arg_ok && others_ok && target.n + a.rhs.n <= 120u) {
                  call_into_call_ok = true;
                }
              }
            }
          }
          if (!call_into_call_ok) continue;
        }
      }

      Str rhs_shifted = (r.lit_count > 0u) ? shift_hexlit_indices(ctx.a, a.rhs, use.lit_count) : a.rhs;
      Str repl = paren_expr(ctx.a, rhs_shifted);
      if (ctx.check_oom()) return changed;
      Str replaced = c_replace_ident_one(ctx.a, target, v, repl);
      if (ctx.check_oom()) return changed;
      Str nc{};
      if (ua.valid) {
        nc = build_assign(ctx.a, ua.lhs, replaced);
      } else if (has_ucomp) {
        StrBuf sb{};
        if (sb.push_str(ctx.a, ucomp_lhs) && sb.push_ch(ctx.a, ' ') &&
            sb.push_str(ctx.a, ucomp_op) && sb.push_ch(ctx.a, ' ') &&
            sb.push_str(ctx.a, replaced) && sb.push_ch(ctx.a, ';')) {
          nc = sb.view();
        }
      } else if (has_ustore) {
        nc = build_assign(ctx.a, ustore_lhs, replaced);
      } else if (is_ret_use) {
        nc = build_return_stmt(ctx.a, replaced);
      } else {
        nc = build_stmt_semi(ctx.a, replaced);
      }
      if (ctx.check_oom()) return changed;
      if (nc.n > 0u) {
        if (!ctx.append_rec_lits_from(use, r, true)) return changed;
        use.code = nc;
        r.set_removed(true);
        changed = true;
      }
    }
    return changed;
  }

  // ---- splitWebs (JS L3239-3268) ----

  void run_split_webs() {
    if (ctx.reexecutable() || !ctx.opt_split_vars() || ctx.over_budget(body.len)) return;
    StrSet candidates{};
    for (uint32_t di = 0u; di < decls.len; ++di) {
      const DeclEntry& d = decls[di];
      if (d.removed || sig.params.has(d.name) || protected_local(d.name) || !is_web_split_candidate_name(d.name)) continue;
      if (c_int_info(d.type) == 0u && !is_float_type(d.type)) continue;
      if (!candidates.add(ctx.a, d.name)) { ctx.oom = true; return; }
    }
    if (candidates.items.len == 0u) {
      if (!candidates.add(ctx.a, Str{"__hex_webs_cfg_dce_sentinel__", 29u})) { ctx.oom = true; return; }
    }

    StrSet taken{};
    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      if (body[bi].removed() || body[bi].blank()) continue;
      if (!collect_idents_js(ctx.a, body[bi].code, taken)) { ctx.oom = true; return; }
    }
    for (uint32_t di = 0u; di < decls.len; ++di) {
      if (!taken.add(ctx.a, decls[di].name)) { ctx.oom = true; return; }
    }
    for (uint32_t pi = 0u; pi < sig.params.items.len; ++pi) {
      if (!taken.add(ctx.a, sig.params.items[pi].key)) { ctx.oom = true; return; }
    }

    StrSet out_no_entry{};
    AVec<StrKV> out_new_decls{};
    if (!call_stage_webs_split(ctx, body, candidates, taken, out_no_entry, out_new_decls)) return;
    if (ctx.check_oom()) return;

    no_entry_vars = out_no_entry;
    for (uint32_t ni = 0u; ni < out_new_decls.len; ++ni) {
      Str base = out_new_decls[ni].key;
      Str name = out_new_decls[ni].val;
      int32_t bdi = find_decl(base);
      if (bdi < 0) continue;
      DeclEntry base_d = decls[static_cast<uint32_t>(bdi)];
      int32_t at = find_body_by_rec_id(base_d.rec_id);
      if (at < 0) continue;
      Str new_code = build_decl_no_init(ctx.a, base_d.type, name);
      if (new_code.n == 0u) { ctx.oom = true; return; }
      const StyleRec& orig = body[static_cast<uint32_t>(at)];
      StyleRec nrec = ctx.make_rec(
          orig.src_idx, orig.indent, new_code,
          orig.lit_start, orig.lit_count, orig.cmt,
          orig.kind, false, true, true);
      if (!body.reserve(ctx.a, body.len + 1u)) { ctx.oom = true; return; }
      uint32_t ins = static_cast<uint32_t>(at) + 1u;
      for (uint32_t k = body.len; k > ins; --k) body[k] = body[k - 1u];
      body[ins] = nrec;
      body.len++;

      DeclEntry nd{};
      nd.name = name;
      nd.type = base_d.type;
      nd.init = {nullptr, 0u};
      nd.rec_id = nrec.rec_id;
      nd.has_init = false;
      nd.is_array = base_d.is_array;
      nd.removed = false;
      if (!decls.push(ctx.a, nd) || !decl_reg_cmt.push(ctx.a, Str{nullptr, 0u})) {
        ctx.oom = true;
        return;
      }
      set_type(name, base_d.type);
    }
  }

  // ---- propagateCopies (JS L3271-3360) ----

  bool propagate_copies() {
    bool changed = false;
    AVec<uint32_t> rs{};
    collect_stmt_idxs(rs);
    if (ctx.check_oom() || has_control_flow(rs)) return false;

    IdIndex rs_by_id{};
    for (uint32_t i = 0u; i < rs.len; ++i) {
      StrSet seen{};
      if (!collect_idents_js(ctx.a, body[rs[i]].code, seen)) { ctx.oom = true; return false; }
      for (uint32_t si = 0u; si < seen.items.len; ++si) {
        if (!rs_by_id.add_hit(ctx.a, seen.items[si], i)) { ctx.oom = true; return false; }
      }
    }

    auto collect_writes = [&](Str name, AVec<uint32_t>& out_ws) {
      out_ws.len = 0u;
      int32_t pos = rs_by_id.find(name);
      if (pos < 0) return;
      const AVec<uint32_t>& lst = rs_by_id.entries[static_cast<uint32_t>(pos)].list;
      for (uint32_t i = 0u; i < lst.len; ++i) {
        uint32_t ri = lst[i];
        if (!body[rs[ri]].removed() && c_writes_anywhere(body[rs[ri]].code, name)) {
          if (!out_ws.push(ctx.a, ri)) { ctx.oom = true; return; }
        }
      }
    };

    AVec<uint32_t> ws{};
    AVec<uint32_t> wws{};
    for (uint32_t di = 0u; di < decls.len; ++di) {
      if (ctx.check_oom()) return changed;
      DeclEntry& d = decls[di];
      Str v = d.name;
      if (d.removed || sig.params.has(v) || protected_local(v)) continue;
      collect_writes(v, ws);
      if (ws.len != 1u) continue;
      uint32_t w_idx = ws[0];
      if (!no_entry_vars.has(v)) {
        if (body[rs[w_idx]].indent != ctx.body_indent || d.has_init) continue;
        int32_t vp = rs_by_id.find(v);
        bool read_before = false;
        if (vp >= 0) {
          const AVec<uint32_t>& vlst = rs_by_id.entries[static_cast<uint32_t>(vp)].list;
          for (uint32_t k = 0u; k < vlst.len; ++k) {
            uint32_t ridx = vlst[k];
            if (!body[rs[ridx]].removed() && ridx < w_idx && c_count_ident(body[rs[ridx]].code, v) > 0u) {
              read_before = true;
              break;
            }
          }
        }
        if (read_before) continue;
      }
      AssignPair a = c_parse_assign(body[rs[w_idx]].code);
      if (!a.valid || !a.lhs.eq(v) || !is_ident_only(a.rhs)) continue;
      Str w = a.rhs;
      if (w.eq(v) || protected_local(w) || !(is_local(w) || sig.params.has(w))) continue;
      if (!c_same_type(types.get(w), d.type)) continue;
      collect_writes(w, wws);
      if (sig.params.has(w)) {
        if (wws.len != 0u) continue;
      } else {
        if (wws.len != 1u || body[rs[wws[0]]].indent != ctx.body_indent || !no_entry_vars.has(w)) continue;
        if (wws[0] > w_idx) continue;
        AssignPair wa = c_parse_assign(body[rs[wws[0]]].code);
        if (!wa.valid || !wa.lhs.eq(w)) continue;
      }
      if (w_idx > 0u && is_braceless_head(body[rs[w_idx - 1u]].code)) continue;

      int32_t vp = rs_by_id.find(v);
      if (vp >= 0) {
        AVec<uint32_t> v_copy{};
        const AVec<uint32_t>& vlst = rs_by_id.entries[static_cast<uint32_t>(vp)].list;
        for (uint32_t k = 0u; k < vlst.len; ++k) {
          if (!v_copy.push(ctx.a, vlst[k])) { ctx.oom = true; return changed; }
        }
        for (uint32_t k = 0u; k < v_copy.len; ++k) {
          uint32_t ridx = v_copy[k];
          if (ridx == w_idx || body[rs[ridx]].removed()) continue;
          if (c_count_ident(body[rs[ridx]].code, v) > 0u) {
            body[rs[ridx]].code = c_replace_ident_one(ctx.a, body[rs[ridx]].code, v, w);
            if (!rs_by_id.add_hit(ctx.a, w, ridx)) { ctx.oom = true; return changed; }
          }
        }
      }
      for (uint32_t odi = 0u; odi < decls.len; ++odi) {
        if (decls[odi].removed || decls[odi].rec_id == d.rec_id) continue;
        int32_t obi = find_body_by_rec_id(decls[odi].rec_id);
        if (obi >= 0 && c_count_ident(body[static_cast<uint32_t>(obi)].code, v) > 0u) {
          body[static_cast<uint32_t>(obi)].code =
              c_replace_ident_one(ctx.a, body[static_cast<uint32_t>(obi)].code, v, w);
        }
      }
      body[rs[w_idx]].set_removed(true);
      remove_decl(v);
      no_entry_vars.remove(v);
      changed = true;
    }
    return changed;
  }

  // ---- Write-only locals removal (shared between Step 5 and lightweight loop) ----

  bool remove_write_only_locals(bool allow_hex_nzcv) {
    bool changed = false;
    AVec<uint32_t> rs{};
    collect_live_idxs(rs);
    if (ctx.check_oom()) return false;

    IdIndex id_to_recs{};
    for (uint32_t ri = 0u; ri < rs.len; ++ri) {
      if (body[rs[ri]].removed()) continue;
      StrSet seen{};
      if (!collect_idents_js(ctx.a, body[rs[ri]].code, seen)) { ctx.oom = true; return false; }
      for (uint32_t si = 0u; si < seen.items.len; ++si) {
        if (!id_to_recs.add_hit(ctx.a, seen.items[si], ri)) { ctx.oom = true; return false; }
      }
    }

    struct WriteHit {
      uint32_t rs_idx;
      AssignPair a;
    };

    for (uint32_t di = 0u; di < decls.len; ++di) {
      if (ctx.check_oom()) return changed;
      DeclEntry& d = decls[di];
      Str name = d.name;
      if (d.removed || name.eq_c("sp") || pinned.has(name)) continue;
      if (name.starts_with_c("__") && !(allow_hex_nzcv && name.eq_c("__hex_nzcv"))) continue;
      if (d.has_init && !c_is_pure_expr(d.init)) continue;

      bool ok = true;
      AVec<WriteHit> writes{};
      int32_t pos = id_to_recs.find(name);
      if (pos >= 0) {
        const AVec<uint32_t>& hits = id_to_recs.entries[static_cast<uint32_t>(pos)].list;
        for (uint32_t hi = 0u; hi < hits.len; ++hi) {
          uint32_t ri = hits[hi];
          const StyleRec& r = body[rs[ri]];
          if (r.removed() || r.rec_id == d.rec_id) continue;
          uint32_t c = c_count_ident(r.code, name);
          if (c == 0u) continue;
          AssignPair a = c_parse_assign(r.code);
          if (a.valid && a.lhs.eq(name) && c == 1u) {
            if (!writes.push(ctx.a, WriteHit{ri, a})) { ctx.oom = true; return changed; }
            continue;
          }
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      for (uint32_t wi = 0u; wi < writes.len; ++wi) {
        uint32_t ri = writes[wi].rs_idx;
        if (ri > 0u && is_braceless_head(body[rs[ri - 1u]].code)) { ok = false; break; }
        Str rhs = writes[wi].a.rhs;
        if ((!c_is_pure_expr(rhs) || has_atomic_builtin_call(rhs)) && c_bare_call(rhs).n == 0u) { ok = false; break; }
      }
      if (!ok) continue;
      for (uint32_t wi = 0u; wi < writes.len; ++wi) {
        StyleRec& r = body[rs[writes[wi].rs_idx]];
        Str rhs = writes[wi].a.rhs;
        if (c_is_pure_expr(rhs) && !has_atomic_builtin_call(rhs)) {
          r.set_removed(true);
        } else {
          Str bc = c_bare_call(rhs);
          Str nc = build_stmt_semi(ctx.a, bc);
          if (nc.n > 0u) r.code = nc;
        }
      }
      remove_decl(name);
      changed = true;
    }
    return changed;
  }


  // ---- Pass 5b: O(N) sound dead pre-call argument store elimination (JS ida-precall-dce.js) ----

  static bool is_direct_call_expr(Str expr) {
    Str s = expr.trim();
    if (s.n == 0u || !is_ident_start(s.p[0])) return false;
    uint32_t q = 1u;
    while (q < s.n && is_word(s.p[q])) ++q;
    Str callee = s.slice(0u, q);
    if (callee.eq_c("if") || callee.eq_c("else") || callee.eq_c("while") ||
        callee.eq_c("for") || callee.eq_c("switch") || callee.eq_c("return") ||
        callee.eq_c("sizeof") || callee.eq_c("typeof") || callee.eq_c("_Alignof")) {
      return false;
    }
    while (q < s.n && (s.p[q] == ' ' || s.p[q] == '\t')) ++q;
    if (q >= s.n || s.p[q] != '(') return false;
    int32_t depth = 0;
    for (uint32_t i = q; i < s.n; ++i) {
      if (s.p[i] == '(') ++depth;
      else if (s.p[i] == ')') {
        --depth;
        if (depth == 0) return (i + 1u == s.n);
      }
    }
    return false;
  }

  static bool is_direct_call_stmt(Str code) {
    AssignPair a = c_parse_assign(code);
    if (a.valid) return is_direct_call_expr(a.rhs);
    Str t = code.trim();
    if (t.n == 0u || t.p[t.n - 1u] != ';') return false;
    return is_direct_call_expr(t.slice(0u, t.n - 1u));
  }

  static bool stmt_reads_ident(Str code, Str name) {
    AssignPair a = c_parse_assign(code);
    if (a.valid) return c_count_ident(a.rhs, name) > 0u;
    return c_count_ident(code, name) > 0u;
  }

  bool add_read_idents_to_set(Str expr, StrSet& read_set) {
    uint32_t i = 0u;
    while (i < expr.n) {
      if (is_ident_start(expr.p[i])) {
        uint32_t s = i;
        ++i;
        while (i < expr.n && is_word(expr.p[i])) ++i;
        Str tok = expr.slice(s, i);
        if (is_local(tok)) {
          if (!read_set.add(ctx.a, tok)) { ctx.oom = true; return false; }
        }
      } else {
        ++i;
      }
    }
    return true;
  }

  static bool starts_with_ctrl_kw(Str code) {
    return starts_with_word_c(code, "if") || starts_with_word_c(code, "else") ||
           starts_with_word_c(code, "while") || starts_with_word_c(code, "for") ||
           starts_with_word_c(code, "do") || starts_with_word_c(code, "switch") ||
           starts_with_word_c(code, "return");
  }

  bool eliminate_dead_pre_call_stores() {
    if (ctx.over_budget_step(body.len) || ctx.check_oom()) return false;
    AVec<uint32_t> ss{};
    collect_stmt_idxs(ss);
    if (ctx.check_oom() || ss.len == 0u) return false;

    // O(N) precomputation of read_set and addr_taken across the entire function body
    StrSet read_set{};
    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      if (ctx.check_oom()) return false;
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank() || r.code.n == 0u) continue;
      if (is_decl_rec_id(r.rec_id)) {
        int32_t eq = r.code.find_char('=');
        if (eq >= 0) {
          if (!add_read_idents_to_set(r.code.slice(static_cast<uint32_t>(eq) + 1u, r.code.n), read_set)) {
            return false;
          }
        }
        continue;
      }
      if (is_simple_stmt(r)) {
        AssignPair a = c_parse_assign(r.code);
        if (a.valid) {
          if (!add_read_idents_to_set(a.rhs, read_set)) return false;
          continue;
        }
      } else if (r.code.n >= 2u && r.code.p[0] == '{' && r.code.p[r.code.n - 1u] == '}') {
        Str inner = r.code.slice(1u, r.code.n - 1u);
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
            if (sa.valid && !starts_with_ctrl_kw(sub)) {
              if (!add_read_idents_to_set(sa.rhs, read_set)) return false;
            } else {
              if (!add_read_idents_to_set(sub, read_set)) return false;
            }
          }
          continue;
        }
      }
      if (!add_read_idents_to_set(r.code, read_set)) return false;
    }
    refresh_addr_taken();
    if (ctx.check_oom()) return false;

    bool changed = false;

    // Pass A: Function-wide zero-read pure local store DCE (CFG-sound across loops/branches)
    for (uint32_t i = 0u; i < ss.len; ++i) {
      if (ctx.check_oom()) return false;
      StyleRec& r = body[ss[i]];
      if (r.removed()) continue;
      if (!is_simple_stmt(r) || starts_with_ctrl_kw(r.code)) continue;
      if (i > 0u && is_braceless_head(body[ss[i - 1u]].code)) continue;
      if (ss[i] > 0u && is_braceless_head(body[ss[i] - 1u].code)) continue;
      AssignPair a = c_parse_assign(r.code);
      if (!a.valid) continue;
      if (!is_local(a.lhs) || protected_local(a.lhs)) continue;
      if (read_set.has(a.lhs)) continue;
      if (!c_is_pure_expr(a.rhs) || has_atomic_builtin_call(a.rhs)) continue;
      r.set_removed(true);
      changed = true;
    }

    // Pass B: Pre-call lookback + straight-line overwrite DCE
    constexpr uint32_t kMaxLookback = 8u;
    constexpr uint32_t kMaxForward = 16u;

    for (uint32_t c_idx = 0u; ss.len >= 2u && c_idx < ss.len; ++c_idx) {
      if (ctx.check_oom()) break;
      const StyleRec& call_rec = body[ss[c_idx]];
      if (call_rec.removed() || !is_simple_stmt(call_rec) || !is_direct_call_stmt(call_rec.code)) continue;
      AssignPair call_assign = c_parse_assign(call_rec.code);
      Str call_read_expr = call_assign.valid ? call_assign.rhs : call_rec.code;
      int32_t call_indent = call_rec.indent;

      for (uint32_t k = 1u; k <= kMaxLookback && k <= c_idx; ++k) {
        uint32_t i = c_idx - k;
        StyleRec& r = body[ss[i]];
        if (r.removed()) continue;
        if (r.indent != call_indent) break;
        if (!is_simple_stmt(r) || starts_with_ctrl_kw(r.code)) break;

        AssignPair a = c_parse_assign(r.code);
        if (!a.valid) break;

        // Mandatory safety guards
        if (i > 0u && is_braceless_head(body[ss[i - 1u]].code)) continue;
        if (!is_local(a.lhs) || protected_local(a.lhs)) continue;
        if (!c_is_pure_expr(a.rhs) || has_atomic_builtin_call(a.rhs)) continue;

        // Must not be read in any intervening statement or in the call statement itself
        bool read_before_or_at_call = c_count_ident(call_read_expr, a.lhs) > 0u;
        for (uint32_t m = i + 1u; m < c_idx && !read_before_or_at_call; ++m) {
          if (body[ss[m]].removed()) continue;
          if (stmt_reads_ident(body[ss[m]].code, a.lhs)) read_before_or_at_call = true;
        }
        if (read_before_or_at_call) continue;

        // Sound deadness proof:
        // (a) Zero reads across the ENTIRE function
        bool is_dead = !read_set.has(a.lhs);

        // (b) Unconditional overwrite at the call itself (`lhs = fn(...)`) or within <= 16
        //     straight-line same-indent statements after the call before any read/control-flow
        if (!is_dead) {
          if (call_assign.valid && call_assign.lhs.eq(a.lhs)) {
            is_dead = true;
          } else {
            uint32_t fwd_end = (c_idx + 1u + kMaxForward < ss.len) ? (c_idx + 1u + kMaxForward) : ss.len;
            for (uint32_t f = c_idx + 1u; f < fwd_end; ++f) {
              const StyleRec& fr = body[ss[f]];
              if (fr.removed()) continue;
              if (fr.indent != call_indent) break;
              if (!is_simple_stmt(fr) || starts_with_ctrl_kw(fr.code)) break;
              AssignPair fa = c_parse_assign(fr.code);
              if (fa.valid && fa.lhs.eq(a.lhs)) {
                if (c_count_ident(fa.rhs, a.lhs) == 0u) is_dead = true;
                break;
              }
              if (fa.valid) {
                if (c_count_ident(fa.rhs, a.lhs) > 0u) break;
              } else if (c_count_ident(fr.code, a.lhs) > 0u) {
                break;
              }
            }
          }
        }

        if (is_dead) {
          r.set_removed(true);
          changed = true;
        }
      }
    }

    return changed;
  }

  // ---- Step 5 Main Fixpoint Loop (JS L3363-3483) ----

  void run_main_fixpoint() {
    uint32_t max_rounds = (body.len > 400u) ? 12u : 24u;
    AVec<uint32_t> ss{};
    for (uint32_t round = 0u; round < max_rounds; ++round) {
      if (ctx.over_budget(body.len) || ctx.check_oom()) break;
      if (round > 0u) refresh_addr_taken();

      collect_stmt_idxs(ss);
      bool changed = !pinned.items.len && eliminate_dead_and_nops_indices(ctx, body, ss, false);
      changed = propagate_copies() || changed;
      changed = propagate_straight_line_copies() || changed;
      changed = merge_parameter_copies() || changed;
      changed = fold_callee_saved() || changed;
      changed = forward_substitute() || changed;
      changed = propagate_constants() || changed;
      changed = recover_divisions() || changed;
      changed = remove_write_only_locals(true) || changed;

      // Individual dead stores
      collect_stmt_idxs(ss);
      int8_t cf_cache = has_control_flow(ss) ? 1 : 0;
      for (uint32_t i = 0u; i < ss.len; ++i) {
        if (ctx.over_budget_step(body.len) || ctx.check_oom()) break;
        StyleRec& r = body[ss[i]];
        if (r.removed() || !is_simple_stmt(r)) continue;
        if (i > 0u && is_braceless_head(body[ss[i - 1u]].code)) continue;
        AssignPair a = c_parse_assign(r.code);
        if (!a.valid || !is_local(a.lhs) || protected_local(a.lhs) ||
            !dead_after(ss, i, a.lhs, 0u, 0u, cf_cache)) {
          continue;
        }
        if (c_is_pure_expr(a.rhs) && !has_atomic_builtin_call(a.rhs)) {
          r.set_removed(true);
          changed = true;
        } else {
          Str bc = c_bare_call(a.rhs);
          if (bc.n > 0u) {
            Str nc = build_stmt_semi(ctx.a, bc);
            if (nc.n > 0u) { r.code = nc; changed = true; }
          }
        }
      }

      changed = eliminate_dead_pre_call_stores() || changed;

      // Single literal assignment that dominates every read
      collect_stmt_idxs(ss);
      if (!has_control_flow(ss)) {
        for (uint32_t pi = 0u; pi < ss.len; ++pi) {
          if (ctx.check_oom()) break;
          StyleRec& rec = body[ss[pi]];
          if (rec.removed() || !is_simple_stmt(rec)) continue;
          if (pi > 0u && is_braceless_head(body[ss[pi - 1u]].code)) continue;
          AssignPair a = c_parse_assign(rec.code);
          if (!a.valid || !is_local(a.lhs) || !is_literal_re(a.rhs)) continue;
          Str name = a.lhs;
          if (protected_local(name)) continue;
          bool used_before = false;
          for (uint32_t k = 0u; k < pi; ++k) {
            if (!body[ss[k]].removed() && c_count_ident(body[ss[k]].code, name) > 0u) {
              used_before = true;
              break;
            }
          }
          if (used_before) continue;
          AVec<uint32_t> others{};
          int32_t last_read = -1;
          bool written_later = false;
          for (uint32_t k = pi + 1u; k < ss.len; ++k) {
            const StyleRec& rk = body[ss[k]];
            if (rk.removed() || c_count_ident(rk.code, name) == 0u) continue;
            if (c_writes_anywhere(rk.code, name)) { written_later = true; break; }
            if (!others.push(ctx.a, ss[k])) { ctx.oom = true; return; }
            last_read = static_cast<int32_t>(k);
          }
          if (written_later) continue;
          if (last_read >= 0) {
            bool escaped = false;
            for (uint32_t k = pi + 1u; k <= static_cast<uint32_t>(last_read); ++k) {
              if (!body[ss[k]].removed() && body[ss[k]].indent < rec.indent) {
                escaped = true;
                break;
              }
            }
            if (escaped) continue;
          }
          Str value = typed_constant(name, a.rhs);
          if (!value.n) continue;
          for (uint32_t oi = 0u; oi < others.len; ++oi) {
            body[others[oi]].code = c_replace_ident_one(ctx.a, body[others[oi]].code, name, value);
          }
          rec.set_removed(true);
          remove_decl(name);
          changed = true;
        }
      }

      // Cosmetics
      SimplifyEnv env{&types, sig.ret, ctx.reexecutable(), &float_names};
      for (uint32_t bi = 0u; bi < body.len; ++bi) {
        if (ctx.check_oom()) break;
        StyleRec& r = body[bi];
        if (r.removed() || r.blank() || is_decl_rec_id(r.rec_id)) continue;
        Str next = c_simplify_statement(ctx.a, simplify_expr(ctx, expose_literal_pairs(r.code), env), env);
        if (!next.eq(r.code)) { r.code = next; changed = true; }
      }
      if (!changed) break;
    }
  }

  // ---- 64->32 Narrowing (JS L3488-3612) ----

  void run_narrow_64_to_32() {
    refresh_addr_taken();
    AVec<uint32_t> cur_live{};
    collect_live_idxs(cur_live);
    if (ctx.check_oom()) return;

    IdIndex live_by_id{};
    for (uint32_t li = 0u; li < cur_live.len; ++li) {
      StrSet seen{};
      if (!collect_idents_js(ctx.a, body[cur_live[li]].code, seen)) { ctx.oom = true; return; }
      for (uint32_t si = 0u; si < seen.items.len; ++si) {
        if (!live_by_id.add_hit(ctx.a, seen.items[si], cur_live[li])) { ctx.oom = true; return; }
      }
    }

    // 1. Local 64->32 narrowing
    for (uint32_t di = 0u; di < decls.len; ++di) {
      if (ctx.check_oom()) return;
      DeclEntry& d = decls[di];
      Str name = d.name;
      if (d.removed || !(d.type.eq_c("uint64") || d.type.eq_c("uint64_t")) || protected_local(name)) continue;
      if (d.has_init && !(is_literal_re(d.init) || sig.params.has(d.init) || is_local(d.init))) continue;
      int32_t hp = live_by_id.find(name);
      if (hp < 0) continue;
      const AVec<uint32_t>& hits = live_by_id.entries[static_cast<uint32_t>(hp)].list;
      if (hits.len == 0u) continue;

      bool ok = true;
      uint32_t reads = 0u;
      for (uint32_t hi = 0u; hi < hits.len; ++hi) {
        const StyleRec& r = body[hits[hi]];
        if (r.rec_id == d.rec_id) continue;
        uint32_t total = c_count_ident(r.code, name);
        if (total == 0u) continue;
        AssignPair a = c_parse_assign(r.code);
        Str ret_expr{};
        bool is_rm = match_return_expr(r.code, ret_expr);
        bool own_write = a.valid && a.lhs.eq(name);
        bool has_rhs = a.valid || is_rm;
        Str rhs = a.valid ? a.rhs : ret_expr;
        Str inner{};
        bool is_u32_cast = false;
        bool has_inner = has_rhs && rhs_truncated32(rhs, inner, is_u32_cast);
        uint32_t reads_here = total - (own_write ? 1u : 0u);
        reads += reads_here;
        if (reads_here == 0u) {
          if (!own_write) { ok = false; break; }
          if (has_rhs && c_is_ptr_narrow_guard(rhs)) { ok = false; break; }
          continue;
        }
        uint32_t casted = count_casted_ident(r.code, name, true, true, false);
        if (casted == reads_here) continue;
        bool ret_32_ok = true;
        if (is_rm) {
          uint32_t ri = c_int_info(sig.ret);
          ret_32_ok = (sig.ret.eq_c("int32_t") || sig.ret.eq_c("int32") || sig.ret.eq_c("int") ||
                       sig.ret.eq_c("uint32_t") || sig.ret.eq_c("uint32") ||
                       (ri != 0u && c_int_width(ri) == 32u));
        }
        bool trunc_ctx = has_inner && is_trunc_safe(ctx.a, inner) && ret_32_ok;
        bool lhs_ok = true;
        if (a.valid) {
          uint32_t li = c_int_info(types.get(a.lhs));
          lhs_ok = (li != 0u && c_int_width(li) >= 32u);
        }
        if (trunc_ctx && lhs_ok) continue;
        ok = false;
        break;
      }
      if (!ok || reads == 0u) continue;

      d.type = str_c("uint32_t");
      int32_t dbi = find_body_by_rec_id(d.rec_id);
      if (dbi >= 0) {
        Str dc = body[static_cast<uint32_t>(dbi)].code;
        uint32_t skip = 0u;
        if (dc.starts_with_c("uint64_t") && dc.n > 8u && is_ws(dc.p[8])) skip = 8u;
        else if (dc.starts_with_c("uint64") && dc.n > 6u && is_ws(dc.p[6])) skip = 6u;
        if (skip > 0u) {
          while (skip < dc.n && is_ws(dc.p[skip])) ++skip;
          StrBuf sb{};
          if (sb.push_c(ctx.a, "uint32_t ") && sb.push_str(ctx.a, dc.slice(skip, dc.n))) {
            body[static_cast<uint32_t>(dbi)].code = sb.view();
          }
        }
      }
      set_type(name, str_c("uint32_t"));

      for (uint32_t hi = 0u; hi < hits.len; ++hi) {
        StyleRec& r = body[hits[hi]];
        if (r.rec_id == d.rec_id || c_count_ident(r.code, name) == 0u) continue;
        Str code = strip_casted_ident(ctx.a, r.code, name, false, true, false);
        AssignPair a = c_parse_assign(code);
        if (a.valid && a.lhs.eq(name)) {
          Str inner{};
          bool is_u32 = false;
          if (rhs_truncated32(a.rhs, inner, is_u32) && is_u32) {
            Str nc = build_assign(ctx.a, name, inner);
            if (nc.n > 0u) code = nc;
          }
        }
        r.code = c_drop_redundant_parens(ctx.a, code);
      }
    }

    // 2. Parameter 64->32 narrowing (non-reexecutable only)
    if (!ctx.reexecutable()) {
      for (uint32_t pi = 0u; pi < sig.params.items.len; ++pi) {
        if (ctx.check_oom()) return;
        Str param = sig.params.items[pi].key;
        Str ptype = sig.params.items[pi].val;
        uint32_t info = c_int_info(ptype);
        if (info == 0u || c_int_width(info) != 64u || is_written(param) || protected_local(param)) continue;
        int32_t hp = live_by_id.find(param);
        if (hp < 0) continue;
        const AVec<uint32_t>& hits = live_by_id.entries[static_cast<uint32_t>(hp)].list;
        if (hits.len == 0u) continue;

        uint32_t total = 0u;
        uint32_t s_cnt = 0u;
        uint32_t u_cnt = 0u;
        for (uint32_t hi = 0u; hi < hits.len; ++hi) {
          Str c = body[hits[hi]].code;
          total += c_count_ident(c, param);
          s_cnt += count_casted_ident(c, param, true, false, true);
          u_cnt += count_casted_ident(c, param, false, true, false);
        }
        if (total == 0u || s_cnt + u_cnt != total) continue;
        Str narrow = (s_cnt > 0u) ? str_c("int32_t") : str_c("uint32_t");
        for (uint32_t hi = 0u; hi < hits.len; ++hi) {
          StyleRec& r = body[hits[hi]];
          Str stripped = (s_cnt > 0u)
                             ? strip_casted_ident(ctx.a, r.code, param, true, false, true)
                             : strip_casted_ident(ctx.a, r.code, param, false, true, false);
          r.code = c_drop_redundant_parens(ctx.a, stripped);
        }
        sig_rec.code = rewrite_sig_param_type(ctx.a, sig_rec.code, param, narrow);
        sig.params.set(ctx.a, param, narrow);
        set_type(param, narrow);
      }
    }
  }

  // ---- Lightweight 4-round post-narrowing loop (JS L3615-3670) ----

  void run_post_narrow_loop() {
    AVec<uint32_t> ss{};
    for (uint32_t round = 0u; round < 4u; ++round) {
      if (ctx.over_budget(body.len) || ctx.check_oom()) break;
      if (round > 0u) refresh_addr_taken();

      collect_stmt_idxs(ss);
      bool changed = !pinned.items.len && eliminate_dead_and_nops_indices(ctx, body, ss, false);
      changed = propagate_copies() || changed;
      changed = propagate_straight_line_copies() || changed;
      changed = forward_substitute() || changed;
      changed = propagate_constants() || changed;
      changed = remove_write_only_locals(false) || changed;

      SimplifyEnv env{&types, sig.ret, ctx.reexecutable(), &float_names};
      for (uint32_t bi = 0u; bi < body.len; ++bi) {
        if (ctx.check_oom()) break;
        StyleRec& r = body[bi];
        if (r.removed() || r.blank() || is_decl_rec_id(r.rec_id)) continue;
        Str next = c_simplify_statement(ctx.a, simplify_expr(ctx, expose_literal_pairs(r.code), env), env);
        if (!next.eq(r.code)) { r.code = next; changed = true; }
      }
      if (!changed) break;
    }
  }

  // ---- Step 7: Renaming (v1..vN), comments, IDA typeMap, retype_pointers (JS L3675-3705) ----

  void run_step7_names_and_types(StrSet& renamed_float_names) {
    StrSet used{};
    if (!collect_idents_js(ctx.a, sig_rec.code, used)) { ctx.oom = true; return; }
    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      if (body[bi].removed() || body[bi].blank()) continue;
      if (!collect_idents_js(ctx.a, body[bi].code, used)) { ctx.oom = true; return; }
    }

    // Sort decl indices by body order (stable insertion sort)
    AVec<uint32_t> decl_order{};
    AVec<int32_t> decl_bpos{};
    for (uint32_t di = 0u; di < decls.len; ++di) {
      if (!decl_order.push(ctx.a, di) ||
          !decl_bpos.push(ctx.a, find_body_by_rec_id(decls[di].rec_id))) {
        ctx.oom = true;
        return;
      }
    }
    for (uint32_t i = 1u; i < decl_order.len; ++i) {
      uint32_t key_d = decl_order[i];
      int32_t key_p = decl_bpos[i];
      uint32_t j = i;
      while (j > 0u && decl_bpos[j - 1u] > key_p) {
        decl_order[j] = decl_order[j - 1u];
        decl_bpos[j] = decl_bpos[j - 1u];
        --j;
      }
      decl_order[j] = key_d;
      decl_bpos[j] = key_p;
    }

    StrSet will_rename{};
    for (uint32_t oi = 0u; oi < decl_order.len; ++oi) {
      const DeclEntry& d = decls[decl_order[oi]];
      Str name = d.name;
      if (!d.removed && is_renameable_name(name) && !sig.params.has(name) &&
          !ctx.is_protected_dwarf_name(name)) {
        if (!will_rename.add(ctx.a, name)) { ctx.oom = true; return; }
      }
    }

    StrMap rename{};
    uint32_t next_v = 1u;
    for (uint32_t oi = 0u; oi < decl_order.len; ++oi) {
      uint32_t di = decl_order[oi];
      const DeclEntry& d = decls[di];
      Str name = d.name;
      if (!will_rename.has(name)) continue;

      Str v{};
      for (;;) {
        StrBuf vb{};
        if (!vb.push_ch(ctx.a, 'v') || !vb.push_u64(ctx.a, next_v++)) { ctx.oom = true; return; }
        v = vb.view();
        if (!((used.has(v) && !will_rename.has(v)) || sig.params.has(v))) break;
      }
      if (!rename.set(ctx.a, name, v)) { ctx.oom = true; return; }

      Str stripped_reg = strip_trailing_underscore_digits(name);
      Str hex_off{};
      if (is_register_name(stripped_reg)) {
        StrBuf cb{};
        if (cb.push_c(ctx.a, "// ") && cb.push_str(ctx.a, stripped_reg)) {
          decl_reg_cmt[di] = cb.view();
        }
      } else if (match_local_sp_pos(name, hex_off)) {
        StrBuf cb{};
        if (cb.push_c(ctx.a, "// [sp+0x")) {
          for (uint32_t k = 0u; k < hex_off.n; ++k) {
            if (!cb.push_ch(ctx.a, to_upper_ch(hex_off.p[k]))) break;
          }
          if (cb.push_ch(ctx.a, ']')) decl_reg_cmt[di] = cb.view();
        }
      }
    }

    // Build IDA typeMap (all INT_TYPES except 'int' and 'size_t')
    StrMap type_map{};
    if (!ctx.reexecutable()) {
      static const struct { const char* k; const char* v; } kIdaTypes[] = {
        {"uint8", "unsigned __int8"}, {"uint8_t", "unsigned __int8"},
        {"int8", "__int8"}, {"int8_t", "__int8"},
        {"uint16", "unsigned __int16"}, {"uint16_t", "unsigned __int16"},
        {"int16", "__int16"}, {"int16_t", "__int16"},
        {"uint32", "unsigned int"}, {"uint32_t", "unsigned int"},
        {"int32", "int"}, {"int32_t", "int"},
        {"uint64", "unsigned __int64"}, {"uint64_t", "unsigned __int64"},
        {"int64", "__int64"}, {"int64_t", "__int64"},
        {"uintptr_t", "unsigned __int64"}, {"intptr_t", "__int64"},
        {"uint128", "unsigned __int128"}, {"int128", "__int128"},
      };
      for (uint32_t i = 0u; i < sizeof(kIdaTypes) / sizeof(kIdaTypes[0]); ++i) {
        if (!type_map.set(ctx.a, str_c(kIdaTypes[i].k), str_c(kIdaTypes[i].v))) {
          ctx.oom = true;
          return;
        }
      }
    }

    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      if (ctx.check_oom()) return;
      StyleRec& r = body[bi];
      if (r.removed() || r.blank()) continue;
      Str code = c_replace_idents(ctx.a, r.code, rename);
      if (!ctx.reexecutable()) {
        code = c_replace_idents(ctx.a, code, type_map);
      }
      r.code = code;
    }

    for (uint32_t di = 0u; di < decls.len; ++di) {
      if (decls[di].removed || decl_reg_cmt[di].n == 0u) continue;
      int32_t bi = find_body_by_rec_id(decls[di].rec_id);
      if (bi >= 0 && body[static_cast<uint32_t>(bi)].cmt.n == 0u) {
        body[static_cast<uint32_t>(bi)].cmt = decl_reg_cmt[di];
      }
    }

    if (!ctx.reexecutable()) {
      sig_rec.code = c_replace_idents(ctx.a, sig_rec.code, type_map);
      retype_pointers(ctx, sig_rec, body, sig);
    }

    renamed_float_names.clear();
    for (uint32_t ti = 0u; ti < types.items.len; ++ti) {
      Str orig = types.items[ti].key;
      Str t = types.items[ti].val;
      if (is_float_type(t)) {
        Str rn = rename.get(orig);
        if (!renamed_float_names.add(ctx.a, rn.n > 0u ? rn : orig)) {
          ctx.oom = true;
          return;
        }
      }
    }
  }
};

}  // namespace

// ============================================================================
// Public Cross-TU Entry Points (declared in ida_style_common.hpp)
// ============================================================================

static Str norm_decl_type_str(VolatileArena& a, Str type) {
  // JS normType: replace(/\s+/g, ' ').replace(/\s*\*/g, ' *').trim()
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

bool eliminate_dead_and_nops(StyleCtx& ctx, AVec<StyleRec>& body, bool strip_void) {
  AVec<uint32_t> idxs{};
  if (!idxs.reserve(ctx.a, body.len)) { ctx.oom = true; return false; }
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (!body[i].removed() && !body[i].blank()) {
      if (!idxs.push(ctx.a, i)) { ctx.oom = true; return false; }
    }
  }
  if (ctx.check_oom()) return false;
  return eliminate_dead_and_nops_indices(ctx, body, idxs, strip_void);
}


// ============================================================================
// Round 3 Lane 3:
//   1. Extended *(uint128 *) bulk-copy -> memcpy/memmove
//   2. Read-only pointer-shadow declaration folding (`T *t2 = (T *)src;`)
// ============================================================================

static bool has_const_kw_opt(Str t) {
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

static bool has_side_effect_opt(Str s) {
  for (uint32_t i = 0u; i < s.n; ++i) {
    char c = s.p[i];
    if (c == '+' && i + 1u < s.n && s.p[i + 1u] == '+') return true;
    if (c == '-' && i + 1u < s.n && s.p[i + 1u] == '-') return true;
    if (c == '=' && (i == 0u || (s.p[i - 1u] != '!' && s.p[i - 1u] != '=' &&
                                  s.p[i - 1u] != '<' && s.p[i - 1u] != '>')) &&
        (i + 1u >= s.n || s.p[i + 1u] != '=')) return true;
    if (c == '(' && i > 0u) {
      uint32_t q = i;
      while (q > 0u && is_ws(s.p[q - 1u])) --q;
      if (q > 0u && is_word(s.p[q - 1u])) {
        uint32_t st = q;
        while (st > 0u && is_word(s.p[st - 1u])) --st;
        Str fn = s.slice(st, q);
        if (!fn.eq_c("sizeof")) return true;
      }
    }
  }
  return false;
}

static bool is_ident_exact_opt(Str s) {
  if (s.empty() || !is_ident_start(s.p[0])) return false;
  for (uint32_t i = 1u; i < s.n; ++i) {
    if (!is_word(s.p[i])) return false;
  }
  return true;
}

static Str strip_parens_opt(Str s) {
  s = s.trim();
  while (s.n >= 2u && s.p[0] == '(' && s.p[s.n - 1u] == ')') {
    int depth = 0;
    bool wraps = true;
    for (uint32_t i = 0u; i + 1u < s.n; ++i) {
      if (s.p[i] == '(') ++depth;
      else if (s.p[i] == ')') {
        --depth;
        if (depth == 0) { wraps = false; break; }
      }
    }
    if (!wraps) break;
    s = s.slice(1u, s.n - 1u).trim();
  }
  return s;
}

static bool is_simple_addr_of_opt(Str s, Str& out_base, bool& out_is_global, bool& out_has_deref_chain) {
  s = strip_parens_opt(s);
  if (s.n < 2u || s.p[0] != '&' || s.p[1] == '&') return false;
  Str rest = s.slice(1u, s.n).trim();
  if (rest.empty() || !is_ident_start(rest.p[0])) return false;
  uint32_t p = 0u;
  while (p < rest.n && is_word(rest.p[p])) ++p;
  Str base = rest.slice(0u, p);
  bool deref_chain = false;
  while (p < rest.n) {
    if (rest.p[p] == '.') {
      ++p;
      if (p >= rest.n || !is_ident_start(rest.p[p])) return false;
      while (p < rest.n && is_word(rest.p[p])) ++p;
    } else if (rest.p[p] == '-' && p + 1u < rest.n && rest.p[p + 1u] == '>') {
      deref_chain = true;
      p += 2u;
      if (p >= rest.n || !is_ident_start(rest.p[p])) return false;
      while (p < rest.n && is_word(rest.p[p])) ++p;
    } else if (rest.p[p] == '[') {
      deref_chain = true;
      int d = 1;
      ++p;
      while (p < rest.n && d > 0) {
        if (rest.p[p] == '[') ++d;
        else if (rest.p[p] == ']') --d;
        ++p;
      }
      if (d != 0) return false;
    } else {
      return false;
    }
  }
  out_base = base;
  out_is_global = base.starts_with_c("global_") || base.starts_with_c("__hex_global_");
  out_has_deref_chain = deref_chain;
  return true;
}

static bool is_single_u128_ptr_type_opt(Str ty) {
  if (ty.empty() || has_const_kw_opt(ty)) return false;
  uint32_t stars = 0u;
  int32_t first_star = -1;
  for (uint32_t i = 0u; i < ty.n; ++i) {
    if (ty.p[i] == '*') {
      if (first_star < 0) first_star = static_cast<int32_t>(i);
      ++stars;
    }
  }
  if (stars != 1u || first_star <= 0) return false;
  Str base = ty.slice(0u, static_cast<uint32_t>(first_star)).trim();
  return is_u128_decl_type(base);
}

static void collect_const_decl_names_opt(VolatileArena& a, Str code, StrSet& const_vars) {
  if (!has_const_kw_opt(code)) return;
  int32_t cmt = code.find_c("//");
  Str s = (cmt >= 0) ? code.slice(0u, static_cast<uint32_t>(cmt)).trim() : code.trim();
  if (s.n < 8u || s.p[s.n - 1u] != ';') return;
  s = s.slice(0u, s.n - 1u).trim();
  if (starts_with_word_c(s, "return") || starts_with_word_c(s, "if") ||
      starts_with_word_c(s, "while") || starts_with_word_c(s, "for") ||
      starts_with_word_c(s, "goto") || starts_with_word_c(s, "switch")) return;
  // For inline `const struct { ... } name = ...;`, strip the `{ ... }` body first
  int32_t lb = s.find_char('{');
  if (lb >= 0) {
    int d = 0;
    int32_t rb = -1;
    for (uint32_t i = static_cast<uint32_t>(lb); i < s.n; ++i) {
      if (s.p[i] == '{') ++d;
      else if (s.p[i] == '}') { --d; if (d == 0) { rb = static_cast<int32_t>(i); break; } }
    }
    if (rb > lb) s = s.slice(static_cast<uint32_t>(rb) + 1u, s.n).trim();
  }
  // Walk comma-separated declarators at depth 0
  int depth = 0;
  uint32_t seg_start = 0u;
  for (uint32_t i = 0u; i <= s.n; ++i) {
    char ch = (i < s.n) ? s.p[i] : ',';
    if (i < s.n && (ch == '(' || ch == '[' || ch == '{')) { ++depth; continue; }
    if (i < s.n && (ch == ')' || ch == ']' || ch == '}')) { --depth; continue; }
    if (depth == 0 && ch == ',') {
      Str it = s.slice(seg_start, i).trim();
      seg_start = i + 1u;
      int id = 0;
      for (uint32_t k = 0u; k < it.n; ++k) {
        if (it.p[k] == '(' || it.p[k] == '[' || it.p[k] == '{') ++id;
        else if (it.p[k] == ')' || it.p[k] == ']' || it.p[k] == '}') --id;
        else if (it.p[k] == '=' && id == 0) { it = it.slice(0u, k).trim(); break; }
      }
      int32_t end = static_cast<int32_t>(it.n);
      int32_t lbr = it.find_char('[');
      if (lbr > 0) end = lbr;
      while (end > 0 && is_ws(it.p[end - 1])) --end;
      int32_t st = end;
      while (st > 0 && is_word(it.p[st - 1])) --st;
      if (end > st && is_ident_start(it.p[st])) {
        Str nm = it.slice(static_cast<uint32_t>(st), static_cast<uint32_t>(end));
        if (!nm.eq_c("const") && !nm.eq_c("struct")) const_vars.add(a, nm);
      }
    }
  }
}

// Check if `expr` is a valid C11 pointer expression (never a bare integer, never float/double).
// Sets `out_is_const`, `out_is_global`, and `out_base`.
static bool classify_ptr_expr_opt(
    Str expr, const StrMap& ptr_types, const StrMap& arr_types, const StrSet& const_vars,
    bool& out_is_const, bool& out_is_global, Str& out_base) {
  Str e = strip_parens_opt(expr);
  if (e.empty() || has_side_effect_opt(e)) return false;

  auto is_addr_const = [&](Str base, bool is_glob, bool has_deref_chain) -> bool {
    if (is_glob || const_vars.has(base)) return true;
    Str pt = ptr_types.get(base);
    Str at = arr_types.get(base);
    if ((pt.n > 0u && has_const_kw_opt(pt)) || (at.n > 0u && has_const_kw_opt(at))) return true;
    if (has_deref_chain && pt.empty() && at.empty()) return true;
    return false;
  };

  // Case 1: `&obj`
  bool has_deref_chain = false;
  if (is_simple_addr_of_opt(e, out_base, out_is_global, has_deref_chain)) {
    out_is_const = is_addr_const(out_base, out_is_global, has_deref_chain);
    return true;
  }

  // Case 2: plain pointer or array identifier
  if (is_ident_exact_opt(e)) {
    Str at = arr_types.get(e);
    if (at.n > 0u) {
      out_base = e;
      out_is_const = has_const_kw_opt(at) || const_vars.has(e);
      out_is_global = e.starts_with_c("global_") || e.starts_with_c("__hex_global_");
      return true;
    }
    Str pt = ptr_types.get(e);
    if (pt.n > 0u && pt.find_char('*') >= 0 && pt.find_c("(*)") < 0) {
      out_base = e;
      out_is_const = has_const_kw_opt(pt) || const_vars.has(e);
      out_is_global = e.starts_with_c("global_") || e.starts_with_c("__hex_global_");
      return true;
    }
    return false;
  }

  // Case 3: `(&obj + off)` or `(ptr_or_arr + off)` (single top-level '+' or '-')
  int depth = 0;
  int32_t op_pos = -1;
  for (uint32_t i = 0u; i < e.n; ++i) {
    char c = e.p[i];
    if (c == '(' || c == '[') ++depth;
    else if (c == ')' || c == ']') --depth;
    else if (depth == 0 && (c == '+' || c == '-') && i > 0u) {
      if (op_pos >= 0) return false;
      op_pos = static_cast<int32_t>(i);
    }
  }
  if (op_pos > 0) {
    Str lhs = e.slice(0u, static_cast<uint32_t>(op_pos)).trim();
    Str rhs = e.slice(static_cast<uint32_t>(op_pos) + 1u, e.n).trim();
    if (rhs.empty() || rhs.find_char('(') >= 0) return false;
    // Reject pointer subtraction `p - q` (produces integer ptrdiff_t)
    if (e.p[op_pos] == '-' && is_ident_exact_opt(rhs) &&
        (ptr_types.get(rhs).n > 0u || arr_types.get(rhs).n > 0u)) {
      return false;
    }
    if (is_simple_addr_of_opt(lhs, out_base, out_is_global, has_deref_chain)) {
      out_is_const = is_addr_const(out_base, out_is_global, has_deref_chain);
      return true;
    }
    if (is_ident_exact_opt(lhs)) {
      Str at = arr_types.get(lhs);
      if (at.n > 0u) {
        out_base = lhs;
        out_is_const = has_const_kw_opt(at) || const_vars.has(lhs);
        out_is_global = lhs.starts_with_c("global_") || lhs.starts_with_c("__hex_global_");
        return true;
      }
      Str pt = ptr_types.get(lhs);
      if (pt.n > 0u && pt.find_char('*') >= 0 && pt.find_c("(*)") < 0 &&
          pt.find_c("void") < 0) {
        out_base = lhs;
        out_is_const = has_const_kw_opt(pt) || const_vars.has(lhs);
        out_is_global = lhs.starts_with_c("global_") || lhs.starts_with_c("__hex_global_");
        return true;
      }
    }
  }
  return false;
}

// Parse inline anonymous struct local decls like:
// `struct { uint128 f0; uint128 f16; uint8_t _pad_end[12]; } local_s_80 = {0};`
// and record `local_s_80.f0`, `local_s_80.f16` as addressable non-const uint128 fields.
static void collect_u128_struct_fields_opt(
    VolatileArena& a, Str code, StrSet& u128_fields, StrSet& struct_locals) {
  Str s = code.trim();
  if (!s.starts_with_c("struct")) return;
  if (has_const_kw_opt(s)) return;
  int32_t lb = s.find_char('{');
  if (lb < 0) return;
  int depth = 0;
  int32_t rb = -1;
  for (uint32_t i = static_cast<uint32_t>(lb); i < s.n; ++i) {
    if (s.p[i] == '{') ++depth;
    else if (s.p[i] == '}') {
      --depth;
      if (depth == 0) { rb = static_cast<int32_t>(i); break; }
    }
  }
  if (rb <= lb) return;
  Str after = s.slice(static_cast<uint32_t>(rb) + 1u, s.n).trim();
  if (after.empty() || !is_ident_start(after.p[0])) return;
  uint32_t np = 0u;
  while (np < after.n && is_word(after.p[np])) ++np;
  Str var_name = after.slice(0u, np);
  if (np < after.n && after.p[np] == '[') return;
  struct_locals.add(a, var_name);

  Str fields_str = s.slice(static_cast<uint32_t>(lb) + 1u, static_cast<uint32_t>(rb));
  uint32_t pos = 0u;
  while (pos < fields_str.n) {
    int32_t sc = fields_str.find_char(';', pos);
    if (sc < 0) break;
    Str fdecl = fields_str.slice(pos, static_cast<uint32_t>(sc)).trim();
    pos = static_cast<uint32_t>(sc) + 1u;
    // Skip bitfields (`:`) and arrays (`[`) and pointers (`*`)
    if (fdecl.empty() || fdecl.find_char(':') >= 0 || fdecl.find_char('[') >= 0 ||
        fdecl.find_char('*') >= 0 || has_const_kw_opt(fdecl)) continue;
    Str rest{};
    if (starts_with_word_c(fdecl, "uint128")) rest = fdecl.slice(7u, fdecl.n).trim();
    else if (fdecl.starts_with_c("unsigned __int128") && fdecl.n > 17u && is_ws(fdecl.p[17])) {
      rest = fdecl.slice(18u, fdecl.n).trim();
    } else if (starts_with_word_c(fdecl, "__uint128_t")) {
      rest = fdecl.slice(11u, fdecl.n).trim();
    } else {
      continue;
    }
    if (is_ident_exact_opt(rest)) {
      StrBuf kb{};
      if (kb.push_str(a, var_name) && kb.push_ch(a, '.') && kb.push_str(a, rest)) {
        u128_fields.add(a, kb.view());
      }
    }
  }
}

static bool is_addressable_u128_lvalue_opt(
    Str expr, const StrSet& u128_scalars, const StrSet& u128_arrays,
    const StrSet& u128_ptrs, const StrSet& u128_fields, Str& out_base) {
  Str e = expr.trim();
  if (e.empty() || has_side_effect_opt(e)) return false;
  // 1. Plain declared uint128 scalar local
  if (is_ident_exact_opt(e)) {
    if (u128_scalars.has(e)) { out_base = e; return true; }
    return false;
  }
  // 2. Declared inline-struct uint128 field `local_s.f0`
  if (u128_fields.has(e)) {
    int32_t dot = e.find_char('.');
    out_base = (dot > 0) ? e.slice(0u, static_cast<uint32_t>(dot)) : e;
    return true;
  }
  // 3. Declared uint128 array or pointer subscript `arr[idx]`
  if (is_ident_start(e.p[0])) {
    uint32_t p = 0u;
    while (p < e.n && is_word(e.p[p])) ++p;
    Str base = e.slice(0u, p);
    if (p < e.n && e.p[p] == '[' && e.p[e.n - 1u] == ']') {
      int d = 0;
      bool closes_at_end = true;
      for (uint32_t k = p; k < e.n; ++k) {
        if (e.p[k] == '[') ++d;
        else if (e.p[k] == ']') {
          --d;
          if (d == 0 && k + 1u != e.n) { closes_at_end = false; break; }
        }
      }
      if (closes_at_end && d == 0 && (u128_arrays.has(base) || u128_ptrs.has(base))) {
        out_base = base;
        return true;
      }
    }
  }
  return false;
}

static void rewrite_u128_bulk_copies_opt(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  if (!ctx.reexecutable()) return;
  VolatileArena& a = ctx.a;

  StrSet u128_scalars{};
  StrSet u128_arrays{};
  StrSet u128_ptrs{};
  StrSet u128_fields{};
  StrSet struct_locals{};
  StrSet const_vars{};
  StrMap ptr_types{};
  StrMap arr_types{};

  for (uint32_t pi = 0u; pi < sig.params.items.len; ++pi) {
    Str pname = sig.params.items[pi].key;
    Str pty = sig.params.items[pi].val;
    if (has_const_kw_opt(pty)) const_vars.add(a, pname);
    if (pty.find_char('*') >= 0) {
      ptr_types.set(a, pname, pty);
      if (is_single_u128_ptr_type_opt(pty)) u128_ptrs.add(a, pname);
    }
  }

  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    Str c = r.code.trim();
    if (has_const_kw_opt(c)) {
      collect_const_decl_names_opt(a, c, const_vars);
    }
    if (c.starts_with_c("struct")) {
      collect_u128_struct_fields_opt(a, c, u128_fields, struct_locals);
      // Also record `struct Foo *p;` / `struct Foo const *p;` pointer decls
      if (c.find_char('{') < 0 && c.find_char('*') >= 0 && is_decl_rec(r)) {
        ParsedDecl sd = parse_decl(r.code);
        if (sd.valid && sd.name.n > 0u && !sd.is_array) ptr_types.set(a, sd.name, sd.type);
      }
      continue;
    }
    if (!is_decl_rec(r)) continue;
    ParsedDecl d = parse_decl(r.code);
    if (d.valid && d.name.n > 0u) {
      if (has_const_kw_opt(d.type)) const_vars.add(a, d.name);
      if (d.is_array) {
        arr_types.set(a, d.name, d.type);
        if (!has_const_kw_opt(d.type) && is_u128_decl_type(d.type)) u128_arrays.add(a, d.name);
      } else if (d.type.find_char('*') >= 0) {
        ptr_types.set(a, d.name, d.type);
        if (is_single_u128_ptr_type_opt(d.type)) u128_ptrs.add(a, d.name);
      } else if (!has_const_kw_opt(d.type) && is_u128_decl_type(d.type)) {
        u128_scalars.add(a, d.name);
      }
    } else if (r.code.find_char('[') < 0 && r.code.find_char('*') < 0 && r.code.find_char('(') < 0) {
      if (c.n > 2u && c.p[c.n - 1u] == ';') {
        Str dc = c.slice(0u, c.n - 1u).trim();
        Str rest{};
        if (starts_with_word_c(dc, "uint128")) rest = dc.slice(7u, dc.n).trim();
        else if (dc.starts_with_c("unsigned __int128") && dc.n > 17u && is_ws(dc.p[17])) {
          rest = dc.slice(18u, dc.n).trim();
        } else if (starts_with_word_c(dc, "__uint128_t")) {
          rest = dc.slice(11u, dc.n).trim();
        }
        if (rest.n > 0u) {
          uint32_t pos = 0u;
          while (pos < rest.n) {
            int32_t comma = rest.find_char(',', pos);
            Str seg = (comma >= 0) ? rest.slice(pos, static_cast<uint32_t>(comma)).trim()
                                   : rest.slice(pos, rest.n).trim();
            if (seg.n > 0u && is_ident_start(seg.p[0])) {
              uint32_t ne = 0u;
              while (ne < seg.n && is_word(seg.p[ne])) ++ne;
              u128_scalars.add(a, seg.slice(0u, ne));
            }
            if (comma < 0) break;
            pos = static_cast<uint32_t>(comma) + 1u;
          }
        }
      }
    }
  }
  if (ctx.check_oom()) return;

  for (uint32_t i = 0u; i < body.len; ++i) {
    StyleRec& r = body[i];
    if (r.removed() || r.blank() || is_decl_rec(r)) continue;
    Str s = r.code.trim();
    if (s.n < 16u || s.p[s.n - 1u] != ';') continue;
    if (s.find_c("uint128") < 0 && s.find_c("__int128") < 0 && s.find_c("__uint128_t") < 0) {
      continue;
    }
    // Find single top-level `=`
    int depth = 0;
    int32_t eq = -1;
    bool bad_eq = false;
    for (uint32_t k = 0u; k + 1u < s.n; ++k) {
      char ch = s.p[k];
      if (ch == '(' || ch == '[') ++depth;
      else if (ch == ')' || ch == ']') --depth;
      else if (depth == 0 && ch == '=') {
        if (k > 0u && (s.p[k - 1u] == '!' || s.p[k - 1u] == '=' || s.p[k - 1u] == '<' ||
                       s.p[k - 1u] == '>' || s.p[k - 1u] == '+' || s.p[k - 1u] == '-' ||
                       s.p[k - 1u] == '*' || s.p[k - 1u] == '/' || s.p[k - 1u] == '%' ||
                       s.p[k - 1u] == '&' || s.p[k - 1u] == '|' || s.p[k - 1u] == '^')) {
          bad_eq = true; break;
        }
        if (k + 1u < s.n && s.p[k + 1u] == '=') { bad_eq = true; break; }
        if (eq >= 0) { bad_eq = true; break; }
        eq = static_cast<int32_t>(k);
      }
    }
    if (bad_eq || eq <= 0) continue;
    Str lhs = s.slice(0u, static_cast<uint32_t>(eq)).trim();
    Str rhs = s.slice(static_cast<uint32_t>(eq) + 1u, s.n - 1u).trim();

    // Form A: `lhs_u128_lvalue = *(uint128 *)src_ptr;` -> `memcpy/memmove(&lhs, src_ptr, 16);`
    Str src_ptr{};
    if (parse_u128_deref_expr(rhs, src_ptr)) {
      Str lhs_base{};
      if (is_addressable_u128_lvalue_opt(lhs, u128_scalars, u128_arrays, u128_ptrs, u128_fields, lhs_base)) {
        bool src_const = false, src_glob = false;
        Str src_base{};
        if (classify_ptr_expr_opt(src_ptr, ptr_types, arr_types, const_vars, src_const, src_glob, src_base)) {
          bool lhs_is_local = u128_scalars.has(lhs_base) || u128_arrays.has(lhs_base) || struct_locals.has(lhs_base);
          bool disjoint = (lhs_is_local && src_glob) ||
                          (lhs_is_local && (arr_types.get(src_base).n > 0u || u128_scalars.has(src_base)) && !lhs_base.eq(src_base));
          StrBuf nb{};
          if (nb.push_c(a, disjoint ? "memcpy(&" : "memmove(&") &&
              nb.push_str(a, lhs) && nb.push_c(a, ", ") &&
              nb.push_str(a, src_ptr) && nb.push_c(a, ", 16);")) {
            r.code = nb.view();
          }
          continue;
        }
      }
    }

    // Form B: `*(uint128 *)dst_ptr = local_u128_lvalue;` -> `memcpy/memmove(dst_ptr, &rhs, 16);`
    Str dst_ptr{};
    if (parse_u128_deref_expr(lhs, dst_ptr)) {
      Str rhs_base{};
      if (is_addressable_u128_lvalue_opt(rhs, u128_scalars, u128_arrays, u128_ptrs, u128_fields, rhs_base)) {
        bool dst_const = false, dst_glob = false;
        Str dst_base{};
        if (classify_ptr_expr_opt(dst_ptr, ptr_types, arr_types, const_vars, dst_const, dst_glob, dst_base) && !dst_const) {
          bool rhs_is_local = u128_scalars.has(rhs_base) || u128_arrays.has(rhs_base) || struct_locals.has(rhs_base);
          bool disjoint = (rhs_is_local && dst_glob) ||
                          (rhs_is_local && (arr_types.get(dst_base).n > 0u || u128_scalars.has(dst_base)) && !rhs_base.eq(dst_base));
          StrBuf nb{};
          if (nb.push_c(a, disjoint ? "memcpy(" : "memmove(") &&
              nb.push_str(a, dst_ptr) && nb.push_c(a, ", &") &&
              nb.push_str(a, rhs) && nb.push_c(a, ", 16);")) {
            r.code = nb.view();
          }
        }
      }
    }
  }
}

static bool ident_is_mutated_or_addr_or_sizeof_opt(const AVec<StyleRec>& body, uint32_t skip_idx, Str name) {
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (i == skip_idx) continue;
    const StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    Str s = r.code;
    if (!s.has_word(name)) continue;
    // Strip trailing comment
    int32_t cmt = s.find_c("//");
    if (cmt >= 0) s = s.slice(0u, static_cast<uint32_t>(cmt));
    uint32_t pos = 0u;
    while (pos + name.n <= s.n) {
      if (s.p[pos] == '"' || s.p[pos] == '\'') {
        char q = s.p[pos++];
        while (pos < s.n) {
          if (s.p[pos] == '\\') { pos += 2u; continue; }
          if (s.p[pos] == q) { ++pos; break; }
          ++pos;
        }
        continue;
      }
      if (bytes_eq(s.p + pos, name.p, name.n)) {
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + name.n == s.n || !is_word(s.p[pos + name.n]));
        if (lb && rb) {
          // Skip member access `.name` or `->name`
          int32_t prev = static_cast<int32_t>(pos) - 1;
          while (prev >= 0 && is_ws(s.p[prev])) --prev;
          if (prev >= 0 && (s.p[prev] == '.' || (s.p[prev] == '>' && prev > 0 && s.p[prev - 1] == '-'))) {
            pos += name.n;
            continue;
          }
          // Check `&(name)`, `++(name)`, `--(name)`, `sizeof((name))`
          int32_t p2 = prev;
          while (p2 >= 0 && (is_ws(s.p[p2]) || s.p[p2] == '(')) --p2;
          if (p2 >= 0) {
            if (s.p[p2] == '&' && (p2 == 0 || s.p[p2 - 1] != '&')) return true;
            if (p2 > 0 && ((s.p[p2] == '+' && s.p[p2 - 1] == '+') ||
                           (s.p[p2] == '-' && s.p[p2 - 1] == '-'))) return true;
            if (p2 >= 5 && s.slice(static_cast<uint32_t>(p2 - 5), static_cast<uint32_t>(p2 + 1)).eq_c("sizeof")) {
              return true;
            }
          }
          // Check `(name)++`, `(name)--`, `(name) =`, `(name) +=`, etc.
          uint32_t after = pos + name.n;
          while (after < s.n && (is_ws(s.p[after]) || s.p[after] == ')')) ++after;
          if (after < s.n) {
            char ac = s.p[after];
            if (ac == '=' && (after + 1u >= s.n || s.p[after + 1u] != '=')) return true;
            if (after + 1u < s.n) {
              char ac2 = s.p[after + 1u];
              if ((ac == '+' && ac2 == '+') || (ac == '-' && ac2 == '-')) return true;
              if ((ac == '+' || ac == '-' || ac == '*' || ac == '/' || ac == '%' ||
                   ac == '&' || ac == '|' || ac == '^') && ac2 == '=') return true;
            }
            if (after + 2u < s.n && ((ac == '<' && s.p[after + 1u] == '<') ||
                                     (ac == '>' && s.p[after + 1u] == '>')) && s.p[after + 2u] == '=') {
              return true;
            }
          }
        }
      }
      ++pos;
    }
  }
  return false;
}

static bool void_ptr_has_deref_or_arith_opt(const AVec<StyleRec>& body, uint32_t skip_idx, Str name) {
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (i == skip_idx) continue;
    const StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    Str s = r.code;
    if (!s.has_word(name)) continue;
    int32_t cmt = s.find_c("//");
    if (cmt >= 0) s = s.slice(0u, static_cast<uint32_t>(cmt));
    uint32_t pos = 0u;
    while (pos + name.n <= s.n) {
      if (s.p[pos] == '"' || s.p[pos] == '\'') {
        char q = s.p[pos++];
        while (pos < s.n) {
          if (s.p[pos] == '\\') { pos += 2u; continue; }
          if (s.p[pos] == q) { ++pos; break; }
          ++pos;
        }
        continue;
      }
      if (bytes_eq(s.p + pos, name.p, name.n) &&
          (pos == 0u || !is_word(s.p[pos - 1u])) &&
          (pos + name.n == s.n || !is_word(s.p[pos + name.n]))) {
        int32_t prev = static_cast<int32_t>(pos) - 1;
        while (prev >= 0 && (is_ws(s.p[prev]) || s.p[prev] == '(')) --prev;
        if (prev >= 0 && (s.p[prev] == '*' || s.p[prev] == '+' || s.p[prev] == '-' ||
                          s.p[prev] == '?' || s.p[prev] == ':')) {
          return true;
        }
        uint32_t after = pos + name.n;
        while (after < s.n && (is_ws(s.p[after]) || s.p[after] == ')')) ++after;
        if (after < s.n && (s.p[after] == '[' || s.p[after] == '+' || s.p[after] == '-' ||
                            s.p[after] == '?' || s.p[after] == ':')) {
          return true;
        }
      }
      ++pos;
    }
  }
  return false;
}

static bool has_inner_shadow_decl_opt(const AVec<StyleRec>& body, uint8_t body_indent, Str name) {
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.removed() || r.blank() || r.indent <= body_indent) continue;
    if (!r.code.has_word(name)) continue;
    if (is_decl_rec(r)) {
      ParsedDecl d = parse_decl(r.code);
      if (d.valid && d.name.eq(name)) return true;
      // Conservative multi-declarator fallback on inner-scope decl lines
      if (!d.valid) return true;
    }
  }
  return false;
}

static Str replace_ident_safe_opt(VolatileArena& a, Str s, Str from, Str to) {
  if (!s.has_word(from)) return s;
  StrBuf sb{};
  bool changed = false;
  uint32_t pos = 0u;
  while (pos < s.n) {
    if (s.p[pos] == '/' && pos + 1u < s.n && s.p[pos + 1u] == '/') {
      if (!sb.push_str(a, s.slice(pos, s.n))) return s;
      break;
    }
    if (s.p[pos] == '"' || s.p[pos] == '\'') {
      uint32_t st = pos;
      char q = s.p[pos++];
      while (pos < s.n) {
        if (s.p[pos] == '\\') { pos += 2u; continue; }
        if (s.p[pos] == q) { ++pos; break; }
        ++pos;
      }
      if (!sb.push_str(a, s.slice(st, pos))) return s;
      continue;
    }
    if (pos + from.n <= s.n && bytes_eq(s.p + pos, from.p, from.n) &&
        (pos == 0u || !is_word(s.p[pos - 1u])) &&
        (pos + from.n == s.n || !is_word(s.p[pos + from.n]))) {
      int32_t prev = static_cast<int32_t>(pos) - 1;
      while (prev >= 0 && is_ws(s.p[prev])) --prev;
      bool is_member = (prev >= 0 && (s.p[prev] == '.' ||
                        (s.p[prev] == '>' && prev > 0 && s.p[prev - 1] == '-')));
      if (!is_member) {
        if (!sb.push_str(a, to)) return s;
        pos += from.n;
        changed = true;
        continue;
      }
    }
    if (!sb.push_ch(a, s.p[pos++])) return s;
  }
  return changed ? sb.view() : s;
}

static Str norm_decl_type_str(VolatileArena& a, Str type);

// out_s: 0 = unsigned, 1 = signed, 2 = plain `char` (implementation-defined signedness)
static bool parse_scalar_int_ptr_elem_opt(Str norm_ptr_ty, uint8_t& out_w, uint8_t& out_s) {
  if (norm_ptr_ty.empty() || has_const_kw_opt(norm_ptr_ty)) return false;
  uint32_t stars = 0u;
  int32_t first_star = -1;
  for (uint32_t i = 0u; i < norm_ptr_ty.n; ++i) {
    if (norm_ptr_ty.p[i] == '*') {
      if (first_star < 0) first_star = static_cast<int32_t>(i);
      ++stars;
    }
  }
  if (stars != 1u || first_star <= 0 || static_cast<uint32_t>(first_star) + 1u != norm_ptr_ty.n) return false;
  Str e = norm_ptr_ty.slice(0u, static_cast<uint32_t>(first_star)).trim();
  if (e.eq_c("char")) { out_w = 8u; out_s = 2u; return true; }
  if (e.eq_c("int8_t") || e.eq_c("signed char") || e.eq_c("__int8")) { out_w = 8u; out_s = 1u; return true; }
  if (e.eq_c("uint8_t") || e.eq_c("unsigned char") || e.eq_c("unsigned __int8") || e.eq_c("uint8") || e.eq_c("_BYTE")) { out_w = 8u; out_s = 0u; return true; }
  if (e.eq_c("int16_t") || e.eq_c("short") || e.eq_c("signed short") || e.eq_c("__int16")) { out_w = 16u; out_s = 1u; return true; }
  if (e.eq_c("uint16_t") || e.eq_c("unsigned short") || e.eq_c("unsigned __int16") || e.eq_c("uint16") || e.eq_c("_WORD")) { out_w = 16u; out_s = 0u; return true; }
  if (e.eq_c("int32_t") || e.eq_c("int") || e.eq_c("signed int") || e.eq_c("signed") || e.eq_c("__int32")) { out_w = 32u; out_s = 1u; return true; }
  if (e.eq_c("uint32_t") || e.eq_c("unsigned int") || e.eq_c("unsigned") || e.eq_c("unsigned __int32") || e.eq_c("uint32") || e.eq_c("_DWORD")) { out_w = 32u; out_s = 0u; return true; }
  if (e.eq_c("int64_t") || e.eq_c("long") || e.eq_c("long long") || e.eq_c("signed long") || e.eq_c("signed long long") || e.eq_c("__int64")) { out_w = 64u; out_s = 1u; return true; }
  if (e.eq_c("uint64_t") || e.eq_c("uint64") || e.eq_c("unsigned long") || e.eq_c("unsigned long long") || e.eq_c("unsigned __int64") || e.eq_c("size_t") || e.eq_c("uintptr_t") || e.eq_c("_QWORD")) { out_w = 64u; out_s = 0u; return true; }
  return false;
}

static uint8_t scalar_int_width_opt(Str ty) {
  Str e = ty.trim();
  if (e.empty() || e.find_char('*') >= 0) return 0u;
  if (e.eq_c("int8_t") || e.eq_c("uint8_t") || e.eq_c("char") || e.eq_c("signed char") || e.eq_c("unsigned char") || e.eq_c("uint8") || e.eq_c("_BYTE") || e.eq_c("__int8") || e.eq_c("unsigned __int8")) return 8u;
  if (e.eq_c("int16_t") || e.eq_c("uint16_t") || e.eq_c("short") || e.eq_c("unsigned short") || e.eq_c("uint16") || e.eq_c("_WORD") || e.eq_c("__int16") || e.eq_c("unsigned __int16")) return 16u;
  if (e.eq_c("int32_t") || e.eq_c("uint32_t") || e.eq_c("int") || e.eq_c("unsigned int") || e.eq_c("unsigned") || e.eq_c("signed") || e.eq_c("uint32") || e.eq_c("_DWORD") || e.eq_c("__int32") || e.eq_c("unsigned __int32")) return 32u;
  if (e.eq_c("int64_t") || e.eq_c("uint64_t") || e.eq_c("uint64") || e.eq_c("long") || e.eq_c("long long") || e.eq_c("unsigned long") || e.eq_c("unsigned long long") || e.eq_c("size_t") || e.eq_c("uintptr_t") || e.eq_c("_QWORD") || e.eq_c("__int64") || e.eq_c("unsigned __int64")) return 64u;
  return 0u;
}

static bool is_zero_or_null_tok_opt(Str tok) {
  tok = tok.trim();
  if (tok.eq_c("NULL") || tok.eq_c("0") || tok.eq_c("0u") || tok.eq_c("0U") ||
      tok.eq_c("0L") || tok.eq_c("0LL") || tok.eq_c("0UL") || tok.eq_c("0ULL")) return true;
  return false;
}

// Verify `expr` (e.g. RHS of `lhs = expr;` or argument of `(T)(expr)`) uses only
// width-preserving ring/bitwise ops (`+`, `-`, `&`, `|`, `^`, `~`, parens, `[...]`)
// and contains NO sign-sensitive ops (`/`, `%`, `<`, `>`, `=`, `?`, `:`, `!`, `,`),
// NO function calls, and NO inner casts (outside `[...]`).
static bool is_ring_expr_safe_opt(Str expr) {
  int brk = 0;
  for (uint32_t i = 0u; i < expr.n; ++i) {
    char c = expr.p[i];
    if (c == '"' || c == '\'') return false;
    if (c == '[') { ++brk; continue; }
    if (c == ']') {
      if (brk == 0) return false;
      --brk;
      continue;
    }
    if (brk > 0) continue;
    if (c == '/' || c == '%' || c == '<' || c == '>' || c == '=' ||
        c == '?' || c == ':' || c == '!' || c == ',' || c == ';') {
      return false;
    }
    if (c == '(') {
      // Reject function calls `ident(`
      int32_t p = static_cast<int32_t>(i) - 1;
      while (p >= 0 && is_ws(expr.p[p])) --p;
      if (p >= 0 && is_word(expr.p[p])) return false;
      // Reject inner C casts `(type)expr`: if matching `)` is followed by a word, unary `*`/`-`/`~`/`+`, or `(`
      int d = 1;
      uint32_t k = i + 1u;
      while (k < expr.n && d > 0) {
        if (expr.p[k] == '(') ++d;
        else if (expr.p[k] == ')') --d;
        ++k;
      }
      if (d != 0) return false;
      uint32_t a = k;
      while (a < expr.n && is_ws(expr.p[a])) ++a;
      if (a < expr.n && (is_word(expr.p[a]) || expr.p[a] == '(' || expr.p[a] == '~')) {
        return false;
      }
    }
  }
  return brk == 0;
}

// Verify every use of `name` is strictly a dereference (`*name` or `name[idx]`) or NULL test,
// and that changing element signedness between `dst_signed` and `src_signed` (same width `elem_w`)
// cannot alter C11 semantics (no widening sign/zero-extension mismatch, no sign-sensitive ops,
// no bare pointer escaping to calls/returns/assignments/ternaries/comparisons).
static bool same_width_ptr_uses_safe_opt(
    const AVec<StyleRec>& body, uint32_t skip_idx, Str name,
    uint8_t elem_w, bool same_sign, uint8_t ret_w, const StrMap& scalar_types) {
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (i == skip_idx) continue;
    const StyleRec& r = body[i];
    if (r.removed() || r.blank()) continue;
    Str s = r.code;
    if (!s.has_word(name)) continue;
    int32_t cmt = s.find_c("//");
    if (cmt >= 0) s = s.slice(0u, static_cast<uint32_t>(cmt));
    uint32_t pos = 0u;
    while (pos + name.n <= s.n) {
      if (s.p[pos] == '"' || s.p[pos] == '\'') {
        char q = s.p[pos++];
        while (pos < s.n) {
          if (s.p[pos] == '\\') { pos += 2u; continue; }
          if (s.p[pos] == q) { ++pos; break; }
          ++pos;
        }
        continue;
      }
      if (bytes_eq(s.p + pos, name.p, name.n) &&
          (pos == 0u || !is_word(s.p[pos - 1u])) &&
          (pos + name.n == s.n || !is_word(s.p[pos + name.n]))) {
        int32_t prev = static_cast<int32_t>(pos) - 1;
        while (prev >= 0 && is_ws(s.p[prev])) --prev;
        // Skip member field access `.name` or `->name`
        if (prev >= 0 && (s.p[prev] == '.' || (s.p[prev] == '>' && prev > 0 && s.p[prev - 1] == '-'))) {
          pos += name.n;
          continue;
        }
        uint32_t after = pos + name.n;
        while (after < s.n && is_ws(s.p[after])) ++after;

        auto is_expr_start_before_opt = [&](int32_t p) -> bool {
          if (p < 0) return true;
          char c = s.p[p];
          if (c == '(' || c == ',' || c == ';' || c == '?' || c == ':') return true;
          if (c == '&' && p > 0 && s.p[p - 1] == '&') return true;
          if (c == '|' && p > 0 && s.p[p - 1] == '|') return true;
          if (c == '=' && (p == 0 || (s.p[p - 1] != '=' && s.p[p - 1] != '!' && s.p[p - 1] != '<' &&
                                      s.p[p - 1] != '>' && s.p[p - 1] != '+' && s.p[p - 1] != '-' &&
                                      s.p[p - 1] != '*' && s.p[p - 1] != '/' && s.p[p - 1] != '%' &&
                                      s.p[p - 1] != '&' && s.p[p - 1] != '|' && s.p[p - 1] != '^'))) {
            return true;
          }
          return false;
        };
        auto is_expr_end_after_opt = [&](uint32_t p) -> bool {
          if (p >= s.n) return true;
          char c = s.p[p];
          if (c == ';' || c == ')' || c == ',' || c == '?' || c == ':') return true;
          if (p + 1u < s.n && ((c == '&' && s.p[p + 1u] == '&') || (c == '|' && s.p[p + 1u] == '|'))) return true;
          return false;
        };

        // Check Case 1: NULL check (`!name`, `name == 0/NULL`, `name != 0/NULL`, `0/NULL == name`, `0/NULL != name`)
        bool is_null_chk = false;
        if (prev >= 0 && s.p[prev] == '!' && (prev == 0 || s.p[prev - 1] != '!')) {
          int32_t pp = prev - 1;
          while (pp >= 0 && is_ws(s.p[pp])) --pp;
          if (is_expr_start_before_opt(pp) && is_expr_end_after_opt(after)) {
            is_null_chk = true;
          }
        }
        if (!is_null_chk && is_expr_start_before_opt(prev) && after + 1u < s.n &&
            ((s.p[after] == '=' && s.p[after + 1u] == '=') || (s.p[after] == '!' && s.p[after + 1u] == '='))) {
          uint32_t rp = after + 2u;
          while (rp < s.n && is_ws(s.p[rp])) ++rp;
          uint32_t re = rp;
          while (re < s.n && is_word(s.p[re])) ++re;
          uint32_t ra = re;
          while (ra < s.n && is_ws(s.p[ra])) ++ra;
          if (re > rp && is_zero_or_null_tok_opt(s.slice(rp, re)) && is_expr_end_after_opt(ra)) {
            is_null_chk = true;
          }
        }
        if (!is_null_chk && is_expr_end_after_opt(after) && prev >= 1 && s.p[prev] == '=' &&
            (s.p[prev - 1] == '=' || s.p[prev - 1] == '!')) {
          int32_t le = prev - 1;
          while (le > 0 && is_ws(s.p[le - 1])) --le;
          int32_t ls = le;
          while (ls > 0 && is_word(s.p[ls - 1])) --ls;
          int32_t lp = ls - 1;
          while (lp >= 0 && is_ws(s.p[lp])) --lp;
          if (le > ls && is_expr_start_before_opt(lp) &&
              is_zero_or_null_tok_opt(s.slice(static_cast<uint32_t>(ls), static_cast<uint32_t>(le)))) {
            is_null_chk = true;
          }
        }
        if (is_null_chk) {
          pos += name.n;
          continue;
        }

        // Check Case 2: Dereference (`*name` or `name[idx]`)
        bool is_deref = false;
        uint32_t d_start = pos;
        uint32_t d_end = pos + name.n;
        if (after < s.n && s.p[after] == '[') {
          int d = 1;
          uint32_t k = after + 1u;
          while (k < s.n && d > 0) {
            if (s.p[k] == '[') ++d;
            else if (s.p[k] == ']') --d;
            ++k;
          }
          if (d == 0) {
            is_deref = true;
            d_end = k;
          }
        } else if (prev >= 0 && s.p[prev] == '*') {
          // Ensure unary `*` (not binary multiply `a * name`)
          int32_t pp = prev - 1;
          while (pp >= 0 && is_ws(s.p[pp])) --pp;
          bool is_unary_star = (pp < 0 || (!is_word(s.p[pp]) && s.p[pp] != ')' && s.p[pp] != ']'));
          if (is_unary_star) {
            is_deref = true;
            d_start = static_cast<uint32_t>(prev);
          }
        }
        if (!is_deref) return false;

        // If exact same signedness (e.g. `int32_t *` vs `int *`), any deref is 100% identical.
        // Advance by `name.n` (not `d_end`) so nested occurrences inside `name[idx]` are still checked.
        if (same_sign) {
          pos += name.n;
          continue;
        }

        // Opposite signedness: verify deref use is sign-agnostic!
        uint32_t da = d_end;
        while (da < s.n && is_ws(s.p[da])) ++da;
        int32_t dp = static_cast<int32_t>(d_start) - 1;
        while (dp >= 0 && is_ws(s.p[dp])) --dp;

        // 2a. Plain store LHS: `*name = ...;` or `name[idx] = ...;` (or `&=`, `|=`, `^=`)
        if (dp < 0 && da < s.n) {
          bool is_plain_store = (s.p[da] == '=' && (da + 1u >= s.n || s.p[da + 1u] != '='));
          bool is_bit_store = (da + 1u < s.n && (s.p[da] == '&' || s.p[da] == '|' || s.p[da] == '^') && s.p[da + 1u] == '=');
          if (is_plain_store || is_bit_store) {
            pos += name.n;
            continue;
          }
        }

        // 2b. Immediately wrapped by an explicit integer cast of width <= elem_w: `(int32_t)name[i]`, `(uint32_t)*name`,
        //     OR inside a cast-wrapped ring expression `(uint32_t)(v1 + name[i])`.
        if (dp >= 0 && s.p[dp] == ')') {
          int d = 1;
          int32_t lp = dp - 1;
          while (lp >= 0 && d > 0) {
            if (s.p[lp] == ')') ++d;
            else if (s.p[lp] == '(') --d;
            --lp;
          }
          if (d == 0) {
            Str cty = s.slice(static_cast<uint32_t>(lp + 2), static_cast<uint32_t>(dp)).trim();
            uint8_t cw = scalar_int_width_opt(cty);
            if (cw > 0u && cw <= elem_w) {
              pos += name.n;
              continue;
            }
          }
        }
        {
          // Check enclosing `(T)( ... *name ... )`
          int d_back = 0;
          int32_t enc_l = static_cast<int32_t>(d_start) - 1;
          while (enc_l >= 0) {
            if (s.p[enc_l] == ')') ++d_back;
            else if (s.p[enc_l] == '(') {
              if (d_back == 0) break;
              --d_back;
            }
            --enc_l;
          }
          if (enc_l >= 2) {
            int32_t cp = enc_l - 1;
            while (cp >= 0 && is_ws(s.p[cp])) --cp;
            if (cp >= 0 && s.p[cp] == ')') {
              int cd = 1;
              int32_t clp = cp - 1;
              while (clp >= 0 && cd > 0) {
                if (s.p[clp] == ')') ++cd;
                else if (s.p[clp] == '(') --cd;
                --clp;
              }
              if (cd == 0) {
                Str cty = s.slice(static_cast<uint32_t>(clp + 2), static_cast<uint32_t>(cp)).trim();
                uint8_t cw = scalar_int_width_opt(cty);
                if (cw > 0u && cw <= elem_w) {
                  int d_fwd = 1;
                  uint32_t enc_r = static_cast<uint32_t>(enc_l) + 1u;
                  while (enc_r < s.n && d_fwd > 0) {
                    if (s.p[enc_r] == '(') ++d_fwd;
                    else if (s.p[enc_r] == ')') --d_fwd;
                    ++enc_r;
                  }
                  if (d_fwd == 0 && enc_r >= d_end &&
                      is_ring_expr_safe_opt(s.slice(static_cast<uint32_t>(enc_l) + 1u, enc_r - 1u))) {
                    pos += name.n;
                    continue;
                  }
                }
              }
            }
          }
        }

        // 2c. RHS of `lhs = <ring_expr>;` or `lhs OP= <ring_expr>;` (`+=`, `-=`, `&=`, `|=`, `^=`)
        //     where `lhs` is a scalar int of width <= elem_w and `<ring_expr>` has no sign-sensitive ops.
        {
          int32_t eq_pos = -1;
          int32_t lhs_end = -1;
          int depth = 0;
          int brk = 0;
          for (int32_t k = static_cast<int32_t>(d_start) - 1; k >= 0; --k) {
            char c = s.p[k];
            if (c == ')') ++depth;
            else if (c == '(') { if (depth > 0) --depth; else break; }
            else if (c == ']') ++brk;
            else if (c == '[') { if (brk > 0) --brk; else break; }
            else if (depth == 0 && brk == 0 && c == '=') {
              if (k > 0 && (s.p[k - 1] == '=' || s.p[k - 1] == '!' || s.p[k - 1] == '<' || s.p[k - 1] == '>')) {
                break;
              }
              if (k > 0 && (s.p[k - 1] == '+' || s.p[k - 1] == '-' || s.p[k - 1] == '&' ||
                            s.p[k - 1] == '|' || s.p[k - 1] == '^')) {
                eq_pos = k;
                lhs_end = k - 1;
              } else if (k == 0 || (s.p[k - 1] != '*' && s.p[k - 1] != '/' && s.p[k - 1] != '%')) {
                eq_pos = k;
                lhs_end = k;
              }
              break;
            }
          }
          if (eq_pos > 0 && lhs_end > 0) {
            int32_t semi = -1;
            for (uint32_t k = d_end; k < s.n; ++k) {
              if (s.p[k] == ';') { semi = static_cast<int32_t>(k); break; }
            }
            if (semi > eq_pos) {
              Str lhs_part = s.slice(0u, static_cast<uint32_t>(lhs_end)).trim();
              if (is_ident_exact_opt(lhs_part)) {
                uint8_t lw = scalar_int_width_opt(scalar_types.get(lhs_part));
                if (lw > 0u && lw <= elem_w &&
                    is_ring_expr_safe_opt(s.slice(static_cast<uint32_t>(eq_pos) + 1u, static_cast<uint32_t>(semi)))) {
                  pos += name.n;
                  continue;
                }
              }
            }
          }
        }

        // 2d. Standalone `return *name;` when function return type is integer of width <= elem_w
        if (da < s.n && s.p[da] == ';' && dp >= 5 && ret_w > 0u && ret_w <= elem_w) {
          Str before_d = s.slice(0u, static_cast<uint32_t>(dp + 1)).trim();
          if (before_d.eq_c("return")) {
            pos += name.n;
            continue;
          }
        }

        // 2e. Standalone `== 0` / `!= 0`, or `== var` / `!= var` for 32/64-bit same-width scalar `var`
        if (is_expr_start_before_opt(dp) && da + 1u < s.n &&
            ((s.p[da] == '=' && s.p[da + 1u] == '=') || (s.p[da] == '!' && s.p[da + 1u] == '='))) {
          uint32_t rp = da + 2u;
          while (rp < s.n && is_ws(s.p[rp])) ++rp;
          uint32_t re = rp;
          while (re < s.n && is_word(s.p[re])) ++re;
          uint32_t ra = re;
          while (ra < s.n && is_ws(s.p[ra])) ++ra;
          if (re > rp && is_expr_end_after_opt(ra)) {
            Str rtok = s.slice(rp, re);
            if (is_zero_or_null_tok_opt(rtok) ||
                ((elem_w == 32u || elem_w == 64u) && is_ident_exact_opt(rtok) &&
                 scalar_int_width_opt(scalar_types.get(rtok)) == elem_w)) {
              pos += name.n;
              continue;
            }
          }
        }
        if (is_expr_end_after_opt(da) && dp >= 1 && s.p[dp] == '=' &&
            (s.p[dp - 1] == '=' || s.p[dp - 1] == '!') &&
            (elem_w == 32u || elem_w == 64u)) {
          int32_t le = dp - 1;
          while (le > 0 && is_ws(s.p[le - 1])) --le;
          int32_t ls = le;
          while (ls > 0 && is_word(s.p[ls - 1])) --ls;
          int32_t lp = ls - 1;
          while (lp >= 0 && is_ws(s.p[lp])) --lp;
          if (le > ls && is_expr_start_before_opt(lp)) {
            Str ltok = s.slice(static_cast<uint32_t>(ls), static_cast<uint32_t>(le));
            if (is_ident_exact_opt(ltok) && scalar_int_width_opt(scalar_types.get(ltok)) == elem_w) {
              pos += name.n;
              continue;
            }
          }
        }

        // Otherwise conservatively reject opposite-sign folding
        return false;
      }
      ++pos;
    }
  }
  return true;
}

static bool contains_word_opt(Str s, Str w) {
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

static bool is_u32_local_type_opt(Str ty) {
  Str t = ty.trim();
  while (t.starts_with_c("const ") || t.starts_with_c("register ")) {
    t = t.starts_with_c("const ") ? t.slice(6u, t.n).trim() : t.slice(9u, t.n).trim();
  }
  return t.eq_c("uint32_t") || t.eq_c("uint32");
}

static bool is_32_scalar_int_opt(Str ty) {
  Str t = ty.trim();
  while (t.starts_with_c("const ") || t.starts_with_c("register ")) {
    t = t.starts_with_c("const ") ? t.slice(6u, t.n).trim() : t.slice(9u, t.n).trim();
  }
  return t.eq_c("int") || t.eq_c("int32_t") || t.eq_c("int32") || t.eq_c("signed int") ||
         t.eq_c("uint32_t") || t.eq_c("uint32") || t.eq_c("unsigned int");
}

static bool is_i32_ret_type_opt(Str ty) {
  Str t = ty.trim();
  while (t.starts_with_c("const ") || t.starts_with_c("register ")) {
    t = t.starts_with_c("const ") ? t.slice(6u, t.n).trim() : t.slice(9u, t.n).trim();
  }
  return t.eq_c("int") || t.eq_c("int32_t") || t.eq_c("int32") || t.eq_c("signed int");
}

static bool has_unsigned_fmt_spec_opt(Str s) {
  for (uint32_t i = 0u; i + 1u < s.n; ++i) {
    if (s.p[i] != '%') continue;
    if (s.p[i + 1u] == '%') { ++i; continue; }
    uint32_t p = i + 1u;
    while (p < s.n && (s.p[p] == '-' || s.p[p] == '+' || s.p[p] == ' ' || s.p[p] == '#' ||
                       s.p[p] == '0' || (s.p[p] >= '1' && s.p[p] <= '9') || s.p[p] == '.' ||
                       s.p[p] == '*' || s.p[p] == 'h' || s.p[p] == 'l' || s.p[p] == 'L' ||
                       s.p[p] == 'z' || s.p[p] == 'j' || s.p[p] == 't')) {
      ++p;
    }
    if (p < s.n && (s.p[p] == 'u' || s.p[p] == 'x' || s.p[p] == 'X' || s.p[p] == 'o')) {
      return true;
    }
  }
  return false;
}

static bool parse_u64_lit_opt(Str s, uint64_t& out) {
  Str t = s.trim();
  if (t.empty()) return false;
  uint32_t end = t.n;
  while (end > 0u && (t.p[end - 1u] == 'u' || t.p[end - 1u] == 'U' ||
                      t.p[end - 1u] == 'l' || t.p[end - 1u] == 'L')) {
    --end;
  }
  if (end == 0u) return false;
  Str d = t.slice(0u, end);
  uint64_t v = 0ULL;
  if (d.starts_with_c("0x") || d.starts_with_c("0X")) {
    if (d.n <= 2u || d.n > 18u) return false;
    for (uint32_t i = 2u; i < d.n; ++i) {
      char c = d.p[i];
      uint64_t dig = 0ULL;
      if (c >= '0' && c <= '9') dig = static_cast<uint64_t>(c - '0');
      else if (c >= 'a' && c <= 'f') dig = static_cast<uint64_t>(10 + (c - 'a'));
      else if (c >= 'A' && c <= 'F') dig = static_cast<uint64_t>(10 + (c - 'A'));
      else return false;
      v = (v << 4u) | dig;
    }
    out = v;
    return true;
  }
  for (uint32_t i = 0u; i < d.n; ++i) {
    if (!is_digit(d.p[i])) return false;
    uint64_t dig = static_cast<uint64_t>(d.p[i] - '0');
    if (v > (0xFFFFFFFFFFFFFFFFULL - dig) / 10ULL) return false;
    v = v * 10ULL + dig;
  }
  out = v;
  return true;
}

static bool is_cast_to_i32_before_opt(Str code, uint32_t pos, uint32_t& out_cast_start) {
  uint32_t p = pos;
  while (p > 0u && is_ws(code.p[p - 1u])) --p;
  if (p < 5u || code.p[p - 1u] != ')') return false;
  uint32_t lp = p - 1u;
  int32_t d = 1;
  while (lp > 0u && d > 0) {
    --lp;
    if (code.p[lp] == ')') ++d;
    else if (code.p[lp] == '(') --d;
  }
  if (d != 0) return false;
  Str inner = code.slice(lp + 1u, p - 1u).trim();
  if (!inner.eq_c("int32_t") && !inner.eq_c("int")) return false;
  if (lp > 0u) {
    uint32_t q = lp;
    while (q > 0u && is_ws(code.p[q - 1u])) --q;
    if (q > 0u && (is_word(code.p[q - 1u]) || code.p[q - 1u] == '*')) return false;
  }
  out_cast_start = lp;
  return true;
}

static bool is_safe_32_eq_operand_opt(Str tok, const StrMap& var_types) {
  Str t = tok.trim();
  if (t.empty()) return false;
  if (t.find_char('.') >= 0 || t.find_c("LL") >= 0 || t.find_c("L") >= 0 ||
      t.find_c("ll") >= 0 || t.find_c("l") >= 0) {
    // Reject float/64-bit suffixes (except hex digits in 0x...)
    if (!(t.starts_with_c("0x") || t.starts_with_c("0X"))) {
      uint64_t dummy = 0ULL;
      if (parse_u64_lit_opt(t, dummy)) return false;
    }
  }
  uint64_t lv = 0ULL;
  if (parse_u64_lit_opt(t, lv)) {
    return lv <= 0x7FFFFFFFULL;
  }
  if (is_ident_exact_opt(t)) {
    return is_32_scalar_int_opt(var_types.get(t));
  }
  return false;
}

static bool is_cond_delim_before_opt(Str s, uint32_t p) {
  if (p == 0u) return true;
  char c = s.p[p - 1u];
  if (c == '(' || c == '?' || c == ':' || c == ',') return true;
  if (c == '&' && p >= 2u && s.p[p - 2u] == '&') return true;
  if (c == '|' && p >= 2u && s.p[p - 2u] == '|') return true;
  if (c == '=' && (p < 2u || (s.p[p - 2u] != '=' && s.p[p - 2u] != '!' &&
                               s.p[p - 2u] != '<' && s.p[p - 2u] != '>' &&
                               s.p[p - 2u] != '+' && s.p[p - 2u] != '-' &&
                               s.p[p - 2u] != '*' && s.p[p - 2u] != '/' &&
                               s.p[p - 2u] != '%' && s.p[p - 2u] != '&' &&
                               s.p[p - 2u] != '|' && s.p[p - 2u] != '^'))) {
    return true;
  }
  if (p >= 6u && bytes_eq(s.p + p - 6u, "return", 6u) && (p == 6u || !is_word(s.p[p - 7u]))) return true;
  return false;
}

static bool is_cond_delim_after_opt(Str s, uint32_t p) {
  if (p >= s.n) return true;
  char c = s.p[p];
  if (c == ')' || c == ';' || c == '?' || c == ':' || c == ',') return true;
  if (c == '&' && p + 1u < s.n && s.p[p + 1u] == '&') return true;
  if (c == '|' && p + 1u < s.n && s.p[p + 1u] == '|') return true;
  return false;
}

static bool is_inside_call_or_subscript_opt(Str code, uint32_t pos) {
  int32_t brk = 0;
  int32_t pd = 0;
  for (int64_t i = static_cast<int64_t>(pos) - 1LL; i >= 0LL; --i) {
    char c = code.p[static_cast<uint32_t>(i)];
    if (c == ']') ++brk;
    else if (c == '[') {
      if (brk == 0) return true;
      --brk;
    } else if (c == ')') {
      ++pd;
    } else if (c == '(') {
      if (pd == 0) {
        uint32_t q = static_cast<uint32_t>(i);
        while (q > 0u && is_ws(code.p[q - 1u])) --q;
        if (q > 0u && is_word(code.p[q - 1u])) {
          uint32_t ks = q;
          while (ks > 0u && is_word(code.p[ks - 1u])) --ks;
          Str kw = code.slice(ks, q);
          if (!kw.eq_c("if") && !kw.eq_c("while") && !kw.eq_c("for") &&
              !kw.eq_c("switch") && !kw.eq_c("return") && !kw.eq_c("sizeof")) {
            return true;
          }
          if (kw.eq_c("sizeof")) return true;
        }
      } else {
        --pd;
      }
    }
  }
  return false;
}

static void promote_u32_signed_cast_locals_opt(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrSet params_set{};
  StrMap var_types{};
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    if (!params_set.add(a, sig.params.items[i].key) ||
        !var_types.set(a, sig.params.items[i].key, sig.params.items[i].val)) {
      ctx.oom = true; return;
    }
  }

  struct U32Cand {
    Str name;
    Str orig_ty;
    uint32_t decl_bi;
    bool safe_init;
  };
  AVec<U32Cand> cands{};
  StrSet inner_decls{};

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank() || !r.is_decl()) continue;
    Str rc = r.code.trim();
    if (rc.empty() || rc.p[rc.n - 1u] != ';') continue;
    bool has_sv = (rc.find_c("static") >= 0 || rc.find_c("volatile") >= 0);

    Str without_semi = rc.slice(0u, rc.n - 1u).trim();
    AVec<Str> parts{};
    if (!split_top(a, without_semi, ',', parts) || parts.len == 0u) {
      if (ctx.check_oom()) return;
      continue;
    }
    Str p0 = parts[0].trim();
    int32_t eq0 = -1;
    {
      int32_t dp = 0;
      for (uint32_t k = 0u; k < p0.n; ++k) {
        if (p0.p[k] == '(' || p0.p[k] == '[') ++dp;
        else if (p0.p[k] == ')' || p0.p[k] == ']') --dp;
        else if (dp == 0 && p0.p[k] == '=') { eq0 = static_cast<int32_t>(k); break; }
      }
    }
    Str lhs0 = (eq0 >= 0) ? p0.slice(0u, static_cast<uint32_t>(eq0)).trim() : p0;
    if (lhs0.find_char('[') >= 0 || lhs0.find_char('*') >= 0) continue;
    uint32_t ne = lhs0.n;
    uint32_t ns = ne;
    while (ns > 0u && is_word(lhs0.p[ns - 1u])) --ns;
    if (ns == 0u || ns == ne || !is_ident_start(lhs0.p[ns])) continue;
    Str decl_ty = lhs0.slice(0u, ns).trim();
    bool is_u32_ty = is_u32_local_type_opt(decl_ty);

    for (uint32_t pi = 0u; pi < parts.len; ++pi) {
      Str part = (pi == 0u) ? lhs0.slice(ns, ne) : parts[pi].trim();
      Str vname = part;
      Str init_s{nullptr, 0u};
      bool has_init = false;
      if (pi == 0u) {
        if (eq0 >= 0) {
          has_init = true;
          init_s = p0.slice(static_cast<uint32_t>(eq0) + 1u, p0.n).trim();
        }
      } else {
        int32_t eqp = -1;
        int32_t dp = 0;
        for (uint32_t k = 0u; k < part.n; ++k) {
          if (part.p[k] == '(' || part.p[k] == '[') ++dp;
          else if (part.p[k] == ')' || part.p[k] == ']') --dp;
          else if (dp == 0 && part.p[k] == '=') { eqp = static_cast<int32_t>(k); break; }
        }
        Str plhs = (eqp >= 0) ? part.slice(0u, static_cast<uint32_t>(eqp)).trim() : part;
        if (!is_ident_exact_opt(plhs)) { vname = Str{nullptr, 0u}; }
        else {
          vname = plhs;
          if (eqp >= 0) {
            has_init = true;
            init_s = part.slice(static_cast<uint32_t>(eqp) + 1u, part.n).trim();
          }
        }
      }
      if (vname.empty()) continue;
      if (r.indent != ctx.body_indent) {
        if (!inner_decls.add(a, vname)) { ctx.oom = true; return; }
        continue;
      }
      if (!var_types.set(a, vname, decl_ty)) { ctx.oom = true; return; }
      if (!is_u32_ty || has_sv || params_set.has(vname)) continue;
      if (vname.eq_c("sp") || vname.eq_c("stack_ptr") || vname.starts_with_c("__") || vname.starts_with_c("global_")) continue;

      bool safe_init = true;
      if (has_init) {
        uint64_t lv = 0ULL;
        if (parse_u64_lit_opt(init_s, lv)) {
          if (lv > 0x7FFFFFFFULL) safe_init = false;
        } else if (is_ident_exact_opt(init_s)) {
          if (!is_32_scalar_int_opt(var_types.get(init_s))) safe_init = false;
        } else {
          safe_init = false;
        }
      }
      if (!cands.push(a, U32Cand{vname, decl_ty, bi, safe_init})) { ctx.oom = true; return; }
    }
  }

  if (cands.len == 0u) return;

  bool ret_is_i32 = is_i32_ret_type_opt(sig.ret);

  AVec<U32Cand> accepted{};
  for (uint32_t ci = 0u; ci < cands.len; ++ci) {
    const U32Cand& c = cands[ci];
    if (!c.safe_init || inner_decls.has(c.name)) continue;
    bool ok = true;
    uint32_t signed_cast_cnt = 0u;

    for (uint32_t bi = 0u; bi < body.len && ok; ++bi) {
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank()) continue;
      Str s = r.code;
      if (!contains_word_opt(s, c.name)) continue;

      // On declaration lines of other variables, reject any bare (non-`(int32_t)`-casted) use of `c.name`
      // unless it's a pure `T32 other = v;` initialization.
      if (r.is_decl()) {
        if (bi == c.decl_bi) continue;
        Str rc = s.trim();
        Str without_semi = (rc.n > 0u && rc.p[rc.n - 1u] == ';') ? rc.slice(0u, rc.n - 1u).trim() : rc;
        AVec<Str> dparts{};
        if (!split_top(a, without_semi, ',', dparts) || dparts.len == 0u) { ok = false; break; }
        Str dp0 = dparts[0].trim();
        int32_t deq0 = -1;
        for (uint32_t k = 0u, dp = 0u; k < dp0.n; ++k) {
          if (dp0.p[k] == '(' || dp0.p[k] == '[') ++dp;
          else if (dp0.p[k] == ')' || dp0.p[k] == ']') --dp;
          else if (dp == 0u && dp0.p[k] == '=') { deq0 = static_cast<int32_t>(k); break; }
        }
        Str dlhs0 = (deq0 >= 0) ? dp0.slice(0u, static_cast<uint32_t>(deq0)).trim() : dp0;
        uint32_t dne = dlhs0.n;
        uint32_t dns = dne;
        while (dns > 0u && is_word(dlhs0.p[dns - 1u])) --dns;
        Str dty = (dns > 0u) ? dlhs0.slice(0u, dns).trim() : Str{nullptr, 0u};
        for (uint32_t pi = 0u; pi < dparts.len && ok; ++pi) {
          Str dpart = dparts[pi].trim();
          if (!contains_word_opt(dpart, c.name)) continue;
          int32_t deqp = -1;
          for (uint32_t k = 0u, dp = 0u; k < dpart.n; ++k) {
            if (dpart.p[k] == '(' || dpart.p[k] == '[') ++dp;
            else if (dpart.p[k] == ')' || dpart.p[k] == ']') --dp;
            else if (dp == 0u && dpart.p[k] == '=') { deqp = static_cast<int32_t>(k); break; }
          }
          if (deqp < 0) { ok = false; break; }
          Str rhs_d = dpart.slice(static_cast<uint32_t>(deqp) + 1u, dpart.n).trim();
          if (rhs_d.eq(c.name)) {
            if (!is_32_scalar_int_opt(dty)) { ok = false; break; }
            continue;
          }
          // Every occurrence of `c.name` in `rhs_d` must be `(int32_t)v` or `(int)v`
          for (uint32_t pos = 0u; pos + c.name.n <= rhs_d.n && ok; ++pos) {
            if (rhs_d.p[pos] != c.name.p[0] || !bytes_eq(rhs_d.p + pos, c.name.p, c.name.n)) continue;
            bool lb = (pos == 0u || !is_word(rhs_d.p[pos - 1u]));
            bool rb = (pos + c.name.n == rhs_d.n || !is_word(rhs_d.p[pos + c.name.n]));
            if (!lb || !rb) continue;
            uint32_t cs = 0u;
            if (!is_cast_to_i32_before_opt(rhs_d, pos, cs)) { ok = false; break; }
            ++signed_cast_cnt;
          }
        }
        continue;
      }

      if (s.find_c("printf") >= 0) {
        if (has_unsigned_fmt_spec_opt(s)) { ok = false; break; }
        for (uint32_t li = 0u; li < r.lit_count; ++li) {
          if (r.lit_start + li < ctx.lits_pool.len && has_unsigned_fmt_spec_opt(ctx.lits_pool[r.lit_start + li])) {
            ok = false; break;
          }
        }
        if (!ok) break;
      }

      Str tr = s.trim();
      AssignPair ap = c_parse_assign(tr);

      for (uint32_t pos = 0u; pos + c.name.n <= s.n && ok; ++pos) {
        if (s.p[pos] != c.name.p[0] || !bytes_eq(s.p + pos, c.name.p, c.name.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + c.name.n == s.n || !is_word(s.p[pos + c.name.n]));
        if (!lb || !rb) continue;

        uint32_t after = pos + c.name.n;
        while (after < s.n && is_ws(s.p[after])) ++after;
        if (after < s.n) {
          char ac = s.p[after];
          if (ac == '[' || ac == '(' || ac == '.' ||
              (ac == '-' && after + 1u < s.n && s.p[after + 1u] == '>') ||
              (ac == '+' && after + 1u < s.n && s.p[after + 1u] == '+') ||
              (ac == '-' && after + 1u < s.n && s.p[after + 1u] == '-')) {
            ok = false; break;
          }
        }

        uint32_t cast_start = 0u;
        if (is_cast_to_i32_before_opt(s, pos, cast_start)) {
          ++signed_cast_cnt;
          continue;
        }

        // Strict whitelist for bare (uncasted) `c.name`:
        uint32_t prev = pos;
        while (prev > 0u && is_ws(s.p[prev - 1u])) --prev;
        if (is_inside_call_or_subscript_opt(s, pos)) { ok = false; break; }

        // (a) Plain assignment LHS `v = ...;`
        if (ap.valid && ap.lhs.eq(c.name) && after < s.n && s.p[after] == '=' &&
            (after + 1u >= s.n || s.p[after + 1u] != '=') &&
            prev == 0u) {
          continue;
        }
        // (b) Standalone 32-bit scalar assignment RHS `lhs32 = v;`
        if (ap.valid && !ap.lhs.eq(c.name) && is_32_scalar_int_opt(var_types.get(ap.lhs)) &&
            ap.rhs.trim().eq(c.name) && prev > 0u && s.p[prev - 1u] == '=') {
          continue;
        }
        // (c) Standalone `return v;` in `int` / `int32_t` returning function
        if (ret_is_i32 && tr.starts_with_c("return") && tr.n > 7u && is_ws(tr.p[6]) &&
            tr.slice(7u, tr.n - 1u).trim().eq(c.name)) {
          continue;
        }
        // (d) `==` / `!=` with 32-bit scalar or 32-bit literal: `v == K` / `K == v`
        if (after + 1u < s.n && ((s.p[after] == '=' && s.p[after + 1u] == '=') ||
                                 (s.p[after] == '!' && s.p[after + 1u] == '='))) {
          if (is_cond_delim_before_opt(s, prev)) {
            uint32_t rp = after + 2u;
            while (rp < s.n && is_ws(s.p[rp])) ++rp;
            uint32_t re = rp;
            while (re < s.n && (is_word(s.p[re]) || s.p[re] == '.')) ++re;
            uint32_t ra = re;
            while (ra < s.n && is_ws(s.p[ra])) ++ra;
            if (re > rp && is_cond_delim_after_opt(s, ra) &&
                is_safe_32_eq_operand_opt(s.slice(rp, re), var_types)) {
              continue;
            }
          }
        }
        if (prev >= 2u && s.p[prev - 1u] == '=' &&
            (s.p[prev - 2u] == '=' || s.p[prev - 2u] == '!')) {
          if (is_cond_delim_after_opt(s, after)) {
            uint32_t le = prev - 2u;
            while (le > 0u && is_ws(s.p[le - 1u])) --le;
            uint32_t ls = le;
            while (ls > 0u && (is_word(s.p[ls - 1u]) || s.p[ls - 1u] == '.')) --ls;
            uint32_t lp = ls;
            while (lp > 0u && is_ws(s.p[lp - 1u])) --lp;
            if (le > ls && is_cond_delim_before_opt(s, lp) &&
                is_safe_32_eq_operand_opt(s.slice(ls, le), var_types)) {
              continue;
            }
          }
        }
        // (e) `!v` / `&&` / `||` / `if (v)` / `while (v)` / `?:` condition
        bool prev_cond_ok = is_cond_delim_before_opt(s, prev);
        if (!prev_cond_ok && prev > 0u && s.p[prev - 1u] == '!' && (prev < 2u || s.p[prev - 2u] != '!')) {
          uint32_t pp = prev - 1u;
          while (pp > 0u && is_ws(s.p[pp - 1u])) --pp;
          prev_cond_ok = is_cond_delim_before_opt(s, pp);
        }
        if (prev_cond_ok && is_cond_delim_after_opt(s, after)) {
          continue;
        }

        ok = false;
        break;
      }
    }

    if (ok && signed_cast_cnt > 0u) {
      if (!accepted.push(a, c)) { ctx.oom = true; return; }
    }
  }

  if (accepted.len == 0u) return;

  for (uint32_t ci = 0u; ci < accepted.len; ++ci) {
    const U32Cand& c = accepted[ci];
    const char* new_ty = (ctx.reexecutable() || c.orig_ty.eq_c("uint32_t")) ? "int32_t" : "int";
    StyleRec& dr = body[c.decl_bi];
    Str rc = dr.code.trim();
    Str without_semi = rc.slice(0u, rc.n - 1u).trim();
    AVec<Str> parts{};
    if (split_top(a, without_semi, ',', parts) && parts.len == 1u) {
      int32_t ns = -1;
      for (uint32_t k = 0u; k + c.orig_ty.n <= rc.n; ++k) {
        if (bytes_eq(rc.p + k, c.orig_ty.p, c.orig_ty.n)) { ns = static_cast<int32_t>(k); break; }
      }
      if (ns >= 0) {
        StrBuf dsb{};
        dsb.push_str(a, rc.slice(0u, static_cast<uint32_t>(ns)));
        dsb.push_c(a, new_ty);
        dsb.push_str(a, rc.slice(static_cast<uint32_t>(ns) + c.orig_ty.n, rc.n));
        if (ctx.check_oom()) return;
        dr.code = dsb.view();
      }
    } else if (parts.len > 1u) {
      Str p0 = parts[0].trim();
      int32_t eq0 = -1;
      {
        int32_t dp = 0;
        for (uint32_t k = 0u; k < p0.n; ++k) {
          if (p0.p[k] == '(' || p0.p[k] == '[') ++dp;
          else if (p0.p[k] == ')' || p0.p[k] == ']') --dp;
          else if (dp == 0 && p0.p[k] == '=') { eq0 = static_cast<int32_t>(k); break; }
        }
      }
      Str lhs0 = (eq0 >= 0) ? p0.slice(0u, static_cast<uint32_t>(eq0)).trim() : p0;
      uint32_t ne = lhs0.n;
      uint32_t ns = ne;
      while (ns > 0u && is_word(lhs0.p[ns - 1u])) --ns;
      Str ty_prefix = lhs0.slice(0u, ns).trim();

      AVec<Str> keep_parts{};
      Str moved_decl{nullptr, 0u};
      for (uint32_t pi = 0u; pi < parts.len; ++pi) {
        Str part = (pi == 0u) ? p0.slice(ns, p0.n).trim() : parts[pi].trim();
        uint32_t ve = 0u;
        while (ve < part.n && is_word(part.p[ve])) ++ve;
        Str vn = part.slice(0u, ve);
        if (vn.eq(c.name)) {
          moved_decl = part;
        } else {
          if (!keep_parts.push(a, part)) { ctx.oom = true; return; }
        }
      }
      if (!moved_decl.empty()) {
        if (keep_parts.len == 0u) {
          StrBuf dsb{};
          dsb.push_c(a, new_ty);
          dsb.push_ch(a, ' ');
          dsb.push_str(a, moved_decl);
          dsb.push_ch(a, ';');
          if (ctx.check_oom()) return;
          dr.code = dsb.view();
        } else {
          StrBuf ksb{};
          ksb.push_str(a, ty_prefix);
          ksb.push_ch(a, ' ');
          for (uint32_t ki = 0u; ki < keep_parts.len; ++ki) {
            if (ki > 0u) ksb.push_c(a, ", ");
            ksb.push_str(a, keep_parts[ki]);
          }
          ksb.push_ch(a, ';');
          StrBuf msb{};
          msb.push_c(a, new_ty);
          msb.push_ch(a, ' ');
          msb.push_str(a, moved_decl);
          msb.push_ch(a, ';');
          if (ctx.check_oom()) return;
          dr.code = ksb.view();
          StyleRec nr = dr;
          nr.src_idx = -1;
          nr.code = msb.view();
          nr.cmt = Str{nullptr, 0u};
          nr.lit_start = 0u;
          nr.lit_count = 0u;
          nr.flags = 4u | 8u;
          nr.rec_id = ctx.next_rec_id++;
          if (!body.push(a, nr)) { ctx.oom = true; return; }
          for (uint32_t k = body.len - 1u; k > c.decl_bi + 1u; --k) body[k] = body[k - 1u];
          body[c.decl_bi + 1u] = nr;
          for (uint32_t cj = ci + 1u; cj < accepted.len; ++cj) {
            if (accepted[cj].decl_bi > c.decl_bi) ++accepted[cj].decl_bi;
          }
        }
      }
    }

    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      StyleRec& r = body[bi];
      if (r.removed() || r.blank() || r.is_decl()) continue;
      if (!contains_word_opt(r.code, c.name)) continue;
      Str s = r.code;
      StrBuf sb{};
      bool any_rep = false;
      uint32_t copied = 0u;
      for (uint32_t pos = 0u; pos + c.name.n <= s.n; ++pos) {
        if (s.p[pos] != c.name.p[0] || !bytes_eq(s.p + pos, c.name.p, c.name.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + c.name.n == s.n || !is_word(s.p[pos + c.name.n]));
        if (!lb || !rb) continue;
        uint32_t cast_start = 0u;
        if (is_cast_to_i32_before_opt(s, pos, cast_start)) {
          sb.push_str(a, s.slice(copied, cast_start));
          sb.push_str(a, c.name);
          copied = pos + c.name.n;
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

static bool is_u64_local_type_opt(Str ty) {
  Str t = ty.trim();
  while (t.starts_with_c("const ") || t.starts_with_c("register ")) {
    t = t.starts_with_c("const ") ? t.slice(6u, t.n).trim() : t.slice(9u, t.n).trim();
  }
  return t.eq_c("uint64") || t.eq_c("uint64_t");
}

static bool is_u64_or_uptr_type_opt(Str ty) {
  Str t = ty.trim();
  while (t.starts_with_c("const ") || t.starts_with_c("register ") ||
         t.starts_with_c("static ") || t.starts_with_c("volatile ")) {
    if (t.starts_with_c("const ")) t = t.slice(6u, t.n).trim();
    else if (t.starts_with_c("register ")) t = t.slice(9u, t.n).trim();
    else if (t.starts_with_c("static ")) t = t.slice(7u, t.n).trim();
    else t = t.slice(9u, t.n).trim();
  }
  return t.eq_c("uint64") || t.eq_c("uint64_t") || t.eq_c("uintptr_t");
}

static bool is_cast_to_u32_or_i32_before_opt(
    Str code, uint32_t pos, uint32_t& out_cast_start, bool& out_is_u32) {
  uint32_t p = pos;
  while (p > 0u && is_ws(code.p[p - 1u])) --p;
  if (p < 5u || code.p[p - 1u] != ')') return false;
  uint32_t lp = p - 1u;
  int32_t d = 1;
  while (lp > 0u && d > 0) {
    --lp;
    if (code.p[lp] == ')') ++d;
    else if (code.p[lp] == '(') --d;
  }
  if (d != 0) return false;
  Str inner = code.slice(lp + 1u, p - 1u).trim();
  bool is_u32 = inner.eq_c("uint32_t");
  if (!is_u32 && !inner.eq_c("int32_t") && !inner.eq_c("int")) return false;
  if (lp > 0u) {
    uint32_t q = lp;
    while (q > 0u && is_ws(code.p[q - 1u])) --q;
    if (q > 0u && (is_word(code.p[q - 1u]) || code.p[q - 1u] == '*')) return false;
  }
  out_cast_start = lp;
  out_is_u32 = is_u32;
  return true;
}

static bool is_strict_u32_rhs_opt(Str rhs, const StrMap& var_types) {
  Str t = rhs.trim();
  if (t.empty()) return false;
  if (t.p[0] == '(') {
    int32_t d = 0;
    uint32_t cl = 0u;
    bool found = false;
    for (uint32_t i = 0u; i < t.n; ++i) {
      if (t.p[i] == '(') ++d;
      else if (t.p[i] == ')') {
        --d;
        if (d == 0) { cl = i; found = true; break; }
      }
    }
    if (found && cl > 1u && cl + 1u < t.n) {
      Str cast_ty = t.slice(1u, cl).trim();
      if (cast_ty.eq_c("uint32_t") || cast_ty.eq_c("int32_t")) {
        Str rest = t.slice(cl + 1u, t.n).trim();
        if (!rest.empty()) {
          if (rest.p[0] == '(') {
            int32_t rd = 0;
            uint32_t rcl = 0u;
            bool rfound = false;
            for (uint32_t i = 0u; i < rest.n; ++i) {
              if (rest.p[i] == '(') ++rd;
              else if (rest.p[i] == ')') {
                --rd;
                if (rd == 0) { rcl = i; rfound = true; break; }
              }
            }
            if (rfound && rcl + 1u == rest.n) return true;
          } else {
            uint64_t dummy = 0ULL;
            if (is_ident_exact_opt(rest) || (rest.find_char('.') < 0 && parse_u64_lit_opt(rest, dummy))) {
              return true;
            }
          }
        }
      }
    }
  }
  if (t.find_char('.') < 0) {
    uint64_t lv = 0ULL;
    if (parse_u64_lit_opt(t, lv) && lv <= 0xFFFFFFFFULL) return true;
  }
  if (is_ident_exact_opt(t)) {
    return is_32_scalar_int_opt(var_types.get(t));
  }
  return false;
}

static Str strip_ull_lit_opt(VolatileArena& a, Str tok) {
  Str t = tok.trim();
  uint64_t lv = 0ULL;
  if (t.find_char('.') >= 0 || !parse_u64_lit_opt(t, lv) || lv > 0xFFFFFFFFULL) return t;
  uint32_t n = t.n;
  if (n >= 3u && (t.ends_with_c("ULL") || t.ends_with_c("ull") ||
                  t.ends_with_c("Ull") || t.ends_with_c("uLL"))) {
    Str core = t.slice(0u, n - 3u);
    if (lv > 0x7FFFFFFFULL) {
      StrBuf sb{};
      sb.push_str(a, core);
      sb.push_ch(a, 'u');
      return sb.view();
    }
    return core;
  }
  if (n >= 2u && (t.ends_with_c("LL") || t.ends_with_c("ll"))) {
    return t.slice(0u, n - 2u);
  }
  return t;
}

static void narrow_u64_to_u32_all_32bit_opt(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  bool ret_is_32 = is_32_scalar_int_opt(sig.ret);
  StrSet params_set{};
  StrMap var_types{};
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    if (!params_set.add(a, sig.params.items[i].key) ||
        !var_types.set(a, sig.params.items[i].key, sig.params.items[i].val)) {
      ctx.oom = true; return;
    }
  }

  struct U64Cand {
    Str name;
    Str orig_ty;
    uint32_t decl_bi;
    bool safe_init;
  };
  AVec<U64Cand> cands{};
  StrSet inner_decls{};

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank() || !r.is_decl()) continue;
    Str rc = r.code.trim();
    if (rc.empty() || rc.p[rc.n - 1u] != ';') continue;
    bool has_svc = rc.has_word(str_c("static")) || rc.has_word(str_c("volatile")) ||
                   rc.has_word(str_c("const"));

    Str without_semi = rc.slice(0u, rc.n - 1u).trim();
    AVec<Str> parts{};
    if (!split_top(a, without_semi, ',', parts) || parts.len == 0u) {
      if (ctx.check_oom()) return;
      continue;
    }
    Str p0 = parts[0].trim();
    int32_t eq0 = -1;
    {
      int32_t dp = 0;
      for (uint32_t k = 0u; k < p0.n; ++k) {
        if (p0.p[k] == '(' || p0.p[k] == '[') ++dp;
        else if (p0.p[k] == ')' || p0.p[k] == ']') --dp;
        else if (dp == 0 && p0.p[k] == '=') { eq0 = static_cast<int32_t>(k); break; }
      }
    }
    Str lhs0 = (eq0 >= 0 ? p0.slice(0u, static_cast<uint32_t>(eq0)) : p0).trim();
    Str base_ty{};
    {
      int32_t sp = -1;
      for (int64_t k = static_cast<int64_t>(lhs0.n) - 1LL; k >= 0LL; --k) {
        if (is_ws(lhs0.p[static_cast<uint32_t>(k)])) { sp = static_cast<int32_t>(k); break; }
      }
      if (sp > 0) base_ty = lhs0.slice(0u, static_cast<uint32_t>(sp)).trim();
    }
    if (base_ty.empty()) continue;

    for (uint32_t pi = 0u; pi < parts.len; ++pi) {
      Str part = parts[pi].trim();
      Str decl_lhs{};
      Str init_rhs{};
      bool has_init = false;
      int32_t eqp = -1;
      {
        int32_t dp = 0;
        for (uint32_t k = 0u; k < part.n; ++k) {
          if (part.p[k] == '(' || part.p[k] == '[') ++dp;
          else if (part.p[k] == ')' || part.p[k] == ']') --dp;
          else if (dp == 0 && part.p[k] == '=') { eqp = static_cast<int32_t>(k); break; }
        }
      }
      if (eqp >= 0) {
        decl_lhs = part.slice(0u, static_cast<uint32_t>(eqp)).trim();
        init_rhs = part.slice(static_cast<uint32_t>(eqp) + 1u, part.n).trim();
        has_init = true;
      } else {
        decl_lhs = part;
      }
      Str vname{};
      bool is_arr_or_ptr = (decl_lhs.find_char('[') >= 0 || decl_lhs.find_char('*') >= 0 ||
                            base_ty.find_char('*') >= 0);
      {
        uint32_t end = decl_lhs.n;
        while (end > 0u && is_ws(decl_lhs.p[end - 1u])) --end;
        uint32_t st = end;
        while (st > 0u && is_word(decl_lhs.p[st - 1u])) --st;
        vname = decl_lhs.slice(st, end);
      }
      if (!is_ident_exact_opt(vname)) continue;

      if (r.indent != ctx.body_indent || var_types.has(vname)) {
        if (!inner_decls.add(a, vname)) { ctx.oom = true; return; }
      } else if (!is_arr_or_ptr) {
        if (!var_types.set(a, vname, base_ty)) { ctx.oom = true; return; }
      } else {
        if (!var_types.set(a, vname, str_c("__ptr_or_arr__"))) { ctx.oom = true; return; }
      }

      if (r.indent == ctx.body_indent && !has_svc && !is_arr_or_ptr &&
          !params_set.has(vname) && !inner_decls.has(vname) && is_u64_local_type_opt(base_ty)) {
        bool safe_init = !has_init || is_strict_u32_rhs_opt(init_rhs, var_types);
        U64Cand c{vname, base_ty, bi, safe_init};
        if (!cands.push(a, c)) { ctx.oom = true; return; }
      }
    }
  }

  if (cands.len == 0u) return;

  AVec<U64Cand> accepted{};
  for (uint32_t ci = 0u; ci < cands.len; ++ci) {
    const U64Cand& c = cands[ci];
    if (!c.safe_init || inner_decls.has(c.name)) continue;

    bool ok = true;
    uint32_t u32_cast_cnt = 0u;
    for (uint32_t bi = 0u; bi < body.len && ok; ++bi) {
      const StyleRec& r = body[bi];
      if (r.removed() || r.blank()) continue;
      if (!contains_word_opt(r.code, c.name)) continue;

      if (r.is_decl()) {
        if (bi == c.decl_bi) continue;
        // Other decl line: allow standalone T32 other = v; or (uint32_t)v/(int32_t)v/(int)v
        Str s = r.code;
        bool decl_is_32 = false;
        Str rc = s.trim();
        if (rc.n > 1u && rc.p[rc.n - 1u] == ';') {
          Str ws = rc.slice(0u, rc.n - 1u).trim();
          int32_t eqp = -1;
          for (uint32_t k = 0u, dp = 0u; k < ws.n; ++k) {
            if (ws.p[k] == '(' || ws.p[k] == '[') ++dp;
            else if (ws.p[k] == ')' || ws.p[k] == ']') --dp;
            else if (dp == 0 && ws.p[k] == '=') { eqp = static_cast<int32_t>(k); break; }
          }
          if (eqp > 0) {
            Str dl = ws.slice(0u, static_cast<uint32_t>(eqp)).trim();
            Str dr = ws.slice(static_cast<uint32_t>(eqp) + 1u, ws.n).trim();
            if (dr.eq(c.name) && dl.find_char('*') < 0 && dl.find_char('[') < 0) {
              int32_t sp = -1;
              for (int64_t k = static_cast<int64_t>(dl.n) - 1LL; k >= 0LL; --k) {
                if (is_ws(dl.p[static_cast<uint32_t>(k)])) { sp = static_cast<int32_t>(k); break; }
              }
              if (sp > 0 && is_32_scalar_int_opt(dl.slice(0u, static_cast<uint32_t>(sp)))) {
                decl_is_32 = true;
              }
            }
          }
        }
        if (decl_is_32) continue;
        for (uint32_t pos = 0u; pos + c.name.n <= s.n; ++pos) {
          if (s.p[pos] != c.name.p[0] || !bytes_eq(s.p + pos, c.name.p, c.name.n)) continue;
          bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
          bool rb = (pos + c.name.n == s.n || !is_word(s.p[pos + c.name.n]));
          if (!lb || !rb) continue;
          uint32_t end = pos + c.name.n;
          uint32_t aft = end;
          while (aft < s.n && is_ws(s.p[aft])) ++aft;
          if (aft < s.n && (s.p[aft] == '(' || s.p[aft] == '[' || s.p[aft] == '.' ||
                            (aft + 1u < s.n && s.p[aft] == '-' && s.p[aft + 1u] == '>') ||
                            (aft + 1u < s.n && s.p[aft] == '+' && s.p[aft + 1u] == '+') ||
                            (aft + 1u < s.n && s.p[aft] == '-' && s.p[aft + 1u] == '-'))) {
            ok = false; break;
          }
          uint32_t cast_start = 0u;
          bool is_u32 = false;
          if (!is_cast_to_u32_or_i32_before_opt(s, pos, cast_start, is_u32)) {
            ok = false; break;
          }
          if (is_u32 || s.slice(cast_start, pos).find_c("int32_t") >= 0) ++u32_cast_cnt;
        }
        continue;
      }

      Str s = r.code;
      for (uint32_t pos = 0u; pos + c.name.n <= s.n && ok; ++pos) {
        if (s.p[pos] != c.name.p[0] || !bytes_eq(s.p + pos, c.name.p, c.name.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + c.name.n == s.n || !is_word(s.p[pos + c.name.n]));
        if (!lb || !rb) continue;

        uint32_t end = pos + c.name.n;
        uint32_t aft = end;
        while (aft < s.n && is_ws(s.p[aft])) ++aft;
        if (aft < s.n && (s.p[aft] == '(' || s.p[aft] == '[' || s.p[aft] == '.' ||
                          (aft + 1u < s.n && s.p[aft] == '-' && s.p[aft + 1u] == '>') ||
                          (aft + 1u < s.n && s.p[aft] == '+' && s.p[aft + 1u] == '+') ||
                          (aft + 1u < s.n && s.p[aft] == '-' && s.p[aft + 1u] == '-'))) {
          ok = false; break;
        }
        uint32_t bef = pos;
        while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
        if (bef > 0u && (s.p[bef - 1u] == '&' ||
                         (bef >= 2u && s.p[bef - 2u] == '+' && s.p[bef - 1u] == '+') ||
                         (bef >= 2u && s.p[bef - 2u] == '-' && s.p[bef - 1u] == '-'))) {
          ok = false; break;
        }

        // 1. Explicit (uint32_t)v / (int32_t)v / (int)v
        uint32_t cast_start = 0u;
        bool is_u32 = false;
        if (is_cast_to_u32_or_i32_before_opt(s, pos, cast_start, is_u32)) {
          if (is_u32 || s.slice(cast_start, pos).find_c("int32_t") >= 0) ++u32_cast_cnt;
          continue;
        }

        // 2. Assignment LHS: v = rhs; (or inside for(v = rhs; ...))
        bool is_assign_lhs = (aft < s.n && s.p[aft] == '=' &&
                              (aft + 1u >= s.n || s.p[aft + 1u] != '='));
        if (is_assign_lhs && (bef == 0u || s.p[bef - 1u] == ';' || s.p[bef - 1u] == '{' || s.p[bef - 1u] == '(')) {
          uint32_t rhs_st = aft + 1u;
          int32_t dp = 0;
          int32_t brk = 0;
          uint32_t rhs_end = rhs_st;
          bool found_end = false;
          for (; rhs_end < s.n; ++rhs_end) {
            char ch = s.p[rhs_end];
            if (ch == '(') ++dp;
            else if (ch == ')') {
              if (dp == 0 && brk == 0) { found_end = true; break; }
              --dp;
            } else if (ch == '[') ++brk;
            else if (ch == ']') --brk;
            else if (ch == ';' && dp == 0 && brk == 0) { found_end = true; break; }
          }
          if (!found_end || !is_strict_u32_rhs_opt(s.slice(rhs_st, rhs_end), var_types)) {
            ok = false; break;
          }
          continue;
        }

        // 3. Standalone 32-bit assignment RHS: lhs32 = v;
        if (bef > 0u && s.p[bef - 1u] == '=' &&
            (bef < 2u || (s.p[bef - 2u] != '=' && s.p[bef - 2u] != '!' &&
                          s.p[bef - 2u] != '<' && s.p[bef - 2u] != '>' &&
                          s.p[bef - 2u] != '+' && s.p[bef - 2u] != '-' &&
                          s.p[bef - 2u] != '*' && s.p[bef - 2u] != '/' &&
                          s.p[bef - 2u] != '%' && s.p[bef - 2u] != '&' &&
                          s.p[bef - 2u] != '|' && s.p[bef - 2u] != '^')) &&
            aft < s.n && (s.p[aft] == ';' || s.p[aft] == ')')) {
          uint32_t eqp = bef - 1u;
          uint32_t l_end = eqp;
          while (l_end > 0u && is_ws(s.p[l_end - 1u])) --l_end;
          uint32_t l_st = l_end;
          while (l_st > 0u && is_word(s.p[l_st - 1u])) --l_st;
          Str lhs_ident = s.slice(l_st, l_end);
          uint32_t lbef = l_st;
          while (lbef > 0u && is_ws(s.p[lbef - 1u])) --lbef;
          if ((lbef == 0u || s.p[lbef - 1u] == ';' || s.p[lbef - 1u] == '{' || s.p[lbef - 1u] == '(') &&
              is_ident_exact_opt(lhs_ident) && is_32_scalar_int_opt(var_types.get(lhs_ident))) {
            continue;
          }
        }

        // 4. Standalone return v; in a 32-bit return function
        if (ret_is_32 && bef >= 6u && bytes_eq(s.p + bef - 6u, "return", 6u) &&
            (bef == 6u || !is_word(s.p[bef - 7u])) &&
            aft < s.n && s.p[aft] == ';') {
          continue;
        }

        ok = false;
      }
    }

    if (ok && u32_cast_cnt > 0u) {
      if (!accepted.push(a, c)) { ctx.oom = true; return; }
    }
  }

  for (uint32_t ci = 0u; ci < accepted.len; ++ci) {
    U64Cand& c = accepted[ci];
    {
      StyleRec& dr = body[c.decl_bi];
      Str rc = dr.code.trim();
      Str without_semi = rc.slice(0u, rc.n - 1u).trim();
      AVec<Str> parts{};
      if (!split_top(a, without_semi, ',', parts)) { ctx.oom = true; return; }
      auto fix_decl_part = [&](Str part) -> Str {
        int32_t eqp = -1;
        for (uint32_t k = 0u, dp = 0u; k < part.n; ++k) {
          if (part.p[k] == '(' || part.p[k] == '[') ++dp;
          else if (part.p[k] == ')' || part.p[k] == ']') --dp;
          else if (dp == 0 && part.p[k] == '=') { eqp = static_cast<int32_t>(k); break; }
        }
        if (eqp < 0) return part;
        Str lhs = part.slice(0u, static_cast<uint32_t>(eqp)).trim();
        Str rhs = part.slice(static_cast<uint32_t>(eqp) + 1u, part.n).trim();
        Str fixed_rhs = strip_ull_lit_opt(a, rhs);
        if (fixed_rhs.eq(rhs)) return part;
        StrBuf sb{};
        sb.push_str(a, lhs);
        sb.push_c(a, " = ");
        sb.push_str(a, fixed_rhs);
        return sb.view();
      };
      if (parts.len == 1u) {
        Str fixed = fix_decl_part(rc.slice(0u, rc.n - 1u));
        int32_t ns = -1;
        for (uint32_t fi = 0u; fi + c.orig_ty.n <= fixed.n; ++fi) {
          if (bytes_eq(fixed.p + fi, c.orig_ty.p, c.orig_ty.n)) { ns = static_cast<int32_t>(fi); break; }
        }
        if (ns >= 0) {
          StrBuf sb{};
          sb.push_str(a, fixed.slice(0u, static_cast<uint32_t>(ns)));
          sb.push_c(a, "uint32_t");
          sb.push_str(a, fixed.slice(static_cast<uint32_t>(ns) + c.orig_ty.n, fixed.n));
          sb.push_ch(a, ';');
          if (ctx.check_oom()) return;
          dr.code = sb.view();
        }
      } else if (parts.len > 1u) {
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
        Str ty_prefix = sp > 0 ? lhs0.slice(0u, static_cast<uint32_t>(sp)).trim() : c.orig_ty;
        Str p0_rest = sp > 0 ? p0.slice(static_cast<uint32_t>(sp) + 1u, p0.n).trim() : p0;
        AVec<Str> keep_parts{};
        Str moved_decl{};
        for (uint32_t pi = 0u; pi < parts.len; ++pi) {
          Str part = (pi == 0u ? p0_rest : parts[pi].trim());
          uint32_t vn_end = 0u;
          while (vn_end < part.n && is_word(part.p[vn_end])) ++vn_end;
          if (part.slice(0u, vn_end).eq(c.name)) moved_decl = fix_decl_part(part);
          else if (!keep_parts.push(a, part)) { ctx.oom = true; return; }
        }
        if (!moved_decl.empty()) {
          if (keep_parts.len == 0u) {
            StrBuf sb{};
            sb.push_c(a, "uint32_t ");
            sb.push_str(a, moved_decl);
            sb.push_ch(a, ';');
            if (ctx.check_oom()) return;
            dr.code = sb.view();
          } else {
            StrBuf ksb{};
            ksb.push_str(a, ty_prefix);
            ksb.push_ch(a, ' ');
            for (uint32_t ki = 0u; ki < keep_parts.len; ++ki) {
              if (ki > 0u) ksb.push_c(a, ", ");
              ksb.push_str(a, keep_parts[ki]);
            }
            ksb.push_ch(a, ';');
            StrBuf msb{};
            msb.push_c(a, "uint32_t ");
            msb.push_str(a, moved_decl);
            msb.push_ch(a, ';');
            if (ctx.check_oom()) return;
            dr.code = ksb.view();
            StyleRec nr = dr;
            nr.src_idx = -1;
            nr.code = msb.view();
            nr.cmt = Str{nullptr, 0u};
            nr.lit_start = 0u;
            nr.lit_count = 0u;
            nr.flags = 4u | 8u;
            nr.rec_id = ctx.next_rec_id++;
            if (!body.push(a, nr)) { ctx.oom = true; return; }
            for (uint32_t k = body.len - 1u; k > c.decl_bi + 1u; --k) body[k] = body[k - 1u];
            body[c.decl_bi + 1u] = nr;
            for (uint32_t cj = ci + 1u; cj < accepted.len; ++cj) {
              if (accepted[cj].decl_bi > c.decl_bi) ++accepted[cj].decl_bi;
            }
          }
        }
      }
    }

    for (uint32_t bi = 0u; bi < body.len; ++bi) {
      StyleRec& r = body[bi];
      if (r.removed() || r.blank() || (r.is_decl() && bi == c.decl_bi)) continue;
      if (!contains_word_opt(r.code, c.name)) continue;
      Str s = r.code;
      StrBuf sb{};
      bool any_rep = false;
      uint32_t copied = 0u;
      for (uint32_t pos = 0u; pos + c.name.n <= s.n; ++pos) {
        if (s.p[pos] != c.name.p[0] || !bytes_eq(s.p + pos, c.name.p, c.name.n)) continue;
        bool lb = (pos == 0u || !is_word(s.p[pos - 1u]));
        bool rb = (pos + c.name.n == s.n || !is_word(s.p[pos + c.name.n]));
        if (!lb || !rb) continue;

        uint32_t cast_start = 0u;
        bool is_u32 = false;
        if (is_cast_to_u32_or_i32_before_opt(s, pos, cast_start, is_u32) && is_u32) {
          sb.push_str(a, s.slice(copied, cast_start));
          sb.push_str(a, c.name);
          copied = pos + c.name.n;
          pos = copied - 1u;
          any_rep = true;
          continue;
        }

        // Strip ULL/LL suffix on v = <lit>ULL
        if (!r.is_decl()) {
          uint32_t end = pos + c.name.n;
          uint32_t aft = end;
          while (aft < s.n && is_ws(s.p[aft])) ++aft;
          uint32_t bef = pos;
          while (bef > 0u && is_ws(s.p[bef - 1u])) --bef;
          if (aft < s.n && s.p[aft] == '=' && (aft + 1u >= s.n || s.p[aft + 1u] != '=') &&
              (bef == 0u || s.p[bef - 1u] == ';' || s.p[bef - 1u] == '{' || s.p[bef - 1u] == '(')) {
            uint32_t rhs_st = aft + 1u;
            while (rhs_st < s.n && is_ws(s.p[rhs_st])) ++rhs_st;
            uint32_t rhs_end = rhs_st;
            while (rhs_end < s.n && s.p[rhs_end] != ';' && s.p[rhs_end] != ')') ++rhs_end;
            Str rhs_raw = s.slice(rhs_st, rhs_end).trim();
            Str fixed_lit = strip_ull_lit_opt(a, rhs_raw);
            if (!fixed_lit.eq(rhs_raw)) {
              uint32_t trim_end = rhs_st + rhs_raw.n;
              sb.push_str(a, s.slice(copied, rhs_st));
              sb.push_str(a, fixed_lit);
              copied = trim_end;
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
  }
}

static void strip_redundant_uintptr_casts_opt(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  if (ctx.check_oom()) return;

  StrMap var_types{};
  StrSet ambiguous{};
  for (uint32_t i = 0u; i < sig.params.items.len; ++i) {
    if (!var_types.set(a, sig.params.items[i].key, sig.params.items[i].val)) {
      ctx.oom = true; return;
    }
  }

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.removed() || r.blank() || !r.is_decl()) continue;
    Str rc = r.code.trim();
    if (rc.empty() || rc.p[rc.n - 1u] != ';') continue;
    Str without_semi = rc.slice(0u, rc.n - 1u).trim();
    AVec<Str> parts{};
    if (!split_top(a, without_semi, ',', parts) || parts.len == 0u) {
      if (ctx.check_oom()) return;
      continue;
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

    for (uint32_t pi = 0u; pi < parts.len; ++pi) {
      Str part = parts[pi].trim();
      int32_t eqp = -1;
      for (uint32_t k = 0u, dp = 0u; k < part.n; ++k) {
        if (part.p[k] == '(' || part.p[k] == '[') ++dp;
        else if (part.p[k] == ')' || part.p[k] == ']') --dp;
        else if (dp == 0 && part.p[k] == '=') { eqp = static_cast<int32_t>(k); break; }
      }
      Str decl_lhs = (eqp >= 0 ? part.slice(0u, static_cast<uint32_t>(eqp)) : part).trim();
      bool is_ptr_or_arr = (decl_lhs.find_char('[') >= 0 || decl_lhs.find_char('*') >= 0 ||
                            base_ty.find_char('*') >= 0);
      uint32_t end = decl_lhs.n;
      while (end > 0u && is_ws(decl_lhs.p[end - 1u])) --end;
      uint32_t st = end;
      while (st > 0u && is_word(decl_lhs.p[st - 1u])) --st;
      Str vname = decl_lhs.slice(st, end);
      if (!is_ident_exact_opt(vname)) continue;

      Str rec_ty = is_ptr_or_arr ? str_c("__ptr_or_arr__") : base_ty;
      if (var_types.has(vname)) {
        if (!var_types.get(vname).eq(rec_ty)) {
          if (!ambiguous.add(a, vname)) { ctx.oom = true; return; }
        }
      } else {
        if (!var_types.set(a, vname, rec_ty)) { ctx.oom = true; return; }
      }
    }
  }

  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    StyleRec& r = body[bi];
    if (r.removed() || r.blank()) continue;
    if (r.code.find_c("uintptr_t") < 0) continue;

    Str s = r.code;
    StrBuf sb{};
    bool any_rep = false;
    uint32_t copied = 0u;
    for (uint32_t pos = 0u; pos + 11u <= s.n; ++pos) {
      if (s.p[pos] != '(') continue;
      uint32_t q = pos;
      while (q > 0u && is_ws(s.p[q - 1u])) --q;
      if (q > 0u && is_word(s.p[q - 1u])) continue;

      uint32_t k = pos + 1u;
      while (k < s.n && is_ws(s.p[k])) ++k;
      if (k + 9u > s.n || !bytes_eq(s.p + k, "uintptr_t", 9u)) continue;
      k += 9u;
      while (k < s.n && is_ws(s.p[k])) ++k;
      if (k >= s.n || s.p[k] != ')') continue;
      ++k;
      while (k < s.n && is_ws(s.p[k])) ++k;
      if (k >= s.n || !is_word(s.p[k]) || is_digit(s.p[k])) continue;
      uint32_t id_st = k;
      while (k < s.n && is_word(s.p[k])) ++k;
      Str vname = s.slice(id_st, k);
      if (ambiguous.has(vname) || !is_u64_or_uptr_type_opt(var_types.get(vname))) continue;

      uint32_t aft = k;
      while (aft < s.n && is_ws(s.p[aft])) ++aft;
      if (aft < s.n && (s.p[aft] == '(' || s.p[aft] == '[' || s.p[aft] == '.' ||
                        (aft + 1u < s.n && s.p[aft] == '-' && s.p[aft + 1u] == '>') ||
                        (aft + 1u < s.n && s.p[aft] == '+' && s.p[aft + 1u] == '+') ||
                        (aft + 1u < s.n && s.p[aft] == '-' && s.p[aft + 1u] == '-'))) {
        continue;
      }

      sb.push_str(a, s.slice(copied, pos));
      sb.push_str(a, vname);
      copied = k;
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

static void fold_readonly_ptr_shadows_opt(
    StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  VolatileArena& a = ctx.a;
  StrMap ptr_types{};
  StrMap scalar_types{};
  uint8_t ret_w = scalar_int_width_opt(norm_decl_type_str(a, sig.ret));
  for (uint32_t pi = 0u; pi < sig.params.items.len; ++pi) {
    Str pty = norm_decl_type_str(a, sig.params.items[pi].val);
    if (pty.find_char('*') >= 0 && pty.find_c("(*)") < 0) {
      ptr_types.set(a, sig.params.items[pi].key, pty);
    } else {
      scalar_types.set(a, sig.params.items[pi].key, pty);
    }
  }
  // Pre-collect local scalar types so assignment-width checks are complete
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.removed() || r.blank() || r.indent != ctx.body_indent || !is_decl_rec(r)) continue;
    ParsedDecl d = parse_decl(r.code);
    if (d.valid && !d.is_array && d.name.n > 0u && d.type.find_char('*') < 0) {
      scalar_types.set(a, d.name, norm_decl_type_str(a, d.type));
    }
  }
  for (uint32_t pass = 0u; pass < 4u; ++pass) {
    bool any_folded = false;
    if (pass > 0u) {
      ptr_types = StrMap{};
      for (uint32_t pi = 0u; pi < sig.params.items.len; ++pi) {
        Str pty = norm_decl_type_str(a, sig.params.items[pi].val);
        if (pty.find_char('*') >= 0 && pty.find_c("(*)") < 0) {
          ptr_types.set(a, sig.params.items[pi].key, pty);
        }
      }
    }
    for (uint32_t i = 0u; i < body.len; ++i) {
    StyleRec& r = body[i];
    if (r.removed() || r.blank() || r.indent != ctx.body_indent || !is_decl_rec(r)) continue;
    if (r.code.has_word(str_c("static")) || r.code.has_word(str_c("volatile"))) continue;
    ParsedDecl d = parse_decl(r.code);
    if (!d.valid || d.is_array || d.name.empty()) continue;
    Str dty = norm_decl_type_str(a, d.type);
    if (dty.find_char('*') < 0 || dty.find_c("(*)") >= 0) continue;

    bool folded = false;
    if (d.has_init && d.init.n > 0u) {
      Str init = d.init.trim();
      Str src_ident{};
      if (is_ident_exact_opt(init)) {
        src_ident = init;
      } else if (init.p[0] == '(') {
        int32_t cl = -1;
        int depth = 0;
        for (uint32_t k = 0u; k < init.n; ++k) {
          if (init.p[k] == '(') ++depth;
          else if (init.p[k] == ')') {
            --depth;
            if (depth == 0) { cl = static_cast<int32_t>(k); break; }
          }
        }
        if (cl > 2 && static_cast<uint32_t>(cl) + 1u < init.n) {
          Str cast_ty = norm_decl_type_str(a, init.slice(1u, static_cast<uint32_t>(cl)));
          Str rest = strip_parens_opt(init.slice(static_cast<uint32_t>(cl) + 1u, init.n));
          if (cast_ty.eq(dty) && is_ident_exact_opt(rest)) {
            src_ident = rest;
          }
        }
      }

      if (src_ident.n > 0u && !src_ident.eq(d.name)) {
        Str src_ty = ptr_types.get(src_ident);
        if (src_ty.n > 0u) {
          bool exact_match = src_ty.eq(dty);
          bool safe_void_shadow = !exact_match && src_ty.eq_c("void *") && !has_const_kw_opt(dty) &&
                                  !void_ptr_has_deref_or_arith_opt(body, i, d.name);
          bool safe_same_width = false;
          if (!exact_match && !safe_void_shadow) {
            uint8_t sw = 0u, dw = 0u;
            uint8_t ss = 0u, ds = 0u;
            if (parse_scalar_int_ptr_elem_opt(src_ty, sw, ss) &&
                parse_scalar_int_ptr_elem_opt(dty, dw, ds) &&
                sw == dw &&
                same_width_ptr_uses_safe_opt(body, i, d.name, dw, ss == ds, ret_w, scalar_types)) {
              safe_same_width = true;
            }
          }
          if ((exact_match || safe_void_shadow || safe_same_width) &&
              !has_inner_shadow_decl_opt(body, ctx.body_indent, d.name) &&
              !has_inner_shadow_decl_opt(body, ctx.body_indent, src_ident) &&
              !ident_is_mutated_or_addr_or_sizeof_opt(body, i, d.name) &&
              !ident_is_mutated_or_addr_or_sizeof_opt(body, i, src_ident)) {
            for (uint32_t k = 0u; k < body.len; ++k) {
              if (k == i) continue;
              StyleRec& br = body[k];
              if (br.removed() || br.blank()) continue;
              if (br.code.has_word(d.name)) {
                br.code = replace_ident_safe_opt(a, br.code, d.name, src_ident);
              }
            }
            r.set_removed(true);
            folded = true;
            any_folded = true;
          }
        }
      }
    }
    if (!folded) {
      ptr_types.set(a, d.name, dty);
    }
    }
    if (!any_folded) break;
  }
}

bool run_pre_tidy_optimization(
    StyleCtx& ctx,
    StyleRec& sig_rec,
    SigInfo& sig,
    AVec<StyleRec>& body,
    const AVec<StyleRec>& prelude,
    StrSet& renamed_float_names) {
  OptState st(ctx, sig_rec, sig, body);
  if (!st.forward_returns.set(ctx.a, sig.name, sig.ret)) return false;
  for (uint32_t i = 0u; i < prelude.len; ++i) {
    const Str t = prelude[i].code.trim();
    if (!t.starts_with_c("extern ") || !t.ends_with_c(";")) continue;
    const SigInfo p = parse_signature(ctx.a, t.slice(0u,t.n-1u));
    if (!p.valid) continue;
    const Str ret = st.forward_returns.has(p.name) && !st.forward_returns.get(p.name).eq(p.ret) ? Str{} : p.ret;
    if (!st.forward_returns.set(ctx.a, p.name, ret)) return false;
  }

  // #10314 (REG-IDA-FORWARD-TYPE-OBSERVABLE): even in the function
  // body, #define sink(x) sizeof(x) would suppress a forwarded effect().
  const auto cancel_macros = [&](const AVec<StyleRec>& lines) {
    for (uint32_t i = 0u; i < lines.len; ++i) {
      Str t = lines[i].code.trim();
      if (!t.starts_with_c("#")) continue;
      t = t.slice(1u, t.n).trim();
      if (!starts_with_word_c(t, "define")) continue;
      t = t.slice(6u, t.n).trim();
      uint32_t end = 0u;
      if (t.n && is_ident_start(t.p[0])) while (end < t.n && is_word(t.p[end])) ++end;
      if (end) st.forward_returns.remove(t.slice(0u, end));
    }
  };
  cancel_macros(prelude);
  cancel_macros(body);

  // No flat integer-type proof is valid across declarations in nested
  // scopes (including a for initializer). Normal decompiler loops without
  // declarations keep all existing forwarding opportunities.
  // REG-IDA-FORWARD-SCOPE (#10314): an unindented inner uint32_t z
  // still shadows uint64_t z. Track braces in the body (the function's
  // own delimiters are separate records), not just layout hints.
  int32_t depth = 0;
  for (uint32_t i = 0u; i < body.len; ++i) {
    const auto& r = body[i];
    if (r.removed() || r.blank()) continue;
    const Str t = r.code.trim();
    if (depth > 0 || r.indent > ctx.body_indent) {
      uint32_t end = 0u;
      while (end < t.n && is_word(t.p[end])) ++end;
      // Grouped and array declarations need not be scalar parse_decl entries.
      if (is_decl_rec(r) || (end && is_type_word(t.slice(0u, end)))) {
        st.guarded_forward_scope = true;
        break;
      }
    }
    depth += line_brace_delta(t);
    const int32_t open = t.find_char('{');
    // A declaration inside an inline block need not start a record.
    // In "stack_buf[8] = {0};" the semicolon is outside the braces
    // (r2/c5 loop-carried pointer induction, c2-c3-c5-c6-regressions).
    const Str inner = open >= 0 ? t.slice(static_cast<uint32_t>(open)+1u, t.n) : Str{};
    const int32_t semi = inner.find_char(';'), close = inner.find_char('}');
    if (depth < 0 || (semi >= 0 && (close < 0 || semi < close))) {
      st.guarded_forward_scope = true;
      break;
    }
    if (starts_with_word_c(t,"for")) {
      const int32_t lp = t.find_char('('), semi = t.find_char(';');
      if (lp >= 0 && semi > lp+1) {
        const Str init = t.slice(static_cast<uint32_t>(lp)+1u, static_cast<uint32_t>(semi)+1u).trim();
        if (parse_decl(init).valid) { st.guarded_forward_scope = true; break; }
      }
    }
  }

  if (depth != 0) st.guarded_forward_scope = true;

  // Arrays are not scalar parse_decl entries. Only top-level, one-dimensional
  // fixed integer arrays can establish the element's effective type here.
  for (uint32_t i = 0u; i < body.len; ++i) {
    const auto& r = body[i];
    if (r.removed() || r.indent != ctx.body_indent) continue;
    const Str t = r.code.trim();
    const int32_t lb = t.find_char('[');
    if (lb < 1 || !t.ends_with_c(";")) continue;
    const int32_t rb = t.find_char(']', static_cast<uint32_t>(lb)+1u);
    if (rb <= lb+1) continue;
    bool decimal = true;
    for (int32_t j=lb+1; j<rb; ++j) decimal &= is_digit(t.p[j]);
    if (!decimal) continue;
    const Str suffix = t.slice(static_cast<uint32_t>(rb)+1u,t.n).trim();
    if (!suffix.eq_c(";") && !suffix.starts_with_c("=")) continue;
    const Str head = t.slice(0u,static_cast<uint32_t>(lb)).trim();
    uint32_t start = head.n;
    while (start > 0u && is_word(head.p[start-1u])) --start;
    if (start == 0u || start >= head.n || !is_ident_start(head.p[start]) || !is_ws(head.p[start-1u])) continue;
    const Str ty = head.slice(0u,start).trim(), name = head.slice(start,head.n);
    if (c_is_type_name(ty) && !st.forward_arrays.set(ctx.a,name,ty)) return false;
  }

  // Build declarations table (JS L2538-2543)
  for (uint32_t bi = 0u; bi < body.len; ++bi) {
    const StyleRec& r = body[bi];
    if (r.indent != ctx.body_indent || !is_decl_rec(r)) continue;
    ParsedDecl d = parse_decl(r.code);
    if (d.valid && st.find_decl(d.name) < 0) {
      Str norm_ty = norm_decl_type_str(ctx.a, d.type);
      if (ctx.check_oom()) return false;
      DeclEntry de{};
      de.name = d.name;
      de.type = norm_ty.n > 0u ? norm_ty : d.type;
      de.init = d.init;
      de.rec_id = r.rec_id;
      de.has_init = d.has_init;
      de.is_array = d.is_array;
      de.removed = false;
      if (!st.decls.push(ctx.a, de) || !st.decl_reg_cmt.push(ctx.a, Str{nullptr, 0u})) {
        ctx.oom = true;
        return false;
      }
    }
  }

  // Build types table from params + decls (JS L2544-2546)
  for (uint32_t pi = 0u; pi < sig.params.items.len; ++pi) {
    if (!st.set_type(sig.params.items[pi].key, sig.params.items[pi].val)) return false;
  }
  for (uint32_t di = 0u; di < st.decls.len; ++di) {
    if (!st.set_type(st.decls[di].name, st.decls[di].type)) return false;
  }

  if (!collect_volatile_dependencies(ctx, sig_rec, body, st.pinned)) {
    ctx.oom = true;
    return false;
  }
  st.refresh_addr_taken();
  if (ctx.check_oom()) return false;

  // Step 4b: Web splitting (JS L3239-3268)
  st.run_split_webs();
  if (ctx.check_oom()) return false;

  // Step 5: Main fixpoint folding loop (JS L3363-3483)
  st.run_main_fixpoint();
  if (ctx.check_oom()) return false;

  // Step 5b: 64->32 narrowing (JS L3488-3612)
  st.run_narrow_64_to_32();
  if (ctx.check_oom()) return false;

  // Step 5c: Lightweight 4-round post-narrowing loop (JS L3615-3670)
  st.run_post_narrow_loop();
  if (ctx.check_oom()) return false;

  // Step 6: Drop definitely-assigned literal initializers (JS L3673)
  if (!st.pinned.items.len) drop_definitely_assigned_inits(ctx, body, st.decls, false);
  if (ctx.check_oom()) return false;

  // Step 7: Renaming (v1..vN), reg/stack comments, IDA typeMap, retype_pointers (JS L3675-3705)
  st.run_step7_names_and_types(renamed_float_names);
  if (ctx.check_oom()) return false;

  // Round 3 Lane 3: Fold read-only pointer shadows & convert uint128 bulk copies to memcpy/memmove
  fold_readonly_ptr_shadows_opt(ctx, sig, body);
  if (ctx.check_oom()) return false;
  rewrite_u128_bulk_copies_opt(ctx, sig, body);
  if (ctx.check_oom()) return false;
  // Round 8 Lane 4: Promote uint32_t locals used strictly as signed via (int32_t)/(int) casts
  promote_u32_signed_cast_locals_opt(ctx, sig, body);
  if (ctx.check_oom()) return false;
  // Round 9 Lane 3: Narrow uint64/uint64_t locals to uint32_t when all uses are 32-bit, then strip redundant (uintptr_t)v
  narrow_u64_to_u32_all_32bit_opt(ctx, sig, body);
  if (ctx.check_oom()) return false;
  strip_redundant_uintptr_casts_opt(ctx, sig, body);
  return !ctx.check_oom();
}

}  // namespace hex_style
