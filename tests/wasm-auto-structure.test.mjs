import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateClassFields } from '../js/analysis/cxx/class-field-aggregator.js';
import { discoverCocitationHubClusters } from '../js/analysis/cocitation-clusters.js';
import { autoStructure } from '../js/analysis/auto-structure-wasm.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

const automatic = { autoStructure, autoWasm: true };
const origin = 0x8200000000000000n;

function compareFields(opts) {
  const result = aggregateClassFields({ ...opts, ...automatic });
  assert.deepEqual(result, aggregateClassFields(opts));
  return result;
}

test('REG-AUTO-FIELD: primary owner, duplicates across windows, width votes and Unicode ties', () => {
  const methods = Array.from({ length: 18 }, (_, i) => ({ fnVa: origin + BigInt(i) }));
  const a = methods[0].fnVa, b = methods[1].fnVa;
  const cxxRtti = {
    classes: [
      { className: ' App ', methods: [{ fnVa: a, isPrimaryOwner: false }, ...methods, ...Array(33000).fill(methods[0])] },
      { className: 'Other', methods: [methods[1]] },
    ],
    byFunction: new Map([[a, { primaryOwner: 'App' }], [b, { primaryOwner: 'Other' }]]),
  };
  const accessesByFunc = new Map(methods.map(({ fnVa }) => [fnVa, [
    { offset: 32, width: 4, typeHint: '🐞', kind: 'store' },
    { offset: 32, width: 8, typeHint: '日本語', kind: 'read_write' },
    { offset: -1, width: 16 }, { offset: 1.2 }, { offset: 268435457n },
  ]]));
  accessesByFunc.get(a).push(...Array(19000).fill({ kind: 'write', offset: 24n, width: 3, typeHint: '?' }));
  const report = compareFields({ cxxRtti, accessesByFunc });
  assert.equal(report.layouts.get('App').methodCount, 17);
  const [first, second] = report.layouts.get('App').fields;
  assert.equal(first.writes, 19000);
  assert.equal(first.confidence, 'medium');
  assert.equal(second.sampleFunctions.length, 8);
  assert.equal(second.width, 8);
  assert.equal(second.typeHint, '日本語');
  for (const maxClasses of [0, 1, 2]) compareFields({ cxxRtti, accessesByFunc, maxClasses });
});

test('REG-AUTO-RANGE: preserve normalized bounds, explicit gaps and the final table window', () => {
  const functions = Array.from({ length: 66000 }, (_, i) => {
    const start = origin + BigInt((65999 - i) * 64);
    return { start, end: start + 48n };
  });
  const byFunction = {
    _forEachPrimary(fn) {
      for (const p of [0, 463, 464, 65999]) fn(functions[p].start, 'A');
    },
  };
  const hits = [0, 463, 464, 65999].flatMap(p => [4, 48, 50].map(x => ({
    loadOff: functions[p].start - origin + BigInt(x), disp: 16, width: 8, isFloat: true,
  })));
  const opts = { cxxRtti: { byFunction }, rmw: { hits, truncated: true }, textVa: origin, functions };
  const report = compareFields(opts);
  assert.equal(report.layouts.get('A').fields[0].writes, 4);
  assert.equal(report.completeness, 'partial');
  const overflow = aggregateClassFields({
    ...automatic, textVa: 0xfffffffffffffff0n, functions: [1n],
    cxxRtti: { classes: [{ className: 'A', methods: [{ fnVa: 1n }] }] },
    x86Rmw: [{ loadOff: 18n, disp: 3 }],
  });
  assert.equal(overflow.layouts.size, 0);
});

function graph() {
  const refs = [], ranges = new Map(), edges = new Map(), incoming = new Map(), byFunction = new Map();
  const add = (va, size, targets = []) => {
    ranges.set(va, { start: va, end: va + BigInt(size) });
    edges.set(va, targets.map(addr => ({ addr })));
  };
  for (let k = 0; k < 5; ++k) {
    const hub = origin + 0x100000n * BigInt(k + 1);
    const children = Array.from({ length: 7 }, (_, i) => hub + BigInt(i + 1) * 0x1000n);
    const [low, high, shared] = [hub - 0x100n, hub - 0x200n, hub - 0x300n];
    incoming.set(high, 500);
    incoming.set(shared, 8);
    incoming.set(low, 3);
    for (const va of [low, high, shared]) add(va, 32);
    for (let i = 0; i < children.length; ++i) {
      const targets = i < 3 ? [low, low, shared, high, children[6]] : [high, shared];
      add(children[i], 128, targets);
    }
    const anchors = ['あ', 'z', 'b', '1', '😃', 'A'];
    for (let i = 0; i < anchors.length; ++i) {
      const from = hub - 0x2000n - BigInt(i) * 256n;
      add(from, 128);
      refs.push({ from, to: hub | 1n }, { from, to: high });
      byFunction.set(from, { primaryOwner: anchors[i] });
    }
    add(hub, 513 + (k % 3) * 110, [...children.slice(0, 6).reverse(), hub, low, high, hub + 0x50000n]);
  }
  const program = {
    symbols: { functionCount: 4000, isFunctionStart: va => ranges.has(va) },
    functionStartOf: va => ranges.get(va)?.start,
    functionRange: va => ranges.get(va),
    callCountOf: va => incoming.get(va) ?? 1,
    calleesOf: va => edges.get(va),
    refFrom: BigUint64Array.from(refs.map(x => x.from)),
    refTo: BigUint64Array.from(refs.map(x => x.to)),
  };
  return { program, cxxRtti: { byFunction } };
}

