// Phase 10: `ida-structure.js` — `structureLoops` Passes 13-20 + 8-iteration fixpoint driver.
// Freestanding C++20 (zero libc, zero external imports).

#include "ida_structure_common.hpp"

namespace hex_struct {

namespace {

static bool starts_with_kw(Str s, const char* kw) {
  uint32_t k = 0u;
  while (kw[k]) {
    if (k >= s.n || s.p[k] != kw[k]) return false;
    ++k;
  }
  return k == s.n || !is_word(s.p[k]);
}

static bool starts_with_if_paren(Str s) {
  if (s.n < 3u || s.p[0] != 'i' || s.p[1] != 'f') return false;
  uint32_t p = 2u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  return p < s.n && s.p[p] == '(';
}

static bool is_close_else_if_open(Str s) {
  if (s.n < 8u || s.p[0] != '}' || s.p[s.n - 1u] != '{') return false;
  uint32_t p = 1u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (!starts_with_kw(s.slice(p, s.n), "else")) return false;
  p += 4u;
  if (p >= s.n || !is_ws(s.p[p])) return false;
  while (p < s.n && is_ws(s.p[p])) ++p;
  return starts_with_if_paren(s.slice(p, s.n));
}

static bool is_close_else_open(Str s) {
  if (s.n < 6u || s.p[0] != '}' || s.p[s.n - 1u] != '{') return false;
  uint32_t p = 1u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  if (!starts_with_kw(s.slice(p, s.n), "else")) return false;
  p += 4u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  return p + 1u == s.n && s.p[p] == '{';
}

static bool is_close_else_any(Str s) {
  if (s.n < 5u || s.p[0] != '}') return false;
  uint32_t p = 1u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  return starts_with_kw(s.slice(p, s.n), "else");
}

static Str strip_leading_close_brace(Str s) {
  if (s.n == 0u || s.p[0] != '}') return s;
  uint32_t p = 1u;
  while (p < s.n && is_ws(s.p[p])) ++p;
  return s.slice(p, s.n);
}

static bool is_ctrl_kw_line(Str s) {
  return starts_with_kw(s, "if") || starts_with_kw(s, "else") || starts_with_kw(s, "while") ||
         starts_with_kw(s, "for") || starts_with_kw(s, "do") || starts_with_kw(s, "switch");
}

static bool is_ctrl_or_case_kw_line(Str s) {
  return is_ctrl_kw_line(s) || starts_with_kw(s, "case") || starts_with_kw(s, "default");
}

static bool is_case_or_default_line(Str s) {
  return starts_with_kw(s, "case") || starts_with_kw(s, "default");
}

static bool has_brace_char(Str s) {
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (s.p[i] == '{' || s.p[i] == '}') return true;
  }
  return false;
}

static bool has_semi_or_brace(Str s) {
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (s.p[i] == ';' || s.p[i] == '{' || s.p[i] == '}') return true;
  }
  return false;
}

static bool is_simple_return_line(Str s) {
  // /^return(?:\s+[^;]+)?;$/
  if (!starts_with_kw(s, "return")) return false;
  if (s.n < 7u || s.p[s.n - 1u] != ';') return false;
  if (s.n == 7u) return true; // "return;"
  if (!is_ws(s.p[6])) return false;
  uint32_t p = 6u;
  while (p < s.n - 1u && is_ws(s.p[p])) ++p;
  if (p >= s.n - 1u) return false;
  for (uint32_t i = p; i < s.n - 1u; ++i) {
    if (s.p[i] == ';') return false;
  }
  return true;
}

static Str strip_parens_and_ws(VolatileArena& arena, Str s) {
  StrBuf b;
  for (uint32_t i = 0u; i < s.n; ++i) {
    char c = s.p[i];
    if (c == '(' || c == ')' || is_ws(c)) continue;
    b.push_ch(arena, c);
  }
  return b.view();
}

static bool has_mem_op_after_cast_strip(Str expr) {
  uint32_t i = 0u;
  while (i < expr.n) {
    if (expr.p[i] == '(') {
      uint32_t end = match_cast_strip_at(expr, i);
      if (end > i) {
        i = end;
        continue;
      }
    }
    char c = expr.p[i];
    if (c == '*' || c == '[' || c == ']') return true;
    if (c == '-' && i + 1u < expr.n && expr.p[i + 1u] == '>') return true;
    ++i;
  }
  return false;
}

static Str label_name_of(Str code) {
  if (!is_label_code(code)) return {nullptr, 0u};
  Str t = code.trim();
  if (t.n <= 1u) return {nullptr, 0u};
  return t.slice(0u, t.n - 1u).trim_end();
}

static bool parse_case_goto(Str code, Str* out_prefix, Str* out_label) {
  // /^((?:case\s+-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*|default)\s*:\s*)goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/
  uint32_t p = 0u;
  if (starts_with_kw(code, "case")) {
    p = 4u;
    if (p >= code.n || !is_ws(code.p[p])) return false;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p < code.n && code.p[p] == '-') ++p;
    if (p + 2u <= code.n && code.p[p] == '0' && (code.p[p + 1u] == 'x' || code.p[p + 1u] == 'X')) {
      p += 2u;
      uint32_t hs = p;
      while (p < code.n && is_hex(code.p[p])) ++p;
      if (p == hs) return false;
    } else {
      uint32_t ds = p;
      while (p < code.n && is_digit(code.p[p])) ++p;
      if (p == ds) return false;
    }
    while (p < code.n && (code.p[p] == 'u' || code.p[p] == 'U' || code.p[p] == 'l' || code.p[p] == 'L')) ++p;
  } else if (starts_with_kw(code, "default")) {
    p = 7u;
  } else {
    return false;
  }
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || code.p[p] != ':') return false;
  ++p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  Str prefix = code.slice(0u, p);
  Str rest = code.slice(p, code.n);
  Str lbl;
  if (!match_goto_stmt(rest, &lbl)) return false;
  *out_prefix = prefix;
  *out_label = lbl;
  return true;
}

static bool parse_simple_cast_return_var(Str code, Str* out_cast, Str* out_var) {
  // /^return\s+(\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*;$/
  if (!starts_with_kw(code, "return")) return false;
  uint32_t p = 6u;
  if (p >= code.n || !is_ws(code.p[p])) return false;
  while (p < code.n && is_ws(code.p[p])) ++p;
  Str cast = {nullptr, 0u};
  if (p < code.n && code.p[p] == '(') {
    uint32_t cs = p;
    int32_t cp = code.find_char(')', p + 1u);
    if (cp <= static_cast<int32_t>(p + 1u)) return false;
    p = static_cast<uint32_t>(cp) + 1u;
    while (p < code.n && is_ws(code.p[p])) ++p;
    cast = code.slice(cs, p);
  }
  if (p >= code.n || !is_ident_start(code.p[p])) return false;
  uint32_t vs = p;
  while (p < code.n && is_word(code.p[p])) ++p;
  Str var = code.slice(vs, p);
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p + 1u != code.n || code.p[p] != ';') return false;
  *out_cast = cast;
  *out_var = var;
  return true;
}

static bool str_set_contains(const AVec<Str>& set, Str s) {
  for (uint32_t i = 0u; i < set.len; ++i) {
    if (set[i].eq(s)) return true;
  }
  return false;
}

static void str_set_add(VolatileArena& arena, AVec<Str>& set, Str s) {
  if (!s.empty() && !str_set_contains(set, s)) set.push(arena, s);
}

static bool is_o0_verbose_cond(Str s) {
  return s.find_c("local_sp_") >= 0 || s.find_c("(int32_t)") >= 0 || s.find_c("(uint32_t)") >= 0;
}

} // namespace

