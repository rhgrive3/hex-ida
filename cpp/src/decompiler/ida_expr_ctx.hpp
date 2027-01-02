#ifndef HEX_IDA_EXPR_CTX_HPP
#define HEX_IDA_EXPR_CTX_HPP

#include "ida_expr_ast.hpp"

namespace hex_expr {

enum NarrowMode : uint8_t {
  NM_NONE = 0,
  NM_FITS,
  NM_LOW,
  NM_FITS_SIGNED,
  NM_SIGN,
  NM_PTR,
};

struct VarInfo {
  Str        name = {nullptr, 0};
  Type       type = kUnknown;
  Type       live_type = kUnknown;
  bool       param = false;
  bool       is_volatile = false;
  int32_t    rec_idx = -1;
  Str        init_str = {nullptr, 0};
  bool       has_init = false;
  NarrowMode narrowed_mode = NM_NONE;
  Str        ptr_text = {nullptr, 0};
  int32_t    decl_item_idx = -1;
  int8_t     dead_init_cache = -1; // -1 unset, 0 false, 1 true
};

struct ArrayInfo {
  Str     name = {nullptr, 0};
  Str     elem_type = {nullptr, 0};
  Type    ptr_type = kUnknown;
  int32_t rec_idx = -1;
};

struct StmtItem {
  uint32_t rec_idx = 0u;
  Stmt     st;
  bool     touches_volatile = false;
  int32_t  decl_vid = -1;
};

struct UseEntry {
  uint32_t item_idx = 0u;
  uint32_t path_off = 0u;
  uint32_t path_len = 0u;
  uint8_t  part = 0u; // 0=main, 1=init, 2=cond, 3=step
};

struct EnvOverride {
  int32_t         single_vid = -1;
  Type            single_type = kUnknown;
  const uint8_t*  cand_mask = nullptr;
  Type            cand_type = kUnknown;
  int32_t         signed_array = -1;
};

struct ForLoopEntry {
  uint8_t  indent = 0u;
  uint32_t vid = 0u;
};

struct TidyCtx {
  VolatileArena& arena;
  AstPool        pool;
  const HexExprTidyArgs* args = nullptr;
  Str text_buf = {nullptr, 0};
  Str sig_code = {nullptr, 0};
  Type ret_type = kUnknown;
  Str self_name = {nullptr, 0};

  // Mutable working record views
  Str*     rec_code = nullptr;
  Str*     rec_cmt = nullptr;
  uint8_t* rec_indent = nullptr;
  uint8_t* rec_flags = nullptr;
  uint8_t* rec_dirty = nullptr; // HEX_EXPR_EF_*
  bool     sig_dirty = false;
  uint32_t rec_count = 0u;

  // Variables, params, arrays, globals
  AVec<VarInfo>   vars;
  AVec<uint32_t>  param_vids;
  AVec<ArrayInfo> arrays;
  uint8_t*        is_array_decl_rec = nullptr;
  int32_t*        decl_vid_of_rec = nullptr;
  int32_t*        item_idx_of_rec = nullptr;

  AVec<StmtItem>  items;
  BitSet          opaque;
  BitSet          opaque_ptr;
  BitSet          addr_taken;

  // Uses CSR per variable
  AVec<uint32_t>  path_nodes;
  AVec<UseEntry>  all_uses;
  uint32_t*       use_head = nullptr; // linked list per var
  uint32_t*       use_next = nullptr;
  uint8_t*        var_has_non_lhs = nullptr;

  // Flow state (Pass 2)
  BitSet          global_u32;
  BitSet          global_i32;
  BitSet          cur_u32;
  BitSet          cur_i32;
  BitSet          zero_vars;
  AVec<ForLoopEntry> active_for_loops;

  uint32_t changed = 0u;
  uint32_t array_promoted = 0u;
  bool     reexecutable = false;
  uint32_t cur_rec_idx = 0u;

  TidyCtx(VolatileArena& a, const HexExprTidyArgs* ag)
      : arena(a), pool(a), args(ag), text_buf{ag->text_buf, ag->text_buf_len},
        reexecutable((ag->opt_flags & HEX_EXPR_OPT_REEXECUTABLE) != 0u) {}

