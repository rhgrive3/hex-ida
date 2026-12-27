#include "auto_kind_counts.hpp"
#include "auto_math.hpp"
#include "../targets/arm64_decode.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {
using U = uint32_t;
using V = uint64_t;

template <class T, class Before>
void sort(T* rows, T* temp, U n, Before before) {
  auto* const result = rows;
  for (U width = 1; width < n; width *= 2) {
    for (U offset = 0; offset < n; offset += 2 * width) {
      U i = offset, mid = i + width < n ? i + width : n;
      U j = mid, end = i + 2 * width < n ? i + 2 * width : n;
      for (U k = offset; k < end; ++k)
        temp[k] = j == end || (i < mid && !before(rows[j],rows[i])) ? rows[i++] : rows[j++];
    }
    auto* src = rows;
    rows = temp;
    temp = src;
  }
  if (rows != result) for (U i = 0; i < n; ++i) result[i] = rows[i];
}

// A stable external sort for layouts and graph results. Terminating each
// merge window when one input runs dry keeps unread keys in the next window.
struct Row {
  V va;
  U group, offset, index, attributes;
  double value;
};
static_assert(sizeof(Row) == 32);
bool rank(U* ptr, U words, U n, U split, U flags) {
  if (words < 2 || n > (words - 2) / 16 || split > n) return false;
  auto* rows = reinterpret_cast<Row*>(ptr + 2);
  auto* temp = rows + n;
  // Reference rows hold an optional owner and a site. A site with no
  // owner has its own namespace, even if a real function starts there.
  if (flags==32) for (U i=0;i<n;++i) {
    auto& r=rows[i];
    if (r.group>1) return false;
    if (r.group) r.va=__builtin_bit_cast(V,r.value);
  }
  const auto before = [flags](const Row& x, const Row& y) {
    if (flags & (8|16|32|64)) {
      if (x.group!=y.group) return x.group<y.group;
      if (x.va!=y.va) return x.va<y.va;
      if (flags&16) {
        if (x.offset!=y.offset) return x.offset<y.offset;
        const V a=__builtin_bit_cast(V,x.value), b=__builtin_bit_cast(V,y.value);
        if (a!=b) return a<b;
      }
      return !(flags&(32|64)) && x.attributes<y.attributes;
    }
    if (flags & 2) {
      if (x.value != y.value) return x.value > y.value;
      if (x.group != y.group) return x.group > y.group;
    } else if (flags & 4) {
      if (x.group != y.group) return x.group < y.group;
      if (x.offset != y.offset) return x.offset < y.offset;
    }
    return x.va < y.va;
  };
  if (!(flags & 1)) sort(rows,temp,n,before);
  else {
    U i = 0, j = split;
    while (i < split && j < n) {
      const U out = i + j - split;
      temp[out] = before(rows[j],rows[i]) ? rows[j++] : rows[i++];
    }
    ptr[0] = i; ptr[1] = j - split;
  }
  return true;
}

// REG-REF-ORDINAL (wasm-auto-structure.test.mjs). Sorted position
// 16383 can be the first encounter of original row 65558. Validate its
// ordinal against the whole input, never against the sorted page origin.
// Emit one update per run, including a partial run at the end of a page.
struct ReferenceRun { U ordinal, count, start; };
bool referenceGroups(U* p,U words,U n,U first,U total) {
  if (!n || n>65535 || words!=8ull+8ull*n || first>total || n>total-first ||
      p[3]>first || (p[3] && (p[4]>=total || p[5]!=first-p[3]))) return false;
  auto& key=*reinterpret_cast<V*>(p);
  auto* rows=reinterpret_cast<const Row*>(p+8);
  U used=0;
  for (U i=0;i<n;++i) {
    const auto& r=rows[i];
    if (r.index>=total || r.group>1) return false;
    if (!p[3] || key!=r.va || p[2]!=r.group) {
      key=r.va;
      p[2]=r.group;
      p[3]=0;
      p[4]=r.index;
      p[5]=first+i;
    }
    ++p[3];
    if (i+1==n || rows[i+1].va!=key || rows[i+1].group!=p[2]) {
      const ReferenceRun run{p[4],p[3],p[5]};
      __builtin_memcpy(p+8+3*used++,&run,sizeof(run));
    }
  }
  p[6]=used;
  return true;
}

// REG-REF-SITES. Compact in encounter order, retaining only the selected
// groups with their total counts and the first sixteen sample handles.
bool admitReferences(U* p,U words,U n,U limit,U samples) {
  if (n>65536 || words!=2ull+3ull*n || p[0]>limit || samples>1) return false;
  auto* rows=reinterpret_cast<ReferenceRun*>(p+2);
  U used=0;
  for (U i=0;i<n;++i) if (rows[i].count) {
    if (p[0]==limit) { p[1]=1; break; }
    const U count=rows[i].count;
    const U length=!samples || count<2 ? 0 : count>16 ? 16 : count;
    rows[used++]={length,count,rows[i].start};
    ++p[0];
  }
  return true;
}

// REG-AUTO-EDGE (wasm-auto-structure.test.mjs). The first record
// supplies the evidence. A later record can lower the displayed site
// without changing that evidence or the order of equal keys.
bool foldEdges(U* p,U words,U n,U carry,U last) {
  if (words!=2ull+8ull*n || carry>1 || last>1 || n<=carry) return false;
  auto* rows=reinterpret_cast<Row*>(p+2);
  U count=carry;
  for (U i=carry;i<n;++i) {
    auto row=rows[i];
    if (count) {
      auto& prev=rows[count-1];
      if (prev.va==row.va && prev.group==row.group && prev.attributes==row.attributes) {
        if (!row.offset && ((prev.offset>>31) || __builtin_bit_cast(V,row.value)<__builtin_bit_cast(V,prev.value))) {
          prev.value=row.value;
          prev.offset&=0x7fffffffu;
        }
        ++prev.offset;
        continue;
      }
    }
    row.offset=(row.offset<<31)|1;
    rows[count++]=row;
  }
  p[0]=count-!last;
  return true;
}

struct Word { U start, length, index; };
struct WordLess {
  const uint16_t* data;
  bool operator()(const Word& a, const Word& b) const {
    for (U i = 0; i < a.length && i < b.length; ++i) {
      auto first = data[a.start + i], second = data[b.start + i];
      if (first != second) return first < second;
    }
    return a.length < b.length;
  }
};
bool lexical(U* ptr, U words, U n, U length) {
  if (n > words / 6 || length > (words - 6 * n) * 2) return false;
  auto* rows = reinterpret_cast<Word*>(ptr);
  auto* data = reinterpret_cast<const uint16_t*>(ptr + 6 * n);
  for (U i = 0; i < n; ++i) {
    auto& r = rows[i];
    if (r.start > length || r.length > length - r.start) return false;
    r.index = i;
  }
  sort(rows,rows+n,n,WordLess{data});
  return true;
}

// REG-STRUCTURE-GROUPS (wasm-auto-structure.test.mjs). A descending
// boundary [2,1] must fail before computing a negative subrange size.
// Empty groups are valid and keep their original position.
bool groupEnds(const U* ends, U m, U n) {
  if (!m || ends[m-1] != n) return false;
  for (U i=1; i<m; ++i) if (ends[i]<ends[i-1]) return false;
  return true;
}

// REG-HUB-SAMPLES (wasm-auto-structure.test.mjs). A page of identical
// references must not displace any smaller, distinct anchor on a later page.
bool addressGroups(U* p,U words,U n,U m,U limit) {
  if ((limit && limit!=4) || words != 4ull*n + m + (m&1) || !groupEnds(p,m,n)) return false;
  auto* rows = reinterpret_cast<V*>(p+m+(m&1));
  U first=0,count=0;
  for (U i=0; i<m; ++i) {
    const U end=p[i], base=count;
    sort(rows+first,rows+n,end-first,[](V a,V b){return a<b;});
    if (limit) {
      for (U j=first; j<end && count-base<limit; ++j)
        if (count==base || rows[count-1]!=rows[j]) rows[count++]=rows[j];
      p[i]=count;
    }
    first=end;
  }
  return true;
}

// [group ends, word lengths, UTF-16 data, two Word workspaces].
// Return group ends and original ordinals only. As in auto_tree.19,
// unique runs discard empty names, including at the start of each group.
bool wordGroups(U* p,U words,U n,U m,U unique) {
  if ((unique>1 && unique!=4) || 7ull*n + m > words || !groupEnds(p,m,n)) return false;
  auto* ids=p+m;
  const auto* data=reinterpret_cast<const uint16_t*>(ids+n);
  const U units=(words-m-7*n)*2;
  auto* rows=reinterpret_cast<Word*>(p+words-6*n);
  U used=0;
  for (U i=0; i<n; ++i) {
    if (ids[i]>units-used) return false;
    rows[i]={used,ids[i],i};
    used+=ids[i];
  }
  if (units-used>1) return false;
  const WordLess less{data};
  U first=0,count=0;
  for (U i=0; i<m; ++i) {
    const U end=p[i], base=count;
    sort(rows+first,rows+n,end-first,less);
    for (U j=first; j<end && (unique!=4 || count-base<4); ++j)
      if (!unique || (rows[j].length && (j==first || less(rows[j-1],rows[j]))))
        ids[count++]=rows[j].index;
    first=end;
    p[i]=count;
  }
  return true;
}

