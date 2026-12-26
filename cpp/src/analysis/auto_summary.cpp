#include "auto_kind_counts.hpp"
#include "analysis/auto_summary_text.hpp"
#include "analysis/auto_summary_map.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace hex::summary {

constexpr unsigned maxima[] = {12,8,8,6,6,4,6};

struct Finding {
  uint32_t index, key, n, complete, users[8];
  void include(const Finding& other) {
    // #5109: host providers can return more than the requested eight
    // references. Initial rows retain the entire external list. Only
    // duplicate merge slots are bounded by this inline capacity.
    for (unsigned i = 0; i < other.n && i < 8 && n < 8; ++i) {
      unsigned j = 0;
      while (j < n && users[j] != other.users[i]) ++j;
      if (j == n) users[n++] = other.users[i];
    }
  }
};

struct Bucket {
  uint32_t tried, live, dead;
  Finding refs[12], data[12];

  void add(const Finding& f, unsigned cap) {
    ++tried;
    for (unsigned i = 0; i < live; ++i) {
      if (refs[i].key == f.key) { refs[i].include(f); return; }
    }
    // REG-SUMMARY-PROMOTE: a later proven copy owns the xref, even
    // when the dead-string retention limit was reached before it.
    for (unsigned i = 0; i < dead; ++i) {
      if (data[i].key != f.key) continue;
      if (f.n) {
        refs[live] = f;
        refs[live].n = 0;
        refs[live++].include(f);
        for (unsigned j = i + 1; j < dead; ++j) data[j - 1] = data[j];
        --dead;
      }
      return;
    }
    if (f.n) refs[live++] = f;
    else if (dead < cap) data[dead++] = f;
  }
};

struct ProbeState {
  Bucket groups[7];
  uint32_t cursor, pending, remaining;
};
static_assert(sizeof(ProbeState) == 2040 * 4);
struct Probe { uint32_t signal, span; Finding response; };

// REG-SUMMARY-PROMOTE (wasm-auto-summary.test.mjs). Request no more
// lookups than can be accepted if *all* are actionable. A host callback
// can re-enter the engine; it must never run while scratch is borrowed.
bool probes(uint32_t* buf, unsigned size, unsigned count) {
  if (size < 2040 || count > (size - 2040) / 14) return false;
  auto& s = *reinterpret_cast<ProbeState*>(buf);
  auto* p = reinterpret_cast<Probe*>(buf + 2040);
  if (s.cursor > count || s.pending > s.cursor) return false;
  for (unsigned i = 0; i < 7; ++i) {
    const auto& b = s.groups[i];
    if (b.live > maxima[i] || b.dead > maxima[i]) return false;
  }
  for (unsigned i = s.cursor - s.pending; i < s.cursor; ++i) {
    auto& r = p[i];
    if (r.signal >= 7) return false;
    auto& b = s.groups[r.signal];
    if (b.live >= maxima[r.signal]) return false;
    b.add(r.response,maxima[r.signal]);
  }
  unsigned budget[7]{};
  s.remaining = 0;
  for (unsigned i = 0; i < 7; ++i) {
    const unsigned cap = maxima[i];
    const unsigned tries = cap * 512;
    auto& b = s.groups[i];
    if (b.tried < tries && b.live < cap) {
      budget[i] = cap - b.live < tries - b.tried ? cap - b.live : tries - b.tried;
      s.remaining |= 1u << i;
    }
  }
  // Remove closed buckets in-place, preserving the order of host reads.
  s.pending = 0;
  unsigned begin = s.cursor;
  while (s.cursor < count) {
    auto& r = p[s.cursor];
    if (r.signal >= 7) return false;
    if (s.remaining & (1u << r.signal)) {
      if (!budget[r.signal]) break;
      --budget[r.signal];
      p[begin + s.pending++] = r;
    }
    ++s.cursor;
  }
  if (s.pending && begin + s.pending < s.cursor) {
    // REG-SUMMARY-SHIFT: one closed bucket between two open ones
    // produces overlapping spans. Move right to left or a still-live
    // endpoint lookup can be replaced by its predecessor.
    for (unsigned i = s.pending; i; --i) p[s.cursor - s.pending + i - 1] = p[begin + i - 1];
  }
  return true;
}

