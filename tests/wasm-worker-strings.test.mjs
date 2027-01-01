import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as engine from '../js/core/scan-worker-bridge.js';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { machoBytes, workerClient } from './helpers/performance-worker.mjs';
import { installSharedAppArtifacts, __sharedAppArtifactInternalsForTests } from '../js/analysis/shared-app-artifacts.js';
import { rankStarterFunctions } from '../js/ui/beginner/auto-analysis-guide.js';
import { App } from '../js/app.js';

function worker(bridge) {
  const ctx=vm.createContext({
    TextDecoder, TextEncoder, Uint8Array, Uint32Array, Int32Array, BigUint64Array, Blob,
    DataView, ArrayBuffer, console, setTimeout, clearTimeout, postMessage() {},
    __HEX_SCAN_BRIDGE__:bridge,
    importScripts(...names) {
      for (const name of names) vm.runInContext(fs.readFileSync(new URL('../js/'+name,import.meta.url),'utf8'),ctx,{filename:name});
    },
  });
  ctx.self=ctx;
  ctx.importScripts('worker.js');
  return ctx;
}

async function classic(ctx, input, options) {
  ctx.input=input;
  ctx.options=options;
  const res=await vm.runInContext(`(async () => {
    blocks.clear();
    file=new Blob([input]);
    fileSize=BigInt(input.length);
    regions=new Map([['r',{id:'r',vmAddr:0xffff000000000000n,fileOffset:0n,size:fileSize}]]);
    return scanStrings({regionId:'r', ...options});
  })()`,ctx);
  return structuredClone(res);
}

const encode = s => new TextEncoder().encode(s);
const mixed=Uint8Array.from([
  ...encode('🔍検索\0abc\t\0ab\rCd\0\ufeffx\0'), 0xed,0xa0,0x80,0xf4,0x90,0x80,0x80,
  ...Buffer.from('Hello World!\0語学学習\0','utf16le'), ...Buffer.from('Wide Text\0','utf16le').swap16(),
  ...encode('Q'.repeat(1599)+'😀unshown\0最後の行'),
]);

test('REG-STREAM-STRINGS: real classic Worker, split UTF-8, both UTF-16 parities, raw extent and caps',async()=>{
  const oracle=worker({}), native=worker(engine);
  const cross=new Uint8Array(1048576+mixed.length-2);
  cross.set(mixed,1048576-2);
  const before=getWasmCallCount('worker_strings');
  for (const [input,opts] of [[cross,{}],[mixed,{limit:2}],[mixed,{utf16:'le'}],[mixed,{utf16:'be'}],
    [mixed,{maxBytes:80}],[mixed,{utf16:false,min:2}],[encode('A'.repeat(1048579)+'\0tail'),{}]]) {
    const expected=await classic(oracle,input,opts);
    const actual=await classic(native,input,{...opts,autoWasm:true});
    assert.deepEqual(actual,expected);
  }
  assert.ok(getWasmCallCount('worker_strings')-before>=9);
  await assert.rejects(classic(oracle,mixed,{autoWasm:true}),/AUTO_WASM_REQUIRED/);
});