test('REG-AUTO-SHARED: helper votes, two hops, stable ties, fan-in cutoff and every budget prefix', () => {
  const data = graph();
  const run = (extra, left) => discoverCocitationHubClusters({
    ...data, maxClusters: 3, ...extra, budget: { trySpend: () => --left >= 0 },
  });
  const complete = run(automatic, Infinity);
  assert.equal(complete.stats.clustersFound, 5);
  assert.equal(complete.stats.excludedHighFanInCount, 5);
  assert.equal(complete.clusters[0].members.at(-1).hops, 2);
  assert.equal(complete.clusters[0].subClusters[1].sharedCount, 3);
  for (let i = 0; i < 150; ++i) assert.deepEqual(run(automatic, i), run({}, i));
  for (const opts of [
    { maxMembersPerHub: 3, maxSubClusters: 1 }, { maxMembersPerHub: 0 },
    { maxFanInAbsolute: 5 }, { minHubBytes: 700 }, { maxFanInRatio: 0.00001 },
  ]) assert.deepEqual(run({ ...automatic, ...opts }, Infinity), run(opts, Infinity));
});

test('automatic structure analysis cannot silently switch engines or overrun scratch', () => {
  const ex = getHexEngineExports();
  const p = ex.hex_engine_scratch_alloc(64);
  try {
    for (let op = 1; op <= 12; ++op) {
      assert.equal(ex.hex_auto_structure(p, 4, op, 0xffffffff, 0xffffffff, 0), -1);
      assert.equal(ex.hex_auto_structure(p + 1, 32, op, 0, 0, 0), -1);
    }
  } finally { ex.hex_engine_scratch_reset(); }
  const saved = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    for (const fn of [aggregateClassFields, discoverCocitationHubClusters]) {
      assert.throws(() => fn({ autoWasm: true }), { code: 'AUTO_WASM_REQUIRED' });
      assert.throws(() => fn(automatic), { code: 'AUTO_WASM_REQUIRED' });
    }
  } finally {
    if (saved == null) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = saved;
  }
});

test('REG-AUTO-INDEX: scoped native lookup preserves high bits, nested extents, gap and duplicate policy', async () => {
  const { autoIndices } = await import('../js/analysis/auto-structure-wasm.js');
  const { SymbolIndex } = await import('../js/symbols.js');
  const { ProgramIndex } = await import('../js/program.js');
  const { getWasmCallCount } = await import('../js/core/wasm-telemetry.js');
  const funcs = BigUint64Array.from({length: 400}, (_,i) => origin + BigInt(i*16));
  const regions = [{vmAddr:origin,size:8192n,exec:true}, {vmAddr:funcs[10],size:32n,exec:true}];
  const ends = new BigUint64Array(400);
  ends[0] = funcs[300];
  ends[10] = funcs[20];
  ends[300] = funcs[301];
  const addrs = BigUint64Array.of(funcs[0],funcs[1],funcs[1],funcs[2],funcs[3],funcs[4]);
  const sym = new SymbolIndex({funcs,funcEnds:ends,regions,addrs,
    names:['_objc_msgSendSuper2_stret_debug','ignored','objc_msgSend$日本語:','_objc_msgSend$','objc_msgSendSuper3','objc_msgSend$bad\n']});
  const to = BigUint64Array.from({length: 66000}, (_,i) => i%3 ? funcs[i%5] : BigInt(i));
  const from = new BigUint64Array(to.length).fill(funcs[1]);
  const kinds = Uint8Array.from({length: 128}, (_,i) => i%27);
  const p = new ProgramIndex({callFrom:from,callTo:to,refFrom:from,refTo:to,refKind:new Uint8Array(to.length),
    vmAddr:origin,kinds,kindsCovered:kinds.length,words:kinds.length},sym,regions[0]);
  const before = getWasmCallCount('auto_structure.28');
  const { program, symbols } = autoIndices(p,sym);
  assert.equal(program.symbols,symbols);
  assert.deepEqual(program._callToOrder(),p._callToOrder());
  assert.ok(getWasmCallCount('auto_structure.28')>before);
  for (const va of [0n,funcs[0],funcs[1],funcs[4],funcs[10]+4n,funcs[250]+1n,funcs[310]+1n,funcs[399]+1n,0xffffffffffffffffn]) {
    assert.deepEqual(symbols.functionAt(va),sym.functionAt(va));
    assert.equal(symbols.functionStartAt(va),sym.functionStartAt(va));
    assert.equal(program.callCountOf(va),p.callCountOf(va));
  }
  assert.deepEqual(program.statsOf(origin,origin+1000n),p.statsOf(origin,origin+1000n));
  assert.deepEqual(program._objcMsgSendIndex(),p._objcMsgSendIndex());
  assert.deepEqual([...program._objcMsgSendIndex().stubsBySelector.keys()],['日本語:']);
  assert.deepEqual(program.functionsReferencing(2n,256n,2,true),p.functionsReferencing(2n,256n,2,true));
  sym.setFunctionRegions([{vmAddr:origin,size:1024n,exec:true}]);
  assert.equal(symbols._functionEnd(0),null);
  const saved=globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE='js';
    assert.throws(()=>program.callCountOf(origin),{code:'AUTO_WASM_REQUIRED'});
    assert.throws(()=>symbols.functionAt(origin),{code:'AUTO_WASM_REQUIRED'});
    assert.equal(p.callCountOf(origin),8800);
  } finally {
    if (saved==null) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE=saved;
  }
});

test('REG-AUTO-EDGE: stable grouping, budget prefixes and exclusive 64-bit region end',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const {ProgramIndex}=await import('../js/program.js');
  const start=0xfffffffffffff000n;
  const symbols=new SymbolIndex({funcs:[start,start+128n],funcEnds:[start+128n,start+256n]});
  const regions=[{vmAddr:0n,size:0n},{vmAddr:start,size:-1n},{vmAddr:start,size:4096n}];
  const to=BigUint64Array.of(start+128n,start,start+128n,start,start+128n);
  const from=BigUint64Array.of(start,start+4n,start+8n,start+8n,start+12n);
  const p=new ProgramIndex({callFrom:from,callTo:to,callKind:Uint8Array.of(1,0,0,2,0),regions},symbols,null);
  const {program}=autoIndices(p,symbols);
  assert.equal(program._regionFor(0n),null);
  assert.equal(program._regionFor(0xffffffffffffffffn),p.regions[2]);
  for (let i=0;i<=6;++i) {
    const options=()=>{let left=i;return {limit:3,budget:{spend:()=>--left>=0}};};
    for (const [fn,addr] of [['callersOf',start+128n],['calleesOf',start]]) {
      const actual=program[fn](addr,options()),expected=p[fn](addr,options());
      assert.deepEqual(actual,expected);
      assert.equal(actual.budgetExhausted,expected.budgetExhausted);
      assert.equal(actual.queryLimited,expected.queryLimited);
    }
  }
});

