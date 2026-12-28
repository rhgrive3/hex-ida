#pragma once
#include "arm64_insn_bits.hpp"

namespace hex::condition_flow {
using U = uint32_t;
using namespace hex::arm64;
constexpr U MaxWords = 1024;
constexpr U Predicate = 1, Candidate = 2;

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
  bool predicate_exit(U i) const {
    for (U back = 0; i && back < 12 && !target[i]; ++back) {
      const U w = word(--i);
      if (!seen[i]) break;
      if ((w & 0xffff0fffu) == 0x1a9f07e0u && ((w >> 12) & 15) < 14) return true;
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

inline U analyze(Graph& g, U start, U length, const U* predicates, U num) {
  if (!g.walk()) return 0;
  bool boolean = true;
  struct Site { U callee, handler, polarity; };
  Site sites[64];
  U used = 0;
  auto resolve = [&](U i, U& dest) {
    const int64_t offset = int64_t(start) + 4*int64_t(i) + 4*(int32_t(g.word(i) << 6) >> 6);
    if (offset < 0 || offset + 4 > length) return false;
    dest = U(offset);
    return true;
  };
  for (U i = 0; i < g.count; ++i) {
    if (!g.seen[i]) continue;
    const U w = g.word(i);
    if (normal_return(w)) boolean &= g.predicate_exit(i);
    if (!direct(w)) continue;
    Site s;
    U end;
    if (!g.guard(i, end, s.polarity) || !resolve(i, s.callee) || !resolve(end, s.handler)
        || s.callee == start || s.handler == start || s.callee == s.handler) continue;
    if (predicates && !contains(predicates, num, s.callee)) continue;
    if (used == 64) return 0;
    sites[used++] = s;
  }
  if (!predicates) return (boolean ? Predicate : 0) | (used >= 2 ? Candidate : 0);
  // REG-CONDITION-FLOW: repeated calls to one predicate, opposite senses
  // and unrelated guarded callees do not establish distinct common checks.
  U best = 0;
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
    if (distinct >= 2 && score > best) best = score;
  }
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
} // namespace hex::condition_flow
