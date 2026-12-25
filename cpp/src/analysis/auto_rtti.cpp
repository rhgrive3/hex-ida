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
} // namespace
extern "C" uint32_t hex_scan_arm64_vtable_refs_state(
    const uint8_t*,U,U,U,const U*,U,const A*,U,U*,U,A*);

// Chunked ARM64 scan. Carry the live ADRP page registers over a split
// inside one function only. Calls for whole functions start with zero state.
extern "C" HEX_WASM_EXPORT("hex_auto_vtable_refs")
int32_t hex_auto_vtable_refs(uint8_t* block,U bytes,A va,U n,U v,U capacity,U len) {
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
  const bool plan=tables==2;
  if(plan) tables=0;
  auto* rows=reinterpret_cast<Range*>(block);
  auto* ids=reinterpret_cast<U*>(rows+n);
  auto* tmp=ids+n;
  U count=0;
  bool sorted=true;
  for(U i=0;i<n;++i) {
    if(!__builtin_isfinite(rows[i].start) || (!tables && !(rows[i].start>=va && rows[i].start<va+length))) continue;
    if(count && rows[i].start<rows[ids[count-1]].start) sorted=false;
    ids[count++]=i;
  }
  if(!sorted) for(U width=1;width<count;width*=2) {
    for(U a=0;a<count;a+=2*width) {
      U mid=a+width,end=mid+width;
      if(mid>count) mid=count;
      if(end>count) end=count;
      U l=a,r=mid;
      for(U i=a;i<end;++i) {
        const bool right=l==mid || (r<end && rows[ids[r]].start<rows[ids[l]].start);
        tmp[i]=right?ids[r++]:ids[l++];
      }
    }
    __builtin_memcpy(ids,tmp,count*4);
  }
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

// A constructor belongs to a class derived from every other class it
// initializes. A virtual implementation belongs to their common base.
// Secondary-table slots never replace a matching primary slot.
extern "C" HEX_WASM_EXPORT("hex_auto_rtti_owners")
int32_t hex_auto_rtti_owners(uint8_t* block,U bytes,U n,U parents,U words,U mode) {
  if(!valid(block,bytes) || n>200000 || parents>1500000 || words>2000000 || mode>2 ||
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
  U group=0,seq=0,work=60000000;
  for(U cur=0;cur<words;) {
    ++group;
    if(words-cur<3) return -1;
    const U count=data[cur];
    if(!count || count>(words-cur-3)/3) return -1;
    auto* r=data+cur+3;
    U used=0;
    for(U pass=0;pass<2;++pass) {
      if(mode==2 && pass && used) break;
      for(U i=0;i<count;++i) {
        const U id=r[3*i];
        if(id>=n) return -1;
        if((r[3*i+2]!=0)!=pass) continue;
        if(stamp[id]!=group) {
          stamp[id]=group;pos[id]=i;pool[used++]=id;
        } else if((!pass || mode==2) && r[3*i+1]<r[3*pos[id]+1]) pos[id]=i;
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
    data[cur]=choice;
    data[cur+1]=r[3*pos[choice==UINT32_MAX?pool[0]:choice]+1];
    data[cur+2]=used;
    __builtin_memcpy(r,pool,4*used);
    cur+=3+3*count;
  }
  return 0;
}

namespace {
struct Segment { A start,end; };
struct Slot { A target;U index,bind; };
struct AddressSpace {
  const Segment* ranges;
  U sections,stride,encoding,fmt,pac;
  A image,lo,hi;
  bool known(A va) const {
    if(va>=lo && va<hi) return true;
    U l=0,r=sections;
    while(l<r) {
      const U m=(l+r)/2;
      if(va<ranges[m].start) r=m;
      else l=m+1;
    }
    return l && va<ranges[l-1].end;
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

} // namespace

// Decode absolute/PAC, relative, chained64 and authenticated arm64e entries.
// A bad word is a hole inside the advertised range, a terminator after it.
extern "C" HEX_WASM_EXPORT("hex_auto_rtti_slots")
int32_t hex_auto_rtti_slots(uint8_t* block,U bytes,U n,U guaranteed,U stride,U encoding,U fmt,U pac,
                            A table,A image,A lo,A hi,U sections) {
  if(!valid(block,bytes) || n>250000 || sections>100000 || (stride!=4 && stride!=8) ||
      bytes!=sections*16+n*(17+stride)) return -1;
  auto* ranges=reinterpret_cast<const Segment*>(block);
  auto* out=reinterpret_cast<Slot*>(block+sections*16);
  const auto* src=block+16*(sections+n);
  const auto* boundary=src+n*stride;
  const bool fast=encoding==3;
  AddressSpace space{ranges,sections,stride,encoding,fmt,pac,image,lo,hi};
  U used=0;
  for(U i=0;i<n;++i) {
    if(i>=guaranteed && boundary[i]) break;
    A raw=0;
    __builtin_memcpy(&raw,src+i*stride,stride);
    bool bind=false;
    const A target=space.decode(raw,table+4*i,bind);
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
  if(count>size || (grow ? n!=size/2 || count!=0 : first>0x7fffffffu-n) || bytes!=8*(n+size)) return -1;
  auto* keys=reinterpret_cast<U*>(block);
  auto* heads=keys+size;
  auto* target=heads+size;
  auto* next=target+n;
  U budget=20000000;
  if(grow) __builtin_memset(keys,0,8*size);
  for(U i=0;i<n;++i) {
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
} // namespace

// Parse an ASCII _ZTS spelling. Simple names avoid a demangler allocation.
// LLVM handles templates and substitutions; local closure spellings retain
// the bounded component recovery used for incomplete metadata.
extern "C" HEX_WASM_EXPORT("hex_auto_rtti_name")
int32_t hex_auto_rtti_name(uint8_t* block,U bytes,U length) {
  if(!valid(block,bytes) || bytes!=17000 || length>257) return -1;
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
  if(!used && !contains(s,n,"IF") && !contains(s,n,"IZN") && !contains(s,n,"$_") && !contains(s,n,"Ul")) {
    const U pad=prefix(s,n,"_Z") || prefix(s,n,"__Z")?0:2;
    if(pad) { block[skip]='_';block[skip+1]='Z'; }
    if(hex_demangle_symbol(s-pad,n+pad,out,16384,&used)) used=0;
  }
#endif
  if(!used) {
    const bool st=n>2 && prefix(s,n,"St");
    if(st || s[0]=='N' || s[0]=='Z' || (digit(s[0]) && s[0]!='0')) {
      if(st) append(reinterpret_cast<const uint8_t*>("std"),3);
      i=st?2:!digit(s[0]);
      U count=st;
      for(U step=0;step<128 && count<12 && i<n;++step) {
        if(digit(s[i]) && s[i]!='0') {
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

// The descriptor contains a vptr, name pointer and either one base or a
// bounded VMI table. The caller resolves external bind ordinals and checks
// that each proposed base has an addressable typeinfo header.
extern "C" HEX_WASM_EXPORT("hex_auto_rtti_type")
int32_t hex_auto_rtti_type(uint8_t* block,U bytes,A va,A image,A lo,A hi,U stride,U encoding,
                          U fmt,U pac,U sections,U len,U fast) {
  if(!valid(block,bytes) || len>536 || sections>100000 || bytes!=16*sections+296+len ||
     (stride!=4 && stride!=8)) return -1;
  if(len<2*stride) return 0;
  auto* out=reinterpret_cast<A*>(block+16*sections);
  auto* src=block+16*sections+296;
  __builtin_memset(out,0,296);
  AddressSpace space{reinterpret_cast<const Segment*>(block),sections,stride,encoding,fmt,pac,image,lo,hi};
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
  const U field=2*stride;
  if(len<field+stride) return 1;
  A single=space.decode(read(field,stride),va+field,bind);
  if(single!=va) out[3]=single;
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
  }
  out[4]=count;
  return 1;
}

extern "C" HEX_WASM_EXPORT("hex_auto_rtti_bases")
int32_t hex_auto_rtti_bases(uint8_t* block,U bytes,U single,U multiple) {
  if(!valid(block,bytes)) return -1;
  const bool vmi=contains(block,bytes,"__vmi_class_type_info");
  const bool si=contains(block,bytes,"__si_class_type_info");
  if(!vmi && !si && contains(block,bytes,"__class_type_info")) return 0;
  if(!vmi && single) return 1;
  return (vmi || !si) && multiple?2:0;
}
