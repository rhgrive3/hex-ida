#include <cstdio>
#include <cstring>
#include <initializer_list>
#include "abi/arm64_abi_classifier.hpp"
using namespace hex::abi;
struct Case { const char* name; TypeDesc t; RegBank bank; unsigned count; bool partial; };
int main() {
  MemberDesc gp[2]{},fp[2]{};
  for(unsigned i=0;i<2;i++){
    gp[i].type_name="uint64_t"; gp[i].bits=64; gp[i].bytes=8; gp[i].byte_offset=i*8; gp[i].alignment=8;
    fp[i]=gp[i]; fp[i].type_name="double";
  }
  auto agg=[&](const char* name, bool hfa){
    TypeDesc t{}; t.type_name=name; t.bits=128; t.bytes=16; t.alignment=8; t.has_layout=true;
    t.is_aggregate=TriBool::TRUE_VAL; t.members=hfa?fp:gp; t.member_count=2;
    if(hfa)t.is_hfa=TriBool::TRUE_VAL; return t;
  };
  TypeDesc real{}; real.type_name="double _Complex"; real.bits=128; real.bytes=16; real.alignment=8;
  TypeDesc bad=real; bad.bits=64; bad.bytes=8;
  TypeDesc unknown=real; unknown.type_name="Complex";
  TypeDesc ptr{}; ptr.type_name="struct Complex *"; ptr.bits=64; ptr.bytes=8;
  TypeDesc contradictory=agg("struct complex",false); contradictory.abi_class_hint="complex";
  TypeDesc real_bad=agg("double _Complex",false);
  TypeDesc real_good=agg("double _Complex",true);
  Case cases[]={
    {"normal GP",agg("struct Pair",false),RegBank::GP,2,false},
    {"normal HFA",agg("struct Pair",true),RegBank::FP,2,false},
    {"tag GP",agg("struct complex",false),RegBank::GP,2,false},
    {"tag HFA",agg("struct Complex",true),RegBank::FP,2,false},
    {"bare GP",agg("Complex",false),RegBank::GP,2,false},
    {"const bare GP",agg("const Complex",false),RegBank::GP,2,false},
    {"volatile bare GP",agg("volatile Complex",false),RegBank::GP,2,false},
    {"namespace GP",agg("ns::Complex",false),RegBank::GP,2,false},
    {"actual complex",real,RegBank::FP,2,false},
    {"actual layout",real_good,RegBank::FP,2,false},
    {"bad width",bad,RegBank::NONE,0,true},
    {"unproven bare",unknown,RegBank::NONE,0,true},
    {"pointer",ptr,RegBank::GP,1,false},
    {"contradictory hint",contradictory,RegBank::NONE,0,true},
    {"contradictory member",real_bad,RegBank::NONE,0,true},
  };
  unsigned passed=0,total=0;
  for(auto v:{Arm64AbiVariant::AAPCS64,Arm64AbiVariant::DARWIN_ARM64}) {
    for(auto &c:cases) {
      CallPrototype p{}; p.has_args=true; p.arg_count=1; p.args=&c.t; p.has_return=true; p.ret=c.t;
      ClassifiedCallArgs a{}; ClassifiedReturn r{}, f{};
      classify_arguments(v,p,a); classify_call_return(v,p,r); classify_function_return(v,p,f);
      auto verify=[&](const char* lane,bool partial,unsigned count,const RegRef* regs){
        bool ok=partial==c.partial && count==c.count;
        for(unsigned i=0;i<count && i<c.count;i++)ok=ok&&regs[i].bank==c.bank&&regs[i].index==i;
        ++total;passed+=ok;
        std::printf("%s %s %s %s count=%u partial=%d\n", v==Arm64AbiVariant::AAPCS64?"AAPCS64":"Darwin", c.name,lane,ok?"PASS":"FAIL",count,partial);
      };
      verify("arg",a.args[0].partial,a.args[0].reg_count,a.args[0].regs);
      verify("call-return",r.partial,r.reg_count,r.regs);
      verify("function-return",f.partial,f.reg_count,f.regs);
    }
  }
  std::printf("native classifier: %u/%u PASS\n",passed,total);
  return passed==total?0:1;
}