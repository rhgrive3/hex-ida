import test from 'node:test';
import assert from 'node:assert/strict';
import { EVIDENCE, FAMILY, EVIDENCE_TABLE_V2_SCHEMA, loadEvidenceTableV2, evidence, adapterEvidence, manualEvidence } from '../js/evidence.js';
import { autoEvidence } from '../js/analysis/auto-fusion-wasm.js';
import { byRecallLane } from '../js/pinpoint/rank-core.js';

function close(actual, expected, path = '') {
  if (Object.is(actual, expected)) return;
  if (typeof expected === 'number') {
    assert.ok(Number.isFinite(expected) && Number.isFinite(actual) &&
      Math.abs(actual-expected) <= 1e-12 * Math.max(1, Math.abs(expected)), path+' '+actual+' vs '+expected);
    return;
  }
  if (!expected || typeof expected !== 'object') return assert.equal(actual, expected, path);
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), path);
  for (const key of Object.keys(expected)) close(actual[key], expected[key], path+'.'+key);
}

test('all registered codes, source pooling, negative evidence, calibration and verdicts', () => {
  const codes = Object.keys(EVIDENCE);
  let seed = 57;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const row = (i) => evidence(codes[i%codes.length], (random()%11)/10,
    { sourceKey: random()%2 ? '' : 'key'+random()%5 }, random()%4 ? undefined : 0.2);
  for (let i = 0; i < 1000; ++i) {
    const opts = { candidates: random()%30000, absent: random()%80,
      allowTrustedTwoGroup: true, hasUnverifiedNameRival: i%8 === 1,
      maxVerdict: i%3 ? undefined : 'likely',
      calibration: i%5 ? undefined : [{score:0,observed:0.02},{score:0.7,observed:0.6},{score:1,observed:0.9}] };
    const items = [row(i),...Array.from({length:random()%25}, () => row(random()))];
    if (i%3 === 0) items.push(adapterEvidence('semantic-ir-proof', 1, null, 999));
    const input = [items, items.slice(0, 4)];
    const evaluate = (engine) => {
      const list = input.map(x => ({ fusion: engine.fuse(x, opts) }));
      const decision = engine.decide(list, opts);
      return { decision, why: engine.explain(list[0].fusion), stars: engine.stars(list[0].fusion,decision.verdict) };
    };
    close(evaluate(autoEvidence),evaluate(manualEvidence),String(i));
  }
});

test('field order uses recall lane, raw odds, spelling, C++ and UTF-16 keys', () => {
  const items = Array.from({length:12000}, (_,i) => ({
    key: ['a','aa','対象','\u{1F350}'][i%4], source: i%7 ? 'cxx' : 'objc',
    askedBySpelling: i%3===0, askedByIvarSpelling: i%5===0, recallLane:i%9===0,
    fusion:{logOdds: i%2, rawLogOdds:i%3}, id:i,
  }));
  assert.deepEqual(autoEvidence.order(items.slice(),true), items.slice().sort(byRecallLane));
});

test('a caller cannot override the evidence registry or serialize a forged observation', () => {
  assert.throws(() => autoEvidence.fuse([{code:'access-verified'}]), /raw-evidence-item-rejected/);
  const item = evidence('field-name-asked', 1);
  item.kind = 'verified'; item.lr = 1e10;
  assert.equal(autoEvidence.fuse([item]).verified, 0);
  item.code = 'access-verified';
  assert.throws(() => autoEvidence.fuse([item]), /evidence-code-mutated/);
});

import { buildFieldEvidence } from '../js/pinpoint/evidence-build.js';
import { goalFromPreset, bindAutoGoal, typeFits } from '../js/goals.js';
import { rankAndDecideFieldCandidates } from '../js/pinpoint/rank-core.js';

test('preset field evidence survives batch boundaries and rejects incomplete access proofs', () => {
  const goal=goalFromPreset('money'), manual=goalFromPreset('money');
  const hits=[null,{term:'coins',score:0.2},{term:'coins',score:0.7},{term:'coins',score:1,exact:true}];
  const types=['int','object','bool','class','array','pointer','unknown','double','union'];
  const rows=Array.from({length:4200},(_,i)=>{
    const type={kind:types[i%types.length],bytes:4};
    const proof={accessProven:true,proofId:'p',offset:i%17,stores:i%2,loads:0,
      provenance:{producer:i%13?'index':'',language:'objc'}};
    return {cls:{name:'Wallet'},iv:{name:'_coins',type,size:i%10,anonymous:i%11===0,
      conflict:i%13===0,property:{name:'coins',type}},ctx:{categoryHit:i%3===0,category:'store',
      siblings:i%7,selectors:i%4,strings:i%3,vendorConflict:i%5===0,nameHit:hits[i%4]},
      accessors:{getter:i%2?{sel:'coins'}:null,setter:i%5?null:{sel:'setCoins:'}},
      proof,nameHit:hits[i%4],propHit:hits[(i>>2)%4],fit:typeFits(manual,type)};
  });
  assert.throws(()=>autoEvidence.fieldEvidence(rows,goal,{}),{code:'AUTO_WASM_REQUIRED'});
  bindAutoGoal(goal,{type:t=>typeFits(manual,t)});
  for (const opts of [{pointerBytes:4},{legacySizeFits:true}]) {
    const actual=autoEvidence.fieldEvidence(rows,goal,opts);
    for (const [i,r] of rows.entries()) {
      const {verified,...details}=actual[i];
      assert.deepEqual(details,buildFieldEvidence(r,manual,opts));
      assert.equal(verified,details.evidence.some(e=>e.code==='access-proven'));
    }
    // Varying name strength and incomplete proof rows must
    // survive the small-query permutation with the original detail indices.
    const sample=rows.slice(0,120);
    const fuseOpts={candidates:500,calibration:[{score:0,observed:0.1},{score:1,observed:0.8}]};
    const expected=sample.map((row,i)=>({row,builtEv:actual[i],evidence:actual[i].evidence}));
    autoEvidence.fuseBatch(expected,fuseOpts);
    autoEvidence.order(expected,true);
    const ranked=autoEvidence.rankFields(sample,goal,opts,fuseOpts,120);
    assert.equal(ranked.length,sample.length);
    for (const [i,{row,builtEv,fusion}] of ranked.entries()) {
      assert.equal(row,expected[i].row);
      assert.deepEqual(builtEv,expected[i].builtEv);
      assert.deepEqual(fusion,expected[i].fusion);
      assert.deepEqual(autoEvidence.explain(fusion),autoEvidence.explain(expected[i].fusion));
    }
  }
});

