// Fail-closed regressions for the final-head admission controller.
//
// Every case here models a way admission could publish a false success:
// check runs silently dropped by pagination, missing/skipped/neutral required
// checks, re-runs in progress, stale successes superseding newer failures,
// spoofed check providers, evidence that changes during evaluation, and API
// read failures. Each must end in `pending` or `failure`, never `success`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  FINAL_HEAD_ADMISSION_CONTEXT,
  GITHUB_ACTIONS_APP_ID,
  REQUIRED_CHECK_RUN_NAMES,
  REQUIRED_STATUS_CONTEXTS,
  evaluateFinalHeadAdmission,
  latestCheckRuns,
  listAllCheckRuns,
  listWorkflowRunsBySuite,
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
  const workflow = fs.readFileSync(new URL('../../.github/workflows/final-head-admission.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(workflow, /^\s*pull_request_target:/m, 'pull_request_target is rejected by GitHub here (startup_failure)');
  for (const trigger of ['status:', 'workflow_run:', 'pull_request_review:', 'pull_request_review_comment:', 'schedule:', 'workflow_dispatch:']) {
    assert.match(workflow, new RegExp(`^  ${trigger}`, 'm'), `missing trigger ${trigger}`);
  }
  assert.match(workflow, /github\.event\.context != 'hex\/final-head-admission'/);
  assert.match(workflow, /cron: '13,43 \* \* \* \*'/);
  // GitHub workflow reruns still invalidate previous admission immediately.
  assert.match(workflow, /types: \[in_progress, completed\]/);
  assert.doesNotMatch(workflow, /github\.event\.state/);
  for (const name of ['PR fast gate', 'C\\+\\+ Native Tests', 'Test registry']) {
    assert.match(workflow, new RegExp(`^      - ${name.replace(/[\\+]/g, '\\$&')}$`, 'm'));
  }
  assert.doesNotMatch(workflow, /^      - C\+\+ Native Tests$/m, 'unescaped + in workflow_run filter triggers startup_failure');
  assert.match(workflow, /group: final-head-admission-\$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.event\.workflow_run\.head_sha \|\| github\.event\.sha \}\}/);
  assert.match(workflow, /group: final-head-admission-\$\{\{ matrix\.target\.sha \}\}/);
  assert.equal((workflow.match(/cancel-in-progress: false/g) ?? []).length, 2);
  assert.match(workflow, /name: Final head admission \/ read-only planner/);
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


function invocation(suite, generation, { attempt = 1, number = 42, base = 'main', baseSha = 'b'.repeat(40), headRef = 'topic', headRepo = 12, baseRepo = 10, workflowId = 351677877, event = 'pull_request', id = suite + 10000 } = {}) {
  return { id, workflow_id: workflowId, check_suite_id: suite, run_number: generation, run_attempt: attempt,
    event, path: '.github/workflows/pr-fast-gate.yml', head_sha: 'a'.repeat(40), head_branch: headRef,
    repository: { id: baseRepo }, head_repository: { id: headRepo },
    pull_requests: [{ number, head: { sha: 'a'.repeat(40), ref: headRef, repo: { id: headRepo } },
      base: { sha: baseSha, ref: base, repo: { id: baseRepo } } }] };
}

function roleCheck(suite, role, id) {
  return { id, name: 'registry current-source WASM (' + (role==='metadata'?'metadata only':'substantive') + ')',
    status: 'completed', conclusion: role==='metadata'?'skipped':'success',
    app: { id: GITHUB_ACTIONS_APP_ID }, check_suite: { id:suite } };
}

