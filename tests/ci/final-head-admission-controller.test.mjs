// Fail-closed regressions for the final-head admission controller.
//
// Every case here models a way admission could publish a false success:
// check runs silently dropped by pagination, missing/skipped/neutral required
// checks, re-runs in progress, stale successes superseding newer failures,
// spoofed check providers, evidence that changes during evaluation, and API
// read failures. Each must end in `pending` or `failure`, never `success`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FINAL_HEAD_ADMISSION_CONTEXT,
  GITHUB_ACTIONS_APP_ID,
  REQUIRED_CHECK_RUN_NAMES,
  REQUIRED_STATUS_CONTEXTS,
  evaluateFinalHeadAdmission,
  latestCheckRuns,
  workflowRunLineage,
  readWorkflowLineages,
  listAllCheckRuns,
  runFinalHeadAdmissionController,
  planFinalHeadAdmissionTargets,
  sweepNeedsEvaluation,
} from '../../tools/validation/final-head-admission.mjs';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const T0 = '2026-12-04T00:00:00Z';
const T1 = '2026-12-04T00:05:00Z';
const T2 = '2026-12-04T00:10:00Z';

let nextId = 1000;
const check = (name, { conclusion = 'success', status = 'completed', id = nextId++, suite = 1, appId = GITHUB_ACTIONS_APP_ID, at = T0 } = {}) => ({
  id, name, status, conclusion: status === 'completed' ? conclusion : null,
  app: { id: appId, slug: appId === GITHUB_ACTIONS_APP_ID ? 'github-actions' : 'other-app' },
  check_suite: { id: suite }, started_at: at, completed_at: status === 'completed' ? at : null,
});
const status = (context, state = 'success', at = T0, creator = 'circleci-app[bot]') => ({
  context, state, updated_at: at, created_at: at, creator: { login: creator }, description: '',
});
const greenStatuses = () => REQUIRED_STATUS_CONTEXTS.map((context) => status(context));
const greenChecks = () => REQUIRED_CHECK_RUN_NAMES.map((name, index) => check(name, { suite: 10 + index }));
const evaluate = (input) => evaluateFinalHeadAdmission({
  headSha: HEAD,
  requiredStatusContexts: [...REQUIRED_STATUS_CONTEXTS],
  requiredCheckRuns: [...REQUIRED_CHECK_RUN_NAMES],
  statuses: greenStatuses(),
  checkRuns: greenChecks(),
  ...input,
});

test('baseline: complete green exact-head evidence admits', () => {
  assert.equal(evaluate({}).state, 'success');
});

test('required check run missing stays pending (never success)', () => {
  const result = evaluate({ checkRuns: [check('fast', { suite: 10 })] });
  assert.equal(result.state, 'pending');
  assert.ok(result.pending.includes('required check missing: Run C++20 native unit tests'));
});

for (const conclusion of ['skipped', 'neutral', 'cancelled', 'timed_out', 'action_required', 'stale', 'failure']) {
  test(`required check concluded ${conclusion} blocks admission`, () => {
    const result = evaluate({ checkRuns: [check('fast', { conclusion, suite: 10 }), check('Run C++20 native unit tests', { suite: 11 })] });
    assert.equal(result.state, 'failure');
    assert.ok(result.blockers.some((reason) => reason.includes(`fast=${conclusion}`)));
  });
}

test('re-run in progress supersedes an older success of the same check', () => {
  const runs = [
    check('fast', { id: 1, suite: 10 }),
    check('fast', { id: 2, suite: 10, status: 'in_progress' }),
    check('Run C++20 native unit tests', { suite: 11 }),
  ];
  const result = evaluate({ checkRuns: runs });
  assert.equal(result.state, 'pending');
  assert.ok(result.pending.includes('required check pending: fast'));
});

test('a successful re-run supersedes an older failed attempt', () => {
  const runs = [
    check('fast', { id: 1, suite: 10, conclusion: 'failure' }),
    check('fast', { id: 2, suite: 10 }),
    check('Run C++20 native unit tests', { suite: 11 }),
  ];
  assert.equal(evaluate({ checkRuns: runs }).state, 'success');
});

test('an older success cannot mask a newer failed attempt (ids, not input order)', () => {
  const runs = [
    check('fast', { id: 7, suite: 10, conclusion: 'failure' }),
    check('fast', { id: 3, suite: 10 }),
    check('Run C++20 native unit tests', { suite: 11 }),
  ];
  assert.equal(evaluate({ checkRuns: runs }).state, 'failure');
});

test('same job name in another workflow (suite) cannot hide that workflow failure', () => {
  const runs = [...greenChecks(), check('build', { id: 50, suite: 20, conclusion: 'failure' }), check('build', { id: 60, suite: 21 })];
  const result = evaluate({ checkRuns: runs });
  assert.equal(result.state, 'failure');
  assert.equal(latestCheckRuns(runs).filter((run) => run.name === 'build').length, 2);
});

test('a non-GitHub-Actions app publishing a required check name is not evidence', () => {
  const runs = [check('fast', { suite: 30, appId: 999 }), check('Run C++20 native unit tests', { suite: 11 })];
  const result = evaluate({ checkRuns: runs });
  assert.equal(result.state, 'pending');
  assert.ok(result.pending.includes('required check missing: fast'));
});

test('any failing GitHub Actions check (the class hidden by the paginate bug) blocks', () => {
  const result = evaluate({ checkRuns: [...greenChecks(), check('registry pr-fast (2/4)', { suite: 40, conclusion: 'failure' })] });
  assert.equal(result.state, 'failure');
});

test('required CircleCI status pending on re-run blocks success', () => {
  const statuses = [...greenStatuses(), status(REQUIRED_STATUS_CONTEXTS[0], 'pending', T1)];
  assert.equal(evaluate({ statuses }).state, 'pending');
});


const lineageRun = (suite, id, workflow = 351677877, base = OTHER) => ({
  id, run_number: id, check_suite_id: suite, workflow_id: workflow, event: 'pull_request',
  head_sha: HEAD, head_branch: 'fix', head_repository: { id: 1 },
  pull_requests: [{ id: 77, number: 42, head: { sha: HEAD, ref: 'fix', repo: { id: 1 } },
    base: { sha: base, ref: 'main', repo: { id: 1 } } }],
});
const proven = (rows) => new Map(rows.map(row => [row.check_suite_id,
  workflowRunLineage(row, HEAD, row.check_suite_id, row.id)]));
const exactCheck = (name, options) => ({ ...check(name, options), head_sha: HEAD });
test('P0 #10015: superseded metadata fast and optional skips do not erase substantive evidence', () => {
  const lineages = proven([lineageRun(1, 101), lineageRun(2, 102), lineageRun(3, 103)]);
  const runs = [
    exactCheck('fast', { id: 147167432066, suite: 1 }),
    exactCheck('fast', { id: 147167976596, suite: 2, conclusion: 'cancelled' }),
    exactCheck('fast', { id: 147168003766, suite: 3 }),
    exactCheck('cross-binary accuracy dispatch', { id: 147168003279, suite: 2, conclusion: 'cancelled' }),
    exactCheck('cross-binary accuracy dispatch', { id: 147168301214, suite: 1 }),
    exactCheck('cross-binary accuracy dispatch', { id: 147168895264, suite: 3, conclusion: 'skipped' }),
    exactCheck('registry current-source WASM', { id: 147167431936, suite: 1 }),
    exactCheck('registry current-source WASM', { id: 147168005329, suite: 3, conclusion: 'skipped' }),
    check('Run C++20 native unit tests', { suite: 11 }),
  ];
  assert.equal(evaluate({ checkRuns: runs }).state, 'failure');
  // The old suite's dispatch rerun cannot erase a newer substantive cancellation.
  assert.equal(evaluate({ checkRuns: runs, workflowLineages: lineages }).state, 'failure');
  assert.equal(evaluate({ checkRuns: [...runs].reverse(), workflowLineages: lineages }).state, 'failure');
  // A genuinely newer successful substantive run repairs the cancellation.
  const repaired = [...runs, exactCheck('cross-binary accuracy dispatch', { id: 147169000001, suite: 4 })];
  const repairedLineages = proven([lineageRun(1, 101), lineageRun(2, 102), lineageRun(3, 103), lineageRun(4, 104)]);
  assert.equal(evaluate({ checkRuns: repaired, workflowLineages: repairedLineages }).state, 'success');
  assert.equal(evaluate({ checkRuns: [...repaired].reverse(), workflowLineages: repairedLineages }).state, 'success');
});
test('old event rerun cannot supersede the latest PR event even with larger job IDs', () => {
  const lineages = proven([lineageRun(1, 101), lineageRun(2, 102)]);
  for (const [status, conclusion, expected] of [['completed', 'failure', 'failure'], ['in_progress', null, 'pending'], ['completed', 'success', 'success']]) {
    const runs = [exactCheck('fast', { id: 30, suite: 1 }), exactCheck('fast', { id: 20, suite: 2, status, conclusion }),
      check('Run C++20 native unit tests', { suite: 11 })];
    assert.equal(evaluate({ checkRuns: runs, workflowLineages: lineages }).state, expected);
    assert.equal(evaluate({ checkRuns: [...runs].reverse(), workflowLineages: lineages }).state, expected);
  }
  const optional = [...greenChecks(), exactCheck('registry current-source WASM', { id: 30, suite: 1 }),
    exactCheck('registry current-source WASM', { id: 20, suite: 2, conclusion: 'failure' })];
  assert.equal(evaluate({ checkRuns: optional, workflowLineages: lineages }).state, 'failure');
  const tied = proven([lineageRun(1, 101), { ...lineageRun(2, 102), run_number: 101 }]);
  assert.equal(evaluate({ checkRuns: [exactCheck('fast', { id: 30, suite: 1 }),
    exactCheck('fast', { id: 20, suite: 2, conclusion: 'failure' }), check('Run C++20 native unit tests', { suite: 11 })], workflowLineages: tied }).state, 'failure');
  assert.equal(workflowRunLineage({ ...lineageRun(1, 101), run_number: null }, HEAD, 1, 101), null);
});

