#!/usr/bin/env node
import fs from 'node:fs';
import {planShards} from './cache-contract.mjs';
const timing=JSON.parse(fs.readFileSync('tools/validation/registry-timings.json','utf8'));
if(timing.schema!=='hex.registry-timings.v1')throw Error('unsupported timing schema');
const paths=fs.readdirSync('tests/registry').filter(p=>p.endsWith('.json')).sort();
const lanes=['pr-fast','pr-full'];
const report={schema:'hex-ci-shadow-plan-v1',advisory:true,lanes:{}};
for(const lane of lanes){
  const entries=[];
  for(const file of paths){
    const r=JSON.parse(fs.readFileSync('tests/registry/'+file,'utf8'));
    for(const e of r.tests??[]){
      if(e.lane!==lane)continue;
      // Registry timing table is a point estimate, not P95. Conservative 2x
      // estimate with a floor for unseen entries; real P95 requires telemetry.
      const ms=timing.durationsMs?.[e.path];
      const estimate=Number.isFinite(ms)&&ms>0?Math.max(1,Math.ceil(ms*2)):30000;
      entries.push({id:file+':'+e.path+':'+e.runner,p95Ms:estimate,serial:e.serial===true});
    }
  }
  if(entries.length===0)throw Error('empty lane '+lane);
  try {
    report.lanes[lane]={feasible:true,...planShards(entries,{slots:2,queueMs:180000,setupMs:30000,maxShardMs:lane==='pr-fast'?840000:1740000})};
  } catch(e) {
    if(e.message!=='no feasible plan: retain current CI and investigate')throw e;
    report.lanes[lane]={feasible:false,reason:e.message,selected:entries.length};
  }
}
console.log(JSON.stringify(report,null,2));
