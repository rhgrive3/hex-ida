#include "ida_layout_common.hpp"

namespace hex_layout {

enum StmtKind : uint8_t {
  STMT_NONE = 0,
  STMT_SIMPLE = 1,
  STMT_DO = 2,
  STMT_SWITCH = 3,
  STMT_LOOP = 4,
  STMT_IF = 5,
};

struct StmtParse {
  bool ok = false;
  uint32_t end_pos = 0;
  bool ends_with_open_if = false;
  StmtKind kind = STMT_NONE;
};

static bool is_simple_single_stmt(LayoutCtx& ctx, const Rec& r) {
  if (r.blank) return false;
  Str c = str_trim(r.code);
  if (c.n == 0 || str_eq_c(c, "{") || str_eq_c(c, "}") || str_eq_c(c, ";")) return false;
  if (str_contains_char(c, '{') || str_contains_char(c, '}')) return false;
  if (is_nested_or_unsafe_stmt(c)) return false;
  if (r.kind == HEX_LAYOUT_KIND_DECL) return false;
  DeclInfo info;
  if (parse_local_decl(ctx, r, info)) return false;
  // REG-LAYOUT-MULTI (tests/ida-supremacy-expr-names.test.mjs): dropping
  // braces around "v1 = 1; return 42;" makes the return unconditional.
  // As in ida-layout.js, keep braces if any earlier semicolon is present.
  return c.p[c.n - 1] == ';' && !str_contains_char({c.p, c.n - 1}, ';');
}

static int32_t find_matching_brace(const AVec<Rec>& recs, uint32_t open_idx) {
  int32_t depth = 0;
  for (uint32_t i = open_idx; i < recs.len; ++i) {
    if (recs[i].blank) continue;
    depth += count_braces(recs[i].code);
    if (depth == 0) return static_cast<int32_t>(i);
    if (depth < 0) return -1;
  }
  return -1;
}

static StmtParse consume_one_stmt(LayoutCtx& ctx, const AVec<Rec>& stmts, uint32_t pos,
                                  int32_t indent, uint32_t rec_depth) {
  if (rec_depth > 64u || pos >= stmts.len) return {};
  const Rec& r = stmts[pos];
  if (r.indent != indent) return {};
  Str c = str_trim(r.code);
  if (c.n == 0 || str_eq_c(c, "{") || str_eq_c(c, "}")) return {};
  if (is_label_line(c) || is_case_or_default(c)) return {};
  if (r.kind == HEX_LAYOUT_KIND_DECL) return {};
  DeclInfo dinfo;
  if (parse_local_decl(ctx, r, dinfo)) return {};

  if (is_simple_single_stmt(ctx, r)) {
    return StmtParse{true, pos + 1u, false, STMT_SIMPLE};
  }

  auto consume_body = [&](uint32_t hdr_idx, bool is_kr) -> StmtParse {
    if (is_kr) {
      int32_t close_idx = find_matching_brace(stmts, hdr_idx);
      if (close_idx <= static_cast<int32_t>(hdr_idx) || stmts[close_idx].indent != indent) return {};
      return StmtParse{true, static_cast<uint32_t>(close_idx) + 1u, false, STMT_NONE};
    }
    if (hdr_idx + 1u < stmts.len &&
        str_eq_c(str_trim(stmts[hdr_idx + 1u].code), "{") &&
        stmts[hdr_idx + 1u].indent == indent) {
      int32_t close_idx = find_matching_brace(stmts, hdr_idx + 1u);
      if (close_idx <= static_cast<int32_t>(hdr_idx + 1u) || stmts[close_idx].indent != indent) return {};
      return StmtParse{true, static_cast<uint32_t>(close_idx) + 1u, false, STMT_NONE};
    }
    return consume_one_stmt(ctx, stmts, hdr_idx + 1u, indent + 1, rec_depth + 1u);
  };

  if (str_eq_c(c, "do") || is_do_kr(c)) {
    bool is_kr = (c.p[c.n - 1] == '{');
    uint32_t open_pos = is_kr ? pos : (pos + 1u);
    if (!is_kr) {
      if (open_pos >= stmts.len || !str_eq_c(str_trim(stmts[open_pos].code), "{") ||
          stmts[open_pos].indent != indent) return {};
    }
    int32_t close_idx = find_matching_brace(stmts, open_pos);
    if (close_idx <= static_cast<int32_t>(open_pos) || stmts[close_idx].indent != indent) return {};
    Str close_code = str_trim(stmts[close_idx].code);
    if (is_do_close_while(close_code)) {
      return StmtParse{true, static_cast<uint32_t>(close_idx) + 1u, false, STMT_DO};
    }
    if (str_eq_c(close_code, "}") &&
        static_cast<uint32_t>(close_idx) + 1u < stmts.len &&
        stmts[close_idx + 1].indent == indent &&
        is_do_while_tail(str_trim(stmts[close_idx + 1].code))) {
      return StmtParse{true, static_cast<uint32_t>(close_idx) + 2u, false, STMT_DO};
    }
    return {};
  }

  bool is_kr = (c.p[c.n - 1] == '{');
  Str hdr = is_kr ? str_trim(c.slice(0, c.n - 1u)) : c;

  if (is_switch_hdr(hdr)) {
    uint32_t open_pos = is_kr ? pos : (pos + 1u);
    if (!is_kr) {
      if (open_pos >= stmts.len || !str_eq_c(str_trim(stmts[open_pos].code), "{") ||
          stmts[open_pos].indent != indent) return {};
    }
    int32_t close_idx = find_matching_brace(stmts, open_pos);
    if (close_idx <= static_cast<int32_t>(open_pos) || stmts[close_idx].indent != indent) return {};
    return StmtParse{true, static_cast<uint32_t>(close_idx) + 1u, false, STMT_SWITCH};
  }

  if (is_loop_hdr(hdr)) {
    StmtParse b = consume_body(pos, is_kr);
    if (!b.ok) return {};
    return StmtParse{true, b.end_pos, b.ends_with_open_if, STMT_LOOP};
  }

  if (is_if_hdr(hdr)) {
    StmtParse first = consume_body(pos, is_kr);
    if (!first.ok) return {};
    uint32_t cur_end = first.end_pos;
    bool open_if = true;
    while (cur_end < stmts.len && stmts[cur_end].indent == indent) {
      Str nc = str_trim(stmts[cur_end].code);
      bool nkr = (nc.n > 0 && nc.p[nc.n - 1] == '{');
      Str nhdr = nkr ? str_trim(nc.slice(0, nc.n - 1u)) : nc;
      if (is_else_if_hdr(nhdr)) {
        StmtParse b = consume_body(cur_end, nkr);
        if (!b.ok) return {};
        cur_end = b.end_pos;
        open_if = true;
      } else if (str_eq_c(nhdr, "else")) {
        StmtParse b = consume_body(cur_end, nkr);
        if (!b.ok) return {};
        cur_end = b.end_pos;
        open_if = b.ends_with_open_if;
        break;
      } else {
        break;
      }
    }
    return StmtParse{true, cur_end, open_if, STMT_IF};
  }

  return {};
}

// ---------------------------------------------------------------------------
// Pass 6a: removeEmptyElseBlocks (L1977-2025)
// ---------------------------------------------------------------------------

void remove_empty_else_blocks(LayoutCtx& ctx, const AVec<Rec>& body, AVec<Rec>& out) {
  VolatileArena& a = *ctx.arena;
  out.len = 0;
  for (uint32_t i = 0; i < body.len; ++i) {
    const Rec& r = body[i];
    if (r.blank) {
      out.push(a, r);
      continue;
    }
    Str c = str_trim(r.code);
    if (str_trim(r.cmt).n == 0 && (str_eq_c(c, "else") || is_else_kr(c))) {
      bool is_kr = (c.p[c.n - 1] == '{');
      int32_t open_idx = -1;
      if (is_kr) {
        open_idx = static_cast<int32_t>(i);
      } else {
        for (uint32_t j = i + 1u; j < body.len; ++j) {
          if (body[j].blank) continue;
          if (str_eq_c(str_trim(body[j].code), "{") &&
              body[j].indent == r.indent && str_trim(body[j].cmt).n == 0) {
            open_idx = static_cast<int32_t>(j);
          }
          break;
        }
      }
      if (open_idx >= 0) {
        int32_t close_idx = -1;
        for (uint32_t j = static_cast<uint32_t>(open_idx) + 1u; j < body.len; ++j) {
          if (body[j].blank) continue;
          if (str_eq_c(str_trim(body[j].code), "}") &&
              body[j].indent == r.indent && str_trim(body[j].cmt).n == 0) {
            close_idx = static_cast<int32_t>(j);
          }
          break;
        }
        if (close_idx >= 0) {
          const Rec* next_nb = nullptr;
          for (uint32_t j = static_cast<uint32_t>(close_idx) + 1u; j < body.len; ++j) {
            if (!body[j].blank) { next_nb = &body[j]; break; }
          }
          bool followed_by_else = next_nb && next_nb->indent <= r.indent &&
                                  is_else_lead(str_trim(next_nb->code));
          if (!followed_by_else) {
            i = static_cast<uint32_t>(close_idx);
            continue;
          }
        }
      }
    }
    out.push(a, r);
  }
}

// ---------------------------------------------------------------------------
// Pass 6b: elideSingleStmtBraces (L2027-2108, max 12 passes)
// ---------------------------------------------------------------------------

void elide_single_stmt_braces(LayoutCtx& ctx, const AVec<Rec>& body, AVec<Rec>& out) {
  VolatileArena& a = *ctx.arena;
  AVec<Rec> cur;
  for (uint32_t i = 0; i < body.len; ++i) cur.push(a, body[i]);

  for (uint32_t pass = 0; pass < 12u; ++pass) {
    AVec<Rec> next;
    bool changed = false;

    for (uint32_t i = 0; i < cur.len; ++i) {
      const Rec& r = cur[i];
      if (r.blank) {
        next.push(a, r);
        continue;
      }
      Str c = str_trim(r.code);
      int32_t open_idx = -1;
      bool is_kr = false;
      Str hdr{};

      if (i + 2u < cur.len && !cur[i + 1u].blank &&
          str_eq_c(str_trim(cur[i + 1u].code), "{") &&
          cur[i + 1u].indent == r.indent && str_trim(cur[i + 1u].cmt).n == 0 &&
          is_ctrl_header(c)) {
        open_idx = static_cast<int32_t>(i) + 1;
        is_kr = false;
        hdr = c;
      } else if (c.n > 0 && c.p[c.n - 1] == '{' && i + 1u < cur.len) {
        Str cand = str_trim(c.slice(0, c.n - 1u));
        if (is_ctrl_header(cand)) {
          open_idx = static_cast<int32_t>(i);
          is_kr = true;
          hdr = cand;
        }
      }

      if (open_idx >= 0) {
        int32_t close_idx = find_matching_brace(cur, static_cast<uint32_t>(open_idx));
        if (close_idx > open_idx &&
            str_eq_c(str_trim(cur[close_idx].code), "}") &&
            cur[close_idx].indent == r.indent &&
            str_trim(cur[close_idx].cmt).n == 0) {
          AVec<Rec> inner_nb;
          for (uint32_t k = static_cast<uint32_t>(open_idx) + 1u; k < static_cast<uint32_t>(close_idx); ++k) {
            if (!cur[k].blank) inner_nb.push(a, cur[k]);
          }
          if (inner_nb.len == 0 && !str_eq_c(hdr, "else")) {
            Rec nr = r;
            StrBuf sb;
            sb.push_str(a, hdr);
            sb.push_ch(a, ';');
            nr.code = sb.view();
            nr.code_modified = true;
            next.push(a, nr);
            i = static_cast<uint32_t>(close_idx);
            changed = true;
            continue;
          }
          if (inner_nb.len > 0) {
            StmtParse parsed = consume_one_stmt(ctx, inner_nb, 0u, r.indent + 1, 0u);
            if (parsed.ok && parsed.end_pos == inner_nb.len) {
              const Rec* next_nb = nullptr;
              for (uint32_t k = static_cast<uint32_t>(close_idx) + 1u; k < cur.len; ++k) {
                if (!cur[k].blank) { next_nb = &cur[k]; break; }
              }
              bool followed_by_else = next_nb && next_nb->indent <= r.indent &&
                                      is_else_lead(str_trim(next_nb->code));
              bool safe = !followed_by_else || !parsed.ends_with_open_if;
              if (safe) {
                if (is_kr) {
                  Rec nr = r;
                  nr.code = hdr;
                  nr.code_modified = true;
                  next.push(a, nr);
                } else {
                  next.push(a, r);
                }
                for (uint32_t k = static_cast<uint32_t>(open_idx) + 1u; k < static_cast<uint32_t>(close_idx); ++k) {
                  next.push(a, cur[k]);
                }
                i = static_cast<uint32_t>(close_idx);
                changed = true;
                continue;
              }
            }
          }
        }
      }
      next.push(a, r);
    }

    cur = next;
    if (!changed || ctx.check_oom()) break;
  }

  out = cur;
}

// ---------------------------------------------------------------------------
// Pass 6c: foldElseIfChains (L2110-2167, max 12 passes)
// ---------------------------------------------------------------------------

void fold_else_if_chains(LayoutCtx& ctx, const AVec<Rec>& body, AVec<Rec>& out) {
  VolatileArena& a = *ctx.arena;
  AVec<Rec> cur;
  for (uint32_t i = 0; i < body.len; ++i) cur.push(a, body[i]);

  for (uint32_t pass = 0; pass < 12u; ++pass) {
    AVec<Rec> non_blank;
    AVec<uint32_t> orig_idx;
    for (uint32_t k = 0; k < cur.len; ++k) {
      if (!cur[k].blank) {
        non_blank.push(a, cur[k]);
        orig_idx.push(a, k);
      }
    }
    if (ctx.check_oom() || orig_idx.len != non_blank.len) break;

    AVec<Rec> next;
    bool changed = false;
    uint32_t nb_pos = 0;

    for (uint32_t i = 0; i < cur.len; ++i) {
      const Rec& r = cur[i];
      if (r.blank) {
        next.push(a, r);
        continue;
      }
      uint32_t my_nb = nb_pos++;
      if (str_eq_c(str_trim(r.code), "else") && str_trim(r.cmt).n == 0 &&
          my_nb + 1u < non_blank.len) {
        const Rec& next_r = non_blank[my_nb + 1u];
        Str nt = str_trim(next_r.code);
        Str next_hdr = (nt.n > 0 && nt.p[nt.n - 1] == '{') ? str_trim(nt.slice(0, nt.n - 1u)) : nt;
        if (next_r.indent == r.indent + 1 && is_if_hdr(next_hdr)) {
          StmtParse parsed = consume_one_stmt(ctx, non_blank, my_nb + 1u, r.indent + 1, 0u);
          if (parsed.ok && parsed.kind == STMT_IF) {
            uint32_t if_start_orig = orig_idx[my_nb + 1u];
            uint32_t if_end_orig = orig_idx[parsed.end_pos - 1u];
            const Rec& if_rec = cur[if_start_orig];
            Rec merged = if_rec;
            merged.indent = r.indent;
            StrBuf sb;
            sb.push_c(a, "else ");
            sb.push_str(a, str_trim(if_rec.code));
            merged.code = sb.view();
            merged.code_modified = true;
            next.push(a, merged);

            for (uint32_t k = if_start_orig + 1u; k <= if_end_orig; ++k) {
              if (cur[k].blank) {
                next.push(a, cur[k]);
              } else {
                Rec ded = cur[k];
                ded.indent = ded.indent > 0 ? (ded.indent - 1) : 0;
                next.push(a, ded);
              }
            }
            i = if_end_orig;
            nb_pos = parsed.end_pos;
            changed = true;
            continue;
          }
        }
      }
      next.push(a, r);
    }

    cur = next;
    if (!changed || ctx.check_oom()) break;
  }

  out = cur;
}

// ---------------------------------------------------------------------------
// Pass 6d: dropRedundantElseAfterTerminator (L2175-2254, max 8 passes)
// ---------------------------------------------------------------------------

void drop_redundant_else_after_terminator(LayoutCtx& ctx, const AVec<Rec>& body, AVec<Rec>& out) {
  VolatileArena& a = *ctx.arena;
  AVec<Rec> cur;
  for (uint32_t i = 0; i < body.len; ++i) cur.push(a, body[i]);

  for (uint32_t pass = 0; pass < 8u; ++pass) {
    AVec<Rec> next;
    bool changed = false;

    for (uint32_t i = 0; i < cur.len; ++i) {
      const Rec& r = cur[i];
      if (r.blank || !str_eq_c(str_trim(r.code), "else") || str_trim(r.cmt).n > 0) {
        next.push(a, r);
        continue;
      }

      const Rec* prev1 = nullptr;
      const Rec* prev2 = nullptr;
      const Rec* prev3 = nullptr;
      for (int32_t j = static_cast<int32_t>(next.len) - 1; j >= 0; --j) {
        if (next[j].blank) continue;
        if (!prev1) prev1 = &next[j];
        else if (!prev2) prev2 = &next[j];
        else { prev3 = &next[j]; break; }
      }

      bool enclosed_by_braceless = prev3 && prev3->indent == r.indent - 1 &&
                                   is_braceless_ctrl_line(str_trim(prev3->code));
      if (!enclosed_by_braceless &&
          prev1 && prev1->indent == r.indent + 1 && is_term_stmt(str_trim(prev1->code)) &&
          prev2 && prev2->indent == r.indent && is_if_hdr(str_trim(prev2->code))) {
        int32_t open_idx = -1;
        for (uint32_t j = i + 1u; j < cur.len; ++j) {
          if (cur[j].blank) continue;
          if (str_eq_c(str_trim(cur[j].code), "{") &&
              cur[j].indent == r.indent && str_trim(cur[j].cmt).n == 0) {
            open_idx = static_cast<int32_t>(j);
          }
          break;
        }
        if (open_idx >= 0) {
          int32_t close_idx = find_matching_brace(cur, static_cast<uint32_t>(open_idx));
          if (close_idx > open_idx &&
              str_eq_c(str_trim(cur[close_idx].code), "}") &&
              cur[close_idx].indent == r.indent && str_trim(cur[close_idx].cmt).n == 0) {
            bool has_block_decl = false;
            for (uint32_t k = static_cast<uint32_t>(open_idx) + 1u; k < static_cast<uint32_t>(close_idx); ++k) {
              const Rec& rk = cur[k];
              if (rk.blank || rk.indent != r.indent + 1) continue;
              DeclInfo dinfo;
              if (rk.kind == HEX_LAYOUT_KIND_DECL || parse_local_decl(ctx, rk, dinfo)) {
                has_block_decl = true;
                break;
              }
            }
            if (!has_block_decl) {
              for (uint32_t k = static_cast<uint32_t>(open_idx) + 1u; k < static_cast<uint32_t>(close_idx); ++k) {
                if (cur[k].blank) {
                  next.push(a, cur[k]);
                } else {
                  Rec ded = cur[k];
                  ded.indent = ded.indent > 0 ? (ded.indent - 1) : 0;
                  next.push(a, ded);
                }
              }
              i = static_cast<uint32_t>(close_idx);
              changed = true;
              continue;
            }
          }
        }
      }
      next.push(a, r);
    }

    cur = next;
    if (!changed || ctx.check_oom()) break;
  }

  out = cur;
}

// ---------------------------------------------------------------------------
// Pass 6e: normalizeBlankLines (L2256-2279)
// ---------------------------------------------------------------------------

void normalize_blank_lines(LayoutCtx& ctx, const AVec<Rec>& body, AVec<Rec>& out) {
  VolatileArena& a = *ctx.arena;
  out.len = 0;
  for (uint32_t i = 0; i < body.len; ++i) {
    const Rec& r = body[i];
    if (!r.blank) {
      out.push(a, r);
      continue;
    }
    if (out.len == 0) continue;
    const Rec& prev = out[out.len - 1u];
    if (prev.blank) continue;
    Str pt = str_trim(prev.code);
    if (pt.n > 0 && pt.p[pt.n - 1] == '{') continue;
    const Rec* next_nb = nullptr;
    for (uint32_t j = i + 1u; j < body.len; ++j) {
      if (!body[j].blank) { next_nb = &body[j]; break; }
    }
    if (!next_nb) continue;
    Str nt = str_trim(next_nb->code);
    if (nt.n > 0 && nt.p[0] == '}') continue;
    out.push(a, r);
  }
}

// ---------------------------------------------------------------------------
// recordsEqual & Top-Level Entry Point: hex_layout_polish
// ---------------------------------------------------------------------------

static bool records_equal_raw(const HexLayoutArgs* args, const AVec<Rec>& result) {
  if (args->rec_count != result.len) return false;
  for (uint32_t i = 0; i < result.len; ++i) {
    const HexLayoutInRec& a = args->recs[i];
    const Rec& b = result[i];
    bool a_blank = (a.flags & HEX_LAYOUT_IN_BLANK) != 0;
    if (a_blank != b.blank) return false;
    if (a.indent != b.indent) return false;
    Str a_code{args->text_buf + a.code_off, a.code_len};
    Str a_cmt{args->text_buf + a.cmt_off, a.cmt_len};
    if (!str_eq(a_code, b.code)) return false;
    if (!str_eq(a_cmt, b.cmt)) return false;
  }
  return true;
}

} // namespace hex_layout

