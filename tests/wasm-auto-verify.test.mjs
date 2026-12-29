import assert from 'node:assert/strict';
import test from 'node:test';
import { handlePinpointWorkerMessage } from '../js/analysis/pinpoint-worker.js';
import { ensureAutoModel, verifyAutoRows, wasmVerifyCandidate } from '../js/analysis/auto-verify-wasm.js';
import { canVerifyPinpointWithWasm, makePinpointAnalyzer } from '../js/ui/pinpoint-runtime.js';
import { getWasmCallCount } from '../js/core/hex-engine-bridge.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import { findValueUpdates, constantComparisons, amountOf, selfRegisters } from '../js/dataflow.js';
import { fieldUse, verifyAccessor } from '../js/verify.js';
import { classifyArm64Behavior, fingerprintArm64Func, inferArm64Abi, scanArm64RmwFields } from '../js/analysis/wasm-suite.js';

const base=0x100001000n;
const fixture={
  load:['ldr','w8, [x0, #4]',0xb9400408], add:['add','w8, w8, #1',0x11000508],
  store:['str','w8, [x0, #4]',0xb9000408], other:['str','w8, [x0, #8]',0xb9000808],
  cmp:['cmp','w8, #50',0x7100c91f], ret:['ret','',0xd65f03c0], nop:['nop','',0xd503201f],
  cmpReg:['cmp','w8, w9',0x6b09011f], mov:['mov','w9, #100',0x52800c89],
  movk:['movk','w9, #1, lsl #16',0x72a00029], arg:['str','w2, [x0, #4]',0xb9000402],
  getter:['ldr','w0, [x0, #8]',0xb9400800], cbz:['cbz','w8, #0x10000100c',0x34000048],
  subs:['subs','w8, w8, w1',0x6b010108], subImm:['subs','w8, w8, #50',0x7100c908],
  csel:['csel','w8, w8, wzr, gt',0x1a9fc108], argAdd:['add','w8, w2, #1',0x11000448],
  mul:['mul','w8, w8, w2',0x1b027d08], shift:['lsl','w8, w8, #2',0x531e7508],
  add100:['add','w8, w8, #100',0x11019108], call:['bl','#0x100002000',0x940003fe],
  page:['adrp','x8, #0x100001000',0x90000008], pageOff:['add','x8, x8, #0x80',0x91020108],
  gl:['ldr','w9, [x8]',0xb9400109], ga:['add','w9, w9, #1',0x11000529], gs:['str','w9, [x8]',0xb9000109],
};
const rows=s=>s.split(' ').map(k=>{ const [mn,ops,word]=fixture[k]; return { mn,ops,word }; });
const pack=words=>new Uint8Array(new Uint32Array(words).buffer);
const run=(s,autoVerify=true)=>handlePinpointWorkerMessage({ id:17, addr:base, options:{ autoVerify }, rows:rows(s) });
const project=m=>({
  updates:findValueUpdates(m,{ includeGlobals:true }).map(u=>[u.kind, u.operationKind, u.location.key, u.location.size,
    u.store.row,u.confidence,u.steps.map(t=>[t.op,t.imm,t.otherOrigin?.reg])]),
  comparisons:constantComparisons(m,{ allowUnscopedPropagated:true }).map(c=>[c.row,c.register,c.value,c.propagated]),
});

test('REG-AUTO-VERIFY native SSA matches independent manual queries for direct writes, joins, transfers and clamped stores',async()=>{
  for (const seq of ['load add store cmp ret','load cbz add store ret','load subs csel store cmp ret',
    'load subImm store ret','load mul store ret','load shift store ret','load other ret','load add other ret',
    'arg getter ret','argAdd store ret','load call add store ret','page pageOff gl ga gs ret']) {
    const manual=await run(seq,false);
    const before=getWasmCallCount('auto_verify');
    const ssaBefore=getWasmCallCount('auto_phi');
    const auto=await run(seq);
    assert.equal(auto.ok,true,seq);
    assert.equal(getWasmCallCount('auto_verify'),before+1);
    assert.equal(getWasmCallCount('auto_phi'),ssaBefore);
    assert.equal(auto.result.model._autoMode,'wasm-ssa');
    assert.deepEqual(project(structuredClone(auto.result.model)),project(manual.result.model),seq);
  }
  const global=(await run('page pageOff gl ga gs ret')).result.model;
  assert.equal(findValueUpdates(global).length,0);
  assert.equal(findValueUpdates(global,{ includeGlobals:true })[0].location.key,'global@100001080');
});

test('REG-VERIFY-SHRINK-WRAP a new stack slot keeps an earlier argument load, a slot above the entry SP does not',async()=>{
  const updates=async words=>{
    const rows=words.map(word=>({ mn:'raw',ops:'',word }));
    const out=await handlePinpointWorkerMessage({ id:17,addr:base,options:{ autoVerify:true },rows });
    return findValueUpdates(out.result.model).map(u=>[u.kind,u.location.key]);
  };
  const load=0xb9400408, store=0xb9000808, bump=0x11000508, same=0xb9000408, ret=0xd65f03c0;
  assert.deepEqual(await updates([load,0xa9be4ff4,store,ret]),[['move','x0@8']]);
  assert.deepEqual(await updates([load,0xa9be4ff4,bump,same,ret]),[['read-modify-write','x0@4']]);
  // STP x20,x19,[sp]: x0 may legitimately point at this caller-owned slot.
  assert.deepEqual((await updates([load,0xa9004ff4,bump,same,ret])).filter(u=>u[0]==='read-modify-write'),[]);
});

test('REG-PURPOSE-DICTIONARY counts duplicates but emits the first source row once',async()=>{
  const ex=getHexEngineExports();
  const read=(words,n=3,count=2)=>{
    ex.hex_engine_scratch_reset();
    try {
      const bytes=(32+words.length)*4, ptr=ex.hex_engine_scratch_alloc(bytes);
      const data=new Uint32Array(ex.memory.buffer,ptr,bytes/4);
      data.set(words,32);
      return ex.hex_auto_purpose(ptr,bytes,4,n,count)===0 ? [...data.slice(0,10)] : null;
    } finally { ex.hex_engine_scratch_reset(); }
  };
  const fmt=0x00640025;
  const result=read([1,2,2,0,2,fmt]);
  assert.ok(result);
  assert.deepEqual([...result.slice(0,4),result[9]],[2,1,1,1,1]);
  for (const words of [[1,2,2,0,2],[1,1,1,0,2,fmt],[2,1,1,0,2,fmt],
    [0,1,2,0,2,fmt],[1,2,3,0,2,fmt],[1,2,2,0,65536,fmt],[1,2,2,0,2,fmt,0]]) {
    assert.equal(read(words),null);
  }
  const {autoChangeAt}=await import('../js/analysis/auto-purpose-wasm.js');
  const {describePurpose}=await import('../js/purpose.js');
  const model=(await run('nop ret')).result.model;
  const strings=['','A','B','C','D','E','F','%d','%d','A','%s','%%','%s','%d😀','%f','%x','%i','%X'];
  model.facts.stringRefs=strings.map((text,row)=>({text,row,addr:base+BigInt(row)}));
  assert.deepEqual(autoChangeAt(model,base,null).purpose,describePurpose({model,addr:base}));
});