test('REG-STREAM-STRINGS: platform preserves scalar counts, CR policy and exact result cap',async t=>{
  const client=await workerClient(new URL('../js/platform/worker.js?stream-strings',import.meta.url));
  t.after(()=>client.close());
  const bytes=new Uint8Array(262144+mixed.length-2);
  bytes.set(mixed,262144-2);
  await client.open(machoBytes(bytes));
  const seedCalls=getWasmCallCount('function_seeds');
  assert.deepEqual(await client.request({t:'guessFunctions',autoWasm:true}),await client.request({t:'guessFunctions'}));
  assert.equal(getWasmCallCount('function_seeds'),seedCalls+1);
  assert.equal((await client.request({t:'valueShapes',autoWasm:true})).complete,false);
  const before=getWasmCallCount('worker_strings');
  for (const opts of [{min:4},{min:2,limit:2},{min:2,utf16:'both'},{min:2,utf16:false}]) {
    const msg={t:'strings',regionId:'raw',...opts};
    const prev=globalThis.HEX_ENGINE;
    let expected;
    try { globalThis.HEX_ENGINE='js'; expected=await client.request(msg); }
    finally { if (prev===undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE=prev; }
    assert.deepEqual(await client.request({...msg,autoWasm:true}), expected);
  }
  assert.equal(getWasmCallCount('worker_strings')-before,8);
});

test('REG-AUTO-SCAN-STRICT: no retry after a rejected automatic batch, even after a native prefix',async()=>{
  const ctx=worker(engine);
  const bytes=new Uint8Array(new Uint32Array([0x94000001,0xd65f03c0]).buffer);
  const region={fileOffset:0n,vmAddr:0x10000n,size:BigInt(bytes.length)};
  const options={file:new Blob([bytes]),region,chunkStart:0,chunkEnd:bytes.length,autoWasm:true};
  const core=ctx.HexScanCore;
  await assert.rejects(core.scanStage1Chunk(options),/AUTO_WASM_REQUIRED/);
  await assert.rejects(core.scanProgramChunk(options),/AUTO_WASM_REQUIRED/);
  assert.equal((await core.scanProgramChunk({...options,isCancelled:()=>true})).cancelled,true);
  await core.scanStage1Chunk({...options,bridge:engine});
  assert.equal((await core.scanProgramChunk({...options,bridge:engine})).callCount,1);
  let disposed=false;
  const bridge={wasmCreateArm64ProgramScanSession:()=>({scanChunk(){throw Error('reject');},dispose(){disposed=true;}})};
  await assert.rejects(core.scanProgramChunk({...options,bridge}),/AUTO_WASM_REQUIRED/);
  assert.equal(disposed,true);
  assert.equal((await core.scanStage1Chunk({...options,isCancelled:()=>true})).cancelled,true);
  assert.throws(()=>[...ctx.functionDiscoveryBatches({},bytes,2,false,true)],/AUTO_WASM_REQUIRED/);
  assert.throws(()=>[...ctx.functionMetadataSlots({},bytes,0n,0n,0n,8n,0,0,true)],/AUTO_WASM_REQUIRED/);
});

test('REG-STARTER-BATCH: stable top 64 with cross-batch duplicates and large addresses',()=>{
  const rows=Array.from({length:17000},(_,i)=>({
    addr:0xff00000000000000n+BigInt(i%9000),name:i%37?'sub_123':'main',size:i%650,
    isLibrary:i%9===0,isObfuscated:i%11===0,rmwHitCount:i%5,isCrypto:i%31===0,
  }));
  rows.push({...rows[0],name:'main',isEntry:true,size:900,isLibrary:false});
  for (const limit of [1,12,64]) assert.deepEqual(rankStarterFunctions(rows,{limit,autoWasm:true}),rankStarterFunctions(rows,{limit}));
  assert.ok(getWasmCallCount('auto_structure.13')>=9);
  assert.throws(()=>rankStarterFunctions(rows,{limit:2**31,autoWasm:true}),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-GLOBAL-REF-BATCH: preserve preceding range on overlaps and misses across windows',async()=>{
  const {globalReferenceBatches,referenceWindow}=await import('../js/analysis/auto-structure-wasm.js');
  assert.throws(()=>globalReferenceBatches([{lo:-1n,hi:1n}]),{code:'AUTO_WASM_REQUIRED'});
  assert.throws(()=>referenceWindow([-1],0,1),{code:'AUTO_WASM_REQUIRED'});
  assert.deepEqual(referenceWindow([3,4n],0,2),BigUint64Array.of(3n,4n));
  const batch=globalReferenceBatches([{lo:1n,hi:20n},{lo:10n,hi:30n},{lo:32n,hi:1n<<64n}]);
  assert.deepEqual([...batch(BigUint64Array.of(1n,11n,30n))],[0,0,1,0]);
  assert.deepEqual([...batch(BigUint64Array.of(11n,25n,11n,0xffffffffffffffffn))],[0,0,1,1,2,1,3,2]);
});

test('REG-AUTO-REF-YIELD: pending cancellation stops the next Wasm batch even with a frozen clock',async t=>{
  t.mock.method(Date,'now',()=>0);
  const {accumulateGlobalRefs}=__sharedAppArtifactInternalsForTests;
  const refs=new BigUint64Array(32769).fill(1n);
  refs[32768]=2n;
  const scan={refFrom:refs,refTo:refs,refKind:new Uint8Array(refs.length)};
  const ranges=[{lo:1n,hi:3n,region:{name:'data'}}];
  const counts=new Map(), controller=new AbortController();
  queueMicrotask(()=>controller.abort());
  await assert.rejects(accumulateGlobalRefs(counts,scan,ranges,{autoWasm:true,signal:controller.signal}),{name:'AbortError'});
  // REG-INDEX-TURNS: a file switch supplies a string reason. Both turn
  // queues must still reject with the consumer's named cancellation error.
  const switched = new AbortController();
  queueMicrotask(() => switched.abort('file changed'));
  await assert.rejects(accumulateGlobalRefs(new Map(),scan,ranges,{autoWasm:true,signal:switched.signal}),
    {name:'AbortError',code:'ABORT_ERR',message:'file changed'});
  assert.equal(counts.get('1').refs,32768);
  assert.equal(counts.has('2'),false);
  counts.clear();
  assert.equal(await accumulateGlobalRefs(counts,scan,ranges,{autoWasm:true}),refs.length);
  assert.equal(counts.get('2').refs,1);
});

test('REG-DISCOVERY-TAIL: alternate exact seeds, conditional targets and bounded propagation',()=>{
  const ctx=worker(engine);
  const region={vmAddr:0x100000000n,size:4096n};
  let seed=231;
  const random=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)>>>8);
  const va=i=>region.vmAddr+BigInt(4*i);
  for (let round=0; round<20; ++round) {
    const ev={ehFrameRanges:[{start:va(80),end:va(94)}],directBranches:[]};
    for (const key of ['exactMetadata','directCalls','unwind','terminalStarts','exceptionLandingPads'])
      ev[key]=new Set(Array.from({length:180},()=>va(random()%1024)));
    for (let i=0; i<1024; ++i) if (random()%3===0) ev.directBranches.push(i*4,4*(random()%1024));
    const expected=new Set(Array.from({length:300},()=>va(random()%1024)));
    const actual=new Set(expected);
    ctx.__propagateLegacyTails(region,ev,expected);
    ctx.__propagateNativeTails(engine,region,ev,actual);
    assert.deepEqual(actual,expected);
  }
  const all=Uint32Array.from({length:8192},(_,i)=>i);
  const out=engine.wasmDiscoveryDecisions(all,16,all.length);
  for (const flags of all) {
    const strong=flags&31, exact=flags&7, data=flags&1024;
    const reject=(!strong && (flags&480)) || (!exact && (flags&512));
    assert.equal(out[flags],!reject && (!data || strong || (flags&6144)) ? 1 : data ? 2 : 0);
  }
  assert.equal(engine.wasmDiscoveryDecisions(new Uint32Array(2),15,1,1,4),null);
});

