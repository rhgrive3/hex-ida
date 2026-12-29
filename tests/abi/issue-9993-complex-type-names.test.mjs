import assert from 'node:assert/strict';
import {AAPCS64_ABI,classifyAAPCS64Arguments,classifyAAPCS64CallReturn,classifyAAPCS64FunctionReturn} from '../../js/targets/abi/aapcs64.js';
import {classifyDarwinArm64Arguments,DARWIN_ARM64_ABI,DARWIN_SWIFT_ARM64_ABI} from '../../js/targets/abi/darwin-arm64.js';

// Both profiles use the same entry register bank. Swift still owns its special registers.
assert.equal(DARWIN_ARM64_ABI.classifyEntryRegister, AAPCS64_ABI.classifyEntryRegister);
assert.deepEqual(DARWIN_ARM64_ABI.classifyEntryRegister(' D7 '),
  { kind:'argument', reg:'v7', index:15, view:'d', abiClass:'fp-vector' });
assert.equal(DARWIN_ARM64_ABI.classifyEntryRegister('d8').kind, 'incoming-register-state');
assert.notDeepEqual(DARWIN_SWIFT_ARM64_ABI.classifyEntryRegister('x20'), DARWIN_ARM64_ABI.classifyEntryRegister('x20'));

// Calls take their width from the callsite. An explicit function override applies only to RET.
{
  const proto = { returnType:'double complex', returnBits:128 };
  const call = classifyAAPCS64CallReturn({ callPrototype:proto }, { returnBits:64 });
  assert.deepEqual(call.regs, ['v0', 'v1']);
  assert.deepEqual(classifyAAPCS64FunctionReturn({ functionPrototype:proto }), call);
  assert.equal(classifyAAPCS64FunctionReturn({ functionPrototype:proto, returnBits:64 }).partial, true);
  assert.deepEqual(classifyAAPCS64CallReturn({ callPrototype:{ returnBits:128 } }).regs, ['x0', 'x1']);
  assert.equal(classifyAAPCS64FunctionReturn({ functionPrototype:{ returnBits:128 } }), null);
}
const m=(t,i,b=64)=>({type:t,bits:b,bytes:b/8,byteOffset:i*b/8,alignment:b/8});
const fp=[m("double",0),m("double",1)],gp=[m("uint64_t",0),m("uint64_t",1)];
const common={bits:128,bytes:16,alignment:8};
// #9993 B6eaK (PRRT_kwDOTzQT387B6eaK): nested leaf evidence must reach
// the HFA check. Outer struct members at offsets 0/8 each hold one leaf;
// an enum/integer/FP-mismatched leaf inside an inner struct is integral
// and must not occupy an FP lane, while a leaf merely *named* "enum" (or
// "uint64_t") with a double type is an ordinary FP field and stays valid.
const nestedLeaf=(extra={})=>({type:"double",bits:64,bytes:8,byteOffset:0,alignment:8,...extra});
const nestedOuter=(i,leaf,alias="members")=>({type:"struct Inner",bits:64,bytes:8,byteOffset:i*8,alignment:8,[alias]:[leaf]});
const nestedParam=(leaf,alias="members")=>({type:"struct Outer",hfa:true,members:[nestedOuter(0,nestedLeaf(),alias),nestedOuter(1,leaf,alias)]});
// #9993 leaf-count allocation: a nested HFA/HVA occupies one FP/SIMD register
// per homogeneous LEAF, not per immediate member. Failing inputs on the old
// top-count code: one 128-bit outer holding two doubles allocated only v0
// (elemBits read as the outer 128), and two 128-bit outers holding two
// doubles each allocated v0,v1 instead of v0..v3.
const leafD=(i=0)=>({...nestedLeaf(),byteOffset:i*8});
const innerD=(leaves,off)=>{const bits=leaves.length*64;return {type:"struct Inner",bits,bytes:bits/8,byteOffset:off,alignment:8,members:leaves};};
const leafParam=(members,bits)=>({type:"struct Outer",hfa:true,bits,bytes:bits/8,alignment:8,members});
const nested2Param=leafParam([innerD([leafD(),leafD(1)],0)],128);
// #9993 nested HVA guard: a nested vector lane claimed by an HVA parent
// must carry vector (or unnamed, shape-proven) evidence, not an explicit
// enum/integer kind or a known scalar type. Failing input on the old
// leaf-count code: inner struct with float32x4_t leaves, second leaf
// kind:'enum' (or type:'uint64_t' at 128 bits, or double scalar leaves
// under hva:true) allocated v0,v1 instead of hva-unproven; exact
// baseline native was partial/unknown for the enum-kind case. Flat
// legacy descriptors are unchanged (control below), and a leaf merely
// named 'enum' or tagged kind:'vector' stays valid.
const vecLeaf=(i=0,extra={})=>({type:"float32x4_t",bits:128,bytes:16,byteOffset:i*16,alignment:16,...extra});
const intVecLeaf=(i=0)=>({type:"int32x4_t",bits:128,bytes:16,byteOffset:i*16,alignment:16});
const unnamedVecLeaf=(i=0)=>({bits:128,bytes:16,byteOffset:i*16,alignment:16});
const nestedVecOuter=(leaves)=>({type:"struct Inner",bits:256,bytes:32,byteOffset:0,alignment:16,members:leaves});
const nestedHvaParam=(leaves)=>({type:"struct Outer",hva:true,bits:256,bytes:32,alignment:16,members:[nestedVecOuter(leaves)]});
const cases=[
["mixed nested HVA integer sibling",{"type":"struct Outer","hva":true,"bits":384,"bytes":48,"alignment":16,"members":[{"type":"struct Inner","bits":256,"bytes":32,"byteOffset":0,"alignment":16,"members":[{"type":"float32x4_t","bits":128,"bytes":16,"byteOffset":0,"alignment":16},{"type":"float32x4_t","bits":128,"bytes":16,"byteOffset":16,"alignment":16}]},{"type":"__int128","bits":128,"bytes":16,"byteOffset":32,"alignment":16}]},[]],
["mixed nested HVA valid sibling",{"type":"struct Outer","hva":true,"bits":384,"bytes":48,"alignment":16,"members":[{"type":"struct Inner","bits":256,"bytes":32,"byteOffset":0,"alignment":16,"members":[{"type":"float32x4_t","bits":128,"bytes":16,"byteOffset":0,"alignment":16},{"type":"float32x4_t","bits":128,"bytes":16,"byteOffset":16,"alignment":16}]},{"type":"float32x4_t","bits":128,"bytes":16,"byteOffset":32,"alignment":16}]},["v0","v1","v2"]],
["mixed nested HVA unnamed sibling",{"type":"struct Outer","hva":true,"bits":384,"bytes":48,"alignment":16,"members":[{"type":"struct Inner","bits":256,"bytes":32,"byteOffset":0,"alignment":16,"members":[{"type":"float32x4_t","bits":128,"bytes":16,"byteOffset":0,"alignment":16},{"type":"float32x4_t","bits":128,"bytes":16,"byteOffset":16,"alignment":16}]},{"bits":128,"bytes":16,"byteOffset":32,"alignment":16}]},["v0","v1","v2"]],
["deep layout HFA contradictory leaf",{"type":"struct Outer","hfa":true,"bits":192,"bytes":24,"alignment":8,"members":[{"type":"struct Inner","bits":128,"bytes":16,"byteOffset":0,"alignment":8,"layout":{"layout":{"layout":{"members":[{"type":"double","bits":64,"bytes":8,"byteOffset":0,"alignment":8},{"type":"uint64_t","bits":64,"bytes":8,"byteOffset":8,"alignment":8}]}}}},{"type":"double","bits":64,"bytes":8,"byteOffset":16,"alignment":8}]},[]],
["deep layout HFA valid leaf",{"type":"struct Outer","hfa":true,"bits":192,"bytes":24,"alignment":8,"members":[{"type":"struct Inner","bits":128,"bytes":16,"byteOffset":0,"alignment":8,"layout":{"layout":{"layout":{"members":[{"type":"double","bits":64,"bytes":8,"byteOffset":0,"alignment":8},{"type":"double","bits":64,"bytes":8,"byteOffset":8,"alignment":8}]}}}},{"type":"double","bits":64,"bytes":8,"byteOffset":16,"alignment":8}]},["v0","v1","v2"]],
["deep returnAggregate alias contradictory leaf",{"type":"struct Outer","hfa":true,"bits":192,"bytes":24,"alignment":8,"members":[{"type":"struct Inner","bits":128,"bytes":16,"byteOffset":0,"alignment":8,"returnAggregate":{"layout":{"layout":{"members":[{"type":"double","bits":64,"bytes":8,"byteOffset":0,"alignment":8},{"type":"uint64_t","bits":64,"bytes":8,"byteOffset":8,"alignment":8}]}}}},{"type":"double","bits":64,"bytes":8,"byteOffset":16,"alignment":8}]},[]],
["deep returnAggregate alias valid leaf",{"type":"struct Outer","hfa":true,"bits":192,"bytes":24,"alignment":8,"members":[{"type":"struct Inner","bits":128,"bytes":16,"byteOffset":0,"alignment":8,"returnAggregate":{"layout":{"layout":{"members":[{"type":"double","bits":64,"bytes":8,"byteOffset":0,"alignment":8},{"type":"double","bits":64,"bytes":8,"byteOffset":8,"alignment":8}]}}}},{"type":"double","bits":64,"bytes":8,"byteOffset":16,"alignment":8}]},["v0","v1","v2"]],
["complex contradictory container",{"type":"double _Complex","bits":128,"bytes":16,"alignment":8,"members":[{"type":"struct Inner","bits":128,"bytes":16,"byteOffset":0,"alignment":8,"members":[{"type":"double","bits":64,"bytes":8,"byteOffset":0,"alignment":8},{"type":"double","bits":64,"bytes":8,"byteOffset":8,"alignment":8}],"kind":"integer"}]},[]],
["complex valid nested container",{"type":"double _Complex","bits":128,"bytes":16,"alignment":8,"members":[{"type":"struct Inner","bits":128,"bytes":16,"byteOffset":0,"alignment":8,"members":[{"type":"double","bits":64,"bytes":8,"byteOffset":0,"alignment":8},{"type":"double","bits":64,"bytes":8,"byteOffset":8,"alignment":8}]}]},["v0","v1"]],
["normal GP",{type:"struct Pair",aggregate:true,members:gp},["x0","x1"]],["normal HFA",{type:"struct Pair",hfa:true,members:fp},["v0","v1"]],
["HFA with enum member type",{type:"struct Pair",hfa:true,members:[m("const enum Result",0),fp[1]]},[]],
["HFA with enum member kind",{type:"struct Pair",hfa:true,members:[{...fp[0],kind:"enum"},fp[1]]},[]],
["HFA with enum field name",{type:"struct Pair",hfa:true,members:fp.map(({type,...x},i)=>({...x,name:i===0?"enum":"other"}))},["v0","v1"]],
["nested HFA valid",nestedParam(nestedLeaf()),["v0","v1"]],
["nested HFA enum kind leaf",nestedParam(nestedLeaf({kind:"enum"})),[]],
["nested HFA enum type leaf",nestedParam(nestedLeaf({type:"enum Result"})),[]],
["nested HFA integer type leaf",nestedParam(nestedLeaf({type:"uint64_t"})),[]],
["nested HFA FP width mismatch leaf",nestedParam(nestedLeaf({type:"float"})),[]],
["nested HFA enum field name",nestedParam(nestedLeaf({name:"enum"})),["v0","v1"]],
["nested HFA enum field name no type",nestedParam({name:"enum",bits:64,bytes:8,byteOffset:0,alignment:8}),["v0","v1"]],
["nested HFA uint64 field name",nestedParam(nestedLeaf({name:"uint64_t"})),["v0","v1"]],
["nested HFA enum kind fields alias",nestedParam(nestedLeaf({kind:"enum"}),"fields"),[]],
["nested HFA enum kind layout alias",{type:"struct Outer",hfa:true,members:[nestedOuter(0,nestedLeaf()),{type:"struct Inner",bits:64,bytes:8,byteOffset:8,alignment:8,layout:{members:[nestedLeaf({kind:"enum"})]}}]},[]],
["nested HFA leaf count 1 outer x2",nested2Param,["v0","v1"]],
["nested HFA leaf count 2 outer x2",leafParam([innerD([leafD(),leafD(1)],0),innerD([leafD(),leafD(1)],16)],256),["v0","v1","v2","v3"]],
["nested HFA leaf count asymmetric",leafParam([innerD([leafD(),leafD(1)],0),{...leafD(),byteOffset:16},{...leafD(),byteOffset:24}],256),["v0","v1","v2","v3"]],
["nested HFA leaf count 1 outer x4 float",{type:"struct Outer",hfa:true,bits:128,bytes:16,alignment:4,members:[{type:"struct Inner",bits:128,bytes:16,byteOffset:0,alignment:4,members:[0,1,2,3].map(i=>m("float",i,32))}]},["v0","v1","v2","v3"]],
["nested HFA deep leaf count",leafParam([{type:"struct Inner2",bits:128,bytes:16,byteOffset:0,alignment:8,members:[innerD([leafD(),leafD(1)],0)]}],128),["v0","v1"]],
["nested HFA five leaves unproven",leafParam([innerD([0,1,2,3,4].map(i=>leafD(i)),0)],320),[]],
["nested HVA leaf count 1 outer x2",{type:"struct Outer",hva:true,bits:256,bytes:32,alignment:16,members:[{type:"struct Inner",bits:256,bytes:32,byteOffset:0,alignment:16,members:[{type:"float32x4_t",bits:128,bytes:16,byteOffset:0,alignment:16},{type:"float32x4_t",bits:128,bytes:16,byteOffset:16,alignment:16}]}]},["v0","v1"]],
["nested HVA int32x4 leaves",nestedHvaParam([intVecLeaf(),intVecLeaf(1)]),["v0","v1"]],
["nested HVA unnamed leaves",nestedHvaParam([unnamedVecLeaf(),unnamedVecLeaf(1)]),["v0","v1"]],
["nested HVA vector kind leaf",nestedHvaParam([vecLeaf(),vecLeaf(1,{kind:"vector"})]),["v0","v1"]],
["nested HVA enum kind leaf",nestedHvaParam([vecLeaf(),vecLeaf(1,{kind:"enum"})]),[]],
["nested HVA integer kind leaf",nestedHvaParam([vecLeaf(),vecLeaf(1,{kind:"integer"})]),[]],
["nested HVA uint64 leaf 128b",nestedHvaParam([vecLeaf(),{type:"uint64_t",bits:128,bytes:16,byteOffset:16,alignment:16}]),[]],
["nested HVA double scalar leaves",{type:"struct Outer",hva:true,bits:128,bytes:16,alignment:8,members:[{type:"struct Inner",bits:128,bytes:16,byteOffset:0,alignment:8,members:[m("double",0),m("double",1)]}]},[]],
["nested HFA vector leaves",{type:"struct Outer",hfa:true,bits:256,bytes:32,alignment:16,members:[nestedVecOuter([vecLeaf(),vecLeaf(1)])]},[]],
["flat HVA enum kind legacy",{type:"struct Outer",hva:true,bits:256,bytes:32,alignment:16,members:[vecLeaf(),vecLeaf(1,{kind:"enum"})]},["v0","v1"]],
["nested HFA deep enum leaf",{type:"struct Outer2",hfa:true,bits:256,bytes:32,alignment:8,members:[{type:"struct Inner2",bits:128,bytes:16,byteOffset:0,alignment:8,members:[nestedLeaf(),{...nestedLeaf(),byteOffset:8}]},{type:"struct Inner2",bits:128,bytes:16,byteOffset:16,alignment:8,members:[nestedLeaf(),{...nestedLeaf({kind:"enum"}),byteOffset:8}]}]},[]],
...["struct complex","Complex","const Complex","Complex const","volatile Complex","ns::Complex","std::complex<double>"].map(t=>[t,{type:t,aggregate:true,members:gp},["x0","x1"]]),
["tag HFA",{type:"struct Complex",hfa:true,members:fp},["v0","v1"]],
["HFA contradictory named",{type:"struct Complex",hfa:true,members:gp},[]],
["unknown bare",{type:"Complex"},[]],["unknown namespace",{type:"ns::Complex"},[]],["unknown template",{type:"std::complex<double>"},[]],["unknown tag",{type:"struct Complex"},[]],
["real standard",{type:"double _Complex"},["v0","v1"]],["real GNU",{type:"__complex__ double"},["v0","v1"]],["real GNU short",{type:"__complex double"},["v0","v1"]],["real legacy",{type:"complex double"},["v0","v1"]],["real hint",{type:"double",abiClass:"complex"},["v0","v1"]],
["bad HVA hint",{type:"double _Complex",abiClass:"hva"},[]],["bad width",{type:"double _Complex",bits:64,bytes:8},[]],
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
 if(!p.members&&!["pointer","unknown tag","unknown namespace","real standard","real GNU","real GNU short","real legacy","real hint","bad width","bad HVA hint"].includes(name))continue;
 const {type,abiClass,bits,bytes,...other}=arg;const proto={...other,returnType:type,returnClass:abiClass,returnBits:bits,bytes,returnsValue:true};
 verify(name+" AAPCS call return",classifyAAPCS64CallReturn({callPrototype:proto}),expected);
 verify(name+" AAPCS function return",classifyAAPCS64FunctionReturn({functionPrototype:proto}),expected);
 verify(name+" Darwin call return",DARWIN_ARM64_ABI.classifyCallReturn({callPrototype:proto}),expected);
 verify(name+" Darwin function return",DARWIN_ARM64_ABI.classifyFunctionReturn({functionPrototype:proto}),expected);
}
// #9993 leaf-count register-bank exhaustion: with v0..v6 taken, a 2-leaf
// nested HFA must spill wholly to the stack (never split v7+stack) and set
// NSRN=8 so the following scalar FP argument also goes to the stack; with
// only v0..v5 taken it fits exactly in v6,v7.
{
 const scalarD={type:"double",bits:64,bytes:8,alignment:8};
 for(const [label,fn] of [["AAPCS",classifyAAPCS64Arguments],["Darwin",classifyDarwinArm64Arguments]]){
  const spill=fn({callPrototype:{args:[...Array(7).fill(scalarD),nested2Param,scalarD]}});
  ++total;
  try{
   assert.equal(spill.arguments[7].location,"stack");
   assert.equal(spill.arguments[7].members,2);
   assert.equal(spill.arguments[7].pieces.length,2);
   assert.equal(spill.arguments[8].location,"stack");
   ++passed;console.log("nested HFA exhaustion spill "+label+" PASS");
  }catch(e){console.log("nested HFA exhaustion spill "+label+" FAIL",JSON.stringify(spill.arguments.slice(6)));}
  const fit=fn({callPrototype:{args:[...Array(6).fill(scalarD),nested2Param,scalarD]}});
  ++total;
  try{
   assert.deepEqual(fit.arguments[6].regs,["v6","v7"]);
   assert.equal(fit.arguments[7].location,"stack");
   ++passed;console.log("nested HFA exhaustion fit "+label+" PASS");
  }catch(e){console.log("nested HFA exhaustion fit "+label+" FAIL",JSON.stringify(fit.arguments.slice(5)));}
 }
}
for(const [label,bits,base,fn,ret,fr] of [
 ["AAPCS64",256,"long double",classifyAAPCS64Arguments,classifyAAPCS64CallReturn,classifyAAPCS64FunctionReturn],
 ["Darwin",128,"double",classifyDarwinArm64Arguments,(insn)=>DARWIN_ARM64_ABI.classifyCallReturn(insn),(opts)=>DARWIN_ARM64_ABI.classifyFunctionReturn(opts)]
]){
 const bytes=bits/8,alignment=bytes/2,elementBits=bits/2,type="long double _Complex",members=[m(base,0,elementBits),m(base,1,elementBits)];
 for(const t of [type,"__complex__ long double"]){
  verify(label+" "+t+" arg",fn({callPrototype:{args:[{type:t,bits,bytes,alignment}]}}).arguments[0],["v0","v1"]);
  const bareProto={returnType:t,returnBits:bits,bytes,alignment,returnsValue:true};
  verify(label+" "+t+" layout-less call return",ret({callPrototype:bareProto}),["v0","v1"]);
  verify(label+" "+t+" layout-less function return",fr({functionPrototype:bareProto}),["v0","v1"]);
  const proto={...bareProto,members};
  verify(label+" "+t+" call return",ret({callPrototype:proto}),["v0","v1"]);
  verify(label+" "+t+" function return",fr({functionPrototype:proto}),["v0","v1"]);
 }
}
// #10047: a union occupies its storage once, and only homogeneous
// alternatives may contribute FP lanes. The following argument must not
// be displaced by the union's alternative count.
{
 const u=(types)=>({type:"union U",bits:64,bytes:8,alignment:8,byteOffset:0,members:types.map(t=>m(t,0))});
 const s=(types,tag,hfa=false)=>({type:"struct S",bits:128,bytes:16,alignment:8,...(hfa?{hfa:true}:{aggregate:true}),members:[u(types),m(tag,1)]});
 const next={type:"uint64_t",bits:64,bytes:8};
 for(const [label,fn] of [["AAPCS",classifyAAPCS64Arguments],["Darwin",classifyDarwinArm64Arguments]]){
  const a=fn({callPrototype:{args:[s(["uint64_t","double"],"uint64_t"),next]}}).arguments;
  verify(label+" mixed nested union",a[0],["x0","x1"]);
  verify(label+" after mixed nested union",a[1],["x2"]);
  verify(label+" homogeneous nested union",fn({callPrototype:{args:[s(["double","double"],"double",true)]}}).arguments[0],["v0","v1"]);
  verify(label+" inferred homogeneous nested union",fn({callPrototype:{args:[s(["double","double"],"double")]}}).arguments[0],["v0","v1"]);
  verify(label+" mixed union is not HFA",fn({callPrototype:{args:[s(["uint64_t","double"],"double",true)]}}).arguments[0],[]);
  const bad=s(["uint64_t","double"],"uint64_t");
  bad.members[0]={...bad.members[0],type:"struct U"};
  verify(label+" overlapping struct still invalid",fn({callPrototype:{args:[bad]}}).arguments[0],[]);
  const mixed=leafParam([innerD([leafD(),leafD(1)],0),m("float32x2_t",2)],192);
  verify(label+" direct vector sibling is not HFA",fn({callPrototype:{args:[mixed]}}).arguments[0],[]);
  const padded={...leafParam([innerD([leafD()],0),innerD([leafD(),leafD(1)],8)],192),bytes:32,alignment:16,padding:[{byteOffset:24,bytes:8}]};
  const spill=fn({callPrototype:{args:[...Array(8).fill({type:"double",bits:64,bytes:8}),padded,{type:"double",bits:64,bytes:8}]}}).arguments;
  verify(label+" padded nested HFA is not exact",spill[8],[]);
  verify(label+" following position not invented",spill[9],[]);
 }
}
// Caller width is not callee width; null means no explicit override.
{
 const proto={returnType:"double _Complex",returnBits:128,bytes:16,alignment:8,returnsValue:true};
 verify("complex call ignores caller width",classifyAAPCS64CallReturn({callPrototype:proto},{returnBits:64}),["v0","v1"]);
 verify("complex function null width",classifyAAPCS64FunctionReturn({functionPrototype:proto,returnBits:null}),["v0","v1"]);
 verify("complex function contradictory width",classifyAAPCS64FunctionReturn({functionPrototype:proto,returnBits:64}),[]);
}
for (const profile of [AAPCS64_ABI, DARWIN_ARM64_ABI]) {
 const proto={returnType:"double _Complex",returnBits:128,indirectResult:true,returnsValue:true};
 assert.equal(profile.classifyCallReturn({callPrototype:proto}).indirect,true);
 assert.equal(profile.classifyFunctionReturn({functionPrototype:proto}).indirect,true);
 for (const p of [{returnType:"T",returnBits:48,hfa:true,members:2,elementBits:24},{returnType:"T",returnBits:64,hva:true,members:2,elementBits:32}]) {
  assert.equal(profile.classifyCallReturn({callPrototype:p}).partial,true);
  assert.equal(profile.classifyFunctionReturn({functionPrototype:p}).partial,true);
 }
}
// Explicit Swift nontriviality precedes inferred homogeneous return banks.
{
 const union={type:"union U",bits:64,bytes:8,alignment:8,byteOffset:0,members:[m("double",0),m("double",0)]};
 const proto={returnType:"struct S",returnBits:128,bytes:16,aggregate:true,returnsValue:true,members:[union,m("double",1)]};
 for (const nontrivial of [false,true]) {
  const p={...proto,...(nontrivial?{returnNonTrivialForCalls:true}:{})};
  for(const out of [DARWIN_SWIFT_ARM64_ABI.classifyCallReturn({callPrototype:p}),DARWIN_SWIFT_ARM64_ABI.classifyFunctionReturn({functionPrototype:p})]) {
   if(nontrivial){assert.equal(out.indirect,true);assert.equal(out.hiddenResultPointer,"x8");}
   else assert.deepEqual(out.regs,["v0","v1"]);
  }
 }
}