struct Result { uint32_t signal; Finding f; };
bool finish_findings(uint32_t* buf, unsigned size) {
  if (size < 2041 + 50 * 13) return false;
  const auto& s = *reinterpret_cast<ProbeState*>(buf);
  auto* rows = reinterpret_cast<Result*>(buf + 2041);
  unsigned n = 0;
  for (unsigned i = 0; i < 7; ++i) {
    const auto& b = s.groups[i];
    if (b.live > maxima[i] || b.dead > maxima[i]) return false;
    for (unsigned j = 0; j < maxima[i] && j < b.live + b.dead; ++j) {
      auto& f = j < b.live ? b.refs[j] : b.data[j - b.live];
      unsigned at = n++;
      while (at && rows[at - 1].f.n < f.n) { rows[at] = rows[at - 1]; --at; }
      rows[at] = {i,f};
    }
  }
  buf[2040] = n;
  return true;
}

struct Window { double entropy; uint32_t packed, index; };
struct Crypto {
  uint32_t n, top, packed, reserved;
  double entropy, spans[16];
};
static_assert(sizeof(Crypto) == 38 * 4);
bool crypto(uint32_t* buf, unsigned size, unsigned count) {
  if (size < 38 || count > (size - 38) / 4) return false;
  auto& c = *reinterpret_cast<Crypto*>(buf);
  if (c.n > 16) c.n = 16;
  for (unsigned i = 0; i < c.n; ++i) {
    double v = c.spans[i];
    c.spans[i] = !(v >= 16) ? 16 : v > 256 ? 256 : v;
  }
  auto* windows = reinterpret_cast<Window*>(buf + 38);
  for (unsigned i = 0; i < count; ++i) {
    const auto& w = windows[i];
    if (!w.packed) continue;
    if (!c.packed || w.entropy > c.entropy) { c.entropy = w.entropy; c.top = w.index; }
    ++c.packed;
  }
  return true;
}

bool prioritize(uint32_t* buf, unsigned size, unsigned count) {
  if (count > size / 3) return false;
  auto* order = buf + count * 2;
  for (unsigned i = 0; i < count; ++i) {
    unsigned k = i;
    auto key = [buf](unsigned j) {
      const auto level = buf[2 * j + 1];
      return (buf[2 * j] ? 0 : 4) + (level == 2 ? 1u : level < 2 ? level : level == 3 ? 2u : 3u);
    };
    while (k && key(order[k - 1]) > key(i)) { order[k] = order[k - 1]; --k; }
    order[k] = i;
  }
  return true;
}

// Addresses are unsigned; subtract only after checking the lower bound.
// A region ending exactly at 2^64 still includes its final instruction.
struct Region {
  uint64_t start, length;
  bool contains(uint64_t addr) const { return addr >= start && addr - start < length; }
};

bool sample(uint32_t* buf, unsigned size, unsigned count, unsigned base, unsigned mode) {
  if (size < 8) return false;
  auto& region = *reinterpret_cast<Region*>(buf);
  auto& first = buf[4]; auto& total = buf[5]; auto& n = buf[6];
  if (mode == 0) {
    if (count > (size - 8) / 2) return false;
    auto* addresses = reinterpret_cast<const uint64_t*>(buf + 8);
    for (unsigned i = 0; i < count; ++i) {
      if (!region.contains(addresses[i])) continue;
      if (!total) first = i + base;
      ++total;
    }
    return true;
  }
  // #4044: a functionList without a region can be silently truncated.
  if (mode == 2) { buf[7] = n < total; return true; }
  n = total > 20000 ? 20000 : total;
  buf[7] = total > n;
  if (n > size - 8) return false;
  for (unsigned i = 0; i < n; ++i) {
    const auto rel = n < total ? (uint64_t(i) * (total - 1) + (n - 1) / 2) / (n - 1) : i;
    buf[8 + i] = first + static_cast<uint32_t>(rel);
  }
  return true;
}

