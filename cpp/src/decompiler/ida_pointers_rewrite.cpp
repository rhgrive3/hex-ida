#include "decompiler/ida_pointers_common.hpp"
#include "ida_message_send.hpp"

namespace hex_pointers {

static bool contains_sub_rw(Str hay, Str needle) {
  if (needle.n == 0) return true;
  if (needle.n > hay.n) return false;
  for (uint32_t i = 0; i + needle.n <= hay.n; ++i) {
    if (hay.p[i] == needle.p[0] && bytes_eq(hay.p + i, needle.p, needle.n)) return true;
  }
  return false;
}

static bool is_int_scalar_type_rw(Str ty) {
  Str t = ty.trim();
  if (t.empty() || t.find_char('*') >= 0 || t.find_char('[') >= 0) return false;
  return is_int64_type(t) || t.eq_c("uintptr_t") || t.eq_c("intptr_t") ||
         t.eq_c("size_t") || t.eq_c("ssize_t") || t.eq_c("uint32_t") ||
         t.eq_c("int32_t") || t.eq_c("uint16_t") || t.eq_c("int16_t") ||
         t.eq_c("uint8_t") || t.eq_c("int8_t") || t.eq_c("int") ||
         t.eq_c("unsigned int") || t.eq_c("unsigned") || t.eq_c("long") ||
         t.eq_c("unsigned long") || t.eq_c("long long") ||
         t.eq_c("unsigned long long") || t.eq_c("_QWORD") || t.eq_c("_DWORD");
}

// `((T *)p)[i]` whose cast folds to the plain name `p` is `p[i]`, not `(p)[i]`.
static TextEdit index_base_edit_rw(Str code, TextEdit e) {
  for (uint32_t i = 0u; i < e.text.n; ++i) if (!is_word(e.text.p[i])) return e;
  uint32_t lp = e.start, rp = e.end;
  while (lp > 0u && is_ws(code.p[lp - 1u])) --lp;
  while (rp < code.n && is_ws(code.p[rp])) ++rp;
  if (lp == 0u || code.p[lp - 1u] != '(' || rp >= code.n || code.p[rp] != ')') return e;
  if (rp + 1u >= code.n || code.p[rp + 1u] != '[') return e;
  // Strip only in a proved expression slot. A call may have whitespace,
  // a comment, or even a line break before its argument list.
  Str before = code.slice(0u, lp - 1u).trim();
  if (before.eq_c("return")) {
    if (lp < 2u || !is_ws(code.p[lp - 2u])) return e;
  } else {
    if (!before.ends_with_c("=")) return e;
    Str lhs = before.slice(0u, before.n - 1u).trim_end();
    if (lhs.empty() || lhs.eq_c("operator") || !is_ident_start(lhs.p[0])) return e;
    for (uint32_t i = 1u; i < lhs.n; ++i) if (!is_word(lhs.p[i])) return e;
  }
  return {lp - 1u, rp + 1u, e.text};
}

static bool match_kw_ws_rw(Str s, uint32_t& pos, const char* kw) {
  uint32_t klen = 0;
  while (kw[klen]) ++klen;
  if (pos + klen > s.n || !bytes_eq(s.p + pos, kw, klen)) return false;
  uint32_t p = pos + klen;
  if (p >= s.n || !is_ws(s.p[p])) return false;
  while (p < s.n && is_ws(s.p[p])) ++p;
  pos = p;
  return true;
}

[[maybe_unused]] static bool is_ident_exact_rw(Str s) {
  if (s.n == 0 || !is_ident_start(s.p[0])) return false;
  for (uint32_t i = 1; i < s.n; ++i) {
    if (!is_ident_char(s.p[i])) return false;
  }
  return true;
}

void set_rec_code(GlobalCtx& ctx, uint32_t idx, Str new_code) {
  if (!ctx.codes[idx].eq(new_code)) {
    ctx.codes[idx] = new_code;
    ctx.changed[idx] = 1u;
    ctx.any_change = true;
  }
}

Str apply_edits(VolatileArena& a, Str orig, AVec<TextEdit>& edits) {
  if (edits.len == 0) return orig;
  // Sort by start descending (insertion sort, stable)
  for (uint32_t i = 1; i < edits.len; ++i) {
    TextEdit key = edits[i];
    uint32_t j = i;
    while (j > 0 && edits[j - 1].start < key.start) {
      edits[j] = edits[j - 1];
      --j;
    }
    edits[j] = key;
  }
  // Filter overlapping edits right-to-left (exact JS semantics)
  AVec<TextEdit> kept;
  uint32_t last_start = 0xFFFFFFFFu;
  for (uint32_t i = 0; i < edits.len; ++i) {
    if (edits[i].end > last_start) continue;
    kept.push(a, edits[i]);
    last_start = edits[i].start;
  }
  // Emit left-to-right (kept is in descending order)
  StrBuf sb;
  uint32_t pos = 0;
  for (int32_t i = static_cast<int32_t>(kept.len) - 1; i >= 0; --i) {
    const TextEdit& e = kept[i];
    if (e.start > pos) sb.push_str(a, orig.slice(pos, e.start));
    sb.push_str(a, e.text);
    pos = e.end;
  }
  if (pos < orig.n) sb.push_str(a, orig.slice(pos, orig.n));
  return sb.view();
}

// ── RHS & expression rewriters ──────────────────────────────────────────

bool try_rewrite_direct_copy_rhs(VolatileArena& a, Str rhs, const PromotedInfo& P,
                                 const AVec<PromotedInfo>& promoted,
                                 const AVec<ExistingPtr>& existing_ptrs,
                                 const AVec<VarTypeEntry>& var_types, Str& out) {
  Str t = unwrap_u64_cast(rhs.trim());
  if (t.eq_c("0") || t.eq_c("NULL")) { out = t; return true; }

  AVec<Term> terms;
  if (split_additive_terms(a, t, terms)) {
    for (uint32_t i = 0; i < terms.len; ++i) {
      if (terms[i].sign != '+') continue;
      Str base = unwrap_u64_cast(terms[i].expr);
      int32_t pi = find_promoted(promoted, base);
      if (pi >= 0 && same_elem_type(a, promoted[pi].elem, P.elem)) {
        AVec<Term> rest;
        for (uint32_t j = 0; j < terms.len; ++j) {
          if (j != i) rest.push(a, terms[j]);
        }
        if (rest.len == 0) { out = base; return true; }
        if (!P.is_void) {
          DividedOffsets div;
          if (divide_offsets_by_size(a, rest.data, rest.len, P.size, var_types, div)) {
            out = format_ptr_add(a, base, div);
            return true;
          }
        }
      }
      int32_t ei = find_existing_ptr(existing_ptrs, base);
      if (ei >= 0) {
        bool p_is_cchar = P.elem.eq_c("const char");
        bool compat_zero =
            (!existing_ptrs[ei].is_const &&
             (same_elem_type(a, existing_ptrs[ei].elem, P.elem) ||
              existing_ptrs[ei].elem.eq_c("void") ||
              P.is_void)) ||
            (p_is_cchar &&
             (existing_ptrs[ei].elem.eq_c("char") || existing_ptrs[ei].elem.eq_c("void")));
        if (terms.len == 1 && compat_zero) {
          out = base;
          return true;
        }
        if (terms.len > 1 && !existing_ptrs[ei].is_const && elem_size_of(existing_ptrs[ei].elem) == 1u &&
            (same_elem_type(a, existing_ptrs[ei].elem, P.elem) || P.is_void ||
             (p_is_cchar && existing_ptrs[ei].elem.eq_c("char")))) {
          AVec<Term> rest;
          for (uint32_t j = 0; j < terms.len; ++j) {
            if (j != i) rest.push(a, terms[j]);
          }
          DividedOffsets div;
          if (divide_offsets_by_size(a, rest.data, rest.len, 1ULL, var_types, div)) {
            out = format_ptr_add(a, base, div);
            return true;
          }
        }
      }
    }
  }
  return false;
}

Str wrap_assigned_rhs(VolatileArena& a, Str rhs, const PromotedInfo& P,
                      const AVec<PromotedInfo>& promoted,
                      const AVec<ExistingPtr>& existing_ptrs) {
  Str t = rhs.trim();
  if (t.eq_c("0") || t.eq_c("NULL")) return t;

  AVec<Term> terms;
  if (split_additive_terms(a, t, terms)) {
    for (uint32_t i = 0; i < terms.len; ++i) {
      if (terms[i].sign != '+') continue;
      Str base = strip_outer_parens(terms[i].expr);
      int32_t pi = find_promoted(promoted, base);
      if (pi >= 0 && same_elem_type(a, promoted[pi].elem, P.elem)) return t;
      int32_t ei = find_existing_ptr(existing_ptrs, base);
      if (ei >= 0 &&
          (same_elem_type(a, existing_ptrs[ei].elem, P.elem) ||
           (terms.len == 1 && existing_ptrs[ei].elem.eq_c("void") && !existing_ptrs[ei].is_const))) {
        return t;
      }
    }
  }

  // Strip ^\(\s*(?:unsigned\s+__int64|uintptr_t|uint64_t|uint64)\s*\)\s*
  Str uncast = t;
  if (t.n >= 3 && t.p[0] == '(') {
    int32_t cl = match_paren(t, 0);
    if (cl >= 2) {
      Str cty = t.slice(1, static_cast<uint32_t>(cl)).trim();
      uint32_t p = 0;
      bool is_u = (match_kw_ws_rw(cty, p, "unsigned") && cty.slice(p, cty.n).eq_c("__int64")) ||
                  cty.eq_c("uintptr_t") || cty.eq_c("uint64_t") || cty.eq_c("uint64");
      if (is_u) uncast = t.slice(static_cast<uint32_t>(cl) + 1, t.n).trim_start();
    }
  }

  // operator new(...) / operator new[](...)
  {
    uint32_t p = 0;
    if (match_kw_ws_rw(uncast, p, "operator")) {
      if (uncast.slice(p, uncast.n).starts_with_c("new") &&
          (p + 3 == uncast.n || !is_word(uncast.p[p + 3]))) {
        p += 3;
        if (p + 1 < uncast.n && uncast.p[p] == '[' && uncast.p[p + 1] == ']') p += 2;
        while (p < uncast.n && is_ws(uncast.p[p])) ++p;
        if (p < uncast.n && uncast.p[p] == '(' && match_paren(uncast, p) == static_cast<int32_t>(uncast.n - 1)) {
          StrBuf sb;
          sb.push_ch(a, '('); sb.push_str(a, P.elem); sb.push_c(a, " *)"); sb.push_str(a, uncast);
          return sb.view();
        }
      }
    }
  }
  if (uncast.n > 2 && is_ident_start(uncast.p[0])) {
    uint32_t p = 1;
    while (p < uncast.n && is_ident_char(uncast.p[p])) ++p;
    Str fn = uncast.slice(0, p);
    uint32_t q = p;
    while (q < uncast.n && is_ws(uncast.p[q])) ++q;
    if (q < uncast.n && uncast.p[q] == '(' && match_paren(uncast, p) == static_cast<int32_t>(uncast.n - 1)) {
      if (is_alloc_func(fn)) return uncast;
      if (is_char_ptr_ret_func(fn) && (P.elem.eq_c("char") || P.elem.eq_c("const char") || P.is_void)) return uncast;
    }
  }
  if (P.elem.eq_c("const char") && uncast.n >= 2u && uncast.p[0] == '"' && uncast.p[uncast.n - 1u] == '"') {
    return uncast;
  }

  // Already cast to `(P.elem *)`
  StrBuf prefix_buf;
  prefix_buf.push_ch(a, '(');
  prefix_buf.push_str(a, P.elem);
  prefix_buf.push_c(a, " *)");
  Str prefix = prefix_buf.view();
  if (t.n >= prefix.n && bytes_eq(t.p, prefix.p, prefix.n)) return t;

  Str inner = t;
  if (inner.n >= 3 && inner.p[0] == '(') {
    int32_t cl = match_paren(inner, 0);
    if (cl >= 2) {
      Str cty = inner.slice(1, static_cast<uint32_t>(cl)).trim();
      uint32_t p = 0;
      bool is_u = (match_kw_ws_rw(cty, p, "unsigned") && cty.slice(p, cty.n).eq_c("__int64")) ||
                  cty.eq_c("uintptr_t");
      if (is_u) {
        Str rest = inner.slice(static_cast<uint32_t>(cl) + 1, inner.n).trim_start();
        if (is_unary_expr(rest)) inner = rest;
      }
    }
  }
  StrBuf sb;
  sb.push_str(a, prefix);
  if (is_unary_expr(inner)) {
    sb.push_str(a, inner);
  } else {
    sb.push_ch(a, '('); sb.push_str(a, inner); sb.push_ch(a, ')');
  }
  return sb.view();
}

Str rewrite_assigned_rhs(VolatileArena& a, Str rhs, const PromotedInfo& P,
                         const AVec<PromotedInfo>& promoted,
                         const AVec<ExistingPtr>& existing_ptrs,
                         const AVec<VarTypeEntry>& var_types) {
  Str direct;
  if (try_rewrite_direct_copy_rhs(a, rhs, P, promoted, existing_ptrs, var_types, direct)) return direct;
  return wrap_assigned_rhs(a, rhs, P, promoted, existing_ptrs);
}

static uint64_t parse_sizeof_elem_rw(VolatileArena& a, Str expr) {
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

static bool is_safe_scaled_var_type_rw(Str vt) {
  if (vt.empty()) return false;
  if (is_int64_type(vt)) return true;
  return vt.eq_c("int") || vt.eq_c("int32_t") || vt.eq_c("int32") || vt.eq_c("__int32") ||
         vt.eq_c("signed") || vt.eq_c("signed int") ||
         vt.eq_c("long") || vt.eq_c("long long") || vt.eq_c("unsigned long") ||
         vt.eq_c("unsigned long long") || vt.eq_c("size_t") || vt.eq_c("ptrdiff_t") ||
         vt.eq_c("ssize_t");
}

static bool is_any_int_var_type_rw(Str vt) {
  if (is_safe_scaled_var_type_rw(vt)) return true;
  return vt.eq_c("uint32_t") || vt.eq_c("uint32") || vt.eq_c("unsigned int") || vt.eq_c("unsigned") ||
         vt.eq_c("_DWORD") || vt.eq_c("uint16_t") || vt.eq_c("uint16") || vt.eq_c("unsigned short") ||
         vt.eq_c("short") || vt.eq_c("int16_t") || vt.eq_c("int16") ||
         vt.eq_c("uint8_t") || vt.eq_c("uint8") || vt.eq_c("unsigned char") ||
         vt.eq_c("int8_t") || vt.eq_c("int8") || vt.eq_c("signed char") || vt.eq_c("char");
}

static bool is_safe_scaled_idx_rw(Str expr, const AVec<VarTypeEntry>& var_types, bool allow_u32_with_64_scale = false) {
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
      ok_cty = is_any_int_var_type_rw(cty);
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
                     ? is_any_int_var_type_rw(var_types[i].type)
                     : is_safe_scaled_var_type_rw(var_types[i].type);
        }
      }
      return false;
    }
  }
  return false;
}