// ============================================================================
// Pass 13 (3a-2): push trailing `return (cast)?v;` into closed if/else
// ============================================================================
bool pass_push_return_into_closed_if_else(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  struct Arm { uint32_t start; uint32_t end; };
  struct Rewrite { uint32_t idx; Str code; };

  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'i' || !starts_with_if_paren(r.code) || !r.code.ends_with_c("{")) {
      continue;
    }
    if (is_preceded_by_braceless_parent(rs.data, i)) continue;
    uint8_t ind = r.indent;

    AVec<Arm> arms;
    int32_t cur = static_cast<int32_t>(i);
    bool closed = false;
    bool has_terminal_else = false;
    while (cur >= 0) {
      int32_t close = find_block_close(rs.data, rs.len, static_cast<uint32_t>(cur));
      if (close < 0) break;
      arms.push(ctx.arena, {static_cast<uint32_t>(cur) + 1u, static_cast<uint32_t>(close)});
      Str cc = rs[static_cast<uint32_t>(close)].code;
      if (cc.eq_c("}")) {
        closed = true;
        break;
      }
      if (is_close_else_if_open(cc)) {
        cur = close;
        continue;
      }
      if (is_close_else_open(cc)) {
        has_terminal_else = true;
        cur = close;
        continue;
      }
      break;
    }
    if (!closed || !has_terminal_else || arms.len < 2u) continue;

    uint32_t end_brace = arms[arms.len - 1u].end;
    uint32_t ret_idx = end_brace + 1u;
    while (ret_idx < rs.len && rs[ret_idx].blank) ++ret_idx;
    if (ret_idx >= rs.len || rs[ret_idx].indent != ind || rs[ret_idx].has_lits) continue;

    Str ret_cast = {nullptr, 0u};
    Str ret_var = {nullptr, 0u};
    uint32_t drop0 = ret_idx;
    int32_t drop1 = -1;

    if (parse_o0_ret_reg(rs[ret_idx].code, &ret_cast, &ret_var)) {
      // direct return (cast)?v;
    } else {
      // O0 2-line tail: `x0 = local_sp_X; return (cast)?x0;`
      Str lhs, rhs;
      if (!parse_simple_assign_expr(rs[ret_idx].code, &lhs, &rhs)) continue;
      Str rhs_t = rhs.trim();
      if (!is_o0_scratch_reg(lhs) || !is_o0_local_slot_name(rhs_t)) continue;
      uint32_t ret2_idx = ret_idx + 1u;
      while (ret2_idx < rs.len && rs[ret2_idx].blank) ++ret2_idx;
      if (ret2_idx >= rs.len || rs[ret2_idx].indent != ind || rs[ret2_idx].has_lits) continue;
      Str c2, r2;
      if (!parse_o0_ret_reg(rs[ret2_idx].code, &c2, &r2) || !r2.eq(lhs)) continue;
      ret_cast = c2;
      ret_var = rhs_t;
      drop1 = static_cast<int32_t>(ret2_idx);
    }

    const IdentStats& stats = ctx.get_ident_stats(rs.data, rs.len);
    if (stats.is_addr_taken(ret_var)) continue;

    AVec<Rewrite> rewrites;
    bool ok = true;
    for (uint32_t a = 0u; a < arms.len; ++a) {
      uint32_t s = arms[a].start;
      uint32_t e = arms[a].end;
      int32_t last_idx = -1;
      for (uint32_t k = s; k < e; ++k) {
        if (rs[k].blank) continue;
        Str gl;
        if (match_goto_stmt(rs[k].code, &gl) || has_break_or_cont(rs[k].code)) {
          ok = false;
          break;
        }
        last_idx = static_cast<int32_t>(k);
      }
      if (!ok || last_idx < 0 || rs[static_cast<uint32_t>(last_idx)].indent != ind + 1u) {
        ok = false;
        break;
      }
      uint32_t li = static_cast<uint32_t>(last_idx);
      if (is_return_stmt(rs[li].code)) continue;
      if (rs[li].has_lits) { ok = false; break; }
      int32_t prev_idx = last_idx - 1;
      while (prev_idx >= static_cast<int32_t>(s) && rs[static_cast<uint32_t>(prev_idx)].blank) --prev_idx;
      if (prev_idx >= static_cast<int32_t>(s) && is_label_code(rs[static_cast<uint32_t>(prev_idx)].code)) {
        ok = false;
        break;
      }
      Str alhs, arhs;
      if (!parse_simple_assign_expr(rs[li].code, &alhs, &arhs) || !alhs.eq(ret_var)) {
        ok = false;
        break;
      }
      Str rhs = arhs.trim();
      if (rhs.empty() || has_semi_or_brace(rhs) || rhs.find_c("__hexlit") >= 0) {
        ok = false;
        break;
      }
      if (!ret_cast.empty()) {
        Str icast, iinner;
        if (parse_o0_cast_prefix(rhs, &icast, &iinner)) {
          uint8_t ib = type_bits(strip_parens_and_ws(ctx.arena, icast));
          uint8_t ob = type_bits(strip_parens_and_ws(ctx.arena, ret_cast));
          if (ib > 0u && ib == ob) rhs = iinner.trim();
        }
      }
      rewrites.push(ctx.arena, {li, format_cast_return(ctx.arena, ret_cast, rhs)});
    }
    if (!ok || rewrites.len == 0u) continue;

    out.reserve(ctx.arena, rs.len);
    for (uint32_t k = 0u; k < rs.len; ++k) {
      if (k == drop0 || (drop1 >= 0 && k == static_cast<uint32_t>(drop1))) continue;
      WorkRec w = rs[k];
      for (uint32_t rw = 0u; rw < rewrites.len; ++rw) {
        if (rewrites[rw].idx == k) {
          w = clone_rec_code(w, rewrites[rw].code);
          break;
        }
      }
      out.push(ctx.arena, w);
    }
    return true;
  }
  return false;
}

// ============================================================================
// Pass 14 (3a-3): invert `if (c) { <multi-stmt ending in jump>; } <short>;`
// ============================================================================
bool pass_invert_early_exit(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'i' || !starts_with_if_paren(r.code) || !r.code.ends_with_c("{")) {
      continue;
    }
    if (is_preceded_by_braceless_parent(rs.data, i) || r.has_lits) continue;
    Str cond = if_head(r.code);
    if (cond.empty()) continue;
    uint8_t ind = r.indent;
    int32_t close = find_block_close(rs.data, rs.len, i);
    if (close < 0 || !rs[static_cast<uint32_t>(close)].code.eq_c("}")) continue;
    uint32_t uclose = static_cast<uint32_t>(close);

    uint32_t body_count = 0u;
    bool body_has_ctrl = false;
    uint32_t body_eff_stmts = 0u;
    int32_t last_body_idx = -1;
    bool has_decl_or_label = false;
    for (uint32_t k = i + 1u; k < uclose; ++k) {
      if (rs[k].blank) continue;
      Str kc = rs[k].code;
      if (is_label_code(kc) || is_simple_decl_code(kc)) { has_decl_or_label = true; break; }
      ++body_count;
      if (!is_callee_restore(kc)) ++body_eff_stmts;
      if (is_ctrl_kw_line(kc)) body_has_ctrl = true;
      if (rs[k].indent == ind + 1u) last_body_idx = static_cast<int32_t>(k);
    }
    if (has_decl_or_label || body_count < 2u || last_body_idx < 0) continue;
    if (!is_jump_code(rs[static_cast<uint32_t>(last_body_idx)].code)) continue;

    uint32_t tail_idxs[12];
    uint32_t tail_len = 0u;
    uint32_t tail_eff_stmts = 0u;
    bool tail_ok = true;
    for (uint32_t k = uclose + 1u; k < rs.len; ++k) {
      if (rs[k].blank) continue;
      if (rs[k].indent < ind) {
        if (!rs[k].code.eq_c("}")) tail_ok = false;
        break;
      }
      if (rs[k].indent != ind) { tail_ok = false; break; }
      Str kc = rs[k].code;
      if (is_label_code(kc) || is_simple_decl_code(kc) || has_brace_char(kc) || is_ctrl_kw_line(kc)) {
        tail_ok = false;
        break;
      }
      if (tail_len >= 10u) { tail_ok = false; break; }
      tail_idxs[tail_len++] = k;
      if (!is_callee_restore(kc)) ++tail_eff_stmts;
      if (tail_eff_stmts > 5u) { tail_ok = false; break; }
      if (is_jump_code(kc)) {
        uint32_t after_j = k + 1u;
        while (after_j < rs.len && rs[after_j].blank) ++after_j;
        if (after_j < rs.len && !(rs[after_j].indent < ind && rs[after_j].code.eq_c("}"))) {
          tail_ok = false;
        }
        break;
      }
    }
    if (!tail_ok || tail_len == 0u) continue;
    uint32_t last_tail_idx = tail_idxs[tail_len - 1u];
    if (!is_jump_code(rs[last_tail_idx].code)) continue;
    if (!body_has_ctrl && body_eff_stmts <= tail_eff_stmts) continue;
    if (tail_eff_stmts > 1u && !body_has_ctrl && body_count <= tail_len + 1u) continue;

    Str neg_cond = cond.find_c("__hex_nzcv") >= 0
                       ? negate_o0_flag_cond(ctx.arena, cond)
                       : ctx.negate(cond);
    if (neg_cond.empty() || neg_cond.starts_with_c("!(")) continue;

    StrBuf hdr;
    hdr.push_c(ctx.arena, "if (");
    hdr.push_str(ctx.arena, neg_cond);
    hdr.push_c(ctx.arena, ") {");

    out.reserve(ctx.arena, rs.len);
    for (uint32_t k = 0u; k < i; ++k) out.push(ctx.arena, rs[k]);
    out.push(ctx.arena, clone_rec_code(r, hdr.view()));
    for (uint32_t t = 0u; t < tail_len; ++t) {
      out.push(ctx.arena, clone_rec_indent(rs[tail_idxs[t]], static_cast<uint8_t>(ind + 1u)));
    }
    out.push(ctx.arena, clone_rec_code(rs[uclose], str_c("}")));
    for (uint32_t k = i + 1u; k < uclose; ++k) {
      const WorkRec& x = rs[k];
      out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, x.indent > 0u ? static_cast<uint8_t>(x.indent - 1u) : 0u));
    }
    for (uint32_t k = last_tail_idx + 1u; k < rs.len; ++k) out.push(ctx.arena, rs[k]);
    return true;
  }
  return false;
}

