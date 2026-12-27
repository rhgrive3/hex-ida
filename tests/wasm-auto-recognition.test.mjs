import assert from 'node:assert/strict';
import test from 'node:test';
import { fingerprintFunction } from '../js/fingerprint/index.js';
import { rankApplicationFunctions } from '../js/recognition/classifier.js';
import { getFallbackCount, getWasmCallCount } from '../js/core/hex-engine-bridge.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

function ranked(mode, functions, contextFor) {
  const old = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = mode;
    return rankApplicationFunctions(functions, contextFor);
  } finally {
    if (old === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = old;
  }
}

test('REG-RECOGNITION-BATCH: all default evidence combinations and exact binary64 scores', () => {
  const symbols = [
    null, 'ordinary', 'j_func', 'J_func', '___CXX_GLOBAL_VAR_INIT.3',
    'outlined', 'OUTLINED function', 'outlined_func', 'myTHUNK', 'a_thunk_', 'a:ThUnK!',
    'witness thunkExample', 'isa BLOCK_INVOKE 3', 'partial Apply', 'metadata accessor for A',
    '___stub_helper', '__stub_helper42', 'memcpy@PLT', 'objc_Foo@plt', 'objc_msgSend',
    '_SWIFT_call', 'dyld_image', '_pthread_self', 'cxa_throw', '_cxa_throw', '__cxa_', '___cxa_', '____cxa_',
    'IL2CPP_CODEGEN_', '_IL2CPP_CODEGEN_', 'il2cpp_obj', '_mono_x', 'ZNSt4', '_zst3', '__ZnSt',
    'std::vector', 'STD::foo', 'System.foo', 'mscorlib.x', 'UnityEngine.Point', 'unityengine.game',
    '$sTo', '_$sMethodTm', '$sFooTW', '$sfooTw', '_$sA\u2028To', '$s\nTa', '\ud800thunk\udc00',
    'ハンドラ', '画面:thunk', 'Kthunk', 'Ǝ:block_invoke', 'abc@plt\n',
  ];
  const inputs = [];
  for (let mask = 0; mask < 64; ++mask) {
    const fp = fingerprintFunction({
      objcClass:mask & 1 ? 'Owner' : null,
      swiftTypeDescriptor:mask & 2 ? 'App.Type' : null,
      semantic:{ writes:mask & 4 ? ['field'] : [] },
      fieldAccessShape:mask & 8 ? ['field'] : [],
      imports:mask & 1 ? ['_swift_allocate'] : [],
    });
    for (const name of symbols) inputs.push({ ...fp, name });
  }
  const contextFor = (_, index) => {
    const mask = Math.floor(index / symbols.length);
    return { calledFromApplication:!!(mask & 16), notKnownVendor:!!(mask & 32) };
  };
  const expected = ranked('js', inputs, contextFor);
  const classified = getWasmCallCount('auto_recognition');
  const sorted = getWasmCallCount('auto_rank_candidates');
  const actual = ranked('auto', inputs, contextFor);
  assert.ok(getWasmCallCount('auto_recognition') > classified);
  assert.ok(getWasmCallCount('auto_rank_candidates') > sorted);
  assert.deepEqual(actual, expected);
  for (const item of actual) assert.equal(item.function, inputs[item.index]);
});

test('REG-RECOGNITION-BATCH: preserve stable ties, custom authority and callback order across batches', () => {
  const fp = fingerprintFunction({ name:'update', objcClass:'Player', strings:['owned'] });
  const inputs = Array(16401).fill(fp);
  const shared = {};
  let calls = 0;
  const contextFor = (_, index) => {
    assert.equal(index, calls++);
    if (index === 10) return { signature:{ classification:'SDK', exact:true, confidence:0.9 } };
    if (index === 21) return { appStrings:new Set(['owned']) };
    if (index === 35) return { vendor:{ kind:'library', confidence:'high' } };
    if (index === 8192) return { owningLibrary:'Foundation' };
    shared.notKnownVendor = index % 3 === 0;
    return shared;
  };
  const expected = ranked('js', inputs, contextFor);
  assert.equal(calls, inputs.length);
  calls = 0;
  const classified = getWasmCallCount('auto_recognition');
  const actual = ranked('auto', inputs, contextFor);
  assert.equal(calls, inputs.length);
  assert.equal(getWasmCallCount('auto_recognition') - classified, 3);
  assert.deepEqual(actual, expected);
  const longName = [{ ...fp, name:'a'.repeat(524288) }];
  const before = getFallbackCount('auto_recognition:name_domain');
  assert.deepEqual(ranked('auto', longName), ranked('js', longName));
  assert.equal(getFallbackCount('auto_recognition:name_domain') - before, 1);
});

