#include "ida_style_common.hpp"
#include "ida_message_send.hpp"

namespace hex_style {

// ============================================================================
// Local Pattern & Token Helpers (1:1 parity with js/decompiler/ida-style.js)
// ============================================================================

static inline bool starts_with_kw(Str s, const char* kw, uint32_t kwn) {
  return s.n >= kwn && bytes_eq(s.p, kw, kwn) &&
         (s.n == kwn || !is_word(s.p[kwn]));
}

static inline bool is_term_stmt(Str code) {
  if (starts_with_kw(code, "return", 6u) || starts_with_kw(code, "goto", 4u)) {
    return true;
  }
  if (starts_with_kw(code, "break", 5u)) {
    uint32_t p = 5u;
    while (p < code.n && is_ws(code.p[p])) ++p;
    return p < code.n && code.p[p] == ';';
  }
  if (starts_with_kw(code, "continue", 8u)) {
    uint32_t p = 8u;
    while (p < code.n && is_ws(code.p[p])) ++p;
    return p < code.n && code.p[p] == ';';
  }
  return false;
}

static inline bool is_ends_flow_stmt(Str code) {
  if (starts_with_kw(code, "return", 6u) || starts_with_kw(code, "goto", 4u)) {
    return true;
  }
  if (starts_with_kw(code, "continue", 8u)) {
    uint32_t p = 8u;
    while (p < code.n && is_ws(code.p[p])) ++p;
    return p < code.n && code.p[p] == ';';
  }
  return false;
}

// /^\}\s*else\s*\{$/
static inline bool is_close_else_open(Str code) {
  if (code.n < 6u || code.p[0] != '}' || code.p[code.n - 1u] != '{') return false;
  uint32_t p = 1u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 4u >= code.n || !bytes_eq(code.p + p, "else", 4u)) return false;
  p += 4u;
  if (p < code.n && is_word(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return p + 1u == code.n && code.p[p] == '{';
}

// /^\}\s*else\b/
static inline bool is_close_else_prefix(Str code) {
  if (code.n < 5u || code.p[0] != '}') return false;
  uint32_t p = 1u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return starts_with_kw(code.slice(p, code.n), "else", 4u);
}

// /^if\s*\((.*)\)\s*\{$/ (when allow_empty == false, requires non-empty cond)
static inline bool match_if_open(Str code, Str* out_cond, bool allow_empty) {
  if (!starts_with_kw(code, "if", 2u) || code.n < 5u || code.p[code.n - 1u] != '{') return false;
  uint32_t p = 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  uint32_t open = p;
  uint32_t q = code.n - 1u;
  while (q > open && is_ws(code.p[q - 1u])) --q;
  if (q <= open + 1u || code.p[q - 1u] != ')') return false;
  uint32_t close = q - 1u;
  if (!allow_empty && close <= open + 1u) return false;
  if (out_cond) *out_cond = code.slice(open + 1u, close);
  return true;
}

// /^\}\s*else\s+if\s*\((.*)\)\s*\{$/
static inline bool match_close_else_if_open(Str code, Str* out_cond, bool allow_empty) {
  if (code.n < 11u || code.p[0] != '}' || code.p[code.n - 1u] != '{') return false;
  uint32_t p = 1u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 4u >= code.n || !bytes_eq(code.p + p, "else", 4u)) return false;
  p += 4u;
  if (p >= code.n || !is_ws(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (!starts_with_kw(code.slice(p, code.n), "if", 2u)) return false;
  p += 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  uint32_t open = p;
  uint32_t q = code.n - 1u;
  while (q > open && is_ws(code.p[q - 1u])) --q;
  if (q <= open + 1u || code.p[q - 1u] != ')') return false;
  uint32_t close = q - 1u;
  if (!allow_empty && close <= open + 1u) return false;
  if (out_cond) *out_cond = code.slice(open + 1u, close);
  return true;
}

static inline void compact_removed(AVec<StyleRec>& vec) {
  uint32_t w = 0u;
  for (uint32_t i = 0u; i < vec.len; ++i) {
    if (!vec[i].removed()) {
      if (w != i) vec[w] = vec[i];
      ++w;
    }
  }
  vec.len = w;
}

static bool append_rec_lits(StyleCtx& ctx, StyleRec& dst, const StyleRec& src) {
  if (src.lit_count == 0u) return true;
  uint32_t total = static_cast<uint32_t>(dst.lit_count) + static_cast<uint32_t>(src.lit_count);
  if (total > 0xFFFFu) { ctx.oom = true; return false; }
  uint32_t new_start = ctx.lits_pool.len;
  for (uint16_t i = 0u; i < dst.lit_count; ++i) {
    if (!ctx.lits_pool.push(ctx.a, ctx.lits_pool[dst.lit_start + i])) {
      ctx.oom = true;
      return false;
    }
  }
  for (uint16_t i = 0u; i < src.lit_count; ++i) {
    if (!ctx.lits_pool.push(ctx.a, ctx.lits_pool[src.lit_start + i])) {
      ctx.oom = true;
      return false;
    }
  }
  dst.lit_start = new_start;
  dst.lit_count = static_cast<uint16_t>(total);
  return true;
}

// ============================================================================
// Step 2a: flattenElseIf (ida-style.js L1833-1863)
// ============================================================================

static void flatten_else_if(StyleCtx& ctx, AVec<StyleRec>& out) {
  for (uint32_t guard = 0u; guard < 64u; ++guard) {
    bool hit = false;
    for (uint32_t i = 0u; i < out.len; ++i) {
      const StyleRec& h = out[i];
      if (!is_close_else_open(h.code)) continue;
      if (i + 1u >= out.len) continue;
      const StyleRec& inner = out[i + 1u];
      if (inner.indent != h.indent + 1 || !match_if_open(inner.code, nullptr, true)) continue;

      int32_t end = -1;
      for (uint32_t k = i + 2u; k < out.len; ++k) {
        const StyleRec& r = out[k];
        if (r.indent > inner.indent) continue;
        if (r.indent < inner.indent) {
          if (r.code.eq_c("}") && r.indent == h.indent) end = static_cast<int32_t>(k);
          break;
        }
        if (is_close_else_prefix(r.code)) continue;
        if (r.code.eq_c("}")) {
          if (k + 1u < out.len && out[k + 1u].indent == h.indent && out[k + 1u].code.eq_c("}")) {
            end = static_cast<int32_t>(k + 1u);
          }
          break;
        }
        break;
      }
      if (end < 0) continue;

      uint32_t uend = static_cast<uint32_t>(end);
      AVec<StyleRec> next;
      if (!next.reserve(ctx.a, out.len)) { ctx.oom = true; return; }
      for (uint32_t k = 0u; k < i; ++k) {
        if (!next.push(ctx.a, out[k])) { ctx.oom = true; return; }
      }
      for (uint32_t k = i + 1u; k < uend; ++k) {
        StyleRec mr = out[k];
        mr.indent = mr.indent - 1;
        if (k == i + 1u) {
          StrBuf sb;
          if (!sb.push_c(ctx.a, "} else ") || !sb.push_str(ctx.a, mr.code)) {
            ctx.oom = true;
            return;
          }
          mr.code = sb.view();
        }
        if (!next.push(ctx.a, mr)) { ctx.oom = true; return; }
      }
      for (uint32_t k = uend + 1u; k < out.len; ++k) {
        if (!next.push(ctx.a, out[k])) { ctx.oom = true; return; }
      }
      out = next;
      hit = true;
      break;
    }
    if (!hit || ctx.check_oom()) break;
  }
}

// ============================================================================
// Step 2b: chainsToSwitch (ida-style.js L1866-1928)
// ============================================================================

// Strip /^\(\s*(?:unsigned\s+)?(?:int|__int\d+)\s*\)/
static Str strip_leading_int_cast(Str s) {
  if (s.n < 5u || s.p[0] != '(') return s;
  uint32_t p = 1u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (starts_with_kw(s.slice(p, s.n), "unsigned", 8u)) {
    p += 8u;
    if (p >= s.n || !is_ws(s.p[p])) return s;
    while (p < s.n && is_ws(s.p[p])) ++p;
  }
  if (starts_with_kw(s.slice(p, s.n), "int", 3u)) {
    p += 3u;
  } else if (p + 5u < s.n && bytes_eq(s.p + p, "__int", 5u) && is_digit(s.p[p + 5u])) {
    p += 5u;
    while (p < s.n && is_digit(s.p[p])) ++p;
    if (p < s.n && is_word(s.p[p])) return s;
  } else {
    return s;
  }
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (p >= s.n || s.p[p] != ')') return s;
  return s.slice(p + 1u, s.n);
}

static bool has_call_pattern(Str s) {
  // REG-IDA-MESSAGE-SEND-IS-CALL
  if (hex_ida_msg::has_message_send(s.p, s.n)) return true;
  uint32_t i = 0u;
  while (i < s.n) {
    if (is_ident_start(s.p[i])) {
      while (i < s.n && is_word(s.p[i])) ++i;
      uint32_t j = i;
      while (j < s.n && is_ws(s.p[j])) ++j;
      if (j < s.n && s.p[j] == '(') return true;
    } else {
      ++i;
    }
  }
  return false;
}

static bool has_inc_or_dec(Str s) {
  for (uint32_t i = 0u; i + 1u < s.n; ++i) {
    if ((s.p[i] == '+' && s.p[i + 1u] == '+') || (s.p[i] == '-' && s.p[i + 1u] == '-')) return true;
  }
  return false;
}

// Parse `-?(?:0[xX][0-9A-Fa-f]+|\d+)(?:[uU]?[lL]{0,2})`
static bool parse_switch_case_lit(Str rhs, Str& out_val_str, bool& out_neg, uint64_t& out_mag) {
  if (rhs.n == 0u) return false;
  uint32_t p = 0u;
  bool neg = false;
  if (rhs.p[0] == '-') { neg = true; p = 1u; }
  if (p >= rhs.n) return false;

  uint32_t num_end = p;
  uint64_t mag = 0ULL;
  if (p + 2u < rhs.n && rhs.p[p] == '0' && (rhs.p[p + 1u] == 'x' || rhs.p[p + 1u] == 'X') && is_hex(rhs.p[p + 2u])) {
    p += 2u;
    while (p < rhs.n && is_hex(rhs.p[p])) {
      char c = rhs.p[p++];
      uint64_t d = is_digit(c) ? static_cast<uint64_t>(c - '0')
                               : static_cast<uint64_t>((c >= 'a' ? (c - 'a') : (c - 'A')) + 10);
      if (mag > (0xFFFFFFFFFFFFFFFFULL >> 4)) return false;
      mag = (mag << 4) | d;
    }
    num_end = p;
  } else if (is_digit(rhs.p[p])) {
    // B7-002: 010 and 8 are identical C cases. The decimal parser
    // cannot establish uniqueness for octal (test_switch_case_values).
    if (rhs.p[p] == '0' && p + 1u < rhs.n && is_digit(rhs.p[p + 1u])) return false;
    while (p < rhs.n && is_digit(rhs.p[p])) {
      uint64_t d = static_cast<uint64_t>(rhs.p[p++] - '0');
      if (mag > (0xFFFFFFFFFFFFFFFFULL - d) / 10ULL) return false;
      mag = mag * 10ULL + d;
    }
    num_end = p;
  } else {
    return false;
  }

  // Optional [uU]?[lL]{0,2}
  if (p < rhs.n && (rhs.p[p] == 'u' || rhs.p[p] == 'U')) ++p;
  if (p < rhs.n && (rhs.p[p] == 'l' || rhs.p[p] == 'L')) ++p;
  if (p < rhs.n && (rhs.p[p] == 'l' || rhs.p[p] == 'L')) ++p;
  if (p != rhs.n) return false;

  // B7-002 (test_switch_case_values): -1 and 0xFFFFFFFFu are the
  // same case for uint32_t. The promoted subject width is unknown here.
  // Keep the chain unless each value fits int, where conversion to any
  // promoted ARM64 integer type is injective. Negative suffixes can
  // change the comparison itself (e.g. uint32_t x == -1LL).
  if (mag > 0x7FFFFFFFULL || (neg && p != num_end)) return false;
  out_val_str = rhs.slice(0u, num_end);
  out_neg = (mag == 0ULL) ? false : neg;
  out_mag = mag;
  return true;
}

static bool is_bad_switch_body_rec(Str code) {
  if (starts_with_kw(code, "break", 5u)) {
    uint32_t p = 5u;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p + 1u == code.n && code.p[p] == ';') return true;
  }
  if (starts_with_kw(code, "case", 4u) || starts_with_kw(code, "switch", 6u)) return true;
  if (starts_with_kw(code, "default", 7u)) {
    uint32_t p = 7u;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p < code.n && code.p[p] == ':') return true;
  }
  return is_label_code(code);
}

struct SwitchArm {
  bool     is_default;
  Str      value;
  bool     neg;
  uint64_t mag;
  uint32_t body_start;
  uint32_t body_end;
  StyleRec src;
};

static void chains_to_switch(StyleCtx& ctx, AVec<StyleRec>& out, const StrSet& renamed_float_names) {
  for (uint32_t guard = 0u; guard < 64u; ++guard) {
    bool hit = false;
    for (uint32_t i = 0u; i < out.len; ++i) {
      Str head_cond;
      if (!match_if_open(out[i].code, &head_cond, false)) continue;
      int32_t ind = out[i].indent;
      AVec<SwitchArm> arms;
      bool has_default = false;
      SwitchArm default_arm{};
      Str subject = {nullptr, 0u};
      bool ok = true;
      int32_t end = -1;
      bool has_cond = true;
      Str cond = head_cond;
      uint32_t start = i;

      for (;;) {
        Str val_str = {nullptr, 0u};
        bool val_neg = false;
        uint64_t val_mag = 0ULL;
        if (has_cond) {
          Str ct = cond.trim();
          // Find first `==`
          int32_t eq_pos = -1;
          for (uint32_t k = 0u; k + 1u < ct.n; ++k) {
            if (ct.p[k] == '=' && ct.p[k + 1u] == '=') { eq_pos = static_cast<int32_t>(k); break; }
          }
          if (eq_pos <= 0) { ok = false; break; }
          Str lhs_raw = ct.slice(0u, static_cast<uint32_t>(eq_pos));
          Str rhs_raw = ct.slice(static_cast<uint32_t>(eq_pos) + 2u, ct.n).trim_start();
          if (!parse_switch_case_lit(rhs_raw, val_str, val_neg, val_mag)) { ok = false; break; }
          Str lhs_stripped = strip_leading_int_cast(lhs_raw);
          bool bad_op = false;
          for (uint32_t k = 0u; k < lhs_stripped.n; ++k) {
            char ch = lhs_stripped.p[k];
            if (ch == '?' || ch == '&' || ch == '|' || ch == '=' || ch == '<' || ch == '>' || ch == '!') {
              bad_op = true;
              break;
            }
          }
          if (bad_op) { ok = false; break; }
          Str subj = lhs_raw.trim();
          if (subj.n == 0u) { ok = false; break; }
          // Check no float ident or float/double keyword
          StrSet idents;
          if (!collect_idents(ctx.a, subj, idents)) { ctx.oom = true; return; }
          bool has_float = false;
          for (uint32_t k = 0u; k < idents.items.len; ++k) {
            Str id = idents.items[k];
            if (renamed_float_names.has(id) || id.eq_c("float") || id.eq_c("double")) {
              has_float = true;
              break;
            }
          }
          if (has_float) { ok = false; break; }
          if (!c_is_unary_expr(subj) || has_call_pattern(strip_leading_int_cast(subj)) ||
              subj.find_char('*') >= 0 || has_inc_or_dec(subj)) {
            ok = false;
            break;
          }
          if (subject.n == 0u) subject = subj;
          else if (!subject.eq(subj)) { ok = false; break; }
        }

        uint32_t b = start + 1u;
        while (b < out.len && out[b].indent > ind) ++b;
        if (b >= out.len) { ok = false; break; }

        bool bad_body = false;
        for (uint32_t k = start + 1u; k < b; ++k) {
          if (is_bad_switch_body_rec(out[k].code)) { bad_body = true; break; }
        }
        if (bad_body) { ok = false; break; }

        if (has_cond) {
          SwitchArm arm{};
          arm.is_default = false;
          arm.value = val_str;
          arm.neg = val_neg;
          arm.mag = val_mag;
          arm.body_start = start + 1u;
          arm.body_end = b;
          arm.src = out[start];
          if (!arms.push(ctx.a, arm)) { ctx.oom = true; return; }
        } else {
          has_default = true;
          default_arm.is_default = true;
          default_arm.value = {nullptr, 0u};
          default_arm.neg = false;
          default_arm.mag = 0ULL;
          default_arm.body_start = start + 1u;
          default_arm.body_end = b;
          default_arm.src = out[start];
        }

        const StyleRec& closer = out[b];
        Str elif_cond;
        if (closer.indent == ind && match_close_else_if_open(closer.code, &elif_cond, false)) {
          cond = elif_cond;
          has_cond = true;
          start = b;
          continue;
        }
        if (closer.indent == ind && is_close_else_open(closer.code) && has_cond) {
          has_cond = false;
          start = b;
          continue;
        }
        if (closer.indent == ind && closer.code.eq_c("}")) {
          end = static_cast<int32_t>(b);
          break;
        }
        ok = false;
        break;
      }

      if (!ok || end < 0 || arms.len < 3u) continue;

      // Reject duplicate case numeric values
      bool dup = false;
      for (uint32_t a1 = 0u; a1 < arms.len && !dup; ++a1) {
        for (uint32_t a2 = a1 + 1u; a2 < arms.len; ++a2) {
          if (arms[a1].neg == arms[a2].neg && arms[a1].mag == arms[a2].mag) {
            dup = true;
            break;
          }
        }
      }
      if (dup) continue;

      auto mk = [&](const StyleRec& src, int32_t indent, Str code) -> StyleRec {
        StyleRec nr = src;
        nr.indent = indent;
        nr.code = code;
        nr.cmt = {nullptr, 0u};
        nr.set_blank(false);
        nr.set_removed(false);
        nr.rec_id = ctx.next_rec_id++;
        return nr;
      };

      uint32_t uend = static_cast<uint32_t>(end);
      AVec<StyleRec> next;
      if (!next.reserve(ctx.a, out.len + arms.len * 2u + 8u)) { ctx.oom = true; return; }
      for (uint32_t k = 0u; k < i; ++k) {
        if (!next.push(ctx.a, out[k])) { ctx.oom = true; return; }
      }

      StrBuf sw_hdr;
      if (!sw_hdr.push_c(ctx.a, "switch (") || !sw_hdr.push_str(ctx.a, subject) || !sw_hdr.push_c(ctx.a, ") {")) {
        ctx.oom = true;
        return;
      }
      if (!next.push(ctx.a, mk(out[i], ind, sw_hdr.view()))) { ctx.oom = true; return; }

      auto emit_arm = [&](const SwitchArm& arm) -> bool {
        Str lbl_code;
        if (arm.is_default) {
          lbl_code = str_c("default:");
        } else {
          StrBuf lb;
          if (!lb.push_c(ctx.a, "case ") || !lb.push_str(ctx.a, arm.value) || !lb.push_ch(ctx.a, ':')) {
            ctx.oom = true;
            return false;
          }
          lbl_code = lb.view();
        }
        if (!next.push(ctx.a, mk(arm.src, ind + 1, lbl_code))) { ctx.oom = true; return false; }
        for (uint32_t k = arm.body_start; k < arm.body_end; ++k) {
          StyleRec br = out[k];
          br.indent = br.indent + 1;
          if (!next.push(ctx.a, br)) { ctx.oom = true; return false; }
        }
        bool ends_flow = false;
        if (arm.body_end > arm.body_start) {
          const StyleRec& last = out[arm.body_end - 1u];
          if (last.indent == ind + 1 && is_ends_flow_stmt(last.code)) ends_flow = true;
        }
        if (!ends_flow) {
          if (!next.push(ctx.a, mk(arm.src, ind + 2, str_c("break;")))) { ctx.oom = true; return false; }
        }
        return true;
      };

      for (uint32_t ai = 0u; ai < arms.len; ++ai) {
        if (!emit_arm(arms[ai])) return;
      }
      if (has_default) {
        if (!emit_arm(default_arm)) return;
      }
      if (!next.push(ctx.a, mk(out[uend], ind, str_c("}")))) { ctx.oom = true; return; }
      for (uint32_t k = uend + 1u; k < out.len; ++k) {
        if (!next.push(ctx.a, out[k])) { ctx.oom = true; return; }
      }
      out = next;
      hit = true;
      break;
    }
    if (!hit || ctx.check_oom()) break;
  }
}

// ============================================================================
// Step 3a: foldIfElseReturn (ida-style.js L2266-2367)
// ============================================================================

struct BranchRange {
  uint32_t start;
  uint32_t end;
};

struct BranchRewrite {
  uint32_t rec_idx;
  Str      rhs;
};

static bool collect_if_else_chain(VolatileArena& a, const AVec<StyleRec>& out,
                                  int32_t end_idx, int32_t ind, AVec<BranchRange>& branches) {
  branches.len = 0u;
  if (end_idx < 0 || out[static_cast<uint32_t>(end_idx)].indent != ind ||
      !out[static_cast<uint32_t>(end_idx)].code.eq_c("}")) {
    return false;
  }
  int32_t close_idx = end_idx;
  bool saw_else = false;
  while (close_idx >= 0) {
    int32_t open_idx = close_idx - 1;
    while (open_idx >= 0) {
      const StyleRec& r = out[static_cast<uint32_t>(open_idx)];
      if (r.blank() || r.removed() || r.indent > ind) --open_idx;
      else break;
    }
    if (open_idx < 0 || out[static_cast<uint32_t>(open_idx)].indent != ind) return false;
    Str h = out[static_cast<uint32_t>(open_idx)].code;
    if (is_close_else_open(h)) {
      if (branches.len != 0u) return false;
      saw_else = true;
      if (!branches.push(a, BranchRange{static_cast<uint32_t>(open_idx), static_cast<uint32_t>(close_idx)})) return false;
      close_idx = open_idx;
    } else if (match_close_else_if_open(h, nullptr, true)) {
      if (!saw_else) return false;
      if (!branches.push(a, BranchRange{static_cast<uint32_t>(open_idx), static_cast<uint32_t>(close_idx)})) return false;
      close_idx = open_idx;
    } else if (match_if_open(h, nullptr, true)) {
      if (!saw_else) return false;
      if (!branches.push(a, BranchRange{static_cast<uint32_t>(open_idx), static_cast<uint32_t>(close_idx)})) return false;
      break;
    } else {
      return false;
    }
  }
  return saw_else && branches.len >= 2u;
}

static bool collect_branch_rewrites(StyleCtx& ctx, const AVec<StyleRec>& out,
                                    uint32_t b_start, uint32_t b_end, int32_t ind, Str v,
                                    AVec<BranchRewrite>& rewrites, uint32_t depth) {
  int32_t last_idx = -1;
  for (uint32_t k = b_start + 1u; k < b_end; ++k) {
    if (out[k].blank() || out[k].removed()) continue;
    if (is_label_code(out[k].code)) return false;
    last_idx = static_cast<int32_t>(k);
  }
  if (last_idx < 0 || out[static_cast<uint32_t>(last_idx)].indent != ind + 1) return false;
  const StyleRec& last = out[static_cast<uint32_t>(last_idx)];
  if (is_term_stmt(last.code)) return true;
  if (last.code.eq_c("}") && depth < 6u) {
    AVec<BranchRange> inner;
    if (!collect_if_else_chain(ctx.a, out, last_idx, ind + 1, inner)) return false;
    uint32_t first_open = inner[inner.len - 1u].start;
    if (first_open <= b_start) return false;
    for (uint32_t bi = 0u; bi < inner.len; ++bi) {
      if (!collect_branch_rewrites(ctx, out, inner[bi].start, inner[bi].end, ind + 1, v, rewrites, depth + 1u)) {
        return false;
      }
    }
    return true;
  }
  int32_t prev_in_branch = last_idx - 1;
  while (prev_in_branch > static_cast<int32_t>(b_start)) {
    const StyleRec& pr = out[static_cast<uint32_t>(prev_in_branch)];
    if (pr.blank() || pr.removed()) --prev_in_branch;
    else break;
  }
  if (prev_in_branch > static_cast<int32_t>(b_start) &&
      out[static_cast<uint32_t>(prev_in_branch)].indent == ind + 1 &&
      is_braceless_head(out[static_cast<uint32_t>(prev_in_branch)].code)) {
    return false;
  }
  AssignPair a = c_parse_assign(last.code);
  if (!a.valid || !a.lhs.eq(v)) return false;
  AVec<Str> parts;
  if (!split_top(ctx.a, a.rhs, ',', parts)) { ctx.oom = true; return false; }
  if (parts.len != 1u) return false;
  if (!rewrites.push(ctx.a, BranchRewrite{static_cast<uint32_t>(last_idx), a.rhs})) {
    ctx.oom = true;
    return false;
  }
  return true;
}

static bool match_return_ident(Str code, Str& out_ident) {
  if (code.n < 9u || code.p[code.n - 1u] != ';') return false;
  if (!starts_with_kw(code, "return", 6u)) return false;
  uint32_t p = 6u;
  if (p >= code.n || !is_ws(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n - 1u || !is_ident_start(code.p[p])) return false;
  uint32_t s = p;
  while (p < code.n - 1u && is_word(code.p[p])) ++p;
  if (p != code.n - 1u) return false;
  out_ident = code.slice(s, p);
  return true;
}

static void fold_if_else_return(StyleCtx& ctx, AVec<StyleRec>& out) {
  for (uint32_t guard = 0u; guard < 32u; ++guard) {
    bool hit = false;
    for (uint32_t i = 1u; i < out.len; ++i) {
      if (out[i].blank() || out[i].removed()) continue;
      Str v;
      if (!match_return_ident(out[i].code, v)) continue;
      int32_t ind = out[i].indent;
      int32_t prev_idx = static_cast<int32_t>(i) - 1;
      while (prev_idx >= 0 && (out[static_cast<uint32_t>(prev_idx)].blank() ||
                               out[static_cast<uint32_t>(prev_idx)].removed())) {
        --prev_idx;
      }
      AVec<BranchRange> branches;
      if (!collect_if_else_chain(ctx.a, out, prev_idx, ind, branches)) {
        if (ctx.check_oom()) return;
        continue;
      }
      AVec<BranchRewrite> rewrites;
      bool valid = true;
      for (uint32_t bi = 0u; bi < branches.len; ++bi) {
        if (!collect_branch_rewrites(ctx, out, branches[bi].start, branches[bi].end, ind, v, rewrites, 0u)) {
          valid = false;
          break;
        }
      }
      if (ctx.check_oom()) return;
      if (!valid || rewrites.len == 0u) continue;

      StyleRec ret_copy = out[i];
      for (uint32_t ri = 0u; ri < rewrites.len; ++ri) {
        StyleRec& target = out[rewrites[ri].rec_idx];
        StrBuf sb;
        if (!sb.push_c(ctx.a, "return ") || !sb.push_str(ctx.a, rewrites[ri].rhs) || !sb.push_ch(ctx.a, ';')) {
          ctx.oom = true;
          return;
        }
        target.code = sb.view();
        if (ret_copy.lit_count > 0u) {
          if (!append_rec_lits(ctx, target, ret_copy)) return;
        }
      }
      out[i].set_removed(true);

      bool still_used = false;
      for (uint32_t k = 0u; k < out.len; ++k) {
        const StyleRec& x = out[k];
        if (x.blank() || x.removed() || x.is_decl()) continue;
        if (c_count_ident(x.code, v) > 0u) { still_used = true; break; }
      }
      if (!still_used) {
        for (uint32_t k = 0u; k < out.len; ++k) {
          StyleRec& x = out[k];
          if (x.blank() || x.removed() || !x.is_decl()) continue;
          ParsedDecl d = parse_decl(x.code);
          if (d.valid && d.name.eq(v) && (!d.has_init || c_is_pure_expr(d.init))) {
            x.set_removed(true);
            break;
          }
        }
      }
      compact_removed(out);
      hit = true;
      break;
    }
    if (!hit || ctx.check_oom()) break;
  }
}

// ============================================================================
// Step 3b: dropElseAfterTerminator (ida-style.js L2228-2263)
// ============================================================================

static bool all_preceding_if_branches_terminate(const AVec<StyleRec>& out, uint32_t else_idx, int32_t ind) {
  // Walk backwards across the `if` / `else if` chain at indent `ind` to ensure
  // every preceding branch terminates before dropping `else`.
  int32_t cur = static_cast<int32_t>(else_idx);
  while (cur > 0) {
    int32_t hdr = cur - 1;
    while (hdr >= 0) {
      if (!out[static_cast<uint32_t>(hdr)].blank() && !out[static_cast<uint32_t>(hdr)].removed() &&
          out[static_cast<uint32_t>(hdr)].indent <= ind) {
        break;
      }
      --hdr;
    }
    if (hdr < 0 || out[static_cast<uint32_t>(hdr)].indent != ind) return false;
    Str hcode = out[static_cast<uint32_t>(hdr)].code;
    // Check if this branch itself is an `else if` (braced `} else if ...` or braceless `else if ...`).
    bool is_else_if = false;
    if (hcode.n > 0u && hcode.p[0] == '}') {
      Str after = hcode.slice(1u, hcode.n).trim_start();
      if (starts_with_kw(after, "else", 4u)) is_else_if = true;
    } else if (starts_with_kw(hcode, "else", 4u)) {
      is_else_if = true;
    }
    if (!is_else_if) {
      return starts_with_kw(hcode, "if", 2u);
    }
    // Check that the branch immediately before `hdr` also terminates.
    int32_t p = hdr - 1;
    while (p >= 0 && (out[static_cast<uint32_t>(p)].blank() || out[static_cast<uint32_t>(p)].removed())) --p;
    if (p < 0 || out[static_cast<uint32_t>(p)].indent != ind + 1 ||
        !is_term_stmt(out[static_cast<uint32_t>(p)].code)) {
      return false;
    }
    int32_t pp = p - 1;
    while (pp >= 0 && (out[static_cast<uint32_t>(pp)].blank() || out[static_cast<uint32_t>(pp)].removed())) --pp;
    if (pp >= 0 && out[static_cast<uint32_t>(pp)].indent == ind + 1 &&
        is_braceless_head(out[static_cast<uint32_t>(pp)].code)) {
      return false;
    }
    cur = hdr;
  }
  return false;
}

static void drop_else_after_terminator(StyleCtx& ctx, AVec<StyleRec>& out) {
  for (uint32_t guard = 0u; guard < 64u; ++guard) {
    bool hit = false;
    for (uint32_t i = 0u; i < out.len; ++i) {
      if (out[i].blank() || out[i].removed()) continue;
      if (!is_close_else_open(out[i].code)) continue;
      int32_t ind = out[i].indent;
      if (!all_preceding_if_branches_terminate(out, i, ind)) continue;

      int32_t p = static_cast<int32_t>(i) - 1;
      while (p >= 0 && (out[static_cast<uint32_t>(p)].blank() || out[static_cast<uint32_t>(p)].removed())) --p;
      if (p < 0 || out[static_cast<uint32_t>(p)].indent != ind + 1 ||
          !is_term_stmt(out[static_cast<uint32_t>(p)].code)) {
        continue;
      }

      int32_t pp = p - 1;
      while (pp >= 0 && (out[static_cast<uint32_t>(pp)].blank() || out[static_cast<uint32_t>(pp)].removed())) --pp;
      if (pp >= 0 && out[static_cast<uint32_t>(pp)].indent == ind + 1 &&
          is_braceless_head(out[static_cast<uint32_t>(pp)].code)) {
        continue;
      }

      int32_t close = -1;
      for (uint32_t k = i + 1u; k < out.len; ++k) {
        if (out[k].blank() || out[k].removed()) continue;
        if (out[k].indent < ind) break;
        if (out[k].indent == ind && out[k].code.eq_c("}")) {
          close = static_cast<int32_t>(k);
          break;
        }
      }
      if (close < 0) continue;

      uint32_t uclose = static_cast<uint32_t>(close);
      AVec<StyleRec> next;
      if (!next.reserve(ctx.a, out.len)) { ctx.oom = true; return; }
      for (uint32_t k = 0u; k < i; ++k) {
        if (!next.push(ctx.a, out[k])) { ctx.oom = true; return; }
      }
      StyleRec close_if = out[i];
      close_if.code = str_c("}");
      close_if.cmt = {nullptr, 0u};
      if (!next.push(ctx.a, close_if)) { ctx.oom = true; return; }
      for (uint32_t k = i + 1u; k < uclose; ++k) {
        StyleRec x = out[k];
        int32_t ni = x.indent - 1;
        x.indent = (ni > ind) ? ni : ind;
        if (!next.push(ctx.a, x)) { ctx.oom = true; return; }
      }
      for (uint32_t k = uclose + 1u; k < out.len; ++k) {
        if (!next.push(ctx.a, out[k])) { ctx.oom = true; return; }
      }
      out = next;
      hit = true;
      break;
    }
    if (!hit || ctx.check_oom()) break;
  }
}

// ============================================================================
// Step 4: Brace-less single statements (ida-style.js L5179-5198)
// ============================================================================

// /^(?:\}\s*)?(?:(?:else\s+)?if\s*\(.*\)|else|while\s*\(.*\))\s*\{$/
static bool is_single_stmt_brace_head(Str code) {
  if (code.n < 5u || code.p[code.n - 1u] != '{') return false;
  uint32_t p = 0u;
  if (code.p[0] == '}') {
    p = 1u;
    while (p < code.n && is_ws(code.p[p])) ++p;
  }
  uint32_t before_brace = code.n - 1u;
  while (before_brace > p && is_ws(code.p[before_brace - 1u])) --before_brace;
  Str head = code.slice(p, before_brace);
  if (head.eq_c("else")) return true;
  if (head.n < 4u || head.p[head.n - 1u] != ')') return false;
  uint32_t q = 0u;
  if (starts_with_kw(head, "else", 4u)) {
    q = 4u;
    if (q >= head.n || !is_ws(head.p[q])) return false;
    while (q < head.n && is_ws(head.p[q])) ++q;
    if (!starts_with_kw(head.slice(q, head.n), "if", 2u)) return false;
    q += 2u;
  } else if (starts_with_kw(head, "if", 2u)) {
    q = 2u;
  } else if (starts_with_kw(head, "while", 5u)) {
    q = 5u;
  } else {
    return false;
  }
  while (q < head.n && is_ws(head.p[q])) ++q;
  return q < head.n - 1u && head.p[q] == '(';
}

static Str strip_trailing_open_brace(Str code) {
  uint32_t end = code.n;
  if (end > 0u && code.p[end - 1u] == '{') --end;
  while (end > 0u && is_ws(code.p[end - 1u])) --end;
  return code.slice(0u, end);
}

static Str strip_leading_close_brace(Str code) {
  uint32_t p = 0u;
  if (p < code.n && code.p[p] == '}') ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  return code.slice(p, code.n);
}

static void elide_single_stmt_braces_ctrl(AVec<StyleRec>& out) {
  for (uint32_t guard = 0u; guard < 4u; ++guard) {
    bool changed = false;
    for (uint32_t i = 0u; i + 2u < out.len; ++i) {
      StyleRec& h = out[i];
      const StyleRec& s = out[i + 1u];
      StyleRec& c = out[i + 2u];
      if (!is_single_stmt_brace_head(h.code)) continue;
      if (s.indent != h.indent + 1 || c.indent != h.indent) continue;
      if (s.code.find_char('{') >= 0 || s.code.find_char('}') >= 0 ||
          is_label_code(s.code) || is_braceless_head(s.code) ||
          !s.code.ends_with_c(";") || s.kind == HEX_STYLE_KIND_DECL) {
        continue;
      }
      bool c_is_close = c.code.eq_c("}");
      bool c_is_close_else = !c_is_close && is_close_else_prefix(c.code) && c.code.ends_with_c("{");
      if (!c_is_close && !c_is_close_else) continue;
      bool next_is_else = false;
      if (c_is_close) {
        uint32_t nxt = i + 3u;
        while (nxt < out.len && (out[nxt].blank() || out[nxt].removed() || out[nxt].code.trim().n == 0u)) {
          ++nxt;
        }
        next_is_else = nxt < out.len && starts_with_kw(out[nxt].code, "else", 4u);
      }
      if ((c_is_close_else || next_is_else) && starts_with_kw(s.code, "if", 2u)) continue;
      if (h.cmt.n > 0u && c_is_close && c.cmt.n > 0u) continue;

      h.code = strip_trailing_open_brace(h.code);
      if (c_is_close) c.set_removed(true);
      else c.code = strip_leading_close_brace(c.code);
      changed = true;
    }
    compact_removed(out);
    if (!changed) break;
  }
}

// ============================================================================
// Step 5: Drop redundant `else` after braceless terminating `if` (L5199-5219)
// ============================================================================

static bool match_else_if_paren_prefix(Str code, uint32_t& out_if_off) {
  if (!starts_with_kw(code, "else", 4u)) return false;
  uint32_t p = 4u;
  if (p >= code.n || !is_ws(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (!starts_with_kw(code.slice(p, code.n), "if", 2u)) return false;
  uint32_t if_off = p;
  p += 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  out_if_off = if_off;
  return true;
}

static void drop_braceless_else_after_term(StyleCtx& ctx, AVec<StyleRec>& out) {
  AVec<StyleRec> cleaned;
  if (!cleaned.reserve(ctx.a, out.len)) { ctx.oom = true; return; }
  for (uint32_t i = 0u; i < out.len; ++i) {
    StyleRec r = out[i];
    if (r.code.eq_c("else") && i >= 2u && out[i - 1u].indent == r.indent + 1 &&
        is_term_stmt(out[i - 1u].code) && all_preceding_if_branches_terminate(out, i, r.indent) &&
        i + 1u < out.len &&
        out[i + 1u].indent == r.indent + 1 &&
        out[i + 1u].code.find_char('{') < 0 && out[i + 1u].code.find_char('}') < 0 &&
        out[i + 1u].code.ends_with_c(";")) {
      out[i + 1u].indent = r.indent;
      continue;
    }
    uint32_t if_off = 0u;
    if (match_else_if_paren_prefix(r.code, if_off) && i >= 2u &&
        out[i - 1u].indent == r.indent + 1 && is_term_stmt(out[i - 1u].code) &&
        all_preceding_if_branches_terminate(out, i, r.indent)) {
      r.code = r.code.slice(if_off, r.code.n);
      if (!cleaned.push(ctx.a, r)) { ctx.oom = true; return; }
      continue;
    }
    if (!cleaned.push(ctx.a, r)) { ctx.oom = true; return; }
  }
  out = cleaned;
}

// ============================================================================
// Step 6: foldIfReturnReturn (ida-style.js L2370-2403)
// ============================================================================

static bool match_braceless_if_cond(Str code, Str& out_cond) {
  if (!starts_with_kw(code, "if", 2u) || code.n < 5u || code.p[code.n - 1u] != ')') return false;
  uint32_t p = 2u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n - 1u || code.p[p] != '(') return false;
  if (code.n - 1u <= p + 1u) return false;
  out_cond = code.slice(p + 1u, code.n - 1u);
  return true;
}

static bool match_return_expr(Str code, Str& out_expr) {
  if (!starts_with_kw(code, "return", 6u) || code.n < 9u || code.p[code.n - 1u] != ';') return false;
  uint32_t p = 6u;
  if (p >= code.n || !is_ws(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n - 1u) return false;
  out_expr = code.slice(p, code.n - 1u);
  return true;
}

// /\*\s*\(|\[|->/
static bool has_mem_access_op(Str s) {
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

static bool is_else_or_case_prefix(Str code) {
  if (starts_with_kw(code, "else", 4u) || starts_with_kw(code, "case", 4u)) return true;
  if (starts_with_kw(code, "default", 7u)) {
    uint32_t p = 7u;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p < code.n && code.p[p] == ':') return true;
  }
  return false;
}

static void fold_if_return_return(StyleCtx& ctx, AVec<StyleRec>& recs) {
  AVec<StyleRec> out;
  if (!out.reserve(ctx.a, recs.len)) { ctx.oom = true; return; }
  for (uint32_t i = 0u; i < recs.len; ++i) {
    const StyleRec& r = recs[i];
    if (i + 2u < recs.len && !r.blank() && r.cmt.n == 0u) {
      Str raw_c;
      const StyleRec& r1 = recs[i + 1u];
      const StyleRec& r2 = recs[i + 2u];
      if (match_braceless_if_cond(r.code, raw_c) &&
          !r1.blank() && !r2.blank() && r1.cmt.n == 0u && r2.cmt.n == 0u &&
          r1.indent == r.indent + 1 && r2.indent == r.indent) {
        Str raw_a, raw_b;
        if (match_return_expr(r1.code, raw_a) && match_return_expr(r2.code, raw_b)) {
          Str c = raw_c.trim();
          Str a = raw_a.trim();
          Str b = raw_b.trim();
          const StyleRec* prev = out.len > 0u ? &out[out.len - 1u] : nullptr;
          bool after_else_or_case = prev != nullptr &&
              (is_else_or_case_prefix(prev->code) || is_braceless_head(prev->code));
          if (!after_else_or_case &&
              c.find_char('?') < 0 && a.find_char('?') < 0 && b.find_char('?') < 0 &&
              c_is_pure_expr(a) && c_is_pure_expr(b) &&
              !has_mem_access_op(a) && !has_mem_access_op(b)) {
            bool wrap_c = false;
            {
              int32_t depth = 0;
              for (uint32_t k = 0u; k < c.n; ++k) {
                char ch = c.p[k];
                if (ch == '"' || ch == '\'') {
                  ++k;
                  while (k < c.n && c.p[k] != ch) {
                    if (c.p[k] == '\\' && k + 1u < c.n) ++k;
                    ++k;
                  }
                  continue;
                }
                if (ch == '(' || ch == '[') ++depth;
                else if (ch == ')' || ch == ']') --depth;
                else if (depth == 0) {
                  if (ch == ',') { wrap_c = true; break; }
                  if (ch == '=') {
                    char prev = (k > 0u) ? c.p[k - 1u] : '\0';
                    char nxt = (k + 1u < c.n) ? c.p[k + 1u] : '\0';
                    if (nxt == '=') { ++k; continue; }
                    bool is_shift_assign = (prev == '<' || prev == '>') && k >= 2u && c.p[k - 2u] == prev;
                    if (is_shift_assign || (prev != '!' && prev != '<' && prev != '>' && prev != '=')) {
                      wrap_c = true;
                      break;
                    }
                  }
                }
              }
            }
            uint32_t total_len = 7u + c.n + (wrap_c ? 2u : 0u) + 3u + a.n + 3u + b.n + 1u;
            if (total_len <= 72u) {
              StrBuf sb;
              Str a_s = (r1.lit_count > 0u && r.lit_count > 0u)
                  ? shift_hexlit_indices(ctx.a, a, r.lit_count)
                  : a;
              uint16_t b_off = static_cast<uint16_t>(r.lit_count + r1.lit_count);
              Str b_s = (r2.lit_count > 0u && b_off > 0u)
                  ? shift_hexlit_indices(ctx.a, b, b_off)
                  : b;
              if (!sb.push_c(ctx.a, "return ") ||
                  (wrap_c && !sb.push_ch(ctx.a, '(')) || !sb.push_str(ctx.a, c) || (wrap_c && !sb.push_ch(ctx.a, ')')) ||
                  !sb.push_c(ctx.a, " ? ") || !sb.push_str(ctx.a, a_s) ||
                  !sb.push_c(ctx.a, " : ") || !sb.push_str(ctx.a, b_s) || !sb.push_ch(ctx.a, ';')) {
                ctx.oom = true;
                return;
              }
              StyleRec nr = r;
              nr.code = sb.view();
              if (r1.lit_count > 0u || r2.lit_count > 0u) {
                if (!append_rec_lits(ctx, nr, r1) || !append_rec_lits(ctx, nr, r2)) return;
              }
              if (!out.push(ctx.a, nr)) { ctx.oom = true; return; }
              i += 2u;
              continue;
            }
          }
        }
      }
    }
    if (!out.push(ctx.a, r)) { ctx.oom = true; return; }
  }
  recs = out;
}

// ============================================================================
// Step 7: Control condition spacing `if ( cond )` (ida-style.js L5221-5229)
// ============================================================================

// /^((?:\}\s*)?(?:else\s+if|if|while|for|switch))\s*\(/
static bool match_ctrl_cond_prefix(Str code, Str& out_kw, uint32_t& out_open) {
  uint32_t p = 0u;
  if (code.n > 0u && code.p[0] == '}') {
    p = 1u;
    while (p < code.n && is_ws(code.p[p])) ++p;
  }
  uint32_t kw_end = 0u;
  if (starts_with_kw(code.slice(p, code.n), "else", 4u)) {
    uint32_t q = p + 4u;
    if (q >= code.n || !is_ws(code.p[q])) return false;
    while (q < code.n && is_ws(code.p[q])) ++q;
    if (!starts_with_kw(code.slice(q, code.n), "if", 2u)) return false;
    kw_end = q + 2u;
  } else if (starts_with_kw(code.slice(p, code.n), "if", 2u)) {
    kw_end = p + 2u;
  } else if (starts_with_kw(code.slice(p, code.n), "while", 5u)) {
    kw_end = p + 5u;
  } else if (starts_with_kw(code.slice(p, code.n), "for", 3u)) {
    kw_end = p + 3u;
  } else if (starts_with_kw(code.slice(p, code.n), "switch", 6u)) {
    kw_end = p + 6u;
  } else {
    return false;
  }
  uint32_t q = kw_end;
  while (q < code.n && is_ws(code.p[q])) ++q;
  if (q >= code.n || code.p[q] != '(') return false;
  out_kw = code.slice(0u, kw_end);
  out_open = q;
  return true;
}

static void space_ctrl_conditions(StyleCtx& ctx, AVec<StyleRec>& out) {
  for (uint32_t i = 0u; i < out.len; ++i) {
    StyleRec& r = out[i];
    Str kw;
    uint32_t open = 0u;
    if (!match_ctrl_cond_prefix(r.code, kw, open)) continue;
    int32_t cl = match_paren(r.code, open);
    if (cl < 0) continue;
    uint32_t ucl = static_cast<uint32_t>(cl);
    Str inner = r.code.slice(open + 1u, ucl).trim();
    Str tail = r.code.slice(ucl + 1u, r.code.n);
    StrBuf sb;
    if (!sb.push_str(ctx.a, kw) || !sb.push_c(ctx.a, " ( ") ||
        !sb.push_str(ctx.a, inner) || !sb.push_c(ctx.a, " )") ||
        !sb.push_str(ctx.a, tail)) {
      ctx.oom = true;
      return;
    }
    r.code = sb.view();
  }
}

// ============================================================================
// Step 8: Allman brace expansion (ida-style.js L5230-5248)
// ============================================================================

// /^\}\s*(?:else\b|while\b)/
static bool is_close_else_or_while(Str code) {
  if (code.n < 5u || code.p[0] != '}') return false;
  uint32_t p = 1u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  Str rest = code.slice(p, code.n);
  return starts_with_kw(rest, "else", 4u) || starts_with_kw(rest, "while", 5u);
}

// /^(?:(?:else\s+)?if|while|for|switch)\s*\(.*\)\s*\{$|^(?:else|do)\s*\{$/
static bool is_allman_open_head(Str code) {
  if (code.n < 3u || code.p[code.n - 1u] != '{') return false;
  uint32_t before_brace = code.n - 1u;
  while (before_brace > 0u && is_ws(code.p[before_brace - 1u])) --before_brace;
  Str head = code.slice(0u, before_brace);
  if (head.eq_c("else") || head.eq_c("do")) return true;
  if (head.n < 4u || head.p[head.n - 1u] != ')') return false;
  uint32_t q = 0u;
  if (starts_with_kw(head, "else", 4u)) {
    q = 4u;
    if (q >= head.n || !is_ws(head.p[q])) return false;
    while (q < head.n && is_ws(head.p[q])) ++q;
    if (!starts_with_kw(head.slice(q, head.n), "if", 2u)) return false;
    q += 2u;
  } else if (starts_with_kw(head, "if", 2u)) {
    q = 2u;
  } else if (starts_with_kw(head, "while", 5u)) {
    q = 5u;
  } else if (starts_with_kw(head, "for", 3u)) {
    q = 3u;
  } else if (starts_with_kw(head, "switch", 6u)) {
    q = 6u;
  } else {
    return false;
  }
  while (q < head.n && is_ws(head.p[q])) ++q;
  return q < head.n - 1u && head.p[q] == '(';
}

static void expand_allman_braces(StyleCtx& ctx, AVec<StyleRec>& out) {
  AVec<StyleRec> laid;
  if (!laid.reserve(ctx.a, out.len + (out.len >> 2) + 8u)) { ctx.oom = true; return; }
  for (uint32_t i = 0u; i < out.len; ++i) {
    const StyleRec& r = out[i];
    auto make_synth = [&](Str c) -> StyleRec {
      StyleRec cl = r;
      cl.code = c;
      cl.cmt = {nullptr, 0u};
      cl.set_synthetic(true);
      cl.rec_id = ctx.next_rec_id++;
      return cl;
    };
    Str code = r.code;
    if (is_close_else_or_while(code)) {
      if (!laid.push(ctx.a, make_synth(str_c("}")))) { ctx.oom = true; return; }
      code = strip_leading_close_brace(code);
    }
    if (is_allman_open_head(code)) {
      StyleRec hr = r;
      hr.code = strip_trailing_open_brace(code);
      if (!laid.push(ctx.a, hr)) { ctx.oom = true; return; }
      if (!laid.push(ctx.a, make_synth(str_c("{")))) { ctx.oom = true; return; }
      continue;
    }
    if (code.p == r.code.p && code.n == r.code.n) {
      if (!laid.push(ctx.a, r)) { ctx.oom = true; return; }
    } else {
      StyleRec nr = r;
      nr.code = code;
      if (!laid.push(ctx.a, nr)) { ctx.oom = true; return; }
    }
  }
  out = laid;
}

// ============================================================================
// Step 9: Blank line after contiguous leading declarations (L5249-5257)
// ============================================================================

static void insert_blank_after_decls(StyleCtx& ctx, AVec<StyleRec>& out) {
  int32_t last_decl = -1;
  for (uint32_t i = 0u; i < out.len; ++i) {
    if (out[i].is_decl()) last_decl = static_cast<int32_t>(i);
    else break;
  }
  if (last_decl >= 0 && static_cast<uint32_t>(last_decl) + 1u < out.len) {
    uint32_t insert_at = static_cast<uint32_t>(last_decl) + 1u;
    StyleRec blank = ctx.make_rec(
        -1, ctx.body_indent, {nullptr, 0u}, 0u, 0u, {nullptr, 0u},
        HEX_STYLE_KIND_BLANK, true, false, false);
    if (!out.push(ctx.a, blank)) { ctx.oom = true; return; }
    for (uint32_t k = out.len - 1u; k > insert_at; --k) {
      out[k] = out[k - 1u];
    }
    out[insert_at] = blank;
  }
}

// ============================================================================
// Public Cross-TU Entry Point: run_post_names_ctrl
// ============================================================================

void run_post_names_ctrl(
    StyleCtx& ctx,
    const StyleRec& /*sig_rec*/,
    const SigInfo& /*sig*/,
    AVec<StyleRec>& body,
    const StrSet& renamed_float_names) {
  if (ctx.check_oom()) return;

  // 1. Trailing implicit `return;` in a void function (L5166-5170)
  // Preserve `return;` immediately after a label (`L_end: return; }` is required in C11).
  if (body.len > 0u &&
      body[body.len - 1u].code.eq_c("return;") &&
      body[body.len - 1u].indent == ctx.body_indent) {
    bool preceded_by_label = false;
    for (int32_t pi = static_cast<int32_t>(body.len) - 2; pi >= 0; --pi) {
      const StyleRec& pr = body[static_cast<uint32_t>(pi)];
      if (pr.blank() || pr.removed()) continue;
      Str pc = pr.code.trim_end();
      if (pc.n > 0u && pc.p[pc.n - 1u] == ':') preceded_by_label = true;
      break;
    }
    if (!preceded_by_label) {
      body[body.len - 1u].set_removed(true);
      compact_removed(body);
    }
  }

  // 2. Flatten `else { if (...) { ... } }` and convert compare chains to `switch` (L5171-5172)
  flatten_else_if(ctx, body);
  if (ctx.check_oom()) return;
  chains_to_switch(ctx, body, renamed_float_names);
  if (ctx.check_oom()) return;

  // 3. `!reexecutable`: fold `if/else` return assignments & drop redundant `else` after terminators (L5173-5178)
  if (!ctx.reexecutable()) {
    fold_if_else_return(ctx, body);
    if (ctx.check_oom()) return;
    drop_else_after_terminator(ctx, body);
    if (ctx.check_oom()) return;
  }

  // 4. Elide single-statement braces (up to 4 iterations, L5179-5198)
  elide_single_stmt_braces_ctrl(body);

  // 5. Drop redundant `else` after braceless terminating `if` (L5199-5219)
  drop_braceless_else_after_term(ctx, body);
  if (ctx.check_oom()) return;

  // 6. Fold `if (c) return a; return b;` -> `return c ? a : b;` (L5220)
  fold_if_return_return(ctx, body);
  if (ctx.check_oom()) return;

  // 7. Control condition spacing `if ( cond )` (L5221-5229)
  space_ctrl_conditions(ctx, body);
  if (ctx.check_oom()) return;

  // 8. Allman brace expansion (L5230-5248)
  if (ctx.opt_allman_braces()) {
    expand_allman_braces(ctx, body);
    if (ctx.check_oom()) return;
  }

  // 9. Insert single blank line after contiguous leading declarations (L5249-5257)
  insert_blank_after_decls(ctx, body);
}

}  // namespace hex_style