// ============================================================================
// Pass 15 (4): flatten `else` after `if (c) { ... return/jump; } else { ... }`
// ============================================================================
bool pass_flatten_early_return_else(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'i' || !starts_with_if_paren(r.code)) continue;
    if (is_preceded_by_braceless_parent(rs.data, i)) continue;
    uint8_t ind = r.indent;
    int32_t open = r.code.find_char('(');
    if (open < 0) continue;
    int32_t close_paren = match_paren(r.code, static_cast<uint32_t>(open));
    if (close_paren < 0) continue;
    Str after_paren = r.code.slice(static_cast<uint32_t>(close_paren) + 1u, r.code.n).trim();

    int32_t else_idx = -1;
    bool then_ends_jump = false;
    bool braced_then = false;

    if (after_paren.eq_c("{")) {
      braced_then = true;
      int32_t close = find_block_close(rs.data, rs.len, i);
      if (close < 0) continue;
      if (!is_close_else_any(rs[static_cast<uint32_t>(close)].code)) continue;
      int32_t last_then = close - 1;
      while (last_then > static_cast<int32_t>(i) && rs[static_cast<uint32_t>(last_then)].blank) --last_then;
      if (last_then <= static_cast<int32_t>(i) ||
          rs[static_cast<uint32_t>(last_then)].indent != ind + 1u ||
          !is_jump_code(rs[static_cast<uint32_t>(last_then)].code)) {
        continue;
      }
      then_ends_jump = true;
      else_idx = close;
    } else if (after_paren.empty()) {
      if (i + 2u < rs.len && !rs[i + 1u].blank && rs[i + 1u].indent == ind + 1u &&
          is_jump_code(rs[i + 1u].code) && !rs[i + 2u].blank && rs[i + 2u].indent == ind &&
          starts_with_kw(rs[i + 2u].code, "else")) {
        then_ends_jump = true;
        else_idx = static_cast<int32_t>(i + 2u);
      }
    }
    if (!then_ends_jump || else_idx < 0) continue;

    uint32_t ue = static_cast<uint32_t>(else_idx);
    const WorkRec& else_rec = rs[ue];
    Str else_code = strip_leading_close_brace(else_rec.code);

    // Case A: `} else if (...) {` or `else if (...)` -> split into separate `if`
    if (starts_with_kw(else_code, "else") && else_code.n > 5u && is_ws(else_code.p[4])) {
      uint32_t p = 4u;
      while (p < else_code.n && is_ws(else_code.p[p])) ++p;
      Str after_else = else_code.slice(p, else_code.n);
      if (starts_with_if_paren(after_else)) {
        out.reserve(ctx.arena, rs.len + 1u);
        for (uint32_t k = 0u; k < ue; ++k) out.push(ctx.arena, rs[k]);
        if (braced_then) {
          WorkRec cb = else_rec;
          cb.code = str_c("}");
          cb.cmt = {nullptr, 0u};
          cb.lits_idx = -1;
          cb.has_lits = 0u;
          cb.code_modified = 1u;
          cb.clear_cmt = 1u;
          cb.synth_prop = 1u;
          cb.passthrough = 0u;
          out.push(ctx.arena, cb);
        }
        out.push(ctx.arena, clone_rec_code(else_rec, after_else));
        for (uint32_t k = ue + 1u; k < rs.len; ++k) out.push(ctx.arena, rs[k]);
        return true;
      }
    }

    // Case B: `} else {` or `else {` -> unwrap block and unindent by 1
    if (starts_with_kw(else_code, "else")) {
      uint32_t p = 4u;
      while (p < else_code.n && is_ws(else_code.p[p])) ++p;
      if (p + 1u == else_code.n && else_code.p[p] == '{') {
        int32_t else_close = find_block_close(rs.data, rs.len, ue);
        if (else_close < 0 || !rs[static_cast<uint32_t>(else_close)].code.eq_c("}")) continue;
        uint32_t uec = static_cast<uint32_t>(else_close);
        bool has_decl = false;
        for (uint32_t k = ue + 1u; k < uec; ++k) {
          if (!rs[k].blank && rs[k].indent == ind + 1u && is_simple_decl_code(rs[k].code)) {
            has_decl = true;
            break;
          }
        }
        if (has_decl) continue;
        out.reserve(ctx.arena, rs.len);
        for (uint32_t k = 0u; k < ue; ++k) out.push(ctx.arena, rs[k]);
        if (braced_then) {
          WorkRec cb = else_rec;
          cb.code = str_c("}");
          cb.cmt = {nullptr, 0u};
          cb.lits_idx = -1;
          cb.has_lits = 0u;
          cb.code_modified = 1u;
          cb.clear_cmt = 1u;
          cb.synth_prop = 1u;
          cb.passthrough = 0u;
          out.push(ctx.arena, cb);
        }
        for (uint32_t k = ue + 1u; k < uec; ++k) {
          const WorkRec& x = rs[k];
          out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, x.indent > 0u ? static_cast<uint8_t>(x.indent - 1u) : 0u));
        }
        for (uint32_t k = uec + 1u; k < rs.len; ++k) out.push(ctx.arena, rs[k]);
        return true;
      }
    }

    // Case C: brace-less `else\n  stmt;`
    if (else_code.eq_c("else") && ue + 1u < rs.len && !rs[ue + 1u].blank && rs[ue + 1u].indent == ind + 1u) {
      const WorkRec& stmt = rs[ue + 1u];
      if (has_brace_char(stmt.code) || is_simple_decl_code(stmt.code) || is_braceless_ctrl(stmt.code)) continue;
      out.reserve(ctx.arena, rs.len);
      for (uint32_t k = 0u; k < ue; ++k) out.push(ctx.arena, rs[k]);
      if (braced_then) {
        WorkRec cb = else_rec;
        cb.code = str_c("}");
        cb.cmt = {nullptr, 0u};
        cb.lits_idx = -1;
        cb.has_lits = 0u;
        cb.code_modified = 1u;
        cb.clear_cmt = 1u;
        cb.synth_prop = 1u;
        cb.passthrough = 0u;
        out.push(ctx.arena, cb);
      }
      out.push(ctx.arena, clone_rec_indent(stmt, ind));
      for (uint32_t k = ue + 2u; k < rs.len; ++k) out.push(ctx.arena, rs[k]);
      return true;
    }
  }
  return false;
}