test('REG-REF-SITES native admission preserves first encounter, unknown sites, totals and the first sixteen samples',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const n=16391, refFrom=BigUint64Array.from({length:n},(_,i)=>BigInt(32+(i%24)));
  refFrom[0]=4n;
  refFrom[1]=8n;
  refFrom[2]=12n;
  const sym={functionCount:1,functionStartAt:x=>x===4n?null:x===8n?4n:x===12n?0n:32n};
  const p=new ProgramIndex({refFrom,refTo:new BigUint64Array(n).fill(9n),
    refKind:Uint8Array.from({length:n},(_,i)=>i%3)},sym);
  const {program}=autoIndices(p,sym);
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  for (let i=0;i<48;i++) program.functionsReferencing(8n);
  const before=getWasmCallCount('auto_structure.29');
  for(const limit of [0,2,4]) {
    const actual=program.functionsReferencing(9n,1n,limit,true);
    const manual=p.functionsReferencing(9n,1n,limit,true);
    assert.deepEqual(actual,manual);
    assert.equal(actual.queryLimited,manual.queryLimited);
  }
  assert.deepEqual(program.functionsReferencing(8n),p.functionsReferencing(8n));
  assert.equal(getWasmCallCount('auto_structure.29'),before);
  assert.deepEqual(program.functionsReferencing(8n,2n),p.functionsReferencing(8n,2n));
});

test('REG-OWNER-PAGES: older explicit owners, unknown gaps and exact starts survive page splits',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const funcs=BigUint64Array.from({length:49154},(_,i)=>origin+BigInt(i)*16n);
  const ends=new BigUint64Array(funcs.length);
  ends[0]=origin+128n;
  ends[2]=funcs[2]+1n;
  const sym=new SymbolIndex({funcs,funcEnds:ends});
  const source=new ProgramIndex({},sym);
  const {program}=autoIndices(source,sym);
  const input=[origin-1n,origin,origin+35n,funcs.at(-1),funcs.at(-1)+4n,funcs[1]+4n];
  const sites=Array.from({length:32769},(_,i)=>input[i%input.length]);
  const expected=input.map(site=>source.functionStartOf(site));
  const actual=program[Symbol.for('hex.autoIndex')].ownersFor(program,sites);
  assert.deepEqual(actual,sites.map((_,i)=>expected[i%expected.length]));
});

test('REG-INDEX-TRAFFIC: stable equal targets across sort and count windows use one native directory', async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const high=0xffffffffffffffffn, to=new BigUint64Array(524292).fill(origin);
  to[0]=high; to[524287]=0n; to[524288]=high; to[524289]=1n;
  const sym=new SymbolIndex({funcs:BigUint64Array.of(origin)});
  const source=new ProgramIndex({callTo:to,callFrom:new BigUint64Array(to.length)},sym,null);
  const {program}=autoIndices(source,sym), order=program._callToOrder();
  assert.deepEqual([...order.slice(0,4)],[524287,524289,1,2]);
  assert.deepEqual([...order.slice(-5)],[524286,524290,524291,0,524288]);
  const targets=[origin,high,0n,1n,2n];
  const index=program[Symbol.for('hex.autoIndex')];
  const before=getWasmCallCount('auto_structure.29');
  assert.deepEqual([...index.callCounts(program,targets)],[524288,2,1,1,0]);
  assert.deepEqual(targets.map(k=>program.callCountOf(k)),[524288,2,1,1,0]);
  assert.equal(getWasmCallCount('auto_structure.29'),before);
  program.callCountOf=()=>12;
  assert.equal(index.callCounts(program,targets),null);
});

test('REG-OWNER-RESIDENT: shared reset, replacing extents and forced JS preserve engine isolation',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const funcs=BigUint64Array.from({length:4096},(_,i)=>origin+16n*BigInt(i));
  const sym=new SymbolIndex({funcs});
  const {program,symbols}=autoIndices(new ProgramIndex({},sym,null),sym);
  const before=getWasmCallCount('auto_structure.39');
  const site=origin+8n;
  assert.equal(symbols.functionStartAt(site),origin);
  const ex=getHexEngineExports(),ptr=ex.hex_engine_scratch_alloc(262144);
  try {
    assert.ok(ptr);
    new Uint8Array(ex.memory.buffer,ptr,262144).fill(255);
  } finally { ex.hex_engine_scratch_reset(); }
  assert.deepEqual(program[Symbol.for('hex.autoIndex')].ownersFor(program,Array(256).fill(site)),Array(256).fill(origin));
  assert.equal(getWasmCallCount('auto_structure.39')-before,2);
  sym.funcEnds=new BigUint64Array(funcs.length);
  sym.funcEnds[0]=origin+4n;
  assert.equal(symbols.functionStartAt(site),null);
  const saved=globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE='js';
    assert.throws(()=>symbols.functionStartAt(site),{code:'AUTO_WASM_REQUIRED'});
  } finally {
    if (saved==null) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE=saved;
  }
  for (const [op,n,m,flags] of [[28,1,0,4],[39,1,0xffffffff,1],[40,1,0xffffffff,1]]) {
    const ptr=ex.hex_engine_scratch_alloc(32);
    try { assert.equal(ex.hex_auto_structure(ptr,op===28 ? 24 : 32,op,n,m,flags),-1); }
    finally { ex.hex_engine_scratch_reset(); }
  }
});

