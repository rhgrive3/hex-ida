#include "hex_abi.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {
constexpr uint32_t kMaxBlocks = 32768;
constexpr uint32_t kMaxWork = 65536;

// Three levels of 32-bit sets. The JS caller assigns ranks in UTF-16
// lexical order, so taking the first set bit at each level implements the
// SSA builder's min-priority queue even when a lower rank is queued late.
struct Pending {
  uint32_t root, groups[32], leaves[1024];

  void add(uint32_t id) {
    leaves[id >> 5] |= 1u << (id & 31u);
    groups[id >> 10] |= 1u << ((id >> 5) & 31u);
    root |= 1u << (id >> 10);
  }
  uint32_t take() {
    const unsigned group = __builtin_ctz(root);
    const unsigned index = __builtin_ctz(groups[group]);
    const unsigned leaf = (group << 5) | index;
    const unsigned id = (leaf << 5) | __builtin_ctz(leaves[leaf]);
    leaves[leaf] &= leaves[leaf] - 1u;
    if (!leaves[leaf]) {
      groups[group] &= ~(1u << index);
      if (!groups[group]) root &= ~(1u << group);
    }
    return id;
  }
};

bool valid_block(const uint32_t* rows, uint32_t bytes) {
  const uintptr_t addr = reinterpret_cast<uintptr_t>(rows);
  if (!rows || (addr & 3u) || bytes % 4u || bytes > 4u * 1024u * 1024u) return false;
#if defined(HEX_UNIFIED_WASM)
  const auto* arena = hex::runtime::shared_scratch_arena();
  const auto base = reinterpret_cast<uintptr_t>(arena->base());
  return addr >= base && bytes <= arena->used() && addr - base <= arena->used() - bytes;
#elif defined(__wasm__)
  return uint64_t(addr) + bytes <= uint64_t(__builtin_wasm_memory_size(0)) * 65536u;
#else
  return true;
#endif
}

bool offsets_ok(const uint32_t* offsets, uint32_t count, uint32_t limit) {
  if (offsets[0] || offsets[count] != limit) return false;
  for (uint32_t i = 0; i < count; ++i) if (offsets[i] > offsets[i + 1]) return false;
  return true;
}
} // namespace

// Two CSR tables: reachable block -> dominance frontier and variable ->
// definition blocks. Output: charged ticks, cumulative ends, then phi ranks.
extern "C" HEX_WASM_EXPORT("hex_auto_phi_blocks")
HexStatus hex_auto_phi_blocks(uint32_t* rows, uint32_t bytes, uint32_t blocks,
    uint32_t variables, uint32_t edges, uint32_t writes, uint32_t budget) {
  if (!valid_block(rows, bytes) || !blocks || blocks > kMaxBlocks || !variables ||
      variables > kMaxWork || edges > kMaxWork || writes > kMaxWork || budget > kMaxWork ||
      bytes / 4u < 2u * blocks + 2u * variables + edges + writes + 3u) return HEX_ERR_INVALID_ARG;
  const uint32_t* frontier = rows;
  const uint32_t* ids = frontier + blocks + 1u;
  const uint32_t* definitions = ids + edges;
  const uint32_t* seeds = definitions + variables + 1u;
  if (!offsets_ok(frontier, blocks, edges) || !offsets_ok(definitions, variables, writes)) {
    return HEX_ERR_INVALID_ARG;
  }
  auto* seen = rows + blocks + edges + variables + writes + 2u;
  auto* ticks = seen + blocks;
  auto* ends = ticks + 1;
  auto* output = ends + variables;
  const uint32_t capacity = static_cast<uint32_t>(rows + bytes / 4u - output);
  __builtin_memset(seen, 0, blocks * sizeof(uint32_t));
  Pending pending{};
  uint32_t count = 0, work = 0;
  for (uint32_t v = 0; v < variables; ++v) {
    if (++work > budget) return HEX_ERR_RESOURCE_LIMIT;
    const uint32_t queued = 2u * (v + 1u), placed = queued + 1u;
    for (uint32_t j = definitions[v]; j < definitions[v + 1]; ++j) {
      const uint32_t b = seeds[j];
      if (b >= blocks) return HEX_ERR_INVALID_ARG;
      seen[b] = queued;
      pending.add(b);
    }
    while (pending.root) {
      if (++work > budget) return HEX_ERR_RESOURCE_LIMIT;
      const uint32_t b = pending.take();
      for (uint32_t j = frontier[b]; j < frontier[b + 1]; ++j) {
        if (++work > budget) return HEX_ERR_RESOURCE_LIMIT;
        const uint32_t id = ids[j];
        if (id > blocks) return HEX_ERR_INVALID_ARG;
        if (id == blocks || seen[id] == placed) continue;
        // #5435: a backedge to the entry can create a phi in a block
        // which already has a definition. Only requeueing is suppressed.
        if (count >= capacity) return HEX_ERR_RESOURCE_LIMIT;
        output[count++] = id;
        if (seen[id] != queued) pending.add(id);
        seen[id] = placed;
      }
    }
    ends[v] = count;
  }
  *ticks = work;
  return HEX_OK;
}

