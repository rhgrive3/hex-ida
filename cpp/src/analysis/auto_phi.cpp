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
