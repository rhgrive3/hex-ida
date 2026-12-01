#include "hex_region_decomp.hpp"
#include "decompiler/passes/arm64_frame_helpers.hpp"

namespace {

constexpr uint32_t kMaxCfgNodes = 2048u;
constexpr uint32_t kMaxCfgEdges = 8192u;
constexpr uint32_t kUnvisited = 0xFFFFFFFFu;

// Static BSS scratch buffers (zero libc, zero dynamic allocation)
struct RegionScratch {
  uint32_t succ_off[kMaxCfgNodes + 1u];
  uint32_t succ_dst[kMaxCfgEdges];
  uint32_t pred_off[kMaxCfgNodes + 1u];
  uint32_t pred_src[kMaxCfgEdges];
  uint32_t cursor[kMaxCfgNodes];

  uint32_t rpo_num[kMaxCfgNodes];
  uint32_t rpo_order[kMaxCfgNodes];
  uint32_t idom[kMaxCfgNodes];

  // Iterative DFS stack for RPO computation
  uint32_t dfs_node[kMaxCfgNodes];
  uint32_t dfs_edge[kMaxCfgNodes];
  uint8_t visited[kMaxCfgNodes];

  // BFS queue & slice membership
  uint32_t bfs_queue[kMaxCfgNodes];
  uint8_t in_slice[kMaxCfgNodes];
};

RegionScratch g_region_scratch;

inline uint32_t intersect_dom(uint32_t b1, uint32_t b2,
                              const uint32_t* idom,
                              const uint32_t* rpo_num,
                              uint32_t node_count) {
  uint32_t f1 = b1;
  uint32_t f2 = b2;
  const uint32_t max_guard = node_count * 2u + 16u;
  uint32_t steps = 0u;
  while (f1 != f2) {
    if (f1 >= node_count || f2 >= node_count || steps >= max_guard) {
      return kUnvisited;
    }
    while (rpo_num[f1] > rpo_num[f2]) {
      f1 = idom[f1];
      steps++;
      if (f1 >= node_count || steps >= max_guard) {
        return kUnvisited;
      }
    }
    while (rpo_num[f2] > rpo_num[f1]) {
      f2 = idom[f2];
      steps++;
      if (f2 >= node_count || steps >= max_guard) {
        return kUnvisited;
      }
    }
  }
  return f1;
}

inline bool dominates(uint32_t a, uint32_t b,
                      const uint32_t* idom,
                      const uint32_t* rpo_num,
                      uint32_t entry,
                      uint32_t node_count) {
  if (a == b) return true;
  if (a >= node_count || b >= node_count) return false;
  if (rpo_num[a] == kUnvisited || rpo_num[b] == kUnvisited) return false;
  if (rpo_num[a] > rpo_num[b]) return false;
  uint32_t cur = b;
  uint32_t steps = 0u;
  while (cur != a && cur != entry && cur < node_count && steps < node_count) {
    const uint32_t next = idom[cur];
    if (next == cur || next >= node_count) break;
    cur = next;
    steps++;
  }
  return cur == a;
}

uint32_t find_target_node(const HexRegionNodeIn* nodes,
                          uint32_t node_count,
                          uint64_t target_va) {
  // 1. Exact block start VA match
  for (uint32_t i = 0u; i < node_count; ++i) {
    if (nodes[i].va == target_va) return i;
  }
  // 2. Containment match [va, va + insn_count * 4) without 64-bit addition overflow
  for (uint32_t i = 0u; i < node_count; ++i) {
    const uint64_t start = nodes[i].va;
    const uint64_t span = static_cast<uint64_t>(nodes[i].insn_count) * 4ull;
    if (span > 0ull && target_va >= start && (target_va - start) < span) {
      return i;
    }
  }
  return HEX_REGION_NO_NODE;
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_region_extract")
int32_t hex_region_extract(
    const HexRegionNodeIn* nodes,
    uint32_t node_count,
    const HexRegionEdgeIn* edges,
    uint32_t edge_count,
    uint64_t target_va,
    uint32_t max_nodes,
    uint32_t max_edges,
    HexRegionSlice* out_slice,
    uint32_t* out_node_ids,
    uint32_t out_node_ids_cap,
    HexRegionBoundarySummary* out_summary) {
  if (nodes == nullptr || node_count == 0u || out_slice == nullptr || max_nodes == 0u) {
    return HEX_ERR_INVALID_ARG;
  }
  if (edge_count > 0u && edges == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }
  if (out_node_ids != nullptr && out_node_ids_cap == 0u) {
    return HEX_ERR_INVALID_ARG;
  }
  if (node_count > kMaxCfgNodes || edge_count > kMaxCfgEdges) {
    return HEX_ERR_RESOURCE_LIMIT;
  }

  const uint32_t target_node = find_target_node(nodes, node_count, target_va);
  if (target_node == HEX_REGION_NO_NODE) {
    return HEX_ERR_INVALID_ARG;
  }

  // Reflect out_node_ids_cap into effective node cap to prevent silent truncation
  const uint32_t effective_max_nodes =
      (out_node_ids != nullptr && out_node_ids_cap < max_nodes) ? out_node_ids_cap : max_nodes;

  RegionScratch& s = g_region_scratch;

  // Build CSR successor & predecessor tables (filtering out-of-range edges safely)
  for (uint32_t i = 0u; i <= node_count; ++i) {
    s.succ_off[i] = 0u;
    s.pred_off[i] = 0u;
  }
  for (uint32_t e = 0u; e < edge_count; ++e) {
    const uint32_t u = edges[e].src_node;
    const uint32_t v = edges[e].dst_node;
    if (u < node_count && v < node_count) {
      s.succ_off[u + 1u]++;
      s.pred_off[v + 1u]++;
    }
  }
  for (uint32_t i = 0u; i < node_count; ++i) {
    s.succ_off[i + 1u] += s.succ_off[i];
    s.pred_off[i + 1u] += s.pred_off[i];
    s.cursor[i] = s.succ_off[i];
  }
  for (uint32_t e = 0u; e < edge_count; ++e) {
    const uint32_t u = edges[e].src_node;
    const uint32_t v = edges[e].dst_node;
    if (u < node_count && v < node_count) {
      s.succ_dst[s.cursor[u]++] = v;
    }
  }
  for (uint32_t i = 0u; i < node_count; ++i) {
    s.cursor[i] = s.pred_off[i];
  }
  for (uint32_t e = 0u; e < edge_count; ++e) {
    const uint32_t u = edges[e].src_node;
    const uint32_t v = edges[e].dst_node;
    if (u < node_count && v < node_count) {
      s.pred_src[s.cursor[v]++] = u;
    }
  }

  // Compute RPO via iterative DFS from root = 0 (or target_node if 0 cannot reach target_node)
  auto compute_rpo = [&](uint32_t root) -> uint32_t {
    for (uint32_t i = 0u; i < node_count; ++i) {
      s.visited[i] = 0u;
      s.rpo_num[i] = kUnvisited;
      s.idom[i] = kUnvisited;
    }
    uint32_t post_count = 0u;
    uint32_t sp = 0u;
    s.visited[root] = 1u;
    s.dfs_node[sp] = root;
    s.dfs_edge[sp] = s.succ_off[root];
    sp++;

    while (sp > 0u) {
      const uint32_t u = s.dfs_node[sp - 1u];
      const uint32_t end = s.succ_off[u + 1u];
      uint32_t ei = s.dfs_edge[sp - 1u];
      bool pushed = false;
      while (ei < end) {
        const uint32_t v = s.succ_dst[ei++];
        if (!s.visited[v]) {
          s.dfs_edge[sp - 1u] = ei;
          s.visited[v] = 1u;
          s.dfs_node[sp] = v;
          s.dfs_edge[sp] = s.succ_off[v];
          sp++;
          pushed = true;
          break;
        }
      }
      if (!pushed) {
        s.rpo_order[post_count++] = u;
        sp--;
      }
    }

    // Reverse postorder in place
    for (uint32_t i = 0u; i < post_count / 2u; ++i) {
      const uint32_t tmp = s.rpo_order[i];
      s.rpo_order[i] = s.rpo_order[post_count - 1u - i];
      s.rpo_order[post_count - 1u - i] = tmp;
    }
    for (uint32_t i = 0u; i < post_count; ++i) {
      s.rpo_num[s.rpo_order[i]] = i;
    }
    return post_count;
  };

  uint32_t cfg_root = 0u;
  uint32_t rpo_count = compute_rpo(cfg_root);
  if (s.rpo_num[target_node] == kUnvisited) {
    cfg_root = target_node;
    rpo_count = compute_rpo(cfg_root);
  }

  // Cooper-Harvey-Kennedy iterative dominators with convergence & bounds guards
  s.idom[cfg_root] = cfg_root;
  bool changed = true;
  const uint32_t max_chk_iters = node_count + 64u;
  uint32_t guard_iters = 0u;
  while (changed && guard_iters < max_chk_iters) {
    changed = false;
    guard_iters++;
    for (uint32_t idx = 1u; idx < rpo_count; ++idx) {
      const uint32_t b = s.rpo_order[idx];
      uint32_t new_idom = kUnvisited;
      for (uint32_t pe = s.pred_off[b]; pe < s.pred_off[b + 1u]; ++pe) {
        const uint32_t p = s.pred_src[pe];
        if (p < node_count && s.idom[p] != kUnvisited) {
          if (new_idom == kUnvisited) {
            new_idom = p;
          } else {
            new_idom = intersect_dom(p, new_idom, s.idom, s.rpo_num, node_count);
            if (new_idom == kUnvisited) {
              return HEX_ERR_INTERNAL;
            }
          }
        }
      }
      if (new_idom != kUnvisited && s.idom[b] != new_idom) {
        s.idom[b] = new_idom;
        changed = true;
      }
    }
  }
  if (changed) {
    return HEX_ERR_INTERNAL;
  }

  // Dominator-bounded BFS region extraction rooted at target_node with hard caps
  for (uint32_t i = 0u; i < node_count; ++i) {
    s.in_slice[i] = 0u;
  }

  uint32_t boundary_flags = HEX_REGION_FLAG_NONE;
  uint32_t slice_nodes = 0u;
  uint32_t slice_edges = 0u;
  uint32_t q_head = 0u;
  uint32_t q_tail = 0u;

  s.in_slice[target_node] = 1u;
  s.bfs_queue[q_tail++] = target_node;
  slice_nodes = 1u;

  while (q_head < q_tail) {
    const uint32_t u = s.bfs_queue[q_head++];
    for (uint32_t ei = s.succ_off[u]; ei < s.succ_off[u + 1u]; ++ei) {
      const uint32_t v = s.succ_dst[ei];
      if (!dominates(target_node, v, s.idom, s.rpo_num, cfg_root, node_count)) {
        continue;
      }
      if (!s.in_slice[v]) {
        if (slice_nodes >= effective_max_nodes) {
          boundary_flags |= HEX_REGION_FLAG_NODE_CAPPED | HEX_REGION_FLAG_LINEAR_FALLBACK;
          continue;
        }
        if (slice_edges >= max_edges) {
          boundary_flags |= HEX_REGION_FLAG_EDGE_CAPPED | HEX_REGION_FLAG_LINEAR_FALLBACK;
          continue;
        }
        s.in_slice[v] = 1u;
        s.bfs_queue[q_tail++] = v;
        slice_nodes++;
        slice_edges++;
      } else {
        // Detect backedge independently of edge cap
        if (dominates(v, u, s.idom, s.rpo_num, cfg_root, node_count)) {
          boundary_flags |= HEX_REGION_FLAG_HAS_BACKEDGE;
        }
        if (slice_edges < max_edges) {
          slice_edges++;
        } else {
          boundary_flags |= HEX_REGION_FLAG_EDGE_CAPPED | HEX_REGION_FLAG_LINEAR_FALLBACK;
        }
      }
    }
  }

  // Compute boundary summary (incoming/outgoing external edges, single exit check, insn count)
  uint32_t incoming_ext = 0u;
  uint32_t outgoing_ext = 0u;
  uint32_t unique_exit = HEX_REGION_NO_NODE;
  bool multiple_exits = false;
  bool all_incoming_to_entry = true;
  uint32_t total_insns = 0u;

  for (uint32_t i = 0u; i < slice_nodes; ++i) {
    const uint32_t u = s.bfs_queue[i];
    total_insns += nodes[u].insn_count;
    if (out_node_ids != nullptr) {
      out_node_ids[i] = u;
    }
    for (uint32_t ei = s.succ_off[u]; ei < s.succ_off[u + 1u]; ++ei) {
      const uint32_t v = s.succ_dst[ei];
      if (!s.in_slice[v]) {
        outgoing_ext++;
        if (unique_exit == HEX_REGION_NO_NODE) {
          unique_exit = v;
        } else if (unique_exit != v) {
          multiple_exits = true;
        }
      }
    }
    for (uint32_t pe = s.pred_off[u]; pe < s.pred_off[u + 1u]; ++pe) {
      const uint32_t p = s.pred_src[pe];
      if (!s.in_slice[p]) {
        incoming_ext++;
        if (u != target_node) {
          all_incoming_to_entry = false;
        }
      }
    }
  }

  if (incoming_ext > 0u) {
    boundary_flags |= HEX_REGION_FLAG_HAS_ENTRY_BOUNDARY;
  }
  if (outgoing_ext > 0u) {
    boundary_flags |= HEX_REGION_FLAG_HAS_EXIT_BOUNDARY;
  }
  if (multiple_exits) {
    unique_exit = HEX_REGION_NO_NODE;
  }
  if (all_incoming_to_entry && !multiple_exits &&
      (boundary_flags & (HEX_REGION_FLAG_NODE_CAPPED | HEX_REGION_FLAG_EDGE_CAPPED)) == 0u) {
    boundary_flags |= HEX_REGION_FLAG_SESE;
  }

  out_slice->entry_va = nodes[target_node].va;
  out_slice->node_count = slice_nodes;
  out_slice->edge_count = slice_edges;
  out_slice->boundary_flags = boundary_flags;
  out_slice->entry_node = target_node;

  if (out_summary != nullptr) {
    out_summary->entry_node = target_node;
    out_summary->exit_node = unique_exit;
    out_summary->incoming_ext_edges = incoming_ext;
    out_summary->outgoing_ext_edges = outgoing_ext;
    out_summary->total_insns = total_insns;
    out_summary->boundary_flags = boundary_flags;
    out_summary->exit_va =
        (unique_exit != HEX_REGION_NO_NODE) ? nodes[unique_exit].va : 0ull;
  }

  return HEX_OK;
}


HEX_WASM_EXPORT("hex_region_promote_stack_webs")
int32_t hex_region_promote_stack_webs(
    const uint32_t* region_block_ids,
    uint32_t region_block_count,
    const HexStackAccessIn* accesses,
    uint32_t access_count,
    HexStackWebEntry* out_webs,
    uint32_t out_webs_cap,
    uint32_t* out_web_count,
    uint32_t* out_access_web_map,
    char* out_decls_buf,
    uint32_t out_decls_cap,
    uint32_t* out_decls_len,
    uint32_t* out_byref_scalar_count,
    uint32_t* out_array_buffer_count) {
  if (out_web_count == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }
  *out_web_count = 0u;
  if (out_decls_len != nullptr) *out_decls_len = 0u;
  if (out_decls_buf != nullptr && out_decls_cap > 0u) out_decls_buf[0] = '\0';
  if (out_byref_scalar_count != nullptr) *out_byref_scalar_count = 0u;
  if (out_array_buffer_count != nullptr) *out_array_buffer_count = 0u;

  if (access_count == 0u) {
    return HEX_OK;
  }
  if (accesses == nullptr || out_webs == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }
  if (region_block_count > 0u && region_block_ids == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }

  constexpr uint32_t kMaxRegionAccesses = 4096u;
  constexpr uint32_t kMaxRegionWebs = 4096u;
  if (access_count > kMaxRegionAccesses) {
    return HEX_ERR_RESOURCE_LIMIT;
  }

  // Run stack-web splitting over ALL function accesses FIRST so that out-of-region
  // overlaps, dynamic indexing, range-buffer escapes, and cross-block uses are never
  // dropped before alias/overlap classification.
  static HexStackWebEntry s_all_webs[kMaxRegionWebs];
  static uint32_t s_all_access_map[kMaxRegionAccesses];
  static uint32_t s_web_remap[kMaxRegionWebs];

  uint32_t all_web_count = 0u;
  const int32_t rc = hex_stack_web_split(
      accesses,
      access_count,
      s_all_webs,
      kMaxRegionWebs,
      &all_web_count,
      s_all_access_map);
  if (rc != HEX_OK) {
    return rc;
  }

  for (uint32_t w = 0u; w < all_web_count; ++w) {
    s_web_remap[w] = HEX_REGION_NO_NODE;
  }

  uint32_t emitted_webs = 0u;
  for (uint32_t i = 0u; i < access_count; ++i) {
    if (out_access_web_map != nullptr) {
      out_access_web_map[i] = HEX_REGION_NO_NODE;
    }
    bool in_region = (region_block_count == 0u);
    if (!in_region) {
      const uint32_t blk = accesses[i].block_id;
      for (uint32_t b = 0u; b < region_block_count; ++b) {
        if (region_block_ids[b] == blk) {
          in_region = true;
          break;
        }
      }
    }
    if (!in_region) continue;

    const uint32_t orig_w = s_all_access_map[i];
    if (orig_w >= all_web_count) {
      return HEX_ERR_INTERNAL;
    }
    if (s_web_remap[orig_w] == HEX_REGION_NO_NODE) {
      if (emitted_webs >= out_webs_cap) {
        return HEX_ERR_RESOURCE_LIMIT;
      }
      s_web_remap[orig_w] = emitted_webs;
      out_webs[emitted_webs++] = s_all_webs[orig_w];
    }
    if (out_access_web_map != nullptr) {
      out_access_web_map[i] = s_web_remap[orig_w];
    }
  }

  using hex::decompiler::passes::frame_util::StackSlotEmitKind;
  using hex::decompiler::passes::frame_util::classify_stack_web_emit_kind;
  using hex::decompiler::passes::frame_util::decode_stack_web_elem_width;
  using hex::decompiler::passes::frame_util::format_aligned_struct_local_decl;
  using hex::decompiler::passes::frame_util::format_typed_array_decl;
  using hex::decompiler::passes::frame_util::format_var_stack_web;
  using hex::decompiler::passes::frame_util::is_scalar_slot_width;

  uint32_t byref_count = 0u;
  uint32_t array_count = 0u;
  uint32_t decl_pos = 0u;

  auto append_str = [&](const char* str, uint32_t len) -> bool {
    if (len + 1u > out_decls_cap || decl_pos > out_decls_cap - len - 1u) {
      out_decls_buf[decl_pos] = '\0';
      if (out_decls_len != nullptr) *out_decls_len = decl_pos;
      return false;
    }
    for (uint32_t c = 0u; c < len; ++c) out_decls_buf[decl_pos++] = str[c];
    out_decls_buf[decl_pos] = '\0';
    return true;
  };
  uint16_t group_width = 0u;
  uint32_t group_type_id = 0u;
  uint32_t group_count = 0u;
  constexpr uint32_t kMaxScalarsPerLine = 4u;

  auto flush_scalar_group = [&]() -> bool {
    if (group_count == 0u) return true;
    group_width = 0u;
    group_type_id = 0u;
    group_count = 0u;
    return append_str(";\n", 2u);
  };

  for (uint32_t w = 0u; w < emitted_webs; ++w) {
    const HexStackWebEntry& entry = out_webs[w];
    const StackSlotEmitKind kind =
        classify_stack_web_emit_kind(entry.flags, entry.width_bytes);
    if (kind == StackSlotEmitKind::ByrefScalar) {
      byref_count++;
    } else if (kind == StackSlotEmitKind::TypedArray ||
               kind == StackSlotEmitKind::StructLocal ||
               kind == StackSlotEmitKind::ArrayBuffer) {
      array_count++;
      if (kind == StackSlotEmitKind::ArrayBuffer) {
        continue;
      }
    }

    if (out_decls_buf == nullptr || out_decls_cap == 0u) {
      continue;
    }

    if (kind == StackSlotEmitKind::TypedArray || kind == StackSlotEmitKind::StructLocal) {
      if (!flush_scalar_group()) return HEX_ERR_RESOURCE_LIMIT;
      char line[64];
      uint32_t line_len = 0u;
      if (kind == StackSlotEmitKind::TypedArray) {
        const uint16_t ew = decode_stack_web_elem_width(entry.flags);
        const bool is_signed_arr = (entry.type_id == HEX_STACK_TYPE_HINT_SIGNED);
        line_len = format_typed_array_decl(
            static_cast<int64_t>(entry.stack_offset),
            ew,
            entry.width_bytes,
            is_signed_arr,
            line,
            sizeof(line));
      } else {
        line_len = format_aligned_struct_local_decl(
            static_cast<int64_t>(entry.stack_offset),
            entry.width_bytes,
            line,
            sizeof(line));
      }
      if (line_len > 0u) {
        if (!append_str(line, line_len) || !append_str("\n", 1u)) {
          return HEX_ERR_RESOURCE_LIMIT;
        }
      }
      continue;
    }

    if (!is_scalar_slot_width(entry.width_bytes)) continue;

    // Group consecutive same-width scalar declarations (up to 4 per line) to
    // cut declaration line count (`uint32_t var_10, var_14 = 0;`) like IDA Pro.
    const uint32_t norm_tid =
        (entry.type_id == HEX_STACK_TYPE_HINT_SIGNED ||
         entry.type_id == HEX_STACK_TYPE_HINT_FLOAT ||
         entry.type_id == HEX_STACK_TYPE_HINT_DOUBLE ||
         entry.type_id == HEX_STACK_TYPE_HINT_PTR)
            ? entry.type_id
            : 0u;
    if (group_count > 0u &&
        (entry.width_bytes != group_width || norm_tid != group_type_id ||
         group_count >= kMaxScalarsPerLine)) {
      if (!flush_scalar_group()) return HEX_ERR_RESOURCE_LIMIT;
    }
    if (group_count == 0u) {
      const char* ctype = nullptr;
      uint32_t tlen = 0u;
      if (!hex::decompiler::passes::frame_util::format_natural_c_type(
              entry.width_bytes, norm_tid, &ctype, &tlen) ||
          !append_str(ctype, tlen)) {
        return HEX_ERR_RESOURCE_LIMIT;
      }
      group_width = entry.width_bytes;
      group_type_id = norm_tid;
    } else {
      if (!append_str(", ", 2u)) return HEX_ERR_RESOURCE_LIMIT;
    }

    char name[48];
    const uint32_t nlen = format_var_stack_web(
        static_cast<int64_t>(entry.stack_offset), entry.web_id, name, sizeof(name));
    if (nlen == 0u || !append_str(name, nlen)) return HEX_ERR_RESOURCE_LIMIT;
    const bool need_zero_init =
        !(kind == StackSlotEmitKind::Scalar &&
          (entry.flags & HEX_STACK_WEB_FLAG_INIT_STORE) != 0u);
    if (need_zero_init) {
      if (!append_str(" = 0", 4u)) return HEX_ERR_RESOURCE_LIMIT;
    }
    group_count++;
  }
  if (out_decls_buf != nullptr && out_decls_cap > 0u) {
    if (!flush_scalar_group()) return HEX_ERR_RESOURCE_LIMIT;
  }

  // When zero raw ArrayBuffers remain (every web is Scalar, ByrefScalar, TypedArray, or StructLocal),
  // tag all webs with HEX_STACK_WEB_FLAG_FRAME_ELIMINATED so the emitter drops `local_buf[4096]`
  // and `stack_ptr` / `x29` boilerplate completely.
  uint32_t raw_array_buf_count = 0u;
  for (uint32_t w = 0u; w < emitted_webs; ++w) {
    if (classify_stack_web_emit_kind(out_webs[w].flags, out_webs[w].width_bytes) ==
        StackSlotEmitKind::ArrayBuffer) {
      raw_array_buf_count++;
    }
  }
  if (raw_array_buf_count == 0u) {
    for (uint32_t w = 0u; w < emitted_webs; ++w) {
      out_webs[w].flags |= HEX_STACK_WEB_FLAG_FRAME_ELIMINATED;
    }
  }

  *out_web_count = emitted_webs;
  if (out_decls_len != nullptr) *out_decls_len = decl_pos;
  if (out_byref_scalar_count != nullptr) *out_byref_scalar_count = byref_count;
  if (out_array_buffer_count != nullptr) *out_array_buffer_count = array_count;
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_region_format_stack_access")
uint32_t hex_region_format_stack_access(
    const HexStackWebEntry* web,
    uint16_t access_kind,
    char* out_buf,
    uint32_t out_buf_cap) {
  if (web == nullptr || out_buf == nullptr || out_buf_cap == 0u) {
    return 0u;
  }
  return hex::decompiler::passes::frame_util::format_stack_slot_access(
      static_cast<int64_t>(web->stack_offset),
      web->flags,
      access_kind,
      web->width_bytes,
      out_buf,
      out_buf_cap,
      web->web_id);
}

HEX_WASM_EXPORT("hex_region_format_stack_access_uintptr")
uint32_t hex_region_format_stack_access_uintptr(
    const HexStackWebEntry* web,
    uint16_t access_kind,
    char* out_buf,
    uint32_t out_buf_cap) {
  if (web == nullptr || out_buf == nullptr || out_buf_cap == 0u) {
    return 0u;
  }
  return hex::decompiler::passes::frame_util::format_stack_slot_access_ex(
      static_cast<int64_t>(web->stack_offset),
      web->flags,
      access_kind,
      web->width_bytes,
      true,
      out_buf,
      out_buf_cap,
      web->web_id);
}


// HexStackBaseAliasIn is declared in hex_region_decomp.hpp.

// Normalize FP/SP-alias accesses (`*(T *)(var4 - 8)`, `*(T *)(var5 - 16)`) into
// canonical SP-relative `HexStackAccessIn` records before running `hex_region_promote_stack_webs`.
// `alias_indices[i]` maps access `i` to an entry in `aliases[0..alias_count-1]`, or `0xFFFFFFFFu`
// if the access is already SP-relative.
HEX_WASM_EXPORT("hex_region_promote_fp_alias_webs")
int32_t hex_region_promote_fp_alias_webs(
    const uint32_t* region_block_ids,
    uint32_t region_block_count,
    const HexStackBaseAliasIn* aliases,
    uint32_t alias_count,
    const HexStackAccessIn* accesses,
    const uint32_t* alias_indices,
    uint32_t access_count,
    HexStackWebEntry* out_webs,
    uint32_t out_webs_cap,
    uint32_t* out_web_count,
    uint32_t* out_access_web_map,
    char* out_decls_buf,
    uint32_t out_decls_cap,
    uint32_t* out_decls_len,
    uint32_t* out_byref_scalar_count,
    uint32_t* out_array_buffer_count) {
  if (out_web_count == nullptr) return HEX_ERR_INVALID_ARG;
  if (access_count == 0u) {
    return hex_region_promote_stack_webs(
        region_block_ids, region_block_count, accesses, 0u,
        out_webs, out_webs_cap, out_web_count, out_access_web_map,
        out_decls_buf, out_decls_cap, out_decls_len,
        out_byref_scalar_count, out_array_buffer_count);
  }
  if (accesses == nullptr || alias_indices == nullptr) return HEX_ERR_INVALID_ARG;
  if (alias_count > 0u && aliases == nullptr) return HEX_ERR_INVALID_ARG;
  constexpr uint32_t kMaxRegionAccesses = 4096u;
  if (access_count > kMaxRegionAccesses) return HEX_ERR_RESOURCE_LIMIT;

  static HexStackAccessIn s_norm_accesses[kMaxRegionAccesses];
  for (uint32_t i = 0u; i < access_count; ++i) {
    s_norm_accesses[i] = accesses[i];
    const uint32_t aidx = alias_indices[i];
    if (aidx == HEX_REGION_NO_NODE) continue;
    if (aidx >= alias_count) return HEX_ERR_INVALID_ARG;

    // Resolve up to 8 chained aliases (`var5 = var4 - 16` where `var4 = stack_ptr + 96`).
    int64_t total_base_off = 0ll;
    uint32_t cur = aidx;
    bool alias_ok = true;
    for (uint32_t hop = 0u; hop < 8u; ++hop) {
      const HexStackBaseAliasIn& al = aliases[cur];
      if (!al.valid ||
          accesses[i].inst_idx < al.def_inst_idx ||
          accesses[i].inst_idx >= al.kill_inst_idx) {
        alias_ok = false;
        break;
      }
      total_base_off += static_cast<int64_t>(al.base_sp_offset);
      if (al.parent_alias_p1 == 0u) break;
      const uint32_t next_idx = static_cast<uint32_t>(al.parent_alias_p1 - 1u);
      if (next_idx >= alias_count || hop == 7u) {
        alias_ok = false;
        break;
      }
      cur = next_idx;
    }
    if (!alias_ok) {
      // Alias invalidated or used outside its constant-offset live range: fail closed as escaped.
      s_norm_accesses[i].flags |= HEX_STACK_ACCESS_FLAG_ESCAPED;
      continue;
    }
    int32_t norm_off = 0;
    if (!hex::decompiler::passes::frame_util::normalize_alias_stack_offset(
            total_base_off,
            static_cast<int64_t>(accesses[i].stack_offset),
            &norm_off)) {
      s_norm_accesses[i].flags |= HEX_STACK_ACCESS_FLAG_ESCAPED;
      continue;
    }
    s_norm_accesses[i].stack_offset = norm_off;
    s_norm_accesses[i].flags |= HEX_STACK_ACCESS_FLAG_FP_ALIAS;
  }

  // Note: if any access has DYNAMIC_SP, hex_stack_web_split marks it ESCAPED/ArrayBuffer,
  // so hex_region_can_eliminate_frame_buf automatically returns 0.

  return hex_region_promote_stack_webs(
      region_block_ids, region_block_count, s_norm_accesses, access_count,
      out_webs, out_webs_cap, out_web_count, out_access_web_map,
      out_decls_buf, out_decls_cap, out_decls_len,
      out_byref_scalar_count, out_array_buffer_count);
}

// Returns 1 if the promoted web set requires zero raw `local_buf[4096]` (every web is
// Scalar, ByrefScalar, TypedArray, or StructLocal and no DYNAMIC_SP access exists), else 0.
HEX_WASM_EXPORT("hex_region_can_eliminate_frame_buf")
uint32_t hex_region_can_eliminate_frame_buf(
    const HexStackWebEntry* webs,
    uint32_t web_count) {
  if (webs == nullptr || web_count == 0u) return 0u;
  for (uint32_t w = 0u; w < web_count; ++w) {
    if (hex::decompiler::passes::frame_util::classify_stack_web_emit_kind(
            webs[w].flags, webs[w].width_bytes) ==
        hex::decompiler::passes::frame_util::StackSlotEmitKind::ArrayBuffer) {
      return 0u;
    }
  }
  return 1u;
}

HEX_WASM_EXPORT("hex_region_format_stack_access_at")
uint32_t hex_region_format_stack_access_at(
    const HexStackWebEntry* web,
    int32_t access_offset,
    uint16_t access_kind,
    uint16_t access_width_bytes,
    char* out_buf,
    uint32_t out_buf_cap) {
  if (web == nullptr || out_buf == nullptr || out_buf_cap == 0u) {
    return 0u;
  }
  return hex::decompiler::passes::frame_util::format_stack_slot_access_at(
      static_cast<int64_t>(web->stack_offset),
      static_cast<int64_t>(access_offset),
      web->flags,
      access_kind,
      web->width_bytes,
      access_width_bytes,
      false,
      out_buf,
      out_buf_cap,
      web->web_id);
}

}  // extern "C"