test('field prior, rival margin, budget, and unresolved candidates match the independent ranking oracle', () => {
  for (let k=0;k<128;k++) {
    const candidates=Array.from({length:1+k%11},(_,i)=>({
      key:String(i),recallLane:i%3===1,askedByName:k%4===0,source:'objc',offset:i,
      physicalOffsetKnown:k%8!==3,context:{peripheralPurposeScope:k%9===4},
      evidence:[evidence('field-name-exact',1-i/20),evidence('type-numeric',1),
        ...((i+k)%3 ? [evidence('access-proven',1)] : [])],
    }));
    const opts={budgetExhausted:k%2===0,unverifiedContenderCount:k%3};
    const evaluate=autoWasm=>rankAndDecideFieldCandidates(candidates.map(c=>({...c})),100,{...opts,autoWasm,autoEvidence});
    close(evaluate(true),evaluate(false),String(k));
  }
});

test('unverified rivals limit confidence, exact 64-bit addresses collapse once',()=>{
  const candidates=[0x20000000000001n,0x20000000000000n,0x20000000000001n,null,null].map((addr,i)=>({
    addr,verified:!i,fusion:{logOdds:6,rawLogOdds:6,verified:+!i,probability:0.999},
  }));
  const result={top:candidates[0],verdict:'confirmed',missing:[],margin:2};
  const out=autoEvidence.finishFunctions(candidates,result,true,true);
  assert.deepEqual(out.candidates,[candidates[0],candidates[1],candidates[3],candidates[4]]);
  assert.equal(out.tiedVerified,1);
  assert.equal(out.result.verdict,'likely');
  assert.deepEqual(out.result.missing,['unverified-contender','verification-budget']);
});

import { groupSites } from '../js/pinpoint/location-function.js';
import { FieldIndex } from '../js/fields.js';

test('location identity distinguishes overlapping owners and exact 64-bit addresses',()=>{
  const {gather,merge}=autoEvidence.location;
  const cand={addr:1n,strings:['coins']};
  const update=(base,disp,stack=false,self=true)=>({kind:'read-modify-write',
    location:{base,disp,size:4,stack,key:'k',self},steps:[{op:'add'}],store:{address:1n}});
  const models=['A','B'].map(ownerClass=>({cand,ownerClass,model:{_precomputedEngine:'wasm-arm64',
    _autoVisible:[update('x1',8n),update('x2',8n),update('sp',8n,true),update('x1',8n)],
    _autoScoped:[{value:42}]}}));
  const list=gather(models,[{offset:8,decreases:1,increases:0,sites:[]}]);
  assert.equal(list.length,5);
  const combined=merge(list,{},{});
  assert.deepEqual(combined.map(e=>e.identity),['A','B',null]);
  assert.equal(combined[0].updates.length,3);
  assert.equal(combined[0].functions.length,1);
  assert.equal(combined[0].goalStringRefs,1);
  assert.equal(combined[0].compares.length,2);
  assert.equal(combined[2].updates.length,0);
  // REG-LOCATION-OBJECT: a method's class does not own what its arguments point to.
  for (const m of models) m.model._autoVisible=[update('x1',8n,false,false)];
  assert.deepEqual(gather(models,[]).map(e=>[e.className,e.identity]),[[null,null]]);
});

test('site priority, independent stores, cyclic class metadata and 40-function bound',()=>{
  const program={functionStartOf:addr=>addr&~3n};
  const fields={
    ownerOf:addr=>({className:['A','B','C'][Number(addr%3n)]}),
    classInfo:name=>({name,superName:name==='C'?null:name==='A'?'B':'A'}),
  };
  const sites=Array.from({length:1100},(_,i)=>({addr:(1n<<60n)+BigInt((i*7)%197),
    kind:i%4?'store':'load',size:i%2?8:4}));
  const loc=autoEvidence.location;
  assert.deepEqual(loc.groupSites(sites,program,fields,'A'),groupSites(sites,program,fields,'A'));
  assert.deepEqual(loc.accessWidths(sites,12),sites.filter(s=>s.size===8));
  assert.deepEqual(loc.accessWidths(sites,0),sites);
});

