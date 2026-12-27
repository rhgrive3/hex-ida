#include "ida_structure_common.hpp"
#include "ida_style_common.hpp"

namespace hex_struct {

static bool is_int_lit_token(Str s) {
  Str t = s.trim();
  if (t.empty()) return false;
  uint32_t i = 0u;
  if (t.p[i] == '-') ++i;
  if (i >= t.n) return false;
  if (i + 2u <= t.n && t.p[i] == '0' && (t.p[i + 1u] == 'x' || t.p[i + 1u] == 'X')) {
    i += 2u;
    uint32_t start = i;
    while (i < t.n && is_hex(t.p[i])) ++i;
    if (i == start) return false;
  } else {
    uint32_t start = i;
    while (i < t.n && is_digit(t.p[i])) ++i;
    if (i == start) return false;
  }
  while (i < t.n && (t.p[i] == 'u' || t.p[i] == 'U' || t.p[i] == 'l' || t.p[i] == 'L')) ++i;
  return i == t.n;
}


namespace {

static bool has_top_op2_local(Str s, char c0, char c1) {
  int32_t d = 0;
  for (uint32_t i = 0u; i + 1u < s.n; ++i) {
    char c = s.p[i];
    if (c == '(' || c == '[') ++d;
    else if (c == ')' || c == ']') { if (d > 0) --d; }
    else if (d == 0 && c == c0 && s.p[i + 1u] == c1) return true;
  }
  return false;
}

static bool is_else_open(Str code) {
  if (!code.starts_with_c("}") || !code.ends_with_c("{")) return false;
  Str mid = code.slice(1u, code.n - 1u).trim();
  return mid.eq_c("else");
}

static bool is_else_if_open(Str code, Str* out_cond) {
  if (!code.starts_with_c("}")) return false;
  Str c = if_head(code);
  if (c.empty()) return false;
  if (out_cond) *out_cond = c;
  return true;
}

static bool is_while_head_non_one(Str code, Str* out_cond) {
  if (!code.starts_with_c("while") || !code.ends_with_c("{")) return false;
  uint32_t p = 5u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  int32_t cp = match_paren(code, p);
  if (cp < 0 || !code.slice(static_cast<uint32_t>(cp + 1), code.n).trim().eq_c("{")) return false;
  Str inner = code.slice(p + 1u, static_cast<uint32_t>(cp)).trim();
  if (inner.empty() || inner.eq_c("1") || inner.eq_c("true")) return false;
  *out_cond = inner;
  return true;
}

static bool is_do_while_close(Str code, Str* out_cond) {
  if (!code.starts_with_c("}") || !code.ends_with_c(";")) return false;
  uint32_t p = 1u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 5u > code.n || !bytes_eq(code.p + p, "while", 5u)) return false;
  p += 5u;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != '(') return false;
  int32_t cp = match_paren(code, p);
  if (cp < 0) return false;
  if (!code.slice(static_cast<uint32_t>(cp + 1), code.n).trim().eq_c(";")) return false;
  Str inner = code.slice(p + 1u, static_cast<uint32_t>(cp)).trim();
  if (inner.empty() || inner.eq_c("1") || inner.eq_c("true")) return false;
  *out_cond = inner;
  return true;
}

static int32_t prev_non_blank(const WorkRec* rs, int32_t from) {
  for (int32_t k = from; k >= 0; --k) if (!rs[k].blank) return k;
  return -1;
}

static int32_t next_non_blank(const WorkRec* rs, uint32_t len, uint32_t from) {
  for (uint32_t k = from; k < len; ++k) if (!rs[k].blank) return static_cast<int32_t>(k);
  return -1;
}

static bool starts_with_ctrl_word(Str c) {
  uint32_t p = 0u;
  while (p < c.n && is_word(c.p[p])) ++p;
  Str w = c.slice(0u, p);
  return w.eq_c("if") || w.eq_c("while") || w.eq_c("for") || w.eq_c("do") || w.eq_c("switch");
}

static bool is_x_scratch_lhs(Str c) {
  // /^x(?:[0-9]|1[0-8])\s*=/
  if (c.n < 3u || c.p[0] != 'x') return false;
  uint32_t p = 1u;
  if (c.p[1] == '1' && c.n > 2u && c.p[2] >= '0' && c.p[2] <= '8') p = 3u;
  else if (is_digit(c.p[1])) p = 2u;
  else return false;
  if (p < c.n && is_word(c.p[p])) return false;
  while (p < c.n && is_ws(c.p[p])) ++p;
  return p < c.n && c.p[p] == '=' && (p + 1u >= c.n || c.p[p + 1u] != '=');
}

static bool has_mem_deref_after_cast(Str rhs) {
  for (uint32_t i = 0u; i < rhs.n; ++i) {
    char c = rhs.p[i];
    if (c == '[' || c == ']') return true;
    if (c == '-' && i + 1u < rhs.n && rhs.p[i + 1u] == '>') return true;
  }
  // Check '*' outside scalar casts
  Str s = strip_cast_and_parens(rhs);
  return s.find_char('*') >= 0;
}

} // namespace

// ============================================================================
// Pass 1: pass_strip_trailing_continue
// ============================================================================
bool pass_strip_trailing_continue(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  uint8_t* drop = ctx.arena.alloc_zero<uint8_t>(rs.len ? rs.len : 1u);
  if (!drop) return false;
  bool changed = false;
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank || !is_loop_open(rs[i].code)) continue;
    int32_t close = find_block_close(rs.data, rs.len, i);
    if (close <= static_cast<int32_t>(i + 1u)) continue;
    int32_t last = prev_non_blank(rs.data, close - 1);
    if (last <= static_cast<int32_t>(i)) continue;
    if (rs[last].indent == rs[i].indent + 1u && is_continue_stmt(rs[last].code)) {
      int32_t prev = prev_non_blank(rs.data, last - 1);
      if (prev >= 0 && is_label_code(rs[prev].code)) continue;
      drop[last] = 1u;
      changed = true;
    }
  }
  if (!changed) return false;
  out.len = 0u;
  for (uint32_t i = 0u; i < rs.len; ++i) if (!drop[i]) out.push(ctx.arena, rs[i]);
  return true;
}

// ============================================================================
// Pass 2: pass_strip_trailing_void_return
// ============================================================================
bool pass_strip_trailing_void_return(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  if (!ctx.is_void) return false;
  uint8_t cur_min = 255u;
  for (uint32_t k = 0u; k < rs.len; ++k) {
    if (!rs[k].blank && !is_label_code(rs[k].code) && rs[k].indent < cur_min) cur_min = rs[k].indent;
  }
  if (cur_min == 255u) return false;
  int32_t last = prev_non_blank(rs.data, static_cast<int32_t>(rs.len) - 1);
  if (last < 0) return false;
  if (rs[last].indent != cur_min || !rs[last].code.eq_c("return;")) return false;
  int32_t prev = prev_non_blank(rs.data, last - 1);
  if (prev >= 0 && (is_label_code(rs[prev].code) || is_braceless_ctrl(rs[prev].code))) return false;
  out.len = 0u;
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (static_cast<int32_t>(i) == last) continue;
    out.push(ctx.arena, rs[i]);
  }
  return true;
}

// ============================================================================
// Pass 3: pass_clean_empty_branches
// ============================================================================
bool pass_clean_empty_branches(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  AVec<WorkRec> dst;
  for (uint32_t i = 0u; i < rs.len; ++i) dst.push(ctx.arena, rs[i]);
  uint8_t* drop = ctx.arena.alloc_zero<uint8_t>(rs.len ? rs.len : 1u);
  if (!drop) return false;
  bool changed = false;

  for (uint32_t i = 0u; i < dst.len; ++i) {
    if (drop[i] || dst[i].blank || !dst[i].code.starts_with_c("if")) continue;
    Str cond = if_head(dst[i].code);
    if (cond.empty()) continue;
    int32_t close = find_block_close(dst.data, dst.len, i);
    if (close < 0) continue;
    bool then_has = false;
    for (uint32_t k = i + 1u; k < static_cast<uint32_t>(close); ++k) {
      if (!drop[k] && !dst[k].blank) { then_has = true; break; }
    }
    if (dst[close].code.eq_c("}")) {
      if (!then_has && !has_side_effect_cond(cond) && !is_preceded_by_braceless_parent(dst.data, i)) {
        for (uint32_t k = i; k <= static_cast<uint32_t>(close); ++k) drop[k] = 1u;
        changed = true;
      }
      continue;
    }
    if (is_else_open(dst[close].code)) {
      int32_t eclose = find_block_close(dst.data, dst.len, static_cast<uint32_t>(close));
      if (eclose < 0 || !dst[eclose].code.eq_c("}")) continue;
      bool else_has = false;
      for (uint32_t k = static_cast<uint32_t>(close) + 1u; k < static_cast<uint32_t>(eclose); ++k) {
        if (!drop[k] && !dst[k].blank) { else_has = true; break; }
      }
      if (!else_has) {
        if (!then_has && !has_side_effect_cond(cond) && !is_preceded_by_braceless_parent(dst.data, i)) {
          for (uint32_t k = i; k <= static_cast<uint32_t>(eclose); ++k) drop[k] = 1u;
          changed = true;
        } else {
          dst[close] = clone_rec_code(dst[close], str_c("}"));
          for (uint32_t k = static_cast<uint32_t>(close) + 1u; k <= static_cast<uint32_t>(eclose); ++k) drop[k] = 1u;
          changed = true;
        }
      } else if (!then_has) {
        Str neg = ctx.negate(cond);
        StrBuf sb; sb.push_c(ctx.arena, "if ("); sb.push_str(ctx.arena, neg); sb.push_c(ctx.arena, ") {");
        dst[i] = clone_rec_code(dst[i], sb.view());
        for (uint32_t k = i + 1u; k <= static_cast<uint32_t>(close); ++k) drop[k] = 1u;
        changed = true;
      }
      continue;
    }
    Str cond2;
    if (!then_has && is_else_if_open(dst[close].code, &cond2) &&
        !has_side_effect_cond(cond) && !dst[i].has_lits && !dst[close].has_lits) {
      int32_t elif_close = find_block_close(dst.data, dst.len, static_cast<uint32_t>(close));
      if (elif_close >= 0 && dst[elif_close].code.eq_c("}")) {
        Str n1 = ctx.negate(cond);
        bool w1 = needs_logical_group(n1) || n1.find_c("||") >= 0 || n1.find_c("&&") >= 0;
        bool w2 = needs_logical_group(cond2) || cond2.find_c("||") >= 0 || cond2.find_c("&&") >= 0;
        StrBuf sb;
        sb.push_c(ctx.arena, "if (");
        if (w1) sb.push_ch(ctx.arena, '(');
        sb.push_str(ctx.arena, n1);
        if (w1) sb.push_ch(ctx.arena, ')');
        sb.push_c(ctx.arena, " && ");
        if (w2) sb.push_ch(ctx.arena, '(');
        sb.push_str(ctx.arena, cond2);
        if (w2) sb.push_ch(ctx.arena, ')');
        sb.push_c(ctx.arena, ") {");
        dst[i] = clone_rec_code(dst[i], sb.view());
        for (uint32_t k = i + 1u; k <= static_cast<uint32_t>(close); ++k) drop[k] = 1u;
        changed = true;
      }
    }
  }
  if (!changed) return false;
  out.len = 0u;
  for (uint32_t i = 0u; i < dst.len; ++i) if (!drop[i]) out.push(ctx.arena, dst[i]);
  return true;
}

