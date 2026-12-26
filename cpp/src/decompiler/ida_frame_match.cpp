#include "ida_frame_common.hpp"

namespace hex_frame {

// ---------------------------------------------------------------------------
// 1. Numeric, type, and identifier primitives
// ---------------------------------------------------------------------------

static bool parse_lit_token(Str s, uint32_t pos, uint32_t* out_end, int64_t* out_val) {
  if (pos >= s.n) return false;
  uint32_t p = pos;
  uint64_t v = 0u;
  if (p + 2u < s.n && s.p[p] == '0' && (s.p[p + 1u] == 'x' || s.p[p + 1u] == 'X') && is_hex(s.p[p + 2u])) {
    p += 2u;
    while (p < s.n && is_hex(s.p[p])) {
      char c = s.p[p++];
      uint32_t d = 0u;
      if (c >= '0' && c <= '9') d = static_cast<uint32_t>(c - '0');
      else if (c >= 'a' && c <= 'f') d = static_cast<uint32_t>(c - 'a' + 10);
      else d = static_cast<uint32_t>(c - 'A' + 10);
      if (v > (0xFFFFFFFFFFFFFFFFULL >> 4)) return false;
      v = (v << 4) | d;
    }
  } else if (is_digit(s.p[p])) {
    while (p < s.n && is_digit(s.p[p])) {
      uint32_t d = static_cast<uint32_t>(s.p[p++] - '0');
      if (v > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) return false;
      v = v * 10ULL + d;
    }
  } else {
    return false;
  }
  // Optional [uU]?[lL]{0,2}
  if (p < s.n && (s.p[p] == 'u' || s.p[p] == 'U')) ++p;
  if (p < s.n && (s.p[p] == 'l' || s.p[p] == 'L')) ++p;
  if (p < s.n && (s.p[p] == 'l' || s.p[p] == 'L')) ++p;
  if (p < s.n && is_ident_char(s.p[p])) return false;

  int64_t sv = 0;
  if (v >= 0xFFFFFFFFFFFF0000ULL) {
    // Wraparound negative 64-bit value in [-65536, -1]
    sv = -static_cast<int64_t>(0ULL - v);
  } else if (v <= 0x7FFFFFFFFFFFFFFFULL) {
    sv = static_cast<int64_t>(v);
  } else {
    return false;
  }
  if (out_end) *out_end = p;
  if (out_val) *out_val = sv;
  return true;
}

bool parse_frame_num(Str s, int64_t* out_val) {
  s = s.trim();
  if (s.empty()) return false;
  uint32_t end = 0u;
  int64_t v = 0;
  if (!parse_lit_token(s, 0u, &end, &v) || end != s.n) return false;
  *out_val = v;
  return true;
}

Str format_hex_off(VolatileArena& a, int64_t n) {
  char buf[32];
  uint32_t len = 0u;
  uint64_t u = 0u;
  if (n < 0) {
    buf[len++] = 'm';
    u = static_cast<uint64_t>(-(n + 1)) + 1ULL;
  } else {
    u = static_cast<uint64_t>(n);
  }
  char tmp[24];
  uint32_t tn = 0u;
  if (u == 0u) {
    tmp[tn++] = '0';
  } else {
    while (u > 0u) {
      uint32_t d = static_cast<uint32_t>(u & 15u);
      tmp[tn++] = static_cast<char>(d < 10u ? ('0' + d) : ('A' + d - 10u));
      u >>= 4;
    }
  }
  for (uint32_t i = 0u; i < tn; ++i) buf[len++] = tmp[tn - 1u - i];
  return a.dup_str({buf, len});
}

Str format_i64_dec(VolatileArena& a, int64_t n) {
  char buf[32];
  uint32_t len = 0u;
  uint64_t u = 0u;
  if (n < 0) {
    buf[len++] = '-';
    u = static_cast<uint64_t>(-(n + 1)) + 1ULL;
  } else {
    u = static_cast<uint64_t>(n);
  }
  char tmp[24];
  uint32_t tn = 0u;
  if (u == 0u) {
    tmp[tn++] = '0';
  } else {
    while (u > 0u) {
      tmp[tn++] = static_cast<char>('0' + (u % 10u));
      u /= 10u;
    }
  }
  for (uint32_t i = 0u; i < tn; ++i) buf[len++] = tmp[tn - 1u - i];
  return a.dup_str({buf, len});
}

Str format_deref(VolatileArena& a, Str type, Str base, int64_t off) {
  StrBuf sb;
  sb.push_c(a, "*(");
  sb.push_str(a, type);
  sb.push_c(a, " *)");
  if (off == 0) {
    sb.push_c(a, "(uintptr_t)");
    sb.push_str(a, base);
  } else {
    sb.push_c(a, "((uintptr_t)(");
    sb.push_str(a, base);
    if (off > 0) {
      sb.push_c(a, ") + ");
      sb.push_str(a, format_i64_dec(a, off));
    } else {
      sb.push_c(a, ") - ");
      uint64_t mag = static_cast<uint64_t>(-(off + 1)) + 1ULL;
      sb.push_u64(a, mag);
    }
    sb.push_ch(a, ')');
  }
  return sb.view();
}

static bool parse_offset_chain_at(Str s, uint32_t pos, uint32_t* out_end, int64_t* out_sum) {
  uint32_t p = pos;
  int64_t tot = 0;
  bool any = false;
  while (p < s.n) {
    uint32_t save = p;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || (s.p[p] != '+' && s.p[p] != '-')) { p = save; break; }
    char op = s.p[p++];
    while (p < s.n && is_ws(s.p[p])) ++p;
    uint32_t lend = 0u;
    int64_t v = 0;
    if (!parse_lit_token(s, p, &lend, &v)) { p = save; break; }
    int64_t add = 0;
    if (op == '+') {
      add = v;
    } else {
      if (v == (-0x7FFFFFFFFFFFFFFFLL - 1LL)) return false;
      add = -v;
    }
    if ((add > 0 && tot > 0x7FFFFFFFFFFFFFFFLL - add) ||
        (add < 0 && tot < (-0x7FFFFFFFFFFFFFFFLL - 1LL) - add)) {
      return false;
    }
    tot += add;
    p = lend;
    any = true;
  }
  if (out_end) *out_end = p;
  if (out_sum) *out_sum = tot;
  return any;
}

bool sum_offset_chain(Str chain, int64_t* out_sum) {
  *out_sum = 0;
  if (chain.empty()) return true;
  uint32_t end = 0u;
  int64_t tot = 0;
  parse_offset_chain_at(chain, 0u, &end, &tot);
  *out_sum = tot;
  return true;
}

uint32_t type_width_of(Str t) {
  if (t.eq_c("uint64") || t.eq_c("uint64_t") || t.eq_c("int64_t") || t.eq_c("int64") || t.eq_c("double")) return 8u;
  if (t.eq_c("uint32_t") || t.eq_c("int32_t") || t.eq_c("uint32") || t.eq_c("int32") || t.eq_c("float")) return 4u;
  if (t.eq_c("uint16_t") || t.eq_c("int16_t")) return 2u;
  if (t.eq_c("uint8_t") || t.eq_c("int8_t")) return 1u;
  if (t.eq_c("uint128")) return 16u;
  return 0u;
}

bool is_float_type(Str t) {
  return t.eq_c("double") || t.eq_c("float");
}

