#include "hex_abi.hpp"
#include "arm64_insn_bits.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

// Shapes of a requested operation inside a bounded body: a virtual getter,
// an addition and the setter; a labelled setter and a check of the same
// state. They order candidates which something else already found. None of
// them names a type, a call target or a field.
namespace {
using namespace hex::arm64;
using U=uint32_t;
using A=uint64_t;
constexpr U none=UINT32_MAX;

struct Words {
  const U* p;
  U n;
  U operator[](U i) const { return i<n?p[i]:0; }
};
constexpr bool is(U w,U mask,U value) { return (w&mask)==value; }
constexpr U reg(U w,U shift) { return (w>>shift)&31; }
constexpr U rd(U w) { return w&31; }
constexpr U rs(U w) { return reg(w,5); }
constexpr int32_t extend(U x,U n) { return static_cast<int32_t>(x<<(32-n))>>(32-n); }
constexpr U copied(U w) { return is(w,0xffe0ffe0,0xaa0003e0)?reg(w,16):none; }
constexpr U immediate(U w) { return ((w>>10)&4095)*((w>>22)&1?4096:1); }
constexpr bool add_immediate(U w) { return is(w,0xff800000,0x91000000); }
constexpr bool move_immediate(U w) { return is(w,0xff800000,0x52800000) || is(w,0xff800000,0xd2800000); }
constexpr A moved(U w) { return A((w>>5)&0xffff)<<(((w>>21)&3)*16); }
constexpr bool direct_call(U w) { return w>>26==0x25; }
constexpr int32_t call_target(U w,U at) { return static_cast<int32_t>(at)+extend(w&0x03ffffff,26); }
bool returns(U w) { return decode_reg_usage(w).is_ret; }
bool writes(U w,U r) { return r<31 && (decode_reg_usage(w).gp_write&(1u<<r)); }

// ---- A virtual getter, an addition and the setter of the same receiver ----
struct Call { U base,slot;bool ok,adjusted; };
Call call_at(U table,U slot,U receiver,U invoke) {
  if(!is(invoke,0xfffffc1f,0xd63f0000) || !is(receiver,0xffe0ffff,0xaa0003e0)) return {};
  const U base=reg(receiver,16),from=rd(table),callee=rd(slot);
  if(base<19 || base>28 || from==base || from==31 || callee==base || callee==0 || callee==31 ||
     rs(table)!=base || !is(slot,0xffc00000,0xf9400000) || rs(slot)!=from || rs(invoke)!=callee) return {};
  // A pre-indexed load reads the vtable of the adjusted receiver.
  const bool adjusted=is(table,0xffe00c00,0xf8400c00);
  if(!adjusted && !is(table,0xfffffc00,0xf9400000)) return {};
  return {base,(slot>>10)&4095,true,adjusted};
}
bool virtual_update(Words w) {
  for(U i=0;i+12<w.n;++i) {
    const Call getter=call_at(w[i],w[i+1],w[i+2],w[i+3]);
    if(!getter.ok) continue;
    // Accept only two vtable loads and one AAPCS64 result-to-argument
    // addition between the calls, with the loads on either side of it.
    for(U delta=0;delta<=2;delta+=2) {
      const U calc=w[i+4+delta],amount=reg(calc,16);
      if(!is(calc,0x3fe0fc00,0x0b000000) || rd(calc)!=1 || rs(calc)!=0 ||
         amount<19 || amount>28 || amount==getter.base) continue;
      const U load=i+4+(delta?0:1),table=rd(w[load]),slot=rd(w[load+1]);
      if(table==amount || slot==amount || table<2 || slot<2) continue;
      const Call setter=call_at(w[load],w[load+1],w[i+7],w[i+8]);
      if(!setter.ok || setter.adjusted || setter.base!=getter.base || setter.slot==getter.slot) continue;
      const Call again=call_at(w[i+9],w[i+10],w[i+11],w[i+12]);
      if(again.ok && !again.adjusted && again.base==getter.base && again.slot==getter.slot) return true;
    }
  }
  return false;
}

// ---- Which indexed state an accessor reads or writes ----
struct Access {
  int32_t slot;
  U stride,width,extension;
  bool write;
  bool matches(const Access& o) const {
    return slot==o.slot && stride==o.stride && width==o.width && extension==o.extension;
  }
};
struct Footprint {
  static constexpr U cap=64;
  Access rows[cap];
  U n;
};
struct Place {
  enum Kind : U { Unknown,Receiver,Index,Stack,Constant } kind;
  int32_t disp;
  U stride,extension;
  A value;
};
// The loop `add x8,x8,#4; cmp x8,#16; b.ne` copies 16 consecutive bytes.
U counted_bytes(Words w,U i,U counter,U width) {
  const U inc=w[i+1],cmp=w[i+2],back=w[i+3];
  if(i+3>=w.n || !is(inc,0xffc00000,0x91000000) || rd(inc)!=counter || rs(inc)!=counter || immediate(inc)!=width ||
     !is(cmp,0xffc0001f,0xf100001f) || rs(cmp)!=counter || !is(back,0xff00001f,0x54000001)) return 0;
  const int32_t local=static_cast<int32_t>(i)+3+extend((back>>5)&0x7ffff,19);
  if(local<0 || local>static_cast<int32_t>(i) || static_cast<int32_t>(i)-local>12) return 0;
  const U total=immediate(cmp);
  if(total<width || total>16 || total%width) return 0;
  for(U j=local;j<i;++j) if(writes(w[j],counter)) return 0;
  return total;
}
struct StackBytes {
  struct Cell { int32_t at;U origin; } cells[1024];
  U n;
  void set(int32_t at,U origin) {
    for(U i=0;i<n;++i) if(cells[i].at==at) { cells[i].origin=origin;return; }
    if(n<1024) cells[n++]={at,origin};
  }
  U get(int32_t at) const {
    for(U i=0;i<n;++i) if(cells[i].at==at) return cells[i].origin;
    return 0;
  }
};
// Origins are 0 for unknown, 1 for the value argument, and an access + 2.
void footprint(Words w,Footprint& out,StackBytes& stack) {
  out.n=stack.n=0;
  if(!w.n || w.n>Footprint::cap) return;
  Place state[31]{};
  state[0].kind=Place::Receiver;
  state[1].kind=Place::Index;
  for(auto& p:state) p.extension=none;
  Access keys[Footprint::cap];
  U known=0,gp[31]{},fp[32]{};
  gp[2]=1;
  const auto put=[&](const Access& a) { if(out.n<Footprint::cap) out.rows[out.n++]=a; };
  const auto join=[](U a,U b) -> U { return !a?b:!b || a==b?a:0; };
  for(U i=0;i<w.n;++i) {
    const U x=w[i];
    const auto usage=decode_reg_usage(x);
    if(usage.is_ret) { if(gp[0]>1) put(keys[gp[0]-2]);break; }
    // A branch never contributes a new origin. Keep what came before it.
    if(usage.is_call || is_uncond_branch(x) || is_cond_branch(x)) break;
    const auto direct=decode_imm_mem(x);
    const bool offset=!direct.valid && is(x,0x3f200c00,0x38200800) && ((x>>12)&15)==6 && ((x>>22)&3)<2;
    const bool memory=direct.valid || offset;
    const bool store=direct.valid?direct.is_store:!((x>>22)&3);
    const U base_reg=direct.valid?U(direct.rn):rs(x),span=direct.valid?U(direct.width):1u<<(x>>30);
    const bool back=direct.valid && direct.writeback,real=direct.valid && direct.is_float;
    const int32_t disp=direct.valid?direct.disp:0;
    const bool pair=is(x,0x3a000000,0x28000000) && rs(x)==31;
    const U mode=(x>>23)&3;
    if((direct.valid && direct.rn==31 && back) || is(x,0x3f00001f,0x1100001f) ||
       (pair && (mode==1 || mode==3 || !((x>>22)&1))) || (offset && store && base_reg==31)) {
      stack.n=0;
      for(auto& p:state) if(p.kind==Place::Stack) p.kind=Place::Unknown;
    }
    Place base{};
    if(memory) {
      if(base_reg<31) base=state[base_reg];
      else base.kind=Place::Stack;
    }
    const U rm=reg(x,16);
    const bool zero_index=offset && rm<31 && state[rm].kind==Place::Constant && !state[rm].value;
    const U width=!memory?0:!offset?span:zero_index?counted_bytes(w,i,rm,span):0;
    const bool keyed=base.kind==Place::Receiver && memory && !back && width && width<=16;
    const Access key{base.disp+disp,base.stride,width,base.extension,store};
    U origin=0;
    bool to_fp=false;
    if(memory && !back) {
      if(store) {
        const U value=real?fp[rd(x)]:rd(x)<31?gp[rd(x)]:0;
        if(keyed && value==1) put(key);
        if(base.kind==Place::Stack && !offset)
          for(U b=0;b<span;++b) stack.set(base.disp+disp+static_cast<int32_t>(b),value);
      } else {
        to_fp=real;
        if(keyed && key.stride && known<Footprint::cap) { keys[known++]=key;origin=known+1; }
        else if(base.kind==Place::Stack && (!offset || zero_index)) {
          const U n=offset?span:width;
          origin=stack.get(base.disp+disp);
          for(U b=1;origin && b<n;++b) if(stack.get(base.disp+disp+static_cast<int32_t>(b))!=origin) origin=0;
        }
      }
    }
    const U dst=rd(x),rn=rs(x),copy=copied(x);
    if(!memory) {
      if(copy!=none) origin=copy<31?gp[copy]:0;
      else if(is(x,0x7fe0fc00,0x4a000000) && rn!=rm) origin=join(rn<31?gp[rn]:0,rm<31?gp[rm]:0);
      else if(is(x,0xfffffc00,0x1e260000) || is(x,0xfffffc00,0x9e660000)) origin=fp[rn];
      // Vector move, widen, permute and EOR: the possible dependence of the
      // register is tracked, not the value of a particular lane.
      else if(is(x,0x9f80fc00,0x0f00a400)) { to_fp=true;origin=fp[rn]; }
      else if(is(x,0xbfe0fc00,0x2e201c00) && rn!=rm) { to_fp=true;origin=join(fp[rn],fp[rm]); }
      else if(is(x,0xbf20dc00,0x0e001800)) { to_fp=true;origin=join(fp[rn],fp[rm]); }
      else if(((x>>25)&7)==7) for(auto& f:fp) f=0;
    }
    Place next{};
    next.extension=none;
    bool placed=true;
    if(copy!=none) { if(copy<31) next=state[copy]; }
    else if(is(x,0xffc00000,0x91000000) &&
            (rn==31 || state[rn].kind==Place::Receiver || state[rn].kind==Place::Stack)) {
      if(rn==31) next.kind=Place::Stack;
      else next=state[rn];
      next.disp+=immediate(x);
    } else if(is(x,0xff200000,0x8b200000) && rn<31 && rm<31 && state[rn].kind==Place::Receiver &&
              !state[rn].stride && state[rm].kind==Place::Index) {
      const U ext=(x>>13)&7,shift=(x>>10)&7;
      placed=(ext==2 || ext==6) && shift<=4;
      if(placed) { next=state[rn];next.stride=1u<<shift;next.extension=ext; }
    } else if(move_immediate(x)) { next.kind=Place::Constant;next.value=moved(x); }
    else placed=false;
    for(U j=0;j<31;++j) if(usage.gp_write&(1u<<j)) { state[j].kind=Place::Unknown;gp[j]=0; }
    for(U j=0;j<32;++j) if(usage.fp_write&(1u<<j)) fp[j]=0;
    if(to_fp) fp[dst]=origin;
    else if(dst<31 && origin) gp[dst]=origin;
    else if(!memory && dst<31 && !usage.gp_write && !usage.gp_read && !is(x,0x1f00001f,0x1100001f)) gp[dst]=0;
    if(dst<31 && placed) state[dst]=next;
  }
}

// ---- A labelled setter, and a check of the same state in its callers ----
bool branch_offset(U w,int32_t& out) {
  if(w>>26==5) out=extend(w&0x03ffffff,26);
  else if(is(w,0x7e000000,0x36000000)) out=extend((w>>5)&0x3fff,14);
  else if(is_cond_branch(w)) out=extend((w>>5)&0x7ffff,19);
  else return false;
  return true;
}
bool enters(Words w,U lo,U hi) {
  for(U i=0;i<w.n;++i) {
    int32_t delta;
    if((i>=lo && i<=hi) || !branch_offset(w[i],delta)) continue;
    const int32_t to=static_cast<int32_t>(i)+delta;
    if(to>=static_cast<int32_t>(lo) && to<=static_cast<int32_t>(hi)) return true;
  }
  return false;
}
// `seen` holds one mark per word, `todo` three words per word.
bool reaches_without(Words w,U goal,U avoid,uint8_t* seen,int32_t* todo) {
  __builtin_memset(seen,0,w.n);
  U used=1;
  todo[0]=0;
  for(U n=0;n<used;++n) {
    const int32_t i=todo[n];
    if(i<0 || i>=static_cast<int32_t>(w.n) || U(i)==avoid || seen[i]) continue;
    if(U(i)==goal) return true;
    seen[i]=1;
    const U x=w[i];
    int32_t delta;
    const bool jumps=branch_offset(x,delta),always=is_uncond_branch(x);
    if(returns(x)) continue;
    if(always && !jumps) return true; // an unknown target can reach anything
    if(jumps) todo[used++]=i+delta;
    if(!always) todo[used++]=i+1;
  }
  return false;
}
int32_t prior_write(Words w,U index,U r,U lo) {
  for(U i=index;i>lo;--i) {
    const auto usage=decode_reg_usage(w[i-1]);
    if(r<31 && (usage.gp_write&(1u<<r))) return static_cast<int32_t>(i)-1;
    if(r<19 && usage.is_call) return -1;
  }
  return -1;
}
constexpr U back(U i,U n) { return i>n?i-n:0; }
// The constant distance of a receiver from its object, or 0.
A receiver_tag(Words w,U at,U r) {
  for(U depth=0;depth<3;++depth) {
    const int32_t i=prior_write(w,at,r,back(at,160));
    if(i<0) return 0;
    const U x=w[i],c=copied(x);
    if(c!=none) { at=i;r=c;continue; }
    if(add_immediate(x) && rs(x)!=31 && immediate(x)) return immediate(x);
    if(is(x,0xffe0fc00,0x8b000000)) for(U operand=0;operand<2;++operand) {
      const int32_t j=prior_write(w,i,operand?reg(x,16):rs(x),back(i,12));
      if(j>=0 && move_immediate(w[j]) && moved(w[j])) return moved(w[j]);
    }
    return 0;
  }
  return 0;
}
struct Args { int32_t slot;U index,receiver,copy;bool ok; };
Args local_args(Words w,U site) {
  const int32_t x0=prior_write(w,site,0,back(site,5)),x1=prior_write(w,site,1,back(site,5));
  if(x0<0 || x1<0) return {};
  const U receiver=copied(w[x0]),index=copied(w[x1]);
  if(receiver==none || index==none || receiver<19 || receiver>28 || index<19 || index>28 || receiver==index) return {};
  const int32_t r=prior_write(w,x0,receiver,back(x0,96));
  if(r<0) return {};
  const auto load=decode_imm_mem(w[r]);
  if(!load.valid || load.is_store || load.is_float || load.writeback || load.rn!=31 || load.width!=8 || load.rt!=receiver) return {};
  return {load.disp,index,U(r),U(x1),true};
}
// Both receivers must be loaded from one local, which is set once.
A slot_tag(Words w,const Args& a,const Args& b,uint8_t* seen,int32_t* todo) {
  if(a.slot!=b.slot || a.index!=b.index) return 0;
  const U lo=a.receiver<b.receiver?a.receiver:b.receiver,hi=a.receiver<b.receiver?b.receiver:a.receiver;
  const U first=a.copy<b.copy?a.copy:b.copy,last=a.copy<b.copy?b.copy:a.copy;
  const U end=hi>last?hi:last;
  int32_t store=-1;
  for(U i=0;i<=end;++i) {
    const U x=w[i];
    const auto m=decode_imm_mem(x);
    if(m.valid && m.rn==31 && m.is_store && m.disp<a.slot+8 && m.disp+static_cast<int32_t>(m.width)>a.slot) {
      if(store>=0 || i>=lo || m.disp!=a.slot || m.width!=8 || m.writeback || m.is_float) return 0;
      store=static_cast<int32_t>(i);
    }
    if(i>=first && i<=last && writes(x,a.index)) return 0;
    if(store<0 || i<=U(store) || i>hi) continue;
    if((m.valid && m.writeback && m.rn==31) || is(x,0x3f00001f,0x1100001f)) return 0;
    if(is(x,0x3a000000,0x28000000) && rs(x)==31) {
      const U mode=(x>>23)&3;
      const int32_t bytes=x&0x04000000?4<<(x>>30):4<<(x>>31),disp=extend((x>>15)&127,7)*bytes;
      if(mode==1 || mode==3 || (!(x&0x00400000) && disp<a.slot+8 && disp+2*bytes>a.slot)) return 0;
    }
    if(is(x,0x3b200c00,0x38200800) && rs(x)==31 && !(x&0x00400000)) return 0;
  }
  if(store<0 || reaches_without(w,a.receiver,store,seen,todo) || reaches_without(w,b.receiver,store,seen,todo)) return 0;
  return receiver_tag(w,store,rd(w[store]));
}
bool logical_arithmetic(U w) {
  return is(w,0x1f000000,0x0b000000) || is(w,0x1f000000,0x1b000000) || is(w,0x1f800000,0x13000000) ||
    is(w,0x1f800000,0x11000000) || is(w,0x1f000000,0x0a000000);
}
struct Setter { int32_t target;U pad;A tag; };
// A data argument that changed after a keyed lookup. Only local direct calls
// may pass the literal, or the stack address of a temporary that wraps it.
bool anchored_setter(Words w,U start,Setter& out) {
  const U seeded=w[start];
  if(start>=w.n || !add_immediate(seeded) || rd(seeded)==31) return false;
  enum Kind : U { Nothing,Literal,Lookup,Changed,Frame };
  struct Value { Kind kind;U at; } regs[31]{};
  regs[rd(seeded)].kind=Literal;
  bool wrapped=false,result=false;
  U wrapper=0,result_index=0;
  for(U i=start+1;i<w.n && i<start+72;++i) {
    const U x=w[i];
    const auto usage=decode_reg_usage(x);
    if(usage.is_ret || is_uncond_branch(x)) return false;
    if(is_cond_branch(x)) { if(result || wrapped) return false;continue; }
    if(usage.is_call) {
      if(!direct_call(x)) return false;
      if(regs[2].kind==Changed && result && regs[0].kind!=Literal && regs[1].kind!=Literal) {
        out={call_target(x,i),0,receiver_tag(w,i,0)};
        return out.tag && !enters(w,result_index+1,i);
      }
      const bool by_wrapper=wrapped && regs[1].kind==Frame && regs[1].at==wrapper;
      Kind value=Nothing;
      if(regs[0].kind==Frame && regs[1].kind==Literal) { wrapped=true;wrapper=regs[0].at; }
      else if(regs[1].kind==Literal || by_wrapper) { value=Lookup;result=true;result_index=i; }
      else if(result) return false;
      for(U r=0;r<19;++r) regs[r]={};
      regs[0].kind=value;
      continue;
    }
    const auto m=decode_imm_mem(x);
    if(wrapped && m.valid && m.is_store && m.rn==31 && m.disp>=static_cast<int32_t>(wrapper) &&
       m.disp<static_cast<int32_t>(wrapper)+24) return false;
    const U copy=copied(x),r=rd(x);
    const bool zeroing=rs(x)==reg(x,16) && (is(x,0x7fe0fc00,0x4a000000) || is(x,0x7fe0fc00,0x4b000000));
    Value value{};
    if(copy!=none) { if(copy<31) value=regs[copy]; }
    else if(add_immediate(x) && rs(x)==31) value={Frame,immediate(x)};
    else if(result && !zeroing && logical_arithmetic(x)) {
      for(U j=0;j<31;++j) if((usage.gp_read&(1u<<j)) && (regs[j].kind==Lookup || regs[j].kind==Changed)) value.kind=Changed;
    }
    for(U j=0;j<31;++j) if(usage.gp_write&(1u<<j)) regs[j]={};
    if(writes(x,r)) regs[r]=value;
  }
  return false;
}
// Recheck a string reference in the code, so that a stale index or a nearby
// load cannot start the trace.
U literal_anchor(Words w,A start,A label,U index) {
  for(U i=index;i<=index+1;++i) {
    if(!i || i>=w.n) continue;
    const U lo=w[i],hi=w[i-1];
    if(!is(hi,0x9f000000,0x90000000) || !add_immediate(lo) || rd(hi)!=rs(lo)) continue;
    const int32_t pages=extend((((hi>>5)&0x7ffff)<<2)|((hi>>29)&3),21);
    const A page=((start+4ull*(i-1))&~A(4095))+static_cast<A>(static_cast<int64_t>(pages)*4096);
    if(page+immediate(lo)==label) return i;
  }
  return none;
}
struct Check { int32_t target;U at; };
constexpr U check_limit=16;
// Conditional uses of an accessor whose receiver and index are those of the
// setter call. The accessor bodies are compared by the caller.
U state_checks(Words w,U setter,A tag,Check* out,uint8_t* seen,int32_t* todo) {
  const Args writer=local_args(w,setter);
  if(!writer.ok) return 0;
  U links=0,n=0;
  for(U i=0;i+1<w.n;++i) {
    const U cond=w[i+1];
    if(!direct_call(w[i]) || !(is(cond,0x7e00001f,0x34000000) || is(cond,0x7e00001f,0x36000000))) continue;
    int32_t delta=0;
    branch_offset(cond,delta);
    const int32_t target=static_cast<int32_t>(i)+1+delta;
    if(target<0 || target>=static_cast<int32_t>(w.n) || delta==1 || !delta) continue;
    if(links++>=check_limit) break;
    if(enters(w,i+1,i+1)) continue;
    const Args reader=local_args(w,i);
    if(reader.ok && slot_tag(w,writer,reader,seen,todo)==tag) out[n++]={call_target(w[i],i),i+1};
  }
  return n;
}
// Smallest set of increase events that may supplement a ranking: the fields
// with a known object and the most distinct sites come first.
struct Growth { A sites[8];U known,size,increases,count,weight,order; };
static_assert(sizeof(Growth)==88);

enum Mode : U { VirtualUpdate,Anchor,Checks,Compare,Increases };
struct Body { U offset,count; };
} // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_operation")
int32_t hex_auto_operation(uint8_t* block,U bytes,U mode,U n,U extra) {
  const auto addr=reinterpret_cast<uintptr_t>(block);
  if(!block || (addr&7) || (bytes&7) || bytes>18u*1024u*1024u || mode>Increases || !n || n>200000) return -1;
#if defined(HEX_UNIFIED_WASM)
  auto* arena=hex::runtime::shared_scratch_arena();
  const auto base=reinterpret_cast<uintptr_t>(arena->base());
  if(addr<base || bytes>arena->used() || addr-base>arena->used()-bytes) return -1;
#endif
  auto* data=reinterpret_cast<U*>(block);
  if(mode==Increases) {
    if(A(n)*sizeof(Growth)!=bytes) return -1;
    auto* rows=reinterpret_cast<Growth*>(block);
    U top[8],used=0,eligible=0;
    for(U i=0;i<n;++i) {
      auto& r=rows[i];
      if(r.count>8 || r.known>1) return -1;
      if(!r.increases || !r.count || (r.size!=1 && r.size!=2 && r.size!=4 && r.size!=8)) continue;
      ++eligible;
      U distinct=0;
      A first=r.sites[0];
      for(U j=0;j<r.count;++j) {
        U k=0;
        while(k<j && r.sites[k]!=r.sites[j]) ++k;
        distinct+=k==j;
        if(r.sites[j]<first) first=r.sites[j];
      }
      r.weight=distinct+(r.known?9:0);
      U pos=used;
      const auto before=[&](U a) {
        const auto& t=rows[a];
        A lowest=t.sites[0];
        for(U j=1;j<t.count;++j) if(t.sites[j]<lowest) lowest=t.sites[j];
        return r.weight!=t.weight?r.weight>t.weight:first<lowest;
      };
      while(pos && before(top[pos-1])) --pos;
      if(pos==8) continue;
      if(used<8) ++used;
      for(U j=used-1;j>pos;--j) top[j]=top[j-1];
      top[pos]=i;
    }
    data[0]=eligible;
    for(U i=0;i<used;++i) data[1+i]=top[i];
    return static_cast<int32_t>(used);
  }
  if(mode==VirtualUpdate) {
    const U words=bytes/4;
    if(2*n>words) return -1;
    auto* rows=reinterpret_cast<Body*>(data);
    for(U i=0;i<n;++i) {
      const auto r=rows[i];
      if(r.count>256 || r.offset<2*n || r.offset>words || r.count>words-r.offset) return -1;
      rows[i].count=virtual_update({data+r.offset,r.count});
    }
    return static_cast<int32_t>(n);
  }
  if(mode==Anchor) {
    // [start:u64][label:u64][n words] -> [target:i32][pad][tag:u64]
    if(bytes<16 || n>(bytes-16)/4 || extra>=n) return -1;
    const A* in=reinterpret_cast<const A*>(block);
    const Words w{data+4,n};
    const U at=literal_anchor(w,in[0],in[1],extra);
    Setter hit{};
    if(at==none || !anchored_setter(w,at,hit)) return 0;
    *reinterpret_cast<Setter*>(block)=hit;
    return 1;
  }
  if(mode==Checks) {
    // [tag:u64][n words][n marks][3n+1 pending] -> up to 16 (target, branch)
    const A need=8+16*sizeof(Check)+4ull*n+n+16+4ull*(3ull*n+1);
    if(bytes<need || extra>=n) return -1;
    auto* out=reinterpret_cast<Check*>(block+8);
    auto* code=reinterpret_cast<U*>(out+check_limit);
    auto* todo=reinterpret_cast<int32_t*>(code+n);
    auto* seen=reinterpret_cast<uint8_t*>(todo+3*n+1);
    return static_cast<int32_t>(state_checks({code,n},extra,*reinterpret_cast<const A*>(block),out,seen,todo));
  }
  // Compare: body 0 is the setter. Returns the first accessor that reads what
  // the setter writes, 0 if none does, and -2 if the setter writes no state.
  const U words=bytes/4;
  const U work=sizeof(StackBytes)+2*sizeof(Footprint);
  if(bytes<work || n>check_limit+1 || 2*n>(bytes-work)/4) return -1;
  const U limit=words-work/4;
  auto* rows=reinterpret_cast<const Body*>(data);
  auto* stack=reinterpret_cast<StackBytes*>(block+bytes-work);
  auto* writer=reinterpret_cast<Footprint*>(stack+1);
  auto* reader=writer+1;
  for(U i=0;i<n;++i) {
    if(rows[i].offset>limit || rows[i].count>limit-rows[i].offset) return -1;
    auto* at=i?reader:writer;
    footprint({data+rows[i].offset,rows[i].count},*at,*stack);
    if(!i) {
      bool any=false;
      for(U j=0;j<writer->n;++j) if(writer->rows[j].write && writer->rows[j].stride) any=true;
      if(!any) return -2;
      continue;
    }
    for(U j=0;j<reader->n;++j) {
      const auto& a=reader->rows[j];
      if(a.write || !a.stride) continue;
      for(U k=0;k<writer->n;++k) if(writer->rows[k].write && a.matches(writer->rows[k])) return static_cast<int32_t>(i);
    }
  }
  return 0;
}