// ============================================================================
// Pass 4: pass_factor_common_if_else_tail (1 change per call)
// ============================================================================
bool pass_factor_common_if_else_tail(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank || !rs[i].code.starts_with_c("if") || is_preceded_by_braceless_parent(rs.data, i)) continue;
    if (if_head(rs[i].code).empty()) continue;
    uint8_t ind = rs[i].indent;
    int32_t close = find_block_close(rs.data, rs.len, i);
    if (close < 0 || !is_else_open(rs[close].code)) continue;
    int32_t eclose = find_block_close(rs.data, rs.len, static_cast<uint32_t>(close));
    if (eclose < 0 || !rs[eclose].code.eq_c("}")) continue;

    bool has_decl = false;
    AVec<uint32_t> ti, ei;
    for (uint32_t k = i + 1u; k < static_cast<uint32_t>(close); ++k) {
      if (rs[k].blank) continue;
      if (rs[k].indent == ind + 1u && is_simple_decl_code(rs[k].code)) { has_decl = true; break; }
      ti.push(ctx.arena, k);
    }
    if (has_decl || ti.len == 0u) continue;
    for (uint32_t k = static_cast<uint32_t>(close) + 1u; k < static_cast<uint32_t>(eclose); ++k) {
      if (rs[k].blank) continue;
      if (rs[k].indent == ind + 1u && is_simple_decl_code(rs[k].code)) { has_decl = true; break; }
      ei.push(ctx.arena, k);
    }
    if (has_decl || ei.len == 0u) continue;

    uint32_t matched = 0u;
    while (matched < ti.len && matched < ei.len) {
      uint32_t ta = ti[ti.len - 1u - matched];
      uint32_t ea = ei[ei.len - 1u - matched];
      const WorkRec& tr = rs[ta];
      const WorkRec& er = rs[ea];
      if (tr.indent != ind + 1u || er.indent != ind + 1u) break;
      if (!tr.code.eq(er.code) || tr.has_lits || er.has_lits) break;
      if (tr.code.find_char('{') >= 0 || tr.code.find_char('}') >= 0 ||
          has_break_or_cont(tr.code) || is_label_code(tr.code) ||
          is_braceless_ctrl(tr.code) || is_jump_code(tr.code)) break;
      if (ti.len > matched + 1u) {
        Str pc = rs[ti[ti.len - 2u - matched]].code;
        if (is_label_code(pc) || is_braceless_ctrl(pc)) break;
      }
      if (ei.len > matched + 1u) {
        Str pc = rs[ei[ei.len - 2u - matched]].code;
        if (is_label_code(pc) || is_braceless_ctrl(pc)) break;
      }
      ++matched;
    }
    if (matched == 0u) continue;

    uint8_t* skip = ctx.arena.alloc_zero<uint8_t>(rs.len);
    if (!skip) return false;
    for (uint32_t m = 0u; m < matched; ++m) {
      skip[ti[ti.len - 1u - m]] = 1u;
      skip[ei[ei.len - 1u - m]] = 1u;
    }
    out.len = 0u;
    for (uint32_t k = 0u; k <= static_cast<uint32_t>(eclose); ++k) {
      if (!skip[k]) out.push(ctx.arena, rs[k]);
    }
    for (uint32_t m = matched; m > 0u; --m) {
      out.push(ctx.arena, clone_rec_indent(rs[ti[ti.len - m]], ind));
    }
    for (uint32_t k = static_cast<uint32_t>(eclose) + 1u; k < rs.len; ++k) out.push(ctx.arena, rs[k]);
    return true;
  }
  return false;
}

// ============================================================================
// Pass 5: pass_canonicalize_if_else (1 change per call)
// ============================================================================
bool pass_canonicalize_if_else(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank || rs[i].has_lits) continue;
    bool is_if = rs[i].code.starts_with_c("if");
    Str cond;
    if (is_if) {
      if (is_preceded_by_braceless_parent(rs.data, i)) continue;
      cond = if_head(rs[i].code);
    } else if (!is_else_if_open(rs[i].code, &cond)) {
      continue;
    }
    if (cond.empty()) continue;
    uint8_t ind = rs[i].indent;
    int32_t close = find_block_close(rs.data, rs.len, i);
    if (close < 0 || !is_else_open(rs[close].code)) continue;
    int32_t eclose = find_block_close(rs.data, rs.len, static_cast<uint32_t>(close));
    if (eclose < 0 || !rs[eclose].code.eq_c("}")) continue;

    // Rule A: flip then/else
    int32_t first_then = next_non_blank(rs.data, static_cast<uint32_t>(close), i + 1u);
    bool cond1 = false;
    if (first_then > 0 && rs[first_then].indent == ind + 1u &&
        rs[first_then].code.starts_with_c("if") && !if_head(rs[first_then].code).empty()) {
      int32_t cur_end = find_block_close(rs.data, static_cast<uint32_t>(close), static_cast<uint32_t>(first_then));
      bool saw_else = false;
      while (cur_end >= 0 && cur_end < close && !rs[cur_end].code.eq_c("}")) {
        if (is_else_open(rs[cur_end].code)) saw_else = true;
        else if (is_else_if_open(rs[cur_end].code, nullptr)) saw_else = false;
        else { cur_end = -1; break; }
        cur_end = find_block_close(rs.data, static_cast<uint32_t>(close), static_cast<uint32_t>(cur_end));
      }
      if (cur_end >= 0 && cur_end < close && rs[cur_end].code.eq_c("}") && saw_else &&
          next_non_blank(rs.data, static_cast<uint32_t>(close), static_cast<uint32_t>(cur_end) + 1u) < 0) {
        cond1 = true;
      }
    }

    bool cond2 = false;
    if (!cond1 && is_if && close - static_cast<int32_t>(i) >= 5) {
      bool has_lbl = false, has_ctrl = false;
      uint32_t nb = 0u;
      for (uint32_t k = i + 1u; k < static_cast<uint32_t>(close); ++k) {
        if (rs[k].blank) continue;
        ++nb;
        if (is_label_code(rs[k].code)) { has_lbl = true; break; }
        if (starts_with_ctrl_word(rs[k].code)) has_ctrl = true;
      }
      if (!has_lbl && has_ctrl && nb >= 4u) {
        // Check not a single open if/else-if chain without terminal else
        bool single_open_if = false;
        if (first_then > 0 && rs[first_then].indent == ind + 1u &&
            rs[first_then].code.starts_with_c("if") && !if_head(rs[first_then].code).empty()) {
          int32_t cur_end = find_block_close(rs.data, static_cast<uint32_t>(close), static_cast<uint32_t>(first_then));
          bool saw_else = false;
          while (cur_end >= 0 && cur_end < close && !rs[cur_end].code.eq_c("}")) {
            if (is_else_open(rs[cur_end].code)) saw_else = true;
            else if (!is_else_if_open(rs[cur_end].code, nullptr)) { cur_end = -1; break; }
            cur_end = find_block_close(rs.data, static_cast<uint32_t>(close), static_cast<uint32_t>(cur_end));
          }
          if (cur_end >= 0 && cur_end < close && rs[cur_end].code.eq_c("}") && !saw_else &&
              next_non_blank(rs.data, static_cast<uint32_t>(close), static_cast<uint32_t>(cur_end) + 1u) < 0) {
            single_open_if = true;
          }
        }
        if (!single_open_if) cond2 = true;
      }
    }

    if (cond1 || cond2) {
      bool else_ok = true;
      uint32_t else_nb = 0u, else_eff = 0u;
      for (uint32_t k = static_cast<uint32_t>(close) + 1u; k < static_cast<uint32_t>(eclose); ++k) {
        if (rs[k].blank) continue;
        bool is_else_kw = rs[k].code.starts_with_c("else") && (rs[k].code.n == 4u || !is_word(rs[k].code.p[4]));
        if (rs[k].indent != ind + 1u || rs[k].code.find_char('{') >= 0 || rs[k].code.find_char('}') >= 0 ||
            is_label_code(rs[k].code) || starts_with_ctrl_word(rs[k].code) || is_else_kw) {
          else_ok = false; break;
        }
        ++else_nb;
        if (!is_callee_restore(rs[k].code)) ++else_eff;
      }
      if (else_ok && else_nb >= 1u && else_nb <= 6u && else_eff >= 1u && else_eff <= 2u) {
        Str neg = (cond.find_c("__hex_nzcv") >= 0) ? negate_o0_flag_cond(ctx.arena, cond) : ctx.negate(cond);
        if (!neg.empty() && !neg.starts_with_c("!(")) {
          StrBuf sb;
          sb.push_c(ctx.arena, is_if ? "if (" : "} else if (");
          sb.push_str(ctx.arena, neg);
          sb.push_c(ctx.arena, ") {");
          out.len = 0u;
          for (uint32_t k = 0u; k < i; ++k) out.push(ctx.arena, rs[k]);
          out.push(ctx.arena, clone_rec_code(rs[i], sb.view()));
          for (uint32_t k = static_cast<uint32_t>(close) + 1u; k < static_cast<uint32_t>(eclose); ++k) out.push(ctx.arena, rs[k]);
          out.push(ctx.arena, clone_rec_code(rs[close], str_c("} else {")));
          for (uint32_t k = i + 1u; k < static_cast<uint32_t>(close); ++k) out.push(ctx.arena, rs[k]);
          for (uint32_t k = static_cast<uint32_t>(eclose); k < rs.len; ++k) out.push(ctx.arena, rs[k]);
          return true;
        }
      }
    }

    // Rule B: `} else { if (...) { ... } }` -> `} else if (...) { ... }`
    int32_t first_else = next_non_blank(rs.data, static_cast<uint32_t>(eclose), static_cast<uint32_t>(close) + 1u);
    if (first_else > 0 && rs[first_else].indent == ind + 1u &&
        rs[first_else].code.starts_with_c("if") && !if_head(rs[first_else].code).empty()) {
      int32_t inner_end = find_block_close(rs.data, static_cast<uint32_t>(eclose), static_cast<uint32_t>(first_else));
      while (inner_end >= 0 && inner_end < eclose && !rs[inner_end].code.eq_c("}")) {
        if (!is_else_open(rs[inner_end].code) && !is_else_if_open(rs[inner_end].code, nullptr)) {
          inner_end = -1; break;
        }
        inner_end = find_block_close(rs.data, static_cast<uint32_t>(eclose), static_cast<uint32_t>(inner_end));
      }
      if (inner_end >= 0 && inner_end < eclose && rs[inner_end].code.eq_c("}") &&
          next_non_blank(rs.data, static_cast<uint32_t>(eclose), static_cast<uint32_t>(inner_end) + 1u) < 0) {
        StrBuf sb;
        sb.push_c(ctx.arena, "} else ");
        sb.push_str(ctx.arena, rs[first_else].code);
        out.len = 0u;
        for (uint32_t k = 0u; k < static_cast<uint32_t>(close); ++k) out.push(ctx.arena, rs[k]);
        WorkRec hdr = clone_rec_code(rs[first_else], sb.view());
        hdr.indent = ind;
        out.push(ctx.arena, hdr);
        for (uint32_t k = static_cast<uint32_t>(first_else) + 1u; k <= static_cast<uint32_t>(inner_end); ++k) {
          uint8_t ni = rs[k].blank ? rs[k].indent : (rs[k].indent > 0u ? static_cast<uint8_t>(rs[k].indent - 1u) : 0u);
          out.push(ctx.arena, clone_rec_indent(rs[k], ni));
        }
        for (uint32_t k = static_cast<uint32_t>(eclose) + 1u; k < rs.len; ++k) out.push(ctx.arena, rs[k]);
        return true;
      }
    }
  }
  return false;
}

