#include "hex_abi.hpp"
#include "arm64_insn_bits.hpp"
#include "analysis/auto_rank_pattern.hpp"
#include "analysis/auto_condition_flow.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {
using U=uint32_t;
using B=uint8_t;
enum Kind : U { Skip, Return, Thunk, Getter, Setter, Constant, Other, FieldAdd, FieldSub };
enum Family : U { Unknown, A64, X86 };

bool valid(const void* block, U bytes) {
  const auto addr=reinterpret_cast<uintptr_t>(block);
  if (!block || (addr&7u) || (bytes&3u) || bytes>8u*1024u*1024u) return false;
#if defined(HEX_UNIFIED_WASM)
  const auto* a=hex::runtime::shared_scratch_arena();
  const auto start=reinterpret_cast<uintptr_t>(a->base());
  return addr>=start && bytes<=a->used() && addr-start<=a->used()-bytes;
#elif defined(__wasm__)
  return uint64_t(addr)+bytes<=uint64_t(__builtin_wasm_memory_size(0))*65536u;
#else
  return true;
#endif
}

template<size_t N> bool same(const B* p, const char (&name)[N]) {
  for (size_t i=0;i<N;++i) if (p[i]!=static_cast<B>(name[i])) return false;
  return true;
}

Family family(const B* p) {
  if (same(p,"arm64") || same(p,"arm64e") || same(p,"aarch64")) return A64;
  if (same(p,"x86_64") || same(p,"x86-64") || same(p,"x64") || same(p,"x86") ||
      same(p,"amd64") || same(p,"ia32") || same(p,"i386")) return X86;
  return Unknown;
}

bool valid_wide(U w) { return (w>>31) || !(w&(1u<<22)); }
bool constant(U w, U target) {
  if ((w&31)!=target) return false;
  const U op=w&0x7f800000u;
  if (valid_wide(w)) {
    if (op==0x52800000u || op==0x12800000u) return true;
    if (op==0x32000000u && ((w>>5)&31)==31) return true;
  }
  if ((w&0x7fffffe0u)==0x2a1f03e0u) return true;
  return !target && ((w&0xffa01fffu)==0x1e201000u ||
    w==0x1e2703e0u || w==0x9e6703e0u || w==0x2f00e400u);
}

Kind arm(const B* p, U n) {
  using namespace hex::arm64;
  if (n<4 || (n&3u)) return Other;
  if (n>=8 && (read_u32_le(p,0)&0xffffff3fu)==0xd503241fu) { p+=4; n-=4; }
  const U last=read_u32_le(p,n-4);
  if (is_uncond_branch(last)) return Thunk;
  if (!is_ret(last)) return Other;
  if (n==4) return Return;
  const U first=read_u32_le(p,0);
  // REG-BODY-ACTION (tests/tiny-func-classifier.test.mjs). Only accept
  // this->field +/- arg1 written back to that same nonzero displacement.
  // Reject reverse subtraction, shifted operands and cross-field copies.
  if (n==16 && last==0xd65f03c0u && (first&0xbfc003e0u)==0xb9400000u && (first&0x003ffc00u)) {
    const U op=read_u32_le(p,4), store=read_u32_le(p,8);
    const U tmp=first&31, dst=store&31;
    if (tmp>=8 && tmp<=17 && dst>=8 && dst<=17 && (store&0xffffffe0u)==(first&0xffbfffe0u)) {
      const U add=((first>>30)==3 ? 0x8b000000u : 0x0b000000u) | dst;
      const U ordered=add | (1u<<16) | (tmp<<5);
      if (op==ordered || op==(add | (tmp<<16) | (1u<<5))) return FieldAdd;
      if (op==(ordered|0x40000000u)) return FieldSub;
    }
  }
  const auto a=decode_imm_mem(first);
  if (n==8 && a.valid && !a.writeback && !a.rn) {
    if (a.is_store) return Setter;
    if (!a.rt) return Getter;
  }
  if (constant(first,0)) {
    U i=4;
    while (i<n-4) {
      const U w=read_u32_le(p,i);
      if (!valid_wide(w) || (w&0x7f80001fu)!=0x72800000u) break;
      i+=4;
    }
    if (i==n-4) return Constant;
  }
  if (n==12) {
    const auto b=decode_imm_mem(read_u32_le(p,4));
    if (b.valid && !b.writeback) {
      if (!b.is_store && !b.rt && a.valid && !a.writeback && !a.is_float &&
          !a.is_store && !a.rn && a.rt!=31 && b.rn==a.rt) return Getter;
      if (b.is_store && !b.is_float && !b.rn && constant(first,b.rt)) return Setter;
    }
  }
  return Other;
}

