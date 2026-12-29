#include "hex_abi.hpp"
#include "hex_demangle.hpp"
#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {
using U=uint32_t;
using A=uint64_t;
bool valid(uint8_t* block,U bytes) {
  const auto p=reinterpret_cast<uintptr_t>(block);
  if(!p || (p&7) || bytes>8u*1024u*1024u) return false;
#if defined(HEX_UNIFIED_WASM)
  auto* a=hex::runtime::shared_scratch_arena();
  const auto base=reinterpret_cast<uintptr_t>(a->base());
  return p>=base && bytes<=a->used() && p-base<=a->used()-bytes;
#elif defined(__wasm__)
  return A(p)+bytes<=A(__builtin_wasm_memory_size(0))*65536u;
#else
  return true;
#endif
}
struct Range { double start,end;U known,id; };

// REG-RTTI-COLUMNS (tests/stripped-rtti-resolver.test.mjs). Slot
// 65536 of a primary table must not alias slot 0 of a secondary table.
// Keep table and slot in separate columns, widening both together.
struct SlotColumns {
  U* data;
  bool wide;
  U get(U i) const {
    return wide ? data[i] : reinterpret_cast<const uint16_t*>(data)[i];
  }
  void put(U i,U value) {
    if(wide) data[i]=value;
    else reinterpret_cast<uint16_t*>(data)[i]=uint16_t(value);
  }
};
} // namespace
extern "C" uint32_t hex_scan_arm64_vtable_refs_state(
    const uint8_t*,U,U,U,const U*,U,const A*,U,U*,U,A*);

namespace {
// REG-VTABLE-RESIDENT (wasm-rtti-xref-pipeline.test.mjs). Keep the sorted
// ranges, address dictionary and ADRP registers in one lease. The host only
// has to read the next byte window and the populated prefix of hits.
constexpr U windowBytes=256*1024;
struct ScanCursor { U count,first,last,lo,hi,sorted; A state[33]; };
static_assert(sizeof(ScanCursor)==36*8);
int32_t scanWindow(uint8_t* block,U bytes,A va,U n,U v,U mode,U len);
}

// Chunked ARM64 scan. Carry the live ADRP page registers over a split
// inside one function only. Calls for whole functions start with zero state.
extern "C" HEX_WASM_EXPORT("hex_auto_vtable_refs")
int32_t hex_auto_vtable_refs(uint8_t* block,U bytes,A va,U n,U v,U capacity,U len) {
  if(capacity&0x80000000u) return scanWindow(block,bytes,va,n,v,capacity&0x7fffffffu,len);
  if(!valid(block,bytes) || n>1000000 || v>1000000 || capacity>1000000 ||
     !n || !v || !capacity || !len || len>bytes || bytes!=8*(33+n+v+capacity)+len) return -1;
  A* state=reinterpret_cast<A*>(block);
  const A* tables=state+33;
  const auto* ranges=reinterpret_cast<const U*>(tables+v);
  auto* out=reinterpret_cast<U*>(block+8*(33+v+n));
  auto* code=block+bytes-len;
  return hex_scan_arm64_vtable_refs_state(code,len,va,va>>32,ranges,n,tables,v,out,capacity,state);
}

// Stable sort also handles overlapping and duplicate function descriptors.
// Suppressed functions still delimit their predecessors.
extern "C" HEX_WASM_EXPORT("hex_auto_vtable_ranges")
int32_t hex_auto_vtable_ranges(uint8_t* block,U bytes,U n,double va,U length,U tables) {
  if(!valid(block,bytes) || n>262144 || bytes!=32*n || !__builtin_isfinite(va)) return -1;
  auto* rows=reinterpret_cast<Range*>(block);
  // REG-VTABLE-PACKED (wasm-rtti-xref-pipeline.test.mjs). A known
  // function at +24 still bounds its predecessor. Preserve the first
  // duplicate's size before sorting. The final work column protects
  // flags from the backward expansion of contiguous address pairs.
  const bool resident=tables==5;
  if(tables==4 || resident) {
    const auto* pairs=reinterpret_cast<const double*>(block);
    auto* flags=block+28*n;
    __builtin_memcpy(flags,block+16*n,n);
    for(U i=0;i<n;++i) if(flags[i]>3) return -1;
    for(U i=n;i;) {
      --i;
      const double start=pairs[2*i], value=pairs[2*i+1];
      const double end=(flags[i]&2) && value>0 ? start+value : value;
      rows[i]={start,end,U(flags[i]&1),0};
    }
    tables=2;
  }
  // REG-RTTI-SLOT-PLAN. Sections can start above 2^53 and duplicate
  // mappings retain input order. The last matching start wins.
  const bool sections=tables==3;
  const auto* addresses=reinterpret_cast<const A*>(block);
  auto less=[&](U i,U j) {
    return sections ? addresses[3*i]<addresses[3*j] : rows[i].start<rows[j].start;
  };
  const bool plan=tables==2;
  if(plan) tables=0;
  auto* ids=reinterpret_cast<U*>(rows+n);
  auto* tmp=ids+n;
  U count=0;
  bool sorted=true;
  for(U i=0;i<n;++i) {
    if(!sections && (!__builtin_isfinite(rows[i].start) || (!tables && !(rows[i].start>=va && rows[i].start<va+length)))) continue;
    if(count && less(i,ids[count-1])) sorted=false;
    ids[count++]=i;
  }
  if(!sorted) for(U width=1;width<count;width*=2) {
    for(U a=0;a<count;a+=2*width) {
      U mid=a+width,end=mid+width;
      if(mid>count) mid=count;
      if(end>count) end=count;
      U l=a,r=mid;
      for(U i=a;i<end;++i) {
        const bool right=l==mid || (r<end && less(ids[r],ids[l]));
        tmp[i]=right?ids[r++]:ids[l++];
      }
    }
    __builtin_memcpy(ids,tmp,count*4);
  }
  if(sections) return 0x40000000|count;
  U used=0;
  for(U i=0;i<count;) {
    const auto id=ids[i++];
    auto& row=rows[id];
    while(i<count && rows[ids[i]].start==row.start) ++i;
    if(!tables) {
      if(row.known) continue;
      if(!(row.end>row.start)) row.end=i<count?rows[ids[i]].start:va+length;
      if(row.end>va+length) row.end=va+length;
      if(row.end-row.start<4) continue;
      row.end-=va;
      row.start-=va;
    }
    ids[used++]=id;
  }
  if(!plan) return used;
  // REG-RTTI-RANGE-PLAN (tests/wasm-rtti-xref-pipeline.test.mjs):
  // two overlapping 160 KiB functions fit a 256 KiB byte window but
  // require separate hit buffers. Limit both extent and summed lengths.
  // Gather into the discarded known/id pairs first so a permutation
  // never overwrites a source interval that has not yet been read.
  constexpr U limit=256*1024;
  for(U i=0;i<used;++i) {
    const auto& source=rows[ids[i]];
    if(!(source.start>=0 && source.end<=length && source.end>=source.start+4)) return -1;
    rows[i].known=U(source.start);
    rows[i].id=U(source.end);
  }
  auto* spans=reinterpret_cast<U*>(block);
  for(U i=0;i<used;++i) {
    const U pair[]={rows[i].known,rows[i].id};
    __builtin_memcpy(spans+2*i,pair,sizeof(pair));
  }
  if(resident) return 0x40000000|used;
  auto* batches=spans+2*used;
  U groups=0;
  for(U i=0;i<used;) {
    const U start=spans[2*i];
    U end=spans[2*i+1], total=end-start, last=i+1;
    if(total<=limit) while(last<used) {
      const U a=spans[2*last], b=spans[2*last+1];
      if(b-start>limit || b-a>limit-total) break;
      total+=b-a;
      if(b>end) end=b;
      ++last;
    }
    auto* group=batches+4*groups++;
    group[0]=last;
    group[1]=start;
    group[2]=end;
    group[3]=total>limit?limit/4:(total+3)/4;
    for(;i<last;++i) {
      spans[2*i]-=start;
      spans[2*i+1]-=start;
    }
  }
  if(n) tmp[0]=groups;
  // Distinguish a plan from an older engine's plain id list.
  return 0x40000000|used;
}