// ============================================================================
// Pass 6: pass_merge_nested_if (1 change per call)
// ============================================================================
bool pass_merge_nested_if(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank || rs[i].has_lits || !rs[i].code.starts_with_c("if")) continue;
    Str cond1 = if_head(rs[i].code);
    if (cond1.empty()) continue;
    uint8_t ind = rs[i].indent;
    int32_t close = find_block_close(rs.data, rs.len, i);
    if (close < 0 || !rs[close].code.eq_c("}")) continue;
    int32_t first = next_non_blank(rs.data, static_cast<uint32_t>(close), i + 1u);
    if (first < 0 || rs[first].indent != ind + 1u) continue;

    uint32_t inner_idx = static_cast<uint32_t>(first);
    Str cond2{nullptr, 0u};
    if (rs[first].code.starts_with_c("if") && !rs[first].has_lits) {
      cond2 = if_head(rs[first].code);
    } else {
      O0LoadHead o0{};
      if (parse_o0_load_head(ctx.arena, rs.data, static_cast<uint32_t>(first), static_cast<uint32_t>(close), ind + 1u, &o0)) {
        inner_idx = o0.if_idx;
        if (!rs[inner_idx].has_lits) {
          Str raw_c = if_head(rs[inner_idx].code);
          if (!raw_c.empty()) {
            Str dead_regs[8]; uint32_t dr_len = 0u;
            for (uint32_t w = 0u; w < o0.written_len; ++w) dead_regs[dr_len++] = o0.written_regs[w];
            Str eff_c{nullptr, 0u};
            if (o0.has_flag_prod) {
              DecodedO0Cond dec{};
              if (decode_o0_flag_sub_cond(ctx.arena, o0.flag_prod_code, raw_c, &dec)) {
                eff_c = dec.cond;
                dead_regs[dr_len++] = str_c("__hex_nzcv");
                if (!dec.dest.empty()) dead_regs[dr_len++] = dec.dest;
              }
            } else if (raw_c.find_c("__hex_nzcv") < 0) {
              eff_c = raw_c;
            }
            if (!eff_c.empty()) {
              bool all_dead = true;
              for (uint32_t d = 0u; d < dr_len; ++d) {
                if (!is_reg_dead_from(rs.data, rs.len, inner_idx + 1u, ind + 2u, dead_regs[d], ctx.min_ind) ||
                    !is_reg_dead_from(rs.data, rs.len, static_cast<uint32_t>(close) + 1u, ind, dead_regs[d], ctx.min_ind)) {
                  all_dead = false; break;
                }
              }
              if (all_dead) cond2 = subst_regs_in_expr(ctx.arena, eff_c, o0.reg_map, o0.reg_map_len);
            }
          }
        }
      }
    }
    if (cond2.empty() || has_side_effect_cond(cond2) || has_cond_ternary_disallow(cond2)) continue;
    int32_t inner_close = find_block_close(rs.data, static_cast<uint32_t>(close), inner_idx);
    if (inner_close < 0 || inner_close >= close || !rs[inner_close].code.eq_c("}")) continue;
    if (next_non_blank(rs.data, static_cast<uint32_t>(close), static_cast<uint32_t>(inner_close) + 1u) >= 0) continue;

    bool w1 = needs_logical_group(cond1) || cond1.find_c("||") >= 0;
    bool w2 = needs_logical_group(cond2) || cond2.find_c("||") >= 0;
    bool o0v = is_verbose_o0_expr(cond1) || is_verbose_o0_expr(cond2);
    if (cond1.n + (w1 ? 2u : 0u) + cond2.n + (w2 ? 2u : 0u) + 4u > (o0v ? 240u : 104u)) continue;

    StrBuf sb;
    sb.push_c(ctx.arena, "if (");
    if (w1) sb.push_ch(ctx.arena, '(');
    sb.push_str(ctx.arena, cond1);
    if (w1) sb.push_ch(ctx.arena, ')');
    sb.push_c(ctx.arena, " && ");
    if (w2) sb.push_ch(ctx.arena, '(');
    sb.push_str(ctx.arena, cond2);
    if (w2) sb.push_ch(ctx.arena, ')');
    sb.push_c(ctx.arena, ") {");

    out.len = 0u;
    for (uint32_t k = 0u; k < i; ++k) out.push(ctx.arena, rs[k]);
    out.push(ctx.arena, clone_rec_code(rs[i], sb.view()));
    for (uint32_t k = inner_idx + 1u; k < static_cast<uint32_t>(inner_close); ++k) {
      uint8_t ni = rs[k].blank ? rs[k].indent : (rs[k].indent > 0u ? static_cast<uint8_t>(rs[k].indent - 1u) : 0u);
      out.push(ctx.arena, clone_rec_indent(rs[k], ni));
    }
    for (uint32_t k = static_cast<uint32_t>(close); k < rs.len; ++k) out.push(ctx.arena, rs[k]);
    return true;
  }
  return false;
}

