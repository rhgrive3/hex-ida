#!/usr/bin/env node
/**
 * WO-2 G-EVIDENCE Gate (L6).
 *
 * Verifies:
 *  1. docs/ledger/phases.json schema & every `done` phase has real evidence rows.
 *  2. Online mode (default unless --offline): verifies each run_id via
 *     `gh api repos/{owner}/{repo}/actions/runs/{run_id}` (head_sha, conclusion, workflow path).
 *     Nothing is cached across invocations: a run's conclusion changes when it is
 *     re-run, and a cache restored from another ref (actions/cache restore-keys)
 *     crossed the trust boundary — a workflow_dispatch of an arbitrary SHA on main
 *     could seed "verified" results that every PR then reused. Lookups are only
 *     de-duplicated within one invocation.
 *  3. Phase status consistency: a `done` phase must not have a non-`done` prerequisite.
 *  4. docs/ARCH_CONSOLIDATION_LEDGER.md contains no unverified fabricated claims
 *     (e.g. "13 pass, 2 skipped").
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkPhaseStatusConsistency } from './phase-order.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PHASES_REL = 'docs/ledger/phases.json';
const LEDGER_REL = 'docs/ARCH_CONSOLIDATION_LEDGER.md';
const SHA40_RE = /^[0-9a-f]{40}$/;

export function defaultRunFetcher(repo, runId) {
  const res = spawnSync('gh', ['api', `repos/${repo}/actions/runs/${runId}`], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`gh api failed for run ${runId}: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return JSON.parse(res.stdout);
}

export function checkLedgerEvidence({
  repoRoot = DEFAULT_ROOT,
  repo = process.env.GITHUB_REPOSITORY || 'rhgrive3/hex-ida',
  offline = false,
  phasesData = null,
  ledgerText = null,
  fetcher = defaultRunFetcher,
} = {}) {
  const errors = [];
  const data = phasesData || JSON.parse(fs.readFileSync(path.join(repoRoot, PHASES_REL), 'utf8'));
  const md = ledgerText !== null ? ledgerText : fs.readFileSync(path.join(repoRoot, LEDGER_REL), 'utf8');

  if (/13 pass,\s*2 skipped/i.test(md)) {
    errors.push(`${LEDGER_REL}: contains unbacked "13 pass, 2 skipped" claim (prohibited by WO-2 §4.5)`);
  }

  // A phase may be `done` only when every phase it requires is `done`.
  errors.push(...checkPhaseStatusConsistency(data));

  // In-memory only: the same run cited by several phases is fetched once.
  const seen = new Map();
  let checkedEvidence = 0;

  for (const phase of data.phases || []) {
    if (!phase?.id) {
      errors.push(`${PHASES_REL}: phase entry missing id`);
      continue;
    }
    const evList = Array.isArray(phase.evidence) ? phase.evidence : [];
    if (phase.status === 'done' && evList.length === 0) {
      errors.push(`Phase ${phase.id} has status="done" with empty evidence`);
    }
    for (const row of evList) {
      checkedEvidence += 1;
      if (!SHA40_RE.test(String(row.sha || ''))) {
        errors.push(`Phase ${phase.id}: invalid sha "${row.sha}"`);
        continue;
      }
      if (!Number.isSafeInteger(Number(row.run_id)) || Number(row.run_id) <= 0) {
        errors.push(`Phase ${phase.id}: invalid run_id "${row.run_id}"`);
        continue;
      }
      if (!row.workflow || typeof row.workflow !== 'string') {
        errors.push(`Phase ${phase.id}: missing workflow filename for run ${row.run_id}`);
        continue;
      }
      if (phase.status === 'done' && row.conclusion !== 'success') {
        errors.push(`Phase ${phase.id}: done phase evidence run ${row.run_id} has conclusion "${row.conclusion}"`);
      }

      if (!offline) {
        const key = `${repo}:${row.run_id}`;
        let apiRun = seen.get(key);
        if (!apiRun) {
          try {
            const raw = fetcher(repo, row.run_id);
            apiRun = {
              head_sha: raw.head_sha,
              conclusion: raw.conclusion,
              status: raw.status,
              path: raw.path,
            };
            seen.set(key, apiRun);
          } catch (err) {
            errors.push(`Phase ${phase.id}: could not verify run ${row.run_id}: ${err.message}`);
            continue;
          }
        }
        if (apiRun.status !== 'completed') {
          errors.push(`Phase ${phase.id}: run ${row.run_id} is not completed (status=${apiRun.status})`);
        }
        if (apiRun.head_sha !== row.sha) {
          errors.push(`Phase ${phase.id}: run ${row.run_id} head_sha mismatch (ledger=${row.sha}, github=${apiRun.head_sha})`);
        }
        if (apiRun.conclusion !== row.conclusion) {
          errors.push(`Phase ${phase.id}: run ${row.run_id} conclusion mismatch (ledger=${row.conclusion}, github=${apiRun.conclusion})`);
        }
        const expectedPath = row.workflow.includes('/') ? row.workflow : `.github/workflows/${row.workflow}`;
        if (apiRun.path && apiRun.path !== expectedPath) {
          errors.push(`Phase ${phase.id}: run ${row.run_id} workflow path mismatch (ledger=${expectedPath}, github=${apiRun.path})`);
        }
      }
    }
  }

  return { ok: errors.length === 0, checkedEvidence, errors };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const offline = process.argv.includes('--offline');
  const res = checkLedgerEvidence({ offline });
  if (res.ok) {
    console.log(`[G-EVIDENCE] PASS (${offline ? 'offline' : 'online'}): verified ${res.checkedEvidence} evidence record(s)`);
  } else {
    console.error('[G-EVIDENCE] FAIL:');
    for (const e of res.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
}