namespace {
// Keep the public registry's ordinal even when vtable addresses arrive
// in class order. REG-VTABLE-RESIDENT covers reversed addresses.
void orderVtables(A* keys,U* ids,U n) {
  bool ordered=true;
  for(U i=0;i<n;++i) {
    ids[i]=i;
    if(i && keys[i-1]>keys[i]) ordered=false;
  }
  if(ordered) return;
  auto swap=[&](U a,U b) {
    const A key=keys[a]; keys[a]=keys[b]; keys[b]=key;
    const U id=ids[a]; ids[a]=ids[b]; ids[b]=id;
  };
  auto sift=[&](U i,U end) {
    for(U child=2*i+1;child<end;child=2*i+1) {
      if(child+1<end && keys[child]<keys[child+1]) ++child;
      if(keys[i]>=keys[child]) break;
      swap(i,child);
      i=child;
    }
  };
  for(U i=n/2;i;--i) sift(i-1,n);
  for(U i=n;i>1;--i) { swap(0,i-1); sift(0,i-1); }
}

int32_t scanWindow(uint8_t* block,U bytes,A va,U n,U v,U mode,U len) {
  if (!n || n>262144 || !v || v>262144 || !len || mode>1 ||
      !valid(block,bytes)) return -1;
  const U size=8*(n+36)+12*v+3*windowBytes;
  if(bytes!=(size>32*n ? size : 32*n)) return -1;
  auto* spans=reinterpret_cast<U*>(block);
  auto& page=*reinterpret_cast<ScanCursor*>(block+8*n);
  auto* tables=reinterpret_cast<A*>(&page+1);
  auto* ids=reinterpret_cast<U*>(tables+v);
  auto* code=reinterpret_cast<uint8_t*>(ids+v);
  auto* hits=reinterpret_cast<U*>(code+windowBytes);
  U used=0;
  if (!mode) {
    const auto status=hex_auto_vtable_ranges(block,32*n,n,double(va),len,5);
    if (status<0x40000000) return -1;
    page={};
    page.count=status-0x40000000;
  } else {
    const U first=page.first, last=page.last, lo=page.lo, hi=page.hi;
    if (page.count>n || first>=last || last>page.count ||
        lo>=hi || hi>len || hi-lo>windowBytes) return -1;
    U part[]={0,hi-lo};
    auto* ranges=spans+2*first;
    const U origin=ranges[0], end=ranges[1];
    if (end<=origin || end>len) return -1;
    const bool split=end-origin>windowBytes;
    if (split) {
      if (last!=first+1 || lo<origin || hi>end || (lo-origin)%windowBytes ||
          (hi<end && hi-lo!=windowBytes)) return -1;
      ranges=part;
    } else {
      U remaining=windowBytes;
      for (U i=first;i<last;++i) {
        auto& a=spans[2*i]; auto& b=spans[2*i+1];
        if (a<lo || b>hi || b<=a || b-a>remaining) return -1;
        remaining-=b-a;
        a-=lo; b-=lo;
      }
    }
    if (!page.sorted) {
      orderVtables(tables,ids,v);
      page.sorted=1;
    }
    const A pc=va+lo;
    used=hex_scan_arm64_vtable_refs_state(code,hi-lo,pc,pc>>32,ranges,last-first,
                                          tables,v,hits,windowBytes/4,page.state);
    if (used>windowBytes/4) return -1;
    for (U j=0;j<used;++j) {
      auto& i=hits[2*j];
      auto& key=hits[2*j+1];
      if (i>=last-first || key>=v || ids[key]>=v) return -1;
      key=ids[key];
      i=split ? origin : lo+ranges[2*i];
    }
    if (split && hi<end) {
      page.lo=hi;
      page.hi=end-hi>windowBytes ? hi+windowBytes : end;
      return used;
    }
    page.first=last;
    page.state[32]=0;
  }
  if (page.first==page.count) { page.lo=page.hi=0; return used; }
  const U lo=spans[2*page.first], end=spans[2*page.first+1];
  if (lo>=end || end>len) return -1;
  page.lo=lo;
  page.hi=end-lo>windowBytes ? lo+windowBytes : end;
  page.last=page.first+1;
  U total=end-lo;
  while (total<windowBytes && page.last<page.count) {
    const U a=spans[2*page.last],b=spans[2*page.last+1];
    if (a<lo || b<=a || b>len) return -1;
    if (b-lo>windowBytes || b-a>windowBytes-total) break;
    if (b>page.hi) page.hi=b;
    total+=b-a;
    ++page.last;
  }
  return used;
}
}

