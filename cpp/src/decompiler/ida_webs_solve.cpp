#include "ida_webs_common.hpp"

namespace hex_webs {

namespace {

static inline bool has_div_mod_assign(Str code) {
  for (uint32_t i = 0u; i + 1u < code.n; ++i) {
    if ((code.p[i] == '/' || code.p[i] == '%') && code.p[i + 1u] == '=') return true;
  }
  return false;
}

static inline bool has_deref_paren(Str s) {
  // /\*\s*\(/
  for (uint32_t i = 0u; i < s.n; ++i) {
    if (s.p[i] == '*') {
      uint32_t q = i + 1u;
      while (q < s.n && is_ws(s.p[q])) ++q;
      if (q < s.n && s.p[q] == '(') return true;
    }
  }
  return false;
}

static inline uint32_t dsu_find(uint32_t* parent, uint32_t x) {
  while (parent[x] != x) {
    parent[x] = parent[parent[x]];
    x = parent[x];
  }
  return x;
}

static inline void dsu_union(uint32_t* parent, uint32_t a, uint32_t b) {
  uint32_t ra = dsu_find(parent, a);
  uint32_t rb = dsu_find(parent, b);
  if (ra != rb) parent[rb] = ra;
}

struct WebUseRef {
  uint32_t node_id;
  uint32_t use_idx;
};

struct WebInfoEntry {
  uint32_t root;
  int32_t  first_node_id;
  uint32_t entry_base;      // kNoId if none
  uint32_t typed_cand_base; // kNoId if none
  uint32_t typed_any_base;  // kNoId if none
  uint32_t cand_base;       // kNoId if none
  uint32_t any_base;        // kNoId if none
};

struct EditSpan {
  uint32_t at;
  uint32_t from_len;
  Str      to;
};

struct OutWriter {
  const HexWebsSplitArgs* args;
  uint32_t edit_cnt = 0u;
  uint32_t added_cnt = 0u;
  uint32_t no_entry_cnt = 0u;
  uint32_t str_len = 0u;
  bool     oom = false;

  bool write_str(Str s, uint32_t* out_off, uint32_t* out_len) {
    if (s.n > args->out_str_cap || str_len > args->out_str_cap - s.n) {
      oom = true;
      return false;
    }
    uint32_t off = str_len;
    for (uint32_t i = 0u; i < s.n; ++i) args->out_str_buf[off + i] = s.p[i];
    str_len += s.n;
    *out_off = off;
    *out_len = s.n;
    return true;
  }

  bool push_edit(uint32_t rec_idx, Str s, uint8_t flags) {
    if (edit_cnt >= args->out_edits_cap) { oom = true; return false; }
    uint32_t off = 0u, len = 0u;
    if ((flags & (HEX_WEBS_EF_CODE | HEX_WEBS_EF_SET_CMT)) && !s.empty()) {
      if (!write_str(s, &off, &len)) return false;
    }
    HexWebsRecEdit& e = args->out_edits[edit_cnt++];
    e.rec_idx = rec_idx;
    e.str_off = off;
    e.str_len = len;
    e.edit_flags = flags;
    e.reserved[0] = e.reserved[1] = e.reserved[2] = 0u;
    return true;
  }

  bool push_added(Str base, Str name) {
    if (added_cnt >= args->out_added_cap) { oom = true; return false; }
    uint32_t bo = 0u, bl = 0u, no = 0u, nl = 0u;
    if (!write_str(base, &bo, &bl) || !write_str(name, &no, &nl)) return false;
    HexWebsAddedDecl& a = args->out_added[added_cnt++];
    a.base_off = bo;
    a.base_len = bl;
    a.name_off = no;
    a.name_len = nl;
    return true;
  }