  Str resolve_hexlit(uint32_t ri, Str id) const {
    if (!args || !args->lit_text_buf || !args->lits || ri >= rec_count) return {nullptr, 0u};
    if (!is_hexlit_name(id)) return {nullptr, 0u};
    uint32_t idx_val = 0u;
    for (uint32_t p = 8u; p + 2u < id.n; ++p) {
      if (!is_digit(id.p[p])) return {nullptr, 0u};
      if (idx_val > 1000000u) return {nullptr, 0u};
      idx_val = idx_val * 10u + static_cast<uint32_t>(id.p[p] - '0');
    }
    const HexExprTidyRec& r = args->recs[ri];
    if (idx_val >= r.lit_count) return {nullptr, 0u};
    if (r.lit_start > args->lit_count || idx_val >= args->lit_count - r.lit_start) return {nullptr, 0u};
    const HexExprSpan& sp = args->lits[r.lit_start + idx_val];
    if (sp.off > args->lit_text_len || sp.len > args->lit_text_len - sp.off) return {nullptr, 0u};
    return {args->lit_text_buf + sp.off, sp.len};
  }

  int32_t find_var(Str name) const {
    for (uint32_t i = 0u; i < vars.len; ++i) {
      if (vars[i].name.eq(name)) return static_cast<int32_t>(i);
    }
    return -1;
  }

  int32_t find_array(Str name) const {
    for (uint32_t i = 0u; i < arrays.len; ++i) {
      if (arrays[i].name.eq(name)) return static_cast<int32_t>(i);
    }
    return -1;
  }

  Str find_global_type_str(Str name) const {
    for (uint32_t i = 0u; i < args->global_count; ++i) {
      Str k = text_buf.slice(args->globals[i].key_off, args->globals[i].key_off + args->globals[i].key_len);
      if (k.eq(name)) {
        return text_buf.slice(args->globals[i].val_off, args->globals[i].val_off + args->globals[i].val_len);
      }
    }
    return {nullptr, 0u};
  }

  static bool is_var_cb(void* ctx, Str name) {
    return static_cast<const TidyCtx*>(ctx)->find_var(name) >= 0;
  }

  Type env_get(uint32_t vid, const EnvOverride* ov, bool use_base = false) const {
    if (ov) {
      if (ov->single_vid >= 0 && static_cast<uint32_t>(ov->single_vid) == vid) return ov->single_type;
      if (ov->cand_mask && ov->cand_mask[vid]) return ov->cand_type;
    }
    return use_base ? vars[vid].type : vars[vid].live_type;
  }