test('offset variables, interior fields, inheritance, shared IMP and self provenance',()=>{
  const fields=new FieldIndex(null);
  const field={offset:8,size:8,name:'_coins',type:{kind:'int'}};
  const parent={name:'Parent',firstOwnOffset:8,byOffset:new Map([[8,field]]),sizedIvars:[field]};
  const child={name:'Child',superName:'Parent',firstOwnOffset:16,byOffset:new Map(),sizedIvars:[]};
  fields.classes.set('Child',child);
  fields.classes.set('Parent',parent);
  fields.byOffsetVar.set('456',{field,className:'Parent'});
  fields.methodOwner.set('345',[{className:'Child'},{className:'Parent'}]);
  const loc=autoEvidence.location;
  assert.deepEqual(loc.ownerOf(fields,345n),fields.ownerOf(345n));
  const updates=[];
  for (const self of [true,false,undefined]) for (const disp of [8n,9n,16n,123n]) {
    for (const base of ['x0','x11','x19']) for (const indexAddr of [null,456n]) {
      updates.push({location:{disp,base,indexAddr,self}});
    }
  }
  loc.resolveAccesses(fields,'Child',updates);
  for (const {location,field:found} of updates) assert.deepEqual(found,fields.resolveAccess(location,'Child'));
});

test('automatic proof source selection rejects invalid overrides and incomplete C++ provenance', () => {
  const goal=goalFromPreset('money'), manual=goalFromPreset('money');
  bindAutoGoal(goal,{type:t=>typeFits(manual,t)});
  const cache={accessProven:true,proofId:' p ',provenance:{producer:'compiler',language:'swift'}};
  const receiver={snapshotId:'s',digest:' r ',functionId:'f'};
  const member={accessProven:true,digest:' m '};
  const type={kind:'int',bytes:4};
  const row={cls:{name:'Wallet'},source:'cxx',cxx:true,nameHit:{term:'coins',score:1,exact:true},
    ctx:{vendorConflict:true,vendor:{confidence:'high'}},accessors:{getter:null,setter:null},fit:typeFits(manual,type)};
  const iv={name:'_coins',type,size:4,offset:12n,readCount:2,writeCount:3,provenance:[{receiver,member}]};
  const rows=[
    {},{anonymous:true},{conflict:true},{offset:-1},{offset:null},
    {provenance:[{receiver,member:{...member,digest:' '}}]},
    {precomputedProof:cache},{precomputedProof:{}},{precomputedProof:{...cache,loads:-1,stores:0}},
    {precomputedProof:{...cache,offset:'8',loads:0.5,stores:2}},
    {precomputedProof:{...cache,offset:2**53}},{precomputedProof:{...cache,proofId:'  '}},
  ].map(delta=>({...row,iv:{...iv,...delta}}));
  for (const proof of [false,cache,{...cache,loads:1,offset:8}]) {
    rows.push({...row,proof,iv:{...iv,precomputedProof:cache}});
  }
  for (const opts of [{},{legacyAccessVerified:true}]) {
    const actual=autoEvidence.fieldEvidence(rows,goal,opts);
    for (const [i,r] of rows.entries()) {
      const {verified,...details}=actual[i];
      assert.deepEqual(details,buildFieldEvidence(r,manual,opts),String(i));
      assert.equal(verified,details.evidence.some(e=>['access-proven','access-verified'].includes(e.code)));
    }
    const fuseOpts={candidates:100};
    for (const {row,builtEv,fusion} of autoEvidence.rankFields(rows,goal,opts,fuseOpts,400)) {
      assert.deepEqual(builtEv,actual[rows.indexOf(row)]);
      assert.deepEqual(fusion,autoEvidence.fuse(builtEv.evidence,fuseOpts));
    }
  }
});

test('empty decision, explicit LR and valid caller caps override table values', () => {
  close(autoEvidence.decide([]),manualEvidence.decide([]));
  const code='field-name-exact', info=EVIDENCE[code];
  const evidenceTable=loadEvidenceTableV2({
    schemaVersion:EVIDENCE_TABLE_V2_SCHEMA,corpusSha256:'a'.repeat(64),tableSha256:'b'.repeat(64),
    lrTable:{[code]:{...info,lr:1200,id:!!info.id}},
    familyCaps:Object.fromEntries(Object.values(FAMILY).map(f=>[f,10])),
    calibrationCurve:[{score:0,observed:0},{score:1,observed:1}],
  });
  for (const lr of [undefined,2]) for (const cap of [1.5,'2',-1,Infinity,undefined]) {
    const opts={evidenceTable,familyCaps:{[info.family]:cap}};
    const items=[evidence(code,1,null,lr)];
    close(autoEvidence.fuse(items,opts),manualEvidence.fuse(items,opts));
  }
});