// REG-AUTO-DOMINANCE (wasm-auto-phi): one frozen CFG, indexed by UTF-16
// block ID order. Successor edges retain multiplicity (DFS charges each
// edge), but predecessor lists contain one entry per source block.
// Return reverse postorder, immediate dominators, sorted chains and
// (owner, target) frontier pairs. All temporaries belong to this batch.
extern "C" HEX_WASM_EXPORT("hex_auto_dominance")
HexStatus hex_auto_dominance(uint32_t* rows, uint32_t bytes, uint32_t n,
    uint32_t edges, uint32_t preds, uint32_t entry, uint32_t budget) {
  if (!valid_block(rows, bytes) || !n || n > kMaxBlocks || entry >= n ||
      edges > kMaxWork || preds > edges || budget > kMaxWork ||
      bytes / 4u < 9u * n + edges + preds + 7u) return HEX_ERR_INVALID_ARG;
  const uint32_t* succ = rows;
  const uint32_t* targets = succ + n + 1u;
  const uint32_t* pred = targets + edges;
  const uint32_t* sources = pred + n + 1u;
  if (!offsets_ok(succ, n, edges) || !offsets_ok(pred, n, preds)) return HEX_ERR_INVALID_ARG;
  for (uint32_t i = 0; i < edges; ++i) if (targets[i] >= n) return HEX_ERR_INVALID_ARG;
  for (uint32_t i = 0; i < preds; ++i) if (sources[i] >= n) return HEX_ERR_INVALID_ARG;
  auto* order = rows + 2u * n + 2u + edges + preds;
  auto* stack = order + n;
  auto* cursor = stack + n;
  auto* start = cursor + n;
  auto* meta = start + n;
  auto* rpo = meta + 5;
  auto* parent = rpo + n;
  auto* ends = parent + n;
  auto* data = ends + n;
  const uint32_t capacity = static_cast<uint32_t>(rows + bytes / 4u - data);
  // #4551: one work budget across all passes. Each charge checks abort
  // once, including a whole chain copy. JS replays checks outside scratch.
  uint32_t work = 0, checks = 0;
  auto charge = [&](uint32_t units = 1u) {
    ++checks;
    work += units;
    return work <= budget;
  };
  for (uint32_t i = 0; i < n; ++i) {
    order[i] = parent[i] = n;
    cursor[i] = succ[i];
  }
  uint32_t depth = 1, count = 0;
  stack[0] = entry;
  order[entry] = 0;
  while (depth) {
    if (!charge()) return HEX_ERR_RESOURCE_LIMIT;
    const uint32_t b = stack[depth - 1];
    if (cursor[b] < succ[b + 1]) {
      const uint32_t to = targets[cursor[b]++];
      if (order[to] == n) {
        order[to] = 0;
        stack[depth++] = to;
      }
    } else {
      rpo[n - ++count] = b;
      --depth;
    }
  }
  for (uint32_t i = 0; i < count; ++i) {
    if (!charge()) return HEX_ERR_RESOURCE_LIMIT;
    rpo[i] = rpo[n - count + i];
    order[rpo[i]] = i;
  }

  // Cooper-Harvey-Kennedy. Strictly decreasing parent indices bound
  // every walk. Exclude unreachable predecessors before intersection.
  parent[0] = 0;
  uint32_t visits = 0, rounds = 0;
  bool changed = true;
  while (changed) {
    if (!charge() || ++rounds > 2u * n + 4u) return HEX_ERR_RESOURCE_LIMIT;
    changed = false;
    for (uint32_t i = 0; i < count; ++i) {
      if (!charge()) return HEX_ERR_RESOURCE_LIMIT;
      if (!i) continue;
      const uint32_t b = rpo[i];
      uint32_t next = n;
      for (uint32_t p = pred[b]; p < pred[b + 1]; ++p) {
        // The JS budget does not charge skipped predecessors. Bound
        // those visits independently to cap synchronous Worker latency.
        if (++visits > 4u * kMaxWork) return HEX_ERR_RESOURCE_LIMIT;
        uint32_t a = order[sources[p]];
        if (a == n || parent[a] == n) continue;
        if (next == n) next = a;
        while (a != next) {
          if (!charge()) return HEX_ERR_RESOURCE_LIMIT;
          if (a > next) a = parent[a];
          else next = parent[next];
        }
      }
      if (next >= i) return HEX_ERR_INVALID_ARG;
      if (parent[i] != next) { parent[i] = next; changed = true; }
    }
  }

  // Merge the current lexical rank into the parent's sorted chain.
  uint32_t used = 0;
  for (uint32_t i = 0; i < count; ++i) {
    const uint32_t first = i ? start[parent[i]] : 0;
    const uint32_t end = i ? ends[parent[i]] : 0;
    const uint32_t length = end - first + 1u;
    if ((i && (!charge() || !charge(length))) || length > capacity - used) return HEX_ERR_RESOURCE_LIMIT;
    start[i] = used;
    uint32_t j = first;
    while (j < end && data[j] < rpo[i]) data[used++] = data[j++];
    data[used++] = rpo[i];
    while (j < end) data[used++] = data[j++];
    ends[i] = used;
  }
  parent[0] = n;
  const uint32_t chains = used;
  // Visiting targets in lexical order removes the final sort. Charge
  // duplicate visits even though only one copy of a frontier edge is emitted.
  auto* last = cursor;
  for (uint32_t i = 0; i < count; ++i) last[i] = n;
  for (uint32_t b = 0; b < n; ++b) {
    const uint32_t i = order[b];
    if (i == n) continue;
    if (i) {
      uint32_t live = 0;
      for (uint32_t p = pred[b]; p < pred[b + 1]; ++p) live += order[sources[p]] != n;
      if (live < 2u) continue;
    }
    for (uint32_t p = pred[b]; p < pred[b + 1]; ++p) {
      for (uint32_t r = order[sources[p]]; r != n && r != parent[i]; r = parent[r]) {
        if (!charge()) return HEX_ERR_RESOURCE_LIMIT;
        if (last[r] == b) continue;
        if (capacity - used < 2u) return HEX_ERR_RESOURCE_LIMIT;
        data[used++] = rpo[r];
        data[used++] = b;
        last[r] = b;
      }
    }
  }
  meta[0] = work;
  meta[1] = checks;
  meta[2] = count;
  meta[3] = chains;
  meta[4] = used;
  return HEX_OK;
}