// ============================================================================
// Pass 16 (5): `if (c) goto L; <middle>; L:` & redundant `goto L; L:`
// ============================================================================
bool pass_structure_if_goto(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  // 5a. Drop ALL redundant `goto L;` immediately before `L:` in one O(N) pass
  uint8_t* drop_goto = ctx.arena.alloc_zero<uint8_t>(rs.len ? rs.len : 1u);
  if (!drop_goto) return false;
  bool any_drop = false;
  for (uint32_t i = 0u; i + 1u < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'g') continue;
    Str gl;
    if (!match_goto_stmt(r.code, &gl) || is_preceded_by_braceless_parent(rs.data, i)) continue;
    uint32_t next = i + 1u;
    while (next < rs.len && rs[next].blank) ++next;
    if (next < rs.len && label_name_of(rs[next].code).eq(gl)) {
      drop_goto[i] = 1u;
      any_drop = true;
    }
  }
  if (any_drop) {
    out.reserve(ctx.arena, rs.len);
    for (uint32_t i = 0u; i < rs.len; ++i) {
      if (!drop_goto[i]) out.push(ctx.arena, rs[i]);
    }
    return true;
  }

  // 5b. Invert `if (c) goto L; <middle>; L:` (including consecutive guards to same L)
  for (uint32_t i = 0u; i < rs.len; ++i) {
    IfJumpMatch first;
    if (!match_if_goto(rs.data, rs.len, i, rs[i].indent, &first)) continue;
    if (is_preceded_by_braceless_parent(rs.data, i)) continue;
    uint8_t ind = rs[i].indent;
    Str target_label = first.target;

    AVec<IfJumpMatch> guards;
    guards.push(ctx.arena, first);
    uint32_t cursor = first.end_idx + 1u;
    while (cursor < rs.len) {
      if (rs[cursor].blank) { ++cursor; continue; }
      if (rs[cursor].indent != ind) break;
      IfJumpMatch nxt;
      if (!match_if_goto(rs.data, rs.len, cursor, ind, &nxt) || !nxt.target.eq(target_label)) break;
      guards.push(ctx.arena, nxt);
      cursor = nxt.end_idx + 1u;
    }

    int32_t label_idx = -1;
    bool safe_middle = true;
    int32_t brace_depth = 0;
    for (uint32_t j = cursor; j < rs.len; ++j) {
      if (rs[j].blank) continue;
      Str lb = label_name_of(rs[j].code);
      if (!lb.empty()) {
        if (lb.eq(target_label) && brace_depth == 0) { label_idx = static_cast<int32_t>(j); break; }
        safe_middle = false;
        break;
      }
      if (rs[j].indent < ind) { safe_middle = false; break; }
      if (rs[j].indent == ind && brace_depth == 0) {
        if ((!rs[j].code.empty() && rs[j].code.p[0] == '}') ||
            is_case_or_default_line(rs[j].code) ||
            is_simple_decl_code(rs[j].code)) {
          safe_middle = false;
          break;
        }
      }
      for (uint32_t k = 0u; k < rs[j].code.n; ++k) {
        if (rs[j].code.p[k] == '{') ++brace_depth;
        else if (rs[j].code.p[k] == '}') --brace_depth;
      }
      if (brace_depth < 0) { safe_middle = false; break; }
    }
    if (!safe_middle || label_idx < 0) continue;
    uint32_t uli = static_cast<uint32_t>(label_idx);
    bool has_mid = false;
    for (uint32_t j = cursor; j < uli; ++j) {
      if (!rs[j].blank) { has_mid = true; break; }
    }
    if (!has_mid) continue;
    if (guards.len > 1u) {
      bool any_lit = false;
      for (uint32_t g = 0u; g < guards.len; ++g) {
        if (guards[g].lits_idx >= 0) { any_lit = true; break; }
      }
      if (any_lit) continue;
    }

    StrBuf combined;
    if (guards.len == 1u) {
      combined.push_str(ctx.arena, ctx.negate(guards[0].cond));
    } else {
      for (uint32_t g = 0u; g < guards.len; ++g) {
        if (g > 0u) combined.push_c(ctx.arena, " && ");
        Str np = ctx.negate(guards[g].cond);
        bool wrap = (np.find_c("||") >= 0 || np.find_c("&&") >= 0);
        if (wrap) combined.push_ch(ctx.arena, '(');
        combined.push_str(ctx.arena, np);
        if (wrap) combined.push_ch(ctx.arena, ')');
      }
    }

    StrBuf hdr;
    hdr.push_c(ctx.arena, "if (");
    hdr.push_str(ctx.arena, combined.view());
    hdr.push_c(ctx.arena, ") {");

    WorkRec header = make_synth_rec(rs[i].orig_idx, ind, hdr.view(), first.lits_idx, HEX_STRUCT_KIND_CTRL, false);
    WorkRec closer = make_synth_rec(rs[i].orig_idx, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, true);

    out.reserve(ctx.arena, rs.len + 2u);
    for (uint32_t k = 0u; k < i; ++k) out.push(ctx.arena, rs[k]);
    out.push(ctx.arena, header);
    for (uint32_t j = cursor; j < uli; ++j) {
      const WorkRec& x = rs[j];
      out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, static_cast<uint8_t>(x.indent + 1u)));
    }
    out.push(ctx.arena, closer);
    for (uint32_t j = uli; j < rs.len; ++j) out.push(ctx.arena, rs[j]);
    return true;
  }

  // 5c. Fold `if (c) { <stmts>; goto L; } <middle>; L:` -> `if (c) { <stmts>; } else { <middle>; } L:`
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'i' || !starts_with_if_paren(r.code)) continue;
    if (is_preceded_by_braceless_parent(rs.data, i)) continue;
    Str cond = if_head(r.code);
    if (cond.empty()) continue;
    uint8_t ind = r.indent;
    int32_t close = find_block_close(rs.data, rs.len, i);
    if (close < 0 || !rs[static_cast<uint32_t>(close)].code.eq_c("}")) continue;
    uint32_t uclose = static_cast<uint32_t>(close);
    int32_t last_in_then = close - 1;
    while (last_in_then > static_cast<int32_t>(i) && rs[static_cast<uint32_t>(last_in_then)].blank) --last_in_then;
    if (last_in_then <= static_cast<int32_t>(i + 1u) || rs[static_cast<uint32_t>(last_in_then)].indent != ind + 1u) {
      continue;
    }
    Str target_label;
    if (!match_goto_stmt(rs[static_cast<uint32_t>(last_in_then)].code, &target_label)) continue;
    int32_t prev_in_then = last_in_then - 1;
    while (prev_in_then > static_cast<int32_t>(i) && rs[static_cast<uint32_t>(prev_in_then)].blank) --prev_in_then;
    if (prev_in_then > static_cast<int32_t>(i)) {
      Str pc = rs[static_cast<uint32_t>(prev_in_then)].code;
      if (is_label_code(pc) || is_braceless_ctrl(pc)) continue;
    }

    int32_t label_idx = -1;
    bool safe_middle = true;
    for (uint32_t j = uclose + 1u; j < rs.len; ++j) {
      if (rs[j].blank) continue;
      Str lb = label_name_of(rs[j].code);
      if (!lb.empty()) {
        if (lb.eq(target_label)) { label_idx = static_cast<int32_t>(j); break; }
        safe_middle = false;
        break;
      }
      if (rs[j].indent < ind) { safe_middle = false; break; }
      if (rs[j].indent == ind) {
        if ((!rs[j].code.empty() && rs[j].code.p[0] == '}') ||
            is_case_or_default_line(rs[j].code) ||
            is_simple_decl_code(rs[j].code)) {
          safe_middle = false;
          break;
        }
      }
    }
    if (!safe_middle || label_idx < 0) continue;
    uint32_t uli = static_cast<uint32_t>(label_idx);
    bool has_mid = false;
    for (uint32_t j = uclose + 1u; j < uli; ++j) {
      if (!rs[j].blank) { has_mid = true; break; }
    }
    if (!has_mid) continue;

    out.reserve(ctx.arena, rs.len + 2u);
    for (uint32_t k = 0u; k < static_cast<uint32_t>(last_in_then); ++k) out.push(ctx.arena, rs[k]);
    for (uint32_t j = static_cast<uint32_t>(last_in_then) + 1u; j < uclose; ++j) out.push(ctx.arena, rs[j]);
    out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, str_c("} else {"), -1, HEX_STRUCT_KIND_CTRL, true));
    for (uint32_t j = uclose + 1u; j < uli; ++j) {
      const WorkRec& x = rs[j];
      out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, static_cast<uint8_t>(x.indent + 1u)));
    }
    out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, true));
    for (uint32_t j = uli; j < rs.len; ++j) out.push(ctx.arena, rs[j]);
    return true;
  }

  // 5d. Same-target merge: `if (c) { <stmts>; goto L; } <middle>; goto L;`
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'i' || !starts_with_if_paren(r.code)) continue;
    if (is_preceded_by_braceless_parent(rs.data, i)) continue;
    Str cond = if_head(r.code);
    if (cond.empty()) continue;
    uint8_t ind = r.indent;
    int32_t close = find_block_close(rs.data, rs.len, i);
    if (close < 0 || !rs[static_cast<uint32_t>(close)].code.eq_c("}")) continue;
    uint32_t uclose = static_cast<uint32_t>(close);
    int32_t last_in_then = close - 1;
    while (last_in_then > static_cast<int32_t>(i) && rs[static_cast<uint32_t>(last_in_then)].blank) --last_in_then;
    if (last_in_then <= static_cast<int32_t>(i) || rs[static_cast<uint32_t>(last_in_then)].indent != ind + 1u) {
      continue;
    }
    Str target_label;
    if (!match_goto_stmt(rs[static_cast<uint32_t>(last_in_then)].code, &target_label)) continue;
    int32_t prev_in_then = last_in_then - 1;
    while (prev_in_then > static_cast<int32_t>(i) && rs[static_cast<uint32_t>(prev_in_then)].blank) --prev_in_then;
    if (prev_in_then > static_cast<int32_t>(i)) {
      Str pc = rs[static_cast<uint32_t>(prev_in_then)].code;
      if (is_label_code(pc) || is_braceless_ctrl(pc)) continue;
    }

    int32_t same_goto_idx = -1;
    bool safe_middle = true;
    for (uint32_t j = uclose + 1u; j < rs.len; ++j) {
      if (rs[j].blank) continue;
      if (is_label_code(rs[j].code)) { safe_middle = false; break; }
      if (rs[j].indent < ind) { safe_middle = false; break; }
      if (rs[j].indent == ind) {
        Str gm2;
        if (match_goto_stmt(rs[j].code, &gm2)) {
          if (gm2.eq(target_label)) same_goto_idx = static_cast<int32_t>(j);
          break;
        }
        if ((!rs[j].code.empty() && rs[j].code.p[0] == '}') ||
            is_case_or_default_line(rs[j].code) ||
            is_simple_decl_code(rs[j].code)) {
          safe_middle = false;
          break;
        }
      }
    }
    if (!safe_middle || same_goto_idx < 0) continue;
    uint32_t usg = static_cast<uint32_t>(same_goto_idx);
    bool has_mid = false;
    for (uint32_t j = uclose + 1u; j < usg; ++j) {
      if (!rs[j].blank) { has_mid = true; break; }
    }
    if (!has_mid) continue;

    bool then_only_goto = (prev_in_then <= static_cast<int32_t>(i));
    out.reserve(ctx.arena, rs.len + 2u);
    for (uint32_t k = 0u; k < i; ++k) out.push(ctx.arena, rs[k]);
    if (then_only_goto) {
      StrBuf hdr;
      hdr.push_c(ctx.arena, "if (");
      hdr.push_str(ctx.arena, ctx.negate(cond));
      hdr.push_c(ctx.arena, ") {");
      out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, hdr.view(), r.lits_idx, HEX_STRUCT_KIND_CTRL, false));
      for (uint32_t j = uclose + 1u; j < usg; ++j) {
        const WorkRec& x = rs[j];
        out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, static_cast<uint8_t>(x.indent + 1u)));
      }
      out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, true));
    } else {
      for (uint32_t j = i; j < static_cast<uint32_t>(last_in_then); ++j) out.push(ctx.arena, rs[j]);
      for (uint32_t j = static_cast<uint32_t>(last_in_then) + 1u; j < uclose; ++j) out.push(ctx.arena, rs[j]);
      out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, str_c("} else {"), -1, HEX_STRUCT_KIND_CTRL, true));
      for (uint32_t j = uclose + 1u; j < usg; ++j) {
        const WorkRec& x = rs[j];
        out.push(ctx.arena, x.blank ? x : clone_rec_indent(x, static_cast<uint8_t>(x.indent + 1u)));
      }
      out.push(ctx.arena, make_synth_rec(r.orig_idx, ind, str_c("}"), -1, HEX_STRUCT_KIND_CTRL, true));
    }
    for (uint32_t j = usg; j < rs.len; ++j) out.push(ctx.arena, rs[j]);
    return true;
  }

  return false;
}

