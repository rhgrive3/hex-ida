import assert from 'node:assert/strict';
import {classifyAAPCS64Arguments,classifyAAPCS64CallReturn,classifyAAPCS64FunctionReturn} from '../../js/targets/abi/aapcs64.js';
import {classifyDarwinArm64Arguments,DARWIN_ARM64_ABI} from '../../js/targets/abi/darwin-arm64.js';
const m=(t,i,b=64)=>({type:t,bits:b,bytes:b/8,byteOffset:i*b/8,alignment:b/8});
const fp=[m("double",0),m("double",1)],gp=[m("uint64_t",0),m("uint64_t",1)];
const common={bits:128,bytes:16,alignment:8};
const cases=[
["normal GP",{type:"struct Pair",aggregate:true,members:gp},["x0","x1"]],["normal HFA",{type:"struct Pair",hfa:true,members:fp},["v0","v1"]],
["HFA with enum member type",{type:"struct Pair",hfa:true,members:[m("const enum Result",0),fp[1]]},[]],
["HFA with enum member kind",{type:"struct Pair",hfa:true,members:[{...fp[0],kind:"enum"},fp[1]]},[]],
["HFA with enum field name",{type:"struct Pair",hfa:true,members:fp.map(({type,...x},i)=>({...x,name:i===0?"enum":"other"}))},["v0","v1"]],
...["struct complex","Complex","const Complex","Complex const","volatile Complex","ns::Complex","std::complex<double>"].map(t=>[t,{type:t,aggregate:true,members:gp},["x0","x1"]]),
["tag HFA",{type:"struct Complex",hfa:true,members:fp},["v0","v1"]],
["HFA contradictory named",{type:"struct Complex",hfa:true,members:gp},[]],
["unknown bare",{type:"Complex"},[]],["unknown namespace",{type:"ns::Complex"},[]],["unknown template",{type:"std::complex<double>"},[]],["unknown tag",{type:"struct Complex"},[]],
["real standard",{type:"double _Complex"},["v0","v1"]],["real GNU",{type:"__complex__ double"},["v0","v1"]],["real GNU short",{type:"__complex double"},["v0","v1"]],["real legacy",{type:"complex double"},["v0","v1"]],["real hint",{type:"double",abiClass:"complex"},["v0","v1"]],
["bad width",{type:"double _Complex",bits:64,bytes:8},[]],
["bad GNU integer",{type:"__complex__ int",members:gp},[]],
["pointer",{type:"struct Complex *",bits:64,bytes:8},["x0"]],
["contradictory class hint",{type:"struct Complex",abiClass:"complex",members:gp},[]],
["real layout",{type:"double _Complex",members:fp},["v0","v1"]],
["real integer layout",{type:"double _Complex",members:gp},[]],
["real member qualifier",{type:"double _Complex",members:fp.map(x=>({...x,type:"const double"}))},["v0","v1"]],
["real member type alias",{type:"double _Complex",members:fp.map(x=>({...x,type:"float64_t"}))},["v0","v1"]],
["real name fallback",{type:"double _Complex",members:fp.map(({type,...x})=>({...x,name:type}))},["v0","v1"]],
["bad name fallback",{type:"double _Complex",members:gp.map(({type,...x})=>({...x,name:type}))},[]],
["bad kind",{type:"double _Complex",members:fp.map(x=>({...x,kind:"integer"}))},[]],
["bad metadata false hfa",{type:"double _Complex",members:fp,hfa:false},[]],
["bad metadata true hva",{type:"double _Complex",members:fp,hva:true},[]],
["bad padding",{type:"double _Complex",bits:192,bytes:24,members:fp,padding:[{byteOffset:16,bytes:8}]},[]],
["no member type",{type:"double _Complex",members:fp.map(({type,...x})=>x)},["v0","v1"]]
];
let passed=0,total=0;
const verify=(label,x,expected)=>{++total;const regs=x?.regs??(x?.reg?[x.reg]:[]);try{assert.deepEqual(regs,expected);assert.equal(!!x?.partial,expected.length===0);++passed;console.log(label,"PASS")}catch(e){console.log(label,"FAIL",JSON.stringify({actual:regs,expected,partial:x?.partial,reason:x?.reason}));}};
for(const [name,p,expected] of cases){
 const arg={...common,...p};
 verify(name+" AAPCS argument",classifyAAPCS64Arguments({callPrototype:{args:[arg]}}).arguments[0],expected);
 verify(name+" Darwin argument",classifyDarwinArm64Arguments({callPrototype:{args:[arg]}}).arguments[0],expected);
 if(!p.members&&!["pointer","unknown tag","unknown namespace"].includes(name))continue;
 const {type,abiClass,bits,bytes,...other}=arg;const proto={...other,returnType:type,returnClass:abiClass,returnBits:bits,bytes,returnsValue:true};
 verify(name+" AAPCS call return",classifyAAPCS64CallReturn({callPrototype:proto}),expected);
 verify(name+" AAPCS function return",classifyAAPCS64FunctionReturn({functionPrototype:proto}),expected);
 verify(name+" Darwin call return",DARWIN_ARM64_ABI.classifyCallReturn({callPrototype:proto}),expected);
 verify(name+" Darwin function return",DARWIN_ARM64_ABI.classifyFunctionReturn({functionPrototype:proto}),expected);
}
for(const [label,bits,base,fn,ret,fr] of [
 ["AAPCS64",256,"long double",classifyAAPCS64Arguments,classifyAAPCS64CallReturn,classifyAAPCS64FunctionReturn],
 ["Darwin",128,"double",classifyDarwinArm64Arguments,(insn)=>DARWIN_ARM64_ABI.classifyCallReturn(insn),(opts)=>DARWIN_ARM64_ABI.classifyFunctionReturn(opts)]
]){
 const bytes=bits/8,alignment=bytes/2,elementBits=bits/2,type="long double _Complex",members=[m(base,0,elementBits),m(base,1,elementBits)];
 for(const t of [type,"__complex__ long double"]){
  verify(label+" "+t+" arg",fn({callPrototype:{args:[{type:t,bits,bytes,alignment}]}}).arguments[0],["v0","v1"]);
  const proto={returnType:t,returnBits:bits,bytes,alignment,members,returnsValue:true};
  verify(label+" "+t+" call return",ret({callPrototype:proto}),["v0","v1"]);
  verify(label+" "+t+" function return",fr({functionPrototype:proto}),["v0","v1"]);
 }
}
console.log("JS ABI "+passed+"/"+total+" PASS");
process.exitCode=passed===total?0:1;