bool is_callee_saved_reg(Str name) {
  if (name.eq_c("fp") || name.eq_c("lr")) return true;
  if (name.n == 3u && name.p[0] == 'x') {
    if (name.p[1] == '1' && name.p[2] == '9') return true;
    if (name.p[1] == '2' && name.p[2] >= '0' && name.p[2] <= '9') return true;
    if (name.p[1] == '3' && name.p[2] == '0') return true;
  }
  if (name.n >= 2u && name.p[0] == 'd') {
    if (name.n == 2u && (name.p[1] == '8' || name.p[1] == '9')) return true;
    if (name.n == 3u && name.p[1] == '1' && name.p[2] >= '0' && name.p[2] <= '5') return true;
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

bool has_ident_word(Str code, Str ident) {
  if (ident.empty() || code.n < ident.n) return false;
  uint32_t limit = code.n - ident.n;
  for (uint32_t i = 0u; i <= limit; ++i) {
    if (code.p[i] == ident.p[0] && bytes_eq(code.p + i, ident.p, ident.n)) {
      bool left_ok = (i == 0u) || !is_ident_char(code.p[i - 1u]);
      bool right_ok = (i + ident.n == code.n) || !is_ident_char(code.p[i + ident.n]);
      if (left_ok && right_ok) return true;
    }
  }
  return false;
}

static bool starts_with_kw(Str code, const char* kw, uint32_t kwn) {
  return code.n >= kwn && bytes_eq(code.p, kw, kwn) &&
         (code.n == kwn || !is_ident_char(code.p[kwn]));
}

static bool is_label_only(Str code) {
  if (code.n < 2u || code.p[code.n - 1u] != ':' || !is_ident_start(code.p[0])) return false;
  for (uint32_t i = 1u; i + 1u < code.n; ++i) {
    if (!is_ident_char(code.p[i])) return false;
  }
  return true;
}

bool is_ctrl_or_label(Str code) {
  if (code.empty()) return false;
  if (code.find_char('{') >= 0 || code.find_char('}') >= 0) return true;
  if (is_label_only(code)) return true;
  return starts_with_kw(code, "if", 2u) || starts_with_kw(code, "else", 4u) ||
         starts_with_kw(code, "while", 5u) || starts_with_kw(code, "for", 3u) ||
         starts_with_kw(code, "do", 2u) || starts_with_kw(code, "switch", 6u) ||
         starts_with_kw(code, "case", 4u) || starts_with_kw(code, "default", 7u) ||
         starts_with_kw(code, "goto", 4u);
}

bool is_unstructured(Str code) {
  if (code.empty()) return false;
  if (is_label_only(code)) return true;
  return starts_with_kw(code, "goto", 4u) || starts_with_kw(code, "switch", 6u) ||
         starts_with_kw(code, "case", 4u) || starts_with_kw(code, "default", 7u);
}

bool is_def_re(Str code, Str var) {
  if (var.empty() || code.n <= var.n || !bytes_eq(code.p, var.p, var.n)) return false;
  uint32_t p = var.n;
  if (p < code.n && is_ident_char(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p < code.n && code.p[p] == '=' && (p + 1u >= code.n || code.p[p + 1u] != '=');
}

bool match_def_assign(Str code, Str var, Str* out_rhs) {
  if (var.empty() || code.n <= var.n || !bytes_eq(code.p, var.p, var.n)) return false;
  uint32_t p = var.n;
  if (p < code.n && is_ident_char(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=' || (p + 1u < code.n && code.p[p + 1u] == '=')) return false;
  if (out_rhs) *out_rhs = code.slice(p + 1u, code.n);
  return true;
}

bool match_def_val(Str code, Str var, Str* out_val) {
  if (code.empty() || code.p[code.n - 1u] != ';') return false;
  Str rhs;
  if (!match_def_assign(code.slice(0u, code.n - 1u), var, &rhs)) return false;
  if (out_val) *out_val = rhs.trim();
  return true;
}

bool has_mut_re(Str code, Str var) {
  if (var.empty() || code.n < var.n) return false;
  uint32_t limit = code.n - var.n;
  for (uint32_t i = 0u; i <= limit; ++i) {
    if (code.p[i] == var.p[0] && bytes_eq(code.p + i, var.p, var.n)) {
      bool left_ok = (i == 0u) || !is_ident_char(code.p[i - 1u]);
      uint32_t p = i + var.n;
      bool right_ok = (p == code.n) || !is_ident_char(code.p[p]);
      if (!left_ok || !right_ok) continue;
      // Check prefix mutation (++var, --var) and address-of (&var, &(var))
      {
        uint32_t l = i;
        while (l > 0u && (is_ws(code.p[l - 1u]) || code.p[l - 1u] == '(')) --l;
        if (l >= 2u && ((code.p[l - 2u] == '+' && code.p[l - 1u] == '+') ||
                        (code.p[l - 2u] == '-' && code.p[l - 1u] == '-'))) {
          return true;
        }
        if (l >= 1u && code.p[l - 1u] == '&' && !(l >= 2u && code.p[l - 2u] == '&')) {
          uint32_t b = l - 1u;
          while (b > 0u && is_ws(code.p[b - 1u])) --b;
          if (b == 0u || (!is_ident_char(code.p[b - 1u]) && code.p[b - 1u] != ')' && code.p[b - 1u] != ']')) {
            return true;
          }
          // Recognize C-style cast before unary address-of, e.g. `foo((void *)&reg)` or `(uint64_t)&reg`.
          if (code.p[b - 1u] == ')') {
            uint32_t depth = 1u;
            uint32_t open_p = b - 1u;
            while (open_p > 0u && depth > 0u) {
              --open_p;
              if (code.p[open_p] == ')') ++depth;
              else if (code.p[open_p] == '(') --depth;
            }
            if (depth == 0u) {
              uint32_t pre = open_p;
              while (pre > 0u && is_ws(code.p[pre - 1u])) --pre;
              bool pre_ok = (pre == 0u);
              if (!pre_ok) {
                char pc = code.p[pre - 1u];
                if (!is_ident_char(pc) && pc != ')' && pc != ']') {
                  pre_ok = true;
                } else if (is_ident_char(pc)) {
                  uint32_t ws = pre;
                  while (ws > 0u && is_ident_char(code.p[ws - 1u])) --ws;
                  Str kw{code.p + ws, pre - ws};
                  if (kw.eq_c("return") || kw.eq_c("case") || kw.eq_c("else")) pre_ok = true;
                }
              }
              if (pre_ok) {
                Str inner = code.slice(open_p + 1u, b - 1u).trim();
                bool looks_cast = !inner.empty();
                for (uint32_t k = 0u; k < inner.n && looks_cast; ++k) {
                  char ic = inner.p[k];
                  // A number token, even after '*' as in (rows * 4), cannot
                  // name a type. Digits within names such as int32_t are fine.
                  if ((is_digit(ic) && (k == 0u || !is_ident_char(inner.p[k - 1u]))) ||
                      !(is_ident_char(ic) || is_ws(ic) || ic == '*' || ic == ':')) {
                    looks_cast = false;
                  }
                }
                if (looks_cast) return true;
              }
            }
          }
        }
      }
      while (p < code.n && is_ws(code.p[p])) ++p;
      if (p >= code.n) continue;
      if (code.p[p] == '=' && (p + 1u >= code.n || code.p[p + 1u] != '=')) return true;
      if (p + 1u < code.n) {
        char c0 = code.p[p], c1 = code.p[p + 1u];
        if ((c0 == '+' && c1 == '+') || (c0 == '-' && c1 == '-')) return true;
        if ((c0 == '-' || c0 == '+' || c0 == '*' || c0 == '/' || c0 == '%' ||
             c0 == '&' || c0 == '|' || c0 == '^') &&
            c1 == '=' && (p + 2u >= code.n || code.p[p + 2u] != '=')) {
          return true;
        }
        if (p + 2u < code.n &&
            ((c0 == '<' && c1 == '<') || (c0 == '>' && c1 == '>')) &&
            code.p[p + 2u] == '=') {
          return true;
        }
      }
    }
  }
  return false;
}

bool has_below_expr(Str code, Str var) {
  if (var.empty() || code.n < var.n) return false;
  // Pattern 1: (uintptr_t)(var) -
  // Pattern 2: \bvar - [A-Za-z0-9_(]
  // Pattern 3: \bvar -=
  uint32_t limit = code.n - var.n;
  for (uint32_t i = 0u; i <= limit; ++i) {
    if (code.p[i] != var.p[0] || !bytes_eq(code.p + i, var.p, var.n)) continue;
    bool left_ok = (i == 0u) || !is_ident_char(code.p[i - 1u]);
    uint32_t p = i + var.n;
    bool right_ok = (p == code.n) || !is_ident_char(code.p[p]);
    if (!left_ok || !right_ok) continue;
    // Check Pattern 2 & 3 after var
    uint32_t q = p;
    while (q < code.n && is_ws(code.p[q])) ++q;
    if (q < code.n && code.p[q] == '-') {
      if (q + 1u < code.n && code.p[q + 1u] == '=') return true;
      uint32_t r = q + 1u;
      while (r < code.n && is_ws(code.p[r])) ++r;
      if (r < code.n && (is_ident_char(code.p[r]) || code.p[r] == '(')) return true;
    }
    // Check Pattern 1: (uintptr_t)\s*\(\s*var\s*\)\s*-
    while (q < code.n && is_ws(code.p[q])) ++q;
    if (q < code.n && code.p[q] == ')') {
      uint32_t r = q + 1u;
      while (r < code.n && is_ws(code.p[r])) ++r;
      if (r < code.n && code.p[r] == '-') {
        int32_t lp = static_cast<int32_t>(i) - 1;
        while (lp >= 0 && is_ws(code.p[lp])) --lp;
        if (lp >= 0 && code.p[lp] == '(') {
          int32_t bp = lp - 1;
          while (bp >= 0 && is_ws(code.p[bp])) --bp;
          if (bp >= 10 && code.p[bp] == ')') {
            int32_t op = bp - 1;
            while (op >= 0 && is_ws(code.p[op])) --op;
            if (op >= 8 && bytes_eq(code.p + op - 8, "uintptr_t", 9u)) {
              int32_t up = op - 9;
              while (up >= 0 && is_ws(code.p[up])) --up;
              if (up >= 0 && code.p[up] == '(') return true;
            }
          }
        }
      }
    }
  }
  return false;
}

bool match_assign_stmt(Str code, Str* out_dst, Str* out_rhs) {
  if (code.n < 3u || code.p[code.n - 1u] != ';') return false;
  if (!is_ident_start(code.p[0])) return false;
  uint32_t p = 1u;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  Str dst = code.slice(0u, p);
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=' || (p + 1u < code.n && code.p[p + 1u] == '=')) return false;
  if (out_dst) *out_dst = dst;
  if (out_rhs) *out_rhs = code.slice(p + 1u, code.n - 1u);
  return true;
}

bool match_simple_copy(Str rhs, Str* out_ident) {
  Str s = rhs.trim();
  uint32_t p = 0u;
  while (p < s.n && s.p[p] == '(') {
    int32_t cp = s.find_char(')', p + 1u);
    if (cp < 0) break;
    // Check no '(' inside cast
    bool ok = true;
    for (uint32_t k = p + 1u; k < static_cast<uint32_t>(cp); ++k) {
      if (s.p[k] == '(') { ok = false; break; }
    }
    if (!ok) break;
    p = static_cast<uint32_t>(cp) + 1u;
    while (p < s.n && is_ws(s.p[p])) ++p;
  }
  Str rest = s.slice(p, s.n);
  if (!is_plain_ident(rest)) return false;
  if (out_ident) *out_ident = rest;
  return true;
}

bool match_add_expr(Str rhs, Str* out_lhs, Str* out_rest) {
  Str s = rhs.trim();
  if (s.empty() || !is_ident_start(s.p[0])) return false;
  uint32_t p = 1u;
  while (p < s.n && is_ident_char(s.p[p])) ++p;
  Str lhs = s.slice(0u, p);
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != '+' || (p + 1u < s.n && s.p[p + 1u] == '+')) return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n) return false;
  if (out_lhs) *out_lhs = lhs;
  if (out_rest) *out_rest = s.slice(p, s.n);
  return true;
}

bool match_call_stmt(Str code, Str* out_dst, Str* out_fn, Str* out_raw_args) {
  // ^(?:([A-Za-z_]\w*)\s*=\s*)?([A-Za-z_]\w*)\s*\((.*)\)\s*;$
  Str s = code.trim();
  if (s.n < 4u || s.p[s.n - 1u] != ';') return false;
  uint32_t end = s.n - 1u;
  while (end > 0u && is_ws(s.p[end - 1u])) --end;
  if (end == 0u || s.p[end - 1u] != ')') return false;

  uint32_t p = 0u;
  Str dst = {nullptr, 0u};
  if (!is_ident_start(s.p[p])) return false;
  uint32_t id1_s = p;
  while (p < end && is_ident_char(s.p[p])) ++p;
  Str id1 = s.slice(id1_s, p);
  while (p < end && is_ws(s.p[p])) ++p;

  Str fn = {nullptr, 0u};
  if (p < end && s.p[p] == '=' && (p + 1u >= end || s.p[p + 1u] != '=')) {
    dst = id1;
    ++p;
    while (p < end && is_ws(s.p[p])) ++p;
    // Skip optional leading casts: (?:\([^;()]*\)\s*)*
    while (p < end && s.p[p] == '(') {
      uint32_t q = p + 1u;
      while (q < end && s.p[q] != ';' && s.p[q] != '(' && s.p[q] != ')') ++q;
      if (q < end && s.p[q] == ')') {
        p = q + 1u;
        while (p < end && is_ws(s.p[p])) ++p;
      } else {
        break;
      }
    }
    if (p >= end || !is_ident_start(s.p[p])) return false;
    uint32_t id2_s = p;
    while (p < end && is_ident_char(s.p[p])) ++p;
    fn = s.slice(id2_s, p);
    while (p < end && is_ws(s.p[p])) ++p;
  } else {
    fn = id1;
  }
  if (p >= end || s.p[p] != '(') return false;
  if (out_dst) *out_dst = dst;
  if (out_fn) *out_fn = fn;
  if (out_raw_args) *out_raw_args = s.slice(p + 1u, end - 1u);
  return true;
}

bool has_call_expr(Str s) {
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (!is_ident_start(s.p[i])) continue;
    uint32_t p = i + 1u;
    while (p < s.n && is_ident_char(s.p[p])) ++p;
    uint32_t q = p;
    while (q < s.n && is_ws(s.p[q])) ++q;
    if (q < s.n && s.p[q] == '(') return true;
    i = p - 1u;
  }
  return false;
}

bool split_call_args(VolatileArena& a, Str raw, AVec<Str>* out_args) {
  out_args->len = 0u;
  int32_t depth = 0;
  char quote = '\0';
  uint32_t start = 0u;
  for (uint32_t i = 0u; i < raw.n; ++i) {
    char ch = raw.p[i];
    if (quote) {
      if (ch == '\\') { ++i; continue; }
      if (ch == quote) quote = '\0';
      continue;
    }
    if (ch == '"' || ch == '\'') { quote = ch; continue; }
    if (ch == '(' || ch == '[' || ch == '{') ++depth;
    else if (ch == ')' || ch == ']' || ch == '}') {
      --depth;
      if (depth < 0) return false;
    } else if (ch == ',' && depth == 0) {
      if (!out_args->push(a, raw.slice(start, i).trim())) return false;
      start = i + 1u;
    }
  }
  if (depth != 0 || quote != '\0') return false;
  Str tail = raw.slice(start, raw.n).trim();
  if (!tail.empty() || out_args->len > 0u) {
    if (!out_args->push(a, tail)) return false;
  }
  return true;
}

static bool match_leading_cast(Str s, uint32_t* out_after) {
  // ^\(\s*(?:const\s+|volatile\s+|unsigned\s+|signed\s+|struct\s+|enum\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+[A-Za-z_][A-Za-z0-9_]*)*\s*\*?\s*\)\s*
  if (s.n < 3u || s.p[0] != '(') return false;
  int32_t cp = s.find_char(')', 1u);
  if (cp <= 1) return false;
  Str inside = s.slice(1u, static_cast<uint32_t>(cp)).trim();
  if (inside.empty()) return false;
  // Strip 0 or more trailing '*'
  while (!inside.empty() && inside.p[inside.n - 1u] == '*') {
    inside = inside.slice(0u, inside.n - 1u).trim();
  }
  if (inside.empty()) return false;
  // Consume 0+ qualifiers (const|unsigned|signed|struct) followed by 1 or 2 identifiers
  uint32_t p = 0u;
  uint32_t base_words = 0u;
  while (p < inside.n) {
    if (!is_ident_start(inside.p[p])) return false;
    uint32_t ws = p;
    while (p < inside.n && is_ident_char(inside.p[p])) ++p;
    Str tok = inside.slice(ws, p);
    bool has_more = false;
    if (p < inside.n) {
      if (!is_ws(inside.p[p])) return false;
      while (p < inside.n && is_ws(inside.p[p])) ++p;
      has_more = (p < inside.n);
    }
    bool is_qual = tok.eq_c("const") || tok.eq_c("unsigned") || tok.eq_c("signed") || tok.eq_c("struct");
    if (base_words == 0u && is_qual && has_more) {
      continue;
    }
    ++base_words;
    if (base_words > 2u) return false;
  }
  if (base_words == 0u) return false;
  uint32_t after = static_cast<uint32_t>(cp) + 1u;
  while (after < s.n && is_ws(s.p[after])) ++after;
  *out_after = after;
  return true;
}

Str strip_casts_and_parens(Str expr) {
  Str s = expr.trim();
  for (uint32_t iter = 0u; iter < 8u; ++iter) {
    bool changed = false;
    if (s.n >= 2u && s.p[0] == '(' && s.p[s.n - 1u] == ')') {
      int32_t d = 0;
      bool wraps = true;
      for (uint32_t i = 0u; i + 1u < s.n; ++i) {
        if (s.p[i] == '(') ++d;
        else if (s.p[i] == ')') {
          --d;
          if (d == 0) { wraps = false; break; }
        }
      }
      if (wraps && d == 1) {
        s = s.slice(1u, s.n - 1u).trim();
        changed = true;
      }
    }
    uint32_t after = 0u;
    if (match_leading_cast(s, &after) && after < s.n) {
      s = s.slice(after, s.n).trim();
      changed = true;
    }
    if (!changed) break;
  }
  return s;
}

bool parse_const_size(Str expr, uint32_t* out_sz) {
  Str s = strip_casts_and_parens(expr);
  int64_t v = 0;
  if (!parse_frame_num(s, &v)) return false;
  if (v <= 0 || v > 65536) return false;
  *out_sz = static_cast<uint32_t>(v);
  return true;
}

bool resolve_const_size(Str expr, const AVec<WorkRec>& recs, uint32_t call_idx, uint16_t stop_indent, uint32_t* out_sz) {
  if (parse_const_size(expr, out_sz)) return true;
  Str reg = strip_casts_and_parens(expr);
  if (!is_plain_ident(reg)) return false;
  int32_t lo = static_cast<int32_t>(call_idx) - 24;
  if (lo < 0) lo = 0;
  for (int32_t k = static_cast<int32_t>(call_idx) - 1; k >= lo; --k) {
    const WorkRec& x = recs[static_cast<uint32_t>(k)];
    if (x.removed) continue;
    if (x.indent != stop_indent || is_ctrl_or_label(x.code)) break;
    Str val;
    if (match_def_val(x.code, reg, &val)) {
      return parse_const_size(val, out_sz);
    }
    if (has_mut_re(x.code, reg)) break;
    if (match_call_stmt(x.code, nullptr, nullptr, nullptr) && !is_callee_saved_reg(reg)) break;
  }
  return false;
}

bool has_compound_after(Str after) {
  uint32_t p = 0u;
  while (p < after.n && is_ws(after.p[p])) ++p;
  if (p + 1u >= after.n) return false;
  char c0 = after.p[p], c1 = after.p[p + 1u];
  if ((c0 == '+' && c1 == '+') || (c0 == '-' && c1 == '-')) return true;
  if ((c0 == '-' || c0 == '+' || c0 == '*' || c0 == '/' || c0 == '%' ||
       c0 == '&' || c0 == '|' || c0 == '^') && c1 == '=') {
    return true;
  }
  return false;
}

bool has_inc_before(Str before) {
  uint32_t e = before.n;
  while (e > 0u && is_ws(before.p[e - 1u])) --e;
  if (e < 2u) return false;
  return (before.p[e - 2u] == '+' && before.p[e - 1u] == '+') ||
         (before.p[e - 2u] == '-' && before.p[e - 1u] == '-');
}

bool has_store_after(Str after) {
  uint32_t p = 0u;
  while (p < after.n && is_ws(after.p[p])) ++p;
  return p < after.n && after.p[p] == '=' && (p + 1u >= after.n || after.p[p + 1u] != '=');
}

// ---------------------------------------------------------------------------
// 2. SP / FP / control / deref / addr matchers
// ---------------------------------------------------------------------------

bool match_sp_adj(Str code, char* out_sign, int64_t* out_c) {
  // ^sp\s*(?:=\s*sp\s*([+-])|([+-])=)\s*LIT;$
  if (code.n < 6u || code.p[code.n - 1u] != ';') return false;
  if (!code.starts_with_c("sp")) return false;
  uint32_t p = 2u;
  if (p < code.n && is_ident_char(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n) return false;
  char sign = 0;
  if ((code.p[p] == '+' || code.p[p] == '-') && p + 1u < code.n && code.p[p + 1u] == '=') {
    sign = code.p[p];
    p += 2u;
  } else if (code.p[p] == '=') {
    ++p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p + 2u >= code.n || code.p[p] != 's' || code.p[p + 1u] != 'p') return false;
    p += 2u;
    if (p < code.n && is_ident_char(code.p[p])) return false;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p >= code.n || (code.p[p] != '+' && code.p[p] != '-')) return false;
    sign = code.p[p++];
  } else {
    return false;
  }
  while (p < code.n && is_ws(code.p[p])) ++p;
  uint32_t end = 0u;
  int64_t v = 0;
  if (!parse_lit_token(code, p, &end, &v)) return false;
  if (end != code.n - 1u) return false;
  if (out_sign) *out_sign = sign;
  if (out_c) *out_c = v;
  return true;
}

bool is_sp_self_add_sub(Str code) {
  // ^sp\s*(?:=\s*sp\s*[+-]|[+-]=)
  if (!code.starts_with_c("sp")) return false;
  uint32_t p = 2u;
  if (p < code.n && is_ident_char(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n) return false;
  if ((code.p[p] == '+' || code.p[p] == '-') && p + 1u < code.n && code.p[p + 1u] == '=') return true;
  if (code.p[p] != '=') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 2u > code.n || code.p[p] != 's' || code.p[p + 1u] != 'p') return false;
  p += 2u;
  if (p < code.n && is_ident_char(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p < code.n && (code.p[p] == '+' || code.p[p] == '-');
}

bool has_sp_mut_outside_deref(VolatileArena& a, Str code) {
  // Mask out derefRe('sp') matches, then check SP_MUT_RE: \bsp\s*(?:[+-]=|=(?!=)|\+\+|--)
  StrBuf sb;
  uint32_t i = 0u;
  Str sp_s = {"sp", 2u};
  while (i < code.n) {
    DerefMatch dm;
    if ((code.p[i] == '*' || code.p[i] == '&') && match_deref_at(code, i, sp_s, &dm)) {
      sb.push_ch(a, ' ');
      i = dm.end;
    } else {
      sb.push_ch(a, code.p[i++]);
    }
  }
  if (a.oom) return true;
  Str masked = sb.view();
  for (uint32_t k = 0u; k + 2u <= masked.n; ++k) {
    if (masked.p[k] == 's' && masked.p[k + 1u] == 'p') {
      bool lo = (k == 0u) || !is_ident_char(masked.p[k - 1u]);
      uint32_t p = k + 2u;
      bool ro = (p == masked.n) || !is_ident_char(masked.p[p]);
      if (!lo || !ro) continue;
      while (p < masked.n && is_ws(masked.p[p])) ++p;
      if (p >= masked.n) continue;
      if (masked.p[p] == '=' && (p + 1u >= masked.n || masked.p[p + 1u] != '=')) return true;
      if (p + 1u < masked.n) {
        char c0 = masked.p[p], c1 = masked.p[p + 1u];
        if ((c0 == '+' && c1 == '+') || (c0 == '-' && c1 == '-')) return true;
        if (c1 == '=' && (c0 == '+' || c0 == '-' || c0 == '*' || c0 == '/' ||
                          c0 == '%' || c0 == '&' || c0 == '|' || c0 == '^')) return true;
      }
    }
  }
  return false;
}

bool match_fp_def(Str code, Str* out_name, int64_t* out_off) {
  // ^([A-Za-z_]\w*)\s*=\s*sp(?:\s*\+\s*LIT)?;$
  if (code.n < 6u || code.p[code.n - 1u] != ';') return false;
  if (!is_ident_start(code.p[0])) return false;
  uint32_t p = 1u;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  Str nm = code.slice(0u, p);
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 2u >= code.n || code.p[p] != 's' || code.p[p + 1u] != 'p') return false;
  p += 2u;
  if (p < code.n && is_ident_char(code.p[p])) return false;
  if (p == code.n - 1u) {
    if (out_name) *out_name = nm;
    if (out_off) *out_off = 0;
    return true;
  }
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '+') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  uint32_t end = 0u;
  int64_t v = 0;
  if (!parse_lit_token(code, p, &end, &v) || end != code.n - 1u) return false;
  if (out_name) *out_name = nm;
  if (out_off) *out_off = v;
  return true;
}

bool is_reload_re(Str code) {
  // ^[A-Za-z_]\w*\s*=\s*\*(?:T \*)\s*(?:\(\s*(?:\(uintptr_t\)\s*)?(?:\(\s*sp\s*\)|sp)\s*\+\s*LIT\s*\)|(?:\(uintptr_t\)\s*)?sp);$
  Str dst, rhs;
  if (!match_assign_stmt(code, &dst, &rhs)) return false;
  rhs = rhs.trim();
  DerefMatch dm{};
  if (!match_deref_at(rhs, 0u, {"sp", 2u}, &dm)) return false;
  if (dm.has_amp || dm.end != rhs.n || dm.off < 0) return false;
  uint32_t w = type_width_of(dm.type);
  return w >= 4u;
}

bool is_pop_re(Str code) {
  // ^sp\s*=\s*sp\s*\+\s*LIT;$
  char sign = 0;
  int64_t c = 0;
  return match_sp_adj(code, &sign, &c) && sign == '+';
}

bool is_return_prefix(Str code) {
  return starts_with_kw(code, "return", 6u);
}

bool has_return_stmt(Str code) {
  // (?:^|;\s*)return\b
  if (starts_with_kw(code, "return", 6u)) return true;
  for (uint32_t i = 0u; i < code.n; ++i) {
    if (code.p[i] == ';') {
      uint32_t p = i + 1u;
      while (p < code.n && is_ws(code.p[p])) ++p;
      if (starts_with_kw(code.slice(p, code.n), "return", 6u)) return true;
    }
  }
  return false;
}

static bool match_uintptr_t_cast(Str s, uint32_t pos, uint32_t* out_after) {
  if (pos >= s.n || s.p[pos] != '(') return false;
  uint32_t p = pos + 1u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p + 9u > s.n || !bytes_eq(s.p + p, "uintptr_t", 9u)) return false;
  p += 9u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != ')') return false;
  *out_after = p + 1u;
  return true;
}

