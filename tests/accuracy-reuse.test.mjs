import assert from 'node:assert/strict';
import { findReuseCandidate, findReuseProof, selectReuse } from '../scripts/accuracy-reuse.mjs';
const mainSha='a'.repeat(40), headSha='b'.repeat(40), tree='c'.repeat(40);
const repo={id:7}, workflowId=17, currentRunId=21;
const run={id:19, workflow_id:workflowId, path:'.github/workflows/cross-binary-accuracy.yml',
  event:'workflow_dispatch', head_sha:headSha, head_branch:'feature', repository:repo,
  head_repository:repo, status:'completed', conclusion:'success', run_attempt:2};
const current={...run,id:currentRunId,event:'push',head_sha:mainSha,head_branch:'main'};
const pr={merged_at:'2026-12-04',merge_commit_sha:mainSha,base:{ref:'main',repo},
  head:{sha:headSha,ref:'feature',repo}};
const steps=['Require complete plan, prepare and measurement of every cache miss',
  'Verify source projection proof', 'Validate all 24 raw partition results','Recombine canonical pseudoc samples and merge targets',
  'Accuracy regression gate','Current-main baseline regression gate','Upload combined results'].map(name=>({name,conclusion:'success'}));
const job={id:9,name:'accuracy',status:'completed',conclusion:'success',steps};
const artifact={id:8,name:'accuracy-results',expired:false,size_in_bytes:100,workflow_run:{head_sha:headSha}};
const list=(key,rows)=>({total_count:rows.length,[key]:rows});
const routes={
  ['actions/runs/'+currentRunId]:current,
  ['commits/'+mainSha+'/pulls?per_page=100']:[pr],
  ['git/commits/'+mainSha]:{sha:mainSha,tree:{sha:tree}},
  ['git/commits/'+headSha]:{sha:headSha,tree:{sha:tree}},
  ['actions/workflows/'+workflowId+'/runs?event=workflow_dispatch&head_sha='+headSha+'&per_page=100']:list('workflow_runs',[run]),
  'actions/runs/19/attempts/2/jobs?per_page=100':list('jobs',[job]),
  'actions/runs/19/artifacts?per_page=100':list('artifacts',[artifact]),
  'actions/runs/19':run,
};
const api=(overrides={})=>async route=>{const value=Object.hasOwn(overrides,route)?overrides[route]:routes[route];if(value===undefined)throw new Error('unexpected '+route);return value;};
const options={mainSha,currentRunId};
const candidate=await findReuseCandidate(api(),options);
assert.deepEqual(candidate,{repoId:7,workflowId,headSha,branch:'feature'});
assert.deepEqual(await findReuseProof(api(),candidate),{state:'success',runId:19});
assert.equal(await selectReuse(api(),options),19);
for(const [route,value] of [
  ['git/commits/'+headSha,{sha:headSha,tree:{sha:'d'.repeat(40)}}],
  ['commits/'+mainSha+'/pulls?per_page=100',[]],
  ['commits/'+mainSha+'/pulls?per_page=100',[{...pr,head:{...pr.head,repo:{id:99}}}]],
  ['commits/'+mainSha+'/pulls?per_page=100',[pr,pr]],
  ['actions/runs/'+currentRunId,{...current,event:'workflow_dispatch'}],
]) assert.equal(await findReuseCandidate(api({[route]:value}),options),null);
const runRoute=Object.keys(routes).find(route=>route.includes('runs?event'));
for(const [route,value] of [
  [runRoute,list('workflow_runs',[{...run,conclusion:'failure'}])],
  [runRoute,list('workflow_runs',[{...run,head_sha:mainSha}])],
  [runRoute,{total_count:2,workflow_runs:[run]}],
  [runRoute,list('workflow_runs',[run,run])],
  ['actions/runs/19/attempts/2/jobs?per_page=100',list('jobs',[{...job,steps:steps.slice(1)}])],
  ['actions/runs/19/attempts/2/jobs?per_page=100',list('jobs',[{...job,steps:steps.map((s,i)=>i===0?{...s,conclusion:'skipped'}:s)}])],
  ['actions/runs/19/attempts/2/jobs?per_page=100',{total_count:2,jobs:[job]}],
  ['actions/runs/19/artifacts?per_page=100',list('artifacts',[{...artifact,expired:true}])],
  ['actions/runs/19/artifacts?per_page=100',list('artifacts',[])],
  ['actions/runs/19',{...run,run_attempt:3,status:'in_progress'}],
]) assert.notEqual((await findReuseProof(api({[route]:value}),candidate)).state,'success');
let tick=0,reads=0;
const pending=api();
assert.equal(await selectReuse(async route=>route===runRoute&&reads++===0?list('workflow_runs',[{...run,status:'in_progress',conclusion:null}]):pending(route),options,{
  now:()=>tick,pause:async ms=>{tick+=ms},log(){},
}),19);
assert.equal(tick,30000);
tick=0;
assert.equal(await selectReuse(api({[runRoute]:list('workflow_runs',[])}),options,{
  now:()=>tick,pause:async ms=>{tick+=ms},log(){},
}),null);
assert.equal(tick,120000);
console.log('exact-tree accuracy reuse regression: PASS');
