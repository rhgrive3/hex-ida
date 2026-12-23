import assert from 'node:assert/strict';

const workers=[];
let added=0,removed=0;
class FakeWorker{
  constructor(){this.sent=[];this.terminated=false;this.onmessage=null;this.onerror=null;this.onmessageerror=null;this.throwNext=null;workers.push(this);}
  postMessage(m){if(this.throwNext){const error=this.throwNext;this.throwNext=null;throw error;}this.sent.push(m);}
  terminate(){this.terminated=true;}
}
globalThis.Worker=FakeWorker;
globalThis.document={hidden:false,addEventListener(){added++;},removeEventListener(){removed++;}};
const { Backend }=await import('../js/backend.js');

// Every worker RPC exit path must settle its local promise. A timeout/cancel or
// worker transport failure must never leave an entry orphaned in Backend.pending.
// Local settlement is authoritative even when the best-effort worker cancel message is lost.
{
  const b=new Backend();
  const pending=b._callTo('legacy','probe',{});
  assert.equal(b.pending.size,1);
  assert.equal(pending.cancel(),true);
  await assert.rejects(pending,(error)=>error?.name==='AbortError' && error?.code==='ABORT_ERR');
  assert.equal(b.pending.size,0,'cancel must remove and reject the pending RPC locally');
  assert.ok(b.legacyWorker.sent.some((m)=>m.t==='cancel' && m.requestId===pending.requestId),'cancel must still notify the worker best-effort');

  const a=b._callTo('legacy','probe',{});
  const c=b._callTo('legacy','probe',{});
  const other=b._callTo('platform','probe',{});
  b.legacyWorker.onerror({message:'legacy crashed'});
  await assert.rejects(a,(error)=>error?.code==='WORKER_FAILED');
  await assert.rejects(c,(error)=>error?.code==='WORKER_FAILED');
  assert.equal(b.pending.size,1,'worker failure must reject only requests owned by that worker');
  other.cancel();
  await assert.rejects(other,(error)=>error?.name==='AbortError');

  const decodeFailure=b._callTo('platform','probe',{});
  b.platformWorker.onmessageerror({message:'message decode failed'});
  await assert.rejects(decodeFailure,(error)=>error?.code==='WORKER_FAILED');
  assert.equal(b.pending.size,0,'messageerror must not orphan transport requests');

  b._worker('legacy').throwNext=new Error('post failed');
  const postFailure=b._callTo('legacy','probe',{});
  await assert.rejects(postFailure,/post failed/);
  assert.equal(b.pending.size,0,'synchronous postMessage failure must remove pending state');

  const chunk=b.fetchChunk('text',0,true);
  assert.equal(typeof chunk.cancel,'function','fetchChunk mapping must preserve cancellation');
  chunk.cancel();
  await assert.rejects(chunk,(error)=>error?.name==='AbortError');
  assert.equal(b.pending.size,0);

  const access=b.fieldAccessMany('text',[{offset:0x20n,size:4}]);
  assert.equal(typeof access.cancel,'function','fieldAccessMany mapping must preserve cancellation');
  access.cancel();
  await assert.rejects(access,(error)=>error?.name==='AbortError');
  assert.equal(b.pending.size,0);

  // #1286: a disassembly worker that fails must release *every* request it
  // owns, not just the one that happened to be observed. One pending request
  // cannot tell a per-request rejection apart from a whole-worker release, so
  // several are in flight here.
  const disasm=b._disassembleBytes(new Uint8Array([0,0,0,0]),0x1000n,'arm64');
  const disasmSecond=b._disassembleBytes(new Uint8Array([1,0,0,0]),0x1004n,'arm64');
  const disasmThird=b._disassembleBytes(new Uint8Array([2,0,0,0]),0x1008n,'arm64');
  const disasmWorker=b._disasmWorker;
  assert.ok(disasmWorker);
  assert.equal(b._disasmPending.size,3,'every decode request must be tracked while in flight');
  disasmWorker.onerror({message:'decoder crashed'});
  await assert.rejects(disasm,(error)=>error?.code==='WORKER_FAILED');
  await assert.rejects(disasmSecond,(error)=>error?.code==='WORKER_FAILED');
  await assert.rejects(disasmThird,(error)=>error?.code==='WORKER_FAILED');
  assert.equal(b._disasmPending.size,0,'disassembly worker failure must reject every local decode request');
  assert.equal(b._disasmWorker,null,'failed disassembly worker must be released');

  // A message that cannot be deserialised is the same class of transport
  // failure and must not leave the request hanging either.
  const disasmDecode=b._disassembleBytes(new Uint8Array([3,0,0,0]),0x100Cn,'arm64');
  const decodeWorker=b._disasmWorker;
  assert.ok(decodeWorker && decodeWorker!==disasmWorker,'a released worker must not be reused');
  decodeWorker.onmessageerror({message:'decode message failed'});
  await assert.rejects(disasmDecode,(error)=>error?.code==='WORKER_FAILED');
  assert.equal(b._disasmPending.size,0,'messageerror must not orphan decode requests');
  assert.equal(b._disasmWorker,null,'a worker that failed to decode a message must be released');
  b.dispose();
}