bool match_deref_at(Str code, uint32_t pos, Str base, DerefMatch* out) {
  // (&?\s*)?\*\(\s*([A-Za-z_]\w*)\s*\*\s*\)\s*(
  //   \(\s*\(uintptr_t\)\s*\(\s*BASE\s*\)(CHAIN)\s*\)
  // | \(uintptr_t\)\s*\(\s*\(\s*BASE(CHAIN)?\s*\)(CHAIN)\s*\)
  // | \(uintptr_t\)\s*\(\s*BASE(CHAIN)?\s*\)
  // | \(uintptr_t\)\s*BASE\b(?![-+*/%&|^<>[(.])
  // )
  uint32_t p = pos;
  bool has_amp = false;
  if (p < code.n && code.p[p] == '&') {
    has_amp = true;
    ++p;
    while (p < code.n && is_ws(code.p[p])) ++p;
  }
  if (p + 2u > code.n || code.p[p] != '*' || code.p[p + 1u] != '(') return false;
  p += 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || !is_ident_start(code.p[p])) return false;
  uint32_t ts = p;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  Str ty = code.slice(ts, p);
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '*') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != ')') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n) return false;

  // Form 1: (\s*(?:(uintptr_t)\s*)?(?:(\s*BASE\s*)|BASE)(CHAIN)\s*)
  if (code.p[p] == '(') {
    uint32_t q = p + 1u;
    while (q < code.n && is_ws(code.p[q])) ++q;
    uint32_t au = 0u;
    if (match_uintptr_t_cast(code, q, &au)) {
      q = au;
      while (q < code.n && is_ws(code.p[q])) ++q;
    }
    bool wrapped_base = false;
    if (q < code.n && code.p[q] == '(') {
      wrapped_base = true;
      ++q;
      while (q < code.n && is_ws(code.p[q])) ++q;
    }
    if (q + base.n <= code.n && bytes_eq(code.p + q, base.p, base.n) &&
        (q + base.n == code.n || !is_ident_char(code.p[q + base.n]))) {
      q += base.n;
      bool base_ok = true;
      if (wrapped_base) {
        while (q < code.n && is_ws(code.p[q])) ++q;
        if (q < code.n && code.p[q] == ')') ++q;
        else base_ok = false;
      }
      if (base_ok) {
        uint32_t cend = q;
        int64_t off = 0;
        if (parse_offset_chain_at(code, q, &cend, &off)) {
          q = cend;
          while (q < code.n && is_ws(code.p[q])) ++q;
          if (q < code.n && code.p[q] == ')') {
            out->start = pos;
            out->end = q + 1u;
            out->has_amp = has_amp;
            out->type = ty;
            out->off = off;
            return true;
          }
        }
      }
    }
  }

  // Forms 2, 3, 4: optional leading (uintptr_t)
  {
    uint32_t au = 0u;
    if (match_uintptr_t_cast(code, p, &au)) {
      p = au;
      while (p < code.n && is_ws(code.p[p])) ++p;
    }
  }

  // Form 2 & 3 start with '('
  if (p < code.n && code.p[p] == '(') {
    uint32_t q = p + 1u;
    while (q < code.n && is_ws(code.p[q])) ++q;
    // Form 2: (\s*BASE(CHAIN)?\s*)(CHAIN)\s*)
    if (q < code.n && code.p[q] == '(') {
      uint32_t r = q + 1u;
      while (r < code.n && is_ws(code.p[r])) ++r;
      if (r + base.n <= code.n && bytes_eq(code.p + r, base.p, base.n) &&
          (r + base.n == code.n || !is_ident_char(code.p[r + base.n]))) {
        r += base.n;
        uint32_t c1e = r;
        int64_t off1 = 0;
        if (parse_offset_chain_at(code, r, &c1e, &off1)) {
          r = c1e;
          while (r < code.n && is_ws(code.p[r])) ++r;
          if (r < code.n && code.p[r] == ')') {
            ++r;
            uint32_t c2e = r;
            int64_t off2 = 0;
            if (parse_offset_chain_at(code, r, &c2e, &off2)) {
              r = c2e;
              while (r < code.n && is_ws(code.p[r])) ++r;
              if (r < code.n && code.p[r] == ')') {
                // C8-002 (test_part3_c8_native.cpp): neither chain overflows
                // in ((sp + INT64_MAX) + 1), but their sum is not a slot.
                int64_t total;
                if (__builtin_add_overflow(off1, off2, &total)) return false;
                out->start = pos;
                out->end = r + 1u;
                out->has_amp = has_amp;
                out->type = ty;
                out->off = total;
                return true;
              }
            }
          }
        }
      }
    }
    // Form 3: BASE(CHAIN)?\s*)
    if (q + base.n <= code.n && bytes_eq(code.p + q, base.p, base.n) &&
        (q + base.n == code.n || !is_ident_char(code.p[q + base.n]))) {
      q += base.n;
      uint32_t ce = q;
      int64_t off = 0;
      if (parse_offset_chain_at(code, q, &ce, &off)) {
        q = ce;
        while (q < code.n && is_ws(code.p[q])) ++q;
        if (q < code.n && code.p[q] == ')') {
          out->start = pos;
          out->end = q + 1u;
          out->has_amp = has_amp;
          out->type = ty;
          out->off = off;
          return true;
        }
      }
    }
  }

  // Form 4: BASE\b(?!\s*[-+*/%&|^<>[(.])
  if (p + base.n <= code.n && bytes_eq(code.p + p, base.p, base.n) &&
      (p + base.n == code.n || !is_ident_char(code.p[p + base.n]))) {
    uint32_t q = p + base.n;
    uint32_t r = q;
    while (r < code.n && is_ws(code.p[r])) ++r;
    bool bad_next = false;
    if (r < code.n) {
      char nc = code.p[r];
      if (nc == '-' || nc == '+' || nc == '*' || nc == '/' || nc == '%' ||
          nc == '&' || nc == '|' || nc == '^' || nc == '<' || nc == '>' ||
          nc == '[' || nc == '(' || nc == '.') {
        bad_next = true;
      }
    }
    if (!bad_next) {
      out->start = pos;
      out->end = q;
      out->has_amp = has_amp;
      out->type = ty;
      out->off = 0;
      return true;
    }
  }
  return false;
}

bool match_addr_at(Str code, uint32_t pos, Str base, AddrMatch* out) {
  // \bBASE\b(CHAIN)?
  if (pos + base.n > code.n || !bytes_eq(code.p + pos, base.p, base.n)) return false;
  if (pos > 0u && is_ident_char(code.p[pos - 1u])) return false;
  uint32_t p = pos + base.n;
  if (p < code.n && is_ident_char(code.p[p])) return false;
  uint32_t end = p;
  int64_t off = 0;
  parse_offset_chain_at(code, p, &end, &off);
  out->start = pos;
  out->end = end;
  out->off = off;
  return true;
}

bool match_exact_base_arg(Str expr, Str base) {
  Str s = expr.trim();
  if (s.n < base.n || !bytes_eq(s.p, base.p, base.n)) return false;
  uint32_t p = base.n;
  if (p < s.n && is_ident_char(s.p[p])) return false;
  if (p == s.n) return true;
  uint32_t end = p;
  int64_t off = 0;
  return parse_offset_chain_at(s, p, &end, &off) && end == s.n;
}

bool match_dyn_deref(Str code, Str base, Str* out_type, Str* out_rest) {
  // \*\(\s*([A-Za-z_]\w*)\s*\*\s*\)\s*\(\s*\(uintptr_t\)\s*\(\s*BASE\s*\)\s*\+\s*([^;]+)
  for (uint32_t i = 0u; i + 4u < code.n; ++i) {
    if (code.p[i] != '*' || code.p[i + 1u] != '(') continue;
    uint32_t p = i + 2u;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p >= code.n || !is_ident_start(code.p[p])) continue;
    uint32_t ts = p;
    while (p < code.n && is_ident_char(code.p[p])) ++p;
    Str ty = code.slice(ts, p);
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p >= code.n || code.p[p] != '*') continue;
    ++p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p >= code.n || code.p[p] != ')') continue;
    ++p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p >= code.n || code.p[p] != '(') continue;
    ++p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    uint32_t au = 0u;
    if (match_uintptr_t_cast(code, p, &au)) {
      p = au;
      while (p < code.n && is_ws(code.p[p])) ++p;
    }
    bool wrapped_b = false;
    if (p < code.n && code.p[p] == '(') {
      wrapped_b = true;
      ++p;
      while (p < code.n && is_ws(code.p[p])) ++p;
    }
    if (p + base.n > code.n || !bytes_eq(code.p + p, base.p, base.n)) continue;
    p += base.n;
    if (p < code.n && is_ident_char(code.p[p])) continue;
    if (wrapped_b) {
      while (p < code.n && is_ws(code.p[p])) ++p;
      if (p >= code.n || code.p[p] != ')') continue;
      ++p;
    }
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p >= code.n || code.p[p] != '+') continue;
    ++p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    uint32_t rs = p;
    uint32_t semi = p;
    while (semi < code.n && code.p[semi] != ';') ++semi;
    int32_t last_rp = -1;
    for (uint32_t k = semi; k > rs; --k) {
      if (code.p[k - 1u] == ')') { last_rp = static_cast<int32_t>(k - 1u); break; }
    }
    if (last_rp > static_cast<int32_t>(rs)) {
      if (out_type) *out_type = ty;
      if (out_rest) *out_rest = code.slice(rs, static_cast<uint32_t>(last_rp));
      return true;
    }
  }
  return false;
}

static void skip_paren_casts(Str s, uint32_t* io_p) {
  uint32_t p = *io_p;
  while (p < s.n && s.p[p] == '(') {
    uint32_t q = p + 1u;
    while (q < s.n && s.p[q] != '(' && s.p[q] != ')') ++q;
    if (q >= s.n || s.p[q] != ')') break;
    p = q + 1u;
    while (p < s.n && is_ws(s.p[p])) ++p;
  }
  *io_p = p;
}

static bool match_scaled_end(Str s, uint32_t q) {
  while (q < s.n && is_ws(s.p[q])) ++q;
  if (q < s.n && s.p[q] == ')') {
    ++q;
    while (q < s.n && is_ws(s.p[q])) ++q;
  }
  return q == s.n;
}

