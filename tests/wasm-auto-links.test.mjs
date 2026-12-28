import test from 'node:test';
import assert from 'node:assert/strict';
import { linkWasmStructuralHints, extractCallGraphFromProgram } from '../js/analysis/wasm-suite.js';
import { CALL_GRAPH_NODE_LIMIT } from '../js/analysis/auto-structure-wasm.js';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

test('ADRP survives a batch boundary, uses innermost matching interval and is killed by a branch', () => {
  const textVa = 0x10000n, chunk = 131072;
  const words = new Uint32Array(chunk + 16);
  const page = (textVa + BigInt((chunk - 1) * 4)) & ~4095n;
  words.set([0x90000008, 0x91048100, 0x14000000, 0x91040100], chunk - 1);
  const opts = {
    codeBytes: new Uint8Array(words.buffer), textVa,
    functions: [{ start: textVa, end: textVa + BigInt(words.byteLength) }],
    constTables: [{ va: page, byteLen: 512, kind: 1 }, { va: page + 0x120n, byteLen: 8, kind: 2 }],
  };
  const before = getWasmCallCount('auto_const_refs');
  const ref = linkWasmStructuralHints({ ...opts, engine: 'js' });
  assert.equal(getWasmCallCount('auto_const_refs'), before);
  const result = linkWasmStructuralHints(opts);
  assert.deepEqual(result, ref);
  assert.equal(getWasmCallCount('auto_const_refs'), before + 2);
  assert.equal(result.stats.constTableLinks, 1);
  assert.equal(result.byFunction['0x10000'].constTableRefs[0].tableVa, page + 0x120n);
  assert.equal(linkWasmStructuralHints({ ...opts, maxInsns: chunk }).stats.constTableLinks, 0);
});

function compare(funcs, from, to, kinds, ends, batches = 1) {
  let resolutions = 0;
  const symbols = {
    funcs, functionCount: funcs.length, funcEnds: ends,
    _functionEnd(i) { resolutions++; return ends[i]; },
  };
  const program = {
    symbols, calleesOf: () => [], _regionBounds: [{ vmAddr: funcs[0], vmEnd: funcs.at(-1) + 64n }],
    callFrom: from, callTo: to, callKind: kinds,
  };
  const before = getWasmCallCount('auto_merge_calls');
  const ref = extractCallGraphFromProgram(program, symbols, { engine: 'js' });
  assert.equal(getWasmCallCount('auto_merge_calls'), before);
  resolutions = 0;
  const actual = extractCallGraphFromProgram(program, symbols);
  assert.deepEqual(actual, ref);
  assert.equal(getWasmCallCount('auto_merge_calls'), before + batches);
  if (ends) assert.equal(resolutions, funcs.length);
  return actual;
}

test('REG-AUTO-CALL-MERGE overlapping ranges keep full-width addresses and stable proven targets', () => {
  const a = 0xfedcba9876540000n, b = a + 16n, c = b + 16n;
  const graph = compare(BigUint64Array.of(a, b, c), BigUint64Array.of(a, b, b, b, c),
    BigUint64Array.of(b, b, a, c, c), Uint8Array.of(0, 1, 2, 7, 0), [c, c, c + 16n]);
  assert.deepEqual([...graph.edgeSrc], [0, 0, 1, 1, 2]);
  assert.deepEqual([...graph.edgeDst], [1, 0, 1, 0, 2]);
});

test('only distinct proven calls count toward 200, including off-index targets', () => {
  const funcs = BigUint64Array.of(4096n, 4128n, 4160n);
  const to = BigUint64Array.from({ length: 203 }, (_, i) => BigInt(i));
  to.set([0n, 888n, funcs[1], funcs[2]], 199);
  const kinds = new Uint8Array(to.length);
  kinds[200] = 7;
  const result = compare(funcs, new BigUint64Array(to.length).fill(funcs[0]), to, kinds);
  assert.deepEqual([...result.edgeDst], [1]);
});

test('cross-batch destinations use global node indices', () => {
  const funcs = BigUint64Array.from({ length: 16385 }, (_, i) => 4096n + BigInt(i * 8));
  const graph = compare(funcs, funcs, funcs.slice().reverse(), null, null, 2);
  assert.equal(graph.edgeDst[0], funcs.length - 1);
  assert.equal(graph.edgeDst.at(-1), 0);
});

test('oversized single caller reuses resolved ends on JS fallback', () => {
  const funcs = BigUint64Array.of(64n, 128n);
  const from = new BigUint64Array(65537).fill(64n);
  const graph = compare(funcs, from, from.slice().fill(128n), null, [128n, 132n], 0);
  assert.deepEqual([...graph.edgeDst], [1]);
});

test('link exports reject invalid block addresses', () => {
  const ex = getHexEngineExports();
  assert.equal(ex.hex_auto_const_refs(0, 36, 1, 1, 0, 0n), -1);
  assert.equal(ex.hex_auto_merge_calls(0, 40, 1, 0, 1, 1, 1, 0), -1);
});

test('REG-AUTO-XREF addresses above 2^53, C++ bases, slot tags, overlap and scan policy stay native',async()=>{
  const {autoXref}=await import('../js/analysis/auto-xref-wasm.js');
  const textVa=0xfedcba9876540000n;
  const opts={textVa,codeBytes:new Uint8Array(Uint32Array.of(0x90000008,0x91048100,0x14000000,0x91040100).buffer),
    functions:[textVa+8n,{start:textVa,name:'outer'},{start:textVa,size:8}],
    constTables:[{va:textVa,byteLen:512,kind:1},{va:textVa+0x120n,byteLen:8,kind:2}],
    vtables:[{firstFnVa:textVa},{firstFnVa:textVa+2n}],
    cxxRtti:{byFunction:new Map([[textVa,{primaryOwner:'Child',isVtableRef:true,primaryRttiVa:99n}]]),
      classes:[{className:'Child',baseClassNames:['Other']}],byRttiVa:new Map([[99n,{baseClassNames:['Parent']}]])}};
  for (const changes of [{},{arch:'x86_64'},{maxInsns:1},{maxInsns:NaN},{functions:[]}]) {
    const before=getWasmCallCount('auto_xref');
    const expected=linkWasmStructuralHints({...opts,...changes,engine:'js'});
    assert.deepEqual(linkWasmStructuralHints({...opts,...changes,autoWasm:true,autoXref}),expected);
    assert.ok(getWasmCallCount('auto_xref')>before);
  }
  assert.throws(()=>linkWasmStructuralHints({...opts,autoWasm:true}),{code:'AUTO_WASM_REQUIRED'});
  assert.notEqual(getHexEngineExports().hex_auto_xref(0,32,4,0,0),0);
});

