// Manual bounded replay; codec, descriptor construction, and storage dependencies are synthetic.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const bytes=readFileSync(new URL('../../js/cache/artifact-orchestration.js',import.meta.url));
if(createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')!=='242196c5fd0a297be7afcaf765750680696c6e53')throw Error('source blob mismatch');

async function verify(source) {
  const extract=(start,end)=>{const i=source.indexOf(start),j=source.indexOf(end,i+start.length);if(i<0||j<0)throw Error("missing marker");return source.slice(i,j)};
  const range=extract("function canonicalNonNegativeSafeInteger(","function isWorkerPayloadBuffer(");
  const hydrate=extract("async function hydrateChunkedAnalysisManifest(","/**\n * Bind the scheduler");
  const envelope=extract("function isChunkedManifestEnvelope(","function createChunkArtifactDescriptor(");
  const abort=extract("function abortError(","export function requireCanonicalBinaryId(");
  const types=extract("const TYPED_ARRAYS = new Map(","const TYPED_ARRAY_PROTO");
  const run=Function("invalidPayloadNode","WORKER_ANALYSIS_CHUNK_MANIFEST_CODEC","decodeWorkerAnalysisPayload","createChunkArtifactDescriptor",range+envelope+abort+types+hydrate+"\nreturn hydrateChunkedAnalysisManifest;")(()=>{throw TypeError("invalid fixture number")},"fixture",x=>x,(_parent,c)=>({artifactId:String(c.chunkIndex)}));
  let n=0;const ok=(x,m)=>{if(!x)throw Error(m);n++};
  for(const kind of ["array","typed-array"])for(const mode of ["valid","empty","negative","fractional","string","reversed","overlap","gap","endTooLarge","zeroLength","missingTail","idMismatch","missing","short","abortBefore","abortDuring"]){
    let length=mode==="empty"?0:4;let chunks=mode==="empty"?[]:[{start:0,end:2,chunkIndex:0,artifactId:"0"},{start:2,end:4,chunkIndex:1,artifactId:"1"}];
    if(mode==="negative")chunks[0].start=-1;if(mode==="fractional")chunks[0].end=1.5;if(mode==="string")chunks[0].start="0";if(mode==="reversed")chunks[1].end=1;if(mode==="overlap")chunks[1].start=1;if(mode==="gap")chunks[1].start=3;if(mode==="endTooLarge")chunks[1].end=5;if(mode==="zeroLength")chunks[0].end=0;if(mode==="missingTail")chunks.pop();if(mode==="idMismatch")chunks[0].artifactId="wrong";
    let count=0;const reason=Error("aborted fixture"),signal={aborted:mode==="abortBefore",reason};const store={async get(d){count++;if(mode==="abortDuring")signal.aborted=true;return mode==="missing"?{status:"miss"}:{status:"hit",payload:{chunk:mode==="short"?[1]:d.artifactId==="0"?[11,12]:[21,22]}}}};
    let result,error;try{result=await run(store,{}, {codec:"fixture",base:{keep:7},fields:[{name:"values",kind,ctor:"Uint8Array",length,chunks}]},{signal})}catch(e){error=e}
    if(mode==="valid"||mode==="empty"){ok(!error,"unexpected error "+mode);ok(result.keep===7,"base preserved");ok(Array.from(result.values).join(",")===(mode==="empty"?"":"11,12,21,22"),"copy offsets");ok(kind==="array"?Array.isArray(result.values):result.values instanceof Uint8Array,"result type");ok(count===(mode==="empty"?0:2),"get count")}
    else{ok(error instanceof Error,"must reject "+mode);ok(result===undefined,"no partial result");if(mode.startsWith("abort"))ok(error===reason,"abort reason");if(["negative","fractional","string","zeroLength","idMismatch","abortBefore"].includes(mode))ok(count===0,"invalid before read");if(["reversed","overlap","gap","endTooLarge","missingTail"].includes(mode))ok(count===1,"second range not read")}
  }
  const start=source.indexOf("            try { await this.store.delete(descriptor.artifactId); } catch {}"),end=source.indexOf("            return this.request(",start);if(start<0||end<0)throw Error("retry markers");
  const cleanup=Function("descriptor","console","return (async function(){"+source.slice(start,end)+"})")({artifactId:"sample"},{warn(){}});
  for(const deletion of ["ok","throw"])for(const eviction of ["missing","ok","throw"]){let calls=[];let store={async delete(id){calls.push("delete:"+id);if(deletion==="throw")throw Error("fixture")}};if(eviction!=="missing")store.evictHot=id=>{calls.push("evict:"+id);if(eviction==="throw")throw Error("fixture")};await cleanup.call({store});ok(calls.join(",")===(eviction==="missing"?"delete:sample":"delete:sample,evict:sample"),"best effort cleanup")}
  return n;
}

const n=await verify(bytes.toString('utf8'));if(n!==108)throw Error('count mismatch');console.log(n+' assertions passed');
