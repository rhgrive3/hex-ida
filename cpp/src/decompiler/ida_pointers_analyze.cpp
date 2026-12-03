#include "decompiler/ida_pointers_common.hpp"

namespace hex_pointers {

// ── Small set/map helpers ───────────────────────────────────────────────

static void add_str_count(VolatileArena& a, AVec<StrCount>& map, Str key, uint32_t delta = 1u) {
  for (uint32_t i = 0; i < map.len; ++i) {
    if (map[i].key.eq(key)) { map[i].count += delta; return; }
  }
  map.push(a, {key, delta});
}

static bool has_str_count(const AVec<StrCount>& map, Str key) {
  for (uint32_t i = 0; i < map.len; ++i) {
    if (map[i].key.eq(key)) return true;
  }
  return false;
}

static void add_unique_str(VolatileArena& a, AVec<Str>& vec, Str s) {
  for (uint32_t i = 0; i < vec.len; ++i) {
    if (vec[i].eq(s)) return;
  }
  vec.push(a, s);
}

static bool has_str(const AVec<Str>& vec, Str s) {
  for (uint32_t i = 0; i < vec.len; ++i) {
    if (vec[i].eq(s)) return true;
  }
  return false;
}

static void add_unique_u32(VolatileArena& a, AVec<uint32_t>& vec, uint32_t v) {
  for (uint32_t i = 0; i < vec.len; ++i) {
    if (vec[i] == v) return;
  }
  vec.push(a, v);
}

static bool has_u32(const AVec<uint32_t>& vec, uint32_t v) {
  for (uint32_t i = 0; i < vec.len; ++i) {
    if (vec[i] == v) return true;
  }
  return false;
}

static Str join_body_lines(VolatileArena& a, const GlobalCtx& ctx, bool non_decl_only) {
  StrBuf sb;
  for (uint32_t i = 0; i < ctx.body_count; ++i) {
    if (i > 0) sb.push_ch(a, '\n');
    uint32_t idx = ctx.body_indices[i];
    Str c = ctx.codes[idx];
    if (non_decl_only && ctx.is_decl_rec[idx]) {
      int32_t eq = c.find_char('=');
      if (eq >= 0) sb.push_str(a, c.slice(static_cast<uint32_t>(eq) + 1, c.n));
    } else {
      sb.push_str(a, c);
    }
  }
  return sb.view();
}

static bool contains_sub(Str hay, Str needle) {
  if (needle.n == 0) return true;
  if (needle.n > hay.n) return false;
  for (uint32_t i = 0; i + needle.n <= hay.n; ++i) {
    if (hay.p[i] == needle.p[0] && bytes_eq(hay.p + i, needle.p, needle.n)) return true;
  }
  return false;
}

static bool match_kw_ws_local(Str s, uint32_t& pos, const char* kw) {
  uint32_t klen = 0;
  while (kw[klen]) ++klen;
  if (pos + klen > s.n || !bytes_eq(s.p + pos, kw, klen)) return false;
  uint32_t p = pos + klen;
  if (p >= s.n || !is_ws(s.p[p])) return false;
  while (p < s.n && is_ws(s.p[p])) ++p;
  pos = p;
  return true;
}

static bool is_ident_exact_local(Str s) {
  if (s.n == 0 || !is_ident_start(s.p[0])) return false;
  for (uint32_t i = 1; i < s.n; ++i) {
    if (!is_ident_char(s.p[i])) return false;
  }
  return true;
}

// ── Phase A: Candidate analysis & disqualification propagation ───────────

static bool is_reexec_i64_param_ident(const GlobalCtx& ctx, Str expr) {
  if (!is_reexecutable(ctx)) return false;
  Str t = unwrap_u64_cast(expr.trim());
  if (t.empty()) return false;
  for (uint32_t i = 0; i < ctx.sig.param_count; ++i) {
    if (ctx.sig.params[i].name.eq(t) && is_int64_type(ctx.sig.params[i].type)) return true;
  }
  return false;
}

static bool is_ext_addr_atom_an(Str s) {
  s = strip_outer_parens(s);
  if (s.n < 2u || s.p[0] != '&' || s.p[1] == '&') return false;
  Str rest = s.slice(1u, s.n).trim();
  if (rest.empty() || !is_ident_start(rest.p[0])) return false;
  uint32_t p = 0u;
  while (p < rest.n && is_ident_char(rest.p[p])) ++p;
  while (p < rest.n) {
    if (rest.p[p] == '.') {
      ++p;
      if (p >= rest.n || !is_ident_start(rest.p[p])) return false;
      while (p < rest.n && is_ident_char(rest.p[p])) ++p;
    } else if (rest.p[p] == '-' && p + 1u < rest.n && rest.p[p + 1u] == '>') {
      p += 2u;
      if (p >= rest.n || !is_ident_start(rest.p[p])) return false;
      while (p < rest.n && is_ident_char(rest.p[p])) ++p;
    } else if (rest.p[p] == '[') {
      int32_t d = 1;
      ++p;
      while (p < rest.n && d > 0) {
        if (rest.p[p] == '[') ++d;
        else if (rest.p[p] == ']') --d;
        else if (rest.p[p] == '(' || rest.p[p] == ';') return false;
        ++p;
      }
      if (d != 0) return false;
    } else {
      return false;
    }
  }
  return true;
}

static bool is_hexlit_an(Str s) {
  if (s.n <= 10u || !s.starts_with_c("__hexlit") || !s.ends_with_c("__")) return false;
  for (uint32_t i = 8u; i + 2u < s.n; ++i) {
    if (!is_digit(s.p[i])) return false;
  }
  return true;
}

static bool is_void_ptr_ret_an(Str ret) {
  Str t = ret.trim();
  if (t.n < 2u || t.p[t.n - 1u] != '*') return false;
  Str base = t.slice(0u, t.n - 1u).trim();
  return base.eq_c("void") || base.eq_c("const void");
}

static bool is_const_char_ptr_ret_an(Str ret) {
  Str t = ret.trim();
  if (t.n < 2u || t.p[t.n - 1u] != '*') return false;
  Str base = t.slice(0u, t.n - 1u).trim();
  return base.eq_c("const char");
}

static bool is_ext_ptr_source_an(VolatileArena& a, Str rhs, PtrSource& out) {
  out = {};
  Str uncast = unwrap_u64_cast(rhs.trim());
  if (uncast.empty()) return false;
  // String literal `(uintptr_t)"..."`, `(const char *)"..."`, or masked `__hexlitN__`
  if ((uncast.n >= 2u && uncast.p[0] == '"' && uncast.p[uncast.n - 1u] == '"') || is_hexlit_an(uncast)) {
    out.kind = PSRC_CHARRET;
    out.expr = uncast;
    return true;
  }
  // Extended `&obj` (`&arr[idx]`, `&local_s.f0`, `&p->f0`) with optional additive offset
  AVec<Term> terms;
  if (split_additive_terms(a, uncast, terms)) {
    for (uint32_t i = 0u; i < terms.len; ++i) {
      if (terms[i].sign != '+') continue;
      Str base = unwrap_u64_cast(terms[i].expr);
      if (is_ext_addr_atom_an(base)) {
        out.kind = PSRC_ADDR;
        out.expr = uncast;
        return true;
      }
    }
  }
  return false;
}

static bool has_ident_word_an(Str s, const char* word) {
  uint32_t wlen = 0u;
  while (word && word[wlen]) ++wlen;
  if (wlen == 0u || s.n < wlen) return false;
  for (uint32_t i = 0u; i + wlen <= s.n; ++i) {
    if (s.p[i] == word[0] && bytes_eq(s.p + i, word, wlen)) {
      bool lb = (i == 0u || !is_ident_char(s.p[i - 1u]));
      bool rb = (i + wlen == s.n || !is_ident_char(s.p[i + wlen]));
      if (lb && rb) return true;
    }
  }
  return false;
}

static bool has_sizeof_var_an(Str code, Str X) {
  if (X.empty() || code.n < 6u + X.n) return false;
  for (uint32_t i = 0u; i + 6u <= code.n; ++i) {
    if (!bytes_eq(code.p + i, "sizeof", 6u)) continue;
    if (i > 0u && is_ident_char(code.p[i - 1u])) continue;
    if (i + 6u < code.n && is_ident_char(code.p[i + 6u])) continue;
    uint32_t p = i + 6u;
    while (p < code.n && is_ws(code.p[p])) ++p;
    if (p < code.n && code.p[p] == '(') {
      ++p;
      while (p < code.n && is_ws(code.p[p])) ++p;
      if (p + X.n <= code.n && bytes_eq(code.p + p, X.p, X.n) &&
          (p + X.n == code.n || !is_ident_char(code.p[p + X.n]))) {
        uint32_t q = p + X.n;
        while (q < code.n && is_ws(code.p[q])) ++q;
        if (q < code.n && code.p[q] == ')') return true;
      }
    } else if (p + X.n <= code.n && bytes_eq(code.p + p, X.p, X.n) &&
               (p + X.n == code.n || !is_ident_char(code.p[p + X.n]))) {
      return true;
    }
  }
  return false;
}

static bool cast_type_is_const_an(Str cast_ty) {
  return has_ident_word_an(cast_ty, "const");
}

static void inspect_rhs_ptr_safety_an(
    VolatileArena& a, Str rhs, const AVec<ExistingPtr>& existing_ptrs,
    const AVec<Candidate>& candidates,
    bool& out_has_const_src, AVec<Str>& out_addr_elems) {
  Str t = rhs.trim();
  if (t.empty()) return;
  Str cast_ty, cast_rhs;
  if (match_simple_ptr_cast(t, cast_ty, cast_rhs)) {
    if (cast_type_is_const_an(cast_ty)) out_has_const_src = true;
  }
  PtrSource src{};
  bool is_simple = is_simple_pointer_source_rhs(a, t, existing_ptrs, candidates, src);
  if (!is_simple) is_ext_ptr_source_an(a, t, src);
  if (src.kind == PSRC_COPY && !src.base.empty()) {
    int32_t ex = find_existing_ptr(existing_ptrs, src.base);
    if (ex >= 0) {
      if (existing_ptrs[ex].is_const) out_has_const_src = true;
      if (existing_ptrs[ex].is_array && src.base.starts_with_c("stack_buf") &&
          !existing_ptrs[ex].elem.empty()) {
        add_unique_str(a, out_addr_elems, existing_ptrs[ex].elem);
      }
    }
  } else if (src.kind == PSRC_ADDR) {
    Str un = strip_outer_parens(unwrap_u64_cast(t));
    AVec<Term> terms;
    if (split_additive_terms(a, un, terms)) {
      for (uint32_t ti = 0u; ti < terms.len; ++ti) {
        if (terms[ti].sign != '+') continue;
        Str base = strip_outer_parens(unwrap_u64_cast(terms[ti].expr));
        if (base.n > 1u && base.p[0] == '&') {
          Str target = base.slice(1u, base.n).trim();
          uint32_t p = 0u;
          while (p < target.n && is_ident_char(target.p[p])) ++p;
          if (p > 0u) {
            Str arr_name = target.slice(0u, p);
            int32_t ex = find_existing_ptr(existing_ptrs, arr_name);
            if (ex >= 0 && existing_ptrs[ex].is_array) {
              if (existing_ptrs[ex].is_const) out_has_const_src = true;
              if (arr_name.starts_with_c("stack_buf") && !existing_ptrs[ex].elem.empty()) {
                add_unique_str(a, out_addr_elems, existing_ptrs[ex].elem);
              }
            }
          }
        }
      }
    }
  }
}

static void analyze_one_candidate(GlobalCtx& ctx, uint32_t ci) {
  VolatileArena& a = *ctx.a;
  const Candidate& cand = ctx.candidates[ci];
  CandInfo& st = ctx.infos[ci];
  Str X = cand.name;

  // Disqualify static/volatile local declarations
  if (!cand.is_param && cand.decl_idx >= 0) {
    Str dcode = ctx.codes[static_cast<uint32_t>(cand.decl_idx)];
    if (has_ident_word_an(dcode, "static") || has_ident_word_an(dcode, "volatile")) {
      ctx.disqualified[ci] = 1;
      return;
    }
  }

  // Declaration initializer check
  if (cand.decl_idx >= 0 && cand.has_init) {
    PtrSource src;
    if (!is_simple_pointer_source_rhs(a, cand.init, ctx.existing_ptrs, ctx.candidates, src)) {
      if (!is_ext_ptr_source_an(a, cand.init, src)) {
        if (!is_reexec_i64_param_ident(ctx, cand.init)) {
          ctx.disqualified[ci] = 1;
          return;
        }
        src.kind = PSRC_NONE;
      }
    }
    if (src.kind == PSRC_COPY) {
      int32_t bi = find_candidate(ctx.candidates, src.base);
      if (bi >= 0) {
        add_unique_u32(a, st.links, static_cast<uint32_t>(bi));
        add_unique_u32(a, ctx.infos[bi].links, ci);
        add_unique_u32(a, ctx.infos[bi].disq_back_links, ci);
        if (src.offset_count > 0) {
          st.has_non_zero_offset = true;
          st.offsets.push(a, {src.offset_terms, src.offset_count, {nullptr, 0}, OFF_COPY});
        }
      } else {
        int32_t ex = find_existing_ptr(ctx.existing_ptrs, src.base);
        if (ex >= 0) {
          add_unique_str(a, st.existing_links, ctx.existing_ptrs[ex].elem);
          if (src.offset_count > 0 && (cand.is_param || elem_size_of(ctx.existing_ptrs[ex].elem) != 1u)) {
            st.has_non_zero_offset = true;
            st.offsets.push(a, {src.offset_terms, src.offset_count, {nullptr, 0}, OFF_COPY});
          }
        }
      }
    } else if (src.kind == PSRC_CAST && !src.elem.eq_c("void")) {
      add_str_count(a, st.cast_types, src.elem);
    } else if (src.kind == PSRC_CHARRET) {
      st.libc_char_count++;
    } else if (src.kind == PSRC_ALLOC && is_reexecutable(ctx)) {
      st.libc_void_count++;
    } else if (src.kind == PSRC_MEMLOAD) {
      st.has_mem_load_assign = true;
    }
  }

  // Build `sig.name(` search string
  StrBuf rec_call_pat;
  rec_call_pat.push_str(a, ctx.sig.name);
  rec_call_pat.push_ch(a, '(');
  Str rec_call_str = rec_call_pat.view();

  for (uint32_t bi_idx = 0; bi_idx < ctx.body_count; ++bi_idx) {
    uint32_t idx = ctx.body_indices[bi_idx];
    Str code = ctx.codes[idx];
    if (!contains_sub(code, X)) continue;
    AVec<uint32_t> positions;
    find_ident_positions(a, code, X, positions);
    if (positions.len == 0) continue;

    if (code.find_c("sizeof") >= 0 && has_sizeof_var_an(code, X)) {
      ctx.disqualified[ci] = 1;
      return;
    }

    // Own declaration record
    if (static_cast<int32_t>(idx) == cand.decl_idx) {
      if (!ctx.is_multi_decl_rec || !ctx.is_multi_decl_rec[idx]) {
        if (positions.len > 1) { ctx.disqualified[ci] = 1; return; }
        continue;
      }
      Str mty;
      AVec<MultiDeclItem> mitems;
      if (!parse_multi_local_decl(a, code, mty, mitems)) { ctx.disqualified[ci] = 1; return; }
      for (uint32_t mi = 0; mi < mitems.len; ++mi) {
        if (mitems[mi].has_init && contains_ident(mitems[mi].init, X)) {
          ctx.disqualified[ci] = 1;
          return;
        }
      }
      continue;
    }

    // Another local's declaration record
    bool is_other_decl = false;
    if (ctx.is_decl_rec[idx]) {
      LocalDecl d;
      if (parse_local_decl(a, code, d) && d.has_init && contains_ident(d.init, X)) {
        int32_t di = find_candidate(ctx.candidates, d.name);
        if (di >= 0) {
          AVec<Term> off;
          if (decompose_addr_expr(a, d.init, X, off)) {
            st.total_uses += positions.len;
            add_unique_u32(a, st.links, static_cast<uint32_t>(di));
            add_unique_u32(a, ctx.infos[di].links, ci);
            add_unique_u32(a, st.disq_back_links, static_cast<uint32_t>(di));
            if (off.len > 0) {
              st.has_non_zero_offset = true;
              st.offsets.push(a, {off.data, off.len, {nullptr, 0}, OFF_COPY});
            }
            continue;
          }
        } else if (d.kind == DECL_PTR) {
          Str cast_ty, cast_rhs;
          if (match_simple_ptr_cast(d.init, cast_ty, cast_rhs)) {
            AVec<Term> off;
            Str ce = elem_type(a, cast_ty);
            if (decompose_addr_expr(a, cast_rhs, X, off) && (ce.eq_c("void") || elem_size_of(ce) > 0)) {
              st.total_uses += positions.len;
              add_str_count(a, st.cast_types, ce);
              if (off.len > 0) {
                st.has_non_zero_offset = true;
                st.offsets.push(a, {off.data, off.len, {nullptr, 0}, OFF_CAST});
              }
              continue;
            }
          }
        }
        is_other_decl = true;
      } else {
        ctx.disqualified[ci] = 1;
        return;
      }
    }

    st.total_uses += positions.len;
    AVec<uint32_t> covered;

    // 1. Derefs and pointer casts
    const AVec<DerefCastSpan>& spans = ctx.rec_spans[idx];
    for (uint32_t s = 0; s < spans.len; ++s) {
      const DerefCastSpan& sp = spans[s];
      AVec<uint32_t> inner_pos;
      for (uint32_t p = 0; p < positions.len; ++p) {
        if (positions[p] >= sp.op_start && positions[p] < sp.op_end) inner_pos.push(a, positions[p]);
      }
      if (inner_pos.len == 0) continue;
      if (sp.is_deref) {
        if (elem_size_of(sp.elem) == 0) { ctx.disqualified[ci] = 1; return; }
        if (!sp.parenthesized && sp.operand.eq(X)) {
          st.has_deref = true;
          add_str_count(a, st.deref_types, sp.elem);
          add_unique_u32(a, covered, inner_pos[0]);
        } else {
          AVec<Term> off;
          if (decompose_addr_expr(a, sp.operand, X, off) && inner_pos.len == 1) {
            st.has_deref = true;
            add_str_count(a, st.deref_types, sp.elem);
            if (off.len > 0) {
              st.has_non_zero_offset = true;
              st.offsets.push(a, {off.data, off.len, sp.elem, OFF_DEREF});
            }
            add_unique_u32(a, covered, inner_pos[0]);
          }
        }
      } else {
        if (!sp.elem.eq_c("void") && elem_size_of(sp.elem) == 0) continue;
        if (!sp.parenthesized && sp.operand.eq(X)) {
          add_str_count(a, st.cast_types, sp.elem);
          add_unique_u32(a, covered, inner_pos[0]);
        } else {
          AVec<Term> off;
          if (decompose_addr_expr(a, sp.operand, X, off) && inner_pos.len == 1) {
            add_str_count(a, st.cast_types, sp.elem);
            if (off.len > 0) {
              st.has_non_zero_offset = true;
              st.offsets.push(a, {off.data, off.len, {nullptr, 0}, OFF_CAST});
            }
            add_unique_u32(a, covered, inner_pos[0]);
          }
        }
      }
    }

    // 2. Direct libc pointer arguments
    const AVec<LibcCall>& calls = ctx.rec_libc[idx];
    for (uint32_t c = 0; c < calls.len; ++c) {
      const LibcCall& call = calls[c];
      for (uint32_t ai = 0; ai < call.arg_count; ++ai) {
        const LibcCallArg& arg = call.args[ai];
        if (arg.index >= MAX_LIBC_SPEC_ARGS || call.spec[arg.index] == LIBC_NONE) continue;
        AVec<uint32_t> inner_pos;
        for (uint32_t p = 0; p < positions.len; ++p) {
          if (positions[p] >= arg.start && positions[p] < arg.end && !has_u32(covered, positions[p])) {
            inner_pos.push(a, positions[p]);
          }
        }
        if (inner_pos.len != 1) continue;
        AVec<Term> off;
        if (decompose_addr_expr(a, arg.text, X, off)) {
          if (call.spec[arg.index] == LIBC_CHAR) st.libc_char_count++;
          else st.libc_void_count++;
          if (off.len > 0) {
            st.has_non_zero_offset = true;
            st.offsets.push(a, {off.data, off.len, {nullptr, 0}, OFF_LIBC});
          }
          add_unique_u32(a, covered, inner_pos[0]);
        }
      }
    }

    // 2b. Single-role POSIX pthread_mutex_lock/unlock/init/destroy first argument
    if (code.find_c("pthread_mutex_") >= 0) {
      static const char* kMutexFns[4] = {
          "pthread_mutex_lock", "pthread_mutex_unlock",
          "pthread_mutex_init", "pthread_mutex_destroy"
      };
      for (uint32_t fi = 0u; fi < 4u; ++fi) {
        int32_t fn_pos = code.find_c(kMutexFns[fi]);
        if (fn_pos < 0) continue;
        if (fn_pos > 0 && is_ident_char(code.p[fn_pos - 1])) continue;
        uint32_t p = static_cast<uint32_t>(fn_pos);
        while (p < code.n && is_ident_char(code.p[p])) ++p;
        if (!code.slice(static_cast<uint32_t>(fn_pos), p).eq_c(kMutexFns[fi])) continue;
        while (p < code.n && is_ws(code.p[p])) ++p;
        if (p >= code.n || code.p[p] != '(') continue;
        int32_t cl = match_paren(code, p);
        if (cl <= static_cast<int32_t>(p)) continue;
        // First argument span [a_start, a_end)
        uint32_t a_start = p + 1u;
        uint32_t a_end = static_cast<uint32_t>(cl);
        int32_t dp = 0;
        for (uint32_t k = a_start; k < static_cast<uint32_t>(cl); ++k) {
          if (code.p[k] == '(') ++dp;
          else if (code.p[k] == ')') --dp;
          else if (code.p[k] == ',' && dp == 0) { a_end = k; break; }
        }
        AVec<uint32_t> inner_pos;
        for (uint32_t pi = 0u; pi < positions.len; ++pi) {
          if (positions[pi] >= a_start && positions[pi] < a_end && !has_u32(covered, positions[pi])) {
            inner_pos.push(a, positions[pi]);
          }
        }
        if (inner_pos.len != 1u) continue;
        Str a0 = code.slice(a_start, a_end).trim();
        // Strip optional `(pthread_mutex_t *)` / `(void *)` / `(uintptr_t)` cast prefix
        if (a0.starts_with_c("(pthread_mutex_t *)")) a0 = a0.slice(19u, a0.n).trim();
        else if (a0.starts_with_c("(pthread_mutex_t*)")) a0 = a0.slice(18u, a0.n).trim();
        else if (a0.starts_with_c("(void *)")) a0 = a0.slice(8u, a0.n).trim();
        a0 = unwrap_u64_cast(a0);
        if (strip_outer_parens(a0).eq(X)) {
          add_str_count(a, st.cast_types, str_c("pthread_mutex_t"));
          add_unique_u32(a, covered, inner_pos[0]);
        }
      }
    }

    // 2c. Read-only POSIX perror(const char *) first argument
    if (code.find_c("perror") >= 0) {
      int32_t fn_pos = code.find_c("perror");
      if (fn_pos >= 0 && (fn_pos == 0 || !is_ident_char(code.p[fn_pos - 1]))) {
        uint32_t p = static_cast<uint32_t>(fn_pos);
        while (p < code.n && is_ident_char(code.p[p])) ++p;
        if (code.slice(static_cast<uint32_t>(fn_pos), p).eq_c("perror")) {
          while (p < code.n && is_ws(code.p[p])) ++p;
          if (p < code.n && code.p[p] == '(') {
            int32_t cl = match_paren(code, p);
            if (cl > static_cast<int32_t>(p)) {
              uint32_t a_start = p + 1u;
              uint32_t a_end = static_cast<uint32_t>(cl);
              AVec<uint32_t> inner_pos;
              for (uint32_t pi = 0u; pi < positions.len; ++pi) {
                if (positions[pi] >= a_start && positions[pi] < a_end && !has_u32(covered, positions[pi])) {
                  inner_pos.push(a, positions[pi]);
                }
              }
              if (inner_pos.len == 1u) {
                Str a0 = code.slice(a_start, a_end).trim();
                if (a0.starts_with_c("(const char *)")) a0 = a0.slice(14u, a0.n).trim();
                else if (a0.starts_with_c("(const char*)")) a0 = a0.slice(13u, a0.n).trim();
                else if (a0.starts_with_c("(char *)")) a0 = a0.slice(8u, a0.n).trim();
                else if (a0.starts_with_c("(char*)")) a0 = a0.slice(7u, a0.n).trim();
                a0 = unwrap_u64_cast(a0);
                if (strip_outer_parens(a0).eq(X)) {
                  st.libc_char_count++;
                  add_unique_u32(a, covered, inner_pos[0]);
                }
              }
            }
          }
        }
      }
    }

    if (is_other_decl) {
      if (covered.len != positions.len) {
        ctx.disqualified[ci] = 1;
        return;
      }
      continue;
    }

    // 3. Step statement
    char step_op = 0;
    Str step_rhs;
    if (match_step_stmt(code, X, step_op, step_rhs)) {
      AVec<Term> rhs_terms;
      if (split_additive_terms(a, step_rhs, rhs_terms) && !contains_ident(step_rhs, X)) {
        st.has_step = true;
        st.has_non_zero_offset = true;
        st.offsets.push(a, {rhs_terms.data, rhs_terms.len, {nullptr, 0}, OFF_STEP});
        add_unique_u32(a, covered, 0u);
      }
    } else if (match_inc_dec_stmt(code, X) && positions.len == 1) {
      Term* one = a.alloc_n<Term>(1);
      if (one) {
        one[0] = {'+', str_c("1")};
        st.has_step = true;
        st.has_non_zero_offset = true;
        st.offsets.push(a, {one, 1, {nullptr, 0}, OFF_STEP});
        add_unique_u32(a, covered, positions[0]);
      }
    }

    // 4. Assignment to X
    Str asg_rhs;
    if (match_assign_stmt(code, X, asg_rhs)) {
      PtrSource src;
      bool simple_src = is_simple_pointer_source_rhs(a, asg_rhs, ctx.existing_ptrs, ctx.candidates, src);
      if (!simple_src && is_ext_ptr_source_an(a, asg_rhs, src)) {
        simple_src = true;
      }
      if (!simple_src && is_reexec_i64_param_ident(ctx, asg_rhs)) {
        simple_src = true;
        src.kind = PSRC_NONE;
      }
      if (simple_src) {
        add_unique_u32(a, covered, 0u);
        if (src.kind == PSRC_COPY) {
          if (src.base.eq(X)) {
            AVec<uint32_t> rhs_pos;
            for (uint32_t p = 0; p < positions.len; ++p) {
              if (positions[p] > 0) rhs_pos.push(a, positions[p]);
            }
            if (rhs_pos.len == 1) {
              add_unique_u32(a, covered, rhs_pos[0]);
              if (src.offset_count > 0) {
                st.has_non_zero_offset = true;
                st.offsets.push(a, {src.offset_terms, src.offset_count, {nullptr, 0}, OFF_COPY});
              }
            }
          } else {
            int32_t bi = find_candidate(ctx.candidates, src.base);
            if (bi >= 0) {
              add_unique_u32(a, st.links, static_cast<uint32_t>(bi));
              add_unique_u32(a, ctx.infos[bi].links, ci);
              add_unique_u32(a, ctx.infos[bi].disq_back_links, ci);
              if (src.offset_count > 0) {
                st.has_non_zero_offset = true;
                st.offsets.push(a, {src.offset_terms, src.offset_count, {nullptr, 0}, OFF_COPY});
              }
            } else {
              int32_t ex = find_existing_ptr(ctx.existing_ptrs, src.base);
              if (ex >= 0) {
                add_unique_str(a, st.existing_links, ctx.existing_ptrs[ex].elem);
                if (src.offset_count > 0 && (cand.is_param || elem_size_of(ctx.existing_ptrs[ex].elem) != 1u)) {
                  st.has_non_zero_offset = true;
                  st.offsets.push(a, {src.offset_terms, src.offset_count, {nullptr, 0}, OFF_COPY});
                }
              }
            }
          }
        } else if (src.kind == PSRC_CHARRET) {
          st.libc_char_count++;
        } else if (src.kind == PSRC_ALLOC && is_reexecutable(ctx)) {
          st.libc_void_count++;
        } else if (src.kind == PSRC_MEMLOAD) {
          st.has_mem_load_assign = true;
        }
      }
    }

    // 5. Copy from X to another candidate Y
    Str copy_lhs, copy_rhs;
    if (match_any_assign_stmt(code, copy_lhs, copy_rhs) && !copy_lhs.eq(X)) {
      int32_t yi = find_candidate(ctx.candidates, copy_lhs);
      if (yi >= 0) {
        int32_t eq_pos = code.find_char('=');
        uint32_t rhs_start = static_cast<uint32_t>(eq_pos + 1);
        AVec<uint32_t> rhs_pos;
        for (uint32_t p = 0; p < positions.len; ++p) {
          if (positions[p] >= rhs_start && !has_u32(covered, positions[p])) rhs_pos.push(a, positions[p]);
        }
        if (rhs_pos.len == 1) {
          AVec<Term> off;
          if (decompose_addr_expr(a, copy_rhs, X, off)) {
            add_unique_u32(a, st.links, static_cast<uint32_t>(yi));
            add_unique_u32(a, ctx.infos[yi].links, ci);
            add_unique_u32(a, st.disq_back_links, static_cast<uint32_t>(yi));
            if (off.len > 0) {
              st.has_non_zero_offset = true;
              st.offsets.push(a, {off.data, off.len, {nullptr, 0}, OFF_COPY});
            }
            add_unique_u32(a, covered, rhs_pos[0]);
          }
        }
      }
    }

    // 6. Null and MAP_FAILED comparisons
    {
      AVec<uint32_t> nc_pos;
      collect_null_and_cond_matches(a, code, X, nc_pos, true);
      for (uint32_t p = 0; p < nc_pos.len; ++p) add_unique_u32(a, covered, nc_pos[p]);
    }

    // 7. Pointer-to-pointer comparisons
    {
      AVec<uint32_t> cmp_at;
      AVec<Str> cmp_other;
      collect_ptr_cmp_matches(a, code, X, cmp_at, cmp_other);
      for (uint32_t k = 0; k < cmp_at.len; ++k) {
        Str other = cmp_other[k];
        if (other.eq(X)) continue;
        int32_t oi = find_candidate(ctx.candidates, other);
        int32_t oe = (oi < 0) ? find_existing_ptr(ctx.existing_ptrs, other) : -1;
        if (oi >= 0 || oe >= 0) {
          add_unique_u32(a, covered, cmp_at[k]);
          if (oi >= 0) {
            add_unique_u32(a, st.links, static_cast<uint32_t>(oi));
            add_unique_u32(a, ctx.infos[oi].links, ci);
            add_unique_u32(a, st.disq_back_links, static_cast<uint32_t>(oi));
            add_unique_u32(a, ctx.infos[oi].disq_back_links, ci);
          } else {
            add_unique_str(a, st.existing_links, ctx.existing_ptrs[oe].elem);
          }
        }
      }
    }

    // 7b. Byte-pointer subtraction
    if (code.find_char('-') >= 0) {
      AVec<uint32_t> sub_at;
      AVec<Str> sub_other;
      collect_ptr_sub_matches(a, code, X, sub_at, sub_other);
      for (uint32_t k = 0; k < sub_at.len; ++k) {
        Str other = sub_other[k];
        if (other.eq(X)) continue;
        int32_t oi = find_candidate(ctx.candidates, other);
        if (oi >= 0 && !has_u32(covered, sub_at[k])) {
          add_unique_u32(a, covered, sub_at[k]);
          st.has_byte_sub = true;
          add_unique_u32(a, st.links, static_cast<uint32_t>(oi));
          add_unique_u32(a, ctx.infos[oi].links, ci);
          add_unique_u32(a, st.disq_back_links, static_cast<uint32_t>(oi));
          add_unique_u32(a, ctx.infos[oi].disq_back_links, ci);
        }
      }
      if (code.find_c("str") >= 0 || code.find_c("mem") >= 0 || code.find_c("stp") >= 0) {
        AVec<uint32_t> cs_at;
        collect_char_call_sub_matches(a, code, X, cs_at);
        for (uint32_t k = 0; k < cs_at.len; ++k) {
          if (!has_u32(covered, cs_at[k])) {
            add_unique_u32(a, covered, cs_at[k]);
            st.has_byte_sub = true;
            st.libc_char_count++;
          }
        }
      }
    }

    // 8. Return `return X;`
    Str ret_id;
    if (match_return_ident(code, ret_id) && ret_id.eq(X)) {
      st.has_return = true;
      int32_t at = -1;
      for (uint32_t p = 0; p + X.n <= code.n; ++p) {
        if (bytes_eq(code.p + p, X.p, X.n)) { at = static_cast<int32_t>(p); break; }
      }
      if (at >= 0) add_unique_u32(a, covered, static_cast<uint32_t>(at));
    }

    // 8b. Store into 64-bit memory slot
    Str ms_lhs, ms_rhs;
    if (match_mem_store_stmt(code, ms_lhs, ms_rhs) && ms_rhs.eq(X)) {
      bool is_64_slot = ms_lhs.starts_with_c("*(");
      if (!is_64_slot) {
        uint32_t p = (ms_lhs.n > 0 && ms_lhs.p[0] == '*') ? 1u : 0u;
        uint32_t s0 = p;
        while (p < ms_lhs.n && is_ident_char(ms_lhs.p[p])) ++p;
        int32_t ex = find_existing_ptr(ctx.existing_ptrs, ms_lhs.slice(s0, p));
        if (ex >= 0 && elem_size_of(ctx.existing_ptrs[ex].elem) == 8u) is_64_slot = true;
      }
      if (is_64_slot) {
        int32_t eq_pos = code.find_char('=');
        AVec<uint32_t> rhs_pos;
        for (uint32_t p = 0; p < positions.len; ++p) {
          if (static_cast<int32_t>(positions[p]) > eq_pos && !has_u32(covered, positions[p])) {
            rhs_pos.push(a, positions[p]);
          }
        }
        if (rhs_pos.len == 1) add_unique_u32(a, covered, rhs_pos[0]);
      }
    }

    // 9. Recursive call passing X at its own param slot
    if (cand.is_param && contains_sub(code, rec_call_str)) {
      uint32_t from = 0;
      for (;;) {
        int32_t at_i = -1;
        for (uint32_t p = from; p + rec_call_str.n <= code.n; ++p) {
          if (bytes_eq(code.p + p, rec_call_str.p, rec_call_str.n)) { at_i = static_cast<int32_t>(p); break; }
        }
        if (at_i < 0) break;
        uint32_t at = static_cast<uint32_t>(at_i);
        from = at + 1;
        if (at > 0 && is_ident_char(code.p[at - 1])) continue;
        uint32_t open = at + ctx.sig.name.n;
        int32_t close_i = match_paren(code, open);
        if (close_i < 0) break;
        Str arg_str = code.slice(open + 1, static_cast<uint32_t>(close_i));
        AVec<Str> args;
        split_top(a, arg_str, ',', args);
        if (cand.param_index >= 0 && static_cast<uint32_t>(cand.param_index) < args.len) {
          Str raw_arg = args[cand.param_index];
          Str trimmed_arg = raw_arg.trim();
          uint32_t off_pos = open + 1;
          for (int32_t k = 0; k < cand.param_index; ++k) off_pos += args[k].n + 1;
          uint32_t arg_end = off_pos + raw_arg.n;
          AVec<uint32_t> inner_pos;
          for (uint32_t p = 0; p < positions.len; ++p) {
            if (positions[p] >= off_pos && positions[p] < arg_end && !has_u32(covered, positions[p])) {
              inner_pos.push(a, positions[p]);
            }
          }
          if (inner_pos.len == 1) {
            if (trimmed_arg.eq(X)) {
              add_unique_u32(a, covered, inner_pos[0]);
            } else {
              AVec<Term> off;
              if (decompose_addr_expr(a, trimmed_arg, X, off)) {
                if (off.len > 0) {
                  st.has_non_zero_offset = true;
                  st.offsets.push(a, {off.data, off.len, {nullptr, 0}, OFF_COPY});
                }
                add_unique_u32(a, covered, inner_pos[0]);
              }
            }
          }
        }
      }
    }

    if (covered.len != positions.len) {
      ctx.disqualified[ci] = 1;
      return;
    }
  }
}

// Returns true if `dst` actually uses a value copied from `src` in a non-NULL-check way
// (or before `dst` is overwritten on all paths). If `dst` only performs `== 0` / `!= 0` NULL
// checks on `src` and is then overwritten, disqualifying `dst` must NOT back-disqualify `src`.
static bool dst_uses_src_before_overwrite(GlobalCtx& ctx, uint32_t src_ci, uint32_t dst_ci) {
  VolatileArena& a = *ctx.a;
  const Candidate& dst_c = ctx.candidates[dst_ci];
  Str src_X = ctx.candidates[src_ci].name;
  Str dst_X = dst_c.name;

  // Unstructured CFG (goto / labels / switch cases) can jump around overwrites: stay conservative.
  for (uint32_t bi = 0u; bi < ctx.body_count; ++bi) {
    uint32_t idx = ctx.body_indices[bi];
    if (static_cast<int32_t>(idx) == dst_c.decl_idx) continue;
    Str code = ctx.codes[idx].trim();
    if ((code.starts_with_c("goto") && code.n > 4u && is_ws(code.p[4])) || code.ends_with_c(":")) {
      return true;
    }
  }

  bool holds_src = (dst_c.decl_idx >= 0 && dst_c.has_init && contains_ident(dst_c.init, src_X));

  struct BranchFrame {
    uint32_t depth;
    bool     entry_holds;
    bool     then_end_holds;
    bool     in_else;
    bool     braceless;
    bool     body_done;
  };
  struct LoopFrame {
    uint32_t depth;
    bool     entry_holds;
    bool     always_enters;
    bool     braceless;
    bool     saw_src_assign;
    bool     saw_dst_non_null_use;
    bool     saw_break_while_holding;
  };
  BranchFrame frames[16]{};
  LoopFrame lframes[16]{};
  uint32_t nf = 0u;
  uint32_t nl = 0u;
  uint32_t brace_depth = 0u;

  auto has_non_null_use = [&](Str code) -> bool {
    if (!contains_ident(code, dst_X)) return false;
    AVec<uint32_t> pos, nc_pos;
    find_ident_positions(a, code, dst_X, pos);
    collect_null_and_cond_matches(a, code, dst_X, nc_pos, true);
    return nc_pos.len < pos.len;
  };

  auto mark_loop_non_null_use = [&]() {
    for (uint32_t li = 0u; li < nl; ++li) {
      lframes[li].saw_dst_non_null_use = true;
    }
  };

  auto pop_done_braceless = [&](bool next_is_else) {
    while (nf > 0u && frames[nf - 1u].braceless && frames[nf - 1u].body_done &&
           brace_depth == frames[nf - 1u].depth) {
      if (next_is_else && !frames[nf - 1u].in_else) break;
      holds_src = holds_src || (frames[nf - 1u].in_else ? frames[nf - 1u].then_end_holds
                                                        : frames[nf - 1u].entry_holds);
      --nf;
    }
    while (nl > 0u && lframes[nl - 1u].braceless && brace_depth == lframes[nl - 1u].depth) {
      const LoopFrame& lf = lframes[nl - 1u];
      if (lf.saw_src_assign && lf.saw_dst_non_null_use) holds_src = true;
      else holds_src = holds_src || lf.saw_src_assign || lf.saw_break_while_holding ||
                       (!lf.always_enters && lf.entry_holds);
      --nl;
    }
  };

  auto finish_braceless_stmt = [&]() {
    if (nf > 0u && frames[nf - 1u].braceless && !frames[nf - 1u].body_done &&
        brace_depth == frames[nf - 1u].depth) {
      frames[nf - 1u].body_done = true;
    }
    while (nl > 0u && lframes[nl - 1u].braceless && brace_depth == lframes[nl - 1u].depth) {
      const LoopFrame& lf = lframes[nl - 1u];
      if (lf.saw_src_assign && lf.saw_dst_non_null_use) holds_src = true;
      else holds_src = holds_src || lf.saw_src_assign || lf.saw_break_while_holding ||
                       (!lf.always_enters && lf.entry_holds);
      --nl;
    }
  };

  for (uint32_t bi = 0u; bi < ctx.body_count; ++bi) {
    uint32_t idx = ctx.body_indices[bi];
    if (static_cast<int32_t>(idx) == dst_c.decl_idx) continue;
    Str code = ctx.codes[idx].trim();
    if (code.empty()) continue;

    bool starts_else = (code.starts_with_c("else") && (code.n == 4u || is_ws(code.p[4]) || code.p[4] == '{')) ||
                       code.starts_with_c("} else");
    pop_done_braceless(starts_else);

    if (code.p[0] == '}' && brace_depth > 0u) {
      --brace_depth;
      while (nl > 0u && brace_depth <= lframes[nl - 1u].depth) {
        const LoopFrame& lf = lframes[nl - 1u];
        if (lf.saw_src_assign && lf.saw_dst_non_null_use) return true;
        holds_src = holds_src || lf.saw_src_assign || lf.saw_break_while_holding ||
                    (!lf.always_enters && lf.entry_holds);
        --nl;
      }
      while (nf > 0u && brace_depth <= frames[nf - 1u].depth) {
        if (code.starts_with_c("} else") && !frames[nf - 1u].in_else && brace_depth == frames[nf - 1u].depth) {
          frames[nf - 1u].then_end_holds = holds_src;
          frames[nf - 1u].in_else = true;
          frames[nf - 1u].braceless = !code.ends_with_c("{");
          frames[nf - 1u].body_done = false;
          holds_src = frames[nf - 1u].entry_holds;
          if (code.ends_with_c("{")) ++brace_depth;
          break;
        }
        holds_src = holds_src || (frames[nf - 1u].in_else ? frames[nf - 1u].then_end_holds
                                                          : frames[nf - 1u].entry_holds);
        --nf;
      }
      if (code.starts_with_c("} while")) {
        if (has_non_null_use(code)) {
          if (holds_src) return true;
          mark_loop_non_null_use();
        }
        continue;
      }
      if (code.starts_with_c("} else") || code.eq_c("}")) continue;
    }

    if (code.starts_with_c("else") && (code.n == 4u || is_ws(code.p[4]) || code.p[4] == '{')) {
      if (nf > 0u && !frames[nf - 1u].in_else && brace_depth == frames[nf - 1u].depth) {
        frames[nf - 1u].then_end_holds = holds_src;
        frames[nf - 1u].in_else = true;
        frames[nf - 1u].braceless = !code.ends_with_c("{");
        frames[nf - 1u].body_done = false;
        holds_src = frames[nf - 1u].entry_holds;
        if (code.ends_with_c("{")) ++brace_depth;
      }
      continue;
    }

    if (code.starts_with_c("if") && (code.n == 2u || is_ws(code.p[2]) || code.p[2] == '(')) {
      if (has_non_null_use(code)) {
        if (holds_src) return true;
        mark_loop_non_null_use();
      }
      bool has_brace = code.ends_with_c("{");
      if (nf < 16u) {
        frames[nf++] = {brace_depth, holds_src, holds_src, false, !has_brace, false};
      }
      if (has_brace) ++brace_depth;
      continue;
    }

    bool is_while = code.starts_with_c("while") && (code.n == 5u || is_ws(code.p[5]) || code.p[5] == '(');
    bool is_for = code.starts_with_c("for") && (code.n == 3u || is_ws(code.p[3]) || code.p[3] == '(');
    bool is_do = code.starts_with_c("do") && (code.n == 2u || is_ws(code.p[2]) || code.p[2] == '{');
    if (is_while || is_for || is_do) {
      if (has_non_null_use(code)) {
        if (holds_src) return true;
        mark_loop_non_null_use();
      }
      bool has_brace = code.ends_with_c("{");
      bool always_enters = is_do || code.starts_with_c("while ( 1 )") || code.starts_with_c("while (1)") ||
                           code.starts_with_c("while(1)");
      if (nl < 16u) {
        lframes[nl++] = {brace_depth, holds_src, always_enters, !has_brace, false, false, false};
      }
      if (has_brace) ++brace_depth;
      continue;
    }

    if (code.starts_with_c("switch") && (code.n == 6u || is_ws(code.p[6]) || code.p[6] == '(')) {
      if (has_non_null_use(code)) {
        if (holds_src) return true;
        mark_loop_non_null_use();
      }
      if (code.ends_with_c("{")) ++brace_depth;
      continue;
    }

    if (code.eq_c("break;") && nl > 0u && holds_src) {
      lframes[nl - 1u].saw_break_while_holding = true;
    }

    Str asg_rhs;
    if (match_assign_stmt(code, dst_X, asg_rhs)) {
      if (contains_ident(asg_rhs, src_X)) {
        holds_src = true;
        for (uint32_t li = 0u; li < nl; ++li) {
          lframes[li].saw_src_assign = true;
          if (lframes[li].saw_dst_non_null_use) return true;
        }
      } else if (contains_ident(asg_rhs, dst_X)) {
        if (holds_src) return true;
        mark_loop_non_null_use();
        holds_src = false;
      } else {
        holds_src = false;
      }
      finish_braceless_stmt();
      continue;
    }

    if (has_non_null_use(code)) {
      if (holds_src) return true;
      mark_loop_non_null_use();
    }
    if (code.ends_with_c("{")) ++brace_depth;
    else finish_braceless_stmt();
  }
  return false;
}

void run_candidate_analysis(GlobalCtx& ctx) {
  for (uint32_t i = 0; i < ctx.candidates.len; ++i) {
    if (!ctx.disqualified[i]) analyze_one_candidate(ctx, i);
  }
  bool changed = true;
  while (changed) {
    changed = false;
    for (uint32_t i = 0; i < ctx.candidates.len; ++i) {
      if (ctx.disqualified[i]) continue;
      const AVec<uint32_t>& bl = ctx.infos[i].disq_back_links;
      for (uint32_t j = 0; j < bl.len; ++j) {
        if (ctx.disqualified[bl[j]] && dst_uses_src_before_overwrite(ctx, i, bl[j])) {
          ctx.disqualified[i] = 1;
          changed = true;
          break;
        }
      }
    }
  }
}

// ── Phase B: Connected-component type selection & promotion ────────────

static void sort_str_counts_desc(AVec<StrCount>& v) {
  // Insertion sort (stable, matching JS Array.prototype.sort)
  for (uint32_t i = 1; i < v.len; ++i) {
    StrCount key = v[i];
    uint32_t j = i;
    while (j > 0 && v[j - 1].count < key.count) {
      v[j] = v[j - 1];
      --j;
    }
    v[j] = key;
  }
}

static uint64_t parse_sizeof_elem_an(VolatileArena& a, Str expr) {
  Str t = strip_outer_parens(expr);
  if (!t.starts_with_c("sizeof")) return 0ULL;
  uint32_t p = 6u;
  while (p < t.n && is_ws(t.p[p])) ++p;
  if (p >= t.n || t.p[p] != '(') return 0ULL;
  int32_t cl = match_paren(t, p);
  if (cl < 0 || static_cast<uint32_t>(cl) + 1u != t.n) return 0ULL;
  Str inner = t.slice(p + 1u, static_cast<uint32_t>(cl)).trim();
  if (inner.empty() || inner.p[inner.n - 1u] == '*') return 0ULL;
  return elem_size_of(elem_type(a, inner));
}

static bool is_safe_scaled_var_type_an(Str vt) {
  if (vt.empty()) return false;
  if (is_int64_type(vt)) return true;
  return vt.eq_c("int") || vt.eq_c("int32_t") || vt.eq_c("int32") || vt.eq_c("__int32") ||
         vt.eq_c("signed") || vt.eq_c("signed int") ||
         vt.eq_c("long") || vt.eq_c("long long") || vt.eq_c("unsigned long") ||
         vt.eq_c("unsigned long long") || vt.eq_c("size_t") || vt.eq_c("ptrdiff_t") ||
         vt.eq_c("ssize_t");
}

static bool is_any_int_var_type_an(Str vt) {
  if (is_safe_scaled_var_type_an(vt)) return true;
  return vt.eq_c("uint32_t") || vt.eq_c("uint32") || vt.eq_c("unsigned int") || vt.eq_c("unsigned") ||
         vt.eq_c("_DWORD") || vt.eq_c("uint16_t") || vt.eq_c("uint16") || vt.eq_c("unsigned short") ||
         vt.eq_c("short") || vt.eq_c("int16_t") || vt.eq_c("int16") ||
         vt.eq_c("uint8_t") || vt.eq_c("uint8") || vt.eq_c("unsigned char") ||
         vt.eq_c("int8_t") || vt.eq_c("int8") || vt.eq_c("signed char") || vt.eq_c("char");
}

static bool is_safe_scaled_idx_an(Str expr, const AVec<VarTypeEntry>& var_types,
                                  bool allow_u32_with_64_scale = false, int depth = 0) {
  if (depth > 8) return false;
  Str t = strip_outer_parens(expr);
  if (t.empty()) return false;
  bool has_safe_cast = false;
  while (t.n >= 5u && t.p[0] == '(') {
    int32_t cl = match_paren(t, 0);
    if (cl < 2 || static_cast<uint32_t>(cl) + 1u >= t.n) break;
    Str cty = t.slice(1u, static_cast<uint32_t>(cl)).trim();
    bool ok_cty = (cty.eq_c("int64_t") || cty.eq_c("uint64_t") || cty.eq_c("uint64") ||
                   cty.eq_c("size_t") || cty.eq_c("uintptr_t") || cty.eq_c("ptrdiff_t") ||
                   cty.eq_c("long") || cty.eq_c("long long") || cty.eq_c("unsigned long") ||
                   cty.eq_c("unsigned long long") || cty.eq_c("int") || cty.eq_c("int32_t"));
    if (!ok_cty && allow_u32_with_64_scale) {
      ok_cty = is_any_int_var_type_an(cty);
    }
    if (!ok_cty) return false;
    has_safe_cast = true;
    t = strip_outer_parens(t.slice(static_cast<uint32_t>(cl) + 1u, t.n));
  }
  if (t.empty()) return false;
  if (is_ident_start(t.p[0])) {
    uint32_t p = 1u;
    while (p < t.n && is_ident_char(t.p[p])) ++p;
    if (p == t.n) {
      if (has_safe_cast) return true;
      for (uint32_t i = 0; i < var_types.len; ++i) {
        if (var_types[i].name.eq(t)) {
          return allow_u32_with_64_scale
                     ? is_any_int_var_type_an(var_types[i].type)
                     : is_safe_scaled_var_type_an(var_types[i].type);
        }
      }
      return false;
    }
  }
  if (!allow_u32_with_64_scale) return false;
  if (depth > 0) {
    uint64_t lit = 0ULL;
    if (parse_int_literal(t, lit)) return true;
  }
  // Reject calls, derefs, subscripts, member access, side effects, strings, ternary, comparisons
  for (uint32_t i = 0u; i < t.n; ++i) {
    char c = t.p[i];
    if (c == '[' || c == ']' || c == '.' || c == '?' || c == ':' || c == ',' ||
        c == '"' || c == '\'' || c == '=' || c == '!') return false;
    if (c == '(' && i > 0u) {
      uint32_t q = i;
      while (q > 0u && is_ws(t.p[q - 1u])) --q;
      if (q > 0u && is_ident_char(t.p[q - 1u])) return false;
    }
    if (c == '+' && i + 1u < t.n && t.p[i + 1u] == '+') return false;
    if (c == '-' && i + 1u < t.n && (t.p[i + 1u] == '-' || t.p[i + 1u] == '>')) return false;
  }
  // Split lowest-precedence top-level binary integer op: |, ^, &, << / >>, + / -, * / / %
  auto split_lowest = [&](const char* op1, const char* op2, Str& ol, Str& orhs) -> bool {
    int32_t dp = 0;
    int32_t found = -1;
    uint32_t flen = 0u;
    for (uint32_t i = 0u; i < t.n; ++i) {
      char c = t.p[i];
      if (c == '(') { ++dp; continue; }
      if (c == ')') { --dp; continue; }
      if (dp != 0) continue;
      if (i == 0u) continue;
      uint32_t q = i;
      while (q > 0u && is_ws(t.p[q - 1u])) --q;
      if (q == 0u || (!is_ident_char(t.p[q - 1u]) && t.p[q - 1u] != ')')) continue;
      auto match_op = [&](const char* op) -> uint32_t {
        if (!op) return 0u;
        uint32_t n = 0u;
        while (op[n]) ++n;
        if (i + n > t.n || !bytes_eq(t.p + i, op, n)) return 0u;
        if (n == 1u && i + 1u < t.n && t.p[i + 1u] == op[0]) return 0u;
        return n;
      };
      uint32_t l1 = match_op(op1);
      uint32_t l2 = l1 ? 0u : match_op(op2);
      uint32_t ml = l1 ? l1 : l2;
      if (ml > 0u) { found = static_cast<int32_t>(i); flen = ml; i += ml - 1u; }
    }
    if (found <= 0) return false;
    ol = t.slice(0u, static_cast<uint32_t>(found)).trim();
    orhs = t.slice(static_cast<uint32_t>(found) + flen, t.n).trim();
    return ol.n > 0u && orhs.n > 0u;
  };
  Str bl, br;
  if (split_lowest("|", nullptr, bl, br) || split_lowest("^", nullptr, bl, br) ||
      split_lowest("&", nullptr, bl, br) || split_lowest("<<", ">>", bl, br) ||
      split_lowest("+", "-", bl, br) || split_lowest("*", "/", bl, br) ||
      split_lowest("%", nullptr, bl, br)) {
    return is_safe_scaled_idx_an(bl, var_types, true, depth + 1) &&
           is_safe_scaled_idx_an(br, var_types, true, depth + 1);
  }
  if ((t.p[0] == '-' || t.p[0] == '+' || t.p[0] == '~') && t.n > 1u) {
    return is_safe_scaled_idx_an(t.slice(1u, t.n), var_types, true, depth + 1);
  }
  return false;
}

static bool has_lower_prec_than_mul_an(Str s) {
  int depth = 0;
  for (uint32_t i = 0; i < s.n; ++i) {
    char c = s.p[i];
    if (c == '(' || c == '[') { ++depth; continue; }
    if (c == ')' || c == ']') { --depth; continue; }
    if (depth != 0) continue;
    if (c == '?' || c == ':' || c == ',' || c == '&' || c == '|' || c == '^' ||
        c == '<' || c == '>' || c == '=') return true;
    if ((c == '+' || c == '-') && i > 0) {
      uint32_t q = i;
      while (q > 0 && is_ws(s.p[q - 1])) --q;
      if (q > 0 && (is_ident_char(s.p[q - 1]) || s.p[q - 1] == ')' || s.p[q - 1] == ']')) return true;
    }
  }
  return false;
}

static bool divide_scaled_term_an(VolatileArena& a, Str raw_term, uint64_t D,
                                  const AVec<VarTypeEntry>& var_types, Str& out_expr, bool& out_is_zero) {
  if (divide_term_by_size(a, raw_term, D, var_types, out_expr, out_is_zero)) return true;
  if (D <= 1ULL) return false;
  Str term = strip_outer_parens(raw_term);
  // 0. Standalone `sizeof(T)` (e.g. `t1 += sizeof(T);`, `*(T *)(t1 - sizeof(T))`)
  uint64_t solo_sz = parse_sizeof_elem_an(a, term);
  if (solo_sz > 0ULL && solo_sz % D == 0ULL) {
    StrBuf nb;
    nb.push_u64(a, solo_sz / D);
    out_expr = nb.view();
    out_is_zero = false;
    return true;
  }
  Str lhs, rhs;
  if (!has_lower_prec_than_mul_an(term) && split_top_binary_op(term, "*", lhs, rhs)) {
    Str l_clean = strip_outer_parens(lhs);
    Str r_clean = strip_outer_parens(rhs);
    auto emit_scaled = [&](Str idx_expr, uint64_t k, bool is64_scale) -> bool {
      if (k == 0ULL || k % D != 0ULL) return false;
      if (!is_safe_scaled_idx_an(idx_expr, var_types, is64_scale)) return false;
      Str clean_idx = strip_redundant_u64_cast(idx_expr, var_types);
      uint64_t q = k / D;
      if (q == 1ULL) {
        out_expr = clean_idx;
        out_is_zero = false;
        return true;
      }
      StrBuf sb;
      if (is_unary_expr(clean_idx)) {
        sb.push_str(a, clean_idx);
      } else {
        sb.push_ch(a, '('); sb.push_str(a, clean_idx); sb.push_ch(a, ')');
      }
      sb.push_c(a, " * ");
      sb.push_u64(a, q);
      if (is64_scale) sb.push_c(a, "ULL");
      out_expr = sb.view();
      out_is_zero = false;
      return true;
    };
    uint64_t rsz = parse_sizeof_elem_an(a, r_clean);
    if (rsz > 0ULL && emit_scaled(lhs, rsz, true)) return true;
    uint64_t lsz = parse_sizeof_elem_an(a, l_clean);
    if (lsz > 0ULL && emit_scaled(rhs, lsz, true)) return true;
    uint64_t rlit = 0ULL;
    if (parse_int_literal(r_clean, rlit) && emit_scaled(lhs, rlit, match_lit64_suffix(r_clean))) return true;
    uint64_t llit = 0ULL;
    if (parse_int_literal(l_clean, llit) && emit_scaled(rhs, llit, match_lit64_suffix(l_clean))) return true;
  }
  if (split_top_binary_op(term, "<<", lhs, rhs)) {
    uint64_t sh = 0ULL;
    if (parse_int_literal(strip_outer_parens(rhs), sh) && sh > 0ULL && sh < 64ULL &&
        (1ULL << sh) == D && is_safe_scaled_idx_an(lhs, var_types, false)) {
      out_expr = strip_outer_parens(lhs); out_is_zero = false; return true;
    }
  }
  return false;
}

static bool divide_scaled_offsets_an(VolatileArena& a, const Term* terms, uint32_t count, uint64_t D,
                                     const AVec<VarTypeEntry>& var_types, DividedOffsets& out) {
  if (divide_offsets_by_size(a, terms, count, D, var_types, out)) return true;
  if (D <= 1ULL || count == 0u) return false;
  for (uint32_t i = 0; i < count; ++i) {
    Str ex;
    bool iz = false;
    if (!divide_scaled_term_an(a, terms[i].expr, D, var_types, ex, iz)) return false;
  }
  return true;
}

static bool has_scaled_index_deref_an(VolatileArena& a, const CandInfo& st, uint64_t elem_sz,
                                      const AVec<VarTypeEntry>& var_types) {
  if (elem_sz <= 1ULL || st.has_byte_sub) return false;
  for (uint32_t oi = 0; oi < st.offsets.len; ++oi) {
    const OffsetEntry& off = st.offsets[oi];
    if (off.kind != OFF_DEREF || off.term_count == 0u) continue;
    if (elem_size_of(off.deref_elem) != elem_sz) continue;
    for (uint32_t ti = 0; ti < off.term_count; ++ti) {
      uint64_t lit = 0ULL;
      if (parse_int_literal(strip_outer_parens(off.terms[ti].expr), lit)) continue;
      Str ex;
      bool iz = false;
      if (divide_scaled_term_an(a, off.terms[ti].expr, elem_sz, var_types, ex, iz) && !iz) {
        return true;
      }
    }
  }
  return false;
}

void run_component_promotion(GlobalCtx& ctx) {
  VolatileArena& a = *ctx.a;
  uint32_t nc = ctx.candidates.len;
  if (nc == 0) return;
  uint8_t* visited = a.alloc_zero<uint8_t>(nc);
  uint8_t* cand_const_src = a.alloc_zero<uint8_t>(nc);
  AVec<Str>* cand_addr_elems = a.alloc_zero<AVec<Str>>(nc);
  if (!visited || !cand_const_src || !cand_addr_elems) return;
  for (uint32_t ci = 0u; ci < nc; ++ci) {
    if (ctx.disqualified[ci]) continue;
    const Candidate& c = ctx.candidates[ci];
    bool has_cs = false;
    if (c.decl_idx >= 0 && c.has_init) {
      inspect_rhs_ptr_safety_an(a, c.init, ctx.existing_ptrs, ctx.candidates, has_cs, cand_addr_elems[ci]);
    }
    for (uint32_t bi = 0u; bi < ctx.body_count; ++bi) {
      uint32_t idx = ctx.body_indices[bi];
      if (static_cast<int32_t>(idx) == c.decl_idx) continue;
      Str code = ctx.codes[idx];
      if (!contains_sub(code, c.name)) continue;
      Str asg_rhs;
      if (match_assign_stmt(code, c.name, asg_rhs)) {
        inspect_rhs_ptr_safety_an(a, asg_rhs, ctx.existing_ptrs, ctx.candidates, has_cs, cand_addr_elems[ci]);
      }
      AVec<uint32_t> cmp_at;
      AVec<Str> cmp_other;
      collect_ptr_cmp_matches(a, code, c.name, cmp_at, cmp_other);
      for (uint32_t k = 0u; k < cmp_other.len; ++k) {
        int32_t oe = find_existing_ptr(ctx.existing_ptrs, cmp_other[k]);
        if (oe >= 0 && ctx.existing_ptrs[oe].is_const) has_cs = true;
      }
    }
    if (has_cs) cand_const_src[ci] = 1u;
  }
  uint32_t comp_id = 0;

  for (uint32_t i = 0; i < nc; ++i) {
    if (ctx.disqualified[i] || visited[i]) continue;
    AVec<uint32_t> comp;
    AVec<uint32_t> queue;
    visited[i] = 1;
    queue.push(a, i);
    uint32_t qhead = 0;
    while (qhead < queue.len) {
      uint32_t cur = queue[qhead++];
      comp.push(a, cur);
      const AVec<uint32_t>& links = ctx.infos[cur].links;
      for (uint32_t k = 0; k < links.len; ++k) {
        uint32_t nxt = links[k];
        if (!ctx.disqualified[nxt] && !visited[nxt]) {
          visited[nxt] = 1;
          queue.push(a, nxt);
        }
      }
    }

    AVec<StrCount> deref_types;
    AVec<StrCount> cast_types;
    uint32_t libc_char = 0;
    uint32_t libc_void = 0;
    AVec<Str> existing_links;
    AVec<OffsetEntry> all_offsets;
    bool has_deref = false;
    bool has_step = false;
    bool has_non_zero_offset = false;
    bool has_byte_sub = false;
    bool has_return = false;
    bool comp_has_const_src = false;
    AVec<Str> comp_addr_elems;
    uint32_t total_uses = 0;

    for (uint32_t k = 0; k < comp.len; ++k) {
      uint32_t mci = comp[k];
      if (cand_const_src[mci]) comp_has_const_src = true;
      for (uint32_t j = 0u; j < cand_addr_elems[mci].len; ++j) {
        add_unique_str(a, comp_addr_elems, cand_addr_elems[mci][j]);
      }
      const CandInfo& st = ctx.infos[mci];
      total_uses += st.total_uses;
      if (st.has_deref) has_deref = true;
      if (st.has_step) has_step = true;
      if (st.has_non_zero_offset) has_non_zero_offset = true;
      if (st.has_byte_sub) has_byte_sub = true;
      if (st.has_return) has_return = true;
      libc_char += st.libc_char_count;
      libc_void += st.libc_void_count;
      for (uint32_t j = 0; j < st.deref_types.len; ++j) add_str_count(a, deref_types, st.deref_types[j].key, st.deref_types[j].count);
      for (uint32_t j = 0; j < st.cast_types.len; ++j) add_str_count(a, cast_types, st.cast_types[j].key, st.cast_types[j].count);
      for (uint32_t j = 0; j < st.existing_links.len; ++j) add_unique_str(a, existing_links, st.existing_links[j]);
      for (uint32_t j = 0; j < st.offsets.len; ++j) all_offsets.push(a, st.offsets[j]);
    }

    bool sig_ret_is_void_ptr = is_void_ptr_ret_an(ctx.sig.ret);
    bool sig_ret_is_const_char_ptr = is_const_char_ptr_ret_an(ctx.sig.ret);
    bool has_ret_ptr_ev = has_return && (sig_ret_is_void_ptr || sig_ret_is_const_char_ptr);

    if (total_uses == 0) continue;
    if (deref_types.len == 0 && cast_types.len == 0 && libc_char == 0 && libc_void == 0 &&
        existing_links.len == 0 && !has_ret_ptr_ev) continue;

    AVec<Str> try_types;
    auto add_try = [&](Str t) {
      if (!t.empty() && !has_str(try_types, t)) try_types.push(a, t);
    };

    auto has_same_elem_in = [&](const AVec<StrCount>& sc, Str target) -> bool {
      for (uint32_t j = 0; j < sc.len; ++j) {
        if (same_elem_type(a, sc[j].key, target)) return true;
      }
      return false;
    };
    auto all_derefs_same_elem = [&](Str target) -> bool {
      for (uint32_t j = 0; j < deref_types.len; ++j) {
        if (!same_elem_type(a, deref_types[j].key, target)) return false;
      }
      return true;
    };
    sort_str_counts_desc(deref_types);
    if (existing_links.len == 1) {
      Str only = existing_links[0];
      if (elem_size_of(only) > 0 && (deref_types.len == 0 || has_str_count(deref_types, only) || all_derefs_same_elem(only))) {
        add_try(only);
      }
    }
    for (uint32_t j = 0; j < deref_types.len; ++j) add_try(deref_types[j].key);
    if (existing_links.len == 1) {
      Str only = existing_links[0];
      if (elem_size_of(only) > 0) add_try(only);
    }

    AVec<StrCount> sorted_casts;
    for (uint32_t j = 0; j < cast_types.len; ++j) {
      if (!cast_types[j].key.eq_c("void")) sorted_casts.push(a, cast_types[j]);
    }
    sort_str_counts_desc(sorted_casts);
    for (uint32_t j = 0; j < sorted_casts.len; ++j) add_try(sorted_casts[j].key);

    bool can_try_void = !comp_has_const_src &&
                        !has_deref && !has_step && !has_non_zero_offset && !has_byte_sub &&
                        !has_str_count(deref_types, str_c("_BYTE")) && !has_str_count(deref_types, str_c("char")) &&
                        !has_str_count(cast_types, str_c("char")) &&
                        (libc_void > 0 || has_str_count(cast_types, str_c("void")) || (has_return && sig_ret_is_void_ptr));
    if (can_try_void) add_try(str_c("void"));
    if (libc_char > 0) add_try(str_c("char"));

    bool has_byte_deref_or_cast = false;
    for (uint32_t j = 0; j < deref_types.len; ++j) {
      if (is_byte_elem(deref_types[j].key)) { has_byte_deref_or_cast = true; break; }
    }
    if (!has_byte_deref_or_cast) {
      for (uint32_t j = 0; j < cast_types.len; ++j) {
        if (is_byte_elem(cast_types[j].key)) { has_byte_deref_or_cast = true; break; }
      }
    }
    if (has_byte_deref_or_cast || libc_char > 0 || libc_void > 0 || has_str_count(cast_types, str_c("void"))) {
      add_try(libc_char > 0 ? str_c("char") : (has_str_count(deref_types, str_c("_BYTE")) ? str_c("_BYTE") : str_c("char")));
    }

    bool has_param_in_comp = false;
    for (uint32_t k = 0; k < comp.len; ++k) {
      if (ctx.candidates[comp[k]].is_param) { has_param_in_comp = true; break; }
    }

    // Local-only single-role `const char *` eligibility:
    // Every non-decl, non-assign, non-NULL-check use of every member in `comp`
    // is strictly a read-only string argument to strlen/strcmp/strncmp/puts/perror.
    auto is_readonly_cstr_comp = [&]() -> bool {
      if (!is_reexecutable(ctx) || has_param_in_comp) return false;
      if (has_deref || has_step || has_non_zero_offset || has_byte_sub || libc_void > 0) return false;
      if (deref_types.len != 0) return false;
      for (uint32_t j = 0; j < cast_types.len; ++j) {
        if (!cast_types[j].key.eq_c("char")) return false;
      }
      if (libc_char == 0 && !has_str_count(cast_types, str_c("char")) &&
          !(has_return && sig_ret_is_const_char_ptr)) return false;

      static const char* kRoStrFns[7] = {"strlen", "strcmp", "strncmp", "puts", "perror", "fopen", "strdup"};
      static const char* kRoFmtFns[8] = {"printf", "__printf_chk", "fprintf", "__fprintf_chk",
                                         "sprintf", "__sprintf_chk", "snprintf", "__snprintf_chk"};
      bool saw_ro_str_call = false;
      for (uint32_t k = 0; k < comp.len; ++k) {
        const Candidate& cc = ctx.candidates[comp[k]];
        Str X = cc.name;
        for (uint32_t bi = 0; bi < ctx.body_count; ++bi) {
          uint32_t idx = ctx.body_indices[bi];
          if (static_cast<int32_t>(idx) == cc.decl_idx) continue;
          Str code = ctx.codes[idx];
          if (!contains_sub(code, X)) continue;
          AVec<uint32_t> pos;
          find_ident_positions(a, code, X, pos);
          if (pos.len == 0) continue;
          if (ctx.is_decl_rec[idx]) return false;
          Str asg_rhs;
          if (match_assign_stmt(code, X, asg_rhs)) {
            if (contains_ident(asg_rhs, X)) return false;
            continue;
          }
          AVec<uint32_t> ok_pos;
          collect_null_and_cond_matches(a, code, X, ok_pos, false);
          for (uint32_t fi = 0u; fi < 7u; ++fi) {
            uint32_t search = 0u;
            while (search < code.n) {
              int32_t fp = code.find_c(kRoStrFns[fi], search);
              if (fp < 0) break;
              uint32_t ufp = static_cast<uint32_t>(fp);
              uint32_t q = ufp;
              while (q < code.n && is_ident_char(code.p[q])) ++q;
              search = q;
              if (ufp > 0u && is_ident_char(code.p[ufp - 1u])) continue;
              if (!code.slice(ufp, q).eq_c(kRoStrFns[fi])) continue;
              while (q < code.n && is_ws(code.p[q])) ++q;
              if (q >= code.n || code.p[q] != '(') continue;
              int32_t cl = match_paren(code, q);
              if (cl <= static_cast<int32_t>(q)) continue;
              uint32_t arg_idx = 0u;
              uint32_t a_st = q + 1u;
              int32_t dp = 0;
              for (uint32_t j = q + 1u; j <= static_cast<uint32_t>(cl); ++j) {
                char ch = (j < static_cast<uint32_t>(cl)) ? code.p[j] : ',';
                if (j < static_cast<uint32_t>(cl)) {
                  if (ch == '(') { ++dp; continue; }
                  if (ch == ')') { --dp; continue; }
                }
                if (dp == 0 && ch == ',') {
                  bool valid_slot = (arg_idx == 0u) ||
                                    (arg_idx == 1u && (fi == 1u || fi == 2u || fi == 5u)); // strcmp/strncmp/fopen arg 1
                  if (valid_slot) {
                    Str at = code.slice(a_st, j).trim();
                    if (at.starts_with_c("(const char *)")) at = at.slice(14u, at.n).trim();
                    else if (at.starts_with_c("(const char*)")) at = at.slice(13u, at.n).trim();
                    else if (at.starts_with_c("(char *)")) at = at.slice(8u, at.n).trim();
                    else if (at.starts_with_c("(char*)")) at = at.slice(7u, at.n).trim();
                    at = unwrap_u64_cast(at);
                    if (strip_outer_parens(at).eq(X)) {
                      for (uint32_t pi2 = 0u; pi2 < pos.len; ++pi2) {
                        if (pos[pi2] >= a_st && pos[pi2] < j) {
                          add_unique_u32(a, ok_pos, pos[pi2]);
                          saw_ro_str_call = true;
                        }
                      }
                    }
                  }
                  ++arg_idx;
                  a_st = j + 1u;
                }
              }
            }
          }
          // printf/fprintf/sprintf/snprintf %s or format string args (excluding dst arg 0 of sprintf/snprintf)
          const AVec<LibcCall>& lcalls = ctx.rec_libc[idx];
          for (uint32_t ci2 = 0u; ci2 < lcalls.len; ++ci2) {
            const LibcCall& lc = lcalls[ci2];
            bool is_fmt_fn = false;
            bool skip_arg0 = false;
            for (uint32_t k2 = 0u; k2 < 8u; ++k2) {
              if (lc.fn.eq_c(kRoFmtFns[k2])) {
                is_fmt_fn = true;
                skip_arg0 = (k2 >= 4u);
                break;
              }
            }
            if (!is_fmt_fn) continue;
            for (uint32_t ai = 0u; ai < lc.arg_count; ++ai) {
              const LibcCallArg& arg = lc.args[ai];
              if (skip_arg0 && arg.index == 0u) continue;
              if (arg.index >= MAX_LIBC_SPEC_ARGS || lc.spec[arg.index] != LIBC_CHAR) continue;
              Str at = arg.text.trim();
              if (at.starts_with_c("(const char *)")) at = at.slice(14u, at.n).trim();
              else if (at.starts_with_c("(const char*)")) at = at.slice(13u, at.n).trim();
              else if (at.starts_with_c("(char *)")) at = at.slice(8u, at.n).trim();
              else if (at.starts_with_c("(char*)")) at = at.slice(7u, at.n).trim();
              at = unwrap_u64_cast(at);
              if (strip_outer_parens(at).eq(X)) {
                for (uint32_t pi2 = 0u; pi2 < pos.len; ++pi2) {
                  if (pos[pi2] >= arg.start && pos[pi2] < arg.end) {
                    add_unique_u32(a, ok_pos, pos[pi2]);
                    saw_ro_str_call = true;
                  }
                }
              }
            }
          }
          // `return X;` or `return (const char *)X;` when function returns `const char *`
          if (sig_ret_is_const_char_ptr) {
            Str tc = code.trim();
            if (tc.starts_with_c("return") && tc.n > 7u && is_ws(tc.p[6]) && tc.p[tc.n - 1u] == ';') {
              Str re = tc.slice(6u, tc.n - 1u).trim();
              if (re.starts_with_c("(const char *)")) re = re.slice(14u, re.n).trim();
              else if (re.starts_with_c("(const char*)")) re = re.slice(13u, re.n).trim();
              else if (re.starts_with_c("(char *)")) re = re.slice(8u, re.n).trim();
              else if (re.starts_with_c("(char*)")) re = re.slice(7u, re.n).trim();
              re = unwrap_u64_cast(re);
              if (strip_outer_parens(re).eq(X)) {
                for (uint32_t pi2 = 0u; pi2 < pos.len; ++pi2) {
                  add_unique_u32(a, ok_pos, pos[pi2]);
                  saw_ro_str_call = true;
                }
              }
            }
          }
          if (ok_pos.len < pos.len) return false;
        }
      }
      return saw_ro_str_call;
    };

    bool has_chosen = false;
    Str chosen_elem = {nullptr, 0};
    uint64_t chosen_size = 0;
    bool chosen_void = false;

    if (is_readonly_cstr_comp()) {
      has_chosen = true;
      chosen_elem = str_c("const char");
      chosen_size = 1ULL;
      chosen_void = false;
    }

    for (uint32_t ti = 0; !has_chosen && ti < try_types.len; ++ti) {
      Str P = try_types[ti];
      if (P.eq_c("void")) {
        if (comp_has_const_src || has_deref || has_step || has_non_zero_offset || has_byte_sub) continue;
        has_chosen = true;
        chosen_elem = P;
        chosen_size = 0;
        chosen_void = true;
        break;
      }
      if (comp_has_const_src) continue;
      bool addr_elem_ok = true;
      for (uint32_t ai = 0u; ai < comp_addr_elems.len; ++ai) {
        if (!same_elem_type(a, comp_addr_elems[ai], P)) { addr_elem_ok = false; break; }
      }
      if (!addr_elem_ok) continue;
      if (P.eq_c("pthread_mutex_t")) {
        if (has_param_in_comp || has_deref || has_step || has_non_zero_offset || has_byte_sub ||
            libc_char > 0 || libc_void > 0 || cast_types.len != 1u) continue;
        has_chosen = true;
        chosen_elem = P;
        chosen_size = 0;
        chosen_void = false;
        break;
      }
      uint32_t sz_num = elem_size_of(P);
      if (sz_num == 0) continue;
      uint64_t S = sz_num;
      if (has_byte_sub && S != 1ULL) continue;

      bool valid = true;
      for (uint32_t oi = 0; oi < all_offsets.len; ++oi) {
        const OffsetEntry& off = all_offsets[oi];
        DividedOffsets dummy;
        if (off.kind == OFF_DEREF) {
          uint64_t deref_sz = elem_size_of(off.deref_elem);
          if (same_elem_type(a, off.deref_elem, P)) {
            if (!divide_scaled_offsets_an(a, off.terms, off.term_count, S, ctx.var_types, dummy)) { valid = false; break; }
          } else if (S == 1ULL) {
            // valid unchanged
          } else {
            if (deref_sz == 0 || !divide_scaled_offsets_an(a, off.terms, off.term_count, deref_sz, ctx.var_types, dummy)) { valid = false; break; }
          }
        } else {
          if (!divide_scaled_offsets_an(a, off.terms, off.term_count, S, ctx.var_types, dummy)) { valid = false; break; }
        }
      }
      if (!valid) continue;

      if (S == 1ULL && !has_byte_deref_or_cast && libc_char == 0 && libc_void == 0 && !has_str_count(cast_types, str_c("void"))) {
        continue;
      }
      has_chosen = true;
      chosen_elem = is_reexecutable(ctx) ? c11_elem_type(P) : P;
      chosen_size = S;
      chosen_void = false;
      break;
    }

    if (!has_chosen) continue;

    bool has_param = false;
    for (uint32_t k = 0; k < comp.len; ++k) {
      if (ctx.candidates[comp[k]].is_param) { has_param = true; break; }
    }
    bool saves_cast = (chosen_void && (has_str_count(cast_types, str_c("void")) || libc_void > 0 || (has_return && sig_ret_is_void_ptr))) ||
                      chosen_elem.eq_c("const char") ||
                      (!chosen_void && (has_str_count(deref_types, chosen_elem) ||
                                        has_same_elem_in(deref_types, chosen_elem) ||
                                        has_str_count(cast_types, chosen_elem) ||
                                        has_str_count(cast_types, str_c("void")) ||
                                        libc_char > 0 || libc_void > 0));
    if (!has_param && !saves_cast) continue;

    comp_id++;
    for (uint32_t k = 0; k < comp.len; ++k) {
      ctx.promoted.push(a, {ctx.candidates[comp[k]].name, chosen_elem, chosen_size, chosen_void, comp_id, true});
    }
  }
}

// ── Phase C: Base-vs-index conflict resolution ──────────────────────────

static int64_t comp_score_of(const GlobalCtx& ctx, uint32_t cid) {
  int64_t s = 0;
  int64_t min_param = 9999;
  for (uint32_t i = 0; i < ctx.promoted.len; ++i) {
    if (ctx.promoted[i].comp_id != cid) continue;
    int32_t ci = find_candidate(ctx.candidates, ctx.promoted[i].name);
    if (ci < 0) continue;
    const CandInfo& st = ctx.infos[ci];
    const Candidate& c = ctx.candidates[ci];
    if (st.has_step) s += 100;
    if (st.has_deref && !st.has_byte_sub && ctx.promoted[i].size > 1ULL &&
        has_scaled_index_deref_an(*ctx.a, st, ctx.promoted[i].size, ctx.var_types)) {
      s += 80;
    }
    if (st.has_mem_load_assign) s += 50;
    if (st.libc_char_count > 0 || st.libc_void_count > 0) s += 40;
    if (st.cast_types.len > 0) s += 30;
    s += static_cast<int64_t>(st.total_uses) * 5;
    if (c.is_param && c.param_index < min_param) min_param = c.param_index;
  }
  return s * 10000 - min_param;
}

void run_base_index_conflict_resolution(GlobalCtx& ctx) {
  if (ctx.promoted.len <= 1) return;
  uint8_t* to_remove = ctx.a->alloc_zero<uint8_t>(ctx.promoted.len);
  if (!to_remove) return;

  for (uint32_t i = 0; i < ctx.promoted.len; ++i) {
    if (!ctx.promoted[i].active || to_remove[i]) continue;
    int32_t ci = find_candidate(ctx.candidates, ctx.promoted[i].name);
    if (ci < 0) continue;
    const CandInfo& st = ctx.infos[ci];
    for (uint32_t oi = 0; oi < st.offsets.len; ++oi) {
      const OffsetEntry& off = st.offsets[oi];
      for (uint32_t ti = 0; ti < off.term_count; ++ti) {
        for (uint32_t j = 0; j < ctx.promoted.len; ++j) {
          if (j == i || !ctx.promoted[j].active || to_remove[j]) continue;
          if (ctx.promoted[i].comp_id == ctx.promoted[j].comp_id) continue;
          if (contains_ident(off.terms[ti].expr, ctx.promoted[j].name)) {
            uint32_t rem_cid = (comp_score_of(ctx, ctx.promoted[i].comp_id) >= comp_score_of(ctx, ctx.promoted[j].comp_id))
                               ? ctx.promoted[j].comp_id
                               : ctx.promoted[i].comp_id;
            for (uint32_t k = 0; k < ctx.promoted.len; ++k) {
              if (ctx.promoted[k].comp_id == rem_cid) to_remove[k] = 1;
            }
          }
        }
      }
    }
  }
  for (uint32_t i = 0; i < ctx.promoted.len; ++i) {
    if (to_remove[i]) ctx.promoted[i].active = false;
  }
}

// ── Phase D: Return type promotion & pairwise collision guard ───────────

Str compute_promoted_ret_elem(GlobalCtx& ctx) {
  if (!is_int64_type(ctx.sig.ret)) return {nullptr, 0};
  AVec<Str> ret_elems;
  bool any_ret = false;
  for (uint32_t i = 0; i < ctx.body_count; ++i) {
    Str rc = ctx.codes[ctx.body_indices[i]];
    if (!(rc.starts_with_c("return") && (rc.n == 6 || !is_word(rc.p[6])))) continue;
    any_ret = true;
    if (rc.eq_c("return 0;")) continue;
    Str rid;
    if (match_return_ident(rc, rid)) {
      int32_t pi = find_promoted(ctx.promoted, rid);
      if (pi >= 0) {
        add_unique_str(*ctx.a, ret_elems, ctx.promoted[pi].elem);
        continue;
      }
    }
    return {nullptr, 0};
  }
  if (any_ret && ret_elems.len == 1) return ret_elems[0];
  return {nullptr, 0};
}

void run_pairwise_collision_guard(GlobalCtx& ctx) {
  VolatileArena& a = *ctx.a;
  bool any_active = false;
  for (uint32_t i = 0; i < ctx.promoted.len; ++i) {
    if (ctx.promoted[i].active) { any_active = true; break; }
  }
  if (!any_active) return;

  AVec<Str> all_ptr_names;
  for (uint32_t i = 0; i < ctx.promoted.len; ++i) {
    if (ctx.promoted[i].active) add_unique_str(a, all_ptr_names, ctx.promoted[i].name);
  }
  for (uint32_t i = 0; i < ctx.existing_ptrs.len; ++i) {
    add_unique_str(a, all_ptr_names, ctx.existing_ptrs[i].name);
  }

  Str joined = join_body_lines(a, ctx, false);
  bool has_bracket = joined.find_char('[') >= 0;
  bool has_plus = joined.find_char('+') >= 0;

  for (uint32_t i = 0; i < ctx.promoted.len; ++i) {
    if (!ctx.promoted[i].active) continue;
    Str name = ctx.promoted[i].name;
    if (has_bracket && has_bracket_ident(joined, name)) {
      ctx.promoted[i].active = false;
      continue;
    }
    if (!has_plus) continue;
    for (uint32_t j = 0; j < all_ptr_names.len; ++j) {
      Str other = all_ptr_names[j];
      if (other.eq(name)) continue;
      int32_t opi = find_promoted(ctx.promoted, other);
      int32_t oei = find_existing_ptr(ctx.existing_ptrs, other);
      if (opi < 0 && oei < 0) continue;
      if (has_plus_pair(joined, name, other)) {
        int32_t nci = find_candidate(ctx.candidates, name);
        int32_t oci = find_candidate(ctx.candidates, other);
        bool n_is_param = (nci >= 0 && ctx.candidates[nci].is_param);
        bool o_is_param = (oei >= 0) || (oci >= 0 && ctx.candidates[oci].is_param);
        if (!n_is_param || o_is_param) {
          ctx.promoted[i].active = false;
          break;
        } else if (opi >= 0) {
          ctx.promoted[opi].active = false;
        }
      }
    }
  }
}

// ── Phase E: Fallback struct/void* parameter promotion ──────────────────

static bool strip_simple_ptr_cast_if_any(Str s, Str& out) {
  Str ty, rhs;
  if (match_simple_ptr_cast(s, ty, rhs)) { out = rhs.trim(); return true; }
  out = s;
  return false;
}

static bool has_delete_call_on(Str text, Str v_name) {
  // \b(?:operator\s+)?delete(?:\[\])?\s*\(\s*(?:\([^)]*\)\s*)?V(?:\s*,[^)]*)?\s*\)
  for (uint32_t i = 0; i < text.n; ++i) {
    if (i > 0 && is_word(text.p[i - 1])) continue;
    uint32_t p = i;
    match_kw_ws_local(text, p, "operator");
    if (!text.slice(p, text.n).starts_with_c("delete")) continue;
    p += 6;
    if (p < text.n && is_word(text.p[p])) continue;
    if (p + 1 < text.n && text.p[p] == '[' && text.p[p + 1] == ']') p += 2;
    while (p < text.n && is_ws(text.p[p])) ++p;
    if (p >= text.n || text.p[p] != '(') continue;
    ++p;
    while (p < text.n && is_ws(text.p[p])) ++p;
    if (p < text.n && text.p[p] == '(') {
      uint32_t q = p + 1;
      while (q < text.n && text.p[q] != ')') ++q;
      if (q < text.n && text.p[q] == ')') {
        p = q + 1;
        while (p < text.n && is_ws(text.p[p])) ++p;
      }
    }
    if (p + v_name.n <= text.n && bytes_eq(text.p + p, v_name.p, v_name.n) &&
        (p + v_name.n == text.n || !is_word(text.p[p + v_name.n]))) {
      p += v_name.n;
      while (p < text.n && is_ws(text.p[p])) ++p;
      if (p < text.n && text.p[p] == ',') {
        while (p < text.n && text.p[p] != ')') ++p;
      }
      if (p < text.n && text.p[p] == ')') return true;
    }
  }
  return false;
}

static bool has_stpcpy_arg0(Str text, Str v_name) {
  for (uint32_t i = 0; i < text.n; ++i) {
    if (i > 0 && is_word(text.p[i - 1])) continue;
    uint32_t p = i;
    if (text.slice(p, text.n).starts_with_c("stpcpy")) p += 6;
    else if (text.slice(p, text.n).starts_with_c("stpncpy")) p += 7;
    else continue;
    if (p < text.n && is_word(text.p[p])) continue;
    while (p < text.n && is_ws(text.p[p])) ++p;
    if (p >= text.n || text.p[p] != '(') continue;
    ++p;
    while (p < text.n && is_ws(text.p[p])) ++p;
    if (p < text.n && text.p[p] == '(') {
      uint32_t q = p + 1;
      while (q < text.n && text.p[q] != ')') ++q;
      if (q < text.n && text.p[q] == ')') {
        p = q + 1;
        while (p < text.n && is_ws(text.p[p])) ++p;
      }
    }
    if (p + v_name.n <= text.n && bytes_eq(text.p + p, v_name.p, v_name.n) &&
        (p + v_name.n == text.n || !is_word(text.p[p + v_name.n]))) return true;
  }
  return false;
}

static bool has_execl_arg(Str text, Str v_name) {
  for (uint32_t i = 0; i < text.n; ++i) {
    if (i > 0 && is_word(text.p[i - 1])) continue;
    uint32_t p = i;
    if (text.slice(p, text.n).starts_with_c("execlp")) p += 6;
    else if (text.slice(p, text.n).starts_with_c("execle")) p += 6;
    else if (text.slice(p, text.n).starts_with_c("execl")) p += 5;
    else continue;
    if (p < text.n && is_word(text.p[p])) continue;
    while (p < text.n && is_ws(text.p[p])) ++p;
    if (p >= text.n || text.p[p] != '(') continue;
    uint32_t end = p + 1;
    while (end < text.n && text.p[end] != ';') ++end;
    if (text.slice(p + 1, end).has_word(v_name)) return true;
  }
  return false;
}

static bool has_fnptr_call_on(Str text, Str v_name) {
  // \(\*\)\s*\([^)]*\)\s*\)\s*\(?\s*V\b
  for (uint32_t i = 0; i + 4 < text.n; ++i) {
    if (!(text.p[i] == '(' && text.p[i + 1] == '*' && text.p[i + 2] == ')')) continue;
    uint32_t p = i + 3;
    while (p < text.n && is_ws(text.p[p])) ++p;
    if (p >= text.n || text.p[p] != '(') continue;
    ++p;
    while (p < text.n && text.p[p] != ')') ++p;
    if (p >= text.n || text.p[p] != ')') continue;
    ++p;
    while (p < text.n && is_ws(text.p[p])) ++p;
    if (p >= text.n || text.p[p] != ')') continue;
    ++p;
    while (p < text.n && is_ws(text.p[p])) ++p;
    if (p < text.n && text.p[p] == '(') { ++p; while (p < text.n && is_ws(text.p[p])) ++p; }
    if (p + v_name.n <= text.n && bytes_eq(text.p + p, v_name.p, v_name.n) &&
        (p + v_name.n == text.n || !is_word(text.p[p + v_name.n]))) return true;
  }
  return false;
}

static bool match_fallback_ptr_cast_on(VolatileArena& a, Str text, Str target, bool require_no_star_before, Str* out_elem) {
  // (?<!\*)\(\s*(?:const\s+)?(void|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|char|short|int|long|float|double|unsigned\s+[^)]+)\s*\*\s*\)\s*(?:\(\s*)?TARGET\b
  for (uint32_t i = 0; i < text.n; ++i) {
    if (text.p[i] != '(') continue;
    if (require_no_star_before && i > 0 && text.p[i - 1] == '*') continue;
    uint32_t p = i + 1;
    while (p < text.n && is_ws(text.p[p])) ++p;
    uint32_t cl = p;
    while (cl < text.n && text.p[cl] != ')') ++cl;
    if (cl >= text.n) continue;
    Str inner = text.slice(p, cl).trim();
    if (inner.n == 0 || inner.p[inner.n - 1] != '*') continue;
    inner = inner.slice(0, inner.n - 1).trim();
    uint32_t tp = 0;
    match_kw_ws_local(inner, tp, "const");
    Str ty = inner.slice(tp, inner.n).trim();
    bool ok_ty = ty.eq_c("void") || ty.eq_c("_BYTE") || ty.eq_c("_WORD") || ty.eq_c("_DWORD") ||
                 ty.eq_c("_QWORD") || ty.eq_c("_OWORD") || ty.eq_c("char") || ty.eq_c("short") ||
                 ty.eq_c("int") || ty.eq_c("long") || ty.eq_c("float") || ty.eq_c("double") ||
                 ty.eq_c("uint8_t") || ty.eq_c("uint16_t") || ty.eq_c("uint32_t") || ty.eq_c("uint64_t") ||
                 ty.eq_c("uint64") || ty.eq_c("uint128") || ty.eq_c("int128") ||
                 ty.eq_c("int8_t") || ty.eq_c("int16_t") || ty.eq_c("int32_t") || ty.eq_c("int64_t");
    if (!ok_ty) {
      uint32_t up = 0;
      if (match_kw_ws_local(ty, up, "unsigned") && up < ty.n) ok_ty = true;
    }
    if (!ok_ty) continue;
    uint32_t q = cl + 1;
    while (q < text.n && is_ws(text.p[q])) ++q;
    if (q < text.n && text.p[q] == '(') { ++q; while (q < text.n && is_ws(text.p[q])) ++q; }
    if (q + target.n <= text.n && bytes_eq(text.p + q, target.p, target.n) &&
        (q + target.n == text.n || !is_word(text.p[q + target.n]))) {
      if (out_elem) *out_elem = elem_type(a, ty);
      return true;
    }
  }
  return false;
}

static bool has_zero_offset_deref_on(Str text, Str v_name) {
  // \*\(\s*(?:const\s+)?(?:_BYTE|_WORD|_DWORD|_QWORD|_OWORD|char|short|int|long|float|double|unsigned\s+[^)]+)\s*\*\s*\)\s*V\b
  for (uint32_t i = 0; i + 2 < text.n; ++i) {
    if (!(text.p[i] == '*' && text.p[i + 1] == '(')) continue;
    uint32_t p = i + 2;
    while (p < text.n && is_ws(text.p[p])) ++p;
    uint32_t cl = p;
    while (cl < text.n && text.p[cl] != ')') ++cl;
    if (cl >= text.n) continue;
    Str inner = text.slice(p, cl).trim();
    if (inner.n == 0 || inner.p[inner.n - 1] != '*') continue;
    inner = inner.slice(0, inner.n - 1).trim();
    uint32_t tp = 0;
    match_kw_ws_local(inner, tp, "const");
    Str ty = inner.slice(tp, inner.n).trim();
    bool ok_ty = ty.eq_c("_BYTE") || ty.eq_c("_WORD") || ty.eq_c("_DWORD") ||
                 ty.eq_c("_QWORD") || ty.eq_c("_OWORD") || ty.eq_c("char") || ty.eq_c("short") ||
                 ty.eq_c("int") || ty.eq_c("long") || ty.eq_c("float") || ty.eq_c("double") ||
                 ty.eq_c("uint8_t") || ty.eq_c("uint16_t") || ty.eq_c("uint32_t") || ty.eq_c("uint64_t") ||
                 ty.eq_c("uint64") || ty.eq_c("uint128") || ty.eq_c("int128") ||
                 ty.eq_c("int8_t") || ty.eq_c("int16_t") || ty.eq_c("int32_t") || ty.eq_c("int64_t");
    if (!ok_ty) {
      uint32_t up = 0;
      if (match_kw_ws_local(ty, up, "unsigned") && up < ty.n) ok_ty = true;
    }
    if (!ok_ty) continue;
    uint32_t q = cl + 1;
    while (q < text.n && is_ws(text.p[q])) ++q;
    if (q + v_name.n <= text.n && bytes_eq(text.p + q, v_name.p, v_name.n) &&
        (q + v_name.n == text.n || !is_word(text.p[q + v_name.n]))) return true;
  }
  return false;
}

static bool has_unsafe_op_on(Str text, Str v_name) {
  // \bV\s*(?:[*/%&|^]|<<|>>|\*=|/=|%=|&=|\|=|\^=|<<=|>>=)|(?:[A-Za-z0-9_)\]]\s*\*|[/ %&|^]|<<|>>)\s*V\b|&\s*V\b
  for (uint32_t i = 0; i < text.n; ++i) {
    if (i + v_name.n <= text.n && text.p[i] == v_name.p[0] &&
        bytes_eq(text.p + i, v_name.p, v_name.n) &&
        (i == 0 || !is_word(text.p[i - 1])) &&
        (i + v_name.n == text.n || !is_word(text.p[i + v_name.n]))) {
      // Check after V
      uint32_t q = i + v_name.n;
      while (q < text.n && is_ws(text.p[q])) ++q;
      if (q < text.n) {
        char c = text.p[q];
        if (c == '*' || c == '/' || c == '%' || c == '&' || c == '|' || c == '^') return true;
        if (q + 1 < text.n && ((c == '<' && text.p[q + 1] == '<') || (c == '>' && text.p[q + 1] == '>'))) return true;
      }
      // Check before V
      int32_t p = static_cast<int32_t>(i) - 1;
      while (p >= 0 && is_ws(text.p[p])) --p;
      if (p >= 0) {
        char c = text.p[p];
        if (c == '/' || c == '%' || c == '&' || c == '|' || c == '^') return true;
        if (p >= 1 && ((c == '<' && text.p[p - 1] == '<') || (c == '>' && text.p[p - 1] == '>'))) return true;
        if (c == '*') {
          int32_t p2 = p - 1;
          while (p2 >= 0 && is_ws(text.p[p2])) --p2;
          if (p2 >= 0 && (is_word(text.p[p2]) || text.p[p2] == ')' || text.p[p2] == ']')) return true;
        }
      }
    }
  }
  return false;
}

static bool has_narrow_int_cast_on(Str text, Str v_name) {
  // \(\s*(?:(?:unsigned|signed)\s+)?(?:int|short|char|_DWORD|_WORD|_BYTE|__int32|__int16|__int8|uint32_t|int32_t)\s*\)\s*V\b
  for (uint32_t i = 0; i < text.n; ++i) {
    if (text.p[i] != '(') continue;
    uint32_t cl = i + 1;
    while (cl < text.n && text.p[cl] != ')') ++cl;
    if (cl >= text.n) continue;
    Str inner = text.slice(i + 1, cl).trim();
    uint32_t tp = 0;
    if (!match_kw_ws_local(inner, tp, "unsigned")) match_kw_ws_local(inner, tp, "signed");
    Str base = inner.slice(tp, inner.n).trim();
    bool ok = base.eq_c("int") || base.eq_c("short") || base.eq_c("char") ||
              base.eq_c("_DWORD") || base.eq_c("_WORD") || base.eq_c("_BYTE") ||
              base.eq_c("__int32") || base.eq_c("__int16") || base.eq_c("__int8") ||
              base.eq_c("uint32_t") || base.eq_c("int32_t");
    if (!ok) continue;
    uint32_t q = cl + 1;
    while (q < text.n && is_ws(text.p[q])) ++q;
    if (q + v_name.n <= text.n && bytes_eq(text.p + q, v_name.p, v_name.n) &&
        (q + v_name.n == text.n || !is_word(text.p[q + v_name.n]))) return true;
  }
  return false;
}

static bool has_sub_use_on(Str text, Str v_name) {
  // (?:-=?\s*\(?\s*V\b|\bV\s*-\s*[A-Za-z_(])
  for (uint32_t i = 0; i < text.n; ++i) {
    if (i + v_name.n <= text.n && text.p[i] == v_name.p[0] &&
        bytes_eq(text.p + i, v_name.p, v_name.n) &&
        (i + v_name.n == text.n || !is_word(text.p[i + v_name.n]))) {
      // Check `-=?\s*\(?\s*V\b`
      int32_t p = static_cast<int32_t>(i) - 1;
      while (p >= 0 && is_ws(text.p[p])) --p;
      if (p >= 0 && text.p[p] == '(') { --p; while (p >= 0 && is_ws(text.p[p])) --p; }
      if (p >= 0 && text.p[p] == '-') return true;
      if (p >= 1 && text.p[p] == '=' && text.p[p - 1] == '-') return true;
      // Check `\bV\s*-\s*[A-Za-z_(]`
      if (i == 0 || !is_word(text.p[i - 1])) {
        uint32_t q = i + v_name.n;
        while (q < text.n && is_ws(text.p[q])) ++q;
        if (q < text.n && text.p[q] == '-') {
          ++q;
          while (q < text.n && is_ws(text.p[q])) ++q;
          if (q < text.n && (is_ident_start(text.p[q]) || text.p[q] == '(')) return true;
        }
      }
    }
  }
  return false;
}

static bool has_add_sub_on(Str text, Str v_name) {
  // \bV\s*[+-]|[+-]\s*V\b
  for (uint32_t i = 0; i < text.n; ++i) {
    if (i + v_name.n <= text.n && text.p[i] == v_name.p[0] &&
        bytes_eq(text.p + i, v_name.p, v_name.n)) {
      if (i == 0 || !is_word(text.p[i - 1])) {
        uint32_t q = i + v_name.n;
        while (q < text.n && is_ws(text.p[q])) ++q;
        if (q < text.n && (text.p[q] == '+' || text.p[q] == '-')) return true;
      }
      if (i + v_name.n == text.n || !is_word(text.p[i + v_name.n])) {
        int32_t p = static_cast<int32_t>(i) - 1;
        while (p >= 0 && is_ws(text.p[p])) --p;
        if (p >= 0 && (text.p[p] == '+' || text.p[p] == '-')) return true;
      }
    }
  }
  return false;
}

static bool has_nonzero_rel_cmp(Str text, Str v_name) {
  // \bV\s*(?:<=|>=|<|>)\s*(?!0\b)(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*|(?<!\b0)(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*\s*(?:<=|>=|<|>)\s*V\b
  for (uint32_t i = 0; i < text.n; ++i) {
    if (i + v_name.n <= text.n && text.p[i] == v_name.p[0] &&
        bytes_eq(text.p + i, v_name.p, v_name.n) &&
        (i == 0 || !is_word(text.p[i - 1])) &&
        (i + v_name.n == text.n || !is_word(text.p[i + v_name.n]))) {
      // Forward: V <op> lit
      uint32_t q = i + v_name.n;
      while (q < text.n && is_ws(text.p[q])) ++q;
      if (q < text.n && (text.p[q] == '<' || text.p[q] == '>')) {
        ++q;
        if (q < text.n && text.p[q] == '=') ++q;
        while (q < text.n && is_ws(text.p[q])) ++q;
        if (q < text.n && is_digit(text.p[q])) {
          uint32_t ls = q;
          if (q + 2 < text.n && text.p[q] == '0' && (text.p[q + 1] == 'x' || text.p[q + 1] == 'X') && is_hex(text.p[q + 2])) {
            q += 2;
            while (q < text.n && is_hex(text.p[q])) ++q;
          } else {
            while (q < text.n && is_digit(text.p[q])) ++q;
          }
          Str lit = text.slice(ls, q);
          if (!(lit.eq_c("0") && (q == text.n || !is_word(text.p[q])))) return true;
        }
      }
      // Backward: lit <op> V
      int32_t p = static_cast<int32_t>(i) - 1;
      while (p >= 0 && is_ws(text.p[p])) --p;
      if (p >= 0 && text.p[p] == '=' && p >= 1 && (text.p[p - 1] == '<' || text.p[p - 1] == '>')) p -= 2;
      else if (p >= 0 && (text.p[p] == '<' || text.p[p] == '>')) --p;
      else continue;
      while (p >= 0 && is_ws(text.p[p])) --p;
      int32_t le = p + 1;
      while (p >= 0 && (text.p[p] == 'u' || text.p[p] == 'U' || text.p[p] == 'l' || text.p[p] == 'L')) --p;
      int32_t num_end = p + 1;
      while (p >= 0 && is_hex(text.p[p])) --p;
      if (p >= 1 && (text.p[p] == 'x' || text.p[p] == 'X') && text.p[p - 1] == '0') p -= 2;
      int32_t ls = p + 1;
      if (ls < num_end) {
        Str tok = text.slice(static_cast<uint32_t>(ls), static_cast<uint32_t>(le));
        uint64_t dummy = 0;
        if (parse_int_literal(tok, dummy)) {
          return true;
        }
      }
    }
  }
  return false;
}

static bool has_signed_term_end(Str text, Str v_name) {
  // [+-]\s*V\s*[;,)]
  for (uint32_t i = 0; i < text.n; ++i) {
    if (text.p[i] != '+' && text.p[i] != '-') continue;
    uint32_t q = i + 1;
    while (q < text.n && is_ws(text.p[q])) ++q;
    if (q + v_name.n <= text.n && bytes_eq(text.p + q, v_name.p, v_name.n)) {
      q += v_name.n;
      while (q < text.n && is_ws(text.p[q])) ++q;
      if (q < text.n && (text.p[q] == ';' || text.p[q] == ',' || text.p[q] == ')')) return true;
    }
  }
  return false;
}

static bool line_reassigns_var(Str line, Str v_name) {
  // ^(?:V\s*(?:[+-]?=(?!=)|\+\+|--)|(?:\+\+|--)\s*V\b)  OR  [;{(]\s*(?:...)
  for (uint32_t i = 0; i < line.n; ++i) {
    bool ok_start = (i == 0);
    if (!ok_start && (line.p[i - 1] == ';' || line.p[i - 1] == '{' || line.p[i - 1] == '(')) {
      ok_start = true;
    }
    if (!ok_start) continue;
    uint32_t p = i;
    if (i > 0) while (p < line.n && is_ws(line.p[p])) ++p;
    // ++V or --V
    if (p + 2 <= line.n && ((line.p[p] == '+' && line.p[p + 1] == '+') || (line.p[p] == '-' && line.p[p + 1] == '-'))) {
      uint32_t q = p + 2;
      while (q < line.n && is_ws(line.p[q])) ++q;
      if (q + v_name.n <= line.n && bytes_eq(line.p + q, v_name.p, v_name.n) &&
          (q + v_name.n == line.n || !is_word(line.p[q + v_name.n]))) return true;
    }
    // V = / V += / V -= / V++ / V--
    if (p + v_name.n <= line.n && bytes_eq(line.p + p, v_name.p, v_name.n)) {
      uint32_t q = p + v_name.n;
      while (q < line.n && is_ws(line.p[q])) ++q;
      if (q < line.n) {
        if (line.p[q] == '=' && (q + 1 >= line.n || line.p[q + 1] != '=')) return true;
        if (q + 1 < line.n && (line.p[q] == '+' || line.p[q] == '-') && line.p[q + 1] == '=') return true;
        if (q + 1 < line.n && ((line.p[q] == '+' && line.p[q + 1] == '+') || (line.p[q] == '-' && line.p[q + 1] == '-'))) return true;
      }
    }
  }
  return false;
}

static bool has_step_or_inc_on(Str text, Str v_name) {
  // (?:\bV\s*(?:[+-]=|\+\+|--)|(?:\+\+|--)\s*V\b)
  for (uint32_t i = 0; i < text.n; ++i) {
    if (i + v_name.n <= text.n && text.p[i] == v_name.p[0] &&
        bytes_eq(text.p + i, v_name.p, v_name.n)) {
      if (i == 0 || !is_word(text.p[i - 1])) {
        uint32_t q = i + v_name.n;
        while (q < text.n && is_ws(text.p[q])) ++q;
        if (q + 1 < text.n && (((text.p[q] == '+' || text.p[q] == '-') && text.p[q + 1] == '=') ||
                               (text.p[q] == '+' && text.p[q + 1] == '+') ||
                               (text.p[q] == '-' && text.p[q + 1] == '-'))) return true;
      }
      if (i + v_name.n == text.n || !is_word(text.p[i + v_name.n])) {
        int32_t p = static_cast<int32_t>(i) - 1;
        while (p >= 0 && is_ws(text.p[p])) --p;
        if (p >= 1 && ((text.p[p] == '+' && text.p[p - 1] == '+') || (text.p[p] == '-' && text.p[p - 1] == '-'))) return true;
      }
    }
  }
  return false;
}

static bool is_cxx_mangled_method_name(Str fn) {
  // ^_?Z(?:N(?:K)?(?:\d+|St)|Thn\d+_N|Tv\d+_n\d+_N|Z\d+.*ENK)
  uint32_t p = 0;
  if (p < fn.n && fn.p[p] == '_') ++p;
  if (p >= fn.n || fn.p[p] != 'Z') return false;
  ++p;
  if (p >= fn.n) return false;
  if (fn.p[p] == 'N') {
    ++p;
    if (p < fn.n && fn.p[p] == 'K') ++p;
    if (p < fn.n && is_digit(fn.p[p])) return true;
    if (p + 1 < fn.n && fn.p[p] == 'S' && fn.p[p + 1] == 't') return true;
    return false;
  }
  if (fn.slice(p, fn.n).starts_with_c("Thn")) {
    p += 3;
    if (p >= fn.n || !is_digit(fn.p[p])) return false;
    while (p < fn.n && is_digit(fn.p[p])) ++p;
    return fn.slice(p, fn.n).starts_with_c("_N");
  }
  if (fn.slice(p, fn.n).starts_with_c("Tv")) {
    p += 2;
    if (p >= fn.n || !is_digit(fn.p[p])) return false;
    while (p < fn.n && is_digit(fn.p[p])) ++p;
    if (!fn.slice(p, fn.n).starts_with_c("_n")) return false;
    p += 2;
    if (p >= fn.n || !is_digit(fn.p[p])) return false;
    while (p < fn.n && is_digit(fn.p[p])) ++p;
    return fn.slice(p, fn.n).starts_with_c("_N");
  }
  if (fn.p[p] == 'Z') {
    ++p;
    if (p < fn.n && is_digit(fn.p[p])) {
      return fn.slice(p, fn.n).find_c("ENK") >= 0;
    }
  }
  return false;
}

static bool is_cxx_std_ref_fn(Str fn) {
  uint32_t p = 0;
  if (p < fn.n && fn.p[p] == '_') ++p;
  if (!fn.slice(p, fn.n).starts_with_c("ZSt")) return false;
  Str rem = fn.slice(p + 3, fn.n);
  return rem.starts_with_c("4move") || rem.starts_with_c("7forward") ||
         rem.starts_with_c("3get") || rem.starts_with_c("9addressof");
}

static bool is_itanium_ref_or_ptr_param1(Str fn) {
  // /(?:C[123]|aS|cl)E(?:R|O|P)/ || /C[123]I[^E]+EE(?:R|O|P)/ || /<[^<>]*&>$/
  for (uint32_t i = 0; i + 3 < fn.n; ++i) {
    bool tag = false;
    if (fn.p[i] == 'C' && (fn.p[i + 1] == '1' || fn.p[i + 1] == '2' || fn.p[i + 1] == '3')) tag = true;
    else if (fn.p[i] == 'a' && fn.p[i + 1] == 'S') tag = true;
    else if (fn.p[i] == 'c' && fn.p[i + 1] == 'l') tag = true;
    if (tag && fn.p[i + 2] == 'E' && (fn.p[i + 3] == 'R' || fn.p[i + 3] == 'O' || fn.p[i + 3] == 'P')) return true;
    if (fn.p[i] == 'C' && (fn.p[i + 1] == '1' || fn.p[i + 1] == '2' || fn.p[i + 1] == '3') && fn.p[i + 2] == 'I') {
      uint32_t q = i + 3;
      while (q < fn.n && fn.p[q] != 'E') ++q;
      if (q > i + 3 && q + 2 < fn.n && fn.p[q] == 'E' && fn.p[q + 1] == 'E' &&
          (fn.p[q + 2] == 'R' || fn.p[q + 2] == 'O' || fn.p[q + 2] == 'P')) return true;
    }
  }
  if (fn.n >= 3 && fn.p[fn.n - 1] == '>' && fn.p[fn.n - 2] == '&') {
    for (int32_t i = static_cast<int32_t>(fn.n) - 3; i >= 0; --i) {
      if (fn.p[i] == '>') return false;
      if (fn.p[i] == '<') return true;
    }
  }
  return false;
}

static bool has_itanium_z_e_rop(Str fn) {
  // ^_?Z.*E(?:R|O|P)
  uint32_t p = 0;
  if (p < fn.n && fn.p[p] == '_') ++p;
  if (p >= fn.n || fn.p[p] != 'Z') return false;
  for (uint32_t i = p + 1; i + 1 < fn.n; ++i) {
    if (fn.p[i] == 'E' && (fn.p[i + 1] == 'R' || fn.p[i + 1] == 'O' || fn.p[i + 1] == 'P')) return true;
  }
  return false;
}

static bool is_aligned_local_step_var(Str body_text, const ParsedSig& sig, Str v_name, uint32_t align_req) {
  if (!is_ident_exact_local(v_name)) return false;
  for (uint32_t i = 0; i < sig.param_count; ++i) {
    if (sig.params[i].name.eq(v_name)) return false;
  }
  // badModRe: \bV\s*(?:\+\+|--|[*/%&|^]=|<<=|>>=)|(?:\+\+|--)\s*V\b
  for (uint32_t i = 0; i < body_text.n; ++i) {
    if (i + v_name.n <= body_text.n && body_text.p[i] == v_name.p[0] &&
        bytes_eq(body_text.p + i, v_name.p, v_name.n)) {
      if (i == 0 || !is_word(body_text.p[i - 1])) {
        uint32_t q = i + v_name.n;
        while (q < body_text.n && is_ws(body_text.p[q])) ++q;
        if (q + 1 < body_text.n) {
          char c = body_text.p[q], c2 = body_text.p[q + 1];
          if ((c == '+' && c2 == '+') || (c == '-' && c2 == '-')) return false;
          if ((c == '*' || c == '/' || c == '%' || c == '&' || c == '|' || c == '^') && c2 == '=') return false;
          if (q + 2 < body_text.n && ((c == '<' && c2 == '<') || (c == '>' && c2 == '>')) && body_text.p[q + 2] == '=') return false;
        }
      }
      if (i + v_name.n == body_text.n || !is_word(body_text.p[i + v_name.n])) {
        int32_t p = static_cast<int32_t>(i) - 1;
        while (p >= 0 && is_ws(body_text.p[p])) --p;
        if (p >= 1 && ((body_text.p[p] == '+' && body_text.p[p - 1] == '+') ||
                       (body_text.p[p] == '-' && body_text.p[p - 1] == '-'))) return false;
      }
    }
  }

  bool has_init = false;
  bool has_step = false;
  for (uint32_t i = 0; i < body_text.n; ++i) {
    if (!(i + v_name.n <= body_text.n && body_text.p[i] == v_name.p[0] &&
          bytes_eq(body_text.p + i, v_name.p, v_name.n) &&
          (i + v_name.n == body_text.n || !is_word(body_text.p[i + v_name.n])))) continue;
    uint32_t q = i + v_name.n;
    while (q < body_text.n && is_ws(body_text.p[q])) ++q;
    // initRe: (?:^|[(;]\s*|\s)V\s*=\s*(lit)(?=\s*[;,)])
    if (q < body_text.n && body_text.p[q] == '=' && (q + 1 >= body_text.n || body_text.p[q + 1] != '=')) {
      bool prev_ok = (i == 0) || is_ws(body_text.p[i - 1]) || body_text.p[i - 1] == '(' || body_text.p[i - 1] == ';';
      if (prev_ok) {
        uint32_t r = q + 1;
        while (r < body_text.n && is_ws(body_text.p[r])) ++r;
        uint32_t ls = r;
        while (r < body_text.n && !is_ws(body_text.p[r]) && body_text.p[r] != ';' && body_text.p[r] != ',' && body_text.p[r] != ')') ++r;
        uint32_t r2 = r;
        while (r2 < body_text.n && is_ws(body_text.p[r2])) ++r2;
        uint64_t val = 0;
        if (r2 < body_text.n && (body_text.p[r2] == ';' || body_text.p[r2] == ',' || body_text.p[r2] == ')') &&
            parse_int_literal(body_text.slice(ls, r), val)) {
          if (val % align_req != 0ULL) return false;
          has_init = true;
        }
      }
    }
    // stepRe: \bV\s*[+-]=\s*(lit)(?=\s*[;,)])
    if ((i == 0 || !is_word(body_text.p[i - 1])) && q + 1 < body_text.n &&
        (body_text.p[q] == '+' || body_text.p[q] == '-') && body_text.p[q + 1] == '=') {
      uint32_t r = q + 2;
      while (r < body_text.n && is_ws(body_text.p[r])) ++r;
      uint32_t ls = r;
      while (r < body_text.n && !is_ws(body_text.p[r]) && body_text.p[r] != ';' && body_text.p[r] != ',' && body_text.p[r] != ')') ++r;
      uint32_t r2 = r;
      while (r2 < body_text.n && is_ws(body_text.p[r2])) ++r2;
      uint64_t val = 0;
      if (r2 < body_text.n && (body_text.p[r2] == ';' || body_text.p[r2] == ',' || body_text.p[r2] == ')') &&
          parse_int_literal(body_text.slice(ls, r), val)) {
        if (val == 0ULL || val % align_req != 0ULL) return false;
        has_step = true;
      }
    }
  }
  return has_init && has_step;
}

struct AlignedDerefInfo {
  uint32_t count;
  bool     all_aligned;
  AVec<uint32_t> sizes;
  AVec<Str>      elems;
};

static AlignedDerefInfo check_aligned_derefs(VolatileArena& a, const AVec<DerefCastSpan>& all_body_spans,
                                             Str body_text, const ParsedSig& sig, Str v_name) {
  AlignedDerefInfo res;
  res.count = 0;
  res.all_aligned = true;
  for (uint32_t i = 0; i < all_body_spans.len; ++i) {
    const DerefCastSpan& sp = all_body_spans[i];
    if (!sp.is_deref || !contains_sub(sp.operand, v_name)) continue;
    AVec<Term> off;
    if (!(!sp.parenthesized && sp.operand.eq(v_name))) {
      if (!decompose_addr_expr(a, sp.operand, v_name, off)) continue;
    }
    res.count++;
    uint32_t sz = elem_size_of(sp.elem);
    if (sz == 0) { res.all_aligned = false; break; }
    add_unique_u32(a, res.sizes, sz);
    add_unique_str(a, res.elems, sp.elem);
    uint32_t align_req = (sz == 16u) ? 4u : sz;
    for (uint32_t t = 0; t < off.len; ++t) {
      Str off_str = strip_outer_parens(off[t].expr);
      uint64_t val = 0;
      if (parse_int_literal(off_str, val)) {
        if (val % align_req != 0ULL) { res.all_aligned = false; break; }
      } else if (is_aligned_local_step_var(body_text, sig, off_str, align_req)) {
        // ok
      } else {
        // Check `expr * K` or `K * expr`
        uint64_t scale = 0;
        int32_t last_star = -1;
        for (int32_t k = static_cast<int32_t>(off_str.n) - 1; k >= 0; --k) {
          if (off_str.p[k] == '*') { last_star = k; break; }
        }
        if (last_star >= 0) {
          uint64_t rv = 0;
          if (parse_int_literal(off_str.slice(static_cast<uint32_t>(last_star) + 1, off_str.n), rv)) scale = rv;
        }
        if (scale == 0) {
          int32_t first_star = off_str.find_char('*');
          if (first_star > 0) {
            uint64_t lv = 0;
            if (parse_int_literal(off_str.slice(0, static_cast<uint32_t>(first_star)), lv)) scale = lv;
          }
        }
        if (scale == 0 || scale % align_req != 0ULL) { res.all_aligned = false; break; }
      }
    }
    if (!res.all_aligned) break;
  }
  return res;
}

static bool is_libc_ptr_arg_fn(VolatileArena& a, const AVec<LibcCall>& all_body_libc, Str body_text, Str v_name) {
  for (uint32_t c = 0; c < all_body_libc.len; ++c) {
    const LibcCall& call = all_body_libc[c];
    for (uint32_t ai = 0; ai < call.arg_count; ++ai) {
      if (call.args[ai].index >= MAX_LIBC_SPEC_ARGS || call.spec[call.args[ai].index] == LIBC_NONE) continue;
      Str t;
      strip_simple_ptr_cast_if_any(strip_outer_parens(call.args[ai].text), t);
      if (strip_outer_parens(t).eq(v_name)) return true;
    }
  }
  if (has_delete_call_on(body_text, v_name)) return true;
  if (has_stpcpy_arg0(body_text, v_name)) return true;
  if (has_execl_arg(body_text, v_name)) return true;

  // __libc_start_main(...): arg 5 == v_name
  for (uint32_t i = 0; i < body_text.n; ++i) {
    if (i > 0 && is_word(body_text.p[i - 1])) continue;
    if (body_text.slice(i, body_text.n).starts_with_c("__libc_start_main")) {
      uint32_t p = i + 17;
      while (p < body_text.n && is_ws(body_text.p[p])) ++p;
      if (p < body_text.n && body_text.p[p] == '(') {
        int32_t cl = match_paren(body_text, p);
        if (cl > static_cast<int32_t>(p)) {
          AVec<Str> args;
          split_top(a, body_text.slice(p + 1, static_cast<uint32_t>(cl)), ',', args);
          if (args.len >= 6 && strip_outer_parens(args[5].trim()).eq(v_name)) return true;
        }
      }
    }
    if (body_text.slice(i, body_text.n).starts_with_c("syscall") && (i + 7 == body_text.n || !is_word(body_text.p[i + 7]))) {
      uint32_t p = i + 7;
      while (p < body_text.n && is_ws(body_text.p[p])) ++p;
      if (p < body_text.n && body_text.p[p] == '(') {
        int32_t cl = match_paren(body_text, p);
        if (cl > static_cast<int32_t>(p)) {
          AVec<Str> args;
          split_top(a, body_text.slice(p + 1, static_cast<uint32_t>(cl)), ',', args);
          if (args.len >= 3 && args[0].trim().eq_c("56") && strip_outer_parens(args[2].trim()).eq(v_name)) return true;
        }
      }
    }
  }
  return false;
}

static uint8_t check_alias_before_reassign(GlobalCtx& ctx, Str al, uint32_t copy_body_pos, int depth) {
  // returns 0=none, 1='char', 2='void'
  VolatileArena& a = *ctx.a;
  uint8_t found_kind = 0;
  for (uint32_t k = copy_body_pos + 1; k < ctx.body_count; ++k) {
    uint32_t idx = ctx.body_indices[k];
    Str line = ctx.codes[idx];
    if (!contains_sub(line, al)) continue;
    Str asg_rhs;
    bool is_asg = match_assign_stmt(line, al, asg_rhs);
    Str scan_text = is_asg ? asg_rhs : line;
    if (contains_sub(scan_text, al)) {
      if (has_unsafe_op_on(scan_text, al) || has_narrow_int_cast_on(scan_text, al) || has_bracket_ident(scan_text, al)) {
        return 0;
      }
      AVec<LibcCall> calls;
      find_libc_calls(a, scan_text, ctx.args, idx, calls);
      for (uint32_t c = 0; c < calls.len; ++c) {
        for (uint32_t ai = 0; ai < calls[c].arg_count; ++ai) {
          uint32_t aidx = calls[c].args[ai].index;
          if (aidx >= MAX_LIBC_SPEC_ARGS || calls[c].spec[aidx] == LIBC_NONE) continue;
          Str t;
          strip_simple_ptr_cast_if_any(strip_outer_parens(calls[c].args[ai].text), t);
          if (strip_outer_parens(t).eq(al)) {
            if (calls[c].spec[aidx] == LIBC_CHAR) found_kind = 1;
            else if (found_kind == 0) found_kind = 2;
          }
        }
      }
      if (has_execl_arg(scan_text, al) && found_kind == 0) found_kind = 1;
      Str cast_elem;
      if (match_fallback_ptr_cast_on(a, scan_text, al, false, &cast_elem)) {
        if (cast_elem.eq_c("char")) found_kind = 1;
        else if (found_kind == 0) found_kind = 2;
      }
      if (has_fnptr_call_on(scan_text, al) && found_kind == 0) found_kind = 2;
      if (depth == 0 && !is_asg) {
        // ^(?:(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|uintptr_t)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*AL\s*;$
        Str lhs_copy;
        LocalDecl ld;
        Str lhs2, rhs2;
        if (parse_local_decl(a, line, ld) && ld.has_init && is_int64_type(ld.type) && ld.init.trim().eq(al)) {
          lhs_copy = ld.name;
        } else if (match_any_assign_stmt(line, lhs2, rhs2) && rhs2.trim().eq(al)) {
          lhs_copy = lhs2;
        }
        if (!lhs_copy.empty() && !lhs_copy.eq(al) && !is_keyword(lhs_copy)) {
          uint8_t hop = check_alias_before_reassign(ctx, lhs_copy, k, 1);
          if (hop == 1) found_kind = 1;
          else if (hop != 0 && found_kind == 0) found_kind = hop;
        }
      }
    }
    if (is_asg) break;
  }
  return found_kind;
}

static bool match_alias_line(Str line, Str name, Str& out_al) {
  // (?:^|\s)([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\(\s*(?:unsigned\s+__int64|(?:const\s+)?(?:void|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|char|short|int|long)\s*\*)\s*\)\s*)?NAME\s*;$
  if (line.n < name.n + 4 || line.p[line.n - 1] != ';') return false;
  Str b = line.slice(0, line.n - 1).trim_end();
  if (b.n < name.n || !bytes_eq(b.p + (b.n - name.n), name.p, name.n)) return false;
  int32_t eq = -1;
  for (int32_t i = static_cast<int32_t>(b.n) - 1; i > 0; --i) {
    if (b.p[i] == '=' && (static_cast<uint32_t>(i) + 1 >= b.n || b.p[i + 1] != '=')) {
      char pr = b.p[i - 1];
      if (pr != '=' && pr != '!' && pr != '<' && pr != '>') { eq = i; break; }
    }
  }
  if (eq <= 0) return false;
  Str rhs = b.slice(static_cast<uint32_t>(eq) + 1, b.n).trim();
  if (!rhs.eq(name)) {
    // Check optional cast prefix
    if (rhs.n < 3 || rhs.p[0] != '(') return false;
    int32_t cl = match_paren(rhs, 0);
    if (cl < 2) return false;
    Str cty = rhs.slice(1, static_cast<uint32_t>(cl)).trim();
    Str after = rhs.slice(static_cast<uint32_t>(cl) + 1, rhs.n).trim();
    if (!after.eq(name)) return false;
    uint32_t p = 0, e = 0;
    bool ok_cty = false;
    if (match_kw_ws_local(cty, p, "unsigned") && p + 7 == cty.n && bytes_eq(cty.p + p, "__int64", 7)) {
      ok_cty = true;
    } else if (cty.n > 1 && cty.p[cty.n - 1] == '*') {
      Str ptr_base = cty.slice(0, cty.n - 1).trim();
      uint32_t cp = 0;
      match_kw_ws_local(ptr_base, cp, "const");
      Str tb = ptr_base.slice(cp, ptr_base.n).trim();
      ok_cty = tb.eq_c("void") || tb.eq_c("_BYTE") || tb.eq_c("_WORD") || tb.eq_c("_DWORD") ||
               tb.eq_c("_QWORD") || tb.eq_c("_OWORD") || tb.eq_c("char") || tb.eq_c("short") ||
               tb.eq_c("int") || tb.eq_c("long");
    }
    (void)e;
    if (!ok_cty) return false;
  }
  // Extract ident before `=`
  Str lhs = b.slice(0, static_cast<uint32_t>(eq)).trim_end();
  int32_t id_s = static_cast<int32_t>(lhs.n);
  while (id_s > 0 && is_ident_char(lhs.p[id_s - 1])) --id_s;
  if (id_s >= static_cast<int32_t>(lhs.n) || !is_ident_start(lhs.p[id_s])) return false;
  if (id_s > 0 && !is_ws(lhs.p[id_s - 1])) return false;
  Str al = lhs.slice(static_cast<uint32_t>(id_s), lhs.n);
  if (al.eq(name) || is_keyword(al)) return false;
  out_al = al;
  return true;
}

// Spill slot matcher for rule (d2)
enum SpillKind : uint8_t { SPILL_NONE = 0, SPILL_RAW_STACK = 1, SPILL_CAST_STACK = 2, SPILL_ARR_STACK = 3, SPILL_GLOBAL = 4 };

struct SpillSlot {
  SpillKind kind;
  Str       key; // digits or global_HEX
};

static bool match_spill_slot_at(Str s, uint32_t pos, const SpillSlot& slot, uint32_t& out_end) {
  uint32_t p = pos;
  if (slot.kind == SPILL_RAW_STACK) {
    // \*\(\s*_QWORD\s*\*\)\s*\(\s*stack_buf\s*\+\s*K\s*\)
    if (p + 2 > s.n || s.p[p] != '*' || s.p[p + 1] != '(') return false;
    p += 2;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (!s.slice(p, s.n).starts_with_c("_QWORD")) return false;
    p += 6;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p + 2 > s.n || s.p[p] != '*' || s.p[p + 1] != ')') return false;
    p += 2;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || s.p[p] != '(') return false;
    ++p;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (!s.slice(p, s.n).starts_with_c("stack_buf")) return false;
    p += 9;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || s.p[p] != '+') return false;
    ++p;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p + slot.key.n > s.n || !bytes_eq(s.p + p, slot.key.p, slot.key.n)) return false;
    p += slot.key.n;
    if (p < s.n && is_digit(s.p[p])) return false;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || s.p[p] != ')') return false;
    out_end = p + 1;
    return true;
  }
  if (slot.kind == SPILL_CAST_STACK) {
    // \*\(\s*\(\s*_QWORD\s*\*\)\s*stack_buf\s*\+\s*K\s*\)
    if (p + 2 > s.n || s.p[p] != '*' || s.p[p + 1] != '(') return false;
    p += 2;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || s.p[p] != '(') return false;
    ++p;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (!s.slice(p, s.n).starts_with_c("_QWORD")) return false;
    p += 6;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p + 2 > s.n || s.p[p] != '*' || s.p[p + 1] != ')') return false;
    p += 2;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (!s.slice(p, s.n).starts_with_c("stack_buf")) return false;
    p += 9;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || s.p[p] != '+') return false;
    ++p;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p + slot.key.n > s.n || !bytes_eq(s.p + p, slot.key.p, slot.key.n)) return false;
    p += slot.key.n;
    if (p < s.n && is_digit(s.p[p])) return false;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || s.p[p] != ')') return false;
    out_end = p + 1;
    return true;
  }
  if (slot.kind == SPILL_ARR_STACK) {
    if (!s.slice(p, s.n).starts_with_c("stack_buf[")) return false;
    p += 10;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p + slot.key.n > s.n || !bytes_eq(s.p + p, slot.key.p, slot.key.n)) return false;
    p += slot.key.n;
    if (p < s.n && is_digit(s.p[p])) return false;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || s.p[p] != ']') return false;
    out_end = p + 1;
    return true;
  }
  if (slot.kind == SPILL_GLOBAL) {
    // \*\(\s*_QWORD\s*\*\)\s*&global_HEX\b
    if (p + 2 > s.n || s.p[p] != '*' || s.p[p + 1] != '(') return false;
    p += 2;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (!s.slice(p, s.n).starts_with_c("_QWORD")) return false;
    p += 6;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p + 2 > s.n || s.p[p] != '*' || s.p[p + 1] != ')') return false;
    p += 2;
    while (p < s.n && is_ws(s.p[p])) ++p;
    if (p >= s.n || s.p[p] != '&') return false;
    ++p;
    if (p + slot.key.n > s.n || !bytes_eq(s.p + p, slot.key.p, slot.key.n)) return false;
    p += slot.key.n;
    if (p < s.n && is_word(s.p[p])) return false;
    out_end = p;
    return true;
  }
  return false;
}

