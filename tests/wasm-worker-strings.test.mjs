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