  bool push_no_entry(Str name) {
    if (no_entry_cnt >= args->out_no_entry_cap) { oom = true; return false; }
    uint32_t no = 0u, nl = 0u;
    if (!write_str(name, &no, &nl)) return false;
    HexWebsNoEntry& ne = args->out_no_entry[no_entry_cnt++];
    ne.name_off = no;
    ne.name_len = nl;
    return true;
  }
};

static int32_t solve_webs(WebsCtx& ctx, const HexWebsSplitArgs* args) {
  // Build dense tracked variable list 0..V-1 (preserving declaration order)
  AVec<uint32_t> tracked_vars; // dense vi -> ctx.vars index
  uint32_t* var_to_dense = ctx.arena.alloc_n<uint32_t>(ctx.vars.len);
  if (!var_to_dense) return -static_cast<int32_t>(HEX_ERR_OOM);
  for (uint32_t i = 0u; i < ctx.vars.len; ++i) {
    if (ctx.vars[i].tracked) {
      var_to_dense[i] = tracked_vars.len;
      if (!tracked_vars.push(ctx.arena, i)) return -static_cast<int32_t>(HEX_ERR_OOM);
    } else {
      var_to_dense[i] = kNoId;
    }
  }
  const uint32_t V = tracked_vars.len;
  const uint32_t N = ctx.nodes.len;
  if (V == 0u || N < 2u) return 0;

  // Remap node def_vid, copy_src_vid, uses[].vid to dense 0..V-1
  for (uint32_t ni = 0u; ni < N; ++ni) {
    CfgNode& n = ctx.nodes[ni];
    if (n.def_vid != kNoId) n.def_vid = var_to_dense[n.def_vid];
    if (n.copy_src_vid != kNoId) n.copy_src_vid = var_to_dense[n.copy_src_vid];
    for (uint32_t ui = 0u; ui < n.uses.len; ++ui) {
      n.uses[ui].vid = var_to_dense[n.uses[ui].vid];
    }
  }
  auto var_info = [&](uint32_t vi) -> const VarInfo& { return ctx.vars[tracked_vars[vi]]; };

  // 1. Iterative DFS from ENTRY(1) -> postorder `po`, `visited`, `rpo_no_entry`, CSR `preds`
  uint8_t* visited = ctx.arena.alloc_zero<uint8_t>(N);
  uint32_t* po = ctx.arena.alloc_n<uint32_t>(N);
  uint32_t* stk_node = ctx.arena.alloc_n<uint32_t>(N);
  uint32_t* stk_idx = ctx.arena.alloc_n<uint32_t>(N);
  if (!visited || !po || !stk_node || !stk_idx) return -static_cast<int32_t>(HEX_ERR_OOM);

  uint32_t po_len = 0u;
  uint32_t sp = 0u;
  visited[1u] = 1u;
  stk_node[0u] = 1u;
  stk_idx[0u] = 0u;
  sp = 1u;
  while (sp > 0u) {
    uint32_t u = stk_node[sp - 1u];
    uint32_t si = stk_idx[sp - 1u];
    if (si < ctx.nodes[u].succ.len) {
      stk_idx[sp - 1u] = si + 1u;
      uint32_t s = ctx.nodes[u].succ[si];
      if (!visited[s]) {
        visited[s] = 1u;
        stk_node[sp] = s;
        stk_idx[sp] = 0u;
        ++sp;
      }
    } else {
      po[po_len++] = u;
      --sp;
    }
  }

  uint32_t* rpo_no_entry = ctx.arena.alloc_n<uint32_t>(po_len);
  uint32_t* pred_cnt = ctx.arena.alloc_zero<uint32_t>(N);
  if (!rpo_no_entry || !pred_cnt) return -static_cast<int32_t>(HEX_ERR_OOM);
  uint32_t rpo_len = 0u;
  uint32_t total_edges = 0u;
  for (uint32_t i = po_len; i > 0u; --i) {
    uint32_t u = po[i - 1u];
    if (u != 1u) rpo_no_entry[rpo_len++] = u;
    for (uint32_t j = 0u; j < ctx.nodes[u].succ.len; ++j) {
      uint32_t s = ctx.nodes[u].succ[j];
      ++pred_cnt[s];
      ++total_edges;
    }
  }
  uint32_t* pred_off = ctx.arena.alloc_n<uint32_t>(N + 1u);
  uint32_t* pred_data = ctx.arena.alloc_n<uint32_t>(total_edges > 0u ? total_edges : 1u);
  uint32_t* pred_cur = ctx.arena.alloc_n<uint32_t>(N);
  if (!pred_off || !pred_data || !pred_cur) return -static_cast<int32_t>(HEX_ERR_OOM);
  pred_off[0u] = 0u;
  for (uint32_t i = 0u; i < N; ++i) {
    pred_cur[i] = pred_off[i];
    pred_off[i + 1u] = pred_off[i] + pred_cnt[i];
  }
  for (uint32_t i = po_len; i > 0u; --i) {
    uint32_t u = po[i - 1u];
    for (uint32_t j = 0u; j < ctx.nodes[u].succ.len; ++j) {
      uint32_t s = ctx.nodes[u].succ[j];
      pred_data[pred_cur[s]++] = u;
    }
  }

  // 2. Def ID space: 0..V-1 entry pseudo-defs, V..D-1 statement defs
  AVec<uint32_t> def_var;
  AVec<int32_t>  def_node;
  int32_t* node_def_id = ctx.arena.alloc_n<int32_t>(N);
  if (!node_def_id) return -static_cast<int32_t>(HEX_ERR_OOM);
  for (uint32_t i = 0u; i < N; ++i) node_def_id[i] = -1;
  for (uint32_t vi = 0u; vi < V; ++vi) {
    def_var.push(ctx.arena, vi);
    def_node.push(ctx.arena, -1);
  }
  for (uint32_t ni = 0u; ni < N; ++ni) {
    if (ctx.nodes[ni].def_vid != kNoId) {
      int32_t d = static_cast<int32_t>(def_var.len);
      node_def_id[ni] = d;
      def_var.push(ctx.arena, ctx.nodes[ni].def_vid);
      def_node.push(ctx.arena, static_cast<int32_t>(ni));
    }
  }
  const uint32_t D = def_var.len;
  const uint32_t W = (D + 31u) >> 5;
  if (ctx.arena.oom) return -static_cast<int32_t>(HEX_ERR_OOM);

  uint64_t vw64 = static_cast<uint64_t>(V) * static_cast<uint64_t>(W);
  uint64_t nw64 = static_cast<uint64_t>(N) * static_cast<uint64_t>(W);
  if (vw64 > 0x04000000ULL || nw64 > 0x04000000ULL) return -static_cast<int32_t>(HEX_ERR_OOM);
  uint32_t* var_mask = ctx.arena.alloc_zero<uint32_t>(static_cast<uint32_t>(vw64));
  uint32_t* rd_in = ctx.arena.alloc_zero<uint32_t>(static_cast<uint32_t>(nw64));
  uint32_t* rd_out = ctx.arena.alloc_zero<uint32_t>(static_cast<uint32_t>(nw64));
  uint8_t*  dirty = ctx.arena.alloc_zero<uint8_t>(N);
  uint8_t*  removed_node = ctx.arena.alloc_zero<uint8_t>(N);
  if (!var_mask || !rd_in || !rd_out || !dirty || !removed_node) return -static_cast<int32_t>(HEX_ERR_OOM);

  for (uint32_t d = 0u; d < D; ++d) {
    var_mask[def_var[d] * W + (d >> 5)] |= (1u << (d & 31u));
  }

  auto run_rd = [&]() -> bool {
    for (uint32_t i = 0u; i < N * W; ++i) { rd_in[i] = 0u; rd_out[i] = 0u; }
    for (uint32_t vi = 0u; vi < V; ++vi) {
      rd_out[1u * W + (vi >> 5)] |= (1u << (vi & 31u));
    }
    for (uint32_t i = 0u; i < N; ++i) dirty[i] = 0u;
    for (uint32_t i = 0u; i < rpo_len; ++i) dirty[rpo_no_entry[i]] = 1u;

    for (uint32_t iter = 0u; iter < 250u; ++iter) {
      bool changed = false;
      for (uint32_t ri = 0u; ri < rpo_len; ++ri) {
        uint32_t u = rpo_no_entry[ri];
        if (!dirty[u]) continue;
        dirty[u] = 0u;
        uint32_t u_off = u * W;
        uint32_t ps = pred_off[u], pe = pred_off[u + 1u];
        int32_t d = node_def_id[u];
        uint32_t d_var_off = (d >= 0) ? (def_var[static_cast<uint32_t>(d)] * W) : 0u;
        uint32_t d_word = (d >= 0) ? (static_cast<uint32_t>(d) >> 5) : 0xFFFFFFFFu;
        uint32_t d_bit = (d >= 0) ? (1u << (static_cast<uint32_t>(d) & 31u)) : 0u;
        bool out_ch = false;
        for (uint32_t w = 0u; w < W; ++w) {
          uint32_t in_w = 0u;
          for (uint32_t pi = ps; pi < pe; ++pi) {
            in_w |= rd_out[pred_data[pi] * W + w];
          }
          rd_in[u_off + w] = in_w;
          uint32_t new_out = in_w;
          if (d >= 0) {
            new_out &= ~var_mask[d_var_off + w];
            if (w == d_word) new_out |= d_bit;
          }
          if (new_out != rd_out[u_off + w]) {
            rd_out[u_off + w] = new_out;
            out_ch = true;
          }
        }
        if (out_ch) {
          changed = true;
          for (uint32_t si = 0u; si < ctx.nodes[u].succ.len; ++si) {
            dirty[ctx.nodes[u].succ[si]] = 1u;
          }
        }
      }
      if (!changed) return true;
    }
    return false; // bail
  };

  if (!run_rd()) return 0;

  // 3. Pre-Web Dead Pure Write elimination (up to 4 rounds)
  uint8_t* used_def = ctx.arena.alloc_zero<uint8_t>(D);
  if (!used_def) return -static_cast<int32_t>(HEX_ERR_OOM);
  for (uint32_t round = 0u; round < 4u; ++round) {
    for (uint32_t d = 0u; d < D; ++d) used_def[d] = 0u;
    for (uint32_t ri = 0u; ri < rpo_len; ++ri) {
      uint32_t nid = rpo_no_entry[ri];
      if (removed_node[nid]) continue;
      const CfgNode& n = ctx.nodes[nid];
      uint32_t in_off = nid * W;
      for (uint32_t ui = 0u; ui < n.uses.len; ++ui) {
        uint32_t vm_off = n.uses[ui].vid * W;
        for (uint32_t w = 0u; w < W; ++w) {
          uint32_t bits = rd_in[in_off + w] & var_mask[vm_off + w];
          while (bits) {
            uint32_t b = static_cast<uint32_t>(__builtin_ctz(bits));
            used_def[(w << 5) | b] = 1u;
            bits &= bits - 1u;
          }
        }
      }
    }
    bool removed_any = false;
    for (uint32_t ri = 0u; ri < rpo_len; ++ri) {
      uint32_t nid = rpo_no_entry[ri];
      if (removed_node[nid]) continue;
      int32_t d = node_def_id[nid];
      if (d < 0 || used_def[static_cast<uint32_t>(d)]) continue;
      CfgNode& n = ctx.nodes[nid];
      if (!is_pure_dead_def(n)) continue;
      if (n.def_kind == DK_UPDATE && n.live_idx >= 0 &&
          has_div_mod_assign(ctx.live[static_cast<uint32_t>(n.live_idx)].code)) {
        continue;
      }
      removed_node[nid] = 1u;
      node_def_id[nid] = -1;
      n.def_vid = kNoId;
      n.uses.len = 0u;
      n.def_kind = DK_NONE;
      n.rhs = {nullptr, 0u};
      n.copy_src_vid = kNoId;
      n.copy_flags = CF_NONE;
      n.copy_extern_src = {nullptr, 0u};
      removed_any = true;
    }
    if (!removed_any) break;
    if (!run_rd()) return 0;
  }

  // 4. Provably-U32 fixed-point (8 passes) + copyU32 verification + early self-copy removal
  uint8_t* def_u32 = ctx.arena.alloc_zero<uint8_t>(D);
  if (!def_u32) return -static_cast<int32_t>(HEX_ERR_OOM);

  auto all_reaching_u32 = [&](uint32_t nid, uint32_t src_vi) -> bool {
    uint32_t in_off = nid * W;
    uint32_t vm_off = src_vi * W;
    bool any = false;
    for (uint32_t w = 0u; w < W; ++w) {
      uint32_t bits = rd_in[in_off + w] & var_mask[vm_off + w];
      while (bits) {
        uint32_t b = static_cast<uint32_t>(__builtin_ctz(bits));
        any = true;
        if (!def_u32[(w << 5) | b]) return false;
        bits &= bits - 1u;
      }
    }
    return any;
  };

  for (uint32_t d = 0u; d < D; ++d) {
    int32_t nid = def_node[d];
    if (nid < 0) {
      if (var_info(def_var[d]).is_u32_or_narrow) def_u32[d] = 1u;
    } else if (!removed_node[static_cast<uint32_t>(nid)]) {
      const CfgNode& n = ctx.nodes[static_cast<uint32_t>(nid)];
      if (n.def_kind == DK_BLOCK && !n.rhs.empty() && has_uint32_cr_decl(n.rhs)) {
        def_u32[d] = 1u;
      } else if (n.def_kind == DK_PLAIN) {
        if ((!n.rhs.empty() && is_u32_rhs(n.rhs)) ||
            ((n.copy_flags & CF_COPY_U32) && n.def_vid != kNoId && !var_info(n.def_vid).decl_canon.eq_c("i32")) ||
            (n.copy_src_vid != kNoId && !(n.copy_flags & CF_COPY_LOW32_ONLY) && var_info(n.copy_src_vid).is_u32_or_narrow)) {
          def_u32[d] = 1u;
        }
      }
    }
  }
  for (uint32_t pass = 0u; pass < 8u; ++pass) {
    bool ch = false;
    for (uint32_t d = V; d < D; ++d) {
      if (def_u32[d]) continue;
      int32_t nid = def_node[d];
      if (nid < 0 || removed_node[static_cast<uint32_t>(nid)]) continue;
      const CfgNode& n = ctx.nodes[static_cast<uint32_t>(nid)];
      if (n.def_kind != DK_PLAIN || n.copy_src_vid == kNoId ||
          (n.copy_flags & CF_COPY_U32) || (n.copy_flags & CF_COPY_LOW32_ONLY)) continue;
      if (n.def_vid == kNoId) continue;
      Str ct = var_info(n.def_vid).decl_canon;
      if (!(ct.eq_c("u64") || ct.eq_c("u32") || ct.eq_c("u16") || ct.eq_c("u8"))) continue;
      if (all_reaching_u32(static_cast<uint32_t>(nid), n.copy_src_vid)) {
        def_u32[d] = 1u;
        ch = true;
      }
    }
    if (!ch) break;
  }

  bool removed_self_copy = false;
  for (uint32_t ni = 0u; ni < N; ++ni) {
    if (removed_node[ni]) continue;
    CfgNode& n = ctx.nodes[ni];
    if (n.copy_flags & CF_COPY_U32) {
      uint32_t src_vi = (n.copy_src_vid != kNoId) ? n.copy_src_vid : n.def_vid;
      if (src_vi == kNoId || !all_reaching_u32(ni, src_vi)) {
        n.copy_flags |= CF_COPY_LOW32_ONLY;
      }
    }
    if (n.kind == NK_STMT && n.def_kind == DK_PLAIN && n.def_vid != kNoId &&
        n.copy_src_vid == kNoId && n.copy_extern_src.empty() && n.live_idx >= 0) {
      Str c = ctx.live[static_cast<uint32_t>(n.live_idx)].code;
      bool kill = false;
      Str d1, s1, ct1;
      if (match_plain_copy(c, &d1, &s1) && d1.eq(s1)) {
        kill = true;
      } else if ((n.copy_flags & CF_COPY_U32) && !(n.copy_flags & CF_COPY_LOW32_ONLY) &&
                 match_u32_copy(c, &d1, &s1) && d1.eq(s1)) {
        kill = true;
      } else if ((n.copy_flags & CF_COPY_IDENT_CAST) && match_cast_copy(c, &d1, &ct1, &s1) && d1.eq(s1)) {
        kill = true;
      }
      if (kill) {
        removed_node[ni] = 1u;
        node_def_id[ni] = -1;
        n.def_vid = kNoId;
        n.uses.len = 0u;
        n.def_kind = DK_NONE;
        n.rhs = {nullptr, 0u};
        n.copy_flags = CF_NONE;
        removed_self_copy = true;
      }
    }
  }
  if (removed_self_copy) {
    if (!run_rd()) return 0;
  }

  // 5. Web formation (DSU over 0..D-1)
  uint32_t* parent = ctx.arena.alloc_n<uint32_t>(D);
  uint8_t*  entry_read = ctx.arena.alloc_zero<uint8_t>(V);
  uint8_t*  def_reached_use = ctx.arena.alloc_zero<uint8_t>(D);
  if (!parent || !entry_read || !def_reached_use) return -static_cast<int32_t>(HEX_ERR_OOM);
  for (uint32_t d = 0u; d < D; ++d) parent[d] = d;

  for (uint32_t ni = 0u; ni < N; ++ni) {
    CfgNode& n = ctx.nodes[ni];
    uint32_t in_off = ni * W;
    for (uint32_t ui = 0u; ui < n.uses.len; ++ui) {
      UseRef& u = n.uses[ui];
      uint32_t vm_off = u.vid * W;
      int32_t first_def = -1;
      for (uint32_t w = 0u; w < W; ++w) {
        uint32_t bits = rd_in[in_off + w] & var_mask[vm_off + w];
        while (bits) {
          uint32_t b = static_cast<uint32_t>(__builtin_ctz(bits));
          uint32_t d = (w << 5) | b;
          def_reached_use[d] = 1u;
          if (d < V) entry_read[u.vid] = 1u;
          if (first_def < 0) first_def = static_cast<int32_t>(d);
          else dsu_union(parent, static_cast<uint32_t>(first_def), d);
          bits &= bits - 1u;
        }
      }
      if (first_def < 0) {
        first_def = static_cast<int32_t>(u.vid);
        entry_read[u.vid] = 1u;
      }
      u.def_id = first_def;
      if (u.is_update && node_def_id[ni] >= 0) {
        dsu_union(parent, static_cast<uint32_t>(first_def), static_cast<uint32_t>(node_def_id[ni]));
      }
    }
  }

  // 5b. Non-entry self-update union
  for (uint32_t ni = 0u; ni < N; ++ni) {
    const CfgNode& n = ctx.nodes[ni];
    if (n.def_kind != DK_PLAIN || n.def_vid == kNoId) continue;
    int32_t d = node_def_id[ni];
    if (d < 0 || !def_reached_use[static_cast<uint32_t>(d)]) continue;
    uint32_t vi = n.def_vid;
    if (!var_info(vi).split_var) continue;
    int32_t self_def_id = -1;
    for (uint32_t ui = 0u; ui < n.uses.len; ++ui) {
      if (n.uses[ui].vid == vi) { self_def_id = n.uses[ui].def_id; break; }
    }
    if (self_def_id < 0) continue;
    uint32_t in_off = ni * W;
    if (rd_in[in_off + (vi >> 5)] & (1u << (vi & 31u))) continue; // entry bit set
    uint32_t vm_off = vi * W;
    bool has_reach = false;
    for (uint32_t w = 0u; w < W; ++w) {
      if (rd_in[in_off + w] & var_mask[vm_off + w]) { has_reach = true; break; }
    }
    if (!has_reach) continue;
    if (!n.rhs.empty()) {
      if (has_general_call(n.rhs)) continue;
      if (is_narrow_deref_load_rhs(n.rhs)) continue;
    }
    dsu_union(parent, static_cast<uint32_t>(self_def_id), static_cast<uint32_t>(d));
  }

  // 5c. Non-candidate local variables stay in 1 web
  for (uint32_t vi = 0u; vi < V; ++vi) {
    if (var_info(vi).split_var) continue;
    int32_t first_d = entry_read[vi] ? static_cast<int32_t>(vi) : -1;
    for (uint32_t d = V; d < D; ++d) {
      if (def_var[d] != vi) continue;
      if (first_d < 0) first_d = static_cast<int32_t>(d);
      else dsu_union(parent, static_cast<uint32_t>(first_d), d);
    }
  }

  // 5d. Merge 0-use dead defs per variable
  uint8_t* web_has_use = ctx.arena.alloc_zero<uint8_t>(D);
  int32_t* dead_web_by_var = ctx.arena.alloc_n<int32_t>(V);
  if (!web_has_use || !dead_web_by_var) return -static_cast<int32_t>(HEX_ERR_OOM);
  for (uint32_t vi = 0u; vi < V; ++vi) dead_web_by_var[vi] = -1;
  for (uint32_t ni = 0u; ni < N; ++ni) {
    const CfgNode& n = ctx.nodes[ni];
    for (uint32_t ui = 0u; ui < n.uses.len; ++ui) {
      if (n.uses[ui].def_id >= 0) web_has_use[dsu_find(parent, static_cast<uint32_t>(n.uses[ui].def_id))] = 1u;
    }
  }
  for (uint32_t d = V; d < D; ++d) {
    uint32_t r = dsu_find(parent, d);
    if (web_has_use[r]) continue;
    uint32_t vi = def_var[d];
    if (dead_web_by_var[vi] < 0) dead_web_by_var[vi] = static_cast<int32_t>(r);
    else dsu_union(parent, static_cast<uint32_t>(dead_web_by_var[vi]), r);
  }

  // 6. Assign dense Web IDs 0..K-1 (deterministic order matching JS)
  int32_t* root_to_web = ctx.arena.alloc_n<int32_t>(D);
  uint32_t* web_to_root = ctx.arena.alloc_n<uint32_t>(D);
  if (!root_to_web || !web_to_root) return -static_cast<int32_t>(HEX_ERR_OOM);
  for (uint32_t d = 0u; d < D; ++d) root_to_web[d] = -1;
  uint32_t K = 0u;
  auto get_web_id = [&](uint32_t x) -> uint32_t {
    uint32_t r = dsu_find(parent, x);
    if (root_to_web[r] < 0) {
      root_to_web[r] = static_cast<int32_t>(K);
      web_to_root[K] = r;
      ++K;
    }
    return static_cast<uint32_t>(root_to_web[r]);
  };
  for (uint32_t vi = 0u; vi < V; ++vi) if (entry_read[vi]) get_web_id(vi);
  for (uint32_t d = V; d < D; ++d) get_web_id(d);

  const uint32_t Ww = (K + 31u) >> 5;
  const uint32_t K_alloc = (K > 0u) ? K : 1u;
  uint32_t* w_parent = ctx.arena.alloc_n<uint32_t>(K_alloc);
  uint8_t*  w_entry = ctx.arena.alloc_zero<uint8_t>(K_alloc);
  uint8_t*  w_param_entry = ctx.arena.alloc_zero<uint8_t>(K_alloc);
  uint8_t*  w_has_high_bits = ctx.arena.alloc_zero<uint8_t>(K_alloc);
  uint32_t* w_def_count = ctx.arena.alloc_zero<uint32_t>(K_alloc);
  uint8_t*  w_is_cand = ctx.arena.alloc_zero<uint8_t>(K_alloc);
  uint8_t*  w_is_stack_slot = ctx.arena.alloc_zero<uint8_t>(K_alloc);
  Str*      w_canon_type = ctx.arena.alloc_n<Str>(K_alloc);
  AVec<uint32_t>* web_def_nodes = ctx.arena.alloc_n<AVec<uint32_t>>(K_alloc);
  AVec<WebUseRef>* web_uses = ctx.arena.alloc_n<AVec<WebUseRef>>(K_alloc);
  if (!w_parent || !w_entry || !w_param_entry || !w_has_high_bits || !w_def_count ||
      !w_is_cand || !w_is_stack_slot || !w_canon_type || !web_def_nodes || !web_uses) {
    return -static_cast<int32_t>(HEX_ERR_OOM);
  }
  for (uint32_t i = 0u; i < K; ++i) {
    w_parent[i] = i;
    w_canon_type[i] = {nullptr, 0u};
    web_def_nodes[i] = {};
    web_uses[i] = {};
  }

  for (uint32_t vi = 0u; vi < V; ++vi) {
    if (!entry_read[vi]) continue;
    uint32_t w = get_web_id(vi);
    const VarInfo& info = var_info(vi);
    w_entry[w] = 1u;
    if (info.decl_is_param_init) w_param_entry[w] = 1u;
    if (info.split_var) w_is_cand[w] = 1u;
    if (w_canon_type[w].empty() && !info.decl_canon.empty()) w_canon_type[w] = info.decl_canon;
  }
  for (uint32_t d = V; d < D; ++d) {
    uint32_t w = get_web_id(d);
    const VarInfo& info = var_info(def_var[d]);
    if (info.split_var) w_is_cand[w] = 1u;
    if (info.is_stack_slot) w_is_stack_slot[w] = 1u;
    if (w_canon_type[w].empty() && !info.decl_canon.empty()) w_canon_type[w] = info.decl_canon;
    ++w_def_count[w];
    if (def_node[d] >= 0) {
      web_def_nodes[w].push(ctx.arena, static_cast<uint32_t>(def_node[d]));
    }
  }
  for (uint32_t ni = 0u; ni < N; ++ni) {
    const CfgNode& n = ctx.nodes[ni];
    for (uint32_t ui = 0u; ui < n.uses.len; ++ui) {
      if (n.uses[ui].at >= 0 && n.uses[ui].def_id >= 0) {
        uint32_t w = get_web_id(static_cast<uint32_t>(n.uses[ui].def_id));
        web_uses[w].push(ctx.arena, WebUseRef{ni, ui});
      }
    }
  }
  if (ctx.arena.oom) return -static_cast<int32_t>(HEX_ERR_OOM);

  auto w_find = [&](uint32_t x) -> uint32_t { return dsu_find(w_parent, x); };

  // Predicates for coalescing & param forwarding
  auto all_uses_match_cast = [&](uint32_t wid, uint8_t cast_kind) -> bool {
    const AVec<WebUseRef>& uses = web_uses[wid];
    if (uses.len == 0u) return false;
    for (uint32_t i = 0u; i < uses.len; ++i) {
      uint32_t nid = uses[i].node_id;
      if (removed_node[nid]) continue;
      const CfgNode& n = ctx.nodes[nid];
      const UseRef& u = n.uses[uses[i].use_idx];
      Str code = ctx.live[static_cast<uint32_t>(n.live_idx)].code;
      if (!is_use_wrapped_by_cast(code, static_cast<uint32_t>(u.at), var_info(u.vid).name.n, cast_kind)) return false;
    }
    return true;
  };

  auto all_uses_low32_only = [&](uint32_t wid) -> bool {
    const AVec<WebUseRef>& uses = web_uses[wid];
    if (uses.len == 0u) return false;
    for (uint32_t i = 0u; i < uses.len; ++i) {
      uint32_t nid = uses[i].node_id;
      if (removed_node[nid]) continue;
      const CfgNode& n = ctx.nodes[nid];
      const UseRef& u = n.uses[uses[i].use_idx];
      Str code = ctx.live[static_cast<uint32_t>(n.live_idx)].code;
      uint32_t ulen = var_info(u.vid).name.n;
      if (is_use_wrapped_by_cast(code, static_cast<uint32_t>(u.at), ulen, 0u)) continue;
      if (is_u32_ring_wrapped_use(code, static_cast<uint32_t>(u.at))) continue;
      if (is_low32_masked_use(code, static_cast<uint32_t>(u.at), ulen)) continue;
      if (is_narrow_store_rhs_use(code, static_cast<uint32_t>(u.at), ulen)) continue;
      if (n.kind == NK_STMT && n.def_kind == DK_PLAIN && n.copy_src_vid == u.vid &&
          n.def_vid != kNoId && var_info(n.def_vid).canon_is_narrow) {
        continue;
      }
      return false;
    }
    return true;
  };

  auto is_plain_u32_or_u64_copy_use = [&](const CfgNode& n, const UseRef& u) -> bool {
    if (n.kind != NK_STMT || n.def_kind != DK_PLAIN || n.copy_src_vid != u.vid ||
        (n.copy_flags & CF_COPY_U32) || n.def_vid == kNoId) return false;
    const VarInfo& di = var_info(n.def_vid);
    return di.decl_canon.eq_c("u64") || di.canon_is_narrow;
  };

  auto all_uses_safe_as_u32 = [&](uint32_t wid, int32_t skip_nid) -> bool {
    const AVec<WebUseRef>& uses = web_uses[wid];
    uint32_t checked = 0u;
    for (uint32_t i = 0u; i < uses.len; ++i) {
      uint32_t nid = uses[i].node_id;
      if (static_cast<int32_t>(nid) == skip_nid || removed_node[nid]) continue;
      ++checked;
      const CfgNode& n = ctx.nodes[nid];
      const UseRef& u = n.uses[uses[i].use_idx];
      if (is_plain_u32_or_u64_copy_use(n, u)) continue;
      Str code = ctx.live[static_cast<uint32_t>(n.live_idx)].code;
      if (!is_use_safe_as_u32(code, static_cast<uint32_t>(u.at), var_info(u.vid).name.n)) return false;
    }
    return skip_nid >= 0 ? true : (checked > 0u);
  };

  auto all_other_defs_are_u32 = [&](uint32_t wid, int32_t skip_nid) -> bool {
    const AVec<uint32_t>& dnodes = web_def_nodes[wid];
    for (uint32_t i = 0u; i < dnodes.len; ++i) {
      uint32_t nid = dnodes[i];
      if (static_cast<int32_t>(nid) == skip_nid || removed_node[nid]) continue;
      const CfgNode& dn = ctx.nodes[nid];
      if (dn.def_kind == DK_BLOCK && !dn.rhs.empty() && has_uint32_cr_decl(dn.rhs)) continue;
      if (dn.def_kind == DK_PLAIN && !dn.rhs.empty() && is_u32_rhs(dn.rhs)) continue;
      if (dn.def_kind == DK_PLAIN && dn.copy_src_vid != kNoId && !(dn.copy_flags & CF_COPY_U32)) {
        int32_t su_def = -1;
        for (uint32_t ui = 0u; ui < dn.uses.len; ++ui) {
          if (dn.uses[ui].vid == dn.copy_src_vid) { su_def = dn.uses[ui].def_id; break; }
        }
        if (su_def >= 0) {
          int32_t sw0 = root_to_web[dsu_find(parent, static_cast<uint32_t>(su_def))];
          if (sw0 >= 0) {
            uint32_t sw = w_find(static_cast<uint32_t>(sw0));
            if (w_canon_type[sw].eq_c("u32") && !w_has_high_bits[sw]) continue;
          }
        }
      }
      return false;
    }
    return true;
  };

  auto all_other_defs_are_pure_self_step = [&](uint32_t wid, uint32_t skip_nid) -> bool {
    const AVec<uint32_t>& dnodes = web_def_nodes[wid];
    for (uint32_t i = 0u; i < dnodes.len; ++i) {
      uint32_t nid = dnodes[i];
      if (nid == skip_nid || removed_node[nid]) continue;
      const CfgNode& dn = ctx.nodes[nid];
      if (dn.def_kind == DK_UPDATE) {
        if (!dn.rhs.empty() && (has_general_call(dn.rhs) || has_deref_paren(dn.rhs))) return false;
        continue;
      }
      if (dn.def_kind == DK_PLAIN && !dn.rhs.empty()) {
        if (has_general_call(dn.rhs) || has_deref_paren(dn.rhs)) return false;
        bool self_ref = false;
        for (uint32_t ui = 0u; ui < dn.uses.len; ++ui) {
          if (dn.uses[ui].def_id >= 0) {
            int32_t uw0 = root_to_web[dsu_find(parent, static_cast<uint32_t>(dn.uses[ui].def_id))];
            if (uw0 >= 0 && w_find(static_cast<uint32_t>(uw0)) == wid) { self_ref = true; break; }
          }
        }
        if (self_ref) continue;
      }
      return false;
    }
    return true;
  };

  // 7. Copy coalescing (up to 8 rounds)
  AVec<uint32_t> copy_nodes;
  for (uint32_t ri = 0u; ri < rpo_len; ++ri) {
    uint32_t nid = rpo_no_entry[ri];
    const CfgNode& n = ctx.nodes[nid];
    if (n.kind == NK_STMT && n.def_kind == DK_PLAIN && n.copy_src_vid != kNoId &&
        n.def_vid != kNoId && n.def_vid != n.copy_src_vid) {
      copy_nodes.push(ctx.arena, nid);
    }
  }

  uint64_t nww64 = static_cast<uint64_t>(N) * static_cast<uint64_t>(Ww);
  uint64_t kww64 = static_cast<uint64_t>(K) * static_cast<uint64_t>(Ww);
  if (nww64 > 0x04000000ULL || kww64 > 0x04000000ULL) return -static_cast<int32_t>(HEX_ERR_OOM);
  uint32_t* live_in = ctx.arena.alloc_zero<uint32_t>(nww64 > 0u ? static_cast<uint32_t>(nww64) : 1u);
  uint32_t* live_out = ctx.arena.alloc_zero<uint32_t>(nww64 > 0u ? static_cast<uint32_t>(nww64) : 1u);
  uint32_t* adj = ctx.arena.alloc_zero<uint32_t>(kww64 > 0u ? static_cast<uint32_t>(kww64) : 1u);
  int32_t*  node_def_w = ctx.arena.alloc_n<int32_t>(N);
  int32_t*  node_skip_src = ctx.arena.alloc_n<int32_t>(N);
  AVec<uint32_t>* node_use_ws = ctx.arena.alloc_n<AVec<uint32_t>>(N);
  uint8_t*  round_merged = ctx.arena.alloc_zero<uint8_t>(K_alloc);
  uint8_t*  l_dirty = ctx.arena.alloc_zero<uint8_t>(N);
  if (!live_in || !live_out || !adj || !node_def_w || !node_skip_src || !node_use_ws ||
      !round_merged || !l_dirty) {
    return -static_cast<int32_t>(HEX_ERR_OOM);
  }
  for (uint32_t i = 0u; i < N; ++i) node_use_ws[i] = {};

  auto interferes_directly = [&](uint32_t skip_nid, uint32_t wA, uint32_t wB) -> bool {
    if (round_merged[wA] || round_merged[wB]) return true;
    uint32_t b_word = wB >> 5, b_mask = 1u << (wB & 31u);
    const AVec<uint32_t>& da = web_def_nodes[wA];
    for (uint32_t i = 0u; i < da.len; ++i) {
      uint32_t mid = da[i];
      if (mid == skip_nid || removed_node[mid] || !visited[mid]) continue;
      if (live_out[mid * Ww + b_word] & b_mask) return true;
      if (ctx.nodes[mid].kind == NK_FOR) {
        const AVec<uint32_t>& uws = node_use_ws[mid];
        for (uint32_t j = 0u; j < uws.len; ++j) if (uws[j] == wB) return true;
      }
    }
    uint32_t a_word = wA >> 5, a_mask = 1u << (wA & 31u);
    const AVec<uint32_t>& db = web_def_nodes[wB];
    for (uint32_t i = 0u; i < db.len; ++i) {
      uint32_t mid = db[i];
      if (mid == skip_nid || removed_node[mid] || !visited[mid]) continue;
      if (live_out[mid * Ww + a_word] & a_mask) return true;
      if (ctx.nodes[mid].kind == NK_FOR) {
        const AVec<uint32_t>& uws = node_use_ws[mid];
        for (uint32_t j = 0u; j < uws.len; ++j) if (uws[j] == wA) return true;
      }
    }
    return false;
  };

  for (uint32_t round = 0u; round < 8u && K > 0u; ++round) {
    bool has_live_copy = false;
    for (uint32_t i = 0u; i < copy_nodes.len; ++i) {
      if (!removed_node[copy_nodes[i]]) { has_live_copy = true; break; }
    }
    if (!has_live_copy) break;

    for (uint32_t i = 0u; i < N; ++i) {
      node_def_w[i] = -1;
      node_skip_src[i] = -1;
      node_use_ws[i].len = 0u;
    }
    for (uint32_t ri = 0u; ri < rpo_len; ++ri) {
      uint32_t nid = rpo_no_entry[ri];
      if (removed_node[nid]) continue;
      const CfgNode& n = ctx.nodes[nid];
      int32_t d = node_def_id[nid];
      if (d >= 0) {
        int32_t w0 = root_to_web[dsu_find(parent, static_cast<uint32_t>(d))];
        if (w0 >= 0) node_def_w[nid] = static_cast<int32_t>(w_find(static_cast<uint32_t>(w0)));
      }
      for (uint32_t ui = 0u; ui < n.uses.len; ++ui) {
        if (n.uses[ui].def_id < 0) continue;
        int32_t w0 = root_to_web[dsu_find(parent, static_cast<uint32_t>(n.uses[ui].def_id))];
        if (w0 < 0) continue;
        uint32_t w = w_find(static_cast<uint32_t>(w0));
        bool dup = false;
        for (uint32_t j = 0u; j < node_use_ws[nid].len; ++j) {
          if (node_use_ws[nid][j] == w) { dup = true; break; }
        }
        if (!dup) node_use_ws[nid].push(ctx.arena, w);
      }
      if (n.kind == NK_STMT && n.def_kind == DK_PLAIN && n.copy_src_vid != kNoId &&
          !(n.copy_flags & CF_COPY_LOW32_ONLY) && node_def_w[nid] >= 0) {
        int32_t su_def = -1;
        for (uint32_t ui = 0u; ui < n.uses.len; ++ui) {
          if (n.uses[ui].vid == n.copy_src_vid) { su_def = n.uses[ui].def_id; break; }
        }
        if (su_def >= 0) {
          int32_t sw0 = root_to_web[dsu_find(parent, static_cast<uint32_t>(su_def))];
          if (sw0 >= 0) {
            uint32_t sw = w_find(static_cast<uint32_t>(sw0));
            uint32_t dw = static_cast<uint32_t>(node_def_w[nid]);
            if (!w_canon_type[dw].empty() && w_canon_type[dw].eq(w_canon_type[sw])) {
              node_skip_src[nid] = static_cast<int32_t>(sw);
            }
          }
        }
      }
    }

    // Liveness fixed-point in postorder (max 250 iters)
    for (uint32_t i = 0u; i < N * Ww; ++i) { live_in[i] = 0u; live_out[i] = 0u; }
    for (uint32_t i = 0u; i < N; ++i) l_dirty[i] = 0u;
    for (uint32_t i = 0u; i < po_len; ++i) l_dirty[po[i]] = 1u;

    bool liveness_ok = false;
    for (uint32_t iter = 0u; iter < 250u; ++iter) {
      bool changed = false;
      for (uint32_t pi = 0u; pi < po_len; ++pi) {
        uint32_t u = po[pi];
        if (!l_dirty[u]) continue;
        l_dirty[u] = 0u;
        uint32_t u_off = u * Ww;
        int32_t dw = node_def_w[u];
        uint32_t dw_word = (dw >= 0) ? (static_cast<uint32_t>(dw) >> 5) : 0xFFFFFFFFu;
        uint32_t dw_bit = (dw >= 0) ? (1u << (static_cast<uint32_t>(dw) & 31u)) : 0u;
        const AVec<uint32_t>& succs = ctx.nodes[u].succ;
        const AVec<uint32_t>& uws = node_use_ws[u];
        bool in_ch = false;
        for (uint32_t w = 0u; w < Ww; ++w) {
          uint32_t out_w = 0u;
          for (uint32_t si = 0u; si < succs.len; ++si) {
            out_w |= live_in[succs[si] * Ww + w];
          }
          live_out[u_off + w] = out_w;
          uint32_t new_in = out_w;
          if (w == dw_word) new_in &= ~dw_bit;
          for (uint32_t j = 0u; j < uws.len; ++j) {
            if ((uws[j] >> 5) == w) new_in |= (1u << (uws[j] & 31u));
          }
          if (new_in != live_in[u_off + w]) {
            live_in[u_off + w] = new_in;
            in_ch = true;
          }
        }
        if (in_ch) {
          changed = true;
          uint32_t ps = pred_off[u], pe = pred_off[u + 1u];
          for (uint32_t k = ps; k < pe; ++k) l_dirty[pred_data[k]] = 1u;
        }
      }
      if (!changed) { liveness_ok = true; break; }
    }
    if (!liveness_ok) break;

    // Build interference matrix adj[K * Ww]
    for (uint32_t i = 0u; i < K * Ww; ++i) adj[i] = 0u;
    for (uint32_t ri = 0u; ri < rpo_len; ++ri) {
      uint32_t u = rpo_no_entry[ri];
      int32_t dw = node_def_w[u];
      if (dw < 0) continue;
      uint32_t d = static_cast<uint32_t>(dw);
      int32_t skip_w = node_skip_src[u];
      uint32_t d_word = d >> 5, d_mask = 1u << (d & 31u);
      uint32_t d_row = d * Ww;
      uint32_t out_off = u * Ww;
      for (uint32_t w = 0u; w < Ww; ++w) {
        uint32_t bits = live_out[out_off + w];
        if (w == d_word) bits &= ~d_mask;
        if (skip_w >= 0 && (static_cast<uint32_t>(skip_w) >> 5) == w) {
          bits &= ~(1u << (static_cast<uint32_t>(skip_w) & 31u));
        }
        if (!bits) continue;
        adj[d_row + w] |= bits;
        while (bits) {
          uint32_t b = static_cast<uint32_t>(__builtin_ctz(bits));
          uint32_t o = (w << 5) | b;
          adj[o * Ww + d_word] |= d_mask;
          bits &= bits - 1u;
        }
      }
      if (ctx.nodes[u].kind == NK_FOR) {
        const AVec<uint32_t>& uws = node_use_ws[u];
        for (uint32_t j = 0u; j < uws.len; ++j) {
          uint32_t o = uws[j];
          if (o == d) continue;
          adj[d_row + (o >> 5)] |= (1u << (o & 31u));
          adj[o * Ww + d_word] |= d_mask;
        }
      }
    }

    for (uint32_t i = 0u; i < K; ++i) round_merged[i] = 0u;
    bool coalesced = false;

    for (uint32_t ci = 0u; ci < copy_nodes.len; ++ci) {
      uint32_t nid = copy_nodes[ci];
      if (removed_node[nid]) continue;
      const CfgNode& n = ctx.nodes[nid];
      int32_t d_id = node_def_id[nid];
      if (d_id < 0) continue;
      int32_t su_def = -1;
      for (uint32_t ui = 0u; ui < n.uses.len; ++ui) {
        if (n.uses[ui].vid == n.copy_src_vid) { su_def = n.uses[ui].def_id; break; }
      }
      if (su_def < 0) continue;
      int32_t wd0 = root_to_web[dsu_find(parent, static_cast<uint32_t>(d_id))];
      int32_t ws0 = root_to_web[dsu_find(parent, static_cast<uint32_t>(su_def))];
      if (wd0 < 0 || ws0 < 0) continue;
      uint32_t w_dst = w_find(static_cast<uint32_t>(wd0));
      uint32_t w_src = w_find(static_cast<uint32_t>(ws0));
      bool low32_only = ((n.copy_flags & CF_COPY_LOW32_ONLY) != 0u) ||
                        (((n.copy_flags & CF_COPY_U32) != 0u) && w_has_high_bits[w_src] != 0u);

      if (w_dst == w_src) {
        if (low32_only && !all_uses_low32_only(w_dst)) continue;
        if (low32_only) w_has_high_bits[w_dst] = 1u;
        removed_node[nid] = 1u;
        if (w_def_count[w_dst] > 0u) --w_def_count[w_dst];
        coalesced = true;
        continue;
      }

      Str t_dst = w_canon_type[w_dst];
      Str t_src = w_canon_type[w_src];
      if (t_dst.empty() || t_src.empty() || w_entry[w_dst]) continue;
      if (w_is_stack_slot[w_dst] && w_is_stack_slot[w_src] && w_def_count[w_dst] > 1u) continue;
      if (w_entry[w_src] && w_def_count[w_dst] > 1u) {
        if (!w_param_entry[w_src] || !t_dst.eq(t_src) || low32_only ||
            !all_other_defs_are_pure_self_step(w_dst, nid)) {
          continue;
        }
      }

      bool can_coalesce = false;
      bool force_keep_src = false;
      bool force_keep_dst = false;
      uint8_t truncating_copy = low32_only ? 1u : 0u;

      if (t_dst.eq(t_src)) {
        if (low32_only) {
          if (w_def_count[w_dst] == 1u && all_uses_low32_only(w_dst) && !interferes_directly(nid, w_dst, w_src)) {
            can_coalesce = true;
            force_keep_src = true;
            truncating_copy = 1u;
          }
        } else if (!(adj[w_dst * Ww + (w_src >> 5)] & (1u << (w_src & 31u)))) {
          can_coalesce = true;
        }
      } else if (t_dst.eq_c("u64") && t_src.eq_c("u32") && !w_has_high_bits[w_src]) {
        if (all_uses_safe_as_u32(w_dst, -1)) {
          bool ok_multi = (w_def_count[w_dst] == 1u);
          if (!ok_multi && !w_entry[w_src] && all_other_defs_are_u32(w_dst, static_cast<int32_t>(nid))) {
            bool writes_back = false;
            const AVec<WebUseRef>& duses = web_uses[w_dst];
            for (uint32_t j = 0u; j < duses.len; ++j) {
              uint32_t unid = duses[j].node_id;
              if (removed_node[unid]) continue;
              const CfgNode& un = ctx.nodes[unid];
              int32_t ud = node_def_id[unid];
              if (un.kind == NK_STMT && un.def_kind == DK_PLAIN &&
                  un.copy_src_vid == un.uses[duses[j].use_idx].vid && ud >= 0) {
                int32_t uw0 = root_to_web[dsu_find(parent, static_cast<uint32_t>(ud))];
                if (uw0 >= 0 && w_find(static_cast<uint32_t>(uw0)) == w_src) {
                  writes_back = true;
                  break;
                }
              }
            }
            ok_multi = writes_back;
          }
          if (ok_multi && !interferes_directly(nid, w_dst, w_src)) {
            can_coalesce = true;
            force_keep_src = true;
          }
        }
      } else if (t_dst.eq_c("u32") && t_src.eq_c("u64")) {
        bool is_provably_u32_copy = ((n.copy_flags & CF_COPY_U32) != 0u) && !low32_only;
        if (is_provably_u32_copy && !w_entry[w_src] && !w_has_high_bits[w_src] &&
            all_other_defs_are_u32(w_src, -1) && all_uses_safe_as_u32(w_src, static_cast<int32_t>(nid)) &&
            !interferes_directly(nid, w_dst, w_src)) {
          can_coalesce = true;
          force_keep_dst = true;
          truncating_copy = 0u;
        } else if (w_def_count[w_dst] == 1u &&
                   (is_provably_u32_copy ? all_uses_safe_as_u32(w_dst, -1) : all_uses_low32_only(w_dst)) &&
                   !interferes_directly(nid, w_dst, w_src)) {
          can_coalesce = true;
          force_keep_src = true;
          truncating_copy = is_provably_u32_copy ? 0u : 1u;
        }
      } else if (t_dst.eq_c("i32") && t_src.eq_c("u64")) {
        if (w_def_count[w_dst] == 1u && all_uses_low32_only(w_dst) && !interferes_directly(nid, w_dst, w_src)) {
          can_coalesce = true;
          force_keep_src = true;
          truncating_copy = 1u;
        }
      }

      if (!can_coalesce) continue;

      uint32_t keep = force_keep_dst
          ? w_dst
          : ((force_keep_src || w_entry[w_src] || w_is_cand[w_src] || !w_is_cand[w_dst]) ? w_src : w_dst);
      uint32_t drop = (keep == w_src) ? w_dst : w_src;

      w_parent[drop] = keep;
      dsu_union(parent, web_to_root[keep], web_to_root[drop]);
      w_entry[keep] |= w_entry[drop];
      w_param_entry[keep] |= w_param_entry[drop];
      w_has_high_bits[keep] |= (w_has_high_bits[drop] | truncating_copy);
      w_is_cand[keep] |= w_is_cand[drop];
      w_is_stack_slot[keep] |= w_is_stack_slot[drop];
      w_def_count[keep] = w_def_count[keep] + w_def_count[drop] - 1u;
      for (uint32_t j = 0u; j < web_def_nodes[drop].len; ++j) {
        web_def_nodes[keep].push(ctx.arena, web_def_nodes[drop][j]);
      }
      web_def_nodes[drop].len = 0u;
      for (uint32_t j = 0u; j < web_uses[drop].len; ++j) {
        web_uses[keep].push(ctx.arena, web_uses[drop][j]);
      }
      web_uses[drop].len = 0u;
      // Symmetric OR of adj rows/cols
      uint32_t k_row = keep * Ww, d_row = drop * Ww;
      uint32_t k_word = keep >> 5, k_mask = 1u << (keep & 31u);
      for (uint32_t w = 0u; w < Ww; ++w) {
        uint32_t bits = adj[d_row + w];
        if (!bits) continue;
        adj[k_row + w] |= bits;
        while (bits) {
          uint32_t b = static_cast<uint32_t>(__builtin_ctz(bits));
          uint32_t o = (w << 5) | b;
          adj[o * Ww + k_word] |= k_mask;
          bits &= bits - 1u;
        }
      }
      adj[k_row + k_word] &= ~k_mask;
      round_merged[keep] = 1u;
      round_merged[drop] = 1u;
      removed_node[nid] = 1u;
      coalesced = true;
    }
    if (!coalesced) break;
  }
  if (ctx.arena.oom) return -static_cast<int32_t>(HEX_ERR_OOM);

  // 8. Read-only parameter forwarding (3 passes: externAlias + stripCastCopyNodes)
  Str* extern_alias = ctx.arena.alloc_n<Str>(D);
  uint8_t* strip_cast_copy_nodes = ctx.arena.alloc_zero<uint8_t>(N);
  if (!extern_alias || !strip_cast_copy_nodes) return -static_cast<int32_t>(HEX_ERR_OOM);
  for (uint32_t d = 0u; d < D; ++d) extern_alias[d] = {nullptr, 0u};

  // Pass A: external/param copy folding
  for (uint32_t ri = 0u; ri < rpo_len; ++ri) {
    uint32_t nid = rpo_no_entry[ri];
    if (removed_node[nid]) continue;
    const CfgNode& n = ctx.nodes[nid];
    if (n.kind != NK_STMT || n.def_kind != DK_PLAIN || n.copy_extern_src.empty()) continue;
    Str ext = n.copy_extern_src;
    if (ctx.extern_writes.has(ext)) continue;
    if (ctx.has_any_call_or_store && !is_synth_arg_name(ext) && !ctx.param_names.has(ext)) continue;
    int32_t d = node_def_id[nid];
    if (d < 0) continue;
    int32_t w0 = root_to_web[dsu_find(parent, static_cast<uint32_t>(d))];
    if (w0 < 0) continue;
    uint32_t wid = w_find(static_cast<uint32_t>(w0));
    if (w_entry[wid] || w_def_count[wid] != 1u) continue;
    if (n.def_vid == kNoId || var_info(n.def_vid).decl_type.find_char('*') >= 0) continue;
    bool ok = (n.copy_flags & CF_COPY_U32) ? all_uses_low32_only(wid) : all_uses_match_cast(wid, 2u);
    if (!ok) continue;
    extern_alias[dsu_find(parent, static_cast<uint32_t>(d))] = ext;
    removed_node[nid] = 1u;
    if (w_def_count[wid] > 0u) --w_def_count[wid];
  }

  // Pass B: declParamInit scalar param forwarding
  for (uint32_t vi = 0u; vi < V; ++vi) {
    const VarInfo& info = var_info(vi);
    if (info.decl_param_init.empty()) continue;
    Str param = info.decl_param_init;
    uint32_t pvid = ctx.find_var(param);
    if (ctx.extern_writes.has(param) || (pvid != kNoId && !ctx.vars[pvid].decl_type.empty())) continue;
    if (!entry_read[vi]) continue;
    uint32_t root = dsu_find(parent, vi);
    if (!extern_alias[root].empty()) continue;
    int32_t w0 = root_to_web[root];
    if (w0 < 0) continue;
    uint32_t wid = w_find(static_cast<uint32_t>(w0));
    if (!w_entry[wid] || w_def_count[wid] != 0u) continue;
    uint8_t src_w = info.int_width;
    if (src_w == 0u) continue;
    const AVec<WebUseRef>& uses = web_uses[wid];
    if (uses.len == 0u) continue;

    AVec<uint32_t> pending_strip;
    uint32_t live_use_cnt = 0u;
    bool all_ok = true;
    for (uint32_t i = 0u; i < uses.len; ++i) {
      uint32_t nid = uses[i].node_id;
      if (removed_node[nid]) continue;
      ++live_use_cnt;
      const CfgNode& n = ctx.nodes[nid];
      const UseRef& u = n.uses[uses[i].use_idx];
      Str code = ctx.live[static_cast<uint32_t>(n.live_idx)].code;
      if (n.kind == NK_STMT && n.def_kind == DK_PLAIN && n.copy_src_vid == u.vid && n.def_vid != kNoId) {
        const VarInfo& di = var_info(n.def_vid);
        if (di.int_width > 0u && di.int_width <= src_w && !di.decl_canon.eq(info.decl_canon)) {
          if ((n.copy_flags & CF_COPY_U32) && di.int_width <= 32u && !is_synth_arg_name(param)) {
            pending_strip.push(ctx.arena, nid);
          }
          continue;
        }
        all_ok = false;
        break;
      }
      if (u.at < 0) { all_ok = false; break; }
      uint32_t ulen = var_info(u.vid).name.n;
      if (src_w >= 32u && is_use_wrapped_by_cast(code, static_cast<uint32_t>(u.at), ulen, 0u) &&
          (is_narrow_store_rhs_use(code, static_cast<uint32_t>(u.at), ulen) || is_array_elem_store_stmt(code))) {
        continue;
      }
      all_ok = false;
      break;
    }
    if (all_ok && live_use_cnt > 0u) {
      extern_alias[root] = param;
      for (uint32_t i = 0u; i < pending_strip.len; ++i) {
        strip_cast_copy_nodes[pending_strip[i]] = 1u;
      }
    }
  }

  // Pass C: declPtrParamInit pointer param forwarding
  for (uint32_t vi = 0u; vi < V; ++vi) {
    const VarInfo& info = var_info(vi);
    if (info.decl_ptr_param_init.empty()) continue;
    Str param = info.decl_ptr_param_init;
    uint32_t pvid = ctx.find_var(param);
    if (ctx.extern_writes.has(param) || (pvid != kNoId && !ctx.vars[pvid].decl_type.empty())) continue;
    if (!entry_read[vi]) continue;
    uint32_t root = dsu_find(parent, vi);
    if (!extern_alias[root].empty()) continue;
    int32_t w0 = root_to_web[root];
    if (w0 < 0) continue;
    uint32_t wid = w_find(static_cast<uint32_t>(w0));
    if (!w_entry[wid] || w_def_count[wid] != 0u) continue;
    const AVec<WebUseRef>& uses = web_uses[wid];
    if (uses.len == 0u) continue;

    uint32_t live_use_cnt = 0u;
    uint32_t deref_uses = 0u;
    bool all_ok = true;
    for (uint32_t i = 0u; i < uses.len; ++i) {
      uint32_t nid = uses[i].node_id;
      if (removed_node[nid]) continue;
      ++live_use_cnt;
      const CfgNode& n = ctx.nodes[nid];
      const UseRef& u = n.uses[uses[i].use_idx];
      if (u.at < 0) { all_ok = false; break; }
      Str code = ctx.live[static_cast<uint32_t>(n.live_idx)].code;
      uint32_t at = static_cast<uint32_t>(u.at);
      uint32_t ulen = var_info(u.vid).name.n;
      if (is_use_wrapped_by_cast(code, at, ulen, 1u)) {
        if (has_deref_before_uintptr(code, at, ulen)) ++deref_uses;
        continue;
      }
      if (is_zero_eq_compare_use(code, at, ulen)) continue;
      if (is_bare_call_arg_use(code, at, ulen)) continue;
      all_ok = false;
      break;
    }
    if (all_ok && live_use_cnt > 0u && deref_uses <= 1u) {
      extern_alias[root] = param;
    }
  }

  // 9. Web naming, new declarations, noEntry
  int32_t* root_to_info = ctx.arena.alloc_n<int32_t>(D);
  if (!root_to_info) return -static_cast<int32_t>(HEX_ERR_OOM);
  for (uint32_t d = 0u; d < D; ++d) root_to_info[d] = -1;
  AVec<WebInfoEntry> web_infos;

  auto get_or_add_info = [&](uint32_t r) -> uint32_t {
    if (root_to_info[r] >= 0) return static_cast<uint32_t>(root_to_info[r]);
    uint32_t idx = web_infos.len;
    WebInfoEntry e{};
    e.root = r;
    e.first_node_id = 0x7FFFFFFF;
    e.entry_base = kNoId;
    e.typed_cand_base = kNoId;
    e.typed_any_base = kNoId;
    e.cand_base = kNoId;
    e.any_base = kNoId;
    if (!web_infos.push(ctx.arena, e)) return kNoId;
    root_to_info[r] = static_cast<int32_t>(idx);
    return idx;
  };

  auto record_base = [&](WebInfoEntry& e, uint32_t vi) {
    const VarInfo& info = var_info(vi);
    int32_t w0 = root_to_web[e.root];
    Str wt = (w0 >= 0) ? w_canon_type[w_find(static_cast<uint32_t>(w0))] : Str{nullptr, 0u};
    bool same_t = (wt.empty() || info.decl_canon.eq(wt));
    if (same_t && info.split_var && e.typed_cand_base == kNoId) e.typed_cand_base = vi;
    if (same_t && e.typed_any_base == kNoId) e.typed_any_base = vi;
    if (info.split_var && e.cand_base == kNoId) e.cand_base = vi;
    if (e.any_base == kNoId) e.any_base = vi;
  };

  for (uint32_t vi = 0u; vi < V; ++vi) {
    if (!entry_read[vi]) continue;
    uint32_t r = dsu_find(parent, vi);
    if (!extern_alias[r].empty()) continue;
    uint32_t idx = get_or_add_info(r);
    if (idx == kNoId) return -static_cast<int32_t>(HEX_ERR_OOM);
    web_infos[idx].first_node_id = -1;
    if (web_infos[idx].entry_base == kNoId) web_infos[idx].entry_base = vi;
    record_base(web_infos[idx], vi);
  }
  for (uint32_t ni = 0u; ni < N; ++ni) {
    if (removed_node[ni]) continue;
    const CfgNode& n = ctx.nodes[ni];
    int32_t d = node_def_id[ni];
    if (d >= 0 && n.def_vid != kNoId) {
      uint32_t r = dsu_find(parent, static_cast<uint32_t>(d));
      if (extern_alias[r].empty()) {
        uint32_t idx = get_or_add_info(r);
        if (idx == kNoId) return -static_cast<int32_t>(HEX_ERR_OOM);
        if (static_cast<int32_t>(ni) < web_infos[idx].first_node_id) web_infos[idx].first_node_id = static_cast<int32_t>(ni);
        record_base(web_infos[idx], n.def_vid);
      }
    }
    for (uint32_t ui = 0u; ui < n.uses.len; ++ui) {
      if (n.uses[ui].def_id < 0) continue;
      uint32_t r = dsu_find(parent, static_cast<uint32_t>(n.uses[ui].def_id));
      if (extern_alias[r].empty()) {
        uint32_t idx = get_or_add_info(r);
        if (idx == kNoId) return -static_cast<int32_t>(HEX_ERR_OOM);
        if (static_cast<int32_t>(ni) < web_infos[idx].first_node_id) web_infos[idx].first_node_id = static_cast<int32_t>(ni);
        record_base(web_infos[idx], n.uses[ui].vid);
      }
    }
  }

  // Group webs by owner (dense vi)
  AVec<uint32_t>* by_base = ctx.arena.alloc_n<AVec<uint32_t>>(V);
  uint8_t* base_seen = ctx.arena.alloc_zero<uint8_t>(V);
  AVec<uint32_t> base_order;
  if (!by_base || !base_seen) return -static_cast<int32_t>(HEX_ERR_OOM);
  for (uint32_t vi = 0u; vi < V; ++vi) by_base[vi] = {};

  for (uint32_t i = 0u; i < web_infos.len; ++i) {
    const WebInfoEntry& e = web_infos[i];
    uint32_t owner = e.entry_base;
    if (owner == kNoId) owner = e.typed_cand_base;
    if (owner == kNoId) owner = e.typed_any_base;
    if (owner == kNoId) owner = e.cand_base;
    if (owner == kNoId) owner = e.any_base;
    if (owner == kNoId) continue;
    if (!base_seen[owner]) {
      base_seen[owner] = 1u;
      base_order.push(ctx.arena, owner);
    }
    by_base[owner].push(ctx.arena, i);
  }

  Str* web_name = ctx.arena.alloc_n<Str>(D);
  if (!web_name) return -static_cast<int32_t>(HEX_ERR_OOM);
  for (uint32_t d = 0u; d < D; ++d) web_name[d] = extern_alias[d];

  StrHashSet no_entry_set{};
  no_entry_set.init(ctx.arena, V * 2u + 16u);
  AVec<Str> no_entry_list;
  auto add_no_entry = [&](Str s) {
    if (!no_entry_set.has(s)) {
      no_entry_set.insert(ctx.arena, s);
      no_entry_list.push(ctx.arena, s);
    }
  };

  OutWriter ow{args};

  for (uint32_t bi = 0u; bi < base_order.len; ++bi) {
    uint32_t owner = base_order[bi];
    AVec<uint32_t>& wlist = by_base[owner];
    // Insertion sort by first_node_id ascending (stable)
    for (uint32_t i = 1u; i < wlist.len; ++i) {
      uint32_t key = wlist[i];
      int32_t key_fn = web_infos[key].first_node_id;
      uint32_t j = i;
      while (j > 0u && web_infos[wlist[j - 1u]].first_node_id > key_fn) {
        wlist[j] = wlist[j - 1u];
        --j;
      }
      wlist[j] = key;
    }

    const VarInfo& binfo = var_info(owner);
    Str base = binfo.name;
    if (!binfo.split_var) {
      for (uint32_t i = 0u; i < wlist.len; ++i) web_name[web_infos[wlist[i]].root] = base;
      if (!entry_read[owner]) add_no_entry(base);
      continue;
    }

    bool base_entry_aliased = (!binfo.decl_ptr_param_init.empty() && !extern_alias[dsu_find(parent, owner)].empty());
    if (wlist.len == 1u && !base_entry_aliased) {
      const WebInfoEntry& w0 = web_infos[wlist[0]];
      web_name[w0.root] = base;
      if (w0.entry_base == kNoId) add_no_entry(base);
      continue;
    }

    int32_t primary_idx = -1;
    if (!base_entry_aliased) {
      for (uint32_t i = 0u; i < wlist.len; ++i) {
        if (web_infos[wlist[i]].entry_base == owner) { primary_idx = static_cast<int32_t>(i); break; }
      }
      if (primary_idx < 0 && wlist.len > 0u) primary_idx = 0;
    }
    if (primary_idx >= 0) {
      const WebInfoEntry& p = web_infos[wlist[static_cast<uint32_t>(primary_idx)]];
      web_name[p.root] = base;
      if (p.entry_base == kNoId) add_no_entry(base);
    } else {
      add_no_entry(base);
    }

    AVec<Str> added_for_base;
    uint32_t k = 2u;
    for (uint32_t i = 0u; i < wlist.len; ++i) {
      if (static_cast<int32_t>(i) == primary_idx) continue;
      Str cand_name;
      for (;;) {
        StrBuf sb;
        sb.push_str(ctx.arena, base);
        sb.push_ch(ctx.arena, '_');
        sb.push_u64(ctx.arena, k++);
        cand_name = sb.view();
        if (!ctx.taken_set.has(cand_name)) break;
      }
      ctx.taken_set.insert(ctx.arena, cand_name);
      web_name[web_infos[wlist[i]].root] = cand_name;
      add_no_entry(cand_name);
      added_for_base.push(ctx.arena, cand_name);
    }
    // Emit in reverse order per base (JS L1861)
    for (uint32_t i = added_for_base.len; i > 0u; --i) {
      if (!ow.push_added(base, added_for_base[i - 1u])) return -static_cast<int32_t>(HEX_ERR_OOM);
    }
    // Stack slot comment on declRec if empty
    Str hex_off;
    if (added_for_base.len > 0u && is_stack_local_name(base, &hex_off) && binfo.decl_live_idx >= 0) {
      const LiveRec& drec = ctx.live[static_cast<uint32_t>(binfo.decl_live_idx)];
      if (!drec.has_cmt) {
        StrBuf cb;
        cb.push_c(ctx.arena, "// [sp+0x");
        for (uint32_t hi = 0u; hi < hex_off.n; ++hi) {
          char c = hex_off.p[hi];
          if (c >= 'a' && c <= 'f') c = static_cast<char>(c - ('a' - 'A'));
          cb.push_ch(ctx.arena, c);
        }
        cb.push_ch(ctx.arena, ']');
        if (!ow.push_edit(drec.orig_idx, cb.view(), HEX_WEBS_EF_SET_CMT)) {
          return -static_cast<int32_t>(HEX_ERR_OOM);
        }
      }
    }
  }

  // Unseen tracked vars -> noEntry
  for (uint32_t vi = 0u; vi < V; ++vi) {
    if ((!entry_read[vi] || !extern_alias[dsu_find(parent, vi)].empty()) && !base_seen[vi]) {
      add_no_entry(var_info(vi).name);
    }
  }
  for (uint32_t i = 0u; i < no_entry_list.len; ++i) {
    if (!ow.push_no_entry(no_entry_list[i])) return -static_cast<int32_t>(HEX_ERR_OOM);
  }

  // 10. Code rewriting & post-rewrite self-assign elimination
  AVec<EditSpan> edits;
  for (uint32_t ni = 0u; ni < N; ++ni) {
    const CfgNode& n = ctx.nodes[ni];
    if (n.live_idx < 0) continue;
    const LiveRec& lr = ctx.live[static_cast<uint32_t>(n.live_idx)];
    if (removed_node[ni]) {
      if (!ow.push_edit(lr.orig_idx, {nullptr, 0u}, HEX_WEBS_EF_REMOVED)) {
        return -static_cast<int32_t>(HEX_ERR_OOM);
      }
      continue;
    }

    edits.len = 0u;
    for (uint32_t ui = 0u; ui < n.uses.len; ++ui) {
      const UseRef& u = n.uses[ui];
      if (u.at < 0 || u.def_id < 0) continue;
      Str orig_nm = var_info(u.vid).name;
      Str to = web_name[dsu_find(parent, static_cast<uint32_t>(u.def_id))];
      if (to.empty()) to = orig_nm;
      if (!to.eq(orig_nm)) {
        edits.push(ctx.arena, EditSpan{static_cast<uint32_t>(u.at), orig_nm.n, to});
      }
    }
    int32_t d = node_def_id[ni];
    if (d >= 0 && n.def_at >= 0 && n.def_vid != kNoId) {
      Str orig_nm = var_info(n.def_vid).name;
      Str to = web_name[dsu_find(parent, static_cast<uint32_t>(d))];
      if (to.empty()) to = orig_nm;
      if (!to.eq(orig_nm)) {
        bool dup = false;
        for (uint32_t ei = 0u; ei < edits.len; ++ei) {
          if (edits[ei].at == static_cast<uint32_t>(n.def_at)) { dup = true; break; }
        }
        if (!dup) {
          edits.push(ctx.arena, EditSpan{static_cast<uint32_t>(n.def_at), orig_nm.n, to});
        }
      }
    }

    Str cur_code = lr.code;
    bool code_modified = false;
    if (edits.len > 0u) {
      // Sort edits ascending by `at`
      for (uint32_t i = 1u; i < edits.len; ++i) {
        EditSpan key = edits[i];
        uint32_t j = i;
        while (j > 0u && edits[j - 1u].at > key.at) {
          edits[j] = edits[j - 1u];
          --j;
        }
        edits[j] = key;
      }
      StrBuf sb;
      uint32_t pos = 0u;
      for (uint32_t i = 0u; i < edits.len; ++i) {
        if (edits[i].at < pos || edits[i].at + edits[i].from_len > cur_code.n) continue;
        sb.push_str(ctx.arena, cur_code.slice(pos, edits[i].at));
        sb.push_str(ctx.arena, edits[i].to);
        pos = edits[i].at + edits[i].from_len;
      }
      sb.push_str(ctx.arena, cur_code.slice(pos, cur_code.n));
      cur_code = sb.view();
      code_modified = true;

      if (strip_cast_copy_nodes[ni]) {
        Str cd, cc, cs;
        if (match_cast_copy(cur_code, &cd, &cc, &cs)) {
          StrBuf sb2;
          sb2.push_str(ctx.arena, cd);
          sb2.push_c(ctx.arena, " = ");
          sb2.push_str(ctx.arena, cs);
          sb2.push_ch(ctx.arena, ';');
          cur_code = sb2.view();
        }
      }
    }

    bool self_removed = false;
    if (n.kind == NK_STMT && n.def_kind == DK_PLAIN) {
      Str ld, ls, lc;
      if (match_plain_copy(cur_code, &ld, &ls) && ld.eq(ls)) {
        self_removed = true;
      } else if (match_u32_copy(cur_code, &ld, &ls) && ld.eq(ls) &&
                 (n.copy_flags & CF_COPY_U32) && !(n.copy_flags & CF_COPY_LOW32_ONLY)) {
        bool has_hb = false;
        if (d >= 0) {
          int32_t w0 = root_to_web[dsu_find(parent, static_cast<uint32_t>(d))];
          if (w0 >= 0 && w_has_high_bits[w_find(static_cast<uint32_t>(w0))]) has_hb = true;
        }
        if (!has_hb) self_removed = true;
      } else if (match_cast_copy(cur_code, &ld, &lc, &ls) && ld.eq(ls) && n.def_vid != kNoId) {
        Str dt = var_info(n.def_vid).decl_canon;
        if (!dt.empty() && canon_type(ctx.arena, lc).eq(dt)) {
          self_removed = true;
        }
      }
    }

    if (code_modified || self_removed) {
      uint8_t ef = (code_modified ? HEX_WEBS_EF_CODE : 0u) | (self_removed ? HEX_WEBS_EF_REMOVED : 0u);
      if (!ow.push_edit(lr.orig_idx, code_modified ? cur_code : Str{nullptr, 0u}, ef)) {
        return -static_cast<int32_t>(HEX_ERR_OOM);
      }
    }
  }

  if (ctx.arena.oom || ow.oom) return -static_cast<int32_t>(HEX_ERR_OOM);
  *args->out_edit_count = ow.edit_cnt;
  *args->out_added_count = ow.added_cnt;
  *args->out_no_entry_count = ow.no_entry_cnt;
  *args->out_str_len = ow.str_len;
  return 1;
}

}  // namespace

}  // namespace hex_webs

