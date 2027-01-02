import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as engine from '../js/core/scan-worker-bridge.js';
import { getWasmCallCount, getFallbackCount } from '../js/core/hex-engine-bridge.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

function loadWorker(bridge) {
  const ctx = vm.createContext({
    console, TextDecoder, TextEncoder, Uint8Array, Uint32Array, Int32Array, BigUint64Array,
    DataView, ArrayBuffer, Blob, setTimeout, clearTimeout, postMessage() {},
    __HEX_SCAN_BRIDGE__: bridge,
    importScripts(...names) {
      for (const name of names) {
        const code = fs.readFileSync(new URL('../js/' + name, import.meta.url), 'utf8');
        vm.runInContext(code, ctx, { filename:name });
      }
    },
  });
  ctx.self = ctx;
  ctx.importScripts('worker.js');
  return ctx;
}

const RET = 0xd65f03c0, BR = 0xd61f0100, NOP = 0xd503201f;
const STP = 0xa9bf7bfd, LDP = 0xa8c17bfd, FRAME = 0x910003fd;
const ADRP = 0x90000000, ADD = 0x91002000, LOAD = 0xf9400000;
const base = 0x100000000n;

async function discover(bridge, limit = 400000, cancel = false, autoWasm = false) {
  const w = loadWorker(bridge);
  const words = new Uint32Array(768).fill(NOP);
  words.set([0x94000008, 0x94000000, 0x54000060, 0x14000003, LOAD, RET, STP, FRAME, RET]);
  words.set([0x94000005, STP, FRAME, LDP, NOP, 0x17fffffd, RET, LOAD, RET], 57);
  words.set([STP, FRAME, LDP, 0x17ffff84, RET, 0xd503249f, RET, 0xd503245f], 123);
  words.set([ADRP, ADD, RET, ADRP, ADD, RET, 0xd69f0bff, RET, 0x4ddf81b5], 187);
  words.set([BR, LOAD, BR, LOAD, BR, LOAD, BR, LOAD, BR], 249);
  for (let i = 315; i < 334; i += 2) words.set([LOAD, 0x14000001], i);
  for (let i = 378; i < 402; i += 4) words.set([16, 8, 4, 4], i);
  words.set([RET, 0x13836d9f, 0xfa1703ff, RET, LOAD, RET], 447);
  words.set([LDP, ADD, 0x17fffe14, RET, LOAD, RET, 0x5500201f, LOAD], 505);
  words.set([0x94000000, 0xb4ffffe0, 0x37ffffc0, 0x14000000, 0x97fffffc], 574);
  words.set([0xf8408c08, 0xf9400108, BR, NOP], 688);

  const metadata = new BigUint64Array(72);
  // A vtable spans a batch boundary, then a gap breaks its authority.
  metadata.set([0n, base + 0x4010n, base + 40n, base + 44n, 0n, base + 48n], 29);
  w.binary = new Blob([words, metadata]);
  w.codeSize = BigInt(words.byteLength);
  w.limit = limit;
  w.cancel = cancel;
  w.autoWasm = autoWasm;
  const result = await vm.runInContext(`(async () => {
    file = binary;
    fileSize = BigInt(file.size);
    const code = { id:'code', fileOffset:0n, vmAddr:0x100000000n, size:codeSize,
      segment:'__TEXT', section:'__text', exec:true };
    const data = { id:'data', fileOffset:codeSize, vmAddr:0x100004000n, size:fileSize-codeSize,
      segment:'__DATA_CONST', section:'__const' };
    const slice = { regions:[code, data], info:{
      architecture:'arm64', filetype:1, isArm64:true, textVM:code.vmAddr,
      relocations:[{ segment:code.segment, section:code.section, address:code.vmAddr + 4n,
        type:2, pcrel:true, length:2 }],
    } };
    regions.set(code.id, code);
    slices = [slice];
    if (cancel) cancelledRequests.add('0:1');
    const result = await handle({t:'guessFunctions', regionId:'code', autoWasm, limit, requestId:1, epoch:0});
    if (cancel) return {cancelled:result.cancelled, cacheSize:__metaReadCacheByReq.size};
    const ev = await __functionEvidence(code, slice, 2, limit, 0, autoWasm);
    for (const [key, value] of Object.entries(ev)) {
      if (value?.forEach && !Array.isArray(value)) {
        const addrs = [];
        value.forEach(addr => addrs.push(addr));
        ev[key] = addrs;
      }
    }
    return {result, ev};
  })()`, w);
  return structuredClone(result);
}

