import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createLocalQualityCache,cacheableClangText,writeCacheBestEffort} from '../../tools/ci/local-quality-cache.mjs';
import {runNativeCorpus,measureCorpus} from '../../tools/decompiler/quality/measure.mjs';
test('local store isolates scope and keys, rejects corrupt and oversized records',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-quality-store-'));
 try{
  const a=createLocalQualityCache({root,scope:'scope-job-123456789',maxBytes:20});
  const k=a.key('native',{input:'one'}),other=a.key('native',{input:'two'});
  assert.equal(a.read(k,()=>true),null);
  assert.equal(a.write(k,'hello'),true);assert.equal(a.read(k,v=>v==='hello'),'hello');
  assert.equal(a.read(other,()=>true),null);
  assert.equal(a.read(k,()=>false),null);
  assert.equal(a.write(other,'x'.repeat(21)),false);
  const b=createLocalQualityCache({root,scope:'scope-job-987654321'});
  assert.notEqual(b.key('native',{input:'one'}),k);
  fs.appendFileSync(path.join(root,k+'.record'),'bad');assert.equal(a.read(k,()=>true),null);
  assert.equal(cacheableClangText('int f(void){return 1;}'),true);
  for(const s of ['#include "x.h"','__TIME__','__DATE__','__TIMESTAMP__','_Pragma("x")'])assert.equal(cacheableClangText(s),false);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
// Unit tests inject process results; shadow CI still executes the real runner.
const nativeRow = {idx:0,status:0,tier:1,text:'int f(void){return 1;}'};
const goodNativeResult = () => ({status:0,signal:null,stdout:JSON.stringify(nativeRow)+'\n',stderr:''});
test('native results are reused only for identical binary, input and timeout',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-quality-native-'));
 try{
  const cache=createLocalQualityCache({root:path.join(root,'cache'),scope:'scope-native-123456'});
  const bin=path.join(root,'runner-fixture.bin'),calls=[];
  fs.writeFileSync(bin,'test executable identity v1');
  const spawnNative=(file,args,opts)=>{
   assert.equal(file,bin);assert.deepEqual(args,[]);
   calls.push({input:opts.input,timeout:opts.timeout});
   return goodNativeResult();
  };
  const corpus={functions:[{idx:0,name:'f',base:'0x1000',words_hex:'d65f03c0'}]};
  const run=(extra={})=>runNativeCorpus({corpus,nativeBin:bin,localCache:cache,spawnNative,...extra});
  assert.deepEqual(run(),run());assert.equal(calls.length,1);
  run({chunkTimeoutMs:99999});assert.equal(calls.length,2);assert.equal(calls[1].timeout,99999);
  run({corpus:{functions:[{...corpus.functions[0],base:'0x2000'}]}});assert.equal(calls.length,3);
  assert.notEqual(calls[0].input,calls[2].input);
  fs.writeFileSync(bin,'test executable identity v2');run();assert.equal(calls.length,4);
  assert.equal(cache.stats().hits,1);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('real Clang local-cache warm report preserves per-function evidence',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-quality-clang-'));
 const keys=['HEX_CI_QUALITY_CACHE_DIR','HEX_CI_QUALITY_CACHE_SCOPE'];
 const old=keys.map(k=>process.env[k]);
 try{
  const corpus={functions:[{idx:0,stratum:'a'},{idx:1,stratum:'a'}]};
  const nativeResults=new Map([[0,{idx:0,status:0,tier:1,text:'int f(void){return 1;}'}],[1,{idx:1,status:0,tier:1,text:'int bad( {return 1;}'}]]);
  const opts={corpus,nativeResults,includeFunctionEvidence:true};
  for(const k of keys)delete process.env[k];
  const reference=await measureCorpus(opts);
  process.env[keys[0]]=root;process.env[keys[1]]='scope-clang-123456789';
  assert.deepEqual(await measureCorpus(opts),reference);
  assert.deepEqual(await measureCorpus(opts),reference);
  assert.equal(fs.readdirSync(root).filter(f=>f.endsWith('.record')).length,2);
 }finally{keys.forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i];});fs.rmSync(root,{recursive:true,force:true});}
});

test('fresh native result survives a storage failure, but actual runner failure is fatal',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-quality-write-fail-'));
 try{
  const bin=path.join(root,'runner-fixture.bin');
  fs.writeFileSync(bin,'test executable identity');
  const corpus={functions:[{idx:0}]};
  const base=createLocalQualityCache({root:path.join(root,'cache'),scope:'scope-write-fail-123456'});
  const localCache={...base,write(){throw Object.assign(Error('read-only'),{code:'EROFS'});}};
  let result=goodNativeResult(),calls=0;
  const opts={corpus,nativeBin:bin,spawnNative:()=>{calls++;return result;}};
  const reference=runNativeCorpus(opts);
  assert.deepEqual(runNativeCorpus({...opts,localCache}),reference);
  assert.equal(calls,2);
  assert.equal(writeCacheBestEffort(localCache,'key','result'),false);
  assert.throws(()=>writeCacheBestEffort({write(){throw Error('invalid configuration');}},'key','result'),/invalid configuration/);
  result={status:12,signal:null,stdout:'',stderr:'fixture failed'};
  assert.throws(()=>runNativeCorpus({...opts,localCache}),/exit 12: fixture failed/);
  result={status:null,signal:null,error:Object.assign(Error('cannot start fixture'),{code:'ENOENT'})};
  assert.throws(()=>runNativeCorpus({...opts,localCache}),/could not start runner \(ENOENT\): cannot start fixture/);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
