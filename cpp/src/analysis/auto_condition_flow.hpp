#pragma once
#include "arm64_insn_bits.hpp"

namespace hex::condition_flow {
using U = uint32_t;
using namespace hex::arm64;
constexpr U MaxWords = 1024;
constexpr U Predicate = 1, Candidate = 2, Forward = 4, Equal = 8, Unequal = 16, Virtual = 32;

// REG-CONDITION-FLOW (tests/wasm-rtti-xref-pipeline.test.mjs). Walk only
// ordinary reachable edges. RET can be followed by a cold branch target
// or by an unrelated landing pad. Lexical scans confuse the two.
inline int delta(U w) {
  const U bits = (w >> 26) == 5 ? 26 : (w & 0x7e000000u) == 0x36000000u ? 14 : 19;
  const U value = (bits == 26 ? w : w >> 5) & ((1u << bits) - 1);
  return int(value) - ((value >> (bits - 1)) ? (1 << bits) : 0);
}

inline bool direct(U w) { return (w >> 26) == 0x25; }
inline bool normal_return(U w) {
  return w == 0xd65f03c0u || (w & 0xfffffbffu) == 0xd65f0bffu;
}

struct Graph {
  const uint8_t* code;
  U count;
  uint8_t seen[MaxWords], target[MaxWords];
  U word(U i) const { return read_u32_le(code, 4*i); }
  bool walk() {
    __builtin_memset(seen, 0, count);
    __builtin_memset(target, 0, count);
    uint16_t queue[MaxWords];
    U tail = 0;
    auto push = [&](U i) {
      if (i >= count) return false;
      if (!seen[i]) { seen[i] = 1; queue[tail++] = uint16_t(i); }
      return true;
    };
    push(0);
    bool returns = false;
    for (U head = 0; head < tail; ++head) {
      const U i = queue[head], w = word(i);
      if (normal_return(w)) { returns = true; continue; }
      if (is_ret(w) || (w >> 24) == 0xd4 || !w) return false;
      if (is_cond_branch(w) || (w >> 26) == 5) {
        const int dest = int(i) + delta(w);
        if (dest < 0 || !push(U(dest))) return false;
        target[dest] = 1;
        if ((w >> 26) == 5) continue;
      } else if (is_uncond_branch(w)) return false;
      if (!push(i+1)) return false;
    }
    return returns;
  }

  // A cset W0 followed only by frame restores defines a boolean on
  // this exit. A second predecessor into the epilogue bypasses that proof.
  // REG-DEEP-CONDITION (wasm-rtti-xref-pipeline.test.mjs). Only a CMP
  // immediately feeding CSET EQ/NE establishes value equality. Flags from
  // e.g. TST can also produce CSET EQ, but mean something else.
  U comparison(U i) const {
    if (!i || target[i] || !seen[i-1]) return 0;
    const U w = word(i-1), cc = (word(i) >> 12) & 15;
    if ((w & 0x7f80001fu) != 0x7100001fu &&
        (w & 0x7f20001fu) != 0x6b00001fu &&
        (w & 0x7fe0001fu) != 0x6b20001fu) return 0;
    return cc == 1 ? Equal : cc == 0 ? Unequal : 0;
  }

  // REG-DEEP-CONDITION. An exact address-point load can identify a
  // virtual target. A slot read off an unknown receiver cannot, even if
  // the caller belongs to a class with that slot. Reject joins and any
  // intervening call, possible aliasing store or receiver reassignment.
  bool table_call(U i, uint64_t va, uint64_t& table, U& slot) const {
    if (i < 3 || (word(i) & 0xfffffc1fu) != 0xd63f0000u || target[i]) return false;
    const U fn = (word(i) >> 5) & 31, load = word(i-1);
    if (fn == 31 || (load & 0xffc0001fu) != (0xf9400000u | fn) || target[i-1]) return false;
    slot = (load >> 10) & 4095;
    U reg = (load >> 5) & 31;
    if (reg == 31) return false;
    U j = i-2;
    if ((word(j) & 0xfffffc1fu) == (0xf9400000u | reg)) {
      const U obj = (word(j) >> 5) & 31;
      if (j < 3 || obj == 31 || target[j] || target[j-1] ||
          (word(j-1) & 0xffffffe0u) != (0xf9000000u | (obj << 5))) return false;
      reg = word(j-1) & 31;
      if (reg == 31 || reg == obj) return false;
      j -= 2;
    }
    const U add = word(j), page = word(j-1);
    if (!seen[j-1] || target[j] || (add & 0xffc0001fu) != (0x91000000u | reg) ||
        (page & 0x9f000000u) != 0x90000000u || (page & 31) == 31 ||
        ((add >> 5) & 31) != (page & 31)) return false;
    const U imm = ((page >> 3) & 0x1ffffcu) | ((page >> 29) & 3);
    const int64_t pages = int64_t(imm) - ((imm & 0x100000u) ? 0x200000 : 0);
    const uint64_t pc = va + 4*(j-1);
    if (pc < va) return false;
    const int64_t absolute = int64_t(pc >> 12) + pages;
    if (absolute < 0 || uint64_t(absolute) > (UINT64_MAX >> 12)) return false;
    table = (uint64_t(absolute) << 12) | ((add >> 10) & 4095);
    return true;
  }