static bool match_spill_write_line(Str line, Str name, SpillSlot& out_slot) {
  if (line.n < name.n + 6 || line.p[line.n - 1] != ';') return false;
  int32_t eq = line.find_char('=');
  if (eq <= 0 || (static_cast<uint32_t>(eq) + 1 < line.n && line.p[eq + 1] == '=')) return false;
  Str rhs = line.slice(static_cast<uint32_t>(eq) + 1, line.n - 1).trim();
  if (!rhs.eq(name)) return false;
  Str lhs = line.slice(0, static_cast<uint32_t>(eq)).trim();
  // Try all 4 spill patterns
  if (lhs.starts_with_c("stack_buf[") && lhs.p[lhs.n - 1] == ']') {
    Str k = lhs.slice(10, lhs.n - 1).trim();
    bool digits = k.n > 0;
    for (uint32_t i = 0; i < k.n; ++i) if (!is_digit(k.p[i])) { digits = false; break; }
    if (digits) { out_slot = {SPILL_ARR_STACK, k}; return true; }
  }
  if (lhs.starts_with_c("*(")) {
    // Check global
    int32_t amp = lhs.find_c("&global_");
    if (amp > 0) {
      Str gname = lhs.slice(static_cast<uint32_t>(amp) + 1, lhs.n);
      bool hex_ok = gname.n > 7;
      for (uint32_t i = 7; i < gname.n; ++i) if (!is_hex(gname.p[i])) { hex_ok = false; break; }
      if (hex_ok) {
        SpillSlot cand = {SPILL_GLOBAL, gname};
        uint32_t end = 0;
        if (match_spill_slot_at(lhs, 0, cand, end) && end == lhs.n) { out_slot = cand; return true; }
      }
    }
    // Check stack_buf + K
    int32_t plus = lhs.find_char('+');
    if (plus > 0) {
      uint32_t p = static_cast<uint32_t>(plus) + 1;
      while (p < lhs.n && is_ws(lhs.p[p])) ++p;
      uint32_t ks = p;
      while (p < lhs.n && is_digit(lhs.p[p])) ++p;
      if (p > ks) {
        Str k = lhs.slice(ks, p);
        uint32_t end = 0;
        SpillSlot c1 = {SPILL_RAW_STACK, k};
        if (match_spill_slot_at(lhs, 0, c1, end) && end == lhs.n) { out_slot = c1; return true; }
        SpillSlot c2 = {SPILL_CAST_STACK, k};
        if (match_spill_slot_at(lhs, 0, c2, end) && end == lhs.n) { out_slot = c2; return true; }
      }
    }
  }
  return false;
}