test('REG-AUTO-CACHE: automatic scans cannot reuse pending or completed manual scans',async()=>{
  const regions=[{id:'r',section:'__cstring',size:64n,vmAddr:0x1000n}];
  for (const pending of [true,false]) {
    const calls=[];
    let finish;
    const gate=new Promise(resolve=>{finish=resolve;});
    const app={
      store:{get:key=>key==='regions'?regions:null},
      backend:{gen:0,async strings(options){
        calls.push(!!options.autoWasm);
        if (!options.autoWasm && pending) await gate;
        return {complete:true,scannedBytes:64,results:[{addr:0x1000n,text:options.autoWasm?'wasm':'manual'}]};
      }},
    };
    installSharedAppArtifacts(app);
    const manual=app.ensureStrings();
    if (!pending) await manual;
    const strict=app.ensureStrings({autoWasm:true});
    finish();
    assert.equal((await manual)[0].text,'manual');
    assert.equal((await strict)[0].text,'wasm');
    assert.deepEqual(calls,[false,true]);
  }
});

test('REG-AUTO-CONTINUE: a continuation retains its engine and never appends to a manual prefix in strict mode',async()=>{
  for (const initial of [false,true]) {
    const calls=[];
    const app=Object.assign(Object.create(App.prototype),{
      store:{get:()=>0},persistAnalysisSession(){},
      _stringTargets:()=>[{id:'r',size:8388608n,vmAddr:0x1000n}],
      backend:{gen:1,async strings(opts){
        calls.push([!!opts.autoWasm,opts.startOffset || 0]);
        return {complete:true,scannedBytes:opts.maxBytes,results:[]};
      }},
    });
    const first=await app.ensureStrings({autoWasm:initial});
    assert.equal(first.complete,false);
    const second=await app.continueStrings(initial ? undefined : {autoWasm:true});
    assert.deepEqual(calls,[[initial,0],[true,initial ? 4194304 : 0]]);
    assert.equal(second.__hexAutoWasm,true);
    assert.equal(second.complete,initial);
    app.backend.gen++;
    await app.continueStrings({autoWasm:true});
    assert.deepEqual(calls.at(-1),[true,0]);
  }
});

