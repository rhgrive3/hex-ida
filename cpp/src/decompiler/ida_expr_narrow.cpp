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
        if (!(tok.eq_c("const") || tok.eq_c("unsigned") || tok.eq_c("signed") ||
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
                      uint32_t* pstack, uint32_t depth) {
  if (nid == kNoNode || depth >= kMaxDepth) return;
  pstack[depth] = nid;
  uint32_t plen = depth + 1u;
  const ExprNode& n = c.pool.nodes[nid];
  if (n.kind == NK_ID) {
    int32_t vid = c.find_var(n.text);
    if (vid >= 0) record_use(c, static_cast<uint32_t>(vid), item_idx, pstack, plen, part);
    return;
  }
  switch (n.kind) {
    case NK_CAST:
    case NK_UN:
    case NK_POST:
    case NK_MEM:
      walk_uses(c, n.a, item_idx, part, pstack, plen);
      break;
    case NK_BIN:
    case NK_ASG:
    case NK_IDX:
      walk_uses(c, n.a, item_idx, part, pstack, plen);
      walk_uses(c, n.b, item_idx, part, pstack, plen);
      break;
    case NK_TERN:
      walk_uses(c, n.a, item_idx, part, pstack, plen);
      walk_uses(c, n.b, item_idx, part, pstack, plen);
      walk_uses(c, n.c, item_idx, part, pstack, plen);
      break;
    case NK_CALL:
      walk_uses(c, n.a, item_idx, part, pstack, plen);
      for (uint32_t k = 0u; k < n.c; ++k) {
        walk_uses(c, c.pool.call_args[n.b + k], item_idx, part, pstack, plen);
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
      for (uint32_t k = 0u; k < plen; ++k) out_paths.push(c.arena, pstack[k]);
      out_uses.push(c.arena, {static_cast<uint32_t>(aid), item_idx, poff, plen});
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

void TidyCtx::run_narrowing_passes() {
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
                    !(is_compound_mod_op(parent.text) || parent.text.eq_c("<<="))) { ok = false; break; }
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

  // ── Pass 1b: 3-round sign promotion (L1156-1320) ──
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
            if (!allow_bit_extract_and_w64 && ot.k == TK_UNKNOWN) {
              uint8_t cw = cut_width(p, static_cast<uint32_t>(j), nullptr, item_idx);
              if (cw != 0u && cw <= 32u) safe = true;
            }
            break;
          }
          if (ot.w > W) {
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
      for (uint32_t ui = use_head[vid]; ui != kNoNode && ok; ui = use_next[ui]) {
        const UseEntry& u = all_uses[ui];
        const uint32_t* p = path_nodes.data + u.path_off;
        if (is_lhs(p, u.path_len)) {
          const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
          if (parent.kind == NK_ASG) {
            if (!(is_compound_mod_op(parent.text) || parent.text.eq_c("<<="))) ok = false;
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
        for (uint32_t k = 0u; k < auses.len && ok; ++k) {
          if (auses[k].aid != ai) continue;
          const uint32_t* p = apaths.data + auses[k].path_off;
          uint32_t plen = auses[k].path_len;
          if (plen < 2u) continue;
          uint32_t node = p[plen - 1u];
          const ExprNode& parent = pool.nodes[p[plen - 2u]];
          if ((parent.kind == NK_IDX && parent.a == node) ||
              (parent.kind == NK_UN && parent.text.eq_c("*"))) {
            // elem path = p[0 .. plen-1)
            uint32_t eplen = plen - 1u;
            if (is_lhs(p, eplen)) {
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
