// #9993 A60: only handwritten integer expressions, no compiled or executed C output.
// tmp=$(mktemp -d) && g++ -std=c++20 -Icpp/include -Icpp/src -Icpp/src/decompiler docs/audit/repro-pr-9993-a60.cpp cpp/src/decompiler/ir/ir_expr_simplify.cpp -o "$tmp/a60" && "$tmp/a60"
#include "decompiler/ir/ir_expr_simplify.hpp"
#include "hex_deobf.hpp"
#include <cstdio>
#include <cstdlib>
#include <cstring>
using namespace hex::decompiler::ir;

// Not a dependency of these expressions. A call is a hard probe failure.
extern "C" HexStatus hex_mba_simplify(const HexMbaNode*, uint32_t, uint32_t,
                                     HexMbaNode*, uint32_t, uint32_t*, HexMbaProofResult*) {
  std::abort();
}

struct Expr {
  IrInst a[16]{};
  uint32_t n = 0;
  uint32_t add(IrOp op, unsigned width, uint32_t x=kNoVal, uint32_t y=kNoVal, uint64_t imm=0) {
    IrInst& i=a[n];
    i.op=op; i.width=width; i.src0=x; i.src1=y; i.src2=kNoVal;
    i.imm=imm; i.mem_token=kNoVal; i.var_idx=-1; i.reg_class=REG_CLASS_GP;
    i.slot=op==OP_PARAM?n:kNoVal;
    return n++;
  }
  void run(ExprSimplifyStats& stats, ExprSimplifyOutputs* out=nullptr) {
    ExprSimplifyConfig cfg{};
    cfg.enable_magic_div=cfg.enable_mba=cfg.enable_ptr_analysis=false;
    simplify_ir_expressions(a,&n,16,nullptr,0,&cfg,out,&stats);
  }
};