static bool has_slot_used_in_body(Str body_text, const SpillSlot& slot) {
  for (uint32_t i = 0; i < body_text.n; ++i) {
    uint32_t end = 0;
    if (!match_spill_slot_at(body_text, i, slot, end)) continue;
    // Check prefix before i for fnptr / deref / ptrcast
    int32_t p = static_cast<int32_t>(i) - 1;
    while (p >= 0 && is_ws(body_text.p[p])) --p;
    if (p >= 0 && body_text.p[p] == '(') { --p; while (p >= 0 && is_ws(body_text.p[p])) --p; }
    // Check optional `(...)` cast before slot in deref
    if (p >= 0 && body_text.p[p] == ')') {
      // Could be fnptr `(*)(...))` or `*(...*)` or `(...*)`
      // Walk back to matching '('
      int32_t d = 0, q = p;
      for (; q >= 0; --q) {
        if (body_text.p[q] == ')') d++;
        else if (body_text.p[q] == '(' && --d == 0) break;
      }
      if (q > 0 && body_text.p[q - 1] == '*') {
        // *(...*) slot
        Str inner = body_text.slice(static_cast<uint32_t>(q) + 1, static_cast<uint32_t>(p)).trim();
        if (inner.n > 0 && inner.p[inner.n - 1] == '*') return true;
      }
      // Check optional intermediate cast `(?:\([^)]*\)\s*)?` between `*(...*)` and slot
      if (q > 0) {
        int32_t p2 = q - 1;
        while (p2 >= 0 && is_ws(body_text.p[p2])) --p2;
        if (p2 >= 0 && body_text.p[p2] == '(') { --p2; while (p2 >= 0 && is_ws(body_text.p[p2])) --p2; }
        if (p2 >= 0 && body_text.p[p2] == ')') {
          int32_t d2 = 0, q2 = p2;
          for (; q2 >= 0; --q2) {
            if (body_text.p[q2] == ')') d2++;
            else if (body_text.p[q2] == '(' && --d2 == 0) break;
          }
          if (q2 > 0 && body_text.p[q2 - 1] == '*') {
            Str inner2 = body_text.slice(static_cast<uint32_t>(q2) + 1, static_cast<uint32_t>(p2)).trim();
            if (inner2.n > 0 && inner2.p[inner2.n - 1] == '*') return true;
          }
        }
      }
      if (q >= 0) {
        Str inner = body_text.slice(static_cast<uint32_t>(q) + 1, static_cast<uint32_t>(p)).trim();
        if (inner.n > 0 && inner.p[inner.n - 1] == '*') {
          // ptr cast
          Str tb = inner.slice(0, inner.n - 1).trim();
          uint32_t tp = 0;
          match_kw_ws_local(tb, tp, "const");
          Str ty = tb.slice(tp, tb.n).trim();
          if (ty.eq_c("void") || elem_size_of(ty) > 0 || ty.starts_with_c("unsigned ")) return true;
        }
        // fnptr: `(*)(...))` ending at p
        if (body_text.slice(static_cast<uint32_t>(q), static_cast<uint32_t>(p) + 1).find_c("(*)") >= 0) return true;
      }
    }
  }
  return false;
}