// ============================================================================
// Pass 7: pass_simplify_while_one
// ============================================================================
bool pass_simplify_while_one(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  AVec<WorkRec> work;
  for (uint32_t i = 0u; i < rs.len; ++i) work.push(ctx.arena, rs[i]);
  uint8_t* drop = ctx.arena.alloc_zero<uint8_t>(rs.len ? rs.len : 1u);
  if (!drop) return false;
  bool changed = false;

  for (uint32_t i = 0u; i < work.len; ++i) {
    if (drop[i] || work[i].blank || !is_while_one(work[i].code)) continue;
    int32_t close = find_block_close(work.data, work.len, i);
    if (close <= static_cast<int32_t>(i + 1u) || !work[close].code.eq_c("}")) continue;
    uint8_t ind = work[i].indent;
    int32_t first = next_non_blank(work.data, static_cast<uint32_t>(close), i + 1u);
    if (first < 0) continue;

    // 1. Head break
    IfJumpMatch jm{};
    if (match_if_break(work.data, static_cast<uint32_t>(close), static_cast<uint32_t>(first), ind + 1u, &jm)) {
      Str neg = ctx.negate(jm.cond);
      StrBuf sb; sb.push_c(ctx.arena, "while ("); sb.push_str(ctx.arena, neg); sb.push_c(ctx.arena, ") {");
      work[i] = clone_rec_code(work[i], sb.view());
      work[i].lits_idx = jm.lits_idx;
      work[i].has_lits = (jm.lits_idx >= 0) ? 1u : 0u;
      for (uint32_t k = static_cast<uint32_t>(first); k <= jm.end_idx; ++k) drop[k] = 1u;
      changed = true;
      continue;
    }

    // 2. O0 head break / return
    O0LoadHead o0{};
    if (parse_o0_load_head(ctx.arena, work.data, static_cast<uint32_t>(first), static_cast<uint32_t>(close), ind + 1u, &o0)) {
      IfJumpMatch o0_brk{};
      IfReturnBlockMatch o0_ret{};
      bool is_brk = match_if_break(work.data, static_cast<uint32_t>(close), o0.if_idx, ind + 1u, &o0_brk);
      bool is_ret = !is_brk && !is_preceded_by_braceless_parent(work.data, i) &&
                    match_if_return_block(work.data, static_cast<uint32_t>(close), o0.if_idx, ind + 1u, &o0_ret);
      if (is_brk || is_ret) {
        uint32_t end_idx = is_brk ? o0_brk.end_idx : o0_ret.end_idx;
        Str raw_c = is_brk ? o0_brk.cond : o0_ret.cond;
        bool has_lits_hit = is_brk ? (o0_brk.lits_idx >= 0) : (work[o0.if_idx].has_lits != 0u);
        bool has_body = (next_non_blank(work.data, static_cast<uint32_t>(close), end_idx + 1u) >= 0);
        if (!has_lits_hit && end_idx + 1u < static_cast<uint32_t>(close) && has_body &&
            (!is_ret || !has_loop_level_break(work.data, end_idx + 1u, static_cast<uint32_t>(close)))) {
          bool base_ok = true;
          for (uint32_t b = 0u; b < o0.stack_bases_len; ++b) {
            if (is_base_modified_in_range(work.data, work.len, i + 1u, static_cast<uint32_t>(close), o0.stack_bases[b])) {
              base_ok = false; break;
            }
          }
          if (base_ok) {
            Str dead_regs[8]; uint32_t dr_len = 0u;
            for (uint32_t w = 0u; w < o0.written_len; ++w) dead_regs[dr_len++] = o0.written_regs[w];
            Str eff_c{nullptr, 0u};
            if (o0.has_flag_prod) {
              DecodedO0Cond dec{};
              if (decode_o0_flag_sub_cond(ctx.arena, o0.flag_prod_code, raw_c, &dec)) {
                eff_c = dec.cond;
                dead_regs[dr_len++] = str_c("__hex_nzcv");
                if (!dec.dest.empty()) dead_regs[dr_len++] = dec.dest;
              }
            } else if (raw_c.find_c("__hex_nzcv") < 0) {
              eff_c = raw_c;
            }
            if (!eff_c.empty()) {
              int32_t use_lc = (o0.stack_bases_len == 0u) ? close : -1;
              bool all_dead = true;
              for (uint32_t d = 0u; d < dr_len; ++d) {
                if (!is_reg_dead_from(work.data, work.len, end_idx + 1u, ind + 1u, dead_regs[d], ctx.min_ind, 0u, use_lc)) {
                  all_dead = false; break;
                }
                if (is_ret) {
                  if (!is_reg_dead_from(work.data, o0_ret.stmt_end, o0_ret.stmt_start, ind + 1u, dead_regs[d], ctx.min_ind)) {
                    all_dead = false; break;
                  }
                } else {
                  if (!is_reg_dead_from(work.data, work.len, static_cast<uint32_t>(close) + 1u, ind, dead_regs[d], ctx.min_ind)) {
                    all_dead = false; break;
                  }
                }
              }
              if (all_dead) {
                Str subst_c = subst_regs_in_expr(ctx.arena, eff_c, o0.reg_map, o0.reg_map_len);
                Str neg = ctx.negate(subst_c);
                StrBuf sb; sb.push_c(ctx.arena, "while ("); sb.push_str(ctx.arena, neg); sb.push_c(ctx.arena, ") {");
                if (is_brk) {
                  work[i] = clone_rec_code(work[i], sb.view());
                  work[i].lits_idx = -1; work[i].has_lits = 0u;
                  for (uint32_t k = static_cast<uint32_t>(first); k <= end_idx; ++k) drop[k] = 1u;
                  changed = true;
                  continue;
                } else {
                  out.len = 0u;
                  for (uint32_t k = 0u; k < i; ++k) out.push(ctx.arena, work[k]);
                  WorkRec wh = clone_rec_code(work[i], sb.view());
                  wh.lits_idx = -1; wh.has_lits = 0u;
                  out.push(ctx.arena, wh);
                  for (uint32_t k = end_idx + 1u; k <= static_cast<uint32_t>(close); ++k) out.push(ctx.arena, work[k]);
                  for (uint32_t k = o0_ret.stmt_start; k < o0_ret.stmt_end; ++k) {
                    if (!work[k].blank) out.push(ctx.arena, clone_rec_indent(work[k], ind));
                  }
                  for (uint32_t k = static_cast<uint32_t>(close) + 1u; k < work.len; ++k) out.push(ctx.arena, work[k]);
                  return true;
                }
              }
            }
          }
        }
      }
    }

    // C7-005 (test_part3_c7_native): moving if (x == 0) break;
    // after the closing brace loses a body-local int x (or binds an
    // unrelated outer x). The same applies to a moved return sequence.
    auto tail_uses_local = [&](uint32_t start, uint32_t end) {
      for (uint32_t j = i + 1u; j < start; ++j) {
        if (work[j].blank || work[j].indent != ind + 1u) continue;
        Str decl = work[j].code;
        if (!is_simple_decl_code(decl)) continue;
        // Ignore a single initializer. For multiple declarators consider
        // every identifier, since another declaration may follow a comma.
        int32_t eq = decl.find_char('=');
        if (eq >= 0 && decl.find_char(',') < 0) decl = decl.slice(0, eq);
        for (uint32_t pos = 0; pos < decl.n; ) {
          if (!is_ident_start(decl.p[pos])) { ++pos; continue; }
          uint32_t begin = pos++;
          while (pos < decl.n && is_word(decl.p[pos])) ++pos;
          Str token = decl.slice(begin, pos);
          for (uint32_t k = start; k < end; ++k) {
            if (!work[k].blank && expr_has_ident(work[k].code, token)) return true;
          }
        }
      }
      return false;
    };

    // 3. Tail break -> do-while
    int32_t last = prev_non_blank(work.data, close - 1);
    if (last > static_cast<int32_t>(i + 1u)) {
      bool did_tail_brk = false;
      for (int32_t dc = 0; dc <= 2; ++dc) {
        int32_t cand = last - dc;
        if (cand <= static_cast<int32_t>(i + 1u)) break;
        IfJumpMatch tm{};
        if (match_if_break(work.data, static_cast<uint32_t>(close), static_cast<uint32_t>(cand), ind + 1u, &tm) &&
            static_cast<int32_t>(tm.end_idx) == last) {
          int32_t prev_b = prev_non_blank(work.data, cand - 1);
          if (prev_b > static_cast<int32_t>(i) && !is_label_code(work[prev_b].code) &&
              !has_loop_level_continue(work.data, i + 1u, static_cast<uint32_t>(cand)) &&
              !tail_uses_local(cand, tm.end_idx + 1u)) {
            Str neg = ctx.negate(tm.cond);
            StrBuf sb; sb.push_c(ctx.arena, "} while ("); sb.push_str(ctx.arena, neg); sb.push_c(ctx.arena, ");");
            work[i] = clone_rec_code(work[i], str_c("do {"));
            work[i].lits_idx = -1; work[i].has_lits = 0u;
            work[close] = clone_rec_code(work[close], sb.view());
            work[close].lits_idx = tm.lits_idx;
            work[close].has_lits = (tm.lits_idx >= 0) ? 1u : 0u;
            for (uint32_t k = static_cast<uint32_t>(cand); k <= tm.end_idx; ++k) drop[k] = 1u;
            changed = true;
            did_tail_brk = true;
            break;
          }
        }
      }
      if (did_tail_brk) continue;

      // 4. Tail return -> do-while + return stmts
      if (!is_preceded_by_braceless_parent(work.data, i) &&
          work[last].indent == ind + 1u && work[last].code.eq_c("}")) {
        int32_t ifs = last - 1;
        while (ifs > static_cast<int32_t>(i) && (work[ifs].blank || work[ifs].indent > ind + 1u)) --ifs;
        IfReturnBlockMatch trm{};
        if (ifs > static_cast<int32_t>(i + 1u) &&
            match_if_return_block(work.data, static_cast<uint32_t>(close), static_cast<uint32_t>(ifs), ind + 1u, &trm) &&
            static_cast<int32_t>(trm.end_idx) == last) {
          int32_t prev_b = prev_non_blank(work.data, ifs - 1);
          if (prev_b > static_cast<int32_t>(i) && !is_label_code(work[prev_b].code) &&
              !has_loop_level_continue(work.data, i + 1u, static_cast<uint32_t>(ifs)) &&
              !has_loop_level_break(work.data, i + 1u, static_cast<uint32_t>(ifs)) &&
              !tail_uses_local(ifs, trm.end_idx + 1u)) {
            Str neg = ctx.negate(trm.cond);
            StrBuf sb; sb.push_c(ctx.arena, "} while ("); sb.push_str(ctx.arena, neg); sb.push_c(ctx.arena, ");");
            out.len = 0u;
            for (uint32_t k = 0u; k < i; ++k) out.push(ctx.arena, work[k]);
            WorkRec dh = clone_rec_code(work[i], str_c("do {"));
            dh.lits_idx = -1; dh.has_lits = 0u;
            out.push(ctx.arena, dh);
            for (uint32_t k = i + 1u; k < static_cast<uint32_t>(ifs); ++k) out.push(ctx.arena, work[k]);
            WorkRec dw = clone_rec_code(work[close], sb.view());
            dw.lits_idx = work[ifs].lits_idx; dw.has_lits = work[ifs].has_lits;
            out.push(ctx.arena, dw);
            for (uint32_t k = trm.stmt_start; k < trm.stmt_end; ++k) {
              if (!work[k].blank) out.push(ctx.arena, clone_rec_indent(work[k], ind));
            }
            for (uint32_t k = static_cast<uint32_t>(close) + 1u; k < work.len; ++k) out.push(ctx.arena, work[k]);
            return true;
          }
        }
      }
    }

    // 5. Head return -> while + return stmts
    IfReturnBlockMatch hrm{};
    if (!is_preceded_by_braceless_parent(work.data, i) &&
        match_if_return_block(work.data, static_cast<uint32_t>(close), static_cast<uint32_t>(first), ind + 1u, &hrm) &&
        hrm.end_idx + 1u < static_cast<uint32_t>(close) &&
        next_non_blank(work.data, static_cast<uint32_t>(close), hrm.end_idx + 1u) >= 0 &&
        !has_loop_level_break(work.data, hrm.end_idx + 1u, static_cast<uint32_t>(close))) {
      Str neg = ctx.negate(hrm.cond);
      StrBuf sb; sb.push_c(ctx.arena, "while ("); sb.push_str(ctx.arena, neg); sb.push_c(ctx.arena, ") {");
      out.len = 0u;
      for (uint32_t k = 0u; k < i; ++k) out.push(ctx.arena, work[k]);
      WorkRec wh = clone_rec_code(work[i], sb.view());
      wh.lits_idx = work[first].lits_idx; wh.has_lits = work[first].has_lits;
      out.push(ctx.arena, wh);
      for (uint32_t k = hrm.end_idx + 1u; k <= static_cast<uint32_t>(close); ++k) out.push(ctx.arena, work[k]);
      for (uint32_t k = hrm.stmt_start; k < hrm.stmt_end; ++k) {
        if (!work[k].blank) out.push(ctx.arena, clone_rec_indent(work[k], ind));
      }
      for (uint32_t k = static_cast<uint32_t>(close) + 1u; k < work.len; ++k) out.push(ctx.arena, work[k]);
      return true;
    }

    // 6. Mid-head return (up to 5 straight-line setup stmts with __hex_nzcv)
    if (!is_preceded_by_braceless_parent(work.data, i)) {
      uint32_t mid = static_cast<uint32_t>(first);
      uint32_t setup_cnt = 0u;
      bool has_nzcv = false;
      bool ok_mid = true;
      while (mid < static_cast<uint32_t>(close) && setup_cnt < 5u) {
        if (work[mid].blank) { ++mid; continue; }
        if (work[mid].indent != ind + 1u) { ok_mid = false; break; }
        Str c = work[mid].code;
        if (c.starts_with_c("if") && c.n > 2u && (is_ws(c.p[2]) || c.p[2] == '(')) break;
        if (is_label_code(c) || is_simple_decl_code(c) || is_jump_code(c) || has_break_or_cont(c) ||
            starts_with_ctrl_word(c) || c.ends_with_c("{") || c.eq_c("}")) {
          ok_mid = false; break;
        }
        if (c.find_c("__hex_nzcv") >= 0) has_nzcv = true;
        ++setup_cnt; ++mid;
      }
      IfReturnBlockMatch mrm{};
      if (ok_mid && setup_cnt > 0u && has_nzcv && mid < static_cast<uint32_t>(close) &&
          match_if_return_block(work.data, static_cast<uint32_t>(close), mid, ind + 1u, &mrm) &&
          mrm.end_idx + 1u < static_cast<uint32_t>(close) &&
          next_non_blank(work.data, static_cast<uint32_t>(close), mrm.end_idx + 1u) >= 0 &&
          !has_loop_level_break(work.data, i + 1u, static_cast<uint32_t>(close))) {
        out.len = 0u;
        for (uint32_t k = 0u; k <= mid; ++k) out.push(ctx.arena, work[k]);
        out.push(ctx.arena, make_synth_rec(-1, ind + 2u, str_c("break;"), -1, HEX_STRUCT_KIND_STMT, true));
        out.push(ctx.arena, work[mrm.end_idx]);
        for (uint32_t k = mrm.end_idx + 1u; k <= static_cast<uint32_t>(close); ++k) out.push(ctx.arena, work[k]);
        for (uint32_t k = mrm.stmt_start; k < mrm.stmt_end; ++k) {
          if (!work[k].blank) out.push(ctx.arena, clone_rec_indent(work[k], ind));
        }
        for (uint32_t k = static_cast<uint32_t>(close) + 1u; k < work.len; ++k) out.push(ctx.arena, work[k]);
        return true;
      }
    }
  }
  if (!changed) return false;
  out.len = 0u;
  for (uint32_t i = 0u; i < work.len; ++i) if (!drop[i]) out.push(ctx.arena, work[i]);
  return true;
}