test('different workflow, base, or unproven identity cannot hide same-name failure', () => {
  const runs = [exactCheck('fast', { id: 1, suite: 1, conclusion: 'failure' }),
    exactCheck('fast', { id: 2, suite: 2 }), check('Run C++20 native unit tests', { suite: 11 })];
  for (const lineages of [proven([lineageRun(1, 101), lineageRun(2, 102, 999)]),
    proven([lineageRun(1, 101), lineageRun(2, 102, 351677877, HEAD)]),
    proven([lineageRun(1, 101), { ...lineageRun(2, 102), event: 'workflow_dispatch' }]), new Map()]) {
    assert.equal(evaluate({ checkRuns: runs, workflowLineages: lineages }).state, 'failure');
  }
});
test('new required pending/failure/skipped/neutral never hides behind old success', () => {
  const lineages = proven([lineageRun(1, 101), lineageRun(2, 102)]);
  for (const [status, conclusion, expected] of [['in_progress', null, 'pending'],
    ['completed', 'failure', 'failure'], ['completed', 'skipped', 'failure'], ['completed', 'neutral', 'failure']]) {
    assert.equal(evaluate({ workflowLineages: lineages, checkRuns: [
      exactCheck('fast', { id: 1, suite: 1 }),
      exactCheck('fast', { id: 2, suite: 2, status, conclusion }),
      check('Run C++20 native unit tests', { suite: 11 }),
    ] }).state, expected);
  }
});
test('metadata skipped or neutral cannot erase substantive failure or pending optional checks', () => {
  const lineages = proven([lineageRun(1, 101), lineageRun(2, 102)]);
  for (const conclusion of ['skipped', 'neutral']) {
    for (const [status, oldConclusion, expected] of [['completed', 'failure', 'failure'], ['queued', null, 'pending']]) {
      const runs = [...greenChecks(), exactCheck('registry current-source WASM', { id: 1, suite: 1, status, conclusion: oldConclusion }),
        exactCheck('registry current-source WASM', { id: 2, suite: 2, conclusion })];
      assert.equal(evaluate({ workflowLineages: lineages, checkRuns: runs }).state, expected);
    }
  }
});
test('Actions API provenance is bound to the exact check, suite, run, head and PR', async () => {
  const rows = [lineageRun(1, 101), lineageRun(2, 102)];
  const checks = [1, 2].map(suite => ({ ...exactCheck('fast', { id: suite, suite }),
    details_url: 'https://github.com/o/r/actions/runs/' + (100 + suite) + '/job/' + suite }));
  const calls = [];
  const github = { rest: { actions: { getWorkflowRun: async ({ run_id }) => {
    calls.push(run_id); return { data: rows[run_id - 101] };
  } } } };
  const read = () => readWorkflowLineages(github, { owner: 'o', repo: 'r', headSha: HEAD, checkRuns: checks });
  assert.equal((await read()).size, 2);
  assert.deepEqual(calls, [101, 102]);
  rows[1] = { ...rows[1], check_suite_id: 99 };
  assert.equal((await read()).size, 1);
  rows[1] = { ...lineageRun(2, 102), head_sha: OTHER };
  assert.equal((await read()).size, 1);
  rows[1] = { ...lineageRun(2, 102), pull_requests: [] };
  assert.equal((await read()).size, 1);
  checks[1].details_url = 'https://github.com/o/r/actions/runs/102/job/999';
  assert.equal((await read()).size, 1);
  rows[1] = lineageRun(2, 102);
  checks[1].details_url = 'https://github.com/o/r/actions/runs/102/job/2/?attempt=2#step:1:1';
  checks.push({ ...exactCheck('other', { id: 3, suite: 1 }), details_url: 'https://github.com/o/r/actions/runs/101/job/3' },
    { ...exactCheck('other', { id: 4, suite: 2 }), details_url: 'https://github.com/o/r/actions/runs/102/job/4' });
  calls.length = 0;
  assert.equal((await read()).size, 2);
  assert.deepEqual(calls, [101, 102]);
  checks[1].details_url = 'https://github.com.evil.example/o/r/actions/runs/102/job/2';
  assert.equal((await read()).size, 1);
  checks[1].details_url = 'https://github.com/o/other/actions/runs/102/job/2';
  assert.equal((await read()).size, 1);
  github.rest.actions.getWorkflowRun = async () => { throw new Error('Actions API unavailable'); };
  await assert.rejects(read(), /Actions API unavailable/);
});


test('completed lineage cache reuses only unchanged terminal evidence', async () => {
  const rows = [1, 2].map(suite => ({ ...lineageRun(suite, 100 + suite), status: 'completed' }));
  const checks = [1, 2].map(suite => ({ ...exactCheck('fast', { id: suite, suite }),
    details_url: 'https://github.com/o/r/actions/runs/' + (100 + suite) + '/job/' + suite }));
  const calls = [];
  const github = { rest: { actions: { getWorkflowRun: async ({ run_id }) => {
    calls.push(run_id); return { data: rows[run_id - 101] };
  } } } };
  const completedLineages = new Map();
  const read = (checkRuns = checks) => readWorkflowLineages(github, {
    owner: 'o', repo: 'r', headSha: HEAD, checkRuns, completedLineages,
  });
  assert.equal((await read()).size, 2);
  assert.equal((await read([...checks].reverse())).size, 2);
  assert.deepEqual(calls, [101, 102]);
  const rerun = { ...checks[1], id: 20, status: 'in_progress', conclusion: null,
    completed_at: null, details_url: 'https://github.com/o/r/actions/runs/102/job/20' };
  rows[1].status = 'in_progress';
  assert.equal((await read([checks[0], rerun])).size, 2);
  assert.equal((await read([checks[0], rerun])).size, 2);
  assert.deepEqual(calls, [101, 102, 102, 102]);
  rows[1].status = 'completed';
  const failed = { ...rerun, status: 'completed', conclusion: 'failure', completed_at: T1 };
  const lineages = await read([checks[0], failed]);
  assert.equal(evaluate({ checkRuns: [checks[0], failed,
    check('Run C++20 native unit tests', { suite: 11 })], workflowLineages: lineages }).state, 'failure');
  await read([checks[0], failed]);
  assert.deepEqual(calls, [101, 102, 102, 102, 102]);
});

test('controller refreshes authoritative checks and statuses but reuses terminal lineage', async () => {
  const checks = [1, 2].map(suite => ({ ...exactCheck('fast', { id: suite, suite }),
    details_url: 'https://github.com/o/r/actions/runs/' + (100 + suite) + '/job/' + suite }));
  checks.push(check('Run C++20 native unit tests', { suite: 11 }));
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: [checks] });
  const calls = [];
  fake.github.rest.actions = { getWorkflowRun: async ({ run_id }) => {
    calls.push(run_id);
    return { data: { ...lineageRun(run_id - 100, run_id), status: 'completed' } };
  } };
  await runTestController({ github: fake.github, context: ctx('workflow_dispatch'), core: quietCore, dispatchPrNumber: '42' });
  assert.deepEqual(fake.published.map(item => item.state), ['success']);
  assert.ok(fake.calls.checks >= 2 && fake.calls.statuses >= 2);
  assert.deepEqual(calls, [101, 102]);
});

// --- Fake GitHub client ----------------------------------------------------

function fakeGithub({ pr, reviews = [], statusesSeq, checksSeq, threads = 0, reviewsSeq = null, failChecks = false, pageSize = 100 }) {
  const published = [];
  const calls = { listReviews: 0, checks: 0, statuses: 0 };
  let checkRead = -1;
  let statusRead = -1;
  const pick = (seq, index) => seq[Math.min(index, seq.length - 1)];
  const github = {
    rest: {
      pulls: {
        get: async () => ({ data: pr }),
        list: Symbol('pulls.list'),
        listReviews: Symbol('pulls.listReviews'),
      },
      repos: {
        listCommitStatusesForRef: Symbol('repos.listCommitStatusesForRef'),
        createCommitStatus: async (args) => { published.push(args); return { data: {} }; },
      },
      checks: {
        listForRef: async ({ page, filter }) => {
          assert.equal(filter, 'all');
          if (failChecks) throw new Error('HttpError: Server Error');
          if (page === 1) { calls.checks += 1; checkRead += 1; }
          const runs = pick(checksSeq, checkRead);
          const slice = runs.slice((page - 1) * pageSize, page * pageSize);
          return { data: { total_count: runs.length, check_runs: slice } };
        },
      },
    },
    paginate: async (method) => {
      if (method === github.rest.pulls.listReviews) { calls.listReviews += 1; return reviewsSeq ? pick(reviewsSeq, calls.listReviews - 1) : reviews; }
      if (method === github.rest.pulls.list) return [pr];
      if (method === github.rest.repos.listCommitStatusesForRef) {
        calls.statuses += 1; statusRead += 1;
        return [...pick(statusesSeq, statusRead), ...published.map((item) => ({ ...status(item.context, item.state, T2, 'github-actions[bot]'), description: item.description }))];
      }
      throw new Error('unexpected paginate method');
    },
    graphql: async () => ({ repository: { pullRequest: { reviewThreads: { nodes: Array.from({ length: threads }, () => ({ isResolved: false })), pageInfo: { hasNextPage: false } } } } }),
  };
  return { github, published, calls };
}