static bool has_null_check_in_body(Str body_text, Str v_name) {
  // (?:\bV\s*[!=]=\s*0\b|\b0\s*[!=]=\s*V\b|!\s*V\b|\b(?:if|while)\s*\(\s*V\s*\))
  for (uint32_t i = 0; i < body_text.n; ++i) {
    if (!(i + v_name.n <= body_text.n && body_text.p[i] == v_name.p[0] &&
          bytes_eq(body_text.p + i, v_name.p, v_name.n) &&
          (i == 0 || !is_word(body_text.p[i - 1])) &&
          (i + v_name.n == body_text.n || !is_word(body_text.p[i + v_name.n])))) continue;
    uint32_t after = i + v_name.n;
    // V == 0 / V != 0
    uint32_t q = after;
    while (q < body_text.n && is_ws(body_text.p[q])) ++q;
    if (q + 2 < body_text.n && (body_text.p[q] == '=' || body_text.p[q] == '!') && body_text.p[q + 1] == '=') {
      q += 2;
      while (q < body_text.n && is_ws(body_text.p[q])) ++q;
      if (q < body_text.n && body_text.p[q] == '0' && (q + 1 == body_text.n || !is_word(body_text.p[q + 1]))) return true;
    }
    // 0 == V / 0 != V
    int32_t p = static_cast<int32_t>(i) - 1;
    while (p >= 0 && is_ws(body_text.p[p])) --p;
    if (p >= 1 && body_text.p[p] == '=' && (body_text.p[p - 1] == '=' || body_text.p[p - 1] == '!')) {
      p -= 2;
      while (p >= 0 && is_ws(body_text.p[p])) --p;
      if (p >= 0 && body_text.p[p] == '0' && (p == 0 || !is_word(body_text.p[p - 1]))) return true;
    }
    // !V
    p = static_cast<int32_t>(i) - 1;
    while (p >= 0 && is_ws(body_text.p[p])) --p;
    if (p >= 0 && body_text.p[p] == '!') return true;
    // if (V) / while (V)
    if (p >= 0 && body_text.p[p] == '(') {
      q = after;
      while (q < body_text.n && is_ws(body_text.p[q])) ++q;
      if (q < body_text.n && body_text.p[q] == ')') {
        --p;
        while (p >= 0 && is_ws(body_text.p[p])) --p;
        if (p >= 1 && body_text.p[p - 1] == 'i' && body_text.p[p] == 'f' && (p == 1 || !is_word(body_text.p[p - 2]))) return true;
        if (p >= 4 && bytes_eq(body_text.p + p - 4, "while", 5) && (p == 4 || !is_word(body_text.p[p - 5]))) return true;
      }
    }
  }
  return false;
}

