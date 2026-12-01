#include "arm64_readable_emitter.hpp"

namespace hex {
namespace decompiler {

namespace {

inline bool is_space(char c) {
  return c == ' ' || c == '\t';
}

inline bool is_ident_start(char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_';
}

inline bool is_ident_char(char c) {
  return is_ident_start(c) || (c >= '0' && c <= '9');
}

inline bool is_hex_char(char c) {
  return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

inline bool is_digit(char c) {
  return c >= '0' && c <= '9';
}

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

inline bool slice_ends_with(const char* s, uint32_t len, const char* suffix) {
  const uint32_t slen = cstr_len(suffix);
  if (len < slen) return false;
  const uint32_t off = len - slen;
  for (uint32_t i = 0; i < slen; ++i) {
    if (s[off + i] != suffix[i]) return false;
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

inline bool slice_equals_ci(const char* s, uint32_t len, const char* lit) {
  const uint32_t llen = cstr_len(lit);
  if (len != llen) return false;
  for (uint32_t i = 0; i < llen; ++i) {
    if (to_lower(s[i]) != to_lower(lit[i])) return false;
  }
  return true;
}

inline bool slice_contains(const char* s, uint32_t len, const char* needle) {
  const uint32_t nlen = cstr_len(needle);
  if (nlen == 0u || len < nlen) return false;
  const uint32_t limit = len - nlen;
  for (uint32_t i = 0; i <= limit; ++i) {
    bool ok = true;
    for (uint32_t j = 0; j < nlen; ++j) {
      if (s[i + j] != needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

// Trim leading/trailing horizontal spaces (and trailing '\r').
inline void trim_line(const char* line, uint32_t len, uint32_t* out_start, uint32_t* out_len) {
  uint32_t a = 0;
  uint32_t b = len;
  while (b > a && (line[b - 1] == '\r' || is_space(line[b - 1]))) --b;
  while (a < b && is_space(line[a])) ++a;
  *out_start = a;
  *out_len = b - a;
}

// Returns true if a trimmed line opens a compile-only #if/#ifndef block to skip.
bool is_skippable_if_open(const char* s, uint32_t len) {
  if (slice_starts_with(s, len, "#if defined(__GNUC__)")) return true;
  if (slice_starts_with(s, len, "#ifndef __HEX_UNUSED")) return true;
  if (slice_starts_with(s, len, "#ifndef __HEX_ANY_ARGS")) return true;
  if (slice_starts_with(s, len, "#ifndef __HEX_FP_BITCAST_HELPERS")) return true;
  return false;
}

// Returns true if a trimmed line is a single-line compile-only boilerplate line.
bool is_skippable_single_line(const char* s, uint32_t len) {
  if (slice_starts_with(s, len, "#pragma GCC optimize(\"no-strict-aliasing\")")) return true;
  if (slice_starts_with(s, len, "/* hex:") && slice_ends_with(s, len, "*/")) return true;
  if (slice_starts_with(s, len, "typedef ")) {
    if (slice_contains(s, len, "__UINT") || slice_contains(s, len, "__INT")) return true;
  }
  return false;
}

// Checks whether a token is a single redundant register or stack-slot tag
// (e.g. "x0", "w19", "q0", "d1", "sp", "lr", "fp", "[sp+0x10]", "[sp-0x8]", "[sp]").
bool is_redundant_reg_token(const char* s, uint32_t len) {
  if (len == 0u) return false;
  if (slice_equals(s, len, "sp") || slice_equals(s, len, "lr") ||
      slice_equals(s, len, "fp") || slice_equals(s, len, "xzr") ||
      slice_equals(s, len, "wzr")) {
    return true;
  }
  if (len >= 2u && (s[0] == 'x' || s[0] == 'w' || s[0] == 'q' ||
                    s[0] == 'd' || s[0] == 's' || s[0] == 'v' ||
                    s[0] == 'h' || s[0] == 'b')) {
    for (uint32_t i = 1; i < len; ++i) {
      if (!is_digit(s[i])) return false;
    }
    return true;
  }
  // Stack slot tag: [sp], [sp+0x...], [sp-0x...], [sp+16], [sp-16]
  if (len >= 4u && s[0] == '[' && s[len - 1] == ']') {
    const char* inner = s + 1;
    const uint32_t ilen = len - 2;
    if (slice_equals(inner, ilen, "sp") || slice_equals(inner, ilen, "xsp")) return true;
    uint32_t off = 0;
    if (slice_starts_with(inner, ilen, "sp")) {
      off = 2;
    } else if (slice_starts_with(inner, ilen, "xsp")) {
      off = 3;
    } else {
      return false;
    }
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

// Returns true if comment body (after "//") is solely a comma-separated list of
// redundant register/stack-slot annotations (e.g. " x0", " x0, x1", " [sp+0x10]").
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

// Finds a trailing "// ..." comment outside strings/chars/block-comments on a single line.
// Returns the index of "//", or len if none.
uint32_t find_line_comment(const char* line, uint32_t len) {
  bool in_str = false;
  bool in_chr = false;
  bool in_blk = false;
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
      if (c == '\\' && i + 1u < len) {
        ++i;
      } else if (c == '"') {
        in_str = false;
      }
      continue;
    }
    if (in_chr) {
      if (c == '\\' && i + 1u < len) {
        ++i;
      } else if (c == '\'') {
        in_chr = false;
      }
      continue;
    }
    if (c == '"') {
      in_str = true;
    } else if (c == '\'') {
      in_chr = true;
    } else if (c == '/' && i + 1u < len) {
      if (line[i + 1] == '/') return i;
      if (line[i + 1] == '*') {
        in_blk = true;
        ++i;
      }
    }
  }
  return len;
}

// Returns true if identifier `ident[0..len)` is a C keyword that takes `(...)`
// without being a function call.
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

// Matches a parenthesized cast starting at line[pos] == '(' and returns the
// index immediately after the closing ')' (plus optional horizontal whitespace
// if safe), or 0 if not matched.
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

// Matches `(const void *)`, `(void *)`, `(size_t)`, `(off_t)`, or
// `(uint64)(void *)` / `(uint64_t)(void *)` at `pos`.
// Returns end index (past closing ')'), or 0 if no match.
uint32_t match_call_arg_cast(const char* line, uint32_t len, uint32_t pos) {
  // Compound: (uint64)(void *) or (uint64_t)(void *)
  uint32_t end = match_paren_cast(line, len, pos, "uint64");
  if (end == 0u) end = match_paren_cast(line, len, pos, "uint64_t");
  if (end > 0u) {
    uint32_t j = end;
    while (j < len && is_space(line[j])) ++j;
    uint32_t end2 = match_paren_cast(line, len, j, "void *");
    if (end2 == 0u) end2 = match_paren_cast(line, len, j, "void*");
    if (end2 == 0u) end2 = match_paren_cast(line, len, j, "const void *");
    if (end2 == 0u) end2 = match_paren_cast(line, len, j, "const void*");
    if (end2 > 0u) return end2;
  }
  if ((end = match_paren_cast(line, len, pos, "const void *")) > 0u) return end;
  if ((end = match_paren_cast(line, len, pos, "const void*")) > 0u) return end;
  if ((end = match_paren_cast(line, len, pos, "void *")) > 0u) return end;
  if ((end = match_paren_cast(line, len, pos, "void*")) > 0u) return end;
  if ((end = match_paren_cast(line, len, pos, "size_t")) > 0u) return end;
  if ((end = match_paren_cast(line, len, pos, "off_t")) > 0u) return end;
  return 0;
}

struct OutWriter {
  char* dst;
  uint32_t cap;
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
    if (pos + n <= cap) {
      for (uint32_t i = 0; i < n; ++i) dst[pos + i] = s[i];
      pos += n;
    } else {
      overflow = true;
    }
  }

  inline void write_cstr(const char* s) {
    write(s, cstr_len(s));
  }
};

// Rewrites `if ( v != 0 )` -> `if ( v )` and `if ( v == 0 )` -> `if ( !v )`
// when `line[open_paren]` is the `(` of an `if` / `else if` condition.
// Returns index past the closing `)` if rewritten, or 0 if not matched.
uint32_t try_rewrite_if_zero_cmp(const char* line, uint32_t len, uint32_t open_paren, OutWriter& out) {
  if (open_paren >= len || line[open_paren] != '(') return 0;
  // Find matching ')' on this line (must have depth 0, no nested parens/ops).
  uint32_t close_paren = 0;
  for (uint32_t k = open_paren + 1; k < len; ++k) {
    if (line[k] == '(') return 0;
    if (line[k] == ')') {
      close_paren = k;
      break;
    }
  }
  if (close_paren == 0u) return 0;

  const uint32_t inner_start = open_paren + 1;
  const uint32_t inner_end = close_paren;
  uint32_t a = inner_start;
  uint32_t b = inner_end;
  while (a < b && is_space(line[a])) ++a;
  while (b > a && is_space(line[b - 1])) --b;
  if (a >= b || !is_ident_start(line[a])) return 0;

  // Preserve leading/trailing inner spacing style (e.g. `if ( v )` vs `if (v)`).
  const bool has_pad = (a > inner_start && b < inner_end);

  const uint32_t id_start = a;
  while (a < b && is_ident_char(line[a])) ++a;
  const uint32_t id_len = a - id_start;
  if (id_len == 0u) return 0;

  while (a < b && is_space(line[a])) ++a;
  if (a + 2u > b) return 0;
  bool is_eq = false;
  if (line[a] == '=' && line[a + 1] == '=') {
    is_eq = true;
  } else if (line[a] == '!' && line[a + 1] == '=') {
    is_eq = false;
  } else {
    return 0;
  }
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
  out.write(line + id_start, id_len);
  if (has_pad) out.put(' ');
  out.put(')');
  return close_paren + 1;
}

// Rewrites a single non-boilerplate line into `out`.
void polish_line(const char* line, uint32_t raw_len, OutWriter& out) {
  // Trim trailing '\r'.
  uint32_t len = raw_len;
  while (len > 0u && line[len - 1] == '\r') --len;

  // Strip redundant trailing register/stack-slot comment (e.g. ` // x0`, ` // [sp+0x10]`).
  const uint32_t cmt_pos = find_line_comment(line, len);
  uint32_t code_end = cmt_pos;
  bool keep_comment = (cmt_pos < len);
  if (cmt_pos < len) {
    if (is_redundant_reg_comment(line + cmt_pos + 2, len - (cmt_pos + 2))) {
      keep_comment = false;
      while (code_end > 0u && is_space(line[code_end - 1])) --code_end;
      len = code_end;
    }
  }

  // Check if this line is a `return ...;` statement (for 0xFFFFFFFF / ~0ULL -> -1).
  uint32_t trim_s = 0;
  uint32_t trim_l = 0;
  trim_line(line, code_end, &trim_s, &trim_l);
  const bool is_return_line =
      slice_starts_with(line + trim_s, trim_l, "return ") ||
      slice_starts_with(line + trim_s, trim_l, "return(");

  // Track parenthesis stack to know when we are inside a function call's arguments.
  static constexpr uint32_t kMaxParenDepth = 64u;
  bool paren_is_call[kMaxParenDepth];
  uint32_t paren_depth = 0;
  uint32_t call_depth = 0;

  bool in_str = false;
  bool in_chr = false;
  bool in_blk = false;

  // Track last emitted identifier for call-paren and `if (...)` detection.
  uint32_t last_ident_start = 0;
  uint32_t last_ident_len = 0;
  bool prev_was_ident = false;

  uint32_t i = 0;
  while (i < code_end) {
    const char c = line[i];

    // Pass through string literals, char literals, and inline /* ... */ comments verbatim.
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
      if (c == '\\' && i + 1u < code_end) {
        out.put(line[i + 1]);
        i += 2;
      } else {
        if (c == '"') in_str = false;
        ++i;
      }
      continue;
    }
    if (in_chr) {
      out.put(c);
      if (c == '\\' && i + 1u < code_end) {
        out.put(line[i + 1]);
        i += 2;
      } else {
        if (c == '\'') in_chr = false;
        ++i;
      }
      continue;
    }

    if (c == '"') {
      in_str = true;
      prev_was_ident = false;
      out.put(c);
      ++i;
      continue;
    }
    if (c == '\'') {
      in_chr = true;
      prev_was_ident = false;
      out.put(c);
      ++i;
      continue;
    }
    if (c == '/' && i + 1u < code_end && line[i + 1] == '*') {
      in_blk = true;
      out.put('/');
      out.put('*');
      i += 2;
      continue;
    }

    // 1. Simplify `if ( v != 0 )` -> `if ( v )` and `if ( v == 0 )` -> `if ( !v )`.
    if (c == '(' && prev_was_ident && slice_equals(line + last_ident_start, last_ident_len, "if")) {
      const uint32_t next_i = try_rewrite_if_zero_cmp(line, code_end, i, out);
      if (next_i > 0u) {
        prev_was_ident = false;
        i = next_i;
        continue;
      }
    }

    // 2. Strip `(uintptr_t)` casts everywhere (also handles chained `(uintptr_t)(uintptr_t)`).
    if (c == '(') {
      const uint32_t end_uptr = match_paren_cast(line, code_end, i, "uintptr_t");
      if (end_uptr > 0u) {
        uint32_t next_i = end_uptr;
        while (next_i < code_end && is_space(line[next_i])) ++next_i;
        // Avoid gluing two adjacent identifiers together (e.g. `return(uintptr_t)x`).
        if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1]) &&
            next_i < code_end && is_ident_char(line[next_i])) {
          out.put(' ');
        }
        i = next_i;
        continue;
      }

      // 3. Collapse `(uint64)(void *)`, `(void *)`, `(const void *)`, `(size_t)`, `(off_t)`
      //    inside call arguments.
      if (call_depth > 0u) {
        const uint32_t end_cast = match_call_arg_cast(line, code_end, i);
        if (end_cast > 0u) {
          uint32_t next_i = end_cast;
          while (next_i < code_end && is_space(line[next_i])) ++next_i;
          // Guard: only drop cast when followed by an expression operand, not `,` or `)` or `;`.
          if (next_i < code_end && line[next_i] != ',' && line[next_i] != ')' && line[next_i] != ';') {
            if (out.pos > 0u && is_ident_char(out.dst[out.pos - 1]) && is_ident_char(line[next_i])) {
              out.put(' ');
            }
            i = next_i;
            continue;
          }
        }
      }

      // Normal '(' — push onto paren/call stack.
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

    // 4. Clean `~0ULL` / `~0U` in `return` -> `-1`.
    if (is_return_line && c == '~') {
      uint32_t j = i + 1;
      while (j < code_end && is_space(line[j])) ++j;
      const uint32_t lit_start = j;
      while (j < code_end && is_ident_char(line[j])) ++j;
      const uint32_t lit_len = j - lit_start;
      if (slice_equals_ci(line + lit_start, lit_len, "0ULL") ||
          slice_equals_ci(line + lit_start, lit_len, "0UL") ||
          slice_equals_ci(line + lit_start, lit_len, "0U")) {
        out.write_cstr("-1");
        prev_was_ident = false;
        i = j;
        continue;
      }
    }

    // 5. Clean integer literals: `0ULL` -> `0`, `1ULL` -> `1`, and in `return`:
    //    `0xFFFFFFFF[u/ULL]` / `0xFFFFFFFFFFFFFFFF[ULL]` -> `-1`, `0xFFFFFFFE[u/ULL]` -> `-2`.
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
        out.put('1');
        prev_was_ident = false;
        i = j;
        continue;
      }
      if (is_return_line && tok_len >= 10u && line[i] == '0' && (line[i + 1] == 'x' || line[i + 1] == 'X')) {
        if (slice_equals_ci(line + i, tok_len, "0xFFFFFFFF") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFu") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFul") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFull") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFll") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFFFFFFFFF") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFFFFFFFFFu") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFFFFFFFFFFull")) {
          out.write_cstr("-1");
          prev_was_ident = false;
          i = j;
          continue;
        }
        if (slice_equals_ci(line + i, tok_len, "0xFFFFFFFE") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFEu") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFEul") ||
            slice_equals_ci(line + i, tok_len, "0xFFFFFFFEull")) {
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

    // 6. Identifiers (track for call-paren and `if (...)` detection).
    if (is_ident_start(c)) {
      const uint32_t id_start = i;
      while (i < code_end && is_ident_char(line[i])) ++i;
      const uint32_t id_len = i - id_start;
      out.write(line + id_start, id_len);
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

  // Copy non-redundant trailing comment verbatim.
  if (keep_comment && cmt_pos < len) {
    out.write(line + cmt_pos, len - cmt_pos);
  }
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

  OutWriter out{dst, dst_cap, 0u, false};
  uint32_t skip_if_depth = 0u;
  bool emitted_any_line = false;

  uint32_t cursor = 0u;
  while (cursor < src_len) {
    uint32_t nl = cursor;
    while (nl < src_len && src[nl] != '\n') ++nl;
    const bool has_nl = (nl < src_len && src[nl] == '\n');
    const uint32_t line_len = nl - cursor;
    const char* line = src + cursor;
    cursor = has_nl ? (nl + 1u) : src_len;

    uint32_t trim_s = 0u;
    uint32_t trim_l = 0u;
    trim_line(line, line_len, &trim_s, &trim_l);
    const char* trimmed = line + trim_s;

    // 1. Handle active skipped #if / #ifndef boilerplate blocks.
    if (skip_if_depth > 0u) {
      if (slice_starts_with(trimmed, trim_l, "#if")) {
        ++skip_if_depth;
      } else if (slice_starts_with(trimmed, trim_l, "#endif")) {
        --skip_if_depth;
      }
      continue;
    }

    // 2. Check if this line opens a boilerplate #if / #ifndef block.
    if (is_skippable_if_open(trimmed, trim_l)) {
      skip_if_depth = 1u;
      continue;
    }

    // 3. Check single-line boilerplate (typedef __UINT*/__INT*, /* hex: ... */, pragma).
    if (is_skippable_single_line(trimmed, trim_l)) {
      continue;
    }

    // Drop leading blank lines left behind after stripping the preamble.
    if (!emitted_any_line && trim_l == 0u) {
      continue;
    }

    polish_line(line, line_len, out);
    if (has_nl) out.put('\n');
    if (out.overflow) {
      *out_len = 0u;
      if (dst_cap > 0u) dst[0] = '\0';
      return HEX_ERR_OOM;
    }
    emitted_any_line = true;
  }

  *out_len = out.pos;
  if (out.pos < dst_cap) dst[out.pos] = '\0';
  return HEX_OK;
}

}  // namespace decompiler
}  // namespace hex
