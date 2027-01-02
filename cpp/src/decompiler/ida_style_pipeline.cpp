#include "decompiler/ida_style_common.hpp"
#include "hex_ida_structure.hpp"
#include "hex_ida_frame.hpp"
#include "hex_ida_webs.hpp"
#include "hex_ida_expr.hpp"
#include "hex_ida_pointers.hpp"
#include "hex_ida_layout.hpp"

namespace hex_style {

// ============================================================================
// Internal Helpers (freestanding, zero libc, zero __builtin_memcmp)
// ============================================================================

static constexpr bool span_ok(uint32_t off, uint32_t len, uint32_t total) {
  return off <= total && len <= total - off;
}

// #10197 C5-CAND-001: a text length of 0x80000000 must fail, not
// wrap to a 32 KiB allocation. Use the structure adapter's arena limits.
static bool stage_text_capacity(uint32_t len, uint32_t& cap) {
  uint32_t twice = 0u;
  return style_safe_mul(len, 2u, twice) && style_safe_add(twice, 32768u, cap);
}

// #10197 C5-CAND-001: hex_expr_tidy_function serializes CODE edits
// contiguously but returns no byte count. Check the entire packed prefix
// before applying edits, so e.g. a first offset of 1 cannot expose a gap.
static constexpr bool packed_expr_edits(const HexExprTidyEdit* edits, uint32_t count, uint32_t cap) {
  uint32_t written = 0u;
  for (uint32_t i = 0u; i < count; ++i) {
    const HexExprTidyEdit& e = edits[i];
    if ((e.edit_flags & HEX_EXPR_EF_CODE) == 0u) continue;
    if (e.new_code_off != written || !span_ok(written, e.new_code_len, cap)) return false;
    written += e.new_code_len;
  }
  return true;
}

static_assert([] {
  HexExprTidyEdit edits[2]{};
  edits[0].edit_flags = edits[1].edit_flags = HEX_EXPR_EF_CODE;
  edits[0].new_code_len = edits[1].new_code_len = 2u;
  edits[1].new_code_off = 2u;
  if (!packed_expr_edits(edits, 2u, 4u) || packed_expr_edits(edits, 2u, 3u)) return false;
  edits[1].new_code_off = 3u;
  return !packed_expr_edits(edits, 2u, 8u);
}());

static inline bool indent_ok(int32_t ind) {
  return ind >= -1000000 && ind <= 1000000;
}

static inline uint8_t clamp_u8_indent(int32_t ind) {
  if (ind < 0) return 0u;
  if (ind > 255) return 255u;
  return static_cast<uint8_t>(ind);
}

static inline uint16_t clamp_u16_indent(int32_t ind) {
  if (ind < 0) return 0u;
  if (ind > 65535) return 65535u;
  return static_cast<uint16_t>(ind);
}

static uint32_t utf8_to_utf16_len(Str s) {
  uint32_t u16 = 0u;
  uint32_t i = 0u;
  while (i < s.n) {
    uint8_t b = static_cast<uint8_t>(s.p[i]);
    if (b < 0x80u) {
      u16 += 1u;
      i += 1u;
    } else if ((b & 0xE0u) == 0xC0u && i + 1u < s.n) {
      u16 += 1u;
      i += 2u;
    } else if ((b & 0xF0u) == 0xE0u && i + 2u < s.n) {
      u16 += 1u;
      i += 3u;
    } else if ((b & 0xF8u) == 0xF0u && i + 3u < s.n) {
      u16 += 2u;
      i += 4u;
    } else {
      u16 += 1u;
      i += 1u;
    }
  }
  return u16;
}

static void collect_body_float_names(VolatileArena& a, const AVec<StyleRec>& body,
                                     const SigInfo* sig, StrSet& out) {
  if (sig && sig->valid) {
    for (uint32_t i = 0u; i < sig->params.items.len; ++i) {
      if (is_fp_operand_type(sig->params.items[i].val)) {
        out.add(a, sig->params.items[i].key);
      }
    }
  }
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (body[i].removed() || body[i].blank()) continue;
    if (!visit_fp_declarators(body[i].code, [&](Str name) { return out.add(a, name); })) return;
  }
}

static Str rewrite_cmt_x2w(VolatileArena& a, Str cmt) {
  // Only rewrite `// x<digit>` register comments (e.g. `// x0`), never `// xref` or `// xor`.
  uint32_t off = 0u;
  while (off + 4u < cmt.n) {
    int32_t rel = cmt.slice(off, cmt.n).find_c("// x");
    if (rel < 0) return cmt;
    uint32_t p = off + static_cast<uint32_t>(rel);
    if (p + 4u < cmt.n && is_digit(cmt.p[p + 4u])) {
      char* buf = a.alloc_n<char>(cmt.n + 1u);
      if (!buf) return cmt;
      bytes_copy(buf, cmt.p, cmt.n);
      buf[p + 3u] = 'w';
      buf[cmt.n] = '\0';
      return {buf, cmt.n};
    }
    off = p + 4u;
  }
  return cmt;
}

static bool is_uint64_param_type(Str t) {
  Str s = t.trim();
  return s.eq_c("uint64") || s.eq_c("uint64_t") || s.eq_c("unsigned __int64");
}

// Strip `((uint64|uint64_t|unsigned __int64)(uintptr_t)IDENT)` -> `IDENT`
// If filter_ident is non-empty, only strip when IDENT == filter_ident.
static Str strip_uintptr_wrap(VolatileArena& a, Str code, Str filter_ident) {
  if (code.n < 16u || code.find_c("(uintptr_t)") < 0) return code;
  StrBuf out{};
  bool changed = false;
  uint32_t i = 0u;
  while (i < code.n) {
    if (code.p[i] == '(' && i + 1u < code.n && code.p[i + 1u] == '(') {
      uint32_t p = i + 2u;
      while (p < code.n && is_ws(code.p[p])) ++p;
      uint32_t ty_s = p;
      while (p < code.n && code.p[p] != ')') ++p;
      if (p < code.n && code.p[p] == ')') {
        Str ty = code.slice(ty_s, p).trim();
        if (is_uint64_param_type(ty)) {
          ++p;
          while (p < code.n && is_ws(code.p[p])) ++p;
          if (p < code.n && code.p[p] == '(') {
            ++p;
            while (p < code.n && is_ws(code.p[p])) ++p;
            uint32_t u_s = p;
            while (p < code.n && code.p[p] != ')') ++p;
            if (p < code.n && code.p[p] == ')' && code.slice(u_s, p).trim().eq_c("uintptr_t")) {
              ++p;
              while (p < code.n && is_ws(code.p[p])) ++p;
              if (p < code.n && is_ident_start(code.p[p])) {
                uint32_t id_s = p;
                ++p;
                while (p < code.n && is_word(code.p[p])) ++p;
                Str id = code.slice(id_s, p);
                while (p < code.n && is_ws(code.p[p])) ++p;
                if (p < code.n && code.p[p] == ')' &&
                    (filter_ident.n == 0u || id.eq(filter_ident))) {
                  if (!out.push_str(a, id)) return code;
                  i = p + 1u;
                  changed = true;
                  continue;
                }
              }
            }
          }
        }
      }
    }
    if (!out.push_ch(a, code.p[i])) return code;
    ++i;
  }
  return changed ? out.view() : code;
}

static void compact_live_body(StyleCtx& ctx, AVec<StyleRec>& body) {
  uint32_t w = 0u;
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (!body[i].removed()) {
      if (w != i) body[w] = body[i];
      ++w;
    }
  }
  body.len = w;
  (void)ctx;
}

static void compact_live_nonblank_body(StyleCtx& ctx, AVec<StyleRec>& body) {
  uint32_t w = 0u;
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (!body[i].removed() && !body[i].blank()) {
      if (w != i) body[w] = body[i];
      ++w;
    }
  }
  body.len = w;
  (void)ctx;
}

static bool is_decl_rec_at_body(const StyleRec& r, int32_t body_indent) {
  if (r.blank() || r.removed() || r.indent != body_indent) return false;
  if (r.code.starts_with_c("return") && (r.code.n == 6u || !is_word(r.code.p[6]))) return false;
  return r.kind == HEX_STYLE_KIND_DECL || r.is_decl() || is_decl_rec(r);
}

static void refresh_decl_flags(AVec<StyleRec>& body, int32_t body_indent) {
  for (uint32_t i = 0u; i < body.len; ++i) {
    bool d = is_decl_rec_at_body(body[i], body_indent);
    body[i].set_is_decl(d);
  }
}

static uint8_t map_style_to_struct_kind(uint8_t k) {
  if (k == HEX_STYLE_KIND_STMT) return HEX_STRUCT_KIND_STMT;
  if (k == HEX_STYLE_KIND_LABEL) return HEX_STRUCT_KIND_LABEL;
  return HEX_STRUCT_KIND_PRESERVE;
}

static uint8_t map_struct_to_style_kind(uint8_t k) {
  if (k == HEX_STRUCT_KIND_LABEL) return HEX_STYLE_KIND_LABEL;
  return HEX_STYLE_KIND_STMT;
}

static uint8_t map_style_to_layout_kind(const StyleRec& r) {
  if (r.blank() || r.kind == HEX_STYLE_KIND_BLANK) return HEX_LAYOUT_KIND_BLANK;
  if (r.kind == HEX_STYLE_KIND_SIG) return HEX_LAYOUT_KIND_SIG;
  if (r.kind == HEX_STYLE_KIND_DECL || r.is_decl()) return HEX_LAYOUT_KIND_DECL;
  if (r.kind == HEX_STYLE_KIND_NONE) return HEX_LAYOUT_KIND_NONE;
  return HEX_LAYOUT_KIND_OTHER;
}

