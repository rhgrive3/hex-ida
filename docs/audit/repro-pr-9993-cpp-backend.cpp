// PR #9993 B4/7/8/9: drive the real C backend on small typed IR programs.
// stdout is compiled as C by the sibling replay script. Only current, valid
// programs are executed; historical and negative cases are inspected as text.
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <initializer_list>
#include "decompiler/ir/ir_c_backend.hpp"
using namespace hex::decompiler::ir;

alignas(64) static uint8_t storage[8u<<20];
struct IR {
  IrInst a[64]{};
  BlockTerm t[4]{};
  uint64_t addrs[4]{};
  PhiArg pa[48]{};
  uint32_t n=0, blk=0, pn=0;
  IR() {
    for (unsigned i=0;i<4;i++) {
      t[i].val=kNoVal;t[i].succ_true=t[i].succ_false=-1;
      addrs[i]=0x1000+0x100*i;t[i].pc=addrs[i]+0xFC;
    }
  }
  uint32_t add(IrOp op,uint8_t w,uint32_t x=kNoVal,uint32_t y=kNoVal,uint64_t imm=0) {
    assert(n<64);
    auto& i=a[n];i.op=op;i.width=w;i.src0=x;i.src1=y;i.src2=i.mem_token=i.slot=kNoVal;
    i.reg_class=REG_CLASS_GP;i.block=blk;i.imm=imm;i.pc=addrs[blk]+4*n;i.var_idx=-1;
    return n++;
  }
  uint32_t c(uint64_t v,uint8_t w=64) {return add(OP_CONST,w,kNoVal,kNoVal,v);}
  uint32_t p(unsigned id) {auto r=add(OP_PARAM,64);a[r].slot=reg_slot_gp(id);return r;}
  void ret(unsigned id){t[blk].op=TERM_RET;t[blk].val=id;}
  IrCBackendResult run(const char* name, CType result=CType::u(64u), bool emit=true) {
    hex::Arena arena;arena.init_fixed(storage,sizeof(storage));
    IrCBackendInput in{};
    in.insts=a;in.io_inst_count=&n;in.inst_cap=64;in.block_terms=t;in.block_count=blk+1;
    in.block_addrs=addrs;in.phi_args=pn?pa:nullptr;in.phi_arg_count=pn;
    IrCBackendConfig cfg{};
    cfg.ret_type=result;cfg.naming.default_func_name=name;cfg.naming.default_func_name_len=std::strlen(name);
    auto r=run_ir_c_backend(arena,in,cfg);
    assert(r.ok && r.printed.text);
#if PHASE == 2
    if (emit) { assert(!r.validate_failed()); std::puts(r.printed.text); }
#endif
    return r;
  }
};