test('REG-10194-RESUME: shared overview advances the same WASM cursor, even after cancellation', async () => {
  const { investigationServiceFor } = await import('../js/analysis/investigation-service.js');
  const regions = [{ id:'r', section:'__cstring', size:8388608n, vmAddr:0x1000n }];
  const calls = [];
  const app = {
    store:{get:key=>key === 'regions' ? regions : null},
    backend:{gen:1, async strings(opts) {
      const offset = opts.startOffset || 0;
      calls.push([!!opts.autoWasm, offset]);
      if (calls.length === 2) return new Promise(() => {});
      return {complete:true, scannedBytes:opts.maxBytes, results:[{addr:0x1000n + BigInt(offset), text:offset ? 'second' : 'first'}]};
    }},
  };
  installSharedAppArtifacts(app);
  const service = investigationServiceFor(app);
  const first = await service.collectStrings({autoWasm:true});
  assert.equal(first.complete, false);
  const abort = new AbortController();
  const cancelled = service.continueStrings({autoWasm:true, signal:abort.signal});
  abort.abort();
  await assert.rejects(cancelled, {name:'AbortError'});
  const [second, concurrent] = await Promise.all([service.continueStrings({autoWasm:true}), app.continueStrings()]);
  assert.equal(second, concurrent);
  assert.deepEqual(calls, [[true,0],[true,4194304],[true,4194304]]);
  assert.deepEqual(second.map(r=>r.text), ['first','second']);
  assert.equal(second.scannedBytes, 8388608);
  assert.equal(second.canContinue, false);
  assert.equal(second.complete, true);
  assert.equal(first.length, 1);
  assert.equal(first.canContinue, true);
  assert.equal(await service.collectStrings({autoWasm:true}), second);
  app.backend.gen++;
  const next = await service.continueStrings({autoWasm:true});
  assert.deepEqual(calls.at(-1), [true,0]);
  assert.equal(next.length, 1);
});

test('REG-10194-PAGES: tiny merged UTF-8/16 pages equal one complete worker scan', async () => {
  const { createStringCursor, CompactStringTable, scanStringBatch } = await import('../js/string-budget.js');
  const input = Buffer.concat(Array.from({length:12}, (_, i) => Buffer.concat([
    Buffer.from('wide' + i + '\0', 'utf16le'), Buffer.from('ascii_' + i + '\0'),
  ])));
  const ctx = worker(engine);
  const expected = (await classic(ctx, input, {autoWasm:true, min:4})).results;
  assert.ok(expected.some(r=>r.encoding) && expected.some(r=>!r.encoding));
  const region = {id:'r', vmAddr:0xffff000000000000n, size:BigInt(input.length)};
  const backend = {strings:opts=>classic(ctx, input, opts)};
  const cursor = createStringCursor(), table = new CompactStringTable();
  let bytes = 0, done = false;
  for (let page=0; page<=expected.length && !done; page++) {
    const result = await scanStringBatch({backend, cursor, targets:[region], table, autoWasm:true,
      batchConfig:{inputBytes:4096, resultLimit:3, estimatedHeapBytes:65536}});
    assert.ok(result.addedCount <= 3);
    bytes += result.scannedBytes;
    done = result.complete;
  }
  const fields = ({addr,text,byteLength})=>[addr,text,byteLength];
  assert.ok(done);
  assert.deepEqual(table.toArray().map(fields), expected.map(fields));
  assert.equal(bytes, input.length);
});

test('REG-10194-PAGES: a stalled capped worker cannot certify the remainder', async () => {
  const { createStringCursor, CompactStringTable, scanStringBatch } = await import('../js/string-budget.js');
  const cursor = createStringCursor({acceptedInRegion:1,byteOffset:8});
  const result = await scanStringBatch({cursor, targets:[{id:'r',size:1024n}],table:new CompactStringTable(),
    backend:{strings:async()=>({scannedBytes:1024,capped:true,results:[{offset:0,text:'old',addr:1n}]})}});
  assert.equal(result.complete,false);
  assert.equal(cursor.regionIndex,0);
  assert.equal(result.scannedBytes,0);
});

test('REG-10194-PAGES: platform pages keep the merged order across a split UTF-8 sequence', async t => {
  const client = await workerClient(new URL('../js/platform/worker.js?pages',import.meta.url));
  t.after(()=>client.close());
  const data = new Uint8Array(262144+mixed.length-2);
  data.set(encode('prefix\0'),0);
  data.set(mixed,262144-2);
  await client.open(machoBytes(data));
  const msg = {t:'strings',regionId:'raw',min:4,autoWasm:true};
  const expected = await client.request(msg);
  const first = await client.request({...msg,pageStart:0,pageSize:20,maxBytes:262144});
  assert.equal(first.complete,false);
  assert.equal(first.results.length,1);
  const rows = first.results.slice();
  for (let n=0; n<expected.results.length; n++) {
    const next = await client.request({...msg,pageStart:rows.length,pageSize:2,limit:2});
    assert.equal(next.pageStart,rows.length);
    assert.ok(next.results.length<=2);
    rows.push(...next.results);
    if (next.complete) break;
  }
  assert.deepEqual(rows,expected.results);
});

function requestedIndexApp(strings) {
  const regions = [{id:'r', section:'__cstring', vmAddr:0x1000n, size:9n * 1048576n}];
  const app = {
    symbols:null, fields:null, program:null, backend:{gen:1, strings},
    store:{get:key=>({regions, sliceIndex:0, architecture:'arm64'})[key]},
    analysisQueries:{snapshot:async()=>({snapshotId:'test'})},
  };
  installSharedAppArtifacts(app);
  return app;
}

