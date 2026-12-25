#include "hex_abi.hpp"
#include "arm64_insn_bits.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

bool valid(uint8_t* block, uint32_t bytes) {
  const auto addr = reinterpret_cast<uintptr_t>(block);
  if (!block || (addr & 7u) || bytes > 4u * 1024u * 1024u) return false;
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

struct Interval { uint64_t start, end, prefix; };
static_assert(sizeof(Interval) == 24);
constexpr uint32_t kWindow = 8u;
constexpr uint32_t kFanout = 200u;

int32_t table_index(const Interval* tables, uint32_t n, uint64_t target) {
  if (target < tables[0].start || target >= tables[n - 1].prefix) return -1;
  uint32_t lo = 0, hi = n;
  while (lo < hi) {
    const uint32_t mid = (lo + hi) / 2;
    if (tables[mid].start <= target) lo = mid + 1;
    else hi = mid;
  }
  // Prefer the last containing interval, including nested/overlapping tables.
  while (lo && target < tables[lo - 1].prefix) {
    if (target < tables[--lo].end) return static_cast<int32_t>(lo);
  }
  return -1;
}

// Match the dependency set of gpWriteMaskArm64, not the broader ABI
// effects used by optimizers. E.g. a store with post-index kills Rn, not Rt.
uint32_t writes(uint32_t w, const hex::arm64::MemOp& mem) {
  const uint32_t rd = w & 31u, rn = (w >> 5) & 31u;
  if (mem.valid) {
    const bool writeback = mem.idx_mode == 1 || mem.idx_mode == 3;
    return (writeback ? 1u << rn : 0u) | (!mem.is_float && !mem.is_store ? 1u << rd : 0u);
  }
  if (hex::arm64::is_ldapr_post_index(w)) return hex::arm64::gp_write_reg_mask(w);
  if (hex::arm64::is_ldapr_insn(w) ||
      (hex::arm64::is_ldapur_stlur_insn(w) && ((w >> 22) & 3u)) ||
      ((w & 0x7fa00000u) == 0x13800000u && (w >> 31) == ((w >> 22) & 1u))) return 1u << rd;
  if (hex::arm64::is_ldraa_ldrab_insn(w)) return (1u << rd) | ((w & 0x800u) ? 1u << rn : 0u);
  if (hex::arm64::is_neon_struct_ldst(w) && (w & 0x800000u)) return 1u << rn;
  return hex::arm64::gp_write_reg_mask(w);
}

uint32_t lower_bound(const uint64_t* values, uint32_t n, uint64_t key) {
  uint32_t lo = 0;
  while (lo < n) {
    const uint32_t mid = (lo + n) / 2;
    if (values[mid] < key) lo = mid + 1;
    else n = mid;
  }
  return lo;
}

}  // namespace

// [sorted intervals][ARM64 words][instruction index, interval index pairs].
// Replay up to eight leading words to reconstruct the page window on each
// chunk without retaining any mutable global state.
extern "C" HEX_WASM_EXPORT("hex_auto_const_refs")
int32_t hex_auto_const_refs(uint8_t* block, uint32_t bytes, uint32_t tables_count,
                            uint32_t count, uint32_t skip, uint64_t base) {
  if (!valid(block, bytes) || !tables_count || tables_count > 65536 ||
      count > 131072 + kWindow || skip > kWindow || skip >= count ||
      base > UINT64_MAX - 4ull * count || bytes != tables_count * 24 + count * 12) return -1;
  const auto* tables = reinterpret_cast<const Interval*>(block);
  const auto* code = reinterpret_cast<const uint32_t*>(tables + tables_count);
  auto* hits = reinterpret_cast<uint32_t*>(block + tables_count * 24 + count * 4);
  uint32_t used = 0, live = 0, last = 0;
  uint32_t at[31];
  // Keep page displacement relative to the ADRP site. A page may lie
  // below zero even when a subsequent positive load displacement recovers
  // an in-range VA. Do not wrap such an address into a high-VA table.
  int64_t page_delta[31];
  auto relative=[](uint64_t pc,int64_t delta) {
    const uint64_t result=pc+static_cast<uint64_t>(delta);
    if (delta<0 ? result>pc : result<pc) return UINT64_MAX;
    return result;
  };
  for (uint32_t i = 0; i < count; ++i) {
    const auto w = code[i];
    if (i - last > kWindow) live = 0;
    const uint32_t rd = w & 31u, rn = (w >> 5) & 31u;
    uint64_t target = UINT64_MAX;
    if ((w & 0x1f000000u) == 0x10000000u) {
      if (rd == 31) continue;
      const uint64_t pc = base + i * 4;
      const uint32_t imm = ((w >> 3) & 0x1ffffcu) | ((w >> 29) & 3u);
      const int64_t delta = int64_t(imm) - ((imm & 0x100000u) ? 0x200000 : 0);
      if (w >> 31) {
        page_delta[rd] = delta * 4096 - int64_t(pc & 4095u);
        live |= 1u << rd;
        last = at[rd] = i;
        continue;
      }
      target = relative(pc,delta);
      live &= ~(1u << rd);
    } else if (live) {
      if (hex::arm64::is_call_or_ret(w) || hex::arm64::is_uncond_branch(w)) {
        live = 0;
        continue;
      }
      const auto mem = hex::arm64::decode_imm_mem(w);
      if ((live & (1u << rn)) && i - at[rn] <= kWindow) {
        if ((w & 0xff800000u) == 0x91000000u && rd != 31) {
          const uint32_t imm=((w >> 10) & 4095u) << ((w & 0x400000u) ? 12 : 0);
          target = relative(base+4ull*at[rn],page_delta[rn]+imm);
        } else if (mem.valid && !mem.is_store) {
          // #9993/203: post-index reads the old address, then kills Rn.
          target = relative(base+4ull*at[rn],page_delta[rn]+(mem.idx_mode == 1 ? 0 : mem.disp));
        }
      }
      live &= ~writes(w, mem);
    }
    if (i < skip || target == UINT64_MAX) continue;
    const auto table = table_index(tables, tables_count, target);
    if (table >= 0) {
      hits[used * 2] = i;
      hits[used * 2 + 1] = static_cast<uint32_t>(table);
      ++used;
    }
  }
  return static_cast<int32_t>(used);
}