bool thunk(const B* p, U n) {
  return (n==2 && p[0]==0xeb) || (n==5 && p[0]==0xe9) ||
    (n==6 && p[0]==0xff && p[1]==0x25) ||
    (n==7 && (p[0]==0x48 || p[0]==0xf2) && p[1]==0xff && p[2]==0x25);
}

Kind body(const B* p, U n) {
  if (n<2) return Other;
  if ((n==2 && (((p[0]==0x31 || p[0]==0x33) && p[1]==0xc0) || p[0]==0xb0)) ||
      (n==3 && ((p[0]==0x48 && (p[1]==0x31 || p[1]==0x33) && p[2]==0xc0) ||
                (p[0]==0x6a && p[2]==0x58) || (p[0]==0x0f && p[1]==0x57 && p[2]==0xc0))) ||
      (n==4 && p[0]==0x66 && p[1]==0x0f && p[2]==0xef && p[3]==0xc0) ||
      (n==5 && p[0]==0xb8) || (n==7 && p[0]==0x48 && p[1]==0xc7 && p[2]==0xc0) ||
      (n==10 && p[0]==0x48 && p[1]==0xb8)) return Constant;
  if (n>=3 && p[0]==0x48) { ++p; --n; }
  constexpr U length[]={2,3,6,0};
  if (n!=length[p[1]>>6]) return Other;
  const U pair=p[1]&63;
  if (p[0]==0x8b && (pair==7 || pair==1)) return Getter;
  if (p[0]==0x89 && (pair==55 || pair==17)) return Setter;
  return Other;
}

Kind x86(const B* p, U n) {
  if (n>=5 && p[0]==0xf3 && p[1]==0x0f && p[2]==0x1e && (p[3]&0xfe)==0xfa) { p+=4; n-=4; }
  // Preserve branch immediates ending in padding and displacements ending
  // in f3: recognize the complete form before stripping optional bytes.
  if (thunk(p,n)) return Thunk;
  while (n>1 && (p[n-1]==0x90 || p[n-1]==0xcc)) --n;
  if ((n==1 && p[0]==0xc3) || (n==2 && p[0]==0xf3 && p[1]==0xc3) ||
      (n==3 && p[0]==0xc2)) return Return;
  if (p[n-1]==0xc3) {
    const Kind kind=body(p,n-1);
    return kind==Other && n>=3 && p[n-2]==0xf3 ? body(p,n-2) : kind;
  }
  if (thunk(p,n) || (n==2 && p[0]==0xff && (p[1]&0xf8)==0xe0) ||
      (n==3 && p[0]==0x41 && p[1]==0xff && (p[2]&0xf8)==0xe0) ||
      (n>5 && p[n-5]==0xe9) || (n>6 && p[n-6]==0xff && p[n-5]==0x25)) return Thunk;
  return Other;
}

uint64_t wide(const U* p) { return p[0] | (uint64_t(p[1])<<32); }
} // namespace