// ============================================================================
// Pass 8: pass_while_to_for
// ============================================================================
bool pass_while_to_for(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  AVec<WorkRec> work;
  for (uint32_t i = 0u; i < rs.len; ++i) work.push(ctx.arena, rs[i]);
  uint8_t* drop = ctx.arena.alloc_zero<uint8_t>(rs.len ? rs.len : 1u);
  if (!drop) return false;
  bool changed = false;

  for (uint32_t i = 0u; i < work.len; ++i) {
    if (drop[i] || work[i].blank) continue;
    Str cond;
    if (!is_while_head_non_one(work[i].code, &cond)) continue;
    int32_t close = find_block_close(work.data, work.len, i);
    if (close <= static_cast<int32_t>(i + 1u) || !work[close].code.eq_c("}")) continue;
    uint8_t ind = work[i].indent;
    int32_t step_idx = prev_non_blank(work.data, close - 1);
    if (step_idx <= static_cast<int32_t>(i) || work[step_idx].indent != ind + 1u) continue;

    SimpleStep step{};
    bool has_step = parse_simple_step(work[step_idx].code, &step);
    bool step_is_stack = false;
    Str step_slot = step.var_name;
    Str step_base{nullptr, 0u};
    int64_t step_off = 0;
    bool step_has_off = false;
    Str step_clean_override{nullptr, 0u};
    uint32_t step_start_idx = static_cast<uint32_t>(step_idx);
    uint32_t step_drop[4]; uint32_t step_drop_len = 0u;
    int32_t extra_drop_idx = -1;

    // B. SSA phi-copy tail
    if (!has_step) {
      SimpleInit si{};
      if (parse_simple_init(work[step_idx].code, &si) && is_single_ident(si.rhs) &&
          !si.rhs.eq(si.var_name) && expr_has_ident(cond, si.var_name)) {
        const IdentStats& stats = ctx.get_ident_stats(rs.data, rs.len);
        int32_t pnb = prev_non_blank(work.data, step_idx - 1);
        if (stats.count_of(si.rhs) == 2u && !stats.is_addr_taken(si.rhs) &&
            (pnb < 0 || !is_label_code(work[pnb].code))) {
          uint32_t back = 0u;
          for (int32_t k = step_idx - 1; k > static_cast<int32_t>(i) && back < 4u; --k) {
            if (work[k].blank) continue;
            ++back;
            if (work[k].indent != ind + 1u || is_label_code(work[k].code)) break;
            SimpleInit ti{};
            if (!parse_simple_init(work[k].code, &ti)) break;
            if (ti.var_name.eq(si.rhs)) {
              int32_t tp = prev_non_blank(work.data, k - 1);
              if (tp >= 0 && is_label_code(work[tp].code)) break;
              StrBuf cand_s;
              cand_s.push_str(ctx.arena, si.var_name);
              cand_s.push_c(ctx.arena, " = ");
              cand_s.push_str(ctx.arena, ti.rhs);
              cand_s.push_ch(ctx.arena, ';');
              if (parse_simple_step(cand_s.view(), &step)) {
                has_step = true;
                step_slot = step.var_name;
                extra_drop_idx = k;
              }
              break;
            }
            if (!is_pure_scalar_assign(ti) || ti.var_name.eq(si.var_name) || expr_has_ident(ti.rhs, si.rhs)) break;
          }
        }
      }
    }

    // C. O0 3-line load-modify-store step
    if (!has_step) {
      O0SlotAssign store_a{};
      if (!work[step_idx].has_lits && parse_o0_slot_assign(work[step_idx].code, &store_a)) {
        bool stack_clean = true;
        if (store_a.is_stack) {
          for (int32_t k = static_cast<int32_t>(i) + 1; k <= step_idx - 3; ++k) {
            if (work[k].blank) continue;
            if (work[k].code.find_c("__hex_nzcv") >= 0 || is_x_scratch_lhs(work[k].code)) {
              stack_clean = false; break;
            }
          }
        }
        Str reg = strip_cast_and_parens(store_a.rhs);
        if (stack_clean && is_single_ident(reg) && !reg.eq(store_a.slot) && !expr_has_ident(cond, reg)) {
          int32_t mod_idx = prev_non_blank(work.data, step_idx - 1);
          int32_t load_idx = (mod_idx > static_cast<int32_t>(i)) ? prev_non_blank(work.data, mod_idx - 1) : -1;
          if (mod_idx > static_cast<int32_t>(i) && load_idx > static_cast<int32_t>(i) &&
              work[mod_idx].indent == ind + 1u && work[load_idx].indent == ind + 1u &&
              !work[mod_idx].has_lits && !work[load_idx].has_lits) {
            Str lr, lval;
            SimpleStep ms{};
            if (parse_simple_assign_expr(work[load_idx].code, &lr, &lval) && lr.eq(reg) && lval.eq(store_a.slot) &&
                parse_simple_step(work[mod_idx].code, &ms) && ms.var_name.eq(reg)) {
              bool in_cond = store_a.is_stack ? false : expr_has_ident(cond, store_a.slot);
              // Exact substring check for stack slot
              if (store_a.is_stack) {
                in_cond = false;
                for (uint32_t p = 0u; p + store_a.slot.n <= cond.n; ++p) {
                  if (bytes_eq(cond.p + p, store_a.slot.p, store_a.slot.n)) { in_cond = true; break; }
                }
              }
              bool base_ok = !store_a.is_stack || !is_base_modified_in_range(work.data, work.len, i + 1u, static_cast<uint32_t>(close), store_a.base);
              if (in_cond && base_ok &&
                  is_reg_dead_from(work.data, work.len, static_cast<uint32_t>(close) + 1u, ind, reg, ctx.min_ind) &&
                  is_reg_dead_from(work.data, work.len, i + 1u, ind + 1u, reg, ctx.min_ind, 0u, close)) {
                // Parse `reg = [(cast)] (? reg (+|-) imm )?`
                Str mexpr = ms.expr;
                uint32_t mp = reg.n;
                while (mp < mexpr.n && is_ws(mexpr.p[mp])) ++mp;
                char mop = '\0';
                Str mimm{nullptr, 0u};
                uint8_t mod_bits = 0u;
                if (mp < mexpr.n && mexpr.p[mp] == '=' && (mp + 1u >= mexpr.n || mexpr.p[mp + 1u] != '=')) {
                  Str mrest = mexpr.slice(mp + 1u, mexpr.n).trim();
                  Str mcp, mci;
                  if (parse_o0_cast_prefix(mrest, &mcp, &mci)) {
                    mod_bits = type_bits(mcp);
                    mrest = mci;
                  }
                  mrest = strip_outer_parens(mrest);
                  if (mrest.n > reg.n && bytes_eq(mrest.p, reg.p, reg.n) && !is_word(mrest.p[reg.n])) {
                    uint32_t q = reg.n;
                    while (q < mrest.n && is_ws(mrest.p[q])) ++q;
                    if (q < mrest.n && (mrest.p[q] == '+' || mrest.p[q] == '-')) {
                      mop = mrest.p[q++];
                      while (q < mrest.n && is_ws(mrest.p[q])) ++q;
                      mimm = mrest.slice(q, mrest.n).trim();
                    }
                  }
                }
                while (mimm.n > 0u && (mimm.p[mimm.n - 1u] == 'u' || mimm.p[mimm.n - 1u] == 'U' ||
                                       mimm.p[mimm.n - 1u] == 'l' || mimm.p[mimm.n - 1u] == 'L')) --mimm.n;
                uint8_t slot_bits = store_a.is_stack ? type_bits(store_a.slot_type) : ctx.get_ident_stats(rs.data, rs.len).bits_of(store_a.slot);
                if (mop != '\0' && is_int_lit_token(mimm) && mimm.p[0] != '-' && !(mod_bits == 32u && slot_bits == 64u)) {
                  StrBuf sb;
                  if (mimm.eq_c("1") || mimm.eq_c("0x1") || mimm.eq_c("0X1")) {
                    sb.push_c(ctx.arena, mop == '+' ? "++" : "--");
                    sb.push_str(ctx.arena, store_a.slot);
                  } else {
                    sb.push_str(ctx.arena, store_a.slot);
                    sb.push_ch(ctx.arena, ' '); sb.push_ch(ctx.arena, mop); sb.push_c(ctx.arena, "= ");
                    sb.push_str(ctx.arena, mimm);
                  }
                  has_step = true;
                  step.var_name = store_a.slot;
                  step.expr = sb.view();
                  step_clean_override = step.expr;
                  step_slot = store_a.slot;
                  step_is_stack = store_a.is_stack;
                  step_base = store_a.base;
                  step_off = store_a.offset;
                  step_has_off = store_a.has_offset;
                  step_start_idx = static_cast<uint32_t>(load_idx);
                  step_drop[0] = static_cast<uint32_t>(load_idx);
                  step_drop[1] = static_cast<uint32_t>(mod_idx);
                  step_drop[2] = static_cast<uint32_t>(step_idx);
                  step_drop_len = 3u;
                }
              }
            }
          }
        }
      }
    }

    if (!has_step) continue;
    if (!step_is_stack && !expr_has_ident(cond, step.var_name)) continue;
    int32_t before_step = prev_non_blank(work.data, static_cast<int32_t>(step_start_idx) - 1);
    if (before_step >= 0 && is_label_code(work[before_step].code)) continue;
    if (has_loop_level_continue(work.data, i + 1u, step_start_idx)) continue;

    // 3. Init search (up to 3 intervening pure scalar assigns)
    int32_t init_idx = -1;
    int32_t init_extra_idx = -1;
    Str init_expr{nullptr, 0u};
    O0SlotAssign inter[4];
    uint32_t inter_len = 0u;
    for (int32_t k = static_cast<int32_t>(i) - 1; k >= 0 && inter_len <= 3u; --k) {
      if (drop[k] || work[k].blank) continue;
      if (work[k].indent != ind || is_label_code(work[k].code)) break;
      O0SlotAssign cand{};
      if (!parse_o0_slot_assign(work[k].code, &cand)) break;
      if (cand.slot.eq(step_slot)) {
        if (is_preceded_by_braceless_parent(work.data, static_cast<uint32_t>(k))) break;
        bool can_hoist = true;
        auto contains_sub = [](Str hay, Str needle) -> bool {
          if (needle.empty() || needle.n > hay.n) return false;
          for (uint32_t p = 0u; p + needle.n <= hay.n; ++p) {
            if (bytes_eq(hay.p + p, needle.p, needle.n)) return true;
          }
          return false;
        };
        for (uint32_t m = 0u; m < inter_len; ++m) {
          if (inter[m].is_stack && step_is_stack) {
            if (!inter[m].base.eq(step_base) || !inter[m].has_offset || !step_has_off) { can_hoist = false; break; }
            int64_t diff = inter[m].offset - step_off;
            if (diff < 0) diff = -diff;
            if (diff < 8) { can_hoist = false; break; }
          }
          bool r1 = step_is_stack ? contains_sub(inter[m].rhs, step_slot) : expr_has_ident(inter[m].rhs, step_slot);
          bool r2 = inter[m].is_stack ? contains_sub(cand.rhs, inter[m].slot) : expr_has_ident(cand.rhs, inter[m].slot);
          if (r1 || r2) { can_hoist = false; break; }
        }
        SimpleInit csi{cand.slot, cand.rhs, cand.expr};
        if (can_hoist && (inter_len == 0u || is_pure_scalar_assign(csi))) {
          Str rhs_reg = strip_cast_and_parens(cand.rhs);
          bool did_o0_2line = false;
          if (inter_len == 0u && is_single_ident(rhs_reg) && !rhs_reg.eq(step_slot)) {
            int32_t pk = k - 1;
            while (pk >= 0 && (drop[pk] || work[pk].blank)) --pk;
            if (pk >= 0 && work[pk].indent == ind &&
                !is_preceded_by_braceless_parent(work.data, static_cast<uint32_t>(pk))) {
              SimpleInit p_init{};
              if (parse_simple_init(work[pk].code, &p_init) && p_init.var_name.eq(rhs_reg) &&
                  is_int_lit_token(p_init.rhs) &&
                  is_reg_dead_from(work.data, work.len, static_cast<uint32_t>(close) + 1u, ind, rhs_reg, ctx.min_ind) &&
                  is_reg_dead_from(work.data, work.len, i + 1u, ind + 1u, rhs_reg, ctx.min_ind, 0u, close)) {
                StrBuf sb; sb.push_str(ctx.arena, cand.slot); sb.push_c(ctx.arena, " = "); sb.push_str(ctx.arena, p_init.rhs);
                init_expr = sb.view();
                init_idx = k;
                init_extra_idx = pk;
                did_o0_2line = true;
              }
            }
          }
          if (!did_o0_2line) {
            if (!(!step_clean_override.empty() && is_o0_scratch_reg(rhs_reg))) {
              init_idx = k;
              init_expr = cand.expr;
            }
          }
        }
        break;
      }
      SimpleInit csi{cand.slot, cand.rhs, cand.expr};
      if (!is_pure_scalar_assign(csi)) break;
      if (cand.is_stack && (!step_is_stack || !cand.has_offset)) break;
      if (inter_len >= 3u) break;
      inter[inter_len++] = cand;
    }

    bool has_other_body = false;
    for (uint32_t k = i + 1u; k < step_start_idx; ++k) {
      if (!work[k].blank && static_cast<int32_t>(k) != extra_drop_idx) { has_other_body = true; break; }
    }
    if (init_idx < 0 && !has_other_body) continue;

    Str clean_step = !step_clean_override.empty()
        ? step_clean_override
        : simplify_step_expr(ctx.arena, step.var_name, step.expr, ctx.get_ident_stats(rs.data, rs.len));
    StrBuf sb;
    sb.push_c(ctx.arena, "for (");
    if (!init_expr.empty()) sb.push_str(ctx.arena, init_expr);
    sb.push_c(ctx.arena, "; ");
    sb.push_str(ctx.arena, cond);
    sb.push_c(ctx.arena, "; ");
    sb.push_str(ctx.arena, clean_step);
    sb.push_c(ctx.arena, ") {");
    work[i] = clone_rec_code(work[i], sb.view());
    if (init_idx >= 0) drop[init_idx] = 1u;
    if (init_extra_idx >= 0) drop[init_extra_idx] = 1u;
    if (step_drop_len > 0u) {
      for (uint32_t d = 0u; d < step_drop_len; ++d) drop[step_drop[d]] = 1u;
    } else {
      drop[step_idx] = 1u;
    }
    if (extra_drop_idx >= 0) drop[extra_drop_idx] = 1u;
    changed = true;
  }

  if (!changed) return false;
  out.len = 0u;
  for (uint32_t i = 0u; i < work.len; ++i) if (!drop[i]) out.push(ctx.arena, work[i]);
  return true;
}