bool matches_scaled_idx(Str expr, uint32_t w) {
  uint32_t sh = 0u;
  if (w == 2u) sh = 1u;
  else if (w == 4u) sh = 2u;
  else if (w == 8u) sh = 3u;
  else if (w == 16u) sh = 4u;
  else return false;

  Str s = expr.trim();
  for (int strip_open = 0; strip_open < 2; ++strip_open) {
    uint32_t p = 0u;
    if (strip_open == 1) {
      if (s.empty() || s.p[0] != '(') break;
      p = 1u;
      while (p < s.n && is_ws(s.p[p])) ++p;
    }

    // Form A: cast* ident << sh | cast* ident * w
    uint32_t q = p;
    skip_paren_casts(s, &q);
    if (q < s.n && is_ident_start(s.p[q])) {
      while (q < s.n && is_ident_char(s.p[q])) ++q;
      while (q < s.n && is_ws(s.p[q])) ++q;
      if (q + 2u <= s.n && s.p[q] == '<' && s.p[q + 1u] == '<') {
        q += 2u;
        while (q < s.n && is_ws(s.p[q])) ++q;
        uint32_t e = 0u;
        int64_t v = 0;
        if (parse_lit_token(s, q, &e, &v) && v == static_cast<int64_t>(sh) && match_scaled_end(s, e)) return true;
      } else if (q < s.n && s.p[q] == '*') {
        ++q;
        while (q < s.n && is_ws(s.p[q])) ++q;
        uint32_t e = 0u;
        int64_t v = 0;
        if (parse_lit_token(s, q, &e, &v) && v == static_cast<int64_t>(w) && match_scaled_end(s, e)) return true;
      }
    }

    // Form B: w * cast* ident
    q = p;
    uint32_t e = 0u;
    int64_t v = 0;
    if (parse_lit_token(s, q, &e, &v) && v == static_cast<int64_t>(w)) {
      q = e;
      while (q < s.n && is_ws(s.p[q])) ++q;
      if (q < s.n && s.p[q] == '*') {
        ++q;
        while (q < s.n && is_ws(s.p[q])) ++q;
        skip_paren_casts(s, &q);
        if (q < s.n && is_ident_start(s.p[q])) {
          while (q < s.n && is_ident_char(s.p[q])) ++q;
          if (match_scaled_end(s, q)) return true;
        }
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 3. Byte-oriented & bounded call tables + classifiers
// ---------------------------------------------------------------------------

bool is_void_mem_fn(Str fn) {
  return fn.eq_c("memcpy") || fn.eq_c("memmove") || fn.eq_c("memset") || fn.eq_c("memcmp") ||
         fn.eq_c("__memcpy_chk") || fn.eq_c("__memmove_chk") || fn.eq_c("__memset_chk") ||
         fn.eq_c("bzero") || fn.eq_c("bcopy") || fn.eq_c("setsockopt") || fn.eq_c("getsockopt");
}

bool is_byte_oriented_fn(Str fn) {
  if (is_void_mem_fn(fn)) return true;
  static const char* const kFns[] = {
    "memchr",
    "strncpy", "__strncpy_chk", "strcpy", "strlen", "strcmp", "strncmp", "strcat", "strncat", "strchr", "strrchr", "strstr",
    "snprintf", "__snprintf_chk", "sprintf", "vsnprintf", "vsprintf", "sscanf", "fgets", "fputs", "puts",
    "read", "write", "pread", "pwrite", "fread", "fwrite",
    "printf", "__printf_chk", "fprintf",
    "stat", "lstat", "fstat", "open", "fopen",
    "bind", "connect", "accept", "send", "recv", "sendto", "recvfrom",
    "gettimeofday", "clock_gettime"
  };
  for (uint32_t i = 0u; i < sizeof(kFns) / sizeof(kFns[0]); ++i) {
    if (fn.eq_c(kFns[i])) return true;
  }
  return false;
}

bool has_byte_cast_on(Str code, Str ident) {
  if (code.find_char('*') < 0 || !has_ident_word(code, ident)) return false;
  // (\s*(const\s+)?(unsigned\s+|signed\s+)?(char|uint8_t|int8_t|_BYTE)\s*\*\s*)\s*(\([^()]*\)\s*)*\(?\s*ident\b
  for (uint32_t i = 0u; i < code.n; ++i) {
    if (code.p[i] != '(') continue;
    int32_t cp = code.find_char(')', i + 1u);
    if (cp <= static_cast<int32_t>(i) + 1) continue;
    Str inside = code.slice(i + 1u, static_cast<uint32_t>(cp)).trim();
    if (inside.empty() || inside.p[inside.n - 1u] != '*') continue;
    inside = inside.slice(0u, inside.n - 1u).trim();
    // Optional const
    if (starts_with_kw(inside, "const", 5u)) inside = inside.slice(5u, inside.n).trim();
    if (starts_with_kw(inside, "unsigned", 8u)) inside = inside.slice(8u, inside.n).trim();
    else if (starts_with_kw(inside, "signed", 6u)) inside = inside.slice(6u, inside.n).trim();
    if (!inside.eq_c("char") && !inside.eq_c("uint8_t") && !inside.eq_c("int8_t") && !inside.eq_c("_BYTE")) continue;
    uint32_t p = static_cast<uint32_t>(cp) + 1u;
    while (p < code.n && is_ws(code.p[p])) ++p;
    // Skip (\([^()]*\)\s*)*
    while (p < code.n && code.p[p] == '(') {
      int32_t cp2 = code.find_char(')', p + 1u);
      if (cp2 < 0) break;
      bool no_open = true;
      for (uint32_t k = p + 1u; k < static_cast<uint32_t>(cp2); ++k) {
        if (code.p[k] == '(') { no_open = false; break; }
      }
      if (!no_open) break;
      // Check if ident is right inside this paren or after it
      uint32_t q = p + 1u;
      while (q < code.n && is_ws(code.p[q])) ++q;
      if (q + ident.n <= code.n && bytes_eq(code.p + q, ident.p, ident.n) &&
          (q + ident.n == code.n || !is_ident_char(code.p[q + ident.n]))) {
        return true;
      }
      p = static_cast<uint32_t>(cp2) + 1u;
      while (p < code.n && is_ws(code.p[p])) ++p;
    }
    if (p < code.n && code.p[p] == '(') {
      ++p;
      while (p < code.n && is_ws(code.p[p])) ++p;
    }
    if (p + ident.n <= code.n && bytes_eq(code.p + p, ident.p, ident.n) &&
        (p + ident.n == code.n || !is_ident_char(code.p[p + ident.n]))) {
      return true;
    }
  }
  return false;
}

static bool is_arg_idx_allowed_byte(Str fn, uint32_t a) {
  if (fn.eq_c("sscanf") || fn.eq_c("__isoc99_sscanf")) return a == 0u || a == 1u;
  if (fn.eq_c("scanf") || fn.eq_c("__isoc99_scanf")) return a == 0u;
  if (fn.eq_c("fscanf") || fn.eq_c("__isoc99_fscanf")) return a == 1u;
  if (fn.eq_c("stat") || fn.eq_c("lstat")) return a == 0u;
  if (fn.eq_c("fstat")) return false;
  if (fn.eq_c("accept") || fn.eq_c("getsockname") || fn.eq_c("getpeername")) return a == 1u;
  if (fn.eq_c("getsockopt")) return a == 3u;
  if (fn.eq_c("printf")) return a == 0u;
  if (fn.eq_c("__printf_chk")) return a == 1u;
  if (fn.eq_c("sprintf")) return a == 0u || a == 1u;
  if (fn.eq_c("snprintf")) return a == 0u || a == 2u;
  if (fn.eq_c("vsprintf")) return a == 0u || a == 1u;
  if (fn.eq_c("vsnprintf")) return a == 0u || a == 2u;
  if (fn.eq_c("fprintf")) return a == 1u;
  if (fn.eq_c("__memcpy_chk") || fn.eq_c("__memmove_chk") || fn.eq_c("__strncpy_chk")) return a == 0u || a == 1u;
  if (fn.eq_c("__memset_chk") || fn.eq_c("__snprintf_chk")) return a == 0u;
  return true;
}

ByteCallResult classify_direct_byte_call_arg(VolatileArena& a, Str code, Str ident) {
  ByteCallResult res{};
  Str dst, fn, raw_args;
  if (!match_call_stmt(code, &dst, &fn, &raw_args)) return res;
  if (!is_byte_oriented_fn(fn)) return res;
  if (!has_ident_word(raw_args, ident)) return res;

  AVec<Str> args;
  bool is_vm = is_void_mem_fn(fn);
  if (!split_call_args(a, raw_args, &args)) {
    res.matched = true;
    res.is_void_mem = is_vm;
    res.size_expr = {nullptr, 0u};
    return res;
  }
  Str sz_expr = {nullptr, 0u};
  if (is_vm) {
    if (fn.eq_c("bzero")) sz_expr = args.len > 1u ? args[1] : Str{nullptr, 0u};
    else if (fn.eq_c("setsockopt") || fn.eq_c("getsockopt")) sz_expr = args.len > 4u ? args[4] : Str{nullptr, 0u};
    else sz_expr = args.len > 2u ? args[2] : Str{nullptr, 0u};
  }
  for (uint32_t i = 0u; i < args.len; ++i) {
    if (!is_arg_idx_allowed_byte(fn, i)) continue;
    if (!has_ident_word(args[i], ident)) continue;
    Str stripped = strip_casts_and_parens(args[i]);
    if (match_exact_base_arg(stripped, ident) || !has_call_expr(stripped)) {
      res.matched = true;
      res.is_void_mem = is_vm;
      res.size_expr = sz_expr;
      return res;
    }
  }
  return res;
}

uint32_t parse_scanf_arg_size(Str fmt_expr, uint32_t out_arg_offset) {
  Str s = strip_casts_and_parens(fmt_expr);
  if (s.n < 2u || s.p[0] != '"' || s.p[s.n - 1u] != '"') return 0u;
  uint32_t p = 1u;
  uint32_t end = s.n - 1u;
  uint32_t cur_out = 0u;
  while (p < end) {
    char ch = s.p[p++];
    if (ch == '\\') {
      if (p < end) ++p;
      continue;
    }
    if (ch != '%') continue;
    if (p >= end) return 0u;
    if (s.p[p] == '%') { ++p; continue; }
    bool suppressed = false;
    if (s.p[p] == '*') { suppressed = true; ++p; }
    uint32_t width = 0u;
    bool has_width = false;
    while (p < end && is_digit(s.p[p])) {
      has_width = true;
      uint32_t d = static_cast<uint32_t>(s.p[p++] - '0');
      if (width > 6553u) return 0u;
      width = width * 10u + d;
    }
    // Length modifier
    uint8_t len_mod = 0u; // 0=none, 1=hh, 2=h, 3=l, 4=ll/j/z/t, 5=L
    if (p < end) {
      if (s.p[p] == 'h') {
        ++p;
        if (p < end && s.p[p] == 'h') { len_mod = 1u; ++p; }
        else len_mod = 2u;
      } else if (s.p[p] == 'l') {
        ++p;
        if (p < end && s.p[p] == 'l') { len_mod = 4u; ++p; }
        else len_mod = 3u;
      } else if (s.p[p] == 'L') {
        len_mod = 5u; ++p;
      } else if (s.p[p] == 'j' || s.p[p] == 'z' || s.p[p] == 't') {
        len_mod = 4u; ++p;
      }
    }
    if (p >= end) return 0u;
    char spec = s.p[p++];
    uint32_t sz = 0u;
    if (spec == 'd' || spec == 'i' || spec == 'u' || spec == 'o' ||
        spec == 'x' || spec == 'X' || spec == 'n') {
      if (len_mod == 1u) sz = 1u;
      else if (len_mod == 2u) sz = 2u;
      else if (len_mod == 3u || len_mod == 4u) sz = 8u;
      else sz = 4u;
    } else if (spec == 'f' || spec == 'e' || spec == 'g' || spec == 'a' ||
               spec == 'F' || spec == 'E' || spec == 'G' || spec == 'A') {
      if (len_mod == 3u || len_mod == 4u) sz = 8u;
      else if (len_mod == 5u) sz = 16u;
      else sz = 4u;
    } else if (spec == 'p') {
      sz = 8u;
    } else if (spec == 'c') {
      sz = (has_width && width > 0u) ? width : 1u;
    } else if (spec == 's') {
      if (!has_width || width == 0u || width >= 65536u) sz = 0u;
      else sz = width + 1u;
    } else if (spec == '[') {
      if (p < end && s.p[p] == '^') ++p;
      if (p < end && s.p[p] == ']') ++p;
      while (p < end && s.p[p] != ']') ++p;
      if (p >= end) return 0u;
      ++p; // consume ']'
      if (!has_width || width == 0u || width >= 65536u) sz = 0u;
      else sz = width + 1u;
    } else {
      return 0u;
    }
    if (suppressed) continue;
    if (cur_out == out_arg_offset) return sz;
    ++cur_out;
  }
  return 0u;
}

uint32_t get_bounded_call_arg_size(VolatileArena& /*a*/, Str fn_name, const AVec<Str>& args, uint32_t arg_idx, bool ret_dead,
                                   const AVec<WorkRec>& recs, uint32_t call_idx, uint16_t stop_indent) {
  auto size_of = [&](uint32_t idx) -> uint32_t {
    if (idx >= args.len) return 0u;
    uint32_t sz = 0u;
    return resolve_const_size(args[idx], recs, call_idx, stop_indent, &sz) ? sz : 0u;
  };
  if (fn_name.eq_c("pthread_join") && arg_idx == 1u) return 8u;
  if (fn_name.eq_c("pthread_create") && arg_idx == 0u) return 8u;
  if ((fn_name.eq_c("pipe") || fn_name.eq_c("pipe2")) && arg_idx == 0u) return 8u;
  if (fn_name.eq_c("wait") && arg_idx == 0u) return 4u;
  if (fn_name.eq_c("waitpid") && arg_idx == 1u) return 4u;
  if (fn_name.eq_c("gettimeofday")) {
    if (arg_idx == 0u) return 16u;
    if (arg_idx == 1u) return 8u;
    return 0u;
  }
  if (fn_name.eq_c("clock_gettime") && arg_idx == 1u) return 16u;
  if (fn_name.eq_c("nanosleep") && (arg_idx == 0u || arg_idx == 1u)) return 16u;
  if (fn_name.eq_c("posix_memalign") && arg_idx == 0u) return 8u;
  if (fn_name.eq_c("bzero") && arg_idx == 0u) return size_of(1u);
  if (fn_name.eq_c("bcopy") && (arg_idx == 0u || arg_idx == 1u)) return size_of(2u);
  if ((fn_name.eq_c("memcmp") || fn_name.eq_c("strncmp")) && (arg_idx == 0u || arg_idx == 1u)) return size_of(2u);
  if ((fn_name.eq_c("read") || fn_name.eq_c("write") || fn_name.eq_c("pread") || fn_name.eq_c("pwrite") ||
       fn_name.eq_c("send") || fn_name.eq_c("recv") || fn_name.eq_c("sendto") || fn_name.eq_c("recvfrom")) && arg_idx == 1u) {
    return size_of(2u);
  }
  if ((fn_name.eq_c("snprintf") || fn_name.eq_c("vsnprintf") || fn_name.eq_c("__snprintf_chk")) && arg_idx == 0u) return size_of(1u);
  if (fn_name.eq_c("setsockopt") && arg_idx == 3u) return size_of(4u);
  if ((fn_name.eq_c("bind") || fn_name.eq_c("connect")) && arg_idx == 1u) return size_of(2u);
  if ((fn_name.eq_c("fread") || fn_name.eq_c("fwrite")) && arg_idx == 0u) {
    uint32_t s1 = size_of(1u), s2 = size_of(2u);
    if (s1 > 0u && s2 > 0u) {
      uint64_t prod = static_cast<uint64_t>(s1) * static_cast<uint64_t>(s2);
      if (prod > 0u && prod <= 65536ULL) return static_cast<uint32_t>(prod);
    }
    return 0u;
  }
  if (fn_name.eq_c("memcpy") || fn_name.eq_c("memmove") || fn_name.eq_c("strncpy") ||
      fn_name.eq_c("__memcpy_chk") || fn_name.eq_c("__memmove_chk") || fn_name.eq_c("__strncpy_chk")) {
    if (arg_idx == 1u) return size_of(2u);
    if (arg_idx == 0u && ret_dead) return size_of(2u);
    return 0u;
  }
  if ((fn_name.eq_c("memset") || fn_name.eq_c("__memset_chk")) && arg_idx == 0u && ret_dead) return size_of(2u);
  if (fn_name.eq_c("fgets") && arg_idx == 0u && ret_dead) return size_of(1u);
  // Format-string driven out-params: sscanf / scanf / fscanf
  if ((fn_name.eq_c("sscanf") || fn_name.eq_c("__isoc99_sscanf") ||
       fn_name.eq_c("fscanf") || fn_name.eq_c("__isoc99_fscanf")) &&
      arg_idx >= 2u && args.len > 1u) {
    return parse_scanf_arg_size(args[1], arg_idx - 2u);
  }
  if ((fn_name.eq_c("scanf") || fn_name.eq_c("__isoc99_scanf")) &&
      arg_idx >= 1u && args.len > 0u) {
    return parse_scanf_arg_size(args[0], arg_idx - 1u);
  }
  // Fixed-ABI POSIX / libc out-param prototypes (ARM64 LP64)
  if ((fn_name.eq_c("stat") || fn_name.eq_c("lstat") || fn_name.eq_c("fstat")) && arg_idx == 1u) return 128u;
  if (fn_name.eq_c("time") && arg_idx == 0u) return 8u;
  if (fn_name.eq_c("localtime_r") || fn_name.eq_c("gmtime_r")) {
    if (arg_idx == 0u) return 8u;
    if (arg_idx == 1u) return 56u;
    return 0u;
  }
  if ((fn_name.eq_c("strtol") || fn_name.eq_c("strtoul") || fn_name.eq_c("strtoll") ||
       fn_name.eq_c("strtoull") || fn_name.eq_c("strtod") || fn_name.eq_c("strtof") ||
       fn_name.eq_c("strtold")) && arg_idx == 1u) {
    return 8u;
  }
  if ((fn_name.eq_c("pthread_mutex_init") || fn_name.eq_c("pthread_mutex_lock") ||
       fn_name.eq_c("pthread_mutex_unlock") || fn_name.eq_c("pthread_mutex_destroy") ||
       fn_name.eq_c("pthread_mutex_trylock")) && arg_idx == 0u) {
    return 48u;
  }
  if ((fn_name.eq_c("pthread_attr_init") || fn_name.eq_c("pthread_attr_destroy")) && arg_idx == 0u) {
    return 64u;
  }
  if ((fn_name.eq_c("accept") || fn_name.eq_c("getsockname") || fn_name.eq_c("getpeername")) && arg_idx == 2u) {
    return 4u;
  }
  if (fn_name.eq_c("getsockopt") && arg_idx == 4u) return 4u;
  if ((fn_name.eq_c("asprintf") || fn_name.eq_c("vasprintf")) && arg_idx == 0u) return 8u;
  if ((fn_name.eq_c("getline") || fn_name.eq_c("getdelim")) && (arg_idx == 0u || arg_idx == 1u)) return 8u;
  return 0u;
}

// ---------------------------------------------------------------------------
// 4. Liveness, loop-counter & post-inc negative deref proofs
// ---------------------------------------------------------------------------

bool is_reg_live_after_work(const AVec<WorkRec>& recs, uint32_t from, Str reg) {
  for (uint32_t k = from; k < recs.len; ++k) {
    const WorkRec& r = recs[k];
    if (r.removed) continue;
    if (!has_ident_word(r.code, reg)) continue;
    Str val;
    if (match_def_val(r.code, reg, &val)) {
      return has_ident_word(val, reg);
    }
    return true;
  }
  return false;
}

bool is_reg_dead_after_in_block(const AVec<WorkRec>& recs, uint32_t from, Str reg,
                                uint16_t stop_indent, uint32_t body_indent, int32_t def_idx) {
  uint32_t killed_indent = 0x7FFFFFFFu;
  for (uint32_t k = from; k < recs.len; ++k) {
    const WorkRec& x = recs[k];
    if (x.removed) continue;
    if (x.indent < stop_indent) {
      if (def_idx >= 0 && stop_indent > body_indent) {
        for (int32_t b = def_idx - 1; b >= 0; --b) {
          const WorkRec& prev = recs[static_cast<uint32_t>(b)];
          if (prev.removed) continue;
          if (prev.indent < stop_indent) break;
          if (has_ident_word(prev.code, reg)) return false;
        }
      }
      return !is_reg_live_after_work(recs, k, reg);
    }
    if (is_unstructured(x.code)) return false;
    if (x.indent < killed_indent) killed_indent = 0x7FFFFFFFu;
    if (x.indent >= killed_indent) continue;
    if (x.indent == stop_indent && is_return_prefix(x.code)) {
      return !has_ident_word(x.code, reg);
    }
    if (!has_ident_word(x.code, reg)) continue;
    Str rhs;
    if (match_def_assign(x.code, reg, &rhs) && !has_ident_word(rhs, reg)) {
      if (x.indent == stop_indent) return true;
      if (x.indent < killed_indent) killed_indent = x.indent;
      continue;
    }
    return false;
  }
  return true;
}

static bool is_loop_counter_at_least(const AVec<WorkRec>& recs, uint32_t ref_idx,
                                     uint16_t loop_body_indent, Str idx_var, int64_t min_val) {
  if (loop_body_indent == 0u) return false;
  uint16_t head_ind = static_cast<uint16_t>(loop_body_indent - 1u);
  int32_t loop_start = -1;
  int32_t lo = static_cast<int32_t>(ref_idx) - 24;
  if (lo < 0) lo = 0;
  for (int32_t k = static_cast<int32_t>(ref_idx) - 1; k >= lo; --k) {
    const WorkRec& x = recs[static_cast<uint32_t>(k)];
    if (x.removed) continue;
    if (x.indent < head_ind) return false;
    if (x.indent == head_ind) {
      Str c = x.code;
      bool is_do_open = starts_with_kw(c, "do", 2u) && c.ends_with_c("{");
      bool is_while_open = starts_with_kw(c, "while", 5u) && c.find_char('(') >= 0;
      if (is_do_open || is_while_open) {
        loop_start = k;
        break;
      }
      return false;
    }
  }
  if (loop_start < 0) return false;

  // Check init before loop_start (max 12 lines)
  bool init_ok = false;
  int32_t init_lo = loop_start - 12;
  if (init_lo < 0) init_lo = 0;
  for (int32_t k = loop_start - 1; k >= init_lo; --k) {
    const WorkRec& x = recs[static_cast<uint32_t>(k)];
    if (x.removed) continue;
    if (x.indent != head_ind || is_ctrl_or_label(x.code)) break;
    Str val;
    if (match_def_val(x.code, idx_var, &val)) {
      // Strip leading (cast) chains
      uint32_t p = 0u;
      while (p < val.n && val.p[p] == '(') {
        int32_t cp = val.find_char(')', p + 1u);
        if (cp < 0) break;
        p = static_cast<uint32_t>(cp) + 1u;
        while (p < val.n && is_ws(val.p[p])) ++p;
      }
      int64_t iv = 0;
      if (parse_frame_num(val.slice(p, val.n), &iv) && iv >= min_val) init_ok = true;
      break;
    }
    if (has_mut_re(x.code, idx_var)) break;
  }
  if (!init_ok) return false;

  // Check monotonic positive increment inside loop (max 40 lines)
  uint32_t hi = static_cast<uint32_t>(loop_start) + 41u;
  if (hi > recs.len) hi = recs.len;
  for (uint32_t k = static_cast<uint32_t>(loop_start) + 1u; k < hi; ++k) {
    const WorkRec& x = recs[k];
    if (x.removed) continue;
    if (x.indent <= head_ind) break;
    if (!has_mut_re(x.code, idx_var)) continue;
    Str val;
    if (!match_def_val(x.code, idx_var, &val)) return false;
    uint32_t p = 0u;
    while (p < val.n && val.p[p] == '(') {
      int32_t cp = val.find_char(')', p + 1u);
      if (cp < 0) break;
      p = static_cast<uint32_t>(cp) + 1u;
      while (p < val.n && is_ws(val.p[p])) ++p;
    }
    Str lhs, rest;
    if (!match_add_expr(val.slice(p, val.n), &lhs, &rest) || !lhs.eq(idx_var)) return false;
    int64_t step = 0;
    if (!parse_frame_num(rest, &step) || step <= 0) return false;
  }
  return true;
}

static bool match_scaled_rhs(Str expr, int64_t neg_off, Str* out_idx) {
  // (?:\([^()]*\)\s*)*\(?\s*(?:\([^()]*\)\s*)*([A-Za-z_]\w*)\s*(?:<<\s*(\d+)|\*\s*(\d+))[uUlL]*\s*\)?$
  Str s = expr.trim();
  uint32_t p = 0u;
  auto skip_casts_local = [&]() {
    while (p < s.n && s.p[p] == '(') {
      int32_t cp = s.find_char(')', p + 1u);
      if (cp < 0) break;
      bool no_open = true;
      for (uint32_t i = p + 1u; i < static_cast<uint32_t>(cp); ++i) if (s.p[i] == '(') { no_open = false; break; }
      if (!no_open) break;
      // Only skip if followed by non-empty
      uint32_t np = static_cast<uint32_t>(cp) + 1u;
      while (np < s.n && is_ws(s.p[np])) ++np;
      if (np >= s.n) break;
      p = np;
    }
  };
  skip_casts_local();
  bool had_paren = false;
  if (p < s.n && s.p[p] == '(') { had_paren = true; ++p; while (p < s.n && is_ws(s.p[p])) ++p; }
  skip_casts_local();
  if (p >= s.n || !is_ident_start(s.p[p])) return false;
  uint32_t is = p;
  while (p < s.n && is_ident_char(s.p[p])) ++p;
  Str idx = s.slice(is, p);
  while (p < s.n && is_ws(s.p[p])) ++p;
  bool is_sh = false;
  if (p + 2u <= s.n && s.p[p] == '<' && s.p[p + 1u] == '<') { is_sh = true; p += 2u; }
  else if (p < s.n && s.p[p] == '*') { ++p; }
  else return false;
  while (p < s.n && is_ws(s.p[p])) ++p;
  uint32_t end = 0u;
  int64_t val = 0;
  if (!parse_lit_token(s, p, &end, &val)) return false;
  p = end;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (had_paren && p < s.n && s.p[p] == ')') { ++p; while (p < s.n && is_ws(s.p[p])) ++p; }
  if (p != s.n) return false;
  if (is_sh) {
    if (val < 0 || val > 6) return false;
    if ((1LL << val) != neg_off) return false;
  } else {
    if (val != neg_off) return false;
  }
  *out_idx = idx;
  return true;
}

bool is_safe_post_inc_neg_deref(const AVec<WorkRec>& recs, uint32_t rec_idx, Str reg, int64_t neg_off) {
  if (neg_off <= 0 || neg_off > 64) return false;
  const WorkRec& r = recs[rec_idx];
  int32_t def_idx = -1;
  Str def_rhs = {nullptr, 0u};
  int32_t lo = static_cast<int32_t>(rec_idx) - 6;
  if (lo < 0) lo = 0;
  for (int32_t k = static_cast<int32_t>(rec_idx) - 1; k >= lo; --k) {
    const WorkRec& x = recs[static_cast<uint32_t>(k)];
    if (x.removed) continue;
    if (x.indent != r.indent || is_ctrl_or_label(x.code)) break;
    Str rhs;
    if (match_def_assign(x.code, reg, &rhs)) {
      def_idx = k;
      rhs = rhs.trim();
      if (!rhs.empty() && rhs.p[rhs.n - 1u] == ';') rhs = rhs.slice(0u, rhs.n - 1u).trim();
      def_rhs = rhs;
      break;
    }
    if (has_ident_word(x.code, reg)) break;
  }
  if (def_idx < 0 || def_rhs.empty()) return false;

  Str lhs, rest;
  if (!match_add_expr(def_rhs, &lhs, &rest)) return false;
  // Case 1: ID + LIT where LIT >= neg_off
  int64_t cv = 0;
  if (parse_frame_num(rest, &cv)) return cv >= neg_off;
  // Case 2a: ID + scaled(idx)
  Str idx;
  if (match_scaled_rhs(rest, neg_off, &idx)) {
    return is_loop_counter_at_least(recs, static_cast<uint32_t>(def_idx), r.indent, idx, 1);
  }
  // Case 2b: ID1 + ID2
  if (is_plain_ident(rest)) {
    Str cands[2] = {lhs, rest};
    for (uint32_t ci = 0u; ci < 2u; ++ci) {
      Str cand = cands[ci];
      if (is_loop_counter_at_least(recs, static_cast<uint32_t>(def_idx), r.indent, cand, neg_off)) return true;
      int32_t clo = def_idx - 6;
      if (clo < 0) clo = 0;
      for (int32_t k = def_idx - 1; k >= clo; --k) {
        const WorkRec& x = recs[static_cast<uint32_t>(k)];
        if (x.removed) continue;
        if (x.indent != r.indent || is_ctrl_or_label(x.code)) break;
        Str crhs;
        if (match_def_assign(x.code, cand, &crhs)) {
          crhs = crhs.trim();
          if (!crhs.empty() && crhs.p[crhs.n - 1u] == ';') crhs = crhs.slice(0u, crhs.n - 1u).trim();
          Str idx2;
          if (match_scaled_rhs(crhs, neg_off, &idx2) &&
              is_loop_counter_at_least(recs, static_cast<uint32_t>(k), r.indent, idx2, 1)) {
            return true;
          }
          break;
        }
      }
    }
  }
  return false;
}

BoundedCallResult match_bounded_call(VolatileArena& a, const WorkRec& call_rec, uint32_t call_idx,
                                     const AVec<WorkRec>& recs, uint32_t body_indent,
                                     ArgMatchFn match_fn, void* udata) {
  BoundedCallResult res{};
  Str dst, fn_name, raw_args;
  if (!match_call_stmt(call_rec.code, &dst, &fn_name, &raw_args)) return res;
  AVec<Str> args;
  if (!split_call_args(a, raw_args, &args)) return res;
  bool ret_dead = dst.empty() || is_reg_dead_after_in_block(recs, call_idx + 1u, dst, call_rec.indent, body_indent, -1);
  uint32_t matched_size = 0u;
  bool any_arg_byte = false;
  bool fn_byte_oriented = is_byte_oriented_fn(fn_name);
  for (uint32_t i = 0u; i < args.len; ++i) {
    uint8_t m = match_fn(args[i], udata);
    if (m == 2u) return res; // partial -> bail
    if (m == 1u) {
      uint32_t sz = get_bounded_call_arg_size(a, fn_name, args, i, ret_dead, recs, call_idx, call_rec.indent);
      if (sz == 0u) return res;
      if (sz > matched_size) matched_size = sz;
      if (fn_byte_oriented && is_arg_idx_allowed_byte(fn_name, i)) any_arg_byte = true;
    }
  }
  if (matched_size == 0u) return res;
  res.matched = true;
  res.size = matched_size;
  res.byte_oriented = any_arg_byte;
  res.void_mem = is_void_mem_fn(fn_name);
  res.fn_name = fn_name;
  return res;
}

bool match_deref_cast_global_at(Str code, uint32_t pos, Str* out_type, Str* out_rest, uint32_t* out_end) {
  // \*\(\s*([A-Za-z_]\w*)\s*\*\s*\)\s*\(?([^;]*)
  if (pos + 4u > code.n || code.p[pos] != '*' || code.p[pos + 1u] != '(') return false;
  uint32_t p = pos + 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || !is_ident_start(code.p[p])) return false;
  uint32_t ts = p;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  Str ty = code.slice(ts, p);
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '*') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != ')') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p < code.n && code.p[p] == '(') ++p;
  uint32_t rs = p;
  while (p < code.n && code.p[p] != ';') ++p;
  *out_type = ty;
  *out_rest = code.slice(rs, p);
  *out_end = p;
  return true;
}

