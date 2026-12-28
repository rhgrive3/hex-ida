import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as bridge from '../js/core/scan-worker-bridge.js';
import { getWasmCallCount } from '../js/core/hex-engine-bridge.js';

function worker(file, engine = 'auto') {
  const reply = Promise.withResolvers();
  const progress = [];
  const context = vm.createContext({
    console, TextDecoder, TextEncoder, performance, setTimeout, clearTimeout,
    Uint8Array, Uint16Array, Uint32Array, Int32Array, BigUint64Array, ArrayBuffer, DataView,
    HEX_ENGINE: engine, __HEX_SCAN_BRIDGE__: bridge,
    importScripts(...paths) {
      for (const path of paths) {
        const src = fs.readFileSync(new URL('../js/' + path, import.meta.url), 'utf8');
        vm.runInContext(src, context, { filename:path });
      }
    },
    postMessage(msg) {
      if (msg.t === 'progress') progress.push(msg.done);
      else if (!msg.ok) reply.reject(new Error(msg.error));
      else reply.resolve(msg.result);
    },
  });
  context.self = context;
  context.importScripts(file);
  return { context, reply:reply.promise, progress };
}

const base = 0x1000n;
const nop = 0xd503201f;
const back = (from, to) => (0x14000000 | ((to - from) & 0x3ffffff)) >>> 0;
const cond = (from, to) => (0x54000000 | (((to - from) & 0x7ffff) << 5)) >>> 0;
function fixture() {
  const code = new Uint32Array(65552).fill(nop);
  // REG-STAGE1-CARRY: x0=0 on entry. ADRP x1,-2 pages followed by
  // ADD x0,x1,#1,LSL #12 produces 2^64 in this unwrapped provenance domain.
  code.set([0xf0ffffe0, nop, 0xd0ffffe1, 0x91400420, cond(4, 1)]);
  code[5] = 0xd65f03c0;
  code[6] = 0x90000003; // ADRP x3
  code[8191] = 0xb0ffffc3; // same value, no kill
  code[8192] = cond(8192, 7);
  code[8193] = 0x58000004; // LDR x4, literal
  code[8194] = cond(8194, 7);
  code[65536] = 0x5800001f;
  code[65537] = back(65537, 7); // OR into the existing mask before B resets
  code[65538] = 0x58000005;
  code[65539] = back(65539, 7); // rejected across unaligned function boundary
  code[65540] = 0x94000008; // BL into next chunk
  code[65541] = 0xd61f0000; // BR x0 is not a direct edge
  const region = { id:'text', vmAddr:base, fileOffset:1n, size:BigInt(code.byteLength) };
  const file = new Blob([new Uint8Array(1), code]);
  return { file, region, functionStarts:[base + 65537n * 4n + 1n, base, base], chunkStart:0, chunkEnd:65542 * 4 };
}

test('REG-STAGE1-BATCH: classic parallel worker runs native branch and loop passes across batches', async () => {
  const input = fixture();
  const calls = () => [getWasmCallCount('arm64_decode'), getWasmCallCount('loop_kills')];
  const start = calls();
  const run = async engine => {
    const { context, reply, progress } = worker('scan-worker.js', engine);
    context.onmessage({data:{ t:'scanStage1', id:1, epoch:1, ...input }});
    const result = await reply;
    assert.equal(result.cancelled, false);
    assert.equal(progress.at(-1), input.chunkEnd);
    assert.deepEqual(progress, progress.slice().sort((a,b) => a - b));
    return result;
  };
  const expected = await run('js');
  assert.deepEqual(calls(), start);
  assert.deepEqual([...expected.loopKillAddrs], [base + 4n, base + 28n]);
  assert.deepEqual([...expected.loopKillMasks], [3, 0x80000010]);
  assert.deepEqual([...expected.crossChunkForwardTargets], [base + 65548n * 4n]);
  const actual = await run('auto');
  assert.deepEqual(actual.loopKillAddrs, expected.loopKillAddrs);
  assert.deepEqual(actual.loopKillMasks, expected.loopKillMasks);
  assert.deepEqual(actual.crossChunkForwardTargets, expected.crossChunkForwardTargets);
  assert.deepEqual(calls(), [start[0] + 2, start[1] + 9]);
});

test('REG-STAGE1-SNAPSHOT: a retained header includes updates made on a later page', async () => {
  const { context } = worker('scan-worker.js');
  const code = new Uint32Array(16386).fill(nop);
  // The first page saves a header but has no backedge. The second page
  // writes x4 then B resets the live state. The last page kills x5.
  code.set([0x58000004, back(8193, 0)], 8192);
  code.set([0x58000005, back(16385, 0)], 16384);
  const input = { file:new Blob([code]), chunkStart:0, chunkEnd:code.byteLength,
    region:{vmAddr:base, fileOffset:0n, size:BigInt(code.byteLength)}, functionStarts:[base] };
  const core = context.HexScanCore;
  const oracle = await core.scanStage1Chunk(input);
  assert.deepEqual([...oracle.loopKillMasks], [48]);
  const actual = await core.scanStage1Chunk({...input, bridge, autoWasm:true});
  assert.deepEqual(actual.loopKillAddrs, oracle.loopKillAddrs);
  assert.deepEqual(actual.loopKillMasks, oracle.loopKillMasks);
});