static bool has_lower_prec_than_mul_rw(Str s) {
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

static bool divide_scaled_term_rw(VolatileArena& a, Str raw_term, uint64_t D,
                                  const AVec<VarTypeEntry>& var_types, Str& out_expr, bool& out_is_zero) {
  if (divide_term_by_size(a, raw_term, D, var_types, out_expr, out_is_zero)) return true;
  if (D <= 1ULL) return false;
  Str term = strip_outer_parens(raw_term);
  uint64_t solo_sz = parse_sizeof_elem_rw(a, term);
  if (solo_sz > 0ULL && solo_sz % D == 0ULL) {
    StrBuf nb;
    nb.push_u64(a, solo_sz / D);
    out_expr = nb.view();
    out_is_zero = false;
    return true;
  }
  Str lhs, rhs;
  if (!has_lower_prec_than_mul_rw(term) && split_top_binary_op(term, "*", lhs, rhs)) {
    Str l_clean = strip_outer_parens(lhs);
    Str r_clean = strip_outer_parens(rhs);
    auto emit_scaled = [&](Str idx_expr, uint64_t k, bool is64_scale) -> bool {
      if (k == 0ULL || k % D != 0ULL) return false;
      if (!is_safe_scaled_idx_rw(idx_expr, var_types, is64_scale)) return false;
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
    uint64_t rsz = parse_sizeof_elem_rw(a, r_clean);
    if (rsz > 0ULL && emit_scaled(lhs, rsz, true)) return true;
    uint64_t lsz = parse_sizeof_elem_rw(a, l_clean);
    if (lsz > 0ULL && emit_scaled(rhs, lsz, true)) return true;
    uint64_t rlit = 0ULL;
    if (parse_int_literal(r_clean, rlit) && emit_scaled(lhs, rlit, match_lit64_suffix(r_clean))) return true;
    uint64_t llit = 0ULL;
    if (parse_int_literal(l_clean, llit) && emit_scaled(rhs, llit, match_lit64_suffix(l_clean))) return true;
  }
  if (split_top_binary_op(term, "<<", lhs, rhs)) {
    uint64_t sh = 0ULL;
    if (parse_int_literal(strip_outer_parens(rhs), sh) && sh > 0ULL && sh < 64ULL &&
        (1ULL << sh) == D && is_safe_scaled_idx_rw(lhs, var_types, false)) {
      out_expr = strip_outer_parens(lhs); out_is_zero = false; return true;
    }
  }
  return false;
}

static bool divide_scaled_offsets_rw(VolatileArena& a, const Term* terms, uint32_t count, uint64_t D,
                                     const AVec<VarTypeEntry>& var_types, DividedOffsets& out) {
  if (divide_offsets_by_size(a, terms, count, D, var_types, out)) return true;
  if (D <= 1ULL || count == 0u) return false;
  AVec<Term> parts;
  uint64_t const_mag = 0ULL;
  bool const_neg = false;
  bool has_const = false;
  for (uint32_t i = 0; i < count; ++i) {
    Str div_expr;
    bool div_zero = false;
    if (!divide_scaled_term_rw(a, terms[i].expr, D, var_types, div_expr, div_zero)) return false;
    if (div_zero) continue;
    uint64_t as_lit = 0ULL;
    if (parse_int_literal(div_expr, as_lit)) {
      bool term_neg = (terms[i].sign == '-');
      if (!has_const || const_mag == 0ULL) {
        const_mag = as_lit;
        const_neg = term_neg;
      } else if (const_neg == term_neg) {
        if (const_mag > 0xFFFFFFFFFFFFFFFFULL - as_lit) return false;
        const_mag += as_lit;
      } else if (const_mag >= as_lit) {
        const_mag -= as_lit;
      } else {
        const_mag = as_lit - const_mag;
        const_neg = term_neg;
      }
      has_const = true;
    } else {
      parts.push(a, {terms[i].sign, div_expr});
    }
  }
  if (has_const && const_mag != 0ULL) {
    StrBuf nb;
    nb.push_u64(a, const_mag);
    parts.push(a, {const_neg ? '-' : '+', nb.view()});
  }
  if (parts.len == 0u) {
    out.text = str_c("0");
    out.is_zero = true;
    out.term_count = 0u;
    out.lead_sign = '+';
    out.parts = nullptr;
    out.part_count = 0u;
    return true;
  }
  StrBuf sb;
  for (uint32_t i = 0; i < parts.len; ++i) {
    if (i == 0u) {
      if (parts[i].sign == '-') sb.push_ch(a, '-');
      sb.push_str(a, parts[i].expr);
    } else {
      sb.push_c(a, parts[i].sign == '-' ? " - " : " + ");
      sb.push_str(a, parts[i].expr);
    }
  }
  out.text = sb.view();
  out.is_zero = false;
  out.term_count = parts.len;
  out.lead_sign = parts[0].sign;
  out.parts = parts.data;
  out.part_count = parts.len;
  return true;
}

Str rewrite_derefs_and_casts_in_line(VolatileArena& a, Str code,
                                     const AVec<PromotedInfo>& promoted,
                                     const AVec<VarTypeEntry>& var_types) {
  AVec<DerefCastSpan> spans;
  find_deref_and_cast_spans(a, code, spans);
  if (spans.len == 0) return code;

  AVec<TextEdit> edits;
  for (uint32_t s = 0; s < spans.len; ++s) {
    const DerefCastSpan& sp = spans[s];
    int32_t matched_pi = -1;
    AVec<Term> matched_off;
    for (uint32_t pi = 0; pi < promoted.len; ++pi) {
      if (!promoted[pi].active) continue;
      Str X = promoted[pi].name;
      if (!contains_ident(sp.operand, X)) continue;
      if (!sp.parenthesized && sp.operand.eq(X)) {
        matched_pi = static_cast<int32_t>(pi);
        break;
      }
      AVec<Term> off;
      if (decompose_addr_expr(a, sp.operand, X, off)) {
        matched_pi = static_cast<int32_t>(pi);
        matched_off = off;
        break;
      }
    }
    if (matched_pi < 0) continue;
    const PromotedInfo& P = promoted[matched_pi];
    if (P.is_void && sp.is_deref) continue;

    bool has_rep = false;
    Str rep = {nullptr, 0};
    if (sp.is_deref) {
      uint64_t deref_sz = elem_size_of(sp.elem);
      if (matched_off.len == 0) {
        StrBuf sb;
        if (same_elem_type(a, sp.elem, P.elem)) {
          sb.push_ch(a, '*'); sb.push_str(a, P.name);
        } else {
          sb.push_c(a, "*("); sb.push_str(a, sp.raw_type); sb.push_c(a, " *)"); sb.push_str(a, P.name);
        }
        rep = sb.view(); has_rep = true;
      } else if (same_elem_type(a, sp.elem, P.elem)) {
        DividedOffsets div;
        if (divide_scaled_offsets_rw(a, matched_off.data, matched_off.len, P.size, var_types, div)) {
          StrBuf sb;
          if (div.is_zero) {
            sb.push_ch(a, '*'); sb.push_str(a, P.name);
          } else {
            sb.push_str(a, P.name); sb.push_ch(a, '['); sb.push_str(a, div.text); sb.push_ch(a, ']');
          }
          rep = sb.view(); has_rep = true;
        }
      } else if (P.size == 1ULL) {
        has_rep = false;
      } else if (deref_sz > 0) {
        DividedOffsets div;
        if (divide_scaled_offsets_rw(a, matched_off.data, matched_off.len, deref_sz, var_types, div)) {
          StrBuf sb;
          if (div.is_zero) {
            sb.push_c(a, "*("); sb.push_str(a, sp.raw_type); sb.push_c(a, " *)"); sb.push_str(a, P.name);
          } else {
            StrBuf cast_base;
            cast_base.push_ch(a, '('); cast_base.push_str(a, sp.raw_type); cast_base.push_c(a, " *)"); cast_base.push_str(a, P.name);
            sb.push_c(a, "*("); sb.push_str(a, format_ptr_add(a, cast_base.view(), div)); sb.push_ch(a, ')');
          }
          rep = sb.view(); has_rep = true;
        }
      }
    } else {
      if (matched_off.len == 0) {
        if ((same_elem_type(a, sp.elem, P.elem) && !sp.is_const) ||
            (P.elem.eq_c("const char") && sp.elem.eq_c("char") && sp.is_const) ||
            (sp.elem.eq_c("void") && P.is_void)) {
          rep = P.name; has_rep = true;
        }
      } else if (!P.is_void) {
        DividedOffsets div;
        if (divide_scaled_offsets_rw(a, matched_off.data, matched_off.len, P.size, var_types, div)) {
          Str addr_text = format_ptr_add(a, P.name, div);
          if (same_elem_type(a, sp.elem, P.elem) && !sp.is_const) {
            Str before = code.slice(0, sp.start).trim_end();
            Str after = code.slice(sp.end, code.n).trim_start();
            bool safe_before = before.empty();
            if (!safe_before) {
              char bc = before.p[before.n - 1];
              if (bc == '=' || bc == ',' || bc == '(' || bc == '?' || bc == ':') safe_before = true;
              else if (before.ends_with_c("return") && (before.n == 6 || !is_word(before.p[before.n - 7]))) safe_before = true;
            }
            bool safe_after = after.empty();
            if (!safe_after) {
              char ac = after.p[0];
              if (ac == ';' || ac == ',' || ac == ')' || ac == ':' || ac == '?') safe_after = true;
            }
            if (div.is_zero || (safe_before && safe_after)) {
              rep = addr_text;
            } else {
              StrBuf sb; sb.push_ch(a, '('); sb.push_str(a, addr_text); sb.push_ch(a, ')');
              rep = sb.view();
            }
            has_rep = true;
          } else {
            StrBuf sb;
            sb.push_ch(a, '('); sb.push_str(a, sp.raw_type); sb.push_c(a, " *)(");
            sb.push_str(a, addr_text); sb.push_ch(a, ')');
            rep = sb.view(); has_rep = true;
          }
        }
      }
    }

    if (has_rep && !rep.eq(code.slice(sp.start, sp.end))) {
      edits.push(a, index_base_edit_rw(code, {sp.start, sp.end, rep}));
    }
  }
  return apply_edits(a, code, edits);
}

static Str unwrap_intptr_cast_rw(Str expr);

static bool strip_byte_ptr_cast_rw(Str expr, Str& out_inner) {
  Str t = strip_outer_parens(expr);
  if (t.n < 8u || t.p[0] != '(') return false;
  int32_t cl = match_paren(t, 0);
  if (cl < 5 || static_cast<uint32_t>(cl) + 1u >= t.n) return false;
  Str cty = t.slice(1u, static_cast<uint32_t>(cl)).trim();
  if (cty.p[cty.n - 1u] != '*') return false;
  cty = cty.slice(0u, cty.n - 1u).trim();
  uint32_t p = 0u;
  match_kw_ws_rw(cty, p, "const");
  Str base = cty.slice(p, cty.n).trim();
  if (!(base.eq_c("uint8_t") || base.eq_c("uint8") || base.eq_c("unsigned char") ||
        base.eq_c("char") || base.eq_c("_BYTE") || base.eq_c("int8_t"))) {
    return false;
  }
  Str rest = t.slice(static_cast<uint32_t>(cl) + 1u, t.n).trim();
  if (!is_unary_expr(rest)) return false;
  out_inner = strip_outer_parens(rest);
  return true;
}

static bool decompose_existing_ptr_addr_rw(VolatileArena& a, Str operand, Str name,
                                           AVec<Term>& out_off, bool& out_byte_cast) {
  if (decompose_addr_expr(a, operand, name, out_off)) {
    Str raw_inner = strip_outer_parens(operand);
    AVec<Term> terms;
    if (split_additive_terms(a, raw_inner, terms)) {
      for (uint32_t t = 0u; t < terms.len; ++t) {
        uint32_t ulen = 0u;
        if (match_u64_cast_prefix(terms[t].expr.trim(), ulen) && unwrap_u64_cast(terms[t].expr).eq(name)) {
          out_byte_cast = true;
          break;
        }
      }
    }
    return true;
  }
  Str raw_inner = strip_outer_parens(operand);
  AVec<Term> terms;
  if (!split_additive_terms(a, raw_inner, terms)) return false;
  int32_t found = -1;
  for (uint32_t t = 0u; t < terms.len; ++t) {
    Str inner;
    if (strip_byte_ptr_cast_rw(terms[t].expr, inner)) {
      Str un = unwrap_u64_cast(inner);
      if (un.eq(name)) {
        if (terms[t].sign != '+' || found >= 0) return false;
        found = static_cast<int32_t>(t);
        out_byte_cast = true;
        continue;
      }
    }
    if (contains_ident(terms[t].expr, name)) return false;
  }
  if (found < 0) return false;
  for (uint32_t t = 0u; t < terms.len; ++t) {
    if (static_cast<int32_t>(t) != found) out_off.push(a, terms[t]);
  }
  return true;
}

// #10197, OUT-R9-002 (wasm-phase13-ida-pointers-full-parity.test.mjs):
// *(_DWORD *)p displays as *p for int *p. Only a display width marker
// in the cast can defer to the declaration. An explicit ((int32_t *)p)[i]
// on uint32_t *p must keep the signed read before a right shift.
static bool compatible_deref(VolatileArena& a, Str cast, Str declared, bool reexecutable) {
  if (same_elem_type(a, cast, declared)) return true;
  if (reexecutable || !(cast.eq_c("_BYTE") || cast.eq_c("_WORD") || cast.eq_c("_DWORD") ||
                        cast.eq_c("_QWORD") || cast.eq_c("_OWORD"))) return false;
  return deref_int_width_of(cast) == deref_int_width_of(declared);
}

// #10197: (++ and -- included) rewriting (*(_DWORD *)p)++ as (*p)++
// would write through const int *p. See the Phase 13 parity regression.
static bool writes_lvalue(Str code, uint32_t start, uint32_t end) {
  Str before = code.slice(0, start).trim_end();
  Str after = code.slice(end, code.n).trim_start();
  while (before.ends_with_c("(") && after.starts_with_c(")")) {
    before = before.slice(0, before.n - 1).trim_end();
    after = after.slice(1, after.n).trim_start();
  }
  if (before.ends_with_c("++") || before.ends_with_c("--") ||
      after.starts_with_c("++") || after.starts_with_c("--")) return true;
  uint32_t p = 0;
  if (after.starts_with_c("<<") || after.starts_with_c(">>")) p = 2;
  else if (after.n && str_c("+-*/%&|^").find_char(after.p[0]) >= 0) p = 1;
  return p < after.n && after.p[p] == '=' && (p + 1 == after.n || after.p[p + 1] != '=');
}

static Str fold_cast_subscript_existing_rw(VolatileArena& a, Str code,
                                           const AVec<ExistingPtr>& existing_ptrs, bool reexecutable) {
  if (code.find_c("((") < 0 || code.find_char('[') < 0) return code;
  AVec<TextEdit> edits;
  for (uint32_t i = 0u; i + 8u < code.n; ++i) {
    if (code.p[i] != '(' || code.p[i + 1u] != '(') continue;
    // A redundant pointer cast inside a call is not the base of the
    // following subscript. Keep the call delimiters, including across trivia.
    Str prefix = code.slice(0u, i).trim_end();
    if (prefix.empty() || prefix.ends_with_c("*/")) continue;
    char tail = prefix.p[prefix.n - 1u];
    // A UTF-8 tail may end a user identifier; it is not a proven operator.
    if (tail == ')' || tail == ']' || static_cast<unsigned char>(tail) >= 0x80u) continue;
    if (tail == '>') {
      // A trailing '>' may end a C++ template-id. Retain plain C
      // comparisons whose left operand is explicitly a returned name.
      Str expr = prefix.slice(0u, prefix.n - 1u).trim();
      uint32_t pos = 0u;
      if (!match_kw_ws_rw(expr, pos, "return")) continue;
      Str lhs = expr.slice(pos, expr.n);
      if (lhs.eq_c("operator") || !is_ident_exact_rw(lhs)) continue;
    }
    if (is_word(tail) && !(is_ws(code.p[i - 1u]) && prefix.trim_start().eq_c("return"))) continue;
    int32_t outer_cl = match_paren(code, i);
    if (outer_cl < 6) continue;
    uint32_t u_ocl = static_cast<uint32_t>(outer_cl);
    uint32_t q = u_ocl + 1u;
    while (q < code.n && is_ws(code.p[q])) ++q;
    if (q >= code.n || code.p[q] != '[') continue;
    int32_t ty_cl = match_paren(code, i + 1u);
    if (ty_cl <= static_cast<int32_t>(i) + 2 || static_cast<uint32_t>(ty_cl) >= u_ocl) continue;
    Str cty = code.slice(i + 2u, static_cast<uint32_t>(ty_cl)).trim();
    if (cty.n < 2u || cty.p[cty.n - 1u] != '*') continue;
    Str cbase = cty.slice(0u, cty.n - 1u).trim();
    uint32_t cp = 0u;
    match_kw_ws_rw(cbase, cp, "const");
    Str celem = elem_type(a, cbase.slice(cp, cbase.n));
    if (elem_size_of(celem) == 0u) continue;
    Str op_raw = code.slice(static_cast<uint32_t>(ty_cl) + 1u, u_ocl).trim();
    Str op_name = unwrap_intptr_cast_rw(strip_outer_parens(op_raw));
    int32_t ei = find_existing_ptr(existing_ptrs, op_name);
    if (ei < 0) continue;
    const ExistingPtr& ex = existing_ptrs[ei];
    if (ex.elem.eq_c("void") || ex.elem.starts_with_c("volatile ") ||
        (ex.is_array && elem_size_of(ex.elem) < 4u)) continue;
    if (!compatible_deref(a, celem, ex.elem, reexecutable)) continue;
    int32_t br_cl = -1;
    int32_t bd = 0;
    for (uint32_t k = q; k < code.n; ++k) {
      if (code.p[k] == '[') ++bd;
      else if (code.p[k] == ']') { --bd; if (bd == 0) { br_cl = static_cast<int32_t>(k); break; } }
    }
    if (br_cl < 0) continue;
    if (ex.is_const && writes_lvalue(code, i, static_cast<uint32_t>(br_cl) + 1u)) continue;
    edits.push(a, {i, u_ocl + 1u, ex.name});
  }
  return apply_edits(a, code, edits);
}

static Str rewrite_existing_ptr_derefs_in_line_impl(VolatileArena& a, Str code,
                                        const AVec<ExistingPtr>& existing_ptrs,
                                        const AVec<VarTypeEntry>& var_types,
                                        bool reexecutable) {
  // Drop redundant `(T *)` on allocator calls assigned to an existing typed pointer
  Str lhs, rhs;
  if (match_any_assign_stmt(code, lhs, rhs) && find_existing_ptr(existing_ptrs, lhs) >= 0) {
    Str r = rhs.trim();
    if (r.n >= 5 && r.p[0] == '(') {
      int32_t cl = match_paren(r, 0);
      if (cl >= 2) {
        Str cty = r.slice(1, static_cast<uint32_t>(cl)).trim();
        if (cty.n > 1 && cty.p[cty.n - 1] == '*') {
          Str base = cty.slice(0, cty.n - 1).trim();
          bool ok_ty = base.eq_c("_BYTE") || base.eq_c("_WORD") || base.eq_c("_DWORD") ||
                       base.eq_c("_QWORD") || base.eq_c("_OWORD") || base.eq_c("char") ||
                       base.eq_c("short") || base.eq_c("int") || base.eq_c("long") ||
                       base.eq_c("float") || base.eq_c("double") || base.starts_with_c("unsigned ");
          if (!ok_ty && reexecutable) {
            ok_ty = base.eq_c("uint8_t") || base.eq_c("uint16_t") || base.eq_c("uint32_t") ||
                    base.eq_c("uint64_t") || base.eq_c("uint64") || base.eq_c("uint128") ||
                    base.eq_c("int8_t") || base.eq_c("int16_t") || base.eq_c("int32_t") ||
                    base.eq_c("int64_t") || base.eq_c("void");
          }
          if (ok_ty) {
            Str call = r.slice(static_cast<uint32_t>(cl) + 1, r.n).trim();
            uint32_t fp = 0;
            while (fp < call.n && is_ident_char(call.p[fp])) ++fp;
            Str fn = call.slice(0, fp);
            if (fn.eq_c("malloc") || fn.eq_c("calloc") || fn.eq_c("realloc") || fn.eq_c("aligned_alloc")) {
              uint32_t q = fp;
              while (q < call.n && is_ws(call.p[q])) ++q;
              if (q < call.n && call.p[q] == '(' && match_paren(call, q) == static_cast<int32_t>(call.n - 1)) {
                StrBuf sb;
                sb.push_str(a, lhs); sb.push_c(a, " = "); sb.push_str(a, call); sb.push_ch(a, ';');
                return sb.view();
              }
            }
          }
        }
      }
    }
  }

  code = fold_cast_subscript_existing_rw(a, code, existing_ptrs, reexecutable);
  AVec<DerefCastSpan> spans;
  find_deref_and_cast_spans(a, code, spans);
  if (spans.len == 0) return code;

  AVec<VarTypeEntry> empty_vt;
  AVec<TextEdit> edits;
  for (uint32_t s = 0; s < spans.len; ++s) {
    const DerefCastSpan& sp = spans[s];
    int32_t matched_ei = -1;
    AVec<Term> matched_off;
    bool used_byte_cast = false;
    for (uint32_t ei = 0; ei < existing_ptrs.len; ++ei) {
      const ExistingPtr& ex = existing_ptrs[ei];
      if (ex.elem.eq_c("void") || ex.elem.starts_with_c("volatile ") ||
          (ex.is_array && elem_size_of(ex.elem) < 4u) || !contains_sub_rw(sp.operand, ex.name)) continue;
      bool match_elem = sp.is_deref ? compatible_deref(a, sp.elem, ex.elem, reexecutable)
                                    : same_elem_type(a, sp.elem, ex.elem);
      if (!match_elem) continue;
      if (!sp.parenthesized && sp.operand.eq(ex.name)) {
        matched_ei = static_cast<int32_t>(ei);
        break;
      }
      AVec<Term> off;
      // OUT-R9-001: commit byte units only for the winning base.
      bool byte_candidate = false;
      if (decompose_existing_ptr_addr_rw(a, sp.operand, ex.name, off, byte_candidate)) {
        used_byte_cast = byte_candidate;
        matched_ei = static_cast<int32_t>(ei);
        matched_off = off;
        break;
      }
    }
    if (matched_ei < 0) continue;
    const ExistingPtr& ex = existing_ptrs[matched_ei];
    bool has_rep = false;
    Str rep = {nullptr, 0};

    if (sp.is_deref) {
      if (ex.is_const && writes_lvalue(code, sp.start, sp.end)) continue;
      if (matched_off.len == 0) {
        StrBuf sb; sb.push_ch(a, '*'); sb.push_str(a, ex.name);
        rep = sb.view(); has_rep = true;
      } else if (used_byte_cast) {
        uint32_t sz = elem_size_of(ex.elem);
        if (sz > 0) {
          DividedOffsets div;
          if (divide_scaled_offsets_rw(a, matched_off.data, matched_off.len, sz, var_types, div)) {
            StrBuf sb;
            if (div.is_zero) { sb.push_ch(a, '*'); sb.push_str(a, ex.name); }
            else { sb.push_str(a, ex.name); sb.push_ch(a, '['); sb.push_str(a, div.text); sb.push_ch(a, ']'); }
            rep = sb.view(); has_rep = true;
          }
        }
      } else {
        DividedOffsets div;
        if (divide_offsets_by_size(a, matched_off.data, matched_off.len, 1ULL, empty_vt, div)) {
          StrBuf sb;
          if (div.is_zero) { sb.push_ch(a, '*'); sb.push_str(a, ex.name); }
          else { sb.push_str(a, ex.name); sb.push_ch(a, '['); sb.push_str(a, div.text); sb.push_ch(a, ']'); }
          rep = sb.view(); has_rep = true;
        }
      }
    } else if (!ex.is_array && matched_off.len == 0 && !sp.is_const && !ex.is_const) {
      rep = ex.name; has_rep = true;
    } else if (reexecutable && matched_off.len > 0 && !sp.is_const && !ex.is_const &&
               same_elem_type(a, sp.elem, ex.elem)) {
      uint32_t sz = used_byte_cast ? elem_size_of(ex.elem) : 1u;
      if (sz > 0) {
        DividedOffsets div;
        if (divide_scaled_offsets_rw(a, matched_off.data, matched_off.len, sz, used_byte_cast ? var_types : empty_vt, div)) {
          Str addr_text = format_ptr_add(a, ex.name, div);
          Str before = code.slice(0, sp.start).trim_end();
          Str after = code.slice(sp.end, code.n).trim_start();
          bool safe_before = before.empty();
          if (!safe_before) {
            char bc = before.p[before.n - 1];
            if (bc == '=' || bc == ',' || bc == '(' || bc == '?' || bc == ':') safe_before = true;
            else if (before.ends_with_c("return") && (before.n == 6 || !is_word(before.p[before.n - 7]))) safe_before = true;
          }
          bool safe_after = after.empty();
          if (!safe_after) {
            char ac = after.p[0];
            if (ac == ';' || ac == ',' || ac == ')' || ac == ':' || ac == '?') safe_after = true;
          }
          if (div.is_zero || (safe_before && safe_after)) {
            rep = addr_text;
          } else {
            StrBuf sb; sb.push_ch(a, '('); sb.push_str(a, addr_text); sb.push_ch(a, ')');
            rep = sb.view();
          }
          has_rep = true;
        }
      }
    }

    if (has_rep && !rep.eq(code.slice(sp.start, sp.end))) {
      edits.push(a, index_base_edit_rw(code, {sp.start, sp.end, rep}));
    }
  }
  return apply_edits(a, code, edits);
}

Str rewrite_existing_ptr_derefs_in_line(VolatileArena& a, Str code,
                                        const AVec<ExistingPtr>& existing_ptrs,
                                        const AVec<VarTypeEntry>& var_types) {
  return rewrite_existing_ptr_derefs_in_line_impl(a, code, existing_ptrs, var_types, false);
}

Str rewrite_libc_args_in_line(VolatileArena& a, Str code,
                              const AVec<PromotedInfo>& promoted,
                              const AVec<VarTypeEntry>& var_types) {
  AVec<LibcCall> calls;
  find_libc_calls(a, code, nullptr, 0, calls);
  if (calls.len == 0) return code;
  AVec<TextEdit> edits;
  for (uint32_t c = 0; c < calls.len; ++c) {
    const LibcCall& call = calls[c];
    for (uint32_t ai = 0; ai < call.arg_count; ++ai) {
      const LibcCallArg& arg = call.args[ai];
      if (arg.index >= MAX_LIBC_SPEC_ARGS || call.spec[arg.index] == LIBC_NONE) continue;
      for (uint32_t pi = 0; pi < promoted.len; ++pi) {
        const PromotedInfo& P = promoted[pi];
        if (!P.active || P.is_void || P.size == 1ULL) continue;
        if (!contains_ident(arg.text, P.name)) continue;
        AVec<Term> off;
        if (!decompose_addr_expr(a, arg.text, P.name, off) || off.len == 0) continue;
        DividedOffsets div;
        if (divide_offsets_by_size(a, off.data, off.len, P.size, var_types, div)) {
          Str new_arg = format_ptr_add(a, P.name, div);
          if (!new_arg.eq(arg.text)) edits.push(a, {arg.start, arg.end, new_arg});
        }
      }
    }
  }
  return apply_edits(a, code, edits);
}

static bool is_string_lit_or_masked(Str s) {
  if (s.n >= 2 && s.p[0] == '"' && s.p[s.n - 1] == '"') return true;
  if (s.n >= 11 && s.starts_with_c("__hexlit") && s.p[s.n - 1] == '_' && s.p[s.n - 2] == '_') {
    for (uint32_t i = 8; i + 2 < s.n; ++i) {
      if (!is_digit(s.p[i])) return false;
    }
    return true;
  }
  return false;
}

static bool is_addr_of_object_expr(Str s) {
  if (s.n < 2 || s.p[0] != '&') return false;
  Str rest = s.slice(1, s.n).trim_start();
  if (rest.n == 0 || !is_ident_start(rest.p[0])) return false;
  uint32_t p = 0;
  while (p < rest.n && is_ident_char(rest.p[p])) ++p;
  if (p == rest.n) return true;
  // Allow simple member/subscript chains: &a.b, &a[i], &a->b
  while (p < rest.n) {
    if (rest.p[p] == '.') {
      ++p;
      if (p >= rest.n || !is_ident_start(rest.p[p])) return false;
      while (p < rest.n && is_ident_char(rest.p[p])) ++p;
    } else if (rest.p[p] == '-' && p + 1 < rest.n && rest.p[p + 1] == '>') {
      p += 2;
      if (p >= rest.n || !is_ident_start(rest.p[p])) return false;
      while (p < rest.n && is_ident_char(rest.p[p])) ++p;
    } else if (rest.p[p] == '[') {
      int depth = 1;
      ++p;
      while (p < rest.n && depth > 0) {
        if (rest.p[p] == '[') ++depth;
        else if (rest.p[p] == ']') --depth;
        ++p;
      }
      if (depth != 0) return false;
    } else {
      return false;
    }
  }
  return true;
}

static Str unwrap_intptr_cast_rw(Str expr) {
  Str t = strip_outer_parens(expr);
  for (;;) {
    if (t.n < 9u || t.p[0] != '(') break;
    int32_t cl = match_paren(t, 0);
    if (cl < 7 || static_cast<uint32_t>(cl) + 1 >= t.n) break;
    Str cty = t.slice(1, static_cast<uint32_t>(cl)).trim();
    if (!cty.eq_c("uintptr_t") && !cty.eq_c("intptr_t") &&
        !cty.eq_c("uint64") && !cty.eq_c("uint64_t") && !cty.eq_c("unsigned __int64")) break;
    Str rest = t.slice(static_cast<uint32_t>(cl) + 1, t.n).trim();
    if (!is_unary_expr(rest)) break;
    t = strip_outer_parens(rest);
  }
  return t;
}

Str drop_redundant_libc_casts(VolatileArena& a, Str code, const AVec<ExistingPtr>& all_ptrs, bool reexecutable) {
  if (code.find_c("pthread_mutex_") >= 0 && code.find_c("(pthread_mutex_t") >= 0) {
    AVec<TextEdit> medits;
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
      uint32_t a_start = p + 1u;
      uint32_t a_end = static_cast<uint32_t>(cl);
      int32_t dp = 0;
      for (uint32_t k = a_start; k < static_cast<uint32_t>(cl); ++k) {
        if (code.p[k] == '(') ++dp;
        else if (code.p[k] == ')') --dp;
        else if (code.p[k] == ',' && dp == 0) { a_end = k; break; }
      }
      while (a_start < a_end && is_ws(code.p[a_start])) ++a_start;
      while (a_end > a_start && is_ws(code.p[a_end - 1u])) --a_end;
      Str arg0 = code.slice(a_start, a_end);
      Str rest{nullptr, 0u};
      if (arg0.starts_with_c("(pthread_mutex_t *)")) rest = arg0.slice(19u, arg0.n).trim();
      else if (arg0.starts_with_c("(pthread_mutex_t*)")) rest = arg0.slice(18u, arg0.n).trim();
      else continue;
      Str inner = unwrap_intptr_cast_rw(strip_outer_parens(rest));
      int32_t ei = find_existing_ptr(all_ptrs, inner);
      if (ei >= 0 && all_ptrs[ei].elem.eq_c("pthread_mutex_t") && !all_ptrs[ei].is_const) {
        medits.push(a, {a_start, a_end, inner});
      }
    }
    if (medits.len > 0u) code = apply_edits(a, code, medits);
  }
  if (code.find_c("perror") >= 0 && code.find_c("char") >= 0) {
    AVec<TextEdit> pedits;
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
            while (a_start < a_end && is_ws(code.p[a_start])) ++a_start;
            while (a_end > a_start && is_ws(code.p[a_end - 1u])) --a_end;
            Str arg0 = code.slice(a_start, a_end);
            Str rest{nullptr, 0u};
            if (arg0.starts_with_c("(const char *)")) rest = arg0.slice(14u, arg0.n).trim();
            else if (arg0.starts_with_c("(const char*)")) rest = arg0.slice(13u, arg0.n).trim();
            else if (arg0.starts_with_c("(char *)")) rest = arg0.slice(8u, arg0.n).trim();
            else if (arg0.starts_with_c("(char*)")) rest = arg0.slice(7u, arg0.n).trim();
            if (rest.n > 0u) {
              Str inner = unwrap_intptr_cast_rw(strip_outer_parens(rest));
              int32_t ei = find_existing_ptr(all_ptrs, inner);
              if (ei >= 0 && all_ptrs[ei].elem.eq_c("char")) {
                pedits.push(a, {a_start, a_end, inner});
              }
            }
          }
        }
      }
    }
    if (pedits.len > 0u) code = apply_edits(a, code, pedits);
  }
  AVec<LibcCall> calls;
  find_libc_calls(a, code, nullptr, 0, calls);
  if (calls.len == 0) return code;
  AVec<TextEdit> edits;
  for (uint32_t c = 0; c < calls.len; ++c) {
    const LibcCall& call = calls[c];
    for (uint32_t ai = 0; ai < call.arg_count; ++ai) {
      const LibcCallArg& arg = call.args[ai];
      if (arg.index >= MAX_LIBC_SPEC_ARGS || call.spec[arg.index] == LIBC_NONE) continue;
      uint8_t arg_kind = call.spec[arg.index];
      Str at = arg.text;
      if (at.n < 8 || at.p[0] != '(') continue;
      int32_t cl = match_paren(at, 0);
      if (cl < 5 || static_cast<uint32_t>(cl) + 1 >= at.n) continue;
      Str cty = at.slice(1, static_cast<uint32_t>(cl)).trim();
      bool is_intptr_only = false;
      bool cast_is_const = false;
      Str cast_base = {nullptr, 0};
      if (reexecutable && (cty.eq_c("uintptr_t") || cty.eq_c("intptr_t"))) {
        is_intptr_only = true;
      } else {
        if (cty.n < 5 || cty.p[cty.n - 1] != '*') continue;
        cty = cty.slice(0, cty.n - 1).trim();
        uint32_t p = 0;
        cast_is_const = match_kw_ws_rw(cty, p, "const");
        cast_base = cty.slice(p, cty.n).trim();
        if (!cast_base.eq_c("void") && !cast_base.eq_c("char")) continue;
      }
      Str after_cast = at.slice(static_cast<uint32_t>(cl) + 1, at.n).trim_start();
      if (!is_unary_expr(after_cast)) continue;
      Str raw_inner = strip_outer_parens(after_cast);
      Str inner = unwrap_intptr_cast_rw(raw_inner);

      bool has_ptr = false;
      Str ptr_elem = {nullptr, 0};
      bool ptr_is_const = false;
      if (is_addr_of_object_expr(inner)) {
        Str target = inner.slice(1, inner.n).trim_start();
        uint32_t bp = 0;
        while (bp < target.n && is_ident_char(target.p[bp])) ++bp;
        Str base_id = target.slice(0, bp);
        bool has_deref_chain = (bp < target.n && (target.p[bp] == '[' || (target.p[bp] == '-' && bp + 1 < target.n && target.p[bp + 1] == '>')));
        has_ptr = true;
        ptr_elem = str_c("unknown");
        ptr_is_const = target.starts_with_c("global_") || target.starts_with_c("__hex_global_");
        if (!ptr_is_const) {
          int32_t ei = find_existing_ptr(all_ptrs, base_id);
          if (ei >= 0) {
            if (all_ptrs[ei].is_const) ptr_is_const = true;
          } else if (has_deref_chain) {
            ptr_is_const = true;
          }
        }
      } else if (is_string_lit_or_masked(inner)) {
        has_ptr = true;
        ptr_elem = str_c("char");
        ptr_is_const = true;
      } else {
        AVec<Term> terms;
        if (split_additive_terms(a, inner, terms)) {
          for (uint32_t t = 0; t < terms.len; ++t) {
            if (terms[t].sign != '+') continue;
            Str base = strip_outer_parens(terms[t].expr);
            int32_t ei = find_existing_ptr(all_ptrs, base);
            if (ei >= 0) {
              if (terms.len > 1 && all_ptrs[ei].elem.eq_c("void")) continue;
              has_ptr = true;
              ptr_elem = all_ptrs[ei].elem;
              ptr_is_const = all_ptrs[ei].is_const;
              break;
            }
          }
        }
      }
      if (!has_ptr) continue;

      if (is_intptr_only) {
        if (arg_kind == LIBC_CVOID ||
            (arg_kind == LIBC_VOID && !ptr_is_const) ||
            (arg_kind == LIBC_CHAR && ptr_elem.eq_c("char") && !ptr_is_const)) {
          edits.push(a, {arg.start, arg.end, inner});
        }
      } else if (cast_base.eq_c("void")) {
        if (arg_kind == LIBC_CVOID || (arg_kind == LIBC_VOID && !ptr_is_const && !cast_is_const)) {
          edits.push(a, {arg.start, arg.end, inner});
        }
      } else if (cast_base.eq_c("char") && arg_kind == LIBC_CHAR && ptr_elem.eq_c("char") &&
                 (!ptr_is_const || cast_is_const)) {
        edits.push(a, {arg.start, arg.end, inner});
      }
    }
  }
  return apply_edits(a, code, edits);
}