// #10201 (test_part3_c7_native, ida-structure.test.mjs): <% and %>
// open and close C blocks. A uint32_t i in such a block can hide a
// volatile uint8_t parameter. Reject alternate tokens, line splices,
// unmasked comments and directives the brace scan cannot interpret.
static bool unresolved_do_scope(Str code) {
  return code.find_c("<%") >= 0 || code.find_c("%>") >= 0 || code.find_c("%:") >= 0 ||
         code.find_c("??") >= 0 || code.find_char('#') >= 0 || code.find_char('\\') >= 0 ||
         code.find_c("/*") >= 0 || code.find_c("*/") >= 0 || code.find_c("//") >= 0 ||
         code.find_char('\n') >= 0 || code.find_char('\r') >= 0;
}

// #10201 r5063521973 (test_part3_c7_native, part3-c6.test.mjs): a
// lower-indented case label does not end the scope of uint8_t i. Using
// the shadowed uint32_t parameter would let i = 256 skip work(0).
// Walk lexical braces backwards. Require a unique, unambiguous declaration
// or a signature parameter with no possible intervening declaration.
static uint32_t do_integer_type_at(StructCtx& ctx, const AVec<WorkRec>& rs, int32_t at, Str name) {
  uint32_t closed = 0u, local = 0u;
  for (int32_t k = at - 1; k >= 0; --k) {
    if (rs[k].blank) continue;
    const Str code = rs[k].code;
    // A local typedef can change the meaning of a familiar integer alias.
    if (unresolved_do_scope(code) || code.has_word(str_c("typedef"))) return 0u;
    if (code.has_word(name)) {
      if (closed || local || code.find_char(';') != static_cast<int32_t>(code.n - 1u)) return 0u;
      const auto decl = hex_style::parse_decl(code);
      if (!decl.valid || !decl.name.eq(name)) return 0u;
      local = do_integer_info(decl.type);
      if (!local) return 0u;
    }
    // Only canonical block edges (including "} else {") are understood.
    for (uint32_t p = code.n; p > 0u; --p) {
      if (code.p[p - 1u] == '}') {
        if (p != 1u) return 0u;
        ++closed;
      } else if (code.p[p - 1u] == '{') {
        if (p != code.n) return 0u;
        if (closed) --closed;
      }
    }
  }
  if (closed) return 0u;
  const auto& stats = ctx.get_ident_stats(rs.data, rs.len);
  const int32_t idx = stats.find(name);
  const uint32_t param = idx >= 0 ? stats.entries[idx].param_info : 0u;
  if (local && param) return 0u;
  return local ? local : param;
}

// #10201 (test_part3_c7_native, ida-structure.test.mjs): moving --i
// past a body-local i changes its binding. Admit only a straight-line
// sequence of ordinary calls and assignments before the unconditional
// step. A declaration, label or unrecognized statement blocks the move.
static bool do_body_allows_step(const WorkRec* rs, int32_t begin, int32_t end) {
  for (int32_t k = begin; k < end; ++k) {
    if (rs[k].blank) continue;
    const Str c = rs[k].code;
    if (c.empty() || !is_ident_start(c.p[0]) || !c.ends_with_c(";") ||
        c.find_char(';') != static_cast<int32_t>(c.n - 1u) || unresolved_do_scope(c) ||
        c.find_char('{') >= 0 || c.find_char('}') >= 0 || is_simple_decl_code(c)) return false;
    uint32_t p = 1u;
    while (p < c.n && is_word(c.p[p])) ++p;
    if (starts_with_ctrl_word(c)) return false;
    const Str rest = c.slice(p, c.n - 1u).trim();
    if (rest.starts_with_c("(") && match_paren(rest, 0u) == static_cast<int32_t>(rest.n - 1u)) {
      // #10201 (part3-c6.test.mjs): counter_t(i); can declare a new i.
      // Without typedef information, accept only arguments that cannot
      // start a parenthesized declarator, such as work(+i) or work(p, i).
      const Str args = rest.slice(1u, rest.n - 1u).trim();
      if (args.empty() || is_digit(args.p[0]) || args.p[0] == '+' || args.p[0] == '-') continue;
      uint32_t first = 0u;
      while (first < args.n && is_word(args.p[first])) ++first;
      if (first && args.slice(first, args.n).trim_start().starts_with_c(",")) continue;
      return false;
    }
    if (!rest.starts_with_c("=") && !rest.starts_with_c("+=") && !rest.starts_with_c("-=")) return false;
  }
  return true;
}

// #10201 (ida-structure.test.mjs): i -= delta cannot leave delta's scope.
// Keep the original arithmetic for literal steps. Only an unsuffixed int
// unit permits ++/-- here: i = INT32_MAX; i = i + 1U uses unsigned addition.
static Str do_header_step(VolatileArena& arena, const SimpleStep& step) {
  const Str expr = step.expr;
  if (expr.starts_with_c("++") || expr.starts_with_c("--") ||
      expr.ends_with_c("++") || expr.ends_with_c("--")) return expr;
  Str op = expr.slice(step.var_name.n, expr.n).trim();
  if (op.starts_with_c("+=") || op.starts_with_c("-=") || op.starts_with_c("*="))
    return is_int_lit_token(op.slice(2u, op.n)) ? expr : Str{};
  if (op.starts_with_c("<<=") || op.starts_with_c(">>="))
    return is_int_lit_token(op.slice(3u, op.n)) ? expr : Str{};
  if (!op.starts_with_c("=")) return {};
  const Str rhs = op.slice(1u, op.n).trim();
  if (rhs.n <= step.var_name.n || !rhs.slice(0u, step.var_name.n).eq(step.var_name)) return {};
  op = rhs.slice(step.var_name.n, rhs.n).trim();
  if (!op.starts_with_c("+") && !op.starts_with_c("-")) return {};
  const Str imm = op.slice(1u, op.n).trim();
  if (!is_int_lit_token(imm)) return {};
  if (!imm.eq_c("1")) return expr;
  StrBuf sb;
  sb.push_c(arena, op.p[0] == '+' ? "++" : "--");
  sb.push_str(arena, step.var_name);
  return sb.view();
}