const openPr = (sha = HEAD) => ({ number: 42, state: 'open', head: { sha }, base: { ref: 'main' } });
const ctx = (eventName, payload = {}) => ({
  eventName, repo: { owner: 'o', repo: 'r' }, serverUrl: 'https://github.com', runId: 1,
  payload: { repository: { default_branch: 'main' }, ...payload },
});
const quietCore = { info() {}, notice() {}, setFailed() {} };

async function runTestController(args) {
  if (args.context.eventName === 'workflow_dispatch' && args.dispatchPrNumber) {
    const targets = await planFinalHeadAdmissionTargets(args);
    if (!targets.length) return { outcome: 'ignored' };
    return runFinalHeadAdmissionController({ ...args, targetHead: targets[0].sha });
  }
  if (args.context.eventName === 'schedule') {
    const targets = await planFinalHeadAdmissionTargets(args);
    const outcomes = {};
    for (const target of targets) {
      const { outcome } = await runFinalHeadAdmissionController({ ...args, dispatchPrNumber: String(target.number), targetHead: target.sha });
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    }
    return { outcomes };
  }
  return runFinalHeadAdmissionController(args);
}

// #9993, GitHub status 61788122190: this optional review was NOT RUN.
// Keep the observed publisher, URLs and description; substitute the test SHA.
const sizeScope = { owner: 'rhgrive3', repo: 'hex-ida', pullNumber: 9993 };
const refused = {
  ...status('Devin Review', 'failure', T1), id: 61788122190,
  creator: { login: 'devin-ai-integration[bot]', id: 158243242, type: 'Bot' },
  description: 'Review skipped: diff exceeds the size limit',
  url: `https://api.github.com/repos/rhgrive3/hex-ida/statuses/${HEAD}`,
  target_url: 'https://app.devin.ai/review/rhgrive3/hex-ida/pull/9993',
};
const analyzing = { ...refused, id: 61788114885, created_at: T0, updated_at: T0, state: 'pending', description: 'Analyzing your changes' };
const withDevin = (...rows) => [...greenStatuses(), ...rows];

test('#9993 records size non-execution separately, never as successful CI or review', () => {
  const statuses = withDevin(analyzing, refused);
  const result = evaluate({ ...sizeScope, statuses });
  assert.equal(result.state, 'success');
  assert.match(result.description, /Devin review NOT RUN/);
  assert.equal(result.evidence.devinSizeSkippedStatusId, refused.id);
  assert.equal(result.evidence.ciStatusCount, greenStatuses().length);
  assert.equal(result.evidence.exactAutoApprovalCount, 0);
  assert.equal(refused.state, 'failure');
  for (const scope of [{}, { ...sizeScope, owner: 'another' }, { ...sizeScope, repo: 'another' },
    { ...sizeScope, pullNumber: 9992 }, { ...sizeScope, pullNumber: '9993' }, { ...sizeScope, headSha: OTHER }]) {
    assert.equal(evaluate({ ...scope, statuses }).state, 'failure');
  }
});

test('#9993 rejects unproven identity, replay, ambiguous histories and real failures', () => {
  for (const patch of [
    { creator: undefined }, { creator: { ...refused.creator, id: '158243242' } },
    { creator: { ...refused.creator, id: 1 } }, { creator: { ...refused.creator, login: 'another[bot]' } },
    { creator: { ...refused.creator, type: 'User' } }, { context: 'Devin Review ' },
    { id: 0 }, { id: String(refused.id) }, { created_at: 'bad', updated_at: 'bad' },
    { url: refused.url.replace(HEAD, OTHER) }, { target_url: refused.target_url + '0' },
    { target_url: refused.target_url.replace('app.devin.ai', 'example.com') },
    { state: 'error' }, { description: 'Review failed' }, { description: refused.description + '.' },
    { description: 'Review skipped: service error' },
  ]) {
    const result = evaluate({ ...sizeScope, statuses: withDevin({ ...refused, ...patch }) });
    assert.equal(result.state, 'failure', JSON.stringify(patch));
    assert.equal(result.evidence.devinSizeSkippedStatusId, null);
  }
  for (const conflict of [refused, { ...refused, id: 2 }, { ...refused, id: 3, state: 'success' },
    { ...refused, id: 4, state: 'pending' }, { ...analyzing, state: 'failure' }, { ...analyzing, state: 'error' }]) {
    for (const rows of [[refused, conflict], [conflict, refused]]) {
      assert.equal(evaluate({ ...sizeScope, statuses: withDevin(...rows) }).state, 'failure');
    }
  }
  assert.equal(evaluate({ ...sizeScope, statuses: withDevin(refused, { ...analyzing, created_at: T2, updated_at: T2 }) }).state, 'pending');
});

