// Read-only producer verification. The caller's policy must be loaded from
// a protected revision, never from the PR or candidate receipt.
const isSha=s=>typeof s==='string'&&/^[a-f0-9]{40}$/.test(s);
const id=n=>Number.isSafeInteger(n)&&n>0;
/** `owner/name` GitHub repository slug; shared with read-authenticated-result.mjs. */
export const isValidRepository=s=>typeof s==='string'&&/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_.-]+$/.test(s)&&!['.','..'].includes(s.split('/')[1]);
const isWorkflowPath=s=>typeof s==='string'&&/^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/.test(s);
// Strict UTC ISO-8601 (GitHub API form) to epoch ms; anything else is NaN.
const parseUtcMs=s=>typeof s==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(s)?Date.parse(s):NaN;

/**
 * Independently observe the GitHub run that claims to have produced `receipt`.
 *
 * Fail-closed contract: returns `null` on any mismatch, missing field, API
 * error or thrown exception, and otherwise the observed-run record consumed by
 * `reuseDecision` / `verifySignedReceipt` (`trusted`, `revoked`, `status`,
 * `conclusion`, `runId`, `attempt`, `headSha`, `repository`,
 * `workflowIdentity`, `completedAtMs`, `artifactId`, `artifactDigest`).
 * The run is re-read after all other checks so that a re-run or status change
 * observed mid-verification is rejected.
 *
 * @param {{api:(path:string)=>Promise<any>, policy:object, receipt:object, nowMs:number}} args
 * @returns {Promise<object|null>}
 */
export async function observeProtectedRun({api,policy,receipt,nowMs}){
  try{
    if(typeof api!=='function'||!policy||!receipt||!isValidRepository(policy.repository)||
      !id(policy.repositoryId)||!id(policy.workflowId)||!isWorkflowPath(policy.workflowPath)||
      !isSha(policy.workflowBlobSha)||!id(receipt.producerRunId)||!id(receipt.producerAttempt)||
      !id(receipt.artifactId)||!isSha(receipt.sourceHead)||
      !Number.isSafeInteger(nowMs)||nowMs<0||
      !Array.isArray(policy.revokedRunIds)||!policy.revokedRunIds.every(id)||
      policy.revokedRunIds.includes(receipt.producerRunId))return null;
    const base='repos/'+policy.repository;
    const runPath=base+'/actions/runs/'+receipt.producerRunId;
    const run=await api(runPath);
    // Only successful push jobs on the protected main branch can produce
    // reusable cross-PR evidence. Manual dispatch and PR runs are excluded.
    if(run.id!==receipt.producerRunId||run.run_attempt!==receipt.producerAttempt||
      run.repository?.id!==policy.repositoryId||run.head_repository?.id!==policy.repositoryId||
      run.repository?.full_name!==policy.repository||run.workflow_id!==policy.workflowId||
      run.path!==policy.workflowPath||run.event!=='push'||run.head_branch!=='main'||
      run.head_sha!==receipt.sourceHead||run.status!=='completed'||run.conclusion!=='success')return null;
    const attempt=await api(runPath+'/attempts/'+receipt.producerAttempt);
    if(attempt.id!==run.id||attempt.run_attempt!==run.run_attempt||attempt.head_sha!==run.head_sha||
      attempt.status!=='completed'||attempt.conclusion!=='success')return null;
    const completedAtMs=parseUtcMs(attempt.updated_at);
    if(!Number.isSafeInteger(completedAtMs)||completedAtMs>nowMs||completedAtMs<0)return null;
    // Verify the workflow at the actual producer SHA, not the mutable main ref.
    const workflow=await api(base+'/contents/'+policy.workflowPath+'?ref='+receipt.sourceHead);
    if(workflow.type!=='file'||workflow.path!==policy.workflowPath||workflow.sha!==policy.workflowBlobSha)return null;
    if(typeof policy.jobName==='string'&&policy.jobName.length>0){
      const jobsRes=await api(runPath+'/attempts/'+receipt.producerAttempt+'/jobs?per_page=100');
      const jobs=Array.isArray(jobsRes?.jobs)?jobsRes.jobs:null;
      // EP-032 / regression CI-OBS-JOBS-TOTAL (tests/ci/ci-hardening-and-workflows.test.mjs):
      // completeness needs an exact numeric total_count equal to the page
      // length. A missing or non-number total_count ({jobs:[passingJob]} or
      // total_count:'2') used to skip this check and admit the run.
      if(!jobs||!Number.isSafeInteger(jobsRes?.total_count)||jobsRes.total_count!==jobs.length)return null;
      const matching=jobs.filter(j=>j&&j.name===policy.jobName);
      if(matching.length===0||!matching.every(j=>j.status==='completed'&&j.conclusion==='success'))return null;
    }
    const artifact=await api(base+'/actions/artifacts/'+receipt.artifactId);
    if(artifact.id!==receipt.artifactId||artifact.expired!==false||
      artifact.name!==policy.artifactName||artifact.workflow_run?.id!==run.id||
      artifact.workflow_run?.head_sha!==run.head_sha||
      !/^sha256:[a-f0-9]{64}$/.test(artifact.digest??''))return null;
    const attemptStartMs=parseUtcMs(attempt.run_started_at), artCreatedMs=parseUtcMs(artifact.created_at);
    if(!Number.isSafeInteger(attemptStartMs)||!Number.isSafeInteger(artCreatedMs)||
      attemptStartMs<0||attemptStartMs>completedAtMs||artCreatedMs<attemptStartMs||
      artCreatedMs>completedAtMs+60000||artCreatedMs>nowMs)return null;
    // A protected policy additionally pins the artifact digest after download.
    // The caller must compare it to the actual ZIP bytes, and independently
    // verify the signed receipt and exact result file. No executable is loaded.
    const latest=await api(runPath);
    if(latest.id!==run.id||latest.run_attempt!==run.run_attempt||
      latest.head_sha!==run.head_sha||latest.status!=='completed'||latest.conclusion!=='success')return null;
    return {trusted:true,revoked:false,status:'completed',conclusion:'success',
      runId:run.id,attempt:run.run_attempt,headSha:run.head_sha,repository:policy.repository,
      workflowIdentity:policy.workflowPath+'@'+policy.workflowBlobSha,completedAtMs,
      artifactId:artifact.id,artifactDigest:artifact.digest};
  }catch{return null;}
}
