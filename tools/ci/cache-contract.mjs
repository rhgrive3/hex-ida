// Pure fail-closed policy. A cache is never an authority for a GitHub check.
const sha = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const gitSha = v => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const id = v => Number.isSafeInteger(v) && v > 0;
const own = (v,k) => Object.hasOwn(v,k);
const str = v => typeof v === 'string' && v.length > 0;
const plain = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;

export function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value,-0)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (Reflect.ownKeys(value).length !== value.length + 1) throw Error('invalid array');
    const items=[];
    for(let i=0;i<value.length;i++){
      const d=Object.getOwnPropertyDescriptor(value,String(i));
      if(!d||!own(d,'value')||!d.enumerable)throw Error('invalid array element');
      items.push(canonical(d.value));
    }
    return '['+items.join(',')+']';
  }
  if (!plain(value)) throw Error('noncanonical value');
  const keys = Object.keys(value).sort();
  if (Reflect.ownKeys(value).length !== keys.length) throw Error('hidden properties');
  return '{' + keys.map(k => {
    const d = Object.getOwnPropertyDescriptor(value,k);
    if (!d || !own(d,'value')) throw Error('accessor');
    return JSON.stringify(k)+':'+canonical(d.value);
  }).join(',') + '}';
}

export function digestRecord(hash, domain, value) {
  if (!str(domain)) throw Error('missing domain');
  const digest = hash(canonical({schema:'hex-ci-key-v1',domain,value}));
  if (!sha(digest)) throw Error('invalid digest implementation');
  return digest;
}

export function qualityKeys(hash, {nativeInputs, toolchain, runnerContract, binaryDigest, corpusInputs, nativeOptions, nativeResultDigest, clangToolchain, clangOptions, measureContract, comparisonContract}) {
  for (const v of [nativeInputs,toolchain,runnerContract,binaryDigest,corpusInputs,nativeOptions,nativeResultDigest,clangToolchain,clangOptions,measureContract,comparisonContract]) if (!sha(v)) throw Error('incomplete quality inputs');
  const binary = digestRecord(hash,'native-binary',{nativeInputs,toolchain,runnerContract});
  const corpus = digestRecord(hash,'native-corpus',{binary,binaryDigest,corpusInputs,nativeOptions});
  const report = digestRecord(hash,'quality-report',{corpus,nativeResultDigest,clangToolchain,clangOptions,measureContract});
  return {binary,corpus,report,comparisonContract};
}

export function clangKey(hash,{inputBytesDigest,compilerDigest,optionsDigest,environmentDigest}) {
  const fields={inputBytesDigest,compilerDigest,optionsDigest,environmentDigest};
  if (!Object.values(fields).every(sha)) throw Error('incomplete clang inputs');
  return digestRecord(hash,'clang-syntax',fields);
}

function sameSet(a,b){
  if(!Array.isArray(a)||!Array.isArray(b)||a.length!==b.length)return false;
  const seen=new Set();
  for(const x of a){if(!str(x)||seen.has(x))return false;seen.add(x);}
  for(const x of b){if(!str(x)||!seen.delete(x))return false;}
  return seen.size===0;
}

// observedRun is supplied by an independent trusted API reader, not by the
// candidate artifact. This function is advisory until that reader is deployed.
export function reuseDecision({expected, evidence, observedRun, nowMs, hash}) {
  const deny = reason => ({reuse:false,reason});
  if (![expected,evidence,observedRun].every(plain) || typeof hash!=='function') return deny('missing evidence');
  // The independent reader must verify the entire original receipt, not
  // just the result file. Otherwise metadata could be replaced around a
  // valid result digest.
  try {
    if (!sha(observedRun.verifiedEvidenceDigest) ||
        digestRecord(hash,'verification-receipt',evidence)!==observedRun.verifiedEvidenceDigest) return deny('receipt digest');
  } catch { return deny('malformed receipt'); }
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return deny('invalid clock');
  if (expected.cacheable !== true || expected.closedInputs !== true) return deny('open or dynamic inputs');
  if (expected.policyEpoch !== evidence.policyEpoch || !str(expected.policyEpoch)) return deny('policy epoch');
  for (const key of ['inputDigest','toolchainDigest','policyDigest','testManifestDigest']) {
    if (!sha(expected[key]) || expected[key] !== evidence[key]) return deny(key);
  }
  if (!str(expected.check) || expected.check !== evidence.check ||
      evidence.schema !== 'hex-ci-evidence-v1' || evidence.complete !== true ||
      evidence.result !== 'PASS' || !sha(evidence.resultDigest)) return deny('not a complete pass');
  if (!gitSha(evidence.sourceHead) || !id(evidence.producerRunId) || !id(evidence.producerAttempt)) return deny('invalid producer');
  if (observedRun.trusted !== true || observedRun.revoked !== false ||
      observedRun.status !== 'completed' || observedRun.conclusion !== 'success' ||
      observedRun.runId !== evidence.producerRunId || observedRun.attempt !== evidence.producerAttempt ||
      observedRun.headSha !== evidence.sourceHead || observedRun.verifiedResultDigest !== evidence.resultDigest ||
      !gitSha(expected.targetHead) ||
      !str(expected.repository) || observedRun.repository !== expected.repository ||
      !str(expected.workflowIdentity) || observedRun.workflowIdentity !== expected.workflowIdentity) return deny('untrusted producer');
  if (!Number.isSafeInteger(observedRun.completedAtMs) || observedRun.completedAtMs < 0 ||
      observedRun.completedAtMs > nowMs ||
      !Number.isSafeInteger(evidence.expiresAtMs) || nowMs >= evidence.expiresAtMs ||
      !Number.isSafeInteger(expected.validUntilMs) || nowMs >= expected.validUntilMs ||
      evidence.expiresAtMs > expected.validUntilMs) return deny('expired evidence');
  if (own(expected, 'minWaiverExpiryMs') && expected.minWaiverExpiryMs !== null) {
    if (!Number.isSafeInteger(expected.minWaiverExpiryMs) || nowMs >= expected.minWaiverExpiryMs ||
        evidence.expiresAtMs > expected.minWaiverExpiryMs) return deny('waiver expiry exceeded');
  }
  if (!sameSet(expected.testIds,evidence.passedTestIds) || expected.testIds.length === 0) return deny('missing or duplicate tests');
  return {reuse:true,reason:'verified same inputs'};
}