// ============================================================================
// Pass 17 (3e-1): merge consecutive `if (c1) { J; } if (c2) { J; }`
// ============================================================================
bool pass_merge_consecutive_if_jump(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank || r.code.empty() || r.code.p[0] != 'i' || !starts_with_if_paren(r.code)) continue;
    if (is_preceded_by_braceless_parent(rs.data, i) || r.has_lits) continue;
    Str cond1 = if_head(r.code);
    if (cond1.empty()) continue;
    uint8_t ind = r.indent;
    int32_t close1 = find_block_close(rs.data, rs.len, i);
    if (close1 < 0 || !rs[static_cast<uint32_t>(close1)].code.eq_c("}")) continue;
    uint32_t uclose1 = static_cast<uint32_t>(close1);

    const WorkRec* b1[3];
    uint32_t b1_len = 0u;
    for (uint32_t k = i + 1u; k < uclose1; ++k) {
      if (rs[k].blank) continue;
      if (b1_len < 3u) b1[b1_len] = &rs[k];
      ++b1_len;
    }
    bool body1_ok = false;
    if (b1_len == 1u && b1[0]->indent == ind + 1u && !b1[0]->has_lits) {
      Str gl;
      body1_ok = match_goto_stmt(b1[0]->code, &gl) || is_break_stmt(b1[0]->code) || is_return_stmt(b1[0]->code);
    } else if (b1_len == 2u && b1[0]->indent == ind + 1u && b1[1]->indent == ind + 1u &&
               !b1[0]->has_lits && !b1[1]->has_lits) {
      Str a0_lhs, a0_rhs, rc, rr;
      if (parse_simple_assign_expr(b1[0]->code, &a0_lhs, &a0_rhs) &&
          parse_o0_ret_reg(b1[1]->code, &rc, &rr) &&
          a0_lhs.eq(rr) && is_o0_scratch_reg(a0_lhs) && !has_side_effect_cond(a0_rhs)) {
        body1_ok = true;
      }
    }
    if (!body1_ok) continue;

    uint32_t nxt = uclose1 + 1u;
    while (nxt < rs.len && rs[nxt].blank) ++nxt;
    if (nxt >= rs.len || rs[nxt].indent != ind) continue;

    uint32_t if2_idx = nxt;
    Str cond2 = {nullptr, 0u};
    AVec<Str> dead_regs;
    bool has_dead_regs = false;

    if (!rs[nxt].code.empty() && rs[nxt].code.p[0] == 'i' && starts_with_if_paren(rs[nxt].code)) {
      if (rs[nxt].has_lits) continue;
      cond2 = if_head(rs[nxt].code);
    } else if (cond1.find_c("__hex_nzcv") < 0) {
      O0LoadHead o0;
      uint32_t lim = (nxt + 6u < rs.len) ? (nxt + 6u) : rs.len;
      if (parse_o0_load_head(ctx.arena, rs.data, nxt, lim, ind, &o0) && !rs[o0.if_idx].has_lits) {
        Str raw_c2 = if_head(rs[o0.if_idx].code);
        if (!raw_c2.empty()) {
          Str dec_c2 = raw_c2;
          has_dead_regs = true;
          for (uint32_t w = 0u; w < o0.written_len; ++w) {
            str_set_add(ctx.arena, dead_regs, o0.written_regs[w]);
          }
          bool ok = true;
          if (o0.has_flag_prod) {
            DecodedO0Cond dec;
            if (!decode_o0_flag_sub_cond(ctx.arena, o0.flag_prod_code, raw_c2, &dec)) {
              ok = false;
            } else {
              dec_c2 = dec.cond;
              str_set_add(ctx.arena, dead_regs, str_c("__hex_nzcv"));
              if (!dec.dest.empty()) str_set_add(ctx.arena, dead_regs, dec.dest);
            }
          } else if (raw_c2.find_c("__hex_nzcv") >= 0) {
            ok = false;
          }
          if (ok) {
            if2_idx = o0.if_idx;
            cond2 = subst_regs_in_expr(ctx.arena, dec_c2, o0.reg_map, o0.reg_map_len);
          }
        }
      }
    }
    if (cond2.empty() || has_side_effect_cond(cond2) || has_cond_ternary_disallow(cond2)) continue;
    int32_t close2 = find_block_close(rs.data, rs.len, if2_idx);
    if (close2 < 0 || !rs[static_cast<uint32_t>(close2)].code.eq_c("}")) continue;
    uint32_t uclose2 = static_cast<uint32_t>(close2);

    const WorkRec* b2[3];
    uint32_t b2_len = 0u;
    for (uint32_t k = if2_idx + 1u; k < uclose2; ++k) {
      if (rs[k].blank) continue;
      if (b2_len < 3u) b2[b2_len] = &rs[k];
      ++b2_len;
    }
    if (b2_len != b1_len) continue;
    bool same_body = true;
    for (uint32_t b = 0u; b < b1_len; ++b) {
      if (b2[b]->indent != ind + 1u || !b2[b]->code.eq(b1[b]->code) || b2[b]->has_lits) {
        same_body = false;
        break;
      }
    }
    if (!same_body) continue;

    if (has_dead_regs) {
      bool all_dead = true;
      for (uint32_t d = 0u; d < dead_regs.len; ++d) {
        if (!is_reg_dead_from(rs.data, rs.len, if2_idx + 1u, static_cast<uint8_t>(ind + 1u), dead_regs[d], ctx.min_ind) ||
            !is_reg_dead_from(rs.data, rs.len, uclose2 + 1u, ind, dead_regs[d], ctx.min_ind)) {
          all_dead = false;
          break;
        }
      }
      if (!all_dead) continue;
    }

    // Also absorb preceding 1-line O0 load `reg = local_sp_X;` before first `if` when dead
    uint32_t first_start = i;
    Str eff_cond1 = cond1;
    if (cond1.find_c("__hex_nzcv") < 0 && i > 0u) {
      int32_t prev = static_cast<int32_t>(i) - 1;
      while (prev >= 0 && rs[static_cast<uint32_t>(prev)].blank) --prev;
      if (prev >= 0 && rs[static_cast<uint32_t>(prev)].indent == ind &&
          !is_preceded_by_braceless_parent(rs.data, static_cast<uint32_t>(prev)) &&
          !rs[static_cast<uint32_t>(prev)].has_lits) {
        Str lreg, lrhs;
        if (parse_simple_assign_expr(rs[static_cast<uint32_t>(prev)].code, &lreg, &lrhs)) {
          Str lslot = lrhs.trim();
          if (is_o0_scratch_reg(lreg) && is_o0_local_slot_name(lslot) &&
              expr_has_ident(cond1, lreg) &&
              is_reg_dead_from(rs.data, rs.len, i + 1u, static_cast<uint8_t>(ind + 1u), lreg, ctx.min_ind) &&
              is_reg_dead_from(rs.data, rs.len, uclose2 + 1u, ind, lreg, ctx.min_ind)) {
            RegSubEntry sub{lreg, lslot};
            eff_cond1 = subst_regs_in_expr(ctx.arena, cond1, &sub, 1u);
            first_start = static_cast<uint32_t>(prev);
          }
        }
      }
    }

    StrBuf p1b, p2b;
    if (eff_cond1.find_c("&&") >= 0) {
      p1b.push_ch(ctx.arena, '('); p1b.push_str(ctx.arena, eff_cond1); p1b.push_ch(ctx.arena, ')');
    } else {
      p1b.push_str(ctx.arena, eff_cond1);
    }
    if (cond2.find_c("&&") >= 0) {
      p2b.push_ch(ctx.arena, '('); p2b.push_str(ctx.arena, cond2); p2b.push_ch(ctx.arena, ')');
    } else {
      p2b.push_str(ctx.arena, cond2);
    }
    Str p1 = p1b.view();
    Str p2 = p2b.view();
    uint32_t max_len = (is_o0_verbose_cond(p1) || is_o0_verbose_cond(p2)) ? 220u : 104u;
    if (p1.n + p2.n + 4u > max_len) continue;

    StrBuf hdr;
    hdr.push_c(ctx.arena, "if (");
    hdr.push_str(ctx.arena, p1);
    hdr.push_c(ctx.arena, " || ");
    hdr.push_str(ctx.arena, p2);
    hdr.push_c(ctx.arena, ") {");

    out.reserve(ctx.arena, rs.len);
    for (uint32_t k = 0u; k < first_start; ++k) out.push(ctx.arena, rs[k]);
    out.push(ctx.arena, clone_rec_code(r, hdr.view()));
    for (uint32_t k = i + 1u; k <= uclose1; ++k) out.push(ctx.arena, rs[k]);
    for (uint32_t k = uclose2 + 1u; k < rs.len; ++k) out.push(ctx.arena, rs[k]);
    return true;
  }
  return false;
}