test('field resolution preserves order across access and class-layout transfer limits', () => {
  const loc=autoEvidence.location, fields=new FieldIndex(null);
  const variable={offset:4,size:4,name:'_indirect',type:{kind:'int'}};
  fields.byOffsetVar.set('123',{field:variable,className:'Base'});
  const many=Array.from({length:6000},(_,i)=>({
    location:{base:'x0',disp:BigInt(i*4),indexAddr:i%1024===0?123n:null,self:true},
  }));
  loc.resolveAccesses(null,null,many);
  assert.ok(many.every(u=>u.field===null));
  loc.resolveAccesses(fields,null,many);
  for (const [i,u] of many.entries()) assert.equal(u.field?.name,i%1024===0?'_indirect':undefined);

  const child={name:'Child',superName:'Base',firstOwnOffset:32,byOffset:new Map(),sizedIvars:[]};
  const parent={name:'Base',firstOwnOffset:4,byOffset:new Map(),sizedIvars:[]};
  for (let i=0;i<65534;++i) child.byOffset.set(32+4*i,{name:'field'+i,size:4,offset:32+4*i});
  parent.byOffset.set(4,variable);
  parent.byOffset.set(30_000_000,{name:'hidden',offset:30_000_000,size:4});
  parent.byOffset.set(32,{name:'shadowed',offset:32,size:4});
  parent.sizedIvars.push(variable);
  fields.classes.set('Base',parent);
  fields.classes.set('Child',child);
  const updates=[4n,5n,32n,30_000_000n,BigInt(32+4*65533)].map(disp=>({location:{base:'x0',disp,self:true}}));
  loc.resolveAccesses(fields,'Child',updates);
  assert.deepEqual(updates.map(u=>u.field?.name),['_indirect','_indirect','field0',undefined,'field65533']);
  assert.equal(updates[1].field.exact,false);
});

import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

test('REG-AUTO-FUSION-BATCH: independent candidate priors, source keys, calibration and details survive packet boundaries', () => {
  const rows = Array.from({length: 615}, (_, i) => ({
    key: 'field' + i, source:'objc', offset:i, physicalOffsetKnown:true,
    evidence:Array.from({length:i%7}, (_, k) =>
      evidence(k%3 ? 'type-numeric' : 'field-name-exact', (i%5+1)/5, {sourceKey:'shared', i, k})),
  }));
  const opts = { maxCandidates:615, calibration:[{score:0,observed:0.01},{score:1,observed:0.9}] };
  const rank = autoWasm => rankAndDecideFieldCandidates(rows.map(r => ({...r})), 900, {...opts,autoWasm,autoEvidence});
  const before = getWasmCallCount('auto_fusion');
  const result = rank(true);
  close(result,rank(false));
  const calls = getWasmCallCount('auto_fusion')-before;
  assert.ok(calls>0 && calls<=8, '615 candidates should fit three packets plus prior, order, plan and decision, got '+calls);
  assert.throws(() => autoEvidence.fuseBatch([{evidence:Array(1025).fill(rows[1].evidence[0])}]), {code:'AUTO_WASM_REQUIRED'});
  assert.throws(() => autoEvidence.fuseBatch([{evidence:rows[1].evidence},{evidence:[{code:'access-proven'}]}]), /raw-evidence-item-rejected/);
  const previous = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.throws(() => rank(true), {code:'AUTO_WASM_REQUIRED'});
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = previous;
  }
});

test('REG-AUTO-FUSION-BATCH: reject truncated, fractional, oversized and trailing records', () => {
  const ex=getHexEngineExports(), size=104*8;
  const p=ex.hex_engine_scratch_alloc(size);
  try {
    const rows=new Float64Array(ex.memory.buffer,p,104);
    for (const [n,m,count] of [[1,0,2],[0,0.5,2],[0,8193,1],[1025,0,1],[0,0,1],[0,0,3],[NaN,0,2]]) {
      rows.fill(0);
      rows.set([n,m],50);
      assert.notEqual(ex.hex_auto_fusion(p,size,16,count,0),0);
    }
    rows.fill(0);
    assert.equal(ex.hex_auto_fusion(p,size,16,2,0),0);
    assert.equal(rows[0],rows[52]);
  } finally {
    ex.hex_engine_scratch_reset();
  }
});

test('REG-AUTO-SITE-KEYS batches full-width function identities and ambiguous method owners',()=>{
  const fields=new FieldIndex(null);
  const base=0xffffffff00000000n;
  const sites=Array.from({length:80},(_,i)=>({addr:(i%2?base:0n)+BigInt(i>>1)*4n,kind:i%3?'store':'load'}));
  for(const {addr} of sites) {
    fields.methodOwner.set(String(addr),addr%8n?[{className:'Other'},{className:'Box'}]:[{className:'Box'}]);
  }
  fields.classes.set('Box',{name:'Box'});
  sites.push(sites[0],sites[1]);
  const program={functionStartOf:addr=>addr===4n?null:addr};
  const before=getWasmCallCount('auto_fusion');
  const actual=autoEvidence.location.groupSites(sites,program,fields,'Box');
  assert.deepEqual(actual,groupSites(sites,program,fields,'Box'));
  assert.equal(getWasmCallCount('auto_fusion'),before+2);
  assert.deepEqual(autoEvidence.location.ownersFor(fields,sites),sites.map(s=>fields.ownerOf(s.addr)));
});

