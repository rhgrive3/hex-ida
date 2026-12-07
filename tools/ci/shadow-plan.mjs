#!/usr/bin/env node
import {planShards} from './cache-contract.mjs';
import {loadTimings,selectEntries} from '../validation/run-registry.mjs';
const timing=loadTimings();
const lanes=['pr-fast','pr-full'];
const report={schema:'hex-ci-shadow-plan-v2',advisory:true,lanes:{}};
const identity=e=>JSON.stringify([e.registry,e.owner,e.path,e.runner,e.lane]);
const sorted=es=>es.map(identity).sort();
for(const lane of lanes){
  const all=selectEntries({lane});
  const expected=sorted(all);
  if(!expected.length||new Set(expected).size!==expected.length)throw Error('invalid lane '+lane);
  const entries=all.map(e=>{
    const ms=timing.ok?timing.durations.get(e.path):null;
    // Timing table is a point estimate, not P95. Use conservative estimates
    // until enough observed data exists. Estimates never drop tests.
    const estimate=Number.isFinite(ms)&&ms>0?Math.max(1,Math.ceil(ms*2)):30000;
    return {id:identity(e),p95Ms:estimate,serial:e.serial===true};
  });
  const opts={slots:2,queueMs:180000,setupMs:30000,maxShardMs:lane==='pr-fast'?840000:1740000};
  try {
    const recommended=planShards(entries,opts);
    const count=recommended.shards.length;
    // Validate the actual registry runner's LPT (or deterministic RR)
    // partition. The proposed count is directly usable with --shard i/n.
    const actual=Array.from({length:count},(_,i)=>selectEntries({lane,shard:(i+1)+'/'+count}));
    const actualIds=sorted(actual.flat());
    if(JSON.stringify(actualIds)!==JSON.stringify(expected))throw Error('registry partition coverage mismatch');
    const weights=new Map(entries.map(e=>[e.id,e]));
    const durations=actual.map(shard=>{
      let serial=0,parallel=0,longest=0;
      for(const e of shard){
        const w=weights.get(identity(e));
        if(w.serial)serial+=w.p95Ms;else{parallel+=w.p95Ms;longest=Math.max(longest,w.p95Ms);}
      }
      return opts.setupMs+serial+Math.ceil(parallel/4+longest*0.75);
    });
    if(durations.some(t=>t>opts.maxShardMs)){
      report.lanes[lane]={feasible:false,reason:'existing registry partition exceeds predicted limit',selected:expected.length};
    }else{
      report.lanes[lane]={feasible:true,selected:expected.length,shardCount:count,
        shardArgs:actual.map((_,i)=>(i+1)+'/'+count),actualPredictedMs:durations,
        actualIds:actual.map(sorted),estimatedPlannerWallMs:recommended.wallMs};
    }
  } catch(e) {
    if(e.message!=='no feasible plan: retain current CI and investigate')throw e;
    report.lanes[lane]={feasible:false,reason:e.message,selected:expected.length};
  }
}
console.log(JSON.stringify(report,null,2));