static bool has(const IrCBackendResult& r, const char* text) {
  return std::strstr(r.printed.text,text) != nullptr;
}
static void scalar() {
  for (IrOp op : {OP_ASR, OP_LSR, OP_UDIV, OP_SDIV, OP_FP_SCVTF, OP_FP_UCVTF}) {
    IR b;
    const bool fp=op==OP_FP_SCVTF || op==OP_FP_UCVTF;
    auto x=b.p(0), y=fp?kNoVal:b.p(1);
    auto z=b.add(op,fp?64:32,x,y,fp?32:0);
    if (fp) { b.a[z].reg_class=REG_CLASS_VEC; b.a[z].vec_subview=VEC_SUB_D; }
    b.ret(z);
    const char* name=op==OP_ASR?"asr":op==OP_LSR?"lsr":op==OP_SDIV?"sdiv":
                     op==OP_UDIV?"udiv":op==OP_FP_SCVTF?"scvt":"ucvt";
    auto r=b.run(name,fp?CType::f(64u):CType::u(32u));
    if (BATCH==4) {
      if (op==OP_ASR || op==OP_SDIV) assert(has(r,"(int32_t)a1")==bool(PHASE));
      if (op==OP_LSR) assert(has(r,"(uint32_t)a1")==bool(PHASE));
    }
    if (BATCH==8 && fp) assert(has(r,"32_t)a1")==bool(PHASE));
    if (BATCH==9 && op==OP_UDIV) assert(has(r,"(uint32_t)a1 / (uint32_t)a2")==bool(PHASE));
  }
  for (unsigned w : {8u,16u,32u}) for (bool sign : {false,true}) {
    IR b;
    auto x=b.p(0);
    b.ret(b.add(sign?OP_SEXT:OP_ZEXT,64,x,kNoVal,w));
    char name[32],needle[32];
    std::snprintf(name,sizeof(name),"%cext%u",sign?'s':'z',w);
    std::snprintf(needle,sizeof(needle),"(%sint%u_t)",sign?"":"u",w);
    auto r=b.run(name);
    if (BATCH==4) assert(has(r,needle)==bool(PHASE));
  }
  if (BATCH==9 || PHASE==2) {
    for (uint8_t tag : {kMulSubopNormal,kMulSubopUmulh,kMulSubopSmulh}) {
      IR b;
      auto x=b.p(0), y=b.p(1), v=b.add(OP_MUL,64,x,y);
      b.a[v].subop=tag;
      b.ret(v);
      auto r=b.run(tag==0?"mullo":tag==1?"umulhi":"smulhi");
      assert(has(r,">> 64")==bool(tag && PHASE));
      if (PHASE==2 && tag==1) assert(has(r,"(unsigned __int128)a1 * (unsigned __int128)a2 >> 64"));
      if (PHASE==2 && tag==2) assert(has(r,"(unsigned __int128)((__int128)(int64_t)a1 * (__int128)(int64_t)a2) >> 64"));
    }
  }
  for (unsigned cond : {3u,11u}) {
    IR b;
    auto x=b.p(0), y=b.p(1), v=b.add(OP_FLAG_SUB,32,x,y);
    auto& t=b.t[0];
    t.op=TERM_COND_FLAG; t.cond=cond; t.val=v; t.succ_true=1; t.succ_false=2;
    b.blk=1; b.ret(b.c(1)); b.blk=2; b.ret(b.c(0));
    auto r=b.run(cond==3?"ult":"slt");
    if (BATCH==4 || BATCH==8)
      assert(has(r,cond==3?"(uint32_t)a1 < (uint32_t)a2":"(int32_t)a1 < (int32_t)a2")==bool(PHASE));
  }
  for (bool field : {false,true}) {
    IR b;
    auto x=b.p(0), y=b.p(1), v=b.add(OP_SHL,64,y,b.c(3));
    auto r=b.add(OP_ADD,64,x,v);
    if (field) r=b.add(OP_ADD,64,r,b.c(4));
    auto load=b.add(OP_MEM_LOAD,32,r); b.a[load].mem_bytes=4;
    b.ret(load);
    auto result=b.run(field?"field":"idx");
    if (BATCH==8 || (BATCH==4 && !field)) assert(has(result,"a2 * 8")==bool(PHASE));
    if (BATCH==8 && field) assert(has(result,"a2 * 8 + 4")==bool(PHASE));
  }
}
#if BATCH != 4
static void rotate(unsigned count, bool synthetic, bool compound=false) {
 IR b;
 unsigned seed[20],v[20],next[20];
 auto n=b.p(0);
 for(unsigned i=0;i<count;i++)seed[i]=b.c(100+i);
 if(!synthetic){b.t[0].op=TERM_BR;b.t[0].succ_true=1;b.blk++;}
 auto lead=b.blk;
 for(unsigned i=0;i<=count;i++){v[i]=b.add(OP_PHI,64);b.a[v[i]].slot=reg_slot_gp(i);}
 for(unsigned i=0;i<count;i++)next[i]=compound?b.add(OP_ADD,64,v[(i+1)%count],b.c(3)):v[(i+1)%count];
 next[count]=b.add(OP_SUB,64,v[count],b.c(1));
 for(unsigned i=0;i<=count;i++){
  b.a[v[i]].phi_off=b.pn; b.a[v[i]].phi_cnt=2;
  b.pa[b.pn++]={synthetic?kNoVal:0u,i==count?n:seed[i]};
  b.pa[b.pn++]={lead,next[i]};
 }
 auto& t=b.t[lead];t.op=TERM_COND_ZERO;t.width=64;t.cond=1;t.val=next[count];t.succ_true=lead;t.succ_false=lead+1;
 b.blk++;b.ret(v[0]);
 auto r=b.run(synthetic?"entry_swap":compound?"rotate_add":"rotate");
 if (!synthetic) {
   const bool twice=(PHASE==0 && (BATCH==7 || BATCH==8));
   assert(r.phi_copy_count==(twice?4:2)*(count+1) && !r.unassigned_phi_count);
   if (count==12 && PHASE==1 && BATCH==7) assert(r.phi_temp_count==1u);
   if (count==12 && PHASE==2) assert(r.phi_temp_count==13u && has(r,"__phi_tmp13;"));
 } else if (BATCH==9 || BATCH==7 || PHASE==2) {
   assert(has(r,"v1 = 100;")==bool(PHASE));
   if (BATCH==9 || PHASE==2) assert(r.unassigned_phi_count==(PHASE?0u:4u));
 }
 std::printf("// rotate copies %u split %u tmp %u unassigned %u\n",r.phi_copy_count,r.phi_split_edges,r.phi_temp_count,r.unassigned_phi_count);
}
static void testsp(int mode) {
 IR b;auto sp=b.add(OP_PARAM,64);
 b.a[sp].slot=kSlotSP;b.a[sp].reg_class=REG_CLASS_SP;
 auto addr=sp;
 if(mode==0)addr=b.add(OP_SUB,64,sp,b.c(16));
 if(mode==1)addr=b.add(OP_ADD,64,sp,b.c(1ull<<63));
 if(mode==2)addr=b.add(OP_ADD,64,b.add(OP_ADD,64,sp,b.c(INT64_MAX)),b.c(1));
 if(mode==3)addr=b.add(OP_SUB,64,sp,b.c(1ull<<63));
 auto st=b.add(OP_MEM_STORE,64,addr,b.c(42)); b.a[st].mem_bytes=8;
 auto ld=b.add(OP_MEM_LOAD,64,addr);b.a[ld].mem_bytes=8;b.a[ld].mem_token=st;
 b.ret(ld);
 auto r=b.run(mode==0?"stack16":"stack_min",CType::u(64),mode<=1);
 if (mode==0) assert(has(r,"sv_16;"));
 else if (mode==1 || PHASE==1) assert(has(r,"sv_9223372036854775808;"));
 else assert(has(r,"in_sp") && !has(r,"sv_"));
 std::printf("// stack mode %d ok=%d\n",mode,r.ok);
}