static bool run_structure_adapter(StyleCtx& ctx, const SigInfo* sig, AVec<StyleRec>& body, bool is_loops) {
  if (ctx.oom || body.len == 0u) return false;
  VolatileArena& a = ctx.a;

  StrBuf text_buf{};
  HexStructInRec* in_recs = a.alloc_n<HexStructInRec>(body.len);
  if (!in_recs) { ctx.oom = true; return false; }

  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    uint32_t c_off = text_buf.len;
    if (!text_buf.push_str(a, r.code)) { ctx.oom = true; return false; }
    uint32_t m_off = 0u;
    uint16_t m_len = 0u;
    if (r.cmt.n > 0u) {
      m_off = text_buf.len;
      uint32_t cl = r.cmt.n > 65535u ? 65535u : r.cmt.n;
      if (!text_buf.push_str(a, {r.cmt.p, cl})) { ctx.oom = true; return false; }
      m_len = static_cast<uint16_t>(cl);
    }
    uint8_t fl = 0u;
    if (r.blank()) fl |= HEX_STRUCT_IN_BLANK;
    if (r.removed()) fl |= HEX_STRUCT_IN_REMOVED;
    if (r.lit_count > 0u) fl |= HEX_STRUCT_IN_HAS_LITS;
    if (r.synthetic()) fl |= HEX_STRUCT_IN_SYNTHETIC;
    fl |= static_cast<uint8_t>(map_style_to_struct_kind(r.kind) << 4);
    in_recs[i].code_off = c_off;
    in_recs[i].code_len = r.code.n;
    in_recs[i].cmt_off = m_off;
    in_recs[i].cmt_len = m_len;
    in_recs[i].indent = clamp_u8_indent(r.indent);
    in_recs[i].flags = fl;
  }

  StrSet floats{};
  collect_body_float_names(a, body, sig, floats);
  if (ctx.check_oom()) return false;
  StrBuf float_buf{};
  for (uint32_t i = 0u; i < floats.items.len; ++i) {
    if (!float_buf.push_str(a, floats.items[i]) || !float_buf.push_ch(a, '\0')) {
      ctx.oom = true;
      return false;
    }
  }

  StrBuf params_buf{};
  if (sig && sig->valid) {
    for (uint32_t i = 0u; i < sig->params.items.len; ++i) {
      if (!params_buf.push_str(a, sig->params.items[i].key) ||
          !params_buf.push_ch(a, '\0') ||
          !params_buf.push_str(a, sig->params.items[i].val) ||
          !params_buf.push_ch(a, '\0')) {
        ctx.oom = true;
        return false;
      }
    }
  }

  uint32_t t3 = 0u, b64 = 0u, c_tmp = 0u, out_code_cap = 0u, b3 = 0u, out_rec_cap = 0u;
  if (!style_safe_mul(text_buf.len, 3u, t3) || !style_safe_mul(body.len, 64u, b64) ||
      !style_safe_add(t3, b64, c_tmp) || !style_safe_add(c_tmp, 16384u, out_code_cap) ||
      !style_safe_mul(body.len, 3u, b3) || !style_safe_add(b3, 256u, out_rec_cap)) {
    ctx.oom = true;
    return false;
  }
  char* out_code_buf = a.alloc_n<char>(out_code_cap);
  HexStructOutRec* out_recs = a.alloc_n<HexStructOutRec>(out_rec_cap);
  if (!out_code_buf || !out_recs) { ctx.oom = true; return false; }

  uint32_t fn_flags = HEX_STRUCT_FN_USE_SIMPLIFY_NEG;
  if (sig && sig->valid && sig->ret.trim().eq_c("void")) {
    fn_flags |= HEX_STRUCT_FN_IS_VOID;
  }
  if (is_loops) {
    // Matches ida-style.js L2505: `{ ...options, skipFlattenElse: true }`
    fn_flags |= HEX_STRUCT_FN_SKIP_FLATTEN_ELSE;
  }

  HexStructFuncArgs sa{};
  sa.text_buf = text_buf.data ? text_buf.data : "";
  sa.text_len = text_buf.len;
  sa.in_recs = in_recs;
  sa.in_rec_count = body.len;
  sa.float_names_buf = float_buf.data;
  sa.float_names_len = float_buf.len;
  sa.sig_params_buf = params_buf.data;
  sa.sig_params_len = params_buf.len;
  sa.body_indent = ctx.body_indent > 0 ? static_cast<uint32_t>(ctx.body_indent) : 0u;
  sa.flags = fn_flags;
  sa.out_code_buf = out_code_buf;
  sa.out_code_cap = out_code_cap;
  sa.out_code_len = 0u;
  sa.out_recs = out_recs;
  sa.out_rec_cap = out_rec_cap;
  sa.out_rec_count = 0u;

  int32_t rc = is_loops ? hex_struct_loops(&sa) : hex_struct_state_machine(&sa);
  if (rc == 0) return false;
  if (rc < 0 || sa.out_rec_count > out_rec_cap || sa.out_code_len > out_code_cap) {
    ctx.oom = true;
    return false;
  }

  AVec<StyleRec> next{};
  if (!next.reserve(a, sa.out_rec_count)) { ctx.oom = true; return false; }
  for (uint32_t i = 0u; i < sa.out_rec_count; ++i) {
    const HexStructOutRec& o = out_recs[i];
    const StyleRec* orig = (o.orig_idx >= 0 && static_cast<uint32_t>(o.orig_idx) < body.len)
                               ? &body[static_cast<uint32_t>(o.orig_idx)]
                               : nullptr;
    const StyleRec* lsrc = (o.lits_idx >= 0 && static_cast<uint32_t>(o.lits_idx) < body.len)
                               ? &body[static_cast<uint32_t>(o.lits_idx)]
                               : nullptr;
    StyleRec nr{};
    if ((o.flags & HEX_STRUCT_OF_PASSTHROUGH) != 0u && orig) {
      nr = *orig;
    } else if ((o.flags & HEX_STRUCT_OF_SYNTHETIC) != 0u) {
      Str code = (o.code_len > 0u && span_ok(o.code_off, o.code_len, sa.out_code_len))
                     ? Str{out_code_buf + o.code_off, o.code_len}
                     : Str{nullptr, 0u};
      uint32_t ls = lsrc ? lsrc->lit_start : 0u;
      uint16_t lc = lsrc ? lsrc->lit_count : 0u;
      Str scmt = ((o.flags & HEX_STRUCT_OF_CLEAR_CMT) != 0u || !orig) ? Str{nullptr, 0u} : orig->cmt;
      if ((o.flags & HEX_STRUCT_OF_DROP_BLK_CMT) != 0u && scmt.starts_with_c("/*")) {
        scmt = {nullptr, 0u};
      }
      nr = ctx.make_rec(orig ? orig->src_idx : -1, static_cast<int32_t>(o.indent), code, ls, lc,
                        scmt, map_struct_to_style_kind(o.kind),
                        (o.flags & HEX_STRUCT_OF_SET_BLANK) != 0u,
                        (o.flags & HEX_STRUCT_OF_SYNTH_PROP) != 0u, false);
    } else {
      nr = orig ? *orig
                : ctx.make_rec(-1, static_cast<int32_t>(o.indent), {nullptr, 0u}, 0u, 0u,
                               {nullptr, 0u}, map_struct_to_style_kind(o.kind));
      nr.rec_id = ctx.next_rec_id++;
      nr.indent = static_cast<int32_t>(o.indent);
      if ((o.flags & HEX_STRUCT_OF_MODIFIED_CODE) != 0u) {
        if (o.code_len > 0u && span_ok(o.code_off, o.code_len, sa.out_code_len)) {
          nr.code = {out_code_buf + o.code_off, o.code_len};
        } else {
          nr.code = {nullptr, 0u};
        }
      }
      if (lsrc) {
        nr.lit_start = lsrc->lit_start;
        nr.lit_count = lsrc->lit_count;
      } else if (o.lits_idx < 0) {
        nr.lit_start = 0u;
        nr.lit_count = 0u;
      }
      if ((o.flags & HEX_STRUCT_OF_CLEAR_CMT) != 0u) {
        nr.cmt = {nullptr, 0u};
      } else if ((o.flags & HEX_STRUCT_OF_DROP_BLK_CMT) != 0u) {
        if (nr.cmt.starts_with_c("/*")) nr.cmt = {nullptr, 0u};
      }
      if ((o.flags & HEX_STRUCT_OF_SYNTH_PROP) != 0u) nr.set_synthetic(true);
      if ((o.flags & HEX_STRUCT_OF_SET_BLANK) != 0u) nr.set_blank(true);
      if (o.kind != HEX_STRUCT_KIND_PRESERVE) nr.kind = map_struct_to_style_kind(o.kind);
    }
    if (!next.push(a, nr)) { ctx.oom = true; return false; }
  }
  body = next;
  return true;
}

// ============================================================================
// 1. Direct In-WASM Stage Chaining Adapters (all 8 stages)
// ============================================================================

bool call_stage_structure_sm(StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  return run_structure_adapter(ctx, &sig, body, false);
}

bool call_stage_structure_loops(StyleCtx& ctx, const SigInfo& sig, AVec<StyleRec>& body) {
  return run_structure_adapter(ctx, &sig, body, true);
}

static bool body_has_goto_and_label(const AVec<StyleRec>& body) {
  bool has_goto = false;
  bool has_label = false;
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    if (r.blank() || r.removed() || r.code.n == 0u) continue;
    Str c = r.code.trim();
    if (c.n == 0u) continue;
    if (!has_goto && c.find_c("goto ") >= 0) {
      has_goto = true;
    }
    if (!has_label) {
      if (r.kind == HEX_STYLE_KIND_LABEL) {
        has_label = true;
      } else if (c.find_char(':') >= 0) {
        if (c.ends_with_c(":") && !c.starts_with_c("case ") && !c.eq_c("default:")) {
          has_label = true;
        } else if (c.find_c("LABEL_") >= 0 || c.find_c("loc_") >= 0) {
          has_label = true;
        }
      }
    }
    if (has_goto && has_label) return true;
  }
  return false;
}

bool call_stage_frame_drop(StyleCtx& ctx, AVec<StyleRec>& body) {
  if (ctx.oom || body.len == 0u) return false;
  VolatileArena& a = ctx.a;

  StrBuf text_buf{};
  HexFrameInRec* in_recs = a.alloc_n<HexFrameInRec>(body.len);
  uint8_t* actions = a.alloc_zero<uint8_t>(body.len);
  if (!in_recs || !actions) { ctx.oom = true; return false; }

  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    uint32_t c_off = text_buf.len;
    if (!text_buf.push_str(a, r.code)) { ctx.oom = true; return false; }
    uint8_t fl = 0u;
    if (r.blank()) fl |= HEX_FRAME_IN_BLANK;
    if (r.removed()) fl |= HEX_FRAME_IN_REMOVED;
    // Match ida-frame-wasm-bridge.js:247 (only explicit kind==='decl')
    if (r.kind == HEX_STYLE_KIND_DECL) fl |= HEX_FRAME_IN_IS_DECL;
    in_recs[i].code_off = c_off;
    in_recs[i].code_len = r.code.n;
    in_recs[i].indent = clamp_u16_indent(r.indent);
    in_recs[i].flags = fl;
    in_recs[i].reserved = 0u;
  }

  HexFrameDropArgs da{};
  da.text_buf = text_buf.data ? text_buf.data : "";
  da.text_buf_len = text_buf.len;
  da.recs = in_recs;
  da.rec_count = body.len;
  da.out_actions = actions;
  da.out_actions_cap = body.len;

  int32_t rc = hex_frame_drop_protector(&da);
  if (rc == 0) return false;
  if (rc < 0) { ctx.oom = true; return false; }

  AVec<StyleRec> next{};
  if (!next.reserve(a, body.len)) { ctx.oom = true; return false; }
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (actions[i] == HEX_FRAME_ACT_DROP) continue;
    StyleRec nr = body[i];
    if (actions[i] == HEX_FRAME_ACT_DEDENT && nr.indent > 0) nr.indent -= 1;
    if (!next.push(a, nr)) { ctx.oom = true; return false; }
  }
  body = next;
  return true;
}

static bool mask_raw_line(StyleCtx& ctx, Str trimmed, Str& out_code, Str& out_cmt,
                          uint32_t& out_lit_start, uint16_t& out_lit_count);
static Str unmask_rec_code(StyleCtx& ctx, const StyleRec& r);

bool call_stage_frame_promote(StyleCtx& ctx, AVec<StyleRec>& body) {
  if (ctx.oom || body.len == 0u) return false;
  VolatileArena& a = ctx.a;
  const uint32_t arena_mark = a.mark();
  auto skip_on_oom = [&]() -> bool {
    a.rewind(arena_mark);
    ctx.oom = false;
    hex_type_arena_reset_slot(HEX_ARENA_SLOT_VOLATILE_A);
    return false;
  };

  StrBuf text_buf{};
  HexFrameInRec* in_recs = a.alloc_n<HexFrameInRec>(body.len);
  uint8_t* unmasked_flags = a.alloc_zero<uint8_t>(body.len);
  if (!in_recs || !unmasked_flags) return skip_on_oom();

  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    Str packed_code = r.code;
    if (!r.blank() && !r.removed() && r.lit_count > 0u &&
        r.code.find_c("scanf(") >= 0 && r.code.find_c("__hexlit") >= 0) {
      Str expanded = unmask_rec_code(ctx, r);
      if (ctx.oom || a.oom) return skip_on_oom();
      packed_code = expanded;
      unmasked_flags[i] = 1u;
    }
    uint32_t c_off = text_buf.len;
    if (!text_buf.push_str(a, packed_code)) return skip_on_oom();
    uint8_t fl = 0u;
    if (r.blank()) fl |= HEX_FRAME_IN_BLANK;
    if (r.removed()) fl |= HEX_FRAME_IN_REMOVED;
    // Match ida-frame-wasm-bridge.js:247 (only explicit kind==='decl')
    if (r.kind == HEX_STYLE_KIND_DECL) fl |= HEX_FRAME_IN_IS_DECL;
    in_recs[i].code_off = c_off;
    in_recs[i].code_len = packed_code.n;
    in_recs[i].indent = clamp_u16_indent(r.indent);
    in_recs[i].flags = fl;
    in_recs[i].reserved = 0u;
  }

  uint32_t edits_cap = body.len + 64u;
  uint32_t decls_cap = body.len + 64u;
  uint32_t str_cap = 0u;
  if (!stage_text_capacity(text_buf.len, str_cap)) return skip_on_oom();
  HexFrameRecEdit* out_edits = a.alloc_n<HexFrameRecEdit>(edits_cap);
  HexFrameNewDecl* out_decls = a.alloc_n<HexFrameNewDecl>(decls_cap);
  char* out_str_buf = a.alloc_n<char>(str_cap);
  if (!out_edits || !out_decls || !out_str_buf) return skip_on_oom();

  uint32_t edit_count = 0u;
  uint32_t decl_count = 0u;
  uint32_t str_len = 0u;
  uint32_t sp_at = 0u;
  uint32_t sp_left = 0u;

  HexFramePromoteArgs pa{};
  pa.text_buf = text_buf.data ? text_buf.data : "";
  pa.text_buf_len = text_buf.len;
  pa.recs = in_recs;
  pa.rec_count = body.len;
  pa.body_indent = ctx.body_indent > 0 ? static_cast<uint32_t>(ctx.body_indent) : 0u;
  pa.out_edits = out_edits;
  pa.out_edits_cap = edits_cap;
  pa.out_decls = out_decls;
  pa.out_decls_cap = decls_cap;
  pa.out_str_buf = out_str_buf;
  pa.out_str_cap = str_cap;
  pa.out_edit_count = &edit_count;
  pa.out_decl_count = &decl_count;
  pa.out_str_len = &str_len;
  pa.out_sp_at = &sp_at;
  pa.out_sp_left = &sp_left;
  pa.dwarf_str_buf = ctx.dwarf_str_buf;
  pa.dwarf_str_len = ctx.dwarf_str_len;
  pa.dwarf_vars = ctx.dwarf_vars;
  pa.dwarf_var_count = ctx.dwarf_var_count;
  pa.opt_flags = ctx.reexecutable() ? HEX_FRAME_OPT_REEXECUTABLE : 0u;

  int32_t rc = hex_frame_promote(&pa);
  if (rc == 0) {
    a.rewind(arena_mark);
    return false;
  }
  if (rc == -HEX_ERR_OOM) return skip_on_oom();
  if (rc < 0 || edit_count > edits_cap || decl_count > decls_cap || str_len > str_cap) {
    return skip_on_oom();
  }

  uint8_t* omit = a.alloc_zero<uint8_t>(body.len);
  if (!omit) { ctx.oom = true; return false; }

  for (uint32_t i = 0u; i < edit_count; ++i) {
    const HexFrameRecEdit& e = out_edits[i];
    if (e.rec_idx >= body.len) continue;
    if ((e.edit_flags & HEX_FRAME_EF_CODE) != 0u && span_ok(e.str_off, e.str_len, str_len)) {
      Str edited{out_str_buf + e.str_off, e.str_len};
      if (unmasked_flags[e.rec_idx] != 0u) {
        Str remasked_code{};
        Str ignored_cmt{};
        uint32_t new_lstart = 0u;
        uint16_t new_lcnt = 0u;
        if (!mask_raw_line(ctx, edited, remasked_code, ignored_cmt, new_lstart, new_lcnt)) {
          return false;
        }
        body[e.rec_idx].code = remasked_code;
        body[e.rec_idx].lit_start = new_lstart;
        body[e.rec_idx].lit_count = new_lcnt;
      } else {
        body[e.rec_idx].code = edited;
      }
    }
    if ((e.edit_flags & HEX_FRAME_EF_REMOVED) != 0u) {
      body[e.rec_idx].set_removed(true);
      omit[e.rec_idx] = 1u;
    }
    if ((e.edit_flags & HEX_FRAME_EF_OMIT) != 0u) {
      omit[e.rec_idx] = 1u;
    }
  }

  int32_t tmpl_src = (sp_at < body.len) ? body[sp_at].src_idx : -1;
  AVec<StyleRec> next{};
  if (!next.reserve(a, body.len + decl_count)) { ctx.oom = true; return false; }

  auto push_new_decls = [&]() -> bool {
    for (uint32_t d = 0u; d < decl_count; ++d) {
      const HexFrameNewDecl& nd = out_decls[d];
      Str dcode = span_ok(nd.code_off, nd.code_len, str_len)
                      ? Str{out_str_buf + nd.code_off, nd.code_len}
                      : Str{nullptr, 0u};
      Str dcmt = (nd.cmt_len > 0u && span_ok(nd.cmt_off, nd.cmt_len, str_len))
                     ? Str{out_str_buf + nd.cmt_off, nd.cmt_len}
                     : Str{nullptr, 0u};
      StyleRec nr = ctx.make_rec(tmpl_src, ctx.body_indent, dcode, 0u, 0u, dcmt,
                                 HEX_STYLE_KIND_DECL, false, false, true);
      if (!next.push(a, nr)) { ctx.oom = true; return false; }
    }
    return true;
  };

  bool inserted = false;
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (i == sp_at) {
      if (sp_left != 0u && !omit[i]) {
        if (!next.push(a, body[i])) { ctx.oom = true; return false; }
      }
      if (!push_new_decls()) return false;
      inserted = true;
    } else if (!omit[i]) {
      if (!next.push(a, body[i])) { ctx.oom = true; return false; }
    }
  }
  if (!inserted && decl_count > 0u) {
    if (!push_new_decls()) return false;
  }

  body = next;
  return true;
}