bool match_neg_const_deref_at(Str code, uint32_t pos, Str* out_var, int64_t* out_neg_off, uint32_t* out_end) {
  // \(uintptr_t\)\s*\(\s*([A-Za-z_]\w*)\s*\)\s*-\s*LIT?
  uint32_t au = 0u;
  if (!match_uintptr_t_cast(code, pos, &au)) return false;
  uint32_t p = au;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || !is_ident_start(code.p[p])) return false;
  uint32_t vs = p;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  Str v = code.slice(vs, p);
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != ')') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '-') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  uint32_t lend = p;
  int64_t off = -1;
  if (parse_lit_token(code, p, &lend, &off)) {
    p = lend;
  } else {
    off = -1;
  }
  *out_var = v;
  *out_neg_off = off;
  *out_end = p;
  return true;
}

// ---------------------------------------------------------------------------
// 5. Frame decl / FP / Step 2.4 / Step 2.5 matchers
// ---------------------------------------------------------------------------

bool is_stack_frame_decl(Str code) {
  // ^uint8_t\s+__hex_stack_frame\[\d+\]\s*=\s*\{\s*0\s*\};$
  if (!code.starts_with_c("uint8_t")) return false;
  uint32_t p = 7u;
  if (p >= code.n || !is_ws(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 18u >= code.n || !bytes_eq(code.p + p, "__hex_stack_frame[", 18u)) return false;
  p += 18u;
  uint32_t ds = p;
  while (p < code.n && is_digit(code.p[p])) ++p;
  if (p == ds || p >= code.n || code.p[p] != ']') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '{') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '0') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 2u != code.n || code.p[p] != '}' || code.p[p + 1u] != ';') return false;
  return true;
}