static bool has_helper_call_arg(Str body_text, Str v_name) {
  // \b(?!if\b|while\b|for\b|switch\b|return\b)[A-Za-z_][A-Za-z0-9_]*\s*\([^;]*\bV\b
  for (uint32_t i = 0; i < body_text.n; ++i) {
    if (!is_ident_start(body_text.p[i]) || (i > 0 && is_word(body_text.p[i - 1]))) continue;
    uint32_t s = i;
    while (i < body_text.n && is_ident_char(body_text.p[i])) ++i;
    Str fn = body_text.slice(s, i);
    if (fn.eq_c("if") || fn.eq_c("while") || fn.eq_c("for") || fn.eq_c("switch") || fn.eq_c("return")) continue;
    uint32_t q = i;
    while (q < body_text.n && is_ws(body_text.p[q])) ++q;
    if (q >= body_text.n || body_text.p[q] != '(') continue;
    uint32_t e = q + 1;
    while (e < body_text.n && body_text.p[e] != ';') ++e;
    if (body_text.slice(q + 1, e).has_word(v_name)) return true;
  }
  return false;
}

static bool is_mem_size_arg(Str body_text, Str v_name) {
  static const char* const kMemFns[] = {
    "memcpy", "memmove", "memset", "memcmp", "bcopy", "strncpy", "strncmp", "strncat",
    "read", "write", "fread", "fwrite",
  };
  for (uint32_t i = 0; i < body_text.n; ++i) {
    if (!is_ident_start(body_text.p[i]) || (i > 0 && is_word(body_text.p[i - 1]))) continue;
    uint32_t s = i;
    while (i < body_text.n && is_ident_char(body_text.p[i])) ++i;
    Str fn = body_text.slice(s, i);
    bool match_fn = false;
    for (uint32_t k = 0; k < sizeof(kMemFns) / sizeof(kMemFns[0]); ++k) {
      if (fn.eq_c(kMemFns[k])) { match_fn = true; break; }
    }
    if (!match_fn) continue;
    uint32_t q = i;
    while (q < body_text.n && is_ws(body_text.p[q])) ++q;
    if (q >= body_text.n || body_text.p[q] != '(') continue;
    uint32_t e = q + 1;
    while (e < body_text.n && body_text.p[e] != ';') ++e;
    Str sub = body_text.slice(q + 1, e);
    for (uint32_t j = 0; j < sub.n; ++j) {
      if (sub.p[j] != ',') continue;
      uint32_t r = j + 1;
      while (r < sub.n && is_ws(sub.p[r])) ++r;
      if (r + v_name.n <= sub.n && bytes_eq(sub.p + r, v_name.p, v_name.n)) {
        r += v_name.n;
        while (r < sub.n && is_ws(sub.p[r])) ++r;
        if (r < sub.n && (sub.p[r] == ',' || sub.p[r] == ')')) return true;
      }
    }
  }
  return false;
}

