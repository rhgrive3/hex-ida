#include "hex_abi.hpp"
#include "arm64_insn_bits.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

bool valid(uint8_t* block, uint32_t bytes, uint32_t limit = 4194304) {
  const auto addr = reinterpret_cast<uintptr_t>(block);
  if (!block || (addr & 7u) || bytes > limit) return false;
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

// REG-LARGE-GAME-GRAPH (tests/wasm-large-callgraph.test.mjs). YWP has 319,499
// functions. Same bound as CALL_GRAPH_NODE_LIMIT in wasm-suite.js.
constexpr uint32_t kGraphNodes = 393216u;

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

// Match the dependency set of decodeRegUsage(w).gpWrite, not the broader ABI
// effects used by optimizers. E.g. a store with post-index kills Rn, not Rt.
uint32_t writes(uint32_t w, const hex::arm64::MemOp& mem) {
  const uint32_t rd = w & 31u, rn = (w >> 5) & 31u;
  if (mem.valid) {
    const bool writeback = mem.idx_mode == 1 || mem.idx_mode == 3;
    return (writeback ? 1u << rn : 0u) | (!mem.is_float && !mem.is_store ? 1u << rd : 0u);
  }
  if (hex::arm64::is_ldapr_post_index(w)) return hex::arm64::gp_write_reg_mask(w);
  if (hex::arm64::is_ldapr_insn(w) ||
      (hex::arm64::is_ldapur_stlur_insn(w) && ((w >> 22) & 3u))) return 1u << rd;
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
    if (kinds == 256 || kinds == 259) {
      // REG-CALL-COLUMNS. 259 reads starts plus one successor, native
      // ends, region pairs, optional one-based region codes and carries.
      // Zero regions denotes one pair per row for external providers.
      const bool columns=kinds==259;
      if (rows>16384 || calls>65537 || (!columns && calls)) return -1;
      const auto regions=calls ? calls : rows;
      const auto expected=columns ? 8+(calls ? 21 : 17)*rows+16*regions : rows*41;
      if (bytes!=expected) return -1;
      auto* top=block+bytes-rows;
      const auto* codes=reinterpret_cast<const uint32_t*>(block+8*(2*rows+1+2*regions));
      // #10180 (tests/wasm-auto-links.test.mjs): 0xfffffffffffffff0 + 16
      // ends at 2^64. Keep it distinct from unknown and UINT64_MAX.
      for (uint32_t i=0;i<rows;++i) {
        const auto key=calls ? codes[i] : i+1;
        if (!key || key>regions) return -1;
        const auto start=columns ? a[i] : a[5*i];
        const auto next=columns ? a[i+1] : a[5*i+4];
        const auto end=columns ? a[rows+1+i] : a[5*i+1];
        const auto* region=columns ? a+2*rows+1+2*(key-1) : a+5*i+2;
        if (top[i]>1 || (top[i] && end)) return -1;
        if (top[i] || end>start) { a[i]=end; continue; }
        const auto limit=region[0]+region[1];
        const bool overflow=limit<region[0];
        if (next>start && (!region[1] || overflow || next<=limit)) a[i]=next;
        else if (overflow && limit) return -1;
        else if (overflow) { a[i]=0; top[i]=1; }
        else a[i]=region[1] && limit>start ? limit : 0;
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
  // REG-CALL-STREAM (wasm-auto-links.test.mjs). Keep both complete
  // function columns resident. A bounded input window may consume fewer
  // rows than it contains: [8,24) and [16,40) both see the site at 20.
  const bool stream = kinds & 4u;
  const bool more = kinds & 8u;
  const bool resident = kinds & 16u;
  const bool indexed = kinds & 32u;
  const uint32_t marks = indexed ? 2*nodes : 0;
  const auto count = stream ? nodes : rows;
  const auto top_bytes = (kinds & 2u) ? count : 0u;
  if (!valid(block, bytes, stream ? 8388608 : 4194304) || !nodes || nodes > kGraphNodes ||
      rows > 16384 || first > nodes || rows > nodes - first || !calls || calls > 65536 ||
      (!rows && (!stream || first != nodes)) || capacity > 98304 || kinds > 63 || (indexed && !resident) ||
      ((more || resident) && !stream)) return -1;
  // REG-CALL-RESIDENT (wasm-auto-links.test.mjs). A short last
  // window must not move the target, kind or carry columns. Keep the
  // unread suffix in the same lease even if no caller was admitted.
  const uint32_t fixed=(nodes+count+capacity)*8+top_bytes+marks+(stream ? 16 : 0);
  const uint32_t stride=(kinds & 1u) ? 17 : 16;
  if (bytes<fixed) return -1;
  const uint32_t width=resident ? (bytes-fixed)/stride : calls;
  if (width<calls || width>65536 || (more && width!=calls) || bytes!=fixed+stride*width) return -1;
  const uint32_t kind_bytes=(kinds & 1u) ? width : 0;
  const auto* starts = reinterpret_cast<const uint64_t*>(block);
  const auto* ends = starts + nodes + (stream ? first : 0);
  const auto* from = starts + nodes + count;
  const auto* to = from + width;
  auto* src = reinterpret_cast<uint32_t*>(block + (nodes + count + 2 * width) * 8);
  auto* dst = src + capacity;
  auto* cursor = dst + capacity;
  auto* flags=reinterpret_cast<uint8_t*>(cursor + (stream ? 4 : 0));
  auto* mark=reinterpret_cast<uint16_t*>(flags);
  const auto* kind = flags+marks;
  const auto* top = kind + kind_bytes + (stream && top_bytes ? first : 0);
  if (stream) {
    const auto boundary = *reinterpret_cast<const uint64_t*>(cursor);
    for (uint32_t j=1;j<calls;++j) if (from[j]<from[j-1]) return -1;
    if (more && from[calls-1]>boundary) return -1;
    uint32_t admitted=0;
    while (admitted<rows) {
      const uint32_t high=top_bytes ? top[admitted] : 0;
      if (high>1 || (high && ends[admitted])) return -1;
      if (more && (high || ends[admitted]>boundary)) break;
      ++admitted;
    }
    const uint32_t next=first+admitted;
    const uint32_t consumed=next==nodes ? calls : lower_bound(from,calls,starts[next]);
    // A full page from one oversized caller cannot safely be split.
    if (!admitted && !consumed) return -1;
    cursor[2]=admitted;
    cursor[3]=consumed;
    rows=admitted;
  }
  uint32_t used = 0, pos = 0;
  if (indexed) __builtin_memset(mark,0,marks);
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
    for (uint32_t k = pos; k < calls && (at_top || from[k] < end) && (indexed || distinct < kFanout); ++k) {
      if (kind_bytes && kind[k] > 2) continue;
      const auto target = to[k];
      // REG-CALL-RESIDENT / REG-MCP-AARCH64-ELF-FANOUT. Ordinary
      // reports count off-index targets toward the 200-address limit.
      // Uncapped graphs need only the first occurrence of each known VA.
      if (!indexed) {
        uint32_t slot = static_cast<uint32_t>(((target >> 2) * 2654435761u) >> 23) & 511u;
        while (stamp[slot] == i + 1 && seen[slot] != target) slot = (slot + 1) & 511u;
        if (stamp[slot] == i + 1) continue;
        stamp[slot] = static_cast<uint16_t>(i + 1);
        seen[slot] = target;
        ++distinct;
      }
      const auto v = lower_bound(starts, nodes, target);
      if (v >= nodes || starts[v] != target) continue;
      if (indexed) {
        if (mark[v]==i+1) continue;
        mark[v]=static_cast<uint16_t>(i+1);
      }
      if (used == capacity) return -1;
      src[used] = first + i;
      dst[used] = v;
      ++used;
    }
  }
  if (resident && cursor[3] && cursor[3]<calls) {
    const auto drop=cursor[3], keep=calls-drop;
    auto* input=block+(nodes+count)*8;
    __builtin_memmove(input,input+8*drop,8*keep);
    input+=8*width;
    __builtin_memmove(input,input+8*drop,8*keep);
    if (kind_bytes) {
      __builtin_memmove(flags+marks,flags+marks+drop,keep);
    }
  }
  return static_cast<int32_t>(used);
}

// Normalize symbol lists without depending on host sort order. A sorted
// typed index is the usual case. Unsorted and duplicate inputs use the
// same bounded scratch space (in-place heap sort).
extern "C" HEX_WASM_EXPORT("hex_auto_nodes")
int32_t hex_auto_nodes(uint64_t* nodes,uint32_t bytes,uint32_t n) {
  if (!n || n > kGraphNodes || bytes != 8*n || !valid(reinterpret_cast<uint8_t*>(nodes),bytes)) return -1;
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
  if (!n || n > kGraphNodes || m > 65536 || bytes != (n+m)*8 ||
      !valid(reinterpret_cast<uint8_t*>(nodes),bytes)) return -1;
  for (uint32_t i = 0; i < m; ++i) {
    const auto value = nodes[n+i];
    const auto k = lower_bound(nodes,n,value);
    nodes[n+i] = k<n && nodes[k]==value ? k+1 : 0;
  }
  return 0;
}