test('REG-INDEX-COLD: a single call or reference query avoids allocating a full run index',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const targets=BigUint64Array.from({length:32768},(_,i)=>origin+BigInt(i));
  const p=new ProgramIndex({callFrom:targets,callTo:targets,refFrom:targets,refTo:targets,
    refKind:new Uint8Array(targets.length)},null);
  const {program}=autoIndices(p,null);
  const before=getWasmCallCount('auto_structure.40');
  assert.equal(program.callCountOf(origin),1);
  assert.deepEqual(program.functionsReferencing(origin-1n),p.functionsReferencing(origin-1n));
  assert.equal(getWasmCallCount('auto_structure.40'),before);
});

test('REG-SITE-WINDOW: resolve 65537 ranges once and reject malformed bulk windows',async()=>{
  const {resolveSites}=await import('../js/analysis/auto-structure-wasm.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const functions=Array.from({length:65537},(_,i)=>({start:BigInt(4*i),end:BigInt(4*i+3)}));
  Object.defineProperty(functions,Symbol.for('hex.normalizedFunctions'),{value:true});
  const before=getWasmCallCount('auto_structure.3'),hits=[];
  resolveSites([{off:1n},{off:3n},{off:262144n}],{functions,textVa:0n},
    (owner,_hit,_known,index)=>hits.push([owner,index]));
  assert.deepEqual(hits,[[0n,0],[262144n,65536]]);
  assert.equal(getWasmCallCount('auto_structure.3')-before,1);
  const ex=getHexEngineExports(), p=ex.hex_engine_scratch_alloc(128);
  try {
    for(const [op,n,m,f] of [[41,0xffffffff,1,0],[41,7,9,1],[41,8,8,2],[42,3,2,0]]) {
      new Uint32Array(ex.memory.buffer,p,32).fill(0);
      assert.equal(ex.hex_auto_structure(p,128,op,n,m,f),-1);
    }
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-ADDRESS-COLUMNS: native sort and merge return full keys and stable global row numbers', () => {
  const ex=getHexEngineExports(), ptr=ex.hex_engine_scratch_alloc(128);
  try {
    const max=0xffffffffffffffffn;
    const keys=new BigUint64Array(ex.memory.buffer,ptr+8,10);
    const rows=new Uint32Array(ex.memory.buffer,ptr+8+8*5,5);
    keys.set([max,origin,0n,origin,1n]);
    assert.equal(ex.hex_auto_structure(ptr,88,28,5,100,5),0);
    assert.deepEqual([...keys.subarray(0,5)],[0n,1n,origin,origin,max]);
    assert.deepEqual([...rows],[102,104,101,103,100]);
    // A four-cycle must not overwrite an unread half. Also exercise
    // skipping a constant low or high half and a non-zero row base.
    for (const step of [1n,1n<<32n,0x100000001n]) {
      const input=[3n,1n,2n,2n,4n].map(v=>origin+v*step);
      keys.set(input);
      assert.equal(ex.hex_auto_structure(ptr,88,28,5,100,5),0);
      assert.deepEqual([...keys.subarray(0,5)],[1,2,3,0,4].map(i=>input[i]));
      assert.deepEqual([...rows],[101,102,103,100,104]);
    }
    keys.set([origin,max,1n,origin,max]);
    const ids=new Uint32Array(ex.memory.buffer,ptr+8+16*5,10);
    ids.set([100,101,200,201,202]);
    assert.equal(ex.hex_auto_structure(ptr,128,28,5,2,6),0);
    assert.deepEqual([...new Uint32Array(ex.memory.buffer,ptr,2)],[2,2]);
    assert.deepEqual([...keys.subarray(5,9)],[1n,origin,origin,max]);
    assert.deepEqual([...ids.subarray(5,9)],[200,100,201,101]);
    for (const [bytes,split,mode] of [[88,0x7fffffff,5],[84,0,5],[128,5,6],[128,0,6],[124,2,6]]) {
      assert.equal(ex.hex_auto_structure(ptr,bytes,28,5,split,mode),-1);
    }
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-ADDRESS-DISTINCT: full dictionaries spill and corrupt expansion metadata is rejected', () => {
  const cap=65536, n=cap+1, bytes=8+8*n+20*cap;
  const ex=getHexEngineExports(), ptr=ex.hex_engine_scratch_alloc(bytes);
  try {
    const data=new Uint32Array(ex.memory.buffer,ptr,bytes/4);
    const keys=new BigUint64Array(ex.memory.buffer,ptr+8,n);
    const run=mode=>ex.hex_auto_structure(ptr,bytes,28,n,0,mode);
    for (let i=0;i<n;i++) keys[i]=BigInt(i);
    assert.equal(ex.hex_auto_structure(ptr,bytes-4,28,n,0,7),-1);
    assert.equal(run(7),0);
    assert.equal(data[0],0);
    assert.equal(run(8),-1);
    keys.fill(origin);
    assert.equal(run(7),0);
    assert.equal(data[0],1);
    const ids=2+2*n+3*cap;
    data[ids]=1;
    assert.equal(run(8),-1);
    data[ids]=0;
    data[ids-cap]=n+1;
    assert.equal(run(8),-1);
    data[ids-cap]=n;
    assert.equal(run(8),0);
    assert.equal(data[ids],n);
    assert.ok(keys.every(key=>key===origin));
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-OWNER-SMALL: standard queries share a resident lease even for a short mixed batch', async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const funcs=BigUint64Array.from({length:4096},(_,i)=>origin+16n*BigInt(i));
  const sym=new SymbolIndex({funcs});
  const sites=[origin,origin+3n,origin+4n,origin+8n,funcs.at(-1)+4n,origin-1n,0x10000000000000000n];
  const source=new ProgramIndex({refFrom:BigUint64Array.from(sites.slice(0,6)),
    refTo:new BigUint64Array(6).fill(origin),refKind:new Uint8Array(6)},sym,null);
  const {program}=autoIndices(source,sym);
  const index=program[Symbol.for('hex.autoIndex')];
  const before=getWasmCallCount('auto_structure.39');
  assert.deepEqual(index.ownersFor(program,sites),sites.map(va=>source.functionStartOf(va)));
  assert.equal(getWasmCallCount('auto_structure.39')-before,1);
  assert.deepEqual(program.functionsReferencing(origin,1n,12,true),source.functionsReferencing(origin,1n,12,true));
  assert.equal(getWasmCallCount('auto_structure.39')-before,2);
  const saved=globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE='js';
    assert.throws(()=>index.ownersFor(program,sites),{code:'AUTO_WASM_REQUIRED'});
    assert.throws(()=>index.order(source.refTo),{code:'AUTO_WASM_REQUIRED'});
    assert.equal(source.functionStartOf(sites[1]),origin);
  } finally {
    if (saved==null) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE=saved;
  }
  program.functionStartOf=()=>4n;
  assert.equal(index.ownersFor(program,sites),null);
});

test('REG-STRUCTURE-GROUPS: sort independent columns in one lease and compact only within each group',async()=>{
  const {sortedAddressGroups,sortedWordGroups,sortedWords,sortObjects}=await import('../js/analysis/auto-structure-wasm.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const words=[[],['A','','A','a','🐞','日本語','\udfff'],['A','A'],['',''],['z','z','A']];
  const vas=[[],[origin,1n,origin,0xffffffffffffffffn],[0n],[],[2n,0n]];
  const start=getWasmCallCount('auto_structure.43'), text=getWasmCallCount('auto_structure.44');
  assert.deepEqual(sortedAddressGroups(vas.map(group=>group.values())),vas.map(group=>group.slice().sort((a,b)=>Number(a-b))));
  assert.deepEqual(sortedWordGroups(words.map(group=>group.values())),words.map(group=>group.slice().sort()));
  assert.deepEqual(sortedWordGroups(words,true),words.map(group=>[...new Set(group.filter(Boolean))].sort()));
  assert.equal(getWasmCallCount('auto_structure.43')-start,1);
  assert.equal(getWasmCallCount('auto_structure.44')-text,2);
  const names=Array.from({length:65539},(_,i)=>['','z','a','A'][i%4]);
  assert.deepEqual(sortedWords(names,true),['A','a','z']);
  const items=Array.from({length:65539},(_,i)=>({va:origin+BigInt(i%3),i}));
  assert.deepEqual(sortObjects(items),items.slice().sort((a,b)=>Number(a.va-b.va)));
  const saved=globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE='js';
    assert.throws(()=>sortedWordGroups(words),{code:'AUTO_WASM_REQUIRED'});
    assert.throws(()=>sortedAddressGroups(vas),{code:'AUTO_WASM_REQUIRED'});
  } finally {
    if (saved==null) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE=saved;
  }
});

test('REG-CLUSTER-COLUMNS: exact odd targets, masked aliases, containment, budget and custom starts',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const funcs=BigUint64Array.from({length:4096},(_,i)=>origin+16n*BigInt(i));
  funcs[17]=funcs[16]+1n;
  const ends=BigUint64Array.from(funcs,x=>x+4n);
  ends[0]=funcs[3];
  const symbols=new SymbolIndex({funcs,funcEnds:ends});
  const refTo=new BigUint64Array(8195).fill(origin-1n), refFrom=new BigUint64Array(refTo.length).fill(origin+24n);
  refTo[0]=funcs[17];
  refTo[8191]=funcs[18]+1n;
  refTo[8192]=funcs[19]+3n;
  refTo[8193]=funcs[20];
  refFrom[8193]=origin-1n;
  refTo[8194]=funcs[21];
  const source=new ProgramIndex({refFrom,refTo,refKind:new Uint8Array(refTo.length)},symbols);
  source.callCountOf=()=>500;
  const cxxRtti={byFunction:new Map([[origin,{primaryOwner:'One'}]])};
  const {program}=autoIndices(source,symbols);
  const run=(native,left=Infinity)=>discoverCocitationHubClusters({
    cxxRtti,program:native ? program : source,...native ? automatic : {},budget:{trySpend:()=>--left>=0},
  });
  const before=getWasmCallCount('auto_structure.45');
  const all=run(true);
  assert.equal(getWasmCallCount('auto_structure.45')-before,2);
  assert.deepEqual(all,run(false));
  assert.deepEqual(all.excludedHighFanIn.map(row=>row.addr),[funcs[17],funcs[18],funcs[21]]);
  for (const left of [0,1,8191,8192,8194]) assert.deepEqual(run(true,left),run(false,left));
  ends[0]=origin+4n;
  symbols.funcEnds=ends.slice();
  assert.deepEqual(run(true),run(false));
  const last=getWasmCallCount('auto_structure.45');
  let reads=0;
  symbols.isFunctionStart=()=>{ ++reads; return false; };
  assert.deepEqual(run(true).excludedHighFanIn,[]);
  assert.ok(reads>=refTo.length);
  assert.equal(getWasmCallCount('auto_structure.45'),last);
});

test('REG-SITE-RESIDENT and REG-REGION-COLUMN: alternating tables preserve gaps, first region and snapshots',async()=>{
  const {autoIndices,siteResolver}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const funcs=BigUint64Array.from({length:4096},(_,i)=>origin+16n*BigInt(i));
  const sym=new SymbolIndex({funcs});
  const regions=[{vmAddr:origin,size:32n},{vmAddr:origin,size:64n}];
  const {program,symbols}=autoIndices(new ProgramIndex({regions},sym),sym);
  const index=program[Symbol.for('hex.autoIndex')];
  const before=getWasmCallCount('auto_structure.46');
  const page=index.rangePage(program,funcs,0,funcs.length);
  assert.equal(getWasmCallCount('auto_structure.46')-before,1);
  assert.equal(page(0).region,program.regions[0]);
  assert.equal(page(2).region,program.regions[1]);
  assert.equal(page(4).region,null);
  const ranges=Array.from(funcs,start=>({start,end:start+8n}));
  const resolve=siteResolver(ranges,origin);
  const input=Array(8192).fill({off:8n});
  input[0]={off:16n,hit:'one'};
  input[1]={off:0x8000000000000000n,hit:'overflow'};
  input[8191]={off:65527n,hit:'last'};
  const hits=[], visit=(va,id,ok,i)=>hits.push([va,id,ok,i]);
  const start=getWasmCallCount('auto_structure.47');
  resolve(input,visit);
  assert.deepEqual(hits,[[funcs[1],'one',true,1],[funcs.at(-1),'last',true,4095]]);
  ranges[1].end=funcs[1]+1n;
  assert.equal(symbols.functionStartAt(origin+2n),origin);
  resolve([{off:17n,hit:'snapshot'}],visit);
  assert.equal(getWasmCallCount('auto_structure.47')-start,2);
  assert.deepEqual(hits.at(-1),[funcs[1],'snapshot',true,1]);
  assert.equal(symbols.functionStartAt(origin+2n),origin);
  siteResolver(ranges,origin)(input.map(()=>({off:17n})),visit);
  assert.equal(hits.length,3);
});

test('REG-STRUCTURE-GROUPS: malformed boundaries, lengths and truncated query columns fail closed',()=>{
  const ex=getHexEngineExports(), ptr=ex.hex_engine_scratch_alloc(128);
  try {
    const data=new Uint32Array(ex.memory.buffer,ptr,32);
    for (const [op,words,n,m,flags,head] of [
      [43,6,1,2,0,[2,1]], [44,9,1,2,0,[2,1]], [44,8,1,1,0,[1,1]],
      [43,6,1,1,1,[1]], [44,8,1,1,2,[1]], [45,15,1,1,0,[]],
      [46,7,1,1,0,[]], [47,7,1,1,0,[]],
    ]) {
      data.fill(0);
      data.set(head);
      assert.equal(ex.hex_auto_structure(ptr,4*words,op,n,m,flags),-1);
      assert.equal(ex.hex_auto_structure(ptr,4*words,op,0xffffffff,m,flags),-1);
    }
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-INDEX-COLD a dense call page crosses the existing probe budget before any scalar searches',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const addresses=BigUint64Array.from({length:32768},(_,i)=>origin+BigInt(i));
  const {program}=autoIndices(new ProgramIndex({callFrom:addresses,callTo:addresses},null),null);
  const index=program[Symbol.for('hex.autoIndex')];
  const order=program._callToOrder();
  const sparse=new Array(5120);
  sparse[0]=origin;
  sparse[18]=null;
  assert.equal(index.callCounts(program,sparse,false)[0],1);
  assert.equal(order[Symbol.for('hex.autoIndex')].counts,undefined);
  const batch=Array.from(addresses.subarray(0,85));
  batch.push(origin-1n,origin);
  const before=getWasmCallCount('auto_structure.29');
  assert.deepEqual([...index.callCounts(program,batch,false)],batch.map(k=>k===origin-1n ? 0 : 1));
  assert.equal(getWasmCallCount('auto_structure.29'),before);
  assert.equal(order[Symbol.for('hex.autoIndex')].counts.size,addresses.length);
});

test('REG-REF-ORDINAL: a late first encounter can start a sorted run on an earlier page', async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const n=65560;
  const refFrom=BigUint64Array.from({length:n},(_,i)=>origin+BigInt(i));
  const key=refFrom[16383];
  refFrom[16383]=0xffffffffffffffffn;
  refFrom[n-1]=key;
  refFrom[n-2]=key;
  const provider={functionCount:1,functionStartAt:site=>site};
  const source=new ProgramIndex({refFrom,refTo:new BigUint64Array(n).fill(9n),
    refKind:Uint8Array.from({length:n},(_,i)=>i%3)},provider);
  const {program}=autoIndices(source,provider);
  for (const limit of [3,n]) {
    const actual=program.functionsReferencing(9n,1n,limit,true);
    const expected=source.functionsReferencing(9n,1n,limit,true);
    assert.deepEqual(actual,expected);
    assert.equal(actual.queryLimited,expected.queryLimited);
  }
});

test('REG-RANGE-ALIGN: columns use explicit ends and reject mismatched or split duplicate starts',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const funcs=BigUint64Array.of(origin,origin+4n,origin+4n,origin+16n);
  const funcEnds=BigUint64Array.of(origin+4n,0n,origin+8n,0n);
  const symbols=new SymbolIndex({funcs,funcEnds});
  const {program}=autoIndices(new ProgramIndex({},symbols),symbols);
  const index=program[Symbol.for('hex.autoIndex')];
  const page=index.rangePage(program,funcs,2,2);
  assert.deepEqual([...page.ends],[origin+8n,0n]);
  assert.deepEqual([...page.codes],[1,1]);
  assert.equal(page.bounds,program._regionBounds);
  assert.equal(page(0).end,origin+8n);
  assert.equal(index.rangePage(program,funcs,0,2),null);
  assert.equal(index.rangePage(program,BigUint64Array.of(origin+1n),0,1),null);
});

test('REG-REF-ORDINAL: invalid original indices and fabricated carries are rejected',()=>{
  const ex=getHexEngineExports(), ptr=ex.hex_engine_scratch_alloc(64);
  try {
    const data=new Uint32Array(ex.memory.buffer,ptr,16);
    for (const [count,ordinal,start,at] of [[0,0,0,8],[1,8,0,0],[1,0,1,0],[2,0,0,0]]) {
      data.fill(0);
      data.set([count,ordinal,start],3);
      data[12]=at;
      assert.equal(ex.hex_auto_structure(ptr,64,35,1,1,8),-1);
    }
    data.fill(0);
    assert.equal(ex.hex_auto_structure(ptr,60,35,1,1,8),-1);
    assert.equal(ex.hex_auto_structure(ptr,20,36,1,1,2),-1);
    assert.equal(ex.hex_auto_structure(ptr,16,36,1,1,0),-1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-FIELD-RAW: classify once before shared-owner fan-out and reject malformed offsets',async()=>{
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const cxxRtti={classes:['A','B'].map(className=>({className,methods:[{fnVa:origin}]}))};
  const accessesByFunc=new Map([[origin,[
    {kind:' READ_WRITE ',offset:8,get disp(){assert.fail('unused disp');},get isFloat(){assert.fail('unused float');}}, {kind:'STORE',disp:8n},
    {kind:'write\0',offset:8}, {kind:'write',offset:'8',disp:8}, {offset:1n<<64n},
    {kind:'readWrite',offset:0x10000000}, {kind:'rmw',offset:Infinity},
  ]]]);
  const rmw=[{funcVa:origin,disp:12,isFloat:true,
    get offset(){assert.fail('unused offset');},get typeHint(){assert.fail('unused hint');}}];
  const before=getWasmCallCount('auto_structure.48');
  const result=compareFields({cxxRtti,accessesByFunc,rmw});
  for (const name of ['A','B']) {
    const [first,second,last]=result.layouts.get(name).fields;
    assert.deepEqual([first.reads,first.writes,second.typeHint,last.offset],[2,2,'float',0x10000000]);
  }
  assert.equal(getWasmCallCount('auto_structure.48')-before,1);
});

test('REG-HUB-SAMPLES: unique four names and addresses survive a repeated reference page',async()=>{
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const data=graph(), {program}=data;
  data.cxxRtti.byFunction.get(program.refFrom[0]).primaryOwner='あ'.repeat(150);
  for (const key of ['refFrom','refTo']) program[key]=BigUint64Array.from([...Array(8193).fill(program[key][0]),...program[key]]);
  const before=getWasmCallCount('auto_structure.43');
  const result=discoverCocitationHubClusters({...data,...automatic});
  assert.deepEqual(result,discoverCocitationHubClusters(data));
  assert.deepEqual(result.clusters[0].anchors,['1','A','b','z']);
  assert.ok(getWasmCallCount('auto_structure.43')>before);
});

test('REG-ADDRESS-DISTINCT: a large repeated target column stays in one lease with reusable counts',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const n=847541, to=new BigUint64Array(n);
  for (let i=0;i<n;++i) to[i]=origin+BigInt((n-1-i)%65536);
  const {program}=autoIndices(new ProgramIndex({callTo:to,callFrom:new BigUint64Array(n)},null,null),null);
  const before=getWasmCallCount('auto_structure.28'), counts=getWasmCallCount('auto_structure.40');
  const order=program._callToOrder(), state=program[Symbol.for('hex.autoIndex')];
  assert.equal(getWasmCallCount('auto_structure.28')-before,1);
  assert.deepEqual([...state.callCounts(program,[origin,origin+65535n,0n])],[13,12,0]);
  assert.equal(getWasmCallCount('auto_structure.40'),counts);
  for (let i=1;i<n;++i) {
    const a=order[i-1], b=order[i];
    if (to[a]>to[b] || (to[a]===to[b] && a>=b)) assert.fail('unstable row '+i);
  }
});

test('REG-MSG-COLUMN: sparse dispatch names retain source order, exact Unicode and one read per target',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const names=['x'.repeat(1048576),'objc_msgSend$coin','objc_msgSendSuper2$coin',
    '_objc_msgSendSuper2_noarg_stret','objc_msgSend$\udfff','objc_msgSend$bad\u2029',
    'obXXXXXXSend','_objc_msgSendSuper3','objc_msgSend$','objc_msgSend','_objc_msgSendSuper$🐞'];
  const starts=names.map((_,i)=>origin+BigInt(i));
  const to=BigUint64Array.from([...starts,...starts].reverse());
  const reads=[], provider={nameAt(a){reads.push(a);return names[Number(a-origin)];}};
  const source=new ProgramIndex({callTo:to,callFrom:to},provider);
  const read=()=>autoIndices(source,provider).program._objcMsgSendIndex();
  const before=getWasmCallCount('auto_structure.49');
  const actual=read();
  assert.deepEqual(reads,starts);
  assert.deepEqual(actual,source._objcMsgSendIndex());
  assert.deepEqual(actual.stubsBySelector.get('coin'),starts.slice(1,3));
  assert.equal(getWasmCallCount('auto_structure.49')-before,2);
  names[0]+='!';
  assert.throws(read,{code:'AUTO_WASM_REQUIRED'});
});

test('REG-BAND-REUSE: reuse native symbol extents for exact starts only, including misses',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const funcs=BigUint64Array.from({length:256},(_,i)=>origin+16n*BigInt(i));
  const sym=new SymbolIndex({funcs,regions:[{vmAddr:origin,size:2048n,exec:true},
    {vmAddr:funcs[3],size:32n,exec:true}]});
  const {symbols}=autoIndices(null,sym);
  assert.equal(symbols.functionAt(origin).start,origin);
  const before=getWasmCallCount('auto_structure.30');
  for(const va of funcs) assert.equal(symbols._functionRegion(va),sym._functionRegion(va));
  assert.equal(getWasmCallCount('auto_structure.30'),before);
  assert.equal(symbols._functionRegion(origin+1n),sym._functionRegion(origin+1n));
  sym.setFunctionRegions([{vmAddr:funcs[10],size:20n,exec:true}]);
  assert.equal(symbols._functionRegion(origin),null);
  assert.equal(symbols._functionRegion(funcs[10]),sym._functionRegion(funcs[10]));
});