// A constructor belongs to a class derived from every other class it
// initializes. A virtual implementation belongs to their common base.
// Secondary-table slots never replace a matching primary slot.
extern "C" HEX_WASM_EXPORT("hex_auto_rtti_owners")
int32_t hex_auto_rtti_owners(uint8_t* block,U bytes,U n,U parents,U words,U mode) {
  if(!valid(block,bytes) || n>200000 || parents>1500000 || words>2000000 || mode>5 ||
     bytes!=4*(n*7+1+parents+words)) return -1;
  auto* offsets=reinterpret_cast<U*>(block);
  auto* bases=offsets+n+1;
  auto* data=bases+parents;
  auto* stamp=data+words;
  auto* pos=stamp+n;
  auto* seen=pos+n;
  auto* stack=seen+n;
  auto* depth=stack+n;
  auto* pool=depth+n;
  for(U i=0;i<n;++i) if(offsets[i]>offsets[i+1] || offsets[i+1]>parents) return -1;
  for(U i=0;i<parents;++i) if(bases[i]>=n) return -1;
  __builtin_memset(stamp,0,3*n*4);
  // REG-RTTI-PACKED-OWNERS (tests/stripped-rtti-resolver.test.mjs).
  // Walk the index's existing reverse chains instead of expanding them to
  // triples in JS. A next position must precede its head, including after
  // rehash. Preserve both the per-group bound and the former work windows.
  const bool packed=mode>=3, columns=mode>=4, wide=mode==5;
  U size=0,tables=0,slots=0,visitedSlots=0,shared=0,window=0;
  U *types=nullptr,*secondary=nullptr,*keys=nullptr,*heads=nullptr,*links=nullptr,*ids=nullptr;
  if(packed) {
    if(words<3) return -1;
    size=data[0]; tables=data[1]; slots=data[2];
    if(!size || !tables || tables>(wide?1000000u:65535u) || size>1000000 || slots>1000000 ||
       words!=3+2*(size+tables)+(3+wide)*slots) return -1;
    types=data+3;
    secondary=types+tables;
    keys=secondary+tables;
    heads=keys+size;
    links=heads+size;
    ids=links+(2+wide)*slots;
  }
  const U step=columns?1:2;
  SlotColumns meta{columns?links+slots:nullptr,wide};
  U group=0,seq=0,work=60000000;
  for(U cur=0;cur<(packed?size:words);) {
    ++group;
    U used=0,count=0;
    auto admit=[&](U id,U index,U pass) {
      if(stamp[id]!=group) {
        stamp[id]=group;pos[id]=index;pool[used++]=id;
      } else if((!pass || mode==2) && index<pos[id]) pos[id]=index;
    };
    if(packed) {
      if(!keys[cur]) { ++cur;continue; }
      for(U pass=0;pass<2;++pass) {
        for(U p=heads[cur];p!=UINT32_MAX;p=links[step*p]) {
          if(p>=slots || (links[step*p]!=UINT32_MAX && links[step*p]>=p)) return -1;
          if(!pass && (++visitedSlots>slots || ++count>133332)) return -1;
          const U table=columns?meta.get(p):links[2*p+1]>>16;
          const U index=columns?meta.get(slots+p):links[2*p+1]&65535;
          if(table>=tables || types[table]>=n) return -1;
          if((secondary[table]!=0)==pass) admit(types[table],index,pass);
        }
      }
      if(!count) return -1;
      if(window+3+count*3>400000) { window=0;work=60000000; }
      window+=3+count*3;
    } else {
      if(words-cur<3) return -1;
      count=data[cur];
      if(!count || count>(words-cur-3)/3) return -1;
      const auto* r=data+cur+3;
      for(U pass=0;pass<2;++pass) {
        if(mode==2 && pass && used) break;
        for(U i=0;i<count;++i) {
          if(r[3*i]>=n) return -1;
          if((r[3*i+2]!=0)==pass) admit(r[3*i],r[3*i+1],pass);
        }
      }
    }
    auto traverse=[&](U start) {
      stack[0]=start;depth[0]=0;
      U top=1,visited=0,reached=0;
      seen[start]=++seq;
      while(top && (mode || visited<128)) {
        const U x=stack[--top],d=depth[top];
        if(mode && d>=64) continue;
        for(U j=offsets[x];j<offsets[x+1];++j) {
          if(!work) return UINT32_MAX;
          --work;
          U b=bases[j];
          if(seen[b]==seq) continue;
          seen[b]=seq;
          if(stamp[b]==group) ++reached;
          stack[top]=b;depth[top++]=d+1;
          ++visited;
        }
      }
      return reached;
    };
    U choice=UINT32_MAX;
    if(used==1) choice=pool[0];
    else {
      for(U i=0;i<used;++i) {
        U reached=traverse(pool[i]);
        if(reached==UINT32_MAX) return -1;
        if(!mode && reached==used-1) { choice=pool[i];break; }
        if(mode && !reached) {
          if(choice!=UINT32_MAX) { choice=UINT32_MAX;break; }
          choice=pool[i];
        }
      }
      if(mode && choice!=UINT32_MAX) for(U i=0;i<used;++i) if(pool[i]!=choice) {
        if(traverse(pool[i])==UINT32_MAX) return -1;
        if(seen[choice]!=seq) { choice=UINT32_MAX;break; }
      }
    }
    const U slot=pos[choice==UINT32_MAX?pool[0]:choice];
    if(packed) {
      heads[cur]=slot;
      if(choice==UINT32_MAX) {
        __builtin_memcpy(ids+shared,pool,4*used);
        shared+=used;
        keys[cur]=0u-used;
      } else keys[cur]=choice;
      ++cur;
    } else {
      data[cur]=choice;
      data[cur+1]=slot;
      data[cur+2]=used;
      __builtin_memcpy(data+cur+3,pool,4*used);
      cur+=3+3*count;
    }
  }
  return packed ? int32_t(0x40000000|shared) : 0;
}

