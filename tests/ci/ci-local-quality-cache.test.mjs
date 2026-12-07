import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createLocalQualityCache,cacheableClangText} from '../../tools/ci/local-quality-cache.mjs';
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
test('real native execution is reused only for identical binary, input and timeout',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-quality-native-'));
 try{
  const cache=createLocalQualityCache({root:path.join(root,'cache'),scope:'scope-native-123456'});
  const bin=path.join(root,'runner.sh'),count=path.join(root,'count');
  const script="#!/bin/sh\nprintf x >> '"+count+"'\nprintf '%s\\n' '{\"idx\":0,\"status\":0,\"tier\":1,\"text\":\"int f(void){return 1;}\"}'\n";
  fs.writeFileSync(bin,script,{mode:0o755});
  const corpus={functions:[{idx:0,name:'f',base:'0x1000',words_hex:'d65f03c0'}]};
  const run=(extra={})=>runNativeCorpus({corpus,nativeBin:bin,localCache:cache,...extra});
  assert.deepEqual(run(),run());assert.equal(fs.readFileSync(count,'utf8'),'x');
  run({chunkTimeoutMs:99999});assert.equal(fs.readFileSync(count,'utf8'),'xx');
  run({corpus:{functions:[{...corpus.functions[0],base:'0x2000'}]}});assert.equal(fs.readFileSync(count,'utf8'),'xxx');
  fs.appendFileSync(bin,'# binary change\n');run();assert.equal(fs.readFileSync(count,'utf8'),'xxxx');
  assert.equal(cache.stats().hits,1);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('real Clang local-cache warm report preserves per-function evidence',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-quality-clang-'));
 const keys=['HEX_CI_QUALITY_CACHE_DIR','HEX_CI_QUALITY_CACHE_SCOPE'];
 const old=keys.map(k=>process.env[k]);
 try{
  const corpus={functions:[{idx:0,stratum:'a'},{idx:1,stratum:'a'}]};
  const nativeResults=new Map([[0,{idx:0,status:0,text:'int f(void){return 1;}'}],[1,{idx:1,status:0,text:'int bad( {return 1;}'}]]);
  const opts={corpus,nativeResults,includeFunctionEvidence:true};
  for(const k of keys)delete process.env[k];
  const reference=await measureCorpus(opts);
  process.env[keys[0]]=root;process.env[keys[1]]='scope-clang-123456789';
  assert.deepEqual(await measureCorpus(opts),reference);
  assert.deepEqual(await measureCorpus(opts),reference);
  assert.equal(fs.readdirSync(root).filter(f=>f.endsWith('.record')).length,2);
 }finally{keys.forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i];});fs.rmSync(root,{recursive:true,force:true});}
});