test('REG-DISCOVERY-WINDOW: classic worker sparse scans preserve open windows, relocations and caps', async (t) => {
  const old = globalThis.HEX_ENGINE;
  t.after(() => { if (old === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = old; });
  globalThis.HEX_ENGINE = 'auto';
  const expected = await discover({});
  assert.equal(expected.ev.directCalls.includes(base + 4n), false);
  assert.ok(expected.ev.directCalls.includes(base + 574n * 4n));
  assert.ok(expected.ev.interiorFrameSetups.length >= 2);
  assert.ok(expected.ev.repeatedThunkStarts.length >= 3);
  assert.ok(expected.ev.repeatedDirectTailStarts.length >= 5);
  assert.ok(expected.ev.trapPeriodicGroups.length);
  assert.ok(expected.ev.structured.includes(base + 44n));
  assert.equal(expected.ev.structured.includes(base + 48n), false);

  const domains = ['function_discovery', 'function_evidence', 'function_metadata'];
  const before = domains.map(d => getWasmCallCount(d));
  const batch = { ...engine, DISCOVERY_SCAN_WORDS:64 };
  assert.deepEqual(await discover(batch), expected);
  const streams = getWasmCallCount("function_stream");
  const decisions = getWasmCallCount('function_decisions');
  assert.deepEqual(await discover(batch, 400000, false, true), expected);
  assert.ok(getWasmCallCount('function_decisions') >= decisions+2);
  assert.ok(getWasmCallCount("function_stream") > streams);
  await assert.rejects(discover({...batch, wasmFunctionStream:null},400000,false,true), /AUTO_WASM_REQUIRED/);
  domains.forEach((d, i) => assert.ok(getWasmCallCount(d) > before[i], d));
  assert.deepEqual(await discover(batch, 2), await discover({}, 2));
  assert.deepEqual(await discover(batch, 100, true), {cancelled:true, cacheSize:0});

  let attempts = 0;
  assert.deepEqual(await discover({ ...batch, wasmArm64FunctionDiscovery(...args) {
    return ++attempts % 2 === 0 ? null : engine.wasmArm64FunctionDiscovery(...args);
  }}), expected);
  assert.ok(attempts > 2);
  globalThis.HEX_ENGINE = 'js';
  const disabled = getFallbackCount('function_discovery:wasm_disabled');
  assert.deepEqual(await discover(batch), expected);
  assert.ok(getFallbackCount('function_discovery:wasm_disabled') > disabled);
  await assert.rejects(discover(batch, 400000, false, true), /AUTO_WASM_REQUIRED/);
});

test('REG-DISCOVERY-POINTERS: pointer formats, signed deltas, no wraparound or partial records', (t) => {
  const old = globalThis.HEX_ENGINE;
  t.after(() => { if (old === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = old; });
  globalThis.HEX_ENGINE = 'auto';
  const w = loadWorker({});
  const data = new BigUint64Array([0n, 4n, 5n, base, base + 4n, base + 8n,
    0x8000000000000004n, 0xc000000000000004n, 0x4000000000000004n, 0x1111000000000004n]);
  for (const fmt of [0, 1, 2, 6, 7, 9, 10, 12]) {
    const offsets = [];
    data.forEach((v, index) => {
      const ptr = w.sanitizeStubPointer(v, base, fmt);
      if (ptr != null && ptr >= base && ptr < base + 8n && !(ptr & 3n)) offsets.push(index * 8);
    });
    assert.deepEqual([...engine.wasmArm64FunctionMetadata(new Uint8Array(data.buffer),
      0n, base, base, base + 8n, 0, fmt)], offsets);
  }
  const scan = engine.wasmArm64FunctionMetadata;
  const delta = new Uint8Array(new Int32Array([-8, 4, 16, -1]).buffer);
  assert.deepEqual([...scan(delta, base + 8n, base, base, base + 8n, 1, 0)], [0]);
  assert.deepEqual([...scan(delta, base + 8n, base, base, base + 8n, 2, 0)], [0, 4]);
  assert.deepEqual([...scan(delta, base + 8n, base, base, base + 8n, 3, 0)], [4]);
  assert.deepEqual([...scan(delta, 0n, 0xfffffffffffffffcn, 0n, 8n, 3, 0)], []);
  assert.equal(scan(delta, 0n, base, 0n, 1n << 64n, 0, 0), null);
  assert.equal(scan(delta.subarray(0, 4), 0n, base, 0n, 16n, 0, 0), null);
});

test('REG-DISCOVERY-WINDOW: bound scratch and packed offsets even on dense input', (t) => {
  const old = globalThis.HEX_ENGINE;
  t.after(() => { if (old === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = old; });
  globalThis.HEX_ENGINE = 'auto';
  const scan = engine.wasmArm64FunctionDiscovery;
  const bytes = new Uint8Array(4 * 65536);
  const events = scan(bytes);
  assert.equal(events.length, 2 * 65536);
  assert.equal(events.at(-2) & 0xffff, 65535);
  assert.equal(scan(new Uint8Array(bytes.length + 4)), null);
  assert.equal(scan(bytes.subarray(1)), null);
  assert.equal(scan(new Uint8Array(new Uint32Array(4096).fill(NOP).buffer)).length, 12);
  const ex = getHexEngineExports();
  assert.equal(ex.hex_arm64_function_discovery(0, 1, 0, 0, 0), -1);
  assert.equal(ex.hex_arm64_function_discovery(-8, 3, 1, -8, 3), -1);
  assert.equal(ex.hex_arm64_function_metadata(-8, 4, 0n, 0n, 0n, 100n, 1, 0, -8, 4), -1);
});

test('REG-DISCOVERY-BITMAP: direct evidence preserves mixed windows and high addresses', async (t) => {
  const old = globalThis.HEX_ENGINE;
  t.after(() => { if (old === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = old; });
  globalThis.HEX_ENGINE = 'auto';
  const words = new Uint32Array(512).fill(NOP);
  // The first BL is relocated, the second one is real. B; RET must still
  // mark the RET boundary when B is handled as a bitmap-only event.
  words.set([0x94000000, 0x94000000, 0x14000002, RET, STP, FRAME, 0x54ffffc0], 32);
  words.set([LDP, 0x17fffffe, BR, LOAD, BR, LOAD, BR, LOAD, BR], 88);
  words.set([ADRP, ADD, RET, ADRP, ADD, RET, 0x14000001, NOP, 0x14000001], 150);
  words.set([16, 4, 4, 4, 16, 4, 4, 4, 16, 4, 4, 4, 16, 4, 4, 4], 180);
  words.set([0x96000000, 0x95ffffff, 0x14800000, 0xb4ffffe0, 0x37ffffc0], 250);

  const events = engine.wasmArm64FunctionDiscovery(new Uint8Array(words.buffer), true);
  const flags = new Map();
  for (let i = 0; i < events.length; i += 2) flags.set(events[i] & 0xffff, events[i]);
  assert.ok(flags.get(32) & (1 << 31));
  assert.ok(flags.get(34) & (1 << 31));
  assert.ok(flags.get(35) & (1 << 30));
  assert.ok(flags.get(89) & (1 << 27));
  assert.equal(flags.get(89) & (1 << 31), 0);
  assert.equal(flags.get(156) & (1 << 31), 0);
  assert.equal(flags.get(196) & (1 << 31), 0);

  async function collect(bridge, origin) {
    const worker = loadWorker(bridge);
    worker.origin = origin;
    worker.binary = new Blob([words]);
    return structuredClone(await vm.runInContext(`(async () => {
      file = binary;
      fileSize = BigInt(file.size);
      const region = { id:'code', vmAddr:origin, size:fileSize, fileOffset:0n };
      const slice = { regions:[region], info:{ filetype:1, isArm64:true,
        relocations:[{segment:'', section:'', address:origin + 128n, type:2, pcrel:true, length:2}] } };
      const ev = await __functionEvidence(region, slice, 1, 200000, 0);
      for (const key in ev) {
        if (ev[key]?.forEach && !Array.isArray(ev[key])) {
          const addrs = [];
          ev[key].forEach(addr => addrs.push(addr));
          ev[key] = addrs;
        }
      }
      return ev;
    })()`, worker));
  }
  for (const origin of [0n, (1n << 64n) - BigInt(words.byteLength), 1n << 64n]) {
    const reference = await collect({}, origin);
    assert.equal(reference.directCalls.includes(origin + 128n), false);
    assert.ok(reference.terminalStarts.includes(origin + 140n));
    for (const size of [63, 64, 512]) {
      assert.deepEqual(await collect({ ...engine, DISCOVERY_SCAN_WORDS:size }, origin), reference);
    }
  }
});

test('REG-DISCOVERY-RECORDS: compact pages, common encoding bounds, LSDA truncation and aliases',()=>{
  const ctx=loadWorker(engine);
  const buf=new Uint8Array(256), view=new DataView(buf.buffer);
  const set=(p,x)=>view.setUint32(p,x,true);
  set(0,1);set(4,28);set(8,1);set(20,32);set(24,4);
  set(28,0x80000000);
  for (let i=0; i<4; ++i) {
    set(32+12*i,32*i); set(36+12*i,[80,112,112,0][i]);set(40+12*i,160+16*i);
  }
  set(80,2);set(84,8|(2<<16));set(88,8);set(96,16);set(100,0x80000000);
  set(112,3);set(116,12|(2<<16));set(120,20|(1<<16));set(124,0x01000004);set(128,8);
  for (let i=0; i<6; ++i) {set(160+8*i,i*4);set(164+8*i,i%2===0?16+i:0);}
  const records=(...args)=>ctx.discoveryRecords(engine,...args);
  for (const fn of ['parseUnwindStarts','parseUnwindLsdaEntries']) {
    for (const cap of [0,1,2,4,8,100]) {
      const opts={maxWork:cap,maxResults:cap};
      const expected=ctx.MachO[fn](buf,base,opts);
      const actual=ctx.MachO[fn](buf,base,{...opts,records});
      assert.deepEqual(actual,expected);
      assert.equal(actual.truncationReason,expected.truncationReason);
    }
  }
  assert.throws(()=>ctx.discoveryRecords({},buf,0,0,0),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-DISCOVERY-RECORDS: atomic ObjC lists across windows, Swift slots and initializer filtering',async()=>{
  const ctx=loadWorker(engine), data=new Uint8Array(262144+64);
  const view=new DataView(data.buffer), set=(p,x)=>view.setUint32(p,x,true);
  const start=262144-4;
  set(start,0x8000000c);set(start+4,2);
  set(start+16,32-start-16);set(start+28,40-start-28);
  set(start+32,24);set(start+36,1);
  view.setBigUint64(start+56,base+48n,true);
  const slice={info:{textVM:base},regions:[{section:'__objc_methlist',size:BigInt(data.length),fileOffset:0n,vmAddr:base}]};
  ctx.readMetadataRange=async()=>data;
  const call=native=>ctx.objcMethodImplementationStarts(slice,base,base+64n,base,1,0,native);
  const oracle=await call(null);
  assert.deepEqual([...oracle],[base+32n,base+40n,base+48n]);
  assert.deepEqual(await call(engine),oracle);
  set(start+28,3);
  assert.deepEqual([...(await call(engine))],[base+48n]);
  slice.regions[0].section='__init_offsets';
  data.fill(0);set(0,4);set(4,8);set(8,15);set(12,64);
  const init=native=>ctx.initializerFunctionStarts(slice,base,base+64n,base,1,0,native);
  assert.deepEqual(await init(engine),await init(null));
  const records=engine.wasmDiscoveryRecords(data.subarray(0,24),1,8,4,base,0n,base,base+64n);
  assert.deepEqual([...records.values],[base+12n]);
});

test('REG-DISCOVERY-EH: cross-window CIEs, pointer widths, negative PC offsets, aliases and short fields',()=>{
  const ctx=loadWorker(engine);
  const records=(...args)=>ctx.discoveryRecords(engine,...args);
  const buf=new Uint8Array(262144+48), dv=new DataView(buf.buffer);
  const put=(i,x)=>dv.setUint32(i,x,true);
  put(0,16);
  buf.set([1,122,82,0,1,120,30,1,0x1b],8);
  for (const i of [20,262140,262156]) {
    put(i,12);put(i+4,i+4);put(i+8,4-i-8);put(i+12,8);
  }
  const opts={pointerSize:8,textBase:base,align:4n,execRanges:[{start:base,end:base+64n}]};
  const read=(data,extra={})=>ctx.MachO.parseEhFrameRanges(data,base,{...opts,...extra});
  const expected=read(buf);
  assert.equal(expected.length,3);
  assert.equal(expected[2].start,base+4n);
  assert.deepEqual(read(buf,{records}),expected);
  for (const pointerSize of [4,8]) {
    for (const enc of [0,1,2,3,4,9,10,11,12,16,27,32,80,128,255]) {
      buf[16]=enc;
      for (const n of [30,36,48]) {
        const data=buf.subarray(0,n);
        assert.deepEqual(read(data,{pointerSize,records}),read(data,{pointerSize}));
      }
    }
  }
  const entries=[{lsda:base,functionStart:base+16n},{lsda:base,functionStart:base+32n}];
  const table=Uint8Array.of(255,255,1,8,0,1,4,0,1,2,0,0);
  const pads=(b,extra={})=>ctx.MachO.parseLsdaLandingPads(b,base,entries,{...opts,...extra});
  assert.deepEqual([...pads(table,{records})],[base+20n,base+36n]);
  let seed=123;
  for (let k=0;k<256;k++) {
    const data=new Uint8Array(48);
    for (let i=0;i<48;i++) data[i]=(seed=(seed*1664525+1013904223)>>>0)>>>24;
    data.set([255,255,k&15,44]);
    assert.deepEqual(pads(data,{records}),pads(data));
  }
});

test('REG-DISCOVERY-OBJC: require selector, type and executable membership before accepting the entire list',()=>{
  const ctx=loadWorker(engine);
  const records=(...args)=>ctx.discoveryRecords(engine,...args);
  const buf=new Uint8Array(262144+64),dv=new DataView(buf.buffer);
  const regions=['__objc_methname','__objc_methtype','__text'].map((section,i)=>({
    section,vmAddr:base+BigInt(i*64),size:64n,exec:i===2,
  }));
  const p=262140;
  dv.setUint32(p,0xc000000c,true);
  dv.setUint32(p+4,2,true);
  for (let j=0;j<6;j++) {
    const q=p+8+j*4;
    dv.setInt32(q,64*(j%3)+(j>=3?4:0)-q,true);
  }
  const read=(extra={})=>ctx.MachO.parseObjcMethodStarts(buf,base,{regions,imageBase:base,...extra});
  assert.deepEqual([...read({records})],[base+128n,base+132n]);
  for (const maxWork of [0,32,65536,65537,65538,200000]) {
    const expected=read({maxWork}), actual=read({records,maxWork});
    assert.deepEqual(actual,expected);
    assert.equal(actual.truncationReason,expected.truncationReason);
  }
  dv.setInt32(p+24,8,true);
  assert.deepEqual([...read({records})],[]);
  assert.deepEqual(read({records}),read());
});

test('REG-DISCOVERY-SWIFT: descriptor aliases, metadata initialization, vtables and override targets',async()=>{
  const ctx=loadWorker(engine);
  const bytes=new Uint8Array(256),dv=new DataView(bytes.buffer);
  const put=(p,x)=>dv.setUint32(p,x,true);
  put(0,32);put(4,28);put(32,0xe0010010);put(44,128-44);put(88,132-88);
  put(96,1);put(104,136-104);put(108,1);put(120,140-120);
  ctx.readMetadataRange=async()=>bytes.subarray(0,8);
  ctx.readMappedVM=async(_,addr,len)=>bytes.subarray(Number(addr-base),Number(addr-base)+len);
  const slice={regions:[{section:'__swift5_types',fileOffset:0n,vmAddr:base,size:8n}]};
  const read=native=>ctx.swiftReflectionFunctionStarts(slice,base+128n,base+192n,1,0,native);
  const oracle=await read(null);
  assert.deepEqual([...oracle],[128n,132n,136n,140n].map(x=>base+x));
  assert.deepEqual(await read(engine),oracle);
  put(32,0xe0010090);
  assert.deepEqual([...(await read(engine))],[base+128n]);
});

test('REG-DISCOVERY-OFFSET: oversized windows fail before reading or wrapping offsets',async()=>{
  const w=loadWorker(engine);
  await assert.rejects(w.guessFunctions({autoWasm:true},{
    region:{vmAddr:base,size:0x100000001n},
  }),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-DISCOVERY-LOAD-ABORT: cancellation settles before the delayed dyld decoder loads', async () => {
  const { registerHooks } = await import('node:module');
  const { Backend } = await import('../js/backend.js');
  const controller = new AbortController();
  const reason = new Error('cancel analysis');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const key = Symbol.for('REG-DISCOVERY-LOAD-ABORT');
  globalThis[key] = () => { controller.abort(reason); return gate; };
  const source = `await globalThis[Symbol.for('REG-DISCOVERY-LOAD-ABORT')]();
    export function augmentAnalysisResultWithChainedImports() { throw Error('unexpected read'); }`;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './chained.js' && context.parentURL?.endsWith('/js/backend.js')) {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
      }
      return next(specifier, context);
    },
  });
  try {
    const backend = Object.create(Backend.prototype);
    backend._callTo = () => Promise.resolve({});
    const started = new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
    const pending = backend._analyzeCurrentMachO(0, { signal: controller.signal });
    const outcome = pending.then(() => null, error => error);
    await Promise.race([started, outcome]);
    assert.equal(controller.signal.aborted, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await Promise.race([outcome, Promise.resolve('still pending')]), reason);
  } finally {
    release();
    hook.deregister();
    delete globalThis[key];
  }
});

test('REG-DISCOVERY-CHAIN: solve adjacent branch runs once and keep the pass-order cap', async () => {
  // Both runs point outside the region. Their trailing RETs seed two
  // known starts. With one free slot the left run must win the tie.
  const branch = 0x14010000;
  async function run(words, limit, bridge) {
    const w = loadWorker(bridge || {});
    w.binary = new Blob([Uint32Array.from(words)]);
    w.limit = limit;
    w.auto = !!bridge;
    return vm.runInContext(`(async () => {
      file=binary; fileSize=BigInt(file.size);
      const region={id:'r',fileOffset:0n,vmAddr:0xffff000000000000n,size:fileSize,exec:true};
      const result=await guessFunctions({regionId:'r',limit,autoWasm:auto,requestId:1,epoch:0},
        {region,slice:{regions:[region],info:{architecture:'arm64',isArm64:true}}});
      return Array.from(result.starts, a=>Number((a-region.vmAddr)/4n)).join(',');
    })()`, w);
  }
  const words=[branch,branch,branch,RET,NOP,branch,branch,branch,RET];
  const calls=[];
  const batch={...engine,wasmDiscoveryDecisions(data,op,n,mode,...rest) {
    if (op===22) calls.push(mode);
    return engine.wasmDiscoveryDecisions(data,op,n,mode,...rest);
  }};
  for (const cap of [3,4,5,6,400000]) {
    const oracle=await run(words,cap);
    if (cap===3) assert.equal(oracle,'2,3,8');
    assert.equal(await run(words,cap,batch),oracle);
  }
  assert.equal(calls.filter(m=>m===7).length,5);
  assert.equal(calls.includes(5),false);
  // REG-DISCOVERY-EVENTS: each retained B must see its successor even
  // when every single word, including the final RET, arrives separately.
  const eventCalls=calls.filter(m=>m===8).length;
  assert.ok(eventCalls>0);
  assert.equal(await run(words,4,{...batch,DISCOVERY_SCAN_WORDS:1}),await run(words,4));
  assert.ok(calls.filter(m=>m===8).length>=eventCalls+words.length);
  await assert.rejects(run(words,6,{...engine,wasmDiscoveryDecisions(data,op,n,mode,...rest) {
    return op===22 && mode===8 ? null : engine.wasmDiscoveryDecisions(data,op,n,mode,...rest);
  }}),{code:'AUTO_WASM_REQUIRED'});
  await assert.rejects(run(words,6,{...engine,wasmDiscoveryDecisions(data,op,n,mode,...rest) {
    return op===22 && mode===7 ? null : engine.wasmDiscoveryDecisions(data,op,n,mode,...rest);
  }}),{code:'AUTO_WASM_REQUIRED'});
  const many=new Uint32Array(32771).fill(branch);
  many[many.length-1]=RET;
  const starts=(await run(many,400000,batch)).split(',');
  assert.equal(starts.length,many.length-1);
  assert.equal(starts[0],'1');
  assert.equal(starts.at(-1),'32770');
  // An internal branch target stops propagation even halfway through a run.
  const blocked=[0x14000002,branch,branch,branch,RET];
  assert.equal(await run(blocked,10,batch),'3,4');
  assert.equal(engine.wasmDiscoveryDecisions(new Uint32Array(5),22,2,7,1),null);
  assert.equal(engine.wasmDiscoveryDecisions(new Uint32Array(6),22,2,7,1),null);
});

// REG-MACHO-DISCOVERY-BOUNDARIES: later scans once split 0x10006A590 at
// +0x5c and counted padding after each Objective-C stub as another function.
test('complete LC starts survive discovery, partial LC permits guesses and stub padding is not an entry', async () => {
  for (const autoWasm of [false, true]) {
    const w = loadWorker(autoWasm ? engine : {});
    const words = new Uint32Array(64).fill(NOP);
    words.set([RET, LOAD, RET], 22);
    // Two compact dispatch stubs, each followed by three BRK words.
    const stub = [0xb0000001, 0xf9400021, 0xf0004070, 0xf943d610, 0xd61f0200, 0xd4200020, 0xd4200020, 0xd4200020];
    const anonymous = stub.slice();
    anonymous[1] = 0xf9400421; // Reads an unmapped selector slot at +8.
    const binary = new Blob([words, new Uint32Array([...stub, ...anonymous]),
      new BigUint64Array([base + 0x3000n]), new Uint8Array([97,98,99,0]),
      new Uint8Array([0x80, 2, 0xc0, 1, 0])]);
    Object.assign(w, { binary, autoWasm });
    const data = await vm.runInContext(`(async()=>{
      file=binary; fileSize=BigInt(file.size);
      const base=0x100000000n;
      const regs=[
        {id:'t', section:'__text', vmAddr:base+256n, fileOffset:0n, size:256n, exec:true},
        {id:'s', section:'__objc_stubs', vmAddr:base+4096n, fileOffset:256n, size:64n, exec:true},
        {id:'r', section:'__objc_selrefs', vmAddr:base+8192n, fileOffset:320n, size:8n},
        {id:'n', section:'__objc_methname', vmAddr:base+12288n, fileOffset:328n, size:4n},
      ];
      const info={architecture:'arm64', is64:true, textVM:base, functionStarts:{dataoff:332,datasize:5}};
      slices=[{regions:regs, info, offset:0n,size:fileSize}]; registerRegions(regs);
      const scan=(regionId,limit=100)=>handle({t:'guessFunctions',autoWasm,regionId,limit,requestId:2,epoch:0});
      const before=await analyzeSlice({sliceIndex:0,id:1,epoch:0});
      const text=await scan('t'), stubs=await scan('s'), limited=await scan('s',1);
      info.functionStarts.datasize=3;
      const partial=await analyzeSlice({sliceIndex:0,id:3,epoch:0});
      const guessed=await scan('t');
      info.functionStarts={dataoff:336,datasize:1};
      info.entry=base+256n;
      const empty=await analyzeSlice({sliceIndex:0,id:4,epoch:0});
      return {before,text,stubs,limited,partial,guessed,empty,fromEmpty:await scan('t')};
    })()`,w);
    assert.equal(data.before.functionStartsExact, true);
    assert.deepEqual([...data.before.funcs], [base + 256n, base + 448n]);
    assert.equal(data.partial.functionStartsExact, false);
    assert.equal(data.before.names.length, 1);
    assert.equal(data.empty.functionStartsExact, false);
    assert.ok(data.fromEmpty.starts.includes(base + 348n));
    assert.ok(data.guessed.starts.includes(base + 348n));
    assert.deepEqual([...data.text.starts], [...data.before.funcs]);
    assert.deepEqual([...data.stubs.starts], [base + 4096n, base + 4128n]);
    assert.equal(data.limited.starts.length, 1);
    assert.equal(data.limited.complete, false);
  }
});

// REG-MACHO-DISCOVERY-BOUNDARIES: a 21,216-byte S_SYMBOL_STUBS
// with reserved2=12 includes the first of 1,768 records too.
test('fixed-width symbol stubs use validated loader records including the first', async () => {
  const w = loadWorker(engine);
  w.binary = new Blob([new Uint32Array([ADRP, LOAD, BR, ADRP, LOAD, BR])]);
  const data = await vm.runInContext(`(async()=>{
    file=binary; fileSize=BigInt(file.size);
    const r={id:'s',section:'__stubs',vmAddr:0x100000000n,fileOffset:0n,size:fileSize,exec:true};
    const sec={name:r.section,addr:r.vmAddr,offset:r.fileOffset,size:r.size,stubs:true,reserved2:12,validMapping:true};
    const info={isArm64:true,segments:[{validMapping:true,sections:[sec]}]};
    const slice={regions:[r],info,offset:0n,size:fileSize};
    slices=[slice]; registerRegions(slice.regions);
    const result=await handle({t:'guessFunctions',autoWasm:true,regionId:'s',limit:100,requestId:2,epoch:0});
    sec.reserved2=16;
    const unaligned=__loaderRegionStarts(slice,r,100);
    sec.reserved2=12; sec.stubs=false;
    return {result,unaligned,notStubs:__loaderRegionStarts(slice,r,100)};
  })()`, w);
  assert.deepEqual([...data.result.starts], [base, base+12n]);
  assert.equal(data.result.complete, true);
  assert.equal(data.unaligned, null);
  assert.equal(data.notStubs, null);
});

// REG-NUMERIC-MACHO-DICE: classic Mach-O regions do not come from
// platform/describe. Lookup LC_DATA_IN_CODE before and after analysis.
test('classic worker number search preserves literals and excludes Mach-O data words', async () => {
  for (const outOfSlice of [false, true]) {
    const w = loadWorker(engine);
    // The second word would extend MOVZ into MOVZ + MOVK. Even one
    // declared data byte inside it must exclude the entire instruction.
    w.binary = new Blob([new Uint32Array([0, 0x52800000, 0x72aa5000, 5, 0x10001])]);
    w.outOfSlice = outOfSlice;
    w.__HEX_ENGINE_BRIDGE__ = engine;
    const scans = await vm.runInContext(`(async()=>{
      file=binary; fileSize=BigInt(file.size);
      const base=0x100000000n;
      const regs=[{id:'s',section:'__text',vmAddr:base,fileOffset:4n,size:8n,exec:true}];
      const info={architecture:'arm64',isArm64:true,is64:true,textVM:base,dataInCode:{dataoff:8,datasize:8},
        segments:[{vmaddr:base,fileoff:0n,filesize:8n,validMapping:true}]};
      slices=[{regions:regs,info,offset:4n,size:outOfSlice?8n:16n}]; registerRegions(regs);
      const scan=number=>handle({t:'search',regionId:'s',kind:'num',requestId:2,epoch:0,autoWasm:true,
        number:{narrow:number,wide:BigInt(number),float:false,arm64:true}});
      const first=await scan(0x52800000);
      await analyzeSlice({sliceIndex:0,id:1,epoch:0});
      return [first,await scan(0x52800000),await scan(0)];
    })()`,w);
    for (const scan of scans.slice(0,2)) {
      assert.equal(scan.results[0].text, outOfSlice ? 'MOVZ + MOVK' : '00 00 80 52');
      assert.equal(scan.results[0].instruction, outOfSlice ? 'MOVZ W0, #0x0 · MOVK W0, #0x5280, LSL #16' : undefined);
    }
    assert.equal(scans[2].results.some(h => h.text === 'MOVZ'), !outOfSlice);
  }
});