namespace {
struct Segment { A start,end; };
struct Slot { A target;U index,bind; };
struct AddressSpace {
  const Segment* ranges;
  U sections,stride,encoding,fmt,pac;
  A image,lo,hi;
  U section(A va) const {
    U l=0,r=sections;
    while(l<r) {
      const U m=(l+r)/2;
      if(va<ranges[m].start) r=m;
      else l=m+1;
    }
    return l && va<ranges[l-1].end ? l : 0;
  }
  bool known(A va) const {
    return (va>=lo && va<hi) || section(va);
  }
  A decode(A raw,A slot,bool& bind) const {
    const bool fast=encoding==3;
    const bool arm=fmt==1 || fmt==7 || fmt==9 || fmt==10 || fmt==12;
    A target=0;
    bind=false;
    if(raw) {
      if(fast) {
        bind=raw>>63;
        if(!(raw&0xfff00000000ULL)) target=image+U(raw);
      } else if(encoding==2) {
        const auto displacement=static_cast<int32_t>(raw);
        if(displacement>0 || slot>=A(-int64_t(displacement))) target=slot+displacement;
      } else if(stride==4) target=raw;
      else if(arm) {
        bind=raw&(1ULL<<62);
        if(raw>>63) target=image+U(raw);
        else {
          target=(raw&0x7ffffffffffULL)+((fmt==7 || fmt==9 || fmt==12)?image:0);
          if(!pac) target|=(raw>>43)<<56;
        }
      } else if(encoding==1 || fmt==2 || fmt==6) {
        bind=raw>>63;
        if(raw&0xfffffffffULL) {
          target=(raw&0xfffffffffULL)+((encoding==1 || fmt==6)?image:0);
          if(!pac) target|=(raw>>36)<<56;
        }
      } else {
        target=pac?raw&0xffffffffffffULL:raw;
        if(!known(target)) {
          target=0;
          if(image) {
            bind=raw>>63;
            if(raw&0xfffffffffULL) target=image+(raw&0xfffffffffULL);
          }
        }
      }
    }
    return bind?0:target;
  }
};

// [sections][table, typeinfo] markers followed by [table, typeinfo,
// entry count, encoding] queries. Pages reduce their exclusive limits
// in place, so a marker on a later page can still shorten a scan.
struct Query { A table,type; double count; U encoding,pad; };
static_assert(sizeof(Query)==32);
int32_t plan_slots(uint8_t* block,U bytes,U n,U width,U markers,U sections,U max,U fast,A safe) {
  if(!max || !n || !markers || n>131072 || markers>262144 ||
     sections>100000 || bytes!=16*(sections+markers)+52*n) return -1;
  AddressSpace space{reinterpret_cast<const Segment*>(block),sections,0,0,0,0,0,0,0};
  auto* keys=reinterpret_cast<A*>(block+16*sections);
  const auto* queries=reinterpret_cast<const Query*>(keys+2*markers);
  auto* limits=reinterpret_cast<U*>(block+16*(sections+markers)+32*n);
  U used=0;
  for(U i=0;i<markers;++i) {
    const A table=keys[2*i], type=keys[2*i+1];
    if(table>=2*width) keys[used++]=table-2*width;
    if(type) keys[used++]=type;
  }
  // REG-RTTI-SLOT-PLAN (stripped-rtti-resolver.test.mjs). A marker
  // at +12 stops a relative32 table but never an eight-byte table.
  // Order by alignment first, then address, and query both residues for
  // four-byte slots. This avoids walking arbitrarily many unaligned keys.
  auto less=[](A a,A b) { return ((a^b)&7) ? (a&7)<(b&7) : a<b; };
  auto sift=[&](U i,U end) {
    const auto key=keys[i];
    for(U child=2*i+1;child<end;child=2*i+1) {
      if(child+1<end && less(keys[child],keys[child+1])) ++child;
      if(!less(key,keys[child])) break;
      keys[i]=keys[child];
      i=child;
    }
    keys[i]=key;
  };
  for(U i=used/2;i;--i) sift(i-1,used);
  for(U i=used;i>1;--i) {
    const A last=keys[i-1];
    keys[i-1]=keys[0];
    keys[0]=last;
    sift(0,i-1);
  }
  U unique=0;
  for(U i=0;i<used;++i)
    if(!unique || keys[i]!=keys[unique-1]) keys[unique++]=keys[i];
  for(U i=0;i<n;++i) {
    const auto& q=queries[i];
    if(q.encoding>2 || !(q.count>=0 && q.count<=9007199254740991.)) return -1;
    const U stride=q.encoding==2 ? 4 : width;
    const bool truncated=q.count>=double(max)+1;
    const U minimum=truncated ? max : U(q.count);
    limits[n+i]=space.section(q.table);
    limits[2*n+i]=space.section(q.type);
    limits[3*n+i]=minimum;
    limits[4*n+i]=stride | (truncated?16:0) |
        (fast && q.encoding==1 && q.table<=safe ? 32 : 0);
    for(U delta=0;delta<8;delta+=stride) {
      const A first=q.table+A(minimum)*stride+delta;
      if(first<q.table) break;
      U l=0,r=unique;
      while(l<r) {
        const U m=(l+r)/2;
        if(less(keys[m],first)) l=m+1;
        else r=m;
      }
      if(l==unique || ((keys[l]^first)&7)) continue;
      const A stop=(keys[l]-q.table)/stride;
      if(stop<limits[i]) limits[i]=U(stop);
    }
  }
  return 0x40000000|n;
}

// REG-RTTI-BATCH (tests/stripped-rtti-resolver.test.mjs). Chained
// tables [target, hole, bind] emit slot indices 0 and 2, with each table
// retaining its own minimum and terminator. In-place row counts become
// exclusive ends in the output columns consumed by LazyRttiFunctionMap.
int32_t packed_slots(uint8_t* block,U bytes,U tables,U capacity,A first,A image,A lo,A hi,U mode) {
  const bool wide=mode==7, columns=mode!=5;
  const U limit=wide?250000:65535;
  if(!tables || tables>65535 || capacity>250000 || bytes!=tables*8+capacity*(mode==6?16:20) ||
     first>UINT32_MAX || first+tables>(wide?UINT32_MAX:65535u) || lo<=image || hi<=lo || hi-image>0x3fffffffu) return -1;
  auto* rows=reinterpret_cast<U*>(block);
  const auto* input=reinterpret_cast<const A*>(rows+2*tables);
  auto* offsets=reinterpret_cast<U*>(block+8*(tables+capacity));
  auto* packed=offsets+capacity;
  SlotColumns meta{packed,wide};
  AddressSpace space{nullptr,0,8,3,0,0,image,lo,hi};
  U start=0,used=0;
  for(U i=0;i<tables;++i) {
    const U length=rows[2*i],minimum=rows[2*i+1];
    if(length>limit || length>capacity-start || (!wide && minimum>limit)) return -1;
    for(U j=0;j<length;++j) {
      bool bind=false;
      const A target=space.decode(input[start+j],0,bind);
      if(!bind && (target<lo || target>=hi)) {
        if(j>=minimum) break;
        continue;
      }
      offsets[used]=bind ? UINT32_MAX : U(target-image);
      if(columns) {
        meta.put(used,U(first+i));
        meta.put(capacity+used,j);
      } else {
        packed[2*used]=UINT32_MAX;
        packed[2*used+1]=(U(first+i)<<16)|j;
      }
      ++used;
    }
    start+=length;
    rows[2*i]=used;
  }
  return start==capacity ? int32_t(0x40000000|used) : -1;
}

} // namespace