bool is_sp_init_decl(Str code) {
  // ^uint64\s+sp\s*=\s*\(uintptr_t\)\(__hex_stack_frame\s*\+\s*(?:sizeof\(__hex_stack_frame\)|\d+)\);$
  if (!code.starts_with_c("uint64")) return false;
  uint32_t p = 6u;
  if (p >= code.n || !is_ws(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 2u >= code.n || code.p[p] != 's' || code.p[p + 1u] != 'p') return false;
  p += 2u;
  if (p < code.n && is_ident_char(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  uint32_t au = 0u;
  if (!match_uintptr_t_cast(code, p, &au)) return false;
  p = au;
  if (p >= code.n || code.p[p] != '(') return false;
  ++p;
  if (p + 17u > code.n || !bytes_eq(code.p + p, "__hex_stack_frame", 17u)) return false;
  p += 17u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '+') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 25u <= code.n && bytes_eq(code.p + p, "sizeof(__hex_stack_frame)", 25u)) {
    p += 25u;
  } else {
    uint32_t ds = p;
    while (p < code.n && is_digit(code.p[p])) ++p;
    if (p == ds) return false;
  }
  return p + 2u == code.n && code.p[p] == ')' && code.p[p + 1u] == ';';
}

bool is_fp_restore_line(Str code, Str fp_name) {
  return is_def_re(code, fp_name);
}

bool is_fp_entry_save_line(Str code, Str fp_name) {
  // =\s*fp_name;$
  if (code.n < fp_name.n + 2u || code.p[code.n - 1u] != ';') return false;
  uint32_t pos = code.n - 1u - fp_name.n;
  if (!bytes_eq(code.p + pos, fp_name.p, fp_name.n)) return false;
  if (pos == 0u) return false;
  int32_t p = static_cast<int32_t>(pos) - 1;
  while (p >= 0 && is_ws(code.p[p])) --p;
  return p >= 0 && code.p[p] == '=' && (p == 0 || code.p[p - 1] != '=');
}

bool match_target_assign_base(Str code, Str base, Str* out_target) {
  // ^([A-Za-z_]\w*)\s*=\s*BASE\b
  if (code.empty() || !is_ident_start(code.p[0])) return false;
  uint32_t p = 1u;
  while (p < code.n && is_ident_char(code.p[p])) ++p;
  Str tgt = code.slice(0u, p);
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '=' || (p + 1u < code.n && code.p[p + 1u] == '=')) return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + base.n > code.n || !bytes_eq(code.p + p, base.p, base.n)) return false;
  if (p + base.n < code.n && is_ident_char(code.p[p + base.n])) return false;
  if (out_target) *out_target = tgt;
  return true;
}

bool match_nested_base_off(VolatileArena& a, Str code, bool has_x29, Str* out_rewritten) {
  // \(\s*(sp|x29)(CHAIN1)\s*\)(CHAIN2)
  StrBuf sb;
  bool changed = false;
  uint32_t i = 0u;
  while (i < code.n) {
    // REG-FRAME-VALUE-OFFSET (wasm-phase12-ida-frame-full-parity):
    // *(T *)(uintptr_t)(sp - 52) + 1 increments the loaded value. Folding
    // through a cast, call or unary op would instead shift the address.
    if (code.p[i] == '(') {
      uint32_t prev = i;
      while (prev && is_ws(code.p[prev - 1u])) --prev;
      const char ch = prev ? code.p[prev - 1u] : '(';
      if (ch != '(' && ch != '=' && ch != '[' && ch != ',' && ch != '?' && ch != ':') {
        sb.push_ch(a, code.p[i++]);
        continue;
      }
      uint32_t p = i + 1u;
      while (p < code.n && is_ws(code.p[p])) ++p;
      Str b = {nullptr, 0u};
      if (p + 2u <= code.n && code.p[p] == 's' && code.p[p + 1u] == 'p' &&
          (p + 2u == code.n || !is_ident_char(code.p[p + 2u]))) {
        b = {"sp", 2u};
        p += 2u;
      } else if (has_x29 && p + 3u <= code.n && bytes_eq(code.p + p, "x29", 3u) &&
                 (p + 3u == code.n || !is_ident_char(code.p[p + 3u]))) {
        b = {"x29", 3u};
        p += 3u;
      }
      if (!b.empty()) {
        uint32_t c1e = p;
        int64_t off1 = 0;
        if (parse_offset_chain_at(code, p, &c1e, &off1)) {
          p = c1e;
          while (p < code.n && is_ws(code.p[p])) ++p;
          if (p < code.n && code.p[p] == ')') {
            ++p;
            uint32_t c2e = p;
            int64_t off2 = 0;
            if (parse_offset_chain_at(code, p, &c2e, &off2)) {
              uint32_t next = c2e;
              while (next < code.n && is_ws(code.p[next])) ++next;
              // C8-002 (test_part3_c8_native.cpp): leave (sp - INT64_MAX) - 1
              // intact. Its magnitude cannot be printed as a signed decimal
              // literal, and a sum outside int64_t must never wrap.
              int64_t tot;
              if (__builtin_add_overflow(off1, off2, &tot) || tot == INT64_MIN ||
                  (next < code.n && (code.p[next] == '*' || code.p[next] == '/' || code.p[next] == '%'))) {
                sb.push_ch(a, code.p[i++]);
                continue;
              }
              sb.push_str(a, b);
              if (tot > 0) {
                sb.push_c(a, " + ");
                sb.push_str(a, format_i64_dec(a, tot));
              } else if (tot < 0) {
                sb.push_c(a, " - ");
                sb.push_str(a, format_i64_dec(a, -tot));
              }
              i = c2e;
              changed = true;
              continue;
            }
          }
        }
      }
    }
    sb.push_ch(a, code.p[i++]);
  }
  if (!changed) return false;
  *out_rewritten = sb.view();
  return true;
}

bool match_reg_eq_base_chain(Str code, bool has_x29, Str* out_reg, Str* out_base, int64_t* out_off) {
  // ^([A-Za-z_]\w*)\s*=\s*(sp|x29)(CHAIN)?;$
  Str dst, rhs;
  if (!match_assign_stmt(code, &dst, &rhs)) return false;
  Str s = rhs.trim();
  Str b = {nullptr, 0u};
  uint32_t p = 0u;
  if (s.n >= 2u && s.p[0] == 's' && s.p[1] == 'p' && (s.n == 2u || !is_ident_char(s.p[2]))) {
    b = {"sp", 2u};
    p = 2u;
  } else if (has_x29 && s.n >= 3u && bytes_eq(s.p, "x29", 3u) && (s.n == 3u || !is_ident_char(s.p[3]))) {
    b = {"x29", 3u};
    p = 3u;
  } else {
    return false;
  }
  int64_t off = 0;
  if (p < s.n) {
    uint32_t end = p;
    if (!parse_offset_chain_at(s, p, &end, &off) || end != s.n) return false;
  }
  *out_reg = dst;
  *out_base = b;
  *out_off = off;
  return true;
}

bool match_reg_eq_reg_chain(Str code, Str reg, int64_t* out_off) {
  // ^REG\s*=\s*REG(CHAIN);$
  Str val;
  if (!match_def_val(code, reg, &val)) return false;
  if (val.n <= reg.n || !bytes_eq(val.p, reg.p, reg.n)) return false;
  if (is_ident_char(val.p[reg.n])) return false;
  uint32_t end = reg.n;
  int64_t off = 0;
  if (!parse_offset_chain_at(val, reg.n, &end, &off) || end != val.n) return false;
  *out_off = off;
  return true;
}

// ---------------------------------------------------------------------------
// 6. dropStackProtector (Patterns A, B, C, D, E + prologue canary store drop)
// ---------------------------------------------------------------------------

struct DropLiveRec {
  uint32_t orig_idx;
  Str      code;
  uint16_t indent;
};

struct SlotKey {
  Str     base;
  int64_t off;
};

struct ChkLabelInfo {
  Str      label;
  uint32_t label_idx;
  uint32_t end_idx;
};

static bool is_chk_fail_call(Str code) {
  // ^(?:(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*|return\s+(?:\([^;()]*\)\s*)?))?__stack_chk_fail\s*\([^;]*\);$
  Str s = code.trim();
  if (s.n < 19u || s.p[s.n - 1u] != ';' || s.p[s.n - 2u] != ')') return false;
  uint32_t p = 0u;
  if (!s.starts_with_c("__stack_chk_fail")) {
    if (starts_with_kw(s, "return", 6u) && s.n > 6u && is_ws(s.p[6])) {
      p = 6u;
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p < s.n && s.p[p] == '(') {
        uint32_t q = p + 1u;
        while (q < s.n && s.p[q] != ';' && s.p[q] != '(' && s.p[q] != ')') ++q;
        if (q < s.n && s.p[q] == ')') {
          p = q + 1u;
          while (p < s.n && is_ws(s.p[p])) ++p;
        }
      }
    } else {
      if (!is_ident_start(s.p[0])) return false;
      while (p < s.n && is_ident_char(s.p[p])) ++p;
      while (p < s.n && is_ws(s.p[p])) ++p;
      if (p >= s.n || s.p[p] != '=') return false;
      ++p;
      while (p < s.n && is_ws(s.p[p])) ++p;
    }
  }
  if (p + 16u >= s.n || !bytes_eq(s.p + p, "__stack_chk_fail", 16u)) return false;
  p += 16u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != '(') return false;
  for (uint32_t k = p + 1u; k < s.n - 2u; ++k) {
    if (s.p[k] == ';') return false;
  }
  return p <= s.n - 3u;
}

static bool is_spill_before_chk(Str code) {
  // ^\*\([^=]*\)\s*=\s*x(?:19|2\d)\s*;$
  Str s = code.trim();
  if (s.n < 8u || s.p[0] != '*' || s.p[1] != '(' || s.p[s.n - 1u] != ';') return false;
  int32_t eq = s.find_char('=');
  if (eq < 3) return false;
  // Check ')' before '='
  int32_t p = eq - 1;
  while (p >= 0 && is_ws(s.p[p])) --p;
  if (p < 2 || s.p[p] != ')') return false;
  Str rhs = s.slice(static_cast<uint32_t>(eq) + 1u, s.n - 1u).trim();
  if (rhs.n != 3u || rhs.p[0] != 'x') return false;
  return (rhs.p[1] == '1' && rhs.p[2] == '9') ||
         (rhs.p[1] == '2' && rhs.p[2] >= '0' && rhs.p[2] <= '9');
}

static bool is_after_chk_dead(Str code) {
  // ^(?:\(void\)\s*\([^;]*\)|return(?:\s+[^;]+)?|goto\s+[A-Za-z_]\w*)\s*;$
  Str s = code.trim();
  if (s.n < 2u || s.p[s.n - 1u] != ';') return false;
  Str body = s.slice(0u, s.n - 1u).trim();
  if (body.find_char(';') >= 0) return false;
  if (body.starts_with_c("(void)")) {
    Str r = body.slice(6u, body.n).trim();
    return r.n >= 2u && r.p[0] == '(' && r.p[r.n - 1u] == ')';
  }
  if (body.eq_c("return") || (body.starts_with_c("return") && body.n > 6u && is_ws(body.p[6]))) return true;
  if (starts_with_kw(body, "goto", 4u)) {
    Str tgt = body.slice(4u, body.n).trim();
    return is_plain_ident(tgt);
  }
  return false;
}

