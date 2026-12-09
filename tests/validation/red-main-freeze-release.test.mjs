import assert from 'node:assert/strict';
import test from 'node:test';
import { REQUIRED_MAIN_WORKFLOWS, fetchMainCheckHistory } from '../../tools/validation/red-main-freeze.mjs';
import {
  FREEZE_STEP_NAME,
  freezeOnlyFastJob,
  releaseFrozenPullRequests,
} from '../../tools/validation/red-main-freeze-release.mjs';

const HEAD = 'c'.repeat(40);
const step = (name, conclusion = 'success') => ({ name, conclusion });
const fastJob = (steps, extras = {}) => ({ id: 77, name: 'fast', status: 'completed', conclusion: 'failure', steps, ...extras });
const freezeOnly = () => fastJob([step('Run actions/checkout'), step('WO-2 quality gates'), step(FREEZE_STEP_NAME, 'failure')]);
const decide = (jobs, runs = [{ id: 5, head_sha: HEAD, status: 'completed' }]) => freezeOnlyFastJob({
  headSha: HEAD, runs, jobsByRunId: new Map([[5, jobs]]),
});

test('re-runs only a fast job whose single failed step is the freeze step', () => {
  assert.equal(decide([freezeOnly()])?.id, 77);
  assert.equal(decide([fastJob([step('WO-2 quality gates', 'failure'), step(FREEZE_STEP_NAME, 'failure')])]), null);
  assert.equal(decide([fastJob([step('Syntax and source contracts', 'failure'), step(FREEZE_STEP_NAME, 'success')])]), null);
  assert.equal(decide([fastJob([step('WO-2 quality gates', 'cancelled'), step(FREEZE_STEP_NAME, 'failure')])]), null);
  assert.equal(decide([{ ...freezeOnly(), conclusion: 'success' }]), null);
  assert.equal(decide([{ ...freezeOnly(), status: 'in_progress' }]), null);
  assert.equal(decide([freezeOnly(), freezeOnly()]), null, 'ambiguous fast jobs');
  assert.equal(decide([freezeOnly()], [{ id: 5, head_sha: 'd'.repeat(40), status: 'completed' }]), null, 'other head');
  assert.equal(freezeOnlyFastJob({ headSha: HEAD, runs: [{ id: 5, head_sha: HEAD }], jobsByRunId: new Map() }), null, 'unread jobs');
});

function fakeApi({ mainGreen, prHead = HEAD, headAfter = HEAD, fastJobs = [freezeOnly()], runStatus = 'completed', duplicate = false }) {
  const posts = [];
  const api = (route, options = {}) => {
    if (options.method === 'POST') { posts.push(route); return null; }
    if (/actions\/workflows\/[^/]+\.yml\/runs\?branch=/.test(route)) {
      return { workflow_runs: [{ id: 1, run_attempt: 1, status: 'completed', conclusion: mainGreen ? 'success' : 'failure', head_sha: 'a'.repeat(40), head_branch: 'main', event: 'push' }] };
    }
    if (/actions\/runs\/1\/attempts\/1\/jobs/.test(route)) {
      const all = Object.values(REQUIRED_MAIN_WORKFLOWS).flat().map((name, i) => ({ id: i + 1, name, status: 'completed', conclusion: mainGreen ? 'success' : 'failure' }));
      return [{ total_count: all.length, jobs: all }];
    }
    if (/pulls\?state=open/.test(route)) return [[{ number: 9, head: { sha: prHead }, base: {ref:'main'} }, ...(duplicate ? [{ number: 10, head: { sha: prHead }, base: {ref:'main'} }] : [])]];
    if (/pr-fast-gate\.yml\/runs\?head_sha=/.test(route)) return [{ total_count: duplicate ? 2 : 1, workflow_runs: [{ id: 5, run_attempt: 1, event: 'pull_request', pull_requests: [{number:9}], head_sha: prHead, status: runStatus }, ...(duplicate ? [{id: 6, run_attempt: 1, event: 'pull_request', pull_requests: [{number:10}], head_sha: prHead, status: 'completed'}] : [])] }];
    if (/actions\/runs\/5\/attempts\/1\/jobs/.test(route)) return [{ total_count: fastJobs.length, jobs: fastJobs }];
    if (/actions\/runs\/5$/.test(route)) return {status:runStatus, run_attempt:1, head_sha:prHead, event:'pull_request', pull_requests:[{number:9}]};
    if (/actions\/runs\/6\/attempts\/1\/jobs/.test(route)) return [{ total_count: 1, jobs: [fastJob([step(FREEZE_STEP_NAME)], { id: 78, conclusion: 'success' })] }];
    if (/pulls\/9$/.test(route)) return { state: 'open', head: { sha: headAfter }, base: {ref:'main'} };
    throw new Error(`unexpected route ${route}`);
  };
  return { api, posts };
}