// REG-SUMMARY-NAMES (wasm-auto-summary.test.mjs). The same address may
// occur on both sides of a 65536-symbol page boundary. Keep the last
// matching name ordinal across pages, even for unsorted symbol providers.
bool symbol_names(uint32_t* buf,unsigned size,unsigned n,unsigned base,unsigned queries) {
  if (queries > 20000 || n > 65536 || n > UINT32_MAX-base ||
      (size != 3*queries+2*n && size != 3*queries+3*n)) return false;
  const auto* starts = reinterpret_cast<const uint64_t*>(buf);
  const auto* names = starts + queries;
  auto* matches = buf + 2*(queries+n);
  const auto* invalid = size == 3*queries+3*n ? matches+queries : nullptr;
  for (unsigned i = 1; i < queries; ++i) if (starts[i] < starts[i-1]) return false;
  for (unsigned i = 0; i < n; ++i) {
    if (invalid && invalid[i]) continue;
    unsigned lo = 0, hi = queries;
    while (lo < hi) {
      const unsigned mid = (lo+hi)/2;
      if (starts[mid] < names[i]) lo = mid+1;
      else hi = mid;
    }
    if (lo < queries && starts[lo] == names[i]) matches[lo] = base+i+1;
  }
  for (unsigned i = 1; i < queries; ++i)
    if (starts[i] == starts[i-1]) matches[i] = matches[i-1];
  __builtin_memcpy(buf,matches,4*queries);
  return true;
}

struct Range {
  uint64_t start, end, bound, next;
  Region region;
  uint32_t flags, valid;
};
bool ranges(uint32_t* buf, unsigned size, unsigned count) {
  if (count > size / 14) return false;
  auto* rows = reinterpret_cast<Range*>(buf);
  for (unsigned i = 0; i < count; ++i) {
    auto& r = rows[i];
    if (!(r.flags & 1)) {
      if (!(r.flags & 2)) { r.valid = 0; continue; }
      uint64_t hi = r.region.start + r.region.length;
      if (r.bound > r.start) r.end = r.bound;
      else if (r.next > r.start && r.next - r.start <= 0x40000) {
        r.end = (r.flags & 4) && hi < r.next && hi >= r.region.start ? hi : r.next;
      } else if ((r.flags & 4) && (hi > r.start || hi < r.region.start)) {
        r.end = hi - r.start < 0x40000 ? hi : r.start + 0x40000;
      }
    }
    r.valid = r.end > r.start || (!r.end && (r.flags & 8));
  }
  return true;
}

struct Notable {
  uint64_t addr;
  double score;
  uint32_t index, recognized;
  int32_t reasons[6];
};
static_assert(sizeof(Notable) == 48);
struct Facts {
  uint64_t addr;
  double score;
  uint32_t index, flags, total, called, numeric, load, store, cmp;
};
static_assert(sizeof(Facts) == 48);

struct Top {
  Region region;
  uint32_t nr, ns, count, flags;
  Notable recognized[24], structural[12], merged[24];

  static bool precedes(const Notable& a, const Notable& b) {
    return a.score != b.score ? a.score > b.score : a.addr < b.addr;
  }
  template<unsigned N>
  static void insert(Notable (&rows)[N], uint32_t& n, const Notable& entry) {
    if (n == N && !precedes(entry,rows[N - 1])) return;
    if (n < N) ++n;
    unsigned i = n - 1;
    while (i && precedes(entry,rows[i - 1])) { rows[i] = rows[i - 1]; --i; }
    rows[i] = entry;
  }
  static int32_t points(uint32_t value, unsigned k, unsigned cap) {
    return value >= cap / k ? cap : value * k;
  }
  void add(const Facts& f) {
    Notable v{f.addr,0,f.index,0,{}};
    if (f.flags & 1) {
      if (!(f.flags & 2) || ((flags & 1) && !region.contains(f.addr))) return;
      v.recognized = 1;
      if (__builtin_isfinite(f.score)) {
        const double score = f.score * 100;
        const double floor = __builtin_floor(score);
        v.score = score - floor >= 0.5 ? floor + 1 : floor;
        if (score < 0 && v.score == 0) v.score = -0.;
      }
      insert(recognized,nr,v);
    } else if (f.total) {
      auto& p = v.reasons;
      if (f.called >= 2) p[0] = points(f.called,3,18);
      if (f.numeric) p[1] = points(f.numeric,3,12);
      if (f.load && f.store) p[2] = points(f.store,2,10);
      if (f.flags & 4) p[3] = 6;
      if (f.cmp >= 2) p[4] = 4;
      if (f.total > 1500) p[5] = -10;
      for (auto value : p) v.score += value;
      if (v.score > 6) insert(structural,ns,v);
    }
  }