// [all function starts][local effective ends][call sources][call targets]
// [edge sources][edge targets][optional call-kind bytes][optional end carries].
// All columns are
// bounded by the input block and outputs are accepted only on full success.
extern "C" HEX_WASM_EXPORT("hex_auto_merge_calls")
int32_t hex_auto_merge_calls(uint8_t* block, uint32_t bytes, uint32_t nodes,
                             uint32_t first, uint32_t rows, uint32_t calls,
                             uint32_t capacity, uint32_t kinds) {
  // REG-AUTO-RANGES (wasm-auto-links.test.mjs). Separate bounded
  // operations use the existing scratch ABI. No imports or callbacks.
  if (kinds >= 256) {
    if (!valid(block, bytes) || nodes || first || capacity || !rows) return -1;
    auto* a = reinterpret_cast<uint64_t*>(block);
    if (kinds == 256) {
      // [start, explicit end, region start, region size, next] -> end.
      // #10180 (tests/wasm-auto-links.test.mjs): 0xfffffffffffffff0 + 16
      // ends at 2^64. A separate carry byte keeps that distinct from
      // unknown (zero) and from UINT64_MAX, which excludes the last VA.
      if (calls || rows > 16384 || bytes != rows * 41) return -1;
      auto* top = block + rows * 40;
      for (uint32_t i = 0; i < rows; ++i) {
        const auto* r = a + i * 5;
        const auto start = r[0], end = r[1], next = r[4];
        if (top[i] > 1 || (top[i] && end)) return -1;
        if (top[i] || end > start) { a[i] = end; continue; }
        const auto limit = r[2] + r[3];
        const bool overflow = limit < r[2];
        if (next > start && (!r[3] || overflow || next <= limit)) a[i] = next;
        else if (overflow && limit) return -1;
        else if (overflow) { a[i] = 0; top[i] = 1; }
        else a[i] = r[3] && limit > start ? limit : 0;
      }
      return rows;
    }
    if (kinds == 257) {
      // [start, optional first excluded call, ends...] -> high, row count.
      if (calls > 1 || rows > 16384 || bytes != 16 + rows * 9) return -1;
      const auto* top = block + (rows + 2) * 8;
      // REG-CALL-CARRY (wasm-auto-links.test.mjs). A carry byte of
      // two, or a carry plus a low word, cannot represent a valid end.
      for (uint32_t j=0;j<rows;++j)
        if (top[j]>1 || (top[j] && a[2+j])) return -1;
      bool high_top = false;
      uint32_t i = 0;
      for (; i < rows; ++i) {
        const auto end = a[2 + i];
        if (calls && (top[i] || end > a[1])) break;
        high_top |= top[i] != 0;
        if (end > a[0]) a[0] = end;
      }
      a[1] = high_top;
      return i;
    }
    if (kinds == 258 && !calls && rows <= 262144 && bytes == rows * 8) {
      for (uint32_t i = 1; i < rows; ++i) if (a[i] < a[i-1]) return -1;
      return rows;
    }
    return -1;
  }
  const auto kind_bytes = (kinds & 1u) ? calls : 0u;
  const auto top_bytes = (kinds & 2u) ? rows : 0u;
  if (!valid(block, bytes) || !nodes || nodes > 262144 || !rows || rows > 16384 ||
      first > nodes || rows > nodes - first || !calls || calls > 65536 ||
      capacity > 98304 || kinds > 3 ||
      bytes != (nodes + rows + 2 * calls + capacity) * 8 + kind_bytes + top_bytes) return -1;
  const auto* starts = reinterpret_cast<const uint64_t*>(block);
  const auto* ends = starts + nodes;
  const auto* from = ends + rows;
  const auto* to = from + calls;
  auto* src = reinterpret_cast<uint32_t*>(block + (nodes + rows + 2 * calls) * 8);
  auto* dst = src + capacity;
  const auto* kind = reinterpret_cast<const uint8_t*>(dst + capacity);
  const auto* top = kind + kind_bytes;
  uint32_t used = 0, pos = 0;
  uint16_t stamp[512] = {};
  uint64_t seen[512];
  for (uint32_t i = 0; i < rows; ++i) {
    const auto start = starts[first + i], end = ends[i];
    while (pos < calls && from[pos] < start) ++pos;
    uint32_t distinct = 0;
    // REG-AUTO-CALL-MERGE (wasm-auto-links.test.mjs): each overlapping
    // function sees the same site. Unindexed proven destinations consume
    // the 200-target budget, duplicate and speculative destinations do not.
    // REG-CALL-CARRY. Enforce the same wire contract during the join.
    if (top_bytes && (top[i]>1 || (top[i] && end))) return -1;
    const bool at_top = top_bytes && top[i];
    for (uint32_t k = pos; k < calls && (at_top || from[k] < end) && distinct < kFanout; ++k) {
      if (kind_bytes && kind[k] > 2) continue;
      const auto target = to[k];
      uint32_t slot = static_cast<uint32_t>(((target >> 2) * 2654435761u) >> 23) & 511u;
      while (stamp[slot] == i + 1 && seen[slot] != target) slot = (slot + 1) & 511u;
      if (stamp[slot] == i + 1) continue;
      stamp[slot] = static_cast<uint16_t>(i + 1);
      seen[slot] = target;
      ++distinct;
      const auto v = lower_bound(starts, nodes, target);
      if (v >= nodes || starts[v] != target) continue;
      if (used == capacity) return -1;
      src[used] = first + i;
      dst[used] = v;
      ++used;
    }
  }
  return static_cast<int32_t>(used);
}

