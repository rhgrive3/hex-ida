// Use only from a protected checkout with independently loaded expected input
// and signer pin. The result is data; never execute an artifact.
import {spawnSync} from 'node:child_process';
import {extractResultArchive,MAX_ARCHIVE_BYTES} from './result-archive.mjs';
import {isValidRepository,observeProtectedRun} from './observe-protected-run.mjs';
import {verifySignedReceipt} from './verify-receipt.mjs';
// Exactly the endpoints observeProtectedRun and the artifact download request,
// relative to repos/<owner>/<name>/:
//   actions/runs/<id>[/attempts/<n>[/jobs[?per_page=100]]]
//   contents/.github/workflows/<file>.y(a)ml?ref=<40-hex sha>
//   actions/artifacts/<id>[/zip]
const READ_ONLY_ENDPOINT=/^(?:actions\/runs\/[0-9]+(?:\/attempts\/[0-9]+(?:\/jobs(?:\?per_page=100)?)?)?|contents\/\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml\?ref=[a-f0-9]{40}|actions\/artifacts\/[0-9]+(?:\/zip)?)$/;
const MAX_JSON_BYTES=8*1024*1024;
/**
 * `gh api` GET transport restricted to READ_ONLY_ENDPOINT for one repository.
 * The child receives only PATH, GH_HOST and GH_TOKEN/GITHUB_TOKEN (when set);
 * no other caller environment variable (e.g. GH_REPO, proxies) is forwarded.
 */
export function createGhReadOnlyClient(repository){
 if(!isValidRepository(repository))throw Error('invalid repository');
 const base='repos/'+repository+'/';
 const get=(p,maxBuffer)=>{
  if(!p.startsWith(base)||!READ_ONLY_ENDPOINT.test(p.slice(base.length)))throw Error('unsupported read-only endpoint');
  const safeEnv={PATH:process.env.PATH||'/usr/bin:/bin',GH_HOST:'github.com'};
  if(process.env.GH_TOKEN)safeEnv.GH_TOKEN=process.env.GH_TOKEN;
  if(process.env.GITHUB_TOKEN)safeEnv.GITHUB_TOKEN=process.env.GITHUB_TOKEN;
  const r=spawnSync('gh',['api','--method','GET',p],{encoding:null,maxBuffer,timeout:60000,env:safeEnv,stdio:['ignore','pipe','pipe']});
  if(r.error||r.status!==0)throw Error('GitHub evidence request failed');
  return r.stdout;
 };
 return {api:async p=>JSON.parse(get(p,MAX_JSON_BYTES).toString('utf8')),
  download:async artifactId=>{
   if(!Number.isSafeInteger(artifactId)||artifactId<=0)throw Error('invalid artifact ID');
   return get(base+'actions/artifacts/'+artifactId+'/zip',MAX_ARCHIVE_BYTES);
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