test('#9993 size refusal never clears a required signal, actual review, or unrelated CI failure', () => {
  const input = { ...sizeScope, statuses: withDevin(refused) };
  for (const patch of [
    { requiredStatusContexts: [...REQUIRED_STATUS_CONTEXTS, 'Devin Review'] },
    { unresolvedReviewThreads: 1 },
    { reviews: [{ user: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', submitted_at: T1 }] },
    { reviews: [{ user: refused.creator, state: 'COMMENTED', commit_id: HEAD }] },
    { statuses: withDevin(refused, status('Other', 'failure')) },
    { checkRuns: [...greenChecks(), check('Devin Review', { conclusion: 'failure' })] },
    { checkRuns: [check('fast', { conclusion: 'skipped' }), check(REQUIRED_CHECK_RUN_NAMES[1])] },
  ]) assert.equal(evaluate({ ...input, ...patch }).state, 'failure');
  assert.equal(evaluate({ ...input, statuses: [refused] }).state, 'pending');
});

test('#9993 controller binds the refusal to one open PR and reconfirms the status ID', async () => {
  const pr = { ...openPr(), number: 9993 };
  const context = { ...ctx('pull_request_review', { pull_request: pr }), repo: { owner: sizeScope.owner, repo: sizeScope.repo } };
  const start = withDevin(analyzing, refused);
  const changed = withDevin({ ...refused, id: refused.id + 1 });
  const failed = withDevin({ ...refused, description: 'Review failed' });
  for (const [seq, shared, expected, reads] of [
    [[start], false, 'success', 2], [[start, failed], false, 'failure', 2],
    [[start, changed], false, 'success', 3], [[start, changed, start, changed], false, 'pending', 4],
    [[start], true, 'failure', 2],
  ]) {
    const fake = fakeGithub({ pr, statusesSeq: seq, checksSeq: [greenChecks()] });
    const paginate = fake.github.paginate;
    let lookups = 0;
    fake.github.paginate = async (method, params) => {
      if (method === fake.github.rest.pulls.list && ++lookups === 2 && shared) return [pr, openPr()];
      return paginate(method, params);
    };
    await runFinalHeadAdmissionController({ github: fake.github, context, core: quietCore });
    assert.equal(fake.calls.statuses, reads);
    assert.deepEqual(fake.published.map(row => row.state), [expected]);
    if (expected === 'success') assert.match(fake.published[0].description, /Devin review NOT RUN/);
  }
});

test('octokit paginate normalisation: the retired map-function form yields [] (bug reproduction)', async () => {
  // @octokit/plugin-paginate-rest replaces response.data with the namespaced
  // array before calling the map function, so `.data.check_runs` is undefined.
  const normalisedResponse = { data: Object.assign([check('fast', { conclusion: 'failure' })], { total_count: 1 }) };
  const retiredMap = (response) => response.data.check_runs ?? [];
  assert.deepEqual(retiredMap(normalisedResponse), []);
  const { github } = fakeGithub({ pr: openPr(), statusesSeq: [[]], checksSeq: [[check('fast', { conclusion: 'failure' })]] });
  const runs = await listAllCheckRuns(github, { owner: 'o', repo: 'r', ref: HEAD });
  assert.equal(runs.length, 1);
});

test('listAllCheckRuns reads every page and proves completeness', async () => {
  const many = Array.from({ length: 230 }, (_, index) => check(`job-${index}`, { suite: 5 }));
  const { github } = fakeGithub({ pr: openPr(), statusesSeq: [[]], checksSeq: [many] });
  assert.equal((await listAllCheckRuns(github, { owner: 'o', repo: 'r', ref: HEAD })).length, 230);
});

test('listAllCheckRuns fails closed on short, changing, or id-less pages', async () => {
  const shortGithub = { rest: { checks: { listForRef: async ({ page }) => ({ data: { total_count: 150, check_runs: page === 1 ? Array.from({ length: 100 }, () => check('x')) : [] } }) } } };
  await assert.rejects(listAllCheckRuns(shortGithub, { owner: 'o', repo: 'r', ref: HEAD }), /incomplete/);
  let calls = 0;
  const changing = { rest: { checks: { listForRef: async () => ({ data: { total_count: ++calls === 1 ? 150 : 151, check_runs: Array.from({ length: 100 }, () => check('x')) } }) } } };
  await assert.rejects(listAllCheckRuns(changing, { owner: 'o', repo: 'r', ref: HEAD }), /changed-while-reading/);
  const idless = { rest: { checks: { listForRef: async () => ({ data: { total_count: 1, check_runs: [{ name: 'x', status: 'completed', conclusion: 'success' }] } }) } } };
  await assert.rejects(listAllCheckRuns(idless, { owner: 'o', repo: 'r', ref: HEAD }), /without-id/);
  const malformed = { rest: { checks: { listForRef: async () => ({ data: [check('x')] }) } } };
  await assert.rejects(listAllCheckRuns(malformed, { owner: 'o', repo: 'r', ref: HEAD }), /malformed/);
});

test('controller publishes success only after a stable confirming read', async () => {
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
  await runTestController({ github: fake.github, context: ctx('workflow_dispatch'), core: quietCore, dispatchPrNumber: '42' });
  assert.equal(fake.published.length, 1);
  assert.equal(fake.published[0].state, 'success');
  assert.equal(fake.published[0].context, FINAL_HEAD_ADMISSION_CONTEXT);
  assert.ok(fake.calls.checks >= 2, 'success requires a second independent read');
});

test('controller falls back to independent suites on optional lineage API failure only', async () => {
  for (const [status, conclusion, expected] of [['completed', 'success', 'success'], ['completed', 'failure', 'failure'], ['queued', null, 'pending']]) {
    const checks = [exactCheck('fast', { id: 1, suite: 1 }),
      exactCheck('fast', { id: 2, suite: 2, status, conclusion }),
      check('Run C++20 native unit tests', { suite: 11 })];
    checks[0].details_url = 'https://github.com/o/r/actions/runs/101/job/1';
    checks[1].details_url = 'https://github.com/o/r/actions/runs/102/job/2';
    const fake = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: [checks] });
    let lookups = 0;
    fake.github.rest.actions = { getWorkflowRun: async ({ run_id }) => {
      lookups += 1;
      if (run_id === 102) throw new Error('transient Actions API error');
      return { data: lineageRun(1, 101) };
    } };
    await runTestController({ github: fake.github, context: ctx('workflow_dispatch'), core: quietCore, dispatchPrNumber: '42' });
    assert.deepEqual(fake.published.map(item => item.state), [expected]);
    assert.ok(lookups >= 2, 'optional provenance lookup actually attempted');
    if (expected === 'success') assert.ok(fake.calls.checks >= 2, 'success still requires confirmation');
  }
});

test('a failure that lands between snapshot and publication is published, not the stale success', async () => {
  const green = greenChecks();
  const fake = fakeGithub({
    pr: openPr(),
    statusesSeq: [greenStatuses()],
    checksSeq: [green, [...green, check('registry pr-fast (1/4)', { suite: 41, conclusion: 'failure', at: T1 })]],
  });
  await runTestController({ github: fake.github, context: ctx('workflow_dispatch'), core: quietCore, dispatchPrNumber: '42' });
  assert.deepEqual(fake.published.map((item) => item.state), ['failure']);
});

test('evidence that keeps changing never yields success', async () => {
  const seq = [0, 1, 2, 3, 4].map((index) => [...greenChecks(), check('other', { suite: 50, at: `2026-12-04T00:0${index}:00Z` })]);
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: seq });
  await runTestController({ github: fake.github, context: ctx('workflow_dispatch'), core: quietCore, dispatchPrNumber: '42' });
  assert.deepEqual(fake.published.map((item) => item.state), ['pending']);
});

test('API read failure publishes pending (no stale success left standing) and fails the run', async () => {
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: [greenChecks()], failChecks: true });
  await assert.rejects(
    runTestController({ github: fake.github, context: ctx('workflow_dispatch'), core: quietCore, dispatchPrNumber: '42' }),
    /Server Error/,
  );
  assert.deepEqual(fake.published.map((item) => item.state), ['pending']);
});

test('stale event head and moved PR never publish', async () => {
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
  await runTestController({
    github: fake.github,
    context: ctx('workflow_run', { workflow_run: { head_sha: OTHER, pull_requests: [{ number: 42 }] } }),
    core: quietCore,
  });
  assert.equal(fake.published.length, 0);
});

test('non-default-base PR is ignored', async () => {
  const pr = { ...openPr(), base: { ref: 'release' } };
  const fake = fakeGithub({ pr, statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
  await runTestController({ github: fake.github, context: ctx('workflow_dispatch'), core: quietCore, dispatchPrNumber: '42' });
  assert.equal(fake.published.length, 0);
});

test('sweep rechecks reviews even when admission is newer than all CI evidence', async () => {
  const fresh = fakeGithub({
    pr: openPr(),
    statusesSeq: [[...greenStatuses(), status(FINAL_HEAD_ADMISSION_CONTEXT, 'success', T2, 'github-actions[bot]')]],
    checksSeq: [greenChecks()],
  });
  await runTestController({ github: fresh.github, context: ctx('schedule'), core: quietCore });
  assert.ok(fresh.calls.listReviews >= 2);
  assert.ok(fresh.published.every((item) => item.state === 'success'));

  const missing = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
  await runTestController({ github: missing.github, context: ctx('schedule'), core: quietCore });
  assert.ok(missing.calls.listReviews >= 2);
  assert.deepEqual(missing.published.map((item) => item.state), ['success']);
});

test('sweep re-evaluates when evidence moved after the published admission, and when it is pending or foreign', () => {
  const admitted = status(FINAL_HEAD_ADMISSION_CONTEXT, 'success', T0, 'github-actions[bot]');
  assert.equal(sweepNeedsEvaluation({ statuses: [admitted], checkRuns: [check('fast', { at: T2 })] }), true);
  assert.equal(sweepNeedsEvaluation({ statuses: [{ ...admitted, state: 'pending', updated_at: T2 }], checkRuns: [] }), true);
  assert.equal(sweepNeedsEvaluation({ statuses: [{ ...admitted, updated_at: T2, creator: { login: 'someone' } }], checkRuns: [] }), true);
  assert.equal(sweepNeedsEvaluation({ statuses: [{ ...admitted, updated_at: T2 }], checkRuns: [check('fast', { at: T0 })] }), false);
});

test('all admission writers share the exact-head lock and status events remain live', () => {
  const sweep = fs.readFileSync(new URL('../../.github/workflows/final-head-admission.yml', import.meta.url), 'utf8');
  const events = fs.readFileSync(new URL('../../.github/workflows/final-head-admission-events.yml', import.meta.url), 'utf8');
  const workflow = events + '\n' + sweep;
  assert.doesNotMatch(events, /^  (plan|sweep):/m);
  assert.doesNotMatch(sweep, /^  (status|workflow_run|admission):/m);
  assert.match(events, /^      - Decompiler Quality \(G-RECOMPILE\)$/m);
  assert.doesNotMatch(events, /run_attempt > 1/);
  assert.match(events, /^  actions: read$/m);
  assert.match(sweep, /^      actions: read$/m);
  assert.doesNotMatch(workflow, /^\s*pull_request_target:/m, 'pull_request_target is rejected by GitHub here (startup_failure)');
  for (const trigger of ['status:', 'workflow_run:', 'pull_request_review:', 'pull_request_review_comment:', 'schedule:', 'workflow_dispatch:']) {
    assert.match(workflow, new RegExp(`^  ${trigger}`, 'm'), `missing trigger ${trigger}`);
  }
  assert.match(workflow, /github\.event\.context != 'hex\/final-head-admission'/);
  assert.match(workflow, /cron: '13,43 \* \* \* \*'/);
  // GitHub workflow reruns still invalidate previous admission immediately.
  assert.match(workflow, /types: \[in_progress, completed\]/);
  assert.doesNotMatch(workflow, /github\.event\.state/);
  for (const name of ['PR fast gate', 'PR metadata validation', 'C\\+\\+ Native Tests', 'Test registry', 'Pinned CI Toolchain Image']) {
    assert.match(workflow, new RegExp(`^      - ${name.replace(/[\\+]/g, '\\$&')}$`, 'm'));
  }
  assert.doesNotMatch(workflow, /^      - C\+\+ Native Tests$/m, 'unescaped + in workflow_run filter triggers startup_failure');
  assert.match(workflow, /group: final-head-admission-\$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.event\.workflow_run\.head_sha \|\| github\.event\.sha \}\}/);
  assert.match(workflow, /group: final-head-admission-\$\{\{ matrix\.target\.sha \}\}/);
  assert.equal((workflow.match(/cancel-in-progress: false/g) ?? []).length, 2);
  assert.match(workflow, /name: Final head admission \/ read-only planner/);
});