test('REG-AUTO-XREF duplicate starts and repeated constant references spanning native batches retain first evidence',async()=>{
  const {autoXref}=await import('../js/analysis/auto-xref-wasm.js');
  const funcs=Array.from({length:16384},(_,i)=>BigInt(i*4));
  funcs.push({start:funcs.at(-1),size:8,name:'last'});
  const ranges=autoXref.normalize(funcs,null);
  assert.equal(ranges.length,16384);
  assert.deepEqual(ranges.at(-1),{start:65532n,end:65540n,name:'last'});
  const textVa=0x10000n,words=new Uint32Array(16390).fill(0x10000001);
  const opts={textVa,codeBytes:new Uint8Array(words.buffer),functions:[textVa],
    constTables:[{va:textVa,byteLen:words.byteLength,kind:1}]};
  const native=linkWasmStructuralHints({...opts,autoWasm:true,autoXref});
  assert.deepEqual(native,linkWasmStructuralHints({...opts,engine:'js'}));
  assert.equal(native.stats.constTableLinks,1);
});

test('REG-AUTO-SCAN native overlap handling and stable quality ties apply to all four scan types',async()=>{
  const {autoMerge,VTABLE,CONSTANT,JUMP,RMW}=await import('../js/analysis/auto-scan-merge.js');
  const {mergeVtableRuns,scanArm64RmwFields,scanConstTables}=await import('../js/analysis/wasm-suite.js');
  const vt=(vtableOff,entryCount,flags)=>({vtableOff,entryCount,flags,hasRtti:!!(flags&1),pacStripped:!!(flags&2)});
  const vtables=[vt(32,3,2),vt(16,3,1),vt(16,3,8),vt(28,3,8),vt(56,2,1)];
  assert.deepEqual(autoMerge(structuredClone(vtables),VTABLE,8),mergeVtableRuns(vtables,8));
  const ct=(startOff,byteLen)=>({startOff,byteLen,kind:3,stride:12,elemSize:4,elementCount:byteLen/12});
  assert.deepEqual(autoMerge([ct(4,36),ct(24,48),ct(0,36),ct(72,36)],CONSTANT),
    [ct(0,72),ct(4,36),ct(72,36)]);
  const jumps=[{brOff:8,flags:3},{brOff:0,flags:3},{brOff:8,flags:7},{brOff:8,flags:11}];
  assert.deepEqual(autoMerge(jumps,JUMP),[jumps[1],jumps[2]]);
  const pairs=[{loadOff:4,storeOff:16,flags:6},{loadOff:4,storeOff:16,flags:1},{loadOff:4,storeOff:20,flags:2}];
  assert.deepEqual(autoMerge(pairs,RMW),[pairs[1],pairs[2]]);
  const words=new Uint32Array(512);
  for(let i=0;i<500;i+=4) words.set([0xb9400408,0x11000508,0xb9000408,0xd65f03c0],i);
  const constants=Float32Array.from({length:512},(_,i)=>i+1);
  for (const [scan,source] of [[scanArm64RmwFields,words],[scanConstTables,constants]]) {
    const bytes=new Uint8Array(source.buffer);
    const before=getWasmCallCount('auto_scan_merge');
    const actual=scan(bytes,{autoWasm:true,chunkSize:512});
    assert.deepEqual(actual,scan(bytes,{chunkSize:512}));
    assert.ok(getWasmCallCount('auto_scan_merge')>before);
  }
});

test('REG-AUTO-SCAN sparse, invalid and empty edges retain original SCC identities and native role counts',async()=>{
  const {analyzeCallGraphMetrics}=await import('../js/analysis/wasm-callgraph-metrics.js');
  const {autoRoleCounts}=await import('../js/analysis/auto-scan-merge.js');
  for (const src of [[],[5,7,8,24,7,9],[2.25,4294967296,-1]]) {
    const dst=[7,5,9,13,8,5];
    const before=getWasmCallCount('callgraph');
    const native=analyzeCallGraphMetrics(20,src,dst,{autoWasm:true});
    const manual=analyzeCallGraphMetrics(20,src,dst,{engine:'js'});
    assert.equal(getWasmCallCount('callgraph'),before+1);
    assert.deepEqual(native,{...manual,engine:'wasm'});
    assert.equal(autoRoleCounts(native.role).recursiveCount,manual.role.filter(v=>v===4).length);
  }
});

test('REG-AUTO-SCAN dense constant runs exceed a single 8 MiB lease, without truncation or reordering',async()=>{
  const {autoMerge,CONSTANT}=await import('../js/analysis/auto-scan-merge.js');
  const n=350000;
  const input=Array.from({length:n},(_,i)=>({
    startOff:(n-1-i)*20,byteLen:16,kind:1,elemSize:4,stride:0,
  }));
  const result=autoMerge(input,CONSTANT);
  assert.equal(result.length,n);
  assert.ok(result.every((r,i)=>r===input[n-1-i] && r.startOff===20*i && r.elementCount===4));
});

