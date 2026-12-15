import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const load = (file) => import(pathToFileURL(resolve(file)));
const {createVMEffectFunction}=await load('js/managed/shared/vm-effects.js');
const {lowerVMEffectsToSemanticIr:lower}=await load('js/managed/shared/bridge-v2.js');
const {lowerVMEffectsToSemanticIr:core}=await load('js/managed/shared/bridge-lowering-v2.js');
const {overlayManagedI32ShiftCounts:overlay}=await load('js/managed/shared/bridge-shift-count-overlay-v2.js');
const {dexMethod}=await load('tests/phase11/fixtures/medium-dex.mjs');
const {liftDexMethod}=await load('js/managed/dex/lifter.js');
const dex=(words,opt={})=>liftDexMethod(0,dexMethod(words,opt));
function vm(frontendId,rows) {
  const methodId='managed-method:matrix';
  return createVMEffectFunction({methodId,frontendId,aggregateCompleteness:rows.some(([,x])=>x.completeness==='partial')?'partial':'exact',bundles:rows.map(([mnemonic,extra],i)=>({frontendId,methodId,bytecodeOffset:i,operationId:'test-'+i,mnemonic,completeness:'exact',...extra}))});
}
function binary(id,m,bits,width,constant) {
  const b=id==='wasm'?'i'+bits+'.const':'iconst_1';
  return vm(id,[[b,{producedValues:[{bits,constant:1}]}],[b,{producedValues:[{bits:width,...(constant==null?{}:{constant})}]}],
    [m,{consumedValues:[{id:'rhs',bits:width},{id:'lhs',bits}],producedValues:[{bits}]}],['return',{controlEffects:[{kind:'return'}]}]]);
}
function check(name,run) {
  try { console.log(name,'ok',run()); } catch(e) { console.error(name,'failed',e);process.exitCode=1; }
}
const value=(i,id)=>i.values.find(v=>v.id===id);
const def=(i,id)=>i.nodes.find(n=>n.id===value(i,id).definitionNodeId);
const binaryNode=i=>i.nodes.find(n=>n.kind==='binary'&&n.operator!=='and');
function dexRegister(m,bits,width=bits) {
  const fn=structuredClone(dex([0x0198,0x0302,0x000e]));
  const b=fn.bundles[0];b.mnemonic=m;b.locationReads[0].bits=bits;
  b.locationReads[1].bits=width;b.producedValues[0].bits=bits;b.locationWrites[0].bits=bits;
  return fn;
}
check('295',()=>{
  let n=0;
  for (const op of [0x1056,0x105d,0x48,0x4f]) for(const absent of [false,true]) {
    const f=structuredClone(dex([op,op>256?0:0x0302,14],{fields:[{classType:'LTest;',name:'b',type:'B'}]}));
    const m=f.bundles[0].memoryEffects[0];
    if(absent) delete m.byteWidth;
    const i=lower(f).semanticIr;
    const mem=i.nodes.find(n=>n.kind===(m.isWrite?'store':'load'));
    assert.ok(mem.memory.addressExpr.valueId);
    assert.equal(i.nodes.some(n=>n.kind===(m.isWrite?'trunc':'sext')),!absent);
    assert.equal(i.unknowns.some(u=>u.reason==='managed-memory-width-unresolved'),absent);
    if(absent) { assert.equal(i.completeness,'partial');assert.equal(mem.completeness,'partial'); }
    else assert.equal(mem.memory.widthBits,8);
    ++n;
  }
  return n+' field/array read/write present vs missing widths';
});
check('296',()=>{
  let n=0;
  for(const bits of [32,64]) for(const vmId of ['dex','jvm','wasm']) for(const fp of [false,true]) {
    const type=bits===32?(fp?'float':'int'):(fp?'double':'long');
    const m=vmId==='dex'?'div-'+type:vmId==='wasm'?(fp?'f'+bits+'.div':'i'+bits+'.div_s'):type[0]+'div';
    const f=vmId==='dex'?dexRegister(m,bits):binary(vmId,m,bits,bits,0);
    const b=binaryNode(lower(f).semanticIr);
    assert.equal(b.operator,fp?'fdiv':'sdiv',m);
    assert.equal(b.completeness,'complete',m); ++n;
  }
  return n+' integer vs float division checks';
});
check('296/298/299',()=>{
  for (const [op,oper] of [[0xd8,'add'],[0xd9,'sub'],[0xda,'mul']]) {
    const f=structuredClone(dex([0x0100+op,0xfe02,14]));
    const i=lower(f).semanticIr,b=binaryNode(i);
    assert.equal(b.operator,oper);
    const index=op===0xd9?0:1;
    assert.equal(value(i,b.inputs[index]).metadata.constant,'-2');
    assert.equal(def(i,b.inputs[index]).kind,'const');
    assert.equal(def(i,b.inputs[1-index]).kind,'state-read');
    assert.equal(i.nodes.find(n=>n.kind==='state-write').inputs[0],b.outputs[0]);
    delete f.bundles[0].consumedValues[0].bits;
    const uncertain=lower(f).semanticIr;
    assert.equal(uncertain.completeness,'partial');
    assert.equal(uncertain.nodes.find(n=>n.kind==='const').unknown.reason,'machine-type-unresolved');
    assert.equal(binaryNode(uncertain).completeness,'partial');
  }
  return '3 real DEX lit8 ops, 3 missing-type mutations';
});
check('298',()=>{
  for(const bits of [32,64]) {
    const f=vm('wasm',[['i'+bits+'.const',{producedValues:[{bits,constant:3}]}],['i32.load',{
      consumedValues:[{id:'addr',bits}],producedValues:[{bits:32}],
      memoryEffects:[{space:'linear-memory',memoryIndex:0,byteWidth:4,offset:16,align:2,isWrite:false}]
    }]]);
    const i=lower(f).semanticIr,a=binaryNode(i),mem=i.nodes.find(n=>n.kind==='load');
    assert.equal(a.operator,'add');assert.equal(a.outputs[0],mem.memory.addressExpr.valueId);
    for(const id of [...a.inputs,...a.outputs])assert.equal(value(i,id).machineType.widthBits,bits);
    assert.equal(def(i,a.inputs[1]).attributes.value,'16');
  }
  return '32/64 effective address, constant and result widths';
});
check('300',()=>{
  for (const [m,op] of [['bne.un','ne'],['bgt.un','ugt'],['bgt','sgt'],['blt.un','ult'],['blt','slt']]) {
    const f=vm('cil',[['ldc.i4.0',{producedValues:[{bits:32,constant:0}]}],['ldc.i4.1',{producedValues:[{bits:32,constant:1}]}],
      [m,{consumedValues:[{bits:32},{bits:32}],controlEffects:[{kind:'conditional-branch',targetOffset:4,falseTargetOffset:3}]}],
      ['ret',{controlEffects:[{kind:'return'}]}],['ret',{controlEffects:[{kind:'return'}]}]]);
    const i=lower(f).semanticIr,c=i.nodes.find(n=>n.kind==='compare'),b=i.nodes.find(n=>n.kind.includes('branch'));
    assert.equal(c.operator,op);assert.equal(c.attributes.signed,!m.endsWith('.un'));
    assert.equal(b.attributes.unordered===true,m.endsWith('.un'));assert.equal(b.inputs[0],c.outputs[0]);
  }
  const pop=uncertain=>vm('jvm',[['pop2',{consumedValues:[{bits:32},{bits:32}],...(uncertain?{
    unknownEffects:[{reason:'jvm-pop2-category-unresolved',categories:['stack']}],completeness:'partial'}:{})}],
    ['return',{controlEffects:[{kind:'return'}]}]]);
  const i=lower(pop(true)).semanticIr;
  assert.equal(i.completeness,'partial');
  assert.ok(i.unknowns.some(u=>u.reason==='managed-bridge-stack-height-unresolved'));
  assert.throws(()=>lower(pop(false)),/managed-bridge-stack-underflow/);
  return '5 CIL signed/unordered branch pairs, uncertain vs proven JVM underflow';
});
check('296/297/298/301/302/303',()=>{
  let n=0;
  for(const bits of [32,64]) for(const [op,j,w,d] of [['shl','shl','shl','shl'],['lshr','ushr','shr_u','ushr'],['ashr','shr','shr_s','shr']]) {
    for(const vmId of ['jvm','wasm','dex']) {
      const width=vmId==='wasm'?bits:32;
      const name=vmId==='wasm'?'i'+bits+'.'+w:vmId==='jvm'?(bits===64?'l':'i')+j:d+(bits===64?'-long':'-int');
      for(const suffix of vmId==='dex'?['','/2addr']:['']) {
        for(const count of vmId==='dex'?[null]:[-1,0,bits-1,bits,bits+1,129,null]) {
          const f=vmId==='dex'?dexRegister(name+suffix,bits,width):binary(vmId,name,bits,width,count);
          const i=lower(f).semanticIr,b=binaryNode(i);
          assert.equal(b.operator,op,name);
          const rhs=value(i,b.inputs[1]),r=def(i,b.inputs[1]);
          assert.equal(rhs.machineType.widthBits,width);
          if(count===null) {
            assert.equal(r.operator,'and');
            assert.equal(value(i,r.inputs[1]).metadata.constant,String(bits-1));
            assert.equal(i.completeness,vmId==='dex'?'complete':'partial');
          } else {
            assert.equal(rhs.metadata.constant,String(count&(bits-1)));
            assert.equal(r.kind,'const');assert.equal(i.completeness,'complete');
          }
          ++n;
        }
      }
    }
  }
  for (const [op,actual] of [[0xe0,'shl'],[0xe1,'ashr'],[0xe2,'lshr']]) {
    const f=structuredClone(dex([0x01d8,0xff02,14]));
    Object.assign(f.bundles[0],{opcode:op,mnemonic:['shl','shr','ushr'][op-0xe0]+'-int/lit8'});
    const i=lower(f).semanticIr,b=binaryNode(i);assert.equal(b.operator,actual);
    assert.equal(value(i,b.inputs[1]).metadata.constant,'31');++n;
  }
  return n+' low-5/low-6 counts: stack VM constants, dynamic masks and DEX forms';
});
check('302',()=>{
  for(const [id,m,bits,width] of [['jvm','lshr',64,32],['jvm','ishr',32,32],['wasm','i32.shr_s',32,32],['wasm','i64.shl',64,64],['dex','shl-long',64,32]]) {
    for(const invalid of [false,true]) {
      const rhs=invalid?96-width:width;
      const f=id==='dex'?dexRegister(m,bits,rhs):binary(id,m,bits,rhs,65);
      if(invalid && !(width===32&&bits===64)) assert.throws(()=>lower(f),/managed-bridge-invalid-i32-shift-count-type/,m);
      else assert.equal(lower(f).semanticIr.completeness,'complete',m);
    }
  }
  return '5 valid, 2 widened long and 3 contradictory width cases';
});
check('304',()=>{
  const f=binary('wasm','i32.shl',32,32,2);
  for(const x of ['','  ','123x',1.5,2**54,{},[],false,'0x21',-1n]) {
    const l=structuredClone(core(f)),i=l.semanticIr;
    value(i,binaryNode(i).inputs[1]).metadata.constant=x;
    if(x==='0x21'||x===-1n) {
      const out=overlay(f,l).semanticIr;
      assert.equal(value(out,binaryNode(out).inputs[1]).metadata.constant,x==='0x21'?'1':'31');
    } else assert.throws(()=>overlay(f,l),/managed-bridge-invalid-i32-shift-count-constant/);
  }
  const old=core(f);assert.equal(overlay(f,{}).semanticIr,undefined);
  assert.equal(overlay({frontendId:'wasm',bundles:[null,{mnemonic:'i32.shl'}]},old),old);
  return '8 malformed constants rejected, 2 valid preserved and absent metadata skipped';
});
check('300b',()=>{
  for(const kind of ['call','exception']){
    const f=structuredClone(vm('jvm',[['nop',{}],['return',{controlEffects:[{kind:'return'}]}]]));
    delete f.bundles[0].mnemonic;
    if(kind==='call') f.bundles[0].callEffects=[{kind:'direct',target:'x',dispatchKind:'direct'}];
    else f.bundles[0].possibleExceptions=[{kind:'out-of-range'}];
    const n=lower(f).semanticIr.nodes.find(n=>n.sourceEffectIds.includes('test-0'));
    if(kind==='call') assert.equal(n.metadata.dispatchKind,'direct');
    else assert.equal(n.metadata.possibleExceptions[0].kind,'out-of-range');
  }
  return 'call/exception metadata retained without a mnemonic';
});