static bool is_u128_elem_rw(Str ty) {
  return ty.eq_c("uint128") || ty.eq_c("int128") || ty.eq_c("uint128_t") || ty.eq_c("int128_t") ||
         ty.eq_c("unsigned __int128") || ty.eq_c("__int128") || ty.eq_c("_OWORD");
}

static bool has_side_effect_rw(Str s) {
  // REG-IDA-MESSAGE-SEND-IS-CALL
  if (hex_ida_msg::has_message_send(s.p, s.n)) return true;
  for (uint32_t i = 0; i < s.n; ++i) {
    char c = s.p[i];
    if (c == '+' && i + 1 < s.n && s.p[i + 1] == '+') return true;
    if (c == '-' && i + 1 < s.n && s.p[i + 1] == '-') return true;
    if (c == '=' && (i == 0 || (s.p[i - 1] != '!' && s.p[i - 1] != '=' && s.p[i - 1] != '<' && s.p[i - 1] != '>')) &&
        (i + 1 >= s.n || s.p[i + 1] != '=')) return true;
    if (c == '(' && i > 0) {
      uint32_t q = i;
      while (q > 0 && is_ws(s.p[q - 1])) --q;
      if (q > 0 && is_ident_char(s.p[q - 1])) return true;
    }
  }
  return false;
}

