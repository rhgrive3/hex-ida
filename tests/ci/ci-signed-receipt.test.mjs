import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,createHash} from 'node:crypto';
import {canonical} from '../../tools/ci/cache-contract.mjs';
import {verifySignedReceipt} from '../../tools/ci/verify-receipt.mjs';
const hash=v=>createHash('sha256').update(v).digest('hex');
test('signed receipt binds every input, artifact, producer and expiry',()=>{
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const pem=publicKey.export({type:'spki',format:'pem'});
  const publicKeyDigest=hash(publicKey.export({type:'spki',format:'der'}));
  const resultBytes=Buffer.from('complete verified test results');
  const artifactBytes=Buffer.from('immutable archive bytes');
  const head='a'.repeat(40),digest='b'.repeat(64);
  const fields={check:'native',policyEpoch:'1',inputDigest:digest,toolchainDigest:digest,policyDigest:digest,testManifestDigest:digest};
  const receipt={...fields,schema:'hex-ci-evidence-v1',complete:true,result:'PASS',resultDigest:hash(resultBytes),sourceHead:head,producerRunId:1,producerAttempt:1,artifactId:9,expiresAtMs:100,passedTestIds:['x']};
  const signature=sign(null,Buffer.from(canonical({domain:'hex-ci-signed-receipt-v1',receipt})),privateKey).toString('base64');
  const expected={...fields,cacheable:true,closedInputs:true,repository:'r/repo',workflowIdentity:'protected@sha',targetHead:'c'.repeat(40),validUntilMs:100,testIds:['x']};
  const observedRun={trusted:true,revoked:false,status:'completed',conclusion:'success',runId:1,attempt:1,headSha:head,repository:'r/repo',workflowIdentity:'protected@sha',completedAtMs:1,artifactId:9,artifactDigest:'sha256:'+hash(artifactBytes)};
  const args={expected,receipt,signature,publicKey:pem,publicKeyDigest,resultBytes,artifactBytes,observedRun,nowMs:10};
  assert.equal(verifySignedReceipt(args).reuse,true);
  for(const changed of [
    {receipt:{...receipt,expiresAtMs:99}},
    {receipt:{...receipt,inputDigest:'d'.repeat(64)},expected:{...expected,inputDigest:'d'.repeat(64)}},
    {resultBytes:Buffer.from('forged')},
    {artifactBytes:Buffer.from('different archive')},
    {observedRun:{...observedRun,artifactId:8}},
    {observedRun:{...observedRun,artifactDigest:undefined}},
    {publicKeyDigest:'d'.repeat(64)},
    {signature:signature.slice(0,-1)},
    {observedRun:{...observedRun,revoked:true}},
    {observedRun:{...observedRun,attempt:2}},
    {observedRun:{...observedRun,trusted:false}},
    {observedRun:{...observedRun,conclusion:'cancelled'}},
    {nowMs:100},
  ])assert.equal(verifySignedReceipt({...args,...changed}).reuse,false);
  const other=generateKeyPairSync('ed25519');
  const otherPem=other.publicKey.export({type:'spki',format:'pem'});
  assert.equal(verifySignedReceipt({...args,publicKey:otherPem}).reuse,false);
});
