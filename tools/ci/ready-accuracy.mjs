// #10275 (ci-hardening-and-workflows): 52845229757 repeated a complete
// 24-partition run after a ready event. Reuse only this PR's successful
// exact-head proof, including its final admission notification.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findReuseProof } from '../../scripts/accuracy-reuse.mjs';

export async function readyProof(api, {repoId, headSha, branch, opened}) {
  if (!Number.isSafeInteger(repoId) || repoId <= 0 || !/^[a-f0-9]{40}$/.test(headSha) ||
      !branch || !Number.isFinite(Date.parse(opened))) return null;
  const workflow = await api('actions/workflows/cross-binary-accuracy.yml');
  if (workflow?.path !== '.github/workflows/cross-binary-accuracy.yml' ||
      !Number.isSafeInteger(workflow.id) || workflow.id <= 0) return null;
  // Inspect the same attempt and final re-read as findReuseProof. A
  // second lookup might already describe a different retry.
  let run, page;
  const observe = async route => {
    const evidence = await api(route);
    if (/^actions\/runs\/\d+$/.test(route)) run = evidence;
    if (route.includes('/jobs?')) page = evidence;
    return evidence;
  };
  const proof = await findReuseProof(observe, {repoId, workflowId:workflow.id, headSha, branch});
  if (proof.state !== 'success' || run?.id !== proof.runId ||
      !(Date.parse(run.created_at) >= Date.parse(opened)) || !Array.isArray(page?.jobs)) return null;
  for (const name of ['Notify final-head admission','wo3-lobo']) {
    const matches = page.jobs.filter(job => job.name === name);
    if (matches.length !== 1 || matches[0].status !== 'completed' || matches[0].conclusion !== 'success') return null;
  }
  return run.id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { GITHUB_REPOSITORY, GITHUB_REPOSITORY_ID, HEAD_SHA, HEAD_REF, PR_OPENED } = process.env;
  const api = route => JSON.parse(execFileSync('gh',['api','repos/'+GITHUB_REPOSITORY+'/'+route],{
    encoding:'utf8', timeout:10000, maxBuffer:8*1024*1024,
  }));
  const runId = await readyProof(api, {repoId:Number(GITHUB_REPOSITORY_ID),headSha:HEAD_SHA,branch:HEAD_REF,opened:PR_OPENED});
  if (runId) console.log(runId);
}