bool call_stage_webs_split(StyleCtx& ctx, AVec<StyleRec>& body, const StrSet& candidates,
                           const StrSet& taken, StrSet& out_no_entry, AVec<StrKV>& out_new_decls) {
  out_no_entry.clear();
  out_new_decls.len = 0u;
  if (ctx.oom || body.len == 0u || candidates.items.len == 0u) return false;
  VolatileArena& a = ctx.a;

  StrBuf text_buf{};
  HexWebsInRec* in_recs = a.alloc_n<HexWebsInRec>(body.len);
  if (!in_recs) { ctx.oom = true; return false; }

  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    uint32_t c_off = text_buf.len;
    if (!text_buf.push_str(a, r.code)) { ctx.oom = true; return false; }
    uint8_t fl = 0u;
    if (r.blank()) fl |= HEX_WEBS_IN_BLANK;
    if (r.removed()) fl |= HEX_WEBS_IN_REMOVED;
    if (r.is_decl() || r.kind == HEX_STYLE_KIND_DECL) fl |= HEX_WEBS_IN_IS_DECL;
    if (r.cmt.n > 0u) fl |= HEX_WEBS_IN_HAS_CMT;
    in_recs[i].code_off = c_off;
    in_recs[i].code_len = r.code.n;
    in_recs[i].indent = clamp_u16_indent(r.indent);
    in_recs[i].flags = fl;
    in_recs[i].reserved = 0u;
  }

  StrBuf cand_blob{};
  for (uint32_t i = 0u; i < candidates.items.len; ++i) {
    if (!cand_blob.push_str(a, candidates.items[i]) || !cand_blob.push_ch(a, '\0')) {
      ctx.oom = true;
      return false;
    }
  }
  StrBuf taken_blob{};
  for (uint32_t i = 0u; i < taken.items.len; ++i) {
    if (!taken_blob.push_str(a, taken.items[i]) || !taken_blob.push_ch(a, '\0')) {
      ctx.oom = true;
      return false;
    }
  }

  uint32_t edits_cap = body.len * 2u + 64u;
  uint32_t added_cap = body.len + 64u;
  uint32_t no_entry_cap = body.len + candidates.items.len + 64u;
  uint32_t str_cap = 0u;
  if (!stage_text_capacity(text_buf.len, str_cap)) { ctx.oom = true; return false; }
  HexWebsRecEdit* out_edits = a.alloc_n<HexWebsRecEdit>(edits_cap);
  HexWebsAddedDecl* out_added = a.alloc_n<HexWebsAddedDecl>(added_cap);
  HexWebsNoEntry* out_ne = a.alloc_n<HexWebsNoEntry>(no_entry_cap);
  char* out_str_buf = a.alloc_n<char>(str_cap);
  if (!out_edits || !out_added || !out_ne || !out_str_buf) { ctx.oom = true; return false; }

  uint32_t edit_count = 0u;
  uint32_t added_count = 0u;
  uint32_t ne_count = 0u;
  uint32_t str_len = 0u;

  HexWebsSplitArgs wa{};
  wa.text_buf = text_buf.data ? text_buf.data : "";
  wa.text_buf_len = text_buf.len;
  wa.recs = in_recs;
  wa.rec_count = body.len;
  wa.cand_blob = cand_blob.data;
  wa.cand_blob_len = cand_blob.len;
  wa.taken_blob = taken_blob.data;
  wa.taken_blob_len = taken_blob.len;
  wa.body_indent = ctx.body_indent > 0 ? static_cast<uint32_t>(ctx.body_indent) : 0u;
  wa.out_edits = out_edits;
  wa.out_edits_cap = edits_cap;
  wa.out_added = out_added;
  wa.out_added_cap = added_cap;
  wa.out_no_entry = out_ne;
  wa.out_no_entry_cap = no_entry_cap;
  wa.out_str_buf = out_str_buf;
  wa.out_str_cap = str_cap;
  wa.out_edit_count = &edit_count;
  wa.out_added_count = &added_count;
  wa.out_no_entry_count = &ne_count;
  wa.out_str_len = &str_len;

  int32_t rc = hex_webs_split(&wa);
  if (rc == 0) return false;
  if (rc < 0 || edit_count > edits_cap || added_count > added_cap || ne_count > no_entry_cap || str_len > str_cap) {
    ctx.oom = true;
    return false;
  }

  for (uint32_t i = 0u; i < edit_count; ++i) {
    const HexWebsRecEdit& e = out_edits[i];
    if (e.rec_idx >= body.len) continue;
    if ((e.edit_flags & HEX_WEBS_EF_CODE) != 0u && span_ok(e.str_off, e.str_len, str_len)) {
      body[e.rec_idx].code = {out_str_buf + e.str_off, e.str_len};
    }
    if ((e.edit_flags & HEX_WEBS_EF_REMOVED) != 0u) {
      body[e.rec_idx].set_removed(true);
    }
    if ((e.edit_flags & HEX_WEBS_EF_SET_CMT) != 0u && span_ok(e.str_off, e.str_len, str_len)) {
      body[e.rec_idx].cmt = {out_str_buf + e.str_off, e.str_len};
    }
  }
  for (uint32_t i = 0u; i < ne_count; ++i) {
    if (span_ok(out_ne[i].name_off, out_ne[i].name_len, str_len)) {
      if (!out_no_entry.add(a, {out_str_buf + out_ne[i].name_off, out_ne[i].name_len})) {
        ctx.oom = true;
        return false;
      }
    }
  }
  for (uint32_t i = 0u; i < added_count; ++i) {
    if (span_ok(out_added[i].base_off, out_added[i].base_len, str_len) &&
        span_ok(out_added[i].name_off, out_added[i].name_len, str_len)) {
      Str base{out_str_buf + out_added[i].base_off, out_added[i].base_len};
      Str name{out_str_buf + out_added[i].name_off, out_added[i].name_len};
      if (!out_new_decls.push(a, StrKV{base, name})) { ctx.oom = true; return false; }
    }
  }
  return true;
}