extern "C" {

HEX_WASM_EXPORT("hex_layout_polish")
int32_t hex_layout_polish(const struct HexLayoutArgs* args) {
  using namespace hex_layout;

  if (!args || !args->out_rec_count || !args->out_str_len) return -HEX_ERR_INVALID_ARG;
  if (args->rec_count > 0 && !args->recs) return -HEX_ERR_INVALID_ARG;
  if (args->text_buf_len > 0 && !args->text_buf) return -HEX_ERR_INVALID_ARG;
  if (args->lit_count > 0 && !args->lit_utf16_lens) return -HEX_ERR_INVALID_ARG;
  if (args->out_recs_cap > 0 && !args->out_recs) return -HEX_ERR_INVALID_ARG;
  if (args->out_str_cap > 0 && !args->out_str_buf) return -HEX_ERR_INVALID_ARG;

  *args->out_rec_count = 0;
  *args->out_str_len = 0;

  if (args->rec_count < 3u) return 0;

  // Validate all input spans
  for (uint32_t i = 0; i < args->rec_count; ++i) {
    const HexLayoutInRec& ir = args->recs[i];
    if (ir.code_off > args->text_buf_len || ir.code_len > args->text_buf_len - ir.code_off) {
      return -HEX_ERR_INVALID_ARG;
    }
    if (ir.cmt_off > args->text_buf_len || ir.cmt_len > args->text_buf_len - ir.cmt_off) {
      return -HEX_ERR_INVALID_ARG;
    }
    if (ir.lit_count > 0 &&
        (ir.lit_start > args->lit_count || ir.lit_count > args->lit_count - ir.lit_start)) {
      return -HEX_ERR_INVALID_ARG;
    }
    if (ir.indent < -1000000 || ir.indent > 1000000) {
      return -HEX_ERR_INVALID_ARG;
    }
  }
  if ((args->flags & HEX_LAYOUT_OPT_HAS_BODY_INDENT) &&
      (args->body_indent < -1000000 || args->body_indent > 1000000)) {
    return -HEX_ERR_INVALID_ARG;
  }

  VolatileArena arena;
  LayoutCtx ctx{};
  ctx.arena = &arena;
  ctx.lit_utf16_lens = args->lit_utf16_lens;
  ctx.lit_total = args->lit_count;

  // Clone non-removed records (matching cloneRec)
  AVec<Rec> cloned;
  for (uint32_t i = 0; i < args->rec_count; ++i) {
    const HexLayoutInRec& ir = args->recs[i];
    if ((ir.flags & HEX_LAYOUT_IN_REMOVED) != 0) continue;
    Rec r{};
    r.src_idx = static_cast<int32_t>(i);
    r.lits_src_idx = -1;
    r.indent = ir.indent;
    r.code = Str{args->text_buf + ir.code_off, ir.code_len};
    r.cmt = Str{args->text_buf + ir.cmt_off, ir.cmt_len};
    r.lit_start = ir.lit_start;
    r.lit_count = ir.lit_count;
    r.kind = ir.kind;
    bool raw_blank = (ir.flags & HEX_LAYOUT_IN_BLANK) != 0;
    r.blank = raw_blank || (str_trim(r.code).n == 0 && str_trim(r.cmt).n == 0);
    cloned.push(arena, r);
  }
  if (ctx.check_oom()) return -HEX_ERR_OOM;

  FuncBounds bounds{};
  if (!find_function_bounds(cloned, bounds)) return 0;

  int32_t body_indent = (args->flags & HEX_LAYOUT_OPT_HAS_BODY_INDENT)
      ? args->body_indent
      : (cloned[bounds.open_idx].indent + 1);
  uint32_t max_vars_per_line = args->max_vars_per_line >= 1u ? args->max_vars_per_line : 4u;
  bool elide_braces = (args->flags & HEX_LAYOUT_OPT_ELIDE_BRACES) != 0;
  bool do_fold_decl_init = (args->flags & HEX_LAYOUT_OPT_FOLD_DECL_INIT) != 0;
  bool do_sort_decls = (args->flags & HEX_LAYOUT_OPT_SORT_DECLS) != 0;
  bool do_group_init_decls = (args->flags & HEX_LAYOUT_OPT_GROUP_INIT_DECLS) != 0;
  bool do_align_comments = (args->flags & HEX_LAYOUT_OPT_ALIGN_COMMENTS) != 0;

  AVec<Rec> body;
  for (uint32_t i = bounds.open_idx + 1u; i < bounds.close_idx; ++i) {
    body.push(arena, cloned[i]);
  }
  if (ctx.check_oom()) return -HEX_ERR_OOM;

  // Pass 1: removeRedundantEmptyStatements
  AVec<Rec> body1;
  remove_redundant_empty_statements(ctx, body, body1);
  if (ctx.check_oom()) return -HEX_ERR_OOM;

  // Pass 2: removeUnusedDeclarations
  AVec<Rec> body2;
  remove_unused_declarations(ctx, body1, body_indent, body2);
  if (ctx.check_oom()) return -HEX_ERR_OOM;

  // Pass 3: partitionAndHoistDecls
  AVec<Rec> top_decls;
  AVec<Rec> exec_body;
  partition_and_hoist_decls(ctx, body2, body_indent, top_decls, exec_body);
  if (ctx.check_oom()) return -HEX_ERR_OOM;

  // Pass 3b: foldLeadingDeclInits + stripRedundantDeclInitCasts
  if (do_fold_decl_init) {
    if (top_decls.len > 0 && exec_body.len > 0) {
      AVec<Rec> folded_decls;
      AVec<Rec> folded_exec;
      fold_leading_decl_inits(ctx, top_decls, exec_body, body_indent,
                              cloned[bounds.sig_idx], max_vars_per_line,
                              folded_decls, folded_exec);
      top_decls = folded_decls;
      exec_body = folded_exec;
      if (ctx.check_oom()) return -HEX_ERR_OOM;
    }
    if (top_decls.len > 0) {
      AVec<Rec> stripped;
      strip_redundant_decl_init_casts(ctx, top_decls, cloned[bounds.sig_idx], stripped);
      top_decls = stripped;
      if (ctx.check_oom()) return -HEX_ERR_OOM;
    }
  }

  // Pass 4: groupDeclarations -> sortDeclBlock -> mergeCompatibleDecls
  AVec<Rec> grouped_decls;
  group_declarations(ctx, top_decls, max_vars_per_line, do_group_init_decls, grouped_decls);
  if (ctx.check_oom()) return -HEX_ERR_OOM;

  if (do_sort_decls && grouped_decls.len > 1u) {
    AVec<Rec> sorted;
    sort_decl_block(ctx, grouped_decls, &cloned[bounds.sig_idx], sorted);
    grouped_decls = sorted;
    if (ctx.check_oom()) return -HEX_ERR_OOM;
  }

  if (do_group_init_decls && grouped_decls.len > 1u) {
    AVec<Rec> merged;
    merge_compatible_decls(ctx, grouped_decls, max_vars_per_line, &cloned[bounds.sig_idx], merged);
    grouped_decls = merged;
    if (ctx.check_oom()) return -HEX_ERR_OOM;
  }

  // Pass 5: alignDeclComments
  align_decl_comments(ctx, grouped_decls, do_align_comments);
  if (ctx.check_oom()) return -HEX_ERR_OOM;

  // Pass 6: control-flow polish + normalizeBlankLines
  AVec<Rec> polished_exec;
  if (elide_braces) {
    AVec<Rec> e1, e2, e3;
    remove_empty_else_blocks(ctx, exec_body, e1);
    if (ctx.check_oom()) return -HEX_ERR_OOM;
    elide_single_stmt_braces(ctx, e1, e2);
    if (ctx.check_oom()) return -HEX_ERR_OOM;
    fold_else_if_chains(ctx, e2, e3);
    if (ctx.check_oom()) return -HEX_ERR_OOM;
    drop_redundant_else_after_terminator(ctx, e3, polished_exec);
    if (ctx.check_oom()) return -HEX_ERR_OOM;
  } else {
    polished_exec = exec_body;
  }

  AVec<Rec> clean_exec;
  normalize_blank_lines(ctx, polished_exec, clean_exec);
  if (ctx.check_oom()) return -HEX_ERR_OOM;

  // Assemble final result
  AVec<Rec> result;
  for (uint32_t i = 0; i < bounds.sig_idx; ++i) result.push(arena, cloned[i]);
  result.push(arena, cloned[bounds.sig_idx]);
  result.push(arena, cloned[bounds.open_idx]);
  for (uint32_t i = 0; i < grouped_decls.len; ++i) result.push(arena, grouped_decls[i]);
  if (grouped_decls.len > 0 && clean_exec.len > 0) {
    Rec blank_rec{};
    blank_rec.src_idx = -1;
    blank_rec.lits_src_idx = -1;
    blank_rec.indent = body_indent;
    blank_rec.code = {nullptr, 0};
    blank_rec.cmt = {nullptr, 0};
    blank_rec.kind = HEX_LAYOUT_KIND_BLANK;
    blank_rec.blank = true;
    result.push(arena, blank_rec);
  }
  for (uint32_t i = 0; i < clean_exec.len; ++i) result.push(arena, clean_exec[i]);
  result.push(arena, cloned[bounds.close_idx]);
  for (uint32_t i = bounds.close_idx + 1u; i < cloned.len; ++i) result.push(arena, cloned[i]);
  if (ctx.check_oom()) return -HEX_ERR_OOM;

  if (records_equal_raw(args, result)) return 0;

  if (result.len > args->out_recs_cap) return -HEX_ERR_OOM;

  uint32_t str_pos = 0;
  for (uint32_t i = 0; i < result.len; ++i) {
    const Rec& r = result[i];
    HexLayoutOutRec& o = args->out_recs[i];
    o.src_idx = r.src_idx;
    o.lits_src_idx = r.lits_src_idx;
    o.indent = r.indent;
    o.code_off = 0;
    o.code_len = 0;
    o.cmt_off = 0;
    o.cmt_len = 0;
    uint8_t flags = 0;
    if (r.blank) flags |= HEX_LAYOUT_OUT_BLANK;
    if (r.set_kind_decl) flags |= HEX_LAYOUT_OUT_SET_KIND_DECL;

    if (r.src_idx >= 0 && !r.code_modified) {
      flags |= HEX_LAYOUT_OUT_KEEP_CODE;
    } else if (r.code.n > 0) {
      if (r.code.n > args->out_str_cap - str_pos) return -HEX_ERR_OOM;
      for (uint32_t k = 0; k < r.code.n; ++k) args->out_str_buf[str_pos + k] = r.code.p[k];
      o.code_off = str_pos;
      o.code_len = r.code.n;
      str_pos += r.code.n;
    }

    if (r.src_idx >= 0 && !r.cmt_modified) {
      flags |= HEX_LAYOUT_OUT_KEEP_CMT;
    } else if (r.cmt.n > 0) {
      if (r.cmt.n > args->out_str_cap - str_pos) return -HEX_ERR_OOM;
      for (uint32_t k = 0; k < r.cmt.n; ++k) args->out_str_buf[str_pos + k] = r.cmt.p[k];
      o.cmt_off = str_pos;
      o.cmt_len = r.cmt.n;
      str_pos += r.cmt.n;
    }

    o.flags = flags;
    o.reserved[0] = 0;
    o.reserved[1] = 0;
    o.reserved[2] = 0;
  }

  *args->out_rec_count = result.len;
  *args->out_str_len = str_pos;
  return 1;
}

} // extern "C"
