#include "hex_abi.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif
namespace {
using U=uint32_t;
using V=uint64_t;
constexpr U Page=16384, Slots=32, Header=96;
constexpr V Missing=UINT64_MAX;
enum Response { Done=0, Read=1, Lookup=2, Emit=3 };
enum Event { Class=1, Category, Ref, Method, Ivar, StaticMethod };
enum Action { AddSymbol=1, AddClass=2, SetSuper=4, AddMethod=8, AddImp=16, AddIvar=32, Select=64 };
struct Section { V va,size; U off,len,type,reserved; };
static_assert(sizeof(Section)==32);

struct Parser {
  U* p;
  Section* sec;
  uint8_t* pages;
  U n;
  V len,miss=Missing;
  V base,lo,hi;
  const U* high;
  U capacity;
  U replay=Slots;
  V fileOffset(U i) const { return sec[i].off | (high ? V(high[2*i])<<32 : 0); }
  V fileSize(U i) const { return sec[i].len | (high ? V(high[2*i+1])<<32 : 0); }
  V get(U i) const { return V(p[i])|(V(p[i+1])<<32); }
  void put(U i,V v) { p[i]=U(v); p[i+1]=U(v>>32); }
  bool fits(V off,U width) const { return off<len && width<=len-off; }
  uint8_t byte(V off) {
    const V id=off/Page;
    for (U i=0;i<Slots;++i) {
      if (p[64+i]!=U(id) || (high && p[96+i]!=U(id>>32))) continue;
      if (!capacity) return pages[i*Page+U(off%Page)];
      // REG-OBJC-RESIDENT (objc-method-resolver.test.mjs). A restart
      // after I/O retains logical page IDs but no live scratch addresses.
      // Restage on demand without advancing the logical eviction cursor.
      const U slot=p[128+i];
      if (slot<capacity) return pages[slot*Page+U(off%Page)];
      if (miss==Missing) replay=i;
      break;
    }
    if (miss==Missing) miss=id;
    return 0;
  }
  U word(V off) {
    if (!fits(off,4)) return 0;
    return U(byte(off))|(U(byte(off+1))<<8)|(U(byte(off+2))<<16)|(U(byte(off+3))<<24);
  }
  V raw(V off) { return fits(off,8)? V(word(off))|(V(word(off+4))<<32) : 0; }
  V offset(V va) const {
    if (!va) return Missing;
    U a=0,b=n;
    while (a<b) {
      const U i=(a+b)/2;
      const auto& s=sec[i];
      if (va<s.va) b=i;
      else if (va-s.va>=s.size) a=i+1;
      else {
        const V d=va-s.va;
        return d<fileSize(i) && d<len && fileOffset(i)<len-d ? fileOffset(i)+d:Missing;
      }
    }
    return Missing;
  }
  bool mapped(V va) const { return offset(va)!=Missing; }
  V rebase(V off) const { return off<=UINT64_MAX-base ? base+off : 0; }
  V decode(V v) const {
    if (!v) return 0;
    const U fmt=p[7];
    const V stripped=v&0xffffffffffffull;
    if (fmt==1 || fmt==7 || fmt==9 || fmt==10 || fmt==12) {
      if (v&(1ull<<62)) return 0;
      if (v>>63) return U(v) ? rebase(U(v)) : 0;
      const V target=v&0x7ffffffffffull;
      if (!target) return 0;
      const V shifted=rebase(target);
      if (fmt==1 || fmt==10) return !mapped(target) && base && mapped(shifted) ? shifted : target;
      return !mapped(shifted) && target>=base && mapped(target) ? target : shifted;
    }
    if (v>>63) {
      if (!p[8] || !base) return 0;
      if (fmt==UINT32_MAX && !(v&(1ull<<62)) && U(v) && mapped(rebase(U(v)))) return rebase(U(v));
      return mapped(stripped) ? stripped : 0;
    }
    if (base && v>=base && mapped(v)) return v;
    const V shifted=rebase(v&0xfffffffffull);
    if (base && shifted>base && mapped(shifted)) return shifted;
    return p[8] && mapped(stripped) ? stripped : 0;
  }
  bool equal(V off,const char* s) {
    for (;*s;++s,++off) if (byte(off)!=*s) return false;
    return !byte(off);
  }
  enum Name { Plain, Selector, ClassName, IvarName };
  bool string(V off,U out,Name type) {
    p[out+1]=0;
    if (off>=len) return false;
    for (U i=0;i<=256 && i<len-off;++i) {
      const U c=byte(off+i);
      if (!c) {
        if (!i || (type==ClassName && (equal(off,"__proto__") || equal(off,"constructor") || equal(off,"prototype")))) return false;
        p[out]=U(off);
        if (high) p[46+(out-40)/2]=U(off>>32);
        p[out+1]=i;
        return true;
      }
      if (c<(type==Selector?33u:32u) || c>126) return false;
      if (type==ClassName || type==IvarName) {
        if ((c>='a' && c<='z') || (c>='A' && c<='Z') || c=='_' || (i && c>='0' && c<='9')) continue;
        if (c=='$' && (i || type==ClassName)) continue;
        if (type==ClassName && (c=='.' || (i && (c==':' || c=='+' || c=='<' || c=='>' || c=='-')))) continue;
        return false;
      }
    }
    return false;
  }
  V ro(V va) {
    const V obj=offset(va);
    if (!fits(obj,40)) return Missing;
    const V data=offset(decode(raw(obj+32)&~7ull));
    return fits(data,40)?data:Missing;
  }
  bool header(V off,U kind) {
    V cls=decode(raw(off));
    V cat=Missing;
    if (kind==Category) {
      cat=offset(cls);
      if (!fits(cat,32)) return false;
      cls=decode(raw(cat+8));
    }
    const V data=ro(cls);
    if (data==Missing || !string(offset(decode(raw(data+24))),40,ClassName)) return false;
    put(26,cls);
    p[34]=kind;
    p[43]=p[45]=0;
    if (kind==Class) {
      const V obj=offset(cls);
      const V super=ro(decode(raw(obj+8))), meta=ro(decode(raw(obj)));
      if (super!=Missing) string(offset(decode(raw(super+24))),42,ClassName);
      put(28,decode(raw(data+32)));
      put(30,fits(data,56)?decode(raw(data+48)):0);
      put(32,meta==Missing?0:decode(raw(meta+32)));
    } else if (kind==Category) {
      string(offset(decode(raw(cat))),44,ClassName);
      put(28,decode(raw(cat+16)));
      put(30,0);
      put(32,decode(raw(cat+24)));
    }
    return true;
  }