{
  const b=new Backend();
  assert.equal(added,2);
  const pending=b._callTo('legacy','probe',{});
  const pendingPlatform=b._callTo('platform','probe',{});
  const architectureProbe=b.probeArchitectures();
  assert.ok(workers.includes(b.legacyWorker) && workers.includes(b.platformWorker));
  b.dispose();
  const probeResult=await architectureProbe;
  assert.equal(probeResult.ok,false);
  let error=null;try{await pending;}catch(e){error=e;}
  assert.equal(error?.code,'BACKEND_DISPOSED');
  let platformError=null;try{await pendingPlatform;}catch(e){platformError=e;}
  assert.equal(platformError?.code,'BACKEND_DISPOSED');
  assert.equal(removed,2);
  b.dispose();
  assert.equal(removed,2,'dispose must be idempotent');
  let after=null;try{await b.probe();}catch(e){after=e;}
  assert.equal(after?.code,'BACKEND_DISPOSED');
  const workersBefore=workers.length;
  const disposedProbe=await b.probeArchitectures();
  assert.equal(disposedProbe.ok,false);
  assert.equal(workers.length,workersBefore,'disposed backend must not spawn probe workers');
  await assert.rejects(()=>b.open({name:'disposed.bin',size:1}), (error)=>error?.code==='BACKEND_DISPOSED');
  const epochAfterDispose=b.gen;
  assert.equal(b.advanceEpoch(),epochAfterDispose,'disposed backend epoch advance must be a no-op');
}

delete globalThis.document;
const { ProductWorkspace }=await import('../js/workspace.js');
const region={id:'text',exec:true,vmAddr:0x1000n,size:0x100n,fileOffset:0n};
const makeBackend=(hash,{fail=false}={})=>({
  disposed:0,
  async open(){return {name:'base',slices:[{info:{architecture:'arm64'},capability:{architecture:'arm64'},regions:[region]}]};},
  async ensureContentHash(){if(fail)throw new Error('hash failed');return hash;},
  async analyze(){return {addrs:new BigUint64Array(0),kinds:new Uint8Array(0),flags:new Uint8Array(0),names:[],funcs:new BigUint64Array([0x1000n]),functionStartsComplete:true};},
  dispose(){this.disposed++;},
});
{
  const made=[];
  const app={store:{get:()=>null},backend:{},symbols:null};
  const ws=new ProductWorkspace(app,{backendFactory:()=>{const b=makeBackend('h'+made.length);made.push(b);return b;},storage:null});
  ws.identity={hash:'current',metadata:{architecture:'arm64'}};
  await ws.loadBaseline({name:'a'});
  assert.equal(made[0].disposed,0);
  await ws.loadBaseline({name:'b'});
  assert.equal(made[0].disposed,1,'replaced owned baseline must be disposed');
  assert.equal(made[1].disposed,0);
  ws.dispose();
  assert.equal(made[1].disposed,1,'workspace dispose must release current owned baseline');
}
{
  const failed=makeBackend('bad',{fail:true});
  const app={store:{get:()=>null},backend:{},symbols:null};
  const ws=new ProductWorkspace(app,{backendFactory:()=>failed,storage:null});
  ws.identity={hash:'current',metadata:{architecture:'arm64'}};
  await assert.rejects(()=>ws.loadBaseline({name:'bad'}),/hash failed/);
  assert.equal(failed.disposed,1,'failed owned baseline must be disposed');
}
{
  const external=makeBackend('external');
  const owned=makeBackend('owned');
  const app={store:{get:()=>null},backend:{},symbols:null};
  const ws=new ProductWorkspace(app,{backendFactory:()=>owned,storage:null});
  ws.identity={hash:'current',metadata:{architecture:'arm64'}};
  await ws.loadBaseline({name:'external'},{backend:external});
  await ws.loadBaseline({name:'owned'});
  assert.equal(external.disposed,0,'borrowed backend must not be disposed by workspace');
  ws.dispose();
  assert.equal(owned.disposed,1);
}