bool call_stage_expr_tidy(StyleCtx& ctx, StyleRec& sig_rec, const StyleRec& open_rec,
                          const StyleRec& close_rec, AVec<StyleRec>& body) {
  (void)open_rec;
  (void)close_rec;
  if (ctx.oom || body.len == 0u) return false;
  VolatileArena& a = ctx.a;
  const uint32_t arena_mark = a.mark();
  auto skip_on_oom = [&]() -> bool {
    a.rewind(arena_mark);
    hex_type_arena_reset_slot(HEX_ARENA_SLOT_VOLATILE_A);
    return false;
  };

  SigInfo now = parse_signature(a, sig_rec.code);
  if (a.oom) return skip_on_oom();
  if (!now.valid) {
    a.rewind(arena_mark);
    return false;
  }

  StrBuf text_buf{};
  StrBuf lit_text_buf{};
  AVec<HexExprSpan> lits{};
  uint32_t sig_off = text_buf.len;
  if (!text_buf.push_str(a, sig_rec.code)) return skip_on_oom();
  uint32_t ret_off = text_buf.len;
  if (!text_buf.push_str(a, now.ret)) return skip_on_oom();

  uint32_t pcnt = now.params.items.len;
  HexExprTidyKv* params_kv = pcnt > 0u ? a.alloc_n<HexExprTidyKv>(pcnt) : nullptr;
  if (pcnt > 0u && !params_kv) return skip_on_oom();
  for (uint32_t i = 0u; i < pcnt; ++i) {
    params_kv[i].key_off = text_buf.len;
    params_kv[i].key_len = now.params.items[i].key.n;
    if (!text_buf.push_str(a, now.params.items[i].key)) return skip_on_oom();
    params_kv[i].val_off = text_buf.len;
    params_kv[i].val_len = now.params.items[i].val.n;
    if (!text_buf.push_str(a, now.params.items[i].val)) return skip_on_oom();
  }

  uint32_t gcnt = ctx.global_types.items.len;
  HexExprTidyKv* globals_kv = gcnt > 0u ? a.alloc_n<HexExprTidyKv>(gcnt) : nullptr;
  if (gcnt > 0u && !globals_kv) return skip_on_oom();
  for (uint32_t i = 0u; i < gcnt; ++i) {
    globals_kv[i].key_off = text_buf.len;
    globals_kv[i].key_len = ctx.global_types.items[i].key.n;
    if (!text_buf.push_str(a, ctx.global_types.items[i].key)) return skip_on_oom();
    globals_kv[i].val_off = text_buf.len;
    globals_kv[i].val_len = ctx.global_types.items[i].val.n;
    if (!text_buf.push_str(a, ctx.global_types.items[i].val)) return skip_on_oom();
  }

  HexExprTidyRec* in_recs = a.alloc_n<HexExprTidyRec>(body.len);
  if (!in_recs) return skip_on_oom();
  for (uint32_t i = 0u; i < body.len; ++i) {
    const StyleRec& r = body[i];
    uint32_t c_off = text_buf.len;
    if (!text_buf.push_str(a, r.code)) return skip_on_oom();
    uint32_t m_off = 0u;
    uint16_t m_len = 0u;
    if (r.cmt.n > 0u) {
      m_off = text_buf.len;
      uint32_t cl = r.cmt.n > 65535u ? 65535u : r.cmt.n;
      if (!text_buf.push_str(a, {r.cmt.p, cl})) return skip_on_oom();
      m_len = static_cast<uint16_t>(cl);
    }
    uint32_t lstart = lits.len;
    uint16_t actual_lcnt = 0u;
    if (r.lit_count > 0u && span_ok(r.lit_start, r.lit_count, ctx.lits_pool.len)) {
      for (uint16_t k = 0u; k < r.lit_count; ++k) {
        Str ls = ctx.lits_pool[r.lit_start + k];
        uint32_t loff = lit_text_buf.len;
        if (!lit_text_buf.push_str(a, ls)) return skip_on_oom();
        if (!lits.push(a, HexExprSpan{loff, ls.n})) return skip_on_oom();
        actual_lcnt++;
      }
    }
    uint8_t fl = 0u;
    if (r.blank()) fl |= HEX_EXPR_REC_BLANK;
    if (r.removed()) fl |= HEX_EXPR_REC_REMOVED;
    if (is_decl_rec_at_body(r, ctx.body_indent)) fl |= HEX_EXPR_REC_IS_DECL;
    in_recs[i].code_off = c_off;
    in_recs[i].code_len = r.code.n;
    in_recs[i].cmt_off = m_off;
    in_recs[i].cmt_len = m_len;
    in_recs[i].indent = clamp_u8_indent(r.indent);
    in_recs[i].flags = fl;
    in_recs[i].lit_start = lstart;
    in_recs[i].lit_count = actual_lcnt;
    in_recs[i].lit_reserved = 0u;
  }

  uint32_t out_code_cap = 0u;
  if (!stage_text_capacity(text_buf.len, out_code_cap)) return skip_on_oom();
  uint32_t out_edits_cap = body.len * 2u + 64u;
  char* out_code_buf = a.alloc_n<char>(out_code_cap);
  HexExprTidyEdit* out_edits = a.alloc_n<HexExprTidyEdit>(out_edits_cap);
  if (!out_code_buf || !out_edits) return skip_on_oom();
  uint32_t edit_count = 0u;

  HexExprTidyArgs ea{};
  ea.text_buf = text_buf.data ? text_buf.data : "";
  ea.text_buf_len = text_buf.len;
  ea.sig_off = sig_off;
  ea.sig_len = sig_rec.code.n;
  ea.ret_off = ret_off;
  ea.ret_len = now.ret.n;
  ea.recs = in_recs;
  ea.rec_count = body.len;
  ea.params = params_kv;
  ea.param_count = pcnt;
  ea.globals = globals_kv;
  ea.global_count = gcnt;
  ea.out_code_buf = out_code_buf;
  ea.out_code_cap = out_code_cap;
  ea.out_edits = out_edits;
  ea.out_edits_cap = out_edits_cap;
  ea.out_edit_count = &edit_count;
  ea.opt_flags = ctx.reexecutable() ? HEX_EXPR_OPT_REEXECUTABLE : 0u;
  ea.lit_text_buf = lit_text_buf.data;
  ea.lit_text_len = lit_text_buf.len;
  ea.lits = lits.data;
  ea.lit_count = lits.len;

  int32_t rc = hex_expr_tidy_function(&ea);
  if (rc == -HEX_ERR_OOM || rc < 0 || edit_count > out_edits_cap) return skip_on_oom();
  if (edit_count == 0u) {
    a.rewind(arena_mark);
    return false;
  }

  if (!packed_expr_edits(out_edits, edit_count, out_code_cap)) return skip_on_oom();

  for (uint32_t i = 0u; i < edit_count; ++i) {
    const HexExprTidyEdit& e = out_edits[i];
    if (e.target_kind == HEX_EXPR_EDIT_SIG) {
      if ((e.edit_flags & HEX_EXPR_EF_CODE) != 0u) {
        sig_rec.code = {out_code_buf + e.new_code_off, e.new_code_len};
      }
    } else if (e.target_idx < body.len) {
      if ((e.edit_flags & HEX_EXPR_EF_CODE) != 0u) {
        body[e.target_idx].code = {out_code_buf + e.new_code_off, e.new_code_len};
      }
      if ((e.edit_flags & HEX_EXPR_EF_REMOVED) != 0u) {
        body[e.target_idx].set_removed(true);
      }
      if ((e.edit_flags & HEX_EXPR_EF_CMT_X2W) != 0u) {
        body[e.target_idx].cmt = rewrite_cmt_x2w(a, body[e.target_idx].cmt);
      }
    }
  }
  return true;
}

bool call_stage_pointers_rewrite(StyleCtx& ctx, StyleRec& sig_rec, const StyleRec& open_rec,
                                 const StyleRec& close_rec, AVec<StyleRec>& body,
                                 bool allow_infer_structs) {
  if (ctx.oom || body.len == 0u) return false;
  VolatileArena& a = ctx.a;
  const uint32_t slot_cap = hex_type_arena_slot_cap(a.slot_id);
  const uint32_t arena_mark = a.mark();
  if (slot_cap > 0u && slot_cap - arena_mark < 65536u) return false;
  auto skip_on_oom = [&]() -> bool {
    a.rewind(arena_mark);
    hex_type_arena_reset_slot(HEX_ARENA_SLOT_VOLATILE_A);
    if (allow_infer_structs && ctx.out_typedef_len) *ctx.out_typedef_len = 0u;
    return false;
  };

  // Build live list: full = [sig_rec, open_rec, ...live(body), close_rec]
  AVec<uint32_t> live_map{};
  if (!live_map.reserve(a, body.len)) return skip_on_oom();
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (!body[i].removed()) live_map.push(a, i);
  }
  uint32_t full_count = live_map.len + 3u;

  StrBuf text_buf{};
  StrBuf lit_text_buf{};
  AVec<HexPtrSpan> lits{};
  HexPtrInRec* in_recs = a.alloc_n<HexPtrInRec>(full_count);
  if (!in_recs) return skip_on_oom();

  auto pack_rec = [&](uint32_t dst_idx, const StyleRec& r, bool is_sig) -> bool {
    uint32_t c_off = text_buf.len;
    if (!text_buf.push_str(a, r.code)) return false;
    uint32_t lstart = lits.len;
    uint16_t actual_lcnt = 0u;
    if (r.lit_count > 0u && span_ok(r.lit_start, r.lit_count, ctx.lits_pool.len)) {
      for (uint16_t k = 0u; k < r.lit_count; ++k) {
        Str ls = ctx.lits_pool[r.lit_start + k];
        uint32_t loff = lit_text_buf.len;
        if (!lit_text_buf.push_str(a, ls)) return false;
        if (!lits.push(a, HexPtrSpan{loff, ls.n})) return false;
        actual_lcnt++;
      }
    }
    uint8_t fl = 0u;
    if (r.blank()) fl |= HEX_PTR_IN_BLANK;
    if (r.removed()) fl |= HEX_PTR_IN_REMOVED;
    if (is_sig) fl |= HEX_PTR_IN_IS_SIG;
    in_recs[dst_idx].code_off = c_off;
    in_recs[dst_idx].code_len = r.code.n;
    in_recs[dst_idx].lit_start = lstart;
    in_recs[dst_idx].lit_count = actual_lcnt;
    in_recs[dst_idx].flags = fl;
    in_recs[dst_idx].reserved = 0u;
    return true;
  };

  if (!pack_rec(0u, sig_rec, true) || !pack_rec(1u, open_rec, false)) return skip_on_oom();
  for (uint32_t i = 0u; i < live_map.len; ++i) {
    if (!pack_rec(2u + i, body[live_map[i]], false)) return skip_on_oom();
  }
  if (!pack_rec(full_count - 1u, close_rec, false)) return skip_on_oom();

  uint32_t edits_cap = full_count + 16u;
  uint32_t str_cap = 0u;
  if (!stage_text_capacity(text_buf.len, str_cap)) return skip_on_oom();
  HexPtrRecEdit* out_edits = a.alloc_n<HexPtrRecEdit>(edits_cap);
  char* out_str_buf = a.alloc_n<char>(str_cap);
  if (!out_edits || !out_str_buf) return skip_on_oom();
  uint32_t edit_count = 0u;
  uint32_t str_len = 0u;

  uint32_t ptr_flags = HEX_PTR_OPT_FALLBACK_STRUCT;
  if (ctx.reexecutable()) ptr_flags |= HEX_PTR_OPT_REEXECUTABLE;
  if (allow_infer_structs && ctx.opt_infer_structs()) ptr_flags |= HEX_PTR_OPT_INFER_STRUCTS;

  HexPtrRewriteArgs pa{};
  pa.text_buf = text_buf.data ? text_buf.data : "";
  pa.text_buf_len = text_buf.len;
  pa.recs = in_recs;
  pa.rec_count = full_count;
  pa.lit_text_buf = lit_text_buf.data;
  pa.lit_text_len = lit_text_buf.len;
  pa.lits = lits.data;
  pa.lit_count = lits.len;
  pa.global_strs = nullptr;
  pa.global_str_count = 0u;
  pa.flags = ptr_flags;
  pa.out_edits = out_edits;
  pa.out_edits_cap = edits_cap;
  pa.out_str_buf = out_str_buf;
  pa.out_str_cap = str_cap;
  pa.out_edit_count = &edit_count;
  pa.out_str_len = &str_len;
  pa.out_typedef_buf = allow_infer_structs ? ctx.out_typedef_buf : nullptr;
  pa.out_typedef_cap = allow_infer_structs ? ctx.out_typedef_cap : 0u;
  pa.out_typedef_len = allow_infer_structs ? ctx.out_typedef_len : nullptr;

  int32_t rc = hex_pointers_rewrite(&pa);
  if (rc == 0) {
    a.rewind(arena_mark);
    return false;
  }
  if (rc == -HEX_ERR_OOM || rc < 0 || edit_count > edits_cap || str_len > str_cap) {
    return skip_on_oom();
  }

  for (uint32_t i = 0u; i < edit_count; ++i) {
    const HexPtrRecEdit& e = out_edits[i];
    if (!span_ok(e.str_off, e.str_len, str_len)) continue;
    Str new_code{out_str_buf + e.str_off, e.str_len};
    if (e.rec_idx == 0u) {
      sig_rec.code = new_code;
    } else if (e.rec_idx >= 2u && e.rec_idx < full_count - 1u) {
      body[live_map[e.rec_idx - 2u]].code = new_code;
    }
  }
  refresh_decl_flags(body, ctx.body_indent);
  return true;
}