  // End, invalid row, valid row. No cursor changes until reads complete.
  U member(U which,U index) {
    const V list=get(26+2*which);
    const V off=offset(list);
    if (!fits(off,8) || index>=16384 || index>=word(off+4)) return 0;
    const U flags=word(off);
    const bool ivar=which==2, small=!ivar && (flags>>31);
    const U width=ivar?32:small?12:24, step=ivar?flags:flags&0xfffc;
    const V shift=8ull+V(index)*step;
    if (step<width || shift>len-off || !fits(off+shift,width)) return 0;
    const V row=off+shift;
    if (ivar) {
      const V var=decode(raw(row));
      if (!mapped(var) || !string(offset(decode(raw(row+8))),40,IvarName)) return 1;
      put(26,var);
      p[34]=Ivar;
      return 2;
    }
    V imp;
    p[41]=0;
    if (small) {
      const int32_t delta=static_cast<int32_t>(word(row+8));
      if (!delta || list>UINT64_MAX-shift-8) return 1;
      const V entry=list+shift;
      imp=relative(entry+8,delta);
      if (imp<lo || imp>=hi) return 1;
      const V sel=relative(entry,static_cast<int32_t>(word(row)));
      const V at=sel>=base ? offset(sel):Missing;
      const bool direct=(flags&0x40000000u)!=0;
      if (!(direct && string(at,40,Selector)) &&
          !string(offset(decode(raw(at))),40,Selector) && !direct) string(at,40,Selector);
    } else {
      const V original=raw(row+16);
      imp=decode(original);
      if (!imp) imp=original;
      if (imp<lo || imp>=hi) return 1;
      string(offset(decode(raw(row))),40,Plain);
    }
    put(26,imp);
    p[34]=which==1?Method:StaticMethod;
    return 2;
  }
  static V relative(V pc,int32_t delta) {
    const V v=pc+static_cast<V>(delta);
    return (delta<0?v>pc:v<pc) ? UINT64_MAX:v;
  }

