import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const load=file=>import(pathToFileURL(resolve(file)));
const {buildCil}=await load('tests/phase11/fixtures/medium-cil.mjs');
const {probeCil,parseCil}=await load('js/managed/cil/parser.js');
const {readCompressedInt}=await load('js/managed/cil/parser-base.js');
const {liftCilMethod}=await load('js/managed/cil/lifter.js');
const {validateCilEffectFunction:verify}=await load('js/managed/cil/validation.js');
const {parseCilTypeSpecSignature:type,parseCilMethodSignature:method,substituteCilMethodGeneric:subst}=await load('js/managed/cil/call-signature-types.js');
const U=(...a)=>Uint8Array.from(a);
function lift(bytes,clauses=[],native=32) {
  return liftCilMethod(0,{moduleId:'test',vmSpecEdition:'v4.0.30319',requires32Bit:native===32,requires64Bit:native===64,
    methodBodies:[{headerOffset:0,codeOffset:0,isTiny:false,maxStack:8,
      codeSize:bytes.length,bytecode:Uint8Array.from(bytes),exceptionClauses:clauses}]});
}
function check(name,run) {
  try { console.log(name,'ok',run()); } catch(e) { console.error(name,'failed',e);process.exitCode=1; }
}
const {probeCil:baseProbe,parseCil:baseParse}=await load('js/managed/cil/parser-base.js');
check('281/284',()=>{
  const shapes=[
    [[1],-64],[[126],63],[[0x80,1],-8192],[[0x80,128],64],
    [[0xc0,0,0,1],-268435456],[[0xc0,0,64,0],8192],
    [[0x80,2]],[[0xc0,0,0,2]],[[0xbf,255]],[[0xdf,255,255,255]],[[0x80]],[[0xc0,1]],[[0xe0]]
  ];
  for (const [encoded,want] of shapes) {
    const data=[0x14,8,1,0,1,...encoded];
    const {bytes}=buildCil({standAloneSigs:[[7,1,...data]],methods:[{name:'Run',body:[0x2a],fat:true,localVarSigTok:0x11000001}]});
    if (want==null) {
      assert.throws(()=>type(U(...data)),/cil-type-spec-signature-invalid/);
      assert.throws(()=>baseParse(bytes),/cil-invalid-local-var-signature/);
      assert.equal(probeCil(bytes).supported,false);
    } else {
      assert.deepEqual(type(U(...data)).arrayShape.lowerBounds,[want]);
      assert.equal(parseCil(bytes).methodBodies[0].localVarSigTok,0x11000001);
    }
  }
  return '6 canonical bounds and 7 overlong/truncated encodings, direct TypeSpec and PE LocalVarSig';
});
check('281',()=>{
  assert.throws(()=>method(U(0x10,0,0,1)),/zero-params/);
  assert.equal(method(U(0x10,1,0,1)).genericParameterCount,1);
  assert.throws(()=>type(U(0x15,0x12,4,0)),/zero-args/);
  assert.equal(type(U(0x15,0x12,4,1,8)).genericArgs.length,1);
  const ref={stackType:'method-generic',genericIndex:0}, DAG={child:ref}, replacement={stackType:'int32'};
  assert.deepEqual(subst([DAG,DAG],[replacement]),[{child:replacement},{child:replacement}]);
  const cyclic=[]; cyclic.push({nested:cyclic});
  assert.throws(()=>subst(cyclic,[]),/cil-call-signature-cyclic-reference/);
  return 'generic counts, shared DAG positive and nested cyclic negative';
});
check('282',()=>{
  for(const arg of [8,12,0x1c,0x0e]) {
    const built=buildCil({methods:[{name:'M',flags:0x0016,signature:[0,1,arg,arg],body:[2,2,0x58,0x2a]}]});
    const op=liftCilMethod(0,parseCil(built.bytes)).bundles[2];
    assert.equal(op.completeness,arg<=12?'exact':'partial');
    if(arg===12)assert.equal(op.producedValues[0].type.kind,'float');
    if(arg===8)assert.deepEqual(op.producedValues,[{bits:32}]);
    if(arg>12)assert.equal(op.producedValues[0].bits,undefined);
  }
  for(const opcode of [0x58,0x59,0x5a,0x5b,0x5d,0x5f,0x60,0x61,0x62,0x63]) {
    const fx=lift([0x14,0x14,opcode]);
    assert.equal(fx.bundles.at(-1).completeness,'partial');
    assert.equal(fx.bundles.at(-1).producedValues[0].bits,undefined);
  }
  return '4 typed argument cases and 10 null arithmetic operations never promote object inputs';
});
check('283',()=>{
  for(const native of [32,64]) {
    const bytes=[0x14,0x16,0x94,0x18,0x58,0x26,0x2a];
    const control=lift(bytes,[],native);
    assert.equal(control.bundles[2].mnemonic,'ldelem.i4');
    assert.equal(control.bundles[4].completeness,'exact');
    for(const kind of ['catch','filter']) {
      const filter=kind==='filter';
      const f=lift(bytes,[{kind,tryOffset:0,tryLength:4,handlerOffset:filter?6:4,handlerLength:filter?1:3,classTokenOrFilter:filter?4:0x02000001}],native);
      assert.equal(f.metadata.nativePointerBits,native);
      assert.equal(f.bundles[4].completeness,'partial');
      assert.equal(f.exceptionRegions[0].handlerOffset,filter?6:4);
      assert.equal(f.exceptionRegions[0].filterOffset,filter?4:undefined);
    }
  }
  return 'managed array resume with catch/filter dispatch and plain controls at both pointer widths';
});
check('284',()=>{
  const {bytes,layout}=buildCil(), pad=new Uint8Array(bytes.length+9);
  pad.set(bytes,5);
  for(const b of [bytes,bytes.buffer,Array.from(bytes),new DataView(pad.buffer,5,bytes.length)]) {
    assert.equal(probeCil(b).supported,true);
    assert.deepEqual(parseCil(b).strings,['Run','Widget','Example']);
  }
  for(const invalid of [-1,0.5,NaN,Infinity,2])assert.throws(()=>readCompressedInt(U(0,1),invalid),/cil-truncated-compressed-int/);
  for(const probe of [probeCil,baseProbe]) {
    assert.throws(()=>probe(bytes,{metadataBudget:{maxStringBytes:-1}}),/cil-metadata-budget-limit-invalid/);
    const stop=probe(bytes,{metadataBudget:{maxStringBytes:1}});
    assert.equal(stop.reason,'cil-metadata-resource-limit-string-bytes');
    assert.equal(stop.status,'resource-limited');
    assert.equal(probe(bytes,{metadataBudget:{maxOperations:0}}).status,'resource-limited');
  }
  bytes[layout.streams[1].offset+2]=255;
  for(const probe of [probeCil,baseProbe])assert.equal(probe(bytes).reason,'cil-invalid-strings-utf8');
  for(const parse of [parseCil,baseParse])assert.throws(()=>parse(bytes),/cil-invalid-strings-utf8/);
  return '4 input forms, 5 bad offsets, public/base string, operation, configuration and UTF-8 outcomes';
});
const op=(offset,extra={})=>({bytecodeOffset:offset,operationId:'op:'+offset,consumedValues:[],producedValues:[],controlEffects:[{kind:'return'}],completeness:'exact',...extra});
const run=(bundles,exceptionRegions=[],maxStack=1,nativePointerBits)=>verify({methodId:'managed-method:test:0x06000001',profileId:'ecma-335',bundles,entryState:{maxStack},exceptionRegions,metadata:{nativePointerBits}},{returnStackSlots:0});
check('285 EH',()=>{
  const caught={id:'t',startOffset:0,endOffset:1,handlerOffset:1,handlerLength:1,handlerEndOffset:2,handlerKind:'catch'};
  const handler=off=>op(off,{consumedValues:[{bits:32}],controlEffects:[{kind:'throw'}]});
  const rows=[op(0),handler(1)];
  assert.deepEqual(run(rows,[caught],1,32).errors,[]);
  assert.ok(run(rows,[caught],1,64).errors.some(e=>e.code==='cil-stack-type-mismatch'&&e.actualBits===64));
  assert.deepEqual(run([...rows,op(2,{producedValues:[{stackType:'object-ref',bits:32}]})],[caught]).errors,[]);
  const filter={...caught,handlerKind:'filter',filterOffset:1,handlerOffset:2,handlerEndOffset:3};
  const capped=run([...rows,handler(2)],[filter],0,32);
  assert.deepEqual(capped.errors.filter(e=>e.code==='cil-max-stack-exceeded').map(e=>e.bytecodeOffset).sort(),[1,2]);
  assert.ok(run([op(0,{controlEffects:[]}),handler(1)],[caught],1,32).errors.some(e=>e.code==='cil-branch-crosses-protected-region'));
  const preTry={...caught,startOffset:1,endOffset:2,handlerOffset:2,handlerEndOffset:3};
  assert.deepEqual(run([op(0,{controlEffects:[]}),op(1),handler(2)],[preTry],1,32).errors,[]);
  return 'native and inferred width, filter/handler stack maximum, allowed try entry vs invalid exit';
});
check('285 prefixes',()=>{
  for(const [prefixes,len] of [[[0xfe,0x13],2],[[0xfe,0x12,1,0xfe,0x13],5]]) {
    for(let skip=0;skip<=len;skip++) {
      const f=lift([0x2b,skip,...prefixes,0x7e,1,0,0,4,0x26,0x2a]);
      const report=verify(f,{returnStackSlots:0});
      assert.equal(f.bundles[1].bytecodeOffset,2+len);
      assert.deepEqual(report.errors.filter(e=>e.code==='cil-invalid-branch-target').map(e=>e.targetOffset),skip?[skip+2]:[]);
    }
  }
  return 'single/multiple prefixes permit only their first byte, reject opcode and intervening bytes';
});