test('REG-AUTO-SCAN carries unfinished intervals and stable duplicate winners across scratch windows',async()=>{
  const {autoMerge,VTABLE,CONSTANT,JUMP,RMW}=await import('../js/analysis/auto-scan-merge.js');
  const n=16384;
  const ct=(startOff,byteLen)=>({startOff,byteLen,kind:3,stride:12,elemSize:4});
  const runs=Array.from({length:n*2+1},(_,i)=>ct(i*12,36));
  const merged=autoMerge([ct(4,36),...runs.reverse()],CONSTANT);
  assert.equal(merged.length,2);
  assert.equal(merged[0].elementCount,2*n+3);
  assert.equal(merged[0].byteLen,(2*n+3)*12);
  assert.equal(merged[1].startOff,4);
  const vt=(vtableOff,entryCount,flags)=>({vtableOff,entryCount,flags});
  // The second page starts at 16. The first page's true end is 17 even
  // though its two whole entries would suggest an end of 16.
  const tables=[vt(0,2,1),...Array(n-1).fill(vt(1,2,0)),vt(16,3,2)];
  assert.deepEqual(autoMerge(tables,VTABLE,8),[{...vt(0,5,3),pacStripped:true}]);
  const jumps=[{brOff:8,flags:7},...Array(n-1).fill({brOff:8,flags:1}),{brOff:8,flags:11}];
  assert.equal(autoMerge(jumps,JUMP)[0],jumps[0]);
  const pair=flags=>({loadOff:4,storeOff:16,flags});
  // This preference is not associative. Reducing the second page first
  // would discard the flag-1 hit and incorrectly retain the first page.
  const pairs=[...Array(n).fill(pair(14)),pair(1),pair(6)];
  assert.deepEqual(autoMerge(pairs,RMW),[pairs.at(-1)]);
});

test('REG-AUTO-RANGES automatic call windows respect missing ends, overlapping regions and batch limits', () => {
  const base = 0xfedcba9800000000n;
  const funcs = BigUint64Array.of(base,base+4n,base+16n,base+20n);
  const symbols = {funcs,functionCount:4};
  const program = {symbols, _regionBounds:[], callFrom:funcs, callTo:funcs.slice().reverse(),
    functionRange(a) {
      if (a === base) return {end:base+8n};
      if (a === base+4n) return {end:a,region:{vmAddr:a,size:4n}};
      return null;
    },
    calleesOf() { throw Error('unexpected fallback'); },
  };
  const run = () => extractCallGraphFromProgram(program,symbols,{autoWasm:true});
  const graph = run();
  assert.deepEqual([...graph.edgeSrc],[0,0,1,2]);
  assert.deepEqual([...graph.edgeDst],[3,2,2,1]);
  program.callFrom = funcs.slice().reverse();
  assert.throws(run,{code:'AUTO_WASM_REQUIRED'});
  program.callFrom = new BigUint64Array(65537).fill(base);
  program.callTo = new BigUint64Array(65537).fill(base+4n);
  assert.throws(run,{code:'AUTO_WASM_REQUIRED'});
  program.callFrom[65536] = base+16n;
  assert.deepEqual([...run().edgeSrc],[0,2]);
});

test('REG-AUTO-XREF: sorted and unsorted symbol joins preserve duplicate precedence and refresh provider state',async()=>{
  const {autoXref}=await import('../js/analysis/auto-xref-wasm.js');
  const base=0x9123456700000000n;
  const funcs=BigUint64Array.of(base,base+8n,base+16n);
  const provider={funcs,addrs:BigUint64Array.of(base,base,base+8n),names:['','second','third'],renames:new Map()};
  const before=getWasmCallCount('auto_xref');
  assert.deepEqual(autoXref.normalize(provider,null).map(f=>f.name),[null,'third',null]);
  assert.ok(getWasmCallCount('auto_xref')-before>=4);
  provider.addrs[0]=base+16n;
  provider.names[2]='changed';
  provider.renames.set(String(base+16n),'renamed');
  assert.deepEqual(autoXref.normalize(provider,null).map(f=>f.name),['second','changed','renamed']);
  const vtables=[{firstFnVa:base+16n},{firstFnVa:base},{firstFnVa:base+16n}];
  const out=autoXref.link({functions:provider,vtables},()=>assert.fail('no code'));
  assert.equal(out.stats.vtableLinks,3);
  assert.equal(out.byFunction['0x'+(base+16n).toString(16)].vtableRefs.length,2);
});

test('REG-AUTO-RANGES indexed graph consumes a native page and observes custom range callbacks', async () => {
  const {SymbolIndex} = await import('../js/symbols.js');
  const {ProgramIndex} = await import('../js/program.js');
  const funcs = BigUint64Array.of(8n, 16n, 48n);
  const regions = [{vmAddr:8n,size:16n,exec:true},{vmAddr:48n,size:8n,exec:true}];
  const symbols = new SymbolIndex({funcs,regions});
  const program = new ProgramIndex({regions,callFrom:BigUint64Array.of(8n,20n,24n,48n),
    callTo:BigUint64Array.of(16n,48n,8n,8n)},symbols,regions[0]);
  const run = () => extractCallGraphFromProgram(program,symbols,{autoWasm:true});
  const graph = run();
  assert.deepEqual([...graph.edgeSrc],[0,1,2]);
  assert.deepEqual([...graph.edgeDst],[1,2,0]);
  let reads = 0;
  program.functionRange = start => { ++reads; return {end:start+1n}; };
  assert.deepEqual([...run().edgeSrc],[0,2]);
  assert.equal(reads,3);
});

test('REG-AUTO-RANGES #10180 provider receives an exclusive 2^64 end only for known ranges', () => {
  const top = 1n << 64n, start = top - 16n;
  const symbols = {funcs: BigUint64Array.of(start), functionCount: 1};
  const calls = [];
  let range;
  const program = {symbols, functionRange: () => range,
    calleesOf(a, b) { calls.push([a, b]); return [start]; }};
  const automatic = () => extractCallGraphFromProgram(program, symbols, {autoWasm: true});
  for (range of [{end: top}, {region: {vmAddr: start, size: 16n}}, {end: top - 1n}, null]) {
    const reference = extractCallGraphFromProgram(program, symbols, {engine: 'js'});
    calls.length = 0;
    const before = getWasmCallCount('auto_merge_calls');
    assert.deepEqual(automatic(), reference);
    assert.deepEqual(calls, range ? [[start, range.end ?? top]] : []);
    assert.deepEqual([...reference.edgeDst], range ? [0] : []);
    assert.equal(getWasmCallCount('auto_merge_calls'), before + 1);
    calls.length = 0;
  }
  for (range of [{end: top + 1n}, {region: {vmAddr: start, size: 17n}}]) {
    assert.throws(automatic, {code: 'AUTO_WASM_REQUIRED'});
    assert.deepEqual(calls, []);
  }
});