  U predicate_exit(U i, U* forwarding = nullptr) const {
    for (U back = 0; i && back < 12 && !target[i]; ++back) {
      const U w = word(--i);
      if (!seen[i]) break;
      if ((w & 0xffff0fffu) == 0x1a9f07e0u && ((w >> 12) & 15) < 14) return Predicate | comparison(i);
      // REG-DEEP-CONDITION: Clang 18 emits AND W0,W0,#1 in bool
      // wrappers. Only accept it on paths proven to end at CSET (0 or 1).
      if (forwarding && w == 0x12000000u) continue;
      if (forwarding && direct(w)) { *forwarding = i; return Forward; }
      const U pair = w & 0xffc003e0u;
      if ((pair == 0xa94003e0u || pair == 0xa8c003e0u) && (w & 31) && ((w >> 10) & 31)) continue;
      if ((w & 0xffc003ffu) == 0x910003ffu || w == 0xd503201fu) continue;
      break;
    }
    return false;
  }

  // Follow W0 through exact copies and independent address setup. Any
  // unknown write, intervening call or join invalidates unproven origins.
  bool guard(U call, U& end, U& polarity) const {
    U aliases = 1;
    for (U i = call+1; i < count && i <= call+6 && aliases && !target[i]; ++i) {
      const U w = word(i), rd = w & 31;
      if ((w & 0x7e000000u) == 0x34000000u || (w & 0xfef80000u) == 0x36000000u) {
        if (rd == 31 || !(aliases & (1u << rd))) return false;
        const int skip = delta(w);
        if (skip < 2 || skip > 17 || i+U(skip) >= count) return false;
        end = i+U(skip)-1;
        polarity = (w >> 24) & 1;
        if (!direct(word(end))) return false;
        for (U j = i+1; j <= end; ++j) {
          const U op = word(j);
          if (target[j] || is_cond_branch(op) || is_uncond_branch(op) || is_ret(op)) return false;
        }
        return true;
      }
      if ((w & 0x7fe0ffe0u) == 0x2a0003e0u) {
        const U src = (w >> 16) & 31;
        const bool copy = (aliases >> src) & 1;
        aliases &= ~(1u << rd);
        if (copy && rd != 31) aliases |= 1u << rd;
      } else if ((w & 0x9f000000u) == 0x90000000u || (w & 0xff800000u) == 0x91000000u) {
        aliases &= ~(1u << rd);
      } else return false;
    }
    return false;
  }
};

inline bool contains(const U* keys, U count, U value) {
  U lo = 0, hi = count;
  while (lo < hi) {
    const U mid = lo + (hi-lo)/2;
    if (keys[mid] < value) lo = mid+1;
    else hi = mid;
  }
  return lo < count && keys[lo] == value;
}

// Pass 8 keys are sorted triples (start, return flags, forwarded start).
// All addresses other than vtable address points are text-relative.
struct Context {
  const U* keys;
  U count;
  uint64_t base;
  U* slots;
  U* buckets;
  U numSlots;
  U extra = 0;

  // REG-DEEP-CONDITION. Resolve only transparent return forwarding.
  // Repeated wrappers around a single predicate count as ONE predicate.
  bool trace(U& offset, U& relation, U& depth) const {
    U visited[4];
    for (depth = 1; depth <= 4; ++depth) {
      for (U i = 0; i < depth-1; ++i) if (visited[i] == offset) return false;
      visited[depth-1] = offset;
      U lo = 0, hi = count;
      while (lo < hi) {
        const U mid = lo + (hi-lo)/2;
        if (keys[3*mid] < offset) lo = mid+1;
        else hi = mid;
      }
      if (lo == count || keys[3*lo] != offset) return false;
      const U flags = keys[3*lo+1];
      if (flags & Predicate) { relation = flags & (Equal | Unequal); return true; }
      if (!(flags & Forward)) return false;
      offset = keys[3*lo+2];
    }
    return false;
  }

