#!/usr/bin/env node
/**
 * Standalone history diagnostic for the retired G-RED-FREEZE rule.
 *
 * Two evaluation modes share one verdict contract (red/unknown blocks unless
 * the PR carries `fix-main`):
 *
 *  - history (CLI default): for every required main check, the newest
 *    *completed* push run on main of the workflow that owns it decides.
 *    Required workflows are path-filtered on push and main moves constantly,
 *    so demanding every check at the newest main SHA (exact-sha mode) froze
 *    every PR after each merge while main runs were still in flight, and
 *    forever for checks whose workflow did not run on that commit
 *    (path filters): a deadlock that no PR could clear.
 *    In-flight runs and cancelled runs superseded by a newer run carry no
 *    verdict; skipped/neutral jobs carry none either. An unsuperseded
 *    cancelled/startup_failure/timed_out run is red (#9918/#9928). No
 *    completed evidence within the window, or any API failure, blocks.
 *  - exact-sha (`--check-runs-json` / `--mode exact-sha`): complete,
 *    successful evidence for each check at one immutable main head.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const REQUIRED_MAIN_CHECKS = Object.freeze([
  'invariant-gates',
  'browser-matrix',
  'userscript',
  'embed-browser',
  'sync',
  'Run C++20 native unit tests',
  'Run C++20 native unit tests (ASan + UBSan)',
]);

// GitHub.com integration ID used by protected main for GitHub Actions.
// App slugs and check names are not the authoritative provider identity.
const GITHUB_ACTIONS_APP_ID = 15368;

const isSha = (sha) => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha);
const checkId = (run) => Number.isSafeInteger(run?.id) && run.id > 0 ? run.id : null;

function blockEvidence(reason) {
  return { ok: false, frozen: true, failing: [], reason };
}

export function evaluateRedMainFreeze({
  mainSha, checkRuns = [], prLabels = [], requiredChecks = REQUIRED_MAIN_CHECKS,
} = {}) {
  if (!isSha(mainSha)) return blockEvidence('cannot pin the main commit SHA');
  if (!Array.isArray(requiredChecks) || requiredChecks.length === 0) {
    return blockEvidence('no required main check names configured');
  }
  if (!Array.isArray(checkRuns) || !Array.isArray(prLabels)) {
    return blockEvidence('invalid main check evidence');
  }

  const labels = new Set(prLabels.map((l) => String(l).trim().toLowerCase()));
  const names = new Set(requiredChecks);
  const candidates = new Map();
  const invalid = new Set();
  for (const check of checkRuns) {
    if (check?.head_sha !== mainSha || !names.has(check.name) || check.app?.id !== GITHUB_ACTIONS_APP_ID) continue;
    const id = checkId(check);
    if (id === null) {
      invalid.add(check.name);
      continue;
    }
    const previous = candidates.get(check.name);
    // Re-runs receive newer check-run IDs. A newer queued/running, skipped,
    // or failing result must supersede even a completed older success.
    if (!previous || id > previous.id) {
      candidates.set(check.name, { id, checks: [check] });
    } else if (id === previous.id) {
      previous.checks.push(check);
    }
  }

  const failing = [];
  for (const name of names) {
    const latest = candidates.get(name)?.checks ?? [];
    const [run] = latest;
    let conclusion = '';
    if (invalid.has(name)) conclusion = 'invalid';
    else if (!run) conclusion = 'missing';
    else if (latest.some((row) => row.status !== run.status || row.conclusion !== run.conclusion)) {
      conclusion = 'ambiguous';
    } else if (run.status !== 'completed') {
      conclusion = run.status || 'pending';
    } else if (run.conclusion !== 'success') conclusion = run.conclusion || 'missing_conclusion';
    if (conclusion) failing.push({ name, conclusion, url: run?.html_url || '' });
  }

  if (failing.length === 0) {
    return { ok: true, frozen: false, failing, reason: `all required checks passed on main ${mainSha}` };
  }
  const unhealthy = `main ${mainSha} is not green (${failing.map((f) => `${f.name}=${f.conclusion}`).join(', ')})`;
  if (labels.has('fix-main')) {
    return { ok: true, frozen: true, failing, reason: `${unhealthy}; permitted because PR carries fix-main label` };
  }
  return { ok: false, frozen: true, failing, reason: `${unhealthy}; add "fix-main" only if this PR fixes main` };
}

function ghApiJson(endpoint, { paginate = false } = {}) {
  // @json prints each response body on one line; --slurp is not supported
  // by some gh versions. gh owns Link-header pagination.
  const args = ['api', endpoint, ...(paginate ? ['--paginate', '--jq', '@json'] : [])];
  const res = spawnSync('gh', args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60_000,
  });
  if (res.error || res.status !== 0) throw new Error('GitHub main check evidence request failed');
  return paginate
    ? res.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : JSON.parse(res.stdout);
}

export function fetchMainCheckRuns(repo, ref = 'main', api = ghApiJson) {
  if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) || typeof ref !== 'string' || !ref) {
    throw new Error('invalid repository or main ref');
  }
  const endpoint = `repos/${repo}/commits/${encodeURIComponent(ref)}`;
  const mainSha = api(endpoint)?.sha;
  if (!isSha(mainSha)) throw new Error('cannot pin the main commit SHA');
  const pages = api(`repos/${repo}/commits/${mainSha}/check-runs?per_page=100&filter=all`, { paginate: true });
  if (!Array.isArray(pages) || pages.length === 0) throw new Error('missing main check evidence pages');
  const total = pages[0]?.total_count;
  if (!Number.isSafeInteger(total) || total < 0 ||
      pages.some((page) => page?.total_count !== total || !Array.isArray(page.check_runs))) {
    throw new Error('invalid or changing main check evidence pages');
  }
  const checkRuns = pages.flatMap((page) => page.check_runs);
  if (checkRuns.length !== total || new Set(checkRuns.map(checkId)).size !== total || checkRuns.some((run) => checkId(run) === null)) {
    throw new Error('incomplete or changing main check evidence');
  }
  if (api(endpoint)?.sha !== mainSha) throw new Error('main moved while reading check evidence');
  return { mainSha, checkRuns };
}

// Required main check -> the workflow file whose push runs on main own it.
export const REQUIRED_MAIN_WORKFLOWS = Object.freeze({
  'invariant-gates.yml': Object.freeze(['invariant-gates']),
  'ui-regression.yml': Object.freeze(['browser-matrix']),
  'userscript-host.yml': Object.freeze(['userscript', 'embed-browser']),
  'generated-userscript-main-sync.yml': Object.freeze(['sync']),
  'cpp-native-tests.yml': Object.freeze([
    'Run C++20 native unit tests',
    'Run C++20 native unit tests (ASan + UBSan)',
  ]),
});

const HISTORY_RUNS_PER_WORKFLOW = 30;
const HISTORY_JOB_READS_PER_WORKFLOW = 12;
const NO_VERDICT_CONCLUSIONS = new Set(['skipped', 'neutral']);

function runId(run) {
  return Number.isSafeInteger(run?.id) && run.id > 0 ? run.id : null;
}

// Pure resolution of one workflow's push-run history on main into a verdict
// per required check. `runs` are workflow runs (any order); `jobsByRunId`
// maps run id -> the run's latest-attempt jobs (absent = not read).
export function resolveMainCheckHistory({ workflow, checks, runs = [], jobsByRunId = new Map() }) {
  const ordered = [...runs].filter((run) => runId(run) !== null).sort((a, b) => b.id - a.id);
  const evidence = [];
  for (const name of checks) {
    let verdict = null;
    let supersededByNewer = false;
    for (const run of ordered) {
      if (run.status !== 'completed') {
        supersededByNewer = true;
        continue;
      }
      // A run cancelled as a whole while a newer run exists was superseded by
      // workflow concurrency; aggregator jobs inside it may report `failure`
      // only because their needs were cancelled. It carries no verdict.
      if (run.conclusion === 'cancelled') {
        if (supersededByNewer) continue;
        verdict = { conclusion: 'cancelled', run };
        break;
      }
      const jobs = jobsByRunId.get(run.id);
      if (!Array.isArray(jobs)) break; // history not read this far: no verdict
      const matching = jobs.filter((job) => job?.name === name);
      if (matching.length === 0) {
        // A run that died before creating jobs is red for every check it owns.
        if (jobs.length === 0 && ['failure', 'startup_failure', 'timed_out', 'action_required'].includes(run.conclusion)) {
          verdict = { conclusion: run.conclusion, run };
          break;
        }
        supersededByNewer = true;
        continue;
      }
      if (matching.some((job) => job.status !== 'completed')) {
        supersededByNewer = true;
        continue;
      }
      const conclusions = new Set(matching.map((job) => job.conclusion || 'missing_conclusion'));
      if ([...conclusions].every((conclusion) => NO_VERDICT_CONCLUSIONS.has(conclusion))) {
        supersededByNewer = true;
        continue;
      }
      if (conclusions.size === 1 && conclusions.has('cancelled') && supersededByNewer) continue;
      const worst = [...conclusions].find((conclusion) => conclusion !== 'success' && !NO_VERDICT_CONCLUSIONS.has(conclusion));
      verdict = { conclusion: worst || 'success', run, url: matching[0].html_url || run.html_url || '' };
      break;
    }
    evidence.push(verdict
      ? { name, workflow, conclusion: verdict.conclusion, headSha: verdict.run.head_sha, runId: verdict.run.id, url: verdict.url || verdict.run.html_url || '' }
      : { name, workflow, conclusion: 'unknown', headSha: null, runId: null, url: '' });
  }
  return evidence;
}

export function evaluateRedMainFreezeHistory({ evidence = [], prLabels = [], requiredWorkflows = REQUIRED_MAIN_WORKFLOWS } = {}) {
  if (!Array.isArray(evidence) || !Array.isArray(prLabels)) return blockEvidence('invalid main check evidence');
  const required = Object.entries(requiredWorkflows).flatMap(([workflow, checks]) => checks.map((name) => ({ workflow, name })));
  if (required.length === 0) return blockEvidence('no required main check names configured');
  const labels = new Set(prLabels.map((l) => String(l).trim().toLowerCase()));
  const failing = [];
  for (const { workflow, name } of required) {
    const rows = evidence.filter((row) => row?.name === name && row?.workflow === workflow);
    if (rows.length !== 1) {
      failing.push({ name, conclusion: rows.length ? 'ambiguous' : 'missing', url: '' });
      continue;
    }
    const [row] = rows;
    if (row.conclusion !== 'success') failing.push({ name, conclusion: row.conclusion || 'unknown', url: row.url || '' });
  }
  if (failing.length === 0) {
    return { ok: true, frozen: false, failing, reason: 'the newest completed main run of every required check succeeded' };
  }
  const unhealthy = `main is not green (${failing.map((f) => `${f.name}=${f.conclusion}`).join(', ')})`;
  if (labels.has('fix-main')) {
    return { ok: true, frozen: true, failing, reason: `${unhealthy}; permitted because PR carries fix-main label` };
  }
  return { ok: false, frozen: true, failing, reason: `${unhealthy}; add "fix-main" only if this PR fixes main` };
}

// Bind job evidence to the observed attempt and prove pagination completeness.
export function readAttemptJobs(repo, run, api) {
  if (runId(run) === null || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
    throw new Error('invalid run attempt identity');
  }
  const pages = api(`repos/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, { paginate: true });
  const total = pages?.[0]?.total_count;
  if (!Array.isArray(pages) || pages.length === 0 || !Number.isSafeInteger(total) || total < 0 ||
      pages.some((page) => page?.total_count !== total || !Array.isArray(page.jobs))) {
    throw new Error(`invalid job evidence for run ${run.id}`);
  }
  const jobs = pages.flatMap((page) => page.jobs);
  if (jobs.length !== total || jobs.some((job) => !Number.isSafeInteger(job?.id) || job.id < 1) ||
      new Set(jobs.map((job) => job.id)).size !== total) {
    throw new Error(`incomplete job evidence for run ${run.id}`);
  }
  return jobs;
}

export function fetchMainCheckHistory(repo, { api = ghApiJson, requiredWorkflows = REQUIRED_MAIN_WORKFLOWS, branch = 'main' } = {}) {
  if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('invalid repository');
  const evidence = [];
  for (const [workflow, checks] of Object.entries(requiredWorkflows)) {
    const page = api(`repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(branch)}&event=push&per_page=${HISTORY_RUNS_PER_WORKFLOW}`);
    if (!Array.isArray(page?.workflow_runs)) throw new Error(`invalid workflow run history for ${workflow}`);
    const runs = page.workflow_runs.filter((run) => run?.head_branch === branch && run?.event === 'push');
    const jobsByRunId = new Map();
    const ordered = [...runs].filter((run) => runId(run) !== null).sort((a, b) => b.id - a.id);
    let reads = 0;
    let newer = false;
    for (const run of ordered) {
      const superseded = newer;
      newer = true;
      if (run.status !== 'completed') continue;
      if (run.conclusion === 'cancelled' && superseded) continue;
      if (reads >= HISTORY_JOB_READS_PER_WORKFLOW) break;
      reads += 1;
      const jobs = readAttemptJobs(repo, run, api);
      // Partial reruns omit jobs that were not rerun (e.g. successful sync
      // followed by a failed publisher). Read the same run's earlier attempts
      // only for missing required job names; never replace newer evidence.
      const missing = new Set(checks.filter(name => !jobs.some(job => job.name === name)));
      let attempt = run.run_attempt - 1;
      // Empty latest attempts may be startup failures; retain that verdict.
      if (jobs.length > 0) {
        while (missing.size && attempt >= 1 && reads < HISTORY_JOB_READS_PER_WORKFLOW) {
          reads += 1;
          const previous = readAttemptJobs(repo, { ...run, run_attempt: attempt }, api);
          for (const name of [...missing]) {
            const found = previous.filter(job => job.name === name);
            if (found.length) {
              jobs.push(...found);
              missing.delete(name);
            }
          }
          attempt -= 1;
        }
        // A budget-exhausted history cannot fall through to an older push.
        if (missing.size && attempt >= 1) break;
      }
      jobsByRunId.set(run.id, jobs);
      const resolved = resolveMainCheckHistory({ workflow, checks, runs, jobsByRunId });
      if (resolved.every((row) => row.conclusion !== 'unknown')) break;
    }
    evidence.push(...resolveMainCheckHistory({ workflow, checks, runs, jobsByRunId }));
  }
  return evidence;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  try {
    const labelsRaw = getArg('--labels');
    const prLabels = labelsRaw != null
      ? labelsRaw.split(',')
      : process.env.PR_LABELS_JSON != null
        ? JSON.parse(process.env.PR_LABELS_JSON)
        : (process.env.PR_LABELS || '').split(',');
    const checkRunsFile = getArg('--check-runs-json');
    const mode = getArg('--mode') || (checkRunsFile ? 'exact-sha' : 'history');
    if (mode !== 'history' && mode !== 'exact-sha') throw new Error(`unknown --mode ${mode}`);
    let mainEvidence;
    if (mode === 'history') {
      const repo = getArg('--repo') || process.env.GITHUB_REPOSITORY || 'rhgrive3/hex-ida';
      const historyFile = getArg('--history-json');
      const evidence = historyFile
        ? JSON.parse(fs.readFileSync(historyFile, 'utf8'))
        : fetchMainCheckHistory(repo, { branch: getArg('--ref') || 'main' });
      const res = evaluateRedMainFreezeHistory({ evidence, prLabels });
      for (const row of evidence) {
        console.log(`  ${row.name} [${row.workflow}]: ${row.conclusion}${row.headSha ? ` @ ${String(row.headSha).slice(0, 12)}` : ''}`);
      }
      if (res.ok) console.log(`[G-RED-FREEZE] PASS: ${res.reason}`);
      else {
        console.error(`[G-RED-FREEZE] FAIL: ${res.reason}`);
        process.exitCode = 1;
      }
    } else if (checkRunsFile) {
      const parsed = JSON.parse(fs.readFileSync(checkRunsFile, 'utf8'));
      mainEvidence = {
        mainSha: getArg('--main-sha') ?? parsed.main_sha,
        checkRuns: Array.isArray(parsed) ? parsed : parsed.check_runs,
      };
    } else {
      const repo = getArg('--repo') || process.env.GITHUB_REPOSITORY || 'rhgrive3/hex-ida';
      mainEvidence = fetchMainCheckRuns(repo, getArg('--ref') || 'main');
    }
    if (mainEvidence) {
      const res = evaluateRedMainFreeze({ ...mainEvidence, prLabels });
      if (res.ok) console.log(`[G-RED-FREEZE] PASS: ${res.reason}`);
      else {
        console.error(`[G-RED-FREEZE] FAIL: ${res.reason}`);
        for (const f of res.failing) {
          console.error(`  - ${f.name}: ${f.conclusion}${f.url ? ` (${f.url})` : ''}`);
        }
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error(`[G-RED-FREEZE] FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
