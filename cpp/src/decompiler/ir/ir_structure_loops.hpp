#pragma once

#include "decompiler/ir/ir_structure_dominance.hpp"
#include "hex_core/vec.hpp"

namespace hex::decompiler::ir::detail {

enum LoopKind : uint8_t {
  LOOP_NONE = 0,
  LOOP_WHILE,
  LOOP_DO_WHILE,
  LOOP_WHILE_INF,
};

struct LoopInfo {
  uint32_t header = kNoVertex;
  uint32_t parent = kNoVertex;
  uint32_t preorder = 0u;
  uint32_t subtree_end = 0u;
  uint32_t depth = 0u;
  int32_t primary_latch = -1;
  uint32_t latch_count = 0u;
  int32_t exit_block = -1;
  int32_t body_entry = -1;
  bool invert_header_cond = false;
  bool invert_latch_cond = false;
  LoopKind kind = LOOP_NONE;
};

inline uint32_t representative(uint32_t* links, uint32_t v) {
  while (links[v] != v) {
    links[v] = links[links[v]];
    v = links[v];
  }
  return v;
}

struct LoopForest {
  uint32_t* header_loop = nullptr;
  uint32_t* owner = nullptr;
  uint32_t max_depth = 0u;
  hex::Vec<LoopInfo> loops{};

  bool contains(uint32_t loop, uint32_t block) const {
    const uint32_t member = owner[block];
    return member != kNoVertex && loops[loop].preorder <= loops[member].preorder &&
           loops[member].preorder < loops[loop].subtree_end;
  }

  template <typename Dominates, typename IsConditional>
  bool build(hex::Arena& arena, const DominanceGraph& graph, const uint32_t* rpo, uint32_t reached,
             Dominates dominates, IsConditional is_conditional) {
    const uint32_t n = graph.real_count;
    header_loop = hex::arena_alloc_zeroed<uint32_t>(arena, n);
    owner = hex::arena_alloc_zeroed<uint32_t>(arena, n);
    if (!header_loop || !owner) return false;
    for (uint32_t v = 0u; v < n; ++v) header_loop[v] = owner[v] = kNoVertex;
    loops.init(&arena);
    // Dominators precede their descendants in RPO. Discover and contract
    // nested loops first, visiting only the predecessors of each inner header
    // when an enclosing loop reaches the contracted inner region.
    // Reserve once so loop records survive the scratch rollback.
    uint32_t headers = 0u;
    for (uint32_t i = 0u; i < reached; ++i) {
      const uint32_t h = rpo[i];
      for (uint32_t e = graph.pred_off[h]; e < graph.pred_off[h + 1u]; ++e) {
        if (dominates(h, graph.pred_src[e])) { ++headers; break; }
      }
    }
    if (!loops.reserve(headers)) return false;
    const size_t work_mark = arena.used();
    uint32_t* links = hex::arena_alloc_zeroed<uint32_t>(arena, static_cast<size_t>(n) + 1u);
    uint32_t* work = hex::arena_alloc_zeroed<uint32_t>(arena, n);
    if (!links || !work) return false;
    for (uint32_t v = 0u; v < n; ++v) links[v] = v;

    for (uint32_t i = reached; i > 0u; --i) {
      const uint32_t header = rpo[i - 1u];
      LoopInfo loop{};
      loop.header = header;
      for (uint32_t e = graph.pred_off[header]; e < graph.pred_off[header + 1u]; ++e) {
        const uint32_t latch = graph.pred_src[e];
        if (!dominates(header, latch)) continue;
        if (loop.latch_count++ == 0u ||
            (is_conditional(latch) && !is_conditional(static_cast<uint32_t>(loop.primary_latch)))) {
          loop.primary_latch = static_cast<int32_t>(latch);
        }
      }
      if (!loop.latch_count) continue;
      const uint32_t id = static_cast<uint32_t>(loops.size());
      if (!loops.push_back(loop)) return false;
      header_loop[header] = owner[header] = id;
      uint32_t count = 0u;
      const auto include = [&](uint32_t v) {
        if (!dominates(header, v)) return;
        const uint32_t root = representative(links, v);
        if (root == header) return;
        links[root] = header;
        work[count++] = root;
        if (header_loop[root] == kNoVertex) {
          owner[root] = id;
        } else {
          loops[header_loop[root]].parent = id;
        }
      };
      for (uint32_t e = graph.pred_off[header]; e < graph.pred_off[header + 1u]; ++e) {
        include(graph.pred_src[e]);
      }
      for (uint32_t j = 0u; j < count; ++j) {
        const uint32_t v = work[j];
        for (uint32_t e = graph.pred_off[v]; e < graph.pred_off[v + 1u]; ++e) {
          include(graph.pred_src[e]);
        }
      }
    }

    // Loop ids are in bottom-up order. Build subtree sizes, then assign
    // disjoint preorder intervals using the sizes, with no recursion.
    const uint32_t loop_count = static_cast<uint32_t>(loops.size());
    for (uint32_t i = 0u; i < loop_count; ++i) {
      ++loops[i].subtree_end;
      const uint32_t parent = loops[i].parent;
      if (parent != kNoVertex) loops[parent].subtree_end += loops[i].subtree_end;
    }
    uint32_t next_root = 0u;
    for (uint32_t i = loop_count; i > 0u; --i) {
      LoopInfo& loop = loops[i - 1u];
      const uint32_t count = loop.subtree_end;
      uint32_t& next = loop.parent == kNoVertex ? next_root : work[loop.parent];
      loop.depth = loop.parent == kNoVertex ? 1u : loops[loop.parent].depth + 1u;
      if (loop.depth > max_depth) max_depth = loop.depth;
      loop.preorder = next;
      next += count;
      loop.subtree_end = next;
      work[i - 1u] = loop.preorder + 1u;
    }

    // First exit target in RPO for each loop. A target can exit several
    // nested loops. Skip already assigned loops with path compression so
    // every loop is assigned at most once across all incoming edges.
    for (uint32_t i = 0u; i <= loop_count; ++i) links[i] = i;
    for (uint32_t i = 0u; i < reached; ++i) {
      const uint32_t dst = rpo[i];
      for (uint32_t e = graph.pred_off[dst]; e < graph.pred_off[dst + 1u]; ++e) {
        const uint32_t src_owner = owner[graph.pred_src[e]];
        if (src_owner == kNoVertex) continue;
        uint32_t current = representative(links, src_owner);
        while (current != loop_count && !contains(current, dst)) {
          LoopInfo& loop = loops[current];
          loop.exit_block = static_cast<int32_t>(dst);
          links[current] = representative(links, loop.parent == kNoVertex ? loop_count : loop.parent);
          current = links[current];
        }
      }
    }
    arena.restore(work_mark);
    return true;
  }
};

}  // namespace hex::decompiler::ir::detail