// Decode absolute/PAC, relative, chained64 and authenticated arm64e entries.
// A bad word is a hole inside the advertised range, a terminator after it.
extern "C" HEX_WASM_EXPORT("hex_auto_rtti_slots")
int32_t hex_auto_rtti_slots(uint8_t* block,U bytes,U n,U guaranteed,U stride,U encoding,U fmt,U pac,
                            A table,A image,A lo,A hi,U sections) {
  if(!valid(block,bytes) || (stride!=4 && stride!=8)) return -1;
  if(encoding>=5 && encoding<=7 && stride==8)
    return packed_slots(block,bytes,n,guaranteed,table,image,lo,hi,encoding);
  if(encoding==4) return plan_slots(block,bytes,n,stride,sections,fmt,guaranteed,pac,table);
  const bool planned=(encoding&8)!=0;
  encoding&=~8u;
  if(n>250000 || sections>100000 || encoding>3 ||
     bytes!=sections*16+n*((planned?16:17)+stride)) return -1;
  auto* ranges=reinterpret_cast<const Segment*>(block);
  auto* out=reinterpret_cast<Slot*>(block+sections*16);
  const auto* src=block+16*(sections+n);
  const auto* boundary=src+n*stride;
  const bool fast=encoding==3;
  AddressSpace space{ranges,sections,stride,encoding,fmt,pac,image,lo,hi};
  U used=0;
  for(U i=0;i<n;++i) {
    if(!planned && i>=guaranteed && boundary[i]) break;
    A raw=0;
    __builtin_memcpy(&raw,src+i*stride,stride);
    bool bind=false;
    // B9-002: REL32 in slot 1 with stride 8 is relative to table+8
    // (arm64_scan_contracts), even though only four offset bytes are used.
    const A target=space.decode(raw,table+stride*i,bind);
    if(!bind && (!target || (hi>lo?target<lo || target>=hi:!space.known(target)))) {
      if(i>=guaranteed) break;
      continue;
    }
    out[used++]={bind?0:fast?target-image:target,i,U(bind)};
  }
  return used;
}

// Build the same open-addressing chain layout as LazyRttiFunctionMap.
// Each batch resumes from the previous table and global slot position.
extern "C" HEX_WASM_EXPORT("hex_auto_rtti_index")
int32_t hex_auto_rtti_index(uint8_t* block,U bytes,U n,U size,U first,U count) {
  if(!valid(block,bytes) || !size || (size&(size-1)) || size>1000000 || n>1000000) return -1;
  // REG-RTTI-PROJECTION (stripped-rtti-resolver.test.mjs). Emit the
  // live function keys in final hash order once. In particular a collision
  // after rehash must point at the new slot, never its former position.
  if(first==UINT32_MAX) {
    if(n>65536 || count>size || n>size-count || bytes!=24+16*n) return -1;
    const auto* bounds=reinterpret_cast<const A*>(block);
    auto* result=reinterpret_cast<A*>(block+24);
    const auto* source=reinterpret_cast<const U*>(block+24+8*n);
    auto* ids=reinterpret_cast<U*>(block+24+12*n);
    U used=0;
    for(U i=0;i<n;++i) {
      const U key=source[i];
      if(!key || key==UINT32_MAX) continue;
      const A va=bounds[0]+key;
      if(va<bounds[0] || va<bounds[1] || va>=bounds[2]) return -1;
      ids[used]=count+i;
      result[used++]=va;
    }
    return used;
  }
  const bool grow=first==UINT32_MAX-1;
  // REG-RTTI-INDEX-WINDOW (tests/stripped-rtti-resolver.test.mjs).
  // One repeated key never fills the table. Stop on actual occupancy
  // instead of limiting each upload to the remaining free bucket count.
  // Return the consumed prefix and overwrite only that prefix with links.
  const bool window=!grow && (count>>31);
  if(window) count&=0x7fffffffu;
  const U limit=(size*3)/4;
  if(count>size || (grow ? n!=size/2 || count!=0 : first>0x7fffffffu-n)) return -1;
  if(window ? !n || count>=limit || bytes!=8*size+4*(n+1) : bytes!=8*(n+size)) return -1;
  auto* keys=reinterpret_cast<U*>(block);
  auto* heads=keys+size;
  auto* target=heads+size;
  auto* next=window?target:target+n;
  U budget=20000000;
  if(grow) __builtin_memset(keys,0,8*size);
  U i=0;
  for(;i<n && (!window || count<limit);++i) {
    const U k=target[i];
    if(grow && !k) continue;
    if(!grow) next[i]=UINT32_MAX;
    if(k==UINT32_MAX) continue;
    if(!k) return -1;
    U h=((k>>2)*2654435761u)&(size-1);
    while(keys[h] && keys[h]!=k) {
      if(!budget--) return -1;
      h=(h+1)&(size-1);
    }
    if(!keys[h]) { keys[h]=k;++count; }
    else if(grow) return -1;
    else next[i]=heads[h];
    heads[h]=grow ? next[i] : first+i;
  }
  if(window) {
    target[n]=i;
    return 0x40000000|count;
  }
  return count;
}

