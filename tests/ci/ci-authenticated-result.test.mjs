import test from 'node:test';
import assert from 'node:assert/strict';
import {deflateRawSync} from 'node:zlib';
import {generateKeyPairSync,sign,createHash} from 'node:crypto';
import {extractResultArchive} from '../../tools/ci/result-archive.mjs';
import {readAuthenticatedResult,createGhReadOnlyClient} from '../../tools/ci/read-authenticated-result.mjs';
import {canonical} from '../../tools/ci/cache-contract.mjs';
const hash=v=>createHash('sha256').update(v).digest('hex');
function crc32(bytes){let c=0xffffffff;for(const b of bytes){c^=b;for(let i=0;i<8;i++)c=(c>>>1)^((c&1)?0xedb88320:0);}return(c^0xffffffff)>>>0;}
function zip(payload,{name='result.json',method=8,descriptor=false}={}){
 const n=Buffer.from(name),data=method===8?deflateRawSync(payload):payload,crc=crc32(payload),flags=descriptor?8:0;
 const l=Buffer.alloc(30);l.writeUInt32LE(0x04034b50);l.writeUInt16LE(20,4);l.writeUInt16LE(flags,6);l.writeUInt16LE(method,8);l.writeUInt16LE(n.length,26);
 if(!descriptor){l.writeUInt32LE(crc,14);l.writeUInt32LE(data.length,18);l.writeUInt32LE(payload.length,22);}
 const d=descriptor?Buffer.alloc(16):Buffer.alloc(0);
 if(descriptor){d.writeUInt32LE(0x08074b50);d.writeUInt32LE(crc,4);d.writeUInt32LE(data.length,8);d.writeUInt32LE(payload.length,12);}
 const c=Buffer.alloc(46);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);c.writeUInt16LE(flags,8);c.writeUInt16LE(method,10);c.writeUInt32LE(crc,16);c.writeUInt32LE(data.length,20);c.writeUInt32LE(payload.length,24);c.writeUInt16LE(n.length,28);
 const e=Buffer.alloc(22);e.writeUInt32LE(0x06054b50);e.writeUInt16LE(1,8);e.writeUInt16LE(1,10);e.writeUInt32LE(c.length+n.length,12);e.writeUInt32LE(l.length+n.length+data.length+d.length,16);
 return Buffer.concat([l,n,data,d,c,n,e]);
}
test('bounded archive reader rejects traversal, malformed headers and oversized payloads',()=>{
 const b=Buffer.from('{"passed":true}');
 for(const method of [0,8])for(const descriptor of [false,true])assert.deepEqual(extractResultArchive(zip(b,{method,descriptor})),b);
 assert.throws(()=>extractResultArchive(zip(b,{name:'../result.json'})));
 assert.throws(()=>extractResultArchive(zip(b),{maxResult:2}));
 const damaged=zip(b,{method:0});damaged[42]^=1;assert.throws(()=>extractResultArchive(damaged));
 const multiple=zip(b);multiple.writeUInt16LE(2,multiple.length-12);assert.throws(()=>extractResultArchive(multiple));
 assert.throws(()=>extractResultArchive(zip(b).subarray(0,-1)));
});
test('actual detached signature, artifact extraction, API identity and post-download race',async()=>{
 const {publicKey,privateKey}=generateKeyPairSync('ed25519');
 const pem=publicKey.export({type:'spki',format:'pem'}),publicKeyDigest=hash(publicKey.export({type:'spki',format:'der'}));
 const payload=Buffer.from('{"test":"pass"}'),archive=zip(payload),head='a'.repeat(40),blob='b'.repeat(40),dg='c'.repeat(64);
 const policy={repository:'r/repo',repositoryId:42,workflowId:7,workflowPath:'.github/workflows/trusted.yml',workflowBlobSha:blob,artifactName:'evidence',revokedRunIds:[]};
 const f={check:'native',policyEpoch:'1',inputDigest:dg,toolchainDigest:dg,policyDigest:dg,testManifestDigest:dg};
 const nowMs=Date.parse('2026-01-02T00:00:00Z');
 const receipt={...f,schema:'hex-ci-evidence-v1',complete:true,result:'PASS',resultDigest:hash(payload),sourceHead:head,producerRunId:123,producerAttempt:2,artifactId:9,expiresAtMs:nowMs+1000,passedTestIds:['x']};
 const signature=sign(null,Buffer.from(canonical({domain:'hex-ci-signed-receipt-v1',receipt})),privateKey).toString('base64');
 const expected={...f,cacheable:true,closedInputs:true,repository:'r/repo',workflowIdentity:policy.workflowPath+'@'+blob,targetHead:'d'.repeat(40),validUntilMs:nowMs+1000,testIds:['x']};
 const run={id:123,run_attempt:2,repository:{id:42,full_name:'r/repo'},head_repository:{id:42},workflow_id:7,path:policy.workflowPath,event:'push',head_branch:'main',head_sha:head,status:'completed',conclusion:'success',run_started_at:'2025-12-31T23:50:00Z',updated_at:'2026-01-01T00:00:00Z'};
 let changed=false;
 const api=async p=>{
  if(p.includes('/contents/'))return {type:'file',path:policy.workflowPath,sha:blob};
  if(p.includes('/artifacts/'))return {id:9,created_at:'2025-12-31T23:55:00Z',expired:false,name:'evidence',workflow_run:{id:123,head_sha:head},digest:'sha256:'+hash(archive)};
  return changed?{...run,run_attempt:3}:run;
 };
 const args={api,download:async()=>archive,policy,expected,receipt,signature,publicKey:pem,publicKeyDigest,clock:()=>nowMs};
 const good=await readAuthenticatedResult(args);assert.equal(good.reuse,true);assert.deepEqual(good.resultBytes,payload);
 assert.equal((await readAuthenticatedResult({...args,download:async()=>zip(Buffer.from('bad'))})).reuse,false);
 let clock=nowMs;
 assert.equal((await readAuthenticatedResult({...args,clock:()=>clock,download:async()=>{clock=nowMs+1000;return archive;}})).reuse,false);
 assert.equal((await readAuthenticatedResult({...args,download:async()=>{changed=true;return archive;}})).reuse,false);
 assert.throws(()=>createGhReadOnlyClient('../invalid'));
 await assert.rejects(createGhReadOnlyClient('r/repo').api('repos/r/repo/issues/1'),/unsupported/);
});