test('REG-FIELD-SNAPSHOT copies only initialized field results before releasing scratch',async()=>{
  const m=(await run('load add store cmp ret')).result.model;
  const memory=getHexEngineExports().memory, slice=Uint32Array.prototype.slice;
  let words=0;
  try {
    Uint32Array.prototype.slice=function(...args) {
      const copy=slice.apply(this,args);
      if (this.buffer===memory.buffer) words+=copy.length;
      return copy;
    };
    const use=fieldUse(m,4n);
    assert.equal(use.rmw.length,1);
    assert.equal(use.sites.length,2);
    assert.equal(words,8+2+1);
    words=0;
    assert.equal(verifyAccessor(m,{offset:4n}).row,use.sites[0].row);
    assert.equal(words,9);
    words=0;
    assert.equal(fieldUse(m,16n).sites.length,0);
    assert.equal(words,8);
  } finally { Uint32Array.prototype.slice=slice; }
});

test('REG-AUTO-VERIFY field queries and return/copy proofs survive structured cloning',async()=>{
  const m=structuredClone((await run('load add store cmp ret')).result.model);
  const count=getWasmCallCount('auto_field_use');
  const use=fieldUse(m,4n,{ skipHeavyIr:true });
  assert.equal(getWasmCallCount('auto_field_use'),count+1);
  assert.deepEqual([use.loads,use.stores,use.self,use.rmw.length],[1,1,true,1]);
  assert.equal(use.compares[0].value,50n);
  assert.equal(use.compares[0].address,base+12n);
  assert.equal(amountOf(m,use.rmw[0]).amount.value,1n);
  const plain=(await run('arg getter ret')).result.model;
  assert.equal(verifyAccessor(plain,{ offset:4n }).fromArgument,true);
  assert.equal(verifyAccessor(plain,{ offset:8n }).getter,true);
  assert.equal(verifyAccessor(plain,{ offset:8n }).otherOffsets,1);
  assert.equal(verifyAccessor(plain,{ offset:8n },{ maxInstructions:2 }).getter,false);
  assert.equal(fieldUse(plain,(1n<<64n)+4n).stores,0);
  assert.equal(fieldUse((await run('load cbz add store ret')).result.model,4n).compares[0].value,0n);
  assert.equal(fieldUse((await run('load call cmp ret')).result.model,4n).compares.length,0);
});

test('REG-AUTO-VERIFY propagated constants obey field scope and MOVK bit width',async()=>{
  const one=(await run('mov movk load add store cmpReg ret')).result.model;
  const [fact]=constantComparisons(one);
  assert.deepEqual([fact.register,fact.value,fact.propagated],['x8',65636n,true]);
  const multi=(await run('mov load add store other cmpReg cmp ret')).result.model;
  assert.deepEqual(constantComparisons(multi).map(c=>c.value),[50n]);
  assert.deepEqual(constantComparisons(multi,{allowUnscopedPropagated:true}).map(c=>c.value),[100n,50n]);
});

test('REG-AUTO-VERIFY bounded native scan starts above 160 instructions and caps the model at 6000',()=>{
  for (const n of [160,161,6001]) {
    const input=[...rows('load add store cmp'), ...Array(n-5).fill(rows('nop')[0]), ...rows('ret')];
    const m=verifyAutoRows(base,input,1024).model;
    assert.equal(m._autoMode,n>160 ? 'wasm-scan' : 'wasm-ssa');
    assert.equal(m.instructions.length,Math.min(n,6000));
    assert.equal(m.truncated,n>6000);
    assert.equal(findValueUpdates(m)[0].kind,'read-modify-write');
    assert.equal(constantComparisons(m)[0].value,50n);
    assert.equal(fieldUse(m,4n,{ maxHeavyIrInsns:120 }).rmw.length,1);
  }
});

test('REG-AUTO-VERIFY formula extraction, noise exclusion, owner ancestry and RMW strengths use a candidate batch',async()=>{
  const m=(await run('load add100 store cmp ret')).result.model;
  const goal={ expects:{ store:true,numeric:true } };
  const runWith=(strings,o={})=>wasmVerifyCandidate(m,{ evidence:[], strings, owner:{className:'Child'} },goal,o);
  for (const text of ['[debug] 100 + x','ERROR: 100 + x','x.cpp:100 + a','a/b.png + 100','v100 + 2','1.100 + x','A::show() + 100']) {
    assert.equal(runWith([{text,users:1}]).verified,false,text);
  }
  const text='合計 = (100 + %d) × 2';
  assert.equal(runWith([{text,users:3}]).verified,false);
  const hit=runWith([{text,users:1}]);
  assert.equal(hit.verified,true);
  assert.deepEqual(hit.items.map(([code,strength])=>[code,strength]),[
    ['fn-store-observed',0.55],['fn-numeric',1/3],['fn-field-rmw-clamped',0.85],['fn-formula-verified',0.6],
  ]);
  assert.equal(hit.proofs[1].value,100);
  const field={className:'Parent',offset:4n};
  assert.equal(runWith([],{field}).field,false);
  const fields={classInfo:name=>({name,superName:name==='Child'?'Parent':null})};
  assert.equal(runWith([],{field,fields}).field,true);
});