  // `onlyLow32ReadInBlock(code, name)` (ida-expr.js L569-587)
  static bool only_low32_read_in_block(Str code, Str name) {
    if (name.empty() || code.n < name.n) return false;
    bool hit = false;
    for (uint32_t i = 0u; i + name.n <= code.n; ++i) {
      if (code.p[i] == name.p[0] && bytes_eq(code.p + i, name.p, name.n)) {
        bool lb = (i == 0u || !is_word(code.p[i - 1u]));
        bool rb = (i + name.n == code.n || !is_word(code.p[i + name.n]));
        if (!lb || !rb) continue;
        hit = true;
        // Must be immediately preceded by `(unsigned int)\s*`
        uint32_t b = i;
        while (b > 0u && is_ws(code.p[b - 1u])) --b;
        static constexpr char kUInt[] = "(unsigned int)";
        if (b < 14u || !bytes_eq(code.p + (b - 14u), kUInt, 14u)) return false;
        // Must NOT be followed by assignment / ++ / -- / (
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

  // `typeOf(n, env)` (ida-expr.js L618-680)
  Type type_of(uint32_t nid, const EnvOverride* ov, bool use_base = false, uint32_t depth = 0u) {
    if (nid == kNoNode || depth > kMaxDepth) return kUnknown;
    const ExprNode& n = pool.nodes[nid];
    switch (n.kind) {
      case NK_NUM: return literal_type_str(n.text);
      case NK_FNUM: {
        const char suffix = n.text.n ? n.text.p[n.text.n - 1u] : '\0';
        // Long double's ABI width is not established by this formatter.
        if (suffix == 'l' || suffix == 'L') return kUnknown;
        return (suffix == 'f' || suffix == 'F') ? kF32 : kF64;
      }
      case NK_STR: return make_ptr_c("char");
      case NK_SIZEOF: return kU64;
      case NK_ID: {
        if (is_hexlit_name(n.text)) return make_ptr_c("char");
        int32_t vid = find_var(n.text);
        if (vid >= 0) return env_get(static_cast<uint32_t>(vid), ov, use_base);
        int32_t aid = find_array(n.text);
        if (aid >= 0) {
          if (ov && ov->signed_array == aid) return make_ptr_c("int");
          return arrays[static_cast<uint32_t>(aid)].ptr_type;
        }
        Str gt = find_global_type_str(n.text);
        if (!gt.empty()) return parse_type_arena(arena, gt);
        return kUnknown;
      }
      case NK_CAST: return parse_type_arena(arena, n.text);
      case NK_UN: {
        if (n.text.eq_c("!")) return kI32;
        Type t = type_of(n.a, ov, use_base, depth + 1u);
        if (n.text.eq_c("*")) return t.k == TK_PTR ? parse_type_arena(arena, t.str) : kUnknown;
        if (n.text.eq_c("&")) return make_ptr_c("?");
        if (n.text.eq_c("++") || n.text.eq_c("--")) return t;
        return is_int(t) ? promote(t) : (t.k == TK_FLOAT ? t : kUnknown);
      }
      case NK_POST: return type_of(n.a, ov, use_base, depth + 1u);
      case NK_BIN: {
        if (is_cmp_logic_op(n.text)) return kI32;
        Type a = type_of(n.a, ov, use_base, depth + 1u);
        if (n.text.eq_c("<<") || n.text.eq_c(">>")) return is_int(a) ? promote(a) : kUnknown;
        Type b = type_of(n.b, ov, use_base, depth + 1u);
        if ((n.text.eq_c("+") || n.text.eq_c("-")) && a.k == TK_PTR && is_int(b)) return a;
        if (n.text.eq_c("+") && is_int(a) && b.k == TK_PTR) return b;
        if (a.k == TK_FLOAT || b.k == TK_FLOAT) return ((a.k == TK_FLOAT && a.w == 64u) || (b.k == TK_FLOAT && b.w == 64u)) ? kF64 : kF32;
        return arith_type(a, b);
      }
      case NK_TERN: {
        Type ta = type_of(n.b, ov, use_base, depth + 1u);
        Type tb = type_of(n.c, ov, use_base, depth + 1u);
        if (ta.k == TK_PTR && tb.k == TK_PTR) return same_type(arena, ta, tb) ? ta : make_ptr_c("?");
        return arith_type(ta, tb);
      }
      case NK_ASG: return type_of(n.a, ov, use_base, depth + 1u);
      case NK_IDX: {
        Type t = type_of(n.a, ov, use_base, depth + 1u);
        return t.k == TK_PTR ? parse_type_arena(arena, t.str) : kUnknown;
      }
      case NK_CALL: {
        const ExprNode& fn = pool.nodes[n.a];
        if (fn.kind == NK_CAST) {
          // FN_PTR_RET_RE = /^(.+?)\s*\(\s*\*\s*\)\s*\(/
          int32_t pos = fn.text.find_c("(*)(");
          if (pos < 0) pos = fn.text.find_c("(*");
          if (pos > 0) return parse_type_arena(arena, fn.text.slice(0u, static_cast<uint32_t>(pos)).trim());
        }
        if (fn.kind != NK_ID || find_var(fn.text) >= 0) return kUnknown;
        HelperSig hs{};
        if (lookup_helper_sig(fn.text, &hs)) return hs.ret;
        if (!self_name.empty() && fn.text.eq(self_name)) return ret_type;
        if (is_neon_vec_call(fn.text)) return kU128;
        const hex_known_sigs::KnownSig* ks = hex_known_sigs::lookup(fn.text.p, fn.text.n);
        if (!ks) return kUnknown;
        if (ks->ret == hex_known_sigs::RET_INT) {
          return is_known_int_ret_call(fn.text) ? kI32 : kUnknown;
        }
        switch (ks->ret) {
          case hex_known_sigs::RET_LONG:   return kI64;
          case hex_known_sigs::RET_SIZE:   return kU64;
          case hex_known_sigs::RET_PTR:    return make_ptr_c("void");
          case hex_known_sigs::RET_FLOAT:  return kF32;
          case hex_known_sigs::RET_DOUBLE: return kF64;
          default: return kUnknown;
        }
      }
      default: return kUnknown;
    }
  }

  // `sinkWidth(it, env)` (ida-expr.js L696-704)
  uint8_t sink_width(uint32_t item_idx, const EnvOverride* ov) const {
    const StmtItem& it = items[item_idx];
    if (it.st.kind == SK_DECL && it.decl_vid >= 0) {
      Type t = env_get(static_cast<uint32_t>(it.decl_vid), ov);
      return is_int(t) ? t.w : 0u;
    }
    if (it.st.kind == SK_RETURN || it.st.kind == SK_CASE_RETURN) {
      return is_int(ret_type) ? ret_type.w : 0u;
    }
    return 0u;
  }

  // `isLhs(path)` (ida-expr.js L804-808)
  bool is_lhs(const uint32_t* path, uint32_t plen) const {
    if (plen < 2u) return false;
    const ExprNode& parent = pool.nodes[path[plen - 2u]];
    uint32_t node = path[plen - 1u];
    if (parent.kind == NK_ASG && parent.a == node) return true;
    if ((parent.kind == NK_UN || parent.kind == NK_POST) &&
        (parent.text.eq_c("++") || parent.text.eq_c("--"))) return true;
    return false;
  }

  // `cutWidth(path, k, env, it)` (ida-expr.js L759-783)
  uint8_t cut_width(const uint32_t* path, uint32_t k, const EnvOverride* ov, uint32_t item_idx) {
    for (int32_t j = static_cast<int32_t>(k); j >= 0; --j) {
      if (j == 0) return sink_width(item_idx, ov);
      const ExprNode& parent = pool.nodes[path[j - 1]];
      uint32_t node = path[j];
      if (parent.kind == NK_CAST) {
        Type t = parse_type_arena(arena, parent.text);
        return is_int(t) ? t.w : 0u;
      }
      if (parent.kind == NK_ASG && parent.b == node) {
        Type t = type_of(parent.a, ov);
        if (!is_int(t)) return 0u;
        return is_compound_mod_op(parent.text) ? t.w : 0u;
      }
      if (parent.kind == NK_BIN && parent.text.eq_c("<<") && parent.b == node) return 0u;
      if (parent.kind == NK_TERN && parent.a == node) return 0u;
      if (!(is_modular_node(pool, path[j - 1]) || parent.kind == NK_TERN)) return 0u;
    }
    return 0u;
  }

  // `fits32(e, env)` (ida-expr.js L912-938) & unified `fits_u32`
  template <typename IdPred>
  bool fits_u32_impl(uint32_t nid, const EnvOverride* ov, IdPred&& id_pred, uint32_t depth = 0u) {
    if (nid == kNoNode || depth > kMaxDepth) return false;
    const ExprNode& e = pool.nodes[nid];
    if (e.kind == NK_ID && id_pred(e.text)) return true;
    if (e.kind == NK_NUM) {
      NumVal nv = parse_num_val(e.text);
      return nv.valid && !nv.overflow_u64 && nv.val < (1ULL << 32);
    }
    if (e.kind == NK_BIN && e.text.eq_c("&")) {
      return fits_u32_impl(e.a, ov, id_pred, depth + 1u) || fits_u32_impl(e.b, ov, id_pred, depth + 1u);
    }
    if (e.kind == NK_BIN && e.text.eq_c(">>")) {
      Type lt = type_of(e.a, ov);
      if (is_int(lt) && !lt.s) {
        if (fits_u32_impl(e.a, ov, id_pred, depth + 1u)) return true;
        if (lt.w == 64u && pool.nodes[e.b].kind == NK_NUM) {
          NumVal rv = parse_num_val(pool.nodes[e.b].text);
          if (rv.valid && (rv.overflow_u64 || rv.val >= 32ULL)) return true;
        }
      }
    }
    if (e.kind == NK_BIN && e.text.eq_c("%")) {
      Type lt = type_of(e.a, ov);
      if (is_int(lt) && !lt.s) {
        if (pool.nodes[e.b].kind == NK_NUM) {
          NumVal rv = parse_num_val(pool.nodes[e.b].text);
          if (rv.valid && !rv.overflow_u64 && rv.val > 0ULL && rv.val <= (1ULL << 32)) return true;
        }
        if (fits_u32_impl(e.a, ov, id_pred, depth + 1u)) return true;
      }
    }
    if (e.kind == NK_BIN && e.text.eq_c("/") && fits_u32_impl(e.a, ov, id_pred, depth + 1u)) {
      Type lt = type_of(e.a, ov);
      return !lt.s;
    }
    if (e.kind == NK_BIN && (e.text.eq_c("|") || e.text.eq_c("^"))) {
      return fits_u32_impl(e.a, ov, id_pred, depth + 1u) && fits_u32_impl(e.b, ov, id_pred, depth + 1u);
    }
    if (e.kind == NK_TERN) {
      return fits_u32_impl(e.b, ov, id_pred, depth + 1u) && fits_u32_impl(e.c, ov, id_pred, depth + 1u);
    }
    if ((e.kind == NK_BIN && is_cmp_logic_op(e.text)) || (e.kind == NK_UN && e.text.eq_c("!"))) return true;
    Type t = type_of(nid, ov);
    return is_int(t) && !t.s && t.w <= 32u;
  }

  bool fits32(uint32_t nid, const EnvOverride* ov) {
    return fits_u32_impl(nid, ov, [](Str) { return false; });
  }

  bool fits_signed32(uint32_t nid, const EnvOverride* ov, uint32_t depth = 0u) {
    if (nid == kNoNode || depth > kMaxDepth) return false;
    const ExprNode& e = pool.nodes[nid];
    if (e.kind == NK_NUM) {
      NumVal nv = parse_num_val(e.text);
      return nv.valid && !nv.overflow_u64 && nv.val < (1ULL << 31);
    }
    if (e.kind == NK_UN && e.text.eq_c("-") && pool.nodes[e.a].kind == NK_NUM) {
      NumVal nv = parse_num_val(pool.nodes[e.a].text);
      return nv.valid && !nv.overflow_u64 && nv.val <= (1ULL << 31);
    }
    if (e.kind == NK_TERN) {
      return fits_signed32(e.b, ov, depth + 1u) && fits_signed32(e.c, ov, depth + 1u);
    }
    if ((e.kind == NK_BIN && is_cmp_logic_op(e.text)) || (e.kind == NK_UN && e.text.eq_c("!"))) return true;
    Type t = type_of(nid, ov);
    return is_int(t) && ((t.s && t.w <= 32u) || (!t.s && t.w < 32u));
  }

  // `deadInit(name)` (ida-expr.js L961-989)
  bool dead_init(uint32_t vid) {
    VarInfo& v = vars[vid];
    if (v.dead_init_cache >= 0) return v.dead_init_cache != 0;
    bool res = false;
    if (!v.param && v.has_init && v.rec_idx >= 0) {
      uint8_t base_indent = rec_indent[v.rec_idx];
      for (uint32_t k = static_cast<uint32_t>(v.rec_idx) + 1u; k < rec_count; ++k) {
        if ((rec_flags[k] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
        if (rec_indent[k] != base_indent) break;
        Str code = rec_code[k];
        // Break on if|while|for|do|switch|goto|return or label:
        uint32_t w0 = 0u;
        while (w0 < code.n && is_word(code.p[w0])) ++w0;
        Str kw = code.slice(0u, w0);
        if (kw.eq_c("if") || kw.eq_c("while") || kw.eq_c("for") || kw.eq_c("do") ||
            kw.eq_c("switch") || kw.eq_c("goto") || kw.eq_c("return")) break;
        if (w0 > 0u && w0 < code.n && is_ident_start(code.p[0]) && code.p[w0] == ':') break;
        int32_t iidx = item_idx_of_rec[k];
        if (iidx < 0) {
          if (code.has_word(v.name)) break;
          continue;
        }
        const StmtItem& it = items[static_cast<uint32_t>(iidx)];
        if (it.st.kind == SK_EXPR && it.st.e != kNoNode) {
          const ExprNode& en = pool.nodes[it.st.e];
          if (en.kind == NK_ASG && en.text.eq_c("=") &&
              pool.nodes[en.a].kind == NK_ID && pool.nodes[en.a].text.eq(v.name)) {
            res = !has_id_node(pool, en.b, v.name);
            break;
          }
        }
        if (it.st.e != kNoNode && has_id_node(pool, it.st.e, v.name)) break;
      }
    }
    v.dead_init_cache = res ? 1 : 0;
    return res;
  }

  // `readSafe(path, it, before, after, mode)` (ida-expr.js L810-911)
  bool read_safe(const uint32_t* path, uint32_t plen, uint32_t item_idx,
                 const EnvOverride* before, const EnvOverride* after, NarrowMode mode_in) {
    bool allow_fn_ptr = (mode_in == NM_FITS_SIGNED);
    NarrowMode mode = (mode_in == NM_FITS_SIGNED) ? NM_FITS : mode_in;
    for (int32_t j = static_cast<int32_t>(plen) - 2; j >= 0; --j) {
      uint32_t nid = path[j];
      uint32_t cid = path[j + 1];
      const ExprNode& node = pool.nodes[nid];
      if (node.kind == NK_CAST) {
        if (mode == NM_FITS) return true;
        Type t = parse_type_arena(arena, node.text);
        return is_int(t) && t.w <= 32u;
      }
      if (node.kind == NK_ASG) {
        if (node.a == cid) return false;
        Type t = type_of(node.a, mode == NM_LOW ? after : before);
        if (mode == NM_FITS) return is_int(t) || t.k == TK_PTR;
        return is_int(t) && t.w <= 32u &&
               !node.text.eq_c("/=") && !node.text.eq_c("%=") && !node.text.eq_c(">>=");
      }
      if (node.kind == NK_CALL) {
        if (node.a == cid) return false;
        const ExprNode& fn = pool.nodes[node.a];
        Str callee = (fn.kind == NK_ID) ? fn.text : Str{nullptr, 0u};
        if (mode == NM_LOW) {
          if (callee.eq_c("bit_extract") && node.c == 3u && pool.call_args[node.b] == cid) {
            const ExprNode& a1 = pool.nodes[pool.call_args[node.b + 1u]];
            const ExprNode& a2 = pool.nodes[pool.call_args[node.b + 2u]];
            if (a1.kind == NK_NUM && a2.kind == NK_NUM) {
              NumVal lv = parse_num_val(a1.text), wv = parse_num_val(a2.text);
              if (lv.valid && wv.valid && !lv.overflow_u64 && !wv.overflow_u64 &&
                  lv.val <= 32ULL && wv.val <= 32ULL && lv.val + wv.val <= 32ULL) {
                return true;
              }
            }
          }
          return false;
        }
        if (allow_fn_ptr && fn.kind == NK_CAST && fn.text.find_c("(*)(") >= 0) return true;
        return !callee.empty() && (!is_varargs_call(callee) || is_printf_varargs_call(callee)) &&
               find_var(callee) < 0;
      }
      if (node.kind == NK_IDX) return mode == NM_FITS && node.b == cid;
      if (node.kind == NK_UN && node.text.eq_c("!")) return mode == NM_FITS;
      if (node.kind == NK_BIN && (node.text.eq_c("&&") || node.text.eq_c("||"))) return mode == NM_FITS;

      if (node.kind == NK_BIN && node.text.eq_c("&") && mode == NM_LOW) {
        uint32_t other = (node.a == cid) ? node.b : node.a;
        if (pool.nodes[other].kind == NK_NUM) {
          NumVal mv = parse_num_val(pool.nodes[other].text);
          if (mv.valid && !mv.overflow_u64 && mv.val < (1ULL << 32)) {
            mode = NM_FITS;
            continue;
          }
        }
      }
      if (node.kind == NK_BIN && (node.text.eq_c("==") || node.text.eq_c("!=") ||
          node.text.eq_c("<") || node.text.eq_c(">") || node.text.eq_c("<=") || node.text.eq_c(">="))) {
        Type ob = arith_type(type_of(node.a, before), type_of(node.b, before));
        Type oa = arith_type(type_of(node.a, after), type_of(node.b, after));
        if (!is_int(ob) || !is_int(oa)) return false;
        if (mode == NM_LOW) return false;
        if (same_type(arena, ob, oa)) return true;
        if (!oa.s) {
          uint32_t other = (node.a == cid) ? node.b : node.a;
          Type ot = type_of(other, after);
          if (is_int(ot) && !ot.s) return true;
          if (pool.nodes[other].kind == NK_NUM) {
            NumVal ov = parse_num_val(pool.nodes[other].text);
            if (ov.valid && ov.suf.empty() && !ov.overflow_u64 && ov.val < (1ULL << 31)) return true;
          }
        }
        return false;
      }
      Type tb = type_of(nid, before);
      Type ta = type_of(nid, after);
      if (same_type(arena, tb, ta) && mode == NM_FITS) return true;
      if (is_modular_node(pool, nid) || (node.kind == NK_TERN && node.a != cid)) {
        if (node.kind == NK_BIN && node.text.eq_c("<<") && node.b == cid) return false;
        uint8_t cw = cut_width(path, static_cast<uint32_t>(j), before, item_idx);
        if (cw != 0u && cw <= 32u) return true;
        if (mode == NM_FITS) {
          if (node.kind == NK_BIN && (node.text.eq_c("&") || node.text.eq_c("|") || node.text.eq_c("^")) &&
              is_int(tb) && is_int(ta) && !tb.s && !ta.s) {
            uint32_t other = (node.a == cid) ? node.b : node.a;
            if (fits32(other, after)) continue;
          }
          return same_type(arena, tb, ta);
        }
        return false;
      }
      // Masked right shift `((x >> k) & mask)`
      if (node.kind == NK_BIN && node.text.eq_c(">>") && node.a == cid &&
          pool.nodes[node.b].kind == NK_NUM && j > 0) {
        const ExprNode& gp = pool.nodes[path[j - 1]];
        if (gp.kind == NK_BIN && gp.text.eq_c("&")) {
          uint32_t mnode = (gp.a == nid) ? gp.b : gp.a;
          if (pool.nodes[mnode].kind == NK_NUM) {
            NumVal kv = parse_num_val(pool.nodes[node.b].text);
            NumVal mv = parse_num_val(pool.nodes[mnode].text);
            if (kv.valid && mv.valid && !kv.overflow_u64 && !mv.overflow_u64 &&
                kv.val < 32ULL && mv.val < (1ULL << (32ULL - kv.val))) {
              // Result of ((x >> k) & mask) fits in 32 bits, but ancestors path[j-2..0]
              // (e.g. `<< 32`) must still be verified under NM_FITS!
              mode = NM_FITS;
              --j;
              continue;
            }
          }
        }
      }
      if (node.kind == NK_TERN && node.a == cid) return mode == NM_FITS;
      return mode == NM_FITS && same_type(arena, tb, ta);
    }
    const Stmt& st = items[item_idx].st;
    if (st.kind == SK_IF || st.kind == SK_WHILE || st.kind == SK_DOWHILE ||
        st.kind == SK_FOR || st.kind == SK_EXPR || st.kind == SK_CASE_EXPR) {
      return mode == NM_FITS;
    }
    if (st.kind == SK_RETURN || st.kind == SK_CASE_RETURN) {
      return mode == NM_FITS ? (is_int(ret_type) || ret_type.k == TK_PTR) : (is_int(ret_type) && ret_type.w <= 32u);
    }
    if (st.kind == SK_DECL && items[item_idx].decl_vid >= 0) {
      Type t = env_get(static_cast<uint32_t>(items[item_idx].decl_vid), before);
      return mode == NM_FITS ? (is_int(t) || t.k == TK_PTR) : (is_int(t) && t.w <= 32u);
    }
    return false;
  }

  void set_narrowed(uint32_t vid, const Type& t, NarrowMode m) {
    vars[vid].live_type = t;
    vars[vid].narrowed_mode = m;
  }

  // OUT-R7-001 (test_ida_output_native): uint64_t <<= 32 is defined,
  // but uint32_t <<= 32 is not. Share the same admission rule across
  // split live ranges, whole variables and mutual-copy candidates.
  bool can_narrow_assignment(const ExprNode& node) const {
    if (!node.text.eq_c("<<=")) return is_compound_mod_op(node.text);
    if (node.b == kNoNode || pool.nodes[node.b].kind != NK_NUM) return false;
    const NumVal count = parse_num_val(pool.nodes[node.b].text);
    return count.valid && !count.overflow_u64 && count.val < 32ULL;
  }

  // `tryNarrow(vid, type, mode)` (ida-expr.js L990-1026) — Guard 2 intact!
  bool try_narrow(uint32_t target_vid, const Type& t, NarrowMode mode) {
    const VarInfo& tv = vars[target_vid];
    if (opaque.has(target_vid) || addr_taken.has(target_vid)) return false;
    if (tv.param && (reexecutable || mode != NM_LOW)) return false;
    // GUARD 2 (L995): never vacuously narrow unused / write-only params or 'low' vars
    if ((mode == NM_LOW || tv.param) && !var_has_non_lhs[target_vid]) return false;

    EnvOverride after{static_cast<int32_t>(target_vid), t, nullptr, kUnknown};
    auto check_var = [&](uint32_t vid, NarrowMode m) -> bool {
      for (uint32_t ui = use_head[vid]; ui != kNoNode; ui = use_next[ui]) {
        const UseEntry& u = all_uses[ui];
        const uint32_t* p = path_nodes.data + u.path_off;
        if (is_lhs(p, u.path_len)) {
          const ExprNode& parent = pool.nodes[p[u.path_len - 2u]];
          if (m == NM_FITS) {
            if (!(parent.kind == NK_ASG && parent.text.eq_c("=") && u.path_len == 2u &&
                  fits32(parent.b, &after))) return false;
          } else {
            if (parent.kind == NK_ASG &&
                !can_narrow_assignment(parent)) return false;
          }
        } else {
          if (!read_safe(p, u.path_len, u.item_idx, nullptr, &after, m)) return false;
        }
      }
      if (m == NM_FITS && vid == target_vid && vars[vid].has_init && !dead_init(vid)) {
        if (vars[vid].decl_item_idx >= 0) {
          if (!fits32(items[static_cast<uint32_t>(vars[vid].decl_item_idx)].st.e, &after)) return false;
        } else {
          NumVal nv = parse_num_val(vars[vid].init_str);
          if (!nv.valid) return false;
        }
      }
      return true;
    };

    for (uint32_t i = 0u; i < vars.len; ++i) {
      if (vars[i].narrowed_mode != NM_NONE && i != target_vid) {
        if (!check_var(i, vars[i].narrowed_mode)) return false;
      }
    }
    if (!check_var(target_vid, mode)) return false;
    set_narrowed(target_vid, t, mode);
    return true;
  }

  // Forward declarations for tidy phases implemented in ida_expr_tidy.cpp
  bool init_and_parse();
  void run_narrowing_passes();
  void run_pass2_and_emit();
};

} // namespace hex_expr

#endif // HEX_IDA_EXPR_CTX_HPP