test('REG-REQUESTED-INDEX: HP resumes the warm cursor and retains unrelated partial reasons', async () => {
  const { investigationServiceFor } = await import('../js/analysis/investigation-service.js');
  const calls = [];
  const app = requestedIndexApp(async opts => {
    calls.push([opts.pageStart, !!opts.autoWasm]);
    const offset = opts.startOffset || 0;
    return {complete:opts.maxBytes === 9*1048576, scannedBytes:opts.maxBytes,
      pageStart:opts.pageStart, results:[{addr:0x1000n+BigInt(offset), offset, text:'item'+opts.pageStart}]};
  });
  const service = investigationServiceFor(app);
  service.buildProgram = async()=>null;
  service.collectShapes = async()=>null;
  service.ensureMetadata = async()=>({complete:true});
  const opts = {includeCxxRtti:false, autoWasm:true};
  const warm = await app.ensureStrings(opts);
  const bounded = await service.prepareGoal({id:'hp'}, {...opts,budget:{strings:{inputBytes:1}}});
  assert.equal(bounded.strings, warm);
  assert.ok(bounded.completeness.lanes.some(({ lane }) => lane === 'strings'),
    'an incomplete warm prefix is still partial before the requested scan resumes');
  assert.equal((await service.prepareGoal({id:'overview'},opts)).strings, warm);
  assert.equal(calls.length, 1);
  const [a,b] = await Promise.all([service.prepareGoal({id:'hp'},{includeCxxRtti:false}), service.prepareGoal({id:'custom'},opts)]);
  assert.equal(a.strings.complete, true);
  assert.equal(a.strings, b.strings);
  assert.equal(a.strings, app.stringIndex);
  assert.deepEqual(a.strings.map(row=>row.text), ['item0','item1','item2']);
  assert.deepEqual(calls, [[0,true],[1,true],[2,true]]);
  // A completed string scan clears only its own reason. HP still needs
  // the absent program and value-shape outputs; the custom request does not.
  const program = {lane:'program', reasons:['program-unavailable']};
  const shapes = {lane:'shapes', reasons:['shapes-unavailable']};
  assert.deepEqual(a.completeness, {
    complete:false, reasons:['program-unavailable', 'shapes-unavailable'], lanes:[program, shapes],
  });
  assert.deepEqual(b.completeness, {
    complete:false, reasons:['program-unavailable'], lanes:[program],
  });
  assert.equal(warm.complete, false);
  assert.equal(warm.length, 1);
});

test('REG-REQUESTED-INDEX: cancelling an active resume preserves the prefix and retries that page', async () => {
  let start, cancelled = 0;
  const entered = new Promise(resolve => { start = resolve; });
  const calls = [];
  const app = requestedIndexApp(opts => {
    calls.push(opts.pageStart);
    if (calls.length === 2) {
      start();
      return Object.assign(new Promise(()=>{}), {cancel(){cancelled++;}});
    }
    return Promise.resolve({complete:true, scannedBytes:opts.maxBytes, pageStart:opts.pageStart,
      results:[{addr:0x1000n+BigInt(opts.startOffset || 0),text:'item'+opts.pageStart}]});
  });
  const controller = new AbortController();
  const request = app.ensureStrings({completeScan:true,signal:controller.signal});
  await entered;
  controller.abort();
  await assert.rejects(request,{name:'AbortError'});
  assert.equal(cancelled,1);
  assert.equal(app.stringIndex.length,1);
  const rows = await app.ensureStrings({completeScan:true});
  assert.equal(rows.complete,true);
  assert.deepEqual(calls,[0,1,1,2]);
});

test('REG-REQUESTED-INDEX: a stalled worker or a full retained index never proves a suffix', async () => {
  const { CompactStringTable, createStringCursor, scanStringBatch, StringCollectionBudget } = await import('../js/string-budget.js');
  let calls = 0;
  const app = requestedIndexApp(async opts => {
    calls++;
    return {capped:true,complete:false,scannedBytes:opts.maxBytes,pageStart:opts.pageStart,results:[]};
  });
  const rows = await app.ensureStrings({completeScan:true});
  assert.equal(rows.complete,false);
  assert.equal(rows.canContinue,false);
  assert.equal(calls,1);

  const region = {id:'r',size:1024n,vmAddr:0x1000n};
  const table = new CompactStringTable({initialCapacity:16,initialPoolBytes:256});
  const heap = table.estimatedHeapBytes;
  for (const limits of [{tableHeapLimit:heap}, {retainedBudget:new StringCollectionBudget({estimatedHeapBytes:128,resultLimit:10})}]) {
    const result = await scanStringBatch({...limits,targets:[region],cursor:createStringCursor(),table,
      backend:{strings:async()=>({complete:true,scannedBytes:1024,results:[{addr:region.vmAddr,text:'A'.repeat(300)}]})}});
    assert.equal(result.complete,false);
    assert.equal(result.truncationReason,'heap-budget');
    assert.equal(result.retentionLimited,true);
    assert.equal(table.length,0);
    assert.equal(table.estimatedHeapBytes,heap);
  }
});

