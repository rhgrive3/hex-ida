import assert from 'node:assert/strict';
import test from 'node:test';
import { REQUIRED_MAIN_CHECKS, evaluateRedMainFreeze, fetchMainCheckRuns } from '../red-main-freeze.mjs';

const sha = '64aa023df436f1b17f23596ce0d7fa9d9badede9';
const repo = 'rhgrive3/hex-ida';
const check = (name, id, conclusion = 'success', status = 'completed', slug = 'github-actions') => ({
  name, id, status, conclusion, head_sha: sha, app: { slug },
});
const green = () => REQUIRED_MAIN_CHECKS.map((name, i) => check(name, i + 1));
const evaluate = (checkRuns) => evaluateRedMainFreeze({ mainSha: sha, checkRuns });

test('CI evidence: genuine completed required checks allow normal admission', () => {
  const result = evaluate(green());
  assert.equal(result.ok, true);
  assert.equal(result.frozen, false);
});

test('CI evidence: a later success from another app cannot replace an Actions failure', () => {
  const runs = green().map(r => r.name === 'embed-browser' ? { ...r, conclusion: 'failure' } : r);
  runs.push(check('embed-browser', 100, 'success', 'completed', 'external-ci'));
  const result = evaluate(runs);
  assert.equal(result.ok, false, JSON.stringify(result));
});

test('CI evidence: duplicate check IDs across pages cannot cover an omitted row', () => {
  const rows = green();
  const pages = [{ total_count: rows.length, check_runs: rows.slice(0, -1) },
    { total_count: rows.length, check_runs: [rows[0]] }];
  const api = (endpoint) => endpoint.includes('/check-runs?') ? pages : { sha };
  assert.throws(() => fetchMainCheckRuns(repo, 'main', api));
});

test('CI evidence: contradictory copies of a latest run do not admit the PR', () => {
  const runs = green();
  const original = runs.find(r => r.name === 'embed-browser');
  const result = evaluate([...runs, { ...original, conclusion: 'failure' }]);
  assert.equal(result.ok, false, JSON.stringify(result));
});