test('REG-RECOGNITION-BATCH: reject malformed spans and reserved flags', () => {
  const ex = getHexEngineExports({ _engine:'wasm' });
  try {
    const p = ex.hex_engine_scratch_alloc(24);
    assert.ok(p);
    const data = new DataView(ex.memory.buffer, p, 24);
    data.setUint32(0, 0, true);
    data.setUint32(4, 1, true);
    assert.notEqual(ex.hex_auto_recognition(p, 24, 1), 0);
    data.setUint32(4, 0, true);
    data.setUint32(0, 64, true);
    assert.notEqual(ex.hex_auto_recognition(p, 24, 1), 0);
    assert.notEqual(ex.hex_auto_recognition(p, 24, 8193), 0);
    assert.notEqual(ex.hex_auto_recognition(0, 24, 1), 0);
  } finally {
    ex.hex_engine_scratch_reset();
  }
});

test('automatic symbol windows and fingerprints retain UTF-16 names and reject disabled engines', async () => {
  const { buildRecognitionState } = await import('../js/app.js');
  const names = ['Thing::method_17','日本語::method_4','a::method_', 'Foo::method_9x',
    '::method_1', 'x\ny::method_2','_swift_retain',null];
  const base = 0x20000000000001n;
  const sym = {
    gen:1, functionStartsComplete:true, functionCount:names.length,
    funcs:names.map((_,i) => base+BigInt(i)*16n),
    nameAt:addr => names[Number((addr-base)/16n)],
    functionWindowBound:addr => addr === base ? null : addr+16n,
  };
  const options = { sym, knowledgeLimit:0 };
  assert.deepEqual(await buildRecognitionState({ ...options, autoWasm:true }),await buildRecognitionState(options));
  const old = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    await assert.rejects(buildRecognitionState({ ...options, autoWasm:true }),{ code:'AUTO_WASM_REQUIRED' });
  } finally {
    if (old === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = old;
  }
});

test('automatic recognition keeps a unique IMP owner and does not attribute a shared IMP', async () => {
  const { autoSymbolWindows } = await import('../js/recognition/classifier.js');
  const rows = [0,1,2,256].map((ownerCount,i) => ({
    address:BigInt(i),windowEnd:BigInt(i+8),ownerCount,name:'Wallet::method_2',objc:{class:'Wallet'},
  }));
  autoSymbolWindows(rows);
  assert.deepEqual(rows.map(r => r.objc.class),[undefined,'Wallet',undefined,undefined]);
  for (const r of rows) {
    assert.equal(r.size,8);
    assert.equal(r.swift.typeDescriptor,'Wallet');
    assert.equal('ownerCount' in r,false);
  }
});

test('sparse symbol schema v4 preserves both component digests and independent mutable metadata', async () => {
  const {symbolFingerprints}=await import('../js/fingerprint/index.js');
  const rows=Array.from({length:4100},(_,i)=>({
    address:BigInt(i),size:i%7,name:'func',
    objc:i%2 ? {class:'財布"\n\\\ud800'} : {},
    swift:i%3 ? {typeDescriptor:'入力🍊'} : {},
  }));
  const out=symbolFingerprints(rows);
  for (const i of [0,1,2,3,4,4095,4096,4099]) assert.deepEqual(out[i],fingerprintFunction(rows[i]));
  out[0].objc.ivars.push('value');
  assert.deepEqual(out[1].objc.ivars,[]);
});

