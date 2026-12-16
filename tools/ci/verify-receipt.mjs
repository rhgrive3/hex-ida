// A receipt is accepted only with a protected issuer signature AND an
// independently observed successful, non-revoked GitHub run. The public key
// and expected workflow identity must come from protected configuration.
import {createHash,createPublicKey,verify} from 'node:crypto';
import {canonical,digestRecord,reuseDecision} from './cache-contract.mjs';
import {observeProtectedRun} from './observe-protected-run.mjs';
import {MAX_ARCHIVE_BYTES,MAX_RESULT_BYTES} from './result-archive.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const sha=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const MAX_SIGNED_RECEIPT_BYTES=8*1024*1024;
/**
 * Verify an Ed25519-signed receipt against a pinned issuer key, the exact
 * downloaded artifact/result bytes and an independently observed run.
 * Never throws: every failure is `{reuse:false,reason}`; success is decided
 * solely by `reuseDecision` from cache-contract.mjs.
 */
export function verifySignedReceipt({expected,receipt,signature,publicKey,publicKeyDigest,resultBytes,artifactBytes,observedRun,nowMs}){
  const deny=reason=>({reuse:false,reason});
  try{
    if(!sha(publicKeyDigest)||!Buffer.isBuffer(resultBytes)||resultBytes.length>MAX_RESULT_BYTES||
        typeof signature!=='string'||!/^[A-Za-z0-9+/]{86}==$/.test(signature))return deny('invalid envelope');
    const key=createPublicKey(publicKey);
    if(key.asymmetricKeyType!=='ed25519'||hash(key.export({type:'spki',format:'der'}))!==publicKeyDigest)return deny('unexpected issuer');
    const signed=Buffer.from(canonical({domain:'hex-ci-signed-receipt-v1',receipt}),'utf8');
    if(signed.length>MAX_SIGNED_RECEIPT_BYTES)return deny('oversized receipt');
    const rawSignature=Buffer.from(signature,'base64');
    if(rawSignature.length!==64||rawSignature.toString('base64')!==signature||!verify(null,signed,key,rawSignature))return deny('signature mismatch');
    if(!Number.isSafeInteger(receipt.artifactId)||receipt.artifactId<=0||
      observedRun?.artifactId!==receipt.artifactId||
      !Buffer.isBuffer(artifactBytes)||artifactBytes.length>MAX_ARCHIVE_BYTES||
      observedRun.artifactDigest!=='sha256:'+hash(artifactBytes))return deny('archive identity mismatch');
    const resultDigest=hash(resultBytes);
    if(resultDigest!==receipt.resultDigest)return deny('result digest mismatch');
    // Never infer run trust from the signed receipt itself. The observer is
    // responsible for checking current GitHub run attempt, workflow and revocation.
    return reuseDecision({expected,evidence:receipt,observedRun:{
      ...observedRun,verifiedEvidenceDigest:digestRecord(hash,'verification-receipt',receipt),
      verifiedResultDigest:resultDigest,
    },nowMs,hash});
  }catch{return deny('malformed or unverifiable receipt');}
}

// Production callers must pass protected policy and public key pin, and
// obtain resultBytes through a bounded, non-executing artifact reader.
// The receipt is issued separately after the producer artifact is uploaded;
// signing its own archive ID inside the same archive would be circular.
export async function verifyObservedReceipt({api,policy,expected,receipt,signature,publicKey,publicKeyDigest,resultBytes,artifactBytes,nowMs}){
  const observedRun=await observeProtectedRun({api,policy,receipt,nowMs});
  if(!observedRun)return {reuse:false,reason:'unverified GitHub producer'};
  return verifySignedReceipt({expected,receipt,signature,publicKey,publicKeyDigest,resultBytes,artifactBytes,observedRun,nowMs});
}
