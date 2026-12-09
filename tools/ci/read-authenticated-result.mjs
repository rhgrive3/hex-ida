// Use only from a protected checkout with independently loaded expected input
// and signer pin. The result is data; never execute an artifact.
import {spawnSync} from 'node:child_process';
import {extractResultArchive} from './result-archive.mjs';
import {observeProtectedRun} from './observe-protected-run.mjs';
import {verifySignedReceipt} from './verify-receipt.mjs';
const validRepo=s=>typeof s==='string'&&/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_.-]+$/.test(s)&&!['.','..'].includes(s.split('/')[1]);
export function createGhReadOnlyClient(repository){
 if(!validRepo(repository))throw Error('invalid repository');
 const base='repos/'+repository+'/';
 const get=(p,maxBuffer)=>{
  if(!p.startsWith(base)||!(/^(?:actions\/runs\/[0-9]+(?:\/attempts\/[0-9]+(?:\/jobs(?:\?per_page=100)?)?)?|contents\/\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml\?ref=[a-f0-9]{40}|actions\/artifacts\/[0-9]+(?:\/zip)?)$/.test(p.slice(base.length))))throw Error('unsupported read-only endpoint');
  const safeEnv={PATH:process.env.PATH||'/usr/bin:/bin',GH_HOST:'github.com'};
  if(process.env.GH_TOKEN)safeEnv.GH_TOKEN=process.env.GH_TOKEN;
  if(process.env.GITHUB_TOKEN)safeEnv.GITHUB_TOKEN=process.env.GITHUB_TOKEN;
  const r=spawnSync('gh',['api','--method','GET',p],{encoding:null,maxBuffer,timeout:60000,env:safeEnv,stdio:['ignore','pipe','pipe']});
  if(r.error||r.status!==0)throw Error('GitHub evidence request failed');
  return r.stdout;
 };
 return {api:async p=>JSON.parse(get(p,8*1024*1024).toString('utf8')),
  download:async artifactId=>{
   if(!Number.isSafeInteger(artifactId)||artifactId<=0)throw Error('invalid artifact ID');
   return get(base+'actions/artifacts/'+artifactId+'/zip',256*1024*1024);
  }};
}
export async function readAuthenticatedResult({api,download,policy,expected,receipt,signature,publicKey,publicKeyDigest,clock=Date.now}){
 const deny=reason=>({reuse:false,reason});
 try{
  const startMs=clock();
  const first=await observeProtectedRun({api,policy,receipt,nowMs:startMs});
  if(!first)return deny('unverified producer');
  const artifactBytes=await download(first.artifactId);
  const resultBytes=extractResultArchive(artifactBytes);
  // Recheck attempt and archive identity after potentially slow download.
  const nowMs=clock();
  if(!Number.isSafeInteger(nowMs)||nowMs<startMs)return deny('invalid or reversed clock');
  const observedRun=await observeProtectedRun({api,policy,receipt,nowMs});
  if(!observedRun||observedRun.artifactDigest!==first.artifactDigest||
     observedRun.attempt!==first.attempt||observedRun.headSha!==first.headSha)return deny('producer changed during download');
  const finalMs=clock();
  if(!Number.isSafeInteger(finalMs)||finalMs<nowMs)return deny('invalid or reversed clock');
  const decision=verifySignedReceipt({expected,receipt,signature,publicKey,publicKeyDigest,resultBytes,artifactBytes,observedRun,nowMs:finalMs});
  return decision.reuse?{...decision,resultBytes}:decision;
 }catch{return deny('unreadable or invalid artifact');}
}