// CI-ADMISSION-MAIN-NOISE: the trigger filter drops default-branch noise. Each
// dropped event must be one that could not have revoked a published success.
test('default-branch events are dropped at the trigger without skipping any PR revocation', () => {
  const events = fs.readFileSync(new URL('../../.github/workflows/final-head-admission-events.yml', import.meta.url), 'utf8');
  const trigger = events.slice(events.indexOf('  workflow_run:'), events.indexOf('\npermissions:'));
  assert.match(trigger, /^    branches-ignore: \[main\]$/m);
  assert.match(trigger, /^    types: \[in_progress, completed\]$/m, 'first attempts can start after a success too');
  const condition = events.slice(events.indexOf('    if: >-'), events.indexOf('    concurrency:'));
  const statusClause = condition.slice(condition.indexOf("event_name == 'status'"), condition.indexOf("|| github.event_name == 'pull_request_review'"));
  assert.match(statusClause, /&& !contains\(github\.event\.branches\.\*\.name, github\.event\.repository\.default_branch\)\)/);
  assert.doesNotMatch(condition, /pending/, 'pending statuses must still revoke an earlier success');
});

test('a head branch named like the default branch is never admitted', async () => {
  // workflow_run events of a fork PR from its own `main` are ignored by the
  // trigger filter, so a published success could not be revoked live.
  const forkMain = openPr();
  forkMain.head = { ...forkMain.head, ref: 'main' };
  const previous = status(FINAL_HEAD_ADMISSION_CONTEXT, 'success', T2, 'github-actions[bot]');
  for (const statuses of [greenStatuses(), [...greenStatuses(), previous]]) {
    const fake = fakeGithub({ pr: forkMain, statusesSeq: [statuses], checksSeq: [greenChecks()] });
    await runTestController({ github: fake.github, context: ctx('schedule'), core: quietCore });
    assert.deepEqual(fake.published.map((item) => item.state), ['pending']);
  }
  const named = openPr();
  named.head = { ...named.head, ref: 'feature/main' };
  const fake = fakeGithub({ pr: named, statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
  await runTestController({ github: fake.github, context: ctx('schedule'), core: quietCore });
  assert.deepEqual(fake.published.map((item) => item.state), ['success']);
});

test('review blocker arriving during confirmation prevents stale admission success', async () => {
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: [greenChecks()],
    reviewsSeq: [[], [{ id: 1, state: 'CHANGES_REQUESTED', user: {login: 'reviewer'}, submitted_at: T1, commit_id: HEAD }]] });
  await runTestController({ github: fake.github, context: ctx('workflow_dispatch'), core: quietCore, dispatchPrNumber: '42' });
  assert.deepEqual(fake.published.map((item) => item.state), ['failure']);
});
test('fresh CI does not hide reopened review threads during a sweep', async () => {
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [[...greenStatuses(), status(FINAL_HEAD_ADMISSION_CONTEXT, 'success', T2, 'github-actions[bot]')]], checksSeq: [greenChecks()], threads: 1 });
  await runTestController({ github: fake.github, context: ctx('schedule'), core: quietCore });
  assert.deepEqual(fake.published.map((item) => item.state), ['failure']);
});

for (const eventName of ['workflow_run', 'workflow_dispatch']) {
  test(`unchanged blocked admission: ${eventName}`, async () => {
    const reason = 'CI status failed: ' + REQUIRED_STATUS_CONTEXTS[0];
    const rejected = { ...status(FINAL_HEAD_ADMISSION_CONTEXT, 'failure', T2, 'github-actions[bot]'), description: reason };
    const fake = fakeGithub({ pr: openPr(), statusesSeq: [[...greenStatuses(), status(REQUIRED_STATUS_CONTEXTS[0], 'failure', T1), rejected]], checksSeq: [greenChecks()] });
    const failures = [], warnings = [];
    const core = { ...quietCore, setFailed: (message) => failures.push(message), warning: (message) => warnings.push(message) };
    const payload = eventName === 'workflow_run' ? { workflow_run: { head_sha: HEAD, pull_requests: [{ number: 42 }] } } : {};
    const outcome = await runTestController({ github: fake.github, context: ctx(eventName, payload), core, dispatchPrNumber: eventName === 'workflow_dispatch' ? '42' : '' });
    assert.equal(outcome.outcome, 'unchanged');
    assert.equal(outcome.result.state, 'failure');
    assert.equal(fake.published.length, 0);
    assert.equal(failures.length, 1);
    assert.equal(warnings.length, 0);
  });
}
test('a newly blocked automatic evaluation still publishes red and fails', async () => {
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [[...greenStatuses(), status(REQUIRED_STATUS_CONTEXTS[0], 'failure', T1), status(FINAL_HEAD_ADMISSION_CONTEXT, 'success', T0, 'github-actions[bot]')]], checksSeq: [greenChecks()] });
  const failures = [];
  const outcome = await runTestController({ github: fake.github, context: ctx('workflow_run', { workflow_run: { head_sha: HEAD, pull_requests: [{ number: 42 }] } }), core: { ...quietCore, setFailed: (message) => failures.push(message) } });
  assert.equal(outcome.outcome, 'published');
  assert.deepEqual(fake.published.map((item) => item.state), ['failure']);
  assert.equal(failures.length, 1);
});
test('an automatic pending rerun revokes previously green admission', async () => {
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [[...greenStatuses(), status(REQUIRED_STATUS_CONTEXTS[0], 'pending', T1), status(FINAL_HEAD_ADMISSION_CONTEXT, 'success', T0, 'github-actions[bot]')]], checksSeq: [greenChecks()] });
  const outcome = await runTestController({ github: fake.github, context: ctx('workflow_run', { workflow_run: { head_sha: HEAD, pull_requests: [{ number: 42 }] } }), core: quietCore });
  assert.equal(outcome.result.state, 'pending');
  assert.deepEqual(fake.published.map((item) => item.state), ['pending']);
});

// A single sweep must reconcile the newest evidence even when CircleCI is the
// only source that changed. No GitHub workflow event is needed to test this.
for (const state of ['pending', 'failure', 'success']) {
  test(`batched CircleCI-only transition to ${state} is reconciled by sweep`, async () => {
    const previous = state === 'success' ? 'failure' : 'success';
    const previousAdmission = { ...status(FINAL_HEAD_ADMISSION_CONTEXT, previous, T0, 'github-actions[bot]'), description: 'previous verdict' };
    const statuses = [...greenStatuses(), status(REQUIRED_STATUS_CONTEXTS[0], state, T1), previousAdmission];
    const fake = fakeGithub({ pr: openPr(), statusesSeq: [statuses], checksSeq: [greenChecks()] });
    await runTestController({ github: fake.github, context: ctx('schedule'), core: quietCore });
    assert.deepEqual(fake.published.map((item) => item.state), [state]);
    assert.equal(fake.published[0].sha, HEAD);
  });
}
test('one shared sweep reconciles multiple PRs independently', async () => {
  const first = openPr(), second = { ...openPr(OTHER), number: 43 };
  const a = fakeGithub({ pr: first, statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
  const b = fakeGithub({ pr: second, statusesSeq: [[...greenStatuses(), status(REQUIRED_STATUS_CONTEXTS[0], 'failure', T1)]], checksSeq: [greenChecks()] });
  const github = a.github;
  const getA = github.rest.pulls.get, pageA = github.paginate, checksA = github.rest.checks.listForRef, publishA = github.rest.repos.createCommitStatus;
  github.rest.pulls.get = (args) => args.pull_number === second.number ? b.github.rest.pulls.get(args) : getA(args);
  github.paginate = (method, args) => {
    if (method === github.rest.pulls.list) return [first, second];
    if (method === github.rest.repos.listCommitStatusesForRef && args.ref === OTHER) return b.github.paginate(b.github.rest.repos.listCommitStatusesForRef, args);
    return pageA(method, args);
  };
  github.rest.checks.listForRef = (args) => args.ref === OTHER ? b.github.rest.checks.listForRef(args) : checksA(args);
  github.rest.repos.createCommitStatus = (args) => args.sha === OTHER ? b.github.rest.repos.createCommitStatus(args) : publishA(args);
  const result = await runTestController({ github, context: ctx('schedule'), core: quietCore });
  assert.equal(result.outcomes.published, 2);
  assert.deepEqual(a.published.map((item) => [item.sha, item.state]), [[HEAD, 'success']]);
  assert.deepEqual(b.published.map((item) => [item.sha, item.state]), [[OTHER, 'failure']]);
});

test('CircleCI-only status events revoke a previous success without a scheduled sweep', async () => {
  for (const state of ['pending', 'failure', 'success']) {
    const previous = state === 'success' ? 'failure' : 'success';
    const fake = fakeGithub({ pr: openPr(), statusesSeq: [[...greenStatuses(),
      status(REQUIRED_STATUS_CONTEXTS[0], state, T1),
      status(FINAL_HEAD_ADMISSION_CONTEXT, previous, T0, 'github-actions[bot]')]], checksSeq: [greenChecks()] });
    await runFinalHeadAdmissionController({ github: fake.github, context: ctx('status', { sha: HEAD, context: REQUIRED_STATUS_CONTEXTS[0], state }), core: quietCore });
    assert.deepEqual(fake.published.map(item => item.state), [state]);
  }
});
test('planner cannot publish, and a moved planned head cannot write under the wrong lock', async () => {
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
  const targets = await planFinalHeadAdmissionTargets({ github: fake.github, context: ctx('schedule'), core: quietCore });
  assert.deepEqual(targets, [{ number: 42, sha: HEAD }]);
  assert.deepEqual(fake.published, []);
  await runFinalHeadAdmissionController({ github: fake.github, context: ctx('schedule'), core: quietCore, dispatchPrNumber: '42', targetHead: OTHER });
  assert.deepEqual(fake.published, []);
});
test('planner omits unchanged authoritative verdicts and manual dispatch always rechecks', async () => {
  const admitted = { ...status(FINAL_HEAD_ADMISSION_CONTEXT, 'success', T2, 'github-actions[bot]'), description: 'Required CI and review gates are clear' };
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [[...greenStatuses(), admitted]], checksSeq: [greenChecks()] });
  assert.deepEqual(await planFinalHeadAdmissionTargets({ github: fake.github, context: ctx('schedule'), core: quietCore }), []);
  assert.deepEqual(await planFinalHeadAdmissionTargets({ github: fake.github, context: ctx('workflow_dispatch'), core: quietCore, dispatchPrNumber: '42' }), [{ number: 42, sha: HEAD }]);
  assert.deepEqual(fake.published, []);
});