test('native knowledge propagation keeps confidence, ambiguity, rejection and truncation decisions', async () => {
  const {KnowledgeDB} = await import('../js/knowledge/index.js');
  const db = new KnowledgeDB({indexedDB:null});
  const fp = fingerprintFunction({address:0x1234n,bytes:new Uint8Array([1,2,3,4]),name:'Player',
    cfg:{blocks:3,edges:2},strings:['gain','loss'],semantic:{writes:['score']},
    objc:{class:'Player'},swift:{typeDescriptor:'Game.Player'}});
  const sparse = fingerprintFunction({size:4,objc:{class:'Player'},name:'Player'});
  const before = getWasmCallCount('auto_knowledge');
  async function check(input, opts = {}) {
    const expected = await db.propagate(input, opts);
    const actual = await db.propagate(input,{...opts,autoWasm:true});
    assert.deepEqual(actual, expected);
    return actual;
  }
  assert.equal((await check(fp)).propagated,false);
  await db.remember({id:'first',fingerprint:fp,name:'readScore',userConfirmed:true});
  assert.equal((await check(fp)).propagated,true);
  assert.equal((await check(sparse)).propagated,false);
  await db.remember({id:'second',fingerprint:fp,name:'countScore',debuggerConfirmed:true});
  assert.equal((await check(fp)).ambiguous,true);
  assert.equal((await check(sparse)).ambiguous,true);
  await db.reject({candidateName:'countScore',fingerprint:fp});
  assert.equal((await check(fp)).sourceId,'first');
  for (let i=0;i<7;++i) await db.remember({id:'other'+i,fingerprint:fp,name:'read'+i,userConfirmed:true});
  assert.equal((await check(fp)).truncated,true);
  const masked = {...fp,exactBytesHash:null};
  await check(masked);
  await check({...masked,normalizedBytesHash:null});
  assert.ok(getWasmCallCount('auto_knowledge')>before);
  const old=globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE='js';
    await assert.rejects(db.propagate(fp,{autoWasm:true}),{code:'AUTO_WASM_REQUIRED'});
  } finally {
    if (old===undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE=old;
  }
});

test('REG-SYMBOL-STREAM: bounded native recognition preserves stable ranking and delayed evidence', async () => {
  const { buildRecognitionState } = await import('../js/app.js');
  const names = [null,'j_thunk','_swift_retain','Game::method_9','A\u2028B::method_7','😺::method_55'];
  const base = 0xfedcba9876000000n;
  const funcs = Array.from({length:8200},(_,i)=>base+BigInt(i)*16n);
  const sym = {
    gen:3, functionCount:funcs.length, funcs, functionStartsComplete:true,
    functionWindowBound:addr=>addr+16n,
    nameAt:addr=>names[Number(addr-base)/16%names.length],
  };
  const owner = {className:'Hero'};
  const options = {sym, fields:{ ownersOf:()=>[owner], ownerOf:()=>owner }, knowledgeLimit:0};
  const before = getWasmCallCount('auto_recognize_symbols');
  const state = await buildRecognitionState({...options,autoWasm:true});
  assert.equal(getWasmCallCount('auto_recognize_symbols')-before,2);
  const expected = await buildRecognitionState(options);
  owner.className = 'changed';
  const row = state.records[0], next = state.records[1];
  assert.equal(typeof Object.getOwnPropertyDescriptor(row,'fingerprint').get,'function');
  assert.deepEqual(state,expected);
  assert.equal(row.fingerprint,row.fingerprint);
  row.fingerprint.semantic.writes.push(1);
  assert.deepEqual(next.fingerprint.semantic.writes,[]);
  assert.equal(row.fingerprint.objc.class,'Hero');
  assert.equal(Object.isFrozen(row.fingerprint),true);
  const cancelled = await buildRecognitionState({...options,autoWasm:true,
    isCurrent:()=>getWasmCallCount('auto_recognize_symbols')===before+2});
  assert.equal(cancelled,null);
});

test('REG-SYMBOL-STREAM: reject out-of-range names and malformed batches before reading text', async () => {
  const { buildRecognitionState } = await import('../js/app.js');
  const sym = {gen:1, functionCount:1, funcs:[1n], nameAt:()=> 'x'.repeat(524288)};
  await assert.rejects(buildRecognitionState({sym,autoWasm:true}), {code:'AUTO_WASM_REQUIRED'});
  const {autoSymbolWindows} = await import('../js/recognition/classifier.js');
  assert.throws(()=>autoSymbolWindows([{address:4n,ownerCount:2**32+1,objc:{class:'X'}}]),{code:'AUTO_WASM_REQUIRED'});
  const ex = getHexEngineExports({_engine:'wasm'});
  try {
    const p = ex.hex_engine_scratch_alloc(40);
    const data = new Uint32Array(ex.memory.buffer,p,10);
    data.fill(0);
    data[4] = 1;
    assert.notEqual(ex.hex_auto_recognize_symbols(p,40,1),0);
    data[4] = 0;
    assert.notEqual(ex.hex_auto_recognize_symbols(p,39,1),0);
    assert.notEqual(ex.hex_auto_recognize_symbols(p,40,8193),0);
    assert.notEqual(ex.hex_auto_recognize_symbols(p,42,1),0);
    assert.equal(ex.hex_auto_recognize_symbols(p,40,1),0);
  } finally {
    ex.hex_engine_scratch_reset();
  }
});