test('REG-STAGE1-OWNERS: automatic loop ownership and cross-page mask union require Wasm', async () => {
  const { context } = worker('scan-worker.js');
  const input = fixture();
  const core = context.HexScanCore;
  const expected = await core.scanStage1Chunk(input);
  let pages = 0;
  const native = { ...bridge, wasmDiscoveryDecisions(...args) {
    if (args[1] === 22 && args[3] === 9) pages++;
    return bridge.wasmDiscoveryDecisions(...args);
  }};
  const result = await core.scanStage1Chunk({...input, bridge:native, autoWasm:true});
  assert.equal(pages, 2);
  assert.deepEqual(result.loopKillAddrs, expected.loopKillAddrs);
  assert.deepEqual(result.loopKillMasks, expected.loopKillMasks);
  assert.deepEqual(result.crossChunkForwardTargets, expected.crossChunkForwardTargets);
  await assert.rejects(core.scanStage1Chunk({...input, autoWasm:true,
    bridge:{...native, wasmDiscoveryDecisions:() => null}}), /AUTO_WASM_REQUIRED: loop_owners/);
  const malformed = new Uint32Array([0, 0xffffffff, 12, 4, 16, 8, 0, 0]);
  assert.equal(bridge.wasmDiscoveryDecisions(malformed, 22, 1, 9, 2, 20), null);
});

test('REG-STAGE1-BATCH: standard single worker uses the same entry kills for scan and xrefs', async () => {
  const { context } = worker('worker.js');
  const { file, region, functionStarts } = fixture();
  context.functionStartsForRegion = () => functionStarts;
  context.readScanBlock = async (offset, size) =>
    new Uint8Array(await file.slice(Number(offset), Number(offset) + size).arrayBuffer());
  context.cancelled = () => false;
  const before = getWasmCallCount('loop_kills');
  const result = await context.__backwardLoopEntryKills(region, 2, 1);
  assert.equal(result.cancelled, false);
  assert.deepEqual([...result.entries.keys()], [base + 4n, base + 28n]);
  assert.deepEqual([...result.entries.get(base + 28n)], [4, 31]);
  assert.ok(getWasmCallCount('loop_kills') > before);
});

test('REG-STAGE1-BATCH: failed second batch replays JS without losing starts or double-counting kills', async () => {
  const { context } = worker('scan-worker.js');
  const input = fixture();
  const core = context.HexScanCore;
  const expected = await core.scanStage1Chunk(input);
  let batches = 0;
  const broken = { ...bridge, wasmScanArm64LoopKills(...args) {
    return ++batches === 2 ? null : bridge.wasmScanArm64LoopKills(...args);
  } };
  const result = await core.scanStage1Chunk({...input, bridge:broken, functionStarts:input.functionStarts.values()});
  assert.equal(batches, 2);
  assert.deepEqual(result, expected);
  let cancelled = false;
  const stopped = await core.scanStage1Chunk({...input, bridge, isCancelled:() => cancelled,
    readBlock:async () => { cancelled = true; return new Uint8Array(4); }});
  assert.equal(stopped.cancelled, true);
  assert.equal(stopped.__transfer.length, 0);
  cancelled = false;
  const last = await core.scanStage1Chunk({...input, bridge, isCancelled:() => cancelled,
    onProgress:(done, total) => { if (done === total) cancelled = true; }});
  assert.equal(last.cancelled, true);
  assert.equal(last.__transfer.length, 0);
  assert.deepEqual(await core.scanStage1Chunk({...input, bridge}), expected);
});

test('REG-STAGE1-BATCH: ABI rejects bad ranges, excessive blocks and invalid snapshot slots', () => {
  const state = new Uint32Array(100);
  const word = new Uint32Array([nop]);
  const header = new Uint32Array(68);
  assert.equal(bridge.wasmScanArm64Branches(word, base, 8, 0, 8, 8), null);
  assert.equal(bridge.wasmScanArm64Branches(word, 0xffffffffffffffffn, 0, 0, 4, 4), null);
  assert.equal(bridge.wasmScanArm64Branches(new Uint32Array(65537), base, 0, 0, 262148, 262148), null);
  assert.equal(bridge.wasmScanArm64LoopKills(word, base, 0, new Uint32Array([0x80000002]), state, header, 0), null);
  assert.equal(bridge.wasmScanArm64LoopKills(word, base, 0, new Uint32Array([0x80008001]), state, header, 0), null);
  assert.deepEqual(state, new Uint32Array(100));
  assert.deepEqual(header, new Uint32Array(68));
});