test('equivalent invocation generation, not job ID, retires cancelled check across suites', () => {
  const runs = [
    roleCheck(101, 'substantive', 90), roleCheck(102, 'substantive', 20),
    check('fast', { id:99, suite:101, conclusion:'cancelled' }),
    check('fast', { id:21, suite:102 }), check('Run C++20 native unit tests', { suite:11 }),
  ];
  const workflowRunBySuite = new Map([[101, invocation(101,1)], [102, invocation(102,2)]]);
  assert.equal(evaluate({checkRuns:runs}).state, 'failure');
  assert.equal(evaluate({checkRuns:runs, workflowRunBySuite}).state, 'success');
  assert.deepEqual(latestCheckRuns(runs, {workflowRunBySuite}).filter(c=>c.name==='fast').map(c=>c.id), [21]);
  // A numerically larger old check ID may not hide a newer failure or pending invocation.
  for (const state of ['failure','pending']) {
    const newer = runs.map(c=>c.id===21 ? {...c, status:state==='pending'?'in_progress':'completed', conclusion:state==='failure'?'failure':null} : c);
    newer.find(c=>c.id===99).conclusion='success';
    assert.equal(evaluate({checkRuns:newer,workflowRunBySuite}).state,state);
  }
});
test('PR, both base ref and SHA, head ref/repository, event and workflow identities remain independent', () => {
  const runs=[roleCheck(101,'substantive',90),roleCheck(102,'substantive',20),
    check('fast',{suite:101,id:99,conclusion:'failure'}),check('fast',{suite:102,id:21}),check('Run C++20 native unit tests',{suite:11})];
  for (const change of [{base:'release'},{baseSha:'c'.repeat(40)},{number:43},{headRef:'other'},{headRepo:13},{baseRepo:11},{event:'workflow_dispatch'},{workflowId:2}]) {
    const workflowRunBySuite=new Map([[101,invocation(101,1)],[102,invocation(102,2,change)]]);
    assert.equal(evaluate({checkRuns:runs,workflowRunBySuite}).state,'failure',JSON.stringify(change));
    assert.equal(latestCheckRuns(runs,{workflowRunBySuite}).filter(c=>c.name==='fast').length,2);
  }
});
test('edited metadata skips and unknown legacy scopes cannot hide a substantive failure', () => {
  const old=check('registry pr-fast (1/4)',{suite:101,id:99,conclusion:'failure'});
  const skipped=check(old.name,{suite:102,id:21,conclusion:'skipped'});
  const workflowRunBySuite=new Map([[101,invocation(101,1)],[102,invocation(102,2)]]);
  for(const role of ['substantive','metadata','unknown']) {
    const marker=role==='unknown'?check('registry current-source WASM',{suite:102,id:20,conclusion:'skipped'}):roleCheck(102,role,20);
    const runs=[...greenChecks(),roleCheck(101,'substantive',90),marker,old,skipped];
    assert.equal(evaluate({checkRuns:runs,workflowRunBySuite}).state,'failure',role);
    assert.equal(latestCheckRuns(runs,{workflowRunBySuite}).filter(c=>c.name===old.name).length,2);
  }
  // The independent metadata role may retire its own cancelled non-executing placeholder.
  const name='cross-binary accuracy dispatch';
  const metadataRuns=[...greenChecks(),roleCheck(101,'metadata',90),roleCheck(102,'metadata',20),
    check(name,{suite:101,id:99,conclusion:'cancelled'}),check(name,{suite:102,id:21,conclusion:'skipped'})];
  assert.equal(evaluate({checkRuns:metadataRuns,workflowRunBySuite}).state,'success');
});
test('same-suite unexecuted retry cannot erase an earlier actual failure', () => {
  const runs=[...greenChecks(),check('optional',{suite:99,id:1,conclusion:'failure'}),check('optional',{suite:99,id:2,conclusion:'skipped'})];
  assert.equal(evaluate({checkRuns:runs}).state,'failure');
});
test('workflow run acquisition paginates, rejects changed/missing/excess evidence and excludes ambiguous suites', async () => {
  const args={owner:'o',repo:'r',headSha:HEAD};
  const client=fn=>({rest:{actions:{listWorkflowRunsForRepo:fn}}});
  const many=Array.from({length:230},(_,i)=>invocation(500+i,i+1));
  const pages=[];
  const paginated=client(async({page,head_sha,per_page})=>{
    assert.equal(head_sha,HEAD);assert.equal(per_page,100);pages.push(page);
    return {data:{total_count:many.length,workflow_runs:many.slice((page-1)*100,page*100)}};
  });
  assert.equal((await listWorkflowRunsBySuite(paginated,args)).size,230);
  assert.deepEqual(pages,[1,2,3]);
  const ambiguous=[invocation(9,1),invocation(9,2,{id:98765}),invocation(9,3,{id:98766}),invocation(10,4)];
  const result=await listWorkflowRunsBySuite(client(async()=>({data:{total_count:4,workflow_runs:ambiguous}})),args);
  assert.deepEqual([...result.keys()],[10]);
  await assert.rejects(listWorkflowRunsBySuite(client(async({page})=>({data:{total_count:page===1?230:231,workflow_runs:many.slice((page-1)*100,page*100)}})),args),/changed-while-reading/);
  await assert.rejects(listWorkflowRunsBySuite(client(async()=>({data:{total_count:1,workflow_runs:[{}]}})),args),/without-id/);
  await assert.rejects(listWorkflowRunsBySuite(client(async()=>({data:{total_count:2,workflow_runs:[many[0],many[0]]}})),args),/duplicate-id/);
  await assert.rejects(listWorkflowRunsBySuite(client(async({page})=>({data:{total_count:5001,workflow_runs:Array.from({length:100},(_,i)=>invocation(page*100+i,page*100+i))}})),args),/incomplete/);
});
test('workflow role marker names are distinct and event-derived without changing the required fast name', () => {
  const yaml=fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml',import.meta.url),'utf8');
  assert.ok(yaml.includes("'registry current-source WASM (metadata only)'"));
  assert.ok(yaml.includes("'registry current-source WASM (substantive)'"));
  assert.match(yaml,/^  fast:\s*$/m);
});


