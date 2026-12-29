#include "hex_abi.hpp"
#include "analysis/auto_verify_candidate.hpp"
#include "analysis/auto_verify_ssa.hpp"
#include "analysis/field_access_verifier.hpp"

// The automatic path calls the same standalone scanners as the public API.
extern "C" uint32_t hex_classify_arm64_behavior(const uint8_t*, uint32_t, uint8_t*);
extern "C" uint32_t hex_infer_arm64_abi_v2(const uint8_t*, uint32_t, uint8_t*, uint32_t);
extern "C" uint32_t hex_fingerprint_arm64_func(const uint8_t*, uint32_t, uint8_t*);
uint32_t hex_fingerprint_simhash_version();

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace hex::verify {
static bool valid(const void* p, uint32_t bytes) {
  const uintptr_t addr=reinterpret_cast<uintptr_t>(p);
  if (!p || (addr&7u) || (bytes&3u) || bytes>8u*1024u*1024u) return false;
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
static uint64_t wide(const uint32_t* p) { return p[0] | (uint64_t(p[1])<<32); }

static uint32_t helper(const uint32_t* names, uint32_t count, uint64_t address) {
  uint32_t lo=0, hi=count;
  while (lo<hi) {
    const uint32_t mid=(lo+hi)/2;
    const auto pc=wide(names+mid*3);
    if (address==pc) return names[mid*3+2];
    if (address<pc) hi=mid;
    else lo=mid+1;
  }
  return 0;
}

static void decode(Scan& s, const uint32_t* words, const uint32_t* symbols, uint32_t count) {
  uint32_t self=1, defined=0, page=0;
  uint64_t pages[31]{};
  for (uint32_t i=0;i<s.n;++i) {
    auto& r=s.rows[i];
    r={};
    DecInsn d{};
    decode_arm64_word(words[i],s.pc+4ull*i,s.pc,s.n,&d);
    decode_row(r,words[i],d);
    auto& a=s.sum;
    if (!i || s.rows[i-1].has(Branch|Ret)) r.flags|=BlockStart;
    if (r.has(Load)) ++a.loads;
    if (r.has(Store)) ++a.stores;
    if (r.has(Ret)) ++a.returns;
    if (r.has(Conditional)) ++a.conditional;
    if (r.has(Unknown)) ++a.unknown;
    if (r.has(Branch) && r.has(Direct) && !r.has(Conditional) &&
        (r.target<s.pc || r.target>=s.pc+4ull*s.n)) {
      r.helper=helper(symbols,count,r.target);
      if (r.helper) r.flags|=Call;
    }
    if (r.has(Call)) {
      ++a.calls;
      if (r.has(Indirect)) ++a.indirect;
      else r.helper=helper(symbols,count,r.target);
    }
    if (r.has(Branch) && r.has(Direct) && r.target>=s.pc && r.target<=d.pc) {
      ++a.loops; r.flags|=Loop;
    }
    const uint32_t reads=regbit(r.a)|regbit(r.b)|regbit(r.c)|regbit(r.base);
    a.args|=(reads&~defined)&255u;
    r.self_mask=self;
    a.self|=self;
    if (self&regbit(r.base)) r.flags|=Self;
    uint32_t kills=regbit(r.dst)|regbit(r.dst2);
    if (r.has(Pre|Post)) kills|=regbit(r.base);
    if (r.has(Call)) kills|=r.helper==HEX_HELPER_ARC_IDENTITY ? 0x4007fffeu : 0x4007ffffu;
    if (r.has(Unknown)) kills=UINT32_MAX;
    if (r.op==Add && r.has(Imm) && (page&regbit(r.a))) {
      r.flags|=Ref;
      r.target=pages[r.a]+r.imm;
    }
    page&=~kills;
    if (r.has(Branch|Ret|Unknown)) page=0;
    if (d.kind==DEC_ADRP && r.dst<31) {
      page|=regbit(r.dst);
      pages[r.dst]=r.target;
    }
    defined|=kills;
    self&=~kills;
    if (r.has(Copy) && r.bits==64 && (r.self_mask&regbit(r.a))) self|=regbit(r.dst);
    if (r.has(Load) && r.has(Stack) && !r.has(Indexed|Pre|Post|Pair) && r.size==8) {
      // Restore a spilled self only when the nearest overlapping store
      // wrote the whole pointer through the same, unchanged frame base.
      for (uint32_t j=i;j>0;) {
        const auto& t=s.rows[--j];
        if (t.has(Branch|Ret|Unknown) || t.writes(r.base)) break;
        if (!t.has(Store) || t.base!=r.base) continue;
        if (t.has(Indexed|Pair)) break;
        if (t.disp+int64_t(t.size)<=r.disp || r.disp+8<=t.disp) continue;
        if (t.disp==r.disp && t.size==8 && (t.self_mask&regbit(t.a))) self|=regbit(r.dst);
        break;
      }
    }
  }
  for (uint32_t i=0;i<s.n;++i) {
    auto& r=s.rows[i];
    if (!r.has(Branch) || !r.has(Direct) || r.target<s.pc || r.target>=s.pc+4ull*s.n) continue;
    const auto j=static_cast<uint32_t>((r.target-s.pc)/4);
    auto& dst=s.rows[j];
    if (j!=i+1 && (!dst.has(BlockStart) || !j || dst.has(Join))) dst.flags|=Join;
    dst.flags|=BlockStart;
  }
}

static bool consumes_flags(const Scan& s, uint32_t i) {
  for (uint32_t j=i+1;j<s.n && j<=i+8;++j) {
    const Row& r=s.rows[j];
    if (r.has(UsesFlags)) return true;
    if (r.has(SetsFlags|Branch|Ret|Call|Unknown)) break;
  }
  return false;
}
static void accessors(Scan& s) {
  for (uint32_t i=0;i<s.n;++i) {
    auto& r=s.rows[i];
    if (!r.has(Load|Store) || r.has(Stack|Indexed)) continue;
    if (r.has(Load) && r.dst<zr) {
      const auto regno=r.dst;
      for (uint32_t j=i+1;j<s.n && j<=i+8;++j) {
        const auto& t=s.rows[j];
        if (t.has(Fused) && t.a==regno) r.guard=j;
        if (t.has(Branch|Ret|Call|Unknown)) break;
        if (t.has(SetsFlags) && t.reads(regno) &&
            ((t.op!=Subs && t.op!=Adds) || consumes_flags(s,j))) { r.guard=j; break; }
        if (t.writes(regno) && !t.reads(regno)) break;
      }
      uint32_t want=regno;
      for (uint32_t j=i+1;j<s.n;++j) {
        const auto& t=s.rows[j];
        if (t.has(Ret)) break;
        if (t.has(Call|Branch|Unknown)) { want=none; break; }
        if (t.has(Copy) && t.a==want && t.bits==r.bits) want=t.dst;
        else if (t.writes(want)) { want=none; break; }
      }
      if (want==0 || want==fp) r.flags|=Getter;
    }
    if (r.has(Store)) {
      uint32_t want=r.a;
      for (uint32_t j=i;j>0;) {
        const auto& t=s.rows[--j];
        if (t.has(Call|Branch|Unknown|Ret)) { want=none; break; }
        if (!t.writes(want)) continue;
        if (!t.has(Copy) || t.bits!=r.bits || (t.a>=3 && t.a<=7) ||
            (t.a>fp && t.a<=fp+7)) { want=none; break; }
        want=t.a;
      }
      if (want==2 || want==fp) r.flags|=SetterArg;
    }
  }
}

static bool covered(const Scan& s, const Row& r, bool read) {
  for (uint32_t k=0;k<s.sum.updates;++k) {
    const auto& u=s.updates[k];
    if ((!read || u.kind==Read) && u.base==r.base && u.offset==r.disp) return true;
  }
  return false;
}

// The large-function pass has a fixed backward window and never constructs a
// second graph. A branch join, an opaque instruction or a clobber ends proof.
static void bounded(Scan& s) {
  for (uint32_t i=0;i<s.n;++i) {
    auto& r=s.rows[i];
    if (r.has(Imm) && (r.has(Threshold) || r.op==Adds || r.op==Subs)) {
      r.cmp_reg=r.has(Threshold) ? r.a : r.dst;
      r.threshold=r.imm; r.flags|=HasCompare;
    }
    if (!r.has(Store) || r.has(Join|Indexed) || r.a>=zr) continue;
    uint32_t want=r.a, from=none, count=0;
    Step steps[24];
    bool computed=false;
    for (uint32_t j=i;j && i-j<24;) {
      auto& t=s.rows[--j];
      if (t.has(Unknown|Ret) || (t.has(Branch) && !t.has(Conditional)) ||
          (t.has(Call) && caller_saved(want))) break;
      if (t.writes(want)) {
        if (t.has(Load)) {
          if (t.dst!=want || t.has(Indexed|Pre|Post) || t.writes(t.base)) break;
          from=j;
          for (uint32_t k=j+1;k<i;++k) {
            auto& m=s.rows[k];
            if (m.writes(t.base) || (m.has(Call) && caller_saved(t.base)) ||
                (m.has(Store) && same_slot(t,m))) { from=none; break; }
          }
          break;
        }
        if (!t.op || t.op==Rev || t.dst!=want) break;
        const auto src=t.b==want && t.a!=want ? 1u : 0u;
        const auto other=src==1 ? t.a : t.b;
        steps[count++]={t.imm,j,src,other,t.has(Imm) ? Immediate : other<8 ? Argument : NoOrigin};
        computed|=!is_copy(t.op);
        want=src==1 ? t.b : t.a;
        if (want>=zr) break;
      }
      if (t.has(Join)) break;
    }
    if (!count && from==none) continue;
    const bool same=from!=none && same_slot(r,s.rows[from]) && r.size==s.rows[from].size;
    auto* u=s.add(i,same ? Rmw : from!=none ? Transfer : computed ? Compute : Write,
                  same ? (count ? 100 : 85) : from!=none ? 75 : 60);
    if (!u) return;
    if (from!=none) { u->load=from; u->from=s.rows[from].base; u->from_offset=s.rows[from].disp; }
    while (count) s.append(*u,steps[--count]);
  }
  for (uint32_t i=0;i<s.n;++i) {
    auto& r=s.rows[i];
    if (r.has(Store) && !r.has(Stack|Indexed) && !covered(s,r,false)) s.add(i,Write,85);
    if ((!r.has(Ret) && !(r.has(Branch) && r.has(Direct) && !r.has(Conditional))) || r.has(Join)) continue;
    uint32_t want=0;
    for (uint32_t j=i;j && i-j<12;) {
      auto& t=s.rows[--j];
      if (t.has(Unknown|Ret|Call) || (t.has(Branch) && !t.has(Conditional))) break;
      if (t.has(Join) && !t.writes(want)) break;
      if (!t.writes(want)) continue;
      if (t.has(Load) && !t.has(Indexed|Stack) && t.dst==want && !covered(s,t,true)) {
        if (auto* u=s.add(j,Read,85)) u->load=j;
      }
      if (!t.has(Copy)) break;
      want=t.a;
    }
  }
}

// Read helper offsets from definitions, never from printed operands. Only
// direct helpers and exact copies of self qualify.
static void helpers(Scan& s) {
  for (uint32_t i=0;i<s.n;++i) {
    const auto& r=s.rows[i];
    if (!r.helper || r.helper>HEX_HELPER_OBJC_STORE_WEAK || r.has(Join)) continue;
    const bool prop=r.helper<=HEX_HELPER_OBJC_SET_PROPERTY4;
    if (prop && !(r.self_mask&1u)) continue;
    uint32_t want=prop ? (r.helper==HEX_HELPER_OBJC_SET_PROPERTY4 ? 3u : 2u) : 0u;
    for (uint32_t j=i;j && i-j<24;) {
      auto& t=s.rows[--j];
      if (t.has(Call|Branch|Ret|Unknown)) break;
      if (!t.writes(want)) { if (t.has(Join)) break; continue; }
      if (t.has(Copy) && !t.has(Join) && t.bits==64) { want=t.a; continue; }
      if (!t.has(Imm) || (prop ? t.op!=Mov :
          (t.op!=Add || t.bits!=64 || !(t.self_mask&regbit(t.a))))) break;
      const bool read=r.helper==HEX_HELPER_OBJC_GET_PROPERTY || r.helper==HEX_HELPER_OBJC_LOAD_WEAK;
      if (auto* u=s.add(i,read ? Read : Write,100)) {
        u->offset=static_cast<int64_t>(t.imm); u->root=u->base=0; u->size=8;
        u->flags=IsSelf|IsHelper;
        u->reg=read ? 0u : r.helper==HEX_HELPER_OBJC_SET_PROPERTY ? 3u :
          r.helper==HEX_HELPER_OBJC_SET_PROPERTY4 ? 2u : 1u;
        if (read) u->load=i;
      }
      break;
    }
  }
}

static uint32_t step_op(const Row& r) {
  return r.op==Adds ? Add : r.op==Subs ? Sub : r.op;
}

static void summarize(Scan& s, uint32_t* order, uint32_t* bins) {
  const Update* first=nullptr;
  __builtin_memset(bins,0,s.n*sizeof(uint32_t));
  for (uint32_t i=0;i<s.sum.updates;++i) {
    auto& u=s.updates[i];
    ++bins[u.row];
    if (!(u.flags&(IsStack|Global|Unkeyed))) {
      if (!first) first=&u;
      else if (u.root!=first->root || u.offset!=first->offset) s.sum.multi=1;
    }
    uint32_t amount=0, cap=0, op=NoOp, priority=UINT32_MAX;
    bool clamped=false, scaled=false;
    for (uint32_t j=0;j<u.count;++j) {
      const auto& step=s.steps[u.first+j];
      const auto& t=s.rows[step.row];
      const auto k=step_op(t);
      if (t.has(Clamp) || (k>=Csel && k<=Csneg) || (k>=Fmax && k<=Fminnm)) {
        clamped=true;
        if (!cap && step.origin==Field) cap=j+1;
      }
      const bool scale=(k>=Mul && k<=Udiv) || (k>=Lsl && k<=Asr) || k==Fmul || k==Fdiv;
      scaled|=scale;
      const auto rank=k==Add ? 1u : k==Sub ? 2u : k==Mul ? 3u :
          k==Udiv || k==Sdiv ? 4u : k>=Csel && k<=Csneg ? 5u : 6u;
      if (rank<priority) {
        priority=rank;
        op=rank<=3 ? k : rank==4 ? 51u : rank==5 ? 52u : 50u;
      }
      if (scale || k==Add || k==Sub || k==Fadd || k==Fsub) {
        if (!amount && step.origin!=NoOrigin && step.origin!=Computed) amount=j+1;
      }
    }
    if (u.kind==Transfer) op=u.count ? 49u : 48u;
    if (u.kind==Rmw && !u.count) op=48u;
    u.operation=op | (amount<<8) | (cap<<16) | (clamped ? 1u<<24 : 0u) | (scaled ? 1u<<25 : 0u);
  }
  // Stable two-key sort: row ascending, then descending confidence.
  uint32_t total=0;
  for (uint32_t i=0;i<s.n;++i) { total+=bins[i]; bins[i]=total; }
  for (uint32_t i=total;i>0;--i) order[--bins[s.updates[i-1].row]]=i-1;
  for (uint32_t i=0;i<total;++i) bins[i]=order[i];
  uint32_t p=0;
  constexpr uint32_t scores[]={100,85,75,60};
  for (const auto score : scores)
    for (uint32_t i=0;i<total;++i) if (s.updates[bins[i]].score==score) order[p++]=bins[i];
}

// REG-AUTO-GUARD-PROJECTION (tests/wasm-auto-verify.test.mjs). A CMP
// against w9 is unresolved until propagation proves it. CBZ implies zero.
static uint32_t comparison(const Scan& s, const Row& r) {
  uint32_t code=r.has(HasCompare) && (!s.sum.multi || !r.has(Propagated)) ? 16u : 0u;
  if (r.guard!=none) {
    const auto& g=s.rows[r.guard];
    const bool exact=g.has(HasCompare) && g.cmp_reg==r.dst;
    code|=g.has(Imm)?1u:g.has(Fused)?2u:exact?3u:0u;
    if (exact) code|=g.has(Propagated)?12u:4u;
  }
  return code;
}

static uint32_t pack_bytes(uint32_t a, uint32_t b, uint32_t c, uint32_t d) {
  return (a&255u) | ((b&255u)<<8) | ((c&255u)<<16) | (d<<24);
}

// REG-VERIFY-COLUMNS (#10195, tests/wasm-auto-verify.test.mjs).
// ADD x9,x9,x9 reads x9 once. STR WZR,[x0] reads only x0. Preserve the
// original operand order, including FP register 31, without sorting by ID.
static uint32_t read_registers(const Row& r) {
  const uint32_t operands[]={r.a,r.b,r.c,r.base};
  uint64_t seen=0;
  uint32_t packed=UINT32_MAX, shift=0;
  for (const auto regno : operands) {
    if (regno>=zr || (seen&(1ull<<regno))) continue;
    seen|=1ull<<regno;
    packed=(packed&~(255u<<shift)) | (regno<<shift);
    shift+=8;
  }
  return packed;
}

static void compact(Scan& s, const uint32_t* order, uint32_t* out) {
  // Only dead step storage is reused. Even with every step occupied,
  // halving their width leaves >=72*n words for at most 15*n+12*2*n.
  static_assert(max_rows<8192 && Rev<64 && zr<127 && GlobalValue<8);
  const uint32_t count=s.sum.updates;
  s.sum.reserved[0]=2;
  s.sum.reserved[1]=3*s.sum.steps+15*s.n+12*count;
  for (uint32_t i=0;i<s.sum.steps;++i) {
    const auto step=s.steps[i];
    const auto& r=s.rows[step.row];
    const uint32_t packed=step.row | (step_op(r)<<13) | (step.source<<19) |
        ((step.other&127u)<<21) | (step.origin<<28) | (uint32_t(r.has(Clamp))<<31);
    const uint32_t words[]={uint32_t(step.value),uint32_t(step.value>>32),packed};
    __builtin_memcpy(out+3*i,words,sizeof(words));
  }
  auto* rows=out+3*s.sum.steps;
  auto* updates=rows+10*s.n;
  auto* fields=updates+8*count;
  auto* masks=fields+4*(s.n+count);
  for (uint32_t i=0;i<s.n;++i) {
    const auto& r=s.rows[i];
    auto* p=rows+10*i;
    __builtin_memcpy(p,&r.imm,sizeof(r.imm));
    __builtin_memcpy(p+2,&r.target,sizeof(r.target));
    __builtin_memcpy(p+4,&r.threshold,sizeof(r.threshold));
    p[6]=pack_bytes(r.op,r.bits,r.size,r.cmp_reg);
    p[7]=pack_bytes(r.a,r.b,r.c,comparison(s,r));
    p[8]=pack_bytes(r.dst,r.dst2,r.has(Pre|Post) ? r.base : none,r.base);
    p[9]=read_registers(r);
    __builtin_memcpy(fields+4*i,&r.disp,sizeof(r.disp));
    fields[4*i+2]=r.flags;
    fields[4*i+3]=r.guard;
    masks[i]=r.self_mask;
  }
  for (uint32_t i=0;i<count;++i) {
    const auto& u=s.updates[order[i]];
    auto* p=updates+8*i;
    const bool read=u.kind==Read;
    const auto from=read ? u.offset : u.from_offset;
    __builtin_memcpy(p,&from,sizeof(from));
    p[2]=u.root;
    p[3]=u.row | (u.load<<16);
    p[4]=pack_bytes(u.base,read ? u.base : u.from,u.size,u.reg);
    p[5]=u.first;
    p[6]=pack_bytes(u.count,u.score,u.origin,0);
    p[7]=u.operation;
    auto* field=fields+4*(s.n+i);
    __builtin_memcpy(field,&u.offset,sizeof(u.offset));
    field[2]=u.flags;
    field[3]=u.kind;
  }
}
} // namespace hex::verify

// Input: ARM64 words, sorted (pcLo,pcHi,helper) triples and 8-byte padding.
// Output: summary, row records, updates, order, steps. Trailing workspace is
// private to this call, so the SSA builder cannot reset another bridge's arena.
extern "C" HEX_WASM_EXPORT("hex_auto_verify")
HexStatus hex_auto_verify(uint32_t* buf, uint32_t bytes, uint32_t n, uint64_t pc, uint32_t names) {
  using namespace hex::verify;
  const bool columns=(names&0x80000000u)!=0;
  names&=0x7fffffffu;
  if (!valid(buf,bytes) || (columns && !n) || n>max_rows || names>8192 || pc>UINT64_MAX-4ull*n ||
      (pc&3u)) return HEX_ERR_INVALID_ARG;
  const auto start=(n+names*3+1u)&~1u;
  const auto capacity=n*(n<=ssa_limit ? 48u : 24u);
  const auto end=start+16+60*n+6*capacity;
  if (bytes/4<end+2*n) return HEX_ERR_INVALID_ARG;
  for (uint32_t i=0;i<names;++i) {
    const auto* p=buf+n+3*i;
    if (p[2]>HEX_HELPER_ARC_RELEASE || (i && wide(p-3)>=wide(p))) return HEX_ERR_INVALID_ARG;
  }
  auto* a=reinterpret_cast<Summary*>(buf+start);
  *a={};
  if (!n) { a->mode=3; return HEX_OK; }
  auto* rows=reinterpret_cast<Row*>(a+1);
  auto* updates=reinterpret_cast<Update*>(rows+n);
  auto* order=reinterpret_cast<uint32_t*>(updates+2*n);
  auto* steps=reinterpret_cast<Step*>(order+2*n);
  Scan s{n,pc,*a,rows,updates,steps,capacity};
  decode(s,buf,buf+n,names);
  if (n<=ssa_limit) {
    hex::Arena arena;
    arena.init_fixed(reinterpret_cast<uint8_t*>(buf+end),bytes-4*end);
    SsaFunction f{};
    if (build_arm64_ssa(arena,buf,n,pc,nullptr,&f)==HEX_OK) {
      a->mode=1;
      Proof{s,f}.run();
    }
  }
  if (!a->mode) { a->mode=2; bounded(s); }
  helpers(s);
  if (s.failed) return HEX_ERR_RESOURCE_LIMIT;
  accessors(s);
  summarize(s,order,buf+end);
  if (columns) compact(s,order,buf+start+16+60*n);
  else {
    auto* projection=buf+start+16+60*n+6*a->steps;
    a->reserved[0]=1;
    for (uint32_t i=0;i<n;++i) projection[i]=comparison(s,rows[i]);
  }
  return HEX_OK;
}

// A reusable projection is passed back by the worker. Each row contains
// (offsetLo, offsetHi, flags, guard) and each update (offset, flags, kind).
extern "C" HEX_WASM_EXPORT("hex_auto_field_use")
HexStatus hex_auto_field_use(uint32_t* buf, uint32_t bytes, uint32_t n, uint32_t count,
                             uint64_t offset, uint32_t self_only, uint32_t limit) {
  using namespace hex::verify;
  if (!valid(buf,bytes) || n>max_rows || count>2*n || self_only>1 ||
      bytes/4<5*(n+count)+8) return HEX_ERR_INVALID_ARG;
  auto* out=buf+4*(n+count);
  __builtin_memset(out,0,8*sizeof(uint32_t));
  uint32_t hits=0;
  for (uint32_t i=0;i<n;++i) {
    auto* p=buf+4*i;
    const auto f=p[2];
    if (!(f&(Load|Store)) || f&(Stack|Indexed) || (self_only && !(f&Self))) continue;
    if (wide(p)!=offset) { ++out[3]; continue; }
    if (f&Self) out[2]=1;
    if (f&Load) ++out[0];
    if (f&Store) ++out[1];
    if (n<=limit && f&Getter) out[4]=1;
    if (n<=limit && f&Store) out[5]=1;
    if (n<=limit && f&SetterArg) out[6]=1;
    out[8+hits++]=i;
  }
  // #10244: LDADD is one site and two accesses. Keep Self in bit zero
  // and the distinct row count above it (wasm-auto-verify.test.mjs).
  out[2]|=hits<<1;
  if (out[0] && out[1]) {
    for (uint32_t i=0;i<count;++i) {
      const auto* p=buf+4*(n+i);
      if (p[3]==Rmw && wide(p)==offset && !(p[2]&(IsStack|Global)) &&
          (!self_only || (p[2]&IsSelf))) out[8+n+out[7]++]=i;
    }
  }
  return HEX_OK;
}

// Output is 56 words plus six doubles. Input begins with 2 interned class
// names and 8 ancestors per side, then code, then length-prefixed UTF-16 text.
extern "C" HEX_WASM_EXPORT("hex_auto_verify_candidate")
HexStatus hex_auto_verify_candidate(uint32_t* buf, uint32_t bytes, uint32_t n, uint32_t flags,
                                    uint32_t strings, uint32_t input) {
  using namespace hex::verify;
  constexpr uint32_t scan_flag=64u, behavior_bytes=32u, abi_bytes=56u, fingerprint_bytes=64u;
  constexpr uint32_t scan_bytes=behavior_bytes+abi_bytes+fingerprint_bytes;
  if (!valid(buf,bytes) || n>max_rows || flags>127 || strings>8192 ||
      input>bytes/4 || input<86+n || (input&1u)) return HEX_ERR_INVALID_ARG;
  // REG-VERIFY-JOIN (tests/wasm-auto-verify.test.mjs). One RET needs
  // only 108 bytes for row/hits, but all three scan outputs need 152.
  if ((flags&scan_flag) && (!n || bytes-4*input<scan_bytes)) return HEX_ERR_INVALID_ARG;
  if (!n) { __builtin_memset(buf,0,68*sizeof(uint32_t)); return HEX_OK; }
  hex::preset::Memory workspace{reinterpret_cast<uint8_t*>(buf+input),bytes-4*input};
  auto* rows=workspace.take<Row>(n);
  auto* hits=workspace.take<hex::arm64::RmwHit>(n);
  if (!rows || !hits) return HEX_ERR_RESOURCE_LIMIT;
  const uint32_t* ids=buf+68;
  const uint32_t* words=ids+18;
  const uint32_t text_words=input-86-n;
  Formula formula{};
  if (strings) {
    formula.capacity=2*text_words+1;
    if (!formula.init(workspace)) return HEX_ERR_RESOURCE_LIMIT;
    uint32_t p=86+n;
    for (uint32_t i=0;i<strings;++i) {
      if (input-p<2) return HEX_ERR_INVALID_ARG;
      const uint32_t users=buf[p++], length=buf[p++];
      if (length>65535 || length>2*(input-p)) return HEX_ERR_INVALID_ARG;
      if (users<=2 && !formula.add({reinterpret_cast<const char16_t*>(buf+p),length},i))
        return HEX_ERR_RESOURCE_LIMIT;
      p+=(length+1)/2;
    }
    if (input-p>1) return HEX_ERR_INVALID_ARG;
  }
  Summary summary{};
  Scan s{n,0,summary,rows,nullptr,nullptr,0};
  decode(s,words,nullptr,0);
  __builtin_memset(buf,0,68*sizeof(uint32_t));
  Candidate c{buf,reinterpret_cast<double*>(buf+56),flags,rows,words,n};
  bool related=!ids[0] || !ids[1] || ids[0]==ids[1];
  for (uint32_t i=0;i<8;++i) related|=ids[2+i]==ids[1] || ids[10+i]==ids[0];
  buf[15]=(flags&NamedField) && related;
  if (flags&WantsStores) c.rmw(hits);
  if (flags&WantsNumeric) c.numeric(formula);
  if (flags&WantsDensity) c.density();
  if (flags&scan_flag) {
    // All candidate reads of rows, hits and formula storage are complete.
    // Reuse their workspace. The instruction words precede it and stay live.
    const auto* code=reinterpret_cast<const uint8_t*>(words);
    auto* out=reinterpret_cast<uint8_t*>(buf+input);
    if (hex_classify_arm64_behavior(code,4*n,out)!=1u ||
        hex_infer_arm64_abi_v2(code,4*n,out+behavior_bytes,abi_bytes)!=1u ||
        hex_fingerprint_arm64_func(code,4*n,out+behavior_bytes+abi_bytes)!=1u)
      return HEX_ERR_INTERNAL;
    buf[16]=hex_fingerprint_simhash_version();
    buf[17]=scan_bytes;
  }
  return HEX_OK;
}

// Resolve direct call destinations from words before crossing the worker
// boundary. An address-looking comment in the operand string is not a symbol.
extern "C" HEX_WASM_EXPORT("hex_auto_verify_targets")
HexStatus hex_auto_verify_targets(uint32_t* buf, uint32_t bytes, uint32_t n, uint64_t pc) {
  using namespace hex::verify;
  if (!valid(buf,bytes) || n>max_rows || bytes/4<3*n+1 || (pc&3u) ||
      pc>UINT64_MAX-4ull*n) return HEX_ERR_INVALID_ARG;
  auto* out=buf+n;
  uint32_t count=0;
  for (uint32_t i=0;i<n;i++) {
    uint64_t target=0;
    if (!hex_arm64_branch_imm26(buf[i],pc+4ull*i,&target)) continue;
    out[1+count*2]=static_cast<uint32_t>(target);
    out[2+count*2]=static_cast<uint32_t>(target>>32);
    ++count;
  }
  out[0]=count;
  return HEX_OK;
}

#include "analysis/auto_verify_accessors.hpp"