extern "C" {

HEX_WASM_EXPORT("hex_webs_split")
int32_t hex_webs_split(const struct HexWebsSplitArgs* args) {
  if (!args || !args->out_edit_count || !args->out_added_count ||
      !args->out_no_entry_count || !args->out_str_len) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  *args->out_edit_count = 0u;
  *args->out_added_count = 0u;
  *args->out_no_entry_count = 0u;
  *args->out_str_len = 0u;

  if (args->rec_count == 0u) return 0;
  if (!args->recs || (!args->text_buf && args->text_buf_len > 0u) ||
      (!args->out_edits && args->out_edits_cap > 0u) ||
      (!args->out_added && args->out_added_cap > 0u) ||
      (!args->out_no_entry && args->out_no_entry_cap > 0u) ||
      (!args->out_str_buf && args->out_str_cap > 0u)) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }

  hex_webs::WebsCtx ctx;
  if (ctx.arena.oom) return -static_cast<int32_t>(HEX_ERR_OOM);

  ctx.body_indent = args->body_indent;
  ctx.var_map.init(ctx.arena, 64u);
  ctx.cand_set.init(ctx.arena, 64u);
  ctx.param_names.init(ctx.arena, 32u);
  ctx.extern_writes.init(ctx.arena, 32u);
  ctx.taken_set.init(ctx.arena, 128u);
  ctx.label_map.init(ctx.arena, 64u);

  // Load candidates blob (NUL-delimited)
  if (args->cand_blob && args->cand_blob_len > 0u) {
    uint32_t p = 0u;
    while (p < args->cand_blob_len) {
      uint32_t s = p;
      while (p < args->cand_blob_len && args->cand_blob[p] != '\0') ++p;
      if (p > s) {
        hex_webs::Str cs{args->cand_blob + s, p - s};
        if (!ctx.cand_set.has(cs)) {
          ctx.cand_set.insert(ctx.arena, cs);
          ctx.cand_list.push(ctx.arena, cs);
        }
      }
      ++p;
    }
  }
  // Load pre-checked taken names blob (NUL-delimited)
  if (args->taken_blob && args->taken_blob_len > 0u) {
    uint32_t p = 0u;
    while (p < args->taken_blob_len) {
      uint32_t s = p;
      while (p < args->taken_blob_len && args->taken_blob[p] != '\0') ++p;
      if (p > s) ctx.taken_set.insert(ctx.arena, {args->taken_blob + s, p - s});
      ++p;
    }
  }

  // Extract live records & also seed taken_set with all identifiers in live records
  for (uint32_t i = 0u; i < args->rec_count; ++i) {
    const HexWebsInRec& r = args->recs[i];
    if (r.flags & (HEX_WEBS_IN_BLANK | HEX_WEBS_IN_REMOVED)) continue;
    if (r.code_off > args->text_buf_len || r.code_len > args->text_buf_len - r.code_off) {
      return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
    }
    hex_webs::LiveRec lr{};
    lr.orig_idx = i;
    lr.code = (r.code_len > 0u) ? hex_webs::Str{args->text_buf + r.code_off, r.code_len}
                                : hex_webs::Str{nullptr, 0u};
    lr.indent = r.indent;
    lr.is_decl = (r.flags & HEX_WEBS_IN_IS_DECL) ? 1u : 0u;
    lr.has_cmt = (r.flags & HEX_WEBS_IN_HAS_CMT) ? 1u : 0u;
    ctx.live.push(ctx.arena, lr);
  }
  if (ctx.arena.oom) return -static_cast<int32_t>(HEX_ERR_OOM);
  if (ctx.live.len == 0u) return 0;

  if (!hex_webs::build_webs_cfg(ctx)) {
    if (ctx.arena.oom) return -static_cast<int32_t>(HEX_ERR_OOM);
    return 0;
  }

  return hex_webs::solve_webs(ctx, args);
}

}  // extern "C"