test('release re-runs freeze-only failures when main is green', () => {
  const fake = fakeApi({ mainGreen: true });
  const result = releaseFrozenPullRequests('rhgrive3/hex-ida', { api: fake.api, log() {} });
  assert.deepEqual(fake.posts, ['repos/rhgrive3/hex-ida/actions/jobs/77/rerun']);
  assert.equal(result.released.length, 1);
});

test('release does nothing while main is red, while runs are in flight, or after the head moved', () => {
  for (const options of [{ mainGreen: false }, { mainGreen: true, runStatus: 'in_progress' }, { mainGreen: true, headAfter: 'e'.repeat(40) }, { mainGreen: true, fastJobs: [fastJob([step('Lint', 'failure'), step(FREEZE_STEP_NAME, 'failure')])] }]) {
    const fake = fakeApi(options);
    releaseFrozenPullRequests('rhgrive3/hex-ida', { api: fake.api, log() {} });
    assert.deepEqual(fake.posts, [], JSON.stringify(options));
  }
});

test('release fails closed on unreadable main evidence', () => {
  assert.throws(() => releaseFrozenPullRequests('rhgrive3/hex-ida', { api: () => { throw new Error('api down'); }, log() {} }), /api down/);
});

test('same-SHA PRs use their own latest run rather than another PR verdict', () => {
  const fake = fakeApi({ mainGreen: true, duplicate: true });
  const result = releaseFrozenPullRequests('rhgrive3/hex-ida', { api: fake.api, log() {} });
  assert.deepEqual(fake.posts, ['repos/rhgrive3/hex-ida/actions/jobs/77/rerun']);
  assert.deepEqual(result.released.map((r) => r.pr), [9]);
  assert.deepEqual(result.errors, []);
});
test('ambiguous or truncated workflow run evidence never reruns a job', () => {
  for (const page of [
    { total_count: 2, workflow_runs: [{ id: 5, head_sha: HEAD, event: 'pull_request', pull_requests: [{number:9}], status:'completed'}] },
    { total_count: 1, workflow_runs: [{ id: 5, head_sha: HEAD, event: 'pull_request', pull_requests: [], status:'completed'}] },
  ]) {
    const fake = fakeApi({ mainGreen: true });
    releaseFrozenPullRequests('rhgrive3/hex-ida', { api: (route, options) => route.includes('pr-fast-gate.yml/runs?head_sha=') ? [page] : fake.api(route, options), log() {} });
    assert.deepEqual(fake.posts, []);
  }
});