test('REG-SYMBOL-INDEX: known start positions avoid repeat searches, stale hints never set bounds', async () => {
  const { SymbolIndex } = await import('../js/symbols.js');
  const { buildRecognitionState } = await import('../js/app.js');
  const sym = new SymbolIndex({funcs:[4n,12n,28n]});
  let searches = 0;
  const floor = sym._floorFuncs;
  sym._floorFuncs = function (addr) { searches++; return floor.call(this,addr); };
  assert.equal(sym.functionWindowBound(4n,0),12n);
  assert.equal(searches,0);
  assert.equal(sym.functionWindowBound(12n,0),28n);
  assert.equal(sym.functionWindowBound(8n,1),12n);
  assert.equal(sym.functionWindowBound(12n,-1),28n);
  assert.ok(searches>=3);
  searches = 0;
  const state = await buildRecognitionState({sym,autoWasm:true,knowledgeLimit:0});
  assert.deepEqual(state.records.map(r=>r.fingerprint.size),[8,16,0]);
  assert.equal(searches,0);
});

test('REG-SYMBOL-BOUNDS / REG-SYMBOL-ORDER: native windows and ranking preserve loader ceilings and topology', async () => {
  const { SymbolIndex } = await import('../js/symbols.js');
  const { buildRecognitionState } = await import('../js/app.js');
  const funcs = [4n, 16n, 32n, 40n, 48n, 80n, 112n];
  const loader = (start,end) => ({loaderEntryContracts:['DT_INIT'],
    analysisWindow:{kind:'elf-loader-entry-section',start,end,sectionIndex:0}});
  const sym = new SymbolIndex({
    funcs, addrs:funcs, names:['j_a','unknown','X::method_1','j_b','Y::method_2','_swift_call','tail'],
    funcEnds:new BigUint64Array([0n,29n,0n,0n,0n]),
    regions:[{exec:true,vmAddr:4n,size:60n},{exec:true,vmAddr:100n,size:24n}],
    functionProvenance:[loader(4n,70n),null,loader(32n,35n),loader(32n,42n),null,null,null],
  });
  sym.functionTopologyEnds.set('16',22n);
  const bounds = getWasmCallCount('auto_structure.26'), order = getWasmCallCount('auto_structure.25');
  const actual = await buildRecognitionState({sym,autoWasm:true,knowledgeLimit:0});
  assert.equal(getWasmCallCount('auto_structure.26'),bounds+1);
  assert.equal(getWasmCallCount('auto_structure.25'),order+1);
  assert.deepEqual(actual,await buildRecognitionState({sym,knowledgeLimit:0}));
  const sizes = new Map(actual.records.map(r=>[r.address,r.fingerprint.size]));
  assert.deepEqual(funcs.map(addr=>sizes.get(addr)),[12,6,3,8,0,0,12]);
});