// Mach-O transports exact bigint file positions while slice offsets are
// numbers. Both the requested and speculatively cached page must keep that
// position exact; failing the worker read must also settle the caller.
{
  const b = new Backend();
  const page = 65536;
  const addr = 0x100000000n;
  const position = 0x20000000000011n;
  const bytes = new Uint8Array(4 * page);
  bytes[page] = 17;
  bytes[2 * page] = 23;
  let calls = 0;
  let reply = Promise.resolve({ found: true, fileOffset: position, bytes });
  b.call = () => { calls++; return reply; };
  const first = await b.readAt(addr + BigInt(page), page, false, { readAhead: true });
  const next = await b.readAt(addr + BigInt(2 * page), page, false, { readAhead: true });
  assert.equal(first.fileOffset, position + BigInt(page));
  assert.equal(next.fileOffset, position + BigInt(2 * page));
  assert.equal(first.bytes[0], 17);
  assert.equal(next.bytes[0], 23);
  assert.equal(calls, 1, 'adjacent page uses the prefetched block');
  reply = Promise.resolve({ found: true, fileOffset: 0, bytes });
  const numberOffset = await b.readAt(addr + BigInt(5 * page), page, false, { readAhead: true });
  assert.equal(numberOffset.fileOffset, page);
  reply = Promise.reject(new Error('prefetch failed'));
  await assert.rejects(b.readAt(addr + BigInt(8 * page), page, false, { readAhead: true }), /prefetch failed/);
  b.dispose();
}

// REG-AUTO-WASM-WORKER-CODE: worker errors cross as plain text, but automatic
// callers stop on error.code. Every automatic scan must restore that code, stay
// cancellable, and leave other failures and manual scans unchanged.
for (const [name, start] of [
  ['fieldAccess', (b, auto) => b.fieldAccessMany('r', [], auto)],
  ['valueShapes', (b, auto) => b.valueShapes('r', null, auto)],
]) {
  const b = new Backend();
  let fail;
  let cancelled = 0;
  b._engineWorker = () => 'legacy';
  b._canUseParallelScan = () => false;
  b.call = b._callTo = () => Object.assign(new Promise((_, reject) => { fail = reject; }), { requestId: 7, cancel: () => { cancelled++; return true; } });
  const auto = start(b, true);
  assert.equal(auto.requestId, 7);
  assert.equal(auto.cancel(), true);
  assert.equal(cancelled, 1);
  fail(new Error(`AUTO_WASM_REQUIRED: ${name}`));
  await assert.rejects(auto, (e) => e.code === 'AUTO_WASM_REQUIRED' && e.domain === name);
  const other = start(b, true);
  fail(new Error('other failure'));
  await assert.rejects(other, (e) => e.code === undefined && e.message === 'other failure');
  const manual = start(b, false);
  fail(new Error('AUTO_WASM_REQUIRED'));
  await assert.rejects(manual, (e) => e.code === undefined);
  b.dispose();
}

console.log('backend/workspace disposal regressions: PASS');