bool call_stage_layout_polish(StyleCtx& ctx, const StyleRec& sig_rec, const StyleRec& open_rec,
                              const StyleRec& close_rec, AVec<StyleRec>& body) {
  if (ctx.oom || body.len == 0u) return false;
  VolatileArena& a = ctx.a;

  AVec<StyleRec> full{};
  if (!full.reserve(a, body.len + 3u)) { ctx.oom = true; return false; }
  full.push(a, sig_rec);
  full.push(a, open_rec);
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (!body[i].removed()) full.push(a, body[i]);
  }
  full.push(a, close_rec);

  StrBuf text_buf{};
  AVec<uint32_t> lit_u16{};
  HexLayoutInRec* in_recs = a.alloc_n<HexLayoutInRec>(full.len);
  if (!in_recs) { ctx.oom = true; return false; }

  for (uint32_t i = 0u; i < full.len; ++i) {
    const StyleRec& r = full[i];
    uint32_t c_off = text_buf.len;
    if (!text_buf.push_str(a, r.code)) { ctx.oom = true; return false; }
    uint32_t m_off = text_buf.len;
    if (!text_buf.push_str(a, r.cmt)) { ctx.oom = true; return false; }
    uint32_t lstart = lit_u16.len;
    uint16_t actual_lcnt = 0u;
    if (r.lit_count > 0u && span_ok(r.lit_start, r.lit_count, ctx.lits_pool.len)) {
      for (uint16_t k = 0u; k < r.lit_count; ++k) {
        if (!lit_u16.push(a, utf8_to_utf16_len(ctx.lits_pool[r.lit_start + k]))) {
          ctx.oom = true;
          return false;
        }
        actual_lcnt++;
      }
    }
    uint8_t fl = 0u;
    if (r.blank()) fl |= HEX_LAYOUT_IN_BLANK;
    if (r.removed()) fl |= HEX_LAYOUT_IN_REMOVED;
    in_recs[i].code_off = c_off;
    in_recs[i].code_len = r.code.n;
    in_recs[i].cmt_off = m_off;
    in_recs[i].cmt_len = r.cmt.n;
    in_recs[i].indent = r.indent;
    in_recs[i].lit_start = lstart;
    in_recs[i].lit_count = actual_lcnt;
    in_recs[i].kind = (i == 0u) ? HEX_LAYOUT_KIND_SIG : map_style_to_layout_kind(r);
    in_recs[i].flags = fl;
  }

  uint32_t lflags = HEX_LAYOUT_OPT_HAS_BODY_INDENT;
  if ((ctx.opt_flags & HEX_STYLE_OPT_ELIDE_BRACES) != 0u) lflags |= HEX_LAYOUT_OPT_ELIDE_BRACES;
  if ((ctx.opt_flags & HEX_STYLE_OPT_FOLD_DECL_INIT) != 0u) lflags |= HEX_LAYOUT_OPT_FOLD_DECL_INIT;
  if ((ctx.opt_flags & HEX_STYLE_OPT_SORT_DECLS) != 0u) lflags |= HEX_LAYOUT_OPT_SORT_DECLS;
  if ((ctx.opt_flags & HEX_STYLE_OPT_GROUP_INIT_DECLS) != 0u) lflags |= HEX_LAYOUT_OPT_GROUP_INIT_DECLS;
  if ((ctx.opt_flags & HEX_STYLE_OPT_ALIGN_COMMENTS) != 0u) lflags |= HEX_LAYOUT_OPT_ALIGN_COMMENTS;

  uint32_t out_recs_cap = full.len * 2u + 128u;
  uint32_t out_str_cap = 0u;
  if (!stage_text_capacity(text_buf.len, out_str_cap)) { ctx.oom = true; return false; }
  HexLayoutOutRec* out_recs = a.alloc_n<HexLayoutOutRec>(out_recs_cap);
  char* out_str_buf = a.alloc_n<char>(out_str_cap);
  if (!out_recs || !out_str_buf) { ctx.oom = true; return false; }
  uint32_t out_rec_count = 0u;
  uint32_t out_str_len = 0u;

  HexLayoutArgs la{};
  la.text_buf = text_buf.data ? text_buf.data : "";
  la.text_buf_len = text_buf.len;
  la.recs = in_recs;
  la.rec_count = full.len;
  la.lit_utf16_lens = lit_u16.data;
  la.lit_count = lit_u16.len;
  la.body_indent = ctx.body_indent;
  la.max_vars_per_line = ctx.max_vars_per_line > 0u ? ctx.max_vars_per_line : 6u;
  la.flags = lflags;
  la.out_recs = out_recs;
  la.out_recs_cap = out_recs_cap;
  la.out_str_buf = out_str_buf;
  la.out_str_cap = out_str_cap;
  la.out_rec_count = &out_rec_count;
  la.out_str_len = &out_str_len;

  int32_t rc = hex_layout_polish(&la);
  if (rc == 0) return false;
  if (rc < 0 || out_rec_count > out_recs_cap || out_str_len > out_str_cap) { ctx.oom = true; return false; }
  if (out_rec_count < 3u) return false;

  AVec<StyleRec> next{};
  if (!next.reserve(a, out_rec_count - 3u)) { ctx.oom = true; return false; }
  for (uint32_t i = 2u; i + 1u < out_rec_count; ++i) {
    const HexLayoutOutRec& o = out_recs[i];
    StyleRec nr{};
    if (o.src_idx < 0 || static_cast<uint32_t>(o.src_idx) >= full.len) {
      nr = ctx.make_rec(-1, o.indent, {nullptr, 0u}, 0u, 0u, {nullptr, 0u},
                        HEX_STYLE_KIND_BLANK, true, true, false);
    } else {
      nr = full[static_cast<uint32_t>(o.src_idx)];
      nr.rec_id = ctx.next_rec_id++;
      nr.indent = o.indent;
      if ((o.flags & HEX_LAYOUT_OUT_KEEP_CODE) == 0u) {
        nr.code = span_ok(o.code_off, o.code_len, out_str_len)
                      ? Str{out_str_buf + o.code_off, o.code_len}
                      : Str{nullptr, 0u};
      }
      if ((o.flags & HEX_LAYOUT_OUT_KEEP_CMT) == 0u) {
        nr.cmt = span_ok(o.cmt_off, o.cmt_len, out_str_len)
                     ? Str{out_str_buf + o.cmt_off, o.cmt_len}
                     : Str{nullptr, 0u};
      }
      if (o.lits_src_idx >= 0 && static_cast<uint32_t>(o.lits_src_idx) < full.len) {
        const StyleRec& ls = full[static_cast<uint32_t>(o.lits_src_idx)];
        nr.lit_start = ls.lit_start;
        nr.lit_count = ls.lit_count;
        // REG-LINE-MAP-OPERANDS: `int v2; ... v2 = a1[8] - a2 * a1[9];` became
        // one line that kept the source of the empty declaration. The addresses
        // of the assignment are the ones that computed the value.
        // Regression: tests/phase8/provenance/folded-declaration-source.test.mjs.
        nr.src_idx = ls.src_idx;
      }
      if ((o.flags & HEX_LAYOUT_OUT_BLANK) != 0u) {
        nr.set_blank(true);
        nr.kind = HEX_STYLE_KIND_BLANK;
      }
      if ((o.flags & HEX_LAYOUT_OUT_SET_KIND_DECL) != 0u) {
        if (nr.kind == HEX_STYLE_KIND_NONE) nr.kind = HEX_STYLE_KIND_DECL;
        nr.set_is_decl(true);
      }
    }
    if (!next.push(a, nr)) { ctx.oom = true; return false; }
  }
  body = next;
  return true;
}

// ============================================================================
// 2. Mask / Unmask & Serialization Helpers for `hex_ida_style_core`
// ============================================================================

static int32_t calc_indent_from_raw(Str raw) {
  uint32_t cols = 0u;
  for (uint32_t i = 0u; i < raw.n; ++i) {
    if (raw.p[i] == ' ') cols += 1u;
    else if (raw.p[i] == '\t') cols += 4u;
    else if (is_ws(raw.p[i])) cols += 1u;
    else break;
  }
  return static_cast<int32_t>(cols / 4u);
}

static bool mask_raw_line(StyleCtx& ctx, Str trimmed, Str& out_code, Str& out_cmt,
                          uint32_t& out_lit_start, uint16_t& out_lit_count) {
  out_lit_start = ctx.lits_pool.len;
  out_lit_count = 0u;
  out_cmt = {nullptr, 0u};
  if (trimmed.n == 0u) {
    out_code = {nullptr, 0u};
    return true;
  }

  VolatileArena& a = ctx.a;
  uint32_t code_cap = trimmed.n + 256u;
  uint32_t lits_cap = 64u;
  char* code_buf = a.alloc_n<char>(code_cap);
  HexIdaSpan* lit_spans = a.alloc_n<HexIdaSpan>(lits_cap);
  if (!code_buf || !lit_spans) { ctx.oom = true; return false; }

  HexIdaMaskOut meta{};
  int32_t rc = hex_ida_mask(trimmed.p, trimmed.n, code_buf, code_cap, lit_spans, lits_cap, &meta);
  if (rc == -HEX_ERR_OOM) {
    code_cap = trimmed.n * 4u + 1024u;
    lits_cap = trimmed.n / 2u + 256u;
    code_buf = a.alloc_n<char>(code_cap);
    lit_spans = a.alloc_n<HexIdaSpan>(lits_cap);
    if (!code_buf || !lit_spans) { ctx.oom = true; return false; }
    rc = hex_ida_mask(trimmed.p, trimmed.n, code_buf, code_cap, lit_spans, lits_cap, &meta);
  }
  if (rc < 0) { ctx.oom = true; return false; }

  if (rc == 0) {
    out_code = trimmed;
    return true;
  }
  if (meta.code_len > code_cap || meta.lit_count > lits_cap) {
    ctx.oom = true;
    return false;
  }

  out_code = Str{code_buf, meta.code_len}.trim();
  if (meta.cmt_len > 0u && span_ok(meta.cmt_off, meta.cmt_len, trimmed.n)) {
    out_cmt = Str{trimmed.p + meta.cmt_off, meta.cmt_len}.trim();
  }
  uint32_t lc = meta.lit_count > 65535u ? 65535u : meta.lit_count;
  for (uint32_t i = 0u; i < lc; ++i) {
    if (span_ok(lit_spans[i].off, lit_spans[i].len, trimmed.n)) {
      if (!ctx.lits_pool.push(a, {trimmed.p + lit_spans[i].off, lit_spans[i].len})) {
        ctx.oom = true;
        return false;
      }
      out_lit_count++;
    }
  }
  return true;
}

static Str unmask_rec_code(StyleCtx& ctx, const StyleRec& r) {
  if (r.blank() || r.code.n == 0u || r.code.find_c("__hexlit") < 0) {
    return r.code;
  }
  VolatileArena& a = ctx.a;
  StrBuf lits_buf{};
  uint16_t actual_lcnt = (r.lit_count > 0u && span_ok(r.lit_start, r.lit_count, ctx.lits_pool.len))
                             ? r.lit_count
                             : 0u;
  HexIdaSpan* spans = actual_lcnt > 0u ? a.alloc_n<HexIdaSpan>(actual_lcnt) : nullptr;
  if (actual_lcnt > 0u && !spans) { ctx.oom = true; return r.code; }
  uint32_t extra = 0u;
  for (uint16_t i = 0u; i < actual_lcnt; ++i) {
    Str ls = ctx.lits_pool[r.lit_start + i];
    spans[i].off = lits_buf.len;
    spans[i].len = ls.n;
    extra += ls.n;
    if (!lits_buf.push_str(a, ls)) { ctx.oom = true; return r.code; }
  }
  uint32_t cap = r.code.n + extra * 2u + 256u;
  char* out_buf = a.alloc_n<char>(cap);
  if (!out_buf) { ctx.oom = true; return r.code; }
  uint32_t out_len = 0u;
  int32_t rc = hex_ida_unmask(r.code.p, r.code.n, lits_buf.data ? lits_buf.data : "",
                              lits_buf.len, spans, actual_lcnt, out_buf, cap, &out_len);
  if (rc == -HEX_ERR_OOM) {
    cap = cap * 4u + 1024u;
    out_buf = a.alloc_n<char>(cap);
    if (!out_buf) { ctx.oom = true; return r.code; }
    rc = hex_ida_unmask(r.code.p, r.code.n, lits_buf.data ? lits_buf.data : "",
                        lits_buf.len, spans, actual_lcnt, out_buf, cap, &out_len);
  }
  if (rc > 0 && out_len <= cap) return {out_buf, out_len};
  if (rc < 0) ctx.oom = true;
  return r.code;
}

static bool validate_style_args(const HexStyleArgs* args) {
  if (!args || !args->out_meta) return false;
  if ((args->phase_mask & HEX_STYLE_PHASE_ALL) == 0u) return false;
  if (!indent_ok(args->body_indent)) return false;
  if (args->rec_count > 0u && !args->recs) return false;
  if (args->text_buf_len > 0u && !args->text_buf) return false;
  if (args->lit_span_count > 0u && !args->lit_spans) return false;
  if (args->lits_buf_len > 0u && !args->lits_buf) return false;
  if (args->global_type_count > 0u && !args->global_types) return false;
  if (args->kv_buf_len > 0u && !args->kv_buf) return false;
  if (args->float_names_len > 0u && !args->float_names_buf) return false;
  if (args->out_recs_cap > 0u && !args->out_recs) return false;
  if (args->out_str_cap > 0u && !args->out_str_buf) return false;
  if (args->out_lit_spans_cap > 0u && !args->out_lit_spans) return false;
  if (args->out_lits_buf_cap > 0u && !args->out_lits_buf) return false;

  for (uint32_t i = 0u; i < args->rec_count; ++i) {
    const HexStyleInRec& r = args->recs[i];
    if (!span_ok(r.code_off, r.code_len, args->text_buf_len)) return false;
    if (!span_ok(r.cmt_off, r.cmt_len, args->text_buf_len)) return false;
    if (!span_ok(r.lit_start, r.lit_count, args->lit_span_count)) return false;
    if (!indent_ok(r.indent)) return false;
  }
  for (uint32_t i = 0u; i < args->lit_span_count; ++i) {
    if (!span_ok(args->lit_spans[i].off, args->lit_spans[i].len, args->lits_buf_len)) return false;
  }
  for (uint32_t i = 0u; i < args->global_type_count; ++i) {
    const HexStyleKV& kv = args->global_types[i];
    if (!span_ok(kv.key_off, kv.key_len, args->kv_buf_len)) return false;
    if (!span_ok(kv.val_off, kv.val_len, args->kv_buf_len)) return false;
  }
  if (args->dwarf_var_count > 0u) {
    if (!args->dwarf_vars) return false;
    if (args->dwarf_str_len > 0u && !args->dwarf_str_buf) return false;
    for (uint32_t i = 0u; i < args->dwarf_var_count; ++i) {
      const HexFrameDwarfVar& dv = args->dwarf_vars[i];
      if (!span_ok(dv.name_off, dv.name_len, args->dwarf_str_len)) return false;
      if (!span_ok(dv.type_off, dv.type_len, args->dwarf_str_len)) return false;
    }
  }
  if (args->out_typedef_cap > 0u && (!args->out_typedef_buf || !args->out_typedef_len)) return false;
  return true;
}