  void merge() {
    // REG-SUMMARY-TOP: limit each source before merging. Repeated
    // addresses consume recognition slots; keep its record on equal scores.
    count = 0;
    unsigned a = 0, b = 0;
    while ((a < nr || b < ns) && count < 24) {
      const auto& v = b == ns || (a < nr && !precedes(structural[b],recognized[a]))
          ? recognized[a++] : structural[b++];
      unsigned k = 0;
      while (k < count && merged[k].addr != v.addr) ++k;
      if (k == count) merged[count++] = v;
    }
    // Input flags: region, structural sample, recognition present,
    // recognition complete, recognition sampled.
    flags &= 31;
    if (!(flags & 2) && (!(flags & 4) || (flags & 8))) flags |= 32;
    if (flags & 18) flags |= 64;
  }
};
static_assert(sizeof(Top) == 728 * 4);

bool notable(uint32_t* buf, unsigned size, unsigned count) {
  if (size < 728 || count > (size - 728) / 12) return false;
  auto& top = *reinterpret_cast<Top*>(buf);
  if (top.nr > 24 || top.ns > 12) return false;
  auto* facts = reinterpret_cast<const Facts*>(buf + 728);
  for (unsigned i = 0; i < count; ++i) top.add(facts[i]);
  top.merge();
  return true;
}

// REG-SUMMARY-SPANS (wasm-auto-summary.test.mjs). Retain the range plan,
// partial counters and ranking in scratch. Each round requests only the
// covered slices of the provider's kind columns, in function order.
struct KindSpan {
  uint64_t start;
  uint32_t words, covered;
};
struct Counters {
  uint32_t kinds[30], called, covered;
};
static_assert(sizeof(KindSpan)==16 && sizeof(Counters)==128 && sizeof(Range)==56);

bool structural(uint32_t* buf, unsigned size, unsigned n, unsigned spans, unsigned resume) {
  constexpr unsigned header=732;
  if (!n || n>8192 || spans>65536 || resume>1 || size<=header+46*n+4*spans) return false;
  auto& top=*reinterpret_cast<Top*>(buf);
  const unsigned base=buf[728];
  auto& first=buf[729];
  auto& stop=buf[730];
  if (top.ns>12 || top.nr>24 || base>UINT32_MAX-n) return false;
  auto* rows=reinterpret_cast<Range*>(buf+header);
  auto* stats=reinterpret_cast<Counters*>(rows+n);
  const auto* regions=reinterpret_cast<const KindSpan*>(stats+n);
  const auto* bytes=reinterpret_cast<const uint8_t*>(regions+spans);
  const unsigned capacity=4*(size-header-46*n-4*spans);
  if (!resume) {
    first=0;
    __builtin_memset(stats,0,sizeof(Counters)*n);
    for (unsigned i=0;i<n;++i) stats[i].called=rows[i].valid;
    if (!ranges(buf+header,14*n,n)) return false;
    for (unsigned i=0;i<n;++i) {
      auto& r=rows[i];
      // Reuse bound, next and region for the span ordinal, source offset,
      // remaining length and current request length after resolving ends.
      r.region.length=0;
      r.region.start=0;
      if (!r.valid) continue;
      for (unsigned j=0;j<spans;++j) {
        const auto& span=regions[j];
        if (r.start<span.start || (r.start-span.start)/4>=span.words) continue;
        // The first containing span owns the entire query, even if its
        // coverage ends inside the function. Round an unaligned end up.
        const uint64_t lo=(r.start-span.start)/4;
        const uint64_t hi=(r.end-1-span.start)/4+1;
        const unsigned limit=span.covered<span.words ? span.covered : span.words;
        const uint64_t end=hi<limit ? hi : limit;
        stats[i].covered=hi<=limit;
        r.bound=j;
        r.next=lo;
        if (lo<end) r.region.start=end-lo;
        break;
      }
    }
  } else {
    if (stop>n || first>=stop) return false;
    unsigned used=0;
    for (unsigned i=first;i<stop;++i) {
      auto& r=rows[i];
      const auto take=r.region.length;
      if (take>capacity-used || take>r.region.start) return false;
      auto& s=stats[i];
      analysis::addKindCounts(s.kinds,bytes+used,static_cast<unsigned>(take));
      used+=take;
      r.next+=take;
      r.region.start-=take;
      if (r.region.start) {
        if (i+1!=stop || !take) return false;
        break;
      }
      top.add({r.start,0,base+i,(r.flags&16) ? 4u : 0u,s.kinds[27],s.called,
               s.kinds[28],s.kinds[14],s.kinds[15],s.kinds[16]});
      first=i+1;
    }
  }
  unsigned left=capacity;
  stop=first;
  while (stop<n && left) {
    auto& request=rows[stop++].region;
    request.length=request.start<left ? request.start : left;
    left-=request.length;
  }
  if (first==n) top.merge();
  return true;
}