// ============================================================================
// Pass 18 (5a): inline `goto L;` targeting simple `L: [epilogue;] return ...;`
// ============================================================================
bool pass_inline_return_goto(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  struct RetTarget {
    Str      label;
    Str      codes[9];
    uint32_t count = 0u;
    bool     deleted = false;
  };
  AVec<RetTarget> targets;
  AVec<Str> inner_decls;

  uint8_t min_indent = 255u;
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (!rs[i].blank && !is_label_code(rs[i].code) && rs[i].indent < min_indent) {
      min_indent = rs[i].indent;
    }
  }

  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (r.blank) continue;
    if (r.indent > min_indent && is_simple_decl_code(r.code)) {
      AVec<Str> ids;
      collect_idents(ctx.arena, r.code, ids);
      for (uint32_t j = 0u; j < ids.len; ++j) str_set_add(ctx.arena, inner_decls, ids[j]);
    }
    Str lb = label_name_of(r.code);
    if (lb.empty()) continue;

    uint32_t nxt = i + 1u;
    Str epilogue[8];
    uint32_t ep_len = 0u;
    uint32_t non_restore = 0u;
    while (nxt < rs.len && ep_len < 8u) {
      if (rs[nxt].blank) { ++nxt; continue; }
      const WorkRec& nr = rs[nxt];
      if (nr.has_lits) break;
      if (is_simple_return_line(nr.code)) break;
      if (is_callee_restore(nr.code) || (is_void_cast_stmt(nr.code) && !has_side_effect_cond(nr.code))) {
        epilogue[ep_len++] = nr.code;
        ++nxt;
        continue;
      }
      Str alhs, arhs;
      if (parse_simple_assign_expr(nr.code, &alhs, &arhs) && non_restore == 0u &&
          !has_side_effect_cond(arhs) && !has_mem_op_after_cast_strip(arhs)) {
        epilogue[ep_len++] = nr.code;
        ++non_restore;
        ++nxt;
        continue;
      }
      break;
    }
    while (nxt < rs.len && rs[nxt].blank) ++nxt;
    if (nxt < rs.len) {
      const WorkRec& nr = rs[nxt];
      if (!nr.has_lits && nr.code.n <= 72u && is_simple_return_line(nr.code)) {
        RetTarget rt;
        rt.label = lb;
        for (uint32_t e = 0u; e < ep_len; ++e) rt.codes[rt.count++] = epilogue[e];
        rt.codes[rt.count++] = nr.code;
        // Overwrite if duplicate label (Map.set semantics)
        bool found = false;
        for (uint32_t t = 0u; t < targets.len; ++t) {
          if (targets[t].label.eq(lb)) { targets[t] = rt; found = true; break; }
        }
        if (!found) targets.push(ctx.arena, rt);
      }
    }
  }
  if (targets.len == 0u) return false;

  if (inner_decls.len > 0u) {
    uint32_t alive = 0u;
    for (uint32_t t = 0u; t < targets.len; ++t) {
      bool conflict = false;
      for (uint32_t c = 0u; c < targets[t].count && !conflict; ++c) {
        AVec<Str> ids;
        collect_idents(ctx.arena, targets[t].codes[c], ids);
        for (uint32_t j = 0u; j < ids.len; ++j) {
          if (str_set_contains(inner_decls, ids[j])) { conflict = true; break; }
        }
      }
      if (conflict) targets[t].deleted = true;
      else ++alive;
    }
    if (alive == 0u) return false;
  }

  auto find_target = [&](Str lb) -> const RetTarget* {
    for (uint32_t t = 0u; t < targets.len; ++t) {
      if (!targets[t].deleted && targets[t].label.eq(lb)) return &targets[t];
    }
    return nullptr;
  };

  bool changed = false;
  out.reserve(ctx.arena, rs.len);
  for (uint32_t i = 0u; i < rs.len; ++i) {
    const WorkRec& r = rs[i];
    if (!r.blank && r.code.find_c("goto") >= 0) {
      Str cprefix, clbl;
      if (parse_case_goto(r.code, &cprefix, &clbl)) {
        const RetTarget* rt = find_target(clbl);
        if (rt && rt->count == 1u) {
          StrBuf b;
          b.push_str(ctx.arena, cprefix);
          b.push_str(ctx.arena, rt->codes[0]);
          out.push(ctx.arena, clone_rec_code(r, b.view()));
          changed = true;
          continue;
        }
        if (rt && rt->count == 2u) {
          Str alhs, arhs, rcast, rvar;
          if (parse_simple_assign_expr(rt->codes[0], &alhs, &arhs) &&
              parse_simple_cast_return_var(rt->codes[1], &rcast, &rvar) &&
              alhs.eq(rvar)) {
            StrBuf b;
            b.push_str(ctx.arena, cprefix);
            b.push_c(ctx.arena, "return ");
            if (!rcast.empty()) b.push_str(ctx.arena, rcast);
            b.push_ch(ctx.arena, '(');
            b.push_str(ctx.arena, arhs.trim());
            b.push_c(ctx.arena, ");");
            out.push(ctx.arena, clone_rec_code(r, b.view()));
            changed = true;
            continue;
          }
        }
      }
      Str gl;
      if (match_goto_stmt(r.code, &gl)) {
        const RetTarget* rt = find_target(gl);
        if (rt) {
          const WorkRec* prev = i > 0u ? &rs[i - 1u] : nullptr;
          const WorkRec* next = (i + 1u < rs.len) ? &rs[i + 1u] : nullptr;
          if (prev && !prev->blank && prev->indent + 1u == r.indent && prev->indent == min_indent &&
              starts_with_if_paren(prev->code) && prev->code.ends_with_c("{") &&
              next && !next->blank && next->indent == prev->indent && next->code.eq_c("}")) {
            out.push(ctx.arena, r);
            continue;
          }
          if (rt->count > 1u && is_preceded_by_braceless_parent(rs.data, i)) {
            out.push(ctx.arena, r);
            continue;
          }
          for (uint32_t k = 0u; k < rt->count; ++k) {
            WorkRec w = clone_rec_code(r, rt->codes[k]);
            if (k > 0u) {
              w.cmt = {nullptr, 0u};
              w.clear_cmt = 1u;
            }
            out.push(ctx.arena, w);
          }
          changed = true;
          continue;
        }
      }
    }
    out.push(ctx.arena, r);
  }
  return changed;
}

