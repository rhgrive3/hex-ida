#!/usr/bin/env node
// Advisory shard-plan report (ci-optimization-shadow.yml). Scores only the
// partitions run-registry.mjs --shard i/n actually executes and prints the
// hex-ci-shadow-plan-v2 JSON to stdout; it never selects, skips or reorders
// tests for any required check.
import {chooseActualPartition} from './cache-contract.mjs';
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
  const best=chooseActualPartition(entries,opts,count=>
    Array.from({length:count},(_,i)=>sorted(selectEntries({lane,shard:(i+1)+'/'+count}))));
  if(!best){
    report.lanes[lane]={feasible:false,reason:'no actual registry partition fits estimated limits',selected:expected.length};
  }else{
    const count=best.shards.length;
    report.lanes[lane]={feasible:true,selected:expected.length,shardCount:count,
      shardArgs:best.shards.map((_,i)=>(i+1)+'/'+count),actualPredictedMs:best.actualPredictedMs,
      actualIds:best.shards,estimatedPlannerWallMs:best.wallMs,estimatedRunnerMs:best.runnerMs};
  }
}
console.log(JSON.stringify(report,null,2));