// Recognition provides neither structural counters nor reasons. Keep its
// three columns compact and reconstruct the source ordinal from the window
// offset. Share the same insertion, truncation and merge policy as Facts.
bool recognized_top(uint32_t* buf, unsigned size, unsigned count, unsigned base) {
  if (size<728 || count>(size-728)/5 || count>UINT32_MAX-base) return false;
  auto& top=*reinterpret_cast<Top*>(buf);
  if (top.nr>24 || top.ns>12) return false;
  const auto* addresses=reinterpret_cast<const uint64_t*>(buf+728);
  const auto* scores=reinterpret_cast<const double*>(addresses+count);
  const uint32_t* flags=buf+728+4*count;
  for (unsigned i=0;i<count;++i) {
    if (!flags[i]) continue;
    if (flags[i]!=1 && flags[i]!=3) return false;
    top.add({addresses[i],scores[i],base+i,flags[i],0,0,0,0,0,0});
  }
  top.merge();
  return true;
}

// The host exposes an address index via functionsReferencing. Retain its
// insertion order, with independent caps on strings, users and labels.
bool strings_for_functions(uint32_t* buf,unsigned size,unsigned n,unsigned base) {
  if (n>4096 || size!=1+3*n) return false;
  unsigned count=0;
  for (unsigned i=0;i<n && base<100000 && i<100000-base;++i) {
    if (buf[1+2*i] && buf[2+2*i]>=3) buf[1+count++]=i;
  }
  buf[0]=count;
  return true;
}
// REG-AUTO-VA-ROWS (wasm-auto-summary.test.mjs). Do not collapse
// addresses differing only above bit 31. Each page returns a 1-based
// first row for every valid key, or just the surviving last occurrences.
// Stable radix passes bound work even for adversarially clustered VAs.
bool address_rows(uint32_t* buf,unsigned size,unsigned n,unsigned last) {
  if (!n || n>32768 || size!=5*n || last>1) return false;
  auto* keys=buf+n;
  auto* order=keys+2*n;
  auto* tmp=order+n;
  unsigned used=0;
  for (unsigned i=0;i<n;++i) if (buf[i]) order[used++]=i;
  for (unsigned shift=0;shift<64;shift+=8) {
    unsigned pos[256]={};
    auto digit=[&](unsigned i) { return (keys[2*i+shift/32]>>(shift%32))&255; };
    for (unsigned i=0;i<used;++i) ++pos[digit(order[i])];
    unsigned start=0;
    for (auto& p:pos) { const unsigned count=p; p=start; start+=count; }
    for (unsigned i=0;i<used;++i) tmp[pos[digit(order[i])]++]=order[i];
    auto* swap=tmp; tmp=order; order=swap;
  }
  for (unsigned i=0;i<used;) {
    const unsigned first=order[i];
    unsigned end=i+1;
    while (end<used && keys[2*order[end]]==keys[2*first] &&
           keys[2*order[end]+1]==keys[2*first+1]) ++end;
    for (;i<end;++i) buf[order[i]]=last ? unsigned(i+1==end) : first+1;
  }
  return true;
}
bool string_users(uint32_t* buf,unsigned size,unsigned n,unsigned keys) {
  if (n>65536 || keys>n || size!=1+2*n+keys) return false;
  auto* counts=buf+1+2*n;
  unsigned count=0;
  for (unsigned i=0;i<n;++i) {
    const unsigned id=buf[1+2*i];
    if (id>=keys) return false;
    if (buf[2+2*i]<16 && counts[id]<16) {
      ++counts[id];
      buf[1+count++]=i;
    }
  }
  buf[0]=count;
  return true;
}
bool mutation_sites(uint32_t* buf,unsigned size,unsigned n) {
  if (n>65536 || size!=1+3*n) return false;
  auto* seen=buf+1+2*n;
  __builtin_memset(seen,0,4*n);
  unsigned count=0;
  const unsigned family=n ? buf[1] : 0;
  for (unsigned i=0;i<n;++i) {
    if (buf[1+2*i]!=family) { count=0; break; }
    const unsigned key=buf[2+2*i];
    if (key>=n) return false;
    if (!seen[key]) { seen[key]=1; buf[1+count++]=i; }
  }
  buf[0]=count;
  return true;
}
}  // namespace hex::summary