// Normalize symbol lists without depending on host sort order. A sorted
// typed index is the usual case. Unsorted and duplicate inputs use the
// same bounded scratch space (in-place heap sort).
extern "C" HEX_WASM_EXPORT("hex_auto_nodes")
int32_t hex_auto_nodes(uint64_t* nodes,uint32_t bytes,uint32_t n) {
  if (!n || n > 262144 || bytes != 8*n || !valid(reinterpret_cast<uint8_t*>(nodes),bytes)) return -1;
  bool sorted = true;
  for (uint32_t i = 1; i < n; ++i) if (nodes[i-1] > nodes[i]) { sorted = false; break; }
  if (!sorted) {
    auto sift = [nodes](uint32_t at,uint32_t count) {
      const uint64_t v = nodes[at];
      while (at*2+1 < count) {
        uint32_t child = at*2+1;
        if (child+1 < count && nodes[child+1] > nodes[child]) ++child;
        if (nodes[child] <= v) break;
        nodes[at] = nodes[child];
        at = child;
      }
      nodes[at] = v;
    };
    for (uint32_t i=n/2; i; --i) sift(i-1,n);
    for (uint32_t i=n-1; i; --i) {
      const auto t = nodes[0]; nodes[0] = nodes[i]; nodes[i] = t;
      sift(0,i);
    }
  }
  uint32_t m = 1;
  for (uint32_t i=1; i<n; ++i) if (nodes[i] != nodes[m-1]) nodes[m++] = nodes[i];
  return static_cast<int32_t>(m);
}

// Host function queries (including resolved indirect callees) provide
// address rows. Map only addresses present in the normalized node list.
extern "C" HEX_WASM_EXPORT("hex_auto_graph_targets")
int32_t hex_auto_graph_targets(uint64_t* nodes,uint32_t bytes,uint32_t n,uint32_t m) {
  if (!n || n > 262144 || m > 65536 || bytes != (n+m)*8 ||
      !valid(reinterpret_cast<uint8_t*>(nodes),bytes)) return -1;
  for (uint32_t i = 0; i < m; ++i) {
    const auto value = nodes[n+i];
    const auto k = lower_bound(nodes,n,value);
    nodes[n+i] = k<n && nodes[k]==value ? k+1 : 0;
  }
  return 0;
}