test('REG-REQUESTED-INDEX: dense pages stop at the request budget with a usable cursor', async () => {
  const app = requestedIndexApp(async opts => ({
    capped:true, complete:false, scannedBytes:opts.maxBytes, pageStart:opts.pageStart,
    results:[{addr:0x1000n+BigInt(opts.pageStart*8),text:'item'}],
  }));
  const rows = await app.ensureStrings({completeScan:true});
  assert.equal(rows.complete,false);
  assert.equal(rows.canContinue,true);
  assert.equal(rows.cursor.acceptedInRegion,16);
  assert.equal((await app.continueStrings()).cursor.acceptedInRegion,17);
});

test('REG-INDEX-REPLAY: repeated goals pay for the WASM prefix, with no charge for cached work', async () => {
  const size = 64*1024*1024;
  const reads = [];
  const app = requestedIndexApp(async ({maxBytes}) => {
    reads.push(maxBytes);
    return {results:[],scannedBytes:maxBytes,complete:maxBytes===size};
  });
  app.store.get('regions')[0].size = BigInt(size);
  const opts = {completeScan:true,autoWasm:true};
  const partial = await app.ensureStrings(opts);
  assert.equal(partial.complete,false);
  assert.equal(partial.canContinue,true);
  assert.deepEqual(reads,[size/4,size/2]);
  assert.equal((await app.ensureStrings(opts)).scannedBytes,3*size/4);
  assert.equal((await app.ensureStrings(opts)).complete,true);
  assert.deepEqual(reads,[size/4,size/2,3*size/4,size]);
});

test('REG-INDEX-REPLAY: clip the final WASM prefix when only part of the next window fits', async () => {
  const mib = 1024*1024;
  const reads = [];
  const app = requestedIndexApp(async ({maxBytes}) => {
    reads.push(maxBytes/mib);
    return {results:[],scannedBytes:maxBytes,complete:false};
  });
  app.store.get('regions')[0].size = BigInt(48*mib);
  const rows = await app.ensureStrings({completeScan:true,autoWasm:true});
  assert.deepEqual(reads,[12,24,28]);
  assert.equal(rows.scannedBytes,28*mib);
  assert.equal(rows.canContinue,true);
});

for (const platform of [false,true]) {
  test(`REG-INDEX-SHORT-PREFIX: ${platform ? 'platform' : 'classic'} block rounding keeps a healthy suffix reachable`, async t => {
    const { createStringCursor, CompactStringTable, scanStringBatch } = await import('../js/string-budget.js');
    const block = platform ? 262144 : 1048576;
    const input = new Uint8Array(block+128);
    input.set(encode('HP_suffix\0'),block+64);
    const ctx = worker(engine);
    const client = platform ? await workerClient(new URL('../js/platform/worker.js?short-prefix',import.meta.url)) : null;
    if (client) {
      t.after(()=>client.close());
      await client.open(machoBytes(input));
    }
    const backend = {strings:opts=>client ? client.request({t:'strings',...opts}) : classic(ctx,input,opts)};
    const cursor = createStringCursor(), table = new CompactStringTable();
    const targets = [{id:platform ? 'raw' : 'r',vmAddr:0n,size:BigInt(input.length)}];
    const scan = () => scanStringBatch({backend,cursor,table,targets,autoWasm:true,
      batchConfig:{inputBytes:block+32,resultLimit:100,estimatedHeapBytes:65536}});
    const first = await scan();
    assert.equal(first.scannedBytes,block);
    assert.equal(first.backendIncomplete,false);
    assert.equal(cursor.regionIndex,0);
    const second = await scan();
    assert.equal(second.complete,true);
    assert.equal(first.scannedBytes+second.scannedBytes,input.length);
    assert.ok(table.toArray().some(row=>row.text === 'HP_suffix'));
  });
}

