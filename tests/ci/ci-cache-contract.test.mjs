import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {compilerCommand} from '../../tools/ci/compiler-cache.mjs';
import {canonical,digestRecord,qualityKeys,clangKey,reuseDecision,planShards} from '../../tools/ci/cache-contract.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const d=n=>String(n).repeat(64);
const head='a'.repeat(40);
const expected={cacheable:true,closedInputs:true,policyEpoch:'1',check:'native',inputDigest:d(1),toolchainDigest:d(2),policyDigest:d(3),testManifestDigest:d(4),repository:'r/repo',workflowIdentity:'trusted@sha',targetHead:'c'.repeat(40),validUntilMs:100,testIds:['a','b']};
const evidence={schema:'hex-ci-evidence-v1',policyEpoch:'1',check:'native',inputDigest:d(1),toolchainDigest:d(2),policyDigest:d(3),testManifestDigest:d(4),complete:true,result:'PASS',resultDigest:d(5),sourceHead:head,producerRunId:123,producerAttempt:2,expiresAtMs:99,passedTestIds:['b','a']};
const observedRun={trusted:true,revoked:false,status:'completed',conclusion:'success',runId:123,attempt:2,headSha:head,verifiedResultDigest:d(5),repository:'r/repo',workflowIdentity:'trusted@sha',completedAtMs:1};
const decide=(e={},v={},r={},nowMs=10)=>{
  const receipt={...evidence,...v};
  return reuseDecision({expected:{...expected,...e},evidence:receipt,observedRun:{...observedRun,verifiedEvidenceDigest:digestRecord(hash,'verification-receipt',receipt),...r},nowMs,hash});
};
test('canonical structured keys are deterministic and domain separated',()=>{
  assert.equal(canonical({b:2,a:1}),canonical({a:1,b:2}));
  assert.notEqual(digestRecord(hash,'a',{x:1}),digestRecord(hash,'b',{x:1}));
  for(const v of [undefined,NaN,Infinity,1.2,-0,[],new Date(),Object.create(null),[,,1]]){
    if(Array.isArray(v)&&v.length===0)continue;
    assert.throws(()=>canonical(v));
  }
  assert.throws(()=>canonical({get x(){throw Error('executed getter')}}));
});
test('quality dependency invalidation is stage-specific',()=>{
  const fields={nativeInputs:d(1),toolchain:d(2),runnerContract:d(3),binaryDigest:d(1),nativeResultDigest:d(2),corpusInputs:d(4),nativeOptions:d(5),clangToolchain:d(6),clangOptions:d(7),measureContract:d(8),comparisonContract:d(9)};
  const k=qualityKeys(hash,fields);
  for(const field of ['nativeInputs','toolchain','runnerContract'])assert.notEqual(qualityKeys(hash,{...fields,[field]:d(0)}).binary,k.binary);
  for(const field of ['corpusInputs','nativeOptions','binaryDigest']){const v=qualityKeys(hash,{...fields,[field]:d(0)});assert.equal(v.binary,k.binary);assert.notEqual(v.corpus,k.corpus);}
  for(const field of ['clangToolchain','clangOptions','measureContract','nativeResultDigest']){const v=qualityKeys(hash,{...fields,[field]:d(0)});assert.equal(v.corpus,k.corpus);assert.notEqual(v.report,k.report);}
  assert.equal(qualityKeys(hash,{...fields,comparisonContract:d(0)}).report,k.report);
  assert.throws(()=>qualityKeys(hash,{...fields,toolchain:null}));
  const c={inputBytesDigest:d(1),compilerDigest:d(2),optionsDigest:d(3),environmentDigest:d(4)};
  for(const field of Object.keys(c))assert.notEqual(clangKey(hash,{...c,[field]:d(0)}),clangKey(hash,c));
});
test('trusted complete identical evidence only',()=>{
  assert.equal(decide().reuse,true);
  for(const k of ['inputDigest','toolchainDigest','policyDigest','testManifestDigest'])assert.equal(decide({[k]:d(0)}).reuse,false);
  for(const v of [{complete:false},{result:'FAIL'},{result:'CANCELLED'},{schema:'other'},{passedTestIds:['a']},{passedTestIds:['a','a']},{passedTestIds:['a','b','c']},{expiresAtMs:10},{expiresAtMs:101},{sourceHead:'bad'},{producerRunId:124},{producerAttempt:1},{resultDigest:d(0)}])assert.equal(decide({},v).reuse,false);
  for(const r of [{trusted:false},{revoked:true},{status:'in_progress'},{conclusion:'cancelled'},{conclusion:'failure'},{attempt:3},{headSha:'b'.repeat(40)},{repository:'evil/repo'},{workflowIdentity:'pr-controlled'},{verifiedResultDigest:d(0)}])assert.equal(decide({},{},r).reuse,false);
  for(const e of [{cacheable:false},{closedInputs:false},{validUntilMs:9},{policyEpoch:'2'},{testIds:['a','a']},{testIds:[]}])assert.equal(decide(e).reuse,false);
  assert.equal(decide({},{},{},NaN).reuse,false);
});
test('shard coverage, deterministic scheduling, serial and infeasible checks',()=>{
  const entries=Array.from({length:37},(_,i)=>({id:'test-'+i,p95Ms:(i+1)*100,serial:i%7===0}));
  for(const slots of [1,2,4,8])for(const maxShards of [1,2,3,4,8]){
    const opts={slots,maxShards,queueMs:1000,setupMs:20,maxShardMs:100000};
    const plan=planShards(entries,opts);
    assert.deepEqual(plan.shards.flat().sort(),entries.map(e=>e.id).sort());
    assert.deepEqual(plan,planShards(entries.slice().reverse(),opts));
    assert.ok(plan.shards.length<=maxShards);
  }
  const opts={slots:1,queueMs:0,setupMs:0,maxShardMs:100};
  assert.throws(()=>planShards(entries,opts));
  assert.throws(()=>planShards([entries[0],entries[0]],{...opts,maxShardMs:100000}));
  assert.throws(()=>planShards([{id:'bad',p95Ms:0,serial:false}],opts));
});