// AUDIT-R2-D-01: use the same aggregate calling convention in the JS ABI
// models as on the native path, independent of pointer-like tag spelling.
for (const [profile, argsFor] of [
  [AAPCS64_ABI, classifyAAPCS64Arguments],
  [DARWIN_ARM64_ABI, classifyDarwinArm64Arguments],
]) {
  for (const type of ["struct Chunk", "struct Block", "struct Object"]) {
    for (const pointerFlags of [{pointer:false}, {isPointer:false}, {}]) {
      const layout = {aggregate:true, bits:192, bytes:24, alignment:8,
        members:[m("uint64_t",0),m("uint64_t",1),m("uint64_t",2)], ...pointerFlags};
      const a = argsFor({callPrototype:{args:[{type,...layout}]}}).arguments[0];
      assert.equal(a.abiClass, "aggregate-indirect-copy", profile.id+" "+type);
      assert.equal(a.pointeeBits, 192);
      const proto = {returnType:type,returnBits:192,returnsValue:true,...layout};
      for (const r of [profile.classifyCallReturn({callPrototype:proto}), profile.classifyFunctionReturn({functionPrototype:proto})]) {
        assert.equal(r.indirect, true, profile.id+" "+type);
        assert.equal(r.hiddenResultPointer, "x8");
      }
    }
  }
  for (const pointerFlags of [{pointer:true}, {}]) {
    const a = argsFor({callPrototype:{args:[{type:"struct Block *",bits:64,bytes:8,...pointerFlags}]}}).arguments[0];
    assert.equal(a.abiClass, "pointer");
    assert.equal(a.aggregate, undefined);
  }
}

console.log("JS ABI "+passed+"/"+total+" PASS");
process.exitCode=passed===total?0:1;
