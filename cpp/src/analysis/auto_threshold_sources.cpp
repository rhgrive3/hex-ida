#include "hex_abi.hpp"
#include "arm64_insn_bits.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {
using U=uint32_t;
constexpr U invalid=UINT32_MAX;
struct Witness { U address,site,consumer,consumer_site,key; };
struct Request {
  U length,words,steps,count,visited;
  U anchor,site,key,bits,caller,start,end,edge,word,from,has_from;
  U callers[24];
  Witness results[64];

  bool range(U address,U at) const {
    return address==start && start<=at && at<end && end<=length && !((start|end|at)&3);
  }
};
static_assert(sizeof(Request)==1440);
struct State {
  uint16_t origin[31];
  uint8_t reached,queued;
};
static_assert(sizeof(State)==64);

bool bl(U w) { return w>>26==0x25; }
bool jump(U w) { return w>>26==5; }
bool direct(U w) { return bl(w) || jump(w); }
U delta(U w) {
  if(direct(w)) return int32_t(w<<6)>>6;
  if((w&0xff000010)==0x54000000 || (w&0x7e000000)==0x34000000)
    return int32_t(w<<8)>>13;
  if((w&0x7e000000)==0x36000000) return int32_t(w<<13)>>18;
  return invalid;
}
bool conditional(U w) {
  return (w&0xff000010)==0x54000000 || (w&0x7e000000)==0x34000000 ||
         (w&0x7e000000)==0x36000000;
}
U destination(U caller,U i,U w) { return caller+4*(i+delta(w)); }

// An origin is the 1-based BL instruction index. Zero means unknown.
// Each join may only remove a proven origin, never merge two producers.
void trace(Request& h,U n,const U* ins,const U* exact,State* states,U* pending) {
  using namespace hex::arm64;
  auto consumes=[&](U i) {
    const U w=ins[i];
    return (bl(w) || (jump(w) && i+delta(w)>=n && exact[i])) &&
           destination(h.caller,i,w)==h.anchor;
  };
  bool found=false;
  for(U i=0;i<n;++i) if(consumes(i)) { found=true;break; }
  if(!found) return;

  __builtin_memset(states,0,n*sizeof(State));
  states[0].reached=states[0].queued=1;
  pending[0]=0;
  U tail=1;
  for(U head=0;head<tail;++head) {
    if(head>=16384 || !h.steps) return;
    --h.steps;
    const U i=pending[head%n],w=ins[i];
    states[i].queued=0;
    if(is_ret(w)) continue;
    const bool cond=conditional(w);
    const U target=i+delta(w);
    if((cond || jump(w)) && target>=n && !exact[i]) return;
    if(!jump(w) && i+1>=n) return;
    auto next=states[i];
    if(!cond && !jump(w) && w!=0xd503201f) {
      uint8_t reg=0;
      const auto usage=decode_reg_usage(w);
      if(is_br_reg(w,reg) || (((w>>25)&7)==2 && !usage.is_call)) return;
      if(usage.is_call) {
        __builtin_memset(next.origin,0,19*sizeof(uint16_t));
        next.origin[30]=0;
        if(bl(w)) next.origin[0]=i+1;
      } else if((w&0x7fe0ffe0)==0x2a0003e0 && (h.bits==32 || w>>31)) {
        const U dst=w&31,src=(w>>16)&31;
        if(dst<31) next.origin[dst]=src==31?0:states[i].origin[src];
      } else if(!(usage.gp_read || usage.gp_write || usage.fp_read || usage.fp_write)) {
        __builtin_memset(next.origin,0,sizeof(next.origin));
      } else {
        for(U k=0;k<31;++k) if((usage.gp_write>>k)&1) next.origin[k]=0;
      }
    }
    auto enqueue=[&](U j) {
      auto& old=states[j];
      bool changed=!old.reached;
      if(changed) old=next;
      else for(U k=0;k<31;++k) if(old.origin[k] && old.origin[k]!=next.origin[k]) {
        old.origin[k]=0;
        changed=true;
      }
      if(changed && !old.queued) {
        old.queued=1;
        pending[tail++%n]=j;
      }
    };
    if((jump(w) || cond) && target<n) enqueue(target);
    if(!jump(w) && (!cond || target!=i+1)) enqueue(i+1);
  }
  for(U i=0;i<n && h.count<64;++i) if(consumes(i)) {
    const U p=states[i].origin[h.key]-1u;
    if(p>=n || p==i || !bl(ins[p]) || !exact[p]) continue;
    U addr=destination(h.caller,p,ins[p]);
    if(addr==h.caller || addr==h.anchor) continue;
    U j=0;
    for(;j<h.count;++j) {
      const auto& prev=h.results[j];
      if(prev.site==h.caller+4*p && prev.consumer_site==h.caller+4*i && prev.key==h.key) break;
    }
    if(j==h.count) h.results[h.count++]={addr,h.caller+4*p,h.anchor,h.caller+4*i,h.key};
  }
}
} // namespace

// The graph lives in ProgramIndex. Stage 2 emits addresses for range I/O;
// stage 3 receives the range start/end columns and validates each target.
extern "C" HEX_WASM_EXPORT("hex_auto_threshold_sources")
int32_t hex_auto_threshold_sources(uint8_t* block,U bytes,U stage,U n) {
  const auto ptr=reinterpret_cast<uintptr_t>(block);
  if(!ptr || (ptr&7) || stage>3 || n>4096 || bytes!=sizeof(Request)+n*80) return -1;
#if defined(HEX_UNIFIED_WASM)
  auto* arena=hex::runtime::shared_scratch_arena();
  const auto base=reinterpret_cast<uintptr_t>(arena->base());
  if(ptr<base || bytes>arena->used() || ptr-base>arena->used()-bytes) return -1;
#elif defined(__wasm__)
  if(uint64_t(ptr)+bytes>uint64_t(__builtin_wasm_memory_size(0))*65536u) return -1;
#endif
  auto& h=*reinterpret_cast<Request*>(block);
  if(h.count>64 || h.visited>24 || h.length>33554432 || h.key>7) return -1;
  if(!stage) {
    h.visited=0;
    return h.range(h.anchor,h.site);
  }
  if(stage==1) {
    if(h.visited>=24 || (h.has_from && h.from!=h.caller) || !h.range(h.caller,h.edge) ||
       !direct(h.word) || destination(h.edge,0,h.word)!=h.anchor) return 0;
    for(U i=0;i<h.visited;++i) if(h.callers[i]==h.caller) return 0;
    h.callers[h.visited++]=h.caller;
    U length=(h.end-h.caller)/4;
    if(length>4096 || length>h.words) return 0;
    h.words-=length;
    return length;
  }
  if(!n || !h.range(h.caller,h.edge) || h.end-h.caller!=n*4) return -1;
  auto* ins=reinterpret_cast<U*>(block+sizeof(Request));
  auto* start=ins+n;
  auto* end=start+n;
  for(U i=0;i<n;++i) {
    const U w=ins[i],target=destination(h.caller,i,w);
    if(stage==2) {
      start[i]=(bl(w) || ((jump(w) || conditional(w)) && i+delta(w)>=n)) && target<h.length?target:invalid;
    } else start[i]=start[i]==target && end[i]>target && end[i]<=h.length && !(end[i]&3);
  }
  if(stage==3) trace(h,n,ins,start,reinterpret_cast<State*>(end+2*n),end+n);
  return 0;
}