static bool has_null_early_ret(Str body_text, Str v_name) {
  // if\s*\(\s*(?:V\s*==\s*0|0\s*==\s*V|!\s*V)\s*\)\s*(?:\{?\s*\n\s*)?return\s+(?:-1(?:U?LL)?|0|0xFFFFFFFF(?:U?LL|U)?)\s*;
  for (uint32_t i = 0; i + 6 < body_text.n; ++i) {
    if (!(body_text.p[i] == 'i' && body_text.p[i + 1] == 'f' &&
          (i == 0 || !is_word(body_text.p[i - 1])) && !is_word(body_text.p[i + 2]))) continue;
    uint32_t p = i + 2;
    while (p < body_text.n && is_ws(body_text.p[p])) ++p;
    if (p >= body_text.n || body_text.p[p] != '(') continue;
    int32_t cl = match_paren(body_text, p);
    if (cl < 0) continue;
    Str cond = body_text.slice(p + 1, static_cast<uint32_t>(cl)).trim();
    if (cond.empty()) continue;
    bool is_null_cond = false;
    if (cond.p[0] == '!' && cond.slice(1, cond.n).trim().eq(v_name)) is_null_cond = true;
    else {
      int32_t eq = cond.find_c("==");
      if (eq > 0) {
        Str l = cond.slice(0, static_cast<uint32_t>(eq)).trim();
        Str r = cond.slice(static_cast<uint32_t>(eq) + 2, cond.n).trim();
        if ((l.eq(v_name) && r.eq_c("0")) || (l.eq_c("0") && r.eq(v_name))) is_null_cond = true;
      }
    }
    if (!is_null_cond) continue;
    uint32_t q = static_cast<uint32_t>(cl) + 1;
    while (q < body_text.n && is_ws(body_text.p[q])) ++q;
    if (q < body_text.n && body_text.p[q] == '{') {
      ++q;
      bool saw_nl = false;
      while (q < body_text.n && is_ws(body_text.p[q])) {
        if (body_text.p[q] == '\n') saw_nl = true;
        ++q;
      }
      if (!saw_nl) continue;
    }
    if (!match_kw_ws_local(body_text, q, "return")) continue;
    uint32_t vs = q;
    while (q < body_text.n && !is_ws(body_text.p[q]) && body_text.p[q] != ';') ++q;
    Str rv = body_text.slice(vs, q);
    while (q < body_text.n && is_ws(body_text.p[q])) ++q;
    if (q < body_text.n && body_text.p[q] == ';') {
      if (rv.eq_c("0") || rv.eq_c("-1") || rv.eq_c("-1LL") || rv.eq_c("-1ULL") ||
          rv.eq_c("0xFFFFFFFF") || rv.eq_c("0xFFFFFFFFU") || rv.eq_c("0xFFFFFFFFLL") || rv.eq_c("0xFFFFFFFFULL")) {
        return true;
      }
    }
  }
  return false;
}

static bool match_global_store_line(Str line, Str v_name) {
  // ^global_[0-9A-Fa-f]+\s*=\s*V\s*;$
  if (!line.starts_with_c("global_") || line.p[line.n - 1] != ';') return false;
  uint32_t p = 7;
  while (p < line.n && is_hex(line.p[p])) ++p;
  if (p == 7) return false;
  while (p < line.n && is_ws(line.p[p])) ++p;
  if (p >= line.n || line.p[p] != '=' || (p + 1 < line.n && line.p[p + 1] == '=')) return false;
  Str rhs = line.slice(p + 1, line.n - 1).trim();
  return rhs.eq(v_name);
}

static bool match_global_ptr_init(Str line, Str& out_var) {
  // ^(?:_QWORD\s*\*\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\(\s*_QWORD\s*\*\s*\)\s*)?&global_[0-9A-Fa-f]+\s*;$
  if (line.n < 12 || line.p[line.n - 1] != ';') return false;
  uint32_t p = 0;
  if (line.starts_with_c("_QWORD")) {
    uint32_t q = 6;
    while (q < line.n && is_ws(line.p[q])) ++q;
    if (q < line.n && line.p[q] == '*') {
      ++q;
      while (q < line.n && is_ws(line.p[q])) ++q;
      p = q;
    }
  }
  if (p >= line.n || !is_ident_start(line.p[p])) return false;
  uint32_t vs = p;
  while (p < line.n && is_ident_char(line.p[p])) ++p;
  Str var = line.slice(vs, p);
  while (p < line.n && is_ws(line.p[p])) ++p;
  if (p >= line.n || line.p[p] != '=' || (p + 1 < line.n && line.p[p + 1] == '=')) return false;
  Str rhs = line.slice(p + 1, line.n - 1).trim();
  if (rhs.starts_with_c("(")) {
    int32_t cl = match_paren(rhs, 0);
    if (cl < 2) return false;
    Str cty = rhs.slice(1, static_cast<uint32_t>(cl)).trim();
    if (cty.n < 7 || cty.p[cty.n - 1] != '*') return false;
    if (!cty.slice(0, cty.n - 1).trim().eq_c("_QWORD")) return false;
    rhs = rhs.slice(static_cast<uint32_t>(cl) + 1, rhs.n).trim();
  }
  if (!rhs.starts_with_c("&global_") || rhs.n <= 8) return false;
  for (uint32_t i = 8; i < rhs.n; ++i) if (!is_hex(rhs.p[i])) return false;
  out_var = var;
  return true;
}

static Str replace_sig_ret_to_ptr(VolatileArena& a, Str sig_code, Str new_ret_elem) {
  // ^((?:(?:static|inline|extern)\s+)*)(?:unsigned\s+__int64|__int64|uint64_t|uint64|int64_t|uintptr_t)\s+(?=[A-Za-z_])
  uint32_t p = 0;
  for (;;) {
    uint32_t save = p;
    if (match_kw_ws_local(sig_code, p, "static") ||
        match_kw_ws_local(sig_code, p, "inline") ||
        match_kw_ws_local(sig_code, p, "extern")) continue;
    p = save;
    break;
  }
  uint32_t prefix_end = p;
  uint32_t q = p;
  if (match_kw_ws_local(sig_code, q, "unsigned")) {
    if (!sig_code.slice(q, sig_code.n).starts_with_c("__int64")) return sig_code;
    q += 7;
  } else {
    static const char* const kTys[] = {"__int64", "uint64_t", "uint64", "int64_t", "uintptr_t"};
    bool matched = false;
    for (uint32_t k = 0; k < 5; ++k) {
      Str ks = str_c(kTys[k]);
      if (q + ks.n <= sig_code.n && bytes_eq(sig_code.p + q, ks.p, ks.n) &&
          (q + ks.n == sig_code.n || !is_word(sig_code.p[q + ks.n]))) {
        q += ks.n;
        matched = true;
        break;
      }
    }
    if (!matched) return sig_code;
  }
  if (q >= sig_code.n || !is_ws(sig_code.p[q])) return sig_code;
  while (q < sig_code.n && is_ws(sig_code.p[q])) ++q;
  if (q >= sig_code.n || !is_ident_start(sig_code.p[q])) return sig_code;

  StrBuf sb;
  sb.push_str(a, sig_code.slice(0, prefix_end));
  sb.push_str(a, new_ret_elem);
  sb.push_c(a, " *");
  sb.push_str(a, sig_code.slice(q, sig_code.n));
  return sb.view();
}