test('executed fast can recover after metadata edit without retiring substantive code checks', () => {
  const runs=[roleCheck(101,'substantive',90),roleCheck(102,'metadata',20),
    check('fast',{suite:101,id:99,conclusion:'failure'}),check('fast',{suite:102,id:21}),
    check('Run C++20 native unit tests',{suite:11})];
  const workflowRunBySuite=new Map([[101,invocation(101,1)],[102,invocation(102,2)]]);
  assert.equal(evaluate({checkRuns:runs,workflowRunBySuite}).state,'success');
  const old=check('registry pr-fast (1/4)',{suite:101,conclusion:'failure'});
  const skipped=check(old.name,{suite:102,conclusion:'skipped'});
  assert.equal(evaluate({checkRuns:[...runs,old,skipped],workflowRunBySuite}).state,'failure');
  for (const conclusion of ['skipped','neutral']) {
    const changed=runs.map(c=>c.id===21?{...c,conclusion}:c);
    assert.equal(evaluate({checkRuns:changed,workflowRunBySuite}).state,'failure');
  }
});
test('test registry substantive PR rerun retires cancelled shard only in identical scope', () => {
  const name='registry pr-full (1/4)';
  const old=check(name,{suite:101,id:99,conclusion:'cancelled'});
  const newer=check(name,{suite:102,id:21});
  const registry=(suite,generation,opts={})=>({...invocation(suite,generation,opts),path:'.github/workflows/test-registry.yml'});
  const runs=[...greenChecks(),old,newer];
  for(const [opts,state] of [[{},'success'],[{base:'release'},'failure'],[{number:43},'failure']]) {
    const workflowRunBySuite=new Map([[101,registry(101,1)],[102,registry(102,2,opts)]]);
    assert.equal(evaluate({checkRuns:runs,workflowRunBySuite}).state,state);
  }
});
test('optional provenance outage falls back to independent checks, never hides blockers', async () => {
  for(const state of ['success','failure','pending']) {
    const checks=greenChecks();
    if(state!=='success') checks.push(check('registry pr-full (1/4)',{suite:99,conclusion:'failure',status:state==='pending'?'in_progress':'completed'}));
    const fake=fakeGithub({pr:openPr(),statusesSeq:[greenStatuses()],checksSeq:[checks]});
    fake.github.rest.actions={listWorkflowRunsForRepo:async()=>{throw new Error('optional provenance unavailable');}};
    await runTestController({github:fake.github,context:ctx('status',{sha:HEAD,context:REQUIRED_STATUS_CONTEXTS[0]}),core:quietCore});
    assert.deepEqual(fake.published.map(item=>item.state),[state]);
  }
});
