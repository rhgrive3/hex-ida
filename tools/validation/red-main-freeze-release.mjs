#!/usr/bin/env node
/**
 * Legacy recovery CLI for pre-retirement failures. No workflow invokes it.
 *
 * Once the history-mode freeze verdict for main is green, re-run the `fast`
 * job of open PRs whose latest completed pr-fast-gate `fast` job for the
 * PR's current head failed ONLY in the "G-RED-FREEZE main health" step.
 *
 * The re-run repeats every gate of `fast` on the same exact head, so it can
 * only turn green if all gates pass again. Any other failed step, an
 * in-flight run, a moved head, or unreadable evidence -> no re-run.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { evaluateRedMainFreezeHistory, fetchMainCheckHistory, readAttemptJobs } from './red-main-freeze.mjs';

export const FREEZE_STEP_NAME = 'G-RED-FREEZE main health';
export const FAST_JOB_NAME = 'fast';

function ghApi(endpoint, { paginate = false, method = 'GET' } = {}) {
  const args = ['api', ...(method !== 'GET' ? ['--method', method] : []), endpoint, ...(paginate ? ['--paginate', '--jq', '@json'] : [])];
  const res = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60_000 });
  if (res.error || res.status !== 0) throw new Error(`GitHub API request failed: ${method} ${endpoint}`);
  if (method !== 'GET') return null;
  return paginate
    ? res.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : JSON.parse(res.stdout);
}

// Pure decision: the `fast` job to re-run for one PR head, or null.
export function freezeOnlyFastJob({ headSha, runs = [], jobsByRunId = new Map() }) {
  const candidates = runs
    .filter((run) => run?.head_sha === headSha && Number.isSafeInteger(run?.id))
    .sort((a, b) => b.id - a.id);
  for (const run of candidates) {
    const jobs = jobsByRunId.get(run.id);
    if (!Array.isArray(jobs)) return null; // unread: decide nothing
    const fast = jobs.filter((job) => job?.name === FAST_JOB_NAME);
    if (fast.length === 0) continue; // a run without `fast` (cannot happen today) carries no verdict
    if (fast.length !== 1) return null;
    const [job] = fast;
    if (job.status !== 'completed' || job.conclusion !== 'failure') return null;
    const steps = Array.isArray(job.steps) ? job.steps : [];
    const failed = steps.filter((step) => step?.conclusion === 'failure');
    const freeze = steps.filter((step) => step?.name === FREEZE_STEP_NAME);
    if (failed.length !== 1 || failed[0].name !== FREEZE_STEP_NAME || freeze.length !== 1) return null;
    // Everything before the freeze step must have passed (or been skipped by
    // its own condition); a cancelled/unknown step means no clean verdict.
    if (steps.some((step) => step !== failed[0] && !['success', 'skipped'].includes(step?.conclusion))) return null;
    return job;
  }
  return null;
}

export function releaseFrozenPullRequests(repo, { api = ghApi, log = console.log } = {}) {
  if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('invalid repository');
  const verdict = evaluateRedMainFreezeHistory({ evidence: fetchMainCheckHistory(repo, { api }), prLabels: [] });
  if (!verdict.ok) {
    log(`[G-RED-FREEZE release] main is not green yet: ${verdict.reason}`);
    return { released: [], mainGreen: false };
  }
  const pulls = api(`repos/${repo}/pulls?state=open&per_page=100`, { paginate: true }).flat();
  const released = [];
  const errors = [];
  // Do not abandon eligible PRs after the first 30 successes.
  for (const pr of pulls) {
    const headSha = pr?.head?.sha;
    if (pr?.base?.ref !== 'main' || !/^[0-9a-f]{40}$/.test(String(headSha))) continue;
    try {
      const pages = api(`repos/${repo}/actions/workflows/pr-fast-gate.yml/runs?head_sha=${headSha}&event=pull_request&per_page=100`, { paginate: true });
      const total = pages?.[0]?.total_count;
      if (!Array.isArray(pages) || !pages.length || !Number.isSafeInteger(total) || total < 0 ||
          pages.some((page) => page?.total_count !== total || !Array.isArray(page.workflow_runs))) throw new Error('missing workflow run evidence');
      const allRuns = pages.flatMap((page) => page.workflow_runs);
      if (allRuns.length !== total || new Set(allRuns.map((run) => run?.id)).size !== total ||
          allRuns.some((run) => !Number.isSafeInteger(run?.id) || run.head_sha !== headSha || run.event !== 'pull_request')) throw new Error('incomplete workflow run evidence');
      // An unknown association could hide this PR's newer run. Do not guess.
      if (allRuns.some((run) => !Array.isArray(run.pull_requests) || run.pull_requests.length !== 1 ||
          !Number.isSafeInteger(run.pull_requests[0]?.number))) continue;
      const runs = allRuns.filter((run) => run.pull_requests[0].number === pr.number);
      if (runs.some((run) => run.status !== 'completed')) continue;
      const run = [...runs].sort((a, b) => b.id - a.id)[0];
      if (!run) continue;
      const jobs = readAttemptJobs(repo, run, api);
      const job = freezeOnlyFastJob({ headSha, runs: [run], jobsByRunId: new Map([[run.id, jobs]]) });
      if (!job) continue;
      const current = api(`repos/${repo}/pulls/${pr.number}`);
      if (current?.state !== 'open' || current?.head?.sha !== headSha || current?.base?.ref !== 'main') continue;
      const latest = api(`repos/${repo}/actions/runs/${run.id}`);
      if (latest?.status !== 'completed' || latest?.run_attempt !== run.run_attempt || latest?.head_sha !== headSha ||
          latest.event !== 'pull_request' || latest.pull_requests?.length !== 1 || latest.pull_requests[0]?.number !== pr.number) continue;
      api(`repos/${repo}/actions/jobs/${job.id}/rerun`, { method: 'POST' });
      released.push({ pr: pr.number, jobId: job.id, headSha });
      log(`[G-RED-FREEZE release] re-ran fast job ${job.id} for PR #${pr.number} @ ${headSha.slice(0, 12)}`);
    } catch (error) {
      errors.push({ pr: pr.number, message: String(error?.message || error) });
      log(`[G-RED-FREEZE release] PR #${pr.number}: ${error?.message || error}`);
    }
  }
  log(`[G-RED-FREEZE release] main green; re-ran ${released.length} freeze-only fast job(s), ${errors.length} error(s)`);
  return { released, mainGreen: true, errors };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const repoIndex = args.indexOf('--repo');
  const repo = repoIndex >= 0 ? args[repoIndex + 1] : (process.env.GITHUB_REPOSITORY || 'rhgrive3/hex-ida');
  try {
    const result = releaseFrozenPullRequests(repo);
    if (result.errors?.length) process.exitCode = 1;
  } catch (error) {
    console.error(`[G-RED-FREEZE release] FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