void run_fallback_struct_ptrs(GlobalCtx& ctx) {
  VolatileArena& a = *ctx.a;
  ParsedSig cur_sig;
  if (!parse_signature(a, ctx.codes[ctx.sig_idx], cur_sig)) return;

  Str body_text = join_body_lines(a, ctx, false);
  Str non_decl_body_text = join_body_lines(a, ctx, true);

  AVec<LibcCall> all_body_libc;
  AVec<DerefCastSpan> all_body_spans;
  for (uint32_t i = 0; i < ctx.body_count; ++i) {
    uint32_t idx = ctx.body_indices[i];
    Str c = ctx.codes[idx];
    if (c.find_char('(') >= 0) find_libc_calls(a, c, ctx.args, idx, all_body_libc);
    if (c.find_char('*') >= 0) find_deref_and_cast_spans(a, c, all_body_spans);
  }

  bool body_has_bracket = body_text.find_char('[') >= 0;
  bool body_has_plus = body_text.find_char('+') >= 0;

  auto is_unsafe_int_usage = [&](Str v_name) -> bool {
    if (has_unsafe_op_on(non_decl_body_text, v_name)) return true;
    if (has_narrow_int_cast_on(body_text, v_name)) return true;
    if (body_has_bracket && has_bracket_ident(body_text, v_name)) return true;
    if (body_has_plus && ctx.all_ptrs.len > 0) {
      for (uint32_t k = 0; k < ctx.all_ptrs.len; ++k) {
        if (!ctx.all_ptrs[k].name.eq(v_name) && has_plus_pair(body_text, v_name, ctx.all_ptrs[k].name)) return true;
      }
    }
    return false;
  };

  bool is_cxx_thunk = false;
  {
    uint32_t p = 0;
    if (cur_sig.name.starts_with_c("non-")) p = 4;
    if (match_kw_ws_local(cur_sig.name, p, "virtual") &&
        match_kw_ws_local(cur_sig.name, p, "thunk") &&
        match_kw_ws_local(cur_sig.name, p, "to")) is_cxx_thunk = true;
  }
  bool is_cxx_mangled = is_cxx_mangled_method_name(cur_sig.name);
  bool is_cxx_std_ref = is_cxx_std_ref_fn(cur_sig.name);
  bool is_cxx_method = is_cxx_thunk || is_cxx_mangled ||
                       (cur_sig.name.find_c("::") >= 0 &&
                        (!cur_sig.name.starts_with_c("std::") || is_std_member_name(cur_sig.name)));
  bool is_cxx_any = is_cxx_method || is_cxx_std_ref || cur_sig.name.starts_with_c("std::") ||
                    cur_sig.name.starts_with_c("_Z") || cur_sig.name.starts_with_c("Z");

  struct IdxNameFix { uint32_t idx; Str name; };
  struct CharSubFix { uint32_t idx; Str lhs; Str name; };
  struct AliasRec { Str al; uint32_t body_pos; uint32_t rec_idx; };

  bool sig_changed = false;
  AVec<IdxNameFix> fnptr_self_fixups;
  AVec<IdxNameFix> glob_store_fixups;
  AVec<IdxNameFix> u64_copy_fixups;
  AVec<CharSubFix> char_sub_fixups;
  AVec<PromotedInfo> fallback_promoted_typed;

  Str* new_param_types = a.alloc_n<Str>(cur_sig.param_count ? cur_sig.param_count : 1);
  if (!new_param_types) return;

  for (uint32_t p_idx = 0; p_idx < cur_sig.param_count; ++p_idx) {
    const SigParam& p = cur_sig.params[p_idx];
    new_param_types[p_idx] = p.type;
    Str name = p.name;

    if (!is_int64_type(p.type)) {
      uint32_t up = 0;
      if (p_idx == 0 && is_cxx_method && match_kw_ws_local(p.type, up, "unsigned") &&
          p.type.slice(up, p.type.n).eq_c("int") && !contains_sub(body_text, name)) {
        sig_changed = true;
        new_param_types[p_idx] = str_c("void *");
      }
      continue;
    }

    if (!contains_sub(body_text, name)) {
      bool is_it_p1 = (p_idx >= 1 && is_itanium_ref_or_ptr_param1(cur_sig.name) &&
                       (name.eq_c("__h") || name.eq_c("__in") || name.eq_c("__head") || name.eq_c("__t") || name.eq_c("__u")));
      if (is_cxx_any && (name.eq_c("this") || (p_idx == 0 && is_cxx_method) || is_it_p1)) {
        sig_changed = true;
        new_param_types[p_idx] = str_c("void *");
      }
      continue;
    }
    if (is_unsafe_int_usage(name)) continue;

    bool is_direct_return = false;
    for (uint32_t i = 0; i + 7 < body_text.n; ++i) {
      if ((i == 0 || !is_word(body_text.p[i - 1])) &&
          bytes_eq(body_text.p + i, "return", 6) && is_ws(body_text.p[i + 6])) {
        uint32_t q = i + 6;
        while (q < body_text.n && is_ws(body_text.p[q])) ++q;
        if (q + name.n <= body_text.n && bytes_eq(body_text.p + q, name.p, name.n)) {
          q += name.n;
          while (q < body_text.n && is_ws(body_text.p[q])) ++q;
          if (q < body_text.n && body_text.p[q] == ';') { is_direct_return = true; break; }
        }
      }
    }
    bool is_cxx_z_nk_st = false;
    {
      uint32_t zp = 0;
      if (zp < cur_sig.name.n && cur_sig.name.p[zp] == '_') ++zp;
      if (cur_sig.name.slice(zp, cur_sig.name.n).starts_with_c("ZN")) {
        uint32_t q = zp + 2;
        if (q < cur_sig.name.n && cur_sig.name.p[q] == 'K') ++q;
        if (cur_sig.name.slice(q, cur_sig.name.n).starts_with_c("St")) is_cxx_z_nk_st = true;
      }
    }
    bool is_cxx_ref_param = is_cxx_any && (
      name.eq_c("this") ||
      (p_idx == 0 && (is_cxx_method || is_cxx_std_ref || is_cxx_z_nk_st)) ||
      (p_idx == 1 && is_itanium_ref_or_ptr_param1(cur_sig.name)) ||
      (p_idx == 0 && has_itanium_z_e_rop(cur_sig.name))
    );
    if (is_direct_return && !is_cxx_ref_param) continue;

    // Subtraction check
    if (has_sub_use_on(body_text, name)) {
      AVec<Str> char_ret_vars;
      for (uint32_t bi = 0; bi < ctx.body_count; ++bi) {
        Str lhs, rhs;
        if (!match_any_assign_stmt(ctx.codes[ctx.body_indices[bi]], lhs, rhs)) continue;
        Str r = rhs.trim();
        uint32_t ulen = 0;
        if (match_u64_cast_prefix(r, ulen)) r = r.slice(ulen, r.n).trim();
        uint32_t fp = 0;
        while (fp < r.n && is_ident_char(r.p[fp])) ++fp;
        Str fn = r.slice(0, fp);
        if (fn.eq_c("strchr") || fn.eq_c("strrchr") || fn.eq_c("strstr") || fn.eq_c("strpbrk") ||
            fn.eq_c("memchr") || fn.eq_c("memrchr") || fn.eq_c("stpcpy") || fn.eq_c("stpncpy")) {
          while (fp < r.n && is_ws(r.p[fp])) ++fp;
          if (fp < r.n && r.p[fp] == '(') {
            ++fp;
            while (fp < r.n && is_ws(r.p[fp])) ++fp;
            if (fp + name.n <= r.n && bytes_eq(r.p + fp, name.p, name.n) &&
                (fp + name.n == r.n || !is_word(r.p[fp + name.n]))) {
              add_unique_str(a, char_ret_vars, lhs);
            }
          }
        }
      }
      if (char_ret_vars.len > 0) {
        AVec<CharSubFix> sub_lines;
        bool all_sub_safe = true;
        for (uint32_t bi = 0; bi < ctx.body_count; ++bi) {
          uint32_t ridx = ctx.body_indices[bi];
          Str lc = ctx.codes[ridx];
          if (!contains_sub(lc, name) || !has_sub_use_on(lc, name)) continue;
          // ^([A-Za-z_][A-Za-z0-9_]*)\s*-=\s*NAME\s*;$
          bool matched_sub = false;
          if (lc.n >= name.n + 4 && is_ident_start(lc.p[0]) && lc.p[lc.n - 1] == ';') {
            uint32_t q = 1;
            while (q < lc.n && is_ident_char(lc.p[q])) ++q;
            Str lhs = lc.slice(0, q);
            while (q < lc.n && is_ws(lc.p[q])) ++q;
            if (q + 2 < lc.n && lc.p[q] == '-' && lc.p[q + 1] == '=') {
              Str rhs = lc.slice(q + 2, lc.n - 1).trim();
              if (rhs.eq(name) && has_str(char_ret_vars, lhs)) {
                sub_lines.push(a, {ridx, lhs, name});
                matched_sub = true;
              }
            }
          }
          if (!matched_sub) { all_sub_safe = false; break; }
        }
        // Check no `\bname\s*\+|\+\s*name\b`
        bool has_plus_name = false;
        for (uint32_t i = 0; i < body_text.n; ++i) {
          if (i + name.n <= body_text.n && body_text.p[i] == name.p[0] && bytes_eq(body_text.p + i, name.p, name.n)) {
            if (i == 0 || !is_word(body_text.p[i - 1])) {
              uint32_t q = i + name.n;
              while (q < body_text.n && is_ws(body_text.p[q])) ++q;
              if (q < body_text.n && body_text.p[q] == '+') { has_plus_name = true; break; }
            }
            if (i + name.n == body_text.n || !is_word(body_text.p[i + name.n])) {
              int32_t pr = static_cast<int32_t>(i) - 1;
              while (pr >= 0 && is_ws(body_text.p[pr])) --pr;
              if (pr >= 0 && body_text.p[pr] == '+') { has_plus_name = true; break; }
            }
          }
        }
        if (all_sub_safe && sub_lines.len > 0 && !has_plus_name) {
          for (uint32_t k = 0; k < sub_lines.len; ++k) char_sub_fixups.push(a, sub_lines[k]);
          sig_changed = true;
          new_param_types[p_idx] = str_c("const char *");
        }
      }
      continue;
    }

    if (has_nonzero_rel_cmp(body_text, name)) continue;
    if (has_signed_term_end(body_text, name)) continue;

    bool has_add_sub = has_add_sub_on(body_text, name);
    bool has_fnptr = has_fnptr_call_on(body_text, name);

    bool is_reassigned = false;
    for (uint32_t bi = 0; bi < ctx.body_count; ++bi) {
      Str line = ctx.codes[ctx.body_indices[bi]];
      if (contains_sub(line, name) && line_reassigns_var(line, name)) { is_reassigned = true; break; }
    }
    if (is_reassigned) {
      if (!has_add_sub && has_fnptr) {
        AVec<uint32_t> assign_lines;
        for (uint32_t bi = 0; bi < ctx.body_count; ++bi) {
          Str rhs;
          if (match_assign_stmt(ctx.codes[ctx.body_indices[bi]], name, rhs)) assign_lines.push(a, ctx.body_indices[bi]);
        }
        if (assign_lines.len == 1 && !has_step_or_inc_on(body_text, name)) {
          Str rhs;
          if (match_assign_stmt(ctx.codes[assign_lines[0]], name, rhs) &&
              rhs.starts_with_c("((") && has_fnptr_call_on(rhs, name)) {
            fnptr_self_fixups.push(a, {assign_lines[0], name});
            sig_changed = true;
            new_param_types[p_idx] = str_c("void *");
          }
        }
      }
      continue;
    }

    // Collect local aliases
    AVec<AliasRec> alias_lines;
    AVec<Str> aliases;
    for (uint32_t k = 0; k < ctx.body_count; ++k) {
      Str al;
      if (match_alias_line(ctx.codes[ctx.body_indices[k]], name, al)) {
        alias_lines.push(a, {al, k, ctx.body_indices[k]});
        add_unique_str(a, aliases, al);
      }
    }

    // Before-reassignment alias promotion
    if (aliases.len == 1 && alias_lines.len == 1 && !has_add_sub) {
      uint32_t use_count = 0;
      uint32_t only_use_rec = 0;
      for (uint32_t bi = 0; bi < ctx.body_count; ++bi) {
        if (contains_ident(ctx.codes[ctx.body_indices[bi]], name)) {
          use_count++;
          only_use_rec = ctx.body_indices[bi];
        }
      }
      if (use_count == 1 && only_use_rec == alias_lines[0].rec_idx) {
        uint8_t bk = check_alias_before_reassign(ctx, alias_lines[0].al, alias_lines[0].body_pos, 0);
        if (bk != 0) {
          Str al_ty = lookup_var_type(ctx.var_types, alias_lines[0].al);
          if (!al_ty.empty() && is_int64_type(al_ty)) {
            u64_copy_fixups.push(a, {alias_lines[0].rec_idx, name});
          }
          sig_changed = true;
          new_param_types[p_idx] = (bk == 1) ? str_c("char *") : str_c("void *");
          continue;
        }
      }
    }

    bool alias_unsafe = false;
    for (uint32_t k = 0; k < aliases.len; ++k) {
      if (is_unsafe_int_usage(aliases[k]) || has_sub_use_on(body_text, aliases[k])) { alias_unsafe = true; break; }
    }
    if (alias_unsafe) continue;

    // (a) Function pointer call
    if (has_fnptr && !has_add_sub) {
      sig_changed = true;
      new_param_types[p_idx] = str_c("void *");
      continue;
    }

    // (b) Aligned deref(s) or explicit pointer cast
    AlignedDerefInfo deref_info = check_aligned_derefs(a, all_body_spans, body_text, cur_sig, name);
    bool has_zero_deref = has_zero_offset_deref_on(body_text, name);
    bool has_ptr_cast = match_fallback_ptr_cast_on(a, body_text, name, true, nullptr);
    bool has_uncovered_arith = false;
    if (has_add_sub) {
      for (uint32_t bi = 0; bi < ctx.body_count && !has_uncovered_arith; ++bi) {
        uint32_t bidx = ctx.body_indices[bi];
        if (ctx.is_decl_rec[bidx]) continue;
        Str line = ctx.codes[bidx];
        if (!contains_sub(line, name) || !contains_ident(line, name)) continue;
        AVec<DerefCastSpan> lspans;
        find_deref_and_cast_spans(a, line, lspans);
        StrBuf stripped;
        uint32_t pos = 0u;
        for (uint32_t si = 0u; si < lspans.len; ++si) {
          if (lspans[si].start >= pos) {
            stripped.push_str(a, line.slice(pos, lspans[si].start));
            stripped.push_ch(a, ' ');
            pos = lspans[si].end;
          }
        }
        if (pos < line.n) stripped.push_str(a, line.slice(pos, line.n));
        if (has_add_sub_on(stripped.view(), name)) {
          has_uncovered_arith = true;
        }
      }
    }
    if (has_uncovered_arith) continue;
    if (deref_info.count > 0 && !deref_info.all_aligned && !has_zero_deref && !has_ptr_cast) continue;
    if ((deref_info.count >= 1 && (deref_info.all_aligned || has_zero_deref)) || has_ptr_cast) {
      sig_changed = true;
      for (uint32_t k = 0; k < alias_lines.len; ++k) {
        Str al_ty = lookup_var_type(ctx.var_types, alias_lines[k].al);
        if (!al_ty.empty() && al_ty.p[al_ty.n - 1] != '*' && ctx.codes[alias_lines[k].rec_idx].find_c("*)") < 0) {
          u64_copy_fixups.push(a, {alias_lines[k].rec_idx, name});
        }
      }
      if (!has_add_sub && deref_info.count >= 1 && deref_info.elems.len == 1) {
        Str only_elem = deref_info.elems[0];
        uint32_t sz = elem_size_of(only_elem);
        if (sz > 0) {
          fallback_promoted_typed.push(a, {name, only_elem, sz, false, 0, true});
          StrBuf tb;
          tb.push_str(a, only_elem);
          tb.push_c(a, " *");
          new_param_types[p_idx] = tb.view();
          continue;
        }
      }
      Str chosen = has_add_sub ? str_c("_BYTE *") : (deref_info.sizes.len >= 2 ? str_c("_BYTE *") : str_c("void *"));
      if (chosen.eq_c("void *")) {
        fallback_promoted_typed.push(a, {name, str_c("void"), 0, true, 0, true});
      }
      new_param_types[p_idx] = chosen;
      continue;
    }

    // (c) Direct libc ptr arg
    if (!has_add_sub && is_libc_ptr_arg_fn(a, all_body_libc, body_text, name)) {
      sig_changed = true;
      new_param_types[p_idx] = str_c("void *");
      continue;
    }

    // (d) Copy-through local alias (up to 2 hops)
    if (aliases.len > 0 && !has_add_sub) {
      AVec<Str> hop_aliases;
      for (uint32_t k = 0; k < aliases.len; ++k) hop_aliases.push(a, aliases[k]);
      for (uint32_t k = 0; k < aliases.len; ++k) {
        Str al = aliases[k];
        for (uint32_t i = 0; i < body_text.n; ++i) {
          if (!is_ident_start(body_text.p[i]) || (i > 0 && is_word(body_text.p[i - 1]))) continue;
          uint32_t ls = i;
          while (i < body_text.n && is_ident_char(body_text.p[i])) ++i;
          Str lhs = body_text.slice(ls, i);
          uint32_t q = i;
          while (q < body_text.n && is_ws(body_text.p[q])) ++q;
          if (q >= body_text.n || body_text.p[q] != '=' || (q + 1 < body_text.n && body_text.p[q + 1] == '=')) continue;
          ++q;
          while (q < body_text.n && is_ws(body_text.p[q])) ++q;
          if (q + al.n <= body_text.n && bytes_eq(body_text.p + q, al.p, al.n)) {
            q += al.n;
            while (q < body_text.n && is_ws(body_text.p[q])) ++q;
            if (q < body_text.n && body_text.p[q] == ';') {
              if (!lhs.eq(name) && !is_keyword(lhs)) add_unique_str(a, hop_aliases, lhs);
            }
          }
        }
      }
      bool promoted_d = false;
      for (uint32_t k = 0; k < hop_aliases.len; ++k) {
        Str al = hop_aliases[k];
        AlignedDerefInfo al_deref = check_aligned_derefs(a, all_body_spans, body_text, cur_sig, al);
        if (al_deref.count > 0 && !al_deref.all_aligned) continue;
        bool al_cast = match_fallback_ptr_cast_on(a, body_text, al, false, nullptr);
        bool al_fnptr = has_fnptr_call_on(body_text, al);
        bool al_libc = is_libc_ptr_arg_fn(a, all_body_libc, body_text, al);
        if ((al_deref.count >= 1 && al_deref.all_aligned) || al_cast || al_fnptr || al_libc) {
          sig_changed = true;
          new_param_types[p_idx] = str_c("void *");
          promoted_d = true;
          break;
        }
      }
      if (promoted_d) continue;
    }

    // (d2) Spilled to stack_buf or global 64-bit slot
    if (!has_add_sub) {
      int32_t spill_rec_idx = -1;
      SpillSlot slot = {SPILL_NONE, {nullptr, 0}};
      for (uint32_t k = 0; k < ctx.body_count; ++k) {
        uint32_t bi = ctx.body_indices[k];
        if (!contains_sub(ctx.codes[bi], name)) continue;
        if (match_spill_write_line(ctx.codes[bi], name, slot)) {
          spill_rec_idx = static_cast<int32_t>(bi);
          break;
        }
      }
      if (spill_rec_idx >= 0 && slot.kind != SPILL_NONE) {
        uint32_t write_count = 0;
        for (uint32_t k = 0; k < ctx.body_count; ++k) {
          Str lc = ctx.codes[ctx.body_indices[k]];
          uint32_t end = 0;
          if (match_spill_slot_at(lc, 0, slot, end)) {
            while (end < lc.n && is_ws(lc.p[end])) ++end;
            if (end < lc.n && lc.p[end] == '=' && (end + 1 >= lc.n || lc.p[end + 1] != '=')) write_count++;
          }
        }
        if (write_count == 1 || slot.kind == SPILL_RAW_STACK) {
          uint8_t spill_kind = has_slot_used_in_body(body_text, slot) ? 2 : 0; // 1=const char, 2=void
          if (spill_kind == 0) {
            for (uint32_t c = 0; c < all_body_libc.len && spill_kind == 0; ++c) {
              for (uint32_t ai = 0; ai < all_body_libc[c].arg_count; ++ai) {
                uint32_t aidx = all_body_libc[c].args[ai].index;
                if (aidx >= MAX_LIBC_SPEC_ARGS || all_body_libc[c].spec[aidx] == LIBC_NONE) continue;
                Str t;
                strip_simple_ptr_cast_if_any(strip_outer_parens(all_body_libc[c].args[ai].text), t);
                Str st = strip_outer_parens(t);
                uint32_t end = 0;
                if (match_spill_slot_at(st, 0, slot, end) && end == st.n) {
                  spill_kind = (all_body_libc[c].spec[aidx] == LIBC_CHAR) ? 1 : 2;
                  break;
                }
              }
            }
          }
          if (spill_kind == 0) {
            for (uint32_t k = 0; k < ctx.body_count; ++k) {
              Str lc = ctx.codes[ctx.body_indices[k]];
              if (lc.n < 6 || lc.p[lc.n - 1] != ';') continue;
              Str lhs_v, rhs_v;
              LocalDecl ld;
              if (parse_local_decl(a, lc, ld) && ld.has_init && is_int64_type(ld.type)) {
                lhs_v = ld.name; rhs_v = ld.init.trim();
              } else if (match_any_assign_stmt(lc, lhs_v, rhs_v)) {
                rhs_v = rhs_v.trim();
              } else continue;
              uint32_t end = 0;
              if (!is_keyword(lhs_v) && match_spill_slot_at(rhs_v, 0, slot, end) && end == rhs_v.n) {
                uint8_t hk = check_alias_before_reassign(ctx, lhs_v, k, 0);
                if (hk != 0) { spill_kind = (hk == 1) ? 1 : 2; break; }
              }
            }
          }
          if (spill_kind != 0) {
            u64_copy_fixups.push(a, {static_cast<uint32_t>(spill_rec_idx), name});
            sig_changed = true;
            new_param_types[p_idx] = (spill_kind == 1) ? str_c("const char *") : str_c("void *");
            continue;
          }
        }
      }
    }

    // (e) NULL-guarded parameter
    if (!has_add_sub) {
      if (has_null_check_in_body(body_text, name) &&
          !is_mem_size_arg(body_text, name) &&
          (has_helper_call_arg(body_text, name) || has_null_early_ret(body_text, name))) {
        sig_changed = true;
        new_param_types[p_idx] = str_c("void *");
        continue;
      }
    }

    // (f) C++ `this` / thunk / ref param
    if (is_cxx_ref_param) {
      sig_changed = true;
      new_param_types[p_idx] = has_add_sub ? str_c("_BYTE *") : str_c("void *");
      continue;
    }

    // (g) Callback / pointer stored into 64-bit global
    if (!has_add_sub) {
      AVec<uint32_t> glob_lines;
      for (uint32_t k = 0; k < ctx.body_count; ++k) {
        if (match_global_store_line(ctx.codes[ctx.body_indices[k]], name)) glob_lines.push(a, ctx.body_indices[k]);
      }
      if (glob_lines.len > 0) {
        for (uint32_t k = 0; k < glob_lines.len; ++k) glob_store_fixups.push(a, {glob_lines[k], name});
        sig_changed = true;
        new_param_types[p_idx] = str_c("void *");
        continue;
      }
      AVec<Str> glob_ptr_vars;
      for (uint32_t k = 0; k < ctx.body_count; ++k) {
        Str gv;
        if (match_global_ptr_init(ctx.codes[ctx.body_indices[k]], gv)) add_unique_str(a, glob_ptr_vars, gv);
      }
      if (glob_ptr_vars.len > 0) {
        AVec<uint32_t> ind_lines;
        for (uint32_t k = 0; k < ctx.body_count; ++k) {
          Str lc = ctx.codes[ctx.body_indices[k]];
          if (lc.n >= name.n + 5 && lc.p[0] == '*' && lc.p[lc.n - 1] == ';') {
            int32_t eq = lc.find_char('=');
            if (eq > 1 && (static_cast<uint32_t>(eq) + 1 >= lc.n || lc.p[eq + 1] != '=')) {
              Str v = lc.slice(1, static_cast<uint32_t>(eq)).trim();
              Str r = lc.slice(static_cast<uint32_t>(eq) + 1, lc.n - 1).trim();
              if (r.eq(name) && has_str(glob_ptr_vars, v)) ind_lines.push(a, ctx.body_indices[k]);
            }
          }
        }
        if (ind_lines.len > 0) {
          for (uint32_t k = 0; k < ind_lines.len; ++k) glob_store_fixups.push(a, {ind_lines[k], name});
          sig_changed = true;
          new_param_types[p_idx] = str_c("void *");
          continue;
        }
      }
    }
  }

  // Standard C/POSIX main(...) synthesis
  if (!sig_changed && cur_sig.name.eq_c("main") && is_int_ret_type(cur_sig.ret) && cur_sig.param_count <= 1) {
    bool param_unused = (cur_sig.param_count == 0) ||
                        (is_int_ret_type(cur_sig.params[0].type) && !contains_ident(body_text, cur_sig.params[0].name));
    if (param_unused && !contains_ident(body_text, str_c("argc")) &&
        !contains_ident(body_text, str_c("argv")) && !contains_ident(body_text, str_c("envp"))) {
      Str next_sig = ctx.codes[ctx.sig_idx];
      uint32_t so = 0, sc = 0;
      if (find_sig_param_parens(next_sig, so, sc) && sc > so) {
        StrBuf sb;
        sb.push_str(a, next_sig.slice(0, so + 1));
        sb.push_c(a, "int argc, const char **argv, const char **envp");
        sb.push_str(a, next_sig.slice(sc, next_sig.n));
        set_rec_code(ctx, ctx.sig_idx, sb.view());
      }
    }
  }

  // C++ non-static member method with (void) -> (void *this)
  if (!sig_changed && is_cxx_method && cur_sig.param_count == 0 &&
      !(ctx.codes[ctx.sig_idx].starts_with_c("static") &&
        (ctx.codes[ctx.sig_idx].n == 6 || !is_word(ctx.codes[ctx.sig_idx].p[6]))) &&
      !contains_ident(body_text, str_c("this"))) {
    Str next_sig = ctx.codes[ctx.sig_idx];
    uint32_t so = 0, sc = 0;
    if (find_sig_param_parens(next_sig, so, sc) && sc > so) {
      StrBuf sb;
      sb.push_str(a, next_sig.slice(0, so + 1));
      sb.push_c(a, "void *this");
      sb.push_str(a, next_sig.slice(sc, next_sig.n));
      set_rec_code(ctx, ctx.sig_idx, sb.view());
    }
  }

  if (sig_changed) {
    for (uint32_t k = 0; k < fnptr_self_fixups.len; ++k) {
      Str c = ctx.codes[fnptr_self_fixups[k].idx];
      int32_t eq = c.find_char('=');
      if (eq >= 0) {
        StrBuf sb;
        sb.push_str(a, fnptr_self_fixups[k].name);
        sb.push_c(a, " = (void *)");
        sb.push_str(a, c.slice(static_cast<uint32_t>(eq) + 1, c.n).trim());
        set_rec_code(ctx, fnptr_self_fixups[k].idx, sb.view());
      }
    }
    for (uint32_t k = 0; k < glob_store_fixups.len; ++k) {
      Str c = ctx.codes[glob_store_fixups[k].idx];
      int32_t eq = c.find_char('=');
      if (eq >= 0) {
        StrBuf sb;
        sb.push_str(a, c.slice(0, static_cast<uint32_t>(eq) + 1));
        sb.push_c(a, " (unsigned __int64)");
        sb.push_str(a, glob_store_fixups[k].name);
        sb.push_ch(a, ';');
        set_rec_code(ctx, glob_store_fixups[k].idx, sb.view());
      }
    }
    for (uint32_t k = 0; k < u64_copy_fixups.len; ++k) {
      Str c = ctx.codes[u64_copy_fixups[k].idx];
      int32_t eq = c.find_char('=');
      if (eq >= 0) {
        StrBuf sb;
        sb.push_str(a, c.slice(0, static_cast<uint32_t>(eq) + 1));
        sb.push_c(a, " (unsigned __int64)");
        sb.push_str(a, u64_copy_fixups[k].name);
        sb.push_ch(a, ';');
        set_rec_code(ctx, u64_copy_fixups[k].idx, sb.view());
      }
    }
    for (uint32_t k = 0; k < char_sub_fixups.len; ++k) {
      StrBuf sb;
      sb.push_str(a, char_sub_fixups[k].lhs);
      sb.push_c(a, " -= (unsigned __int64)");
      sb.push_str(a, char_sub_fixups[k].name);
      sb.push_ch(a, ';');
      set_rec_code(ctx, char_sub_fixups[k].idx, sb.view());
    }
    if (fallback_promoted_typed.len > 0) {
      for (uint32_t i = 0; i < ctx.body_count; ++i) {
        uint32_t bi = ctx.body_indices[i];
        if (ctx.is_decl_rec[bi]) continue;
        Str c = ctx.codes[bi];
        if (c.find_char('*') < 0) continue;
        Str next = rewrite_derefs_and_casts_in_line(a, c, fallback_promoted_typed, ctx.var_types);
        if (!next.eq(c)) set_rec_code(ctx, bi, next);
      }
    }

    AVec<Str> promoted_fb_names;
    for (uint32_t p_idx = 0; p_idx < cur_sig.param_count; ++p_idx) {
      if (!new_param_types[p_idx].eq(cur_sig.params[p_idx].type)) {
        promoted_fb_names.push(a, cur_sig.params[p_idx].name);
      }
    }
    bool fallback_ret_promoted = false;
    if (promoted_fb_names.len > 0 && is_int64_type(cur_sig.ret)) {
      AVec<uint32_t> ret_lines;
      for (uint32_t i = 0; i < ctx.body_count; ++i) {
        Str rc = ctx.codes[ctx.body_indices[i]];
        if (rc.starts_with_c("return") && (rc.n == 6 || !is_word(rc.p[6]))) ret_lines.push(a, ctx.body_indices[i]);
      }
      if (ret_lines.len > 0) {
        bool all_ok = true;
        for (uint32_t k = 0; k < ret_lines.len; ++k) {
          Str rc = ctx.codes[ret_lines[k]];
          if (rc.eq_c("return 0;")) continue;
          Str rid;
          if (!(match_return_ident(rc, rid) && has_str(promoted_fb_names, rid))) { all_ok = false; break; }
        }
        if (all_ok) {
          fallback_ret_promoted = true;
        } else {
          for (uint32_t k = 0; k < ret_lines.len; ++k) {
            Str rid;
            if (match_return_ident(ctx.codes[ret_lines[k]], rid) && has_str(promoted_fb_names, rid)) {
              StrBuf sb;
              sb.push_c(a, "return (unsigned __int64)");
              sb.push_str(a, rid);
              sb.push_ch(a, ';');
              set_rec_code(ctx, ret_lines[k], sb.view());
            }
          }
        }
      }
    }

    Str next_sig = ctx.codes[ctx.sig_idx];
    if (fallback_ret_promoted) {
      next_sig = replace_sig_ret_to_ptr(a, next_sig, str_c("void"));
    }
    uint32_t so = 0, sc = 0;
    if (find_sig_param_parens(next_sig, so, sc) && sc > so) {
      StrBuf sb;
      sb.push_str(a, next_sig.slice(0, so + 1));
      for (uint32_t p_idx = 0; p_idx < cur_sig.param_count; ++p_idx) {
        if (p_idx > 0) sb.push_c(a, ", ");
        Str ty = new_param_types[p_idx];
        sb.push_str(a, ty);
        if (ty.n == 0 || ty.p[ty.n - 1] != '*') sb.push_ch(a, ' ');
        sb.push_str(a, cur_sig.params[p_idx].name);
      }
      sb.push_str(a, next_sig.slice(sc, next_sig.n));
      set_rec_code(ctx, ctx.sig_idx, sb.view());
    }
  }
}

// ── Phase F: `void *` single-type parameter retyping ────────────────────

void run_void_ptr_retyping(GlobalCtx& ctx) {
  VolatileArena& a = *ctx.a;
  if (ctx.body_count == 0) return;
  ParsedSig cur_sig2;
  if (!parse_signature(a, ctx.codes[ctx.sig_idx], cur_sig2)) return;

  Str joined = join_body_lines(a, ctx, false);
  AVec<PromotedInfo> void_retyped;

  for (uint32_t p_idx = 0; p_idx < cur_sig2.param_count; ++p_idx) {
    const SigParam& p = cur_sig2.params[p_idx];
    if (!p.type.eq_c("void *")) continue;
    Str X = p.name;
    if (has_addr_of(joined, X)) continue;

    AVec<Str> deref_elems;
    AVec<OffsetEntry> deref_offsets;
    bool ok = true;
    uint32_t deref_count = 0;

    for (uint32_t i = 0; i < ctx.body_count; ++i) {
      uint32_t bi = ctx.body_indices[i];
      Str code = ctx.codes[bi];
      if (!contains_sub(code, X)) continue;
      AVec<uint32_t> pos;
      find_ident_positions(a, code, X, pos);
      if (pos.len == 0) continue;
      if (ctx.is_decl_rec[bi]) { ok = false; break; }

      AVec<uint32_t> covered;
      AVec<DerefCastSpan> spans;
      find_deref_and_cast_spans(a, code, spans);
      for (uint32_t s = 0; s < spans.len; ++s) {
        const DerefCastSpan& sp = spans[s];
        if (!sp.is_deref) continue;
        AVec<uint32_t> inner;
        for (uint32_t q = 0; q < pos.len; ++q) {
          if (pos[q] >= sp.op_start && pos[q] < sp.op_end && !has_u32(covered, pos[q])) inner.push(a, pos[q]);
        }
        if (inner.len == 0) continue;
        if (inner.len != 1 || elem_size_of(sp.elem) == 0) { ok = false; break; }
        AVec<Term> off;
        if (!(!sp.parenthesized && sp.operand.eq(X))) {
          if (!decompose_addr_expr(a, sp.operand, X, off)) { ok = false; break; }
        }
        add_unique_str(a, deref_elems, sp.elem);
        deref_offsets.push(a, {off.data, off.len, sp.elem, OFF_DEREF});
        deref_count++;
        add_unique_u32(a, covered, inner[0]);
      }
      if (!ok) break;

      AVec<uint32_t> nc_pos;
      collect_null_and_cond_matches(a, code, X, nc_pos, false);
      for (uint32_t q = 0; q < nc_pos.len; ++q) add_unique_u32(a, covered, nc_pos[q]);

      if (covered.len != pos.len) { ok = false; break; }
    }

    if (!ok || deref_count == 0 || deref_elems.len != 1) continue;
    Str only_elem = deref_elems[0];
    uint64_t sz = elem_size_of(only_elem);
    bool all_div = true;
    for (uint32_t k = 0; k < deref_offsets.len; ++k) {
      if (deref_offsets[k].term_count == 0) continue;
      DividedOffsets dummy;
      if (!divide_offsets_by_size(a, deref_offsets[k].terms, deref_offsets[k].term_count, sz, ctx.var_types, dummy)) {
        all_div = false;
        break;
      }
    }
    if (all_div) {
      void_retyped.push(a, {X, only_elem, sz, false, 0, true});
    }
  }

  if (void_retyped.len > 0) {
    for (uint32_t i = 0; i < ctx.body_count; ++i) {
      uint32_t bi = ctx.body_indices[i];
      if (ctx.is_decl_rec[bi]) continue;
      Str c = ctx.codes[bi];
      if (c.find_char('*') < 0) continue;
      Str next = rewrite_derefs_and_casts_in_line(a, c, void_retyped, ctx.var_types);
      if (!next.eq(c)) set_rec_code(ctx, bi, next);
    }
    Str next_sig = ctx.codes[ctx.sig_idx];
    uint32_t so = 0, sc = 0;
    if (find_sig_param_parens(next_sig, so, sc) && sc > so) {
      StrBuf sb;
      sb.push_str(a, next_sig.slice(0, so + 1));
      for (uint32_t p_idx = 0; p_idx < cur_sig2.param_count; ++p_idx) {
        if (p_idx > 0) sb.push_c(a, ", ");
        int32_t rt = find_promoted(void_retyped, cur_sig2.params[p_idx].name);
        if (rt >= 0) {
          sb.push_str(a, void_retyped[rt].elem);
          sb.push_c(a, " *");
          sb.push_str(a, cur_sig2.params[p_idx].name);
        } else {
          Str ty = cur_sig2.params[p_idx].type;
          sb.push_str(a, ty);
          if (ty.n == 0 || ty.p[ty.n - 1] != '*') sb.push_ch(a, ' ');
          sb.push_str(a, cur_sig2.params[p_idx].name);
        }
      }
      sb.push_str(a, next_sig.slice(sc, next_sig.n));
      set_rec_code(ctx, ctx.sig_idx, sb.view());
    }
  }
}