static bool match_canary_load(Str code, Str* out_reg, Str* out_base, int64_t* out_off) {
  // ^([A-Za-z_]\w*)\s*=\s*\*\(uint64\s*\*\)\s*(?:\(\(uintptr_t\)\((sp|x29)\)\s*\+\s*LIT\)|\(uintptr_t\)(sp|x29));$
  Str dst, rhs;
  if (!match_assign_stmt(code, &dst, &rhs)) return false;
  rhs = rhs.trim();
  if (!rhs.starts_with_c("*(uint64")) return false;
  uint32_t p = 8u;
  while (p < rhs.n && is_ws(rhs.p[p])) ++p;
  if (p + 2u > rhs.n || rhs.p[p] != '*' || rhs.p[p + 1u] != ')') return false;
  p += 2u;
  while (p < rhs.n && is_ws(rhs.p[p])) ++p;
  if (p >= rhs.n) return false;
  if (rhs.p[p] == '(' && p + 1u < rhs.n && rhs.p[p + 1u] == '(') {
    uint32_t au = 0u;
    if (!match_uintptr_t_cast(rhs, p + 1u, &au)) return false;
    p = au;
    if (p >= rhs.n || rhs.p[p] != '(') return false;
    ++p;
    Str base = {nullptr, 0u};
    if (p + 2u < rhs.n && rhs.p[p] == 's' && rhs.p[p + 1u] == 'p' && rhs.p[p + 2u] == ')') {
      base = {"sp", 2u}; p += 3u;
    } else if (p + 3u < rhs.n && bytes_eq(rhs.p + p, "x29)", 4u)) {
      base = {"x29", 3u}; p += 4u;
    } else return false;
    while (p < rhs.n && is_ws(rhs.p[p])) ++p;
    if (p >= rhs.n || rhs.p[p] != '+') return false;
    ++p;
    while (p < rhs.n && is_ws(rhs.p[p])) ++p;
    uint32_t end = 0u;
    int64_t off = 0;
    if (!parse_lit_token(rhs, p, &end, &off)) return false;
    if (end + 1u != rhs.n || rhs.p[end] != ')') return false;
    *out_reg = dst; *out_base = base; *out_off = off;
    return true;
  } else {
    uint32_t au = 0u;
    if (!match_uintptr_t_cast(rhs, p, &au)) return false;
    Str rest = rhs.slice(au, rhs.n);
    if (rest.eq_c("sp") || rest.eq_c("x29")) {
      *out_reg = dst; *out_base = rest; *out_off = 0;
      return true;
    }
  }
  return false;
}

static bool match_canary_store(Str code, Str* out_base, int64_t* out_off) {
  // ^\*\(uint64\s*\*\)\s*(?:\(\(uintptr_t\)\((sp|x29)\)\s*\+\s*LIT\)|\(uintptr_t\)(sp|x29))\s*=\s*[A-Za-z_]\w*;$
  Str s = code.trim();
  if (!s.starts_with_c("*(uint64") || s.p[s.n - 1u] != ';') return false;
  uint32_t p = 8u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p + 2u > s.n || s.p[p] != '*' || s.p[p + 1u] != ')') return false;
  p += 2u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  Str base = {nullptr, 0u};
  int64_t off = 0;
  if (p + 1u < s.n && s.p[p] == '(' && s.p[p + 1u] == '(') {
    uint32_t au = 0u;
    if (!match_uintptr_t_cast(s, p + 1u, &au)) return false;
    p = au;
    if (p >= s.n || s.p[p] != '(') return false;
    ++p;
    if (p + 2u < s.n && s.p[p] == 's' && s.p[p + 1u] == 'p' && s.p[p + 2u] == ')') {
      base = {"sp", 2u}; p += 3u;
    } else if (p + 3u < s.n && bytes_eq(s.p + p, "x29)", 4u)) {
      base = {"x29", 3u}; p += 4u;
    } else return false;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || s.p[p] != '+') return false;
    ++p;
    while (p < s.n && is_ws(s.p[p])) ++p;
    uint32_t end = 0u;
    if (!parse_lit_token(s, p, &end, &off)) return false;
    if (end >= s.n || s.p[end] != ')') return false;
    p = end + 1u;
  } else {
    uint32_t au = 0u;
    if (!match_uintptr_t_cast(s, p, &au)) return false;
    p = au;
    if (p + 2u <= s.n && s.p[p] == 's' && s.p[p + 1u] == 'p' && (p + 2u == s.n || !is_ident_char(s.p[p + 2u]))) {
      base = {"sp", 2u}; p += 2u;
    } else if (p + 3u <= s.n && bytes_eq(s.p + p, "x29", 3u) && (p + 3u == s.n || !is_ident_char(s.p[p + 3u]))) {
      base = {"x29", 3u}; p += 3u;
    } else return false;
  }
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != '=') return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  Str rhs = s.slice(p, s.n - 1u).trim();
  if (!is_plain_ident(rhs)) return false;
  *out_base = base;
  *out_off = off;
  return true;
}

// Parse canary condition inside if (...)
// want_eq: true for ==, false for !=
// suffix_mode: 0 = " {", 1 = "", 2 = " goto L;"
static bool match_canary_if(Str code, bool want_eq, uint32_t suffix_mode,
                            Str out_cands[2], uint32_t* out_cand_cnt, Str* out_goto_lbl) {
  if (!starts_with_kw(code, "if", 2u)) return false;
  uint32_t p = 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  // Find matching ')' for the if condition
  int32_t d = 0;
  int32_t close = -1;
  for (uint32_t i = p; i < code.n; ++i) {
    if (code.p[i] == '(') ++d;
    else if (code.p[i] == ')') {
      --d;
      if (d == 0) { close = static_cast<int32_t>(i); break; }
    }
  }
  if (close < 0) return false;
  Str tail = code.slice(static_cast<uint32_t>(close) + 1u, code.n).trim();
  if (suffix_mode == 0u) {
    if (!tail.eq_c("{")) return false;
  } else if (suffix_mode == 1u) {
    if (!tail.empty()) return false;
  } else {
    if (!starts_with_kw(tail, "goto", 4u) || tail.p[tail.n - 1u] != ';') return false;
    Str lbl = tail.slice(4u, tail.n - 1u).trim();
    if (!is_plain_ident(lbl)) return false;
    if (out_goto_lbl) *out_goto_lbl = lbl;
  }

  Str cond = code.slice(p + 1u, static_cast<uint32_t>(close)).trim();
  const char* op_str = want_eq ? "==" : "!=";
  *out_cand_cnt = 0u;

  // Form 1: (A [-^] B) op 0
  if (!cond.empty() && cond.p[0] == '(') {
    int32_t cp = cond.find_char(')', 1u);
    if (cp > 1) {
      Str inside = cond.slice(1u, static_cast<uint32_t>(cp)).trim();
      Str after = cond.slice(static_cast<uint32_t>(cp) + 1u, cond.n).trim();
      if (after.starts_with_c(op_str)) {
        Str z = after.slice(2u, after.n).trim();
        if (z.eq_c("0")) {
          uint32_t q = 0u;
          if (!inside.empty() && is_ident_start(inside.p[q])) {
            while (q < inside.n && is_ident_char(inside.p[q])) ++q;
            Str a = inside.slice(0u, q);
            while (q < inside.n && is_ws(inside.p[q])) ++q;
            if (q < inside.n && (inside.p[q] == '-' || inside.p[q] == '^')) {
              ++q;
              while (q < inside.n && is_ws(inside.p[q])) ++q;
              Str b = inside.slice(q, inside.n);
              if (is_plain_ident(b)) {
                out_cands[(*out_cand_cnt)++] = a;
                out_cands[(*out_cand_cnt)++] = b;
                return true;
              }
            }
          }
        }
      }
    }
  }

  // Form 2: A op (0 | B)
  if (!cond.empty() && is_ident_start(cond.p[0])) {
    uint32_t q = 1u;
    while (q < cond.n && is_ident_char(cond.p[q])) ++q;
    Str a = cond.slice(0u, q);
    while (q < cond.n && is_ws(cond.p[q])) ++q;
    if (q + 2u <= cond.n && bytes_eq(cond.p + q, op_str, 2u)) {
      Str b = cond.slice(q + 2u, cond.n).trim();
      if (b.eq_c("0")) {
        out_cands[(*out_cand_cnt)++] = a;
        return true;
      }
      if (is_plain_ident(b)) {
        out_cands[(*out_cand_cnt)++] = a;
        out_cands[(*out_cand_cnt)++] = b;
        return true;
      }
    }
  }
  return false;
}

static bool is_reg_live_after_drop(const AVec<DropLiveRec>& live, uint32_t from, Str reg, const uint8_t* drop) {
  for (uint32_t k = from; k < live.len; ++k) {
    if (drop[k]) continue;
    if (!has_ident_word(live[k].code, reg)) continue;
    Str val;
    if (match_def_val(live[k].code, reg, &val)) {
      return has_ident_word(val, reg);
    }
    return true;
  }
  return false;
}

static bool slot_ref_matches_local(Str code, Str base, int64_t off) {
  for (uint32_t i = 0u; i < code.n; ++i) {
    if (code.p[i] == '(') {
      // ((uintptr_t)(base) + LIT)
      uint32_t au = 0u;
      if (i + 1u < code.n && match_uintptr_t_cast(code, i + 1u, &au)) {
        uint32_t p = au;
        while (p < code.n && is_ws(code.p[p])) ++p;
        if (p < code.n && code.p[p] == '(') {
          ++p;
          while (p < code.n && is_ws(code.p[p])) ++p;
          if (p + base.n <= code.n && bytes_eq(code.p + p, base.p, base.n) &&
              (p + base.n == code.n || !is_ident_char(code.p[p + base.n]))) {
            p += base.n;
            while (p < code.n && is_ws(code.p[p])) ++p;
            if (p < code.n && code.p[p] == ')') {
              ++p;
              while (p < code.n && is_ws(code.p[p])) ++p;
              if (p < code.n && code.p[p] == '+') {
                ++p;
                while (p < code.n && is_ws(code.p[p])) ++p;
                uint32_t end = 0u;
                int64_t v = 0;
                if (parse_lit_token(code, p, &end, &v)) {
                  while (end < code.n && is_ws(code.p[end])) ++end;
                  if (end < code.n && code.p[end] == ')' && v == off) return true;
                }
              }
            }
          }
        }
      }
      // (uintptr_t)base\b(?!\s*[-+])
      if (match_uintptr_t_cast(code, i, &au)) {
        uint32_t p = au;
        while (p < code.n && is_ws(code.p[p])) ++p;
        if (p + base.n <= code.n && bytes_eq(code.p + p, base.p, base.n) &&
            (p + base.n == code.n || !is_ident_char(code.p[p + base.n]))) {
          uint32_t q = p + base.n;
          while (q < code.n && is_ws(code.p[q])) ++q;
          if ((q >= code.n || (code.p[q] != '+' && code.p[q] != '-')) && off == 0) return true;
        }
      }
    }
  }
  return false;
}

static bool match_diff_xor_assign(Str code, Str* out_dst, Str* out_a, Str* out_b) {
  // ^([A-Za-z_]\w*)\s*=\s*(?:\([^()]*\)\s*)*\(?\s*([A-Za-z_]\w*)\s*[-^]\s*([A-Za-z_]\w*)\s*\)?;$
  Str dst, rhs;
  if (!match_assign_stmt(code, &dst, &rhs)) return false;
  Str s = rhs.trim();
  uint32_t p = 0u;
  while (p < s.n && s.p[p] == '(') {
    int32_t cp = s.find_char(')', p + 1u);
    if (cp < 0) break;
    bool no_open = true;
    for (uint32_t k = p + 1u; k < static_cast<uint32_t>(cp); ++k) if (s.p[k] == '(') { no_open = false; break; }
    if (!no_open) break;
    uint32_t np = static_cast<uint32_t>(cp) + 1u;
    while (np < s.n && is_ws(s.p[np])) ++np;
    if (np >= s.n) break;
    p = np;
  }
  bool had_p = false;
  if (p < s.n && s.p[p] == '(') { had_p = true; ++p; while (p < s.n && is_ws(s.p[p])) ++p; }
  if (p >= s.n || !is_ident_start(s.p[p])) return false;
  uint32_t as = p;
  while (p < s.n && is_ident_char(s.p[p])) ++p;
  Str a = s.slice(as, p);
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || (s.p[p] != '-' && s.p[p] != '^')) return false;
  ++p;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || !is_ident_start(s.p[p])) return false;
  uint32_t bs = p;
  while (p < s.n && is_ident_char(s.p[p])) ++p;
  Str b = s.slice(bs, p);
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (had_p && p < s.n && s.p[p] == ')') { ++p; while (p < s.n && is_ws(s.p[p])) ++p; }
  if (p != s.n) return false;
  *out_dst = dst; *out_a = a; *out_b = b;
  return true;
}

static void collect_canary_prefix(VolatileArena& arena, const AVec<DropLiveRec>& live,
                                  uint32_t branch_idx, const Str cands[2], uint32_t cand_cnt,
                                  uint32_t after_idx, uint8_t* drop, AVec<SlotKey>& slot_keys) {
  AVec<Str> targets;
  for (uint32_t c = 0u; c < cand_cnt; ++c) {
    bool dup = false;
    for (uint32_t j = 0u; j < targets.len; ++j) if (targets[j].eq(cands[c])) { dup = true; break; }
    if (!dup) targets.push(arena, cands[c]);
  }
  uint16_t base_ind = live[branch_idx].indent;
  int32_t lo = static_cast<int32_t>(branch_idx) - 12;
  if (lo < 0) lo = 0;
  for (int32_t k = static_cast<int32_t>(branch_idx) - 1; k >= lo && targets.len > 0u; --k) {
    uint32_t uk = static_cast<uint32_t>(k);
    if (drop[uk]) continue;
    const DropLiveRec& r = live[uk];
    if (r.indent != base_ind) break;
    if (is_ctrl_or_label(r.code) || starts_with_kw(r.code, "return", 6u) ||
        starts_with_kw(r.code, "break", 5u) || starts_with_kw(r.code, "continue", 8u)) break;

    auto has_target = [&](Str t) -> int32_t {
      for (uint32_t j = 0u; j < targets.len; ++j) if (targets[j].eq(t)) return static_cast<int32_t>(j);
      return -1;
    };
    auto del_target = [&](int32_t ti) {
      targets[static_cast<uint32_t>(ti)] = targets[targets.len - 1u];
      --targets.len;
    };
    auto add_target = [&](Str t) {
      if (has_target(t) < 0) targets.push(arena, t);
    };

    Str lreg, lbase;
    int64_t loff = 0;
    if (match_canary_load(r.code, &lreg, &lbase, &loff)) {
      int32_t ti = has_target(lreg);
      if (ti >= 0) {
        bool sdup = false;
        for (uint32_t j = 0u; j < slot_keys.len; ++j) {
          if (slot_keys[j].base.eq(lbase) && slot_keys[j].off == loff) { sdup = true; break; }
        }
        if (!sdup) slot_keys.push(arena, SlotKey{lbase, loff});
        if (!is_reg_live_after_drop(live, after_idx, lreg, drop)) drop[uk] = 1u;
        del_target(ti);
        continue;
      }
    }
    Str ddst, da, db;
    if (match_diff_xor_assign(r.code, &ddst, &da, &db)) {
      int32_t ti = has_target(ddst);
      if (ti >= 0) {
        if (!is_reg_live_after_drop(live, after_idx, ddst, drop)) drop[uk] = 1u;
        del_target(ti);
        add_target(da);
        add_target(db);
        continue;
      }
    }
  }
}

static bool match_goto_only(Str code, Str* out_lbl) {
  Str s = code.trim();
  if (!starts_with_kw(s, "goto", 4u) || s.p[s.n - 1u] != ';') return false;
  Str lbl = s.slice(4u, s.n - 1u).trim();
  if (!is_plain_ident(lbl)) return false;
  *out_lbl = lbl;
  return true;
}

static bool has_goto_to_label(Str code, Str lbl) {
  // \bgoto\s+lbl\b
  for (uint32_t i = 0u; i + 4u < code.n; ++i) {
    if (!bytes_eq(code.p + i, "goto", 4u)) continue;
    if (i > 0u && is_ident_char(code.p[i - 1u])) continue;
    uint32_t p = i + 4u;
    if (p >= code.n || !is_ws(code.p[p])) continue;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p + lbl.n <= code.n && bytes_eq(code.p + p, lbl.p, lbl.n) &&
        (p + lbl.n == code.n || !is_ident_char(code.p[p + lbl.n]))) {
      return true;
    }
  }
  return false;
}

}  // namespace hex_frame

