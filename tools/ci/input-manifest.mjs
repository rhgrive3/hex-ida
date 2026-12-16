#!/usr/bin/env node
// Conservative checkout manifest. No missing input can be silently ignored.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {digestRecord} from './cache-contract.mjs';
export const sha256 = s=>createHash('sha256').update(s).digest('hex');
const git=(root,args)=>{const r=spawnSync('git',args,{cwd:root,encoding:null,maxBuffer:128*1024*1024});if(r.error||r.status!==0)throw Error('git '+args[0]+' failed');return r.stdout;};
const decode=b=>new TextDecoder('utf-8',{fatal:true}).decode(b);
function validPath(p){return typeof p==='string'&&p!==''&&!p.startsWith('/')&&!p.includes('\\')&&p.split('/').every(x=>x!==''&&x!=='.'&&x!=='..');}
// True when repository path p is the input root itself or lies beneath it.
const isUnder=(p,root)=>p===root||p.startsWith(root+'/');
// Code-unit (not locale) ordering, so digests are stable across hosts.
const byKey=key=>(a,b)=>a[key]<b[key]?-1:a[key]>b[key]?1:0;
export function parseTree(bytes){
  const rows=decode(bytes).split('\0');if(rows.pop()!=='')throw Error('truncated tree');
  const names=new Set();
  return rows.map(row=>{
    const m=/^(100644|100755|120000|160000) (blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(row);
    if(!m||!validPath(m[4])||names.has(m[4])||(m[1]==='160000')!==(m[2]==='commit'))throw Error('invalid tree entry');
    names.add(m[4]);return {mode:m[1],gitObject:m[3],path:m[4]};
  });
}
export async function manifest({root,head,paths,external}){
  if(!/^[a-f0-9]{40}$/.test(head)||!Array.isArray(paths)||!paths.length||!paths.every(validPath)||!Array.isArray(external))throw Error('invalid manifest inputs');
  root=fs.realpathSync(root);
  if(decode(git(root,['rev-parse','HEAD'])).trim()!==head)throw Error('HEAD mismatch');
  const rows=parseTree(git(root,['ls-tree','-r','-z',head]));
  const roots=[...new Set(paths)].sort();
  const inScope=p=>roots.some(r=>isUnder(p,r));
  const selected=rows.filter(x=>inScope(x.path));
  if(!selected.length)throw Error('empty selection');
  for(const required of roots)if(!selected.some(e=>isUnder(e.path,required)))throw Error('missing required input root: '+required);
  const entries=[];
  for(const row of selected){
    if(!['100644','100755'].includes(row.mode))throw Error('symlink or gitlink requires explicit closure: '+row.path);
    const file=path.join(root,row.path);
    if(fs.realpathSync(file)!==file)throw Error('symlink ancestor: '+row.path);
    const st=fs.lstatSync(file);
    if(!st.isFile())throw Error('not a file: '+row.path);
    if(process.platform!=='win32'&&Boolean(st.mode&0o111)!==(row.mode==='100755'))throw Error('mode mismatch');
    const blob=createHash('sha1').update('blob '+st.size+'\0');
    const digest=createHash('sha256');
    let size=0;
    for await(const chunk of fs.createReadStream(file)){blob.update(chunk);digest.update(chunk);size+=chunk.length;}
    if(size!==st.size||blob.digest('hex')!==row.gitObject)throw Error('checkout mismatch: '+row.path);
    // LFS pointer is not the actual dependency; must fetch and hash externally.
    if(st.size<1024&&fs.readFileSync(file,'utf8').startsWith('version https://git-lfs.github.com/spec/v1'))throw Error('LFS input unresolved: '+row.path);
    entries.push({path:row.path,mode:row.mode,sha256:digest.digest('hex')});
  }
  // Reject (never silently skip) untracked and ignored files under input
  // roots: a stale generated or local header must not create an apparently
  // identical input key. `--others` without --exclude-standard lists both.
  const untracked=decode(git(root,['ls-files','--others','-z'])).split('\0').filter(Boolean);
  if(untracked.some(inScope))throw Error('untracked or ignored input in scope');
  if(decode(git(root,['rev-parse','HEAD'])).trim()!==head)throw Error('HEAD moved');
  entries.sort(byKey('path'));
  const ext=external.map(e=>{
    if(!e||typeof e.id!=='string'||!e.id||!/^[a-f0-9]{64}$/.test(e.sha256))throw Error('unresolved external input');
    return {id:e.id,sha256:e.sha256};
  }).sort(byKey('id'));
  if(new Set(ext.map(e=>e.id)).size!==ext.length)throw Error('duplicate external input');
  return {head,entries,external:ext,inputDigest:digestRecord(sha256,'checkout-inputs',{roots,entries,external:ext})};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const config=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
  console.log(JSON.stringify(await manifest(config),null,2));
}