  // The host supplies only dictionary membership. Quotas, duplicate
  // suppression and the first owner for a shared IMP are native decisions.
  int accept(U known) {
    const U kind=p[34];
    U action=0;
    if (kind<=Ref) {
      if (!(known&AddSymbol)) action|=AddSymbol;
      if (kind!=Ref) {
        if (!(known&AddClass) && p[18]>=p[10]) {
          p[16]=1;
          ++p[22]; p[23]=0;
        } else {
          if (!(known&AddClass)) { ++p[18]; action|=AddClass; }
          if (!(known&SetSuper) && p[43]) action|=SetSuper;
          action|=Select;
          p[24]=1;
          p[25]=0;
        }
      }
    } else if (kind==Ivar) {
      if (!(known&AddIvar)) {
        if (p[20]>=p[12]) { p[16]=1; ++p[24]; p[25]=0; }
        else { ++p[20]; action|=AddIvar; }
      }
    } else if (!(known&AddMethod)) {
      if (p[19]>=p[11]) { p[16]=1; ++p[24]; p[25]=0; }
      else {
        ++p[19];
        action|=AddMethod;
        if (!(known&AddImp)) action|=AddImp;
      }
    }
    p[35]=action;
    return Emit;
  }
  int load() {
    const U slot=replay<Slots ? replay : p[38]++%Slots;
    p[36]=U(miss);
    if (high) { p[49]=U(miss>>32); p[96+slot]=p[49]; }
    p[37]=slot;
    p[64+slot]=U(miss);
    return Read;
  }
  int next() {
    while (p[21]<=Ref) {
      if (p[24]) {
        if (p[24]>3) { p[24]=0; continue; }
        const U status=member(p[24],p[25]);
        if (miss!=Missing) return load();
        if (!status) { ++p[24]; p[25]=0; continue; }
        if (p[17]>=p[13]) { p[16]=1; return Done; }
        ++p[17]; ++p[25];
        if (status==2) return Lookup;
      } else {
        if (p[22]>=n) { ++p[21]; p[22]=p[23]=0; continue; }
        const auto& s=sec[p[22]];
        if (s.type!=p[21] || p[23]>=fileSize(p[22])/8) { ++p[22]; p[23]=0; continue; }
        if (p[17]>=p[13]) { p[16]=1; return Done; }
        const bool ok=header(fileOffset(p[22])+8ull*p[23],p[21]);
        if (miss!=Missing) return load();
        ++p[17]; ++p[23];
        if (ok) return Lookup;
      }
    }
    return Done;
  }
  int init() {
    __builtin_memset(p+14,0,50*sizeof(U));
    if (high) p[62]=U(len>>32);
    __builtin_memset(p+64,255,(high ? 2 : 1)*Slots*sizeof(U));
    for (U i=0;i<n;++i) {
      const auto& s=sec[i];
      if (high && (fileOffset(i)>len || fileSize(i)>len-fileOffset(i))) return -1;
      if (s.type==Class || s.type==Category) {
        const U pos=s.type==Class ? 14 : 15;
        const V count=p[pos]+(V(p[pos+36])<<32)+fileSize(i)/8;
        if (count>0x1fffffffffffffull) return -1;
        p[pos]=U(count); p[pos+36]=U(count>>32);
      }
      if (s.type==4 && hi<=lo && s.va<=UINT64_MAX-s.size) {
        lo=s.va; hi=s.va+s.size; put(2,lo); put(4,hi);
      }
    }
    if ((!p[14] && !p[15] && !p[50] && !p[51]) || hi<=lo || len<16 || p[9]!=8) {
      p[14]=p[15]=p[50]=p[51]=0;
      return Done;
    }
    p[21]=Class;
    return next();
  }
};
} // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_objc")
int32_t hex_auto_objc(U* p,U bytes,U n,U op,U known) {
  const uintptr_t addr=reinterpret_cast<uintptr_t>(p);
  // REG-OBJC-RANGE (objc-method-resolver.test.mjs). Reader requests can
  // start above 4 GiB and page IDs above 2^32. Keep their high words
  // separate so the existing in-memory wire layout remains compatible.
  const bool wide=op>=3;
  // Ops 6..8 append a lease-local slot number per logical page to the
  // wide header. Keep the original fixed-slot layouts for ops 0..5.
  const bool resident=op>=6;
  const U header=resident ? 128+Slots : wide ? 128 : Header;
  if (!addr || (addr&7) || n>16384 || op>8) return -1;
  const U prefix=4*header+(sizeof(Section)+(wide?8:0))*n;
  if (bytes<prefix+Page*Slots || (bytes-prefix)%Page) return -1;
  const U count=(bytes-prefix)/Page;
  if (count>(resident ? 448u : Slots)) return -1;
#if defined(HEX_UNIFIED_WASM)
  const auto* a=hex::runtime::shared_scratch_arena();
  const auto base=reinterpret_cast<uintptr_t>(a->base());
  if (addr<base || bytes>a->used() || addr-base>a->used()-bytes) return -1;
#elif defined(__wasm__)
  if (uint64_t(addr)+bytes>uint64_t(__builtin_wasm_memory_size(0))*65536u) return -1;
#endif
  auto* sections=reinterpret_cast<Section*>(p+header);
  const U* high=wide ? reinterpret_cast<U*>(sections+n) : nullptr;
  const V length=p[6] | (wide ? V(p[62])<<32 : 0);
  if (wide && length>0x1fffffffffffffull) return -1;
  Parser reader{p,sections,reinterpret_cast<uint8_t*>(p)+prefix,n,length,Missing,0,0,0,
                high,resident ? count : 0};
  op%=3;
  reader.base=reader.get(0); reader.lo=reader.get(2); reader.hi=reader.get(4);
  if (!op) return reader.init();
  if (op==1) return reader.next();
  if (op==2) return reader.accept(known);
  return -1;
}