#if PHASE == 2
static void bad_entry(bool duplicate) {
  IR b;
  auto x=b.p(0), v=b.add(OP_PHI,64), sub=b.add(OP_SUB,64,v,b.c(1));
  b.a[v].phi_off=0; b.a[v].phi_cnt=duplicate?3:2; b.a[v].slot=reg_slot_gp(0);
  b.pa[b.pn++]={kNoVal,duplicate?x:kNoVal};
  if (duplicate) b.pa[b.pn++]={kNoVal,x};
  b.pa[b.pn++]={0,sub};
  auto& t=b.t[0];
  t.op=TERM_COND_ZERO; t.width=64; t.cond=1; t.val=sub; t.succ_true=0; t.succ_false=1;
  b.blk=1; b.ret(v);
  auto r=b.run("bad_entry",CType::u(64),false);
  assert(r.unassigned_phi_count>0 && r.validate_failed());
}
#endif
#endif
int main() {
  std::printf("// batch=%u phase=%u\n",BATCH,PHASE);
  scalar();
#if BATCH != 4
  rotate(12,false); rotate(3,true); rotate(2,false,true);
  testsp(0);
  // Avoid executing known historical signed overflow. B7's wrapping add/sub
  // was superseded by live checked analysis: preserve fallback expressions.
#if PHASE==2 || (PHASE==1 && BATCH==7)
  testsp(1); testsp(2); testsp(3);
#elif PHASE==1 && BATCH==8
  testsp(1);
#endif
#if PHASE==2
  bad_entry(false); bad_entry(true);
#endif
#endif
}
