#!/usr/bin/env node
/**
 * WO-2 G-RED-FREEZE Gate (L8). Require complete, successful evidence for
 * each configured main check at one immutable head.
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
    let mainEvidence;
    if (checkRunsFile) {
      const parsed = JSON.parse(fs.readFileSync(checkRunsFile, 'utf8'));
      mainEvidence = {
        mainSha: getArg('--main-sha') ?? parsed.main_sha,
        checkRuns: Array.isArray(parsed) ? parsed : parsed.check_runs,
      };
    } else {
      const repo = getArg('--repo') || process.env.GITHUB_REPOSITORY || 'rhgrive3/hex-ida';
      mainEvidence = fetchMainCheckRuns(repo, getArg('--ref') || 'main');
    }
    const res = evaluateRedMainFreeze({ ...mainEvidence, prLabels });
    if (res.ok) console.log(`[G-RED-FREEZE] PASS: ${res.reason}`);
    else {
      console.error(`[G-RED-FREEZE] FAIL: ${res.reason}`);
      for (const f of res.failing) {
        console.error(`  - ${f.name}: ${f.conclusion}${f.url ? ` (${f.url})` : ''}`);
      }
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`[G-RED-FREEZE] FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