test('REG-STAGE1-ST1: full WASM decode preserves X0 across NEON transfers and resets on ERETAA/B', async () => {
  const calls = () => [getWasmCallCount('loop_kills'), getWasmCallCount('program_scan')];
  for (const mode of ['auto', 'wasm']) {
    const { context } = worker('scan-worker.js', mode);
    const core = context.HexScanCore;
    for (const op of [0x4c007020, 0x4c407020, 0xd69f0bff, 0xd69f0fff]) {
      const transfer = op < 0x80000000;
      // ADRP X0,page; NOP; loop: ADD X2,X0,#16; op; B.eq loop
      const code = new Uint32Array([0x90000000, nop, 0x91004002, op, cond(4, 2)]);
      const region = { vmAddr:base, fileOffset:0n, size:BigInt(code.byteLength) };
      const input = { file:new Blob([code]), region, chunkStart:0, chunkEnd:code.byteLength };
      const reference = await core.scanStage1Chunk(input);
      const expected = await core.scanProgramChunk({ ...input, ...reference });
      const before = calls();
      const native = await core.scanStage1Chunk({ ...input, bridge });
      const actual = await core.scanProgramChunk({ ...input, ...native, bridge });
      assert.deepEqual(calls(), before.map(x => x + 1));
      assert.deepEqual(native.loopKillAddrs, reference.loopKillAddrs);
      assert.deepEqual(native.loopKillMasks, reference.loopKillMasks);
      assert.deepEqual(actual.kinds, expected.kinds);
      assert.deepEqual(actual.refTo, expected.refTo);
      if (transfer) {
        assert.deepEqual([...native.loopKillMasks], [mode === 'wasm' ? 4 : 5]);
        assert.deepEqual([...actual.refTo], mode === 'wasm' ? [base + 16n] : []);
      } else if (mode === 'wasm') {
        assert.equal(native.loopKillMasks.length, 0);
      }
    }
  }
});

test('REG-STAGE1-LIVE: page-local headers never cross the bridge, repeated remote checks share one import',async()=>{
  const {context}=worker('scan-worker.js');
  const words=new Uint32Array(8196).fill(nop);
  words[1]=0x58000004;
  for (let i=3;i<8192;i+=2) words[i]=cond(i,i-1);
  words.set([cond(8192,0),0x58000005,cond(8194,0),back(8195,0)],8192);
  const input={file:new Blob([words]),region:{vmAddr:base,fileOffset:0n,size:BigInt(words.byteLength)},
    functionStarts:[base],chunkStart:0,chunkEnd:words.byteLength};
  const core=context.HexScanCore, oracle=await core.scanStage1Chunk(input);
  const pages=[];
  const native={...bridge,wasmScanArm64LoopKills(...args){
    const output=bridge.wasmScanArm64LoopKills(...args);
    pages.push([args[5].length,output?.live?.length]);
    return output;
  }};
  const found=await core.scanStage1Chunk({...input,bridge:native,autoWasm:true});
  assert.deepEqual(found.loopKillAddrs,oracle.loopKillAddrs);
  assert.deepEqual(found.loopKillMasks,oracle.loopKillMasks);
  assert.deepEqual(pages,[[0,1],[68,0]]);
  const state=new Uint32Array(100);
  const invalid=packet=>bridge.wasmScanArm64LoopKills(words.subarray(0,2),base,0,
    Uint32Array.from(packet),state,new Uint32Array(0),1,false,true,1);
  assert.equal(invalid([1,0,8,0,4,4,0]),null); // missing range start
  assert.equal(invalid([1,0,0,8,0,4,4,1]),null); // no such saved target
  assert.equal(invalid([1,0,0,8,0,4,8,0]),null); // source outside page
  assert.deepEqual(state,new Uint32Array(100));
});

test('REG-INTERACTIVE-GRAPH: a paused scan worker wakes on cancellation and ignores obsolete control messages', async () => {
  for (const cancel of [true, false]) {
    const { context, reply, progress } = worker('scan-worker.js');
    const send = data => context.onmessage({ data });
    send({ t:'scanStage1', id:7, requestId:42, epoch:1, autoWasm:true, background:true, ...fixture() });
    send({ t:'indexPriority', id:7, paused:true });
    send({ t:'indexPriority', id:6, paused:false });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(progress, []);
    if (cancel) send({ t:'cancel', id:7, epoch:1, requestId:42 });
    else send({ t:'indexPriority', id:7, paused:false });
    const result = await reply;
    assert.equal(result.cancelled, cancel);
    if (cancel) assert.deepEqual(progress, []);
    else assert.deepEqual([...result.loopKillAddrs], [base + 4n, base + 28n]);
  }
});