static bool is_safe_struct_cast_source(Str type_str) {
  Str t = type_str.trim();
  while (t.n > 0) {
    if (t.n > 6 && bytes_eq(t.p, "const", 5) && is_ws(t.p[5])) {
      t = t.slice(5, t.n).trim();
      continue;
    }
    if (t.n > 9 && bytes_eq(t.p, "volatile", 8) && is_ws(t.p[8])) {
      t = t.slice(8, t.n).trim();
      continue;
    }
    if (t.n > 9 && bytes_eq(t.p, "restrict", 8) && is_ws(t.p[8])) {
      t = t.slice(8, t.n).trim();
      continue;
    }
    break;
  }
  if (t.n == 0) return false;
  bool has_star = false;
  for (uint32_t i = 0; i < t.n; ++i) {
    if (t.p[i] == '(') return false;
    if (t.p[i] == '*') has_star = true;
  }
  if (has_star) return true;
  return t.eq_c("uint64") || t.eq_c("uint64_t") ||
         t.eq_c("int64") || t.eq_c("int64_t") ||
         t.eq_c("uintptr_t") || t.eq_c("intptr_t") ||
         t.eq_c("size_t") || t.eq_c("ssize_t") ||
         t.eq_c("unsigned __int64") || t.eq_c("__int64") ||
         t.eq_c("long") || t.eq_c("unsigned long") ||
         t.eq_c("long long") || t.eq_c("unsigned long long");
}

// ── Deterministic Inferred Struct Recovery (`hex_s_<hash8>`, Prompt 4B) ──

struct InferredField {
  uint32_t offset;
  uint32_t size;
  char     kind; // 'u', 'i', 'f', 'p'
};

static char classify_inferred_field_kind(Str elem) {
  if (elem.eq_c("float") || elem.eq_c("double")) return 'f';
  if (elem.eq_c("int8_t") || elem.eq_c("signed char") || elem.eq_c("__int8") ||
      elem.eq_c("int16_t") || elem.eq_c("short") || elem.eq_c("__int16") ||
      elem.eq_c("int32_t") || elem.eq_c("int32") || elem.eq_c("int") || elem.eq_c("__int32") ||
      elem.eq_c("int64_t") || elem.eq_c("long") || elem.eq_c("long long") || elem.eq_c("__int64") ||
      elem.eq_c("int128") || elem.eq_c("int128_t") || elem.eq_c("__int128")) {
    return 'i';
  }
  return 'u';
}

static const char* inferred_field_c11_type(uint32_t size, char kind) {
  if (kind == 'f') return size == 4u ? "float" : "double";
  if (kind == 'p') return "void *";
  if (kind == 'i') {
    if (size == 1u) return "int8_t";
    if (size == 2u) return "int16_t";
    if (size == 4u) return "int32_t";
    if (size == 8u) return "int64_t";
    return "uint128";
  }
  if (size == 1u) return "uint8_t";
  if (size == 2u) return "uint16_t";
  if (size == 4u) return "uint32_t";
  if (size == 8u) return "uint64";
  return "uint128";
}

static void push_u32_dec(VolatileArena& a, StrBuf& sb, uint32_t v) {
  char tmp[16];
  uint32_t n = 0;
  if (v == 0u) {
    sb.push_ch(a, '0');
    return;
  }
  while (v > 0u) {
    tmp[n++] = static_cast<char>('0' + (v % 10u));
    v /= 10u;
  }
  while (n > 0u) sb.push_ch(a, tmp[--n]);
}

static void format_hex8(uint32_t h, bool upper, char out[8]) {
  const char* digits = upper ? "0123456789ABCDEF" : "0123456789abcdef";
  for (int i = 7; i >= 0; --i) {
    out[i] = digits[h & 0xFu];
    h >>= 4;
  }
}

static Str unwrap_byte_or_intptr_cast(Str expr) {
  Str t = strip_outer_parens(expr);
  for (;;) {
    uint32_t ulen = 0;
    if (match_u64_cast_prefix(t, ulen)) {
      Str rest = t.slice(ulen, t.n).trim();
      if (!is_unary_expr(rest)) break;
      t = strip_outer_parens(rest);
      continue;
    }
    if (t.n >= 6 && t.p[0] == '(') {
      int32_t cl = match_paren(t, 0);
      if (cl >= 4 && static_cast<uint32_t>(cl) + 1 < t.n) {
        Str cty = t.slice(1, static_cast<uint32_t>(cl)).trim();
        if (cty.n > 1 && cty.p[cty.n - 1] == '*') {
          Str base = cty.slice(0, cty.n - 1).trim();
          uint32_t cp = 0;
          match_kw_ws_local(base, cp, "const");
          Str elem = base.slice(cp, base.n).trim();
          if (elem.eq_c("uint8_t") || elem.eq_c("int8_t") || elem.eq_c("char") ||
              elem.eq_c("unsigned char") || elem.eq_c("_BYTE") || elem.eq_c("void")) {
            Str rest = t.slice(static_cast<uint32_t>(cl) + 1, t.n).trim();
            if (is_unary_expr(rest)) {
              t = strip_outer_parens(rest);
              continue;
            }
          }
        }
      }
    }
    break;
  }
  return t;
}

static bool extract_const_offset_for_base(VolatileArena& a, const DerefCastSpan& sp, Str X, uint32_t& out_off) {
  if (!sp.is_deref) return false;
  if (!sp.parenthesized) {
    if (unwrap_byte_or_intptr_cast(sp.operand).eq(X)) {
      out_off = 0u;
      return true;
    }
    return false;
  }
  Str unwrapped = unwrap_byte_or_intptr_cast(sp.operand);
  if (unwrapped.eq(X)) {
    out_off = 0u;
    return true;
  }
  AVec<Term> terms;
  if (!split_additive_terms(a, unwrapped, terms)) return false;
  bool found_base = false;
  int64_t total_off = 0;
  for (uint32_t i = 0; i < terms.len; ++i) {
    Str te = unwrap_byte_or_intptr_cast(terms[i].expr);
    if (te.eq(X)) {
      if (terms[i].sign != '+' || found_base) return false;
      found_base = true;
    } else if (contains_ident(terms[i].expr, X)) {
      return false;
    } else {
      uint64_t lit = 0;
      if (!parse_int_literal(strip_outer_parens(terms[i].expr), lit)) return false;
      if (lit > 4096ULL) return false;
      total_off += (terms[i].sign == '-') ? -static_cast<int64_t>(lit) : static_cast<int64_t>(lit);
    }
  }
  if (!found_base || total_off < 0 || total_off > 4096) return false;
  out_off = static_cast<uint32_t>(total_off);
  return true;
}

static bool is_safe_free_arg_pos(Str code, uint32_t pos, Str X) {
  uint32_t p = pos;
  while (p > 0 && (is_ws(code.p[p - 1]) || code.p[p - 1] == ')')) {
    if (code.p[p - 1] == ')') {
      int depth = 1;
      --p;
      while (p > 0 && depth > 0) {
        --p;
        if (code.p[p] == ')') ++depth;
        else if (code.p[p] == '(') --depth;
      }
    } else {
      --p;
    }
  }
  if (p == 0 || code.p[p - 1] != '(') return false;
  --p;
  while (p > 0 && is_ws(code.p[p - 1])) --p;
  if (p < 4) return false;
  if (!bytes_eq(code.p + (p - 4), "free", 4)) return false;
  if (p > 4 && is_ident_char(code.p[p - 5])) return false;
  uint32_t after = pos + X.n;
  while (after < code.n && is_ws(code.p[after])) ++after;
  return after < code.n && code.p[after] == ')';
}

void run_inferred_struct_recovery(GlobalCtx& ctx, StrBuf& out_typedefs) {
  if (!wants_infer_structs(ctx) || !ctx.args || !ctx.args->out_typedef_buf ||
      ctx.args->out_typedef_cap == 0u || !ctx.args->out_typedef_len) {
    return;
  }
  VolatileArena& a = *ctx.a;

  ParsedSig cur_sig;
  if (!parse_signature(a, ctx.codes[ctx.sig_idx], cur_sig)) return;

  struct StructCand {
    Str     name;
    bool    is_param;
    int32_t param_idx;
    int32_t decl_idx;
    bool    is_void_ptr;
  };
  AVec<StructCand> scands;

  for (uint32_t i = 0; !is_reexecutable(ctx) && i < cur_sig.param_count; ++i) {
    const SigParam& p = cur_sig.params[i];
    if (p.name.eq_c("sp") || p.name.eq_c("stack_buf") || p.name.starts_with_c("__hex_")) continue;
    int32_t pi = find_promoted(ctx.promoted, p.name);
    if (pi >= 0 && !ctx.promoted[pi].is_void) continue;
    bool is_i64 = is_int64_type(p.type);
    bool is_vp = p.type.eq_c("void *");
    if (!is_i64 && !is_vp) continue;
    scands.push(a, {p.name, true, static_cast<int32_t>(i), -1, is_vp});
  }

  for (uint32_t bi = 0; bi < ctx.body_count; ++bi) {
    uint32_t idx = ctx.body_indices[bi];
    if (!ctx.is_decl_rec[idx]) continue;
    if (ctx.is_multi_decl_rec && ctx.is_multi_decl_rec[idx]) continue;
    LocalDecl d;
    if (!parse_local_decl(a, ctx.codes[idx], d)) continue;
    if (d.name.eq_c("sp") || d.name.eq_c("stack_buf") || d.name.starts_with_c("__hex_")) continue;
    int32_t pi = find_promoted(ctx.promoted, d.name);
    if (pi >= 0 && !ctx.promoted[pi].is_void) continue;
    bool is_i64 = (d.kind == DECL_SCALAR && is_int64_type(d.type));
    bool is_vp = (d.kind == DECL_PTR && d.type.eq_c("void *"));
    if (!is_i64 && !is_vp) continue;
    auto is_i64_or_ptr_sig_param = [&](Str nm) -> bool {
      if (!is_reexecutable(ctx) || nm.empty()) return false;
      for (uint32_t pi2 = 0; pi2 < cur_sig.param_count; ++pi2) {
        if (!cur_sig.params[pi2].name.eq(nm)) continue;
        Str pt = cur_sig.params[pi2].type;
        if (is_int64_type(pt)) return true;
        if (pt.find_char('*') >= 0 && !contains_sub(pt, str_c("const"))) return true;
      }
      return false;
    };
    if (d.has_init) {
      Str ri = unwrap_u64_cast(d.init);
      bool ok_init = ri.eq_c("0") || ri.eq_c("0ULL") || ri.eq_c("NULL") || is_i64_or_ptr_sig_param(ri);
      if (!ok_init) {
        PtrSource psrc;
        if (is_simple_pointer_source_rhs(a, d.init, ctx.existing_ptrs, ctx.candidates, psrc) &&
            (psrc.kind == PSRC_ALLOC || psrc.kind == PSRC_ADDR)) {
          ok_init = true;
        }
      }
      if (!ok_init) continue;
    }
    scands.push(a, {d.name, false, -1, static_cast<int32_t>(idx), is_vp});
  }

  if (scands.len == 0) return;

  AVec<uint32_t> emitted_hashes;

  for (uint32_t si = 0; si < scands.len; ++si) {
    const StructCand& sc = scands[si];
    Str X = sc.name;

    bool addr_taken = false;
    for (uint32_t bi = 0; bi < ctx.body_count; ++bi) {
      Str c = ctx.codes[ctx.body_indices[bi]];
      if (c.find_char('&') >= 0 && contains_sub(c, X) && has_addr_of(c, X)) {
        addr_taken = true;
        break;
      }
    }
    if (addr_taken) continue;

    AVec<InferredField> fields;
    bool safe = true;

    for (uint32_t bi = 0; bi < ctx.body_count && safe; ++bi) {
      uint32_t idx = ctx.body_indices[bi];
      if (static_cast<int32_t>(idx) == sc.decl_idx) continue;
      Str code = ctx.codes[idx];
      if (!contains_sub(code, X)) continue;
      AVec<uint32_t> positions;
      find_ident_positions(a, code, X, positions);
      if (positions.len == 0) continue;

      if (ctx.is_decl_rec[idx]) { safe = false; break; }

      Str asg_rhs;
      if (!sc.is_param && match_assign_stmt(code, X, asg_rhs)) {
        if (!contains_ident(asg_rhs, X)) {
          Str ri = unwrap_u64_cast(asg_rhs);
          bool is_param_copy = false;
          if (is_reexecutable(ctx)) {
            for (uint32_t pi2 = 0; pi2 < cur_sig.param_count; ++pi2) {
              if (!cur_sig.params[pi2].name.eq(ri)) continue;
              Str pt = cur_sig.params[pi2].type;
              if (is_int64_type(pt) || (pt.find_char('*') >= 0 && !contains_sub(pt, str_c("const")))) {
                is_param_copy = true; break;
              }
            }
          }
          bool ok_rhs = ri.eq_c("0") || ri.eq_c("0ULL") || ri.eq_c("NULL") || is_param_copy;
          if (!ok_rhs) {
            PtrSource psrc;
            if (is_simple_pointer_source_rhs(a, asg_rhs, ctx.existing_ptrs, ctx.candidates, psrc) &&
                (psrc.kind == PSRC_ALLOC || psrc.kind == PSRC_ADDR)) {
              ok_rhs = true;
            }
          }
          if (ok_rhs) continue;
          safe = false;
          break;
        }
        // Self-deref linked-list node step: `X = *(uint64 *)(X + f_off);`
        AVec<DerefCastSpan> rhs_spans;
        find_deref_and_cast_spans(a, asg_rhs, rhs_spans);
        if (rhs_spans.len == 1u && rhs_spans[0].is_deref && rhs_spans[0].start == 0u &&
            rhs_spans[0].end == asg_rhs.n && contains_ident(rhs_spans[0].operand, X)) {
          uint32_t f_off = 0u;
          uint32_t f_sz = elem_size_of(rhs_spans[0].elem);
          if (f_sz == 8u && extract_const_offset_for_base(a, rhs_spans[0], X, f_off) && (f_off % 8u) == 0u) {
            fields.push(a, {f_off, 8u, classify_inferred_field_kind(rhs_spans[0].elem)});
            continue;
          }
        }
      }

      AVec<DerefCastSpan> spans;
      find_deref_and_cast_spans(a, code, spans);
      AVec<uint32_t> covered;

      for (uint32_t k = 0; k < spans.len; ++k) {
        const DerefCastSpan& sp = spans[k];
        if (!contains_sub(sp.operand, X) || !contains_ident(sp.operand, X)) continue;
        uint32_t f_off = 0;
        if (!extract_const_offset_for_base(a, sp, X, f_off)) {
          safe = false;
          break;
        }
        uint32_t f_sz = elem_size_of(sp.elem);
        if (f_sz == 0u || (f_sz != 1u && f_sz != 2u && f_sz != 4u && f_sz != 8u && f_sz != 16u)) {
          safe = false;
          break;
        }
        if ((f_off % f_sz) != 0u) {
          safe = false;
          break;
        }
        char f_kind = classify_inferred_field_kind(sp.elem);
        fields.push(a, {f_off, f_sz, f_kind});
        for (uint32_t p = 0; p < positions.len; ++p) {
          if (positions[p] >= sp.start && positions[p] < sp.end) {
            add_unique_u32(a, covered, positions[p]);
          }
        }
      }
      if (!safe) break;

      AVec<uint32_t> null_pos;
      collect_null_and_cond_matches(a, code, X, null_pos, false);
      for (uint32_t p = 0; p < null_pos.len; ++p) {
        add_unique_u32(a, covered, null_pos[p]);
      }

      for (uint32_t p = 0; p < positions.len; ++p) {
        if (!has_u32(covered, positions[p]) && is_safe_free_arg_pos(code, positions[p], X)) {
          add_unique_u32(a, covered, positions[p]);
        }
      }

      for (uint32_t p = 0; p < positions.len; ++p) {
        if (!has_u32(covered, positions[p])) {
          safe = false;
          break;
        }
      }
    }

    if (!safe || fields.len == 0) continue;

    for (uint32_t i = 1; i < fields.len; ++i) {
      InferredField key = fields[i];
      uint32_t j = i;
      while (j > 0 && fields[j - 1].offset > key.offset) {
        fields[j] = fields[j - 1];
        --j;
      }
      fields[j] = key;
    }

    AVec<InferredField> uniq;
    bool layout_ok = true;
    for (uint32_t i = 0; i < fields.len; ++i) {
      const InferredField& f = fields[i];
      if (uniq.len > 0 && uniq[uniq.len - 1].offset == f.offset) {
        const InferredField& prev = uniq[uniq.len - 1];
        if (prev.size != f.size || prev.kind != f.kind) { layout_ok = false; break; }
        continue;
      }
      if (uniq.len > 0) {
        const InferredField& prev = uniq[uniq.len - 1];
        if (prev.offset + prev.size > f.offset) { layout_ok = false; break; }
      }
      uniq.push(a, f);
    }
    if (!layout_ok || uniq.len < 2) continue;

    StrBuf canon;
    for (uint32_t i = 0; i < uniq.len; ++i) {
      push_u32_dec(a, canon, uniq[i].offset);
      canon.push_ch(a, ':');
      push_u32_dec(a, canon, uniq[i].size);
      canon.push_ch(a, ':');
      canon.push_ch(a, uniq[i].kind);
      canon.push_ch(a, ';');
    }
    Str canon_s = canon.view();
    uint32_t h = 0x811c9dc5u;
    for (uint32_t i = 0; i < canon_s.n; ++i) {
      h ^= static_cast<uint8_t>(canon_s.p[i]);
      h *= 0x01000193u;
    }

    char hex_lo[8], hex_hi[8];
    format_hex8(h, false, hex_lo);
    format_hex8(h, true, hex_hi);

    StrBuf sname_buf;
    sname_buf.push_c(a, "hex_s_");
    sname_buf.push_str(a, Str{hex_lo, 8});
    Str sname = sname_buf.view();

    bool already_emitted = has_u32(emitted_hashes, h);
    if (!already_emitted) {
      StrBuf td;
      td.push_c(a, "#ifndef HEX_S_");
      td.push_str(a, Str{hex_hi, 8});
      td.push_c(a, "_DEFINED\n#define HEX_S_");
      td.push_str(a, Str{hex_hi, 8});
      td.push_c(a, "_DEFINED\ntypedef struct ");
      td.push_str(a, sname);
      td.push_c(a, " {\n");
      uint32_t cur_off = 0u;
      for (uint32_t i = 0; i < uniq.len; ++i) {
        const InferredField& f = uniq[i];
        if (f.offset > cur_off) {
          td.push_c(a, "    uint8_t _pad");
          push_u32_dec(a, td, cur_off);
          td.push_ch(a, '[');
          push_u32_dec(a, td, f.offset - cur_off);
          td.push_c(a, "];\n");
          cur_off = f.offset;
        }
        td.push_c(a, "    ");
        td.push_c(a, inferred_field_c11_type(f.size, f.kind));
        td.push_c(a, " f");
        push_u32_dec(a, td, f.offset);
        td.push_c(a, ";\n");
        cur_off = f.offset + f.size;
      }
      td.push_c(a, "} ");
      td.push_str(a, sname);
      td.push_c(a, ";\n#endif\n");
      Str td_s = td.view();

      if (td_s.n > ctx.args->out_typedef_cap || out_typedefs.len > ctx.args->out_typedef_cap - td_s.n) {
        continue;
      }
      out_typedefs.push_str(a, td_s);
      emitted_hashes.push(a, h);
    }

    for (uint32_t bi = 0; bi < ctx.body_count; ++bi) {
      uint32_t idx = ctx.body_indices[bi];
      if (static_cast<int32_t>(idx) == sc.decl_idx) continue;
      Str code = ctx.codes[idx];
      if (!contains_sub(code, X)) continue;

      if (!sc.is_param) {
        Str asg_rhs;
        if (match_assign_stmt(code, X, asg_rhs)) {
          if (!contains_ident(asg_rhs, X)) {
            Str ri = unwrap_u64_cast(asg_rhs);
            StrBuf sb;
            sb.push_str(a, X);
            sb.push_c(a, " = ");
            if (ri.eq_c("0") || ri.eq_c("0ULL") || ri.eq_c("NULL")) {
              sb.push_c(a, "NULL");
            } else {
              bool need_uptr = false;
              if (is_reexecutable(ctx)) {
                for (uint32_t pi2 = 0; pi2 < cur_sig.param_count; ++pi2) {
                  if (cur_sig.params[pi2].name.eq(ri) && !is_safe_struct_cast_source(cur_sig.params[pi2].type)) {
                    need_uptr = true; break;
                  }
                }
              }
              bool wrap_ri = false;
              int32_t dp = 0;
              for (uint32_t k = 0u; k < ri.n; ++k) {
                char c = ri.p[k];
                if (c == '(' || c == '[') ++dp;
                else if (c == ')' || c == ']') --dp;
                else if (dp == 0 && k > 0u) {
                  if (c == '-' && k + 1u < ri.n && ri.p[k + 1u] == '>') { ++k; continue; }
                  if (c == '+' || c == '-' || c == '*' || c == '/' || c == '%' ||
                      c == '&' || c == '|' || c == '^' || c == '<' || c == '>' ||
                      c == '?' || c == ':' || c == ',' || c == '=') {
                    wrap_ri = true;
                    break;
                  }
                }
              }
              sb.push_ch(a, '(');
              sb.push_str(a, sname);
              sb.push_c(a, need_uptr ? (wrap_ri ? " *)(uintptr_t)(" : " *)(uintptr_t)") : (wrap_ri ? " *)(" : " *)"));
              sb.push_str(a, ri);
              if (wrap_ri) sb.push_ch(a, ')');
            }
            sb.push_ch(a, ';');
            set_rec_code(ctx, idx, sb.view());
            continue;
          }
          AVec<DerefCastSpan> rhs_spans;
          find_deref_and_cast_spans(a, asg_rhs, rhs_spans);
          if (rhs_spans.len == 1u && rhs_spans[0].is_deref && rhs_spans[0].start == 0u &&
              rhs_spans[0].end == asg_rhs.n && contains_ident(rhs_spans[0].operand, X)) {
            uint32_t f_off = 0u;
            if (elem_size_of(rhs_spans[0].elem) == 8u &&
                extract_const_offset_for_base(a, rhs_spans[0], X, f_off) && (f_off % 8u) == 0u) {
              StrBuf sb;
              sb.push_str(a, X);
              sb.push_c(a, " = (");
              sb.push_str(a, sname);
              sb.push_c(a, " *)");
              sb.push_str(a, X);
              sb.push_c(a, "->f");
              push_u32_dec(a, sb, f_off);
              sb.push_ch(a, ';');
              set_rec_code(ctx, idx, sb.view());
              continue;
            }
          }
        }
      }

      AVec<DerefCastSpan> spans;
      find_deref_and_cast_spans(a, code, spans);
      AVec<TextEdit> edits;
      for (uint32_t k = 0; k < spans.len; ++k) {
        const DerefCastSpan& sp = spans[k];
        if (!contains_sub(sp.operand, X) || !contains_ident(sp.operand, X)) continue;
        uint32_t f_off = 0;
        if (!extract_const_offset_for_base(a, sp, X, f_off)) continue;
        StrBuf rep;
        rep.push_str(a, X);
        rep.push_c(a, "->f");
        push_u32_dec(a, rep, f_off);
        edits.push(a, {sp.start, sp.end, rep.view()});
      }
      if (edits.len > 0) {
        Str next = apply_edits(a, code, edits);
        if (!next.eq(code)) set_rec_code(ctx, idx, next);
      }
    }

    if (sc.is_param) {
      Str next_sig = ctx.codes[ctx.sig_idx];
      ParsedSig s_now;
      uint32_t so = 0, sc_pos = 0;
      if (parse_signature(a, next_sig, s_now) && find_sig_param_parens(next_sig, so, sc_pos) && sc_pos > so) {
        Str inner = next_sig.slice(so + 1, sc_pos);
        AVec<Str> parts;
        split_top(a, inner, ',', parts);
        StrBuf sb;
        sb.push_str(a, next_sig.slice(0, so + 1));
        for (uint32_t pi = 0; pi < parts.len; ++pi) {
          if (pi > 0) sb.push_ch(a, ',');
          if (static_cast<int32_t>(pi) == sc.param_idx && pi < s_now.param_count) {
            uint32_t lead = 0;
            while (lead < parts[pi].n && is_ws(parts[pi].p[lead])) ++lead;
            sb.push_str(a, parts[pi].slice(0, lead));
            sb.push_str(a, sname);
            sb.push_c(a, " *");
            sb.push_str(a, X);
          } else {
            sb.push_str(a, parts[pi]);
          }
        }
        sb.push_str(a, next_sig.slice(sc_pos, next_sig.n));
        set_rec_code(ctx, ctx.sig_idx, sb.view());
      }
    } else if (sc.decl_idx >= 0) {
      LocalDecl ld;
      if (parse_local_decl(a, ctx.codes[sc.decl_idx], ld)) {
        StrBuf sb;
        sb.push_str(a, sname);
        sb.push_c(a, " *");
        sb.push_str(a, X);
        if (ld.has_init) {
          Str ri = unwrap_u64_cast(ld.init);
          sb.push_c(a, " = ");
          if (ri.eq_c("0") || ri.eq_c("0ULL") || ri.eq_c("NULL")) {
            sb.push_c(a, "NULL");
          } else {
            bool need_uptr = false;
            if (is_reexecutable(ctx)) {
              for (uint32_t pi2 = 0; pi2 < cur_sig.param_count; ++pi2) {
                if (cur_sig.params[pi2].name.eq(ri) && !is_safe_struct_cast_source(cur_sig.params[pi2].type)) {
                  need_uptr = true; break;
                }
              }
            }
            bool wrap_ri = false;
            int32_t dp = 0;
            for (uint32_t k = 0u; k < ri.n; ++k) {
              char c = ri.p[k];
              if (c == '(' || c == '[') ++dp;
              else if (c == ')' || c == ']') --dp;
              else if (dp == 0 && k > 0u) {
                if (c == '-' && k + 1u < ri.n && ri.p[k + 1u] == '>') { ++k; continue; }
                if (c == '+' || c == '-' || c == '*' || c == '/' || c == '%' ||
                    c == '&' || c == '|' || c == '^' || c == '<' || c == '>' ||
                    c == '?' || c == ':' || c == ',' || c == '=') {
                  wrap_ri = true;
                  break;
                }
              }
            }
            sb.push_ch(a, '(');
            sb.push_str(a, sname);
            sb.push_c(a, need_uptr ? (wrap_ri ? " *)(uintptr_t)(" : " *)(uintptr_t)") : (wrap_ri ? " *)(" : " *)"));
            sb.push_str(a, ri);
            if (wrap_ri) sb.push_ch(a, ')');
          }
        }
        sb.push_ch(a, ';');
        set_rec_code(ctx, static_cast<uint32_t>(sc.decl_idx), sb.view());
      }
    }

    set_existing_ptr(a, ctx.all_ptrs, X, sname, false, false);
  }
}

} // namespace hex_pointers