test('REG-SYMBOL-ORDER: largest symbol page keeps stable score ties and rejects malformed scores', async () => {
  const {symbolOrder} = await import('../js/analysis/auto-structure-wasm.js');
  const scores = new Float64Array(500000);
  scores[3891] = scores[499999] = 0.99;
  const order = symbolOrder(scores);
  assert.deepEqual(Array.from(order.subarray(0,4)),[3891,499999,0,1]);
  assert.equal(order.at(-1),499998);
  assert.throws(()=>symbolOrder(new Float64Array([0,NaN])),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-RECOGNITION-PLAN: sparse ownership, fractional lookups and late strong matches', async () => {
  const { buildRecognitionState } = await import('../js/app.js');
  const { coarse, recognitionPlan } = await import('../js/knowledge/auto-knowledge.js');
  const funcs = [1n,2n,3n,4n];
  const sym = {funcs,functionCount:4,functionStartsComplete:true,nameAt:()=> 'same'};
  const fields = {ownerOf:a=>a===2n ? {className:'One'} : null};
  const knowledge = {propagate:fp=>BigInt(fp.address)===2n
    ? {propagated:true,candidate:{names:['matched']}}
    : {truncated:true}};
  const before = getWasmCallCount('auto_knowledge');
  const state = await buildRecognitionState({sym,fields,knowledge,autoWasm:true,knowledgeLimit:2.5});
  assert.equal(state.knowledgeScanned,2.5);
  assert.equal(state.knowledgeComplete,false);
  assert.equal(state.knowledgeMatches,1);
  assert.equal(state.knowledgeAmbiguous,2);
  for (const r of state.records) assert.equal(!!r.fingerprint.hash, BigInt(r.address)===2n);
  const invalid = {valueOf(){ assert.fail('non-primitive budget was coerced'); }};
  assert.deepEqual(recognitionPlan(invalid,invalid,600000),
    {count:350000,limit:512,covered:false,knowledgeComplete:false});
  const weak = {fingerprint:{size:10}}, strong = {fingerprint:{size:3,semanticHash:'one'}};
  const page = Array(8192).fill(weak);
  const fp = {size:10,semanticHash:'one'};
  assert.deepEqual(coarse(fp,[...page,strong],1),{records:[strong],truncated:false});
  assert.deepEqual(coarse(fp,[strong,...page,strong],1),{records:[strong],truncated:true});
  assert.deepEqual(coarse(fp,page,1.5),{records:[weak],truncated:true});
  assert.ok(getWasmCallCount('auto_knowledge')>before);
});

test('REG-SYMBOL-PALETTE: native decisions retain separate owner metadata and mutable evidence',async()=>{
  const {recognizeSymbols}=await import('../js/recognition/classifier.js');
  const rows=['_swift_call','_swift_call','j_a','A::method_1','A::method_1'].map((name,i)=>({
    name,address:BigInt(i),windowEnd:BigInt(i+4),ownerCount:i%2,objc:{class:'Owner'},
  }));
  const results=recognizeSymbols(rows,()=>true);
  const runtime=results.filter(r=>r.classification==='RUNTIME');
  assert.deepEqual(runtime.map(r=>r.fingerprint.objc.class),[null,'Owner']);
  runtime[0].evidence.push('changed');
  assert.deepEqual(runtime[1].evidence,['runtime-symbol-name']);
  assert.deepEqual(results[0].evidence,['custom-objc-type','custom-swift-type','not-known-vendor']);
  assert.throws(()=>recognizeSymbols([{address:1n,windowEnd:2n**64n+7n}],()=>true),
    {code:'AUTO_WASM_REQUIRED'});
});

test('REG-WINDOW-RUN: duplicate starts use the rightmost evidence even across a symbol page', async () => {
  const {SymbolIndex}=await import('../js/symbols.js');
  const {symbolWindowEnds,autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const short=new SymbolIndex({funcs:BigUint64Array.of(4n,4n,12n)});
  assert.deepEqual([...symbolWindowEnds(short,0,3)],[12n,12n,0n]);
  const funcs=new BigUint64Array(8195).fill(4n);
  funcs[8194]=12n;
  const ends=new BigUint64Array(funcs.length);
  ends[0]=5n;
  ends[8193]=10n;
  const sym=new SymbolIndex({funcs,funcEnds:ends,regions:[{exec:true,vmAddr:4n,size:20n}]});
  const {symbols}=autoIndices(null,sym);
  assert.equal(sym.functionWindowBound(4n),10n);
  for (const index of [sym,symbols]) {
    assert.deepEqual(symbolWindowEnds(index,0,8192),new BigUint64Array(8192).fill(10n));
    assert.deepEqual([...symbolWindowEnds(index,8192,3)],[10n,10n,0n]);
  }
});

test('REG-SYMBOL-EXCLUSIVE: retain 2^64 through the recognition window and size calculation', async () => {
  const {SymbolIndex}=await import('../js/symbols.js');
  const {symbolWindowEnds,autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {buildRecognitionState}=await import('../js/app.js');
  const {autoSymbolWindows}=await import('../js/recognition/classifier.js');
  const top=1n<<64n, start=top-16n;
  const sym=new SymbolIndex({funcs:BigUint64Array.of(start),regions:[{exec:true,vmAddr:start,size:16n}]});
  assert.equal(sym.functionWindowBound(start),top);
  for (const s of [sym,autoIndices(null,sym).symbols]) {
    assert.equal(symbolWindowEnds(s,0,1)[0],top);
    assert.equal((await buildRecognitionState({sym:s,autoWasm:true,knowledgeLimit:0})).records[0].fingerprint.size,16);
  }
  const loader=new SymbolIndex({funcs:BigUint64Array.of(start),functionProvenance:[
    {loaderEntryContracts:['DT_INIT'],analysisWindow:{kind:'elf-loader-entry-section',start,end:top,sectionIndex:0}}]});
  assert.equal(symbolWindowEnds(loader,0,1)[0],top);
  const rows=[{address:0n,windowEnd:top},{address:start,windowEnd:top},{address:start,windowEnd:0n}];
  autoSymbolWindows(rows);
  assert.deepEqual(rows.map(r=>r.size),[Number(top),16,0]);
  assert.throws(()=>autoSymbolWindows([{address:start,windowEnd:top+1n}]),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-WINDOW-REGIONS: one native pass respects nested regions, gaps and the exclusive top',async()=>{
  const {SymbolIndex}=await import('../js/symbols.js');
  const {symbolWindowEnds,autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const top=1n<<64n;
  const funcs=[4n,8n,12n,24n,40n,60n,72n,top-12n];
  const sym=new SymbolIndex({funcs,regions:[
    {exec:true,vmAddr:4n,size:36n},{exec:true,vmAddr:8n,size:8n},
    {exec:true,vmAddr:60n,size:16n},{exec:true,vmAddr:top-12n,size:12n},
  ]});
  const expected=funcs.map(addr=>sym.functionWindowBound(addr) ?? 0n);
  assert.deepEqual(expected,[40n,12n,16n,40n,0n,72n,76n,top]);
  const {symbols}=autoIndices(null,sym);
  const regions=getWasmCallCount('auto_structure.30'), bounds=getWasmCallCount('auto_structure.26');
  assert.deepEqual([...symbolWindowEnds(symbols,0,funcs.length)],expected);
  assert.equal(getWasmCallCount('auto_structure.26'),bounds+1);
  assert.equal(getWasmCallCount('auto_structure.30'),regions);
});

test('REG-WINDOW-REGIONS: reject stale region flags and incomplete or oversized band tables',()=>{
  const ex=getHexEngineExports({_engine:'wasm'});
  try {
    const p=ex.hex_engine_scratch_alloc(88);
    const data=new BigUint64Array(ex.memory.buffer,p,11);
    data.set([40n,0n,44n,0n,0n,0n,0n,4n,4n,40n,40n]);
    assert.notEqual(ex.hex_auto_structure(p,88,26,1,1,2),0);
    data[7]=0n;
    assert.notEqual(ex.hex_auto_structure(p,84,26,1,1,2),0);
    assert.notEqual(ex.hex_auto_structure(p,88,26,1,65537,2),0);
    assert.equal(ex.hex_auto_structure(p,88,26,1,1,2),0);
    assert.equal(data[0],0n);
  } finally {
    ex.hex_engine_scratch_reset();
  }
});

test('REG-WINDOW-COLUMNS: sparse bounds share the rightmost row, reject bad offsets and stale flags',()=>{
  const ex=getHexEngineExports({_engine:'wasm'});
  try {
    const p=ex.hex_engine_scratch_alloc(96);
    const data=new BigUint64Array(ex.memory.buffer,p,12), words=new Uint32Array(ex.memory.buffer,p,24);
    // Two explicit ends, a trailing successor, three starts, a sparse cap
    // on the second 4 and one carry word. The first 4 must also end at 9.
    const run=(row,flags,bytes=96)=>{
      data.set([2n+(1n<<32n),24n,4n,4n,16n,6n,12n,0n,9n,0n,0n,0n]);
      words[14]=row;
      words[15]=flags;
      return ex.hex_auto_structure(p,bytes,26,3,0,3);
    };
    assert.notEqual(run(3,64),0);
    assert.notEqual(run(1,4),0);
    assert.notEqual(run(1,64,92),0);
    assert.equal(run(1,64),0);
    assert.deepEqual([...data.subarray(0,3)],[9n,9n,24n]);
    assert.equal(words[6],0);
  } finally {
    ex.hex_engine_scratch_reset();
  }
});

test('REG-WINDOW-COLUMNS: built-in lookup snapshots shared IMP counts without copying lists and honors providers',async()=>{
  const {buildRecognitionState}=await import('../js/app.js');
  const {FieldIndex}=await import('../js/fields.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const fields=new FieldIndex(null);
  const owner={className:'Hero'}, shared=[owner,{className:'Other'}];
  let copies=0;
  shared.slice=function(){++copies;return Array.from(this);};
  fields.methodOwner.set('4',shared);
  fields.methodOwner.set('16',[owner]);
  const sym=new SymbolIndex({funcs:[4n,16n,32n],addrs:[4n,4n],names:['first','last']});
  sym.rename(16n,'renamed');
  sym._functionProvenanceOverrides=new Map([['16',{loaderEntryContracts:['DT_INIT'],
    analysisWindow:{kind:'elf-loader-entry-section',start:16n,end:18n}}]]);
  const options={sym,fields,knowledgeLimit:0,autoWasm:true};
  const result=await buildRecognitionState(options);
  assert.equal(copies,0);
  owner.className='Changed';
  const byAddress=new Map(result.records.map(r=>[r.address,r]));
  assert.equal(byAddress.get(4n).fingerprint.objc.class,null);
  assert.equal(byAddress.get(4n).name,'last');
  assert.equal(byAddress.get(16n).fingerprint.objc.class,'Hero');
  assert.equal(byAddress.get(16n).fingerprint.size,2);
  assert.equal(byAddress.get(16n).name,'renamed');
  sym.functionProvenance=new Map();
  sym.exact=a=>({name:'custom'+a});
  fields.ownersOf=a=>[{className:'Owner'+a}];
  const custom=await buildRecognitionState(options);
  assert.deepEqual(custom.records.map(r=>[r.name,r.fingerprint.objc.class,r.fingerprint.size]),
    [['custom4','Owner4',12],['custom16','Owner16',16],['custom32','Owner32',0]]);
});

test('REG-WINDOW-COLUMNS: a delayed fingerprint retains its original owner even if provider metadata changes',async()=>{
  const {recognizeSymbols}=await import('../js/recognition/classifier.js');
  const objc={class:'Original'};
  const [r]=recognizeSymbols([{address:4n,name:'Example',windowEnd:20n,ownerCount:1,objc}],()=>true);
  objc.class='Edited';
  r.name='renamed';
  r.address=48n;
  assert.deepEqual(r.fingerprint,fingerprintFunction({address:4n,name:'Example',size:16,objc:{class:'Original'}}));
});

test('REG-WINDOW-COLUMNS: the rightmost duplicate owns the table bit and sparse overrides can mask a loader',async()=>{
  const {SymbolIndex}=await import('../js/symbols.js');
  const {symbolWindowEnds}=await import('../js/analysis/auto-structure-wasm.js');
  const loader={loaderEntryContracts:['DT_FINI'],
    analysisWindow:{kind:'elf-loader-entry-section',start:8n,end:13n}};
  const sym=new SymbolIndex({funcs:[4n,8n,8n],funcEnds:BigUint64Array.of(0n,0n),
    regions:[{exec:true,vmAddr:4n,size:20n}],functionProvenance:[null,null,loader]});
  assert.deepEqual([...symbolWindowEnds(sym,0,2)],[8n,13n]);
  sym._functionProvenanceOverrides=new Map([['8',null]]);
  assert.deepEqual([...symbolWindowEnds(sym,0,2)],[8n,24n]);
  assert.deepEqual([...symbolWindowEnds(sym,2,1)],[24n]);
  assert.throws(()=>symbolWindowEnds(sym,2,2),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-SYMBOL-DIGEST: recognize and hash the captured owner and Swift prefix in the same native page', async () => {
  const {buildRecognitionState}=await import('../js/app.js');
  const top=1n<<64n;
  const controls=Array.from({length:32},(_,i)=>String.fromCharCode(i)).join('');
  const names=['_swift_runtime','j_stub','文😺"\\\udfff::method_9','\ud800::method_01','\0::method_4',null,'A::method_8'];
  const owners=[controls,'Hero','型\0🍊',null,'\\\b\n"\ud800','z'.repeat(4094),'Shared'];
  const ends=[top,2n**53n+4n,2n**63n+520n,500n,64n,60n,80n];
  const funcs=names.map((_,i)=>BigInt(i));
  const sym={gen:1,funcs,functionCount:funcs.length,functionStartsComplete:true,
    nameAt:a=>names[a],functionWindowBound:a=>ends[a]};
  const fields={ownersOf(a){return a===6n ? [{className:owners[a]},{}] : [{className:owners[a]}];}};
  const before=getWasmCallCount('auto_recognize_symbols'), digests=getWasmCallCount('auto_fingerprints');
  const state=await buildRecognitionState({autoWasm:true,sym,fields,knowledgeLimit:0});
  assert.equal(getWasmCallCount('auto_recognize_symbols'),before+1);
  assert.equal(getWasmCallCount('auto_fingerprints'),digests);
  for(const record of state.records) {
    const a=record.address;
    const swift=names[a]?.split('::method_');
    const expected=fingerprintFunction({address:a,name:names[a],size:Number(ends[a]-a),
      objc:{class:a===6n ? null : owners[a]},swift:{typeDescriptor:swift?.length===2 ? swift[0] : null}});
    record.address=999n;
    record.name='changed';
    const descriptor=Object.getOwnPropertyDescriptor(record,'fingerprint');
    assert.equal(descriptor.enumerable && descriptor.configurable,true);
    assert.equal(Object.getPrototypeOf(record),Object.prototype);
    assert.deepEqual(Object.getOwnPropertySymbols(record),[]);
    Object.freeze(record);
    assert.deepEqual(record.fingerprint,expected);
    assert.equal(record.fingerprint,record.fingerprint);
  }
});

test('REG-SYMBOL-DIGEST: invalid owner spans, stale flags and escaped JSON limits are rejected',async()=>{
  const ex=getHexEngineExports({_engine:'wasm'});
  try {
    const p=ex.hex_engine_scratch_alloc(698);
    const d=new Uint32Array(ex.memory.buffer,p,174);
    const run=(length,bytes,flags=0xe0000000)=>{
      d.fill(0);
      d[4]=length;
      d[5]=1;
      new Uint16Array(ex.memory.buffer,p+696,1)[0]=65;
      return ex.hex_auto_recognize_symbols(p,bytes,flags|1);
    };
    assert.notEqual(run(2<<19,698),0);
    assert.notEqual(run((1<<19)+1,698),0);
    assert.notEqual(run(1<<19,696),0);
    assert.notEqual(run(0,698),0);
    assert.notEqual(run(1<<19,698,0xa0000000),0);
    assert.notEqual(run(1<<19,698,0xf0000000),0);
    assert.equal(run(1<<19,698),0);
  } finally {
    ex.hex_engine_scratch_reset();
  }
  const {recognizeSymbols}=await import('../js/recognition/classifier.js');
  const row={address:2n,windowEnd:9n,name:'\0'.repeat(240000)+'::method_1'};
  assert.throws(()=>recognizeSymbols([row],()=>true), {code:'AUTO_WASM_REQUIRED'});
});

test('REG-SYMBOL-DIGEST: preserve owner serialization order after all provider reads and keep long classes intact',async()=>{
  const {recognizeSymbols}=await import('../js/recognition/classifier.js');
  const events=[], long='語'.repeat(9000);
  const rows=[{toJSON(){events.push('json');return 'Dynamic';}},long,'Ignored'].map((cls,i)=>({
    get name(){events.push('name'+i);return 'App::method_9';},
    get ownerCount(){events.push('count'+i);return i===2 ? 2 : 1;},
    get address(){events.push('address'+i);return BigInt(i);},
    get windowEnd(){events.push('end'+i);return BigInt(i+5);},
    get objc(){events.push('owner'+i);return {class:cls};},
  }));
  const out=recognizeSymbols(rows,()=>true);
  assert.deepEqual(events,[...[0,1,2].flatMap(i=>['name','count','address','end','owner'].map(k=>k+i)),'json']);
  assert.equal(out[0].fingerprint.hash,fingerprintFunction({size:5,objc:{class:'Dynamic'},swift:{typeDescriptor:'App'}}).hash);
  assert.equal(out[1].fingerprint.objc.class,long);
  assert.equal(out[2].fingerprint.objc.class,null);
  const replacement={hash:'set'};
  const child=Object.create(out[1]);
  child.fingerprint=replacement;
  assert.equal(child.fingerprint,replacement);
  assert.equal(out[1].fingerprint.objc.class,long);
  out[1].fingerprint=replacement;
  assert.equal(out[1].fingerprint,replacement);
  Object.freeze(out[2]);
  assert.throws(()=>{out[2].fingerprint=replacement;},TypeError);
});

test('REG-RECOGNITION-EVIDENCE: native suppression takes precedence over runtime import evidence',()=>{
  const ex=getHexEngineExports({_engine:'wasm'});
  try {
    const p=ex.hex_engine_scratch_alloc(52);
    const words=new Uint32Array(ex.memory.buffer,p,13);
    words.fill(0);
    words[0]=words[6]=127;
    words[7]=2;
    words[12]=0x005f006a; // "j_"
    assert.notEqual(ex.hex_auto_recognition(p,52,2),0);
    words[0]=128;
    assert.notEqual(ex.hex_auto_recognition(p,52,0x80000002),0);
    words[0]=127;
    assert.equal(ex.hex_auto_recognition(p,52,0x80000002),0);
    assert.equal(words[1],63);
    assert.equal(words[7],64);
  } finally {
    ex.hex_engine_scratch_reset();
  }
});