// ============================================================================
// Pass 19 (5e): move single-ref non-fallthrough return-terminated label block
// ============================================================================
bool pass_move_single_ref_return_block(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  struct GotoInfo {
    Str      label;
    uint32_t count = 0u;
    uint32_t pos = 0u;
  };
  AVec<GotoInfo> gmap;

  auto add_goto = [&](Str lb, uint32_t idx) {
    for (uint32_t k = 0u; k < gmap.len; ++k) {
      if (gmap[k].label.eq(lb)) {
        ++gmap[k].count;
        gmap[k].pos = idx;
        return;
      }
    }
    gmap.push(ctx.arena, {lb, 1u, idx});
  };

  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank || rs[i].code.find_c("goto") < 0) continue;
    Str c = rs[i].code;
    uint32_t p = 0u;
    while (p + 4u <= c.n) {
      int32_t at = c.find_c("goto", p);
      if (at < 0) break;
      uint32_t uat = static_cast<uint32_t>(at);
      bool lb_ok = (uat == 0u || !is_word(c.p[uat - 1u]));
      uint32_t q = uat + 4u;
      if (lb_ok && q < c.n && is_ws(c.p[q])) {
        while (q < c.n && is_ws(c.p[q])) ++q;
        if (q < c.n && is_ident_start(c.p[q])) {
          uint32_t ls = q;
          while (q < c.n && is_word(c.p[q])) ++q;
          uint32_t le = q;
          while (q < c.n && is_ws(c.p[q])) ++q;
          if (q < c.n && c.p[q] == ';') {
            add_goto(c.slice(ls, le), i);
          }
        }
      }
      p = uat + 4u;
    }
  }

  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank) continue;
    Str lb = label_name_of(rs[i].code);
    if (lb.empty()) continue;
    const GotoInfo* gi = nullptr;
    for (uint32_t k = 0u; k < gmap.len; ++k) {
      if (gmap[k].label.eq(lb)) { gi = &gmap[k]; break; }
    }
    if (!gi || gi->count != 1u) continue;
    uint32_t g_idx = gi->pos;
    Str gl;
    if (!match_goto_stmt(rs[g_idx].code, &gl)) continue;
    if (is_preceded_by_braceless_parent(rs.data, g_idx)) continue;

    int32_t prev = static_cast<int32_t>(i) - 1;
    while (prev >= 0 && rs[static_cast<uint32_t>(prev)].blank) --prev;
    if (prev < 0 || !is_jump_code(rs[static_cast<uint32_t>(prev)].code)) continue;

    uint32_t first_stmt = i + 1u;
    while (first_stmt < rs.len && rs[first_stmt].blank) ++first_stmt;
    if (first_stmt >= rs.len) continue;
    uint8_t block_ind = rs[first_stmt].indent;
    const WorkRec* block[14];
    uint32_t block_len = 0u;
    uint32_t end = first_stmt;
    bool valid = true;
    while (end < rs.len) {
      const WorkRec& cur = rs[end];
      if (cur.blank) { ++end; continue; }
      if (is_label_code(cur.code)) break;
      if (cur.indent < block_ind || (cur.indent == block_ind && !cur.code.empty() && cur.code.p[0] == '}')) break;
      if (cur.indent != block_ind) { valid = false; break; }
      if (is_simple_decl_code(cur.code) || has_brace_char(cur.code) || has_break_or_cont(cur.code) ||
          is_ctrl_or_case_kw_line(cur.code)) {
        valid = false;
        break;
      }
      if (block_len >= 13u) { valid = false; break; }
      block[block_len++] = &cur;
      ++end;
      if (is_return_stmt(cur.code)) break;
      if (block_len > 12u) { valid = false; break; }
    }
    if (!valid || block_len == 0u || !is_return_stmt(block[block_len - 1u]->code)) continue;
    if (g_idx >= i && g_idx < end) continue;

    uint32_t after_end = end;
    while (after_end < rs.len && rs[after_end].blank) ++after_end;
    if (after_end < rs.len && !is_label_code(rs[after_end].code) &&
        !(rs[after_end].indent < block_ind ||
          (rs[after_end].indent == block_ind && !rs[after_end].code.empty() && rs[after_end].code.p[0] == '}'))) {
      continue;
    }

    uint8_t g_ind = rs[g_idx].indent;
    out.reserve(ctx.arena, rs.len);
    for (uint32_t k = 0u; k < rs.len; ++k) {
      if (k >= i && k < end) continue;
      if (k == g_idx) {
        for (uint32_t b = 0u; b < block_len; ++b) {
          out.push(ctx.arena, clone_rec_indent(*block[b], g_ind));
        }
        continue;
      }
      out.push(ctx.arena, rs[k]);
    }
    return true;
  }
  return false;
}