test('REG-PINPOINT-VERIFY: only compatible ARM64 candidate queries use the byte verifier', () => {
  const app=(architecture, fixedInstructionSize=4) => ({
    store:{get:key=>({architecture, capability:{fixedInstructionSize}})[key]},
    backend:{fetchChunk() { assert.fail('capability probe must not read the file'); }},
  });
  assert.equal(canVerifyPinpointWithWasm(app('arm64')),true);
  assert.equal(canVerifyPinpointWithWasm(app('arm64e')),true);
  for (const arch of ['arm64_32','x86_64',undefined]) {
    assert.equal(canVerifyPinpointWithWasm(app(arch)),false);
  }
  assert.equal(canVerifyPinpointWithWasm(app('arm64',2)),false);
  // ELF EM_AARCH64 has architecture arm64 even for ELFCLASS32.
  for (const evidence of [{bits:32},{abi:'aapcs64-ilp32'},{dataModel:'ilp32'},
    {pointerBits:32},{pointerBytes:4},{pointerWidth:4},{pointerSize:4},
    {metadata:{pointerBits:32}},{architecture:'arm64_32'}]) {
    const capability={fixedInstructionSize:4,...evidence};
    const elf={...app('arm64'),store:{get:key=>({architecture:'arm64',capability})[key]}};
    assert.equal(canVerifyPinpointWithWasm(elf),false,JSON.stringify(evidence));
  }
  for (const info of [{bits:32},{cpu:'arm64',isArm64:true,is64:false},
    {cpu:'ARM64_32',isArm64:true,is64:true},{capability:{bits:32}},
    {descriptor:{formatMetadata:{abi:'aapcs64-ilp32'}}}]) {
    const fallback={...app('arm64'),currentSlice:()=>({info})};
    assert.equal(canVerifyPinpointWithWasm(fallback),false,JSON.stringify(info));
  }
  assert.equal(canVerifyPinpointWithWasm({...app('arm64'),currentSlice:()=>({
    info:{cpu:'ARM64',isArm64:true,is64:true,ilp32:false,descriptor:{formatMetadata:{bits:64}}},
  })}),true);
  assert.equal(canVerifyPinpointWithWasm({...app('arm64'),backend:{}}),false);
  const old=globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE='js';
    assert.equal(canVerifyPinpointWithWasm(app('arm64')),false);
  } finally {
    if (old===undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE=old;
  }
});

test('REG-PINPOINT-VERIFY: an ILP32 automatic request never reads through the LP64 verifier',async()=>{
  const app={store:{get:key=>({canDisassemble:true,architecture:'arm64',
    capability:{architecture:'arm64',fixedInstructionSize:4,bits:32}})[key]},
    backend:{fetchChunk:()=>assert.fail('must reject before fetching')}};
  const analyze=makePinpointAnalyzer(app,{id:'code',vmAddr:base,size:4n},null,
    ()=>assert.fail('must not retry in JS'),{autoVerify:true,useWorker:false});
  try { assert.equal(await analyze(base,base+4n),null); }
  finally { analyze.dispose(); }
});

test('REG-AUTO-VERIFY byte-derived helper targets, cross-chunk row ownership and worker-free execution',async()=>{
  const region={id:'code',vmAddr:base,size:8192n};
  const entries=new Map();
  const bytes=new Uint8Array(4096);
  bytes.set(pack([0xd2800082]),4092);
  entries.set(0,{mn:[],ops:[],bytes});
  entries.set(1,{mn:['bl','ret'],ops:['misleading #0xdead',''],bytes:pack([0x94000400,0xd65f03c0])});
  const queried=[];
  const app={store:{get:key=>({canDisassemble:true,architecture:'arm64'})[key]},
    symbols:{nameAt:pc=>{ queried.push(pc); return pc===base+8192n ? '_objc_getProperty' : null; }},
    backend:{fetchChunk:async(_,c)=>entries.get(c)}};
  const analyze=makePinpointAnalyzer(app,region,null,()=>assert.fail('manual analysis'),{autoVerify:true,useWorker:false});
  try {
    const m=await analyze(base+4092n,base+4104n);
    assert.equal(m.startRow,1023);
    assert.equal(m.calls[0].target,base+8192n);
    assert.equal(queried.includes(0xdeadn),false);
    const [u]=findValueUpdates(m);
    assert.deepEqual([u.kind,u.location.disp,u.helper],['read',4n,'_objc_getProperty']);
    assert.equal(selfRegisters(m).isSelf('x0',1025),false);
    const controller=new AbortController();
    controller.abort();
    await assert.rejects(analyze(base,base+4n,{signal:controller.signal}),{name:'AbortError'});
  } finally { analyze.dispose(); }
});

test('REG-AUTO-VERIFY invalid bytes, empty external facts, disabled WASM and undersized ABI never enter JS verification',async()=>{
  const facts={calls:4,stores:2};
  const empty=ensureAutoModel({facts},base);
  assert.equal(empty.facts,facts);
  assert.deepEqual(findValueUpdates(empty),[]);
  assert.equal(ensureAutoModel({rawBytes:pack([0xb9000402,0xd65f03c0])},base)._autoMode,'wasm-ssa');
  for (const row of [{mn:'ret'},{mn:'ret',word:1,bytes:[2,0,0,0]},{mn:'ret',bytes:[null,0,0,0]}]) {
    const bad=await handlePinpointWorkerMessage({id:1,addr:base,rows:[row],options:{autoVerify:true}});
    assert.equal(bad.code,'AUTO_WASM_REQUIRED');
  }
  const ex=getHexEngineExports();
  ex.hex_engine_scratch_reset();
  try {
    const ptr=ex.hex_engine_scratch_alloc(64);
    assert.notEqual(ex.hex_auto_verify(ptr,64,1,base,0),0);
    assert.notEqual(ex.hex_auto_verify(ptr,64,6001,base,0),0);
    assert.notEqual(ex.hex_auto_field_use(ptr,64,10,2,4n,1,40),0);
    assert.notEqual(ex.hex_auto_verify_candidate(ptr,64,1,1,0,0),0);
  } finally { ex.hex_engine_scratch_reset(); }
  const old=globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE='js';
    const bad=await run('load add store ret');
    assert.equal(bad.code,'AUTO_WASM_REQUIRED');
    assert.equal(bad.domain,'auto_verify');
    for (const scan of [classifyArm64Behavior,fingerprintArm64Func,inferArm64Abi,scanArm64RmwFields]) {
      assert.throws(()=>scan(pack([0xd65f03c0]),{autoWasm:true}),{code:'AUTO_WASM_REQUIRED'});
      assert.equal(scan(pack([0xd65f03c0]),{}).engine,'js');
    }
  } finally {
    if (old===undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE=old;
  }
});

