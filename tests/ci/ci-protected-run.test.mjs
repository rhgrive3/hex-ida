import test from 'node:test';
import assert from 'node:assert/strict';
import {observeProtectedRun} from '../../tools/ci/observe-protected-run.mjs';
const sha='a'.repeat(40),blob='b'.repeat(40);
const policy={repository:'r/repo',repositoryId:42,workflowId:7,workflowPath:'.github/workflows/trusted.yml',workflowBlobSha:blob,artifactName:'evidence',revokedRunIds:[]};
const receipt={sourceHead:sha,producerRunId:123,producerAttempt:2,artifactId:9};
const run={id:123,run_attempt:2,repository:{id:42,full_name:'r/repo'},head_repository:{id:42},workflow_id:7,path:policy.workflowPath,event:'push',head_branch:'main',head_sha:sha,status:'completed',conclusion:'success',run_started_at:'2025-12-31T23:50:00Z',updated_at:'2026-01-01T00:00:00Z'};
const wf={type:'file',path:policy.workflowPath,sha:blob};
const artifact={id:9,created_at:'2025-12-31T23:55:00Z',expired:false,name:'evidence',workflow_run:{id:123,head_sha:sha},digest:'sha256:'+'c'.repeat(64)};
const nowMs=Date.parse('2026-01-02T00:00:00Z');
function apiFor({first=run,attempt=run,workflow=wf,art=artifact,last=run,throws=false}={}){
 let reads=0;
 return async path=>{
  if(throws)throw Error('API unavailable');
  if(path==='repos/r/repo/actions/runs/123')return ++reads===1?first:last;
  if(path==='repos/r/repo/actions/runs/123/attempts/2')return attempt;
  if(path==='repos/r/repo/contents/'+policy.workflowPath+'?ref='+sha)return workflow;
  if(path==='repos/r/repo/actions/artifacts/9')return art;
  throw Error('unexpected path '+path);
 };
}
const check=(mods={},p=policy,r=receipt)=>observeProtectedRun({api:apiFor(mods),policy:p,receipt:r,nowMs});
test('only exact protected successful run and artifact accepted',async()=>{
 const verified=await check();assert.equal(verified.trusted,true);assert.equal(verified.artifactDigest,artifact.digest);
 for(const changed of [{event:'pull_request'},{event:'workflow_dispatch'},{head_branch:'other'},{head_repository:{id:999}},{workflow_id:8},{path:'.github/workflows/other.yml'},{run_attempt:3},{conclusion:'cancelled'},{head_sha:'d'.repeat(40)}]){
  assert.equal(await check({first:{...run,...changed}}),null);
 }
 for(const changed of [{run_attempt:3},{conclusion:'failure'},{updated_at:'2099-01-01T00:00:00Z'}])assert.equal(await check({attempt:{...run,...changed}}),null);
 assert.equal(await check({workflow:{...wf,sha:'d'.repeat(40)}}),null);
 for(const changed of [{expired:true},{digest:undefined},{workflow_run:{id:12,head_sha:sha}},{workflow_run:{id:123,head_sha:'d'.repeat(40)}}])assert.equal(await check({art:{...artifact,...changed}}),null);
 assert.equal(await check({last:{...run,run_attempt:3}}),null);
 assert.equal(await check({throws:true}),null);
 assert.equal(await check({}, {...policy,revokedRunIds:[123]}),null);
 assert.equal(await check({},policy,{...receipt,artifactId:null}),null);
});

test('artifact attempt window requires both timestamps and rejects missing, malformed or reversed times',async()=>{
  for(const invalid of [undefined,null,'not-a-time']){
    assert.equal(await check({attempt:{...run,run_started_at:invalid}}),null);
    assert.equal(await check({art:{...artifact,created_at:invalid}}),null);
    assert.equal(await check({attempt:{...run,run_started_at:invalid},art:{...artifact,created_at:invalid}}),null);
  }
  assert.equal(await check({attempt:{...run,run_started_at:'2026-01-01T00:01:00Z'}}),null);
  assert.equal(await check({art:{...artifact,created_at:'2025-12-31T23:49:59Z'}}),null);
});