static bool parse_u128_deref_side_rw(Str s, Str& out_elem, Str& out_ptr_expr) {
  s = s.trim();
  if (s.n < 12 || s.p[0] != '*' || s.p[1] != '(') return false;
  int32_t cl = match_paren(s, 1);
  if (cl < 4 || static_cast<uint32_t>(cl) + 1 >= s.n) return false;
  Str cty = s.slice(2, static_cast<uint32_t>(cl)).trim();
  if (cty.n < 2 || cty.p[cty.n - 1] != '*') return false;
  Str base = cty.slice(0, cty.n - 1).trim();
  uint32_t cp = 0;
  match_kw_ws_rw(base, cp, "const");
  Str elem = base.slice(cp, base.n).trim();
  if (!is_u128_elem_rw(elem)) return false;
  Str after = s.slice(static_cast<uint32_t>(cl) + 1, s.n).trim();
  if (after.empty() || !is_unary_expr(after)) return false;
  out_elem = elem;
  out_ptr_expr = strip_outer_parens(after);
  return !out_ptr_expr.empty();
}

enum CopyBaseKind : uint8_t { CBK_NONE = 0, CBK_LOCAL_ARR, CBK_LOCAL_ADDR, CBK_GLOBAL, CBK_PTR };

static bool classify_u128_copy_ptr(VolatileArena& a, Str expr, const AVec<ExistingPtr>& all_ptrs,
                                   bool& out_is_const, CopyBaseKind& out_kind, Str& out_base) {
  if (expr.empty() || has_side_effect_rw(expr)) return false;
  auto classify_addr = [&](Str e, bool& ic, CopyBaseKind& bk, Str& bn) -> bool {
    if (!is_addr_of_object_expr(e)) return false;
    Str target = e.slice(1, e.n).trim_start();
    uint32_t bp = 0;
    while (bp < target.n && is_ident_char(target.p[bp])) ++bp;
    Str base_id = target.slice(0, bp);
    bool has_deref_chain = (bp < target.n && (target.p[bp] == '[' || (target.p[bp] == '-' && bp + 1 < target.n && target.p[bp + 1] == '>')));
    bool is_glob = target.starts_with_c("global_") || target.starts_with_c("__hex_global_");
    ic = is_glob;
    if (!ic) {
      int32_t ei = find_existing_ptr(all_ptrs, base_id);
      if (ei >= 0) {
        if (all_ptrs[ei].is_const) ic = true;
      } else if (has_deref_chain) {
        ic = true;
      }
    }
    bk = is_glob ? CBK_GLOBAL : (has_deref_chain ? CBK_PTR : CBK_LOCAL_ADDR);
    bn = base_id;
    return true;
  };
  if (classify_addr(expr, out_is_const, out_kind, out_base)) return true;

  AVec<Term> terms;
  if (!split_additive_terms(a, expr, terms) || terms.len == 0) return false;
  uint32_t ptr_cnt = 0;
  bool found_void = false;
  for (uint32_t i = 0; i < terms.len; ++i) {
    Str te = strip_outer_parens(terms[i].expr);
    bool ic = false;
    CopyBaseKind bk = CBK_NONE;
    Str bn = {nullptr, 0};
    if (terms[i].sign == '+' && classify_addr(te, ic, bk, bn)) {
      if (ptr_cnt > 0) return false;
      out_is_const = ic;
      out_kind = bk;
      out_base = bn;
      ++ptr_cnt;
      continue;
    }
    if (terms[i].sign == '+') {
      int32_t ei = find_existing_ptr(all_ptrs, te);
      if (ei >= 0) {
        if (ptr_cnt > 0) return false;
        out_is_const = all_ptrs[ei].is_const;
        out_kind = all_ptrs[ei].is_array ? CBK_LOCAL_ARR : CBK_PTR;
        out_base = all_ptrs[ei].name;
        if (all_ptrs[ei].elem.eq_c("void")) found_void = true;
        ++ptr_cnt;
        continue;
      }
    }
    if (te.find_char('(') >= 0) return false;
  }
  if (ptr_cnt != 1) return false;
  if (terms.len > 1 && found_void) return false;
  return true;
}

static Str rewrite_u128_copy_in_line(VolatileArena& a, Str code, const AVec<ExistingPtr>& all_ptrs, bool reexecutable) {
  if (!reexecutable || code.n < 28 || code.p[code.n - 1] != ';') return code;
  if (code.p[0] != '*' || code.find_char('=') < 0) return code;
  int32_t eq = -1;
  int depth = 0;
  for (uint32_t i = 0; i + 1 < code.n; ++i) {
    char c = code.p[i];
    if (c == '(' || c == '[') ++depth;
    else if (c == ')' || c == ']') --depth;
    else if (depth == 0 && c == '=') {
      if (i > 0 && (code.p[i - 1] == '!' || code.p[i - 1] == '=' || code.p[i - 1] == '<' ||
                    code.p[i - 1] == '>' || code.p[i - 1] == '+' || code.p[i - 1] == '-' ||
                    code.p[i - 1] == '*' || code.p[i - 1] == '/' || code.p[i - 1] == '%' ||
                    code.p[i - 1] == '&' || code.p[i - 1] == '|' || code.p[i - 1] == '^')) return code;
      if (i + 1 < code.n && code.p[i + 1] == '=') return code;
      if (eq >= 0) return code;
      eq = static_cast<int32_t>(i);
    }
  }
  if (eq <= 0) return code;
  Str lhs = code.slice(0, static_cast<uint32_t>(eq)).trim();
  Str rhs = code.slice(static_cast<uint32_t>(eq) + 1, code.n - 1).trim();
  Str lelem, lptr, relem, rptr;
  if (!parse_u128_deref_side_rw(lhs, lelem, lptr) || !parse_u128_deref_side_rw(rhs, relem, rptr)) return code;
  bool dst_const = false, src_const = false;
  CopyBaseKind dst_kind = CBK_NONE, src_kind = CBK_NONE;
  Str dst_base = {nullptr, 0}, src_base = {nullptr, 0};
  if (!classify_u128_copy_ptr(a, lptr, all_ptrs, dst_const, dst_kind, dst_base)) return code;
  if (dst_const) return code;
  if (!classify_u128_copy_ptr(a, rptr, all_ptrs, src_const, src_kind, src_base)) return code;
  bool disjoint = (dst_kind == CBK_LOCAL_ARR && src_kind == CBK_GLOBAL) ||
                  (dst_kind == CBK_LOCAL_ADDR && src_kind == CBK_GLOBAL) ||
                  (dst_kind == CBK_LOCAL_ARR && src_kind == CBK_LOCAL_ARR && !dst_base.eq(src_base));
  StrBuf sb;
  sb.push_c(a, disjoint ? "memcpy(" : "memmove(");
  sb.push_str(a, lptr);
  sb.push_c(a, ", ");
  sb.push_str(a, rptr);
  sb.push_c(a, ", 16);");
  return sb.view();
}

Str rewrite_recursive_calls(VolatileArena& a, Str code, const ParsedSig& sig,
                            const AVec<PromotedInfo>& promoted,
                            const AVec<VarTypeEntry>& var_types) {
  StrBuf pat;
  pat.push_str(a, sig.name);
  pat.push_ch(a, '(');
  Str pat_s = pat.view();

  Str cur = code;
  uint32_t from = 0;
  for (;;) {
    int32_t at_i = -1;
    for (uint32_t p = from; p + pat_s.n <= cur.n; ++p) {
      if (bytes_eq(cur.p + p, pat_s.p, pat_s.n)) { at_i = static_cast<int32_t>(p); break; }
    }
    if (at_i < 0) break;
    uint32_t at = static_cast<uint32_t>(at_i);
    from = at + 1;
    if (at > 0 && is_ident_char(cur.p[at - 1])) continue;
    uint32_t open = at + sig.name.n;
    int32_t close_i = match_paren(cur, open);
    if (close_i < 0) break;
    uint32_t close = static_cast<uint32_t>(close_i);
    AVec<Str> args;
    split_top(a, cur.slice(open + 1, close), ',', args);
    bool changed = false;
    for (uint32_t i = 0; i < sig.param_count && i < args.len; ++i) {
      const SigParam& sp = sig.params[i];
      int32_t pi = find_promoted(promoted, sp.name);
      if (pi < 0) continue;
      const PromotedInfo& P = promoted[pi];
      Str arg = args[i].trim();
      if (arg.eq_c("0") || arg.eq_c("NULL") || arg.eq(sp.name)) continue;
      StrBuf pfx; pfx.push_ch(a, '('); pfx.push_str(a, P.elem); pfx.push_c(a, " *)");
      if (arg.n >= pfx.len && bytes_eq(arg.p, pfx.data, pfx.len)) continue;
      int32_t api = find_promoted(promoted, arg);
      if (api >= 0 && same_elem_type(a, promoted[api].elem, P.elem)) continue;
      if (!P.is_void && contains_ident(arg, sp.name)) {
        AVec<Term> off;
        if (decompose_addr_expr(a, arg, sp.name, off) && off.len > 0) {
          DividedOffsets div;
          if (divide_offsets_by_size(a, off.data, off.len, P.size, var_types, div)) {
            StrBuf nb;
            if (i > 0) nb.push_ch(a, ' ');
            nb.push_str(a, format_ptr_add(a, sp.name, div));
            args[i] = nb.view();
            changed = true;
            continue;
          }
        }
      }
      StrBuf nb;
      if (i > 0) nb.push_ch(a, ' ');
      nb.push_str(a, pfx.view());
      if (is_unary_expr(arg)) { nb.push_str(a, arg); }
      else { nb.push_ch(a, '('); nb.push_str(a, arg); nb.push_ch(a, ')'); }
      args[i] = nb.view();
      changed = true;
    }
    if (changed) {
      StrBuf nb;
      nb.push_str(a, cur.slice(0, open + 1));
      for (uint32_t i = 0; i < args.len; ++i) {
        if (i > 0) nb.push_ch(a, ',');
        nb.push_str(a, args[i]);
      }
      nb.push_str(a, cur.slice(close, cur.n));
      cur = nb.view();
    }
  }
  return cur;
}