namespace {
bool digit(uint8_t c) { return c>='0' && c<='9'; }
bool alpha(uint8_t c) { return (c>='a' && c<='z') || (c>='A' && c<='Z') || c=='_'; }
bool prefix(const uint8_t* s,U len,const char* expected) {
  for(U i=0;expected[i];++i) if(i>=len || s[i]!=expected[i]) return false;
  return true;
}
bool contains(const uint8_t* s,U len,const char* pattern) {
  for(U i=0;i<len;++i) if(prefix(s+i,len-i,pattern)) return true;
  return false;
}
// The length of a substitution, template parameter, closure ordinal,
// constructor or literal. Its digits do not start a name.
U code(const uint8_t* s,U i,U n) {
  U p=i+1;
  auto digits=[&] { while(p<n && digit(s[p])) ++p; };
  if(s[i]=='S' || s[i]=='T') {
    while(p<n && (digit(s[p]) || (s[i]=='S' && s[p]>='A' && s[p]<='Z'))) ++p;
    return p<n && s[p]=='_' ? p+1-i : 0;
  }
  if(s[i]=='E' && p<n && digit(s[p])) {
    digits();
    return p<n && s[p]=='_' ? p+1-i : 0;
  }
  if((s[i]=='C' || s[i]=='D') && p+1<n && s[p]>='0' && s[p]<='5' && s[p+1]=='E') return 2;
  if(s[i]=='L' && p<n && s[p]>='a' && s[p]<='z') {
    if(++p<n && s[p]=='n') ++p;
    const U first=p;
    digits();
    return p>first && p<n && s[p]=='E' ? p+1-i : 0;
  }
  return 0;
}

// REG-RTTI-CLOSURE-NAME (tests/rtti-closure-names.test.mjs). The class of a
// closure is a wrapper template around a function-local type, and its whole
// C++ spelling holds the signature and the allocator too. Keep the path of the
// scopes that own it: Function<void ()>::LF<Shop::open(int)::$_0> becomes
// Function::LF::Shop::open::$_0. Parameters, template arguments beside the
// closure and std's private wrappers are types it uses, not scopes it is in.
struct ScopePath {
  const uint8_t* s;
  uint8_t* out;
  U limit,used=0;
  bool fits(U n) const { return n<=limit-used; }
  static bool word(uint8_t c) { return alpha(c) || digit(c) || c=='$'; }
  U operator_name(U i,U end) const {
    if(!prefix(s+i,end-i,"operator") || (i && word(s[i-1])) || (i+8<end && word(s[i+8]))) return 0;
    U n=8;
    while(i+n<end && s[i+n]==' ') ++n;
    if(prefix(s+i+n,end-i-n,"()") || prefix(s+i+n,end-i-n,"[]")) return n+2;
    while(i+n<end && (s[i+n]=='<' || s[i+n]=='>' || s[i+n]=='=' || s[i+n]=='-' || s[i+n]=='+' || s[i+n]=='*' ||
        s[i+n]=='/' || s[i+n]=='%' || s[i+n]=='^' || s[i+n]=='&' || s[i+n]=='|' || s[i+n]=='~' ||
        s[i+n]=='!' || s[i+n]==',')) ++n;
    return n;
  }
  // "-[Shop buy:with:]": the space and the colons are part of the name.
  U objc_method(U i,U end) const {
    if((s[i]!='-' && s[i]!='+') || i+1>=end || s[i+1]!='[') return 0;
    for(U p=i+2;p<end;++p) if(s[p]==']') return p+1-i;
    return 0;
  }
  // The index behind the bracket that closes the one at i.
  U closing(U i,U end) const {
    U depth=0;
    while(i<end) {
      if(const U n=operator_name(i,end)) { i+=n;continue; }
      const auto c=s[i++];
      if(c=='<' || c=='(') ++depth;
      else if((c=='>' || c==')') && !--depth) break;
    }
    return i;
  }
  // Does the text name a type that lives inside a function?
  bool local(U i,U end) const {
    while(i<end) {
      if(prefix(s+i,end-i,"(anonymous namespace)")) { i+=21;continue; }
      if(const U n=objc_method(i,end)) { i+=n;continue; }
      if((s[i]=='$' && i+2<end && s[i+1]=='_' && digit(s[i+2])) ||
         prefix(s+i,end-i,"'lambda") || prefix(s+i,end-i,"'unnamed")) return true;
      if(s[i]==')') {
        U j=i+1;
        if(prefix(s+j,end-j," const")) j+=6;
        while(j<end && (s[j]==' ' || s[j]=='&')) ++j;
        if(prefix(s+j,end-j,"::")) return true;
      }
      ++i;
    }
    return false;
  }
  bool closure_tail() const {
    U i=used;
    while(i && out[i-1]!=':') --i;
    return prefix(out+i,used-i,"lambda") || prefix(out+i,used-i,"$_");
  }
  void append(const uint8_t* text,U n) {
    if(!fits(n+2)) return;
    if(used) { out[used++]=':';out[used++]=':'; }
    __builtin_memcpy(out+used,text,n);
    used+=n;
  }
  void walk(U i,U end,U depth=0) {
    const U origin=used;
    U scope=i;
    while(i<end) {
      const U start=i;
      U stop=i,args=0,args_end=0;
      bool quoted=false,restart=false;
      while(i<end && !prefix(s+i,end-i,"::")) {
        if(prefix(s+i,end-i,"(anonymous namespace)")) { i+=21;stop=i;continue; }
        if(const U n=objc_method(i,end)) { i+=n;stop=i;continue; }
        if(const U n=operator_name(i,end)) {
          i+=n;
          // A conversion operator is named by a type, which can hold spaces.
          if(i<end && s[i-1]==' ') while(i<end && s[i]!='(') i=s[i]=='<'?closing(i,end):i+1;
          stop=i;
          continue;
        }
        const auto c=s[i];
        if(c=='<') {
          args=i+1;
          i=closing(i,end);
          args_end=i-1;
          if(args_end<args || s[args_end]!='>') args=0;
          continue;
        }
        if(c=='(') {  // a parameter list ends the component
          i=closing(i,end);
          while(i<end && !prefix(s+i,end-i,"::")) ++i;
          break;
        }
        // A template function is printed behind its return type.
        if(c==' ') { ++i;restart=true;break; }
        if(c=='\'') quoted=true;
        ++i;
        if(c=='&' || c=='*') continue;
        if(!args) stop=i;
      }
      if(restart) { used=origin;scope=i;continue; }
      if(quoted && stop>start+2) {
        // 'lambda' is the first closure of the scope, 'lambda0' the second.
        U p=start+1;
        while(p<stop && alpha(s[p])) ++p;
        append(s+start+1,p-start-1);
        U ordinal=0;
        const bool numbered=p<stop && digit(s[p]);
        while(p<stop && digit(s[p]) && ordinal<100000) ordinal=ordinal*10+s[p++]-'0';
        if(numbered) {
          uint8_t text[8];
          U n=8;
          for(ordinal+=2;ordinal;ordinal/=10) text[--n]='0'+ordinal%10;
          if(fits(9-n)) {
            out[used++]='#';
            __builtin_memcpy(out+used,text+n,8-n);
            used+=8-n;
          }
        }
      } else if(!(stop-start==10 && prefix(s+start,10,"operator()") && closure_tail())) {
        U inner=0,inner_end=0;
        if(args && depth<16) for(U p=args,q=args;q<=args_end && !inner_end;) {
          if(q==args_end || s[q]==',') {
            if(local(p,q)) { inner=p;inner_end=q; }
            p=++q;
          } else if(const U n=operator_name(q,args_end)) q+=n;
          else q=s[q]=='<' || s[q]=='(' ? closing(q,args_end) : q+1;
        }
        const bool hidden=prefix(s+start,stop-start,"__");
        // std::__1::__function::__func<closure, ...> adds nothing to the path.
        if(hidden && inner_end && prefix(s+scope,end-scope,"std::")) used=origin;
        if(!hidden) append(s+start,stop-start);
        if(inner_end) {
          while(inner<inner_end && s[inner]==' ') ++inner;
          walk(inner,inner_end,depth+1);
        } else if(args && !hidden && !contains(s+args,args_end-args,"(") && fits(args_end-args+2)) {
          __builtin_memcpy(out+used,s+args-1,args_end-args+2);
          used+=args_end-args+2;
        }
      }
      if(i<end) i+=2;
    }
  }
};
} // namespace