test('main history retains sync across publish-only reruns without masking newer sync failures', () => {
  const workflow = 'generated-userscript-main-sync.yml';
  const run = (id, run_attempt) => ({ id, run_attempt, status: 'completed', conclusion: 'failure',
    head_sha: String(id).repeat(40), head_branch: 'main', event: 'push' });
  const job = (id, name, conclusion) => ({ id, name, conclusion, status: 'completed' });
  const read = (latest, previous) => {
    const calls = [];
    const api = route => {
      calls.push(route);
      if (route.includes('/workflows/')) return { workflow_runs: [run(2, 2), run(1, 1)] };
      if (route.includes('/runs/2/attempts/2/')) return [{ total_count: latest.length, jobs: latest }];
      if (route.includes('/runs/2/attempts/1/')) return [{ total_count: previous.length, jobs: previous }];
      if (route.includes('/runs/1/')) return [{ total_count: 1, jobs: [job(10, 'sync', 'failure')] }];
      throw new Error(route);
    };
    return { evidence: fetchMainCheckHistory('rhgrive3/hex-ida', { api, requiredWorkflows: { [workflow]: ['sync'] } }), calls };
  };
  const recovered = read([job(22, 'publish', 'success')], [job(20, 'sync', 'success'), job(21, 'publish', 'failure')]);
  assert.equal(recovered.evidence[0].conclusion, 'success');
  assert.equal(recovered.evidence[0].runId, 2);
  assert.ok(recovered.calls.some(route => route.includes('/runs/2/attempts/1/')));
  const failed = read([job(23, 'sync', 'failure')], [job(20, 'sync', 'success')]);
  assert.equal(failed.evidence[0].conclusion, 'failure');
  assert.equal(failed.evidence[0].runId, 2);
  assert.ok(!failed.calls.some(route => route.includes('/runs/2/attempts/1/')));
});

test('budget exhausted during partial rerun history blocks older successful push', () => {
  const workflow = 'generated-userscript-main-sync.yml';
  const run = (id, run_attempt) => ({ id, run_attempt, status: 'completed', conclusion: 'success',
    head_sha: String(id).repeat(40), head_branch: 'main', event: 'push' });
  const calls = [];
  const api = route => {
    calls.push(route);
    if (route.includes('/workflows/')) return { workflow_runs: [run(2, 13), run(1, 1)] };
    if (route.includes('/runs/2/')) {
      const attempt = Number(route.match(/attempts\/(\d+)/)[1]);
      const jobs = [attempt === 1
        ? { id: 99, name: 'sync', status: 'completed', conclusion: 'success' }
        : { id: 100 + attempt, name: 'publish', status: 'completed', conclusion: 'success' }];
      return [{ total_count: jobs.length, jobs }];
    }
    if (route.includes('/runs/1/')) return [{ total_count: 1, jobs: [
      { id: 1, name: 'sync', status: 'completed', conclusion: 'success' },
    ] }];
    throw new Error(route);
  };
  const evidence = fetchMainCheckHistory('rhgrive3/hex-ida', { api, requiredWorkflows: { [workflow]: ['sync'] } });
  assert.deepEqual(evidence.map(({ conclusion, runId }) => ({ conclusion, runId })), [{ conclusion: 'unknown', runId: null }]);
  assert.equal(calls.filter(route => route.includes('/attempts/')).length, 12);
  assert.ok(!calls.some(route => route.includes('/runs/1/')));
  assert.ok(!calls.some(route => route.includes('/runs/2/attempts/1/')));
});

test('manual generated sync cannot substitute for push history', () => {
  const workflow = 'generated-userscript-main-sync.yml';
  const run = (id, event) => ({ id, run_attempt: 1, status: 'completed', conclusion: event === 'push' ? 'failure' : 'success',
    head_sha: String(id).repeat(40), head_branch: 'main', event });
  const api = route => {
    if (route.includes('/workflows/')) {
      assert.match(route, /[?&]event=push(?:&|$)/);
      return { workflow_runs: [run(2, 'workflow_dispatch'), run(1, 'push')] };
    }
    assert.match(route, /\/runs\/1\/attempts\/1\//);
    return [{ total_count: 1, jobs: [{ id: 1, name: 'sync', status: 'completed', conclusion: 'failure' }] }];
  };
  const evidence = fetchMainCheckHistory('rhgrive3/hex-ida', { api, requiredWorkflows: { [workflow]: ['sync'] } });
  assert.equal(evidence[0].conclusion, 'failure');
  assert.equal(evidence[0].runId, 1);
});
