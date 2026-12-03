#!/usr/bin/env node
/**
 * WO-2 G-RED-FREEZE Gate (L8).
 *
 * Checks the required checks on the latest `main` SHA. If any required check is
 * failing or timed out, PRs without the `fix-main` label are rejected.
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

const FAILING_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'action_required',
  'cancelled',
  'startup_failure',
]);

export function evaluateRedMainFreeze({ checkRuns = [], prLabels = [], requiredChecks = REQUIRED_MAIN_CHECKS } = {}) {
  const labels = new Set((prLabels || []).map((l) => String(l).trim().toLowerCase()));
  const failing = [];
  const byName = new Map();
  for (const cr of checkRuns || []) {
    if (!cr?.name) continue;
    const prev = byName.get(cr.name);
    if (!prev || Number(cr.id || 0) > Number(prev.id || 0)) {
      byName.set(cr.name, cr);
    }
  }
  for (const req of requiredChecks) {
    const cr = byName.get(req);
    if (!cr) continue;
    const conclusion = cr.conclusion || cr.status;
    if (FAILING_CONCLUSIONS.has(conclusion)) {
      failing.push({ name: req, conclusion, url: cr.html_url || '' });
    }
  }
  if (failing.length === 0) {
    return { ok: true, frozen: false, failing: [], reason: 'main required checks are not red' };
  }
  if (labels.has('fix-main')) {
    return { ok: true, frozen: true, failing, reason: 'main is red, permitted because PR carries fix-main label' };
  }
  return {
    ok: false,
    frozen: true,
    failing,
    reason: `main is red (${failing.map((f) => `${f.name}=${f.conclusion}`).join(', ')}); add "fix-main" label only if this PR fixes main`,
  };
}

function fetchMainCheckRuns(repo, ref = 'main') {
  const res = spawnSync('gh', ['api', `repos/${repo}/commits/${ref}/check-runs?per_page=100`], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`gh api check-runs failed: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return JSON.parse(res.stdout).check_runs || [];
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  const labelsRaw = getArg('--labels') ?? process.env.PR_LABELS ?? '';
  const prLabels = labelsRaw ? labelsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const checkRunsFile = getArg('--check-runs-json');
  const repo = getArg('--repo') || process.env.GITHUB_REPOSITORY || 'rhgrive3/hex-ida';
  const ref = getArg('--ref') || 'main';

  let checkRuns = [];
  if (checkRunsFile) {
    const parsed = JSON.parse(fs.readFileSync(checkRunsFile, 'utf8'));
    checkRuns = Array.isArray(parsed) ? parsed : (parsed.check_runs || []);
  } else {
    checkRuns = fetchMainCheckRuns(repo, ref);
  }

  const res = evaluateRedMainFreeze({ checkRuns, prLabels });
  if (res.ok) {
    console.log(`[G-RED-FREEZE] PASS: ${res.reason}`);
  } else {
    console.error(`[G-RED-FREEZE] FAIL: ${res.reason}`);
    for (const f of res.failing) {
      console.error(`  - ${f.name}: ${f.conclusion}${f.url ? ` (${f.url})` : ''}`);
    }
    process.exit(1);
  }
}
