#include "hex_abi.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

extern "C" int32_t hex_arm64_field_accesses(const uint32_t*,uint32_t,uint32_t*,uint32_t);

namespace {
using U=uint32_t;
using V=uint64_t;

// [text end, output count][start, end, size, name handle, flags].
// The final row of a non-final window carries into the next window. This
// preserves independent first-name and first-extent precedence at a split.
struct Function { V start,end,size; U name,flags; };
static_assert(sizeof(Function)==32);
bool normalize(U* p, U words, U n, U flags) {
  if (4ull+8ull*n!=words) return false;
  const V hi=*reinterpret_cast<V*>(p);
  auto* rows=reinterpret_cast<Function*>(p+4);
  U used=0;
  for (U i=0;i<n;++i) {
    auto row=rows[i];
    if (row.end<=row.start) {
      if (row.size>UINT64_MAX-row.start) return false;
      row.end=row.size ? row.start+row.size : 0;
    }
    if (used && rows[used-1].start==row.start) {
      auto& prev=rows[used-1];
      if (!prev.name) prev.name=row.name;
      if (!prev.end) prev.end=row.end;
    } else {
      if (used && rows[used-1].start>row.start) return false;
      rows[used++]=row;
    }
  }
  const U done=(flags&1) && used ? used-1 : used;
  for (U i=0;i<done;++i) {
    auto& row=rows[i];
    row.flags=!row.name || !row.end;
    if (!row.end && !(flags&2)) {
      if (i+1<used) row.end=rows[i+1].start;
      else if (hi>row.start) row.end=hi;
      else if (row.start<=UINT64_MAX-4) row.end=row.start+4;
      else return false;
    }
  }
  p[2]=done;
  p[3]=used;
  return true;
}

struct Table { V start,end,prefix; U raw,kind; };
static_assert(sizeof(Table)==32);
// REG-XREF-TABLE-KEYS (wasm-auto-links.test.mjs): spans do not
// participate in identity. Preserve the first sorted (address, kind).
template<class Address,class Kind,class Store>
void indexTable(U n,U* slots,Address address,Kind kind,Store store) {
  const U count=2*n+1;
  __builtin_memset(slots,0,count*sizeof(U));
  for (U i=0;i<n;++i) {
    const V va=address(i),tag=kind(i);
    U h=U((va^(va>>32)^tag^(tag>>32))*2654435761u)%count;
    while (slots[h]) {
      const U j=slots[h]-1;
      if (address(j)==va && kind(j)==tag) break;
      h=(h+1)%count;
    }
    if (!slots[h]) slots[h]=i+1;
    store(i,slots[h]-1);
  }
}

bool tables(U* p,U words,U n,bool indexed=false) {
  if (n>65536 || words!=(indexed ? 10*n+1 : 8*n)) return false;
  auto* t=reinterpret_cast<Table*>(p);
  auto before=[](const Table& a,const Table& b) {
    if (a.start!=b.start) return a.start<b.start;
    if (a.end!=b.end) return a.end>b.end;
    return a.raw<b.raw;
  };
  auto sift=[&](U at,U count) {
    const auto row=t[at];
    while (2*at+1<count) {
      U child=2*at+1;
      if (child+1<count && before(t[child],t[child+1])) ++child;
      if (!before(row,t[child])) break;
      t[at]=t[child];
      at=child;
    }
    t[at]=row;
  };
  for (U i=0;i<n;++i) {
    if (!t[i].end || t[i].end>UINT64_MAX-t[i].start) return false;
    t[i].end+=t[i].start;
  }
  for (U i=n/2;i;--i) sift(i-1,n);
  for (U i=n;i>1;--i) {
    const auto first=t[0]; t[0]=t[i-1]; t[i-1]=first;
    sift(0,i-1);
  }
  // The input kind occupies the future prefix field. Normalize
  // signed floating-point zero before writing the running maximum.
  if (indexed) indexTable(n,p+8*n,[&](U i){return t[i].start;},
    [&](U i)->V{return t[i].prefix<<1 ? t[i].prefix : 0;},
    [&](U i,U k){t[i].kind=k;});
  V prefix=0;
  for (U i=0;i<n;++i) {
    if (prefix<t[i].end) prefix=t[i].end;
    t[i].prefix=prefix;
  }
  return true;
}

// State travels with the host's address handles across batches. Dedup keys
// are exact (function, constant address, kind) triples. Vtable and RTTI
// records retain their original multiplicity, even at the same address.
struct Link { U owner,key,tags,seen,type,kind,bases; };
static_assert(sizeof(Link)==28);
void applyLink(U* p,Link& r,U& state,bool duplicate) {
  auto tag=[](U& state,U id) {
    const U bit=1u<<(20+id);
    if (!(state&bit)) state=(state&0x0fe00000u)|bit|((state<<3)&0x001fffffu)|id;
  };
  r.seen=1;
  if (!r.type) {
    ++p[0];
    tag(state,1);
  } else if (r.type<=2) {
    ++p[1];
    tag(state,r.type);
    tag(state,3);
    r.bases=(r.bases&1)?0:(r.bases&2)?1:(r.bases&4)?2:3;
  } else if (duplicate) r.seen=0;
  else {
    ++p[2];
    if (r.kind>=1 && r.kind<=3) tag(state,3+r.kind);
  }
  r.tags=state;
}
bool link(U* p,U words,U n) {
  if (4ull+9ull*n!=words) return false;
  auto* rows=reinterpret_cast<Link*>(p+4);
  auto* tags=p+4+7*n;
  auto* seen=tags+n;
  for (U i=0;i<n;++i) {
    const auto& r=rows[i];
    if (r.owner>=n || r.key>=n || r.type>3) return false;
    tags[r.owner]=r.tags;
    seen[r.key]=r.seen;
  }
  for (U i=0;i<n;++i) {
    auto& r=rows[i];
    U& state=tags[r.owner];
    applyLink(p,r,state,seen[r.key]!=0);
    if (r.type==3) seen[r.key]=1;
  }
  return true;
}

bool policy(U* p,U words) {
  if (words!=8) return false;
  const double limit=*reinterpret_cast<double*>(p);
  const U cap=__builtin_isfinite(limit) && limit>=0 ?
    (limit>=4294967295.0 ? UINT32_MAX : static_cast<U>(limit)) : 16000000;
  const U available=p[2]/4;
  const bool scan=p[3] && p[4] && p[5] && p[6];
  p[0]=scan ? (available<cap ? available : cap) : 0;
  p[1]=scan && available>cap;
  p[2]=!scan;
  p[3]=scan && p[7];
  return true;
}
// Chunk boundary decisions for vtables (6), constants (7), jump tables
// (8) and read/modify/write pairs (9). The index breaks ties in input order.
struct Hit { U start,len,flags,stride,elem,index; };
static_assert(sizeof(Hit)==24);
V group(const Hit& r,U mode) {
  if (mode==6) return r.flags&12;
  if (mode!=7) return 0;
  return (V(r.flags)<<32)+(V(r.stride)<<16)+(r.flags==3 && r.stride?r.start%r.stride:0);
}

bool hit_before(const Hit& x,const Hit& y,U mode) {
    const V a=group(x,mode), b=group(y,mode);
    if (a!=b) return a<b;
    if (mode==2) {
      if (x.flags!=y.flags) return x.flags<y.flags;
      if (x.stride!=y.stride) return x.stride<y.stride;
    }
    if (x.start!=y.start) return x.start<y.start;
    if ((mode==7 || mode==9) && x.len!=y.len) return x.len<y.len;
    if (mode==1 && x.flags!=y.flags) return x.flags<y.flags;
    return x.index<y.index;
}

void sort_hits(Hit* t,U n,U mode) {
  auto before=[mode](const Hit& x,const Hit& y) { return hit_before(x,y,mode); };
  auto sift=[&](U at,U count) {
    const auto row=t[at];
    while (2*at+1<count) {
      U child=2*at+1;
      if (child+1<count && before(t[child],t[child+1])) ++child;
      if (!before(row,t[child])) break;
      t[at]=t[child];
      at=child;
    }
    t[at]=row;
  };
  for (U i=1;i<n;++i) if (before(t[i],t[i-1])) {
    for (U j=n/2;j;--j) sift(j-1,n);
    for (U j=n;j>1;--j) {
      const auto first=t[0]; t[0]=t[j-1]; t[j-1]=first;
      sift(0,j-1);
    }
    break;
  }
}

// Merge only the safe prefix of two sorted pages. An exhausted page may
// have a successor with a key before the opposite page's remaining keys.
bool hit_order(U* p,U words,U n,U mode,bool merge) {
  if (!(mode==1 || mode==2 || (mode>=6 && mode<=9))) return false;
  if (!merge) {
    if (6ull*n!=words) return false;
    sort_hits(reinterpret_cast<Hit*>(p),n,mode);
    return true;
  }
  if (2ull+12ull*n!=words || !p[0] || p[0]>=n) return false;
  auto* rows=reinterpret_cast<Hit*>(p+2);
  const U split=p[0];
  U i=0,j=split;
  while (i<split && j<n) {
    const U out=n+i+j-split;
    rows[out]=hit_before(rows[j],rows[i],mode) ? rows[j++] : rows[i++];
  }
  p[0]=i;
  p[1]=j-split;
  return true;
}

// The streaming form receives globally sorted hits, with the preceding
// unfinished row first. Retain the unrounded 64-bit end across boundaries:
// a merged vtable's integer entry count alone cannot represent that end.
bool merge_hits(U* p,U words,U n,U mode,U width,bool streaming=false) {
  const U header=streaming?6:1;
  if (header+6ull*n!=words || mode<6 || mode>9 || (mode==6 && width!=4 && width!=8)) return false;
  auto* t=reinterpret_cast<Hit*>(p+header);
  if (!streaming) sort_hits(t,n,mode);
  const bool final=!streaming || p[3];
  U used=streaming ? p[2] : 0;
  if (streaming && (used>1 || used>=n)) return false;
  V end=used ? (V(p[5])<<32)|p[4] : 0;
  for (U i=used;i<n;++i) {
    const auto row=t[i];
    const U unit=mode==6 ? (row.flags&8 ? 4 : width) : (row.flags==3 ? row.stride : row.elem);
    const V next=row.start+V(row.len)*(mode==6 ? unit : 1);
    if (used) {
      auto& last=t[used-1];
      if (mode<8 && row.start<end && group(last,mode)==group(row,mode)) {
        if (!unit) return false;
        if (next>end) end=next;
        // REG-MERGE-SPAN-WIDE: overlapping 3 GiB rows at 0 and 2 GiB span 5 GiB,
        // which a 32-bit length cannot hold. Reject the request; do not wrap the length.
        const V span=(end-last.start)/(mode==6?unit:1);
        if (span>0xffffffffu) return false;
        last.len=U(span);
        if (mode==6) last.flags=(last.flags&15)|(row.flags&2);
        continue;
      }
      if (mode>=8 && row.start==last.start && (mode==8 || row.len==last.len)) {
        if (__builtin_popcount(row.flags&255)>__builtin_popcount(last.flags&255) ||
            (mode==9 && (row.flags&1) && !(last.flags&1))) last=row;
        continue;
      }
    }
    t[used++]=row;
    end=next;
  }
  if (streaming) {
    p[2]=!final;
    p[3]=mode<8 ? mode-5 : 0;
    p[4]=U(end);
    p[5]=U(end>>32);
  } else if (mode<8) sort_hits(t,used,mode-5);
  const U complete=used-!final;
  if (mode==7) for (U i=0;i<complete;++i) {
    const U unit=t[i].flags==3 ? t[i].stride : t[i].elem;
    if (!unit) return false;
    t[i].elem=t[i].len/unit;
  }
  p[0]=complete;
  return true;
}

// REG-X86-RMW-MERGE (tests/wasm-auto-links.test.mjs). Relative offsets
// are local to this packet. A later overlapping chunk can replace a hit
// at the same (load, store) with a larger flags byte. For example 6 then
// 1 keeps 6 on x86, whereas the ARM clamp rule would choose 1.
bool x86_rmw(U* p,U words,U n,U groups) {
  if (!n || n>65536 || !groups || groups>n || words!=3+3*groups+11*n) return false;
  const U limit=p[0],cut=p[2];
  if (limit>262144 || p[1]>1) return false;
  U truncated=p[1];
  const U* src=p+3;
  auto* rows=reinterpret_cast<Hit*>(p+3+3*groups+5*n);
  U remaining=n,used=0;
  for (U g=0;g<groups;++g) {
    const U start=src[0],count=src[1],guard=src[2]&255,cap=src[2]>>8;
    if (!count || count>remaining || guard>16 || start>0x7fffffffu || start>=cut) return false;
    // A saturated leaf may have omitted hits, even if all returned rows
    // were duplicates. The carry is not a scan and has no scanner cap.
    if (!cap) {
      if (g || start || guard) return false;
    } else {
      if (cap>16384 || count>cap) return false;
      if (count==cap) truncated=1;
    }
    remaining-=count;
    src+=3;
    for (U i=0;i<count;++i,src+=5) {
      // Every scanner hit has load <= arithmetic <= store. Check before
      // rebasing so a bad carry cannot wrap into an unrelated low offset.
      if (src[0]>src[4] || src[4]>src[1] || src[1]>=960*1024) return false;
      if (src[0]<guard) continue;
      // Mode 9 orders the load/store pair by input ordinal on a tie.
      // The remaining words carry the packed attributes, disp and arithmetic offset.
      rows[used]={start+src[0],start+src[1],src[3],src[2],start+src[4],used};
      ++used;
    }
  }
  if (remaining) return false;
  sort_hits(rows,used,9);
  U done=0,kept=0;
  for (U i=0;i<used;) {
    auto best=rows[i++];
    while (i<used && rows[i].start==best.start && rows[i].len==best.len) {
      if (((rows[i].flags>>16)&255)>((best.flags>>16)&255)) best=rows[i];
      ++i;
    }
    // Once the sorted prefix fills the budget, later rows cannot enter
    // it. A duplicate can still improve a retained row in the next page.
    if (kept==limit) { truncated=1; break; }
    const U delta=best.start<cut ? 0 : cut;
    if (best.start<cut) ++done;
    auto* out=p+3+5*kept++;
    out[0]=best.start-delta;
    out[1]=best.len-delta;
    out[2]=best.stride;
    out[3]=best.flags;
    out[4]=best.elem-delta;
  }
  p[0]=done;
  p[1]=truncated;
  p[2]=kept-done;
  return true;
}

// One request spans multiple input blocks. Return only selected hits, and
// carry independent per-offset limits through the caller-owned state.
// [limit:f64, found, emitted, full, capped][queries][words][events][hits][hash]
struct Query { double size; U disp,count; };
static_assert(sizeof(Query)==16);
bool field_access(U* p,U words,U n,U m,bool packet) {
  if (n>16384 || !m || m>65536 || words!=7+6*m+17*n) return false;
  const double limit=*reinterpret_cast<double*>(p);
  // C9-006 (tests/wasm-auto-links.test.mjs). A limit of -1 would
  // mark an empty query full. Zero and omitted (NaN) retain the default.
  if (limit<0) return false;
  const double cap=limit!=limit || !limit ? 2000 : limit>4000 ? 4000 : limit;
  auto* queries=reinterpret_cast<Query*>(p+6);
  auto* code=p+6+4*m;
  auto* events=code+n;
  auto* out=events+4*n;
  auto* slots=out+12*n;
  const U capacity=2*m+1;
  __builtin_memset(slots,0,capacity*sizeof(U));
  auto lookup=[slots,capacity,queries](U disp) -> U& {
    U i=(disp*2654435761u)%capacity;
    while (slots[i] && queries[slots[i]-1].disp!=disp) i=i+1==capacity?0:i+1;
    return slots[i];
  };
  for (U i=0;i<m;++i) {
    if (queries[i].count>4000) return false;
    auto& slot=lookup(queries[i].disp);
    if (!slot) slot=i+1;
  }
  const auto count=hex_arm64_field_accesses(code,n,events,n);
  if (count<0 || U(count)>n) return false;
  U used=0;
  for (U i=0;i<U(count);++i) {
    const auto* e=events+4*i;
    const U total=e[2]&255, element=e[2]>>8, flags=e[3];
    const U width=element ? element : total;
    const bool rmw=(flags&512)!=0;
    for (U k=0;k<(element ? 2u : 1u);++k) {
      const U slot=lookup(e[1]+k*element);
      if (!slot) continue;
      auto& q=queries[slot-1];
      const bool pair=element && !k && q.size==total;
      if (q.size>0 && !pair && q.size!=width && !(q.size>8 && width==8)) continue;
      // RMW contributes a read followed by a write. A limit may split them.
      for (U j=0;j<(rmw ? 2u : 1u) && q.count<cap;++j) {
        const bool load=rmw ? !j : (flags&256)!=0;
        // REG-FIELD-PACKET (scan-parallel-equivalence.test.mjs). The
        // ordinal is cumulative for a given request slot, even if an RMW
        // is split at its cap or there are pages with no matches. Slot
        // indices fit 16 bits, counts never exceed 4000.
        out[3*used]=(slot-1) | (packet ? q.count<<16 : 0u);
        out[3*used+1]=e[0];
        out[3*used+2]=(flags&~256u)|(U(load)<<8)|((pair?total:width)<<16);
        ++q.count; ++used;
      }
    }
  }
  U full=0;
  for (U i=0;i<m;++i) full+=queries[i].count>=cap;
  p[2]+=used;
  p[3]=used;
  p[4]=full==m;
  p[5]=full!=0;
  return true;
}
bool tableKeys(U* p,U words,U n) {
  if (n>65536 || words!=7ull*n+1) return false;
  const auto* values=reinterpret_cast<const V*>(p);
  auto* keys=p+4*n;
  indexTable(n,keys+n,[&](U i){return values[2*i];},[&](U i){return values[2*i+1];},
    [&](U i,U k){keys[i]=k;});
  return true;
}

// Constant sites arrive in monotonically increasing PC order, so owner
// ordinals never decrease. The last owner for each table suffices across
// batches. The Wasm owner lookup supplies global ordinals directly.
bool indexedLinks(U* p,U words,U n,U tables) {
  if (tables>65536 || n>16384 || words!=5ull+11ull*n+tables) return false;
  auto* rows=reinterpret_cast<Link*>(p+4);
  auto* slots=p+4+9*n;
  auto* last=slots+2*n+1;
  const U count=2*n+1;
  __builtin_memset(slots,0,count*sizeof(U));
  for (U i=0;i<n;++i) {
    auto& r=rows[i];
    if (r.owner==UINT32_MAX || r.type>3) return false;
    const U owner=r.owner;
    U h=(owner*2654435761u)%count;
    while (slots[h] && rows[slots[h]-1].seen!=owner) h=(h+1)%count;
    if (!slots[h]) slots[h]=i+1;
    r.owner=slots[h]-1;
    r.seen=owner;
    if (r.type==3) {
      if (r.key>=tables || last[r.key]>owner+1) return false;
      r.type=last[r.key]==owner+1 ? 4 : 3;
      last[r.key]=owner+1;
    }
  }
  for (U i=0;i<n;++i) {
    auto& r=rows[i];
    r.key=i;
    r.seen=r.type==4;
    if (r.seen) r.type=3;
  }
  return link(p,4+9*n,n);
}

// REG-XREF-COMPACT (tests/wasm-auto-links.test.mjs). Two identical
// constant sites for owner 7 emit a single handle. Preserve the full
// per-table state at the tail for the following window. Three output
// words per admitted event never overwrite an unread seven-word row.
bool compactLinks(U* p,U words,U n,U tables) {
  if (!indexedLinks(p,words,n,tables)) return false;
  const auto* rows=reinterpret_cast<const Link*>(p+4);
  U count=0;
  for (U i=0;i<n;++i) {
    const auto row=rows[i];
    if (!row.seen) continue;
    auto* out=p+4+3*count++;
    out[0]=i;
    out[1]=row.tags;
    out[2]=row.bases;
  }
  p[3]=count;
  return true;
}

// REG-XREF-RESIDENT (tests/wasm-auto-links.test.mjs). The range
// snapshot, tags and table cursors share a private instance. Resolve
// every site before projecting only admitted events; four output words
// cannot overtake an unread four-word site, including across gaps.
bool resolveLinks(U* p,U words,U n,U ranges) {
  if (!n || n>16384 || !ranges || ranges>196608 || words<5ull*ranges+1) return false;
  auto* tags=p+4*ranges;
  auto* cursor=tags+ranges;
  const U tables=*cursor++;
  if (tables>65536 || words!=5ull*ranges+1+tables+4+4*n) return false;
  auto* header=cursor+tables;
  auto* events=header+4;
  const auto* keys=reinterpret_cast<const V*>(p);
  // The export also accepts direct packets. Validate before writing
  // any counters or cursors, even when no event visits the bad span.
  for (U i=0;i<ranges;++i) {
    const V start=keys[2*i],end=keys[2*i+1];
    if ((i && start<keys[2*i-2]) || (end && end<=start)) return false;
  }
  U used=0;
  for (U i=0;i<n;++i) {
    const auto* row=events+4*i;
    const V va=V(row[0])|(V(row[1])<<32);
    const U type=row[2]&3, payload=row[2]>>2;
    if (type==3 ? payload>=tables : payload>7) return false;
    U lo=0,hi=ranges;
    while (lo<hi) {
      const U mid=(lo+hi)/2;
      if (keys[2*mid]<=va) lo=mid+1; else hi=mid;
    }
    if (!lo || (keys[2*lo-1] && va>=keys[2*lo-1])) continue;
    const U owner=lo-1;
    if (type==3) {
      if (cursor[payload]>lo) return false;
      if (cursor[payload]==lo) continue;
      cursor[payload]=lo;
    }
    Link event{owner,0,0,0,type,row[3],type==3?0:payload};
    applyLink(header,event,tags[owner],false);
    auto* out=events+4*used++;
    out[0]=i;
    out[1]=owner;
    out[2]=event.tags;
    out[3]=event.bases;
  }
  header[3]=used;
  return true;
}

// REG-XREF-EVENTS (tests/wasm-auto-links.test.mjs). The wire supplies
// four words per hit. Expand backwards into scratch so owner 7's second
// table reference can be rejected without overwriting its prior tags.
bool eventLinks(U* p,U words,U n,U tables) {
  if (tables>65536 || n>16384 || words!=5ull+11ull*n+tables) return false;
  for (U i=n;i;--i) {
    const auto* in=p+4+4*(i-1);
    const U type=in[2]&3, payload=in[2]>>2;
    if (type==3 ? payload>=tables : payload>7) return false;
    const Link r{in[0],type==3?payload:0,in[1],0,type,in[3],type==3?0:payload};
    __builtin_memcpy(p+4+7*(i-1),&r,sizeof(r));
  }
  return compactLinks(p,words,n,tables);
}

// Match sorted starts with sorted names, preserving the first matching
// source row across duplicate addresses, including at a window boundary.
// REG-XREF-COLUMNS (tests/wasm-auto-links.test.mjs). Standard symbol
// tables have strict function starts, but names may repeat an address.
// Join the first name and close open ranges in a single forward pass.
bool functionColumns(U* p,U words,U n,U m) {
  if (!n || words!=2ull+5ull*n+2ull*m) return false;
  auto* values=reinterpret_cast<V*>(p);
  const V hi=values[0];
  const auto* starts=values+1;
  auto* ends=values+1+n;
  const auto* names=ends+n;
  auto* ids=p+2+4*n+2*m;
  for (U j=1;j<m;++j) if (names[j]<names[j-1]) return false;
  U j=0;
  for (U i=0;i<n;++i) {
    const V at=starts[i];
    if (i && starts[i-1]>=at) return false;
    while (j<m && names[j]<at) ++j;
    ids[i]=j<m && names[j]==at ? j+1 : 0;
    if (ends[i]>at) continue;
    if (i+1<n) ends[i]=starts[i+1];
    else if (hi>at) ends[i]=hi;
    else if (at<=UINT64_MAX-4) ends[i]=at+4;
    else return false;
  }
  return true;
}

bool symbolNames(U* p,U words,U n,U m) {
  if (words!=2ull+3ull*n+2ull*m || !n || !m) return false;
  const auto* starts=reinterpret_cast<V*>(p+2);
  const auto* names=starts+n;
  auto* output=p+2+2*n+2*m;
  U i=0,j=0;
  while (i<n && j<m) {
    if (names[j]<starts[i]) ++j;
    else {
      output[i]=names[j]==starts[i] ? j+1 : 0;
      ++i;
    }
  }
  p[0]=i; p[1]=j;
  return true;
}
} // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_xref")
HexStatus hex_auto_xref(uint32_t* p,uint32_t bytes,uint32_t cmd,uint32_t n,uint32_t flags) {
  const uintptr_t addr=reinterpret_cast<uintptr_t>(p);
  if (!addr || (addr&7) || !bytes || (bytes&3) || bytes>8*1024*1024) return HEX_ERR_INVALID_ARG;
#if defined(HEX_UNIFIED_WASM)
  const auto* a=hex::runtime::shared_scratch_arena();
  const auto base=reinterpret_cast<uintptr_t>(a->base());
  if (addr<base || bytes>a->used() || addr-base>a->used()-bytes) return HEX_ERR_INVALID_ARG;
#elif defined(__wasm__)
  if (uint64_t(addr)+bytes>uint64_t(__builtin_wasm_memory_size(0))*65536u) return HEX_ERR_INVALID_ARG;
#endif
  const U words=bytes/4;
  bool ok=false;
  switch (cmd) {
    case 1: ok=normalize(p,words,n,flags); break;
    case 2: ok=tables(p,words,n); break;
    case 3: ok=link(p,words,n); break;
    case 4: ok=policy(p,words); break;
    case 6: case 7: case 8: case 9:
      ok=merge_hits(p,words,n,cmd,flags); break;
    case 11: case 40: ok=field_access(p,words,n,flags,cmd==40); break;
    case 12: case 13: ok=hit_order(p,words,n,flags,cmd==13); break;
    case 14: if (words>=6) ok=merge_hits(p,words,n,flags,p[1],true); break;
    case 15: ok=indexedLinks(p,words,n,flags); break;
    case 16: ok=tableKeys(p,words,n); break;
    case 19: ok=functionColumns(p,words,n,flags); break;
    case 20: ok=!flags && tables(p,words,n,true); break;
    case 17: ok=symbolNames(p,words,n,flags); break;
    case 18: ok=compactLinks(p,words,n,flags); break;
    case 23: ok=x86_rmw(p,words,n,flags); break;
    case 22: ok=resolveLinks(p,words,n,flags); break;
    case 21: ok=eventLinks(p,words,n,flags); break;
    case 10: {
      if (bytes<20 || n>bytes-20) break;
      const auto* roles=reinterpret_cast<const uint8_t*>(p+5);
      for (U i=0;i<n;++i) if (roles[i]<=4) ++p[roles[i]];
      ok=true;
      break;
    }
    case 5: {
      if (words<2 || 2ull*n+2!=words) break;
      const auto* addresses=reinterpret_cast<V*>(p+2);
      p[0]=p[1]=1;
      for (U i=1;i<n;++i) {
        if (addresses[i]<addresses[i-1]) p[0]=0;
        if (addresses[i]<=addresses[i-1]) p[1]=0;
      }
      ok=true;
      break;
    }
  }
  return ok ? HEX_OK : HEX_ERR_INVALID_ARG;
}