test('REG-AUTO-PURPOSE native changes, duplicated inline updates, formats, proof sizes and counters',async()=>{
  const { autoChangeAt, autoProofTally, autoShapeTargets }=await import('../js/analysis/auto-purpose-wasm.js');
  const { describePurpose, changeAt }=await import('../js/purpose.js');
  const texts=['%d × 20','%%','50% off','%5.3f','http://x/%2F','%d × 20'];
  for (const seq of ['load add store load add store cmp ret','load subs csel store ret',
    'load shift store ret','load add other ret','arg getter ret','nop ret']) {
    const model=(await run(seq)).result.model;
    model.facts.stringRefs=texts.map((text,row)=>({addr:base+BigInt(row),row,text}));
    const old=describePurpose({model,addr:base});
    const actual=autoChangeAt(model,base,4n);
    assert.deepEqual(actual.purpose,old,seq);
    assert.deepEqual(actual.change,changeAt(old,4n),seq);
  }
  const { change }=autoChangeAt((await run('load add store ret')).result.model,base,4n);
  const counter={proof:[{change},{change:{...change,size:8}}]};
  assert.equal(autoProofTally(counter).size,4);
  assert.deepEqual(autoProofTally(counter).items.map(([key])=>key),['loc-rmw','loc-counter-verified']);
  counter.proof.push({change:{...change,size:8,work:'drain',amount:{kind:'field',disp:10n}}});
  assert.equal(autoProofTally(counter).size,8);
  assert.deepEqual(autoProofTally(counter).items.map(([key])=>key),['loc-drain-verified']);
  const valid={fromShape:true,shapeSites:[base]};
  assert.deepEqual(autoShapeTargets([{},valid,valid,{},valid],2),[valid,valid]);
});

test('REG-AUTO-VERIFY an induction pointer does not name a fixed field and an external tail branch can call a property helper',()=>{
  const words=[0x9100200b,0xb940016c,0x1100058c,0xb900016c,0x9100416b,0x54ffff81,0xd65f03c0];
  const loop=verifyAutoRows(base,words.map(word=>({word})),1024).model;
  assert.deepEqual(findValueUpdates(loop),[]);
  const data=pack([0xaa0203e1,0x91012000,0x140003fe]);
  const model=verifyAutoRows(base,{region:{vmAddr:base},startRow:0,endRow:2,
    chunks:[[0,{bytes:data}]],symbols:{names:[[base+4096n,'_objc_storeStrong']]}},1024).model;
  const [hit]=findValueUpdates(model);
  assert.equal(hit.helper,'_objc_storeStrong');
  assert.equal(hit.location.disp,72n);
});

test('REG-AUTO-ACCESSOR helper and ivar precedence, dirty metadata and overlong names stay native',async()=>{
  const {buildHelperTable,buildIvarOffsetTable}=await import('../js/pinpoint/verify-adapter.js');
  const names=['imp._objc_storeStrong$stub','_objc_release','unrelated','x'.repeat(144),'_objc_getProperty'];
  const addrs=BigUint64Array.of(base,base+4n,base,base+8n,base+4n);
  const count=getWasmCallCount('auto_helper_ids');
  for (const symbols of [{addrs,names},new Map(names.map((s,i)=>[addrs[i],s])),
    names.map((name,i)=>({name,addr:addrs[i]}))]) {
    const extra=[{addr:base+4n,id:3},{addr:base,id:0},{addr:base+12n,id:5}];
    assert.deepEqual([...buildHelperTable(symbols,extra,true)],[...buildHelperTable(symbols,extra)]);
  }
  assert.ok(getWasmCallCount('auto_helper_ids')>=count+3);
  names[0]='__objc_storeStrong';
  assert.equal(buildHelperTable({addrs,names},null,true).has(base),false);
  const ctx={ fields:{ byOffsetVar:new Map([[0n,{field:{offset:48n}}],[base,{offset:-8n}]]) },
    objcModel:{classes:[{ivars:[{offsetVar:base,offset:12n}]}]}, ivarOffsets:[{va:base,offset:0n}] };
  assert.deepEqual([...buildIvarOffsetTable({...ctx,autoWasm:true})],[[0n,48n],[base,0n]]);
});

test('REG-AUTO-ACCESSOR native field verification, tail relocation, exclusive strengths and measured width',async()=>{
  const {verifyFieldAccessesBatch}=await import('../js/pinpoint/verify-adapter.js');
  const {autoSlotProof,autoRelocateThunk}=await import('../js/analysis/auto-accessors-wasm.js');
  const candidate={ offset:4n,field:{size:4,type:{kind:'int'}},evidence:[{code:'storage-consistent'}],
    accessors:{getter:{addr:base},setter:{addr:base+4n,bytes:pack([0xb9000402,0xd65f03c0])}} };
  const candidates=[candidate,{ offset:4n,bytes:pack([0xd65f03c0]) }];
  const ctx={ readBytes:async()=>pack([0x14000004]), analyze:async addr=>{
    assert.equal(addr,base+16n);
    return { instructions:[0xb9400400,0xd65f03c0,...Array(24).fill(0)].map(word=>({word})) };
  }};
  const count=getWasmCallCount('auto_accessor');
  const native=await verifyFieldAccessesBatch(candidates,{...ctx,autoWasm:true});
  assert.ok(getWasmCallCount('auto_accessor')>=count+5);
  assert.deepEqual(native,await verifyFieldAccessesBatch(candidates,ctx));
  assert.equal(native.verifiedCount,2);
  assert.equal(native.unverifiedCount,1);
  const slot=native.byCandidate[0];
  assert.deepEqual(autoSlotProof(slot,null,{}),{getter:1,setter:1,storage:'storage-consistent',index:0,pointerBytes:8,changed:true});
  assert.equal(autoSlotProof(slot,null,{pointerBytes:2}).storage,'');
  candidate.field.type.kind='object';
  assert.equal(autoSlotProof(slot,null,{legacySizeFits:true}).storage,'');
  const bytes=pack([0x14000004]);
  const relocate=(words,startVa=base+16n)=>autoRelocateThunk(bytes,base,0,128,{startVa,mask:0xffff,words});
  assert.deepEqual(relocate([0x97ffffff,0x14000001]),pack([0x94000003,0x14000005]));
  assert.equal(relocate([0x94000000],base+0x8000000n),bytes);
  assert.equal(relocate(Array(13).fill(0xd503201f)),bytes);
  await assert.rejects(verifyFieldAccessesBatch(candidates,{...ctx,engine:'js',autoWasm:true}),{code:'AUTO_WASM_REQUIRED'});
  await assert.rejects(verifyFieldAccessesBatch(candidates,{...ctx,autoWasm:true,analyze:async()=>{
    throw Object.assign(new Error('abort'),{name:'AbortError'});
  }}),{name:'AbortError'});
});