// ============================================================================
// Pass 9: pass_do_while_to_for
// ============================================================================
bool pass_do_while_to_for(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  AVec<WorkRec> work;
  for (uint32_t i = 0u; i < rs.len; ++i) work.push(ctx.arena, rs[i]);
  uint8_t* drop = ctx.arena.alloc_zero<uint8_t>(rs.len ? rs.len : 1u);
  if (!drop) return false;
  bool changed = false;

  for (uint32_t i = 0u; i < work.len; ++i) {
    if (drop[i] || work[i].blank || !work[i].code.eq_c("do {")) continue;
    int32_t close = find_block_close(work.data, work.len, i);
    if (close <= static_cast<int32_t>(i + 1u)) continue;
    Str cond;
    if (!is_do_while_close(work[close].code, &cond)) continue;
    uint8_t ind = work[i].indent;
    int32_t step_idx = prev_non_blank(work.data, close - 1);
    if (step_idx <= static_cast<int32_t>(i) || work[step_idx].indent != ind + 1u) continue;

    SimpleStep step{};
    int32_t extra_drop_idx = -1;
    Str copy_temp{};
    if (!parse_simple_step(work[step_idx].code, &step)) {
      // #10201 (ida-structure.test.mjs): only fold adjacent copies.
      // A later write could change the operands of a deferred increment.
      SimpleInit copy{}, update{};
      const int32_t prev = prev_non_blank(work.data, step_idx - 1);
      if (prev <= static_cast<int32_t>(i) || work[prev].indent != ind + 1u ||
          !parse_simple_init(work[step_idx].code, &copy) || !is_single_ident(copy.rhs) ||
          copy.rhs.eq(copy.var_name) || !parse_simple_init(work[prev].code, &update) ||
          !update.var_name.eq(copy.rhs)) continue;
      const IdentStats& stats = ctx.get_ident_stats(rs.data, rs.len);
      if (stats.count_of(copy.rhs) != 2u || stats.is_addr_taken(copy.rhs)) continue;
      StrBuf cs;
      cs.push_str(ctx.arena, copy.var_name);
      cs.push_c(ctx.arena, " = ");
      cs.push_str(ctx.arena, update.rhs);
      cs.push_ch(ctx.arena, ';');
      if (!parse_simple_step(cs.view(), &step)) continue;
      copy_temp = copy.rhs;
      extra_drop_idx = prev;
    }
    if (!expr_has_ident(cond, step.var_name)) continue;
    const int32_t step_start = extra_drop_idx >= 0 ? extra_drop_idx : step_idx;
    if (!do_body_allows_step(work.data, static_cast<int32_t>(i) + 1, step_start)) continue;
    const Str clean_step = do_header_step(ctx.arena, step);
    if (clean_step.empty()) continue;

    // Init search
    int32_t init_idx = -1;
    SimpleInit found_init{};
    SimpleInit inter[4]; uint32_t inter_len = 0u;
    for (int32_t k = static_cast<int32_t>(i) - 1; k >= 0 && inter_len <= 3u; --k) {
      if (drop[k] || work[k].blank) continue;
      if (work[k].indent != ind || is_label_code(work[k].code)) break;
      SimpleInit cand{};
      if (!parse_simple_init(work[k].code, &cand)) break;
      if (cand.var_name.eq(step.var_name)) {
        if (is_preceded_by_braceless_parent(work.data, static_cast<uint32_t>(k))) break;
        bool ok_h = true;
        for (uint32_t m = 0u; m < inter_len; ++m) {
          if (expr_has_ident(inter[m].rhs, step.var_name) || expr_has_ident(cand.rhs, inter[m].var_name)) {
            ok_h = false; break;
          }
        }
        if (ok_h && (inter_len == 0u || is_pure_scalar_assign(cand))) {
          init_idx = k;
          found_init = cand;
        }
        break;
      }
      if (!is_pure_scalar_assign(cand) || inter_len >= 3u) break;
      inter[inter_len++] = cand;
    }
    if (init_idx < 0) continue;

    // 3-stage static proof of first iteration
    BigConst init_val = parse_const_big(found_init.rhs);
    // #10201 r5063521973: uint8_t i; i = 256; do { work(i); ++i; }
    // while (i != 0); must run work(0). Both the direct and guarded proofs
    // use the literal, so require assignment to preserve it before either.
    // See cpp/tests/test_part3_c7_native.cpp and tests/decompiler/part3-c6.test.mjs.
    // Even 0 and 1 would introduce an observable read of volatile int i
    // before work(i). Require a known nonvolatile type on every path.
    const uint32_t dst = do_integer_type_at(ctx, rs, init_idx, step.var_name);
    if (!dst) continue;
    // Removing a volatile or narrowing copy (uint8_t t at i = 255)
    // would lose a store or change the result of the step.
    if (!copy_temp.empty() && do_integer_type_at(ctx, rs, init_idx, copy_temp) != dst) continue;
    if (init_val.valid && (init_val.overflow_u64 || init_val.mag > do_init_limit(dst, init_val.neg))) continue;
    bool proven = do_cond_statically_true(ctx, step.var_name, init_val, cond);

    // C7-001/008 (test_part3_c7_native): "i < n" before i = n
    // proves nothing after the assignment. Check every dependency between
    // either guard and the do, including writes on both sides of the init.
    auto remains_true = [&](GuardProof proof, int32_t guard_idx, const Str* mid_vars, uint32_t mid_len) {
      if (proof.kind == GuardProofKind::None) return false;
      // #10201 (test_part3_c7_native, ida-structure.test.mjs): if n is a
      // float typedef, n >= 16777217 can hold at 16777216 after rounding.
      // An unordered n also falls through n <= 0. Neither proves i < n.
      if (proof.kind == GuardProofKind::BoundVar &&
          !do_integer_type_at(ctx, rs, guard_idx, proof.bound_var)) return false;
      // #10201 (test_part3_c7_native, part3-c6.test.mjs): n != 0 at
      // n=256 does not imply i != 0 after uint8_t i = n. Check the types
      // at the guard and assignment before carrying the predicate across.
      if (proof.kind == GuardProofKind::InitVar) {
        const uint32_t src = do_integer_type_at(ctx, rs, guard_idx, proof.bound_var);
        if (!do_assignment_preserves_range(dst, src)) return false;
      }
      auto invalidates = [&](Str name) {
        return proof.kind == GuardProofKind::DirectTrue
                   ? expr_has_ident(cond, name) : proof.bound_var.eq(name);
      };
      if (invalidates(found_init.var_name)) return false;
      for (uint32_t m = 0; m < mid_len; ++m) if (invalidates(mid_vars[m])) return false;
      for (uint32_t m = 0; m < inter_len; ++m) if (invalidates(inter[m].var_name)) return false;
      return true;
    };

    // Stage 2: preceding early-exit guard at same indent
    if (!proven) {
      Str mid_vars[6]; uint32_t mid_len = 0u;
      for (int32_t k = init_idx - 1; k >= 0; --k) {
        if (drop[k] || work[k].blank) continue;
        if (work[k].indent != ind || is_label_code(work[k].code)) break;
        if (work[k].code.eq_c("}")) {
          // Find matching `if (...) {`
          int32_t open = -1;
          for (int32_t j = k - 1; j >= 0; --j) {
            if (work[j].blank) continue;
            if (work[j].indent == ind) { open = j; break; }
            if (work[j].indent < ind) break;
          }
          if (open >= 0 && work[open].code.starts_with_c("if")) {
            Str gc = if_head(work[open].code);
            int32_t last_b = prev_non_blank(work.data, k - 1);
            if (!gc.empty() && last_b > open && work[last_b].indent == ind + 1u && is_jump_code(work[last_b].code)) {
              GuardProof gp = guard_proves_do_cond(ctx, ctx.negate(gc), step.var_name, init_val, found_init.rhs, cond);
              proven = remains_true(gp, open, mid_vars, mid_len);
            }
          }
          break;
        }

        SimpleInit mi{};
        if (mid_len < 6u && parse_simple_init(work[k].code, &mi) && is_pure_scalar_assign(mi)) {
          mid_vars[mid_len++] = mi.var_name;
          continue;
        }
        break;
      }
    }

    // Stage 3: enclosing `if (gc) {` at ind - 1
    if (!proven && ind > 0u) {
      Str mid_vars[6]; uint32_t mid_len = 0u;
      for (int32_t k = init_idx - 1; k >= 0; --k) {
        if (drop[k] || work[k].blank) continue;
        if (work[k].indent == ind - 1u) {
          if (work[k].code.starts_with_c("if")) {
            Str gc = if_head(work[k].code);
            if (!gc.empty()) {
              GuardProof gp = guard_proves_do_cond(ctx, gc, step.var_name, init_val, found_init.rhs, cond);
              proven = remains_true(gp, k, mid_vars, mid_len);
            }
          }
          break;
        }
        if (work[k].indent != ind || is_label_code(work[k].code)) break;
        SimpleInit mi{};
        if (mid_len < 6u && parse_simple_init(work[k].code, &mi) && is_pure_scalar_assign(mi)) {
          mid_vars[mid_len++] = mi.var_name;
          continue;
        }
        break;
      }
    }
    if (!proven) continue;

    StrBuf sb;
    sb.push_c(ctx.arena, "for (");
    sb.push_str(ctx.arena, found_init.expr);
    sb.push_c(ctx.arena, "; ");
    sb.push_str(ctx.arena, cond);
    sb.push_c(ctx.arena, "; ");
    sb.push_str(ctx.arena, clean_step);
    sb.push_c(ctx.arena, ") {");
    work[i] = clone_rec_code(work[i], sb.view());
    work[i].lits_idx = work[close].lits_idx;
    work[i].has_lits = work[close].has_lits;
    work[close] = clone_rec_code(work[close], str_c("}"));
    work[close].lits_idx = -1;
    work[close].has_lits = 0u;
    drop[init_idx] = 1u;
    drop[step_idx] = 1u;
    if (extra_drop_idx >= 0) drop[extra_drop_idx] = 1u;
    changed = true;
  }

  if (!changed) return false;
  out.len = 0u;
  for (uint32_t i = 0u; i < work.len; ++i) if (!drop[i]) out.push(ctx.arena, work[i]);
  return true;
}

// ============================================================================
// Pass 10: pass_collapse_o0_return_epilogue
// ============================================================================
bool pass_collapse_o0_return_epilogue(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  AVec<WorkRec> work;
  for (uint32_t i = 0u; i < rs.len; ++i) work.push(ctx.arena, rs[i]);
  uint8_t* drop = ctx.arena.alloc_zero<uint8_t>(rs.len ? rs.len : 1u);
  if (!drop) return false;
  bool changed = false;

  for (uint32_t i = 2u; i < work.len; ++i) {
    if (drop[i] || work[i].blank || work[i].has_lits) continue;
    Str ret_cast, ret_reg;
    if (!parse_o0_ret_reg(work[i].code, &ret_cast, &ret_reg)) continue;
    if (!is_o0_scratch_reg(ret_reg)) continue;
    uint8_t ind = work[i].indent;
    int32_t p1 = static_cast<int32_t>(i) - 1;
    while (p1 >= 0 && (drop[p1] || work[p1].blank)) --p1;
    if (p1 < 1 || work[p1].indent != ind || work[p1].has_lits ||
        is_preceded_by_braceless_parent(work.data, static_cast<uint32_t>(p1))) continue;
    Str lhs1, rhs1;
    if (!parse_simple_assign_expr(work[p1].code, &lhs1, &rhs1) || !lhs1.eq(ret_reg)) continue;
    if (rhs1.n > 80u || rhs1.find_char(';') >= 0 || rhs1.find_char('{') >= 0 ||
        rhs1.find_char('}') >= 0 || rhs1.find_c("__hexlit") >= 0) continue;
    if (!is_o0_local_slot_name(rhs1)) continue;
    const IdentStats& stats = ctx.get_ident_stats(rs.data, rs.len);
    if (stats.is_addr_taken(rhs1)) continue;

    int32_t p2 = p1 - 1;
    while (p2 >= 0 && (drop[p2] || work[p2].blank)) --p2;
    if (p2 < 0 || work[p2].indent != ind || work[p2].has_lits ||
        is_preceded_by_braceless_parent(work.data, static_cast<uint32_t>(p2))) continue;
    Str lhs2, rhs2;
    if (!parse_simple_assign_expr(work[p2].code, &lhs2, &rhs2) || !lhs2.eq(rhs1)) continue;
    if (rhs2.n > 80u || rhs2.find_char(';') >= 0 || rhs2.find_char('{') >= 0 ||
        rhs2.find_char('}') >= 0 || rhs2.find_c("__hexlit") >= 0) continue;

    Str combined = rhs2;
    Str c_pfx, c_in;
    if (!ret_cast.empty() && parse_o0_cast_prefix(combined, &c_pfx, &c_in) &&
        type_bits(c_pfx) > 0u && type_bits(ret_cast) == type_bits(c_pfx)) {
      combined = c_in;
    }

    int32_t p3_drop = -1;
    if (is_o0_scratch_reg(combined) && !stats.is_addr_taken(combined)) {
      int32_t p3 = p2 - 1;
      while (p3 >= 0 && (drop[p3] || work[p3].blank)) --p3;
      if (p3 >= 0 && work[p3].indent == ind && !work[p3].has_lits &&
          !is_preceded_by_braceless_parent(work.data, static_cast<uint32_t>(p3))) {
        Str lhs3, rhs3;
        if (parse_simple_assign_expr(work[p3].code, &lhs3, &rhs3) && lhs3.eq(combined) &&
            rhs3.n <= 72u && rhs3.find_char(';') < 0 && rhs3.find_char('{') < 0 &&
            rhs3.find_char('}') < 0 && rhs3.find_c("__hexlit") < 0) {
          combined = rhs3;
          p3_drop = p3;
        }
      }
    }
    work[i] = clone_rec_code(work[i], format_cast_return(ctx.arena, ret_cast, combined));
    drop[p1] = 1u;
    drop[p2] = 1u;
    if (p3_drop >= 0) drop[p3_drop] = 1u;
    changed = true;
  }

  if (!changed) return false;
  out.len = 0u;
  for (uint32_t i = 0u; i < work.len; ++i) if (!drop[i]) out.push(ctx.arena, work[i]);
  return true;
}

