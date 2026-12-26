#include "hex_abi.hpp"
#include "analysis/auto_rank_pattern.hpp"
#include "analysis/auto_verify.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {
using namespace hex::verify;
using U=uint32_t;
enum Work : U { Drain=1,Feed,Decrease,Increase,Scale,Shrink,Set,Clear,ReadOnly };
enum Flag : U { Local=1,IsSelfBase=2,Clamped=4,Capped=8,Scaled=16,IndirectField=32,Named=64 };
constexpr U header=32, width=16;
constexpr int weights[]={5,100,80,60,55,40,40,15,20,10};

bool valid(U* p,U bytes) {
  const auto addr=reinterpret_cast<uintptr_t>(p);
  if (!p || (addr&7u) || (bytes&3u) || bytes<4*header || bytes>8u*1024u*1024u) return false;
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
U work(const U* r,const U* steps) {
  if (r[0]==Read) return ReadOnly;
  if (r[0]==Write || r[0]==Transfer) return r[6]==Immediate && !r[7] && !r[8] ? Clear : Set;
  const bool cross=r[6]==Field && r[9] && r[4]!=r[9];
  U dir=0,scale=0;
  for (U i=0;i<r[11];++i) {
    const U word=steps[r[10]+i], op=word&255u;
    if ((word&256) && (op==Sub || op==Subs || op==Fsub || op==Lsl || op==Lsr || op==Asr ||
        op==Sdiv || op==Udiv || op==Fdiv)) continue;
    if (op==Sub || op==Subs || op==Msub || op==Fsub) dir=cross ? Drain : Decrease;
    else if (op==Add || op==Adds || op==Madd || op==Fadd) dir=cross ? Feed : Increase;
    else if (op==Mul || op==Fmul || op==Lsl) scale=Scale;
    else if (op==Sdiv || op==Udiv || op==Fdiv || op==Lsr || op==Asr) scale=Shrink;
  }
  return dir ? dir : scale ? scale : Set;
}
int weight(const U* r) {
  const U f=r[5];
  return weights[r[12]] + ((f&Clamped)?25:0) + ((f&Capped)?30:0) + ((f&Scaled)?10:0) +
    (r[6]==Field?15:r[6]==Result?8:0) + ((f&IsSelfBase)?5:0) + ((f&Named)?30:0) +
    ((r[3]==4 || r[3]==2)?10:r[3]>=8?-25:0) + (r[13]>=6?20:int(r[13]-1)*4);
}
bool same(const U* a,const U* b) {
  return a[1]==b[1] && a[2]==b[2] && a[4]==b[4] && a[6]==b[6] &&
    a[7]==b[7] && a[8]==b[8] && a[9]==b[9] && a[12]==b[12];
}

// Stable weight sort after merging repeated inlined updates. Ties pick the
// earliest proof, even when the requested offset falls outside the UI top 6.
HexStatus purpose(U* buf,U words,U n,U count) {
  if (n>12000 || count>288000 || words<header+(width+3)*n+count) return HEX_ERR_INVALID_ARG;
  auto* rows=buf+header;
  auto* steps=rows+n*width;
  auto* order=steps+count;
  auto* hash=order+n;
  __builtin_memset(hash,0,n*2*sizeof(U));
  U bins[320]{};
  buf[8]=buf[9]=buf[10]=buf[11]=buf[12]=0;
  for (U i=0;i<n;++i) {
    auto* r=rows+width*i;
    if (r[10]>count || r[11]>count-r[10]) return HEX_ERR_INVALID_ARG;
    r[13]=0;
    if (r[5]&Local) { ++buf[8]; continue; }
    r[12]=work(r,steps);
    U slot=(r[1]*2654435761u+r[2]+r[4]*16777619u+r[6]+r[7]+r[8]+r[9]+r[12])%(2*n);
    while (hash[slot] && !same(rows+width*(hash[slot]-1),r)) slot=(slot+1)%(2*n);
    if (!hash[slot]) { hash[slot]=i+1; r[13]=1; r[15]=i; continue; }
    U* first=rows+width*(hash[slot]-1);
    ++first[13];
    if (!(first[5]&Capped) && (r[5]&Capped)) first[15]=i;
    first[5]|=r[5]&(Clamped|Capped);
  }
  for (U i=0;i<n;++i) {
    auto* r=rows+width*i;
    if (!r[13]) continue;
    const int w=weight(r);
    r[14]=static_cast<U>(w);
    ++bins[299-w];
  }
  U total=0;
  for (U& b:bins) { total+=b; b=total; }
  for (U i=n;i>0;--i) {
    auto* r=rows+width*(i-1);
    if (r[13]) order[--bins[299-static_cast<int>(r[14])]]=i-1;
  }
  buf[9]=total;
  U fill=0;
  for (U i=0;i<total;++i) {
    const auto* r=rows+width*order[i];
    if (!buf[10] && r[1]==buf[5] && r[2]==buf[6] && !(r[5]&IndirectField)) buf[10]=i+1;
    if (i<6 && !fill && r[12]==Set && !(r[5]&(IndirectField|Named))) fill=i+1;
  }
  const auto* top=total ? rows+width*order[0] : nullptr;
  const bool strong=top && static_cast<int>(top[14])>=60;
  if (strong && top[12]!=ReadOnly) buf[11]=1;
  else if (top && top[12]==ReadOnly && buf[0]<=12) buf[11]=2;
  else if (buf[0]>=1200) buf[11]=3;
  else if (buf[7] && buf[2] && !strong) buf[11]=4;
  else if (buf[1] && fill) { buf[11]=5; buf[12]=fill-1; }
  else if (top) buf[11]=1;
  else if (buf[2] && buf[0]<=64) buf[11]=6;
  else if (buf[4] && buf[3]) buf[11]=7;
  else if (buf[2]) buf[11]=6;
  return HEX_OK;
}

// Tally the physical widths and the evidence for directional changes.
HexStatus proof(U* b,U words,U n) {
  if (n>4096 || words<header+4*n) return HEX_ERR_INVALID_ARG;
  __builtin_memset(b+1,0,(header-1)*sizeof(U));
  U best=0, moves=0, one=0, outside=0;
  for (U i=0;i<n;++i) {
    const auto* r=b+header+4*i;
    if (r[0]) {
      U votes=0;
      for (U j=0;j<n;++j) if (b[header+j*4]==r[0]) ++votes;
      if (votes>best) { best=votes; b[1]=r[0]; }
    }
    if (!r[1]) continue;
    if (!b[2]++) b[3]=i;
    if ((r[1]==Drain || r[1]==Feed) && !b[4]++) b[5]=i;
    if ((r[2]&Clamped) && !b[6]++) b[7]=i;
    if ((r[2]&Capped) && !b[8]) b[8]=i+1;
    if (r[1]==Set || r[1]==ReadOnly) continue;
    ++moves;
    if (r[3]==Immediate && (r[2]&128)) ++one;
    if (r[3]==Field || r[3]==Result || r[3]==Argument) ++outside;
  }
  if (moves>=2 && one*2>=moves && !outside) { b[9]=moves; b[10]=one; }
  b[11]=b[0] && !b[2];
  b[12]=b[4] ? b[4] : b[2];
  b[13]=b[12]>1 ? 2 : b[12];
  b[14]=b[6]>1 ? 2 : b[6];
  return HEX_OK;
}

HexStatus formats(U* b,U words,U n,bool packed=false,U unique=0) {
  using namespace hex::preset;
  if (n>8192 || unique>n) return HEX_ERR_INVALID_ARG;
  U pos=header+(packed?n+unique:4*n), seen=0;
  if (words<pos) return HEX_ERR_INVALID_ARG;
  constexpr Text pattern=lit(uR"re(%(?:[-+#0]*(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|h|ll|l|j|z|t|L)?[diouxXeEfFgGaAcspn@]| +[-+#0]*(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|h|ll|l|j|z|t|L)?[diouxXeEfFgGaA](?![A-Za-z])))re");
  Inst code[512];
  Patterns vm{pattern,code,512,0,false};
  const auto re=vm.compile(0,pattern.n,false);
  if (vm.failed) return HEX_ERR_INVALID_ARG;
  b[0]=b[1]=b[2]=0;
  for (U i=0;i<n;++i) {
    // REG-PURPOSE-DICTIONARY (wasm-auto-verify.test.mjs). A second
    // "%d" contributes to the total but never replaces the first row.
    // A missing ID must not read the next string as an earlier result.
    const U id=packed?b[header+i]:0;
    if (packed && (!id || id>unique || id>seen+1)) return HEX_ERR_INVALID_ARG;
    U* row=b+header+(packed?n+id-1:i*4);
    if (packed && id<=seen) { b[0]+=row[0]; continue; }
    if (row[0]>65535 || row[0]>2*(words-pos)) return HEX_ERR_INVALID_ARG;
    auto* p=reinterpret_cast<char16_t*>(b+pos);
    Text s{p,row[0]};
    pos+=(s.n+1)/2;
    if (packed) { ++seen; row[0]=0; }
    if (!s.n) continue;
    U j=0;
    for (U k=0;k<s.n;++k) {
      if (s[k]=='%' && s[k+1]=='%') { ++k; continue; }
      p[j++]=s[k];
    }
    s.n=j; j=0;
    bool url=false;
    for (U k=0;k<s.n;++k) {
      if (s[k]=='%' && digit(s[k-1]) && (k+1==s.n || space(s[k+1]) ||
          in(s[k+1],lit(u",.;:!?)]）」、。")))) continue;
      if (fold(s[k])=='h' && fold(s[k+1])=='t' && fold(s[k+2])=='t' && fold(s[k+3])=='p' &&
          at(s,k+(fold(s[k+4])=='s'?5:4),lit(u"://"))) url=true;
      p[j++]=s[k];
    }
    s.n=j;
    if (url) {
      j=0;
      const auto hex=[](C c){return digit(c) || (fold(c)>='a' && fold(c)<='f');};
      for (U k=0;k<s.n;++k) {
        if (s[k]=='%' && hex(s[k+1]) && hex(s[k+2])) { k+=2; continue; }
        p[j++]=s[k];
      }
      s.n=j;
    }
    const bool fmt=vm.search(re,s).start!=UINT32_MAX;
    if (vm.failed) return HEX_ERR_RESOURCE_LIMIT;
    if (fmt) ++b[0];
    if (packed) row[0]=fmt;
    if ((packed || !row[1]) && b[1]<6) b[3+b[1]++]=i;
    if (fmt && (packed || !row[1]) && b[2]<6) b[9+b[2]++]=i;
  }
  if (packed && (seen!=unique || pos!=words)) return HEX_ERR_INVALID_ARG;
  return HEX_OK;
}
} // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_purpose")
HexStatus hex_auto_purpose(U* buf,U bytes,U command,U n,U count) {
  if (!valid(buf,bytes)) return HEX_ERR_INVALID_ARG;
  if (command==0) return purpose(buf,bytes/4,n,count);
  if (command==1) return proof(buf,bytes/4,n);
  if (command==2) return formats(buf,bytes/4,n);
  if (command==4) return formats(buf,bytes/4,n,true,count);
  if (command==3 && n<=bytes/4-header && count<header-1) {
    buf[0]=0;
    for (U i=0;i<n && buf[0]<count;++i)
      if (buf[header+i]) buf[++buf[0]]=i;
    return HEX_OK;
  }
  return HEX_ERR_INVALID_ARG;
}
