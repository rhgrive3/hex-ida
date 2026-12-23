#include "hex_abi.hpp"
#include "arm64_insn_bits.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif
namespace {
using namespace hex::arm64;
using U=uint32_t;
using V=uint64_t;
constexpr U Nop=0xd503201f, Max=8192, Header=32, Page=2048;
constexpr int Skip=0, NeedPage=1, Inspect=2, Read=3, Accept=4, Stop=5;
V wide(const U* p) { return V(*p)|(V(p[1])<<32); }
int32_t sign(U x,U width) { return static_cast<int32_t>(x<<(32-width))>>(32-width); }
bool known(const RegUsage& u,U w) { return u.gp_read || u.gp_write || u.fp_read || u.fp_write || w==Nop; }

// Confirm the loop shape before requesting a function range from the host.
U loop_shape(const U* code,U i,U* result) {
  const U b=code[i], cond=b&15;
  if ((b&0xff000010)!=0x54000000 || !(cond==3 || cond==8 || cond==11 || cond==12)) return 0;
  const U d=U(-sign(b>>5,19));
  if (d<2 || d>8 || d>i) return 0;
  const auto m=decode_imm_mem(code[i-d]);
  if (!m.is_post_index || m.is_store || m.is_float || (m.width!=4 && m.width!=8) ||
      m.rt==m.rn || m.rt==31 || m.rn==31 || m.disp<m.width+4 || m.disp>256 || (m.disp&3)) return 0;
  U k=i-d+1;
  while (k<i && code[k]==Nop) ++k;
  if (k==i) return 0;
  const U cmp=code[k++];
  if ((cmp&0xffe0fc1f)!=(m.width==8?0xeb00001f:0x6b00001f)) return 0;
  const U lhs=(cmp>>5)&31, rhs=(cmp>>16)&31;
  const bool flipped=lhs!=m.rt;
  const U key=flipped?lhs:rhs;
  if (lhs==rhs || (flipped && rhs!=m.rt) || key==m.rn || key==31) return 0;
  while (k<i) if (code[k++]!=Nop) return 0;
  if (result) {
    result[14]=m.rn; result[15]=key; result[16]=m.width; result[17]=U(m.disp);
    result[20]=U((cond==8 || cond==12)!=flipped)|(U(cond>=11)<<1);
  }
  return d;
}

bool conversion(U* p,const U* code,U distance,U remaining) {
  U source=0, derived=0;
  for (U j=1;j<=12 && j<remaining;++j) {
    const U w=code[distance+j];
    const auto use=decode_reg_usage(w);
    if (use.is_branch || use.is_call || use.is_ret || (use.gp_write&(1u<<p[14]))) return false;
    const auto m=decode_imm_mem(w);
    if (!p[19] && m.is_float && !m.is_store && !m.writeback && m.rn==p[14] &&
        (m.width==4 || m.width==8) && int32_t(p[17])+m.disp>=int32_t(p[16]) && m.disp+m.width<=0) {
      p[18]=p[17]+U(m.disp); p[19]=m.width; source=1u<<m.rt;
      continue;
    }
    if (p[19]) {
      const U sz=p[19]==8?0x400000:0;
      const U a=1u<<((w>>5)&31), b=1u<<((w>>16)&31);
      if ((w&0x7ffe0000)==(0x1e380000|sz) && (w&31)!=31 && (a&derived)) {
        p[21]=p[8]+j;
        return true;
      }
      const bool mul=(w&0xffe0fc00)==(0x1e200800|sz) && ((a|b)&(source|derived));
      source&=~use.fp_write;
      derived&=~use.fp_write;
      if (mul) derived|=1u<<(w&31);
    }
    if (!known(use,w)) return false;
  }
  return false;
}

// Bounded sparse dataflow. 0 is unknown, 1..8 represent entry arguments,
// 9..16 their low words, and larger tokens index concrete address values.
// Page reads let a successor outside the prefix re-enter it without copying
// the whole text section, or treating an out-of-page edge as an exit.
struct State { uint16_t r[32]; };
struct Work {
  U header[Header], tail[22], code[Page];
  U slots[Max*2], pc[Max], pending[Max];
  State states[Max];
  V values[Max];