extern "C" HEX_WASM_EXPORT("hex_auto_summary")
int32_t hex_auto_summary(uint32_t* buf, uint32_t bytes, uint32_t op,
                         uint32_t count, uint32_t base, uint32_t mode) {
  const auto addr = reinterpret_cast<uintptr_t>(buf);
  if (!addr || (addr & 7) || !bytes || (bytes & 3) || bytes > (op==21 ? 4u : 1u) * 1024 * 1024) return -1;
#if defined(HEX_UNIFIED_WASM)
  const auto* arena = hex::runtime::shared_scratch_arena();
  const auto start = reinterpret_cast<uintptr_t>(arena->base());
  if (addr < start || bytes > arena->used() || addr - start > arena->used() - bytes) return -1;
#elif defined(__wasm__)
  if (uint64_t(addr) + bytes > uint64_t(__builtin_wasm_memory_size(0)) * 65536u) return -1;
#endif
  using namespace hex::summary;
  const unsigned size = bytes / 4;
  bool ok = false;
  switch (op) {
    case 1: ok = scan(buf,size,count,base,mode); break;
    case 2: ok = probes(buf,size,count); break;
    case 3: ok = finish_findings(buf,size); break;
    case 4: ok = crypto(buf,size,count); break;
    case 5: ok = prioritize(buf,size,count); break;
    case 6: ok = sample(buf,size,count,base,mode); break;
    case 7: ok = ranges(buf,size,count); break;
    case 8: ok = notable(buf,size,count); break;
    case 9: ok = map_plan(buf,size,count,base); break;
    case 10: ok = string_map(buf,size,count,base); break;
    case 22: ok = classify_stream(buf,size,count,base,mode); break;
    case 11: ok = classify(buf,size,count,base,mode); break;
    case 12: ok = class_groups(buf,size,count); break;
    case 14: ok = strings_for_functions(buf,size,count,base); break;
    case 15: ok = string_users(buf,size,count,base); break;
    case 16: ok = mutation_sites(buf,size,count); break;
    case 18: ok = recognized_top(buf,size,count,base); break;
    case 19: ok = symbol_names(buf,size,count,base,mode); break;
    case 20: ok = address_rows(buf,size,count,base); break;
    case 21: ok = structural(buf,size,count,base,mode); break;
    case 17:
      if (count==size-1) {
        unsigned kept=0;
        for (unsigned i=0;i<count;++i) if (!buf[i+1]) buf[++kept]=i;
        buf[0]=kept; ok=true;
      }
      break;
    case 13: ok = order_classes(buf,size,count,base,mode); break;
  }
  return ok ? 0 : -1;
}