static bool write_str_to_out(const HexStyleArgs* args, uint32_t& pos, Str s,
                             uint32_t& out_off, uint32_t& out_len) {
  out_off = pos;
  out_len = s.n;
  if (s.n == 0u) return true;
  if (s.n > args->out_str_cap || pos > args->out_str_cap - s.n) return false;
  bytes_copy(args->out_str_buf + pos, s.p, s.n);
  pos += s.n;
  return true;
}

static bool write_lits_to_out(const HexStyleArgs* args, const StyleCtx& ctx,
                              uint32_t src_start, uint16_t cnt,
                              uint32_t& span_pos, uint32_t& buf_pos,
                              uint32_t& out_start, uint16_t& out_cnt) {
  out_start = span_pos;
  out_cnt = cnt;
  if (cnt == 0u) return true;
  if (!span_ok(src_start, cnt, ctx.lits_pool.len)) { out_cnt = 0u; return true; }
  if (cnt > args->out_lit_spans_cap || span_pos > args->out_lit_spans_cap - cnt) return false;
  for (uint16_t i = 0u; i < cnt; ++i) {
    Str ls = ctx.lits_pool[src_start + i];
    if (ls.n > args->out_lits_buf_cap || buf_pos > args->out_lits_buf_cap - ls.n) return false;
    args->out_lit_spans[span_pos].off = buf_pos;
    args->out_lit_spans[span_pos].len = ls.n;
    if (ls.n > 0u) bytes_copy(args->out_lits_buf + buf_pos, ls.p, ls.n);
    buf_pos += ls.n;
    span_pos += 1u;
  }
  return true;
}


// Compact VOLATILE_B via temporary VOLATILE_A staging whenever >25% full.
// Prevents VOLATILE_B OOM (-2) on >600-line functions across multi-stage chains.
static bool compact_doc_if_needed(StyleCtx& ctx,
                                  AVec<StyleRec>& prelude,
                                  StyleRec& sig_rec,
                                  StyleRec& open_rec,
                                  AVec<StyleRec>& body,
                                  StyleRec& close_rec,
                                  AVec<StyleRec>& tail,
                                  AVec<StyleRec>& all_input_recs,
                                  SigInfo& sig,
                                  StrSet& renamed_float_names) {
  uint32_t cap = hex_type_arena_slot_cap(HEX_ARENA_SLOT_VOLATILE_B);
  uint32_t used = hex_type_arena_slot_used(HEX_ARENA_SLOT_VOLATILE_B);
  if (cap == 0u || used <= cap / 4u) return true;

  VolatileArena tmp(HEX_ARENA_SLOT_VOLATILE_A);
  AVec<Str> tmp_lits{};

  auto stage_rec = [&](const StyleRec& src, StyleRec& dst) -> bool {
    dst = src;
    dst.code = tmp.dup_str(src.code);
    dst.cmt = tmp.dup_str(src.cmt);
    if (tmp.oom) return false;
    if (src.lit_count > 0u && span_ok(src.lit_start, src.lit_count, ctx.lits_pool.len)) {
      dst.lit_start = tmp_lits.len;
      for (uint16_t k = 0u; k < src.lit_count; ++k) {
        Str ld = tmp.dup_str(ctx.lits_pool[src.lit_start + k]);
        if (tmp.oom || !tmp_lits.push(tmp, ld)) return false;
      }
    } else {
      dst.lit_start = 0u;
      dst.lit_count = 0u;
    }
    return true;
  };

  auto stage_vec = [&](const AVec<StyleRec>& src, AVec<StyleRec>& dst) -> bool {
    if (src.len == 0u) return true;
    if (!dst.reserve(tmp, src.len)) return false;
    for (uint32_t i = 0u; i < src.len; ++i) {
      StyleRec nr{};
      if (!stage_rec(src[i], nr) || !dst.push(tmp, nr)) return false;
    }
    return true;
  };

  AVec<StyleRec> t_prelude{}, t_body{}, t_tail{}, t_all_in{};
  StyleRec t_sig{}, t_open{}, t_close{};
  AVec<StrKV> t_globals{};
  AVec<Str> t_floats{};

  if (!stage_vec(prelude, t_prelude) ||
      !stage_rec(sig_rec, t_sig) ||
      !stage_rec(open_rec, t_open) ||
      !stage_vec(body, t_body) ||
      !stage_rec(close_rec, t_close) ||
      !stage_vec(tail, t_tail) ||
      !stage_vec(all_input_recs, t_all_in)) {
    // Staging in VOLATILE_A failed; leave VOLATILE_B untouched.
    return true;
  }
  if (ctx.global_types.items.len > 0u) {
    if (!t_globals.reserve(tmp, ctx.global_types.items.len)) return true;
    for (uint32_t i = 0u; i < ctx.global_types.items.len; ++i) {
      Str k = tmp.dup_str(ctx.global_types.items[i].key);
      Str v = tmp.dup_str(ctx.global_types.items[i].val);
      if (tmp.oom || !t_globals.push(tmp, StrKV{k, v})) return true;
    }
  }
  if (renamed_float_names.items.len > 0u) {
    if (!t_floats.reserve(tmp, renamed_float_names.items.len)) return true;
    for (uint32_t i = 0u; i < renamed_float_names.items.len; ++i) {
      Str f = tmp.dup_str(renamed_float_names.items[i]);
      if (tmp.oom || !t_floats.push(tmp, f)) return true;
    }
  }

  // Reset VOLATILE_B and re-hydrate compacted live data
  hex_type_arena_reset_slot(HEX_ARENA_SLOT_VOLATILE_B);
  VolatileArena& b = ctx.a;
  b.oom = false;

  ctx.lits_pool = AVec<Str>{};
  if (tmp_lits.len > 0u) {
    if (!ctx.lits_pool.reserve(b, tmp_lits.len)) { ctx.oom = true; return false; }
    for (uint32_t i = 0u; i < tmp_lits.len; ++i) {
      Str ld = b.dup_str(tmp_lits[i]);
      if (b.oom || !ctx.lits_pool.push(b, ld)) { ctx.oom = true; return false; }
    }
  }

  auto restore_rec = [&](const StyleRec& src, StyleRec& dst) -> bool {
    dst = src;
    dst.code = b.dup_str(src.code);
    dst.cmt = b.dup_str(src.cmt);
    return !b.oom;
  };
  auto restore_vec = [&](const AVec<StyleRec>& src, AVec<StyleRec>& dst) -> bool {
    dst = AVec<StyleRec>{};
    if (src.len == 0u) return true;
    if (!dst.reserve(b, src.len)) return false;
    for (uint32_t i = 0u; i < src.len; ++i) {
      StyleRec nr{};
      if (!restore_rec(src[i], nr) || !dst.push(b, nr)) return false;
    }
    return true;
  };

  if (!restore_vec(t_prelude, prelude) ||
      !restore_rec(t_sig, sig_rec) ||
      !restore_rec(t_open, open_rec) ||
      !restore_vec(t_body, body) ||
      !restore_rec(t_close, close_rec) ||
      !restore_vec(t_tail, tail) ||
      !restore_vec(t_all_in, all_input_recs)) {
    ctx.oom = true;
    return false;
  }

  ctx.global_types = StrMap{};
  for (uint32_t i = 0u; i < t_globals.len; ++i) {
    Str k = b.dup_str(t_globals[i].key);
    Str v = b.dup_str(t_globals[i].val);
    if (b.oom || !ctx.global_types.set(b, k, v)) { ctx.oom = true; return false; }
  }

  renamed_float_names = StrSet{};
  for (uint32_t i = 0u; i < t_floats.len; ++i) {
    Str f = b.dup_str(t_floats[i]);
    if (b.oom || !renamed_float_names.add(b, f)) { ctx.oom = true; return false; }
  }

  sig = parse_signature(b, sig_rec.code);
  if (ctx.check_oom()) return false;
  return true;
}

}  // namespace hex_style

// ============================================================================
// 3. Top-Level Export: `hex_ida_style_core`
// ============================================================================