test('repeated evidence outages do not emit duplicate pending status events', async () => {
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: [greenChecks()], failChecks: true });
  const args = { github: fake.github, context: ctx('status', { sha: HEAD, context: REQUIRED_STATUS_CONTEXTS[0] }), core: quietCore };
  await assert.rejects(runFinalHeadAdmissionController(args), /Server Error/);
  await assert.rejects(runFinalHeadAdmissionController(args), /Server Error/);
  assert.deepEqual(fake.published.map(item => item.state), ['pending']);
});
test('evidence outage attempts pending publication if the status API also fails', async () => {
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
  const paginate = fake.github.paginate;
  fake.github.paginate = (method, args) => {
    if (method === fake.github.rest.repos.listCommitStatusesForRef) throw new Error('status API unavailable');
    return paginate(method, args);
  };
  await assert.rejects(runFinalHeadAdmissionController({ github: fake.github,
    context: ctx('status', { sha: HEAD, context: REQUIRED_STATUS_CONTEXTS[0] }), core: quietCore }), /status API unavailable/);
  assert.deepEqual(fake.published.map(item => item.state), ['pending']);
});
test('review thread pagination reads later blockers and rejects stalled or malformed pages', async () => {
  for (const mode of ['blocked', 'stalled', 'malformed']) {
    const fake = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
    fake.github.graphql = async (query, { cursor }) => ({ repository: { pullRequest: { reviewThreads:
      mode === 'malformed' ? { nodes: [{ isResolved: true }] } :
      !cursor || mode === 'stalled' ? { nodes: [{ isResolved: true }], pageInfo: { hasNextPage: true, endCursor: 'page2' } } :
      { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: false } }
    } } });
    const args = { github: fake.github, context: ctx('status', { sha: HEAD, context: REQUIRED_STATUS_CONTEXTS[0] }), core: quietCore };
    if (mode === 'blocked') {
      await runFinalHeadAdmissionController(args);
      assert.deepEqual(fake.published.map(item => item.state), ['failure']);
    } else {
      await assert.rejects(runFinalHeadAdmissionController(args), /review-threads/);
      assert.deepEqual(fake.published.map(item => item.state), ['pending']);
    }
  }
});


test('scheduled planner and writer both losing PR detail revoke the previous green on the locked SHA', async () => {
  const admitted = { ...status(FINAL_HEAD_ADMISSION_CONTEXT, 'success', T0, 'github-actions[bot]'), description: 'Required CI and review gates are clear' };
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [[...greenStatuses(), admitted]], checksSeq: [greenChecks()] });
  fake.github.rest.pulls.get = async () => { throw new Error('PR detail unavailable'); };
  const args = { github: fake.github, context: ctx('schedule'), core: quietCore };
  const targets = await planFinalHeadAdmissionTargets(args);
  assert.deepEqual(targets, [{ number: 42, sha: HEAD }]);
  assert.deepEqual(fake.published, []);
  const writer = { ...args, dispatchPrNumber: '42', targetHead: HEAD };
  await assert.rejects(runFinalHeadAdmissionController(writer), /PR detail unavailable/);
  await assert.rejects(runFinalHeadAdmissionController(writer), /PR detail unavailable/);
  assert.deepEqual(fake.published.map(item => [item.sha, item.state]), [[HEAD, 'pending']]);
});

test('manual planning recovers the exact SHA from the open list during a detail outage', async () => {
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
  fake.github.rest.pulls.get = async () => { throw new Error('PR detail unavailable'); };
  const args = { github: fake.github, context: ctx('workflow_dispatch'), core: quietCore, dispatchPrNumber: '42' };
  assert.deepEqual(await planFinalHeadAdmissionTargets(args), [{ number: 42, sha: HEAD }]);
  assert.deepEqual(fake.published, []);
  await assert.rejects(runFinalHeadAdmissionController({ ...args, targetHead: HEAD }), /PR detail unavailable/);
  assert.deepEqual(fake.published.map(item => [item.sha, item.state]), [[HEAD, 'pending']]);
  await assert.rejects(planFinalHeadAdmissionTargets({ ...args, dispatchPrNumber: '43' }), /PR detail unavailable/);
});