extern "C" {

HEX_WASM_EXPORT("hex_frame_drop_protector")
int32_t hex_frame_drop_protector(const struct HexFrameDropArgs* args) {
  using namespace hex_frame;
  if (!args || !args->out_actions || args->out_actions_cap < args->rec_count) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  if (args->rec_count == 0u) return 0;
  if (!args->recs || (!args->text_buf && args->text_buf_len > 0u)) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }

  VolatileArena arena;
  if (arena.oom) return -static_cast<int32_t>(HEX_ERR_OOM);

  AVec<DropLiveRec> live;
  bool any_chk = false;
  for (uint32_t i = 0u; i < args->rec_count; ++i) {
    const HexFrameInRec& r = args->recs[i];
    if (r.flags & (HEX_FRAME_IN_BLANK | HEX_FRAME_IN_REMOVED)) continue;
    if (r.code_off > args->text_buf_len || r.code_len > args->text_buf_len - r.code_off) {
      return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
    }
    Str c = (r.code_len > 0u) ? Str{args->text_buf + r.code_off, r.code_len} : Str{nullptr, 0u};
    if (!any_chk && c.find_c("__stack_chk_fail") >= 0) any_chk = true;
    if (!live.push(arena, DropLiveRec{i, c, r.indent})) return -static_cast<int32_t>(HEX_ERR_OOM);
  }
  if (!any_chk || live.len == 0u) return 0;

  uint8_t* drop = arena.alloc_zero<uint8_t>(live.len);
  uint8_t* dedent = arena.alloc_zero<uint8_t>(live.len);
  if (!drop || !dedent) return -static_cast<int32_t>(HEX_ERR_OOM);
  AVec<SlotKey> slot_keys;

  auto find_block_end = [&](uint32_t start) -> int32_t {
    uint16_t ind = live[start].indent;
    for (uint32_t k = start + 1u; k < live.len; ++k) {
      if (live[k].indent < ind) return -1;
      if (live[k].indent == ind) return live[k].code.eq_c("}") ? static_cast<int32_t>(k) : -1;
    }
    return -1;
  };

  // Patterns A, B, C
  for (uint32_t i = 0u; i < live.len; ++i) {
    if (drop[i]) continue;
    const DropLiveRec& h = live[i];
    if (!starts_with_kw(h.code, "if", 2u)) continue;

    Str cands[2];
    uint32_t cand_cnt = 0u;

    // Pattern A: if (<cond !=>) { [spill]* __stack_chk_fail [dead]* }
    if (match_canary_if(h.code, false, 0u, cands, &cand_cnt, nullptr)) {
      int32_t end = find_block_end(i);
      if (end > static_cast<int32_t>(i) + 1) {
        uint32_t uend = static_cast<uint32_t>(end);
        bool saw_fail = false;
        bool clean = true;
        for (uint32_t k = i + 1u; k < uend; ++k) {
          if (live[k].indent != h.indent + 1u) { clean = false; break; }
          if (!saw_fail) {
            if (is_chk_fail_call(live[k].code)) saw_fail = true;
            else if (!is_spill_before_chk(live[k].code)) { clean = false; break; }
          } else {
            if (!is_after_chk_dead(live[k].code)) { clean = false; break; }
          }
        }
        if (clean && saw_fail) {
          for (uint32_t k = i; k <= uend; ++k) drop[k] = 1u;
          collect_canary_prefix(arena, live, i, cands, cand_cnt, uend + 1u, drop, slot_keys);
          continue;
        }
      }
    }

    // Pattern B: braceless if (<cond !=>) \n __stack_chk_fail();
    if (match_canary_if(h.code, false, 1u, cands, &cand_cnt, nullptr) &&
        i + 1u < live.len && live[i + 1u].indent == h.indent + 1u &&
        is_chk_fail_call(live[i + 1u].code)) {
      drop[i] = 1u;
      drop[i + 1u] = 1u;
      collect_canary_prefix(arena, live, i, cands, cand_cnt, i + 2u, drop, slot_keys);
      continue;
    }

    // Pattern C: if (<cond ==>) { epilogue } [spill]* __stack_chk_fail [dead]*
    if (match_canary_if(h.code, true, 0u, cands, &cand_cnt, nullptr)) {
      int32_t end = find_block_end(i);
      if (end > static_cast<int32_t>(i) + 1) {
        uint32_t uend = static_cast<uint32_t>(end);
        uint32_t k = uend + 1u;
        while (k < live.len && live[k].indent == h.indent && is_spill_before_chk(live[k].code)) ++k;
        if (k < live.len && live[k].indent == h.indent && is_chk_fail_call(live[k].code)) {
          uint32_t fail_end = k;
          while (fail_end + 1u < live.len && live[fail_end + 1u].indent == h.indent &&
                 is_after_chk_dead(live[fail_end + 1u].code)) {
            ++fail_end;
          }
          bool at_block_end = (fail_end + 1u >= live.len) ||
                              (live[fail_end + 1u].indent < h.indent) ||
                              (live[fail_end + 1u].indent == h.indent && live[fail_end + 1u].code.eq_c("}"));
          if (at_block_end) {
            drop[i] = 1u;
            drop[uend] = 1u;
            for (uint32_t m = uend + 1u; m <= fail_end; ++m) drop[m] = 1u;
            for (uint32_t m = i + 1u; m < uend; ++m) dedent[m] = 1u;
            collect_canary_prefix(arena, live, i, cands, cand_cnt, i + 1u, drop, slot_keys);
            continue;
          }
        }
      }
    }
  }

  // Pattern D: goto L_chk; -> L_chk: __stack_chk_fail()
  AVec<ChkLabelInfo> chk_labels;
  for (uint32_t i = 0u; i < live.len; ++i) {
    if (drop[i] || !is_label_only(live[i].code)) continue;
    Str lbl = live[i].code.slice(0u, live[i].code.n - 1u);
    uint32_t k = i + 1u;
    if (k >= live.len) continue;
    uint16_t li = live[i].indent;
    if (live[k].indent != li && live[k].indent != li + 1u) continue;
    uint16_t bi = live[k].indent;
    while (k < live.len && live[k].indent == bi && is_spill_before_chk(live[k].code)) ++k;
    if (k < live.len && live[k].indent == bi && is_chk_fail_call(live[k].code)) {
      uint32_t fail_end = k;
      while (fail_end + 1u < live.len && live[fail_end + 1u].indent == bi &&
             is_after_chk_dead(live[fail_end + 1u].code)) {
        ++fail_end;
      }
      chk_labels.push(arena, ChkLabelInfo{lbl, i, fail_end});
    }
  }
  auto has_chk_lbl = [&](Str lbl) -> bool {
    for (uint32_t j = 0u; j < chk_labels.len; ++j) if (chk_labels[j].label.eq(lbl)) return true;
    return false;
  };
  if (chk_labels.len > 0u) {
    for (uint32_t i = 0u; i < live.len; ++i) {
      if (drop[i] || !starts_with_kw(live[i].code, "if", 2u)) continue;
      Str cands[2];
      uint32_t cand_cnt = 0u;
      Str tgt;
      if (match_canary_if(live[i].code, false, 2u, cands, &cand_cnt, &tgt) && has_chk_lbl(tgt)) {
        drop[i] = 1u;
        collect_canary_prefix(arena, live, i, cands, cand_cnt, i + 1u, drop, slot_keys);
        continue;
      }
      if (match_canary_if(live[i].code, false, 1u, cands, &cand_cnt, nullptr) &&
          i + 1u < live.len && live[i + 1u].indent == live[i].indent + 1u &&
          match_goto_only(live[i + 1u].code, &tgt) && has_chk_lbl(tgt)) {
        drop[i] = 1u;
        drop[i + 1u] = 1u;
        collect_canary_prefix(arena, live, i, cands, cand_cnt, i + 2u, drop, slot_keys);
        continue;
      }
      if (match_canary_if(live[i].code, true, 1u, cands, &cand_cnt, nullptr) &&
          i + 2u < live.len && live[i + 1u].indent == live[i].indent + 1u &&
          is_return_prefix(live[i + 1u].code) && is_label_only(live[i + 2u].code)) {
        Str l2 = live[i + 2u].code.slice(0u, live[i + 2u].code.n - 1u);
        if (has_chk_lbl(l2)) {
          drop[i] = 1u;
          dedent[i + 1u] = 1u;
          collect_canary_prefix(arena, live, i, cands, cand_cnt, i + 1u, drop, slot_keys);
          continue;
        }
      }
    }
    for (uint32_t ci = 0u; ci < chk_labels.len; ++ci) {
      const ChkLabelInfo& info = chk_labels[ci];
      bool still_ref = false;
      for (uint32_t k = 0u; k < live.len; ++k) {
        if (!drop[k] && has_goto_to_label(live[k].code, info.label)) { still_ref = true; break; }
      }
      if (still_ref) continue;
      int32_t prev = static_cast<int32_t>(info.label_idx) - 1;
      while (prev >= 0 && drop[static_cast<uint32_t>(prev)]) --prev;
      if (prev < 0 || is_return_prefix(live[static_cast<uint32_t>(prev)].code) ||
          starts_with_kw(live[static_cast<uint32_t>(prev)].code, "goto", 4u)) {
        for (uint32_t k = info.label_idx; k <= info.end_idx; ++k) drop[k] = 1u;
      }
    }
  }

  // Pattern E: tail __stack_chk_fail reached by fallthrough from multiple branches
  int32_t tail_chk_idx = -1;
  for (int32_t k = static_cast<int32_t>(live.len) - 1; k >= 0; --k) {
    uint32_t uk = static_cast<uint32_t>(k);
    if (drop[uk]) continue;
    if (is_after_chk_dead(live[uk].code)) continue;
    if (is_chk_fail_call(live[uk].code)) tail_chk_idx = k;
    break;
  }
  if (tail_chk_idx > 0) {
    uint16_t chk_ind = live[static_cast<uint32_t>(tail_chk_idx)].indent;
    struct EqMatch {
      uint32_t i;
      uint32_t end;
      bool     is_block;
      Str      cands[2];
      uint32_t cand_cnt;
    };
    AVec<EqMatch> eq_matches;
    for (uint32_t i = 0u; i < static_cast<uint32_t>(tail_chk_idx); ++i) {
      if (drop[i]) continue;
      const DropLiveRec& h = live[i];
      if (h.indent <= chk_ind || !starts_with_kw(h.code, "if", 2u)) continue;
      Str cands[2];
      uint32_t cand_cnt = 0u;
      if (match_canary_if(h.code, true, 0u, cands, &cand_cnt, nullptr)) {
        int32_t end = find_block_end(i);
        if (end > static_cast<int32_t>(i) + 1 && end < tail_chk_idx) {
          uint32_t uend = static_cast<uint32_t>(end);
          uint32_t nxt = uend + 1u;
          while (nxt < static_cast<uint32_t>(tail_chk_idx) && drop[nxt]) ++nxt;
          if (nxt < static_cast<uint32_t>(tail_chk_idx) &&
              live[nxt].indent == h.indent - 1u && live[nxt].code.eq_c("}")) {
            eq_matches.push(arena, EqMatch{i, uend, true, {cands[0], cands[1]}, cand_cnt});
          }
        }
      } else if (match_canary_if(h.code, true, 1u, cands, &cand_cnt, nullptr) &&
                 i + 1u < static_cast<uint32_t>(tail_chk_idx) &&
                 live[i + 1u].indent == h.indent + 1u &&
                 is_return_prefix(live[i + 1u].code)) {
        uint32_t nxt = i + 2u;
        while (nxt < static_cast<uint32_t>(tail_chk_idx) && drop[nxt]) ++nxt;
        if (nxt < static_cast<uint32_t>(tail_chk_idx) &&
            live[nxt].indent == h.indent - 1u && live[nxt].code.eq_c("}")) {
          eq_matches.push(arena, EqMatch{i, i + 1u, false, {cands[0], cands[1]}, cand_cnt});
        }
      }
    }
    if (eq_matches.len > 0u) {
      uint32_t last_end = eq_matches[eq_matches.len - 1u].end;
      int32_t prev_b = tail_chk_idx - 1;
      while (prev_b >= 0 && (drop[static_cast<uint32_t>(prev_b)] ||
             (live[static_cast<uint32_t>(prev_b)].indent == chk_ind &&
              is_spill_before_chk(live[static_cast<uint32_t>(prev_b)].code)))) {
        --prev_b;
      }
      if (prev_b > static_cast<int32_t>(last_end) &&
          live[static_cast<uint32_t>(prev_b)].indent == chk_ind &&
          live[static_cast<uint32_t>(prev_b)].code.eq_c("}")) {
        for (uint32_t mi = 0u; mi < eq_matches.len; ++mi) {
          const EqMatch& m = eq_matches[mi];
          drop[m.i] = 1u;
          if (m.is_block) {
            drop[m.end] = 1u;
            for (uint32_t k = m.i + 1u; k < m.end; ++k) dedent[k] = 1u;
          } else {
            dedent[m.end] = 1u;
          }
          collect_canary_prefix(arena, live, m.i, m.cands, m.cand_cnt, m.i + 1u, drop, slot_keys);
        }
        for (uint32_t k = static_cast<uint32_t>(prev_b) + 1u; k < live.len; ++k) {
          if (live[k].indent == chk_ind &&
              (k == static_cast<uint32_t>(tail_chk_idx) || is_spill_before_chk(live[k].code) ||
               is_after_chk_dead(live[k].code))) {
            drop[k] = 1u;
          }
        }
      }
    }
  }

  if (arena.oom) return -static_cast<int32_t>(HEX_ERR_OOM);

  bool any_dropped = false;
  for (uint32_t k = 0u; k < live.len; ++k) if (drop[k]) { any_dropped = true; break; }
  if (!any_dropped) return 0;

  // Drop prologue canary store if unique remaining reference at top indent
  uint16_t top_ind = live[0].indent;
  for (uint32_t si = 0u; si < slot_keys.len; ++si) {
    const SlotKey& sk = slot_keys[si];
    uint32_t use_cnt = 0u;
    uint32_t use_idx = 0u;
    for (uint32_t k = 0u; k < live.len; ++k) {
      if (drop[k]) continue;
      if (slot_ref_matches_local(live[k].code, sk.base, sk.off)) {
        ++use_cnt;
        use_idx = k;
        if (use_cnt > 1u) break;
      }
    }
    if (use_cnt == 1u && live[use_idx].indent == top_ind) {
      Str sb;
      int64_t so = 0;
      if (match_canary_store(live[use_idx].code, &sb, &so) && sb.eq(sk.base) && so == sk.off) {
        drop[use_idx] = 1u;
      }
    }
  }

  for (uint32_t i = 0u; i < args->rec_count; ++i) args->out_actions[i] = HEX_FRAME_ACT_KEEP;
  for (uint32_t k = 0u; k < live.len; ++k) {
    if (drop[k]) args->out_actions[live[k].orig_idx] = HEX_FRAME_ACT_DROP;
    else if (dedent[k]) args->out_actions[live[k].orig_idx] = HEX_FRAME_ACT_DEDENT;
  }
  return 1;
}

}  // extern "C"