test('malicious sparse/accessor arrays cannot influence canonical keys',()=>{
  let called=0;
  const a=[1];Object.defineProperty(a,'0',{get(){called++;return 1},enumerable:true});
  assert.throws(()=>canonical(a));assert.equal(called,0);
  const b=[1];b[Symbol('hidden')]=1;assert.throws(()=>canonical(b));
  assert.throws(()=>canonical(Array(3)));
});
test('duplicate or reordered test evidence and cross-attempt receipts',()=>{
  const ids=Array.from({length:10000},(_,i)=>'t'+i);
  assert.equal(decide({testIds:ids},{passedTestIds:ids.slice().reverse()}).reuse,true);
  assert.equal(decide({testIds:ids},{passedTestIds:[...ids.slice(1),ids[1]]}).reuse,false);
});

test('compiler cache is opt-in, restricted to compilation and strips unsafe configuration',()=>{
  const args=['-O1','-fsanitize=address,undefined','-c','a.cpp','-o','a.o'];
  assert.equal(compilerCommand('clang++',args,{}).command,'clang++');
  const env={HEX_CI_CCACHE:'1',CCACHE_SLOPPINESS:'time_macros',CCACHE_REMOTE_STORAGE:'https://untrusted',CCACHE_DIR:'/cache',CCACHE_IGNOREOPTIONS:'-fsanitize=*'};
  const invocation=compilerCommand('clang++',args,env);
  assert.equal(invocation.command,'ccache');
  assert.deepEqual(invocation.args,['clang++',...args]);
  assert.equal(invocation.env.CCACHE_SLOPPINESS,'');
  assert.equal(invocation.env.CCACHE_COMPILERCHECK,'content');
  assert.equal(invocation.env.CCACHE_NODIRECT,'1');
  assert.equal(invocation.env.CCACHE_DIR,'/cache');
  assert.equal(invocation.env.CCACHE_REMOTE_STORAGE,undefined);
  assert.equal(invocation.env.CCACHE_IGNOREOPTIONS,undefined);
  assert.equal(compilerCommand('clang++',['a.o','-o','a'],env).command,'clang++');
  assert.equal(env.CCACHE_SLOPPINESS,'time_macros');
});

test('a valid result digest cannot authenticate forged receipt metadata',()=>{
  const verifiedEvidenceDigest=digestRecord(hash,'verification-receipt',evidence);
  assert.equal(decide({},{},{verifiedEvidenceDigest}).reuse,true);
  assert.equal(decide({inputDigest:d(9)},{inputDigest:d(9)},{verifiedEvidenceDigest}).reuse,false);
  assert.equal(decide({},{expiresAtMs:100},{verifiedEvidenceDigest}).reuse,false);
  assert.equal(decide({},{},{completedAtMs:11}).reuse,false);
  assert.equal(decide({targetHead:'wrong'}).reuse,false);
});