// Header: cumulative counts and a 32-byte ASCII family name. Each descriptor
// starts as (address, size/end, flags, reserved). Pass 0 selects unique ranges.
// JS gathers those bytes only. Pass 1 classifies and increments the counters.
extern "C" HEX_WASM_EXPORT("hex_auto_tiny")
HexStatus hex_auto_tiny(U* buf,U bytes,U n,U limit,U length,uint64_t base,U pass) {
  if (pass == 7 || pass == 8) {
    if (!valid(buf,bytes)) return HEX_ERR_INVALID_ARG;
    return hex::condition_flow::deep_batch(buf,bytes,n,limit,length,base,pass);
  }
  if (pass == 5 || pass == 6) {
    if (!valid(buf,bytes)) return HEX_ERR_INVALID_ARG;
    return hex::condition_flow::batch(buf,bytes,n,limit,length,pass);
  }
  // REG-TINY-FAMILY (tiny-func-classifier.test.mjs). Trim before
  // measuring an architecture such as "  X86_64  ". An embedded NUL
  // must not turn a longer unknown identifier into a known family.
  if (pass==2) {
    if (!valid(buf,bytes) || bytes<40 || n>(bytes-40)/2) return HEX_ERR_INVALID_ARG;
    const auto text=hex::preset::trim({reinterpret_cast<const char16_t*>(buf+10),n});
    double max;
    __builtin_memcpy(&max,buf,8);
    if (!__builtin_isfinite(max) || max<=0) return HEX_ERR_INVALID_ARG;
    buf[0]=max>=0x7fffffff ? 0x7fffffff : U(max);
    buf[1]=buf[0] ? 1048576/buf[0] : 0;
    if (buf[1]>8192) buf[1]=8192;
    if (!buf[1] && buf[0]) buf[1]=1;
    auto* name=reinterpret_cast<B*>(buf+2);
    __builtin_memset(name,0,32);
    if (text.n<32) for (U i=0;i<text.n;++i) {
      const auto c=hex::preset::fold(text[i]);
      name[i]=c && c<128 ? B(c) : 255;
    }
    return HEX_OK;
  }
  // Passes 3/4 run the same planner and classifier with compact I/O.
  // The hash slots become copy spans once duplicate selection finishes.
  const bool compact=pass==3 || pass==4;
  if (compact) pass-=3;
  if (!valid(buf,bytes) || !n || n>8192 || !limit || pass>1 ||
      bytes/4<16+8*n) return HEX_ERR_INVALID_ARG;
  const auto arch=family(reinterpret_cast<const B*>(buf+8));
  U* rows=buf+16;
  U* slots=rows+6*n;
  auto* data=reinterpret_cast<const B*>(slots+2*n);
  const U cap=bytes-4*(16+8*n);
  if (!pass) __builtin_memset(slots,0,8*n);
  U used=0;
  for (U i=0;i<n;++i) {
    auto* p=rows+6*i;
    if (!pass) {
      const uint64_t addr=wide(p), bound=wide(p+2);
      const U flags=p[4];
      p[4]=p[5]=0;
      if (flags>1 || (flags && bound<=addr)) continue;
      const uint64_t size=flags ? bound-addr : bound;
      if (!size || size>limit || size>0x7fffffffu) continue;
      U j=static_cast<U>((addr*0x9e3779b97f4a7c15ull)>>32)%(2*n);
      while (slots[j] && wide(rows+6*(slots[j]-1))!=addr) j=(j+1)%(2*n);
      if (slots[j]) continue;
      slots[j]=i+1;
      p[4]=static_cast<U>(size);
      p[2]=UINT32_MAX;
      if (arch!=Unknown && addr>=base && addr-base<length && size<=length-(addr-base)) {
        if (size>cap-used) return HEX_ERR_RESOURCE_LIMIT;
        p[2]=static_cast<U>(addr-base);
        p[3]=used;
        used+=p[4];
      }
    } else if (p[4]) {
      const U size=p[4];
      if (size>limit) return HEX_ERR_INVALID_ARG;
      Kind kind=Other;
      if (p[2]!=UINT32_MAX) {
        if (p[3]!=used || size>cap-used) return HEX_ERR_INVALID_ARG;
        const auto* text=data+used;
        kind=arch==A64 ? arm(text,size) : arch==X86 ? x86(text,size) : Other;
        used+=size;
      }
      p[5]=kind;
      ++buf[0];
      // Preserve the seven aggregate counters. Word 7 holds the compact row count.
      ++buf[kind>Other ? Other : kind];
    }
  }
  if (compact) {
    U count=0;
    for (U i=0;i<n;++i) {
      const auto* p=rows+6*i;
      if (!p[4]) continue;
      if (!pass) {
        if (p[2]==UINT32_MAX) continue;
        // REG-TINY-SPANS (tiny-func-classifier.test.mjs). [0,4) and
        // [4,8) share a copy, [9,13) must not include the byte at 8.
        // Reordered and overlapping spans keep their independent bytes.
        if (count && slots[2*count-2]+slots[2*count-1]==p[2]) {
          slots[2*count-1]+=p[4];
        } else {
          slots[2*count]=p[2];
          slots[2*count+1]=p[4];
          ++count;
        }
      } else {
        // The write cursor never overtakes the current six-word row.
        const U size=p[4], kind=p[5];
        rows[3*count]=i;
        rows[3*count+1]=size;
        rows[3*count+2]=kind;
        ++count;
      }
    }
    buf[7]=count;
  }
  return HEX_OK;
}