// ============================================================================
// Pass 11: pass_fold_return_ternary
// ============================================================================
bool pass_fold_return_ternary(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  out.len = 0u;
  bool changed = false;
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (!r.blank && !r.has_lits && r.code.starts_with_c("if") && !is_preceded_by_braceless_parent(rs.data, i)) {
      Str cond = if_head(r.code);
      if (!cond.empty()) {
        uint8_t ind = r.indent;
        int32_t close = find_block_close(rs.data, rs.len, i);
        if (close > static_cast<int32_t>(i)) {
          int32_t r1 = -1; uint32_t cnt1 = 0u;
          for (uint32_t k = i + 1u; k < static_cast<uint32_t>(close); ++k) {
            if (!rs[k].blank) { r1 = static_cast<int32_t>(k); ++cnt1; }
          }
          Str a;
          if (cnt1 == 1u && rs[r1].indent == ind + 1u && !rs[r1].has_lits && parse_simple_ret_expr(rs[r1].code, &a)) {
            // Form 1: if (c) { return a; } else { return b; }
            if (is_else_open(rs[close].code)) {
              int32_t eclose = find_block_close(rs.data, rs.len, static_cast<uint32_t>(close));
              if (eclose > close && rs[eclose].code.eq_c("}")) {
                int32_t r2 = -1; uint32_t cnt2 = 0u;
                for (uint32_t k = static_cast<uint32_t>(close) + 1u; k < static_cast<uint32_t>(eclose); ++k) {
                  if (!rs[k].blank) { r2 = static_cast<int32_t>(k); ++cnt2; }
                }
                Str b;
                if (cnt2 == 1u && rs[r2].indent == ind + 1u && !rs[r2].has_lits &&
                    parse_simple_ret_expr(rs[r2].code, &b) && can_fold_return_ternary(cond, a, b, 0u)) {
                  out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, format_return_ternary(ctx, cond, a, b),
                                                     -1, HEX_STRUCT_KIND_STMT, false, true));
                  i = static_cast<uint32_t>(eclose);
                  changed = true;
                  continue;
                }
              }
            }
            // Form 2: if (c) { return a; } return b;
            if (rs[close].code.eq_c("}")) {
              int32_t nxt = next_non_blank(rs.data, rs.len, static_cast<uint32_t>(close) + 1u);
              Str b;
              if (nxt > 0 && rs[nxt].indent == ind && !rs[nxt].has_lits &&
                  parse_simple_ret_expr(rs[nxt].code, &b) && can_fold_return_ternary(cond, a, b, 0u)) {
                out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, format_return_ternary(ctx, cond, a, b),
                                                   -1, HEX_STRUCT_KIND_STMT, false, true));
                i = static_cast<uint32_t>(nxt);
                changed = true;
                continue;
              }
            }
          }
        }
      }
    }
    // Standalone `return (cmp ? 1 : 0);` simplification
    if (!r.blank && !r.has_lits && r.code.starts_with_c("return ") && r.code.find_char('?') >= 0) {
      Str re;
      if (parse_simple_ret_expr(r.code, &re)) {
        Str s = strip_outer_parens(re);
        int32_t q = s.find_char('?');
        int32_t col = (q > 0) ? s.find_char(':', static_cast<uint32_t>(q + 1)) : -1;
        if (q > 0 && col > q) {
          Str cc = s.slice(0u, static_cast<uint32_t>(q)).trim();
          Str aa = s.slice(static_cast<uint32_t>(q + 1), static_cast<uint32_t>(col)).trim();
          Str bb = s.slice(static_cast<uint32_t>(col + 1), s.n).trim();
          if ((aa.eq_c("0") && bb.eq_c("1")) || (aa.eq_c("1") && bb.eq_c("0"))) {
            Str repl = format_return_ternary(ctx, cc, aa, bb);
            if (repl.find_char('?') < 0) {
              out.push(ctx.arena, clone_rec_code(r, repl));
              changed = true;
              continue;
            }
          }
        }
      }
    }
    out.push(ctx.arena, r);
  }
  return changed;
}

// ============================================================================
// Pass 12: pass_fold_assign_ternary
// ============================================================================
static bool extract_branch_assign(StructCtx& ctx, const WorkRec* rs, uint32_t len,
                                  uint32_t start, uint32_t end, uint8_t ind,
                                  bool allow_o0_dead, int32_t dead_from,
                                  Str* out_lhs, Str* out_rhs) {
  uint32_t idx[3]; uint32_t cnt = 0u;
  for (uint32_t k = start; k < end; ++k) {
    if (rs[k].blank) continue;
    if (rs[k].indent != ind + 1u || rs[k].has_lits || cnt >= 2u) return false;
    idx[cnt++] = k;
  }
  if (cnt == 1u) {
    return parse_simple_assign_expr(rs[idx[0]].code, out_lhs, out_rhs);
  }
  if (cnt == 2u) {
    Str l1, r1, l2, r2;
    if (!parse_simple_assign_expr(rs[idx[0]].code, &l1, &r1) ||
        !parse_simple_assign_expr(rs[idx[1]].code, &l2, &r2)) return false;
    if (l1.eq(l2) || !strip_cast_and_parens(r2).eq(l1)) return false;
    const IdentStats& stats = ctx.get_ident_stats(rs, len);
    if (stats.is_addr_taken(l1)) return false;
    bool is_dead = (stats.count_of(l1) == 2u);
    if (!is_dead && allow_o0_dead && dead_from >= 0 && is_o0_scratch_reg(l1)) {
      is_dead = is_reg_dead_from(rs, len, static_cast<uint32_t>(dead_from), ind, l1, ctx.min_ind);
    }
    if (!is_dead) return false;
    Str cpfx, cin;
    if (parse_o0_cast_prefix(r2, &cpfx, &cin)) {
      StrBuf sb; sb.push_str(ctx.arena, cpfx.trim()); sb.push_ch(ctx.arena, '(');
      sb.push_str(ctx.arena, r1); sb.push_ch(ctx.arena, ')');
      *out_lhs = l2; *out_rhs = sb.view();
    } else {
      *out_lhs = l2; *out_rhs = r1;
    }
    return true;
  }
  return false;
}

bool pass_fold_assign_ternary(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  out.len = 0u;
  bool changed = false;
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    uint8_t ind = r.indent;

    // Form B: `v = A; if (c) { v = B; }` or `v = A; if (c) v = B;`
    if (!r.blank && !r.has_lits && !is_preceded_by_braceless_parent(rs.data, i)) {
      Str init_lhs, init_rhs;
      if (parse_simple_assign_expr(r.code, &init_lhs, &init_rhs) &&
          is_short_pure_ternary_val(init_rhs, false) && !has_mem_deref_after_cast(init_rhs)) {
        int32_t nxt = next_non_blank(rs.data, rs.len, i + 1u);
        if (nxt > 0 && rs[nxt].indent == ind && !rs[nxt].has_lits && rs[nxt].code.starts_with_c("if")) {
          uint32_t p = 2u;
          while (p < rs[nxt].code.n && is_ws(rs[nxt].code.p[p])) ++p;
          int32_t cp = (p < rs[nxt].code.n && rs[nxt].code.p[p] == '(') ? match_paren(rs[nxt].code, p) : -1;
          if (cp > static_cast<int32_t>(p)) {
            Str cond = rs[nxt].code.slice(p + 1u, static_cast<uint32_t>(cp)).trim();
            Str after_p = rs[nxt].code.slice(static_cast<uint32_t>(cp + 1), rs[nxt].code.n).trim();
            Str t_lhs, t_rhs;
            int32_t end_i = -1;
            if (after_p.eq_c("{")) {
              int32_t close = find_block_close(rs.data, rs.len, static_cast<uint32_t>(nxt));
              if (close > nxt && rs[close].code.eq_c("}") &&
                  extract_branch_assign(ctx, rs.data, rs.len, static_cast<uint32_t>(nxt) + 1u,
                                        static_cast<uint32_t>(close), ind, false, -1, &t_lhs, &t_rhs)) {
                end_i = close;
              }
            } else if (after_p.empty() && static_cast<uint32_t>(nxt) + 1u < rs.len &&
                       !rs[nxt + 1].blank && rs[nxt + 1].indent == ind + 1u && !rs[nxt + 1].has_lits) {
              bool has_else = (static_cast<uint32_t>(nxt) + 2u < rs.len &&
                               rs[nxt + 2].indent == ind && rs[nxt + 2].code.starts_with_c("else") &&
                               (rs[nxt + 2].code.n == 4u || !is_word(rs[nxt + 2].code.p[4])));
              if (!has_else && parse_simple_assign_expr(rs[nxt + 1].code, &t_lhs, &t_rhs)) {
                end_i = nxt + 1;
              }
            }
            if (end_i > nxt && t_lhs.eq(init_lhs) && !has_mem_deref_after_cast(t_rhs) &&
                !expr_has_ident(cond, init_lhs) && !expr_has_ident(t_rhs, init_lhs) &&
                !ctx.get_ident_stats(rs.data, rs.len).is_addr_taken(init_lhs) &&
                can_fold_assign_ternary(init_lhs, cond, t_rhs, init_rhs, 0u)) {
              out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, format_assign_ternary(ctx, init_lhs, cond, t_rhs, init_rhs),
                                                 -1, HEX_STRUCT_KIND_STMT, false, true));
              i = static_cast<uint32_t>(end_i);
              changed = true;
              continue;
            }
          }
        }
      }
    }

    // Form A: `if (c) { v = X; } else { v = Y; }` (braced/braceless arms)
    if (!r.blank && !r.has_lits && r.code.starts_with_c("if") && !is_preceded_by_braceless_parent(rs.data, i)) {
      uint32_t p = 2u;
      while (p < r.code.n && is_ws(r.code.p[p])) ++p;
      int32_t cp = (p < r.code.n && r.code.p[p] == '(') ? match_paren(r.code, p) : -1;
      if (cp > static_cast<int32_t>(p)) {
        Str cond = r.code.slice(p + 1u, static_cast<uint32_t>(cp)).trim();
        Str after_p = r.code.slice(static_cast<uint32_t>(cp + 1), r.code.n).trim();
        Str l1, x1;
        int32_t else_idx = -1;
        if (after_p.eq_c("{")) {
          int32_t close = find_block_close(rs.data, rs.len, i);
          if (close > static_cast<int32_t>(i) && rs[close].code.p[0] == '}' &&
              rs[close].code.slice(1u, rs[close].code.n).trim_start().starts_with_c("else")) {
            if (extract_branch_assign(ctx, rs.data, rs.len, i + 1u, static_cast<uint32_t>(close),
                                      ind, true, close + 1, &l1, &x1)) {
              else_idx = close;
            }
          }
        } else if (after_p.empty() && i + 2u < rs.len && !rs[i + 1u].blank &&
                   rs[i + 1u].indent == ind + 1u && !rs[i + 1u].has_lits &&
                   !rs[i + 2u].blank && rs[i + 2u].indent == ind &&
                   rs[i + 2u].code.starts_with_c("else") &&
                   (rs[i + 2u].code.n == 4u || !is_word(rs[i + 2u].code.p[4]))) {
          if (parse_simple_assign_expr(rs[i + 1u].code, &l1, &x1)) else_idx = static_cast<int32_t>(i + 2u);
        }
        if (else_idx > static_cast<int32_t>(i)) {
          Str ec = rs[else_idx].code;
          if (!ec.empty() && ec.p[0] == '}') ec = ec.slice(1u, ec.n).trim_start();
          Str l2, y2;
          int32_t end_i = -1;
          if (ec.eq_c("else {")) {
            int32_t eclose = find_block_close(rs.data, rs.len, static_cast<uint32_t>(else_idx));
            if (eclose > else_idx && rs[eclose].code.eq_c("}") &&
                extract_branch_assign(ctx, rs.data, rs.len, static_cast<uint32_t>(else_idx) + 1u,
                                      static_cast<uint32_t>(eclose), ind, true, eclose + 1, &l2, &y2)) {
              end_i = eclose;
            }
          } else if (ec.eq_c("else") && static_cast<uint32_t>(else_idx) + 1u < rs.len &&
                     !rs[else_idx + 1].blank && rs[else_idx + 1].indent == ind + 1u &&
                     !rs[else_idx + 1].has_lits) {
            if (parse_simple_assign_expr(rs[else_idx + 1].code, &l2, &y2)) end_i = else_idx + 1;
          }
          if (end_i > else_idx && l1.eq(l2) && can_fold_assign_ternary(l1, cond, x1, y2, 0u)) {
            out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, format_assign_ternary(ctx, l1, cond, x1, y2),
                                               -1, HEX_STRUCT_KIND_STMT, false, true));
            i = static_cast<uint32_t>(end_i);
            changed = true;
            continue;
          }
        }
      }
    }
    out.push(ctx.arena, r);
  }
  return changed;
}

} // namespace hex_struct