struct Scores {
  int pass{},all{};
  void check(bool ok) { ++all; if(ok) ++pass; }
};
int main() {
  Scores sign,other,narrow,same,controls;
  const unsigned widths[]={32,64};
  for (unsigned w:widths) for (unsigned alias=0;alias<2;++alias) {
    const uint64_t bit=uint64_t(1)<<(w-1);
    const uint64_t masks[]={bit,bit>>1,bit|1u,1u};
    for (uint64_t mask:masks) for (unsigned ne=0;ne<2;++ne) {
      Expr g;
      const auto x=g.add(OP_PARAM,w), y=g.add(OP_PARAM,w);
      const auto m=g.add(OP_CONST,w,kNoVal,kNoVal,mask);
      const auto lhs=alias?g.add(OP_COPY,w,x):x;
      const auto rhs=alias?g.add(OP_COPY,w,m):m;
      const auto t=g.add(OP_FLAG_TST,w,lhs,rhs);
      const auto s=g.add(OP_SELECT,w,t,x); g.a[s].src2=y; g.a[s].subop=ne;
      auto check=[&](const FoldedCmp& c) {
        if (c.width!=w || c.lhs!=x || c.is_const || c.orig_cond!=ne || c.flag_inst!=t) return false;
        if (mask!=bit) return c.op==(ne?CMP_TST_NE_ZERO:CMP_TST_EQ_ZERO) &&
            !c.rhs_is_zero && c.rhs==m && !c.is_signed;
        const char* token=cmp_op_token(c.op);
        return c.op==(ne?CMP_SLT:CMP_SGE) && c.is_signed && c.rhs_is_zero &&
            c.rhs==kNoVal && token && !std::strcmp(token,ne?"<":">=");
      };
      FoldedCmp c{},sel[16]{};
      const bool direct=fold_nzcv_comparison(g.a,g.n,t,ne,&c) && check(c);
      ExprSimplifyStats stats{}; ExprSimplifyOutputs out{};
      out.select_cmps=sel; out.select_cmp_cap=16;
      g.run(stats,&out);
      const bool ok=direct && stats.nzcv_folds==1 && check(sel[s]) && g.a[s].op==OP_SELECT;
      (mask==bit?sign:other).check(ok);
      if(!ok) std::fprintf(stderr,"cmp width=%u alias=%u mask=%llx ne=%u rhs=%u\n",w,alias,
                          (unsigned long long)mask,ne,c.rhs);
    }
  }
  enum Arg { X,Y,ZERO,ONE,TWO };
  struct Case {IrOp op; Arg a,b; const char* text; bool identity;};
  const Case tests[]={
    {OP_ADD,X,ZERO,"x+0",true},{OP_ADD,ZERO,X,"0+x",true},{OP_SUB,X,ZERO,"x-0",true},
    {OP_MUL,X,ONE,"x*1",true},{OP_MUL,ONE,X,"1*x",true},
    {OP_XOR,X,ZERO,"x^0",true},{OP_XOR,ZERO,X,"0^x",true},{OP_AND,X,X,"x&x",true},
    {OP_OR,X,ZERO,"x|0",true},{OP_OR,ZERO,X,"0|x",true},{OP_OR,X,X,"x|x",true},
    {OP_ADD,X,TWO,"x+2",false},{OP_ADD,TWO,X,"2+x",false},{OP_SUB,X,TWO,"x-2",false},
    {OP_SUB,ZERO,X,"0-x",false},{OP_MUL,X,TWO,"x*2",false},{OP_MUL,TWO,X,"2*x",false},
    {OP_XOR,X,TWO,"x^2",false},{OP_XOR,TWO,X,"2^x",false},{OP_AND,X,TWO,"x&2",false},
    {OP_AND,X,Y,"x&y",false},{OP_OR,X,TWO,"x|2",false},{OP_OR,TWO,X,"2|x",false},
    {OP_OR,X,Y,"x|y",false}
  };
  for (unsigned w:widths) for (unsigned sw:widths) if(sw>=w)
    for(unsigned alias=0;alias<2;++alias) for(const auto& tc:tests) {
      Expr g;
      const auto y=g.add(OP_PARAM,sw), x=g.add(OP_PARAM,sw);
      auto input=[&](Arg a) -> uint32_t {
        if(a==X)return alias?g.add(OP_COPY,sw,x):x;
        if(a==Y)return y;
        return g.add(OP_CONST,w,kNoVal,kNoVal,a-ZERO);
      };
      const auto a=input(tc.a), b=input(tc.b);
      const auto idx=g.add(tc.op,w,a,b);
      const auto use=g.add(OP_ADD,64,idx,g.add(OP_CONST,64,kNoVal,kNoVal,3));
      const unsigned count=g.n;
      ExprSimplifyStats stats{};
      g.run(stats);
      const IrInst& i=g.a[idx];
      const bool trims=sw>w;
      bool ok=i.width==w && g.n==count && g.a[use].op==OP_ADD &&
          g.a[use].src0==(tc.identity&&!trims?x:idx);
      if(tc.identity) ok=ok && stats.algebraic_folds==1 && i.src0==x &&
          i.src1==kNoVal && i.src2==kNoVal &&
          (trims?(i.op==OP_ZEXT&&i.imm==32):i.op==OP_COPY);
      else ok=ok && stats.algebraic_folds==0 && i.op==tc.op &&
          i.src0==(tc.a==X?x:a) && i.src1==(tc.b==X?x:b);
      (!tc.identity?controls:trims?narrow:same).check(ok);
      if(!ok) std::fprintf(stderr,"%s width=%u->%u alias=%u op=%d consumer=%u expected=%u\n",
        tc.text,sw,w,alias,int(i.op),g.a[use].src0,tc.identity&&!trims?x:idx);
    }
  const int pass=sign.pass+other.pass+narrow.pass+same.pass+controls.pass;
  const int total=sign.all+other.all+narrow.all+same.all+controls.all;
  std::printf("sign=%d/%d mask-controls=%d/%d narrow=%d/%d same=%d/%d nonsimplifying=%d/%d total=%d/%d\n",
    sign.pass,sign.all,other.pass,other.all,narrow.pass,narrow.all,same.pass,same.all,controls.pass,controls.all,pass,total);
  return pass==total && total==176 ? 0 : 1;
}