test('REG-AUTO-RANGES #10180 typed windows include UINT64_MAX only below an exclusive 2^64 end', () => {
  const top = 1n << 64n, start = top - 16n;
  const symbols = {funcs: BigUint64Array.of(0n, start, start + 4n), functionCount: 3};
  const program = {symbols, _regionBounds: [], callFrom: BigUint64Array.of(top - 1n),
    callTo: BigUint64Array.of(start), calleesOf() { assert.fail('unexpected provider scan'); },
    functionRange(a) {
      if (!a) return {end: top};
      if (a === start) return {end: top - 1n};
      return {region: {vmAddr: start, size: 16n}};
    }};
  const graph = extractCallGraphFromProgram(program, symbols, {autoWasm: true});
  assert.deepEqual([...graph.edgeSrc], [0, 2]);
  assert.deepEqual([...graph.edgeDst], [1, 1]);
  program.callKind = Uint8Array.of(1);
  assert.deepEqual(extractCallGraphFromProgram(program, symbols, {autoWasm: true}), graph);
  program.callKind[0] = 7;
  assert.deepEqual([...extractCallGraphFromProgram(program, symbols, {autoWasm: true}).edgeSrc], []);
});

test('REG-CALL-CARRY: reject invalid top flags and nonzero low words in both call layouts', () => {
  const ex=getHexEngineExports();
  const ptr=ex.hex_engine_scratch_alloc(64);
  try {
    const block=new Uint8Array(ex.memory.buffer,ptr,64);
    for (const [low,carry] of [[0,2],[1,1]]) {
      block.fill(0);
      block[16]=low;
      block[24]=carry;
      assert.equal(ex.hex_auto_merge_calls(ptr,25,0,0,1,0,0,257),-1);
      block.fill(0);
      block[8]=low;
      block[40]=carry;
      assert.equal(ex.hex_auto_merge_calls(ptr,41,1,0,1,1,1,2),-1);
    }
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-XREF-COMPACT: only admitted evidence handles cross back, preserving the table carry',()=>{
  const ex=getHexEngineExports(), size=4*(5+11*4+1), ptr=ex.hex_engine_scratch_alloc(size);
  try {
    const words=new Uint32Array(ex.memory.buffer,ptr,size/4);
    words.fill(0);
    words.set([7,0,0,0,3,1,0],4);
    words.set([7,0,0,0,3,1,0],11);
    words.set([7,0,0,0,2,0,6],18);
    words.set([8,0,0,0,3,1,0],25);
    assert.equal(ex.hex_auto_xref(ptr,size,18,4,1),0);
    assert.deepEqual([...words.slice(0,4)],[0,1,2,3]);
    assert.deepEqual([words[4],words[7],words[10]],[0,2,3]);
    assert.equal(words[9],1);
    assert.equal(words.at(-1),9);
    words.fill(0);
    words.set([7,0,0,0,3,1,0],4);
    words[words.length-1]=9;
    assert.equal(ex.hex_auto_xref(ptr,size,18,4,1),1);
    assert.equal(ex.hex_auto_xref(ptr,size-4,18,4,1),1);
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-XREF-SNAPSHOT: reuse an extent column across link pages and refresh it on the next call',async()=>{
  const {autoXref}=await import('../js/analysis/auto-xref-wasm.js');
  const functions=autoXref.normalize([{start:4n,end:8n},{start:20n,end:24n}],null);
  let reads=0, end=24n;
  Object.defineProperty(functions[1],'end',{enumerable:true,get(){reads++; return end;}});
  const vtables=Array(16385).fill({firstFnVa:4n});
  const run=()=>autoXref.link({functions,vtables},()=>assert.fail('no code'));
  assert.equal(run().stats.vtableLinks,16385);
  assert.equal(reads,1);
  end=32n;
  vtables.splice(0,vtables.length,{firstFnVa:28n});
  assert.equal(run().byFunction['0x14'].end,32n);
});

test('REG-CSR-INCOMING dense edge lists retain duplicate votes, hub exclusion and owner order', async () => {
  const {autoTree}=await import('../js/analysis/auto-tree-wasm.js');
  const {buildVirtualFolderTree}=await import('../js/analysis/virtual-tree.js');
  const {buildSemanticNames}=await import('../js/analysis/semantic-namer.js');
  const n=65537, nodes=BigUint64Array.from({length:n},(_,i)=>0xe000000000000000n+BigInt(i)*16n);
  const edgeSrc=new Uint32Array(n+64), edgeDst=new Uint32Array(n+64);
  const byFunction=new Map([[nodes[0],{primaryOwner:'Game::Player'}]]);
  const input={callgraph:{nodes,edgeSrc,edgeDst},functions:nodes,cxxRtti:{byFunction},maxFunctions:3,
    autoWasm:true,autoTree};
  edgeDst.fill(50000);
  for (let i=0;i<17;++i) {
    edgeSrc[i]=i;
    edgeDst[i]=60000;
  }
  edgeSrc[17]=0xffffffff;
  edgeDst[18]=0xffffffff;
  edgeDst[19]=65536;
  edgeSrc[20]=65536;
  edgeDst[20]=30000;
  edgeSrc[21]=30000;
  edgeDst[21]=30001;
  const before=getWasmCallCount('auto_tree.47');
  const tree=buildVirtualFolderTree(input);
  assert.equal(getWasmCallCount('auto_tree.47'),before+2);
  assert.equal(tree.functionToFolderId.get(nodes[50000]),'Game/Player/helpers');
  assert.equal(tree.functionToFolderId.get(nodes[60000]),'Unclassified');
  assert.equal(tree.functionToFolderId.get(nodes[30000]),'Game/Player/helpers');
  assert.equal(tree.functionToFolderId.get(nodes[30001]),'Unclassified');
  const owners=getWasmCallCount('auto_tree.48');
  const result=buildSemanticNames(input);
  assert.equal(getWasmCallCount('auto_tree.48'),owners+1);
  const expected=buildSemanticNames({...input,autoWasm:false});
  assert.deepEqual([...result.byFunction],[...expected.byFunction]);
  const ex=getHexEngineExports(), ptr=ex.hex_engine_scratch_alloc(64);
  try {
    assert.notEqual(ex.hex_auto_tree(ptr,64,47,1,0xffffffff,0),0);
    assert.notEqual(ex.hex_auto_tree(ptr,64,48,1,1,0),0);
    const data=new Uint32Array(ex.memory.buffer,ptr,6);
    data.set([1,1,0,0,0,0]);
    assert.notEqual(ex.hex_auto_tree(ptr,24,48,1,1,0),0);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-XREF-COLUMNS joins first names and exact or inferred ends without duplicating the range table',async()=>{
  const {SymbolIndex}=await import('../js/symbols.js');
  const {autoXref}=await import('../js/analysis/auto-xref-wasm.js');
  const base=0xd123456700000000n;
  const funcs=BigUint64Array.of(base,base+8n,base+16n);
  const sym=new SymbolIndex({funcs,funcEnds:BigUint64Array.of(base+4n,0n,0n),
    addrs:BigUint64Array.of(base,base,base+16n),names:['first','second','last']});
  const before=getWasmCallCount('auto_xref.columns');
  const actual=autoXref.normalize(sym,base+24n);
  assert.equal(getWasmCallCount('auto_xref.columns'),before+1);
  assert.deepEqual(actual,[
    {start:base,end:base+4n,name:'first'},
    {start:base+8n,end:base+16n,name:null},
    {start:base+16n,end:base+24n,name:'last'},
  ]);
  sym.renames.set(String(base),'renamed');
  assert.equal(autoXref.normalize(sym,null)[0].name,'renamed');
  sym._functionEnd=()=>base+32n;
  assert.equal(autoXref.normalize(sym,null)[1].end,base+32n);
  assert.equal(getWasmCallCount('auto_xref.columns'),before+2);
});

test('REG-MAP-CALL-UPLOAD automatic merge uploads the complete node index once across caller pages', () => {
  const count=16386;
  const funcs=BigUint64Array.from({length:count},(_,i)=>0x100000000n+BigInt(4*i));
  const symbols={funcs,functionCount:count};
  const program={symbols,_regionBounds:[],callFrom:BigUint64Array.of(funcs[0],funcs[16384]),
    calleesOf(){assert.fail("unexpected fallback")},callTo:BigUint64Array.of(funcs[16385],funcs[0]),functionRange:a=>({end:a+4n})};
  const proto=Object.getPrototypeOf(BigUint64Array.prototype);
  const set=proto.set;
  let uploads=0;
  try {
    proto.set=function(values,...args) {
      if (this instanceof BigUint64Array && this.length>count && values.length===count &&
          values[0]===funcs[0] && values[count-1]===funcs[count-1]) ++uploads;
      return set.call(this,values,...args);
    };
    const graph=extractCallGraphFromProgram(program,symbols,{autoWasm:true});
    assert.deepEqual([...graph.edgeSrc],[0,16384]);
    assert.deepEqual([...graph.edgeDst],[16385,0]);
  } finally { proto.set=set; }
  assert.equal(uploads,1);
});

test('REG-CALL-STREAM one native page admits complete callers and retains overlapping sites', () => {
  const ex=getHexEngineExports(), bytes=16*(3+3)+8*4+16+3;
  const ptr=ex.hex_engine_scratch_alloc(bytes);
  try {
    const cols=new BigUint64Array(ex.memory.buffer,ptr,12);
    const cursor=new Uint32Array(ex.memory.buffer,ptr+bytes-11,2);
    const boundary=new BigUint64Array(ex.memory.buffer,ptr+bytes-19,1);
    const top=new Uint8Array(ex.memory.buffer,ptr+bytes-3,3);
    const merge=()=>ex.hex_auto_merge_calls(ptr,bytes,3,0,3,3,4,14);
    // [8,24) and [16,40) share the site 20. Only the first is complete.
    cols.set([8n,16n,32n,24n,40n,48n,8n,20n,24n,32n,8n,16n]);
    top.fill(0);
    boundary[0]=32n;
    assert.equal(merge(),2);
    assert.deepEqual([...cursor],[1,1]);
    assert.deepEqual([...new Uint32Array(ex.memory.buffer,ptr+112,2)],[2,0]);
    boundary[0]=23n;
    assert.equal(merge(),-1,'descending pair across pages');
    boundary[0]=32n;
    top[0]=1;
    assert.equal(merge(),-1,'carry with nonzero low word');
    top.fill(0);
    assert.equal(ex.hex_auto_merge_calls(ptr,bytes-1,3,0,3,3,4,14),-1);
    assert.equal(ex.hex_auto_merge_calls(ptr,bytes,3,0,4,3,4,14),-1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-CALL-STREAM ignores a long prefix and checks order past the last function', () => {
  const count=131075;
  const funcs=BigUint64Array.of(65537n,65538n);
  const symbols={funcs,functionCount:2};
  const program={symbols,_regionBounds:[],callFrom:BigUint64Array.from({length:count},(_,i)=>BigInt(i)),
    callTo:new BigUint64Array(count).fill(65537n),calleesOf(){assert.fail('unexpected fallback')},
    functionRange:a=>({end:a+1n})};
  const run=()=>extractCallGraphFromProgram(program,symbols,{autoWasm:true});
  const before=getWasmCallCount('auto_merge_calls');
  assert.deepEqual([...run().edgeSrc],[0,1]);
  assert.equal(getWasmCallCount('auto_merge_calls')-before,4);
  program.callFrom[count-1]=3n;
  assert.throws(run,{code:'AUTO_WASM_REQUIRED'});
});

test('REG-CALL-COLUMNS indexed successors respect region codes, carry and exact packet size', () => {
  const ex=getHexEngineExports(), bytes=8+3*21+2*16, ptr=ex.hex_engine_scratch_alloc(bytes);
  try {
    const rows=new BigUint64Array(ex.memory.buffer,ptr,11);
    const codes=new Uint32Array(ex.memory.buffer,ptr+88,3);
    const hi=new Uint8Array(ex.memory.buffer,ptr+bytes-3,3);
    const run=(size=bytes)=>ex.hex_auto_merge_calls(ptr,size,0,0,3,2,0,259);
    rows.set([8n,32n,(1n<<64n)-4n,0n,0n,46n,0n,8n,16n,(1n<<64n)-16n,16n]);
    codes.set([1,1,2]);
    hi.fill(0);
    assert.equal(run(bytes-1),-1);
    assert.equal(run(),3);
    assert.deepEqual([...rows.slice(0,3)],[24n,46n,0n]);
    assert.deepEqual([...hi],[0,0,1]);
    codes[0]=3;
    assert.equal(run(),-1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-XREF-TABLE-KEYS native table sorting, prefix maxima and identity share a single packet',()=>{
  const ex=getHexEngineExports(), words=41, ptr=ex.hex_engine_scratch_alloc(words*4);
  try {
    const data=new Uint32Array(ex.memory.buffer,ptr,words);
    const keys=new BigUint64Array(ex.memory.buffer,ptr,16);
    const kinds=new Float64Array(ex.memory.buffer,ptr,16);
    for (const [i,va,size,kind] of [[0,12n,2n,-0],[1,12n,8n,0],[2,12n,4n,3],[3,24n,2n,3]]) {
      keys[4*i]=va;
      keys[4*i+1]=size;
      kinds[4*i+2]=kind;
      data[8*i+6]=i;
    }
    assert.notEqual(ex.hex_auto_xref(ptr,words*4-4,20,4,0),0);
    assert.equal(ex.hex_auto_xref(ptr,words*4,20,4,0),0);
    assert.deepEqual([data[6],data[14],data[22],data[30]],[1,2,0,3]);
    assert.deepEqual([data[7],data[15],data[23],data[31]],[0,1,0,3]);
    assert.deepEqual([keys[2],keys[6],keys[10],keys[14]],[20n,20n,20n,26n]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-TREE-ID-WINDOW keeps reserved and literal path IDs distinct through occupied suffix pages',async()=>{
  const {autoTree}=await import('../js/analysis/auto-tree-wasm.js');
  const {buildVirtualFolderTree}=await import('../js/analysis/virtual-tree.js');
  const names=['root#1','root','Unclassified',...Array.from({length:17},(_,i)=>'A/B#'+(i+1)),'A/B','A::B'];
  const functions=names.map((_,i)=>0x100000000n+BigInt(i));
  const byFunction=new Map(functions.map((va,i)=>[va,{primaryOwner:names[i]}]));
  const input={functions:[...functions,9n],cxxRtti:{byFunction}};
  const manual=buildVirtualFolderTree(input);
  const before=getWasmCallCount('auto_tree.49');
  const native=buildVirtualFolderTree({...input,autoWasm:true,autoTree});
  assert.deepEqual(native.nodes,manual.nodes);
  assert.deepEqual([...native.functionToFolderId],[...manual.functionToFolderId]);
  for(const key of ['root#2','Unclassified#1','Unclassified','A/B#18']) assert.ok(native.nodes.has(key),key);
  assert.ok(getWasmCallCount('auto_tree.49')>before);
  const ex=getHexEngineExports(),ptr=ex.hex_engine_scratch_alloc(8);
  try {
    const data=new Uint32Array(ex.memory.buffer,ptr,2);
    data[0]=0xff;
    assert.equal(ex.hex_auto_tree(ptr,4,49,1,0,0),0);
    assert.equal(data[0],0);
    data[0]=0xf7;
    assert.equal(ex.hex_auto_tree(ptr,4,49,9,0,0),0);
    assert.equal(data[0],12);
    assert.equal(ex.hex_auto_tree(ptr,8,49,1,0,0),-1);
    assert.equal(ex.hex_auto_tree(ptr,4,49,0xfffffffa,0,0),-1);
    data[0]=256;
    assert.equal(ex.hex_auto_tree(ptr,4,49,1,0,0),-1);
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-XREF-EVENTS: condensed sites retain tags, first available base and table carry',()=>{
  const ex=getHexEngineExports(), n=4, size=4*(5+11*n+1), ptr=ex.hex_engine_scratch_alloc(size);
  try {
    const words=new Uint32Array(ex.memory.buffer,ptr,size/4);
    words.fill(0);
    words.set([7,0,3,1, 7,0,3,1, 7,0,2|(6<<2),0, 8,0,3,1],4);
    const run=()=>ex.hex_auto_xref(ptr,size,21,n,1);
    assert.equal(run(),0);
    assert.deepEqual([...words.slice(0,4)],[0,1,2,3]);
    assert.deepEqual([words[4],words[7],words[10]],[0,2,3]);
    assert.equal(words[9],1);
    assert.equal(words[8]&0x1ff,(4<<6)|(2<<3)|3);
    assert.equal(words.at(-1),9);
    words.fill(0);
    words[6]=2|(8<<2);
    assert.notEqual(run(),0);
    words[6]=3|(1<<2);
    assert.notEqual(run(),0);
    assert.notEqual(ex.hex_auto_xref(ptr,size-4,21,n,1),0);
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-CALL-RESIDENT keeps the unused suffix of every typed column inside WASM',()=>{
  const ex=getHexEngineExports(), capacity=4, nodes=3, width=4;
  const bytes=16*nodes+capacity*8+16+17*width+nodes;
  const ptr=ex.hex_engine_scratch_alloc(bytes);
  try {
    const memory=ex.memory.buffer;
    const cols=new BigUint64Array(memory,ptr,2*(nodes+width));
    const out=ptr+cols.byteLength, cursor=out+8*capacity;
    const edges=new Uint32Array(memory,out,2*capacity);
    const remaining=new Uint32Array(memory,cursor+8,2);
    const flags=new Uint8Array(memory,cursor+16,width+nodes);
    const run=(first,n,m,more,size=bytes)=>ex.hex_auto_merge_calls(ptr,size,nodes,first,n,m,capacity,23+(more?8:0));
    // The site at 20 belongs to both [8,24) and [16,40). Its kind is
    // speculative. The carry for the last caller stays at a fixed offset.
    cols.set([8n,16n,32n,24n,40n,0n,8n,20n,24n,32n,32n,8n,16n,32n]);
    new BigUint64Array(memory,cursor,1)[0]=36n;
    flags.set([1,7,2,0,0,0,1]);
    assert.equal(run(0,3,4,true,bytes-1),-1);
    assert.equal(run(0,3,4,true),1);
    assert.deepEqual([...remaining],[1,1]);
    assert.deepEqual([...cols.slice(6,9)],[20n,24n,32n]);
    assert.deepEqual([...cols.slice(10,13)],[8n,16n,32n]);
    assert.deepEqual([...flags.slice(0,3)],[7,2,0]);
    assert.equal(run(1,2,3,false),3);
    assert.deepEqual([...edges.slice(0,3)],[1,1,2]);
    assert.deepEqual([...edges.slice(4,7)],[1,2,2]);
    assert.deepEqual([...remaining],[2,3]);
    assert.equal(run(1,2,3,true),-1,'only the final window may be short');
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-CONST-RESIDENT sends one interval column for a sparse scan across three windows',async()=>{
  const {autoXref}=await import('../js/analysis/auto-xref-wasm.js');
  const chunk=131072, words=new Uint32Array(2*chunk+8), textVa=0x100000000n;
  const page=textVa+BigInt(4*chunk)-4096n;
  words.set([0x90000008,0x91048100],chunk-1);
  words.set([0x90000008,0x91048100],2*chunk-1);
  const opts={textVa,codeBytes:new Uint8Array(words.buffer),
    functions:[{start:textVa,end:textVa+BigInt(words.byteLength)}],
    constTables:[{va:page,byteLen:512,kind:1},{va:page+BigInt(4*chunk),byteLen:512,kind:2}]};
  const expected=linkWasmStructuralHints({...opts,engine:'js'});
  assert.equal(expected.stats.constTableLinks,2);
  const save=BigUint64Array.prototype.set;
  let uploads=0, result;
  try {
    BigUint64Array.prototype.set=function(input,...args) {
      if (input.length===6 && input[0]===page && input[1]===page+512n) ++uploads;
      return save.call(this,input,...args);
    };
    result=linkWasmStructuralHints({...opts,autoWasm:true,autoXref});
  } finally { BigUint64Array.prototype.set=save; }
  assert.deepEqual(result,expected);
  assert.equal(uploads,1);
});

test('REG-CALL-RESIDENT retains every indexed callee in uncapped graphs beyond the display limit',()=>{
  const funcs=BigUint64Array.from({length:520},(_,i)=>0xff00000000000000n+BigInt(i*8));
  const targets=[...funcs,funcs[0],funcs[300],funcs[1],0n];
  const program={_regionBounds:[],calleesOf(){assert.fail('unexpected callback');},
    callFrom:new BigUint64Array(targets.length).fill(funcs[0]),
    callTo:BigUint64Array.from(targets),callKind:new Uint8Array(targets.length)};
  program.callKind[259]=7;
  for (const source of [funcs,Array.from(funcs)]) {
    const all={allIndexedCallees:true}, symbols={funcs:source};
    const manual=extractCallGraphFromProgram(program,symbols,{...all,engine:'js'});
    assert.equal(manual.edgeDst.length,519);
    const before=getWasmCallCount('auto_merge_calls');
    assert.deepEqual(extractCallGraphFromProgram(program,symbols,all),manual);
    assert.equal(getWasmCallCount('auto_merge_calls'),before+1);
    const auto=extractCallGraphFromProgram(program,symbols,{...all,autoWasm:true});
    assert.deepEqual(auto.edgeDst,manual.edgeDst);
    assert.deepEqual(auto.edgeSrc,manual.edgeSrc);
    assert.equal(extractCallGraphFromProgram(program,symbols,{autoWasm:true}).edgeDst.length,200);
  }
});

test('REG-XREF-RESIDENT: native ranges retain tag order after a nested provider evicts the table',async()=>{
  const {autoXref}=await import('../js/analysis/auto-xref-wasm.js');
  const base=0xf000000000000000n, functions=[{start:base,end:base+4n}];
  const vtables=Array(16384).fill({firstFnVa:base+4n});
  vtables[0]={firstFnVa:base};
  const cxxRtti={byFunction:{_forEachPrimaryDetailed(emit) {
    assert.equal(autoXref.link({functions,vtables:[{firstFnVa:base}]},null).stats.vtableLinks,1);
    emit(base,'Game',null,3,false,[],true,['Object']);
  }}};
  const count=getWasmCallCount('auto_xref.resident');
  const result=autoXref.link({functions,vtables,cxxRtti},null);
  assert.equal(getWasmCallCount('auto_xref.resident')-count,3);
  assert.equal(result.stats.vtableLinks,1);
  const entry=result.byFunction['0x'+base.toString(16)];
  assert.deepEqual(entry.tags,['vtable_member','vtable_ref','cxx_method']);
  assert.deepEqual(entry.cxxClass.baseClassNames,['Object']);
});

test('REG-XREF-RESIDENT: gaps, duplicate starts, cross-page table cursors and invalid input',()=>{
  const ex=getHexEngineExports(), ranges=3, n=4, bytes=4*(5*ranges+2+4+4*n);
  const ptr=ex.hex_engine_scratch_alloc(bytes);
  try {
    const words=new Uint32Array(ex.memory.buffer,ptr,bytes/4);
    words.fill(0);
    new BigUint64Array(ex.memory.buffer,ptr,6).set([2n,4n,6n,8n,6n,9n]);
    words[15]=1;
    const run=()=>ex.hex_auto_xref(ptr,bytes,22,n,ranges);
    const input=()=>words.set([4,0,0,0,6,0,3,2,7,0,3,2,8,0,1|4,0],21);
    input();
    assert.equal(run(),0);
    assert.deepEqual([...words.slice(17,21)],[0,1,1,2]);
    assert.deepEqual([words[21],words[22],words[25],words[26],words[28]],[1,2,3,2,0]);
    input();
    assert.equal(run(),0);
    assert.deepEqual([...words.slice(17,21)],[0,2,1,1]);
    assert.notEqual(ex.hex_auto_xref(ptr,bytes-4,22,n,ranges),0);
    input();
    const ranges64=new BigUint64Array(ex.memory.buffer,ptr,6);
    for (const invalid of [[8n,9n,6n,7n],[2n,2n,6n,8n],[2n,4n,6n,5n]]) {
      ranges64.set(invalid);
      const before=words.slice();
      assert.notEqual(run(),0);
      assert.deepEqual(words,before);
    }
    ranges64.set([2n,4n,6n,8n]);
    words[23]=7;
    assert.notEqual(run(),0);
    words[15]=0xffffffff;
    assert.notEqual(run(),0);
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-X86-RMW-MERGE: automatic chunks preserve overlap, caps, bisection and manual parity', async () => {
  const { scanX86_64RmwFields: scan } = await import('../js/analysis/wasm-x86-64-rmw-scanner.js');
  const code = new Uint8Array(4 * 40000);
  for (let at = 0; at < code.length; at += 4) code.set([0x29, 0x47, 0x10, 0x90], at);
  for (const [input, opts] of [[code, {chunkSize:1024}], [code, {maxOut:33000}],
    [code.subarray(0, 16), {maxOut:4}], [code.subarray(0, 16), {maxOut:3}]]) {
    const before = getWasmCallCount('auto_xref.x86_rmw');
    const expected = scan(input, {...opts, engine:'js'});
    assert.equal(expected.engine, 'js');
    assert.equal(getWasmCallCount('auto_xref.x86_rmw'), before);
    const result = scan(input, {...opts, autoWasm:true});
    assert.deepEqual(result, {...expected, engine:'wasm'});
    assert.ok(getWasmCallCount('auto_xref.x86_rmw') - before >= (input === code ? 2 : 1));
  }
  assert.throws(() => scan(code, {autoWasm:true, engine:'js'}), {code:'AUTO_WASM_REQUIRED'});
  const oversized = {
    memory: new WebAssembly.Memory({initial:2}),
    hex_scan_x86_64_rmw_fields: () => 3, // maxOut + 1 reserves only two rows here
  };
  assert.throws(() => scan(code.subarray(0, 16), {autoWasm:true, maxOut:1, wasmExports:oversized}),
    {code:'AUTO_WASM_REQUIRED'});
});

test('REG-X86-RMW-MERGE: native overlap winners, stable ties, rebasing and packet rejection', () => {
  const ex = getHexEngineExports(), n = 7, groups = 2;
  const bytes = 4 * (3 + 3 * groups + 11 * n);
  const ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, bytes / 4);
    const hit = (load, store, flags, disp) => [load, store, disp, (4 << 24) | (flags << 16), load];
    const packet = [3, 0, 80, 0, 4, 8 << 8, ...hit(82, 86, 4, 1), ...hit(32, 38, 6, 2),
      ...hit(32, 36, 4, 3), ...hit(32, 36, 4, 4),
      16, 3, (8 << 8) | 16, ...hit(15, 15, 4, 5), ...hit(16, 22, 1, 6), ...hit(66, 70, 5, 7)];
    const run = (size = bytes, rows = n, chunks = groups) => ex.hex_auto_xref(ptr, size, 23, rows, chunks);
    data.set(packet);
    assert.notEqual(run(bytes - 4), 0);
    assert.notEqual(run(bytes, 0xffffffff), 0);
    assert.notEqual(run(bytes, n, 0xffffffff), 0);
    for (const [word, bad] of [[0, 262145], [1, 2], [2, 16], [4, n + 1],
      [5, 3 << 8], [5, (8 << 8) | 17], [7, 960 * 1024], [10, 81], [28, 0]]) {
      data.set(packet);
      data[word] = bad;
      assert.notEqual(run(), 0, `word ${word} must reject ${bad}`);
    }
    data.set(packet);
    assert.equal(run(), 0);
    // ARM's clamp priority would choose flags 1 over 6. x86 compares the byte numerically.
    assert.deepEqual([...data.slice(0, 18)], [2, 0, 1, ...hit(32, 36, 4, 3),
      ...hit(32, 38, 6, 2), ...hit(2, 6, 5, 7)]);
    const carry = data.slice(13, 18);
    data.set(packet);
    data[0] = 2;
    assert.equal(run(), 0);
    assert.deepEqual([...data.slice(0, 3)], [2, 1, 0]);
    // A saturated leaf is partial even when every hit repeats a prior key.
    // The carry comes first, and a later equal flags byte cannot displace it.
    data.set([1, 0, 0xffffffff, 0, 1, 0, ...carry, 0, 1, 1 << 8, ...hit(2, 6, 5, 8)]);
    assert.equal(run(4 * (3 + 3 * groups + 11 * 2), 2), 0);
    assert.deepEqual([...data.slice(0, 8)], [1, 1, 0, ...hit(2, 6, 5, 7)]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('C9-006 negative field limits fail before reporting full queries in either packet format', () => {
  const ex = getHexEngineExports(), bytes = 4 * (7 + 6 + 17), ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const data = new Uint32Array(ex.memory.buffer, ptr, bytes / 4);
    const limit = new Float64Array(data.buffer, ptr, 1);
    for (const cmd of [11, 40]) {
      for (const value of [-1, -Infinity, 0, NaN, 1]) {
        data.fill(0);
        limit[0] = value;
        data[10] = 0xf9400000; // ldr x0, [x0]
        const status = ex.hex_auto_xref(ptr, bytes, cmd, 1, 1);
        if (value < 0) {
          assert.equal(status, 1);
          assert.deepEqual([...data.slice(2, 6)], [0, 0, 0, 0]);
        } else {
          assert.equal(status, 0);
          const full = Number(value === 1);
          assert.deepEqual([...data.slice(2, 6)], [1, 1, full, full]);
        }
      }
    }
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-CALL-NODE-LIMIT: the last admitted function does not own the calls of those left out', () => {
  const limit = CALL_GRAPH_NODE_LIMIT, count = limit + 70000;
  const funcs = BigUint64Array.from({ length:count }, (_, i) => 0x100000000n + BigInt(i * 8));
  const region = { vmAddr:funcs[0], size:BigInt(count * 8) };
  const symbols = { funcs, functionCount:count };
  const program = {
    symbols, region, calleesOf:() => [], functionRange:start => ({ start, end:null, region }),
    _regionBounds:[{ vmAddr:region.vmAddr, vmEnd:region.vmAddr + region.size }],
    callFrom:funcs.slice(), callTo:funcs.slice().fill(funcs[1]), callKind:null,
  };
  program.callTo.fill(funcs[2], limit);
  const graph = extractCallGraphFromProgram(program, symbols, { autoWasm:true });
  assert.equal(graph.numNodes, limit);
  assert.equal(graph.edgeSrc.length, limit);
  assert.deepEqual([graph.edgeSrc.at(-1), graph.edgeDst.at(-1)], [limit - 1, 1]);
});
