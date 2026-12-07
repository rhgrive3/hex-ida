import test from 'node:test';
import assert from 'node:assert/strict';
import {createExactMemo} from '../../tools/ci/exact-memo.mjs';
import {measureCorpus} from '../../tools/decompiler/quality/measure.mjs';
test('memo shares in-flight exact inputs, bounds memory and retries failures',async()=>{
 let calls=0;const memo=createExactMemo(async s=>{calls++;if(s==='bad')throw Error('failed');return s+'!';},{maxEntries:2,maxBytes:5});
 assert.deepEqual(await Promise.all([memo.run('a'),memo.run('a')]),['a!','a!']);
 assert.equal(calls,1);
 await assert.rejects(memo.run('bad'));await assert.rejects(memo.run('bad'));
 assert.equal(calls,3);
 await memo.run('bbbb');await memo.run('x');await memo.run('x');
 assert.equal(calls,6);assert.deepEqual(memo.stats(),{hits:1,misses:6,entries:2,bytes:5});
});
test('real Clang measurement with duplicate output preserves every function and stratum',async()=>{
 const corpus={version:'test',functions:[{idx:0,stratum:'a'},{idx:1,stratum:'b'},{idx:2,stratum:'a'},{idx:3,stratum:'b'}]};
 const nativeResults=new Map([[0,{idx:0,status:0,text:'int f(void) { return 1; }'}],[1,{idx:1,status:0,text:'int f(void) { return 1; }'}],[2,{idx:2,status:0,text:'int broken( { return 1; }'}],[3,{idx:3,status:4,text:''}]]);
 const prev=process.env.HEX_CI_MEMO_CLANG;
 try{
  delete process.env.HEX_CI_MEMO_CLANG;
  const cold=await measureCorpus({corpus,nativeResults,concurrency:2,includeFunctionEvidence:true});
  process.env.HEX_CI_MEMO_CLANG='1';
  const warm=await measureCorpus({corpus,nativeResults,concurrency:2,includeFunctionEvidence:true});
  assert.deepEqual(warm,cold);assert.equal(warm.totalFunctions,4);assert.equal(warm.overall.clangCheckedCount,3);
 }finally{if(prev===undefined)delete process.env.HEX_CI_MEMO_CLANG;else process.env.HEX_CI_MEMO_CLANG=prev;}
});

test('equal aggregate metrics cannot hide changed function text or swapped failure statuses',async()=>{
 const corpus={version:'test',functions:[{idx:0,stratum:'a'},{idx:1,stratum:'a'},{idx:2,stratum:'a'}]};
 const mk=(text,s1,s2)=>new Map([[0,{idx:0,status:0,tier:1,text}],[1,{idx:1,status:s1,tier:0,text:''}],[2,{idx:2,status:s2,tier:0,text:''}]]);
 const calc=nativeResults=>measureCorpus({corpus,nativeResults,includeFunctionEvidence:true});
 const a=await calc(mk('int f(void) { return 1; }',4,5));
 const b=await calc(mk('int f(void) { return 2; }',4,5));
 const c=await calc(mk('int f(void) { return 1; }',5,4));
 assert.deepEqual(a.overall,b.overall);assert.deepEqual(a.overall,c.overall);
 assert.notDeepEqual(a.functionEvidence,b.functionEvidence);assert.notDeepEqual(a.functionEvidence,c.functionEvidence);
 assert.deepEqual(a.functionEvidence[0].clang,{ok:true,errorKind:null});
 assert.equal(a.functionEvidence[1].clang,null);
 await assert.rejects(calc(new Map([[0,{idx:0,status:0,text:'int f(void) {return 1;}'}]])),/incomplete/);
});