// REG-MEMORY-FLOW (tests/wasm-auto-memory.test.mjs): solve all active
// regions in traversal order. IDs 1..n denote local phi sentinels, higher
// IDs are opaque interned seeds and stores. Zero means no write. Tick counts
// are per region, so JS can charge its existing budget before making phi IDs.
extern "C" HEX_WASM_EXPORT("hex_auto_memory_flow")
HexStatus hex_auto_memory_flow(uint32_t* rows, uint32_t bytes, uint32_t n,
    uint32_t edges, uint32_t regions, uint32_t rounds) {
  if (!valid_block(rows, bytes) || !n || n > kMaxBlocks || !regions ||
      regions > kMaxWork / n || !rounds || edges > kMaxWork ||
      bytes / 4u != 3u * n + 2u + 2u * edges + regions * (4u * n + 1u))
    return HEX_ERR_INVALID_ARG;
  const auto* pred = rows;
  const auto* p = pred + n + 1;
  const auto* succ = p + edges;
  const auto* s = succ + n + 1;
  const auto* roots = s + edges;
  const auto* inputs = roots + n;
  auto* output = rows + (inputs - rows) + 2u * n * regions;
  if (!offsets_ok(pred, n, edges) || !offsets_ok(succ, n, edges)) return HEX_ERR_INVALID_ARG;
  for (uint32_t j = 0; j < edges; ++j)
    if (p[j] >= n || s[j] >= n) return HEX_ERR_INVALID_ARG;
  // In addition to the public work ticks, bound edge visits even for a
  // malformed graph or a large fan-in. Fall back before publishing any row.
  uint32_t visits = 0, work = 0;
  // take() clears each leaf and both parent bits. A completed region
  // drains both queues. Every early exit returns from this invocation.
  Pending queues[2]{};
  for (uint32_t r = 0; r < regions; ++r) {
    const auto* seed = inputs + 2u * n * r;
    const auto* write = seed + n;
    auto* ticks = output + (2u * n + 1u) * r;
    auto* in = ticks + 1;
    auto* out = in + n;
    const auto before = work;
    for (uint32_t b = 0; b < n; ++b) {
      if (seed[b] <= n || (write[b] && write[b] <= n)) return HEX_ERR_INVALID_ARG;
      in[b] = out[b] = seed[b];
      if (write[b]) queues[0].add(b);
      else for (uint32_t j = pred[b]; j < pred[b+1]; ++j) {
        if (++visits > 1048576u) return HEX_ERR_RESOURCE_LIMIT;
        if (seed[p[j]] != seed[b]) { queues[0].add(b); break; }
      }
    }
    for (uint32_t round = 0; queues[round & 1u].root; ++round) {
      if (round >= rounds) return HEX_ERR_RESOURCE_LIMIT;
      auto& current = queues[round & 1u];
      auto& next = queues[(round + 1u) & 1u];
      while (current.root) {
        if (++work > kMaxWork) return HEX_ERR_RESOURCE_LIMIT;
        const uint32_t b = current.take();
        uint32_t v = roots[b] || pred[b] == pred[b+1] ? seed[b] : 0;
        for (uint32_t j = pred[b]; j < pred[b+1]; ++j) {
          if (++visits > 1048576u) return HEX_ERR_RESOURCE_LIMIT;
          if (!v) v = out[p[j]];
          else if (v != out[p[j]]) { v = b + 1; break; }
        }
        in[b] = v;
        const auto value = write[b] ? write[b] : v;
        if (out[b] == value) continue;
        out[b] = value;
        for (uint32_t j = succ[b]; j < succ[b+1]; ++j) {
          if (++visits > 1048576u) return HEX_ERR_RESOURCE_LIMIT;
          (s[j] > b ? current : next).add(s[j]);
        }
      }
    }
    bool changed;
    do {
      if (++work > kMaxWork) return HEX_ERR_RESOURCE_LIMIT;
      changed = false;
      for (uint32_t b = 0; b < n; ++b) {
        if (++work > kMaxWork) return HEX_ERR_RESOURCE_LIMIT;
        const uint32_t self = b + 1;
        if (in[b] != self) continue;
        uint32_t unique = 0;
        bool trivial = true;
        for (uint32_t j = pred[b]; j < pred[b+1]; ++j) {
          if (++work > kMaxWork) return HEX_ERR_RESOURCE_LIMIT;
          const uint32_t v = out[p[j]];
          if (v == self) continue;
          if (!unique) unique = v;
          else if (unique != v) { trivial = false; break; }
        }
        if (roots[b] || pred[b] == pred[b+1]) {
          if (unique && unique != seed[b]) trivial = false;
          unique = seed[b];
        }
        if (!trivial || !unique) continue;
        for (uint32_t k = 0; k < n; ++k) {
          if (++work > kMaxWork) return HEX_ERR_RESOURCE_LIMIT;
          if (in[k] == self) in[k] = unique;
          if (out[k] == self) out[k] = unique;
        }
        changed = true;
      }
    } while (changed);
    *ticks = work - before;
  }
  return HEX_OK;
}