// Parse an ASCII _ZTS spelling. Simple names avoid a demangler allocation.
// LLVM handles templates, substitutions and local scopes. The bounded reader
// below serves native tools and the few spellings that LLVM rejects.
static int32_t parse_name(uint8_t* block,U length) {
  auto* out=block+304;
  auto* parts=reinterpret_cast<U*>(block+16704);
  const auto* raw=block+2;
  U n=0;
  while(n<length && raw[n]) {
    if(raw[n]<32 || raw[n]>126) return 0;
    ++n;
  }
  if(n==length || !n) return 0;
  parts[0]=n;
  const U skip=raw[0]=='*';
  const auto* s=raw+skip;
  n-=skip;
  if(!n) return 0;
  U used=0;
  auto append=[&](const uint8_t* str,U len) {
    if(used) { out[used++]=':';out[used++]=':'; }
    __builtin_memcpy(out+used,str,len);
    used+=len;
  };
  const bool nested=s[0]=='N' && s[n-1]=='E';
  const U end=n-nested;
  U i=nested;
  while(i<end && digit(s[i]) && s[i]!='0') {
    U len=0;
    while(i<end && digit(s[i]) && len<=end) len=len*10+s[i++]-'0';
    if(len>end-i) { used=0;break; }
    append(s+i,len);
    i+=len;
    if(!nested) break;
  }
  if(i!=end) used=0;
  // The freestanding LLVM demangler belongs to the unified WASM link.
  // Native tools omit *_wasm.cpp and use the bounded component reader below.
#if defined(HEX_UNIFIED_WASM)
  if(!used) {
    const U pad=prefix(s,n,"_Z") || prefix(s,n,"__Z")?0:2;
    if(pad) { block[skip]='_';block[skip+1]='Z'; }
    if(hex_demangle_symbol(s-pad,n+pad,out,16384,&used)) used=0;
    if(used && used<8192 && ScopePath{out,nullptr,0}.local(0,used)) {
      __builtin_memcpy(out+8192,out,used);
      ScopePath path{out+8192,out,8192};
      path.walk(0,used);
      used=path.used;
    }
  }
#endif
  if(!used) {
    const bool st=n>2 && prefix(s,n,"St");
    if(st || s[0]=='N' || s[0]=='Z' || (digit(s[0]) && s[0]!='0')) {
      if(st) append(reinterpret_cast<const uint8_t*>("std"),3);
      i=st?2:!digit(s[0]);
      U count=st;
      for(U step=0;step<128 && count<12 && i<n;++step) {
        // REG-RTTI-CLOSURE-NAME: S1_, T0_, E1_, C2E and Lj4E hold numbers that
        // are not lengths. "...ES1_S3_E3$_0" gave the components _, _ and _E3.
        if(const U number=code(s,i,n)) i+=number;
        else if(digit(s[i]) && s[i]!='0') {
          const U start=i;
          U len=0;
          while(i<n && digit(s[i]) && len<=n) len=len*10+s[i++]-'0';
          if(len<=n-i) {
            if(!prefix(s+i,len,"__")) { append(s+i,len);++count; }
            i+=len;
          } else i=start+1;
        } else if(prefix(s+i,n-i,"Ul")) {
          append(reinterpret_cast<const uint8_t*>("lambda"),6);++count;i+=2;
        } else ++i;
      }
    }
    if(!used) {
      if(!alpha(s[0])) return 0;
      for(i=0;i<n;++i) if(!alpha(s[i]) && !digit(s[i]) && s[i]!=':' && s[i]!='<' &&
         s[i]!='>' && s[i]!=',' && s[i]!=' ') return 0;
      append(s,n);
    }
  }
  parts[1]=used;
  U depth=0,start=0,count=0;
  for(i=0;i<=used && count<32;++i) {
    if(i==used || (!depth && count<31 && prefix(out+i,used-i,"::"))) {
      U stop=i;
      while(start<stop && out[start]==' ') ++start;
      while(stop>start && out[stop-1]==' ') --stop;
      if(stop>start) { parts[2+count*2]=start;parts[3+count*2]=stop-start;++count; }
      ++i;start=i+1;
    } else if(prefix(out+i,used-i,"operator") && (!i || (!alpha(out[i-1]) && !digit(out[i-1]) && out[i-1]!='$'))) {
      i+=7;
      while(i+1<used && out[i+1]==' ') ++i;
      if(i+2<used && out[i+1]=='-' && out[i+2]=='>') i+=2;
      else while(i+1<used && (out[i+1]=='<' || out[i+1]=='>' || out[i+1]=='=')) ++i;
    } else if(out[i]=='<') ++depth;
    else if(out[i]=='>' && depth) --depth;
  }
  return count+1;
}

