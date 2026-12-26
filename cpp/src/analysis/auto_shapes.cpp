#include "hex_abi.hpp"
#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif
namespace {
bool valid(void* p, unsigned bytes) {
  const auto addr = reinterpret_cast<uintptr_t>(p);
  if (!addr || (addr & 7u) || !bytes || bytes > 8388608) return false;
#if defined(HEX_UNIFIED_WASM)
  const auto* a = hex::runtime::shared_scratch_arena();
  const auto base = reinterpret_cast<uintptr_t>(a->base());
  return addr >= base && bytes <= a->used() && addr - base <= a->used() - bytes;
#elif defined(__wasm__)
  return uint64_t(addr) + bytes <= uint64_t(__builtin_wasm_memory_size(0))*65536;
#else
  return true;
#endif
}
// REG-SHAPE-GROUPS (wasm-auto-shapes.test.mjs). A transfer to offset
// 4 on A and one to offset 4 on B need distinct rows, even across pages.
// Group by the complete pair of endpoints, then recover the input order
// inside each receiver. First-occurrence ordinals are stable group IDs.
// The four input columns are identity handles and signed displacement bits.
bool groups(unsigned* p, unsigned n, unsigned direction, bool packed=false) {
  const unsigned* base = p + (direction ? 2*n : 0);
  const unsigned* peer = p + (direction ? 0 : 2*n);
  unsigned* order = p + 4*n;
  unsigned* work = order + (packed ? 3 : 1)*n;
  unsigned* first = work + n;
  unsigned* edge = packed ? order+n : first+n;
  unsigned* ends = edge + n;
  for (unsigned i = 0; i < n; ++i) order[i] = i;
  auto radix = [&](const unsigned* key) {
    for (unsigned shift = 0; shift < 32; shift += 8) {
      unsigned pos[256]{};
      for (unsigned i = 0; i < n; ++i) ++pos[(key[i] >> shift) & 255];
      unsigned j = 0;
      for (auto& count : pos) { const unsigned old = count; count = j; j += old; }
      for (unsigned i = 0; i < n; ++i) {
        const unsigned k = order[i];
        work[pos[(key[k] >> shift) & 255]++] = k;
      }
      auto* tmp = work; work = order; order = tmp;
    }
  };
  radix(peer+n); radix(peer); radix(base+n); radix(base);
  auto same = [n](const unsigned* pair, unsigned i, unsigned j) {
    return pair[i] == pair[j] && pair[n+i] == pair[n+j];
  };
  unsigned group = 0, link = 0;
  for (unsigned i = 0; i < n; ++i) {
    const unsigned k = order[i];
    if (!i || !same(base,k,group)) group = link = k;
    else if (!same(peer,k,link)) link = k;
    first[k] = group;
    edge[k] = link;
  }
  for (unsigned i = 0; i < n; ++i) order[i] = i;
  radix(first);
  unsigned count = 0;
  for (unsigned i = 0; i < n; ++i) {
    const unsigned k = order[i];
    work[k] = i;
    if (i+1 == n || first[k] != first[order[i+1]]) ends[count++] = i+1;
  }
  for (unsigned i = 0; i < n; ++i) edge[i] = work[edge[i]];
  if (packed) __builtin_memset(ends+count,0,(n-count)*4);
  p[(packed ? 7 : 9)*n] = count;
  return true;
}

struct Event { unsigned flags, kind, size, span, address, edge, hits, index; };
struct SiteEvent : Event { unsigned high; };
static_assert(sizeof(SiteEvent) == 9*4);
bool same_site(const Event& a, const Event& b) { return a.address == b.address; }
bool same_site(const SiteEvent& a, const SiteEvent& b) {
  return a.address == b.address && a.high == b.high;
}
struct Fold {
  unsigned end, size, decreases, increases, clamped, cross, scaled, dec_cross, dec_call,
           call, imm, used, used_scaled, used_cross, span, events, big,
           sites[8], inc[8], count, capped, first;
};
static_assert(sizeof(Fold) == 36*4 && sizeof(Event) == 8*4);
template<class E> bool fold(Fold* rows, unsigned n, unsigned m, bool amount) {
  E* const events = reinterpret_cast<E*>(rows+n);
  unsigned start = 0;
  for (unsigned i = 0; i < m; ++i) events[i].hits = 0;
  for (unsigned i = 0; i < n; ++i) {
    Fold& out = rows[i];
    const unsigned end = out.end;
    if (end < start || end > m) return false;
    out = {};
    for (unsigned j = start; j < end; ++j) {
      auto& e = events[j];
      const unsigned f = e.flags;
      if (amount && (e.kind != 1 || !(f&1))) continue;
      if (!out.events) out.first = e.index;
      if (!out.events || (amount && !out.size)) out.size = e.size;
      if (e.span > out.span) out.span = e.span;
      if (e.span >= 128) ++out.big;
      if (out.events < 8) out.sites[out.events] = e.index;
      ++out.events;
      if (e.kind == 1) {
        if (e.edge < start || e.edge >= end) return false;
        ++events[e.edge].hits;
      }
      if (amount) {
        ++out.used;
        if (f&16) ++out.used_scaled;
        if (f&8) ++out.used_cross;
        continue;
      }
      if (f&1) ++out.decreases;
      if (f&2) ++out.increases;
      if (f&4) ++out.clamped;
      if (f&8) { ++out.cross; if (f&1) ++out.dec_cross; }
      if (f&16) ++out.scaled;
      if (e.kind == 3) { ++out.call; if (f&1) ++out.dec_call; }
      if (e.kind == 2) ++out.imm;
      if ((f&2) && !(f&8)) {
        bool seen = false;
        for (unsigned k = 0; k < out.count; ++k) if (same_site(events[out.inc[k]],e)) seen = true;
        if (!seen) {
          if (out.count == 8) out.capped = 1;
          else out.inc[out.count++] = j;
        }
      }
    }
    for (unsigned k = 0; k < out.count; ++k) out.inc[k] = events[out.inc[k]].index;
    start = end;
  }
  return start == m;
}

double min(double a,double b) { return a < b ? a : b; }
double max(double a,double b) { return a > b ? a : b; }
double fraction(double n, double total) { return min(1,n/total); }
struct Shape {
  double offset,size,known,dec,inc,clamp,cross,dec_cross,dec_call,used,scaled,used_cross,
         big,events,peer,edge_end,bucket;
  double res,dmg,role,res_max,dmg_max,against,score,container,primary,pure,selected;
  double first_role,conflict,max_res,max_dmg,best,members,rank,damage_rank;
  bool eligible() const { return !container && (!size || size == 4 || size == 2); }
  double penalty() const { return known ? 1 : 0.25; }
  double resource() const {
    if (!dec || !eligible()) return 0;
    double s = fraction(dec,6)*0.4 + fraction(inc,4)*0.25 + fraction(clamp,max(1,dec))*0.2 + fraction(cross,3)*0.15;
    if (big/(events ? events : 1) >= 0.5) s += 0.1;
    return min(1,s)*penalty();
  }
  double damage(const Shape& other) const {
    if (!used || !eligible()) return 0;
    double s = fraction(used,4)*0.45 + fraction(used_cross,3)*0.25 +
               fraction(scaled,3)*0.15 + fraction(against,3)*0.25;
    if (dec+inc+other.dec+other.inc > used) s *= 0.3;
    return min(1,s)*penalty();
  }
};
static_assert(sizeof(Shape) == 36*8);
bool idx(double v, unsigned n) { return v >= 0 && v <= n && v == __builtin_floor(v); }
// REG-SHAPE-JOINS (wasm-auto-shapes.test.mjs). Two object identities
// can share an offset. Keep the first evidence bucket, the last row of
// each exact endpoint key and the original edge order independently.
// Input: key, target, amount, role, offset token per row, then edge keys.
// Scratch: up to 3*n+m key slots and n buckets, all 1-based references.
bool join_keys(unsigned* p,unsigned n,unsigned m) {
  auto* edges=p+5*n;
  auto* keys=edges+m;
  const unsigned bound=3*n+m;
  auto* buckets=keys+bound;
  __builtin_memset(keys,0,4*(bound+n));
  for(unsigned i=0;i<n;++i) {
    auto* row=p+5*i;
    if(row[0]>=bound || row[1]>=bound || row[2]>=bound || row[3]>1 || row[4]>=n) return false;
    keys[row[0]]=i+1;
    if(!buckets[row[4]]) buckets[row[4]]=i+1;
  }
  for(unsigned i=0;i<n;++i) {
    auto* row=p+5*i;
    row[0]=keys[row[row[3]?2:1]];
    row[1]=buckets[row[4]]-1;
  }
  for(unsigned i=0;i<m;++i) {
    if(edges[i]>=bound) return false;
    edges[i]=keys[edges[i]];
  }
  return true;
}
// REG-SHAPE-FUSED (tests/wasm-auto-shapes.test.mjs). Do not round-trip
// the join table through JS. The first 17 doubles of each Shape and the
// hit column precede the key plan. Even including join_keys scratch this
// uses only 172*n+16*m bytes, within the original rating budget.
bool expand_shapes(Shape* rows,unsigned n,unsigned m) {
  auto* compact=reinterpret_cast<double*>(rows);
  auto* counts=compact+17*n;
  auto* plan=reinterpret_cast<unsigned*>(counts+m);
  if (!join_keys(plan,n,m)) return false;
  for (unsigned i=0;i<n;++i) {
    compact[17*i+14]=plan[5*i];
    compact[17*i+16]=plan[5*i+1];
  }
  // Move rightmost columns first. Sources can overlap their destinations.
  auto* hits=reinterpret_cast<double*>(rows+n);
  __builtin_memmove(hits+m,plan+5*n,4*m);
  __builtin_memmove(hits,counts,8*m);
  for (unsigned i=n;i--;) {
    __builtin_memmove(rows+i,compact+17*i,17*8);
    __builtin_memset(&rows[i].res,0,19*8);
  }
  return true;
}
bool rate(Shape* r,unsigned n,unsigned m,bool project,const unsigned* indexes=nullptr) {
  auto* edge = reinterpret_cast<double*>(r+n);
  const Shape empty{};
  unsigned end = 0;
  for (unsigned i = 0; i < n; ++i) {
    auto& s = r[i];
    if (!idx(s.peer,n) || !idx(s.edge_end,m) || s.edge_end < end || !idx(s.bucket,n-1)) return false;
    end = unsigned(s.edge_end);
    s.container = s.offset < 32 && s.big/(s.events ? s.events : 1) < 0.25;
    s.primary = s.dec_cross > 0 || s.dec_call > 0;
    s.pure = s.clamp && s.dec >= 2 && !s.inc;
    s.res = s.resource();
    s.members = s.max_res = s.max_dmg = s.first_role = s.conflict = s.selected = 0;
    s.rank = s.damage_rank = 0;
  }
  if (end != m) return false;
  unsigned best[24], count = 0;
  for (unsigned pass = 0; pass < 2; ++pass) {
    unsigned j = 0;
    for (unsigned i = 0; i < n; ++i) {
      auto& s = r[i];
      s.against = 0;
      for (; j < s.edge_end; ++j) {
        const double index = indexes ? indexes[j] : edge[2*j];
        if (!idx(index,n)) return false;
        if (!index) continue;
        const auto& target = r[unsigned(index)-1];
        if (pass ? target.selected : target.res) s.against += edge[indexes ? j : 2*j+1];
      }
      const auto& peer = s.peer ? r[unsigned(s.peer)-1] : empty;
      const double damage = s.damage(peer);
      if (pass) s.score = s.role == 2 ? damage : 0;
      else s.dmg = damage;
    }
    if (pass) break;
    for (unsigned i = 0; i < n; ++i) {
      auto& s = r[i];
      const auto& peer = s.peer ? r[unsigned(s.peer)-1] : empty;
      s.res_max = max(s.res,peer.res);
      s.dmg_max = max(s.dmg,peer.dmg);
      s.role = !(s.res_max || s.dmg_max) ? 0 : s.res_max >= 1.25*s.dmg_max ? 1 :
               s.dmg_max >= 1.25*s.res_max ? 2 : 3;
      auto& b = r[unsigned(s.bucket)];
      if (!b.members || s.events > r[unsigned(b.best)].events) b.best = i;
      ++b.members;
      b.max_res = max(b.max_res,s.res_max);
      b.max_dmg = max(b.max_dmg,s.dmg_max);
      if (s.role && b.first_role && b.first_role != s.role) b.conflict = 1;
      if (s.role) b.first_role = s.role;
      if (s.role != 1 || !s.res) continue;
      unsigned at = count;
      while (at) {
        const auto& prev = r[best[at-1]];
        if (prev.res_max > s.res_max || (prev.res_max == s.res_max && prev.dec+prev.inc >= s.dec+s.inc)) break;
        if (at < 24) best[at] = best[at-1];
        --at;
      }
      if (at < 24) {
        best[at] = i;
        if (count < 24) ++count;
      }
    }
    for (unsigned i = 0; i < count; ++i) r[best[i]].selected = i+1;
  }
  bool primary = false;
  for (unsigned i = 0; i < count; ++i) if (r[best[i]].primary) primary = true;
  unsigned damage[64], used = 0;
  for (unsigned i = 0; i < n; ++i) {
    auto& s = r[i];
    const bool drain = primary ? s.primary : s.pure;
    // Seed mask: drain, cooldown, self, all, damage. Evidence
    // also applies to valid offsets outside the top-24 seed list.
    s.rank = (drain ? 1 : 0) | (s.clamp && s.dec ? 2 : 0) | (!s.cross ? 4 : 0) | 8;
    if (!s.score) continue;
    unsigned at = used;
    while (at) {
      const auto& prev = r[damage[at-1]];
      if (prev.score > s.score || (prev.score == s.score && prev.used >= s.used)) break;
      if (at < 64) damage[at] = damage[at-1];
      --at;
    }
    if (at < 64) { damage[at] = i; if (used < 64) ++used; }
  }
  for (unsigned i = 0; i < used; ++i) r[damage[i]].damage_rank = i+1;
  for (unsigned i = 0; i < n; ++i) {
    auto& s = r[i];
    const auto& b = r[unsigned(s.bucket)];
    const unsigned peer = s.peer ? unsigned(s.peer)-1 : i;
    const unsigned res = !s.dec && r[peer].dec ? peer : i;
    const unsigned dmg = !s.used && r[peer].used ? peer : i;
    s.against = res;
    s.edge_end = dmg;
    s.primary = b.best == i;
    s.pure = b.conflict || b.first_role == 3;
    s.known = b.members > 1;
    s.dec_call = s.role == 1 ? unsigned(r[res].rank)&7u : 0;
    s.dec_cross = s.role == 2 && r[dmg].score;
  }
  // Reuse consumed input columns as a per-goal evidence table. Keep
  // admission separate from evidence: item seeds are unrestricted but
  // their supporting observation must be a self-resource.
  enum Hint { None, Container, Conflict, Damage, Drain, Self };
  for (unsigned i=0;i<n;++i) {
    auto& s=r[i];
    const unsigned common=s.container ? Container : s.pure ? Conflict : None;
    const unsigned mask=unsigned(s.dec_call);
    s.offset=common;
    s.size=common ? common : (mask & 1) ? Drain : None;
    s.dec=common ? common : (mask & 2) ? Self : None;
    s.inc=common ? common : (mask & 4) ? Self : None;
    s.clamp=common ? common : s.dec_cross ? Damage : None;
  }
  // Reuse consumed measurements for one-based output positions.
  if (project) {
    unsigned drain=0,cooldown=0,self=0;
    for (unsigned i=0;i<count;++i) {
      auto& s=r[best[i]];
      const auto mask=unsigned(s.rank);
      s.cross=(mask&1) ? ++drain : 0;
      s.dec_cross=(mask&2) ? ++cooldown : 0;
      s.dec_call=(mask&4) ? ++self : 0;
    }
  }
  return true;
}
} // namespace
extern "C" HEX_WASM_EXPORT("hex_auto_shapes")
HexStatus hex_auto_shapes(void* ptr,uint32_t bytes,uint32_t cmd,uint32_t n,uint32_t m) {
  if (!valid(ptr,bytes) || !n || m > 200000) return HEX_ERR_INVALID_ARG;
  if (cmd == 3 && n == 1 && !m && bytes == 8*sizeof(uint32_t)) {
    // Transport flags: missing, cancelled, capped, unsupported, partial
    // scan, partial worker coverage. Only complete scans are reusable.
    auto* flags = static_cast<uint32_t*>(ptr);
    flags[6] = !(flags[0] || flags[1] || flags[2] || flags[3] || flags[4] || flags[5]);
    flags[7] = flags[3] ? 1 : flags[2] ? 2 : flags[1] ? 3 : 0;
    return HEX_OK;
  }
  if (cmd <= 1 && n <= 4096 && bytes == n*sizeof(Fold)+m*sizeof(Event))
    return fold<Event>(static_cast<Fold*>(ptr),n,m,cmd) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if (cmd == 4 && n <= 200000 && m <= 1 && bytes == (9*n+1)*4)
    return groups(static_cast<unsigned*>(ptr),n,m) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if ((cmd == 5 || cmd == 6) && n <= 4096 && bytes == n*sizeof(Fold)+m*sizeof(SiteEvent))
    return fold<SiteEvent>(static_cast<Fold*>(ptr),n,m,cmd==6) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if (cmd == 10 && n <= 200000 && m <= 1 && bytes == (9*n+1)*4)
    return groups(static_cast<unsigned*>(ptr),n,m,true) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if ((cmd == 11 || cmd == 12) && n <= 4096 && bytes == n*sizeof(Fold)+m*sizeof(SiteEvent)) {
    // Input has one end per row. Expand backwards to avoid clobbering
    // the next end. Only the hit column of the events is output.
    auto* rows=static_cast<Fold*>(ptr);
    auto* words=static_cast<unsigned*>(ptr);
    auto* events=reinterpret_cast<SiteEvent*>(rows+n);
    __builtin_memmove(events,words+n,m*sizeof(SiteEvent));
    for (unsigned i=n;i--;) rows[i].end=words[i];
    if (!fold<SiteEvent>(rows,n,m,cmd==12)) return HEX_ERR_INVALID_ARG;
    for (unsigned i=0;i<m;++i) words[36*n+i]=events[i].hits;
    return HEX_OK;
  }
  if (cmd == 9 && n <= 29000 && bytes == n*sizeof(Shape)+m*16) {
    auto* rows=static_cast<Shape*>(ptr);
    auto* indexes=reinterpret_cast<unsigned*>(reinterpret_cast<double*>(rows+n)+m);
    return expand_shapes(rows,n,m) && rate(rows,n,m,true,indexes) ? HEX_OK : HEX_ERR_INVALID_ARG;
  }
  if (cmd == 7 && n <= 29000 && bytes == 4*(9*n+2*m))
    return join_keys(static_cast<unsigned*>(ptr),n,m) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if ((cmd == 2 || cmd == 8) && n <= 29000 && bytes == n*sizeof(Shape)+m*16)
    return rate(static_cast<Shape*>(ptr),n,m,cmd==8) ? HEX_OK : HEX_ERR_INVALID_ARG;
  return HEX_ERR_INVALID_ARG;
}