// ============================================================================
// Pass 20 (6): remove unreferenced labels
// ============================================================================
bool pass_remove_unused_labels(StructCtx& ctx, const AVec<WorkRec>& rs, AVec<WorkRec>& out) {
  AVec<Str> used;
  bool has_any_label = false;
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank) continue;
    Str c = rs[i].code;
    if (!c.empty() && c.p[c.n - 1u] == ':' && is_label_code(c)) has_any_label = true;
    if (c.find_c("goto") >= 0) {
      uint32_t p = 0u;
      while (p + 4u <= c.n) {
        int32_t at = c.find_c("goto", p);
        if (at < 0) break;
        uint32_t uat = static_cast<uint32_t>(at);
        bool lb_ok = (uat == 0u || !is_word(c.p[uat - 1u]));
        uint32_t q = uat + 4u;
        if (lb_ok && q < c.n && is_ws(c.p[q])) {
          while (q < c.n && is_ws(c.p[q])) ++q;
          if (q < c.n && is_ident_start(c.p[q])) {
            uint32_t ls = q;
            while (q < c.n && is_word(c.p[q])) ++q;
            uint32_t le = q;
            while (q < c.n && is_ws(c.p[q])) ++q;
            if (q < c.n && c.p[q] == ';') {
              str_set_add(ctx.arena, used, c.slice(ls, le));
            }
          }
        }
        p = uat + 4u;
      }
    }
    if (c.find_c("&&") >= 0) {
      uint32_t p = 0u;
      while (p + 2u <= c.n) {
        int32_t at = c.find_c("&&", p);
        if (at < 0) break;
        uint32_t q = static_cast<uint32_t>(at) + 2u;
        while (q < c.n && is_ws(c.p[q])) ++q;
        if (q < c.n && is_ident_start(c.p[q])) {
          uint32_t ls = q;
          while (q < c.n && is_word(c.p[q])) ++q;
          str_set_add(ctx.arena, used, c.slice(ls, q));
        }
        p = static_cast<uint32_t>(at) + 2u;
      }
    }
  }
  if (!has_any_label) return false;

  bool changed = false;
  out.reserve(ctx.arena, rs.len);
  for (uint32_t i = 0u; i < rs.len; ++i) {
    Str lb = !rs[i].blank ? label_name_of(rs[i].code) : Str{nullptr, 0u};
    if (!lb.empty() && !str_set_contains(used, lb)) {
      changed = true;
      continue;
    }
    out.push(ctx.arena, rs[i]);
  }
  return changed;
}

// ============================================================================
// structureLoops main 8-iteration fixpoint driver
// ============================================================================
struct LoopFlags {
  bool has_if = false;
  bool has_else = false;
  bool has_while = false;
  bool has_while_one = false;
  bool has_do = false;
  bool has_goto = false;
  bool has_label = false;
  bool has_continue = false;
  bool has_return = false;
};

static LoopFlags scan_loop_flags(const AVec<WorkRec>& rs) {
  LoopFlags f;
  for (uint32_t i = 0u; i < rs.len; ++i) {
    if (rs[i].blank) continue;
    Str c = rs[i].code;
    if (c.empty()) continue;
    char ch = c.p[0];
    if (ch == 'i' && c.n >= 2u && c.p[1] == 'f') {
      f.has_if = true;
    } else if (ch == '}') {
      if (c.find_c("else") >= 0) { f.has_else = true; f.has_if = true; }
      else if (c.find_c("while") >= 0) { f.has_do = true; }
    } else if (ch == 'e' && c.starts_with_c("else")) {
      f.has_else = true;
    } else if (ch == 'w' && c.starts_with_c("while")) {
      f.has_while = true;
      if (!f.has_while_one && is_while_one(c)) f.has_while_one = true;
    } else if (ch == 'd' && (c.eq_c("do {") || c.eq_c("do"))) {
      f.has_do = true;
    } else if (ch == 'g' && c.starts_with_c("goto")) {
      f.has_goto = true;
    } else if (ch == 'c' && c.starts_with_c("continue")) {
      f.has_continue = true;
    } else if (ch == 'r' && c.starts_with_c("return")) {
      f.has_return = true;
    }
    if (!f.has_goto && c.find_c("goto") >= 0) f.has_goto = true;
    if (!f.has_label && c.p[c.n - 1u] == ':' && is_label_code(c)) f.has_label = true;
  }
  return f;
}

} // namespace hex_struct

extern "C" {

HEX_WASM_EXPORT("hex_struct_loops")
int32_t hex_struct_loops(struct HexStructFuncArgs* args) {
  if (!args) return -HEX_ERR_INVALID_ARG;
  if (args->in_rec_count == 0u || !args->in_recs) return 0;

  hex_struct::StructCtx ctx;
  if (!ctx.init_base(args)) return -HEX_ERR_OOM;

  hex_struct::AVec<hex_struct::WorkRec> cur;
  cur.reserve(ctx.arena, args->in_rec_count);
  for (uint32_t i = 0u; i < args->in_rec_count; ++i) {
    hex_struct::WorkRec w = hex_struct::make_in_work_rec(args->in_recs[i], i, ctx.text_buf);
    if (!w.removed) cur.push(ctx.arena, w);
  }
  if (ctx.arena.oom) return -HEX_ERR_OOM;
  if (cur.len == 0u) return 0;

  ctx.collect_float_names(cur.data, cur.len);
  uint8_t min_ind = 255u;
  for (uint32_t i = 0u; i < cur.len; ++i) {
    if (!cur[i].blank && !hex_struct::is_label_code(cur[i].code) && cur[i].indent < min_ind) {
      min_ind = cur[i].indent;
    }
  }
  ctx.min_ind = (min_ind == 255u) ? 0u : min_ind;
  if (ctx.arena.oom) return -HEX_ERR_OOM;

  bool any_changed = false;
  for (uint32_t iter = 0u; iter < 8u; ++iter) {
    bool step_changed = false;
    hex_struct::LoopFlags flags = hex_struct::scan_loop_flags(cur);

    auto run_pass = [&](bool cond, bool (*fn)(hex_struct::StructCtx&, const hex_struct::AVec<hex_struct::WorkRec>&,
                                              hex_struct::AVec<hex_struct::WorkRec>&)) {
      if (!cond || ctx.arena.oom) return;
      hex_struct::AVec<hex_struct::WorkRec> next;
      if (fn(ctx, cur, next)) {
        if (ctx.arena.oom) return;
        cur = next;
        ctx.invalidate_ident_stats();
        step_changed = true;
        any_changed = true;
        flags = hex_struct::scan_loop_flags(cur);
      }
    };

    run_pass(flags.has_continue && (flags.has_while || flags.has_do), hex_struct::pass_strip_trailing_continue);
    run_pass(ctx.is_void && flags.has_return,                         hex_struct::pass_strip_trailing_void_return);
    run_pass(flags.has_if,                                            hex_struct::pass_clean_empty_branches);
    run_pass(flags.has_else,                                          hex_struct::pass_factor_common_if_else_tail);
    run_pass(flags.has_else,                                          hex_struct::pass_canonicalize_if_else);
    run_pass(flags.has_if,                                            hex_struct::pass_merge_nested_if);
    run_pass(flags.has_while_one,                                     hex_struct::pass_simplify_while_one);
    run_pass(flags.has_while,                                         hex_struct::pass_while_to_for);
    run_pass(flags.has_do,                                            hex_struct::pass_do_while_to_for);
    run_pass(flags.has_return,                                        hex_struct::pass_collapse_o0_return_epilogue);
    run_pass(flags.has_return,                                        hex_struct::pass_fold_return_ternary);
    run_pass(flags.has_if,                                            hex_struct::pass_fold_assign_ternary);
    run_pass(flags.has_else && flags.has_return,                      hex_struct::pass_push_return_into_closed_if_else);
    run_pass(flags.has_if,                                            hex_struct::pass_invert_early_exit);
    run_pass(!ctx.skip_flatten_else && flags.has_else,                hex_struct::pass_flatten_early_return_else);
    run_pass(flags.has_goto && flags.has_label,                       hex_struct::pass_structure_if_goto);
    run_pass(flags.has_if,                                            hex_struct::pass_merge_consecutive_if_jump);
    run_pass(flags.has_goto && flags.has_label,                       hex_struct::pass_inline_return_goto);
    run_pass(flags.has_goto && flags.has_label,                       hex_struct::pass_move_single_ref_return_block);
    run_pass(flags.has_label,                                         hex_struct::pass_remove_unused_labels);

    if (ctx.arena.oom) return -HEX_ERR_OOM;
    if (!step_changed) break;
  }

  if (!any_changed) return 0;
  return hex_struct::write_out_recs(args, cur.data, cur.len);
}

} // extern "C"
