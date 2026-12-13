#pragma once

#include "hex_core/arena.hpp"

namespace hex::decompiler::ir::detail {

struct DominanceGraph {
  uint32_t real_count;
  uint32_t root;
  const uint32_t* succ_off;
  const uint32_t* succ_dst;
  const uint32_t* pred_off;
  const uint32_t* pred_src;
  // With a synthetic root, add one edge to each listed real vertex.
  const uint32_t* root_targets = nullptr;
  uint32_t root_target_count = 0u;
};

inline constexpr uint32_t kNoVertex = UINT32_MAX;

// Simple Lengauer–Tarjan. Path compression is iterative so even a deep CFG
// uses linear arena storage and a constant amount of C++ call stack.
inline bool immediate_dominators(hex::Arena& arena,
                                  const DominanceGraph& g,
                                  uint32_t* idom,
                                  uint32_t* rpo = nullptr,
                                  uint32_t* rpo_count = nullptr) {
  const bool synthetic = g.root == g.real_count;
  const uint32_t n = g.real_count + (synthetic ? 1u : 0u);
  const size_t mark = arena.used();
  const auto alloc = [&](size_t count) { return hex::arena_alloc_zeroed<uint32_t>(arena, count); };
  uint32_t* semi = alloc(n);
  uint32_t* vertex = alloc(static_cast<size_t>(n) + 1u);
  uint32_t* parent = alloc(n);
  uint32_t* ancestor = alloc(n);
  uint32_t* label = alloc(n);
  uint32_t* bucket_head = alloc(n);
  uint32_t* bucket_next = alloc(n);
  uint32_t* path = alloc(n);
  uint32_t* edge = alloc(n);
  if (!semi || !vertex || !parent || !ancestor || !label || !bucket_head ||
      !bucket_next || !path || !edge) {
    arena.restore(mark);
    return false;
  }

  for (uint32_t v = 0u; v < n; ++v) {
    ancestor[v] = bucket_head[v] = idom[v] = kNoVertex;
    label[v] = v;
  }
  uint32_t visited = 1u;
  uint32_t finished = 0u;
  semi[g.root] = 1u;
  vertex[1] = g.root;
  uint32_t top = 1u;
  path[0] = g.root;
  edge[0] = synthetic ? 0u : g.succ_off[g.root];
  while (top) {
    const uint32_t u = path[top - 1u];
    uint32_t& next = edge[top - 1u];
    const bool virtual_edges = synthetic && u == g.root;
    const uint32_t end = virtual_edges ? g.root_target_count : g.succ_off[u + 1u];
    if (next == end) {
      --top;
      if (rpo) rpo[finished++] = u;
      continue;
    }
    const uint32_t v = virtual_edges ? g.root_targets[next++] : g.succ_dst[next++];
    if (semi[v]) continue;
    semi[v] = ++visited;
    vertex[visited] = v;
    parent[v] = u;
    edge[top] = g.succ_off[v];
    path[top++] = v;
  }
  if (rpo) {
    for (uint32_t i = 0u; i < finished / 2u; ++i) {
      const uint32_t j = finished - 1u - i;
      const uint32_t tmp = rpo[i];
      rpo[i] = rpo[j];
      rpo[j] = tmp;
    }
  }
  if (rpo_count) *rpo_count = visited;

  // The DFS edge stack is now free. Reuse it to mark synthetic predecessors.
  if (synthetic) {
    for (uint32_t v = 0u; v < n; ++v) edge[v] = 0u;
    for (uint32_t i = 0u; i < g.root_target_count; ++i) edge[g.root_targets[i]] = 1u;
  }

  const auto eval_min = [&](uint32_t v) {
    uint32_t count = 0u;
    for (uint32_t u = v; ancestor[u] != kNoVertex && ancestor[ancestor[u]] != kNoVertex;
         u = ancestor[u]) {
      path[count++] = u;
    }
    while (count) {
      const uint32_t u = path[--count];
      const uint32_t a = ancestor[u];
      if (semi[label[a]] < semi[label[u]]) label[u] = label[a];
      ancestor[u] = ancestor[a];
    }
    return label[v];
  };

  for (uint32_t i = visited; i > 1u; --i) {
    const uint32_t w = vertex[i];
    if (synthetic && edge[w]) {
      semi[w] = 1u;
    } else {
      for (uint32_t e = g.pred_off[w]; e < g.pred_off[w + 1u]; ++e) {
        const uint32_t v = g.pred_src[e];
        if (!semi[v]) continue;
        const uint32_t best = semi[eval_min(v)];
        if (best < semi[w]) semi[w] = best;
      }
    }
    const uint32_t s = vertex[semi[w]];
    bucket_next[w] = bucket_head[s];
    bucket_head[s] = w;
    const uint32_t p = parent[w];
    ancestor[w] = p;
    for (uint32_t v = bucket_head[p]; v != kNoVertex; v = bucket_next[v]) {
      const uint32_t u = eval_min(v);
      idom[v] = semi[u] < semi[v] ? u : p;
    }
    bucket_head[p] = kNoVertex;
  }
  for (uint32_t i = 2u; i <= visited; ++i) {
    const uint32_t w = vertex[i];
    if (idom[w] != vertex[semi[w]]) idom[w] = idom[idom[w]];
  }
  idom[g.root] = g.root;
  arena.restore(mark);
  return true;
}

}  // namespace hex::decompiler::ir::detail
