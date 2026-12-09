// Ephemeral same-job quality store. Its checksums detect corruption, NOT
// malicious writers. Never restore this directory from an untrusted job.
// Protected cross-job reuse requires the separate signed-receipt verifier.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {digestRecord} from './cache-contract.mjs';
const hash=v=>createHash('sha256').update(v).digest('hex');
const isKey=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const MAX_BYTES=64*1024*1024;
export const bytesDigest=hash;
export function executableDigest(file){
 const candidate=path.isAbsolute(file)||file.includes(path.sep)?file:
   String(process.env.PATH||'').split(path.delimiter).filter(Boolean).map(p=>path.join(p,file)).find(p=>{try{fs.accessSync(p,fs.constants.X_OK);return fs.statSync(p).isFile();}catch{return false;}});
 if(!candidate)throw Error('unresolved executable '+file);
 const resolved=fs.realpathSync(candidate);
 return hash(fs.readFileSync(resolved));
}
export function createLocalQualityCache({root,scope,maxBytes=MAX_BYTES}){
 if(!path.isAbsolute(root)||typeof scope!=='string'||scope.length<16||scope.length>256||
    !Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>MAX_BYTES)throw Error('invalid local quality cache configuration');
 fs.mkdirSync(root,{recursive:true,mode:0o700});
 if(fs.realpathSync(root)!==root||!fs.lstatSync(root).isDirectory())throw Error('noncanonical local quality cache directory');
 const envKeys=['PATH','LANG','LC_ALL','TZ','LD_LIBRARY_PATH','LD_PRELOAD','CPATH','C_INCLUDE_PATH','CPLUS_INCLUDE_PATH','LIBRARY_PATH','GCC_EXEC_PREFIX','COMPILER_PATH','SDKROOT','SOURCE_DATE_EPOCH','TMPDIR','CLANG_CONFIG_FILE_SYSTEM_DIR','CLANG_CONFIG_FILE_USER_DIR','HEX_CI_TOOLCHAIN_DIGEST','ASAN_OPTIONS','UBSAN_OPTIONS'];
 const environment={platform:process.platform,arch:process.arch,release:os.release(),node:process.version,cwd:process.cwd(),
   values:Object.fromEntries(envKeys.map(k=>[k,process.env[k]??null]))};
 const environmentDigest=digestRecord(hash,'ephemeral-quality-environment',environment);
 let hits=0,misses=0,writes=0,invalid=0;
 const name=key=>{if(!isKey(key))throw Error('invalid cache key');return path.join(root,key+'.record');};
 function key(domain,fields){return digestRecord(hash,'ephemeral-quality-'+domain,{scope,environmentDigest,fields});}
 function read(k,validate){
  const f=name(k);let fd;
  try{
   fd=fs.openSync(f,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
   const st=fs.fstatSync(fd);
   if(!st.isFile()||st.size>maxBytes+1024)throw Error('invalid record size');
   const bytes=fs.readFileSync(fd);
   const nl=bytes.indexOf(10);
   if(nl<1||nl>1024)throw Error('invalid header');
   const header=JSON.parse(bytes.subarray(0,nl).toString('utf8'));
   const payload=bytes.subarray(nl+1);
   if(header.schema!=='hex-quality-local-v1'||header.key!==k||header.bytes!==payload.length||
       payload.length>maxBytes||hash(payload)!==header.sha256)throw Error('invalid record digest');
   const value=new TextDecoder('utf-8',{fatal:true}).decode(payload);
   if(!validate(value))throw Error('invalid record contents');
   hits++;return value;
  }catch(e){misses++;if(e?.code!=='ENOENT')invalid++;return null;}
  finally{if(fd!==undefined)fs.closeSync(fd);}
 }
 function write(k,value){
  if(typeof value!=='string')throw Error('invalid record payload');
  const payload=Buffer.from(value,'utf8');
  if(payload.length>maxBytes)return false;
  const header=Buffer.from(JSON.stringify({schema:'hex-quality-local-v1',key:k,bytes:payload.length,sha256:hash(payload)})+'\n');
  const target=name(k),tmp=target+'.'+randomBytes(12).toString('hex')+'.tmp';
  try{
   fs.writeFileSync(tmp,Buffer.concat([header,payload]),{flag:'wx',mode:0o600});
   fs.renameSync(tmp,target);writes++;return true;
  }finally{fs.rmSync(tmp,{force:true});}
 }
 return {key,read,write,stats:()=>({hits,misses,writes,invalid})};
}
export function cacheableClangText(text){
 // Do not reuse syntax outcomes for arbitrary preprocessing or time-sensitive
 // builtins, even within one job. The fixed stdint prelude is not user text.
 return typeof text==='string'&&!/\\[ \t]*\r?\n|#|%:|\?\?=|__(?:DATE__|TIME__|TIMESTAMP__|FILE__|BASE_FILE__|has_include(?:_next)?|has_embed)|_Pragma/.test(text);
}

// A cache is an optimization, not the verdict. Invalid API/configuration
// errors still throw; filesystem failures must not erase fresh evidence.
const warnedCaches=new WeakSet();
export function writeCacheBestEffort(cache,key,value){
 try{return cache.write(key,value);}
 catch(e){
  if(typeof e?.code!=='string'||!/^E[A-Z0-9]+$/.test(e.code))throw e;
  if(!warnedCaches.has(cache)){
   warnedCaches.add(cache);
   console.warn('[quality local cache] write failed; fresh result retained: '+e.code);
  }
  return false;
 }
}