// ── Uniform-width byte-array promotion ──────────────────────────────────

static bool match_byte_arr_decl(Str decl, bool reexecutable, Str& out_name, uint64_t& out_len, Str& out_init_suffix, Str& out_align_pfx) {
  // ^(?:_Alignas\(\d+\)\s+)?(unsigned\s+__int8|_BYTE|uint8_t)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*(\d+)\s*\](\s*=\s*\{0\})?;$
  out_align_pfx = {nullptr, 0};
  if (decl.n < 10 || decl.p[decl.n - 1] != ';') return false;
  uint32_t p = 0;
  if (reexecutable && decl.starts_with_c("_Alignas(")) {
    int32_t cl = match_paren(decl, 8);
    if (cl > 9) {
      uint32_t np = static_cast<uint32_t>(cl) + 1;
      while (np < decl.n && is_ws(decl.p[np])) ++np;
      out_align_pfx = decl.slice(0, np);
      p = np;
    }
  }
  if (match_kw_ws_rw(decl, p, "unsigned")) {
    if (!match_kw_ws_rw(decl, p, "__int8")) return false;
  } else if (match_kw_ws_rw(decl, p, "_BYTE")) {
    // ok
  } else if (reexecutable && match_kw_ws_rw(decl, p, "uint8_t")) {
    // ok
  } else {
    return false;
  }
  if (p >= decl.n || !is_ident_start(decl.p[p])) return false;
  uint32_t ns = p;
  while (p < decl.n && is_ident_char(decl.p[p])) ++p;
  Str name = decl.slice(ns, p);
  while (p < decl.n && is_ws(decl.p[p])) ++p;
  if (p >= decl.n || decl.p[p] != '[') return false;
  ++p;
  while (p < decl.n && is_ws(decl.p[p])) ++p;
  uint32_t ds = p;
  while (p < decl.n && is_digit(decl.p[p])) ++p;
  if (p == ds) return false;
  Str dstr = decl.slice(ds, p);
  while (p < decl.n && is_ws(decl.p[p])) ++p;
  if (p >= decl.n || decl.p[p] != ']') return false;
  ++p;
  Str suffix = decl.slice(p, decl.n - 1);
  if (suffix.n > 0) {
    // Must match ^\s*=\s*\{0\}$
    uint32_t q = 0;
    while (q < suffix.n && is_ws(suffix.p[q])) ++q;
    if (q >= suffix.n || suffix.p[q] != '=') return false;
    ++q;
    while (q < suffix.n && is_ws(suffix.p[q])) ++q;
    if (!suffix.slice(q, suffix.n).eq_c("{0}")) return false;
  }
  uint64_t blen = 0;
  if (!parse_int_literal(dstr, blen) || blen == 0ULL) return false;
  out_name = name;
  out_len = blen;
  out_init_suffix = suffix;
  return true;
}

static bool match_call_arg_arr_at(Str code, uint32_t pos, Str arr_name,
                                  uint32_t& out_arr_at, Str& out_off_str, uint32_t& out_match_end) {
  // ([(,]\s*(?:\(\s*(?:unsigned\s+__int64|uintptr_t|void\s*\*|const\s+void\s*\*)\s*\)\s*)?)ARR(?:\s*\+\s*(0[xX][0-9A-Fa-f]+|\d+))?(?=\s*[,)])
  if (pos >= code.n || (code.p[pos] != '(' && code.p[pos] != ',')) return false;
  uint32_t p = pos + 1;
  while (p < code.n && is_ws(code.p[p])) ++p;
  const bool cast = p < code.n && code.p[p] == '(';
  if (cast) {
    int32_t cl = match_paren(code, p);
    if (cl > static_cast<int32_t>(p)) {
      Str cty = code.slice(p + 1, static_cast<uint32_t>(cl)).trim();
      uint32_t tp = 0;
      bool ok_c = false;
      if (match_kw_ws_rw(cty, tp, "unsigned") && cty.slice(tp, cty.n).eq_c("__int64")) ok_c = true;
      else if (cty.eq_c("uintptr_t")) ok_c = true;
      else if (cty.n > 1 && cty.p[cty.n - 1] == '*') {
        Str pb = cty.slice(0, cty.n - 1).trim();
        uint32_t cp = 0;
        match_kw_ws_rw(pb, cp, "const");
        if (pb.slice(cp, pb.n).trim().eq_c("void")) ok_c = true;
      }
      if (ok_c) {
        p = static_cast<uint32_t>(cl) + 1;
        while (p < code.n && is_ws(code.p[p])) ++p;
      }
    }
  }
  if (p + arr_name.n > code.n || !bytes_eq(code.p + p, arr_name.p, arr_name.n)) return false;
  uint32_t arr_at = p;
  p += arr_name.n;
  Str off_str = {nullptr, 0};
  uint32_t save = p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p < code.n && code.p[p] == '+') {
    ++p;
    while (p < code.n && is_ws(code.p[p])) ++p;
    uint32_t os = p;
    if (p + 2 < code.n && code.p[p] == '0' && (code.p[p + 1] == 'x' || code.p[p + 1] == 'X') && is_hex(code.p[p + 2])) {
      p += 2;
      while (p < code.n && is_hex(code.p[p])) ++p;
    } else {
      while (p < code.n && is_digit(code.p[p])) ++p;
    }
    if (p > os) {
      off_str = code.slice(os, p);
    } else {
      p = save;
    }
  } else {
    p = save;
  }
  uint32_t end_before_ws = p;
  while (p < code.n && is_ws(code.p[p])) ++p;
  if (p >= code.n || (code.p[p] != ',' && code.p[p] != ')')) return false;
  out_arr_at = arr_at;
  // OUT-R10-001 (test_ida_output_native): casts to an integer or void*
  // keep byte arithmetic. Only direct buf + 8 needs element rescaling.
  out_off_str = cast ? Str{nullptr, 0} : off_str;
  out_match_end = end_before_ws;
  return true;
}

static bool has_u32_rw(const AVec<uint32_t>& v, uint32_t x) {
  for (uint32_t i = 0; i < v.len; ++i) if (v[i] == x) return true;
  return false;
}

void run_uniform_byte_array_promotion(GlobalCtx& ctx) {
  VolatileArena& a = *ctx.a;
  for (uint32_t ii = 0; ii < ctx.body_count; ++ii) {
    uint32_t idx = ctx.body_indices[ii];
    if (!ctx.is_decl_rec[idx]) continue;
    Str arr_name, init_suffix, align_pfx;
    uint64_t byte_len = 0;
    if (!match_byte_arr_decl(ctx.codes[idx], is_reexecutable(ctx), arr_name, byte_len, init_suffix, align_pfx)) continue;

    struct ArrOff { Term* terms; uint32_t count; Str elem; bool is_deref; };
    struct CopyFix { uint32_t b_idx; Str lhs; Str cast_type; };

    AVec<StrCount> arr_deref_counts;
    AVec<ArrOff> arr_offsets;
    AVec<CopyFix> copy_fixups;
    AVec<uint32_t> arg_off_lines;
    bool ok = true;

    for (uint32_t bi_i = 0; bi_i < ctx.body_count; ++bi_i) {
      uint32_t b_idx = ctx.body_indices[bi_i];
      if (b_idx == idx) continue;
      Str b_code = ctx.codes[b_idx];
      if (!contains_sub_rw(b_code, arr_name)) continue;
      AVec<uint32_t> pos;
      find_ident_positions(a, b_code, arr_name, pos);
      if (pos.len == 0) continue;
      if (ctx.is_decl_rec[b_idx]) { ok = false; break; }

      AVec<uint32_t> covered;
      AVec<DerefCastSpan> sb_spans;
      find_deref_and_cast_spans(a, b_code, sb_spans);
      // Sort: derefs first, then shorter span length
      for (uint32_t i = 1; i < sb_spans.len; ++i) {
        DerefCastSpan key = sb_spans[i];
        uint32_t j = i;
        while (j > 0) {
          const DerefCastSpan& prev = sb_spans[j - 1];
          bool swap = false;
          if (prev.is_deref != key.is_deref) swap = !prev.is_deref && key.is_deref;
          else swap = (prev.end - prev.start) > (key.end - key.start);
          if (!swap) break;
          sb_spans[j] = prev;
          --j;
        }
        sb_spans[j] = key;
      }

      for (uint32_t s = 0; s < sb_spans.len; ++s) {
        const DerefCastSpan& sp = sb_spans[s];
        AVec<uint32_t> inner;
        for (uint32_t q = 0; q < pos.len; ++q) {
          if (pos[q] >= sp.op_start && pos[q] < sp.op_end && !has_u32_rw(covered, pos[q])) inner.push(a, pos[q]);
        }
        if (inner.len == 0) continue;
        if (inner.len != 1) { ok = false; break; }
        AVec<Term> off;
        if (!(!sp.parenthesized && sp.operand.eq(arr_name))) {
          if (!decompose_addr_expr(a, sp.operand, arr_name, off)) { ok = false; break; }
        }
        if (sp.is_deref) {
          uint32_t sz = elem_size_of(sp.elem);
          if (sz < 2u) { ok = false; break; }
          if (off.len > 0) {
            DividedOffsets dummy;
            if (!divide_offsets_by_size(a, off.data, off.len, sz, ctx.var_types, dummy)) { ok = false; break; }
          }
          bool found = false;
          for (uint32_t k = 0; k < arr_deref_counts.len; ++k) {
            if (arr_deref_counts[k].key.eq(sp.elem)) { arr_deref_counts[k].count++; found = true; break; }
          }
          if (!found) arr_deref_counts.push(a, {sp.elem, 1u});
          arr_offsets.push(a, {off.data, off.len, sp.elem, true});
          covered.push(a, inner[0]);
        } else if (sp.elem.eq_c("void") || elem_size_of(sp.elem) >= 4u) {
          arr_offsets.push(a, {off.data, off.len, sp.elem, false});
          covered.push(a, inner[0]);
        } else {
          ok = false; break;
        }
      }
      if (!ok) break;

      // Allow arrName or arrName + K passed to calls
      for (uint32_t p = 0; p < b_code.n; ++p) {
        if (b_code.p[p] != '(' && b_code.p[p] != ',') continue;
        uint32_t arr_at = 0, mend = 0;
        Str off_str;
        if (match_call_arg_arr_at(b_code, p, arr_name, arr_at, off_str, mend)) {
          if (!has_u32_rw(covered, arr_at)) {
            covered.push(a, arr_at);
            if (!off_str.empty()) {
              Term* t1 = a.alloc_n<Term>(1);
              if (t1) {
                t1[0] = {'+', off_str};
                arr_offsets.push(a, {t1, 1, str_c("void"), false});
                if (!has_u32_rw(arg_off_lines, b_idx)) arg_off_lines.push(a, b_idx);
              }
            }
          }
        }
      }

      // Allow `v = arrName;` copy
      Str cp_lhs, cp_rhs;
      if (match_any_assign_stmt(b_code, cp_lhs, cp_rhs)) {
        Str r = cp_rhs.trim();
        if (r.n >= 3 && r.p[0] == '(') {
          int32_t cl = match_paren(r, 0);
          if (cl >= 2) {
            Str cty = r.slice(1, static_cast<uint32_t>(cl)).trim();
            uint32_t tp = 0;
            if ((match_kw_ws_rw(cty, tp, "unsigned") && cty.slice(tp, cty.n).eq_c("__int64")) || cty.eq_c("uintptr_t")) {
              r = r.slice(static_cast<uint32_t>(cl) + 1, r.n).trim();
            }
          }
        }
        if (r.eq(arr_name)) {
          int32_t exi = find_existing_ptr(ctx.all_ptrs, cp_lhs);
          Str lhs_ty = lookup_var_type(ctx.var_types, cp_lhs);
          bool ex_ok = (exi >= 0 && (ctx.all_ptrs[exi].elem.eq_c("void") || is_byte_elem(ctx.all_ptrs[exi].elem)));
          bool ty_ok = (!lhs_ty.empty() && is_int64_type(lhs_ty));
          if (ex_ok || ty_ok) {
            int32_t eq_pos = b_code.find_char('=');
            AVec<uint32_t> rhs_pos;
            for (uint32_t q = 0; q < pos.len; ++q) {
              if (static_cast<int32_t>(pos[q]) > eq_pos && !has_u32_rw(covered, pos[q])) rhs_pos.push(a, pos[q]);
            }
            if (rhs_pos.len == 1) {
              covered.push(a, rhs_pos[0]);
              Str cast_type;
              if (exi >= 0) {
                StrBuf cb; cb.push_str(a, ctx.all_ptrs[exi].elem); cb.push_c(a, " *");
                cast_type = cb.view();
              } else {
                cast_type = is_reexecutable(ctx) ? str_c("uintptr_t") : str_c("unsigned __int64");
              }
              copy_fixups.push(a, {b_idx, cp_lhs, cast_type});
            }
          }
        }
      }

      if (covered.len != pos.len) { ok = false; break; }
    }

    if (!ok || arr_deref_counts.len == 0) continue;

    AVec<StrCount> wide_elems;
    bool has_word_deref = false;
    uint32_t wide_total = 0;
    for (uint32_t k = 0; k < arr_deref_counts.len; ++k) {
      uint32_t sz = elem_size_of(arr_deref_counts[k].key);
      if (sz == 2u) has_word_deref = true;
      if (sz >= 4u) {
        wide_elems.push(a, arr_deref_counts[k]);
        wide_total += arr_deref_counts[k].count;
      }
    }
    if (wide_elems.len == 0) continue;
    if (has_word_deref && wide_total < 4u) continue;

    // Sort by count desc, then size asc
    for (uint32_t i = 1; i < wide_elems.len; ++i) {
      StrCount key = wide_elems[i];
      uint32_t j = i;
      while (j > 0) {
        const StrCount& prev = wide_elems[j - 1];
        bool swap = false;
        if (prev.count != key.count) swap = prev.count < key.count;
        else swap = elem_size_of(prev.key) > elem_size_of(key.key);
        if (!swap) break;
        wide_elems[j] = prev;
        --j;
      }
      wide_elems[j] = key;
    }

    Str uniform_elem = {nullptr, 0};
    uint32_t elem_sz = 0;
    for (uint32_t k = 0; k < wide_elems.len; ++k) {
      uint32_t sz = elem_size_of(wide_elems[k].key);
      if (sz == 0 || byte_len % sz != 0ULL) continue;
      bool casts_ok = true;
      for (uint32_t oi = 0; oi < arr_offsets.len; ++oi) {
        if (!arr_offsets[oi].is_deref && arr_offsets[oi].count > 0) {
          DividedOffsets dummy;
          if (!divide_offsets_by_size(a, arr_offsets[oi].terms, arr_offsets[oi].count, sz, ctx.var_types, dummy)) {
            casts_ok = false; break;
          }
        }
      }
      if (casts_ok) { uniform_elem = wide_elems[k].key; elem_sz = sz; break; }
    }
    if (uniform_elem.empty()) continue;

    if (is_reexecutable(ctx)) uniform_elem = c11_elem_type(uniform_elem);
    uint64_t elem_count = byte_len / elem_sz;
    StrBuf db;
    if (!align_pfx.empty()) db.push_str(a, align_pfx);
    db.push_str(a, uniform_elem); db.push_ch(a, ' '); db.push_str(a, arr_name);
    db.push_ch(a, '['); db.push_u64(a, elem_count); db.push_ch(a, ']');
    db.push_str(a, init_suffix); db.push_ch(a, ';');
    set_rec_code(ctx, idx, db.view());

    set_existing_ptr(a, ctx.existing_ptrs, arr_name, uniform_elem, false, true);
    set_existing_ptr(a, ctx.all_ptrs, arr_name, uniform_elem, false, true);

    AVec<PromotedInfo> arr_map;
    arr_map.push(a, {arr_name, uniform_elem, elem_sz, false, 0, true});

    for (uint32_t bi_i = 0; bi_i < ctx.body_count; ++bi_i) {
      uint32_t b_idx = ctx.body_indices[bi_i];
      if (b_idx == idx || ctx.is_decl_rec[b_idx]) continue;
      Str b_code = ctx.codes[b_idx];
      if (!contains_sub_rw(b_code, arr_name)) continue;
      if (has_u32_rw(arg_off_lines, b_idx)) {
        AVec<TextEdit> arg_edits;
        for (uint32_t p = 0; p < b_code.n; ++p) {
          if (b_code.p[p] != '(' && b_code.p[p] != ',') continue;
          uint32_t arr_at = 0, mend = 0;
          Str off_str;
          if (match_call_arg_arr_at(b_code, p, arr_name, arr_at, off_str, mend) && !off_str.empty()) {
            uint64_t val = 0;
            if (parse_int_literal(off_str, val) && val % elem_sz == 0ULL) {
              uint64_t q = val / elem_sz;
              StrBuf rb;
              rb.push_str(a, b_code.slice(p, arr_at));
              rb.push_str(a, arr_name);
              if (q != 0ULL) { rb.push_c(a, " + "); rb.push_u64(a, q); }
              arg_edits.push(a, {p, mend, rb.view()});
            }
          }
        }
        b_code = apply_edits(a, b_code, arg_edits);
      }
      Str next = rewrite_derefs_and_casts_in_line(a, b_code, arr_map, ctx.var_types);
      if (!next.eq(ctx.codes[b_idx])) set_rec_code(ctx, b_idx, next);
    }
    for (uint32_t k = 0; k < copy_fixups.len; ++k) {
      StrBuf sb;
      sb.push_str(a, copy_fixups[k].lhs); sb.push_c(a, " = (");
      sb.push_str(a, copy_fixups[k].cast_type); sb.push_ch(a, ')');
      sb.push_str(a, arr_name); sb.push_ch(a, ';');
      set_rec_code(ctx, copy_fixups[k].b_idx, sb.view());
    }
  }
}