struct Range { V lo, hi; };
struct Site { V offset, owner; U found, reserved; };
U rangeAt(const Range* table,U ranges,V base,V offset) {
  const V va = base + offset;
  // REG-AUTO-RANGE: an offset past UINT64_MAX must not wrap into
  // a low-VA method. Within a gap, the nearest start is insufficient.
  if (va < base || !ranges || va < table[0].lo) return 0;
  U lo = 0, hi = ranges;
  while (lo < hi) {
    const U mid = (lo + hi) >> 1;
    if (table[mid].lo <= va) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// REG-SITE-RESIDENT. Keep the table in private scratch between chunks.
// A hit needs only the one-based range ordinal, zero means no match.
bool siteOrdinals(U* ptr,U words,U n,U ranges) {
  if (!n || !ranges || n>32768 || ranges>196608 || words!=4ull*ranges+2+2ull*n) return false;
  const auto* table=reinterpret_cast<const Range*>(ptr);
  auto* out=ptr+4*ranges+2;
  const auto* offsets=reinterpret_cast<const V*>(out);
  const V base=*reinterpret_cast<const V*>(ptr+4*ranges);
  for (U i=0;i<n;++i) {
    const V off=offsets[i];
    U index=rangeAt(table,ranges,base,off);
    if (index && table[index-1].hi && base+off>=table[index-1].hi) index=0;
    __builtin_memcpy(out+i,&index,sizeof(index));
  }
  return true;
}
bool ownership(U* ptr, U words, U n, U ranges, U first) {
  if (first>UINT32_MAX-ranges) return false;
  if (words < 2 || ranges > (words - 2) / 4 || n > (words - 2 - ranges * 4) / 6) return false;
  const V base = *reinterpret_cast<V*>(ptr);
  auto* sites = reinterpret_cast<Site*>(ptr + 2);
  const auto* table = reinterpret_cast<Range*>(sites + n);
  for (U i = 0; i < n; ++i) {
    auto& r = sites[i];
    const U lo=rangeAt(table,ranges,base,r.offset);
    if (!lo) continue;
    const V va=base+r.offset;
    const auto& f = table[lo - 1];
    r.found = !f.hi || va < f.hi;
    r.owner = f.lo;
    r.reserved = first+lo;
  }
  return true;
}

struct Bound { V start, end, span, next; };
bool bounds(U* ptr, U words, U n) {
  if (words < 2 || n > (words - 2) / 8) return false;
  const V last = *reinterpret_cast<V*>(ptr);
  auto* rows = reinterpret_cast<Bound*>(ptr + 2);
  for (U i = 0; i < n; ++i) {
    auto& r = rows[i];
    if (r.end > r.start) continue;
    if (r.span) r.end = r.start + r.span;
    else if (r.next > r.start) r.end = r.next;
    else r.end = last > r.start ? last : r.start + 0x10000;
    if (r.end <= r.start) r.end = 0;
  }
  return true;
}

struct ClassPolicy {
  double requested;
  U partial, total, processed, truncated;
};
bool policy(U* ptr, U words) {
  if (words < 6) return false;
  auto& p = *reinterpret_cast<ClassPolicy*>(ptr);
  const auto cap = __builtin_isfinite(p.requested) && p.requested >= 0 ? __builtin_floor(p.requested) : 20000;
  p.truncated = p.total > cap;
  p.processed = p.truncated ? U(cap) : p.total;
  p.partial = p.truncated || p.partial;
  return true;
}

// Each row carries a class id and the primary-owner link when the
// producer knows one. Only accepted rows advance the unique-method count.
bool methods(U* ptr, U words, U n, U classes) {
  if (classes > words || n > (words - classes) / 5) return false;
  for (U i = 0; i < n; ++i) {
    U* m = ptr + classes + i*4;
    const auto owner = m[0];
    if (m[3] >= n) return false;
    auto& seen = ptr[classes + n * 4 + m[3]];
    const bool valid = !seen && owner && owner <= classes && !(m[2] & 3) && (!m[1] || m[1] == owner);
    m[3] = valid;
    if (valid) { ++ptr[owner - 1]; seen = 1; }
  }
  return true;
}

// REG-AUTO-FIELD. The first eligible method wins for a given identity.
// A packed primary-owner provider keys by address alone (group=0).
// General providers permit the same address in distinct classes.
bool methodStream(U* p,U words,U n,U classes) {
  if (!n || n>16384 || classes>words || words!=4+((classes+1)&~1u)+8*n || p[3]>1) return false;
  auto& key=*reinterpret_cast<V*>(p);
  auto* rows=reinterpret_cast<const Row*>(p+4+((classes+1)&~1u));
  U* accepted=p+4+((classes+1)&~1u);
  for (U i=0;i<n;++i) {
    auto& r=rows[i];
    if (key!=r.va || p[2]!=r.group) {
      key=r.va; p[2]=r.group; p[3]=0;
    }
    const U owner=r.attributes;
    const bool valid=!p[3] && owner && owner<=classes && !r.offset && (!r.value || r.value==owner);
    if (valid) {
      p[3]=1;
      ++p[3+owner];
    }
    accepted[i]=valid ? owner : 0;
  }
  return true;
}

// REG-FIELD-RAW (wasm-auto-structure.test.mjs). A shared method has
// one observation and a run of owner IDs. Validate before narrowing or
// expanding it: 2^64 must not alias offset zero, and a malformed explicit
// offset must not fall through to a valid displacement.
struct Access {
  V va;
  double offset, disp, width;
  U hint, end;
  uint8_t flags, length, kind[10];
  U pad;
};
static_assert(sizeof(Access)==56);
bool fieldPage(U* p,U words,U n,U owners,U floatHint) {
  if (!n || n>owners || owners>32768) return false;
  const U input=14*n+owners;
  if (words!=2+8*owners+(input>8*owners ? input : 8*owners)) return false;
  auto* rows=reinterpret_cast<Row*>(p+2);
  const auto* records=reinterpret_cast<const Access*>(rows+owners);
  const auto* ids=reinterpret_cast<const U*>(records+n);
  U first=0,used=0;
  for (U i=0;i<n;++i) {
    const auto& r=records[i];
    if (r.end<=first || r.end>owners || r.flags>15) return false;
    const bool rmw=r.flags&1;
    const double offset=(rmw ? (r.flags&8)!=0 : (r.flags&4)==0) ? r.disp : r.offset;
    if (offset>=0 && offset<=0x10000000 && __builtin_floor(offset)==offset) {
      auto matches=[&](const char* text) {
        U j=0;
        for (;text[j];++j) {
          const U c=r.kind[j];
          if ((c>='A' && c<='Z' ? c+32 : c)!=U(text[j])) return false;
        }
        return r.length==j;
      };
      const U kind=rmw || matches("rmw") || matches("readwrite") || matches("read_write")
          ? 3 : (matches("write") || matches("store")) ? 1 : 0;
      const U hint=rmw && (r.flags&2) ? floatHint : r.hint;
      for (U j=first;j<r.end;++j)
        rows[used++]={r.va,ids[j],U(offset),hint,kind,r.width};
    }
    first=r.end;
  }
  p[0]=used;
  return first==owners && rank(p,words,used,0,4);
}

struct Field {
  U owner, offset, width, reads, writes, hint, confidence, n;
  V methods[8];
};
static_assert(sizeof(Field) == 96);
struct Accumulator {
  Field field;
  U visits, width_votes, hint_votes, total, owner_count, last_owner;
  U width[1025], pad;
};
static_assert(sizeof(Accumulator) == 1056*4);
bool fields(U* ptr, U words, U n, U hints, U last) {
  const U start = 1056 + ((hints + 1) & ~1u);
  if (hints > words || words < start + 24 || n > (words - start - 24) / 32) return false;
  auto& s = *reinterpret_cast<Accumulator*>(ptr);
  auto* votes = ptr + 1056;
  auto* rows = reinterpret_cast<const Row*>(ptr + start);
  auto* result = reinterpret_cast<Field*>(ptr + start + n*8);
  auto& f = s.field;
  if (f.n > 8) return false;
  U used = 0;
  auto flush = [&]() {
    if (!s.visits) return;
    f.confidence = f.n >= 2 ? 2 : s.visits >= 2 ? 1 : 0;
    result[used++] = f;
    ++s.total;
    if (s.last_owner != f.owner) { ++s.owner_count; s.last_owner = f.owner; }
    f = {};
    s.visits = s.width_votes = s.hint_votes = 0;
    for (auto& v : s.width) v = 0;
    for (U i = 0; i < hints; ++i) votes[i] = 0;
  };
  for (U i = 0; i < n; ++i) {
    const auto& r = rows[i];
    if (!r.group || r.offset > 0x10000000u) continue;
    if (r.group != f.owner || r.offset != f.offset) flush();
    f.owner = r.group; f.offset = r.offset;
    if (f.n < 8 && (!f.n || f.methods[f.n - 1] != r.va)) f.methods[f.n++] = r.va;
    const U kind = r.attributes;
    if (kind != 1 && kind != 2) ++f.reads;
    if (kind >= 1) ++f.writes;
    ++s.visits;
    // REG-AUTO-FIELD: repeated observations of a single method raise
    // confidence only to medium. Width ties prefer larger, hint ties
    // prefer the smaller UTF-16 ordinal, independent of input order.
    if (r.value > 0 && r.value <= 1024 && __builtin_floor(r.value) == r.value) {
      const U w = U(r.value), count = ++s.width[w];
      if (count > s.width_votes || (count == s.width_votes && w > f.width)) {
        f.width = w; s.width_votes = count;
      }
    }
    if (r.index) {
      if (r.index > hints) return false;
      const U count = ++votes[r.index - 1];
      if (count > s.hint_votes || (count == s.hint_votes && r.index < f.hint)) {
        f.hint = r.index; s.hint_votes = count;
      }
    }
  }
  if (last) flush();
  s.pad = used;
  return true;
}

struct Settings {
  double absolute, ratio, total, max_clusters, max_members, max_helpers, minimum;
  U threshold, member_limit, helper_limit, cluster_limit, take, dropped;
};
static_assert(sizeof(Settings) == 20*4);
bool settings(U* ptr, U words, U count) {
  if (words < 20) return false;
  auto& s = *reinterpret_cast<Settings*>(ptr);
  double cap = __builtin_isfinite(s.absolute) && s.absolute > 0 ? __builtin_floor(s.absolute) : 500;
  const double floor = cap < 21 ? cap : 21;
  if (s.total > 0 && __builtin_isfinite(s.ratio) && s.ratio > 0) {
    const double relative = __builtin_floor(s.ratio * s.total);
    if (relative < cap) cap = relative < floor ? floor : relative;
  }
  s.threshold = cap > 0xffffffff ? 0xffffffff : U(cap);
  s.cluster_limit = s.max_clusters > 0 && s.max_clusters <= 9007199254740991. &&
      __builtin_floor(s.max_clusters) == s.max_clusters
      ? (s.max_clusters > 0xffffffff ? 0xffffffff : U(s.max_clusters)) : 24;
  s.member_limit = !(s.max_members > 0) ? 0 : s.max_members > 1640 ? 1640 : U(__builtin_ceil(s.max_members));
  s.helper_limit = !(s.max_helpers > 0) ? 0 : s.max_helpers > 65536 ? 65536 : U(s.max_helpers);
  s.take = s.cluster_limit < count ? s.cluster_limit : count;
  s.dropped = count - s.take;
  return true;
}

struct Target { V raw, clean; U exact, lookup; };
bool targets(U* ptr, U words, U n) {
  if (n > words / 6) return false;
  auto* rows = reinterpret_cast<Target*>(ptr);
  for (U i = 0; i < n; ++i) {
    auto& r = rows[i];
    r.lookup = r.exact ? 1 : r.raw & 1 ? 2 : 0;
    r.clean = r.lookup == 2 ? r.raw & ~V(1) : r.raw;
  }
  return true;
}

struct Hub {
  V va, source, start, end;
  U owner, callers, callees, status;
};
bool hubs(U* ptr, U words, U n) {
  if (words < 20 || n > (words - 20) / 12) return false;
  auto& s = *reinterpret_cast<Settings*>(ptr);
  auto* rows = reinterpret_cast<Hub*>(ptr + 20);
  for (U i = 0; i < n; ++i) {
    auto& h = rows[i];
    if (!h.owner || h.source == h.va) h.status = 0;
    else if (h.callers >= s.threshold) h.status = 1;
    else if (h.end <= h.start || double(h.end - h.start) < s.minimum) h.status = 0;
    else if (h.callees >= 5) { h.status = 3; h.end -= h.start; }
    else h.status = 2;
  }
  return true;
}

struct Member {
  V va, size;
  U hops, pad;
};
struct Neighbor {
  V va, start, end;
  U callers, flags;
};
struct Graph {
  V hub, next;
  U limit, n, cursor, threshold, done, total;
};
static_assert(sizeof(Graph) == 40);
bool expand(U* ptr, U words, U n, U phase) {
  if (words < 10) return false;
  auto& g = *reinterpret_cast<Graph*>(ptr);
  if (g.limit > 1640 || g.limit > (words - 10) / 6 || g.n > g.limit ||
      g.cursor > g.n || n > (words - 10 - g.limit * 6) / 8) return false;
  auto* members = reinterpret_cast<Member*>(ptr + 10);
  auto* edges = reinterpret_cast<Neighbor*>(members + g.limit);
  const U hops = g.cursor ? 2 : 1;
  for (U i = 0; i < n; ++i) {
    auto& x = edges[i];
    const V dist = x.va >= g.hub ? x.va - g.hub : g.hub - x.va;
    const bool skip = g.n >= g.limit || (x.flags & 1) || x.va == g.hub || dist > 256 * 1024;
    x.flags = 0;
    if (skip) continue;
    U j = 0;
    while (j < g.n && members[j].va != x.va) ++j;
    if (j < g.n) continue;
    if (!phase) { x.flags = 2; continue; }
    if (x.callers >= g.threshold) { x.flags = 4; continue; }
    if (x.end <= x.start || x.end - x.start < 64) continue;
    members[g.n++] = {x.va,x.end - x.start,hops,0};
  }
  if (!phase) return true;
  if (g.n < g.limit && g.cursor < g.n && members[g.cursor].hops == 1) {
    g.next = members[g.cursor++].va;
    return true;
  }
  g.done = 1;
  g.total = g.n < 3 ? 0 : g.n;
  for (U i = 1; i < g.n; ++i) {
    const auto x = members[i];
    U j = i;
    while (j && members[j-1].va > x.va) { members[j] = members[j - 1]; --j; }
    members[j] = x;
  }
  return true;
}

// Reduced log2 via the fdlibm logarithm polynomial and compensated
// conversion to base 2. The inputs here are positive integer counts.
// Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
// Developed at SunPro, a Sun Microsystems, Inc. business.
// Permission to use, copy, modify, and distribute this
// software is freely granted, provided that this notice
// is preserved.
double log2_count(double x) {
  const auto bits = __builtin_bit_cast(V,x);
  int exponent = int(bits >> 52) - 1023;
  double m = __builtin_bit_cast(double,(bits & ((V(1)<<52)-1)) | (V(1023)<<52));
  if (m > 1.4142135623730951) { m *= 0.5; ++exponent; }
  const double f = m - 1, s = f / (2 + f), z = s*s, w = z*z;
  const double t1 = w*(3.999999999940941908e-1 + w*(2.222219843214978396e-1 + w*1.531383769920937332e-1));
  const double t2 = z*(6.666666666666735130e-1 + w*(2.857142874366239149e-1 +
                    w*(1.818357216161805012e-1 + w*1.479819860511658591e-1)));
  const double half = f * f * 0.5;
  const double hi = __builtin_bit_cast(double,__builtin_bit_cast(V,f-half) & 0xffffffff00000000ULL);
  const double lo = f - hi - half + s*(half + (t1 + t2));
  constexpr double inverse_hi = 1.44269504072144627571, inverse_lo = 1.67517131648865118353e-10;
  const double high = hi * inverse_hi;
  double low = (lo + hi) * inverse_lo + lo * inverse_hi;
  const double sum = exponent + high;
  low += exponent - sum + high;
  return sum + low;
}

struct Edge { V helper; U member, callers; };
struct Shared { V helper; U count, callers, start, reserved; };
struct Citation {
  double size, score;
  U threshold, members, limit, n, excluded, reserved;
};
static_assert(sizeof(Citation) == 40);
bool shared(U* ptr, U words, U n) {
  if (words < 10 || n > (words - 10) / 15) return false;
  auto& c = *reinterpret_cast<Citation*>(ptr);
  auto* edges = reinterpret_cast<Edge*>(ptr + 10);
  auto* scratch = edges + n;
  auto* top = reinterpret_cast<Shared*>(scratch + n);
  auto* high = reinterpret_cast<U*>(top + n);
  c.excluded = c.n = 0;
  c.score = 0;
  for (U i = 0; i < n; ++i) if (edges[i].callers >= c.threshold) high[c.excluded++] = i;
  sort(edges,scratch,n,[](const Edge& a, const Edge& b) {
    return a.helper != b.helper ? a.helper < b.helper : a.member < b.member;
  });
  U used = 0;
  for (U i = 0; i < n;) {
    const auto first = edges[i];
    const U start = used;
    do {
      const auto& e = edges[i++];
      if (e.callers < c.threshold && e.callers >= 2 && e.callers <= 20 &&
          (used == start || scratch[used - 1].member != e.member)) scratch[used++] = e;
    } while (i < n && edges[i].helper == first.helper);
    // REG-AUTO-SHARED: multiple call sites in one member count once;
    // a low-fan-in helper still needs three distinct siblings.
    if (used - start < 3 || !c.limit) continue;
    const Shared entry{first.helper,used - start,first.callers,start,0};
    U j = c.n;
    while (j && (top[j - 1].count < entry.count ||
          (top[j - 1].count == entry.count && top[j - 1].callers > entry.callers))) {
      top[j] = top[j - 1]; --j;
    }
    top[j] = entry;
    if (c.n < c.limit) ++c.n;
  }
  if (c.n && c.size > 0) c.score = log2_count(c.size) * log2_count(1. + c.members) * (1 + top[0].count * 0.5);
  return true;
}

// REG-STARTER-BATCH. Retain the best distinct addresses across batches;
// equal scores keep the first occurrence, including across a batch boundary.
struct Starter { V va; U index, size, evidence, score; };
static_assert(sizeof(Starter)==24);
bool starters(U* ptr, U words, U n, U limit) {
  if (words<2 || !limit || limit>64 || ptr[0]>limit || (words-2)/6<limit || n>(words-2)/6-limit) return false;
  auto* top=reinterpret_cast<Starter*>(ptr+2);
  U used=ptr[0];
  for (U i=0; i<n; ++i) {
    Starter row=top[limit+i];
    const U e=row.evidence;
    int score=(e&1 ? 100:0)+(e&2 ? 65:0)+(e&4 ? 55:0)+(e&8 ? 45:0)
      +(e&16 ? -20:0)+((e&31)==0 ? 10:0)+(e&32 ? 20:0)+(e&64 ? 15:0)
      +(e&128 ? 15:0)+(e&256 ? 10:0)+(e&512 ? 10:0)
      +(row.size>=64 ? 10:0)+(row.size>=512 ? 5:0)-(row.size && row.size<16 ? 15:0);
    row.score=score>0 ? static_cast<U>(score) : 0;
    auto before=[](const Starter& a,const Starter& b) {
      return a.score!=b.score ? a.score>b.score : a.va<b.va;
    };
    if (used==limit && !before(row,top[used-1])) continue;
    U j=0;
    while (j<used && top[j].va!=row.va) ++j;
    if (j<used && row.score<=top[j].score) continue;
    if (j==used && used<limit) ++used;
    if (j==limit) --j;
    while (j && before(row,top[j-1])) { top[j]=top[j-1]; --j; }
    top[j]=row;
  }
  ptr[0]=used;
  return true;
}

// REG-GLOBAL-REF-BATCH. The preceding successful range has priority on
// overlapping mappings, even across a miss or a worker batch boundary.
bool global_refs(U* ptr, U words, U n, U m, bool counted) {
  if (words<2 || ptr[0]>m || m>(words-2)/4 || n>(words-2-4*m)/(counted?6:4)) return false;
  const auto* limits=reinterpret_cast<const V*>(ptr+2);
  const auto* refs=limits+2*m;
  auto* out=ptr+2+4*m+2*n;
  // REG-REF-COUNTS (wasm-worker-strings.test.mjs): 11,25,11 can
  // select different overlapping ranges for the same address. Classify
  // every input in order, then count by VA, keeping its first range.
  // A collision evicts only the lookup slot. The host adds partial
  // counts in encounter order, so adversarial inputs stay linear.
  auto* slots=counted ? out+3*n : nullptr;
  if (counted) __builtin_memset(slots,0,n*sizeof(U));
  U cached=ptr[0], used=0;
  for (U i=0; i<n; ++i) {
    const V va=refs[i];
    U hit=0;
    if (cached && va>=limits[2*cached-2] && va<=limits[2*cached-1]) hit=cached;
    else {
      U lo=0, hi=m;
      while (lo<hi) {
        const U mid=(lo+hi-1)/2;
        if (va<limits[2*mid]) hi=mid;
        else if (va>limits[2*mid+1]) lo=mid+1;
        else { hit=mid+1; break; }
      }
    }
    if (!hit) continue;
    cached=hit;
    if (!counted) { out[2*used]=i; out[2*used+1]=hit-1; ++used; continue; }
    const U hash=(U(va)^U(va>>32))*2654435761u;
    U& slot=slots[(V(hash)*n)>>32];
    if (slot && refs[out[3*(slot-1)]]==va) {
      ++out[3*(slot-1)+2];
      continue;
    }
    out[3*used]=i;
    out[3*used+1]=hit-1;
    out[3*used+2]=1;
    slot=++used;
  }
  ptr[0]=cached;
  // A legacy op 14 ignores flags and always returns untagged pairs.
  ptr[1]=counted ? (used | 0x80000000u) : used;
  return true;
}

// REG-DISCOVERY-TAIL (tests/wasm-worker-strings.test.mjs). Each pass must
// query the boundaries at pass *entry*. A newly found wrapper can prove a
// second edge only on the next pass. Offsets are relative to the region.
// Low bits mark independently exact (1) and eligible terminal (2) starts.
bool propagate_tails(U* ptr, U words, U n, U m, U size) {
  if (words<2 || !size || m>200000 || m>(words-2)/4 || n>(words-2-4*m)/2) return false;
  U* edges=ptr+2;
  U* starts=edges+2*m;
  U* temp=starts+n+m;
  const auto offset=[](U x) { return x&~3u; };
  for (U i=0; i<n; ++i) if (offset(starts[i])>=size) return false;
  for (U i=0; i<m; ++i) {
    if ((edges[2*i]&3) || edges[2*i]>=size || offset(edges[2*i+1])>=size ||
        (i && edges[2*i]<edges[2*i-2])) return false;
  }
  U used=n;
  const auto order=[&]() {
    sort(starts,temp,used,[](U a,U b) { return a<b; });
    U k=0;
    for (U i=0; i<used; ++i) {
      if (k && offset(starts[k-1])==offset(starts[i])) starts[k-1]|=starts[i];
      else starts[k++]=starts[i];
    }
    used=k;
  };
  order();
  for (U phase=0; phase<2; ++phase) {
    for (U pass=0; pass<(phase ? 4u:8u); ++pass) {
      const U count=used;
      U next=0;
      for (U i=0; i<m; ++i) {
        const U src=edges[2*i], dest=edges[2*i+1], target=offset(dest);
        if (phase && !(dest&2)) continue;
        if (!phase) {
          if (src>0xfffffffbu) continue;
          while (next<count && offset(starts[next])<src+4) ++next;
          if (!next || next==count || offset(starts[next])!=src+4 ||
              !(starts[next-1]&1) || src+4-offset(starts[next-1])>32) continue;
        }
        U lo=0, hi=count;
        while (lo<hi) {
          const U mid=(lo+hi)/2;
          if (offset(starts[mid])<target) lo=mid+1;
          else hi=mid;
        }
        if (lo<count && offset(starts[lo])==target) continue;
        if (phase && src>=(lo ? offset(starts[lo-1]):0) &&
            src<(lo<count ? offset(starts[lo]):size)) continue;
        if (used>=n+m) return false;
        starts[used++]=dest;
      }
      if (count==used) break;
      order();
    }
  }
  ptr[0]=used;
  for (U i=0; i<used; ++i) ptr[i+2]=offset(starts[i]);
  return true;
}

// Preserve exact metadata even inside a landing pad. A data pointer alone
// is never proof of an entry, even when the conditional-target bit is clear.
bool select_starts(U* ptr, U words, U n) {
  if (n>words) return false;
  for (U i=0; i<n; ++i) {
    const U f=ptr[i];
    const bool exact=f&7, strong=f&31;
    const bool reject=(!strong && (f&(32|64|128|256))) || (!exact && (f&512));
    const bool data=f&1024;
    ptr[i]=!reject && (!data || strong || (f&(2048|4096))) ? 1u : data ? 2u : 0u;
  }
  return true;
}

// REG-DISCOVERY-TAIL (wasm-worker-strings.test.mjs): one restored SP
// alone is ambiguous. Each lane contains independent evidence, including
// the raw multiplicity (saturated by the caller only at the wire limit).
bool promote(U* ptr,U words,U n,U type) {
  if (n>words/2 || type>6) return false;
  for (U i=0;i<n;++i) {
    const U bits=ptr[2*i], count=ptr[2*i+1];
    bool accept=false;
    switch (type) {
      case 0: accept=count>=2 || (bits&3); break;
      case 1: accept=bits&3; break;
      case 2: accept=(bits&1) || count>=2; break;
      case 3: accept=bits!=0; break;
      case 4: accept=(bits&1)?(bits&~3u)!=0:(bits&2)!=0; break;
      case 5: accept=(bits&1) && ((bits&2) || !(bits&12)); break;
      case 6: accept=(bits&1) || count>=6; break;
    }
    ptr[i]=accept;
  }
  return true;
}

// Equal target vectors must compare in full (including carry above bit
// 63). A hash collision must never suppress a function.
bool address_groups(U* p,U words,U n,U m) {
  if (n>words/4 || m>(words-4*n)/4) return false;
  auto* rows=p+4*n;
  auto* order=p+2*n;
  U next=0;
  for (U i=0;i<n;++i) {
    if (p[2*i]!=next || p[2*i+1]>m-next) return false;
    next+=p[2*i+1];
    order[i]=i;
  }
  if (next!=m) return false;
  auto compare=[&](U i,U j) {
    U a=p[i*2], b=p[j*2], len=p[i*2+1];
    if (len!=p[j*2+1]) return len<p[j*2+1]?-1:1;
    for (U k=0;k<len;++k) for (U h=0;h<3;++h) {
      U x=rows[(a+k)*4+h],y=rows[(b+k)*4+h];
      if (x!=y) return x<y?-1:1;
    }
    return 0;
  };
  sort(order,order+n,n,[&](U i,U j){return compare(i,j)<0;});
  for (U i=0;i<n;++i) {
    const U idx=order[i], pos=2*idx, len=p[pos+1];
    bool keep=len<10 && !(i && !compare(idx,order[i-1])) &&
                       !(i+1<n && !compare(idx,order[i+1]));
    for (U k=0;k<len;++k) if (rows[(p[pos]+k)*4+3]) keep=true;
    order[n+idx]=keep;
  }
  for (U i=0;i<n;++i) p[i]=order[n+i];
  return true;
}

bool breaks(U* p,U words,U n) {
  if (n>words) return false;
  for (U i=0;i<n;++i) {
    const U w=p[i];
    // #10170: RETAASPPC (0x5500201f) must stop nearest-line navigation.
    // Use the decoder for all PAC returns; retain UDF and conservative BR
    // boundaries. See decompiler-provenance-initial-jump.test.mjs.
    p[i]=hex_arm64_looks_like_end(w) || (w&0xfffff800)==0xd61f0800 || !(w>>16);
  }
  return true;
}

// #5950 (wasm-worker-strings): confidence from a merged source does
// not establish exactness. Check all records before deduplicating VAs.
bool seeds(U* p,U words,U n) {
  if (words<2 || n>(words-2)/6) return false;
  auto* values=reinterpret_cast<V*>(p+2);
  bool exact=n!=0;
  for (U i=0;i<n;++i) {
    auto* row=p+2+6*i;
    double confidence;
    __builtin_memcpy(&confidence,row+2,8);
    const U flags=row[4],source=row[5];
    if (!(confidence>=0.9 && confidence<=1.0) ||
        (!(flags&3) && ((flags&4) || source>=7))) exact=false;
    values[i]=V(row[0])|(V(row[1])<<32);
  }
  sort(values,values+n,n,[](V a,V b){return a<b;});
  U k=0;
  for (U i=0;i<n;++i) if (!k || values[i]!=values[k-1]) values[k++]=values[i];
  p[0]=k; p[1]=exact;
  return true;
}

// REG-SYMBOL-ORDER (wasm-auto-recognition.test.mjs). Up to 500k symbols
// span multiple name pages. Keep full-precision scores and stable ties in
// one bounded counting pass. Default symbol recognition only supplies the
// three scores for generated/runtime, unknown and application symbols.
bool symbolOrder(U* p, U words, U n) {
  if (!n || n > 500000 || words != 3*n) return false;
  const auto* scores = reinterpret_cast<const double*>(p);
  auto* order = p + 2*n;
  struct Bucket { double value; U count; };
  Bucket buckets[16]{};
  U used = 0;
  for (U i = 0; i < n; ++i) {
    const double value = scores[i];
    if (!(value >= 0 && value <= 1)) return false;
    U j = 0;
    while (j < used && buckets[j].value > value) ++j;
    if (j == used || buckets[j].value != value) {
      if (used == 16) return false;
      for (U k = used++; k > j; --k) buckets[k] = buckets[k-1];
      buckets[j] = {value,0};
    }
    ++buckets[j].count;
  }
  U pos = 0;
  for (U i = 0; i < used; ++i) {
    const U count = buckets[i].count;
    buckets[i].count = pos;
    pos += count;
  }
  for (U i = 0; i < n; ++i) {
    U j = 0;
    while (j < used && buckets[j].value != scores[i]) ++j;
    if (j == used) return false;
    order[buckets[j].count++] = i;
  }
  return true;
}

// REG-SYMBOL-BOUNDS (wasm-auto-recognition.test.mjs). Only exact function
// starts are queried. An explicit unknown end suppresses the region-tail
// estimate, and a loader section must never widen a nearer next start.
struct Band { V start,end,prefix; };
U bandAt(const Band* bands,U count,V va,bool ordered=true);
struct Window {
  V start, next, declared, cap, regionEnd, loaderStart, loaderEnd;
  U flags, reserved;
};
static_assert(sizeof(Window) == 64);
bool symbolBounds(U* p, U words, U n, U m, U mode) {
  if (!n || n>8192 || m>65536 || mode>3 || (mode<2 && m)) return false;
  const auto* windows=reinterpret_cast<const Window*>(p);
  // REG-WINDOW-COLUMNS (wasm-auto-recognition.test.mjs). Mode 3 takes
  // a prefix of explicit ends (including zeroes), not one Window per
  // start. Only rows with a topology cap or loader evidence have extras.
  // The trailing successor belongs to the last run, even across pages.
  struct Extra { U row, flags; V cap, lo, hi; };
  static_assert(sizeof(Extra)==32);
  const bool columns=mode==3;
  const U padding=columns ? 2*((n+63)/64) : 0;
  if (columns ? words<4+2*n+6*m+padding : words!=16*n+6*m) return false;
  const U declared=columns ? p[0] : 0, trailing=columns ? p[1] : 0;
  const V next=columns ? reinterpret_cast<V*>(p)[1] : 0;
  if (declared>n || trailing>1 || (!trailing && next)) return false;
  const U span=4+2*(n+declared)+6*m+padding;
  if (columns && (span>words || (words-span)%8 || words-span>8*n)) return false;
  const U extras=columns ? (words-span)/8 : 0;
  const auto* starts=reinterpret_cast<const V*>(p)+2;
  const auto* ends=starts+n;
  const auto* extra=reinterpret_cast<const Extra*>(ends+declared);
  const auto* regions=reinterpret_cast<const Band*>(p+words-padding-6*m);
  U cursor=0;
  U nextBand=0;
  V successor=0;
  // REG-SYMBOL-EXCLUSIVE (wasm-auto-recognition.test.mjs). A 16-byte
  // function ending at 2^64 has a valid upper bound. Carry it separately
  // from zero until the full input has been consumed, including runs.
  U high[256]={};
  enum : U {
    Table = 1, Regions = 2, Inside = 4, Next = 8, Same = 16, Loader = 32, Split = 64,
    Init = 128, Fini = 256, Section = 512, WindowAddresses = 1024, Limit = 2048
  };
  // REG-WINDOW-REGIONS (wasm-auto-recognition.test.mjs). In mode 2,
  // a stale Inside bit at 40 in [4,40) must not admit an out-of-band row.
  const auto invalid=[mode](const Window& w) {
    return w.flags>4095 || (mode==2 && (w.regionEnd || (w.flags&(Regions|Inside|Same))));
  };
  const auto startAt=[&](U i) { return columns ? starts[i] : windows[i].start; };
  for (U i = 0; i < n; ++i) {
    // REG-WINDOW-RUN (wasm-auto-recognition.test.mjs). All starts
    // in [4,4,12] at VA 4 use the second descriptor, just like floor().
    const U first=i;
    while (i+1<n && startAt(i+1)==startAt(i)) {
      if (!columns && invalid(windows[i])) return false;
      ++i;
    }
    Window w{};
    if (columns) {
      w.start=starts[i];
      w.next=i+1<n ? starts[i+1] : next;
      if (i+1<n || trailing) w.flags|=Next;
      if (i<declared) { w.flags|=Table; w.declared=ends[i]; }
      // A stale Inside flag or an out-of-order extra cannot establish
      // region membership. Ignore earlier metadata on repeated 4,4,16.
      while (cursor<extras && extra[cursor].row<=i) {
        const auto& e=extra[cursor++];
        if ((cursor>1 && extra[cursor-2].row>=e.row) ||
            (e.flags & ~U(Split|Loader|Init|Fini|Section|WindowAddresses|Limit))) return false;
        if (e.row==i) {
          w.flags|=e.flags;
          w.cap=e.cap;
          w.loaderStart=e.lo;
          w.loaderEnd=e.hi;
        }
      }
    } else {
      w=windows[i];
      if (invalid(w)) return false;
    }
    U f = w.flags;
    // REG-WINDOW-REGIONS (wasm-auto-recognition.test.mjs). At 4 in
    // [4,40), the next start 8 belongs to nested [8,16). Compare band
    // identities, not just containment, so the bound stays 40.
    if (mode>=2 && m) {
      const U band=first && successor==w.start ? nextBand : bandAt(regions,m,w.start);
      successor=w.next;
      nextBand=bandAt(regions,m,successor);
      f|=Regions | (band ? Inside : 0u) | (band==nextBand ? Same : 0u);
      w.regionEnd=band ? regions[band-1].end : 0;
    }
    const auto within = [&](V end) {
      return end > w.start && (!(f & Inside) || !w.regionEnd || end <= w.regionEnd);
    };
    bool top=false;
    V end = within(w.declared) ? w.declared : 0;
    if ((f & Split) && (!end || w.cap < end)) end = w.cap;
    if (!within(end)) end = 0;
    if (!end) {
      const bool local = (f & Next) && (!(f & Regions) || (f & Same));
      if (local && w.next > w.start && w.next-w.start <= 0x40000) end = w.next;
      const bool loader = (f & Loader) && (f & (Init|Fini)) && (f & Section) && (f & WindowAddresses);
      if (loader && w.loaderStart == w.start && ((f & Limit) || w.loaderEnd > w.start)) {
        // A section may terminate exactly at 2^64. This is a valid
        // ceiling for a nearer start, not a wrapped low address.
        if (!(f & Limit) && within(w.loaderEnd) && (!end || w.loaderEnd < end)) end = w.loaderEnd;
        top=(f & Limit) && !end && !w.regionEnd;
      }
      if (!top && !end && !local && !(f & Table) && (f & Inside)) {
        if (!w.regionEnd && w.start>~V(0)-0x40000) top=true;
        else end = w.regionEnd && w.regionEnd-w.start<0x40000 ? w.regionEnd : w.start+0x40000;
      }
    }
    if ((f & Regions) && !(f & Inside)) { end=0; top=false; }
    for (U j=first;j<=i;++j) {
      reinterpret_cast<V*>(p)[j]=end;
      if (top) high[j/32]|=1u<<(j%32);
    }
  }
  if (mode) for (U j=0;j<(n+31)/32;++j) p[2*n+j]=high[j];
  return cursor==extras;
}

// REG-INPUT-SECTIONS (wasm-auto-summary.test.mjs). A ".rodata.*" suffix
// is admissible for packing, while ".rodataX" and "__const\0" are not.
// Each ASCII field carries its true length and up to 23 prefix bytes.
bool sectionPolicy(U* p, U words, U n, U flags) {
  if (!n || n > 4096 || words != 11*n || flags > 3) return false;
  struct Field {
    const unsigned char* data;
    bool prefix(const char* value) const {
      for (U j = 0; value[j]; ++j) if (j >= data[0] || data[j+1] != unsigned(value[j])) return false;
      return true;
    }
    bool same(const char* value) const { U j = 0; while (value[j]) ++j; return data[0] == j && prefix(value); }
  };
  for (U i = 0; i < n; ++i) {
    const auto* r = p + 11*i;
    const Field seg{reinterpret_cast<const unsigned char*>(r+1)}, sec{seg.data+16};
    const bool metadata = sec.prefix("__objc_") || sec.prefix("__swift5_");
    U rank = 0;
    if ((sec.same("__const") && (seg.same("__TEXT") || seg.same("__DATA") || seg.same("__DATA_CONST"))) ||
        sec.same("__TEXT.__const") || sec.same("__DATA.__const") || sec.same("__DATA_CONST.__const")) rank = 1;
    else if (sec.same(".rodata") || sec.prefix(".rodata.") || sec.same(".data.rel.ro") ||
             sec.prefix(".data.rel.ro.") || sec.same(".rdata") || sec.prefix(".rdata.")) rank = 2;
    else if (sec.same("__cstring") || sec.same("__TEXT.__cstring")) rank = 3;
    else if (metadata) rank = 4;
    else if ((seg.same("__DATA") && sec.same("__data")) || sec.same("__DATA.__data")) rank = 5;
    if (((flags & 1) && r[0]) || ((flags & 2) && metadata)) rank = 0;
    p[i] = rank | ((rank == 1 || rank == 2 || rank == 5) ? 8 : 0);
  }
  return true;
}

// REG-INPUT-SECTIONS: retain the first true text section across pages,
// separately from an explicit region override. Executable ranges saturate
// instead of wrapping at the upper end of the address space.
bool executableRegions(U* p,U words,U n,U base,U last) {
  if (!n || n > 4096 || n > UINT32_MAX-base || last > 1 || words != 8+6*n) return false;
  auto* values = reinterpret_cast<V*>(p);
  auto& lo = values[0]; auto& hi = values[1];
  auto& choice = p[4]; auto& text = p[5]; auto& known = p[6];
  for (U i = 0; i < n; ++i) {
    const V vm = values[4+3*i], size = values[5+3*i];
    const U f = p[12+6*i];
    if (f > 31) return false;
    if (last && i+1 == n) {
      p[7] = (f & 16) && (!choice || ((f & 1) && size));
      break;
    }
    if (!(f & 1) || (f & 2) || !size) continue;
    if (!choice || ((f & 4) && !text)) choice = base+i+1;
    if (f & 4) text = 1;
    if (!(f & 8)) continue;
    const V end = size > UINT64_MAX-vm ? UINT64_MAX : vm+size;
    if (!known || vm < lo) lo = vm;
    if (!known || end > hi) hi = end;
    known = 1;
  }
  return true;
}

// REG-AUTO-SECTION-WINDOWS: fixed ASCII fields never accept a truncated
// section name. Subtraction is guarded so a wrapped file range cannot pass.
bool constSections(U* p,U words,U n) {
  if (words<2 || n>(words-2)/14) return false;
  auto read=[](const U* x) { return V(x[0]) | (V(x[1])<<32); };
  const V limit=read(p);
  auto same=[](const unsigned char* field,const char* name) {
    U j=0;
    while (name[j] && field[1+j]==static_cast<unsigned char>(name[j])) ++j;
    return !name[j] && j==field[0];
  };
  for (U i=0;i<n;++i) {
    U* r=p+2+i*14;
    const V off=read(r),size=read(r+2);
    const auto* seg=reinterpret_cast<unsigned char*>(r+4);
    const auto* name=seg+16;
    // Longest supported section name fits the 24-byte field.
    const bool match=(same(name,"__const") &&
        (same(seg,"__DATA_CONST") || same(seg,"__TEXT") || same(seg,"__DATA"))) ||
      same(name,"__DATA_CONST.__const") || same(name,"__TEXT.__const") ||
      same(name,"__DATA.__const") || same(name,".rodata") ||
      same(name,".data.rel.ro") || same(name,".rdata");
    p[i]=match && size>=16 && off<=limit && size<=limit-off;
  }
  return true;
}

// REG-UNSHOWN-LANDING-PAD: identifiers are interned without converting
// addresses to Number. Resolve incoming edges, fall-through and omission
// in a single lease. A call at the very end can just resume unwinding.
bool unshown(U* p,U words,U n,U m,U ids) {
  if (words<2 || n>words/5 || m>words/2 || !ids || ids>words/4) return false;
  const U members=p[0],shown=p[1];
  if (members>words || shown>words || 2+5*n+2*m+members+shown+4*ids>words) return false;
  const U* code=p+2;
  const U* blocks=code+5*n;
  const U* rows=blocks+2*m;
  const U* visible=rows+members;
  U* index=p+2+5*n+2*m+members+shown;
  U* address=index+ids;
  U* state=address+ids;
  U* seen=state+ids;
  __builtin_memset(index,0,4*ids*sizeof(U));
  constexpr U data=1,call=2,branch=4,conditional=8,ret=16,tail=32;
  for (U i=0;i<n;++i) {
    auto* r=code+5*i;
    if (!r[0] || r[0]>=ids || r[1]>=ids || r[2]>=ids || r[3]>=ids || r[4]>63) return false;
    index[r[0]]=i+1;
    if (r[1]) address[r[1]]=r[0];
  }
  for (U i=0;i<n;++i) {
    auto* r=code+5*i;
    if (index[r[0]]==i+1 && (r[4]&branch) && !(r[4]&call) && r[2])
      state[address[r[2]]]|=1;
  }
  U pos=0;
  bool falls=true;
  for (U i=0;i<m;++i) {
    U start=blocks[2*i],count=blocks[2*i+1];
    if (!start || start>=ids || count>members-pos) return false;
    state[start]|=falls ? 3u : 2u;
    U last=0;
    for (U k=0;k<count;++k) {
      U row=rows[pos++];
      if (!row || row>=ids) return false;
      if (index[row]) {
        U f=code[5*(index[row]-1)+4];
        if (!(f&data)) last=f;
      }
    }
    falls=!(last&(ret|tail)) && (!(last&branch) || (last&(call|conditional)));
  }
  if (pos!=members) return false;
  for (U i=0;i<shown;++i) {
    if (!visible[i] || visible[i]>=ids) return false;
    seen[visible[i]]=1;
  }
  U total=0;
  bool pad=false,previousCall=false;
  for (U i=0;i<n;++i) {
    auto* r=code+5*i;
    if (!r[3] || (r[4]&data)) continue;
    if (seen[r[3]]) pad=false;
    else if (state[r[0]]==2) pad=true;
    else if (pad && previousCall) { ++total; pad=false; }
    previousCall=(r[4]&call)!=0;
  }
  p[0]=total;
  return true;
}

// REG-AUTO-INDEX (wasm-auto-structure.test.mjs). A stable permutation
// retains input order for equal 64-bit targets across transport windows.
struct AddressRow { V address; U index, first; };
// REG-INDEX-TRAFFIC. Modes 3 and 4 keep the key column immutable.
// Mode 5 also projects the ordered keys. LSD passes preserve equal keys.
bool addressPermutation(U* p,U words,U n,U split,U flags) {
  if (!n || words!=2ull+4ull*n) return false;
  auto* keys=reinterpret_cast<V*>(p+2);
  U* order=p+2+2*n;
  if (flags==4) {
    if (!split || split>=n) return false;
    U i=0,j=split;
    while (i<split && j<n) {
      const U k=i+j-split;
      order[k]=keys[j]<keys[i] ? j++ : i++;
    }
    p[0]=i; p[1]=j-split;
    return true;
  }
  // REG-ADDRESS-COLUMNS (tests/wasm-auto-structure.test.mjs). For mode 5,
  // split is the global origin. A row beyond INT32_MAX would become a
  // negative subscript when the consumer reads the Int32Array.
  if (flags==5 ? V(split)+n>0x80000000ull : split!=0) return false;
  U* temp=order+n;
  V varying=0;
  for (U i=0;i<n;++i) {
    order[i]=i;
    varying|=keys[0]^keys[i];
  }
  for (U shift=0;shift<64;shift+=8) {
    if (!((varying>>shift)&255)) continue;
    U start[256]={};
    auto digit=[&](U i){ return U(keys[i]>>shift)&255; };
    for (U i=0;i<n;++i) ++start[digit(i)];
    U sum=0;
    for (U& slot:start) {
      const U count=slot;
      slot=sum;
      sum+=count;
    }
    for (U i=0;i<n;++i) temp[start[digit(order[i])]++]=order[i];
    U* swap=temp; temp=order; order=swap;
  }
  if (order!=p+2+2*n) {
    for (U i=0;i<n;++i) temp[i]=order[i];
    order=temp;
  }
  if (flags==5) {
    // REG-ADDRESS-COLUMNS (tests/wasm-auto-structure.test.mjs).
    // Gather each varying half into the idle radix buffer. Copy only
    // that half back before reading the other, preserving both source
    // columns for arbitrary cycles and both byte orders.
    U* buffer=order+n;
    for (U shift=0;shift<64;shift+=32) {
      if (!U(varying>>shift)) continue;
      for (U i=0;i<n;++i) buffer[i]=U(keys[order[i]]>>shift);
      const V keep=~(V(0xffffffffu)<<shift);
      for (U i=0;i<n;++i) keys[i]=(keys[i]&keep)|(V(buffer[i])<<shift);
    }
    if (split) for (U i=0;i<n;++i) order[i]+=split;
  }
  return true;
}

// REG-ADDRESS-COLUMNS. Merge until one current page is exhausted, with
// ties going left even when an equal key starts the next left page.
bool mergeAddressColumns(U* p,U words,U n,U split) {
  if (!split || split>=n || words!=2ull+6ull*n) return false;
  auto* keys=reinterpret_cast<V*>(p+2);
  auto* ids=p+2+4*n;
  U i=0,j=split;
  while (i<split && j<n) {
    const U k=n+i+j-split;
    const U from=keys[j]<keys[i] ? j++ : i++;
    keys[k]=keys[from];
    ids[k]=ids[from];
  }
  p[0]=i;
  p[1]=j-split;
  return true;
}

// Emit only complete runs. 'carry' counts identical keys on preceding
// pages. One lookahead key disambiguates a split at the page boundary.
bool addressRuns(U* p,U words,U n,U carry,U last) {
  if (!n || last>1 || words!=4ull+4ull*n || carry>0xffffffffu-n) return false;
  const auto* keys=reinterpret_cast<const V*>(p+2);
  U* out=p+4+2*n;
  U used=0;
  for (U i=0;i<n;++i) {
    ++carry;
    if ((last && i+1==n) || keys[i]!=keys[i+1]) {
      out[used++]=i;
      out[used++]=carry;
      carry=0;
    }
  }
  p[0]=used; p[1]=carry;
  return true;
}

// REG-ADDRESS-DISTINCT (wasm-auto-structure.test.mjs). 847541 calls to
// 52145 targets fit in one lease if we sort just the distinct targets.
// The original key column becomes row IDs followed by the stable order.
// After the caller snapshots that order, mode 8 expands the sorted keys.
bool distinctAddresses(U* p,U words,U n,U mode) {
  constexpr U cap=65536, slots=2*cap;
  if (n<cap || words!=2ull+2ull*n+5*cap) return false;
  U* rows=p+2;
  U* order=rows+n;
  auto* keys=reinterpret_cast<V*>(order+n);
  U* ends=order+n+2*cap;
  U* ids=ends+cap;
  if (mode==8) {
    const U count=p[0];
    if (!count || count>cap) return false;
    auto* dst=reinterpret_cast<V*>(rows);
    U at=0;
    for (U i=0;i<count;++i) {
      const U id=ids[i];
      if (id>=count || ends[id]<=at || ends[id]>n) return false;
      const V key=keys[id];
      ids[i]=ends[id];
      while (at<ids[i]) dst[at++]=key;
    }
    return at==n;
  }
  // Zero distinct count requests the bounded radix/merge path. Limit
  // probe work even for deliberately colliding address patterns.
  p[0]=0;
  __builtin_memset(ids,0,slots*4);
  U count=0;
  for (U i=0;i<n;++i) {
    V key;
    __builtin_memcpy(&key,rows+2*i,8);
    const U hash=(U(key)^U(key>>32))*2654435761u;
    U pos=hash>>15;
    for (U probes=0;;++probes) {
      if (!ids[pos]) {
        if (count==cap) return true;
        keys[count]=key;
        ends[count]=0;
        ids[pos]=++count;
        break;
      }
      if (keys[ids[pos]-1]==key) break;
      if (probes==63) return true;
      pos=(pos+1)&(slots-1);
    }
    rows[i]=ids[pos]-1;
    ++ends[rows[i]];
  }
  for (U i=0;i<count;++i) ids[i]=i;
  sort(ids,ids+cap,count,[&](U a,U b){return keys[a]<keys[b];});
  U at=0;
  for (U i=0;i<count;++i) {
    U& slot=ends[ids[i]];
    const U length=slot;
    slot=at;
    at+=length;
  }
  for (U i=0;i<n;++i) order[ends[rows[i]]++]=i;
  p[0]=count;
  return true;
}

bool addressOrder(U* p,U words,U n,U split,U flags) {
  if (flags==7 || flags==8) return !split && distinctAddresses(p,words,n,flags);
  if (flags==6) return mergeAddressColumns(p,words,n,split);
  if (flags>=3 && flags<=5) return addressPermutation(p,words,n,split,flags);
  if (!n || words!=2ull+8ull*n || (flags ? split>1 : split>=n) || flags>2) return false;
  auto* rows=reinterpret_cast<AddressRow*>(p+2);
  auto* temp=rows+n;
  const auto before=[](const AddressRow& a,const AddressRow& b){return a.address<b.address;};
  if (flags==2) {
    const V next=*reinterpret_cast<V*>(p);
    for (U i=0;i<n;++i) rows[i].first=i+1<n ? rows[i].address!=rows[i+1].address : split || rows[i].address!=next;
  } else if (flags) {
    const V prev=*reinterpret_cast<V*>(p);
    for (U i=0;i<n;++i) rows[i].first=i ? rows[i].address!=rows[i-1].address : split || rows[i].address!=prev;
  } else if (!split) sort(rows,temp,n,before);
  else {
    U i=0,j=split;
    while (i<split && j<n) {
      const auto k=i+j-split;
      temp[k]=before(rows[j],rows[i]) ? rows[j++] : rows[i++];
    }
    p[0]=i; p[1]=j-split;
  }
  return true;
}

// A directory stores the last key on each child page. Search with the
// same tie rule at every level, including a duplicate spanning two pages.
bool searchPage(U* p,U words,U n,U upper) {
  if (words!=2ull+2ull*n || upper>1) return false;
  const auto* keys=reinterpret_cast<V*>(p);
  const V key=keys[0];
  U lo=0,hi=n;
  while (lo<hi) {
    const U mid=(lo+hi)/2;
    if (upper ? keys[mid+1]<=key : keys[mid+1]<key) lo=mid+1;
    else hi=mid;
  }
  p[0]=lo;
  return true;
}

U bandAt(const Band* bands,U count,V va,bool ordered) {
  if (!ordered) {
    for (U i=0;i<count;++i)
      if (va>=bands[i].start && (bands[i].prefix || va<bands[i].end)) return i+1;
    return 0;
  }
  U lo=0,hi=count;
  while (lo<hi) {
    const U mid=(lo+hi)/2;
    if (bands[mid].start<=va) lo=mid+1;
    else hi=mid;
  }
  while (lo) {
    const auto& b=bands[--lo];
    if (b.prefix && b.prefix<=va) break;
    if (!b.end || va<b.end) return lo+1;
  }
  return 0;
}

struct Extent { V start,end,cap,next; U band,flags; };
// REG-REGION-COLUMN. Preserve the first matching ProgramIndex region,
// including the no-match result (code 1, distinct from an uncached 0).
bool regionCodes(U* p,U words,U n,U m,U next) {
  if (!n || m>65536 || next>1 || words!=4ull*n+2*next+6ull*m) return false;
  const auto* keys=reinterpret_cast<const V*>(p);
  const auto* nodes=keys+n+next;
  const auto* regions=reinterpret_cast<const Band*>(nodes+n);
  // REG-RANGE-ALIGN. A duplicate just beyond the page can supersede
  // its last descriptor. Code zero requests the normal provider lookup.
  for (U i=0;i<n;++i) {
    if (keys[i]!=nodes[i] || (i+1<n+next && keys[i]==keys[i+1])) {
      p[0]=0;
      return true;
    }
    const U code=1+bandAt(regions,m,keys[i],false);
    __builtin_memcpy(p+i,&code,sizeof(code));
  }
  return true;
}

bool extents(U* p,U words,U n,U m,U mode) {
  const U stride=mode ? 10 : 12;
  if (words!=2ull+V(stride)*n+6ull*m || mode>2) return false;
  auto* rows=reinterpret_cast<Extent*>(p+2);
  auto* ends=reinterpret_cast<V*>(rows+n);
  const auto* regions=reinterpret_cast<const Band*>(ends+(mode ? 0 : n));
  auto& prefix=*reinterpret_cast<V*>(p);
  for (U i=0;i<n;++i) {
    auto& r=rows[i];
    r.band=bandAt(regions,m,r.start,mode!=2);
    if (mode) continue;
    const V limit=r.band ? regions[r.band-1].end : 0;
    const auto valid=[&](V candidate){return candidate>r.start && (!limit || candidate<=limit);};
    if (!valid(r.end)) r.end=0;
    if ((r.flags&1) && (!r.end || r.cap<r.end)) r.end=r.cap;
    if (!valid(r.end)) r.end=0;
    ends[i]=r.end;
    if (r.end>prefix) prefix=r.end;
    r.cap=prefix;
    // #2458: the next start may prove containment only. Never publish
    // that estimate as an exact end, or extend through an execution gap.
    const bool local=(r.flags&2) && (!m || (r.band && bandAt(regions,m,r.next)==r.band));
    r.next=r.end ? r.end : local && r.next>r.start && r.next-r.start<=0x40000 ? r.next : 0;
    r.flags=local;
    if (!local && r.band && !r.next) {
      // Keep the optional region tail distinct from containment and
      // represent an exclusive 2^64 ceiling with a separate marker.
      r.flags=limit-r.start<0x40000 ? 2 : 3;
    }
  }
  return true;
}

// REG-EXTENT-COLUMNS (wasm-auto-structure.test.mjs). A duplicate
// successor in the next window still participates in containment. The
// compact columns end just before the bands. Before row i is expanded,
// its start lies at least 4*(n-i)-1 u64s ahead of the write cursor.
bool extentColumns(U* p,U words,U n,U m,U flags) {
  const U next=flags&1,declared=flags>>1;
  if(!n || n>8192 || m>65536 || declared>n || words!=2+12*n+6*m) return false;
  auto* rows=reinterpret_cast<Extent*>(p+2);
  const auto* ends=reinterpret_cast<const V*>(p+2)+6*n-declared;
  const auto* starts=ends-n-next;
  for(U i=0;i<n;++i) {
    const bool successor=i+1<n+next;
    const Extent row{starts[i],i<declared ? ends[i] : 0,0,successor ? starts[i+1] : 0,0,successor ? 2u : 0u};
    __builtin_memcpy(rows+i,&row,sizeof(row));
  }
  return extents(p,words,n,m,0);
}

// Search backward only while an enclosing declared extent can still win.
// Rows carry prefix maxima across pages to keep unowned gaps cheap.
void ownerWindow(U* p,V va,const Extent* rows,U n,const Band* regions,U m,U flags) {
  const U band=bandAt(regions,m,va);
  const bool estimate=flags&1;
  p[2]=p[3]=0;
  for (U i=n;i;--i) {
    const auto& r=rows[i-1];
    const bool nearest=i==n && !(flags&2);
    const V end=nearest && estimate ? r.next : r.end;
    if ((nearest && r.start==va) || (va<end && (!m || (r.band==band && (band || estimate))))) {
      p[2]=i;
      return;
    }
    if (r.cap<=va || (band && r.start<regions[band-1].start)) return;
  }
  p[3]=1;
}

bool findOwner(U* p,U words,U n,U m,U flags) {
  if (!n || words!=4ull+10ull*n+6ull*m || flags>3) return false;
  const V va=*reinterpret_cast<V*>(p);
  const auto* rows=reinterpret_cast<Extent*>(p+4);
  const auto* regions=reinterpret_cast<const Band*>(rows+n);
  ownerWindow(p,va,rows,n,regions,m,flags);
  return true;
}

// REG-REF-BLOCK, REG-API-BLOCK. Match a whole column without
// materialising a BigInt Map of all possible targets. Keep equal keys
// stable. Exclusive upper bounds work at UINT64_MAX without adding one.
bool targetWindows(U* p,U words,U n,U m,U mode) {
  if (!m || mode>1 || words!=2ull*n+2ull*m+(mode ? (uint64_t(n)+3)/4 : 0)) return false;
  const auto* keys=reinterpret_cast<const V*>(p);
  const auto* kinds=reinterpret_cast<const uint8_t*>(p+2*n+2*m);
  auto* out=p+2*n;
  for (U i=0;i<m;++i,out+=2) {
    const V key=*reinterpret_cast<const V*>(out);
    U lo=0,hi=n;
    while (lo<hi) {
      U mid=(lo+hi)/2;
      if (keys[mid]<key) lo=mid+1;
      else hi=mid;
    }
    const U first=lo;
    hi=n;
    while (lo<hi) {
      U mid=(lo+hi)/2;
      if (keys[mid]<=key) lo=mid+1;
      else hi=mid;
    }
    if (mode) {
      const U tag=first==lo ? 0 : kinds[lo-1];
      out[0]=(tag==1 || tag==2) ? lo : 0;
      out[1]=0;
    } else {
      out[0]=first;
      out[1]=lo;
    }
  }
  return true;
}

U upperStart(const Extent* rows,U count,V va) {
  U lo=0,hi=count;
  while (lo<hi) {
    const U mid=(lo+hi)/2;
    if (rows[mid].start<=va) lo=mid+1;
    else hi=mid;
  }
  return lo;
}

// REG-SITE-OWNER-FUSION (tests/wasm-auto-fusion.test.mjs). Two stores at the
// same site count twice but give one address. Feed command 28 in place,
// keeping the one-based extent ordinals separate for the retained groups.
bool siteOwners(U* p,U words,U n,U count,U m) {
  if (!n || n>65536 || !count || count>209715 || m>65536 ||
      words!=10ull*count+6ull*m+((n+1)&~1u)+104+28*n) return false;
  const auto* rows=reinterpret_cast<const Extent*>(p);
  const auto* regions=reinterpret_cast<const Band*>(rows+count);
  U* ids=p+10*count+6*m;
  const U* input=p+words-4*n;
  U* out=p+words-6*n;
  for (U i=0;i<n;++i,input+=4,out+=6) {
    V va;
    __builtin_memcpy(&va,input,8);
    const U store=input[2];
    if (store>1 || input[3]) return false;
    U query[4]={};
    ownerWindow(query,va,rows,upperStart(rows,count,va),regions,m,1);
    const U id=ids[i]=query[2];
    const V fn=id ? rows[id-1].start : va;
    const double flags=16*store+!id;
    __builtin_memcpy(out,&fn,8);
    __builtin_memcpy(out+2,&va,8);
    __builtin_memcpy(out+4,&flags,8);
  }
  return true;
}

// REG-OWNER-PAGES. Work backwards over disjoint extent windows. Each
// request advances past its nearest start only once. Older starts must
// have an explicit enclosing extent, even in another transfer window.
bool ownerPages(U* p,U words,U n,U count,U m,bool resident,bool strings) {
  if (!n || !count || n>32768 || count>(resident ? 209715u : 65536u) || m>65536 ||
      words!=4ull*n+10ull*count+6ull*m) return false;
  const auto* rows=reinterpret_cast<const Extent*>(resident ? p : p+4*n);
  if (resident) p+=10*count+6*m;
  const auto* regions=reinterpret_cast<const Band*>(rows+count);
  // String lookups share this lease with the extent table. Group in
  // encounter order. Unknown sites are distinct from real owners with
  // the same address and consume slots too (REG-REF-BLOCK).
  V seen[16];
  U known[16], used=0, last=0;
  for (U i=0;i<n;++i,p+=4) {
    const U query=p[3];
    if (strings) {
      if (p[2] || !query || query<last) return false;
      if (query!=last) { used=0; last=query; }
      if (used==16) continue;
    }
    if (p[2]>3) return false;
    if (p[2]>=2) continue;
    const V va=*reinterpret_cast<V*>(p);
    if (!strings && rows[0].start>va) continue;
    const U lo=upperStart(rows,count,va);
    ownerWindow(p,va,rows,lo,regions,m,p[2] ? 3 : 1);
    if (p[2]) {
      *reinterpret_cast<V*>(p)=rows[p[2]-1].start;
      p[2]=2;
    } else p[2]=p[3] ? 1 : 3;
    if (strings) {
      const U found=p[2]==2;
      const V key=*reinterpret_cast<const V*>(p);
      U k=0;
      while (k<used && (seen[k]!=key || known[k]!=found)) ++k;
      p[2]=0; p[3]=query;
      if (k==used) {
        seen[used]=key; known[used]=found;
        ++used;
        if (found) p[2]=used;
      }
    }
  }
  return true;
}

// REG-CLUSTER-COLUMNS (wasm-auto-structure.test.mjs). Probe the
// resident sorted starts before resolving the site. For raw 0x101,
// prefer an exact odd entry to the masked 0x100 entry (as in op 9).
// A predecessor below 0x100 is not evidence for either target.
bool clusterReferences(U* p,U words,U n,U count,U m) {
  if (!n || n>8192 || !count || count>209715 || m>65536 ||
      words!=10ull*count+6ull*m+2+4ull*n) return false;
  const auto* rows=reinterpret_cast<const Extent*>(p);
  const auto* regions=reinterpret_cast<const Band*>(rows+count);
  auto* header=p+10*count+6*m;
  auto* targets=reinterpret_cast<V*>(header+2);
  auto* sites=targets+n;
  auto upper=[&](V key) {
    U lo=0,hi=count;
    while (lo<hi) {
      const U mid=(lo+hi)/2;
      if (rows[mid].start<=key) lo=mid+1;
      else hi=mid;
    }
    return lo;
  };
  U used=0;
  for (U i=0;i<n;++i) {
    const V raw=targets[i];
    const U end=upper(raw);
    if (!end) continue;
    const V target=rows[end-1].start;
    if (target!=raw && target!=(raw&~V(1))) continue;
    const V site=sites[i];
    U result[4];
    ownerWindow(result,site,rows,upper(site),regions,m,1);
    if (!result[2]) continue;
    targets[used]=target;
    sites[used++]=rows[result[2]-1].start;
  }
  header[0]=used;
  return true;
}

constexpr char dispatch[]="objc_msgSend";
U objcDispatch(const uint16_t* name,U length) {
  U pos=0;
  auto match=[&](const char* value){
    U k=0;
    while (value[k]) {
      if (pos+k>=length || name[pos+k]!=unsigned(value[k])) return false;
      ++k;
    }
    pos+=k;
    return true;
  };
  match("_");
  if (!match(dispatch)) return 0;
  if (match("Super")) match("2");
  if (match("$")) {
    const U selector=pos;
    while (pos<length && name[pos]!=10 && name[pos]!=13 && name[pos]!=0x2028 && name[pos]!=0x2029) ++pos;
    if (pos==length && pos>selector) return selector;
  } else {
    while (match("_stret") || match("_fpret") || match("_fp2ret") ||
           match("_noarg") || match("_debug") || match("_fixup")) {}
    if (pos==length) return 1;
  }
  return 0;
}

bool objcStubs(U* p,U words,U n,U units) {
  if (2ull*n+(uint64_t(units)+1)/2!=words) return false;
  const auto* text=reinterpret_cast<const uint16_t*>(p+2*n);
  for (U i=0;i<n;++i) {
    const U start=p[2*i],length=p[2*i+1];
    if (start>units || length>units-start) return false;
    p[2*i]=objcDispatch(text+start,length);
  }
  return true;
}

// REG-MSG-COLUMN (wasm-auto-structure.test.mjs). Both objc_msgSend
// and _objc_msgSend must survive the probe. A collision such as
// obXXXXXXSend still needs the complete UTF-16 match before admission.
bool dispatchColumn(U* p,U words,U n,U units,U mode) {
  if (!n || n>262143 || units>1048576 || mode>1) return false;
  U kept=0;
  if (!mode) {
    if (units || words!=1+n) return false;
    for (U i=1;i<=n;++i) {
      const U pair=p[i];
      for (U shift=0;shift<=1;++shift) {
        if (pair==(U(dispatch[1-shift]) | (U(dispatch[8-shift])<<16))) {
          p[++kept]=i-1;
          break;
        }
      }
    }
  } else {
    const U count=p[0];
    if (!count || count>n || words!=1+n+count+(units+1)/2) return false;
    const auto* lengths=p+1+n;
    const auto* text=reinterpret_cast<const uint16_t*>(lengths+count);
    U pos=0,next=0;
    for (U i=0;i<count;++i) {
      const U id=p[1+i],length=lengths[i];
      if (id<next || id>=n || length>units-pos) return false;
      const U offset=objcDispatch(text+pos,length);
      if (offset) p[++kept]=(id<<5)|offset;
      pos+=length;
      next=id+1;
    }
    if (pos!=units) return false;
  }
  p[0]=kept;
  return true;
}

bool countKinds(U* p,U words,U n) {
  if (words!=30+(uint64_t(n)+3)/4) return false;
  const auto* bytes=reinterpret_cast<const uint8_t*>(p+30);
  hex::analysis::addKindCounts(p,bytes,n);
  return true;
}

}  // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_structure")
int32_t hex_auto_structure(U* ptr, U bytes, U op, U n, U m, U flags) {
  const auto addr = reinterpret_cast<uintptr_t>(ptr);
  if (!ptr || (addr & 7) || !bytes || (bytes & 3) || bytes > (op==15 || op==20 || op==21 || op==25 || op==39 || op==41 || op==42 || op==45 || op==51 || (op==28 && flags>=3 && flags<=8) ? 8u:4u) * 1024 * 1024) return -1;
#if defined(HEX_UNIFIED_WASM)
  const auto* a = hex::runtime::shared_scratch_arena();
  const auto base = reinterpret_cast<uintptr_t>(a->base());
  if (addr < base || bytes > a->used() || addr - base > a->used() - bytes) return -1;
#elif defined(__wasm__)
  if (uint64_t(addr) + bytes > uint64_t(__builtin_wasm_memory_size(0)) * 65536u) return -1;
#endif
  const U words = bytes / 4;
  bool ok = false;
  switch (op) {
    case 1: ok = rank(ptr,words,n,m,flags); break;
    case 2: ok = lexical(ptr,words,n,m); break;
    case 3: ok = ownership(ptr,words,n,m,flags); break;
    case 4: ok = bounds(ptr,words,n); break;
    case 5: ok = policy(ptr,words); break;
    case 37: ok=methodStream(ptr,words,n,m); break;
    case 6: ok = methods(ptr,words,n,m); break;
    case 7: ok = fields(ptr,words,n,m,flags); break;
    case 8: ok = settings(ptr,words,n); break;
    case 9: ok = targets(ptr,words,n); break;
    case 10: ok = hubs(ptr,words,n); break;
    case 11: ok = expand(ptr,words,n,m); break;
    case 12: ok = shared(ptr,words,n); break;
    case 13: ok = starters(ptr,words,n,m); break;
    case 14: ok = global_refs(ptr,words,n,m,flags==1); break;
    case 15: ok = propagate_tails(ptr,words,n,m,flags); break;
    case 16: ok = select_starts(ptr,words,n); break;
    case 17: ok = promote(ptr,words,n,m); break;
    case 18: ok = address_groups(ptr,words,n,m); break;
    case 19: ok = breaks(ptr,words,n); break;
    case 24: ok=sectionPolicy(ptr,words,n,flags); break;
    case 28: ok=addressOrder(ptr,words,n,m,flags); break;
    case 29: ok=searchPage(ptr,words,n,flags); break;
    case 30: ok=extents(ptr,words,n,m,flags); break;
    case 38:
    case 39:
    case 42: ok=ownerPages(ptr,words,n,m,flags,op!=38,op==42); break;
    case 43: ok=addressGroups(ptr,words,n,m,flags); break;
    case 44: ok=wordGroups(ptr,words,n,m,flags); break;
    case 45: ok=clusterReferences(ptr,words,n,m,flags); break;
    case 48: ok=fieldPage(ptr,words,n,m,flags); break;
    case 47: ok=!flags && siteOrdinals(ptr,words,n,m); break;
    case 46: ok=regionCodes(ptr,words,n,m,flags); break;
    case 41: ok=targetWindows(ptr,words,n,m,flags); break;
    case 40: ok=addressRuns(ptr,words,n,m,flags); break;
    case 31: ok=findOwner(ptr,words,n,m,flags); break;
    case 32: ok=objcStubs(ptr,words,n,m); break;
    case 49: ok=dispatchColumn(ptr,words,n,m,flags); break;
    case 51: ok=siteOwners(ptr,words,n,m,flags); break;
    case 50: ok=extentColumns(ptr,words,n,m,flags); break;
    case 33: ok=countKinds(ptr,words,n); break;
    case 35: ok=referenceGroups(ptr,words,n,m,flags); break;
    case 36: ok=admitReferences(ptr,words,n,m,flags); break;
    case 34: ok=foldEdges(ptr,words,n,m,flags); break;
    case 27: ok=executableRegions(ptr,words,n,m,flags); break;
    case 25: ok=symbolOrder(ptr,words,n); break;
    case 26: ok=symbolBounds(ptr,words,n,m,flags); break;
    case 22: ok=constSections(ptr,words,n); break;
    case 23: ok=unshown(ptr,words,n,m,flags); break;
    case 21: ok=seeds(ptr,words,n); break;
    case 20:
      if (n<=words/4) {
        auto* addresses=reinterpret_cast<V*>(ptr);
        sort(addresses,addresses+n,n,[](V a,V b){return a<b;});
        ok=true;
      }
      break;
  }
  return ok ? 0 : -1;
}