  V value(U id) const { return values[(id-17)&(Max-1)]; }
  bool merge(U at,const State& next) {
    auto* p=header;
    if (at<p[30] || at>=p[31]) return true;
    if (at>p[7] && at<=p[8]) return false;
    U h=at%(2*Max);
    bool changed=false;
    for (U probe=0;;++probe) {
      if (probe>Max) return false;
      if (!slots[h]) {
        if (p[13]>=Max) return false;
        const U i=p[13]++;
        slots[h]=i+1; states[i]=next; pc[i]=at;
        changed=true;
        break;
      }
      const U i=slots[h]-1;
      if (i>=p[13]) return false;
      if (pc[i]==at) {
        for (U j=0;j<31;++j) {
          auto& a=states[i].r[j];
          const U b=next.r[j];
          if (a && a!=b && !(a>16 && b>16 && value(a)==value(b))) { a=0; changed=true; }
        }
        break;
      }
      h=(h+1)%(2*Max);
    }
    if (changed) {
      if (p[12]>=Max) return false;
      pending[p[12]++]=slots[h]-1;
    }
    return true;
  }
  int init() {
    auto* p=header;
    const V base=wide(p), start=wide(p+2), end=wide(p+4);
    if (((base|start|end)&3) || start<base || end<=start || end-base>V(p[6])*4 ||
        p[6]>8388608 || p[8]>=p[6] || p[7]>=p[8] || p[8]-p[7]>8) return Skip;
    p[30]=U((start-base)/4); p[31]=U((end-base)/4);
    if (p[30]>=p[7] || p[7]-p[30]>2048 || p[31]<=p[8]+1) return Skip;
    const U d=p[8]-p[7];
    p[19]=0;
    if (loop_shape(tail,d,p)!=d || !conversion(p,tail,d,p[31]-p[8])) return Skip;
    if (p[9]>=128) return Stop;
    ++p[9];
    __builtin_memset(slots,0,sizeof(slots));
    p[11]=p[12]=p[13]=0;
    State entry{};
    for (U i=0;i<8;++i) entry.r[i]=uint16_t(i+1);
    if (!merge(p[30],entry)) return Skip;
    p[29]=p[30];
    return NeedPage;
  }
  int walk() {
    auto* p=header;
    if (p[12]>Max || p[13]>Max || p[14]>=31 || p[15]>=31 || p[31]>8388608) return -1;
    while (p[11]<p[12]) {
      const U i=pending[p[11]];
      if (i>=p[13]) return -1;
      const U at=pc[i];
      if (at==p[7]) { ++p[11]; continue; }
      if (at-p[29]>=Page) { p[29]=at; return NeedPage; }
      const U w=code[at-p[29]], id=p[11]++;
      State next=states[i];
      const auto use=decode_reg_usage(w);
      if (use.is_ret) continue;
      const bool cond=is_cond_branch(w);
      if (cond || is_uncond_branch(w)) {
        if (!cond && (w>>26)!=5) return Skip;
        const int32_t d=cond ? sign(w>>5,(w&0x7e000000)==0x36000000?14:19) : sign(w,26);
        if (!merge(at+U(d),next)) return Skip;
        if (!cond) continue;
      } else if (use.is_call) {
        for (U k=0;k<19;++k) next.r[k]=0;
        next.r[30]=0;
      } else {
        uint8_t dest=w&31, rn=0;
        U imm, token=0;
        int64_t delta;
        const V addr=wide(p)+V(at)*4;
        if ((w&0x7fe0ffe0)==0x2a0003e0) {
          const U src=next.r[(w>>16)&31];
          token=(w>>31)?src:src && src<=16?9+((src-1)&7):0;
        } else if (is_adr(w,dest,delta) || is_adrp(w,dest,delta)) {
          // Keep offsets relative to text until the final use. A negative page
          // delta followed by ADD can yield a valid address, but an address
          // that still lies outside the VA space must not alias a section.
          values[id]=((w>>31)?(addr&~4095ull):addr)-wide(p)+V(delta);
          token=id+17;
        } else if ((w>>31) && is_add_imm(w,dest,rn,imm) && next.r[rn]>16) {
          values[id]=value(next.r[rn])+imm;
          token=id+17;
        }
        const bool pac=w==0xd503233f || w==0xd503237f;
        if (!known(use,w) && !pac && (w&0x7fbffc00)!=0x1e270000) next={};
        for (U mask=use.gp_write;mask;mask&=mask-1) next.r[__builtin_ctz(mask)]=0;
        if (pac) next.r[30]=0;
        if (dest<31 && token) next.r[dest]=uint16_t(token);
      }
      if (!merge(at+1,next)) return Skip;
    }
    for (U i=0;i<p[13];++i) if (pc[i]==p[7]) {
      const U origin=states[i].r[p[15]], table=states[i].r[p[14]];
      if (!origin || origin>(p[16]==8?8u:16u) || table<=16) return Skip;
      const V relative=value(table), va=wide(p)+relative;
      if (int64_t(relative)<0 ? va>wide(p) : va<wide(p)) return Skip;
      p[22]=(origin-1)&7; p[24]=U(va); p[25]=U(va>>32);
      return Inspect;
    }
    return Skip;
  }
};
static_assert(sizeof(Work)<=1048576);

bool section_name(const uint8_t* name,U len) {
  auto prefix=[&](const char* s,U n) {
    if (len<n) return false;
    for (U i=0;i<n;++i) if (name[i]!=s[i]) return false;
    return true;
  };
  if (len==14 && (prefix("__TEXT.__const",14) || prefix("__TEXT,__const",14))) return true;
  const U n=prefix(".rodata",7)?7:prefix(".rdata",6)?6:0;
  if (!n || (len!=n && name[n]!='.')) return false;
  for (U i=n;i<len;++i) if (name[i]==10 || name[i]==13) return false;
  return true;
}

// Bound the readable window by both the unique owner and the first overlap.
int section(U* p,U words,U n) {
  const V addr=wide(p+24);
  U at=Header, limit=65536;
  bool found=false;
  for (U i=0;i<n;++i) {
    if (words-at<4) return -1;
    const V va=wide(p+at);
    const U size=p[at+2], len=p[at+3];
    at+=4;
    if (len>(words-at)*4) return -1;
    if (va<=addr && addr-va<size) {
      if (found || !section_name(reinterpret_cast<uint8_t*>(p+at),len)) return Skip;
      p[26]=i; p[27]=U(addr-va); found=true;
      if (size-p[27]<limit) limit=size-p[27];
    } else if (va>addr && va-addr<limit) limit=U(va-addr);
    at+=(len+3)/4;
  }
  p[28]=limit;
  return found?Read:Skip;
}

int rows(U* p,U bytes) {
  const U width=p[16], step=p[17], coeff=p[18], size=p[19];
  if ((width!=4 && width!=8) || (size!=4 && size!=8) || step<width+size || step>256 ||
      coeff<width || coeff>step-size || ((step|coeff)&3) || p[28]>bytes-4*Header) return -1;
  const V max=width==8?UINT64_MAX:UINT32_MAX;
  const V bias=(p[20]&2)?(max>>1)+1:0;
  const bool desc=(p[20]&1)!=0;
  V last=0;
  bool normal=false;
  for (U i=0;i<256 && (i+1)*step<=p[28];++i) {
    const U* row=p+Header+i*step/4;
    const V key=(width==8?wide(row):row[0])^bias;
    if (i && (desc ? key>=last : key<=last)) return Skip;
    last=key;
    const auto* f=row+coeff/4;
    const V bits=size==8 ? wide(f)&INT64_MAX : f[0]&INT32_MAX;
    const V exponent=size==8 ? bits>>52 : bits>>23;
    if (exponent==(size==8?2047u:255u) || (!exponent && bits)) return Skip;
    normal|=bits!=0;
    if (key==(desc?0:max)) {
      if (!normal || i<2) return Skip;
      p[23]=i+1;
      ++p[10];
      return p[10]>=32?6:Accept;
    }
  }
  return Skip;
}
} // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_threshold")
int32_t hex_auto_threshold(U* p,U bytes,U op,U n,U skip) {
  const auto ptr=reinterpret_cast<uintptr_t>(p);
  if (!ptr || (ptr&7) || (bytes&3) || bytes>2*1024*1024 || bytes<4*Header) return -1;
#if defined(HEX_UNIFIED_WASM)
  const auto* a=hex::runtime::shared_scratch_arena();
  const auto base=reinterpret_cast<uintptr_t>(a->base());
  if (ptr<base || bytes>a->used() || ptr-base>a->used()-bytes) return -1;
#elif defined(__wasm__)
  if (uint64_t(ptr)+bytes>uint64_t(__builtin_wasm_memory_size(0))*65536u) return -1;
#endif
  if (!op) {
    if (n>262152 || skip>n || bytes/4<Header+n+n/3+1) return -1;
    const auto* code=p+Header;
    U count=0;
    for (U i=skip;i<n;++i) {
      const U d=loop_shape(code,i,nullptr);
      if (!d) continue;
      if (count>=bytes/4-Header-n) return -1;
      p[Header+n+count++]=(i<<4)|d;
    }
    return int32_t(count);
  }
  if (p[10]>=32) return Stop;
  if (op==3) return section(p,bytes/4,n);
  if (op==4) return rows(p,bytes);
  if (bytes<sizeof(Work)) return -1;
  auto* work=reinterpret_cast<Work*>(p);
  return op==1?work->init():op==2?work->walk():-1;
}