test('REG-MSG-COLUMN: reject corrupt sparse ordinals and truncated UTF-16 before projecting selectors',()=>{
  const ex=getHexEngineExports(), ptr=ex.hex_engine_scratch_alloc(64);
  try {
    const data=new Uint32Array(ex.memory.buffer,ptr,16);
    data.set([0,98|83<<16,111|103<<16,98|83<<16,97|83<<16]);
    assert.equal(ex.hex_auto_structure(ptr,20,49,4,0,0),0);
    assert.deepEqual([...data.subarray(0,4)],[3,0,1,2]);
    for (const [bytes,n,m,mode,rows] of [[20,0xffffffff,0,0,[]],[20,4,0,2,[]],
        [28,2,4,1,[2,0,0,2,2]],[28,2,4,1,[2,1,0,2,2]],[28,2,4,1,[2,1,2,2,2]],
        [28,2,4,1,[2,0,1,2,1]],[28,2,4,1,[2,0,1,2,3]],[24,2,4,1,[2,0,1,2,2]]]) {
      data.set(rows);
      assert.equal(ex.hex_auto_structure(ptr,bytes,49,n,m,mode),-1);
    }
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-FIELD-LINKS: sparse native projection preserves large group lengths, member slots and mask precedence',()=>{
  const ex=getHexEngineExports(), n=140000, bytes=4*(10+7*n);
  const ptr=ex.hex_engine_scratch_alloc(bytes);
  try {
    const data=new Uint32Array(ex.memory.buffer,ptr,bytes/4);
    // All but the last row are canonical. Name and property both match
    // on the last row. The weak name takes precedence over exact property.
    const start=data.length-(n+8);
    data.set([n,0],start);
    data.fill(4,start+2,data.length-7);
    data.set([0xc000,1,0,0,1,1,1],data.length-7);
    const run=(masks=2,count=n)=>ex.hex_auto_rank_fields(ptr,bytes,1,count,masks,0,0xc1c00000,1,0);
    assert.equal(run(),(n<<8)|225);
    assert.equal(data[0]>>>10,n);
    assert.equal(data[2],1);
    const last=data[(n-1)*3+1];
    assert.equal(last&0x3ffff,n-1);
    assert.equal(last>>>29,1);
    assert.equal((last>>>18)&48,48);
    assert.equal(run(2,n+1),-1);
    assert.equal(run(2*n+1),-1);
    data.fill(0);
    data.set([n,0],start);
    assert.equal(run(),-1,'unconsumed mask triples');
    data.set([n,0,0x4000],data.length-n-2);
    assert.equal(run(0),-1,'absent mask');
    assert.equal(ex.hex_auto_rank_fields(ptr,bytes-4,1,n,2,0,0xc1c00000,1,0),-1);
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-EXTENT-COLUMNS: typed starts share lookahead, partial declared ends and rightmost duplicates',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const funcs=BigUint64Array.from({length:8196},(_,i)=>origin+BigInt(i)*8n);
  funcs[8192]=funcs[8191];
  const funcEnds=new BigUint64Array(8193);
  funcEnds[8190]=funcs[8193]+1n;
  funcEnds[8192]=funcs[8193]-1n;
  const sym=new SymbolIndex({funcs,funcEnds});
  const {symbols}=autoIndices(null,sym);
  const before=getWasmCallCount('auto_structure.50');
  for (const i of [0,8190,8191,8192,8193,8194,8195]) {
    for (const d of [0n,1n,7n]) {
      const va=funcs[i]+d;
      assert.deepEqual(symbols.functionAt(va),sym.functionAt(va));
      assert.equal(symbols.functionStartAt(va),sym.functionStartAt(va));
    }
  }
  assert.equal(getWasmCallCount('auto_structure.50')-before,2);
  const probes=getWasmCallCount('auto_structure.29');
  assert.equal(symbols.nextFunctionStart(funcs[8191]),funcs[8193]);
  assert.equal(getWasmCallCount('auto_structure.29'),probes);
  const ex=getHexEngineExports(), p=ex.hex_engine_scratch_alloc(64);
  try {
    for (const [size,n,m,flags] of [[56,0,0,1],[56,1,0,4],[52,1,0,0],[56,1,0xffffffff,0],[56,0xffffffff,0,0]])
      assert.equal(ex.hex_auto_structure(p,size,50,n,m,flags),-1);
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-ACCESSOR-LINKS: packed selector IDs keep evidence distinct from address presence',()=>{
  const ex=getHexEngineExports(), bytes=32+4*(2+4+6+3)+2;
  const p=ex.hex_engine_scratch_alloc(bytes);
  try {
    const input=new Uint32Array(ex.memory.buffer,p+32,15);
    function run(second) {
      input.set([1,2,1,0,1,1,0,0,2,1,second,2,0,0,1]);
      new Uint16Array(ex.memory.buffer,p+bytes-2,1)[0]=120;
      return ex.hex_auto_rank_fields(p,bytes,1,1,2,2,0xa0000004,0,0);
    }
    assert.equal(run(3),1);
    assert.deepEqual([...new Uint8Array(ex.memory.buffer,p,2)],[1,1]);
    assert.deepEqual([...input.subarray(2,5)],[0,2,2]);
    assert.equal(run(5),-1,'selector ID past dictionary');
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-EXTENT-READS: dynamic end columns are observed once per row before binding the cache',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const funcs=BigUint64Array.of(origin,origin+8n,origin+16n);
  const sym=new SymbolIndex({funcs});
  let reads=0;
  Object.defineProperty(sym,'funcEnds',{get(){
    const values=new BigUint64Array(3);
    if (reads<3) values[reads]=funcs[reads]+4n;
    ++reads;
    return values;
  }});
  const {symbols}=autoIndices(null,sym);
  const {ends}=symbols[Symbol.for('hex.autoIndex')].extents(symbols);
  assert.deepEqual([...ends],[origin+4n,origin+12n,origin+20n]);
  assert.equal(reads,4);
});
