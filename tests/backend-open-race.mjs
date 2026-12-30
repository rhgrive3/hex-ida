import assert from 'node:assert/strict';

const workers=[];
class ControlledWorker {
  constructor(url){
    this.url=String(url);this.sent=[];this.onmessage=null;this.onerror=null;this.terminated=false;workers.push(this);
  }
  postMessage(message) {
    this.sent.push(message);
    if (message.openOutcome === 'commit') this.reply(message, { openRequestId:message.openRequestId });
  }
  terminate(){this.terminated=true;}
  reply(request,result,{ok=true,error=null}={}){
    this.onmessage?.({data:ok?{t:'ok',id:request.id,epoch:request.epoch,result}:{t:'err',id:request.id,epoch:request.epoch,error:error||'failed'}});
  }
}
globalThis.Worker=ControlledWorker;

const { Backend }=await import('../js/backend.js');
const backend=new Backend();
const tick=()=>new Promise((resolve)=>setTimeout(resolve,0));
const find=(worker,predicate)=>worker.sent.find((m)=>predicate(m));

const fileA={name:'A.bin',size:4096};
const fileB={name:'B.bin',size:4096};

// Attach the rejection observer immediately: the whole point of the regression
// is that A becomes stale before B finishes, and Node treats a temporarily
// unobserved rejection as fatal.
let staleA=null;
const openA=backend.open(fileA);
const openAObserved=openA.catch((error)=>{staleA=error;return null;});
await tick();
// #2516: the first platform open also detects the format. Both workers
// are lazy, and only Mach-O starts a second, legacy open.
const platform=backend.platformWorker;
assert.ok(platform && workers.includes(platform));
const platformOpenA=find(platform,(m)=>m.t==='open'&&m.file===fileA);
assert.equal(platformOpenA.epoch,1);
platform.reply(platformOpenA,{formatId:'macho',detection:{formatId:'macho'}});
await tick();
const legacy=backend.legacyWorker;
assert.ok(legacy && legacy!==platform && workers.includes(legacy));
const legacyOpenA=find(legacy,(m)=>m.t==='open'&&m.file===fileA);
assert.equal(legacyOpenA.epoch,1);

// B begins while A is still waiting. This moves the global transport epoch to 2.
// The old implementation then let A resume and dispatch its *next* request using
// epoch 2, effectively borrowing B's validity and potentially committing A last.
const openB=backend.open(fileB);
await tick();
assert.equal(platform.sent.some((m)=>m.t==='detect'),false);
const platformOpenB=find(platform,(m)=>m.t==='open'&&m.file===fileB);
assert.equal(platformOpenB.epoch,2);

legacy.reply(legacyOpenA,{format:'Mach-O 64-bit',slices:[],raw:{id:'raw'}});
await openAObserved;
assert.equal(staleA?.stale,true,'superseded open must reject as stale');
assert.equal(platform.sent.filter((m)=>m.t==='open'&&m.file===fileA).length,1,'stale A must not dispatch another open under B epoch');

platform.reply(platformOpenB,{formatId:'pe',capability:{architecture:'x86_64'},slices:[],raw:{id:'raw'}});
const resultB=await openB;
assert.equal(resultB.formatId,'pe');
assert.equal(backend.file,fileB,'latest open must own committed backend state');
assert.equal(backend.formatId,'pe');



// Multi-stage Mach-O analysis must keep the epoch captured at start. The local
// chained-import read is asynchronous; a slice switch during that read must not
// let the old analysis return under the new epoch.
{
  const analysisBackend=new Backend();
  let releaseRead=null;
  const fakeFile={
    size:8,
    slice(){return {arrayBuffer(){return new Promise((resolve)=>{releaseRead=()=>resolve(new ArrayBuffer(8));});}};},
  };
  analysisBackend.formatId='macho';
  analysisBackend.file=fakeFile;
  analysisBackend.platformInfo={normalizedDyldTruth:false};
  analysisBackend.legacyInfo={platform:{}};
  let staleAnalysis=null;
  // The compatibility route performs the asynchronous chained-import read.
  const analysis=analysisBackend.analyze(0,{route:'current'});
  const observed=analysis.catch((error)=>{staleAnalysis=error;return null;});
  await tick();
  const legacyAnalysisWorker=analysisBackend.legacyWorker;
  assert.ok(legacyAnalysisWorker);
  const request=find(legacyAnalysisWorker,(m)=>m.t==='analyze'&&m.sliceIndex===0);
  assert.ok(request);
  legacyAnalysisWorker.reply(request,{
    addrs:new BigUint64Array(0),kinds:new Uint8Array(0),flags:new Uint8Array(0),names:[],funcs:new BigUint64Array(0),
  });
  for(let i=0;i<10&&!releaseRead;i++)await tick();
  assert.ok(releaseRead,'chained-import augmentation should have started a file read');
  analysisBackend.advanceEpoch();
  releaseRead();
  await observed;
  assert.equal(staleAnalysis?.stale,true,'analysis crossing a slice epoch must reject as stale');
}

console.log('backend concurrent-open epoch regression: PASS');