async function shortReadPlatform(t, { prefix = 0 } = {}) {
  const client = await workerClient(new URL(`../js/platform/worker.js?short-read-${prefix}-${t.name}`,import.meta.url));
  t.after(()=>client.close());
  const page = 65536, start = 2*1024*1024, gap = start+prefix;
  const bytes = machoBytes(new Uint8Array(gap+3*page));
  bytes.set(encode('HEALTHY_SUFFIX\0'),gap+page);
  if (prefix) {
    bytes.set(encode('CONFIRMED\0'),start);
    bytes.set(encode('DANGLING'),gap-8);
  }
  const reads = [];
  let fault = null;
  await client.request({t:'open',file:{size:bytes.length,async read(offset,length) {
    const at = Number(offset);
    if (fault && at === gap) {
      reads.push(length);
      if (fault === 'cancel') await self.onmessage({data:{t:'cancel',epoch:1}});
      if (fault === 'error') throw new Error('unexpected source failure');
      return bytes.subarray(at,at+(fault === 'overlong' ? length+1 : 100));
    }
    return bytes.subarray(at,at+length);
  }}});
  const targets = [
    {id:'A',fileOffset:start,vmAddr:0x100000n,size:prefix+page},
    {id:'C',fileOffset:gap+page,vmAddr:0x600000n,size:page},
  ];
  await client.request({t:'setRegions',regions:targets});
  const backend = {strings:opts=>client.request({t:'strings',...opts})};
  return {backend,targets,reads,setFault:value=>{ fault=value; }};
}

for (const autoWasm of [true,false]) {
  test(`REG-INDEX-PAGE-IO: platform ${autoWasm ? 'WASM' : 'manual'} skips a rejected page and reaches C`, async t => {
    const { createStringCursor, CompactStringTable, scanStringBatch } = await import('../js/string-budget.js');
    const {backend,targets,reads,setFault} = await shortReadPlatform(t);
    setFault('short');
    const cursor = createStringCursor(), table = new CompactStringTable();
    const previous = globalThis.HEX_ENGINE;
    if (!autoWasm) globalThis.HEX_ENGINE='js';
    try {
      const result = await scanStringBatch({backend,targets,cursor,table,autoWasm});
      assert.deepEqual(reads,[65536]);
      assert.equal(result.complete,false);
      assert.equal(result.truncationReason,'backend-partial');
      assert.equal(cursor.regionIndex,2);
      assert.equal(result.scannedRegions,1);
      assert.deepEqual(result.skippedRegions.map(r=>r.id),['A']);
      assert.equal(result.scannedBytes,65536,'a rejected page contributed no verified bytes');
      assert.deepEqual(table.toArray().map(r=>r.text),['HEALTHY_SUFFIX']);
    } finally {
      if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE=previous;
    }
  });
}

test('REG-INDEX-PAGE-IO: a failed second window keeps only confirmed prefix strings', async t => {
  const prefix = 262144;
  const {backend,setFault} = await shortReadPlatform(t,{prefix});
  setFault('short');
  const result = await backend.strings({regionId:'A',autoWasm:true,min:4});
  assert.equal(result.complete,false);
  assert.equal(result.truncationReason,'backend-partial');
  assert.equal(result.scannedBytes,prefix);
  assert.deepEqual(result.results.map(row=>row.text),['CONFIRMED']);
});

test('REG-INDEX-PAGE-IO: platform cancellation, strict mode and unrelated failures still reject', async t => {
  const {backend,setFault} = await shortReadPlatform(t);
  const run = () => backend.strings({regionId:'A',autoWasm:true,min:4});
  const previous = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE='js';
  try { await assert.rejects(run(),/AUTO_WASM_REQUIRED/); }
  finally { if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE=previous; }
  setFault('error');
  await assert.rejects(run(),/unexpected source failure/);
  setFault('overlong');
  await assert.rejects(run(),/received 65537/);
  setFault('cancel');
  await assert.rejects(run(),/abort|cancel/i);
});

test('REG-INDEX-PAGE-IO: classic short reads retain terminated rows without completing a broken run', async () => {
  const bytes = new Uint8Array(100);
  bytes.set(encode('CONFIRMED\0'));
  bytes.set(encode('DANGLING'),92);
  for (const autoWasm of [true,false]) {
    const ctx = worker(autoWasm ? engine : {});
    ctx.input = bytes;
    ctx.strict = autoWasm;
    const result = await vm.runInContext(`(async () => {
      file=new Blob([input]);
      fileSize=BigInt(input.length);
      regions=new Map([['A',{id:'A',vmAddr:0x100000n,fileOffset:0n,size:65536n}]]);
      return scanStrings({regionId:'A',autoWasm:strict,min:4});
    })()`,ctx);
    assert.equal(result.complete,false);
    assert.equal(result.scannedBytes,100);
    assert.deepEqual(Array.from(result.results,row=>row.text),['CONFIRMED']);
  }
});

