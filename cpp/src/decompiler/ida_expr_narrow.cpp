#include "ida_expr_ctx.hpp"

namespace hex_expr {

namespace {

// Matches ARRAY_DECL_RE = /^((?:unsigned |signed )?[A-Za-z_][A-Za-z0-9_ ]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\[\d+\](?:\s*=\s*\{[^}]*\})?;$/
static bool parse_array_decl(Str code, Str* out_elem, Str* out_name) {
  if (code.n < 6u || code.p[code.n - 1u] != ';') return false;
  if (code.starts_with_c("return ") || code.starts_with_c("goto ") || code.starts_with_c("case ")) return false;
  int32_t lb = code.find_char('[');
  if (lb <= 1) return false;
  uint32_t p = static_cast<uint32_t>(lb) + 1u;
  uint32_t dstart = p;
  while (p < code.n && is_digit(code.p[p])) ++p;
  if (p == dstart || p >= code.n || code.p[p] != ']') return false;
  ++p;
  // Optional ` = { ... }` then `;`
  uint32_t q = p;
  while (q < code.n && is_ws(code.p[q])) ++q;
  if (q < code.n && code.p[q] == '=') {
    ++q;
    while (q < code.n && is_ws(code.p[q])) ++q;
    if (q >= code.n || code.p[q] != '{') return false;
    ++q;
    while (q < code.n && code.p[q] != '}') ++q;
    if (q >= code.n) return false;
    ++q;
  }
  if (q + 1u != code.n || code.p[q] != ';') return false;
  // Walk backward from lb to get array name
  uint32_t ne = static_cast<uint32_t>(lb);
  uint32_t ns = ne;
  while (ns > 0u && is_word(code.p[ns - 1u])) --ns;
  if (ns == ne || !is_ident_start(code.p[ns])) return false;
  if (ns == 0u || !is_ws(code.p[ns - 1u])) return false;
  Str elem = code.slice(0u, ns).trim();
  if (elem.empty() || !is_ident_start(elem.p[0])) return false;
  for (uint32_t k = 0u; k < elem.n; ++k) {
    if (!(is_word(elem.p[k]) || elem.p[k] == ' ')) return false;
  }
  // First word check: TYPE_TOKENS or /_t$|^_[A-Z]+WORD$/
  uint32_t fw = 0u;
  while (fw < elem.n && is_word(elem.p[fw])) ++fw;
  Str first = elem.slice(0u, fw);
  bool ok_type = is_type_token(first) || first.ends_with_c("_t");
  if (!ok_type && first.n >= 6u && first.p[0] == '_' && first.ends_with_c("WORD")) {
    ok_type = true;
    for (uint32_t k = 1u; k + 4u < first.n; ++k) {
      if (first.p[k] < 'A' || first.p[k] > 'Z') { ok_type = false; break; }
    }
  }
  if (!ok_type) return false;
  *out_elem = elem;
  *out_name = code.slice(ns, ne);
  return true;
}

// Matches DECL_RE = /^((?:(?:const|unsigned|signed|struct|long)\s+)*[A-Za-z_][A-Za-z0-9_]*)\s*(\**)\s*([A-Za-z_][A-Za-z0-9_]*)(\[\d+\])?(?:\s*=\s*(.+))?;$/
static bool parse_local_decl(VolatileArena& arena, Str code,
                             Str* out_type, Str* out_name, Str* out_init, bool* out_has_init) {
  if (code.n < 4u || code.p[code.n - 1u] != ';') return false;
  Str body = code.slice(0u, code.n - 1u);
  // Find first top-level `=` (not inside parens/brackets)
  int32_t eq = -1;
  int32_t pd = 0;
  for (uint32_t i = 0u; i < body.n; ++i) {
    char c = body.p[i];
    if (c == '(' || c == '[') ++pd;
    else if (c == ')' || c == ']') --pd;
    else if (c == '=' && pd == 0) { eq = static_cast<int32_t>(i); break; }
  }
  Str lhs = (eq >= 0) ? body.slice(0u, static_cast<uint32_t>(eq)).trim() : body.trim();
  Str init = (eq >= 0) ? body.slice(static_cast<uint32_t>(eq + 1), body.n).trim() : Str{nullptr, 0u};
  if (lhs.empty() || (eq >= 0 && init.empty())) return false;
  // Reject array decl `[N]`
  if (lhs.p[lhs.n - 1u] == ']') return false;
  // Extract variable name at end of lhs
  uint32_t ne = lhs.n;
  uint32_t ns = ne;
  while (ns > 0u && is_word(lhs.p[ns - 1u])) --ns;
  if (ns == ne || !is_ident_start(lhs.p[ns])) return false;
  Str name = lhs.slice(ns, ne);
  Str before = lhs.slice(0u, ns).trim();
  if (before.empty()) return false;
  // Collect trailing '*'
  uint32_t pe = before.n;
  while (pe > 0u && before.p[pe - 1u] == '*') --pe;
  Str stars = before.slice(pe, before.n);
  Str base = before.slice(0u, pe).trim();
  if (base.empty() || !is_ident_start(base.p[0])) return false;
  // Verify base consists of optional prefix qualifiers + identifier
  // (reject statements like `return x` or `goto x`)
  if (base.eq_c("return") || base.eq_c("goto") || base.eq_c("case") || base.eq_c("else")) return false;
  {
    uint32_t p = 0u;
    uint32_t tcnt = 0u;
    while (p < base.n) {
      while (p < base.n && is_ws(base.p[p])) ++p;
      if (p >= base.n) break;
      uint32_t ts = p;
      if (!is_ident_start(base.p[p])) return false;
      while (p < base.n && is_word(base.p[p])) ++p;
      Str tok = base.slice(ts, p);
      while (p < base.n && is_ws(base.p[p])) ++p;
      ++tcnt;
      if (p < base.n) {
        if (!(tok.eq_c("const") || tok.eq_c("volatile") || tok.eq_c("unsigned") || tok.eq_c("signed") ||
              tok.eq_c("struct") || tok.eq_c("long"))) {
          return false;
        }
      }
    }
    if (tcnt == 0u) return false;
  }
  // Must have whitespace or '*' between type and name
  if (stars.empty() && ns > 0u && !is_ws(lhs.p[ns - 1u])) return false;

  StrBuf tb;
  tb.push_str(arena, base);
  if (!stars.empty()) {
    tb.push_ch(arena, ' ');
    tb.push_str(arena, stars);
  }
  *out_type = tb.view();
  *out_name = name;
  *out_init = init;
  *out_has_init = (eq >= 0);
  return true;
}

static void record_use(TidyCtx& c, uint32_t vid, uint32_t item_idx,
                       const uint32_t* pstack, uint32_t plen, uint8_t part) {
  uint32_t poff = c.path_nodes.len;
  for (uint32_t k = 0u; k < plen; ++k) {
    if (!c.path_nodes.push(c.arena, pstack[k])) return;
  }
  UseEntry ue{item_idx, poff, plen, part};
  uint32_t uid = c.all_uses.len;
  if (!c.all_uses.push(c.arena, ue)) return;
  if (plen >= 2u) {
    const ExprNode& parent = c.pool.nodes[pstack[plen - 2u]];
    if (parent.kind == NK_UN && parent.text.eq_c("&")) c.addr_taken.set(vid);
  }
  if (!c.is_lhs(pstack, plen)) c.var_has_non_lhs[vid] = 1u;
  // Link into per-var list (note: reversed order doesn't affect any all-uses predicate)
  (void)uid;
}

static void walk_uses(TidyCtx& c, uint32_t nid, uint32_t item_idx, uint8_t part,
                      uint32_t* pstack, uint32_t depth, bool unevaluated = false) {
  if (nid == kNoNode || depth >= kMaxDepth) return;
  pstack[depth] = nid;
  uint32_t plen = depth + 1u;
  ExprNode& n = c.pool.nodes[nid];
  if (n.kind == NK_ID) {
    int32_t vid = c.find_var(n.text);
    // PR #10201 (test_sizeof_dependencies). sizeof(x + 1) observes the
    // type of x, without loading it or executing updates in the operand.
    if (unevaluated) {
      const int32_t aid = vid < 0 ? c.find_array(n.text) : -1;
      if (vid >= 0 || aid >= 0) {
        const uint32_t bit = vid >= 0 ? static_cast<uint32_t>(vid) : c.vars.len + static_cast<uint32_t>(aid);
        c.opaque.set(bit);
        c.opaque_ptr.set(bit);
      }
      return;
    }
    if (vid >= 0 ? c.vars[static_cast<uint32_t>(vid)].is_volatile
                 : c.find_global_type_str(n.text).has_word(str_c("volatile"))) {
      c.items[item_idx].touches_volatile = true;
      n.flags |= ExprNode::kVolatileId;
    }
    if (vid >= 0) {
      record_use(c, static_cast<uint32_t>(vid), item_idx, pstack, plen, part);
    }
    return;
  }
  auto visit = [&](uint32_t child) {
    walk_uses(c, child, item_idx, part, pstack, plen, unevaluated || n.kind == NK_SIZEOF);
  };
  switch (n.kind) {
    case NK_SIZEOF:
    case NK_CAST:
    case NK_UN:
    case NK_POST:
    case NK_MEM:
      visit(n.a);
      break;
    case NK_BIN:
    case NK_ASG:
    case NK_IDX:
      visit(n.a);
      visit(n.b);
      break;
    case NK_TERN:
      visit(n.a);
      visit(n.b);
      visit(n.c);
      break;
    case NK_CALL:
      visit(n.a);
      for (uint32_t k = 0u; k < n.c; ++k) {
        visit(c.pool.call_args[n.b + k]);
      }
      break;
    default:
      break;
  }
}

static bool only_low32_read_in_block_ext(Str code, Str name) {
  if (name.empty() || code.n < name.n) return false;
  bool hit = false;
  static constexpr const char* kCasts[] = { "(unsigned int)", "(uint32_t)", "(int32_t)", "(int)" };
  static constexpr uint32_t kCastLens[] = { 14u, 10u, 9u, 5u };
  for (uint32_t i = 0u; i + name.n <= code.n; ++i) {
    if (code.p[i] == name.p[0] && bytes_eq(code.p + i, name.p, name.n)) {
      bool lb = (i == 0u || !is_word(code.p[i - 1u]));
      bool rb = (i + name.n == code.n || !is_word(code.p[i + name.n]));
      if (!lb || !rb) continue;
      hit = true;
      uint32_t b = i;
      while (b > 0u && is_ws(code.p[b - 1u])) --b;
      bool matched_cast = false;
      for (uint32_t ci = 0u; ci < 4u; ++ci) {
        if (b >= kCastLens[ci] && bytes_eq(code.p + (b - kCastLens[ci]), kCasts[ci], kCastLens[ci])) {
          matched_cast = true;
          break;
        }
      }
      if (!matched_cast) return false;
      uint32_t a = i + name.n;
      while (a < code.n && is_ws(code.p[a])) ++a;
      if (a < code.n) {
        char c = code.p[a];
        if (c == '(' || c == '=') return false;
        if (a + 1u < code.n) {
          char c2 = code.p[a + 1u];
          if ((c == '+' && c2 == '+') || (c == '-' && c2 == '-')) return false;
          if ((c == '+' || c == '-' || c == '*' || c == '/' || c == '%' ||
               c == '&' || c == '|' || c == '^') && c2 == '=') return false;
        }
        if (a + 2u < code.n) {
          if (((c == '<' && code.p[a + 1u] == '<') || (c == '>' && code.p[a + 1u] == '>')) &&
              code.p[a + 2u] == '=') return false;
        }
      }
    }
  }
  return hit;
}

struct ArrUse {
  uint32_t aid;
  uint32_t item_idx;
  uint32_t path_off;
  uint32_t path_len;
};

static void walk_array_uses(TidyCtx& c, uint32_t nid, uint32_t item_idx,
                            const uint8_t* u32_arr_mask,
                            AVec<ArrUse>& out_uses, AVec<uint32_t>& out_paths,
                            uint32_t* pstack, uint32_t depth) {
  if (nid == kNoNode || depth >= kMaxDepth) return;
  pstack[depth] = nid;
  uint32_t plen = depth + 1u;
  const ExprNode& n = c.pool.nodes[nid];
  if (n.kind == NK_ID) {
    int32_t aid = c.find_array(n.text);
    if (aid >= 0 && u32_arr_mask[aid]) {
      uint32_t poff = out_paths.len;
      bool pushed_all = true;
      for (uint32_t k = 0u; k < plen; ++k) {
        if (!out_paths.push(c.arena, pstack[k])) { pushed_all = false; break; }
      }
      if (pushed_all && out_paths.len == poff + plen) {
        out_uses.push(c.arena, {static_cast<uint32_t>(aid), item_idx, poff, plen});
      }
    }
    return;
  }
  switch (n.kind) {
    case NK_CAST: case NK_UN: case NK_POST: case NK_MEM:
      walk_array_uses(c, n.a, item_idx, u32_arr_mask, out_uses, out_paths, pstack, plen);
      break;
    case NK_BIN: case NK_ASG: case NK_IDX:
      walk_array_uses(c, n.a, item_idx, u32_arr_mask, out_uses, out_paths, pstack, plen);
      walk_array_uses(c, n.b, item_idx, u32_arr_mask, out_uses, out_paths, pstack, plen);
      break;
    case NK_TERN:
      walk_array_uses(c, n.a, item_idx, u32_arr_mask, out_uses, out_paths, pstack, plen);
      walk_array_uses(c, n.b, item_idx, u32_arr_mask, out_uses, out_paths, pstack, plen);
      walk_array_uses(c, n.c, item_idx, u32_arr_mask, out_uses, out_paths, pstack, plen);
      break;
    case NK_CALL:
      walk_array_uses(c, n.a, item_idx, u32_arr_mask, out_uses, out_paths, pstack, plen);
      for (uint32_t k = 0u; k < n.c; ++k) {
        walk_array_uses(c, c.pool.call_args[n.b + k], item_idx, u32_arr_mask, out_uses, out_paths, pstack, plen);
      }
      break;
    default: break;
  }
}

} // namespace

bool TidyCtx::init_and_parse() {
  rec_count = args->rec_count;
  sig_code = args->sig_len ? text_buf.slice(args->sig_off, args->sig_off + args->sig_len) : Str{nullptr, 0u};
  Str ret_s = args->ret_len ? text_buf.slice(args->ret_off, args->ret_off + args->ret_len) : str_c("void");
  ret_type = parse_type_arena(arena, ret_s);

  rec_code = arena.alloc_n<Str>(rec_count ? rec_count : 1u);
  rec_cmt = arena.alloc_n<Str>(rec_count ? rec_count : 1u);
  rec_indent = arena.alloc_n<uint8_t>(rec_count ? rec_count : 1u);
  rec_flags = arena.alloc_n<uint8_t>(rec_count ? rec_count : 1u);
  rec_dirty = arena.alloc_zero<uint8_t>(rec_count ? rec_count : 1u);
  is_array_decl_rec = arena.alloc_zero<uint8_t>(rec_count ? rec_count : 1u);
  decl_vid_of_rec = arena.alloc_n<int32_t>(rec_count ? rec_count : 1u);
  item_idx_of_rec = arena.alloc_n<int32_t>(rec_count ? rec_count : 1u);
  if (arena.oom) return false;

  for (uint32_t i = 0u; i < rec_count; ++i) {
    const HexExprTidyRec& r = args->recs[i];
    if (r.code_off > text_buf.n || r.code_len > text_buf.n - r.code_off) return false;
    if (r.cmt_len > 0u && (r.cmt_off > text_buf.n || r.cmt_len > text_buf.n - r.cmt_off)) return false;
    rec_code[i] = text_buf.slice(r.code_off, r.code_off + r.code_len);
    rec_cmt[i] = r.cmt_len ? text_buf.slice(r.cmt_off, r.cmt_off + r.cmt_len) : Str{nullptr, 0u};
    rec_indent[i] = r.indent;
    rec_flags[i] = r.flags;
    decl_vid_of_rec[i] = -1;
    item_idx_of_rec[i] = -1;
  }

  // MEM-R7-001: direct tidy callers may bypass the pipeline's slice checks.
  for (uint32_t i = 0; i < args->global_count; ++i) {
    const auto& kv = args->globals[i];
    if (kv.key_off > text_buf.n || kv.key_len > text_buf.n - kv.key_off ||
        kv.val_off > text_buf.n || kv.val_len > text_buf.n - kv.val_off) return false;
  }

  // 1. Register params
  for (uint32_t i = 0u; i < args->param_count; ++i) {
    const HexExprTidyKv& kv = args->params[i];
    if (kv.key_off > text_buf.n || kv.key_len > text_buf.n - kv.key_off) return false;
    if (kv.val_off > text_buf.n || kv.val_len > text_buf.n - kv.val_off) return false;
    Str pname = text_buf.slice(kv.key_off, kv.key_off + kv.key_len);
    Str ptype = text_buf.slice(kv.val_off, kv.val_off + kv.val_len);
    Type pt = parse_type_arena(arena, ptype);
    VarInfo vi;
    vi.name = pname;
    vi.type = pt;
    vi.live_type = pt;
    vi.param = true;
    vi.is_volatile = ptype.has_word(str_c("volatile"));
    uint32_t vid = vars.len;
    if (!vars.push(arena, vi) || !param_vids.push(arena, vid)) return false;
  }

  // 2. Scan array declarations across recs
  for (uint32_t i = 0u; i < rec_count; ++i) {
    Str elem, aname;
    if (parse_array_decl(rec_code[i], &elem, &aname)) {
      ArrayInfo ai;
      ai.name = aname;
      ai.elem_type = elem;
      ai.ptr_type = make_ptr(elem);
      ai.rec_idx = static_cast<int32_t>(i);
      int32_t existing_a = find_array(aname);
      if (existing_a >= 0) {
        arrays[static_cast<uint32_t>(existing_a)] = ai;
      } else {
        if (!arrays.push(arena, ai)) return false;
      }
      is_array_decl_rec[i] = 1u;
    }
  }

  // 3. Scan local declarations (HEX_EXPR_REC_IS_DECL)
  for (uint32_t i = 0u; i < rec_count; ++i) {
    if ((rec_flags[i] & HEX_EXPR_REC_IS_DECL) == 0u) continue;
    Str dtype, dname, dinit;
    bool has_init = false;
    if (!parse_local_decl(arena, rec_code[i], &dtype, &dname, &dinit, &has_init)) continue;
    Type dt = parse_type_arena(arena, dtype);
    int32_t existing = find_var(dname);
    VarInfo vi;
    vi.name = dname;
    vi.type = dt;
    vi.live_type = dt;
    vi.param = false;
    vi.is_volatile = dtype.has_word(str_c("volatile"));
    vi.rec_idx = static_cast<int32_t>(i);
    vi.init_str = dinit;
    vi.has_init = has_init;
    uint32_t vid = 0u;
    if (existing >= 0) {
      vid = static_cast<uint32_t>(existing);
      vars[vid] = vi;
    } else {
      vid = vars.len;
      if (!vars.push(arena, vi)) return false;
    }
    decl_vid_of_rec[i] = static_cast<int32_t>(vid);
  }

  // 4. Extract selfName from sig_code: first `\b([A-Za-z_][A-Za-z0-9_]*)\s*\(` not in vars
  if (!sig_code.empty()) {
    for (uint32_t i = 0u; i < sig_code.n; ++i) {
      if (is_ident_start(sig_code.p[i]) && (i == 0u || !is_word(sig_code.p[i - 1u]))) {
        uint32_t j = i + 1u;
        while (j < sig_code.n && is_word(sig_code.p[j])) ++j;
        uint32_t k = j;
        while (k < sig_code.n && is_ws(sig_code.p[k])) ++k;
        if (k < sig_code.n && sig_code.p[k] == '(') {
          Str cand = sig_code.slice(i, j);
          if (find_var(cand) < 0) self_name = cand;
          break;
        }
        i = j;
      }
    }
  }

  uint32_t vcap = vars.len + arrays.len + 1u;
  if (!opaque.init(arena, vcap) || !opaque_ptr.init(arena, vcap) ||
      !addr_taken.init(arena, vcap) || !global_u32.init(arena, vcap) ||
      !global_i32.init(arena, vcap) || !cur_u32.init(arena, vcap) ||
      !cur_i32.init(arena, vcap) || !zero_vars.init(arena, vcap)) {
    return false;
  }

  // C6-CAND-001 (part3-c5.test.mjs): record volatile int y so (void)y
  // survives, but never narrow a volatile load or store to a different width.
  for (uint32_t i = 0u; i < vars.len; ++i) {
    if (vars[i].is_volatile) {
      opaque.set(i);
      opaque_ptr.set(i);
    }
  }

  // 5. Parse all statements & collect opaque / opaquePtr
  for (uint32_t i = 0u; i < rec_count; ++i) {
    if ((rec_flags[i] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
    if (is_array_decl_rec[i]) continue;
    int32_t dvid = decl_vid_of_rec[i];
    if (dvid >= 0) {
      VarInfo& v = vars[static_cast<uint32_t>(dvid)];
      if (v.has_init) {
        uint32_t e = parse_expr(pool, v.init_str, &TidyCtx::is_var_cb, this);
        if (e != kNoNode) {
          StmtItem si;
          si.rec_idx = i;
          si.decl_vid = dvid;
          si.st.kind = SK_DECL;
          si.st.decl_name = v.name;
          si.st.e = e;
          uint32_t iidx = items.len;
          if (!items.push(arena, si)) return false;
          item_idx_of_rec[i] = static_cast<int32_t>(iidx);
          v.decl_item_idx = static_cast<int32_t>(iidx);
        } else {
          opaque.set(static_cast<uint32_t>(dvid));
          opaque_ptr.set(static_cast<uint32_t>(dvid));
        }
      }
      continue;
    }
    Stmt st;
    if (!parse_statement(pool, rec_code[i], &TidyCtx::is_var_cb, this, &st)) {
      Str code = rec_code[i];
      bool is_inline_blk = code.trim_start().starts_with_c("{");
      for (uint32_t p = 0u; p < code.n; ) {
        if (is_ident_start(code.p[p])) {
          uint32_t q = p + 1u;
          while (q < code.n && is_word(code.p[q])) ++q;
          Str id = code.slice(p, q);
          int32_t vid = find_var(id);
          if (vid >= 0) {
            opaque_ptr.set(static_cast<uint32_t>(vid));
            if (!(is_inline_blk && only_low32_read_in_block_ext(code, id))) {
              opaque.set(static_cast<uint32_t>(vid));
            }
          } else {
            int32_t aid = find_array(id);
            if (aid >= 0) {
              uint32_t bit = vars.len + static_cast<uint32_t>(aid);
              opaque.set(bit);
              opaque_ptr.set(bit);
            }
          }
          p = q;
        } else {
          ++p;
        }
      }
      continue;
    }
    if (st.kind == SK_NONE) continue;
    StmtItem si;
    si.rec_idx = i;
    si.st = st;
    uint32_t iidx = items.len;
    if (!items.push(arena, si)) return false;
    item_idx_of_rec[i] = static_cast<int32_t>(iidx);
  }

  // 6. Build all_uses + per-var linked lists + addr_taken + var_has_non_lhs
  var_has_non_lhs = arena.alloc_zero<uint8_t>(vars.len ? vars.len : 1u);
  use_head = arena.alloc_n<uint32_t>(vars.len ? vars.len : 1u);
  if (arena.oom) return false;
  for (uint32_t i = 0u; i < vars.len; ++i) use_head[i] = kNoNode;

  uint32_t pstack[kMaxDepth];
  for (uint32_t i = 0u; i < items.len; ++i) {
    const Stmt& st = items[i].st;
    if (st.kind == SK_FOR) {
      if (st.e != kNoNode) walk_uses(*this, st.e, i, 1u, pstack, 0u);
      if (st.b != kNoNode) walk_uses(*this, st.b, i, 2u, pstack, 0u);
      if (st.c != kNoNode) walk_uses(*this, st.c, i, 3u, pstack, 0u);
    } else if (st.e != kNoNode) {
      walk_uses(*this, st.e, i, 0u, pstack, 0u);
    }
  }
  use_next = arena.alloc_n<uint32_t>(all_uses.len ? all_uses.len : 1u);
  if (arena.oom) return false;
  // Link in reverse so head->next walks in original program order
  for (int32_t ui = static_cast<int32_t>(all_uses.len) - 1; ui >= 0; --ui) {
    const UseEntry& u = all_uses[static_cast<uint32_t>(ui)];
    const ExprNode& leaf = pool.nodes[path_nodes[u.path_off + u.path_len - 1u]];
    int32_t vid = find_var(leaf.text);
    if (vid >= 0) {
      use_next[ui] = use_head[vid];
      use_head[vid] = static_cast<uint32_t>(ui);
    } else {
      use_next[ui] = kNoNode;
    }
  }
  return !arena.oom;
}

static bool node_contains_id(const AstPool& pool, uint32_t nid, Str name, uint32_t depth = 0u) {
  if (nid == kNoNode || depth > kMaxDepth) return false;
  const ExprNode& n = pool.nodes[nid];
  if (n.kind == NK_ID) return n.text.eq(name);
  switch (n.kind) {
    case NK_UN:
    case NK_POST:
    case NK_CAST:
    case NK_MEM:
      return node_contains_id(pool, n.a, name, depth + 1u);
    case NK_BIN:
    case NK_ASG:
    case NK_IDX:
      return node_contains_id(pool, n.a, name, depth + 1u) ||
             node_contains_id(pool, n.b, name, depth + 1u);
    case NK_TERN:
      return node_contains_id(pool, n.a, name, depth + 1u) ||
             node_contains_id(pool, n.b, name, depth + 1u) ||
             node_contains_id(pool, n.c, name, depth + 1u);
    case NK_CALL:
      if (node_contains_id(pool, n.a, name, depth + 1u)) return true;
      for (uint32_t k = 0u; k < n.c; ++k) {
        if (node_contains_id(pool, pool.call_args[n.b + k], name, depth + 1u)) return true;
      }
      return false;
    default:
      return false;
  }
}

static void rename_id_in_node(AstPool& pool, uint32_t nid, Str old_name, Str new_name, uint32_t depth = 0u) {
  if (nid == kNoNode || depth > kMaxDepth) return;
  ExprNode& n = pool.nodes[nid];
  if (n.kind == NK_ID) {
    if (n.text.eq(old_name)) n.text = new_name;
    return;
  }
  switch (n.kind) {
    case NK_UN:
    case NK_POST:
    case NK_CAST:
    case NK_MEM:
      rename_id_in_node(pool, n.a, old_name, new_name, depth + 1u);
      break;
    case NK_BIN:
    case NK_ASG:
    case NK_IDX:
      rename_id_in_node(pool, n.a, old_name, new_name, depth + 1u);
      rename_id_in_node(pool, n.b, old_name, new_name, depth + 1u);
      break;
    case NK_TERN:
      rename_id_in_node(pool, n.a, old_name, new_name, depth + 1u);
      rename_id_in_node(pool, n.b, old_name, new_name, depth + 1u);
      rename_id_in_node(pool, n.c, old_name, new_name, depth + 1u);
      break;
    case NK_CALL:
      rename_id_in_node(pool, n.a, old_name, new_name, depth + 1u);
      for (uint32_t k = 0u; k < n.c; ++k) {
        rename_id_in_node(pool, pool.call_args[n.b + k], old_name, new_name, depth + 1u);
      }
      break;
    default:
      break;
  }
}

static bool code_has_ident_word(Str code, Str name) {
  if (name.empty() || code.n < name.n) return false;
  for (uint32_t i = 0u; i + name.n <= code.n; ++i) {
    if (code.p[i] == name.p[0] && bytes_eq(code.p + i, name.p, name.n)) {
      bool lb = (i == 0u || !is_word(code.p[i - 1u]));
      bool rb = (i + name.n == code.n || !is_word(code.p[i + name.n]));
      if (lb && rb) return true;
    }
  }
  return false;
}

static bool is_unstructured_rec(Str rc) {
  if (rc.empty()) return false;
  if (rc.starts_with_c("goto") && (rc.n == 4u || !is_word(rc.p[4]))) return true;
  if (rc.p[rc.n - 1u] == ':' && is_ident_start(rc.p[0])) {
    bool all_id = true;
    for (uint32_t k = 1u; k + 1u < rc.n; ++k) {
      if (!is_word(rc.p[k])) { all_id = false; break; }
    }
    if (all_id && !rc.eq_c("default:")) return true;
  }
  return false;
}

static bool has_segment_ctrl_jump(Str rc) {
  if (rc.empty()) return false;
  if (rc.p[rc.n - 1u] == ':') return true;
  if (code_has_ident_word(rc, Str{"case", 4u}) ||
      code_has_ident_word(rc, Str{"default", 7u}) ||
      code_has_ident_word(rc, Str{"switch", 6u}) ||
      code_has_ident_word(rc, Str{"break", 5u}) ||
      code_has_ident_word(rc, Str{"continue", 8u}) ||
      code_has_ident_word(rc, Str{"goto", 4u})) {
    return true;
  }
  return false;
}

static bool is_braceless_ctrl_header(Str rc) {
  if (rc.empty()) return false;
  char last = rc.p[rc.n - 1u];
  if (last == '{' || last == ';') return false;
  if (rc.starts_with_c("if") && (rc.n == 2u || !is_word(rc.p[2]))) return true;
  if (rc.starts_with_c("else") && (rc.n == 4u || !is_word(rc.p[4]))) return true;
  if (rc.starts_with_c("while") && (rc.n == 5u || !is_word(rc.p[5]))) return true;
  if (rc.starts_with_c("for") && (rc.n == 3u || !is_word(rc.p[3]))) return true;
  if (rc.starts_with_c("do") && (rc.n == 2u || !is_word(rc.p[2]))) return true;
  if (rc.p[0] == '}' && rc.n > 1u) {
    Str after = rc.slice(1u, rc.n).trim();
    if (after.starts_with_c("else") && (after.n == 4u || !is_word(after.p[4]))) return true;
  }
  return false;
}

static Str make_split_var_name(VolatileArena& arena, Str base, uint32_t idx) {
  StrBuf sb;
  sb.push_str(arena, base);
  sb.push_c(arena, "_w");
  char num[16];
  uint32_t nl = 0u;
  uint32_t v = idx;
  do { num[nl++] = static_cast<char>('0' + (v % 10u)); v /= 10u; } while (v > 0u);
  for (uint32_t k = nl; k > 0u; --k) sb.push_ch(arena, num[k - 1u]);
  return sb.view();
}

void TidyCtx::run_narrowing_passes() {
  // ── Pass 0: width-based live-range splitting for reused uint64 locals ──
  // Split independent top-level (brace-depth 0, unstructured-free) reassignments
  // of non-address-taken uint64 locals whose subsequent uses in the live range
  // are strictly 32-bit-only into fresh `uint32_t`/`int32_t` locals (`v_w1`, ...).
  {
    bool has_unstruct = false;
    uint8_t top_indent = 255u;
    for (uint32_t ri = 0u; ri < rec_count; ++ri) {
      if ((rec_flags[ri] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
      if (rec_indent[ri] < top_indent) top_indent = rec_indent[ri];
      if (is_unstructured_rec(rec_code[ri].trim())) { has_unstruct = true; break; }
    }
    if (!has_unstruct && rec_count > 0u && top_indent < 255u) {
      int32_t* rec_depth = arena.alloc_n<int32_t>(rec_count);
      uint8_t* prev_braceless = arena.alloc_zero<uint8_t>(rec_count);
      if (rec_depth && prev_braceless) {
        int32_t depth = 0;
        bool depth_ok = true;
        bool prev_bc = false;
        for (uint32_t ri = 0u; ri < rec_count; ++ri) {
          rec_depth[ri] = depth;
          if ((rec_flags[ri] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
          Str rc = rec_code[ri].trim();
          if (rc.n > 0u && rc.p[0] == '}') {
            --depth;
            if (depth < 0) { depth_ok = false; break; }
          }
          rec_depth[ri] = depth;
          prev_braceless[ri] = prev_bc ? 1u : 0u;
          prev_bc = is_braceless_ctrl_header(rc);
          if (rc.n > 0u && rc.p[rc.n - 1u] == '{') ++depth;
        }
        if (depth_ok && depth == 0) {
          auto is_redef_of = [&](uint32_t ri, Str vname, uint32_t* out_rhs, bool* out_is_for) -> bool {
            if (ri >= rec_count || rec_depth[ri] != 0 || rec_indent[ri] != top_indent || prev_braceless[ri]) return false;
            int32_t iidx = item_idx_of_rec[ri];
            if (iidx < 0) return false;
            const Stmt& st = items[static_cast<uint32_t>(iidx)].st;
            uint32_t asg_id = kNoNode;
            bool is_for = false;
            if (st.kind == SK_EXPR && st.e != kNoNode) {
              asg_id = st.e;
            } else if (st.kind == SK_FOR && st.e != kNoNode) {
              bool braced_for = rec_code[ri].trim().ends_with_c("{");
              if (!braced_for) {
                for (uint32_t nk = ri + 1u; nk < rec_count; ++nk) {
                  if ((rec_flags[nk] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
                  if (rec_code[nk].trim().eq_c("{")) braced_for = true;
                  break;
                }
              }
              if (!braced_for) return false;
              asg_id = st.e;
              is_for = true;
            } else {
              return false;
            }
            const ExprNode& en = pool.nodes[asg_id];
            if (!(en.kind == NK_ASG && en.text.eq_c("=") && pool.nodes[en.a].kind == NK_ID &&
                  pool.nodes[en.a].text.eq(vname))) return false;
            if (node_contains_id(pool, en.b, vname)) return false;
            if (out_rhs) *out_rhs = en.b;
            if (out_is_for) *out_is_for = is_for;
            return true;
          };

          auto name_in_use = [&](Str cand) -> bool {
            if (find_var(cand) >= 0 || find_array(cand) >= 0) return true;
            if (args && args->globals) {
              for (uint32_t gi = 0u; gi < args->global_count; ++gi) {
                Str gn{text_buf.p + args->globals[gi].key_off, args->globals[gi].key_len};
                if (gn.eq(cand)) return true;
              }
            }
            for (uint32_t ri = 0u; ri < rec_count; ++ri) {
              if ((rec_flags[ri] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
              if (code_has_ident_word(rec_code[ri], cand)) return true;
            }
            return false;
          };

          const uint32_t orig_vlen = vars.len;
          bool any_split = false;
          for (uint32_t vid = 0u; vid < orig_vlen; ++vid) {
            const VarInfo v = vars[vid];
            if (v.param || opaque.has(vid) || addr_taken.has(vid)) continue;
            if (!(is_int(v.type) && v.type.w == 64u && !v.type.s)) continue;
            if (is_sp_or_dunder(v.name) || use_head[vid] == kNoNode) continue;
            if (v.rec_idx >= 0 && static_cast<uint32_t>(v.rec_idx) < rec_count) {
              Str dcode = rec_code[static_cast<uint32_t>(v.rec_idx)];
              if (code_has_ident_word(dcode, Str{"static", 6u}) ||
                  code_has_ident_word(dcode, Str{"volatile", 8u})) continue;
            }

            uint32_t split_seq = 1u;
            uint32_t ri = 0u;
            while (ri < rec_count) {
              uint32_t rhs_node = kNoNode;
              bool is_for_redef = false;
              if (!is_redef_of(ri, v.name, &rhs_node, &is_for_redef)) { ++ri; continue; }
              if (v.rec_idx < 0 || static_cast<uint32_t>(v.rec_idx) >= rec_count) { ++ri; continue; }
              const int32_t depth0 = rec_depth[ri];

              // Require `v` to be genuinely reused (has at least one use before `ri`,
              // or non-zero initializer on decl)
              bool has_prior_use = (v.has_init && !is_zero_lit(v.init_str));
              if (!has_prior_use) {
                for (uint32_t ui = use_head[vid]; ui != kNoNode; ui = use_next[ui]) {
                  if (items[all_uses[ui].item_idx].rec_idx < ri) { has_prior_use = true; break; }
                }
              }
              if (!has_prior_use) { ++ri; continue; }

              // For SK_FOR at depth0, first locate the loop's closing `}` at depth0.
              uint32_t scan_start = ri + 1u;
              if (is_for_redef) {
                uint32_t body_start = ri + 1u;
                if (!rec_code[ri].trim().ends_with_c("{")) {
                  while (body_start < rec_count &&
                         (rec_flags[body_start] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) {
                    ++body_start;
                  }
                  if (body_start < rec_count && rec_code[body_start].trim().eq_c("{")) ++body_start;
                }
                bool found_for_close = false;
                for (uint32_t k = body_start; k < rec_count; ++k) {
                  if ((rec_flags[k] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
                  if (rec_depth[k] == depth0 && rec_code[k].trim().starts_with_c("}")) {
                    scan_start = k + 1u;
                    found_for_close = true;
                    break;
                  }
                  if (rec_depth[k] < depth0) break;
                }
                if (!found_for_close) { ++ri; continue; }
              }

              // Find end of this live range at (depth0 == 0, indent0 == top_indent):
              // next unconditional redef of `v` or `return`, or end of function.
              const uint8_t indent0 = rec_indent[ri];
              uint32_t end_ri = rec_count - 1u;
              bool found_end = (depth0 == 0);
              for (uint32_t k = scan_start; k < rec_count; ++k) {
                if ((rec_flags[k] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
                if (rec_depth[k] < depth0) {
                  found_end = false;
                  break;
                }
                if (rec_depth[k] == depth0 && rec_indent[k] == indent0 && !prev_braceless[k]) {
                  if (is_redef_of(k, v.name, nullptr, nullptr)) {
                    end_ri = k - 1u;
                    found_end = true;
                    break;
                  }
                  if (item_idx_of_rec[k] >= 0 && items[static_cast<uint32_t>(item_idx_of_rec[k])].st.kind == SK_RETURN) {
                    end_ri = k;
                    found_end = true;
                    break;
                  }
                }
              }
              if (!found_end || end_ri < ri) { ++ri; continue; }

              // Reject if any control-flow jump/label or unparsed record mentioning `v.name` exists in [ri, end_ri]
              bool range_ok = true;
              for (uint32_t k = ri; k <= end_ri; ++k) {
                if ((rec_flags[k] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
                if (k < end_ri && rec_depth[k] < depth0) { range_ok = false; break; }
                if (has_segment_ctrl_jump(rec_code[k].trim())) {
                  range_ok = false;
                  break;
                }
                if (k > ri && item_idx_of_rec[k] < 0 && code_has_ident_word(rec_code[k], v.name)) {
                  range_ok = false;
                  break;
                }
              }
              if (!range_ok) { ri = end_ri + 1u; continue; }

              // Verify all uses of `v` in (ri, end_ri] are strictly 32-bit-only
              uint32_t reads_in_range = 0u;
              uint32_t cast32_reads = 0u;
              uint32_t signed_reads = 0u;
              uint32_t unsigned_reads = 0u;
              bool has_ub_op = false;
              for (uint32_t ui = use_head[vid]; ui != kNoNode && range_ok; ui = use_next[ui]) {
                const UseEntry& u = all_uses[ui];
                uint32_t uri = items[u.item_idx].rec_idx;
                if (uri < ri || uri > end_ri) continue;
                if (uri == ri && (!is_for_redef || u.part == 1u)) continue;
                const uint32_t* p = path_nodes.data + u.path_off;
                if (is_lhs(p, u.path_len)) {
                  if (u.path_len != 2u) { range_ok = false; break; }
                  const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
                  if (parent.kind == NK_ASG && parent.text.eq_c("=")) continue;
                  if (parent.kind == NK_ASG &&
                      can_narrow_assignment(parent)) {
                    has_ub_op = true;
                    continue;
                  }
                  if ((parent.kind == NK_UN || parent.kind == NK_POST) &&
                      (parent.text.eq_c("++") || parent.text.eq_c("--"))) {
                    has_ub_op = true;
                    continue;
                  }
                  range_ok = false;
                  break;
                }
                ++reads_in_range;
                if (u.path_len < 2u) {
                  const Stmt& ust = items[u.item_idx].st;
                  if ((ust.kind == SK_RETURN || ust.kind == SK_CASE_RETURN) &&
                      is_int(ret_type) && ret_type.w <= 32u) continue;
                  if (ust.kind == SK_DECL && items[u.item_idx].decl_vid >= 0) {
                    Type dt = vars[static_cast<uint32_t>(items[u.item_idx].decl_vid)].live_type;
                    if (is_int(dt) && dt.w <= 32u) continue;
                  }
                  range_ok = false;
                  break;
                }
                const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
                uint32_t cid = p[u.path_len - 1u];
                if (parent.kind == NK_CAST) {
                  Type ct = parse_type_arena(arena, parent.text);
                  if (is_int(ct) && ct.w <= 32u) {
                    ++cast32_reads;
                    if (ct.w == 32u && ct.s) ++signed_reads;
                    if (ct.w == 32u && !ct.s) ++unsigned_reads;
                    continue;
                  }
                  range_ok = false;
                  break;
                }
                if (parent.kind == NK_ASG && parent.b == cid && parent.text.eq_c("=")) {
                  Type lt = type_of(parent.a, nullptr);
                  if (is_int(lt) && lt.w <= 32u) continue;
                }
                if (parent.kind == NK_BIN && is_modular_bin_op(parent.text)) {
                  bool under_cast32 = false;
                  for (uint32_t pi2 = u.path_len - 2u; pi2 > 0u; --pi2) {
                    const ExprNode& anc = pool.nodes[p[pi2 - 1u]];
                    if (anc.kind == NK_CAST) {
                      Type ct = parse_type_arena(arena, anc.text);
                      if (is_int(ct) && ct.w <= 32u) {
                        under_cast32 = true;
                        ++cast32_reads;
                        if (ct.w == 32u && ct.s) ++signed_reads;
                        if (ct.w == 32u && !ct.s) ++unsigned_reads;
                        has_ub_op = true;
                      }
                      break;
                    }
                    if (!(anc.kind == NK_BIN && is_modular_bin_op(anc.text))) break;
                  }
                  if (under_cast32) continue;
                }
                range_ok = false;
                break;
              }

              if (!range_ok || reads_in_range == 0u || cast32_reads == 0u) {
                ri = end_ri + 1u;
                continue;
              }
              // Pre-verify every affected item in (ri, end_ri] can be reprinted cleanly
              bool can_reprint = true;
              for (uint32_t k = (is_for_redef ? ri : ri + 1u); k <= end_ri && can_reprint; ++k) {
                int32_t ki = item_idx_of_rec[k];
                if (ki < 0) continue;
                const StmtItem& kit = items[static_cast<uint32_t>(ki)];
                const Stmt& kst = kit.st;
                bool touched = (kst.kind == SK_FOR)
                    ? (node_contains_id(pool, kst.e, v.name) || node_contains_id(pool, kst.b, v.name) || node_contains_id(pool, kst.c, v.name))
                    : node_contains_id(pool, kst.e, v.name);
                if (!touched) continue;
                if (kst.kind == SK_DECL) {
                  if (kit.decl_vid < 0 || rec_code[k].find_char('=') < 0) can_reprint = false;
                } else {
                  StrBuf chk_sb;
                  if (!print_statement(pool, kst, chk_sb) || chk_sb.view().empty()) can_reprint = false;
                }
              }
              if (!can_reprint) { ri = end_ri + 1u; continue; }

              // Choose fresh non-colliding name `v_w1`, `v_w2`, ...
              Str new_name{nullptr, 0u};
              while (split_seq <= 16u) {
                Str cand = make_split_var_name(arena, v.name, split_seq++);
                if (!name_in_use(cand)) { new_name = cand; break; }
              }
              if (new_name.empty()) { ri = end_ri + 1u; continue; }

              const bool use_signed = (signed_reads > 0u && unsigned_reads == 0u && !has_ub_op);
              const Type split_t = use_signed ? kI32 : kU32;
              const char* t_cstr = use_signed ? (reexecutable ? "int32_t" : "int")
                                              : (reexecutable ? "uint32_t" : "unsigned int");
              Str rhs_str = print_expr_str(pool, rhs_node);
              if (rhs_str.empty()) { ri = end_ri + 1u; continue; }

              // Hoist `<type> <new_name>;` right after `v`'s decl at `v.rec_idx`,
              // and rewrite `recs[ri]` in place as `v_wN = rhs;` or `for ( v_wN = rhs; ... )`.
              uint32_t v_ridx = static_cast<uint32_t>(v.rec_idx);
              StrBuf hsb;
              hsb.push_str(arena, rec_code[v_ridx]);
              hsb.push_ch(arena, '\n');
              for (uint32_t sp_i = 0u; sp_i < static_cast<uint32_t>(rec_indent[v_ridx]) * 4u; ++sp_i) {
                hsb.push_ch(arena, ' ');
              }
              hsb.push_c(arena, t_cstr);
              hsb.push_ch(arena, ' ');
              hsb.push_str(arena, new_name);
              hsb.push_ch(arena, ';');
              if (arena.oom) return;
              rec_code[v_ridx] = hsb.view();
              rec_dirty[v_ridx] |= HEX_EXPR_EF_CODE;

              VarInfo nv;
              nv.name = new_name;
              nv.type = split_t;
              nv.live_type = split_t;
              nv.param = false;
              nv.rec_idx = -1;
              nv.init_str = Str{nullptr, 0u};
              nv.has_init = false;
              nv.narrowed_mode = NM_NONE;
              nv.decl_item_idx = -1;
              if (!vars.push(arena, nv)) return;

              StmtItem& start_it = items[static_cast<uint32_t>(item_idx_of_rec[ri])];
              if (is_for_redef) {
                if (start_it.st.e != kNoNode) rename_id_in_node(pool, start_it.st.e, v.name, new_name);
                if (start_it.st.b != kNoNode) rename_id_in_node(pool, start_it.st.b, v.name, new_name);
                if (start_it.st.c != kNoNode) rename_id_in_node(pool, start_it.st.c, v.name, new_name);
                StrBuf fsb;
                if (print_statement(pool, start_it.st, fsb)) {
                  rec_code[ri] = fsb.view();
                  rec_dirty[ri] |= HEX_EXPR_EF_CODE;
                  ++changed;
                }
              } else {
                rename_id_in_node(pool, start_it.st.e, v.name, new_name);
                StrBuf dsb;
                dsb.push_str(arena, new_name);
                dsb.push_c(arena, " = ");
                dsb.push_str(arena, rhs_str);
                dsb.push_ch(arena, ';');
                if (arena.oom) return;
                rec_code[ri] = dsb.view();
                rec_dirty[ri] |= HEX_EXPR_EF_CODE;
                ++changed;
              }

              // Rename `v.name` -> `new_name` in all items in (ri, end_ri] and sync rec_code[k]
              for (uint32_t k = ri + 1u; k <= end_ri; ++k) {
                int32_t ki = item_idx_of_rec[k];
                if (ki < 0) continue;
                StmtItem& kit = items[static_cast<uint32_t>(ki)];
                Stmt& kst = kit.st;
                bool touched = false;
                if (kst.kind == SK_FOR) {
                  if (kst.e != kNoNode && node_contains_id(pool, kst.e, v.name)) { rename_id_in_node(pool, kst.e, v.name, new_name); touched = true; }
                  if (kst.b != kNoNode && node_contains_id(pool, kst.b, v.name)) { rename_id_in_node(pool, kst.b, v.name, new_name); touched = true; }
                  if (kst.c != kNoNode && node_contains_id(pool, kst.c, v.name)) { rename_id_in_node(pool, kst.c, v.name, new_name); touched = true; }
                } else if (kst.e != kNoNode && node_contains_id(pool, kst.e, v.name)) {
                  rename_id_in_node(pool, kst.e, v.name, new_name);
                  touched = true;
                }
                if (!touched) continue;
                if (kst.kind == SK_DECL && kit.decl_vid >= 0) {
                  Str pr = print_expr_str(pool, kst.e);
                  int32_t eq = rec_code[k].find_char('=');
                  if (!pr.empty() && eq >= 0) {
                    StrBuf rsb;
                    rsb.push_str(arena, rec_code[k].slice(0u, static_cast<uint32_t>(eq)));
                    rsb.push_c(arena, "= ");
                    rsb.push_str(arena, pr);
                    rsb.push_ch(arena, ';');
                    if (arena.oom) return;
                    rec_code[k] = rsb.view();
                    rec_dirty[k] |= HEX_EXPR_EF_CODE;
                    vars[static_cast<uint32_t>(kit.decl_vid)].init_str = pr;
                    ++changed;
                  }
                } else {
                  StrBuf rsb;
                  if (print_statement(pool, kst, rsb)) {
                    Str txt = rsb.view();
                    if (!txt.empty() && !txt.eq(rec_code[k])) {
                      rec_code[k] = txt;
                      rec_dirty[k] |= HEX_EXPR_EF_CODE;
                      ++changed;
                    }
                  }
                }
              }

              any_split = true;
              ri = end_ri + 1u;
            }
          }

          if (any_split) {
            // Resize vid-indexed BitSets (shifting array bits to new vars.len) and rebuild use lists
            const uint32_t new_vlen = vars.len;
            BitSet new_opaque, new_opaque_ptr, new_addr_taken;
            new_opaque.init(arena, new_vlen + arrays.len + 1u);
            new_opaque_ptr.init(arena, new_vlen + arrays.len + 1u);
            new_addr_taken.init(arena, new_vlen + 1u);
            if (arena.oom) return;
            for (uint32_t vi = 0u; vi < orig_vlen; ++vi) {
              if (opaque.has(vi)) new_opaque.set(vi);
              if (opaque_ptr.has(vi)) new_opaque_ptr.set(vi);
              if (addr_taken.has(vi)) new_addr_taken.set(vi);
            }
            for (uint32_t ai = 0u; ai < arrays.len; ++ai) {
              if (opaque.has(orig_vlen + ai)) new_opaque.set(new_vlen + ai);
              if (opaque_ptr.has(orig_vlen + ai)) new_opaque_ptr.set(new_vlen + ai);
            }
            opaque = new_opaque;
            opaque_ptr = new_opaque_ptr;
            addr_taken = new_addr_taken;

            all_uses.len = 0u;
            path_nodes.len = 0u;
            var_has_non_lhs = arena.alloc_zero<uint8_t>(new_vlen ? new_vlen : 1u);
            use_head = arena.alloc_n<uint32_t>(new_vlen ? new_vlen : 1u);
            if (arena.oom) return;
            for (uint32_t vi = 0u; vi < new_vlen; ++vi) use_head[vi] = kNoNode;
            uint32_t pstack[kMaxDepth];
            for (uint32_t ii = 0u; ii < items.len; ++ii) {
              const Stmt& st = items[ii].st;
              if (st.kind == SK_FOR) {
                if (st.e != kNoNode) walk_uses(*this, st.e, ii, 1u, pstack, 0u);
                if (st.b != kNoNode) walk_uses(*this, st.b, ii, 2u, pstack, 0u);
                if (st.c != kNoNode) walk_uses(*this, st.c, ii, 3u, pstack, 0u);
              } else if (st.e != kNoNode) {
                walk_uses(*this, st.e, ii, 0u, pstack, 0u);
              }
            }
            use_next = arena.alloc_n<uint32_t>(all_uses.len ? all_uses.len : 1u);
            if (arena.oom) return;
            for (int32_t ui = static_cast<int32_t>(all_uses.len) - 1; ui >= 0; --ui) {
              const UseEntry& u = all_uses[static_cast<uint32_t>(ui)];
              const ExprNode& leaf = pool.nodes[path_nodes[u.path_off + u.path_len - 1u]];
              int32_t fvid = find_var(leaf.text);
              if (fvid >= 0) {
                use_next[ui] = use_head[fvid];
                use_head[fvid] = static_cast<uint32_t>(ui);
              } else {
                use_next[ui] = kNoNode;
              }
            }
          }
        }
      }
    }
  }

  // ── Pass 1: tryNarrow ('fits' then 'low') + optimistic cycle fixpoint (L1028-1104) ──
  for (int outer_round = 0; outer_round < 2; ++outer_round) {
  bool low_narrowed_any = false;
  for (int mi = 0; mi < 2; ++mi) {
    if (outer_round > 0 && mi == 1) break;
    NarrowMode mode = (mi == 0) ? NM_FITS : NM_LOW;
    bool progressed = true;
    while (progressed) {
      progressed = false;
      for (uint32_t vid = 0u; vid < vars.len; ++vid) {
        const VarInfo& v = vars[vid];
        if (v.narrowed_mode != NM_NONE || opaque.has(vid) || addr_taken.has(vid)) continue;
        if (!(is_int(v.type) && v.type.w == 64u && !v.type.s)) continue;
        if ((mode == NM_FITS || reexecutable) && v.param) continue;
        if (is_sp_or_dunder(v.name)) continue;
        if (try_narrow(vid, kU32, mode)) {
          progressed = true;
          if (mode == NM_LOW) low_narrowed_any = true;
        }
      }
    }
    // Optimistic mutual-copy cycle narrowing
    uint8_t* cand = arena.alloc_zero<uint8_t>(vars.len ? vars.len : 1u);
    if (!cand) return;
    uint32_t cand_cnt = 0u;
    for (uint32_t vid = 0u; vid < vars.len; ++vid) {
      const VarInfo& v = vars[vid];
      if (v.narrowed_mode != NM_NONE || opaque.has(vid) || addr_taken.has(vid)) continue;
      if (!(is_int(v.type) && v.type.w == 64u && !v.type.s)) continue;
      if ((mode == NM_FITS || reexecutable) && v.param) continue;
      if (is_sp_or_dunder(v.name)) continue;
      // GUARD 2 (L1046)
      if ((mode == NM_LOW || v.param) && !var_has_non_lhs[vid]) continue;
      cand[vid] = 1u;
      ++cand_cnt;
    }
    if (cand_cnt >= 2u) {
      bool dropped = true;
      while (dropped && cand_cnt > 0u) {
        dropped = false;
        EnvOverride after{-1, kUnknown, cand, kU32};
        for (uint32_t vid = 0u; vid < vars.len; ++vid) {
          if (!cand[vid]) continue;
          bool ok = true;
          for (uint32_t ui = use_head[vid]; ui != kNoNode; ui = use_next[ui]) {
            const UseEntry& u = all_uses[ui];
            const uint32_t* p = path_nodes.data + u.path_off;
            if (is_lhs(p, u.path_len)) {
              const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
              if (mode == NM_FITS) {
                if (!(parent.kind == NK_ASG && parent.text.eq_c("=") && u.path_len == 2u &&
                      fits32(parent.b, &after))) { ok = false; break; }
              } else {
                if (parent.kind == NK_ASG &&
                    !can_narrow_assignment(parent)) { ok = false; break; }
              }
            } else {
              if (!read_safe(p, u.path_len, u.item_idx, nullptr, &after, mode)) { ok = false; break; }
            }
          }
          if (ok && mode == NM_FITS && vars[vid].has_init && !dead_init(vid)) {
            if (vars[vid].decl_item_idx >= 0) {
              if (!fits32(items[static_cast<uint32_t>(vars[vid].decl_item_idx)].st.e, &after)) ok = false;
            } else if (!parse_num_val(vars[vid].init_str).valid) {
              ok = false;
            }
          }
          if (!ok) { cand[vid] = 0u; --cand_cnt; dropped = true; }
        }
      }
      if (cand_cnt > 0u) {
        EnvOverride after{-1, kUnknown, cand, kU32};
        bool safe_prev = true;
        for (uint32_t pv = 0u; pv < vars.len && safe_prev; ++pv) {
          if (vars[pv].narrowed_mode == NM_NONE) continue;
          NarrowMode pm = vars[pv].narrowed_mode;
          for (uint32_t ui = use_head[pv]; ui != kNoNode; ui = use_next[ui]) {
            const UseEntry& u = all_uses[ui];
            const uint32_t* p = path_nodes.data + u.path_off;
            if (is_lhs(p, u.path_len)) {
              if (pm == NM_FITS) {
                const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
                if (!(parent.kind == NK_ASG && parent.text.eq_c("=") && u.path_len == 2u &&
                      fits32(parent.b, &after))) { safe_prev = false; break; }
              }
            } else {
              if (!read_safe(p, u.path_len, u.item_idx, nullptr, &after, pm)) { safe_prev = false; break; }
            }
          }
        }
        if (safe_prev) {
          for (uint32_t vid = 0u; vid < vars.len; ++vid) {
            if (cand[vid]) {
              set_narrowed(vid, kU32, mode);
              if (mode == NM_LOW) low_narrowed_any = true;
            }
          }
        }
      }
    }
  }
  if (!low_narrowed_any) break;
  }

  // ── Pass 1a-signed: 64-bit non-param -> int (L1106-1154) ──
  bool signed_progressed = true;
  while (signed_progressed) {
  signed_progressed = false;
  for (uint32_t vid = 0u; vid < vars.len; ++vid) {
    const VarInfo& v = vars[vid];
    if (v.narrowed_mode != NM_NONE || v.param || opaque.has(vid) || addr_taken.has(vid)) continue;
    if (!(is_int(v.type) && v.type.w == 64u)) continue;
    if (is_sp_or_dunder(v.name) || use_head[vid] == kNoNode) continue;
    EnvOverride after{static_cast<int32_t>(vid), kI32, nullptr, kUnknown};
    bool ok = true;
    if (v.has_init && !dead_init(vid)) {
      if (v.decl_item_idx < 0 || !fits_signed32(items[static_cast<uint32_t>(v.decl_item_idx)].st.e, &after)) {
        ok = false;
      }
    }
    bool signed_hint = false;
    for (uint32_t ui = use_head[vid]; ui != kNoNode && ok; ui = use_next[ui]) {
      const UseEntry& u = all_uses[ui];
      const uint32_t* p = path_nodes.data + u.path_off;
      if (is_lhs(p, u.path_len)) {
        const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
        if (!(parent.kind == NK_ASG && parent.text.eq_c("=") && u.path_len == 2u &&
              fits_signed32(parent.b, &after))) { ok = false; break; }
      } else {
        if (u.path_len >= 2u) {
          const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
          if (parent.kind == NK_CAST) {
            Type ct = parse_type_arena(arena, parent.text);
            if (is_int(ct) && ct.w == 32u && ct.s) signed_hint = true;
          }
        }
        if (!read_safe(p, u.path_len, u.item_idx, nullptr, &after, NM_FITS_SIGNED)) { ok = false; break; }
      }
    }
    if (!ok || !signed_hint) continue;
    bool safe_prev = true;
    for (uint32_t pv = 0u; pv < vars.len && safe_prev; ++pv) {
      if (vars[pv].narrowed_mode == NM_NONE) continue;
      NarrowMode pm = vars[pv].narrowed_mode;
      for (uint32_t ui = use_head[pv]; ui != kNoNode; ui = use_next[ui]) {
        const UseEntry& u = all_uses[ui];
        const uint32_t* p = path_nodes.data + u.path_off;
        if (is_lhs(p, u.path_len)) {
          if (pm == NM_FITS) {
            const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
            if (!(parent.kind == NK_ASG && parent.text.eq_c("=") && u.path_len == 2u &&
                  fits32(parent.b, &after))) { safe_prev = false; break; }
          }
        } else {
          if (!read_safe(p, u.path_len, u.item_idx, nullptr, &after, pm)) { safe_prev = false; break; }
        }
      }
    }
    if (safe_prev) {
      set_narrowed(vid, kI32, NM_FITS_SIGNED);
      signed_progressed = true;
    }
  }
  }

  // ── Pass 1a-read32: uint64 locals whose reads are strictly 32-bit casts / 32-bit sinks
  //    or modular 32-bit self-updates (`v += rhs`, `++v`, `v = (uint32_t)(v - rhs)`, etc.) ──
  for (int r32_round = 0; r32_round < 3; ++r32_round) {
    bool r32_progressed = false;
    for (uint32_t vid = 0u; vid < vars.len; ++vid) {
      const VarInfo& v = vars[vid];
      if (v.narrowed_mode != NM_NONE || v.param || opaque.has(vid) || opaque_ptr.has(vid) || addr_taken.has(vid)) continue;
      if (!(is_int(v.type) && v.type.w == 64u && !v.type.s)) continue;
      if (is_sp_or_dunder(v.name) || use_head[vid] == kNoNode) continue;
      if (v.rec_idx >= 0 && static_cast<uint32_t>(v.rec_idx) < rec_count) {
        Str dcode = rec_code[static_cast<uint32_t>(v.rec_idx)];
        if (code_has_ident_word(dcode, Str{"static", 6u}) ||
            code_has_ident_word(dcode, Str{"volatile", 8u})) continue;
      }

      bool ok = true;
      uint32_t reads = 0u;
      uint32_t cast32_reads = 0u;
      uint32_t signed_reads = 0u;
      uint32_t unsigned_reads = 0u;
      bool has_modular_op = false;
      for (uint32_t ui = use_head[vid]; ui != kNoNode && ok; ui = use_next[ui]) {
        const UseEntry& u = all_uses[ui];
        const uint32_t* p = path_nodes.data + u.path_off;
        if (is_lhs(p, u.path_len)) {
          if (u.path_len != 2u) { ok = false; break; }
          const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
          if (parent.kind == NK_ASG && parent.text.eq_c("=")) continue;
          if (parent.kind == NK_ASG && is_compound_mod_op(parent.text)) {
            if (!is_int(type_of(parent.b, nullptr))) { ok = false; break; }
            has_modular_op = true;
            continue;
          }
          if (parent.kind == NK_ASG && parent.text.eq_c("<<=")) {
            if (pool.nodes[parent.b].kind == NK_NUM) {
              NumVal sv = parse_num_val(pool.nodes[parent.b].text);
              if (sv.valid && !sv.overflow_u64 && sv.val < 32ULL) {
                has_modular_op = true;
                continue;
              }
            }
            ok = false;
            break;
          }
          if ((parent.kind == NK_UN || parent.kind == NK_POST) &&
              (parent.text.eq_c("++") || parent.text.eq_c("--"))) {
            has_modular_op = true;
            continue;
          }
          ok = false;
          break;
        }
        ++reads;
        // Walk up through modular 32-bit operations until absorbed by a <=32-bit cast,
        // <=32-bit sink assignment/return/decl, or top-level self-assignment to `v`.
        bool read_ok = false;
        for (uint32_t j = u.path_len - 1u; ; --j) {
          if (j == 0u) {
            const Stmt& ust = items[u.item_idx].st;
            if ((ust.kind == SK_RETURN || ust.kind == SK_CASE_RETURN) &&
                is_int(ret_type) && ret_type.w <= 32u) {
              read_ok = true;
            } else if (ust.kind == SK_DECL && items[u.item_idx].decl_vid >= 0) {
              Type dt = vars[static_cast<uint32_t>(items[u.item_idx].decl_vid)].live_type;
              if (is_int(dt) && dt.w <= 32u) read_ok = true;
            }
            break;
          }
          const ExprNode& parent = pool.nodes[p[j - 1u]];
          uint32_t cid = p[j];
          if (parent.kind == NK_CAST) {
            Type ct = parse_type_arena(arena, parent.text);
            if (is_int(ct) && ct.w <= 32u) {
              ++cast32_reads;
              if (j == u.path_len - 1u) {
                if (ct.w == 32u && ct.s) ++signed_reads;
                if (ct.w == 32u && !ct.s) ++unsigned_reads;
              } else {
                has_modular_op = true;
              }
              read_ok = true;
            }
            break;
          }
          if (parent.kind == NK_ASG && parent.b == cid &&
              (parent.text.eq_c("=") || is_compound_mod_op(parent.text))) {
            if (j - 1u == 0u) {
              if (pool.nodes[parent.a].kind == NK_ID && pool.nodes[parent.a].text.eq(v.name)) {
                has_modular_op = true;
                read_ok = true;
              } else {
                Type lt = type_of(parent.a, nullptr);
                if (is_int(lt) && lt.w <= 32u) {
                  if (j < u.path_len - 1u || !parent.text.eq_c("=")) has_modular_op = true;
                  read_ok = true;
                }
              }
            }
            break;
          }
          // Modular arithmetic ancestors whose low 32 bits depend only on operand low 32 bits
          if (parent.kind == NK_BIN) {
            Str op = parent.text;
            if (op.eq_c("+") || op.eq_c("-") || op.eq_c("*") ||
                op.eq_c("&") || op.eq_c("|") || op.eq_c("^")) {
              uint32_t other = (parent.a == cid) ? parent.b : parent.a;
              if (!is_int(type_of(p[j - 1u], nullptr)) || !is_int(type_of(other, nullptr))) break;
              has_modular_op = true;
              continue;
            }
            if (op.eq_c("<<") && parent.a == cid && pool.nodes[parent.b].kind == NK_NUM) {
              NumVal sv = parse_num_val(pool.nodes[parent.b].text);
              if (sv.valid && !sv.overflow_u64 && sv.val < 32ULL && is_int(type_of(p[j - 1u], nullptr))) {
                has_modular_op = true;
                continue;
              }
            }
            break;
          }
          if (parent.kind == NK_UN &&
              (parent.text.eq_c("-") || parent.text.eq_c("~") || parent.text.eq_c("+"))) {
            if (!is_int(type_of(p[j - 1u], nullptr))) break;
            has_modular_op = true;
            continue;
          }
          if (parent.kind == NK_TERN && (parent.b == cid || parent.c == cid)) {
            uint32_t other = (parent.b == cid) ? parent.c : parent.b;
            if (!is_int(type_of(p[j - 1u], nullptr)) || !is_int(type_of(other, nullptr))) break;
            continue;
          }
          break;
        }
        if (!read_ok) { ok = false; break; }
      }
      if (!ok || reads == 0u || cast32_reads == 0u) continue;

      // Never narrow to signed int32_t when modular arithmetic is present (prevents C11 signed overflow UB)
      bool use_signed = (!has_modular_op && signed_reads > 0u && unsigned_reads == 0u);
      if (use_signed) {
        EnvOverride chk_i32{static_cast<int32_t>(vid), kI32, nullptr, kUnknown};
        if (v.has_init && !dead_init(vid)) {
          if (v.decl_item_idx < 0 || !fits_signed32(items[static_cast<uint32_t>(v.decl_item_idx)].st.e, &chk_i32)) {
            use_signed = false;
          }
        }
        for (uint32_t ui = use_head[vid]; ui != kNoNode && use_signed; ui = use_next[ui]) {
          const UseEntry& u = all_uses[ui];
          const uint32_t* p = path_nodes.data + u.path_off;
          if (is_lhs(p, u.path_len)) {
            const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
            if (!fits_signed32(parent.b, &chk_i32)) use_signed = false;
          }
        }
      }
      const Type target_t = use_signed ? kI32 : kU32;
      const NarrowMode target_m = use_signed ? NM_FITS_SIGNED : NM_LOW;
      EnvOverride after{static_cast<int32_t>(vid), target_t, nullptr, kUnknown};
      bool safe_prev = true;
      for (uint32_t pv = 0u; pv < vars.len && safe_prev; ++pv) {
        if (vars[pv].narrowed_mode == NM_NONE) continue;
        NarrowMode pm = vars[pv].narrowed_mode;
        for (uint32_t ui = use_head[pv]; ui != kNoNode; ui = use_next[ui]) {
          const UseEntry& u = all_uses[ui];
          const uint32_t* p = path_nodes.data + u.path_off;
          if (is_lhs(p, u.path_len)) {
            if (pm == NM_FITS || pm == NM_FITS_SIGNED) {
              const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
              bool fits_ok = (parent.kind == NK_ASG && parent.text.eq_c("=") && u.path_len == 2u) &&
                             (pm == NM_FITS ? fits32(parent.b, &after) : fits_signed32(parent.b, &after));
              if (!fits_ok) { safe_prev = false; break; }
            }
          } else {
            if (!read_safe(p, u.path_len, u.item_idx, nullptr, &after, pm)) { safe_prev = false; break; }
          }
        }
      }
      if (safe_prev) {
        set_narrowed(vid, target_t, target_m);
        r32_progressed = true;
      }
    }
    if (!r32_progressed) break;
  }

  // ── Pass 1b: 3-round sign promotion (L1156-1320) ──
  // REG-SIGN-PROMOTE-WRAP (#10314, arm64-signature-recovery.test.mjs):
  // a later cast or width cut cannot undo signed overflow. Check both
  // scalar and element uses. In y += x, the assignment has y's type but
  // the addition uses the usual arithmetic conversions of y and x.
  auto sign_promotion_safe = [&](const uint32_t* p, uint32_t plen, const EnvOverride& proposed) {
    if (!reexecutable) return true;
    for (uint32_t j = 0u; j + 1u < plen; ++j) {
      const ExprNode& node = pool.nodes[p[j]];
      const bool compound = node.kind == NK_ASG && (node.text.eq_c("+=") ||
          node.text.eq_c("-=") || node.text.eq_c("*="));
      if (j + 2u == plen && node.a == p[j + 1u] &&
          (compound || (node.kind == NK_ASG && node.text.eq_c("<<=")) ||
           ((node.kind == NK_UN || node.kind == NK_POST) &&
            (node.text.eq_c("++") || node.text.eq_c("--"))))) return false;
      const bool risky = compound || (node.kind == NK_BIN && (node.text.eq_c("+") ||
          node.text.eq_c("-") || node.text.eq_c("*") || node.text.eq_c("<<"))) ||
          (node.kind == NK_UN && node.text.eq_c("-"));
      if (!risky) continue;
      const auto operation_type = [&](const EnvOverride* env) {
        return compound ? arith_type(type_of(node.a, env), type_of(node.b, env)) : type_of(p[j], env);
      };
      const Type before = operation_type(nullptr);
      const Type after = operation_type(&proposed);
      if (compound && (!is_int(before) || !is_int(after))) return false;
      if (is_int(before) && !before.s && (!is_int(after) || after.s)) return false;
    }
    return true;
  };

  // #10314 REG-SIGN-PROMOTE-WRAP: an assignment expression also yields
  // the stored value. Only a discarded write avoids further conversions of
  // that result, e.g. (x = a) + y can sign-extend x before adding int64_t y.
  const auto sign_write_safe = [&](uint32_t plen, uint32_t item_idx) {
    return !reexecutable || (plen == 2u && items[item_idx].st.kind == SK_EXPR);
  };
  auto check_sign_read = [&](const uint32_t* p, uint32_t plen, uint32_t item_idx,
                             uint8_t W, bool allow_bit_extract_and_w64, uint32_t& signed_reads) -> bool {
    bool safe = false;
    for (int32_t j = static_cast<int32_t>(plen) - 2; j >= 0; --j) {
      uint32_t nid = p[j];
      uint32_t cid = p[j + 1];
      const ExprNode& node = pool.nodes[nid];
      if (node.kind == NK_CAST) {
        Type ct = parse_type_arena(arena, node.text);
        if (is_int(ct) && ct.w <= W) {
          if (j == static_cast<int32_t>(plen) - 2 && ct.w == W && ct.s) ++signed_reads;
          safe = true;
        }
        break;
      }
      if (node.kind == NK_ASG) {
        if (node.a == cid) break;
        Type lt = type_of(node.a, nullptr);
        if (is_int(lt) && lt.w <= W && is_compound_mod_op(node.text)) safe = true;
        break;
      }
      if (node.kind == NK_UN) {
        if (node.text.eq_c("!")) { safe = true; break; }
        if (node.text.eq_c("-") || node.text.eq_c("+") || node.text.eq_c("~")) continue;
        break;
      }
      if (node.kind == NK_BIN) {
        Str op = node.text;
        if (op.eq_c("&&") || op.eq_c("||")) { safe = true; break; }
        if (op.eq_c("==") || op.eq_c("!=")) {
          uint32_t other = (node.a == cid) ? node.b : node.a;
          Type ot = type_of(other, nullptr);
          if (is_int(ot) && ot.w <= W) { safe = true; break; }
          if (pool.nodes[other].kind == NK_NUM) {
            NumVal ov = parse_num_val(pool.nodes[other].text);
            if (ov.valid && ov.suf.empty() && !ov.overflow_u64 && ov.val < (1ULL << (W - 1u))) {
              safe = true;
            }
          }
          break;
        }
        if (op.eq_c("+") || op.eq_c("-") || op.eq_c("*") || op.eq_c("&") || op.eq_c("|") || op.eq_c("^")) {
          uint32_t other = (node.a == cid) ? node.b : node.a;
          Type ot = type_of(other, nullptr);
          if (!is_int(ot)) {
            if (!reexecutable && !allow_bit_extract_and_w64 && ot.k == TK_UNKNOWN) {
              uint8_t cw = cut_width(p, static_cast<uint32_t>(j), nullptr, item_idx);
              if (cw != 0u && cw <= 32u) safe = true;
            }
            break;
          }
          if (ot.w > W) {
            // A later cut cannot undo sign extension. Even if the sum
            // remains int64_t, 0x80000000 + INT64_MIN can now overflow.
            if (reexecutable) break;
            uint8_t cw = cut_width(p, static_cast<uint32_t>(j), nullptr, item_idx);
            if (cw != 0u && cw <= W) safe = true;
            break;
          }
          if (!ot.s && ot.w == W) { safe = true; break; }
          continue;
        }
        if (op.eq_c("<<")) {
          if (node.b == cid) { safe = true; break; }
          continue;
        }
        if (op.eq_c(">>")) {
          if (node.b == cid) { safe = true; break; }
          if (pool.nodes[node.b].kind == NK_NUM && j > 0) {
            const ExprNode& gp = pool.nodes[p[j - 1]];
            if (gp.kind == NK_BIN && gp.text.eq_c("&")) {
              uint32_t mnode = (gp.a == nid) ? gp.b : gp.a;
              if (pool.nodes[mnode].kind == NK_NUM) {
                NumVal kv = parse_num_val(pool.nodes[node.b].text);
                NumVal mv = parse_num_val(pool.nodes[mnode].text);
                if (kv.valid && mv.valid && !kv.overflow_u64 && !mv.overflow_u64 && kv.val < W) {
                  uint32_t rem = W - static_cast<uint32_t>(kv.val);
                  if (rem >= 64u || mv.val < (1ULL << rem)) { safe = true; break; }
                }
              }
            }
          }
          break;
        }
        break;
      }
      if (node.kind == NK_TERN) {
        if (node.a == cid) { safe = true; break; }
        uint32_t other = (node.b == cid) ? node.c : node.b;
        Type ot = type_of(other, nullptr);
        if (!is_int(ot)) break;
        if (ot.w > W) {
          if (reexecutable) break;
          uint8_t cw = cut_width(p, static_cast<uint32_t>(j), nullptr, item_idx);
          if (cw != 0u && cw <= W) safe = true;
          break;
        }
        if (!ot.s && ot.w == W) { safe = true; break; }
        continue;
      }
      if (node.kind == NK_CALL) {
        if (node.a == cid) break;
        const ExprNode& fn = pool.nodes[node.a];
        if (fn.kind == NK_ID && find_var(fn.text) < 0) {
          if (allow_bit_extract_and_w64 && fn.text.eq_c("bit_extract") &&
              node.c == 3u && pool.call_args[node.b] == cid) {
            const ExprNode& a1 = pool.nodes[pool.call_args[node.b + 1u]];
            const ExprNode& a2 = pool.nodes[pool.call_args[node.b + 2u]];
            if (a1.kind == NK_NUM && a2.kind == NK_NUM) {
              NumVal lv = parse_num_val(a1.text), wv = parse_num_val(a2.text);
              if (lv.valid && wv.valid && !lv.overflow_u64 && !wv.overflow_u64 &&
                  lv.val <= W && wv.val <= W && lv.val + wv.val <= W) {
                safe = true; break;
              }
            }
          }
          const hex_known_sigs::KnownSig* ks = hex_known_sigs::lookup(fn.text.p, fn.text.n);
          if (ks && (ks->flags & 1u) == 0u && (ks->flags & 2u) != 0u) {
            int32_t arg_idx = -1;
            for (uint32_t k = 0u; k < node.c; ++k) {
              if (pool.call_args[node.b + k] == cid) { arg_idx = static_cast<int32_t>(k); break; }
            }
            if (arg_idx >= 0 && static_cast<uint32_t>(arg_idx) < ks->param_count) {
              uint8_t pk = ks->params[arg_idx];
              if ((W == 32u && pk == hex_known_sigs::PK_INT) ||
                  (allow_bit_extract_and_w64 && W == 64u &&
                   (pk == hex_known_sigs::PK_LONG || pk == hex_known_sigs::PK_SIZE))) {
                safe = true; break;
              }
            }
          }
          if (is_varargs_call(fn.text)) { safe = true; break; }
          int32_t arg_idx_ex = -1;
          for (uint32_t k = 0u; k < node.c; ++k) {
            if (pool.call_args[node.b + k] == cid) { arg_idx_ex = static_cast<int32_t>(k); break; }
          }
          if (arg_idx_ex >= 0) {
            if (!self_name.empty() && fn.text.eq(self_name) &&
                static_cast<uint32_t>(arg_idx_ex) < param_vids.len) {
              Type pt = vars[param_vids[static_cast<uint32_t>(arg_idx_ex)]].live_type;
              if (is_int(pt) && pt.w == W) { safe = true; break; }
            }
            HelperSig hs{};
            if (lookup_helper_sig(fn.text, &hs) &&
                static_cast<uint32_t>(arg_idx_ex) < hs.param_count) {
              Type pt = hs.params[static_cast<uint32_t>(arg_idx_ex)];
              if (is_int(pt) && pt.w == W) { safe = true; break; }
            }
          }
        }
        if (allow_bit_extract_and_w64 && W == 64u) { safe = true; break; }
        break;
      }
      if (allow_bit_extract_and_w64 && node.kind == NK_IDX && W == 64u && node.b == cid) {
        safe = true; break;
      }
      break;
    }
    if (!safe) {
      // Check if we walked all the way to root without breaking early
      bool reached_root = true;
      for (int32_t j = static_cast<int32_t>(plen) - 2; j >= 0; --j) {
        const ExprNode& node = pool.nodes[p[j]];
        uint32_t cid = p[j + 1];
        if (node.kind == NK_UN && (node.text.eq_c("-") || node.text.eq_c("+") || node.text.eq_c("~"))) continue;
        if (node.kind == NK_BIN && (node.text.eq_c("+") || node.text.eq_c("-") || node.text.eq_c("*") ||
            node.text.eq_c("&") || node.text.eq_c("|") || node.text.eq_c("^"))) {
          Type ot = type_of((node.a == cid) ? node.b : node.a, nullptr);
          if (is_int(ot) && ot.w <= W && !(!ot.s && ot.w == W)) continue;
        }
        if (node.kind == NK_BIN && node.text.eq_c("<<") && node.a == cid) continue;
        if (node.kind == NK_TERN && node.a != cid) {
          Type ot = type_of((node.b == cid) ? node.c : node.b, nullptr);
          if (is_int(ot) && ot.w <= W && !(!ot.s && ot.w == W)) continue;
        }
        reached_root = false;
        break;
      }
      if (reached_root) {
        const Stmt& st = items[item_idx].st;
        if (st.kind == SK_IF || st.kind == SK_WHILE || st.kind == SK_DOWHILE ||
            st.kind == SK_FOR || st.kind == SK_EXPR || st.kind == SK_CASE_EXPR) {
          safe = true;
        } else if (st.kind == SK_RETURN || st.kind == SK_CASE_RETURN) {
          safe = is_int(ret_type) && ret_type.w <= W;
        } else if (st.kind == SK_DECL && items[item_idx].decl_vid >= 0) {
          Type dt = vars[static_cast<uint32_t>(items[item_idx].decl_vid)].live_type;
          safe = is_int(dt) && dt.w <= W;
        }
      }
    }
    return safe;
  };

  for (int pass = 0; pass < 3; ++pass) {
    bool promoted = false;
    for (uint32_t vid = 0u; vid < vars.len; ++vid) {
      const VarInfo& v = vars[vid];
      Type cur = v.live_type;
      if (!(is_int(cur) && !cur.s && (cur.w == 32u || cur.w == 64u))) continue;
      if (is_sp_or_dunder(v.name) || (reexecutable && v.param) || opaque.has(vid) || opaque_ptr.has(vid) || addr_taken.has(vid)) continue;
      if (use_head[vid] == kNoNode) continue;
      uint32_t signed_reads = 0u;
      bool ok = true;
      EnvOverride promoted_env{static_cast<int32_t>(vid), make_int(cur.w, true), nullptr, kUnknown};
      for (uint32_t ui = use_head[vid]; ui != kNoNode && ok; ui = use_next[ui]) {
        const UseEntry& u = all_uses[ui];
        const uint32_t* p = path_nodes.data + u.path_off;
        if (!sign_promotion_safe(p, u.path_len, promoted_env)) { ok = false; break; }
        if (is_lhs(p, u.path_len)) {
          if (!sign_write_safe(u.path_len, u.item_idx)) { ok = false; break; }
          const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
          if (parent.kind == NK_ASG) {
            if (!can_narrow_assignment(parent)) ok = false;
          } else if (!((parent.kind == NK_UN || parent.kind == NK_POST) &&
                       (parent.text.eq_c("++") || parent.text.eq_c("--")))) {
            ok = false;
          }
          continue;
        }
        if (!check_sign_read(p, u.path_len, u.item_idx, cur.w, true, signed_reads)) ok = false;
      }
      if (ok && signed_reads > 0u) {
        set_narrowed(vid, make_int(cur.w, true), NM_SIGN);
        promoted = true;
      }
    }
    if (!promoted) break;
  }

  // Pass 1b-ubsafe: promote uint32_t locals used strictly in signed-cast /
  // equality / copy / plain-assignment / switch / logical-test contexts with
  // NO signed-overflow-UB operators (+, -, *, <<, unary -, ++, --) and
  // NO unsigned-semantics-sensitive operators (unsigned rel, /, %, >>).
  {
    auto is_ubsafe_u32_read = [&](const uint32_t* p, uint32_t plen, uint32_t item_idx,
                                  uint32_t& signed_reads) -> bool {
      if (plen < 2u) {
        const Stmt& st = items[item_idx].st;
        if (st.kind == SK_IF || st.kind == SK_WHILE || st.kind == SK_DOWHILE ||
            st.kind == SK_FOR || st.kind == SK_SWITCH || st.kind == SK_EXPR ||
            st.kind == SK_CASE_EXPR) return true;
        if (st.kind == SK_RETURN || st.kind == SK_CASE_RETURN) {
          return is_int(ret_type) && ret_type.w <= 32u;
        }
        if (st.kind == SK_DECL && items[item_idx].decl_vid >= 0) {
          Type dt = vars[static_cast<uint32_t>(items[item_idx].decl_vid)].live_type;
          return is_int(dt) && dt.w <= 32u;
        }
        return false;
      }
      const ExprNode& parent = pool.nodes[p[plen - 2u]];
      uint32_t cid = p[plen - 1u];
      if (parent.kind == NK_CAST) {
        Type ct = parse_type_arena(arena, parent.text);
        if (is_int(ct) && ct.w <= 32u) {
          if (ct.w == 32u && ct.s) ++signed_reads;
          return true;
        }
        return false;
      }
      if (parent.kind == NK_ASG) {
        if (parent.a == cid || !parent.text.eq_c("=")) return false;
        Type lt = type_of(parent.a, nullptr);
        return is_int(lt) && lt.w <= 32u;
      }
      if (parent.kind == NK_UN) {
        return parent.text.eq_c("!");
      }
      if (parent.kind == NK_BIN) {
        Str op = parent.text;
        if (op.eq_c("&&") || op.eq_c("||")) return true;
        if (op.eq_c("==") || op.eq_c("!=")) {
          uint32_t other = (parent.a == cid) ? parent.b : parent.a;
          Type ot = type_of(other, nullptr);
          if (is_int(ot) && ot.w <= 32u) return true;
          if (pool.nodes[other].kind == NK_NUM) {
            NumVal ov = parse_num_val(pool.nodes[other].text);
            if (ov.valid && !ov.overflow_u64 &&
                (ov.val == 0ULL || (ov.suf.empty() && ov.val < (1ULL << 31)))) return true;
          }
          return false;
        }
        return false;
      }
      if (parent.kind == NK_CALL && parent.a != cid) {
        const ExprNode& fn = pool.nodes[parent.a];
        if (fn.kind == NK_ID && find_var(fn.text) < 0) {
          if (is_varargs_call(fn.text)) return true;
          int32_t arg_idx = -1;
          for (uint32_t k = 0u; k < parent.c; ++k) {
            if (pool.call_args[parent.b + k] == cid) { arg_idx = static_cast<int32_t>(k); break; }
          }
          if (arg_idx >= 0) {
            const hex_known_sigs::KnownSig* ks = hex_known_sigs::lookup(fn.text.p, fn.text.n);
            if (ks && (ks->flags & 1u) == 0u && (ks->flags & 2u) != 0u &&
                static_cast<uint32_t>(arg_idx) < ks->param_count &&
                ks->params[arg_idx] == hex_known_sigs::PK_INT) return true;
            if (!self_name.empty() && fn.text.eq(self_name) &&
                static_cast<uint32_t>(arg_idx) < param_vids.len) {
              Type pt = vars[param_vids[static_cast<uint32_t>(arg_idx)]].live_type;
              if (is_int(pt) && pt.w == 32u) return true;
            }
            HelperSig hs{};
            if (lookup_helper_sig(fn.text, &hs) &&
                static_cast<uint32_t>(arg_idx) < hs.param_count) {
              Type pt = hs.params[static_cast<uint32_t>(arg_idx)];
              if (is_int(pt) && pt.w == 32u) return true;
            }
          }
        }
        return false;
      }
      return false;
    };
    for (uint32_t vid = 0u; vid < vars.len; ++vid) {
      const VarInfo& v = vars[vid];
      Type cur = v.live_type;
      if (!(is_int(cur) && !cur.s && cur.w == 32u)) continue;
      if (v.param || is_sp_or_dunder(v.name) || opaque.has(vid) || opaque_ptr.has(vid) || addr_taken.has(vid)) continue;
      if (use_head[vid] == kNoNode) continue;
      uint32_t signed_reads = 0u;
      bool ok = true;
      for (uint32_t ui = use_head[vid]; ui != kNoNode && ok; ui = use_next[ui]) {
        const UseEntry& u = all_uses[ui];
        const uint32_t* p = path_nodes.data + u.path_off;
        if (is_lhs(p, u.path_len)) {
          if (!sign_write_safe(u.path_len, u.item_idx)) { ok = false; break; }
          const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
          if (!(parent.kind == NK_ASG && parent.text.eq_c("="))) ok = false;
          continue;
        }
        if (!is_ubsafe_u32_read(p, u.path_len, u.item_idx, signed_reads)) ok = false;
      }
      if (ok && signed_reads > 0u) {
        set_narrowed(vid, kI32, NM_SIGN);
      }
    }
  }

  // ── Pass 1b-array: unsigned int arr[N] -> int arr[N] (L1322-1524) ──
  if (arrays.len > 0u) {
    uint8_t* u32_mask = arena.alloc_zero<uint8_t>(arrays.len);
    if (!u32_mask) return;
    uint32_t u32_cnt = 0u;
    for (uint32_t ai = 0u; ai < arrays.len; ++ai) {
      uint32_t bit = vars.len + ai;
      Str et = arrays[ai].elem_type;
      if ((et.eq_c("unsigned int") || et.eq_c("uint32_t") || et.eq_c("uint32")) &&
          !opaque.has(bit) && !opaque_ptr.has(bit)) {
        u32_mask[ai] = 1u;
        ++u32_cnt;
      }
    }
    if (u32_cnt > 0u) {
      AVec<ArrUse> auses;
      AVec<uint32_t> apaths;
      uint32_t pstack[kMaxDepth];
      for (uint32_t i = 0u; i < items.len; ++i) {
        const Stmt& st = items[i].st;
        if (st.kind == SK_FOR) {
          if (st.e != kNoNode) walk_array_uses(*this, st.e, i, u32_mask, auses, apaths, pstack, 0u);
          if (st.b != kNoNode) walk_array_uses(*this, st.b, i, u32_mask, auses, apaths, pstack, 0u);
          if (st.c != kNoNode) walk_array_uses(*this, st.c, i, u32_mask, auses, apaths, pstack, 0u);
        } else if (st.e != kNoNode) {
          walk_array_uses(*this, st.e, i, u32_mask, auses, apaths, pstack, 0u);
        }
      }
      for (uint32_t ai = 0u; ai < arrays.len; ++ai) {
        if (!u32_mask[ai]) continue;
        bool ok = true;
        uint32_t signed_reads = 0u, dword_casts = 0u;
        EnvOverride promoted_env{};
        promoted_env.signed_array = static_cast<int32_t>(ai);
        for (uint32_t k = 0u; k < auses.len && ok; ++k) {
          if (auses[k].aid != ai) continue;
          const uint32_t* p = apaths.data + auses[k].path_off;
          uint32_t plen = auses[k].path_len;
          // PR #10197, OUT-R7-002: a declaration stores just its initializer
          // as the expression root. In 'unsigned int *p = a;', changing a to
          // int[] would give p an incompatible pointer (test_ida_output_native.cpp).
          if (plen < 2u) { ok = false; break; }
          uint32_t node = p[plen - 1u];
          const ExprNode& parent = pool.nodes[p[plen - 2u]];
          if ((parent.kind == NK_IDX && parent.a == node) ||
              (parent.kind == NK_UN && parent.text.eq_c("*"))) {
            // elem path = p[0 .. plen-1)
            uint32_t eplen = plen - 1u;
            if (!sign_promotion_safe(p, eplen, promoted_env)) { ok = false; break; }
            if (is_lhs(p, eplen)) {
              if (!sign_write_safe(eplen, auses[k].item_idx)) { ok = false; break; }
              const ExprNode& ep = pool.nodes[p[eplen - 2u]];
              if (ep.kind == NK_ASG) {
                if (!(is_compound_mod_op(ep.text) || ep.text.eq_c("<<="))) ok = false;
              } else if (!((ep.kind == NK_UN || ep.kind == NK_POST) &&
                           (ep.text.eq_c("++") || ep.text.eq_c("--")))) {
                ok = false;
              }
            } else {
              if (!check_sign_read(p, eplen, auses[k].item_idx, 32u, false, signed_reads)) ok = false;
            }
          } else if (parent.kind == NK_CAST) {
            Type ct = parse_type_arena(arena, parent.text);
            if (ct.k == TK_PTR && ct.str.eq_c("_DWORD")) ++dword_casts;
          } else if (parent.kind == NK_BIN && (parent.text.eq_c("+") || parent.text.eq_c("-"))) {
            if (plen >= 3u) {
              const ExprNode& gp = pool.nodes[p[plen - 3u]];
              if (gp.kind == NK_UN && gp.text.eq_c("*")) { ok = false; break; }
              if (gp.kind == NK_CAST) {
                Type ct = parse_type_arena(arena, gp.text);
                if (ct.k == TK_PTR && ct.str.eq_c("_DWORD")) ++dword_casts;
              }
            }
          } else {
            // OUT-R7-002: foo(a) and p = a expose the original unsigned
            // pointer type. Signed element reads cannot justify changing it.
            ok = false;
          }
        }
        if (ok && signed_reads > dword_casts && arrays[ai].rec_idx >= 0) {
          uint32_t ridx = static_cast<uint32_t>(arrays[ai].rec_idx);
          Str old_c = rec_code[ridx];
          uint32_t pref_len = 0u;
          if (old_c.starts_with_c("unsigned int") && old_c.n > 12u && !is_word(old_c.p[12])) pref_len = 12u;
          else if (old_c.starts_with_c("uint32_t") && old_c.n > 8u && !is_word(old_c.p[8])) pref_len = 8u;
          else if (old_c.starts_with_c("uint32") && old_c.n > 6u && !is_word(old_c.p[6])) pref_len = 6u;
          if (pref_len > 0u) {
            StrBuf sb;
            sb.push_c(arena, "int");
            sb.push_str(arena, old_c.slice(pref_len, old_c.n));
            rec_code[ridx] = sb.view();
            rec_dirty[ridx] |= HEX_EXPR_EF_CODE;
            arrays[ai].elem_type = str_c("int");
            arrays[ai].ptr_type = make_ptr_c("int");
            ++array_promoted;
          }
        }
      }
    }
  }

  // ── Pass 1c: 64-bit pointer inference (L1526-1608, non-reexecutable only) ──
  if (!reexecutable) {
  auto is_ptr_call = [&](uint32_t nid) -> bool {
    if (nid == kNoNode) return false;
    const ExprNode& e = pool.nodes[nid];
    if (e.kind != NK_CALL) return false;
    const ExprNode& fn = pool.nodes[e.a];
    if (fn.kind != NK_ID || find_var(fn.text) >= 0) return false;
    const hex_known_sigs::KnownSig* ks = hex_known_sigs::lookup(fn.text.p, fn.text.n);
    return ks && ks->ret == hex_known_sigs::RET_PTR;
  };
  auto is_ptr_def = [&](uint32_t nid) -> bool {
    uint32_t cur = nid;
    while (cur != kNoNode && pool.nodes[cur].kind == NK_CAST) {
      Type ct = parse_type_arena(arena, pool.nodes[cur].text);
      if (!(is_int(ct) && ct.w == 64u)) break;
      cur = pool.nodes[cur].a;
    }
    if (cur == kNoNode) return false;
    return is_ptr_call(cur) || type_of(cur, nullptr, true).k == TK_PTR;
  };

  for (uint32_t vid = 0u; vid < vars.len; ++vid) {
    const VarInfo& v = vars[vid];
    if (v.narrowed_mode != NM_NONE || opaque_ptr.has(vid) || addr_taken.has(vid)) continue;
    if (!(is_int(v.type) && v.type.w == 64u && !v.type.s)) continue;
    if (is_sp_or_dunder(v.name)) continue;

    bool ok = true;
    bool has_ptr_def = false;
    bool has_read = false;
    Str ptext{nullptr, 0u};

    if (!v.param && v.has_init) {
      if (is_zero_lit(v.init_str)) {
        // zero def
      } else if (v.decl_item_idx >= 0 && is_ptr_def(items[static_cast<uint32_t>(v.decl_item_idx)].st.e)) {
        has_ptr_def = true;
      } else {
        continue;
      }
    }

    for (uint32_t ui = use_head[vid]; ui != kNoNode && ok; ui = use_next[ui]) {
      const UseEntry& u = all_uses[ui];
      const uint32_t* p = path_nodes.data + u.path_off;
      if (is_lhs(p, u.path_len)) {
        if (v.param) { ok = false; break; }
        const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
        if (!(parent.kind == NK_ASG && parent.text.eq_c("=") && u.path_len == 2u)) { ok = false; break; }
        const ExprNode& rv = pool.nodes[parent.b];
        if (rv.kind == NK_NUM && is_zero_lit(rv.text)) {
          // zero def
        } else if (is_ptr_def(parent.b)) {
          has_ptr_def = true;
        } else {
          ok = false; break;
        }
        continue;
      }
      has_read = true;
      if (u.path_len < 2u) {
        StmtKind sk = items[u.item_idx].st.kind;
        if (!(sk == SK_IF || sk == SK_WHILE || sk == SK_DOWHILE)) ok = false;
        continue;
      }
      uint32_t cid = p[u.path_len - 1u];
      const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
      if (parent.kind == NK_CAST) {
        Type ct = parse_type_arena(arena, parent.text);
        if (ct.k == TK_PTR && !ct.str.eq_c("fn")) {
          // Normalize whitespace and \s*\* -> " *", const void * -> void *
          StrBuf nb;
          bool sp = false;
          for (uint32_t k = 0u; k < parent.text.n; ++k) {
            char ch = parent.text.p[k];
            if (is_ws(ch)) { sp = true; }
            else if (ch == '*') {
              nb.push_c(arena, " *");
              sp = false;
            } else {
              if (sp && nb.len > 0u) nb.push_ch(arena, ' ');
              sp = false;
              nb.push_ch(arena, ch);
            }
          }
          Str norm = nb.view().trim();
          if (norm.eq_c("const void *")) norm = str_c("void *");
          if (ptext.empty()) {
            ptext = norm;
          } else if (!ptext.eq(norm)) {
            if (ptext.eq_c("void *")) ptext = norm;
            else if (!norm.eq_c("void *")) { ok = false; break; }
          }
          continue;
        }
        ok = false; break;
      }
      if (parent.kind == NK_CALL && parent.a != cid) {
        const ExprNode& fn = pool.nodes[parent.a];
        if (fn.kind == NK_ID && find_var(fn.text) < 0) {
          int32_t aidx = -1;
          for (uint32_t k = 0u; k < parent.c; ++k) {
            if (pool.call_args[parent.b + k] == cid) { aidx = static_cast<int32_t>(k); break; }
          }
          if (aidx >= 0) {
            const hex_known_sigs::KnownSig* ks = hex_known_sigs::lookup(fn.text.p, fn.text.n);
            if (ks && (ks->flags & 2u) != 0u && static_cast<uint32_t>(aidx) < ks->param_count &&
                ks->params[aidx] == hex_known_sigs::PK_PTR) {
              continue;
            }
            HelperSig hs{};
            if (lookup_helper_sig(fn.text, &hs) && static_cast<uint32_t>(aidx) < hs.param_count &&
                hs.params[aidx].k == TK_PTR) {
              continue;
            }
          }
        }
        ok = false; break;
      }
      if (parent.kind == NK_BIN && (parent.text.eq_c("==") || parent.text.eq_c("!="))) {
        uint32_t other = (parent.a == cid) ? parent.b : parent.a;
        if (pool.nodes[other].kind == NK_NUM && is_zero_lit(pool.nodes[other].text)) continue;
        ok = false; break;
      }
      if ((parent.kind == NK_UN && parent.text.eq_c("!")) ||
          (parent.kind == NK_BIN && (parent.text.eq_c("&&") || parent.text.eq_c("||")))) {
        continue;
      }
      ok = false;
    }

    if (!ok || !has_read) continue;
    if (ptext.empty() && !v.param && has_ptr_def) ptext = str_c("void *");
    if (ptext.empty() || ptext.find_c("(*)") >= 0 || ptext.find_char('[') >= 0) continue;
    if (!v.param && !has_ptr_def) continue;
    set_narrowed(vid, parse_type_arena(arena, ptext), NM_PTR);
    vars[vid].ptr_text = ptext;
  }
  } // !reexecutable

  // ── Pass 2 prep: globalU32 / globalI32 fixpoint (L1610-1703) ──
  uint8_t* cand_u = arena.alloc_zero<uint8_t>(vars.len ? vars.len : 1u);
  uint8_t* cand_i = arena.alloc_zero<uint8_t>(vars.len ? vars.len : 1u);
  if (!cand_u || !cand_i) return;

  for (uint32_t vid = 0u; vid < vars.len; ++vid) {
    const VarInfo& v = vars[vid];
    if (v.param || opaque.has(vid) || addr_taken.has(vid) || is_sp_or_dunder(v.name)) continue;
    if (!(is_int(v.live_type) && v.live_type.w == 64u)) continue;
    bool has_write = v.has_init;
    for (uint32_t ui = use_head[vid]; ui != kNoNode && !has_write; ui = use_next[ui]) {
      const UseEntry& u = all_uses[ui];
      if (is_lhs(path_nodes.data + u.path_off, u.path_len)) has_write = true;
    }
    if (has_write) {
      cand_u[vid] = 1u;
      cand_i[vid] = 1u;
    }
  }

  // Fixpoint for globalU32
  bool changed_u = true;
  while (changed_u) {
    changed_u = false;
    auto in_u = [&](Str name) -> bool {
      int32_t id = find_var(name);
      return id >= 0 && cand_u[id] != 0u;
    };
    for (uint32_t vid = 0u; vid < vars.len; ++vid) {
      if (!cand_u[vid]) continue;
      bool ok = true;
      if (vars[vid].has_init && !dead_init(vid)) {
        if (vars[vid].decl_item_idx < 0 ||
            !fits_u32_impl(items[static_cast<uint32_t>(vars[vid].decl_item_idx)].st.e, nullptr, in_u)) {
          ok = false;
        }
      }
      for (uint32_t ui = use_head[vid]; ui != kNoNode && ok; ui = use_next[ui]) {
        const UseEntry& u = all_uses[ui];
        const uint32_t* p = path_nodes.data + u.path_off;
        if (!is_lhs(p, u.path_len)) continue;
        const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
        if (!(parent.kind == NK_ASG && parent.text.eq_c("=") && u.path_len == 2u &&
              fits_u32_impl(parent.b, nullptr, in_u))) {
          ok = false;
        }
      }
      if (!ok) { cand_u[vid] = 0u; changed_u = true; }
    }
  }
  for (uint32_t vid = 0u; vid < vars.len; ++vid) {
    if (cand_u[vid]) global_u32.set(vid);
  }

  // Fixpoint for globalI32
  auto fits_i32_set = [&](auto&& self, uint32_t nid, uint32_t depth) -> bool {
    if (nid == kNoNode || depth > kMaxDepth) return false;
    const ExprNode& e = pool.nodes[nid];
    if (e.kind == NK_ID) {
      int32_t id = find_var(e.text);
      if (id >= 0 && cand_i[id]) return true;
    }
    if (e.kind == NK_TERN) {
      return self(self, e.b, depth + 1u) && self(self, e.c, depth + 1u);
    }
    return fits_signed32(nid, nullptr);
  };
  bool changed_i = true;
  while (changed_i) {
    changed_i = false;
    for (uint32_t vid = 0u; vid < vars.len; ++vid) {
      if (!cand_i[vid]) continue;
      bool ok = true;
      if (vars[vid].has_init && !dead_init(vid)) {
        if (vars[vid].decl_item_idx < 0 ||
            !fits_i32_set(fits_i32_set, items[static_cast<uint32_t>(vars[vid].decl_item_idx)].st.e, 0u)) {
          ok = false;
        }
      }
      for (uint32_t ui = use_head[vid]; ui != kNoNode && ok; ui = use_next[ui]) {
        const UseEntry& u = all_uses[ui];
        const uint32_t* p = path_nodes.data + u.path_off;
        if (!is_lhs(p, u.path_len)) continue;
        const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
        if (!(parent.kind == NK_ASG && parent.text.eq_c("=") && u.path_len == 2u &&
              fits_i32_set(fits_i32_set, parent.b, 0u))) {
          ok = false;
        }
      }
      if (!ok) { cand_i[vid] = 0u; changed_i = true; }
    }
  }
  for (uint32_t vid = 0u; vid < vars.len; ++vid) {
    if (cand_i[vid] && !global_u32.has(vid)) global_i32.set(vid);
  }
}

} // namespace hex_expr