extern "C" HEX_WASM_EXPORT("hex_ida_style_core")
int32_t hex_ida_style_core(const struct HexStyleArgs* args) {
  using namespace hex_style;

  if (!validate_style_args(args)) return -HEX_ERR_INVALID_ARG;
  bytes_zero(args->out_meta, static_cast<uint32_t>(sizeof(HexStyleOutMeta)));
  args->out_meta->out_sig_idx = -1;
  args->out_meta->out_open_idx = -1;
  args->out_meta->out_close_idx = -1;

  if (args->rec_count == 0u) return 0;
  // Safe bail guard for pathological mega-lines (e.g. 345KB single-line hash expansions)
  if (args->text_buf_len > 1048576u) return 0;
  for (uint32_t i = 0u; i < args->rec_count; ++i) {
    if (args->recs[i].code_len > 32768u) return 0;
  }

  // Parent pipeline exclusively uses VOLATILE_B so child stages can freely reset VOLATILE_A
  VolatileArena arena(HEX_ARENA_SLOT_VOLATILE_B);
  uint32_t budget = (args->opt_flags & HEX_STYLE_OPT_HAS_WORK_BUDGET) != 0u ? args->work_budget : 400000u;
  uint32_t max_vars = args->max_vars_per_line > 0u ? args->max_vars_per_line : 6u;
  StyleCtx ctx(arena, args->opt_flags, budget, args->initial_work, max_vars, args->body_indent);

  // Load global types
  for (uint32_t i = 0u; i < args->global_type_count; ++i) {
    const HexStyleKV& kv = args->global_types[i];
    Str k{args->kv_buf + kv.key_off, kv.key_len};
    Str v{args->kv_buf + kv.val_off, kv.val_len};
    if (!ctx.global_types.set(arena, k, v)) return -HEX_ERR_OOM;
  }

  // Wire optional DWARF stack locals & typedef output buffer
  ctx.dwarf_str_buf = args->dwarf_str_buf;
  ctx.dwarf_str_len = args->dwarf_str_len;
  ctx.dwarf_vars = args->dwarf_vars;
  ctx.dwarf_var_count = args->dwarf_var_count;
  ctx.out_typedef_buf = args->out_typedef_buf;
  ctx.out_typedef_cap = args->out_typedef_cap;
  ctx.out_typedef_len = args->out_typedef_len;
  if (ctx.out_typedef_len) *ctx.out_typedef_len = 0u;

  AVec<StyleRec> prelude{};
  StyleRec sig_rec{};
  StyleRec open_rec{};
  StyleRec close_rec{};
  AVec<StyleRec> body{};
  AVec<StyleRec> tail{};
  SigInfo sig{};
  StrSet renamed_float_names{};

  bool do_pre = (args->phase_mask & HEX_STYLE_PHASE_PRE_NAMES) != 0u;
  bool do_post = (args->phase_mask & HEX_STYLE_PHASE_POST_NAMES) != 0u;

  uint32_t raw_body_len = 0u;
  if (do_pre) {
    AVec<StyleRec> recs{};
    if (!recs.reserve(arena, args->rec_count + 2u)) return -HEX_ERR_OOM;

    bool premasked = (args->opt_flags & HEX_STYLE_OPT_INPUT_PREMASKED) != 0u;
    for (uint32_t i = 0u; i < args->rec_count; ++i) {
      const HexStyleInRec& in = args->recs[i];
      Str raw{args->text_buf + in.code_off, in.code_len};
      if (!premasked) {
        int32_t ind = (in.indent >= 0) ? in.indent : calc_indent_from_raw(raw);
        Str trimmed = raw.trim();
        bool is_blank = ((in.flags & HEX_STYLE_REC_BLANK) != 0u) ||
                        in.kind == HEX_STYLE_KIND_BLANK || trimmed.n == 0u;
        Str code{};
        Str cmt{};
        uint32_t lstart = 0u;
        uint16_t lcnt = 0u;
        if (!mask_raw_line(ctx, trimmed, code, cmt, lstart, lcnt)) return -HEX_ERR_OOM;
        StyleRec r = ctx.make_rec(static_cast<int32_t>(i), ind, code, lstart, lcnt, cmt,
                                  in.kind, is_blank,
                                  (in.flags & HEX_STYLE_REC_SYNTHETIC) != 0u,
                                  (in.flags & HEX_STYLE_REC_IS_DECL) != 0u);
        if (!recs.push(arena, r)) return -HEX_ERR_OOM;
      } else {
        Str cmt = in.cmt_len > 0u ? Str{args->text_buf + in.cmt_off, in.cmt_len} : Str{nullptr, 0u};
        uint32_t lstart = ctx.lits_pool.len;
        for (uint16_t k = 0u; k < in.lit_count; ++k) {
          const HexStyleLitSpan& sp = args->lit_spans[in.lit_start + k];
          if (!ctx.lits_pool.push(arena, {args->lits_buf + sp.off, sp.len})) return -HEX_ERR_OOM;
        }
        StyleRec r = ctx.make_rec(static_cast<int32_t>(i), in.indent, raw, lstart, in.lit_count,
                                  cmt, in.kind,
                                  (in.flags & HEX_STYLE_REC_BLANK) != 0u,
                                  (in.flags & HEX_STYLE_REC_SYNTHETIC) != 0u,
                                  (in.flags & HEX_STYLE_REC_IS_DECL) != 0u);
        if (!recs.push(arena, r)) return -HEX_ERR_OOM;
      }
    }
    if (ctx.check_oom()) return -HEX_ERR_OOM;

    // Preserve snapshot of all input recs for post-tidy polish
    AVec<StyleRec> all_input_recs{};
    if (!all_input_recs.reserve(arena, recs.len)) return -HEX_ERR_OOM;
    for (uint32_t i = 0u; i < recs.len; ++i) all_input_recs.push(arena, recs[i]);

    // Find signature
    int32_t sig_idx = find_signature(recs, 0u, recs.len);
    if (sig_idx < 0) return 0;
    uint32_t usig = static_cast<uint32_t>(sig_idx);

    // Normalize K&R-style `type fn(args) {` into separate signature + `{`
    if (recs[usig].code.ends_with_c("{") && !recs[usig].code.ends_with_c(";{")) {
      StyleRec raw_sig = recs[usig];
      StyleRec split_sig = raw_sig;
      split_sig.code = raw_sig.code.slice(0u, raw_sig.code.n - 1u).trim();
      StyleRec split_open = ctx.make_rec(raw_sig.src_idx, raw_sig.indent, str_c("{"),
                                         0u, 0u, {nullptr, 0u}, HEX_STYLE_KIND_STMT,
                                         false, true, false);
      AVec<StyleRec> norm{};
      if (!norm.reserve(arena, recs.len + 1u)) return -HEX_ERR_OOM;
      for (uint32_t i = 0u; i < usig; ++i) norm.push(arena, recs[i]);
      norm.push(arena, split_sig);
      norm.push(arena, split_open);
      for (uint32_t i = usig + 1u; i < recs.len; ++i) norm.push(arena, recs[i]);
      recs = norm;
    }

    // Locate opening `{` and matching closing `}`
    uint32_t open_idx = usig + 1u;
    while (open_idx < recs.len && recs[open_idx].blank()) ++open_idx;
    if (open_idx >= recs.len) return 0;

    int32_t close_idx = -1;
    for (int32_t i = static_cast<int32_t>(recs.len) - 1; i > static_cast<int32_t>(open_idx); --i) {
      const StyleRec& ri = recs[static_cast<uint32_t>(i)];
      if (!ri.blank() && ri.code.eq_c("}") && ri.indent == recs[usig].indent) {
        close_idx = i;
        break;
      }
    }
    if (close_idx < 0) return 0;
    uint32_t uclose = static_cast<uint32_t>(close_idx);

    sig = parse_signature(arena, recs[usig].code);
    if (!sig.valid) return 0;

    // Strip redundant `((uint64)(uintptr_t)arg)` wrapper in signature
    if (recs[usig].code.find_c("(uintptr_t)") >= 0) {
      recs[usig].code = strip_uintptr_wrap(arena, recs[usig].code, {nullptr, 0u});
    }

    // Prelude filtering (`hideCompilePrelude`)
    for (uint32_t i = 0u; i < usig; ++i) {
      if (!ctx.reexecutable() && ctx.opt_hide_prelude()) {
        if (recs[i].blank() || is_compile_prelude(recs[i].code, recs[i].cmt)) continue;
      }
      if (!prelude.push(arena, recs[i])) return -HEX_ERR_OOM;
    }
    if (!ctx.reexecutable() && ctx.opt_hide_prelude() && prelude.len > 0u) {
      StyleRec pb = prelude[prelude.len - 1u];
      pb.src_idx = -1;
      pb.code = {nullptr, 0u};
      pb.cmt = {nullptr, 0u};
      pb.lit_start = 0u;
      pb.lit_count = 0u;
      pb.kind = HEX_STYLE_KIND_BLANK;
      pb.flags = 1u;  // blank
      pb.rec_id = ctx.next_rec_id++;
      if (!prelude.push(arena, pb)) return -HEX_ERR_OOM;
    }

    sig_rec = recs[usig];
    sig_rec.kind = HEX_STYLE_KIND_SIG;
    open_rec = recs[open_idx];
    close_rec = recs[uclose];

    for (uint32_t i = open_idx + 1u; i < uclose; ++i) {
      if (!body.push(arena, recs[i])) return -HEX_ERR_OOM;
    }
    for (uint32_t i = uclose + 1u; i < recs.len; ++i) {
      if (!tail.push(arena, recs[i])) return -HEX_ERR_OOM;
    }

    // Strip redundant `((uint64)(uintptr_t)pname)` wrappers in body for uint64 params
    for (uint32_t pi = 0u; pi < sig.params.items.len; ++pi) {
      Str pname = sig.params.items[pi].key;
      Str ptype = sig.params.items[pi].val;
      if (!is_uint64_param_type(ptype)) continue;
      for (uint32_t i = 0u; i < body.len; ++i) {
        if (!body[i].blank() && body[i].code.find_c("(uintptr_t)") >= 0 && body[i].code.has_word(pname)) {
          body[i].code = strip_uintptr_wrap(arena, body[i].code, pname);
        }
      }
    }

    ctx.body_indent = sig_rec.indent + 1;

    // 2. expand_one_liners x2 -> split_declarations -> rewrite_neon
    {
      AVec<StyleRec> tmp1{}, tmp2{};
      if (!expand_one_liners(ctx, body, tmp1)) return -HEX_ERR_OOM;
      if (!expand_one_liners(ctx, tmp1, tmp2)) return -HEX_ERR_OOM;
      body = tmp2;
    }
    if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                               all_input_recs, sig, renamed_float_names)) {
      return -HEX_ERR_OOM;
    }
    refresh_decl_flags(body, ctx.body_indent);
    {
      AVec<StyleRec> split_out{};
      if (!split_declarations(ctx, body, split_out)) return -HEX_ERR_OOM;
      body = split_out;
    }
    refresh_decl_flags(body, ctx.body_indent);

    if (!ctx.reexecutable()) {
      AVec<StyleRec> expanded{};
      if (!expanded.reserve(arena, body.len)) return -HEX_ERR_OOM;
      for (uint32_t i = 0u; i < body.len; ++i) {
        const StyleRec& r = body[i];
        if (!r.blank() && r.code.starts_with_c("{")) {
          Str neon = rewrite_neon(ctx, r.code);
          if (ctx.check_oom()) return -HEX_ERR_OOM;
          if (neon.n > 0u && !neon.eq(r.code)) {
            uint32_t pos = 0u;
            uint32_t part = 0u;
            while (pos <= neon.n) {
              int32_t nl = neon.find_char('\n', pos);
              uint32_t end = (nl >= 0) ? static_cast<uint32_t>(nl) : neon.n;
              Str seg = neon.slice(pos, end).trim();
              if (seg.n > 0u) {
                StyleRec nr = ctx.make_rec(r.src_idx, r.indent, seg, r.lit_start, r.lit_count,
                                           part == 0u ? r.cmt : Str{nullptr, 0u},
                                           HEX_STYLE_KIND_STMT, false, false, false);
                if (!expanded.push(arena, nr)) return -HEX_ERR_OOM;
                part++;
              }
              if (nl < 0) break;
              pos = end + 1u;
            }
            continue;
          }
        }
        if (!expanded.push(arena, r)) return -HEX_ERR_OOM;
      }
      body = expanded;
    }

    if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                               all_input_recs, sig, renamed_float_names)) {
      return -HEX_ERR_OOM;
    }

    // #10197 C5-004 (tests/decompiler/part3-c5.test.mjs): retain the
    // switch (__hex_state) dispatcher in reexecutable C to avoid goto
    // expansion. The independent loop pass is available in both modes.
    if (!ctx.reexecutable() && ctx.opt_structure()) {
      if (call_stage_structure_sm(ctx, sig, body)) {
        AVec<StyleRec> tmp{};
        if (!expand_one_liners(ctx, body, tmp)) return -HEX_ERR_OOM;
        body = tmp;
      }
      if (ctx.check_oom()) return -HEX_ERR_OOM;
    }
    if (ctx.opt_structure() && !ctx.over_budget(body.len)) {
      if (call_stage_structure_loops(ctx, sig, body)) {
        AVec<StyleRec> tmp{};
        if (!expand_one_liners(ctx, body, tmp)) return -HEX_ERR_OOM;
        body = tmp;
      }
      if (ctx.check_oom()) return -HEX_ERR_OOM;
    }
    if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                               all_input_recs, sig, renamed_float_names)) {
      return -HEX_ERR_OOM;
    }

    // 4. Frame stages: dropStackProtector (also enabled in reexecutable mode) + post-drop structureLoops + promoteStackSlots + post-promote structureLoops
    if (ctx.opt_promote_frame()) {
      refresh_decl_flags(body, ctx.body_indent);
      bool frame_dropped = call_stage_frame_drop(ctx, body);
      if (ctx.check_oom()) return -HEX_ERR_OOM;
      if (frame_dropped && ctx.opt_structure() && body.len <= 2000u && !ctx.over_budget(body.len)) {
        if (call_stage_structure_loops(ctx, sig, body)) {
          AVec<StyleRec> tmp{};
          if (!expand_one_liners(ctx, body, tmp)) return -HEX_ERR_OOM;
          body = tmp;
        }
        if (ctx.check_oom()) return -HEX_ERR_OOM;
        refresh_decl_flags(body, ctx.body_indent);
      }
      bool frame_promoted = call_stage_frame_promote(ctx, body);
      if (ctx.check_oom()) return -HEX_ERR_OOM;
      if (frame_promoted && ctx.opt_structure() && body.len <= 2000u &&
          body_has_goto_and_label(body) && !ctx.over_budget(body.len)) {
        if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                                   all_input_recs, sig, renamed_float_names)) {
          return -HEX_ERR_OOM;
        }
        if (call_stage_structure_loops(ctx, sig, body)) {
          AVec<StyleRec> tmp{};
          if (!expand_one_liners(ctx, body, tmp)) return -HEX_ERR_OOM;
          body = tmp;
        }
        if (ctx.check_oom()) return -HEX_ERR_OOM;
        refresh_decl_flags(body, ctx.body_indent);
      }
    }
    if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                               all_input_recs, sig, renamed_float_names)) {
      return -HEX_ERR_OOM;
    }

    // 5. Condition flag folding
    {
      uint32_t temp_no = 9000u;
      fold_condition_flags(ctx, body, temp_no);
      if (ctx.check_oom()) return -HEX_ERR_OOM;
      compact_live_body(ctx, body);
      refresh_decl_flags(body, ctx.body_indent);
    }

    if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                               all_input_recs, sig, renamed_float_names)) {
      return -HEX_ERR_OOM;
    }

    // 6. Pre-tidy optimization (decls, types, webs, copy/const prop, dead elim, rename)
    run_pre_tidy_optimization(ctx, sig_rec, sig, body, prelude, renamed_float_names);
    if (ctx.check_oom()) return -HEX_ERR_OOM;
    if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                               all_input_recs, sig, renamed_float_names)) {
      return -HEX_ERR_OOM;
    }

    // 7. Stage: tidyExpressions
    if (ctx.opt_tidy_expr() && !ctx.over_budget(body.len)) {
      bool tidy_changed = call_stage_expr_tidy(ctx, sig_rec, open_rec, close_rec, body);
      if (ctx.check_oom()) return -HEX_ERR_OOM;
      if (tidy_changed) {
        SigInfo reparsed = parse_signature(arena, sig_rec.code);
        if (ctx.check_oom()) return -HEX_ERR_OOM;
        if (reparsed.valid) sig = reparsed;
      }
    }
    if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                               all_input_recs, sig, renamed_float_names)) {
      return -HEX_ERR_OOM;
    }

    // 7b. Post-tidy structureLoops: fold newly exposed return epilogues / if-chains / switch-loops
    if (ctx.opt_structure() && body.len <= 2000u &&
        body_has_goto_and_label(body) && !ctx.over_budget(body.len)) {
      if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                                 all_input_recs, sig, renamed_float_names)) {
        return -HEX_ERR_OOM;
      }
      if (call_stage_structure_loops(ctx, sig, body)) {
        AVec<StyleRec> tmp{};
        if (!expand_one_liners(ctx, body, tmp)) return -HEX_ERR_OOM;
        body = tmp;
      }
      if (ctx.check_oom()) return -HEX_ERR_OOM;
      refresh_decl_flags(body, ctx.body_indent);
      if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                                 all_input_recs, sig, renamed_float_names)) {
        return -HEX_ERR_OOM;
      }
    }

    // 8. Stage: rewritePointers
    if (!ctx.over_budget(body.len)) {
      bool ptr_changed = call_stage_pointers_rewrite(ctx, sig_rec, open_rec, close_rec, body);
      if (ctx.check_oom()) return -HEX_ERR_OOM;
      if (ptr_changed) {
        SigInfo reparsed = parse_signature(arena, sig_rec.code);
        if (ctx.check_oom()) return -HEX_ERR_OOM;
        if (reparsed.valid) sig = reparsed;
      }
    }
    if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                               all_input_recs, sig, renamed_float_names)) {
      return -HEX_ERR_OOM;
    }

    // 9. Post-tidy polish (forward subst, copy prop, final cast polish, while(1) rewrite)
    AVec<Str> pre_post_codes{};
    AVec<uint8_t> pre_post_flags{};
    if (ctx.reexecutable() && body.len <= 1500u && !ctx.over_budget(body.len)) {
      if (!pre_post_codes.reserve(arena, body.len) || !pre_post_flags.reserve(arena, body.len)) {
        return -HEX_ERR_OOM;
      }
      for (uint32_t bi = 0u; bi < body.len; ++bi) {
        pre_post_codes.push(arena, body[bi].code);
        pre_post_flags.push(arena, body[bi].flags);
      }
    }
    run_post_tidy_polish(ctx, all_input_recs, sig_rec, sig, body, renamed_float_names);
    if (ctx.check_oom()) return -HEX_ERR_OOM;

    // 9a. Round 13: Re-run rewritePointers (infer_structs disabled, typedefs preserved) + post-ptr cast cleanup
    if (ctx.reexecutable() && pre_post_codes.len > 0u && body.len <= 1500u && !ctx.over_budget(body.len)) {
      bool post_tidy_changed = (body.len != pre_post_codes.len);
      if (!post_tidy_changed) {
        for (uint32_t bi = 0u; bi < body.len; ++bi) {
          if (body[bi].flags != pre_post_flags[bi] || !body[bi].code.eq(pre_post_codes[bi])) {
            post_tidy_changed = true;
            break;
          }
        }
      }
      if (post_tidy_changed) {
        if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                                   all_input_recs, sig, renamed_float_names)) {
          return -HEX_ERR_OOM;
        }
        bool ptr2_changed = call_stage_pointers_rewrite(ctx, sig_rec, open_rec, close_rec, body, false);
        if (ctx.check_oom()) return -HEX_ERR_OOM;
        if (ptr2_changed) {
          SigInfo reparsed = parse_signature(arena, sig_rec.code);
          if (ctx.check_oom()) return -HEX_ERR_OOM;
          if (reparsed.valid) sig = reparsed;
          run_post_ptr_cast_cleanup(ctx, all_input_recs, sig_rec, sig, body, renamed_float_names);
          if (ctx.check_oom()) return -HEX_ERR_OOM;
        }
      }
    }
    if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                               all_input_recs, sig, renamed_float_names)) {
      return -HEX_ERR_OOM;
    }
    if (ctx.reexecutable() && !ctx.over_budget(body.len)) {
      run_post_alias_multi_ptr_cast(ctx, sig_rec, sig, body);
      if (ctx.check_oom()) return -HEX_ERR_OOM;
    }
    if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                               all_input_recs, sig, renamed_float_names)) {
      return -HEX_ERR_OOM;
    }

    // 9b. P5-3 NEON 0-clear / uniform-byte constant store coalescing & P5-1 final paren cleanup
    if (!ctx.over_budget(body.len)) {
      coalesce_const_mem_stores(ctx, sig, body);
      if (ctx.check_oom()) return -HEX_ERR_OOM;
      if (ctx.reexecutable()) {
        strip_redundant_parens_post(ctx, body);
        if (ctx.check_oom()) return -HEX_ERR_OOM;
      }
    }
    if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                               all_input_recs, sig, renamed_float_names)) {
      return -HEX_ERR_OOM;
    }

    // Match JS `let out = live()` (!removed && !blank) before annotateNames / post-names ctrl / layout,
    // while keeping pre-filter body.len for overBudget() accounting.
    raw_body_len = body.len;
    compact_live_nonblank_body(ctx, body);

    // Evaluate deterministic work budget before annotateNames (no hard line gate).
    bool over_names = ctx.over_budget(raw_body_len);

    // Auto-chain POST_NAMES in-WASM when annotateNames would be skipped anyway
    if (!do_post && (args->opt_flags & HEX_STYLE_OPT_CAN_SKIP_NAMES) != 0u) {
      if (over_names) {
        do_post = true;
      }
    }
  } else {
    // Pure PHASE_POST_NAMES continuation from premasked records
    if (args->in_sig_idx < 0 || args->in_open_idx <= args->in_sig_idx ||
        args->in_close_idx <= args->in_open_idx ||
        static_cast<uint32_t>(args->in_close_idx) >= args->rec_count) {
      return -HEX_ERR_INVALID_ARG;
    }
    uint32_t usig = static_cast<uint32_t>(args->in_sig_idx);
    uint32_t uopen = static_cast<uint32_t>(args->in_open_idx);
    uint32_t uclose = static_cast<uint32_t>(args->in_close_idx);

    auto load_rec = [&](uint32_t i) -> StyleRec {
      const HexStyleInRec& in = args->recs[i];
      Str code{args->text_buf + in.code_off, in.code_len};
      Str cmt = in.cmt_len > 0u ? Str{args->text_buf + in.cmt_off, in.cmt_len} : Str{nullptr, 0u};
      uint32_t lstart = ctx.lits_pool.len;
      for (uint16_t k = 0u; k < in.lit_count; ++k) {
        const HexStyleLitSpan& sp = args->lit_spans[in.lit_start + k];
        if (!ctx.lits_pool.push(arena, {args->lits_buf + sp.off, sp.len})) {
          ctx.oom = true;
          break;
        }
      }
      return ctx.make_rec(static_cast<int32_t>(i), in.indent, code, lstart, in.lit_count,
                          cmt, in.kind,
                          (in.flags & HEX_STYLE_REC_BLANK) != 0u,
                          (in.flags & HEX_STYLE_REC_SYNTHETIC) != 0u,
                          (in.flags & HEX_STYLE_REC_IS_DECL) != 0u);
    };

    for (uint32_t i = 0u; i < usig; ++i) {
      if (!prelude.push(arena, load_rec(i))) return -HEX_ERR_OOM;
    }
    sig_rec = load_rec(usig);
    open_rec = load_rec(uopen);
    for (uint32_t i = uopen + 1u; i < uclose; ++i) {
      if (!body.push(arena, load_rec(i))) return -HEX_ERR_OOM;
    }
    close_rec = load_rec(uclose);
    for (uint32_t i = uclose + 1u; i < args->rec_count; ++i) {
      if (!tail.push(arena, load_rec(i))) return -HEX_ERR_OOM;
    }
    if (ctx.check_oom()) return -HEX_ERR_OOM;

    sig = parse_signature(arena, sig_rec.code);
    if ((args->opt_flags & HEX_STYLE_OPT_HAS_BODY_INDENT) == 0u) {
      ctx.body_indent = sig_rec.indent + 1;
    }

    // Parse newline-separated float_names_buf
    if (args->float_names_len > 0u && args->float_names_buf) {
      Str fbuf{args->float_names_buf, args->float_names_len};
      uint32_t pos = 0u;
      while (pos < fbuf.n) {
        int32_t nl = fbuf.find_char('\n', pos);
        uint32_t end = (nl >= 0) ? static_cast<uint32_t>(nl) : fbuf.n;
        Str name = fbuf.slice(pos, end).trim();
        if (name.n > 0u && !renamed_float_names.add(arena, name)) return -HEX_ERR_OOM;
        if (nl < 0) break;
        pos = end + 1u;
      }
    }
    raw_body_len = body.len;
    compact_live_nonblank_body(ctx, body);
  }

  // 10. PHASE_POST_NAMES: control-flow polish + polishLayout
  bool completed_all = false;
  if (do_post) {
    AVec<StyleRec> empty_all_in{};
    if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                               empty_all_in, sig, renamed_float_names)) {
      return -HEX_ERR_OOM;
    }
    run_post_names_ctrl(ctx, sig_rec, sig, body, renamed_float_names);
    if (ctx.check_oom()) return -HEX_ERR_OOM;

    if (!compact_doc_if_needed(ctx, prelude, sig_rec, open_rec, body, close_rec, tail,
                               empty_all_in, sig, renamed_float_names)) {
      return -HEX_ERR_OOM;
    }
    if (!ctx.over_budget(raw_body_len)) {
      call_stage_layout_polish(ctx, sig_rec, open_rec, close_rec, body);
      if (ctx.check_oom()) return -HEX_ERR_OOM;
      compact_live_body(ctx, body);
    }
    completed_all = true;
  }

  // 11. Final assembly: [...prelude, sig_rec, open_rec, ...live(body), close_rec, ...tail]
  compact_live_body(ctx, body);
  uint32_t total_out = prelude.len + 3u + body.len + tail.len;
  if (total_out > args->out_recs_cap) return -HEX_ERR_OOM;

  int32_t out_sig_idx = static_cast<int32_t>(prelude.len);
  int32_t out_open_idx = static_cast<int32_t>(prelude.len + 1u);
  int32_t out_close_idx = static_cast<int32_t>(prelude.len + 2u + body.len);

  uint32_t out_idx = 0u;
  uint32_t str_pos = 0u;
  uint32_t lit_span_pos = 0u;
  uint32_t lits_buf_pos = 0u;

  auto emit_rec = [&](const StyleRec& r) -> bool {
    Str final_code = completed_all ? unmask_rec_code(ctx, r) : r.code;
    if (ctx.check_oom()) return false;

    uint32_t c_off = 0u, c_len = 0u;
    uint32_t m_off = 0u, m_len = 0u;
    if (!write_str_to_out(args, str_pos, final_code, c_off, c_len)) return false;
    if (!write_str_to_out(args, str_pos, r.cmt, m_off, m_len)) return false;

    uint32_t l_start = 0u;
    uint16_t l_cnt = 0u;
    if (!completed_all && r.lit_count > 0u) {
      if (!write_lits_to_out(args, ctx, r.lit_start, r.lit_count,
                             lit_span_pos, lits_buf_pos, l_start, l_cnt)) {
        return false;
      }
    }

    uint8_t oflags = 0u;
    if (r.blank()) oflags |= HEX_STYLE_REC_BLANK;
    if (r.synthetic()) oflags |= HEX_STYLE_REC_SYNTHETIC;
    if (r.is_decl()) oflags |= HEX_STYLE_REC_IS_DECL;

    HexStyleOutRec& o = args->out_recs[out_idx++];
    o.src_idx = r.src_idx;
    o.indent = r.indent;
    o.code_off = c_off;
    o.code_len = c_len;
    o.cmt_off = m_off;
    o.cmt_len = m_len;
    o.lit_start = l_start;
    o.lit_count = l_cnt;
    o.kind = r.kind;
    o.flags = oflags;
    return true;
  };

  for (uint32_t i = 0u; i < prelude.len; ++i) {
    if (!emit_rec(prelude[i])) return -HEX_ERR_OOM;
  }
  if (!emit_rec(sig_rec)) return -HEX_ERR_OOM;
  if (!emit_rec(open_rec)) return -HEX_ERR_OOM;
  for (uint32_t i = 0u; i < body.len; ++i) {
    if (!emit_rec(body[i])) return -HEX_ERR_OOM;
  }
  if (!emit_rec(close_rec)) return -HEX_ERR_OOM;
  for (uint32_t i = 0u; i < tail.len; ++i) {
    if (!emit_rec(tail[i])) return -HEX_ERR_OOM;
  }

  // Serialize renamed_float_names for POST_NAMES continuation when PRE_NAMES paused before names
  uint32_t fn_off = 0u;
  uint32_t fn_len = 0u;
  if (!completed_all && renamed_float_names.items.len > 0u) {
    StrBuf fnb{};
    for (uint32_t i = 0u; i < renamed_float_names.items.len; ++i) {
      if (i > 0u && !fnb.push_ch(arena, '\n')) return -HEX_ERR_OOM;
      if (!fnb.push_str(arena, renamed_float_names.items[i])) return -HEX_ERR_OOM;
    }
    if (!write_str_to_out(args, str_pos, fnb.view(), fn_off, fn_len)) return -HEX_ERR_OOM;
  }

  HexStyleOutMeta* meta = args->out_meta;
  meta->out_rec_count = out_idx;
  meta->out_str_len = str_pos;
  meta->out_lit_span_count = lit_span_pos;
  meta->out_lits_buf_len = lits_buf_pos;
  meta->out_work_used = ctx.work;
  meta->out_body_indent = ctx.body_indent;
  meta->out_sig_idx = out_sig_idx;
  meta->out_open_idx = out_open_idx;
  meta->out_close_idx = out_close_idx;
  meta->out_float_names_off = fn_off;
  meta->out_float_names_len = fn_len;
  meta->out_flags = (completed_all ? HEX_STYLE_OUT_COMPLETED_ALL : 0u) |
                    (ctx.work > ctx.work_limit ? HEX_STYLE_OUT_OVER_BUDGET : 0u);
  return 1;
}