// ── Line-level helpers for promoted rewrite loop ────────────────────────

static Str rewrite_map_failed_cmps(VolatileArena& a, Str code, Str X) {
  // \b(X)(?:\s*([!=]=)\s*-1ULL\b|\s*\+\s*1\s*([!=]=)\s*0\b) -> `X op (void *)-1`
  AVec<TextEdit> edits;
  for (uint32_t i = 0; i + X.n <= code.n; ++i) {
    if (!(code.p[i] == X.p[0] && bytes_eq(code.p + i, X.p, X.n) &&
          (i == 0 || !is_word(code.p[i - 1])) &&
          (i + X.n == code.n || !is_word(code.p[i + X.n])))) continue;
    uint32_t q = i + X.n;
    while (q < code.n && is_ws(code.p[q])) ++q;
    if (q + 2 < code.n && (code.p[q] == '=' || code.p[q] == '!') && code.p[q + 1] == '=') {
      Str op = code.slice(q, q + 2);
      q += 2;
      while (q < code.n && is_ws(code.p[q])) ++q;
      if (code.slice(q, code.n).starts_with_c("-1ULL") && (q + 5 == code.n || !is_word(code.p[q + 5]))) {
        StrBuf sb; sb.push_str(a, X); sb.push_ch(a, ' '); sb.push_str(a, op); sb.push_c(a, " (void *)-1");
        edits.push(a, {i, q + 5, sb.view()});
        continue;
      }
    } else if (q < code.n && code.p[q] == '+') {
      ++q;
      while (q < code.n && is_ws(code.p[q])) ++q;
      if (q < code.n && code.p[q] == '1') {
        ++q;
        while (q < code.n && is_ws(code.p[q])) ++q;
        if (q + 2 < code.n && (code.p[q] == '=' || code.p[q] == '!') && code.p[q + 1] == '=') {
          Str op = code.slice(q, q + 2);
          q += 2;
          while (q < code.n && is_ws(code.p[q])) ++q;
          if (q < code.n && code.p[q] == '0' && (q + 1 == code.n || !is_word(code.p[q + 1]))) {
            StrBuf sb; sb.push_str(a, X); sb.push_ch(a, ' '); sb.push_str(a, op); sb.push_c(a, " (void *)-1");
            edits.push(a, {i, q + 1, sb.view()});
          }
        }
      }
    }
  }
  return apply_edits(a, code, edits);
}

static Str strip_u64_before_char_call_sub(VolatileArena& a, Str code, Str X) {
  // \(\s*unsigned\s+__int64\s*\)\s*((?:stpcpy|stpncpy|strchr|strrchr|strstr|strpbrk|memchr|memrchr)\s*\([^;]*\))\s*-\s*(X)\b -> `$1 - $2`
  AVec<TextEdit> edits;
  for (uint32_t i = 0; i < code.n; ++i) {
    if (code.p[i] != '(') continue;
    int32_t cl = match_paren(code, i);
    if (cl < 0) continue;
    Str cty = code.slice(i + 1, static_cast<uint32_t>(cl)).trim();
    uint32_t tp = 0;
    if (!(match_kw_ws_rw(cty, tp, "unsigned") && cty.slice(tp, cty.n).eq_c("__int64"))) continue;
    uint32_t q = static_cast<uint32_t>(cl) + 1;
    while (q < code.n && is_ws(code.p[q])) ++q;
    uint32_t call_start = q;
    uint32_t fp = q;
    while (fp < code.n && is_ident_char(code.p[fp])) ++fp;
    Str fn = code.slice(q, fp);
    if (!(fn.eq_c("stpcpy") || fn.eq_c("stpncpy") || fn.eq_c("strchr") || fn.eq_c("strrchr") ||
          fn.eq_c("strstr") || fn.eq_c("strpbrk") || fn.eq_c("memchr") || fn.eq_c("memrchr"))) continue;
    while (fp < code.n && is_ws(code.p[fp])) ++fp;
    if (fp >= code.n || code.p[fp] != '(') continue;
    // Match `([^;]*)` followed by `)\s*-\s*X\b`
    int32_t last_rp = -1;
    for (uint32_t r = fp + 1; r < code.n && code.p[r] != ';'; ++r) {
      if (code.p[r] == ')') {
        uint32_t u = r + 1;
        while (u < code.n && is_ws(code.p[u])) ++u;
        if (u < code.n && code.p[u] == '-') {
          ++u;
          while (u < code.n && is_ws(code.p[u])) ++u;
          if (u + X.n <= code.n && bytes_eq(code.p + u, X.p, X.n) &&
              (u + X.n == code.n || !is_word(code.p[u + X.n]))) {
            last_rp = static_cast<int32_t>(r);
            StrBuf sb;
            sb.push_str(a, code.slice(call_start, r + 1));
            sb.push_c(a, " - ");
            sb.push_str(a, X);
            edits.push(a, {i, u + X.n, sb.view()});
            break;
          }
        }
      }
    }
    (void)last_rp;
  }
  return apply_edits(a, code, edits);
}

