// A receipt is accepted only with a protected issuer signature AND an
// independently observed successful, non-revoked GitHub run. The public key
// and expected workflow identity must come from protected configuration.
import {createHash,createPublicKey,verify} from 'node:crypto';
import {canonical,digestRecord,reuseDecision} from './cache-contract.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const sha=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
export function verifySignedReceipt({expected,receipt,signature,publicKey,publicKeyDigest,resultBytes,observedRun,nowMs}){
  const deny=reason=>({reuse:false,reason});
  try{
    if(!sha(publicKeyDigest)||!Buffer.isBuffer(resultBytes)||resultBytes.length>128*1024*1024||
        typeof signature!=='string'||!/^[A-Za-z0-9+/]{86}==$/.test(signature))return deny('invalid envelope');
    const key=createPublicKey(publicKey);
    if(key.asymmetricKeyType!=='ed25519'||hash(key.export({type:'spki',format:'der'}))!==publicKeyDigest)return deny('unexpected issuer');
    const signed=Buffer.from(canonical({domain:'hex-ci-signed-receipt-v1',receipt}),'utf8');
    if(signed.length>8*1024*1024)return deny('oversized receipt');
    const rawSignature=Buffer.from(signature,'base64');
    if(rawSignature.length!==64||rawSignature.toString('base64')!==signature||!verify(null,signed,key,rawSignature))return deny('signature mismatch');
    if(hash(resultBytes)!==receipt.resultDigest)return deny('artifact digest mismatch');
    // Never infer run trust from the signed receipt itself. The observer is
    // responsible for checking current GitHub run attempt, workflow and revocation.
    return reuseDecision({expected,evidence:receipt,observedRun:{
      ...observedRun,verifiedEvidenceDigest:digestRecord(hash,'verification-receipt',receipt),
      verifiedResultDigest:hash(resultBytes),
    },nowMs,hash});
  }catch{return deny('malformed or unverifiable receipt');}
}