test('REG-AUTO-FIELD-DECISION uses the strongest rival and all verification gates in one native call',()=>{
  const candidates=[1,0.2,0.95].map((strength,i)=>({
    key:String(i),recallLane:i===2,source:'objc',offset:i,physicalOffsetKnown:i!==0,
    evidence:[evidence('field-name-exact',strength),evidence('type-numeric',1)],
  }));
  const opts={budgetExhausted:true,unverifiedContenderCount:1};
  const rank=autoWasm=>rankAndDecideFieldCandidates(candidates.map(c=>({...c})),100,{...opts,autoWasm,autoEvidence});
  const expected=rank(false);
  const before=getWasmCallCount('auto_fusion');
  const result=rank(true);
  close(result,expected);
  assert.equal(result.runnerUp.key,'2');
  assert.ok(result.missing.includes('no-physical-offset'));
  assert.ok(result.missing.includes('verification-budget'));
  assert.equal(getWasmCallCount('auto_fusion')-before,4,'prior, fusion, order, combined plan and decision');
  const ex=getHexEngineExports(), bytes=8*(52+13), p=ex.hex_engine_scratch_alloc(bytes);
  try {
    const d=new Float64Array(ex.memory.buffer,p,bytes/8);
    d.fill(0);
    for (const [slot,value] of [[6,256],[8,0.5],[9,4]]) {
      d[slot]=value;
      assert.notEqual(ex.hex_auto_fusion(p,bytes,20,1,0),0);
      d[slot]=0;
    }
    assert.notEqual(ex.hex_auto_fusion(p,bytes-8,20,1,0),0);
    assert.equal(ex.hex_auto_fusion(p,bytes,20,1,0),0);
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-VERIFY-COMPACT: bounds, dirty scratch and packet-local evidence identities',()=>{
  const ex=getHexEngineExports(), capacity=2*(52+22);
  const p=ex.hex_engine_scratch_alloc(capacity*8);
  try {
    const block=new Float64Array(ex.memory.buffer,p,capacity);
    const run=(input,rows=1)=>{
      const words=2*52+rows*22;
      block.fill(NaN);
      block.set(input,words-input.length);
      return ex.hex_auto_fusion(p,words*8,21,2,input.length);
    };
    const record=(code,source,correlation)=>[1,0,4,0,0.1, code,0,1,3,source,correlation,4,1,50,NaN,NaN,NaN];
    const empty=[0,0,4,0,0.2], one=record(2,1,0);
    assert.notEqual(run([...empty,...one.slice(0,-1)]),0);
    assert.notEqual(run([...empty,...one,0]),0);
    assert.notEqual(run([...one,...one]),0);
    for(const [idx,value] of [[0,0.5],[1,8193],[8,32],[9,65536],[10,-1]]) {
      const corrupt=one.slice(); corrupt[idx]=value;
      assert.notEqual(run([...empty,...corrupt]),0);
    }
    assert.equal(run([...empty,...one]),0);
    assert.equal(block[0],0.2);
    assert.equal(block[52],0.1);
    assert.equal(block[52+5],1);
    assert.equal(block[52+8],1);
    // #10185: two rows across both candidates allow source and correlation IDs up to 2.
    // Code 3 is valid because codes come from a separate dictionary.
    const pair=(source,correlation)=>run([...record(2,1,1),...record(3,source,correlation)],2);
    assert.equal(pair(2,2),0);
    assert.notEqual(pair(3,2),0);
    assert.notEqual(pair(2,3),0);
  } finally { ex.hex_engine_scratch_reset(); }
  const rows=Array.from({length:256},(_,i)=>({evidence:[
    evidence('field-name-exact',1,{sourceKey:'unique'+i}),
    evidence('type-numeric',1,{sourceKey:'unique'+i}),
    evidence('type-declared',1,{sourceKey:'shared'}),
  ]}));
  autoEvidence.fuseBatch(rows);
  for (const row of rows) close(row.fusion,manualEvidence.fuse(row.evidence));
});

test('REG-VERIFY-SITES: native grouping publishes only first addresses and rejects corrupt group references',()=>{
  const sites=[1n,2n,1n,3n,2n,4n].map((addr,i)=>({addr,kind:i%2?'load':'store'}));
  const program={functionStartOf:addr=>addr%2n};
  const fields={ownersOf:()=>[],ownerOf:()=>null};
  assert.deepEqual(autoEvidence.location.groupSites(sites,program,fields,'X'),groupSites(sites,program,fields,'X'));
  const ex=getHexEngineExports(), words=52+14*2, p=ex.hex_engine_scratch_alloc(words*8);
  try {
    const view=new Float64Array(ex.memory.buffer,p,words);
    const keys=[0,0,1,0,0,2,0, 0,0,1,0,0,3,1];
    view.fill(NaN);
    view.set(keys,words-keys.length);
    assert.equal(ex.hex_auto_fusion(p,words*8,22,2,0),0);
    assert.equal(view[0],1);
    assert.deepEqual([...view.slice(52,59)],[0,0,0,0,1,1,0]);
    for (const id of [0.5,-1,2,NaN,0]) {
      view.fill(NaN);
      view.set([0,0,0,0,0,0,id,1,1,0,0],words-11);
      assert.equal(ex.hex_auto_fusion(p,words*8,23,2,0)===0,id===0);
    }
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-AUTO-PRESET-FUSION: one global shortlist across packets preserves factory evidence, attribution and calibration', () => {
  const goal=goalFromPreset('money');
  bindAutoGoal(goal,{type:t=>t.fit});
  const type={kind:'int',fit:'fit'}, hit={term:'coins',score:1,exact:true};
  const rows=Array.from({length:2051},(_,i)=>({
    key:i===2050 ? 'A' : '対象'+i, source:'cxx',cxx:true,cls:{name:'Wallet'},
    iv:{name:'_coins',type,size:4,offset:i,anonymous:i===0,property:{name:'coins',type}},
    nameHit:hit,propHit:hit,fit:'fit',accessors:{getter:{sel:'coins'},setter:{sel:'setCoins:'}},
    proof:{proofId:' p ',accessProven:true,loads:1,offset:i,provenance:{producer:'index',language:'cxx'}},
    ctx:{categoryHit:true,category:'store',nameHit:hit,siblings:3,selectors:1,strings:1,
      vendorConflict:true,vendor:{confidence:'high'}},
  }));
  const evidenceTable=loadEvidenceTableV2({
    schemaVersion:EVIDENCE_TABLE_V2_SCHEMA,corpusSha256:'a'.repeat(64),tableSha256:'b'.repeat(64),
    lrTable:{'field-name-exact':{...EVIDENCE['field-name-exact'],lr:140}},
    familyCaps:Object.fromEntries(Object.values(FAMILY).map(f=>[f,1000])),
    calibrationCurve:[{score:0,observed:0.1},{score:1,observed:0.8}],
  });
  const opts={pointerBytes:4};
  const prior=autoEvidence.fieldPrior(rows,4000,true);
  assert.equal(prior,3999);
  const fuseOpts={candidates:prior,evidenceTable,familyCaps:{name:123}};
  const before=getWasmCallCount('auto_fusion');
  const result=autoEvidence.rankFields(rows,goal,opts,fuseOpts,4);
  assert.equal(getWasmCallCount('auto_fusion')-before,4,'two packets, global order, detailed shortlist');
  assert.equal(result[0].row,rows.at(-1));
  assert.equal(result[0].builtEv.evidence.length,13);
  const expected=autoEvidence.fieldEvidence(rows,goal,opts).map((builtEv,i)=>({
    builtEv,key:rows[i].key,source:rows[i].source,evidence:builtEv.evidence,
  }));
  autoEvidence.fuseBatch(expected,fuseOpts);
  autoEvidence.order(expected,true);
  assert.equal(result.length,4);
  for (const [i,{row,builtEv,fusion}] of result.entries()) {
    assert.equal(row.key,expected[i].key);
    assert.deepEqual(builtEv,expected[i].builtEv);
    assert.deepEqual(fusion,expected[i].fusion);
    assert.deepEqual(autoEvidence.explain(fusion),autoEvidence.explain(expected[i].fusion));
    assert.deepEqual(autoEvidence.fuse(builtEv.evidence,fuseOpts),fusion);
    for (const item of [...fusion.items,...autoEvidence.explain(fusion)]) {
      assert.ok(builtEv.evidence.some(e=>e.code===item.code && e.detail===item.detail));
    }
  }
  const conflict={...rows[0],nameHit:null,propHit:null,fit:'conflict',
    iv:{...rows[0].iv,property:{name:'coins',type:{fit:'conflict'}}}};
  const [duplicate]=autoEvidence.rankFields([conflict],goal,opts,fuseOpts,1);
  const reason=autoEvidence.explain(duplicate.fusion).find(e=>e.code==='type-conflict');
  assert.equal(reason.count,2);
  assert.equal(reason.detail,duplicate.builtEv.evidence[0].detail);
  assert.deepEqual(duplicate.fusion,autoEvidence.fuse(duplicate.builtEv.evidence,fuseOpts));
  const malformed={...rows[1],ctx:{selectors:'bad',strings:'bad',vendorConflict:true}};
  const [invalid]=autoEvidence.rankFields([malformed],goal,opts,fuseOpts,1);
  const [legacy]=autoEvidence.fieldEvidence([malformed],goal,opts);
  assert.deepEqual(invalid.builtEv,legacy);
  assert.deepEqual(invalid.fusion,autoEvidence.fuse(legacy.evidence,fuseOpts));
  assert.throws(()=>autoEvidence.rankFields(rows,goal,opts,{calibration:Array(8193)},4),{code:'AUTO_WASM_REQUIRED'});
  assert.throws(()=>autoEvidence.rankFields(rows,goalFromPreset('money'),opts,fuseOpts,4),{code:'AUTO_WASM_REQUIRED'});
  const previous=globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE='js';
    assert.throws(()=>autoEvidence.rankFields(rows.slice(0,1),goal,opts,fuseOpts,4),{code:'AUTO_WASM_REQUIRED'});
  } finally {
    if (previous===undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE=previous;
  }
});

test('REG-AUTO-PRESET-FUSION: reject truncated and oversized field packets, including the overlapping final row',()=>{
  const ex=getHexEngineExports(), prefix=52+19*12, capacity=prefix+2*(20+52+13*22);
  const p=ex.hex_engine_scratch_alloc(capacity*8);
  try {
    const d=new Float64Array(ex.memory.buffer,p,capacity);
    for (const [cmd,stride] of [[24,23],[25,20+52+13*22]]) {
      const words=prefix+2*stride;
      d.fill(0);
      assert.equal(ex.hex_auto_fusion(p,words*8,cmd,2,0),0);
      assert.notEqual(ex.hex_auto_fusion(p,(words-1)*8,cmd,2,0),0);
      assert.notEqual(ex.hex_auto_fusion(p,words*8,cmd,2049,0),0);
      assert.notEqual(ex.hex_auto_fusion(p,words*8,cmd,2,8193),0);
      d.fill(0);
      d[words-23+4]=15;
      assert.notEqual(ex.hex_auto_fusion(p,words*8,cmd,2,0),0);
      d.fill(0);
      d[words-23]=131072;
      assert.notEqual(ex.hex_auto_fusion(p,words*8,cmd,2,0),0);
    }
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-FIELD-PACKED: compact verification plans and decisions preserve every field flag',()=>{
  const ex=getHexEngineExports(), size=8*(52+13*3), ptr=ex.hex_engine_scratch_alloc(size);
  try {
    const d=new Float64Array(ex.memory.buffer,ptr,size/8);
    function plan(compact,decision,bits) {
      const stride=compact?6:13;
      d.fill(0);
      d[8]=-1;
      for(let i=0;i<3;++i) {
        const flags=(bits+7*i)&63, at=52+stride*i;
        const [verified,physical,known,checked,offset,scope]=[0,1,2,3,4,5].map(k=>(flags>>k)&1);
        const odds=[6-i,7+i,1+i];
        d.set(compact ? [flags,...odds,0.5,1]
          : [verified,physical,0,0,...odds,known,checked,offset,scope,0.5,1],at);
      }
      assert.equal(ex.hex_auto_fusion(ptr,8*(52+3*stride),compact?26+decision:decision?20:5,3,0),0);
      return d.slice(0,decision?21:5);
    }
    for(let i=0;i<64;++i) for(const final of [0,1]) {
      assert.deepEqual(plan(true,final,i),plan(false,final,i));
    }
    for(const cmd of [26,27]) {
      d.fill(0);
      for(const f of [64,-1,0.5,NaN]) {
        d[52]=f;
        assert.notEqual(ex.hex_auto_fusion(ptr,8*58,cmd,1,0),0);
      }
      d[52]=0;
      for(const [words,n,m] of [[57,1,0],[58,1,1],[58,0,0],[58,4097,0]]) {
        assert.notEqual(ex.hex_auto_fusion(ptr,words*8,cmd,n,m),0);
      }
    }
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-SITE-SHORTLIST groups full-width sites before reading owners when the target class is absent',()=>{
  const fields=new FieldIndex(null), base=0xfff8000000000000n;
  const sites=Array.from({length:110},(_,i)=>({addr:base+BigInt(i),kind:i%2?'load':'store'}));
  for (const {addr} of sites) fields.methodOwner.set(String(addr),[{className:'A'},{className:'B'}]);
  sites.push({addr:base+109n},{addr:base+109n},{addr:base+110n},{addr:base+111n});
  const program={functionStartOf:addr=>addr===base+110n?null:addr===base+111n?base+110n:addr};
  const expected=groupSites(sites,program,fields,null);
  const seen=[], get=fields.methodOwner.get.bind(fields.methodOwner);
  fields.methodOwner.get=key=>{seen.push(key);return get(key);};
  const actual=autoEvidence.location.groupSites(sites,program,fields,null);
  assert.deepEqual(actual,expected);
  assert.equal(actual[0].stores,2);
  assert.equal(actual[0].addrs.length,1);
  assert.equal(actual[0].owner.ambiguous,true);
  assert.equal(seen.length,40);
});

test('REG-SITE-SHORTLIST preserves custom owner calls and foreign identities',()=>{
  const calls=[], fields={ownersOf(addr){calls.push(addr);return [];},ownerOf:()=>null};
  const sites=[-1n,0n,1n,0x10000000000000000n,0xffffffffffffffffn,1n].map(addr=>({addr}));
  const program={functionStartOf:addr=>addr};
  const loc=autoEvidence.location;
  assert.deepEqual(loc.groupSites(sites,program,fields,null),groupSites(sites,program,fields,null));
  assert.deepEqual(calls,sites.slice(0,-1).map(s=>s.addr));
  const custom={functionStartOf:addr=>addr===1n?'X':null};
  assert.deepEqual(loc.groupSites(sites,custom,null,'C'),groupSites(sites,custom,null,'C'));
  assert.deepEqual(loc.groupSites([],program,null,null),[]);
});

test('REG-SITE-SHORTLIST rejects reserved bits and out-of-range packed IDs on dirty scratch',()=>{
  const ex=getHexEngineExports(), words=52+14*2, bytes=words*8, ptr=ex.hex_engine_scratch_alloc(bytes);
  try {
    const d=new Float64Array(ex.memory.buffer,ptr,words);
    const run=(cmd,input,m=0,size=bytes)=>{
      d.fill(NaN);
      d.set(input,words-input.length);
      return ex.hex_auto_fusion(ptr,size,cmd,2,m);
    };
    for (const flag of [4,32,-1,0.5,NaN]) assert.notEqual(run(28,[0,0,0,0,0,flag]),0);
    assert.notEqual(run(28,[0,0,0,0,0,0],2),0);
    assert.notEqual(run(28,[0,0,0,0,0,0],1,bytes-8),0);
    assert.equal(run(28,[0,0,0,0,1,16]),0);
    assert.deepEqual([...d.slice(52,59)],[0,0,0,2**32+65536,0,0,0]);
    for (const key of [NaN,-1,2,0.5,2*65536,2**33]) assert.notEqual(run(29,[0,0,0,0,key,0,0]),0);
    assert.equal(run(29,[0,0,0,0,2**32+65536,0,0]),0);
    assert.equal(d[0],1);
    assert.equal(d[52+8],1);
    assert.equal(d[52+9],1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-SITE-OWNER-FUSION resolves and groups sites in resident memory without a JS owner column',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const start=0xfff8000000000010n;
  const sym=new SymbolIndex({funcs:BigUint64Array.from({length:110000},(_,i)=>start+16n*BigInt(i))});
  const source=new ProgramIndex({},sym,null);
  const {program}=autoIndices(source,sym);
  const fields=new FieldIndex(null);
  fields.methodOwner.set(String(start),[{className:'Box'}]);
  const sites=[-4,0,4,4,16,2,32,24,48].map((v,i)=>({addr:start+BigInt(v),kind:i%2?'load':'store'}));
  for (const cls of [null,'Box']) {
    const expected=groupSites(sites,source,fields,cls);
    const before=getWasmCallCount('auto_structure.51'),previous=getWasmCallCount('auto_structure.39');
    assert.deepEqual(autoEvidence.location.groupSites(sites,program,fields,cls),expected);
    assert.equal(getWasmCallCount('auto_structure.51')-before,1);
    assert.equal(getWasmCallCount('auto_structure.39'),previous);
  }
  const ex=getHexEngineExports(), words=10+2+104+28, bytes=words*4;
  ex.hex_engine_scratch_reset();
  try {
    const ptr=ex.hex_engine_scratch_alloc(bytes);
    const d=new Uint32Array(ex.memory.buffer,ptr,words);
    d.fill(0);
    const run=(size=bytes,n=1)=>ex.hex_auto_structure(ptr,size,51,n,1,0);
    assert.notEqual(run(bytes-8),0);
    assert.notEqual(run(bytes,0),0);
    d[words-2]=2;
    assert.notEqual(run(),0);
    d[words-2]=1;
    assert.equal(run(),0);
    assert.equal(d[10],1);
    assert.equal(new Float64Array(d.buffer,ptr+bytes-8,1)[0],16);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('C9-001 invalid probabilities and odds cannot confirm a candidate', () => {
  const ex = getHexEngineExports(), bytes = 52 * 8, ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const d = new Float64Array(ex.memory.buffer, ptr, 52);
    for (const cmd of [1, 6]) {
      function decide(top, rival, probability, identifying = 1, verified = 1) {
        d.fill(0);
        d.set([top, Number(rival !== null), rival ?? NaN, probability, identifying, verified, 14, 0, 0, -1]);
        assert.equal(ex.hex_auto_fusion(ptr, bytes, cmd, 0, 0), 0);
        return [d[0], d[4], d[1], d[2]];
      }
      assert.deepEqual(decide(4, null, 0.99), [3, 0, Infinity, Infinity]);
      assert.deepEqual(decide(4, 0, 0.99).slice(0, 2), [3, 0]);
      assert.deepEqual(decide(4, 0, 1.01).slice(0, 2), [0, 8]);
      for (const bad of [NaN, Infinity, -Infinity]) {
        assert.deepEqual(decide(4, 0, 1, bad).slice(0, 2), [1, 1]);
        assert.deepEqual(decide(4, 0, 1, 1, bad).slice(0, 2), [2, 2]);
        assert.deepEqual(decide(4, 0, bad).slice(0, 2), [0, 8]);
        assert.deepEqual(decide(bad, null, 1), [1, 16, -Infinity, 0]);
        assert.deepEqual(decide(4, bad, 1), [1, 16, -Infinity, 0]);
        assert.deepEqual(decide(bad, 0, bad), [0, 24, -Infinity, 0]);
      }
    }
  } finally { ex.hex_engine_scratch_reset(); }
});

test('C9-002 calibration uses only finite pairs and reports an empty curve as uncalibrated', () => {
  const point = (score, observed) => ({ score, observed });
  const bad = [point(NaN, 1), point(0.25, NaN), point(0.5, Infinity), point(-Infinity, 0)];
  for (const calibration of [bad, [...bad, point(1, 0.9)], [point(0, 0.2), ...bad, point(1, 1)],
    [point(1, 1), ...bad, point(0, 0.2)], [point(0.25, 0.8), point(0.25, 0.1)]]) {
    const opts = { prior: 0.25, calibration };
    const actual = autoEvidence.fuse([], opts), expected = manualEvidence.fuse([], opts);
    close(actual.probability, expected.probability);
    assert.equal(actual.calibrated, expected.calibrated);
    assert.equal(autoEvidence.stars(actual), manualEvidence.stars(expected));
  }
});

test('C9-007 an invalid compare count cannot bypass the per-location cap of four', () => {
  const ex = getHexEngineExports(), words = 52 + 4 * 15, ptr = ex.hex_engine_scratch_alloc(words * 8);
  try {
    const d = new Float64Array(ex.memory.buffer, ptr, words);
    for (const bad of [NaN, Infinity, -Infinity]) {
      d.fill(0);
      [bad, 100, 100, 3].forEach((count, i) => d.set([i === 3 ? 2 : 1, 0, i, 1, count], 52 + 15 * i));
      assert.equal(ex.hex_auto_fusion(ptr, words * 8, 9, 4, 0), 0);
      assert.equal(d[52 + 13], 4);
      assert.deepEqual([0, 1, 2, 3].map(i => d[52 + 15 * i + 14]), [0, 4, 0, 3]);
    }
  } finally { ex.hex_engine_scratch_reset(); }
});