test('initial detail outage in a workflow or review event revokes only its bound event SHA', async () => {
  for (const [event, payload] of [
    ['workflow_run', { workflow_run: { head_sha: HEAD, pull_requests: [{ number: 42 }] } }],
    ['pull_request_review', { pull_request: { number: 42, head: { sha: HEAD } } }],
    ['pull_request_review_comment', { pull_request: { number: 42, head: { sha: HEAD } } }],
  ]) {
    const fake = fakeGithub({ pr: openPr(OTHER), statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
    fake.github.rest.pulls.get = async () => { throw new Error('PR detail unavailable'); };
    await assert.rejects(runFinalHeadAdmissionController({ github: fake.github, context: ctx(event, payload), core: quietCore }), /PR detail unavailable/);
    assert.deepEqual(fake.published.map(item => [item.sha, item.state]), [[HEAD, 'pending']]);
  }
});

test('a successful initial detail read of a moved, closed or retargeted PR never revokes a status', async () => {
  for (const pr of [openPr(OTHER), { ...openPr(), state: 'closed' }, { ...openPr(), base: { ref: 'release' } }]) {
    const fake = fakeGithub({ pr, statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
    await runFinalHeadAdmissionController({ github: fake.github, context: ctx('schedule'), core: quietCore, dispatchPrNumber: '42', targetHead: HEAD });
    assert.deepEqual(fake.published, []);
  }
});

test('malformed PR detail fails closed on the locked SHA; absent event SHA does not guess', async () => {
  const fake = fakeGithub({ pr: openPr(), statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
  fake.github.rest.pulls.get = async () => ({ data: null });
  await assert.rejects(runFinalHeadAdmissionController({ github: fake.github, context: ctx('schedule'), core: quietCore, dispatchPrNumber: '42', targetHead: HEAD }), /pr-detail-malformed/);
  assert.deepEqual(fake.published.map(item => [item.sha, item.state]), [[HEAD, 'pending']]);
  await assert.rejects(runFinalHeadAdmissionController({ github: fake.github, context: ctx('workflow_run', { workflow_run: { pull_requests: [{ number: 42 }] } }), core: quietCore }), /pr-detail-malformed/);
  assert.equal(fake.published.length, 1);
});

function extractStepRunScript(yamlText, stepName) {
  const marker = `- name: ${stepName}\n`;
  const stepAt = yamlText.indexOf(marker);
  assert.notEqual(stepAt, -1, `missing workflow step: ${stepName}`);
  const runAt = yamlText.indexOf('\n        run: |\n', stepAt);
  assert.notEqual(runAt, -1, `missing multiline run block for step: ${stepName}`);
  const lines = yamlText.slice(runAt + '\n        run: |\n'.length).split('\n');
  const body = [];
  for (const line of lines) {
    if (line.trim() === '') {
      body.push('');
      continue;
    }
    if (!line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
}

function makeFakeGhDir(tmpDir, { refSha, prHeadSha, admissionWorkflowText }) {
  const binDir = path.join(tmpDir, 'bin');
  const logFile = path.join(tmpDir, 'gh-calls.jsonl');
  fs.mkdirSync(binDir, { recursive: true });
  const fixturePath = path.join(tmpDir, 'gh-fixture.json');
  fs.writeFileSync(fixturePath, JSON.stringify({ refSha, prHeadSha, admissionWorkflowText }), 'utf8');
  const ghPath = path.join(binDir, 'gh');
  fs.writeFileSync(ghPath, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const fixture = JSON.parse(fs.readFileSync(${JSON.stringify(fixturePath)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
const url = args.find((arg) => arg.startsWith('repos/')) || '';
if (url.includes('/git/ref/heads/')) {
  process.stdout.write(fixture.refSha + '\\n');
  process.exit(0);
}
if (url.includes('/pulls/')) {
  process.stdout.write(fixture.prHeadSha + '\\n');
  process.exit(0);
}
if (url.includes('/contents/.github/workflows/final-head-admission.yml')) {
  process.stdout.write(fixture.admissionWorkflowText);
  process.exit(0);
}
if (url.endsWith('/dispatches')) {
  process.exit(0);
}
process.stderr.write('unexpected gh args: ' + JSON.stringify(args) + '\\n');
process.exit(2);
`, { mode: 0o755 });
  return { binDir, logFile };
}

function readGhCalls(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('planner pins dispatchHeadSha and ignores moved PRs while failing closed on malformed input', async () => {
  const fake = fakeGithub({ pr: openPr(HEAD), statusesSeq: [greenStatuses()], checksSeq: [greenChecks()] });
  const baseArgs = { github: fake.github, context: ctx('workflow_dispatch'), core: quietCore };
  assert.deepEqual(
    await planFinalHeadAdmissionTargets({ ...baseArgs, dispatchPrNumber: '42', dispatchHeadSha: HEAD.toUpperCase() }),
    [{ number: 42, sha: HEAD }],
  );
  assert.deepEqual(
    await planFinalHeadAdmissionTargets({ ...baseArgs, dispatchPrNumber: '42', dispatchHeadSha: OTHER }),
    [],
  );
  await assert.rejects(
    planFinalHeadAdmissionTargets({ ...baseArgs, dispatchPrNumber: '42', dispatchHeadSha: 'not-a-sha' }),
    /invalid admission head sha/,
  );
  await assert.rejects(
    planFinalHeadAdmissionTargets({ ...baseArgs, dispatchHeadSha: HEAD }),
    /admission head sha requires PR number/,
  );
  assert.deepEqual(fake.published, []);
});

test('cross-binary-dispatch sends pr_number only when target branch workflow declares it and fails closed on head move', () => {
  const fastGate = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  const currentAccuracy = fs.readFileSync(new URL('../../.github/workflows/cross-binary-accuracy.yml', import.meta.url), 'utf8');
  const script = extractStepRunScript(fastGate, 'Dispatch Cross-binary accuracy at exact PR head');
  const legacyAccuracy = [
    'name: Cross-binary accuracy',
    'on:',
    '  workflow_dispatch:',
    '    inputs:',
    '      pr_exact_head:',
    "        description: 'Set only by the exact-head PR dispatcher'",
    '        type: boolean',
    '      # pr_number: commented-out decoy',
    '  push:',
    '    branches: [main]',
    'jobs:',
    '  demo:',
    '    env:',
    '      pr_number: "99"',
    '',
  ].join('\n');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-dispatch-compat-'));
  try {
    for (const [label, workflowBody, actualSha, expectStatus, expectPrNumber] of [
      ['new-workflow', currentAccuracy, HEAD, 0, true],
      ['legacy-workflow', legacyAccuracy, HEAD, 0, false],
      ['moved-head', currentAccuracy, OTHER, 1, false],
    ]) {
      const workDir = path.join(tmpRoot, label);
      fs.mkdirSync(path.join(workDir, '.github', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(workDir, '.github', 'workflows', 'cross-binary-accuracy.yml'), workflowBody, 'utf8');
      const { binDir, logFile } = makeFakeGhDir(workDir, { refSha: actualSha, prHeadSha: HEAD, admissionWorkflowText: '' });
      const res = spawnSync('bash', ['--norc', '--noprofile', '-c', script], {
        cwd: workDir,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          BASH_ENV: '',
          GITHUB_REPOSITORY: 'rhgrive3/hex-ida',
          HEAD_REF: 'feature/compat-check',
          HEAD_SHA: HEAD,
          PR_NUMBER: '42',
        },
      });
      assert.equal(res.status, expectStatus, `${label}: ${res.stderr}`);
      const calls = readGhCalls(logFile);
      assert.ok(calls.some((args) => args.includes('repos/rhgrive3/hex-ida/git/ref/heads/feature/compat-check')), `${label}: must verify ref SHA`);
      const dispatch = calls.find((args) => args.includes('repos/rhgrive3/hex-ida/actions/workflows/cross-binary-accuracy.yml/dispatches'));
      if (expectStatus !== 0) {
        assert.equal(dispatch, undefined, `${label}: moved head must not dispatch`);
        continue;
      }
      assert.ok(dispatch, `${label}: expected accuracy dispatch call`);
      assert.ok(dispatch.includes('ref=feature/compat-check'), `${label}: expected exact head ref`);
      assert.ok(dispatch.includes('inputs[pr_exact_head]=true'), `${label}: expected pr_exact_head=true`);
      assert.equal(dispatch.includes('inputs[pr_number]=42'), expectPrNumber, `${label}: unexpected pr_number presence in ${JSON.stringify(dispatch)} stderr=${res.stderr}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('PR exact-head accuracy runs reconcile admission on default branch with exact SHA pinning and fail-closed PR validation', () => {
  const accuracy = fs.readFileSync(new URL('../../.github/workflows/cross-binary-accuracy.yml', import.meta.url), 'utf8');
  const admission = fs.readFileSync(new URL('../../.github/workflows/final-head-admission.yml', import.meta.url), 'utf8');
  const notifyStart = accuracy.indexOf('\n  notify-final-head-admission:\n');
  assert.notEqual(notifyStart, -1, 'missing notify-final-head-admission job');
  const notify = accuracy.slice(notifyStart);
  assert.match(accuracy, /^      pr_number:\n/m);
  assert.match(admission, /^      head_sha:\n/m);
  assert.match(admission, /DISPATCH_HEAD_SHA:\s*\$\{\{\s*inputs\.head_sha \|\| ''\s*\}\}/);
  assert.match(notify, /name: Notify final-head admission/);
  assert.match(notify, /needs: \[plan, prepare, measure, accuracy, wo3-lobo\]/);
  assert.match(notify, /if: \$\{\{ always\(\) && github\.event_name == 'workflow_dispatch' && inputs\.pr_exact_head \}\}/);
  assert.match(notify, /actions: write/);
  assert.doesNotMatch(notify, /statuses:/);
  assert.doesNotMatch(notify, /actions\/checkout/);
  assert.match(notify, /DEFAULT_BRANCH:\s*\$\{\{\s*github\.event\.repository\.default_branch \|\| 'main'\s*\}\}/);
  assert.match(notify, /-f ref="\$DEFAULT_BRANCH"/);
  assert.match(notify, /actions\/workflows\/final-head-admission\.yml\/dispatches/);

  // Notify job itself matches isAdmissionCheck so an in-flight notification
  // cannot cause a false pending verdict during reconciliation.
  const runs = [...greenChecks(), check('Notify final-head admission', { suite: 99, status: 'in_progress' })];
  assert.equal(evaluate({ checkRuns: runs }).state, 'success');

  const script = extractStepRunScript(notify, 'Dispatch Final head admission on default branch');
  const legacyAdmission = admission.replace(/^      head_sha:[\s\S]*?(?=\npermissions:)/m, '');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-notify-admission-'));
  try {
    for (const [label, prNumber, prHeadSha, admissionYml, expectStatus, expectDispatch, expectHeadSha] of [
      ['new-default-branch', '42', HEAD, admission, 0, true, true],
      ['legacy-default-branch', '42', HEAD, legacyAdmission, 0, true, false],
      ['moved-pr-skips', '42', OTHER, admission, 0, false, false],
      ['missing-pr-fails-closed', '', HEAD, admission, 1, false, false],
      ['malformed-pr-fails-closed', 'abc', HEAD, admission, 1, false, false],
    ]) {
      const workDir = path.join(tmpRoot, label);
      fs.mkdirSync(workDir, { recursive: true });
      const { binDir, logFile } = makeFakeGhDir(workDir, {
        refSha: HEAD,
        prHeadSha,
        admissionWorkflowText: admissionYml,
      });
      const res = spawnSync('bash', ['--norc', '--noprofile', '-c', script], {
        cwd: workDir,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          BASH_ENV: '',
          GITHUB_REPOSITORY: 'rhgrive3/hex-ida',
          DEFAULT_BRANCH: 'main',
          PR_NUMBER: prNumber,
          TARGET_SHA: HEAD,
        },
      });
      assert.equal(res.status, expectStatus, `${label}: ${res.stderr}`);
      const calls = readGhCalls(logFile);
      const dispatch = calls.find((args) => args.includes('repos/rhgrive3/hex-ida/actions/workflows/final-head-admission.yml/dispatches'));
      if (!expectDispatch) {
        assert.equal(dispatch, undefined, `${label}: must not dispatch admission (${JSON.stringify(dispatch)})`);
        continue;
      }
      assert.ok(dispatch, `${label}: expected admission dispatch call`);
      assert.ok(dispatch.includes('ref=main'), `${label}: must dispatch trusted default branch ref`);
      assert.ok(dispatch.includes('inputs[pr_number]=42'), `${label}: must pass exact PR number`);
      assert.equal(dispatch.includes(`inputs[head_sha]=${HEAD}`), expectHeadSha, `${label}: unexpected head_sha input in ${JSON.stringify(dispatch)}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('accuracy requires a successful source check independently of mutable declarations', () => {
  const fastGate = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  const start = fastGate.indexOf('\n  cross-binary-dispatch:\n');
  assert.notEqual(start, -1, 'missing cross-binary-dispatch job');
  const dispatch = fastGate.slice(start);
  assert.match(dispatch, /needs: fast$/m);
  assert.match(
    dispatch,
    /if: \$\{\{ always\(\) && needs\.fast\.result == 'success' && github\.event_name == 'pull_request' && !github\.event\.pull_request\.draft && needs\.fast\.outputs\.accuracy != 'false' \}\}/,
  );
});

// REG-PR-METADATA-COST: the body edit on #10281 launched another 142s
// fast job. A metadata verdict must never replace a failed source check.
test('PR metadata rechecks WO-2 without replacing the exact-head fast verdict', () => {
  const text = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  const edits = fs.readFileSync(new URL('../../.github/workflows/pr-metadata.yml', import.meta.url), 'utf8');
  const fast = text.split('\n  fast:\n')[1].split('\n  registry-wasm:\n')[0];
  const [metadata, base] = edits.split('\n  metadata:\n')[1].split('      # Keep checking the base');
  // REG-PR-FAST-SUITE: #10283's edited event shadowed the successful
  // source suite. Separate triggers prevent even a skipped fast on edits.
  assert.match(text, /^    types: \[opened, synchronize, reopened, ready_for_review\]$/m);
  assert.match(fast, /^    name: fast$/m);
  assert.doesNotMatch(fast, /^    if:|PR_BODY|PR_TITLE|PR_LABELS|generated-output-policy\.mjs/m);
  assert.match(fast, /if: github\.event_name == 'workflow_dispatch'\n[^]*?run: node tools\/validation\/phase-order\.mjs --base "\$PR_BASE_SHA"/);
  assert.match(edits, /^    types: \[opened, synchronize, reopened, ready_for_review, labeled, unlabeled, edited\]$/m);
  assert.doesNotMatch(edits, /^    (?:paths|branches)|name: fast|run-registry|actions: write|cancel-in-progress: true/m);
  // REG-PR-EDIT-CHECKOUT: only one runner and one checkout per event.
  assert.deepEqual(edits.split('\njobs:\n')[1].match(/^  [\w-]+:$/gm), ['  metadata:']);
  assert.match(metadata, /PR_EDIT: \$\{\{ contains\(fromJSON\('\["labeled","unlabeled","edited"\]'\), github\.event\.action\) \}\}/);
  const checkouts = metadata.split('      - uses: actions/checkout@').slice(1);
  assert.equal(checkouts.length, 2);
  assert.match(checkouts[0], /if: env\.PR_EDIT != 'true'[\s\S]*sparse-checkout:/);
  assert.match(checkouts[1], /if: env\.PR_EDIT == 'true'[\s\S]*filter: blob:none/);
  for (const step of checkouts) {
    assert.match(step, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
    assert.match(step, /fetch-depth: 0/);
    assert.match(step, /persist-credentials: false/);
  }
  assert.equal(edits.split('uses: actions/setup-node@').length, 2);
  assert.match(base, /npm ci[^]*?!cancelled\(\) && env\.PR_EDIT == 'true' && steps\.setup\.outcome == 'success'/);
  assert.match(base, /WO-2 quality gates[^]*?!cancelled\(\) && steps\.dependencies\.outcome == 'success'/);
  for (const name of ['Syntax and source', 'Core identity', 'Final-head admission']) {
    const step = fast.split('      - name: ').find(s => s.startsWith(name));
    assert.ok(step, name);
    assert.doesNotMatch(step, /^        if:/m);
    assert.ok(!edits.includes('      - name: ' + name));
  }
  assert.match(metadata, /^    name: PR metadata$/m);
  assert.doesNotMatch(metadata, /^    (?:if|needs):/m);
  assert.doesNotMatch(metadata.split('      - name: Assert exact target SHA')[1], /^        if:/m);
  assert.match(metadata, /Assert exact target SHA/);
  assert.doesNotMatch(metadata, /npm ci|GH_TOKEN/);
  for (const file of ['docs/ledger/phases.json', 'tools/validation/phase-path-rules.json',
    'tools/validation/phase-order.mjs', 'tools/validation/generated-output-policy.mjs']) {
    assert.ok(metadata.includes('            /' + file + '\n'), file);
  }
  assert.match(metadata, /phase-order\.mjs --base "\$PR_BASE_SHA"/);
  assert.match(metadata, /generated-output-policy\.mjs --check-pr --base "\$PR_BASE_SHA"/);

  // REG-PR-METADATA-RECOVERY (#10281): correcting a bad phase declaration
  // must replace the original metadata failure, never a failed source check.
  const lineages = proven([lineageRun(1, 101), lineageRun(4, 201, 987), lineageRun(2, 202, 987)]);
  // Also cover checks emitted by the earlier two-job workflow.
  for (const [code, initial, edited, expected, baseResult = 'success'] of [
    ['failure', 'success', 'success', 'failure'],
    ['success', 'success', 'failure', 'failure'],
    ['success', 'success', 'success', 'success'],
    ['success', 'failure', 'success', 'success'],
    ['failure', 'failure', 'success', 'failure'],
    ['success', 'success', 'success', 'failure', 'failure'],
  ]) {
    const checkRuns = [
      exactCheck('fast', { suite: 1, conclusion: code }),
      exactCheck('PR metadata', { suite: 4, conclusion: initial }),
      check('Run C++20 native unit tests', { suite: 3 }),
    ];
    if (initial === 'failure') assert.equal(evaluate({ checkRuns, workflowLineages: lineages }).state, 'failure');
    checkRuns.push(exactCheck('PR base checks', { suite: 2, conclusion: baseResult }),
      exactCheck('PR metadata', { suite: 2, conclusion: edited }));
    assert.equal(evaluate({ checkRuns, workflowLineages: lineages }).state, expected);
  }
});

// REG-CI-WO2-SELFTESTS (#10281): edits recheck the current PR data.
// Launching the same five test files again does not validate the new data.
test('metadata retains live WO-2 commands while source events own its unit suites', () => {
  const text = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  const source = text.split('\n  fast:\n')[1].split('\n  registry-wasm:\n')[0];
  const live = fs.readFileSync(new URL('../../.github/workflows/pr-metadata.yml', import.meta.url), 'utf8');
  const baseCommands = job => job.split('      - name: WO-2 quality gates (G-REGISTERED,')[1].split('        env:')[1]
    .split('      # REG-CI-WO2-SELFTESTS')[0].trim();
  assert.equal(baseCommands(live), baseCommands(source), 'source and edit base gates must stay identical');
  const steps = source.split('      - name: ');
  const gates = [source, live].map(job =>
    job.split('      - name: ').find(s => s.startsWith('WO-2 quality gates'))).join('\n');
  const suites = steps.find(s => s.startsWith('WO-2 unit contracts'));
  assert.ok(suites);
  assert.doesNotMatch(suites, /^        if:/m);
  assert.doesNotMatch(live, /node --test/);
  assert.doesNotMatch(suites, /GH_TOKEN|PR_BODY/);
  for (const suite of ['runtime-size-gate','wo2-gates','gen-facts','wo1-quality-gates','wo1-q-corpus-and-measure']) {
    const path = 'tests/validation/' + suite + '.test.mjs';
    assert.equal(suites.split(path).length, 2);
    assert.ok(!gates.split('\n').some(line => line.trimStart().startsWith('node --test ') && line.includes(path)));
  }
  assert.doesNotMatch(gates, /FAST_METADATA/);
  for (const name of ['phase-order','test-registry-check','runtime-size-gate','generated-output-policy',
    'assert-strength','prove-wo2-gates-fail-closed','ledger-evidence','silent-catch-owners','golden-rebaseline-gate']) {
    assert.ok(gates.includes('node tools/validation/' + name + '.mjs'), name);
  }
  assert.ok(gates.includes('node tools/docs/gen-facts.mjs --check'));
});

// REG-CI-DISPATCH-COST (#10281): an irrelevant change still checked out the
// entire repo on an actions:write runner. Only a proven negative can omit it.
test('accuracy dispatch uses a clean exact-head decision before scheduling the write job', () => {
  const gate = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  const fast = gate.split('\n  fast:\n')[1].split('\n  registry-wasm:\n')[0];
  assert.match(fast, /accuracy: \$\{\{ steps\.accuracy\.outputs\.relevant \}\}/);
  const decide = fast.indexOf('id: accuracy');
  assert.ok(decide > fast.indexOf('Assert exact target SHA') && decide < fast.indexOf('npm ci'));
  const command = fast.slice(decide, fast.indexOf('npm ci'));
  assert.ok(command.includes("github.event_name == 'pull_request'") && command.includes('!github.event.pull_request.draft'));
  assert.match(command, /BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(command, /HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  const dispatch = gate.split('\n  cross-binary-dispatch:\n')[1];
  const trigger = 'node scripts/accuracy-trigger-paths.mjs --base "$BASE_SHA" --head "$HEAD_SHA"';
  assert.ok(command.includes(trigger) && dispatch.includes(trigger));
  assert.match(dispatch, /^    if: .*needs\.fast\.outputs\.accuracy != 'false' /m);
  assert.match(dispatch, /if: steps\.relevant\.outputs\.relevant == 'true'/);
});
