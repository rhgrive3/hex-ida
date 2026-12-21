import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const root=new URL('../../',import.meta.url);
const load=file=>import(new URL(file,root));
const {NoteStore}=await load('js/names.js');
const {ScanWorkerPool}=await load('js/scan-pool.js');
const flush=()=>new Promise(r=>setImmediate(r));
function launch(path,globals={}) {
  const posts=[],warnings=[];
  const env={importScripts(){},postMessage(m){posts.push(m)},console:{warn(...a){warnings.push(a)}},...globals};
  env.self=env;
  const context=vm.createContext(env);
  vm.runInContext(readFileSync(new URL(path,root),'utf8'),context);
  return {posts,warnings,context,send:data=>env.onmessage({data})};
}
async function check(name,run) {
  try { console.log(name,'ok',await run()); } catch(e) { console.error(name,'failed',e);process.exitCode=1; }
}
await check(310,()=>{
  const store=new NoteStore(null), round=new NoteStore(null);
  try {
    const names={'-0X10':'neg','0x10':'pos','9007199254740992':'hiA','0x20000000000001':'hiB','0':'zero','3.2':'bad','bad':'bad'};
    const comments={' -16 ':'signed','0X10':'unsigned','0x20000000000001':'wide','-xyz':'bad'};
    assert.equal(store.fromJSON(JSON.stringify({names,comments})),8);
    assert.equal(round.fromJSON(store.toJSON()),8);
    for(const s of [store,round]){
      assert.deepEqual([-16n,-16,'-0x10','-16',16,0,2n**53n,2n**53n+1n].map(v=>s.nameOf(v)),
        ['neg','neg','neg','neg','pos','zero','hiA','hiB']);
      assert.deepEqual(['-0x10',16n,9007199254740993n].map(v=>s.comment(v)),['signed','unsigned','wide']);
      for(const v of [2**53,3.2,'-xyz','bad']) assert.equal(s.nameOf(v),null);
    }
    return '#9487 signed keys, #5909 exact neighbors, decimal/hex import and export roundtrip, malformed inputs';
  } finally {store.dispose();round.dispose();}
});
await check(311,async()=>{
  const attempts=[];
  const {send,warnings}=launch('js/platform/capstone-disasm-worker.js',{
    MCapstone:async()=>({}),postMessage(m){attempts.push(m); if(m.id===1)throw Error('mock transport failure');}
  });
  for(const id of [1,2,3])send({id,architecture:'unsupported'});
  send({t:'cancel',id:2});
  await flush();
  assert.deepEqual(attempts.map(m=>m.id),[1,3]);
  assert.equal(warnings.length,1);
  send({id:2,architecture:'unsupported'});
  await flush();
  assert.deepEqual(attempts.map(m=>m.id),[1,3,2]);
  assert.ok(attempts.every(m=>!m.ok&&/Unsupported architecture/.test(m.error)));
  return 'failed error post did not wedge queue; cancelled queued ID was cleanly reused';
});
function fixture(fail,grace=60000) {
  const workers=[];
  const pool=new ScanWorkerPool({maxWorkers:1,cancelGraceMs:grace,workerFactory(){
    const w={sent:[],postMessage(m){this.sent.push(m);if(fail&&m.t==='cancel')throw Error('offline');},
      terminate(){this.closed=true;},emit(t,result){this.onmessage({data:{t,id:this.sent[0].id,ok:true,result}});}};
    workers.push(w);
    return w;
  }});
  const run=(epoch,requestId,onProgress)=>pool.runTask({t:'scanStage1',epoch,requestId,onProgress});
  return {pool,workers,run};
}
await check(318,async()=>{
  const {pool,workers,run}=fixture(false,0);
  const warn=console.warn; let progress=0;
  try {
    for(const epoch of [-1,0.5,NaN,2**53,'1']) await assert.rejects(run(epoch,1),/safe integer/);
    assert.equal(workers.length,0);
    const a=run(1,'old',()=>{progress++;throw Error('progress failed')});
    console.warn=()=>{};
    workers[0].emit('progress');
    console.warn=warn;
    assert.equal(progress,1);
    const b=run(2,'next').catch(e=>e);
    pool.cancelRequest(1,'old');
    await assert.rejects(a,{name:'AbortError'});
    await new Promise(r=>setTimeout(r,12));
    assert.equal(workers.length,2);assert.equal(workers[0].closed,true);
    workers[1].emit('res',23);
    assert.equal(await b,23);
    return 'five invalid epochs before spawn; callback throw isolated; no ACK reaped slot and dispatched successor';
  } finally {console.warn=warn;pool.dispose();}
});
await check(319,async()=>{
  for(const scope of ['job','request','epoch']) {
    const {pool,workers,run}=fixture(true);
    try {
      pool.cancelRequest(4,'cancel-in-future');
      const a=run(1,'old'), b=run(2,'ok').catch(e=>e);
      if(scope==='job') a.cancel();
      else if(scope==='request') pool.cancelRequest(1,'old');
      else pool.cancelEpoch(1);
      await assert.rejects(a,{name:scope==='epoch'?'StaleRequestError':'AbortError'});
      assert.equal(workers.length,2);
      assert.equal(workers[0].closed,true);
      pool.cancelEpoch(1);
      workers[1].emit('res',17);
      assert.equal(await b,17);
      await assert.rejects(run(4,'cancel-in-future'),{name:'AbortError'});
    } finally {pool.dispose();}
  }
  return 'failed transport released job/request/epoch immediately; stale repeat preserved newer work and future tombstone';
});
await check(320,async()=>{
  let init=0,runs=0;
  const {send,posts,context}=launch('js/scan-worker.js',{
    HEX_ENGINE:' WASM ',
    Words:{initWasmBridge(){init++;return new Promise(()=>{});}},
    HexScanCore:{async scanProgramChunk({isCancelled}){runs++;return {cancelled:isCancelled()};}}
  });
  const start=(id,epoch,requestId)=>send({id,t:'scanProgramChunk',epoch,requestId});
  start(7,1,'a');start(7,1,'b');
  await flush();assert.equal(init,2);assert.equal(posts.length,0);
  send({t:'cancel',id:7});
  await flush();assert.deepEqual(posts.map(m=>m.result.cancelled),[true,true]);assert.equal(runs,0);
  context.HEX_ENGINE='js';
  start(7,1,'reuse');await flush();
  send({t:'cancel',requestId:'blocked'});start(8,1,'blocked');await flush();
  start(9,2,'blocked');await flush();
  assert.deepEqual(posts.slice(2).map(m=>m.result.cancelled),[false,true,false]);
  assert.equal(runs,2);assert.equal(init,2);
  context.HEX_ENGINE='wasm';
  context.Words.initWasmBridge=()=>{init++;throw Error('unavailable')};
  start(10,2,'fallback');await flush();
  assert.equal(init,3);assert.equal(runs,3);assert.equal(posts.at(-1).ok,true);
  return 'two pending same-ID jobs cancel through WASM init, reuse, wildcard expires on epoch advance, JS fallback';
});