  // Duplicate slot entries with conflicting targets must stay unresolved.
  bool lookup(uint64_t table, U slot, U& offset, U insert = 0) {
    if (!numSlots) return false;
    U pos = ((U(table >> 3) * 2654435761u) ^ (slot * 2246822519u)) % (2*numSlots);
    for (U i = 0; i < 64; ++i) {
      const U index = buckets[pos];
      if (!index) { buckets[pos] = insert; return false; }
      U* row = slots + 4*(index-1);
      if (row[0] == U(table) && row[1] == U(table >> 32) && row[2] == slot) {
        if (insert && offset != row[3]) row[3] = UINT32_MAX;
        offset = row[3];
        return offset != UINT32_MAX;
      }
      pos = (pos+1) % (2*numSlots);
    }
    return false;
  }
};

inline U analyze(Graph& g, U start, U length, const U* predicates, U num, Context* ctx = nullptr) {
  U returns = UINT32_MAX;
  struct Site { U callee, handler, polarity, relation, depth, indirect; };
  Site sites[64];
  U used = 0;
  auto resolve = [&](U i, U& dest) {
    const int64_t offset = int64_t(start) + 4*int64_t(i) + 4*(int32_t(g.word(i) << 6) >> 6);
    if (offset < 0 || offset + 4 > length) return false;
    dest = U(offset);
    return true;
  };
  if (ctx) ctx->extra = 0;
  // Only an isolated direct tail jump is a transparent thunk.
  if (ctx && !ctx->keys && g.count == 1 && (g.word(0) >> 26) == 5)
    return resolve(0, ctx->extra) && ctx->extra != start ? Forward : 0;
  if (!g.walk()) return 0;
  U flags = 0, indirectCalls = 0;
  for (U i = 0; i < g.count; ++i) {
    if (!g.seen[i]) continue;
    const U w = g.word(i);
    if (normal_return(w)) {
      U forward = 0;
      U local = g.predicate_exit(i, ctx ? &forward : nullptr);
      if (local == Forward) {
        U dest;
        if (!resolve(forward, dest) || dest == start ||
            (returns != UINT32_MAX && ctx->extra != dest)) local = 0;
        else ctx->extra = dest;
      }
      returns &= local;
      continue;
    }
    const bool indirect = !direct(w);
    if (indirect) {
      if (!ctx || ((w & 0xfffffc1fu) != 0xd63f0000u && !is_pauth_blr(w))) continue;
      ++indirectCalls;
    }
    Site s{};
    U end;
    if (!g.guard(i, end, s.polarity) || !resolve(end, s.handler)) continue;
    if (indirect) {
      uint64_t table;
      U slot;
      if (!g.table_call(i, ctx->base + start, table, slot)) continue;
      flags |= Virtual;
      if (ctx->keys && !ctx->lookup(table, slot, s.callee)) continue;
      s.indirect = 1;
    } else if (!resolve(i, s.callee)) continue;
    if (s.handler == start || ((!indirect || ctx->keys) && (s.callee == start || s.callee == s.handler))) continue;
    if (ctx && ctx->keys) {
      if (!ctx->trace(s.callee, s.relation, s.depth) || s.callee == start || s.callee == s.handler) continue;
    } else if (predicates && !contains(predicates, num, s.callee)) continue;
    if (used == 64) return 0;
    sites[used++] = s;
  }
  if (!predicates && (!ctx || !ctx->keys)) {
    if (!ctx) returns &= Predicate;
    return returns | (used >= 2 ? Candidate | flags : 0);
  }
  // REG-CONDITION-FLOW: repeated calls to one predicate, opposite senses
  // and unrelated guarded callees do not establish distinct common checks.
  U best = 0, detail = 0;
  // REG-CALL-WHEN-ALL-SITES (tests/wasm-rtti-xref-pipeline.test.mjs), found in
  // the review of PR #10230. Two CBNZ and one CBZ skip the same BL after CMP +
  // CSET EQ: the handler runs on equality and on inequality. The group below
  // holds only one branch direction, so it said "unequal". Every guarded call
  // of the handler must agree before a condition is reported; 0 is undecided.
  // The same sites give the depth and the RTTI count: a CSET NE + CBZ check
  // through a vtable supports "unequal", but was listed as 0 matched calls.
  auto evidence = [&](U handler) {
    U all = 3, depth = 0, virtualSites = 0;
    for (U k = 0; k < used; ++k) {
      if (sites[k].handler != handler) continue;
      const U r = sites[k].relation;
      // TBNZ/CBNZ skips the handler for a true predicate.
      all &= r != Equal && r != Unequal ? 0 : (r == Equal) != bool(sites[k].polarity) ? 1 : 2;
      if (sites[k].depth > depth) depth = sites[k].depth;
      virtualSites += sites[k].indirect;
    }
    return all | (depth << 2) | (virtualSites << 5);
  };
  for (U i = 0; i < used; ++i) {
    U distinct = 0, total = 0, keys[64];
    for (U j = i; j < used; ++j) {
      if (sites[i].handler != sites[j].handler || sites[i].polarity != sites[j].polarity) continue;
      ++total;
      U k = 0;
      while (k < distinct && keys[k] != sites[j].callee) ++k;
      if (k == distinct) keys[distinct++] = sites[j].callee;
    }
    const U score = (distinct << 16) | total;
    if (distinct >= 2 && score > best) {
      best = score;
      detail = evidence(sites[i].handler) | (indirectCalls << 12);
    } else if (score == best) detail = 0; // ambiguous common group
  }
  if (ctx) ctx->extra = detail;
  return best;
}

// hex_auto_tiny pass 5 emits local summaries. Pass 6 resolves direct calls
// against the sorted predicate starts from all batches. Layout in words:
// keys[num], {text offset, size in bytes, result}[n], concatenated code.
inline HexStatus batch(U* buf, U bytes, U n, U num, U length, U pass) {
  if (!n || n > 4096 || num > bytes/4 || n > (bytes/4-num)/3 ||
      (pass == 5 && num) || (pass == 6 && !num)) return HEX_ERR_INVALID_ARG;
  for (U i = 0; i < num; ++i)
    if ((buf[i]&3) || buf[i] >= length || (i && buf[i-1] >= buf[i])) return HEX_ERR_INVALID_ARG;
  U* rows = buf + num;
  auto* code = reinterpret_cast<const uint8_t*>(rows + 3*n);
  U left = bytes - 4*(num+3*n);
  for (U i = 0; i < n; ++i) {
    U* row = rows + 3*i;
    const U off = row[0], size = row[1];
    if (!size || ((off|size)&3) || size > MaxWords*4 || off > length ||
        size > length-off || size > left) return HEX_ERR_INVALID_ARG;
    Graph g;
    g.code = code;
    g.count = size/4;
    row[2] = analyze(g, off, length, pass == 6 ? buf : nullptr, num);
    code += size;
    left -= size;
  }
  return left ? HEX_ERR_INVALID_ARG : HEX_OK;
}
// Passes 7/8: slot count, key triples, RTTI rows + hash scratch,
// four words per function (offset, size, result, detail), then body bytes.
inline HexStatus deep_batch(U* buf, U bytes, U n, U num, U length, uint64_t base, U pass) {
  if (!bytes || !n || n > 4096 || num > 262144 || base > UINT64_MAX-length ||
      (pass == 7 && (num || buf[0])) || (pass == 8 && !num)) return HEX_ERR_INVALID_ARG;
  const U slots = buf[0];
  if (slots > 131072 || 1 + 3*num + 6*slots + 4*n > bytes/4) return HEX_ERR_INVALID_ARG;
  U* keys = buf+1;
  for (U i = 0; i < num; ++i)
    if ((keys[3*i]&3) || keys[3*i] >= length || (i && keys[3*i-3] >= keys[3*i])) return HEX_ERR_INVALID_ARG;
  U* tables = keys + 3*num;
  Context ctx{num ? keys : nullptr, num, base, tables, tables + 4*slots, slots};
  __builtin_memset(ctx.buckets, 0, 8*slots);
  for (U i = 0; i < slots; ++i) {
    U* r = tables + 4*i;
    U offset = r[3];
    ctx.lookup(r[0] | (uint64_t(r[1])<<32), r[2], offset, i+1);
  }
  U* rows = tables + 6*slots;
  auto* code = reinterpret_cast<const uint8_t*>(rows + 4*n);
  U left = bytes - 4*(1 + 3*num + 6*slots + 4*n);
  for (U i = 0; i < n; ++i) {
    U* row = rows + 4*i;
    const U off = row[0], size = row[1];
    if (!size || ((off|size)&3) || size > MaxWords*4 || off > length ||
        size > length-off || size > left) return HEX_ERR_INVALID_ARG;
    Graph g;
    g.code = code;
    g.count = size/4;
    row[2] = analyze(g, off, length, nullptr, 0, &ctx);
    row[3] = ctx.extra;
    code += size;
    left -= size;
  }
  return left ? HEX_ERR_INVALID_ARG : HEX_OK;
}
} // namespace hex::condition_flow