test('REG-REF-COUNTS: group repeated VAs while preserving overlap selection and collision order', async () => {
  const {globalReferenceBatches} = await import('../js/analysis/auto-structure-wasm.js');
  const ranges = [{lo:1n,hi:20n,region:{name:'a'}},{lo:10n,hi:30n,region:{name:'b'}},
    {lo:32n,hi:1n<<64n,region:{name:'c'}}];
  const run = globalReferenceBatches(ranges, true);
  const batch = refs => {
    const {hits,width} = run(refs);
    assert.equal(width,3);
    return hits;
  };
  assert.deepEqual([...batch(BigUint64Array.of(1n))],[0,0,1]);
  assert.deepEqual([...batch(BigUint64Array.of(11n,25n,11n))],[0,0,2,1,1,1]);
  assert.deepEqual([...batch(BigUint64Array.of(11n))],[0,1,1]);
  // 1 and 0x100000000 collide after folding. Both must survive, in order.
  const refs = BigUint64Array.of(1n,0x100000000n,1n,11n,25n,11n,31n,0xffffffffffffffffn);
  const scan = {refFrom:refs,refTo:refs,refKind:new Uint8Array(refs.length)};
  const {accumulateGlobalRefs} = __sharedAppArtifactInternalsForTests;
  const counts = new Map();
  const before = getWasmCallCount('auto_structure.14');
  await accumulateGlobalRefs(counts,scan,ranges,{autoWasm:true});
  assert.equal(getWasmCallCount('auto_structure.14'),before+1);
  assert.deepEqual([...counts.values()].map(r=>[r.addr,r.refs,r.region]),
    [[1n,2,'a'],[0x100000000n,1,'c'],[11n,2,'a'],[25n,1,'b'],[0xffffffffffffffffn,1,'c']]);
});

test('REG-SCAN-ORDER: automatic merge checks cross-page inversions, ties and logical caps in WASM', async () => {
  const {mergeProgramScans} = await import('../js/program.js');
  const {scanOrderOps} = await import('../js/analysis/auto-structure-wasm.js');
  const n = 16386, origin = 0x8000000000000000n;
  const src = BigUint64Array.from({length:n+1},(_,i)=>origin+BigInt(i));
  src[16384] = src[16382];
  src[n] = 0n;
  const dest = BigUint64Array.from({length:n+1},(_,i)=>BigInt(i));
  const scan = {callCount:n,refCount:n,callFrom:src,callTo:dest,refFrom:src,refTo:dest,
    refKind:new Uint8Array(n+1),callKind:new Uint8Array(n+1)};
  scan.refKind[16384] = 7;
  scan.callKind[16384] = 2;
  const before = getWasmCallCount('auto_xref');
  const sorts = getWasmCallCount('auto_structure.28');
  const result = mergeProgramScans([scan],{},scanOrderOps);
  assert.equal(getWasmCallCount('auto_structure.28'),sorts+2);
  assert.ok(getWasmCallCount('auto_xref') > before);
  assert.deepEqual(result,mergeProgramScans([scan]));
  assert.deepEqual([...result.callTo.slice(-4)],[16382n,16384n,16383n,16385n]);
  assert.equal(result.callKind[16383],2);
  assert.equal(result.refKind[16383],7);
  assert.equal(src[n],0n);
  const previous = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE='js';
  try {
    assert.throws(()=>mergeProgramScans([scan],{},scanOrderOps),{code:'AUTO_WASM_REQUIRED',domain:'auto_xref'});
    assert.deepEqual(result,mergeProgramScans([scan]));
  } finally { if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE=previous; }
});

test('REG-STRING-FETCH-STATUS: a partial-only backend response remains retryable with its region coverage', async () => {
  let calls = 0;
  const app = requestedIndexApp(async ({maxBytes}) => ++calls === 1
    ? { results:[], status:'partial', scannedBytes:32, reasons:['short-source'] }
    : { results:[], complete:true, scannedBytes:maxBytes });
  app.store.get('regions')[0].size = 1024n;
  const rows = await app.ensureStrings();
  assert.equal(rows.complete, false);
  assert.deepEqual(rows.partiallyScannedRegions, ['r']);
  assert.ok(rows.reasons.includes('short-source'));
  assert.equal((await app.ensureStrings()).complete, true);
  assert.equal(calls, 2);
});

test('REG-INDEX-TURNS: yield during a large first string scan without a timer per batch', async t => {
  const timers = t.mock.method(globalThis, 'setTimeout');
  const turns = t.mock.method(globalThis, 'setImmediate');
  const results = Array.from({ length:4097 }, (_, i) => ({ addr:0x1000n + BigInt(i * 8), text:'entry' }));
  const app = requestedIndexApp(async opts => {
    assert.equal(opts.autoWasm, true);
    return { complete:true, scannedBytes:opts.maxBytes, results };
  });
  app.store.get('regions')[0].size = 3n * 1048576n; // one scan window, several batches of 2,048 rows
  const rows = await app.ensureStrings({ autoWasm:true, completeScan:true });
  assert.equal(rows.length, results.length);
  assert.equal(rows.at(-1).addr, results.at(-1).addr);
  assert.equal(rows.complete, true);
  assert.equal(timers.mock.callCount(), 0);
  assert.ok(turns.mock.callCount() >= 4, 'both scanning and publication give input and cancellation a turn');
});
