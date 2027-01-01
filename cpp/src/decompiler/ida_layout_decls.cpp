#include "ida_layout_common.hpp"
#include "ida_message_send.hpp"

namespace hex_layout {

// ---------------------------------------------------------------------------
// Basic String & Regex Replacement Helpers
// ---------------------------------------------------------------------------

Str norm_spaces(VolatileArena& a, Str s) {
  Str t = str_trim(s);
  if (t.n == 0) return {nullptr, 0};
  StrBuf sb;
  bool in_ws = false;
  for (uint32_t i = 0; i < t.n; ++i) {
    char c = t.p[i];
    if (is_ws(c)) {
      if (!in_ws) {
        sb.push_ch(a, ' ');
        in_ws = true;
      }
    } else {
      sb.push_ch(a, c);
      in_ws = false;
    }
  }
  return sb.view();
}

static Str strip_all_spaces(VolatileArena& a, Str s) {
  if (s.n == 0) return {nullptr, 0};
  StrBuf sb;
  for (uint32_t i = 0; i < s.n; ++i) {
    if (!is_ws(s.p[i])) sb.push_ch(a, s.p[i]);
  }
  return sb.view();
}

void split_top(VolatileArena& a, Str str, char sep, AVec<Str>& out) {
  out.len = 0;
  int32_t depth = 0;
  uint32_t start = 0;
  for (uint32_t i = 0; i < str.n; ++i) {
    char ch = str.p[i];
    if (ch == '(' || ch == '[' || ch == '{') {
      ++depth;
    } else if (ch == ')' || ch == ']' || ch == '}') {
      if (depth > 0) --depth;
    } else if (ch == sep && depth == 0) {
      out.push(a, str.slice(start, i));
      start = i + 1;
    }
  }
  out.push(a, str.slice(start, str.n));
}

bool code_contains_ident(Str code, Str name) {
  if (name.n == 0 || code.n < name.n) return false;
  if (!str_contains_sub(code, name)) return false;
  uint32_t i = 0;
  while (i < code.n) {
    if (is_ident_char(code.p[i])) {
      uint32_t start = i;
      while (i < code.n && is_ident_char(code.p[i])) ++i;
      if (i - start == name.n && bytes_eq(code.p + start, name.p, name.n)) {
        return true;
      }
    } else {
      ++i;
    }
  }
  return false;
}

bool has_word_in_code(Str code, const char* word) {
  uint32_t wlen = 0;
  while (word[wlen] != '\0') ++wlen;
  return code_contains_ident(code, {word, wlen});
}

bool is_ident_only(Str s) {
  if (s.n == 0 || !is_ident_start(s.p[0])) return false;
  for (uint32_t i = 1; i < s.n; ++i) {
    if (!is_ident_char(s.p[i])) return false;
  }
  return true;
}

// REG_CMT_RE: /^\/\/\s*(?:[wxqsdhbv]\d+|sp|lr|fp|pc|xzr|wzr)(?:\s*,\s*(?:...))*$/i
static bool is_reg_token_ci(Str tok) {
  if (tok.n < 2) return false;
  char c0 = to_lower_ascii(tok.p[0]);
  if (c0 == 'w' || c0 == 'x' || c0 == 'q' || c0 == 's' ||
      c0 == 'd' || c0 == 'h' || c0 == 'b' || c0 == 'v') {
    if (is_digit(tok.p[1])) {
      for (uint32_t i = 2; i < tok.n; ++i) {
        if (!is_digit(tok.p[i])) return false;
      }
      return true;
    }
  }
  if (tok.n == 2) {
    char c1 = to_lower_ascii(tok.p[1]);
    return (c0 == 's' && c1 == 'p') || (c0 == 'l' && c1 == 'r') ||
           (c0 == 'f' && c1 == 'p') || (c0 == 'p' && c1 == 'c');
  }
  if (tok.n == 3) {
    char c1 = to_lower_ascii(tok.p[1]);
    char c2 = to_lower_ascii(tok.p[2]);
    return (c0 == 'x' || c0 == 'w') && c1 == 'z' && c2 == 'r';
  }
  return false;
}

bool is_reg_comment(Str cmt) {
  Str t = str_trim(cmt);
  if (t.n < 4 || t.p[0] != '/' || t.p[1] != '/') return false;
  uint32_t i = 2;
  while (i < t.n && is_ws(t.p[i])) ++i;
  uint32_t count = 0;
  while (i < t.n) {
    uint32_t start = i;
    while (i < t.n && !is_ws(t.p[i]) && t.p[i] != ',') ++i;
    if (!is_reg_token_ci(t.slice(start, i))) return false;
    ++count;
    while (i < t.n && is_ws(t.p[i])) ++i;
    if (i == t.n) break;
    if (t.p[i] != ',') return false;
    ++i;
    while (i < t.n && is_ws(t.p[i])) ++i;
    if (i == t.n) return false; // trailing comma not allowed
  }
  return count > 0;
}

// STACK_CMT_RE: /^\/\/\s*\[sp(?:[+-]0x[0-9a-f]+|[+-]\d+)?\](?:\s*,\s*\[sp...\])*$/i
static bool is_stack_token_ci(Str tok) {
  if (tok.n < 4 || tok.p[0] != '[' || tok.p[tok.n - 1] != ']') return false;
  if (to_lower_ascii(tok.p[1]) != 's' || to_lower_ascii(tok.p[2]) != 'p') return false;
  if (tok.n == 4) return true;
  uint32_t i = 3;
  uint32_t end = tok.n - 1;
  if (tok.p[i] != '+' && tok.p[i] != '-') return false;
  ++i;
  if (i >= end) return false;
  if (i + 2 <= end && tok.p[i] == '0' && to_lower_ascii(tok.p[i + 1]) == 'x') {
    i += 2;
    if (i >= end) return false;
    while (i < end) {
      if (!is_hex(tok.p[i])) return false;
      ++i;
    }
    return true;
  }
  while (i < end) {
    if (!is_digit(tok.p[i])) return false;
    ++i;
  }
  return true;
}

bool is_stack_comment(Str cmt) {
  Str t = str_trim(cmt);
  if (t.n < 6 || t.p[0] != '/' || t.p[1] != '/') return false;
  uint32_t i = 2;
  while (i < t.n && is_ws(t.p[i])) ++i;
  uint32_t count = 0;
  while (i < t.n) {
    uint32_t start = i;
    while (i < t.n && !is_ws(t.p[i]) && t.p[i] != ',') ++i;
    if (!is_stack_token_ci(t.slice(start, i))) return false;
    ++count;
    while (i < t.n && is_ws(t.p[i])) ++i;
    if (i == t.n) break;
    if (t.p[i] != ',') return false;
    ++i;
    while (i < t.n && is_ws(t.p[i])) ++i;
    if (i == t.n) return false;
  }
  return count > 0;
}

bool is_auto_loc_comment(Str cmt) {
  Str t = str_trim(cmt);
  return t.n == 0 || is_reg_comment(t) || is_stack_comment(t);
}

Str merge_auto_comments(VolatileArena& a, const AVec<Str>& cmts) {
  StrSet seen;
  AVec<Str> ordered;
  for (uint32_t ci = 0; ci < cmts.len; ++ci) {
    Str raw = str_trim(cmts[ci]);
    if (raw.n == 0) continue;
    if (raw.n >= 2 && raw.p[0] == '/' && raw.p[1] == '/') {
      raw = str_trim(raw.slice(2, raw.n));
    }
    uint32_t start = 0;
    for (uint32_t i = 0; i <= raw.n; ++i) {
      if (i == raw.n || raw.p[i] == ',') {
        Str p = str_trim(raw.slice(start, i));
        if (p.n > 0 && !seen.has(p)) {
          seen.add(a, p);
          ordered.push(a, p);
        }
        start = i + 1;
      }
    }
  }
  if (ordered.len == 0) return {nullptr, 0};
  StrBuf sb;
  sb.push_c(a, "// ");
  for (uint32_t i = 0; i < ordered.len; ++i) {
    if (i > 0) sb.push_c(a, ", ");
    sb.push_str(a, ordered[i]);
  }
  return sb.view();
}

// PREPROC_RE: /^#\s*(?:if|ifdef|ifndef|elif|else|endif|define|undef|pragma|include)\b/
bool is_preproc_line(Str trimmed) {
  if (trimmed.n < 3 || trimmed.p[0] != '#') return false;
  uint32_t i = 1;
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  uint32_t start = i;
  while (i < trimmed.n && is_ident_char(trimmed.p[i])) ++i;
  Str w = trimmed.slice(start, i);
  static constexpr const char* kDirs[] = {
    "if", "ifdef", "ifndef", "elif", "else", "endif",
    "define", "undef", "pragma", "include"
  };
  for (const char* d : kDirs) {
    if (str_eq_c(w, d)) return true;
  }
  return false;
}

// INLINE_ASM_RE: /\b(?:__asm__|__asm|asm)\b/
bool has_inline_asm(Str code) {
  return has_word_in_code(code, "__asm__") ||
         has_word_in_code(code, "__asm") ||
         has_word_in_code(code, "asm");
}

// LABEL_RE: /^(?:[A-Za-z_][A-Za-z0-9_]*|case\b[^:]*|default)\s*:$/
bool is_label_line(Str trimmed) {
  if (trimmed.n < 2 || trimmed.p[trimmed.n - 1] != ':') return false;
  Str before = str_trim(trimmed.slice(0, trimmed.n - 1));
  if (before.n == 0) return false;
  if (is_ident_only(before)) return true; // covers default and ident
  if (before.n >= 4 && bytes_eq(before.p, "case", 4u) &&
      (before.n == 4 || !is_ident_char(before.p[4]))) {
    for (uint32_t i = 4; i < before.n; ++i) {
      if (before.p[i] == ':') return false;
    }
    return true;
  }
  return false;
}

// BRACELESS_CTRL_RE: /^(?:(?:\}\s*)?(?:else\s+if|if|while|for|switch)\s*\(.*\)|(?:\}\s*)?else|do)$/
bool is_braceless_ctrl_line(Str trimmed) {
  if (trimmed.n < 2) return false;
  if (str_eq_c(trimmed, "do")) return true;
  uint32_t i = 0;
  if (trimmed.p[0] == '}') {
    i = 1;
    while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  }
  Str rest = trimmed.slice(i, trimmed.n);
  if (str_eq_c(rest, "else")) return true;
  if (rest.n < 4 || rest.p[rest.n - 1] != ')') return false;
  uint32_t p = 0;
  if (str_starts_with_c(rest, "else") && rest.n > 4 && is_ws(rest.p[4])) {
    p = 4;
    while (p < rest.n && is_ws(rest.p[p])) ++p;
    if (p + 2 <= rest.n && bytes_eq(rest.p + p, "if", 2u)) p += 2;
    else return false;
  } else if (str_starts_with_c(rest, "if")) {
    p = 2;
  } else if (str_starts_with_c(rest, "while")) {
    p = 5;
  } else if (str_starts_with_c(rest, "for")) {
    p = 3;
  } else if (str_starts_with_c(rest, "switch")) {
    p = 6;
  } else {
    return false;
  }
  while (p < rest.n && is_ws(rest.p[p])) ++p;
  return p < rest.n - 1 && rest.p[p] == '(';
}

// PURE_LITERAL_RE
bool is_pure_literal_str(Str t) {
  if (t.n == 0) return false;
  if (str_eq_c(t, "NULL") || str_eq_c(t, "nullptr") ||
      str_eq_c(t, "true") || str_eq_c(t, "false")) return true;
  uint32_t i = 0;
  if (t.p[i] == '+' || t.p[i] == '-') {
    ++i;
    while (i < t.n && is_ws(t.p[i])) ++i;
  }
  if (i >= t.n) return false;
  if (t.p[i] == '0' && i + 1 < t.n && (t.p[i + 1] == 'x' || t.p[i + 1] == 'X')) {
    i += 2;
    if (i >= t.n || !is_hex(t.p[i])) return false;
    while (i < t.n && is_hex(t.p[i])) ++i;
  } else if (t.p[i] == '0' && i + 1 < t.n && (t.p[i + 1] == 'b' || t.p[i + 1] == 'B')) {
    i += 2;
    if (i >= t.n || (t.p[i] != '0' && t.p[i] != '1')) return false;
    while (i < t.n && (t.p[i] == '0' || t.p[i] == '1')) ++i;
  } else if (is_digit(t.p[i])) {
    while (i < t.n && is_digit(t.p[i])) ++i;
    if (i < t.n && t.p[i] == '.') {
      ++i;
      while (i < t.n && is_digit(t.p[i])) ++i;
    }
    if (i < t.n && (t.p[i] == 'e' || t.p[i] == 'E')) {
      ++i;
      if (i < t.n && (t.p[i] == '+' || t.p[i] == '-')) ++i;
      if (i >= t.n || !is_digit(t.p[i])) return false;
      while (i < t.n && is_digit(t.p[i])) ++i;
    }
  } else {
    return false;
  }
  uint32_t suf = 0;
  while (i < t.n) {
    char c = t.p[i];
    if (c == 'u' || c == 'U' || c == 'l' || c == 'L' || c == 'f' || c == 'F') {
      ++suf;
      ++i;
    } else {
      return false;
    }
  }
  return suf <= 3;
}

bool is_pure_literal_init(Str init) {
  return is_pure_literal_str(str_trim(init));
}

static bool is_simple_scalar_base_type(Str t) {
  t = str_trim(t);
  if (t.n == 0) return false;
  static const char* const kScalarTypes[] = {
    "uint64", "int64", "uint64_t", "int64_t", "unsigned __int64", "__int64",
    "uint32", "int32", "uint32_t", "int32_t", "unsigned __int32", "__int32",
    "uint16", "int16", "uint16_t", "int16_t", "unsigned __int16", "__int16",
    "uint8", "int8", "uint8_t", "int8_t", "unsigned __int8", "__int8",
    "int", "unsigned int", "signed int", "unsigned", "signed",
    "short", "unsigned short", "signed short",
    "char", "unsigned char", "signed char",
    "long", "unsigned long", "signed long",
    "long long", "unsigned long long", "signed long long",
    "size_t", "ssize_t", "uintptr_t", "intptr_t", "ptrdiff_t",
    "_BYTE", "_WORD", "_DWORD", "_QWORD",
    "bool", "_Bool",
  };
  for (size_t i = 0; i < sizeof(kScalarTypes) / sizeof(kScalarTypes[0]); ++i) {
    if (str_eq_c(t, kScalarTypes[i])) return true;
  }
  return false;
}

static Str strip_balanced_outer_parens(Str t) {
  t = str_trim(t);
  while (t.n >= 2 && t.p[0] == '(' && t.p[t.n - 1] == ')') {
    int32_t depth = 0;
    bool wraps_all = true;
    for (uint32_t i = 0; i < t.n; ++i) {
      if (t.p[i] == '(') ++depth;
      else if (t.p[i] == ')') {
        --depth;
        if (depth == 0 && i + 1 < t.n) {
          wraps_all = false;
          break;
        }
      }
    }
    if (!wraps_all || depth != 0) break;
    t = str_trim(Str{t.p + 1, t.n - 2});
  }
  return t;
}

static bool is_simple_scalar_const_init(Str init) {
  Str t = strip_balanced_outer_parens(init);
  if (t.n == 0) return false;
  if (is_pure_literal_str(t)) return true;
  if (t.p[0] != '(') return false;
  uint32_t close_pos = 0;
  bool found_close = false;
  for (uint32_t i = 1; i < t.n; ++i) {
    char c = t.p[i];
    if (c == '(' || c == '*') return false;
    if (c == ')') {
      close_pos = i;
      found_close = true;
      break;
    }
  }
  if (!found_close || close_pos <= 1 || close_pos + 1 >= t.n) return false;
  // Normalize whitespace inside cast type into a small stack buffer
  char norm[48];
  uint32_t nlen = 0;
  bool prev_ws = true;
  for (uint32_t i = 1; i < close_pos; ++i) {
    char c = t.p[i];
    if (is_ws(c)) {
      if (!prev_ws && nlen < sizeof(norm)) norm[nlen++] = ' ';
      prev_ws = true;
    } else {
      if (nlen >= sizeof(norm)) return false;
      norm[nlen++] = c;
      prev_ws = false;
    }
  }
  while (nlen > 0 && norm[nlen - 1] == ' ') --nlen;
  if (!is_simple_scalar_base_type(Str{norm, nlen})) return false;
  Str rest = strip_balanced_outer_parens(Str{t.p + close_pos + 1, t.n - close_pos - 1});
  return is_pure_literal_str(rest);
}

// CALL_RE: /[A-Za-z_][A-Za-z0-9_]*\s*\(/
bool has_call_in_code(Str code) {
  // REG-IDA-MESSAGE-SEND-IS-CALL
  if (hex_ida_msg::has_message_send(code.p, code.n)) return true;
  uint32_t i = 0;
  while (i < code.n) {
    if (is_ident_start(code.p[i])) {
      while (i < code.n && is_ident_char(code.p[i])) ++i;
      uint32_t j = i;
      while (j < code.n && is_ws(code.p[j])) ++j;
      if (j < code.n && code.p[j] == '(') return true;
    } else {
      ++i;
    }
  }
  return false;
}

// FN_PTR_CALL_INIT_RE: /\(\*[^)]*\)\s*\(/
bool has_fn_ptr_call_init(Str code) {
  for (uint32_t i = 0; i + 2 < code.n; ++i) {
    if (code.p[i] == '(' && code.p[i + 1] == '*') {
      uint32_t j = i + 2;
      while (j < code.n && code.p[j] != ')') ++j;
      if (j < code.n && code.p[j] == ')') {
        ++j;
        while (j < code.n && is_ws(code.p[j])) ++j;
        if (j < code.n && code.p[j] == '(') return true;
      }
    }
  }
  return false;
}

// MUTATING_OP_RE: /\+\+|--/
bool has_mutating_op(Str code) {
  for (uint32_t i = 0; i + 1 < code.n; ++i) {
    if ((code.p[i] == '+' && code.p[i + 1] == '+') ||
        (code.p[i] == '-' && code.p[i + 1] == '-')) return true;
  }
  return false;
}

// SIDE_EFFECT_OR_DEREF_RE: /\+\+|--|->|\[|\*/
bool has_side_effect_or_deref(Str code) {
  for (uint32_t i = 0; i < code.n; ++i) {
    char c = code.p[i];
    if (c == '[' || c == '*') return true;
    if (c == '+' && i + 1 < code.n && code.p[i + 1] == '+') return true;
    if (c == '-' && i + 1 < code.n && (code.p[i + 1] == '-' || code.p[i + 1] == '>')) return true;
  }
  return false;
}

// CONTROL_FLOW_START_RE: /^(?:if|else|for|while|do|switch|case|default|goto|return|break|continue)\b/
bool is_control_flow_start(Str trimmed) {
  uint32_t i = 0;
  while (i < trimmed.n && is_ident_char(trimmed.p[i])) ++i;
  if (i == 0) return false;
  Str w = trimmed.slice(0, i);
  static constexpr const char* kCf[] = {
    "if", "else", "for", "while", "do", "switch",
    "case", "default", "goto", "return", "break", "continue"
  };
  for (const char* kw : kCf) {
    if (str_eq_c(w, kw)) return true;
  }
  return false;
}

// TERM_STMT_RE: /^(?:return\b|goto\b|break\s*;|continue\s*;)/
bool is_term_stmt(Str trimmed) {
  uint32_t i = 0;
  while (i < trimmed.n && is_ident_char(trimmed.p[i])) ++i;
  if (i == 0) return false;
  Str w = trimmed.slice(0, i);
  if (str_eq_c(w, "return") || str_eq_c(w, "goto")) return true;
  if (str_eq_c(w, "break") || str_eq_c(w, "continue")) {
    uint32_t j = i;
    while (j < trimmed.n && is_ws(trimmed.p[j])) ++j;
    return j < trimmed.n && trimmed.p[j] == ';';
  }
  return false;
}

// ELSE_LEAD_RE: /^else\b/
bool is_else_lead(Str trimmed) {
  return trimmed.n >= 4 && bytes_eq(trimmed.p, "else", 4u) &&
         (trimmed.n == 4 || !is_ident_char(trimmed.p[4]));
}

// ELSE_KR_RE: /^else\s*\{$/
bool is_else_kr(Str trimmed) {
  if (trimmed.n < 5 || !bytes_eq(trimmed.p, "else", 4u)) return false;
  uint32_t i = 4;
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  return i + 1 == trimmed.n && trimmed.p[i] == '{';
}

// DO_KR_RE: /^do\s*\{$/
bool is_do_kr(Str trimmed) {
  if (trimmed.n < 3 || !bytes_eq(trimmed.p, "do", 2u)) return false;
  uint32_t i = 2;
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  return i + 1 == trimmed.n && trimmed.p[i] == '{';
}

// DO_CLOSE_WHILE_RE: /^\}\s*while\s*\(.*\)\s*;$/
bool is_do_close_while(Str trimmed) {
  if (trimmed.n < 9 || trimmed.p[0] != '}' || trimmed.p[trimmed.n - 1] != ';') return false;
  uint32_t i = 1;
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  if (i + 5 > trimmed.n || !bytes_eq(trimmed.p + i, "while", 5u)) return false;
  i += 5;
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  if (i >= trimmed.n || trimmed.p[i] != '(') return false;
  uint32_t end = trimmed.n - 1;
  while (end > i && is_ws(trimmed.p[end - 1])) --end;
  return end > i + 1 && trimmed.p[end - 1] == ')';
}

// CASE_OR_DEFAULT_RE: /^(?:case\b|default\s*:)/
bool is_case_or_default(Str trimmed) {
  if (trimmed.n >= 4 && bytes_eq(trimmed.p, "case", 4u) &&
      (trimmed.n == 4 || !is_ident_char(trimmed.p[4]))) return true;
  if (trimmed.n >= 8 && bytes_eq(trimmed.p, "default", 7u)) {
    uint32_t i = 7;
    while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
    return i < trimmed.n && trimmed.p[i] == ':';
  }
  return false;
}

// IF_HDR_RE: /^if\s*\(.*\)$/
bool is_if_hdr(Str trimmed) {
  if (trimmed.n < 4 || !bytes_eq(trimmed.p, "if", 2u) || trimmed.p[trimmed.n - 1] != ')') return false;
  uint32_t i = 2;
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  return i < trimmed.n - 1 && trimmed.p[i] == '(';
}

// ELSE_IF_HDR_RE: /^else\s+if\s*\(.*\)$/
bool is_else_if_hdr(Str trimmed) {
  if (trimmed.n < 9 || !bytes_eq(trimmed.p, "else", 4u) || trimmed.p[trimmed.n - 1] != ')') return false;
  uint32_t i = 4;
  if (i >= trimmed.n || !is_ws(trimmed.p[i])) return false;
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  if (i + 2 > trimmed.n || !bytes_eq(trimmed.p + i, "if", 2u)) return false;
  i += 2;
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  return i < trimmed.n - 1 && trimmed.p[i] == '(';
}

// LOOP_HDR_RE: /^(?:while|for)\s*\(.*\)$/
bool is_loop_hdr(Str trimmed) {
  if (trimmed.n < 5 || trimmed.p[trimmed.n - 1] != ')') return false;
  uint32_t i = 0;
  if (str_starts_with_c(trimmed, "while")) i = 5;
  else if (str_starts_with_c(trimmed, "for")) i = 3;
  else return false;
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  return i < trimmed.n - 1 && trimmed.p[i] == '(';
}

// SWITCH_HDR_RE: /^switch\s*\(.*\)$/
bool is_switch_hdr(Str trimmed) {
  if (trimmed.n < 8 || !bytes_eq(trimmed.p, "switch", 6u) || trimmed.p[trimmed.n - 1] != ')') return false;
  uint32_t i = 6;
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  return i < trimmed.n - 1 && trimmed.p[i] == '(';
}

// DO_WHILE_TAIL_RE: /^while\s*\(.*\)\s*;$/
bool is_do_while_tail(Str trimmed) {
  if (trimmed.n < 8 || !bytes_eq(trimmed.p, "while", 5u) || trimmed.p[trimmed.n - 1] != ';') return false;
  uint32_t i = 5;
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  if (i >= trimmed.n || trimmed.p[i] != '(') return false;
  uint32_t end = trimmed.n - 1;
  while (end > i && is_ws(trimmed.p[end - 1])) --end;
  return end > i + 1 && trimmed.p[end - 1] == ')';
}

// CTRL_HEADER_RE: /^(?:if\s*\(.*\)|else\s+if\s*\(.*\)|else|while\s*\(.*\)|for\s*\(.*\))$/
bool is_ctrl_header(Str trimmed) {
  return str_eq_c(trimmed, "else") || is_if_hdr(trimmed) ||
         is_else_if_hdr(trimmed) || is_loop_hdr(trimmed);
}

// NESTED_OR_UNSAFE_STMT_RE: /^(?:if|else|while|for|do|switch|case|default)\b|^[A-Za-z_][A-Za-z0-9_]*\s*:/
bool is_nested_or_unsafe_stmt(Str trimmed) {
  if (trimmed.n == 0 || !is_ident_start(trimmed.p[0])) return false;
  uint32_t i = 0;
  while (i < trimmed.n && is_ident_char(trimmed.p[i])) ++i;
  Str w = trimmed.slice(0, i);
  static constexpr const char* kKw[] = {
    "if", "else", "while", "for", "do", "switch", "case", "default"
  };
  for (const char* kw : kKw) {
    if (str_eq_c(w, kw)) return true;
  }
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  return i < trimmed.n && trimmed.p[i] == ':';
}

// SIMPLE_ASSIGN_RE: /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^=].*);\s*$/
bool match_simple_assign(Str trimmed, Str& out_lhs, Str& out_rhs) {
  if (trimmed.n < 4 || !is_ident_start(trimmed.p[0])) return false;
  uint32_t i = 0;
  while (i < trimmed.n && is_ident_char(trimmed.p[i])) ++i;
  Str lhs = trimmed.slice(0, i);
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  if (i >= trimmed.n || trimmed.p[i] != '=') return false;
  ++i;
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  if (i >= trimmed.n || trimmed.p[i] == '=') return false;
  uint32_t end = trimmed.n;
  while (end > i && is_ws(trimmed.p[end - 1])) --end;
  if (end <= i || trimmed.p[end - 1] != ';') return false;
  if (end - 1 <= i) return false; // [^=].* needs at least 1 char before ';'
  out_lhs = lhs;
  out_rhs = trimmed.slice(i, end - 1);
  return true;
}

// LHS_ASSIGN_RE: /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:[+\-*/%&|^]|<<|>>)?=(?!=)/
bool match_lhs_assign(Str trimmed, Str& out_lhs) {
  if (trimmed.n < 2 || !is_ident_start(trimmed.p[0])) return false;
  uint32_t i = 0;
  while (i < trimmed.n && is_ident_char(trimmed.p[i])) ++i;
  Str lhs = trimmed.slice(0, i);
  while (i < trimmed.n && is_ws(trimmed.p[i])) ++i;
  if (i >= trimmed.n) return false;
  char c = trimmed.p[i];
  if (c == '+' || c == '-' || c == '*' || c == '/' || c == '%' ||
      c == '&' || c == '|' || c == '^') {
    ++i;
  } else if (i + 1 < trimmed.n && ((c == '<' && trimmed.p[i + 1] == '<') ||
                                   (c == '>' && trimmed.p[i + 1] == '>'))) {
    i += 2;
  }
  if (i >= trimmed.n || trimmed.p[i] != '=') return false;
  if (i + 1 < trimmed.n && trimmed.p[i + 1] == '=') return false;
  out_lhs = lhs;
  return true;
}

// ADDR_OF_RE: /(?:^|[^0-9A-Za-z_)\]&])&(?!&)\s*\(?\s*([A-Za-z_][A-Za-z0-9_]*)/g
void collect_addr_of_idents(VolatileArena& a, Str code, StrSet& out) {
  uint32_t i = 0;
  while (i < code.n) {
    if (code.p[i] == '&') {
      bool prev_ok = (i == 0);
      if (!prev_ok) {
        char pr = code.p[i - 1];
        prev_ok = !(is_ident_char(pr) || pr == ')' || pr == ']' || pr == '&');
      }
      bool next_not_amp = (i + 1 >= code.n || code.p[i + 1] != '&');
      if (prev_ok && next_not_amp) {
        uint32_t j = i + 1;
        while (j < code.n && (is_ws(code.p[j]) || code.p[j] == '(')) ++j;
        if (j < code.n && is_ident_start(code.p[j])) {
          uint32_t start = j;
          while (j < code.n && is_ident_char(code.p[j])) ++j;
          out.add(a, code.slice(start, j));
          i = j;
          continue;
        }
      }
    }
    ++i;
  }
}

// MUT_IDENT_RE: /(?:\+\+|--)\s*\(?\s*([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)\s*\)?\s*(?:\+\+|--)/g
void collect_mut_idents(VolatileArena& a, Str code, StrSet& out) {
  uint32_t i = 0;
  while (i < code.n) {
    // Branch 1: (++|--) \s* (? \s* IDENT
    if (i + 1 < code.n && ((code.p[i] == '+' && code.p[i + 1] == '+') ||
                           (code.p[i] == '-' && code.p[i + 1] == '-'))) {
      uint32_t j = i + 2;
      while (j < code.n && is_ws(code.p[j])) ++j;
      if (j < code.n && code.p[j] == '(') {
        ++j;
        while (j < code.n && is_ws(code.p[j])) ++j;
      }
      if (j < code.n && is_ident_start(code.p[j])) {
        uint32_t start = j;
        while (j < code.n && is_ident_char(code.p[j])) ++j;
        out.add(a, code.slice(start, j));
        i = j;
        continue;
      }
    }
    // Branch 2: IDENT \s* )? \s* (++|--)
    if (is_ident_start(code.p[i])) {
      uint32_t start = i;
      uint32_t j = i;
      while (j < code.n && is_ident_char(code.p[j])) ++j;
      uint32_t id_end = j;
      while (j < code.n && is_ws(code.p[j])) ++j;
      if (j < code.n && code.p[j] == ')') {
        ++j;
        while (j < code.n && is_ws(code.p[j])) ++j;
      }
      if (j + 1 < code.n && ((code.p[j] == '+' && code.p[j + 1] == '+') ||
                             (code.p[j] == '-' && code.p[j + 1] == '-'))) {
        out.add(a, code.slice(start, id_end));
        i = j + 2;
        continue;
      }
    }
    ++i;
  }
}

// ---------------------------------------------------------------------------
// parseLocalDecl / formatDecl / countBraces / findFunctionBounds
// ---------------------------------------------------------------------------

// BRACE_INIT_END_RE: /=\s*\{[^;]*\};$/
static bool has_brace_init_end(Str code) {
  if (code.n < 4 || code.p[code.n - 1] != ';' || code.p[code.n - 2] != '}') return false;
  for (int32_t j = static_cast<int32_t>(code.n) - 3; j >= 0; --j) {
    if (code.p[j] == ';') return false;
    if (code.p[j] == '{') {
      int32_t k = j - 1;
      while (k >= 0 && is_ws(code.p[k])) --k;
      if (k >= 0 && code.p[k] == '=') return true;
    }
  }
  return false;
}

// FN_PTR_REST_RE: /^\*?\s*\(\s*\*/
static bool is_fn_ptr_rest(Str rest) {
  uint32_t i = 0;
  if (i < rest.n && rest.p[i] == '*') ++i;
  while (i < rest.n && is_ws(rest.p[i])) ++i;
  if (i >= rest.n || rest.p[i] != '(') return false;
  ++i;
  while (i < rest.n && is_ws(rest.p[i])) ++i;
  return i < rest.n && rest.p[i] == '*';
}

// DECL_LHS_RE: /^(\*(?:\s*\*)*)?\s*([A-Za-z_][A-Za-z0-9_]*)(\s*\[[^\]]*\](?:\s*\[[^\]]*\])*)?$/
static bool match_decl_lhs(Str lhs, Str& out_stars, Str& out_name, Str& out_arr) {
  uint32_t i = 0;
  uint32_t stars_start = 0, stars_end = 0;
  if (i < lhs.n && lhs.p[i] == '*') {
    stars_start = i;
    ++i;
    stars_end = i;
    while (i < lhs.n) {
      uint32_t k = i;
      while (k < lhs.n && is_ws(lhs.p[k])) ++k;
      if (k < lhs.n && lhs.p[k] == '*') {
        i = k + 1;
        stars_end = i;
      } else {
        break;
      }
    }
  }
  while (i < lhs.n && is_ws(lhs.p[i])) ++i;
  if (i >= lhs.n || !is_ident_start(lhs.p[i])) return false;
  uint32_t name_start = i;
  while (i < lhs.n && is_ident_char(lhs.p[i])) ++i;
  uint32_t name_end = i;
  uint32_t arr_start = i;
  while (i < lhs.n) {
    uint32_t k = i;
    while (k < lhs.n && is_ws(lhs.p[k])) ++k;
    if (k < lhs.n && lhs.p[k] == '[') {
      ++k;
      while (k < lhs.n && lhs.p[k] != ']') ++k;
      if (k >= lhs.n || lhs.p[k] != ']') return false;
      i = k + 1;
    } else {
      return false;
    }
  }
  out_stars = lhs.slice(stars_start, stars_end);
  out_name = lhs.slice(name_start, name_end);
  out_arr = lhs.slice(arr_start, i);
  return true;
}

static bool has_post_star_qual(Str lhs) {
  uint32_t i = 0;
  while (i < lhs.n) {
    if (is_ident_char(lhs.p[i])) {
      uint32_t s = i;
      while (i < lhs.n && is_ident_char(lhs.p[i])) ++i;
      if (is_post_star_qual_word(lhs.slice(s, i))) return true;
    } else {
      ++i;
    }
  }
  return false;
}

static bool is_tag_tok(Str tok) {
  if (tok.n > 6 && bytes_eq(tok.p, "struct", 6u) && is_ws(tok.p[6])) return true;
  if (tok.n > 5 && bytes_eq(tok.p, "union", 5u) && is_ws(tok.p[5])) return true;
  if (tok.n > 4 && bytes_eq(tok.p, "enum", 4u) && is_ws(tok.p[4])) return true;
  return false;
}

bool parse_local_decl(LayoutCtx& ctx, const Rec& rec, DeclInfo& out) {
  out = DeclInfo{};
  if (rec.blank) return false;
  Str code = str_trim(rec.code);
  if (code.n < 3 || code.p[code.n - 1] != ';') return false;
  // REG-DECL-TWO-LINES (tests/decompiler/ida-layout-two-line-decl.test.mjs):
  // the pointer pass joins `uint64_t* s_a2 = (uint64_t*)a2;` and the next
  // declaration `uint32_t v1;` into one record. Read as one declaration, its
  // type is uint64_t but its end is `v1`, so `uint64_t* sv_8` was appended as
  // `uint32_t v1, *sv_8` and every access through sv_8 became 4 bytes wide.
  // PR #10300 (r16/c3 Pass H, tests/c2-c3-c5-c6-regressions.test.mjs):
  // Keep the declaration boundary but block merging and reordering of joined
  // declarations. Treating them as statements misplaces the blank separator.
  // Such a record has no single base type. An initializer may
  // itself span lines, so look for a `;` outside brackets before the last one.
  bool joined = false;
  for (uint32_t i = 0, depth = 0; i + 1 < code.n; ++i) {
    const char c = code.p[i];
    if (c == '(' || c == '[' || c == '{') ++depth;
    else if ((c == ')' || c == ']' || c == '}') && depth) --depth;
    else if (c == ';' && !depth) { joined = true; break; }
  }

  // DECL_LEAD_RE: /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+([A-Za-z_*])|(\*))/
  if (!is_ident_start(code.p[0])) return false;
  uint32_t p = 0;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  Str first_word = code.slice(0, p);
  char next_ch = '\0';
  if (p < code.n && code.p[p] == '*') {
    next_ch = '*';
  } else if (p < code.n && is_ws(code.p[p])) {
    uint32_t q = p;
    while (q < code.n && is_ws(code.p[q])) ++q;
    if (q < code.n && (is_alpha(code.p[q]) || code.p[q] == '_' || code.p[q] == '*')) {
      next_ch = code.p[q];
    } else {
      return false;
    }
  } else {
    return false;
  }

  if (is_keyword(first_word)) return false;

  // Multiplication guard: a * b;
  if (!is_known_type(first_word) && !is_type_spec_modifier(first_word) &&
      !str_eq_c(first_word, "struct") && !str_eq_c(first_word, "union") &&
      !str_eq_c(first_word, "enum")) {
    if (next_ch == '*' && rec.kind != HEX_LAYOUT_KIND_DECL) return false;
  }

  if ((str_contains_char(code, '{') || str_contains_char(code, '}')) &&
      !has_brace_init_end(code)) {
    return false;
  }

  Str without_semi = code.slice(0, code.n - 1);
  VolatileArena& a = *ctx.arena;

  // Tokenize without_semi via DECL_TOKEN_RE
  AVec<Str> tokens;
  AVec<uint32_t> ends;
  uint32_t ti = 0;
  while (ti < without_semi.n) {
    if (is_ws(without_semi.p[ti])) {
      ++ti;
      continue;
    }
    // Check struct|union|enum \s+ IDENT first
    if (is_ident_start(without_semi.p[ti])) {
      uint32_t start = ti;
      while (ti < without_semi.n && is_ident_char(without_semi.p[ti])) ++ti;
      Str w = without_semi.slice(start, ti);
      if (str_eq_c(w, "struct") || str_eq_c(w, "union") || str_eq_c(w, "enum")) {
        uint32_t q = ti;
        if (q < without_semi.n && is_ws(without_semi.p[q])) {
          while (q < without_semi.n && is_ws(without_semi.p[q])) ++q;
          if (q < without_semi.n && is_ident_start(without_semi.p[q])) {
            while (q < without_semi.n && is_ident_char(without_semi.p[q])) ++q;
            tokens.push(a, without_semi.slice(start, q));
            ends.push(a, q);
            ti = q;
            continue;
          }
        }
      }
      tokens.push(a, w);
      ends.push(a, ti);
      continue;
    }
    if (without_semi.p[ti] == '*') {
      uint32_t start = ti;
      while (ti < without_semi.n && without_semi.p[ti] == '*') ++ti;
      tokens.push(a, without_semi.slice(start, ti));
      ends.push(a, ti);
      continue;
    }
    // Punctuation run: [^A-Za-z0-9_\s*]+
    if (!is_ident_char(without_semi.p[ti]) && !is_ws(without_semi.p[ti]) && without_semi.p[ti] != '*') {
      uint32_t start = ti;
      while (ti < without_semi.n && !is_ident_char(without_semi.p[ti]) &&
             !is_ws(without_semi.p[ti]) && without_semi.p[ti] != '*') {
        ++ti;
      }
      tokens.push(a, without_semi.slice(start, ti));
      ends.push(a, ti);
      continue;
    }
    // Digit-leading token (not matched by DECL_TOKEN_RE's ident/punct, skip digit)
    ++ti;
  }

  if (ctx.check_oom() || ends.len != tokens.len || tokens.len < 2) return false;

  AVec<Str> spec_tokens;
  uint32_t idx = 0;
  bool has_known_or_tag = false;
  bool is_protected = false;
  while (idx < tokens.len) {
    Str tok = tokens[idx];
    if (is_type_spec_modifier(tok)) {
      spec_tokens.push(a, tok);
      if (is_protected_storage_word(tok)) is_protected = true;
      ++idx;
    } else if (is_tag_tok(tok)) {
      spec_tokens.push(a, norm_spaces(a, tok));
      has_known_or_tag = true;
      ++idx;
    } else if (is_known_type(tok)) {
      spec_tokens.push(a, tok);
      has_known_or_tag = true;
      ++idx;
    } else if (!has_known_or_tag && is_ident_only(tok) && !is_keyword(tok) &&
               idx + 1 < tokens.len &&
               ((is_ident_only(tokens[idx + 1]) && !is_keyword(tokens[idx + 1])) ||
                (tokens[idx + 1].n > 0 && tokens[idx + 1].p[0] == '*' &&
                 rec.kind == HEX_LAYOUT_KIND_DECL))) {
      spec_tokens.push(a, tok);
      has_known_or_tag = true;
      ++idx;
    } else {
      break;
    }
  }

  if (spec_tokens.len == 0 || idx >= tokens.len) return false;
  if (!has_known_or_tag) {
    bool has_size_mod = false;
    for (uint32_t s = 0; s < spec_tokens.len; ++s) {
      Str st = spec_tokens[s];
      if (str_eq_c(st, "unsigned") || str_eq_c(st, "signed") ||
          str_eq_c(st, "short") || str_eq_c(st, "long")) {
        has_size_mod = true;
        break;
      }
    }
    if (!has_size_mod) return false;
  }

  StrBuf bt_sb;
  for (uint32_t s = 0; s < spec_tokens.len; ++s) {
    if (s > 0) bt_sb.push_ch(a, ' ');
    bt_sb.push_str(a, spec_tokens[s]);
  }
  Str base_type = bt_sb.view();

  Str rest = str_trim(without_semi.slice(ends[idx - 1], without_semi.n));
  if (rest.n == 0) return false;

  if (joined || is_fn_ptr_rest(rest)) {
    out.base_type = base_type;
    out.is_protected = true;
    out.is_opaque = true;
    out.has_init = str_contains_char(rest, '=');
    return true;
  }

  AVec<Str> raw_parts;
  split_top(a, rest, ',', raw_parts);
  if (raw_parts.len == 0) return false;

  AVec<Declarator> declarators;
  AVec<Str> eq_parts;
  for (uint32_t pi = 0; pi < raw_parts.len; ++pi) {
    Str part = str_trim(raw_parts[pi]);
    if (part.n == 0) return false;
    split_top(a, part, '=', eq_parts);
    if (eq_parts.len == 0 || eq_parts.len > 2) return false;
    Str lhs = str_trim(eq_parts[0]);
    bool has_init = (eq_parts.len == 2);
    Str init = has_init ? str_trim(eq_parts[1]) : Str{nullptr, 0};
    if (has_init && init.n == 0) return false;

    Str raw_stars, name, raw_arr;
    if (!match_decl_lhs(lhs, raw_stars, name, raw_arr)) {
      if (lhs.n > 0 && lhs.p[0] == '*' && has_post_star_qual(lhs)) {
        bool any_init = false;
        for (uint32_t rj = 0; rj < raw_parts.len; ++rj) {
          AVec<Str> ep;
          split_top(a, raw_parts[rj], '=', ep);
          if (ep.len > 1) { any_init = true; break; }
        }
        out.base_type = base_type;
        out.is_protected = true;
        out.is_opaque = true;
        out.has_init = any_init;
        return true;
      }
      return false;
    }
    if (is_keyword(name)) return false;

    Declarator d;
    d.stars = strip_all_spaces(a, raw_stars);
    d.name = name;
    d.array_suffix = strip_all_spaces(a, raw_arr);
    d.init = init;
    d.has_init = has_init;
    declarators.push(a, d);
  }

  bool any_init = false;
  for (uint32_t di = 0; di < declarators.len; ++di) {
    if (declarators[di].has_init) { any_init = true; break; }
  }

  out.base_type = base_type;
  out.is_protected = is_protected;
  out.is_opaque = false;
  out.has_init = any_init;
  out.declarators = declarators;
  return true;
}

Str format_decl(VolatileArena& a, Str base_type, const AVec<Declarator>& declarators) {
  StrBuf sb;
  sb.push_str(a, base_type);
  sb.push_ch(a, ' ');
  for (uint32_t i = 0; i < declarators.len; ++i) {
    if (i > 0) sb.push_c(a, ", ");
    const Declarator& d = declarators[i];
    sb.push_str(a, d.stars);
    sb.push_str(a, d.name);
    sb.push_str(a, d.array_suffix);
    if (d.has_init) {
      sb.push_c(a, " = ");
      sb.push_str(a, d.init);
    }
  }
  sb.push_ch(a, ';');
  return sb.view();
}

int32_t count_braces(Str code) {
  int32_t d = 0;
  for (uint32_t i = 0; i < code.n; ++i) {
    if (code.p[i] == '{') ++d;
    else if (code.p[i] == '}') --d;
  }
  return d;
}

bool find_function_bounds(const AVec<Rec>& recs, FuncBounds& out) {
  if (recs.len < 3) return false;
  int32_t sig_idx = -1;
  for (uint32_t i = 0; i < recs.len; ++i) {
    if (!recs[i].blank) { sig_idx = static_cast<int32_t>(i); break; }
  }
  if (sig_idx < 0) return false;
  Str sig_code = str_trim(recs[sig_idx].code);
  if (sig_code.n == 0 || str_eq_c(sig_code, "{") || str_eq_c(sig_code, "}")) {
    return false;
  }
  if (is_preproc_line(sig_code)) return false;
  if (recs[sig_idx].kind != HEX_LAYOUT_KIND_SIG && sig_code.p[sig_code.n - 1] != ')') {
    return false;
  }

  int32_t open_idx = -1;
  for (uint32_t i = static_cast<uint32_t>(sig_idx) + 1; i < recs.len; ++i) {
    if (!recs[i].blank) { open_idx = static_cast<int32_t>(i); break; }
  }
  if (open_idx < 0 || !str_eq_c(str_trim(recs[open_idx].code), "{")) return false;

  int32_t close_idx = -1;
  for (int32_t i = static_cast<int32_t>(recs.len) - 1; i > open_idx; --i) {
    if (!recs[i].blank) { close_idx = i; break; }
  }
  if (close_idx < 0 || !str_eq_c(str_trim(recs[close_idx].code), "}")) return false;
  if (recs[close_idx].indent != recs[open_idx].indent) return false;

  int32_t depth = 1;
  for (uint32_t i = static_cast<uint32_t>(open_idx) + 1; i < static_cast<uint32_t>(close_idx); ++i) {
    if (recs[i].blank) continue;
    Str t = str_trim(recs[i].code);
    if (is_preproc_line(t) || has_inline_asm(recs[i].code)) return false;
    depth += count_braces(recs[i].code);
    if (depth <= 0) return false;
  }
  if (depth != 1) return false;

  out.sig_idx = static_cast<uint32_t>(sig_idx);
  out.open_idx = static_cast<uint32_t>(open_idx);
  out.close_idx = static_cast<uint32_t>(close_idx);
  return true;
}

// ---------------------------------------------------------------------------
// Classification & Width Predicates (L396-458)
// ---------------------------------------------------------------------------

bool can_remove_declarator(const DeclInfo& info, const Declarator& d) {
  if (info.is_protected || info.is_opaque) return false;
  if (d.array_suffix.n > 0) return false;
  if (d.has_init && !is_pure_literal_init(d.init)) return false;
  return true;
}

bool is_simple_groupable_decl(const DeclInfo& info) {
  if (info.is_protected || info.is_opaque || info.has_init) return false;
  if (info.declarators.len == 0) return false;
  Str first_stars = info.declarators[0].stars;
  for (uint32_t i = 0; i < info.declarators.len; ++i) {
    const Declarator& d = info.declarators[i];
    if (d.array_suffix.n > 0 || d.has_init || !str_eq(d.stars, first_stars)) return false;
  }
  return true;
}

bool is_simple_const_init_decl(const Rec& rec, const DeclInfo& info) {
  if (info.is_protected || info.is_opaque || !info.has_init) return false;
  if (info.declarators.len == 0) return false;
  if (rec.lit_count > 0) return false;
  Str first_stars = info.declarators[0].stars;
  bool is_simple_scalar = (first_stars.n == 0) && is_simple_scalar_base_type(info.base_type);
  for (uint32_t i = 0; i < info.declarators.len; ++i) {
    const Declarator& d = info.declarators[i];
    if (d.array_suffix.n > 0 || !d.has_init || !str_eq(d.stars, first_stars)) return false;
    if (!is_pure_literal_init(d.init) &&
        !(is_simple_scalar && is_simple_scalar_const_init(d.init))) {
      return false;
    }
  }
  return true;
}

bool is_simple_short_init_decl(const Rec& rec, const DeclInfo& info) {
  if (info.is_protected || info.is_opaque || !info.has_init) return false;
  if (info.declarators.len == 0) return false;
  if (rec.lit_count > 0) return false;
  if (!is_auto_loc_comment(rec.cmt)) return false;
  Str first_stars = info.declarators[0].stars;
  for (uint32_t i = 0; i < info.declarators.len; ++i) {
    const Declarator& d = info.declarators[i];
    if (d.array_suffix.n > 0 || !d.has_init || !str_eq(d.stars, first_stars)) return false;
    if (d.init.n > 36u) return false;
    if (str_contains_char(d.init, '{') || str_contains_char(d.init, '}')) return false;
    if (has_mutating_op(d.init)) return false;
    if (has_call_in_code(d.init) || has_fn_ptr_call_init(d.init)) return false;
  }
  return true;
}

int32_t decl_category(const DeclInfo& info) {
  if (info.is_opaque || info.declarators.len == 0) return 4;
  for (uint32_t i = 0; i < info.declarators.len; ++i) {
    if (info.declarators[i].array_suffix.n > 0) return 3;
  }
  for (uint32_t i = 0; i < info.declarators.len; ++i) {
    if (info.declarators[i].stars.n > 0) return 0;
  }
  if (has_word_in_code(info.base_type, "float") || has_word_in_code(info.base_type, "double")) {
    return 2;
  }
  return 1;
}

// Strict evaluation order: 16 -> 8 -> 2 -> 1 -> 4
int32_t scalar_width_rank(Str base_type) {
  if (base_type.n == 0) return 0;
  if (has_word_in_code(base_type, "__int128") || has_word_in_code(base_type, "_OWORD")) return 16;
  static constexpr const char* kW8[] = {
    "__int64", "_QWORD", "QWORD", "int64_t", "uint64_t", "int64", "uint64",
    "size_t", "ssize_t", "ptrdiff_t", "intptr_t", "uintptr_t", "double", "long"
  };
  for (const char* w : kW8) {
    if (has_word_in_code(base_type, w)) return 8;
  }
  static constexpr const char* kW2[] = {
    "__int16", "_WORD", "WORD", "int16_t", "uint16_t", "int16", "uint16", "short"
  };
  for (const char* w : kW2) {
    if (has_word_in_code(base_type, w)) return 2;
  }
  static constexpr const char* kW1[] = {
    "__int8", "_BYTE", "BYTE", "int8_t", "uint8_t", "int8", "uint8", "char", "bool", "_Bool"
  };
  for (const char* w : kW1) {
    if (has_word_in_code(base_type, w)) return 1;
  }
  static constexpr const char* kW4[] = {
    "__int32", "_DWORD", "DWORD", "int32_t", "uint32_t", "int32", "uint32",
    "int", "BOOL", "float", "unsigned", "signed"
  };
  for (const char* w : kW4) {
    if (has_word_in_code(base_type, w)) return 4;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Pass 1: removeRedundantEmptyStatements (L599-642)
// ---------------------------------------------------------------------------

void remove_redundant_empty_statements(LayoutCtx& ctx, const AVec<Rec>& body, AVec<Rec>& out) {
  VolatileArena& a = *ctx.arena;
  out.len = 0;
  bool has_empty = false;
  for (uint32_t i = 0; i < body.len; ++i) {
    const Rec& r = body[i];
    if (!r.blank && str_eq_c(str_trim(r.code), ";") && str_trim(r.cmt).n == 0) {
      has_empty = true;
      break;
    }
  }
  if (!has_empty) {
    for (uint32_t i = 0; i < body.len; ++i) out.push(a, body[i]);
    return;
  }

  for (uint32_t i = 0; i < body.len; ++i) {
    const Rec& r = body[i];
    if (r.blank || !str_eq_c(str_trim(r.code), ";") || str_trim(r.cmt).n > 0) {
      out.push(a, r);
      continue;
    }
    const Rec* prev = nullptr;
    for (int32_t j = static_cast<int32_t>(out.len) - 1; j >= 0; --j) {
      if (!out[j].blank) { prev = &out[j]; break; }
    }
    const Rec* next = nullptr;
    for (uint32_t j = i + 1; j < body.len; ++j) {
      if (!body[j].blank) { next = &body[j]; break; }
    }
    if (prev) {
      Str pc = str_trim(prev->code);
      if (is_braceless_ctrl_line(pc)) {
        out.push(a, r);
        continue;
      }
      if (is_label_line(pc)) {
        if (!next) {
          out.push(a, r);
          continue;
        }
        Str nc = str_trim(next->code);
        if (nc.n > 0 && nc.p[0] == '}') {
          out.push(a, r);
          continue;
        }
      }
    }
    // drop redundant ';'
  }
}

// ---------------------------------------------------------------------------
// Pass 2: removeUnusedDeclarations (L644-713)
// ---------------------------------------------------------------------------

struct FirstLineEntry {
  Str name;
  uint32_t first_line;
  bool multi_line;
};

void remove_unused_declarations(LayoutCtx& ctx, const AVec<Rec>& body, int32_t body_indent, AVec<Rec>& out) {
  VolatileArena& a = *ctx.arena;
  out.len = 0;

  // Simple open-addressed hash table for O(N) identifier tracking
  uint32_t cap = 64u;
  while (cap < 32768u && cap / 8u < body.len) cap <<= 1u;
  FirstLineEntry* tbl = a.alloc_n<FirstLineEntry>(cap);
  if (!tbl) { ctx.oom = true; return; }
  for (uint32_t i = 0; i < cap; ++i) tbl[i] = FirstLineEntry{{nullptr, 0}, 0, false};

  auto hash_str = [](Str s) -> uint32_t {
    uint32_t h = 2166136261u;
    for (uint32_t i = 0; i < s.n; ++i) {
      h ^= static_cast<uint8_t>(s.p[i]);
      h *= 16777619u;
    }
    return h;
  };

  // Fallback linear vec if hash table fills > 70%
  uint32_t used_slots = 0;
  AVec<FirstLineEntry> overflow;

  auto record_ident = [&](Str tok, uint32_t line_idx) {
    uint32_t mask = cap - 1u;
    uint32_t idx = hash_str(tok) & mask;
    for (uint32_t probe = 0; probe < cap; ++probe) {
      FirstLineEntry& e = tbl[(idx + probe) & mask];
      if (e.name.n == 0) {
        if (used_slots * 10u < cap * 7u) {
          e.name = tok;
          e.first_line = line_idx;
          e.multi_line = false;
          ++used_slots;
          return;
        }
        break;
      }
      if (str_eq(e.name, tok)) {
        if (e.first_line != line_idx) e.multi_line = true;
        return;
      }
    }
    for (uint32_t k = 0; k < overflow.len; ++k) {
      if (str_eq(overflow[k].name, tok)) {
        if (overflow[k].first_line != line_idx) overflow[k].multi_line = true;
        return;
      }
    }
    overflow.push(a, FirstLineEntry{tok, line_idx, false});
  };

  auto lookup_ident = [&](Str tok) -> const FirstLineEntry* {
    uint32_t mask = cap - 1u;
    uint32_t idx = hash_str(tok) & mask;
    for (uint32_t probe = 0; probe < cap; ++probe) {
      const FirstLineEntry& e = tbl[(idx + probe) & mask];
      if (e.name.n == 0) break;
      if (str_eq(e.name, tok)) return &e;
    }
    for (uint32_t k = 0; k < overflow.len; ++k) {
      if (str_eq(overflow[k].name, tok)) return &overflow[k];
    }
    return nullptr;
  };

  for (uint32_t i = 0; i < body.len; ++i) {
    const Rec& r = body[i];
    if (r.blank) continue;
    Str c = r.code;
    uint32_t p = 0;
    while (p < c.n) {
      if (is_ident_char(c.p[p])) {
        uint32_t s = p;
        while (p < c.n && is_ident_char(c.p[p])) ++p;
        if (static_cast<uint8_t>(c.p[s]) >= 65u) {
          record_ident(c.slice(s, p), i);
        }
      } else {
        ++p;
      }
    }
  }

  for (uint32_t i = 0; i < body.len; ++i) {
    const Rec& r = body[i];
    if (r.blank || r.indent != body_indent) {
      out.push(a, r);
      continue;
    }
    DeclInfo info;
    if (!parse_local_decl(ctx, r, info) || info.is_protected || info.is_opaque ||
        info.declarators.len == 0) {
      out.push(a, r);
      continue;
    }

    AVec<Declarator> kept;
    for (uint32_t di = 0; di < info.declarators.len; ++di) {
      const Declarator& d = info.declarators[di];
      if (!can_remove_declarator(info, d)) {
        kept.push(a, d);
        continue;
      }
      const FirstLineEntry* e = lookup_ident(d.name);
      bool used = (e != nullptr) && (e->multi_line || e->first_line != i);
      if (!used) {
        for (uint32_t oi = 0; oi < info.declarators.len; ++oi) {
          const Declarator& other = info.declarators[oi];
          if (oi != di && other.has_init && code_contains_ident(other.init, d.name)) {
            used = true;
            break;
          }
        }
      }
      if (used) kept.push(a, d);
    }

    if (kept.len == info.declarators.len) {
      out.push(a, r);
    } else if (kept.len > 0) {
      Rec nr = r;
      nr.code = format_decl(a, info.base_type, kept);
      nr.code_modified = true;
      out.push(a, nr);
    }
    // kept.len == 0 -> drop line
  }
}

// ---------------------------------------------------------------------------
// Pass 3: partitionAndHoistDecls (L715-762)
// ---------------------------------------------------------------------------

void partition_and_hoist_decls(LayoutCtx& ctx, const AVec<Rec>& body, int32_t body_indent,
                               AVec<Rec>& top_decls, AVec<Rec>& exec_body) {
  VolatileArena& a = *ctx.arena;
  top_decls.len = 0;
  exec_body.len = 0;
  StrSet declared_names;

  uint32_t exec_start = body.len;
  for (uint32_t i = 0; i < body.len; ++i) {
    const Rec& r = body[i];
    if (r.blank) continue;
    DeclInfo info;
    if (r.indent == body_indent && parse_local_decl(ctx, r, info)) {
      top_decls.push(a, r);
      for (uint32_t di = 0; di < info.declarators.len; ++di) {
        declared_names.add(a, info.declarators[di].name);
      }
    } else {
      exec_start = i;
      break;
    }
  }

  for (uint32_t i = exec_start; i < body.len; ++i) {
    const Rec& r = body[i];
    if (!r.blank && r.indent == body_indent) {
      DeclInfo info;
      if (parse_local_decl(ctx, r, info)) {
        bool can_hoist = !info.is_protected && !info.is_opaque &&
                         !info.has_init && info.declarators.len > 0;
        // C8-001 (test_part3_c8_native.cpp): after work(); int x = 1;
        // keep a later long x; in place. Even a non-moving declaration
        // reserves every name, including those after an array or collision.
        for (uint32_t di = 0; di < info.declarators.len; ++di) {
          const Declarator& d = info.declarators[di];
          if (d.array_suffix.n > 0 || declared_names.has(d.name)) can_hoist = false;
          declared_names.add(a, d.name);
        }
        if (can_hoist) {
          top_decls.push(a, r);
          continue;
        }
      }
    }
    exec_body.push(a, r);
  }
}

// ---------------------------------------------------------------------------
// Param Extraction & Cast Stripping (L764-884)
// ---------------------------------------------------------------------------

static Str strip_param_arr_suffix(Str p) {
  Str t = str_trim(p);
  if (t.n >= 2 && t.p[t.n - 1] == ']') {
    int32_t lb = str_rfind_char(t, '[');
    if (lb >= 0) {
      return str_trim(t.slice(0, static_cast<uint32_t>(lb)));
    }
  }
  return t;
}

static bool extract_param_tail_ident(Str base, Str& out_name, uint32_t& out_idx) {
  if (base.n == 0 || !is_ident_char(base.p[base.n - 1])) return false;
  uint32_t end = base.n;
  uint32_t start = end;
  while (start > 0 && is_ident_char(base.p[start - 1])) --start;
  if (!is_ident_start(base.p[start])) return false;
  out_name = base.slice(start, end);
  out_idx = start;
  return true;
}

static void extract_param_names(VolatileArena& a, const Rec& sig_rec, StrSet& params) {
  Str code = sig_rec.code;
  int32_t open = str_find_char(code, '(');
  int32_t close = str_rfind_char(code, ')');
  if (open < 0 || close <= open) return;
  Str inner = str_trim(code.slice(static_cast<uint32_t>(open + 1), static_cast<uint32_t>(close)));
  if (inner.n == 0 || str_eq_c(inner, "void")) return;
  AVec<Str> parts;
  split_top(a, inner, ',', parts);
  for (uint32_t i = 0; i < parts.len; ++i) {
    Str p = str_trim(parts[i]);
    if (p.n == 0 || str_eq_c(p, "...")) continue;
    Str base = strip_param_arr_suffix(p);
    Str name;
    uint32_t idx = 0;
    if (!extract_param_tail_ident(base, name, idx)) continue;
    if (is_keyword(name) || is_known_type(name) || is_type_spec_modifier(name)) continue;
    params.add(a, name);
  }
}

static TypeSpecStars parse_type_spec_and_stars(VolatileArena& a, Str type_str) {
  Str s = norm_spaces(a, type_str);
  if (s.n == 0 || s.p[s.n - 1] != '*') return TypeSpecStars{s, {nullptr, 0}};
  uint32_t i = s.n;
  while (i > 0) {
    uint32_t k = i;
    while (k > 0 && is_ws(s.p[k - 1])) --k;
    if (k > 0 && s.p[k - 1] == '*') {
      i = k - 1;
    } else {
      break;
    }
  }
  return TypeSpecStars{norm_spaces(a, s.slice(0, i)), strip_all_spaces(a, s.slice(i, s.n))};
}

struct ParamTypeEntry {
  Str name;
  TypeSpecStars type;
};

static void extract_param_types(VolatileArena& a, const Rec& sig_rec, AVec<ParamTypeEntry>& out) {
  out.len = 0;
  Str code = sig_rec.code;
  int32_t open = str_find_char(code, '(');
  int32_t close = str_rfind_char(code, ')');
  if (open < 0 || close <= open) return;
  Str inner = str_trim(code.slice(static_cast<uint32_t>(open + 1), static_cast<uint32_t>(close)));
  if (inner.n == 0 || str_eq_c(inner, "void")) return;
  AVec<Str> parts;
  split_top(a, inner, ',', parts);
  for (uint32_t i = 0; i < parts.len; ++i) {
    Str p = str_trim(parts[i]);
    if (p.n == 0 || str_eq_c(p, "...")) continue;
    Str base = strip_param_arr_suffix(p);
    Str name;
    uint32_t idx = 0;
    if (!extract_param_tail_ident(base, name, idx)) continue;
    if (is_keyword(name) || is_known_type(name) || is_type_spec_modifier(name)) continue;
    Str raw_type = str_trim(base.slice(0, idx));
    if (raw_type.n == 0) continue;
    TypeSpecStars ts = parse_type_spec_and_stars(a, raw_type);
    bool updated = false;
    for (uint32_t k = 0; k < out.len; ++k) {
      if (str_eq(out[k].name, name)) { out[k].type = ts; updated = true; break; }
    }
    if (!updated) out.push(a, ParamTypeEntry{name, ts});
  }
}

// PTR_INIT_CAST_RE: /^\(\s*([^()]+?)\s*\)\s*([A-Za-z_][A-Za-z0-9_]*|0|NULL|nullptr)$/
static bool match_ptr_init_cast(Str init_trimmed, Str& out_cast, Str& out_rhs) {
  if (init_trimmed.n < 4 || init_trimmed.p[0] != '(') return false;
  int32_t cl = str_find_char(init_trimmed, ')', 1);
  if (cl < 2) return false;
  for (uint32_t i = 1; i < static_cast<uint32_t>(cl); ++i) {
    if (init_trimmed.p[i] == '(') return false;
  }
  Str cast_inner = str_trim(init_trimmed.slice(1, static_cast<uint32_t>(cl)));
  if (cast_inner.n == 0) return false;
  Str rhs = str_trim(init_trimmed.slice(static_cast<uint32_t>(cl + 1), init_trimmed.n));
  if (rhs.n == 0) return false;
  if (!is_ident_only(rhs) && !str_eq_c(rhs, "0")) return false;
  out_cast = cast_inner;
  out_rhs = rhs;
  return true;
}

void strip_redundant_decl_init_casts(LayoutCtx& ctx, const AVec<Rec>& decls, const Rec& sig_rec, AVec<Rec>& out) {
  VolatileArena& a = *ctx.arena;
  out.len = 0;
  if (decls.len == 0) return;

  AVec<ParamTypeEntry> param_types;
  extract_param_types(a, sig_rec, param_types);
  auto find_pt = [&](Str name) -> const TypeSpecStars* {
    for (uint32_t k = 0; k < param_types.len; ++k) {
      if (str_eq(param_types[k].name, name)) return &param_types[k].type;
    }
    return nullptr;
  };

  for (uint32_t i = 0; i < decls.len; ++i) {
    const Rec& r = decls[i];
    if (r.blank || !str_contains_char(r.code, '(')) {
      out.push(a, r);
      continue;
    }
    DeclInfo info;
    if (!parse_local_decl(ctx, r, info) || info.is_protected || info.is_opaque || !info.has_init) {
      out.push(a, r);
      continue;
    }
    bool row_changed = false;
    AVec<Declarator> next_decls;
    for (uint32_t di = 0; di < info.declarators.len; ++di) {
      Declarator d = info.declarators[di];
      if (d.stars.n == 0 || d.array_suffix.n > 0 || !d.has_init) {
        next_decls.push(a, d);
        continue;
      }
      Str cast_inner, rhs;
      if (!match_ptr_init_cast(str_trim(d.init), cast_inner, rhs)) {
        next_decls.push(a, d);
        continue;
      }
      TypeSpecStars cs = parse_type_spec_and_stars(a, cast_inner);
      if (!str_eq(cs.base_type, info.base_type) || !str_eq(cs.stars, d.stars)) {
        next_decls.push(a, d);
        continue;
      }
      bool can_strip = false;
      if (str_eq_c(rhs, "0") || str_eq_c(rhs, "NULL") || str_eq_c(rhs, "nullptr")) {
        can_strip = true;
      } else {
        const TypeSpecStars* pt = find_pt(rhs);
        if (pt) {
          if (str_eq(pt->base_type, info.base_type) && str_eq(pt->stars, d.stars)) {
            can_strip = true;
          } else if (str_eq_c(pt->stars, "*") && str_eq_c(pt->base_type, "void")) {
            can_strip = true;
          } else if (str_eq_c(pt->stars, "*") && str_eq_c(pt->base_type, "const void") &&
                     str_starts_with_c(info.base_type, "const ")) {
            can_strip = true;
          }
        }
      }
      if (can_strip) {
        d.init = rhs;
        row_changed = true;
      }
      next_decls.push(a, d);
    }
    if (row_changed) {
      Rec nr = r;
      nr.code = format_decl(a, info.base_type, next_decls);
      nr.code_modified = true;
      out.push(a, nr);
    } else {
      out.push(a, r);
    }
  }
}

// CAST_PREFIX_RE: /\(\s*(?:(?:const|volatile|unsigned|signed|short|long|struct|union|enum)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s*\*+)?\s*\)/g
static Str strip_cast_prefixes(VolatileArena& a, Str rhs) {
  StrBuf sb;
  uint32_t i = 0;
  while (i < rhs.n) {
    if (rhs.p[i] == '(') {
      uint32_t j = i + 1;
      while (j < rhs.n && is_ws(rhs.p[j])) ++j;
      // zero or more modifiers followed by whitespace
      bool ok = true;
      uint32_t last_word_start = j;
      uint32_t last_word_end = j;
      uint32_t words = 0;
      while (j < rhs.n && is_ident_start(rhs.p[j])) {
        uint32_t ws_s = j;
        while (j < rhs.n && is_ident_char(rhs.p[j])) ++j;
        uint32_t ws_e = j;
        Str w = rhs.slice(ws_s, ws_e);
        uint32_t after_ws = j;
        while (after_ws < rhs.n && is_ws(rhs.p[after_ws])) ++after_ws;
        bool is_mod = str_eq_c(w, "const") || str_eq_c(w, "volatile") ||
                      str_eq_c(w, "unsigned") || str_eq_c(w, "signed") ||
                      str_eq_c(w, "short") || str_eq_c(w, "long") ||
                      str_eq_c(w, "struct") || str_eq_c(w, "union") ||
                      str_eq_c(w, "enum");
        last_word_start = ws_s;
        last_word_end = ws_e;
        ++words;
        if (is_mod && after_ws > j && after_ws < rhs.n && is_ident_start(rhs.p[after_ws])) {
          j = after_ws;
          continue;
        }
        j = after_ws;
        break;
      }
      (void)last_word_start; (void)last_word_end;
      if (words == 0) ok = false;
      if (ok && j < rhs.n && rhs.p[j] == '*') {
        while (j < rhs.n && rhs.p[j] == '*') ++j;
        while (j < rhs.n && is_ws(rhs.p[j])) ++j;
      }
      if (ok && j < rhs.n && rhs.p[j] == ')') {
        sb.push_ch(a, ' ');
        i = j + 1;
        continue;
      }
    }
    sb.push_ch(a, rhs.p[i]);
    ++i;
  }
  return sb.view();
}

static bool is_pure_const_or_param_expr(VolatileArena& a, Str rhs, const StrSet& allowed_idents,
                                        const StrSet* forbidden_idents) {
  if (is_pure_literal_init(rhs)) return true;
  if (has_call_in_code(rhs)) return false;
  Str stripped = strip_cast_prefixes(a, rhs);
  if (has_side_effect_or_deref(stripped)) return false;
  AVec<Str> eq_parts;
  split_top(a, rhs, '=', eq_parts);
  if (eq_parts.len > 1) return false;

  uint32_t i = 0;
  while (i < stripped.n) {
    if (is_ident_char(stripped.p[i])) {
      uint32_t s = i;
      while (i < stripped.n && is_ident_char(stripped.p[i])) ++i;
      if (static_cast<uint8_t>(stripped.p[s]) < 65u) continue;
      Str tok = stripped.slice(s, i);
      if (forbidden_idents && forbidden_idents->has(tok)) return false;
      if (allowed_idents.has(tok) || is_known_type(tok) || is_type_spec_modifier(tok) ||
          str_eq_c(tok, "NULL") || str_eq_c(tok, "nullptr") ||
          str_eq_c(tok, "true") || str_eq_c(tok, "false")) {
        continue;
      }
      return false;
    } else {
      ++i;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Bucket Keys & Comment Resolution (L886-909)
// ---------------------------------------------------------------------------

struct BucketKey {
  uint8_t kind_tag = 0; // 0=uninit, 1=constinit
  Str base_type{};
  Str stars{};
  Str cmt_class{};

  bool eq(const BucketKey& o) const {
    return kind_tag == o.kind_tag && str_eq(base_type, o.base_type) &&
           str_eq(stars, o.stars) && str_eq(cmt_class, o.cmt_class);
  }
};

static BucketKey make_uninit_bucket_key(const DeclInfo& info, Str cmt) {
  Str cmt_norm = str_trim(cmt);
  Str cmt_class;
  if (cmt_norm.n == 0 || is_reg_comment(cmt_norm)) cmt_class = {"__reg__", 7u};
  else if (is_stack_comment(cmt_norm)) cmt_class = {"__stack__", 9u};
  else cmt_class = cmt_norm;
  Str stars = info.declarators.len > 0 ? info.declarators[0].stars : Str{nullptr, 0};
  return BucketKey{0u, info.base_type, stars, cmt_class};
}

static BucketKey make_const_init_bucket_key(Str base_type, Str stars, Str cmt) {
  Str cmt_norm = str_trim(cmt);
  Str cmt_class = is_auto_loc_comment(cmt_norm) ? Str{"__auto__", 8u} : cmt_norm;
  return BucketKey{1u, base_type, stars, cmt_class};
}

static bool resolve_folded_comment(bool entry_is_multi, Str entry_cmt, Str assign_cmt, Str& out_cmt) {
  Str raw_decl = str_trim(entry_cmt);
  Str decl_cmt = (entry_is_multi && str_contains_char(raw_decl, ',')) ? Str{nullptr, 0} : raw_decl;
  Str ac = str_trim(assign_cmt);
  if (decl_cmt.n == 0) { out_cmt = ac; return true; }
  if (ac.n == 0 || str_eq(decl_cmt, ac)) { out_cmt = decl_cmt; return true; }
  if (is_auto_loc_comment(decl_cmt)) { out_cmt = ac; return true; }
  return false;
}

// ---------------------------------------------------------------------------
// Pass 3b: foldLeadingDeclInits (L911-1344)
// ---------------------------------------------------------------------------

struct FoldableEntry {
  uint32_t idx;
  Rec rec;
  DeclInfo info;
  Declarator decl;
  bool is_multi;
  bool active;
};

struct BucketCount {
  BucketKey key;
  uint32_t count;
};

static uint32_t get_bucket_count(const AVec<BucketCount>& vec, const BucketKey& k) {
  for (uint32_t i = 0; i < vec.len; ++i) {
    if (vec[i].key.eq(k)) return vec[i].count;
  }
  return 0u;
}

static void add_bucket_count(VolatileArena& a, AVec<BucketCount>& vec, const BucketKey& k, uint32_t delta) {
  for (uint32_t i = 0; i < vec.len; ++i) {
    if (vec[i].key.eq(k)) { vec[i].count += delta; return; }
  }
  vec.push(a, BucketCount{k, delta});
}

struct PendingCand {
  uint32_t exec_idx;
  uint32_t foldable_idx;
  Str lhs;
  Str rhs;
  Rec assign_rec;
  Str merged_cmt;
  bool is_const_rhs;
  BucketKey u_key;
};

struct PendingBucket {
  BucketKey b_key;
  AVec<PendingCand> list;
};

static uint32_t ceil_div(uint32_t n, uint32_t d) {
  if (n == 0u || d == 0u) return 0u;
  return 1u + (n - 1u) / d;
}

void fold_leading_decl_inits(LayoutCtx& ctx, const AVec<Rec>& top_decls, const AVec<Rec>& exec_body,
                             int32_t body_indent, const Rec& sig_rec, uint32_t max_vars_per_line,
                             AVec<Rec>& out_decls, AVec<Rec>& out_exec) {
  VolatileArena& a = *ctx.arena;
  out_decls.len = 0;
  out_exec.len = 0;

  if (top_decls.len == 0 || exec_body.len == 0) {
    for (uint32_t i = 0; i < top_decls.len; ++i) out_decls.push(a, top_decls[i]);
    for (uint32_t i = 0; i < exec_body.len; ++i) out_exec.push(a, exec_body[i]);
    return;
  }

  StrSet addr_taken;
  bool has_goto_or_label = false;
  for (uint32_t i = 0; i < top_decls.len; ++i) {
    if (top_decls[i].blank) continue;
    if (str_contains_char(top_decls[i].code, '&')) {
      collect_addr_of_idents(a, top_decls[i].code, addr_taken);
    }
  }
  for (uint32_t i = 0; i < exec_body.len; ++i) {
    if (exec_body[i].blank) continue;
    Str c = exec_body[i].code;
    if (str_contains_char(c, '&')) collect_addr_of_idents(a, c, addr_taken);
    if (!has_goto_or_label) {
      Str ct = str_trim(c);
      if ((ct.n > 0 && ct.p[ct.n - 1] == ':' && is_label_line(ct)) ||
          (str_contains_c(c, "goto") && has_word_in_code(c, "goto"))) {
        has_goto_or_label = true;
      }
    }
  }

  StrSet param_names;
  extract_param_names(a, sig_rec, param_names);

  StrSet uninit_locals;
  StrSet init_locals;
  StrSet decl_init_used;
  AVec<FoldableEntry> foldables;

  for (uint32_t i = 0; i < top_decls.len; ++i) {
    const Rec& r = top_decls[i];
    DeclInfo info;
    if (!parse_local_decl(ctx, r, info)) continue;
    if (info.is_opaque) {
      Str c = r.code;
      uint32_t p = 0;
      while (p < c.n) {
        if (is_ident_char(c.p[p])) {
          uint32_t s = p;
          while (p < c.n && is_ident_char(c.p[p])) ++p;
          if (static_cast<uint8_t>(c.p[s]) >= 65u) {
            Str tok = c.slice(s, p);
            if (info.has_init) decl_init_used.add(a, tok);
            else uninit_locals.add(a, tok);
          }
        } else {
          ++p;
        }
      }
      continue;
    }
    for (uint32_t di = 0; di < info.declarators.len; ++di) {
      const Declarator& d = info.declarators[di];
      if (d.array_suffix.n > 0) {
        if (!info.is_protected) init_locals.add(a, d.name);
      }
      if (d.has_init) {
        if (!info.is_protected && !addr_taken.has(d.name)) init_locals.add(a, d.name);
        Str init_s = d.init;
        uint32_t p = 0;
        while (p < init_s.n) {
          if (is_ident_char(init_s.p[p])) {
            uint32_t s = p;
            while (p < init_s.n && is_ident_char(init_s.p[p])) ++p;
            if (static_cast<uint8_t>(init_s.p[s]) >= 65u) {
              decl_init_used.add(a, init_s.slice(s, p));
            }
          } else {
            ++p;
          }
        }
      } else {
        uninit_locals.add(a, d.name);
      }
    }
    if (info.is_protected || info.has_init || info.declarators.len == 0) continue;
    if (r.lit_count > 0) continue;
    bool is_multi = info.declarators.len > 1;
    for (uint32_t di = 0; di < info.declarators.len; ++di) {
      const Declarator& d = info.declarators[di];
      if (d.array_suffix.n > 0) continue;
      if (addr_taken.has(d.name)) continue;
      foldables.push(a, FoldableEntry{i, r, info, d, is_multi, true});
    }
  }

  uint32_t active_foldables = 0;
  for (uint32_t fi = 0; fi < foldables.len; ++fi) {
    if (decl_init_used.has(foldables[fi].decl.name)) {
      foldables[fi].active = false;
    } else {
      ++active_foldables;
    }
  }
  if (active_foldables == 0) {
    for (uint32_t i = 0; i < top_decls.len; ++i) out_decls.push(a, top_decls[i]);
    for (uint32_t i = 0; i < exec_body.len; ++i) out_exec.push(a, exec_body[i]);
    return;
  }

  auto find_foldable = [&](Str name) -> int32_t {
    for (uint32_t fi = 0; fi < foldables.len; ++fi) {
      if (foldables[fi].active && str_eq(foldables[fi].decl.name, name)) {
        return static_cast<int32_t>(fi);
      }
    }
    return -1;
  };

  StrSet pure_allowed;
  for (uint32_t i = 0; i < param_names.items.len; ++i) pure_allowed.add(a, param_names.items[i]);
  for (uint32_t i = 0; i < init_locals.items.len; ++i) pure_allowed.add(a, init_locals.items[i]);

  // folded_names_by_idx[top_decl_idx] = list of folded names
  AVec<StrSet> folded_names_by_idx;
  for (uint32_t i = 0; i < top_decls.len; ++i) folded_names_by_idx.push(a, StrSet{});
  if (ctx.check_oom() || folded_names_by_idx.len < top_decls.len) return;
  AVec<Rec> folded_decls;
  uint32_t consumed_exec_end = 0;

  // Phase A: leading contiguous simple assignments
  for (uint32_t i = 0; i < exec_body.len; ++i) {
    const Rec& r = exec_body[i];
    if (r.blank) {
      if (folded_decls.len > 0) consumed_exec_end = i + 1;
      continue;
    }
    if (r.indent != body_indent) break;
    Str lhs, raw_rhs;
    if (!match_simple_assign(str_trim(r.code), lhs, raw_rhs)) break;
    Str rhs = str_trim(raw_rhs);
    if (rhs.n == 0 || str_contains_char(rhs, ';') || str_contains_char(rhs, '{') ||
        str_contains_char(rhs, '}')) break;
    AVec<Str> comma_parts;
    split_top(a, rhs, ',', comma_parts);
    if (comma_parts.len != 1) break;
    if (has_call_in_code(rhs) || has_fn_ptr_call_init(rhs)) break;

    int32_t fidx = find_foldable(lhs);
    if (fidx < 0) break;

    // Check uninit_locals dependency
    bool depends_uninit = false;
    uint32_t p = 0;
    while (p < rhs.n) {
      if (is_ident_char(rhs.p[p])) {
        uint32_t s = p;
        while (p < rhs.n && is_ident_char(rhs.p[p])) ++p;
        if (static_cast<uint8_t>(rhs.p[s]) >= 65u && uninit_locals.has(rhs.slice(s, p))) {
          depends_uninit = true;
          break;
        }
      } else {
        ++p;
      }
    }
    if (depends_uninit) break;

    if (has_goto_or_label && !is_pure_const_or_param_expr(a, rhs, pure_allowed, &addr_taken)) {
      break;
    }

    FoldableEntry& entry = foldables[fidx];
    Str merged_cmt;
    if (!resolve_folded_comment(entry.is_multi, entry.rec.cmt, r.cmt, merged_cmt)) break;

    folded_names_by_idx[entry.idx].add(a, lhs);
    AVec<Declarator> one_d;
    Declarator d = entry.decl;
    d.init = rhs;
    d.has_init = true;
    one_d.push(a, d);
    Rec fd = entry.rec;
    fd.code = format_decl(a, entry.info.base_type, one_d);
    fd.code_modified = true;
    fd.lits_src_idx = r.lits_src_idx >= 0 ? r.lits_src_idx : r.src_idx;
    fd.lit_start = r.lit_start;
    fd.lit_count = r.lit_count;
    fd.cmt = merged_cmt;
    fd.cmt_modified = true;
    if (fd.kind == HEX_LAYOUT_KIND_NONE) {
      fd.kind = HEX_LAYOUT_KIND_DECL;
      fd.set_kind_decl = true;
    }
    folded_decls.push(a, fd);

    uninit_locals.erase(lhs);
    entry.active = false;
    --active_foldables;
    pure_allowed.add(a, lhs);
    consumed_exec_end = i + 1;
  }

  // Phase B: straight-line prefix line-reducing folding
  bool* removed_exec = a.alloc_n<bool>(exec_body.len);
  if (!removed_exec) { ctx.oom = true; return; }
  for (uint32_t i = 0; i < exec_body.len; ++i) removed_exec[i] = false;

  if (active_foldables > 0 && consumed_exec_end < exec_body.len) {
    AVec<BucketCount> uninit_bucket_count;
    AVec<BucketCount> const_init_bucket_count;
    uint32_t max_const_per_line = max_vars_per_line < 4u ? max_vars_per_line : 4u;

    for (uint32_t i = 0; i < top_decls.len; ++i) {
      const Rec& dr = top_decls[i];
      DeclInfo info;
      if (!parse_local_decl(ctx, dr, info)) continue;
      const StrSet& taken = folded_names_by_idx[i];
      if (is_simple_groupable_decl(info)) {
        uint32_t rem = 0;
        for (uint32_t di = 0; di < info.declarators.len; ++di) {
          if (!taken.has(info.declarators[di].name)) ++rem;
        }
        if (rem > 0) {
          add_bucket_count(a, uninit_bucket_count, make_uninit_bucket_key(info, dr.cmt), rem);
        }
      } else if (is_simple_const_init_decl(dr, info)) {
        add_bucket_count(a, const_init_bucket_count,
                         make_const_init_bucket_key(info.base_type, info.declarators[0].stars, dr.cmt),
                         info.declarators.len);
      }
    }
    for (uint32_t i = 0; i < folded_decls.len; ++i) {
      DeclInfo info;
      if (parse_local_decl(ctx, folded_decls[i], info) && is_simple_const_init_decl(folded_decls[i], info)) {
        add_bucket_count(a, const_init_bucket_count,
                         make_const_init_bucket_key(info.base_type, info.declarators[0].stars, folded_decls[i].cmt),
                         info.declarators.len);
      }
    }

    StrSet used_in_prefix;
    StrSet modified_in_prefix;
    StrSet pending_seen;
    AVec<PendingBucket> pending_by_bucket;

    for (uint32_t i = consumed_exec_end; i < exec_body.len; ++i) {
      const Rec& r = exec_body[i];
      if (r.blank) continue;
      if (r.indent != body_indent) break;
      Str c = str_trim(r.code);
      if (c.n == 0 || str_contains_char(c, '{') || str_contains_char(c, '}')) break;
      if (is_control_flow_start(c) || is_label_line(c)) break;

      bool handled = false;
      Str lhs, raw_rhs;
      if (match_simple_assign(c, lhs, raw_rhs)) {
        int32_t fidx = find_foldable(lhs);
        if (fidx >= 0 && !pending_seen.has(lhs) && !used_in_prefix.has(lhs)) {
          Str rhs = str_trim(raw_rhs);
          AVec<Str> comma_parts;
          split_top(a, rhs, ',', comma_parts);
          if (rhs.n > 0 && !str_contains_char(rhs, ';') && !str_contains_char(rhs, '{') &&
              !str_contains_char(rhs, '}') && comma_parts.len == 1 &&
              !has_call_in_code(rhs) && !has_fn_ptr_call_init(rhs)) {
            bool depends_uninit = false;
            uint32_t p = 0;
            while (p < rhs.n) {
              if (is_ident_char(rhs.p[p])) {
                uint32_t s = p;
                while (p < rhs.n && is_ident_char(rhs.p[p])) ++p;
                if (static_cast<uint8_t>(rhs.p[s]) >= 65u && uninit_locals.has(rhs.slice(s, p))) {
                  depends_uninit = true;
                  break;
                }
              } else {
                ++p;
              }
            }
            bool is_const_rhs = is_pure_literal_init(rhs) && r.lit_count == 0;
            bool is_pure_inv = false;
            if (!depends_uninit) {
              if (is_const_rhs) {
                is_pure_inv = true;
              } else if (r.lit_count == 0) {
                StrSet forb;
                for (uint32_t k = 0; k < addr_taken.items.len; ++k) forb.add(a, addr_taken.items[k]);
                for (uint32_t k = 0; k < modified_in_prefix.items.len; ++k) forb.add(a, modified_in_prefix.items[k]);
                is_pure_inv = is_pure_const_or_param_expr(a, rhs, pure_allowed, &forb);
              }
            }
            if (is_pure_inv) {
              FoldableEntry& entry = foldables[fidx];
              Str merged_cmt;
              if (resolve_folded_comment(entry.is_multi, entry.rec.cmt, r.cmt, merged_cmt)) {
                BucketKey u_key = make_uninit_bucket_key(entry.info, entry.rec.cmt);
                BucketKey b_key = make_const_init_bucket_key(entry.info.base_type, entry.decl.stars, merged_cmt);
                PendingCand cand{i, static_cast<uint32_t>(fidx), lhs, rhs, r, merged_cmt, is_const_rhs, u_key};
                int32_t bi = -1;
                for (uint32_t k = 0; k < pending_by_bucket.len; ++k) {
                  if (pending_by_bucket[k].b_key.eq(b_key)) { bi = static_cast<int32_t>(k); break; }
                }
                if (bi < 0) {
                  PendingBucket pb;
                  pb.b_key = b_key;
                  pb.list.push(a, cand);
                  pending_by_bucket.push(a, pb);
                } else {
                  pending_by_bucket[bi].list.push(a, cand);
                }
                pending_seen.add(a, lhs);
                handled = true;
              }
            }
          }
        }
      }

      if (!handled) {
        uint32_t p = 0;
        while (p < c.n) {
          if (is_ident_char(c.p[p])) {
            uint32_t s = p;
            while (p < c.n && is_ident_char(c.p[p])) ++p;
            if (static_cast<uint8_t>(c.p[s]) >= 65u) {
              used_in_prefix.add(a, c.slice(s, p));
            }
          } else {
            ++p;
          }
        }
        Str mlhs;
        if (match_lhs_assign(c, mlhs)) modified_in_prefix.add(a, mlhs);
        if (has_mutating_op(c)) collect_mut_idents(a, c, modified_in_prefix);
      }
    }

    // Evaluate net line reduction per bucket
    AVec<PendingCand> committed;
    for (uint32_t bi = 0; bi < pending_by_bucket.len; ++bi) {
      const BucketKey& b_key = pending_by_bucket[bi].b_key;
      const AVec<PendingCand>& list = pending_by_bucket[bi].list;
      if (list.len == 0) continue;

      AVec<BucketCount> u_removals;
      for (uint32_t li = 0; li < list.len; ++li) {
        add_bucket_count(a, u_removals, list[li].u_key, 1u);
      }
      int32_t delta_uninit = 0;
      for (uint32_t ui = 0; ui < u_removals.len; ++ui) {
        uint32_t rem = u_removals[ui].count;
        uint32_t before = get_bucket_count(uninit_bucket_count, u_removals[ui].key);
        if (before == 0) before = rem;
        uint32_t after = before > rem ? (before - rem) : 0u;
        delta_uninit += static_cast<int32_t>(ceil_div(after, max_vars_per_line)) -
                        static_cast<int32_t>(ceil_div(before, max_vars_per_line));
      }

      bool all_const = true;
      for (uint32_t li = 0; li < list.len; ++li) {
        if (!list[li].is_const_rhs) { all_const = false; break; }
      }
      uint32_t existing_const = get_bucket_count(const_init_bucket_count, b_key);
      int32_t delta_init = 0;
      if (all_const && existing_const > 0) {
        delta_init = static_cast<int32_t>(ceil_div(existing_const + list.len, max_const_per_line)) -
                     static_cast<int32_t>(ceil_div(existing_const, max_const_per_line));
      } else {
        const FoldableEntry& first_e = foldables[list[0].foldable_idx];
        uint32_t base_prefix_len = first_e.info.base_type.n + 2u;
        uint32_t line_count = 0;
        uint32_t chunk_len = 0;
        uint32_t chunk_vars = 0;
        for (uint32_t li = 0; li < list.len; ++li) {
          const PendingCand& cand = list[li];
          const FoldableEntry& ce = foldables[cand.foldable_idx];
          uint32_t item_len = ce.decl.stars.n + cand.lhs.n + 3u + cand.rhs.n;
          if (chunk_vars == 0) {
            ++line_count;
            chunk_vars = 1;
            chunk_len = base_prefix_len + item_len;
          } else if (chunk_vars < max_const_per_line && chunk_len + 2u + item_len <= DECL_MAX_LINE_LEN) {
            ++chunk_vars;
            chunk_len += 2u + item_len;
          } else {
            ++line_count;
            chunk_vars = 1;
            chunk_len = base_prefix_len + item_len;
          }
        }
        delta_init = static_cast<int32_t>(line_count);
      }

      int32_t merge_credit = 0;
      if (delta_init == 1 && delta_uninit == 0 && list.len == 1) {
        const PendingCand& only = list[0];
        const FoldableEntry& oe = foldables[only.foldable_idx];
        if (is_auto_loc_comment(only.merged_cmt) && only.rhs.n <= 36u &&
            !str_contains_char(only.rhs, '{') && !str_contains_char(only.rhs, '}')) {
          uint32_t uk_before = get_bucket_count(uninit_bucket_count, only.u_key);
          uint32_t uk_after = uk_before > 0u ? (uk_before - 1u) : 0u;
          uint32_t rem_on_last = uk_after > 0u ? (((uk_after - 1u) % max_vars_per_line) + 1u) : 0u;
          if (rem_on_last > 0u && rem_on_last + 1u <= max_vars_per_line) {
            uint32_t est_len = oe.info.base_type.n + 2u +
                               rem_on_last * (oe.decl.stars.n + 6u) +
                               oe.decl.stars.n + only.lhs.n + 3u + only.rhs.n;
            if (est_len <= DECL_MAX_LINE_LEN) {
              merge_credit = -1;
            }
          } else if (existing_const > 0u && existing_const < max_vars_per_line) {
            merge_credit = -1;
          }
        }
      }

      int32_t net_delta = -static_cast<int32_t>(list.len) + delta_uninit + delta_init + merge_credit;
      if (net_delta < 0) {
        for (uint32_t li = 0; li < list.len; ++li) committed.push(a, list[li]);
      }
    }

    // Sort committed by exec_idx ascending (insertion sort)
    for (uint32_t i = 1; i < committed.len; ++i) {
      PendingCand key = committed[i];
      int32_t j = static_cast<int32_t>(i) - 1;
      while (j >= 0 && committed[j].exec_idx > key.exec_idx) {
        committed[j + 1] = committed[j];
        --j;
      }
      committed[j + 1] = key;
    }

    for (uint32_t ci = 0; ci < committed.len; ++ci) {
      const PendingCand& c = committed[ci];
      FoldableEntry& entry = foldables[c.foldable_idx];
      folded_names_by_idx[entry.idx].add(a, c.lhs);
      AVec<Declarator> one_d;
      Declarator d = entry.decl;
      d.init = c.rhs;
      d.has_init = true;
      one_d.push(a, d);
      Rec fd = entry.rec;
      fd.code = format_decl(a, entry.info.base_type, one_d);
      fd.code_modified = true;
      fd.lits_src_idx = c.assign_rec.lits_src_idx >= 0 ? c.assign_rec.lits_src_idx : c.assign_rec.src_idx;
      fd.lit_start = c.assign_rec.lit_start;
      fd.lit_count = c.assign_rec.lit_count;
      fd.cmt = c.merged_cmt;
      fd.cmt_modified = true;
      if (fd.kind == HEX_LAYOUT_KIND_NONE) {
        fd.kind = HEX_LAYOUT_KIND_DECL;
        fd.set_kind_decl = true;
      }
      folded_decls.push(a, fd);
      uninit_locals.erase(c.lhs);
      entry.active = false;
      pure_allowed.add(a, c.lhs);
      removed_exec[c.exec_idx] = true;
    }
  }

  if (folded_decls.len == 0) {
    for (uint32_t i = 0; i < top_decls.len; ++i) out_decls.push(a, top_decls[i]);
    for (uint32_t i = 0; i < exec_body.len; ++i) out_exec.push(a, exec_body[i]);
    return;
  }

  for (uint32_t i = 0; i < top_decls.len; ++i) {
    const StrSet& folded_set = folded_names_by_idx[i];
    if (folded_set.empty()) {
      out_decls.push(a, top_decls[i]);
      continue;
    }
    DeclInfo info;
    if (!parse_local_decl(ctx, top_decls[i], info)) {
      out_decls.push(a, top_decls[i]);
      continue;
    }
    AVec<Declarator> remaining;
    for (uint32_t di = 0; di < info.declarators.len; ++di) {
      if (!folded_set.has(info.declarators[di].name)) remaining.push(a, info.declarators[di]);
    }
    if (remaining.len > 0) {
      Rec nr = top_decls[i];
      nr.code = format_decl(a, info.base_type, remaining);
      nr.code_modified = true;
      out_decls.push(a, nr);
    }
  }
  for (uint32_t i = 0; i < folded_decls.len; ++i) out_decls.push(a, folded_decls[i]);
  for (uint32_t i = consumed_exec_end; i < exec_body.len; ++i) {
    if (!removed_exec[i]) out_exec.push(a, exec_body[i]);
  }
}

// ---------------------------------------------------------------------------
// Pass 4a: groupDeclarations (L1346-1501)
// ---------------------------------------------------------------------------

struct GroupEntry {
  Declarator decl;
  Str cmt;
};

struct GroupSlot {
  bool is_bucket;
  Rec rec;          // for single or template_rec for bucket
  BucketKey key;    // for bucket
  bool is_const_init;
  AVec<GroupEntry> entries;
};

void group_declarations(LayoutCtx& ctx, const AVec<Rec>& top_decls, uint32_t max_vars_per_line,
                        bool do_group_init, AVec<Rec>& out) {
  VolatileArena& a = *ctx.arena;
  out.len = 0;
  if (top_decls.len < 2) {
    for (uint32_t i = 0; i < top_decls.len; ++i) out.push(a, top_decls[i]);
    return;
  }

  AVec<GroupSlot> slots;
  for (uint32_t i = 0; i < top_decls.len; ++i) {
    const Rec& r = top_decls[i];
    DeclInfo info;
    if (!parse_local_decl(ctx, r, info)) {
      GroupSlot gs{};
      gs.is_bucket = false;
      gs.rec = r;
      slots.push(a, gs);
      continue;
    }
    bool is_uninit = is_simple_groupable_decl(info);
    bool is_const_init = !is_uninit && is_simple_const_init_decl(r, info);
    if (!is_uninit && !is_const_init) {
      GroupSlot gs{};
      gs.is_bucket = false;
      gs.rec = r;
      slots.push(a, gs);
      continue;
    }
    Str stars = info.declarators[0].stars;
    BucketKey key = is_const_init
        ? make_const_init_bucket_key(info.base_type, stars, r.cmt)
        : make_uninit_bucket_key(info, r.cmt);

    int32_t found = -1;
    for (uint32_t si = 0; si < slots.len; ++si) {
      if (slots[si].is_bucket && slots[si].key.eq(key)) {
        found = static_cast<int32_t>(si);
        break;
      }
    }
    if (found < 0) {
      GroupSlot gs{};
      gs.is_bucket = true;
      gs.rec = r;
      gs.key = key;
      gs.is_const_init = is_const_init;
      if (!slots.push(a, gs)) { ctx.oom = true; return; }
      found = static_cast<int32_t>(slots.len) - 1;
    }
    Str cmt_norm = str_trim(r.cmt);
    for (uint32_t di = 0; di < info.declarators.len; ++di) {
      slots[found].entries.push(a, GroupEntry{info.declarators[di], cmt_norm});
    }
  }

  AVec<Rec> stage1;
  for (uint32_t si = 0; si < slots.len; ++si) {
    const GroupSlot& s = slots[si];
    if (!s.is_bucket) {
      stage1.push(a, s.rec);
      continue;
    }
    bool allow_full_const_scalar =
        do_group_init && s.is_const_init && s.key.stars.n == 0 &&
        is_simple_scalar_base_type(s.key.base_type);
    uint32_t max_per_line = (s.is_const_init && !allow_full_const_scalar)
        ? (max_vars_per_line < 4u ? max_vars_per_line : 4u)
        : max_vars_per_line;
    uint32_t base_prefix_len = s.key.base_type.n + 2u;
    bool is_auto_cls = str_eq_c(s.key.cmt_class, "__reg__") ||
                       str_eq_c(s.key.cmt_class, "__stack__") ||
                       str_eq_c(s.key.cmt_class, "__auto__");

    AVec<GroupEntry> chunk;
    uint32_t chunk_len = 0;
    auto flush_chunk = [&]() {
      if (chunk.len == 0) return;
      AVec<Declarator> ds;
      AVec<Str> cmts;
      for (uint32_t ci = 0; ci < chunk.len; ++ci) {
        ds.push(a, chunk[ci].decl);
        cmts.push(a, chunk[ci].cmt);
      }
      Rec nr = s.rec;
      nr.code = format_decl(a, s.key.base_type, ds);
      nr.code_modified = true;
      nr.cmt = is_auto_cls ? merge_auto_comments(a, cmts) : s.key.cmt_class;
      nr.cmt_modified = true;
      if (nr.kind == HEX_LAYOUT_KIND_NONE) {
        nr.kind = HEX_LAYOUT_KIND_DECL;
        nr.set_kind_decl = true;
      }
      stage1.push(a, nr);
      chunk.len = 0;
      chunk_len = 0;
    };

    for (uint32_t ei = 0; ei < s.entries.len; ++ei) {
      const GroupEntry& entry = s.entries[ei];
      uint32_t item_len = entry.decl.stars.n + entry.decl.name.n + entry.decl.array_suffix.n +
                          (entry.decl.has_init ? (3u + entry.decl.init.n) : 0u);
      if (chunk.len > 0 &&
          (chunk.len >= max_per_line || chunk_len + 2u + item_len > DECL_MAX_LINE_LEN)) {
        flush_chunk();
      }
      chunk_len = (chunk.len == 0) ? (base_prefix_len + item_len) : (chunk_len + 2u + item_len);
      chunk.push(a, entry);
    }
    flush_chunk();
  }

  if (!do_group_init || stage1.len < 2) {
    for (uint32_t i = 0; i < stage1.len; ++i) out.push(a, stage1[i]);
    return;
  }

  uint32_t max_init_per_line = max_vars_per_line < 4u ? max_vars_per_line : 4u;
  uint32_t idx = 0;
  while (idx < stage1.len) {
    const Rec& r = stage1[idx];
    DeclInfo info;
    if (!parse_local_decl(ctx, r, info) || !is_simple_short_init_decl(r, info) ||
        is_simple_const_init_decl(r, info)) {
      out.push(a, r);
      ++idx;
      continue;
    }
    Str stars = info.declarators[0].stars;
    AVec<Declarator> run_decls;
    StrSet run_names;
    for (uint32_t di = 0; di < info.declarators.len; ++di) {
      run_decls.push(a, info.declarators[di]);
      run_names.add(a, info.declarators[di].name);
    }
    AVec<Str> run_cmts;
    run_cmts.push(a, str_trim(r.cmt));
    Str cur_code = format_decl(a, info.base_type, run_decls);

    uint32_t j = idx + 1;
    while (j < stage1.len && run_decls.len < max_init_per_line) {
      const Rec& nr = stage1[j];
      DeclInfo ninfo;
      if (!parse_local_decl(ctx, nr, ninfo) || !is_simple_short_init_decl(nr, ninfo) ||
          is_simple_const_init_decl(nr, ninfo)) break;
      if (!str_eq(ninfo.base_type, info.base_type) || !str_eq(ninfo.declarators[0].stars, stars)) break;
      if (run_decls.len + ninfo.declarators.len > max_init_per_line) break;

      bool dep = false;
      for (uint32_t ndi = 0; ndi < ninfo.declarators.len && !dep; ++ndi) {
        if (!ninfo.declarators[ndi].has_init) continue;
        for (uint32_t rn = 0; rn < run_names.items.len; ++rn) {
          if (code_contains_ident(ninfo.declarators[ndi].init, run_names.items[rn])) {
            dep = true;
            break;
          }
        }
      }
      if (dep) break;

      AVec<Declarator> cand_decls;
      for (uint32_t k = 0; k < run_decls.len; ++k) cand_decls.push(a, run_decls[k]);
      for (uint32_t k = 0; k < ninfo.declarators.len; ++k) cand_decls.push(a, ninfo.declarators[k]);
      Str cand_code = format_decl(a, info.base_type, cand_decls);
      if (cand_code.n > DECL_MAX_LINE_LEN) break;

      run_decls = cand_decls;
      for (uint32_t k = 0; k < ninfo.declarators.len; ++k) run_names.add(a, ninfo.declarators[k].name);
      run_cmts.push(a, str_trim(nr.cmt));
      cur_code = cand_code;
      ++j;
    }

    if (j == idx + 1) {
      out.push(a, r);
    } else {
      Rec mr = r;
      mr.code = cur_code;
      mr.code_modified = true;
      mr.cmt = merge_auto_comments(a, run_cmts);
      mr.cmt_modified = true;
      if (mr.kind == HEX_LAYOUT_KIND_NONE) {
        mr.kind = HEX_LAYOUT_KIND_DECL;
        mr.set_kind_decl = true;
      }
      out.push(a, mr);
    }
    idx = j;
  }
}

// ---------------------------------------------------------------------------
// Pass 4b: sortDeclBlock (L1503-1601)
// ---------------------------------------------------------------------------

static void collect_decl_forbidden_params(VolatileArena& a, const AVec<Rec>& decls, StrSet& out) {
  for (uint32_t i = 0; i < decls.len; ++i) {
    Str c = decls[i].code;
    if (str_contains_char(c, '&')) collect_addr_of_idents(a, c, out);
    if (has_mutating_op(c)) collect_mut_idents(a, c, out);
  }
}

static bool is_simple_mergeable_decl(const Rec& rec, const DeclInfo& info) {
  if (info.is_protected || info.is_opaque || info.declarators.len == 0) return false;
  if (rec.lit_count > 0) return false;
  if (!is_auto_loc_comment(rec.cmt)) return false;
  Str first_stars = info.declarators[0].stars;
  for (uint32_t i = 0; i < info.declarators.len; ++i) {
    const Declarator& d = info.declarators[i];
    if (d.array_suffix.n > 0 || !str_eq(d.stars, first_stars)) return false;
    if (d.has_init) {
      if (d.init.n > 36u) return false;
      if (str_contains_char(d.init, '{') || str_contains_char(d.init, '}')) return false;
      if (has_mutating_op(d.init)) return false;
      if (has_call_in_code(d.init) || has_fn_ptr_call_init(d.init)) return false;
    }
  }
  return true;
}

static bool is_pure_param_init_line(VolatileArena& a, const Rec& rec, const DeclInfo& info,
                                    const StrSet& param_names, const StrSet* forbidden_params) {
  if (info.is_protected || info.is_opaque || !info.has_init || info.declarators.len == 0) return false;
  if (rec.lit_count > 0) return false;
  Str first_stars = info.declarators[0].stars;
  for (uint32_t i = 0; i < info.declarators.len; ++i) {
    const Declarator& d = info.declarators[i];
    if (d.array_suffix.n > 0 || !str_eq(d.stars, first_stars) || !d.has_init) return false;
    if (!is_pure_const_or_param_expr(a, d.init, param_names, forbidden_params)) return false;
  }
  return true;
}

struct SortableDecl {
  Rec rec;
  int32_t cat;
  int32_t width;
  int32_t init_rank;
  uint32_t orig_idx;
};

void sort_decl_block(LayoutCtx& ctx, const AVec<Rec>& decls, const Rec* sig_rec, AVec<Rec>& out) {
  VolatileArena& a = *ctx.arena;
  out.len = 0;

  AVec<DeclInfo> infos;
  for (uint32_t i = 0; i < decls.len; ++i) {
    DeclInfo info;
    if (!parse_local_decl(ctx, decls[i], info) || info.is_protected || info.is_opaque) {
      for (uint32_t k = 0; k < decls.len; ++k) out.push(a, decls[k]);
      return;
    }
    if (!infos.push(a, info)) { ctx.oom = true; return; }
  }

  StrSet param_names;
  bool has_params = false;
  if (sig_rec) {
    extract_param_names(a, *sig_rec, param_names);
    has_params = !param_names.empty();
  }
  StrSet forbidden_params;
  if (has_params) collect_decl_forbidden_params(a, decls, forbidden_params);
  const StrSet* forb_ptr = has_params ? &forbidden_params : nullptr;

  AVec<SortableDecl> sortable;
  AVec<Rec> inits;
  for (uint32_t i = 0; i < decls.len; ++i) {
    const Rec& r = decls[i];
    const DeclInfo& info = infos[i];

    bool is_zero_arr = info.has_init && info.declarators.len > 0;
    if (is_zero_arr) {
      for (uint32_t di = 0; di < info.declarators.len; ++di) {
        const Declarator& d = info.declarators[di];
        if (d.array_suffix.n == 0 || !d.has_init ||
            (!str_eq_c(d.init, "{0}") && !str_eq_c(d.init, "{ 0 }"))) {
          is_zero_arr = false;
          break;
        }
      }
    }

    bool is_const_scalar = is_simple_const_init_decl(r, info);
    bool is_pure_param = !is_const_scalar && sig_rec &&
                         is_pure_param_init_line(a, r, info, param_names, forb_ptr);

    bool is_mixed_pure = false;
    if (!is_const_scalar && !is_pure_param && info.has_init && r.lit_count == 0 &&
        info.declarators.len > 1) {
      bool has_uninit_or_const = false;
      bool all_pure = true;
      for (uint32_t di = 0; di < info.declarators.len; ++di) {
        const Declarator& d = info.declarators[di];
        if (d.array_suffix.n > 0) { all_pure = false; break; }
        if (!d.has_init || is_pure_literal_init(d.init)) {
          has_uninit_or_const = true;
        } else if (sig_rec && is_pure_const_or_param_expr(a, d.init, param_names, forb_ptr)) {
          // ok
        } else {
          all_pure = false;
          break;
        }
      }
      is_mixed_pure = has_uninit_or_const && all_pure;
    }

    if (!info.has_init || is_const_scalar || is_pure_param || is_zero_arr || is_mixed_pure) {
      int32_t cat = decl_category(info);
      int32_t width = (cat == 1 || cat == 2) ? scalar_width_rank(info.base_type) : 0;
      sortable.push(a, SortableDecl{r, cat, width, info.has_init ? 1 : 0, i});
    } else {
      inits.push(a, r);
    }
  }

  // Insertion sort on total order: cat asc, width desc, init_rank asc, orig_idx asc
  for (uint32_t i = 1; i < sortable.len; ++i) {
    SortableDecl key = sortable[i];
    int32_t j = static_cast<int32_t>(i) - 1;
    while (j >= 0) {
      const SortableDecl& x = sortable[j];
      bool greater = false;
      if (x.cat != key.cat) greater = x.cat > key.cat;
      else if (x.width != key.width) greater = x.width < key.width;
      else if (x.init_rank != key.init_rank) greater = x.init_rank > key.init_rank;
      else greater = x.orig_idx > key.orig_idx;
      if (!greater) break;
      sortable[j + 1] = sortable[j];
      --j;
    }
    sortable[j + 1] = key;
  }

  for (uint32_t i = 0; i < sortable.len; ++i) out.push(a, sortable[i].rec);
  for (uint32_t i = 0; i < inits.len; ++i) out.push(a, inits[i]);
}

// ---------------------------------------------------------------------------
// Pass 4c: mergeCompatibleDecls (L1603-1821)
// ---------------------------------------------------------------------------

struct MergeItem {
  Rec rec;
  bool has_info;
  DeclInfo info; // original parsed info (never overwritten during Phase 1A/1B!)
  AVec<Declarator> decls;
  AVec<Str> cmts;
  bool modified;
  bool removed;
};

static uint32_t count_inits(const AVec<Declarator>& arr) {
  uint32_t n = 0;
  for (uint32_t i = 0; i < arr.len; ++i) {
    if (arr[i].has_init) ++n;
  }
  return n;
}

void merge_compatible_decls(LayoutCtx& ctx, const AVec<Rec>& decls, uint32_t max_vars_per_line,
                            const Rec* sig_rec, AVec<Rec>& out) {
  VolatileArena& a = *ctx.arena;
  out.len = 0;
  if (decls.len < 2) {
    for (uint32_t i = 0; i < decls.len; ++i) out.push(a, decls[i]);
    return;
  }

  uint32_t max_init_per_line = max_vars_per_line < 4u ? max_vars_per_line : 4u;
  StrSet param_names;
  bool has_params = false;
  if (sig_rec) {
    extract_param_names(a, *sig_rec, param_names);
    has_params = !param_names.empty();
  }
  StrSet forbidden_params;
  if (has_params) collect_decl_forbidden_params(a, decls, forbidden_params);
  const StrSet* forb_ptr = has_params ? &forbidden_params : nullptr;

  AVec<MergeItem> items;
  for (uint32_t i = 0; i < decls.len; ++i) {
    MergeItem it{};
    it.rec = decls[i];
    it.has_info = parse_local_decl(ctx, decls[i], it.info);
    if (it.has_info && !it.info.is_opaque) {
      for (uint32_t di = 0; di < it.info.declarators.len; ++di) {
        it.decls.push(a, it.info.declarators[di]);
      }
    }
    it.cmts.push(a, str_trim(decls[i].cmt));
    it.modified = false;
    it.removed = false;
    if (!items.push(a, it)) { ctx.oom = true; return; }
  }
  if (ctx.check_oom()) return;

  auto is_pure_const_or_param_line = [&](const MergeItem& it) -> bool {
    if (!it.has_info) return false;
    if (is_simple_const_init_decl(it.rec, it.info)) return true;
    if (sig_rec && is_pure_param_init_line(a, it.rec, it.info, param_names, forb_ptr)) return true;
    return false;
  };

  // Phase 1A: upward fold
  for (uint32_t i = 1; i < items.len; ++i) {
    MergeItem& cur = items[i];
    if (cur.removed || !cur.has_info || cur.decls.len == 0 || !is_simple_mergeable_decl(cur.rec, cur.info)) continue;
    if (!cur.info.has_init || !is_pure_const_or_param_line(cur)) continue;
    Str cur_stars = cur.decls[0].stars;
    uint32_t cur_inits = count_inits(cur.decls);

    for (int32_t t = static_cast<int32_t>(i) - 1; t >= 0; --t) {
      MergeItem& cand = items[t];
      if (cand.removed || !cand.has_info || cand.decls.len == 0 || !is_simple_mergeable_decl(cand.rec, cand.info)) continue;
      if (!str_eq(cand.info.base_type, cur.info.base_type) || !str_eq(cand.decls[0].stars, cur_stars)) continue;

      uint32_t cand_inits = count_inits(cand.decls);
      uint32_t tot_vars = cand.decls.len + cur.decls.len;
      uint32_t tot_inits = cand_inits + cur_inits;
      bool both_pure_const = is_simple_const_init_decl(cand.rec, cand.info) &&
                             is_simple_const_init_decl(cur.rec, cur.info);
      bool simple_scalar_const =
          both_pure_const && cur_stars.n == 0 &&
          is_simple_scalar_base_type(cur.info.base_type);
      uint32_t init_cap = (both_pure_const && !simple_scalar_const)
          ? max_init_per_line : max_vars_per_line;
      if (tot_vars > max_vars_per_line || tot_inits > init_cap) continue;

      AVec<Declarator> cand_decls;
      for (uint32_t k = 0; k < cand.decls.len; ++k) cand_decls.push(a, cand.decls[k]);
      for (uint32_t k = 0; k < cur.decls.len; ++k) cand_decls.push(a, cur.decls[k]);
      if (format_decl(a, cand.info.base_type, cand_decls).n > DECL_MAX_LINE_LEN) continue;

      bool blocked = false;
      for (uint32_t k = static_cast<uint32_t>(t) + 1; k < i && !blocked; ++k) {
        if (items[k].removed) continue;
        Str mid_code = (items[k].modified && items[k].has_info)
            ? format_decl(a, items[k].info.base_type, items[k].decls)
            : items[k].rec.code;
        for (uint32_t di = 0; di < cur.decls.len; ++di) {
          if (code_contains_ident(mid_code, cur.decls[di].name)) {
            blocked = true;
            break;
          }
        }
      }
      if (blocked) break;

      cand.decls = cand_decls;
      for (uint32_t ci = 0; ci < cur.cmts.len; ++ci) cand.cmts.push(a, cur.cmts[ci]);
      cand.modified = true;
      cur.removed = true;
      break;
    }
  }

  // Phase 1B: downward fold
  for (uint32_t i = 1; i < items.len; ++i) {
    MergeItem& cur = items[i];
    if (cur.removed || !cur.has_info || cur.decls.len == 0 || !is_simple_mergeable_decl(cur.rec, cur.info)) continue;
    uint32_t cur_inits = count_inits(cur.decls);
    if (cur_inits == 0) continue;
    Str cur_stars = cur.decls[0].stars;

    for (int32_t t = static_cast<int32_t>(i) - 1; t >= 0; --t) {
      MergeItem& cand = items[t];
      if (cand.removed || !cand.has_info || cand.decls.len == 0 || !is_simple_mergeable_decl(cand.rec, cand.info)) continue;
      if (!str_eq(cand.info.base_type, cur.info.base_type) || !str_eq(cand.decls[0].stars, cur_stars)) continue;

      uint32_t cand_inits = count_inits(cand.decls);
      if (cand_inits > 0) {
        bool all_lit = true;
        bool cand_simple_scalar =
            (cur_stars.n == 0) && is_simple_scalar_base_type(cand.info.base_type);
        for (uint32_t k = 0; k < cand.decls.len; ++k) {
          if (cand.decls[k].has_init &&
              !is_pure_literal_init(cand.decls[k].init) &&
              !(cand_simple_scalar && is_simple_scalar_const_init(cand.decls[k].init))) {
            all_lit = false;
            break;
          }
        }
        if (!all_lit) continue;
      }

      uint32_t tot_vars = cand.decls.len + cur.decls.len;
      uint32_t tot_inits = cand_inits + cur_inits;
      if (tot_vars > max_vars_per_line || tot_inits > max_init_per_line) continue;

      AVec<Declarator> cand_decls;
      for (uint32_t k = 0; k < cand.decls.len; ++k) cand_decls.push(a, cand.decls[k]);
      for (uint32_t k = 0; k < cur.decls.len; ++k) cand_decls.push(a, cur.decls[k]);
      if (format_decl(a, cur.info.base_type, cand_decls).n > DECL_MAX_LINE_LEN) continue;

      bool blocked = false;
      for (uint32_t k = static_cast<uint32_t>(t) + 1; k <= i && !blocked; ++k) {
        if (items[k].removed) continue;
        Str mid_code = (items[k].modified && items[k].has_info)
            ? format_decl(a, items[k].info.base_type, items[k].decls)
            : items[k].rec.code;
        for (uint32_t di = 0; di < cand.decls.len; ++di) {
          if (code_contains_ident(mid_code, cand.decls[di].name)) {
            blocked = true;
            break;
          }
        }
      }
      if (blocked) continue;

      cur.decls = cand_decls;
      AVec<Str> new_cmts;
      for (uint32_t ci = 0; ci < cand.cmts.len; ++ci) new_cmts.push(a, cand.cmts[ci]);
      for (uint32_t ci = 0; ci < cur.cmts.len; ++ci) new_cmts.push(a, cur.cmts[ci]);
      cur.cmts = new_cmts;
      cur.modified = true;
      cand.removed = true;
      cur_inits += cand_inits;
      if (cur.decls.len >= max_vars_per_line || cur_inits >= max_init_per_line) break;
    }
  }

  AVec<Rec> after_fold;
  for (uint32_t i = 0; i < items.len; ++i) {
    const MergeItem& it = items[i];
    if (it.removed) continue;
    if (!it.modified) {
      after_fold.push(a, it.rec);
    } else {
      Rec nr = it.rec;
      nr.code = format_decl(a, it.info.base_type, it.decls);
      nr.code_modified = true;
      nr.cmt = merge_auto_comments(a, it.cmts);
      nr.cmt_modified = true;
      if (nr.kind == HEX_LAYOUT_KIND_NONE) {
        nr.kind = HEX_LAYOUT_KIND_DECL;
        nr.set_kind_decl = true;
      }
      after_fold.push(a, nr);
    }
  }

  if (after_fold.len < 2) {
    for (uint32_t i = 0; i < after_fold.len; ++i) out.push(a, after_fold[i]);
    return;
  }

  // Phase 2: strict adjacent merge
  uint32_t idx = 0;
  while (idx < after_fold.len) {
    const Rec& r = after_fold[idx];
    DeclInfo info;
    if (!parse_local_decl(ctx, r, info) || !is_simple_mergeable_decl(r, info)) {
      out.push(a, r);
      ++idx;
      continue;
    }
    Str stars = info.declarators[0].stars;
    AVec<Declarator> run_decls;
    StrSet run_names;
    for (uint32_t di = 0; di < info.declarators.len; ++di) {
      run_decls.push(a, info.declarators[di]);
      run_names.add(a, info.declarators[di].name);
    }
    uint32_t run_inits = count_inits(run_decls);
    AVec<Str> run_cmts;
    run_cmts.push(a, str_trim(r.cmt));
    Str cur_code = format_decl(a, info.base_type, run_decls);

    uint32_t j = idx + 1;
    while (j < after_fold.len && run_decls.len < max_vars_per_line) {
      const Rec& nr = after_fold[j];
      DeclInfo ninfo;
      if (!parse_local_decl(ctx, nr, ninfo) || !is_simple_mergeable_decl(nr, ninfo)) break;
      if (!str_eq(ninfo.base_type, info.base_type) || !str_eq(ninfo.declarators[0].stars, stars)) break;
      uint32_t n_inits = count_inits(ninfo.declarators);
      if (run_inits == 0 && n_inits == 0) break;
      if (run_decls.len + ninfo.declarators.len > max_vars_per_line) break;

      bool all_const_run = true;
      for (uint32_t k = 0; k < run_decls.len && all_const_run; ++k) {
        if (!run_decls[k].has_init || !is_pure_literal_init(run_decls[k].init)) all_const_run = false;
      }
      for (uint32_t k = 0; k < ninfo.declarators.len && all_const_run; ++k) {
        if (!ninfo.declarators[k].has_init || !is_pure_literal_init(ninfo.declarators[k].init)) all_const_run = false;
      }
      uint32_t init_cap = all_const_run ? max_init_per_line : max_vars_per_line;
      if (run_inits + n_inits > init_cap) break;

      bool dep = false;
      for (uint32_t k = 0; k < ninfo.declarators.len && !dep; ++k) {
        if (!ninfo.declarators[k].has_init) continue;
        for (uint32_t rn = 0; rn < run_names.items.len; ++rn) {
          if (code_contains_ident(ninfo.declarators[k].init, run_names.items[rn])) {
            dep = true;
            break;
          }
        }
      }
      if (dep) break;

      AVec<Declarator> cand_decls;
      for (uint32_t k = 0; k < run_decls.len; ++k) cand_decls.push(a, run_decls[k]);
      for (uint32_t k = 0; k < ninfo.declarators.len; ++k) cand_decls.push(a, ninfo.declarators[k]);
      Str cand_code = format_decl(a, info.base_type, cand_decls);
      if (cand_code.n > DECL_MAX_LINE_LEN) break;

      run_decls = cand_decls;
      for (uint32_t k = 0; k < ninfo.declarators.len; ++k) run_names.add(a, ninfo.declarators[k].name);
      run_inits += n_inits;
      run_cmts.push(a, str_trim(nr.cmt));
      cur_code = cand_code;
      ++j;
    }

    if (j == idx + 1) {
      out.push(a, r);
    } else {
      Rec mr = r;
      mr.code = cur_code;
      mr.code_modified = true;
      mr.cmt = merge_auto_comments(a, run_cmts);
      mr.cmt_modified = true;
      if (mr.kind == HEX_LAYOUT_KIND_NONE) {
        mr.kind = HEX_LAYOUT_KIND_DECL;
        mr.set_kind_decl = true;
      }
      out.push(a, mr);
    }
    idx = j;
  }
}

// ---------------------------------------------------------------------------
// Pass 5: alignDeclComments (L1823-1841)
// ---------------------------------------------------------------------------

void align_decl_comments(LayoutCtx& ctx, AVec<Rec>& decls, bool align_comments) {
  if (!align_comments) return;
  VolatileArena& a = *ctx.arena;
  AVec<uint32_t> commented;
  uint32_t max_code_len = 0;
  for (uint32_t i = 0; i < decls.len; ++i) {
    const Rec& r = decls[i];
    if (!r.blank && str_trim(r.code).n > 0 && str_trim(r.cmt).n > 0) {
      commented.push(a, i);
      uint32_t ulen = unmasked_utf16_len(ctx, r);
      if (ulen > max_code_len) max_code_len = ulen;
    }
  }
  if (commented.len < 2) return;
  uint32_t target_col = sat_add_u32(max_code_len, 2u);
  for (uint32_t ci = 0; ci < commented.len; ++ci) {
    Rec& r = decls[commented[ci]];
    uint32_t ulen = unmasked_utf16_len(ctx, r);
    uint32_t gap = (target_col > ulen && (target_col - ulen) > 2u) ? (target_col - ulen) : 2u;
    Str trimmed_cmt = str_trim(r.cmt);
    StrBuf sb;
    for (uint32_t s = 0; s + 1 < gap; ++s) sb.push_ch(a, ' ');
    sb.push_str(a, trimmed_cmt);
    r.cmt = sb.view();
    r.cmt_modified = true;
  }
}

} // namespace hex_layout