static Str replace_sig_ret_to_ptr_rw(VolatileArena& a, Str sig_code, Str new_ret_elem) {
  uint32_t p = 0;
  for (;;) {
    uint32_t save = p;
    if (match_kw_ws_rw(sig_code, p, "static") ||
        match_kw_ws_rw(sig_code, p, "inline") ||
        match_kw_ws_rw(sig_code, p, "extern")) continue;
    p = save;
    break;
  }
  uint32_t prefix_end = p;
  uint32_t q = p;
  if (match_kw_ws_rw(sig_code, q, "unsigned")) {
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

static bool is_empty_cxx_sig_name(Str fn) {
  // ^(?:non-)?virtual\s+thunk\s+to\s+
  uint32_t p = 0;
  if (fn.starts_with_c("non-")) p = 4;
  if (match_kw_ws_rw(fn, p, "virtual") && match_kw_ws_rw(fn, p, "thunk") && match_kw_ws_rw(fn, p, "to")) return true;
  // ^_?Z(?:N(?:K)?(?:\d+|St)|Thn\d+_N|Tv\d+_n\d+_N|Z\d+.*ENK)
  p = 0;
  if (p < fn.n && fn.p[p] == '_') ++p;
  if (p + 1 < fn.n && fn.p[p] == 'Z') {
    ++p;
    if (fn.p[p] == 'N') {
      ++p;
      if (p < fn.n && fn.p[p] == 'K') ++p;
      if (p < fn.n && is_digit(fn.p[p])) return true;
      if (p + 1 < fn.n && fn.p[p] == 'S' && fn.p[p + 1] == 't') return true;
    } else if (fn.slice(p, fn.n).starts_with_c("Thn")) {
      p += 3;
      if (p < fn.n && is_digit(fn.p[p])) {
        while (p < fn.n && is_digit(fn.p[p])) ++p;
        if (fn.slice(p, fn.n).starts_with_c("_N")) return true;
      }
    } else if (fn.slice(p, fn.n).starts_with_c("Tv")) {
      p += 2;
      if (p < fn.n && is_digit(fn.p[p])) {
        while (p < fn.n && is_digit(fn.p[p])) ++p;
        if (fn.slice(p, fn.n).starts_with_c("_n")) {
          p += 2;
          if (p < fn.n && is_digit(fn.p[p])) {
            while (p < fn.n && is_digit(fn.p[p])) ++p;
            if (fn.slice(p, fn.n).starts_with_c("_N")) return true;
          }
        }
      }
    } else if (fn.p[p] == 'Z' && p + 1 < fn.n && is_digit(fn.p[p + 1]) && fn.slice(p + 1, fn.n).find_c("ENK") >= 0) {
      return true;
    }
  }
  return fn.find_c("::") >= 0 && (!fn.starts_with_c("std::") || is_std_member_name(fn));
}

} // namespace hex_pointers

// ── Public WASM entry point ─────────────────────────────────────────────

extern "C" int32_t hex_pointers_rewrite(const struct HexPtrRewriteArgs* args) {
  using namespace hex_pointers;
  if (!args || !args->out_edit_count || !args->out_str_len) return -1;
  *args->out_edit_count = 0u;
  *args->out_str_len = 0u;
  if (args->out_typedef_len) *args->out_typedef_len = 0u;
  if (args->rec_count == 0u) return 0;
  if (!args->recs || (!args->text_buf && args->text_buf_len > 0u)) return -1;
  if ((args->lit_count > 0u && !args->lits) ||
      (args->lit_text_len > 0u && !args->lit_text_buf) ||
      (args->global_str_count > 0u && !args->global_strs)) return -1;
  if (!args->out_edits || args->out_edits_cap == 0u || !args->out_str_buf || args->out_str_cap == 0u) return -1;

  VolatileArena arena;
  uint32_t n = args->rec_count;

  Str* codes = arena.alloc_n<Str>(n);
  uint8_t* changed = arena.alloc_zero<uint8_t>(n);
  uint8_t* is_decl_rec = arena.alloc_zero<uint8_t>(n);
  uint8_t* is_multi_decl_rec = arena.alloc_zero<uint8_t>(n);
  uint32_t* body_indices = arena.alloc_n<uint32_t>(n);
  if (!codes || !changed || !is_decl_rec || !is_multi_decl_rec || !body_indices) return -2;

  for (uint32_t i = 0; i < n; ++i) {
    const HexPtrInRec& r = args->recs[i];
    if (r.code_off > args->text_buf_len || r.code_len > args->text_buf_len - r.code_off) return -1;
    codes[i] = {args->text_buf + r.code_off, r.code_len};
  }

  uint32_t sig_idx = 0, open_idx = 0, close_idx = 0;
  if (!find_function_span(args, codes, sig_idx, open_idx, close_idx)) return 0;

  ParsedSig sig;
  if (!parse_signature(arena, codes[sig_idx], sig)) return arena.oom ? -2 : 0;

  uint32_t body_count = 0;
  for (uint32_t i = open_idx + 1; i < close_idx; ++i) {
    if (args->recs[i].flags & (HEX_PTR_IN_BLANK | HEX_PTR_IN_REMOVED)) continue;
    body_indices[body_count++] = i;
  }
  if (body_count == 0 && !is_empty_cxx_sig_name(sig.name)) return 0;

  GlobalCtx ctx;
  ctx.args = args;
  ctx.a = &arena;
  ctx.codes = codes;
  ctx.changed = changed;
  ctx.any_change = false;
  ctx.sig_idx = sig_idx;
  ctx.open_idx = open_idx;
  ctx.close_idx = close_idx;
  ctx.body_indices = body_indices;
  ctx.body_count = body_count;
  ctx.is_decl_rec = is_decl_rec;
  ctx.sig = sig;
  ctx.disqualified = nullptr;
  ctx.infos = nullptr;
  ctx.rec_spans = nullptr;
  ctx.rec_libc = nullptr;
  ctx.is_multi_decl_rec = is_multi_decl_rec;

  // Collect params
  for (uint32_t idx = 0; idx < sig.param_count; ++idx) {
    const SigParam& p = sig.params[idx];
    set_var_type(arena, ctx.var_types, p.name, p.type);
    if (is_int64_type(p.type)) {
      if (!is_reexecutable(ctx)) {
        ctx.candidates.push(arena, {p.name, true, static_cast<int32_t>(idx), -1, p.type, false, {nullptr, 0}});
      }
    } else if (p.type.n > 0 && p.type.p[p.type.n - 1] == '*') {
      Str base = p.type.slice(0, p.type.n - 1).trim();
      uint32_t cp = 0;
      bool is_c = match_kw_ws_rw(base, cp, "const");
      set_existing_ptr(arena, ctx.existing_ptrs, p.name, elem_type(arena, base), is_c, false);
    }
  }

  // Collect local declarations (including multi-declarator int64 lines)
  for (uint32_t bi = 0; bi < body_count; ++bi) {
    uint32_t idx = body_indices[bi];
    LocalDecl d;
    if (!parse_local_decl(arena, codes[idx], d)) {
      Str mty;
      AVec<MultiDeclItem> mitems;
      if (parse_multi_local_decl(arena, codes[idx], mty, mitems)) {
        is_decl_rec[idx] = 1u;
        is_multi_decl_rec[idx] = 1u;
        // Record declared types for var_types lookups, but keep multi-declarator lines
        // out of promotion candidates so each StyleRec remains strictly a single statement.
        for (uint32_t mi = 0; mi < mitems.len; ++mi) {
          set_var_type(arena, ctx.var_types, mitems[mi].name, mty);
        }
      }
      continue;
    }
    is_decl_rec[idx] = 1u;
    if (d.kind == DECL_ARRAY) {
      StrBuf tb; tb.push_str(arena, d.type); tb.push_c(arena, " *");
      set_var_type(arena, ctx.var_types, d.name, tb.view());
      uint32_t cp = 0;
      bool is_c = match_kw_ws_rw(d.type, cp, "const");
      set_existing_ptr(arena, ctx.existing_ptrs, d.name, elem_type(arena, d.type), is_c, true);
    } else if (d.kind == DECL_PTR) {
      set_var_type(arena, ctx.var_types, d.name, d.type);
      Str base = d.type.slice(0, d.type.n - 1).trim();
      uint32_t cp = 0;
      bool is_c = match_kw_ws_rw(base, cp, "const");
      set_existing_ptr(arena, ctx.existing_ptrs, d.name, elem_type(arena, base), is_c, false);
    } else {
      set_var_type(arena, ctx.var_types, d.name, d.type);
      if (is_int64_type(d.type)) {
        if (d.name.eq_c("sp") || d.name.starts_with_c("__hex_")) continue;
        if (find_candidate(ctx.candidates, d.name) < 0) {
          ctx.candidates.push(arena, {d.name, false, -1, static_cast<int32_t>(idx), d.type, d.has_init, d.init});
        }
      }
    }
  }

  if (arena.oom) return -2;

  uint32_t nc = ctx.candidates.len;
  ctx.disqualified = arena.alloc_zero<uint8_t>(nc ? nc : 1u);
  ctx.infos = arena.alloc_zero<CandInfo>(nc ? nc : 1u);
  ctx.rec_spans = arena.alloc_zero<AVec<DerefCastSpan>>(n);
  ctx.rec_libc = arena.alloc_zero<AVec<LibcCall>>(n);
  if (!ctx.disqualified || !ctx.infos || !ctx.rec_spans || !ctx.rec_libc) return -2;

  // Disqualify candidates with &X
  for (uint32_t ci = 0; ci < nc; ++ci) {
    Str name = ctx.candidates[ci].name;
    for (uint32_t bi = 0; bi < body_count; ++bi) {
      Str c = codes[body_indices[bi]];
      if (c.find_char('&') >= 0 && contains_sub_rw(c, name) && has_addr_of(c, name)) {
        ctx.disqualified[ci] = 1u;
        break;
      }
    }
  }

  // Pre-parse deref/cast spans and libc calls per body record
  for (uint32_t bi = 0; bi < body_count; ++bi) {
    uint32_t idx = body_indices[bi];
    find_deref_and_cast_spans(arena, codes[idx], ctx.rec_spans[idx]);
    find_libc_calls(arena, codes[idx], args, idx, ctx.rec_libc[idx]);
  }
  if (arena.oom) return -2;

  // Candidate analysis, component promotion, base-vs-index resolution
  run_candidate_analysis(ctx);
  run_component_promotion(ctx);
  run_base_index_conflict_resolution(ctx);
  if (arena.oom) return -2;

  // Build allPtrs (existing + promoted) BEFORE pairwise guard (matching JS lines 1931-1933)
  for (uint32_t i = 0; i < ctx.existing_ptrs.len; ++i) {
    set_existing_ptr(arena, ctx.all_ptrs, ctx.existing_ptrs[i].name, ctx.existing_ptrs[i].elem,
                     ctx.existing_ptrs[i].is_const, ctx.existing_ptrs[i].is_array);
  }
  for (uint32_t i = 0; i < ctx.promoted.len; ++i) {
    if (ctx.promoted[i].active) {
      bool is_cchar = ctx.promoted[i].elem.eq_c("const char");
      set_existing_ptr(arena, ctx.all_ptrs, ctx.promoted[i].name,
                       is_cchar ? str_c("char") : ctx.promoted[i].elem, is_cchar, false);
    }
  }

  bool ret_is_int = is_int_ret_type(sig.ret);
  Str promoted_ret_elem = is_reexecutable(ctx) ? Str{nullptr, 0} : compute_promoted_ret_elem(ctx);
  run_pairwise_collision_guard(ctx);
  if (arena.oom) return -2;

  // Count active promoted
  bool any_promoted = false;
  for (uint32_t i = 0; i < ctx.promoted.len; ++i) {
    if (ctx.promoted[i].active) { any_promoted = true; break; }
  }

  // Rewrite body records for all promoted variables
  if (any_promoted) {
    StrBuf rec_call_pat;
    rec_call_pat.push_str(arena, sig.name);
    rec_call_pat.push_ch(arena, '(');
    Str rec_call_str = rec_call_pat.view();

    bool any_param_promoted = false;
    for (uint32_t p = 0; p < sig.param_count; ++p) {
      if (find_promoted(ctx.promoted, sig.params[p].name) >= 0) { any_param_promoted = true; break; }
    }

    for (uint32_t bi = 0; bi < body_count; ++bi) {
      uint32_t idx = body_indices[bi];
      Str code = codes[idx];

      // 1. Local declaration
      if (is_decl_rec[idx]) {
        if (is_multi_decl_rec[idx]) continue;
        LocalDecl d;
        if (parse_local_decl(arena, code, d)) {
          int32_t pi = find_promoted(ctx.promoted, d.name);
          if (pi >= 0) {
            const PromotedInfo& P = ctx.promoted[pi];
            StrBuf sb;
            sb.push_str(arena, P.elem); sb.push_c(arena, " *"); sb.push_str(arena, d.name);
            if (d.has_init) {
              Str new_init = rewrite_assigned_rhs(arena, d.init, P, ctx.promoted, ctx.existing_ptrs, ctx.var_types);
              sb.push_c(arena, " = "); sb.push_str(arena, new_init);
            }
            sb.push_ch(arena, ';');
            set_rec_code(ctx, idx, sb.view());
          } else if (d.kind == DECL_PTR && d.has_init) {
            Str new_init = rewrite_derefs_and_casts_in_line(arena, d.init, ctx.promoted, ctx.var_types);
            if (!new_init.eq(d.init)) {
              int32_t eq_idx = code.find_char('=');
              if (eq_idx >= 0) {
                StrBuf sb;
                sb.push_str(arena, code.slice(0, static_cast<uint32_t>(eq_idx) + 1));
                sb.push_ch(arena, ' '); sb.push_str(arena, new_init); sb.push_ch(arena, ';');
                set_rec_code(ctx, idx, sb.view());
              }
            }
          } else if (is_reexecutable(ctx) && d.kind == DECL_SCALAR && d.has_init &&
                     find_existing_ptr(ctx.existing_ptrs, d.name) < 0 &&
                     is_int_scalar_type_rw(d.type)) {
            Str rhs_id = strip_outer_parens(d.init.trim());
            if (find_promoted(ctx.promoted, rhs_id) >= 0) {
              int32_t eq_idx = code.find_char('=');
              if (eq_idx >= 0) {
                StrBuf sb;
                sb.push_str(arena, code.slice(0, static_cast<uint32_t>(eq_idx) + 1));
                sb.push_c(arena, " (uintptr_t)"); sb.push_str(arena, rhs_id); sb.push_ch(arena, ';');
                set_rec_code(ctx, idx, sb.view());
              }
            }
          }
        }
        continue;
      }

      AVec<uint32_t> present_pi;
      for (uint32_t pi = 0; pi < ctx.promoted.len; ++pi) {
        if (!ctx.promoted[pi].active) continue;
        if (contains_sub_rw(code, ctx.promoted[pi].name) && contains_ident(code, ctx.promoted[pi].name)) {
          present_pi.push(arena, pi);
        }
      }
      bool has_rec_call = any_param_promoted && contains_sub_rw(code, rec_call_str);
      if (present_pi.len == 0 && !has_rec_call) continue;

      // 2. Step statement
      bool handled_whole = false;
      for (uint32_t k = 0; k < present_pi.len; ++k) {
        const PromotedInfo& P = ctx.promoted[present_pi[k]];
        if (!P.is_void && P.size == 1ULL && match_inc_dec_stmt(code, P.name)) {
          handled_whole = true;
          break;
        }
        char sop = 0;
        Str srhs;
        if (!P.is_void && match_step_stmt(code, P.name, sop, srhs)) {
          AVec<Term> rhs_terms;
          DividedOffsets div;
          if (split_additive_terms(arena, srhs, rhs_terms) &&
              divide_scaled_offsets_rw(arena, rhs_terms.data, rhs_terms.len, P.size, ctx.var_types, div)) {
            if (div.is_zero) {
              // no-op
            } else if (div.text.eq_c("1")) {
              StrBuf sb; sb.push_ch(arena, sop); sb.push_ch(arena, sop); sb.push_str(arena, P.name); sb.push_ch(arena, ';');
              code = sb.view();
            } else {
              StrBuf sb; sb.push_str(arena, P.name); sb.push_ch(arena, ' '); sb.push_ch(arena, sop);
              sb.push_c(arena, "= "); sb.push_str(arena, div.text); sb.push_ch(arena, ';');
              code = sb.view();
            }
            handled_whole = true;
            break;
          }
        }
      }

      // 3. Direct pointer assignment
      if (!handled_whole) {
        Str alhs, arhs;
        if (match_any_assign_stmt(code, alhs, arhs)) {
          int32_t ypi = find_promoted(ctx.promoted, alhs);
          if (ypi >= 0) {
            const PromotedInfo& P = ctx.promoted[ypi];
            Str orig_rhs = arhs.trim();
            Str direct;
            if (try_rewrite_direct_copy_rhs(arena, orig_rhs, P, ctx.promoted, ctx.existing_ptrs, ctx.var_types, direct)) {
              StrBuf sb; sb.push_str(arena, alhs); sb.push_c(arena, " = "); sb.push_str(arena, direct); sb.push_ch(arena, ';');
              code = sb.view();
            } else {
              Str rw_rhs = rewrite_derefs_and_casts_in_line(
                arena, rewrite_libc_args_in_line(arena, orig_rhs, ctx.promoted, ctx.var_types),
                ctx.promoted, ctx.var_types);
              Str wrapped = wrap_assigned_rhs(arena, rw_rhs, P, ctx.promoted, ctx.existing_ptrs);
              StrBuf sb; sb.push_str(arena, alhs); sb.push_c(arena, " = "); sb.push_str(arena, wrapped); sb.push_ch(arena, ';');
              code = sb.view();
            }
            handled_whole = true;
          } else if (is_reexecutable(ctx) && find_existing_ptr(ctx.existing_ptrs, alhs) < 0) {
            Str lty = lookup_var_type(ctx.var_types, alhs);
            if (!lty.empty() && is_int_scalar_type_rw(lty)) {
              Str rhs_id = strip_outer_parens(arhs.trim());
              if (find_promoted(ctx.promoted, rhs_id) >= 0) {
                StrBuf sb;
                sb.push_str(arena, alhs);
                sb.push_c(arena, " = (uintptr_t)");
                sb.push_str(arena, rhs_id);
                sb.push_ch(arena, ';');
                code = sb.view();
                handled_whole = true;
              }
            }
          }
        }
      }

      if (!handled_whole) {
        // 4. Libc args
        code = rewrite_libc_args_in_line(arena, code, ctx.promoted, ctx.var_types);
        // 5. Derefs and casts
        code = rewrite_derefs_and_casts_in_line(arena, code, ctx.promoted, ctx.var_types);
        // 5b. MAP_FAILED comparison
        for (uint32_t k = 0; k < present_pi.len; ++k) {
          code = rewrite_map_failed_cmps(arena, code, ctx.promoted[present_pi[k]].name);
        }
        // 5c. Strip (unsigned __int64) before char*-returning call in `call(...) - X`
        for (uint32_t k = 0; k < present_pi.len; ++k) {
          const PromotedInfo& P = ctx.promoted[present_pi[k]];
          if (!P.is_void && P.size == 1ULL) {
            code = strip_u64_before_char_call_sub(arena, code, P.name);
          }
        }
        // 6. Return statement
        Str rid;
        if (match_return_ident(code, rid) && find_promoted(ctx.promoted, rid) >= 0 && ret_is_int && promoted_ret_elem.empty()) {
          StrBuf sb;
          sb.push_c(arena, is_reexecutable(ctx) ? "return (uintptr_t)" : "return (unsigned __int64)");
          sb.push_str(arena, rid); sb.push_ch(arena, ';');
          code = sb.view();
        }
        // 6b. Store into 64-bit slot
        Str msl, msr;
        if (match_mem_store_stmt(code, msl, msr) && find_promoted(ctx.promoted, msr) >= 0) {
          StrBuf sb;
          sb.push_str(arena, msl.trim());
          sb.push_c(arena, is_reexecutable(ctx) ? " = (uintptr_t)" : " = (unsigned __int64)");
          sb.push_str(arena, msr); sb.push_ch(arena, ';');
          code = sb.view();
        }
        // 7. Recursive calls
        if (contains_sub_rw(code, rec_call_str)) {
          code = rewrite_recursive_calls(arena, code, sig, ctx.promoted, ctx.var_types);
        }
      }

      set_rec_code(ctx, idx, code);
    }

    // Rewrite signature record
    Str new_sig = codes[sig_idx];
    if (!promoted_ret_elem.empty()) {
      new_sig = replace_sig_ret_to_ptr_rw(arena, new_sig, promoted_ret_elem);
    }
    uint32_t so = 0, sc = 0;
    if (find_sig_param_parens(new_sig, so, sc) && sc > so) {
      Str inner = new_sig.slice(so + 1, sc);
      AVec<Str> parts;
      split_top(arena, inner, ',', parts);
      StrBuf sb;
      sb.push_str(arena, new_sig.slice(0, so + 1));
      for (uint32_t i = 0; i < parts.len; ++i) {
        if (i > 0) sb.push_ch(arena, ',');
        if (i < sig.param_count) {
          int32_t pi = find_promoted(ctx.promoted, sig.params[i].name);
          if (pi >= 0) {
            uint32_t lead = 0;
            while (lead < parts[i].n && is_ws(parts[i].p[lead])) ++lead;
            sb.push_str(arena, parts[i].slice(0, lead));
            sb.push_str(arena, ctx.promoted[pi].elem);
            sb.push_c(arena, " *");
            sb.push_str(arena, sig.params[i].name);
            continue;
          }
        }
        sb.push_str(arena, parts[i]);
      }
      sb.push_str(arena, new_sig.slice(sc, new_sig.n));
      new_sig = sb.view();
    }
    set_rec_code(ctx, sig_idx, new_sig);
  }

  if (arena.oom) return -2;

  // Uniform-width byte-array promotion
  run_uniform_byte_array_promotion(ctx);
  if (arena.oom) return -2;

  // Final cleanup: simplify redundant derefs/casts on existingPtrs and drop redundant libc casts
  for (uint32_t bi = 0; bi < body_count; ++bi) {
    uint32_t idx = body_indices[bi];
    Str cur_code = codes[idx];
    if (is_decl_rec[idx]) {
      if (ctx.existing_ptrs.len > 0 && !ctx.is_multi_decl_rec[idx] && cur_code.find_char('*') >= 0) {
        int32_t eq = cur_code.find_char('=');
        if (eq > 0 && static_cast<uint32_t>(eq) + 1u < cur_code.n && cur_code.p[eq + 1] != '=') {
          Str rhs = cur_code.slice(static_cast<uint32_t>(eq) + 1u, cur_code.n);
          if (rhs.find_char('*') >= 0) {
            Str next_rhs = rewrite_existing_ptr_derefs_in_line_impl(arena, rhs, ctx.existing_ptrs, ctx.var_types, is_reexecutable(ctx));
            if (!next_rhs.eq(rhs)) {
              StrBuf sb;
              sb.push_str(arena, cur_code.slice(0u, static_cast<uint32_t>(eq) + 1u));
              sb.push_str(arena, next_rhs);
              set_rec_code(ctx, idx, sb.view());
            }
          }
        }
      }
      continue;
    }
    if (ctx.existing_ptrs.len > 0 && cur_code.find_char('*') >= 0) {
      cur_code = rewrite_existing_ptr_derefs_in_line_impl(arena, cur_code, ctx.existing_ptrs, ctx.var_types, is_reexecutable(ctx));
    }
    cur_code = rewrite_u128_copy_in_line(arena, cur_code, ctx.all_ptrs, is_reexecutable(ctx));
    cur_code = drop_redundant_libc_casts(arena, cur_code, ctx.all_ptrs, is_reexecutable(ctx));
    if (!cur_code.eq(codes[idx])) set_rec_code(ctx, idx, cur_code);
  }
  if (arena.oom) return -2;

  // Fallback struct/void* parameter promotion (disabled in reexecutable mode to preserve C ABI)
  if (!is_reexecutable(ctx) && (args->flags & HEX_PTR_OPT_FALLBACK_STRUCT) != 0u) {
    run_fallback_struct_ptrs(ctx);
    if (arena.oom) return -2;
  }

  // Safe retyping of non-const `void *p` parameters (disabled in reexecutable mode to preserve C ABI)
  if (!is_reexecutable(ctx)) {
    run_void_ptr_retyping(ctx);
    if (arena.oom) return -2;
  }

  // Round 10: Local shadow pointer (`T *s_<p> = (T *)<p>;`) for uint64 params in reexecutable mode
  if (is_reexecutable(ctx) && body_count >= 2u) {
    ParsedSig cur_sig_sh;
    if (parse_signature(arena, codes[sig_idx], cur_sig_sh)) {
      AVec<Str> shadow_decls;
      for (uint32_t pi = 0u; pi < cur_sig_sh.param_count; ++pi) {
        Str pname = cur_sig_sh.params[pi].name;
        Str ptype = cur_sig_sh.params[pi].type;
        if (!is_int64_type(ptype)) continue;
        if (find_existing_ptr(ctx.all_ptrs, pname) >= 0) continue;

        StrBuf snb;
        snb.push_c(arena, "s_");
        snb.push_str(arena, pname);
        Str sname = snb.view();
        bool name_taken = (find_existing_ptr(ctx.all_ptrs, sname) >= 0) ||
                          !lookup_var_type(ctx.var_types, sname).empty();
        if (!name_taken) {
          for (uint32_t ri2 = 0u; ri2 < n; ++ri2) {
            if (contains_ident(codes[ri2], sname)) { name_taken = true; break; }
          }
        }
        if (name_taken) continue;

        Str chosen_elem{nullptr, 0u};
        uint64_t chosen_sz = 0ULL;
        uint32_t deref_count = 0u;
        bool has_step = false;
        bool has_conflict = false;
        bool all_covered = true;

        for (uint32_t bi = 0u; bi < body_count && !has_conflict; ++bi) {
          uint32_t idx = body_indices[bi];
          Str code = codes[idx];
          if (!contains_ident(code, pname)) continue;
          if (has_addr_of(code, pname)) { has_conflict = true; break; }

          AVec<uint32_t> pos;
          find_ident_positions(arena, code, pname, pos);
          if (pos.len == 0u) continue;
          AVec<uint32_t> cov;

          char step_op = 0;
          Str step_rhs;
          if (match_step_stmt(code, pname, step_op, step_rhs) && !contains_ident(step_rhs, pname)) {
            has_step = true;
            cov.push(arena, 0u);
          } else {
            Str rhs;
            if (match_assign_stmt(code, pname, rhs) || match_inc_dec_stmt(code, pname)) {
              has_conflict = true;
              break;
            }
          }

          if (code.find_c("((") >= 0 && code.find_char('[') >= 0) {
            for (uint32_t k = 0u; k + 8u < code.n; ++k) {
              if (code.p[k] != '(' || code.p[k + 1u] != '(') continue;
              int32_t ocl = match_paren(code, k);
              if (ocl < 6) continue;
              uint32_t u_ocl = static_cast<uint32_t>(ocl);
              uint32_t q = u_ocl + 1u;
              while (q < code.n && is_ws(code.p[q])) ++q;
              if (q >= code.n || code.p[q] != '[') continue;
              int32_t tcl = match_paren(code, k + 1u);
              if (tcl <= static_cast<int32_t>(k) + 2 || static_cast<uint32_t>(tcl) >= u_ocl) continue;
              Str cty = code.slice(k + 2u, static_cast<uint32_t>(tcl)).trim();
              if (cty.n < 2u || cty.p[cty.n - 1u] != '*') continue;
              Str cbase = cty.slice(0u, cty.n - 1u).trim();
              uint32_t cp2 = 0u;
              match_kw_ws_rw(cbase, cp2, "const");
              Str celem = elem_type(arena, cbase.slice(cp2, cbase.n));
              uint32_t csz = elem_size_of(celem);
              if (csz == 0u) continue;
              Str op_raw = code.slice(static_cast<uint32_t>(tcl) + 1u, u_ocl).trim();
              if (!unwrap_intptr_cast_rw(strip_outer_parens(op_raw)).eq(pname)) continue;
              if (chosen_elem.empty()) { chosen_elem = celem; chosen_sz = csz; }
              else if (!same_elem_type(arena, chosen_elem, celem)) { has_conflict = true; break; }
              ++deref_count;
              for (uint32_t q2 = 0u; q2 < pos.len; ++q2) {
                if (pos[q2] > static_cast<uint32_t>(tcl) && pos[q2] < u_ocl) {
                  cov.push(arena, pos[q2]);
                }
              }
            }
            if (has_conflict) break;
          }

          AVec<DerefCastSpan> spans;
          find_deref_and_cast_spans(arena, code, spans);
          for (uint32_t si = 0u; si < spans.len; ++si) {
            const DerefCastSpan& sp = spans[si];
            if (!contains_ident(sp.operand, pname)) continue;
            AVec<uint32_t> ipos;
            for (uint32_t q2 = 0u; q2 < pos.len; ++q2) {
              if (pos[q2] >= sp.op_start && pos[q2] < sp.op_end && !has_u32_rw(cov, pos[q2])) {
                ipos.push(arena, pos[q2]);
              }
            }
            if (ipos.len != 1u) continue;
            AVec<Term> off;
            if (!decompose_addr_expr(arena, sp.operand, pname, off)) {
              if (sp.is_deref) { has_conflict = true; break; }
              continue;
            }
            if (sp.is_deref) {
              uint32_t sz = elem_size_of(sp.elem);
              if (sz == 0u) { has_conflict = true; break; }
              if (chosen_elem.empty()) { chosen_elem = sp.elem; chosen_sz = sz; }
              else if (!same_elem_type(arena, chosen_elem, sp.elem)) { has_conflict = true; break; }
              ++deref_count;
              cov.push(arena, ipos[0]);
            } else if (!sp.elem.eq_c("void")) {
              uint32_t sz = elem_size_of(sp.elem);
              if (sz > 0u) {
                if (chosen_elem.empty()) { chosen_elem = sp.elem; chosen_sz = sz; }
                else if (!same_elem_type(arena, chosen_elem, sp.elem)) { has_conflict = true; break; }
                cov.push(arena, ipos[0]);
              }
            } else {
              cov.push(arena, ipos[0]);
            }
          }
          if (has_conflict) break;

          AVec<uint32_t> nc_pos;
          collect_null_and_cond_matches(arena, code, pname, nc_pos, true);
          for (uint32_t q2 = 0u; q2 < nc_pos.len; ++q2) {
            if (!has_u32_rw(cov, nc_pos[q2])) cov.push(arena, nc_pos[q2]);
          }
          if (cov.len < pos.len) all_covered = false;
        }

        if (has_conflict || chosen_elem.empty() || chosen_sz == 0ULL || deref_count < 2u) continue;
        if (has_step && !all_covered) continue;

        bool div_ok = true;
        for (uint32_t bi = 0u; bi < body_count && div_ok; ++bi) {
          uint32_t idx = body_indices[bi];
          Str code = codes[idx];
          if (!contains_ident(code, pname)) continue;
          char step_op = 0;
          Str step_rhs;
          if (match_step_stmt(code, pname, step_op, step_rhs)) {
            AVec<Term> rhs_terms;
            DividedOffsets dummy;
            if (!split_additive_terms(arena, step_rhs, rhs_terms) ||
                !divide_scaled_offsets_rw(arena, rhs_terms.data, rhs_terms.len, chosen_sz, ctx.var_types, dummy)) {
              div_ok = false; break;
            }
            continue;
          }
          AVec<DerefCastSpan> spans;
          find_deref_and_cast_spans(arena, code, spans);
          for (uint32_t si = 0u; si < spans.len; ++si) {
            const DerefCastSpan& sp = spans[si];
            if (!contains_ident(sp.operand, pname)) continue;
            AVec<Term> off;
            if (!decompose_addr_expr(arena, sp.operand, pname, off)) { div_ok = false; break; }
            if (off.len > 0u) {
              DividedOffsets dummy;
              if (!divide_scaled_offsets_rw(arena, off.data, off.len, chosen_sz, ctx.var_types, dummy)) {
                div_ok = false; break;
              }
            }
          }
        }
        if (!div_ok) continue;

        Str c11_elem = c11_elem_type(chosen_elem);
        StrBuf decl_b;
        decl_b.push_str(arena, c11_elem);
        decl_b.push_c(arena, " *");
        decl_b.push_str(arena, sname);
        decl_b.push_c(arena, " = (");
        decl_b.push_str(arena, c11_elem);
        decl_b.push_c(arena, " *)");
        decl_b.push_str(arena, pname);
        decl_b.push_ch(arena, ';');
        shadow_decls.push(arena, decl_b.view());

        for (uint32_t bi = 0u; bi < body_count; ++bi) {
          uint32_t idx = body_indices[bi];
          if (is_decl_rec[idx]) continue;
          Str code = codes[idx];
          if (!contains_ident(code, pname)) continue;

          char step_op = 0;
          Str step_rhs;
          if (has_step && match_step_stmt(code, pname, step_op, step_rhs)) {
            AVec<Term> rhs_terms;
            DividedOffsets div;
            if (split_additive_terms(arena, step_rhs, rhs_terms) &&
                divide_scaled_offsets_rw(arena, rhs_terms.data, rhs_terms.len, chosen_sz, ctx.var_types, div)) {
              StrBuf sb;
              if (div.text.eq_c("1")) {
                sb.push_c(arena, step_op == '+' ? "++" : "--");
                sb.push_str(arena, sname);
                sb.push_ch(arena, ';');
              } else {
                sb.push_str(arena, sname);
                sb.push_ch(arena, ' ');
                sb.push_ch(arena, step_op);
                sb.push_c(arena, "= ");
                sb.push_str(arena, div.text);
                sb.push_ch(arena, ';');
              }
              set_rec_code(ctx, idx, sb.view());
            }
            continue;
          }

          Str next = code;
          if (next.find_c("((") >= 0 && next.find_char('[') >= 0) {
            AVec<TextEdit> sedits;
            for (uint32_t k = 0u; k + 8u < next.n; ++k) {
              if (next.p[k] != '(' || next.p[k + 1u] != '(') continue;
              int32_t ocl = match_paren(next, k);
              if (ocl < 6) continue;
              uint32_t u_ocl = static_cast<uint32_t>(ocl);
              uint32_t q = u_ocl + 1u;
              while (q < next.n && is_ws(next.p[q])) ++q;
              if (q >= next.n || next.p[q] != '[') continue;
              int32_t tcl = match_paren(next, k + 1u);
              if (tcl <= static_cast<int32_t>(k) + 2 || static_cast<uint32_t>(tcl) >= u_ocl) continue;
              Str cty = next.slice(k + 2u, static_cast<uint32_t>(tcl)).trim();
              if (cty.n < 2u || cty.p[cty.n - 1u] != '*') continue;
              Str cbase = cty.slice(0u, cty.n - 1u).trim();
              uint32_t cp2 = 0u;
              match_kw_ws_rw(cbase, cp2, "const");
              Str celem = elem_type(arena, cbase.slice(cp2, cbase.n));
              if (!same_elem_type(arena, celem, chosen_elem)) continue;
              Str op_raw = next.slice(static_cast<uint32_t>(tcl) + 1u, u_ocl).trim();
              if (unwrap_intptr_cast_rw(strip_outer_parens(op_raw)).eq(pname)) {
                sedits.push(arena, {k, u_ocl + 1u, sname});
              }
            }
            if (sedits.len > 0u) next = apply_edits(arena, next, sedits);
          }

          AVec<DerefCastSpan> spans;
          find_deref_and_cast_spans(arena, next, spans);
          if (spans.len > 0u) {
            AVec<TextEdit> dedits;
            for (uint32_t si = 0u; si < spans.len; ++si) {
              const DerefCastSpan& sp = spans[si];
              if (!contains_ident(sp.operand, pname)) continue;
              AVec<Term> off;
              if (!decompose_addr_expr(arena, sp.operand, pname, off)) continue;
              if (sp.is_deref) {
                if (off.len == 0u) {
                  StrBuf sb; sb.push_ch(arena, '*'); sb.push_str(arena, sname);
                  dedits.push(arena, {sp.start, sp.end, sb.view()});
                } else {
                  DividedOffsets div;
                  if (divide_scaled_offsets_rw(arena, off.data, off.len, chosen_sz, ctx.var_types, div)) {
                    StrBuf sb;
                    if (div.is_zero) { sb.push_ch(arena, '*'); sb.push_str(arena, sname); }
                    else { sb.push_str(arena, sname); sb.push_ch(arena, '['); sb.push_str(arena, div.text); sb.push_ch(arena, ']'); }
                    dedits.push(arena, {sp.start, sp.end, sb.view()});
                  }
                }
              } else if (off.len == 0u && !sp.is_const &&
                         (same_elem_type(arena, sp.elem, chosen_elem) || sp.elem.eq_c("void"))) {
                dedits.push(arena, {sp.start, sp.end, sname});
              } else if (off.len > 0u && !sp.is_const && same_elem_type(arena, sp.elem, chosen_elem)) {
                DividedOffsets div;
                if (divide_scaled_offsets_rw(arena, off.data, off.len, chosen_sz, ctx.var_types, div)) {
                  Str addr_text = format_ptr_add(arena, sname, div);
                  StrBuf sb; sb.push_ch(arena, '('); sb.push_str(arena, addr_text); sb.push_ch(arena, ')');
                  dedits.push(arena, {sp.start, sp.end, sb.view()});
                }
              }
            }
            if (dedits.len > 0u) next = apply_edits(arena, next, dedits);
          }

          if (has_step) {
            AVec<uint32_t> nc_pos;
            collect_null_and_cond_matches(arena, next, pname, nc_pos, false);
            if (nc_pos.len > 0u) {
              AVec<TextEdit> nedits;
              for (uint32_t q2 = 0u; q2 < nc_pos.len; ++q2) {
                nedits.push(arena, {nc_pos[q2], nc_pos[q2] + pname.n, sname});
              }
              next = apply_edits(arena, next, nedits);
            }
          }
          if (!next.eq(code)) set_rec_code(ctx, idx, next);
        }
        set_existing_ptr(arena, ctx.all_ptrs, sname, c11_elem, false, false);
      }
      if (shadow_decls.len > 0u) {
        StrBuf fb;
        for (uint32_t di = 0u; di < shadow_decls.len; ++di) {
          fb.push_str(arena, shadow_decls[di]);
          fb.push_c(arena, "\n    ");
        }
        fb.push_str(arena, codes[body_indices[0]]);
        set_rec_code(ctx, body_indices[0], fb.view());
      }
    }
    if (arena.oom) return -2;
  }

  // Deterministic inferred struct recovery (`hex_s_<hash8>`, Prompt 4B)
  StrBuf out_typedefs;
  if ((args->flags & HEX_PTR_OPT_INFER_STRUCTS) != 0u) {
    uint32_t prev_all_ptrs = ctx.all_ptrs.len;
    run_inferred_struct_recovery(ctx, out_typedefs);
    if (arena.oom) return -2;
    if (ctx.all_ptrs.len > prev_all_ptrs) {
      for (uint32_t bi = 0; bi < body_count; ++bi) {
        uint32_t idx = body_indices[bi];
        if (is_decl_rec[idx]) continue;
        Str cur_code = drop_redundant_libc_casts(arena, codes[idx], ctx.all_ptrs, is_reexecutable(ctx));
        if (!cur_code.eq(codes[idx])) set_rec_code(ctx, idx, cur_code);
      }
      if (arena.oom) return -2;
    }
    if (out_typedefs.len > 0 && args->out_typedef_buf && args->out_typedef_len &&
        out_typedefs.len <= args->out_typedef_cap) {
      bytes_copy(args->out_typedef_buf, out_typedefs.data, out_typedefs.len);
      *args->out_typedef_len = out_typedefs.len;
    }
  }

  if (!ctx.any_change) return 0;

  // Serialize changed records into out_edits / out_str_buf
  uint32_t edit_cnt = 0;
  uint32_t str_pos = 0;
  for (uint32_t i = 0; i < n; ++i) {
    if (!changed[i]) continue;
    if (edit_cnt >= args->out_edits_cap) return -2;
    Str s = codes[i];
    if (s.n > args->out_str_cap - str_pos) return -2;
    if (s.n > 0) bytes_copy(args->out_str_buf + str_pos, s.p, s.n);
    args->out_edits[edit_cnt].rec_idx = i;
    args->out_edits[edit_cnt].str_off = str_pos;
    args->out_edits[edit_cnt].str_len = s.n;
    edit_cnt++;
    str_pos += s.n;
  }

  *args->out_edit_count = edit_cnt;
  *args->out_str_len = str_pos;
  return edit_cnt > 0 ? 1 : 0;
}