extern "C" HEX_WASM_EXPORT("hex_auto_rtti_name")
int32_t hex_auto_rtti_name(uint8_t* block,U bytes,U length) {
  if(!valid(block,bytes)) return -1;
  if(length<=257 && bytes==17000) return parse_name(block,length);
  // One independent demangler output buffer per row. The final two words
  // follow the 66 component fields, outside the demangler's writable span.
  const U count=length^0x40000000;
  if(!count || count>256 || bytes!=17000*count) return -1;
  for(U i=0;i<count;++i) {
    auto* row=block+17000*i;
    auto* tail=reinterpret_cast<U*>(row+16992);
    if(tail[0]>257) return -1;
    tail[1]=parse_name(row,tail[0]);
  }
  return length;
}

// The descriptor contains a vptr, name pointer and either one base or a
// bounded VMI table. The caller resolves external bind ordinals and checks
// that each proposed base has an addressable typeinfo header.
static int32_t parse_type(AddressSpace space,A va,U len,U fast,bool locate,A* out) {
  const U header=locate ? 432 : 296;
  const auto* src=reinterpret_cast<const uint8_t*>(out)+header;
  auto* locations=reinterpret_cast<U*>(out+37);
  const U stride=space.stride,fmt=space.fmt;
  __builtin_memset(out,0,header);
  if(len<2*stride) return 0;
  auto read=[&](U off,U width) {
    A v=0;
    __builtin_memcpy(&v,src+off,width);
    return v;
  };
  bool bind=false;
  const A raw=read(0,stride);
  out[1]=space.decode(raw,va,bind);
  if(bind) out[2]=1+(raw&((fmt==1 || fmt==7 || fmt==9 || fmt==10)?0xffff:0xffffff));
  if(fast) space.pac=1;
  out[0]=space.decode(read(stride,stride),va+stride,bind);
  if(!out[0]) return 0;
  if(locate) locations[0]=space.section(out[0]);
  const U field=2*stride;
  if(len<field+stride) return 1;
  A single=space.decode(read(field,stride),va+field,bind);
  if(single!=va) out[3]=single;
  if(locate) locations[1]=space.section(out[3]);
  if(len<field+8 || read(field,4)>3) return 1;
  const U count=read(field+4,4);
  if(count>32 || len<field+8+count*2*stride) return 1;
  for(U j=0;j<count;++j) {
    U off=field+8+j*2*stride;
    A base=space.decode(read(off,stride),va+off,bind);
    const A flags=read(off+stride,stride);
    const int64_t delta=(stride==4?int64_t(int32_t(flags)):int64_t(flags))>>8;
    if(!base || base==va || (flags&255)>3 || delta< -0x100000 || delta>0x100000) return 1;
    out[5+j]=base;
    if(locate) locations[2+j]=space.section(base);
  }
  out[4]=count;
  return 1;
}

extern "C" HEX_WASM_EXPORT("hex_auto_rtti_type")
int32_t hex_auto_rtti_type(uint8_t* block,U bytes,A va,A image,A lo,A hi,U stride,U encoding,
                          U fmt,U pac,U sections,U len,U fast) {
  if(!valid(block,bytes) || sections>100000 || 16*sections>bytes || (stride!=4 && stride!=8)) return -1;
  AddressSpace space{reinterpret_cast<const Segment*>(block),sections,stride,encoding,fmt,pac,image,lo,hi};
  auto* data=block+16*sections;
  if(fast==4 || fast==5) {
    // [va, length, encoding, 432 decoded bytes, 536 input bytes]. A
    // missing name pointer denotes a rejected descriptor, as in scalar mode.
    if(!len || len>256 || bytes!=16*sections+984*len || encoding>1) return -1;
    for(U i=0;i<len;++i) {
      auto* row=reinterpret_cast<A*>(data+984*i);
      const auto* meta=reinterpret_cast<const U*>(row+1);
      if(meta[0]>536 || meta[1]>2) return -1;
      space.encoding=meta[1];
      // REG-RTTI-BATCH: absolute 0x20000 points to Cat under numeric
      // format 6 but Box under string "6". Preserve the strict JS flag
      // separately from the ABI's integer coercion (resolver test).
      space.fmt=(!space.encoding && encoding && fmt==6) ? 0 : fmt;
      parse_type(space,row[0],meta[0],fast==5 && space.encoding==1,true,row+2);
    }
    return 0x40000000|len;
  }
  const bool locate=(fast&2)!=0;
  if(len>536 || bytes!=16*sections+(locate?432:296)+len) return -1;
  return parse_type(space,va,len,fast&1,locate,reinterpret_cast<A*>(data));
}

extern "C" HEX_WASM_EXPORT("hex_auto_rtti_bases")
int32_t hex_auto_rtti_bases(uint8_t* block,U bytes,U single,U multiple) {
  if(!valid(block,bytes)) return -1;
  const bool vmi=contains(block,bytes,"__vmi_class_type_info");
  const bool si=contains(block,bytes,"__si_class_type_info");
  const bool plain=!vmi && !si && contains(block,bytes,"__class_type_info");
  auto select=[&](bool one,bool many) {
    if(plain) return 0;
    if(!vmi && one) return 1;
    return (vmi || !si) && many?2:0;
  };
  // A bind symbol is often repeated across thousands of types. Resolve
  // all four base availability combinations once for the exact spelling.
  if(single==UINT32_MAX && multiple==UINT32_MAX) {
    U result=0x40000000;
    for(U i=0;i<4;++i) result|=U(select(i&1,i&2))<<(2*i);
    return result;
  }
  return select(single,multiple);
}
