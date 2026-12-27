#include "ida_expr_ctx.hpp"

namespace hex_expr {

namespace {

static bool is_cur_u32(const TidyCtx& c, uint32_t nid) {
  if (nid == kNoNode || c.pool.nodes[nid].kind != NK_ID) return false;
  int32_t vid = c.find_var(c.pool.nodes[nid].text);
  return vid >= 0 && (c.cur_u32.has(static_cast<uint32_t>(vid)) || c.global_u32.has(static_cast<uint32_t>(vid)));
}

static bool is_cur_i32(const TidyCtx& c, uint32_t nid) {
  if (nid == kNoNode || c.pool.nodes[nid].kind != NK_ID) return false;
  int32_t vid = c.find_var(c.pool.nodes[nid].text);
  return vid >= 0 && (c.cur_i32.has(static_cast<uint32_t>(vid)) || c.global_i32.has(static_cast<uint32_t>(vid)));
}

static bool is_zero_var(const TidyCtx& c, uint32_t nid) {
  if (nid == kNoNode || c.pool.nodes[nid].kind != NK_ID) return false;
  int32_t vid = c.find_var(c.pool.nodes[nid].text);
  return vid >= 0 && c.zero_vars.has(static_cast<uint32_t>(vid));
}

static bool fits32_now(TidyCtx& c, uint32_t nid) {
  return c.fits_u32_impl(nid, nullptr, [&](Str name) {
    int32_t vid = c.find_var(name);
    return vid >= 0 && (c.cur_u32.has(static_cast<uint32_t>(vid)) || c.global_u32.has(static_cast<uint32_t>(vid)));
  });
}

static bool fits_signed32_now(TidyCtx& c, uint32_t nid) {
  if (is_cur_i32(c, nid)) return true;
  return c.fits_signed32(nid, nullptr);
}

static bool has_atomic_call_node(const AstPool& pool, uint32_t nid, uint32_t depth = 0u) {
  if (nid == kNoNode || nid >= pool.nodes.len || depth > kMaxDepth) return false;
  const ExprNode& n = pool.nodes[nid];
  switch (n.kind) {
    case NK_CALL:
      if (n.a != kNoNode && pool.nodes[n.a].kind == NK_ID && is_atomic_builtin(pool.nodes[n.a].text)) {
        return true;
      }
      if (has_atomic_call_node(pool, n.a, depth + 1u)) return true;
      for (uint32_t k = 0u; k < n.c; ++k) {
        if (has_atomic_call_node(pool, pool.call_args[n.b + k], depth + 1u)) return true;
      }
      return false;
    case NK_CAST:
    case NK_UN:
    case NK_POST:
    case NK_MEM:
      return has_atomic_call_node(pool, n.a, depth + 1u);
    case NK_BIN:
    case NK_ASG:
    case NK_IDX:
      return has_atomic_call_node(pool, n.a, depth + 1u) || has_atomic_call_node(pool, n.b, depth + 1u);
    case NK_TERN:
      return has_atomic_call_node(pool, n.a, depth + 1u) ||
             has_atomic_call_node(pool, n.b, depth + 1u) ||
             has_atomic_call_node(pool, n.c, depth + 1u);
    default:
      return false;
  }
}

static bool is_sub_call(const TidyCtx& c, uint32_t nid) {
  if (nid == kNoNode) return false;
  const ExprNode& n = c.pool.nodes[nid];
  return n.kind == NK_CALL && n.a != kNoNode &&
         c.pool.nodes[n.a].kind == NK_ID && is_sub_call_name(c.pool.nodes[n.a].text);
}

static bool is_alloca_call(const TidyCtx& c, uint32_t nid) {
  if (nid == kNoNode) return false;
  const ExprNode& n = c.pool.nodes[nid];
  return n.kind == NK_CALL && n.a != kNoNode && c.pool.nodes[n.a].kind == NK_ID &&
         (c.pool.nodes[n.a].text.eq_c("__builtin_alloca") || c.pool.nodes[n.a].text.eq_c("alloca"));
}

static bool is_float_wrap(TidyCtx& c, uint32_t nid) {
  if (nid == kNoNode) return false;
  const ExprNode& n = c.pool.nodes[nid];
  return n.kind == NK_CAST && !is_int(c.type_of(n.a, nullptr));
}

static bool is_int_or_call_modular(TidyCtx& c, uint32_t nid, uint32_t depth = 0u) {
  if (nid == kNoNode || depth > kMaxDepth) return false;
  Type nt = c.type_of(nid, nullptr);
  if (is_int(nt)) return true;
  const ExprNode& n = c.pool.nodes[nid];
  if (nt.k == TK_UNKNOWN && n.kind == NK_CALL && !is_alloca_call(c, nid)) return true;
  if (n.kind == NK_BIN && is_modular_bin_op(n.text)) {
    return is_int_or_call_modular(c, n.a, depth + 1u) && is_int_or_call_modular(c, n.b, depth + 1u);
  }
  if (n.kind == NK_UN && (n.text.eq_c("-") || n.text.eq_c("~"))) {
    return is_int_or_call_modular(c, n.a, depth + 1u);
  }
  return false;
}

static bool is_ptr_int_type(Str t) {
  Str tr = t.trim();
  return tr.eq_c("uintptr_t") || tr.eq_c("intptr_t");
}

static bool is_uintptr_or_size(Str t) {
  Str tr = t.trim();
  return tr.eq_c("uintptr_t") || tr.eq_c("intptr_t") || tr.eq_c("size_t");
}

static bool is_uintptr_type(Str t) {
  return is_ptr_int_type(t);
}

static bool is_bool_expr(const TidyCtx& c, uint32_t nid) {
  if (nid == kNoNode) return false;
  const ExprNode& xn = c.pool.nodes[nid];
  return (xn.kind == NK_BIN && is_cmp_logic_op(xn.text)) || (xn.kind == NK_UN && xn.text.eq_c("!"));
}

static inline bool valid_node(const TidyCtx& c, uint32_t nid) {
  return !c.arena.oom && nid != kNoNode && nid < c.pool.nodes.len;
}

static uint32_t strip_bool_cond_cast(TidyCtx& c, uint32_t nid) {
  if (!valid_node(c, nid)) return nid;
  while (nid != kNoNode && c.pool.nodes[nid].kind == NK_CAST) {
    const ExprNode& n = c.pool.nodes[nid];
    if (c.reexecutable && is_ptr_int_type(n.text)) break;
    if (c.reexecutable && n.text.trim().eq_c("size_t")) break;
    Type t = parse_type_arena(c.arena, n.text);
    Type et = c.type_of(n.a, nullptr);
    if (is_int(t) && is_int(et) && t.w >= et.w) {
      nid = n.a;
      continue;
    }
    break;
  }
  return nid;
}

static bool same_value_cast(TidyCtx& c, uint32_t nid, uint8_t outer_w) {
  const ExprNode& n = c.pool.nodes[nid];
  Type t = parse_type_arena(c.arena, n.text);
  Type et = c.type_of(n.a, nullptr);
  // #10197 C5-005 (part3-c5.test.mjs): with no known destination,
  // (size_t)40ULL may be a variadic argument. Width alone cannot elide it.
  if (outer_w == 0u && n.text.trim().eq_c("size_t")) return false;
  if (c.reexecutable && is_uintptr_or_size(n.text)) return false;
  if (c.reexecutable && c.pool.nodes[n.a].kind == NK_CAST &&
      is_uintptr_type(c.pool.nodes[n.a].text) && !is_uintptr_type(n.text)) {
    if (is_int(t) && t.w == 64u && !t.s) return true;
    return false;
  }
  if (is_alloca_call(c, n.a)) return false;
  if (c.reexecutable && c.pool.nodes[n.a].kind == NK_CALL && is_int(t) && t.w <= 32u && t.s) return false;
  if (same_type(c.arena, t, et)) return true;
  if (t.k == TK_PTR && et.k == TK_PTR && et.str.eq(t.str)) return true;
  if (is_int(t) && t.w == 32u && t.s && is_int(et) && et.w < 32u) return true;
  if (is_int(t) && t.w == 32u && t.s && c.pool.nodes[n.a].kind == NK_NUM) {
    NumVal nv = parse_num_val(c.pool.nodes[n.a].text);
    if (nv.valid && !nv.overflow_u64 && nv.val > (1ULL << 31) && nv.val < (1ULL << 32)) return false;
  }
  if (is_int(t) && is_int(et) && outer_w != 0u && t.w >= outer_w && et.w >= outer_w) return true;
  if (is_int(t) && et.k == TK_UNKNOWN && c.pool.nodes[n.a].kind == NK_CALL &&
      !is_float_wrap(c, n.a) && outer_w != 0u && outer_w <= 32u && t.w >= outer_w) {
    return true;
  }
  return false;
}

static bool literal_cast_at_root(TidyCtx& c, uint32_t nid, uint8_t w) {
  if (nid == kNoNode || w == 0u) return false;
  const ExprNode& n = c.pool.nodes[nid];
  if (n.kind != NK_CAST || c.pool.nodes[n.a].kind != NK_NUM) return false;
  if (c.reexecutable && is_ptr_int_type(n.text)) return false;
  Type t = parse_type_arena(c.arena, n.text);
  if (!(is_int(t) && t.w >= w)) return false;
  NumVal nv = parse_num_val(c.pool.nodes[n.a].text);
  if (!nv.valid || nv.overflow_u64) return false;
  uint32_t bound = t.s ? (t.w - 1u) : t.w;
  uint32_t lim = (w < bound ? w : bound);
  if (lim == 0u) return false;
  --lim;
  return lim >= 64u ? true : (nv.val < (1ULL << lim));
}

static uint32_t strip_sink_cast(TidyCtx& c, uint32_t eid, const Type& target_type) {
  if (!valid_node(c, eid)) return eid;
  const ExprNode& e = c.pool.nodes[eid];
  if (e.kind == NK_TERN && is_int(target_type)) {
    auto strip_branch = [&](uint32_t bid, uint32_t oid) -> uint32_t {
      const ExprNode& b = c.pool.nodes[bid];
      if (b.kind != NK_CAST) return bid;
      Type ct = parse_type_arena(c.arena, b.text);
      Type bt = c.type_of(b.a, nullptr);
      Type ot = c.type_of(oid, nullptr);
      if (!is_int(ct) || !is_int(bt) || !is_int(ot) || is_float_wrap(c, b.a)) return bid;
      if (ct.w == target_type.w && same_type(c.arena, bt, ot) &&
          (target_type.w <= 32u || (target_type.w == 64u && ct.w == 64u))) {
        return b.a;
      }
      return bid;
    };
    uint32_t na = strip_branch(e.b, e.c);
    uint32_t nb = strip_branch(e.c, na);
    if (na != e.b || nb != e.c) return c.pool.make_tern(e.a, na, nb);
    return eid;
  }
  if (e.kind != NK_CAST) return eid;
  Type t = parse_type_arena(c.arena, e.text);
  Type et = c.type_of(e.a, nullptr);
  if (target_type.k == TK_PTR) {
    if (t.k == TK_PTR) {
      if (target_type.str.eq_c("void") && t.str.eq_c("void") && et.k == TK_PTR) return e.a;
      // #10197 C6-CAND-001 (tests/decompiler/part3-c5.test.mjs): even
      // in display mode, returning int * as _DWORD * requires the cast.
      if (!target_type.str.eq_c("fn") && same_type(c.arena, t, target_type) &&
          ((et.k == TK_PTR && (same_type(c.arena, et, target_type) ||
                               et.str.eq_c("void") || target_type.str.eq_c("void"))) ||
           (c.pool.nodes[e.a].kind == NK_NUM && is_zero_lit(c.pool.nodes[e.a].text)))) {
        return e.a;
      }
    }
    if (is_ptr_int_type(e.text) && et.k == TK_PTR && !target_type.str.eq_c("fn") &&
        (same_type(c.arena, et, target_type) || et.str.eq_c("void") || target_type.str.eq_c("void"))) {
      return e.a;
    }
    return eid;
  }
  if (target_type.k == TK_FLOAT) {
    if (t.k == TK_FLOAT && same_type(c.arena, t, target_type) && et.k == TK_FLOAT) return e.a;
    return eid;
  }
  if (!is_int(target_type) || is_float_wrap(c, e.a)) return eid;
  if (is_alloca_call(c, e.a)) return eid;
  if (c.reexecutable && (is_uintptr_or_size(e.text) ||
      (c.pool.nodes[e.a].kind == NK_CAST && is_uintptr_type(c.pool.nodes[e.a].text)))) return eid;
  if (is_int(t) && is_bool_expr(c, e.a)) return e.a;
  if (c.reexecutable && c.pool.nodes[e.a].kind == NK_CALL && target_type.w <= 32u && target_type.s) return eid;
  if (is_int(t) && t.w == 32u && t.s && c.pool.nodes[e.a].kind == NK_NUM) {
    NumVal nv = parse_num_val(c.pool.nodes[e.a].text);
    if (nv.valid && !nv.overflow_u64 && nv.val > (1ULL << 31) && nv.val < (1ULL << 32)) return eid;
  }
  if (is_int(t) && t.w >= target_type.w) {
    if (target_type.w <= 32u) {
      if (is_int(et) ||
          (et.k == TK_UNKNOWN &&
           ((c.pool.nodes[e.a].kind == NK_CALL && (same_type(c.arena, t, target_type) || is_sub_call(c, e.a))) ||
            ((same_type(c.arena, t, target_type) || t.w == target_type.w) && is_int_or_call_modular(c, e.a))))) {
        return e.a;
      }
    } else if (target_type.w == 64u && t.w == 64u) {
      if ((is_int(et) && (et.w == 64u || same_type(c.arena, t, target_type))) ||
          (et.k == TK_UNKNOWN && c.pool.nodes[e.a].kind == NK_CALL &&
           (same_type(c.arena, t, target_type) || is_sub_call(c, e.a)))) {
        return e.a;
      }
    }
  }
  if (is_int(t) && t.w == 32u && !t.s && target_type.w >= 32u && fits32_now(c, e.a)) return e.a;
  return eid;
}

static uint32_t literal_cast_to_suffix(TidyCtx& c, uint32_t nid) {
  if (!valid_node(c, nid)) return nid;
  const ExprNode& n = c.pool.nodes[nid];
  if (n.kind != NK_CAST) return nid;
  // #10197 C5-005 (tests/decompiler/part3-c5.test.mjs): printf("%zu",
  // (size_t)40) needs size_t. A ULL suffix can have the same width but
  // a different variadic type, e.g. unsigned long on LP64.
  if (n.text.trim().eq_c("size_t")) return nid;
  if (c.reexecutable && is_ptr_int_type(n.text)) return nid;
  Type t = parse_type_arena(c.arena, n.text);
  const ExprNode& inner = c.pool.nodes[n.a];
  if (inner.kind == NK_FNUM && t.k == TK_FLOAT && inner.text.n > 0u) {
    char last = inner.text.p[inner.text.n - 1u];
    if (last != 'f' && last != 'F' && last != 'l' && last != 'L') {
      if (t.w == 64u) return n.a;
      if (t.w == 32u && parse_f64_exact_f32(inner.text)) {
        StrBuf sb;
        sb.push_str(c.arena, inner.text);
        sb.push_ch(c.arena, 'f');
        return c.pool.make_fnum(sb.view());
      }
    }
  }
  if (inner.kind == NK_UN && inner.text.eq_c("-") && c.pool.nodes[inner.a].kind == NK_NUM && is_int(t) && t.s) {
    NumVal nv = parse_num_val(c.pool.nodes[inner.a].text);
    if (nv.valid && !nv.overflow_u64) {
      if (t.w == 32u && nv.val < (1ULL << 31)) {
        return c.pool.make_un(str_c("-"), c.pool.make_num(nv.raw));
      }
      if (t.w == 64u && nv.val < (1ULL << 63)) {
        StrBuf sb;
        sb.push_str(c.arena, nv.raw);
        sb.push_c(c.arena, "LL");
        return c.pool.make_un(str_c("-"), c.pool.make_num(sb.view()));
      }
    }
  }
  uint32_t num_id = n.a;
  if (inner.kind == NK_BIN && c.pool.nodes[inner.a].kind == NK_NUM && c.pool.nodes[inner.b].kind == NK_NUM) {
    NumVal lv = parse_num_val(c.pool.nodes[inner.a].text);
    NumVal rv = parse_num_val(c.pool.nodes[inner.b].text);
    if (lv.valid && rv.valid && lv.suf.empty() && rv.suf.empty() &&
        !lv.overflow_u64 && !rv.overflow_u64 && lv.val < (1ULL << 31) && rv.val < (1ULL << 31)) {
      bool ok = false;
      uint64_t folded = 0ULL;
      if (inner.text.eq_c("+")) { folded = lv.val + rv.val; ok = true; }
      else if (inner.text.eq_c("-") && lv.val >= rv.val) { folded = lv.val - rv.val; ok = true; }
      else if (inner.text.eq_c("*")) { folded = lv.val * rv.val; ok = true; }
      if (ok && folded < (1ULL << 31)) {
        StrBuf sb;
        sb.push_u64(c.arena, folded);
        num_id = c.pool.make_num(sb.view());
        if (!valid_node(c, num_id)) return nid;
      }
    }
  }
  if (!valid_node(c, num_id)) return nid;
  if (c.pool.nodes[num_id].kind == NK_NUM && is_int(t)) {
    NumVal nv = parse_num_val(c.pool.nodes[num_id].text);
    if (nv.valid && !nv.overflow_u64) {
      if (t.w < 32u && !t.s && nv.val < (1ULL << t.w)) return c.pool.make_num(nv.raw);
      if (t.w == 32u && t.s && nv.val < (1ULL << 31)) return c.pool.make_num(nv.raw);
      if (t.w == 32u && t.s && nv.val > (1ULL << 31) && nv.val < (1ULL << 32)) {
        StrBuf sb;
        sb.push_u64(c.arena, (1ULL << 32) - nv.val);
        return c.pool.make_un(str_c("-"), c.pool.make_num(sb.view()));
      }
      if (t.w == 32u && !t.s && nv.val < (1ULL << 32)) {
        StrBuf sb; sb.push_str(c.arena, nv.raw); sb.push_ch(c.arena, 'u');
        return c.pool.make_num(sb.view());
      }
      if (t.w == 64u && !t.s) {
        StrBuf sb; sb.push_str(c.arena, nv.raw); sb.push_c(c.arena, "ULL");
        return c.pool.make_num(sb.view());
      }
      if (t.w == 64u && t.s && nv.val < (1ULL << 63)) {
        StrBuf sb; sb.push_str(c.arena, nv.raw); sb.push_c(c.arena, "LL");
        return c.pool.make_num(sb.view());
      }
    }
  }
  return nid;
}

static bool is_global_addr(const TidyCtx& c, uint32_t nid) {
  if (nid == kNoNode) return false;
  const ExprNode& n = c.pool.nodes[nid];
  return n.kind == NK_UN && n.text.eq_c("&") &&
         c.pool.nodes[n.a].kind == NK_ID && is_global_name(c.pool.nodes[n.a].text);
}

static bool is_byte_ptr(TidyCtx& c, uint32_t nid) {
  Type t = c.type_of(nid, nullptr);
  if (t.k != TK_PTR) return false;
  Type elem = parse_type_arena(c.arena, t.str);
  return (is_int(elem) && elem.w == 8u) || t.str.eq_c("char") || t.str.eq_c("void");
}

static bool is_byte_array_base(TidyCtx& c, uint32_t nid, uint32_t depth = 0u) {
  if (nid == kNoNode || depth > kMaxDepth) return false;
  const ExprNode& n = c.pool.nodes[nid];
  if (n.kind == NK_ID && is_byte_ptr(c, nid)) return true;
  if (n.kind == NK_BIN && (n.text.eq_c("+") || n.text.eq_c("-"))) {
    if (is_byte_array_base(c, n.a, depth + 1u) && is_int(c.type_of(n.b, nullptr))) return true;
    if (n.text.eq_c("+") && is_int(c.type_of(n.a, nullptr)) && is_byte_array_base(c, n.b, depth + 1u)) return true;
  }
  return false;
}

static uint32_t strip_safe_ptr_u64(TidyCtx& c, uint32_t nid, uint32_t depth = 0u) {
  if (!valid_node(c, nid) || c.reexecutable || depth > kMaxDepth) return nid;
  const ExprNode n = c.pool.nodes[nid];
  if (n.kind == NK_TERN) {
    uint32_t a = strip_safe_ptr_u64(c, n.b, depth + 1u);
    uint32_t b = strip_safe_ptr_u64(c, n.c, depth + 1u);
    if (!valid_node(c, a) || !valid_node(c, b)) return nid;
    return (a != n.b || b != n.c) ? c.pool.make_tern(n.a, a, b) : nid;
  }
  if (n.kind == NK_BIN && (n.text.eq_c("+") || n.text.eq_c("-"))) {
    if (c.pool.nodes[n.a].kind == NK_CAST) {
      Type ct = parse_type_arena(c.arena, c.pool.nodes[n.a].text);
      if (is_int(ct) && ct.w == 64u && is_byte_array_base(c, c.pool.nodes[n.a].a) && is_int(c.type_of(n.b, nullptr))) {
        return c.pool.make_bin(n.text, c.pool.nodes[n.a].a, n.b);
      }
    }
    if (n.text.eq_c("+") && c.pool.nodes[n.b].kind == NK_CAST) {
      Type ct = parse_type_arena(c.arena, c.pool.nodes[n.b].text);
      if (is_int(ct) && ct.w == 64u && is_byte_array_base(c, c.pool.nodes[n.b].a) && is_int(c.type_of(n.a, nullptr))) {
        return c.pool.make_bin(n.text, n.a, c.pool.nodes[n.b].a);
      }
    }
    uint32_t nl = strip_safe_ptr_u64(c, n.a, depth + 1u);
    if (!valid_node(c, nl)) return nid;
    if (nl != n.a && is_byte_array_base(c, nl) && is_int(c.type_of(n.b, nullptr))) {
      return c.pool.make_bin(n.text, nl, n.b);
    }
    return nid;
  }
  if (n.kind == NK_CAST) {
    Type ct = parse_type_arena(c.arena, n.text);
    if (is_int(ct) && ct.w == 64u && !ct.s) {
      if (is_global_addr(c, n.a)) return n.a;
      if (is_byte_array_base(c, n.a)) return n.a;
      if (c.pool.nodes[n.a].kind == NK_BIN &&
          (c.pool.nodes[n.a].text.eq_c("+") || c.pool.nodes[n.a].text.eq_c("-"))) {
        uint32_t inner = strip_safe_ptr_u64(c, n.a, depth + 1u);
        if (is_byte_array_base(c, inner)) return inner;
      }
    }
  }
  return nid;
}

static uint32_t strip_direct_ptr_u64(TidyCtx& c, uint32_t nid) {
  if (!valid_node(c, nid)) return nid;
  if (nid == kNoNode || c.reexecutable) return nid;
  if (c.pool.nodes[nid].kind == NK_CAST) {
    Type ct = parse_type_arena(c.arena, c.pool.nodes[nid].text);
    if (is_int(ct) && ct.w == 64u && !ct.s && c.type_of(c.pool.nodes[nid].a, nullptr).k == TK_PTR) {
      return c.pool.nodes[nid].a;
    }
  }
  return strip_safe_ptr_u64(c, nid);
}

static uint32_t strip_sink_ptr_u64(TidyCtx& c, uint32_t nid) {
  if (!valid_node(c, nid)) return nid;
  if (nid == kNoNode || c.reexecutable) return nid;
  if (c.pool.nodes[nid].kind == NK_CAST) {
    uint32_t inner = c.pool.nodes[nid].a;
    Type ct = parse_type_arena(c.arena, c.pool.nodes[nid].text);
    if (is_int(ct) && ct.w == 64u && !ct.s && c.pool.nodes[inner].kind != NK_CALL &&
        c.type_of(inner, nullptr).k == TK_PTR) {
      return inner;
    }
  }
  return strip_safe_ptr_u64(c, nid);
}

// Integer promotion may reveal a sign change even if both forms end up
// with the same common type. Apply the equality rule before either pass
// discards the cast, not just during final expression cleanup.
static bool can_drop_same_width_eq_cast(const Type& cast, const Type& inner, const Type& other) {
  return is_int(cast) && is_int(inner) && cast.w == inner.w &&
         (cast.s == inner.s || (cast.w >= 32u && is_int(other) && other.w <= cast.w));
}

// `tidyBin(op, l, r)` (ida-expr.js L1853-2144)
static uint32_t tidy_bin(TidyCtx& c, Str op, uint32_t l, uint32_t r, bool under_bitnot = false) {
  if (!valid_node(c, l) || !valid_node(c, r)) return kNoNode;
  if (op.eq_c(">>") || op.eq_c("<<")) {
    if (is_zero_var(c, l) && c.pool.nodes[r].kind == NK_NUM) {
      NumVal rv = parse_num_val(c.pool.nodes[r].text);
      Type lt0 = c.type_of(l, nullptr);
      if (rv.valid && !rv.overflow_u64 && is_int(lt0) && lt0.w == 64u && rv.val < 64ULL) {
        return c.pool.make_num(str_c(lt0.s ? "0LL" : "0ULL"));
      }
    }
    if (c.pool.nodes[l].kind == NK_CAST && is_zero_var(c, c.pool.nodes[l].a) && c.pool.nodes[r].kind == NK_NUM) {
      NumVal rv = parse_num_val(c.pool.nodes[r].text);
      Type ct0 = parse_type_arena(c.arena, c.pool.nodes[l].text);
      if (rv.valid && !rv.overflow_u64 && is_int(ct0) && ct0.w == 64u && rv.val < 64ULL) {
        return c.pool.make_num(str_c(ct0.s ? "0LL" : "0ULL"));
      }
    }
    if (c.pool.nodes[r].kind == NK_BIN && c.pool.nodes[r].text.eq_c("&")) {
      auto strip_sh_mask = [&](uint32_t a, uint32_t b) -> uint32_t {
        if (c.pool.nodes[b].kind != NK_NUM || c.pool.nodes[a].kind != NK_CAST) return a;
        NumVal bv = parse_num_val(c.pool.nodes[b].text);
        if (!bv.valid || bv.overflow_u64 || bv.val >= (1ULL << 31)) return a;
        Type ct = parse_type_arena(c.arena, c.pool.nodes[a].text);
        Type et = c.type_of(c.pool.nodes[a].a, nullptr);
        if (is_int(ct) && is_int(et) && ct.w >= 32u && et.w >= 32u) return c.pool.nodes[a].a;
        return a;
      };
      uint32_t rl = strip_sh_mask(c.pool.nodes[r].a, c.pool.nodes[r].b);
      uint32_t rr = strip_sh_mask(c.pool.nodes[r].b, rl);
      if (rl != c.pool.nodes[r].a || rr != c.pool.nodes[r].b) {
        r = c.pool.make_bin(str_c("&"), rl, rr);
        if (!valid_node(c, r)) return kNoNode;
      }
    }
    if (c.pool.nodes[r].kind == NK_CAST && !(c.reexecutable && is_ptr_int_type(c.pool.nodes[r].text)) &&
        !(c.reexecutable && c.pool.nodes[r].text.trim().eq_c("size_t"))) {
      Type ct = parse_type_arena(c.arena, c.pool.nodes[r].text);
      Type et = c.type_of(c.pool.nodes[r].a, nullptr);
      if (is_int(ct) && is_int(et) && ct.w >= et.w &&
          (ct.s == et.s || !et.s || (ct.w == et.w && ct.w >= 32u))) {
        r = c.pool.nodes[r].a;
      }
    }
    NumVal lv = (c.pool.nodes[l].kind == NK_NUM) ? parse_num_val(c.pool.nodes[l].text) : NumVal{};
    NumVal rv = (c.pool.nodes[r].kind == NK_NUM) ? parse_num_val(c.pool.nodes[r].text) : NumVal{};
    Type lt = c.type_of(l, nullptr);
    if (lv.valid && !lv.overflow_u64 && lv.val == 0ULL && rv.valid && !rv.overflow_u64 &&
        is_int(lt) && rv.val < 64ULL) {
      if (lt.w >= 32u && rv.val < lt.w) return l;
      const char* ztxt = (!lt.s && lt.w >= 32u) ? (lt.w == 64u ? "0ULL" : "0u") : "0";
      uint32_t znode = c.pool.make_num(str_c(ztxt));
      if (c.arena.oom) return l;
      return znode;
    }
    if (c.pool.nodes[l].kind == NK_CAST && c.pool.nodes[c.pool.nodes[l].a].kind == NK_NUM &&
        rv.valid && !rv.overflow_u64) {
      NumVal ilv = parse_num_val(c.pool.nodes[c.pool.nodes[l].a].text);
      Type ct0 = parse_type_arena(c.arena, c.pool.nodes[l].text);
      if (ilv.valid && !ilv.overflow_u64 && ilv.val == 0ULL && is_int(ct0) && ct0.w >= 32u && rv.val < ct0.w) {
        uint32_t znode = c.pool.make_num(str_c(ct0.w == 64u ? (ct0.s ? "0LL" : "0ULL") : (ct0.s ? "0" : "0u")));
        if (c.arena.oom) return l;
        return znode;
      }
    }
    if (rv.valid && !rv.overflow_u64 && rv.val == 0ULL && is_int(lt) && lt.w >= 32u) return l;
    if (op.eq_c(">>") && c.pool.nodes[l].kind == NK_CAST) {
      uint32_t le = c.pool.nodes[l].a;
      if (c.pool.nodes[le].kind == NK_BIN && c.pool.nodes[le].text.eq_c("&")) {
        Type ct = parse_type_arena(c.arena, c.pool.nodes[l].text);
        Type et = c.type_of(le, nullptr);
        // A nonnegative mask does not make the shifted result's sign
        // irrelevant to its parent (e.g. a subtraction followed by < 0).
        if (is_int(ct) && ct.w == 32u && is_int(et) && et.w == 32u && ct.s == et.s) {
          NumVal mv = (c.pool.nodes[c.pool.nodes[le].b].kind == NK_NUM)
              ? parse_num_val(c.pool.nodes[c.pool.nodes[le].b].text)
              : ((c.pool.nodes[c.pool.nodes[le].a].kind == NK_NUM)
                  ? parse_num_val(c.pool.nodes[c.pool.nodes[le].a].text) : NumVal{});
          if (mv.valid && !mv.overflow_u64 && mv.val < (1ULL << 31)) l = le;
        }
      }
    }
    // Signed divide-by-2^k recovery:
    // 1) Ternary bias: (int32_t)((int32_t)x >= 0 ? x : x + (2^k - 1)) >> k -> ((int32_t)x / 2^k)
    //    and (int64_t)((int64_t)x < 0 ? x + (2^k - 1) : x) >> k -> ((int64_t)x / 2^kLL)
    if (op.eq_c(">>") && rv.valid && !rv.overflow_u64 && rv.val >= 1ULL && rv.val <= 62ULL &&
        c.pool.nodes[l].kind == NK_CAST) {
      Type ct = parse_type_arena(c.arena, c.pool.nodes[l].text);
      uint32_t le = c.pool.nodes[l].a;
      if (is_int(ct) && ct.s && ((ct.w == 32u && rv.val <= 30ULL) || (ct.w == 64u && rv.val <= 62ULL)) &&
          c.pool.nodes[le].kind == NK_TERN) {
        uint8_t W = ct.w;
        uint64_t want_bias = (1ULL << rv.val) - 1ULL;
        auto unwrap_id_w = [&](uint32_t nid) -> uint32_t {
          if (nid == kNoNode) return kNoNode;
          if (c.pool.nodes[nid].kind == NK_ID) return nid;
          if (c.pool.nodes[nid].kind == NK_CAST && c.pool.nodes[c.pool.nodes[nid].a].kind == NK_ID) {
            Type ict = parse_type_arena(c.arena, c.pool.nodes[nid].text);
            if (is_int(ict) && ict.w == W) return c.pool.nodes[nid].a;
          }
          return kNoNode;
        };
        const ExprNode& tn = c.pool.nodes[le];
        const ExprNode& cn = c.pool.nodes[tn.a];
        if (cn.kind == NK_BIN && (cn.text.eq_c(">=") || cn.text.eq_c("<")) &&
            c.pool.nodes[cn.b].kind == NK_NUM && is_zero_lit(c.pool.nodes[cn.b].text)) {
          uint32_t xid = kNoNode;
          bool signed_cmp_ok = false;
          if (c.pool.nodes[cn.a].kind == NK_CAST && c.pool.nodes[c.pool.nodes[cn.a].a].kind == NK_ID) {
            Type cct = parse_type_arena(c.arena, c.pool.nodes[cn.a].text);
            if (is_int(cct) && cct.w == W && cct.s) {
              xid = c.pool.nodes[cn.a].a;
              signed_cmp_ok = true;
            }
          } else if (c.pool.nodes[cn.a].kind == NK_ID) {
            Type xt = c.type_of(cn.a, nullptr);
            if (is_int(xt) && xt.w == W && xt.s) {
              xid = cn.a;
              signed_cmp_ok = true;
            }
          }
          // PR #10201 (test_volatile_reads). The bias and the sign test
          // must read the same value before contracting to one division.
          if (signed_cmp_ok && xid != kNoNode && is_pure_node(c.pool, xid)) {
            Str xname = c.pool.nodes[xid].text;
            uint32_t pos_br = cn.text.eq_c("<") ? tn.c : tn.b;
            uint32_t neg_br = cn.text.eq_c("<") ? tn.b : tn.c;
            uint32_t pos_id = unwrap_id_w(pos_br);
            if (pos_id != kNoNode && c.pool.nodes[pos_id].text.eq(xname)) {
              uint32_t nb = neg_br;
              if (c.pool.nodes[nb].kind == NK_CAST) {
                Type nct = parse_type_arena(c.arena, c.pool.nodes[nb].text);
                if (is_int(nct) && nct.w == W) nb = c.pool.nodes[nb].a;
              }
              if (c.pool.nodes[nb].kind == NK_BIN && c.pool.nodes[nb].text.eq_c("+")) {
                auto match_add_bias = [&](uint32_t a, uint32_t b) -> bool {
                  uint32_t aid = unwrap_id_w(a);
                  if (aid == kNoNode || !c.pool.nodes[aid].text.eq(xname)) return false;
                  if (c.pool.nodes[b].kind != NK_NUM) return false;
                  NumVal bv = parse_num_val(c.pool.nodes[b].text);
                  return bv.valid && !bv.overflow_u64 && bv.val == want_bias;
                };
                if (match_add_bias(c.pool.nodes[nb].a, c.pool.nodes[nb].b) ||
                    match_add_bias(c.pool.nodes[nb].b, c.pool.nodes[nb].a)) {
                  Type xt = c.type_of(xid, nullptr);
                  uint32_t lhs_n = (is_int(xt) && xt.w == W && xt.s)
                      ? xid
                      : c.pool.make_cast(str_c(W == 64u ? (c.reexecutable ? "int64_t" : "__int64")
                                                        : (c.reexecutable ? "int32_t" : "int")), xid);
                  StrBuf db;
                  db.push_u64(c.arena, 1ULL << rv.val);
                  if (W == 64u) db.push_c(c.arena, "LL");
                  return c.pool.make_bin(str_c("/"), lhs_n, c.pool.make_num(db.view()));
                }
              }
            }
          }
        }
      }
    }
    // 2) matchDiv2: ((int)(((unsigned int)x >> 31) + x) >> 1) -> x / 2
    //    and ((int32_t)((u32 >> 31) + u32) >> 1) -> (int32_t)u32 / 2
    if (op.eq_c(">>") && rv.valid && !rv.overflow_u64 && rv.val == 1ULL && c.pool.nodes[l].kind == NK_CAST) {
      Type ct = parse_type_arena(c.arena, c.pool.nodes[l].text);
      uint32_t le = c.pool.nodes[l].a;
      if (is_int(ct) && ct.w == 32u && ct.s && c.pool.nodes[le].kind == NK_BIN && c.pool.nodes[le].text.eq_c("+")) {
        auto match_div2 = [&](uint32_t sh, uint32_t idn) -> uint32_t {
          // Likewise, ((unsigned)y >> 31) + y reads volatile y twice.
          if (c.pool.nodes[idn].kind != NK_ID || !is_pure_node(c.pool, idn)) return kNoNode;
          Type idt = c.type_of(idn, nullptr);
          if (!(is_int(idt) && idt.w == 32u)) return kNoNode;
          const ExprNode& sn = c.pool.nodes[sh];
          if (sn.kind != NK_BIN || !sn.text.eq_c(">>") || c.pool.nodes[sn.b].kind != NK_NUM) return kNoNode;
          NumVal kv = parse_num_val(c.pool.nodes[sn.b].text);
          if (!kv.valid || kv.overflow_u64 || kv.val != 31ULL) return kNoNode;
          if (idt.s) {
            if (c.pool.nodes[sn.a].kind != NK_CAST) return kNoNode;
            Type sct = parse_type_arena(c.arena, c.pool.nodes[sn.a].text);
            uint32_t sid = c.pool.nodes[sn.a].a;
            if (!(is_int(sct) && sct.w == 32u && !sct.s &&
                  c.pool.nodes[sid].kind == NK_ID && c.pool.nodes[sid].text.eq(c.pool.nodes[idn].text))) {
              return kNoNode;
            }
            return idn;
          } else {
            uint32_t sid = kNoNode;
            if (c.pool.nodes[sn.a].kind == NK_ID) {
              sid = sn.a;
            } else if (c.pool.nodes[sn.a].kind == NK_CAST) {
              Type sct = parse_type_arena(c.arena, c.pool.nodes[sn.a].text);
              if (is_int(sct) && sct.w == 32u && !sct.s && c.pool.nodes[c.pool.nodes[sn.a].a].kind == NK_ID) {
                sid = c.pool.nodes[sn.a].a;
              }
            }
            if (sid != kNoNode && c.pool.nodes[sid].text.eq(c.pool.nodes[idn].text)) {
              return c.pool.make_cast(str_c(c.reexecutable ? "int32_t" : "int"), idn);
            }
            return kNoNode;
          }
        };
        uint32_t dv = match_div2(c.pool.nodes[le].a, c.pool.nodes[le].b);
        if (dv == kNoNode) dv = match_div2(c.pool.nodes[le].b, c.pool.nodes[le].a);
        if (dv != kNoNode) return c.pool.make_bin(str_c("/"), dv, c.pool.make_num(str_c("2")));
      }
    }
    // (__int64)((u64)x << 32) >> (29..31) -> factorLL * (int)x
    if (op.eq_c(">>") && rv.valid && !rv.overflow_u64 && rv.val >= 29ULL && rv.val <= 31ULL &&
        c.pool.nodes[l].kind == NK_CAST) {
      Type lct = parse_type_arena(c.arena, c.pool.nodes[l].text);
      uint32_t le = c.pool.nodes[l].a;
      if (is_int(lct) && lct.w == 64u && lct.s &&
          c.pool.nodes[le].kind == NK_BIN && c.pool.nodes[le].text.eq_c("<<") &&
          c.pool.nodes[c.pool.nodes[le].b].kind == NK_NUM) {
        NumVal sv = parse_num_val(c.pool.nodes[c.pool.nodes[le].b].text);
        if (sv.valid && !sv.overflow_u64 && sv.val == 32ULL) {
          uint32_t x = c.pool.nodes[le].a;
          uint32_t inner_expr = kNoNode;
          if (c.pool.nodes[x].kind == NK_CAST) {
            Type xt = parse_type_arena(c.arena, c.pool.nodes[x].text);
            if (is_int(xt) && xt.w == 64u) inner_expr = c.pool.nodes[x].a;
          } else {
            Type xt = c.type_of(x, nullptr);
            if (is_int(xt) && xt.w == 64u) inner_expr = x;
          }
          if (inner_expr != kNoNode) {
            Type et = c.type_of(inner_expr, nullptr);
            if (is_int(et)) {
              uint64_t factor = 1ULL << (32ULL - rv.val);
              StrBuf fb; fb.push_u64(c.arena, factor); fb.push_c(c.arena, "LL");
              uint32_t rhs = (et.w == 32u && et.s) ? inner_expr : c.pool.make_cast(str_c("int"), inner_expr);
              return c.pool.make_bin(str_c("*"), c.pool.make_num(fb.view()), rhs);
            }
          }
        }
      }
    }
    // ((i64/u64)x << 1..6) -> factor(LL/ULL) * x
    if (op.eq_c("<<") && rv.valid && !rv.overflow_u64 && rv.val >= 1ULL && rv.val <= 6ULL &&
        c.pool.nodes[l].kind == NK_CAST) {
      Type ct = parse_type_arena(c.arena, c.pool.nodes[l].text);
      Type et = c.type_of(c.pool.nodes[l].a, nullptr);
      if (is_int(ct) && ct.w == 64u && is_int(et) && et.w <= 32u) {
        uint64_t factor = 1ULL << rv.val;
        StrBuf fb; fb.push_u64(c.arena, factor); fb.push_c(c.arena, ct.s ? "LL" : "ULL");
        return c.pool.make_bin(str_c("*"), c.pool.make_num(fb.view()), c.pool.nodes[l].a);
      }
    }
    return c.pool.make_bin(op, l, r);
  }

  // B1: stripSmallU
  if (op.eq_c("==") || op.eq_c("!=") || op.eq_c("<") || op.eq_c(">") || op.eq_c("<=") || op.eq_c(">=")) {
    auto strip_small_u = [&](uint32_t side, uint32_t other) -> uint32_t {
      if (c.pool.nodes[side].kind != NK_CAST) return side;
      Type ct = parse_type_arena(c.arena, c.pool.nodes[side].text);
      Type et = c.type_of(c.pool.nodes[side].a, nullptr);
      if (!(is_int(ct) && ct.w == 32u && !ct.s && is_int(et) && !et.s && et.w < 32u)) return side;
      if (c.pool.nodes[other].kind == NK_NUM) {
        NumVal ov = parse_num_val(c.pool.nodes[other].text);
        if (ov.valid && !ov.overflow_u64 && ov.val < (1ULL << 31)) return c.pool.nodes[side].a;
      }
      Type ot = c.type_of(other, nullptr);
      if (is_int(ot) && !ot.s && ot.w < 32u) return c.pool.nodes[side].a;
      return side;
    };
    l = strip_small_u(l, r);
    r = strip_small_u(r, l);
  }
  // B2: stripCurU32Rel & stripCurI32Rel
  if (op.eq_c("<") || op.eq_c(">") || op.eq_c("<=") || op.eq_c(">=")) {
    auto strip_cur = [&](uint32_t side, uint32_t other) -> uint32_t {
      if (c.pool.nodes[side].kind != NK_CAST) return side;
      uint32_t se = c.pool.nodes[side].a;
      Type ct = parse_type_arena(c.arena, c.pool.nodes[side].text);
      Type et = c.type_of(se, nullptr);
      if (!is_int(ct) || !is_int(et) || ct.w != 32u) return side;
      Type ot = c.type_of(other, nullptr);
      if (!ct.s && fits32_now(c, se)) {
        if (is_int(ot) && !ot.s) return se;
        if (c.pool.nodes[other].kind == NK_NUM) {
          NumVal ov = parse_num_val(c.pool.nodes[other].text);
          if (ov.valid && !ov.overflow_u64 && ov.val < (1ULL << 32)) return se;
        }
      }
      if (ct.s && et.s && is_cur_i32(c, se)) {
        if (is_int(ot) && ot.s) return se;
        if (c.pool.nodes[other].kind == NK_NUM) {
          NumVal ov = parse_num_val(c.pool.nodes[other].text);
          if (ov.valid && !ov.overflow_u64 && ov.val < (1ULL << 31)) return se;
        }
      }
      return side;
    };
    l = strip_cur(l, r);
    r = strip_cur(r, l);
  }
  // B3: stripF64Cast
  if (op.eq_c("+") || op.eq_c("-") || op.eq_c("*") || op.eq_c("/") ||
      op.eq_c("==") || op.eq_c("!=") || op.eq_c("<") || op.eq_c(">") || op.eq_c("<=") || op.eq_c(">=")) {
    auto strip_f64 = [&](uint32_t side, uint32_t other) -> uint32_t {
      if (c.pool.nodes[side].kind != NK_CAST) return side;
      Type ct = parse_type_arena(c.arena, c.pool.nodes[side].text);
      Type et = c.type_of(c.pool.nodes[side].a, nullptr);
      Type ot = c.type_of(other, nullptr);
      if (ct.k == TK_FLOAT && ct.w == 64u && et.k == TK_FLOAT && et.w == 32u &&
          ot.k == TK_FLOAT && ot.w == 64u) {
        return c.pool.nodes[side].a;
      }
      return side;
    };
    l = strip_f64(l, r);
    r = strip_f64(r, l);
  }
  // B4: stripUac (r first, then l!)
  if (is_uac_op(op)) {
    auto strip_uac = [&](uint32_t side, uint32_t other, bool is_left) -> uint32_t {
      if (c.pool.nodes[side].kind != NK_CAST) return side;
      if (c.reexecutable && is_uintptr_or_size(c.pool.nodes[side].text)) return side;
      if (is_left && op.eq_c("*") && c.pool.nodes[other].kind == NK_NUM) {
        Str ot = c.pool.nodes[other].text;
        if (ot.n > 5u && ot.p[0] == '0' && (ot.p[1] == 'x' || ot.p[1] == 'X') &&
            (ot.p[ot.n - 3u] == 'u' || ot.p[ot.n - 3u] == 'U') &&
            (ot.p[ot.n - 2u] == 'l' || ot.p[ot.n - 2u] == 'L') &&
            (ot.p[ot.n - 1u] == 'l' || ot.p[ot.n - 1u] == 'L')) {
          return side;
        }
      }
      Type t = parse_type_arena(c.arena, c.pool.nodes[side].text);
      Type et = c.type_of(c.pool.nodes[side].a, nullptr);
      Type ot = c.type_of(other, nullptr);
      if (!is_int(t) || !is_int(et) || !is_int(ot) || t.w < et.w) return side;
      if ((op.eq_c("==") || op.eq_c("!=")) && t.w == et.w &&
          !can_drop_same_width_eq_cast(t, et, ot)) return side;
      Type bc = arith_type(t, ot);
      Type ac = arith_type(et, ot);
      // Guard REG-UAC-SIGN-CHANGE-CAST: both forms reaching the same common
      // type is not enough, the cast must also not change the value on the way:
      // `(int8_t)*(uint8_t *)p < 0` (ldrsb; tbz #31) became `*(uint8_t *)p < 0`,
      // which is never true. Drop it only when it already yields the common
      // type, changes nothing, or widens without losing a sign.
      // Proof: tools/validation/uac-cast-drop-proof.py; regression:
      // tests/decompiler/uac-sign-cast.test.mjs. Mirrors stripUac in ida-expr.js.
      if (is_int(bc) && same_type(c.arena, bc, ac) &&
          (same_type(c.arena, t, bc) || same_type(c.arena, t, et) ||
           (t.w > et.w && (!et.s || t.s)))) {
        return c.pool.nodes[side].a;
      }
      return side;
    };
    r = strip_uac(r, l, false);
    l = strip_uac(l, r, true);
  }

  // C1, C2, C3: `&` rules
  if (op.eq_c("&")) {
    auto strip_u64_rsh = [&](uint32_t sh, uint32_t mask) -> uint32_t {
      if (under_bitnot) return sh;
      if (c.pool.nodes[mask].kind != NK_NUM) return sh;
      NumVal mv = parse_num_val(c.pool.nodes[mask].text);
      if (!mv.valid || mv.overflow_u64 || mv.val >= (1ULL << 32)) return sh;
      const ExprNode& sn = c.pool.nodes[sh];
      if (sn.kind != NK_BIN || !sn.text.eq_c(">>") || c.pool.nodes[sn.a].kind != NK_CAST ||
          c.pool.nodes[sn.b].kind != NK_NUM) return sh;
      NumVal kv = parse_num_val(c.pool.nodes[sn.b].text);
      if (!kv.valid || kv.overflow_u64 || kv.val >= 32ULL) return sh;
      Type ct = parse_type_arena(c.arena, c.pool.nodes[sn.a].text);
      uint32_t inner = c.pool.nodes[sn.a].a;
      Type et = c.type_of(inner, nullptr);
      if (is_int(ct) && ct.w == 64u && !ct.s && is_int(et) && !et.s && et.w <= 32u) {
        return c.pool.make_bin(str_c(">>"), inner, sn.b);
      }
      if (is_int(ct) && ct.w == 32u && !ct.s && !is_float_wrap(c, inner) &&
          (is_int(et) || (et.k == TK_UNKNOWN && c.pool.nodes[inner].kind == NK_CALL)) &&
          mv.val < (1ULL << (32ULL - kv.val))) {
        return c.pool.make_bin(str_c(">>"), inner, sn.b);
      }
      return sh;
    };
    l = strip_u64_rsh(l, r);
    if (!valid_node(c, l)) return kNoNode;
    r = strip_u64_rsh(r, l);
    if (!valid_node(c, r)) return kNoNode;

    auto strip_u128_mask = [&](uint32_t cs, uint32_t ms) -> uint32_t {
      if (c.pool.nodes[ms].kind != NK_NUM || c.pool.nodes[cs].kind != NK_CAST) return kNoNode;
      NumVal mv = parse_num_val(c.pool.nodes[ms].text);
      if (!mv.valid || mv.overflow_u64 || mv.val != 0xFFFFFFFFFFFFFFFFULL) return kNoNode;
      Type ct = parse_type_arena(c.arena, c.pool.nodes[cs].text);
      Type et = c.type_of(c.pool.nodes[cs].a, nullptr);
      if (is_int(ct) && ct.w == 128u && !ct.s && is_int(et) && !et.s && et.w <= 64u) return cs;
      return kNoNode;
    };
    uint32_t u128_res = strip_u128_mask(l, r);
    if (u128_res == kNoNode) u128_res = strip_u128_mask(r, l);
    if (u128_res != kNoNode) return u128_res;

    auto strip_masked_narrow = [&](uint32_t cs, uint32_t ms) -> uint32_t {
      if (c.pool.nodes[cs].kind != NK_CAST || c.pool.nodes[ms].kind != NK_NUM) return cs;
      NumVal mv = parse_num_val(c.pool.nodes[ms].text);
      if (!mv.valid || mv.overflow_u64) return cs;
      Type ct = parse_type_arena(c.arena, c.pool.nodes[cs].text);
      Type et = c.type_of(c.pool.nodes[cs].a, nullptr);
      Type ot = c.type_of(ms, nullptr);
      if (is_int(ct) && is_int(et) && is_int(ot) && ct.w < 32u && mv.val < (1ULL << ct.w) &&
          same_type(c.arena, arith_type(ct, ot), arith_type(et, ot))) {
        return c.pool.nodes[cs].a;
      }
      return cs;
    };
    l = strip_masked_narrow(l, r);
    r = strip_masked_narrow(r, l);
  }

  // C4: widenMul (`*`)
  if (op.eq_c("*")) {
    auto widen_mul = [&](uint32_t cs, uint32_t ns, bool cast_first) -> uint32_t {
      if (c.pool.nodes[cs].kind != NK_CAST || c.pool.nodes[ns].kind != NK_NUM) return kNoNode;
      NumVal nv = parse_num_val(c.pool.nodes[ns].text);
      if (!nv.valid || !nv.suf.empty() || nv.overflow_u64 || nv.val >= (1ULL << 31)) return kNoNode;
      Type ct = parse_type_arena(c.arena, c.pool.nodes[cs].text);
      Type et = c.type_of(c.pool.nodes[cs].a, nullptr);
      if (!is_int(ct) || !is_int(et)) return kNoNode;
      if (ct.w == 64u && et.w <= 32u) {
        StrBuf sb; sb.push_str(c.arena, nv.raw); sb.push_c(c.arena, ct.s ? "LL" : "ULL");
        return c.pool.make_bin(str_c("*"), c.pool.make_num(sb.view()), c.pool.nodes[cs].a);
      }
      if (ct.w == 32u && !ct.s && et.w == 32u && et.s) {
        StrBuf sb; sb.push_str(c.arena, nv.raw); sb.push_ch(c.arena, 'u');
        uint32_t lit = c.pool.make_num(sb.view());
        if (!valid_node(c, lit)) return kNoNode;
        return cast_first ? c.pool.make_bin(str_c("*"), c.pool.nodes[cs].a, lit)
                          : c.pool.make_bin(str_c("*"), lit, c.pool.nodes[cs].a);
      }
      return kNoNode;
    };
    uint32_t wm = widen_mul(l, r, true);
    if (wm == kNoNode) wm = widen_mul(r, l, false);
    if (wm != kNoNode) return wm;
  }

  // C5: 0 & pure
  if (op.eq_c("&")) {
    NumVal lv = (c.pool.nodes[l].kind == NK_NUM) ? parse_num_val(c.pool.nodes[l].text) : NumVal{};
    NumVal rv = (c.pool.nodes[r].kind == NK_NUM) ? parse_num_val(c.pool.nodes[r].text) : NumVal{};
    Type lt = c.type_of(l, nullptr), rt = c.type_of(r, nullptr);
    bool l0 = lv.valid && !lv.overflow_u64 && lv.val == 0ULL;
    bool r0 = rv.valid && !rv.overflow_u64 && rv.val == 0ULL;
    if (l0 && is_pure_node(c.pool, r) && is_int(lt) && is_int(rt) && same_type(c.arena, arith_type(lt, rt), lt)) return l;
    if (r0 && is_pure_node(c.pool, l) && is_int(lt) && is_int(rt) && same_type(c.arena, arith_type(lt, rt), rt)) return r;
    if (l0 && is_pure_node(c.pool, r) && is_int(lt) && is_int(rt) && rt.w <= 64u) {
      return c.pool.make_num(str_c(rt.w == 64u ? (rt.s ? "0LL" : "0ULL") : (rt.s ? "0" : "0u")));
    }
    if (r0 && is_pure_node(c.pool, l) && is_int(lt) && is_int(rt) && lt.w <= 64u) {
      return c.pool.make_num(str_c(lt.w == 64u ? (lt.s ? "0LL" : "0ULL") : (lt.s ? "0" : "0u")));
    }
    if ((l0 && is_pure_node(c.pool, r) && is_int(rt) && rt.w == 128u) ||
        (r0 && is_pure_node(c.pool, l) && is_int(lt) && lt.w == 128u)) {
      return c.pool.make_num(str_c("0"));
    }
  }
  // C6: 0 | x
  if (op.eq_c("|")) {
    NumVal lv = (c.pool.nodes[l].kind == NK_NUM) ? parse_num_val(c.pool.nodes[l].text) : NumVal{};
    NumVal rv = (c.pool.nodes[r].kind == NK_NUM) ? parse_num_val(c.pool.nodes[r].text) : NumVal{};
    Type lt = c.type_of(l, nullptr), rt = c.type_of(r, nullptr);
    if (lv.valid && !lv.overflow_u64 && lv.val == 0ULL && is_int(lt) && is_int(rt) && same_type(c.arena, arith_type(lt, rt), rt)) return r;
    if (rv.valid && !rv.overflow_u64 && rv.val == 0ULL && is_int(lt) && is_int(rt) && same_type(c.arena, arith_type(lt, rt), lt)) return l;
  }
  // C7: ptr +/- (int64)int32
  if (op.eq_c("+") || op.eq_c("-")) {
    Type lt0 = c.type_of(l, nullptr), rt0 = c.type_of(r, nullptr);
    if (lt0.k == TK_PTR && c.pool.nodes[r].kind == NK_CAST) {
      Type ct = parse_type_arena(c.arena, c.pool.nodes[r].text);
      Type et = c.type_of(c.pool.nodes[r].a, nullptr);
      if (is_int(ct) && ct.w == 64u && is_int(et) && et.w <= 32u && ct.s == et.s) r = c.pool.nodes[r].a;
    } else if (op.eq_c("+") && rt0.k == TK_PTR && c.pool.nodes[l].kind == NK_CAST) {
      Type ct = parse_type_arena(c.arena, c.pool.nodes[l].text);
      Type et = c.type_of(c.pool.nodes[l].a, nullptr);
      if (is_int(ct) && ct.w == 64u && is_int(et) && et.w <= 32u && ct.s == et.s) l = c.pool.nodes[l].a;
    }
  }
  // C8: (u64)&x - (u64)&x -> 0ULL
  if (op.eq_c("-") && c.pool.nodes[l].kind == NK_CAST && c.pool.nodes[r].kind == NK_CAST &&
      c.pool.nodes[l].text.eq(c.pool.nodes[r].text)) {
    uint32_t la = c.pool.nodes[l].a, ra = c.pool.nodes[r].a;
    if (c.pool.nodes[la].kind == NK_UN && c.pool.nodes[la].text.eq_c("&") &&
        c.pool.nodes[ra].kind == NK_UN && c.pool.nodes[ra].text.eq_c("&") &&
        c.pool.nodes[c.pool.nodes[la].a].kind == NK_ID &&
        c.pool.nodes[c.pool.nodes[ra].a].kind == NK_ID &&
        c.pool.nodes[c.pool.nodes[la].a].text.eq(c.pool.nodes[c.pool.nodes[ra].a].text)) {
      Type ct = parse_type_arena(c.arena, c.pool.nodes[l].text);
      if (is_int(ct) && ct.w == 64u) return c.pool.make_num(str_c(ct.s ? "0LL" : "0ULL"));
    }
  }
  // C9: x +/- 0
  if (op.eq_c("+") || op.eq_c("-")) {
    NumVal lv = (c.pool.nodes[l].kind == NK_NUM) ? parse_num_val(c.pool.nodes[l].text) : NumVal{};
    NumVal rv = (c.pool.nodes[r].kind == NK_NUM) ? parse_num_val(c.pool.nodes[r].text) : NumVal{};
    Type lt = c.type_of(l, nullptr), rt = c.type_of(r, nullptr);
    if (rv.valid && !rv.overflow_u64 && rv.val == 0ULL &&
        (lt.k == TK_PTR || (is_int(lt) && is_int(rt) && same_type(c.arena, arith_type(lt, rt), lt)))) return l;
    if (op.eq_c("+") && lv.valid && !lv.overflow_u64 && lv.val == 0ULL &&
        (rt.k == TK_PTR || (is_int(rt) && is_int(lt) && same_type(c.arena, arith_type(lt, rt), rt)))) return r;
  }
  // C10: (u32)i32 +/- K -> i32 +/- Ku
  if (op.eq_c("+") || op.eq_c("-")) {
    if (c.pool.nodes[l].kind == NK_CAST && c.pool.nodes[r].kind == NK_NUM) {
      Type ct = parse_type_arena(c.arena, c.pool.nodes[l].text);
      Type et = c.type_of(c.pool.nodes[l].a, nullptr);
      NumVal nv = parse_num_val(c.pool.nodes[r].text);
      if (is_int(ct) && ct.w == 32u && !ct.s && is_int(et) && et.w == 32u && et.s &&
          nv.valid && nv.suf.empty() && !nv.overflow_u64 && nv.val < (1ULL << 31)) {
        StrBuf sb; sb.push_str(c.arena, nv.raw); sb.push_ch(c.arena, 'u');
        return c.pool.make_bin(op, c.pool.nodes[l].a, c.pool.make_num(sb.view()));
      }
    }
    if (c.pool.nodes[r].kind == NK_CAST && c.pool.nodes[l].kind == NK_NUM) {
      Type ct = parse_type_arena(c.arena, c.pool.nodes[r].text);
      Type et = c.type_of(c.pool.nodes[r].a, nullptr);
      NumVal nv = parse_num_val(c.pool.nodes[l].text);
      if (is_int(ct) && ct.w == 32u && !ct.s && is_int(et) && et.w == 32u && et.s &&
          nv.valid && nv.suf.empty() && !nv.overflow_u64 && nv.val < (1ULL << 31)) {
        StrBuf sb; sb.push_str(c.arena, nv.raw); sb.push_ch(c.arena, 'u');
        return c.pool.make_bin(op, c.pool.make_num(sb.view()), c.pool.nodes[r].a);
      }
    }
  }
  return c.pool.make_bin(op, l, r);
}

// `tidy(n, w)` (ida-expr.js L2212-2466)
struct ConstIntVal {
  bool ok = false;
  uint64_t bits = 0ULL;
  Type t = kUnknown;
};

static ConstIntVal eval_const_int(TidyCtx& c, uint32_t nid, uint32_t depth = 0u) {
  if (nid == kNoNode || depth > 16u) return {};
  const ExprNode& n = c.pool.nodes[nid];
  if (n.kind == NK_NUM) {
    NumVal nv = parse_num_val(n.text);
    if (!nv.valid || nv.overflow_u64) return {};
    Type t = literal_type_str(n.text);
    if (!is_int(t) || (t.w != 32u && t.w != 64u)) return {};
    uint64_t bits = (t.w == 32u) ? (nv.val & 0xFFFFFFFFULL) : nv.val;
    return {true, bits, t};
  }
  if (n.kind == NK_UN && n.text.eq_c("-")) {
    ConstIntVal inner = eval_const_int(c, n.a, depth + 1u);
    if (!inner.ok) return {};
    Type pt = promote(inner.t);
    uint64_t neg = 0ULL - inner.bits;
    if (pt.w == 32u) neg &= 0xFFFFFFFFULL;
    return {true, neg, pt};
  }
  if (n.kind == NK_CAST) {
    Type ct = parse_type_arena(c.arena, n.text);
    if (!is_int(ct) || (ct.w != 32u && ct.w != 64u)) return {};
    ConstIntVal inner = eval_const_int(c, n.a, depth + 1u);
    if (!inner.ok) return {};
    uint64_t bits = inner.bits;
    if (ct.w == 32u) {
      bits &= 0xFFFFFFFFULL;
    } else if (inner.t.w == 32u) {
      bits = inner.t.s ? static_cast<uint64_t>(static_cast<int64_t>(static_cast<int32_t>(static_cast<uint32_t>(bits))))
                       : (bits & 0xFFFFFFFFULL);
    }
    return {true, bits, ct};
  }
  return {};
}

static uint64_t extend_const_to_common(const ConstIntVal& v, const Type& common) {
  if (common.w == 32u) return v.bits & 0xFFFFFFFFULL;
  if (v.t.w == 32u) {
    return v.t.s ? static_cast<uint64_t>(static_cast<int64_t>(static_cast<int32_t>(static_cast<uint32_t>(v.bits))))
                 : (v.bits & 0xFFFFFFFFULL);
  }
  return v.bits;
}

static int8_t eval_const_bool(TidyCtx& c, uint32_t nid, uint32_t depth = 0u) {
  if (nid == kNoNode || depth > 16u) return -1;
  const ExprNode& n = c.pool.nodes[nid];
  if (n.kind == NK_UN && n.text.eq_c("!")) {
    int8_t iv = eval_const_bool(c, n.a, depth + 1u);
    return (iv < 0) ? -1 : static_cast<int8_t>(iv == 0 ? 1 : 0);
  }
  if (n.kind == NK_BIN) {
    if (n.text.eq_c("&&")) {
      int8_t lv = eval_const_bool(c, n.a, depth + 1u);
      if (lv == 0) return 0;
      int8_t rv = eval_const_bool(c, n.b, depth + 1u);
      if (rv == 0 && is_pure_node(c.pool, n.a)) return 0;
      if (lv == 1 && rv == 1) return 1;
      return -1;
    }
    if (n.text.eq_c("||")) {
      int8_t lv = eval_const_bool(c, n.a, depth + 1u);
      if (lv == 1) return 1;
      int8_t rv = eval_const_bool(c, n.b, depth + 1u);
      if (rv == 1 && is_pure_node(c.pool, n.a)) return 1;
      if (lv == 0 && rv == 0) return 0;
      return -1;
    }
    if (n.text.eq_c("==") || n.text.eq_c("!=")) {
      ConstIntVal lv = eval_const_int(c, n.a, depth + 1u);
      ConstIntVal rv = eval_const_int(c, n.b, depth + 1u);
      if (lv.ok && rv.ok) {
        Type common = arith_type(lv.t, rv.t);
        if (!is_int(common) || (common.w != 32u && common.w != 64u)) return -1;
        bool eq = (extend_const_to_common(lv, common) == extend_const_to_common(rv, common));
        return static_cast<int8_t>(n.text.eq_c("==") ? (eq ? 1 : 0) : (eq ? 0 : 1));
      }
      return -1;
    }
  }
  ConstIntVal ci = eval_const_int(c, nid, depth + 1u);
  if (ci.ok) {
    uint64_t val = (ci.t.w == 32u) ? (ci.bits & 0xFFFFFFFFULL) : ci.bits;
    return static_cast<int8_t>(val != 0ULL ? 1 : 0);
  }
  return -1;
}

static bool is_zero_int_const(TidyCtx& c, uint32_t nid) {
  if (nid == kNoNode || c.pool.nodes[nid].kind != NK_NUM) return false;
  if (is_zero_lit(c.pool.nodes[nid].text)) return true;
  NumVal nv = parse_num_val(c.pool.nodes[nid].text);
  return nv.valid && !nv.overflow_u64 && nv.val == 0ULL;
}

static bool is_safe_ptr_cast_inner(TidyCtx& c, uint32_t nid) {
  if (nid == kNoNode) return false;
  if (is_zero_int_const(c, nid)) return true;
  Type iet = c.type_of(nid, nullptr);
  return iet.k == TK_PTR || (is_int(iet) && iet.w == 64u);
}

// In a direct u32 assignment only, the mask puts the complete operand in
// [0, INT32_MAX]. A valid right shift therefore has the same value before
// conversion to the destination, even though the intermediate sign differs.
static uint32_t strip_assigned_mask_shift(TidyCtx& c, uint32_t lhs, uint32_t rhs) {
  if (!valid_node(c, lhs) || !valid_node(c, rhs)) return rhs;
  const ExprNode shift = c.pool.nodes[rhs];
  if (shift.kind != NK_BIN || !shift.text.eq_c(">>") ||
      !valid_node(c, shift.a) || !valid_node(c, shift.b) ||
      c.pool.nodes[shift.a].kind != NK_CAST || c.pool.nodes[shift.b].kind != NK_NUM) return rhs;
  const ExprNode cast = c.pool.nodes[shift.a];
  if (!valid_node(c, cast.a)) return rhs;
  const ExprNode mask = c.pool.nodes[cast.a];
  if (mask.kind != NK_BIN || !mask.text.eq_c("&") ||
      !valid_node(c, mask.a) || !valid_node(c, mask.b)) return rhs;
  const bool left_num = c.pool.nodes[mask.a].kind == NK_NUM;
  const uint32_t var = left_num ? mask.b : mask.a;
  const ExprNode& literal = c.pool.nodes[left_num ? mask.a : mask.b];
  if (c.pool.nodes[var].kind != NK_ID || literal.kind != NK_NUM) return rhs;
  const NumVal bits = parse_num_val(literal.text);
  const NumVal count = parse_num_val(c.pool.nodes[shift.b].text);
  if (!bits.valid || bits.overflow_u64 || bits.val >= (1ULL << 31) ||
      !count.valid || count.overflow_u64 || count.val >= 32u) return rhs;
  const Type ct = parse_type_arena(c.arena, cast.text);
  const Type vt = c.type_of(var, nullptr);
  const Type mt = c.type_of(cast.a, nullptr);
  if (!is_int(ct) || ct.w != 32u || !ct.s || !is_int(vt) || vt.w != 32u || vt.s ||
      !is_int(mt) || mt.w != 32u || mt.s) return rhs;
  // Do not use a separate narrowing pass as proof of the original type.
  if (!same_type(c.arena, vt, c.type_of(var, nullptr, true)) ||
      !same_type(c.arena, vt, c.type_of(lhs, nullptr, true))) return rhs;
  return c.pool.make_bin(shift.text, cast.a, shift.b);
}

static uint32_t tidy_node(TidyCtx& c, uint32_t nid, uint8_t w, uint32_t depth = 0u, bool under_bitnot = false) {
  if (!valid_node(c, nid) || depth > kMaxDepth) return nid;
  const ExprNode n = c.pool.nodes[nid]; // copy by value (pool may grow)

  if (n.kind == NK_CAST) {
    Type t = parse_type_arena(c.arena, n.text);
    uint32_t inner = n.a;
    if (t.k == TK_PTR && c.pool.nodes[inner].kind == NK_CAST) {
      uint32_t inner_a = c.pool.nodes[inner].a;
      if (!c.reexecutable || !t.str.eq_c("fn") || is_zero_int_const(c, inner_a)) {
        Type it = parse_type_arena(c.arena, c.pool.nodes[inner].text);
        if (is_int(it) && it.w == 64u) {
          Type iet = c.type_of(inner_a, nullptr);
          if (is_safe_ptr_cast_inner(c, inner_a) || (!c.reexecutable && is_int(iet) && iet.w >= 32u)) {
            uint32_t next_cast = c.pool.make_cast(n.text, inner_a);
            if (!valid_node(c, next_cast)) return nid;
            return tidy_node(c, next_cast, w, depth + 1u, under_bitnot);
          }
        }
      }
    }
    if (!c.reexecutable && t.k == TK_PTR) {
      uint32_t stripped = strip_safe_ptr_u64(c, inner);
      if (!valid_node(c, stripped)) return nid;
      if (stripped != inner) {
        uint32_t next_cast = c.pool.make_cast(n.text, stripped);
        if (!valid_node(c, next_cast)) return nid;
        return tidy_node(c, next_cast, w, depth + 1u, under_bitnot);
      }
    }
    if (c.pool.nodes[inner].kind == NK_CAST) {
      Type t2 = parse_type_arena(c.arena, c.pool.nodes[inner].text);
      Type et2 = c.type_of(c.pool.nodes[inner].a, nullptr);
      bool keep_uintptr = c.reexecutable && is_ptr_int_type(c.pool.nodes[inner].text) && !is_ptr_int_type(n.text);
      if (same_type(c.arena, t, t2)) return tidy_node(c, inner, w, depth + 1u, under_bitnot);
      if (!keep_uintptr && !(c.reexecutable && is_ptr_int_type(c.pool.nodes[inner].text)) && is_int(t) && is_int(t2) &&
          ((is_int(et2) && t2.w >= t.w) || is_bool_expr(c, c.pool.nodes[inner].a))) {
        uint32_t next_cast = c.pool.make_cast(n.text, c.pool.nodes[inner].a);
        if (!valid_node(c, next_cast)) return nid;
        return tidy_node(c, next_cast, w, depth + 1u, under_bitnot);
      }
    }
    uint8_t inner_w = is_int(t) ? ((w != 0u && w < t.w) ? w : t.w) : 0u;
    uint32_t e = tidy_node(c, inner, (is_int(t) && is_int(c.type_of(inner, nullptr))) ? inner_w : 0u, depth + 1u, under_bitnot);
    if (!valid_node(c, e)) return nid;
    if (t.k == TK_PTR) {
      bool did_direct = false;
      if (c.pool.nodes[e].kind == NK_CAST) {
        uint32_t ea = c.pool.nodes[e].a;
        if (!c.reexecutable || !t.str.eq_c("fn") || is_zero_int_const(c, ea)) {
          Type et2 = parse_type_arena(c.arena, c.pool.nodes[e].text);
          if (is_int(et2) && et2.w == 64u && is_safe_ptr_cast_inner(c, ea)) {
            e = ea;
            did_direct = true;
          }
        }
      }
      if (!did_direct) e = strip_safe_ptr_u64(c, e);
      if (!valid_node(c, e)) return nid;
    }
    if (c.pool.nodes[e].kind == NK_CAST) {
      Type t2 = parse_type_arena(c.arena, c.pool.nodes[e].text);
      Type et2 = c.type_of(c.pool.nodes[e].a, nullptr);
      bool keep_uintptr = c.reexecutable && is_ptr_int_type(c.pool.nodes[e].text) && !is_ptr_int_type(n.text);
      if (same_type(c.arena, t, t2)) return e;
      if (t.k == TK_FLOAT && t.w == 32u && t2.k == TK_FLOAT && t2.w == 64u && et2.k == TK_FLOAT && et2.w == 32u) {
        return c.pool.nodes[e].a;
      }
      uint32_t ee = c.pool.nodes[e].a;
      bool non_int_chain = (c.pool.nodes[ee].kind == NK_CAST && !is_int(c.type_of(c.pool.nodes[ee].a, nullptr)));
      if (!keep_uintptr && !(c.reexecutable && is_ptr_int_type(c.pool.nodes[e].text)) && is_int(t) && is_int(t2) && !non_int_chain &&
          ((is_int(et2) && t2.w >= t.w) || is_bool_expr(c, ee))) e = ee;
    }
    uint32_t out = c.pool.make_cast(n.text, e);
    if (!valid_node(c, out)) return nid;
    return same_value_cast(c, out, w) ? e : out;
  }

  if (is_modular_node(c.pool, nid) && w != 0u) {
    uint32_t out = kNoNode;
    if (n.kind == NK_BIN) {
      uint32_t tl = tidy_node(c, n.a, w, depth + 1u, under_bitnot);
      uint32_t tr = tidy_node(c, n.b, n.text.eq_c("<<") ? 0u : w, depth + 1u, under_bitnot);
      if (!valid_node(c, tl) || !valid_node(c, tr)) return nid;
      out = c.pool.make_bin(n.text, tl, tr);
    } else {
      uint32_t inner_u = tidy_node(c, n.a, w, depth + 1u, under_bitnot || n.text.eq_c("~"));
      if (!valid_node(c, inner_u)) return nid;
      out = c.pool.make_un(n.text, inner_u);
    }
    if (!valid_node(c, out)) return nid;
    Type tb = c.type_of(nid, nullptr);
    Type ta = c.type_of(out, nullptr);
    auto is_bool_n = [&](uint32_t x) -> bool {
      if (x == kNoNode) return false;
      const ExprNode& xn = c.pool.nodes[x];
      return (xn.kind == NK_BIN && is_cmp_logic_op(xn.text)) || (xn.kind == NK_UN && xn.text.eq_c("!"));
    };
    bool safe_bool_add = false;
    if (c.pool.nodes[out].kind == NK_BIN && (n.text.eq_c("+") || n.text.eq_c("-"))) {
      uint32_t ol = c.pool.nodes[out].a, or_ = c.pool.nodes[out].b;
      if (is_bool_n(ol) && c.pool.nodes[or_].kind == NK_NUM) {
        NumVal nv = parse_num_val(c.pool.nodes[or_].text);
        if (nv.valid && !nv.overflow_u64 && nv.val < (1ULL << 30)) safe_bool_add = true;
      } else if (n.text.eq_c("+") && is_bool_n(or_) && c.pool.nodes[ol].kind == NK_NUM) {
        NumVal nv = parse_num_val(c.pool.nodes[ol].text);
        if (nv.valid && !nv.overflow_u64 && nv.val < (1ULL << 30)) safe_bool_add = true;
      }
    }
    if (is_int(tb) && !tb.s && is_int(ta) && ta.s &&
        !(n.text.eq_c("&") || n.text.eq_c("|") || n.text.eq_c("^") || n.text.eq_c("~")) &&
        !safe_bool_add) {
      if (n.kind == NK_BIN) {
        uint32_t tl0 = tidy_node(c, n.a, 0u, depth + 1u, under_bitnot);
        uint32_t tr0 = tidy_node(c, n.b, 0u, depth + 1u, under_bitnot);
        if (!valid_node(c, tl0) || !valid_node(c, tr0)) return nid;
        out = c.pool.make_bin(n.text, tl0, tr0);
      } else {
        uint32_t iu0 = tidy_node(c, n.a, 0u, depth + 1u, under_bitnot || n.text.eq_c("~"));
        if (!valid_node(c, iu0)) return nid;
        out = c.pool.make_un(n.text, iu0);
      }
    }
    if (!valid_node(c, out)) return nid;
    return c.pool.nodes[out].kind == NK_BIN ? tidy_bin(c, c.pool.nodes[out].text, c.pool.nodes[out].a, c.pool.nodes[out].b, under_bitnot) : out;
  }

  if (n.kind == NK_TERN) {
    uint32_t tc_node = strip_bool_cond_cast(c, tidy_node(c, n.a, 0u, depth + 1u, under_bitnot));
    uint32_t ta_node = tidy_node(c, n.b, w, depth + 1u, under_bitnot);
    uint32_t tb_node = tidy_node(c, n.c, w, depth + 1u, under_bitnot);
    if (!valid_node(c, tc_node) || !valid_node(c, ta_node) || !valid_node(c, tb_node)) return nid;
    auto strip_u64_tern_branch = [&](uint32_t br, uint32_t other) -> uint32_t {
      if (c.pool.nodes[br].kind != NK_CAST) return br;
      if (c.reexecutable && is_uintptr_or_size(c.pool.nodes[br].text)) return br;
      Type ct = parse_type_arena(c.arena, c.pool.nodes[br].text);
      if (!(is_int(ct) && ct.w == 64u && !ct.s)) return br;
      Type ot = c.type_of(other, nullptr);
      if (!(is_int(ot) && ot.w == 64u && !ot.s)) return br;
      uint32_t inner = c.pool.nodes[br].a;
      if (is_float_wrap(c, inner)) return br;
      Type et = c.type_of(inner, nullptr);
      if (!is_int(et) || et.w > 64u) return br;
      if (c.reexecutable && c.pool.nodes[inner].kind == NK_CAST &&
          is_uintptr_type(c.pool.nodes[inner].text)) return br;
      return inner;
    };
    ta_node = strip_u64_tern_branch(ta_node, tb_node);
    tb_node = strip_u64_tern_branch(tb_node, ta_node);
    int8_t cv = eval_const_bool(c, tc_node);
    if (cv >= 0) {
      uint32_t chosen = (cv == 1) ? ta_node : tb_node;
      Type ta = c.type_of(ta_node, nullptr);
      Type tb = c.type_of(tb_node, nullptr);
      Type tch = c.type_of(chosen, nullptr);
      Type tt = (ta.k == TK_PTR && tb.k == TK_PTR)
                    ? (same_type(c.arena, ta, tb) ? ta : make_ptr_c("?"))
                    : arith_type(ta, tb);
      if (same_type(c.arena, tch, tt) ||
          (w != 0u && is_int(tch) && is_int(tt) && tch.w >= w && tt.w >= w)) {
        return chosen;
      }
      if (is_int(tt) && tt.w == 32u && !tt.s && is_int(tch) && tch.w == 32u && tch.s) {
        return c.pool.make_cast(str_c(c.reexecutable ? "uint32_t" : "unsigned int"), chosen);
      }
    }
    return c.pool.make_tern(tc_node, ta_node, tb_node);
  }

  if (n.kind == NK_BIN && (n.text.eq_c("==") || n.text.eq_c("!="))) {
    uint32_t l = tidy_node(c, n.a, 0u, depth + 1u, under_bitnot);
    uint32_t r = tidy_node(c, n.b, 0u, depth + 1u, under_bitnot);
    if (!valid_node(c, l) || !valid_node(c, r)) return nid;
    auto strip_eq_side = [&](uint32_t side, uint32_t other) -> uint32_t {
      Type ot = c.type_of(other, nullptr);
      bool other_zero = c.pool.nodes[other].kind == NK_NUM && is_zero_lit(c.pool.nodes[other].text);
      bool lit = false;
      if (c.pool.nodes[other].kind == NK_NUM) {
        NumVal ov = parse_num_val(c.pool.nodes[other].text);
        if (ov.valid && ov.suf.empty() && !ov.overflow_u64 && ov.val < (1ULL << 31)) {
          bool all_dec = !ov.raw.empty();
          for (uint32_t k = 0u; k < ov.raw.n; ++k) {
            if (!is_digit(ov.raw.p[k])) { all_dec = false; break; }
          }
          if (all_dec) lit = true;
        }
      }
      if (c.pool.nodes[side].kind == NK_BIN && c.pool.nodes[side].text.eq_c("&") &&
          (lit || (is_int(ot) && ot.w == 32u))) {
        auto strip_mc = [&](uint32_t a, uint32_t b) -> uint32_t {
          if (c.pool.nodes[a].kind != NK_CAST) return a;
          Type ct = parse_type_arena(c.arena, c.pool.nodes[a].text);
          Type et = c.type_of(c.pool.nodes[a].a, nullptr);
          if (is_int(ct) && ct.w == 32u && !ct.s && is_cur_u32(c, c.pool.nodes[a].a) &&
              fits32_now(c, b) && other_zero) return c.pool.nodes[a].a;
          if (c.pool.nodes[b].kind == NK_NUM) {
            NumVal bv = parse_num_val(c.pool.nodes[b].text);
            if (bv.valid && !bv.overflow_u64 && bv.val < (1ULL << 31)) {
              if (is_int(ct) && ct.w == 32u && !ct.s && is_int(et) && et.w == 32u && et.s) return c.pool.nodes[a].a;
              if (is_int(ct) && ct.w == 32u && !ct.s && is_cur_u32(c, c.pool.nodes[a].a)) return c.pool.nodes[a].a;
              if (is_int(ct) && ct.w == 64u && is_int(et) && et.w >= 32u) return c.pool.nodes[a].a;
            }
          }
          return a;
        };
        uint32_t sl = strip_mc(c.pool.nodes[side].a, c.pool.nodes[side].b);
        uint32_t sr = strip_mc(c.pool.nodes[side].b, sl);
        if (sl != c.pool.nodes[side].a || sr != c.pool.nodes[side].b) {
          return c.pool.make_bin(str_c("&"), sl, sr);
        }
        return side;
      }
      if (c.pool.nodes[side].kind != NK_CAST) return side;
      Type t = parse_type_arena(c.arena, c.pool.nodes[side].text);
      uint32_t se = c.pool.nodes[side].a;
      Type et = c.type_of(se, nullptr);
      if (is_int(t) && t.w == 32u && !t.s && et.k == TK_UNKNOWN &&
          c.pool.nodes[se].kind == NK_CALL && c.pool.nodes[c.pool.nodes[se].a].kind == NK_ID &&
          other_zero) {
        Str fn = c.pool.nodes[c.pool.nodes[se].a].text;
        if (c.find_var(fn) < 0) {
          const hex_known_sigs::KnownSig* ks = hex_known_sigs::lookup(fn.p, fn.n);
          if ((ks && ks->ret == hex_known_sigs::RET_INT) || is_zero_eq_int_call(fn)) return se;
        }
      }
      if (!is_int(t) || !is_int(et) || t.w < 32u) return side;
      if (t.w == et.w && (lit || (is_int(ot) && ot.w == t.w))) return se;
      if (t.w > et.w && et.w >= 32u && lit) return se;
      if (t.w == 32u && !t.s && (is_cur_u32(c, se) || fits32_now(c, se))) {
        if ((is_int(ot) && !ot.s) ||
            (c.pool.nodes[other].kind == NK_NUM && parse_num_val(c.pool.nodes[other].text).valid &&
             !parse_num_val(c.pool.nodes[other].text).overflow_u64 &&
             parse_num_val(c.pool.nodes[other].text).val < (1ULL << 32))) {
          return se;
        }
      }
      if (t.w == 32u && !t.s && is_cur_i32(c, se) && other_zero) return se;
      if (t.w == 32u && t.s && et.s && is_cur_i32(c, se)) {
        if ((is_int(ot) && ot.s) || lit) return se;
      }
      return side;
    };
    uint32_t l2 = strip_eq_side(l, r);
    if (!valid_node(c, l2)) return nid;
    uint32_t r2 = strip_eq_side(r, l2);
    if (!valid_node(c, r2)) return nid;
    auto is_zero_n = [&](uint32_t x) -> bool {
      return valid_node(c, x) && c.pool.nodes[x].kind == NK_NUM && is_zero_lit(c.pool.nodes[x].text);
    };
    auto strip_void_ptr = [&](uint32_t x) -> uint32_t {
      if (!valid_node(c, x)) return x;
      if (c.pool.nodes[x].kind == NK_CAST) {
        Type ct = parse_type_arena(c.arena, c.pool.nodes[x].text);
        if (ct.k == TK_PTR && ct.str.eq_c("void") &&
            (c.type_of(c.pool.nodes[x].a, nullptr).k == TK_PTR || is_zero_n(c.pool.nodes[x].a))) {
          return c.pool.nodes[x].a;
        }
      }
      return x;
    };
    Type lt2 = c.type_of(l2, nullptr), rt2 = c.type_of(r2, nullptr);
    bool r_ptr_or_64 = (is_int(rt2) && rt2.w == 64u) || rt2.k == TK_PTR || is_zero_n(r2);
    bool l_ptr_or_64 = (is_int(lt2) && lt2.w == 64u) || lt2.k == TK_PTR || is_zero_n(l2);
    if (r_ptr_or_64) l2 = strip_void_ptr(strip_direct_ptr_u64(c, l2));
    if (l_ptr_or_64) r2 = strip_void_ptr(strip_direct_ptr_u64(c, r2));
    if (!valid_node(c, l2) || !valid_node(c, r2)) return nid;
    return tidy_bin(c, n.text, l2, r2, under_bitnot);
  }

  if (n.kind == NK_ASG) {
    if (n.text.eq_c("=") && c.pool.nodes[n.a].kind == NK_ID) {
      int32_t lvid = c.find_var(c.pool.nodes[n.a].text);
      if (lvid >= 0 && !c.vars[static_cast<uint32_t>(lvid)].ptr_text.empty() && c.pool.nodes[n.b].kind == NK_CAST) {
        Type rt = parse_type_arena(c.arena, c.pool.nodes[n.b].text);
        if (is_int(rt) && rt.w == 64u) {
          return c.pool.make_asg(n.text, n.a, tidy_node(c, c.pool.nodes[n.b].a, 0u, depth + 1u, under_bitnot));
        }
      }
    }
    Type lt = c.type_of(n.a, nullptr);
    uint8_t cut = (is_int(lt) && is_compound_mod_op(n.text)) ? lt.w : 0u;
    uint32_t rhs = tidy_node(c, n.b, cut, depth + 1u, under_bitnot);
    if (!valid_node(c, rhs)) return nid;
    if (n.text.eq_c("=")) {
      if (c.pool.nodes[n.a].kind == NK_ID && is_int(lt) && lt.w == 32u && !lt.s) {
        rhs = strip_assigned_mask_shift(c, n.a, rhs);
        if (!valid_node(c, rhs)) return nid;
      }
      rhs = strip_sink_cast(c, rhs, lt);
      if (!valid_node(c, rhs)) return nid;
      if (lt.k == TK_PTR) rhs = strip_direct_ptr_u64(c, rhs);
      else if (is_int(lt) && lt.w == 64u) rhs = lt.s ? strip_safe_ptr_u64(c, rhs) : strip_sink_ptr_u64(c, rhs);
      if (!valid_node(c, rhs)) return nid;
    } else if (is_compound_mod_op(n.text) && is_int(lt) && c.pool.nodes[rhs].kind == NK_CAST) {
      Type ct = parse_type_arena(c.arena, c.pool.nodes[rhs].text);
      uint32_t re = c.pool.nodes[rhs].a;
      Type et = c.type_of(re, nullptr);
      if (is_int(ct) && !is_float_wrap(c, re)) {
        if (is_int(et) &&
            (same_type(c.arena, ct, lt) || (lt.w <= 32u && ct.w >= lt.w) ||
             (lt.w == 64u && ct.w == 32u && !ct.s && fits32_now(c, re)))) {
          rhs = re;
        } else if (et.k == TK_UNKNOWN && c.pool.nodes[re].kind == NK_CALL && lt.w <= 32u && ct.w >= lt.w) {
          rhs = re;
        }
      }
    }
    return c.pool.make_asg(n.text, tidy_node(c, n.a, 0u, depth + 1u, under_bitnot), rhs);
  }

  switch (n.kind) {
    case NK_UN: {
      uint32_t inner = tidy_node(c, n.a, 0u, depth + 1u, under_bitnot || n.text.eq_c("~"));
      if (!valid_node(c, inner)) return nid;
      if (n.text.eq_c("!")) inner = strip_bool_cond_cast(c, inner);
      return c.pool.make_un(n.text, inner);
    }
    case NK_POST: {
      ExprNode nn = n;
      nn.a = tidy_node(c, n.a, 0u, depth + 1u);
      return c.pool.add(nn);
    }
    case NK_MEM: {
      ExprNode nn = n;
      nn.a = tidy_node(c, n.a, 0u, depth + 1u);
      return c.pool.add(nn);
    }
    case NK_BIN: {
      uint32_t tl = tidy_node(c, n.a, 0u, depth + 1u, under_bitnot);
      uint32_t tr = tidy_node(c, n.b, 0u, depth + 1u, under_bitnot);
      if (!valid_node(c, tl) || !valid_node(c, tr)) return nid;
      if (n.text.eq_c("&&") || n.text.eq_c("||")) {
        tl = strip_bool_cond_cast(c, tl);
        tr = strip_bool_cond_cast(c, tr);
      }
      return tidy_bin(c, n.text, tl, tr, under_bitnot);
    }
    case NK_IDX: {
      uint32_t idx = tidy_node(c, n.b, 0u, depth + 1u);
      if (!valid_node(c, idx)) return nid;
      while (c.pool.nodes[idx].kind == NK_CAST && !(c.reexecutable && is_ptr_int_type(c.pool.nodes[idx].text))) {
        Type ct = parse_type_arena(c.arena, c.pool.nodes[idx].text);
        Type et = c.type_of(c.pool.nodes[idx].a, nullptr);
        if (is_int(ct) && ct.w == 64u && is_int(et) && et.w <= 64u) idx = c.pool.nodes[idx].a;
        else break;
      }
      ExprNode nn = n;
      nn.a = tidy_node(c, n.a, 0u, depth + 1u);
      nn.b = idx;
      return c.pool.add(nn);
    }
    case NK_CALL: {
      AVec<uint32_t> args_v;
      for (uint32_t k = 0u; k < n.c; ++k) {
        uint32_t ta = strip_direct_ptr_u64(c, tidy_node(c, c.pool.call_args[n.b + k], 0u, depth + 1u));
        if (!valid_node(c, ta)) return nid;
        args_v.push(c.arena, ta);
        if (c.arena.oom) return nid;
      }
      const ExprNode& fn = c.pool.nodes[n.a];
      Str fname = (fn.kind == NK_ID && c.find_var(fn.text) < 0) ? fn.text : Str{nullptr, 0u};
      if (!fname.empty()) {
        const hex_known_sigs::KnownSig* ks = hex_known_sigs::lookup(fname.p, fname.n);
        HelperSig hs{};
        bool has_hs = lookup_helper_sig(fname, &hs);
        if (ks && (ks->flags & 1u) == 0u && (ks->flags & 2u) != 0u && ks->param_count == args_v.len) {
          for (uint32_t k = 0u; k < args_v.len && k < ks->param_count; ++k) {
            uint8_t pk = ks->params[k];
            uint32_t a = args_v[k];
            if (c.pool.nodes[a].kind != NK_CAST) continue;
            Type ct = parse_type_arena(c.arena, c.pool.nodes[a].text);
            uint32_t ae = c.pool.nodes[a].a;
            Type et = c.type_of(ae, nullptr);
            if (pk == hex_known_sigs::PK_PTR && ct.k == TK_PTR) {
              if (c.pool.nodes[ae].kind == NK_NUM && is_zero_lit(c.pool.nodes[ae].text)) {
                args_v[k] = ae;
              } else if (is_void_ptr_call(fname) && ct.str.eq_c("void") &&
                         (et.k == TK_PTR || (!c.reexecutable && is_int(et) && et.w == 64u && c.pool.nodes[ae].kind != NK_NUM))) {
                args_v[k] = ae;
              } else if (is_char_ptr_call(fname) && ct.str.eq_c("char") &&
                         ((et.k == TK_PTR && (!c.reexecutable || et.str.eq_c("char"))) ||
                          (!c.reexecutable && is_int(et) && et.w == 64u && c.pool.nodes[ae].kind != NK_NUM))) {
                args_v[k] = ae;
              }
            } else if ((pk == hex_known_sigs::PK_INT || pk == hex_known_sigs::PK_SIZE) &&
                       (is_int(et) || c.pool.nodes[ae].kind == NK_NUM)) {
              if (c.reexecutable && c.pool.nodes[a].text.trim().eq_c("size_t")) continue;
              Type want = (pk == hex_known_sigs::PK_INT) ? kI32 : kU64;
              if (same_type(c.arena, ct, want)) args_v[k] = ae;
            }
          }
        } else if (!c.self_name.empty() && fname.eq(c.self_name) && args_v.len == c.param_vids.len) {
          for (uint32_t k = 0u; k < args_v.len; ++k) {
            args_v[k] = strip_sink_cast(c, args_v[k], c.vars[c.param_vids[k]].live_type);
            if (!valid_node(c, args_v[k])) return nid;
          }
        } else if (has_hs && hs.param_count == args_v.len) {
          for (uint32_t k = 0u; k < args_v.len && k < hs.param_count; ++k) {
            uint32_t a = args_v[k];
            if (c.pool.nodes[a].kind != NK_CAST) continue;
            Type want = hs.params[k];
            Type ct = parse_type_arena(c.arena, c.pool.nodes[a].text);
            uint32_t ae = c.pool.nodes[a].a;
            Type et = c.type_of(ae, nullptr);
            if (want.k == TK_PTR && ct.k == TK_PTR) {
              if ((c.pool.nodes[ae].kind == NK_NUM && is_zero_lit(c.pool.nodes[ae].text)) ||
                  (want.str.eq_c("void") && ct.str.eq_c("void") && et.k == TK_PTR)) {
                args_v[k] = ae;
              }
            } else if (is_int(want) && same_type(c.arena, ct, want) &&
                       (is_int(et) || c.pool.nodes[ae].kind == NK_NUM)) {
              args_v[k] = ae;
            }
          }
        }
      }

      // Non-varargs vs varargs rules (L2406-2454)
      bool is_va = !fname.empty() && is_varargs_call(fname);
      if (!is_va) {
        for (uint32_t k = 0u; k < args_v.len; ++k) {
          uint32_t a = args_v[k];
          if (c.pool.nodes[a].kind != NK_CAST) continue;
          Type ct = parse_type_arena(c.arena, c.pool.nodes[a].text);
          uint32_t ae = c.pool.nodes[a].a;
          Type et = c.type_of(ae, nullptr);
          if (ct.k == TK_PTR && ct.str.eq_c("void") && et.k == TK_PTR) {
            args_v[k] = ae;
          } else if (ct.k == TK_PTR && ct.str.eq_c("_BYTE") && et.k == TK_PTR &&
                     (et.str.eq_c("unsigned __int8") || et.str.eq_c("uint8_t") || et.str.eq_c("_BYTE"))) {
            args_v[k] = ae;
          } else if (ct.k == TK_PTR && c.pool.nodes[ae].kind == NK_NUM && is_zero_lit(c.pool.nodes[ae].text)) {
            // Exclude only ^void\s*\*\s*\(\*\)
            Str ct_raw = c.pool.nodes[a].text.trim();
            bool is_void_ptr_fn = false;
            if (ct_raw.starts_with_c("void")) {
              uint32_t p = 4u;
              while (p < ct_raw.n && is_ws(ct_raw.p[p])) ++p;
              if (p < ct_raw.n && ct_raw.p[p] == '*') {
                ++p;
                while (p < ct_raw.n && is_ws(ct_raw.p[p])) ++p;
                if (p + 3u <= ct_raw.n && bytes_eq(ct_raw.p + p, "(*)", 3u)) is_void_ptr_fn = true;
              }
            }
            if (!is_void_ptr_fn) args_v[k] = ae;
          }
        }
      } else {
        // FIXED_VARIADIC_PARAMS
        for (uint32_t k = 0u; k < args_v.len; ++k) {
          Type want;
          if (!lookup_fixed_variadic_param(fname, k, &want)) continue;
          uint32_t a = args_v[k];
          if (c.pool.nodes[a].kind != NK_CAST) continue;
          Type ct = parse_type_arena(c.arena, c.pool.nodes[a].text);
          uint32_t ae = c.pool.nodes[a].a;
          Type et = c.type_of(ae, nullptr);
          if (is_int(ct)) {
            bool drop = false;
            if (c.pool.nodes[ae].kind == NK_NUM) {
              NumVal nv = parse_num_val(c.pool.nodes[ae].text);
              uint32_t bits = want.s ? (want.w - 1u) : want.w;
              if (nv.valid && !nv.overflow_u64 && (bits >= 64u || nv.val < (1ULL << bits))) drop = true;
            }
            if (!drop && same_type(c.arena, ct, want) && is_int(et)) drop = true;
            if (drop) args_v[k] = ae;
          }
        }
        // Scan printf format string if PRINTF_VARARGS (supporting masked __hexlitN__ literals)
        int32_t fmt_idx = -1;
        Str fmt_str{nullptr, 0u};
        uint8_t fmt_is_32[32];
        uint32_t fmt_spec_cnt = 0u;
        if (is_printf_varargs_call(fname)) {
          for (uint32_t k = 0u; k < args_v.len; ++k) {
            const ExprNode& an = c.pool.nodes[args_v[k]];
            if (an.kind == NK_STR) {
              fmt_idx = static_cast<int32_t>(k);
              fmt_str = an.text;
              break;
            }
            if (an.kind == NK_ID && is_hexlit_name(an.text)) {
              Str resolved = c.resolve_hexlit(c.cur_rec_idx, an.text);
              if (resolved.n >= 2u && resolved.p[0] == '"') {
                fmt_idx = static_cast<int32_t>(k);
                fmt_str = resolved;
                break;
              }
            }
          }
          if (fmt_idx >= 0) {
            Str fs = fmt_str;
            for (uint32_t p = 0u; p + 1u < fs.n && fmt_spec_cnt < 32u; ++p) {
              if (fs.p[p] != '%') continue;
              if (fs.p[p + 1u] == '%') { ++p; continue; }
              uint32_t q = p + 1u;
              uint32_t star_cnt = 0u;
              while (q < fs.n && (fs.p[q] == '-' || fs.p[q] == '+' || fs.p[q] == ' ' || fs.p[q] == '#' ||
                                  fs.p[q] == '0' || is_digit(fs.p[q]) || fs.p[q] == '.' || fs.p[q] == '*')) {
                if (fs.p[q] == '*') ++star_cnt;
                ++q;
              }
              bool long_mod = false;
              while (q < fs.n && (fs.p[q] == 'l' || fs.p[q] == 'h' || fs.p[q] == 'j' || fs.p[q] == 'z' ||
                                  fs.p[q] == 't' || fs.p[q] == 'q' || fs.p[q] == 'L')) {
                if (fs.p[q] != 'h') long_mod = true;
                ++q;
              }
              if (q < fs.n && fmt_spec_cnt < 32u) {
                char sp = fs.p[q];
                bool is_int_sp = (sp == 'd' || sp == 'i' || sp == 'u' || sp == 'o' || sp == 'x' || sp == 'X' || sp == 'c');
                bool is_valid_sp = is_int_sp || sp == 'f' || sp == 'F' || sp == 'e' || sp == 'E' ||
                                   sp == 'g' || sp == 'G' || sp == 'a' || sp == 'A' ||
                                   sp == 's' || sp == 'p' || sp == 'n';
                if (is_valid_sp) {
                  for (uint32_t sc = 0u; sc < star_cnt && fmt_spec_cnt < 32u; ++sc) {
                    fmt_is_32[fmt_spec_cnt++] = 1u;
                  }
                  if (fmt_spec_cnt < 32u) {
                    fmt_is_32[fmt_spec_cnt++] = (!long_mod && is_int_sp) ? 1u : 0u;
                  }
                  p = q;
                }
              }
            }
          }
        }
        for (uint32_t k = 0u; k < args_v.len; ++k) {
          uint32_t a = args_v[k];
          if (c.pool.nodes[a].kind != NK_CAST) continue;
          // #10197 C5-005 (part3-c5.test.mjs): the fixed parameters
          // were handled above. Keep (size_t)a for %zu even on 64-bit ABIs.
          if (c.pool.nodes[a].text.trim().eq_c("size_t")) continue;
          Type ct = parse_type_arena(c.arena, c.pool.nodes[a].text);
          uint32_t ae = c.pool.nodes[a].a;
          Type et = c.type_of(ae, nullptr);
          if (ct.k == TK_PTR && (ct.str.eq_c("void") || ct.str.eq_c("char")) &&
              ((et.k == TK_PTR && (!c.reexecutable || ct.str.eq_c("void") || et.str.eq_c("char"))) ||
               (!c.reexecutable && is_int(et) && et.w == 64u && c.pool.nodes[ae].kind != NK_NUM))) {
            args_v[k] = ae;
          } else if (is_int(ct) && ct.w == 64u && !is_float_wrap(c, ae) &&
                     ((is_int(et) && et.w == 64u) || (et.k == TK_UNKNOWN && is_sub_call(c, ae)))) {
            args_v[k] = ae;
          } else if (is_int(ct) && ct.w == 32u && !is_float_wrap(c, ae)) {
            bool drop = (is_int(et) && (et.w == 32u || (ct.s && et.w < 32u))) ||
                        (et.k == TK_UNKNOWN && c.pool.nodes[ae].kind == NK_CALL) ||
                        (!ct.s && is_cur_u32(c, ae)) ||
                        (ct.s && is_cur_i32(c, ae));
            if (!drop && is_int(et) && et.w <= 32u &&
                fmt_idx >= 0 && static_cast<int32_t>(k) > fmt_idx) {
              uint32_t si = k - static_cast<uint32_t>(fmt_idx) - 1u;
              if (si < fmt_spec_cnt && fmt_is_32[si]) drop = true;
            }
            if (drop) args_v[k] = ae;
          }
        }
      }

      uint32_t aoff = c.pool.call_args.len;
      for (uint32_t k = 0u; k < args_v.len; ++k) {
        c.pool.call_args.push(c.arena, args_v[k]);
        if (c.arena.oom) return nid;
      }
      uint32_t fn_n = tidy_node(c, n.a, 0u, depth + 1u);
      if (!valid_node(c, fn_n)) return nid;
      ExprNode nn;
      nn.kind = NK_CALL;
      nn.a = fn_n;
      nn.b = aoff;
      nn.c = args_v.len;
      return c.pool.add(nn);
    }
    default:
      return nid;
  }
}

static uint32_t rewrite_lit_casts(TidyCtx& c, uint32_t nid, uint32_t depth = 0u) {
  if (!valid_node(c, nid) || depth > kMaxDepth) return nid;
  const ExprNode n = c.pool.nodes[nid];
  switch (n.kind) {
    case NK_CAST: {
      uint32_t na = rewrite_lit_casts(c, n.a, depth + 1u);
      if (!valid_node(c, na)) return nid;
      uint32_t cur = (na != n.a) ? c.pool.make_cast(n.text, na) : nid;
      if (!valid_node(c, cur)) return nid;
      return literal_cast_to_suffix(c, cur);
    }
    case NK_UN:
    case NK_POST:
    case NK_MEM: {
      uint32_t na = rewrite_lit_casts(c, n.a, depth + 1u);
      return (na != n.a) ? c.pool.clone_with_a(nid, na) : nid;
    }
    case NK_BIN:
    case NK_ASG:
    case NK_IDX: {
      uint32_t na = rewrite_lit_casts(c, n.a, depth + 1u);
      uint32_t nb = rewrite_lit_casts(c, n.b, depth + 1u);
      return (na != n.a || nb != n.b) ? c.pool.clone_with_ab(nid, na, nb) : nid;
    }
    case NK_TERN: {
      uint32_t na = rewrite_lit_casts(c, n.a, depth + 1u);
      uint32_t nb = rewrite_lit_casts(c, n.b, depth + 1u);
      uint32_t nc = rewrite_lit_casts(c, n.c, depth + 1u);
      return (na != n.a || nb != n.b || nc != n.c) ? c.pool.make_tern(na, nb, nc) : nid;
    }
    case NK_CALL: {
      uint32_t nf = rewrite_lit_casts(c, n.a, depth + 1u);
      if (!valid_node(c, nf)) return nid;
      bool ch = (nf != n.a);
      AVec<uint32_t> av;
      for (uint32_t k = 0u; k < n.c; ++k) {
        uint32_t oa = c.pool.call_args[n.b + k];
        uint32_t na = rewrite_lit_casts(c, oa, depth + 1u);
        if (!valid_node(c, na)) return nid;
        if (na != oa) ch = true;
        av.push(c.arena, na);
        if (c.arena.oom) return nid;
      }
      if (!ch) return nid;
      uint32_t aoff = c.pool.call_args.len;
      for (uint32_t k = 0u; k < av.len; ++k) {
        c.pool.call_args.push(c.arena, av[k]);
        if (c.arena.oom) return nid;
      }
      ExprNode nn = n;
      nn.a = nf; nn.b = aoff; nn.c = av.len;
      return c.pool.add(nn);
    }
    default:
      return nid;
  }
}

static uint32_t strip_same_width_eq_casts(TidyCtx& c, uint32_t nid, uint32_t depth = 0u) {
  if (!valid_node(c, nid) || depth > kMaxDepth) return nid;
  const ExprNode n = c.pool.nodes[nid];
  switch (n.kind) {
    case NK_BIN: {
      uint32_t l = strip_same_width_eq_casts(c, n.a, depth + 1u);
      uint32_t r = strip_same_width_eq_casts(c, n.b, depth + 1u);
      if (!valid_node(c, l) || !valid_node(c, r)) return nid;
      if (n.text.eq_c("==") || n.text.eq_c("!=")) {
        auto try_strip = [&](uint32_t side, uint32_t other) -> uint32_t {
          if (c.pool.nodes[side].kind != NK_CAST) return side;
          if (c.reexecutable && is_ptr_int_type(c.pool.nodes[side].text)) return side;
          Type ct = parse_type_arena(c.arena, c.pool.nodes[side].text);
          Type it = c.type_of(c.pool.nodes[side].a, nullptr);
          Type rt = c.type_of(other, nullptr);
          if (can_drop_same_width_eq_cast(ct, it, rt)) {
            return c.pool.nodes[side].a;
          }
          return side;
        };
        l = try_strip(l, r);
        r = try_strip(r, l);
      }
      return (l != n.a || r != n.b) ? c.pool.make_bin(n.text, l, r) : nid;
    }
    case NK_CAST:
    case NK_UN: {
      uint32_t na = strip_same_width_eq_casts(c, n.a, depth + 1u);
      return (na != n.a) ? c.pool.clone_with_a(nid, na) : nid;
    }
    case NK_ASG: {
      uint32_t nb = strip_same_width_eq_casts(c, n.b, depth + 1u);
      return (nb != n.b) ? c.pool.clone_with_ab(nid, n.a, nb) : nid;
    }
    case NK_TERN: {
      uint32_t na = strip_same_width_eq_casts(c, n.a, depth + 1u);
      uint32_t nb = strip_same_width_eq_casts(c, n.b, depth + 1u);
      uint32_t nc = strip_same_width_eq_casts(c, n.c, depth + 1u);
      return (na != n.a || nb != n.b || nc != n.c) ? c.pool.make_tern(na, nb, nc) : nid;
    }
    case NK_CALL: {
      bool ch = false;
      AVec<uint32_t> av;
      for (uint32_t k = 0u; k < n.c; ++k) {
        uint32_t oa = c.pool.call_args[n.b + k];
        uint32_t na = strip_same_width_eq_casts(c, oa, depth + 1u);
        if (!valid_node(c, na)) return nid;
        if (na != oa) ch = true;
        av.push(c.arena, na);
        if (c.arena.oom) return nid;
      }
      if (!ch) return nid;
      uint32_t aoff = c.pool.call_args.len;
      for (uint32_t k = 0u; k < av.len; ++k) {
        c.pool.call_args.push(c.arena, av[k]);
        if (c.arena.oom) return nid;
      }
      ExprNode nn = n;
      nn.b = aoff; nn.c = av.len;
      return c.pool.add(nn);
    }
    default:
      return nid;
  }
}

static uint32_t strip_redundant_int32_casts(TidyCtx& c, uint32_t nid, uint32_t depth = 0u) {
  if (!valid_node(c, nid) || depth > kMaxDepth) return nid;
  const ExprNode n = c.pool.nodes[nid];
  switch (n.kind) {
    case NK_CAST: {
      uint32_t na = strip_redundant_int32_casts(c, n.a, depth + 1u);
      if (!valid_node(c, na)) return nid;
      uint32_t cur = (na != n.a) ? c.pool.make_cast(n.text, na) : nid;
      if (!valid_node(c, cur)) return nid;
      if (c.reexecutable && is_uintptr_or_size(n.text)) return cur;
      if (c.reexecutable && c.pool.nodes[na].kind == NK_CAST && is_uintptr_type(c.pool.nodes[na].text)) return cur;
      if (is_float_wrap(c, na)) return cur;
      Type ct = parse_type_arena(c.arena, n.text);
      Type it = c.type_of(na, nullptr);
      if (!is_int(ct) || !is_int(it) || ct.w != 32u || it.w != 32u) return cur;
      if (!ct.s && !it.s) return na;
      if (ct.s && it.s) {
        if (c.reexecutable && c.pool.nodes[na].kind == NK_CALL) return cur;
        if (c.pool.nodes[na].kind == NK_NUM) {
          NumVal nv = parse_num_val(c.pool.nodes[na].text);
          if (nv.valid && !nv.overflow_u64 && nv.val > (1ULL << 31) && nv.val < (1ULL << 32)) return cur;
        }
        return na;
      }
      return cur;
    }
    case NK_UN:
    case NK_POST:
    case NK_MEM: {
      uint32_t na = strip_redundant_int32_casts(c, n.a, depth + 1u);
      return (na != n.a) ? c.pool.clone_with_a(nid, na) : nid;
    }
    case NK_BIN:
    case NK_ASG:
    case NK_IDX: {
      uint32_t na = strip_redundant_int32_casts(c, n.a, depth + 1u);
      uint32_t nb = strip_redundant_int32_casts(c, n.b, depth + 1u);
      return (na != n.a || nb != n.b) ? c.pool.clone_with_ab(nid, na, nb) : nid;
    }
    case NK_TERN: {
      uint32_t na = strip_redundant_int32_casts(c, n.a, depth + 1u);
      uint32_t nb = strip_redundant_int32_casts(c, n.b, depth + 1u);
      uint32_t nc = strip_redundant_int32_casts(c, n.c, depth + 1u);
      return (na != n.a || nb != n.b || nc != n.c) ? c.pool.make_tern(na, nb, nc) : nid;
    }
    case NK_CALL: {
      uint32_t nf = strip_redundant_int32_casts(c, n.a, depth + 1u);
      if (!valid_node(c, nf)) return nid;
      bool ch = (nf != n.a);
      AVec<uint32_t> av;
      for (uint32_t k = 0u; k < n.c; ++k) {
        uint32_t oa = c.pool.call_args[n.b + k];
        uint32_t na = strip_redundant_int32_casts(c, oa, depth + 1u);
        if (!valid_node(c, na)) return nid;
        if (na != oa) ch = true;
        av.push(c.arena, na);
        if (c.arena.oom) return nid;
      }
      if (!ch) return nid;
      uint32_t aoff = c.pool.call_args.len;
      for (uint32_t k = 0u; k < av.len; ++k) {
        c.pool.call_args.push(c.arena, av[k]);
        if (c.arena.oom) return nid;
      }
      ExprNode nn = n;
      nn.a = nf; nn.b = aoff; nn.c = av.len;
      return c.pool.add(nn);
    }
    default:
      return nid;
  }
}

static uint32_t strip_outer_int_cast(TidyCtx& c, uint32_t eid, const Type& target_t) {
  if (!valid_node(c, eid) || c.pool.nodes[eid].kind != NK_CAST || !is_int(target_t)) return eid;
  if (c.reexecutable && is_ptr_int_type(c.pool.nodes[eid].text)) return eid;
  Type ct = parse_type_arena(c.arena, c.pool.nodes[eid].text);
  if (!is_int(ct)) return eid;
  uint32_t inner = c.pool.nodes[eid].a;
  if (c.pool.nodes[inner].kind == NK_CAST && !is_int(c.type_of(c.pool.nodes[inner].a, nullptr))) return eid;
  if (c.reexecutable && c.pool.nodes[inner].kind == NK_CALL && target_t.w <= 32u && target_t.s) return eid;
  Type rt = c.type_of(inner, nullptr);
  bool sub = is_sub_call(c, inner);
  bool inner_ok = is_int(rt) ||
                  (rt.k == TK_UNKNOWN &&
                   ((c.pool.nodes[inner].kind == NK_CALL && (same_type(c.arena, target_t, ct) || sub)) ||
                    (target_t.w == 32u && ct.w == 32u && is_int_or_call_modular(c, inner))));
  if (!inner_ok) return eid;
  if ((target_t.w == ct.w || (sub && ct.w >= target_t.w)) &&
      (target_t.w == 32u || (target_t.w == 64u && (rt.w == 64u || rt.k == TK_UNKNOWN)))) {
    return inner;
  }
  return eid;
}

static uint32_t fold_compound_assign(TidyCtx& c, uint32_t eid) {
  if (!valid_node(c, eid)) return eid;
  const ExprNode& e = c.pool.nodes[eid];
  if (e.kind != NK_ASG || !e.text.eq_c("=") || c.pool.nodes[e.a].kind != NK_ID) return eid;
  Str lhs_name = c.pool.nodes[e.a].text;
  if (c.find_var(lhs_name) < 0) return eid;
  if (c.pool.nodes[e.b].kind != NK_BIN) return eid;
  Str op = c.pool.nodes[e.b].text;
  bool valid_op = op.eq_c("+") || op.eq_c("-") || op.eq_c("*") || op.eq_c("&") ||
                  op.eq_c("|") || op.eq_c("^") || op.eq_c("<<") || op.eq_c(">>") ||
                  op.eq_c("/") || op.eq_c("%");
  if (!valid_op) return eid;
  Type lt = c.type_of(e.a, nullptr);
  if (!is_int(lt) || !same_type(c.arena, c.type_of(e.b, nullptr), lt)) return eid;
  uint32_t bl = c.pool.nodes[e.b].a, br = c.pool.nodes[e.b].b;
  bool comm = op.eq_c("+") || op.eq_c("*") || op.eq_c("&") || op.eq_c("|") || op.eq_c("^");
  uint32_t other = kNoNode;
  if (c.pool.nodes[bl].kind == NK_ID && c.pool.nodes[bl].text.eq(lhs_name)) other = br;
  else if (comm && c.pool.nodes[br].kind == NK_ID && c.pool.nodes[br].text.eq(lhs_name)) other = bl;
  if (other == kNoNode) return eid;
  if ((op.eq_c("+") || op.eq_c("-")) && c.pool.nodes[other].kind == NK_NUM && is_one_lit(c.pool.nodes[other].text)) {
    return c.pool.make_un(str_c(op.eq_c("+") ? "++" : "--"), e.a);
  }
  StrBuf ob; ob.push_str(c.arena, op); ob.push_ch(c.arena, '=');
  return c.pool.make_asg(ob.view(), e.a, other);
}

static uint32_t polish_expr(TidyCtx& c, uint32_t nid) {
  if (!valid_node(c, nid)) return nid;
  uint32_t x = tidy_node(c, nid, 0u);
  if (!valid_node(c, x)) return nid;
  if (c.pool.nodes[x].kind == NK_ASG && c.pool.nodes[x].text.eq_c("=")) {
    Type lt = c.type_of(c.pool.nodes[x].a, nullptr);
    if (is_int(lt) && literal_cast_at_root(c, c.pool.nodes[x].b, lt.w)) {
      x = c.pool.make_asg(c.pool.nodes[x].text, c.pool.nodes[x].a, c.pool.nodes[c.pool.nodes[x].b].a);
      if (!valid_node(c, x)) return nid;
    }
  }
  x = strip_same_width_eq_casts(c, rewrite_lit_casts(c, x));
  if (!valid_node(c, x)) return nid;
  if (c.pool.nodes[x].kind == NK_ASG && c.pool.nodes[x].text.eq_c("=")) {
    uint32_t rb = c.pool.nodes[x].b;
    bool keep_uintptr = c.reexecutable && c.pool.nodes[rb].kind == NK_CAST &&
                        c.pool.nodes[c.pool.nodes[rb].a].kind == NK_CAST &&
                        is_uintptr_type(c.pool.nodes[c.pool.nodes[rb].a].text);
    if (!keep_uintptr) {
      Type lt = c.type_of(c.pool.nodes[x].a, nullptr);
      uint32_t nr = strip_outer_int_cast(c, rb, lt);
      if (nr != rb) {
        x = c.pool.make_asg(c.pool.nodes[x].text, c.pool.nodes[x].a, nr);
        if (!valid_node(c, x)) return nid;
      }
    }
  }
  return fold_compound_assign(c, x);
}

static void collect_modified(const TidyCtx& c, uint32_t nid, BitSet& out, uint32_t depth = 0u) {
  if (!valid_node(c, nid) || depth > kMaxDepth) return;
  const ExprNode& n = c.pool.nodes[nid];
  if (n.kind == NK_ASG && c.pool.nodes[n.a].kind == NK_ID) {
    int32_t vid = c.find_var(c.pool.nodes[n.a].text);
    if (vid >= 0) out.set(static_cast<uint32_t>(vid));
  } else if ((n.kind == NK_UN || n.kind == NK_POST) &&
             (n.text.eq_c("++") || n.text.eq_c("--")) && c.pool.nodes[n.a].kind == NK_ID) {
    int32_t vid = c.find_var(c.pool.nodes[n.a].text);
    if (vid >= 0) out.set(static_cast<uint32_t>(vid));
  }
  switch (n.kind) {
    case NK_CAST: case NK_UN: case NK_POST: case NK_MEM:
      collect_modified(c, n.a, out, depth + 1u); break;
    case NK_BIN: case NK_ASG: case NK_IDX:
      collect_modified(c, n.a, out, depth + 1u); collect_modified(c, n.b, out, depth + 1u); break;
    case NK_TERN:
      collect_modified(c, n.a, out, depth + 1u); collect_modified(c, n.b, out, depth + 1u);
      collect_modified(c, n.c, out, depth + 1u); break;
    case NK_CALL:
      collect_modified(c, n.a, out, depth + 1u);
      for (uint32_t k = 0u; k < n.c; ++k) collect_modified(c, c.pool.call_args[n.b + k], out, depth + 1u);
      break;
    default: break;
  }
}

static void reset_cur_state(TidyCtx& c) {
  c.cur_u32.clear();
  c.cur_i32.clear();
  c.zero_vars.clear();
  for (uint32_t i = 0u; i < c.active_for_loops.len; ++i) {
    c.cur_u32.set(c.active_for_loops[i].vid);
  }
}

static void update_cur_after_assign(TidyCtx& c, uint32_t vid, uint32_t rhs) {
  const VarInfo& v = c.vars[vid];
  // PR #10201 (test_volatile_reads). After volatile uint64_t y = 0,
  // y >> 1 still has to reload y. No stored value bounds a later read.
  if (v.is_volatile || !(is_int(v.live_type) && v.live_type.w == 64u) ||
      c.addr_taken.has(vid) || is_sp_or_dunder(v.name)) {
    c.cur_u32.reset(vid);
    c.cur_i32.reset(vid);
    c.zero_vars.reset(vid);
    return;
  }
  if (rhs != kNoNode && c.pool.nodes[rhs].kind == NK_NUM) {
    NumVal nv = parse_num_val(c.pool.nodes[rhs].text);
    if (nv.valid && !nv.overflow_u64 && nv.val == 0ULL) c.zero_vars.set(vid);
    else c.zero_vars.reset(vid);
  } else {
    c.zero_vars.reset(vid);
  }
  if (fits32_now(c, rhs)) {
    c.cur_u32.set(vid);
    c.cur_i32.reset(vid);
  } else if (fits_signed32_now(c, rhs)) {
    c.cur_i32.set(vid);
    c.cur_u32.reset(vid);
  } else {
    c.cur_u32.reset(vid);
    c.cur_i32.reset(vid);
  }
}

static bool str_replace_all(VolatileArena& arena, Str src, Str from, Str to, Str* out) {
  if (from.empty() || from.n > src.n) { *out = src; return false; }
  bool any = false;
  StrBuf sb;
  for (uint32_t i = 0u; i < src.n; ) {
    if (i + from.n <= src.n && bytes_eq(src.p + i, from.p, from.n)) {
      sb.push_str(arena, to);
      i += from.n;
      any = true;
    } else {
      sb.push_ch(arena, src.p[i++]);
    }
  }
  if (any) *out = sb.view();
  else *out = src;
  return any;
}

} // namespace

void TidyCtx::run_pass2_and_emit() {
  changed = array_promoted;
  BitSet mod_tmp;
  mod_tmp.init(arena, vars.len + 1u);

  struct IfFrame {
    uint8_t indent;
    bool tainted;
    bool in_else;
    BitSet pre_u32;
    BitSet pre_i32;
    BitSet pre_zero;
    BitSet modified;
  };
  static constexpr uint32_t kMaxIfDepth = 16u;
  IfFrame if_stack[kMaxIfDepth];
  uint32_t if_depth = 0u;
  auto copy_bs = [&](const BitSet& src_bs, BitSet& dst_bs) {
    dst_bs.clear();
    for (uint32_t v = 0u; v < vars.len; ++v) {
      if (src_bs.has(v)) dst_bs.set(v);
    }
  };
  auto taint_if_stack = [&]() {
    for (uint32_t k = 0u; k < if_depth; ++k) if_stack[k].tainted = true;
  };
  auto mark_if_mod_var = [&](uint32_t vid) {
    if (if_depth > 0u && vid < vars.len) if_stack[if_depth - 1u].modified.set(vid);
  };
  auto mark_if_mod_bs = [&](const BitSet& bs) {
    if (if_depth == 0u) return;
    BitSet& dst = if_stack[if_depth - 1u].modified;
    for (uint32_t v = 0u; v < vars.len; ++v) {
      if (bs.has(v)) dst.set(v);
    }
  };
  auto restore_pre_if = [&](const IfFrame& f) {
    copy_bs(f.pre_u32, cur_u32);
    copy_bs(f.pre_i32, cur_i32);
    copy_bs(f.pre_zero, zero_vars);
    for (uint32_t v = 0u; v < vars.len; ++v) {
      if (addr_taken.has(v)) { cur_u32.reset(v); cur_i32.reset(v); zero_vars.reset(v); }
    }
  };

  for (uint32_t ri = 0u; ri < rec_count; ++ri) {
    if (arena.oom) return;
    cur_rec_idx = ri;
    if ((rec_flags[ri] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
    uint8_t r_indent = rec_indent[ri];
    while (active_for_loops.len > 0u && r_indent <= active_for_loops[active_for_loops.len - 1u].indent &&
           rec_code[ri].n > 0u && rec_code[ri].p[0] == '}') {
      --active_for_loops.len;
    }
    int32_t iidx = item_idx_of_rec[ri];
    if (iidx < 0) {
      if (!is_array_decl_rec[ri] && decl_vid_of_rec[ri] < 0) {
        Str rc = rec_code[ri].trim();
        if (rc.eq_c("} else {") || rc.eq_c("else {")) {
          if (if_depth > 0u && if_stack[if_depth - 1u].indent == r_indent && !if_stack[if_depth - 1u].tainted) {
            if_stack[if_depth - 1u].in_else = true;
            restore_pre_if(if_stack[if_depth - 1u]);
          } else {
            reset_cur_state(*this);
            taint_if_stack();
            if_depth = 0u;
          }
        } else if (rc.eq_c("}")) {
          if (if_depth > 0u && if_stack[if_depth - 1u].indent == r_indent) {
            IfFrame& f = if_stack[--if_depth];
            if (!f.tainted) {
              restore_pre_if(f);
              for (uint32_t v = 0u; v < vars.len; ++v) {
                if (f.modified.has(v)) { cur_u32.reset(v); cur_i32.reset(v); zero_vars.reset(v); }
              }
              if (if_depth > 0u) mark_if_mod_bs(f.modified);
            } else {
              reset_cur_state(*this);
              taint_if_stack();
            }
          } else {
            reset_cur_state(*this);
            if_depth = 0u;
          }
        } else {
          reset_cur_state(*this);
          taint_if_stack();
        }
      }
      continue;
    }
    const StmtItem& it = items[static_cast<uint32_t>(iidx)];
    const Stmt& st = it.st;
    bool is_else_if = (st.kind == SK_IF && st.head.n > 0u && st.head.p[0] == '}');
    if (st.kind == SK_WHILE || st.kind == SK_SWITCH || st.kind == SK_CASE_EXPR || st.kind == SK_CASE_RETURN) {
      reset_cur_state(*this);
      taint_if_stack();
    } else if (is_else_if) {
      Str rc_if = rec_code[ri].trim();
      bool else_if_has_brace = (rc_if.n > 0u && rc_if.p[rc_if.n - 1u] == '{');
      if (else_if_has_brace && if_depth > 0u && if_stack[if_depth - 1u].indent == r_indent && !if_stack[if_depth - 1u].tainted) {
        if_stack[if_depth - 1u].in_else = true;
        restore_pre_if(if_stack[if_depth - 1u]);
      } else {
        reset_cur_state(*this);
        taint_if_stack();
        if_depth = 0u;
      }
    }
    // Note: JS ida-expr.js L2607 has literal `\x08` instead of `\b`, so `} else if` does not trigger resetCurState.

    if (st.kind == SK_FOR) {
      reset_cur_state(*this);
      taint_if_stack();
      // Bounded `for (v = 0; v < K / != K / <= K; ++v)` and `for (v = init32; (uint32_t)v < K / != K; v = (uint32_t)(v + K))` detection
      if (st.e != kNoNode && st.b != kNoNode && st.c != kNoNode) {
        const ExprNode& init_n = pool.nodes[st.e];
        if (init_n.kind == NK_ASG && init_n.text.eq_c("=") && pool.nodes[init_n.a].kind == NK_ID) {
          Str vname = pool.nodes[init_n.a].text;
          int32_t vid = find_var(vname);
          bool init_zero = (pool.nodes[init_n.b].kind == NK_NUM && is_zero_lit(pool.nodes[init_n.b].text));
          bool init_fits32 = init_zero || fits32_now(*this, init_n.b);
          if (vid >= 0 && init_fits32 && !addr_taken.has(static_cast<uint32_t>(vid)) &&
              // #10201 (test_volatile_reads). y < 5 cannot prove that a
              // subsequent (uint32_t)y in the loop body is redundant.
              !vars[static_cast<uint32_t>(vid)].is_volatile &&
              is_int(vars[static_cast<uint32_t>(vid)].live_type) &&
              vars[static_cast<uint32_t>(vid)].live_type.w == 64u &&
              !vars[static_cast<uint32_t>(vid)].live_type.s) {
            const ExprNode& step_n = pool.nodes[st.c];
            bool step_inc = ((step_n.kind == NK_UN || step_n.kind == NK_POST) && step_n.text.eq_c("++") &&
                             pool.nodes[step_n.a].kind == NK_ID && pool.nodes[step_n.a].text.eq(vname)) ||
                            (step_n.kind == NK_ASG && step_n.text.eq_c("+=") &&
                             pool.nodes[step_n.a].kind == NK_ID && pool.nodes[step_n.a].text.eq(vname) &&
                             pool.nodes[step_n.b].kind == NK_NUM && is_one_lit(pool.nodes[step_n.b].text));
            bool step_u32_add = false;
            if (!step_inc && step_n.kind == NK_ASG && step_n.text.eq_c("=") &&
                pool.nodes[step_n.a].kind == NK_ID && pool.nodes[step_n.a].text.eq(vname) &&
                pool.nodes[step_n.b].kind == NK_CAST) {
              Type sct = parse_type_arena(arena, pool.nodes[step_n.b].text);
              uint32_t sinner = pool.nodes[step_n.b].a;
              if (is_int(sct) && sct.w == 32u && !sct.s &&
                  pool.nodes[sinner].kind == NK_BIN && pool.nodes[sinner].text.eq_c("+")) {
                const ExprNode& add_n = pool.nodes[sinner];
                uint32_t kv_nid = kNoNode;
                if (pool.nodes[add_n.a].kind == NK_ID && pool.nodes[add_n.a].text.eq(vname)) kv_nid = add_n.b;
                else if (pool.nodes[add_n.b].kind == NK_ID && pool.nodes[add_n.b].text.eq(vname)) kv_nid = add_n.a;
                if (kv_nid != kNoNode && pool.nodes[kv_nid].kind == NK_NUM) {
                  NumVal skv = parse_num_val(pool.nodes[kv_nid].text);
                  if (skv.valid && !skv.overflow_u64 && skv.val < (1ULL << 32)) step_u32_add = true;
                }
              }
            }
            bool step_ok = (init_zero && step_inc) || step_u32_add;
            const ExprNode& cond_n = pool.nodes[st.b];
            bool cond_ok = false;
            if (cond_n.kind == NK_BIN && (cond_n.text.eq_c("!=") || cond_n.text.eq_c("<") || cond_n.text.eq_c("<=")) &&
                pool.nodes[cond_n.b].kind == NK_NUM) {
              bool cond_lhs_ok = (pool.nodes[cond_n.a].kind == NK_ID && pool.nodes[cond_n.a].text.eq(vname));
              if (!cond_lhs_ok && (cond_n.text.eq_c("!=") || cond_n.text.eq_c("<")) &&
                  pool.nodes[cond_n.a].kind == NK_CAST) {
                Type cct = parse_type_arena(arena, pool.nodes[cond_n.a].text);
                uint32_t cinner = pool.nodes[cond_n.a].a;
                if (is_int(cct) && cct.w == 32u && !cct.s &&
                    pool.nodes[cinner].kind == NK_ID && pool.nodes[cinner].text.eq(vname)) {
                  cond_lhs_ok = true;
                }
              }
              if (cond_lhs_ok) {
                NumVal kv = parse_num_val(pool.nodes[cond_n.b].text);
                if (kv.valid && !kv.overflow_u64 && kv.val < (1ULL << 32)) cond_ok = true;
              }
            }
            if (step_ok && cond_ok) {
              bool mutated = false;
              for (uint32_t bk = ri + 1u; bk < rec_count && !mutated; ++bk) {
                if ((rec_flags[bk] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
                if (rec_indent[bk] <= r_indent && rec_code[bk].n > 0u && rec_code[bk].p[0] == '}') break;
                int32_t bi = item_idx_of_rec[bk];
                if (bi < 0) {
                  if (rec_code[bk].has_word(vname)) mutated = true;
                } else {
                  mod_tmp.clear();
                  const Stmt& bst = items[static_cast<uint32_t>(bi)].st;
                  if (bst.kind == SK_FOR) {
                    collect_modified(*this, bst.e, mod_tmp);
                    collect_modified(*this, bst.b, mod_tmp);
                    collect_modified(*this, bst.c, mod_tmp);
                  } else {
                    collect_modified(*this, bst.e, mod_tmp);
                  }
                  if (mod_tmp.has(static_cast<uint32_t>(vid))) mutated = true;
                }
              }
              if (!mutated) {
                active_for_loops.push(arena, {r_indent, static_cast<uint32_t>(vid)});
                cur_u32.set(static_cast<uint32_t>(vid));
              }
            }
          }
        }
      }
      Stmt next_st = st;
      next_st.e = polish_expr(*this, st.e);
      if (arena.oom || (st.e != kNoNode && !valid_node(*this, next_st.e))) return;
      next_st.b = strip_bool_cond_cast(*this, polish_expr(*this, st.b));
      if (arena.oom || (st.b != kNoNode && !valid_node(*this, next_st.b))) return;
      next_st.c = polish_expr(*this, st.c);
      if (arena.oom || (st.c != kNoNode && !valid_node(*this, next_st.c))) return;
      StrBuf sb;
      if (print_statement(pool, next_st, sb)) {
        Str txt = sb.view();
        if (!txt.eq(rec_code[ri])) {
          Stmt again;
          if (parse_statement(pool, txt, &TidyCtx::is_var_cb, this, &again)) {
            StrBuf sb2;
            if (print_statement(pool, again, sb2) && sb2.view().eq(txt)) {
              rec_code[ri] = txt;
              rec_dirty[ri] |= HEX_EXPR_EF_CODE;
              ++changed;
            }
          }
        }
      }
      continue;
    }

    // Non-for statement
    uint8_t w = 0u;
    if ((st.kind == SK_RETURN || st.kind == SK_CASE_RETURN) && is_int(ret_type)) w = ret_type.w;
    else if (st.kind == SK_DECL && it.decl_vid >= 0 && is_int(vars[static_cast<uint32_t>(it.decl_vid)].live_type)) {
      w = vars[static_cast<uint32_t>(it.decl_vid)].live_type.w;
    }

    uint32_t e = tidy_node(*this, st.e, w);
    if (!valid_node(*this, e)) return;
    if (literal_cast_at_root(*this, e, w)) e = pool.nodes[e].a;
    if (!valid_node(*this, e)) return;
    if (pool.nodes[e].kind == NK_ASG && pool.nodes[e].text.eq_c("=")) {
      Type lt = type_of(pool.nodes[e].a, nullptr);
      if (is_int(lt) && literal_cast_at_root(*this, pool.nodes[e].b, lt.w)) {
        e = pool.make_asg(pool.nodes[e].text, pool.nodes[e].a, pool.nodes[pool.nodes[e].b].a);
        if (!valid_node(*this, e)) return;
      }
    }

    if (st.kind == SK_DECL && it.decl_vid >= 0) {
      Type dt = vars[static_cast<uint32_t>(it.decl_vid)].live_type;
      e = strip_sink_cast(*this, e, dt);
      if (!valid_node(*this, e)) return;
      if (dt.k == TK_PTR) e = strip_direct_ptr_u64(*this, e);
      else if (is_int(dt) && dt.w == 64u) e = dt.s ? strip_safe_ptr_u64(*this, e) : strip_sink_ptr_u64(*this, e);
      if (!valid_node(*this, e)) return;
    }

    if (st.kind == SK_RETURN || st.kind == SK_CASE_RETURN) {
      e = strip_sink_cast(*this, e, ret_type);
      if (!valid_node(*this, e)) return;
      if (ret_type.k == TK_OTHER && ret_type.str.eq_c("char") && pool.nodes[e].kind == NK_TERN) {
        auto strip_ch = [&](uint32_t br) -> uint32_t {
          if (pool.nodes[br].kind != NK_CAST) return br;
          Type ct = parse_type_arena(arena, pool.nodes[br].text);
          uint32_t inner = pool.nodes[br].a;
          Type et = type_of(inner, nullptr);
          if (is_int(ct) && ct.w >= 8u && !is_float_wrap(*this, inner) &&
              (is_int(et) || (et.k == TK_OTHER && et.str.eq_c("char")))) return inner;
          return br;
        };
        uint32_t na = strip_ch(pool.nodes[e].b), nb = strip_ch(pool.nodes[e].c);
        if (na != pool.nodes[e].b || nb != pool.nodes[e].c) {
          e = pool.make_tern(pool.nodes[e].a, na, nb);
          if (!valid_node(*this, e)) return;
        }
      }
      if (ret_type.k == TK_PTR) e = strip_direct_ptr_u64(*this, e);
      else if (is_int(ret_type) && ret_type.w == 64u) {
        e = ret_type.s ? strip_safe_ptr_u64(*this, e) : strip_sink_ptr_u64(*this, e);
      } else if (ret_type.k == TK_FLOAT && pool.nodes[e].kind == NK_CAST) {
        Type ct = parse_type_arena(arena, pool.nodes[e].text);
        if (same_type(arena, ct, ret_type) && type_of(pool.nodes[e].a, nullptr).k == TK_FLOAT) e = pool.nodes[e].a;
      } else if (ret_type.k == TK_OTHER && pool.nodes[e].kind == NK_CAST && !is_float_wrap(*this, pool.nodes[e].a)) {
        Type ct = parse_type_arena(arena, pool.nodes[e].text);
        Type et = type_of(pool.nodes[e].a, nullptr);
        if (ret_type.str.eq_c("char") && is_int(ct) && ct.w >= 8u &&
            (is_int(et) || (et.k == TK_OTHER && et.str.eq_c("char")))) {
          e = pool.nodes[e].a;
        } else if ((ret_type.str.eq_c("_Bool") || ret_type.str.eq_c("bool")) &&
                   is_int(ct) && is_int(et) && ct.w >= et.w) {
          e = pool.nodes[e].a;
        } else if (ret_type.str.eq_c("void") && is_int(ct) && ct.w == 32u && is_int(et) && et.w == 32u) {
          e = pool.nodes[e].a;
        }
      }
      if (!valid_node(*this, e)) return;
    }

    // switch extension cast strip (L2697-2720)
    if (st.kind == SK_SWITCH && pool.nodes[e].kind == NK_CAST) {
      Type ct = parse_type_arena(arena, pool.nodes[e].text);
      Type et = type_of(pool.nodes[e].a, nullptr);
      if (is_int(ct) && is_int(et) && et.w >= 32u && ct.w >= et.w && (ct.s == et.s || !et.s)) {
        int64_t lo = (et.s && ct.s) ? -(1LL << 31) : 0LL;
        int64_t hi = !et.s ? (1LL << 32) : (1LL << 31);
        uint32_t cases = 0u;
        bool all_in = true;
        for (uint32_t ck = ri + 1u; ck < rec_count; ++ck) {
          if ((rec_flags[ck] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
          if (rec_indent[ck] < r_indent ||
              (rec_indent[ck] == r_indent && rec_code[ck].n > 0u && rec_code[ck].p[0] == '}')) break;
          if (rec_indent[ck] != r_indent && rec_indent[ck] != r_indent + 1u) continue;
          Str cc = rec_code[ck];
          if (cc.starts_with_c("case") && cc.n > 5u && is_ws(cc.p[4])) {
            int32_t colon = cc.find_char(':');
            if (colon <= 5) { all_in = false; break; }
            Str num_s = cc.slice(5u, static_cast<uint32_t>(colon)).trim();
            bool neg = num_s.n > 0u && num_s.p[0] == '-';
            Str mag = neg ? num_s.slice(1u, num_s.n) : num_s;
            NumVal nv = parse_num_val(mag);
            if (!nv.valid || nv.overflow_u64 || nv.val >= (1ULL << 62)) { all_in = false; break; }
            int64_t v = neg ? -static_cast<int64_t>(nv.val) : static_cast<int64_t>(nv.val);
            if (v < lo || v >= hi) { all_in = false; break; }
            ++cases;
          }
        }
        if (cases > 0u && all_in) e = pool.nodes[e].a;
      }
    }

    if (st.kind == SK_IF || st.kind == SK_WHILE || st.kind == SK_DOWHILE) {
      e = strip_bool_cond_cast(*this, e);
    }
    e = strip_redundant_int32_casts(*this, strip_same_width_eq_casts(*this, rewrite_lit_casts(*this, e)));
    if (!valid_node(*this, e)) return;

    if (st.kind == SK_EXPR && pool.nodes[e].kind == NK_ASG && pool.nodes[e].text.eq_c("=")) {
      uint32_t rb = pool.nodes[e].b;
      bool keep_uintptr = reexecutable && pool.nodes[rb].kind == NK_CAST &&
                          pool.nodes[pool.nodes[rb].a].kind == NK_CAST &&
                          is_uintptr_type(pool.nodes[pool.nodes[rb].a].text);
      if (!keep_uintptr) {
        Type lt = type_of(pool.nodes[e].a, nullptr);
        uint32_t nr = strip_outer_int_cast(*this, rb, lt);
        if (nr != rb) {
          e = pool.make_asg(pool.nodes[e].text, pool.nodes[e].a, nr);
          if (!valid_node(*this, e)) return;
        }
      }
    }
    if (st.kind == SK_RETURN || st.kind == SK_CASE_RETURN) {
      e = strip_outer_int_cast(*this, e, ret_type);
      if (!valid_node(*this, e)) return;
    }

    // VARARGS 32-bit arg cast strip (L2743-2755)
    if (pool.nodes[e].kind == NK_CALL && pool.nodes[pool.nodes[e].a].kind == NK_ID &&
        is_varargs_call(pool.nodes[pool.nodes[e].a].text)) {
      const ExprNode cn = pool.nodes[e];
      bool ch = false;
      AVec<uint32_t> av;
      for (uint32_t k = 0u; k < cn.c; ++k) {
        uint32_t a = pool.call_args[cn.b + k];
        if (pool.nodes[a].kind == NK_CAST) {
          Type ct = parse_type_arena(arena, pool.nodes[a].text);
          Type at = type_of(pool.nodes[a].a, nullptr);
          if (is_int(ct) && ct.w == 32u && is_int(at) && (at.w == 32u || (ct.s && at.w < 32u))) {
            a = pool.nodes[a].a;
            ch = true;
          }
        }
        av.push(arena, a);
        if (arena.oom) return;
      }
      if (ch) {
        uint32_t aoff = pool.call_args.len;
        for (uint32_t k = 0u; k < av.len; ++k) {
          pool.call_args.push(arena, av[k]);
          if (arena.oom) return;
        }
        ExprNode nn = cn; nn.b = aoff; nn.c = av.len;
        e = pool.add(nn);
        if (!valid_node(*this, e)) return;
      }
    }

    // No-op statement removal: `x = x;` or pure `(void)x;` (L2757-2762)
    if (st.kind == SK_EXPR) {
      const ExprNode& en = pool.nodes[e];
      bool noop_self = (en.kind == NK_ASG && en.text.eq_c("=") &&
                        pool.nodes[en.a].kind == NK_ID && pool.nodes[en.b].kind == NK_ID &&
                        pool.nodes[en.a].text.eq(pool.nodes[en.b].text) && find_var(pool.nodes[en.a].text) >= 0);
      bool noop_void = (en.kind == NK_CAST && en.text.eq_c("void") && is_pure_node(pool, en.a) && !has_atomic_call_node(pool, en.a));
      // C6-CAND-001 (part3-c5.test.mjs): (void)y and y=y both access
      // a volatile y. The normalized arithmetic type has lost its qualifiers.
      if ((noop_self || noop_void) && !it.touches_volatile) {
        rec_flags[ri] |= HEX_EXPR_REC_REMOVED;
        rec_dirty[ri] |= HEX_EXPR_EF_REMOVED;
        ++changed;
        continue;
      }
      e = fold_compound_assign(*this, e);
      if (!valid_node(*this, e)) return;
    }

    // Write back
    if (st.kind == SK_DECL && it.decl_vid >= 0) {
      Str printed = print_expr_str(pool, e);
      VarInfo& dv = vars[static_cast<uint32_t>(it.decl_vid)];
      if (!printed.empty() && !printed.eq(dv.init_str)) {
        // Replace `= ...;` in rec_code[ri]
        Str old_c = rec_code[ri];
        int32_t nl = old_c.find_char('\n');
        Str head = (nl >= 0) ? old_c.slice(0u, static_cast<uint32_t>(nl)) : old_c;
        Str tail = (nl >= 0) ? old_c.slice(static_cast<uint32_t>(nl), old_c.n) : Str{nullptr, 0u};
        int32_t eq = head.find_char('=');
        if (eq >= 0) {
          StrBuf sb;
          sb.push_str(arena, head.slice(0u, static_cast<uint32_t>(eq)));
          sb.push_c(arena, "= ");
          sb.push_str(arena, printed);
          sb.push_ch(arena, ';');
          if (!tail.empty()) sb.push_str(arena, tail);
          rec_code[ri] = sb.view();
          rec_dirty[ri] |= HEX_EXPR_EF_CODE;
          ++changed;
        }
      }
      mark_if_mod_var(static_cast<uint32_t>(it.decl_vid));
      update_cur_after_assign(*this, static_cast<uint32_t>(it.decl_vid), e);
      continue;
    }

    Stmt next_st = st;
    next_st.e = e;
    StrBuf sb;
    if (print_statement(pool, next_st, sb)) {
      Str txt = sb.view();
      if (!txt.eq(rec_code[ri])) {
        Stmt again;
        if (parse_statement(pool, txt, &TidyCtx::is_var_cb, this, &again) && again.e != kNoNode) {
          if (print_expr_str(pool, again.e).eq(print_expr_str(pool, e))) {
            rec_code[ri] = txt;
            rec_dirty[ri] |= HEX_EXPR_EF_CODE;
            ++changed;
          }
        }
      }
    }

    // Post-statement flow update (L2794-2806)
    if (st.kind == SK_DOWHILE || st.kind == SK_WHILE || st.kind == SK_SWITCH) {
      reset_cur_state(*this);
      taint_if_stack();
    } else if (st.kind == SK_EXPR && pool.nodes[e].kind == NK_ASG && pool.nodes[e].text.eq_c("=") &&
               pool.nodes[pool.nodes[e].a].kind == NK_ID) {
      mod_tmp.clear();
      collect_modified(*this, pool.nodes[e].b, mod_tmp);
      mark_if_mod_bs(mod_tmp);
      for (uint32_t v = 0u; v < vars.len; ++v) {
        if (mod_tmp.has(v)) { cur_u32.reset(v); cur_i32.reset(v); zero_vars.reset(v); }
      }
      int32_t lvid = find_var(pool.nodes[pool.nodes[e].a].text);
      if (lvid >= 0) {
        mark_if_mod_var(static_cast<uint32_t>(lvid));
        update_cur_after_assign(*this, static_cast<uint32_t>(lvid), pool.nodes[e].b);
      }
    } else {
      mod_tmp.clear();
      collect_modified(*this, e, mod_tmp);
      mark_if_mod_bs(mod_tmp);
      for (uint32_t v = 0u; v < vars.len; ++v) {
        if (mod_tmp.has(v)) { cur_u32.reset(v); cur_i32.reset(v); zero_vars.reset(v); }
      }
      if (st.kind == SK_IF && !is_else_if) {
        Str rc = rec_code[ri].trim();
        if (rc.n > 0u && rc.p[rc.n - 1u] == '{') {
          if (if_depth < kMaxIfDepth) {
            IfFrame& f = if_stack[if_depth++];
            f.indent = r_indent;
            f.tainted = false;
            f.in_else = false;
            f.pre_u32.init(arena, vars.len + 1u);
            f.pre_i32.init(arena, vars.len + 1u);
            f.pre_zero.init(arena, vars.len + 1u);
            f.modified.init(arena, vars.len + 1u);
            if (arena.oom) return;
            copy_bs(cur_u32, f.pre_u32);
            copy_bs(cur_i32, f.pre_i32);
            copy_bs(zero_vars, f.pre_zero);
          } else {
            reset_cur_state(*this);
            taint_if_stack();
          }
        }
      }
    }
  }

  // ── Narrowed declaration & signature updates (L2808-2823) ──
  for (uint32_t vid = 0u; vid < vars.len; ++vid) {
    const VarInfo& v = vars[vid];
    if (v.narrowed_mode == NM_NONE) continue;
    bool is_ptr = !v.ptr_text.empty();
    Str spelled;
    if (is_ptr) {
      // Ensure trailing \s*\* -> " *"
      Str pt = v.ptr_text.trim();
      if (pt.n > 0u && pt.p[pt.n - 1u] == '*') {
        Str base = pt.slice(0u, pt.n - 1u).trim();
        StrBuf sb;
        sb.push_str(arena, base);
        sb.push_c(arena, " *");
        spelled = sb.view();
      } else {
        spelled = pt;
      }
    } else {
      Type t = v.live_type;
      spelled = str_c(t.w == 64u
                          ? (reexecutable ? (t.s ? "long long" : "uint64")
                                          : (t.s ? "__int64" : "unsigned __int64"))
                          : (t.s ? "int" : (reexecutable ? "uint32_t" : "unsigned int")));
    }

    if (v.param) {
      if (!sig_code.empty()) {
        // Replace `([(,]\s*)[^,()]*?\bNAME\s*(?=[,)])`
        int32_t lp = sig_code.find_char('(');
        if (lp >= 0) {
          uint32_t seg_start = static_cast<uint32_t>(lp) + 1u;
          for (uint32_t p = seg_start; p < sig_code.n; ++p) {
            if (sig_code.p[p] == ',' || sig_code.p[p] == ')') {
              uint32_t ws_end = seg_start;
              while (ws_end < p && is_ws(sig_code.p[ws_end])) ++ws_end;
              uint32_t te = p;
              while (te > ws_end && is_ws(sig_code.p[te - 1u])) --te;
              if (te >= ws_end + v.name.n &&
                  bytes_eq(sig_code.p + (te - v.name.n), v.name.p, v.name.n) &&
                  (te == ws_end + v.name.n || !is_word(sig_code.p[te - v.name.n - 1u]))) {
                StrBuf sb;
                sb.push_str(arena, sig_code.slice(0u, ws_end));
                sb.push_str(arena, spelled);
                if (!is_ptr) sb.push_ch(arena, ' ');
                sb.push_str(arena, v.name);
                sb.push_str(arena, sig_code.slice(p, sig_code.n));
                sig_code = sb.view();
                sig_dirty = true;
                break;
              }
              if (sig_code.p[p] == ')') break;
              seg_start = p + 1u;
            }
          }
        }
      }
    } else if (v.rec_idx >= 0) {
      uint32_t ridx = static_cast<uint32_t>(v.rec_idx);
      Str full_c = rec_code[ridx];
      int32_t nl = full_c.find_char('\n');
      Str old_c = (nl >= 0) ? full_c.slice(0u, static_cast<uint32_t>(nl)) : full_c;
      Str tail_c = (nl >= 0) ? full_c.slice(static_cast<uint32_t>(nl), full_c.n) : Str{nullptr, 0u};
      // Find declaration name position before optional `= ...;`
      int32_t eq = -1;
      int32_t pd = 0;
      for (uint32_t p = 0u; p < old_c.n; ++p) {
        if (old_c.p[p] == '(' || old_c.p[p] == '[') ++pd;
        else if (old_c.p[p] == ')' || old_c.p[p] == ']') --pd;
        else if (old_c.p[p] == '=' && pd == 0) { eq = static_cast<int32_t>(p); break; }
      }
      uint32_t end_lhs = (eq >= 0) ? static_cast<uint32_t>(eq) : (old_c.n > 0u ? old_c.n - 1u : 0u);
      while (end_lhs > 0u && is_ws(old_c.p[end_lhs - 1u])) --end_lhs;
      uint32_t ns = end_lhs;
      while (ns > 0u && is_word(old_c.p[ns - 1u])) --ns;
      StrBuf sb;
      sb.push_str(arena, spelled);
      if (!is_ptr) sb.push_ch(arena, ' ');
      sb.push_str(arena, old_c.slice(ns, old_c.n));
      if (!tail_c.empty()) sb.push_str(arena, tail_c);
      rec_code[ridx] = sb.view();
      rec_dirty[ridx] |= HEX_EXPR_EF_CODE;
      if (!is_ptr && v.live_type.w == 32u) {
        Str cmt = rec_cmt[ridx];
        if (cmt.n >= 5u && bytes_eq(cmt.p, "// x", 4u)) {
          bool all_dig = true;
          for (uint32_t k = 4u; k < cmt.n; ++k) if (!is_digit(cmt.p[k])) { all_dig = false; break; }
          if (all_dig) rec_dirty[ridx] |= HEX_EXPR_EF_CMT_X2W;
        }
      }
      ++changed;
    }
  }

  // ── Synthetic `{ ... }` inline-block cleanup (exact 1:1 with JS L2828-2858) ──
  for (uint32_t ri = 0u; ri < rec_count; ++ri) {
    if ((rec_flags[ri] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
    Str cur = rec_code[ri];
    if (!cur.starts_with_c("{ ")) continue;
    Str next = cur;
    auto strip_lhs_cast = [&](bool is_u64) {
      Str cast_pat = str_c(is_u64 ? "(unsigned __int64)" : "(unsigned int)");
      Str cast_pat2 = str_c(is_u64 ? "(uint64_t)" : "(uint32_t)");
      StrBuf sb;
      bool ch = false;
      for (uint32_t i = 0u; i < next.n; ) {
        bool hit = false;
        Str lhs{nullptr, 0u};
        if ((i == 0u || !is_word(next.p[i - 1u])) && i + 4u <= next.n) {
          if (bytes_eq(next.p + i, "__ca", 4u) || bytes_eq(next.p + i, "__cb", 4u) ||
              (!is_u64 && bytes_eq(next.p + i, "__el", 4u))) {
            if (i + 4u == next.n || !is_word(next.p[i + 4u])) {
              lhs = next.slice(i, i + 4u);
              uint32_t q = i + 4u;
              while (q < next.n && is_ws(next.p[q])) ++q;
              if (q < next.n && next.p[q] == '=') {
                ++q;
                while (q < next.n && is_ws(next.p[q])) ++q;
                uint32_t mlen = 0u;
                if (q + cast_pat.n <= next.n && bytes_eq(next.p + q, cast_pat.p, cast_pat.n)) mlen = cast_pat.n;
                else if (q + cast_pat2.n <= next.n && bytes_eq(next.p + q, cast_pat2.p, cast_pat2.n)) mlen = cast_pat2.n;
                if (mlen > 0u) {
                  q += mlen;
                  while (q < next.n && is_ws(next.p[q])) ++q;
                  uint32_t rs = q;
                  if (q < next.n && is_ident_start(next.p[q])) {
                    while (q < next.n && is_word(next.p[q])) ++q;
                    Str rhs = next.slice(rs, q);
                    int32_t vid = find_var(rhs);
                    if (vid >= 0 && is_int(vars[static_cast<uint32_t>(vid)].live_type)) {
                      sb.push_str(arena, lhs);
                      sb.push_c(arena, " = ");
                      sb.push_str(arena, rhs);
                      i = q;
                      hit = true;
                      ch = true;
                    }
                  } else if (q < next.n && is_digit(next.p[q])) {
                    if (q + 2u < next.n && next.p[q] == '0' && (next.p[q + 1u] == 'x' || next.p[q + 1u] == 'X') && is_hex(next.p[q + 2u])) {
                      q += 2u;
                      while (q < next.n && is_hex(next.p[q])) ++q;
                    } else {
                      while (q < next.n && is_digit(next.p[q])) ++q;
                    }
                    while (q < next.n && (next.p[q] == 'u' || next.p[q] == 'U' || next.p[q] == 'l' || next.p[q] == 'L')) ++q;
                    if (q == next.n || !is_word(next.p[q])) {
                      sb.push_str(arena, lhs);
                      sb.push_c(arena, " = ");
                      sb.push_str(arena, next.slice(rs, q));
                      i = q;
                      hit = true;
                      ch = true;
                    }
                  }
                }
              }
            }
          }
        }
        if (!hit) sb.push_ch(arena, next.p[i++]);
      }
      if (ch) next = sb.view();
    };
    strip_lhs_cast(false);
    strip_lhs_cast(true);

    auto rep_c = [&](const char* a, const char* b) {
      Str out;
      if (str_replace_all(arena, next, str_c(a), str_c(b), &out)) next = out;
    };
    auto rep_wb = [&](const char* a, const char* b, bool need_l, bool need_r) {
      Str pat = str_c(a), rep = str_c(b);
      if (pat.empty() || next.n < pat.n || next.find_c(a) < 0) return;
      StrBuf sb;
      bool ch = false;
      for (uint32_t i = 0u; i < next.n; ) {
        if (i + pat.n <= next.n && bytes_eq(next.p + i, pat.p, pat.n) &&
            (!need_l || i == 0u || !is_word(next.p[i - 1u])) &&
            (!need_r || i + pat.n == next.n || !is_word(next.p[i + pat.n]))) {
          sb.push_str(arena, rep);
          i += pat.n;
          ch = true;
        } else {
          sb.push_ch(arena, next.p[i++]);
        }
      }
      if (ch) next = sb.view();
    };
    rep_wb("__cin = (unsigned __int64)((__hex_nzcv >> 1u) & 1u)", "__cin = ((__hex_nzcv >> 1u) & 1u)", true, false);
    rep_wb("int __a = (int)(", "int __a = (", true, false);
    rep_wb("unsigned int __a = (unsigned int)(", "unsigned int __a = (", true, false);
    rep_wb("int32_t __a = (int32_t)(", "int32_t __a = (", true, false);
    rep_wb("uint32_t __a = (uint32_t)(", "uint32_t __a = (", true, false);
    rep_wb("unsigned __int8 __a = (unsigned __int8)(", "unsigned __int8 __a = (", true, false);
    rep_wb("unsigned __int16 __a = (unsigned __int16)(", "unsigned __int16 __a = (", true, false);
    rep_c("((unsigned int)((__cr >> 63) & 1u) << 3)", "(((__cr >> 63) & 1u) << 3)");
    rep_c("| (unsigned int)((((__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u);", "| ((((__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u);");
    rep_c("| (unsigned int)(((~(__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u);", "| (((~(__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u);");
    if (next.find_c("unsigned int __a =") >= 0) {
      rep_c("(unsigned __int128)(unsigned int)(__a << ", "(unsigned __int128)(__a << ");
      rep_c(", __b = (unsigned int)(unsigned __int16)(", ", __b = (unsigned __int16)(");
      rep_c("(unsigned __int128)(unsigned int)(__a + __b)", "(unsigned __int128)(__a + __b)");
    }
    if (next.find_c("unsigned __int8 __a =") >= 0 || next.find_c("unsigned __int16 __a =") >= 0) {
      rep_c("(unsigned __int128)(unsigned __int16)((unsigned __int16)__a << 0)", "(unsigned __int128)__a");
    }
    rep_wb("(unsigned __int128)(unsigned int)~0", "(unsigned __int128)0xFFFFFFFFu", false, true);
    if (!next.eq(cur)) {
      rec_code[ri] = next;
      rec_dirty[ri] |= HEX_EXPR_EF_CODE;
      ++changed;
    }
  }

  // ── 1-byte global_XXXX `(unsigned __int64)&global_` cleanup (L2857-2876) ──
  if (args->global_count > 0u) {
    static constexpr const char* kDerefAllowed[] = {
      "_BYTE", "_WORD", "_DWORD", "_QWORD", "_OWORD",
      "int", "unsigned int", "__int64", "unsigned __int64",
      "char", "unsigned char", "short", "float", "double",
    };
    auto is_typed_deref_prefix = [&](Str s, uint32_t pos) -> bool {
      // Match `*( <allowed_type> *) (` ending right before `pos`
      if (pos < 6u || s.p[pos - 1u] != '(') return false;
      uint32_t q = pos - 1u;
      while (q > 0u && is_ws(s.p[q - 1u])) --q;
      if (q == 0u || s.p[q - 1u] != ')') return false;
      --q;
      if (q == 0u || s.p[q - 1u] != '*') return false;
      --q;
      uint32_t type_end = q;
      while (type_end > 0u && is_ws(s.p[type_end - 1u])) --type_end;
      int32_t lp = -1;
      for (int32_t k = static_cast<int32_t>(type_end) - 1; k >= 1; --k) {
        if (s.p[k] == '(' && s.p[k - 1] == '*') { lp = k; break; }
        if (s.p[k] == '(' || s.p[k] == ')' || s.p[k] == ';') break;
      }
      if (lp < 1) return false;
      Str tname = s.slice(static_cast<uint32_t>(lp + 1), type_end).trim();
      for (uint32_t k = 0u; k < sizeof(kDerefAllowed) / sizeof(kDerefAllowed[0]); ++k) {
        if (tname.eq_c(kDerefAllowed[k])) return true;
      }
      return false;
    };
    for (uint32_t ri = 0u; ri < rec_count; ++ri) {
      if ((rec_flags[ri] & (HEX_EXPR_REC_BLANK | HEX_EXPR_REC_REMOVED)) != 0u) continue;
      Str cur = rec_code[ri];
      if (cur.find_c("global_") < 0 || cur.find_c("(unsigned __int64)") < 0) continue;
      StrBuf sb;
      bool ch = false;
      for (uint32_t i = 0u; i < cur.n; ) {
        static constexpr char kCast[] = "(unsigned __int64)";
        if (i + 18u < cur.n && bytes_eq(cur.p + i, kCast, 18u)) {
          uint32_t p = i + 18u;
          while (p < cur.n && is_ws(cur.p[p])) ++p;
          if (p < cur.n && cur.p[p] == '&') {
            uint32_t addr_start = p;
            ++p;
            while (p < cur.n && is_ws(cur.p[p])) ++p;
            if (p + 7u < cur.n && bytes_eq(cur.p + p, "global_", 7u)) {
              uint32_t gs = p;
              uint32_t ge = gs + 7u;
              while (ge < cur.n && is_hex(cur.p[ge])) ++ge;
              if (ge > gs + 7u && (ge == cur.n || !is_word(cur.p[ge]))) {
                Str gname = cur.slice(gs, ge);
                Str gt = find_global_type_str(gname);
                if (gt.eq_c("unsigned __int8") || gt.eq_c("uint8_t")) {
                  uint32_t after = ge;
                  while (after < cur.n && is_ws(cur.p[after])) ++after;
                  uint32_t prev = i;
                  while (prev > 0u && is_ws(cur.p[prev - 1u])) --prev;
                  bool ok_arg = (prev > 0u && (cur.p[prev - 1u] == '(' || cur.p[prev - 1u] == ',') &&
                                 after < cur.n && (cur.p[after] == ',' || cur.p[after] == ')'));
                  bool ok_deref = is_typed_deref_prefix(cur, i);
                  if (ok_arg || ok_deref) {
                    sb.push_str(arena, cur.slice(addr_start, ge));
                    i = ge;
                    ch = true;
                    continue;
                  }
                }
              }
            }
          }
        }
        sb.push_ch(arena, cur.p[i++]);
      }
      if (ch) {
        rec_code[ri] = sb.view();
        rec_dirty[ri] |= HEX_EXPR_EF_CODE;
        ++changed;
      }
    }
  }
}

} // namespace hex_expr

// ============================================================================
// C ABI Export: hex_expr_tidy_function
// ============================================================================
extern "C" {

HEX_WASM_EXPORT("hex_expr_tidy_function")
int32_t hex_expr_tidy_function(const struct HexExprTidyArgs* args) {
  if (!args || !args->out_edit_count) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  if (args->text_buf_len > 0u && !args->text_buf) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  if (args->rec_count > 0u && !args->recs) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  if (args->param_count > 0u && !args->params) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  if (args->global_count > 0u && !args->globals) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  if (args->lit_text_len > 0u && !args->lit_text_buf) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  if (args->lit_count > 0u && !args->lits) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  if (args->out_edits_cap > 0u && !args->out_edits) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  if (args->out_code_cap > 0u && !args->out_code_buf) return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);

  *args->out_edit_count = 0u;
  if (args->rec_count == 0u) return 0;

  hex_decomp::VolatileArena arena(HEX_ARENA_SLOT_VOLATILE_A);
  hex_expr::TidyCtx ctx(arena, args);
  if (!ctx.init_and_parse()) {
    return arena.oom ? -static_cast<int32_t>(HEX_ERR_OOM) : -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  ctx.run_narrowing_passes();
  if (arena.oom) return -static_cast<int32_t>(HEX_ERR_OOM);
  ctx.run_pass2_and_emit();
  if (arena.oom) return -static_cast<int32_t>(HEX_ERR_OOM);

  // Serialize edits into caller buffers
  uint32_t edit_cnt = 0u;
  uint32_t code_wp = 0u;

  auto emit_edit = [&](uint8_t kind, uint32_t tidx, uint8_t eflags, hex_decomp::Str new_code) -> bool {
    if (edit_cnt >= args->out_edits_cap) return false;
    uint32_t off = 0u;
    uint32_t len = 0u;
    if ((eflags & HEX_EXPR_EF_CODE) != 0u) {
      if (new_code.n > args->out_code_cap - code_wp) return false;
      if (new_code.n > 0u) hex_decomp::bytes_copy(args->out_code_buf + code_wp, new_code.p, new_code.n);
      off = code_wp;
      len = new_code.n;
      code_wp += new_code.n;
    }
    HexExprTidyEdit& ed = args->out_edits[edit_cnt++];
    ed.target_idx = tidx;
    ed.new_code_off = off;
    ed.new_code_len = len;
    ed.target_kind = kind;
    ed.edit_flags = eflags;
    ed.reserved = 0u;
    return true;
  };

  if (ctx.sig_dirty) {
    if (!emit_edit(HEX_EXPR_EDIT_SIG, 0u, HEX_EXPR_EF_CODE, ctx.sig_code)) {
      return -static_cast<int32_t>(HEX_ERR_OOM);
    }
  }
  for (uint32_t ri = 0u; ri < ctx.rec_count; ++ri) {
    if (ctx.rec_dirty[ri] != 0u) {
      if (!emit_edit(HEX_EXPR_EDIT_REC, ri, ctx.rec_dirty[ri], ctx.rec_code[ri])) {
        return -static_cast<int32_t>(HEX_ERR_OOM);
      }
    }
  }

  *args->out_edit_count = edit_cnt;
  return static_cast<int32_t>(ctx.changed);
}

} // extern "C"