// Preserve test identity and all test coverage. Queue time is a planning hint,
// never grounds for dropping work. Serial tests cannot overlap within a shard.
export function planShards(entries,{slots,queueMs,setupMs,maxShardMs,maxShards=8,workerCount=4,runnerCostWeight=0.1}) {
  const bounded = (n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
  if (!Array.isArray(entries) || entries.length===0 || !bounded(slots,1,64) ||
      !bounded(queueMs,0,86400000) || !bounded(setupMs,0,86400000) ||
      !bounded(maxShardMs,1,86400000) || !bounded(maxShards,1,64) ||
      !bounded(workerCount,1,64) || !Number.isFinite(runnerCostWeight) || runnerCostWeight<0) throw Error('invalid planner inputs');
  const seen=new Set();
  const work=entries.map(e=>{
    if (!plain(e)||!str(e.id)||seen.has(e.id)||!bounded(e.p95Ms,1,86400000) ||
        (e.serial!==true&&e.serial!==false)) throw Error('invalid test identity or duration');
    seen.add(e.id);
    return {...e,weight:e.serial?e.p95Ms*workerCount:e.p95Ms};
  }).sort((a,b)=>b.weight-a.weight||(a.id<b.id?-1:a.id>b.id?1:0));
  let best=null;
  for(let n=1;n<=Math.min(maxShards,entries.length);n++){
    const shards=Array.from({length:n},()=>({ids:[],load:0,serial:0,parallel:0,longest:0}));
    for(const e of work){
      const s=shards.reduce((a,b)=>a.load<=b.load?a:b);
      s.ids.push(e.id);s.load+=e.weight;
      if(e.serial)s.serial+=e.p95Ms;else{s.parallel+=e.p95Ms;s.longest=Math.max(s.longest,e.p95Ms);}
    }
    // List scheduling upper bound: W/m + (1-1/m)*longest.
    const times=shards.map(s=>setupMs+s.serial+Math.ceil(s.parallel/workerCount+s.longest*(1-1/workerCount)));
    if(times.some(t=>t>maxShardMs))continue;
    const waves=Array(Math.min(n,slots)).fill(0);
    for(const t of times.slice().sort((a,b)=>b-a)){
      const i=waves.indexOf(Math.min(...waves));waves[i]+=queueMs+t;
    }
    const wall=Math.max(...waves), runnerMs=times.reduce((a,b)=>a+b,0),score=wall+runnerMs*runnerCostWeight;
    if(!best||score<best.score)best={shards:shards.map(s=>s.ids),wallMs:wall,runnerMs,score};
  }
  if(!best)throw Error('no feasible plan: retain current CI and investigate');
  if(!sameSet(entries.map(e=>e.id),best.shards.flat()))throw Error('incomplete shard coverage');
  return best;
}

// Rank the partitions the existing runner will actually execute, not an
// unrelated hypothetical LPT partition. A bad candidate never hides others.
export function chooseActualPartition(entries,{slots,queueMs,setupMs,maxShardMs,maxShards=8,workerCount=4,runnerCostWeight=0.1},partition){
 const bounded=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
 if(!Array.isArray(entries)||!entries.length||typeof partition!=='function'||
    !bounded(slots,1,64)||!bounded(queueMs,0,86400000)||!bounded(setupMs,0,86400000)||
    !bounded(maxShardMs,1,86400000)||!bounded(maxShards,1,64)||!bounded(workerCount,1,64)||
    !Number.isFinite(runnerCostWeight)||runnerCostWeight<0)throw Error('invalid actual planner options');
 const weights=new Map();
 for(const e of entries){
  if(!plain(e)||!str(e.id)||weights.has(e.id)||!bounded(e.p95Ms,1,86400000)||(e.serial!==true&&e.serial!==false))throw Error('invalid actual planner entry');
  weights.set(e.id,e);
 }
 let best=null;
 for(let n=1;n<=Math.min(maxShards,entries.length);n++){
  const shards=partition(n);
  if(!Array.isArray(shards)||shards.length!==n||!shards.every(Array.isArray)||!sameSet([...weights.keys()],shards.flat()))throw Error('registry partition coverage mismatch');
  const durations=shards.map(ids=>{
   let serial=0,parallel=0,longest=0;
   for(const id of ids){const e=weights.get(id);if(e.serial)serial+=e.p95Ms;else{parallel+=e.p95Ms;longest=Math.max(longest,e.p95Ms);}}
   return setupMs+serial+Math.ceil(parallel/workerCount+longest*(1-1/workerCount));
  });
  if(durations.some(t=>t>maxShardMs))continue;
  const waves=Array(Math.min(n,slots)).fill(0);
  for(const t of durations.slice().sort((a,b)=>b-a)){const i=waves.indexOf(Math.min(...waves));waves[i]+=queueMs+t;}
  const wallMs=Math.max(...waves),runnerMs=durations.reduce((a,b)=>a+b,0),score=wallMs+runnerMs*runnerCostWeight;
  if(!best||score<best.score)best={shards,actualPredictedMs:durations,wallMs,runnerMs,score};
 }
 return best;
}