test('REG-AUTO-ACCESSOR stable native method ordering skips accessors and preserves guarded update proof',async()=>{
  const {autoDeepProof,autoPickMethods}=await import('../js/analysis/auto-accessors-wasm.js');
  const {bindAutoGoal}=await import('../js/goals.js');
  const methods=['initWith:', 'setValue:', 'description','gainPoints:', 'spend:', 'inspectPoints', 'take:', 'earn:']
    .map((sel,i)=>({addr:base+BigInt(i)*4n,sel}));
  const goal={};
  bindAutoGoal(goal,{name:sel=>sel.includes('Points')});
  const selected=autoPickMethods(methods,{getter:methods[1],setter:methods[4]},goal);
  assert.deepEqual(selected,[methods[3],methods[5],methods[6]]);
  const proof=autoDeepProof((await run('load add store cmp ret')).result.model,base,4n);
  assert.deepEqual([proof.touches,proof.rmw,proof.guard],[1,1,0.8]);
  const ex=getHexEngineExports();
  const ptr=ex.hex_engine_scratch_alloc(32);
  try {
    for (const cmd of [1,3,4,6,7,8]) assert.notEqual(ex.hex_auto_accessor(ptr,32,cmd,0xffffffff,1),0);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-AUTO-IVAR-PACK preserves first location order, signed values, overrides and full-width identities',async()=>{
  const {autoPackedIvars,autoSlotProof,autoSlotProofs}=await import('../js/analysis/auto-accessors-wasm.js');
  const {verifyFieldAccessesBatch}=await import('../js/pinpoint/verify-adapter.js');
  const keys=[base,4n,base+4n,base,4n,0n,0xffffffffffffffffn], offsets=[4n,8n,-4n,0n,24n,8n,-1n];
  const expected=new Map(keys.map((addr,i)=>[addr,offsets[i]]));
  const {packed,size}=autoPackedIvars(keys,offsets);
  assert.equal(size,expected.size);
  assert.deepEqual([...packed],[...expected].flatMap(([addr,offset])=>[addr,BigInt.asUintN(64,offset)]));
  assert.deepEqual([...autoPackedIvars([0n,1n<<64n],[7n,9n])],[[0n,7n],[1n<<64n,9n]]);
  const candidates=[{offset:4n,bytes:pack([0xb9400400,0xd65f03c0])}];
  const ctx={ivarOffsets:keys.map((va,i)=>({va,offset:offsets[i]}))};
  const actual=await verifyFieldAccessesBatch(candidates,{...ctx,autoWasm:true});
  assert.deepEqual(actual,await verifyFieldAccessesBatch(candidates,ctx));
  assert.equal(actual.ivarOffsetCount,expected.size);
  const slots=Array.from({length:400},(_,i)=>({
    candidate:{field:{type:{kind:'int'},size:4},evidence:i%2?[{code:'storage-consistent'}]:[]},
    getter:{verified:true,getter:true,exclusive:!!(i%2),measuredSize:i%3?4:2},
    setter:{verified:true,setter:true,fromArgument:!!(i%4)},
  }));
  const before=getWasmCallCount('auto_accessor');
  const proofs=autoSlotProofs(slots,null,{});
  assert.equal(getWasmCallCount('auto_accessor'),before+1);
  for(const i of [0,1,2,3,4,5,399]) assert.deepEqual(proofs[i],autoSlotProof(slots[i],null,{}));
  const ex=getHexEngineExports();
  const ptr=ex.hex_engine_scratch_alloc(36);
  try {
    new Uint32Array(ex.memory.buffer,ptr,9).fill(0xffffffff);
    assert.notEqual(ex.hex_auto_accessor(ptr,36,8,2,0),0);
    assert.notEqual(ex.hex_auto_accessor(ptr,36,9,1,0),0);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-AUTO-GUARD-PROJECTION distinguishes unresolved, fused and propagated comparisons',async()=>{
  for(const [seq,expected,propagated] of [
    ['load cmpReg ret',null,false],['load cbz ret',0n,false],['load mov cmpReg ret',100n,true],
  ]) {
    const m=(await run(seq)).result.model;
    const [guard]=fieldUse(m,4n).compares;
    assert.equal(guard.value,expected,seq);
    assert.equal(guard.propagated,propagated,seq);
  }
});

test('REG-AUTO-IVAR-SNAPSHOT ignores invalid overrides without losing signed or zero offsets',async()=>{
  const {buildIvarOffsetTable}=await import('../js/pinpoint/verify-adapter.js');
  const {autoPackedIvars}=await import('../js/analysis/auto-accessors-wasm.js');
  const keys=[base,base+4n,base,base,base+4n,base,base+8n];
  const offsets=[-8,12n,4.5,NaN,0,2**53,2n**75n];
  const ctx={ivarOffsets:keys.map((va,i)=>({va,offset:offsets[i]}))};
  assert.deepEqual(buildIvarOffsetTable({...ctx,autoWasm:true}),buildIvarOffsetTable(ctx));
  assert.deepEqual([...autoPackedIvars(keys,offsets).packed],
    [base,BigInt.asUintN(64,-8n),base+4n,0n,base+8n,0n]);
  const ex=getHexEngineExports(), p=ex.hex_engine_scratch_alloc(28);
  try {
    const d=new Uint32Array(ex.memory.buffer,p,7);
    d.fill(0);
    d[4]=4;
    assert.notEqual(ex.hex_auto_accessor(p,28,10,1,0),0);
    d[4]=1;
    assert.equal(ex.hex_auto_accessor(p,28,10,1,0),0);
    assert.equal(d[6],1);
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-AUTO-IVAR-COLUMNS validates numeric keys before native override resolution',async()=>{
  const {autoPackedIvars}=await import('../js/analysis/auto-accessors-wasm.js');
  const {verifyFieldAccessesBatch}=await import('../js/pinpoint/verify-adapter.js');
  const keys=[Number(base),4n,4.5,2**53,Number(base),NaN,4];
  const offsets=[0,32n,7n,2,8,-1,8.5];
  assert.deepEqual([...autoPackedIvars(keys,offsets).packed],[base,8n,4n,32n]);
  const fields={byOffsetVar:new Map([[4n,{offset:12}]]),
    classes:new Map([['Box',{ivars:keys.map((offsetVar,i)=>({offsetVar,offset:offsets[i]}))}]])};
  const candidates=[{offset:4n,bytes:pack([0xb9400400,0xd65f03c0])}];
  for(const newValue of [base,base+16n,1n<<64n]) {
    fields.classes.get('Box').ivars[0].offsetVar=newValue;
    const actual=await verifyFieldAccessesBatch(candidates,{fields,autoWasm:true});
    assert.deepEqual(actual,await verifyFieldAccessesBatch(candidates,{fields}));
    assert.equal(actual.ivarOffsetCount,newValue===base?2:3);
  }
});

test('REG-FIELD-PACKET native page projection retains high bits and checks cross-page ordinals',async()=>{
  const {Backend,takeRegionFieldRows}=await import('../js/backend.js');
  const backend=Object.create(Backend.prototype);
  const packet={fieldPacket:1,keys:['4'],vm:0xfffffffffffffffcn,pages:[
    {first:0,hits:Uint32Array.of(0,0,4<<16)},
    {first:2**40,hits:Uint32Array.of(65536,1,(4<<16)|256)}]};
  backend.call=async()=>structuredClone(packet);
  const before=getWasmCallCount('auto_field_packet');
  const run=()=>backend.fieldAccessMany(1,[{offset:4n}],true);
  const sites=(await run()).get('4');
  assert.deepEqual(sites.map(s=>s.addr),[packet.vm,packet.vm+(1n<<42n)+4n]);
  assert.equal(getWasmCallCount('auto_field_packet'),before+1);
  const regional=(await backend.fieldAccessMany(1,[{offset:4n}],true,true)).get('4');
  assert.deepEqual(regional,sites.map(site=>({...site,regionId:1})));
  assert.equal(takeRegionFieldRows(regional.slice(),1),false);
  assert.equal(takeRegionFieldRows(regional,'1'),false);
  assert.equal(takeRegionFieldRows(regional,1),true);
  assert.equal(takeRegionFieldRows(regional,1),false);
  packet.pages[1].hits[0]=0;
  await assert.rejects(run(),{code:'AUTO_WASM_REQUIRED'});
  packet.pages[1].hits[0]=65536;
  packet.pages[1].first=2**51;
  await assert.rejects(run(),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-VERIFY-WINDOW transfers only requested words across chunks and preserves caller buffers', async () => {
  const region={id:'code',vmAddr:base,size:8192n};
  const chunks=[new Uint8Array(4096),new Uint8Array(4096)];
  chunks[0].set(pack([fixture.load[2]]),4092);
  chunks[1].set(pack([fixture.add[2],fixture.store[2],fixture.ret[2]]));
  const sent=[];
  class Worker {
    constructor() { queueMicrotask(()=>this.onmessage({data:{type:'pinpoint-ready'}})); }
    postMessage(payload,transfer=[]) {
      const data=structuredClone(payload,{transfer});
      sent.push({data,transfer});
      handlePinpointWorkerMessage(data).then(response=>this.onmessage({data:response}));
    }
    terminate() {}
  }
  const app={store:new Map([['canDisassemble',true],['architecture','arm64']]),
    backend:{fetchChunk:async(_,i)=>({bytes:chunks[i],mn:Array(1024).fill('instruction'),ops:[]})}};
  const analyze=makePinpointAnalyzer(app,region,null,()=>assert.fail('manual analysis'),{autoVerify:true,WorkerCtor:Worker});
  try {
    const m=await analyze(base+4092n,base+4108n);
    assert.equal(m.startRow,1023);
    assert.equal(sent.length,1);
    assert.equal(sent[0].transfer.length,1);
    assert.equal(sent[0].transfer[0].byteLength,0);
    const window=sent[0].data.rows.autoWindow;
    assert.deepEqual([...window.words],rows('load add store ret').map(r=>r.word));
    assert.equal(window.mn.length,4);
    assert.equal(window.ops.length,4);
    assert.deepEqual(chunks.map(c=>c.byteLength),[4096,4096]);
    assert.equal(findValueUpdates(m).length,1);
    const external=pack([fixture.ret[2]]);
    await analyze(base,base+4n,{rows:[{bytes:external,mn:'ret'}]});
    assert.equal(sent[1].transfer.length,0);
    assert.equal(external.byteLength,4);
    assert.throws(()=>verifyAutoRows(base+4092n,{...sent[0].data.rows,
      autoWindow:{...window,words:window.words.subarray(1)}},1024),{code:'AUTO_WASM_REQUIRED'});
  } finally {analyze.dispose();}
});

test('REG-VERIFY-REUSE automatic shortlist rescoring is limited to dirty rows unless a verifier can mutate inputs',async()=>{
  const {goalFromPreset}=await import('../js/goals.js');
  const {prepareRankContext,rankCandidates}=await import('../js/rank.js');
  const {runFieldPinpointCore}=await import('../js/pinpoint/rank-core.js');
  const {autoEvidence}=await import('../js/analysis/auto-fusion-wasm.js');
  const {evidence}=await import('../js/evidence.js');
  const goal=goalFromPreset('money',{autoWasm:true});
  rankCandidates({goal,sharedContext:prepareRankContext({autoWasm:true})});
  const cls={name:'Wallet',ivars:[{name:'coins',type:{kind:'int'},offset:4,size:4}],methods:[]};
  const fields={classCount:1,classes:new Map([[cls.name,cls]])};
  let rescored=0;
  const opts={goal,fields,autoWasm:true,evidenceTable:null,autoEvidence:{...autoEvidence,
    fuseBatch(list,...rest){rescored+=list.length;return autoEvidence.fuseBatch(list,...rest);}}};
  const original=await runFieldPinpointCore(opts);
  assert.ok(original.top);
  assert.equal(rescored,0);
  const changed=await runFieldPinpointCore({...opts,verifyDeepCandidate(c){
    c.evidence[0]=evidence('access-verified',1,{addr:base});
  }});
  assert.equal(changed.checked,1);
  assert.equal(rescored,1);
  assert.notEqual(original.top.fusion.logOdds,changed.top.fusion.logOdds);
});

test('REG-AUTO-IVAR-REUSE skips unchanged snapshots and rereads mutable metadata once', async () => {
  const {verifyFieldAccessesBatch}=await import('../js/pinpoint/verify-adapter.js');
  // ADRP and LDRSW load the offset at 0x30100. LDR then returns [self + offset].
  const candidates=[{addr:0x10100n,offset:40n,bytes:pack([0x90000108,0xb9810108,0xf8686800,0xd65f03c0])}];
  const va=0x30100n;
  let reads=0, offset=40;
  const fields={byOffsetVar:new Map([[va,{get offset(){reads++;return offset;}}]])};
  const ctx={fields,ivarOffsets:[],autoWasm:true};
  const verify=async(size,reused,verified)=>{
    const before=getWasmCallCount('auto_accessor'), seen=reads;
    const result=await verifyFieldAccessesBatch(candidates,ctx);
    assert.equal(result.ivarOffsetCount,size);
    assert.equal(result.verified,verified);
    assert.equal(reads-seen,fields.byOffsetVar.size);
    assert.equal(getWasmCallCount('auto_accessor')-before,reused?2:3);
  };
  await verify(1,false,true);
  await verify(1,true,true);
  offset=0;
  await verify(1,false,false);
  ctx.ivarOffsets.push({va:va+8n,offset:40});
  await verify(2,false,false);
  ctx.ivarOffsets[0].va=va;
  await verify(1,false,true);
  await verify(1,true,true);
  ctx.ivarOffsets.length=0;
  await verify(1,false,false);
  await verify(1,true,false);
  fields.byOffsetVar.clear();
  await verify(0,false,false);
});

test('REG-VERIFY-SPARSE only live columns and sorted updates cross the scratch boundary',()=>{
  const memory=getHexEngineExports().memory, slice=Uint32Array.prototype.slice;
  for (const [n,seq] of [[6000,'nop'],[161,'load add store cmp'],[9,'load add store arg getter']]) {
    const input=rows(seq);
    input.push(...Array(n-input.length-1).fill(rows('nop')[0]),...rows('ret'));
    let copied=0, model;
    try {
      Uint32Array.prototype.slice=function(...args) {
        const copy=slice.apply(this,args);
        if (this.buffer===memory.buffer) copied+=copy.length;
        return copy;
      };
      model=verifyAutoRows(base,input,1024).model;
    } finally { Uint32Array.prototype.slice=slice; }
    const updates=model._precomputedUpdates;
    const steps=updates.reduce((count,u)=>count+u.steps.length,0);
    assert.equal(copied,16+15*n+12*updates.length+3*steps);
    assert.ok(copied<16+23*n+19*updates.length+6*steps);
    if (seq==='nop') assert.deepEqual(updates,[]);
    else {
      assert.equal(updates[0].steps[0].imm,1n);
      assert.equal(fieldUse(model,4n).rmw.length,1);
    }
  }
});

test('REG-VERIFY-JOIN one candidate upload supplies behavior, ABI and fingerprint, including the ABI cap',async()=>{
  const {pinpointFunction}=await import('../js/pinpoint/location-function.js');
  const {goalFromPreset}=await import('../js/goals.js');
  const {autoEvidence}=await import('../js/analysis/auto-fusion-wasm.js');
  const goal=goalFromPreset('damage',{autoWasm:true});
  const ranked=[{addr:base,name:'takeDamage',reasons:[]}];
  for (const n of [5,4096,4097,6000]) {
    const input=[...rows('load subs csel store'),...Array(n-5).fill(rows('nop')[0]),...rows('ret')];
    const model=verifyAutoRows(base,input,1024).model;
    const bytes=model.rawBytes, opts={arch:'arm64',autoWasm:true};
    const behavior=classifyArm64Behavior(bytes,opts);
    const abi=inferArm64Abi(bytes,opts);
    const fingerprint=fingerprintArm64Func(bytes,opts);
    const before=getWasmCallCount('auto_verify_candidate');
    const set=Uint8Array.prototype.set;
    let uploads=0, result;
    try {
      Uint8Array.prototype.set=function(src,...args) {
        if (src===bytes) uploads++;
        return set.call(this,src,...args);
      };
      result=await pinpointFunction({goal,ranked,analyze:async()=>model,
        autoWasm:true,autoEvidence,shapeIndex:{byGoal:()=>[]}});
    } finally { Uint8Array.prototype.set=set; }
    assert.equal(result.checked,1);
    assert.equal(getWasmCallCount('auto_verify_candidate'),before+1);
    assert.deepEqual(result.top.wasmBehavior,behavior);
    assert.deepEqual(result.top.wasmAbi,abi);
    assert.equal(result.top.wasmAbi.truncated,n>4096);
    assert.deepEqual(result.top.wasmFingerprint,fingerprint);
    assert.equal(uploads,1);
  }
});

test('REG-VERIFY-JOIN candidate scanner workspace must fit exactly and cannot publish a partial packet',()=>{
  const ex=getHexEngineExports(), input=88, bytes=4*input+152;
  ex.hex_engine_scratch_reset();
  try {
    const ptr=ex.hex_engine_scratch_alloc(bytes+4);
    const data=new Uint32Array(ex.memory.buffer,ptr,bytes/4+1);
    data.fill(0x41514151);
    data[86]=fixture.ret[2];
    const before=data.slice();
    for (const [size,n,flags] of [[bytes-4,1,64],[bytes,0,64],[bytes,1,128]]) {
      assert.notEqual(ex.hex_auto_verify_candidate(ptr,size,n,flags,0,input),0);
      assert.deepEqual(data,before);
    }
    assert.equal(ex.hex_auto_verify_candidate(ptr,bytes,1,64,0,input),0);
    assert.equal(data[16],ex.hex_fingerprint_simhash_version());
    assert.equal(data[17],152);
    assert.equal(data[input+6],1);
    assert.equal(data[input+8],0x32494241);
    assert.equal(data[input+24],1);
    assert.equal(data.at(-1),0x41514151);
    data.set(before);
    assert.equal(ex.hex_auto_verify_candidate(ptr,bytes-4,1,0,0,input),0);
    assert.equal(data[17],0);
  } finally { ex.hex_engine_scratch_reset(); }
  const model=verifyAutoRows(base,rows('ret'),1024).model;
  const verify=m=>wasmVerifyCandidate(m,{evidence:[]},{},{},true);
  assert.throws(()=>verify({...model,rawBytes:new Uint8Array(3)}),{code:'AUTO_WASM_REQUIRED'});
  const prior=globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE='js';
    assert.throws(()=>verify(model),{code:'AUTO_WASM_REQUIRED',domain:'auto_verify_candidate'});
  } finally {
    if (prior===undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE=prior;
  }
});

test('REG-VERIFY-COLUMNS native projection keeps ordered operands, writeback and sorted field evidence',()=>{
  const words=[0x8b090129,0xa9bf7bfd,0xa8c17bfd,0x1e212800,0xb900001f,0x3d8003e0,0x3d8003ff];
  const expected=[
    [['x9'],['x9']], // add x9, x9, x9
    [['x29','x30','sp'],['sp']], // stp x29, x30, [sp, #-16]!
    [['sp'],['x29','x30','sp']], // ldp x29, x30, [sp], #16
    [['v0','v1'],['v0']], // fadd s0, s0, s1
    [['x0'],[]], // str wzr, [x0]
    [['v0','sp'],[]], // str q0, [sp]
    [['v31','sp'],[]], // str q31, [sp]
  ];
  const ex=getHexEngineExports();
  for(const n of [16,160,161,6000]) {
    const input=[...words.map(word=>({word})),...rows('arg load subImm store getter ret')];
    input.push(...Array(n-input.length).fill(rows('nop')[0]));
    const start=(n+1)&~1, size=4*(start+16+62*n+6*n*(n>160?24:48))+(n>160?0:3*1024*1024);
    ex.hex_engine_scratch_reset();
    let fields, masks;
    try {
      const ptr=ex.hex_engine_scratch_alloc(size+4), data=new Uint32Array(ex.memory.buffer,ptr,size/4+1);
      data.fill(0xfee1dead);
      data.set(input.map(t=>t.word));
      assert.equal(ex.hex_auto_verify(ptr,size,n,base,0),0);
      const old=data.slice(start);
      assert.equal(old[14],1);
      const count=old[0], steps=old[1];
      masks=Uint32Array.from(input,(_,i)=>old[16+22*i+21]);
      fields=new Uint32Array(4*(n+count));
      for(let i=0;i<n;i++){
        const p=16+22*i;
        fields.set([old[p],old[p+1],old[p+8],old[p+19]],4*i);
      }
      for(let i=0;i<count;i++){
        const p=16+22*n+18*old[16+58*n+i];
        fields.set([old[p],old[p+1],old[p+15],old[p+4]],4*(n+i));
      }
      assert.notEqual(ex.hex_auto_verify(ptr,size,0,base,0x80000000),0);
      assert.notEqual(ex.hex_auto_verify(ptr,size,n,base,0x80002001),0);
      if (n>160) assert.notEqual(ex.hex_auto_verify(ptr,size-4,n,base,0x80000000),0);
      assert.notEqual(ex.hex_auto_verify(ptr,size,n,base,0xc0000000),0);
      assert.equal(ex.hex_auto_verify(ptr,size,n,base,0x80000000),0);
      assert.equal(data.at(-1),0xfee1dead);
      assert.equal(data[start+14],2);
      assert.equal(data[start+15],15*n+12*count+3*steps);
      const p=start+16+60*n+3*steps;
      assert.equal(data[p+9],0xffffff09); // x9 once, trailing absent registers
      assert.equal(data[p+2*10+8],0x1f1f1e1d); // x29, x30, sp writeback and base
      assert.equal(data[p+4*10+9],0xffffff00); // x0 only, ZR never read
    } finally {ex.hex_engine_scratch_reset();}
    const model=structuredClone(verifyAutoRows(base,input,1024).model);
    assert.deepEqual(model.instructions.slice(0,words.length).map(t=>[t.reads,t.writes]),expected);
    assert.deepEqual(model._autoFields,fields);
    assert.deepEqual(model._autoMasks,masks);
    assert.equal(fieldUse(model,4n).rmw[0].steps[0].op,'sub');
  }
});

test('REG-VERIFY-COLUMNS helper names retain sorted address identity across native pages',()=>{
  const input=[{word:0xaa0203e1},{word:0x91012000},{word:0x140003fe}];
  const target=base+4096n;
  const names=new Map([[target,' imp._objc_storeStrong$stub ']]);
  for (let i=4095;i>=0;--i) names.set(target-1n-BigInt(i),'other');
  input.symbols={names};
  const verify=()=>verifyAutoRows(base,input,1024).model;
  const before=getWasmCallCount('auto_helper_ids');
  const m=verify();
  assert.equal(getWasmCallCount('auto_helper_ids'),before+2);
  assert.equal(findValueUpdates(m)[0].helper,names.get(target));
  assert.equal(m.rawBytes.buffer.byteLength,12);
  names.set(target,' '.repeat(3)+'_objc_storeStrong'+'$stub'.repeat(30));
  assert.deepEqual(findValueUpdates(verify()),[]);
  names.set(target,'Ŀbjc_storeStrong');
  assert.deepEqual(findValueUpdates(verify()),[]);
  names.set(String(target),'_objc_storeStrong');
  assert.throws(verify,{code:'AUTO_WASM_REQUIRED'});
});

test('REG-VERIFY-COLUMNS never decodes an old layout after a successful native call',async t=>{
  const {resetHexEngineForTest}=await import('../js/core/hex-engine-wasm.js');
  const Native=WebAssembly.Instance;
  resetHexEngineForTest();
  t.after(resetHexEngineForTest);
  let calls=0;
  try {
    WebAssembly.Instance=function(module,imports) {
      const ex=new Native(module,imports).exports;
      return {exports:{...ex,hex_auto_verify(ptr,bytes,n,addr,names) {
        ++calls;
        return ex.hex_auto_verify(ptr,bytes,n,addr,names&0x7fffffff);
      }}};
    };
    assert.ok(getHexEngineExports());
  } finally { WebAssembly.Instance=Native; }
  assert.throws(()=>verifyAutoRows(base,rows('ret'),32),{code:'AUTO_WASM_REQUIRED'});
  assert.equal(calls,1);
});

test('field verifier and Pinpoint use one fallback shape with independent result objects', async () => {
  const { makeFailClosedResult } = await import('../js/pinpoint/verify-adapter.js');
  const { makeUnavailableFieldVerifyResult } = await import('../js/analysis/wasm-suite.js');
  assert.equal(makeFailClosedResult, makeUnavailableFieldVerifyResult);
  const first = makeFailClosedResult();
  assert.equal(first.reason, 'wasm-unavailable');
  first.verified = true;
  assert.equal(makeFailClosedResult().verified, false);
  assert.equal(makeFailClosedResult('cancelled').reason, 'cancelled');
});

test('#10244 LDADD is one field site with both a read and a write', async () => {
  const m = ensureAutoModel({rawBytes:pack([0xb8210002,0xd65f03c0])}, base);
  const use = fieldUse(m, 0n);
  assert.deepEqual([use.loads, use.stores, use.self], [1, 1, true]);
  assert.deepEqual(use.sites.map(s => [s.row, s.kind]), [[0, 'rmw']]);
  assert.equal(verifyAccessor(m,{offset:0n}).setter, true);
});

test('#10244 CASP invalidates both outputs including X3 as a self alias', () => {
  // MOV X3,X0 / CASP X2,X3,X4,X5,[X6] / STR W7,[X3,#8] / RET
  for (const [insn, count] of [[0xd503201f,1], [0x48227cc4,0]]) {
    const m = ensureAutoModel({rawBytes:pack([0xaa0003e3,insn,0xb9000867,0xd65f03c0])}, base);
    assert.equal(fieldUse(m,8n).stores,count);
    assert.equal(fieldUse(m,8n,{selfOnly:false}).stores,1);
  }
});

test('#10244 post-store compare must reference the updated register', () => {
  for (const [cmp, clamped] of [[0x7100011f,true], [0x7100013f,false]]) {
    const bytes = pack([0xb9400808,0x51000508,0xb9000808,cmp,0xd65f03c0]);
    const result = scanArm64RmwFields(bytes, {engine:'wasm', exports:getHexEngineExports()});
    assert.equal(result.engine, 'wasm');
    assert.deepEqual(result.hits.map(h => h.clamped), [clamped]);
  }
});
